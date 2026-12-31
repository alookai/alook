import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isMentionEndBoundary, isMentionStartBoundary } from "@alook/shared";
import { selectInlinedUnreadBatch } from "../manager/unread-delivery.js";
import { LOCAL_CLONES_REF, type AgentAttachmentRef, type Message } from "../server/contract.js";

// Mirrors @alook/shared `validateCommunityName` / `chat-syntax-plugin.ts`:
// display names forbid `#`, `@`, and C0/C1 control chars, are trimmed non-empty,
// and may contain internal spaces and Unicode characters.
export const CLONE_HANDLE_RE =
  /^[^@#\x00-\x1f\x7f-\x9f\s](?:[^@#\x00-\x1f\x7f-\x9f]*[^@#\x00-\x1f\x7f-\x9f\s])?#\d{4,}#\d{4}$/;
const MENTION_EVERYONE_RE = /@everyone/gi;
const MENTION_HANDLE_RE =
  /@([^@#\x00-\x1f\x7f-\x9f\s](?:[^@#\x00-\x1f\x7f-\x9f]*[^@#\x00-\x1f\x7f-\x9f\s])?#\d{4,}(?:#\d{4})?)/g;

function isEscapedStart(content: string, at: number): boolean {
  let start = at;
  while (start > 0 && content[start - 1] === "\\") start -= 1;
  return (at - start) % 2 === 1;
}

function isLocalMentionStart(text: string, at: number): boolean {
  if (at > 0 && text[at - 1] === "/") return false;
  return isMentionStartBoundary(text.slice(Math.max(0, at - 2), at)) && !isEscapedStart(text, at);
}

function isLocalMentionEnd(suffix: string, allowHashSuffix: boolean): boolean {
  if (!allowHashSuffix && suffix.startsWith("#")) return false;
  return isMentionEndBoundary(suffix);
}

export function normalizeHandle(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim();
}

export function sanitizeAgentId(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

export function formatLocalChannelRef(threadSeq: number | null, channelBase = LOCAL_CLONES_REF): string {
  return threadSeq === null ? channelBase : `${channelBase}/#${threadSeq}`;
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

export function toWireMessage(row: StoredLocalMessage, channelBase = LOCAL_CLONES_REF): Message {
  const channel = formatLocalChannelRef(row.threadSeq, channelBase);
  const sender = row.sender.startsWith("@") ? row.sender : `@${row.sender}`;
  return {
    seq: `#${row.seq}`,
    channel,
    sender,
    content: {
      text: row.text,
      ...(row.attachments?.length ? { attachments: row.attachments } : {}),
      ...(row.replyTo ? { replyTo: row.replyTo } : {}),
    },
    time: row.time,
  };
}

/**
 * Extract `@handle` mentions from text (matches `name#1234`, `name#1234#5678`,
 * spaced display names like `Evan You#6524#5678`, and `everyone`), matching
 * cloud Alook's `community-mentions.ts` / `chat-syntax-plugin.ts` rules.
 *
 * When `knownHandles` is supplied, matches those handles longest-first with
 * exact boundary checks; otherwise scans with the space-aware cloud handle regex.
 */
export function extractMentionTargets(
  text: string,
  knownHandles?: readonly string[],
): { everyone: boolean; handlesLower: Set<string> } {
  const handlesLower = new Set<string>();
  let everyone = false;
  if (!text || !text.includes("@")) return { everyone, handlesLower };

  MENTION_EVERYONE_RE.lastIndex = 0;
  let evMatch: RegExpExecArray | null;
  while ((evMatch = MENTION_EVERYONE_RE.exec(text)) !== null) {
    const at = evMatch.index;
    const suffix = text.slice(at + evMatch[0].length);
    if (isLocalMentionStart(text, at) && isLocalMentionEnd(suffix, true)) {
      everyone = true;
      break;
    }
  }

  if (knownHandles !== undefined) {
    const sorted = [...new Set(
      knownHandles.map((h) => normalizeHandle(h).toLowerCase()).filter(Boolean),
    )].sort((a, b) => b.length - a.length);
    if (sorted.length > 0) {
      const lower = text.toLowerCase();
      let i = 0;
      while (i < text.length) {
        const at = text.indexOf("@", i);
        if (at === -1) break;
        if (!isLocalMentionStart(text, at)) {
          i = at + 1;
          continue;
        }
        let matchedLen = 0;
        for (const handle of sorted) {
          if (lower.slice(at + 1, at + 1 + handle.length) !== handle) continue;
          if (!isLocalMentionEnd(text.slice(at + 1 + handle.length), false)) continue;
          handlesLower.add(handle);
          matchedLen = handle.length;
          break;
        }
        i = matchedLen > 0 ? at + 1 + matchedLen : at + 1;
      }
    }
    return { everyone, handlesLower };
  }

  MENTION_HANDLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_HANDLE_RE.exec(text)) !== null) {
    const at = match.index;
    const suffix = text.slice(at + match[0].length);
    if (!isLocalMentionStart(text, at) || !isLocalMentionEnd(suffix, false)) continue;
    handlesLower.add(match[1]!.toLowerCase());
  }
  return { everyone, handlesLower };
}

export interface StoredLocalMessage {
  seq: number;
  threadSeq: number | null;
  sender: string;
  senderRole?: "main" | "clone" | "system";
  mainOnly?: true;
  text: string;
  attachments?: AgentAttachmentRef[];
  replyTo?: { seq: string; sender: string };
  time: string;
}

export interface MsgIndexEntry {
  seq: number;
  threadSeq: number | null;
  senderLower: string;
  senderRole: "main" | "clone" | "system";
  mainOnly?: true;
  rootEveryone?: true;
  rootMentions?: ReadonlySet<string>;
  offset: number;
  length: number;
}

export interface LocalAlignmentCheck {
  blocked: boolean;
  unreadCount: number;
  latestMsgRef?: string;
  channel: string;
}

function isEntryRelevantToMember(
  entry: MsgIndexEntry,
  mKey: string,
  isMain: boolean,
): boolean {
  if (isMain) return entry.senderRole !== "main";
  if (entry.mainOnly) return false;
  if (entry.senderLower === mKey) return false;
  if (entry.threadSeq === null) {
    return entry.rootEveryone === true || Boolean(entry.rootMentions?.has(mKey));
  }
  return true;
}

export interface LoadedJsonlLog {
  index: MsgIndexEntry[];
  indexByThread: Map<number | null, MsgIndexEntry[]>;
  referencedHandles: Set<string>;
  usedHandles: Set<string>;
  nextSeq: number;
  fileSize: number;
  cursors: Map<string, number>;
  deliveredSeqs: Map<string, number>;
}

export function pushThreadIndexEntry(
  indexByThread: Map<number | null, MsgIndexEntry[]>,
  entry: MsgIndexEntry,
): void {
  let list = indexByThread.get(entry.threadSeq);
  if (!list) {
    list = [];
    indexByThread.set(entry.threadSeq, list);
  }
  list.push(entry);
}

function lowerBoundSeq(entries: readonly MsgIndexEntry[], minSeq: number): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid]!.seq < minSeq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function selectHistorySlice(
  scoped: readonly MsgIndexEntry[],
  query: { before?: number; after?: number; around?: number },
  limit: number,
): { selected: MsgIndexEntry[]; hasMore: boolean } {
  if (query.around !== undefined) {
    const pivot = lowerBoundSeq(scoped, query.around);
    const halfBefore = Math.floor(limit / 2);
    const start = Math.max(0, pivot - halfBefore);
    const end = Math.min(scoped.length, start + limit);
    const adjustedStart = Math.max(0, end - limit);
    return {
      selected: scoped.slice(adjustedStart, end),
      hasMore: adjustedStart > 0 || end < scoped.length,
    };
  }
  if (query.after !== undefined) {
    const start = lowerBoundSeq(scoped, query.after + 1);
    return {
      selected: scoped.slice(start, start + limit),
      hasMore: scoped.length - start > limit,
    };
  }
  if (query.before !== undefined) {
    const end = lowerBoundSeq(scoped, query.before);
    return {
      selected: scoped.slice(Math.max(0, end - limit), end),
      hasMore: end > limit,
    };
  }
  return {
    selected: scoped.slice(-limit),
    hasMore: scoped.length > limit,
  };
}

export function collectUnreadFromIndex(input: {
  indexByThread: ReadonlyMap<number | null, readonly MsgIndexEntry[]>;
  cursors: ReadonlyMap<string, number>;
  deliveredSeqs: ReadonlyMap<string, number>;
  allowedThreads: ReadonlySet<number | null> | null;
  mKey: string;
  isMain: boolean;
  includeDelivered: boolean;
  bornAtSeq: number;
}): MsgIndexEntry[] {
  const unread: MsgIndexEntry[] = [];
  const threadKeys: Iterable<number | null> = input.allowedThreads ?? input.indexByThread.keys();
  let threadsWithUnread = 0;
  for (const threadSeq of threadKeys) {
    const entries = input.indexByThread.get(threadSeq);
    if (!entries || entries.length === 0) continue;
    const cKey = cursorKey(input.mKey, threadSeq);
    const stored = input.includeDelivered
      ? (input.cursors.get(cKey) ?? 0)
      : Math.max(input.cursors.get(cKey) ?? 0, input.deliveredSeqs.get(cKey) ?? 0);
    const start = lowerBoundSeq(entries, Math.max(stored, input.bornAtSeq) + 1);
    if (start >= entries.length) continue;
    const beforeLen = unread.length;
    for (let i = start; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (!isEntryRelevantToMember(entry, input.mKey, input.isMain)) continue;
      unread.push(entry);
    }
    if (unread.length > beforeLen) threadsWithUnread += 1;
  }
  if (threadsWithUnread > 1) unread.sort((a, b) => a.seq - b.seq);
  return unread;
}

export function recordMessageReferencedHandles(
  referencedHandles: Set<string>,
  senderLower: string,
  text: string,
): void {
  referencedHandles.add(senderLower);
  if (text.includes("@")) {
    for (const handle of extractMentionTargets(text).handlesLower) {
      referencedHandles.add(handle);
    }
  }
}

const MAX_COALESCED_READ_GAP_BYTES = 4096;
const MAX_COALESCED_READ_CHUNK_BYTES = 2 * 1024 * 1024;

export function readEntriesFromFile(filePath: string, entries: readonly MsgIndexEntry[]): StoredLocalMessage[] {
  if (entries.length === 0 || !fs.existsSync(filePath)) return [];
  const fd = fs.openSync(filePath, "r");
  try {
    const out: StoredLocalMessage[] = [];
    let i = 0;
    while (i < entries.length) {
      const first = entries[i]!;
      const spanStart = first.offset;
      let spanEnd = first.offset + first.length;
      let j = i + 1;
      while (j < entries.length) {
        const next = entries[j]!;
        if (next.offset < spanStart) break;
        const nextEnd = next.offset + next.length;
        const gap = next.offset - spanEnd;
        const newSpanLen = Math.max(spanEnd, nextEnd) - spanStart;
        if (gap > MAX_COALESCED_READ_GAP_BYTES || newSpanLen > MAX_COALESCED_READ_CHUNK_BYTES) break;
        if (nextEnd > spanEnd) spanEnd = nextEnd;
        j += 1;
      }
      const spanLen = spanEnd - spanStart;
      const buf = Buffer.allocUnsafe(spanLen);
      let totalRead = 0;
      while (totalRead < spanLen) {
        const bytesRead = fs.readSync(fd, buf, totalRead, spanLen - totalRead, spanStart + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      for (let k = i; k < j; k += 1) {
        const entry = entries[k]!;
        const relStart = entry.offset - spanStart;
        const relEnd = Math.min(totalRead, relStart + entry.length);
        if (relEnd <= relStart) continue;
        try {
          const parsed = JSON.parse(buf.subarray(relStart, relEnd).toString("utf8")) as StoredLocalMessage;
          if (parsed && typeof parsed.seq === "number" && typeof parsed.text === "string") {
            out.push(parsed);
          }
        } catch {
          // Skip corrupt line rather than breaking history reads.
        }
      }
      i = j;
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
  const indexByThread = new Map<number | null, MsgIndexEntry[]>();
  const referencedHandles = new Set<string>();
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
            const mentions = typeof parsed.text === "string" && parsed.text.includes("@")
              ? extractMentionTargets(parsed.text)
              : null;
            const entry: MsgIndexEntry = {
              seq: parsed.seq,
              threadSeq,
              senderLower,
              senderRole,
              ...(parsed.mainOnly ? { mainOnly: true as const } : {}),
              ...(threadSeq === null && !parsed.mainOnly && mentions?.everyone ? { rootEveryone: true as const } : {}),
              ...(threadSeq === null && !parsed.mainOnly && mentions && mentions.handlesLower.size > 0
                ? { rootMentions: new Set(mentions.handlesLower) }
                : {}),
              offset,
              length: lineBytes.length,
            };
            index.push(entry);
            pushThreadIndexEntry(indexByThread, entry);
            referencedHandles.add(senderLower);
            if (parsed.seq >= nextSeq) nextSeq = parsed.seq + 1;
            if (senderRole === "clone") usedHandles.add(senderNorm.toLowerCase());
            if (mentions) {
              for (const handle of mentions.handlesLower) {
                referencedHandles.add(handle);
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

  return { index, indexByThread, referencedHandles, usedHandles, nextSeq, fileSize: validFileSize, cursors, deliveredSeqs };
}

export function appendJsonlRecord(
  stateDir: string,
  filePath: string,
  currentFileSize: number,
  record: StoredLocalMessage,
  rootTargets?: { everyone: boolean; handlesLower: ReadonlySet<string> },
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
      ...(record.mainOnly ? { mainOnly: true as const } : {}),
      ...(record.threadSeq === null && !record.mainOnly && rootTargets?.everyone
        ? { rootEveryone: true as const }
        : {}),
      ...(record.threadSeq === null && !record.mainOnly && rootTargets && rootTargets.handlesLower.size > 0
        ? { rootMentions: new Set(rootTargets.handlesLower) }
        : {}),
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
): {
  index: MsgIndexEntry[];
  indexByThread: Map<number | null, MsgIndexEntry[]>;
  referencedHandles: Set<string>;
  fileSize: number;
} {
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

  const prevBySeq = new Map(index.map((entry) => [entry.seq, entry]));
  const nextIndex: MsgIndexEntry[] = [];
  const nextIndexByThread = new Map<number | null, MsgIndexEntry[]>();
  const nextReferencedHandles = new Set<string>();
  let offset = 0;
  for (let i = 0; i < keptMessages.length; i += 1) {
    const msg = keptMessages[i]!;
    const buf = serialized[i]!;
    const senderNorm = normalizeHandle(msg.sender);
    const senderRole = inferSenderRole(msg, senderNorm);
    const senderLower = senderRole === "system" ? "@system" : senderNorm.toLowerCase();
    const prev = prevBySeq.get(msg.seq);
    const entry: MsgIndexEntry = {
      seq: msg.seq,
      threadSeq: msg.threadSeq ?? null,
      senderLower,
      senderRole,
      ...(msg.mainOnly ? { mainOnly: true as const } : {}),
      ...(prev?.rootEveryone ? { rootEveryone: true as const } : {}),
      ...(prev?.rootMentions && prev.rootMentions.size > 0 ? { rootMentions: prev.rootMentions } : {}),
      offset,
      length: buf.length - 1, // exclude trailing '\n'
    };
    nextIndex.push(entry);
    pushThreadIndexEntry(nextIndexByThread, entry);
    recordMessageReferencedHandles(nextReferencedHandles, senderLower, msg.text);
    offset += buf.length;
  }
  return { index: nextIndex, indexByThread: nextIndexByThread, referencedHandles: nextReferencedHandles, fileSize: offset };
}

export interface AppendMessageInput {
  senderHandle: string;
  isMain: boolean;
  mainHandle: string;
  threadSeq: number | null;
  text: string;
  attachments?: import("../server/contract.js").AgentAttachmentRef[];
  replyToSeq?: number;
}

export interface AppendMessageResult {
  message: import("../server/contract.js").Message;
  threadSeq: number | null;
  wakeTargets: string[];
  circuitBreakerNotice?: import("../server/contract.js").Message;
}

export type LocalCloneStatus = "idle" | "working";
export interface LocalCloneOverride { backendId: string; model?: string }
export interface LocalCloneRecord {
  handle: string;
  purpose: string;
  status: LocalCloneStatus;
  createdAt: string;
  lastSpokeAt: number;
  recoveredAt?: number;
  deletedAt?: number;
  externalSessionId?: string;
  backendId?: string;
  accountId?: string | null;
  sessionScope?: string;
  override?: LocalCloneOverride;
  ownerDmChannelId?: string;
  ownerDmRef?: string;
}

interface PersistedCloneOverride {
  backendId: string;
  model?: string;
}

export interface PersistedCloneRecord {
  handle: string;
  purpose: string;
  createdAt: string;
  lastSpokeAt?: number;
  recoveredAt?: number;
  deletedAt?: number;
  externalSessionId?: string;
  backendId?: string;
  accountId?: string | null;
  sessionScope?: string;
  override?: PersistedCloneOverride;
  threads?: number[];
  ownerDmChannelId?: string;
  ownerDmRef?: string;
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
      const recoveredAt = typeof rec.recoveredAt === "number" && Number.isFinite(rec.recoveredAt) && rec.recoveredAt > 0
        ? rec.recoveredAt
        : undefined;
      const deletedAt = typeof rec.deletedAt === "number" && Number.isFinite(rec.deletedAt) && rec.deletedAt > 0
        ? rec.deletedAt
        : undefined;
      const externalSessionId = typeof rec.externalSessionId === "string" && rec.externalSessionId.trim().length > 0
        ? rec.externalSessionId.trim()
        : undefined;
      const backendId = typeof rec.backendId === "string" && rec.backendId.trim().length > 0
        ? rec.backendId.trim()
        : undefined;
      const accountId = rec.accountId === null
        ? null
        : typeof rec.accountId === "string" && rec.accountId.trim().length > 0
          ? rec.accountId.trim()
          : undefined;
      const trimStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
      const sessionScope = trimStr(rec.sessionScope);
      const ownerDmChannelId = trimStr(rec.ownerDmChannelId);
      const ownerDmRef = trimStr(rec.ownerDmRef);
      let override: PersistedCloneOverride | undefined;
      if (rec.override && typeof rec.override === "object" && !Array.isArray(rec.override)) {
        const rawOverride = rec.override as Record<string, unknown>;
        const overrideBackend = typeof rawOverride.backendId === "string" && rawOverride.backendId.trim().length > 0
          ? rawOverride.backendId.trim()
          : undefined;
        if (overrideBackend) {
          const overrideModel = typeof rawOverride.model === "string" && rawOverride.model.trim().length > 0
            ? rawOverride.model.trim()
            : undefined;
          override = {
            backendId: overrideBackend,
            ...(overrideModel !== undefined ? { model: overrideModel } : {}),
          };
        }
      }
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
        ...(recoveredAt !== undefined ? { recoveredAt } : {}),
        ...(deletedAt !== undefined ? { deletedAt } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
        ...(backendId ? { backendId } : {}),
        ...(externalSessionId && accountId !== undefined ? { accountId } : {}),
        ...(externalSessionId && sessionScope ? { sessionScope } : {}),
        ...(override ? { override } : {}),
        ...(threads !== undefined ? { threads } : {}),
        ...(ownerDmChannelId ? { ownerDmChannelId } : {}),
        ...(ownerDmRef ? { ownerDmRef } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function applyCloneExternalSession(
  clone: { externalSessionId?: string; backendId?: string; accountId?: string | null; sessionScope?: string },
  externalSessionId: string | null | undefined,
  backendId?: string | null,
  accountId?: string | null,
  sessionScope?: string | null,
): boolean {
  const trimOpt = (v: string | null | undefined) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const nextSession = trimOpt(externalSessionId);
  const nextBackend = backendId !== undefined ? trimOpt(backendId) : (nextSession ? clone.backendId : undefined);
  const nextAccount = nextSession ? (accountId !== undefined ? accountId : clone.accountId) : undefined;
  const nextScope = nextSession
    ? (sessionScope !== undefined ? trimOpt(sessionScope) : clone.sessionScope)
    : undefined;
  if (
    clone.externalSessionId === nextSession
    && clone.backendId === nextBackend
    && clone.accountId === nextAccount
    && clone.sessionScope === nextScope
  ) {
    return false;
  }
  clone.externalSessionId = nextSession;
  clone.backendId = nextBackend;
  clone.accountId = nextAccount;
  clone.sessionScope = nextScope;
  if (nextSession === undefined) delete clone.externalSessionId;
  if (nextBackend === undefined) delete clone.backendId;
  if (nextAccount === undefined) delete clone.accountId;
  if (nextScope === undefined) delete clone.sessionScope;
  return true;
}

function writeJsonArrayAtomic(
  stateDir: string,
  filePath: string,
  items: readonly unknown[],
): void {
  if (items.length === 0) {
    try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
    return;
  }
  fs.mkdirSync(stateDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(items), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export function savePersistedClones(
  stateDir: string,
  filePath: string,
  clones: readonly PersistedCloneRecord[],
): void {
  writeJsonArrayAtomic(stateDir, filePath, clones);
}

const PENDING_OWNER_DM_DELETES_SUFFIX = ".pending-dm-deletes.json";
const MAX_PENDING_OWNER_DM_DELETES = 64;

export function pendingOwnerDmDeletesFilePath(stateDir: string, agentId: string): string {
  return path.join(stateDir, `${sanitizeAgentId(agentId)}${PENDING_OWNER_DM_DELETES_SUFFIX}`);
}

export function loadPendingOwnerDmDeletes(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out.length > MAX_PENDING_OWNER_DM_DELETES ? out.slice(-MAX_PENDING_OWNER_DM_DELETES) : out;
  } catch {
    return [];
  }
}

function savePendingOwnerDmDeletes(
  stateDir: string,
  filePath: string,
  channelIds: readonly string[],
): void {
  const bounded = channelIds.length > MAX_PENDING_OWNER_DM_DELETES
    ? channelIds.slice(-MAX_PENDING_OWNER_DM_DELETES)
    : channelIds;
  writeJsonArrayAtomic(stateDir, filePath, bounded);
}

export function mutatePendingOwnerDmDeletes(
  stateDir: string,
  agentId: string,
  channelId: string,
  mode: "add" | "remove",
): void {
  const id = channelId.trim();
  if (!id) return;
  const filePath = pendingOwnerDmDeletesFilePath(stateDir, agentId);
  const current = loadPendingOwnerDmDeletes(filePath);
  if (mode === "add") {
    if (!current.includes(id)) savePendingOwnerDmDeletes(stateDir, filePath, [...current, id]);
    return;
  }
  const next = current.filter((item) => item !== id);
  if (next.length !== current.length) savePendingOwnerDmDeletes(stateDir, filePath, next);
}

export function checkLocalAlignmentInIndex(input: {
  indexByThread: ReadonlyMap<number | null, MsgIndexEntry[]>;
  cursors: ReadonlyMap<string, number>;
  allowedThreads: ReadonlySet<number | null> | null;
  mKey: string;
  isMain: boolean;
  bornAtSeq: number;
  threadSeq: number | null;
  channelBase: string;
}): LocalAlignmentCheck {
  const channel = formatLocalChannelRef(input.threadSeq, input.channelBase);
  // Clones only align on threads they participate in (matches pullInbox thread scoping, preventing 409 deadlock).
  if (!input.isMain && !input.allowedThreads?.has(input.threadSeq)) {
    return { blocked: false, unreadCount: 0, channel };
  }
  const lastRead = Math.max(input.cursors.get(cursorKey(input.mKey, input.threadSeq)) ?? 0, input.bornAtSeq);
  const entries = input.indexByThread.get(input.threadSeq);
  let unreadCount = 0;
  let latestSeq = 0;
  if (entries && entries.length > 0) {
    const start = lowerBoundSeq(entries, lastRead + 1);
    for (let i = start; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (!isEntryRelevantToMember(entry, input.mKey, input.isMain)) continue;
      unreadCount += 1;
      if (entry.seq > latestSeq) latestSeq = entry.seq;
    }
  }
  if (unreadCount === 0) return { blocked: false, unreadCount: 0, channel };
  return { blocked: true, unreadCount, latestMsgRef: `${channel}#${latestSeq}`, channel };
}

export function selectLocalUnreadBatch(params: {
  filePath: string;
  unread: readonly MsgIndexEntry[];
  localLimit: number;
  maxBytes: number;
  channelBase: string;
  cloudNotice?: { channel: string; seq: number; time: string };
}): {
  batch: MsgIndexEntry[];
  messages: Message[];
  oversizedSingle: boolean;
  cloudIncluded: boolean;
} {
  const candidates: MsgIndexEntry[] = [];
  let rawBytes = 0;
  for (const entry of params.unread) {
    if (candidates.length >= params.localLimit || (candidates.length > 0 && rawBytes > params.maxBytes * 2)) break;
    candidates.push(entry);
    rawBytes += entry.length;
  }
  const rowsBySeq = new Map(
    readEntriesFromFile(params.filePath, candidates).map((row) => [row.seq, row] as const),
  );
  const alignedEntries: MsgIndexEntry[] = [];
  const alignedMessages: Message[] = [];
  for (const entry of candidates) {
    const row = rowsBySeq.get(entry.seq);
    if (!row) continue;
    alignedEntries.push(entry);
    alignedMessages.push(toWireMessage(row, params.channelBase));
  }
  const cloudMsg: Message | undefined = params.cloudNotice
    ? {
        seq: `#${params.cloudNotice.seq}`,
        channel: params.cloudNotice.channel,
        sender: "@system",
        time: params.cloudNotice.time,
        content: {
          text:
            `New unread in ${params.cloudNotice.channel} (up to #${params.cloudNotice.seq}). `
            + "Run `alook inbox pull` to read.",
        },
      }
    : undefined;
  const selected = selectInlinedUnreadBatch(alignedEntries, alignedMessages, params.maxBytes, cloudMsg);
  return {
    batch: selected.batch,
    messages: selected.messages,
    oversizedSingle: selected.oversizedSingle,
    cloudIncluded: selected.trailingIncluded,
  };
}

export function listPendingOwnerDmDeleteAgents(stateDir: string): string[] {
  if (!fs.existsSync(stateDir)) return [];
  try {
    const agents: string[] = [];
    for (const entry of fs.readdirSync(stateDir)) {
      if (!entry.endsWith(PENDING_OWNER_DM_DELETES_SUFFIX)) continue;
      const agentId = entry.slice(0, -PENDING_OWNER_DM_DELETES_SUFFIX.length);
      if (agentId) agents.push(agentId);
    }
    return agents;
  } catch {
    return [];
  }
}
