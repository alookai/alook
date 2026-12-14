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
import { envWithNodeDirOnPath, resolveNpmLaunchCommand, type NpmLaunchCommand } from "../cli/daemon-self-update.js";
import { getDriver } from "../drivers/index.js";
import type { Logger } from "../logger.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";

export const DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS = 150_000;
const KILL_GRACE_MS = 5_000;
const MAX_CAPTURE_BYTES = 16 * 1024;
const ALLOWED_NPM_PACKAGE: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "@anthropic-ai/claude-code",
  "codex-cli": "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};
const ALLOWED_BREW_TARGET: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "claude-code",
  "codex-cli": "codex",
  opencode: "opencode",
};
const ALLOWED_NATIVE_ARGS: Partial<Readonly<Record<BuiltinBackendId, readonly string[]>>> = {
  claude: ["update"],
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
  readonly detectInstall?: (runtimeId: BuiltinBackendId) => RuntimeInstallInfo;
  readonly resolveNpmCommand?: () => NpmLaunchCommand;
  readonly spawnProcess?: typeof spawn;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly nodePath?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly stopSignal?: AbortSignal;
  readonly logger?: Pick<Logger, "info" | "warn">;
}

type ExecOutcome = { ok: true } | { ok: false; errorCode: string; errorMessage: string };
const clampVersion = (v: string | undefined): string | undefined => v?.trim().slice(0, 64) || undefined;

function redactText(raw: string, homeDirPath: string): string {
  const escapedHome = homeDirPath.length > 1
    ? new RegExp(homeDirPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")
    : null;
  return (escapedHome ? raw.replace(escapedHome, "~") : raw)
    .replace(/((?:https?|socks5?h?):\/\/)[^\s/]+@/gi, "$1[redacted]@")
    .replace(/(_authToken|_auth|_password)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi, "[redacted-env]")
    .replace(/\b(?:cmk|cmt|crk|al)_[A-Za-z0-9_-]+\b/g, "[redacted-token]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pou]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|npm_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, "[redacted-token]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted-token]")
    .replace(/(?:\/Users\/[^/\s:'"]+|\/home\/[^/\s:'"]+|[A-Za-z]:\\Users\\[^\\\s:'"]+)/g, "~");
}

export function sanitizeRuntimeUpdateError(raw: string, homeDirPath: string = homedir()): string {
  const pre = redactText(raw.slice(-MAX_CAPTURE_BYTES), homeDirPath);
  const text = redactText(scrubRuntimeErrorDiagnosticText(pre.slice(-1_000)), homeDirPath)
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
  options: { resolveNpmCommand: () => NpmLaunchCommand; platform?: NodeJS.Platform },
): { ok: true; spec: RuntimeUpdateSpawnSpec } | { ok: false; errorCode: string; errorMessage: string } {
  const unsupported = () => ({
    ok: false as const,
    errorCode: "update_not_supported",
    errorMessage: `Automatic update is not supported for ${runtimeId} (${install.installMethod}).`,
  });
  if (install.updateCapability !== "supported") return unsupported();

  if (install.installMethod === "brew") {
    const target = ALLOWED_BREW_TARGET[runtimeId];
    return target ? { ok: true, spec: { file: "brew", args: ["upgrade", target] } } : unsupported();
  }
  if (install.installMethod === "pnpm") {
    const pkg = ALLOWED_NPM_PACKAGE[runtimeId];
    return pkg ? { ok: true, spec: { file: options.platform === "win32" ? "pnpm.exe" : "pnpm", args: ["add", "-g", `${pkg}@latest`] } } : unsupported();
  }
  if (install.installMethod === "native") {
    const args = ALLOWED_NATIVE_ARGS[runtimeId];
    const file = install.executablePath;
    const isAbs = file ? (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) : false;
    return args && file && isAbs ? { ok: true, spec: { file, args } } : unsupported();
  }
  if (install.installMethod === "npm") {
    const pkg = ALLOWED_NPM_PACKAGE[runtimeId];
    if (!pkg) return unsupported();
    try {
      const launch = options.resolveNpmCommand();
      return { ok: true, spec: { file: launch.file, args: [...launch.prefixArgs, "install", "-g", "--no-audit", "--no-fund", `${pkg}@latest`] } };
    } catch (error) {
      return { ok: false, errorCode: "package_manager_unavailable", errorMessage: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)) };
    }
  }
  return unsupported();
}

export class RuntimeUpdater {
  private readonly inFlight = new Set<string>();
  constructor(private readonly deps: RuntimeUpdaterDeps) {}

  async handleCommand(command: MachineUpdateRuntimeCommand): Promise<void> {
    const { requestId, runtimeId } = command;
    let previousVersion = clampVersion(this.deps.getKnownRuntime?.(runtimeId)?.version);
    const emit = (
      status: HostRuntimeUpdateStatusFrame["status"],
      extra: Partial<Pick<HostRuntimeUpdateStatusFrame, "newVersion" | "errorCode" | "errorMessage">> = {},
    ) => this.deps.reportStatus({ type: "runtime_update_status", requestId, runtimeId, status, ...(previousVersion ? { previousVersion } : {}), ...extra });

    if (this.inFlight.has(runtimeId)) {
      emit("failed", { errorCode: "update_already_in_progress", errorMessage: "An update is already in progress for this runtime." });
      return;
    }

    this.inFlight.add(runtimeId);
    try {
      emit("queued");
      const probeFn = this.deps.probeRuntime ?? ((id) => getDriver(id).probe());
      const detectFn = this.deps.detectInstall ?? ((id) => detectRuntimeInstallInfo(id));
      const before = await probeFn(runtimeId);
      if (before.status === "healthy" && before.version) previousVersion = clampVersion(before.version) ?? previousVersion;

      const platform = this.deps.platform ?? process.platform;
      const env = this.deps.env ?? process.env;
      const nodePath = this.deps.nodePath ?? process.execPath;
      const npmEnv = env.npm_execpath && !/^npm(?:-cli)?(?:\.(?:c?js|mjs|cmd|exe))?$/i.test(path.basename(env.npm_execpath))
        ? { ...env, npm_execpath: undefined }
        : env;
      const resolved = resolveAllowlistedUpdateSpawnSpec(runtimeId, detectFn(runtimeId), {
        platform,
        resolveNpmCommand: this.deps.resolveNpmCommand ?? (() => resolveNpmLaunchCommand({ env: npmEnv, platform, nodePath })),
      });
      if (!resolved.ok) {
        emit("failed", { errorCode: resolved.errorCode, errorMessage: sanitizeRuntimeUpdateError(resolved.errorMessage) });
        return;
      }

      emit("updating");
      const execResult = await this.execute(resolved.spec, env, nodePath, platform);
      if (!execResult.ok) {
        emit("failed", { errorCode: execResult.errorCode, errorMessage: sanitizeRuntimeUpdateError(execResult.errorMessage) });
        return;
      }

      const refreshed = await probeFn(runtimeId);
      const after = refreshed.installMethod && refreshed.updateCapability
        ? { installMethod: refreshed.installMethod, updateCapability: refreshed.updateCapability }
        : detectFn(runtimeId);
      const installFields = { installMethod: after.installMethod, updateCapability: after.updateCapability };

      if (refreshed.status === "healthy") {
        const newVersion = clampVersion(refreshed.version);
        this.deps.onRuntimeUpdated({ id: runtimeId, status: "healthy", ...(newVersion ? { version: newVersion } : {}), ...installFields });
        emit("succeeded", newVersion ? { newVersion } : {});
        this.deps.logger?.info("runtime updated", { runtimeId, previousVersion, newVersion });
      } else {
        this.deps.onRuntimeUpdated({ id: runtimeId, status: "unhealthy", lastError: refreshed.error.code, lastErrorAt: new Date().toISOString(), ...installFields });
        emit("failed", { errorCode: "post_update_probe_failed", errorMessage: sanitizeRuntimeUpdateError(`Update completed but ${runtimeId} health check failed (${refreshed.error.code}).`) });
      }
    } catch (error) {
      const sanitized = sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error));
      this.deps.logger?.warn("runtime update threw", { runtimeId, error: sanitized });
      emit("failed", { errorCode: "update_failed", errorMessage: sanitized });
    } finally {
      this.inFlight.delete(runtimeId);
    }
  }

  private execute(spec: RuntimeUpdateSpawnSpec, baseEnv: NodeJS.ProcessEnv, nodePath: string, platform: NodeJS.Platform): Promise<ExecOutcome> {
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS;
    const killGraceMs = this.deps.killGraceMs ?? KILL_GRACE_MS;
    const spawnFn = this.deps.spawnProcess ?? spawn;
    const childEnv = { ...envWithNodeDirOnPath(baseEnv, nodePath, platform), CI: "1" };

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let output = "";
      let child: ChildProcess | null = null;
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const after = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); timers.push(t); };
      const finish = (result: ExecOutcome) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        this.deps.stopSignal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const killChild = (settleAsTimeout: boolean) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        try { child.kill("SIGTERM"); } catch { /* exited */ }
        after(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch { /* exited */ }
          }
          if (settleAsTimeout) finish({ ok: false, errorCode: "update_timeout", errorMessage: `Runtime update timed out after ${Math.round(timeoutMs / 1000)}s.` });
        }, killGraceMs);
      };
      const onAbort = () => {
        aborted = true;
        killChild(false);
        finish({ ok: false, errorCode: "update_cancelled", errorMessage: "Runtime update cancelled because daemon is stopping." });
      };

      if (this.deps.stopSignal?.aborted) return onAbort();
      try {
        // Security invariant: ALWAYS shell: false, windowsHide: true, cwd: homedir().
        child = spawnFn(spec.file, [...spec.args], { cwd: homedir(), env: childEnv, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (error) {
        return finish({ ok: false, errorCode: "spawn_failed", errorMessage: error instanceof Error ? error.message : String(error) });
      }

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });
      const onData = (chunk: Buffer | string) => { output = (output + String(chunk)).slice(-MAX_CAPTURE_BYTES); };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
      after(() => { timedOut = true; killChild(true); }, timeoutMs);

      const complete = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted) return finish({ ok: false, errorCode: "update_cancelled", errorMessage: "Runtime update cancelled because daemon is stopping." });
        if (timedOut) return finish({ ok: false, errorCode: "update_timeout", errorMessage: `Runtime update timed out after ${Math.round(timeoutMs / 1000)}s.` });
        if (code === 0) return finish({ ok: true });
        const detail = output.trim();
        finish({ ok: false, errorCode: "update_failed", errorMessage: `${signal ? `Updater terminated by ${signal}` : `Updater exited with code ${code ?? "unknown"}`}${detail ? `: ${detail}` : ""}` });
      };
      child.once("error", (error) => finish({ ok: false, errorCode: "spawn_failed", errorMessage: error instanceof Error ? error.message : String(error) }));
      child.once("exit", (code, signal) => { if (!settled) after(() => complete(code, signal), Math.min(killGraceMs, 1_000)); });
      child.once("close", complete);
    });
  }
}
