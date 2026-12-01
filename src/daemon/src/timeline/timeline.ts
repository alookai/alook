/**
 * Context timeline — per-agent, per-day JSONL append-log.
 *
 * Layout: `<timelineDir>/YYYY-MM-DD.jsonl`, one `ContextTimelineEntry` per line.
 * `timelineDir` is `<agentWorkdir>/.context_timeline`. Writes are guarded by a
 * per-file lock (see `filelock.ts`) so concurrent runners can't corrupt a day
 * file. This is a pure daily log — it does NOT drive steering; it only records
 * turns and answers latest-session-id lookups for cross-restart resume.
 *
 * `now` is injectable everywhere a timestamp/clock is needed so callers/tests are
 * deterministic — this module never calls `Date.now()`/`new Date()` implicitly
 * except behind the default param.
 */
import * as fs from "node:fs";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { acquireLock, releaseLock, lockPathFor } from "./filelock.js";
import type { ContextTimelineEntry, SystemEntryType } from "./types.js";
import type { Message } from "../server/contract.js";
import { localISOString } from "../util/localTime.js";

export { localISOString };

export const TIMELINE_MAX_AGENT_RESPONSES = 5;
export const TIMELINE_MAX_BYTES = 1_048_576;
export const TIMELINE_READ_CHUNK_BYTES = 65_536;
const DATE_FILENAME_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const RESUME_CONTROL_FILENAME = ".resume-control.json";
const RESUME_CONTROL_MAX_BYTES = 4_096;
const MAX_PENDING_IDLE_RESET_EVENTS = 32;

export interface ResumeControlState {
  version: 1;
  attemptedSessionId: string | null;
  fencedSessionId: string | null;
  fullBarrier: "reset_session" | "nap" | null;
  /** Stable completions committed atomically with their idle-reset barrier. */
  pendingIdleResetEvents: Array<{ eventId: string; occurredAt: string }>;
}

export type ResumeControlReadResult =
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "state"; state: ResumeControlState };

const EMPTY_RESUME_CONTROL: ResumeControlState = {
  version: 1,
  attemptedSessionId: null,
  fencedSessionId: null,
  fullBarrier: null,
  pendingIdleResetEvents: [],
};

interface TimelineLine {
  text: string;
  bytes: number;
  entry: ContextTimelineEntry;
  barrier: boolean;
}

/** Process-local exact-row identity. Never persisted in the timeline schema. */
export interface TimelineEntryHandle {
  readonly filename: string;
  readonly fileGeneration: string;
  readonly rowOrdinal: number;
  readonly expectedHash: string;
}

/** Remaps every row from one recorder-owned atomic file rewrite to the next. */
export interface TimelineFileRewrite {
  readonly filename: string;
  readonly previousFileGeneration: string | null;
  readonly fileGeneration: string;
  readonly previousRowHashes: readonly string[];
  readonly rowOrdinals: readonly (number | null)[];
  readonly rowHashes: readonly string[];
}

export type TimelineTrackedWriteResult =
  | { readonly status: "written"; readonly rewrite: TimelineFileRewrite; readonly handle?: TimelineEntryHandle }
  | {
      readonly status: "rejected";
      readonly reason: "unsafe" | "lock" | "missing" | "generation" | "ordinal" | "hash" | "system" | "oversized" | "write" | "evicted";
    };

function isBarrier(entry: ContextTimelineEntry): boolean {
  return entry.system !== undefined && entry.system.type !== "commit";
}

function canonicalTimelineEntry(value: unknown): ContextTimelineEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<ContextTimelineEntry>;
  if (entry.system) {
    if (
      (
        entry.system.type !== "commit"
        && entry.system.type !== "reset_session"
        && entry.system.type !== "nap"
        && entry.system.type !== "stall_recovery_attempt"
        && entry.system.type !== "stall_recovery_clear"
        && entry.system.type !== "stall_recovery"
      )
      || (entry.system.type === "commit" && (!Number.isSafeInteger(entry.system.no) || entry.system.no! < 0))
      || typeof entry.system.time !== "string"
      || (
        entry.system.backend_session_id !== undefined
        && typeof entry.system.backend_session_id !== "string"
      )
    ) return null;
    return createSystemEntry(
      entry.system.type,
      entry.system.time,
      entry.system.backend_session_id,
      entry.system.no,
    );
  }
  if (entry.session_id !== null && typeof entry.session_id !== "string") return null;
  if (entry.provider !== null && typeof entry.provider !== "string") return null;
  if (!Array.isArray(entry.messages) || !Array.isArray(entry.agent_responses)) return null;
  if (!entry.agent_responses.every((response) => typeof response === "string")) return null;
  return {
    session_id: entry.session_id,
    messages: entry.messages,
    agent_responses: entry.agent_responses.slice(-TIMELINE_MAX_AGENT_RESPONSES),
    provider: entry.provider,
  };
}

function timelineLine(entry: ContextTimelineEntry): TimelineLine | null {
  const boundedEntry = entry.system
    ? createSystemEntry(entry.system.type, entry.system.time, entry.system.backend_session_id, entry.system.no)
    : { ...entry, agent_responses: entry.agent_responses.slice(-TIMELINE_MAX_AGENT_RESPONSES) };
  const text = JSON.stringify(boundedEntry);
  const bytes = Buffer.byteLength(text, "utf8") + 1;
  if (bytes > TIMELINE_MAX_BYTES) return null;
  return { text, bytes, entry: boundedEntry, barrier: isBarrier(boundedEntry) };
}

interface CachedTimelineFile {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  totalBytes: number;
  lines: TimelineLine[];
  rowHashes: string[];
  contentHash: Hash;
  contentDigestHex: string;
  fileGeneration: string;
}

const TIMELINE_CACHE_MAX_ENTRIES = 64;
const timelineCache = new Map<string, CachedTimelineFile>();

function setCachedTimeline(filePath: string, entry: CachedTimelineFile): void {
  timelineCache.delete(filePath);
  timelineCache.set(filePath, entry);
  if (timelineCache.size > TIMELINE_CACHE_MAX_ENTRIES) {
    const oldestKey = timelineCache.keys().next().value;
    if (oldestKey !== undefined) timelineCache.delete(oldestKey);
  }
}

function verifyTimelineContentDigest(
  filePath: string,
  expectedStat: fs.BigIntStats,
  expectedDigestHex: string,
): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (
      !fdStat.isFile()
      || fdStat.dev !== expectedStat.dev
      || fdStat.ino !== expectedStat.ino
      || fdStat.size !== expectedStat.size
      || fdStat.mtimeNs !== expectedStat.mtimeNs
      || fdStat.ctimeNs !== expectedStat.ctimeNs
    ) {
      return false;
    }
    const expectedBytes = Number(fdStat.size);
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > TIMELINE_MAX_BYTES) {
      return false;
    }
    const digest = createHash("sha256");
    if (expectedBytes > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(expectedBytes, 65_536));
      let totalRead = 0;
      while (true) {
        const count = fs.readSync(fd, chunk, 0, chunk.length, totalRead);
        if (count <= 0) break;
        totalRead += count;
        if (totalRead > expectedBytes) return false;
        digest.update(chunk.subarray(0, count));
      }
      if (totalRead !== expectedBytes) return false;
    }
    return digest.digest("hex") === expectedDigestHex;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
  }
}

function getCachedTimeline(filePath: string, stat: fs.BigIntStats): CachedTimelineFile | null {
  const cached = timelineCache.get(filePath);
  if (!cached) return null;
  if (
    cached.dev === stat.dev
    && cached.ino === stat.ino
    && cached.size === stat.size
    && cached.mtimeNs === stat.mtimeNs
    && cached.ctimeNs === stat.ctimeNs
    && verifyTimelineContentDigest(filePath, stat, cached.contentDigestHex)
  ) {
    return cached;
  }
  timelineCache.delete(filePath);
  return null;
}

function timelineRowHash(line: TimelineLine): string {
  return createHash("sha256").update(line.text, "utf8").digest("hex");
}

function createContentHash(lines: readonly TimelineLine[]): Hash {
  const digest = createHash("sha256");
  for (const line of lines) digest.update(line.text, "utf8").update("\n");
  return digest;
}

function fileGenerationFromStat(stat: fs.BigIntStats, contentDigestHex: string): string {
  return createHash("sha256")
    .update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`)
    .update(contentDigestHex)
    .digest("hex");
}

function timelineFileGeneration(filePath: string, lines: readonly TimelineLine[]): string | null {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile()) return null;
    return fileGenerationFromStat(stat, createContentHash(lines).digest("hex"));
  } catch {
    return null;
  }
}

export function refreshTimelineEntryHandle(
  handle: TimelineEntryHandle,
  rewrite: TimelineFileRewrite,
): TimelineEntryHandle | null {
  if (handle.filename !== rewrite.filename) return handle;
  if (handle.fileGeneration !== rewrite.previousFileGeneration) return null;
  if (rewrite.previousRowHashes[handle.rowOrdinal] !== handle.expectedHash) return null;
  const rowOrdinal = rewrite.rowOrdinals[handle.rowOrdinal];
  if (rowOrdinal === null || rowOrdinal === undefined) return null;
  const expectedHash = rewrite.rowHashes[rowOrdinal];
  if (!expectedHash) return null;
  return {
    filename: handle.filename,
    fileGeneration: rewrite.fileGeneration,
    rowOrdinal,
    expectedHash,
  };
}

function compactLines(input: readonly TimelineLine[]): TimelineLine[] {
  let head = 0;
  let bytes = input.reduce((total, line) => total + line.bytes, 0);
  let latestEvictedBarrier: TimelineLine | null = null;
  while (bytes > TIMELINE_MAX_BYTES && head < input.length) {
    const removed = input[head++]!;
    bytes -= removed.bytes;
    if (removed.barrier) latestEvictedBarrier = removed;
  }
  let suffix = input.slice(head);
  if (!suffix.some((line) => line.barrier) && latestEvictedBarrier) {
    let suffixHead = 0;
    while (latestEvictedBarrier.bytes + bytes > TIMELINE_MAX_BYTES && suffixHead < suffix.length) {
      bytes -= suffix[suffixHead++]!.bytes;
    }
    suffix = [latestEvictedBarrier, ...suffix.slice(suffixHead)];
  }
  return suffix;
}

function isRealDirectory(path: string): boolean {
  try {
    return fs.lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

type TimelineDirectoryState = "safe" | "missing" | "unsafe";

function timelineDirectoryState(timelineDir: string): TimelineDirectoryState {
  if (!isRealDirectory(dirname(timelineDir))) return "unsafe";
  try {
    return fs.lstatSync(timelineDir).isDirectory() ? "safe" : "unsafe";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe";
  }
}

export function prepareTimelineDirectory(timelineDir: string): boolean {
  const state = timelineDirectoryState(timelineDir);
  if (state === "safe") return true;
  if (state === "unsafe") return false;
  try {
    fs.mkdirSync(timelineDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  return timelineDirectoryState(timelineDir) === "safe";
}

interface ScannedTimelineFile {
  lines: TimelineLine[];
  totalBytes: number;
  clean: boolean;
  stat: fs.BigIntStats | null;
}

function scanTimelineFileWithStatus(filePath: string): ScannedTimelineFile | null {
  let source: fs.BigIntStats;
  try {
    source = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { lines: [], totalBytes: 0, clean: true, stat: null }
      : null;
  }
  if (!source.isFile()) return null;

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;

    const chunk = Buffer.allocUnsafe(TIMELINE_READ_CHUNK_BYTES);
    const newest: TimelineLine[] = [];
    let retainedBytes = 0;
    let overflowed = false;
    let suffixHasBarrier = false;
    let latestEvictedBarrier: TimelineLine | null = null;
    let parts: Buffer[] = [];
    let partBytes = 0;
    let oversized = false;
    let stop = false;
    let discardIncompleteTail = false;
    let dirty = false;

    if (stat.size > 0) {
      const last = Buffer.allocUnsafe(1);
      fs.readSync(fd, last, 0, 1, stat.size - 1);
      discardIncompleteTail = last[0] !== 10;
      if (discardIncompleteTail) dirty = true;
    }

    const resetPhysicalLine = (): void => {
      parts = [];
      partBytes = 0;
      oversized = false;
    };
    const addPart = (part: Buffer): void => {
      if (oversized) return;
      if (partBytes + part.length > TIMELINE_MAX_BYTES) {
        parts = [];
        partBytes = 0;
        oversized = true;
        dirty = true;
        return;
      }
      if (part.length > 0) parts.push(Buffer.from(part));
      partBytes += part.length;
    };
    const retain = (line: TimelineLine): void => {
      if (!overflowed && retainedBytes + line.bytes <= TIMELINE_MAX_BYTES) {
        newest.push(line);
        retainedBytes += line.bytes;
        if (line.barrier) suffixHasBarrier = true;
        return;
      }
      overflowed = true;
      dirty = true;
      if (suffixHasBarrier) {
        stop = true;
      } else if (line.barrier) {
        latestEvictedBarrier = line;
        stop = true;
      }
    };
    const finishPhysicalLine = (part: Buffer): void => {
      addPart(part);
      if (discardIncompleteTail) {
        discardIncompleteTail = false;
        resetPhysicalLine();
        return;
      }
      if (!oversized && partBytes > 0) {
        let physical = Buffer.concat([...parts].reverse(), partBytes);
        if (physical[physical.length - 1] === 13) {
          physical = physical.subarray(0, -1);
          dirty = true;
        }
        if (physical.length > 0) {
          try {
            const raw = physical.toString("utf8");
            const entry = canonicalTimelineEntry(JSON.parse(raw));
            const line = entry ? timelineLine(entry) : null;
            if (line) {
              if (line.text !== raw) dirty = true;
              retain(line);
            } else {
              dirty = true;
            }
          } catch {
            dirty = true;
          }
        } else {
          dirty = true;
        }
      } else if (partBytes === 0 && !oversized) {
        dirty = true;
      }
      resetPhysicalLine();
    };

    let position = stat.size;
    while (position > 0 && !stop) {
      const start = Math.max(0, position - chunk.length);
      const requested = position - start;
      let count = 0;
      while (count < requested) {
        const read = fs.readSync(fd, chunk, count, requested - count, start + count);
        if (read <= 0) break;
        count += read;
      }
      if (count !== requested) return null;
      let segmentEnd = count;
      for (let index = count - 1; index >= 0; index--) {
        if (chunk[index] !== 10) continue;
        finishPhysicalLine(chunk.subarray(index + 1, segmentEnd));
        segmentEnd = index;
        if (stop) break;
      }
      if (!stop && segmentEnd > 0) addPart(chunk.subarray(0, segmentEnd));
      position = start;
    }
    if (!stop && position === 0 && (parts.length > 0 || oversized) && !discardIncompleteTail) {
      finishPhysicalLine(Buffer.alloc(0));
    }

    const sentinel = latestEvictedBarrier as TimelineLine | null;
    if (sentinel && !suffixHasBarrier) {
      while (newest.length > 0 && sentinel.bytes + retainedBytes > TIMELINE_MAX_BYTES) {
        retainedBytes -= newest.pop()!.bytes;
      }
    }
    const chronological = newest.reverse();
    const lines = sentinel && !suffixHasBarrier
      ? [sentinel, ...chronological]
      : chronological;
    const totalBytes = sentinel && !suffixHasBarrier
      ? sentinel.bytes + retainedBytes
      : retainedBytes;
    const clean = !dirty && !overflowed && Number(source.size) === totalBytes;
    return { lines, totalBytes, clean, stat: source };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
  }
}

function scanTimelineFile(filePath: string): TimelineLine[] | null {
  return scanTimelineFileWithStatus(filePath)?.lines ?? null;
}

function atomicReplaceTimeline(filePath: string, lines: readonly TimelineLine[]): boolean {
  const tempPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    const body = lines.map((line) => line.text).join("\n") + (lines.length > 0 ? "\n" : "");
    fs.writeFileSync(fd, body, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, filePath);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
    try { fs.unlinkSync(tempPath); } catch {  }
  }
}

function appendSingleTimelineLine(filePath: string, line: TimelineLine): fs.BigIntStats | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    const payload = Buffer.from(line.text + "\n", "utf8");
    let written = 0;
    while (written < payload.length) {
      const count = fs.writeSync(fd, payload, written, payload.length - written);
      if (count <= 0) return null;
      written += count;
    }
    fs.closeSync(fd);
    fd = null;
    const nextStat = fs.lstatSync(filePath, { bigint: true });
    return nextStat.isFile() ? nextStat : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
  }
}

function writeTrackedTimeline(
  filePath: string,
  filename: string,
  existing: readonly TimelineLine[],
  input: readonly TimelineLine[],
  required: TimelineLine,
  replacement?: { oldOrdinal: number; line: TimelineLine },
  previousCache?: { fileGeneration: string | null; rowHashes: readonly string[] },
): TimelineTrackedWriteResult {
  const previousFileGeneration = previousCache ? previousCache.fileGeneration : timelineFileGeneration(filePath, existing);
  const previousRowHashes = previousCache ? previousCache.rowHashes : existing.map(timelineRowHash);
  const compacted = compactLines(input);
  const targetOrdinal = compacted.indexOf(required);
  if (targetOrdinal < 0) return { status: "rejected", reason: "evicted" };
  if (!atomicReplaceTimeline(filePath, compacted)) {
    timelineCache.delete(filePath);
    return { status: "rejected", reason: "write" };
  }
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile()) {
      timelineCache.delete(filePath);
      return { status: "rejected", reason: "write" };
    }
  } catch {
    timelineCache.delete(filePath);
    return { status: "rejected", reason: "write" };
  }
  const contentHash = createContentHash(compacted);
  const contentDigestHex = contentHash.copy().digest("hex");
  const fileGeneration = fileGenerationFromStat(stat, contentDigestHex);
  const rowHashes = compacted.map((line) => {
    if (previousCache) {
      const prevIdx = existing.indexOf(line);
      if (prevIdx >= 0 && previousRowHashes[prevIdx]) return previousRowHashes[prevIdx]!;
    }
    return timelineRowHash(line);
  });
  const totalBytes = compacted.reduce((total, line) => total + line.bytes, 0);
  setCachedTimeline(filePath, {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    totalBytes,
    lines: [...compacted],
    rowHashes,
    contentHash,
    contentDigestHex,
    fileGeneration,
  });
  const rowOrdinals = existing.map((line, oldOrdinal) => {
    if (replacement?.oldOrdinal === oldOrdinal) return compacted.indexOf(replacement.line);
    const nextOrdinal = compacted.indexOf(line);
    return nextOrdinal < 0 ? null : nextOrdinal;
  });
  const rewrite: TimelineFileRewrite = {
    filename,
    previousFileGeneration,
    fileGeneration,
    previousRowHashes,
    rowOrdinals,
    rowHashes,
  };
  return {
    status: "written",
    rewrite,
    handle: {
      filename,
      fileGeneration,
      rowOrdinal: targetOrdinal,
      expectedHash: rowHashes[targetOrdinal]!,
    },
  };
}

export function filenameForDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}.jsonl`;
}

export function recentFilenames(maxDays: number, now: Date): string[] {
  const out: string[] = [];
  for (let i = 0; i < maxDays; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    out.push(filenameForDate(d));
  }
  return out;
}

function readJsonl(filePath: string): ContextTimelineEntry[] {
  return scanTimelineFile(filePath)?.map((line) => line.entry) ?? [];
}

export interface ReadRecentOptions {
  /** How many days back to scan (default 7). */
  maxDays?: number;
  /** Injectable clock. */
  now?: Date;
}

/**
 * Read recent timeline rows across the last `maxDays` day files, in TIME ORDER
 * (oldest first). Entries carry no datetime field — ordering comes from the day
 * filename (date) and append order within each file. This is the input the pure
 * resume helper consumes; it does NOT read files itself.
 */
export function readRecentEntries(timelineDir: string, opts: ReadRecentOptions = {}): ContextTimelineEntry[] {
  if (timelineDirectoryState(timelineDir) !== "safe") return [];
  const now = opts.now ?? new Date();
  const maxDays = opts.maxDays ?? 7;

  const filenames = recentFilenames(maxDays, now).reverse();
  const entries: ContextTimelineEntry[] = [];
  for (const filename of filenames) {
    entries.push(...readJsonl(join(timelineDir, filename)));
  }
  return entries;
}

/** Latest durable resume-control row across the complete retained timeline. */
function validPendingIdleResetEvents(value: unknown): value is ResumeControlState["pendingIdleResetEvents"] {
  return Array.isArray(value) && value.length <= MAX_PENDING_IDLE_RESET_EVENTS
    && value.every((event) => event && typeof event === "object"
      && typeof event.eventId === "string" && event.eventId.length >= 1 && event.eventId.length <= 128
      && typeof event.occurredAt === "string"
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.occurredAt)
      && Number.isFinite(Date.parse(event.occurredAt)))
    && new Set(value.map((event) => event.eventId)).size === value.length;
}

export function readResumeControlState(timelineDir: string): ResumeControlReadResult {
  if (timelineDirectoryState(timelineDir) !== "safe") return { kind: "missing" };
  const filePath = join(timelineDir, RESUME_CONTROL_FILENAME);
  let source: fs.Stats;
  try {
    source = fs.lstatSync(filePath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "invalid" };
  }
  if (!source.isFile() || source.size <= 0 || source.size > RESUME_CONTROL_MAX_BYTES) {
    return { kind: "invalid" };
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > RESUME_CONTROL_MAX_BYTES) {
      return { kind: "invalid" };
    }
    const bounded = Buffer.allocUnsafe(stat.size + 1);
    let bytesRead = 0;
    while (bytesRead < bounded.length) {
      const count = fs.readSync(fd, bounded, bytesRead, bounded.length - bytesRead, bytesRead);
      if (count <= 0) break;
      bytesRead += count;
    }
    if (bytesRead !== stat.size) return { kind: "invalid" };
    const raw = bounded.subarray(0, bytesRead).toString("utf8");
    const value = JSON.parse(raw) as Partial<ResumeControlState>;
    const validSessionId = (candidate: unknown): candidate is string | null =>
      candidate === null || (typeof candidate === "string" && candidate.length > 0 && candidate.length <= 512);
    const pendingIdleResetEvents = value.pendingIdleResetEvents === undefined
      ? []
      : value.pendingIdleResetEvents;
    if (
      value.version !== 1
      || !validSessionId(value.attemptedSessionId)
      || !validSessionId(value.fencedSessionId)
      || !validPendingIdleResetEvents(pendingIdleResetEvents)
      || (
        value.fullBarrier !== null
        && value.fullBarrier !== "reset_session"
        && value.fullBarrier !== "nap"
      )
    ) return { kind: "invalid" };
    return {
      kind: "state",
      state: {
        version: 1,
        attemptedSessionId: value.attemptedSessionId,
        fencedSessionId: value.fencedSessionId,
        fullBarrier: value.fullBarrier,
        pendingIdleResetEvents,
      },
    };
  } catch {
    return { kind: "invalid" };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {  }
    }
  }
}

export function updateResumeControlState(
  timelineDir: string,
  update: (state: ResumeControlState) => ResumeControlState,
): boolean {
  if (timelineDirectoryState(timelineDir) !== "safe") return false;
  const lockPath = lockPathFor(timelineDir, RESUME_CONTROL_FILENAME);
  if (!acquireLock(lockPath)) return false;
  try {
    const current = readResumeControlState(timelineDir);
    const base = current.kind === "state" ? current.state : EMPTY_RESUME_CONTROL;
    const next = update({ ...base });
    if (!validPendingIdleResetEvents(next.pendingIdleResetEvents)) return false;
    const canonical: ResumeControlState = {
      version: 1,
      attemptedSessionId: next.attemptedSessionId,
      fencedSessionId: next.fencedSessionId,
      fullBarrier: next.fullBarrier,
      pendingIdleResetEvents: next.pendingIdleResetEvents,
    };
    const body = JSON.stringify(canonical) + "\n";
    if (Buffer.byteLength(body, "utf8") > RESUME_CONTROL_MAX_BYTES) return false;
    const filePath = join(timelineDir, RESUME_CONTROL_FILENAME);
    const tempPath = join(
      timelineDir,
      `.${RESUME_CONTROL_FILENAME}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = fs.openSync(tempPath, "wx", 0o600);
      fs.writeFileSync(fd, body, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tempPath, filePath);
      return true;
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {  }
      }
      try { fs.unlinkSync(tempPath); } catch {  }
    }
  } catch {
    return false;
  } finally {
    releaseLock(lockPath);
  }
}

function appendToCleanTimeline(
  filePath: string,
  filename: string,
  previous: {
    lines: readonly TimelineLine[];
    totalBytes: number;
    rowHashes: readonly string[];
    contentHash: Hash;
    fileGeneration: string;
  },
  required: TimelineLine,
): TimelineTrackedWriteResult {
  const nextStat = appendSingleTimelineLine(filePath, required);
  if (!nextStat) {
    timelineCache.delete(filePath);
    return { status: "rejected", reason: "write" };
  }
  const newRowHash = timelineRowHash(required);
  const nextContentHash = previous.contentHash.copy().update(required.text, "utf8").update("\n");
  const contentDigestHex = nextContentHash.copy().digest("hex");
  const fileGeneration = fileGenerationFromStat(nextStat, contentDigestHex);
  const nextLines = [...previous.lines, required];
  const nextRowHashes = [...previous.rowHashes, newRowHash];
  const targetOrdinal = nextLines.length - 1;
  setCachedTimeline(filePath, {
    dev: nextStat.dev,
    ino: nextStat.ino,
    size: nextStat.size,
    mtimeNs: nextStat.mtimeNs,
    ctimeNs: nextStat.ctimeNs,
    totalBytes: previous.totalBytes + required.bytes,
    lines: nextLines,
    rowHashes: nextRowHashes,
    contentHash: nextContentHash,
    contentDigestHex,
    fileGeneration,
  });
  const rewrite: TimelineFileRewrite = {
    filename,
    previousFileGeneration: previous.fileGeneration,
    fileGeneration,
    previousRowHashes: previous.rowHashes,
    rowOrdinals: previous.lines.map((_, index) => index),
    rowHashes: nextRowHashes,
  };
  return {
    status: "written",
    rewrite,
    handle: {
      filename,
      fileGeneration,
      rowOrdinal: targetOrdinal,
      expectedHash: newRowHash,
    },
  };
}

export function appendTrackedEntry(
  timelineDir: string,
  entry: ContextTimelineEntry,
  now: Date = new Date(),
): TimelineTrackedWriteResult {
  if (timelineDirectoryState(timelineDir) !== "safe") return { status: "rejected", reason: "unsafe" };
  const filename = filenameForDate(now);
  const filePath = join(timelineDir, filename);
  const lockPath = lockPathFor(timelineDir, filename);
  try {
    if (!acquireLock(lockPath)) return { status: "rejected", reason: "lock" };
  } catch {
    return { status: "rejected", reason: "write" };
  }
  try {
    const required = timelineLine(entry);
    if (!required) return { status: "rejected", reason: "oversized" };

    let stat: fs.BigIntStats | null = null;
    try {
      stat = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        timelineCache.delete(filePath);
        return { status: "rejected", reason: "unsafe" };
      }
    }
    if (stat && !stat.isFile()) {
      timelineCache.delete(filePath);
      return { status: "rejected", reason: "unsafe" };
    }
    if (!stat) {
      timelineCache.delete(filePath);
      return writeTrackedTimeline(filePath, filename, [], [required], required, undefined, {
        fileGeneration: null,
        rowHashes: [],
      });
    }

    const cached = getCachedTimeline(filePath, stat);
    if (cached) {
      if (cached.totalBytes + required.bytes <= TIMELINE_MAX_BYTES) {
        return appendToCleanTimeline(filePath, filename, cached, required);
      }
      return writeTrackedTimeline(
        filePath,
        filename,
        cached.lines,
        [...cached.lines, required],
        required,
        undefined,
        cached,
      );
    }

    const scanned = scanTimelineFileWithStatus(filePath);
    if (!scanned) {
      timelineCache.delete(filePath);
      return { status: "rejected", reason: "unsafe" };
    }
    if (scanned.clean && scanned.stat && scanned.totalBytes + required.bytes <= TIMELINE_MAX_BYTES) {
      const contentHash = createContentHash(scanned.lines);
      const fileGeneration = fileGenerationFromStat(scanned.stat, contentHash.copy().digest("hex"));
      const rowHashes = scanned.lines.map(timelineRowHash);
      return appendToCleanTimeline(
        filePath,
        filename,
        {
          lines: scanned.lines,
          totalBytes: scanned.totalBytes,
          rowHashes,
          contentHash,
          fileGeneration,
        },
        required,
      );
    }
    return writeTrackedTimeline(filePath, filename, scanned.lines, [...scanned.lines, required], required);
  } catch {
    timelineCache.delete(filePath);
    return { status: "rejected", reason: "write" };
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * Rewrite only the exact captured row. Generation, ordinal, and row hash must
 * all match under the captured file's lock; there is deliberately no latest-row
 * fallback.
 */
export function updateTrackedEntry(
  timelineDir: string,
  handle: TimelineEntryHandle,
  update: (entry: ContextTimelineEntry) => ContextTimelineEntry,
): TimelineTrackedWriteResult {
  if (timelineDirectoryState(timelineDir) !== "safe") return { status: "rejected", reason: "unsafe" };
  if (!DATE_FILENAME_PATTERN.test(handle.filename) || basename(handle.filename) !== handle.filename) {
    return { status: "rejected", reason: "unsafe" };
  }
  const filePath = join(timelineDir, handle.filename);
  const lockPath = lockPathFor(timelineDir, handle.filename);
  try {
    if (!acquireLock(lockPath)) return { status: "rejected", reason: "lock" };
  } catch {
    return { status: "rejected", reason: "write" };
  }
  try {
    let stat: fs.BigIntStats | null = null;
    try {
      stat = fs.lstatSync(filePath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        timelineCache.delete(filePath);
        return { status: "rejected", reason: "missing" };
      }
      timelineCache.delete(filePath);
      return { status: "rejected", reason: "unsafe" };
    }
    if (!stat.isFile()) {
      timelineCache.delete(filePath);
      return { status: "rejected", reason: "unsafe" };
    }

    const cached = getCachedTimeline(filePath, stat);
    const existing = cached ? cached.lines : scanTimelineFile(filePath);
    if (!existing) return { status: "rejected", reason: "unsafe" };
    if (existing.length === 0) return { status: "rejected", reason: "missing" };
    const generation = cached ? cached.fileGeneration : timelineFileGeneration(filePath, existing);
    if (!generation || generation !== handle.fileGeneration) {
      return { status: "rejected", reason: "generation" };
    }
    const captured = existing[handle.rowOrdinal];
    if (!captured) return { status: "rejected", reason: "ordinal" };
    const capturedHash = cached ? cached.rowHashes[handle.rowOrdinal] : timelineRowHash(captured);
    if (capturedHash !== handle.expectedHash) {
      return { status: "rejected", reason: "hash" };
    }
    if (captured.entry.system) return { status: "rejected", reason: "system" };
    const nextEntry = update({
      ...captured.entry,
      messages: [...captured.entry.messages],
      agent_responses: [...captured.entry.agent_responses],
    });
    const replacement = timelineLine(nextEntry);
    if (!replacement) return { status: "rejected", reason: "oversized" };
    const input = [...existing];
    input[handle.rowOrdinal] = replacement;
    return writeTrackedTimeline(
      filePath,
      handle.filename,
      existing,
      input,
      replacement,
      { oldOrdinal: handle.rowOrdinal, line: replacement },
      cached ?? undefined,
    );
  } catch {
    return { status: "rejected", reason: "write" };
  } finally {
    releaseLock(lockPath);
  }
}

export interface TimelineSweepOptions {
  yieldAfterFile?: (filePath: string) => Promise<void>;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function sweepTimelineHistory(
  workingDirectoryBase: string,
  opts: TimelineSweepOptions = {},
): Promise<void> {
  const yieldAfterFile = opts.yieldAfterFile ?? (() => yieldToEventLoop());
  if (!opts.yieldAfterFile) await yieldToEventLoop();
  if (!isRealDirectory(workingDirectoryBase)) return;

  let agentNames: string[];
  try {
    agentNames = fs.readdirSync(workingDirectoryBase).sort();
  } catch {
    return;
  }
  for (const agentName of agentNames) {
    const agentDir = join(workingDirectoryBase, agentName);
    if (!isRealDirectory(agentDir)) continue;
    const timelineDir = join(agentDir, ".context_timeline");
    if (!isRealDirectory(timelineDir)) continue;

    let filenames: string[];
    try {
      filenames = fs.readdirSync(timelineDir)
        .filter((name) => DATE_FILENAME_PATTERN.test(name))
        .sort();
    } catch {
      continue;
    }
    for (const filename of filenames) {
      const filePath = join(timelineDir, filename);
      let source: fs.Stats;
      try {
        source = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (!source.isFile()) continue;

      try {
        const lockPath = lockPathFor(timelineDir, filename);
        if (acquireLock(lockPath)) {
          try {
            const lines = scanTimelineFile(filePath);
            if (lines) {
              atomicReplaceTimeline(filePath, lines);
              timelineCache.delete(filePath);
            }
          } finally {
            releaseLock(lockPath);
          }
        }
      } catch {
        /* best-effort per file */
      }
      await yieldAfterFile(filePath);
    }
  }
}

export interface NewEntryFields {
  /** The messages the agent saw this turn (verbatim inbox-pull payload). */
  messages: Message[];
  sessionId?: string | null;
  provider?: string | null;
}

export function createTimelineEntry(fields: NewEntryFields): ContextTimelineEntry {
  return {
    session_id: fields.sessionId ?? null,
    messages: fields.messages,
    agent_responses: [],
    provider: fields.provider ?? null,
  };
}

/**
 * Build a system entry. System rows are inlined in the JSONL alongside turns
 * so the resume walker and any agent-facing reader see them in place.
 */
export function createSystemEntry(
  type: SystemEntryType,
  time: string,
  backendSessionId?: string,
  no?: number,
): ContextTimelineEntry {
  return {
    session_id: null,
    messages: [],
    agent_responses: [],
    provider: null,
    system: {
      type,
      time,
      ...(backendSessionId ? { backend_session_id: backendSessionId } : {}),
      ...(type === "commit" ? { no } : {}),
    },
  };
}

/**
 * The agent's most recent session id — the resume target so its next launch
 * continues the prior runtime session. `rows` are in time order
 * (`readRecentEntries` preserves day-file order = append order = time order),
 * so the resume target is simply the LAST row carrying a session_id,
 * optionally constrained to a provider (don't resume a claude session into
 * a codex launch). One session per agent and each timeline lives in that
 * agent's own workdir, so there's no thread keying.
 *
 * Reset/nap rows are full barriers. A `stall_recovery` row fences only its
 * exact backend session, while attempt/clear rows carry the bounded retry
 * state across daemon restarts without disabling healthy persistence.
 */
export type ResumeSessionResolution =
  | {
      kind: "session";
      sessionId: string;
      stalledSessionId: string | null;
      fencedSessionId: string | null;
    }
  | {
      kind: "barrier";
      type: SystemEntryType;
      forgottenSessionId: string | null;
      fencedSessionId: string | null;
    }
  | { kind: "none"; stalledSessionId: string | null; fencedSessionId: string | null };

export function resolveResumableSession(
  rows: ContextTimelineEntry[],
  provider?: string,
): ResumeSessionResolution {
  let candidateSessionId: string | null = null;
  let recoveryMarkerSeen = false;
  let stalledSessionId: string | null = null;
  let fencedSessionId: string | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const e = rows[i];
    if (e.system) {
      if (e.system.type === "commit") continue;
      if (e.system.type === "stall_recovery_attempt") {
        if (!recoveryMarkerSeen) {
          recoveryMarkerSeen = true;
          stalledSessionId = e.system.backend_session_id ?? null;
        }
        continue;
      }
      if (e.system.type === "stall_recovery_clear") {
        if (!recoveryMarkerSeen) recoveryMarkerSeen = true;
        continue;
      }
      if (e.system.type === "stall_recovery" && fencedSessionId === null) {
        fencedSessionId = e.system.backend_session_id ?? null;
      }
      if (candidateSessionId !== null) {
        return {
          kind: "session",
          sessionId: candidateSessionId,
          stalledSessionId: stalledSessionId === candidateSessionId ? stalledSessionId : null,
          fencedSessionId,
        };
      }
      return {
        kind: "barrier",
        type: e.system.type,
        forgottenSessionId: e.system.backend_session_id ?? null,
        fencedSessionId,
      };
    }
    if (!e.session_id) continue;
    if (provider && e.provider !== provider) continue;
    if (candidateSessionId === null) {
      candidateSessionId = e.session_id;
      continue;
    }
    if (candidateSessionId !== e.session_id) break;
  }
  if (candidateSessionId !== null) {
    return {
      kind: "session",
      sessionId: candidateSessionId,
      stalledSessionId: stalledSessionId === candidateSessionId ? stalledSessionId : null,
      fencedSessionId,
    };
  }
  return { kind: "none", stalledSessionId, fencedSessionId };
}

export function findResumableSession(rows: ContextTimelineEntry[], provider?: string): string | null {
  const resolution = resolveResumableSession(rows, provider);
  return resolution.kind === "session" ? resolution.sessionId : null;
}
