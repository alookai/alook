import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type { Logger } from "../logger.js";
import type {
  DaemonImTriggerConfig,
  ImStatusFrame,
} from "../server/contract.js";

const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const ILINK_APP_ID = "bot";
const ILINK_CHANNEL_VERSION = "2.2.0";
const ILINK_APP_CLIENT_VERSION = String((2 << 16) | (2 << 8) | 0);
const DEFAULT_ILINK_POLL_TIMEOUT_MS = 35_000;
const MIN_ILINK_POLL_TIMEOUT_MS = 5_000;
const MAX_ILINK_POLL_TIMEOUT_MS = 120_000;
const ILINK_QR_TTL_MS = 5 * 60 * 1000;
const ILINK_QR_POLL_INTERVAL_MS = 2_000;
const MAX_LOCAL_REPLY_REFS = 500;
const MAX_LOCAL_MEDIA_FILES = 100;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_INBOUND_ATTACHMENTS = 4;
const MAX_WECHAT_TEXT_CHUNK = 2_000;
const MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;
const MAX_INBOUND_DELIVERY_ATTEMPTS = 3;
const DEFAULT_INBOUND_RETRY_DELAY_MS = 1_000;
const SESSION_EXPIRED_ERRCODE = -14;
const RATE_LIMIT_ERRCODE = -2;
const ALLOWED_ILINK_CDN_HOSTS = new Set([
  "novac2c.cdn.weixin.qq.com",
  "ilinkai.weixin.qq.com",
  "wx.qlogo.cn",
  "thirdwx.qlogo.cn",
  "res.wx.qq.com",
  "mmbiz.qpic.cn",
  "mmbiz.qlogo.cn",
]);

export interface WeChatReplyRefEntry {
  peerUserId: string;
  contextToken: string;
  updatedAtMs: number;
}

export interface WeChatStoredState {
  version: 1;
  accountId: string | null;
  ownerUserId: string | null;
  token: string | null;
  baseUrl: string;
  cursor: string;
  replyRefs: Record<string, WeChatReplyRefEntry>;
}

export interface WeChatInboundAttachment {
  path: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface WeChatOutboundAttachment {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  size: number;
}

export interface WeChatInboundEvent {
  trigger: DaemonImTriggerConfig;
  ref: string;
  senderId: string;
  senderLabel: string;
  text: string;
  attachments: WeChatInboundAttachment[];
  timeIso: string;
  externalDeliveryId: string | null;
}

export interface WeChatBlockedEvent {
  trigger: DaemonImTriggerConfig;
  senderId: string;
  senderLabel: string;
  text: string;
  externalDeliveryId: string | null;
}

export interface WeChatAdapterCallbacks {
  onStatus: (frame: ImStatusFrame) => void;
  onInboundMessage: (event: WeChatInboundEvent) => Promise<void>;
  onBlockedMessage: (event: WeChatBlockedEvent) => Promise<void>;
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  inboundRetryDelayMs?: number;
  cdnBaseUrl?: string;
  logger?: Pick<Logger, "debug" | "info" | "warn" | "error">;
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

function md5Hex(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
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

function isAllowedUploadUrl(rawUrl: string, cdnBaseUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "https:") return true;
    const cdnParsed = new URL(cdnBaseUrl);
    return parsed.origin === cdnParsed.origin;
  } catch {
    return false;
  }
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

interface IlinkCdnMediaField {
  encrypt_query_param?: string;
  full_url?: string;
  aes_key?: string;
  encrypt_type?: number;
}

interface IlinkRefMessage {
  title?: string;
  message_item?: IlinkMessageItem;
}

interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  ref_msg?: IlinkRefMessage;
  image_item?: { media?: IlinkCdnMediaField; aeskey?: string };
  voice_item?: { media?: IlinkCdnMediaField; text?: string };
  file_item?: { media?: IlinkCdnMediaField; file_name?: string; len?: string };
  video_item?: { media?: IlinkCdnMediaField };
}

interface IlinkApiErrorLike {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msg?: string;
}

function randomWeChatUinHeader(): string {
  const num = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), "utf8").toString("base64");
}

function ilinkGetHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

function ilinkPostHeaders(token: string, body: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    Authorization: `Bearer ${token}`,
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWeChatUinHeader(),
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

function isStaleSessionResponse(data: IlinkApiErrorLike | null | undefined): boolean {
  if (!data) return false;
  const isRateLimitCode = data.ret === RATE_LIMIT_ERRCODE || data.errcode === RATE_LIMIT_ERRCODE;
  if (!isRateLimitCode) return false;
  const msg = (data.errmsg ?? data.msg ?? "").trim().toLowerCase();
  return msg === "unknown error" || msg === "prepare failed";
}

function isSessionExpiredResponse(data: IlinkApiErrorLike | null | undefined): boolean {
  if (!data) return false;
  return (
    data.errcode === SESSION_EXPIRED_ERRCODE ||
    data.ret === SESSION_EXPIRED_ERRCODE ||
    isStaleSessionResponse(data)
  );
}

function hasIlinkApiError(data: IlinkApiErrorLike | null | undefined): boolean {
  if (!data) return false;
  return (
    (data.ret !== undefined && data.ret !== 0) ||
    (data.errcode !== undefined && data.errcode !== 0)
  );
}

function isAllowedInboundMediaUrl(rawUrl: string, cdnBaseUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (ALLOWED_ILINK_CDN_HOSTS.has(host)) return true;
    const cdnParsed = new URL(cdnBaseUrl);
    return parsed.origin === cdnParsed.origin;
  } catch {
    return false;
  }
}

function sanitizeRedirectBaseUrl(redirectHost: string): string | null {
  const trimmed = redirectHost.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`https://${trimmed}`);
    return parsed.origin;
  } catch {
    return null;
  }
}

function extractTextFromItems(items: readonly IlinkMessageItem[], depth = 0): string {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type === 1 && typeof item.text_item?.text === "string") {
      const text = item.text_item.text.trim();
      const ref = depth < 2 ? item.ref_msg : undefined;
      const refItem = ref?.message_item;
      if (refItem && (refItem.type === 2 || refItem.type === 3 || refItem.type === 4 || refItem.type === 5)) {
        const title = typeof ref?.title === "string" ? ref.title.trim() : "";
        const prefix = title ? `[Quoted media: ${title}]` : "[Quoted media]";
        parts.push(text ? `${prefix}\n${text}` : prefix);
      } else if (refItem) {
        const refParts = [
          typeof ref?.title === "string" ? ref.title.trim() : "",
          extractTextFromItems([refItem], depth + 1),
        ].filter(Boolean);
        if (refParts.length > 0) {
          const prefix = `[Quoted: ${refParts.join(" | ")}]`;
          parts.push(text ? `${prefix}\n${text}` : prefix);
        } else if (text) {
          parts.push(text);
        }
      } else if (text) {
        parts.push(text);
      }
    } else if (item.type === 3 && typeof item.voice_item?.text === "string" && item.voice_item.text.trim()) {
      parts.push(item.voice_item.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function itemHasDownloadableMedia(item: IlinkMessageItem): boolean {
  const media =
    item.type === 2
      ? item.image_item?.media
      : item.type === 3
        ? item.voice_item?.media
        : item.type === 4
          ? item.file_item?.media
          : item.type === 5
            ? item.video_item?.media
            : undefined;
  return Boolean(media?.encrypt_query_param || media?.full_url);
}

export function splitWeChatText(text: string, maxLen = MAX_WECHAT_TEXT_CHUNK): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];
  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf("\n\n", maxLen);
    if (cut < Math.floor(maxLen * 0.4)) {
      cut = remaining.lastIndexOf("\n", maxLen);
    }
    if (cut < Math.floor(maxLen * 0.4)) {
      cut = maxLen;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function newWeChatReplyRef(): string {
  return `ext_wx_${randomBytes(9).toString("base64url")}`;
}

function isAllowed(
  config: DaemonImTriggerConfig,
  senderId: string,
  ownerUserId: string | null,
): boolean {
  if (config.accessPolicy === "anyone") return true;
  const target = senderId.trim().toLowerCase();
  if (ownerUserId && ownerUserId.trim().toLowerCase() === target) return true;
  return config.allowedSenders.some((entry) => entry.trim().toLowerCase() === target);
}

function sanitizeSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_") || "_";
}

export class WeChatIlinkAdapter {
  private config: DaemonImTriggerConfig;
  private state: WeChatStoredState;
  private pollAbort: AbortController | null = null;
  private qrAbort: AbortController | null = null;
  private stopped = false;
  private readonly fetchImpl: typeof fetch;
  private readonly qrPollIntervalMs: number;
  private readonly defaultPollTimeoutMs: number;
  private readonly inboundRetryDelayMs: number;
  private readonly cdnBaseUrl: string;
  private readonly logger: Pick<Logger, "debug" | "info" | "warn" | "error"> | null;
  private readonly seenDedupKeys = new Map<string, number>();

  constructor(
    private readonly stateRootDir: string,
    config: DaemonImTriggerConfig,
    private readonly callbacks: WeChatAdapterCallbacks,
  ) {
    this.config = config;
    this.fetchImpl = callbacks.fetchImpl ?? fetch;
    this.qrPollIntervalMs = callbacks.pollIntervalMs ?? ILINK_QR_POLL_INTERVAL_MS;
    this.defaultPollTimeoutMs = callbacks.pollTimeoutMs ?? DEFAULT_ILINK_POLL_TIMEOUT_MS;
    this.inboundRetryDelayMs = callbacks.inboundRetryDelayMs ?? DEFAULT_INBOUND_RETRY_DELAY_MS;
    this.cdnBaseUrl = (callbacks.cdnBaseUrl ?? DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, "");
    this.logger = callbacks.logger ?? null;
    this.state = this.loadState();
  }

  get key(): string {
    return `${this.config.botId}:${this.config.triggerId}`;
  }

  get triggerConfig(): DaemonImTriggerConfig {
    return this.config;
  }

  hasReplyRef(ref: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.state.replyRefs, ref);
  }

  private stateFilePath(): string {
    const dir = join(this.stateRootDir, sanitizeSegment(this.config.botId), "im");
    return join(dir, `wechat-${sanitizeSegment(this.config.triggerId)}.json`);
  }

  private mediaDirPath(): string {
    return join(
      this.stateRootDir,
      sanitizeSegment(this.config.botId),
      "im",
      "media",
      sanitizeSegment(this.config.triggerId),
    );
  }

  private saveInboundMediaFile(bytes: Uint8Array, filename: string, contentType: string): WeChatInboundAttachment {
    const dir = this.mediaDirPath();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Non-POSIX filesystems ignore chmod.
    }
    const safeName = sanitizeFilename(filename, "attachment.bin");
    const filePath = join(dir, `${randomBytes(6).toString("hex")}-${safeName}`);
    writeFileSync(filePath, bytes, { mode: 0o600, flag: "wx" });

    // Prune oldest cached inbound media files beyond MAX_LOCAL_MEDIA_FILES.
    try {
      const files = readdirSync(dir)
        .map((name) => {
          const full = join(dir, name);
          try {
            return { full, mtimeMs: statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((entry): entry is { full: string; mtimeMs: number } => entry !== null);
      if (files.length > MAX_LOCAL_MEDIA_FILES) {
        files.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of files.slice(MAX_LOCAL_MEDIA_FILES)) {
          rmSync(stale.full, { force: true });
        }
      }
    } catch {
      // Best-effort pruning.
    }

    return {
      path: filePath,
      filename: safeName,
      contentType,
      size: bytes.byteLength,
    };
  }

  private async downloadInboundMediaItems(
    items: readonly IlinkMessageItem[],
  ): Promise<WeChatInboundAttachment[]> {
    const candidates: IlinkMessageItem[] = [];
    for (const item of items) {
      candidates.push(item);
      if (item.ref_msg?.message_item) {
        candidates.push(item.ref_msg.message_item);
      }
    }

    const results: WeChatInboundAttachment[] = [];
    for (const item of candidates) {
      if (results.length >= MAX_INBOUND_ATTACHMENTS) break;
      let media: IlinkCdnMediaField | undefined;
      let rawAesKey: string | undefined;
      let filename = "attachment.bin";
      let contentType = "application/octet-stream";

      if (item.type === 2 && item.image_item?.media) {
        media = item.image_item.media;
        rawAesKey = item.image_item.aeskey ?? item.image_item.media.aes_key;
        filename = "image.jpg";
        contentType = "image/jpeg";
      } else if (item.type === 3 && item.voice_item?.media) {
        media = item.voice_item.media;
        rawAesKey = item.voice_item.media.aes_key;
        filename = "voice.silk";
        contentType = "audio/silk";
      } else if (item.type === 4 && item.file_item?.media) {
        media = item.file_item.media;
        rawAesKey = item.file_item.media.aes_key;
        filename = sanitizeFilename(item.file_item.file_name ?? "", "file.bin");
        contentType = inferMimeFromFilename(filename, "application/octet-stream");
      } else if (item.type === 5 && item.video_item?.media) {
        media = item.video_item.media;
        rawAesKey = item.video_item.media.aes_key;
        filename = "video.mp4";
        contentType = "video/mp4";
      } else {
        continue;
      }

      let downloadUrl = "";
      if (media.encrypt_query_param) {
        downloadUrl = `${this.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
      } else if (media.full_url && isAllowedInboundMediaUrl(media.full_url, this.cdnBaseUrl)) {
        downloadUrl = media.full_url;
      } else {
        continue;
      }

      try {
        const res = await this.fetchImpl(downloadUrl, { method: "GET" });
        if (!res.ok) {
          this.logger?.warn("wechat inbound media download failed", {
            triggerId: this.config.triggerId,
            status: res.status,
            filename,
          });
          continue;
        }
        const rawBytes = await readBoundedBytes(res, MAX_MEDIA_BYTES);
        if (!rawBytes) continue;

        let plainBytes: Uint8Array = rawBytes;
        if (rawAesKey) {
          const parsedKey = parseIlinkAesKey(rawAesKey);
          if (!parsedKey) continue;
          plainBytes = decryptIlinkMedia(rawBytes, parsedKey);
        }
        results.push(this.saveInboundMediaFile(plainBytes, filename, contentType));
      } catch (err) {
        this.logger?.warn("wechat inbound media download threw", {
          triggerId: this.config.triggerId,
          filename,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  private loadState(): WeChatStoredState {
    const file = this.stateFilePath();
    if (!existsSync(file)) {
      return {
        version: 1,
        accountId: null,
        ownerUserId: null,
        token: null,
        baseUrl: DEFAULT_ILINK_BASE_URL,
        cursor: "",
        replyRefs: {},
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<WeChatStoredState>;
      return {
        version: 1,
        accountId: typeof parsed.accountId === "string" ? parsed.accountId : null,
        ownerUserId: typeof parsed.ownerUserId === "string" ? parsed.ownerUserId : null,
        token: typeof parsed.token === "string" ? parsed.token : null,
        baseUrl: typeof parsed.baseUrl === "string" && parsed.baseUrl.startsWith("http")
          ? parsed.baseUrl.replace(/\/+$/, "")
          : DEFAULT_ILINK_BASE_URL,
        cursor: typeof parsed.cursor === "string" ? parsed.cursor : "",
        replyRefs: parsed.replyRefs && typeof parsed.replyRefs === "object" ? parsed.replyRefs : {},
      };
    } catch {
      return {
        version: 1,
        accountId: null,
        ownerUserId: null,
        token: null,
        baseUrl: DEFAULT_ILINK_BASE_URL,
        cursor: "",
        replyRefs: {},
      };
    }
  }

  private saveState(): void {
    const file = this.stateFilePath();
    const dir = join(this.stateRootDir, sanitizeSegment(this.config.botId), "im");
    const tmp = join(dir, `.wechat-${randomUUID()}.tmp`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      // Bound replyRefs to MAX_LOCAL_REPLY_REFS newest entries.
      const entries = Object.entries(this.state.replyRefs);
      if (entries.length > MAX_LOCAL_REPLY_REFS) {
        entries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
        this.state.replyRefs = Object.fromEntries(entries.slice(0, MAX_LOCAL_REPLY_REFS));
      }
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600, flag: "wx" });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  start(): void {
    this.stopped = false;
    if (this.config.enabled && this.state.token) {
      this.callbacks.onStatus({
        type: "im_status",
        botId: this.config.botId,
        triggerId: this.config.triggerId,
        provider: "wechat",
        status: "connected",
        botAccountLabel: this.state.accountId,
        error: null,
      });
      this.ensurePollLoop();
    }
  }

  updateConfig(next: DaemonImTriggerConfig): void {
    this.config = next;
    if (!next.enabled) {
      this.stopPollLoop();
    } else if (this.state.token && !this.stopped) {
      this.ensurePollLoop();
    }
  }

  stop(deleteLocalState = false): void {
    this.stopped = true;
    this.stopPollLoop();
    this.stopQrLoop();
    if (deleteLocalState) {
      try {
        rmSync(this.stateFilePath(), { force: true });
        rmSync(this.mediaDirPath(), { recursive: true, force: true });
      } catch {
        // Best-effort local cleanup.
      }
    }
  }

  private stopPollLoop(): void {
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
  }

  private stopQrLoop(): void {
    if (this.qrAbort) {
      this.qrAbort.abort();
      this.qrAbort = null;
    }
  }

  private isDuplicate(key: string): boolean {
    const now = Date.now();
    const seenAt = this.seenDedupKeys.get(key);
    return seenAt !== undefined && now - seenAt < MESSAGE_DEDUP_TTL_MS;
  }

  private markSeen(keys: readonly string[]): void {
    const now = Date.now();
    for (const key of keys) {
      if (key) this.seenDedupKeys.set(key, now);
    }
    if (this.seenDedupKeys.size > 1_000) {
      for (const [k, ts] of this.seenDedupKeys) {
        if (now - ts >= MESSAGE_DEDUP_TTL_MS) this.seenDedupKeys.delete(k);
      }
    }
  }

  async startQrLogin(requestId: string): Promise<void> {
    this.stopQrLoop();
    const abort = new AbortController();
    this.qrAbort = abort;

    try {
      const res = await this.fetchImpl(
        `${this.state.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`,
        {
          method: "GET",
          headers: ilinkGetHeaders(),
          signal: abort.signal,
        },
      );
      const data = (await res.json().catch(() => null)) as {
        qrcode?: string;
        qrcode_img_content?: string;
        errmsg?: string;
      } | null;
      const qrcode = typeof data?.qrcode === "string" && data.qrcode.trim() ? data.qrcode.trim() : null;
      const qrUrl = typeof data?.qrcode_img_content === "string" && data.qrcode_img_content.trim()
        ? data.qrcode_img_content.trim()
        : null;
      if (!res.ok || !qrcode || !qrUrl) {
        this.logger?.warn("wechat qr start failed", {
          triggerId: this.config.triggerId,
          status: res.status,
          errmsg: data?.errmsg ?? null,
        });
        this.callbacks.onStatus({
          type: "im_status",
          requestId,
          botId: this.config.botId,
          triggerId: this.config.triggerId,
          provider: "wechat",
          status: "error",
          error: data?.errmsg || `WeChat QR request failed (${res.status})`,
        });
        return;
      }

      const expiresAt = new Date(Date.now() + ILINK_QR_TTL_MS).toISOString();
      this.callbacks.onStatus({
        type: "im_status",
        requestId,
        botId: this.config.botId,
        triggerId: this.config.triggerId,
        provider: "wechat",
        status: "pending",
        sessionId: qrcode,
        qrUrl,
        expiresAt,
        error: null,
      });

      void this.pollQrStatus(qrcode, qrUrl, expiresAt, abort.signal);
    } catch (err) {
      if (abort.signal.aborted) return;
      this.logger?.warn("wechat qr start threw", {
        triggerId: this.config.triggerId,
        err: err instanceof Error ? err.message : String(err),
      });
      this.callbacks.onStatus({
        type: "im_status",
        requestId,
        botId: this.config.botId,
        triggerId: this.config.triggerId,
        provider: "wechat",
        status: "error",
        error: err instanceof Error ? err.message : "Failed to reach WeChat iLink",
      });
    }
  }

  private async pollQrStatus(
    qrcode: string,
    qrUrl: string,
    expiresAt: string,
    signal: AbortSignal,
  ): Promise<void> {
    const deadlineMs = Date.parse(expiresAt);
    let lastStatus = "wait";
    let currentBaseUrl = this.state.baseUrl;
    while (!signal.aborted && !this.stopped && Date.now() < deadlineMs) {
      try {
        const res = await this.fetchImpl(
          `${currentBaseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
          {
            method: "GET",
            headers: ilinkGetHeaders(),
            signal,
          },
        );
        const data = (await res.json().catch(() => null)) as {
          status?: string;
          redirect_host?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          ilink_user_id?: string;
          baseurl?: string;
        } | null;

        const status = data?.status ?? "wait";
        if (status === "scaned_but_redirect" && typeof data?.redirect_host === "string") {
          const redirected = sanitizeRedirectBaseUrl(data.redirect_host);
          if (redirected) {
            currentBaseUrl = redirected;
            this.logger?.info("wechat qr redirected to regional host", {
              triggerId: this.config.triggerId,
              baseUrl: currentBaseUrl,
            });
          }
          if (lastStatus !== "scaned") {
            lastStatus = "scaned";
            this.callbacks.onStatus({
              type: "im_status",
              botId: this.config.botId,
              triggerId: this.config.triggerId,
              provider: "wechat",
              status: "scanned",
              sessionId: qrcode,
              qrUrl,
              expiresAt,
              error: null,
            });
          }
        } else if (status === "scaned" && lastStatus !== "scaned") {
          lastStatus = "scaned";
          this.callbacks.onStatus({
            type: "im_status",
            botId: this.config.botId,
            triggerId: this.config.triggerId,
            provider: "wechat",
            status: "scanned",
            sessionId: qrcode,
            qrUrl,
            expiresAt,
            error: null,
          });
        } else if (status === "confirmed" && typeof data?.bot_token === "string" && data.bot_token.trim()) {
          this.state.token = data.bot_token.trim();
          this.state.accountId = typeof data.ilink_bot_id === "string" && data.ilink_bot_id.trim()
            ? data.ilink_bot_id.trim()
            : this.state.accountId;
          if (typeof data.ilink_user_id === "string" && data.ilink_user_id.trim()) {
            this.state.ownerUserId = data.ilink_user_id.trim();
          }
          if (typeof data.baseurl === "string" && data.baseurl.startsWith("http")) {
            this.state.baseUrl = data.baseurl.replace(/\/+$/, "");
          } else {
            this.state.baseUrl = currentBaseUrl;
          }
          this.state.cursor = "";
          this.saveState();
          this.logger?.info("wechat qr login confirmed", {
            triggerId: this.config.triggerId,
            botId: this.config.botId,
            baseUrl: this.state.baseUrl,
            hasOwnerUserId: Boolean(this.state.ownerUserId),
          });
          this.callbacks.onStatus({
            type: "im_status",
            botId: this.config.botId,
            triggerId: this.config.triggerId,
            provider: "wechat",
            status: "confirmed",
            sessionId: qrcode,
            botAccountLabel: this.state.accountId,
            error: null,
          });
          // Restart the poll loop immediately so a re-scan never remains stuck
          // on an older token/baseUrl/backoff loop.
          this.stopPollLoop();
          if (this.config.enabled) {
            this.ensurePollLoop();
          }
          return;
        } else if (status === "expired") {
          this.callbacks.onStatus({
            type: "im_status",
            botId: this.config.botId,
            triggerId: this.config.triggerId,
            provider: "wechat",
            status: "expired",
            sessionId: qrcode,
            error: "QR code expired",
          });
          return;
        }
      } catch (err) {
        if (signal.aborted || this.stopped) return;
        this.logger?.warn("wechat qr status poll error", {
          triggerId: this.config.triggerId,
          err: err instanceof Error ? err.message : String(err),
        });
      }

      await sleepWithSignal(this.qrPollIntervalMs, signal);
    }

    if (!signal.aborted && !this.stopped) {
      this.callbacks.onStatus({
        type: "im_status",
        botId: this.config.botId,
        triggerId: this.config.triggerId,
        provider: "wechat",
        status: "expired",
        sessionId: qrcode,
        error: "QR code expired",
      });
    }
  }

  private async deliverInboundWithRetry(
    event: WeChatInboundEvent,
    signal: AbortSignal,
  ): Promise<void> {
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= MAX_INBOUND_DELIVERY_ATTEMPTS; attempt += 1) {
      if (signal.aborted || this.stopped) {
        throw new Error("WeChat adapter stopped during inbound delivery");
      }
      try {
        await this.callbacks.onInboundMessage(event);
        return;
      } catch (err) {
        lastError = err;
        if (attempt >= MAX_INBOUND_DELIVERY_ATTEMPTS) break;
        const delayMs = this.inboundRetryDelayMs * attempt;
        this.logger?.warn("wechat inbound delivery failed; retrying in memory", {
          triggerId: this.config.triggerId,
          botId: this.config.botId,
          externalDeliveryId: event.externalDeliveryId,
          attempt,
          maxAttempts: MAX_INBOUND_DELIVERY_ATTEMPTS,
          delayMs,
          err: err instanceof Error ? err.message : String(err),
        });
        await sleepWithSignal(delayMs, signal);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private ensurePollLoop(): void {
    if (this.pollAbort || this.stopped || !this.config.enabled || !this.state.token) return;
    const abort = new AbortController();
    this.pollAbort = abort;
    void this.runPollLoop(abort.signal);
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 2_000;
    let pollTimeoutMs = this.defaultPollTimeoutMs;
    this.logger?.info("wechat getupdates loop started", {
      triggerId: this.config.triggerId,
      botId: this.config.botId,
      baseUrl: this.state.baseUrl,
    });
    while (!signal.aborted && !this.stopped && this.config.enabled && this.state.token) {
      const reqAbort = new AbortController();
      let timedOut = false;
      const onParentAbort = () => reqAbort.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const timeout = setTimeout(() => {
        timedOut = true;
        reqAbort.abort();
      }, pollTimeoutMs);

      try {
        const body = JSON.stringify({
          get_updates_buf: this.state.cursor,
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        });
        const res = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/getupdates`, {
          method: "POST",
          headers: ilinkPostHeaders(this.state.token, body),
          body,
          signal: reqAbort.signal,
        });
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);

        const data = (await res.json().catch(() => null)) as {
          ret?: number;
          errcode?: number;
          errmsg?: string;
          msg?: string;
          longpolling_timeout_ms?: number;
          get_updates_buf?: string;
          msgs?: Array<{
            message_id?: string | number;
            from_user_id?: string;
            message_type?: number;
            context_token?: string;
            create_time_ms?: number;
            item_list?: IlinkMessageItem[];
          }>;
        } | null;

        if (
          typeof data?.longpolling_timeout_ms === "number" &&
          Number.isFinite(data.longpolling_timeout_ms) &&
          data.longpolling_timeout_ms > 0
        ) {
          pollTimeoutMs = Math.min(
            MAX_ILINK_POLL_TIMEOUT_MS,
            Math.max(MIN_ILINK_POLL_TIMEOUT_MS, data.longpolling_timeout_ms),
          );
        }

        if (isSessionExpiredResponse(data)) {
          this.logger?.warn("wechat session expired in getupdates", {
            triggerId: this.config.triggerId,
            ret: data?.ret ?? null,
            errcode: data?.errcode ?? null,
            errmsg: data?.errmsg ?? data?.msg ?? null,
          });
          this.stopPollLoop();
          this.callbacks.onStatus({
            type: "im_status",
            botId: this.config.botId,
            triggerId: this.config.triggerId,
            provider: "wechat",
            status: "session_expired",
            botAccountLabel: this.state.accountId,
            error: "WeChat session expired — scan QR code to reconnect",
          });
          return;
        }

        if (!res.ok || hasIlinkApiError(data)) {
          this.logger?.warn("wechat getupdates error response", {
            triggerId: this.config.triggerId,
            status: res.status,
            ret: data?.ret ?? null,
            errcode: data?.errcode ?? null,
            errmsg: data?.errmsg ?? data?.msg ?? null,
            backoffMs,
          });
          await sleepWithSignal(backoffMs, signal);
          backoffMs = Math.min(30_000, backoffMs * 2);
          continue;
        }

        backoffMs = 2_000;
        const msgs = Array.isArray(data?.msgs) ? data.msgs : [];
        let batchDelivered = true;

        for (const msg of msgs) {
          // Skip explicit bot-echo frames (message_type === 2) and self-authored messages.
          // Do not drop messages when message_type is omitted by upstream.
          if (msg.message_type !== undefined && msg.message_type !== 1) continue;
          const senderId = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
          if (!senderId || (this.state.accountId && senderId === this.state.accountId)) continue;

          const itemList = Array.isArray(msg.item_list) ? msg.item_list : [];
          const text = extractTextFromItems(itemList);
          const hasMedia = itemList.some(
            (item) =>
              itemHasDownloadableMedia(item) ||
              Boolean(item.ref_msg?.message_item && itemHasDownloadableMedia(item.ref_msg.message_item)),
          );
          if (!text && !hasMedia) continue;

          const externalDeliveryId = msg.message_id !== undefined ? `wx_${String(msg.message_id)}` : null;
          const idDedupKey = externalDeliveryId ? `id:${externalDeliveryId}` : "";
          const contentDedupKey = text
            ? `content:${senderId}:${md5Hex(Buffer.from(text, "utf8"))}`
            : "";
          if (
            (idDedupKey && this.isDuplicate(idDedupKey)) ||
            (contentDedupKey && this.isDuplicate(contentDedupKey))
          ) {
            continue;
          }

          if (!isAllowed(this.config, senderId, this.state.ownerUserId)) {
            await this.callbacks.onBlockedMessage({
              trigger: this.config,
              senderId,
              senderLabel: senderId,
              text: text || "(attachment)",
              externalDeliveryId,
            });
            this.markSeen([idDedupKey, contentDedupKey]);
            continue;
          }

          const attachments = hasMedia ? await this.downloadInboundMediaItems(itemList) : [];
          if (!text && attachments.length === 0) continue;

          const ref = newWeChatReplyRef();
          const contextToken = typeof msg.context_token === "string" ? msg.context_token : "";
          this.state.replyRefs[ref] = {
            peerUserId: senderId,
            contextToken,
            updatedAtMs: Date.now(),
          };
          this.saveState();

          const timeIso = typeof msg.create_time_ms === "number" && msg.create_time_ms > 0
            ? new Date(msg.create_time_ms).toISOString()
            : new Date().toISOString();

          try {
            await this.deliverInboundWithRetry(
              {
                trigger: this.config,
                ref,
                senderId,
                senderLabel: senderId,
                text,
                attachments,
                timeIso,
                externalDeliveryId,
              },
              signal,
            );
            this.markSeen([idDedupKey, contentDedupKey]);
          } catch (err) {
            batchDelivered = false;
            this.logger?.warn("wechat inbound delivery failed; deferring cursor advance", {
              triggerId: this.config.triggerId,
              botId: this.config.botId,
              externalDeliveryId,
              err: err instanceof Error ? err.message : String(err),
            });
            break;
          }
        }

        // Persist the advanced cursor only after every message in this batch was delivered.
        if (
          batchDelivered &&
          typeof data?.get_updates_buf === "string" &&
          data.get_updates_buf !== this.state.cursor
        ) {
          this.state.cursor = data.get_updates_buf;
          this.saveState();
        } else if (!batchDelivered) {
          await sleepWithSignal(backoffMs, signal);
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      } catch (err) {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);
        if (signal.aborted || this.stopped) return;
        if (timedOut) {
          // Normal idle long-poll timeout — immediately resume polling with zero backoff.
          backoffMs = 2_000;
          continue;
        }
        this.logger?.warn("wechat getupdates network error", {
          triggerId: this.config.triggerId,
          backoffMs,
          err: err instanceof Error ? err.message : String(err),
        });
        await sleepWithSignal(backoffMs, signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }

  private async postSendMessageItems(
    entry: WeChatReplyRefEntry,
    items: readonly Record<string, unknown>[],
  ): Promise<{ ok: true; messageId: string | null } | { ok: false; status: number; error: string }> {
    const token = this.state.token;
    if (!token) {
      return { ok: false, status: 409, error: "WeChat is not linked — scan QR code first" };
    }

    let contextToken = entry.contextToken;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const clientId = `alook_${randomUUID()}`;
      const msgPayload: Record<string, unknown> = {
        from_user_id: "",
        to_user_id: entry.peerUserId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: items,
      };
      if (contextToken) {
        msgPayload.context_token = contextToken;
      }
      const body = JSON.stringify({
        msg: msgPayload,
        base_info: { channel_version: ILINK_CHANNEL_VERSION },
      });

      try {
        const res = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/sendmessage`, {
          method: "POST",
          headers: ilinkPostHeaders(token, body),
          body,
        });
        const data = (await res.json().catch(() => null)) as IlinkApiErrorLike | null;

        if (isSessionExpiredResponse(data)) {
          // Hermes #80125 fallback: a stale context_token can return -14 or -2 ("prepare failed" /
          // "unknown error"). Retry once without context_token before failing the send.
          if (attempt === 0 && contextToken) {
            this.logger?.warn("wechat sendmessage stale context_token; retrying tokenless", {
              triggerId: this.config.triggerId,
              ret: data?.ret ?? null,
              errcode: data?.errcode ?? null,
              errmsg: data?.errmsg ?? data?.msg ?? null,
            });
            contextToken = "";
            entry.contextToken = "";
            continue;
          }
          if (data?.errcode === SESSION_EXPIRED_ERRCODE || data?.ret === SESSION_EXPIRED_ERRCODE) {
            this.stopPollLoop();
            this.callbacks.onStatus({
              type: "im_status",
              botId: this.config.botId,
              triggerId: this.config.triggerId,
              provider: "wechat",
              status: "session_expired",
              botAccountLabel: this.state.accountId,
              error: "WeChat session expired — scan QR code to reconnect",
            });
            return { ok: false, status: 409, error: "WeChat session expired" };
          }
          return {
            ok: false,
            status: 409,
            error: data?.errmsg || data?.msg || "WeChat session not ready — ask the user to message the bot first",
          };
        }

        if (!res.ok || hasIlinkApiError(data)) {
          this.logger?.warn("wechat sendmessage failed", {
            triggerId: this.config.triggerId,
            status: res.status,
            ret: data?.ret ?? null,
            errcode: data?.errcode ?? null,
            errmsg: data?.errmsg ?? data?.msg ?? null,
          });
          return {
            ok: false,
            status: 502,
            error: data?.errmsg || data?.msg || `WeChat sendmessage failed (${res.status})`,
          };
        }
        return { ok: true, messageId: clientId };
      } catch (err) {
        return {
          ok: false,
          status: 502,
          error: err instanceof Error ? err.message : "WeChat iLink unreachable",
        };
      }
    }

    return { ok: false, status: 502, error: "WeChat sendmessage failed" };
  }

  private async uploadOutboundMediaToCdn(
    entry: WeChatReplyRefEntry,
    att: WeChatOutboundAttachment,
  ): Promise<
    | { ok: true; item: Record<string, unknown> }
    | { ok: false; status: number; error: string }
  > {
    if (!this.state.token) {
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

    const aesKey = randomBytes(16);
    const aesKeyHex = aesKey.toString("hex");
    const filekey = randomBytes(16).toString("hex");
    const rawsize = att.bytes.byteLength;
    const rawfilemd5 = md5Hex(att.bytes);
    const ciphertext = encryptIlinkMedia(att.bytes, aesKey);
    const filesize = ciphertext.byteLength;

    try {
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
      const upUrlRes = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/getuploadurl`, {
        method: "POST",
        headers: ilinkPostHeaders(this.state.token, upBody),
        body: upBody,
      });
      const upUrlData = (await upUrlRes.json().catch(() => null)) as {
        ret?: number;
        errcode?: number;
        errmsg?: string;
        msg?: string;
        upload_param?: string;
        upload_full_url?: string;
      } | null;

      if (upUrlData?.errcode === SESSION_EXPIRED_ERRCODE || upUrlData?.ret === SESSION_EXPIRED_ERRCODE) {
        this.stopPollLoop();
        this.callbacks.onStatus({
          type: "im_status",
          botId: this.config.botId,
          triggerId: this.config.triggerId,
          provider: "wechat",
          status: "session_expired",
          botAccountLabel: this.state.accountId,
          error: "WeChat session expired — scan QR code to reconnect",
        });
        return { ok: false, status: 409, error: "WeChat session expired" };
      }
      const uploadParam = typeof upUrlData?.upload_param === "string" ? upUrlData.upload_param : "";
      const uploadUrl =
        typeof upUrlData?.upload_full_url === "string" && isAllowedUploadUrl(upUrlData.upload_full_url, this.cdnBaseUrl)
          ? upUrlData.upload_full_url
          : uploadParam
            ? `${this.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
            : "";
      if (!upUrlRes.ok || hasIlinkApiError(upUrlData) || !uploadUrl) {
        return {
          ok: false,
          status: 502,
          error: upUrlData?.errmsg || upUrlData?.msg || `WeChat getuploadurl failed (${upUrlRes.status})`,
        };
      }

      const cdnRes = await this.fetchImpl(uploadUrl, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(ciphertext),
      });
      if (!cdnRes.ok) {
        return { ok: false, status: 502, error: `WeChat CDN upload failed (${cdnRes.status})` };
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
      return {
        ok: false,
        status: 502,
        error: err instanceof Error ? err.message : "WeChat CDN upload unreachable",
      };
    }
  }

  async sendMessage(
    ref: string,
    text: string,
    attachments: readonly WeChatOutboundAttachment[] = [],
  ): Promise<{ ok: true; messageId: string | null } | { ok: false; status: number; error: string }> {
    if (!this.config.enabled) {
      return { ok: false, status: 409, error: "WeChat IM trigger is paused" };
    }
    if (!this.state.token) {
      return { ok: false, status: 409, error: "WeChat is not linked — scan QR code first" };
    }
    const entry = this.state.replyRefs[ref];
    if (!entry) {
      return { ok: false, status: 404, error: "WeChat reply ref not found" };
    }

    let lastMessageId: string | null = null;
    for (const chunk of splitWeChatText(text)) {
      const textRes = await this.postSendMessageItems(entry, [{ type: 1, text_item: { text: chunk } }]);
      if (!textRes.ok) return textRes;
      lastMessageId = textRes.messageId;
    }

    for (const att of attachments) {
      const uploaded = await this.uploadOutboundMediaToCdn(entry, att);
      if (!uploaded.ok) return uploaded;
      const mediaRes = await this.postSendMessageItems(entry, [uploaded.item]);
      if (!mediaRes.ok) return mediaRes;
      lastMessageId = mediaRes.messageId;
    }

    return { ok: true, messageId: lastMessageId };
  }
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
