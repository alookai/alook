import { EventEmitter } from "node:events";
import type {
  AgentInteractiveInputRequest,
  AgentInteractiveInputResponse,
  AgentInteractiveOption,
} from "../contract.js";
import type {
  AdapterEvent,
  AdapterLaunchContext,
  LaneAdmission,
  LaneInterruptInput,
  LaneSendInput,
  LaneStartInput,
  LaneStopInput,
  RuntimeLane,
  RuntimeLaneEventMap,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "./adapter.js";
import { killProcessTree, SESSION_STOP_GRACE_MS } from "./kill-tree.js";
import { Utf8LineFramer, Utf8TextDecoder } from "./utf8-lines.js";
import { asRecord } from "./utils.js";

const ACP_PROTOCOL_VERSION = 1;
export const ACP_HANDSHAKE_TIMEOUT_MS = 15_000;
const TRANSIENT_START_CLOSE_BUDGET_MS = 250;
export const ACP_PROMPT_STOP_REASONS = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);

type JsonRpcId = number | string;
export type JsonRecord = Record<string, unknown>;

export interface AcpBasePromptRequest {
  readonly requestId: number;
  readonly receipt: string;
}

interface PendingCall {
  readonly kind: "call";
  readonly method: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

interface PendingPrompt<TPrompt extends AcpBasePromptRequest> {
  readonly kind: "prompt";
  readonly method: "session/prompt";
  readonly prompt: TPrompt;
}

type PendingAcpRequest<TPrompt extends AcpBasePromptRequest> =
  | PendingCall
  | PendingPrompt<TPrompt>;

interface PendingRpcRequest {
  readonly id: number;
  readonly promise: Promise<unknown>;
}

export interface AcpProcessFactory<TSpawned extends SpawnedProcess = SpawnedProcess> {
  spawn(ctx: AdapterLaunchContext): Promise<TSpawned>;
}

export interface AcpLaneBaseOptions {
  readonly onRawStdoutLine?: (line: string) => void;
  readonly handshakeTimeoutMs?: number;
}

interface AcpLaneConfig {
  readonly label: string;
  readonly source: string;
  readonly errorPrefix: string;
  readonly includeRpcErrorDataDetail?: boolean;
  readonly safeLabelPattern?: RegExp;
  readonly permissionMode: "active_prompt" | "active_session";
}

export class AcpResetRequiredError extends Error {}
export class AcpIncompatibleError extends Error {}
export class AcpAuthenticationError extends Error {}
export class AcpTransientStartError extends Error {}

export class AcpRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

function isAcpMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bsession\b.*\b(not found|missing|unknown|invalid)\b/i.test(message)
    || /\b(not found|missing|unknown|invalid)\b.*\bsession\b/i.test(message);
}

const DEFAULT_SAFE_LABEL_PATTERN = /^[a-z0-9_-]{1,64}$/i;

function normalizeAcpOptionKind(raw: unknown): AgentInteractiveOption["kind"] {
  if (raw === "allow_once" || raw === "allow_always" || raw === "reject_once" || raw === "reject_always") return raw;
  return "default";
}

function extractAcpPermissionTarget(toolCall: JsonRecord | null): string | undefined {
  if (!toolCall) return undefined;
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      const rec = asRecord(loc);
      if (typeof rec?.path === "string" && rec.path.trim()) return rec.path.trim().slice(0, 512);
    }
  }
  const rawInput = toolCall.rawInput;
  if (typeof rawInput === "string" && rawInput.trim()) return rawInput.trim().split("\n")[0]?.slice(0, 512);
  const inputRec = asRecord(rawInput);
  if (!inputRec) return undefined;
  for (const key of ["command", "cmd", "CommandLine", "file_path", "path", "filePath", "target_file", "TargetFile", "AbsolutePath"]) {
    const val = inputRec[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 512);
    if (key === "command" && Array.isArray(val)) {
      const joined = val.filter((v): v is string => typeof v === "string").join(" ").trim();
      if (joined) return joined.slice(0, 512);
    }
  }
  return undefined;
}

interface PendingAcpPermission {
  readonly rpcId: JsonRpcId;
  readonly options: readonly { readonly id: string; readonly rawOptionId: string; readonly kind: AgentInteractiveOption["kind"] }[];
}

export abstract class AcpLaneBase<
  TPrompt extends AcpBasePromptRequest,
  TSpawned extends SpawnedProcess = SpawnedProcess,
  TOptions extends AcpLaneBaseOptions = AcpLaneBaseOptions,
> implements RuntimeLane {
  protected readonly events = new EventEmitter();
  protected readonly pending = new Map<number, PendingAcpRequest<TPrompt>>();
  private readonly pendingPermissions = new Map<string, PendingAcpPermission>();
  private permissionSeq = 0;
  protected process: SpawnedProcessHandle | null = null;
  protected requestSequence = 0;
  protected started = false;
  protected ready = false;
  protected sessionId: string | null = null;
  protected currentPromptRequestId: number | null = null;
  private interruptedActiveTurn = false;
  protected terminalOwner: string | null = null;
  protected requestedStopReason?: string;
  protected spawnPromise?: Promise<TSpawned>;
  protected stopPromise?: Promise<void>;
  protected suppressExit = false;
  protected processTerminal = false;
  protected processActivated = false;
  protected processStartError: Error | null = null;

  protected constructor(
    protected readonly config: AcpLaneConfig,
    protected readonly factory: AcpProcessFactory<TSpawned>,
    protected readonly ctx: AdapterLaunchContext,
    protected readonly options: TOptions,
  ) {}

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void {
    this.events.on(event, listener);
  }

  async start(input: LaneStartInput): Promise<LaneAdmission> {
    if (this.started) {
      return { ok: false, reason: "runtime_error", error: `${this.config.label} session already started` };
    }
    this.started = true;
    this.onStartBegin?.(input);
    const launchCtx: AdapterLaunchContext = {
      ...this.ctx,
      prompt: input.text,
      config: { ...this.ctx.config, sessionId: input.sessionId ?? this.ctx.config.sessionId },
    };
    try {
      this.spawnPromise = this.factory.spawn(launchCtx).then((spawned) => {
        this.onSpawned?.(spawned, launchCtx);
        this.process = spawned.process;
        this.attachProcess(spawned.process);
        return spawned;
      });
      await this.spawnPromise;
      if (this.requestedStopReason) {
        await this.stop({ reason: this.requestedStopReason, forceAfterMs: 0 });
        throw new Error(`${this.config.label} start was cancelled`);
      }
      await this.handshake(launchCtx);
      if (this.requestedStopReason) {
        await this.stop({ reason: this.requestedStopReason, forceAfterMs: 0 });
        throw new Error(`${this.config.label} start was cancelled`);
      }
      if (this.processStartError) throw this.processStartError;
      if (this.processTerminal || this.isClosed()) {
        throw new Error(`${this.config.label} process exited during startup`);
      }
      const sessionId = this.sessionId;
      if (!sessionId) throw new Error(`${this.config.label} handshake completed without a session id`);
      this.beforeReady?.(sessionId);
      this.processActivated = true;
      this.ready = true;
      this.emitRuntimeEvent({
        kind: "session_init",
        sessionId,
        acquisition: { status: input.sessionId ? "resumed" : "created", evidence: "native_api" },
      });
      return await this.admitInitialPrompt(input, sessionId);
    } catch (error) {
      // LogicalAgentSession owns failed-start settlement. Do not let the child
      // exit caused by this cleanup race that admission into a false crash.
      this.suppressExit = true;
      const forceAfterMs = error instanceof AcpTransientStartError ? TRANSIENT_START_CLOSE_BUDGET_MS : 0;
      await this.stop({ reason: "failed_start", forceAfterMs }).catch(() => {});
      if (error instanceof AcpTransientStartError) {
        return { ok: false, reason: "transient_start_failure", error: error.message };
      }
      if (error instanceof AcpResetRequiredError) {
        return { ok: false, reason: "reset_required", error: error.message };
      }
      if (error instanceof AcpIncompatibleError) {
        return { ok: false, reason: "incompatible_configuration", error: error.message };
      }
      if (error instanceof AcpAuthenticationError) {
        return { ok: false, reason: "authentication", error: error.message };
      }
      const mapped = this.mapStartError?.(error);
      if (mapped) return mapped;
      throw error;
    }
  }

  abstract send(input: LaneSendInput): Promise<LaneAdmission>;

  async interrupt(input: LaneInterruptInput): Promise<boolean> {
    void input;
    if (!this.ready || !this.sessionId || this.currentPromptRequestId === null || this.isClosed()) return false;
    if (this.hasPendingPrompt()) this.interruptedActiveTurn = true;
    this.cancelPendingPermissions(true);
    this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    return true;
  }

  async respondToInput(input: AgentInteractiveInputResponse): Promise<boolean> {
    const pending = this.pendingPermissions.get(input.requestId);
    if (!pending || !this.ready || this.isClosed()) return false;
    this.pendingPermissions.delete(input.requestId);
    const matched = input.optionId
      ? pending.options.find((opt) => opt.id === input.optionId)
      : input.approved === true
        ? (pending.options.find((opt) => opt.kind === "allow_once")
          ?? pending.options.find((opt) => opt.kind === "allow_always"))
        : input.approved === false
          ? (pending.options.find((opt) => opt.kind === "reject_once")
            ?? pending.options.find((opt) => opt.kind === "reject_always"))
          : undefined;
    const outcome = matched
      ? { outcome: "selected", optionId: matched.rawOptionId }
      : { outcome: "cancelled" };
    try {
      this.write({ jsonrpc: "2.0", id: pending.rpcId, result: { outcome } });
    } catch {
      return false;
    }
    this.emitRuntimeEvent({ kind: "input_resolved", requestId: input.requestId });
    return true;
  }

  stop(input: LaneStopInput = {}): Promise<void> {
    this.requestedStopReason ??= input.reason ?? "requested_stop";
    this.cancelPendingPermissions(true);
    this.ready = false;
    this.currentPromptRequestId = null;
    this.interruptedActiveTurn = false;
    this.terminalOwner = null;
    this.onStopReset();
    this.stopPromise ??= this.stopPhysicalOnce(input);
    return this.stopPromise;
  }

  private hasPendingPrompt(): boolean {
    for (const item of this.pending.values()) {
      if (item.kind === "prompt") return true;
    }
    return false;
  }

  private cancelPendingPermissions(writeCancelled: boolean): void {
    if (this.pendingPermissions.size === 0) return;
    const entries = [...this.pendingPermissions.entries()];
    this.pendingPermissions.clear();
    for (const [requestId, pending] of entries) {
      if (writeCancelled && !this.isClosed()) {
        try {
          this.write({ jsonrpc: "2.0", id: pending.rpcId, result: { outcome: { outcome: "cancelled" } } });
        } catch {
          // Best-effort cancel while stopping or interrupting.
        }
      }
      this.emitRuntimeEvent({ kind: "input_resolved", requestId });
    }
  }

  protected onStartBegin?(input: LaneStartInput): void;
  protected onSpawned?(spawned: TSpawned, ctx: AdapterLaunchContext): void;
  protected beforeReady?(sessionId: string): void;
  protected mapStartError?(error: unknown): LaneAdmission | null;
  protected onBackgroundPermissionAllowed?(): void;
  protected abstract handshake(ctx: AdapterLaunchContext): Promise<void>;
  protected abstract admitInitialPrompt(input: LaneStartInput, sessionId: string): Promise<LaneAdmission> | LaneAdmission;
  protected abstract onStopReset(): void;
  protected abstract onProcessTerminalCleanup(error: Error): void;
  protected abstract completePrompt(prompt: TPrompt, value: unknown): void;
  protected abstract failPrompt(prompt: TPrompt, error: unknown, code?: string): void;
  protected abstract handleNotification(method: string, params: unknown): void;

  protected async stopPhysicalOnce(input: LaneStopInput): Promise<void> {
    await this.spawnPromise?.catch(() => undefined);
    const proc = this.process;
    if (!proc) return;
    await this.killSpawnedProcess(proc, input.forceAfterMs ?? SESSION_STOP_GRACE_MS, input.signal);
  }

  protected async killSpawnedProcess(
    proc: SpawnedProcessHandle,
    graceMs: number,
    signal?: LaneStopInput["signal"],
  ): Promise<void> {
    if (proc.pid) {
      await killProcessTree(proc.pid, { graceMs });
    } else if (!this.isClosed()) {
      proc.kill(signal ?? "SIGTERM");
    }
  }

  protected async initializeAcp(clientInfo: JsonRecord): Promise<JsonRecord> {
    const initialize = asRecord(await this.call("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo,
    }));
    if (initialize?.protocolVersion !== ACP_PROTOCOL_VERSION) {
      throw new AcpIncompatibleError(`Installed ${this.config.label} does not support protocol version 1`);
    }
    const capabilities = asRecord(initialize.agentCapabilities);
    if (capabilities?.loadSession !== true) {
      throw new AcpIncompatibleError(`Installed ${this.config.label} does not support persistent session loading`);
    }
    return initialize;
  }

  protected async openOrResumeSession(
    ctx: AdapterLaunchContext,
    options: {
      readonly resumeMethod: "session/load" | "session/resume";
      readonly newParams?: JsonRecord;
      readonly missingSessionMessage: string;
      readonly invalidResumeSessionIdMessage?: string;
      readonly beforeResume?: (sessionId: string) => Promise<void>;
      readonly isMissingSessionError?: (error: unknown, sessionId: string) => boolean;
    },
  ): Promise<JsonRecord> {
    const requestedSessionId = ctx.config.sessionId;
    let session: JsonRecord | null;
    if (requestedSessionId) {
      await options.beforeResume?.(requestedSessionId);
      try {
        session = asRecord(await this.call(options.resumeMethod, {
          sessionId: requestedSessionId,
          cwd: ctx.workingDirectory,
          mcpServers: [],
        }));
      } catch (error) {
        if (isAcpMissingSessionError(error) || options.isMissingSessionError?.(error, requestedSessionId)) {
          throw new AcpResetRequiredError(options.missingSessionMessage);
        }
        throw error;
      }
    } else {
      session = asRecord(await this.call("session/new", {
        cwd: ctx.workingDirectory,
        mcpServers: [],
        ...options.newParams,
      }));
    }
    if (!session) throw new Error(`${this.config.label} did not return a valid session response`);
    const returnedSessionId = session.sessionId;
    if (requestedSessionId) {
      if (
        returnedSessionId !== undefined
        && (typeof returnedSessionId !== "string" || !returnedSessionId.trim())
      ) {
        throw new Error(
          options.invalidResumeSessionIdMessage ?? `${this.config.label} did not return a valid session id`,
        );
      }
      if (typeof returnedSessionId === "string" && returnedSessionId !== requestedSessionId) {
        throw new AcpResetRequiredError(
          `${this.config.label} loaded a different session; reset this agent before continuing`,
        );
      }
      this.sessionId = requestedSessionId;
    } else {
      if (typeof returnedSessionId !== "string" || !returnedSessionId.trim()) {
        throw new Error(`${this.config.label} did not return a valid session id`);
      }
      this.sessionId = returnedSessionId;
    }
    return session;
  }

  protected call(method: string, params: JsonRecord, timeoutMs?: number): Promise<unknown> {
    return this.request(
      method,
      params,
      timeoutMs ?? this.options.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS,
    ).promise;
  }

  protected request(method: string, params: JsonRecord, timeoutMs?: number): PendingRpcRequest {
    const id = ++this.requestSequence;
    let resolve!: (result: unknown) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<unknown>((accept, decline) => {
      resolve = accept;
      reject = decline;
    });
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      const pending = this.pending.get(id);
      if (!pending || pending.kind !== "call") return;
      this.pending.delete(id);
      pending.reject(new Error(`${this.config.label} ${method} timed out`));
    }, timeoutMs);
    timer?.unref?.();
    this.pending.set(id, { kind: "call", method, resolve, reject, ...(timer ? { timer } : {}) });
    try {
      this.write({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      const pending = this.pending.get(id);
      this.pending.delete(id);
      if (pending?.kind === "call" && pending.timer) clearTimeout(pending.timer);
      throw error instanceof Error ? error : new Error(String(error));
    }
    return { id, promise };
  }

  protected write(message: JsonRecord): void {
    const stdin = this.process?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) {
      throw new Error(`${this.config.label} stdin is not writable`);
    }
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  protected emitRuntimeEvent(event: AdapterEvent): void {
    this.events.emit("runtime_event", event);
  }

  protected safeLabel(value: unknown): string {
    const pattern = this.config.safeLabelPattern ?? DEFAULT_SAFE_LABEL_PATTERN;
    return typeof value === "string" && pattern.test(value) ? value : "unknown";
  }

  protected diagnostic(severity: "error" | "warning", message: string): void {
    this.emitRuntimeEvent({
      kind: "runtime_diagnostic",
      severity,
      source: this.config.source,
      message,
    });
  }

  protected protocolFailure(message: string): void {
    const error = new Error(message);
    this.rejectAllPending(error);
    this.events.emit("error", error);
    void this.stop({ reason: "protocol_error", forceAfterMs: 0 }).catch(() => {});
  }

  protected rejectAllPending(error: Error): void {
    for (const [id, pending] of [...this.pending]) {
      this.pending.delete(id);
      if (pending.kind === "call") {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(error);
      }
    }
  }

  protected isClosed(): boolean {
    return this.process ? this.process.exitCode !== null || this.process.signalCode !== null : false;
  }

  private rpcErrorMessage(error: unknown): string {
    const payload = asRecord(error);
    const message = typeof payload?.message === "string" && payload.message.trim()
      ? payload.message
      : `${this.config.label} request failed`;
    if (!this.config.includeRpcErrorDataDetail) return message;
    const data = asRecord(payload?.data);
    const detail = typeof data?.message === "string" && data.message.trim() ? data.message : undefined;
    return detail ? `${message}: ${detail}` : message;
  }

  private attachProcess(proc: SpawnedProcessHandle): void {
    const stdout = new Utf8LineFramer();
    const stderr = new Utf8TextDecoder();
    proc.stdout?.on("data", (chunk) => {
      const lines = stdout.write(chunk);
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.options.onRawStdoutLine?.(line);
        } catch {
          // Observability must not affect protocol handling.
        }
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          this.protocolFailure(`${this.config.label} emitted malformed JSON`);
          continue;
        }
        try {
          this.handleMessage(message);
        } catch {
          this.protocolFailure(`${this.config.label} could not answer a client-side protocol request`);
        }
      }
    });
    proc.stderr?.on("data", (chunk) => {
      const text = stderr.write(chunk).trim();
      if (text) this.events.emit("stderr", text);
    });
    proc.stderr?.on("end", () => {
      const text = stderr.end().trim();
      if (text) this.events.emit("stderr", text);
    });
    proc.stdin?.on?.("error", (error) => {
      if (this.process !== proc || this.processTerminal) return;
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.rejectAllPending(normalized);
      if (!this.processActivated) {
        this.processStartError ??= normalized;
        return;
      }
      if (this.requestedStopReason) return;
      if (this.events.listenerCount("error") > 0) this.events.emit("error", normalized);
    });
    proc.on("error", (error) => {
      if (this.process !== proc || this.processTerminal) return;
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.rejectAllPending(normalized);
      if (!this.processActivated || this.requestedStopReason) {
        if (!this.processActivated) this.processStartError ??= normalized;
        this.events.emit("error", normalized);
        return;
      }
      this.processTerminal = true;
      this.ready = false;
      this.currentPromptRequestId = null;
      this.interruptedActiveTurn = false;
      this.terminalOwner = null;
      this.cancelPendingPermissions(false);
      this.onProcessTerminalCleanup(normalized);
      this.stopPromise ??= this.stopPhysicalOnce({ reason: "runtime_error", forceAfterMs: 0 });
      void this.stopPromise.catch(() => {});
      this.events.emit("error", normalized);
      if (this.suppressExit) return;
      this.events.emit("exit", {
        code: null,
        signal: null,
        reason: "runtime_exit",
      });
    });
    proc.on("exit", (code, signal) => {
      if (this.processTerminal || this.process !== proc) return;
      this.processTerminal = true;
      this.ready = false;
      this.currentPromptRequestId = null;
      this.interruptedActiveTurn = false;
      this.terminalOwner = null;
      const exitError = new Error(`${this.config.label} process exited`);
      this.cancelPendingPermissions(false);
      this.onProcessTerminalCleanup(exitError);
      this.rejectAllPending(exitError);
      if (this.suppressExit || !this.processActivated) return;
      this.events.emit("exit", {
        code,
        signal,
        reason: this.requestedStopReason ? "requested" : "runtime_exit",
      });
    });
  }

  private handleMessage(value: unknown): void {
    const message = asRecord(value);
    if (!message || message.jsonrpc !== "2.0") {
      this.protocolFailure(`${this.config.label} emitted an invalid JSON-RPC message`);
      return;
    }
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        this.handleRequest(message.id as JsonRpcId, message.method, message.params);
      } else {
        this.handleNotification(message.method, message.params);
      }
      return;
    }
    if (typeof message.id === "number" || typeof message.id === "string") {
      this.handleResponse(message.id, message);
      return;
    }
    this.protocolFailure(`${this.config.label} emitted an unrecognized JSON-RPC message`);
  }

  private handleResponse(id: JsonRpcId, message: JsonRecord): void {
    const pending = typeof id === "number" ? this.pending.get(id) : undefined;
    if (typeof id !== "number" || !pending) {
      this.diagnostic("warning", `${this.config.label} emitted a duplicate or unknown response id`);
      return;
    }
    if (pending.kind === "prompt") {
      this.pending.delete(id);
      if (message.error !== undefined) {
        const payload = asRecord(message.error);
        const rpcCode = typeof payload?.code === "number" && Number.isSafeInteger(payload.code)
          ? payload.code
          : undefined;
        this.failPrompt(
          pending.prompt,
          new AcpRpcError(pending.method, rpcCode, this.rpcErrorMessage(message.error)),
          rpcCode === undefined ? `${this.config.errorPrefix}.rpc_error` : `${this.config.errorPrefix}.rpc.${rpcCode}`,
        );
      } else if (!("result" in message)) {
        this.failPrompt(
          pending.prompt,
          new Error(`${this.config.label} response omitted result`),
          `${this.config.errorPrefix}.invalid_response`,
        );
      } else {
        this.completePrompt(pending.prompt, message.result);
      }
      const hasPendingPrompt = this.hasPendingPrompt();
      if (!hasPendingPrompt || this.currentPromptRequestId === null) {
        this.interruptedActiveTurn = false;
        this.cancelPendingPermissions(true);
      }
      return;
    }
    if (message.error !== undefined) {
      const payload = asRecord(message.error);
      const rpcCode = typeof payload?.code === "number" && Number.isSafeInteger(payload.code)
        ? payload.code
        : undefined;
      this.settleRequest(
        id,
        false,
        new AcpRpcError(pending.method, rpcCode, this.rpcErrorMessage(message.error)),
      );
      return;
    }
    if (!("result" in message)) {
      this.settleRequest(id, false, new Error(`${this.config.label} response omitted result`));
      return;
    }
    this.settleRequest(id, true, message.result);
  }

  private settleRequest(id: number, ok: boolean, value: unknown): void {
    const pending = this.pending.get(id);
    if (!pending || pending.kind !== "call") return;
    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (ok) pending.resolve(value);
    else pending.reject(value instanceof Error ? value : new Error(String(value)));
  }

  protected emitCommonPromptChunkOrPlan(update: JsonRecord): boolean {
    const updateType = update.sessionUpdate;
    if (updateType === "agent_message_chunk" || updateType === "agent_thought_chunk") {
      const content = asRecord(update.content);
      if (content?.type === "text" && typeof content.text === "string") {
        this.emitRuntimeEvent({
          kind: updateType === "agent_message_chunk" ? "assistant_message_delta" : "assistant_reasoning_delta",
          text: content.text,
        });
      }
      return true;
    }
    if (updateType === "user_message_chunk") return true;
    if (updateType === "plan") {
      this.emitRuntimeEvent({
        kind: "internal_progress",
        source: this.config.source,
        itemType: "plan",
      });
      return true;
    }
    return false;
  }

  protected parsePromptStopReason(prompt: TPrompt, value: unknown): { result: JsonRecord; stopReason: string } | null {
    const result = asRecord(value);
    if (!result || typeof result.stopReason !== "string" || !ACP_PROMPT_STOP_REASONS.has(result.stopReason)) {
      this.failPrompt(
        prompt,
        new Error(`${this.config.label} prompt response did not contain a supported stopReason`),
        `${this.config.errorPrefix}.invalid_stop_reason`,
      );
      return null;
    }
    return { result, stopReason: result.stopReason };
  }

  protected emitPromptTurnEnd(terminalOwner: string, stopReason: string): void {
    this.emitRuntimeEvent({
      kind: "turn_end",
      sessionId: this.sessionId ?? undefined,
      turnOwner: terminalOwner,
      outcome: stopReason === "cancelled" ? "interrupted" : stopReason === "end_turn" ? "success" : "failed",
      stopReason,
    });
  }

  protected emitPromptFailure(prompt: TPrompt, error: unknown, code: string, cleanup: () => void): boolean {
    if (this.currentPromptRequestId !== prompt.requestId) return false;
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    cleanup();
    this.emitRuntimeEvent({
      kind: "error",
      code,
      message: error instanceof Error ? error.message : String(error),
    });
    this.emitRuntimeEvent({
      kind: "turn_end",
      sessionId: this.sessionId ?? undefined,
      turnOwner: terminalOwner,
      outcome: "failed",
    });
    return true;
  }

  private handleRequest(id: JsonRpcId, method: string, params: unknown): void {
    if (method !== "session/request_permission") {
      this.write({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unsupported ${this.config.label} client request` },
      });
      this.diagnostic("warning", `Unsupported ${this.config.label} client request: ${this.safeLabel(method)}`);
      return;
    }
    const payload = asRecord(params);
    const sameSession = payload?.sessionId === this.sessionId;
    const options = Array.isArray(payload?.options)
      ? payload.options.map(asRecord).filter(Boolean) as JsonRecord[]
      : [];
    if (this.ctx.interactivePermissions === true) {
      const validOptions = options
        .filter((option) => typeof option.optionId === "string" && option.optionId.trim().length > 0)
        .slice(0, 8);
      const allowed = this.ready
        && !this.requestedStopReason
        && !this.processTerminal
        && this.currentPromptRequestId !== null
        && this.hasPendingPrompt()
        && !this.interruptedActiveTurn
        && sameSession
        && validOptions.length > 0;
      if (!allowed) {
        this.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
        this.diagnostic("error", `${this.config.label} permission request was not allowed for the active prompt`);
        return;
      }
      const trimmedRpcId = String(id).trim();
      const baseId = `acp:${trimmedRpcId || ++this.permissionSeq}`.slice(0, 112).trim();
      const requestId = (this.pendingPermissions.has(baseId)
        ? `${baseId}:${++this.permissionSeq}`
        : baseId).slice(0, 128).trim();
      const toolCall = asRecord(payload?.toolCall);
      const toolName = typeof toolCall?.title === "string" && toolCall.title.trim()
        ? toolCall.title.trim().slice(0, 128)
        : typeof toolCall?.kind === "string" && toolCall.kind.trim()
          ? toolCall.kind.trim().slice(0, 128)
          : undefined;
      const title = typeof payload?.title === "string" && payload.title.trim()
        ? payload.title.trim().slice(0, 200)
        : toolName
          ? `Approve ${toolName}`.slice(0, 200)
          : "Permission required";
      const description = typeof payload?.description === "string" && payload.description.trim()
        ? payload.description.trim().slice(0, 1_000)
        : undefined;
      const target = extractAcpPermissionTarget(toolCall);
      const seenOptionIds = new Set<string>();
      const normalizedOptions: AgentInteractiveOption[] = validOptions.map((option) => {
        const baseOptId = (option.optionId as string).trim().slice(0, 64);
        let optId = baseOptId;
        let suffix = 2;
        while (seenOptionIds.has(optId)) {
          const tag = `_${suffix++}`;
          optId = `${baseOptId.slice(0, 64 - tag.length)}${tag}`;
        }
        seenOptionIds.add(optId);
        const label = typeof option.name === "string" && option.name.trim()
          ? option.name.trim().slice(0, 120)
          : optId;
        const optDesc = typeof option.description === "string" && option.description.trim()
          ? option.description.trim().slice(0, 240)
          : undefined;
        return {
          id: optId,
          label,
          ...(optDesc ? { description: optDesc } : {}),
          kind: normalizeAcpOptionKind(option.kind),
        };
      });
      this.pendingPermissions.set(requestId, {
        rpcId: id,
        options: normalizedOptions.map((opt, idx) => ({
          id: opt.id,
          rawOptionId: validOptions[idx]!.optionId as string,
          kind: opt.kind,
        })),
      });
      const request: AgentInteractiveInputRequest = {
        requestId,
        kind: "approval",
        title,
        ...(description ? { description } : {}),
        ...(toolName ? { toolName } : {}),
        ...(target ? { target } : {}),
        options: normalizedOptions,
      };
      this.emitRuntimeEvent({ kind: "input_requested", request });
      return;
    }
    const allowOnce = options.find((option) => (
      option.kind === "allow_once"
      && typeof option.optionId === "string"
      && option.optionId.trim().length > 0
    ));
    const allowed = this.config.permissionMode === "active_session"
      ? this.ready && !this.requestedStopReason && !this.processTerminal && sameSession && Boolean(allowOnce)
      : this.ready && this.currentPromptRequestId !== null && sameSession && Boolean(allowOnce);
    if (!allowed || !allowOnce) {
      this.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      const scope = this.config.permissionMode === "active_session" ? "active session" : "active prompt";
      this.diagnostic("error", `${this.config.label} permission request was not allowed for the ${scope}`);
      return;
    }
    if (this.config.permissionMode === "active_session" && this.currentPromptRequestId === null) {
      this.onBackgroundPermissionAllowed?.();
    }
    this.write({
      jsonrpc: "2.0",
      id,
      result: { outcome: { outcome: "selected", optionId: allowOnce.optionId } },
    });
  }
}
