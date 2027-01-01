import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import {
  detectRuntimeInstallInfo,
  scrubAgentDriverDiagnosticText,
  type RuntimeInstallInfo,
} from "@alook/agent-driver/host";
import { sanitizeChildEnv } from "@alook/shared/child-env";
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
  claude: ["update"], "codex-cli": ["update"], opencode: ["upgrade"],
  agy: ["update"], grok: ["update"], cursor: ["update"],
};

export interface RuntimeUpdateSpawnSpec { readonly file: string; readonly args: readonly string[]; }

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
const errCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? "spawn_failed";

function appendTail(cur: Buffer, chunk: Buffer | string): Buffer {
  const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
  if (next.length === 0) return cur;
  if (next.length >= MAX_STREAM_TAIL_BYTES) return Buffer.from(next.subarray(next.length - MAX_STREAM_TAIL_BYTES));
  const combined = cur.length === 0 ? next : Buffer.concat([cur, next]);
  return combined.length > MAX_STREAM_TAIL_BYTES ? Buffer.from(combined.subarray(combined.length - MAX_STREAM_TAIL_BYTES)) : combined;
}

function formatUpdateOutputDetail(raw: string): string {
  const collapsed = stripVTControlCharacters(raw).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
  if (!collapsed) return "";
  const redacted = scrubAgentDriverDiagnosticText(
    collapsed
      .slice(-1_000)
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]+@/gi, "$1[REDACTED]@")
      .replace(/\b(Bearer|Basic)\s+["']?[^\s"',;]+["']?/gi, "$1 [REDACTED]")
      .replace(/\b(?:(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}|npm_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]"),
  );
  return redacted.length > MAX_LOG_DETAIL_CHARS ? redacted.slice(-MAX_LOG_DETAIL_CHARS).trimStart() : redacted;
}

function waitForTurn(prev: Promise<void>, stopSignal?: AbortSignal): Promise<void> {
  if (!stopSignal) return prev.catch(() => {});
  if (stopSignal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { stopSignal.removeEventListener("abort", done); resolve(); };
    stopSignal.addEventListener("abort", done, { once: true });
    void prev.finally(done);
  });
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals, platform: NodeJS.Platform, spawnFn: typeof spawn): void {
  if (typeof child.pid === "number" && Number.isSafeInteger(child.pid) && child.pid > 1) {
    try {
      if (platform === "win32") {
        const killer = spawnFn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", env: sanitizeChildEnv(process.env) });
        killer.once("error", () => { try { child.kill(signal); } catch {} });
        killer.unref?.();
        return;
      }
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try { child.kill(signal); } catch {}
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

  isBusy(): boolean {
    return this.inFlight.size > 0;
  }

  private checkCancelled(runtimeId: BuiltinBackendId): boolean {
    if (!this.deps.stopSignal?.aborted) return false;
    this.deps.logger?.warn("runtime update cancelled", { runtimeId });
    return true;
  }

  async handleCommand({ runtimeId }: MachineUpdateRuntimeCommand): Promise<void> {
    if (this.inFlight.has(runtimeId)) {
      this.deps.logger?.info("runtime update already in progress", { runtimeId });
      return;
    }
    if (this.checkCancelled(runtimeId)) return;

    this.inFlight.add(runtimeId);
    const prev = this.queueTail;
    let releaseTurn!: () => void;
    this.queueTail = new Promise<void>((resolve) => { releaseTurn = resolve; });

    try {
      await waitForTurn(prev, this.deps.stopSignal);
      if (this.checkCancelled(runtimeId)) return;
      await this.runSingleUpdate(runtimeId);
    } catch (error) {
      this.deps.logger?.warn("runtime update threw", { runtimeId, error: error instanceof Error ? error.name : "unknown_error" });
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
    const detectFn = this.deps.detectInstall ?? ((id, version) => detectRuntimeInstallInfo(id, { env, platform, version }));

    const before = await probeFn(runtimeId);
    if (this.checkCancelled(runtimeId)) return;

    const spec = resolveAllowlistedUpdateSpawnSpec(
      runtimeId,
      detectFn(runtimeId, before.status === "healthy" ? before.version : undefined),
      { platform },
    );
    if (!spec) {
      this.deps.logger?.warn("runtime update not supported", { runtimeId });
      return;
    }

    const ok = await this.execute(runtimeId, spec, env, nodePath, platform);
    if (!ok || this.deps.stopSignal?.aborted) return;

    const refreshed = await probeFn(runtimeId);
    const after = refreshed.installMethod && refreshed.updateCapability
      ? refreshed
      : detectFn(runtimeId, refreshed.status === "healthy" ? refreshed.version : undefined);
    const base = { id: runtimeId, installMethod: after.installMethod, updateCapability: after.updateCapability };

    if (refreshed.status === "healthy") {
      const version = clampVer(refreshed.version);
      this.deps.onRuntimeUpdated({ ...base, status: "healthy", ...(version ? { version } : {}) });
      this.deps.logger?.info("runtime updated", { runtimeId, version });
    } else {
      this.deps.onRuntimeUpdated({ ...base, status: "unhealthy", lastError: refreshed.error.code, lastErrorAt: new Date().toISOString() });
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
    const childEnv = sanitizeChildEnv(envWithNodeDirOnPath(baseEnv, nodePath, platform), {
      CI: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: undefined,
    });

    if (!hasExplicitProxyEnv(childEnv) && !this.deps.stopSignal?.aborted) {
      const detectProxy = this.deps.detectSystemProxy ?? (() => detectSystemProxy(platform, { signal: this.deps.stopSignal }));
      try { applySystemProxyEnv(childEnv, await detectProxy(), platform); } catch {}
    }
    if (this.checkCancelled(runtimeId)) return false;

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let child: ChildProcess | null = null;
      let stdoutTail: Buffer = Buffer.alloc(0);
      let stderrTail: Buffer = Buffer.alloc(0);
      const cancelTimers: Array<ReturnType<typeof setTimeout>> = [];
      const killTimers: Array<ReturnType<typeof setTimeout>> = [];

      const warnWithDetail = (msg: string, extra: Record<string, unknown>) => {
        const detail = formatUpdateOutputDetail(stderrTail.toString("utf8")) || formatUpdateOutputDetail(stdoutTail.toString("utf8"));
        this.deps.logger?.warn(msg, { runtimeId, ...extra, ...(detail ? { detail } : {}) });
      };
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
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        resolve(ok);
      };
      const terminateChild = (settleOnTimeout: boolean) => {
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          if (settleOnTimeout) finish(false);
          return;
        }
        killProcessTree(child, "SIGTERM", platform, spawnFn);
        schedule(killTimers, () => {
          if (child && child.exitCode === null && child.signalCode === null) killProcessTree(child, "SIGKILL", platform, spawnFn);
          if (settleOnTimeout && !settled) schedule(cancelTimers, () => finish(false), Math.min(killGraceMs, 1_000));
        }, killGraceMs);
      };
      const onAbort = () => {
        aborted = true;
        this.checkCancelled(runtimeId);
        terminateChild(false);
        finish(false);
      };

      try {
        child = spawnFn(spec.file, [...spec.args], {
          cwd: homedir(),
          env: childEnv,
          shell: false,
          detached: platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        this.deps.logger?.warn("runtime update spawn failed", { runtimeId, code: errCode(error) });
        return finish(false);
      }

      child.stdout?.on("data", (chunk: Buffer | string) => { stdoutTail = appendTail(stdoutTail, chunk); });
      child.stderr?.on("data", (chunk: Buffer | string) => { stderrTail = appendTail(stderrTail, chunk); });
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});

      this.deps.stopSignal?.addEventListener("abort", onAbort, { once: true });
      schedule(cancelTimers, () => {
        timedOut = true;
        warnWithDetail("runtime update timed out", { timeoutMs });
        terminateChild(true);
      }, timeoutMs);

      const complete = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted || timedOut) return finish(false);
        if (code === 0) return finish(true);
        warnWithDetail("runtime update failed", { code, signal });
        finish(false);
      };

      child.once("error", (error) => {
        clearTimers(killTimers);
        this.deps.logger?.warn("runtime update process error", { runtimeId, code: errCode(error) });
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
