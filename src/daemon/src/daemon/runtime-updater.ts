import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import { detectRuntimeInstallInfo, type RuntimeInstallInfo } from "@alook/agent-driver/host";
import type { HostReadyRuntime, MachineUpdateRuntimeCommand } from "@alook/shared/community-cli-contract";
import { envWithNodeDirOnPath } from "../cli/daemon-self-update.js";
import { getDriver } from "../drivers/index.js";
import type { Logger } from "../logger.js";

const DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS = 150_000;
const KILL_GRACE_MS = 5_000;
const SELF_UPDATE_ARGS: Partial<Record<BuiltinBackendId, readonly string[]>> = {
  claude: ["update"],
  "codex-cli": ["update"],
  opencode: ["upgrade"],
  agy: ["update"],
  grok: ["update"],
  cursor: ["update"],
};

export interface RuntimeUpdateSpawnSpec {
  readonly file: string;
  readonly args: readonly string[];
}

export interface RuntimeUpdaterDeps {
  readonly onRuntimeUpdated: (runtime: HostReadyRuntime) => void;
  readonly probeRuntime?: (runtimeId: BuiltinBackendId) => Promise<BackendProbe<BackendCapabilities>>;
  readonly detectInstall?: (runtimeId: BuiltinBackendId, version?: string) => RuntimeInstallInfo;
  readonly spawnProcess?: typeof spawn;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly nodePath?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly stopSignal?: AbortSignal;
  readonly logger?: Pick<Logger, "info" | "warn">;
}

const clampVer = (value: string | undefined) => value?.trim().slice(0, 64) || undefined;

export function resolveAllowlistedUpdateSpawnSpec(
  runtimeId: BuiltinBackendId,
  install: RuntimeInstallInfo,
  options: { platform?: NodeJS.Platform } = {},
): RuntimeUpdateSpawnSpec | null {
  const platform = options.platform ?? process.platform;
  const args = SELF_UPDATE_ARGS[runtimeId];
  const file = install.executablePath;
  const isAbs = Boolean(file && (platform === "win32" ? path.win32.isAbsolute(file) : path.posix.isAbsolute(file)));
  const isSafeWin = platform !== "win32" || Boolean(file && /\.exe$/i.test(file) && !/\.(?:cmd|bat)$/i.test(file));
  return install.updateCapability === "supported" && args && file && isAbs && isSafeWin ? { file, args } : null;
}

export class RuntimeUpdater {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: RuntimeUpdaterDeps) {}

  async handleCommand({ runtimeId }: MachineUpdateRuntimeCommand): Promise<void> {
    if (this.inFlight.has(runtimeId)) {
      this.deps.logger?.info("runtime update already in progress", { runtimeId });
      return;
    }

    this.inFlight.add(runtimeId);
    try {
      const platform = this.deps.platform ?? process.platform;
      const env = this.deps.env ?? process.env;
      const nodePath = this.deps.nodePath ?? process.execPath;
      const probeFn = this.deps.probeRuntime ?? ((id) => getDriver(id).probe());
      const detectFn =
        this.deps.detectInstall
        ?? ((id, version) => detectRuntimeInstallInfo(id, { env, platform, version }));

      const before = await probeFn(runtimeId);
      const beforeVersion = before.status === "healthy" ? before.version : undefined;
      const spec = resolveAllowlistedUpdateSpawnSpec(runtimeId, detectFn(runtimeId, beforeVersion), { platform });
      if (!spec) {
        this.deps.logger?.warn("runtime update not supported", { runtimeId });
        return;
      }

      const ok = await this.execute(runtimeId, spec, env, nodePath, platform);
      if (!ok) return;

      const refreshed = await probeFn(runtimeId);
      const refreshedVersion = refreshed.status === "healthy" ? refreshed.version : undefined;
      const after = refreshed.installMethod && refreshed.updateCapability
        ? refreshed
        : detectFn(runtimeId, refreshedVersion);
      const installFields = { installMethod: after.installMethod, updateCapability: after.updateCapability };

      if (refreshed.status === "healthy") {
        const version = clampVer(refreshed.version);
        this.deps.onRuntimeUpdated({
          id: runtimeId,
          status: "healthy",
          ...(version ? { version } : {}),
          ...installFields,
        });
        this.deps.logger?.info("runtime updated", { runtimeId, version });
      } else {
        this.deps.onRuntimeUpdated({
          id: runtimeId,
          status: "unhealthy",
          lastError: refreshed.error.code,
          lastErrorAt: new Date().toISOString(),
          ...installFields,
        });
        this.deps.logger?.warn("runtime unhealthy after update", { runtimeId, errorCode: refreshed.error.code });
      }
    } catch (error) {
      this.deps.logger?.warn("runtime update threw", {
        runtimeId,
        error: error instanceof Error ? error.name : "unknown_error",
      });
    } finally {
      this.inFlight.delete(runtimeId);
    }
  }

  private execute(
    runtimeId: BuiltinBackendId,
    spec: RuntimeUpdateSpawnSpec,
    baseEnv: NodeJS.ProcessEnv,
    nodePath: string,
    platform: NodeJS.Platform,
  ): Promise<boolean> {
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS;
    const killGraceMs = this.deps.killGraceMs ?? KILL_GRACE_MS;
    const spawnFn = this.deps.spawnProcess ?? spawn;
    const childEnv: NodeJS.ProcessEnv = { ...envWithNodeDirOnPath(baseEnv, nodePath, platform), CI: "1" };
    for (const key of Object.keys(childEnv)) {
      if (/^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(key)) delete childEnv[key];
    }

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let child: ChildProcess | null = null;
      const cancelTimers: Array<ReturnType<typeof setTimeout>> = [];
      const killTimers: Array<ReturnType<typeof setTimeout>> = [];

      const schedule = (list: Array<ReturnType<typeof setTimeout>>, fn: () => void, ms: number) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        list.push(handle);
      };
      const clearTimers = (list: Array<ReturnType<typeof setTimeout>>) => {
        for (const t of list) clearTimeout(t);
        list.length = 0;
      };
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimers(cancelTimers);
        this.deps.stopSignal?.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const terminateChild = (settleOnTimeout: boolean) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        try { child.kill("SIGTERM"); } catch { /* exited */ }
        schedule(killTimers, () => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* exited */ }
          }
          if (settleOnTimeout && !settled) {
            schedule(cancelTimers, () => finish(false), Math.min(killGraceMs, 1_000));
          }
        }, killGraceMs);
      };
      const onAbort = () => {
        aborted = true;
        this.deps.logger?.warn("runtime update cancelled", { runtimeId });
        terminateChild(false);
        finish(false);
      };

      if (this.deps.stopSignal?.aborted) return finish(false);
      try {
        child = spawnFn(spec.file, [...spec.args], {
          cwd: homedir(),
          env: childEnv,
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        });
      } catch (error) {
        this.deps.logger?.warn("runtime update spawn failed", {
          runtimeId,
          code: (error as NodeJS.ErrnoException | undefined)?.code ?? "spawn_failed",
        });
        return finish(false);
      }

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });
      schedule(cancelTimers, () => {
        timedOut = true;
        this.deps.logger?.warn("runtime update timed out", { runtimeId, timeoutMs });
        terminateChild(true);
      }, timeoutMs);

      const complete = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted || timedOut) return finish(false);
        if (code === 0) return finish(true);
        this.deps.logger?.warn("runtime update failed", { runtimeId, code, signal });
        finish(false);
      };

      child.once("error", (error) => {
        clearTimers(killTimers);
        this.deps.logger?.warn("runtime update process error", {
          runtimeId,
          code: (error as NodeJS.ErrnoException | undefined)?.code ?? "spawn_failed",
        });
        finish(false);
      });
      child.once("exit", (code, signal) => {
        clearTimers(killTimers);
        clearTimers(cancelTimers);
        if (!settled) schedule(cancelTimers, () => complete(code, signal), Math.min(killGraceMs, 1_000));
      });
      child.once("close", (code, signal) => {
        clearTimers(killTimers);
        complete(code, signal);
      });
    });
  }
}
