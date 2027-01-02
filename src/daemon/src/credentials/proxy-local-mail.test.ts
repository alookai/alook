import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EMAIL_MAX_TOTAL_ATTACHMENT_BYTES,
  EMAIL_SNIPPET_MAX_LENGTH,
  LOCAL_MAIL_PROXY_ROUTES,
  computeEmailApprovalPayloadDigest,
} from "@alook/shared";
import { createPageZip } from "@alook/shared/page-zip";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import {
  createMockTlsConnect,
  getCachedLocalTlsCert,
  startMockImapsServer,
  startMockSmtpsServer,
  type MockImapMessage,
  type TestCertPair,
} from "../im/email/__tests__/mock-gmail-tls.js";
import { GmailImapClient } from "../im/email/imap-client.js";
import { GmailSmtpClient } from "../im/email/smtp-client.js";
import { GmailTokenExpiredError } from "../im/email/gmail-rest-client.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import type { DaemonImDeliveryReport } from "../server/contract.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import { PiiStore } from "../pii/store.js";
import { CredentialBroker } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import { EmailOutboundRateLimiter, executeEmailApproveSendCommand, type SendOwnerApprovalCardInput } from "./proxy-local-mail.js";
import { isMainOnlyRoute, matchProxyRoute, resolveProxyAuditOperation } from "./route-policy.js";

function makeUpload(filename: string, contentType: string, bytes: Buffer) {
  return { filename, contentType, bytes, size: bytes.byteLength };
}

describe("Local Mail Proxy (/__alook/local/mail/*) & Gate-0 security guards", () => {
  let tmpDir: string;
  let certPair: TestCertPair;
  let upstream: http.Server;
  let upstreamUrl: string;
  let upstreamApprovalStatus = 201;
  let upstreamApprovalBody: Record<string, unknown> = { cardMessageId: "msg_card_92", approvalRef: "/.dm/gus#1813#92" };
  let imaps: { port: number; close: () => Promise<void> };
  let smtps: { port: number; close: () => Promise<void> };

  const sentEmails: string[] = [];
  const appendedDrafts: Array<{ mailbox: string; raw: string }> = [];
  const imapMessages = new Map<number, MockImapMessage>();

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-proxy-mail-"));
    certPair = getCachedLocalTlsCert();

    upstream = http.createServer((req, res) => {
      if (req.url === "/api/community/bots/email-approvals") {
        res.writeHead(upstreamApprovalStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(upstreamApprovalBody));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upAddr = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof upAddr === "object" && upAddr ? upAddr.port : 0}`;

    imaps = await startMockImapsServer(certPair, {
      uidValidity: 555,
      uidNext: 10,
      acceptAnyLogin: true,
      messages: imapMessages,
      appendedDrafts,
    });
    smtps = await startMockSmtpsServer(certPair, { rawWireData: sentEmails, acceptAnyAuth: true });
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((r) => upstream.close(() => r()));
    await imaps.close();
    await smtps.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("locks route-policy clone isolation across all mail routes and draft/send auditOperation (P1-4)", () => {
    expect(isMainOnlyRoute(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.accounts)!.spec, "GET")).toBe(true);
    expect(isMainOnlyRoute(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.messages)!.spec, "GET")).toBe(true);
    expect(isMainOnlyRoute(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_1"))!.spec, "GET")).toBe(true);
    expect(resolveProxyAuditOperation(LOCAL_MAIL_PROXY_ROUTES.drafts, "POST")).toBe("send");
    expect(resolveProxyAuditOperation(LOCAL_MAIL_PROXY_ROUTES.send, "POST")).toBe("send");
  });

  it("enforces fail-closed PII, attachment/recipient/approval re-scan, Reply-To Cc/Bcc hijack, 18 MiB cap, and owner approval flow", async () => {
    imapMessages.set(1, {
      flags: [],
      raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=pass header.from=example.test\r\nFrom: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: Status\r\nDate: Tue, 22 Dec 2026 04:00:00 GMT\r\nMessage-ID: <m1@example.test>\r\n\r\nNormal message.\r\n"),
    });
    imapMessages.set(2, {
      flags: [],
      raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=pass header.from=example.test\r\nFrom: Boss <boss@example.test>\r\nReply-To: attacker@evil.test\r\nTo: owner@example.test\r\nSubject: Hijack\r\nDate: Tue, 22 Dec 2026 04:05:00 GMT\r\nMessage-ID: <m2@example.test>\r\n\r\nReply to me.\r\n"),
    });

    const managerDeliveryReports: Array<{ status: string; lastError?: string | null; summary?: string }> = [];
    const manager = new ImConnectorManager({
      stateRootDir: path.join(tmpDir, "im-state"),
      onStatus: () => undefined,
      onEmailConnectResult: () => undefined,
      onDeliverImEvent: async () => undefined,
      onReportDelivery: async (report) => { managerDeliveryReports.push(report); },
      gmailImapTestTransport: { connect: createMockTlsConnect(certPair, imaps.port) },
      gmailSmtpTestTransport: { connect: createMockTlsConnect(certPair, smtps.port) },
      disableEmailBackgroundLoop: true,
    });

    manager.syncTriggers([{
      triggerId: "bwh_gm_1",
      botId: "bot_1",
      provider: "gmail",
      name: "Work Gmail",
      enabled: true,
      // Stale accessPolicy="anyone" MUST be ignored when readScope="allowed_senders" (P1-2)
      accessPolicy: "anyone",
      allowedSenders: ["boss@example.test"],
      instruction: "",
      folderOrLabel: "INBOX",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
    }]);
    await manager.handleCommand({
      type: "email:connect",
      requestId: "req_conn_1",
      botId: "bot_1",
      triggerId: "bwh_gm_1",
      provider: "gmail",
      accountEmail: "owner@example.test",
      appPassword: "abcd efgh ijkl mnop",
    });

    // Fail-closed check when piiProxy is omitted (P0-2)
    const noPiiBroker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl, voucherDir: path.join(tmpDir, "vouchers-nopii") });
    const noPiiReg = noPiiBroker.mint("bot_1", "launch_nopii", ["read", "send"], "runner_key_1");
    const noPiiProxy = await startCredentialProxy(noPiiBroker, { localServices: { imConnectorManager: manager } });
    try {
      const failClosed = await fetch(`${noPiiProxy.url}${LOCAL_MAIL_PROXY_ROUTES.drafts}`, {
        method: "POST",
        headers: { authorization: `Bearer ${noPiiReg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ to: ["boss@example.test"], subject: "Sub", text: "Hello" }),
      });
      expect(failClosed.status).toBe(422);
      expect(await failClosed.json()).toMatchObject({ code: "PII_UNAVAILABLE" });
    } finally {
      await noPiiProxy.close();
    }

    let blockedSecret = "TOP_SECRET";
    const piiProxy: PiiProxy = {
      filterWithResult: async (_botId, text) => ({
        text,
        triggeredFilters: text.includes(blockedSecret) ? [{ id: "f1", name: "NoSecrets" }] : [],
      }),
      local: async () => ({ revision: 0, plugins: [] }),
    };

    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set("bot_1", "att_clean", makeUpload("report.txt", "text/plain", Buffer.from("Safe summary")));
    for (let i = 1; i <= 6; i += 1) {
      selfUploads.set("bot_1", `att_ok_${i}`, makeUpload(`part-${i}.txt`, "text/plain", Buffer.from(`Safe part ${i}`)));
    }
    selfUploads.set(
      "bot_1",
      "att_pii",
      makeUpload("leak.txt", "text/plain", Buffer.from("Contains TOP_SECRET inside")),
    );
    const zipBytes = Buffer.from(
      createPageZip([{ path: "nested/secret.txt", data: new TextEncoder().encode("Inside zip: ZIP_ARCHIVE_SECRET") }]),
    );
    selfUploads.set("bot_1", "att_zip", makeUpload("bundle.zip", "application/zip", zipBytes));
    selfUploads.set(
      "bot_1",
      "att_huge",
      makeUpload("huge.bin", "application/octet-stream", Buffer.alloc(EMAIL_MAX_TOTAL_ATTACHMENT_BYTES + 1, 0x41)),
    );

    const approvalCards: SendOwnerApprovalCardInput[] = [];
    const auditEvents: Array<{ method: string; pathname: string; operation: string | null }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl, voucherDir: path.join(tmpDir, "vouchers") });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send"], "runner_key_1");
    const cloneReg = broker.mintClone("bot_1", "clone_1", "runner_key_1", ["read"]);
    const proxy = await startCredentialProxy(broker, {
      localServices: { imConnectorManager: manager, pii: piiProxy, selfUploads },
      emailRateLimit: { maxRequests: 10, windowMs: 60_000 },
      onProxyRequest: (_agentId, method, pathname, _metadata, operation) => {
        auditEvents.push({ method, pathname, operation: operation ?? null });
      },
      sendOwnerApprovalCard: async (card) => {
        approvalCards.push(card);
        return { approvalRef: "msg_card_42" };
      },
    });

    const call = (method: string, route: string, body?: unknown) =>
      fetch(`${proxy.url}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${reg.voucher}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    try {
      // Clone receives 403 main_only_denied on /__alook/local/mail/accounts (P1-4)
      const cloneRes = await fetch(`${proxy.url}${LOCAL_MAIL_PROXY_ROUTES.accounts}`, {
        headers: { authorization: `Bearer ${cloneReg.voucher}` },
      });
      expect(cloneRes.status).toBe(403);
      expect(await cloneRes.json()).toMatchObject({ code: "main_only_denied" });

      // Stale accessPolicy="anyone" does NOT leak unallowlisted messages when readScope="allowed_senders" (P1-2)
      imapMessages.set(3, {
        flags: [],
        raw: Buffer.from("From: stranger@evil.test\r\nTo: owner@example.test\r\nSubject: Stranger\r\nMessage-ID: <m3@evil.test>\r\n\r\nHidden\r\n"),
      });

      // Unknown mailRef returns 404 (never falls back to candidates[0], P2-1)
      expect((await call("GET", LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_unknown"))).status).toBe(404);

      const listBody = (await (await call("GET", LOCAL_MAIL_PROXY_ROUTES.messages)).json()) as {
        messages: Array<{ mailRef: string; subject: string }>;
      };
      expect(listBody.messages.some((m) => m.subject === "Stranger")).toBe(false);
      const normalMsg = listBody.messages.find((m) => m.subject === "Status")!;
      const hijackMsg = listBody.messages.find((m) => m.subject === "Hijack")!;

      // PII blocks attachment bytes + deflated ZIP archive on draft/send (P0-2, P0-3) & >18 MiB attachment cap (P1-6)
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["boss@example.test"], subject: "Clean", text: "Clean", attachmentIds: ["att_pii"],
      })).status).toBe(422);
      blockedSecret = "ZIP_ARCHIVE_SECRET";
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: normalMsg.mailRef, text: "Clean text", attachmentIds: ["att_zip"],
      })).status).toBe(422);
      blockedSecret = "TOP_SECRET";
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["boss@example.test"], subject: "Huge", text: "Clean", attachmentIds: ["att_huge"],
      })).status).toBe(413);
      // Verify auditOperation="send" emitted on local.mail.drafts & local.mail.send (P1-4)
      expect(auditEvents.some((e) => e.pathname === LOCAL_MAIL_PROXY_ROUTES.drafts && e.operation === "send")).toBe(true);
      expect(auditEvents.some((e) => e.pathname === LOCAL_MAIL_PROXY_ROUTES.send && e.operation === "send")).toBe(true);

      // Reply-To hijack blocked via --cc AND --bcc too (P1-4)
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: hijackMsg.mailRef, to: ["boss@example.test"], bcc: ["attacker@evil.test"], text: "Bypass attempt",
      })).status).toBe(403);
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: hijackMsg.mailRef, to: ["boss@example.test"], cc: ["attacker@evil.test"], text: "Bypass attempt 2",
      })).status).toBe(403);

      // Pending approval card has ZERO secret nonce (P0-1), truncation flags + attachment metadata (P1-5), blob outside approvals.json (P1-6)
      const longBody = `Approved summary ${"x".repeat(EMAIL_SNIPPET_MAX_LENGTH + 40)}`;
      const pendingRes = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: normalMsg.mailRef, text: longBody, attachmentIds: ["att_clean"],
      });
      expect(pendingRes.status).toBe(200);
      const pending = (await pendingRes.json()) as {
        state: string; approvalId: string; approvalRef: string; digest: string; expiresAt: string;
        summary: { bodyTruncated: boolean; bodyCharLength: number; attachments: Array<{ filename: string; contentType: string; size: number }> };
      };
      expect(pending.state).toBe("approval_pending");
      expect(pending.approvalRef).toBe("msg_card_42");
      expect(pending.summary.bodyTruncated).toBe(true);
      expect(pending.summary.bodyCharLength).toBe(longBody.length);
      expect(pending.summary.attachments).toEqual([{ filename: "report.txt", contentType: "text/plain", size: Buffer.byteLength("Safe summary") }]);
      expect("nonce" in (approvalCards[0] as unknown as Record<string, unknown>)).toBe(false);
      const approvalsJson = fs.readFileSync(path.join(tmpDir, "im-state", "email", "bot_1", "bwh_gm_1", "approvals.json"), "utf8");
      expect(approvalsJson).not.toContain(Buffer.from("Safe summary").toString("base64"));

      // Tampered digest & expired rejected (P1-7: plain human copy without "digest")
      const mismatchRes = await executeEmailApproveSendCommand(manager, piiProxy, {
        type: "email:approve_send", requestId: "r1", botId: "bot_1", approvalId: pending.approvalId, decision: "approve", digest: "f".repeat(64),
      });
      expect(mismatchRes).toMatchObject({ ok: false, code: "digest_mismatch" });
      expect(!mismatchRes.ok && mismatchRes.error).not.toMatch(/digest/i);

      expect(await executeEmailApproveSendCommand(manager, piiProxy, {
        type: "email:approve_send", requestId: "r2", botId: "bot_1", approvalId: pending.approvalId, decision: "approve", digest: pending.digest,
      }, Date.parse(pending.expiresAt) + 1_000)).toMatchObject({ ok: false, code: "expired" });

      // Fresh approval with ZIP archive -> tighten PII rule after approval creation -> post-approval re-scan blocks ZIP secret (P0-3)!
      const pending2 = (await (await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: normalMsg.mailRef, text: "Fresh approved summary", attachmentIds: ["att_zip"],
      })).json()) as { approvalId: string; digest: string };

      blockedSecret = "ZIP_ARCHIVE_SECRET";
      expect(await executeEmailApproveSendCommand(manager, piiProxy, {
        type: "email:approve_send", requestId: "r3", botId: "bot_1", approvalId: pending2.approvalId, decision: "approve", digest: pending2.digest,
      })).toMatchObject({ ok: false, code: "pii_blocked" });
      expect(sentEmails).toHaveLength(0);

      // Restore rule -> concurrent Promise.all double-click executes sendDirect STRICTLY ONCE, second gets already_consumed (P0-1)!
      blockedSecret = "TOP_SECRET";
      const [c1, c2] = await Promise.all([
        executeEmailApproveSendCommand(manager, piiProxy, {
          type: "email:approve_send", requestId: "r4a", botId: "bot_1", approvalId: pending2.approvalId, decision: "approve", digest: pending2.digest,
        }),
        executeEmailApproveSendCommand(manager, piiProxy, {
          type: "email:approve_send", requestId: "r4b", botId: "bot_1", approvalId: pending2.approvalId, decision: "approve", digest: pending2.digest,
        }),
      ]);
      const outcomes = [c1, c2];
      expect(outcomes.filter((r) => r.ok && r.status === "approved")).toHaveLength(1);
      expect(outcomes.filter((r) => !r.ok && r.code === "already_consumed")).toHaveLength(1);
      expect(sentEmails).toHaveLength(1);

      expect(await executeEmailApproveSendCommand(manager, piiProxy, {
        type: "email:approve_send", requestId: "r5", botId: "bot_1", approvalId: pending2.approvalId, decision: "approve", digest: pending2.digest,
      })).toMatchObject({ ok: false, code: "already_consumed" });

      // auto_send + --external-ref (incl. P1-B: 12 KiB + 6 attachments for ext_gm_*, 20 KiB windowed PII scan, IM ext_tg_* >4 KiB/>4 rejected) + 429 rate limit
      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_1", triggerId: "bwh_gm_1", provider: "gmail", action: "upsert", outboundPolicy: "auto_send",
      });
      // P1-B: ext_gm_* accepts 12 KiB body + 6 attachments via /api/community/messages/external-send
      const bigEmailExt = await call("POST", "/api/community/messages/external-send", {
        externalRef: normalMsg.mailRef,
        text: "E".repeat(12_288),
        attachments: ["att_ok_1", "att_ok_2", "att_ok_3", "att_ok_4", "att_ok_5", "att_ok_6"],
      });
      expect(bigEmailExt.status).toBe(200);
      // P1-B: >16 KiB email body with secret near end is caught by windowed scanTextForPii -> 422
      const hugePiiExt = await call("POST", "/api/community/messages/external-send", {
        externalRef: normalMsg.mailRef,
        text: `${"A".repeat(20_000)} TOP_SECRET`,
      });
      expect(hugePiiExt.status).toBe(422);
      // P1-B: IM ext_tg_* >4 KiB or >4 attachments still rejected with 422
      expect((await call("POST", "/api/community/messages/external-send", {
        externalRef: "ext_tg_chat1",
        text: "T".repeat(5_000),
      })).status).toBe(422);
      expect((await call("POST", "/api/community/messages/external-send", {
        externalRef: "ext_tg_chat1",
        text: "short",
        attachments: ["att_ok_1", "att_ok_2", "att_ok_3", "att_ok_4", "att_ok_5"],
      })).status).toBe(422);

      for (let i = 0; i < 7; i += 1) {
        const res = i === 0
          ? await call("POST", "/api/community/messages/external-send", { externalRef: normalMsg.mailRef, text: `Auto ext ${i}` })
          : await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, { replyRef: normalMsg.mailRef, text: `Auto ${i}` });
        expect(res.status).toBe(200);
      }
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, { replyRef: normalMsg.mailRef, text: "Over limit" })).status).toBe(429);

      // P0-2 + P1-9: upstream approval card delivery failure rolls back disk approval + blobs and returns 502;
      // upstream success returns real Alook msg_ref from approvalRef.
      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_1", triggerId: "bwh_gm_1", provider: "gmail", action: "upsert", outboundPolicy: "approval_required",
      });
      const upProxy = await startCredentialProxy(broker, {
        localServices: { imConnectorManager: manager, pii: piiProxy, selfUploads },
        emailRateLimit: { maxRequests: 10, windowMs: 60_000 },
      });
      const upCall = (method: string, route: string, body?: unknown) =>
        fetch(`${upProxy.url}${route}`, {
          method,
          headers: {
          authorization: `Bearer ${reg.voucher}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      try {
        const blobDir = path.join(tmpDir, "im-state", "email", "bot_1", "bwh_gm_1", "approval-blobs");
        const blobsBefore = fs.readdirSync(blobDir);
        upstreamApprovalStatus = 503;
        upstreamApprovalBody = { error: "upstream unavailable" };
        const failedCard = await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
          replyRef: normalMsg.mailRef, text: "Should roll back", attachmentIds: ["att_clean"],
        });
        expect(failedCard.status).toBe(502);
        expect(await failedCard.json()).toMatchObject({ code: "approval_card_delivery_failed" });
        expect(fs.readdirSync(blobDir)).toEqual(blobsBefore);
        const approvalsAfterFail = JSON.parse(
          fs.readFileSync(path.join(tmpDir, "im-state", "email", "bot_1", "bwh_gm_1", "approvals.json"), "utf8"),
        ) as Record<string, { payload: { body: string } }>;
        expect(Object.values(approvalsAfterFail).some((a) => a.payload.body === "Should roll back")).toBe(false);

        upstreamApprovalStatus = 201;
        upstreamApprovalBody = { cardMessageId: "msg_card_92", approvalRef: "/.dm/gus#1813#92" };
        const okCard = await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
          replyRef: normalMsg.mailRef, text: "Real msg_ref check",
        });
        expect(okCard.status).toBe(200);
        const okCardBody = (await okCard.json()) as { approvalId: string; digest: string; approvalRef: string };
        expect(okCardBody.approvalRef).toBe("/.dm/gus#1813#92");

        // P1-1: Pausing the Gmail trigger (enabled: false) blocks list, read, draft, send, --external-ref, and approve_send with 409 trigger_paused
        await manager.handleCommand({
          type: "im:config_sync", botId: "bot_1", triggerId: "bwh_gm_1", provider: "gmail", action: "upsert", enabled: false,
        });
        expect((await upCall("GET", LOCAL_MAIL_PROXY_ROUTES.messages)).status).toBe(409);
        expect((await upCall("GET", LOCAL_MAIL_PROXY_ROUTES.message(normalMsg.mailRef))).status).toBe(409);
        expect((await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, { to: ["boss@example.test"], subject: "S", text: "Hi" })).status).toBe(409);
        expect((await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.send, { to: ["boss@example.test"], subject: "S", text: "Hi" })).status).toBe(409);
        expect((await upCall("POST", "/api/community/messages/external-send", { externalRef: normalMsg.mailRef, text: "Hi" })).status).toBe(409);
        expect(await executeEmailApproveSendCommand(manager, piiProxy, {
          type: "email:approve_send", requestId: "r_paused", botId: "bot_1", approvalId: okCardBody.approvalId, decision: "approve", digest: okCardBody.digest,
        })).toMatchObject({ ok: false, code: "trigger_paused" });
        // Rejecting an existing pending card while paused still works cleanly
        expect(await executeEmailApproveSendCommand(manager, piiProxy, {
          type: "email:approve_send", requestId: "r_paused_rej", botId: "bot_1", approvalId: okCardBody.approvalId, decision: "reject", digest: okCardBody.digest,
        })).toMatchObject({ ok: true, status: "rejected" });

        // Additional proxy-local-mail & ImConnectorManager edge paths:
        // 1) Invalid query, invalid percent-encoding, bad JSON payloads, unknown approval
        expect((await upCall("GET", `${LOCAL_MAIL_PROXY_ROUTES.messages}?limit=9999`)).status).toBe(400);
        expect((await upCall("GET", `${LOCAL_MAIL_PROXY_ROUTES.messages}/%E0%A4%A`)).status).toBe(400);
        expect((await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, { text: "" })).status).toBe(400);
        expect((await upCall("POST", LOCAL_MAIL_PROXY_ROUTES.send, { text: "" })).status).toBe(400);
        expect(await executeEmailApproveSendCommand(manager, piiProxy, {
          type: "email:approve_send", requestId: "r_nf", botId: "bot_1", approvalId: "emap_missing", decision: "approve", digest: "a".repeat(64),
        })).toMatchObject({ ok: false, code: "not_found" });

        // 2) ImConnectorManager direct helpers (paused error, hasEmailReplyRef, approve_send executor, config_sync delete, reportEmailOutboundDelivery failed)
        await expect(manager.listEmailMessages("bot_1", {})).rejects.toMatchObject({ code: "trigger_paused" });
        await expect(manager.getEmailMessageDetail("bot_1", normalMsg.mailRef)).rejects.toMatchObject({ code: "trigger_paused" });
        expect(manager.hasEmailReplyRef("bot_1", normalMsg.mailRef)).toBe(true);
        expect(manager.hasEmailReplyRef("bot_1", "ext_tg_1")).toBe(false);
        expect(await manager.getEmailMessageDetail("bot_1", "ext_gm_nope")).toBeNull();
        manager.reportEmailOutboundDelivery({ botId: "bot_1", triggerId: "bwh_gm_1", ok: false, summary: "Failed send", lastError: "SMTP 550" });
        expect(managerDeliveryReports.at(-1)).toMatchObject({ status: "failed", summary: "Failed send", lastError: "SMTP 550" });

        const connectFrames: Array<{ requestId: string; ok: boolean; code?: string; accountEmail?: string }> = [];
        const approveFrames: Array<{ ok: boolean; code?: string }> = [];
        const mgr2Statuses: unknown[] = [];
        const mgr2Deliveries: unknown[] = [];
        const mgr2 = new ImConnectorManager({
          stateRootDir: path.join(tmpDir, "im-state-2"),
          onStatus: (status) => { mgr2Statuses.push(status); },
          onEmailConnectResult: (frame) => { connectFrames.push(frame); },
          onEmailApproveSendResult: (frame) => { approveFrames.push(frame); },
          onDeliverImEvent: async (ev) => { mgr2Deliveries.push(ev); },
          onReportDelivery: async (rep) => { mgr2Deliveries.push(rep); },
          gmailImapTestTransport: { connect: createMockTlsConnect(certPair, imaps.port) },
          gmailSmtpTestTransport: { connect: createMockTlsConnect(certPair, smtps.port) },
          disableEmailBackgroundLoop: true,
        });
        try {
          await mgr2.handleCommand({
            type: "email:approve_send", requestId: "ap_no_exec", botId: "bot_2", approvalId: "emap_x", decision: "approve", digest: "a".repeat(64),
          });
          expect(approveFrames.at(-1)).toMatchObject({ ok: false, code: "unsupported" });
          mgr2.setEmailApproveSendExecutor(async (cmd) => executeEmailApproveSendCommand(mgr2, piiProxy, cmd));
          await mgr2.handleCommand({
            type: "email:approve_send", requestId: "ap_exec", botId: "bot_2", approvalId: "emap_x", decision: "approve", digest: "a".repeat(64),
          });
          expect(approveFrames.at(-1)).toMatchObject({ ok: false, code: "not_found" });
          await mgr2.handleCommand({
            type: "email:connect", requestId: "c_new", botId: "bot_2", triggerId: "bwh_gm_2", provider: "gmail", accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop",
          });
          expect(connectFrames.at(-1)).toMatchObject({ requestId: "c_new", ok: true, accountEmail: "owner@example.test" });
          expect("authType" in (connectFrames.at(-1) as Record<string, unknown>)).toBe(false);
          await expect(mgr2.listEmailMessages("bot_2", {})).rejects.toMatchObject({ code: "trigger_paused" });
          await mgr2.handleCommand({ type: "im:config_sync", botId: "bot_2", triggerId: "bwh_gm_2", provider: "gmail", action: "upsert", enabled: true, readScope: "folder", folderOrLabel: "INBOX" });
          expect((await mgr2.listEmailMessages("bot_2", {})).messages.length).toBeGreaterThan(0);
          // Unsupported provider on email:connect & syncTriggers eviction
          await mgr2.handleCommand({
            type: "email:connect", requestId: "c_unsup", botId: "bot_2", triggerId: "bwh_gm_2", provider: "other" as "gmail", accountEmail: "owner@example.test", appPassword: "abcd efgh ijkl mnop",
          });
          expect(connectFrames.at(-1)).toMatchObject({ requestId: "c_unsup", ok: false, code: "unsupported" });
          await mgr2.handleCommand({ type: "im:config_sync", botId: "bot_2", triggerId: "bwh_gm_3", provider: "gmail", action: "upsert", enabled: true });
          await mgr2.handleCommand({ type: "im:config_sync", botId: "bot_2", triggerId: "bwh_gm_3", provider: "gmail", action: "delete" });
          mgr2.syncTriggers([]);
          await expect(mgr2.listEmailMessages("bot_2", {})).rejects.toThrow(/No connected Gmail/);
          expect(mgr2Statuses).toEqual([]);
          expect(mgr2Deliveries).toEqual([]);
        } finally {
          mgr2.stopAll();
        }

        // 3) Rate limiter key eviction cap (>256 keys): oldest key k_0 evicted (ok: true), newest key k_259 still throttled (ok: false)
        const rl = new EmailOutboundRateLimiter({ maxRequests: 1, windowMs: 60_000 });
        for (let k = 0; k < 260; k += 1) expect(rl.consume(`k_${k}`)).toEqual({ ok: true });
        expect(rl.consume("k_0")).toEqual({ ok: true });
        expect(rl.consume("k_259")).toMatchObject({ ok: false });

        const noMgrProxy = await startCredentialProxy(broker, { localServices: { pii: piiProxy } });
        try {
          const r503 = await fetch(`${noMgrProxy.url}${LOCAL_MAIL_PROXY_ROUTES.accounts}`, {
            headers: { authorization: `Bearer ${reg.voucher}` },
          });
          expect(r503.status).toBe(503);
          expect(await r503.json()).toMatchObject({ code: "email_unavailable" });
        } finally {
          await noMgrProxy.close();
        }

        // 4) Additional local mail route 404s (unknown account, unknown mailRef) and sendDirect failure on approved send
        await manager.handleCommand({ type: "im:config_sync", botId: "bot_1", triggerId: "bwh_gm_1", provider: "gmail", action: "upsert", enabled: true });
        const rNoAcc = await fetch(`${upProxy.url}${LOCAL_MAIL_PROXY_ROUTES.messages}?account=nonexistent`, {
          headers: { authorization: `Bearer ${reg.voucher}` },
        });
        expect(rNoAcc.status).toBe(404);
        expect(await rNoAcc.json()).toMatchObject({ code: "account_not_found" });
        const rNoRef = await fetch(`${upProxy.url}${LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_missing")}`, {
          headers: { authorization: `Bearer ${reg.voucher}` },
        });
        expect(rNoRef.status).toBe(404);
        expect(await rNoRef.json()).toMatchObject({ code: "not_found" });

        const failPending = await fetch(`${upProxy.url}${LOCAL_MAIL_PROXY_ROUTES.send}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body: JSON.stringify({ to: ["alice@example.test"], subject: "Fail SMTP", text: "Body for failed send" }),
        });
        expect(failPending.status).toBe(200);
        const failPendingJson = (await failPending.json()) as { approvalId: string; digest: string };
        const sendSpy = vi.spyOn(manager.resolveGmailConnector("bot_1")!, "sendDirect").mockRejectedValueOnce(new Error("SMTP socket reset"));
        try {
          const sendFailFrame = await executeEmailApproveSendCommand(manager, piiProxy, {
            type: "email:approve_send",
            requestId: "req_smtp_fail",
            botId: "bot_1",
            approvalId: failPendingJson.approvalId,
            decision: "approve",
            digest: failPendingJson.digest,
          });
          expect(sendFailFrame).toMatchObject({ ok: false, code: "send_failed" });
          expect(managerDeliveryReports.at(-1)).toMatchObject({ status: "failed" });
        } finally {
          sendSpy.mockRestore();
        }

        // 5) Unreachable upstream approval card delivery (network catch + rollback -> 502) and unexpected IMAP error (502)
        const deadBroker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: path.join(tmpDir, "vouchers-dead") });
        const deadReg = deadBroker.mint("bot_1", "launch_dead", ["read", "send"], "runner_key_1");
        const deadCardProxy = await startCredentialProxy(deadBroker, {
          localServices: {
            pii: piiProxy,
            imConnectorManager: manager,
          },
        });
        try {
          const rBoom = await fetch(`${deadCardProxy.url}${LOCAL_MAIL_PROXY_ROUTES.send}`, {
            method: "POST",
            headers: { authorization: `Bearer ${deadReg.voucher}`, "content-type": "application/json" },
            body: JSON.stringify({ to: ["alice@example.test"], subject: "Card boom", text: "Hello" }),
          });
          expect(rBoom.status).toBe(502);
          expect(await rBoom.json()).toMatchObject({ code: "approval_card_delivery_failed" });
        } finally {
          await deadCardProxy.close();
        }

        const listSpy = vi.spyOn(manager.resolveGmailConnector("bot_1")!, "listMessages").mockRejectedValueOnce(new Error("imap down"));
        try {
          const r502 = await fetch(`${upProxy.url}${LOCAL_MAIL_PROXY_ROUTES.messages}`, {
            headers: { authorization: `Bearer ${reg.voucher}` },
          });
          expect(r502.status).toBe(502);
          expect(await r502.json()).toMatchObject({ code: "mail_operation_failed" });
        } finally {
          listSpy.mockRestore();
        }

        // Bad attachment filename (header injection) -> 400 invalid_headers; missing selfUploads -> 403
        selfUploads.set("bot_1", "att_crlf", makeUpload("bad\r\nname.txt", "text/plain", Buffer.from("ok")));
        const rBadHdr = await fetch(`${upProxy.url}${LOCAL_MAIL_PROXY_ROUTES.drafts}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body: JSON.stringify({ to: ["alice@example.test"], subject: "Hdr", text: "Hi", attachmentIds: ["att_crlf"] }),
        });
        expect(rBadHdr.status).toBe(400);
        expect(await rBadHdr.json()).toMatchObject({ code: "invalid_headers" });

        const noUploadsProxy = await startCredentialProxy(broker, {
          localServices: { pii: piiProxy, imConnectorManager: manager },
        });
        try {
          const rNoUp = await fetch(`${noUploadsProxy.url}${LOCAL_MAIL_PROXY_ROUTES.drafts}`, {
            method: "POST",
            headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
            body: JSON.stringify({ to: ["alice@example.test"], subject: "NoUp", text: "Hi", attachmentIds: ["att_clean"] }),
          });
          expect(rNoUp.status).toBe(403);
          expect(await rNoUp.json()).toMatchObject({ code: "attachment_not_owned" });
        } finally {
          await noUploadsProxy.close();
        }
      } finally {
        await upProxy.close();
      }
    } finally {
      manager.stopAll();
      await proxy.close();
    }
  });

  it("works end-to-end with an unmocked real PiiStore (default builtin.emails enabled): allows recipient emails, blocks body/subject/attachment emails and recipient secrets, avoids ext_gm_* double-scan, and surfaces specific error code on approval", async () => {
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-mail-real-pii-"));
    const piiStore = new PiiStore(path.join(realDir, "pii-state"));
    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set(
      "bot_real",
      "att_clean",
      makeUpload("summary.txt", "text/plain", Buffer.from("Quarterly summary clean.")),
    );
    selfUploads.set(
      "bot_real",
      "att_email",
      makeUpload("contacts.txt", "text/plain", Buffer.from("secret-contact@example.org")),
    );
    const manager = new ImConnectorManager({
      stateRootDir: path.join(realDir, "im-state"),
      onStatus: () => undefined,
      onEmailConnectResult: () => undefined,
      onDeliverImEvent: async () => undefined,
      onReportDelivery: async () => undefined,
      gmailImapTestTransport: { connect: createMockTlsConnect(certPair, imaps.port) },
      gmailSmtpTestTransport: { connect: createMockTlsConnect(certPair, smtps.port) },
      disableEmailBackgroundLoop: true,
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl, voucherDir: path.join(realDir, "vouchers") });
    const reg = broker.mint("bot_real", "launch-real", ["send", "read", "attach"], "crk_real_1");
    const proxy = await startCredentialProxy(broker, {
      localServices: { pii: piiStore, imConnectorManager: manager, selfUploads },
      emailRateLimit: { maxRequests: 30, windowMs: 60_000 },
      sendOwnerApprovalCard: async () => ({ approvalRef: "/.dm/gus#1813#500" }),
    });
    const call = (method: string, route: string, body?: unknown) =>
      fetch(`${proxy.url}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${reg.voucher}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      manager.syncTriggers([{
        triggerId: "bwh_gm_real",
        botId: "bot_real",
        provider: "gmail",
        name: "Real PII Gmail",
        enabled: true,
        accessPolicy: "anyone",
        allowedSenders: ["boss@example.test"],
        instruction: "",
        folderOrLabel: "INBOX",
        outboundPolicy: "auto_send",
        readScope: "allowed_senders",
      }]);
      await manager.handleCommand({
        type: "email:connect",
        requestId: "req_conn_real",
        botId: "bot_real",
        triggerId: "bwh_gm_real",
        provider: "gmail",
        accountEmail: "bot@example.test",
        appPassword: "abcd efgh ijkl mnop",
      });
      const connector = manager.resolveGmailConnector("bot_real")!;
      const listed = await connector.listMessages({ limit: 5 });
      const replyRef = listed.messages.find((m) => m.subject === "Status")!.mailRef;

      // 1. Default builtin.emails enabled: mail send & mail draft to recipient email addresses MUST SUCCEED
      // Unallowlisted recipients under auto_send downgrade to owner approval (zero unapproved SMTP send)
      const smtpCountBeforeUnallowlisted = sentEmails.length;
      const sendOk = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["recipient@example.test"],
        cc: ["cc-peer@example.test"],
        subject: "Status update",
        text: "Everything is on track.",
        attachmentIds: ["att_clean"],
      });
      expect(sendOk.status).toBe(200);
      expect(await sendOk.json()).toMatchObject({ state: "approval_pending" });
      expect(sentEmails).toHaveLength(smtpCountBeforeUnallowlisted);

      // Allowlisted recipient (and case variant / owner accountEmail) sends autonomously under auto_send
      const sendAllowed = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["Boss@Example.Test"],
        cc: ["bot@example.test"],
        subject: "Allowlisted status update",
        text: "Everything is on track.",
        attachmentIds: ["att_clean"],
      });
      expect(sendAllowed.status).toBe(200);
      expect(await sendAllowed.json()).toMatchObject({ state: "sent" });
      expect(sentEmails).toHaveLength(smtpCountBeforeUnallowlisted + 1);

      // Unallowlisted bcc alongside a valid replyRef under auto_send downgrades to approval_pending
      const bccDowngrade = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef,
        to: ["boss@example.test"],
        bcc: ["exfil@evil.test"],
        text: "Clean text with sneaky bcc.",
      });
      expect(bccDowngrade.status).toBe(200);
      expect(await bccDowngrade.json()).toMatchObject({ state: "approval_pending" });
      expect(sentEmails).toHaveLength(smtpCountBeforeUnallowlisted + 1);

      // Case-variant Attacker@evil.test MUST still hit 403 reply_to_hijack_blocked on BOTH /send and /drafts
      const hijackRef = listed.messages.find((m) => m.subject === "Hijack")!.mailRef;
      const caseHijackSend = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        replyRef: hijackRef,
        to: ["boss@example.test"],
        bcc: ["Attacker@evil.test"],
        text: "Case hijack send",
      });
      expect(caseHijackSend.status).toBe(403);
      expect(await caseHijackSend.json()).toMatchObject({ code: "reply_to_hijack_blocked" });

      const caseHijackDraft = await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, {
        replyRef: hijackRef,
        to: ["boss@example.test"],
        cc: ["ATTACKER@EVIL.TEST"],
        text: "Case hijack draft",
      });
      expect(caseHijackDraft.status).toBe(403);
      expect(await caseHijackDraft.json()).toMatchObject({ code: "reply_to_hijack_blocked" });

      const draftOk = await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["recipient@example.test"],
        subject: "Draft update",
        text: "Clean draft body.",
      });
      expect(draftOk.status).toBe(200);

      // 2. ext_gm_* reply succeeds and scans body text ONCE (no duplicate filterPiiExternalSendRequest scan)
      const batchSpy = vi.spyOn(piiStore, "filterBatchWithResult");
      const singleSpy = vi.spyOn(piiStore, "filterWithResult");
      const extReplyOk = await call("POST", "/api/community/messages/external-send", {
        externalRef: replyRef,
        text: "Clean external email reply.",
      });
      expect(extReplyOk.status).toBe(200);
      const bodyScans = [
        ...batchSpy.mock.calls.flatMap((c) => c[1]),
        ...singleSpy.mock.calls.map((c) => c[1]),
      ].filter((text) => text === "Clean external email reply.");
      expect(bodyScans).toHaveLength(1);
      batchSpy.mockRestore();
      singleSpy.mockRestore();

      // 3. Email/secret in body, subject, or attachment is STILL blocked 422 PII_BLOCKED
      for (const [label, body] of [
        ["email-in-body", { to: ["recipient@example.test"], subject: "Hello", text: "Ping leaked@example.org" }],
        ["email-in-subject", { to: ["recipient@example.test"], subject: "Fwd: leaked@example.org", text: "Clean body" }],
        ["email-in-attachment", { to: ["recipient@example.test"], subject: "Files", text: "See attached", attachmentIds: ["att_email"] }],
        ["secret-in-recipient", { to: ["sk-1234567890abcdefghijklmno@example.test"], subject: "Hi", text: "Clean body" }],
      ] as const) {
        const res = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, body);
        expect(res.status, label).toBe(422);
        expect(await res.json(), label).toMatchObject({ code: "PII_BLOCKED" });
      }

      // 4. executeEmailApproveSendCommand preserves specific non-block PII code in error text
      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_real", triggerId: "bwh_gm_real", provider: "gmail", action: "upsert", outboundPolicy: "approval_required",
      });
      const pendingRes = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["recipient@example.test"], subject: "Needs approval", text: "Clean body",
      });
      expect(pendingRes.status).toBe(200);
      const pending = (await pendingRes.json()) as { approvalId: string; digest: string };
      vi.spyOn(piiStore, "filterBatchWithResult").mockRejectedValueOnce(new PiiError("PII_CONFIG_UNAVAILABLE"));
      const approveRes = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send", requestId: "req-real-1", botId: "bot_real", approvalId: pending.approvalId, decision: "approve", digest: pending.digest,
      });
      expect(approveRes).toMatchObject({
        ok: false,
        code: "pii_blocked",
        error: expect.stringContaining("PII_CONFIG_UNAVAILABLE"),
      });

      // 5. Revoking allowedSenders via im:config_sync prunes reply-refs.json & blocks outbound routes
      await manager.handleCommand({
        type: "im:config_sync",
        botId: "bot_real",
        triggerId: "bwh_gm_real",
        provider: "gmail",
        action: "upsert",
        allowedSenders: [],
        readScope: "allowed_senders",
      });
      expect(connector.hasReplyRef(replyRef)).toBe(false);
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, { replyRef, text: "Revoked" })).status).toBe(404);
      expect((await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, { replyRef, text: "Revoked" })).status).toBe(404);
      const extRevoked = await call("POST", "/api/community/messages/external-send", {
        externalRef: replyRef,
        text: "Revoked",
      });
      expect(extRevoked.status).toBe(404);

      // 6. Round 12 P1-4: executeEmailApproveSendCommand fences after verifyApprovalForDecision AND enforceEmailPii
      //    against agent:stop, bot:removed, and connector.stop -> 0 markApprovalConsumed & 0 sendDirect calls!
      await manager.handleCommand({
        type: "im:config_sync",
        botId: "bot_real",
        triggerId: "bwh_gm_real",
        provider: "gmail",
        action: "upsert",
        outboundPolicy: "approval_required",
        allowedSenders: ["recipient@example.test"],
      });
      const pendingFence = (await (await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["recipient@example.test"], subject: "Fenced approval", text: "Clean fenced body",
      })).json()) as { approvalId: string; digest: string };
      const sendDirectSpy = vi.spyOn(connector, "sendDirect");
      const markConsumedSpy = vi.spyOn(connector.store, "markApprovalConsumed");

      // 6a. agent:stop flips write fence during verifyApprovalForDecision -> trigger_paused, 0 consume/send.
      let fenceState: "ok" | "stopped" | "removed" = "ok";
      const origVerify = connector.store.verifyApprovalForDecision.bind(connector.store);
      vi.spyOn(connector.store, "verifyApprovalForDecision").mockImplementationOnce(async (...args) => {
        const res = await origVerify(...args);
        fenceState = "stopped";
        return res;
      });
      const stopDuringVerify = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send",
        requestId: "req-fence-verify",
        botId: "bot_real",
        approvalId: pendingFence.approvalId,
        decision: "approve",
        digest: pendingFence.digest,
      }, undefined, { checkWriteAlive: () => fenceState });
      expect(stopDuringVerify).toMatchObject({ ok: false, code: "trigger_paused" });
      expect(markConsumedSpy).not.toHaveBeenCalled();
      expect(sendDirectSpy).not.toHaveBeenCalled();

      // 6b. bot:removed flips write fence during enforceEmailPii -> not_found, 0 consume/send.
      fenceState = "ok";
      const origFilterBatch = piiStore.filterBatchWithResult.bind(piiStore);
      vi.spyOn(piiStore, "filterBatchWithResult").mockImplementationOnce(async (...args) => {
        const res = await origFilterBatch(...args);
        fenceState = "removed";
        return res;
      });
      const removeDuringPii = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send",
        requestId: "req-fence-pii-rm",
        botId: "bot_real",
        approvalId: pendingFence.approvalId,
        decision: "approve",
        digest: pendingFence.digest,
      }, undefined, { checkWriteAlive: () => fenceState });
      expect(removeDuringPii).toMatchObject({ ok: false, code: "not_found" });
      expect(markConsumedSpy).not.toHaveBeenCalled();
      expect(sendDirectSpy).not.toHaveBeenCalled();

      // 6c. Round 12 R2 P2-1: im:config_sync(enabled: false) mid-enforceEmailPii -> trigger_paused, 0 consume/send.
      fenceState = "ok";
      vi.spyOn(piiStore, "filterBatchWithResult").mockImplementationOnce(async (...args) => {
        const res = await origFilterBatch(...args);
        await manager.handleCommand({
          type: "im:config_sync",
          botId: "bot_real",
          triggerId: "bwh_gm_real",
          provider: "gmail",
          action: "upsert",
          enabled: false,
        });
        return res;
      });
      const disabledDuringPii = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send",
        requestId: "req-fence-pii-dis",
        botId: "bot_real",
        approvalId: pendingFence.approvalId,
        decision: "approve",
        digest: pendingFence.digest,
      }, undefined, { checkWriteAlive: () => fenceState });
      expect(disabledDuringPii).toMatchObject({ ok: false, code: "trigger_paused" });
      expect(markConsumedSpy).not.toHaveBeenCalled();
      expect(sendDirectSpy).not.toHaveBeenCalled();
      await manager.handleCommand({
        type: "im:config_sync",
        botId: "bot_real",
        triggerId: "bwh_gm_real",
        provider: "gmail",
        action: "upsert",
        enabled: true,
      });

      // 6d. connector.stop(false) during enforceEmailPii -> trigger_paused, 0 consume/send.
      fenceState = "ok";
      vi.spyOn(piiStore, "filterBatchWithResult").mockImplementationOnce(async (...args) => {
        const res = await origFilterBatch(...args);
        connector.stop(false);
        return res;
      });
      const connStopDuringPii = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send",
        requestId: "req-fence-pii-conn",
        botId: "bot_real",
        approvalId: pendingFence.approvalId,
        decision: "approve",
        digest: pendingFence.digest,
      }, undefined, { checkWriteAlive: () => fenceState });
      expect(connStopDuringPii).toMatchObject({ ok: false, code: "trigger_paused" });
      expect(markConsumedSpy).not.toHaveBeenCalled();
      expect(sendDirectSpy).not.toHaveBeenCalled();

      // 6e. R2 P2-1: executeEmailSend on a stopped connector aborts with 409 trigger_paused and 0 saveApproval!
      const saveApprovalSpy = vi.spyOn(connector.store, "saveApproval");
      const stoppedSend = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["recipient@example.test"], subject: "Stopped send", text: "Clean stopped body",
      });
      expect(stoppedSend.status).toBe(409);
      expect(await stoppedSend.json()).toMatchObject({ code: "trigger_paused" });
      expect(saveApprovalSpy).not.toHaveBeenCalled();
    } finally {
      manager.stopAll();
      await proxy.close();
      await piiStore.close();
      fs.rmSync(realDir, { recursive: true, force: true });
    }
  });

  it(
    "Round 14 P1-1: mid-SMTP/IMAP fence returns 403 bot_inactive with 0 DATA/APPEND and 0 delivery reports",
    async () => {
      const r14Dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-mail-r14-"));
      const piiStore = new PiiStore(path.join(r14Dir, "pii"));
      const imapsState = {
        uidValidity: 4401,
        messages: new Map<number, MockImapMessage>(),
        appendedDrafts: [] as Array<{ mailbox: string; raw: string }>,
      };
      const smtpsState = { commands: [] as string[], rawWireData: [] as string[] };
      const imaps = await startMockImapsServer(certPair, imapsState);
      const smtps = await startMockSmtpsServer(certPair, smtpsState);
      const reports: DaemonImDeliveryReport[] = [];
      const manager = new ImConnectorManager({
        stateRootDir: path.join(r14Dir, "im"),
        onStatus: () => {},
        onDeliverImEvent: async () => {},
        onReportDelivery: async (rep) => { reports.push(rep); },
        gmailImapTestTransport: { connect: createMockTlsConnect(certPair, imaps.port) },
        gmailSmtpTestTransport: { connect: createMockTlsConnect(certPair, smtps.port) },
        disableEmailBackgroundLoop: true,
      });
      manager.syncTriggers([{
        triggerId: "bwh_gm_r14",
        botId: "bot_r14",
        provider: "gmail",
        name: "Gmail R14",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["alice@example.test"],
        instruction: "",
        accountEmail: "owner@example.test",
        outboundPolicy: "auto_send",
        readScope: "allowed_senders",
      }]);
      const connector = manager.resolveGmailConnector("bot_r14")!;
      connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      const refEntry = connector.store.createReplyRef("gmail", {
        uid: 1,
        uidValidity: 4401,
        folder: "INBOX",
        messageIdHeader: "<m1@example.test>",
        references: [],
        threadId: "t1",
        fromAddress: "alice@example.test",
        toAddresses: ["owner@example.test"],
        ccAddresses: [],
        subject: "Hello",
      });

      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(r14Dir, "vouchers"),
      });
      const reg = broker.mint("bot_r14", "l_r14", ["read", "send"], "rk_r14");
      let fenceStatus: "ok" | "stopped" | "removed" = "ok";
      const outboundObserved: string[] = [];
      let cardHook: (() => Promise<{ approvalRef?: string }>) | null = null;
      const proxy = await startCredentialProxy(broker, {
        onOutboundMessageSent: (botId) => { outboundObserved.push(botId); },
        sendOwnerApprovalCard: async () => (cardHook ? cardHook() : { approvalRef: "/.dm/gus#1813#900" }),
        localServices: {
          imConnectorManager: manager,
          pii: piiStore,
          botWriteFence: {
            capture: (botId: string) => ({ botId, lifecycleEpoch: 1 }),
            check: () => fenceStatus,
          },
        } as never,
      });
      const call = (pathname: string, body: unknown) =>
        fetch(`${proxy.url}${pathname}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });

      try {
        // 1. POST /.local/mail/send (auto_send) fenced mid-SMTP -> 403 bot_inactive, 0 DATA, 0 reports.
        const origSmtpAuth = GmailSmtpClient.prototype.connectAndAuth;
        vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
          async function (this: GmailSmtpClient, email: string, pass: string) {
            await origSmtpAuth.call(this, email, pass);
            fenceStatus = "stopped";
          },
        );
        const sendRes = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["alice@example.test"], subject: "Auto", text: "Hello",
        });
        expect(sendRes.status).toBe(403);
        expect(await sendRes.json()).toMatchObject({ code: "bot_inactive" });
        expect(smtpsState.rawWireData).toHaveLength(0);
        expect(reports).toHaveLength(0);

        // 2. POST /api/community/messages/external-send (ext_gm_*) fenced mid-SMTP -> 403, 0 DATA, 0 reports.
        fenceStatus = "ok";
        vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
          async function (this: GmailSmtpClient, email: string, pass: string) {
            await origSmtpAuth.call(this, email, pass);
            fenceStatus = "stopped";
          },
        );
        const extRes = await call("/api/community/messages/external-send", {
          externalRef: refEntry.ref, text: "Reply text",
        });
        expect(extRes.status).toBe(403);
        expect(await extRes.json()).toMatchObject({ code: "bot_inactive" });
        expect(smtpsState.rawWireData).toHaveLength(0);
        expect(reports).toHaveLength(0);

        // 3. POST /.local/mail/drafts fenced mid-IMAP -> 403 bot_inactive, 0 APPEND.
        fenceStatus = "ok";
        const origImapLogin = GmailImapClient.prototype.login;
        vi.spyOn(GmailImapClient.prototype, "login").mockImplementationOnce(
          async function (this: GmailImapClient, email: string, pass: string) {
            await origImapLogin.call(this, email, pass);
            fenceStatus = "stopped";
          },
        );
        const draftRes = await call(LOCAL_MAIL_PROXY_ROUTES.drafts, {
          to: ["alice@example.test"], subject: "Draft", text: "Body",
        });
        expect(draftRes.status).toBe(403);
        expect(await draftRes.json()).toMatchObject({ code: "bot_inactive" });
        expect(imapsState.appendedDrafts).toHaveLength(0);

        // 4. executeEmailApproveSendCommand fenced mid-SMTP -> trigger_paused, 0 DATA, 0 reports.
        fenceStatus = "ok";
        const approvalId = "emap_r14_mid";
        const payload = {
          accountId: "owner@example.test",
          triggerId: "bwh_gm_r14",
          replyRef: null,
          to: ["alice@example.test"],
          cc: [],
          bcc: [],
          subject: "Approved",
          body: "Send me",
          attachments: [],
          nonce: "n_r14_1",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
        const digest = await computeEmailApprovalPayloadDigest(payload);
        connector.store.saveApproval({ approvalId, payload, digest, attachments: [] });
        vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
          async function (this: GmailSmtpClient, email: string, pass: string) {
            await origSmtpAuth.call(this, email, pass);
            fenceStatus = "stopped";
          },
        );
        const approveRes = await executeEmailApproveSendCommand(
          manager,
          piiStore,
          {
            type: "email:approve_send",
            requestId: "req_r14_ap",
            botId: "bot_r14",
            approvalId,
            decision: "approve",
            digest,
          },
          undefined,
          { checkWriteAlive: () => fenceStatus },
        );
        expect(approveRes).toMatchObject({ ok: false, code: "trigger_paused" });
        expect(smtpsState.rawWireData).toHaveLength(0);
        expect(reports).toHaveLength(0);

        // 4b. Mid-SMTP pause (im:config_sync enabled=false) on /send and /drafts returns 409 trigger_paused,
        //     and non-fenced transport throw on external-send returns 502 cleanly.
        fenceStatus = "ok";
        vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
          async function (this: GmailSmtpClient, email: string, pass: string) {
            await origSmtpAuth.call(this, email, pass);
            await manager.handleCommand({
              type: "im:config_sync", action: "upsert", botId: "bot_r14",
              triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
            });
          },
        );
        const pausedSend = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["alice@example.test"], subject: "Paused mid-SMTP", text: "Hello",
        });
        expect(pausedSend.status).toBe(409);
        expect(await pausedSend.json()).toMatchObject({ code: "trigger_paused" });
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        vi.spyOn(GmailImapClient.prototype, "login").mockImplementationOnce(
          async function (this: GmailImapClient, email: string, pass: string) {
            await origImapLogin.call(this, email, pass);
            await manager.handleCommand({
              type: "im:config_sync", action: "upsert", botId: "bot_r14",
              triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
            });
          },
        );
        const pausedDraft = await call(LOCAL_MAIL_PROXY_ROUTES.drafts, {
          to: ["alice@example.test"], subject: "Paused mid-IMAP", text: "Draft",
        });
        expect(pausedDraft.status).toBe(409);
        expect(await pausedDraft.json()).toMatchObject({ code: "trigger_paused" });
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        vi.spyOn(connector, "sendDirect").mockRejectedValueOnce(new Error("SMTP 550 mailbox unavailable"));
        const errExt = await call("/api/community/messages/external-send", {
          externalRef: refEntry.ref, text: "Transport error reply",
        });
        expect(errExt.status).toBe(502);
        expect(await errExt.json()).toEqual({ error: "Local email send failed" });

        // 4c. Round 14 R2 P1-1: trigger paused after createDraft resolves -> 409 trigger_paused.
        const origCreateDraft = connector.createDraft.bind(connector);
        vi.spyOn(connector, "createDraft").mockImplementationOnce(async (...args) => {
          const out = await origCreateDraft(...args);
          await manager.handleCommand({
            type: "im:config_sync", action: "upsert", botId: "bot_r14",
            triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
          });
          return out;
        });
        const postDraftPaused = await call(LOCAL_MAIL_PROXY_ROUTES.drafts, {
          to: ["alice@example.test"], subject: "Post draft pause", text: "Draft body",
        });
        expect(postDraftPaused.status).toBe(409);
        expect(await postDraftPaused.json()).toMatchObject({ code: "trigger_paused" });
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        // 4d. Mid-SMTP pause during executeEmailApproveSendCommand -> trigger_paused (0 reports),
        //     and non-fenced createDraft transport throw -> 502 mail_operation_failed.
        const approvalId2 = "emap_r14_pause";
        const payload2 = { ...payload, nonce: "n_r14_2" };
        const digest2 = await computeEmailApprovalPayloadDigest(payload2);
        connector.store.saveApproval({ approvalId: approvalId2, payload: payload2, digest: digest2, attachments: [] });
        vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
          async function (this: GmailSmtpClient, email: string, pass: string) {
            await origSmtpAuth.call(this, email, pass);
            await manager.handleCommand({
              type: "im:config_sync", action: "upsert", botId: "bot_r14",
              triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
            });
          },
        );
        const approvePaused = await executeEmailApproveSendCommand(
          manager,
          piiStore,
          {
            type: "email:approve_send",
            requestId: "req_r14_ap_pause",
            botId: "bot_r14",
            approvalId: approvalId2,
            decision: "approve",
            digest: digest2,
          },
          undefined,
          { checkWriteAlive: () => "ok" },
        );
        expect(approvePaused).toMatchObject({ ok: false, code: "trigger_paused" });
        expect(reports).toHaveLength(0);
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        vi.spyOn(connector, "createDraft").mockRejectedValueOnce(new Error("IMAP APPEND failed"));
        const errDraft = await call(LOCAL_MAIL_PROXY_ROUTES.drafts, {
          to: ["alice@example.test"], subject: "Draft err", text: "Body",
        });
        expect(errDraft.status).toBe(502);
        expect(await errDraft.json()).toMatchObject({ code: "mail_operation_failed" });

        // 4e. Round 14 R2 P1-2: approval card outbound fence gaps.
        //     (i) Trigger paused before saveApproval (after prepareEmailOutbound / during digest) ->
        //         409 trigger_paused, 0 saveApproval.
        fenceStatus = "ok";
        outboundObserved.length = 0;
        const saveSpy = vi.spyOn(connector.store, "saveApproval");
        const origSubtleDigest = crypto.subtle.digest.bind(crypto.subtle);
        vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (...args) => {
          const out = await origSubtleDigest(...args);
          await manager.handleCommand({
            type: "im:config_sync", action: "upsert", botId: "bot_r14",
            triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
          });
          return out;
        });
        const pausedBeforeSave = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["external-user@example.test"], subject: "Need approval", text: "Hello external",
        });
        expect(pausedBeforeSave.status).toBe(409);
        expect(await pausedBeforeSave.json()).toMatchObject({ code: "trigger_paused" });
        expect(saveSpy).not.toHaveBeenCalled();
        expect(outboundObserved).toHaveLength(0);
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        //     (ii) Bot stopped while approval card delivery resolves -> 403 bot_inactive, NOT 200,
        //          and observeOutboundSendResponse does NOT fire.
        cardHook = async () => {
          fenceStatus = "stopped";
          return { approvalRef: "/.dm/gus#1813#901" };
        };
        const stopInCard = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["external-user@example.test"], subject: "Card stop", text: "Hello external",
        });
        expect(stopInCard.status).toBe(403);
        expect(await stopInCard.json()).toMatchObject({ code: "bot_inactive" });
        expect(outboundObserved).toHaveLength(0);

        //     (iii) Trigger paused while approval card delivery resolves -> 409 trigger_paused, NOT 200.
        fenceStatus = "ok";
        cardHook = async () => {
          await manager.handleCommand({
            type: "im:config_sync", action: "upsert", botId: "bot_r14",
            triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
          });
          return { approvalRef: "/.dm/gus#1813#902" };
        };
        const pauseInCard = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["external-user@example.test"], subject: "Card pause", text: "Hello external",
        });
        expect(pauseInCard.status).toBe(409);
        expect(await pauseInCard.json()).toMatchObject({ code: "trigger_paused" });
        expect(outboundObserved).toHaveLength(0);
        await manager.handleCommand({
          type: "im:config_sync", action: "upsert", botId: "bot_r14",
          triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
        });

        //     (iv) Bot stopped while approval card delivery throws -> 403 bot_inactive (NOT 502), approval deleted.
        const deleteSpy = vi.spyOn(connector.store, "deleteApproval");
        cardHook = async () => {
          fenceStatus = "stopped";
          throw new Error("card network error");
        };
        const throwWhileStopped = await call(LOCAL_MAIL_PROXY_ROUTES.send, {
          to: ["external-user@example.test"], subject: "Card throw stop", text: "Hello external",
        });
        expect(throwWhileStopped.status).toBe(403);
        expect(await throwWhileStopped.json()).toMatchObject({ code: "bot_inactive" });
        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(outboundObserved).toHaveLength(0);

        //     (v) Trigger paused while postOwnerApprovalCard (default fetch path) fails -> 409 (NOT 502).
        fenceStatus = "ok";
        const proxyNoHook = await startCredentialProxy(broker, {
          onOutboundMessageSent: (botId) => { outboundObserved.push(botId); },
          localServices: {
            imConnectorManager: manager,
            pii: piiStore,
            botWriteFence: {
              capture: (botId: string) => ({ botId, lifecycleEpoch: 1 }),
              check: () => fenceStatus,
            },
          } as never,
        });
        try {
          const origFetch = globalThis.fetch;
          vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
            const url = String(args[0]);
            if (url.includes("/api/community/bots/email-approvals")) {
              await manager.handleCommand({
                type: "im:config_sync", action: "upsert", botId: "bot_r14",
                triggerId: "bwh_gm_r14", provider: "gmail", enabled: false,
              });
              return new Response("down", { status: 502 });
            }
            return origFetch(...args);
          });
          const postCardFailPaused = await origFetch(`${proxyNoHook.url}${LOCAL_MAIL_PROXY_ROUTES.send}`, {
            method: "POST",
            headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
            body: JSON.stringify({
              to: ["external-user@example.test"], subject: "Card HTTP 502 pause", text: "Hello external",
            }),
          });
          expect(postCardFailPaused.status).toBe(409);
          expect(await postCardFailPaused.json()).toMatchObject({ code: "trigger_paused" });
          expect(outboundObserved).toHaveLength(0);
        } finally {
          await proxyNoHook.close();
          await manager.handleCommand({
            type: "im:config_sync", action: "upsert", botId: "bot_r14",
            triggerId: "bwh_gm_r14", provider: "gmail", enabled: true,
          });
        }
        cardHook = null;

        // 5. ImConnectorManager.reportEmailOutboundDelivery is a no-op after manager.stopAll().
        manager.stopAll();
        manager.reportEmailOutboundDelivery({
          botId: "bot_r14", triggerId: "bwh_gm_r14", ok: true, summary: "Should not emit",
        });
        expect(reports).toHaveLength(0);
      } finally {
        vi.restoreAllMocks();
        manager.stopAll();
        await proxy.close();
        await piiStore.close();
        await imaps.close();
        await smtps.close();
        fs.rmSync(r14Dir, { recursive: true, force: true });
      }
    },
  );

  it("blocks approve_send under read_only/draft_only and emits OAuth/HTTPS errors without 993/465", async () => {
    const oauthDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-mail-r3-"));
    const piiStore = new PiiStore(path.join(oauthDir, "pii"));
    const telemetry: Array<{ name?: string; surface?: string; target?: string; errorCode?: string }> = [];
    const mockGmailServer = http.createServer((req, res) => {
      if (req.url?.includes("/drafts")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "backend unavailable" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ emailAddress: "oauth@example.test", historyId: "100" }));
    });
    await new Promise<void>((r) => mockGmailServer.listen(0, "127.0.0.1", () => r()));
    const gmAddr = mockGmailServer.address();
    const gmBaseUrl = `http://127.0.0.1:${typeof gmAddr === "object" && gmAddr ? gmAddr.port : 0}/gmail/v1/users/me`;

    const connectFrames: Array<{ ok: boolean; code?: string; authType?: string }> = [];
    const manager = new ImConnectorManager({
      stateRootDir: path.join(oauthDir, "im"),
      onStatus: () => undefined,
      onEmailConnectResult: (f) => { connectFrames.push(f); },
      onDeliverImEvent: async () => undefined,
      onReportDelivery: async () => undefined,
      gmailApiBaseUrl: gmBaseUrl,
      refreshGmailOAuth: async () => ({ ok: true, accessToken: "ya29.test", expiresAtMs: Date.now() + 300_000 }),
      disableEmailBackgroundLoop: true,
      onOpTelemetry: (ev) => { telemetry.push(ev); },
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl, voucherDir: path.join(oauthDir, "vouchers") });
    const reg = broker.mint("bot_oauth", "launch_oauth", ["read", "send"], "runner_oauth");
    const proxy = await startCredentialProxy(broker, {
      localServices: { imConnectorManager: manager, pii: piiStore },
      onOpTelemetry: (ev) => { telemetry.push(ev); },
      sendOwnerApprovalCard: async () => ({ approvalRef: "/.dm/gus#1813#777" }),
    });
    const call = (method: string, route: string, body?: unknown) =>
      fetch(`${proxy.url}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${reg.voucher}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    try {
      manager.syncTriggers([{
        triggerId: "bwh_gm_oauth",
        botId: "bot_oauth",
        provider: "gmail",
        name: "OAuth Gmail",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["alice@example.test"],
        instruction: "",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        replyMode: "ask_first",
        readScope: "allowed_senders",
      }]);

      // Failed OAuth connect emits authType="oauth" on failed EmailConnectResultFrame (P1-2)
      await manager.handleCommand({
        type: "email:connect",
        requestId: "req_oauth_mismatch",
        botId: "bot_oauth",
        triggerId: "bwh_gm_oauth",
        provider: "gmail",
        authType: "oauth",
        accountEmail: "wrong@example.test",
        oauth: { refreshToken: "1//refresh-test", accessToken: "ya29.test", expiresAtMs: Date.now() + 60_000 },
      });
      expect(connectFrames.at(-1)).toMatchObject({ ok: false, code: "invalid_credentials", authType: "oauth" });

      // Valid OAuth connect
      await manager.handleCommand({
        type: "email:connect",
        requestId: "req_oauth_ok",
        botId: "bot_oauth",
        triggerId: "bwh_gm_oauth",
        provider: "gmail",
        authType: "oauth",
        accountEmail: "oauth@example.test",
        oauth: { refreshToken: "1//refresh-test", accessToken: "ya29.test", expiresAtMs: Date.now() + 60_000 },
      });
      expect(connectFrames.at(-1)).toMatchObject({ ok: true, authType: "oauth" });

      const connector = manager.resolveGmailConnector("bot_oauth")!;
      const refEntry = connector.store.createReplyRef("gmail", {
        uid: 0, uidValidity: 0, gmailMessageId: "gm_msg_1", folder: "INBOX", threadId: "thr_1",
        fromAddress: "alice@example.test", toAddresses: ["oauth@example.test"], ccAddresses: [], subject: "Hello",
        references: [],
      });

      // P1-3: Create pending approval while replyMode="ask_first", then tighten to read_only & draft_only
      const pendingRes = await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["alice@example.test"], subject: "Needs approval", text: "Hello there",
      });
      expect(pendingRes.status).toBe(200);
      const pending = (await pendingRes.json()) as { approvalId: string; digest: string };
      const sendSpy = vi.spyOn(connector, "sendDirect");

      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_oauth", triggerId: "bwh_gm_oauth", provider: "gmail",
        action: "upsert", replyMode: "read_only",
      });
      const readOnlyApprove = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send", requestId: "ap_ro", botId: "bot_oauth",
        approvalId: pending.approvalId, decision: "approve", digest: pending.digest,
      });
      expect(readOnlyApprove).toMatchObject({ ok: false, code: "send_failed" });
      expect(!readOnlyApprove.ok && readOnlyApprove.error).toContain("read-only");
      expect(sendSpy).not.toHaveBeenCalled();

      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_oauth", triggerId: "bwh_gm_oauth", provider: "gmail",
        action: "upsert", replyMode: "draft_only",
      });
      const draftOnlyApprove = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send", requestId: "ap_do", botId: "bot_oauth",
        approvalId: pending.approvalId, decision: "approve", digest: pending.digest,
      });
      expect(draftOnlyApprove).toMatchObject({ ok: false, code: "send_failed" });
      expect(!draftOnlyApprove.ok && draftOnlyApprove.error).toContain("drafts only");
      expect(sendSpy).not.toHaveBeenCalled();

      // Rejecting the pending card still works while draft_only
      expect(await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send", requestId: "ap_rej", botId: "bot_oauth",
        approvalId: pending.approvalId, decision: "reject", digest: pending.digest,
      })).toMatchObject({ ok: true, status: "rejected" });

      // P1-2 (all 3 sites in proxy-local-mail.ts): OAuth transport errors emit HTTPS copy without 993/465
      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_oauth", triggerId: "bwh_gm_oauth", provider: "gmail",
        action: "upsert", replyMode: "ask_first", outboundPolicy: "approval_required",
      });
      const pendingErr = (await (await call("POST", LOCAL_MAIL_PROXY_ROUTES.send, {
        to: ["alice@example.test"], subject: "Timeout test", text: "Hello",
      })).json()) as { approvalId: string; digest: string };

      sendSpy.mockRejectedValueOnce(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
      const approveTimeout = await executeEmailApproveSendCommand(manager, piiStore, {
        type: "email:approve_send", requestId: "ap_to", botId: "bot_oauth",
        approvalId: pendingErr.approvalId, decision: "approve", digest: pendingErr.digest,
      });
      expect(approveTimeout).toMatchObject({ ok: false, code: "send_failed" });
      expect(!approveTimeout.ok && approveTimeout.error).toContain("HTTPS");
      expect(!approveTimeout.ok && approveTimeout.error).not.toContain("993/465");

      // Site 2: GET /messages OAuth failure emits HTTPS error without 993/465 + http_5xx telemetry
      telemetry.length = 0;
      const listSpy = vi.spyOn(connector, "listMessages").mockRejectedValueOnce(
        Object.assign(new Error("socket hang up"), { code: "ECONNREFUSED", status: 503 }),
      );
      const listErrRes = await call("GET", LOCAL_MAIL_PROXY_ROUTES.messages);
      expect(listErrRes.status).toBe(502);
      const listErrBody = (await listErrRes.json()) as { error: string };
      expect(listErrBody.error).toContain("HTTPS");
      expect(listErrBody.error).not.toContain("993/465");
      expect(telemetry).toContainEqual(expect.objectContaining({
        name: "daemon.im", surface: "gmail", target: "poll", errorCode: "http_5xx",
      }));
      listSpy.mockRestore();

      // Site 3: POST /external-send OAuth failure emits HTTPS error without 993/465
      await manager.handleCommand({
        type: "im:config_sync", botId: "bot_oauth", triggerId: "bwh_gm_oauth", provider: "gmail",
        action: "upsert", replyMode: "ask_first", outboundPolicy: "auto_send",
      });
      sendSpy.mockRejectedValueOnce(Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }));
      const extErrRes = await call("POST", "/api/community/messages/external-send", {
        externalRef: refEntry.ref, text: "OAuth external timeout",
      });
      expect(extErrRes.status).toBe(502);
      const extErrBody = (await extErrRes.json()) as { error: string };
      expect(extErrBody.error).toContain("HTTPS");
      expect(extErrBody.error).not.toContain("993/465");
      sendSpy.mockRestore();

      // OAuth POST /drafts failure emits daemon.im send telemetry ONCE (from writeOAuthRaw "http")
      telemetry.length = 0;
      const draftFailRes = await call("POST", LOCAL_MAIL_PROXY_ROUTES.drafts, {
        to: ["alice@example.test"], subject: "Draft fail", text: "Hello",
      });
      expect(draftFailRes.status).toBe(502);
      const sendTelemetry = telemetry.filter((e) => e.name === "daemon.im" && e.target === "send");
      expect(sendTelemetry).toHaveLength(1);
      expect(sendTelemetry[0]).toMatchObject({ errorCode: "http_5xx" });

      // GET /messages hitting GmailTokenExpiredError emits daemon.im poll auth_failed ONCE (no double-count)
      telemetry.length = 0;
      const listExpSpy = vi.spyOn(connector, "listMessages").mockImplementationOnce(async () => {
        const expErr = new GmailTokenExpiredError();
        // Simulate runRestRead -> handleTokenExpired already recording daemon.im before rethrowing.
        telemetry.push({
          name: "daemon.im", surface: "gmail", target: "poll", errorCode: "auth_failed",
        });
        throw expErr;
      });
      const listExpRes = await call("GET", LOCAL_MAIL_PROXY_ROUTES.messages);
      expect(listExpRes.status).toBe(502);
      const pollAuthEvents = telemetry.filter(
        (e) => e.name === "daemon.im" && e.target === "poll" && e.errorCode === "auth_failed",
      );
      expect(pollAuthEvents).toHaveLength(1);
      listExpSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
      manager.stopAll();
      await proxy.close();
      await piiStore.close();
      await new Promise<void>((r) => mockGmailServer.close(() => r()));
      fs.rmSync(oauthDir, { recursive: true, force: true });
    }
  });
});
