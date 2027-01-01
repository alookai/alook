import type {
  ManagerEffect,
  ManagerEvent,
  ManagerState,
  ReduceResult,
} from "./policy-types.js";
import {
  cloneAgent,
  commit,
  drainTurnBoundaryInbox,
  hasRealWork,
  identityOf,
  leaseIsWorking,
  matchesSession,
  mutate,
  normalizedToolCallId,
  sameIdentity,
  sessionBlocksIdleCleanup,
  syncExecutionProjection,
  syncRecoveryAttempted,
} from "./policy-state-helpers.js";

export function onSessionActivity(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "session_activity" }>,
): ReduceResult {
  const current = state.agents[event.agentId];
  if (!current || !matchesSession(current, event.sessionInstanceId) || current.status === "stopping") {
    return { state, effects: [] };
  }
  const agent = cloneAgent(current);
  const changed = agent.sessionActivity?.status !== event.observation.status;
  agent.sessionActivity = event.observation;
  if (sessionBlocksIdleCleanup(agent)) agent.idleSince = null;
  else if (changed && !leaseIsWorking(agent.execution.lease) && agent.pendingAdmissions.length === 0 && agent.inbox.length === 0) {
    agent.idleSince = event.nowMs;
  }
  return commit(state, agent, []);
}

export function onTurnStarted(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "turn_started" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  const current = existing.execution.lease;
  const nextIdentity = identityOf(event);
  if (
    (current.state === "active" || current.state === "suspect_active")
    && !sameIdentity(current.identity, nextIdentity)
  ) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    if (!matchesSession(a, event.sessionInstanceId)) return;
    const lease = a.execution.lease;
    const identity = identityOf(event);
    if ((lease.state === "active" || lease.state === "suspect_active") && !sameIdentity(lease.identity, identity)) return;
    const startedCommands = new Set(event.commandIds);
    const startedEntries = a.pendingAdmissions.filter((entry) => startedCommands.has(entry.commandId));
    a.pendingAdmissions = a.pendingAdmissions.filter((entry) => !startedCommands.has(entry.commandId));
    const startedHasReal = startedEntries.length > 0
      ? startedEntries.some((entry) => !entry.exactAgentMsg.memoryMaintenance)
      : a.pendingRealWork;
    a.activeTurnReal = leaseIsWorking(lease) ? (a.activeTurnReal || startedHasReal) : startedHasReal;
    a.pendingRealWork = false;
    a.execution.lease = {
      state: "active",
      identity,
      lastWorkAt: event.nowMs,
      nativeDeadlineAt: event.nowMs + a.turnSilence.normalBudgetMs,
      recoveryExtensionsUsed: 0,
    };
    a.lastProgressAt = event.nowMs;
    a.lastNativeActivityAt = event.nowMs;
    a.lastNativeActivityKind = "turn_started";
    a.runtimePhase = "inference";
    a.backendTurnId = null;
    a.idleSince = null;
    syncExecutionProjection(a);
  });
}

export function onTurnWork(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "turn_work" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  const current = existing.execution.lease;
  const nextIdentity = identityOf(event);
  const matchesActive = (current.state === "active" || current.state === "suspect_active")
    && sameIdentity(current.identity, nextIdentity);
  const matchesTerminal = current.state === "none"
    && current.lastTerminal !== null
    && sameIdentity(current.lastTerminal.identity, nextIdentity);
  if (!matchesActive && !matchesTerminal) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    if (!matchesSession(a, event.sessionInstanceId)) return;
    const lease = a.execution.lease;
    const identity = identityOf(event);
    if ((lease.state === "active" || lease.state === "suspect_active") && sameIdentity(lease.identity, identity)) {
      a.execution.lease = {
        ...lease,
        lastWorkAt: event.nowMs,
        nativeDeadlineAt: event.nowMs + a.turnSilence.normalBudgetMs,
        recoveryExtensionsUsed: 0,
      };
    } else {
      const terminal = lease.state === "none" ? lease.lastTerminal : null;
      if (!terminal || !sameIdentity(terminal.identity, identity)) return;
      a.execution.lease = {
        state: "suspect_active",
        identity,
        lastWorkAt: event.nowMs,
        nativeDeadlineAt: event.nowMs + a.turnSilence.normalBudgetMs,
        recoveryExtensionsUsed: 0,
        reason: "work_after_terminal",
      };
    }
    a.lastProgressAt = event.nowMs;
    a.idleSince = null;
    syncExecutionProjection(a);
  });
}

export function onTurnToolLifecycle(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "turn_tool_started" | "turn_tool_finished" }>,
  lifecycle: "started" | "finished",
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (
    !existing
    || existing.resetting
    || existing.execution.sessionInstanceId !== event.sessionInstanceId
  ) return { state, effects: [] };
  const current = existing.execution.lease;
  const identity = identityOf(event);
  const matchesActive = (current.state === "active" || current.state === "suspect_active")
    && sameIdentity(current.identity, identity);
  const matchesTerminal = lifecycle === "started"
    && current.state === "none"
    && current.lastTerminal !== null
    && sameIdentity(current.lastTerminal.identity, identity);
  if (!matchesActive && !matchesTerminal) return { state, effects: [] };
  return mutate(state, event.agentId, (agent) => {
    if (!matchesSession(agent, event.sessionInstanceId)) return;
    const lease = agent.execution.lease;
    const callId = normalizedToolCallId(event.callId);
    if ((lease.state === "active" || lease.state === "suspect_active") && sameIdentity(lease.identity, identity)) {
      const identified = new Set(lease.outstandingToolCallIds ?? []);
      const currentCount = lease.outstandingToolUses ?? 0;
      const anonymousCount = Math.max(0, currentCount - identified.size);
      if (lifecycle === "started") {
        if (callId && identified.has(callId)) return;
        if (callId) identified.add(callId);
      } else if (callId) {
        if (!identified.delete(callId)) return;
      } else if (anonymousCount === 0) {
        return;
      }
      const outstandingToolUses = currentCount + (lifecycle === "started" ? 1 : -1);
      if (outstandingToolUses > 0) {
        agent.execution.lease = {
          ...lease,
          lastWorkAt: event.nowMs,
          nativeDeadlineAt: event.nowMs + agent.turnSilence.normalBudgetMs,
          recoveryExtensionsUsed: 0,
          outstandingToolUses,
          ...(identified.size > 0 ? { outstandingToolCallIds: [...identified] } : {}),
        };
      } else {
        const unblockedLease = { ...lease };
        delete unblockedLease.outstandingToolUses;
        delete unblockedLease.outstandingToolCallIds;
        agent.execution.lease = {
          ...unblockedLease,
          lastWorkAt: event.nowMs,
          nativeDeadlineAt: event.nowMs + agent.turnSilence.normalBudgetMs,
          recoveryExtensionsUsed: 0,
        };
      }
    } else {
      const terminal = lease.state === "none" ? lease.lastTerminal : null;
      if (lifecycle !== "started" || !terminal || !sameIdentity(terminal.identity, identity)) return;
      agent.execution.lease = {
        state: "suspect_active",
        identity,
        lastWorkAt: event.nowMs,
        nativeDeadlineAt: event.nowMs + agent.turnSilence.normalBudgetMs,
        recoveryExtensionsUsed: 0,
        outstandingToolUses: 1,
        ...(callId ? { outstandingToolCallIds: [callId] } : {}),
        reason: "work_after_terminal",
      };
    }
    agent.lastProgressAt = event.nowMs;
    agent.lastNativeActivityAt = event.nowMs;
    agent.lastNativeActivityKind = lifecycle === "started" ? "tool_call" : "tool_output";
    agent.runtimePhase = lifecycle === "started" ? "tool" : "inference";
    agent.idleSince = null;
    syncExecutionProjection(agent);
  });
}

export function onTurnCompleted(
  state: ManagerState,
  agentId: string,
  sessionInstanceId: string,
  nowMs: number,
  turnId: string,
  endReason: "errored" | "interrupted" | undefined,
): ReduceResult {
  const existing = state.agents[agentId];
  if (!existing) return { state, effects: [] };
  const agent = cloneAgent(existing);
  if (!matchesSession(agent, sessionInstanceId)) return { state, effects: [] };
  const lease = agent.execution.lease;
  if (lease.state !== "active" && lease.state !== "suspect_active") return { state, effects: [] };
  const identity = { sessionInstanceId, turnId };
  if (!sameIdentity(lease.identity, identity)) return { state, effects: [] };
  const lastTerminal = { identity, at: nowMs };
  agent.execution.lease = { state: "none", lastTerminal };
  agent.lastProgressAt = nowMs;
  agent.lastNativeActivityAt = nowMs;
  agent.lastNativeActivityKind = "turn_end";
  agent.runtimePhase = "terminal";
  const clearedStallSessionId = endReason === undefined ? agent.stalledSessionId : null;
  if (clearedStallSessionId !== null) agent.stalledSessionId = null;
  let releaseDailyReset = false;
  if (endReason === "errored") {
    agent.memoryMaintenanceBlocked = true;
    agent.memoryMaintenanceDirty = false;
    if (agent.memoryMaintenanceInFlight) {
      agent.memoryMaintenanceInFlight = false;
      releaseDailyReset = true;
    }
  } else if (endReason === undefined && agent.activeTurnReal) {
    agent.memoryMaintenanceDirty = true;
    agent.memoryMaintenanceBlocked = false;
    if (agent.memoryMaintenanceInFlight) {
      agent.memoryMaintenanceInFlight = false;
      releaseDailyReset = true;
    }
  } else if (agent.memoryMaintenanceInFlight) {
    agent.memoryMaintenanceInFlight = false;
    agent.memoryMaintenanceBlocked = true;
    releaseDailyReset = true;
  }
  agent.activeTurnReal = false;
  syncExecutionProjection(agent);
  const clearEffects: ManagerEffect[] = clearedStallSessionId === null
    ? []
    : [{ type: "clear_stall_recovery", agentId, sessionId: clearedStallSessionId }];
  const withDailyRelease = (res: ReduceResult): ReduceResult => (
    releaseDailyReset && state.activeDailyReset?.agentId === agentId
      ? { ...res, state: { ...res.state, activeDailyReset: null } }
      : res
  );
  if (endReason !== undefined) {
    agent.inbox = agent.inbox.filter((m) => !m.ephemeral);
  }
  if (
    agent.status === "running"
    && agent.inbox.length > 0
    && !agent.resetting
    && agent.pendingAdmissions.length === 0
  ) {
    const messages = drainTurnBoundaryInbox(agent);
    syncRecoveryAttempted(agent, messages);
    agent.pendingRealWork = hasRealWork(messages);
    return withDailyRelease(commit(state, agent, [
      ...clearEffects,
      ...messages.map((queued) => ({ type: "send" as const, agentId, message: queued, mode: "idle" as const })),
    ]));
  }

  agent.idleSince = agent.status === "running"
    && !agent.turnActive
    && !agent.resetting
    && !sessionBlocksIdleCleanup(agent)
    ? nowMs
    : null;
  return withDailyRelease(commit(state, agent, clearEffects));
}

export function onRuntimeSignal(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "runtime_signal" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  const lease = existing.execution.lease;
  const identity = { sessionInstanceId: event.sessionInstanceId, turnId: event.turnId };
  if ((lease.state !== "active" && lease.state !== "suspect_active") || !sameIdentity(lease.identity, identity)) {
    return { state, effects: [] };
  }
  return mutate(state, event.agentId, (a) => {
    const active = a.execution.lease;
    if ((active.state !== "active" && active.state !== "suspect_active") || !sameIdentity(active.identity, identity)) return;
    if (event.kind === "recovery" && event.recoveryStage !== "recovered") {
      if (active.recoveryExtensionsUsed < a.turnSilence.maxRecoveryExtensions) {
        a.execution.lease = {
          ...active,
          nativeDeadlineAt: Math.max(
            active.nativeDeadlineAt,
            event.nowMs + a.turnSilence.recoveryGraceMs,
          ),
          recoveryExtensionsUsed: active.recoveryExtensionsUsed + 1,
        };
      }
    } else {
      a.execution.lease = {
        ...active,
        nativeDeadlineAt: event.nowMs + a.turnSilence.normalBudgetMs,
      };
    }
    a.lastNativeActivityAt = event.nowMs;
    a.lastNativeActivityKind = event.kind;
    a.runtimePhase = event.phase;
    if (event.backendTurnId) a.backendTurnId = event.backendTurnId;
  });
}
