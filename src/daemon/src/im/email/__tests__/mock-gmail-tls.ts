import * as crypto from "node:crypto";
import * as tls from "node:tls";

export interface TestCertPair {
  key: string;
  cert: string;
}

export interface SelfSignedTlsCertOptions {
  commonName?: string;
  dnsNames?: readonly string[];
  ipAddresses?: readonly string[];
  validDays?: number;
}

const OID_ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";
const OID_COMMON_NAME = "2.5.4.3";
const OID_KEY_USAGE = "2.5.29.15";
const OID_SUBJECT_ALT_NAME = "2.5.29.17";
const OID_BASIC_CONSTRAINTS = "2.5.29.19";
const OID_EXT_KEY_USAGE = "2.5.29.37";
const OID_SERVER_AUTH = "1.3.6.1.5.5.7.3.1";

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset += 1;
  const trimmed = bytes.subarray(offset);
  const content = (trimmed[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return derTag(0x02, content);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map((segment) => Number.parseInt(segment, 10));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let value = parts[i]!;
    const encoded = [value & 0x7f];
    value >>>= 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>>= 7;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const yy = String(date.getUTCFullYear() % 100).padStart(2, "0");
  const formatted = `${yy}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}`
    + `${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(formatted, "ascii"));
}

function derExtension(oid: string, value: Buffer, critical = false): Buffer {
  const parts = [derOid(oid)];
  if (critical) parts.push(derTag(0x01, Buffer.from([0xff])));
  parts.push(derOctetString(value));
  return derSequence(...parts);
}

function encodeIpv4(ip: string): Buffer {
  const octets = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Unsupported IPv4 SAN entry: ${ip}`);
  }
  return Buffer.from(octets);
}

/** Generate a self-signed EC P-256 X.509 v3 TLS cert purely in-process (no openssl subprocess). */
export function generateSelfSignedTlsCert(options: SelfSignedTlsCertOptions = {}): TestCertPair {
  const commonName = options.commonName ?? "127.0.0.1";
  const dnsNames = options.dnsNames ?? ["localhost"];
  const ipAddresses = options.ipAddresses ?? ["127.0.0.1"];
  const validDays = options.validDays ?? 1;

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const sigAlg = derSequence(derOid(OID_ECDSA_WITH_SHA256));
  const serial = derInteger(Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(15)]));
  const name = derSequence(derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8String(commonName))));
  const now = Date.now();
  const validity = derSequence(
    derUtcTime(new Date(now - 60_000)),
    derUtcTime(new Date(now + validDays * 86_400_000)),
  );

  const sanEntries: Buffer[] = [
    ...dnsNames.map((dns) => derTag(0x82, Buffer.from(dns, "ascii"))),
    ...ipAddresses.map((ip) => derTag(0x87, encodeIpv4(ip))),
  ];
  const extensions = [
    // CA:TRUE + keyCertSign/cRLSign + digitalSignature so strict TLS accepts self-signed ca: cert.
    derExtension(OID_BASIC_CONSTRAINTS, derSequence(derTag(0x01, Buffer.from([0xff]))), true),
    derExtension(OID_KEY_USAGE, derBitString(Buffer.from([0x86]), 1), true),
    derExtension(OID_EXT_KEY_USAGE, derSequence(derOid(OID_SERVER_AUTH))),
    ...(sanEntries.length > 0 ? [derExtension(OID_SUBJECT_ALT_NAME, derSequence(...sanEntries))] : []),
  ];

  const tbsCert = derSequence(
    derTag(0xa0, derInteger(Buffer.from([2]))),
    serial,
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    derTag(0xa3, derSequence(...extensions)),
  );

  const signature = crypto.sign("sha256", tbsCert, privateKey);
  const certDer = derSequence(tbsCert, sigAlg, derBitString(signature));
  const certPem = [
    "-----BEGIN CERTIFICATE-----",
    ...(certDer.toString("base64").match(/.{1,64}/g) ?? []),
    "-----END CERTIFICATE-----",
    "",
  ].join("\n");
  return { key: keyPem, cert: certPem };
}

let cachedCertPair: TestCertPair | null = null;

/** Generate and process-cache a fast in-process EC P-256 self-signed localhost TLS cert. */
export function getCachedLocalTlsCert(): TestCertPair {
  if (cachedCertPair) return cachedCertPair;
  cachedCertPair = generateSelfSignedTlsCert({
    commonName: "127.0.0.1",
    dnsNames: ["localhost"],
    ipAddresses: ["127.0.0.1"],
  });
  return cachedCertPair;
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
