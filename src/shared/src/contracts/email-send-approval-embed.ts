import { z } from "zod";

export const EMAIL_ADDRESS_MAX_LENGTH = 254;
export const EMAIL_LOCAL_PART_MAX_LENGTH = 64;
export const EMAIL_FOLDER_MAX_LENGTH = 128;
export const EMAIL_SUBJECT_MAX_LENGTH = 998;
export const EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH = 255;
export const EMAIL_SNIPPET_MAX_LENGTH = 500;
export const EMAIL_MAX_ATTACHMENTS = 10;

export const EMAIL_OUTBOUND_POLICIES = ["approval_required", "auto_send"] as const;
export const EmailOutboundPolicySchema = z.enum(EMAIL_OUTBOUND_POLICIES);
export type EmailOutboundPolicy = z.infer<typeof EmailOutboundPolicySchema>;

export const EMAIL_READ_SCOPES = ["allowed_senders", "folder"] as const;
export const EmailReadScopeSchema = z.enum(EMAIL_READ_SCOPES);
export type EmailReadScope = z.infer<typeof EmailReadScopeSchema>;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_LOCAL_RE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const STRICT_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const STRICT_TLD_RE = /^(?:[A-Za-z]{2,63}|xn--[A-Za-z0-9-]{2,59})$/;
const FORBIDDEN_HEADER_RE = /[\x00-\x08\x0a-\x1f\x7f]/;

export const containsForbiddenHeaderChars = (value: string): boolean => FORBIDDEN_HEADER_RE.test(value);

export function normalizeStrictEmailAddress(raw: string): string | null {
  if (typeof raw !== "string" || containsForbiddenHeaderChars(raw)) return null;
  const t = raw.trim();
  if (!t || t.length > EMAIL_ADDRESS_MAX_LENGTH || /[\s<>",;:\\()]/.test(t)) return null;
  const at = t.indexOf("@");
  if (at <= 0 || at !== t.lastIndexOf("@")) return null;
  const local = t.slice(0, at);
  const domain = t.slice(at + 1);
  if (local.length > EMAIL_LOCAL_PART_MAX_LENGTH || !domain || domain.length > 253 || !STRICT_LOCAL_RE.test(local)) {
    return null;
  }
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => STRICT_LABEL_RE.test(l))) return null;
  return STRICT_TLD_RE.test(labels[labels.length - 1]!) ? `${local}@${domain}`.toLowerCase() : null;
}

export const SafeEmailHeaderStringSchema = z.string().refine(
  (v) => !containsForbiddenHeaderChars(v),
  { error: "Header value must not contain CR, LF, NUL, or control characters" },
);

export const safeTrimmedHeader = (min: number, max: number) =>
  SafeEmailHeaderStringSchema.transform((v) => v.trim()).pipe(z.string().min(min).max(max));

export const StrictEmailAddressSchema = z
  .string()
  .refine((v) => normalizeStrictEmailAddress(v) !== null, { error: "Enter a valid email address." })
  .transform((v) => normalizeStrictEmailAddress(v)!);

export const EmailSha256HexSchema = z
  .string()
  .trim()
  .transform((v) => v.toLowerCase())
  .refine((v) => SHA256_HEX_RE.test(v), { error: "Expected 64-char hex SHA-256" });

export const EmailIdStr = z.string().min(1).max(128);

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
  approvalId: EmailIdStr,
  triggerId: EmailIdStr,
  accountEmail: StrictEmailAddressSchema,
  digest: EmailSha256HexSchema,
  summary: MailSendApprovalSummarySchema,
  expiresAt: z.iso.datetime(),
});

export const EmailSendApprovalEmbedSchema = EmailSendApprovalCardCreateSchema.extend({
  kind: z.literal("email_send_approval"),
  botId: EmailIdStr,
  status: EmailSendApprovalStatusSchema,
  decidedAt: z.iso.datetime().nullable().optional(),
  sentMessageId: z.string().min(1).max(256).nullable().optional(),
});
export type EmailSendApprovalEmbed = z.infer<typeof EmailSendApprovalEmbedSchema>;

export function extractEmailSendApprovalEmbed(
  embeds: readonly unknown[] | undefined,
): EmailSendApprovalEmbed | null {
  for (const item of embeds ?? []) {
    if (item && typeof item === "object" && (item as { kind?: unknown }).kind === "email_send_approval") {
      const parsed = EmailSendApprovalEmbedSchema.safeParse(item);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}
