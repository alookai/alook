import { spawn, type ChildProcessByStdio } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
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
  /^(?:NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|DYLD_FORCE_FLAT_NAMESPACE|NPM_CONFIG_PACKAGE|PYTHONPATH|PYTHONSTARTUP)$/i,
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
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  return join(tmpdir(), `computer-driver-cache-${uid}`);
}

export function verifyOwnedRegularFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

export function ensureOwnedPrivateDir(dirPath: string): void {
  const resolved = resolve(dirPath);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ComputerError(
        "helper_unavailable",
        `Failed inspecting cache directory "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    st = lstatSync(resolved);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ComputerError("helper_unavailable", `Cache directory "${resolved}" is a symlink or not a directory.`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new ComputerError("helper_unavailable", `Cache directory "${resolved}" is not owned by the current user.`);
  }
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    chmodSync(resolved, 0o700);
  }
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
interface ActiveNdjsonRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: unknown;
  replayable: boolean;
  written: boolean;
}

function sendSignalSafely(pid: number | undefined, signal: NodeJS.Signals | 0): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export async function terminatePidWithEscalation(
  pid: number | undefined,
  graceMs: number = DEFAULT_KILL_GRACE_MS,
): Promise<void> {
  if (!sendSignalSafely(pid, "SIGTERM")) return;
  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    if (!sendSignalSafely(pid, 0)) return;
    await new Promise<void>((r) => { setTimeout(r, 40); });
  }
  if (sendSignalSafely(pid, 0)) sendSignalSafely(pid, "SIGKILL");
}

export function withUnprovenCommitment(
  err: ComputerError,
  active: { replayable: boolean; written: boolean } | null,
): ComputerError {
  if (!active || active.replayable || !active.written) return err;
  if (err.code !== "action_timeout" && err.code !== "helper_unavailable") return err;
  return new ComputerError(err.code, err.message, err.hint, { ...err.details, committed: "unproven" });
}

interface NdjsonChunkBuffer {
  chunks: Buffer[];
  totalBytes: number;
}

function resetChunkBuffer(state: NdjsonChunkBuffer): void {
  state.chunks.length = 0;
  state.totalBytes = 0;
}

function drainNdjsonChunk(
  state: NdjsonChunkBuffer,
  chunk: Uint8Array,
  maxBytes: number,
): { values: unknown[]; error?: ComputerError } {
  if (state.totalBytes + chunk.length > maxBytes) {
    resetChunkBuffer(state);
    return {
      values: [],
      error: new ComputerError("helper_unavailable", `Helper response exceeded ${maxBytes} byte limit.`),
    };
  }
  const chunkBuf = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const values: unknown[] = [];
  let offset = 0;
  for (let nl = chunkBuf.indexOf(0x0a, offset); nl !== -1; nl = chunkBuf.indexOf(0x0a, offset)) {
    let lineBuf: Buffer;
    if (state.chunks.length > 0) {
      if (nl > offset) state.chunks.push(chunkBuf.subarray(offset, nl));
      lineBuf = Buffer.concat(state.chunks, state.totalBytes + (nl - offset));
      resetChunkBuffer(state);
    } else {
      lineBuf = chunkBuf.subarray(offset, nl);
    }
    const line = lineBuf.toString("utf8").trim();
    offset = nl + 1;
    if (line.length > 0) {
      try {
        values.push(JSON.parse(line));
      } catch (err) {
        return {
          values,
          error: new ComputerError(
            "helper_unavailable",
            `Helper emitted invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
          ),
        };
      }
    }
  }
  if (offset < chunkBuf.length) {
    const tail = Buffer.from(chunkBuf.subarray(offset));
    state.chunks.push(tail);
    state.totalBytes += tail.length;
  }
  return { values };
}

export function isTrustedNoSymlinkPath(
  baseDir: string,
  segments: readonly string[],
  options: { requireExecutable?: boolean; allowRootOwner?: boolean; expectDir?: boolean } = {},
): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const ownerOk = (stUid: number): boolean =>
    uid === undefined || stUid === uid || (options.allowRootOwner === true && stUid === 0);
  try {
    const baseSt = lstatSync(baseDir);
    if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) return false;
    let cur = baseDir;
    for (let i = 0; i < segments.length; i += 1) {
      cur = join(cur, segments[i]!);
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      const isLast = i === segments.length - 1;
      if (!isLast || options.expectDir) {
        if (!st.isDirectory()) return false;
      } else {
        if (!st.isFile() || !ownerOk(st.uid)) return false;
        if (options.requireExecutable && process.platform !== "win32" && (st.mode & 0o111) === 0) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export abstract class NdjsonSerializedHostBase {
  protected active: ActiveNdjsonRequest | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly ndjsonBuffer: NdjsonChunkBuffer = { chunks: [], totalBytes: 0 };
  protected queue: Promise<void> = Promise.resolve();
  protected pendingCount = 0;
  protected disposed = false;

  protected constructor(
    protected readonly baseOptions: {
      requestTimeoutMs?: number;
      idleTimeoutMs?: number;
      maxBufferBytes?: number;
    },
  ) {}

  abstract get isRunning(): boolean;
  protected abstract sendSerializedPayload(payload: string, timeoutMs: number, replayable: boolean): Promise<unknown>;
  protected abstract onIdleTimeout(): void;

  call<TReq, TRes = unknown>(request: TReq, options: NdjsonCallOptions = {}): Promise<TRes> {
    if (this.disposed) {
      return Promise.reject(new ComputerError("helper_unavailable", "Helper host has been disposed."));
    }
    this.pendingCount += 1;
    const run = this.queue.then(() => this.runSerialized<TReq, TRes>(request, options));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async runSerialized<TReq, TRes>(request: TReq, options: NdjsonCallOptions): Promise<TRes> {
    if (this.disposed) {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      throw new ComputerError("helper_unavailable", "Helper host has been disposed.");
    }
    this.clearIdleTimer();
    const payload = `${JSON.stringify(request)}\n`;
    const timeoutMs = options.timeoutMs ?? this.baseOptions.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const replayable = options.replayable === true;
    try {
      try {
        return (await this.sendSerializedPayload(payload, timeoutMs, replayable)) as TRes;
      } catch (error) {
        if (replayable && !this.disposed && error instanceof ComputerError && error.code === "helper_unavailable") {
          return (await this.sendSerializedPayload(payload, timeoutMs, true)) as TRes;
        }
        throw error;
      }
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      if (!this.disposed && this.pendingCount === 0 && this.isRunning) this.armIdleTimer();
    }
  }

  protected writeActiveRequest(
    writable: { write: (data: string, encoding: "utf8", cb: (err?: Error | null) => void) => void },
    payload: string,
    timeoutMs: number,
    replayable: boolean,
    onTimeout: () => void,
    onWriteError: (message: string) => void,
  ): Promise<unknown> {
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.active?.timer !== timer) return;
        onTimeout();
      }, timeoutMs).unref();
      const entry: ActiveNdjsonRequest = {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        replayable,
        written: false,
      };
      this.active = entry;
      try {
        writable.write(payload, "utf8", (err) => {
          if (err) onWriteError(err.message);
          else entry.written = true;
        });
      } catch (err) {
        onWriteError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  protected resetNdjsonBuffer(): void {
    resetChunkBuffer(this.ndjsonBuffer);
  }

  protected processNdjsonChunk(
    chunk: Uint8Array,
    onError: (error: ComputerError) => void,
  ): void {
    const drained = drainNdjsonChunk(
      this.ndjsonBuffer,
      chunk,
      this.baseOptions.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
    );
    for (const value of drained.values) {
      if (this.active) this.settleActive("resolve", value);
    }
    if (drained.error) onError(drained.error);
  }

  protected settleActive(kind: "resolve" | "reject", value: unknown): void {
    const current = this.active;
    if (!current) return;
    this.active = null;
    clearTimeout(current.timer as NodeJS.Timeout);
    if (kind === "resolve") current.resolve(value);
    else current.reject(value as Error);
  }

  protected armIdleTimer(): void {
    this.clearIdleTimer();
    const idleMs = this.baseOptions.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pendingCount > 0 || this.active) return;
      this.onIdleTimeout();
    }, idleMs).unref();
  }

  protected clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

export class NdjsonProcessHost extends NdjsonSerializedHostBase {
  private child: ManagedChild | null = null;
  private stderrTail = "";
  constructor(private readonly options: NdjsonProcessHostOptions) {
    super(options);
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.isRunning ? this.child?.pid : undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.resetNdjsonBuffer();
    this.settleActive("reject", new ComputerError("helper_unavailable", "Helper host was disposed while a request was in flight."));
    if (child) await this.terminateChild(child);
  }

  protected sendSerializedPayload(payload: string, timeoutMs: number, replayable: boolean): Promise<unknown> {
    return this.sendSingleRequest(this.ensureChild(), payload, timeoutMs, replayable);
  }

  protected onIdleTimeout(): void {
    if (!this.child) return;
    const child = this.child;
    this.detachChild(child);
    void this.terminateChild(child);
  }

  private detachChild(child: ManagedChild): void {
    if (this.child === child) {
      this.child = null;
      this.resetNdjsonBuffer();
    }
  }

  private failAndKill(child: ManagedChild, error: ComputerError): void {
    this.detachChild(child);
    void this.terminateChild(child);
    this.settleActive("reject", withUnprovenCommitment(error, this.active));
  }

  private sendSingleRequest(
    child: ManagedChild,
    payload: string,
    timeoutMs: number,
    replayable: boolean,
  ): Promise<unknown> {
    return this.writeActiveRequest(
      child.stdin,
      payload,
      timeoutMs,
      replayable,
      () => {
        const hint = this.stderrTail ? `Helper stderr: ${this.stderrTail.trim()}` : undefined;
        this.failAndKill(child, new ComputerError("action_timeout", `Helper request timed out after ${timeoutMs}ms.`, hint));
      },
      (message) => this.handleChildFailure(child, `Failed writing request to helper: ${message}`),
    );
  }

  private ensureChild(): ManagedChild {
    if (this.disposed) throw new ComputerError("helper_unavailable", "Helper host has been disposed.");
    if (this.isRunning && this.child) return this.child;
    this.resetNdjsonBuffer();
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
    this.processNdjsonChunk(chunk, (err) => this.failAndKill(child, err));
  }

  private handleChildFailure(child: ManagedChild, message: string): void {
    if (this.child !== child) return;
    this.detachChild(child);
    this.clearIdleTimer();
    const hint = this.stderrTail.trim() ? `Helper stderr: ${this.stderrTail.trim()}` : undefined;
    const err = withUnprovenCommitment(new ComputerError("helper_unavailable", message, hint), this.active);
    this.settleActive("reject", err);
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
