import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import { detectRuntimeInstallInfo, type RuntimeInstallInfo } from "@alook/agent-driver/host";
import {
  RUNTIME_UPDATE_ERROR_MESSAGE_MAX,
  type HostReadyRuntime,
  type HostRuntimeUpdateStatusFrame,
  type MachineUpdateRuntimeCommand,
} from "@alook/shared/community-cli-contract";
import { envWithNodeDirOnPath } from "../cli/daemon-self-update.js";
import { getDriver } from "../drivers/index.js";
import type { Logger } from "../logger.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";

export const DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS = 150_000;
const KILL_GRACE_MS = 5_000;
const MAX_CAPTURE_BYTES = 16 * 1024;
const SELF_UPDATE_ARGS: Partial<Record<BuiltinBackendId, readonly string[]>> = {
  claude: ["update"],
  "codex-cli": ["update"],
  opencode: ["upgrade"],
};

export interface RuntimeUpdateSpawnSpec {
  readonly file: string;
  readonly args: readonly string[];
}

export interface RuntimeUpdaterDeps {
  readonly reportStatus: (frame: HostRuntimeUpdateStatusFrame) => void;
  readonly onRuntimeUpdated: (runtime: HostReadyRuntime) => void;
  readonly getKnownRuntime?: (runtimeId: string) => HostReadyRuntime | undefined;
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

type Outcome = { ok: true } | { ok: false; errorCode: string; errorMessage: string };
const clampVer = (value: string | undefined) => value?.trim().slice(0, 64) || undefined;

function redact(raw: string, home: string): string {
  const escaped = home.length > 1
    ? raw.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "~")
    : raw;
  return escaped
    .replace(/((?:https?|socks5?h?):\/\/)[^\s/]+@/gi, "$1[redacted]@")
    .replace(/(_authToken|_auth|_password)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi, "$1=[redacted]")
    .replace(
      /\b[A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi,
      "[redacted-env]",
    )
    .replace(
      /\b(?:(?:cmk|cmt|crk|al)_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|gh[pou]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|npm_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
      "[redacted-token]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted-token]")
    .replace(/(?:\/Users\/[^/\s:'"]+|\/home\/[^/\s:'"]+|[A-Za-z]:\\Users\\[^\\\s:'"]+)/g, "~");
}

export function sanitizeRuntimeUpdateError(raw: string, home: string = homedir()): string {
  const preRedacted = redact(raw.slice(-MAX_CAPTURE_BYTES), home);
  const text = redact(scrubRuntimeErrorDiagnosticText(preRedacted.slice(-1_000)), home)
    .replace(/[\r\n\t\u0000-\u001f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!text) return "Runtime update failed.";
  return text.length <= RUNTIME_UPDATE_ERROR_MESSAGE_MAX
    ? text
    : `…${text.slice(-(RUNTIME_UPDATE_ERROR_MESSAGE_MAX - 1)).trimStart()}`;
}

export function resolveAllowlistedUpdateSpawnSpec(
  runtimeId: BuiltinBackendId,
  install: RuntimeInstallInfo,
  options: { platform?: NodeJS.Platform } = {},
): { ok: true; spec: RuntimeUpdateSpawnSpec } | { ok: false; errorCode: string; errorMessage: string } {
  const platform = options.platform ?? process.platform;
  const args = SELF_UPDATE_ARGS[runtimeId];
  const file = install.executablePath;
  const isAbs = Boolean(file && (platform === "win32" ? path.win32.isAbsolute(file) : path.posix.isAbsolute(file)));
  const isSafeWin = platform !== "win32" || Boolean(file && /\.exe$/i.test(file) && !/\.(?:cmd|bat)$/i.test(file));
  if (install.updateCapability === "supported" && args && file && isAbs && isSafeWin) {
    return { ok: true, spec: { file, args } };
  }
  return {
    ok: false,
    errorCode: "update_not_supported",
    errorMessage: `Automatic update is not supported for ${runtimeId} (${install.installMethod}).`,
  };
}

export class RuntimeUpdater {
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: RuntimeUpdaterDeps) {}

  async handleCommand({ requestId, runtimeId }: MachineUpdateRuntimeCommand): Promise<void> {
    let previousVersion = clampVer(this.deps.getKnownRuntime?.(runtimeId)?.version);
    const emit = (
      status: HostRuntimeUpdateStatusFrame["status"],
      extra: Partial<Pick<HostRuntimeUpdateStatusFrame, "newVersion" | "errorCode" | "errorMessage">> = {},
    ) => {
      this.deps.reportStatus({
        type: "runtime_update_status",
        requestId,
        runtimeId,
        status,
        ...(previousVersion ? { previousVersion } : {}),
        ...extra,
      });
    };

    if (this.inFlight.has(runtimeId)) {
      emit("failed", {
        errorCode: "update_already_in_progress",
        errorMessage: "An update is already in progress for this runtime.",
      });
      return;
    }

    this.inFlight.add(runtimeId);
    try {
      emit("queued");
      const platform = this.deps.platform ?? process.platform;
      const env = this.deps.env ?? process.env;
      const nodePath = this.deps.nodePath ?? process.execPath;
      const probeFn = this.deps.probeRuntime ?? ((id) => getDriver(id).probe());
      const detectFn =
        this.deps.detectInstall
        ?? ((id, version) => detectRuntimeInstallInfo(id, { env, platform, version }));
      const before = await probeFn(runtimeId);
      const beforeVersion = before.status === "healthy" ? before.version : undefined;
      if (beforeVersion) {
        previousVersion = clampVer(beforeVersion) ?? previousVersion;
      }

      const resolved = resolveAllowlistedUpdateSpawnSpec(
        runtimeId,
        detectFn(runtimeId, beforeVersion),
        { platform },
      );
      if (!resolved.ok) {
        emit("failed", { errorCode: resolved.errorCode, errorMessage: sanitizeRuntimeUpdateError(resolved.errorMessage) });
        return;
      }

      emit("updating");
      const res = await this.execute(resolved.spec, env, nodePath, platform);
      if (!res.ok) {
        emit("failed", { errorCode: res.errorCode, errorMessage: sanitizeRuntimeUpdateError(res.errorMessage) });
        return;
      }

      const refreshed = await probeFn(runtimeId);
      const refreshedVersion = refreshed.status === "healthy" ? refreshed.version : undefined;
      const after = refreshed.installMethod && refreshed.updateCapability
        ? refreshed
        : detectFn(runtimeId, refreshedVersion);
      const installFields = { installMethod: after.installMethod, updateCapability: after.updateCapability };
      if (refreshed.status === "healthy") {
        const newVersion = clampVer(refreshed.version);
        this.deps.onRuntimeUpdated({
          id: runtimeId,
          status: "healthy",
          ...(newVersion ? { version: newVersion } : {}),
          ...installFields,
        });
        emit("succeeded", newVersion ? { newVersion } : {});
        this.deps.logger?.info("runtime updated", { runtimeId, previousVersion, newVersion });
      } else {
        this.deps.onRuntimeUpdated({
          id: runtimeId,
          status: "unhealthy",
          lastError: refreshed.error.code,
          lastErrorAt: new Date().toISOString(),
          ...installFields,
        });
        emit("failed", {
          errorCode: "post_update_probe_failed",
          errorMessage: sanitizeRuntimeUpdateError(
            `Update completed but ${runtimeId} health check failed (${refreshed.error.code}).`,
          ),
        });
      }
    } catch (error) {
      const msg = sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error));
      this.deps.logger?.warn("runtime update threw", { runtimeId, error: msg });
      emit("failed", { errorCode: "update_failed", errorMessage: msg });
    } finally {
      this.inFlight.delete(runtimeId);
    }
  }

  private execute(
    spec: RuntimeUpdateSpawnSpec,
    baseEnv: NodeJS.ProcessEnv,
    nodePath: string,
    platform: NodeJS.Platform,
  ): Promise<Outcome> {
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS;
    const killGraceMs = this.deps.killGraceMs ?? KILL_GRACE_MS;
    const spawnFn = this.deps.spawnProcess ?? spawn;
    const childEnv = { ...envWithNodeDirOnPath(baseEnv, nodePath, platform), CI: "1" };
    const cancelled: Outcome = {
      ok: false,
      errorCode: "update_cancelled",
      errorMessage: "Runtime update cancelled because daemon is stopping.",
    };
    const timedOutOutcome: Outcome = {
      ok: false,
      errorCode: "update_timeout",
      errorMessage: `Runtime update timed out after ${Math.round(timeoutMs / 1000)}s.`,
    };

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stdoutTail = "";
      let stderrTail = "";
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
      const finish = (result: Outcome) => {
        if (settled) return;
        settled = true;
        clearTimers(cancelTimers);
        this.deps.stopSignal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const terminateChild = (settleAsTimeout: boolean) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        try { child.kill("SIGTERM"); } catch { /* exited */ }
        schedule(killTimers, () => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* exited */ }
          }
          if (settleAsTimeout && !settled) {
            schedule(cancelTimers, () => finish(timedOutOutcome), Math.min(killGraceMs, 1_000));
          }
        }, killGraceMs);
      };
      const onAbort = () => {
        aborted = true;
        terminateChild(false);
        finish(cancelled);
      };

      if (this.deps.stopSignal?.aborted) return finish(cancelled);
      try {
        child = spawnFn(spec.file, [...spec.args], {
          cwd: homedir(),
          env: childEnv,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        return finish({
          ok: false,
          errorCode: "spawn_failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutTail = (stdoutTail + String(chunk)).slice(-MAX_CAPTURE_BYTES);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = (stderrTail + String(chunk)).slice(-MAX_CAPTURE_BYTES);
      });
      schedule(cancelTimers, () => { timedOut = true; terminateChild(true); }, timeoutMs);

      const complete = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted) return finish(cancelled);
        if (timedOut) return finish(timedOutOutcome);
        if (code === 0) return finish({ ok: true });
        const detail = stderrTail.trim() || stdoutTail.trim();
        const prefix = signal ? `Updater terminated by ${signal}` : `Updater exited with code ${code ?? "unknown"}`;
        finish({ ok: false, errorCode: "update_failed", errorMessage: detail ? `${prefix}: ${detail}` : prefix });
      };

      child.once("error", (error) => {
        clearTimers(killTimers);
        finish({
          ok: false,
          errorCode: "spawn_failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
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
