import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  DaemonImTriggerConfig,
  ImStatusFrame,
} from "../server/contract.js";

const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const ILINK_CHANNEL_VERSION = "1.0.2";
const ILINK_POLL_TIMEOUT_MS = 38_000;
const ILINK_QR_TTL_MS = 5 * 60 * 1000;
const ILINK_QR_POLL_INTERVAL_MS = 2_000;
const MAX_LOCAL_REPLY_REFS = 500;
const MAX_LOCAL_MEDIA_FILES = 100;
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_INBOUND_ATTACHMENTS = 4;
const SESSION_EXPIRED_ERRCODE = -14;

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
  cdnBaseUrl?: string;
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
  aes_key?: string;
  encrypt_type?: number;
}

interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  image_item?: { media?: IlinkCdnMediaField; aeskey?: string };
  voice_item?: { media?: IlinkCdnMediaField; text?: string };
  file_item?: { media?: IlinkCdnMediaField; file_name?: string; len?: string };
  video_item?: { media?: IlinkCdnMediaField };
}

function randomWeChatUinHeader(): string {
  const num = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(num), "utf8").toString("base64");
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
  private readonly cdnBaseUrl: string;

  constructor(
    private readonly stateRootDir: string,
    config: DaemonImTriggerConfig,
    private readonly callbacks: WeChatAdapterCallbacks,
  ) {
    this.config = config;
    this.fetchImpl = callbacks.fetchImpl ?? fetch;
    this.qrPollIntervalMs = callbacks.pollIntervalMs ?? ILINK_QR_POLL_INTERVAL_MS;
    this.cdnBaseUrl = (callbacks.cdnBaseUrl ?? DEFAULT_ILINK_CDN_BASE_URL).replace(/\/+$/, "");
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
    const results: WeChatInboundAttachment[] = [];
    for (const item of items) {
      if (results.length >= MAX_INBOUND_ATTACHMENTS) break;
      let encryptParam: string | undefined;
      let rawAesKey: string | undefined;
      let filename = "attachment.bin";
      let contentType = "application/octet-stream";

      if (item.type === 2 && item.image_item?.media?.encrypt_query_param) {
        encryptParam = item.image_item.media.encrypt_query_param;
        rawAesKey = item.image_item.aeskey ?? item.image_item.media.aes_key;
        filename = "image.jpg";
        contentType = "image/jpeg";
      } else if (item.type === 3 && item.voice_item?.media?.encrypt_query_param) {
        encryptParam = item.voice_item.media.encrypt_query_param;
        rawAesKey = item.voice_item.media.aes_key;
        filename = "voice.silk";
        contentType = "audio/silk";
      } else if (item.type === 4 && item.file_item?.media?.encrypt_query_param) {
        encryptParam = item.file_item.media.encrypt_query_param;
        rawAesKey = item.file_item.media.aes_key;
        filename = sanitizeFilename(item.file_item.file_name ?? "", "file.bin");
        contentType = inferMimeFromFilename(filename, "application/octet-stream");
      } else if (item.type === 5 && item.video_item?.media?.encrypt_query_param) {
        encryptParam = item.video_item.media.encrypt_query_param;
        rawAesKey = item.video_item.media.aes_key;
        filename = "video.mp4";
        contentType = "video/mp4";
      } else {
        continue;
      }

      try {
        const res = await this.fetchImpl(
          `${this.cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptParam)}`,
          { method: "GET" },
        );
        if (!res.ok) continue;
        const rawBytes = await readBoundedBytes(res, MAX_MEDIA_BYTES);
        if (!rawBytes) continue;

        let plainBytes: Uint8Array = rawBytes;
        if (rawAesKey) {
          const parsedKey = parseIlinkAesKey(rawAesKey);
          if (!parsedKey) continue;
          plainBytes = decryptIlinkMedia(rawBytes, parsedKey);
        }
        results.push(this.saveInboundMediaFile(plainBytes, filename, contentType));
      } catch {
        // Best-effort per media item so one corrupt CDN file does not drop the message.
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

  async startQrLogin(requestId: string): Promise<void> {
    this.stopQrLoop();
    const abort = new AbortController();
    this.qrAbort = abort;

    try {
      const res = await this.fetchImpl(
        `${this.state.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=3`,
        { method: "GET", signal: abort.signal },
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
    while (!signal.aborted && !this.stopped && Date.now() < deadlineMs) {
      try {
        const res = await this.fetchImpl(
          `${this.state.baseUrl}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
          {
            method: "GET",
            headers: { "iLink-App-ClientVersion": "1" },
            signal,
          },
        );
        const data = (await res.json().catch(() => null)) as {
          status?: string;
          bot_token?: string;
          ilink_bot_id?: string;
          ilink_user_id?: string;
          baseurl?: string;
        } | null;

        const status = data?.status ?? "wait";
        if (status === "scaned" && lastStatus !== "scaned") {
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
          }
          this.state.cursor = "";
          this.saveState();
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
      } catch {
        if (signal.aborted || this.stopped) return;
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

  private ensurePollLoop(): void {
    if (this.pollAbort || this.stopped || !this.config.enabled || !this.state.token) return;
    const abort = new AbortController();
    this.pollAbort = abort;
    void this.runPollLoop(abort.signal);
  }

  private async runPollLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 2_000;
    while (!signal.aborted && !this.stopped && this.config.enabled && this.state.token) {
      const reqAbort = new AbortController();
      const onParentAbort = () => reqAbort.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const timeout = setTimeout(() => reqAbort.abort(), ILINK_POLL_TIMEOUT_MS);

      try {
        const res = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/getupdates`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.state.token}`,
            AuthorizationType: "ilink_bot_token",
            "X-WECHAT-UIN": randomWeChatUinHeader(),
          },
          body: JSON.stringify({
            get_updates_buf: this.state.cursor,
            base_info: { channel_version: ILINK_CHANNEL_VERSION },
          }),
          signal: reqAbort.signal,
        });
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);

        const data = (await res.json().catch(() => null)) as {
          ret?: number;
          errcode?: number;
          errmsg?: string;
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

        if (data?.errcode === SESSION_EXPIRED_ERRCODE) {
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

        if (!res.ok || (data?.ret !== undefined && data.ret !== 0)) {
          await sleepWithSignal(backoffMs, signal);
          backoffMs = Math.min(30_000, backoffMs * 2);
          continue;
        }

        backoffMs = 2_000;
        if (typeof data?.get_updates_buf === "string" && data.get_updates_buf !== this.state.cursor) {
          this.state.cursor = data.get_updates_buf;
          this.saveState();
        }

        const msgs = Array.isArray(data?.msgs) ? data.msgs : [];
        for (const msg of msgs) {
          // Only process inbound user messages (message_type === 1).
          if (msg.message_type !== 1) continue;
          const senderId = typeof msg.from_user_id === "string" ? msg.from_user_id.trim() : "";
          if (!senderId) continue;
          const itemList = Array.isArray(msg.item_list) ? msg.item_list : [];
          const textParts: string[] = [];
          let hasMedia = false;
          for (const item of itemList) {
            if (item.type === 1 && typeof item.text_item?.text === "string" && item.text_item.text.trim()) {
              textParts.push(item.text_item.text.trim());
            } else if (item.type === 3) {
              if (typeof item.voice_item?.text === "string" && item.voice_item.text.trim()) {
                textParts.push(item.voice_item.text.trim());
              }
              if (item.voice_item?.media?.encrypt_query_param) hasMedia = true;
            } else if (
              (item.type === 2 && item.image_item?.media?.encrypt_query_param) ||
              (item.type === 4 && item.file_item?.media?.encrypt_query_param) ||
              (item.type === 5 && item.video_item?.media?.encrypt_query_param)
            ) {
              hasMedia = true;
            }
          }
          const text = textParts.join("\n").trim();
          if (!text && !hasMedia) continue;

          const externalDeliveryId = msg.message_id !== undefined ? `wx_${String(msg.message_id)}` : null;

          if (!isAllowed(this.config, senderId, this.state.ownerUserId)) {
            await this.callbacks.onBlockedMessage({
              trigger: this.config,
              senderId,
              senderLabel: senderId,
              text: text || "(attachment)",
              externalDeliveryId,
            });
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

          await this.callbacks.onInboundMessage({
            trigger: this.config,
            ref,
            senderId,
            senderLabel: senderId,
            text,
            attachments,
            timeIso,
            externalDeliveryId,
          });
        }
      } catch {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);
        if (signal.aborted || this.stopped) return;
        await sleepWithSignal(backoffMs, signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }

  private async postSendMessageItems(
    entry: WeChatReplyRefEntry,
    items: readonly Record<string, unknown>[],
  ): Promise<{ ok: true; messageId: string | null } | { ok: false; status: number; error: string }> {
    const clientId = `alook_${randomUUID()}`;
    try {
      const res = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.state.token}`,
          AuthorizationType: "ilink_bot_token",
          "X-WECHAT-UIN": randomWeChatUinHeader(),
        },
        body: JSON.stringify({
          msg: {
            from_user_id: "",
            to_user_id: entry.peerUserId,
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: items,
            context_token: entry.contextToken,
          },
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ret?: number;
        errcode?: number;
        errmsg?: string;
      } | null;

      if (data?.errcode === SESSION_EXPIRED_ERRCODE) {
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
      if (!res.ok || (data?.ret !== undefined && data.ret !== 0)) {
        return { ok: false, status: 502, error: data?.errmsg || `WeChat sendmessage failed (${res.status})` };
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

  private async uploadOutboundMediaToCdn(
    entry: WeChatReplyRefEntry,
    att: WeChatOutboundAttachment,
  ): Promise<
    | { ok: true; item: Record<string, unknown> }
    | { ok: false; status: number; error: string }
  > {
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
      const upUrlRes = await this.fetchImpl(`${this.state.baseUrl}/ilink/bot/getuploadurl`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.state.token}`,
          AuthorizationType: "ilink_bot_token",
          "X-WECHAT-UIN": randomWeChatUinHeader(),
        },
        body: JSON.stringify({
          filekey,
          media_type: mediaType,
          to_user_id: entry.peerUserId,
          rawsize,
          rawfilemd5,
          filesize,
          no_need_thumb: true,
          aeskey: aesKeyHex,
          base_info: { channel_version: ILINK_CHANNEL_VERSION },
        }),
      });
      const upUrlData = (await upUrlRes.json().catch(() => null)) as {
        ret?: number;
        errcode?: number;
        errmsg?: string;
        upload_param?: string;
        upload_full_url?: string;
      } | null;

      if (upUrlData?.errcode === SESSION_EXPIRED_ERRCODE) {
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
      if (!upUrlRes.ok || (upUrlData?.ret !== undefined && upUrlData.ret !== 0) || !uploadUrl) {
        return {
          ok: false,
          status: 502,
          error: upUrlData?.errmsg || `WeChat getuploadurl failed (${upUrlRes.status})`,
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
    const trimmedText = text.trim();
    if (trimmedText) {
      const textRes = await this.postSendMessageItems(entry, [{ type: 1, text_item: { text: trimmedText } }]);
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
