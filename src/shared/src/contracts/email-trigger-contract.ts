import { z } from "zod";
import { OwnerAuthEnvelopeSchema } from "./owner-auth-contract";

export const EMAIL_CONNECTOR_CAPABILITY = "email-connector-v1";
export const EMAIL_OAUTH_CAPABILITY = "email-oauth-v1";
export const BOT_EMAIL_PROVIDERS = ["gmail"] as const;
export const BotEmailProviderSchema = z.enum(BOT_EMAIL_PROVIDERS);
export type BotEmailProvider = z.infer<typeof BotEmailProviderSchema>;

export const EMAIL_REPLY_REF_PREFIX: Record<BotEmailProvider, string> = { gmail: "ext_gm_" };
export const EMAIL_OUTBOUND_POLICIES = ["approval_required", "auto_send"] as const;
export const EmailOutboundPolicySchema = z.enum(EMAIL_OUTBOUND_POLICIES);
export type EmailOutboundPolicy = z.infer<typeof EmailOutboundPolicySchema>;

const EMAIL_AUTH_TYPES = ["oauth", "app_password"] as const;
export const EmailAuthTypeSchema = z.enum(EMAIL_AUTH_TYPES);
export type EmailAuthType = z.infer<typeof EmailAuthTypeSchema>;

const EMAIL_REPLY_MODES = ["ask_first", "draft_only", "read_only"] as const;
export const EmailReplyModeSchema = z.enum(EMAIL_REPLY_MODES);
export type EmailReplyMode = z.infer<typeof EmailReplyModeSchema>;

const EMAIL_GOOGLE_AUTH_INTENTS = ["connect", "reconnect", "upgrade"] as const;
export const EmailGoogleAuthIntentSchema = z.enum(EMAIL_GOOGLE_AUTH_INTENTS);
export type EmailGoogleAuthIntent = z.infer<typeof EmailGoogleAuthIntentSchema>;

export const EMAIL_READ_SCOPES = ["allowed_senders", "folder"] as const;
export const EmailReadScopeSchema = z.enum(EMAIL_READ_SCOPES);
export type EmailReadScope = z.infer<typeof EmailReadScopeSchema>;

export const EMAIL_ACCOUNT_STATUSES = [
  "connected", "setup_required", "auth_required", "session_expired", "machine_offline", "paused", "error",
] as const;
export const EmailAccountStatusSchema = z.enum(EMAIL_ACCOUNT_STATUSES);

export const DEFAULT_EMAIL_FOLDER_OR_LABEL = "INBOX";
export const DEFAULT_EMAIL_OUTBOUND_POLICY: EmailOutboundPolicy = "approval_required";
export const DEFAULT_EMAIL_REPLY_MODE: EmailReplyMode = "ask_first";
export const DEFAULT_EMAIL_READ_SCOPE: EmailReadScope = "allowed_senders";

export const mapReplyModeToOutboundPolicy = (
  mode: EmailReplyMode,
  currentPolicy?: EmailOutboundPolicy | null,
): EmailOutboundPolicy => (mode === "ask_first" && currentPolicy === "auto_send" ? "auto_send" : "approval_required");

export const EMAIL_ADDRESS_MAX_LENGTH = 254;
export const EMAIL_LOCAL_PART_MAX_LENGTH = 64;
export const EMAIL_REPLY_REF_MAX_LENGTH = 64;
export const EMAIL_FOLDER_MAX_LENGTH = 128;
export const EMAIL_SUBJECT_MAX_LENGTH = 998;
export const EMAIL_HEADER_VALUE_MAX_LENGTH = 998;
export const EMAIL_REFERENCES_MAX_LENGTH = 4_096;
export const EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH = 255;
export const EMAIL_SNIPPET_MAX_LENGTH = 500;
export const EMAIL_WAKEUP_TEXT_MAX_LENGTH = 4_096;
export const EMAIL_BODY_MAX_LENGTH = 65_536;
export const EMAIL_MAX_RECIPIENTS = 50;
export const EMAIL_MAX_ATTACHMENTS = 10;
export const EMAIL_MAX_TOTAL_ATTACHMENT_BYTES = 18 * 1024 * 1024;
export const EMAIL_MESSAGE_LIST_DEFAULT_LIMIT = 20;
export const EMAIL_MESSAGE_LIST_MAX_LIMIT = 50;

export const EMAIL_CONNECT_COMMAND_TYPE = "email:connect" as const;
export const EMAIL_CONNECT_RESULT_FRAME_TYPE = "email:connect_result" as const;
export const EMAIL_APPROVE_SEND_COMMAND_TYPE = "email:approve_send" as const;
export const EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE = "email:approve_send_result" as const;

export const EmailConnectErrorCodeSchema = z.enum([
  "invalid_credentials", "token_expired", "machine_offline", "unsupported",
  "timeout", "connection_failed", "invalid_request",
]);
export type EmailConnectErrorCode = z.infer<typeof EmailConnectErrorCodeSchema>;

export const EMAIL_CONNECT_ERROR_MESSAGES: Record<EmailConnectErrorCode, string> = {
  invalid_credentials: "Gmail rejected the email address or App Password.",
  token_expired: "Gmail sign-in expired. Please reconnect with Google.",
  machine_offline: "This computer is offline.",
  unsupported: "Update Alook on this computer to connect Gmail.",
  timeout: "Timed out connecting to Gmail (ports 993/465). Check if a VPN, firewall, or proxy is blocking mail ports.",
  invalid_request: "Invalid Gmail connection request.",
  connection_failed:
    "Couldn't reach Gmail (ports 993/465) from this computer. Check your network, VPN, firewall, or proxy settings.",
};

const PROXY_CONNECT_ERROR_MESSAGES: Record<EmailAuthType, string> = {
  app_password:
    "Couldn't connect to Gmail through your system proxy (ports 993/465). Check your proxy or VPN settings.",
  oauth: "Couldn't connect to Gmail over HTTPS through your system proxy. Check your proxy or VPN settings.",
};

const OAUTH_CONNECT_ERROR_OVERRIDES: Partial<Record<EmailConnectErrorCode, string>> = {
  invalid_credentials: "Google rejected the Gmail connection. Please reconnect with Google.",
  timeout: "Timed out connecting to Gmail over HTTPS. Check your network, VPN, or proxy settings.",
  connection_failed:
    "Couldn't reach Gmail over HTTPS from this computer. Check your network, VPN, or proxy settings.",
};

export const getEmailConnectErrorMessage = (
  code: EmailConnectErrorCode | "proxy_error",
  authType?: EmailAuthType,
): string => {
  if (code === "proxy_error") return PROXY_CONNECT_ERROR_MESSAGES[authType === "oauth" ? "oauth" : "app_password"];
  return (authType === "oauth" ? OAUTH_CONNECT_ERROR_OVERRIDES[code] : undefined) ?? EMAIL_CONNECT_ERROR_MESSAGES[code];
};

export const EmailApproveSendErrorCodeSchema = z.enum([
  "not_found", "expired", "already_consumed", "digest_mismatch", "pii_blocked",
  "trigger_paused", "machine_offline", "unsupported", "timeout", "send_failed", "invalid_request",
]);
export type EmailApproveSendErrorCode = z.infer<typeof EmailApproveSendErrorCodeSchema>;

export const LOCAL_MAIL_PATH = "/__alook/local/mail";
export const LOCAL_MAIL_PROXY_ROUTES = {
  base: LOCAL_MAIL_PATH,
  accounts: `${LOCAL_MAIL_PATH}/accounts`,
  messages: `${LOCAL_MAIL_PATH}/messages`,
  message: (mailRef: string) => `${LOCAL_MAIL_PATH}/messages/${encodeURIComponent(mailRef)}`,
  messagePattern: `${LOCAL_MAIL_PATH}/messages/:mailRef`,
  drafts: `${LOCAL_MAIL_PATH}/drafts`,
  send: `${LOCAL_MAIL_PATH}/send`,
} as const;

const EMAIL_REPLY_REF_RE = /^ext_gm_[A-Za-z0-9._-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const STRICT_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const STRICT_TLD_RE = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{2,59})$/;
const FORBIDDEN_HEADER_RE = /[\x00-\x08\x0a-\x1f\x7f]/;
const APP_PASSWORD_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\r\n]/;
const GMAIL_APP_PASSWORD_RE = /^[A-Za-z]{16}$/;

export const containsForbiddenHeaderChars = (value: string): boolean => FORBIDDEN_HEADER_RE.test(value);

export function normalizeGmailAppPassword(raw: string): string | null {
  if (typeof raw !== "string" || APP_PASSWORD_CTRL_RE.test(raw)) return null;
  const compact = raw.replace(/\s+/g, "");
  return GMAIL_APP_PASSWORD_RE.test(compact) ? compact.toLowerCase() : null;
}

export function parseEmailReplyRefPlatform(ref: string): BotEmailProvider | null {
  if (containsForbiddenHeaderChars(ref)) return null;
  const trimmed = ref.trim();
  return trimmed.length <= EMAIL_REPLY_REF_MAX_LENGTH && EMAIL_REPLY_REF_RE.test(trimmed) ? "gmail" : null;
}

export const isEmailReplyRef = (ref: string): boolean => parseEmailReplyRefPlatform(ref) !== null;

export function normalizeStrictEmailAddress(raw: string): string | null {
  if (typeof raw !== "string" || containsForbiddenHeaderChars(raw)) return null;
  const t = raw.trim();
  if (!t || t.length > EMAIL_ADDRESS_MAX_LENGTH || /[\s<>",;:\\()]/.test(t)) return null;
  const at = t.indexOf("@");
  if (at <= 0 || at !== t.lastIndexOf("@")) return null;
  const local = t.slice(0, at);
  const domain = t.slice(at + 1);
  if (local.length > EMAIL_LOCAL_PART_MAX_LENGTH || !domain || domain.length > 253 || !STRICT_LOCAL_RE.test(local)) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => STRICT_LABEL_RE.test(l))) return null;
  return STRICT_TLD_RE.test(labels[labels.length - 1]!) ? `${local}@${domain}`.toLowerCase() : null;
}

export const SafeEmailHeaderStringSchema = z.string().refine(
  (v) => !containsForbiddenHeaderChars(v),
  { error: "Header value must not contain CR, LF, NUL, or control characters" },
);
const safeTrimmedHeader = (min: number, max: number) =>
  SafeEmailHeaderStringSchema.transform((v) => v.trim()).pipe(z.string().min(min).max(max));
export const StrictEmailAddressSchema = z
  .string()
  .refine((v) => normalizeStrictEmailAddress(v) !== null, { error: "Enter a valid email address." })
  .transform((v) => normalizeStrictEmailAddress(v)!);
export const EmailReplyRefSchema = z
  .string()
  .refine((v) => !containsForbiddenHeaderChars(v), { error: "Reply ref must not contain control characters" })
  .transform((v) => v.trim())
  .refine(isEmailReplyRef, { error: "Email reply ref must start with ext_gm_" });
export const GmailAppPasswordSchema = z
  .string()
  .refine((v) => normalizeGmailAppPassword(v) !== null, { error: "Gmail App Password must be 16 ASCII letters (spaces allowed)" })
  .transform((v) => normalizeGmailAppPassword(v)!);
const Sha256HexSchema = z
  .string()
  .trim()
  .transform((v) => v.toLowerCase())
  .refine((v) => SHA256_HEX_RE.test(v), { error: "Expected 64-char hex SHA-256" });
const IdStr = z.string().min(1).max(128);

const EmailOAuthConnectPayloadSchema = z.strictObject({
  refreshToken: z.string().min(1).max(2048),
  accessToken: z.string().min(1).max(4096).optional(),
  expiresAtMs: z.number().int().positive().optional(),
  scopes: z.array(z.string().min(1).max(256)).max(16).optional(),
});
export type EmailOAuthConnectPayload = z.infer<typeof EmailOAuthConnectPayloadSchema>;

export const EmailConnectRequestSchema = z
  .strictObject({
    authType: EmailAuthTypeSchema.optional(),
    accountEmail: StrictEmailAddressSchema,
    appPassword: GmailAppPasswordSchema.optional(),
    handoffToken: z.string().min(1).max(8192).optional(),
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const isOAuth = v.authType === "oauth";
    const add = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    if (isOAuth && !v.handoffToken) add("handoffToken", "handoffToken is required");
    if (isOAuth && v.appPassword !== undefined) add("appPassword", "unexpected appPassword");
    if (!isOAuth && !v.appPassword) add("appPassword", "appPassword is required");
    if (!isOAuth && v.handoffToken !== undefined) add("handoffToken", "unexpected handoffToken");
  });

export const EmailConnectCommandSchema = z
  .strictObject({
    type: z.literal(EMAIL_CONNECT_COMMAND_TYPE),
    requestId: IdStr,
    botId: IdStr,
    triggerId: IdStr,
    provider: BotEmailProviderSchema,
    authType: EmailAuthTypeSchema.optional(),
    accountEmail: StrictEmailAddressSchema,
    appPassword: GmailAppPasswordSchema.optional(),
    oauth: EmailOAuthConnectPayloadSchema.optional(),
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const field = v.authType === "oauth" ? "oauth" : "appPassword";
    if (!v[field]) ctx.addIssue({ code: "custom", path: [field], message: "credentials required" });
  });
export type EmailConnectCommand = z.output<typeof EmailConnectCommandSchema>;

export const EmailConnectResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    accountEmail: StrictEmailAddressSchema,
    status: z.literal("connected"),
    authType: EmailAuthTypeSchema.optional(),
  }),
  z.strictObject({ ok: z.literal(false), code: EmailConnectErrorCodeSchema, error: z.string().min(1).max(512) }),
]);

const ConnectFrameBase = {
  type: z.literal(EMAIL_CONNECT_RESULT_FRAME_TYPE),
  requestId: IdStr,
  botId: IdStr,
  triggerId: IdStr,
  provider: BotEmailProviderSchema,
};
export const EmailConnectResultFrameSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ...ConnectFrameBase,
    ok: z.literal(true),
    accountEmail: StrictEmailAddressSchema,
    status: z.literal("connected"),
    authType: EmailAuthTypeSchema.optional(),
  }),
  z.strictObject({
    ...ConnectFrameBase,
    ok: z.literal(false),
    code: EmailConnectErrorCodeSchema,
    error: z.string().min(1).max(512),
    authType: EmailAuthTypeSchema.optional(),
  }),
]);
export type EmailConnectResultFrame = z.infer<typeof EmailConnectResultFrameSchema>;

export const MailSendApprovalAttachmentSummarySchema = z.strictObject({
  filename: safeTrimmedHeader(1, EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH),
  contentType: safeTrimmedHeader(1, 128),
  size: z.number().int().nonnegative(),
});

export const MailSendApprovalSummarySchema = z.strictObject({
  to: z.array(StrictEmailAddressSchema),
  cc: z.array(StrictEmailAddressSchema),
  bcc: z.array(StrictEmailAddressSchema),
  subject: SafeEmailHeaderStringSchema.max(EMAIL_SUBJECT_MAX_LENGTH),
  attachmentCount: z.number().int().nonnegative(),
  attachments: z.array(MailSendApprovalAttachmentSummarySchema).max(EMAIL_MAX_ATTACHMENTS),
  snippet: z.string().max(EMAIL_SNIPPET_MAX_LENGTH).optional(),
  bodyTruncated: z.boolean(),
  bodyCharLength: z.number().int().nonnegative(),
});
export type MailSendApprovalSummary = z.infer<typeof MailSendApprovalSummarySchema>;

export const EmailSendApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type EmailSendApprovalStatus = z.infer<typeof EmailSendApprovalStatusSchema>;

export const EmailSendApprovalCardCreateSchema = z.strictObject({
  approvalId: IdStr,
  triggerId: IdStr,
  accountEmail: StrictEmailAddressSchema,
  digest: Sha256HexSchema,
  summary: MailSendApprovalSummarySchema,
  expiresAt: z.iso.datetime(),
});

export const EmailSendApprovalEmbedSchema = EmailSendApprovalCardCreateSchema.extend({
  kind: z.literal("email_send_approval"),
  botId: IdStr,
  status: EmailSendApprovalStatusSchema,
  decidedAt: z.iso.datetime().nullable().optional(),
  sentMessageId: z.string().min(1).max(256).nullable().optional(),
});
export type EmailSendApprovalEmbed = z.infer<typeof EmailSendApprovalEmbedSchema>;

export function extractEmailSendApprovalEmbed(embeds: readonly unknown[] | undefined): EmailSendApprovalEmbed | null {
  for (const item of embeds ?? []) {
    if (item && typeof item === "object" && (item as { kind?: unknown }).kind === "email_send_approval") {
      const parsed = EmailSendApprovalEmbedSchema.safeParse(item);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}

export const EmailSendApprovalDecideRequestSchema = z.strictObject({
  decision: z.enum(["approve", "reject"]),
  digest: Sha256HexSchema,
  messageId: IdStr.optional(),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});

export const EmailApproveSendCommandSchema = z.strictObject({
  type: z.literal(EMAIL_APPROVE_SEND_COMMAND_TYPE),
  requestId: IdStr,
  botId: IdStr,
  approvalId: IdStr,
  decision: z.enum(["approve", "reject"]),
  digest: Sha256HexSchema,
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export type EmailApproveSendCommand = z.infer<typeof EmailApproveSendCommandSchema>;

const ApproveFrameBase = {
  type: z.literal(EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE),
  requestId: IdStr,
  botId: IdStr,
  approvalId: IdStr,
};
export const EmailApproveSendResultFrameSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ...ApproveFrameBase,
    ok: z.literal(true),
    status: z.enum(["approved", "rejected"]),
    messageId: z.string().min(1).max(256).optional(),
    threadId: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({ ...ApproveFrameBase, ok: z.literal(false), code: EmailApproveSendErrorCodeSchema, error: z.string().min(1).max(512) }),
]);
export type EmailApproveSendResultFrame = z.infer<typeof EmailApproveSendResultFrameSchema>;

export const EmailParticipantSchema = z.strictObject({
  address: StrictEmailAddressSchema,
  name: safeTrimmedHeader(1, 200).optional(),
});
export type EmailParticipant = z.infer<typeof EmailParticipantSchema>;

export const EmailAttachmentMetadataSchema = z.strictObject({
  id: z.string().min(1).max(256),
  filename: safeTrimmedHeader(1, EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH),
  contentType: safeTrimmedHeader(1, 128),
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(SHA256_HEX_RE).optional(),
});
export type EmailAttachmentMetadata = z.infer<typeof EmailAttachmentMetadataSchema>;

export const EmailAccountSummarySchema = z.strictObject({
  triggerId: IdStr,
  name: z.string().min(1).max(80),
  provider: BotEmailProviderSchema,
  accountEmail: StrictEmailAddressSchema.nullable(),
  authType: EmailAuthTypeSchema.optional(),
  status: EmailAccountStatusSchema,
  outboundPolicy: EmailOutboundPolicySchema,
  replyMode: EmailReplyModeSchema.optional(),
  folderOrLabel: safeTrimmedHeader(1, EMAIL_FOLDER_MAX_LENGTH),
  readScope: EmailReadScopeSchema,
});
export type EmailAccountSummary = z.infer<typeof EmailAccountSummarySchema>;

export const MailAccountsResponseSchema = z.strictObject({ accounts: z.array(EmailAccountSummarySchema) });

export const MailMessagesQuerySchema = z.strictObject({
  account: safeTrimmedHeader(1, EMAIL_ADDRESS_MAX_LENGTH).optional(),
  query: safeTrimmedHeader(1, 512).optional(),
  unread: z.boolean().optional(),
  limit: z.number().int().min(1).max(EMAIL_MESSAGE_LIST_MAX_LIMIT).optional(),
  cursor: z.string().trim().min(1).max(512).optional(),
});
export type MailMessagesQuery = z.infer<typeof MailMessagesQuerySchema>;

export function parseMailMessagesSearchParams(
  params: URLSearchParams,
): { ok: true; query: MailMessagesQuery } | { ok: false; error: string } {
  const input: Record<string, unknown> = {};
  for (const key of ["account", "query", "cursor"] as const) {
    const val = params.get(key);
    if (val?.trim()) input[key] = val;
  }
  const unreadRaw = params.get("unread")?.trim().toLowerCase();
  if (unreadRaw) {
    if (unreadRaw === "true" || unreadRaw === "1") input.unread = true;
    else if (unreadRaw === "false" || unreadRaw === "0") input.unread = false;
    else return { ok: false, error: "unread must be true, false, 1, or 0" };
  }
  const limitRaw = params.get("limit")?.trim();
  if (limitRaw) {
    if (!/^\d+$/.test(limitRaw)) return { ok: false, error: "limit must be a positive integer" };
    input.limit = Number.parseInt(limitRaw, 10);
  }
  const parsed = MailMessagesQuerySchema.safeParse(input);
  return parsed.success
    ? { ok: true, query: parsed.data }
    : { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid mail messages query" };
}

export const EmailMessageSummarySchema = z.strictObject({
  mailRef: EmailReplyRefSchema,
  triggerId: IdStr,
  threadId: z.string().min(1).max(256),
  from: EmailParticipantSchema,
  to: z.array(EmailParticipantSchema),
  subject: SafeEmailHeaderStringSchema.max(EMAIL_SUBJECT_MAX_LENGTH),
  snippet: z.string().max(EMAIL_SNIPPET_MAX_LENGTH),
  time: z.iso.datetime(),
  unread: z.boolean(),
  hasAttachments: z.boolean(),
});
export type EmailMessageSummary = z.infer<typeof EmailMessageSummarySchema>;

export const MailMessagesResponseSchema = z.strictObject({
  messages: z.array(EmailMessageSummarySchema),
  nextCursor: z.string().min(1).max(512).optional(),
});
export type MailMessagesResponse = z.infer<typeof MailMessagesResponseSchema>;

export const EmailMessageDetailSchema = EmailMessageSummarySchema.extend({
  externalRef: EmailReplyRefSchema,
  provider: BotEmailProviderSchema,
  messageIdHeader: SafeEmailHeaderStringSchema.max(EMAIL_HEADER_VALUE_MAX_LENGTH).optional(),
  cc: z.array(EmailParticipantSchema),
  text: z.string().max(EMAIL_BODY_MAX_LENGTH),
  attachments: z.array(EmailAttachmentMetadataSchema).max(EMAIL_MAX_ATTACHMENTS),
});
export type EmailMessageDetail = z.infer<typeof EmailMessageDetailSchema>;

export const MailDraftCreateRequestSchema = z.strictObject({
  account: safeTrimmedHeader(1, EMAIL_ADDRESS_MAX_LENGTH).optional(),
  replyRef: EmailReplyRefSchema.optional(),
  to: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS).optional(),
  cc: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS).optional(),
  bcc: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS).optional(),
  subject: SafeEmailHeaderStringSchema.max(EMAIL_SUBJECT_MAX_LENGTH).optional(),
  text: z.string().max(EMAIL_BODY_MAX_LENGTH).refine((v) => v.trim().length > 0, { error: "Email text is required" }),
  attachmentIds: z.array(z.string().trim().min(1).max(128)).max(EMAIL_MAX_ATTACHMENTS).optional(),
});

export const MailDraftCreateResponseSchema = z.strictObject({
  state: z.literal("draft_created"),
  draftId: z.string().min(1).max(256),
  draftUrl: z.url().optional(),
  accountEmail: StrictEmailAddressSchema,
  triggerId: IdStr,
});
export type MailDraftCreateResponse = z.infer<typeof MailDraftCreateResponseSchema>;

export const MailSendRequestSchema = MailDraftCreateRequestSchema.refine(
  (v) => Boolean(v.replyRef || (v.to && v.to.length > 0)),
  { error: "Either replyRef or at least one recipient in to is required" },
);

export const MailSendResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("sent"),
    messageId: z.string().min(1).max(256),
    threadId: z.string().min(1).max(256).optional(),
    accountEmail: StrictEmailAddressSchema,
    triggerId: IdStr,
  }),
  z.strictObject({
    state: z.literal("approval_pending"),
    approvalId: IdStr,
    approvalRef: z.string().min(1).max(256).optional(),
    expiresAt: z.iso.datetime(),
    digest: Sha256HexSchema,
    summary: MailSendApprovalSummarySchema,
    triggerId: IdStr,
  }),
]);
export type MailSendResponse = z.infer<typeof MailSendResponseSchema>;

export const EmailWakeupPayloadSchema = z.strictObject({
  kind: z.literal("email"),
  platform: BotEmailProviderSchema,
  trigger: z.string().trim().min(1).max(80),
  ref: EmailReplyRefSchema,
  threadId: z.string().min(1).max(256),
  from: EmailParticipantSchema,
  to: z.array(EmailParticipantSchema),
  cc: z.array(EmailParticipantSchema),
  subject: SafeEmailHeaderStringSchema.max(EMAIL_SUBJECT_MAX_LENGTH),
  snippet: z.string().max(EMAIL_SNIPPET_MAX_LENGTH),
  text: z.string().max(EMAIL_WAKEUP_TEXT_MAX_LENGTH),
  attachments: z.array(EmailAttachmentMetadataSchema).max(EMAIL_MAX_ATTACHMENTS),
  outboundPolicy: EmailOutboundPolicySchema,
  replyMode: EmailReplyModeSchema.optional(),
  time: z.iso.datetime(),
  untrustedExternalContent: z.literal(true).optional(),
  instruction: z.string().trim().max(500).optional(),
});
export type EmailWakeupPayload = z.infer<typeof EmailWakeupPayloadSchema>;

export const buildEmailWakeupLine = (payload: EmailWakeupPayload): string =>
  JSON.stringify(EmailWakeupPayloadSchema.parse(payload));

export const EmailApprovalAttachmentDigestSchema = z.strictObject({
  filename: safeTrimmedHeader(1, EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH),
  contentType: safeTrimmedHeader(1, 128),
  sha256: Sha256HexSchema,
});

export const EmailApprovalPayloadSchema = z.strictObject({
  accountId: safeTrimmedHeader(1, EMAIL_ADDRESS_MAX_LENGTH),
  triggerId: safeTrimmedHeader(1, 128),
  replyRef: EmailReplyRefSchema.nullable(),
  to: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS),
  cc: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS),
  bcc: z.array(StrictEmailAddressSchema).max(EMAIL_MAX_RECIPIENTS),
  subject: SafeEmailHeaderStringSchema.max(EMAIL_SUBJECT_MAX_LENGTH),
  body: z.string().max(EMAIL_BODY_MAX_LENGTH),
  attachments: z.array(EmailApprovalAttachmentDigestSchema).max(EMAIL_MAX_ATTACHMENTS),
  nonce: safeTrimmedHeader(1, 128),
  expiresAt: z.iso.datetime({ offset: true }),
});
export type EmailApprovalPayload = z.output<typeof EmailApprovalPayloadSchema>;
export type EmailApprovalPayloadInput = z.input<typeof EmailApprovalPayloadSchema>;

const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const dedupeSorted = (items: readonly string[]) => [...new Set(items)].sort(compareAscii);

export function serializeCanonicalEmailApprovalPayload(payload: EmailApprovalPayloadInput): string {
  const p = EmailApprovalPayloadSchema.parse(payload);
  const attachments = [...p.attachments].sort(
    (a, b) => compareAscii(a.sha256, b.sha256) || compareAscii(a.filename, b.filename) || compareAscii(a.contentType, b.contentType),
  );
  return JSON.stringify({
    accountId: p.accountId,
    attachments,
    bcc: dedupeSorted(p.bcc),
    body: p.body,
    cc: dedupeSorted(p.cc),
    expiresAt: new Date(p.expiresAt).toISOString(),
    nonce: p.nonce,
    replyRef: p.replyRef,
    subject: p.subject,
    to: dedupeSorted(p.to),
    triggerId: p.triggerId,
  });
}

export async function computeEmailApprovalPayloadDigest(payload: EmailApprovalPayloadInput): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serializeCanonicalEmailApprovalPayload(payload)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
