import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { JsonRecord } from "../../internal/acp-lane-base.js";
import type {
  AdapterEvent, AdapterLaunchContext, LaneAdmission, LaneInterruptInput, LaneSendInput,
  LaneStartInput, LaneStopInput, RuntimeLane, RuntimeLaneEventMap, SpawnedProcessHandle,
} from "../../internal/adapter.js";
import { combineAbortSignals } from "../../internal/cli-transport.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { supervisedProcessTimeoutMs } from "../../internal/kill-tree.js";
import { createDurableEventState, fetchHistoryPages, processDurableEvent, type DurableEventHost } from "./service-durable-events.js";
import {
  checkIdentityMatches, createServiceProcessState, isProcessClosed, startServiceProcess,
  stopPhysicalProcessOnce, type ServiceProcessHost,
} from "./service-process.js";
import {
  ACTIVE_POLL_MS, DEFAULT_REQUIRED_API_PATHS, OpenCodeHttpError, OpenCodeIncompatibleError,
  OpenCodeResetRequiredError, OpenCodeStoppedError, parseModelRef, RECONNECT_DELAY_MS,
  REQUEST_TIMEOUT_MS, START_TIMEOUT_MS, type ActiveRoot, type OpenCodeServiceLaneOptions,
  type OpenCodeServiceProcessFactory, type ServiceIdentity,
} from "./service-protocol.js";
import {
  abortServiceStreams, createServiceStreamState, handleLivePermissionEvent, recoverSessionPermissions,
  replySessionPermission, runDurableStreamLoop, runLiveStreamLoop, waitForAllStreamsReady,
  waitForLiveStreamReady, type StreamLoopHost,
} from "./service-streams.js";
import {
  consumeSseStream, fetchJsonWithTimeout as transportFetchJsonWithTimeout,
  fetchWithTimeout as transportFetchWithTimeout, openServiceSession, openSseStream,
  waitForServiceCompatibility, type CompatibilityProbeHost, type ServiceTransportConfig,
  type SessionOpenHost,
} from "./service-transport.js";
import {
  createActiveRoot, createTurnCoordinatorState, enqueuePromptAdmission, evaluateActiveBarrier,
  interruptActiveRoot, scheduleTurnEvaluation, type TurnCoordinatorHost,
} from "./service-turn-coordinator.js";

export { OpenCodeHttpError, OpenCodeProtocolError, record, type OpenCodeServiceProcessFactory } from "./service-protocol.js";

type ServiceLaneBridge = ServiceTransportConfig & CompatibilityProbeHost & SessionOpenHost
  & ServiceProcessHost & DurableEventHost & StreamLoopHost & TurnCoordinatorHost;

export class OpenCodeServiceLane implements RuntimeLane {
  protected readonly events = new EventEmitter();
  private readonly spawnAbort = new AbortController();
  private readonly fetchFn: typeof fetch;
  private readonly password: string;
  private readonly requestControllers = new Set<AbortController>();
  private readonly processState = createServiceProcessState();
  private readonly durableState = createDurableEventState();
  private readonly streamState = createServiceStreamState();
  private readonly turnState = createTurnCoordinatorState();
  private readonly bridge: ServiceLaneBridge;
  private process: SpawnedProcessHandle | null = null;
  protected identity: ServiceIdentity | null = null;
  private baseUrl = "";
  protected sessionId: string | null = null;
  private started = false;
  protected ready = false;
  protected stopping = false;
  private requestedStopReason?: string;
  private suppressExit = false;
  private stopPromise?: Promise<void>;
  protected liveTask?: Promise<void>;
  private durableGap = true;
  private lastDurableSeq = 0;
  private activeRoot: ActiveRoot | null = null;
  private historyTail: Promise<void> = Promise.resolve();
  private evaluationTimer?: ReturnType<typeof setTimeout>;
  private evaluating = false;

  constructor(
    private readonly factory: OpenCodeServiceProcessFactory,
    private readonly ctx: AdapterLaunchContext,
    protected readonly options: OpenCodeServiceLaneOptions = {},
  ) {
    this.fetchFn = options.fetch ?? fetch;
    this.password = options.password ?? randomBytes(32).toString("base64url");
    this.bridge = this.createBridge();
  }

  get currentSessionId(): string | null { return this.sessionId; }

  on<K extends keyof RuntimeLaneEventMap>(event: K, listener: (value: RuntimeLaneEventMap[K]) => void): void {
    this.events.on(event, listener);
  }

  async start(input: LaneStartInput): Promise<LaneAdmission> {
    if (this.started) return { ok: false, reason: "already_started", error: "OpenCode service lane already started" };
    this.started = true;
    try {
      await startServiceProcess(this.bridge);
      const startupIdentity = this.identity;
      if (!startupIdentity) throw new Error("OpenCode service started without an identity");
      this.assertStartupIdentity(startupIdentity);
      this.sessionId = await openServiceSession(this.bridge, input.sessionId ?? this.ctx.config.sessionId);
      this.assertStartupIdentity(startupIdentity);
      await this.primeHistory();
      this.assertStartupIdentity(startupIdentity);
      this.startStreams();
      await this.waitForLiveStream();
      this.assertStartupIdentity(startupIdentity);
      if (!this.sessionId) throw new Error("OpenCode v2 session was not initialized");
      this.ready = true;
      this.events.emit("runtime_event", {
        kind: "session_init",
        sessionId: this.sessionId,
        acquisition: { status: input.sessionId ?? this.ctx.config.sessionId ? "resumed" : "created", evidence: "native_api" },
      } satisfies AdapterEvent);
      const admission = await this.beginRoot(input);
      this.assertStartupIdentity(startupIdentity);
      this.processState.serviceActivated = true;
      return admission;
    } catch (error) {
      this.suppressExit = true;
      await this.stop({ reason: "failed_start", forceAfterMs: 0 }).catch(() => {});
      if (error instanceof OpenCodeResetRequiredError) {
        return { ok: false, reason: "reset_required", error: error.message };
      }
      if (error instanceof OpenCodeIncompatibleError) {
        return { ok: false, reason: "incompatible_configuration", error: error.message };
      }
      throw error;
    }
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    if (!this.ready || this.stopping || !this.sessionId || !this.identityMatches()) {
      return { ok: false, reason: "closed" };
    }
    if (input.mode === "idle") {
      if (this.activeRoot) return { ok: false, reason: "runtime_busy", error: "OpenCode root turn is still active" };
      return this.beginRoot(input);
    }
    if (!this.activeRoot) return { ok: false, reason: "not_ready", error: "OpenCode has no active root turn" };
    return this.queueAdmission(input.text, "steer", this.newMessageId());
  }

  async interrupt(input: LaneInterruptInput): Promise<boolean> { return interruptActiveRoot(this.bridge, input); }

  stop(input: LaneStopInput = {}): Promise<void> {
    this.requestedStopReason ??= input.reason ?? "requested_stop";
    this.spawnAbort.abort();
    this.ready = false;
    this.stopping = true;
    this.activeRoot = null;
    if (this.evaluationTimer) clearTimeout(this.evaluationTimer);
    for (const controller of this.requestControllers) controller.abort();
    abortServiceStreams(this.streamState, new Error("OpenCode service lane stopped"));
    this.stopPromise ??= stopPhysicalProcessOnce(this.bridge, input);
    return this.stopPromise;
  }

  protected get healthPath(): string { return "/global/health"; }
  protected get openApiPath(): string { return "/doc"; }
  protected acceptsHealth(health: JsonRecord | null): boolean { return health?.healthy === true; }
  protected get requiredApiPaths(): readonly string[] { return DEFAULT_REQUIRED_API_PATHS; }
  protected get selectedModel(): JsonRecord | undefined {
    return parseModelRef(resolveLaunchFieldsOrDefault(this.ctx.config.runtimeConfig).model);
  }
  protected get permissionEventType(): string { return "permission.v2.asked"; }
  protected get permissionReply(): JsonRecord { return { reply: "once" }; }

  protected async primeHistory(): Promise<void> {
    await this.catchUpHistory(false);
  }

  protected startStreams(): void {
    const identity = this.identity;
    if (!identity || !this.sessionId) throw new Error("OpenCode service streams started before session initialization");
    this.streamState.durableTask = runDurableStreamLoop(this.bridge, identity)
      .catch((error) => this.streamFailure("durable", error));
    this.liveTask = this.runLiveStream(identity).catch((error) => this.streamFailure("live", error));
  }

  protected runLiveStream(identity: ServiceIdentity): Promise<void> {
    return runLiveStreamLoop(this.bridge, identity);
  }

  private streamFailure(kind: "durable" | "live", error: unknown): void {
    if (this.stopping) return;
    this.protocolFailure(`OpenCode ${kind} stream stopped unexpectedly`, error);
  }

  protected openStream(path: string, lifecycle: AbortController, operation: string): Promise<Response> {
    return openSseStream(this.bridge, path, lifecycle, operation);
  }

  protected consumeSse(response: Response, consume: (value: unknown) => Promise<void>): Promise<void> {
    return consumeSseStream(response, () => this.stopping, consume);
  }

  private catchUpHistory(project: boolean): Promise<void> {
    const run = this.historyTail.then(() => fetchHistoryPages(this.bridge, project));
    this.historyTail = run.catch(() => {});
    return run;
  }

  private handleDurableEvent(value: unknown, project: boolean): Promise<number> {
    return processDurableEvent(this.bridge, value, project);
  }

  protected handleLiveEvent(value: unknown): Promise<void> {
    return handleLivePermissionEvent(this.bridge, value);
  }

  protected recoverPendingPermissions(): Promise<void> {
    return recoverSessionPermissions(this.bridge);
  }

  protected replyPermission(requestId: string): Promise<void> {
    return replySessionPermission(this.bridge, requestId);
  }

  protected async beginRoot(input: LaneStartInput): Promise<LaneAdmission> {
    const receipt = input.terminalOwner?.startsWith("msg_") ? input.terminalOwner : this.newMessageId();
    this.activeRoot = createActiveRoot(receipt, this.lastDurableSeq);
    try {
      return await this.queueAdmission(input.text, "queue", receipt);
    } catch (error) {
      this.activeRoot = null;
      throw error;
    }
  }

  private queueAdmission(text: string, delivery: "queue" | "steer", messageId: string): Promise<LaneAdmission> {
    return enqueuePromptAdmission(this.bridge, text, delivery, messageId);
  }

  private scheduleEvaluation(delayMs = 0): void {
    scheduleTurnEvaluation(this.bridge, delayMs);
  }

  private evaluateTerminal(): Promise<void> {
    return evaluateActiveBarrier(this.bridge);
  }

  private barrierStillCurrent(root: ActiveRoot, identity: ServiceIdentity, generation: number): boolean {
    return this.activeRoot === root
      && root.generation === generation
      && root.pendingAdmissions === 0
      && !root.interruptPending
      && this.isIdentity(identity)
      && this.identityMatches();
  }

  protected async requestNoContent(
    path: string,
    method: "POST",
    body: JsonRecord | undefined,
    operation: string,
  ): Promise<void> {
    const response = await this.fetchWithTimeout(path, {
      method,
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    }, operation);
    if (!response.ok) throw new OpenCodeHttpError(response.status, operation);
  }

  private fetchWithTimeout(path: string, init: RequestInit, operation: string, timeoutMs?: number): Promise<Response> {
    return transportFetchWithTimeout(this.bridge, path, init, operation, timeoutMs);
  }

  protected fetchJsonWithTimeout(
    path: string,
    init: RequestInit,
    operation: string,
    timeoutMs?: number,
  ): Promise<{ response: Response; body: unknown }> {
    return transportFetchJsonWithTimeout(this.bridge, path, init, operation, timeoutMs);
  }

  protected newMessageId(): string { return `msg_${randomBytes(16).toString("hex")}`; }

  protected diagnostic(severity: "warning" | "error", message: string): void {
    this.events.emit("runtime_event", {
      kind: "runtime_diagnostic",
      severity,
      source: "opencode.v2",
      message,
    } satisfies AdapterEvent);
  }

  protected protocolFailure(message: string, _cause?: unknown): void {
    if (this.stopping) return;
    void this.stop({ reason: "protocol_error", forceAfterMs: 0 }).catch(() => {});
    this.events.emit("error", new Error(message));
  }

  protected identityMatches(): boolean { return checkIdentityMatches(this.bridge); }
  protected isIdentity(identity: ServiceIdentity): boolean { return this.identity === identity && this.identityMatches(); }

  private streamReadyTimeoutMs(): number {
    if (this.options.streamReadyTimeoutMs !== undefined) return this.options.streamReadyTimeoutMs;
    const reqMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    const reconnectMs = this.options.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    return reqMs * 2 + reconnectMs * 2;
  }

  protected waitForLiveStream(): Promise<void> {
    return waitForLiveStreamReady(this.streamState, () => this.stopping, this.streamReadyTimeoutMs());
  }

  private waitForStreams(): Promise<void> {
    return waitForAllStreamsReady(
      this.streamState,
      () => this.stopping,
      () => this.durableGap,
      this.streamReadyTimeoutMs(),
    );
  }

  private abortRuntime(error: Error): void {
    this.ready = false;
    for (const controller of this.requestControllers) controller.abort();
    abortServiceStreams(this.streamState, error);
  }

  private assertRunning(): void {
    if (this.stopping) throw new OpenCodeStoppedError("OpenCode service lane stopped during startup");
  }

  private assertStartupIdentity(identity: ServiceIdentity): void {
    this.assertRunning();
    if (!this.isIdentity(identity)) throw new Error("OpenCode service identity changed during startup");
  }

  private createBridge(): ServiceLaneBridge {
    const requestTimeoutMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    return {
      events: this.events,
      fetchFn: this.fetchFn,
      password: this.password,
      requestControllers: this.requestControllers,
      defaultTimeoutMs: requestTimeoutMs,
      startTimeoutMs: this.options.startTimeoutMs ?? supervisedProcessTimeoutMs(START_TIMEOUT_MS),
      requestTimeoutMs,
      reconnectDelayMs: this.options.reconnectDelayMs ?? RECONNECT_DELAY_MS,
      reconnectMaxDelayMs: this.options.reconnectMaxDelayMs,
      reconnectResetAfterMs: this.options.reconnectResetAfterMs,
      now: this.options.now,
      random: this.options.random,
      activePollMs: this.options.activePollMs ?? ACTIVE_POLL_MS,
      workingDirectory: this.ctx.workingDirectory,
      factory: this.factory,
      ctx: {
        ...this.ctx,
        abortSignal: combineAbortSignals(this.ctx.abortSignal, this.spawnAbort.signal),
      },
      options: this.options,
      processState: this.processState,
      durableState: this.durableState,
      streamState: this.streamState,
      turnState: this.turnState,
      getBaseUrl: () => this.baseUrl,
      setBaseUrl: (url) => { this.baseUrl = url; },
      isStopping: () => this.stopping,
      isReady: () => this.ready,
      setReady: (ready) => { this.ready = ready; },
      isExitSuppressed: () => this.suppressExit,
      getRequestedStopReason: () => this.requestedStopReason,
      getProcess: () => this.process,
      setProcess: (proc) => { this.process = proc; },
      getIdentity: () => this.identity,
      setIdentity: (identity) => { this.identity = identity; },
      getSessionId: () => this.sessionId,
      setSessionId: (sessionId) => { this.sessionId = sessionId; },
      getDurableGap: () => this.durableGap,
      setDurableGap: (gap) => { this.durableGap = gap; },
      getLastDurableSeq: () => this.lastDurableSeq,
      setLastDurableSeq: (seq) => { this.lastDurableSeq = seq; },
      getActiveRoot: () => this.activeRoot,
      setActiveRoot: (root) => { this.activeRoot = root; },
      getEvaluating: () => this.evaluating,
      setEvaluating: (evaluating) => { this.evaluating = evaluating; },
      getEvaluationTimer: () => this.evaluationTimer,
      setEvaluationTimer: (timer) => { this.evaluationTimer = timer; },
      clearToolNames: () => { this.durableState.toolNames.clear(); },
      getHealthPath: () => this.healthPath,
      getOpenApiPath: () => this.openApiPath,
      getRequiredApiPaths: () => this.requiredApiPaths,
      getSelectedModel: () => this.selectedModel,
      getPermissionEventType: () => this.permissionEventType,
      getPermissionReply: () => this.permissionReply,
      getProcessStartError: () => this.processState.processStartError,
      getStderrBuffer: () => this.processState.stderrBuffer,
      isProcessClosed,
      acceptsHealth: (health) => this.acceptsHealth(health),
      identityMatches: () => this.identityMatches(),
      isIdentity: (identity) => this.isIdentity(identity),
      assertRunning: () => this.assertRunning(),
      waitForCompatibility: (generation) => waitForServiceCompatibility(this.bridge, generation),
      abortRuntime: (error) => this.abortRuntime(error),
      stop: (input) => this.stop(input),
      openStream: (path, lifecycle, op) => this.openStream(path, lifecycle, op),
      consumeSse: (response, consume) => this.consumeSse(response, consume),
      fetchJsonWithTimeout: (path, init, op, timeoutMs?: number) => this.fetchJsonWithTimeout(path, init, op, timeoutMs),
      requestNoContent: (path, method, body, op) => this.requestNoContent(path, method, body, op),
      catchUpHistory: (project) => this.catchUpHistory(project),
      handleDurableEvent: (value, project) => this.handleDurableEvent(value, project),
      recoverPendingPermissions: () => this.recoverPendingPermissions(),
      handleLiveEvent: (value) => this.handleLiveEvent(value),
      replyPermission: (requestId) => this.replyPermission(requestId),
      waitForLiveStream: () => this.waitForLiveStream(),
      waitForStreams: () => this.waitForStreams(),
      barrierStillCurrent: (root, identity, gen) => this.barrierStillCurrent(root, identity, gen),
      scheduleEvaluation: (delayMs?: number) => this.scheduleEvaluation(delayMs),
      evaluateTerminal: () => this.evaluateTerminal(),
      diagnostic: (severity, message) => this.diagnostic(severity, message),
      protocolFailure: (message, cause) => this.protocolFailure(message, cause),
    };
  }
}
