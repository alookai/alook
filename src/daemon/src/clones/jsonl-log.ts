import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { LOCAL_CLONES_REF, type Message } from "../server/contract.js";

export const CLONE_HANDLE_RE = /^[^@\s#]+#\d{4,}#\d{4}$/;
const MENTION_HANDLE_EXCLUDED = String.raw`\s@#([{}"',!?;:)\]/，。！？；：、（）【】《》「」`;
const MENTION_RE = new RegExp(
  `(?<![A-Za-z0-9._%+-])@(everyone|[^${MENTION_HANDLE_EXCLUDED}]+#\\d{4,}(?:#\\d{4})?)(?![A-Za-z0-9_#])`,
  "gi",
);

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

export function sanitizeAgentId(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

export function formatLocalChannelRef(threadSeq: number | null): string {
  return threadSeq === null ? LOCAL_CLONES_REF : `${LOCAL_CLONES_REF}/#${threadSeq}`;
}

export function cursorKey(memberLower: string, threadSeq: number | null): string {
  return `${memberLower}::${threadSeq === null ? "root" : String(threadSeq)}`;
}

export function parseLastSpokeAt(lastSpokeAt: number | undefined, createdAt: string): number {
  if (typeof lastSpokeAt === "number" && Number.isFinite(lastSpokeAt)) return lastSpokeAt;
  const parsed = Date.parse(createdAt);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

export function inferSenderRole(parsed: StoredLocalMessage, senderNorm: string): "main" | "clone" | "system" {
  if (parsed.senderRole) return parsed.senderRole;
  if (parsed.sender.toLowerCase() === "@system") return "system";
  return CLONE_HANDLE_RE.test(senderNorm) ? "clone" : "main";
}

export function toWireMessage(row: StoredLocalMessage): Message {
  const channel = formatLocalChannelRef(row.threadSeq);
  const sender = row.sender.startsWith("@") ? row.sender : `@${row.sender}`;
  return {
    seq: `#${row.seq}`,
    channel,
    sender,
    content: {
      text: row.text,
      ...(row.replyTo ? { replyTo: row.replyTo } : {}),
    },
    time: row.time,
  };
}

/**
 * Extract `@handle` mentions from text (matches `name#1234`, `name#1234#5678`, and `everyone`).
 */
export function extractMentionTargets(text: string): { everyone: boolean; handlesLower: Set<string> } {
  const handlesLower = new Set<string>();
  let everyone = false;
  MENTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_RE.exec(text)) !== null) {
    const token = match[1]!.toLowerCase();
    if (token === "everyone") {
      everyone = true;
    } else {
      handlesLower.add(token);
    }
  }
  return { everyone, handlesLower };
}

export interface StoredLocalMessage {
  seq: number;
  threadSeq: number | null;
  sender: string;
  senderRole?: "main" | "clone" | "system";
  text: string;
  replyTo?: { seq: string; sender: string };
  time: string;
}

export interface MsgIndexEntry {
  seq: number;
  threadSeq: number | null;
  senderLower: string;
  senderRole: "main" | "clone" | "system";
  offset: number;
  length: number;
}

export interface LoadedJsonlLog {
  index: MsgIndexEntry[];
  usedHandles: Set<string>;
  nextSeq: number;
  fileSize: number;
  cursors: Map<string, number>;
  deliveredSeqs: Map<string, number>;
}

export function readEntriesFromFile(filePath: string, entries: readonly MsgIndexEntry[]): StoredLocalMessage[] {
  if (entries.length === 0 || !fs.existsSync(filePath)) return [];
  const fd = fs.openSync(filePath, "r");
  try {
    const out: StoredLocalMessage[] = [];
    for (const entry of entries) {
      const buf = Buffer.allocUnsafe(entry.length);
      const bytesRead = fs.readSync(fd, buf, 0, entry.length, entry.offset);
      if (bytesRead <= 0) continue;
      try {
        const parsed = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as StoredLocalMessage;
        if (parsed && typeof parsed.seq === "number" && typeof parsed.text === "string") {
          out.push(parsed);
        }
      } catch {
        // Skip corrupt line rather than breaking history reads.
      }
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

export function loadJsonlIndex(
  filePath: string,
  mainCursorKey: (threadSeq: number | null) => string,
): LoadedJsonlLog {
  const index: MsgIndexEntry[] = [];
  const usedHandles = new Set<string>();
  const cursors = new Map<string, number>();
  const deliveredSeqs = new Map<string, number>();
  let nextSeq = 1;
  let validFileSize = 0;

  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath);
    let offset = 0;
    let lastLineMissingNewline = false;
    while (offset < raw.length) {
      const nl = raw.indexOf(0x0a, offset);
      const lineEnd = nl === -1 ? raw.length : nl;
      const lineBytes = raw.subarray(offset, lineEnd);
      const nextOffset = nl === -1 ? raw.length : nl + 1;
      if (lineBytes.length > 0) {
        try {
          const parsed = JSON.parse(lineBytes.toString("utf8")) as StoredLocalMessage;
          if (parsed && typeof parsed.seq === "number" && typeof parsed.sender === "string") {
            const senderNorm = normalizeHandle(parsed.sender);
            const senderRole = inferSenderRole(parsed, senderNorm);
            const senderLower = senderRole === "system" ? "@system" : senderNorm.toLowerCase();
            const threadSeq = parsed.threadSeq ?? null;
            index.push({
              seq: parsed.seq,
              threadSeq,
              senderLower,
              senderRole,
              offset,
              length: lineBytes.length,
            });
            if (parsed.seq >= nextSeq) nextSeq = parsed.seq + 1;
            if (senderRole === "clone") usedHandles.add(senderNorm.toLowerCase());
            if (typeof parsed.text === "string") {
              for (const handle of extractMentionTargets(parsed.text).handlesLower) {
                if (CLONE_HANDLE_RE.test(handle)) usedHandles.add(handle);
              }
            }
            // Seed main bot waterlines to persisted history so restart does not
            // replay ancient messages or trigger spurious 409s on historical notices.
            const mainKey = mainCursorKey(threadSeq);
            if (parsed.seq > (cursors.get(mainKey) ?? 0)) {
              cursors.set(mainKey, parsed.seq);
              deliveredSeqs.set(mainKey, parsed.seq);
            }
            validFileSize = nextOffset;
            lastLineMissingNewline = nl === -1;
          }
        } catch {
          // Stop at truncated trailing line from an unclean crash.
          if (nl === -1) break;
        }
      } else {
        validFileSize = nextOffset;
        lastLineMissingNewline = false;
      }
      offset = nextOffset;
    }
    if (validFileSize < raw.length) {
      try {
        fs.truncateSync(filePath, validFileSize);
      } catch {
        // If truncate fails, track actual EOF so appended offsets never drift.
        validFileSize = raw.length;
        lastLineMissingNewline = raw.length > 0 && raw[raw.length - 1] !== 0x0a;
      }
    }
    if (lastLineMissingNewline && validFileSize > 0) {
      try {
        fs.appendFileSync(filePath, "\n");
        validFileSize += 1;
      } catch {
        // Best-effort newline normalization.
      }
    }
  }

  return { index, usedHandles, nextSeq, fileSize: validFileSize, cursors, deliveredSeqs };
}

export function appendJsonlRecord(
  stateDir: string,
  filePath: string,
  currentFileSize: number,
  record: StoredLocalMessage,
): { entry: MsgIndexEntry; nextFileSize: number } {
  fs.mkdirSync(stateDir, { recursive: true });
  const lineBuf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  fs.appendFileSync(filePath, lineBuf, { mode: 0o600 });
  const senderNorm = normalizeHandle(record.sender);
  const senderRole = inferSenderRole(record, senderNorm);
  return {
    entry: {
      seq: record.seq,
      threadSeq: record.threadSeq,
      senderLower: senderRole === "system" ? "@system" : senderNorm.toLowerCase(),
      senderRole,
      offset: currentFileSize,
      length: lineBuf.length - 1,
    },
    nextFileSize: currentFileSize + lineBuf.length,
  };
}

export function compactJsonlFile(
  stateDir: string,
  filePath: string,
  index: readonly MsgIndexEntry[],
  limits: { maxMessagesPerAgent: number; maxFileBytes: number },
): { index: MsgIndexEntry[]; fileSize: number } {
  const keepCount = Math.max(1, Math.floor(limits.maxMessagesPerAgent * 0.8));
  let keptMessages = readEntriesFromFile(filePath, index.slice(-keepCount));

  // Trim to 80% byte headroom to avoid O(N^2) compaction on every append near maxFileBytes.
  const targetBytes = Math.max(1024, Math.floor(limits.maxFileBytes * 0.8));
  const serialized: Buffer[] = keptMessages.map((m) => Buffer.from(`${JSON.stringify(m)}\n`, "utf8"));
  let totalBytes = serialized.reduce((sum, b) => sum + b.length, 0);
  let dropPrefix = 0;
  while (totalBytes > targetBytes && dropPrefix < serialized.length - 1) {
    totalBytes -= serialized[dropPrefix]!.length;
    dropPrefix += 1;
  }
  if (dropPrefix > 0) {
    keptMessages = keptMessages.slice(dropPrefix);
    serialized.splice(0, dropPrefix);
  }

  fs.mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, Buffer.concat(serialized), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup errors */ }
    throw err;
  }

  const nextIndex: MsgIndexEntry[] = [];
  let offset = 0;
  for (let i = 0; i < keptMessages.length; i += 1) {
    const msg = keptMessages[i]!;
    const buf = serialized[i]!;
    const senderNorm = normalizeHandle(msg.sender);
    const senderRole = inferSenderRole(msg, senderNorm);
    nextIndex.push({
      seq: msg.seq,
      threadSeq: msg.threadSeq ?? null,
      senderLower: senderRole === "system" ? "@system" : senderNorm.toLowerCase(),
      senderRole,
      offset,
      length: buf.length - 1, // exclude trailing '\n'
    });
    offset += buf.length;
  }
  return { index: nextIndex, fileSize: offset };
}

export interface PersistedCloneRecord {
  handle: string;
  purpose: string;
  createdAt: string;
  lastSpokeAt?: number;
  externalSessionId?: string;
  backendId?: string;
  threads?: number[];
}

export function loadPersistedClones(filePath: string): PersistedCloneRecord[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PersistedCloneRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.handle !== "string"
        || typeof rec.purpose !== "string"
        || typeof rec.createdAt !== "string"
      ) {
        continue;
      }
      const handle = rec.handle.trim();
      const purpose = rec.purpose.trim();
      if (!handle || !purpose) continue;
      const lastSpokeAt = typeof rec.lastSpokeAt === "number" && Number.isFinite(rec.lastSpokeAt)
        ? rec.lastSpokeAt
        : undefined;
      const externalSessionId = typeof rec.externalSessionId === "string" && rec.externalSessionId.trim().length > 0
        ? rec.externalSessionId.trim()
        : undefined;
      const backendId = typeof rec.backendId === "string" && rec.backendId.trim().length > 0
        ? rec.backendId.trim()
        : undefined;
      let threads: number[] | undefined;
      if (Array.isArray(rec.threads)) {
        const seen = new Set<number>();
        for (const t of rec.threads) {
          if (typeof t === "number" && Number.isInteger(t) && t > 0) seen.add(t);
        }
        threads = [...seen].sort((a, b) => a - b);
      }
      out.push({
        handle,
        purpose,
        createdAt: rec.createdAt,
        ...(lastSpokeAt !== undefined ? { lastSpokeAt } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
        ...(backendId ? { backendId } : {}),
        ...(threads !== undefined ? { threads } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function savePersistedClones(
  stateDir: string,
  filePath: string,
  clones: readonly PersistedCloneRecord[],
): void {
  if (clones.length === 0) {
    try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
    return;
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(clones), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}
