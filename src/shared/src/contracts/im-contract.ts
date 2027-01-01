import { z } from "zod";
import {
  BOT_EMAIL_PROVIDERS,
  EMAIL_BODY_MAX_LENGTH,
  EMAIL_FOLDER_MAX_LENGTH,
  EMAIL_MAX_ATTACHMENTS,
  EmailApproveSendCommandSchema,
  EmailConnectCommandSchema,
  EmailOutboundPolicySchema,
  EmailReadScopeSchema,
  EmailReplyModeSchema,
  MailSendApprovalSummarySchema,
  SafeEmailHeaderStringSchema,
  StrictEmailAddressSchema,
  isEmailReplyRef,
} from "./email-trigger-contract";
import { OwnerAuthEnvelopeSchema } from "./owner-auth-contract";

export const IM_CONNECTOR_CAPABILITY = "im-connector-v1";

export const BOT_IM_PROVIDERS = ["telegram", "feishu", "lark", "slack", "wechat"] as const;
export const BotImProviderSchema = z.enum(BOT_IM_PROVIDERS);
export type BotImProvider = z.infer<typeof BotImProviderSchema>;

export const BOT_DAEMON_IM_PROVIDERS = ["wechat"] as const;
export const BotDaemonImProviderSchema = z.enum(BOT_DAEMON_IM_PROVIDERS);

export const BOT_DAEMON_TRIGGER_PROVIDERS = ["wechat", "gmail"] as const;
export const BotDaemonTriggerProviderSchema = z.enum(BOT_DAEMON_TRIGGER_PROVIDERS);
export type BotDaemonTriggerProvider = z.infer<typeof BotDaemonTriggerProviderSchema>;

export const BOT_IM_ACCESS_POLICIES = ["allowlist", "anyone"] as const;
export const BotImAccessPolicySchema = z.enum(BOT_IM_ACCESS_POLICIES);
export type BotImAccessPolicy = z.infer<typeof BotImAccessPolicySchema>;

export const BOT_IM_QR_STATUSES = [
  "idle",
  "pending",
  "scanned",
  "confirmed",
  "expired",
  "error",
] as const;
export const BotImQrStatusSchema = z.enum(BOT_IM_QR_STATUSES);
export type BotImQrStatus = z.infer<typeof BotImQrStatusSchema>;

export const BOT_IM_DAEMON_STATUSES = [
  "scan_required",
  "connected",
  "session_expired",
  "error",
] as const;
export const BotImDaemonStatusSchema = z.enum(BOT_IM_DAEMON_STATUSES);
export type BotImDaemonStatus = z.infer<typeof BotImDaemonStatusSchema>;

export const BOT_IM_STATUS_FRAME_STATUSES = [
  "pending",
  "scanned",
  "confirmed",
  "expired",
  "error",
  "session_expired",
  "connected",
  "scan_required",
] as const;
export const BotImStatusFrameStatusSchema = z.enum(BOT_IM_STATUS_FRAME_STATUSES);

export const BOT_IM_MAX_ALLOWED_SENDERS = 200;
export const BOT_IM_SENDER_ID_MAX_LENGTH = 128;
export const BOT_IM_EXTERNAL_REF_MAX_LENGTH = 64;
export const BOT_IM_EXTERNAL_SEND_MAX_BYTES = 4096;
export const BOT_IM_MAX_ATTACHMENTS = 4;

export const BotImAttachmentRefSchema = z.strictObject({
  id: z.string().min(1).max(128).optional(),
  path: z.string().min(1).max(1024).optional(),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128),
  size: z.number().int().nonnegative(),
});
export type BotImAttachmentRef = z.infer<typeof BotImAttachmentRefSchema>;

export const ImQrStartCommandSchema = z.strictObject({
  type: z.literal("im:qr_start"),
  requestId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  triggerId: z.string().min(1).max(128),
  provider: BotDaemonImProviderSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export type ImQrStartCommand = z.infer<typeof ImQrStartCommandSchema>;

export const ImConfigSyncCommandSchema = z.strictObject({
  type: z.literal("im:config_sync"),
  botId: z.string().min(1).max(128),
  triggerId: z.string().min(1).max(128),
  provider: BotDaemonTriggerProviderSchema,
  action: z.enum(["upsert", "delete", "allow_sender", "set_enabled"]),
  senderId: z.string().min(1).max(BOT_IM_SENDER_ID_MAX_LENGTH).optional(),
  enabled: z.boolean().optional(),
  name: z.string().min(1).max(80).optional(),
  accessPolicy: BotImAccessPolicySchema.optional(),
  allowedSenders: z.array(z.string().min(1).max(BOT_IM_SENDER_ID_MAX_LENGTH)).max(BOT_IM_MAX_ALLOWED_SENDERS).optional(),
  instruction: z.string().max(500).optional(),
  accountEmail: StrictEmailAddressSchema.nullable().optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  replyMode: EmailReplyModeSchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export type ImConfigSyncCommand = z.infer<typeof ImConfigSyncCommandSchema>;

export const ImCommandSchema = z.discriminatedUnion("type", [
  ImQrStartCommandSchema,
  ImConfigSyncCommandSchema,
  EmailConnectCommandSchema,
  EmailApproveSendCommandSchema,
]);
export type ImCommand = z.infer<typeof ImCommandSchema>;

export const ImStatusFrameSchema = z.strictObject({
  type: z.literal("im_status"),
  requestId: z.string().min(1).max(128).optional(),
  botId: z.string().min(1).max(128),
  triggerId: z.string().min(1).max(128),
  provider: BotDaemonTriggerProviderSchema,
  status: BotImStatusFrameStatusSchema,
  sessionId: z.string().min(1).max(128).nullable().optional(),
  qrUrl: z.string().min(1).max(2048).nullable().optional(),
  expiresAt: z.iso.datetime().nullable().optional(),
  botAccountLabel: z.string().max(128).nullable().optional(),
  error: z.string().max(512).nullable().optional(),
});
export type ImStatusFrame = z.infer<typeof ImStatusFrameSchema>;

export const ExternalSendRequestSchema = z
  .strictObject({
    externalRef: z.string().trim().min(1).max(BOT_IM_EXTERNAL_REF_MAX_LENGTH),
    text: z.string().trim().max(EMAIL_BODY_MAX_LENGTH).optional().default(""),
    attachments: z
      .array(z.string().trim().min(1).max(128))
      .max(EMAIL_MAX_ATTACHMENTS)
      .optional(),
  })
  .superRefine((value, ctx) => {
    const attachmentCount = value.attachments?.length ?? 0;
    if (value.text.length === 0 && attachmentCount === 0) {
      ctx.addIssue({ code: "custom", message: "Either text or at least one attachment is required" });
    }
    if (!isEmailReplyRef(value.externalRef)) {
      if (value.text.length > BOT_IM_EXTERNAL_SEND_MAX_BYTES) {
        ctx.addIssue({
          code: "too_big",
          origin: "string",
          maximum: BOT_IM_EXTERNAL_SEND_MAX_BYTES,
          inclusive: true,
          path: ["text"],
          message: `External IM text must be at most ${BOT_IM_EXTERNAL_SEND_MAX_BYTES} characters`,
        });
      }
      if (attachmentCount > BOT_IM_MAX_ATTACHMENTS) {
        ctx.addIssue({
          code: "too_big",
          origin: "array",
          maximum: BOT_IM_MAX_ATTACHMENTS,
          inclusive: true,
          path: ["attachments"],
          message: `External IM send supports at most ${BOT_IM_MAX_ATTACHMENTS} attachments`,
        });
      }
    }
  });
export type ExternalSendRequest = z.input<typeof ExternalSendRequestSchema>;

export const EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH = 160;

export const EXTERNAL_SEND_ATTACHMENT_ERROR_CODES = [
  "file_too_large",
  "unsupported_media",
  "upload_failed",
  "send_failed",
  "rate_limited",
  "timeout",
  "network_error",
  "api_error",
] as const;
export const ExternalSendAttachmentErrorCodeSchema = z.enum(EXTERNAL_SEND_ATTACHMENT_ERROR_CODES);
export type ExternalSendAttachmentErrorCode = z.infer<typeof ExternalSendAttachmentErrorCodeSchema>;

export const ExternalSendFailedAttachmentSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  filename: z.string().min(1).max(255),
  code: ExternalSendAttachmentErrorCodeSchema,
  reason: z.string().min(1).max(EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH),
});
export type ExternalSendFailedAttachment = z.infer<typeof ExternalSendFailedAttachmentSchema>;

export function sanitizeExternalSendErrorReason(
  raw: string,
  fallback = "Attachment send failed",
): string {
  const redacted = raw
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>]+/gi, "[redacted-token]")
    .replace(/\bbot\d+:[A-Za-z0-9_-]{8,}\b/g, "[redacted-token]")
    .replace(/\bxox[a-z]-[A-Za-z0-9-]+\b/gi, "[redacted-token]")
    .replace(/\bt-[A-Za-z0-9_-]{12,}\b/g, "[redacted-token]")
    .replace(
      /\b(?:encrypted_query_param|access_token|bot_token|api_key|token|secret|sig|signature)=[^\s&"'<>]+/gi,
      "[redacted]",
    )
    .replace(/\?[^\s"'<>]+/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const value = redacted || fallback;
  if (value.length <= EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH) return value;
  return `${value.slice(0, EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH - 1)}…`;
}

export function formatPartialAttachmentErrorSummary(failedCount: number, totalCount: number): string {
  return `partial_attachments_failed: ${failedCount}/${totalCount}`;
}

const ExternalSendPlatformSchema = z.enum([...BOT_IM_PROVIDERS, ...BOT_EMAIL_PROVIDERS]);
const ExternalSendPiiSchema = z.strictObject({
  triggeredFilters: z.array(z.strictObject({
    id: z.string().min(1),
    name: z.string().min(1),
  })),
});

export const ExternalSendResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("sent"),
    externalRef: z.string().min(1),
    platform: ExternalSendPlatformSchema,
    messageId: z.string().nullable(),
    attachmentCount: z.number().int().nonnegative().optional(),
    failedAttachments: z.array(ExternalSendFailedAttachmentSchema).min(1).max(BOT_IM_MAX_ATTACHMENTS).optional(),
    pii: ExternalSendPiiSchema.optional(),
  }),
  z.strictObject({
    state: z.literal("approval_pending"),
    externalRef: z.string().min(1),
    platform: z.enum(BOT_EMAIL_PROVIDERS),
    approvalId: z.string().min(1).max(128),
    approvalRef: z.string().min(1).max(256).optional(),
    expiresAt: z.iso.datetime(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    summary: MailSendApprovalSummarySchema,
    triggerId: z.string().min(1).max(128),
    pii: ExternalSendPiiSchema.optional(),
  }),
]);
export type ExternalSendResponse = z.infer<typeof ExternalSendResponseSchema>;

export const DaemonImTriggerConfigSchema = z.strictObject({
  triggerId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  provider: BotDaemonTriggerProviderSchema,
  name: z.string().min(1).max(80),
  enabled: z.boolean(),
  accessPolicy: BotImAccessPolicySchema,
  allowedSenders: z.array(z.string().min(1).max(BOT_IM_SENDER_ID_MAX_LENGTH)).max(BOT_IM_MAX_ALLOWED_SENDERS),
  instruction: z.string().max(500),
  accountEmail: StrictEmailAddressSchema.nullable().optional(),
  folderOrLabel: SafeEmailHeaderStringSchema.max(EMAIL_FOLDER_MAX_LENGTH).optional(),
  outboundPolicy: EmailOutboundPolicySchema.optional(),
  replyMode: EmailReplyModeSchema.optional(),
  readScope: EmailReadScopeSchema.optional(),
});
export type DaemonImTriggerConfig = z.infer<typeof DaemonImTriggerConfigSchema>;

export const DaemonImDeliveryReportSchema = z.strictObject({
  triggerId: z.string().min(1).max(128),
  botId: z.string().min(1).max(128),
  direction: z.enum(["inbound", "outbound"]),
  status: z.enum(["dispatched", "blocked", "ignored", "failed"]),
  eventType: z.string().min(1).max(64),
  summary: z.string().min(1).max(240),
  senderId: z.string().max(128).nullable().optional(),
  senderLabel: z.string().max(128).nullable().optional(),
  chatLabel: z.string().max(128).nullable().optional(),
  externalDeliveryId: z.string().max(128).nullable().optional(),
  lastError: z.string().max(512).nullable().optional(),
  occurredAtMs: z.number().int().positive().optional(),
  recordAuditWake: z.boolean().optional(),
});
export type DaemonImDeliveryReport = z.infer<typeof DaemonImDeliveryReportSchema>;
