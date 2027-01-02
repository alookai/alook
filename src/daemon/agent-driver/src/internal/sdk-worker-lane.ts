import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { Utf8LineFramer, Utf8TextDecoder } from "./utf8-lines.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  LaneAdmission, LaneSendInput, LaneStartInput, LaneStopInput,
  RuntimeLane, RuntimeLaneEventMap, SpawnedProcessHandle,
} from "./adapter.js";
import {
  SESSION_STOP_GRACE_MS,
  spawnAgentProcess,
  supervisedProcessTimeoutMs,
} from "./kill-tree.js";
import { scrubAgentSpawnEnv } from "./probe.js";
import { scrubDriverErrorMessage } from "./errors.js";
import { MODEL_DISCOVERY_PROBE_TIMEOUT_MS } from "./model-discovery-error.js";
import { sdkWorkerMain, type SdkWorkerFactory, type SdkWorkerInit, type SdkWorkerEvent } from "./sdk-worker-api.js";
import { stopSpawnedProcess } from "./stop-process.js";
import { createStreamFlushGate, isChildProcessInstance, type StreamFlushGate } from "./utils.js";

export class SdkRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const STDOUT_FLUSH_WAIT_MS = 50;

export class SdkWorkerLane implements RuntimeLane {
  private readonly events = new EventEmitter();
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly child: SpawnedProcessHandle;
  private readonly directory: string;
  private readonly init: SdkWorkerInit;
  private sequence = 0;
  private sessionId: string | null = null;
  private readonly stdout = new Utf8LineFramer(MAX_LINE_BYTES);
  private readonly stderr = new Utf8TextDecoder();
  private readonly stdoutGate: StreamFlushGate;
  private started = false;
  private activated = false;
  private stopping = false;
  private stopReason?: string;
  private suppressExit = false;
  private exitEmitted = false;
  private stdoutFailed = false;
  private exited = false;
  private exitInfo: { code: number | null; signal: string | null } | null = null;
  private preActivationError: Error | null = null;
  private stopPromise?: Promise<void>;

  constructor(
    factory: SdkWorkerFactory,
    init: Omit<SdkWorkerInit, "moduleUrl"> & { readonly modulePath: string },
    environment: NodeJS.ProcessEnv,
  ) {
    const { modulePath, ...options } = init;
    this.init = { ...options, moduleUrl: pathToFileURL(modulePath).href };
    const source = `void (${sdkWorkerMain.toString()})(${factory.toString()});`;
    this.directory = mkdtempSync(join(tmpdir(), "alook-sdk-worker-"));
    this.events.on("error", () => {});
    const entry = join(this.directory, "worker.mjs");
    try {
      writeFileSync(entry, source, { mode: 0o600 });
      this.child = spawnAgentProcess(process.execPath, ["--experimental-import-meta-resolve", entry], { cwd: init.cwd, env: scrubAgentSpawnEnv(environment), shell: false });
    } catch (error) { rmSync(this.directory, { recursive: true, force: true }); throw error; }
    this.stdoutGate = createStreamFlushGate(!this.child.stdout);
    this.child.stdout?.on("data", (chunk) => this.read(chunk));
    this.child.stdout?.on("end", () => {
      if (!this.stdoutFailed && !this.exitEmitted) {
        this.readLines(this.stdout.end());
      }
      this.stdoutGate.markEnded();
    });
    (this.child.stdout as { on?: (event: string, listener: () => void) => unknown } | null | undefined)?.on?.(
      "close",
      () => this.stdoutGate.markEnded(),
    );
    this.child.stderr?.on("data", (chunk) => {
      const text = this.stderr.write(chunk);
      if (text) this.events.emit("stderr", scrubDriverErrorMessage(text));
    });
    this.child.stderr?.on("end", () => {
      const text = this.stderr.end();
      if (text) this.events.emit("stderr", scrubDriverErrorMessage(text));
    });
    this.child.stdin?.on?.("error", (error) => {
      if (this.exited || this.exitEmitted) return;
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.rejectPending(normalized);
      if (this.stopping) return;
      if (this.activated) {
        this.failFatalTransport(normalized);
        return;
      }
      this.preActivationError ??= normalized;
      this.events.emit("error", normalized);
    });
    this.child.on("error", (error) => {
      if (this.exited || this.exitEmitted) return;
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.rejectPending(normalized);
      if (!this.stopping && this.activated) {
        this.failFatalTransport(normalized);
        return;
      }
      if (!this.stopping) this.preActivationError ??= normalized;
      this.events.emit("error", normalized);
    });
    this.child.on("exit", (code, signal) => {
      const settleExit = () => {
        this.exited = true;
        this.exitInfo = { code, signal };
        this.rejectPending(new Error("SDK worker exited"));
        if (!this.activated || this.suppressExit) return;
        this.emitExitOnce(code, signal, this.stopReason ? "requested" : "runtime_exit");
      };
      const needStdout = !this.stdoutFailed
        && !this.stdoutGate.ended
        && (isChildProcessInstance(this.child) || this.stdout.pendingByteLength > 0);
      if (needStdout && !this.exitEmitted) {
        void this.stdoutGate.wait(STDOUT_FLUSH_WAIT_MS).then(settleExit);
        return;
      }
      settleExit();
    });
  }

  get currentSessionId(): string | null { return this.sessionId; }

  on<K extends keyof RuntimeLaneEventMap>(event: K, listener: (value: RuntimeLaneEventMap[K]) => void): void {
    this.events.on(event, listener);
  }

  async start(input: LaneStartInput): Promise<LaneAdmission> {
    if (this.started || this.stopping) return { ok: false, reason: "closed" };
    this.started = true;
    try {
      await this.request("open", this.init);
      const admission = await this.send({ ...input, mode: "idle" });
      if (admission.ok) {
        this.activated = true;
        if (this.exited || this.stdoutFailed || this.stopping) {
          this.suppressExit = false;
          queueMicrotask(() => this.emitExitOnce(
            this.exitInfo?.code ?? null,
            this.exitInfo?.signal ?? null,
            this.stopReason ? "requested" : "runtime_exit",
          ));
        } else if (this.preActivationError) {
          const err = this.preActivationError;
          queueMicrotask(() => this.failFatalTransport(err));
        }
      } else {
        this.suppressExit = true;
      }
      return admission;
    } catch (error) {
      this.suppressExit = true;
      if (error instanceof SdkRequestError) {
        return {
          ok: false,
          reason: error.code === "authentication_required" ? "authentication" : error.code,
          error: error.message,
        };
      }
      throw error;
    }
  }

  async probe(
    timeoutMs = supervisedProcessTimeoutMs(
      this.init.probe?.includeModels ? MODEL_DISCOVERY_PROBE_TIMEOUT_MS : 5_000,
    ),
  ): Promise<unknown> {
    return this.request("open", this.init, timeoutMs);
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    if (this.stopping || this.exited) return { ok: false, reason: "closed" };
    return await this.request("send", input) as LaneAdmission;
  }

  async interrupt(): Promise<boolean> {
    if (this.stopping || this.exited) return false;
    return await this.request("interrupt", {}) === true;
  }

  stop(input: LaneStopInput = {}): Promise<void> {
    this.stopReason ??= input.reason ?? "requested_stop";
    this.stopPromise ??= this.stopOnce(input);
    return this.stopPromise;
  }

  private async stopOnce(input: LaneStopInput): Promise<void> {
    this.stopping = true;
    this.rejectPending(new Error("SDK worker is stopping"));
    await stopSpawnedProcess(this.child, {
      graceMs: input.forceAfterMs ?? SESSION_STOP_GRACE_MS,
      closed: this.exited,
    });
    rmSync(this.directory, { recursive: true, force: true });
  }

  private emitExitOnce(
    code: number | null,
    signal: string | null,
    reason: "requested" | "runtime_exit",
  ): void {
    if (this.exitEmitted || this.suppressExit) return;
    this.exitEmitted = true;
    this.events.emit("exit", { code, signal, reason });
  }

  private failFatalTransport(error: Error): void {
    this.rejectPending(error);
    this.events.emit("error", error);
    this.stopPromise ??= this.stopOnce({ reason: "runtime_error", forceAfterMs: 0 });
    void this.stopPromise.catch(() => {});
    if (this.activated && !this.stopReason) {
      this.emitExitOnce(null, null, "runtime_exit");
    } else if (!this.activated) {
      this.suppressExit = true;
    }
  }

  private request(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    const stdin = this.child.stdin;
    if (this.exited || !stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) {
      const error = new Error("SDK worker stdin is unavailable");
      if (this.activated && !this.stopping && !this.exitEmitted) {
        this.failFatalTransport(error);
      }
      return Promise.reject(error);
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        const code = this.init.probe && method === "open" ? "sdk_probe_timeout" : "sdk_request_timeout";
        reject(new SdkRequestError(code, `SDK ${method} did not acknowledge before its deadline`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const line = JSON.stringify({ id, method, params });
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("SDK worker input exceeds its protocol limit"));
        return;
      }
      try {
        stdin.write(`${line}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        const normalized = error instanceof Error ? error : new Error(String(error));
        if (this.activated && !this.stopping && !this.exitEmitted) {
          this.failFatalTransport(normalized);
        }
        reject(normalized);
      }
    });
  }

  private read(chunk: Uint8Array | string): void {
    if (this.stdoutFailed || this.exitEmitted) return;
    let lines: string[];
    try {
      lines = this.stdout.write(chunk);
    } catch {
      this.protocolFailure();
      return;
    }
    this.readLines(lines);
  }

  private readLines(lines: readonly string[]): void {
    for (const line of lines) {
      if (this.stdoutFailed || this.exitEmitted) return;
      try {
        const frame = JSON.parse(line) as {
          id?: number;
          result?: unknown;
          error?: { code?: string; message?: string };
          event?: SdkWorkerEvent;
        };
        if (typeof frame.id === "number") {
          const pending = this.pending.get(frame.id);
          if (!pending) continue;
          clearTimeout(pending.timer);
          this.pending.delete(frame.id);
          if (frame.error) {
            const code = frame.error.code;
            const message = scrubDriverErrorMessage(frame.error.message);
            pending.reject(
              code === "reset_required"
              || code === "incompatible_configuration"
              || code === "authentication_required"
              || code === "runtime_busy"
              || code === "transient_start_failure"
                ? new SdkRequestError(code, message)
                : new Error(message),
            );
          } else pending.resolve(frame.result);
        } else if (frame.event && typeof frame.event.kind === "string") {
          if (frame.event.kind === "worker_error") {
            this.protocolFailure(frame.event.message);
            return;
          }
          if (frame.event.kind === "session_init") this.sessionId = frame.event.sessionId;
          if (frame.event.kind === "error" || frame.event.kind === "runtime_diagnostic") {
            frame.event.message = scrubDriverErrorMessage(frame.event.message);
          }
          this.events.emit("runtime_event", frame.event);
        }
      } catch {
        this.protocolFailure();
        return;
      }
    }
  }

  private protocolFailure(message = "SDK worker emitted an invalid or oversized protocol frame"): void {
    if (this.stdoutFailed) return;
    this.stdoutFailed = true;
    this.stdoutGate.markEnded();
    this.stdout.clear();
    this.failFatalTransport(new Error(scrubDriverErrorMessage(message)));
  }

  private rejectPending(error: unknown): void {
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
    this.pending.clear();
  }
}
