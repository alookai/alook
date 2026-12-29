import * as path from "node:path";
import { readPathEnv } from "@alook/shared/child-env";
import { readBoundedRegularFileUtf8 } from "../util/security.js";
import { writePrivateJsonAtomic } from "./private-json-file.js";
import {
  mergeFreshPathIntoEnv,
  mergeWindowsToolPathDirs,
  readFreshPathEnvironment,
  type readShellEnvironment,
  type readWindowsRegistryPath,
  type WindowsToolDirsDeps,
} from "./shell-environment.js";

const PATH_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const PATH_SNAPSHOT_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const PATH_SNAPSHOT_MAX_BYTES = 128 * 1024;
const PATH_SNAPSHOT_MAX_FUTURE_SKEW_MS = 60_000;
const PATH_SNAPSHOT_MAX_ENTRIES = 256;

export interface PathSnapshotRecord {
  schemaVersion: typeof PATH_SNAPSHOT_SCHEMA_VERSION;
  platform: NodeJS.Platform;
  entries: string[];
  updatedAtMs: number;
}

export function pathSnapshotFilePath(baseDir: string): string {
  return path.join(baseDir, "shell-path-snapshot.json");
}

function isValidAbsolutePathEntry(entry: string, platform: NodeJS.Platform): boolean {
  if (!entry || entry.includes("\0") || /[\r\n]/.test(entry)) return false;
  const unquoted = entry.trim().replace(/^"(.*)"$/, "$1");
  if (!unquoted) return false;
  if (platform === "win32") {
    if (unquoted.startsWith("\\\\") || unquoted.startsWith("//")) return false;
    return /^[A-Za-z]:[\\/]/.test(unquoted);
  }
  return path.posix.isAbsolute(unquoted);
}

function sanitizeAbsolutePathEntries(
  rawEntries: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawEntries) {
    const trimmed = raw.trim();
    if (!isValidAbsolutePathEntry(trimmed, platform)) continue;
    const dedupeKey = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(trimmed);
    if (out.length >= PATH_SNAPSHOT_MAX_ENTRIES) break;
  }
  return out;
}

function extractAbsolutePathEntriesFromEnv(
  env: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const rawPath = readPathEnv(env);
  if (!rawPath) return [];
  const delimiter = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
  return sanitizeAbsolutePathEntries(rawPath.split(delimiter), platform);
}

/**
 * Strictly read-only read of the cached shell PATH snapshot.
 * Never mutates file permissions or writes on read.
 */
export function readPathSnapshot(
  baseDir: string,
  options: { platform?: NodeJS.Platform; nowMs?: number; ttlMs?: number } = {},
): PathSnapshotRecord | null {
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? PATH_SNAPSHOT_DEFAULT_TTL_MS;
  const raw = readBoundedRegularFileUtf8(pathSnapshotFilePath(baseDir), PATH_SNAPSHOT_MAX_BYTES);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Partial<PathSnapshotRecord>;
  if (record.schemaVersion !== PATH_SNAPSHOT_SCHEMA_VERSION) return null;
  if (record.platform !== platform) return null;
  if (typeof record.updatedAtMs !== "number" || !Number.isFinite(record.updatedAtMs)) return null;
  if (nowMs - record.updatedAtMs > ttlMs || record.updatedAtMs - nowMs > PATH_SNAPSHOT_MAX_FUTURE_SKEW_MS) {
    return null;
  }
  if (!Array.isArray(record.entries) || record.entries.length === 0) return null;
  if (record.entries.some((entry) => typeof entry !== "string" || !isValidAbsolutePathEntry(entry, platform))) {
    return null;
  }
  const entries = sanitizeAbsolutePathEntries(record.entries, platform);
  if (entries.length === 0) return null;
  return {
    schemaVersion: PATH_SNAPSHOT_SCHEMA_VERSION,
    platform,
    entries,
    updatedAtMs: record.updatedAtMs,
  };
}

export function writePathSnapshot(
  baseDir: string,
  rawEntries: readonly string[],
  options: { platform?: NodeJS.Platform; nowMs?: number } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const entries = sanitizeAbsolutePathEntries(rawEntries, platform);
  if (entries.length === 0) return false;
  const record: PathSnapshotRecord = {
    schemaVersion: PATH_SNAPSHOT_SCHEMA_VERSION,
    platform,
    entries,
    updatedAtMs: options.nowMs ?? Date.now(),
  };
  writePrivateJsonAtomic(pathSnapshotFilePath(baseDir), record);
  return true;
}

export function applyCachedPathSnapshot(options: {
  baseDir: string;
  targetEnv?: NodeJS.ProcessEnv;
  extraTargetEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nowMs?: number;
  ttlMs?: number;
  windowsToolDirsDeps?: WindowsToolDirsDeps;
}): { hit: boolean; merged: boolean } {
  const platform = options.platform ?? process.platform;
  const targetEnv = options.targetEnv ?? process.env;
  const snapshot = readPathSnapshot(options.baseDir, {
    platform,
    nowMs: options.nowMs,
    ttlMs: options.ttlMs,
  });
  let merged = false;
  if (snapshot) {
    const delimiter = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
    const freshEnv: NodeJS.ProcessEnv = {
      [platform === "win32" ? "Path" : "PATH"]: snapshot.entries.join(delimiter),
    };
    const mergedPrimary = mergeFreshPathIntoEnv(targetEnv, freshEnv, platform);
    const mergedExtra = options.extraTargetEnv
      ? mergeFreshPathIntoEnv(options.extraTargetEnv, freshEnv, platform)
      : false;
    merged = mergedPrimary || mergedExtra;
  }
  if (platform === "win32") {
    const mergedTools = mergeWindowsToolPathDirs(targetEnv, {
      extraTargetEnv: options.extraTargetEnv,
      deps: options.windowsToolDirsDeps,
    });
    merged = merged || mergedTools;
  }
  return { hit: snapshot !== null, merged };
}

export async function refreshPathSnapshotInBackground(options: {
  baseDir: string;
  targetEnv?: NodeJS.ProcessEnv;
  extraTargetEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  nowMs?: number;
  forceShellEnvironment?: boolean;
  readEnvironment?: typeof readShellEnvironment;
  readWindowsPath?: typeof readWindowsRegistryPath;
  windowsToolDirsDeps?: WindowsToolDirsDeps;
  onSource?: (source: "reg" | "powershell") => void;
}): Promise<{ refreshed: boolean; merged: boolean }> {
  const targetEnv = options.targetEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  try {
    const freshEnv = await readFreshPathEnvironment({
      env: targetEnv,
      platform,
      timeoutMs: options.timeoutMs ?? 5_000,
      forceShellEnvironment: options.forceShellEnvironment,
      readEnvironment: options.readEnvironment,
      readWindowsPath: options.readWindowsPath,
      windowsToolDirsDeps: options.windowsToolDirsDeps,
      onSource: options.onSource,
    });
    const entries = extractAbsolutePathEntriesFromEnv(freshEnv, platform);
    if (entries.length === 0) return { refreshed: false, merged: false };
    try {
      writePathSnapshot(options.baseDir, entries, { platform, nowMs: options.nowMs });
    } catch {
      // Snapshot write is best-effort; still merge fresh PATH into memory.
    }
    const mergedPrimary = mergeFreshPathIntoEnv(targetEnv, freshEnv, platform);
    const mergedExtra = options.extraTargetEnv
      ? mergeFreshPathIntoEnv(options.extraTargetEnv, freshEnv, platform)
      : false;
    return { refreshed: true, merged: mergedPrimary || mergedExtra };
  } catch {
    return { refreshed: false, merged: false };
  }
}
