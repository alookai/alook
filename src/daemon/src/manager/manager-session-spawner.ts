import type { DeliveryReceipt } from "@alook/agent-driver";
import type { AgentMsg } from "./manager-policy.js";
import type { HostLaunchContext } from "./host-context.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import {
  SESSION_STOP_GRACE_MS,
  type ActiveSpawnState,
  type DaemonAgentSession,
  type ManagedEvent,
  type ManagedSessionLifecycle,
  type ManagerRuntimeOpts,
  type SessionFactory,
} from "./manager-trace-types.js";
import { createSessionLifecycleHandlers } from "./manager-session-teardown.js";
import { notifyMainSessionBoundary } from "./manager-trace-recorder.js";
import { abortUnreadForAccountRollover } from "./manager-delivery-pipeline.js";
import {
  hasCustomEndpointProvider,
  isSessionAccountMismatch,
  pinLaunchAccountEnv,
  tryActiveAccountId,
  tryActiveSessionScope,
} from "../accounts/account-env.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { isRealNonShimCliFile } from "../discovery.js";
import { buildCliSystemPrompt } from "../drivers/system-prompt.js";

const preopenedStarters = new WeakMap<
  ActiveSpawnState,
  (first: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> }, pending?: AgentMsg[]) => void
>();

export function preopenWorkloadSession(host: ManagerRuntimeHost, agentId: string): Promise<void> {
  if (host.shuttingDown) return Promise.reject(new Error("Agent manager is shutting down"));
  try {
    return Promise.resolve(spawnAgentSession(host, agentId, [], null, true));
  } catch (error) {
    return Promise.reject(error);
  }
}

export function spawnAgentSession(
  host: ManagerRuntimeHost, agentId: string, messages: AgentMsg[], resumeSessionId: string | null, preopen = false,
): Promise<void> | void {
  if (host.shuttingDown) return;
  const [initial, ...pending] = messages;
  if (!preopen && !initial) throw new Error(`AgentProcessManager: spawn for ${agentId} has no command`);
  const first = initial ? host.prepareDelivery(initial, agentId) : null;
  if (!preopen && first) {
    const existing = host.activeSpawnState.get(agentId);
    const starter = existing?.preopened && !existing.started && existing.session
      && !existing.torndown && !existing.superseded && host.sessions.get(agentId) === existing.session
      ? preopenedStarters.get(existing) : undefined;
    if (starter && existing?.session && existing.agentCliPath && !isRealNonShimCliFile(existing.agentCliPath)) {
      preopenedStarters.delete(existing);
      existing.superseded = true;
      existing.terminationSemantics = "lifecycle_reset";
      const lc = host.sessionLifecycles.get(existing.session);
      if (lc) void host.stopManagedSession(lc);
      host.sessions.delete(agentId);
      host.activeSpawnState.delete(agentId);
    } else if (starter && existing?.session) {
      preopenedStarters.delete(existing);
      existing.launchMsg = first;
      existing.initialUnreadLaunchId = first.includeWakeFooter && first.unreadLaunchId ? first.unreadLaunchId : null;
      existing.spawnStartedAtMs = host.now();
      host.dispatch({
        type: "attach_session", agentId, sessionInstanceId: existing.session.sessionInstanceId, nowMs: host.now(),
        turnSilence: host.workloads.get(agentId)?.turnSilenceOverride
          ?? existing.session.snapshot().diagnostics?.turnSilence,
      }, existing);
      starter(first, pending);
      return;
    }
  }
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  const hasUnreadPrep = Boolean(workload?.prepareUnreadDelivery ?? host.opts.prepareUnreadDelivery);
  const supportsBatch = workload?.sessionSupportsBatchPreparation ?? host.opts.sessionSupportsBatchPreparation;
  let driver: ReturnType<ManagerRuntimeOpts["driverFor"]>;
  let base: ReturnType<ManagerRuntimeOpts["baseContextFor"]> | undefined;
  const abortSyncSpawn = (err: unknown): never => {
    const voucher = base?.credentialProxy?.preMintedVoucher?.voucher;
    if (voucher) {
      try {
        base?.credentialProxy?.broker.revoke(voucher);
      } catch {}
    }
    host.liveBackendIds.delete(agentId);
    for (const msg of messages) {
      if (msg.includeWakeFooter) host.notifyUnreadDropped(agentId, msg.unreadLaunchId);
    }
    if (!preopen) host.dispatch({ type: "exit", agentId, spawnFailureReason: "spawn_threw", stripInboxUnread: true });
    throw err;
  };
  const prompt = first ? host.withFooter(first.text, first.includeWakeFooter) : "";
  const sessionFactory = workload?.sessionFactory ?? host.opts.sessionFactory;
  try {
    const requestedCfg = host.runtimeConfigs.get(agentId);
    driver = workload?.driverFor ? workload.driverFor(requestedCfg) : host.opts.driverFor(agentId, requestedCfg);
    host.liveBackendIds.set(agentId, driver.id);
    base = workload?.baseContextFor ? workload.baseContextFor() : host.opts.baseContextFor(agentId);
    if (!sessionFactory) {
      throw new Error("AgentProcessManager: a public AgentSession factory is required");
    }
  } catch (error) {
    throw abortSyncSpawn(error);
  }
  const configuredRuntime = host.runtimeConfigs.get(agentId) ?? base.config?.runtimeConfig;
  host.log.info("spawning agent", {
    agentId,
    runtime: driver.id,
    model: runtimeModelName(configuredRuntime) ?? "default",
  });
  const runtimeConfig = configuredRuntime ?? ({
    version: 1,
    runtime: driver.id,
    model: { kind: "default" },
    mode: { kind: "default" },
  } as RuntimeConfig);
  const provider = runtimeConfig.runtime;
  const cloneResume = workload?.resolveResumeSession?.(provider);
  const timelineResolution = !isClone ? host.opts.timeline?.resolveResumeSession?.(agentId, provider) : undefined;
  const timelineSessionId = !isClone
    ? (timelineResolution?.kind === "session"
      ? timelineResolution.sessionId
      : timelineResolution === undefined
        ? host.opts.timeline?.resumeSessionId(agentId, provider)
        : null)
    : (cloneResume?.sessionId ?? null);
  const candidateSessionId = isClone && cloneResume !== undefined
    ? (cloneResume.sessionId ?? undefined)
    : (
        resumeSessionId ??
        host.resumeSessions.get(agentId) ??
        timelineSessionId ??
        base.config?.sessionId
      );
  const blockedByBarrier = timelineResolution?.kind === "barrier"
    && (
      timelineResolution.type !== "stall_recovery"
      || timelineResolution.forgottenSessionId === null
      || timelineResolution.forgottenSessionId === candidateSessionId
    );
  const blockedByExactFence = candidateSessionId !== undefined
    && timelineResolution?.fencedSessionId === candidateSessionId;
  const hasCustomEndpoint = hasCustomEndpointProvider(runtimeConfig);
  let pinnedAccount: ReturnType<typeof pinLaunchAccountEnv>;
  try {
    pinnedAccount = pinLaunchAccountEnv({
      backendId: driver.id,
      hasCustomEndpoint,
      ...(runtimeConfig.envVars ? { userEnv: runtimeConfig.envVars } : {}),
      resolveAccountEnv: base.resolveAccountEnv,
      activeAccountIdFor: host.opts.activeAccountIdFor,
    });
  } catch (err) {
    throw abortSyncSpawn(err);
  }
  const { accountId: launchAccountId, sessionScope: launchSessionScope, hasError: hasAccountError } = pinnedAccount;
  const preLaunchScopeRes = !hasAccountError && launchSessionScope === undefined
    ? tryActiveSessionScope(host.opts.activeSessionScopeFor, driver.id, {
        hasCustomEndpoint,
        ...(runtimeConfig.envVars ? { userEnv: runtimeConfig.envVars } : {}),
      })
    : { ok: true as const, scope: launchSessionScope };
  const effectiveSessionScope = launchSessionScope ?? (preLaunchScopeRes.ok ? preLaunchScopeRes.scope : undefined);
  const recordedOwner = isClone && cloneResume
    ? {
        sessionId: cloneResume.sessionId ?? undefined,
        accountId: cloneResume.accountId,
        sessionScope: cloneResume.sessionScope,
      }
    : timelineResolution?.sessionOwner;
  const blockedByAccountMismatch = !hasAccountError
    && (timelineResolution !== undefined || cloneResume !== undefined)
    && candidateSessionId !== undefined
    && isSessionAccountMismatch(
      recordedOwner,
      candidateSessionId,
      launchAccountId,
      effectiveSessionScope,
    );
  if (blockedByAccountMismatch) {
    host.resumeSessions.delete(agentId);
    if (isClone) workload.clearResumeSession?.();
  }
  const sessionId = blockedByBarrier || blockedByExactFence || blockedByAccountMismatch
    ? undefined
    : candidateSessionId;
  const stalledSessionIdAtLaunch = timelineResolution !== undefined
    && (timelineResolution.kind === "session" || timelineResolution.kind === "none")
    && timelineResolution.stalledSessionId === sessionId
    ? timelineResolution.stalledSessionId
    : null;
  const ownerPinned = host.opts.isOwnerPinned?.() === true;
  const agentName = ownerPinned ? base.config?.agentName : (base.config?.agentName ?? runtimeConfig.agentName);
  const agentHandle = ownerPinned ? base.config?.agentHandle : (base.config?.agentHandle ?? runtimeConfig.agentHandle);
  const description = ownerPinned
    ? (base.config?.description ?? agentName)
    : (runtimeConfig.instruction ?? base.config?.description ?? agentName);
  const config: HostLaunchContext["config"] = {
    ...(base.config ?? {}),
    runtimeConfig,
    sessionId,
    description,
    agentName,
    agentHandle,
  };
  const standingPrompt = base.standingPrompt || buildCliSystemPrompt(config);
  const ctx: HostLaunchContext = {
    ...base,
    prompt,
    standingPrompt,
    onAgentCliPathHealed: (nextPath) => {
      state.agentCliPath = nextPath;
      base.onAgentCliPathHealed?.(nextPath);
    },
    ...(pinnedAccount.resolveAccountEnv ? { resolveAccountEnv: pinnedAccount.resolveAccountEnv } : {}),
    credentialProxy: base.credentialProxy ?? host.opts.credentialProxy,
    launchId: host.launchIds.get(agentId) ?? base.launchId,
    config,
  };
  const state: ActiveSpawnState = {
    agentId,
    workingDirectory: ctx.workingDirectory, agentCliPath: ctx.agentCliPath,
    onAgentCliPathHealed: base.onAgentCliPathHealed,
    session: null,
    sessionInstanceId: null,
    preopened: preopen,
    wasPreopened: preopen,
    started: false,
    ...(first ? { launchMsg: first } : {}),
    ...(ctx.credentialProxy?.preMintedVoucher
      ? {
          revokeLaunchVoucher: () => {
            ctx.credentialProxy!.broker.revoke(ctx.credentialProxy!.preMintedVoucher!.voucher);
          },
        }
      : {}),
    hasEstablished: false,
    resumedSessionId: sessionId ?? null,
    hasReportedSpawnFailure: false,
    suppressExitLog: false,
    handshakeTimer: null,
    torndown: false,
    superseded: false,
    discardEvents: false,
    stalledSessionIdAtLaunch,
    accountId: launchAccountId,
    ...(effectiveSessionScope !== undefined ? { sessionScope: effectiveSessionScope } : {}),
    hasCustomEndpoint,
    ...(runtimeConfig.envVars ? { userEnv: runtimeConfig.envVars } : {}),
    configuredModel: runtimeModelName(runtimeConfig) ?? null,
    observedModel: null,
    workingSince: null,
    spawnFailureReason: null,
    terminationSemantics: null,
    hadActiveTurnAtInterrupt: false,
    stallAuditEmitted: false,
    commandFailed: false,
    turnHasTokenUsage: false,
    turnUsageUnavailable: false,
    turnEndRecorded: false,
    admissionExpired: false,
    spawnOrdinal: host.nextSpawnOrdinal(),
    spawnStartedAtMs: host.now(),
    completedTurnsInSpawn: 0,
    turnIsCold: false,
    turnStartedAtMs: null,
    turnWarmStartedAtMs: null,
    turnTtftRecorded: false,
    launchIdSnapshot: typeof ctx.launchId === "string" && ctx.launchId.length > 0 ? ctx.launchId : null,
    initialUnreadLaunchId: first?.includeWakeFooter && first.unreadLaunchId ? first.unreadLaunchId : null,
    nextTurnOrdinal: 1,
    activeSpan: null,
    timelineTurnOwner: null,
    pendingDeliverySpans: new Map(),
    acceptedIdleDeliveries: new Map(),
    acceptedBusySteers: new Map(),
    inputDeliveries: new Map(),
    pendingUnreadMessages: new Map(),
    unreadHooks: new Map(),
    acceptedCallbacks: new Map(),
    pendingTimelineInboxPulls: new Map(),
    retriedCommandIds: new Set(),
  };
  const previousOwner = host.activeSpawnState.get(agentId);
  if (previousOwner && previousOwner !== state) {
    previousOwner.superseded = true;
  }
  host.activeSpawnState.set(agentId, state);

  const { reportSpawnFailure, teardown, onEvent, failedOpen, prepareDeliveryBatch, tryArmResetRequiredRecovery } =
    createSessionLifecycleHandlers(host, {
      agentId,
      driverId: driver.id,
      state,
      first: first ?? undefined,
      resumeSessionId: sessionId,
      canRecoverResetRequired: sessionId !== undefined
        && (
          isClone
          || host.opts.timeline?.resolveResumeSession !== undefined
          || base.config?.sessionId !== sessionId
        ),
    });

  const attach = (session: DaemonAgentSession) => {
    state.session = session;
    state.sessionInstanceId = session.sessionInstanceId;
    const eventsDone = (async () => {
      try {
        for await (const event of session.events) onEvent(event as ManagedEvent);
      } catch (error) {
        reportSpawnFailure("event_stream_failed", { message: String(error) });
        throw error;
      }
    })();
    const closed = session.closed.catch((error) => {
      reportSpawnFailure("session_closed_rejected", { message: String(error) });
      if (host.activeSpawnState.get(agentId) === state) {
        teardown({
          outcome: "crashed",
          requested: false,
          exitCode: null,
          signal: null,
          cleanup: { status: "not_acquired" },
        });
      }
      throw error;
    });
    // closed seals the producer; only the consumer can prove FIFO exhaustion.
    // Retain this owner until both settle, including explicit failed outcomes.
    const done = Promise.allSettled([closed, eventsDone]).then(([closedResult, eventsResult]) => {
      if (closedResult.status === "fulfilled") teardown(closedResult.value);
      const failures = [closedResult, eventsResult]
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason);
      if (closedResult.status === "fulfilled" && (closedResult.value.cleanup.status === "failed" || closedResult.value.cleanup.status === "timed_out")) {
        failures.push(closedResult.value.cleanup.error);
      }
      if (closedResult.status === "fulfilled" && closedResult.value.outcome === "forced") failures.push(closedResult.value.error);
      if (failures.length) throw new AggregateError(failures, "Agent session did not finish cleanly");
    });
    const lifecycle: ManagedSessionLifecycle = { agentId, session, done };
    host.sessionLifecycles.set(session, lifecycle);
    void done
      .finally(() => {
        if (!host.shuttingDown) host.sessionLifecycles.delete(session);
      })
      .catch(() => {});
    if (state.torndown || state.superseded || host.activeSpawnState.get(agentId) !== state || host.shuttingDown) {
      const stopDone = host.stopManagedSession(lifecycle).then(() => lifecycle.done);
      state.pendingStop = stopDone;
      void stopDone.catch(() => {});
      return;
    }
    host.sessions.set(agentId, session);
    if (!hasAccountError) {
      const currentAccountId = tryActiveAccountId(host.opts.activeAccountIdFor, driver.id, hasCustomEndpoint);
      const postOpenScopeRes = tryActiveSessionScope(host.opts.activeSessionScopeFor, driver.id, {
        hasCustomEndpoint,
        ...(runtimeConfig.envVars ? { userEnv: runtimeConfig.envVars } : {}),
      });
      const accountSwitched = currentAccountId !== undefined && currentAccountId !== state.accountId;
      const scopeSwitched = postOpenScopeRes.ok
        && preLaunchScopeRes.ok
        && postOpenScopeRes.scope !== state.sessionScope;
      if (accountSwitched || scopeSwitched) host.pendingAccountRollover.add(agentId);
      else if (currentAccountId !== undefined || postOpenScopeRes.ok) host.pendingAccountRollover.delete(agentId);
    }
    host.appliedRuntimeConfigs.set(agentId, runtimeConfig);
    const latestRuntimeConfig = host.runtimeConfigs.get(agentId);
    if (
      latestRuntimeConfig
      && (latestRuntimeConfig.runtimeConfigRevision ?? 0) > (runtimeConfig.runtimeConfigRevision ?? 0)
    ) {
      host.pendingRuntimeConfigUpdates.set(agentId, latestRuntimeConfig);
    } else if (
      (host.pendingRuntimeConfigUpdates.get(agentId)?.runtimeConfigRevision ?? -1)
      <= (runtimeConfig.runtimeConfigRevision ?? 0)
    ) {
      host.pendingRuntimeConfigUpdates.delete(agentId);
    }
    host.dispatch({
      type: "attach_session",
      agentId,
      sessionInstanceId: session.sessionInstanceId,
      nowMs: host.now(),
      turnSilence: workload?.turnSilenceOverride ?? session.snapshot().diagnostics?.turnSilence,
    }, state);
    previousOwner?.pendingDeliverySpans.clear();
    const startAttachedSession = (
      launchMsg: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> },
      deferOpenTurn = false,
    ) => {
      state.started = true;
      state.preopened = false;
      const startedSpan = deferOpenTurn ? null : host.openTurn(state);
      const commandId = launchMsg.id!;
      host.beginPendingDelivery(state, commandId, launchMsg, "idle", startedSpan, false);
      let startResult: Promise<DeliveryReceipt>;
      try {
        startResult = session.start(launchMsg.preparedInput);
        host.markPendingDeliveryObserved(state, commandId);
      } catch (error) {
        const rejectUnread = host.takeUnreadRejecter(agentId, state, commandId);
        host.settlePendingDelivery(state, commandId);
        host.closeTurn(state, startedSpan ?? state.activeSpan, { event: "turn_abort", abortCause: "start_threw" });
        rejectUnread?.(false);
        throw error;
      }
      void startResult.then((receipt) => {
        if (host.sessions.get(agentId) !== session || state.torndown || state.superseded
          || host.activeSpawnState.get(agentId) !== state) return;
        if (receipt?.status === "skipped") {
          host.clearCommandHooks(state, commandId);
          state.terminationSemantics = "idle_stop";
          state.suppressExitLog = true;
          state.hasReportedSpawnFailure = true;
          void notifyMainSessionBoundary(host, agentId, { locallyStopped: "stop" });
          void host.stopManagedSession(lifecycle);
          return;
        }
        if (receipt?.status === "rejected") {
          const reason = receipt.error?.code ?? receipt.reason;
          if (tryArmResetRequiredRecovery(reason, receipt.error?.message)) {
            void host.stopManagedSession(lifecycle);
            return;
          }
          const rejectUnread = host.takeUnreadRejecter(agentId, state, commandId);
          host.settlePendingDelivery(state, commandId);
          rejectUnread?.(false);
          reportSpawnFailure(reason, { message: receipt.error?.message, details: receipt.error?.details });
          void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
          return;
        }
        if (host.shuttingDown) return;
        const driverState = session.snapshot().state;
        if (host.state.agents[agentId]?.status !== "starting" || driverState === "stopping" || driverState === "closed") return;
        try {
          host.dispatch({ type: "spawned", agentId, nowMs: host.now() }, state);
        } catch (error) {
          host.emitErrorAudit(agentId, "runtime", "send_failed", String(error));
          void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
          return;
        }
        if (state.hasEstablished || state.hasReportedSpawnFailure) return;
        state.handshakeTimer = setTimeout(() => {
          state.handshakeTimer = null;
          if (state.hasEstablished || state.hasReportedSpawnFailure || state.torndown) return;
          if (host.sessions.get(agentId) !== session) return;
          reportSpawnFailure("handshake_timeout", {
            scope: "handshake_timeout",
            message: `No response ${Math.round(host.opts.handshakeTimeoutMs / 1000)}s after launch — the runtime may be misconfigured (e.g. an invalid model).`,
          });
          state.suppressExitLog = true;
          void session.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS });
        }, host.opts.handshakeTimeoutMs);
      }).catch((error: unknown) => {
        if (host.sessions.get(agentId) !== session || state.torndown || state.superseded
          || host.activeSpawnState.get(agentId) !== state) return;
        const code = (error as { code?: string } | undefined)?.code ?? "spawn_threw";
        const message = error instanceof Error ? error.message : String(error);
        if (tryArmResetRequiredRecovery(String(code), message)) {
          void host.stopManagedSession(lifecycle);
          return;
        }
        const rejectUnread = host.takeUnreadRejecter(agentId, state, commandId);
        host.settlePendingDelivery(state, commandId);
        host.closeTurn(state, startedSpan ?? state.activeSpan, { event: "turn_abort", abortCause: "start_rejected" });
        rejectUnread?.(false);
        const resetsAt = typeof (error as { resetsAt?: unknown } | undefined)?.resetsAt === "string"
          ? (error as { resetsAt: string }).resetsAt
          : undefined;
        reportSpawnFailure(String(code), { message, ...(resetsAt ? { details: { resetsAt } } : {}) });
        void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      });
    };
    const abortIfBlocked = (
      initialMsg: AgentMsg,
      prepared?: Awaited<ReturnType<typeof host.runUnreadPreparation>>,
    ) => {
      if (state.torndown || state.superseded || host.activeSpawnState.get(agentId) !== state
        || host.sessions.get(agentId) !== session || host.shuttingDown) {
        if (prepared?.kind === "deliver") {
          try {
            (prepared.onRejected ?? prepared.onReturned)?.(false);
          } catch {}
        }
        host.notifyUnreadDropped(agentId, initialMsg.unreadLaunchId);
        void host.stopManagedSession(lifecycle);
        return true;
      }
      if (!hasAccountError && host.pendingAccountRollover.delete(agentId)) {
        abortUnreadForAccountRollover(host, agentId, session, initialMsg.unreadLaunchId, prepared);
        return true;
      }
      return false;
    };
    const launchInitial = (
      initialMsg: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> }, extraPending?: AgentMsg[],
    ) => {
      state.launchMsg = initialMsg;
      if (extraPending?.length) host.dispatch({ type: "queue_delivery", agentId, messages: extraPending });
      if (!hasAccountError && host.pendingAccountRollover.delete(agentId)) {
        if (initialMsg.includeWakeFooter) {
          abortUnreadForAccountRollover(host, agentId, session, initialMsg.unreadLaunchId);
        } else {
          if (!initialMsg.ephemeral) host.dispatch({ type: "queue_delivery", agentId, messages: [initialMsg] });
          void host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
        }
        return;
      }
      if (!hasUnreadPrep || !initialMsg.includeWakeFooter) {
        startAttachedSession(initialMsg);
        return;
      }
      if (supportsBatch) {
        state.pendingUnreadMessages.set(initialMsg.id!, initialMsg);
        startAttachedSession(initialMsg, true);
        return;
      }
      host.enqueueDeliveryStep(agentId, async () => {
        if (abortIfBlocked(initialMsg)) return;
        const prepared = await host.runUnreadPreparation(agentId, initialMsg, { delivery: "prompt", preSpawn: true });
        if (abortIfBlocked(initialMsg, prepared)) return;
        if (prepared.kind === "skip") {
          state.terminationSemantics = "idle_stop";
          state.suppressExitLog = true;
          state.hasReportedSpawnFailure = true;
          void notifyMainSessionBoundary(host, agentId, { locallyStopped: "stop" });
          void host.stopManagedSession(lifecycle);
          try { prepared.onSkipped?.(); } catch {}
          return;
        }
        const finalFirst = host.prepareDelivery({
          ...initialMsg, id: initialMsg.id!, text: prepared.text,
          includeWakeFooter: prepared.includeWakeFooter, preparedInput: undefined,
        }, agentId);
        try {
          host.registerPreparedUnreadHooks(state, initialMsg.id!, initialMsg.unreadLaunchId, prepared);
          startAttachedSession(finalFirst);
        } catch (error) {
          reportSpawnFailure(
            String((error as { code?: string } | undefined)?.code ?? "spawn_threw"),
            { message: String(error) },
          );
          void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        }
      });
    };
    if (preopen) {
      preopenedStarters.set(state, launchInitial);
      return;
    }
    launchInitial(first!);
  };

  let created: ReturnType<SessionFactory>;
  try {
    created = sessionFactory!({
      agentId,
      ctx,
      runtimeConfig,
      ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
    });
  } catch (error) {
    if (host.activeSpawnState.get(agentId) === state) host.activeSpawnState.delete(agentId);
    throw abortSyncSpawn(error);
  }
  if (pending.length > 0) host.dispatch({ type: "queue_delivery", agentId, messages: pending });
  if (created && typeof (created as Promise<DaemonAgentSession>).then === "function") {
    let agentSpawns = host.pendingSpawns.get(agentId);
    if (!agentSpawns) {
      agentSpawns = new Set();
      host.pendingSpawns.set(agentId, agentSpawns);
    }
    const spawnSlot: { pending?: Promise<void> } = {};
    const clearPendingSpawn = () => {
      if (!spawnSlot.pending) return;
      agentSpawns.delete(spawnSlot.pending);
      if (agentSpawns.size === 0 && host.pendingSpawns.get(agentId) === agentSpawns) {
        host.pendingSpawns.delete(agentId);
      }
    };
    const factory = Promise.resolve(created).then(attach).catch((error) => {
      clearPendingSpawn();
      failedOpen(error);
      if (!isClone || preopen) throw error;
    });
    const pendingFactory = factory.then(() => state.pendingStop, () => undefined);
    spawnSlot.pending = pendingFactory;
    state.pendingFactory = pendingFactory;
    agentSpawns.add(pendingFactory);
    void pendingFactory
      .finally(clearPendingSpawn)
      .catch(() => {});
    host.sessionFactories.add(factory);
    void factory.then(
      () => host.sessionFactories.delete(factory),
      () => {
        if (isClone && !host.shuttingDown) host.sessionFactories.delete(factory);
      },
    );
    if (!preopen) void factory.catch(() => {});
    return factory;
  } else {
    try {
      attach(created as DaemonAgentSession);
    } catch (error) {
      failedOpen(error);
      if (preopen) throw error;
    }
  }
}
