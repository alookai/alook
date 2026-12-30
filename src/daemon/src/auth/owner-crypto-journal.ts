import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  OWNER_ED25519_PUBKEY_RE,
  OWNER_ED25519_SIG_RE,
  canonicalizeOwnerAuthJson,
} from "@alook/shared/owner-auth";
import { readPrivateRegularFile, writePrivateTextAtomic } from "../cli/private-json-file.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PUBKEY_CACHE_MAX = 32;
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

function touchLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

export function importEd25519PubKey(pubKeyB64Url: string): { key: crypto.KeyObject; raw: Buffer } | null {
  const cached = touchLru(pubKeyCache, pubKeyB64Url);
  if (cached) return cached;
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

export type JournalEntry =
  | { k: "r"; id: string; e: number }
  | { k: "m"; id: string; d: string; t: number; a?: 1 }
  | { k: "c"; a: string; s: number }
  | { k: "w"; t: number };

export interface JournalState {
  replayNonces: Map<string, number>;
  seenMsgs: Map<string, { deliveryKey: string; iat: number; acked?: boolean }>;
  ackedWatermarks: Map<string, number>;
  evictedBeforeIat: number;
  lineCount: number;
  byteSize: number;
}

const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const utf8Len = (s: string): number => Buffer.byteLength(s, "utf8");

function parseJournalEntry(raw: unknown): JournalEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o);
  if (o.k === "r" && keys.length === 3 && typeof o.id === "string" && o.id.length > 0
    && utf8Len(o.id) <= OWNER_REPLAY_KEY_MAX_BYTES && isNonNegInt(o.e)) {
    return { k: "r", id: o.id, e: o.e };
  }
  if (
    o.k === "m"
    && (keys.length === 4 || (keys.length === 5 && o.a === 1))
    && typeof o.id === "string" && o.id.length > 0 && utf8Len(o.id) <= OWNER_SEEN_KEY_MAX_BYTES
    && typeof o.d === "string" && o.d.length > 0 && utf8Len(o.d) <= OWNER_DELIVERY_KEY_MAX_BYTES
    && isNonNegInt(o.t)
  ) {
    return o.a === 1 ? { k: "m", id: o.id, d: o.d, t: o.t, a: 1 } : { k: "m", id: o.id, d: o.d, t: o.t };
  }
  if (o.k === "c" && keys.length === 3 && typeof o.a === "string" && o.a.length > 0
    && utf8Len(o.a) <= OWNER_DELIVERY_KEY_MAX_BYTES && isPosInt(o.s)) {
    return { k: "c", a: o.a, s: o.s };
  }
  if (o.k === "w" && keys.length === 2 && isNonNegInt(o.t)) return { k: "w", t: o.t };
  return null;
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

  setAckWatermark(st: JournalState, key: string, seq: number): boolean {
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
