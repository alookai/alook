import {
  DEFAULT_TURN_SILENCE_POLICY,
  type ManagerEvent,
  type ManagerState,
  type ReduceResult,
} from "./policy-types.js";
import {
  cloneAgent,
  commit,
  drainInbox,
  drainTurnBoundaryInbox,
  hasRealWork,
  leaseIsWorking,
  matchesSession,
  mutate,
  recoveryEffects,
  sessionBlocksIdleCleanup,
  syncExecutionProjection,
  syncRecoveryAttempted,
} from "./policy-state-helpers.js";

export function onQueueDelivery(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "queue_delivery" }>,
): ReduceResult {
  return mutate(state, event.agentId, (a) => {
    const queuedById = new Map(a.inbox.filter((message) => message.id).map((message) => [message.id, message]));
    const restoredIds = new Set<string>();
    const messages = event.messages.filter((message) => {
      if (message.id && restoredIds.has(message.id)) return false;
      if (message.id) restoredIds.add(message.id);
      return true;
    }).map((message) => message.id ? queuedById.get(message.id) ?? message : message);
    a.inbox = [...messages, ...a.inbox.filter((message) => !message.id || !restoredIds.has(message.id))];
    syncExecutionProjection(a);
    a.idleSince = null;
  });
}

export function onAttachSession(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "attach_session" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing) return { state, effects: [] };
  const agent = cloneAgent(existing);
  const effects = recoveryEffects(agent, agent.pendingAdmissions);
  agent.pendingAdmissions = [];
  agent.execution = { sessionInstanceId: event.sessionInstanceId, lease: { state: "none", lastTerminal: null } };
  agent.sessionActivity = undefined;
  agent.turnSilence = event.turnSilence ?? {
    ...DEFAULT_TURN_SILENCE_POLICY,
    nativeIdleTimeoutMs: state.staleThresholdMs,
    daemonGraceMs: 0,
    normalBudgetMs: state.staleThresholdMs,
  };
  agent.lastProgressAt = event.nowMs;
  agent.lastNativeActivityAt = event.nowMs;
  agent.lastNativeActivityKind = null;
  agent.runtimePhase = "admission";
  agent.backendTurnId = null;
  agent.idleSince = agent.status === "idle" ? event.nowMs : null;
  syncExecutionProjection(agent);
  return commit(state, agent, effects);
}

export function onAdmissionStarted(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "admission_started" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    if (!matchesSession(a, event.sessionInstanceId)) return;
    if (a.pendingAdmissions.some((entry) => entry.commandId === event.commandId)) return;
    a.pendingAdmissions = [...a.pendingAdmissions, {
      sessionInstanceId: event.sessionInstanceId,
      commandId: event.commandId,
      exactAgentMsg: event.exactAgentMsg,
      admittedAt: event.nowMs,
      driverAcknowledged: false,
      mode: event.mode,
      requeueOnFailure: event.requeueOnFailure,
    }];
    a.idleSince = null;
    syncExecutionProjection(a);
  });
}

export function onAdmissionSettled(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "admission_settled" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  const record = existing.pendingAdmissions.find((entry) =>
    entry.sessionInstanceId === event.sessionInstanceId && entry.commandId === event.commandId);
  if (!record) return { state, effects: [] };
  const agent = cloneAgent(existing);
  agent.pendingAdmissions = agent.pendingAdmissions.filter((entry) =>
    entry.sessionInstanceId !== event.sessionInstanceId || entry.commandId !== event.commandId);
  if (
    event.outcome === "accepted"
    && leaseIsWorking(agent.execution.lease)
    && !record.exactAgentMsg.memoryMaintenance
  ) {
    agent.activeTurnReal = true;
  }
  syncExecutionProjection(agent);
  const recovery = event.outcome === "failed" ? recoveryEffects(agent, [record]) : [];
  if (
    recovery.length === 0
    && (event.outcome === "skipped" || event.outcome === "rejected" || event.outcome === "failed")
    && agent.status === "running"
    && !agent.turnActive
    && !agent.resetting
    && agent.pendingAdmissions.length === 0
  ) {
    if (agent.inbox.length > 0) {
      const messages = drainTurnBoundaryInbox(agent);
      syncRecoveryAttempted(agent, messages);
      agent.pendingRealWork = agent.pendingRealWork || hasRealWork(messages);
      return commit(state, agent, messages.map((queued) => ({
        type: "send" as const,
        agentId: event.agentId,
        message: queued,
        mode: "idle" as const,
      })));
    }
    if (!sessionBlocksIdleCleanup(agent) && agent.idleSince === null && event.nowMs !== undefined) {
      agent.idleSince = event.nowMs;
    }
  }
  return commit(state, agent, recovery);
}

export function onAdmissionAcknowledged(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "admission_acknowledged" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing || existing.execution.sessionInstanceId !== event.sessionInstanceId) return { state, effects: [] };
  if (!existing.pendingAdmissions.some((entry) =>
    entry.sessionInstanceId === event.sessionInstanceId && entry.commandId === event.commandId)) {
    return { state, effects: [] };
  }
  return mutate(state, event.agentId, (a) => {
    a.pendingAdmissions = a.pendingAdmissions.map((entry) =>
      entry.sessionInstanceId === event.sessionInstanceId && entry.commandId === event.commandId
        ? { ...entry, driverAcknowledged: true }
        : entry);
  });
}

export function onSessionClosed(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "session_closed" }>,
): ReduceResult {
  if (state.agents[event.agentId]?.execution.sessionInstanceId !== event.sessionInstanceId) {
    return { state, effects: [] };
  }
  const agent = cloneAgent(state.agents[event.agentId]!);
  const closing = agent.pendingAdmissions.filter((entry) => entry.sessionInstanceId === event.sessionInstanceId);
  agent.pendingAdmissions = agent.pendingAdmissions.filter((entry) => entry.sessionInstanceId !== event.sessionInstanceId);
  agent.execution = { sessionInstanceId: null, lease: { state: "detached" } };
  agent.sessionActivity = undefined;
  syncExecutionProjection(agent);
  return commit(state, agent, recoveryEffects(agent, closing));
}

export function onRuntimeConfigQueued(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "runtime_config_queued" }>,
): ReduceResult {
  return mutate(state, event.agentId, (a) => {
    if (!a.inbox.some((message) => message.id === event.message.id)) {
      a.inbox = [...a.inbox, event.message];
    }
    syncExecutionProjection(a);
    a.idleSince = null;
  });
}

export function onRuntimeConfigApplied(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "runtime_config_applied" }>,
): ReduceResult {
  const existing = state.agents[event.agentId];
  if (!existing) return { state, effects: [] };
  const agent = cloneAgent(existing);
  if (agent.status === "idle" && !agent.resetting && agent.inbox.length > 0) {
    agent.status = "starting";
    const messages = drainInbox(agent);
    syncRecoveryAttempted(agent, messages);
    agent.pendingRealWork = hasRealWork(messages);
    return commit(state, agent, [
      { type: "spawn", agentId: event.agentId, messages, resumeSessionId: agent.sessionId },
    ]);
  }
  if (
    agent.status !== "running"
    || leaseIsWorking(agent.execution.lease)
    || agent.pendingAdmissions.length > 0
    || agent.inbox.length === 0
  ) return { state, effects: [] };
  const messages = drainInbox(agent);
  syncRecoveryAttempted(agent, messages);
  agent.pendingRealWork = agent.pendingRealWork || hasRealWork(messages);
  return commit(state, agent, messages.map((message) => ({
    type: "send" as const,
    agentId: event.agentId,
    message,
    mode: "idle" as const,
  })));
}

export function onDeliveryRejected(
  state: ManagerState,
  event: Extract<ManagerEvent, { type: "delivery_rejected" }>,
): ReduceResult {
  if (event.message.ephemeral) return { state, effects: [] };
  return mutate(state, event.agentId, (a) => {
    if (!a.inbox.some((message) => message.id === event.message.id)) {
      a.inbox = [event.message, ...a.inbox];
    }
    syncExecutionProjection(a);
    a.idleSince = null;
  });
}
