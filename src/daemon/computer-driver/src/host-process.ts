import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ComputerError, type ComputerEnv } from "./contract.js";

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;
export const DEFAULT_KILL_GRACE_MS = 1_500;
const MAX_STDERR_CHARS = 4_096;

export const DEFAULT_REDACTED_ENV_PATTERNS: readonly RegExp[] = [
  /^(?:NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES|NPM_CONFIG_PACKAGE)$/i,
  /(?:^|_)(?:SECRET|PRIVATE_KEY|API_KEY|SERVICE_KEY|MACHINE_KEY|ACCESS_CODE|PROXY_CONFIG)$/i,
  /(?:^|_)TOKEN(?:$|_)/i,
];

export interface SanitizeChildEnvOptions {
  overrides?: Readonly<Record<string, string | undefined>>;
  redactPatterns?: readonly RegExp[];
}

export function sanitizeChildEnv(
  source: ComputerEnv = process.env,
  options: SanitizeChildEnvOptions = {},
): Record<string, string | undefined> {
  const patterns = options.redactPatterns
    ? [...DEFAULT_REDACTED_ENV_PATTERNS, ...options.redactPatterns]
    : DEFAULT_REDACTED_ENV_PATTERNS;

  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !patterns.some((pattern) => pattern.test(key))) result[key] = value;
  }
  if (options.overrides) {
    for (const [key, value] of Object.entries(options.overrides)) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(result)) {
        if (existing.toUpperCase() === upper) delete result[existing];
      }
      if (value !== undefined) result[key] = value;
    }
  }
  return result;
}

export function isValidExternalPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

export function defaultCacheDir(): string {
  return join(tmpdir(), "computer-driver-cache");
}

export interface ResolveNativeAssetOptions { assetsDir?: string; packageRoot?: string }
export interface ResolvePrebuiltHelperOptions extends ResolveNativeAssetOptions { explicitPath?: string }

const DEFAULT_PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

export function getNativeAssetCandidates(relativePath: string, options: ResolveNativeAssetOptions = {}): string[] {
  const trimmed = relativePath.trim();
  if (!trimmed || isAbsolute(trimmed)) {
    throw new ComputerError("invalid_argument", `Asset path must be relative: "${relativePath}".`);
  }
  const normalized = relative("/", resolve("/", trimmed));
  if (!normalized || normalized.startsWith("..") || normalized.includes("\0")) {
    throw new ComputerError("invalid_argument", `Invalid relative asset path: "${relativePath}".`);
  }
  const pkgRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT;
  return [
    ...(options.assetsDir ? [resolve(options.assetsDir, normalized)] : []),
    resolve(pkgRoot, "dist", "assets", normalized),
    resolve(pkgRoot, "assets", normalized),
  ];
}

export function resolveNativeAssetPath(relativePath: string, options: ResolveNativeAssetOptions = {}): string {
  const candidates = getNativeAssetCandidates(relativePath, options);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw new ComputerError("helper_unavailable", `Native asset "${relativePath}" was not found.`, `Searched: ${candidates.join(", ")}`);
}

export function resolvePrebuiltHelperPath(
  relativeBinaryPath: string,
  options: ResolvePrebuiltHelperOptions = {},
): string | undefined {
  const explicit = options.explicitPath?.trim();
  if (explicit && existsSync(resolve(explicit))) return resolve(explicit);
  return getNativeAssetCandidates(relativeBinaryPath, options).find((candidate) => existsSync(candidate));
}

export interface NdjsonProcessHostOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: ComputerEnv;
  envOverrides?: Readonly<Record<string, string | undefined>>;
  redactEnvPatterns?: readonly RegExp[];
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxBufferBytes?: number;
  killGraceMs?: number;
}

export interface NdjsonCallOptions { replayable?: boolean; timeoutMs?: number }

type ManagedChild = ChildProcessByStdio<Writable, Readable, Readable>;
interface ActiveRequest { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: NodeJS.Timeout }

function sendSignalSafely(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!isValidExternalPid(pid)) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

export class NdjsonProcessHost {
  private child: ManagedChild | null = null;
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrTail = "";
  private active: ActiveRequest | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  constructor(private readonly options: NdjsonProcessHostOptions) {}

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.isRunning ? this.child?.pid : undefined;
  }

  call<TReq, TRes = unknown>(request: TReq, options: NdjsonCallOptions = {}): Promise<TRes> {
    this.pendingCount += 1;
    const run = this.queue.then(() => this.runSerialized<TReq, TRes>(request, options));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async dispose(): Promise<void> {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.stdoutBuffer = Buffer.alloc(0);
    this.settleActive("reject", new ComputerError("helper_unavailable", "Helper host was disposed while a request was in flight."));
    if (child) await this.terminateChild(child);
  }

  private async runSerialized<TReq, TRes>(request: TReq, options: NdjsonCallOptions): Promise<TRes> {
    this.clearIdleTimer();
    const payload = `${JSON.stringify(request)}\n`;
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    try {
      try {
        return (await this.sendSingleRequest(this.ensureChild(), payload, timeoutMs)) as TRes;
      } catch (error) {
        if (options.replayable === true && error instanceof ComputerError && error.code === "helper_unavailable") {
          return (await this.sendSingleRequest(this.ensureChild(), payload, timeoutMs)) as TRes;
        }
        throw error;
      }
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      if (this.pendingCount === 0 && this.isRunning) this.armIdleTimer();
    }
  }

  private detachChild(child: ManagedChild): void {
    if (this.child === child) {
      this.child = null;
      this.stdoutBuffer = Buffer.alloc(0);
    }
  }

  private failAndKill(child: ManagedChild, error: ComputerError): void {
    this.detachChild(child);
    void this.terminateChild(child);
    this.settleActive("reject", error);
  }

  private sendSingleRequest(child: ManagedChild, payload: string, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.active?.timer !== timer) return;
        const hint = this.stderrTail ? `Helper stderr: ${this.stderrTail.trim()}` : undefined;
        this.failAndKill(child, new ComputerError("action_timeout", `Helper request timed out after ${timeoutMs}ms.`, hint));
      }, timeoutMs).unref();
      this.active = { resolve: resolvePromise, reject: rejectPromise, timer };
      try {
        child.stdin.write(payload, "utf8", (err) => {
          if (err) this.handleChildFailure(child, `Failed writing request to helper: ${err.message}`);
        });
      } catch (err) {
        this.handleChildFailure(child, `Failed writing request to helper: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private ensureChild(): ManagedChild {
    if (this.isRunning && this.child) return this.child;
    this.stdoutBuffer = Buffer.alloc(0);
    this.stderrTail = "";
    const env = sanitizeChildEnv(this.options.env ?? process.env, {
      overrides: this.options.envOverrides,
      redactPatterns: this.options.redactEnvPatterns,
    });
    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => this.handleStdoutChunk(child, chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_CHARS);
    });
    child.on("error", (err) => this.handleChildFailure(child, `Helper process failed to start: ${err.message}`));
    child.on("close", (code, signal) => {
      this.handleChildFailure(child, `Helper process exited unexpectedly (${signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`}).`);
    });
    return child;
  }

  private handleStdoutChunk(child: ManagedChild, chunk: Buffer): void {
    if (this.child !== child) return;
    const maxBytes = this.options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    if (this.stdoutBuffer.length + chunk.length > maxBytes) {
      this.failAndKill(child, new ComputerError("helper_unavailable", `Helper response exceeded ${maxBytes} byte limit.`));
      return;
    }

    this.stdoutBuffer = this.stdoutBuffer.length === 0 ? chunk : Buffer.concat([this.stdoutBuffer, chunk]);
    for (let nl = this.stdoutBuffer.indexOf(0x0a); nl !== -1; nl = this.stdoutBuffer.indexOf(0x0a)) {
      const line = this.stdoutBuffer.subarray(0, nl).toString("utf8").replace(/\r$/, "").trim();
      this.stdoutBuffer = this.stdoutBuffer.subarray(nl + 1);
      if (line.length === 0 || !this.active) continue;
      try {
        this.settleActive("resolve", JSON.parse(line));
      } catch (err) {
        this.failAndKill(child, new ComputerError("helper_unavailable", `Helper emitted invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
    }
  }

  private handleChildFailure(child: ManagedChild, message: string): void {
    if (this.child !== child) return;
    this.detachChild(child);
    this.clearIdleTimer();
    const hint = this.stderrTail.trim() ? `Helper stderr: ${this.stderrTail.trim()}` : undefined;
    this.settleActive("reject", new ComputerError("helper_unavailable", message, hint));
  }

  private settleActive(kind: "resolve" | "reject", value: unknown): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    clearTimeout(current.timer);
    if (kind === "resolve") current.resolve(value);
    else current.reject(value as Error);
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pendingCount > 0 || this.active || !this.child) return;
      const child = this.child;
      this.detachChild(child);
      void this.terminateChild(child);
    }, idleMs).unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private terminateChild(child: ManagedChild): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    const pid = child.pid;
    const graceMs = this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    return new Promise<void>((resolvePromise) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        child.off("close", finish);
        child.off("exit", finish);
        resolvePromise();
      };
      child.once("close", finish);
      child.once("exit", finish);
      try { child.stdin.end(); } catch { /* ignore */ }
      sendSignalSafely(pid, "SIGTERM");
      const killTimer = setTimeout(() => { if (!settled) sendSignalSafely(pid, "SIGKILL"); }, graceMs).unref();
      const giveUpTimer = setTimeout(finish, graceMs + 1_000).unref();
    });
  }
}

export function createNdjsonProcessHost(options: NdjsonProcessHostOptions): NdjsonProcessHost {
  return new NdjsonProcessHost(options);
}
