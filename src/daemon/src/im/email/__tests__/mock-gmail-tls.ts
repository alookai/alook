import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";

export interface TestCertPair {
  key: string;
  cert: string;
}

let cachedCertPair: TestCertPair | null = null;

/** Generate and process-cache a fast EC P-256 self-signed localhost TLS cert. */
export function getCachedLocalTlsCert(): TestCertPair {
  if (cachedCertPair) return cachedCertPair;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-mock-tls-"));
  try {
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-keyout", keyPath, "-out", certPath, "-days", "1", "-nodes",
        "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    cachedCertPair = { key: fs.readFileSync(keyPath, "utf8"), cert: fs.readFileSync(certPath, "utf8") };
    return cachedCertPair;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function createMockTlsConnect(certPair: TestCertPair, port: number) {
  return () =>
    new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect({ host: "127.0.0.1", port, ca: certPair.cert, rejectUnauthorized: true }, () => resolve(s));
      s.once("error", reject);
    });
}

export interface MockImapMessage {
  flags: string[];
  raw: Buffer;
  threadId?: string;
  sizeOverride?: number;
}

export interface MockImapState {
  uidValidity: number;
  uidNext?: number;
  existsOverride?: number;
  injectExtraLiteralLine?: boolean;
  acceptAnyLogin?: boolean;
  messages: Map<number, MockImapMessage>;
  appendedDrafts: Array<{ mailbox: string; raw: string }>;
  loginLiterals?: string[];
  searchCommands?: string[];
  fullBodyFetchedUids?: number[];
  headerFetchedUids?: number[];
  headerFetchCommands?: string[];
  selectedMailboxes?: string[];
}

export async function startMockImapsServer(certPair: TestCertPair, state: MockImapState) {
  const server = tls.createServer({ key: certPair.key, cert: certPair.cert }, (socket) => {
    socket.write("* OK Mock IMAPS ready\r\n");
    let buf: Buffer = Buffer.alloc(0);
    let pendingLit: { bytes: number; onComplete: (lit: Buffer) => void } | null = null;
    let pendingLogin: { tag: string; email?: string } | null = null;
    let pendingAppend: { tag: string; mailbox: string } | null = null;

    const pump = () => {
      for (;;) {
        if (pendingLit) {
          if (buf.byteLength < pendingLit.bytes) return;
          const lit = Buffer.from(buf.subarray(0, pendingLit.bytes));
          buf = buf.subarray(pendingLit.bytes);
          const cb = pendingLit.onComplete;
          pendingLit = null;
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
            pendingLit = {
              bytes: Number.parseInt(m[1]!, 10),
              onComplete: (lit) => {
                const pw = lit.toString("utf8");
                state.loginLiterals?.push(pw);
                const { tag, email } = pendingLogin!;
                pendingLogin = null;
                const ok = state.acceptAnyLogin || (email === "owner@example.test" && pw === "abcdefghijklmnop");
                socket.write(ok ? `${tag} OK LOGIN completed\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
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
          pendingLit = {
            bytes: Number.parseInt(loginMatch[2]!, 10),
            onComplete: (lit) => {
              const email = lit.toString("utf8");
              state.loginLiterals?.push(email);
              pendingLogin = { tag, email };
            },
          };
          continue;
        }
        const selectMatch = /^(\S+)\s+SELECT\s+"([^"]+)"$/i.exec(line);
        if (selectMatch) {
          state.selectedMailboxes?.push(selectMatch[2]!);
          const tag = selectMatch[1]!;
          const maxUid = state.messages.size ? Math.max(...state.messages.keys()) : 0;
          socket.write(`* ${state.existsOverride ?? state.messages.size} EXISTS\r\n`);
          socket.write(`* OK [UIDVALIDITY ${state.uidValidity}] UIDs valid\r\n`);
          socket.write(`* OK [UIDNEXT ${state.uidNext ?? (maxUid + 1)}] Predicted next UID\r\n`);
          socket.write(`${tag} OK SELECT completed\r\n`);
          continue;
        }
        const searchMatch = /^(\S+)\s+UID\s+SEARCH\s+(.+)$/i.exec(line);
        if (searchMatch) {
          const tag = searchMatch[1]!;
          const crit = searchMatch[2]!.trim().toUpperCase();
          state.searchCommands?.push(crit);
          const allUids = [...state.messages.keys()].sort((a, b) => a - b);
          let matched = allUids;
          const bounded = /^UID\s+(\d+):(\d+|\*)(?:\s+(UNSEEN))?$/.exec(crit);
          if (bounded) {
            const lo = Number.parseInt(bounded[1]!, 10);
            const hi = bounded[2] === "*" ? Number.POSITIVE_INFINITY : Number.parseInt(bounded[2]!, 10);
            matched = allUids.filter((u) => u >= lo && u <= hi);
            if (bounded[3] === "UNSEEN") matched = matched.filter((u) => !state.messages.get(u)!.flags.includes("\\Seen"));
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
          if (isHeaderOnly) state.headerFetchCommands?.push(fetchMatch[3]!);
          if (state.injectExtraLiteralLine) socket.write("* STATUS {5}\r\nINBOX (MESSAGES 1)\r\n");
          for (const uid of uids) {
            const msg = state.messages.get(uid);
            if (!msg) continue;
            const size = msg.sizeOverride ?? msg.raw.byteLength;
            const thr = msg.threadId ?? `9000${uid}`;
            const rawStr = msg.raw.toString("utf8");
            const split = rawStr.indexOf("\r\n\r\n");
            const payload = isHeaderOnly
              ? Buffer.from(split === -1 ? rawStr : `${rawStr.slice(0, split)}\r\n\r\n`, "utf8")
              : msg.raw;
            if (isHeaderOnly) state.headerFetchedUids?.push(uid);
            else state.fullBodyFetchedUids?.push(uid);
            socket.write(`* ${uid} FETCH (UID ${uid} FLAGS (${msg.flags.join(" ")}) RFC822.SIZE ${size} X-GM-THRID ${thr} BODY[${isHeaderOnly ? "HEADER.FIELDS (...)" : ""}] {${payload.byteLength}}\r\n`);
            socket.write(payload);
            socket.write(")\r\n");
          }
          socket.write(`${tag} OK FETCH completed\r\n`);
          continue;
        }
        const appendMatch = /^(\S+)\s+APPEND\s+"([^"]+)"\s+\(\\Draft\)\s+\{(\d+)\}$/i.exec(line);
        if (appendMatch) {
          const tag = appendMatch[1]!;
          const mailbox = appendMatch[2]!;
          socket.write("+ Ready for draft literal\r\n");
          pendingLit = {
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
    socket.on("data", (chunk: Buffer) => { buf = Buffer.concat([buf, chunk]); pump(); });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

export interface MockSmtpState {
  commands?: string[];
  rawWireData: string[];
  acceptAnyAuth?: boolean;
}

export async function startMockSmtpsServer(certPair: TestCertPair, state: MockSmtpState) {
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
        state.commands?.push(line);
        if (line.startsWith("EHLO")) socket.write("250-mock.smtp.test\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice("AUTH PLAIN ".length).trim(), "base64").toString("utf8");
          const ok = state.acceptAnyAuth || decoded === "\0owner@example.test\0abcdefghijklmnop";
          socket.write(ok ? "235 2.7.0 Accepted\r\n" : "535 5.7.8 Invalid credentials\r\n");
        } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) socket.write("250 OK\r\n");
        else if (line === "DATA") { inData = true; socket.write("354 Start mail input\r\n"); }
        else if (line === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
      }
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}
