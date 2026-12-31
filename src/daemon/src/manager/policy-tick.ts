import {
  DAILY_RESET_ACTIVE_TIMEOUT_MS,
  DAILY_RESET_END_HOUR,
  DAILY_RESET_MIN_SESSION_AGE_MS,
  DAILY_RESET_START_HOUR,
  type ManagerEffect,
  type ManagerState,
  type ReduceResult,
} from "./policy-types.js";
import {
  isActivelyWorking,
  recoveryEffects,
  sessionBlocksIdleCleanup,
} from "./policy-state-helpers.js";

const MIN_DAILY_RESET_EPOCH_MS = 946_684_800_000; // 2000-01-01T00:00:00Z (excludes relative-0 test clocks)

export function dailyResetSlotMs(
  nowMs: number,
  agentId: string,
): { dayKey: string; startMs: number; endMs: number; slotMs: number } | null {
  if (nowMs < MIN_DAILY_RESET_EPOCH_MS) return null;
  const d = new Date(nowMs);
  const hour = d.getHours();
  if (hour < DAILY_RESET_START_HOUR || hour >= DAILY_RESET_END_HOUR) return null;
  const year = d.getFullYear();
  const month = d.getMonth();
  const day = d.getDate();
  const startMs = new Date(year, month, day, DAILY_RESET_START_HOUR, 0, 0, 0).getTime();
  const endMs = new Date(year, month, day, DAILY_RESET_END_HOUR, 0, 0, 0).getTime();
  const dayKey = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  let hash = 2166136261;
  const key = `${dayKey}:${agentId}`;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const unit = (hash >>> 0) / 0x1_0000_0000;
  return { dayKey, startMs, endMs, slotMs: startMs + Math.floor(unit * (endMs - startMs)) };
}

export function onTick(state: ManagerState, nowMs: number): ReduceResult {
  const effects: ManagerEffect[] = [];
  const agents = { ...state.agents };
  let activeDailyReset = state.activeDailyReset;
  for (const id of Object.keys(agents)) {
    const a = agents[id];

    const lease = a.execution.lease;
    const stalled = a.status === "running"
      && (lease.state === "active" || lease.state === "suspect_active")
      && (lease.outstandingToolUses ?? 0) === 0
      && nowMs - lease.lastWorkAt >= a.turnSilence.normalBudgetMs
      && nowMs >= lease.nativeDeadlineAt;
    if (stalled) {
      const repeatedSessionStall = a.sessionId !== null && a.stalledSessionId === a.sessionId;
      const forgetSessionId = repeatedSessionStall ? a.sessionId! : undefined;
      agents[id] = {
        ...a,
        status: "stopping",
        sessionId: repeatedSessionStall ? null : a.sessionId,
        stalledSessionId: repeatedSessionStall ? null : a.sessionId,
        idleSince: null,
        memoryMaintenanceDirty: false,
        memoryMaintenanceInFlight: false,
        memoryMaintenanceBlocked: true,
        pendingRealWork: false,
        activeTurnReal: false,
        stoppingSince: nowMs,
      };
      if (activeDailyReset?.agentId === id) activeDailyReset = null;
      effects.push(forgetSessionId
        ? { type: "terminate_stalled", agentId: id, forgetSessionId }
        : a.sessionId !== null
          ? { type: "terminate_stalled", agentId: id, recordSessionId: a.sessionId }
          : { type: "terminate_stalled", agentId: id });
      continue;
    }

    const admissionTimeoutMs = Number.isFinite(a.turnSilence.normalBudgetMs)
      ? Math.min(state.staleThresholdMs, Math.max(a.turnSilence.normalBudgetMs * 4, 200))
      : state.staleThresholdMs;
    const expiredAdmission = a.status === "running"
      && a.pendingAdmissions.filter((entry) =>
        !entry.driverAcknowledged && nowMs - entry.admittedAt >= admissionTimeoutMs);
    if (expiredAdmission && expiredAdmission.length > 0 && a.execution.sessionInstanceId !== null) {
      agents[id] = {
        ...a,
        pendingAdmissions: a.pendingAdmissions.filter((entry) => !expiredAdmission.includes(entry)),
        status: "stopping",
        idleSince: null,
        memoryMaintenanceDirty: false,
        memoryMaintenanceInFlight: false,
        memoryMaintenanceBlocked: true,
        pendingRealWork: false,
        stoppingSince: nowMs,
      };
      if (activeDailyReset?.agentId === id) activeDailyReset = null;
      effects.push(...recoveryEffects(a, expiredAdmission));
      effects.push({
        type: "expire_admission",
        agentId: id,
        sessionInstanceId: a.execution.sessionInstanceId,
        commandIds: expiredAdmission.map((entry) => entry.commandId),
      });
      continue;
    }

    const resetStuck =
      a.resetting &&
      a.status !== "stopping" &&
      a.resettingSince !== null &&
      nowMs - a.resettingSince >= state.resetStuckThresholdMs;
    if (resetStuck) {
      agents[id] = { ...a, status: "stopping", idleSince: null, stoppingSince: nowMs };
      effects.push({ type: "terminate_stalled", agentId: id });
      continue;
    }

    const stoppingStuck =
      a.status === "stopping" &&
      a.stoppingSince !== null &&
      nowMs - a.stoppingSince >= state.stoppingStuckThresholdMs;
    if (stoppingStuck) {
      effects.push({ type: "force_exit", agentId: id, reason: "stopping_stuck" });
      continue;
    }

    const idleResetEligible =
      a.dailyMemoryReset !== false &&
      !sessionBlocksIdleCleanup(a) &&
      a.memoryMaintenanceDirty &&
      !a.memoryMaintenanceInFlight &&
      !a.memoryMaintenanceBlocked &&
      a.idleSince !== null &&
      a.sessionId !== null &&
      a.inbox.length === 0 &&
      a.pendingAdmissions.length === 0 &&
      !a.resetting &&
      state.idleResetTimeoutMs > 0 &&
      Number.isFinite(state.idleResetTimeoutMs) &&
      (
        (a.status === "idle" && lease.state === "detached") ||
        (a.status === "running" && lease.state === "none" && lease.lastTerminal !== null)
      );
    if (idleResetEligible && nowMs - a.idleSince! >= state.idleResetTimeoutMs) {
      const dailySlot = dailyResetSlotMs(nowMs, id);
      agents[id] = {
        ...a,
        idleSince: nowMs,
        memoryMaintenanceInFlight: true,
        ...(dailySlot ? { lastDailyResetDayKey: dailySlot.dayKey } : {}),
      };
      effects.push({ type: "maintain_idle_memory", agentId: id, sessionId: a.sessionId! });
      continue;
    }

    const agentIdleTimeoutMs = a.idleTimeoutMs ?? state.idleTimeoutMs;
    const idleSessionReady =
      lease.state === "none"
      && (
        (a.status === "running" && lease.lastTerminal !== null)
        || (a.status === "idle" && a.execution.sessionInstanceId !== null)
      );
    const idleEligible =
      !sessionBlocksIdleCleanup(a) &&
      idleSessionReady &&
      a.pendingAdmissions.length === 0 &&
      a.inbox.length === 0 &&
      agentIdleTimeoutMs > 0 &&
      Number.isFinite(agentIdleTimeoutMs);
    if (idleEligible && a.idleSince !== null && nowMs - a.idleSince >= agentIdleTimeoutMs) {
      // Preserve idleSince across process hibernation: the per-agent inactivity
      // clock continues until work arrives or its resumable session is reset.
      agents[id] = { ...a, status: "stopping", stoppingSince: nowMs };
      effects.push({ type: "stop", agentId: id, reason: "idle_timeout" });
    }
  }

  if (activeDailyReset) {
    const active = agents[activeDailyReset.agentId];
    if (
      !active
      || !active.memoryMaintenanceInFlight
      || nowMs - activeDailyReset.startedAtMs >= DAILY_RESET_ACTIVE_TIMEOUT_MS
    ) {
      activeDailyReset = null;
    }
  }

  if (!activeDailyReset && state.idleResetTimeoutMs > 0 && Number.isFinite(state.idleResetTimeoutMs)) {
    const dueDaily: Array<{ agentId: string; sessionId: string; dayKey: string; slotMs: number }> = [];
    for (const id of Object.keys(agents)) {
      const a = agents[id];
      if (
        a.dailyMemoryReset === false
        || !a.memoryMaintenanceDirty
        || a.memoryMaintenanceInFlight
        || a.memoryMaintenanceBlocked
        || a.sessionId === null
        || a.resetting
        || a.status === "stopping"
        || a.status === "starting"
        || isActivelyWorking(a)
        || a.inbox.length > 0
        || a.pendingAdmissions.length > 0
        || sessionBlocksIdleCleanup(a)
      ) continue;
      if (a.sessionStartedAtMs !== null && nowMs - a.sessionStartedAtMs < DAILY_RESET_MIN_SESSION_AGE_MS) continue;
      const slot = dailyResetSlotMs(nowMs, id);
      if (!slot || a.lastDailyResetDayKey === slot.dayKey || nowMs < slot.slotMs) continue;
      dueDaily.push({ agentId: id, sessionId: a.sessionId, dayKey: slot.dayKey, slotMs: slot.slotMs });
    }
    dueDaily.sort((a, b) => a.slotMs - b.slotMs || a.agentId.localeCompare(b.agentId));
    const next = dueDaily[0];
    if (next) {
      const target = agents[next.agentId];
      agents[next.agentId] = {
        ...target,
        lastDailyResetDayKey: next.dayKey,
        memoryMaintenanceInFlight: true,
      };
      activeDailyReset = { agentId: next.agentId, startedAtMs: nowMs };
      effects.push({
        type: "maintain_idle_memory",
        agentId: next.agentId,
        sessionId: next.sessionId,
        reason: "daily",
      });
    }
  }

  return { state: { ...state, agents, activeDailyReset }, effects };
}
