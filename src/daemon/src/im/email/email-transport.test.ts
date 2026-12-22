import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  dotStuffSmtpData,
  encodeImapModifiedUtf7,
  extractStrictAddrSpec,
  formatImapLiteral,
  isEmailSenderAllowed,
  parseMailboxHeader,
  reconcileImapCursor,
  validateEmailHeaders,
} from "./email-protocol.js";
import { EmailStore } from "./email-store.js";
import { GmailConnector } from "./gmail-connector.js";
import { sanitizeHtmlToPlainText } from "./html-sanitizer.js";
import { GmailImapClient, IMAP_MAX_LITERAL_BYTES } from "./imap-client.js";
import { parseRawEmail } from "./mime-parser.js";
import { GmailSmtpClient, buildRfc5322Message } from "./smtp-client.js";

interface TestCertPair { key: string; cert: string; }

function generateLocalTlsCert(tmpDir: string): TestCertPair {
  const keyPath = path.join(tmpDir, "key.pem");
  const certPath = path.join(tmpDir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
    { stdio: "ignore" },
  );
  return { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
}

interface MockImapState {
  uidValidity: number;
  uidNext: number;
  existsOverride?: number;
  injectExtraLiteralLine?: boolean;
  messages: Map<number, { flags: string[]; raw: Buffer; threadId?: string; sizeOverride?: number }>;
  appendedDrafts: Array<{ mailbox: string; raw: string }>;
  loginLiterals: string[];
  searchCommands: string[];
  fullBodyFetchedUids: number[];
  headerFetchedUids: number[];
  selectedMailboxes: string[];
}

async function startMockImapsServer(certPair: TestCertPair, state: MockImapState) {
  const server = tls.createServer({ key: certPair.key, cert: certPair.cert }, (socket) => {
    socket.write("* OK Mock IMAPS ready\r\n");
    let buf: Buffer = Buffer.alloc(0);
    let pendingLiteral: { bytes: number; onComplete: (lit: Buffer) => void } | null = null;
    let pendingLogin: { tag: string; email?: string } | null = null;
    let pendingAppend: { tag: string; mailbox: string } | null = null;

    const pump = () => {
      for (;;) {
        if (pendingLiteral) {
          if (buf.byteLength < pendingLiteral.bytes) return;
          const lit = Buffer.from(buf.subarray(0, pendingLiteral.bytes));
          buf = buf.subarray(pendingLiteral.bytes);
          const cb = pendingLiteral.onComplete;
          pendingLiteral = null;
          cb(lit);
          continue;
        }
        const idx = buf.indexOf("\r\n");
        if (idx === -1) return;
        const line = buf.subarray(0, idx).toString("utf8");
        buf = buf.subarray(idx + 2);

        if (pendingLogin?.email !== undefined) {
          const m = /\{(\d+)\}$/.exec(line);
          if (m) {
            socket.write("+ Ready for password literal\r\n");
            pendingLiteral = {
              bytes: Number.parseInt(m[1]!, 10),
              onComplete: (lit) => {
                const pw = lit.toString("utf8");
                state.loginLiterals.push(pw);
                const { tag, email } = pendingLogin!;
                pendingLogin = null;
                if (email === "owner@example.test" && pw === "abcdefghijklmnop") socket.write(`${tag} OK LOGIN completed\r\n`);
                else socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
              },
            };
          }
          continue;
        }
        if (pendingAppend) {
          const { tag } = pendingAppend;
          pendingAppend = null;
          socket.write(`${tag} OK [APPENDUID 1 77] APPEND completed\r\n`);
          continue;
        }
        const loginMatch = /^(\S+)\s+LOGIN\s+\{(\d+)\}$/i.exec(line);
        if (loginMatch) {
          socket.write("+ Ready for email literal\r\n");
          const tag = loginMatch[1]!;
          pendingLiteral = {
            bytes: Number.parseInt(loginMatch[2]!, 10),
            onComplete: (lit) => {
              const email = lit.toString("utf8");
              state.loginLiterals.push(email);
              pendingLogin = { tag, email };
            },
          };
          continue;
        }
        const selectMatch = /^(\S+)\s+SELECT\s+"([^"]+)"$/i.exec(line);
        if (selectMatch) {
          state.selectedMailboxes.push(selectMatch[2]!);
          const tag = selectMatch[1]!;
          socket.write(`* ${state.existsOverride ?? state.messages.size} EXISTS\r\n`);
          socket.write(`* OK [UIDVALIDITY ${state.uidValidity}] UIDs valid\r\n`);
          socket.write(`* OK [UIDNEXT ${state.uidNext}] Predicted next UID\r\n`);
          socket.write(`${tag} OK SELECT completed\r\n`);
          continue;
        }
        const searchMatch = /^(\S+)\s+UID\s+SEARCH\s+(.+)$/i.exec(line);
        if (searchMatch) {
          const tag = searchMatch[1]!;
          const crit = searchMatch[2]!.trim().toUpperCase();
          state.searchCommands.push(crit);
          const allUids = [...state.messages.keys()].sort((a, b) => a - b);
          let matched = allUids;
          const boundedRange = /^UID\s+(\d+):(\d+|\*)(?:\s+(UNSEEN))?$/.exec(crit);
          if (boundedRange) {
            const lo = Number.parseInt(boundedRange[1]!, 10);
            const hi = boundedRange[2] === "*" ? Number.POSITIVE_INFINITY : Number.parseInt(boundedRange[2]!, 10);
            matched = allUids.filter((u) => u >= lo && u <= hi);
            if (boundedRange[3] === "UNSEEN") matched = matched.filter((u) => !state.messages.get(u)!.flags.includes("\\Seen"));
          } else if (crit === "UNSEEN") {
            matched = allUids.filter((u) => !state.messages.get(u)!.flags.includes("\\Seen"));
          }
          socket.write(`* SEARCH${matched.length ? ` ${matched.join(" ")}` : ""}\r\n`);
          socket.write(`${tag} OK SEARCH completed\r\n`);
          continue;
        }
        const fetchMatch = /^(\S+)\s+UID\s+FETCH\s+([0-9,]+)\s+(.+)$/i.exec(line);
        if (fetchMatch) {
          const tag = fetchMatch[1]!;
          const uids = fetchMatch[2]!.split(",").map((u) => Number.parseInt(u, 10));
          const isHeaderOnly = /HEADER\.FIELDS/i.test(fetchMatch[3]!);
          if (state.injectExtraLiteralLine) {
            socket.write("* STATUS {5}\r\nINBOX (MESSAGES 1)\r\n");
          }
          for (const uid of uids) {
            const msg = state.messages.get(uid);
            if (!msg) continue;
            const size = msg.sizeOverride ?? msg.raw.byteLength;
            const thr = msg.threadId ?? `9000${uid}`;
            if (isHeaderOnly) {
              state.headerFetchedUids.push(uid);
              const rawStr = msg.raw.toString("utf8");
              const split = rawStr.indexOf("\r\n\r\n");
              const hdrBuf = Buffer.from(split === -1 ? rawStr : `${rawStr.slice(0, split)}\r\n\r\n`, "utf8");
              socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (${msg.flags.join(" ")}) RFC822.SIZE ${size} X-GM-THRID ${thr} BODY[HEADER.FIELDS (...)] {${hdrBuf.byteLength}}\r\n`);
              socket.write(hdrBuf);
              socket.write(")\r\n");
            } else {
              state.fullBodyFetchedUids.push(uid);
              socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (${msg.flags.join(" ")}) RFC822.SIZE ${size} X-GM-THRID ${thr} BODY[] {${msg.raw.byteLength}}\r\n`);
              socket.write(msg.raw);
              socket.write(")\r\n");
            }
          }
          socket.write(`${tag} OK FETCH completed\r\n`);
          continue;
        }
        const appendMatch = /^(\S+)\s+APPEND\s+"([^"]+)"\s+\(\\Draft\)\s+\{(\d+)\}$/i.exec(line);
        if (appendMatch) {
          const tag = appendMatch[1]!;
          const mailbox = appendMatch[2]!;
          socket.write("+ Ready for draft literal\r\n");
          pendingLiteral = {
            bytes: Number.parseInt(appendMatch[3]!, 10),
            onComplete: (lit) => {
              state.appendedDrafts.push({ mailbox, raw: lit.toString("utf8") });
              pendingAppend = { tag, mailbox };
            },
          };
          continue;
        }
        const logoutMatch = /^(\S+)\s+LOGOUT$/i.exec(line);
        if (logoutMatch) {
          socket.write("* BYE Mock IMAPS\r\n");
          socket.write(`${logoutMatch[1]} OK LOGOUT completed\r\n`);
          socket.end();
        }
      }
    };
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      pump();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

interface MockSmtpState { commands: string[]; rawWireData: string[]; }

async function startMockSmtpsServer(certPair: TestCertPair, state: MockSmtpState) {
  const server = tls.createServer({ key: certPair.key, cert: certPair.cert }, (socket) => {
    socket.write("220 mock.smtp.test ESMTP ready\r\n");
    let buf = "";
    let inData = false;
    let wire = "";
    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx === -1) return;
          wire += buf.slice(0, endIdx + 2);
          buf = buf.slice(endIdx + 5);
          inData = false;
          state.rawWireData.push(wire);
          wire = "";
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }
        const idx = buf.indexOf("\r\n");
        if (idx === -1) return;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        state.commands.push(line);
        if (line.startsWith("EHLO")) socket.write("250-mock.smtp.test\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice("AUTH PLAIN ".length), "base64").toString("utf8");
          if (decoded === "\0owner@example.test\0abcdefghijklmnop") socket.write("235 2.7.0 Accepted\r\n");
          else socket.write("535 5.7.8 Invalid credentials\r\n");
        } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) socket.write("250 OK\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 Start mail input\r\n");
        } else if (line === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        }
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("Daemon local Gmail IMAP/SMTP transport, protocol hardening & HTML sanitizer", () => {
  let tmpDir: string;
  let certPair: TestCertPair;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-email-transport-"));
    certPair = generateLocalTlsCert(tmpDir);
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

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
    const imapState: MockImapState = {
      uidValidity: 1001,
      uidNext: 3,
      messages: new Map([
        [1, { flags: ["\\Seen"], threadId: "7701", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Old 1\r\nDate: Mon, 21 Dec 2026 01:00:00 GMT\r\nMessage-ID: <old1@example.test>\r\n\r\nOld body 1\r\n") }],
        [2, { flags: ["\\Seen"], threadId: "7702", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Old 2\r\nDate: Mon, 21 Dec 2026 02:00:00 GMT\r\nMessage-ID: <old2@example.test>\r\n\r\nOld body 2\r\n") }],
      ]),
      appendedDrafts: [],
      loginLiterals: [],
      searchCommands: [],
      fullBodyFetchedUids: [],
      headerFetchedUids: [],
      selectedMailboxes: [],
    };
    const smtpState: MockSmtpState = { commands: [], rawWireData: [] };
    const imaps = await startMockImapsServer(certPair, imapState);
    const smtps = await startMockSmtpsServer(certPair, smtpState);

    const connectTls = (port: number) => () =>
      new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: "127.0.0.1", port, ca: certPair.cert, rejectUnauthorized: true }, () => resolve(s));
        s.once("error", reject);
      });

    try {
      const delivered: Array<{ wakeupLine: string; threadId: string }> = [];
      const blocked: string[] = [];
      const connector = new GmailConnector(
        path.join(tmpDir, "state-1"),
        {
          triggerId: "bwh_gm_1",
          botId: "bot_1",
          provider: "gmail",
          name: "Work Gmail",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: ["boss@example.test", "owner@example.test"],
          instruction: "Summarize.",
          folderOrLabel: "INBOX",
          outboundPolicy: "approval_required",
          readScope: "allowed_senders",
        },
        {
          onInboundEmail: async (ev) => { delivered.push({ wakeupLine: ev.wakeupLine, threadId: ev.payload.threadId }); },
          onBlockedEmail: async (ev) => { blocked.push(ev.senderAddress); },
          imapTestTransport: { connect: connectTls(imaps.port) },
          smtpTestTransport: { connect: connectTls(smtps.port) },
          disableBackgroundLoop: true,
        },
      );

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
      imapState.messages.set(4, { flags: [], raw: Buffer.from("From: owner@example.test\r\nTo: owner@example.test\r\nMessage-ID: <alook.1234@example.test>\r\nSubject: Bot echo\r\n\r\nLoop\r\n") });
      imapState.messages.set(5, { flags: [], raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nAuto-Submitted: auto-replied\r\nSubject: OOO\r\n\r\nAway\r\n") });
      imapState.messages.set(6, { flags: [], sizeOverride: IMAP_MAX_LITERAL_BYTES + 100, raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Too big\r\n\r\nBig\r\n") });
      imapState.messages.set(7, { flags: [], threadId: "8887", raw: Buffer.from("From: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: Real Task\r\nDate: Tue, 22 Dec 2026 05:00:00 GMT\r\nMessage-ID: <m7@example.test>\r\n\r\nPlease check Q4.\r\n") });
      imapState.messages.set(8, { flags: [], threadId: "8888", raw: Buffer.from("From: owner@example.test\r\nTo: owner@example.test\r\nSubject: Owner note to bot\r\nDate: Tue, 22 Dec 2026 05:01:00 GMT\r\nMessage-ID: <gmail-user-8@mail.gmail.com>\r\n\r\nRemind me tomorrow.\r\n") });
      imapState.messages.set(9, { flags: [], raw: Buffer.from("From: owner@example.test\r\nTo: owner@example.test\r\nMessage-ID: <bot-sent-99@example.test>\r\nSubject: Recorded bot send\r\n\r\nEcho\r\n") });
      imapState.messages.set(10, {
        flags: [],
        threadId: "8890",
        raw: Buffer.from(
          `From: Boss <boss@example.test>\r\nTo: owner@example.test\r\nSubject: ${"S".repeat(1200)}\x07\r\nContent-Type: multipart/mixed; boundary="PP"\r\n\r\n--PP\r\nContent-Type: text/plain\r\n\r\nPoison body\r\n--PP\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="   "\r\n\r\nbin\r\n--PP--\r\n`,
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
      const directImap = new GmailImapClient({ testTransport: { connect: connectTls(imaps.port) } });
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
        testTransport: {
          connect: () =>
            new Promise<tls.TLSSocket>((resolve, reject) => {
              const s = tls.connect({ host: "127.0.0.1", port: smtps.port, ca: certPair.cert, rejectUnauthorized: true }, () => resolve(s));
              s.once("error", reject);
            }),
        },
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
      expect(smtpState.commands.filter((c) => c.startsWith("RCPT TO:"))).toHaveLength(2);
      expect(smtpState.commands.filter((c) => c.startsWith("MAIL FROM:"))).toHaveLength(1);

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
    const bigState: MockImapState = {
      uidValidity: 9001,
      uidNext: 15_001,
      existsOverride: 15_000,
      injectExtraLiteralLine: true,
      messages: new Map([
        [14_998, { flags: ["\\Seen"], threadId: "t14998", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Big 14998\r\nMessage-ID: <b14998@example.test>\r\n\r\nBody 1\r\n") }],
        [14_999, { flags: [], threadId: "t14999", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Big 14999\r\nMessage-ID: <b14999@example.test>\r\n\r\nBody 2\r\n") }],
        [15_000, { flags: [], threadId: "t15000", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Big 15000\r\nMessage-ID: <b15000@example.test>\r\n\r\nBody 3\r\n") }],
      ]),
      appendedDrafts: [],
      loginLiterals: [],
      searchCommands: [],
      fullBodyFetchedUids: [],
      headerFetchedUids: [],
      selectedMailboxes: [],
    };
    const imaps = await startMockImapsServer(certPair, bigState);
    const smtps = await startMockSmtpsServer(certPair, { commands: [], rawWireData: [] });
    const connectTls = (port: number) => () =>
      new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ host: "127.0.0.1", port, ca: certPair.cert, rejectUnauthorized: true }, () => resolve(s));
        s.once("error", reject);
      });
    try {
      const delivered: string[] = [];
      const connector = new GmailConnector(
        path.join(tmpDir, "state-15k"),
        {
          triggerId: "bwh_15k",
          botId: "bot_1",
          provider: "gmail",
          name: "Big Gmail",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: ["boss@example.test"],
          instruction: "",
          folderOrLabel: "INBOX",
          outboundPolicy: "approval_required",
          readScope: "allowed_senders",
        },
        {
          onInboundEmail: async (ev) => { delivered.push(ev.payload.subject); },
          imapTestTransport: { connect: connectTls(imaps.port) },
          smtpTestTransport: { connect: connectTls(smtps.port) },
          disableBackgroundLoop: true,
        },
      );
      expect((await connector.connectWithAppPassword("owner@example.test", "abcdefghijklmnop")).ok).toBe(true);
      expect(await connector.pollOnce()).toEqual({ reanchored: true, delivered: 0, blocked: 0 });
      expect(connector.store.loadCursor()?.lastUid).toBe(15_000);

      // New UID 15001 arrives -> bounded poll window succeeds even with extra literal line in FETCH (P1-6)
      bigState.messages.set(15_001, { flags: [], threadId: "t15001", raw: Buffer.from("From: boss@example.test\r\nTo: owner@example.test\r\nSubject: Fresh 15001\r\nMessage-ID: <b15001@example.test>\r\n\r\nFresh body\r\n") });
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
      "<style>.secret-cls { display: none; } #secret-id { visibility: hidden; }</style>",
      '<div class="secret-cls">CLASS_HIDDEN</div>',
      '<div id="secret-id">ID_HIDDEN</div>',
      '<span style="display&#58;none">ENTITY_HIDDEN</span>',
      '<span style="display/*c*/:none">COMMENT_HIDDEN</span>',
      '<span style="color:transparent">TRANSPARENT_HIDDEN</span>',
      '<span style="left:-9999px">OFFSCREEN_LEFT_HIDDEN</span>',
      '<span style="top:-9999px">OFFSCREEN_TOP_HIDDEN</span>',
      '<span style="text-indent:-9999px">INDENT_HIDDEN</span>',
      '<span style="transform:scale(0)">SCALE_HIDDEN</span>',
      '<span style="clip-path:inset(100%)">CLIP_HIDDEN</span>',
      '<span title="a>b" style="display:none">QUOTED_GT_HIDDEN</span>',
      "<script>alert(1)</script >",
      '<img src="https://tracker.evil.test/p.gif" />',
      `<p>Hello\u200B\u00AD\uFE0F${String.fromCodePoint(0xE0041)} World!</p>`,
    ].join("\n");

    const cleaned = sanitizeHtmlToPlainText(hostileHtml);
    expect(cleaned).toBe("Hello World!");
    expect(cleaned).not.toMatch(/HIDDEN|alert|tracker/);

    // MIME 64-part cap
    const boundary = "B64";
    const manyParts = Array.from({ length: 100 }, (_, i) => `--${boundary}\r\nContent-Type: text/plain\r\n\r\npart-${i}\r\n`).join("");
    const parsedMany = parseRawEmail(`From: boss@example.test\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${manyParts}--${boundary}--\r\n`);
    expect(parsedMany.text).toContain("part-0");
    expect(parsedMany.text).not.toContain("part-99");

    // EmailStore O_NOFOLLOW symlink defense (P1-1)
    const storeDir = path.join(tmpDir, "store-symlink");
    const store = new EmailStore(storeDir, "bot_sym", "tr_sym");
    const secretTarget = path.join(tmpDir, "outside-secret.json");
    fs.writeFileSync(secretTarget, JSON.stringify({ accountEmail: "owner@example.test", appPassword: "abcdefghijklmnop" }), { mode: 0o600 });
    const credPath = path.join(storeDir, "email", "bot_sym", "tr_sym", "credentials.json");
    fs.symlinkSync(secretTarget, credPath);
    expect(store.loadCredentials()).toBeNull();
  });
});
