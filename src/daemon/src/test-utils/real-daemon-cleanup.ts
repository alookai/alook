import { execFileSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeChildEnv } from "@alook/shared/child-env";

export function isTestPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "EPERM") return false;
  }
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

async function terminateTestPid(
  pid: number,
  opts: { graceMs?: number; killGraceMs?: number } = {},
): Promise<void> {
  if (!isTestPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ESRCH/EPERM handled by liveness poll */
  }
  if (await waitForPidDead(pid, opts.graceMs ?? 2_000)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    /* already exited */
  }
  await waitForPidDead(pid, opts.killGraceMs ?? 2_000);
}

export async function terminateTestChild(child: ChildProcess): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    await terminateTestPid(child.pid);
  }
}

function readJsonPid(filePath: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pid?: unknown };
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : null;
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
        if (typeof parsed.parentPid === "number" && parsed.parentPid > 0) helperPids.add(parsed.parentPid);
        if (typeof parsed.childPid === "number" && parsed.childPid > 0) daemonPids.add(parsed.childPid);
      } catch {
        /* ignore partial/missing checkpoint */
      }
    }
  } catch {
    /* baseDir missing */
  }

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
  } catch {
    /* daemons dir missing */
  }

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
      if (pid === process.pid) continue;
      if (isTestPidAlive(pid)) {
        killedHelper = true;
        await terminateTestPid(pid);
      }
    }
    for (const pid of daemonPids) {
      if (pid === process.pid) continue;
      if (isTestPidAlive(pid)) await terminateTestPid(pid);
    }
    if (!killedHelper) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (opts.removeDir !== false) {
    try {
      fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* best-effort */
    }
  }
}
