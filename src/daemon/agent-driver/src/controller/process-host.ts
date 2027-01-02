
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "events";
import { Utf8LineFramer } from "../internal/utf8-lines.js";
import { stopSpawnedProcess } from "../internal/stop-process.js";
import { createStreamFlushGate, isChildProcessInstance } from "../internal/utils.js";
import type {
  BackendConfig,
  AdapterLaunchContext,
  BackendExecution,
  LaneAdmission,
  LaneInterruptInput,
  LaneSendInput,
  LaneStartInput,
  LaneStopInput,
  RuntimeLane,
  RuntimeLaneEventMap,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "../internal/adapter.js";
import type {
  BuiltinBackendId,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
} from "../contract.js";
import { combineAbortSignals } from "../internal/cli-transport.js";
import {
  attachWindowsRunnerStderrConsumer,
  classifySpawnErrorIfErrno,
  formatSpawnFailureMessage,
  getSpawnFailureDetails,
  isDefinitiveSpawnErrno,
  toSpawnFailureJsonDetails,
  type SpawnFailureDetails,
} from "../internal/kill-tree.js";

const DEFAULT_PROMPT_ADMISSION_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const PRE_START_STDERR_FLUSH_WAIT_MS = 50;

interface ProcessLaneOptions {
  /** Observability-only tap for each complete non-empty stdout line, before parsing. */
  onRawStdoutLine?: (line: string) => void;
  /** One-shot adapters that do not exit promptly after terminal output. */
  stopAfterTurn?: boolean;
  /** Maximum time to wait for a vendor/transport-owned turn receipt. */
  promptAdmissionTimeoutMs?: number;
  /** Maximum buffered bytes allowed for a single stdout line before failing closed. */
  maxStdoutLineBytes?: number;
}

interface PendingInterrupt {
  readonly input: LaneInterruptInput;
  readonly promise: Promise<boolean>;
  readonly resolve: (accepted: boolean) => void;
  readonly reject: (error: unknown) => void;
}

export interface ProcessAdapterPrimitives<Id extends string, Config> {
  readonly id: Id;
  readonly execution: BackendExecution;
  readonly currentSessionId: string | null;
  spawn(ctx: AdapterLaunchContext<Id, Config>): Promise<SpawnedProcess>;
  normalizeLine(line: string): import("../internal/adapter.js").AdapterEvent[];
  encodeMessage(
    text: string,
    sessionId: string | null,
    opts?: import("../internal/adapter.js").EncodeMessageOptions,
  ): string | null;
  interrupt(input: LaneInterruptInput, process: SpawnedProcessHandle): Promise<boolean>;
  updateSettings?(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult>;
}

export class ProcessLane<Id extends string = BuiltinBackendId, Config = BackendConfig> implements RuntimeLane {
  private readonly events = new EventEmitter();
  private readonly spawnAbort = new AbortController();
  private process: SpawnedProcessHandle | null = null;
  private started = false;
  private requestedStopReason?: string;
  private admissionSequence = 0;
  private activeTerminalReceipt?: string;
  private spawnPromise?: Promise<SpawnedProcess>;
  private stopPromise?: Promise<void>;
  private pendingInterrupt?: PendingInterrupt;
  private spawnFailureDetails?: SpawnFailureDetails;
  private processError?: unknown;
  private initialStartComplete = false;
  private suppressExit = false;
  private exitEmitted = false;
  private pendingPromptAdmission?: {
    resolve(admission: LaneAdmission): void;
    timer?: ReturnType<typeof setTimeout>;
  };

  constructor(
    private readonly driver: ProcessAdapterPrimitives<Id, Config>,
    private readonly ctx: AdapterLaunchContext<Id, Config>,
    private readonly opts: ProcessLaneOptions = {},
  ) {}

  get pid(): number | undefined {
    return this.process?.pid;
  }
  get currentSessionId(): string | null {
    return this.driver.currentSessionId;
  }
  get exitCode(): number | null {
    return this.process?.exitCode ?? null;
  }
  get signalCode(): string | null {
    return this.process?.signalCode ?? null;
  }
  get closed(): boolean {
    return this.process ? this.process.exitCode != null || this.process.signalCode != null : false;
  }

  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void {
    this.events.on(event, listener);
  }

  async start(input: LaneStartInput): Promise<LaneAdmission> {
    if (this.started) {
      return { ok: false, reason: "runtime_error", error: "runtime session already started" };
    }
    this.started = true;
    if (this.requestedStopReason) {
      return { ok: false, reason: "closed", error: "runtime lane stopped before spawn" };
    }
    const launchCtx: AdapterLaunchContext<Id, Config> = {
      ...this.ctx,
      prompt: input.text,
      config: { ...this.ctx.config, sessionId: input.sessionId ?? this.ctx.config.sessionId },
      abortSignal: combineAbortSignals(this.ctx.abortSignal, this.spawnAbort.signal),
    };
    const pendingAuthority = !input.terminalOwner && this.requiresAuthoritativeOwner()
      ? this.admitPrompt(undefined, `${this.driver.id}:process:${this.ctx.launchId}`)
      : undefined;
    let spawned: SpawnedProcess;
    let spawnPromise: Promise<SpawnedProcess> | undefined;
    try {
      spawnPromise = this.driver.spawn(launchCtx).then((result) => {
        this.process = result.process;
        this.attachProcess(result.process);
        return result;
      });
      this.spawnPromise = spawnPromise;
      spawned = await spawnPromise;
    } catch (error) {
      if (this.requestedStopReason) {
        return { ok: false, reason: "closed", error: "runtime lane stopped during spawn" };
      }
      this.settlePendingInterrupt(false);
      this.settlePendingPrompt(this.buildSpawnFailureAdmission(error));
      throw error;
    } finally {
      if (spawnPromise && this.spawnPromise === spawnPromise) this.spawnPromise = undefined;
    }
    const { process: proc } = spawned;
    if (this.requestedStopReason) {
      await this.stop({ reason: this.requestedStopReason, forceAfterMs: 0 }).catch(() => {});
      return { ok: false, reason: "closed", error: "runtime lane stopped during spawn" };
    }
    if (isChildProcessInstance(proc) && proc.pid === undefined && !this.closed) {
      const spawnFailure = await this.waitForProcessSpawn(proc);
      if (spawnFailure) {
        this.suppressExit = true;
        this.settlePendingInterrupt(false);
        this.settlePendingPrompt(spawnFailure);
        await this.stop({ reason: this.requestedStopReason ?? "failed_start", forceAfterMs: 0 })
          .catch(() => {});
        return pendingAuthority ?? spawnFailure;
      }
    }
    this.dispatchPendingInterrupt(proc);
    this.armPendingPromptTimeout();
    if (this.driver.execution.lifetime === "session" && !this.writableStdin(proc)) {
      const rejection = this.stdinUnavailableAdmission();
      this.settlePendingPrompt(rejection);
      return pendingAuthority ?? rejection;
    }
    const fallbackReceipt = `${this.driver.id}:process:${proc.pid ?? this.ctx.launchId}`;
    return pendingAuthority ?? this.admitPrompt(input.terminalOwner, fallbackReceipt);
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    const proc = this.process;
    if (!proc || this.closed) return { ok: false, reason: "closed" };
    const stdin = this.writableStdin(proc);
    if (!stdin) return this.stdinUnavailableAdmission();
    if (input.mode === "idle" && this.pendingPromptAdmission) {
      return { ok: false, reason: "runtime_busy", error: "prompt admission is already pending" };
    }
    const encoded = this.driver.encodeMessage(input.text, input.sessionId ?? null, { mode: input.mode, inputs: input.inputs });
    if (encoded === null && input.mode === "busy" && this.driver.execution.lifetime === "session") {
      return { ok: false, reason: "runtime_busy", error: "runtime is not ready to accept busy steering" };
    }
    if (!encoded) return { ok: false, reason: "unsupported" };
    if (input.mode === "idle") {
      const admission = this.admitPrompt(input.terminalOwner, `${this.driver.id}:send:${++this.admissionSequence}`);
      try {
        stdin.write(encoded + "\n");
      } catch (error) {
        this.activeTerminalReceipt = undefined;
        this.settlePendingPrompt({ ok: false, reason: "runtime_error", error: String(error) });
        throw error;
      }
      return admission;
    }
    try {
      stdin.write(encoded + "\n");
    } catch (error) {
      this.failFatalTransport(error, false);
      throw error;
    }
    const receipt = input.terminalOwner ?? `${this.driver.id}:send:${++this.admissionSequence}`;
    return {
      ok: true,
      acceptedAs: "steer",
      receipt,
    };
  }

  private admitPrompt(terminalOwner: string | undefined, fallbackReceipt: string): Promise<LaneAdmission> {
    if (terminalOwner) {
      this.activeTerminalReceipt = terminalOwner;
      this.initialStartComplete = true;
      return Promise.resolve({ ok: true, acceptedAs: "prompt", receipt: terminalOwner });
    }
    if (!this.requiresAuthoritativeOwner()) {
      this.activeTerminalReceipt = fallbackReceipt;
      this.initialStartComplete = true;
      return Promise.resolve({ ok: true, acceptedAs: "prompt", receipt: fallbackReceipt });
    }
    return new Promise<LaneAdmission>((resolve) => {
      this.pendingPromptAdmission = { resolve };
      this.armPendingPromptTimeout();
    });
  }

  private armPendingPromptTimeout(): void {
    const pending = this.pendingPromptAdmission;
    if (!this.process || !pending || pending.timer) return;
    pending.timer = setTimeout(() => {
      if (this.pendingPromptAdmission !== pending) return;
      this.settlePendingPrompt({
        ok: false,
        reason: "admission_timeout",
        error: "runtime did not acknowledge command admission before the deadline",
      });
      void this.stop({ reason: "admission_timeout", forceAfterMs: 0 }).catch(() => {});
    }, this.opts.promptAdmissionTimeoutMs ?? DEFAULT_PROMPT_ADMISSION_TIMEOUT_MS);
    pending.timer.unref?.();
  }

  private writableStdin(proc: SpawnedProcessHandle): NonNullable<SpawnedProcessHandle["stdin"]> | null {
    const stdin = proc.stdin;
    return stdin && !stdin.destroyed && !stdin.writableEnded && stdin.writable !== false ? stdin : null;
  }

  private stdinUnavailableAdmission(): LaneAdmission {
    return {
      ok: false,
      reason: "stdin_unavailable",
      error: "runtime stdin is not writable",
    };
  }

  private requiresAuthoritativeOwner(): boolean {
    return this.driver.execution.terminalOwnership === "vendor_message"
      || this.driver.execution.terminalOwnership === "transport_request";
  }

  private settlePendingPrompt(admission: LaneAdmission): void {
    const pending = this.pendingPromptAdmission;
    if (!pending) return;
    this.pendingPromptAdmission = undefined;
    if (pending.timer) clearTimeout(pending.timer);
    if (admission.ok) {
      this.activeTerminalReceipt = admission.receipt;
      this.initialStartComplete = true;
    }
    pending.resolve(admission);
  }

  stop(opts: LaneStopInput = {}): Promise<void> {
    this.requestedStopReason ??= opts.reason ?? "requested_stop";
    this.spawnAbort.abort();
    this.settlePendingInterrupt(false);
    this.settlePendingPrompt({ ok: false, reason: "closed", error: "runtime lane stopped before command admission" });
    if (!this.process && !this.spawnPromise) return Promise.resolve();
    this.stopPromise ??= this.stopProcess(opts);
    return this.stopPromise;
  }

  private async stopProcess(opts: LaneStopInput): Promise<void> {
    await this.spawnPromise?.catch(() => undefined);
    const proc = this.process;
    if (!proc) return;
    await stopSpawnedProcess(proc, {
      graceMs: opts?.forceAfterMs,
      signal: opts?.signal,
      closed: this.closed,
    });
  }

  async interrupt(input: LaneInterruptInput): Promise<boolean> {
    const proc = this.process;
    if (!proc) {
      if (!this.started || this.requestedStopReason || !this.spawnPromise) return false;
      if (this.pendingInterrupt) return this.pendingInterrupt.promise;
      let resolve!: (accepted: boolean) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<boolean>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      this.pendingInterrupt = { input, promise, resolve, reject };
      return promise;
    }
    if (this.closed) return false;
    return this.driver.interrupt(input, proc);
  }

  private dispatchPendingInterrupt(proc: SpawnedProcessHandle): void {
    const pending = this.pendingInterrupt;
    if (!pending) return;
    this.pendingInterrupt = undefined;
    void this.driver.interrupt(pending.input, proc).then(pending.resolve, pending.reject);
  }

  private settlePendingInterrupt(accepted: boolean): void {
    const pending = this.pendingInterrupt;
    if (!pending) return;
    this.pendingInterrupt = undefined;
    pending.resolve(accepted);
  }

  updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    return this.driver.updateSettings?.(input) ?? Promise.resolve({ status: "unsupported" });
  }

  private extractSpawnFailureDetails(err: unknown): SpawnFailureDetails | undefined {
    const details = getSpawnFailureDetails(err)
      ?? this.spawnFailureDetails
      ?? classifySpawnErrorIfErrno(
        err,
        this.ctx.workingDirectory,
        process.platform === "win32" ? "supervisor_powershell" : "target_binary",
      );
    if (details) this.spawnFailureDetails ??= details;
    return details;
  }

  private buildSpawnFailureAdmission(err: unknown, details?: SpawnFailureDetails): LaneAdmission {
    const resolved = details ?? this.extractSpawnFailureDetails(err);
    const spawnMeta = resolved
      ? {
          details: toSpawnFailureJsonDetails(resolved),
          retryable: !isDefinitiveSpawnErrno(resolved.errno),
        }
      : {};
    return {
      ok: false,
      reason: "runtime_error",
      error: resolved ? formatSpawnFailureMessage(resolved) : String(err),
      ...spawnMeta,
    };
  }

  private waitForProcessSpawn(proc: ChildProcess): Promise<LaneAdmission | null> {
    if (this.processError !== undefined) {
      return Promise.resolve(this.buildSpawnFailureAdmission(this.processError));
    }
    return new Promise<LaneAdmission | null>((resolve) => {
      let settled = false;
      const cleanup = () => {
        proc.off("spawn", onSpawn);
        proc.off("error", onError);
        proc.off("close", onClose);
        this.spawnAbort.signal.removeEventListener("abort", onAbort);
      };
      const finish = (result: LaneAdmission | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onSpawn = () => finish(null);
      const onAbort = () => finish({
        ok: false,
        reason: "closed",
        error: "runtime lane stopped during spawn",
      });
      const onError = (err: unknown) => finish(this.buildSpawnFailureAdmission(err));
      const onClose = () => {
        const details = this.spawnFailureDetails;
        finish(details
          ? this.buildSpawnFailureAdmission(undefined, details)
          : { ok: false, reason: "closed", error: "runtime exited before spawn completed" });
      };
      proc.once("spawn", onSpawn);
      proc.once("error", onError);
      proc.once("close", onClose);
      this.spawnAbort.signal.addEventListener("abort", onAbort, { once: true });
    });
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

  private failFatalTransport(error: unknown, emitError = true): void {
    const normalized = error instanceof Error ? error : new Error(String(error));
    const hadPendingAdmission = Boolean(this.pendingPromptAdmission);
    this.activeTerminalReceipt = undefined;
    this.settlePendingInterrupt(false);
    this.settlePendingPrompt({ ok: false, reason: "runtime_error", error: normalized.message });
    if (emitError && this.events.listenerCount("error") > 0) {
      this.events.emit("error", normalized);
    }
    this.stopPromise ??= this.stopProcess({ reason: "runtime_error", forceAfterMs: 0 });
    void this.stopPromise.catch(() => {});
    if (!this.initialStartComplete && hadPendingAdmission) {
      this.suppressExit = true;
    } else if (!this.requestedStopReason) {
      this.emitExitOnce(null, null, "runtime_exit");
    }
  }

  private attachProcess(proc: SpawnedProcessHandle): void {
    const stdout = new Utf8LineFramer(
      this.opts.maxStdoutLineBytes ?? DEFAULT_MAX_STDOUT_LINE_BYTES,
    );
    let stdoutFailed = false;
    const stdoutGate = createStreamFlushGate(!proc.stdout);
    const stderrGate = createStreamFlushGate(!proc.stderr);
    const processStdoutLine = (line: string): void => {
      if (!line.trim()) return;
      try {
        this.opts.onRawStdoutLine?.(line);
      } catch {
        /* an observability tap cannot alter runtime parsing */
      }
      for (const event of this.driver.normalizeLine(line)) {
        if (event.kind === "turn_owner" && event.receipt.trim()) {
          this.settlePendingPrompt({ ok: true, acceptedAs: "prompt", receipt: event.receipt });
        } else if (
          event.kind === "error"
          && event.scope !== "input"
          && event.scope !== "operation"
          && event.scope !== "diagnostic"
          && this.pendingPromptAdmission
        ) {
          this.settlePendingPrompt({
            ok: false,
            reason: event.code === "reset_required" ? "reset_required" : "runtime_error",
            error: event.message,
          });
        }
        const ownedEvent = event.kind === "turn_end" && !event.turnOwner && this.activeTerminalReceipt
          ? { ...event, turnOwner: this.activeTerminalReceipt }
          : event;
        this.events.emit("runtime_event", ownedEvent);
        const ownsTerminal = ownedEvent.kind === "turn_end"
          && Boolean(this.activeTerminalReceipt)
          && ownedEvent.turnOwner === this.activeTerminalReceipt;
        if (ownsTerminal) this.activeTerminalReceipt = undefined;
        if (ownsTerminal && this.opts.stopAfterTurn) {
          void this.stop({ reason: "turn_complete", forceAfterMs: 2_000 }).catch(() => {});
        }
      }
    };
    proc.stdout?.on("data", (chunk) => {
      if (stdoutFailed || this.exitEmitted || this.suppressExit) return;
      this.events.emit("stdout", chunk.toString());
      let lines: string[];
      try {
        lines = stdout.write(chunk);
      } catch (error) {
        stdoutFailed = true;
        stdoutGate.markEnded();
        this.failFatalTransport(error);
        return;
      }
      for (const line of lines) {
        if (stdoutFailed || this.exitEmitted || this.suppressExit) return;
        processStdoutLine(line);
      }
    });
    proc.stdout?.on("end", () => {
      if (!stdoutFailed && !this.exitEmitted && !this.suppressExit) {
        for (const line of stdout.end()) {
          if (stdoutFailed || this.exitEmitted || this.suppressExit) break;
          processStdoutLine(line);
        }
      }
      stdoutGate.markEnded();
    });
    (proc.stdout as { on?: (event: string, listener: () => void) => unknown } | null | undefined)?.on?.(
      "close",
      () => stdoutGate.markEnded(),
    );
    attachWindowsRunnerStderrConsumer(proc.stderr, {
      onSpawnError: (details) => {
        this.spawnFailureDetails ??= details;
        stderrGate.markEnded();
      },
      onVisibleText: (visible) => {
        this.events.emit("stderr", visible);
      },
    });
    if (proc.stderr) {
      const markStderrEnded = () => stderrGate.markEnded();
      proc.stderr.on("end", markStderrEnded);
      (proc.stderr as { on?: (event: string, listener: () => void) => unknown }).on?.(
        "close",
        markStderrEnded,
      );
    }
    proc.stdin?.on?.("error", (err) => {
      if (this.closed) return;
      const normalized = err instanceof Error ? err : new Error(String(err));
      const hadPendingAdmission = Boolean(this.pendingPromptAdmission);
      this.settlePendingPrompt({ ok: false, reason: "runtime_error", error: normalized.message });
      if (this.requestedStopReason || this.stopPromise) return;
      if (!hadPendingAdmission && this.initialStartComplete) {
        this.failFatalTransport(normalized);
        return;
      }
      if (this.events.listenerCount("error") > 0) this.events.emit("error", normalized);
    });
    proc.on("error", (err) => {
      this.processError ??= err;
      const admission = this.buildSpawnFailureAdmission(err);
      const hadPendingAdmission = Boolean(this.pendingPromptAdmission);
      this.settlePendingPrompt(admission);
      if (this.events.listenerCount("error") > 0) this.events.emit("error", err);
      if (!hadPendingAdmission && this.initialStartComplete && !this.requestedStopReason) {
        this.failFatalTransport(err, false);
      }
    });
    proc.on("exit", (code, signal) => {
      const hadPendingAdmission = Boolean(this.pendingPromptAdmission);
      const settleExit = () => {
        const details = this.spawnFailureDetails;
        if (details) {
          this.settlePendingPrompt(this.buildSpawnFailureAdmission(undefined, details));
        } else {
          this.settlePendingPrompt({
            ok: false,
            reason: "closed",
            error: "runtime exited before command admission",
          });
        }
        if (!this.initialStartComplete && hadPendingAdmission) return;
        this.emitExitOnce(code, signal, this.requestedStopReason ? "requested" : "runtime_exit");
      };
      const needStderr = !this.initialStartComplete
        && hadPendingAdmission
        && !this.spawnFailureDetails
        && !stderrGate.ended;
      const needStdout = !stdoutFailed
        && !stdoutGate.ended
        && (isChildProcessInstance(proc) || stdout.pendingByteLength > 0);
      if (needStdout || needStderr) {
        const waits: Array<Promise<void>> = [];
        if (needStdout) waits.push(stdoutGate.wait(PRE_START_STDERR_FLUSH_WAIT_MS));
        if (needStderr) waits.push(stderrGate.wait(PRE_START_STDERR_FLUSH_WAIT_MS));
        void Promise.all(waits).then(settleExit);
        return;
      }
      settleExit();
    });
  }
}

export function createProcessLane<Id extends string, Config>(
  driver: ProcessAdapterPrimitives<Id, Config>,
  ctx: AdapterLaunchContext<Id, Config>,
  opts?: ProcessLaneOptions,
): ProcessLane<Id, Config> {
  return new ProcessLane(driver, ctx, opts);
}
