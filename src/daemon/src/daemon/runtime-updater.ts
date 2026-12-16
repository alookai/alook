import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import { detectRuntimeInstallInfo, type RuntimeInstallInfo } from "@alook/agent-driver/host";
import type { HostReadyRuntime, MachineUpdateRuntimeCommand } from "@alook/shared/community-cli-contract";
import { envWithNodeDirOnPath } from "../cli/daemon-self-update.js";
import { getDriver } from "../drivers/index.js";
import type { Logger } from "../logger.js";
import { applySystemProxyEnv, detectSystemProxy, hasExplicitProxyEnv } from "./system-proxy.js";

const DEFAULT_RUNTIME_UPDATE_TIMEOUT_MS = 600_000;
const KILL_GRACE_MS = 5_000;
const MAX_STREAM_TAIL_BYTES = 4_096;
const MAX_LOG_DETAIL_CHARS = 300;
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
  readonly detectSystemProxy?: () => Promise<Record<string, string>>;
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

function createTailCollector(maxBytes = MAX_STREAM_TAIL_BYTES) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk: unknown) {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      if (next.length === 0) return;
      if (next.length >= maxBytes) {
        buf = Buffer.from(next.subarray(next.length - maxBytes));
        return;
      }
      const combined = buf.length === 0 ? next : Buffer.concat([buf, next]);
      buf = combined.length > maxBytes
        ? Buffer.from(combined.subarray(combined.length - maxBytes))
        : Buffer.from(combined);
    },
    text() {
      return buf.toString("utf8");
    },
  };
}

function stripAnsiAndControl(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i += 1;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x40 && next <= 0x5f) {
        i += 1;
        continue;
      }
      continue;
    }
    out += code < 0x20 || code === 0x7f ? " " : raw[i];
  }
  return out;
}

function formatUpdateOutputDetail(raw: string): string {
  if (!raw) return "";
  const collapsed = stripAnsiAndControl(raw).replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const redacted = collapsed
    .replace(/\b(Bearer|Basic)\s+["']?[^\s"',;]+["']?/gi, "$1 [REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]+@/gi, "$1[REDACTED]@")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}|xox[A-Za-z]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b((?:access[-_]?token|refresh[-_]?token|api[-_]?key|client[-_]?secret|password|passwd|auth[-_]?token)\s*[=:]\s*)["']?([^\s&;,"']+)["']?/gi,
      "$1[REDACTED]",
    );
  return redacted.length > MAX_LOG_DETAIL_CHARS
    ? redacted.slice(-MAX_LOG_DETAIL_CHARS).trimStart()
    : redacted;
}

function waitForTurn(prev: Promise<void>, stopSignal?: AbortSignal): Promise<boolean> {
  if (stopSignal?.aborted) return Promise.resolve(false);
  if (!stopSignal) return prev.then(() => true, () => true);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (acquired: boolean) => {
      if (settled) return;
      settled = true;
      stopSignal.removeEventListener("abort", onAbort);
      resolve(acquired);
    };
    const onAbort = () => finish(false);
    stopSignal.addEventListener("abort", onAbort, { once: true });
    void prev.then(
      () => finish(!stopSignal.aborted),
      () => finish(!stopSignal.aborted),
    );
  });
}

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
  private queueTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RuntimeUpdaterDeps) {}

  async handleCommand({ runtimeId }: MachineUpdateRuntimeCommand): Promise<void> {
    if (this.inFlight.has(runtimeId)) {
      this.deps.logger?.info("runtime update already in progress", { runtimeId });
      return;
    }
    if (this.deps.stopSignal?.aborted) {
      this.deps.logger?.warn("runtime update cancelled", { runtimeId });
      return;
    }

    this.inFlight.add(runtimeId);
    const prev = this.queueTail;
    let releaseTurn!: () => void;
    const nextTail = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    this.queueTail = nextTail;

    try {
      const acquired = await waitForTurn(prev, this.deps.stopSignal);
      if (!acquired) {
        this.deps.logger?.warn("runtime update cancelled", { runtimeId });
        return;
      }
      await this.runSingleUpdate(runtimeId);
    } catch (error) {
      this.deps.logger?.warn("runtime update threw", {
        runtimeId,
        error: error instanceof Error ? error.name : "unknown_error",
      });
    } finally {
      this.inFlight.delete(runtimeId);
      releaseTurn();
    }
  }

  private async runSingleUpdate(runtimeId: BuiltinBackendId): Promise<void> {
    const platform = this.deps.platform ?? process.platform;
    const env = this.deps.env ?? process.env;
    const nodePath = this.deps.nodePath ?? process.execPath;
    const probeFn = this.deps.probeRuntime ?? ((id) => getDriver(id).probe());
    const detectFn =
      this.deps.detectInstall
      ?? ((id, version) => detectRuntimeInstallInfo(id, { env, platform, version }));

    const before = await probeFn(runtimeId);
    if (this.deps.stopSignal?.aborted) {
      this.deps.logger?.warn("runtime update cancelled", { runtimeId });
      return;
    }

    const beforeVersion = before.status === "healthy" ? before.version : undefined;
    const spec = resolveAllowlistedUpdateSpawnSpec(runtimeId, detectFn(runtimeId, beforeVersion), { platform });
    if (!spec) {
      this.deps.logger?.warn("runtime update not supported", { runtimeId });
      return;
    }

    const ok = await this.execute(runtimeId, spec, env, nodePath, platform);
    if (!ok || this.deps.stopSignal?.aborted) return;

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
  }

  private async execute(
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

    if (this.deps.stopSignal?.aborted) {
      this.deps.logger?.warn("runtime update cancelled", { runtimeId });
      return false;
    }

    if (!hasExplicitProxyEnv(childEnv)) {
      const detectProxy = this.deps.detectSystemProxy
        ?? (() => detectSystemProxy(platform, { signal: this.deps.stopSignal }));
      try {
        const detected = await detectProxy();
        applySystemProxyEnv(childEnv, detected);
      } catch {
        // Best-effort proxy lookup fails open.
      }
    }

    if (this.deps.stopSignal?.aborted) {
      this.deps.logger?.warn("runtime update cancelled", { runtimeId });
      return false;
    }

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let child: ChildProcess | null = null;
      const stdoutTail = createTailCollector();
      const stderrTail = createTailCollector();
      const cancelTimers: Array<ReturnType<typeof setTimeout>> = [];
      const killTimers: Array<ReturnType<typeof setTimeout>> = [];

      const getDetail = () =>
        formatUpdateOutputDetail(stderrTail.text()) || formatUpdateOutputDetail(stdoutTail.text());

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
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          if (settleOnTimeout) finish(false);
          return;
        }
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
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        this.deps.logger?.warn("runtime update spawn failed", {
          runtimeId,
          code: (error as NodeJS.ErrnoException | undefined)?.code ?? "spawn_failed",
        });
        return finish(false);
      }

      child.stdout?.on("data", (chunk: Buffer | string) => stdoutTail.push(chunk));
      child.stderr?.on("data", (chunk: Buffer | string) => stderrTail.push(chunk));
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });
      schedule(cancelTimers, () => {
        timedOut = true;
        const detail = getDetail();
        this.deps.logger?.warn("runtime update timed out", {
          runtimeId,
          timeoutMs,
          ...(detail ? { detail } : {}),
        });
        terminateChild(true);
      }, timeoutMs);

      const complete = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted || timedOut) return finish(false);
        if (code === 0) return finish(true);
        const detail = getDetail();
        this.deps.logger?.warn("runtime update failed", {
          runtimeId,
          code,
          signal,
          ...(detail ? { detail } : {}),
        });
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
