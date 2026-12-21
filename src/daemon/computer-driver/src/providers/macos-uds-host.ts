import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { ComputerError, type ComputerEnv } from "../contract.js";
import {
  DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_KILL_GRACE_MS, DEFAULT_MAX_BUFFER_BYTES, DEFAULT_REQUEST_TIMEOUT_MS,
  drainNdjsonChunk, ensureOwnedPrivateDir, isValidExternalPid, sanitizeChildEnv, terminatePidWithEscalation,
  withUnprovenCommitment, type ActiveNdjsonRequest, type NdjsonCallOptions,
} from "../host-process.js";

const execFileAsync = promisify(execFile);
const CONNECT_TIMEOUT_MS = 12_000;
const CONNECT_RETRY_MS = 50;
const STALE_UDS_DIR_AGE_MS = 10 * 60 * 1000;

function probeUnixSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(socketPath);
    const timer = setTimeout(() => { s.destroy(); resolve(true); }, 100).unref();
    s.once("connect", () => { clearTimeout(timer); s.destroy(); resolve(true); });
    s.once("error", () => { clearTimeout(timer); s.destroy(); resolve(false); });
  });
}

export async function sweepStaleMacosUdsDirs(
  uid: string,
  baseDir = "/tmp",
  maxAgeMs = STALE_UDS_DIR_AGE_MS,
): Promise<number> {
  let removed = 0;
  const prefix = `cd-${uid}-`;
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  let entries: string[];
  try { entries = readdirSync(baseDir); } catch { return 0; }
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(baseDir, name);
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (expectedUid !== null && st.uid !== expectedUid) continue;
      if (now - st.mtimeMs < maxAgeMs) continue;
      const sockPath = join(dir, "s");
      if (existsSync(sockPath)) {
        const sockSt = lstatSync(sockPath);
        if (sockSt.isSocket() && (await probeUnixSocketAlive(sockPath))) continue;
      }
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch { /* best-effort */ }
  }
  return removed;
}

interface MacosUdsHostOptions {
  bundlePath: string;
  env?: ComputerEnv;
  redactEnvPatterns?: readonly RegExp[];
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxBufferBytes?: number;
  killGraceMs?: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function sendShutdownAndClose(sock: Socket | null): Promise<void> {
  if (!sock || sock.destroyed) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off("close", done);
      resolve();
    };
    const timer = setTimeout(done, 150);
    sock.once("close", done);
    try {
      sock.write('{"op":"shutdown"}\n', "utf8", () => { /* flushed */ });
    } catch {
      done();
    }
  });
  if (!sock.destroyed) sock.destroy();
}

export class MacosUdsProcessHost {
  private socket: Socket | null = null;
  private buffer: Uint8Array = Buffer.alloc(0);
  private active: ActiveNdjsonRequest<NodeJS.Timeout> | null = null;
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
    await sendShutdownAndClose(sock);
    await terminatePidWithEscalation(pid, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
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
    await sweepStaleMacosUdsDirs(uid);
    let runDir: string | null = null;
    let sock: Socket | null = null;
    let launchedPid: number | undefined;
    try {
      runDir = mkdtempSync(join("/tmp", `cd-${uid}-`));
      chmodSync(runDir, 0o700);
      ensureOwnedPrivateDir(runDir);
      const socketPath = join(runDir, "s");
      const tokenPath = join(runDir, "t");
      const token = randomBytes(32).toString("hex");
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
      const fd = openSync(tokenPath, flags, 0o600);
      try { writeFileSync(fd, `${token}\n`, "utf8"); } finally { closeSync(fd); }

      const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      await execFileAsync(
        "/usr/bin/open",
        [
          "-g", "-n", "-a", this.options.bundlePath,
          "--args", "--socket", socketPath, "--token-file", tokenPath, "--idle-timeout-ms", String(idleMs),
        ],
        {
          timeout: 10_000,
          env: sanitizeChildEnv(this.options.env ?? process.env, { redactPatterns: this.options.redactEnvPatterns }),
        },
      );

      this.runDir = runDir;
      sock = await this.connectSocketWithRetry(socketPath);
      if (this.disposed) {
        sock.destroy();
        throw new ComputerError("helper_unavailable", "Helper host was disposed during connect.");
      }

      this.socket = sock;
      this.buffer = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => this.handleChunk(sock!, chunk));
      sock.on("error", (err) => this.handleSocketDrop(sock!, `Helper socket error: ${err.message}`));
      sock.on("close", () => this.handleSocketDrop(sock!, "Helper socket closed unexpectedly."));

      const authResp = (await this.sendLine(sock, `${JSON.stringify({ auth: token })}\n`, 5_000, true)) as { ok?: boolean; pid?: number };
      if (isValidExternalPid(authResp?.pid)) launchedPid = authResp.pid;
      if (this.disposed) {
        if (launchedPid) this.helperPid = launchedPid;
        await sendShutdownAndClose(sock);
        await terminatePidWithEscalation(launchedPid, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        this.cleanupConnection();
        throw new ComputerError("helper_unavailable", "Helper host was disposed during authentication.");
      }
      if (!authResp || authResp.ok !== true) {
        this.cleanupConnection();
        throw new ComputerError("permission_denied", "macOS helper app rejected authentication token.");
      }
      if (launchedPid) this.helperPid = launchedPid;
      return sock;
    } catch (err) {
      if (sock && !sock.destroyed) sock.destroy();
      this.cleanupConnection();
      if (runDir) rmSync(runDir, { recursive: true, force: true });
      if (err instanceof ComputerError) throw err;
      throw new ComputerError("helper_unavailable", `Failed launching macOS helper app: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async connectSocketWithRetry(socketPath: string): Promise<Socket> {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (Date.now() < deadline && !this.disposed) {
      if (existsSync(socketPath)) {
        try {
          const st = lstatSync(socketPath);
          const remaining = Math.max(100, deadline - Date.now());
          if (st.isSocket() && (typeof process.getuid !== "function" || st.uid === process.getuid())) {
            const connected = await new Promise<Socket | null>((resolve) => {
              const s = createConnection(socketPath);
              const timer = setTimeout(() => { s.destroy(); resolve(null); }, remaining);
              const onErr = () => { clearTimeout(timer); s.destroy(); resolve(null); };
              s.once("error", onErr);
              s.once("connect", () => { clearTimeout(timer); s.off("error", onErr); resolve(s); });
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
        this.settleActive("reject", withUnprovenCommitment(new ComputerError("action_timeout", `Helper request timed out after ${timeoutMs}ms.`), active));
      }, timeoutMs).unref();
      const entry: ActiveNdjsonRequest<NodeJS.Timeout> = { resolve: resolvePromise, reject: rejectPromise, timer, replayable, written: false };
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
    const drained = drainNdjsonChunk(this.buffer, chunk, this.options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES);
    this.buffer = drained.buffer;
    for (const value of drained.values) {
      if (this.active) this.settleActive("resolve", value);
    }
    if (drained.error) {
      this.cleanupConnection();
      this.settleActive("reject", drained.error);
    }
  }

  private handleSocketDrop(sock: Socket, message: string): void {
    if (this.socket !== sock) return;
    const active = this.active;
    this.cleanupConnection();
    this.settleActive("reject", withUnprovenCommitment(new ComputerError("helper_unavailable", message), active));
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
    void terminatePidWithEscalation(pid, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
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
      const sock = this.socket;
      const pid = this.helperPid;
      const dir = this.runDir;
      this.socket = null;
      this.helperPid = undefined;
      this.runDir = null;
      this.buffer = Buffer.alloc(0);
      void (async () => {
        await sendShutdownAndClose(sock);
        await terminatePidWithEscalation(pid, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        if (dir) rmSync(dir, { recursive: true, force: true });
      })();
    }, idleMs).unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }
}
