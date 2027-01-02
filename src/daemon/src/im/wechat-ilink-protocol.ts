import { createHash, randomBytes } from "node:crypto";
import type { DaemonImTriggerConfig } from "../server/contract.js";
import {
  ALLOWED_ILINK_CDN_HOSTS,
  ILINK_APP_CLIENT_VERSION,
  ILINK_APP_ID,
  MAX_WECHAT_TEXT_CHUNK,
  RATE_LIMIT_ERRCODE,
  SESSION_EXPIRED_ERRCODE,
  type IlinkApiErrorLike,
  type IlinkMessageItem,
} from "./wechat-ilink-types.js";

export function md5Hex(data: Uint8Array): string {
  return createHash("md5").update(data).digest("hex");
}

function randomWeChatUinHeader(): string {
  const num = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), "utf8").toString("base64");
}

export function ilinkGetHeaders(): Record<string, string> {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

export function ilinkPostHeaders(token: string, body: string): Record<string, string> {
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

export function isSessionExpiredResponse(data: IlinkApiErrorLike | null | undefined): boolean {
  if (!data) return false;
  return (
    data.errcode === SESSION_EXPIRED_ERRCODE ||
    data.ret === SESSION_EXPIRED_ERRCODE ||
    isStaleSessionResponse(data)
  );
}

export function hasIlinkApiError(data: IlinkApiErrorLike | null | undefined): boolean {
  if (!data) return false;
  return (
    (data.ret !== undefined && data.ret !== 0) ||
    (data.errcode !== undefined && data.errcode !== 0)
  );
}

function isAllowedWeChatApiHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "weixin.qq.com" || lower.endsWith(".weixin.qq.com");
}

function isAllowedWeChatCdnHost(host: string): boolean {
  const lower = host.toLowerCase();
  return ALLOWED_ILINK_CDN_HOSTS.has(lower) || isAllowedWeChatApiHost(lower);
}

function isStrictHttpsUrl(parsed: URL): boolean {
  return (
    parsed.protocol === "https:"
    && !parsed.username
    && !parsed.password
    && (!parsed.port || parsed.port === "443")
  );
}

export function sanitizeWeChatBaseUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed || /[\s\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (!isStrictHttpsUrl(parsed) || !isAllowedWeChatApiHost(parsed.hostname)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isAllowedWeChatMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isStrictHttpsUrl(parsed) && isAllowedWeChatCdnHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function isAllowedUploadUrl(rawUrl: string, _cdnBaseUrl?: string): boolean {
  return isAllowedWeChatMediaUrl(rawUrl);
}

export function isAllowedInboundMediaUrl(rawUrl: string, _cdnBaseUrl?: string): boolean {
  return isAllowedWeChatMediaUrl(rawUrl);
}

export function sanitizeRedirectBaseUrl(redirectHost: string): string | null {
  const raw = redirectHost.trim();
  if (!raw || /^http:\/\//i.test(raw)) return null;
  const trimmed = raw.replace(/^https:\/\//i, "").replace(/\/+$/, "");
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  return sanitizeWeChatBaseUrl(`https://${trimmed}`);
}

export function extractTextFromItems(items: readonly IlinkMessageItem[], depth = 0): string {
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

export function itemHasDownloadableMedia(item: IlinkMessageItem): boolean {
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

export function newWeChatReplyRef(): string {
  return `ext_wx_${randomBytes(9).toString("base64url")}`;
}

export function isAllowedSender(
  config: DaemonImTriggerConfig,
  senderId: string,
  ownerUserId: string | null,
): boolean {
  if (config.accessPolicy === "anyone") return true;
  const target = senderId.trim().toLowerCase();
  if (ownerUserId && ownerUserId.trim().toLowerCase() === target) return true;
  return config.allowedSenders.some((entry) => entry.trim().toLowerCase() === target);
}

export function sanitizeSegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9_-]/g, "_") || "_";
}

export function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
