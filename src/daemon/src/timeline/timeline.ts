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
import { type Hash } from "node:crypto";
import { basename, join } from "node:path";
import { acquireLock, releaseLock, lockPathFor } from "./filelock.js";
import type { ContextTimelineEntry } from "./types.js";
import { localISOString } from "../util/local-time.js";
import {
  compactLines,
  DATE_FILENAME_PATTERN,
  filenameForDate,
  TIMELINE_MAX_BYTES,
  timelineDirectoryState,
  timelineLine,
  type TimelineLine,
} from "./timeline-format.js";
import {
  createContentHash,
  deleteCachedTimeline,
  fileGenerationFromStat,
  getCachedTimeline,
  setCachedTimeline,
  timelineFileGeneration,
  timelineRowHash,
  type TimelineEntryHandle,
  type TimelineFileRewrite,
  type TimelineTrackedWriteResult,
} from "./timeline-cache.js";
import {
  appendSingleTimelineLine,
  atomicReplaceTimeline,
  scanTimelineFile,
  scanTimelineFileWithStatus,
} from "./timeline-io.js";

export { localISOString };
export {
  DEFAULT_TIMELINE_RETENTION_DAYS,
  TIMELINE_MAX_AGENT_RESPONSES,
  TIMELINE_MAX_BYTES,
  TIMELINE_READ_CHUNK_BYTES,
  prepareTimelineDirectory,
  filenameForDate,
  recentFilenames,
  createTimelineEntry,
  createSystemEntry,
  type NewEntryFields,
} from "./timeline-format.js";
export {
  refreshTimelineEntryHandle,
  type TimelineEntryHandle,
  type TimelineFileRewrite,
  type TimelineTrackedWriteResult,
} from "./timeline-cache.js";
export {
  readRecentEntries,
  sweepTimelineHistory,
  type ReadRecentOptions,
  type TimelineSweepOptions,
} from "./timeline-io.js";
export {
  readResumeControlState,
  updateResumeControlState,
  resolveResumableSession,
  findResumableSession,
  type ResumeControlState,
  type ResumeControlReadResult,
  type ResumeSessionResolution,
} from "./timeline-resume.js";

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
    deleteCachedTimeline(filePath);
    return { status: "rejected", reason: "write" };
  }
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(filePath, { bigint: true });
    if (!stat.isFile()) {
      deleteCachedTimeline(filePath);
      return { status: "rejected", reason: "write" };
    }
  } catch {
    deleteCachedTimeline(filePath);
    return { status: "rejected", reason: "write" };
  }
  const contentHash = createContentHash(compacted);
  const contentDigestHex = contentHash.copy().digest("hex");
  const fileGeneration = fileGenerationFromStat(stat, contentDigestHex);
  const existingFirstIndex = new Map<TimelineLine, number>();
  if (previousCache) {
    for (let i = 0; i < existing.length; i += 1) {
      const line = existing[i]!;
      if (!existingFirstIndex.has(line)) existingFirstIndex.set(line, i);
    }
  }
  const rowHashes = compacted.map((line) => {
    if (previousCache) {
      const prevIdx = existingFirstIndex.get(line);
      if (prevIdx !== undefined && previousRowHashes[prevIdx]) return previousRowHashes[prevIdx]!;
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
  const compactedFirstIndex = new Map<TimelineLine, number>();
  for (let i = 0; i < compacted.length; i += 1) {
    const line = compacted[i]!;
    if (!compactedFirstIndex.has(line)) compactedFirstIndex.set(line, i);
  }
  const rowOrdinals = existing.map((line, oldOrdinal) => {
    if (replacement?.oldOrdinal === oldOrdinal) {
      return compactedFirstIndex.get(replacement.line) ?? -1;
    }
    const nextOrdinal = compactedFirstIndex.get(line);
    return nextOrdinal === undefined ? null : nextOrdinal;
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
    deleteCachedTimeline(filePath);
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
        deleteCachedTimeline(filePath);
        return { status: "rejected", reason: "unsafe" };
      }
    }
    if (stat && !stat.isFile()) {
      deleteCachedTimeline(filePath);
      return { status: "rejected", reason: "unsafe" };
    }
    if (!stat) {
      deleteCachedTimeline(filePath);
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
      deleteCachedTimeline(filePath);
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
    deleteCachedTimeline(filePath);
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
        deleteCachedTimeline(filePath);
        return { status: "rejected", reason: "missing" };
      }
      deleteCachedTimeline(filePath);
      return { status: "rejected", reason: "unsafe" };
    }
    if (!stat.isFile()) {
      deleteCachedTimeline(filePath);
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
