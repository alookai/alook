import { randomUUID } from "node:crypto";
import type { AgentActivityState, AgentModelReport } from "@alook/shared";
import {
  createInitialManagerState,
  DEFAULT_IDLE_RESET_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
  interruptedTurnMessage,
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
  type EffectiveActivityEntry,
  type ManagedEvent,
  type ManagedSessionLifecycle,
  type ManagerRuntimeOpts,
  type ResolvedManagerRuntimeOpts,
  type RolloverBackendSessionsOptions,
  type RolloverBackendSessionsResult,
  type RuntimeConfigUpdateResult,
  type TraceAbortCause,
  type TraceTerminationCause,
  type WorkloadActivityMeta,
  type WorkloadLiveSnapshot,
  type WorkloadSpec,
} from "./manager-trace-types.js";
import { isActivelyWorking } from "./policy-state-helpers.js";
import * as trace from "./manager-trace-recorder.js";
import * as configOps from "./manager-runtime-config.js";
import { executeSessionReset, forgetAgentSessionState } from "./manager-session-reset.js";
import * as delivery from "./manager-delivery-pipeline.js";
import { applyManagerEffect, dispatchManagerEvent } from "./manager-effects.js";
import { preopenWorkloadSession, spawnAgentSession } from "./manager-session-spawner.js";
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
  WorkloadLiveSnapshot,
  WorkloadSpec,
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
  private readonly workloads = new Map<string, WorkloadSpec>();
  private readonly effectiveActivities = new Map<string, EffectiveActivityEntry>();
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
      workloads: this.workloads,
      effectiveActivities: this.effectiveActivities,
      nonCleanEndMarker: this.nonCleanEndMarker,
      traceProcessNonce: this.traceProcessNonce,
      opts: this.opts,
      now: this.now,
      log: this.log,
      nextSpawnOrdinal: () => this.nextSpawnOrdinal++,
      nextDaemonTurnOrdinal: () => this.nextDaemonTurnOrdinal++,
      emitEffectiveActivity: (ownerAgentId, source, parentStateOverride, workload) =>
        this.emitEffectiveActivity(ownerAgentId, source, parentStateOverride, workload),
      dispatch: (event, capturedOwner) => this.dispatch(event, capturedOwner),
      applyEffect: (effect) => this.applyEffect(effect),
      traceOwnerFor: (agentId, captured) => this.traceOwnerFor(agentId, captured),
      openTurn: (owner) => this.openTurn(owner),
      closeTurn: (owner, expectedSpan, close) => this.closeTurn(owner, expectedSpan, close),
      abortCurrentTurn: (agentId, cause) => this.abortCurrentTurn(agentId, cause),
      emitFsmTransitionTrace: (event, effects, capturedOwner) =>
        trace.emitFsmTransitionTrace(this.host, event, effects, capturedOwner),
      logSessionEnded: (agentId, reason, sessionId) => trace.logSessionEnded(this.host, agentId, reason, sessionId),
      emitErrorAudit: (agentId, scope, code, rawMessage) => this.emitErrorAudit(agentId, scope, code, rawMessage),
      withFooter: (text, includeWakeFooter) => delivery.withFooter(this.host, text, includeWakeFooter),
      prepareDelivery: (message, agentId) => delivery.prepareDelivery(this.host, message, agentId),
      canSend: (agentId) => delivery.canSend(this.host, agentId),
      beginPendingDelivery: (...args) => this.beginPendingDelivery(...args),
      markPendingDeliveryObserved: delivery.markPendingDeliveryObserved,
      acknowledgePendingDelivery: (...args) => delivery.acknowledgePendingDelivery(this.host, ...args),
      settlePendingDelivery: (...args) => delivery.settlePendingDelivery(this.host, ...args),
      clearCommandHooks: delivery.clearCommandHooks,
      notifyUnreadDropped: (agentId, launchId, retryable) =>
        delivery.notifyUnreadDropped(this.host, agentId, launchId, retryable),
      dropPendingUnreadForState: (agentId, state) => delivery.dropPendingUnreadForState(this.host, agentId, state),
      takeUnreadRejecter: (...args) => delivery.takeUnreadRejecter(this.host, ...args),
      runUnreadPreparation: (...args) => delivery.runUnreadPreparation(this.host, ...args),
      skipPendingDelivery: (owner, commandId) => delivery.skipPendingDelivery(this.host, owner, commandId),
      registerPreparedUnreadHooks: delivery.registerPreparedUnreadHooks,
      handleFailedCommand: (failedOpts) => this.handleFailedCommand(failedOpts),
      submitSessionSend: (...args) => delivery.submitSessionSend(this.host, ...args),
      enqueueDeliveryStep: (agentId, step) => delivery.enqueueDeliveryStep(this.host, agentId, step),
      notifyCommandAccepted: (agentId, owner, commandId) =>
        delivery.notifyCommandAccepted(this.host, agentId, owner, commandId),
      canConvergeRuntimeConfigNow: configOps.canConvergeRuntimeConfigNow,
      convergeRuntimeConfig: (agentId, restartOnFailure) => this.convergeRuntimeConfig(agentId, restartOnFailure),
      restartForRuntimeConfig: (agentId, session, options) =>
        configOps.restartForRuntimeConfig(this.host, agentId, session, options),
      register: (agentId, launch) => this.register(agentId, launch),
      deliver: (agentId, message) => this.deliver(agentId, message),
      forgetSessionSources: (...args) => this.forgetSessionSources(...args),
      enqueueRewake: (agentId, message) => this.enqueueRewake(agentId, message),
      markResetting: (agentId) => this.markResetting(agentId),
      resetSession: (agentId, resetOpts) => this.resetSession(agentId, resetOpts),
      stop: (agentId, stopOpts) => configOps.stopAgent(this.host, agentId, stopOpts),
      stopManagedSession: (lifecycle) => this.stopManagedSession(lifecycle),
      doSpawn: (agentId, messages, resumeSessionId) => this.doSpawn(agentId, messages, resumeSessionId),
      onAgentEvent: (agentId, event, runtimeId, owner) => this.onAgentEvent(agentId, event, runtimeId, owner),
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
    const w = this.workloads.get(agentId);
    this.dispatch({
      type: "register", agentId,
      ...(w?.idleTimeoutMs !== undefined ? { idleTimeoutMs: w.idleTimeoutMs } : {}),
      ...(w?.dailyMemoryReset !== undefined ? { dailyMemoryReset: w.dailyMemoryReset } : {}),
    });
    const registered = this.state.agents[agentId];
    if (
      launch?.applyRuntimeConfig !== false
      && (
        runtimeConfigAcceptance === "accepted"
        || configOps.hasPendingBoundaryUpdate(this.host, agentId)
      )
      && this.sessions.has(agentId)
      && configOps.canConvergeRuntimeConfigNow(registered, this.activeSpawnState.get(agentId))
    ) {
      void configOps.convergeRuntimeConfig(this.host, agentId);
    }
  }

  registerWorkload(
    spec: WorkloadSpec,
    launch?: {
      runtimeConfig?: RuntimeConfig;
      sessionId?: string;
      launchId?: string;
    },
  ): void {
    this.workloads.set(spec.workloadId, spec);
    this.register(spec.workloadId, launch);
  }

  preopenWorkload(workloadId: string): Promise<void> {
    return preopenWorkloadSession(this.host, workloadId);
  }

  isCloneWorkload(workloadId: string): boolean {
    return this.workloads.get(workloadId)?.kind === "clone";
  }

  clearEffectiveActivity(ownerAgentId: string): void {
    this.effectiveActivities.delete(ownerAgentId);
  }

  unregisterWorkload(workloadId: string): void {
    const owner = this.activeSpawnState.get(workloadId);
    if (owner) {
      owner.superseded = owner.discardEvents = owner.torndown = true;
      configOps.releaseSpawnOwnerResources(this.host, workloadId, owner, {
        clearAllMaps: false,
        dropPendingUnread: false,
      });
    }
    this.workloads.delete(workloadId);
    configOps.clearAgentStateInHost(this.host, workloadId);
  }

  workloadSnapshot(workloadId: string): WorkloadLiveSnapshot | null {
    const owner = this.activeSpawnState.get(workloadId);
    const session = this.sessions.get(workloadId);
    const agent = this.state.agents[workloadId];
    const hasLifecycle = [...this.sessionLifecycles.values()].some((l) => l.agentId === workloadId);
    const hasPendingSpawns = (this.pendingSpawns.get(workloadId)?.size ?? 0) > 0;
    if (!this.workloads.has(workloadId) && !agent && !owner && !hasLifecycle && !hasPendingSpawns) return null;
    const live = Boolean(session && owner?.session === session && !owner.torndown && !owner.superseded);
    const hasPendingLifecycle = Boolean(
      (!live && owner && !owner.torndown && !owner.superseded)
      || (!live && hasLifecycle)
      || hasPendingSpawns,
    );
    const working = Boolean(live && agent && trace.deriveActivity(agent) === "running");
    return {
      live,
      hasPendingLifecycle,
      status: agent?.status,
      working,
      pendingResumeHandshake: Boolean(live && owner && !owner.hasEstablished && owner.resumedSessionId !== null),
      ...(live ? { midTurnDelivery: session?.capabilities?.midTurnDelivery } : {}),
      workingSince: working ? (owner?.workingSince ?? null) : null,
      backendId: live ? (this.liveBackendIds.get(workloadId) ?? null) : null,
      configuredModel: live ? (owner?.configuredModel ?? null) : null,
      observedModel: live ? (owner?.observedModel ?? session?.snapshot().observedModel?.model ?? null) : null,
    };
  }

  hasWorkingClones(ownerAgentId: string): boolean {
    return this.workingCloneOwnerIds().includes(ownerAgentId);
  }

  workingCloneOwnerIds(): string[] {
    const ids = new Set<string>();
    for (const [wid, spec] of this.workloads) {
      const agent = spec.kind === "clone" ? this.state.agents[wid] : undefined;
      if (agent && trace.deriveActivity(agent) === "running") ids.add(spec.ownerAgentId);
    }
    return [...ids];
  }

  private activeCloneField<T>(ownerAgentId: string, pick: (snap: WorkloadLiveSnapshot) => T | null): T | null {
    let fallback: T | null = null;
    for (const [wid, spec] of this.workloads) {
      if (spec.kind !== "clone" || spec.ownerAgentId !== ownerAgentId) continue;
      const snap = this.workloadSnapshot(wid);
      const val = snap?.live ? pick(snap) : null;
      if (val === null) continue;
      if (snap!.working) return val;
      fallback ??= val;
    }
    return fallback;
  }

  activeCloneBackendId(ownerAgentId: string): BuiltinBackendId | null {
    return this.activeCloneField(ownerAgentId, (s) => s.backendId);
  }
  activeCloneModel(ownerAgentId: string): string | null {
    return this.activeCloneField(ownerAgentId, (s) => s.observedModel ?? s.configuredModel);
  }

  emitEffectiveActivity(
    ownerAgentId: string,
    source: "parent" | "clone",
    parentStateOverride?: AgentActivityState,
    workload?: WorkloadActivityMeta,
  ): boolean {
    if (this.shuttingDown || !this.opts.onWorkloadActivity) return false;
    const mainState = parentStateOverride ?? this.agentActivity(ownerAgentId) ?? "idle";
    const effectiveState: AgentActivityState = this.hasWorkingClones(ownerAgentId) ? "running" : mainState;
    const prev = this.effectiveActivities.get(ownerAgentId);
    const stateChanged = !prev || prev.state !== effectiveState;
    const mainStateChanged = !prev || prev.mainState !== mainState;
    const effectiveSuppressed = (source === "clone" && !prev && effectiveState === "idle")
      || (!stateChanged && !mainStateChanged && effectiveState !== "running");
    if (effectiveSuppressed && !workload) return false;
    if (!effectiveSuppressed && (stateChanged || mainStateChanged)) {
      this.effectiveActivities.set(ownerAgentId, { state: effectiveState, mainState });
    }
    this.opts.onWorkloadActivity({
      workloadId: workload?.workloadId ?? ownerAgentId, ownerAgentId,
      kind: source === "clone" ? "clone" : "main", state: workload?.state ?? effectiveState,
      effectiveState, mainState, stateChanged, mainStateChanged,
      ...(effectiveSuppressed ? { effectiveSuppressed: true } : {}),
      backendId: workload?.backendId ?? this.agentBackendId(ownerAgentId) ?? this.activeCloneBackendId(ownerAgentId),
      model: workload?.model ?? this.agentCurrentModel(ownerAgentId) ?? this.activeCloneModel(ownerAgentId),
    });
    return !effectiveSuppressed && (stateChanged || mainStateChanged);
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
    const matchesKind = (agentId: string) => {
      if (!options?.workloadKind) return true;
      const isClone = this.workloads.get(agentId)?.kind === "clone";
      return options.workloadKind === "clone" ? isClone : !isClone;
    };
    for (const [agentId, session] of this.sessions) {
      if (!matchesKind(agentId)) continue;
      const owner = this.activeSpawnState.get(agentId);
      const backendId = this.liveBackendIds.get(agentId);
      if (!usesManagedAccountPool(backendId, targets, cfgFor(agentId), owner?.hasCustomEndpoint)) continue;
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
        this.workloads.get(agentId)?.kind === "clone"
        && configOps.isCloneBackOnActiveAccount(this.host, agentId, owner)
      ) {
        const hadPending = this.pendingAccountRollover.delete(agentId);
        configOps.clearAccountRolloverTimer(this.host, agentId);
        if (hadPending && owner.pendingInterruptedSwitch) {
          owner.pendingInterruptedSwitch = false;
          if (!this.workloads.get(agentId)?.hasPendingUnread?.()) {
            this.deliver(agentId, interruptedTurnMessage(agentId, "account_switch", this.now()));
          }
        }
        continue;
      }
      if (
        !this.runtimeConfigApplyRunning.has(agentId)
        && (agent?.status === "idle" || configOps.canConvergeRuntimeConfigNow(agent, owner))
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
      if (!matchesKind(agentId) || this.sessions.has(agentId)) continue;
      if (
        this.state.agents[agentId]?.resetting
        || owner.torndown
        || owner.superseded
        || owner.terminationSemantics !== null
      ) continue;
      const backendId = this.liveBackendIds.get(agentId) ?? this.runtimeConfigs.get(agentId)?.runtime;
      if (usesManagedAccountPool(backendId, targets, cfgFor(agentId), owner.hasCustomEndpoint)) {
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
      if (!matchesKind(agentId) || this.sessions.has(agentId) || this.activeSpawnState.has(agentId)) continue;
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
      if (configOps.canConvergeRuntimeConfigNow(this.state.agents[agentId], this.activeSpawnState.get(agentId))) {
        void configOps.convergeRuntimeConfig(this.host, agentId);
      }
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

  stopTick(): void {
    if (!this.tickTimer) return;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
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
    opts?: {
      awaitPendingSpawn?: boolean;
      throwOnStopFailure?: boolean;
      clearAgentConfig?: boolean;
      skipTeardown?: boolean;
      terminationSemantics?: "owner_request" | "idle_stop" | "lifecycle_reset";
    },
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

  snapshot(): ManagerState { return this.state; }
  interruptedTurns(): Array<{ agentId: string; sessionId: string | null }> { return trace.getInterruptedTurns(this.host); }
  runningAgentCount(): number {
    const owners = new Set<string>();
    for (const id of this.sessions.keys()) {
      const spec = this.workloads.get(id);
      if (spec?.kind === "clone") {
        const agent = this.state.agents[id];
        if (agent && trace.deriveActivity(agent) === "running") owners.add(spec.ownerAgentId);
      } else {
        owners.add(id);
      }
    }
    return owners.size;
  }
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
    const owner = trace.traceOwnerFor(this.host, agentId);
    return owner?.timelineTurnOwner ? { ...owner.timelineTurnOwner } : null;
  }
  liveSessionReports(): Array<{ agentId: string; sessionId: string; launchId: string }> {
    return [...this.liveSessions.entries()]
      .filter(([agentId]) => !this.isCloneWorkload(agentId))
      .map(([agentId, sessionId]) => ({ agentId, sessionId, launchId: this.launchIds.get(agentId) ?? "" }));
  }
  liveAgentActivities(): Array<{ agentId: string; state: AgentActivityState }> {
    return Object.entries(trace.deriveActivitySnapshot(this.state))
      .filter(([agentId]) => !this.isCloneWorkload(agentId))
      .map(([agentId, state]) => ({ agentId, state }));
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

  private dispatch(event: ManagerEvent, capturedOwner?: ActiveSpawnState): ManagerEffect[] {
    return dispatchManagerEvent(this.host, event, capturedOwner);
  }
  private stopManagedSession(lifecycle: ManagedSessionLifecycle) { return configOps.stopManagedSession(lifecycle); }
  private traceOwnerFor(agentId: string, captured?: ActiveSpawnState) {
    return trace.traceOwnerFor(this.host, agentId, captured);
  }
  private openTurn(owner: ActiveSpawnState): ActiveTurnSpan { return trace.openTurn(this.host, owner); }
  private closeTurn(
    owner: ActiveSpawnState,
    expectedSpan: ActiveTurnSpan | null,
    close:
      | { event: "turn_end"; outcome: "clean" | "errored"; terminationCause?: TraceTerminationCause }
      | { event: "turn_abort"; abortCause: TraceAbortCause },
  ): boolean {
    return trace.closeTurn(this.host, owner, expectedSpan, close);
  }
  private abortCurrentTurn(agentId: string, cause: TraceAbortCause) {
    trace.abortCurrentTurn(this.host, agentId, cause);
  }
  private applyEffect(effect: ManagerEffect) { applyManagerEffect(this.host, effect); }
  private convergeRuntimeConfig(agentId: string, restartOnFailure = true): Promise<RuntimeConfigUpdateResult> {
    return configOps.convergeRuntimeConfig(this.host, agentId, restartOnFailure);
  }
  private beginPendingDelivery(
    owner: ActiveSpawnState, commandId: string, message: AgentMsg,
    mode: "busy" | "idle", span: ActiveTurnSpan | null, requeueOnFailure = true,
  ) {
    return delivery.beginPendingDelivery(this.host, owner, commandId, message, mode, span, requeueOnFailure);
  }
  private handleFailedCommand(opts: FailedCommandOpts) { delivery.handleFailedCommand(this.host, opts); }
  private doSpawn(agentId: string, messages: AgentMsg[], resumeSessionId: string | null) {
    void spawnAgentSession(this.host, agentId, messages, resumeSessionId);
  }
  private emitErrorAudit(
    agentId: string,
    scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset",
    code: string,
    rawMessage: string,
  ) {
    trace.emitErrorAudit(this.host, agentId, scope, code, rawMessage);
  }
  private onAgentEvent(agentId: string, event: ManagedEvent, runtimeId: BuiltinBackendId, owner: ActiveSpawnState) {
    handleAgentEvent(this.host, agentId, event, runtimeId, owner);
  }
}
