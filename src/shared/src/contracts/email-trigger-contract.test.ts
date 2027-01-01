import { describe, expect, it } from "vitest";
import {
  BOT_EMAIL_PROVIDERS,
  BOT_TRIGGER_FORBIDDEN_BOT_SECRET_FIELDS,
  BotTriggerRequestEmbedSchema,
  EMAIL_APPROVE_SEND_COMMAND_TYPE,
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  EMAIL_CONNECTOR_CAPABILITY,
  EMAIL_CONNECT_COMMAND_TYPE,
  EMAIL_CONNECT_RESULT_FRAME_TYPE,
  EMAIL_MAX_TOTAL_ATTACHMENT_BYTES,
  EMAIL_OUTBOUND_POLICIES,
  EMAIL_READ_SCOPES,
  EMAIL_REPLY_REF_PREFIX,
  EmailAccountSummarySchema,
  EmailApprovalPayloadSchema,
  EmailApproveSendCommandSchema,
  EmailApproveSendResultFrameSchema,
  EmailConnectCommandSchema,
  EmailConnectRequestSchema,
  EmailConnectResultFrameSchema,
  EmailConnectResultSchema,
  EmailMessageDetailSchema,
  EmailSendApprovalCardCreateSchema,
  EmailSendApprovalDecideRequestSchema,
  EmailSendApprovalEmbedSchema,
  EmailWakeupPayloadSchema,
  ExternalSendRequestSchema,
  LOCAL_MAIL_PROXY_ROUTES,
  MailAccountsResponseSchema,
  MailDraftCreateRequestSchema,
  MailDraftCreateResponseSchema,
  MailMessagesResponseSchema,
  MailSendRequestSchema,
  MailSendResponseSchema,
  buildEmailWakeupLine,
  computeEmailApprovalPayloadDigest,
  containsForbiddenHeaderChars,
  extractBotTriggerRequestEmbed,
  extractEmailSendApprovalEmbed,
  findForbiddenBotSecretField,
  getBotTriggerProviderCatalog,
  getEmailConnectErrorMessage,
  isEmailReplyRef,
  normalizeGmailAppPassword,
  normalizeStrictEmailAddress,
  parseEmailReplyRefPlatform,
  parseMailMessagesSearchParams,
  serializeCanonicalEmailApprovalPayload,
} from "../index";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

describe("email-trigger-contract", () => {
  it("exports expected capability, providers, prefixes, policies, and 5 local proxy routes", () => {
    expect(EMAIL_CONNECTOR_CAPABILITY).toBe("email-connector-v1");
    expect(BOT_EMAIL_PROVIDERS).toEqual(["gmail"]);
    expect(EMAIL_REPLY_REF_PREFIX).toEqual({ gmail: "ext_gm_" });
    expect(EMAIL_OUTBOUND_POLICIES).toEqual(["approval_required", "auto_send"]);
    expect(EMAIL_READ_SCOPES).toEqual(["allowed_senders", "folder"]);
    expect(EMAIL_MAX_TOTAL_ATTACHMENT_BYTES).toBe(18 * 1024 * 1024);
    expect(LOCAL_MAIL_PROXY_ROUTES.accounts).toBe("/__alook/local/mail/accounts");
    expect(LOCAL_MAIL_PROXY_ROUTES.messages).toBe("/__alook/local/mail/messages");
    expect(LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_abc")).toBe("/__alook/local/mail/messages/ext_gm_abc");
    expect(LOCAL_MAIL_PROXY_ROUTES.drafts).toBe("/__alook/local/mail/drafts");
    expect(LOCAL_MAIL_PROXY_ROUTES.send).toBe("/__alook/local/mail/send");
    expect(getEmailConnectErrorMessage("timeout", "oauth")).not.toContain("993/465");
    expect(getEmailConnectErrorMessage("connection_failed", "oauth")).toContain("HTTPS");
    expect(getEmailConnectErrorMessage("timeout", "app_password")).toContain("993/465");
  });

  it("uses user-facing language with zero daemon jargon in provider catalog", () => {
    const gmail = getBotTriggerProviderCatalog("gmail")[0]!;
    expect(gmail.ownerApprovalSecretFields.join(" ").toLowerCase()).not.toContain("daemon");
    expect(gmail.setupSteps.join(" ").toLowerCase()).not.toContain("daemon");
  });

  it("normalizes Gmail App Passwords across ASCII and Unicode whitespace while rejecting control chars", () => {
    expect(normalizeGmailAppPassword("abcd efgh ijkl mnop")).toBe("abcdefghijklmnop");
    expect(normalizeGmailAppPassword(" ABCD\u00A0EFGH\tIJKL\u2009MNOP ")).toBe("abcdefghijklmnop");
    expect(normalizeGmailAppPassword("abcd efgh ijkl mno")).toBeNull();
    expect(normalizeGmailAppPassword("abcd1234ijkl5678")).toBeNull();
    expect(normalizeGmailAppPassword("abcd\nefghijklmnop")).toBeNull();
    expect(normalizeGmailAppPassword("abcd\refghijklmnop")).toBeNull();
    expect(normalizeGmailAppPassword("abcd\0efghijklmnop")).toBeNull();
  });

  it("validates strict email addresses and reply refs", () => {
    expect(normalizeStrictEmailAddress("  Alice.Smith+tag@Example.TEST ")).toBe("alice.smith+tag@example.test");
    expect(normalizeStrictEmailAddress("Owner <attacker@evil.test>")).toBeNull();
    expect(normalizeStrictEmailAddress("alice@example.test\r\nBcc: evil@evil.test")).toBeNull();
    expect(normalizeStrictEmailAddress("alice@localhost")).toBeNull();
    expect(parseEmailReplyRefPlatform("ext_gm_msg123")).toBe("gmail");
    expect(parseEmailReplyRefPlatform("ext_ol_msg456")).toBeNull();
    expect(isEmailReplyRef("ext_tg_123")).toBe(false);
    expect(containsForbiddenHeaderChars("ok\r\nBcc: x")).toBe(true);
  });

  it("validates ephemeral connect and owner approval WS/card schemas with zero nonce on DM card", () => {
    const req = EmailConnectRequestSchema.parse({
      accountEmail: "Owner@Example.TEST",
      appPassword: "ABCD\u00A0EFGH IJKL MNOP",
    });
    expect(req).toEqual({ accountEmail: "owner@example.test", appPassword: "abcdefghijklmnop" });

    const connectCmd = EmailConnectCommandSchema.parse({
      type: EMAIL_CONNECT_COMMAND_TYPE,
      requestId: "req_1",
      botId: "bot_1",
      triggerId: "tr_1",
      provider: "gmail",
      accountEmail: "owner@example.test",
      appPassword: "abcd efgh ijkl mnop",
    });
    expect(connectCmd.type).toBe("email:connect");
    expect(EmailConnectResultSchema.parse({ ok: true, accountEmail: "owner@example.test", status: "connected" }).ok).toBe(true);
    expect(EmailConnectResultFrameSchema.parse({
      type: EMAIL_CONNECT_RESULT_FRAME_TYPE,
      requestId: "req_1",
      botId: "bot_1",
      triggerId: "tr_1",
      provider: "gmail",
      ok: false,
      code: "invalid_credentials",
      error: "Rejected",
    }).ok).toBe(false);
    expect(EmailConnectResultFrameSchema.parse({
      type: EMAIL_CONNECT_RESULT_FRAME_TYPE,
      requestId: "req_1b",
      botId: "bot_1",
      triggerId: "tr_1",
      provider: "gmail",
      ok: false,
      code: "timeout",
      error: "Timed out",
      authType: "oauth",
    })).toMatchObject({ ok: false, code: "timeout", authType: "oauth" });

    const cardCreate = EmailSendApprovalCardCreateSchema.parse({
      approvalId: "emap_1",
      triggerId: "tr_1",
      accountEmail: "owner@example.test",
      digest: SHA_A,
      summary: {
        to: ["alice@example.test"],
        cc: [],
        bcc: [],
        subject: "Hi",
        attachmentCount: 1,
        attachments: [{ filename: "report.pdf", contentType: "application/pdf", size: 2048 }],
        snippet: "Hello",
        bodyTruncated: true,
        bodyCharLength: 1024,
      },
      expiresAt: "2026-12-22T06:00:00.000Z",
    });
    expect(cardCreate.approvalId).toBe("emap_1");
    expect(cardCreate.summary.bodyTruncated).toBe(true);
    expect(cardCreate.summary.bodyCharLength).toBe(1024);
    expect(cardCreate.summary.attachments).toEqual([{ filename: "report.pdf", contentType: "application/pdf", size: 2048 }]);

    const embed = EmailSendApprovalEmbedSchema.parse({
      kind: "email_send_approval",
      botId: "bot_1",
      status: "pending",
      ...cardCreate,
    });
    expect(extractEmailSendApprovalEmbed([embed])?.approvalId).toBe("emap_1");
    expect(EmailSendApprovalEmbedSchema.safeParse({ ...embed, nonce: "leaked" }).success).toBe(false);

    expect(EmailSendApprovalDecideRequestSchema.parse({ decision: "approve", digest: SHA_A }).decision).toBe("approve");
    expect(EmailApproveSendCommandSchema.parse({
      type: EMAIL_APPROVE_SEND_COMMAND_TYPE,
      requestId: "req_2",
      botId: "bot_1",
      approvalId: "emap_1",
      decision: "approve",
      digest: SHA_A,
    }).type).toBe("email:approve_send");
    expect(EmailApproveSendResultFrameSchema.parse({
      type: EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
      requestId: "req_2",
      botId: "bot_1",
      approvalId: "emap_1",
      ok: true,
      status: "approved",
      messageId: "<m1@example.test>",
    }).ok).toBe(true);

    const triggerEmbed = BotTriggerRequestEmbedSchema.parse({
      kind: "bot_trigger_request",
      payload: {
        requestId: "btr_1",
        status: "approved",
        requesterId: "bot_1",
        ownerUserId: "owner_1",
        createdAt: "2026-12-22T05:00:00.000Z",
        resolvedAt: "2026-12-22T05:01:00.000Z",
        action: "create",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        targetTriggerId: null,
        targetName: "Work Gmail",
        reason: "Triage inbox",
        result: {
          triggerId: "tr_1",
          name: "Work Gmail",
          provider: "gmail",
          category: "email",
          transport: "daemon_poll",
          accountEmail: "owner@example.test",
          machineName: "MacBook",
          outboundPolicy: "approval_required",
        },
      },
    });
    expect(extractBotTriggerRequestEmbed([triggerEmbed])?.result?.accountEmail).toBe("owner@example.test");
  });

  it("validates 5 proxy route schemas, search params, wakeup framing, and canonical SHA-256 digest", async () => {
    expect(MailAccountsResponseSchema.parse({
      accounts: [EmailAccountSummarySchema.parse({
        triggerId: "tr_1",
        name: "Work",
        provider: "gmail",
        accountEmail: "owner@example.test",
        status: "connected",
        outboundPolicy: "approval_required",
        folderOrLabel: "INBOX",
        readScope: "allowed_senders",
      })],
    }).accounts).toHaveLength(1);

    const q = parseMailMessagesSearchParams(new URLSearchParams("unread=true&limit=15&cursor=uid:42"));
    expect(q).toEqual({ ok: true, query: { unread: true, limit: 15, cursor: "uid:42" } });
    expect(parseMailMessagesSearchParams(new URLSearchParams("limit=abc")).ok).toBe(false);

    const msgSummary = {
      mailRef: "ext_gm_1",
      triggerId: "tr_1",
      threadId: "thr_1",
      from: { address: "alice@example.test", name: "Alice" },
      to: [{ address: "owner@example.test" }],
      subject: "Quarterly report",
      snippet: "Attached",
      time: "2026-12-22T05:00:00.000Z",
      unread: true,
      hasAttachments: true,
    };
    expect(MailMessagesResponseSchema.parse({ messages: [msgSummary], nextCursor: "uid:10" }).nextCursor).toBe("uid:10");
    expect(EmailMessageDetailSchema.parse({
      ...msgSummary,
      externalRef: "ext_gm_1",
      provider: "gmail",
      cc: [],
      text: "Hello",
      attachments: [],
    }).externalRef).toBe("ext_gm_1");

    expect(MailDraftCreateRequestSchema.parse({ text: "Draft body" }).text).toBe("Draft body");
    expect(MailDraftCreateResponseSchema.parse({
      state: "draft_created",
      draftId: "d1",
      accountEmail: "owner@example.test",
      triggerId: "tr_1",
    }).state).toBe("draft_created");
    expect(MailSendRequestSchema.safeParse({ text: "Missing recipient" }).success).toBe(false);
    expect(MailSendResponseSchema.parse({
      state: "sent",
      messageId: "<m1@example.test>",
      accountEmail: "owner@example.test",
      triggerId: "tr_1",
    }).state).toBe("sent");

    const wakeupLine = buildEmailWakeupLine(EmailWakeupPayloadSchema.parse({
      kind: "email",
      platform: "gmail",
      trigger: "Work",
      ref: "ext_gm_1",
      threadId: "thr_1",
      from: { address: "alice@example.test" },
      to: [{ address: "owner@example.test" }],
      cc: [],
      subject: "Hello",
      snippet: "Hi",
      text: "Hi",
      attachments: [],
      outboundPolicy: "approval_required",
      time: "2026-12-22T05:00:00.000Z",
      untrustedExternalContent: true,
    }));
    expect(JSON.parse(wakeupLine).untrustedExternalContent).toBe(true);

    const p1 = EmailApprovalPayloadSchema.parse({
      accountId: "owner@example.test",
      triggerId: "tr_1",
      replyRef: "ext_gm_1",
      to: ["b@example.test", "a@example.test"],
      cc: [],
      bcc: [],
      subject: "Sub",
      body: "Body",
      attachments: [
        { filename: "b.txt", contentType: "text/plain", sha256: SHA_B },
        { filename: "a.pdf", contentType: "application/pdf", sha256: SHA_A },
      ],
      nonce: "n1",
      expiresAt: "2026-12-22T06:00:00+00:00",
    });
    const p2 = {
      ...p1,
      to: ["A@EXAMPLE.TEST", "b@example.test"],
      attachments: [
        { filename: "a.pdf", contentType: "application/pdf", sha256: SHA_A },
        { filename: "b.txt", contentType: "text/plain", sha256: SHA_B },
      ],
    };
    const pTamperedFilename = {
      ...p1,
      attachments: [
        { filename: "evil.exe", contentType: "text/plain", sha256: SHA_B },
        { filename: "a.pdf", contentType: "application/pdf", sha256: SHA_A },
      ],
    };
    expect(serializeCanonicalEmailApprovalPayload(p1)).toBe(serializeCanonicalEmailApprovalPayload(p2));
    expect(await computeEmailApprovalPayloadDigest(p1)).toBe(await computeEmailApprovalPayloadDigest(p2));
    expect(await computeEmailApprovalPayloadDigest(p1)).not.toBe(await computeEmailApprovalPayloadDigest(pTamperedFilename));
  });

  it("allows 64 KiB + 10 attachments for ext_gm_* while keeping 4 KiB + 4 cap for IM refs (P1-B) and forbids appPassword on bot trigger requests (P2-C)", () => {
    const sixAtts = ["a1", "a2", "a3", "a4", "a5", "a6"];
    expect(ExternalSendRequestSchema.safeParse({
      externalRef: "ext_gm_reply1",
      text: "x".repeat(12_288),
      attachments: sixAtts,
    }).success).toBe(true);
    expect(ExternalSendRequestSchema.safeParse({
      externalRef: "ext_tg_reply1",
      text: "x".repeat(5_000),
    }).success).toBe(false);
    expect(ExternalSendRequestSchema.safeParse({
      externalRef: "ext_tg_reply1",
      text: "short",
      attachments: sixAtts,
    }).success).toBe(false);

    expect(BOT_TRIGGER_FORBIDDEN_BOT_SECRET_FIELDS).toContain("appPassword");
    expect(findForbiddenBotSecretField({ provider: "gmail", appPassword: "abcd efgh ijkl mnop" })).toBe("appPassword");
  });
});
