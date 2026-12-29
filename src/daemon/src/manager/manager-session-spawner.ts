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
import { abortUnreadForAccountRollover } from "./manager-delivery-pipeline.js";
import { isSessionAccountMismatch } from "./manager-runtime-config.js";
import {
  hasCustomEndpointProvider,
  pinLaunchAccountEnv,
  tryActiveAccountId,
} from "../accounts/account-env.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { buildCliSystemPrompt } from "../drivers/system-prompt.js";

export function spawnAgentSession(
  host: ManagerRuntimeHost,
  agentId: string,
  messages: AgentMsg[],
  resumeSessionId: string | null,
): void {
  if (host.shuttingDown) return;
  const [initial, ...pending] = messages;
  if (!initial) throw new Error(`AgentProcessManager: spawn for ${agentId} has no command`);
  const abortSyncSpawn = (err: unknown): never => {
    host.liveBackendIds.delete(agentId);
    for (const msg of messages) {
      if (msg.includeWakeFooter) host.notifyUnreadDropped(agentId, msg.unreadLaunchId);
    }
    host.dispatch({ type: "exit", agentId, spawnFailureReason: "spawn_threw", stripInboxUnread: true });
    throw err;
  };
  const first = host.prepareDelivery(initial);
  const prompt = host.withFooter(first.text, first.includeWakeFooter);
  let driver: ReturnType<ManagerRuntimeOpts["driverFor"]>;
  let base: ReturnType<ManagerRuntimeOpts["baseContextFor"]>;
  const sessionFactory = host.opts.sessionFactory;
  try {
    driver = host.opts.driverFor(agentId, host.runtimeConfigs.get(agentId));
    host.liveBackendIds.set(agentId, driver.id);
    base = host.opts.baseContextFor(agentId);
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
  const timelineResolution = host.opts.timeline?.resolveResumeSession?.(agentId, provider);
  const timelineSessionId = timelineResolution?.kind === "session"
    ? timelineResolution.sessionId
    : timelineResolution === undefined
      ? host.opts.timeline?.resumeSessionId(agentId, provider)
      : null;
  const candidateSessionId =
    resumeSessionId ??
    host.resumeSessions.get(agentId) ??
    timelineSessionId ??
    base.config?.sessionId;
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
  const blockedByAccountMismatch = timelineResolution !== undefined
    && candidateSessionId !== undefined
    && isSessionAccountMismatch(
      timelineResolution.sessionOwner,
      candidateSessionId,
      launchAccountId,
      launchSessionScope,
    );
  if (blockedByAccountMismatch) host.resumeSessions.delete(agentId);
  const sessionId = blockedByBarrier || blockedByExactFence || blockedByAccountMismatch
    ? undefined
    : candidateSessionId;
  const stalledSessionIdAtLaunch = timelineResolution !== undefined
    && (timelineResolution.kind === "session" || timelineResolution.kind === "none")
    && timelineResolution.stalledSessionId === sessionId
    ? timelineResolution.stalledSessionId
    : null;
  const description = runtimeConfig.instruction ?? base.config?.description ?? runtimeConfig.agentName;
  const agentName = runtimeConfig.agentName ?? base.config?.agentName;
  const agentHandle = runtimeConfig.agentHandle ?? base.config?.agentHandle;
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
    ...(pinnedAccount.resolveAccountEnv ? { resolveAccountEnv: pinnedAccount.resolveAccountEnv } : {}),
    credentialProxy: base.credentialProxy ?? host.opts.credentialProxy,
    launchId: host.launchIds.get(agentId) ?? base.launchId,
    config,
  };
  const state: ActiveSpawnState = {
    agentId,
    session: null,
    sessionInstanceId: null,
    hasEstablished: false,
    hasReportedSpawnFailure: false,
    suppressExitLog: false,
    handshakeTimer: null,
    torndown: false,
    superseded: false,
    discardEvents: false,
    stalledSessionIdAtLaunch,
    accountId: launchAccountId,
    ...(launchSessionScope !== undefined ? { sessionScope: launchSessionScope } : {}),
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
    turnStartedAtMs: null,
    turnTtftRecorded: false,
    launchIdSnapshot: typeof ctx.launchId === "string" && ctx.launchId.length > 0 ? ctx.launchId : null,
    initialUnreadLaunchId: first.includeWakeFooter && first.unreadLaunchId ? first.unreadLaunchId : null,
    nextTurnOrdinal: 1,
    activeSpan: null,
    timelineTurnOwner: null,
    pendingDeliverySpans: new Map(),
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

  const { reportSpawnFailure, teardown, onEvent, failedOpen, prepareDeliveryBatch } =
    createSessionLifecycleHandlers(host, {
      agentId,
      driverId: driver.id,
      state,
      first,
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
    const lifecycle: ManagedSessionLifecycle = { session, done };
    host.sessionLifecycles.set(session, lifecycle);
    void done
      .finally(() => {
        if (!host.shuttingDown) host.sessionLifecycles.delete(session);
      })
      .catch(() => {});
    if (state.torndown || state.superseded || host.activeSpawnState.get(agentId) !== state || host.shuttingDown) {
      const stopDone = host.stopManagedSession(lifecycle);
      state.pendingStop = stopDone;
      void stopDone.catch(() => {});
      return;
    }
    host.sessions.set(agentId, session);
    if (!hasAccountError) {
      const currentAccountId = tryActiveAccountId(host.opts.activeAccountIdFor, driver.id, hasCustomEndpoint);
      if (currentAccountId !== undefined) {
        if (currentAccountId === state.accountId) host.pendingAccountRollover.delete(agentId);
        else host.pendingAccountRollover.add(agentId);
      }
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
      turnSilence: session.snapshot().diagnostics?.turnSilence,
    }, state);
    previousOwner?.pendingDeliverySpans.clear();
    if (!hasAccountError && host.pendingAccountRollover.delete(agentId)) {
      if (first.includeWakeFooter) {
        abortUnreadForAccountRollover(host, agentId, session, first.unreadLaunchId);
      } else {
        if (!first.ephemeral) host.dispatch({ type: "queue_delivery", agentId, messages: [first] });
        void host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
      }
      return;
    }
    const startAttachedSession = (
      launchMsg: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> },
      deferOpenTurn = false,
    ) => {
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
          host.opts.onAgentLocallyStopped?.({ agentId, reason: "stop" });
          void host.stopManagedSession(lifecycle);
          return;
        }
        if (receipt?.status === "rejected") {
          const rejectUnread = host.takeUnreadRejecter(agentId, state, commandId);
          host.settlePendingDelivery(state, commandId);
          const reason = receipt.error?.code ?? receipt.reason;
          const canRecoverResetRequired =
            reason === "reset_required"
            && sessionId !== undefined
            && !state.hasEstablished
            && !host.shuttingDown
            && (host.opts.timeline !== undefined || base.config?.sessionId !== sessionId);
          if (canRecoverResetRequired) {
            const fenced = !host.opts.timeline
              || host.opts.timeline.forgetSession(agentId, "stall_recovery", sessionId);
            if (fenced) {
              host.log.warn("stale session rejected with reset_required; retrying once with fresh session", {
                agentId,
                runtime: driver.id,
                sessionId,
              });
              host.closeTurn(state, startedSpan ?? state.activeSpan, {
                event: "turn_abort",
                abortCause: "start_rejected",
              });
              state.suppressExitLog = true;
              state.hasReportedSpawnFailure = true;
              if (first.includeWakeFooter) {
                if (rejectUnread) rejectUnread(true);
                else host.notifyUnreadDropped(agentId, first.unreadLaunchId, true);
              } else if (!first.ephemeral) {
                host.dispatch({ type: "queue_delivery", agentId, messages: [first] });
              }
              void host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
              return;
            }
          }
          rejectUnread?.(false);
          reportSpawnFailure(reason, { message: receipt.error?.message });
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
        const rejectUnread = host.takeUnreadRejecter(agentId, state, commandId);
        host.settlePendingDelivery(state, commandId);
        host.closeTurn(state, startedSpan ?? state.activeSpan, { event: "turn_abort", abortCause: "start_rejected" });
        rejectUnread?.(false);
        const code = (error as { code?: string } | undefined)?.code ?? "spawn_threw";
        reportSpawnFailure(String(code), { message: String(error) });
        void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      });
    };
    if (host.opts.prepareUnreadDelivery && first.includeWakeFooter) {
      if (host.opts.sessionSupportsBatchPreparation) {
        state.pendingUnreadMessages.set(first.id!, first);
        startAttachedSession(first, true);
        return;
      }
      host.enqueueDeliveryStep(agentId, async () => {
        const isStaleOrClosed = () => (
          state.torndown
          || state.superseded
          || host.activeSpawnState.get(agentId) !== state
          || host.sessions.get(agentId) !== session
          || host.shuttingDown
        );
        if (isStaleOrClosed()) {
          host.notifyUnreadDropped(agentId, first.unreadLaunchId);
          void host.stopManagedSession(lifecycle);
          return;
        }
        if (!hasAccountError && host.pendingAccountRollover.delete(agentId)) {
          abortUnreadForAccountRollover(host, agentId, session, first.unreadLaunchId);
          return;
        }
        const prepared = await host.runUnreadPreparation(agentId, first, { delivery: "prompt" });
        if (isStaleOrClosed()) {
          host.notifyUnreadDropped(agentId, first.unreadLaunchId);
          void host.stopManagedSession(lifecycle);
          return;
        }
        if (!hasAccountError && host.pendingAccountRollover.delete(agentId)) {
          abortUnreadForAccountRollover(host, agentId, session, first.unreadLaunchId, prepared);
          return;
        }
        if (prepared.kind === "skip") {
          state.terminationSemantics = "idle_stop";
          state.suppressExitLog = true;
          state.hasReportedSpawnFailure = true;
          host.opts.onAgentLocallyStopped?.({ agentId, reason: "stop" });
          void host.stopManagedSession(lifecycle);
          try { prepared.onSkipped?.(); } catch {}
          return;
        }
        const finalFirst = host.prepareDelivery({
          ...first,
          id: first.id!,
          text: prepared.text,
          includeWakeFooter: prepared.includeWakeFooter,
          preparedInput: undefined,
        });
        try {
          host.registerPreparedUnreadHooks(state, first.id!, first.unreadLaunchId, prepared);
          startAttachedSession(finalFirst);
        } catch (error) {
          const code = (error as { code?: string } | undefined)?.code ?? "spawn_threw";
          reportSpawnFailure(String(code), { message: String(error) });
          void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        }
      });
      return;
    }
    startAttachedSession(first);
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
    const factory = Promise.resolve(created).then(attach).catch((error) => {
      failedOpen(error);
      throw error;
    });
    state.pendingFactory = factory.then(() => state.pendingStop, () => undefined);
    void state.pendingFactory.catch(() => {});
    host.sessionFactories.add(factory);
    void factory.then(() => host.sessionFactories.delete(factory), () => {});
  } else {
    try {
      attach(created as DaemonAgentSession);
    } catch (error) {
      failedOpen(error);
    }
  }
}
