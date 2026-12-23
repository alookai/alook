import { readDaemonOwnership, sameDaemonOwnership } from "./daemon-ownership.js";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { readDaemonVersion } from "../version.js";
import { ALOOK_INSTALL_SOURCE_ENV, resolveDaemonInstallSource } from "./daemon-install-source.js";
import { daemonResume } from "./daemon-start.js";
import { acquireDaemonReplacementLock, pidfilePathById, readDaemonLaunchRecord, readPidFile, removeReplacementLockIfMatches, stopExactDaemonPid } from "./daemon-state.js";
import { REQUEST_ID_PATTERN, type DaemonUpdateIntent, type NpmLaunchCommand, appendUpdateLog, envWithNodeDirOnPath, readIntent, removeIntentIfMatches, removeLastUpdateStatusMarker, resolveNpmLaunchCommand, packageSpec, fixedNpmArgs, openUpdateLog, writeLastUpdateStatusMarker } from "./daemon-self-update.js";
import { ALOOK_MANAGED_ROOT_ENV, ALOOK_RELEASE_CHANNEL_ENV, resolveDefaultManagedRoot } from "./managed-slot-store.js";
import { commitManagedSlotCurrentPointer, resolveManagedRollbackCommand } from "./managed-slot-update.js";

function currentPidTuple(baseDir: string, machineId: string): ReturnType<typeof readDaemonOwnership> {
  return readDaemonOwnership(readPidFile(pidfilePathById(baseDir, machineId)));
}

function removeOldPidfileIfMatches(baseDir: string, intent: DaemonUpdateIntent): void {
  const filePath = pidfilePathById(baseDir, intent.machineId);
  if (!sameDaemonOwnership(currentPidTuple(baseDir, intent.machineId), intent)) return;
  try { fs.unlinkSync(filePath); } catch {  }
}

async function runPinnedResume(args: {
  npmLaunch: NpmLaunchCommand;
  version: string;
  machineId: string;
  baseDir: string;
  requestId: string;
}): Promise<void> {
  const fd = openUpdateLog(args.baseDir, args.machineId);
  try {
    const child = spawn(args.npmLaunch.file, [
      ...args.npmLaunch.prefixArgs,
      ...fixedNpmArgs({
        packageSpec: packageSpec(args.baseDir, args.machineId, args.version),
        command: "resume",
        machineId: args.machineId,
        baseDir: args.baseDir,
        requestId: args.requestId,
      }),
    ], {
      env: sanitizeChildEnv(envWithNodeDirOnPath(process.env, process.execPath, process.platform)),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`rollback resume exited ${signal ?? code}`));
      });
    });
  } finally {
    fs.closeSync(fd);
  }
}

async function runManagedSlotRollbackResume(args: {
  managedRoot: string;
  priorVersion: string;
  releaseChannel?: string;
  machineId: string;
  baseDir: string;
  requestId: string;
}): Promise<void> {
  const rollback = resolveManagedRollbackCommand({
    managedRoot: args.managedRoot,
    priorVersion: args.priorVersion,
  });
  const fd = openUpdateLog(args.baseDir, args.machineId);
  try {
    const child = spawn(rollback.file, [
      rollback.cliEntryPath,
      "daemon",
      "resume",
      "--id",
      args.machineId,
      "--base-dir",
      args.baseDir,
      "--request-id",
      args.requestId,
    ], {
      env: sanitizeChildEnv(process.env, {
        NODE_OPTIONS: undefined,
        NODE_PATH: undefined,
        [ALOOK_INSTALL_SOURCE_ENV]: "managed-slot",
        [ALOOK_MANAGED_ROOT_ENV]: args.managedRoot,
        ...(args.releaseChannel ? { [ALOOK_RELEASE_CHANNEL_ENV]: args.releaseChannel } : {}),
      }),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(`managed rollback resume exited ${signal ?? code}`));
      });
    });
  } finally {
    fs.closeSync(fd);
  }
}

export async function daemonReplace(opts: {
  id: string;
  baseDir?: string;
  requestId: string;
}): Promise<void> {
  if (!REQUEST_ID_PATTERN.test(opts.requestId)) throw new Error("invalid replacement request id");
  const baseDir = opts.baseDir ?? process.env.ALOOK_DATA_DIR;
  if (!baseDir) throw new Error("daemon replace requires --base-dir");
  const intent = readIntent(baseDir, opts.id);
  if (intent.machineId !== opts.id || intent.requestId !== opts.requestId) {
    throw new Error("daemon update intent mismatch");
  }
  const launch = readDaemonLaunchRecord(baseDir, opts.id);
  const currentVersion = readDaemonVersion();
  if (!parseReleaseVersion(currentVersion) || !parseReleaseVersion(launch.daemonVersion)) {
    throw new Error("daemon replacement version is invalid");
  }
  if (currentVersion === launch.daemonVersion || !releaseVersionGte(currentVersion, launch.daemonVersion)) {
    appendUpdateLog(baseDir, opts.id, "replacement_not_newer", {
      currentVersion,
      priorVersion: launch.daemonVersion,
    });
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    return;
  }
  if (!sameDaemonOwnership(currentPidTuple(baseDir, opts.id), intent)) {
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    throw new Error("daemon ownership changed before replacement");
  }

  const installSource = resolveDaemonInstallSource({ explicit: launch.installSource });
  const isManaged = installSource === "managed-slot";
  const managedRoot = isManaged
    ? (intent.managedRoot ?? launch.managedRoot ?? resolveDefaultManagedRoot())
    : undefined;
  const npmLaunch = isManaged ? null : resolveNpmLaunchCommand();
  const acquired = acquireDaemonReplacementLock({ baseDir, machineId: opts.id, requestId: opts.requestId });
  let oldStopped = false;
  try {
    if (!sameDaemonOwnership(currentPidTuple(baseDir, opts.id), intent)) {
      throw new Error("daemon ownership changed after replacement lock");
    }
    appendUpdateLog(baseDir, opts.id, "replacement_started", {
      priorVersion: launch.daemonVersion,
      nextVersion: currentVersion,
      installSource,
    });
    await stopExactDaemonPid(intent.pid);
    oldStopped = true;
    removeOldPidfileIfMatches(baseDir, intent);
    try {
      await daemonResume({ id: opts.id, baseDir, requestId: opts.requestId });
      if (isManaged && managedRoot) {
        await commitManagedSlotCurrentPointer({
          managedRoot,
          nextVersion: currentVersion,
          previousVersion: launch.daemonVersion,
          minSecurityVersion: intent.minSecurityVersion,
          manifestTimestamp: intent.manifestTimestamp,
        });
      }
      appendUpdateLog(baseDir, opts.id, "replacement_ready", { version: currentVersion });
    } catch (error) {
      appendUpdateLog(baseDir, opts.id, "replacement_start_failed", { error });
      writeLastUpdateStatusMarker(baseDir, opts.id, {
        phase: "rolled_back",
        code: "rollback_ready",
        daemonVersion: launch.daemonVersion,
      });
      try {
        if (isManaged && managedRoot) {
          await runManagedSlotRollbackResume({
            managedRoot,
            priorVersion: launch.daemonVersion,
            releaseChannel: launch.releaseChannel,
            machineId: opts.id,
            baseDir,
            requestId: opts.requestId,
          });
        } else if (npmLaunch) {
          await runPinnedResume({
            npmLaunch,
            version: launch.daemonVersion,
            machineId: opts.id,
            baseDir,
            requestId: opts.requestId,
          });
        }
      } catch (rollbackError) {
        removeLastUpdateStatusMarker(baseDir, opts.id);
        throw rollbackError;
      }
      appendUpdateLog(baseDir, opts.id, "rollback_ready", { version: launch.daemonVersion });
    }
  } catch (error) {
    appendUpdateLog(baseDir, opts.id, oldStopped ? "replacement_terminal_failure" : "replacement_aborted", { error });
    throw error;
  } finally {
    removeIntentIfMatches(baseDir, opts.id, opts.requestId);
    removeReplacementLockIfMatches(acquired.path, acquired.lock);
  }
}
