import { execFileSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { isProcessAlive } from "../cli/daemon-state.js";

const RM_RETRY_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 } as const;

function isValidPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isTestPidAlive(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === "win32") return true;
  try {
    const state = execFileSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
      env: sanitizeChildEnv(process.env),
    }).trim();
    return state.length > 0 && !state.startsWith("Z");
  } catch {
    return false;
  }
}

async function waitForPidDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isTestPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isTestPidAlive(pid);
}

async function terminateTestPid(pid: number, graceMs = 2_000, killGraceMs = 2_000): Promise<void> {
  if (!isTestPidAlive(pid)) return;
  try { process.kill(pid, "SIGTERM"); } catch { /* handled by poll */ }
  if (await waitForPidDead(pid, graceMs)) return;
  try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
  await waitForPidDead(pid, killGraceMs);
}

async function terminateTestChild(child: ChildProcess): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    await terminateTestPid(child.pid);
  }
}

function readJsonPid(filePath: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pid?: unknown };
    return isValidPid(parsed.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

function collectBaseDirPids(baseDir: string): { helperPids: Set<number>; daemonPids: Set<number> } {
  const helperPids = new Set<number>();
  const daemonPids = new Set<number>();

  try {
    for (const file of fs.readdirSync(baseDir)) {
      if (!file.startsWith("checkpoint-") || !file.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(baseDir, file), "utf8")) as {
          parentPid?: unknown;
          childPid?: unknown;
        };
        if (isValidPid(parsed.parentPid)) helperPids.add(parsed.parentPid);
        if (isValidPid(parsed.childPid)) daemonPids.add(parsed.childPid);
      } catch { /* ignore partial/missing checkpoint */ }
    }
  } catch { /* baseDir missing */ }

  const daemonsRoot = path.join(baseDir, "daemons");
  const coarsePid = readJsonPid(path.join(daemonsRoot, ".start.lock"));
  if (coarsePid) helperPids.add(coarsePid);

  try {
    for (const entry of fs.readdirSync(daemonsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const machineDir = path.join(daemonsRoot, entry.name);
      for (const lockName of ["daemon.replace.lock", "daemon.launch.lock"]) {
        const lockPid = readJsonPid(path.join(machineDir, lockName));
        if (lockPid) helperPids.add(lockPid);
      }
      const daemonPid = readJsonPid(path.join(machineDir, "daemon.pid"));
      if (daemonPid) daemonPids.add(daemonPid);
    }
  } catch { /* daemons dir missing */ }

  return { helperPids, daemonPids };
}

export async function cleanupDaemonTestBaseDir(
  baseDir: string,
  opts: { extraPids?: Iterable<number>; removeDir?: boolean } = {},
): Promise<void> {
  const extraPids = new Set<number>(opts.extraPids ?? []);
  for (let pass = 0; pass < 3; pass++) {
    const { helperPids, daemonPids } = collectBaseDirPids(baseDir);
    for (const pid of extraPids) daemonPids.add(pid);

    let killedHelper = false;
    for (const pid of helperPids) {
      if (pid !== process.pid && isTestPidAlive(pid)) {
        killedHelper = true;
        await terminateTestPid(pid);
      }
    }
    for (const pid of daemonPids) {
      if (pid !== process.pid && isTestPidAlive(pid)) await terminateTestPid(pid);
    }
    if (!killedHelper) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (opts.removeDir !== false) {
    try { fs.rmSync(baseDir, RM_RETRY_OPTS); } catch { /* best-effort */ }
  }
}

export function createRealDaemonCleanupTracker() {
  const children = new Set<ChildProcess>();
  const dirs = new Map<string, { removePath: string; pids: Set<number> }>();

  return {
    trackChild(child: ChildProcess): ChildProcess {
      children.add(child);
      const release = () => { children.delete(child); };
      child.once("exit", release);
      child.once("error", release);
      return child;
    },
    trackDir(baseDir: string, removePath = baseDir): void {
      if (!dirs.has(baseDir)) dirs.set(baseDir, { removePath, pids: new Set<number>() });
    },
    recordPid(baseDir: string, pid: number): void {
      if (!isValidPid(pid)) return;
      const entry = dirs.get(baseDir);
      if (!entry) return;
      for (const prior of [...entry.pids]) {
        if (prior !== pid && !isTestPidAlive(prior)) entry.pids.delete(prior);
      }
      entry.pids.add(pid);
    },
    untrackPid(baseDir: string, pid: number): void {
      dirs.get(baseDir)?.pids.delete(pid);
    },
    pidsFor(baseDir: string): ReadonlySet<number> | undefined {
      return dirs.get(baseDir)?.pids;
    },
    untrackDir(baseDir: string): void {
      dirs.delete(baseDir);
    },
    async cleanupAll(opts: { removeDirs?: boolean } = {}): Promise<void> {
      const removeDirs = opts.removeDirs !== false;
      for (const child of [...children]) await terminateTestChild(child);
      children.clear();
      for (const [baseDir, entry] of [...dirs]) {
        await cleanupDaemonTestBaseDir(baseDir, { extraPids: entry.pids, removeDir: false });
        if (removeDirs) {
          dirs.delete(baseDir);
          try { fs.rmSync(entry.removePath, RM_RETRY_OPTS); } catch { /* best-effort */ }
        }
      }
    },
  };
}
