import * as fs from "node:fs";
import { createHash, type Hash } from "node:crypto";
import { resolve, sep } from "node:path";
import { TIMELINE_MAX_BYTES, type TimelineLine } from "./timeline-format.js";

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

export interface CachedTimelineFile {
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

export function setCachedTimeline(filePath: string, entry: CachedTimelineFile): void {
  timelineCache.delete(filePath);
  timelineCache.set(filePath, entry);
  if (timelineCache.size > TIMELINE_CACHE_MAX_ENTRIES) {
    const oldestKey = timelineCache.keys().next().value;
    if (oldestKey !== undefined) timelineCache.delete(oldestKey);
  }
}

export function deleteCachedTimeline(filePath: string): void {
  timelineCache.delete(filePath);
}

export function deleteCachedTimelineDir(dirPath: string): void {
  const prefix = resolve(dirPath) + sep;
  for (const key of timelineCache.keys()) {
    if (resolve(key).startsWith(prefix)) timelineCache.delete(key);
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

export function getCachedTimeline(filePath: string, stat: fs.BigIntStats): CachedTimelineFile | null {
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

export function timelineRowHash(line: TimelineLine): string {
  return createHash("sha256").update(line.text, "utf8").digest("hex");
}

export function createContentHash(lines: readonly TimelineLine[]): Hash {
  const digest = createHash("sha256");
  for (const line of lines) digest.update(line.text, "utf8").update("\n");
  return digest;
}

export function fileGenerationFromStat(stat: fs.BigIntStats, contentDigestHex: string): string {
  return createHash("sha256")
    .update(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}\n`)
    .update(contentDigestHex)
    .digest("hex");
}

export function timelineFileGeneration(filePath: string, lines: readonly TimelineLine[]): string | null {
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
