import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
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
import {
  envWithNodeDirOnPath,
  resolveNpmLaunchCommand,
  type NpmLaunchCommand,
  type NpmLaunchFileProbe,
} from "../cli/daemon-self-update.js";
import { getDriver } from "../drivers/index.js";
import type { Logger } from "../logger.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";

export const DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS = 150_000;
const KILL_GRACE_MS = 5_000;
const MAX_CAPTURE_BYTES = 16 * 1024;
const ALLOWED_NPM: Partial<Record<BuiltinBackendId, string>> = {
  claude: "@anthropic-ai/claude-code",
  "codex-cli": "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};
const ALLOWED_BREW: Partial<Record<BuiltinBackendId, string>> = {
  claude: "claude-code", "codex-cli": "codex", opencode: "opencode",
};
const ALLOWED_NATIVE: Partial<Record<BuiltinBackendId, readonly string[]>> = {
  claude: ["update"], opencode: ["upgrade"],
};
const defaultFileProbe: NpmLaunchFileProbe = {
  isFile: (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } },
  isExecutable: (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } },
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
  readonly resolvePnpmCommand?: () => NpmLaunchCommand;
  readonly resolveBrewCommand?: () => string;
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

export function resolvePnpmLaunchCommand(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  probe?: NpmLaunchFileProbe;
} = {}): NpmLaunchCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const probe = options.probe ?? defaultFileProbe;
  const api = platform === "win32" ? path.win32 : path.posix;
  const names = platform === "win32" ? ["pnpm.exe", "pnpm.cjs", "pnpm.cmd", "pnpm.bat"] : ["pnpm"];
  const pathKey = platform === "win32"
    ? (Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH")
    : "PATH";
  const dirs = [env.PNPM_HOME?.trim(), api.dirname(nodePath), ...(env[pathKey]?.split(api.delimiter) ?? [])]
    .filter((d): d is string => Boolean(d && api.isAbsolute(d)));

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = api.join(dir, name);
      if (!probe.isFile(candidate)) continue;
      const ext = api.extname(candidate).toLowerCase();
      if ([".js", ".cjs", ".mjs"].includes(ext)) return { file: nodePath, prefixArgs: [candidate] };
      if (platform === "win32" && [".cmd", ".bat"].includes(ext)) {
        for (const s of [api.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs"), api.join(dir, "dist", "pnpm.cjs")]) {
          if (probe.isFile(s)) return { file: nodePath, prefixArgs: [s] };
        }
        continue;
      }
      if (platform === "win32" || probe.isExecutable(candidate)) return { file: candidate, prefixArgs: [] };
    }
  }
  throw new Error("No safe pnpm executable found on PATH or PNPM_HOME.");
}

export function resolveBrewCommand(options: {
  platform?: NodeJS.Platform;
  probe?: NpmLaunchFileProbe;
} = {}): string {
  const platform = options.platform ?? process.platform;
  const probe = options.probe ?? defaultFileProbe;
  const candidates = platform === "darwin"
    ? ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
    : platform === "linux"
      ? ["/home/linuxbrew/.linuxbrew/bin/brew"]
      : [];
  for (const candidate of candidates) {
    if (probe.isFile(candidate) && probe.isExecutable(candidate)) return candidate;
  }
  return "brew";
}

export function resolveAllowlistedUpdateSpawnSpec(
  runtimeId: BuiltinBackendId,
  install: RuntimeInstallInfo,
  options: {
    resolveNpmCommand: () => NpmLaunchCommand;
    resolvePnpmCommand?: () => NpmLaunchCommand;
    resolveBrewCommand?: () => string;
    platform?: NodeJS.Platform;
  },
): { ok: true; spec: RuntimeUpdateSpawnSpec } | { ok: false; errorCode: string; errorMessage: string } {
  const unsupported = () => ({
    ok: false as const,
    errorCode: "update_not_supported",
    errorMessage: `Automatic update is not supported for ${runtimeId} (${install.installMethod}).`,
  });
  const platform = options.platform ?? process.platform;
  if (install.updateCapability !== "supported") return unsupported();

  if (install.installMethod === "brew") {
    const target = ALLOWED_BREW[runtimeId];
    if (!target) return unsupported();
    const file = (options.resolveBrewCommand ?? (() => resolveBrewCommand({ platform })))();
    return { ok: true, spec: { file, args: ["upgrade", target] } };
  }
  if (install.installMethod === "pnpm" || install.installMethod === "npm") {
    const pkg = ALLOWED_NPM[runtimeId];
    if (!pkg) return unsupported();
    try {
      const launch = install.installMethod === "npm"
        ? options.resolveNpmCommand()
        : (options.resolvePnpmCommand ?? (() => resolvePnpmLaunchCommand({ platform })))();
      const args = install.installMethod === "npm"
        ? ["install", "-g", "--no-audit", "--no-fund", `${pkg}@latest`]
        : ["add", "-g", `${pkg}@latest`];
      return { ok: true, spec: { file: launch.file, args: [...launch.prefixArgs, ...args] } };
    } catch (error) {
      return {
        ok: false,
        errorCode: "package_manager_unavailable",
        errorMessage: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)),
      };
    }
  }
  if (install.installMethod === "native") {
    const args = ALLOWED_NATIVE[runtimeId];
    const file = install.executablePath;
    const isAbs = file ? (path.posix.isAbsolute(file) || path.win32.isAbsolute(file)) : false;
    const isWinShim = platform === "win32" && Boolean(file && /\.(?:cmd|bat)$/i.test(file));
    return args && file && isAbs && !isWinShim ? { ok: true, spec: { file, args } } : unsupported();
  }
  return unsupported();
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
      const detectFn = this.deps.detectInstall ?? ((id) => detectRuntimeInstallInfo(id, { env, platform, nodePath }));
      const before = await probeFn(runtimeId);
      if (before.status === "healthy" && before.version) {
        previousVersion = clampVer(before.version) ?? previousVersion;
      }

      const pathApi = platform === "win32" ? path.win32 : path.posix;
      const npmEnv = env.npm_execpath
        && !/^npm(?:-cli)?(?:\.(?:c?js|mjs|cmd|exe))?$/i.test(pathApi.basename(env.npm_execpath))
        ? { ...env, npm_execpath: undefined }
        : env;

      const resolved = resolveAllowlistedUpdateSpawnSpec(runtimeId, detectFn(runtimeId), {
        platform,
        resolveNpmCommand:
          this.deps.resolveNpmCommand ?? (() => resolveNpmLaunchCommand({ env: npmEnv, platform, nodePath })),
        resolvePnpmCommand:
          this.deps.resolvePnpmCommand ?? (() => resolvePnpmLaunchCommand({ env, platform, nodePath })),
        resolveBrewCommand:
          this.deps.resolveBrewCommand ?? (() => resolveBrewCommand({ platform })),
      });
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
      const after = refreshed.installMethod && refreshed.updateCapability ? refreshed : detectFn(runtimeId);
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
        // Security invariant: ALWAYS shell: false, windowsHide: true, cwd: homedir().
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
