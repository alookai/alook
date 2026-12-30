import { randomUUID } from "node:crypto";
import type { AgentActivityState, AgentModelReport } from "@alook/shared";
import {
  createInitialManagerState,
  DEFAULT_IDLE_RESET_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
  type AgentMsg,
  type AgentStatus,
  type ManagerEffect,
  type ManagerEvent,
  type ManagerState,
} from "./manager-policy.js";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { usesManagedAccountPool } from "../accounts/account-env.js";
import { createLogger, type Logger } from "../logger.js";
import type { SystemEntryType } from "../timeline/types.js";
import type { TimelineTurnOwner } from "../timeline/recorder.js";
import type { FailedCommandOpts, ManagerRuntimeHost } from "./manager-context.js";
import {
  ACCOUNT_ROLLOVER_GRACE_MS,
  type ActiveSpawnState,
  type ActiveTurnSpan,
  type DaemonAgentSession,
  type ManagedEvent,
  type ManagedSessionLifecycle,
  type ManagerRuntimeOpts,
  type ResolvedManagerRuntimeOpts,
  type RolloverBackendSessionsOptions,
  type RolloverBackendSessionsResult,
  type RuntimeConfigUpdateResult,
  type TraceAbortCause,
  type TraceTerminationCause,
  type UnreadDeliveryContext,
} from "./manager-trace-types.js";
import { isActivelyWorking } from "./policy-state-helpers.js";
import * as trace from "./manager-trace-recorder.js";
import * as configOps from "./manager-runtime-config.js";
import { executeSessionReset, forgetAgentSessionState } from "./manager-session-reset.js";
import * as delivery from "./manager-delivery-pipeline.js";
import { applyManagerEffect, dispatchManagerEvent } from "./manager-effects.js";
import { spawnAgentSession } from "./manager-session-spawner.js";
import { handleAgentEvent } from "./manager-agent-event-handler.js";

export type {
  AgentActivityState,
  DaemonAgentSession,
  DeliveryBatchPreparer,
  ManagerFsmTraceEvent,
  ManagerRuntimeOpts,
  ManagerTraceRecord,
  PreparedUnreadDelivery,
  RuntimeConfigUpdateResult,
  SessionFactory,
  TimelineRecorder,
  UnreadDeliveryContext,
} from "./manager-trace-types.js";
export {
  canonicalToolName,
  extractToolAudit,
  isAlookShellInvocation,
  pickCommandString,
  truncateAuditText,
  truncateTargetToCodeUnits,
} from "./tool-audit-extractor.js";

export class AgentProcessManager {
  private state: ManagerState;
  private readonly sessions = new Map<string, DaemonAgentSession>();
  private readonly runtimeConfigs = new Map<string, RuntimeConfig>();
  private readonly appliedRuntimeConfigs = new Map<string, RuntimeConfig>();
  private readonly pendingRuntimeConfigUpdates = new Map<string, RuntimeConfig>();
  private readonly pendingAccountRollover = new Set<string>();
  private readonly accountRolloverTimers = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; deadlineAt: number }
  >();
  private readonly runtimeConfigApplyRunning = new Set<string>();
  private readonly resumeSessions = new Map<string, string>();
  private readonly launchIds = new Map<string, string>();
  private readonly liveSessions = new Map<string, string>();
  private readonly liveBackendIds = new Map<string, BuiltinBackendId>();
  private readonly activeSpawnState = new Map<string, ActiveSpawnState>();
  private readonly sessionLifecycles = new Map<DaemonAgentSession, ManagedSessionLifecycle>();
  private readonly sessionFactories = new Set<Promise<void>>();
  private readonly pendingSpawns = new Map<string, Set<Promise<void>>>();
  private readonly deliveryPreparationTails = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private readonly publishedAgentActivity = new Map<string, AgentActivityState>();
  private readonly traceProcessNonce = randomUUID();
  private nextSpawnOrdinal = 1;
  private nextDaemonTurnOrdinal = 1;
  private nextDeliveryOrdinal = 1;
  private readonly nonCleanEndMarker = new Map<
    string,
    { cause: "runtime_error" | "killed_stalled"; detail?: string }
  >();
  private readonly opts: ResolvedManagerRuntimeOpts;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly log: Logger;
  private readonly host: ManagerRuntimeHost;

  constructor(opts: ManagerRuntimeOpts) {
    this.opts = {
      tickIntervalMs: 5_000,
      staleThresholdMs: 120_000,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      idleResetTimeoutMs: DEFAULT_IDLE_RESET_TIMEOUT_MS,
      resetStuckThresholdMs: 120_000,
      stoppingStuckThresholdMs: DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
      handshakeTimeoutMs: 60_000,
      accountRolloverGraceMs: ACCOUNT_ROLLOVER_GRACE_MS,
      stampWakePromptTime: false,
      ...opts,
    };
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.logger ?? createLogger({ header: "@alook/daemon:manager" });
    this.state = createInitialManagerState(
      this.opts.staleThresholdMs,
      this.opts.idleTimeoutMs,
      this.opts.resetStuckThresholdMs,
      this.opts.stoppingStuckThresholdMs,
      this.opts.idleResetTimeoutMs,
    );
    const hostBase: Omit<ManagerRuntimeHost, "state" | "shuttingDown"> = {
      sessions: this.sessions,
      runtimeConfigs: this.runtimeConfigs,
      appliedRuntimeConfigs: this.appliedRuntimeConfigs,
      pendingRuntimeConfigUpdates: this.pendingRuntimeConfigUpdates,
      pendingAccountRollover: this.pendingAccountRollover,
      accountRolloverTimers: this.accountRolloverTimers,
      runtimeConfigApplyRunning: this.runtimeConfigApplyRunning,
      resumeSessions: this.resumeSessions,
      launchIds: this.launchIds,
      liveSessions: this.liveSessions,
      liveBackendIds: this.liveBackendIds,
      activeSpawnState: this.activeSpawnState,
      sessionLifecycles: this.sessionLifecycles,
      sessionFactories: this.sessionFactories,
      pendingSpawns: this.pendingSpawns,
      deliveryPreparationTails: this.deliveryPreparationTails,
      publishedAgentActivity: this.publishedAgentActivity,
      nonCleanEndMarker: this.nonCleanEndMarker,
      traceProcessNonce: this.traceProcessNonce,
      opts: this.opts,
      now: this.now,
      log: this.log,
      nextSpawnOrdinal: () => this.nextSpawnOrdinal++,
      nextDaemonTurnOrdinal: () => this.nextDaemonTurnOrdinal++,
      dispatch: (event: ManagerEvent, capturedOwner?: ActiveSpawnState) => this.dispatch(event, capturedOwner),
      applyEffect: (effect: ManagerEffect) => this.applyEffect(effect),
      traceOwnerFor: (agentId: string, captured?: ActiveSpawnState) => this.traceOwnerFor(agentId, captured),
      openTurn: (owner: ActiveSpawnState) => this.openTurn(owner),
      closeTurn: (
        owner: ActiveSpawnState,
        expectedSpan: ActiveTurnSpan | null,
        close:
          | { event: "turn_end"; outcome: "clean" | "errored"; terminationCause?: TraceTerminationCause }
          | { event: "turn_abort"; abortCause: TraceAbortCause },
      ) => this.closeTurn(owner, expectedSpan, close),
      abortCurrentTurn: (agentId: string, cause: TraceAbortCause) => this.abortCurrentTurn(agentId, cause),
      emitFsmTransitionTrace: (event: ManagerEvent, effects: ManagerEffect[], capturedOwner?: ActiveSpawnState) =>
        trace.emitFsmTransitionTrace(this.host, event, effects, capturedOwner),
      logSessionEnded: (agentId: string, reason: "turn_end" | "stopped" | "terminate_stalled" | "exit", sessionId?: string) =>
        trace.logSessionEnded(this.host, agentId, reason, sessionId),
      emitErrorAudit: (
        agentId: string,
        scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset",
        code: string,
        rawMessage: string,
      ) => this.emitErrorAudit(agentId, scope, code, rawMessage),
      withFooter: (text: string, includeWakeFooter?: boolean) => delivery.withFooter(this.host, text, includeWakeFooter),
      prepareDelivery: (message: AgentMsg) => delivery.prepareDelivery(this.host, message),
      canSend: (agentId: string) => delivery.canSend(this.host, agentId),
      beginPendingDelivery: (
        owner: ActiveSpawnState, commandId: string, message: AgentMsg, mode: "busy" | "idle", span: ActiveTurnSpan | null, requeueOnFailure?: boolean,
      ) => this.beginPendingDelivery(owner, commandId, message, mode, span, requeueOnFailure),
      markPendingDeliveryObserved: delivery.markPendingDeliveryObserved,
      acknowledgePendingDelivery: (owner: ActiveSpawnState, commandId: string) => delivery.acknowledgePendingDelivery(this.host, owner, commandId),
      settlePendingDelivery: (owner: ActiveSpawnState, commandId: string, outcome?: "accepted" | "failed" | "rejected" | "skipped") =>
        delivery.settlePendingDelivery(this.host, owner, commandId, outcome),
      clearCommandHooks: delivery.clearCommandHooks,
      notifyUnreadDropped: (agentId: string, launchId?: string, retryable?: boolean) =>
        delivery.notifyUnreadDropped(this.host, agentId, launchId, retryable),
      dropPendingUnreadForState: (agentId: string, state: ActiveSpawnState) =>
        delivery.dropPendingUnreadForState(this.host, agentId, state),
      takeUnreadRejecter: (agentId: string, owner: ActiveSpawnState, commandId: string) =>
        delivery.takeUnreadRejecter(this.host, agentId, owner, commandId),
      runUnreadPreparation: (agentId: string, message: AgentMsg, context?: UnreadDeliveryContext) =>
        delivery.runUnreadPreparation(this.host, agentId, message, context),
      skipPendingDelivery: (owner: ActiveSpawnState, commandId: string) => delivery.skipPendingDelivery(this.host, owner, commandId),
      registerPreparedUnreadHooks: delivery.registerPreparedUnreadHooks,
      handleFailedCommand: (failedOpts: FailedCommandOpts) => this.handleFailedCommand(failedOpts),
      submitSessionSend: (...args: Parameters<ManagerRuntimeHost["submitSessionSend"]>) =>
        delivery.submitSessionSend(this.host, ...args),
      enqueueDeliveryStep: (agentId: string, step: () => Promise<void>) => delivery.enqueueDeliveryStep(this.host, agentId, step),
      notifyCommandAccepted: (agentId: string, owner: ActiveSpawnState, commandId: string) =>
        delivery.notifyCommandAccepted(this.host, agentId, owner, commandId),
      canConvergeRuntimeConfigNow: configOps.canConvergeRuntimeConfigNow,
      convergeRuntimeConfig: (agentId: string, restartOnFailure?: boolean) => this.convergeRuntimeConfig(agentId, restartOnFailure),
      restartForRuntimeConfig: (agentId: string, session: DaemonAgentSession, options?: { forgetSession?: boolean }) =>
        configOps.restartForRuntimeConfig(this.host, agentId, session, options),
      register: (agentId: string, launch?: Parameters<AgentProcessManager["register"]>[1]) => this.register(agentId, launch),
      deliver: (agentId: string, message: AgentMsg) => this.deliver(agentId, message),
      forgetSessionSources: (...args: Parameters<ManagerRuntimeHost["forgetSessionSources"]>) => this.forgetSessionSources(...args),
      enqueueRewake: (agentId: string, message: AgentMsg) => this.enqueueRewake(agentId, message),
      markResetting: (agentId: string) => this.markResetting(agentId),
      resetSession: (agentId: string, resetOpts: Parameters<AgentProcessManager["resetSession"]>[1]) => this.resetSession(agentId, resetOpts),
      stop: (
        agentId: string,
        opts?: {
          expectedSession?: DaemonAgentSession;
          skipTeardown?: boolean;
          terminationSemantics?: "owner_request" | "idle_stop";
        },
      ) => configOps.stopAgent(this.host, agentId, opts),
      stopManagedSession: (lifecycle: ManagedSessionLifecycle) => this.stopManagedSession(lifecycle),
      doSpawn: (agentId: string, messages: AgentMsg[], resumeSessionId: string | null) => this.doSpawn(agentId, messages, resumeSessionId),
      onAgentEvent: (agentId: string, event: ManagedEvent, runtimeId: BuiltinBackendId, owner: ActiveSpawnState) =>
        this.onAgentEvent(agentId, event, runtimeId, owner),
    };
    this.host = Object.defineProperties(hostBase, {
      state: { get: () => this.state, set: (next: ManagerState) => { this.state = next; }, enumerable: true },
      shuttingDown: { get: () => this.shuttingDown, set: (next: boolean) => { this.shuttingDown = next; }, enumerable: true },
    }) as ManagerRuntimeHost;
  }

  register(agentId: string, launch?: {
    runtimeConfig?: RuntimeConfig;
    sessionId?: string;
    launchId?: string;
    applyRuntimeConfig?: boolean;
  }): void {
    if (this.shuttingDown) throw new Error("Agent manager is shutting down");
    const runtimeConfigAcceptance = launch?.runtimeConfig
      ? configOps.acceptRuntimeConfig(this.host, agentId, launch.runtimeConfig)
      : undefined;
    if (launch?.sessionId) this.resumeSessions.set(agentId, launch.sessionId);
    if (launch?.launchId) this.launchIds.set(agentId, launch.launchId);
    this.dispatch({ type: "register", agentId });
    const registered = this.state.agents[agentId];
    if (
      launch?.applyRuntimeConfig !== false
      && (
        runtimeConfigAcceptance === "accepted"
        || configOps.hasPendingBoundaryUpdate(this.host, agentId)
      )
      && this.sessions.has(agentId)
      && configOps.canConvergeRuntimeConfigNow(registered)
    ) {
      void this.convergeRuntimeConfig(agentId);
    }
  }

  updateRuntimeConfig(agentId: string, config: RuntimeConfig): Promise<RuntimeConfigUpdateResult> {
    return configOps.updateRuntimeConfig(this.host, agentId, config);
  }

  async rolloverBackendSessions(
    backends: readonly BuiltinBackendId[],
    options?: RolloverBackendSessionsOptions,
  ): Promise<RolloverBackendSessionsResult> {
    if (this.shuttingDown || backends.length === 0) return { immediate: 0, deferred: 0 };
    const targets = new Set<string>(backends);
    const cfgFor = (agentId: string) =>
      this.appliedRuntimeConfigs.get(agentId) ?? this.runtimeConfigs.get(agentId);
    const restarts: Promise<void>[] = [];
    let immediate = 0;
    let deferred = 0;
    for (const [agentId, session] of this.sessions) {
      if (!usesManagedAccountPool(this.liveBackendIds.get(agentId), targets, cfgFor(agentId))) continue;
      const owner = this.activeSpawnState.get(agentId);
      const agent = this.state.agents[agentId];
      if (
        agent?.resetting
        || !owner
        || owner.session !== session
        || owner.torndown
        || owner.superseded
        || owner.terminationSemantics !== null
      ) continue;
      if (
        !this.runtimeConfigApplyRunning.has(agentId)
        && configOps.canConvergeRuntimeConfigNow(agent)
      ) {
        this.pendingAccountRollover.delete(agentId);
        configOps.clearAccountRolloverTimer(this.host, agentId);
        immediate += 1;
        restarts.push(
          configOps.restartForRuntimeConfig(this.host, agentId, session, { forgetSession: true }),
        );
      } else {
        this.pendingAccountRollover.add(agentId);
        deferred += 1;
        configOps.scheduleBusyAccountRollover(this.host, agentId, session, options);
      }
    }
    for (const [agentId, owner] of this.activeSpawnState) {
      if (this.sessions.has(agentId)) continue;
      if (
        this.state.agents[agentId]?.resetting
        || owner.torndown
        || owner.superseded
        || owner.terminationSemantics !== null
      ) continue;
      const backendId = this.liveBackendIds.get(agentId) ?? this.runtimeConfigs.get(agentId)?.runtime;
      if (usesManagedAccountPool(backendId, targets, cfgFor(agentId))) {
        this.pendingAccountRollover.add(agentId);
        deferred += 1;
      }
    }
    const inactiveCandidates = new Set([
      ...this.resumeSessions.keys(),
      ...this.liveSessions.keys(),
      ...this.liveBackendIds.keys(),
      ...this.appliedRuntimeConfigs.keys(),
      ...this.runtimeConfigs.keys(),
    ]);
    for (const agentId of inactiveCandidates) {
      if (this.sessions.has(agentId) || this.activeSpawnState.has(agentId)) continue;
      const backendId = this.liveBackendIds.get(agentId) ?? cfgFor(agentId)?.runtime;
      if (usesManagedAccountPool(backendId, targets, cfgFor(agentId))) {
        void executeSessionReset(this.host, { kind: "account_rollover", agentId });
      }
    }
    if (restarts.length > 0) await Promise.allSettled(restarts);
    return { immediate, deferred };
  }

  deliver(agentId: string, message: AgentMsg): boolean {
    if (this.shuttingDown) return false;
    const normalized = message.id
      ? message
      : {
          ...message,
          id: message.seq !== undefined
            ? `${agentId}:source:${message.seq}`
            : `${agentId}:synthetic:${this.nextDeliveryOrdinal++}`,
        };
    if (this.sessions.has(agentId) && configOps.hasPendingBoundaryUpdate(this.host, agentId)) {
      this.dispatch({ type: "runtime_config_queued", agentId, message: normalized });
      if (configOps.canConvergeRuntimeConfigNow(this.state.agents[agentId])) void this.convergeRuntimeConfig(agentId);
      return this.state.agents[agentId] !== undefined;
    }
    const effects = this.dispatch({ type: "wake", agentId, message: normalized, nowMs: this.now() });
    return effects.length > 0;
  }

  forgetSession(
    agentId: string,
    barrierType: "reset_session" | "nap" = "reset_session",
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean {
    return forgetAgentSessionState(this.host, agentId, {
      timelineMode: {
        kind: "barrier",
        barrierType,
        ...(forgottenSessionId !== undefined ? { forgottenSessionId } : {}),
        ...(pendingIdleResetEvent ? { pendingIdleResetEvent } : {}),
      },
      notifyBoundary: false,
    });
  }

  notifyMemoryCommitted(agentId: string): void {
    this.dispatch({ type: "memory_committed", agentId });
  }

  private forgetSessionSources(
    agentId: string,
    barrierType: SystemEntryType,
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean {
    const persisted = pendingIdleResetEvent
      ? this.opts.timeline?.forgetSession(agentId, barrierType, forgottenSessionId, pendingIdleResetEvent)
      : this.opts.timeline?.forgetSession(agentId, barrierType, forgottenSessionId);
    if (persisted === false) return false;
    this.resumeSessions.delete(agentId);
    this.liveSessions.delete(agentId);
    return true;
  }

  enqueueRewake(agentId: string, message: AgentMsg): void {
    this.dispatch({ type: "rewake_after_reset", agentId, message });
  }

  markResetting(agentId: string): void {
    this.dispatch({ type: "begin_reset", agentId, nowMs: this.now() });
    const live = this.activeSpawnState.get(agentId);
    if (live) live.superseded = true;
  }

  prepareLocalReset(agentId: string, launchId: string, onResetPersisted?: () => void): () => Promise<void> {
    return configOps.prepareLocalReset(this.host, agentId, launchId, onResetPersisted);
  }

  resetSession(
    agentId: string,
    opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt?: string; barrierType?: "reset_session" | "nap"; onResetPersisted?: () => void },
  ): Promise<void> {
    return executeSessionReset(this.host, { kind: "hard_reset", agentId, ...opts });
  }

  switchModel(agentId: string, opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt: string }): Promise<void> {
    return configOps.switchModel(this.host, agentId, opts);
  }

  start(): void {
    if (this.shuttingDown || this.tickTimer) return;
    this.tickTimer = setInterval(() => this.dispatch({ type: "tick", nowMs: this.now() }), this.opts.tickIntervalMs);
    this.tickTimer.unref?.();
  }

  beginShutdown(): void {
    // Fence router continuations before WS/proxy cleanup starts awaiting I/O.
    this.shuttingDown = true;
    configOps.clearAllAccountRolloverTimers(this.host);
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  stop(
    agentId: string,
    opts?: { awaitPendingSpawn?: boolean; throwOnStopFailure?: boolean; clearAgentConfig?: boolean },
  ): Promise<void> {
    return configOps.stopAgent(this.host, agentId, opts);
  }
  forgetAgent(agentId: string): boolean {
    if (this.sessions.has(agentId) || this.activeSpawnState.has(agentId)) return false;
    configOps.clearAgentStateInHost(this.host, agentId);
    return true;
  }
  interrupt(agentId: string): Promise<void> { return configOps.interruptAgent(this.host, agentId); }
  stopAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.beginShutdown();
    this.shutdownPromise = configOps.runStopAllAgents(this.host);
    return this.shutdownPromise;
  }

  private stopManagedSession(lifecycle: ManagedSessionLifecycle): Promise<void> { return configOps.stopManagedSession(lifecycle); }
  snapshot(): ManagerState { return this.state; }
  interruptedTurns(): Array<{ agentId: string; sessionId: string | null }> { return trace.getInterruptedTurns(this.host); }
  runningAgentCount(): number { return this.sessions.size; }
  hasLiveSession(agentId: string): boolean { return this.sessions.has(agentId); }
  canDeliverToLiveSession(agentId: string, opts?: { idleOnly?: boolean }): boolean {
    if (
      this.shuttingDown
      || this.pendingRuntimeConfigUpdates.has(agentId)
      || this.pendingAccountRollover.has(agentId)
      || !delivery.canSend(this.host, agentId)
    ) return false;
    const owner = this.activeSpawnState.get(agentId);
    if (!owner || owner.terminationSemantics !== null) return false;
    const agent = this.snapshot().agents[agentId];
    if (!agent || agent.status !== "running" || agent.resetting) return false;
    return opts?.idleOnly ? !isActivelyWorking(agent) : true;
  }
  auditContext(agentId: string): { sessionId: string | null; launchId: string | null } {
    return { sessionId: this.liveSessions.get(agentId) ?? null, launchId: this.launchIds.get(agentId) ?? null };
  }
  timelineTurnOwner(agentId: string): TimelineTurnOwner | null {
    const owner = this.traceOwnerFor(agentId);
    return owner?.timelineTurnOwner ? { ...owner.timelineTurnOwner } : null;
  }
  liveSessionReports(): Array<{ agentId: string; sessionId: string; launchId: string }> {
    return [...this.liveSessions.entries()].map(([agentId, sessionId]) => ({ agentId, sessionId, launchId: this.launchIds.get(agentId) ?? "" }));
  }
  liveAgentActivities(): Array<{ agentId: string; state: AgentActivityState }> {
    return Object.entries(trace.deriveActivitySnapshot(this.state)).map(([agentId, state]) => ({ agentId, state }));
  }
  agentActivity(agentId: string): AgentActivityState | null {
    const agent = this.state.agents[agentId];
    return agent ? trace.deriveActivity(agent) : null;
  }
  agentBackendId(agentId: string): BuiltinBackendId | null { return this.liveBackendIds.get(agentId) ?? null; }
  agentRuntimeConfig(agentId: string): RuntimeConfig | null {
    return this.runtimeConfigs.get(agentId) ?? this.appliedRuntimeConfigs.get(agentId) ?? null;
  }
  agentCurrentModel(agentId: string): string | null {
    return this.modelReportFor(agentId)?.model
      ?? runtimeModelName(this.appliedRuntimeConfigs.get(agentId))
      ?? runtimeModelName(this.runtimeConfigs.get(agentId))
      ?? null;
  }
  modelReportFor(agentId: string): AgentModelReport | undefined { return trace.buildModelReport(this.host, agentId); }
  statusProjection(nowMs: number): Array<{
    agentId: string; status: AgentStatus; derivedActivity: AgentActivityState; turnActive: boolean; inbox: number; sinceProgressMs: number; stoppingSince: number | null;
  }> {
    return trace.buildStatusProjection(this.host, nowMs);
  }

  private traceOwnerFor(agentId: string, captured?: ActiveSpawnState): ActiveSpawnState | undefined {
    return trace.traceOwnerFor(this.host, agentId, captured);
  }
  private openTurn(owner: ActiveSpawnState): ActiveTurnSpan { return trace.openTurn(this.host, owner); }
  private closeTurn(
    owner: ActiveSpawnState, expectedSpan: ActiveTurnSpan | null,
    close: { event: "turn_end"; outcome: "clean" | "errored"; terminationCause?: TraceTerminationCause } | { event: "turn_abort"; abortCause: TraceAbortCause },
  ): boolean {
    return trace.closeTurn(this.host, owner, expectedSpan, close);
  }
  private abortCurrentTurn(agentId: string, cause: TraceAbortCause): void { trace.abortCurrentTurn(this.host, agentId, cause); }
  private dispatch(event: ManagerEvent, capturedOwner?: ActiveSpawnState): ManagerEffect[] {
    return dispatchManagerEvent(this.host, event, capturedOwner);
  }
  private applyEffect(effect: ManagerEffect): void { applyManagerEffect(this.host, effect); }
  private convergeRuntimeConfig(agentId: string, restartOnFailure = true): Promise<RuntimeConfigUpdateResult> {
    return configOps.convergeRuntimeConfig(this.host, agentId, restartOnFailure);
  }
  private beginPendingDelivery(
    owner: ActiveSpawnState, commandId: string, message: AgentMsg, mode: "busy" | "idle", span: ActiveTurnSpan | null, requeueOnFailure = true,
  ): boolean {
    return delivery.beginPendingDelivery(this.host, owner, commandId, message, mode, span, requeueOnFailure);
  }
  private handleFailedCommand(opts: FailedCommandOpts): void { delivery.handleFailedCommand(this.host, opts); }
  private doSpawn(agentId: string, messages: AgentMsg[], resumeSessionId: string | null): void {
    spawnAgentSession(this.host, agentId, messages, resumeSessionId);
  }
  private emitErrorAudit(
    agentId: string, scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset", code: string, rawMessage: string,
  ): void {
    trace.emitErrorAudit(this.host, agentId, scope, code, rawMessage);
  }
  private onAgentEvent(agentId: string, event: ManagedEvent, runtimeId: BuiltinBackendId, owner: ActiveSpawnState): void {
    handleAgentEvent(this.host, agentId, event, runtimeId, owner);
  }
}
