import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, rmSync, writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { ComputerError, type ComputerEnv } from "../contract.js";
import {
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_BUFFER_BYTES, DEFAULT_REQUEST_TIMEOUT_MS,
  ensureOwnedPrivateDir, isValidExternalPid, sanitizeChildEnv,
  type NdjsonCallOptions,
} from "../host-process.js";

const CONNECT_TIMEOUT_MS = 5_000;
const CONNECT_RETRY_MS = 50;

interface MacosUdsHostOptions {
  bundlePath: string;
  env?: ComputerEnv;
  redactEnvPatterns?: readonly RegExp[];
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxBufferBytes?: number;
}

interface ActiveUdsRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  replayable: boolean;
  written: boolean;
}

function sendSignalSafely(pid: number | undefined, signal: NodeJS.Signals): void {
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) {
    try { process.kill(pid, signal); } catch { /* already exited */ }
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export class MacosUdsProcessHost {
  private socket: Socket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private active: ActiveUdsRequest | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  private disposed = false;
  private helperPid: number | undefined;
  private runDir: string | null = null;

  constructor(private readonly options: MacosUdsHostOptions) {}

  get isRunning(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  get pid(): number | undefined {
    return this.helperPid;
  }

  call<TReq, TRes = unknown>(request: TReq, options: NdjsonCallOptions = {}): Promise<TRes> {
    if (this.disposed) {
      return Promise.reject(new ComputerError("helper_unavailable", "Helper host has been disposed."));
    }
    this.pendingCount += 1;
    const run = this.queue.then(() => this.runSerialized<TReq, TRes>(request, options));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearIdleTimer();
    const sock = this.socket;
    const pid = this.helperPid;
    const dir = this.runDir;
    this.socket = null;
    this.helperPid = undefined;
    this.runDir = null;
    this.buffer = Buffer.alloc(0);
    this.settleActive("reject", new ComputerError("helper_unavailable", "Helper host was disposed while a request was in flight."));
    if (sock && !sock.destroyed) {
      const closed = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 120);
        sock.once("close", () => { clearTimeout(timer); resolve(); });
      });
      try {
        sock.write('{"op":"shutdown"}\n', "utf8");
        await closed;
      } catch { /* ignore */ }
      sock.destroy();
    }
    sendSignalSafely(pid, "SIGTERM");
    if (dir) rmSync(dir, { recursive: true, force: true });
  }

  private async runSerialized<TReq, TRes>(request: TReq, options: NdjsonCallOptions): Promise<TRes> {
    if (this.disposed) {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      throw new ComputerError("helper_unavailable", "Helper host has been disposed.");
    }
    this.clearIdleTimer();
    const payload = `${JSON.stringify(request)}\n`;
    const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const replayable = options.replayable === true;
    try {
      try {
        const sock = await this.ensureConnected();
        return (await this.sendLine(sock, payload, timeoutMs, replayable)) as TRes;
      } catch (err) {
        if (replayable && !this.disposed && err instanceof ComputerError && err.code === "helper_unavailable") {
          const sock = await this.ensureConnected();
          return (await this.sendLine(sock, payload, timeoutMs, true)) as TRes;
        }
        throw err;
      }
    } finally {
      this.pendingCount = Math.max(0, this.pendingCount - 1);
      if (!this.disposed && this.pendingCount === 0 && this.isRunning) this.armIdleTimer();
    }
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.disposed) throw new ComputerError("helper_unavailable", "Helper host has been disposed.");
    if (this.isRunning && this.socket) return this.socket;
    this.cleanupConnection();

    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
    const runDir = mkdtempSync(join("/tmp", `cd-${uid}-`));
    chmodSync(runDir, 0o700);
    ensureOwnedPrivateDir(runDir);
    const socketPath = join(runDir, "s");
    const tokenPath = join(runDir, "t");
    const token = randomBytes(32).toString("hex");
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(tokenPath, flags, 0o600);
    try { writeFileSync(fd, `${token}\n`, "utf8"); } finally { closeSync(fd); }

    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    try {
      execFileSync(
        "/usr/bin/open",
        [
          "-g", "-n", "-a", this.options.bundlePath,
          "--args", "--socket", socketPath, "--token-file", tokenPath, "--idle-timeout-ms", String(idleMs),
        ],
        {
          timeout: 10_000,
          stdio: ["ignore", "ignore", "pipe"],
          env: sanitizeChildEnv(this.options.env ?? process.env, { redactPatterns: this.options.redactEnvPatterns }),
        },
      );
    } catch (err) {
      rmSync(runDir, { recursive: true, force: true });
      throw new ComputerError("helper_unavailable", `Failed launching macOS helper app: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.runDir = runDir;
    const sock = await this.connectSocketWithRetry(socketPath);
    this.socket = sock;
    this.buffer = Buffer.alloc(0);
    sock.on("data", (chunk: Buffer) => this.handleChunk(sock, chunk));
    sock.on("error", (err) => this.handleSocketDrop(sock, `Helper socket error: ${err.message}`));
    sock.on("close", () => this.handleSocketDrop(sock, "Helper socket closed unexpectedly."));

    const authResp = (await this.sendLine(sock, `${JSON.stringify({ auth: token })}\n`, 5_000, true)) as { ok?: boolean; pid?: number };
    if (!authResp || authResp.ok !== true) {
      this.cleanupConnection();
      throw new ComputerError("permission_denied", "macOS helper app rejected authentication token.");
    }
    if (isValidExternalPid(authResp.pid)) this.helperPid = authResp.pid;
    return sock;
  }

  private async connectSocketWithRetry(socketPath: string): Promise<Socket> {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (Date.now() < deadline && !this.disposed) {
      if (existsSync(socketPath)) {
        try {
          const st = lstatSync(socketPath);
          if (st.isSocket() && (typeof process.getuid !== "function" || st.uid === process.getuid())) {
            const connected = await new Promise<Socket | null>((resolve) => {
              const s = createConnection(socketPath);
              const onErr = () => { s.destroy(); resolve(null); };
              s.once("error", onErr);
              s.once("connect", () => { s.off("error", onErr); resolve(s); });
            });
            if (connected) return connected;
          }
        } catch { /* retry */ }
      }
      await sleepMs(CONNECT_RETRY_MS);
    }
    this.cleanupConnection();
    throw new ComputerError("helper_unavailable", `Timed out waiting for macOS helper socket at "${socketPath}".`);
  }

  private sendLine(sock: Socket, payload: string, timeoutMs: number, replayable: boolean): Promise<unknown> {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.active?.timer !== timer) return;
        const active = this.active;
        this.cleanupConnection();
        this.settleActive("reject", this.withUnproven(new ComputerError("action_timeout", `Helper request timed out after ${timeoutMs}ms.`), active));
      }, timeoutMs).unref();
      const entry: ActiveUdsRequest = { resolve: resolvePromise, reject: rejectPromise, timer, replayable, written: false };
      this.active = entry;
      try {
        sock.write(payload, "utf8", (err) => {
          if (err) this.handleSocketDrop(sock, `Failed writing request to helper socket: ${err.message}`);
          else entry.written = true;
        });
      } catch (err) {
        this.handleSocketDrop(sock, `Failed writing request to helper socket: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  private handleChunk(sock: Socket, chunk: Buffer): void {
    if (this.socket !== sock) return;
    const maxBytes = this.options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    if (this.buffer.length + chunk.length > maxBytes) {
      this.cleanupConnection();
      this.settleActive("reject", new ComputerError("helper_unavailable", `Helper response exceeded ${maxBytes} byte limit.`));
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (let nl = this.buffer.indexOf(0x0a); nl !== -1; nl = this.buffer.indexOf(0x0a)) {
      const line = this.buffer.subarray(0, nl).toString("utf8").replace(/\r$/, "").trim();
      const rest = this.buffer.subarray(nl + 1);
      this.buffer = rest.length === 0 ? Buffer.alloc(0) : rest;
      if (!line || !this.active) continue;
      try {
        this.settleActive("resolve", JSON.parse(line));
      } catch (err) {
        this.cleanupConnection();
        this.settleActive("reject", new ComputerError("helper_unavailable", `Helper emitted invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
    }
  }

  private withUnproven(err: ComputerError, active: ActiveUdsRequest | null): ComputerError {
    if (!active || active.replayable || !active.written) return err;
    if (err.code !== "action_timeout" && err.code !== "helper_unavailable") return err;
    return new ComputerError(err.code, err.message, err.hint, { ...err.details, committed: "unproven" });
  }

  private handleSocketDrop(sock: Socket, message: string): void {
    if (this.socket !== sock) return;
    const active = this.active;
    this.cleanupConnection();
    this.settleActive("reject", this.withUnproven(new ComputerError("helper_unavailable", message), active));
  }

  private settleActive(kind: "resolve" | "reject", value: unknown): void {
    const cur = this.active;
    if (!cur) return;
    this.active = null;
    clearTimeout(cur.timer);
    if (kind === "resolve") cur.resolve(value);
    else cur.reject(value as Error);
  }

  private cleanupConnection(): void {
    this.clearIdleTimer();
    const sock = this.socket;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    if (sock && !sock.destroyed) sock.destroy();
    const pid = this.helperPid;
    this.helperPid = undefined;
    sendSignalSafely(pid, "SIGTERM");
    if (this.runDir) {
      rmSync(this.runDir, { recursive: true, force: true });
      this.runDir = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pendingCount > 0 || this.active || !this.socket) return;
      try { this.socket.write('{"op":"shutdown"}\n', "utf8"); } catch { /* ignore */ }
      this.cleanupConnection();
    }, idleMs).unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }
}
