import * as fs from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { acquireLock, lockPathFor, releaseLock } from "./filelock.js";
import type { ContextTimelineEntry } from "./types.js";
import { deleteCachedTimeline } from "./timeline-cache.js";
import {
  canonicalTimelineEntry,
  DATE_FILENAME_PATTERN,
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

export function scanTimelineFileWithStatus(filePath: string): ScannedTimelineFile | null {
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

    let position = discardIncompleteTail ? stat.size : Math.max(0, stat.size - 1);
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
            const scanned = scanTimelineFileWithStatus(filePath);
            if (scanned && !scanned.clean) {
              atomicReplaceTimeline(filePath, scanned.lines);
              deleteCachedTimeline(filePath);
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
