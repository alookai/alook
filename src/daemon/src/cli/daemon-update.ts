import { readDaemonOwnership, sameDaemonOwnership } from "./daemon-ownership.js";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { consumeEnvVarCaseInsensitive, sanitizeChildEnv } from "@alook/shared/child-env";
import { LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV } from "../auth/daemon-gateway.js";
import { readDaemonVersion } from "../version.js";
import { resolveDaemonInstallSource } from "./daemon-install-source.js";
import { daemonResume } from "./daemon-start.js";
import { acquireDaemonReplacementLock, isValidExternalPid, pidfilePathById, probeRawPidLiveness, readDaemonLaunchRecord, readPidFile, removeReplacementLockIfMatches, resolveWindowsTaskkillExe, stopExactDaemonPid } from "./daemon-state.js";
import { assertManagedSlotRollbackAllowed, commitManagedSlotPointer, managedSlotEntryPath, readManagedCurrentPointer, resolveManagedRoot, rollbackManagedSlotPointer, withManagedCurrentLock } from "./managed-slot-update.js";
import { REQUEST_ID_PATTERN, type DaemonUpdateIntent, appendUpdateLog, envWithNodeDirOnPath, readIntent, removeIntentIfMatches, removeLastUpdateStatusMarker, resolveNpmLaunchCommand, packageSpec, fixedNpmArgs, openUpdateLog, writeLastUpdateStatusMarker } from "./daemon-self-update.js";

function currentPidTuple(baseDir: string, machineId: string): ReturnType<typeof readDaemonOwnership> {
  return readDaemonOwnership(readPidFile(pidfilePathById(baseDir, machineId)));
}

function removeOldPidfileIfMatches(baseDir: string, intent: DaemonUpdateIntent): void {
  const filePath = pidfilePathById(baseDir, intent.machineId);
  if (!sameDaemonOwnership(currentPidTuple(baseDir, intent.machineId), intent)) return;
  try { fs.unlinkSync(filePath); } catch {  }
}

function verifyIntentAndOwnership(baseDir: string, machineId: string, requestId: string, expected: DaemonUpdateIntent, stage: string): void {
  const latestIntent = readIntent(baseDir, machineId);
  if (
    latestIntent.machineId !== machineId
    || latestIntent.requestId !== requestId
    || !sameDaemonOwnership(latestIntent, expected)
  ) {
    throw new Error(`daemon update intent changed ${stage}`);
  }
  if (!sameDaemonOwnership(currentPidTuple(baseDir, machineId), expected)) {
    throw new Error(`daemon ownership changed ${stage}`);
  }
}

function buildNpmRollbackEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = envWithNodeDirOnPath(env, process.execPath, process.platform);
  for (const key of Object.keys(base)) {
    if (/^npm_config_prefer_(?:online|offline)$/i.test(key)) delete base[key];
  }
  base.npm_config_prefer_offline = "true";
  return base;
}

function terminateRollbackChild(child: ReturnType<typeof spawn>, env: NodeJS.ProcessEnv, signal: "SIGTERM" | "SIGKILL"): void {
  const fallbackKill = () => { try { child.kill("SIGKILL"); } catch { /* exited */ } };
  if (process.platform === "win32" && isValidExternalPid(child.pid)) {
    try {
      const killer = spawn(resolveWindowsTaskkillExe(env), ["/PID", String(child.pid), "/T", "/F"], {
        env: sanitizeChildEnv(env), shell: false, windowsHide: true, stdio: "ignore",
      });
      killer.once?.("error", fallbackKill);
      killer.once?.("exit", (code) => { if (code !== 0) fallbackKill(); });
      killer.unref?.();
      return;
    } catch { /* fallback below */ }
  }
  try { child.kill(signal); } catch { /* exited */ }
}

async function spawnRollbackResume(
  file: string, argv: string[], env: NodeJS.ProcessEnv, baseDir: string, machineId: string, timeoutMs = 25_000,
  nativeRebindSecret?: string,
): Promise<void> {
  const fd = openUpdateLog(baseDir, machineId);
  try {
    const child = spawn(file, argv, {
      env: sanitizeChildEnv(
        env,
        nativeRebindSecret ? { [LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV]: nativeRebindSecret } : undefined,
      ),
      shell: false, windowsHide: true, stdio: ["ignore", fd, fd],
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let graceTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(graceTimer);
        clearTimeout(drainTimer);
        if (err) reject(err);
        else resolve();
      };
      const waitForRollbackDeath = () => {
        drainTimer = setTimeout(() => {
          if (settled) return;
          const pid = child.pid;
          if (isValidExternalPid(pid) && probeRawPidLiveness(pid) !== "dead") {
            finish(Object.assign(new Error("rollback resume timed out (rollback_child_still_alive)"), { code: "rollback_child_still_alive" }));
          } else {
            finish(new Error("rollback resume timed out"));
          }
        }, Math.min(1_000, Math.max(60, timeoutMs)));
      };
      const timer = setTimeout(() => {
        timedOut = true;
        terminateRollbackChild(child, env, process.platform === "win32" ? "SIGKILL" : "SIGTERM");
        graceTimer = setTimeout(() => {
          terminateRollbackChild(child, env, "SIGKILL");
          waitForRollbackDeath();
        }, Math.min(2_000, Math.max(25, Math.floor(timeoutMs / 4))));
      }, timeoutMs);
      child.on("error", (err) => {
        if (child.pid === undefined) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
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
  const nativeRebindSecret = consumeEnvVarCaseInsensitive(LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV)?.trim();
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
  let keepLockForLiveRollback = false;
  try {
    verifyIntentAndOwnership(baseDir, opts.id, opts.requestId, intent, "after replacement lock");
    const managedCommitArgs = installSource === "managed-slot"
      ? { managedRoot: managedRoot!, livePriorVersion, nextVersion: currentVersion, minSecurityVersion: intent.minSecurityVersion ?? "", manifestTimestamp: intent.manifestTimestamp ?? NaN, publishedAt: intent.publishedAt || new Date().toISOString() }
      : null;
    let pointerChanged = false;
    if (managedCommitArgs) {
      if (intent.targetVersion !== currentVersion || !parseReleaseVersion(managedCommitArgs.minSecurityVersion) || !Number.isFinite(managedCommitArgs.manifestTimestamp)) {
        throw new Error("managed-slot update intent missing verified commit metadata");
      }
      pointerChanged = (await commitManagedSlotPointer(managedCommitArgs, opts.lockTimeoutMs)).pointerChanged;
    }
    try {
      verifyIntentAndOwnership(baseDir, opts.id, opts.requestId, intent, "before stopping daemon");
      appendUpdateLog(baseDir, opts.id, "replacement_started", { priorVersion: livePriorVersion, nextVersion: currentVersion, installSource });
      await stopExactDaemonPid(intent.pid);
    } catch (stopError) {
      if (managedCommitArgs && pointerChanged) {
        try { await rollbackManagedSlotPointer({ managedRoot: managedRoot!, failedVersion: currentVersion, livePriorVersion }, opts.lockTimeoutMs); } catch { /* best-effort */ }
      }
      throw stopError;
    }
    oldStopped = true;
    removeOldPidfileIfMatches(baseDir, intent);
    try {
      if (managedCommitArgs) {
        await withManagedCurrentLock(managedRoot!, () => {
          const cur = readManagedCurrentPointer(managedRoot!);
          if (!cur || !releaseVersionGte(currentVersion, cur.minSecurityVersion)) {
            throw Object.assign(
              new Error(`slot ${currentVersion} below current minSecurityVersion floor before resume`),
              { code: "downgrade_rejected" },
            );
          }
        }, opts.lockTimeoutMs);
      }
      await daemonResume({
        id: opts.id,
        baseDir,
        requestId: opts.requestId,
        ...(nativeRebindSecret ? { nativeRebindSecret } : {}),
      });
      appendUpdateLog(baseDir, opts.id, "replacement_ready", { version: currentVersion });
    } catch (error) {
      appendUpdateLog(baseDir, opts.id, "replacement_start_failed", { error });
      writeLastUpdateStatusMarker(baseDir, opts.id, { phase: "rolled_back", code: "rollback_ready", daemonVersion: livePriorVersion });
      try {
        if (installSource === "managed-slot") {
          if (pointerChanged) {
            const rolled = await rollbackManagedSlotPointer({ managedRoot: managedRoot!, failedVersion: currentVersion, livePriorVersion }, opts.lockTimeoutMs);
            if (!rolled) throw new Error(`cannot roll back managed slot from ${currentVersion} to ${livePriorVersion}`);
          } else {
            await withManagedCurrentLock(managedRoot!, () => assertManagedSlotRollbackAllowed(managedRoot!, livePriorVersion), opts.lockTimeoutMs);
          }
        }
        const [rbFile, rbArgs, rbEnv] = installSource === "managed-slot"
          ? [process.execPath, ["--use-system-ca", managedSlotEntryPath(managedRoot!, livePriorVersion), "daemon", "resume", "--id", opts.id, "--base-dir", baseDir, "--request-id", opts.requestId], { ...process.env, ALOOK_INSTALL_SOURCE: "managed-slot", ALOOK_MANAGED_ROOT: managedRoot!, ALOOK_DAEMON_SLOT_ID: livePriorVersion }]
          : [
            npmLaunch!.file,
            [
              ...npmLaunch!.prefixArgs,
              ...fixedNpmArgs({
                packageSpec: packageSpec(baseDir, opts.id, livePriorVersion),
                command: "resume",
                machineId: opts.id,
                baseDir,
                requestId: opts.requestId,
              }),
            ],
            buildNpmRollbackEnv(process.env),
          ];
        await spawnRollbackResume(rbFile, rbArgs, rbEnv, baseDir, opts.id, opts.rollbackTimeoutMs, nativeRebindSecret);
      } catch (rollbackError) {
        if ((rollbackError as { code?: unknown } | undefined)?.code === "rollback_child_still_alive") {
          keepLockForLiveRollback = true;
        } else {
          removeLastUpdateStatusMarker(baseDir, opts.id);
        }
        throw rollbackError;
      }
      appendUpdateLog(baseDir, opts.id, "rollback_ready", { version: livePriorVersion });
    }
  } catch (error) {
    appendUpdateLog(baseDir, opts.id, oldStopped ? "replacement_terminal_failure" : "replacement_aborted", { error });
    throw error;
  } finally {
    if (!keepLockForLiveRollback) {
      removeIntentIfMatches(baseDir, opts.id, opts.requestId);
      removeReplacementLockIfMatches(acquired.path, acquired.lock);
    }
  }
}
