import type {
  AgentMsg,
  ManagerEvent,
  ManagerState,
  ReduceResult,
} from "./policy-types.js";
import {
  cloneAgent,
  commit,
  drainImmediateWhenBusy,
  drainInbox,
  enterStable,
  hasRealWork,
  interruptedTurnMessage,
  isReturnedFifoBarrier,
  leaseIsWorking,
  mutate,
  recoveryEffects,
  syncExecutionProjection,
  syncRecoveryAttempted,
} from "./policy-state-helpers.js";

export function onWake(state: ManagerState, agentId: string, message: AgentMsg): ReduceResult {
  const existing = state.agents[agentId];
  const agent = existing ? cloneAgent(existing) : null;
  if (!agent) {
    return { state, effects: [] };
  }
  if (!message.ephemeral) agent.recoveryAttempted = message.recovery === true;

  if (agent.resetting && agent.status !== "idle") {
    agent.inbox = [...agent.inbox, message];
    agent.idleSince = null;
    return commit(state, agent, []);
  }

  agent.inbox = [...agent.inbox, message];
  agent.idleSince = null;

  if (agent.status === "idle") {
    agent.status = "starting";
    const messages = drainInbox(agent);
    agent.pendingRealWork = hasRealWork(messages);
    return commit(state, agent, [
      { type: "spawn", agentId, messages, resumeSessionId: agent.sessionId },
    ]);
  }

  if (agent.status === "running") {
    const busy = leaseIsWorking(agent.execution.lease) || agent.pendingAdmissions.length > 0;
    if (busy && agent.inbox.some(isReturnedFifoBarrier)) return commit(state, agent, []);
    const messages = busy ? drainImmediateWhenBusy(agent) : drainInbox(agent);
    const mode = busy ? "busy" : "idle";
    if (mode === "idle") agent.pendingRealWork = agent.pendingRealWork || hasRealWork(messages);
    return commit(state, agent, messages.map((queued) => ({ type: "send", agentId, message: queued, mode })));
  }

  return commit(state, agent, []);
}

export function onSpawned(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "spawned" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.status !== "starting") return { state, effects: [] };
  const agent = cloneAgent(existing);
  enterStable(agent, "running");
  syncExecutionProjection(agent);
  const busy = leaseIsWorking(agent.execution.lease) || agent.pendingAdmissions.length > 0;
  const mode = busy ? "busy" : "idle";
  const messages = busy ? drainImmediateWhenBusy(agent) : drainInbox(agent);
  syncRecoveryAttempted(agent, messages);
  if (mode === "idle" && messages.length > 0) {
    agent.pendingRealWork = agent.pendingRealWork || hasRealWork(messages);
  }
  if (
    !leaseIsWorking(agent.execution.lease)
    && agent.pendingAdmissions.length === 0
    && messages.length === 0
    && agent.inbox.length === 0
    && agent.idleSince === null
  ) {
    agent.idleSince = event.nowMs ?? Date.now();
  }
  return commit(state, agent, messages.map((message) => ({ type: "send", agentId: event.agentId, message, mode })));
}

export function onBackendSession(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "backend_session" }>,
): ReduceResult {
  return mutate(state, event.agentId, (a) => {
    if (event.stalledBefore) {
      a.stalledSessionId = event.sessionId;
    } else if (a.stalledSessionId !== null && a.stalledSessionId !== event.sessionId) {
      a.stalledSessionId = null;
    }
    if (a.sessionId === null && event.nowMs !== undefined) {
      a.sessionStartedAtMs = event.nowMs;
    }
    a.sessionId = event.sessionId;
  });
}

export function onResetSession(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "reset_session" }>,
): ReduceResult {
  if (!state.agents[event.agentId]) return { state, effects: [] };
  const preserveMaintenance = event.preserveMaintenance === true;
  const next = mutate(state, event.agentId, (a) => {
    a.sessionId = null;
    a.sessionStartedAtMs = null;
    a.stalledSessionId = null;
    a.idleSince = null;
    if (!preserveMaintenance) {
      a.memoryMaintenanceDirty = false;
      a.memoryMaintenanceInFlight = false;
      a.memoryMaintenanceBlocked = false;
      a.inbox = a.inbox.filter((m) => !m.memoryMaintenance);
    }
    a.pendingRealWork = false;
    a.activeTurnReal = false;
  });
  return !preserveMaintenance && state.activeDailyReset?.agentId === event.agentId
    ? { ...next, state: { ...next.state, activeDailyReset: null } }
    : next;
}

export function onMemoryCommitted(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "memory_committed" }>,
): ReduceResult {
  if (!state.agents[event.agentId]) return { state, effects: [] };
  const next = mutate(state, event.agentId, (a) => {
    a.memoryMaintenanceDirty = false;
    a.memoryMaintenanceInFlight = false;
    a.memoryMaintenanceBlocked = false;
    a.activeTurnReal = false;
  });
  return state.activeDailyReset?.agentId === event.agentId
    ? { ...next, state: { ...next.state, activeDailyReset: null } }
    : next;
}

export function onMemoryMaintenanceAborted(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "memory_maintenance_aborted" }>,
): ReduceResult {
  if (!state.agents[event.agentId]) return { state, effects: [] };
  const next = mutate(state, event.agentId, (a) => {
    a.memoryMaintenanceInFlight = false;
    if (event.block) a.memoryMaintenanceBlocked = true;
  });
  return state.activeDailyReset?.agentId === event.agentId
    ? { ...next, state: { ...next.state, activeDailyReset: null } }
    : next;
}

export function onBeginReset(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "begin_reset" }>,
): ReduceResult {
  if (!state.agents[event.agentId]) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    a.resetting = true;
    a.resettingSince = event.nowMs;
    const lease = a.execution.lease;
    if ((lease.state === "active" || lease.state === "suspect_active") && lease.outstandingToolUses !== undefined) {
      const unblockedLease = { ...lease };
      delete unblockedLease.outstandingToolUses;
      delete unblockedLease.outstandingToolCallIds;
      a.execution.lease = unblockedLease;
    }
  });
}

export function onRewakeAfterReset(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "rewake_after_reset" }>,
): ReduceResult {
  if (!state.agents[event.agentId]) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    a.inbox = [...a.inbox, event.message];
    a.idleSince = null;
    a.recoveryAttempted = event.message.recovery === true;
  });
}

export function onStallControlFailed(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "stall_control_failed" }>,
): ReduceResult {
  return mutate(state, event.agentId, (a) => {
    if (event.transition === "clear") {
      if (a.sessionId === event.sessionId) a.stalledSessionId = event.sessionId;
      return;
    }
    if (a.status !== "stopping") return;
    const lease = a.execution.lease;
    if (lease.state !== "active" && lease.state !== "suspect_active") return;
    a.status = "running";
    a.stoppingSince = null;
    a.sessionId = event.sessionId;
    a.stalledSessionId = event.transition === "fence" ? event.sessionId : null;
  });
}

export function onExit(state: ManagerState, event: Extract<ManagerEvent, { type: "exit" }>): ReduceResult {
  const { agentId } = event;
  const existing = state.agents[agentId];
  if (!existing) return { state, effects: [] };
  const agent = cloneAgent(existing);
  const effects = recoveryEffects(agent, agent.pendingAdmissions);
  agent.pendingAdmissions = [];
  agent.execution = { sessionInstanceId: null, lease: { state: "detached" } };
  agent.runtimePhase = "idle";
  agent.backendTurnId = null;
  agent.stoppingSince = null;
  agent.activeTurnReal = false;
  agent.pendingRealWork = false;
  const failedExit =
    event.spawnFailureReason != null ||
    event.abnormal === true ||
    event.interrupted === true ||
    event.commandFailed === true ||
    event.terminationSemantics === "killed_stalled" ||
    event.terminationSemantics === "force_exit";
  let releaseDailyReset = false;
  if (failedExit) {
    agent.memoryMaintenanceBlocked = true;
    agent.memoryMaintenanceDirty = false;
    agent.memoryMaintenanceInFlight = false;
    releaseDailyReset = true;
  }
  if (event.terminationSemantics === "owner_request" || event.terminationSemantics === "lifecycle_reset") {
    agent.inbox = agent.inbox.filter((m) => !m.recovery);
  }
  syncExecutionProjection(agent);

  agent.inbox = agent.inbox.filter((m) => !m.ephemeral && (!failedExit || !m.memoryMaintenance));
  if (
    event.stripInboxUnread
    || ((event.terminationSemantics === "owner_request" || event.terminationSemantics === "lifecycle_reset")
      && !agent.resetting)
  ) {
    agent.inbox = agent.inbox.filter((m) => !m.includeWakeFooter);
  }
  if (event.spawnFailureReason != null && !agent.resetting) {
    agent.inbox = [];
  }

  if (event.interrupted && !agent.recoveryAttempted && agent.inbox.length === 0) {
    agent.recoveryAttempted = true;
    agent.inbox.push(interruptedTurnMessage(agentId, event.terminationSemantics ?? "abnormal_exit", event.nowMs ?? 0));
  }

  if (agent.inbox.length > 0) {
    agent.status = "starting";
    const messages = drainInbox(agent);
    syncRecoveryAttempted(agent, messages);
    agent.pendingRealWork = hasRealWork(messages);
    const committed = commit(state, agent, [
      ...effects,
      { type: "spawn", agentId, messages, resumeSessionId: agent.sessionId },
    ]);
    return releaseDailyReset && state.activeDailyReset?.agentId === agentId
      ? { ...committed, state: { ...committed.state, activeDailyReset: null } }
      : committed;
  }
  if (agent.memoryMaintenanceInFlight) {
    agent.memoryMaintenanceInFlight = false;
    agent.memoryMaintenanceBlocked = true;
    releaseDailyReset = true;
  }
  enterStable(agent, "idle");
  const committed = commit(state, agent, effects);
  return releaseDailyReset && state.activeDailyReset?.agentId === agentId
    ? { ...committed, state: { ...committed.state, activeDailyReset: null } }
    : committed;
}
