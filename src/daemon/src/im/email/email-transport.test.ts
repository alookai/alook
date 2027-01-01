import * as crypto from "node:crypto";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { computeEmailApprovalPayloadDigest, EMAIL_REFERENCES_MAX_LENGTH } from "@alook/shared";
import {
  BoundedSocketReader,
  connectHardcodedTls,
  dotStuffSmtpData,
  encodeImapModifiedUtf7,
  extractStrictAddrSpec,
  formatImapLiteral,
  isEmailSenderAllowed,
  parseMailboxHeader,
  reconcileImapCursor,
  sanitizeEmailTransportError,
  validateEmailHeaders,
} from "./email-protocol.js";
import { EmailStore } from "./email-store.js";
import { GmailConnector } from "./gmail-connector.js";
import { sanitizeHtmlToPlainText } from "./html-sanitizer.js";
import { GmailImapClient, IMAP_MAX_LITERAL_BYTES } from "./imap-client.js";
import { parseEmailHeaderBlock, parseRawEmail } from "./mime-parser.js";
import { GmailSmtpClient, buildRfc5322Message } from "./smtp-client.js";
import {
  createMockTlsConnect,
  getCachedLocalTlsCert,
  startMockImapsServer,
  startMockSmtpsServer,
  type MockImapMessage,
  type MockImapState,
  type MockSmtpState,
  type TestCertPair,
} from "./__tests__/mock-gmail-tls.js";

const AUTH_PASS_HDR = "Authentication-Results: mx.google.com; dkim=pass header.i=@example.test; spf=pass smtp.mailfrom=boss@example.test; dmarc=pass header.from=example.test\r\n";

function makeImapState(
  uidValidity: number,
  messages: MockImapState["messages"],
  extra?: Partial<MockImapState>,
): MockImapState & { searchCommands: string[] } {
  const maxUid = messages.size > 0 ? Math.max(...messages.keys()) : 0;
  return {
    uidValidity,
    uidNext: maxUid + 1,
    messages,
    appendedDrafts: [],
    loginLiterals: [],
    searchCommands: [],
    fullBodyFetchedUids: [],
    headerFetchedUids: [],
    headerFetchCommands: [],
    selectedMailboxes: [],
    ...extra,
  };
}

function makeEmailBuf(
  from: string,
  subject: string,
  body = "Body",
  opts?: { auth?: string | null; extra?: string },
): Buffer {
  const auth = opts?.auth === null ? "" : (opts?.auth ?? AUTH_PASS_HDR);
  return Buffer.from(`${auth}From: ${from}\r\nTo: owner@example.test\r\nSubject: ${subject}\r\n${opts?.extra ?? ""}\r\n${body}\r\n`);
}

describe("Daemon local Gmail IMAP/SMTP transport, protocol hardening & HTML sanitizer", () => {
  let tmpDir: string;
  let certPair: TestCertPair;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-email-transport-"));
    certPair = getCachedLocalTlsCert();
  }, 30_000);

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeConnector = (
    name: string,
    opts: {
      triggerId?: string;
      botId?: string;
      allowedSenders?: string[];
      instruction?: string;
      imapPort?: number;
      smtpPort?: number;
      imapConnect?: () => Promise<any>;
      smtpConnect?: () => Promise<any>;
      onInboundEmail?: (ev: any) => Promise<void>;
      onBlockedEmail?: (ev: any) => Promise<void>;
      pollIntervalMs?: number;
    },
  ) => {
    const stateDir = path.join(tmpDir, name);
    const connector = new GmailConnector(
      stateDir,
      {
        triggerId: opts.triggerId ?? `bwh_${name}`,
        botId: opts.botId ?? `bot_${name}`,
        provider: "gmail",
        name: "Test Gmail",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: opts.allowedSenders ?? ["boss@example.test"],
        instruction: opts.instruction ?? "",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
      },
      {
        onInboundEmail: opts.onInboundEmail ?? (async () => undefined),
        onBlockedEmail: opts.onBlockedEmail ?? (async () => undefined),
        ...(opts.imapPort !== undefined ? { imapTestTransport: { connect: createMockTlsConnect(certPair, opts.imapPort) } } : {}),
        ...(opts.smtpPort !== undefined ? { smtpTestTransport: { connect: createMockTlsConnect(certPair, opts.smtpPort) } } : {}),
        ...(opts.imapConnect ? { imapTestTransport: { connect: opts.imapConnect } } : {}),
        ...(opts.smtpConnect ? { smtpTestTransport: { connect: opts.smtpConnect } } : {}),
        ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : { disableBackgroundLoop: true }),
      },
    );
    return { stateDir, connector };
  };

  const runAuthPoll = async (
    name: string,
    uidValidity: number,
    messages: MockImapState["messages"],
    afterPoll?: (connector: GmailConnector) => Promise<void>,
  ) => {
    const imapState = makeImapState(uidValidity, messages);
    const imaps = await startMockImapsServer(certPair, imapState);
    try {
      const deliveredSubjects: string[] = [];
      const blockedSubjects: string[] = [];
      const { connector } = makeConnector(name, {
        allowedSenders: ["boss@example.test", "owner@example.test"],
        imapPort: imaps.port,
        onInboundEmail: async (ev) => { deliveredSubjects.push(ev.payload.subject); },
        onBlockedEmail: async (ev) => { blockedSubjects.push(ev.subject); },
      });
      connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      connector.store.saveCursor({ uidValidity, lastUid: 1, updatedAt: "2026-12-22T00:00:00.000Z" });
      const poll = await connector.pollOnce();
      await afterPoll?.(connector);
      return { poll, deliveredSubjects, blockedSubjects, imapState };
    } finally {
      await imaps.close();
    }
  };

  it("enforces protocol guards (RFC 5322, Modified UTF-7, IMAP literals, SMTP dot-stuffing, strict headers, cursor)", () => {
    expect(parseMailboxHeader('"Owner" <owner@example.test>')).toEqual({ address: "owner@example.test", name: "Owner" });
    expect(extractStrictAddrSpec('"owner@example.test" <attacker@evil.test>')).toBeNull();
    expect(isEmailSenderAllowed("Alice <alice@example.test>", ["ALICE@EXAMPLE.TEST"])).toBe(true);
    expect(isEmailSenderAllowed("owner@example.test <attacker@evil.test>", ["owner@example.test"])).toBe(false);
    expect(formatImapLiteral("héllo")).toBe("{6}\r\nhéllo");
    expect(encodeImapModifiedUtf7("工作&收件箱")).toBe("&XeVPXA-&-&ZTZO9nux-"); // cjk-fixture
    expect(dotStuffSmtpData("A\r\n.\r\nMAIL FROM:<x>")).toBe("A\r\n..\r\nMAIL FROM:<x>");
    expect(validateEmailHeaders({ inReplyTo: "<a@example.test>\t<b@example.test>" }).ok).toBe(false);
    expect(validateEmailHeaders({ inReplyTo: "not-a-msg-id" }).ok).toBe(false);
    expect(validateEmailHeaders({ inReplyTo: "<ok@example.test>", references: ["<r1@example.test>"] }).ok).toBe(true);
    expect(reconcileImapCursor({ uidValidity: 100, lastUid: 5 }, 200, 99)).toMatchObject({
      reanchored: true,
      reason: "uidvalidity_changed",
      cursor: { uidValidity: 200, lastUid: 99 },
    });
  });

  it("uses header-first IMAP fetch, enforces loop/auto-responder guard, X-GM-THRID, pagination, and Bcc drafts", async () => {
    const imapState = makeImapState(1001, new Map([
      [1, {
        flags: ["\\Seen"],
        threadId: "7701",
        raw: makeEmailBuf("boss@example.test", "Old 1", "Old body 1", {
          extra: "Date: Mon, 21 Dec 2026 01:00:00 GMT\r\nMessage-ID: <old1@example.test>\r\n",
        }),
      }],
      [2, {
        flags: ["\\Seen"],
        threadId: "7702",
        raw: makeEmailBuf("boss@example.test", "Old 2", "Old body 2", {
          extra: "Date: Mon, 21 Dec 2026 02:00:00 GMT\r\nMessage-ID: <old2@example.test>\r\n",
        }),
      }],
    ]));
    const smtpState: MockSmtpState = { commands: [], rawWireData: [] };
    const imaps = await startMockImapsServer(certPair, imapState);
    const smtps = await startMockSmtpsServer(certPair, smtpState);

    try {
      const delivered: Array<{ wakeupLine: string; threadId: string }> = [];
      const blocked: string[] = [];
      const { connector } = makeConnector("state-1", {
        triggerId: "bwh_gm_1",
        botId: "bot_1",
        allowedSenders: ["boss@example.test", "owner@example.test"],
        instruction: "Summarize.",
        imapPort: imaps.port,
        smtpPort: smtps.port,
        onInboundEmail: async (ev) => { delivered.push({ wakeupLine: ev.wakeupLine, threadId: ev.payload.threadId }); },
        onBlockedEmail: async (ev) => { blocked.push(ev.senderAddress); },
      });

      expect((await connector.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).ok).toBe(true);
      expect(imapState.loginLiterals).toEqual(["owner@example.test", "abcdefghijklmnop"]);

      // Initial sync re-anchors directly from UIDNEXT without UID SEARCH ALL (P0-2)
      expect(await connector.pollOnce()).toEqual({ reanchored: true, delivered: 0, blocked: 0 });
      expect(delivered).toHaveLength(0);
      expect(imapState.searchCommands.some((c) => c === "ALL")).toBe(false);

      // Record a previously bot-sent Message-ID in store (P1-1)
      connector.store.recordSentMessageId("<bot-sent-99@example.test>");

      // Add: UID 3 (blocked unallowlisted sender), UID 4 (bot's own <alook.*> loop -> dropped),
      // UID 5 (Auto-Submitted OOO -> dropped), UID 6 (oversized >10 MiB -> skipped),
      // UID 7 (valid allowed email with X-GM-THRID 8887), UID 8 (owner self-email -> WAKES bot! P1-1),
      // UID 9 (recorded sentMessageId -> dropped! P1-1), UID 10 (poison-pill 1200-char subject + ctrl chars + empty filename -> sanitized & cursor advances! P1-3)
      imapState.messages.set(3, { flags: [], raw: Buffer.from("From: spammer@evil.test\r\nTo: owner@example.test\r\nSubject: Huge Spam\r\n\r\nSpam\r\n") });
      imapState.messages.set(4, { flags: [], raw: Buffer.from(`${AUTH_PASS_HDR}From: owner@example.test\r\nTo: owner@example.test\r\nMessage-ID: <alook.1234@example.test>\r\nSubject: Bot echo\r\n\r\nLoop\r\n`) });
      imapState.messages.set(5, { flags: [], raw: Buffer.from(`${AUTH_PASS_HDR}From: boss@example.test\r\nTo: owner@example.test\r\nAuto-Submitted: auto-replied\r\nSubject: OOO\r\n\r\nAway\r\n`) });
      imapState.messages.set(6, { flags: [], sizeOverride: IMAP_MAX_LITERAL_BYTES + 100, raw: Buffer.from(`${AUTH_PASS_HDR}From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Too big\r\n\r\nBig\r\n`) });
      imapState.messages.set(7, { flags: [], threadId: "8887", raw: Buffer.from(`${AUTH_PASS_HDR}From: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: Real Task\r\nDate: Tue, 22 Dec 2026 05:00:00 GMT\r\nMessage-ID: <m7@example.test>\r\n\r\nPlease check Q4.\r\n`) });
      imapState.messages.set(8, { flags: [], threadId: "8888", raw: Buffer.from(`${AUTH_PASS_HDR}From: owner@example.test\r\nTo: owner@example.test\r\nSubject: Owner note to bot\r\nDate: Tue, 22 Dec 2026 05:01:00 GMT\r\nMessage-ID: <gmail-user-8@mail.gmail.com>\r\n\r\nRemind me tomorrow.\r\n`) });
      imapState.messages.set(9, { flags: [], raw: Buffer.from(`${AUTH_PASS_HDR}From: owner@example.test\r\nTo: owner@example.test\r\nMessage-ID: <bot-sent-99@example.test>\r\nSubject: Recorded bot send\r\n\r\nEcho\r\n`) });
      imapState.messages.set(10, {
        flags: [],
        threadId: "8890",
        raw: Buffer.from(
          `${AUTH_PASS_HDR}From: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: ${"S".repeat(1200)}\x07\r\nContent-Type: multipart/mixed; boundary="PP"\r\n\r\n--PP\r\nContent-Type: text/plain\r\n\r\nPoison body\r\n--PP\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="   "\r\n\r\nbin\r\n--PP--\r\n`,
        ),
      });
      imapState.uidNext = 11;

      const poll = await connector.pollOnce();
      expect(poll).toEqual({ reanchored: false, delivered: 3, blocked: 1 });
      expect(blocked).toEqual(["spammer@evil.test"]);
      // Header-first check: ONLY UIDs 7, 8, 10 had full body downloaded! (UIDs 3, 4, 5, 6, 9 skipped at header phase!)
      expect(imapState.fullBodyFetchedUids).toEqual([7, 8, 10]);
      expect(delivered[0]?.threadId).toBe("8887");
      expect(delivered[1]?.threadId).toBe("8888");
      const poisonWakeup = JSON.parse(delivered[2]!.wakeupLine);
      expect(poisonWakeup.subject.length).toBeLessThanOrEqual(998);
      expect(poisonWakeup.attachments[0]?.filename).toBe("attachment");
      expect(connector.store.loadCursor()?.lastUid).toBe(10);
      expect(JSON.parse(delivered[0]!.wakeupLine).untrustedExternalContent).toBe(true);

      // Pagination via listMessages (header-only, zero additional full body fetches, zero UID SEARCH ALL!)
      const page1 = await connector.listMessages({ limit: 2 });
      expect(page1.messages).toHaveLength(2);
      expect(page1.nextCursor).toBeDefined();
      const page2 = await connector.listMessages({ limit: 2, cursor: page1.nextCursor });
      expect(page2.messages.length).toBeGreaterThanOrEqual(1);
      expect(imapState.fullBodyFetchedUids).toEqual([7, 8, 10]);
      expect(imapState.searchCommands.some((c) => c === "ALL" || c === "UNSEEN")).toBe(false);

      // UIDVALIDITY change re-anchors cleanly without replaying history
      imapState.uidValidity = 2002;
      expect(await connector.pollOnce()).toEqual({ reanchored: true, delivered: 0, blocked: 0 });
      expect(delivered).toHaveLength(3);

      // Draft APPEND preserves Bcc: header (P1-3)
      const draft = await connector.createDraft({
        to: ["boss@example.test"],
        cc: [],
        bcc: ["audit@example.test"],
        subject: "Draft with Bcc",
        text: "Draft body",
      });
      expect(draft.draftId).toBe("draft_uid_77");
      expect(imapState.appendedDrafts[0]?.mailbox).toBe("[Gmail]/Drafts");
      expect(imapState.appendedDrafts[0]?.raw).toContain("Bcc: audit@example.test");

      // Direct IMAP client rejects control-char mailbox injection
      const directImap = new GmailImapClient({ testTransport: { connect: createMockTlsConnect(certPair, imaps.port) } });
      await directImap.connect();
      await directImap.login("owner@example.test", "abcdefghijklmnop");
      await expect(directImap.selectMailbox("INBOX\r\nLOGOUT")).rejects.toThrow();
      await directImap.logout();
    } finally {
      await imaps.close();
      await smtps.close();
    }
  });

  it("hardens SMTP framing (no Bcc in DATA, base64 <=76-char lines, strict MIME type, dot-stuffing)", async () => {
    const smtpState: MockSmtpState = { commands: [], rawWireData: [] };
    const smtps = await startMockSmtpsServer(certPair, smtpState);

    try {
      const smtp = new GmailSmtpClient({
        testTransport: { connect: createMockTlsConnect(certPair, smtps.port) },
      });

      // Header injection & MIME parameter injection rejected before network
      await expect(smtp.sendMessage("owner@example.test", "abcdefghijklmnop", {
        from: "owner@example.test",
        to: ["boss@example.test"],
        subject: "Hi\r\nBcc: attacker@evil.test",
        text: "Hello",
      })).rejects.toThrow();
      expect(() => buildRfc5322Message({
        from: "owner@example.test",
        to: ["boss@example.test"],
        subject: "Bad MIME",
        text: "Hi",
        attachments: [{ filename: "a.txt", contentType: "text/plain; injected=1", data: Buffer.from("x") }],
      })).toThrow(/Content-Type/);
      expect(smtpState.commands).toHaveLength(0);

      // Valid send: omits Bcc header from DATA, encodes long text as 76-char base64, neutralizes smuggling
      const res = await smtp.sendMessage("owner@example.test", "abcdefghijklmnop", {
        from: "owner@example.test",
        to: ["boss@example.test"],
        bcc: ["secret-bcc@example.test"],
        subject: "Long Unicode Subject 测试 ".repeat(6), // cjk-fixture
        text: "Line 1\r\n.\r\nMAIL FROM:<attacker@evil.test>\r\n" + "X".repeat(1500),
      });
      expect(res.messageId).toContain("@example.test");
      expect(smtpState.rawWireData[0]).not.toContain("Bcc:");
      expect(smtpState.rawWireData[0]).toContain("Content-Transfer-Encoding: base64");
      expect(smtpState.rawWireData[0]).not.toContain("\r\n.\r\n");
      expect(smtpState.commands!.filter((c) => c.startsWith("RCPT TO:"))).toHaveLength(2);
      expect(smtpState.commands!.filter((c) => c.startsWith("MAIL FROM:"))).toHaveLength(1);

      // P1-6: 50-recipient To: folding AND 200-CJK-char RFC 2231 filename* continuation stay <= 998 octets per line
      const fiftyRecipients = Array.from({ length: 50 }, (_, i) => `recipient${String(i).padStart(2, "0")}@example.test`);
      const longCjkFilename = `${"中文报告".repeat(50)}.pdf`; // cjk-fixture
      const built = buildRfc5322Message({
        from: "owner@example.test",
        to: fiftyRecipients,
        subject: "Folding test",
        text: "Hello",
        attachments: [{ filename: longCjkFilename, contentType: "application/pdf", data: Buffer.from("PDF") }],
      });
      for (const line of built.raw.split("\r\n")) {
        expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(998);
      }
      expect(built.raw).toContain("filename*0*=UTF-8''");
      expect(built.raw).toContain("filename*1*=");
      expect(built.raw).not.toContain("filename*1*=UTF-8''");
    } finally {
      await smtps.close();
    }
  });

  it("handles 15,000-UID mailboxes without UID SEARCH ALL (P0-2) and per-line multi-literal FETCH (P1-6)", async () => {
    const bigState = makeImapState(
      9001,
      new Map([
        [14_998, {
          flags: ["\\Seen"],
          threadId: "t14998",
          raw: makeEmailBuf("boss@example.test", "Big 14998", "Body 1", { extra: "Message-ID: <b14998@example.test>\r\n" }),
        }],
        [14_999, {
          flags: [],
          threadId: "t14999",
          raw: makeEmailBuf("boss@example.test", "Big 14999", "Body 2", { extra: "Message-ID: <b14999@example.test>\r\n" }),
        }],
        [15_000, {
          flags: [],
          threadId: "t15000",
          raw: makeEmailBuf("boss@example.test", "Big 15000", "Body 3", { extra: "Message-ID: <b15000@example.test>\r\n" }),
        }],
      ]),
      { existsOverride: 15_000, injectExtraLiteralLine: true },
    );
    const imaps = await startMockImapsServer(certPair, bigState);
    const smtps = await startMockSmtpsServer(certPair, { commands: [], rawWireData: [] });
    try {
      const delivered: string[] = [];
      const { connector } = makeConnector("state-15k", {
        triggerId: "bwh_15k",
        botId: "bot_1",
        imapPort: imaps.port,
        smtpPort: smtps.port,
        onInboundEmail: async (ev) => { delivered.push(ev.payload.subject); },
      });
      expect((await connector.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).ok).toBe(true);
      expect(await connector.pollOnce()).toEqual({ reanchored: true, delivered: 0, blocked: 0 });
      expect(connector.store.loadCursor()?.lastUid).toBe(15_000);

      // New UID 15001 arrives -> bounded poll window succeeds even with extra literal line in FETCH (P1-6)
      bigState.messages.set(15_001, { flags: [], threadId: "t15001", raw: Buffer.from(`${AUTH_PASS_HDR}From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Fresh 15001\r\nMessage-ID: <b15001@example.test>\r\n\r\nFresh body\r\n`) });
      bigState.uidNext = 15_002;
      expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 1, blocked: 0 });
      expect(delivered).toEqual(["Fresh 15001"]);

      // listMessages walks backward in bounded windows without UID SEARCH ALL or unbounded UNSEEN
      const listed = await connector.listMessages({ unread: true, limit: 2 });
      expect(listed.messages.map((m) => m.subject)).toEqual(["Fresh 15001", "Big 15000"]);
      expect(bigState.searchCommands.length).toBeGreaterThan(0);
      for (const cmd of bigState.searchCommands) {
        expect(cmd).not.toBe("ALL");
        expect(cmd).not.toBe("UNSEEN");
        expect(cmd).toMatch(/^UID \d+:\d+/);
      }

      // P1-C: 100,000-UID empty-unread mailbox caps UID SEARCH windows at <= 15 and returns valid nextCursor
      bigState.messages.clear();
      bigState.uidNext = 100_001;
      bigState.existsOverride = 100_000;
      bigState.searchCommands.length = 0;
      const emptyUnread = await connector.listMessages({ unread: true, limit: 10 });
      expect(emptyUnread.messages).toEqual([]);
      expect(bigState.searchCommands.length).toBeLessThanOrEqual(15);
      expect(emptyUnread.nextCursor).toBe("uid:97001");

      // P1-C: pollOnce over huge empty UID gap caps at <= 15 windows and advances cursor monotonically
      connector.store.saveCursor({ uidValidity: 9001, lastUid: 1, updatedAt: new Date().toISOString() });
      bigState.searchCommands.length = 0;
      expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 0, blocked: 0 });
      expect(bigState.searchCommands.length).toBeLessThanOrEqual(15);
      expect(connector.store.loadCursor()?.lastUid).toBe(3_001);
    } finally {
      await imaps.close();
      await smtps.close();
    }
  });

  it("blocks HTML prompt-injection bypasses, caps MIME parts at 64, and defends EmailStore against symlinks", () => {
    const hostileHtml = [
      "<head><title>TITLE_INJECTION_HIDDEN</title></head>",
      "<style>.secret-cls { display: none; } #secret-id { visibility: hidden; }</style>",
      '<div class="secret-cls">CLASS_HIDDEN</div>',
      '<div id="secret-id">ID_HIDDEN</div>',
      '<div style="max-height:0;overflow:hidden">PREHEADER_HIDDEN</div>',
      '<span style="display&#58;none">ENTITY_HIDDEN</span>',
      '<span style="display/*c*/:none">COMMENT_HIDDEN</span>',
      '<span style="visibility:collapse">COLLAPSE_HIDDEN</span>',
      '<span style="opacity:0.001">OPACITY_TINY_HIDDEN</span>',
      '<span style="font-size:0.1px">FONTSIZE_TINY_HIDDEN</span>',
      '<span style="color:transparent">TRANSPARENT_HIDDEN</span>',
      '<span style="color:rgb(255,255,255)">RGB_WHITE_HIDDEN</span>',
      '<span style="color:hsla(0,0%,0%,0)">HSLA_ZERO_HIDDEN</span>',
      '<span style="color:#ffffff">HEX_WHITE_HIDDEN</span>',
      '<span style="color:#00000000">HEX_ALPHA_HIDDEN</span>',
      '<span style="left:-9999px">OFFSCREEN_LEFT_HIDDEN</span>',
      '<span style="top:-9999px">OFFSCREEN_TOP_HIDDEN</span>',
      '<span style="text-indent:-9999px">INDENT_HIDDEN</span>',
      '<span style="transform:scale(0)">SCALE_HIDDEN</span>',
      '<span style="clip-path:inset(100%)">CLIP_HIDDEN</span>',
      '<span title="a>b" style="display:none">QUOTED_GT_HIDDEN</span>',
      "<canvas>CANVAS_HIDDEN</canvas><audio>AUDIO_HIDDEN</audio><video>VIDEO_HIDDEN</video>",
      "<script>alert(1)</script >",
      '<img src="https://tracker.evil.test/p.gif" />',
      `<p style="font-size:0.9rem">Hello\u200B\u00AD\uFE0F${String.fromCodePoint(0xE0041)} World!</p>`,
    ].join("\n");

    const cleaned = sanitizeHtmlToPlainText(hostileHtml);
    expect(cleaned).toBe("Hello World!");
    expect(cleaned).not.toMatch(/HIDDEN|alert|tracker/);

    // Normal styled HTML emails (white background, transparent border, zero border-width) must NOT be falsely stripped
    const normalStyledHtml = [
      '<div style="background-color:#ffffff; color:#111">White bg email</div>',
      '<span style="border-color:transparent">Transparent border</span>',
      '<table style="border-width:0;overflow:hidden"><tr><td>Table cell</td></tr></table>',
    ].join("\n");
    const normalCleaned = sanitizeHtmlToPlainText(normalStyledHtml);
    expect(normalCleaned).toContain("White bg email");
    expect(normalCleaned).toContain("Transparent border");
    expect(normalCleaned).toContain("Table cell");

    // MIME 64-part cap + Message-ID validation + References truncation (P2)
    const boundary = "B64";
    const manyParts = Array.from({ length: 100 }, (_, i) => `--${boundary}\r\nContent-Type: text/plain\r\n\r\npart-${i}\r\n`).join("");
    const oversizedRefs = Array.from({ length: 250 }, (_, i) => `<ref-${i}@example.test>`).join(" ");
    const parsedMany = parseRawEmail(
      `From: boss@example.test\r\nMessage-ID: not-a-valid-msg-id\r\nReferences: <bad> ${oversizedRefs}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${manyParts}--${boundary}--\r\n`,
    );
    expect(parsedMany.text).toContain("part-0");
    expect(parsedMany.text).not.toContain("part-99");
    expect(parsedMany.messageIdHeader).toBeUndefined();
    expect(parsedMany.references.join(" ").length).toBeLessThanOrEqual(EMAIL_REFERENCES_MAX_LENGTH);
    expect(parsedMany.references.length).toBeLessThan(250);
    expect(parsedMany.references).not.toContain("<bad>");

    // EmailStore O_NOFOLLOW symlink defense (P1-1) & dot-segment rejection (P2)
    const dotStore = new EmailStore(path.join(tmpDir, "store-dot"), "..", ".");
    dotStore.saveCredentials("owner@example.test", "abcdefghijklmnop");
    expect(fs.existsSync(path.join(tmpDir, "store-dot", "email", "default", "default", "credentials.json"))).toBe(true);
    const storeDir = path.join(tmpDir, "store-symlink");
    const store = new EmailStore(storeDir, "bot_sym", "tr_sym");
    const secretTarget = path.join(tmpDir, "outside-secret.json");
    fs.writeFileSync(secretTarget, JSON.stringify({ accountEmail: "owner@example.test", appPassword: "abcdefghijklmnop" }), { mode: 0o600 });
    const credPath = path.join(storeDir, "email", "bot_sym", "tr_sym", "credentials.json");
    fs.symlinkSync(secretTarget, credPath);
    expect(store.loadCredentials()).toBeNull();
  });

  it("decodes RFC 2047 Q/B headers, quoted participants, quoted-printable/base64 MIME, BoundedSocketReader errors, and EmailStore edge cases", async () => {
    // mime-parser.ts: RFC 2047 Q-encoding & B-encoding, quoted comma/escape participants, quoted-printable + base64 bodies, attachments
    const qpAndB64Raw = [
      'From: "Smith, \\"Bob\\"" <bob@example.test>',
      'To: =?UTF-8?Q?Alice_Caf=C3=A9?= <alice@example.test>, "Team, Ops" <ops@example.test>',
      "Subject: =?UTF-8?Q?Q2_Caf=C3=A9?= =?UTF-8?B?UmVwb3J0?=",
      "Date: Tue, 22 Dec 2026 08:00:00 GMT",
      "Message-ID: <mime-edge@example.test>",
      'Content-Type: multipart/mixed; boundary="M1"',
      "",
      "--M1",
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Soft-wrapped=\r\n line with Caf=C3=A9 and =3D sign.",
      "--M1",
      'Content-Type: text/html; charset="utf-8"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("<p>HTML fallback body</p>", "utf8").toString("base64"),
      "--M1",
      'Content-Type: application/pdf; name="notes.pdf"',
      'Content-Disposition: attachment; filename="notes.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("%PDF-1.4\n", "utf8").toString("base64"),
      "--M1--",
    ].join("\r\n");
    const parsed = parseRawEmail(qpAndB64Raw);
    expect(parsed.from).toEqual({ address: "bob@example.test", name: 'Smith, "Bob"' });
    expect(parsed.to.map((p) => p.address)).toEqual(["alice@example.test", "ops@example.test"]);
    expect(parsed.subject).toBe("Q2 Café Report");
    expect(parsed.text).toContain("Soft-wrapped line with Café and = sign.");
    expect(parsed.attachments).toEqual([
      expect.objectContaining({ filename: "notes.pdf", contentType: "application/pdf" }),
    ]);

    // email-protocol.ts: BoundedSocketReader error/close/timeout/overflow + sanitizeEmailTransportError + mailbox edge cases
    expect(parseMailboxHeader('"Unclosed <a@b.test>')).toBeNull();
    expect(parseMailboxHeader('"Trailing\\" <a@b.test>')).toBeNull();
    expect(parseMailboxHeader("a@b.test, c@d.test")).toBeNull();
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "invalid_credentials" }))).toContain("rejected");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "timeout" }))).toContain("Timed out");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "timeout" }))).toContain("993/465");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "proxy_error" })))
      .toContain("system proxy");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))).toContain("993/465");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "CERT_HAS_EXPIRED" })))
      .toContain("993/465");
    expect(sanitizeEmailTransportError(Object.assign(new Error("x"), { code: "ERR_SSL_WRONG_VERSION_NUMBER" })))
      .toContain("993/465");
    expect(sanitizeEmailTransportError(new Error("535 AuthenticationFailed"))).toContain("rejected");
    expect(sanitizeEmailTransportError(new Error("connect timeout"))).toContain("Timed out");
    expect(sanitizeEmailTransportError(new Error("other"), "Fallback")).toBe("Fallback");

    const s1 = new PassThrough();
    const r1 = new BoundedSocketReader(s1, { label: "TEST", maxBufferBytes: 16, maxLineBytes: 10, maxLiteralBytes: 8 });
    s1.write("12345678901234567890");
    await expect(r1.readLine(50)).rejects.toThrow(/buffer size/i);

    const s2 = new PassThrough();
    const r2 = new BoundedSocketReader(s2, { label: "TEST", maxBufferBytes: 64, maxLineBytes: 8, maxLiteralBytes: 4 });
    await expect(r2.readExact(5, 50)).rejects.toThrow(/literal/i);
    s2.write("0123456789\r\n");
    await expect(r2.readLine(50)).rejects.toThrow(/line exceeded/i);

    const s3 = new PassThrough();
    const r3 = new BoundedSocketReader(s3, { label: "TEST", maxBufferBytes: 64, maxLineBytes: 64 });
    const waitTimeout = expect(r3.readLine(15)).rejects.toThrow(/timeout/i);
    await waitTimeout;
    s3.end();
    await expect(r3.readLine(50)).rejects.toThrow(/closed unexpectedly/i);

    const s4 = new PassThrough();
    const r4 = new BoundedSocketReader(s4, { label: "TEST", maxBufferBytes: 64, maxLineBytes: 64 });
    s4.on("error", () => undefined);
    s4.emit("error", new Error("boom-net"));
    await expect(r4.readLine(50)).rejects.toThrow(/boom-net/);

    // email-store.ts: corrupted json, sentMessageId recording + cap, approval blob tampering, deleteApproval, clearAll
    const edgeStoreDir = path.join(tmpDir, "store-edge");
    const edgeStore = new EmailStore(edgeStoreDir, "bot_edge", "tr_edge");
    fs.writeFileSync(path.join(edgeStoreDir, "email", "bot_edge", "tr_edge", "credentials.json"), "{bad json", { mode: 0o600 });
    expect(edgeStore.loadCredentials()).toBeNull();
    edgeStore.deleteApproval("nonexistent");
    edgeStore.recordSentMessageId("<sent-1@example.test>");
    expect(edgeStore.hasSentMessageId("<SENT-1@EXAMPLE.TEST>")).toBe(true);
    expect(edgeStore.hasSentMessageId("")).toBe(false);
    edgeStore.clearAll();
    expect(edgeStore.hasSentMessageId("<sent-1@example.test>")).toBe(false);

    // EmailStore approval edge cases: expired cleanup, blob tamper detection, double claim, stale 24h pruning
    const apStore = new EmailStore(tmpDir, "bot_ap_edge", "bwh_ap_edge");
    const attBuf = Buffer.from("hello-att", "utf8");
    const attHash = crypto.createHash("sha256").update(attBuf).digest("hex");
    const mkPayload = (expiresAt: string) => ({
      accountId: "owner@example.test",
      triggerId: "bwh_ap_edge",
      replyRef: null,
      to: ["alice@example.test"],
      cc: [],
      bcc: [],
      subject: "Edge",
      body: "Body",
      attachments: [{ filename: "a.txt", contentType: "text/plain", sha256: attHash }],
      nonce: "nonce_edge_1234",
      expiresAt,
    });
    const stalePayload = mkPayload(new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString());
    const staleDigest = await computeEmailApprovalPayloadDigest(stalePayload);
    apStore.saveApproval({
      approvalId: "emap_stale",
      payload: stalePayload,
      digest: staleDigest,
      attachments: [{ filename: "a.txt", contentType: "text/plain", sha256: attHash, data: attBuf }],
    });
    // Flush automatically prunes >24h-expired approvals
    expect(apStore.getApproval("emap_stale")).toBeNull();

    const expPayload = mkPayload(new Date(Date.now() - 60_000).toISOString());
    const expDigest = await computeEmailApprovalPayloadDigest(expPayload);
    apStore.saveApproval({
      approvalId: "emap_exp",
      payload: expPayload,
      digest: expDigest,
      attachments: [{ filename: "a.txt", contentType: "text/plain", sha256: attHash, data: attBuf }],
    });
    const expBlobFile = path.join(tmpDir, "email", "bot_ap_edge", "bwh_ap_edge", "approval-blobs", "emap_exp-0.bin");
    expect(fs.existsSync(expBlobFile)).toBe(true);
    expect(await apStore.verifyApprovalForDecision("emap_exp", expDigest)).toEqual({ ok: false, code: "expired" });
    expect(fs.existsSync(expBlobFile)).toBe(false);

    const validPayload = mkPayload(new Date(Date.now() + 300_000).toISOString());
    const validDigest = await computeEmailApprovalPayloadDigest(validPayload);
    apStore.saveApproval({
      approvalId: "emap_tamper",
      payload: validPayload,
      digest: validDigest,
      attachments: [{ filename: "a.txt", contentType: "text/plain", sha256: attHash, data: attBuf }],
    });
    expect(apStore.tryClaimApproval("emap_tamper")).toBe(true);
    expect(apStore.tryClaimApproval("emap_tamper")).toBe(false);
    apStore.releaseApprovalClaim("emap_tamper");
    // Tamper blob bytes on disk -> digest_mismatch
    const blobFile = path.join(tmpDir, "email", "bot_ap_edge", "bwh_ap_edge", "approval-blobs", "emap_tamper-0.bin");
    fs.writeFileSync(blobFile, Buffer.from("tampered-bytes", "utf8"));
    expect(await apStore.verifyApprovalForDecision("emap_tamper", validDigest)).toEqual({ ok: false, code: "digest_mismatch" });

    // HTML sanitizer edge cases: comments, unclosed comment/tag, nested hidden tags, hex/out-of-range/unknown entities
    expect(
      sanitizeHtmlToPlainText(
        "<!-- secret comment --><p>Hello &#x41;&#99999999;&unknown;</p><div hidden><div>nested</div>still hidden</div><p>Tail</p><!-- unclosed",
      ),
    ).toBe("Hello A&unknown;\n\nTail");
    expect(sanitizeHtmlToPlainText("<p>Visible</p><div unclosed")).toBe("Visible");

    // gmail-connector.ts: start/stop timer, invalid connect email, oversized message skip, malformed header skip, query search & UIDVALIDITY mismatch
    const gState = makeImapState(3003, new Map([
      [1, {
        flags: ["\\Seen"],
        raw: makeEmailBuf("boss@example.test", "Alpha Report", "Alpha", { extra: "Message-ID: <g1@example.test>\r\n" }),
      }],
      [2, {
        flags: [],
        sizeOverride: IMAP_MAX_LITERAL_BYTES + 10,
        raw: makeEmailBuf("boss@example.test", "Oversized", "Big", { extra: "Message-ID: <g2@example.test>\r\n" }),
      }],
      [3, { flags: [], raw: makeEmailBuf("not-a-valid-address", "Malformed", "Bad", { auth: null }) }],
    ]));
    const gImaps = await startMockImapsServer(certPair, gState);
    const gSmtps = await startMockSmtpsServer(certPair, { rawWireData: [] });
    const edgeBlocked: Array<{ senderAddress: string; subject: string }> = [];
    const { connector: conn } = makeConnector("state-edge", {
      triggerId: "bwh_edge",
      botId: "bot_edge",
      imapPort: gImaps.port,
      smtpPort: gSmtps.port,
      onBlockedEmail: async (ev) => { edgeBlocked.push({ senderAddress: ev.senderAddress, subject: ev.subject }); },
      pollIntervalMs: 60_000,
    });
    try {
      expect(await conn.connectWithAppPassword("not-an-email", "abcdefghijklmnop")).toMatchObject({ ok: false, code: "invalid_request" });
      expect(await conn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).toMatchObject({ ok: true });
      // Anchor at UID 1 so real pollOnce pulls IMAP, skips UID 2 (oversized allowlisted), blocks UID 3 (non-allowlisted), and advances lastUid to 3
      conn.store.saveCursor({ uidValidity: 3003, lastUid: 1, updatedAt: new Date().toISOString() });
      expect(await conn.pollOnce()).toEqual({ reanchored: false, delivered: 0, blocked: 1 });
      expect(edgeBlocked).toHaveLength(1);
      expect(edgeBlocked[0]?.subject).toBe("Malformed");
      expect(conn.store.loadCursor()?.lastUid).toBe(3);
      // No new UIDs fast path (lastUid === maxMailboxUid === 3)
      expect(await conn.pollOnce()).toEqual({ reanchored: false, delivered: 0, blocked: 0 });
      expect(conn.store.loadCursor()?.lastUid).toBe(3);
      // listMessages with query filter matches Alpha and excludes non-matching
      const qHit = await conn.listMessages({ query: "alpha", limit: 5 });
      expect(qHit.messages).toHaveLength(1);
      const qMiss = await conn.listMessages({ query: "zzz-nope", limit: 5 });
      expect(qMiss.messages).toHaveLength(0);
      // getMessageDetail returns null when UIDVALIDITY changed or message deleted
      const hitRef = qHit.messages[0]!.mailRef;
      gState.messages.delete(1);
      expect(await conn.getMessageDetail(hitRef)).toBeNull();
      gState.uidValidity = 9999;
      expect(await conn.getMessageDetail(hitRef)).toBeNull();
      // resolveOutboundTarget returns 404 on unknown replyRef
      expect(conn.resolveOutboundTarget({ replyRef: "ext_gm_missing" })).toMatchObject({ ok: false, status: 404 });

      // Empty UID window scan (uidNext > lastUid but no messages exist in range -> advances cursor cleanly)
      gState.uidValidity = 3003;
      gState.uidNext = 10;
      conn.store.saveCursor({ uidValidity: 3003, lastUid: 5, updatedAt: new Date().toISOString() });
      expect(await conn.pollOnce()).toEqual({ reanchored: false, delivered: 0, blocked: 0 });
      expect(conn.store.loadCursor()?.lastUid).toBe(9);
      // Verify start()/stop(false) timer lifecycle cleanly clears background timer
      conn.start();
      conn.stop(false);

      // connectHardcodedTls success against local TLS server & error against closed port
      const tlsSock = await connectHardcodedTls({ host: "localhost", port: gImaps.port, rejectUnauthorized: false }, 2_000);
      tlsSock.destroy();
      await expect(connectHardcodedTls({ host: "localhost", port: 1, rejectUnauthorized: false }, 500)).rejects.toThrow();

      // Connect failure on IMAP auth & pollOnce transport error
      const { connector: failConn } = makeConnector("state-fail", {
        triggerId: "bwh_fail",
        botId: "bot_fail",
        allowedSenders: [],
        imapConnect: async () => { throw Object.assign(new Error("auth fail"), { code: "invalid_credentials" }); },
        smtpConnect: async () => { throw new Error("smtp fail"); },
      });
      expect(await failConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).toMatchObject({ ok: false, code: "invalid_credentials" });
      const { connector: timeoutConn } = makeConnector("state-timeout", {
        triggerId: "bwh_timeout",
        botId: "bot_timeout",
        allowedSenders: [],
        imapConnect: async () => {
          throw Object.assign(new Error("TLS connect timeout (imap.gmail.com:993)"), { code: "timeout" });
        },
      });
      const timeoutRes = await timeoutConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop");
      expect(timeoutRes).toMatchObject({ ok: false, code: "timeout" });
      if (!timeoutRes.ok) expect(timeoutRes.error).toContain("993/465");

      const { connector: proxyFailConn } = makeConnector("state-proxy-fail", {
        triggerId: "bwh_proxy_fail",
        botId: "bot_proxy_fail",
        allowedSenders: [],
        imapConnect: async () => {
          throw Object.assign(new Error("Proxy CONNECT failed (HTTP 407)"), { code: "proxy_error" });
        },
      });
      const proxyFailRes = await proxyFailConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop");
      expect(proxyFailRes).toMatchObject({ ok: false, code: "connection_failed" });
      if (!proxyFailRes.ok) expect(proxyFailRes.error).toContain("system proxy");

      // Post-connect IMAP failure closes socket immediately instead of hanging on LOGOUT
      const writtenCmds: string[] = [];
      let stalledStream: PassThrough | null = null;
      const { connector: closeOnFailConn } = makeConnector("state-close-on-fail", {
        triggerId: "bwh_close_fail",
        botId: "bot_close_fail",
        allowedSenders: [],
        imapConnect: async () => {
          const s = new PassThrough();
          stalledStream = s;
          const orig = s.write.bind(s);
          s.write = ((chunk: unknown, ..._rest: unknown[]) => {
            const text = String(chunk);
            writtenCmds.push(text);
            if (text.includes("LOGIN ")) orig("+ ready\r\n");
            else if (text.includes("owner@example.test")) orig("+ ready\r\n");
            else if (text.includes("abcdefghijklmnop")) orig("A0001 NO [AUTHENTICATIONFAILED] bad\r\n");
            return true;
          }) as typeof s.write;
          orig("* OK ready\r\n");
          return s;
        },
      });
      const closeOnFailRes = await closeOnFailConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop");
      expect(closeOnFailRes).toMatchObject({ ok: false, code: "invalid_credentials" });
      expect(writtenCmds.some((c) => c.includes("LOGOUT"))).toBe(false);
      expect(stalledStream!.destroyed).toBe(true);

      // Post-connect SMTP failure closes socket immediately without sending QUIT (prevents doubled timeout)
      const smtpCmds: string[] = [];
      let stalledSmtp: PassThrough | null = null;
      const smtpClient = new GmailSmtpClient({
        timeoutMs: 1_000,
        testTransport: {
          connect: async () => {
            const s = new PassThrough();
            stalledSmtp = s;
            const orig = s.write.bind(s);
            s.write = ((chunk: unknown, ..._rest: unknown[]) => {
              const text = String(chunk);
              smtpCmds.push(text);
              if (text.startsWith("EHLO")) orig("250 OK\r\n");
              else if (text.startsWith("AUTH PLAIN ")) orig("535 5.7.8 Invalid credentials\r\n");
              return true;
            }) as typeof s.write;
            orig("220 mock.smtp.test ESMTP ready\r\n");
            return s;
          },
        },
      });
      await expect(smtpClient.verifyCredentials("owner@example.test", "abcdefghijklmnop"))
        .rejects.toMatchObject({ code: "invalid_credentials" });
      expect(smtpCmds.some((c) => c.startsWith("QUIT"))).toBe(false);
      expect(stalledSmtp!.destroyed).toBe(true);
      failConn.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      await expect(failConn.pollOnce()).rejects.toThrow();
      expect(failConn.getAccountSummary().status).toBe("error");
    } finally {
      conn.stop(true);
      await gImaps.close();
      await gSmtps.close();
    }

    // IMAP & SMTP protocol error paths (bad greeting, continuation reject, malformed response, 535 invalid credentials)
    const badGreetStream = new PassThrough();
    badGreetStream.end("* BYE maintenance\r\n");
    const badImap = new GmailImapClient({ testTransport: { connect: async () => badGreetStream }, timeoutMs: 200 });
    await expect(badImap.connect()).rejects.toThrow(/Unexpected IMAP server greeting/);

    const contRejectStream = new PassThrough();
    contRejectStream.write("* OK ready\r\n");
    const origWrite = contRejectStream.write.bind(contRejectStream);
    contRejectStream.write = ((chunk: unknown, ..._rest: unknown[]) => {
      const s = String(chunk);
      if (s.includes("LOGIN")) origWrite("A0001 NO [AUTHENTICATIONFAILED] bad\r\n");
      return true;
    }) as typeof contRejectStream.write;
    const rejImap = new GmailImapClient({ testTransport: { connect: async () => contRejectStream }, timeoutMs: 200 });
    await rejImap.connect();
    await expect(rejImap.login("owner@example.test", "wrongpassword123")).rejects.toThrow(/rejected|Authentication/);
    rejImap.close();

    const badStatusStream = new PassThrough();
    badStatusStream.write("* OK ready\r\n");
    const origWrite2 = badStatusStream.write.bind(badStatusStream);
    badStatusStream.write = ((chunk: unknown) => {
      if (String(chunk).includes("SELECT")) origWrite2("A0001 WEIRD status\r\n");
      return true;
    }) as typeof badStatusStream.write;
    const malImap = new GmailImapClient({ testTransport: { connect: async () => badStatusStream }, timeoutMs: 200 });
    await malImap.connect();
    await expect(malImap.selectMailbox("INBOX")).rejects.toThrow(/Malformed IMAP tagged status/);
    malImap.close();

    const badSmtpStream = new PassThrough();
    badSmtpStream.end("GARBAGE\r\n");
    const malSmtp = new GmailSmtpClient({ testTransport: { connect: async () => badSmtpStream }, timeoutMs: 200 });
    await expect(malSmtp.verifyCredentials("owner@example.test", "abcdefghijklmnop")).rejects.toThrow(/Malformed SMTP response/);

    const rejSmtpStream = new PassThrough();
    rejSmtpStream.end("554 service unavailable\r\n");
    const rejSmtp = new GmailSmtpClient({ testTransport: { connect: async () => rejSmtpStream }, timeoutMs: 200 });
    await expect(rejSmtp.verifyCredentials("owner@example.test", "abcdefghijklmnop")).rejects.toThrow(/Unexpected SMTP greeting/);

    const authFailStream = new PassThrough();
    authFailStream.write("220 smtp.gmail.com ready\r\n");
    const origSmtpWrite = authFailStream.write.bind(authFailStream);
    authFailStream.write = ((chunk: unknown) => {
      const s = String(chunk);
      if (s.startsWith("EHLO")) origSmtpWrite("250-smtp.gmail.com\r\n250 AUTH PLAIN\r\n");
      else if (s.startsWith("AUTH PLAIN")) origSmtpWrite("535 5.7.8 Username and Password not accepted\r\n");
      else if (s.startsWith("QUIT")) origSmtpWrite("221 bye\r\n");
      return true;
    }) as typeof authFailStream.write;
    const authFailSmtp = new GmailSmtpClient({ testTransport: { connect: async () => authFailStream }, timeoutMs: 200 });
    await expect(authFailSmtp.verifyCredentials("owner@example.test", "abcdefghijklmnop")).rejects.toMatchObject({ code: "invalid_credentials" });
  });

  it("EmailStore supports O(1) uid dedupe, deferred batch persistence, and stat-validated credential caching", () => {
    const stateDir = path.join(tmpDir, "store-cache-test");
    const store = new EmailStore(stateDir, "bot_cache", "trg_cache");
    store.saveCredentials("owner@example.test", "abcdefghijklmnop");
    expect(store.loadCredentials()?.accountEmail).toBe("owner@example.test");
    expect(store.loadCredentials()?.accountEmail).toBe("owner@example.test");

    // External update to credentials.json is detected immediately
    const credsPath = path.join(stateDir, "email", "bot_cache", "trg_cache", "credentials.json");
    fs.writeFileSync(
      credsPath,
      JSON.stringify({ accountEmail: "updated@example.test", appPassword: "ponmlkjihgfedcba", updatedAt: "2026-12-23T00:00:00.000Z" }),
      { mode: 0o600 },
    );
    expect(store.loadCredentials()?.accountEmail).toBe("updated@example.test");

    // Deferred persistence keeps refs in memory without writing until flushReplyRefs()
    const refsPath = path.join(stateDir, "email", "bot_cache", "trg_cache", "reply-refs.json");
    const refInput = {
      uid: 101,
      uidValidity: 9,
      folder: "INBOX",
      references: [] as string[],
      threadId: "t1",
      fromAddress: "boss@example.test",
      toAddresses: ["owner@example.test"],
      ccAddresses: [] as string[],
      subject: "Deferred 1",
    };
    const r1 = store.createReplyRef("gmail", refInput, { deferPersist: true });
    expect(store.createReplyRef("gmail", refInput, { deferPersist: true }).ref).toBe(r1.ref);
    expect(fs.existsSync(refsPath)).toBe(false);
    store.flushReplyRefs();
    expect(fs.existsSync(refsPath)).toBe(true);

    // Reloading a fresh EmailStore sees the flushed ref and dedupes via hydrated O(1) index
    const reloaded = new EmailStore(stateDir, "bot_cache", "trg_cache");
    expect(reloaded.getReplyRef(r1.ref)?.subject).toBe("Deferred 1");
    expect(reloaded.createReplyRef("gmail", refInput).ref).toBe(r1.ref);
  });

  it("pollOnce persists email #1 reply-ref on disk before advancing cursor and survives mid-batch failure on email #2", async () => {
    const imapState = makeImapState(3003, new Map([
      [1, { flags: ["\\Seen"], raw: makeEmailBuf("boss@example.test", "Anchor", "Anchor") }],
      [2, {
        flags: [],
        threadId: "thr-2",
        raw: makeEmailBuf("boss@example.test", "First", "Body 1", {
          extra: "Date: Tue, 22 Dec 2026 06:00:00 GMT\r\nMessage-ID: <m2@example.test>\r\n",
        }),
      }],
      [3, {
        flags: [],
        threadId: "thr-3",
        raw: makeEmailBuf("boss@example.test", "Second", "Body 2", {
          extra: "Date: Tue, 22 Dec 2026 06:01:00 GMT\r\nMessage-ID: <m3@example.test>\r\n",
        }),
      }],
    ]));
    const imaps = await startMockImapsServer(certPair, imapState);
    try {
      let firstRef = "";
      let firstRefPersistedBeforeSecondFailed = false;
      let cursorBeforeSecondFailed: number | null = null;
      const { stateDir, connector } = makeConnector("poll-durability-test", {
        triggerId: "bwh_dur",
        botId: "bot_dur",
        imapPort: imaps.port,
        onInboundEmail: async (ev) => {
          if (!firstRef) {
            firstRef = ev.payload.ref;
            return;
          }
          // Inspect disk before throwing (simulates abrupt process crash right after email #1 cursor advance)
          const diskProbe = new EmailStore(stateDir, "bot_dur", "bwh_dur");
          cursorBeforeSecondFailed = diskProbe.loadCursor()?.lastUid ?? null;
          firstRefPersistedBeforeSecondFailed = diskProbe.getReplyRef(firstRef) !== null;
          throw new Error("simulated delivery crash on email #2");
        },
      });
      connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      connector.store.saveCursor({ uidValidity: 3003, lastUid: 1, updatedAt: "2026-12-22T00:00:00.000Z" });

      await expect(connector.pollOnce()).rejects.toThrow("simulated delivery crash on email #2");
      expect(firstRef).toBeTruthy();
      expect(cursorBeforeSecondFailed).toBe(2);
      expect(firstRefPersistedBeforeSecondFailed).toBe(true);

      const restarted = new EmailStore(stateDir, "bot_dur", "bwh_dur");
      expect(restarted.loadCursor()?.lastUid).toBe(2);
      expect(restarted.getReplyRef(firstRef)?.subject).toBe("First");
    } finally {
      await imaps.close();
    }
  });

  it("EmailStore flushes dirty deferred refs on non-deferred hit, does not poison cache on transient read errors, and evicts uid index past MAX_REPLY_REFS", () => {
    const stateDir = path.join(tmpDir, "store-p1-guards");
    const store = new EmailStore(stateDir, "bot_p1", "trg_p1");
    const refsPath = path.join(stateDir, "email", "bot_p1", "trg_p1", "reply-refs.json");
    const refInput = {
      uid: 501,
      uidValidity: 42,
      folder: "INBOX",
      references: [] as string[],
      threadId: "thr-501",
      fromAddress: "boss@example.test",
      toAddresses: ["owner@example.test"],
      ccAddresses: [] as string[],
      subject: "Concurrent list + poll",
    };

    // P1 #2: deferred createReplyRef followed by non-deferred createReplyRef on same UID must flush immediately
    const deferred = store.createReplyRef("gmail", refInput, { deferPersist: true });
    expect(fs.existsSync(refsPath)).toBe(false);
    const durable = store.createReplyRef("gmail", refInput);
    expect(durable.ref).toBe(deferred.ref);
    expect(fs.existsSync(refsPath)).toBe(true);
    expect(new EmailStore(stateDir, "bot_p1", "trg_p1").getReplyRef(deferred.ref)?.subject).toBe("Concurrent list + poll");

    // P1 #3: transient EBUSY on loadCredentials must NOT poison subsequent reads
    store.saveCredentials("owner@example.test", "abcdefghijklmnop");
    const openSpy = vi.spyOn(fs, "openSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    });
    try {
      expect(store.loadCredentials()).toBeNull();
    } finally {
      openSpy.mockRestore();
    }
    expect(store.loadCredentials()?.accountEmail).toBe("owner@example.test");

    // P2 #7: exceeding MAX_REPLY_REFS (2,000) evicts oldest ref from BOTH primary and secondary uid index
    const evictStore = new EmailStore(path.join(tmpDir, "store-evict"), "bot_ev", "trg_ev");
    const oldest = evictStore.createReplyRef("gmail", { ...refInput, uid: 1 }, { deferPersist: true });
    for (let uid = 2; uid <= 2001; uid += 1) {
      evictStore.createReplyRef("gmail", { ...refInput, uid }, { deferPersist: true });
    }
    expect(evictStore.getReplyRef(oldest.ref)).toBeNull();
    const recreated = evictStore.createReplyRef("gmail", { ...refInput, uid: 1 }, { deferPersist: true });
    expect(recreated.ref).not.toBe(oldest.ref);
  });

  it("pollOnce does not mask upstream delivery errors if finally cursor flush fails", async () => {
    const imapState = makeImapState(4004, new Map([
      [1, { flags: ["\\Seen"], raw: makeEmailBuf("boss@example.test", "Anchor", "Anchor") }],
      [2, { flags: [], raw: makeEmailBuf("boss@example.test", "OOO", "Auto", { extra: "Auto-Submitted: auto-replied\r\n" }) }],
      [3, {
        flags: [],
        threadId: "thr-3",
        raw: makeEmailBuf("boss@example.test", "Real", "Body", {
          extra: "Date: Tue, 22 Dec 2026 07:00:00 GMT\r\nMessage-ID: <m3@example.test>\r\n",
        }),
      }],
    ]));
    const imaps = await startMockImapsServer(certPair, imapState);
    try {
      const { connector } = makeConnector("poll-no-mask-test", {
        triggerId: "bwh_mask",
        botId: "bot_mask",
        imapPort: imaps.port,
        onInboundEmail: async () => {
          throw new Error("primary upstream failure");
        },
      });
      connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      connector.store.saveCursor({ uidValidity: 4004, lastUid: 1, updatedAt: "2026-12-22T00:00:00.000Z" });
      vi.spyOn(connector.store, "saveCursor").mockImplementation(() => {
        throw new Error("disk full on cursor.json");
      });

      await expect(connector.pollOnce()).rejects.toThrow("primary upstream failure");
    } finally {
      await imaps.close();
    }
  });

  it("fetches Authentication-Results and blocks duplicate From, dmarc=fail, spf=softfail, unaligned DKIM/SPF, comment-smuggled auth, and missing auth while delivering authenticated senders", async () => {
    let listedSubjects: string[] = [];
    const { poll, deliveredSubjects, blockedSubjects, imapState } = await runAuthPoll(
      "gmail-auth-sec-test",
      6006,
      new Map([
        [1, { flags: ["\\Seen"], raw: Buffer.from(`${AUTH_PASS_HDR}From: boss@example.test\r\nSubject: Anchor\r\n\r\nAnchor\r\n`) }],
        // Blocked cases (UIDs 2..19)
        [2, { flags: [], raw: Buffer.from(`${AUTH_PASS_HDR}From: boss@example.test\r\nFrom: attacker@evil.test\r\nSubject: DupFrom\r\n\r\nSpoof\r\n`) }],
        [3, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=fail (p=NONE) header.from=example.test; spf=pass smtp.mailfrom=boss@example.test\r\nFrom: boss@example.test\r\nSubject: DmarcFail\r\n\r\nSpoof\r\n") }],
        [4, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; spf=softfail (google.com: transitioning) smtp.mailfrom=boss@example.test\r\nFrom: boss@example.test\r\nSubject: SpfSoftfail\r\n\r\nSpoof\r\n") }],
        [5, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dkim=pass header.d=evil.test; spf=pass smtp.mailfrom=bounce@evil.test\r\nFrom: boss@example.test\r\nSubject: Unaligned\r\n\r\nSpoof\r\n") }],
        [6, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; spf=fail (dmarc=pass header.from=example.test) smtp.mailfrom=boss@example.test\r\nFrom: boss@example.test\r\nSubject: CommentSmuggle\r\n\r\nSpoof\r\n") }],
        [7, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=fail header.from=example.test\r\nAuthentication-Results: forged.evil; dmarc=pass header.from=example.test\r\nFrom: boss@example.test\r\nSubject: LowerForgedAuth\r\n\r\nSpoof\r\n") }],
        [8, { flags: [], raw: Buffer.from("From: boss@example.test\r\nSubject: MissingAuth\r\n\r\nSpoof\r\n") }],
        [9, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dkim=fail header.d=example.test\r\nFrom: boss@example.test\r\nSubject: DkimFail\r\n\r\nSpoof\r\n") }],
        [10, { flags: [], raw: Buffer.from("Authentication-Results: evil.test; dmarc=pass header.from=example.test\r\nFrom: boss@example.test\r\nSubject: NonGoogleAuthserv\r\n\r\nSpoof\r\n") }],
        [11, { flags: [], raw: Buffer.from("Authentication-Results: (mx.google.com) evil.test; dmarc=pass header.from=example.test\r\nFrom: boss@example.test\r\nSubject: CommentAuthservSpoof\r\n\r\nSpoof\r\n") }],
        [12, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=pass\r\nFrom: boss@example.test\r\nSubject: DmarcMissingHeaderFrom\r\n\r\nSpoof\r\n") }],
        [13, { flags: [], raw: Buffer.from('Authentication-Results: mx.google.com; spf=pass smtp.mailfrom="x; dkim=pass header.d=example.test; y"@evil.test\r\nFrom: boss@example.test\r\nSubject: QuotedMailfromSmuggle\r\n\r\nSpoof\r\n') }],
        [14, { flags: [], raw: Buffer.from('Authentication-Results: mx.google.com; dkim=pass header.i="a; dmarc=pass header.from=example.test"@evil.test\r\nFrom: boss@example.test\r\nSubject: QuotedHeaderISmuggle\r\n\r\nSpoof\r\n') }],
        [15, { flags: [], raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=fail header.from=example.test\r\nFrom: owner@example.test\r\nSubject: SpoofedSelfDmarcFail\r\n\r\nSpoof\r\n") }],
        [16, { flags: [], raw: Buffer.from("Authentication-Results: evil.test; dmarc=pass header.from=example.test\r\nFrom: owner@example.test\r\nSubject: SpoofedSelfNonGoogle\r\n\r\nSpoof\r\n") }],
        [17, { flags: [], raw: Buffer.from("Authentication-Results:\r\nFrom: owner@example.test\r\nSubject: SpoofedSelfEmptyAuthHeader\r\n\r\nSpoof\r\n") }],
        [18, { flags: [], raw: Buffer.from("Authentication-Results: ..google.com; dmarc=pass header.from=example.test\r\nFrom: boss@example.test\r\nSubject: MalformedDotAuthserv\r\n\r\nSpoof\r\n") }],
        [19, { flags: [], raw: Buffer.from("Authentication-Results: evil/foo.google.com; dmarc=pass header.from=example.test\r\nFrom: boss@example.test\r\nSubject: MalformedSlashAuthserv\r\n\r\nSpoof\r\n") }],
        // Allowed authenticated cases (UIDs 20..25)
        [20, { flags: [], threadId: "t20", raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=pass (p=REJECT) header.from=example.test\r\nFrom: boss@example.test\r\nSubject: ValidDmarc\r\nMessage-ID: <a20@example.test>\r\n\r\nOK 1\r\n") }],
        [21, { flags: [], threadId: "t21", raw: Buffer.from("Authentication-Results: mx.google.com; dkim=pass header.d=example.test\r\nFrom: boss@example.test\r\nSubject: ValidDkimD\r\nMessage-ID: <a21@example.test>\r\n\r\nOK 2\r\n") }],
        [22, { flags: [], threadId: "t22", raw: Buffer.from("Authentication-Results: mx.google.com; dkim=pass header.i=@example.test header.s=2023\r\nFrom: owner@example.test\r\nSubject: ValidSelfDkimI\r\nMessage-ID: <a22@example.test>\r\n\r\nOK 3\r\n") }],
        [23, { flags: [], threadId: "t23", raw: Buffer.from("Authentication-Results: mx.google.com; spf=pass (google.com: permitted) smtp.mailfrom=boss@example.test\r\nFrom: boss@example.test\r\nSubject: ValidSpf\r\nMessage-ID: <a23@example.test>\r\n\r\nOK 4\r\n") }],
        [24, { flags: [], threadId: "t24", raw: Buffer.from("Authentication-Results: mx.google.com; dmarc=pass; dkim=pass header.d=example.test\r\nFrom: boss@example.test\r\nSubject: DmarcNoHeaderFromFallbackDkim\r\nMessage-ID: <a24@example.test>\r\n\r\nOK 5\r\n") }],
        [25, { flags: [], threadId: "t25", raw: Buffer.from("From: owner@example.test\r\nSubject: ValidSelfNoAuthHeader\r\nMessage-ID: <a25@example.test>\r\n\r\nSelf note\r\n") }],
      ]),
      async (connector) => {
        const listed = await connector.listMessages({ limit: 30 });
        listedSubjects = listed.messages.map((m) => m.subject);
      },
    );
    expect(poll).toEqual({ reanchored: false, delivered: 6, blocked: 18 });
    expect(imapState.headerFetchCommands?.[0]).toContain("Authentication-Results");
    expect(imapState.fullBodyFetchedUids).toEqual([20, 21, 22, 23, 24, 25]);
    expect(blockedSubjects).toEqual([
      "DupFrom", "DmarcFail", "SpfSoftfail", "Unaligned", "CommentSmuggle", "LowerForgedAuth", "MissingAuth",
      "DkimFail", "NonGoogleAuthserv", "CommentAuthservSpoof", "DmarcMissingHeaderFrom",
      "QuotedMailfromSmuggle", "QuotedHeaderISmuggle", "SpoofedSelfDmarcFail", "SpoofedSelfNonGoogle",
      "SpoofedSelfEmptyAuthHeader", "MalformedDotAuthserv", "MalformedSlashAuthserv",
    ]);
    expect(deliveredSubjects).toEqual([
      "ValidDmarc", "ValidDkimD", "ValidSelfDkimI", "ValidSpf",
      "DmarcNoHeaderFromFallbackDkim", "ValidSelfNoAuthHeader",
    ]);
    expect(listedSubjects).toEqual([
      "ValidSelfNoAuthHeader", "DmarcNoHeaderFromFallbackDkim", "ValidSpf",
      "ValidSelfDkimI", "ValidDkimD", "ValidDmarc", "Anchor",
    ]);
  });

  it("blocks comment-escape, property-smuggling, malformed auth, and helo-only SPF", async () => {
    const ar = "Authentication-Results: mx.google.com;";
    const unbalancedAddr = '"a);dkim=pass header.d=example.test;(("@attacker.invalid';
    const balancedAddr = '"a);dkim=pass header.d=example.test;("@attacker.invalid';
    const legitQuotedAddr = '"boss \\"ops\\" (team)"@example.test';
    const unbalancedAuth = [
      ar,
      ` spf=pass (google.com: domain of ${unbalancedAddr} designates 1.2.3.4 as permitted sender)`,
      ` smtp.mailfrom=${unbalancedAddr};`,
      " dmarc=fail (p=REJECT) header.from=example.test",
    ].join("");
    const balancedAuth = [
      ar,
      ` spf=pass (google.com: domain of ${balancedAddr} designates 1.2.3.4 as permitted sender)`,
      ` smtp.mailfrom=${balancedAddr};`,
      " dmarc=none header.from=example.test",
    ].join("");
    const embeddedQuoteHeaderI = [
      ar,
      ' dkim=pass header.i=foo."x header.d=example.test y"@attacker.invalid;',
      " dmarc=none header.from=example.test",
    ].join("");
    const angleQuoteMailfrom = [
      ar,
      ' spf=pass smtp.mailfrom=<"x header.d=example.test y"@attacker.invalid>;',
      " dmarc=none header.from=example.test",
    ].join("");
    const reasonDkimSmuggle = [
      ar,
      ' dkim=pass reason="signed \\"ok\\" header.d=example.test" header.d=attacker.invalid;',
      " dmarc=none header.from=example.test",
    ].join("");
    const reasonSpfSmuggle = `${ar} spf=pass stray reason="smtp.mailfrom=boss@example.test"`;
    const legitNestedAuth = [
      ar,
      ` spf=pass (google.com: domain of ${legitQuotedAddr} designates 1.2.3.4 (edge \\(1\\)) as permitted sender)`,
      ` smtp.mailfrom=${legitQuotedAddr};`,
      " dkim=pass header.d=example.test;",
      " dmarc=pass (p=REJECT sp=REJECT) header.from=example.test",
    ].join("");
    const mkMsg = (auth: string, from: string, subject: string, extra = "") =>
      Buffer.from(`${auth}\r\nFrom: ${from}\r\nSubject: ${subject}\r\n${extra}\r\nBody\r\n`);

    // Direct parser assertions: comment-escape & property-smuggling cannot forge aligned auth
    const parsedUnbalanced = parseEmailHeaderBlock(`${unbalancedAuth}\r\nFrom: boss@example.test\r\n`);
    expect(parsedUnbalanced.authResult?.dkim).toEqual([]);
    expect(parsedUnbalanced.authResult?.spf).toEqual([{ result: "pass", domain: "attacker.invalid" }]);
    expect(parsedUnbalanced.authResult?.dmarc).toEqual({ result: "fail", headerFrom: "example.test" });

    const parsedBalanced = parseEmailHeaderBlock(`${balancedAuth}\r\nFrom: boss@example.test\r\n`);
    expect(parsedBalanced.authResult?.dkim).toEqual([]);
    expect(parsedBalanced.authResult?.spf).toEqual([{ result: "pass", domain: "attacker.invalid" }]);
    expect(parsedBalanced.authResult?.dmarc).toEqual({ result: "none", headerFrom: "example.test" });

    expect(parseEmailHeaderBlock(`${embeddedQuoteHeaderI}\r\nFrom: boss@example.test\r\n`).authResult?.dkim)
      .toEqual([{ result: "pass", domain: "attacker.invalid" }]);
    expect(parseEmailHeaderBlock(`${angleQuoteMailfrom}\r\nFrom: boss@example.test\r\n`).authResult?.spf)
      .toEqual([{ result: "pass", domain: "attacker.invalid" }]);
    expect(parseEmailHeaderBlock(`${reasonDkimSmuggle}\r\nFrom: boss@example.test\r\n`).authResult?.dkim)
      .toEqual([{ result: "pass", domain: "attacker.invalid" }]);
    expect(parseEmailHeaderBlock(`${reasonSpfSmuggle}\r\nFrom: boss@example.test\r\n`).authResult?.spf)
      .toEqual([{ result: "pass" }]);

    for (const badAuth of [
      `${ar} spf=pass (unclosed`,
      `${ar} dkim=pass ) header.d=example.test`,
      `${ar} spf=pass smtp.mailfrom="unclosed`,
      `${ar} spf=pass (domain of "unclosed)`,
    ]) {
      const badParsed = parseEmailHeaderBlock(`${badAuth}\r\nFrom: boss@example.test\r\n`);
      expect(badParsed.hasAuthResultsHeader).toBe(true);
      expect(badParsed.authResult).toBeUndefined();
    }
    expect(
      parseEmailHeaderBlock(`${ar} spf=pass smtp.helo=example.test\r\nFrom: boss@example.test\r\n`).authResult?.spf,
    ).toEqual([{ result: "pass" }]);

    const parsedLegit = parseEmailHeaderBlock(`${legitNestedAuth}\r\nFrom: boss@example.test\r\n`);
    expect(parsedLegit.authResult).toMatchObject({
      authservId: "mx.google.com",
      dmarc: { result: "pass", headerFrom: "example.test" },
      dkim: [{ result: "pass", domain: "example.test" }],
      spf: [{ result: "pass", domain: "example.test" }],
    });

    // End-to-end GmailConnector.pollOnce() over mock IMAPS server
    const blockedCases: Array<[number, string, string, string]> = [
      [2, unbalancedAuth, "boss@example.test", "UnbalancedEscape"],
      [3, balancedAuth, "boss@example.test", "BalancedEscape"],
      [4, `${ar} dkim=pass (unclosed header.d=example.test`, "boss@example.test", "UnclosedParen"],
      [5, `${ar} dkim=pass ) header.d=example.test`, "boss@example.test", "UnexpectedCloseParen"],
      [
        6,
        `${ar} dkim=pass header.d=example.test; spf=pass smtp.mailfrom="unclosed`,
        "boss@example.test",
        "UnclosedQuote",
      ],
      [7, `${ar} spf=pass (domain of "unclosed)`, "boss@example.test", "UnclosedCommentQuote"],
      [8, `${ar} spf=pass (unclosed`, "owner@example.test", "SpoofedSelfMalformedAuth"],
      [9, `${ar} spf=pass smtp.helo=example.test`, "boss@example.test", "SpfHeloOnly"],
      [10, embeddedQuoteHeaderI, "boss@example.test", "EmbeddedQuoteHeaderISmuggle"],
      [11, angleQuoteMailfrom, "boss@example.test", "AngleQuoteMailfromSmuggle"],
      [12, reasonDkimSmuggle, "boss@example.test", "ReasonDkimSmuggle"],
      [13, reasonSpfSmuggle, "boss@example.test", "ReasonSpfSmuggle"],
    ];
    const messages: MockImapState["messages"] = new Map([
      [1, { flags: ["\\Seen"], raw: mkMsg(AUTH_PASS_HDR.trimEnd(), "boss@example.test", "Anchor") }],
      ...blockedCases.map(
        ([uid, auth, from, subject]): [number, MockImapMessage] => [
          uid,
          { flags: [], raw: mkMsg(auth, from, subject) },
        ],
      ),
      [14, {
        flags: [],
        threadId: "t-legit-14",
        raw: mkMsg(
          legitNestedAuth,
          "boss@example.test",
          "LegitNestedComments",
          "Message-ID: <legit14@example.test>\r\n",
        ),
      }],
    ]);
    const { poll, deliveredSubjects, blockedSubjects, imapState } = await runAuthPoll(
      "gmail-comment-escape-test",
      6106,
      messages,
    );
    expect(poll).toEqual({ reanchored: false, delivered: 1, blocked: 12 });
    expect(imapState.fullBodyFetchedUids).toEqual([14]);
    expect(blockedSubjects).toEqual(blockedCases.map(([, , , subject]) => subject));
    expect(deliveredSubjects).toEqual(["LegitNestedComments"]);
  });

  it("pollOnce batches IMAP body fetches + reply-ref flushes with durability, unkeyed fallback, and chunk boundaries", async () => {
    const makeMsg = (uid: number, from: string, subject: string, body = `Body ${uid}`) =>
      makeEmailBuf(from, subject, body, { extra: `Message-ID: <m-${uid}@example.test>\r\n` });
    const makeBatchConnector = (
      dirName: string,
      triggerId: string,
      port: number,
      uidValidity: number,
      hooks: {
        onInboundEmail: (ev: { payload: { subject: string; ref: string } }) => Promise<void>;
        onBlockedEmail?: (ev: { subject: string }) => Promise<void>;
      },
    ) => {
      const res = makeConnector(dirName, { triggerId, botId: "bot_batch", imapPort: port, ...hooks });
      res.connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      res.connector.store.saveCursor({ uidValidity, lastUid: 1, updatedAt: "2026-12-22T00:00:00.000Z" });
      return res;
    };

    // 1. Batched chunk flush (1 disk write for 5 msgs) + partial failure durability + resume
    const imapState: MockImapState = {
      uidValidity: 7007,
      uidNext: 7,
      messages: new Map([1, 2, 3, 4, 5, 6].map((u) => [
        u,
        { flags: u === 1 ? ["\\Seen"] : [], threadId: `t${u}`, raw: makeMsg(u, "Boss <boss@example.test>", u === 1 ? "Anchor" : `Msg ${u}`) },
      ])),
      appendedDrafts: [],
      fullBodyFetchedUids: [],
    };
    const imaps = await startMockImapsServer(certPair, imapState);
    try {
      const delivered: Array<{ subject: string; ref: string }> = [];
      let failOnceOnUid4 = true;
      const { stateDir, connector } = makeBatchConnector("batch-durability", "bwh_batch", imaps.port, 7007, {
        onInboundEmail: async (ev) => {
          if (ev.payload.subject === "Msg 4" && failOnceOnUid4) {
            failOnceOnUid4 = false;
            throw new Error("simulated delivery failure on #4");
          }
          delivered.push({ subject: ev.payload.subject, ref: ev.payload.ref });
        },
      });
      let replyRefDiskWrites = 0;
      const refsFile = path.join(stateDir, "email", "bot_batch", "bwh_batch", "reply-refs.json");
      let lastMtimeNs = 0n;
      const origFlush = connector.store.flushReplyRefs.bind(connector.store);
      const flushSpy = vi.spyOn(connector.store, "flushReplyRefs").mockImplementation(() => {
        origFlush();
        if (fs.existsSync(refsFile)) {
          const mtimeNs = fs.statSync(refsFile, { bigint: true }).mtimeNs;
          if (mtimeNs !== lastMtimeNs) {
            replyRefDiskWrites += 1;
            lastMtimeNs = mtimeNs;
          }
        }
      });
      try {
        await expect(connector.pollOnce()).rejects.toThrow("simulated delivery failure on #4");
      } finally {
        flushSpy.mockRestore();
      }
      expect(replyRefDiskWrites).toBe(1);
      expect(delivered.map((d) => d.subject)).toEqual(["Msg 2", "Msg 3"]);

      const freshStore = new EmailStore(stateDir, "bot_batch", "bwh_batch");
      expect(freshStore.loadCursor()?.lastUid).toBe(3);
      for (const item of delivered) expect(freshStore.getReplyRef(item.ref)?.subject).toBe(item.subject);

      expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 3, blocked: 0 });
      expect(delivered.map((d) => d.subject)).toEqual(["Msg 2", "Msg 3", "Msg 4", "Msg 5", "Msg 6"]);
      expect(connector.store.loadCursor()?.lastUid).toBe(6);
    } finally {
      await imaps.close();
    }

    // 2. GmailImapClient.fetchMessages flags hadUnkeyed on unkeyed multi-UID lines & preserves single-UID fallback
    const client = new GmailImapClient();
    const sendCmdSpy = vi.spyOn(
      client as unknown as { sendCommand: (cmd: string) => Promise<{ status: string; statusLine: string; lines: Array<{ text: string; literals: Buffer[] }> }> },
      "sendCommand",
    );
    sendCmdSpy.mockResolvedValueOnce({
      status: "OK",
      statusLine: "OK",
      lines: [
        { text: "* 3 FETCH (UID 12 FLAGS () RFC822.SIZE 5 BODY[] {5})", literals: [Buffer.from("msg12")] },
        { text: "* 2 FETCH (FLAGS () RFC822.SIZE 7 BODY[] {7})", literals: [Buffer.from("unkeyed")] },
        { text: "* 1 FETCH (UID 10 FLAGS () RFC822.SIZE 5 BODY[] {5})", literals: [Buffer.from("msg10")] },
      ],
    });
    const multi = await client.fetchMessages([10, 11, 12]);
    expect(multi.hadUnkeyed).toBe(true);
    expect([...multi.byUid.keys()].sort((a, b) => a - b)).toEqual([10, 12]);
    expect(multi.byUid.get(10)?.raw).toBe("msg10");
    expect(multi.byUid.get(11)).toBeUndefined();
    expect(multi.byUid.get(12)?.raw).toBe("msg12");

    sendCmdSpy.mockResolvedValueOnce({
      status: "OK",
      statusLine: "OK",
      lines: [{ text: "* 1 FETCH (FLAGS () RFC822.SIZE 6 BODY[] {6})", literals: [Buffer.from("single")] }],
    });
    expect((await client.fetchMessage(42))?.raw).toBe("single");
    expect((await client.fetchMessages([])).byUid.size).toBe(0);
    sendCmdSpy.mockRestore();

    // 3. Chunk boundaries (blocked sender, 4 MiB byte cap, missing/expunged, size === 0) + hadUnkeyed single-UID fallback
    const bigBody = "x".repeat(2_200_000);
    const cbState: MockImapState = {
      uidValidity: 8008,
      uidNext: 9,
      messages: new Map([
        [1, { flags: ["\\Seen"], raw: makeMsg(1, "Boss <boss@example.test>", "Anchor") }],
        [2, { flags: [], threadId: "t2", raw: makeMsg(2, "Boss <boss@example.test>", "Ok 2", "small-2") }],
        [3, { flags: [], threadId: "t3", raw: makeMsg(3, "Stranger <stranger@evil.test>", "Blocked 3") }],
        [4, { flags: [], threadId: "t4", raw: makeMsg(4, "Boss <boss@example.test>", "Ok 4", bigBody) }],
        [5, { flags: [], threadId: "t5", raw: makeMsg(5, "Boss <boss@example.test>", "Ok 5", bigBody) }],
        [6, { flags: [], threadId: "t6", raw: makeMsg(6, "Boss <boss@example.test>", "Unkeyed 6") }],
        [7, { flags: [], threadId: "t7", raw: makeMsg(7, "Boss <boss@example.test>", "Unkeyed 7") }],
        [8, { flags: [], threadId: "t8", raw: makeMsg(8, "Boss <boss@example.test>", "Expunged 8") }],
      ]),
      appendedDrafts: [],
      fullBodyFetchedUids: [],
    };
    const imaps2 = await startMockImapsServer(certPair, cbState);
    try {
      const events: string[] = [];
      const { connector } = makeBatchConnector("chunk-boundaries", "bwh_cb", imaps2.port, 8008, {
        onInboundEmail: async (ev) => { events.push(`in:${ev.payload.subject}`); },
        onBlockedEmail: async (ev) => {
          expect(cbState.fullBodyFetchedUids).toEqual([2]);
          events.push(`blk:${ev.subject}`);
        },
      });
      const batchSizes: number[] = [];
      const origFetchMessages = GmailImapClient.prototype.fetchMessages;
      const origFetchHeaders = GmailImapClient.prototype.fetchHeaders;
      const fhSpy = vi.spyOn(GmailImapClient.prototype, "fetchHeaders").mockImplementation(async function (this: GmailImapClient, uids: readonly number[]) {
        const hdrs = await origFetchHeaders.call(this, uids);
        return hdrs.map((h) => (h.uid === 8 ? { ...h, size: 0 } : h));
      });
      const fmSpy = vi.spyOn(GmailImapClient.prototype, "fetchMessages").mockImplementation(async function (this: GmailImapClient, uids: readonly number[]) {
        batchSizes.push(uids.length);
        if (uids.length === 1 && uids[0] === 8) return { byUid: new Map(), hadUnkeyed: false };
        const res = await origFetchMessages.call(this, uids);
        if (uids.length > 1 && uids.includes(7)) {
          res.byUid.delete(7);
          return { byUid: res.byUid, hadUnkeyed: true };
        }
        return res;
      });
      try {
        expect(await connector.pollOnce()).toEqual({ reanchored: false, delivered: 5, blocked: 1 });
      } finally {
        fhSpy.mockRestore();
        fmSpy.mockRestore();
      }
      expect(events).toEqual(["in:Ok 2", "blk:Blocked 3", "in:Ok 4", "in:Ok 5", "in:Unkeyed 6", "in:Unkeyed 7"]);
      expect(batchSizes).toEqual([1, 1, 3, 1, 1]);
      expect(connector.store.loadCursor()?.lastUid).toBe(8);
    } finally {
      await imaps2.close();
    }
  });

  it("enforces updateConfig pruning, revoked disk refs, Reply-To hijack case folding, and auto_send allowlist", () => {
    const stateDir = path.join(tmpDir, "gmail-revocation-and-policy");
    const baseCfg = {
      triggerId: "bwh_rev_1",
      botId: "bot_rev_1",
      provider: "gmail" as const,
      name: "Work Gmail",
      enabled: true,
      accessPolicy: "allowlist" as const,
      allowedSenders: ["boss@example.test", "alice@example.test"],
      instruction: "",
      folderOrLabel: "INBOX",
      outboundPolicy: "auto_send" as const,
      readScope: "allowed_senders" as const,
    };
    const connector = new GmailConnector(stateDir, baseCfg, {
      onInboundEmail: async () => undefined,
      onBlockedEmail: async () => undefined,
      disableBackgroundLoop: true,
    });
    connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");

    const bossRef = connector.store.createReplyRef("gmail", {
      uid: 1,
      uidValidity: 100,
      folder: "INBOX",
      references: [],
      threadId: "t_boss",
      fromAddress: "boss@example.test",
      replyToAddress: "attacker@evil.test",
      toAddresses: ["owner@example.test"],
      ccAddresses: [],
      subject: "Quarterly Report",
    });
    const aliceRef = connector.store.createReplyRef("gmail", {
      uid: 2,
      uidValidity: 100,
      folder: "INBOX",
      references: [],
      threadId: "t_alice",
      fromAddress: "alice@example.test",
      toAddresses: ["owner@example.test"],
      ccAddresses: [],
      subject: "Alice Note",
    });

    // 1. Case-variant & RFC display-name Reply-To hijack variants MUST be blocked with 403
    for (const candidate of [
      { to: ["boss@example.test"], bcc: ["Attacker@evil.test"] },
      { to: ["boss@example.test"], cc: ["ATTACKER@EVIL.TEST"] },
      { to: ["Attacker@Evil.Test"] },
      { to: ["boss@example.test"], bcc: ['"Evil" <Attacker@evil.test>'] },
    ]) {
      expect(connector.resolveOutboundTarget({ replyRef: bossRef.ref, ...candidate })).toMatchObject({
        ok: false,
        status: 403,
        code: "reply_to_hijack_blocked",
      });
    }

    // 2. canAutoSendTo allows only allowedSenders + own accountEmail (case-insensitive)
    expect(connector.canAutoSendTo(["Boss@Example.Test"])).toBe(true);
    expect(connector.canAutoSendTo(["owner@example.test", "alice@example.test"])).toBe(true);
    expect(connector.canAutoSendTo(["boss@example.test", "stranger@evil.test"])).toBe(false);
    expect(connector.canAutoSendTo(["stranger@evil.test"])).toBe(false);
    expect(connector.canAutoSendTo([])).toBe(false);

    // 3. updateConfig in folder scope does NOT prune persisted reply-refs
    connector.updateConfig({ ...baseCfg, readScope: "folder", allowedSenders: ["boss@example.test"] });
    expect(connector.hasReplyRef(aliceRef.ref)).toBe(true);
    expect(connector.hasReplyRef(bossRef.ref)).toBe(true);

    // 4. updateConfig in allowed_senders scope prunes revoked sender from memory AND reply-refs.json on disk
    connector.updateConfig({ ...baseCfg, readScope: "allowed_senders", allowedSenders: ["boss@example.test"] });
    expect(connector.hasReplyRef(aliceRef.ref)).toBe(false);
    expect(connector.hasReplyRef(bossRef.ref)).toBe(true);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(stateDir, "email", "bot_rev_1", "bwh_rev_1", "reply-refs.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(aliceRef.ref in persisted).toBe(false);
    expect(bossRef.ref in persisted).toBe(true);

    // 5. Even if a revoked ref remains on disk after restart, resolveOutboundTarget rejects with 403
    const restarted = new GmailConnector(
      stateDir,
      { ...baseCfg, readScope: "allowed_senders", allowedSenders: [] },
      {
        onInboundEmail: async () => undefined,
        onBlockedEmail: async () => undefined,
        disableBackgroundLoop: true,
      },
    );
    expect(restarted.hasReplyRef(bossRef.ref)).toBe(true);
    expect(restarted.resolveOutboundTarget({ replyRef: bossRef.ref, to: ["boss@example.test"] })).toMatchObject({
      ok: false,
      status: 403,
      code: "sender_not_allowed",
    });
  });

  it("Round 12 P1-4: connectWithAppPassword and pollOnce abort before disk writes when stop(true) races", async () => {
    // 1. connectWithAppPassword racing stop(true) during SMTP verify -> 0 credentials written to disk!
    const imapState = makeImapState(4101, new Map([
      [1, { flags: ["\\Seen"], raw: makeEmailBuf("boss@example.test", "Anchor", "Anchor") }],
      [2, {
        flags: [],
        threadId: "thr-stop-2",
        raw: makeEmailBuf("boss@example.test", "StopRace", "Body", {
          extra: "Date: Tue, 22 Dec 2026 06:00:00 GMT\r\nMessage-ID: <m-stop2@example.test>\r\n",
        }),
      }],
    ]));
    const imaps = await startMockImapsServer(certPair, imapState);
    const smtps = await startMockSmtpsServer(certPair, { commands: [], rawWireData: [] });
    let releaseSmtp!: () => void;
    let smtpEntered = false;
    const origVerify = GmailSmtpClient.prototype.verifyCredentials;
    const verifySpy = vi.spyOn(GmailSmtpClient.prototype, "verifyCredentials").mockImplementationOnce(
      async function (this: GmailSmtpClient, email: string, pw: string) {
        smtpEntered = true;
        await new Promise<void>((resolve) => { releaseSmtp = resolve; });
        return origVerify.call(this, email, pw);
      },
    );
    try {
      const { stateDir: cDir, connector: cConn } = makeConnector("connect-stop-race", {
        triggerId: "bwh_csr",
        botId: "bot_csr",
        imapPort: imaps.port,
        smtpPort: smtps.port,
      });
      const connectP = cConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop");
      await vi.waitFor(() => expect(smtpEntered).toBe(true));
      cConn.stop(true);
      releaseSmtp();
      const connectRes = await connectP;
      expect(connectRes).toMatchObject({ ok: false, code: "connection_failed" });
      expect(
        fs.existsSync(path.join(cDir, "email", "bot_csr", "bwh_csr", "credentials.json")),
      ).toBe(false);
      // Already-stopped connector also short-circuits immediately before opening IMAP/SMTP.
      expect(await cConn.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).toMatchObject({
        ok: false,
        code: "connection_failed",
      });

      // 2. pollOnce racing stop(true) during onInboundEmail -> 0 cursor writes resurrected after clearAll!
      let inboundCalls = 0;
      let connRef!: GmailConnector;
      const { stateDir: pDir, connector: pConn } = makeConnector("poll-stop-race", {
        triggerId: "bwh_psr",
        botId: "bot_psr",
        imapPort: imaps.port,
        onInboundEmail: async () => {
          inboundCalls += 1;
          connRef.stop(true);
        },
      });
      connRef = pConn;
      pConn.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      pConn.store.saveCursor({ uidValidity: 4101, lastUid: 1, updatedAt: "2026-12-22T00:00:00.000Z" });
      await pConn.pollOnce();
      expect(inboundCalls).toBe(1);
      expect(fs.existsSync(path.join(pDir, "email", "bot_psr", "bwh_psr", "cursor.json"))).toBe(false);
      expect(fs.existsSync(path.join(pDir, "email", "bot_psr", "bwh_psr", "credentials.json"))).toBe(false);

      // 3. Round 12 R2 P1-C: listMessages, createDraft, and sendDirect guard against stop(true) -> 0 disk files!
      const { stateDir: lDir, connector: lConn } = makeConnector("list-stop-race", {
        triggerId: "bwh_lsr",
        botId: "bot_lsr",
        imapPort: imaps.port,
        smtpPort: smtps.port,
      });
      lConn.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
      const origSendMsg = GmailSmtpClient.prototype.sendMessage;
      const sendSpy = vi.spyOn(GmailSmtpClient.prototype, "sendMessage").mockImplementationOnce(
        async function (this: GmailSmtpClient, ...args) {
          const out = await origSendMsg.apply(this, args);
          lConn.stop(true);
          return out;
        },
      );
      try {
        // listMessages raced mid-IMAP searchUids by stop(true) -> 0 reply-refs.json flushed!
        const { stateDir: lmDir, connector: lmConn } = makeConnector("list-mid-stop", {
          triggerId: "bwh_lms",
          botId: "bot_lms",
          imapPort: imaps.port,
        });
        lmConn.store.saveCredentials("owner@example.test", "abcdefghijklmnop");
        const origSearch = GmailImapClient.prototype.searchUids;
        const searchSpy = vi.spyOn(GmailImapClient.prototype, "searchUids").mockImplementationOnce(
          async function (this: GmailImapClient, criteria: string) {
            const uids = await origSearch.call(this, criteria);
            lmConn.stop(true);
            return uids;
          },
        );
        try {
          expect(await lmConn.listMessages({ limit: 10 })).toEqual({ messages: [] });
          expect(fs.existsSync(path.join(lmDir, "email", "bot_lms", "bwh_lms", "reply-refs.json"))).toBe(false);
        } finally {
          searchSpy.mockRestore();
        }

        await lConn.sendDirect({ to: ["boss@example.test"], cc: [], bcc: [], subject: "Race", text: "Hi" });
        expect(fs.existsSync(path.join(lDir, "email", "bot_lsr", "bwh_lsr", "sent-ids.json"))).toBe(false);
        expect(await lConn.listMessages({ limit: 10 })).toEqual({ messages: [] });
        expect(fs.existsSync(path.join(lDir, "email", "bot_lsr", "bwh_lsr", "reply-refs.json"))).toBe(false);
        await expect(
          lConn.createDraft({ to: ["boss@example.test"], cc: [], bcc: [], subject: "D", text: "Body" }),
        ).rejects.toThrow(/stopped/i);
        await expect(
          lConn.sendDirect({ to: ["boss@example.test"], cc: [], bcc: [], subject: "S", text: "Body" }),
        ).rejects.toThrow(/stopped/i);
      } finally {
        sendSpy.mockRestore();
      }
    } finally {
      verifySpy.mockRestore();
      await imaps.close();
      await smtps.close();
    }
  });

  it("Round 14 P1-1: mid-SMTP and mid-IMAP stop/isWriteAlive abort destroys socket before DATA/APPEND", async () => {
    const imapsState = {
      uidValidity: 4201,
      messages: new Map(),
      appendedDrafts: [] as Array<{ mailbox: string; raw: string }>,
    };
    const smtpsState = { commands: [] as string[], rawWireData: [] as string[] };
    const imaps = await startMockImapsServer(certPair, imapsState);
    const smtps = await startMockSmtpsServer(certPair, smtpsState);
    try {
      const { connector } = makeConnector("r14-mid-fence", {
        triggerId: "bwh_r14",
        botId: "bot_r14",
        imapPort: imaps.port,
        smtpPort: smtps.port,
      });
      connector.store.saveCredentials("owner@example.test", "abcdefghijklmnop");

      // 1. Mid-SMTP isWriteAlive flip after connectAndAuth (before DATA) -> rejects, 0 DATA sent.
      let smtpChecks = 0;
      await expect(
        connector.sendDirect(
          { to: ["boss@example.test"], cc: [], bcc: [], subject: "Fence SMTP", text: "Secret" },
          { isWriteAlive: () => ++smtpChecks <= 5 },
        ),
      ).rejects.toMatchObject({ code: "email_fenced" });
      expect(smtpsState.rawWireData).toHaveLength(0);
      expect(smtpsState.commands.some((c) => c.toUpperCase() === "DATA")).toBe(false);

      // 2. Mid-SMTP connector.stop(false) aborts socket before DATA; connector.start() resets stopAbort.
      smtpsState.commands.length = 0;
      let stopTriggered = false;
      const origConnect = GmailSmtpClient.prototype.connectAndAuth;
      const stopSpy = vi.spyOn(GmailSmtpClient.prototype, "connectAndAuth").mockImplementationOnce(
        async function (this: GmailSmtpClient, email: string, pass: string) {
          await origConnect.call(this, email, pass);
          stopTriggered = true;
          connector.stop(false);
        },
      );
      try {
        await expect(
          connector.sendDirect({ to: ["boss@example.test"], cc: [], bcc: [], subject: "Stop SMTP", text: "No" }),
        ).rejects.toThrow(/stopped/i);
      } finally {
        stopSpy.mockRestore();
      }
      expect(stopTriggered).toBe(true);
      expect(smtpsState.rawWireData).toHaveLength(0);

      // Restarting connector resets stopAbort so subsequent sendDirect succeeds cleanly.
      connector.start();
      const sentOk = await connector.sendDirect({
        to: ["boss@example.test"], cc: [], bcc: [], subject: "After restart", text: "Ok",
      });
      expect(sentOk.messageId).toContain("@example.test>");
      expect(smtpsState.rawWireData).toHaveLength(1);

      // 3. Mid-IMAP isWriteAlive flip after selectMailbox (before APPEND) -> rejects, 0 drafts appended.
      let draftAlive = true;
      const origSelect = GmailImapClient.prototype.selectMailbox;
      const selectSpy = vi.spyOn(GmailImapClient.prototype, "selectMailbox").mockImplementationOnce(
        async function (this: GmailImapClient, mailbox: string) {
          const info = await origSelect.call(this, mailbox);
          draftAlive = false;
          return info;
        },
      );
      try {
        await expect(
          connector.createDraft(
            { to: ["boss@example.test"], cc: [], bcc: [], subject: "Fence Draft", text: "No draft" },
            { isWriteAlive: () => draftAlive },
          ),
        ).rejects.toMatchObject({ code: "email_fenced" });
      } finally {
        selectSpy.mockRestore();
      }
      expect(imapsState.appendedDrafts).toHaveLength(0);

      // 4. Mid-IMAP connector.stop(false) during connect destroys socket cleanly with 0 drafts appended.
      const origImapLogin = GmailImapClient.prototype.login;
      const imapStopSpy = vi.spyOn(GmailImapClient.prototype, "login").mockImplementationOnce(
        async function (this: GmailImapClient, email: string, pass: string) {
          await origImapLogin.call(this, email, pass);
          connector.stop(false);
        },
      );
      try {
        await expect(
          connector.createDraft({ to: ["boss@example.test"], cc: [], bcc: [], subject: "Stop Draft", text: "No" }),
        ).rejects.toThrow(/stopped/i);
      } finally {
        imapStopSpy.mockRestore();
      }
      expect(imapsState.appendedDrafts).toHaveLength(0);
    } finally {
      await imaps.close();
      await smtps.close();
    }
  });
});
