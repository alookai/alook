import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { acquireLock, lockPathFor, releaseLock } from "./filelock.js";
import type { ContextTimelineEntry } from "./types.js";
import { deleteCachedTimeline } from "./timeline-cache.js";
import {
  canonicalTimelineEntry,
  cutoffFilenameForRetention,
  DATE_FILENAME_PATTERN,
  DEFAULT_TIMELINE_RETENTION_DAYS,
  isRealDirectory,
  recentFilenames,
  TIMELINE_MAX_BYTES,
  TIMELINE_READ_CHUNK_BYTES,
  timelineDirectoryState,
  timelineLine,
  type TimelineLine,
} from "./timeline-format.js";

export interface ScannedTimelineFile {
  lines: TimelineLine[];
  totalBytes: number;
  clean: boolean;
  stat: fs.BigIntStats | null;
}

const RESUME_INITIAL_CHUNK_BYTES = 8_192;

type BackwardPhysicalLineEvent =
  | { kind: "line"; buf: Buffer; hadCr: boolean }
  | { kind: "empty" }
  | { kind: "oversized" }
  | { kind: "incomplete_tail" };

function scanPhysicalLinesBackward(
  fd: number,
  fileSize: number,
  initialChunkBytes: number,
  onEvent: (event: BackwardPhysicalLineEvent) => boolean,
): boolean {
  if (fileSize === 0) return true;
  const last = Buffer.allocUnsafe(1);
  if (fs.readSync(fd, last, 0, 1, fileSize - 1) !== 1) return false;
  let discardIncompleteTail = last[0] !== 10;
  if (discardIncompleteTail && !onEvent({ kind: "incomplete_tail" })) return true;

  let chunk = Buffer.allocUnsafe(Math.min(fileSize, initialChunkBytes));
  let parts: Buffer[] = [];
  let partBytes = 0;
  let oversized = false;
  let stop = false;

  const reset = (): void => {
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
      return;
    }
    if (part.length > 0) parts.push(Buffer.from(part));
    partBytes += part.length;
  };
  const finishLine = (part: Buffer): void => {
    if (discardIncompleteTail) {
      discardIncompleteTail = false;
      reset();
      return;
    }
    const totalBytes = partBytes + part.length;
    if (oversized || totalBytes > TIMELINE_MAX_BYTES) {
      if (!onEvent({ kind: "oversized" })) stop = true;
    } else if (totalBytes === 0) {
      if (!onEvent({ kind: "empty" })) stop = true;
    } else {
      let physical = parts.length === 0
        ? part
        : (addPart(part), Buffer.concat([...parts].reverse(), partBytes));
      const hadCr = physical[physical.length - 1] === 13;
      if (hadCr) physical = physical.subarray(0, -1);
      if (physical.length === 0) {
        if (!onEvent({ kind: "empty" })) stop = true;
      } else if (!onEvent({ kind: "line", buf: physical, hadCr })) {
        stop = true;
      }
    }
    reset();
  };

  let position = discardIncompleteTail ? fileSize : fileSize - 1;
  while (position > 0 && !stop) {
    const start = Math.max(0, position - chunk.length);
    const requested = position - start;
    let count = 0;
    while (count < requested) {
      const read = fs.readSync(fd, chunk, count, requested - count, start + count);
      if (read <= 0) return false;
      count += read;
    }
    let segmentEnd = count;
    for (let index = count - 1; index >= 0; index--) {
      if (chunk[index] !== 10) continue;
      finishLine(chunk.subarray(index + 1, segmentEnd));
      segmentEnd = index;
      if (stop) break;
    }
    if (!stop && segmentEnd > 0) addPart(chunk.subarray(0, segmentEnd));
    position = start;
    if (position > 0 && chunk.length < TIMELINE_READ_CHUNK_BYTES) {
      chunk = Buffer.allocUnsafe(TIMELINE_READ_CHUNK_BYTES);
    }
  }
  if (!stop && position === 0 && (parts.length > 0 || oversized) && !discardIncompleteTail) {
    finishLine(Buffer.alloc(0));
  }
  return true;
}

function withReadableRegularFile<T>(
  filePath: string,
  onMissing: T,
  onError: T,
  fn: (fd: number, size: number, source: fs.BigIntStats) => T,
): T {
  let source: fs.BigIntStats;
  try {
    source = fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? onMissing : onError;
  }
  if (!source.isFile()) return onError;

  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return onError;
    return fn(fd, stat.size, source);
  } catch {
    return onError;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { }
    }
  }
}

export function scanTimelineFileWithStatus(filePath: string): ScannedTimelineFile | null {
  return withReadableRegularFile<ScannedTimelineFile | null>(
    filePath,
    { lines: [], totalBytes: 0, clean: true, stat: null },
    null,
    (fd, size, source) => {
      const newest: TimelineLine[] = [];
      let retainedBytes = 0;
      let overflowed = false;
      let suffixHasBarrier = false;
      let latestEvictedBarrier: TimelineLine | null = null;
      let dirty = false;

      const ok = scanPhysicalLinesBackward(fd, size, TIMELINE_READ_CHUNK_BYTES, (event) => {
        if (event.kind !== "line") {
          dirty = true;
          return true;
        }
        if (event.hadCr) dirty = true;
        try {
          const raw = event.buf.toString("utf8");
          const entry = canonicalTimelineEntry(JSON.parse(raw));
          const line = entry ? timelineLine(entry) : null;
          if (!line) { dirty = true; return true; }
          if (line.text !== raw) dirty = true;
          if (!overflowed && retainedBytes + line.bytes <= TIMELINE_MAX_BYTES) {
            newest.push(line);
            retainedBytes += line.bytes;
            if (line.barrier) suffixHasBarrier = true;
            return true;
          }
          overflowed = true;
          dirty = true;
          if (suffixHasBarrier) return false;
          if (line.barrier) {
            latestEvictedBarrier = line;
            return false;
          }
        } catch {
          dirty = true;
        }
        return true;
      });
      if (!ok) return null;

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
    },
  );
}

export function scanTimelineFile(filePath: string): TimelineLine[] | null {
  return scanTimelineFileWithStatus(filePath)?.lines ?? null;
}

export function atomicReplaceTimeline(filePath: string, lines: readonly TimelineLine[]): boolean {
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

export function appendSingleTimelineLine(filePath: string, line: TimelineLine): fs.BigIntStats | null {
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
function visitTimelineFileBackward(
  filePath: string,
  visitor: (entry: ContextTimelineEntry) => boolean,
): "done" | "continue" | "overflow" {
  let fedAny = false;
  const outcome = withReadableRegularFile<"done" | "continue" | "overflow" | "error">(
    filePath,
    "continue",
    "error",
    (fd, size) => {
      if (size === 0) return "continue";
      let retainedBytes = 0;
      let status: "done" | "continue" | "overflow" = "continue";
      const ok = scanPhysicalLinesBackward(fd, size, RESUME_INITIAL_CHUNK_BYTES, (event) => {
        if (event.kind !== "line") return true;
        try {
          const entry = canonicalTimelineEntry(JSON.parse(event.buf.toString("utf8")));
          if (entry) {
            const entryBytes = entry.system
              ? Buffer.byteLength(JSON.stringify(entry), "utf8") + 1
              : event.buf.length + 1;
            if (retainedBytes + entryBytes > TIMELINE_MAX_BYTES) {
              status = "overflow";
              return false;
            }
            retainedBytes += entryBytes;
            fedAny = true;
            if (visitor(entry)) {
              status = "done";
              return false;
            }
          }
        } catch {
          /* skip corrupt line, matching scanTimelineFileWithStatus */
        }
        return true;
      });
      return ok ? status : "overflow";
    },
  );
  if (outcome === "error") return fedAny ? "overflow" : "continue";
  return outcome;
}

export function resolveRecentSessionFromDir<T>(
  timelineDir: string,
  createScanner: () => { feed(entry: ContextTimelineEntry): boolean; finish(): T },
  opts: ReadRecentOptions = {},
): T {
  const scanner = createScanner();
  if (timelineDirectoryState(timelineDir) !== "safe") return scanner.finish();
  const now = opts.now ?? new Date();
  const maxDays = opts.maxDays ?? 7;
  const filenames = recentFilenames(maxDays, now);
  for (let i = 0; i < filenames.length; i++) {
    const filePath = join(timelineDir, filenames[i]!);
    const outcome = visitTimelineFileBackward(filePath, (entry) => scanner.feed(entry));
    if (outcome === "done") return scanner.finish();
    if (outcome === "overflow") {
      // File exceeded TIMELINE_MAX_BYTES without settling: fall back to exact full scan.
      const fallbackScanner = createScanner();
      for (let j = 0; j < filenames.length; j++) {
        const rows = readJsonl(join(timelineDir, filenames[j]!));
        for (let k = rows.length - 1; k >= 0; k--) {
          if (fallbackScanner.feed(rows[k]!)) return fallbackScanner.finish();
        }
      }
      return fallbackScanner.finish();
    }
  }
  return scanner.finish();
}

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

export interface TimelineSweepOptions {
  yieldAfterFile?: (filePath: string) => Promise<void>;
  now?: Date;
  retentionDays?: number;
  signal?: AbortSignal;
  /**
   * Optional allowlist of agent directory names owned by this machine.
   * When provided, only listed direct-child directories are swept (never
   * scanning or deleting sibling machines' directories under a shared root).
   * Returning `undefined` from a callback defers sweeping until ownership is known.
   */
  allowedAgentIds?: readonly string[] | (() => readonly string[] | undefined);
}

const SAFE_TIMELINE_AGENT_DIR_RE = /^[A-Za-z0-9._-]{1,128}$/;

function resolveSweepAgentNames(
  workingDirectoryBase: string,
  allowedAgentIds: TimelineSweepOptions["allowedAgentIds"],
): string[] | null {
  if (allowedAgentIds !== undefined) {
    const resolved = typeof allowedAgentIds === "function" ? allowedAgentIds() : allowedAgentIds;
    if (resolved === undefined) return null;
    const valid = new Set<string>();
    for (const raw of resolved) {
      if (typeof raw !== "string") continue;
      if (!SAFE_TIMELINE_AGENT_DIR_RE.test(raw) || /^\.+$/.test(raw) || raw === "daemons") continue;
      valid.add(raw);
    }
    return [...valid].sort();
  }
  try {
    return fs.readdirSync(workingDirectoryBase)
      .filter((name) => name !== "daemons")
      .sort();
  } catch {
    return null;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function sweepTimelineHistory(
  workingDirectoryBase: string,
  opts: TimelineSweepOptions = {},
): Promise<void> {
  const yieldAfterFile = opts.yieldAfterFile ?? (() => yieldToEventLoop());
  if (opts.signal?.aborted) return;
  if (!opts.yieldAfterFile) await yieldToEventLoop();
  if (opts.signal?.aborted || !isRealDirectory(workingDirectoryBase)) return;

  const cutoffFilename = cutoffFilenameForRetention(
    opts.retentionDays ?? DEFAULT_TIMELINE_RETENTION_DAYS,
    opts.now ?? new Date(),
  );

  const agentNames = resolveSweepAgentNames(workingDirectoryBase, opts.allowedAgentIds);
  if (!agentNames || agentNames.length === 0) return;
  for (const agentName of agentNames) {
    if (opts.signal?.aborted) return;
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
      if (opts.signal?.aborted) return;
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
            if (filename < cutoffFilename) {
              const current = fs.lstatSync(filePath);
              if (current.isFile()) {
                fs.unlinkSync(filePath);
                deleteCachedTimeline(filePath);
              }
            } else {
              const scanned = scanTimelineFileWithStatus(filePath);
              if (scanned && !scanned.clean) {
                atomicReplaceTimeline(filePath, scanned.lines);
                deleteCachedTimeline(filePath);
              }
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
