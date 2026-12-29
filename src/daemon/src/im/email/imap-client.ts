import type { Duplex } from "node:stream";
import {
  BoundedSocketReader,
  GMAIL_DRAFTS_MAILBOX,
  GMAIL_IMAP_ENDPOINT,
  assertNoImapSmtpControlChars,
  connectHardcodedTls,
  encodeImapModifiedUtf7,
  formatImapLiteral,
} from "./email-protocol.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const IMAP_MAX_CONTINUATION_LINES = 64;
const IMAP_MAX_LINE_BYTES = 64 * 1024;
export const IMAP_MAX_LITERAL_BYTES = 10 * 1024 * 1024;
const IMAP_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface ImapTransportOverride { connect: () => Promise<Duplex>; }
export interface ImapSelectInfo { mailbox: string; uidValidity: number; uidNext: number; exists: number; }
export interface ImapFetchedHeader { uid: number; flags: string[]; size: number; threadId?: string; rawHeaders: string; }
export interface ImapFetchedMessage { uid: number; flags: string[]; size: number; threadId?: string; raw: string; }

function parseFetchMeta(line: string, fallbackUid: number) {
  const uid = Number.parseInt(line.match(/\bUID\s+(\d+)/i)?.[1] ?? "", 10) || fallbackUid;
  const flags = (line.match(/\bFLAGS\s+\(([^)]*)\)/i)?.[1] ?? "").split(/\s+/).filter(Boolean);
  const size = Number.parseInt(line.match(/\bRFC822\.SIZE\s+(\d+)/i)?.[1] ?? "0", 10) || 0;
  const threadId = line.match(/\bX-GM-THRID\s+(\d+)/i)?.[1];
  return { uid, flags, size, ...(threadId ? { threadId } : {}) };
}

export class GmailImapClient {
  private socket: Duplex | null = null;
  private reader: BoundedSocketReader | null = null;
  private tagCounter = 0;
  private abortListener: (() => void) | null = null;

  constructor(
    private readonly options?: {
      testTransport?: ImapTransportOverride;
      timeoutMs?: number;
      signal?: AbortSignal;
      isWriteAlive?: () => boolean;
    },
  ) {}

  private get timeoutMs(): number { return this.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS; }
  private nextTag(): string { return `A${String(++this.tagCounter).padStart(4, "0")}`; }

  private isFenced(): boolean {
    return Boolean(
      this.options?.signal?.aborted
      || (this.options?.isWriteAlive && !this.options.isWriteAlive()),
    );
  }

  private assertAlive(): void {
    if (!this.isFenced()) return;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    throw Object.assign(new Error("Email connector is stopped"), { code: "email_fenced" });
  }

  private detachAbort(): void {
    if (this.abortListener && this.options?.signal) {
      this.options.signal.removeEventListener("abort", this.abortListener);
    }
    this.abortListener = null;
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    this.assertAlive();
    this.socket = this.options?.testTransport
      ? await this.options.testTransport.connect()
      : await connectHardcodedTls(GMAIL_IMAP_ENDPOINT, this.timeoutMs);
    this.assertAlive();
    this.reader = new BoundedSocketReader(this.socket, {
      label: "IMAP",
      maxBufferBytes: IMAP_MAX_RESPONSE_BYTES,
      maxLineBytes: IMAP_MAX_LINE_BYTES,
      maxLiteralBytes: IMAP_MAX_LITERAL_BYTES,
    });
    if (this.options?.signal) {
      this.abortListener = () => {
        try { this.socket?.destroy(new Error("Email operation aborted")); } catch { /* ignore */ }
      };
      this.options.signal.addEventListener("abort", this.abortListener, { once: true });
    }
    const greeting = await this.reader.readLine(this.timeoutMs);
    if (!greeting.startsWith("* OK")) {
      this.close();
      throw new Error("Unexpected IMAP server greeting");
    }
  }

  private async readContinuation(): Promise<void> {
    let totalBytes = 0;
    for (let i = 0; i < IMAP_MAX_CONTINUATION_LINES; i += 1) {
      const line = await this.reader!.readLine(this.timeoutMs);
      totalBytes += Buffer.byteLength(line, "utf8");
      if (totalBytes > IMAP_MAX_RESPONSE_BYTES) throw new Error(`IMAP continuation exceeded ${IMAP_MAX_RESPONSE_BYTES} bytes`);
      if (line.startsWith("+")) return;
      if (/^A\d+\s+(?:NO|BAD)\b/i.test(line)) throw new Error(`IMAP rejected command: ${line}`);
    }
    throw new Error("IMAP continuation exceeded line limit");
  }

  private async readTaggedResponse(tag: string): Promise<{ status: "OK" | "NO" | "BAD"; statusLine: string; lines: Array<{ text: string; literals: Buffer[] }> }> {
    const lines: Array<{ text: string; literals: Buffer[] }> = [];
    let totalBytes = 0;
    const prefix = `${tag} `;
    while (true) {
      const line = await this.reader!.readLine(this.timeoutMs);
      totalBytes += Buffer.byteLength(line, "utf8");
      if (totalBytes > IMAP_MAX_RESPONSE_BYTES) throw new Error(`IMAP response exceeded ${IMAP_MAX_RESPONSE_BYTES} bytes`);
      if (line.startsWith(prefix)) {
        const status = line.slice(prefix.length).trim().split(/\s+/, 1)[0]?.toUpperCase();
        if (status === "OK" || status === "NO" || status === "BAD") return { status, statusLine: line, lines };
        throw new Error(`Malformed IMAP tagged status: ${line}`);
      }
      let assembled = line;
      const lineLiterals: Buffer[] = [];
      while (/\{(\d+)\}$/.test(assembled)) {
        const byteCount = Number.parseInt(assembled.match(/\{(\d+)\}$/)![1]!, 10);
        totalBytes += byteCount;
        if (totalBytes > IMAP_MAX_RESPONSE_BYTES) throw new Error(`IMAP response exceeded ${IMAP_MAX_RESPONSE_BYTES} bytes`);
        lineLiterals.push(await this.reader!.readExact(byteCount, this.timeoutMs));
        const tail = await this.reader!.readLine(this.timeoutMs);
        totalBytes += Buffer.byteLength(tail, "utf8");
        assembled = `${assembled} ${tail}`;
      }
      lines.push({ text: assembled, literals: lineLiterals });
    }
  }

  private async sendCommand(command: string) {
    this.assertAlive();
    const tag = this.nextTag();
    this.socket!.write(`${tag} ${command}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") throw new Error(`IMAP command failed (${res.status})`);
    return res;
  }

  async login(accountEmail: string, appPassword: string): Promise<void> {
    this.assertAlive();
    assertNoImapSmtpControlChars("accountEmail", accountEmail);
    assertNoImapSmtpControlChars("appPassword", appPassword);
    const tag = this.nextTag();
    const [uHdr, uBody] = formatImapLiteral(accountEmail).split("\r\n");
    const [pHdr, pBody] = formatImapLiteral(appPassword).split("\r\n");
    this.socket!.write(`${tag} LOGIN ${uHdr}\r\n`);
    await this.readContinuation();
    this.assertAlive();
    this.socket!.write(`${uBody} ${pHdr}\r\n`);
    await this.readContinuation();
    this.assertAlive();
    this.socket!.write(`${pBody}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") {
      const err = new Error("IMAP authentication failed") as Error & { code?: string };
      err.code = "invalid_credentials";
      throw err;
    }
  }

  async selectMailbox(mailbox: string): Promise<ImapSelectInfo> {
    const enc = encodeImapModifiedUtf7(mailbox).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const res = await this.sendCommand(`SELECT "${enc}"`);
    let uidValidity = 0;
    let uidNext = 1;
    let exists = 0;
    for (const { text } of res.lines) {
      const uv = text.match(/\[UIDVALIDITY\s+(\d+)\]/i);
      if (uv) uidValidity = Number.parseInt(uv[1]!, 10);
      const un = text.match(/\[UIDNEXT\s+(\d+)\]/i);
      if (un) uidNext = Number.parseInt(un[1]!, 10);
      const ex = text.match(/^\*\s+(\d+)\s+EXISTS\b/i);
      if (ex) exists = Number.parseInt(ex[1]!, 10);
    }
    if (uidValidity <= 0) throw new Error("IMAP SELECT missing UIDVALIDITY");
    return { mailbox, uidValidity, uidNext, exists };
  }

  async searchUids(criteria: string): Promise<number[]> {
    assertNoImapSmtpControlChars("criteria", criteria);
    const res = await this.sendCommand(`UID SEARCH ${criteria}`);
    const uids: number[] = [];
    for (const { text } of res.lines) {
      const body = text.match(/^\*\s+SEARCH(?:\s+(.*))?$/i)?.[1];
      if (!body) continue;
      for (const tok of body.trim().split(/\s+/)) {
        const uid = Number.parseInt(tok, 10);
        if (Number.isSafeInteger(uid) && uid > 0) uids.push(uid);
      }
    }
    return uids;
  }

  async fetchHeaders(uids: readonly number[]): Promise<ImapFetchedHeader[]> {
    const uidSet = uids.filter((u) => Number.isSafeInteger(u) && u > 0).join(",");
    if (!uidSet) return [];
    const fields = "From To Cc Subject Date Message-ID In-Reply-To References Reply-To Auto-Submitted Precedence X-Autoreply Authentication-Results";
    const res = await this.sendCommand(`UID FETCH ${uidSet} (UID FLAGS RFC822.SIZE X-GM-THRID BODY.PEEK[HEADER.FIELDS (${fields})])`);
    const results: ImapFetchedHeader[] = [];
    for (const entry of res.lines) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(entry.text)) continue;
      const lit = entry.literals[entry.literals.length - 1] ?? Buffer.alloc(0);
      const meta = parseFetchMeta(entry.text, uids[results.length] ?? 0);
      if (meta.uid > 0) results.push({ ...meta, rawHeaders: lit.toString("utf8") });
    }
    return results;
  }

  async fetchMessages(
    uids: readonly number[],
  ): Promise<{ byUid: Map<number, ImapFetchedMessage>; hadUnkeyed: boolean }> {
    const valid = [...new Set(uids.filter((u) => Number.isSafeInteger(u) && u > 0))];
    const byUid = new Map<number, ImapFetchedMessage>();
    let hadUnkeyed = false;
    if (valid.length === 0) return { byUid, hadUnkeyed };
    const res = await this.sendCommand(`UID FETCH ${valid.join(",")} (UID FLAGS RFC822.SIZE X-GM-THRID BODY.PEEK[])`);
    const fallbackUid = valid.length === 1 ? valid[0]! : 0;
    for (const entry of res.lines) {
      if (!/^\*\s+\d+\s+FETCH\b/i.test(entry.text) || entry.literals.length === 0) continue;
      const meta = parseFetchMeta(entry.text, fallbackUid);
      if (meta.uid > 0) {
        byUid.set(meta.uid, { ...meta, raw: entry.literals[entry.literals.length - 1]!.toString("utf8") });
      } else {
        hadUnkeyed = true;
      }
    }
    return { byUid, hadUnkeyed };
  }

  async fetchMessage(uid: number): Promise<ImapFetchedMessage | null> {
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new Error("Invalid IMAP UID");
    return (await this.fetchMessages([uid])).byUid.get(uid) ?? null;
  }

  async appendDraft(rawMessage: string, draftsMailbox = GMAIL_DRAFTS_MAILBOX): Promise<{ draftUid?: number }> {
    this.assertAlive();
    const enc = encodeImapModifiedUtf7(draftsMailbox).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const normalized = rawMessage.replace(/\r\n|\r|\n/g, "\r\n");
    const tag = this.nextTag();
    this.socket!.write(`${tag} APPEND "${enc}" (\\Draft) {${Buffer.byteLength(normalized, "utf8")}}\r\n`);
    await this.readContinuation();
    this.assertAlive();
    this.socket!.write(`${normalized}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") throw new Error(`IMAP APPEND failed (${res.status})`);
    const m = `${res.statusLine} ${res.lines.map((l) => l.text).join(" ")}`.match(/APPENDUID\s+\d+\s+(\d+)/i);
    return m ? { draftUid: Number.parseInt(m[1]!, 10) } : {};
  }

  async logout(): Promise<void> {
    if (!this.socket) return;
    try {
      if (!this.isFenced()) await this.sendCommand("LOGOUT");
    } catch { /* ignore */ }
    finally { this.close(); }
  }

  close(): void {
    this.detachAbort();
    if (!this.socket) return;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.socket = null;
    this.reader = null;
  }
}
