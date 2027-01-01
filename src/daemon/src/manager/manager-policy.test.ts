import { describe, it, expect } from "vitest";
import {
  reduceManager,
  createInitialManagerState,
  DAILY_RESET_ACTIVE_TIMEOUT_MS,
  DAILY_RESET_MIN_SESSION_AGE_MS,
  dailyResetSlotMs,
  DEFAULT_IDLE_RESET_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  isActivelyWorking,
  interruptedTurnMessage,
  type ManagerState,
  type AgentState,
  type AgentStatus,
  type TurnSilencePolicy,
} from "./manager-policy.js";

describe("interrupted turn recovery", () => {
  it("recovers once without replacing real queued work and rearms only for a new wake", () => {
    let state = reduceManager(createInitialManagerState(), { type: "register", agentId: "a" }).state;
    const exited = reduceManager(state, { type: "exit", agentId: "a", interrupted: true, nowMs: 10, terminationSemantics: "killed_stalled" });
    expect(exited.effects).toEqual([expect.objectContaining({ type: "spawn", messages: [interruptedTurnMessage("a", "killed_stalled", 10)] })]);
    state = exited.state;
    expect(reduceManager(state, { type: "exit", agentId: "a", interrupted: true }).effects).toEqual([]);
    state = reduceManager(state, { type: "wake", agentId: "a", message: { text: "new task" }, nowMs: 20 }).state;
    expect(state.agents.a.recoveryAttempted).toBe(false);
    const queued = { ...state, agents: { a: { ...state.agents.a, inbox: [{ id: "actual", text: "unread work" }] } } };
    expect(reduceManager(queued, { type: "exit", agentId: "a", interrupted: true }).effects).toEqual([
      expect.objectContaining({ type: "spawn", messages: [{ id: "actual", text: "unread work" }] }),
    ]);
  });
});

type ManagerEvent = Parameters<typeof reduceManager>[1];
type AgentMsg = Extract<ManagerEvent, { type: "wake" }>["message"];
type ExitExtra = Omit<Extract<ManagerEvent, { type: "exit" }>, "type" | "agentId">;
type TurnCompletedExtra = Partial<Omit<Extract<ManagerEvent, { type: "turn_completed" }>, "type" | "turnId" | "nowMs">>;

function register(state: ManagerState, agentId: string): ManagerState {
  return reduceManager(state, { type: "register", agentId }).state;
}

const SESSION_INSTANCE = "session-instance-a";

const tick = (state: ManagerState, nowMs: number) =>
  reduceManager(state, { type: "tick", nowMs });

const wake = (state: ManagerState, message: string | AgentMsg, nowMs: number, agentId = "a") =>
  reduceManager(state, {
    type: "wake",
    agentId,
    message: typeof message === "string" ? { text: message } : message,
    nowMs,
  });

const exitAgent = (state: ManagerState, extra?: ExitExtra, agentId = "a") =>
  reduceManager(state, { type: "exit", agentId, ...extra });

const attachSession = (
  state: ManagerState,
  nowMs: number,
  opts?: { agentId?: string; sessionInstanceId?: string; turnSilence?: TurnSilencePolicy },
) =>
  reduceManager(state, {
    type: "attach_session",
    agentId: opts?.agentId ?? "a",
    sessionInstanceId: opts?.sessionInstanceId ?? SESSION_INSTANCE,
    nowMs,
    ...(opts?.turnSilence ? { turnSilence: opts.turnSilence } : {}),
  });

const startTurn = (
  state: ManagerState,
  turnId: string,
  nowMs: number,
  opts?: { agentId?: string; sessionInstanceId?: string; commandIds?: string[] },
) =>
  reduceManager(state, {
    type: "turn_started",
    agentId: opts?.agentId ?? "a",
    sessionInstanceId: opts?.sessionInstanceId ?? SESSION_INSTANCE,
    turnId,
    commandIds: opts?.commandIds ?? [],
    nowMs,
  });

const closeSession = (state: ManagerState, sessionInstanceId = SESSION_INSTANCE, agentId = "a") =>
  reduceManager(state, { type: "session_closed", agentId, sessionInstanceId });

const backendSession = (
  state: ManagerState,
  sessionId: string,
  opts?: { agentId?: string; nowMs?: number },
) =>
  reduceManager(state, {
    type: "backend_session",
    agentId: opts?.agentId ?? "a",
    sessionId,
    ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });

const beginReset = (state: ManagerState, nowMs: number, agentId = "a") =>
  reduceManager(state, { type: "begin_reset", agentId, nowMs });

const resetSession = (state: ManagerState, agentId = "a") =>
  reduceManager(state, { type: "reset_session", agentId });

const queueDelivery = (state: ManagerState, messages: AgentMsg[], agentId = "a") =>
  reduceManager(state, { type: "queue_delivery", agentId, messages });

const patchAgent = (state: ManagerState, patch: Partial<AgentState>, agentId = "a"): ManagerState => ({
  ...state,
  agents: { ...state.agents, [agentId]: { ...state.agents[agentId]!, ...patch } },
});

function spawnRoot(
  state: ManagerState,
  nowMs: number,
  turnId = "turn-a",
  turnSilence?: TurnSilencePolicy,
  opts?: { agentId?: string; sessionInstanceId?: string },
): ManagerState {
  const agentId = opts?.agentId ?? "a";
  const sessionInstanceId = opts?.sessionInstanceId ?? SESSION_INSTANCE;
  let next = attachSession(state, nowMs, { agentId, sessionInstanceId, turnSilence }).state;
  next = startTurn(next, turnId, nowMs, { agentId, sessionInstanceId }).state;
  return reduceManager(next, { type: "spawned", agentId, nowMs }).state;
}

function bootRunningAgent(opts: {
  state?: ManagerState;
  agentId?: string;
  sessionInstanceId?: string;
  wakeAt?: number;
  spawnAt?: number;
  turnId?: string;
  message?: AgentMsg;
  sessionId?: string;
  backendSessionAt?: number;
  turnSilence?: TurnSilencePolicy;
  completeAt?: number;
  completeExtra?: TurnCompletedExtra;
} = {}): ManagerState {
  const agentId = opts.agentId ?? "a";
  const sessionInstanceId = opts.sessionInstanceId ?? SESSION_INSTANCE;
  const wakeAt = opts.wakeAt ?? 0;
  const spawnAt = opts.spawnAt ?? wakeAt;
  const turnId = opts.turnId ?? "turn-a";
  let next = register(opts.state ?? createInitialManagerState(), agentId);
  next = wake(next, opts.message ?? { text: "m1" }, wakeAt, agentId).state;
  next = spawnRoot(next, spawnAt, turnId, opts.turnSilence, { agentId, sessionInstanceId });
  if (opts.sessionId) {
    next = backendSession(next, opts.sessionId, { agentId, nowMs: opts.backendSessionAt }).state;
  }
  if (opts.completeAt !== undefined) {
    next = completeRoot(next, turnId, opts.completeAt, {
      agentId,
      sessionInstanceId,
      ...opts.completeExtra,
    }).state;
  }
  return next;
}

function completeRoot(
  state: ManagerState,
  turnId: string,
  nowMs: number,
  extra?: TurnCompletedExtra,
) {
  return reduceManager(state, {
    type: "turn_completed",
    agentId: "a",
    sessionInstanceId: SESSION_INSTANCE,
    turnId,
    nowMs,
    ...extra,
  });
}

function workRoot(
  state: ManagerState,
  turnId: string,
  nowMs: number,
  sessionInstanceId = SESSION_INSTANCE,
): ManagerState {
  return reduceManager(state, {
    type: "turn_work",
    agentId: "a",
    sessionInstanceId,
    turnId,
    nowMs,
  }).state;
}

function startAdmission(
  state: ManagerState,
  commandId: string,
  nowMs: number,
  opts?: string | {
    sessionInstanceId?: string;
    exactAgentMsg?: AgentMsg;
    mode?: "idle" | "busy";
    requeueOnFailure?: boolean;
  },
): ManagerState {
  const resolved = typeof opts === "string" ? { sessionInstanceId: opts } : (opts ?? {});
  return reduceManager(state, {
    type: "admission_started",
    agentId: "a",
    sessionInstanceId: resolved.sessionInstanceId ?? SESSION_INSTANCE,
    commandId,
    exactAgentMsg: resolved.exactAgentMsg ?? { id: commandId, text: commandId },
    mode: resolved.mode ?? "idle",
    requeueOnFailure: resolved.requeueOnFailure ?? true,
    nowMs,
  }).state;
}

function settleAdmission(
  state: ManagerState,
  commandId: string,
  outcome: "accepted" | "failed" | "rejected",
  opts?: { sessionInstanceId?: string; nowMs?: number },
) {
  return reduceManager(state, {
    type: "admission_settled",
    agentId: "a",
    sessionInstanceId: opts?.sessionInstanceId ?? SESSION_INSTANCE,
    commandId,
    outcome,
    ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
  });
}

function toolEvent(
  state: ManagerState,
  type: "turn_tool_started" | "turn_tool_finished",
  turnId: string,
  nowMs: number,
  opts?: { sessionInstanceId?: string; callId?: string },
): ManagerState {
  return reduceManager(state, {
    type,
    agentId: "a",
    sessionInstanceId: opts?.sessionInstanceId ?? SESSION_INSTANCE,
    turnId,
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    nowMs,
  }).state;
}

function hibernateAgent(state: ManagerState, tickAt: number, exitExtra?: ExitExtra): ManagerState {
  let next = tick(state, tickAt).state;
  next = closeSession(next).state;
  return exitAgent(next, exitExtra).state;
}

function startMaintenanceTurn(
  state: ManagerState,
  cmdId: string,
  turnId: string,
  startAt: number,
  opts?: { attach?: boolean },
): ManagerState {
  const msg: AgentMsg = { id: cmdId, text: "maintain", memoryMaintenance: true };
  let next = wake(state, msg, startAt).state;
  const admitAt = opts?.attach ? startAt + 1 : startAt;
  if (opts?.attach) next = attachSession(next, admitAt).state;
  next = startAdmission(next, cmdId, admitAt, { exactAgentMsg: msg, requeueOnFailure: false });
  next = startTurn(next, turnId, admitAt + 1, { commandIds: [cmdId] }).state;
  if (opts?.attach) next = reduceManager(next, { type: "spawned", agentId: "a", nowMs: admitAt + 1 }).state;
  return next;
}

describe("reduceManager — single-flight spawn", () => {
  it("defaults to 30-minute process hibernation and 3-hour idle memory maintenance", () => {
    const state = createInitialManagerState();
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(30 * 60 * 1_000);
    expect(DEFAULT_IDLE_RESET_TIMEOUT_MS).toBe(3 * 60 * 60 * 1_000);
    expect(state).toMatchObject({
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      idleResetTimeoutMs: DEFAULT_IDLE_RESET_TIMEOUT_MS,
    });
  });

  it("ignores a stale session close", () => {
    let state = register(createInitialManagerState(), "a");
    state = spawnRoot(state, 1);
    const result = reduceManager(state, {
      type: "session_closed",
      agentId: "a",
      sessionInstanceId: "stale-session",
    });
    expect(result).toEqual({ state, effects: [] });
  });

  it("first wake from idle spawns; second wake while starting does NOT spawn again", () => {
    const s = register(createInitialManagerState(), "a");

    const r1 = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m1" }, nowMs: 1 });
    expect(r1.effects).toEqual([{ type: "spawn", agentId: "a", messages: [{ text: "m1" }], resumeSessionId: null }]);
    expect(r1.state.agents.a.status).toBe("starting");

    // Mid-start second wake: queue only, no second spawn (single-flight).
    const r2 = reduceManager(r1.state, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 2 });
    expect(r2.effects).toEqual([]);
    expect(r2.state.agents.a.inbox.map((m) => m.text)).toEqual(["m2"]);
  });

  it("drops a wake for an unknown (unregistered) agent", () => {
    const s = createInitialManagerState();
    const r = reduceManager(s, { type: "wake", agentId: "ghost", message: { text: "x" }, nowMs: 1 });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.ghost).toBeUndefined();
  });
});

describe("reduceManager — steering a running persistent agent", () => {
  it("direct (Pi profile): wake while running+turnActive still steers as busy immediately — regression guard, gating must not affect non-gated drivers", () => {
    const s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 }); // running, turnActive

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 3 });
    expect(r.effects).toEqual([{ type: "send", agentId: "a", message: { text: "m2" }, mode: "busy" }]);
    // Never held for a direct driver.
    expect(r.effects.some((e) => (e.type as string) === "gated_hold")).toBe(false);
  });

  it("gated: wake while running but turnActive=false steers as idle immediately — unchanged from today", () => {
    const s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, completeAt: 3 }); // running, turnActive=false, idle

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 4 });
    expect(r.effects).toEqual([{ type: "send", agentId: "a", message: { text: "m2" }, mode: "idle" }]);
  });

  it("re-waking a hibernating-but-alive persistent agent (running, turnActive=false) sets turnActive=true on commit — mirrors onTurnEnd's redeliver branch", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, completeAt: 3 }); // running, turnActive=false, idle

    expect(s.agents.a.turnActive).toBe(false);
    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 4 });
    expect(r.state.agents.a.turnActive).toBe(false);
    s = startAdmission(r.state, "m2", 4);
    expect(s.agents.a.turnActive).toBe(true);
  });

  it("restores an idle delivery to the inbox when the session rejects admission", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, completeAt: 3, message: { id: "one", text: "first" } });
    s = wake(s, { id: "two", text: "retry me" }, 4).state;
    s = startAdmission(s, "two", 4);
    expect(s.agents.a).toMatchObject({ turnActive: true, inbox: [] });

    const failed = settleAdmission(s, "two", "failed");
    expect(failed.effects).toEqual([{
      type: "requeue_delivery",
      agentId: "a",
      message: { id: "two", text: "two" },
      mode: "idle",
    }]);
    const rejected = reduceManager(failed.state, {
      type: "delivery_rejected",
      agentId: "a",
      message: { id: "two", text: "two" },
      mode: "idle",
    });
    expect(rejected.effects).toEqual([]);
    expect(rejected.state.agents.a).toMatchObject({
      turnActive: false,
      lastDeliverAt: null,
      inbox: [{ id: "two", text: "two" }],
    });
  });
});

describe("reduceManager — turn_end behavior", () => {
  it("retains a failed admission through a stopping terminal and the replacement spawn", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(50), message: { id: "first", text: "first" } });
    const message = {
      id: "retry", seq: 2, text: "retry",
      preparedInput: { id: "retry", kind: "user" as const, text: "[original time] retry\n\nfooter", sequence: 2 },
    };
    s = startAdmission(s, message.id, 1, { exactAgentMsg: message, mode: "busy" });
    s = tick(s, 100).state;
    expect(s.agents.a.status).toBe("stopping");
    const failed = settleAdmission(s, message.id, "failed");
    expect(failed.effects).toEqual([{ type: "requeue_delivery", agentId: "a", message, mode: "busy" }]);
    s = reduceManager(failed.state, { type: "delivery_rejected", agentId: "a", message, mode: "busy" }).state;
    const ended = completeRoot(s, "turn-a", 101);
    expect(ended.effects).toEqual([]);
    expect(ended.state.agents.a).toMatchObject({
      status: "stopping",
      inbox: [message],
      idleSince: null,
      turnActive: false,
    });
    const duplicate = completeRoot(ended.state, "turn-a", 102);
    expect(duplicate.state).toBe(ended.state);
    expect(duplicate.effects).toEqual([]);
    s = closeSession(ended.state).state;
    expect(s.agents.a.inbox).toEqual([message]);
    const exited = exitAgent(s);
    expect(exited.effects).toEqual([{ type: "spawn", agentId: "a", messages: [message], resumeSessionId: null }]);
  });

  it("does not drain a matching terminal during reset or initial startup", () => {
    for (const status of ["starting", "running"] as const) {
      let s = bootRunningAgent({ message: { id: "first", text: "first" } });
      const message = { id: "next", text: "next" };
      s = patchAgent(s, { status, resetting: status === "running", inbox: [message] });
      const ended = completeRoot(s, "turn-a", 1);
      expect(ended.effects).toEqual([]);
      expect(ended.state.agents.a.inbox).toEqual([message]);
      expect(ended.state.agents.a.idleSince).toBeNull();
    }
  });

  it("lets a current reset replacement start and drain the common FIFO once", () => {
    let s = register(createInitialManagerState(), "a");
    s = beginReset(s, 0).state;
    s = wake(s, { id: "first", text: "reset" }, 1).state;
    const messages = [{ id: "second", text: "second" }, { id: "third", text: "third" }];
    s = queueDelivery(s, messages).state;
    s = wake(s, { id: "fourth", text: "fourth" }, 2).state;
    s = attachSession(s, 3).state;
    s = startTurn(s, "new-root", 3, { commandIds: ["first"] }).state;
    expect(s.agents.a.resetting).toBe(true);
    const started = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 4 });
    expect(started.state.agents.a).toMatchObject({
      status: "running",
      resetting: false,
      resettingSince: null,
      inbox: [],
    });
    expect(started.effects).toEqual([...messages, { id: "fourth", text: "fourth" }].map((message) => ({
      type: "send", agentId: "a", message, mode: "busy",
    })));
    const repeated = reduceManager(started.state, { type: "spawned", agentId: "a", nowMs: 5 });
    expect(repeated.state).toBe(started.state);
    expect(repeated.effects).toEqual([]);
  });

  it("does not revive a stopping owner from a late start receipt", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(50), message: { id: "first", text: "first" } });
    s = tick(s, 100).state;
    s = wake(s, { id: "next", text: "next" }, 101).state;
    const late = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 102 });
    expect(late.state).toBe(s);
    expect(late.effects).toEqual([]);
    expect(late.state.agents.a).toMatchObject({ status: "stopping", inbox: [{ id: "next", text: "next" }] });
  });

  it("preserves a deferred batch's FIFO and deduplicates existing IDs", () => {
    let s = register(createInitialManagerState(), "a");
    const later = { id: "later", text: "later" };
    s = queueDelivery(s, [later]).state;
    const older = [{ id: "one", text: "one" }, { id: "two", text: "two" }];
    const queued = queueDelivery(s, [...older, older[0]!, later]);
    expect(queued.effects).toEqual([]);
    expect(queued.state.agents.a.inbox).toEqual([...older, later]);
  });

  it("restores a failed batch in order while retaining the already requeued prepared input", () => {
    let s = register(createInitialManagerState(), "a");
    const raw = { id: "failed", seq: 2, text: "raw" };
    const prepared = {
      ...raw,
      preparedInput: { id: "failed", kind: "user" as const, text: "original decorated input", sequence: 2 },
    };
    const tail = { id: "tail", text: "tail" };
    const newer = { id: "newer", text: "newer" };
    s = queueDelivery(s, [prepared, newer]).state;
    const restored = queueDelivery(s, [raw, tail, raw]);
    expect(restored.effects).toEqual([]);
    expect(restored.state.agents.a.inbox).toEqual([prepared, tail, newer]);
    expect(restored.state.agents.a.inbox[0]).toBe(prepared);
  });

  it("persistent with queued messages delivers them as a fresh idle turn", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    // Simulate a message arriving then the turn ending with it still queued:
    s = patchAgent(s, { inbox: [{ text: "queued" }] });

    const r = completeRoot(s, "turn-a", 5);
    expect(r.effects).toEqual([{ type: "send", agentId: "a", message: { text: "queued" }, mode: "idle" }]);
    expect(r.state.agents.a.turnActive).toBe(false);
  });

  it("persistent with empty inbox goes idle and starts the idle clock", () => {
    const s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });

    const r = completeRoot(s, "turn-a", 5);
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.turnActive).toBe(false);
    expect(r.state.agents.a.idleSince).toBe(5);
  });
});

describe("reduceManager — tick: stall + idle hibernation", () => {
  it("allows one same-session stall recovery, then forgets that backend session on a repeat stall", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100),
      message: { id: "m1", text: "m1" },
      turnId: "turn-1",
      sessionId: "sess-poison",
    });

    const firstStall = tick(s, 100);
    expect(firstStall.effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
      recordSessionId: "sess-poison",
    }]);
    expect(firstStall.state.agents.a).toMatchObject({
      sessionId: "sess-poison",
      stalledSessionId: "sess-poison",
    });

    s = completeRoot(firstStall.state, "turn-1", 101, {
      endReason: "errored",
      terminationCause: "killed_stalled",
    }).state;
    expect(s.agents.a.stalledSessionId).toBe("sess-poison");
    s = wake(s, { id: "m2", text: "m2" }, 102).state;
    const respawn = exitAgent(s);
    expect(respawn.effects).toContainEqual({
      type: "spawn",
      agentId: "a",
      messages: [{ id: "m2", text: "m2" }],
      resumeSessionId: "sess-poison",
    });

    s = spawnRoot(respawn.state, 103, "turn-2", undefined, { sessionInstanceId: "session-instance-2" });
    s = backendSession(s, "sess-poison").state;

    const secondStall = tick(s, 203);
    expect(secondStall.effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
      forgetSessionId: "sess-poison",
    }]);
    expect(secondStall.state.agents.a.sessionId).toBeNull();
    expect(secondStall.state.agents.a.stalledSessionId).toBeNull();

    s = wake(secondStall.state, { id: "m3", text: "m3" }, 204).state;
    expect(exitAgent(s).effects).toContainEqual({
      type: "spawn",
      agentId: "a",
      messages: [{ id: "m3", text: "m3" }],
      resumeSessionId: null,
    });
  });

  it("resets the stall breaker after a clean completion or a different backend session", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), turnId: "turn-1", sessionId: "sess-1" });
    s = tick(s, 100).state;
    expect(s.agents.a.stalledSessionId).toBe("sess-1");

    const clean = completeRoot(s, "turn-1", 101);
    expect(clean.effects).toEqual([
      {
        type: "clear_stall_recovery",
        agentId: "a",
        sessionId: "sess-1",
      },
    ]);
    s = clean.state;
    expect(s.agents.a.stalledSessionId).toBeNull();

    s = patchAgent(s, { stalledSessionId: "sess-1" });
    s = backendSession(s, "sess-2").state;
    expect(s.agents.a.stalledSessionId).toBeNull();
    expect(s.agents.a.sessionId).toBe("sess-2");
  });

  it("rolls back attempt/fence transitions and keeps a failed clear fail-closed", () => {
    const stallFailed = (state: ManagerState, transition: "attempt" | "fence" | "clear") =>
      reduceManager(state, {
        type: "stall_control_failed",
        agentId: "a",
        sessionId: "sess-poison",
        transition,
      }).state;

    let s = bootRunningAgent({ state: createInitialManagerState(100), turnId: "turn-1", sessionId: "sess-poison" });

    s = stallFailed(tick(s, 100).state, "attempt");
    expect(s.agents.a).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: null,
      stoppingSince: null,
    });

    s = patchAgent(s, { stalledSessionId: "sess-poison" });
    const repeated = tick(s, 101).state;
    expect(repeated.agents.a).toMatchObject({ status: "stopping", sessionId: null, stalledSessionId: null });
    s = stallFailed(repeated, "fence");
    expect(s.agents.a).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: "sess-poison",
      stoppingSince: null,
    });

    const completed = completeRoot(s, "turn-1", 102).state;
    expect(completed.agents.a.stalledSessionId).toBeNull();
    s = stallFailed(completed, "clear");
    expect(s.agents.a.stalledSessionId).toBe("sess-poison");
  });

  it("terminates a stalled per-turn agent past the stale threshold", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100) }); // staleThresholdMs = 100, lastProgressAt=0, turnActive

    const r = reduceManager(s, { type: "tick", nowMs: 200 });
    expect(r.effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT stall before the threshold", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100) });
    expect(reduceManager(s, { type: "tick", nowMs: 50 }).effects).toEqual([]);
  });

  it("keeps a high-reasoning turn alive through 112s of semantic silence without consuming the breaker", () => {
    const silence: TurnSilencePolicy = {
      nativeIdleTimeoutMs: 300_000,
      daemonGraceMs: 60_000,
      recoveryGraceMs: 60_000,
      maxRecoveryExtensions: 1,
      normalBudgetMs: 360_000,
    };
    let s = bootRunningAgent({
      message: { text: "reason" },
      turnId: "reasoning-turn",
      turnSilence: silence,
      sessionId: "sess-reasoning",
    });

    expect(reduceManager(s, { type: "tick", nowMs: 112_000 }).effects).toEqual([]);
    s = reduceManager(s, {
      type: "runtime_signal",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "reasoning-turn",
      kind: "thinking",
      phase: "inference",
      nowMs: 112_000,
    }).state;

    expect(s.agents.a).toMatchObject({
      status: "running",
      stalledSessionId: null,
      lastProgressAt: 0,
      lastNativeActivityAt: 112_000,
      lastNativeActivityKind: "thinking",
      runtimePhase: "inference",
    });
    expect(s.agents.a.execution.lease).toMatchObject({
      nativeDeadlineAt: 472_000,
      recoveryExtensionsUsed: 0,
    });
    expect(reduceManager(s, { type: "tick", nowMs: 471_999 }).effects).toEqual([]);
    expect(reduceManager(s, { type: "tick", nowMs: 472_000 }).effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
      recordSessionId: "sess-reasoning",
    }]);
  });

  it("bounds recovery extensions and replenishes one only after semantic progress", () => {
    const silence: TurnSilencePolicy = {
      nativeIdleTimeoutMs: 100,
      daemonGraceMs: 20,
      recoveryGraceMs: 50,
      maxRecoveryExtensions: 1,
      normalBudgetMs: 120,
    };
    let s = bootRunningAgent({
      message: { text: "retry" },
      turnId: "retry-turn",
      turnSilence: silence,
    });

    const recovery = (state: ManagerState, nowMs: number): ManagerState => reduceManager(state, {
      type: "runtime_signal",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "retry-turn",
      kind: "recovery",
      phase: "recovery",
      nowMs,
    }).state;

    s = recovery(s, 110);
    expect(s.agents.a.execution.lease).toMatchObject({ nativeDeadlineAt: 160, recoveryExtensionsUsed: 1 });
    s = recovery(s, 150);
    expect(s.agents.a.execution.lease).toMatchObject({ nativeDeadlineAt: 160, recoveryExtensionsUsed: 1 });
    expect(reduceManager(s, { type: "tick", nowMs: 159 }).effects).toEqual([]);

    s = workRoot(s, "retry-turn", 159);
    expect(s.agents.a.execution.lease).toMatchObject({ nativeDeadlineAt: 279, recoveryExtensionsUsed: 0 });
    s = recovery(s, 270);
    expect(s.agents.a.execution.lease).toMatchObject({ nativeDeadlineAt: 320, recoveryExtensionsUsed: 1 });
    s = recovery(s, 310);
    expect(s.agents.a.execution.lease).toMatchObject({ nativeDeadlineAt: 320, recoveryExtensionsUsed: 1 });
    expect(reduceManager(s, { type: "tick", nowMs: 319 }).effects).toEqual([]);
    expect(reduceManager(s, { type: "tick", nowMs: 320 }).effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
    }]);
  });

  it("fences tool blockers to the current root, clears them on reset, and restores a full stale window", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), message: { text: "root" }, turnId: "root-turn" });
    s = toolEvent(s, "turn_tool_started", "root-turn", 10);
    expect(s.agents.a.execution.lease).toMatchObject({
      state: "active",
      lastWorkAt: 10,
      outstandingToolUses: 1,
    });

    const blocked = s;
    s = toolEvent(s, "turn_tool_finished", "child-turn", 20);
    expect(s).toBe(blocked);
    s = toolEvent(s, "turn_tool_finished", "root-turn", 30, { sessionInstanceId: "stale-session" });
    expect(s).toBe(blocked);
    expect(tick(s, 200).effects).toEqual([]);

    s = beginReset(s, 210).state;
    expect(s.agents.a.execution.lease).toEqual({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 10,
      nativeDeadlineAt: 110,
      recoveryExtensionsUsed: 0,
    });
    const resetting = s;
    s = toolEvent(s, "turn_tool_started", "root-turn", 220);
    expect(s).toBe(resetting);

    let finished = bootRunningAgent({
      state: createInitialManagerState(100),
      message: { text: "root" },
      turnId: "root-turn",
    });
    finished = toolEvent(finished, "turn_tool_started", "root-turn", 10);
    finished = toolEvent(finished, "turn_tool_finished", "root-turn", 60);
    expect(finished.agents.a.execution.lease).toEqual({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 60,
      nativeDeadlineAt: 160,
      recoveryExtensionsUsed: 0,
    });
    expect(tick(finished, 159).effects).toEqual([]);
    expect(tick(finished, 160).effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
  });

  it("settles identified tool blockers exactly once across duplicate and late lifecycle events", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), message: { text: "root" }, turnId: "root-turn" });

    s = toolEvent(s, "turn_tool_started", "root-turn", 10, { callId: "call-1" });
    s = toolEvent(s, "turn_tool_started", "root-turn", 20, { callId: "call-1" });
    s = toolEvent(s, "turn_tool_started", "root-turn", 30, { callId: "call-2" });
    expect(s.agents.a.execution.lease).toMatchObject({
      outstandingToolUses: 2,
      outstandingToolCallIds: ["call-1", "call-2"],
      lastWorkAt: 30,
    });

    const leaseBeforeAnonymousFinish = s.agents.a.execution.lease;
    s = toolEvent(s, "turn_tool_finished", "root-turn", 35);
    expect(s.agents.a.execution.lease).toEqual(leaseBeforeAnonymousFinish);
    expect(s.agents.a.execution.lease.state === "active" ? s.agents.a.execution.lease.lastWorkAt : undefined).toBe(30);

    s = toolEvent(s, "turn_tool_finished", "root-turn", 40, { callId: "call-1" });
    s = toolEvent(s, "turn_tool_finished", "root-turn", 50, { callId: "call-1" });
    expect(s.agents.a.execution.lease).toMatchObject({
      outstandingToolUses: 1,
      outstandingToolCallIds: ["call-2"],
      lastWorkAt: 40,
    });
    expect(tick(s, 500).effects).toEqual([]);

    s = toolEvent(s, "turn_tool_finished", "root-turn", 60, { callId: "call-2" });
    expect(s.agents.a.execution.lease).toEqual({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 60,
      nativeDeadlineAt: 160,
      recoveryExtensionsUsed: 0,
    });
  });

  it("reopens a completed root for a late identified tool start", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100),
      message: { text: "root" },
      turnId: "root-turn",
      completeAt: 10,
    });

    s = toolEvent(s, "turn_tool_started", "root-turn", 20, { callId: "late-call" });

    expect(s.agents.a.execution.lease).toEqual({
      state: "suspect_active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 20,
      nativeDeadlineAt: 120,
      recoveryExtensionsUsed: 0,
      outstandingToolUses: 1,
      outstandingToolCallIds: ["late-call"],
      reason: "work_after_terminal",
    });
  });

  it("stops a persistent agent that sat idle past the idle timeout (sessionId preserved)", () => {
    const s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });

    const r = tick(s, 200);
    expect(r.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(r.state.agents.a.sessionId).toBe("sess-1"); // preserved for resume
  });

  it("keeps the idle clock across hibernation and requests memory maintenance without resetting", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });

    const hibernating = tick(s, 100);
    expect(hibernating.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(hibernating.state.agents.a).toMatchObject({ status: "stopping", idleSince: 0 });

    s = closeSession(hibernating.state).state;
    expect(s.agents.a.idleSince).toBe(0);
    s = exitAgent(s).state;
    expect(s.agents.a).toMatchObject({ status: "idle", idleSince: 0, sessionId: "sess-1" });
    expect(tick(s, 999).effects).toEqual([]);

    const due = tick(s, 1_000);
    expect(due.effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
    expect(due.state.agents.a).toMatchObject({ status: "idle", sessionId: "sess-1", idleSince: 1_000 });
    expect(tick(due.state, 1_001).effects).toEqual([]);
  });

  it("cancels the idle reset clock when a new message wakes a hibernated agent", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = hibernateAgent(s, 100);

    const wakeRes = wake(s, "new work", 500);
    expect(wakeRes.effects).toEqual([{
      type: "spawn",
      agentId: "a",
      messages: [{ text: "new work" }],
      resumeSessionId: "sess-1",
    }]);
    expect(wakeRes.state.agents.a.idleSince).toBeNull();
    expect(tick(wakeRes.state, 2_000).effects).toEqual([]);
  });

  it("requests maintenance for a quiescent session and suppresses adjacent ticks", () => {
    const s = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    const due = tick(s, 100);
    expect(due.effects).toEqual([{ type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" }]);
    expect(due.state.agents.a).toMatchObject({ status: "running", sessionId: "sess-1", resetting: false });
    expect(tick(due.state, 101).effects).toEqual([]);
  });

  it("root progress after a stale turn_end restores active work and cancels idle hibernation", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(10_000, 100) });

    // Models the pre-fix ownership corruption: a child completion was mistaken
    // for the root terminal, but the parent keeps emitting real tool/content
    // progress well past the idle timeout.
    s = completeRoot(s, "turn-a", 10).state;
    expect(s.agents.a).toMatchObject({ turnActive: false, idleSince: 10 });
    s = workRoot(s, "turn-a", 50);
    expect(s.agents.a).toMatchObject({ turnActive: true, idleSince: null, lastProgressAt: 50 });
    s = workRoot(s, "turn-a", 250);
    expect(tick(s, 500).effects).toEqual([]);

    // A genuine later root completion still arms and executes normal idle stop.
    s = completeRoot(s, "turn-a", 501).state;
    expect(tick(s, 700).effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
  });

  it("rejects stale/child turn terminals and activity outside the canonical execution lease", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(10_000, 100), turnId: "root-turn" });

    const beforeChildTerminal = s;
    s = completeRoot(s, "child-turn", 10).state;
    expect(s).toBe(beforeChildTerminal);
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "root-turn", idleSince: null });

    s = completeRoot(s, "root-turn", 20).state;
    s = workRoot(s, "child-turn", 30);
    expect(s.agents.a).toMatchObject({ turnActive: false, turnId: "root-turn", idleSince: 20 });

    s = workRoot(s, "root-turn", 40);
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "root-turn", idleSince: null });
  });

  it("does not let a duplicate previous terminal end a newly delivered turn before its identity is established", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(10_000, 100),
      message: { text: "first" },
      turnId: "turn-1",
      completeAt: 2,
    });
    s = wake(s, "second", 3).state;
    s = startAdmission(s, "second", 3);
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "turn-1", lastDeliverAt: 3 });

    const beforeDuplicate = s;
    s = completeRoot(s, "turn-1", 4).state;
    expect(s).toBe(beforeDuplicate);
    s = startTurn(s, "turn-2", 5, { commandIds: ["second"] }).state;
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "turn-2" });
  });

  it("idle timeout of 0 disables hibernation", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100_000, 0), completeAt: 0 });
    expect(tick(s, 10_000).effects).toEqual([]);
  });
});

// The suspected-deaf detector catches the
// gated-no-further-turn_end permanent orphan that slips BOTH existing tick
// predicates. Reproduces Olivia's wedge: a gated agent turn-ends idle, a later
// wake drain-sends (stamping lastDeliverAt, re-arming turnActive), then the
// process goes deaf — no progress, no turn_end, no exit ever follows.
describe("reduceManager — admission timeout", () => {
  // Build the exact orphan tuple: running, turnActive (from the drain-send),
  // inbox empty (drained), lastDeliverAt > lastProgressAt, past the threshold.
  function toDeafOrphan(staleMs = 100) {
    let s = bootRunningAgent({
      state: createInitialManagerState(staleMs),
      sessionId: "sess-1",
      completeAt: 10,
    });
    // A later wake on the now-idle turn drain-sends into the (about-to-go-deaf)
    // process: stamps lastDeliverAt=20, re-arms turnActive, drains the inbox.
    s = wake(s, { id: "m2", text: "m2" }, 20).state;
    s = startAdmission(s, "m2", 20);
    return s;
  }

  it("terminates a gated agent whose delivery got no process response past the threshold", () => {
    const s = toDeafOrphan();
    expect(s.agents.a.turnActive).toBe(true);
    expect(s.agents.a.inbox.length).toBe(0); // drained — slips stalled's gated sub-clause
    expect(s.agents.a.lastDeliverAt).toBe(20);
    expect(s.agents.a.lastProgressAt).toBe(10); // deliver newer than last progress

    const r = tick(s, 200);
    expect(r.effects).toEqual([
      { type: "requeue_delivery", agentId: "a", message: { id: "m2", text: "m2" }, mode: "idle" },
      {
        type: "expire_admission",
        agentId: "a",
        sessionInstanceId: SESSION_INSTANCE,
        commandIds: ["m2"],
      },
    ]);
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT terminate before the stale window elapses after delivery", () => {
    const s = toDeafOrphan();
    expect(tick(s, 100).effects).toEqual([]); // 100-20 < 100
  });

  it("does NOT flag a healthy agent whose process reported progress after the delivery", () => {
    let s = toDeafOrphan();
    s = settleAdmission(s, "m2", "failed").state;
    expect(tick(s, 200).effects).toEqual([]);
  });

  it("does NOT flag a fresh agent that never had a delivery (lastDeliverAt null)", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100) });
    expect(s.agents.a.lastDeliverAt).toBeNull();
    s = completeRoot(s, "turn-a", 1).state;
    expect(tick(s, 200).effects).toEqual([]);
  });

  it("clears lastDeliverAt across a respawn (no cross-lifecycle stale suspicion)", () => {
    let s = toDeafOrphan();
    // The orphan gets terminated → exit → onExit; then respawn. lastDeliverAt
    // must be null again so the next lifecycle starts clean.
    s = tick(s, 200).state; // → stopping + terminate
    s = exitAgent(s).state;
    expect(s.agents.a.lastDeliverAt).toBeNull();
  });
});

// The reset-stuck reconciliation closes the reset window (`resetting`) only
// via `enterStable` at a stable running/idle
// state; if the converging event never arrives the agent wedges in `starting`
// with `resetting` stuck true — invisible to the three running-keyed onTick
// predicates. This watchdog is the ONLY thing that catches it.
describe("reduceManager — tick: reset-stuck reconcile (batch D)", () => {
  // Build a reset that respawned but never reached `running`: begin_reset →
  // queued rewake → exit (onExit respawns into `starting`, resetting STAYS true
  // per batch C) → no `spawned` ever arrives. resettingSince is the begin_reset
  // stamp; the respawn is still inside the same never-closed window.
  function toResetStuckOrphan(resetStuckMs = 100) {
    let s = bootRunningAgent({ state: createInitialManagerState(100_000, 100_000, resetStuckMs) }); // running
    s = beginReset(s, 10).state; // resetting, resettingSince=10
    s = reduceManager(s, { type: "rewake_after_reset", agentId: "a", message: { text: "rewake" } }).state;
    s = exitAgent(s).state; // onExit → respawn, status=starting, resetting stays
    return s;
  }

  it("escalates a reset that never converged (resetting stuck in starting past the threshold)", () => {
    const s = toResetStuckOrphan();
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.resetting).toBe(true);
    expect(s.agents.a.resettingSince).toBe(10);

    // now - resettingSince = 200 - 10 = 190 >= 100 → escalate.
    const r = tick(s, 200);
    expect(r.effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT escalate before the reset-stuck threshold elapses", () => {
    const s = toResetStuckOrphan();
    // now - resettingSince = 100 - 10 = 90 < 100 → not yet.
    expect(tick(s, 100).effects).toEqual([]);
  });

  it("does NOT re-escalate every tick while the forced exit is in flight (stopping guard)", () => {
    let s = toResetStuckOrphan();
    s = tick(s, 200).state; // → stopping + terminate
    expect(s.agents.a.status).toBe("stopping");
    // Next tick before the exit lands: resetting still true, but status is
    // stopping → guard blocks a second terminate_stalled (no storm).
    expect(tick(s, 210).effects).toEqual([]);
  });

  it("stops firing once the reset converges (enterStable clears resetting)", () => {
    let s = toResetStuckOrphan();
    // The respawn finally reaches running → spawned → enterStable clears the
    // reset window. The reconcile must go quiet.
    s = spawnRoot(s, 150);
    expect(s.agents.a.resetting).toBe(false);
    expect(s.agents.a.resettingSince).toBeNull();
    expect(tick(s, 10_000).effects).toEqual([]);
  });

  it("re-escalates on a later tick if the forced exit's respawn wedges again", () => {
    let s = toResetStuckOrphan();
    s = tick(s, 200).state; // → stopping + terminate
    // A new wake arrives during the still-open reset window — gated to inbox
    // (onWake's reset gate), NOT delivered. So the forced exit's onExit has
    // queued work → respawns into `starting` again, resetting still true (the
    // reset STILL hasn't converged). Without the new wake the first onExit would
    // have drained the sole rewake and settled idle = converged (correct); the
    // re-wedge only exists when there's fresh queued work each cycle.
    s = wake(s, "m2", 210).state;
    s = exitAgent(s).state;
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.resetting).toBe(true);
    // A later tick past the (unchanged, begin_reset-stamped) window fires anew.
    const r = tick(s, 400);
    expect(r.effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
  });

  it("does NOT escalate a normal (converged) agent with resetting false", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100_000, 100_000, 100) }); // running, resetting=false
    expect(tick(s, 10_000).effects).toEqual([]);
  });
});

// The stopping-wedge guard covers the case where a
// stop/terminate set status=stopping expecting an `exit` that never arrived
// (no-op stop / kill didn't take). No other predicate keys on `stopping`, and
// onWake only queues there → permanent wedge (observed live: Olivia 2026-07-31,
// stuck 12min+, inbox climbing, process still alive). This branch forces it out
// via `force_exit` (runtime handler kills any tracked proc + synthetic exit).
describe("reduceManager — tick: stopping-stuck escalation (batch L3)", () => {
  // Drive an agent into `stopping` via idle-timeout, then WITHHOLD the exit —
  // exactly the wedge. staleThreshold huge so nothing else fires; idleTimeout
  // small to enter stopping; stoppingStuck = the arg under test (4th).
  function toStoppingStuck(stoppingStuckMs = 100) {
    const s = bootRunningAgent({
      state: createInitialManagerState(1_000_000, 50, 1_000_000, stoppingStuckMs),
      completeAt: 0,
    });
    // Idle-timeout tick (past idleTimeout=50) → status=stopping, stoppingSince stamped.
    return tick(s, 100).state;
  }

  it("stamps stoppingSince and issues stop when entering stopping", () => {
    const s = bootRunningAgent({
      state: createInitialManagerState(1_000_000, 50, 1_000_000, 100),
      completeAt: 0,
    });
    const r = tick(s, 100);
    expect(r.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(r.state.agents.a.status).toBe("stopping");
    expect(r.state.agents.a.stoppingSince).toBe(100);
  });

  it("force_exits an agent wedged in stopping past the threshold (the black-hole escape)", () => {
    const s = toStoppingStuck();
    expect(s.agents.a.status).toBe("stopping");
    expect(s.agents.a.stoppingSince).toBe(100);
    // No exit ever came. nowMs - stoppingSince = 250 - 100 = 150 >= 100 → escape.
    const r = tick(s, 250);
    expect(r.effects).toEqual([{ type: "force_exit", agentId: "a", reason: "stopping_stuck" }]);
    // Still stopping this tick (the effect drives the transition out via onExit).
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT force_exit before the stopping-stuck threshold elapses", () => {
    const s = toStoppingStuck();
    // nowMs - stoppingSince = 150 - 100 = 50 < 100 → not yet.
    expect(tick(s, 150).effects).toEqual([]);
  });

  it("clears stoppingSince on the synthetic exit (onExit) so it can't re-fire for the same episode", () => {
    let s = toStoppingStuck();
    s = tick(s, 250).state; // force_exit emitted
    // The synthetic exit lands: onExit → settle idle (empty inbox) → stoppingSince cleared.
    s = exitAgent(s).state;
    expect(s.agents.a.stoppingSince).toBeNull();
    expect(s.agents.a.status).toBe("idle");
    // No more force_exit — the episode is over.
    expect(tick(s, 10_000).effects).toEqual([]);
  });

  it("re-escalates if a respawn wedges in stopping AGAIN (fresh stoppingSince restarts the clock)", () => {
    let s = toStoppingStuck();
    // A wake queued during stopping so onExit respawns rather than settling idle.
    s = wake(s, "m2", 200).state;
    s = tick(s, 250).state; // force_exit
    s = exitAgent(s).state; // onExit → respawn (inbox>0) → starting
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.stoppingSince).toBeNull(); // cleared by onExit
    // Confirm a NEW stopping stamps a fresh clock.
    s = spawnRoot(s, 300); // running
    s = completeRoot(s, "turn-a", 300).state; // idle
    s = tick(s, 400).state; // idle-timeout → stopping again
    expect(s.agents.a.status).toBe("stopping");
    expect(s.agents.a.stoppingSince).toBe(400); // fresh clock, not the old 100
    const r = tick(s, 550); // 550-400=150>=100
    expect(r.effects).toEqual([{ type: "force_exit", agentId: "a", reason: "stopping_stuck" }]);
  });

  it("does NOT force_exit a healthy running agent (stoppingSince null)", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(1_000_000, 1_000_000, 1_000_000, 100) });
    expect(s.agents.a.stoppingSince).toBeNull();
    expect(tick(s, 10_000).effects).toEqual([]);
  });
});

describe("reduceManager — reset_session", () => {
  it("nulls sessionId on a known agent without changing status/turnActive", () => {
    const s = bootRunningAgent({ sessionId: "sess-1" });
    expect(s.agents.a.sessionId).toBe("sess-1");
    const prevStatus = s.agents.a.status;
    const prevTurnActive = s.agents.a.turnActive;

    const r = reduceManager(s, { type: "reset_session", agentId: "a" });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.sessionId).toBeNull();
    expect(r.state.agents.a.status).toBe(prevStatus);
    expect(r.state.agents.a.turnActive).toBe(prevTurnActive);
  });

  it("no-op on an unknown agentId", () => {
    const s = createInitialManagerState();
    const r = reduceManager(s, { type: "reset_session", agentId: "ghost" });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.ghost).toBeUndefined();
  });
});

describe("reduceManager — begin_reset / rewake_after_reset", () => {
  it("begin_reset sets resetting=true, stamps resettingSince, and emits no effects", () => {
    const s = register(createInitialManagerState(), "a");
    const r = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 42 });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.resetting).toBe(true);
    // Window start stamped so batch D can detect a reset that never converged.
    expect(r.state.agents.a.resettingSince).toBe(42);
  });

  it("rewake_after_reset appends to inbox and emits no effects", () => {
    const s = register(createInitialManagerState(), "a");
    const r = reduceManager(s, { type: "rewake_after_reset", agentId: "a", message: { text: "rewake" } });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.inbox.map((m) => m.text)).toEqual(["rewake"]);
  });

  it("both events are no-ops on an unknown agent", () => {
    const s = createInitialManagerState();
    expect(reduceManager(s, { type: "begin_reset", agentId: "ghost", nowMs: 1 }).state.agents.ghost).toBeUndefined();
    expect(
      reduceManager(s, { type: "rewake_after_reset", agentId: "ghost", message: { text: "x" } }).state.agents.ghost,
    ).toBeUndefined();
  });
});

describe("reduceManager — onWake `resetting` gate", () => {
  it("persistent+direct + running + resetting=true: wake queues to inbox only, NO send/gated_hold effect", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    // Set resetting via the FSM event (bypassing onSpawned's auto-clear
    // which fires before this event).
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;
    expect(s.agents.a.resetting).toBe(true);
    expect(s.agents.a.status).toBe("running");

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "unread" }, nowMs: 3 });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.inbox.map((m) => m.text)).toEqual(["unread"]);
  });

  it("gated + running + turnActive + resetting=true: wake queues only, NO gated_hold effect", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "unread" }, nowMs: 3 });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.inbox.map((m) => m.text)).toEqual(["unread"]);
  });

  it("starting + resetting=true: wake queues (does NOT spawn a second process)", () => {
    let s = register(createInitialManagerState(), "a");
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m1" }, nowMs: 1 }).state;
    // status=starting now
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "unread" }, nowMs: 2 });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.inbox.map((m) => m.text)).toEqual(["unread"]);
  });

  it("idle + resetting=true: wake IS EXEMPTED — still spawns (idle branch of reset orchestrator relies on this)", () => {
    let s = register(createInitialManagerState(), "a");
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;
    expect(s.agents.a.resetting).toBe(true);
    expect(s.agents.a.status).toBe("idle");

    const r = reduceManager(s, { type: "wake", agentId: "a", message: { text: "rewake" }, nowMs: 1 });
    expect(r.effects).toEqual([{ type: "spawn", agentId: "a", messages: [{ text: "rewake" }], resumeSessionId: null }]);
    expect(r.state.agents.a.status).toBe("starting");
  });
});

describe("reduceManager — onExit / onSpawned clear resetting", () => {
  it("onExit clears resetting and drains inbox (rewake + queued unread) into ONE spawn", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    // Begin reset: mark + enqueue rewake
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;
    s = reduceManager(s, { type: "rewake_after_reset", agentId: "a", message: { text: "REWAKE" } }).state;
    // Real unread arrives during reset window — gate queues to inbox.
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "unread" }, nowMs: 3 }).state;
    expect(s.agents.a.inbox.map((m) => m.text)).toEqual(["REWAKE", "unread"]);

    // Kill lands → exit → drains rewake+unread into ONE respawn.
    const r = reduceManager(s, { type: "exit", agentId: "a" });
    expect(r.effects).toEqual([{
      type: "spawn",
      agentId: "a",
      messages: [{ text: "REWAKE" }, { text: "unread" }],
      resumeSessionId: null,
    }]);
    // Batch C semantic change (intentional): the reset window stays OPEN across
    // the respawn's transient `starting` state — it closes only when the fresh
    // process reaches `running` via `spawned`/`enterStable`, i.e. when context
    // is actually re-established, not merely when the old process died.
    expect(r.state.agents.a.status).toBe("starting");
    expect(r.state.agents.a.resetting).toBe(true);
    // ...and closes on the respawn's `spawned`.
    const r2 = { state: spawnRoot(r.state, 5), effects: [] };
    expect(r2.state.agents.a.status).toBe("running");
    expect(r2.state.agents.a.resetting).toBe(false);
    expect(r2.state.agents.a.resettingSince).toBeNull();
  });

  it("respawn that itself wedges keeps resetting true + resettingSince aging → batch D's reconcile can catch the stuck-in-starting orphan", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 3 }).state;
    s = reduceManager(s, { type: "rewake_after_reset", agentId: "a", message: { text: "REWAKE" } }).state;
    // Kill → exit → respawn emitted, status goes to the transient `starting`.
    const r = reduceManager(s, { type: "exit", agentId: "a" });
    expect(r.effects[0]).toMatchObject({ type: "spawn", agentId: "a" });
    // The respawn never lands a `spawned` (new process wedged). The reset window
    // stays open with its ORIGINAL start time — the signal batch D reads to
    // detect a reset that never converged. Under the old "clear at onExit"
    // behavior this was `resetting=false, status=starting`, invisible to every
    // running-gated recovery predicate.
    expect(r.state.agents.a.status).toBe("starting");
    expect(r.state.agents.a.resetting).toBe(true);
    expect(r.state.agents.a.resettingSince).toBe(3);
  });

  it("onSpawned clears resetting (idle-branch reset spawn)", () => {
    let s = register(createInitialManagerState(), "a");
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;
    // Idle-branch deliver emits spawn (idle exempt).
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "REWAKE" }, nowMs: 1 }).state;
    expect(s.agents.a.resetting).toBe(true);
    const r = { state: spawnRoot(s, 2), effects: [] };
    expect(r.state.agents.a.resetting).toBe(false);
  });

  it("spawn-failure path (exit fires with empty inbox) still clears resetting → no permanent reset-lock", () => {
    let s = register(createInitialManagerState(), "a");
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 1 }).state;
    // Simulate driver.start() rejecting: `doSpawn` dispatches an immediate
    // exit; by then drainInboxToPrompt already emptied the inbox into the
    // (failed) spawn's prompt.
    s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, status: "starting", inbox: [] } } };
    const r = reduceManager(s, { type: "exit", agentId: "a" });
    expect(r.effects).toEqual([]);
    expect(r.state.agents.a.status).toBe("idle");
    expect(r.state.agents.a.resetting).toBe(false);
  });

});

describe("isActivelyWorking — single source of truth for the profile pill", () => {
  function agentWith(fields: { status: AgentStatus; turnActive: boolean; inbox: number }): AgentState {
    return {
      ...register(createInitialManagerState(), "a").agents.a!,
      agentId: "a",
      status: fields.status,
      inbox: Array.from({ length: fields.inbox }, (_, i) => ({ seq: i, text: "m" })),
      sessionId: null,
      execution: fields.turnActive
        ? {
            sessionInstanceId: SESSION_INSTANCE,
            lease: {
              state: "active",
              identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "turn-a" },
              lastWorkAt: 0,
              nativeDeadlineAt: 60_000,
              recoveryExtensionsUsed: 0,
            },
          }
        : { sessionInstanceId: SESSION_INSTANCE, lease: { state: "none", lastTerminal: null } },
      pendingAdmissions: [],
      turnId: fields.turnActive ? "turn-a" : null,
      turnActive: fields.turnActive,
      lastProgressAt: 0,
      lastDeliverAt: null,
      idleSince: null,
      stoppingSince: null,
      resetting: false,
      resettingSince: null,
    };
  }

  it("running + turn in flight ⇒ working", () => {
    expect(isActivelyWorking(agentWith({ status: "running", turnActive: true, inbox: 0 }))).toBe(true);
  });

  it("running + no turn + queued inbox ⇒ working (the reported bug: mid-task between turns)", () => {
    expect(isActivelyWorking(agentWith({ status: "running", turnActive: false, inbox: 2 }))).toBe(true);
  });

  it("running + no turn + empty inbox ⇒ NOT working (genuinely idle, pre-hibernation)", () => {
    expect(isActivelyWorking(agentWith({ status: "running", turnActive: false, inbox: 0 }))).toBe(false);
  });

  it("non-running states are never working, even with a queued inbox", () => {
    for (const status of ["idle", "starting", "stopping"] as AgentStatus[]) {
      expect(isActivelyWorking(agentWith({ status, turnActive: true, inbox: 3 }))).toBe(false);
    }
  });
});

describe("root execution lease — session epoch fences", () => {
  it("rotates the admission ledger atomically and makes late old-session settlement/timeout inert", () => {
    let s = register(createInitialManagerState(100), "a");
    s = wake(s, { id: "old", text: "old exact text" }, 0).state;
    s = attachSession(s, 1).state;
    s = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 1 }).state;
    s = startAdmission(s, "reused-command", 2, {
      exactAgentMsg: { id: "reused-command", seq: 7, text: "old exact text" },
      mode: "busy",
    });

    const replacementSession = "session-instance-b";
    const rotated = attachSession(s, 3, { sessionInstanceId: replacementSession });
    expect(rotated.state.agents.a).toMatchObject({
      execution: { sessionInstanceId: replacementSession, lease: { state: "none", lastTerminal: null } },
      pendingAdmissions: [],
    });
    expect(rotated.effects).toEqual([{
      type: "requeue_delivery",
      agentId: "a",
      message: { id: "reused-command", seq: 7, text: "old exact text" },
      mode: "busy",
    }]);

    s = startAdmission(rotated.state, "reused-command", 90, replacementSession);
    const replacement = s.agents.a;
    for (const outcome of ["accepted", "failed"] as const) {
      const late = settleAdmission(s, "reused-command", outcome);
      expect(late.state).toBe(s);
      expect(late.effects).toEqual([]);
      expect(late.state.agents.a).toEqual(replacement);
    }
    const beforeOldTimeout = tick(s, 150);
    expect(beforeOldTimeout.state.agents.a).toEqual(replacement);
    expect(beforeOldTimeout.effects).toEqual([]);
  });

  it("ignores old-session admission, work, and terminal callbacks even when local turn ids are reused", () => {
    let s = bootRunningAgent({
      spawnAt: 1,
      message: { id: "first", text: "first" },
      turnId: "reused-turn",
      completeAt: 2,
    });
    s = startAdmission(s, "old-pending", 3);

    const replacementSession = "session-instance-b";
    s = attachSession(s, 4, { sessionInstanceId: replacementSession }).state;
    s = startAdmission(s, "new-pending", 5, replacementSession);
    s = startTurn(s, "reused-turn", 6, {
      sessionInstanceId: replacementSession,
      commandIds: ["new-pending"],
    }).state;
    const replacement = s.agents.a.execution;

    for (const late of [
      { type: "admission_settled", agentId: "a", sessionInstanceId: SESSION_INSTANCE, commandId: "old-pending", outcome: "accepted" },
      { type: "turn_work", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "reused-turn", nowMs: 7 },
      { type: "turn_completed", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "reused-turn", nowMs: 8 },
    ] as const) {
      const before = s;
      s = reduceManager(s, late).state;
      expect(s).toBe(before);
      expect(s.agents.a.execution).toEqual(replacement);
    }
  });

  it("does not overwrite an active lease with a different turn identity", () => {
    let s = bootRunningAgent({ spawnAt: 1, message: { text: "first" }, turnId: "root-turn" });
    const before = s;
    s = startTurn(s, "unexpected-turn", 2).state;
    expect(s).toBe(before);
    expect(s.agents.a.execution.lease).toMatchObject({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
    });
  });
});


describe("native session activity without a root lease", () => {
  it("cancels an existing idle deadline, survives unknown and starts a fresh idle clock after recovery", () => {
    let state = bootRunningAgent({
      state: createInitialManagerState(10_000, 100, 150),
      message: { text: "start" },
      completeAt: 10,
    });
    const observe = (status: "running" | "idle" | "unknown", nowMs: number, epoch = SESSION_INSTANCE) => {
      state = reduceManager(state, {
        type: "session_activity",
        agentId: "a",
        sessionInstanceId: epoch,
        observation: { status, source: "native" },
        nowMs,
      }).state;
    };
    observe("running", 50);
    expect(state.agents.a).toMatchObject({ turnActive: false, idleSince: null });
    expect(isActivelyWorking(state.agents.a!)).toBe(true);
    expect(tick(state, 500).effects).toEqual([]);
    observe("unknown", 600);
    expect(isActivelyWorking(state.agents.a!)).toBe(false);
    expect(tick(state, 5_000).effects).toEqual([]);
    observe("idle", 5_001);
    expect(isActivelyWorking(state.agents.a!)).toBe(false);
    expect(state.agents.a?.idleSince).toBe(5_001);
    expect(tick(state, 5_050).effects).toEqual([]);
    expect(tick(state, 5_102).effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    const before = state;
    observe("running", 5_200, "old-session");
    expect(state).toBe(before);
    state = closeSession(state).state;
    observe("running", 5_201);
    expect(state.agents.a?.sessionActivity).toBeUndefined();
  });
});

describe("drainInbox unread wake collapsing", () => {
  it("collapses multiple queued unread wakes into one while preserving FIFO order of external IM and webhook messages", () => {
    let state = register(createInitialManagerState(), "a");
    state = wake(state, "boot", 0).state;
    // Queue a mixed batch while status === "starting":
    state = wake(state, { id: "wake_1", text: "unread 1", includeWakeFooter: true }, 1).state;
    state = wake(state, { id: "im_1", text: '{"kind":"im","text":"tg"}' }, 2).state;
    state = wake(state, { id: "wake_2", text: "unread 2", includeWakeFooter: true }, 3).state;
    state = wake(state, { id: "wh_1", text: "[Webhook] build passed" }, 4).state;

    const drained = reduceManager(state, {
      type: "spawned",
      agentId: "a",
      nowMs: 5,
    });
    const delivered = drained.effects
      .filter((e): e is Extract<typeof e, { type: "send" }> => e.type === "send")
      .map((e) => e.message.id);
    expect(delivered).toEqual(["wake_1", "im_1", "wh_1"]);
  });
});

describe("daily 05:00-08:00 randomized serial auto-reset", () => {
  const localMs = (year: number, month: number, day: number, hour: number, minute = 0, second = 0) =>
    new Date(year, month - 1, day, hour, minute, second, 0).getTime();

  function seedDirtyIdleDailyAgents(
    dayStart: number,
    prevNight: number,
    ids: string[],
    completeAt = dayStart + 60_000,
  ) {
    const slots = ids
      .map((id) => ({ id, slot: dailyResetSlotMs(dayStart, id)! }))
      .sort((a, b) => a.slot.slotMs - b.slot.slotMs || a.id.localeCompare(b.id));
    let state = createInitialManagerState(120_000, 0);
    for (const { id } of slots) {
      state = bootRunningAgent({
        state,
        agentId: id,
        sessionInstanceId: `si-${id}`,
        wakeAt: prevNight,
        turnId: `t-${id}`,
        message: { id: `m-${id}`, text: "real work" },
        sessionId: `sess-${id}`,
        backendSessionAt: prevNight,
        completeAt,
      });
    }
    return { state, slots };
  }

  it("ignores timestamps outside [05:00, 08:00), empty, non-dirty, busy, and under-min-age sessions", () => {
    const tBefore = localMs(2026, 12, 10, 4, 59, 59);
    const tAfter = localMs(2026, 12, 10, 8, 0, 0);
    const slot = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "fresh")!;
    let s = register(register(createInitialManagerState(), "empty"), "fresh");
    s = backendSession(s, "sess-fresh", {
      agentId: "fresh",
      nowMs: localMs(2026, 12, 10, 7, 59, 30),
    }).state;

    expect(tick(s, tBefore).effects).toEqual([]);
    expect(tick(s, tAfter).effects).toEqual([]);
    // Empty session (sessionId === null) and 10s-old non-dirty session must not trigger.
    expect(tick(s, localMs(2026, 12, 10, 7, 59, 40)).effects).toEqual([]);
    // Non-dirty session past slot and min age MUST be skipped (0 wakes, 0 tokens).
    const sCleanOld = backendSession(register(createInitialManagerState(), "fresh"), "sess-fresh", {
      agentId: "fresh",
      nowMs: slot.slotMs - DAILY_RESET_MIN_SESSION_AGE_MS,
    }).state;
    expect(tick(sCleanOld, slot.slotMs).effects).toEqual([]);

    // Dirty session that is actively working MUST wait until non-busy.
    const sBusy = bootRunningAgent({
      state: createInitialManagerState(),
      agentId: "fresh",
      sessionId: "sess-fresh",
      backendSessionAt: slot.slotMs - DAILY_RESET_MIN_SESSION_AGE_MS,
      wakeAt: slot.slotMs - 10_000,
      turnId: "t-active",
      message: { id: "m-active", text: "active user task" },
    });
    const sBusyDirty = patchAgent(sBusy, { memoryMaintenanceDirty: true }, "fresh");
    expect(tick(sBusyDirty, slot.slotMs).effects).toEqual([]);

    // Once dirty, non-busy, and session age >= 60s inside window (and past slot), daily reset fires.
    const sDirtyIdle = bootRunningAgent({
      state: createInitialManagerState(),
      agentId: "fresh",
      sessionId: "sess-fresh",
      backendSessionAt: slot.slotMs - DAILY_RESET_MIN_SESSION_AGE_MS,
      wakeAt: slot.slotMs - 50_000,
      turnId: "t-done",
      message: { id: "m-done", text: "real task" },
      completeAt: slot.slotMs - 10_000,
    });
    expect(tick(sDirtyIdle, slot.slotMs).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "fresh", sessionId: "sess-fresh", reason: "daily" },
    ]);
  });

  it("triggers dirty idle sessions serially in daily randomized slot order, holds lock across fresh reset until commit, and deduplicates per day", () => {
    const dayStart = localMs(2026, 12, 10, 5, 0);
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const tLate = localMs(2026, 12, 10, 7, 59);
    const { state: s, slots } = seedDirtyIdleDailyAgents(
      dayStart,
      prevNight,
      ["bot-a", "bot-b", "bot-c"],
      tLate - 60_000,
    );
    const [first, second, third] = slots;

    // Ticking at 07:59 fires strictly one dirty non-busy bot at a time in randomized slot order.
    const firstTick = tick(s, tLate);
    expect(firstTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: `sess-${first!.id}`, reason: "daily" },
    ]);
    expect(firstTick.state.agents[first!.id]).toMatchObject({
      memoryMaintenanceDirty: true,
      memoryMaintenanceInFlight: true,
    });

    // Clearing old sessionId via preserveMaintenance reset_session MUST NOT prematurely release activeDailyReset!
    const afterFreshClear = reduceManager(firstTick.state, {
      type: "reset_session",
      agentId: first!.id,
      preserveMaintenance: true,
    }).state;
    expect(afterFreshClear.agents[first!.id]).toMatchObject({
      sessionId: null,
      memoryMaintenanceDirty: true,
      memoryMaintenanceInFlight: true,
    });
    expect(afterFreshClear.activeDailyReset?.agentId).toBe(first!.id);
    expect(tick(afterFreshClear, tLate + 2_000).effects).toEqual([]);

    // Once first bot calls commit --no-reset (memory_committed), dirty + inFlight clear and second bot dispatches.
    const afterFirstCommit = reduceManager(afterFreshClear, {
      type: "memory_committed",
      agentId: first!.id,
    }).state;
    expect(afterFirstCommit.agents[first!.id]).toMatchObject({
      memoryMaintenanceDirty: false,
      memoryMaintenanceInFlight: false,
    });
    expect(afterFirstCommit.activeDailyReset).toBeNull();
    const secondTick = tick(afterFirstCommit, tLate + 4_000);
    expect(secondTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: second!.id, sessionId: `sess-${second!.id}`, reason: "daily" },
    ]);

    // If second bot hangs past 15m cap, serial lock clears so third bot is not starved.
    const capStart = localMs(2026, 12, 10, 7, 40);
    const capState: ManagerState = {
      ...secondTick.state,
      activeDailyReset: { agentId: second!.id, startedAtMs: capStart },
    };
    const thirdTick = tick(capState, capStart + DAILY_RESET_ACTIVE_TIMEOUT_MS);
    expect(thirdTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: third!.id, sessionId: `sess-${third!.id}`, reason: "daily" },
    ]);

    // After third commits, no bot triggers again on the same day.
    const allDone = reduceManager(thirdTick.state, { type: "memory_committed", agentId: third!.id }).state;
    expect(tick(allDone, localMs(2026, 12, 10, 7, 59, 59)).effects).toEqual([]);

    // Next day with a new dirty non-empty session becomes eligible again.
    let nextDaySession = backendSession(allDone, "sess-next-day", {
      agentId: first!.id,
      nowMs: localMs(2026, 12, 10, 20, 0),
    }).state;
    nextDaySession = patchAgent(nextDaySession, { memoryMaintenanceDirty: true }, first!.id);
    const nextSlot = dailyResetSlotMs(localMs(2026, 12, 11, 5, 0), first!.id)!;
    expect(tick(nextDaySession, nextSlot.slotMs).effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: "sess-next-day", reason: "daily" },
    ]);
  });

  it("holds serial daily reset lock while maintenance is in-flight and releases when aborted or finished without commit", () => {
    const dayStart = localMs(2026, 12, 10, 5, 0);
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const tLate = localMs(2026, 12, 10, 7, 50);
    const { state: s, slots: [first, second] } = seedDirtyIdleDailyAgents(
      dayStart,
      prevNight,
      ["bot-a", "bot-b"],
      tLate - 60_000,
    );

    const firstTick = tick(s, tLate);
    expect(firstTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: `sess-${first!.id}`, reason: "daily" },
    ]);

    // Even if idleSince is stamped while maintenance is in-flight, serial lock MUST hold.
    const withInFlightMaintenance = patchAgent(
      firstTick.state,
      { status: "running", idleSince: tLate + 1_000 },
      first!.id,
    );
    expect(tick(withInFlightMaintenance, tLate + 2_000).effects).toEqual([]);

    // If maintenance aborts or ends without calling commit, serial lock releases and second bot proceeds.
    const aborted = reduceManager(withInFlightMaintenance, {
      type: "memory_maintenance_aborted",
      agentId: first!.id,
      block: true,
    }).state;
    expect(aborted.agents[first!.id]).toMatchObject({
      memoryMaintenanceInFlight: false,
      memoryMaintenanceBlocked: true,
    });
    expect(tick(aborted, tLate + 4_000).effects).toEqual([
      { type: "maintain_idle_memory", agentId: second!.id, sessionId: `sess-${second!.id}`, reason: "daily" },
    ]);
  });

  it("coalescing unread wakes in drainInbox preserves the newest unreadLaunchId", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    // Stopping while two unread wakes queue in inbox -> exit drains and coalesces them.
    s = patchAgent(s, { status: "stopping" });
    s = wake(s, { id: "u1", text: "unread", includeWakeFooter: true, unreadLaunchId: "l_old" }, 3).state;
    s = wake(s, { id: "u2", text: "unread", includeWakeFooter: true, unreadLaunchId: "l_new" }, 4).state;
    const exited = exitAgent(s);
    expect(exited.effects).toEqual([
      {
        type: "spawn",
        agentId: "a",
        messages: [
          expect.objectContaining({ id: "u1", includeWakeFooter: true, unreadLaunchId: "l_new" }),
        ],
        resumeSessionId: null,
      },
    ]);
  });

  it("coalescing unread wakes in drainInbox preserves and combines systemNotice", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    s = patchAgent(s, { status: "stopping" });
    s = wake(s, {
      id: "u1", text: "unread", includeWakeFooter: true, unreadLaunchId: "l1",
      delivery: "next_turn", systemNotice: "[System notice] one",
    }, 3).state;
    s = wake(s, {
      id: "u2", text: "unread", includeWakeFooter: true, unreadLaunchId: "l2",
      systemNotice: "[System notice] two",
    }, 4).state;
    const exited = exitAgent(s);
    expect(exited.effects).toEqual([
      {
        type: "spawn",
        agentId: "a",
        messages: [
          expect.objectContaining({
            id: "u2",
            includeWakeFooter: true,
            systemNotice: "[System notice] one\n[System notice] two",
          }),
        ],
        resumeSessionId: null,
      },
    ]);
  });

  it("admission_settled('rejected') restores idleSince when clearing the last pending admission on a non-working running agent", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" }, completeAt: 3 });
    s = startAdmission(s, "steer-1", 4, {
      exactAgentMsg: { id: "steer-1", text: "steer" },
      requeueOnFailure: false,
    });
    expect(s.agents.a.idleSince).toBeNull();

    const settled = settleAdmission(s, "steer-1", "rejected", { nowMs: 5 });
    expect(settled.state.agents.a.turnActive).toBe(false);
    expect(settled.state.agents.a.idleSince).toBe(5);
  });

  it("drops ephemeral inbox reminders on exit and delivery_rejected instead of requeuing or spawning a zombie session", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" }, completeAt: 3 });
    const reminder: AgentMsg = { id: "a:memory-token:200000:1", text: "[Memory Reminder] 200k", ephemeral: true };
    const rejected = reduceManager(s, {
      type: "delivery_rejected",
      agentId: "a",
      message: reminder,
      mode: "idle",
    });
    expect(rejected.state.agents.a.inbox).toEqual([]);
    expect(rejected.effects).toEqual([]);

    s = queueDelivery(s, [reminder]).state;
    const exited = exitAgent(s, { terminationSemantics: "owner_request" });
    expect(exited.state.agents.a.status).toBe("idle");
    expect(exited.state.agents.a.inbox).toEqual([]);
    expect(exited.effects).toEqual([]);
  });
});

describe("idle memory maintenance dirty flag and circuit-breaker", () => {
  const localMs = (year: number, month: number, day: number, hour: number, minute = 0) =>
    new Date(year, month - 1, day, hour, minute, 0, 0).getTime();

  it("does not trigger 3h maintenance on an unworked session or re-trigger after a maintenance turn", () => {
    let unworked = register(createInitialManagerState(100_000, 0, 100_000, 100_000, 1_000), "a");
    unworked = backendSession(unworked, "sess-1").state;
    unworked = patchAgent(unworked, { idleSince: 0 });
    expect(tick(unworked, 1_000).effects).toEqual([]);

    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = hibernateAgent(s, 100, { terminationSemantics: "idle_stop" });

    const firstDue = tick(s, 1_000);
    expect(firstDue.effects).toEqual([{ type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" }]);

    // Deliver the maintenance turn and complete cleanly WITHOUT calling reset_session.
    let afterMaint = startMaintenanceTurn(firstDue.state, "a:memory-maintenance:1", "turn-maint", 1_001, {
      attach: true,
    });
    afterMaint = completeRoot(afterMaint, "turn-maint", 1_010).state;

    // Even after hibernation and another 3h, maintenance must NOT fire again.
    afterMaint = hibernateAgent(afterMaint, 1_110, { terminationSemantics: "idle_stop" });
    expect(tick(afterMaint, 3_000).effects).toEqual([]);

    // A subsequent clean real turn re-arms dirty and triggers maintenance once after 3h.
    let rearmed = wake(afterMaint, { id: "real-2", text: "new task" }, 3_001).state;
    rearmed = spawnRoot(rearmed, 3_002, "turn-real-2");
    rearmed = completeRoot(rearmed, "turn-real-2", 3_010).state;
    expect(tick(rearmed, 4_010).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
  });

  it("marks dirty when real work is steered into or queued behind a maintenance turn", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = tick(s, 100).state;

    // Start maintenance on the live running session.
    s = startMaintenanceTurn(s, "maint-1", "turn-m1", 101);

    // Busy-steer a real user message and settle it accepted into the active turn.
    s = startAdmission(s, "steer-real", 103, {
      exactAgentMsg: { id: "steer-real", text: "urgent question" },
      mode: "busy",
    });
    s = settleAdmission(s, "steer-real", "accepted", { nowMs: 104 }).state;
    s = completeRoot(s, "turn-m1", 110).state;

    expect(tick(s, 210).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);

    // Queued next-turn real message drained after maintenance marks dirty on its own clean turn.
    let q = tick(s, 210).state;
    q = startMaintenanceTurn(q, "maint-2", "turn-m2", 211);
    q = queueDelivery(q, [{ id: "queued-real", text: "after maintenance" }]).state;
    const drained = completeRoot(q, "turn-m2", 215);
    expect(drained.effects).toEqual([
      { type: "send", agentId: "a", message: { id: "queued-real", text: "after maintenance" }, mode: "idle" },
    ]);
    let next = startTurn(drained.state, "turn-q", 216).state;
    next = completeRoot(next, "turn-q", 220).state;
    expect(tick(next, 320).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
  });

  it("blocks maintenance after errored turns, stalls, admission timeouts, and failed exits until recovery", () => {
    // 1. Errored turn (429 / /login / turn_failed) sets circuit-breaker even though idleSince is stamped.
    let errored = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 10,
      completeExtra: { endReason: "errored", terminationCause: "runtime_error" },
    });
    expect(errored.agents.a.idleSince).toBe(10);
    expect(tick(errored, 200).effects).toEqual([]);

    // Interrupted turn neither clears the breaker nor marks dirty.
    let interrupted = wake(errored, { id: "int-1", text: "retry" }, 201).state;
    interrupted = startTurn(interrupted, "turn-int", 202).state;
    interrupted = completeRoot(interrupted, "turn-int", 210, { endReason: "interrupted" }).state;
    expect(tick(interrupted, 400).effects).toEqual([]);

    // Next clean real turn clears the circuit-breaker and marks dirty.
    let recovered = wake(interrupted, { id: "ok-1", text: "healthy again" }, 401).state;
    recovered = startTurn(recovered, "turn-ok", 402).state;
    recovered = completeRoot(recovered, "turn-ok", 410).state;
    expect(tick(recovered, 510).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);

    // 2. Failed exits (spawn failure, abnormal exit, killed_stalled, force_exit, commandFailed) trip breaker.
    const failedExitCases: ExitExtra[] = [
      { spawnFailureReason: "failed_to_start" },
      { spawnFailureReason: "reset_required" },
      { abnormal: true, exitCode: 1 },
      { terminationSemantics: "killed_stalled" },
      { terminationSemantics: "force_exit" },
      { commandFailed: true },
    ];
    for (const exitPatch of failedExitCases) {
      let failed = bootRunningAgent({
        state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
        sessionId: "sess-1",
        completeAt: 0,
      });
      failed = exitAgent(failed, exitPatch).state;
      failed = patchAgent(failed, { idleSince: 0 });
      expect(tick(failed, 500).effects).toEqual([]);
    }

    // 3. Stall timeout & expire_admission trip breaker immediately on tick.
    let stalled = bootRunningAgent({
      state: createInitialManagerState(100, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      turnSilence: {
        nativeIdleTimeoutMs: 50,
        daemonGraceMs: 0,
        recoveryGraceMs: 50,
        maxRecoveryExtensions: 0,
        normalBudgetMs: 50,
      },
    });
    stalled = tick(stalled, 100).state;
    expect(stalled.agents.a.memoryMaintenanceBlocked).toBe(true);
    expect(stalled.agents.a.memoryMaintenanceDirty).toBe(false);

    let expired = bootRunningAgent({
      state: createInitialManagerState(50, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    expired = startAdmission(expired, "stuck-cmd", 10);
    expired = tick(expired, 100).state;
    expect(expired.agents.a.memoryMaintenanceBlocked).toBe(true);
    expect(expired.agents.a.memoryMaintenanceDirty).toBe(false);

    // 4. Manual reset_session clears breaker and dirty (and keeps maintenance off until next clean turn).
    const reset = resetSession(errored).state;
    expect(reset.agents.a).toMatchObject({
      sessionId: null,
      memoryMaintenanceBlocked: false,
      memoryMaintenanceDirty: false,
    });
  });

  it("skips daily 05:00-08:00 reset when circuit-broken or non-dirty while triggering dirty idle bots", () => {
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const slotA = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-broken")!;
    const slotB = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-healthy")!;
    const slotC = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-clean")!;
    const afterAllSlots = Math.max(slotA.slotMs, slotB.slotMs, slotC.slotMs) + 1_000;

    // Clean bot has only backend_session (dirty = false) -> daily reset MUST skip it.
    let s = register(createInitialManagerState(100_000, 0), "bot-clean");
    s = backendSession(s, "sess-clean", { agentId: "bot-clean", nowMs: prevNight }).state;

    // Healthy dirty bot finished real work recently (<3h idle) -> daily reset fires.
    s = bootRunningAgent({
      state: s,
      agentId: "bot-healthy",
      sessionInstanceId: "si-healthy",
      wakeAt: prevNight,
      turnId: "t-healthy",
      message: { id: "m-ok", text: "work" },
      sessionId: "sess-healthy",
      backendSessionAt: prevNight,
      completeAt: afterAllSlots - 60_000,
    });

    // Broken bot had a failed turn -> blocked = true -> daily reset must skip it.
    s = bootRunningAgent({
      state: s,
      agentId: "bot-broken",
      sessionInstanceId: "si-broken",
      wakeAt: prevNight,
      turnId: "t-broken",
      message: { id: "m-fail", text: "work" },
      sessionId: "sess-broken",
      backendSessionAt: prevNight,
      completeAt: prevNight + 10_000,
      completeExtra: { endReason: "errored" },
    });

    const tick1 = tick(s, afterAllSlots);
    expect(tick1.effects).toEqual([
      { type: "maintain_idle_memory", agentId: "bot-healthy", sessionId: "sess-healthy", reason: "daily" },
    ]);

    // After bot-healthy commits, both bot-clean and bot-broken are skipped.
    const doneHealthy = reduceManager(tick1.state, { type: "memory_committed", agentId: "bot-healthy" }).state;
    expect(tick(doneHealthy, afterAllSlots + 10_000).effects).toEqual([]);

    // memory_committed for an unknown agent is a no-op.
    expect(reduceManager(doneHealthy, { type: "memory_committed", agentId: "unknown-bot" }).state).toBe(doneHealthy);
  });

  it("blocks maintenance and releases activeDailyReset on maintenance exit or errored turn", () => {
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const slot = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-daily")!;
    const wakeAt = slot.slotMs + 1_000;

    let base = bootRunningAgent({
      state: createInitialManagerState(100_000, 0),
      agentId: "bot-daily",
      sessionInstanceId: "si-1",
      wakeAt: prevNight,
      turnId: "t-1",
      message: { id: "m-1", text: "work" },
      sessionId: "sess-1",
      backendSessionAt: prevNight,
      completeAt: wakeAt - 60_000,
    });
    base = tick(base, wakeAt).state;
    expect(base.agents["bot-daily"].memoryMaintenanceInFlight).toBe(true);
    expect(base.activeDailyReset?.agentId).toBe("bot-daily");

    // 1. Clean exit with empty inbox while maintenance is in-flight blocks maintenance and releases daily lock.
    const afterEmptyExit = reduceManager(base, {
      type: "exit",
      agentId: "bot-daily",
      terminationSemantics: "idle_stop",
      nowMs: wakeAt + 1_000,
    }).state;
    expect(afterEmptyExit.agents["bot-daily"]).toMatchObject({
      status: "idle",
      memoryMaintenanceInFlight: false,
      memoryMaintenanceBlocked: true,
    });
    expect(afterEmptyExit.activeDailyReset).toBeNull();

    // 2. Errored maintenance turn blocks maintenance, clears inFlight, and releases daily lock.
    let maint = reduceManager(base, {
      type: "reset_session",
      agentId: "bot-daily",
      preserveMaintenance: true,
    }).state;
    maint = reduceManager(maint, {
      type: "rewake_after_reset",
      agentId: "bot-daily",
      message: { id: "maint-1", text: "maint", memoryMaintenance: true },
    }).state;
    maint = reduceManager(maint, {
      type: "exit",
      agentId: "bot-daily",
      terminationSemantics: "idle_stop",
      nowMs: wakeAt + 1_000,
    }).state;
    maint = spawnRoot(maint, wakeAt + 1_100, "t-maint", undefined, {
      agentId: "bot-daily",
      sessionInstanceId: "si-2",
    });
    const afterErr = completeRoot(maint, "t-maint", wakeAt + 2_000, {
      agentId: "bot-daily",
      sessionInstanceId: "si-2",
      endReason: "errored",
    }).state;
    expect(afterErr.agents["bot-daily"]).toMatchObject({
      memoryMaintenanceInFlight: false,
      memoryMaintenanceBlocked: true,
      memoryMaintenanceDirty: false,
    });
    expect(afterErr.activeDailyReset).toBeNull();

    // 3. Manual reset_session clears activeDailyReset when owned by the agent.
    const afterManualReset = reduceManager(base, { type: "reset_session", agentId: "bot-daily" }).state;
    expect(afterManualReset.activeDailyReset).toBeNull();

    // 4. Failed exit with queued work in inbox spawns the queued work and releases activeDailyReset.
    const withQueued = reduceManager(base, {
      type: "rewake_after_reset",
      agentId: "bot-daily",
      message: { id: "real-queued", text: "queued user work" },
    }).state;
    const afterFailedExitWithInbox = reduceManager(withQueued, {
      type: "exit",
      agentId: "bot-daily",
      abnormal: true,
      nowMs: wakeAt + 1_500,
    });
    expect(afterFailedExitWithInbox.state.activeDailyReset).toBeNull();
    expect(afterFailedExitWithInbox.effects).toEqual([
      expect.objectContaining({ type: "spawn", agentId: "bot-daily" }),
    ]);
  });

  it("drops residual non-reset inbox on spawnFailureReason exit to prevent synchronous respawn loops", () => {
    let s = createInitialManagerState();
    s = reduceManager(s, { type: "register", agentId: "a" }).state;
    // Initial wake transitions idle -> starting; second queued event lands in inbox during starting
    s = wake(s, { id: "m1", text: "first" }, 10).state;
    s = wake(s, { id: "m2", text: "queued burst" }, 11).state;
    expect(s.agents.a.inbox).toHaveLength(1);

    const exited = reduceManager(s, {
      type: "exit",
      agentId: "a",
      spawnFailureReason: "failed_to_start",
      nowMs: 12,
    });
    expect(exited.effects).toEqual([]);
    expect(exited.state.agents.a.status).toBe("idle");
    expect(exited.state.agents.a.inbox).toEqual([]);
  });

  it("parks delivery:'next_turn' while busy without blocking later urgent steer, supersedes parked deferred unread, and drains on skipped/rejected pre-turn admission", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });

    // 1. Two deferred unread wakes while working park & coalesce into 1 next_turn entry (0 mid-turn send).
    const d1 = wake(s, {
      id: "u-def-1",
      text: "unread",
      includeWakeFooter: true,
      unreadLaunchId: "l1",
      delivery: "next_turn",
    }, 3);
    expect(d1.effects).toEqual([]);
    const d2 = wake(d1.state, {
      id: "u-def-2",
      text: "unread",
      includeWakeFooter: true,
      unreadLaunchId: "l2",
      delivery: "next_turn",
    }, 4);
    expect(d2.effects).toEqual([]);
    expect(d2.state.agents.a.inbox).toHaveLength(1);
    expect(d2.state.agents.a.inbox[0]?.unreadLaunchId).toBe("l2");

    // 2. Non-unread urgent wake while deferred unread is parked MUST steer immediately while keeping deferred unread parked!
    const urgentEv = wake(d2.state, { id: "ev-urgent", text: "schedule" }, 5);
    expect(urgentEv.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "busy", message: expect.objectContaining({ id: "ev-urgent" }) }),
    ]);
    expect(urgentEv.state.agents.a.inbox).toHaveLength(1);
    expect(urgentEv.state.agents.a.inbox[0]?.delivery).toBe("next_turn");

    // 3. Immediate unread wake while deferred unread is parked supersedes the parked deferred unread and steers immediately!
    const urgentUnread = wake(urgentEv.state, {
      id: "u-imm",
      text: "dm",
      includeWakeFooter: true,
      unreadLaunchId: "l-dm",
    }, 6);
    expect(urgentUnread.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "busy", message: expect.objectContaining({ id: "u-imm" }) }),
    ]);
    expect(urgentUnread.state.agents.a.inbox).toEqual([]);

    // 4. onSpawned in busy mode partitions immediate vs next_turn: sends immediate, keeps next_turn parked!
    let s2 = createInitialManagerState();
    s2 = reduceManager(s2, { type: "register", agentId: "a" }).state;
    s2 = wake(s2, { id: "boot", text: "boot" }, 10).state;
    s2 = attachSession(s2, 10, { agentId: "a", sessionInstanceId: "si-1" }).state;
    s2 = startTurn(s2, "t-boot", 10, { agentId: "a", sessionInstanceId: "si-1" }).state;
    s2 = wake(s2, { id: "def-start", text: "def", includeWakeFooter: true, delivery: "next_turn" }, 11).state;
    s2 = wake(s2, { id: "imm-start", text: "imm" }, 12).state;
    const spawned = reduceManager(s2, { type: "spawned", agentId: "a", nowMs: 13 });
    expect(spawned.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "busy", message: expect.objectContaining({ id: "imm-start" }) }),
    ]);
    expect(spawned.state.agents.a.inbox).toEqual([expect.objectContaining({ id: "def-start", delivery: "next_turn" })]);

    // 5. Pre-turn skipped/rejected/non-requeue failed admission drains parked next_turn item as mode:"idle" (no starvation).
    for (const outcome of ["skipped", "rejected", "failed"] as const) {
      let s3 = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" }, completeAt: 3 });
      s3 = startAdmission(s3, "adm-1", 4, { exactAgentMsg: { id: "adm-1", text: "prep" }, requeueOnFailure: false });
      const parkedDuringAdm = wake(s3, {
        id: "def-adm",
        text: "unread",
        includeWakeFooter: true,
        delivery: "next_turn",
      }, 5);
      expect(parkedDuringAdm.effects).toEqual([]);
      expect(parkedDuringAdm.state.agents.a.inbox).toHaveLength(1);
      const settled = reduceManager(parkedDuringAdm.state, {
        type: "admission_settled",
        agentId: "a",
        sessionInstanceId: SESSION_INSTANCE,
        commandId: "adm-1",
        outcome,
        nowMs: 6,
      });
      expect(settled.effects).toEqual([
        expect.objectContaining({ type: "send", mode: "idle", message: expect.objectContaining({ id: "def-adm" }) }),
      ]);
      expect(settled.state.agents.a.inbox).toEqual([]);
    }

    // 6. onTurnCompleted with endReason errored/interrupted strips ephemeral items while preserving real unread.
    for (const endReason of ["errored", "interrupted"] as const) {
      let s4 = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
      s4 = wake(s4, { id: "eph-1", text: "liveness", delivery: "next_turn", ephemeral: true }, 3).state;
      s4 = wake(s4, { id: "real-1", text: "unread", includeWakeFooter: true, delivery: "next_turn" }, 4).state;
      const done = completeRoot(s4, "turn-a", 5, { endReason });
      expect(done.effects).toEqual([
        expect.objectContaining({ type: "send", mode: "idle", message: expect.objectContaining({ id: "real-1" }) }),
      ]);
      expect(done.state.agents.a.inbox).toEqual([]);
    }
  });

  it("R2 P1-2/P1-3/P2-1: keeps trailing deferred unread parked at turn boundary, guards onTurnCompleted on pendingAdmissions, and preserves FIFO barrier in onSpawned", () => {
    // 1. P1-2 & R3 P2-1: [E1, W1] AND reversed [W_def, M2] both start Turn 2 with non-unread and keep deferred unread parked!
    let s1 = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    s1 = wake(s1, { id: "e1", text: "event", delivery: "next_turn" }, 3).state;
    s1 = wake(s1, { id: "w1", text: "unread", includeWakeFooter: true, delivery: "next_turn" }, 4).state;
    const done1 = completeRoot(s1, "turn-a", 5);
    expect(done1.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "idle", message: expect.objectContaining({ id: "e1" }) }),
    ]);
    expect(done1.state.agents.a.inbox).toEqual([expect.objectContaining({ id: "w1", delivery: "next_turn" })]);

    let s1Rev = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    s1Rev = wake(s1Rev, { id: "w-def", text: "unread", includeWakeFooter: true, delivery: "next_turn" }, 3).state;
    s1Rev = wake(s1Rev, { id: "m2", text: "liveness", delivery: "next_turn" }, 4).state;
    const done1Rev = completeRoot(s1Rev, "turn-a", 5);
    expect(done1Rev.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "idle", message: expect.objectContaining({ id: "m2" }) }),
    ]);
    expect(done1Rev.state.agents.a.inbox).toEqual([expect.objectContaining({ id: "w-def", delivery: "next_turn" })]);

    // 2. P1-3: onTurnCompleted while an in-flight steer is still in pendingAdmissions does NOT drain inbox or stamp idleSince.
    let s2 = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    s2 = startAdmission(s2, "in-flight-steer", 3, {
      exactAgentMsg: { id: "in-flight-steer", text: "steer" },
      requeueOnFailure: false,
    });
    s2 = wake(s2, { id: "w-parked", text: "unread", includeWakeFooter: true, delivery: "next_turn" }, 4).state;
    const doneWithPending = completeRoot(s2, "turn-a", 5);
    expect(doneWithPending.effects).toEqual([]);
    expect(doneWithPending.state.agents.a.inbox).toEqual([expect.objectContaining({ id: "w-parked" })]);
    expect(doneWithPending.state.agents.a.idleSince).toBeNull();

    // Once the pending steer settles (rejected), onAdmissionSettled drains the parked deferred unread as mode:"idle"!
    const afterSettle = reduceManager(doneWithPending.state, {
      type: "admission_settled",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "in-flight-steer",
      outcome: "rejected",
      nowMs: 6,
    });
    expect(afterSettle.effects).toEqual([
      expect.objectContaining({ type: "send", mode: "idle", message: expect.objectContaining({ id: "w-parked" }) }),
    ]);
    expect(afterSettle.state.agents.a.inbox).toEqual([]);

    // 3. P2-1: onSpawned in busy mode preserves a driver-returned FIFO barrier instead of letting a later immediate item jump ahead.
    let s3 = createInitialManagerState();
    s3 = reduceManager(s3, { type: "register", agentId: "a" }).state;
    s3 = wake(s3, { id: "boot", text: "boot" }, 10).state;
    s3 = attachSession(s3, 10, { agentId: "a", sessionInstanceId: "si-1" }).state;
    s3 = startTurn(s3, "t-boot", 10, { agentId: "a", sessionInstanceId: "si-1" }).state;
    s3 = wake(s3, {
      id: "returned-b",
      text: "B",
      preparedInput: { id: "returned-b", kind: "user", text: "B", delivery: "next_turn" },
    }, 11).state;
    s3 = wake(s3, { id: "later-c", text: "C" }, 12).state;
    const spawned = reduceManager(s3, { type: "spawned", agentId: "a", nowMs: 13 });
    expect(spawned.effects).toEqual([]);
    expect(spawned.state.agents.a.inbox.map((m) => m.id)).toEqual(["returned-b", "later-c"]);
  });
});
