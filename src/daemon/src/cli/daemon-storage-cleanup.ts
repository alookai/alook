import * as fs from "node:fs";
import * as path from "node:path";
import type { Logger } from "../logger.js";
import { deleteCachedTimelineDir } from "../timeline/timeline-cache.js";
import {
  credentialFilePathByMachineId,
  daemonDirById,
  daemonsDir,
  isProcessAlive,
  readPidFile,
  validateMachineId,
} from "./daemon-state.js";

export const DEFAULT_STALE_DAEMON_LOG_TTL_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const MACHINE_DIR_PATTERN = /^cm_[A-Za-z0-9_-]{8,64}$/;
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

function isRealDir(dirPath: string): boolean {
  try {
    const stat = fs.lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

function hasLiveOwnerInDir(
  dirPath: string,
  isPidAlive: (pid: number) => boolean,
  ignorePid?: number,
): boolean {
  for (const name of LOCK_AND_PID_FILES) {
    const record = readPidFile(path.join(dirPath, name));
    if (record && record.pid !== ignorePid && isPidAlive(record.pid)) return true;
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
    try {
      const stat = fs.lstatSync(path.join(dirPath, name));
      if (stat.mtimeMs > maxMtime) maxMtime = stat.mtimeMs;
    } catch {
      return null;
    }
  }
  return maxMtime >= 0 ? maxMtime : null;
}

interface StaleDaemonLogCleanupOptions {
  baseDir: string;
  currentMachineId?: string;
  now?: number;
  retentionDays?: number;
  isPidAlive?: (pid: number) => boolean;
}

export function cleanupStaleDaemonLogs(opts: StaleDaemonLogCleanupOptions): string[] {
  const removed: string[] = [];
  const root = daemonsDir(opts.baseDir);
  if (!isRealDir(root)) return removed;

  const days = opts.retentionDays !== undefined && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 1
    ? Math.floor(opts.retentionDays)
    : DEFAULT_STALE_DAEMON_LOG_TTL_DAYS;
  const cutoffMs = (opts.now ?? Date.now()) - days * MS_PER_DAY;
  const checkAlive = opts.isPidAlive ?? isProcessAlive;

  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return removed;
  }

  for (const entry of entries) {
    if (entry === opts.currentMachineId || !MACHINE_DIR_PATTERN.test(entry)) continue;
    const machineDir = path.join(root, entry);
    if (!isRealDir(machineDir)) continue;
    if (hasLiveOwnerInDir(machineDir, checkAlive)) continue;

    const latestMtime = maxEntryMtimeMs(machineDir);
    if (latestMtime === null || latestMtime >= cutoffMs) continue;

    for (const fileName of ROTATING_DAEMON_LOG_FILES) {
      const filePath = path.join(machineDir, fileName);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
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

function isSafeManagedBotId(botId: string): boolean {
  if (!botId || botId.startsWith(".") || /[/\\:\0]/.test(botId)) return false;
  if (path.basename(botId) !== botId) return false;
  return !RESERVED_MANAGED_BOT_DIRS.has(botId);
}

export function removeManagedBotDirectory(
  workingDirectoryBase: string,
  botId: string,
  log?: Pick<Logger, "warn">,
): boolean {
  if (!isSafeManagedBotId(botId)) return false;
  const resolvedBase = path.resolve(workingDirectoryBase);
  if (!isRealDir(resolvedBase)) return false;
  const targetDir = path.resolve(resolvedBase, botId);
  if (path.dirname(targetDir) !== resolvedBase) return false;

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;

  deleteCachedTimelineDir(path.join(targetDir, ".context_timeline"));
  try {
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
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
  if (!isRealDir(daemonsDir(opts.baseDir))) return false;
  const machineDir = daemonDirById(opts.baseDir, validatedId);
  if (isRealDir(machineDir)) {
    if (hasLiveOwnerInDir(machineDir, checkAlive, process.pid)) return false;
    try {
      fs.rmSync(machineDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* fail-soft */
    }
  }

  const credPath = credentialFilePathByMachineId(opts.baseDir, validatedId);
  try {
    const stat = fs.lstatSync(credPath);
    if (!stat.isSymbolicLink() && stat.isFile()) fs.unlinkSync(credPath);
  } catch {
    /* fail-soft */
  }

  for (const botId of opts.deletedBotIds ?? []) {
    removeManagedBotDirectory(opts.baseDir, botId, opts.log);
  }
  return true;
}
