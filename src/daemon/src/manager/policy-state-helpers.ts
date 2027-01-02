import {
  DEFAULT_TURN_SILENCE_POLICY,
  type AgentMsg,
  type AgentState,
  type ExecutionEpoch,
  type ManagerEffect,
  type ManagerState,
  type PendingAdmission,
  type ReduceResult,
  type RootLease,
  type TurnIdentity,
} from "./policy-types.js";

export function isActivelyWorking(agent: AgentState): boolean {
  return agent.status === "running"
    && (agent.sessionActivity?.status === "running" || leaseIsWorking(agent.execution.lease) || agent.pendingAdmissions.length > 0 || agent.inbox.length > 0);
}

export function sessionBlocksIdleCleanup(agent: AgentState): boolean {
  return agent.sessionActivity !== undefined && agent.sessionActivity.status !== "idle";
}

export function interruptedTurnMessage(agentId: string, reason: string, nowMs: number): AgentMsg {
  return {
    id: `${agentId}:recovery:${reason}:${nowMs}`,
    recovery: true,
    text: `[System Recovery] Your previous turn was interrupted (${reason}). Run alook message mark list and continue unfinished work or report what is blocked.`,
  };
}

export function markedReconnectMessage(agentId: string, nowMs: number): AgentMsg {
  return {
    id: `${agentId}:recovery:reconnect_marked:${nowMs}`,
    recovery: true,
    text: "[System Recovery] Daemon reconnected while you still have marked work. Run alook message mark list and continue unfinished work or report what is blocked.",
  };
}

export function hasRealWork(messages: readonly AgentMsg[]): boolean {
  return messages.some((message) => !message.memoryMaintenance);
}

export function syncRecoveryAttempted(agent: AgentState, messages: readonly AgentMsg[]): void {
  const nonEphemeral = messages.filter((m) => !m.ephemeral);
  if (nonEphemeral.length > 0) {
    agent.recoveryAttempted = nonEphemeral.every((m) => m.recovery === true);
  }
}

export function freshAgent(agentId: string): AgentState {
  return {
    agentId,
    status: "idle",
    inbox: [],
    sessionId: null,
    sessionStartedAtMs: null,
    lastDailyResetDayKey: null,
    stalledSessionId: null,
    execution: { sessionInstanceId: null, lease: { state: "detached" } },
    pendingAdmissions: [],
    turnId: null,
    turnActive: false,
    lastProgressAt: 0,
    lastNativeActivityAt: 0,
    lastNativeActivityKind: null,
    runtimePhase: "idle",
    backendTurnId: null,
    turnSilence: DEFAULT_TURN_SILENCE_POLICY,
    lastDeliverAt: null,
    idleSince: null,
    memoryMaintenanceDirty: false,
    memoryMaintenanceInFlight: false,
    memoryMaintenanceBlocked: false,
    pendingRealWork: false,
    activeTurnReal: false,
    stoppingSince: null,
    resetting: false,
    resettingSince: null,
  };
}

export function enterStable(agent: AgentState, status: "running" | "idle"): void {
  agent.status = status;
  if (status === "idle") agent.sessionActivity = undefined;
  agent.resetting = false;
  agent.resettingSince = null;
  agent.stoppingSince = null;
}

function isReturnedFifoBarrier(message: AgentMsg): boolean {
  return message.preparedInput?.delivery === "next_turn" && message.delivery !== "next_turn";
}

function isNextTurnDelivery(message: AgentMsg): boolean {
  return (message.delivery ?? message.preparedInput?.delivery) === "next_turn";
}

export function drainInbox(agent: AgentState): AgentMsg[] {
  const seenIds = new Set<string>();
  const unique: AgentMsg[] = [];
  let keptUnreadWakeIndex = -1;
  for (const m of agent.inbox) {
    if (m.id && seenIds.has(m.id)) continue;
    if (m.id) seenIds.add(m.id);
    if (m.includeWakeFooter) {
      if (keptUnreadWakeIndex !== -1) {
        const kept = unique[keptUnreadWakeIndex]!;
        const systemNotice = kept.systemNotice && m.systemNotice && kept.systemNotice !== m.systemNotice
          ? `${kept.systemNotice}\n${m.systemNotice}`
          : (m.systemNotice ?? kept.systemNotice);
        unique[keptUnreadWakeIndex] = !isNextTurnDelivery(m) && isNextTurnDelivery(kept)
          ? { ...m, ...(systemNotice ? { systemNotice } : {}) }
          : {
              ...kept,
              ...(m.unreadLaunchId ? { unreadLaunchId: m.unreadLaunchId } : {}),
              ...(systemNotice ? { systemNotice } : {}),
            };
        continue;
      }
      keptUnreadWakeIndex = unique.length;
    }
    unique.push(m);
  }
  agent.inbox = [];
  return unique;
}

export function drainWhenBusy(agent: AgentState): AgentMsg[] {
  const hasFifoBarrier = agent.inbox.some(isReturnedFifoBarrier);
  const drained = drainInbox(agent);
  const immediate: AgentMsg[] = [];
  const deferred: AgentMsg[] = [];
  for (const m of drained) {
    if (isNextTurnDelivery(m) || (hasFifoBarrier && !m.includeWakeFooter)) deferred.push(m);
    else immediate.push(m);
  }
  agent.inbox = deferred;
  return immediate;
}

export function drainTurnBoundaryInbox(agent: AgentState): AgentMsg[] {
  const drained = drainInbox(agent);
  const ready: AgentMsg[] = [];
  const deferredUnread: AgentMsg[] = [];
  for (const m of drained) {
    if (m.includeWakeFooter && isNextTurnDelivery(m)) deferredUnread.push(m);
    else ready.push(m);
  }
  if (ready.length === 0) return deferredUnread;
  agent.inbox = deferredUnread;
  return ready;
}

export function cloneAgent(a: AgentState): AgentState {
  return {
    ...a,
    inbox: [...a.inbox],
    pendingAdmissions: a.pendingAdmissions.map((entry) => ({ ...entry, exactAgentMsg: { ...entry.exactAgentMsg } })),
    execution: cloneExecution(a.execution),
  };
}

function cloneExecution(execution: ExecutionEpoch): ExecutionEpoch {
  if (execution.sessionInstanceId === null) return { sessionInstanceId: null, lease: { state: "detached" } };
  const lease = execution.lease;
  return { sessionInstanceId: execution.sessionInstanceId, lease: { ...lease } };
}

export function matchesSession(agent: AgentState, sessionInstanceId: string): agent is AgentState & {
  execution: { sessionInstanceId: string; lease: Exclude<RootLease, { state: "detached" }> };
} {
  return agent.execution.sessionInstanceId === sessionInstanceId;
}

export function identityOf(event: { sessionInstanceId: string; turnId: string }): TurnIdentity {
  return { sessionInstanceId: event.sessionInstanceId, turnId: event.turnId };
}

export function sameIdentity(left: TurnIdentity, right: TurnIdentity): boolean {
  return left.sessionInstanceId === right.sessionInstanceId && left.turnId === right.turnId;
}

export function normalizedToolCallId(rawCallId?: string): string | undefined {
  const callId = rawCallId?.trim();
  return callId && callId.length <= 1_024 ? callId : undefined;
}

export function leaseIsWorking(lease: RootLease): boolean {
  return lease.state === "active" || lease.state === "suspect_active";
}

export function syncExecutionProjection(agent: AgentState): void {
  const lease = agent.execution.lease;
  agent.turnActive = leaseIsWorking(lease) || agent.pendingAdmissions.length > 0;
  agent.turnId = lease.state === "active" || lease.state === "suspect_active"
    ? lease.identity.turnId
    : lease.state === "none"
      ? lease.lastTerminal?.identity.turnId ?? null
      : null;
  agent.lastDeliverAt = agent.pendingAdmissions.length > 0
    ? Math.max(...agent.pendingAdmissions.map((entry) => entry.admittedAt))
    : null;
}

export function recoveryEffects(agent: AgentState, records: readonly PendingAdmission[]): ManagerEffect[] {
  return records
    .filter((record) => record.requeueOnFailure)
    .map((record) => ({
      type: "requeue_delivery" as const,
      agentId: agent.agentId,
      message: record.exactAgentMsg,
      mode: record.mode,
    }));
}

export function commit(state: ManagerState, agent: AgentState, effects: ManagerEffect[]): ReduceResult {
  return { state: { ...state, agents: { ...state.agents, [agent.agentId]: agent } }, effects };
}

export function mutate(state: ManagerState, agentId: string, fn: (a: AgentState) => void): ReduceResult {
  const existing = state.agents[agentId];
  if (!existing) return { state, effects: [] };
  const agent = cloneAgent(existing);
  fn(agent);
  return commit(state, agent, []);
}

export function withAgent(
  state: ManagerState,
  agentId: string,
  make: (a: AgentState | undefined) => AgentState,
  effects: ManagerEffect[],
): ReduceResult {
  const agent = make(state.agents[agentId]);
  return { state: { ...state, agents: { ...state.agents, [agentId]: agent } }, effects };
}
