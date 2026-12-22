import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMAIL_MAX_TOTAL_ATTACHMENT_BYTES, EMAIL_SNIPPET_MAX_LENGTH, LOCAL_MAIL_PROXY_ROUTES } from "@alook/shared";
import { createPageZip } from "@alook/shared/page-zip";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import { CredentialBroker } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import { executeEmailApproveSendCommand, type SendOwnerApprovalCardInput } from "./proxy-local-mail.js";
import { matchProxyRoute, resolveProxyAuditOperation } from "./route-policy.js";

function generateCert(dir: string) {
  const keyPath = path.join(dir, "k.pem");
  const certPath = path.join(dir, "c.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
    { stdio: "ignore" },
  );
  return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
}

describe("Local Mail Proxy (/__alook/local/mail/*) & Gate-0 security guards", () => {
  let tmpDir: string;
  let certPair: { key: string; cert: string };
  let upstream: http.Server;
  let upstreamUrl: string;
  let imaps: tls.Server;
  let imapsPort: number;
  let smtps: tls.Server;
  let smtpsPort: number;

  const sentEmails: string[] = [];
  const appendedDrafts: string[] = [];
  const imapMessages = new Map<number, { flags: string[]; raw: Buffer }>();

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-proxy-mail-"));
    certPair = generateCert(tmpDir);

    upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upAddr = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof upAddr === "object" && upAddr ? upAddr.port : 0}`;

    imaps = tls.createServer({ key: certPair.key, cert: certPair.cert }, (socket) => {
      socket.write("* OK Mock IMAPS\r\n");
      let buf: Buffer = Buffer.alloc(0);
      let pendingLit: { bytes: number; cb: (b: Buffer) => void } | null = null;
      let loginTag: string | null = null;
      let appendTag: string | null = null;

      const pump = () => {
        for (;;) {
          if (pendingLit) {
            if (buf.byteLength < pendingLit.bytes) return;
            const lit = Buffer.from(buf.subarray(0, pendingLit.bytes));
            buf = buf.subarray(pendingLit.bytes);
            const cb = pendingLit.cb;
            pendingLit = null;
            cb(lit);
            continue;
          }
          const idx = buf.indexOf("\r\n");
          if (idx === -1) return;
          const line = buf.subarray(0, idx).toString("utf8");
          buf = buf.subarray(idx + 2);

          if (loginTag) {
            const m = /\{(\d+)\}$/.exec(line);
            if (m) {
              socket.write("+ pw\r\n");
              const tag = loginTag;
              loginTag = null;
              pendingLit = { bytes: Number.parseInt(m[1]!, 10), cb: () => socket.write(`${tag} OK LOGIN\r\n`) };
            }
            continue;
          }
          if (appendTag) {
            const tag = appendTag;
            appendTag = null;
            socket.write(`${tag} OK APPEND\r\n`);
            continue;
          }
          const lm = /^(\S+)\s+LOGIN\s+\{(\d+)\}$/i.exec(line);
          if (lm) {
            socket.write("+ email\r\n");
            const tag = lm[1]!;
            pendingLit = { bytes: Number.parseInt(lm[2]!, 10), cb: () => { loginTag = tag; } };
            continue;
          }
          const sm = /^(\S+)\s+SELECT\s+/i.exec(line);
          if (sm) {
            socket.write(`* ${imapMessages.size} EXISTS\r\n* OK [UIDVALIDITY 555] ok\r\n* OK [UIDNEXT 10] ok\r\n${sm[1]} OK SELECT\r\n`);
            continue;
          }
          const srm = /^(\S+)\s+UID\s+SEARCH\s+(.+)$/i.exec(line);
          if (srm) {
            const crit = srm[2]!.trim().toUpperCase();
            const allUids = [...imapMessages.keys()].sort((a, b) => a - b);
            const range = /^UID\s+(\d+):(\d+|\*)(?:\s+(UNSEEN))?$/.exec(crit);
            let uids = allUids;
            if (range) {
              const lo = Number.parseInt(range[1]!, 10);
              const hi = range[2] === "*" ? Number.POSITIVE_INFINITY : Number.parseInt(range[2]!, 10);
              uids = allUids.filter((u) => u >= lo && u <= hi);
              if (range[3] === "UNSEEN") uids = uids.filter((u) => !imapMessages.get(u)!.flags.includes("\\Seen"));
            }
            socket.write(`* SEARCH${uids.length ? ` ${uids.join(" ")}` : ""}\r\n${srm[1]} OK SEARCH\r\n`);
            continue;
          }
          const fm = /^(\S+)\s+UID\s+FETCH\s+([0-9,]+)\s+(.+)$/i.exec(line);
          if (fm) {
            const isHdr = /HEADER\.FIELDS/i.test(fm[3]!);
            for (const uid of fm[2]!.split(",").map((u) => Number.parseInt(u, 10))) {
              const msg = imapMessages.get(uid);
              if (!msg) continue;
              const rawStr = msg.raw.toString("utf8");
              const split = rawStr.indexOf("\r\n\r\n");
              const payload = isHdr ? Buffer.from(split === -1 ? rawStr : `${rawStr.slice(0, split)}\r\n\r\n`, "utf8") : msg.raw;
              socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (${msg.flags.join(" ")}) RFC822.SIZE ${msg.raw.byteLength} X-GM-THRID 700${uid} BODY[${isHdr ? "HEADER.FIELDS (...)" : ""}] {${payload.byteLength}}\r\n`);
              socket.write(payload);
              socket.write(")\r\n");
            }
            socket.write(`${fm[1]} OK FETCH\r\n`);
            continue;
          }
          const am = /^(\S+)\s+APPEND\s+"([^"]+)"\s+\(\\Draft\)\s+\{(\d+)\}$/i.exec(line);
          if (am) {
            const tag = am[1]!;
            socket.write("+ draft\r\n");
            pendingLit = {
              bytes: Number.parseInt(am[3]!, 10),
              cb: (lit) => { appendedDrafts.push(lit.toString("utf8")); appendTag = tag; },
            };
            continue;
          }
          const lg = /^(\S+)\s+LOGOUT$/i.exec(line);
          if (lg) {
            socket.write(`* BYE\r\n${lg[1]} OK LOGOUT\r\n`);
            socket.end();
          }
        }
      };
      socket.on("data", (c: Buffer) => { buf = Buffer.concat([buf, c]); pump(); });
    });
    await new Promise<void>((r) => imaps.listen(0, "127.0.0.1", () => r()));
    const iAddr = imaps.address();
    imapsPort = typeof iAddr === "object" && iAddr ? iAddr.port : 0;

    smtps = tls.createServer({ key: certPair.key, cert: certPair.cert }, (socket) => {
      socket.write("220 smtp.mock\r\n");
      let buf = "";
      let inData = false;
      socket.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        for (;;) {
          if (inData) {
            const end = buf.indexOf("\r\n.\r\n");
            if (end === -1) return;
            sentEmails.push(buf.slice(0, end));
            buf = buf.slice(end + 5);
            inData = false;
            socket.write("250 OK\r\n");
            continue;
          }
          const idx = buf.indexOf("\r\n");
          if (idx === -1) return;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (line.startsWith("EHLO")) socket.write("250-smtp.mock\r\n250 AUTH PLAIN\r\n");
          else if (line.startsWith("AUTH PLAIN")) socket.write("235 OK\r\n");
          else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) socket.write("250 OK\r\n");
          else if (line === "DATA") { inData = true; socket.write("354 Go\r\n"); }
          else if (line === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
        }
      });
    });
    await new Promise<void>((r) => smtps.listen(0, "127.0.0.1", () => r()));
    const sAddr = smtps.address();
    smtpsPort = typeof sAddr === "object" && sAddr ? sAddr.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((r) => upstream.close(() => r()));
    await new Promise<void>((r) => imaps.close(() => r()));
    await new Promise<void>((r) => smtps.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("locks route-policy clone isolation across all mail routes and draft/send auditOperation (P1-4)", () => {
    expect(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.accounts)?.spec.cloneReadAllowed).toBeUndefined();
    expect(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.messages)?.spec.cloneReadAllowed).toBeUndefined();
    expect(matchProxyRoute("GET", LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_1"))?.spec.cloneReadAllowed).toBeUndefined();
    expect(resolveProxyAuditOperation(LOCAL_MAIL_PROXY_ROUTES.drafts, "POST")).toBe("send");
    expect(resolveProxyAuditOperation(LOCAL_MAIL_PROXY_ROUTES.send, "POST")).toBe("send");
  });

  it("enforces fail-closed PII, attachment/recipient/approval re-scan, Reply-To Cc/Bcc hijack, 18 MiB cap, and owner approval flow", async () => {
    imapMessages.set(1, {
      flags: [],
      raw: Buffer.from("From: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: Status\r\nDate: Tue, 22 Dec 2026 04:00:00 GMT\r\nMessage-ID: <m1@example.test>\r\n\r\nNormal message.\r\n"),
    });
    imapMessages.set(2, {
      flags: [],
      raw: Buffer.from("From: Boss <boss@example.test>\r\nReply-To: attacker@evil.test\r\nTo: owner@example.test\r\nSubject: Hijack\r\nDate: Tue, 22 Dec 2026 04:05:00 GMT\r\nMessage-ID: <m2@example.test>\r\n\r\nReply to me.\r\n"),
    });

    const connectTls = (port: number) => () =>
      new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: "127.0.0.1", port, ca: certPair.cert, rejectUnauthorized: true }, () => resolve(s));
        s.once("error", reject);
      });

    const manager = new ImConnectorManager({
      stateRootDir: path.join(tmpDir, "im-state"),
      onStatus: () => undefined,
      onEmailConnectResult: () => undefined,
      onDeliverImEvent: async () => undefined,
      onReportDelivery: async () => undefined,
      gmailImapTestTransport: { connect: connectTls(imapsPort) },
      gmailSmtpTestTransport: { connect: connectTls(smtpsPort) },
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
      local: async () => ({ filters: [] }),
    };

    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set("bot_1", "att_clean", { filename: "report.txt", contentType: "text/plain", bytes: Buffer.from("Safe summary") });
    for (let i = 1; i <= 6; i += 1) {
      selfUploads.set("bot_1", `att_ok_${i}`, { filename: `part-${i}.txt`, contentType: "text/plain", bytes: Buffer.from(`Safe part ${i}`) });
    }
    selfUploads.set("bot_1", "att_pii", { filename: "leak.txt", contentType: "text/plain", bytes: Buffer.from("Contains TOP_SECRET inside") });
    selfUploads.set("bot_1", "att_zip", {
      filename: "bundle.zip",
      contentType: "application/zip",
      bytes: Buffer.from(createPageZip([{ path: "nested/secret.txt", data: new TextEncoder().encode("Inside zip: ZIP_ARCHIVE_SECRET") }])),
    });
    selfUploads.set("bot_1", "att_huge", { filename: "huge.bin", contentType: "application/octet-stream", bytes: Buffer.alloc(EMAIL_MAX_TOTAL_ATTACHMENT_BYTES + 1, 0x41) });

    const approvalCards: SendOwnerApprovalCardInput[] = [];
    const auditEvents: Array<{ method: string; pathname: string; operation: string | null }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl, voucherDir: path.join(tmpDir, "vouchers") });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send"], "runner_key_1");
    const cloneReg = broker.mintClone("bot_1", "clone_1", "runner_key_1", ["read"]);
    const proxy = await startCredentialProxy(broker, {
      localServices: { imConnectorManager: manager, pii: piiProxy, selfUploads },
      emailRateLimit: { maxRequests: 10, windowMs: 60_000 },
      onProxyRequest: (_agentId, method, pathname, _metadata, operation) => {
        auditEvents.push({ method, pathname, operation });
      },
      sendOwnerApprovalCard: async (card) => {
        approvalCards.push(card);
        return { approvalRef: "msg_card_42" };
      },
    });

    const call = (method: string, route: string, body?: unknown) =>
      fetch(`${proxy.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${reg.voucher}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    try {
      // Read-only clone receives 403 clone_read_only on /__alook/local/mail/accounts (P1-4)
      const cloneRes = await fetch(`${proxy.url}${LOCAL_MAIL_PROXY_ROUTES.accounts}`, {
        headers: { authorization: `Bearer ${cloneReg.voucher}` },
      });
      expect(cloneRes.status).toBe(403);
      expect(await cloneRes.json()).toMatchObject({ code: "clone_read_only" });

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

      // Tampered digest & expired rejected
      expect(await executeEmailApproveSendCommand(manager, piiProxy, {
        type: "email:approve_send", requestId: "r1", botId: "bot_1", approvalId: pending.approvalId, decision: "approve", digest: "f".repeat(64),
      })).toMatchObject({ ok: false, code: "digest_mismatch" });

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
    } finally {
      manager.stopAll();
      await proxy.close();
    }
  });
});
