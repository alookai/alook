import { readDaemonOwnership, sameDaemonOwnership } from "./daemon-ownership.js";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { readDaemonVersion } from "../version.js";
import { resolveDaemonInstallSource } from "./daemon-install-source.js";
import { daemonResume } from "./daemon-start.js";
import { acquireDaemonReplacementLock, pidfilePathById, readDaemonLaunchRecord, readPidFile, removeReplacementLockIfMatches, stopExactDaemonPid } from "./daemon-state.js";
import { acquireManagedCurrentLock, assertManagedSlotRollbackAllowed, commitManagedSlotPointerUnlocked, managedSlotEntryPath, resolveManagedRoot, rollbackManagedSlotPointerUnlocked } from "./managed-slot-update.js";
import { REQUEST_ID_PATTERN, type DaemonUpdateIntent, appendUpdateLog, envWithNodeDirOnPath, readIntent, removeIntentIfMatches, removeLastUpdateStatusMarker, resolveNpmLaunchCommand, packageSpec, fixedNpmArgs, openUpdateLog, writeLastUpdateStatusMarker } from "./daemon-self-update.js";

function currentPidTuple(baseDir: string, machineId: string): ReturnType<typeof readDaemonOwnership> {
  return readDaemonOwnership(readPidFile(pidfilePathById(baseDir, machineId)));
}

function removeOldPidfileIfMatches(baseDir: string, intent: DaemonUpdateIntent): void {
  const filePath = pidfilePathById(baseDir, intent.machineId);
  if (!sameDaemonOwnership(currentPidTuple(baseDir, intent.machineId), intent)) return;
  try { fs.unlinkSync(filePath); } catch {  }
}

async function spawnRollbackResume(
  file: string, argv: string[], env: NodeJS.ProcessEnv, baseDir: string, machineId: string, timeoutMs = 25_000,
): Promise<void> {
  const fd = openUpdateLog(baseDir, machineId);
  try {
    const child = spawn(file, argv, { env: sanitizeChildEnv(env), shell: false, windowsHide: true, stdio: ["ignore", fd, fd] });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let graceTimer: NodeJS.Timeout | undefined;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(process.platform === "win32" ? "SIGKILL" : "SIGTERM"); } catch { /* exited */ }
        graceTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* exited */ }
          graceTimer = setTimeout(() => finish(new Error("rollback resume timed out")), Math.min(1_000, Math.max(60, timeoutMs)));
        }, Math.min(2_000, Math.max(25, Math.floor(timeoutMs / 4))));
      }, timeoutMs);
      child.once("error", finish);
      child.once("exit", (code, signal) => finish(
        timedOut ? new Error("rollback resume timed out") : code === 0 ? undefined : new Error(`rollback resume exited ${signal ?? code}`),
      ));
    });
  } finally {
    fs.closeSync(fd);
  }
}

export async function daemonReplace(opts: {
  id: string;
  baseDir?: string;
  requestId: string;
  lockTimeoutMs?: number;
  rollbackTimeoutMs?: number;
}): Promise<void> {
  if (!REQUEST_ID_PATTERN.test(opts.requestId)) throw new Error("invalid replacement request id");
  const baseDir = opts.baseDir ?? process.env.ALOOK_DATA_DIR;
  if (!baseDir) throw new Error("daemon replace requires --base-dir");
  const intent = readIntent(baseDir, opts.id);
  if (intent.machineId !== opts.id || intent.requestId !== opts.requestId) {
    throw new Error("daemon update intent mismatch");
  }
  const launch = readDaemonLaunchRecord(baseDir, opts.id);
  const installSource = resolveDaemonInstallSource({ explicit: launch.installSource });
  const currentVersion = readDaemonVersion();
  const livePriorVersion = intent.priorVersion && parseReleaseVersion(intent.priorVersion) ? intent.priorVersion : launch.daemonVersion;
  if (!parseReleaseVersion(currentVersion) || !parseReleaseVersion(livePriorVersion)) throw new Error("daemon replacement version is invalid");
  if (currentVersion === livePriorVersion || !releaseVersionGte(currentVersion, livePriorVersion)) {
    appendUpdateLog(baseDir, opts.id, "replacement_not_newer", { currentVersion, priorVersion: livePriorVersion });
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    return;
  }
  if (!sameDaemonOwnership(currentPidTuple(baseDir, opts.id), intent)) {
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    throw new Error("daemon ownership changed before replacement");
  }

  const npmLaunch = installSource === "managed-slot" ? null : resolveNpmLaunchCommand();
  const managedRoot = installSource === "managed-slot" ? resolveManagedRoot(process.env) : null;
  if (installSource === "managed-slot" && !managedRoot) throw new Error("managed runtime root unavailable for managed-slot replacement");
  const acquired = acquireDaemonReplacementLock({ baseDir, machineId: opts.id, requestId: opts.requestId });
  let oldStopped = false;
  let releaseManagedLock: (() => void) | null = null;
  try {
    if (!sameDaemonOwnership(currentPidTuple(baseDir, opts.id), intent)) {
      throw new Error("daemon ownership changed after replacement lock");
    }
    const managedCommitArgs = installSource === "managed-slot"
      ? { managedRoot: managedRoot!, livePriorVersion, nextVersion: currentVersion, minSecurityVersion: intent.minSecurityVersion ?? "", manifestTimestamp: intent.manifestTimestamp ?? NaN, publishedAt: intent.publishedAt || new Date().toISOString() }
      : null;
    if (managedCommitArgs) {
      if (intent.targetVersion !== currentVersion || !parseReleaseVersion(managedCommitArgs.minSecurityVersion) || !Number.isFinite(managedCommitArgs.manifestTimestamp)) {
        throw new Error("managed-slot update intent missing verified commit metadata");
      }
      releaseManagedLock = await acquireManagedCurrentLock(managedRoot!, opts.lockTimeoutMs);
      commitManagedSlotPointerUnlocked({ ...managedCommitArgs, dryRun: true });
    }
    appendUpdateLog(baseDir, opts.id, "replacement_started", { priorVersion: livePriorVersion, nextVersion: currentVersion, installSource });
    await stopExactDaemonPid(intent.pid);
    oldStopped = true;
    removeOldPidfileIfMatches(baseDir, intent);
    let pointerChanged = false;
    try {
      if (managedCommitArgs) pointerChanged = commitManagedSlotPointerUnlocked(managedCommitArgs).pointerChanged;
      await daemonResume({ id: opts.id, baseDir, requestId: opts.requestId });
      appendUpdateLog(baseDir, opts.id, "replacement_ready", { version: currentVersion });
    } catch (error) {
      appendUpdateLog(baseDir, opts.id, "replacement_start_failed", { error });
      writeLastUpdateStatusMarker(baseDir, opts.id, { phase: "rolled_back", code: "rollback_ready", daemonVersion: livePriorVersion });
      try {
        if (installSource === "managed-slot") {
          if (pointerChanged && !rollbackManagedSlotPointerUnlocked({ managedRoot: managedRoot!, failedVersion: currentVersion, livePriorVersion })) throw new Error(`cannot roll back managed slot from ${currentVersion} to ${livePriorVersion}`);
          if (!pointerChanged) assertManagedSlotRollbackAllowed(managedRoot!, livePriorVersion);
        }
        const [rbFile, rbArgs, rbEnv] = installSource === "managed-slot"
          ? [process.execPath, ["--use-system-ca", managedSlotEntryPath(managedRoot!, livePriorVersion), "daemon", "resume", "--id", opts.id, "--base-dir", baseDir, "--request-id", opts.requestId], { ...process.env, ALOOK_INSTALL_SOURCE: "managed-slot", ALOOK_MANAGED_ROOT: managedRoot!, ALOOK_DAEMON_SLOT_ID: livePriorVersion }]
          : [npmLaunch!.file, [...npmLaunch!.prefixArgs, ...fixedNpmArgs({ packageSpec: packageSpec(baseDir, opts.id, livePriorVersion), command: "resume", machineId: opts.id, baseDir, requestId: opts.requestId })], envWithNodeDirOnPath(process.env, process.execPath, process.platform)];
        await spawnRollbackResume(rbFile, rbArgs, rbEnv, baseDir, opts.id, opts.rollbackTimeoutMs);
      } catch (rollbackError) {
        removeLastUpdateStatusMarker(baseDir, opts.id);
        throw rollbackError;
      }
      appendUpdateLog(baseDir, opts.id, "rollback_ready", { version: livePriorVersion });
    }
  } catch (error) {
    appendUpdateLog(baseDir, opts.id, oldStopped ? "replacement_terminal_failure" : "replacement_aborted", { error });
    throw error;
  } finally {
    releaseManagedLock?.();
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    removeReplacementLockIfMatches(acquired.path, acquired.lock);
  }
}
