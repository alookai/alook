import type { ExternalSendFailedAttachment } from "@alook/shared";
import type { Logger } from "../logger.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type {
  DaemonImTriggerConfig,
  ImStatusFrame,
} from "../server/contract.js";

export const DEFAULT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_ILINK_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const ILINK_APP_ID = "bot";
export const ILINK_CHANNEL_VERSION = "2.2.0";
export const ILINK_APP_CLIENT_VERSION = String((2 << 16) | (2 << 8) | 0);
export const DEFAULT_ILINK_POLL_TIMEOUT_MS = 35_000;
export const MIN_ILINK_POLL_TIMEOUT_MS = 5_000;
export const MAX_ILINK_POLL_TIMEOUT_MS = 120_000;
export const ILINK_QR_TTL_MS = 5 * 60 * 1000;
export const ILINK_QR_POLL_INTERVAL_MS = 2_000;
export const MAX_LOCAL_REPLY_REFS = 500;
export const MAX_LOCAL_MEDIA_FILES = 100;
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_INBOUND_ATTACHMENTS = 4;
export const MAX_WECHAT_TEXT_CHUNK = 2_000;
export const MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;
export const MAX_INBOUND_DELIVERY_ATTEMPTS = 3;
export const DEFAULT_INBOUND_RETRY_DELAY_MS = 1_000;
export const SESSION_EXPIRED_ERRCODE = -14;
export const RATE_LIMIT_ERRCODE = -2;
export const ALLOWED_ILINK_CDN_HOSTS = new Set([
  "novac2c.cdn.weixin.qq.com",
  "ilinkai.weixin.qq.com",
  "wx.qlogo.cn",
  "thirdwx.qlogo.cn",
  "res.wx.qq.com",
  "mmbiz.qpic.cn",
  "mmbiz.qlogo.cn",
]);

export type WeChatLogger = Pick<Logger, "debug" | "info" | "warn" | "error">;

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

interface WeChatBlockedEvent {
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
  pollCircuitBreakerThreshold?: number;
  maxPollBackoffMs?: number;
  backoffBaseMs?: number;
  random?: () => number;
  cdnBaseUrl?: string;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  logger?: WeChatLogger;
}

export type WeChatSendResult =
  | {
      ok: true;
      messageId: string | null;
      attachmentCount?: number;
      failedAttachments?: ExternalSendFailedAttachment[];
    }
  | { ok: false; status: number; error: string };

export interface IlinkCdnMediaField {
  encrypt_query_param?: string;
  full_url?: string;
  aes_key?: string;
  encrypt_type?: number;
}

interface IlinkRefMessage {
  title?: string;
  message_item?: IlinkMessageItem;
}

export interface IlinkMessageItem {
  type?: number;
  text_item?: { text?: string };
  ref_msg?: IlinkRefMessage;
  image_item?: { media?: IlinkCdnMediaField; aeskey?: string };
  voice_item?: { media?: IlinkCdnMediaField; text?: string };
  file_item?: { media?: IlinkCdnMediaField; file_name?: string; len?: string };
  video_item?: { media?: IlinkCdnMediaField };
}

export interface IlinkApiErrorLike {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msg?: string;
}

interface IlinkGetUpdatesMessage {
  message_id?: string | number;
  from_user_id?: string;
  message_type?: number;
  context_token?: string;
  create_time_ms?: number;
  item_list?: IlinkMessageItem[];
}

export interface IlinkGetUpdatesResponse extends IlinkApiErrorLike {
  longpolling_timeout_ms?: number;
  get_updates_buf?: string;
  msgs?: IlinkGetUpdatesMessage[];
}
