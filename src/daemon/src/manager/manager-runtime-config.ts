import { randomUUID } from "node:crypto";
import type { RuntimeSettingsUpdate, RuntimeSettingsUpdateResult } from "@alook/agent-driver";
import { interruptedTurnMessage, type AgentState } from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import { executeSessionReset, stopOrDeliverFreshSession } from "./manager-session-reset.js";
import {
  SESSION_STOP_GRACE_MS,
  type ActiveSpawnState,
  type DaemonAgentSession,
  type ManagedSessionLifecycle,
  type RolloverBackendSessionsOptions,
  type RuntimeConfigUpdateResult,
} from "./manager-trace-types.js";
import {
  emitMainBotAuditEvent,
  emitWorkloadTurnEnded,
  isCloneWorkload,
  notifyMainSessionBoundary,
  publishWorkloadActivity,
} from "./manager-trace-recorder.js";
import {
  clearRolloverTimer,
  isSessionAccountMismatch,
  scheduleRolloverTimer,
  tryActiveAccountId,
  tryActiveSessionScope,
} from "../accounts/account-env.js";
import { runtimeModelName, sanitizeRemoteRuntimeConfig, type RuntimeConfig } from "../runtime-config.js";

export function canConvergeRuntimeConfigNow(agent: AgentState | undefined, owner?: ActiveSpawnState): boolean {
  if (!agent || agent.resetting) return false;
  if (agent.status === "idle" && owner?.preopened && !owner.started) return true;
  if (agent.status !== "running") return false;
  return !agent.turnActive
    && agent.sessionActivity?.status !== "running"
    && agent.execution.lease.state !== "active"
    && agent.execution.lease.state !== "suspect_active"
    && agent.pendingAdmissions.length === 0;
}

export async function updateRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  rawConfig: RuntimeConfig,
): Promise<RuntimeConfigUpdateResult> {
  if (host.shuttingDown) throw new Error("Agent manager is shutting down");
  const config = sanitizeRemoteRuntimeConfig(rawConfig);
  const accepted = acceptRuntimeConfig(host, agentId, config);
  if (accepted === "stale" || accepted === "idempotent") return accepted;
  const session = host.sessions.get(agentId);
  if (!session) {
    if (host.activeSpawnState.has(agentId)) return "deferred";
    host.pendingRuntimeConfigUpdates.delete(agentId);
    return "saved_for_start";
  }
  const agent = host.state.agents[agentId];
  if (!canConvergeRuntimeConfigNow(agent, host.activeSpawnState.get(agentId))) return "deferred";
  return host.convergeRuntimeConfig(agentId);
}

export function acceptRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  config: RuntimeConfig,
): "accepted" | "stale" | "idempotent" {
  const desired = host.runtimeConfigs.get(agentId);
  const revision = config.runtimeConfigRevision ?? 0;
  const desiredRevision = desired?.runtimeConfigRevision ?? 0;
  if (desired && revision < desiredRevision) return "stale";
  if (desired && revision === desiredRevision) {
    if (runtimeConfigTuple(desired) !== runtimeConfigTuple(config)) {
      throw new Error(`Conflicting runtime config for ${agentId} at revision ${revision}`);
    }
    host.runtimeConfigs.set(agentId, config);
    return "idempotent";
  }
  host.runtimeConfigs.set(agentId, config);
  host.pendingRuntimeConfigUpdates.set(agentId, config);
  return "accepted";
}

function runtimeConfigTuple(config: RuntimeConfig): string {
  return JSON.stringify({
    version: config.version,
    runtime: config.runtime,
    model: config.model,
    mode: config.mode,
    reasoningEffort: config.reasoningEffort ?? null,
    provider: config.provider ?? null,
    command: config.command ?? null,
    disallowedTools: config.disallowedTools ?? null,
    envVars: config.envVars ?? null,
  });
}

function runtimeBaseLaunchTuple(config: RuntimeConfig): string {
  return JSON.stringify({
    version: config.version,
    runtime: config.runtime,
    mode: config.mode,
    provider: config.provider ?? null,
    command: config.command ?? null,
    disallowedTools: config.disallowedTools ?? null,
    envVars: config.envVars ?? null,
  });
}

export async function convergeRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  restartOnFailure = true,
): Promise<RuntimeConfigUpdateResult> {
  if (host.runtimeConfigApplyRunning.has(agentId)) return "deferred";
  const session = host.sessions.get(agentId);
  if (!session) return "saved_for_start";
  host.runtimeConfigApplyRunning.add(agentId);
  try {
    const isAborted = () =>
      host.shuttingDown || host.sessions.get(agentId) !== session || host.state.agents[agentId]?.resetting === true;
    const restartIfAllowed = async () => {
      if (!restartOnFailure) return;
      const forgetSession = host.pendingAccountRollover.delete(agentId);
      await host.restartForRuntimeConfig(agentId, session, forgetSession ? { forgetSession: true } : undefined);
    };
    while (!host.shuttingDown && host.sessions.get(agentId) === session) {
      if (host.pendingAccountRollover.has(agentId)) {
        const owner = host.activeSpawnState.get(agentId);
        if (owner && isCloneBackOnActiveAccount(host, agentId, owner)) {
          host.pendingAccountRollover.delete(agentId);
          clearAccountRolloverTimer(host, agentId);
          if (!host.pendingRuntimeConfigUpdates.has(agentId)) {
            host.dispatch({ type: "runtime_config_applied", agentId });
            return "idempotent";
          }
        } else {
          await restartIfAllowed();
          return "saved_for_start";
        }
      }
      const desired = host.pendingRuntimeConfigUpdates.get(agentId) ?? host.runtimeConfigs.get(agentId);
      if (!desired) {
        if ((host.state.agents[agentId]?.inbox.length ?? 0) > 0) {
          host.dispatch({ type: "runtime_config_applied", agentId });
        }
        return "idempotent";
      }
      const desiredRevision = desired.runtimeConfigRevision ?? 0;
      const applied = host.appliedRuntimeConfigs.get(agentId);
      const appliedRevision = applied?.runtimeConfigRevision ?? -1;
      if (applied && desiredRevision <= appliedRevision) {
        host.pendingRuntimeConfigUpdates.delete(agentId);
        if ((host.state.agents[agentId]?.inbox.length ?? 0) > 0) {
          host.dispatch({ type: "runtime_config_applied", agentId });
        }
        return desiredRevision === appliedRevision ? "idempotent" : "stale";
      }
      const modelChanged = Boolean(applied) && JSON.stringify(applied!.model) !== JSON.stringify(desired.model);
      const effortChanged = Boolean(applied)
        && (applied!.reasoningEffort ?? null) !== (desired.reasoningEffort ?? null);
      const isUnstartedPreopen = Boolean(
        host.activeSpawnState.get(agentId)?.preopened && !host.activeSpawnState.get(agentId)?.started,
      );
      const canApplyNatively = !isUnstartedPreopen
        && applied
        && runtimeBaseLaunchTuple(applied) === runtimeBaseLaunchTuple(desired)
        && typeof session.updateSettings === "function"
        && (!modelChanged || !effortChanged);
      let result: RuntimeSettingsUpdateResult = { status: "unsupported" };
      if (canApplyNatively) {
        const settingsUpdate: RuntimeSettingsUpdate = modelChanged
          ? { reasoningEffort: desired.reasoningEffort ?? null, model: runtimeModelName(desired) ?? null }
          : { reasoningEffort: desired.reasoningEffort ?? null };
        try {
          result = await session.updateSettings!(settingsUpdate);
          if (isAborted()) return "saved_for_start";
        } catch (error) {
          if (isAborted()) return "saved_for_start";
          host.log.warn("runtime config live apply threw; restarting at safe boundary", {
            agentId,
            revision: desiredRevision,
            error: String(error),
          });
          await restartIfAllowed();
          return "saved_for_start";
        }
      }
      if (result.status !== "applied" && result.status !== "acknowledged") {
        host.log.warn("runtime config live apply unavailable; restarting at safe boundary", {
          agentId,
          revision: desiredRevision,
          status: result.status,
          code: result.error?.code,
        });
        await restartIfAllowed();
        return "saved_for_start";
      }
      host.appliedRuntimeConfigs.set(agentId, desired);
      if ((host.pendingRuntimeConfigUpdates.get(agentId)?.runtimeConfigRevision ?? -1) === desiredRevision) {
        host.pendingRuntimeConfigUpdates.delete(agentId);
      }
      if (host.pendingAccountRollover.has(agentId)) continue;
      const latestRevision = host.runtimeConfigs.get(agentId)?.runtimeConfigRevision ?? 0;
      if (latestRevision <= desiredRevision) {
        host.dispatch({ type: "runtime_config_applied", agentId });
        return result.status;
      }
    }
    return "saved_for_start";
  } finally {
    host.runtimeConfigApplyRunning.delete(agentId);
  }
}

export function hasPendingBoundaryUpdate(host: ManagerRuntimeHost, agentId: string): boolean {
  return host.pendingRuntimeConfigUpdates.has(agentId) || host.pendingAccountRollover.has(agentId);
}

export function clearAccountRolloverTimer(host: ManagerRuntimeHost, agentId: string): void {
  const armed = host.accountRolloverTimers.get(agentId);
  if (!armed) return;
  clearRolloverTimer(armed);
  host.accountRolloverTimers.delete(agentId);
}

export function clearAllAccountRolloverTimers(host: ManagerRuntimeHost): void {
  for (const armed of host.accountRolloverTimers.values()) clearRolloverTimer(armed);
  host.accountRolloverTimers.clear();
}

function releasePendingUnreadForRollover(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
): boolean {
  const owner = host.activeSpawnState.get(agentId);
  if (!owner || owner.session !== session) return false;
  let released = false;
  for (const commandId of [...owner.pendingDeliverySpans.keys()]) {
    const unreadHook = owner.unreadHooks.get(commandId);
    const pendingUnread = owner.pendingUnreadMessages.get(commandId);
    const inputDelivery = owner.inputDeliveries.get(commandId);
    if (!unreadHook && !pendingUnread && !inputDelivery?.includeWakeFooter) continue;
    const launchId = unreadHook?.launchId
      ?? pendingUnread?.unreadLaunchId
      ?? inputDelivery?.unreadLaunchId;
    host.clearCommandHooks(owner, commandId);
    const cb = unreadHook?.onReturned ?? unreadHook?.onRejected;
    if (cb) {
      try { cb(true); } catch {}
    } else {
      host.notifyUnreadDropped(agentId, launchId, true);
    }
    released = true;
  }
  return released;
}

export function enqueueAccountSwitchRecoveryIfIdle(
  host: ManagerRuntimeHost,
  agentId: string,
  hasQueuedAlready = false,
): void {
  const agent = host.state.agents[agentId];
  if (!agent || agent.recoveryAttempted) return;
  const hasQueued = hasQueuedAlready
    || agent.inbox.some((m) => !m.ephemeral)
    || agent.pendingAdmissions.some((entry) => entry.requeueOnFailure)
    || Boolean(host.workloads.get(agentId)?.hasPendingUnread?.());
  if (!hasQueued) {
    host.enqueueRewake(agentId, interruptedTurnMessage(agentId, "account_switch", host.now()));
  }
}

export function isCloneBackOnActiveAccount(
  host: ManagerRuntimeHost, agentId: string, owner: ActiveSpawnState,
): boolean {
  const backendId = host.liveBackendIds.get(agentId);
  if (host.workloads.get(agentId)?.kind !== "clone" || !backendId
    || (!host.opts.activeAccountIdFor && !host.opts.activeSessionScopeFor)) return false;
  const hasCustom = Boolean(owner.hasCustomEndpoint);
  const currentAccountId = tryActiveAccountId(host.opts.activeAccountIdFor, backendId, hasCustom);
  const scopeRes = tryActiveSessionScope(host.opts.activeSessionScopeFor, backendId, {
    hasCustomEndpoint: hasCustom, ...(owner.userEnv ? { userEnv: owner.userEnv } : {}),
  });
  const effectiveAccount = currentAccountId !== undefined ? currentAccountId : owner.accountId;
  const effectiveScope = scopeRes.ok ? scopeRes.scope : owner.sessionScope;
  return (currentAccountId === undefined && !scopeRes.ok)
    || !isSessionAccountMismatch(owner, "live", effectiveAccount, effectiveScope);
}

function forceAccountRollover(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
): void {
  clearAccountRolloverTimer(host, agentId);
  if (
    host.shuttingDown
    || !host.pendingAccountRollover.has(agentId)
    || host.sessions.get(agentId) !== session
  ) {
    return;
  }
  const owner = host.activeSpawnState.get(agentId);
  const driverState = session.snapshot().state;
  if (
    !owner
    || owner.session !== session
    || owner.torndown
    || owner.superseded
    || owner.terminationSemantics !== null
    || driverState === "stopping"
    || driverState === "closed"
  ) {
    host.pendingAccountRollover.delete(agentId);
    return;
  }
  const agent = host.state.agents[agentId];
  if (!agent || agent.resetting) return;
  host.pendingAccountRollover.delete(agentId);
  if (isCloneBackOnActiveAccount(host, agentId, owner)) return;
  const hadActiveWork = agent.turnActive || agent.status === "starting" || agent.sessionActivity?.status === "running";
  const releasedUnread =
    releasePendingUnreadForRollover(host, agentId, session)
    || (!owner.hasEstablished && owner.initialUnreadLaunchId !== null && owner.pendingDeliverySpans.size === 0);
  if (hadActiveWork) enqueueAccountSwitchRecoveryIfIdle(host, agentId, releasedUnread);
  void host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
}

export function scheduleBusyAccountRollover(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
  options?: RolloverBackendSessionsOptions,
): void {
  if (host.shuttingDown || host.sessions.get(agentId) !== session) return;
  const slot = scheduleRolloverTimer({
    existing: host.accountRolloverTimers.get(agentId),
    baseGraceMs: host.opts.accountRolloverGraceMs,
    nowMs: host.now(),
    options,
    onTimeout: () => forceAccountRollover(host, agentId, session),
    onInterrupt: typeof session.interrupt === "function"
      ? () => session.interrupt!({ requestId: randomUUID(), reason: "account_switch" })
      : undefined,
  });
  host.accountRolloverTimers.set(agentId, slot);
}

export async function restartForRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
  options?: { forgetSession?: boolean },
): Promise<void> {
  if (options?.forgetSession) {
    await executeSessionReset(host, { kind: "account_rollover", agentId, session });
    return;
  }
  if (host.sessions.get(agentId) !== session) return;
  clearAccountRolloverTimer(host, agentId);
  host.markResetting(agentId);
  await notifyMainSessionBoundary(host, agentId, {
    fenceTimeline: true,
    boundary: { preservePending: true },
    teardown: "runtime_config",
  });
  await host.stop(agentId, { expectedSession: session, skipTeardown: true });
}

export function prepareLocalReset(
  host: ManagerRuntimeHost,
  agentId: string,
  launchId: string,
  onResetPersisted?: () => void,
): () => Promise<void> {
  const owner = host.activeSpawnState.get(agentId);
  if (
    !owner
    || !host.runtimeConfigs.has(agentId)
    || owner.launchIdSnapshot !== launchId
    || owner.superseded
    || owner.terminationSemantics !== null
    || host.shuttingDown
  ) {
    throw new Error("commit: the calling session is no longer current");
  }
  return async () => {
    if (
      host.activeSpawnState.get(agentId) !== owner
      || owner.launchIdSnapshot !== launchId
      || owner.superseded
      || owner.terminationSemantics !== null
      || host.shuttingDown
    ) {
      throw new Error("commit: the calling session was replaced; reset skipped");
    }
    const runtimeConfig = host.runtimeConfigs.get(agentId);
    if (!runtimeConfig) throw new Error("commit: runtime is no longer available");
    await host.resetSession(agentId, { runtimeConfig, launchId: randomUUID(), ...(onResetPersisted ? { onResetPersisted } : {}) });
  };
}

export async function switchModel(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt: string },
): Promise<void> {
  if (host.shuttingDown) throw new Error("Agent manager is shutting down");
  if (host.opts.onAgentTeardown) {
    await Promise.resolve(host.opts.onAgentTeardown(agentId, "model_switch")).catch(() => {});
  }
  host.opts.onSessionBoundaryReset?.(agentId, {
    preservePending: true,
    modelSwitched: true,
  });
  host.register(agentId, {
    runtimeConfig: opts.runtimeConfig,
    launchId: opts.launchId,
    applyRuntimeConfig: false,
  });
  host.opts.timeline?.fenceSession(agentId);
  await stopOrDeliverFreshSession(host, agentId, {
    abortCause: "model_switch",
    rewakeMsg: {
      id: `${opts.launchId}:model_switch:rewake`,
      text: opts.rewakePrompt,
    },
    discardEvents: false,
    awaitStop: true,
    onIdleSpawnError: (err) => {
      host.log.error("agent model switch idle-branch spawn threw synchronously", {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
      host.dispatch({ type: "exit", agentId });
      throw err;
    },
  });
}

export function releaseSpawnOwnerResources(
  host: ManagerRuntimeHost,
  agentId: string,
  owner: ActiveSpawnState,
  opts: { clearInputDeliveries?: boolean; clearAllMaps?: boolean; dropPendingUnread?: boolean } = {},
): void {
  if (owner.handshakeTimer) {
    clearTimeout(owner.handshakeTimer);
    owner.handshakeTimer = null;
  }
  owner.revokeLaunchVoucher?.();
  owner.revokeLaunchVoucher = undefined;
  if (opts.dropPendingUnread !== false) host.dropPendingUnreadForState(agentId, owner);
  owner.pendingUnreadMessages.clear();
  owner.unreadHooks.clear();
  if (opts.clearAllMaps !== false) {
    owner.pendingDeliverySpans.clear();
    if (opts.clearInputDeliveries) owner.inputDeliveries.clear();
    owner.acceptedCallbacks.clear();
    owner.pendingTimelineInboxPulls.clear();
    owner.retriedCommandIds.clear();
  }
}

export function clearActiveSpawnMaps(
  host: ManagerRuntimeHost,
  agentId: string,
  expectedOwner?: ActiveSpawnState,
): void {
  if (expectedOwner && host.activeSpawnState.get(agentId) !== expectedOwner) return;
  host.liveBackendIds.delete(agentId);
  host.appliedRuntimeConfigs.delete(agentId);
  host.activeSpawnState.delete(agentId);
  host.nonCleanEndMarker.delete(agentId);
  host.pendingAccountRollover.delete(agentId);
  clearAccountRolloverTimer(host, agentId);
}

export function clearAgentStateInHost(host: ManagerRuntimeHost, agentId: string): void {
  if (agentId in host.state.agents) {
    const { [agentId]: _removed, ...restAgents } = host.state.agents;
    host.state = {
      ...host.state,
      agents: restAgents,
      activeDailyReset: host.state.activeDailyReset?.agentId === agentId
        ? null
        : host.state.activeDailyReset,
    };
  }
  host.runtimeConfigs.delete(agentId);
  host.pendingRuntimeConfigUpdates.delete(agentId);
  host.resumeSessions.delete(agentId);
  host.launchIds.delete(agentId);
  host.liveSessions.delete(agentId);
  host.publishedAgentActivity.delete(agentId);
  clearActiveSpawnMaps(host, agentId);
}

export function extractStrippedInboxUnread(host: ManagerRuntimeHost, agentId: string): string[] {
  return (host.state.agents[agentId]?.inbox ?? [])
    .filter((m) => m.includeWakeFooter && m.unreadLaunchId)
    .map((m) => m.unreadLaunchId!);
}

async function awaitSessionStopCompletion(
  lifecycle: ManagedSessionLifecycle,
  throwOnStopFailure: boolean,
): Promise<void> {
  const receipt = await lifecycle.session.stop({ reason: "owner_request", forceAfterMs: SESSION_STOP_GRACE_MS });
  if (receipt?.status === "failed") {
    if (throwOnStopFailure) throw new Error("Agent session stop failed", { cause: receipt.error });
    return;
  }
  if (throwOnStopFailure) await lifecycle.done;
  else await lifecycle.done.catch(() => {});
}

async function stopAndAwaitAgentResources(
  lifecyclesToStop: readonly ManagedSessionLifecycle[],
  pendingSpawns: readonly Promise<void>[],
  opts: { awaitPendingSpawn: boolean; throwOnStopFailure: boolean },
): Promise<void> {
  const work: Promise<void>[] = [];
  for (const lifecycle of lifecyclesToStop) {
    work.push(awaitSessionStopCompletion(lifecycle, opts.throwOnStopFailure));
  }
  if (opts.awaitPendingSpawn) {
    for (const pending of pendingSpawns) {
      work.push(opts.throwOnStopFailure ? pending : pending.catch(() => {}));
    }
  }
  if (work.length === 0) return;
  const results = await Promise.allSettled(work);
  if (!opts.throwOnStopFailure) return;
  const failures = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => r.reason);
  if (failures.length > 0) {
    throw failures.length === 1 ? failures[0] : new AggregateError(failures, "Agent stop failed");
  }
}

export async function stopAgent(
  host: ManagerRuntimeHost,
  agentId: string,
  opts?: {
    awaitPendingSpawn?: boolean;
    throwOnStopFailure?: boolean;
    clearAgentConfig?: boolean;
    expectedSession?: DaemonAgentSession;
    skipTeardown?: boolean;
    terminationSemantics?: "owner_request" | "idle_stop" | "lifecycle_reset";
  },
): Promise<void> {
  if (opts?.expectedSession && host.sessions.get(agentId) !== opts.expectedSession) return;
  const isClone = isCloneWorkload(host, agentId);
  const semantics = opts?.terminationSemantics ?? "owner_request";
  if (opts?.clearAgentConfig) {
    const capturedOwner = host.activeSpawnState.get(agentId);
    const capturedSession = host.sessions.get(agentId) ?? capturedOwner?.session ?? undefined;
    const lifecyclesToStop = [...host.sessionLifecycles.values()].filter((l) => l.agentId === agentId);
    const pendingSpawns = new Set<Promise<void>>(host.pendingSpawns.get(agentId));
    if (capturedOwner?.pendingFactory) pendingSpawns.add(capturedOwner.pendingFactory);
    const prevActivity = host.publishedAgentActivity.get(agentId);
    const backendId = host.liveBackendIds.get(agentId) ?? null;
    const wasBusy = Boolean(
      capturedOwner && !capturedOwner.turnEndRecorded
      && (capturedOwner.hadActiveTurnAtInterrupt || host.state.agents[agentId]?.turnActive
        || capturedOwner.turnStartedAtMs !== null),
    );
    if (capturedOwner) {
      capturedOwner.superseded = true;
      capturedOwner.discardEvents = true;
      capturedOwner.terminationSemantics = semantics;
    }
    const strippedInboxUnread = extractStrippedInboxUnread(host, agentId);
    if (capturedSession) {
      if (capturedOwner?.activeSpan) {
        host.closeTurn(capturedOwner, capturedOwner.activeSpan, {
          event: "turn_abort",
          abortCause: "requested_stop",
        });
      }
      if (host.sessions.get(agentId) === capturedSession) host.sessions.delete(agentId);
    } else if (capturedOwner && !capturedOwner.session && !capturedOwner.torndown) {
      capturedOwner.torndown = true;
    }
    if (capturedOwner) {
      releaseSpawnOwnerResources(host, agentId, capturedOwner, { clearInputDeliveries: true });
      if (
        !capturedOwner.session
        && capturedOwner.initialUnreadLaunchId
        && !strippedInboxUnread.includes(capturedOwner.initialUnreadLaunchId)
      ) {
        host.notifyUnreadDropped(agentId, capturedOwner.initialUnreadLaunchId, false);
      }
      host.activeSpawnState.delete(agentId);
    }
    for (const launchId of strippedInboxUnread) host.notifyUnreadDropped(agentId, launchId, true);
    if (wasBusy && capturedOwner) {
      capturedOwner.turnEndRecorded = true;
      const durationMs = capturedOwner.turnStartedAtMs !== null
        ? Math.max(0, host.now() - capturedOwner.turnStartedAtMs) : 0;
      const endReason = semantics === "lifecycle_reset" ? "lifecycle_reset" : "interrupted";
      emitWorkloadTurnEnded(host, agentId, {
        backendId,
        endReason,
        durationMs,
        ...(!host.shuttingDown ? { op: { outcome: "cancelled" } } : {}),
      });
    }
    clearAgentStateInHost(host, agentId);
    if (prevActivity && prevActivity !== "idle") {
      publishWorkloadActivity(host, agentId, prevActivity, "idle", {
        backendId, model: capturedOwner?.observedModel ?? capturedOwner?.configuredModel ?? null,
      });
    }
    await notifyMainSessionBoundary(host, agentId, {
      ...(capturedSession || capturedOwner ? { locallyStopped: "stop" } : {}),
      ...(!opts.skipTeardown ? { teardown: "stop" } : {}),
    });
    await stopAndAwaitAgentResources(lifecyclesToStop, [...pendingSpawns], {
      awaitPendingSpawn: Boolean(opts.awaitPendingSpawn),
      throwOnStopFailure: Boolean(opts.throwOnStopFailure),
    });
    return;
  }
  host.pendingAccountRollover.delete(agentId);
  clearAccountRolloverTimer(host, agentId);
  if (opts?.expectedSession && host.sessions.get(agentId) !== opts.expectedSession) return;
  const session = host.sessions.get(agentId);
  const owner = host.activeSpawnState.get(agentId);
  const stopReason = semantics === "idle_stop" ? "idle_timeout" : "owner_request";
  const runTeardown = () => (
    opts?.skipTeardown ? Promise.resolve() : notifyMainSessionBoundary(host, agentId, { teardown: "stop" })
  );
  const awaitMatchingLifecyclesAndSpawns = async (
    exclude?: DaemonAgentSession,
    extraPending?: Promise<void>,
  ) => {
    const lifecycles = isClone
      ? [...host.sessionLifecycles.values()].filter((lc) => lc.agentId === agentId && lc.session !== exclude)
      : [];
    const pendingSet = new Set<Promise<void>>();
    if (opts?.awaitPendingSpawn) {
      for (const p of host.pendingSpawns.get(agentId) ?? []) pendingSet.add(p);
      if (extraPending) pendingSet.add(extraPending);
    }
    if (lifecycles.length === 0 && pendingSet.size === 0) return;
    await stopAndAwaitAgentResources(lifecycles, [...pendingSet], {
      awaitPendingSpawn: Boolean(opts?.awaitPendingSpawn),
      throwOnStopFailure: Boolean(opts?.throwOnStopFailure),
    });
  };
  if (!session) {
    let extraPending: Promise<void> | undefined;
    if (owner && !owner.session && !owner.torndown) {
      owner.superseded = true;
      owner.torndown = true;
      owner.terminationSemantics = semantics;
      owner.revokeLaunchVoucher?.();
      owner.revokeLaunchVoucher = undefined;
      const strippedInboxUnread = extractStrippedInboxUnread(host, agentId);
      clearActiveSpawnMaps(host, agentId, owner);
      try {
        host.dispatch(
          { type: "exit", agentId, terminationSemantics: semantics, stripInboxUnread: true },
          owner,
        );
      } finally {
        if (owner.initialUnreadLaunchId && !strippedInboxUnread.includes(owner.initialUnreadLaunchId)) {
          host.notifyUnreadDropped(agentId, owner.initialUnreadLaunchId, false);
        }
        for (const launchId of strippedInboxUnread) host.notifyUnreadDropped(agentId, launchId, true);
      }
      extraPending = owner.pendingFactory;
    }
    await runTeardown();
    await awaitMatchingLifecyclesAndSpawns(undefined, extraPending);
    return;
  }
  if (owner) owner.terminationSemantics = semantics;
  host.abortCurrentTurn(agentId, "requested_stop");
  const lifecycle = host.sessionLifecycles.get(session);
  const receipt = await session.stop({ reason: stopReason, forceAfterMs: SESSION_STOP_GRACE_MS });
  if (!isClone) {
    if (opts?.throwOnStopFailure && receipt?.status === "failed") {
      throw new Error("Agent session stop failed", { cause: receipt.error });
    }
    if (host.sessions.get(agentId) === session) host.sessions.delete(agentId);
    await runTeardown();
    return;
  }
  if (host.sessions.get(agentId) === session) host.sessions.delete(agentId);
  const failures: unknown[] = [];
  if (opts?.throwOnStopFailure && receipt?.status === "failed") {
    failures.push(new Error("Agent session stop failed", { cause: receipt.error }));
  }
  const drainWork: Promise<void>[] = [awaitMatchingLifecyclesAndSpawns(session)];
  if (lifecycle) drainWork.push(lifecycle.done);
  const settled = await Promise.allSettled(drainWork);
  if (opts?.throwOnStopFailure) {
    for (const r of settled) {
      if (r.status === "rejected") failures.push(r.reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Agent stop failed");
  }
}

function emitInterruptAcceptedAudit(
  host: ManagerRuntimeHost,
  agentId: string,
  sessionInstanceId: string | null,
  turnId: string | null | undefined,
): void {
  host.log.info("agent turn interrupt accepted", {
    agentId,
    sessionInstanceId,
    turnId,
  });
  emitMainBotAuditEvent(host, agentId, { kind: "turn_interrupt", payload: { status: "accepted" } }, "turn interrupt");
}

export async function interruptAgent(host: ManagerRuntimeHost, agentId: string): Promise<void> {
  const session = host.sessions.get(agentId);
  if (!session) {
    const initialOwner = host.activeSpawnState.get(agentId);
    if (!initialOwner || initialOwner.session !== null || initialOwner.torndown || initialOwner.superseded) return;
    await stopAgent(host, agentId, { skipTeardown: true });
    emitInterruptAcceptedAudit(host, agentId, null, null);
    return;
  }
  const result = await session.interrupt({ requestId: randomUUID(), reason: "owner_request" });
  if (result.status === "accepted") {
    emitInterruptAcceptedAudit(host, agentId, session.sessionInstanceId, result.turnId);
    return;
  }
  if (result.status === "closed") return;
  const currentOwner = host.activeSpawnState.get(agentId);
  if (
    currentOwner
    && currentOwner.session === session
    && (currentOwner.superseded || currentOwner.torndown)
  ) {
    return;
  }
  const inStartupWindow =
    host.state.agents[agentId]?.status === "starting"
    || (currentOwner !== undefined && currentOwner.session === session && !currentOwner.hasEstablished);
  if (inStartupWindow && host.sessions.get(agentId) === session) {
    if (currentOwner && currentOwner.session === session) currentOwner.superseded = true;
    await stopAgent(host, agentId, { expectedSession: session, skipTeardown: true });
    emitInterruptAcceptedAudit(host, agentId, session.sessionInstanceId, null);
  }
}

export function runStopAllAgents(host: ManagerRuntimeHost): Promise<void> {
  return Promise.resolve().then(async () => {
    clearAllAccountRolloverTimers(host);
    const failures: unknown[] = [];
    for (const agentId of host.activeSpawnState.keys()) {
      try { host.abortCurrentTurn(agentId, "shutdown"); } catch (error) { failures.push(error); }
    }
    for (const lifecycle of host.sessionLifecycles.values()) void host.stopManagedSession(lifecycle);
    // The synchronous business fence makes this factory set stable. Late
    // results attach a consumer and stop, without ever starting a prompt.
    const factories = await Promise.allSettled([...host.sessionFactories]);
    const lifecycles = [...host.sessionLifecycles.values()];
    const completed = await Promise.allSettled(lifecycles.flatMap((lifecycle) => [
      host.stopManagedSession(lifecycle),
      lifecycle.done,
    ]));
    host.sessions.clear();
    host.sessionLifecycles.clear();
    failures.push(...[...factories, ...completed]
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason));
    if (failures.length) throw new AggregateError(failures, "Agent shutdown did not complete cleanly");
  });
}

export function stopManagedSession(lifecycle: ManagedSessionLifecycle): Promise<void> {
  if (!lifecycle.stopping) {
    lifecycle.stopping = Promise.resolve().then(async () => {
      const receipt = await lifecycle.session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      if (receipt.status === "failed") throw new Error("Agent session stop failed", { cause: receipt.error });
    });
    void lifecycle.stopping.catch(() => {});
  }
  return lifecycle.stopping;
}
