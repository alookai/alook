import * as fs from "node:fs";
import * as path from "node:path";
import type { Logger } from "../logger.js";
import { deleteCachedTimelineDir } from "../timeline/timeline-cache.js";
import { isRealDirectory } from "../timeline/timeline-format.js";
import {
  credentialFilePathByMachineId,
  daemonDirById,
  daemonsDir,
  isProcessAlive,
  MACHINE_ID_PATTERN,
  readPidFile,
  validateMachineId,
} from "./daemon-state.js";

export const DEFAULT_STALE_DAEMON_LOG_TTL_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;
const ROTATING_DAEMON_LOG_FILES = [
  "fsm-trace.jsonl",
  "fsm-trace.jsonl.1",
  "daemon.log",
  "daemon.log.1",
] as const;
const LOCK_AND_PID_FILES = ["daemon.pid", "daemon.launch.lock", "daemon.replace.lock"] as const;
const RESERVED_MANAGED_BOT_DIRS = new Set([
  "daemons",
  ".telemetry",
  "session-runners",
  "guides",
  "vouchers",
  "pii",
  "local-clones",
]);
const SAFE_BOT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const WINDOWS_RESERVED_DEVICE_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function lstatOrNull(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function hasLiveOwnerInDir(
  dirPath: string,
  isPidAlive: (pid: number) => boolean,
  ignorePid?: number,
): boolean {
  for (const name of LOCK_AND_PID_FILES) {
    const filePath = path.join(dirPath, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      return true;
    }
    if (!stat.isFile()) return true;
    const record = readPidFile(filePath);
    if (!record || (record.pid !== ignorePid && isPidAlive(record.pid))) return true;
  }
  return false;
}

function maxEntryMtimeMs(dirPath: string): number | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return null;
  }
  let maxMtime = -1;
  for (const name of entries) {
    const stat = lstatOrNull(path.join(dirPath, name));
    if (!stat) return null;
    if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
  }
  return maxMtime >= 0 ? maxMtime : null;
}

export function cleanupStaleDaemonLogs(opts: {
  baseDir: string;
  currentMachineId?: string;
  now?: number;
  retentionDays?: number;
  isPidAlive?: (pid: number) => boolean;
}): string[] {
  const removed: string[] = [];
  const root = daemonsDir(opts.baseDir);
  if (!isRealDirectory(root)) return removed;

  const days = opts.retentionDays !== undefined && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 1
    ? Math.floor(opts.retentionDays)
    : DEFAULT_STALE_DAEMON_LOG_TTL_DAYS;
  const cutoffMs = (opts.now ?? Date.now()) - days * MS_PER_DAY;
  const checkAlive = opts.isPidAlive ?? isProcessAlive;
  const currentLower = opts.currentMachineId?.toLowerCase();

  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return removed;
  }

  for (const entry of entries) {
    if (entry.toLowerCase() === currentLower || !MACHINE_ID_PATTERN.test(entry)) continue;
    const machineDir = path.join(root, entry);
    if (!isRealDirectory(machineDir) || hasLiveOwnerInDir(machineDir, checkAlive)) continue;

    const latestMtime = maxEntryMtimeMs(machineDir);
    if (latestMtime === null || latestMtime >= cutoffMs) continue;

    for (const fileName of ROTATING_DAEMON_LOG_FILES) {
      const filePath = path.join(machineDir, fileName);
      if (!lstatOrNull(filePath)?.isFile()) continue;
      try {
        fs.unlinkSync(filePath);
        removed.push(filePath);
      } catch {
        /* ignore ENOENT/EPERM/EBUSY */
      }
    }
  }
  return removed;
}

const ROTATED_BACKUP_LOG_FILES = ["fsm-trace.jsonl.1", "daemon.log.1"] as const;

/**
 * Startup-safe log retention scoped strictly to the current machine's own
 * directory. Never enumerates or touches sibling machine directories.
 */
export function cleanupOwnStaleDaemonLogs(opts: {
  baseDir: string;
  machineId: string;
  now?: number;
  retentionDays?: number;
}): string[] {
  let validatedId: string;
  try {
    validatedId = validateMachineId(opts.machineId);
  } catch {
    return [];
  }
  const machineDir = daemonDirById(opts.baseDir, validatedId);
  if (!isRealDirectory(machineDir)) return [];

  const days = opts.retentionDays !== undefined && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 1
    ? Math.floor(opts.retentionDays)
    : DEFAULT_STALE_DAEMON_LOG_TTL_DAYS;
  const cutoffMs = (opts.now ?? Date.now()) - days * MS_PER_DAY;
  const removed: string[] = [];

  for (const fileName of ROTATED_BACKUP_LOG_FILES) {
    const filePath = path.join(machineDir, fileName);
    const stat = lstatOrNull(filePath);
    if (!stat?.isFile() || stat.mtimeMs >= cutoffMs) continue;
    try {
      fs.unlinkSync(filePath);
      removed.push(filePath);
    } catch {
      /* ignore ENOENT/EPERM/EBUSY */
    }
  }
  return removed;
}

function isSafeManagedBotId(botId: string): boolean {
  if (!SAFE_BOT_ID_PATTERN.test(botId) || WINDOWS_RESERVED_DEVICE_PATTERN.test(botId)) return false;
  return !RESERVED_MANAGED_BOT_DIRS.has(botId.toLowerCase());
}

export function removeManagedBotDirectory(
  workingDirectoryBase: string,
  botId: string,
  log?: Pick<Logger, "warn">,
): boolean {
  if (!isSafeManagedBotId(botId)) return false;
  const resolvedBase = path.resolve(workingDirectoryBase);
  if (!isRealDirectory(resolvedBase)) return false;
  try {
    if (!fs.readdirSync(resolvedBase).includes(botId)) return false;
  } catch {
    return false;
  }
  const targetDir = path.resolve(resolvedBase, botId);
  if (path.dirname(targetDir) !== resolvedBase || !isRealDirectory(targetDir)) return false;

  deleteCachedTimelineDir(path.join(targetDir, ".context_timeline"));
  try {
    fs.rmSync(targetDir, RM_RETRY_OPTS);
    return true;
  } catch (error) {
    log?.warn("failed to remove deleted bot directory", {
      botId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function purgeDeletedMachineStorage(opts: {
  baseDir: string;
  machineId: string;
  deletedBotIds?: readonly string[];
  isPidAlive?: (pid: number) => boolean;
  log?: Pick<Logger, "warn">;
}): boolean {
  let validatedId: string;
  try {
    validatedId = validateMachineId(opts.machineId);
  } catch {
    return false;
  }

  const checkAlive = opts.isPidAlive ?? isProcessAlive;
  if (!isRealDirectory(daemonsDir(opts.baseDir))) return false;
  const machineDir = daemonDirById(opts.baseDir, validatedId);
  if (isRealDirectory(machineDir)) {
    if (hasLiveOwnerInDir(machineDir, checkAlive, process.pid)) return false;
    try { fs.rmSync(machineDir, RM_RETRY_OPTS); } catch { /* fail-soft */ }
  }

  const credPath = credentialFilePathByMachineId(opts.baseDir, validatedId);
  if (lstatOrNull(credPath)?.isFile()) {
    try { fs.unlinkSync(credPath); } catch { /* fail-soft */ }
  }

  for (const botId of opts.deletedBotIds ?? []) {
    removeManagedBotDirectory(opts.baseDir, botId, opts.log);
  }
  return true;
}
