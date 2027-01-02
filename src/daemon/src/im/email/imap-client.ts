import type { Duplex } from "node:stream";
import {
  BoundedSocketReader,
  EmailSocketFence,
  GMAIL_DRAFTS_MAILBOX,
  GMAIL_IMAP_ENDPOINT,
  assertNoImapSmtpControlChars,
  connectHardcodedTls,
  encodeImapModifiedUtf7,
  formatImapLiteral,
  reconcileImapCursor,
  type EmailImapSyncCursor,
} from "./email-protocol.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const IMAP_MAX_CONTINUATION_LINES = 64;
const IMAP_MAX_LINE_BYTES = 64 * 1024;
export const IMAP_MAX_LITERAL_BYTES = 10 * 1024 * 1024;
const IMAP_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface ImapTransportOverride { connect: () => Promise<Duplex>; }
export interface ImapSelectInfo { mailbox: string; uidValidity: number; uidNext: number; exists: number; }
interface ImapFetchedHeader { uid: number; flags: string[]; size: number; threadId?: string; rawHeaders: string; }
interface ImapFetchedMessage { uid: number; flags: string[]; size: number; threadId?: string; raw: string; }

function parseFetchMeta(line: string, fallbackUid: number) {
  const uid = Number.parseInt(line.match(/\bUID\s+(\d+)/i)?.[1] ?? "", 10) || fallbackUid;
  const flags = (line.match(/\bFLAGS\s+\(([^)]*)\)/i)?.[1] ?? "").split(/\s+/).filter(Boolean);
  const size = Number.parseInt(line.match(/\bRFC822\.SIZE\s+(\d+)/i)?.[1] ?? "0", 10) || 0;
  const threadId = line.match(/\bX-GM-THRID\s+(\d+)/i)?.[1];
  return { uid, flags, size, ...(threadId ? { threadId } : {}) };
}

const IMAP_TEMPORARY_ERR_RE = /\[UNAVAILABLE\]|temporary\s+system\s+error|try\s+again\s+later/i;
const IMAP_NONEXISTENT_MAILBOX_RE =
  /\[NONEXISTENT\]|unknown\s+mailbox|doesn't\s+exist|no\s+such\s+mailbox/i;

function createImapAuthError(statusLine: string): Error {
  if (IMAP_TEMPORARY_ERR_RE.test(statusLine)) {
    return new Error("IMAP temporarily unavailable");
  }
  return Object.assign(
    new Error("IMAP authentication rejected"),
    { code: "invalid_credentials" as const },
  );
}

export class GmailImapClient {
  private socket: Duplex | null = null;
  private reader: BoundedSocketReader | null = null;
  private tagCounter = 0;
  private loginContinuation = false;
  private readonly fence: EmailSocketFence;

  constructor(
    private readonly options?: {
      testTransport?: ImapTransportOverride;
      timeoutMs?: number;
      signal?: AbortSignal;
      isWriteAlive?: () => boolean;
    },
  ) {
    this.fence = new EmailSocketFence(options?.signal, options?.isWriteAlive);
  }

  private get timeoutMs(): number { return this.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS; }
  private nextTag(): string { return `A${String(++this.tagCounter).padStart(4, "0")}`; }

  async connect(): Promise<void> {
    if (this.socket) return;
    this.fence.assertAlive(this.socket);
    this.socket = this.options?.testTransport
      ? await this.options.testTransport.connect()
      : await connectHardcodedTls(GMAIL_IMAP_ENDPOINT, this.timeoutMs, { signal: this.options?.signal });
    this.fence.assertAlive(this.socket);
    this.reader = new BoundedSocketReader(this.socket, {
      label: "IMAP",
      maxBufferBytes: IMAP_MAX_RESPONSE_BYTES,
      maxLineBytes: IMAP_MAX_LINE_BYTES,
      maxLiteralBytes: IMAP_MAX_LITERAL_BYTES,
    });
    this.fence.attach(this.socket);
    const greeting = await this.reader.readLine(this.timeoutMs);
    if (!greeting.startsWith("* OK")) {
      this.close();
      throw new Error("Unexpected IMAP server greeting");
    }
  }

  private async readContinuation(): Promise<void> {
    const authCommand = this.loginContinuation;
    this.loginContinuation = false;
    let totalBytes = 0;
    for (let i = 0; i < IMAP_MAX_CONTINUATION_LINES; i += 1) {
      const line = await this.reader!.readLine(this.timeoutMs);
      totalBytes += Buffer.byteLength(line, "utf8");
      if (totalBytes > IMAP_MAX_RESPONSE_BYTES) {
        throw new Error(`IMAP continuation exceeded ${IMAP_MAX_RESPONSE_BYTES} bytes`);
      }
      if (line.startsWith("+")) return;
      if (/^A\d+\s+(?:NO|BAD)\b/i.test(line)) {
        if (authCommand) throw createImapAuthError(line);
        throw new Error(`IMAP rejected command: ${line}`);
      }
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
    this.fence.assertAlive(this.socket);
    const tag = this.nextTag();
    this.socket!.write(`${tag} ${command}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") {
      throw Object.assign(
        new Error(`IMAP command failed (${res.status})`),
        { imapStatus: res.status, imapStatusLine: res.statusLine },
      );
    }
    return res;
  }

  async login(accountEmail: string, appPassword: string): Promise<void> {
    this.fence.assertAlive(this.socket);
    assertNoImapSmtpControlChars("accountEmail", accountEmail);
    assertNoImapSmtpControlChars("appPassword", appPassword);
    const tag = this.nextTag();
    const [uHdr, uBody] = formatImapLiteral(accountEmail).split("\r\n");
    const [pHdr, pBody] = formatImapLiteral(appPassword).split("\r\n");
    this.loginContinuation = true;
    this.socket!.write(`${tag} LOGIN ${uHdr}\r\n`);
    await this.readContinuation();
    this.fence.assertAlive(this.socket);
    this.loginContinuation = true;
    this.socket!.write(`${uBody} ${pHdr}\r\n`);
    await this.readContinuation();
    this.fence.assertAlive(this.socket);
    this.socket!.write(`${pBody}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") {
      throw createImapAuthError(res.statusLine);
    }
  }

  async selectMailbox(mailbox: string): Promise<ImapSelectInfo> {
    const enc = encodeImapModifiedUtf7(mailbox).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    let res: Awaited<ReturnType<GmailImapClient["sendCommand"]>>;
    try {
      res = await this.sendCommand(`SELECT "${enc}"`);
    } catch (err) {
      const rec = err as { imapStatus?: unknown; imapStatusLine?: unknown } | null;
      const statusLine = typeof rec?.imapStatusLine === "string" ? rec.imapStatusLine : "";
      if (
        rec?.imapStatus === "NO"
        && !IMAP_TEMPORARY_ERR_RE.test(statusLine)
        && IMAP_NONEXISTENT_MAILBOX_RE.test(statusLine)
      ) {
        throw Object.assign(
          new Error("Configured Gmail folder was not found."),
          { code: "label_not_found" as const },
        );
      }
      throw err;
    }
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
    this.fence.assertAlive(this.socket);
    const enc = encodeImapModifiedUtf7(draftsMailbox).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const normalized = rawMessage.replace(/\r\n|\r|\n/g, "\r\n");
    const tag = this.nextTag();
    this.socket!.write(`${tag} APPEND "${enc}" (\\Draft) {${Buffer.byteLength(normalized, "utf8")}}\r\n`);
    await this.readContinuation();
    this.fence.assertAlive(this.socket);
    this.socket!.write(`${normalized}\r\n`);
    const res = await this.readTaggedResponse(tag);
    if (res.status !== "OK") throw new Error(`IMAP APPEND failed (${res.status})`);
    const m = `${res.statusLine} ${res.lines.map((l) => l.text).join(" ")}`.match(/APPENDUID\s+\d+\s+(\d+)/i);
    return m ? { draftUid: Number.parseInt(m[1]!, 10) } : {};
  }

  async logout(): Promise<void> {
    if (!this.socket) return;
    try {
      if (!this.fence.isFenced()) await this.sendCommand("LOGOUT");
    } catch { /* ignore */ }
    finally { this.close(); }
  }

  close(): void {
    this.loginContinuation = false;
    this.fence.detach();
    if (!this.socket) return;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.socket = null;
    this.reader = null;
  }
}

export async function runImapPollSession<TBlocked, TReady>(opts: {
  client: GmailImapClient; info: ImapSelectInfo; cursor: EmailImapSyncCursor | null;
  saveCursor: (cursor: EmailImapSyncCursor) => void;
  windowUids: number; maxWindows: number; batchMaxCount: number; batchMaxBytes: number;
  isStopped: () => boolean;
  classifyHeader: (hdr: ImapFetchedHeader) => ImapClassRes<TBlocked>;
  prepareMessage: (fetched: ImapFetchedMessage, threadId?: string) => ImapPrepRes<TBlocked, TReady>;
  flushReplyRefs: () => void;
  onBlocked: (value: TBlocked, uid: number) => Promise<void>;
  onReady: (value: TReady, uid: number) => Promise<void>;
  advanceCursor: (uid: number) => void;
}): Promise<{ reanchored: boolean; delivered: number; blocked: number }> {
  const zero = { reanchored: false, delivered: 0, blocked: 0 };
  if (opts.isStopped()) return zero;
  const maxUid = Math.max(0, opts.info.uidNext - 1);
  const rec = reconcileImapCursor(opts.cursor, opts.info.uidValidity, maxUid, new Date().toISOString());
  if (rec.reanchored) {
    if (!opts.isStopped()) opts.saveCursor(rec.cursor);
    return { reanchored: true, delivered: 0, blocked: 0 };
  }
  const lastUid = rec.cursor.lastUid;
  if (lastUid >= maxUid) return zero;
  const newUids: number[] = [];
  let highest = lastUid;
  for (
    let lo = lastUid + 1, win = 0;
    lo <= maxUid && newUids.length < opts.windowUids && win < opts.maxWindows;
    lo += opts.windowUids, win += 1
  ) {
    if (opts.isStopped()) return zero;
    const hi = Math.min(maxUid, lo + opts.windowUids - 1);
    highest = hi;
    for (const u of await opts.client.searchUids(`UID ${lo}:${hi}`)) {
      if (u > lastUid && u <= hi) newUids.push(u);
    }
  }
  if (opts.isStopped()) return zero;
  const batchUids = [...new Set(newUids)].sort((a, b) => a - b).slice(0, opts.windowUids);
  if (!batchUids.length) {
    if (highest > lastUid) opts.advanceCursor(highest);
    return zero;
  }
  const headers = (await opts.client.fetchHeaders(batchUids)).sort((a, b) => a.uid - b.uid);
  if (opts.isStopped()) return zero;
  return { reanchored: false, ...(await runImapBatchPoll({ ...opts, headers })) };
}

export async function scanImapListHeaders(opts: {
  client: GmailImapClient; maxMailboxUid: number; beforeUid: number | null; unread?: boolean;
  limit: number; windowUids: number; maxWindows: number;
  isStopped: () => boolean; onHeader: (hdr: ImapFetchedHeader) => boolean;
}): Promise<{ stopped: boolean; nextCursor?: string }> {
  let hi = opts.beforeUid !== null ? Math.min(opts.beforeUid - 1, opts.maxMailboxUid) : opts.maxMailboxUid;
  if (hi < 1) return { stopped: false };
  let scanned = 0;
  let lowest = hi;
  let count = 0;
  for (let win = 0; hi >= 1 && count < opts.limit && scanned < opts.windowUids && win < opts.maxWindows; win += 1) {
    if (opts.isStopped()) return { stopped: true };
    const lo = Math.max(1, hi - opts.windowUids + 1);
    const uids = (await opts.client.searchUids(opts.unread ? `UID ${lo}:${hi} UNSEEN` : `UID ${lo}:${hi}`))
      .filter((u) => u >= lo && u <= hi)
      .sort((a, b) => b - a);
    if (opts.isStopped()) return { stopped: true };
    lowest = lo;
    if (uids.length > 0) {
      const toFetch = uids.slice(0, opts.windowUids - scanned);
      scanned += toFetch.length;
      const fetched = (await opts.client.fetchHeaders(toFetch)).sort((a, b) => b.uid - a.uid);
      if (opts.isStopped()) return { stopped: true };
      for (const hdr of fetched) {
        lowest = hdr.uid;
        if (opts.onHeader(hdr) && ++count >= opts.limit) break;
      }
    }
    hi = lo - 1;
  }
  return { stopped: false, ...(lowest > 1 ? { nextCursor: `uid:${lowest}` } : {}) };
}

type ImapClassRes<T> = { kind: "skip" } | { kind: "blocked"; value: T } | { kind: "fetch" };
type ImapPrepRes<TB, TR> = { kind: "skip" } | { kind: "blocked"; value: TB } | { kind: "ready"; value: TR };

async function runImapBatchPoll<TBlocked, TReady>(opts: {
  client: GmailImapClient;
  headers: readonly ImapFetchedHeader[];
  batchMaxCount: number;
  batchMaxBytes: number;
  isStopped: () => boolean;
  classifyHeader: (hdr: ImapFetchedHeader) => ImapClassRes<TBlocked>;
  prepareMessage: (fetched: ImapFetchedMessage, threadId?: string) => ImapPrepRes<TBlocked, TReady>;
  flushReplyRefs: () => void;
  onBlocked: (value: TBlocked, uid: number) => Promise<void>;
  onReady: (value: TReady, uid: number) => Promise<void>;
  advanceCursor: (uid: number) => void;
}): Promise<{ delivered: number; blocked: number }> {
  const headerCache = new Array<ImapClassRes<TBlocked> | undefined>(opts.headers.length);
  const classifyAt = (idx: number) => (headerCache[idx] ??= opts.classifyHeader(opts.headers[idx]!));
  const preparedMap = new Map<number, ImapPrepRes<TBlocked, TReady>>();

  const prepareChunk = async (idx: number): Promise<ImapPrepRes<TBlocked, TReady>> => {
    const cur = opts.headers[idx]!;
    const cached = preparedMap.get(cur.uid);
    if (cached) return cached;
    const chunk = [{ uid: cur.uid, threadId: cur.threadId }];
    let bytes = cur.size;
    if (cur.size > 0) {
      for (let j = idx + 1; j < opts.headers.length && chunk.length < opts.batchMaxCount; j += 1) {
        const cls = classifyAt(j);
        if (cls.kind === "blocked") break;
        if (cls.kind !== "fetch") continue;
        const cand = opts.headers[j]!;
        if (cand.size <= 0 || bytes + cand.size > opts.batchMaxBytes) break;
        chunk.push({ uid: cand.uid, threadId: cand.threadId });
        bytes += cand.size;
      }
    }
    const batch = chunk.length === 1
      ? { byUid: new Map([[cur.uid, await opts.client.fetchMessage(cur.uid)]]), hadUnkeyed: false }
      : await opts.client.fetchMessages(chunk.map((e) => e.uid));
    for (const entry of chunk) {
      if (opts.isStopped()) return { kind: "skip" };
      let fetched = batch.byUid.get(entry.uid) ?? null;
      if (!fetched && batch.hadUnkeyed) fetched = await opts.client.fetchMessage(entry.uid);
      preparedMap.set(
        entry.uid,
        opts.isStopped() || !fetched ? { kind: "skip" } : opts.prepareMessage(fetched, entry.threadId),
      );
    }
    if (opts.isStopped()) return { kind: "skip" };
    opts.flushReplyRefs();
    return preparedMap.get(cur.uid) ?? { kind: "skip" };
  };

  let delivered = 0;
  let blocked = 0;
  let pendingSkippedUid: number | null = null;
  let loopFailed = false;
  const handleBlocked = async (val: TBlocked, uid: number) => {
    await opts.onBlocked(val, uid);
    if (opts.isStopped()) return false;
    blocked += 1;
    opts.advanceCursor(uid);
    pendingSkippedUid = null;
    return true;
  };
  try {
    for (let idx = 0; idx < opts.headers.length; idx += 1) {
      if (opts.isStopped()) break;
      const hdr = opts.headers[idx]!;
      const cls = classifyAt(idx);
      if (cls.kind === "skip") {
        pendingSkippedUid = hdr.uid;
        continue;
      }
      if (cls.kind === "blocked") {
        if (!(await handleBlocked(cls.value, hdr.uid))) break;
        continue;
      }
      const prep = await prepareChunk(idx);
      if (opts.isStopped()) break;
      if (prep.kind === "skip") {
        pendingSkippedUid = hdr.uid;
        continue;
      }
      if (prep.kind === "blocked") {
        if (!(await handleBlocked(prep.value, hdr.uid))) break;
        continue;
      }
      await opts.onReady(prep.value, hdr.uid);
      if (opts.isStopped()) break;
      delivered += 1;
      opts.advanceCursor(hdr.uid);
      pendingSkippedUid = null;
    }
  } catch (err) {
    loopFailed = true;
    throw err;
  } finally {
    if (pendingSkippedUid !== null && !opts.isStopped()) {
      if (loopFailed) {
        try { opts.advanceCursor(pendingSkippedUid); } catch { /* keep primary error */ }
      } else {
        opts.advanceCursor(pendingSkippedUid);
      }
    }
  }
  return { delivered, blocked };
}
