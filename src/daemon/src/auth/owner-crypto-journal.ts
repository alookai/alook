import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_ED25519_PUBKEY_RE,
  OWNER_ED25519_SIG_RE,
  canonicalizeOwnerAuthJson,
  type OwnerAuthEnvelope,
  type OwnerAuthErrorCode,
} from "@alook/shared/owner-auth";
import { readPrivateRegularFile, writePrivateTextAtomic } from "../cli/private-json-file.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBKEY_CACHE_MAX = 32;

export const INVISIBLE_CHAR_SOURCE =
  "[\\p{Cf}\\p{Cc}\\p{Cs}\\p{Zl}\\p{Zp}\\u00AD\\u034F\\u061C\\u115F\\u1160\\u180E\\u3164\\uFFA0]";
const INVISIBLE_HANDLE_TEST_RE = new RegExp(INVISIBLE_CHAR_SOURCE, "u");
export const INVISIBLE_HANDLE_STRIP_RE = new RegExp(INVISIBLE_CHAR_SOURCE, "gu");
const NON_ASCII_SPACE_RE = /[^\S ]/u;
const REF_CTRL_OR_INJECT_RE = /[\r\n\t\x00-\x1f\x7f:;`|<>\\$"]/;

export function isSafeRefSegment(seg: string): boolean {
  if (
    !seg
    || seg.length > 48
    || seg !== seg.trim()
    || REF_CTRL_OR_INJECT_RE.test(seg)
    || NON_ASCII_SPACE_RE.test(seg)
    || INVISIBLE_HANDLE_TEST_RE.test(seg)
    || seg.includes("  ")
  ) {
    return false;
  }
  let spaces = 0;
  for (let i = 0; i < seg.length; i += 1) if (seg.charCodeAt(i) === 32 && ++spaces > 1) return false;
  return true;
}

export function isSafeAlookHandle(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 80) return false;
  const body = raw.startsWith("@") ? raw.slice(1) : raw;
  const hashIdx = body.lastIndexOf("#");
  if (hashIdx <= 0 || !/^\d{4,}$/.test(body.slice(hashIdx + 1))) return false;
  const name = body.slice(0, hashIdx);
  return isSafeRefSegment(name) && !name.includes("@") && !name.includes("#") && !name.includes("\"");
}
// Worst-case compacted math (< 1.55 MiB, < 40% of OWNER_JOURNAL_MAX_BYTES = 4 MiB):
// - replayNonces: 1,024 * <=226 B = <=231 KiB
// - seenMsgs:     1,536 * <=492 B = <=756 KiB
// - ackedMarks:   2,048 * <=290 B = <=594 KiB  => Total <= 1.55 MiB
export const OWNER_REPLAY_MAX_ENTRIES = 1024;
export const OWNER_MSG_SEEN_MAX_ENTRIES = 1536;
export const OWNER_ACK_WATERMARK_MAX_ENTRIES = 2048;
export const OWNER_REPLAY_KEY_MAX_BYTES = 192;
export const OWNER_SEEN_KEY_MAX_BYTES = 192;
export const OWNER_DELIVERY_KEY_MAX_BYTES = 256;
export const OWNER_JOURNAL_SYNC_COMPACT_BYTES = 2 * 1024 * 1024;
export const OWNER_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
const OWNER_JOURNAL_COMPACT_LINES = 4096;

const pubKeyCache = new Map<string, { key: crypto.KeyObject; raw: Buffer }>();

export const computeOwnerKeyIdSync = (rawPubKey: Uint8Array): string =>
  crypto.createHash("sha256").update(rawPubKey).digest().subarray(0, 16).toString("base64url");

export const computeSha256HexSync = (bytesOrString: Uint8Array | string): string =>
  crypto.createHash("sha256").update(bytesOrString).digest("hex");

export const computeOwnerPayloadHashSync = (payload: unknown): string =>
  computeSha256HexSync(canonicalizeOwnerAuthJson(payload));

function putLru<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function importEd25519PubKey(pubKeyB64Url: string): { key: crypto.KeyObject; raw: Buffer } | null {
  const cached = pubKeyCache.get(pubKeyB64Url);
  if (cached) {
    pubKeyCache.delete(pubKeyB64Url);
    pubKeyCache.set(pubKeyB64Url, cached);
    return cached;
  }
  if (!OWNER_ED25519_PUBKEY_RE.test(pubKeyB64Url)) return null;
  const raw = Buffer.from(pubKeyB64Url, "base64url");
  if (raw.length !== 32) return null;
  try {
    const entry = {
      key: crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" }),
      raw,
    };
    putLru(pubKeyCache, pubKeyB64Url, entry, PUBKEY_CACHE_MAX);
    return entry;
  } catch {
    return null;
  }
}

export function verifyEd25519Signature(pubKeyB64Url: string, signingInput: string, sigB64Url: string): boolean {
  if (!OWNER_ED25519_SIG_RE.test(sigB64Url)) return false;
  const imported = importEd25519PubKey(pubKeyB64Url);
  const sig = Buffer.from(sigB64Url, "base64url");
  if (!imported || sig.length !== 64) return false;
  try {
    return crypto.verify(null, Buffer.from(signingInput, "utf8"), imported.key, sig);
  } catch {
    return false;
  }
}

export function generateEd25519KeyPairSync(): { keyId: string; pubKey: string; privKeyPkcs8Base64Url: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32);
  return {
    keyId: computeOwnerKeyIdSync(rawPub),
    pubKey: rawPub.toString("base64url"),
    privKeyPkcs8Base64Url: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  };
}

export function importEd25519PrivateKeySync(privKeyPkcs8Base64Url: string): crypto.KeyObject | null {
  try {
    return crypto.createPrivateKey({
      key: Buffer.from(privKeyPkcs8Base64Url, "base64url"),
      format: "der",
      type: "pkcs8",
    });
  } catch {
    return null;
  }
}

type JournalEntry =
  | { k: "r"; id: string; e: number }
  | { k: "m"; id: string; d: string; t: number; a?: 1 }
  | { k: "c"; a: string; s: number }
  | { k: "w"; t: number };

interface JournalState {
  replayNonces: Map<string, number>;
  seenMsgs: Map<string, { deliveryKey: string; iat: number; acked?: boolean }>;
  ackedWatermarks: Map<string, number>;
  evictedBeforeIat: number;
  lineCount: number;
  byteSize: number;
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isBoundedStr = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && Buffer.byteLength(v, "utf8") <= max;

function parseJournalEntry(raw: unknown): JournalEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const n = Object.keys(o).length;
  switch (o.k) {
    case "r":
      return n === 3 && isBoundedStr(o.id, OWNER_REPLAY_KEY_MAX_BYTES) && isNonNegInt(o.e)
        ? { k: "r", id: o.id, e: o.e } : null;
    case "m":
      return (n === 4 || (n === 5 && o.a === 1))
        && isBoundedStr(o.id, OWNER_SEEN_KEY_MAX_BYTES)
        && isBoundedStr(o.d, OWNER_DELIVERY_KEY_MAX_BYTES)
        && isNonNegInt(o.t)
        ? (o.a === 1 ? { k: "m", id: o.id, d: o.d, t: o.t, a: 1 } : { k: "m", id: o.id, d: o.d, t: o.t })
        : null;
    case "c":
      return n === 3 && isBoundedStr(o.a, OWNER_DELIVERY_KEY_MAX_BYTES) && isPosInt(o.s)
        ? { k: "c", a: o.a, s: o.s } : null;
    case "w":
      return n === 2 && isNonNegInt(o.t) ? { k: "w", t: o.t } : null;
    default:
      return null;
  }
}

export class CompactOwnerJournal {
  private state: JournalState | "corrupt" | null = null;
  private fd: number | null = null;
  private pending: string[] = [];
  private compactScheduled = false;

  constructor(readonly filePath: string, private readonly nowFn: () => number) {}

  load(): JournalState | "corrupt" {
    if (this.state !== null) return this.state;
    const st: JournalState = {
      replayNonces: new Map(),
      seenMsgs: new Map(),
      ackedWatermarks: new Map(),
      evictedBeforeIat: 0,
      lineCount: 0,
      byteSize: 0,
    };
    const read = readPrivateRegularFile(this.filePath, OWNER_JOURNAL_MAX_BYTES);
    if (!read.ok) {
      this.state = read.reason === "not_found" ? st : "corrupt";
      return this.state;
    }
    st.byteSize = Buffer.byteLength(read.text, "utf8");
    const rawLines = read.text.split("\n");
    const hasPartial = read.text.length > 0 && !read.text.endsWith("\n");
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i]!.trim();
      if (!line) continue;
      const trailing = hasPartial && i === rawLines.length - 1;
      let entry: JournalEntry | null = null;
      try {
        entry = parseJournalEntry(JSON.parse(line));
      } catch {
        entry = null;
      }
      if (!entry) {
        if (trailing) continue;
        this.state = "corrupt";
        return "corrupt";
      }
      st.lineCount += 1;
      if (entry.k === "r") st.replayNonces.set(entry.id, entry.e);
      else if (entry.k === "m") {
        const prev = st.seenMsgs.get(entry.id);
        st.seenMsgs.set(entry.id, {
          deliveryKey: entry.d,
          iat: entry.t,
          ...(entry.a === 1 || prev?.acked ? { acked: true } : {}),
        });
      } else if (entry.k === "c") {
        const prev = st.ackedWatermarks.get(entry.a) ?? 0;
        if (entry.s > prev) putLru(st.ackedWatermarks, entry.a, entry.s, OWNER_ACK_WATERMARK_MAX_ENTRIES);
      } else if (entry.k === "w") st.evictedBeforeIat = Math.max(st.evictedBeforeIat, entry.t);
    }
    if (st.evictedBeforeIat > 0) {
      for (const [id, entry] of st.seenMsgs) if (entry.iat <= st.evictedBeforeIat) st.seenMsgs.delete(id);
    }
    if (hasPartial || st.byteSize >= OWNER_JOURNAL_SYNC_COMPACT_BYTES) this.compactSync(st, this.nowFn());
    this.state = st;
    return st;
  }

  queue(entry: JournalEntry): void { this.pending.push(JSON.stringify(entry)); }

  consumeReplayNonce(
    env: Pick<OwnerAuthEnvelope, "scope" | "keyId" | "nonce" | "exp">,
    nowMs: number,
  ): { ok: false; code: OwnerAuthErrorCode; error: string } | null {
    const st = this.load();
    if (st === "corrupt") return { ok: false, code: "OWNER_REPLAY_CORRUPT", error: "Owner replay ledger is corrupt." };
    for (const [k, exp] of st.replayNonces) if (exp <= nowMs) st.replayNonces.delete(k);
    const replayKey = `${env.scope}\0${env.keyId}\0${env.nonce}`;
    if (Buffer.byteLength(replayKey, "utf8") > OWNER_REPLAY_KEY_MAX_BYTES) {
      return { ok: false, code: "OWNER_SIG_MALFORMED", error: "Owner signature replay key exceeds limit." };
    }
    if (st.replayNonces.has(replayKey)) {
      return { ok: false, code: "OWNER_SIG_REPLAYED", error: "Owner signature nonce already used." };
    }
    if (st.replayNonces.size >= OWNER_REPLAY_MAX_ENTRIES) {
      return { ok: false, code: "OWNER_REPLAY_CAPACITY_EXCEEDED", error: "Owner replay ledger is at capacity." };
    }
    const expUntil = (env.exp ?? nowMs) + OWNER_AUTH_CLOCK_SKEW_MS;
    st.replayNonces.set(replayKey, expUntil);
    this.queue({ k: "r", id: replayKey, e: expUntil });
    this.flush(nowMs);
    return null;
  }

  checkAndRecordInboxSeen(
    actorKey: string,
    clientMsgId: string,
    channel: string,
    seq: string,
    iatMs: number,
    opts?: { deferFlush?: boolean },
  ): { ok: true } | { ok: false; code: "OWNER_SIG_REPLAYED" | "OWNER_REPLAY_CORRUPT" } {
    const chLower = channel.trim().toLowerCase();
    const seenKey = `${actorKey}:${clientMsgId}`;
    const deliveryKey = `${actorKey}:${chLower}:${seq}`;
    const watermarkKey = `${actorKey}\0${chLower}`;
    if (
      !clientMsgId
      || !isBoundedStr(seenKey, OWNER_SEEN_KEY_MAX_BYTES)
      || !chLower
      || !isBoundedStr(deliveryKey, OWNER_DELIVERY_KEY_MAX_BYTES)
      || !isBoundedStr(watermarkKey, OWNER_DELIVERY_KEY_MAX_BYTES)
    ) {
      return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    }
    const seqNum = /^#[1-9]\d{0,11}$/.test(seq) ? Number.parseInt(seq.slice(1), 10) : Number.NaN;
    if (!Number.isSafeInteger(seqNum) || seqNum <= 0) return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    const st = this.load();
    if (st === "corrupt") return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    if ((st.ackedWatermarks.get(watermarkKey) ?? 0) >= seqNum) return { ok: false, code: "OWNER_SIG_REPLAYED" };
    const existing = st.seenMsgs.get(seenKey);
    if (existing !== undefined) {
      return existing.acked || existing.deliveryKey !== deliveryKey
        ? { ok: false, code: "OWNER_SIG_REPLAYED" }
        : { ok: true };
    }
    if (iatMs <= st.evictedBeforeIat) return { ok: false, code: "OWNER_SIG_REPLAYED" };
    st.seenMsgs.set(seenKey, { deliveryKey, iat: iatMs });
    this.queue({ k: "m", id: seenKey, d: deliveryKey, t: iatMs });
    this.evictSeenIfFull(st);
    if (!opts?.deferFlush) this.flush();
    return { ok: true };
  }

  recordAckedCursors(
    actorKey: string,
    cursors: ReadonlyArray<{ channel: string; seq: number }>,
    nowMs = this.nowFn(),
  ): void {
    const st = this.load();
    if (st === "corrupt") return;
    const maxByChannel = new Map<string, number>();
    for (const c of cursors) {
      const ch = c.channel.trim().toLowerCase();
      if (ch && Number.isSafeInteger(c.seq) && c.seq > 0) {
        maxByChannel.set(ch, Math.max(maxByChannel.get(ch) ?? 0, c.seq));
      }
    }
    let queued = false;
    for (const [ch, seq] of maxByChannel) {
      const key = `${actorKey}\0${ch}`;
      if (isBoundedStr(key, OWNER_DELIVERY_KEY_MAX_BYTES) && this.setAckWatermark(st, key, seq)) queued = true;
    }
    if (queued) this.flush(nowMs);
  }

  private setAckWatermark(st: JournalState, key: string, seq: number): boolean {
    const prev = st.ackedWatermarks.get(key) ?? 0;
    const sep = key.indexOf("\0");
    if (sep >= 0) {
      const prefix = `${key.slice(0, sep)}:${key.slice(sep + 1)}:#`;
      for (const [id, seen] of st.seenMsgs) {
        if (seen.acked || !seen.deliveryKey.startsWith(prefix)) continue;
        const entrySeq = Number.parseInt(seen.deliveryKey.slice(prefix.length), 10);
        if (Number.isSafeInteger(entrySeq) && entrySeq > 0 && entrySeq <= seq) {
          seen.acked = true;
          this.queue({ k: "m", id, d: seen.deliveryKey, t: seen.iat, a: 1 });
        }
      }
    }
    if (seq <= prev) return false;
    putLru(st.ackedWatermarks, key, seq, OWNER_ACK_WATERMARK_MAX_ENTRIES);
    this.queue({ k: "c", a: key, s: seq });
    return true;
  }

  evictSeenIfFull(st: JournalState): void {
    if (st.seenMsgs.size <= OWNER_MSG_SEEN_MAX_ENTRIES) return;
    const sorted = [...st.seenMsgs.entries()].sort((a, b) => a[1].iat - b[1].iat);
    const dropCount = st.seenMsgs.size - OWNER_MSG_SEEN_MAX_ENTRIES;
    let maxDroppedIat = st.evictedBeforeIat;
    for (let i = 0; i < dropCount; i += 1) {
      const [id, val] = sorted[i]!;
      st.seenMsgs.delete(id);
      if (val.iat > maxDroppedIat) maxDroppedIat = val.iat;
    }
    if (maxDroppedIat > st.evictedBeforeIat) {
      st.evictedBeforeIat = maxDroppedIat;
      this.queue({ k: "w", t: maxDroppedIat });
    }
  }

  flush(nowMs = this.nowFn()): void {
    if (this.pending.length === 0) return;
    const st = this.state;
    if (!st || st === "corrupt") {
      this.pending.length = 0;
      return;
    }
    const added = this.pending.length;
    const chunk = `${this.pending.join("\n")}\n`;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    this.pending.length = 0;
    if (st.byteSize + chunkBytes >= OWNER_JOURNAL_SYNC_COMPACT_BYTES) {
      this.compactSync(st, nowMs);
      return;
    }
    st.lineCount += added;
    st.byteSize += chunkBytes;
    if (this.fd === null) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
        | (fs.constants.O_NOFOLLOW ?? 0);
      this.fd = fs.openSync(this.filePath, flags, 0o600);
      if (process.platform !== "win32") try { fs.fchmodSync(this.fd, 0o600); } catch {}
    }
    fs.writeSync(this.fd, chunk, undefined, "utf8");
    const live = st.replayNonces.size + st.seenMsgs.size + st.ackedWatermarks.size + 1;
    if (st.lineCount >= Math.max(OWNER_JOURNAL_COMPACT_LINES, live * 2) && !this.compactScheduled) {
      this.compactScheduled = true;
      setImmediate(() => {
        this.compactScheduled = false;
        if (this.state === st) this.compactSync(st, nowMs);
      });
    }
  }

  private compactSync(st: JournalState, nowMs: number): void {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
    const lines: string[] = [];
    for (const [id, exp] of st.replayNonces) {
      if (exp > nowMs) lines.push(JSON.stringify({ k: "r", id, e: exp }));
      else st.replayNonces.delete(id);
    }
    if (st.evictedBeforeIat > 0) lines.push(JSON.stringify({ k: "w", t: st.evictedBeforeIat }));
    for (const [id, v] of st.seenMsgs) {
      const rec = v.acked
        ? { k: "m", id, d: v.deliveryKey, t: v.iat, a: 1 }
        : { k: "m", id, d: v.deliveryKey, t: v.iat };
      lines.push(JSON.stringify(rec));
    }
    for (const [a, s] of st.ackedWatermarks) lines.push(JSON.stringify({ k: "c", a, s }));
    const content = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    st.lineCount = lines.length;
    st.byteSize = Buffer.byteLength(content, "utf8");
    writePrivateTextAtomic(this.filePath, content);
  }
}
