import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { pipelineBounded } from "@alook/shared/concurrency";
import type { DaemonImTriggerConfig } from "../server/contract.js";
import {
  ILINK_CHANNEL_VERSION,
  MAX_INBOUND_ATTACHMENTS,
  MAX_LOCAL_MEDIA_FILES,
  MAX_MEDIA_BYTES,
  SESSION_EXPIRED_ERRCODE,
  type IlinkCdnMediaField,
  type IlinkMessageItem,
  type WeChatInboundAttachment,
  type WeChatLogger,
  type WeChatOutboundAttachment,
  type WeChatReplyRefEntry,
  type WeChatSendResult,
  type WeChatStoredState,
} from "./wechat-ilink-types.js";
import {
  hasIlinkApiError,
  ilinkPostHeaders,
  isAllowedInboundMediaUrl,
  isAllowedUploadUrl,
  isSessionExpiredResponse,
  md5Hex,
} from "./wechat-ilink-protocol.js";

export interface WeChatInboundMediaContext {
  triggerId: string;
  cdnBaseUrl: string;
  mediaDir: string;
  fetchImpl: typeof fetch;
  logger: WeChatLogger | null;
  signal?: AbortSignal;
}

export interface WeChatOutboundMediaContext {
  getConfig?: () => DaemonImTriggerConfig;
  state: WeChatStoredState;
  cdnBaseUrl: string;
  fetchImpl: typeof fetch;
  onSessionExpired: () => void;
  isStopped?: () => boolean;
  isWriteAlive?: () => boolean;
  signal?: AbortSignal;
}

export function checkWeChatOutboundAlive(
  ctx: Pick<WeChatOutboundMediaContext, "getConfig" | "isStopped" | "isWriteAlive" | "signal">,
): Extract<WeChatSendResult, { ok: false }> | null {
  if (ctx.isStopped?.() || ctx.signal?.aborted) {
    return { ok: false, status: 409, error: "WeChat IM trigger is stopped" };
  }
  if (ctx.isWriteAlive && !ctx.isWriteAlive()) {
    return { ok: false, status: 403, error: "Bot is no longer active on this machine" };
  }
  if (ctx.getConfig && !ctx.getConfig().enabled) {
    return { ok: false, status: 409, error: "WeChat IM trigger is paused" };
  }
  return null;
}

export function parseIlinkAesKey(raw: string): Buffer | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{32}$/i.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  try {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.byteLength === 16) return decoded;
    if (decoded.byteLength === 32) {
      const asAscii = decoded.toString("utf8");
      if (/^[0-9a-f]{32}$/i.test(asAscii)) {
        return Buffer.from(asAscii, "hex");
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function encryptIlinkMedia(plaintext: Uint8Array, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptIlinkMedia(ciphertext: Uint8Array, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function sanitizeFilename(raw: string, fallback: string): string {
  const clean = raw
    .replace(/[\r\n\t\0/\\:*?"<>|]+/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return clean || fallback;
}

function inferMimeFromFilename(filename: string, fallback: string): string {
  const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase() : "";
  switch (ext) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "pdf": return "application/pdf";
    case "txt": case "md": case "log": return "text/plain";
    case "json": return "application/json";
    case "zip": return "application/zip";
    case "mp3": return "audio/mpeg";
    case "ogg": case "opus": return "audio/ogg";
    case "mp4": return "video/mp4";
    default: return fallback;
  }
}

function writeInboundMediaFile(
  dir: string,
  bytes: Uint8Array,
  filename: string,
  contentType: string,
): WeChatInboundAttachment {
  const safeName = sanitizeFilename(filename, "attachment.bin");
  const filePath = join(dir, `${randomBytes(6).toString("hex")}-${safeName}`);
  writeFileSync(filePath, bytes, { mode: 0o600, flag: "wx" });
  return { path: filePath, filename: safeName, contentType, size: bytes.byteLength };
}

function pruneInboundMediaDir(dir: string): void {
  // Prune oldest cached inbound media files beyond MAX_LOCAL_MEDIA_FILES.
  try {
    const files = readdirSync(dir)
      .map((name) => {
        const full = join(dir, name);
        try { return { full, mtimeMs: statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter((entry): entry is { full: string; mtimeMs: number } => entry !== null);
    if (files.length > MAX_LOCAL_MEDIA_FILES) {
      files.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of files.slice(MAX_LOCAL_MEDIA_FILES)) rmSync(stale.full, { force: true });
    }
  } catch { /* Best-effort pruning. */ }
}

type DownloadableInboundMedia = { downloadUrl: string; rawAesKey?: string; filename: string; contentType: string };

function extractDownloadableInboundMedia(
  ctx: WeChatInboundMediaContext,
  items: readonly IlinkMessageItem[],
): DownloadableInboundMedia[] {
  const candidates = items.flatMap((item) => (item.ref_msg?.message_item ? [item, item.ref_msg.message_item] : [item]));
  const descriptors: DownloadableInboundMedia[] = [];
  for (const item of candidates) {
    let media: IlinkCdnMediaField | undefined;
    let rawAesKey: string | undefined;
    let filename = "attachment.bin";
    let contentType = "application/octet-stream";

    if (item.type === 2 && item.image_item?.media) {
      media = item.image_item.media;
      rawAesKey = item.image_item.aeskey ?? media.aes_key;
      filename = "image.jpg";
      contentType = "image/jpeg";
    } else if (item.type === 3 && item.voice_item?.media) {
      media = item.voice_item.media;
      rawAesKey = media.aes_key;
      filename = "voice.silk";
      contentType = "audio/silk";
    } else if (item.type === 4 && item.file_item?.media) {
      media = item.file_item.media;
      rawAesKey = media.aes_key;
      filename = sanitizeFilename(item.file_item.file_name ?? "", "file.bin");
      contentType = inferMimeFromFilename(filename, "application/octet-stream");
    } else if (item.type === 5 && item.video_item?.media) {
      media = item.video_item.media;
      rawAesKey = media.aes_key;
      filename = "video.mp4";
      contentType = "video/mp4";
    } else {
      continue;
    }

    const downloadUrl = media.encrypt_query_param
      ? `${ctx.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`
      : media.full_url && isAllowedInboundMediaUrl(media.full_url, ctx.cdnBaseUrl)
        ? media.full_url
        : "";
    if (downloadUrl) descriptors.push({ downloadUrl, rawAesKey, filename, contentType });
  }
  return descriptors;
}

async function fetchAndDecryptInboundMedia(
  ctx: WeChatInboundMediaContext,
  desc: DownloadableInboundMedia,
): Promise<{ bytes: Uint8Array; filename: string; contentType: string } | null> {
  if (ctx.signal?.aborted) return null;
  try {
    const res = await ctx.fetchImpl(desc.downloadUrl, {
      method: "GET",
      redirect: "manual",
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    if (ctx.signal?.aborted) return null;
    if (!res.ok) {
      ctx.logger?.warn("wechat inbound media download failed", {
        triggerId: ctx.triggerId,
        status: res.status,
        filename: desc.filename,
      });
      return null;
    }
    const rawBytes = await readBoundedBytes(res, MAX_MEDIA_BYTES);
    if (ctx.signal?.aborted || !rawBytes) return null;
    let plainBytes: Uint8Array = rawBytes;
    if (desc.rawAesKey) {
      const parsedKey = parseIlinkAesKey(desc.rawAesKey);
      if (!parsedKey) return null;
      plainBytes = decryptIlinkMedia(rawBytes, parsedKey);
    }
    return ctx.signal?.aborted ? null : { bytes: plainBytes, filename: desc.filename, contentType: desc.contentType };
  } catch (err) {
    if (!ctx.signal?.aborted) {
      ctx.logger?.warn("wechat inbound media download threw", {
        triggerId: ctx.triggerId,
        filename: desc.filename,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}

export async function downloadInboundMediaItems(
  ctx: WeChatInboundMediaContext,
  items: readonly IlinkMessageItem[],
): Promise<WeChatInboundAttachment[]> {
  if (ctx.signal?.aborted) return [];
  const descriptors = extractDownloadableInboundMedia(ctx, items);
  if (descriptors.length === 0) return [];

  const results: WeChatInboundAttachment[] = [];
  let dirPrepared = false;
  let offset = 0;

  try {
    while (offset < descriptors.length && results.length < MAX_INBOUND_ATTACHMENTS && !ctx.signal?.aborted) {
      const wave = descriptors.slice(offset, offset + (MAX_INBOUND_ATTACHMENTS - results.length));
      offset += wave.length;
      await pipelineBounded(
        wave,
        4,
        (desc) => (ctx.signal?.aborted ? Promise.resolve(null) : fetchAndDecryptInboundMedia(ctx, desc)),
        async (item) => {
          if (ctx.signal?.aborted || results.length >= MAX_INBOUND_ATTACHMENTS) return true;
          if (!item) return undefined;
          try {
            if (!dirPrepared) {
              mkdirSync(ctx.mediaDir, { recursive: true, mode: 0o700 });
              try { chmodSync(ctx.mediaDir, 0o700); } catch { /* Non-POSIX filesystems ignore chmod. */ }
              dirPrepared = true;
            }
            results.push(writeInboundMediaFile(ctx.mediaDir, item.bytes, item.filename, item.contentType));
          } catch (err) {
            ctx.logger?.warn("wechat inbound media download threw", {
              triggerId: ctx.triggerId,
              filename: item.filename,
              err: err instanceof Error ? err.message : String(err),
            });
          }
          return results.length >= MAX_INBOUND_ATTACHMENTS ? true : undefined;
        },
        { shouldStop: () => Boolean(ctx.signal?.aborted) },
      );
    }
  } finally {
    if (dirPrepared && results.length > 0 && !ctx.signal?.aborted) pruneInboundMediaDir(ctx.mediaDir);
  }
  return results;
}

export async function uploadOutboundMediaToCdn(
  ctx: WeChatOutboundMediaContext,
  entry: WeChatReplyRefEntry,
  att: WeChatOutboundAttachment,
): Promise<
  | { ok: true; item: Record<string, unknown> }
  | { ok: false; status: number; error: string }
> {
  const blockedBefore = checkWeChatOutboundAlive(ctx);
  if (blockedBefore) return blockedBefore;
  if (!ctx.state.token) {
    return { ok: false, status: 409, error: "WeChat is not linked — scan QR code first" };
  }
  if (att.bytes.byteLength === 0 || att.bytes.byteLength > MAX_MEDIA_BYTES) {
    return { ok: false, status: 413, error: `WeChat attachment size out of bounds: ${att.filename}` };
  }
  const mime = att.contentType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
  const mediaType =
    mime === "image/jpeg" || mime === "image/png" || mime === "image/webp" || mime === "image/gif"
      ? 1
      : mime.startsWith("video/")
        ? 2
        : mime.startsWith("audio/")
          ? 4
          : 3;

  try {
    const aesKey = randomBytes(16);
    const aesKeyHex = aesKey.toString("hex");
    const filekey = randomBytes(16).toString("hex");
    const rawsize = att.bytes.byteLength;
    const rawfilemd5 = md5Hex(att.bytes);
    const ciphertext = encryptIlinkMedia(att.bytes, aesKey);
    const filesize = ciphertext.byteLength;
    const upBody = JSON.stringify({
      filekey,
      media_type: mediaType,
      to_user_id: entry.peerUserId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aesKeyHex,
      base_info: { channel_version: ILINK_CHANNEL_VERSION },
    });
    const upUrlRes = await ctx.fetchImpl(`${ctx.state.baseUrl}/ilink/bot/getuploadurl`, {
      method: "POST",
      headers: ilinkPostHeaders(ctx.state.token, upBody),
      body: upBody,
      redirect: "manual",
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const blockedAfterUrl = checkWeChatOutboundAlive(ctx);
    if (blockedAfterUrl) return blockedAfterUrl;
    const upUrlData = (await upUrlRes.json().catch(() => null)) as {
      ret?: number;
      errcode?: number;
      errmsg?: string;
      msg?: string;
      upload_param?: string;
      upload_full_url?: string;
    } | null;
    const blockedAfterParse = checkWeChatOutboundAlive(ctx);
    if (blockedAfterParse) return blockedAfterParse;

    if (isSessionExpiredResponse(upUrlData)) {
      if (upUrlData?.errcode === SESSION_EXPIRED_ERRCODE || upUrlData?.ret === SESSION_EXPIRED_ERRCODE) {
        ctx.onSessionExpired();
        return { ok: false, status: 409, error: "WeChat session expired" };
      }
      return {
        ok: false,
        status: 409,
        error: upUrlData?.errmsg || upUrlData?.msg || "WeChat session not ready — ask the user to message the bot first",
      };
    }
    const uploadParam = typeof upUrlData?.upload_param === "string" ? upUrlData.upload_param : "";
    const uploadUrl =
      typeof upUrlData?.upload_full_url === "string" && isAllowedUploadUrl(upUrlData.upload_full_url, ctx.cdnBaseUrl)
        ? upUrlData.upload_full_url
        : uploadParam
          ? `${ctx.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
          : "";
    if (!upUrlRes.ok || hasIlinkApiError(upUrlData) || !uploadUrl) {
      const status = upUrlRes.status === 401 || upUrlRes.status === 403 ? upUrlRes.status : 502;
      return {
        ok: false,
        status,
        error: upUrlData?.errmsg || upUrlData?.msg || `WeChat getuploadurl failed (${upUrlRes.status})`,
      };
    }

    const cdnRes = await ctx.fetchImpl(uploadUrl, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(ciphertext),
      redirect: "manual",
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    const blockedAfterCdn = checkWeChatOutboundAlive(ctx);
    if (blockedAfterCdn) return blockedAfterCdn;
    if (!cdnRes.ok) {
      const status = cdnRes.status === 401 || cdnRes.status === 403 ? cdnRes.status : 502;
      return { ok: false, status, error: `WeChat CDN upload failed (${cdnRes.status})` };
    }
    const encryptedParam = cdnRes.headers.get("x-encrypted-param")?.trim() ?? "";
    if (!encryptedParam) {
      return { ok: false, status: 502, error: "WeChat CDN upload missing x-encrypted-param" };
    }

    const media = {
      encrypt_query_param: encryptedParam,
      aes_key: Buffer.from(aesKeyHex, "utf8").toString("base64"),
      encrypt_type: 1,
    };
    if (mediaType === 1) {
      return { ok: true, item: { type: 2, image_item: { media, mid_size: filesize } } };
    }
    if (mediaType === 2) {
      return { ok: true, item: { type: 5, video_item: { media, video_size: filesize } } };
    }
    if (mediaType === 4) {
      return { ok: true, item: { type: 3, voice_item: { media } } };
    }
    return {
      ok: true,
      item: {
        type: 4,
        file_item: {
          media,
          file_name: att.filename,
          len: String(rawsize),
          md5: rawfilemd5,
        },
      },
    };
  } catch (err) {
    const blockedOnErr = checkWeChatOutboundAlive(ctx);
    if (blockedOnErr) return blockedOnErr;
    return {
      ok: false,
      status: 502,
      error: err instanceof Error ? err.message : "WeChat CDN upload unreachable",
    };
  }
}
