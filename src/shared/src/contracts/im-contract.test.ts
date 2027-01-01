import { describe, expect, it } from "vitest";
import {
  EXTERNAL_SEND_ATTACHMENT_ERROR_CODES,
  EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH,
  ExternalSendFailedAttachmentSchema,
  ExternalSendResponseSchema,
  formatPartialAttachmentErrorSummary,
  sanitizeExternalSendErrorReason,
} from "./im-contract";

describe("im-contract partial attachment resilience", () => {
  it("validates ExternalSendResponseSchema with and without optional failedAttachments (N-1 safe)", () => {
    const clean = ExternalSendResponseSchema.safeParse({
      state: "sent",
      externalRef: "ext_tg_1",
      platform: "telegram",
      messageId: "123",
      attachmentCount: 2,
    });
    expect(clean.success).toBe(true);

    const partial = ExternalSendResponseSchema.safeParse({
      state: "sent",
      externalRef: "ext_sl_1",
      platform: "slack",
      messageId: "F_1",
      attachmentCount: 1,
      failedAttachments: [
        {
          index: 1,
          filename: "huge.pdf",
          code: "file_too_large",
          reason: "Slack files.getUploadURLExternal failed: file_too_large",
        },
      ],
    });
    expect(partial.success).toBe(true);

    // Rejects empty failedAttachments, > 4 entries, unknown code, negative index, or > 160-char reason.
    expect(
      ExternalSendResponseSchema.safeParse({
        state: "sent",
        externalRef: "ext_tg_1",
        platform: "telegram",
        messageId: "1",
        failedAttachments: [],
      }).success,
    ).toBe(false);
    expect(
      ExternalSendResponseSchema.safeParse({
        state: "sent",
        externalRef: "ext_tg_1",
        platform: "telegram",
        messageId: "1",
        failedAttachments: Array.from({ length: 5 }, (_, index) => ({
          index,
          filename: `f${index}.txt`,
          code: "upload_failed",
          reason: "failed",
        })),
      }).success,
    ).toBe(false);
    expect(
      ExternalSendFailedAttachmentSchema.safeParse({
        index: -1,
        filename: "a.txt",
        code: "upload_failed",
        reason: "failed",
      }).success,
    ).toBe(false);
    expect(
      ExternalSendFailedAttachmentSchema.safeParse({
        index: 0,
        filename: "a.txt",
        code: "not_a_real_code",
        reason: "failed",
      }).success,
    ).toBe(false);
    expect(
      ExternalSendFailedAttachmentSchema.safeParse({
        index: 0,
        filename: "a.txt",
        code: EXTERNAL_SEND_ATTACHMENT_ERROR_CODES[0],
        reason: "x".repeat(EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it(
    "redacts URLs, bot/Bearer/Slack/Feishu tokens, query params, and control chars and bounds reason <= 160 chars",
    () => {
    const leaky =
      "Fetch failed for https://api.telegram.org/bot123456:ABCDEF_secretToken99/sendPhoto?chat_id=1 "
      + "Authorization: Bearer super_secret_jwt_123 bot987654:ZYXwvut98765 xoxb-1234-5678-secret "
      + "t-g104abcd1234567890 encrypted_query_param=abc123 token=rawtok ?sig=xyz\r\n\tsecond line";
    const sanitized = sanitizeExternalSendErrorReason(leaky);
    expect(sanitized.length).toBeLessThanOrEqual(EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH);
    expect(sanitized).not.toContain("api.telegram.org");
    expect(sanitized).not.toContain("ABCDEF_secretToken99");
    expect(sanitized).not.toContain("super_secret_jwt_123");
    expect(sanitized).not.toContain("ZYXwvut98765");
    expect(sanitized).not.toContain("xoxb-1234-5678-secret");
    expect(sanitized).not.toContain("t-g104abcd1234567890");
    expect(sanitized).not.toContain("encrypted_query_param=abc123");
    expect(sanitized).not.toContain("token=rawtok");
    expect(sanitized).not.toContain("sig=xyz");
    expect(sanitized).not.toMatch(/[\r\n\t]/);

    // Fallback when empty or stripped to whitespace
    expect(sanitizeExternalSendErrorReason("   \n\t  ", "Fallback error")).toBe("Fallback error");
    expect(sanitizeExternalSendErrorReason("?only=query")).toBe("Attachment send failed");

    // Truncates long reasons cleanly to 160 chars with ellipsis
    const longReason = sanitizeExternalSendErrorReason("A".repeat(220));
    expect(longReason).toHaveLength(EXTERNAL_SEND_FAILED_REASON_MAX_LENGTH);
    expect(longReason.endsWith("…")).toBe(true);

    expect(formatPartialAttachmentErrorSummary(2, 4)).toBe("partial_attachments_failed: 2/4");
  });
});
