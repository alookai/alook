import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import {
  inspectBuiltinBackendInstallProvenance,
  type RuntimeInstallProvenance,
} from "@alook/agent-driver/host";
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

const ALLOWED_NPM_PACKAGE_BY_RUNTIME: Partial<Readonly<Record<BuiltinBackendId, string>>> = {
  claude: "@anthropic-ai/claude-code",
  "codex-cli": "@openai/codex",
  opencode: "opencode-ai",
  pi: "@earendil-works/pi-coding-agent",
};

const ALLOWED_NATIVE_UPDATE_ARGS: Partial<Readonly<Record<BuiltinBackendId, readonly string[]>>> = {
  claude: ["update"],
  opencode: ["upgrade"],
};

const defaultFileProbe: NpmLaunchFileProbe = {
  isFile(filePath) {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  isExecutable(filePath) {
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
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
  readonly inspectProvenance?: (runtimeId: BuiltinBackendId) => RuntimeInstallProvenance;
  readonly resolveNpmCommand?: () => NpmLaunchCommand;
  readonly resolvePnpmCommand?: () => NpmLaunchCommand;
  readonly spawnProcess?: typeof spawn;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly nodePath?: string;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly stopSignal?: AbortSignal;
  readonly logger?: Pick<Logger, "info" | "warn">;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const RUNTIME_UPDATE_VERSION_MAX = 64;

function clampVersion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= RUNTIME_UPDATE_VERSION_MAX
    ? trimmed
    : trimmed.slice(0, RUNTIME_UPDATE_VERSION_MAX);
}

function redactSensitiveUpdateText(raw: string, homeDirPath: string): string {
  let text = raw;
  if (homeDirPath && homeDirPath.length > 1) {
    text = text.replace(new RegExp(escapeRegExp(homeDirPath), "gi"), "~");
  }
  return text
    .replace(/((?:https?|socks5?h?):\/\/)[^\s/]+@/gi, "$1[redacted]@")
    .replace(/(_authToken|_auth|_password)\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASS|AUTH|CREDENTIAL)[A-Za-z0-9_]*=(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s'"]+)/gi, "[redacted-env]")
    .replace(/\b(?:cmk|cmt|crk|al)_[A-Za-z0-9_-]+\b/g, "[redacted-token]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pou]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|npm_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g, "[redacted-token]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [redacted-token]")
    .replace(/(?:\/Users\/[^/\s:'"]+|\/home\/[^/\s:'"]+|[A-Za-z]:\\Users\\[^\\\s:'"]+)/g, "~");
}

export function sanitizeRuntimeUpdateError(raw: string, homeDirPath: string = homedir()): string {
  // Redact on the full bounded buffer (<= 16 KiB) BEFORE slicing the tail so a secret
  // straddling the 1,000-char boundary cannot leave an unredacted trailing fragment.
  const bounded = raw.length > MAX_CAPTURE_BYTES ? raw.slice(-MAX_CAPTURE_BYTES) : raw;
  const preRedacted = redactSensitiveUpdateText(bounded, homeDirPath);
  const tailWindow = preRedacted.length > 1_000 ? preRedacted.slice(-1_000) : preRedacted;
  const scrubbed = scrubRuntimeErrorDiagnosticText(tailWindow);
  const text = redactSensitiveUpdateText(scrubbed, homeDirPath)
    .replace(/[\r\n\t\u0000-\u001f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!text) return "Runtime update failed.";
  if (text.length <= RUNTIME_UPDATE_ERROR_MESSAGE_MAX) return text;
  return `…${text.slice(-(RUNTIME_UPDATE_ERROR_MESSAGE_MAX - 1)).trimStart()}`;
}

export function sanitizeNpmResolverEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const execPath = env.npm_execpath?.trim();
  if (!execPath) return env;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const base = pathApi.basename(execPath);
  if (/^npm(?:-cli)?(?:\.(?:c?js|mjs|cmd|exe))?$/i.test(base)) {
    return env;
  }
  const rest = { ...env };
  delete rest.npm_execpath;
  return rest;
}

function pathEnvironmentKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

function launchFromPnpmPath(args: {
  pnpmPath: string;
  platform: NodeJS.Platform;
  nodePath: string;
  probe: NpmLaunchFileProbe;
}): NpmLaunchCommand | null {
  const pathApi = args.platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(args.pnpmPath) || !args.probe.isFile(args.pnpmPath)) return null;
  const ext = pathApi.extname(args.pnpmPath).toLowerCase();
  if ([".js", ".cjs", ".mjs"].includes(ext)) {
    return { file: args.nodePath, prefixArgs: [args.pnpmPath] };
  }
  if (args.platform === "win32" && [".cmd", ".bat"].includes(ext)) {
    const dir = pathApi.dirname(args.pnpmPath);
    for (const candidate of [
      pathApi.join(dir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
      pathApi.join(dir, "dist", "pnpm.cjs"),
    ]) {
      if (args.probe.isFile(candidate)) {
        return { file: args.nodePath, prefixArgs: [candidate] };
      }
    }
    return null;
  }
  if (args.platform !== "win32" && !args.probe.isExecutable(args.pnpmPath)) return null;
  return { file: args.pnpmPath, prefixArgs: [] };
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
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names = platform === "win32" ? ["pnpm.exe", "pnpm.cjs", "pnpm.cmd", "pnpm.bat"] : ["pnpm"];

  const directories: string[] = [];
  if (env.PNPM_HOME?.trim() && pathApi.isAbsolute(env.PNPM_HOME.trim())) {
    directories.push(env.PNPM_HOME.trim());
  }
  if (pathApi.isAbsolute(nodePath)) {
    directories.push(pathApi.dirname(nodePath));
  }
  const pathValue = env[pathEnvironmentKey(env, platform)];
  for (const dir of pathValue?.split(pathApi.delimiter) ?? []) {
    if (dir && pathApi.isAbsolute(dir)) directories.push(dir);
  }

  for (const directory of directories) {
    for (const name of names) {
      const launch = launchFromPnpmPath({
        pnpmPath: pathApi.join(directory, name),
        platform,
        nodePath,
        probe,
      });
      if (launch) return launch;
    }
  }
  throw new Error("No safe pnpm executable found on PATH or PNPM_HOME.");
}

function appendTail(current: string, chunk: string): string {
  const combined = current + chunk;
  return combined.length <= MAX_CAPTURE_BYTES
    ? combined
    : combined.slice(combined.length - MAX_CAPTURE_BYTES);
}

export function resolveAllowlistedUpdateSpawnSpec(
  runtimeId: BuiltinBackendId,
  provenance: RuntimeInstallProvenance,
  resolvers: {
    resolveNpmCommand: () => NpmLaunchCommand;
    resolvePnpmCommand: () => NpmLaunchCommand;
  },
): { ok: true; spec: RuntimeUpdateSpawnSpec } | { ok: false; errorCode: string; errorMessage: string } {
  if (provenance.updateCapability !== "supported") {
    return {
      ok: false,
      errorCode: "update_not_supported",
      errorMessage: `Automatic update is not supported for ${runtimeId} (${provenance.installMethod}).`,
    };
  }

  if (provenance.installMethod === "npm") {
    const pkg = ALLOWED_NPM_PACKAGE_BY_RUNTIME[runtimeId];
    if (!pkg) {
      return {
        ok: false,
        errorCode: "update_not_supported",
        errorMessage: `No verified npm package is allowlisted for ${runtimeId}.`,
      };
    }
    try {
      const npmLaunch = resolvers.resolveNpmCommand();
      return {
        ok: true,
        spec: {
          file: npmLaunch.file,
          args: [...npmLaunch.prefixArgs, "install", "-g", "--no-audit", "--no-fund", `${pkg}@latest`],
        },
      };
    } catch (error) {
      return {
        ok: false,
        errorCode: "package_manager_unavailable",
        errorMessage: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (provenance.installMethod === "pnpm") {
    const pkg = ALLOWED_NPM_PACKAGE_BY_RUNTIME[runtimeId];
    if (!pkg) {
      return {
        ok: false,
        errorCode: "update_not_supported",
        errorMessage: `No verified pnpm package is allowlisted for ${runtimeId}.`,
      };
    }
    try {
      const pnpmLaunch = resolvers.resolvePnpmCommand();
      return {
        ok: true,
        spec: {
          file: pnpmLaunch.file,
          args: [...pnpmLaunch.prefixArgs, "add", "-g", `${pkg}@latest`],
        },
      };
    } catch (error) {
      return {
        ok: false,
        errorCode: "package_manager_unavailable",
        errorMessage: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  if (provenance.installMethod === "native") {
    const nativeArgs = ALLOWED_NATIVE_UPDATE_ARGS[runtimeId];
    const verifiedPath = provenance.verifiedNativeExecutablePath;
    if (!nativeArgs || !verifiedPath) {
      return {
        ok: false,
        errorCode: "update_not_supported",
        errorMessage: `Native self-update is not verified for ${runtimeId}.`,
      };
    }
    return {
      ok: true,
      spec: {
        file: verifiedPath,
        args: nativeArgs,
      },
    };
  }

  return {
    ok: false,
    errorCode: "update_not_supported",
    errorMessage: `Automatic update is not supported for ${runtimeId} (${provenance.installMethod}).`,
  };
}

export class RuntimeUpdater {
  private readonly inFlightByRuntime = new Set<string>();

  constructor(private readonly deps: RuntimeUpdaterDeps) {}

  isUpdating(runtimeId: string): boolean {
    return this.inFlightByRuntime.has(runtimeId);
  }

  async handleCommand(command: MachineUpdateRuntimeCommand): Promise<void> {
    const { requestId, runtimeId } = command;
    const knownBefore = this.deps.getKnownRuntime?.(runtimeId);
    const knownVersion = clampVersion(knownBefore?.version);

    if (this.inFlightByRuntime.has(runtimeId)) {
      this.deps.reportStatus({
        type: "runtime_update_status",
        requestId,
        runtimeId,
        status: "failed",
        ...(knownVersion ? { previousVersion: knownVersion } : {}),
        errorCode: "update_already_in_progress",
        errorMessage: "An update is already in progress for this runtime.",
      });
      return;
    }

    this.inFlightByRuntime.add(runtimeId);
    let previousVersion = knownVersion;

    try {
      this.deps.reportStatus({
        type: "runtime_update_status",
        requestId,
        runtimeId,
        status: "queued",
        ...(previousVersion ? { previousVersion } : {}),
      });

      const probeFn = this.deps.probeRuntime ?? ((id) => getDriver(id).probe());
      const inspectFn = this.deps.inspectProvenance ?? ((id) => inspectBuiltinBackendInstallProvenance(id));

      const freshBefore = await probeFn(runtimeId);
      if (freshBefore.status === "healthy" && freshBefore.version) {
        previousVersion = clampVersion(freshBefore.version) ?? previousVersion;
      }

      const provenance = inspectFn(runtimeId);
      const platform = this.deps.platform ?? process.platform;
      const env = this.deps.env ?? process.env;
      const nodePath = this.deps.nodePath ?? process.execPath;

      const resolved = resolveAllowlistedUpdateSpawnSpec(runtimeId, provenance, {
        resolveNpmCommand:
          this.deps.resolveNpmCommand
          ?? (() => resolveNpmLaunchCommand({ env: sanitizeNpmResolverEnv(env, platform), platform, nodePath })),
        resolvePnpmCommand: this.deps.resolvePnpmCommand ?? (() => resolvePnpmLaunchCommand({ env, platform, nodePath })),
      });

      if (!resolved.ok) {
        this.deps.reportStatus({
          type: "runtime_update_status",
          requestId,
          runtimeId,
          status: "failed",
          ...(previousVersion ? { previousVersion } : {}),
          errorCode: resolved.errorCode,
          errorMessage: sanitizeRuntimeUpdateError(resolved.errorMessage),
        });
        return;
      }

      this.deps.reportStatus({
        type: "runtime_update_status",
        requestId,
        runtimeId,
        status: "updating",
        ...(previousVersion ? { previousVersion } : {}),
      });

      const execResult = await this.executeAllowlisted(resolved.spec, env, nodePath, platform);
      if (!execResult.ok) {
        this.deps.reportStatus({
          type: "runtime_update_status",
          requestId,
          runtimeId,
          status: "failed",
          ...(previousVersion ? { previousVersion } : {}),
          errorCode: execResult.errorCode,
          errorMessage: sanitizeRuntimeUpdateError(execResult.errorMessage),
        });
        return;
      }

      const refreshed = await probeFn(runtimeId);
      const refreshedProvenance =
        refreshed.installMethod !== undefined && refreshed.updateCapability !== undefined
          ? { installMethod: refreshed.installMethod, updateCapability: refreshed.updateCapability }
          : inspectFn(runtimeId);
      if (refreshed.status === "healthy") {
        const newVersion = clampVersion(refreshed.version);
        const nextRuntime: HostReadyRuntime = {
          id: runtimeId,
          status: "healthy",
          ...(newVersion ? { version: newVersion } : {}),
          installMethod: refreshed.installMethod ?? refreshedProvenance.installMethod,
          updateCapability: refreshed.updateCapability ?? refreshedProvenance.updateCapability,
        };
        this.deps.onRuntimeUpdated(nextRuntime);
        this.deps.reportStatus({
          type: "runtime_update_status",
          requestId,
          runtimeId,
          status: "succeeded",
          ...(previousVersion ? { previousVersion } : {}),
          ...(newVersion ? { newVersion } : {}),
        });
        this.deps.logger?.info("runtime updated", {
          runtimeId,
          previousVersion,
          newVersion,
        });
      } else {
        const nextRuntime: HostReadyRuntime = {
          id: runtimeId,
          status: "unhealthy",
          lastError: refreshed.error.code,
          lastErrorAt: new Date().toISOString(),
          installMethod: refreshed.installMethod ?? refreshedProvenance.installMethod,
          updateCapability: refreshed.updateCapability ?? refreshedProvenance.updateCapability,
        };
        this.deps.onRuntimeUpdated(nextRuntime);
        this.deps.reportStatus({
          type: "runtime_update_status",
          requestId,
          runtimeId,
          status: "failed",
          ...(previousVersion ? { previousVersion } : {}),
          errorCode: "post_update_probe_failed",
          errorMessage: sanitizeRuntimeUpdateError(
            `Update completed but ${runtimeId} health check failed (${refreshed.error.code}).`,
          ),
        });
      }
    } catch (error) {
      this.deps.logger?.warn("runtime update threw", {
        runtimeId,
        error: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)),
      });
      this.deps.reportStatus({
        type: "runtime_update_status",
        requestId,
        runtimeId,
        status: "failed",
        ...(previousVersion ? { previousVersion } : {}),
        errorCode: "update_failed",
        errorMessage: sanitizeRuntimeUpdateError(error instanceof Error ? error.message : String(error)),
      });
    } finally {
      this.inFlightByRuntime.delete(runtimeId);
    }
  }

  private executeAllowlisted(
    spec: RuntimeUpdateSpawnSpec,
    baseEnv: NodeJS.ProcessEnv,
    nodePath: string,
    platform: NodeJS.Platform,
  ): Promise<{ ok: true } | { ok: false; errorCode: string; errorMessage: string }> {
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS;
    const killGraceMs = this.deps.killGraceMs ?? KILL_GRACE_MS;
    const spawnFn = this.deps.spawnProcess ?? spawn;
    const childEnv = {
      ...envWithNodeDirOnPath(baseEnv, nodePath, platform),
      CI: "1",
    };

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stderrTail = "";
      let stdoutTail = "";
      const cancelTimers: Array<ReturnType<typeof setTimeout>> = [];
      const killTimers: Array<ReturnType<typeof setTimeout>> = [];
      const clearKillTimers = () => {
        for (const timer of killTimers) clearTimeout(timer);
        killTimers.length = 0;
      };

      const finish = (result: { ok: true } | { ok: false; errorCode: string; errorMessage: string }) => {
        if (settled) return;
        settled = true;
        for (const timer of cancelTimers) clearTimeout(timer);
        cancelTimers.length = 0;
        this.deps.stopSignal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      let child: ChildProcess | null = null;
      const terminateChild = (forceSettleOnTimeout = false) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already-exited child.
        }
        const killHandle = setTimeout(() => {
          if (child && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore already-exited child.
            }
          }
          if (forceSettleOnTimeout && !settled) {
            const settleAfterKill = setTimeout(() => {
              finish({
                ok: false,
                errorCode: "update_timeout",
                errorMessage: `Runtime update timed out after ${Math.round(timeoutMs / 1000)}s.`,
              });
            }, Math.min(killGraceMs, 1_000));
            settleAfterKill.unref?.();
            cancelTimers.push(settleAfterKill);
          }
        }, killGraceMs);
        killHandle.unref?.();
        killTimers.push(killHandle);
      };

      const onAbort = () => {
        aborted = true;
        terminateChild(false);
        finish({ ok: false, errorCode: "update_cancelled", errorMessage: "Runtime update cancelled because daemon is stopping." });
      };

      if (this.deps.stopSignal?.aborted) {
        finish({ ok: false, errorCode: "update_cancelled", errorMessage: "Runtime update cancelled because daemon is stopping." });
        return;
      }

      try {
        // Hard security invariant: ALWAYS shell: false.
        child = spawnFn(spec.file, [...spec.args], {
          env: childEnv,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish({
          ok: false,
          errorCode: "spawn_failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutTail = appendTail(stdoutTail, String(chunk));
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderrTail = appendTail(stderrTail, String(chunk));
      });

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        terminateChild(true);
      }, timeoutMs);
      timeoutHandle.unref?.();
      cancelTimers.push(timeoutHandle);

      const completeFromExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted) {
          finish({ ok: false, errorCode: "update_cancelled", errorMessage: "Runtime update cancelled because daemon is stopping." });
          return;
        }
        if (timedOut) {
          finish({ ok: false, errorCode: "update_timeout", errorMessage: `Runtime update timed out after ${Math.round(timeoutMs / 1000)}s.` });
          return;
        }
        if (code === 0) {
          finish({ ok: true });
          return;
        }
        const detail = (stderrTail.trim() || stdoutTail.trim());
        const suffix = detail ? `: ${detail}` : "";
        finish({
          ok: false,
          errorCode: "update_failed",
          errorMessage: signal
            ? `Updater terminated by ${signal}${suffix}`
            : `Updater exited with code ${code ?? "unknown"}${suffix}`,
        });
      };

      child.once("error", (error) => {
        clearKillTimers();
        finish({
          ok: false,
          errorCode: "spawn_failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      });

      child.once("exit", (code, signal) => {
        clearKillTimers();
        if (settled) return;
        const exitGrace = setTimeout(() => {
          completeFromExit(code, signal);
        }, Math.min(killGraceMs, 1_000));
        exitGrace.unref?.();
        cancelTimers.push(exitGrace);
      });

      child.once("close", (code, signal) => {
        clearKillTimers();
        completeFromExit(code, signal);
      });
    });
  }
}
