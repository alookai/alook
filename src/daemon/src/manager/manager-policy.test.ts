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

function register(state: ManagerState, agentId: string): ManagerState {
  return reduceManager(state, { type: "register", agentId }).state;
}

const SESSION_INSTANCE = "session-instance-a";

function spawnRoot(
  state: ManagerState,
  nowMs: number,
  turnId = "turn-a",
  turnSilence?: TurnSilencePolicy,
): ManagerState {
  let next = reduceManager(state, {
    type: "attach_session",
    agentId: "a",
    sessionInstanceId: SESSION_INSTANCE,
    nowMs,
    ...(turnSilence ? { turnSilence } : {}),
  }).state;
  next = reduceManager(next, {
    type: "turn_started",
    agentId: "a",
    sessionInstanceId: SESSION_INSTANCE,
    turnId,
    commandIds: [],
    nowMs,
  }).state;
  return reduceManager(next, { type: "spawned", agentId: "a", nowMs }).state;
}

function bootRunningAgent(opts: {
  state?: ManagerState;
  wakeAt?: number;
  spawnAt?: number;
  turnId?: string;
  message?: { id?: string; text: string };
  sessionId?: string;
  turnSilence?: TurnSilencePolicy;
  completeAt?: number;
} = {}): ManagerState {
  const wakeAt = opts.wakeAt ?? 0;
  const spawnAt = opts.spawnAt ?? wakeAt;
  const turnId = opts.turnId ?? "turn-a";
  let next = register(opts.state ?? createInitialManagerState(), "a");
  next = reduceManager(next, {
    type: "wake",
    agentId: "a",
    message: opts.message ?? { text: "m1" },
    nowMs: wakeAt,
  }).state;
  next = spawnRoot(next, spawnAt, turnId, opts.turnSilence);
  if (opts.sessionId) {
    next = reduceManager(next, {
      type: "backend_session",
      agentId: "a",
      sessionId: opts.sessionId,
    }).state;
  }
  if (opts.completeAt !== undefined) {
    next = completeRoot(next, turnId, opts.completeAt).state;
  }
  return next;
}

function completeRoot(state: ManagerState, turnId: string, nowMs: number) {
  return reduceManager(state, {
    type: "turn_completed",
    agentId: "a",
    sessionInstanceId: SESSION_INSTANCE,
    turnId,
    nowMs,
  });
}

function workRoot(state: ManagerState, turnId: string, nowMs: number): ManagerState {
  return reduceManager(state, {
    type: "turn_work",
    agentId: "a",
    sessionInstanceId: SESSION_INSTANCE,
    turnId,
    nowMs,
  }).state;
}

function startAdmission(
  state: ManagerState,
  commandId: string,
  nowMs: number,
  sessionInstanceId = SESSION_INSTANCE,
): ManagerState {
  return reduceManager(state, {
    type: "admission_started",
    agentId: "a",
    sessionInstanceId,
    commandId,
    exactAgentMsg: { id: commandId, text: commandId },
    mode: "idle",
    requeueOnFailure: true,
    nowMs,
  }).state;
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
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "two", text: "retry me" }, nowMs: 4 }).state;
    s = startAdmission(s, "two", 4);
    expect(s.agents.a).toMatchObject({ turnActive: true, inbox: [] });

    const failed = reduceManager(s, {
      type: "admission_settled",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "two",
      outcome: "failed",
    });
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
    s = reduceManager(s, {
      type: "admission_started", agentId: "a", sessionInstanceId: SESSION_INSTANCE,
      commandId: message.id, exactAgentMsg: message, mode: "busy", requeueOnFailure: true, nowMs: 1,
    }).state;
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    expect(s.agents.a.status).toBe("stopping");
    const failed = reduceManager(s, {
      type: "admission_settled", agentId: "a", sessionInstanceId: SESSION_INSTANCE,
      commandId: message.id, outcome: "failed",
    });
    expect(failed.effects).toEqual([{ type: "requeue_delivery", agentId: "a", message, mode: "busy" }]);
    s = reduceManager(failed.state, { type: "delivery_rejected", agentId: "a", message, mode: "busy" }).state;
    const ended = completeRoot(s, "turn-a", 101);
    expect(ended.effects).toEqual([]);
    expect(ended.state.agents.a).toMatchObject({ status: "stopping", inbox: [message], idleSince: null, turnActive: false });
    const duplicate = completeRoot(ended.state, "turn-a", 102);
    expect(duplicate.state).toBe(ended.state);
    expect(duplicate.effects).toEqual([]);
    s = reduceManager(ended.state, { type: "session_closed", agentId: "a", sessionInstanceId: SESSION_INSTANCE }).state;
    expect(s.agents.a.inbox).toEqual([message]);
    const exited = reduceManager(s, { type: "exit", agentId: "a" });
    expect(exited.effects).toEqual([{ type: "spawn", agentId: "a", messages: [message], resumeSessionId: null }]);
  });

  it("does not drain a matching terminal during reset or initial startup", () => {
    for (const status of ["starting", "running"] as const) {
      let s = bootRunningAgent({ message: { id: "first", text: "first" } });
      const message = { id: "next", text: "next" };
      s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, status, resetting: status === "running", inbox: [message] } } };
      const ended = completeRoot(s, "turn-a", 1);
      expect(ended.effects).toEqual([]);
      expect(ended.state.agents.a.inbox).toEqual([message]);
      expect(ended.state.agents.a.idleSince).toBeNull();
    }
  });

  it("lets a current reset replacement start and drain the common FIFO once", () => {
    let s = register(createInitialManagerState(), "a");
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 0 }).state;
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "first", text: "reset" }, nowMs: 1 }).state;
    const messages = [{ id: "second", text: "second" }, { id: "third", text: "third" }];
    s = reduceManager(s, { type: "queue_delivery", agentId: "a", messages }).state;
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "fourth", text: "fourth" }, nowMs: 2 }).state;
    s = reduceManager(s, { type: "attach_session", agentId: "a", sessionInstanceId: SESSION_INSTANCE, nowMs: 3 }).state;
    s = reduceManager(s, {
      type: "turn_started", agentId: "a", sessionInstanceId: SESSION_INSTANCE,
      turnId: "new-root", commandIds: ["first"], nowMs: 3,
    }).state;
    expect(s.agents.a.resetting).toBe(true);
    const started = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 4 });
    expect(started.state.agents.a).toMatchObject({ status: "running", resetting: false, resettingSince: null, inbox: [] });
    expect(started.effects).toEqual([...messages, { id: "fourth", text: "fourth" }].map((message) => ({
      type: "send", agentId: "a", message, mode: "busy",
    })));
    const repeated = reduceManager(started.state, { type: "spawned", agentId: "a", nowMs: 5 });
    expect(repeated.state).toBe(started.state);
    expect(repeated.effects).toEqual([]);
  });

  it("does not revive a stopping owner from a late start receipt", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(50), message: { id: "first", text: "first" } });
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "next", text: "next" }, nowMs: 101 }).state;
    const late = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 102 });
    expect(late.state).toBe(s);
    expect(late.effects).toEqual([]);
    expect(late.state.agents.a).toMatchObject({ status: "stopping", inbox: [{ id: "next", text: "next" }] });
  });

  it("preserves a deferred batch's FIFO and deduplicates existing IDs", () => {
    let s = register(createInitialManagerState(), "a");
    const later = { id: "later", text: "later" };
    s = reduceManager(s, { type: "queue_delivery", agentId: "a", messages: [later] }).state;
    const older = [{ id: "one", text: "one" }, { id: "two", text: "two" }];
    const queued = reduceManager(s, { type: "queue_delivery", agentId: "a", messages: [...older, older[0]!, later] });
    expect(queued.effects).toEqual([]);
    expect(queued.state.agents.a.inbox).toEqual([...older, later]);
  });

  it("restores a failed batch in order while retaining the already requeued prepared input", () => {
    let s = register(createInitialManagerState(), "a");
    const raw = { id: "failed", seq: 2, text: "raw" };
    const prepared = { ...raw, preparedInput: { id: "failed", kind: "user" as const, text: "original decorated input", sequence: 2 } };
    const tail = { id: "tail", text: "tail" };
    const newer = { id: "newer", text: "newer" };
    s = reduceManager(s, { type: "queue_delivery", agentId: "a", messages: [prepared, newer] }).state;
    const restored = reduceManager(s, { type: "queue_delivery", agentId: "a", messages: [raw, tail, raw] });
    expect(restored.effects).toEqual([]);
    expect(restored.state.agents.a.inbox).toEqual([prepared, tail, newer]);
    expect(restored.state.agents.a.inbox[0]).toBe(prepared);
  });

  it("persistent with queued messages delivers them as a fresh idle turn", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2 });
    // queue while running but pretend not steered: directly push via wake after turn?
    // Simulate a message arriving then the turn ending with it still queued:
    s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, inbox: [{ text: "queued" }] } } };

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

    const firstStall = reduceManager(s, { type: "tick", nowMs: 100 });
    expect(firstStall.effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
      recordSessionId: "sess-poison",
    }]);
    expect(firstStall.state.agents.a).toMatchObject({
      sessionId: "sess-poison",
      stalledSessionId: "sess-poison",
    });

    s = reduceManager(firstStall.state, {
      type: "turn_completed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-1",
      nowMs: 101,
      endReason: "errored",
      terminationCause: "killed_stalled",
    }).state;
    expect(s.agents.a.stalledSessionId).toBe("sess-poison");
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "m2", text: "m2" }, nowMs: 102 }).state;
    const respawn = reduceManager(s, { type: "exit", agentId: "a" });
    expect(respawn.effects).toContainEqual({
      type: "spawn",
      agentId: "a",
      messages: [{ id: "m2", text: "m2" }],
      resumeSessionId: "sess-poison",
    });

    s = reduceManager(respawn.state, {
      type: "attach_session",
      agentId: "a",
      sessionInstanceId: "session-instance-2",
      nowMs: 103,
    }).state;
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: "session-instance-2",
      turnId: "turn-2",
      commandIds: [],
      nowMs: 103,
    }).state;
    s = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 103 }).state;
    s = reduceManager(s, { type: "backend_session", agentId: "a", sessionId: "sess-poison" }).state;

    const secondStall = reduceManager(s, { type: "tick", nowMs: 203 });
    expect(secondStall.effects).toEqual([{
      type: "terminate_stalled",
      agentId: "a",
      forgetSessionId: "sess-poison",
    }]);
    expect(secondStall.state.agents.a.sessionId).toBeNull();
    expect(secondStall.state.agents.a.stalledSessionId).toBeNull();

    s = reduceManager(secondStall.state, {
      type: "wake",
      agentId: "a",
      message: { id: "m3", text: "m3" },
      nowMs: 204,
    }).state;
    expect(reduceManager(s, { type: "exit", agentId: "a" }).effects).toContainEqual({
      type: "spawn",
      agentId: "a",
      messages: [{ id: "m3", text: "m3" }],
      resumeSessionId: null,
    });
  });

  it("resets the stall breaker after a clean completion or a different backend session", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), turnId: "turn-1", sessionId: "sess-1" });
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    expect(s.agents.a.stalledSessionId).toBe("sess-1");

    const clean = reduceManager(s, {
      type: "turn_completed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-1",
      nowMs: 101,
    });
    expect(clean.effects).toEqual([{
      type: "clear_stall_recovery",
      agentId: "a",
      sessionId: "sess-1",
    }]);
    s = clean.state;
    expect(s.agents.a.stalledSessionId).toBeNull();

    s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, stalledSessionId: "sess-1" } } };
    s = reduceManager(s, { type: "backend_session", agentId: "a", sessionId: "sess-2" }).state;
    expect(s.agents.a.stalledSessionId).toBeNull();
    expect(s.agents.a.sessionId).toBe("sess-2");
  });

  it("rolls back attempt/fence transitions and keeps a failed clear fail-closed", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), turnId: "turn-1", sessionId: "sess-poison" });

    const first = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    s = reduceManager(first, {
      type: "stall_control_failed",
      agentId: "a",
      sessionId: "sess-poison",
      transition: "attempt",
    }).state;
    expect(s.agents.a).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: null,
      stoppingSince: null,
    });

    s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, stalledSessionId: "sess-poison" } } };
    const repeated = reduceManager(s, { type: "tick", nowMs: 101 }).state;
    expect(repeated.agents.a).toMatchObject({ status: "stopping", sessionId: null, stalledSessionId: null });
    s = reduceManager(repeated, {
      type: "stall_control_failed",
      agentId: "a",
      sessionId: "sess-poison",
      transition: "fence",
    }).state;
    expect(s.agents.a).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: "sess-poison",
      stoppingSince: null,
    });

    const completed = completeRoot(s, "turn-1", 102).state;
    expect(completed.agents.a.stalledSessionId).toBeNull();
    s = reduceManager(completed, {
      type: "stall_control_failed",
      agentId: "a",
      sessionId: "sess-poison",
      transition: "clear",
    }).state;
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
    s = reduceManager(s, {
      type: "turn_tool_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      nowMs: 10,
    }).state;
    expect(s.agents.a.execution.lease).toMatchObject({
      state: "active",
      lastWorkAt: 10,
      outstandingToolUses: 1,
    });

    const blocked = s;
    s = reduceManager(s, {
      type: "turn_tool_finished",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "child-turn",
      nowMs: 20,
    }).state;
    expect(s).toBe(blocked);
    s = reduceManager(s, {
      type: "turn_tool_finished",
      agentId: "a",
      sessionInstanceId: "stale-session",
      turnId: "root-turn",
      nowMs: 30,
    }).state;
    expect(s).toBe(blocked);
    expect(reduceManager(s, { type: "tick", nowMs: 200 }).effects).toEqual([]);

    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 210 }).state;
    expect(s.agents.a.execution.lease).toEqual({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 10,
      nativeDeadlineAt: 110,
      recoveryExtensionsUsed: 0,
    });
    const resetting = s;
    s = reduceManager(s, {
      type: "turn_tool_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      nowMs: 220,
    }).state;
    expect(s).toBe(resetting);

    let finished = bootRunningAgent({ state: createInitialManagerState(100), message: { text: "root" }, turnId: "root-turn" });
    finished = reduceManager(finished, {
      type: "turn_tool_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      nowMs: 10,
    }).state;
    finished = reduceManager(finished, {
      type: "turn_tool_finished",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      nowMs: 60,
    }).state;
    expect(finished.agents.a.execution.lease).toEqual({
      state: "active",
      identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn" },
      lastWorkAt: 60,
      nativeDeadlineAt: 160,
      recoveryExtensionsUsed: 0,
    });
    expect(reduceManager(finished, { type: "tick", nowMs: 159 }).effects).toEqual([]);
    expect(reduceManager(finished, { type: "tick", nowMs: 160 }).effects).toEqual([
      { type: "terminate_stalled", agentId: "a" },
    ]);
  });

  it("settles identified tool blockers exactly once across duplicate and late lifecycle events", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100), message: { text: "root" }, turnId: "root-turn" });
    const lifecycle = (
      state: ManagerState,
      type: "turn_tool_started" | "turn_tool_finished",
      callId: string,
      nowMs: number,
    ): ManagerState => reduceManager(state, {
      type,
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      callId,
      nowMs,
    }).state;

    s = lifecycle(s, "turn_tool_started", "call-1", 10);
    s = lifecycle(s, "turn_tool_started", "call-1", 20);
    s = lifecycle(s, "turn_tool_started", "call-2", 30);
    expect(s.agents.a.execution.lease).toMatchObject({
      outstandingToolUses: 2,
      outstandingToolCallIds: ["call-1", "call-2"],
      lastWorkAt: 30,
    });

    const leaseBeforeAnonymousFinish = s.agents.a.execution.lease;
    s = reduceManager(s, {
      type: "turn_tool_finished",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      nowMs: 35,
    }).state;
    expect(s.agents.a.execution.lease).toEqual(leaseBeforeAnonymousFinish);
    expect(s.agents.a.execution.lease.state === "active" ? s.agents.a.execution.lease.lastWorkAt : undefined).toBe(30);

    s = lifecycle(s, "turn_tool_finished", "call-1", 40);
    s = lifecycle(s, "turn_tool_finished", "call-1", 50);
    expect(s.agents.a.execution.lease).toMatchObject({
      outstandingToolUses: 1,
      outstandingToolCallIds: ["call-2"],
      lastWorkAt: 40,
    });
    expect(reduceManager(s, { type: "tick", nowMs: 500 }).effects).toEqual([]);

    s = lifecycle(s, "turn_tool_finished", "call-2", 60);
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

    s = reduceManager(s, {
      type: "turn_tool_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "root-turn",
      callId: "late-call",
      nowMs: 20,
    }).state;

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

    const r = reduceManager(s, { type: "tick", nowMs: 200 });
    expect(r.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(r.state.agents.a.sessionId).toBe("sess-1"); // preserved for resume
  });

  it("keeps the idle clock across hibernation and requests memory maintenance without resetting", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });

    const hibernating = reduceManager(s, { type: "tick", nowMs: 100 });
    expect(hibernating.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(hibernating.state.agents.a).toMatchObject({ status: "stopping", idleSince: 0 });

    s = reduceManager(hibernating.state, {
      type: "session_closed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
    }).state;
    expect(s.agents.a.idleSince).toBe(0);
    s = reduceManager(s, { type: "exit", agentId: "a" }).state;
    expect(s.agents.a).toMatchObject({ status: "idle", idleSince: 0, sessionId: "sess-1" });
    expect(reduceManager(s, { type: "tick", nowMs: 999 }).effects).toEqual([]);

    const due = reduceManager(s, { type: "tick", nowMs: 1_000 });
    expect(due.effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
    expect(due.state.agents.a).toMatchObject({ status: "idle", sessionId: "sess-1", idleSince: 1_000 });
    expect(reduceManager(due.state, { type: "tick", nowMs: 1_001 }).effects).toEqual([]);
  });

  it("cancels the idle reset clock when a new message wakes a hibernated agent", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    s = reduceManager(s, {
      type: "session_closed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
    }).state;
    s = reduceManager(s, { type: "exit", agentId: "a" }).state;

    const wake = reduceManager(s, {
      type: "wake",
      agentId: "a",
      message: { text: "new work" },
      nowMs: 500,
    });
    expect(wake.effects).toEqual([{
      type: "spawn",
      agentId: "a",
      messages: [{ text: "new work" }],
      resumeSessionId: "sess-1",
    }]);
    expect(wake.state.agents.a.idleSince).toBeNull();
    expect(reduceManager(wake.state, { type: "tick", nowMs: 2_000 }).effects).toEqual([]);
  });

  it("requests maintenance for a quiescent session and suppresses adjacent ticks", () => {
    const s = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    const due = reduceManager(s, { type: "tick", nowMs: 100 });
    expect(due.effects).toEqual([{ type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" }]);
    expect(due.state.agents.a).toMatchObject({ status: "running", sessionId: "sess-1", resetting: false });
    expect(reduceManager(due.state, { type: "tick", nowMs: 101 }).effects).toEqual([]);
  });

  it("root progress after a stale turn_end restores active work and cancels idle hibernation", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(10_000, 100) });

    // Models the pre-fix ownership corruption: a child completion was mistaken
    // for the root terminal, but the parent keeps emitting real tool/content
    // progress well past the idle timeout.
    s = completeRoot(s, "turn-a", 10).state;
    expect(s.agents.a).toMatchObject({ turnActive: false, idleSince: 10 });
    s = reduceManager(s, { type: "turn_work", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "turn-a", nowMs: 50 }).state;
    expect(s.agents.a).toMatchObject({ turnActive: true, idleSince: null, lastProgressAt: 50 });
    s = reduceManager(s, { type: "turn_work", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "turn-a", nowMs: 250 }).state;
    expect(reduceManager(s, { type: "tick", nowMs: 500 }).effects).toEqual([]);

    // A genuine later root completion still arms and executes normal idle stop.
    s = completeRoot(s, "turn-a", 501).state;
    expect(reduceManager(s, { type: "tick", nowMs: 700 }).effects).toEqual([
      { type: "stop", agentId: "a", reason: "idle_timeout" },
    ]);
  });

  it("rejects stale/child turn terminals and activity outside the canonical execution lease", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(10_000, 100), turnId: "root-turn" });

    const beforeChildTerminal = s;
    s = completeRoot(s, "child-turn", 10).state;
    expect(s).toBe(beforeChildTerminal);
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "root-turn", idleSince: null });

    s = completeRoot(s, "root-turn", 20).state;
    s = reduceManager(s, { type: "turn_work", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "child-turn", nowMs: 30 }).state;
    expect(s.agents.a).toMatchObject({ turnActive: false, turnId: "root-turn", idleSince: 20 });

    s = reduceManager(s, { type: "turn_work", agentId: "a", sessionInstanceId: SESSION_INSTANCE, turnId: "root-turn", nowMs: 40 }).state;
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "root-turn", idleSince: null });
  });

  it("does not let a duplicate previous terminal end a newly delivered turn before its identity is established", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(10_000, 100),
      message: { text: "first" },
      turnId: "turn-1",
      completeAt: 2,
    });
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "second" }, nowMs: 3 }).state;
    s = startAdmission(s, "second", 3);
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "turn-1", lastDeliverAt: 3 });

    const beforeDuplicate = s;
    s = completeRoot(s, "turn-1", 4).state;
    expect(s).toBe(beforeDuplicate);
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-2",
      commandIds: ["second"],
      nowMs: 5,
    }).state;
    expect(s.agents.a).toMatchObject({ turnActive: true, turnId: "turn-2" });
  });

  it("idle timeout of 0 disables hibernation", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100_000, 0), completeAt: 0 });
    expect(reduceManager(s, { type: "tick", nowMs: 10_000 }).effects).toEqual([]);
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
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "m2", text: "m2" }, nowMs: 20 }).state;
    s = startAdmission(s, "m2", 20);
    return s;
  }

  it("terminates a gated agent whose delivery got no process response past the threshold", () => {
    const s = toDeafOrphan();
    expect(s.agents.a.turnActive).toBe(true);
    expect(s.agents.a.inbox.length).toBe(0); // drained — slips stalled's gated sub-clause
    expect(s.agents.a.lastDeliverAt).toBe(20);
    expect(s.agents.a.lastProgressAt).toBe(10); // deliver newer than last progress

    const r = reduceManager(s, { type: "tick", nowMs: 200 });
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
    expect(reduceManager(s, { type: "tick", nowMs: 100 }).effects).toEqual([]); // 100-20 < 100
  });

  it("does NOT flag a healthy agent whose process reported progress after the delivery", () => {
    let s = toDeafOrphan();
    s = reduceManager(s, {
      type: "admission_settled",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "m2",
      outcome: "failed",
    }).state;
    expect(reduceManager(s, { type: "tick", nowMs: 200 }).effects).toEqual([]);
  });

  it("does NOT flag a fresh agent that never had a delivery (lastDeliverAt null)", () => {
    let s = bootRunningAgent({ state: createInitialManagerState(100) });
    expect(s.agents.a.lastDeliverAt).toBeNull();
    s = completeRoot(s, "turn-a", 1).state;
    expect(reduceManager(s, { type: "tick", nowMs: 200 }).effects).toEqual([]);
  });

  it("clears lastDeliverAt across a respawn (no cross-lifecycle stale suspicion)", () => {
    let s = toDeafOrphan();
    // The orphan gets terminated → exit → onExit; then respawn. lastDeliverAt
    // must be null again so the next lifecycle starts clean.
    s = reduceManager(s, { type: "tick", nowMs: 200 }).state; // → stopping + terminate
    s = reduceManager(s, { type: "exit", agentId: "a" }).state;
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
    s = reduceManager(s, { type: "begin_reset", agentId: "a", nowMs: 10 }).state; // resetting, resettingSince=10
    s = reduceManager(s, { type: "rewake_after_reset", agentId: "a", message: { text: "rewake" } }).state;
    s = reduceManager(s, { type: "exit", agentId: "a" }).state; // onExit → respawn, status=starting, resetting stays
    return s;
  }

  it("escalates a reset that never converged (resetting stuck in starting past the threshold)", () => {
    const s = toResetStuckOrphan();
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.resetting).toBe(true);
    expect(s.agents.a.resettingSince).toBe(10);

    // now - resettingSince = 200 - 10 = 190 >= 100 → escalate.
    const r = reduceManager(s, { type: "tick", nowMs: 200 });
    expect(r.effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT escalate before the reset-stuck threshold elapses", () => {
    const s = toResetStuckOrphan();
    // now - resettingSince = 100 - 10 = 90 < 100 → not yet.
    expect(reduceManager(s, { type: "tick", nowMs: 100 }).effects).toEqual([]);
  });

  it("does NOT re-escalate every tick while the forced exit is in flight (stopping guard)", () => {
    let s = toResetStuckOrphan();
    s = reduceManager(s, { type: "tick", nowMs: 200 }).state; // → stopping + terminate
    expect(s.agents.a.status).toBe("stopping");
    // Next tick before the exit lands: resetting still true, but status is
    // stopping → guard blocks a second terminate_stalled (no storm).
    expect(reduceManager(s, { type: "tick", nowMs: 210 }).effects).toEqual([]);
  });

  it("stops firing once the reset converges (enterStable clears resetting)", () => {
    let s = toResetStuckOrphan();
    // The respawn finally reaches running → spawned → enterStable clears the
    // reset window. The reconcile must go quiet.
    s = spawnRoot(s, 150);
    expect(s.agents.a.resetting).toBe(false);
    expect(s.agents.a.resettingSince).toBeNull();
    expect(reduceManager(s, { type: "tick", nowMs: 10_000 }).effects).toEqual([]);
  });

  it("re-escalates on a later tick if the forced exit's respawn wedges again", () => {
    let s = toResetStuckOrphan();
    s = reduceManager(s, { type: "tick", nowMs: 200 }).state; // → stopping + terminate
    // A new wake arrives during the still-open reset window — gated to inbox
    // (onWake's reset gate), NOT delivered. So the forced exit's onExit has
    // queued work → respawns into `starting` again, resetting still true (the
    // reset STILL hasn't converged). Without the new wake the first onExit would
    // have drained the sole rewake and settled idle = converged (correct); the
    // re-wedge only exists when there's fresh queued work each cycle.
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 210 }).state;
    s = reduceManager(s, { type: "exit", agentId: "a" }).state;
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.resetting).toBe(true);
    // A later tick past the (unchanged, begin_reset-stamped) window fires anew.
    const r = reduceManager(s, { type: "tick", nowMs: 400 });
    expect(r.effects).toEqual([{ type: "terminate_stalled", agentId: "a" }]);
  });

  it("does NOT escalate a normal (converged) agent with resetting false", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(100_000, 100_000, 100) }); // running, resetting=false
    expect(reduceManager(s, { type: "tick", nowMs: 10_000 }).effects).toEqual([]);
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
    return reduceManager(s, { type: "tick", nowMs: 100 }).state;
  }

  it("stamps stoppingSince and issues stop when entering stopping", () => {
    const s = bootRunningAgent({
      state: createInitialManagerState(1_000_000, 50, 1_000_000, 100),
      completeAt: 0,
    });
    const r = reduceManager(s, { type: "tick", nowMs: 100 });
    expect(r.effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    expect(r.state.agents.a.status).toBe("stopping");
    expect(r.state.agents.a.stoppingSince).toBe(100);
  });

  it("force_exits an agent wedged in stopping past the threshold (the black-hole escape)", () => {
    const s = toStoppingStuck();
    expect(s.agents.a.status).toBe("stopping");
    expect(s.agents.a.stoppingSince).toBe(100);
    // No exit ever came. nowMs - stoppingSince = 250 - 100 = 150 >= 100 → escape.
    const r = reduceManager(s, { type: "tick", nowMs: 250 });
    expect(r.effects).toEqual([{ type: "force_exit", agentId: "a", reason: "stopping_stuck" }]);
    // Still stopping this tick (the effect drives the transition out via onExit).
    expect(r.state.agents.a.status).toBe("stopping");
  });

  it("does NOT force_exit before the stopping-stuck threshold elapses", () => {
    const s = toStoppingStuck();
    // nowMs - stoppingSince = 150 - 100 = 50 < 100 → not yet.
    expect(reduceManager(s, { type: "tick", nowMs: 150 }).effects).toEqual([]);
  });

  it("clears stoppingSince on the synthetic exit (onExit) so it can't re-fire for the same episode", () => {
    let s = toStoppingStuck();
    s = reduceManager(s, { type: "tick", nowMs: 250 }).state; // force_exit emitted
    // The synthetic exit lands: onExit → settle idle (empty inbox) → stoppingSince cleared.
    s = reduceManager(s, { type: "exit", agentId: "a" }).state;
    expect(s.agents.a.stoppingSince).toBeNull();
    expect(s.agents.a.status).toBe("idle");
    // No more force_exit — the episode is over.
    expect(reduceManager(s, { type: "tick", nowMs: 10_000 }).effects).toEqual([]);
  });

  it("re-escalates if a respawn wedges in stopping AGAIN (fresh stoppingSince restarts the clock)", () => {
    let s = toStoppingStuck();
    // A wake queued during stopping so onExit respawns rather than settling idle.
    s = reduceManager(s, { type: "wake", agentId: "a", message: { text: "m2" }, nowMs: 200 }).state;
    s = reduceManager(s, { type: "tick", nowMs: 250 }).state; // force_exit
    s = reduceManager(s, { type: "exit", agentId: "a" }).state; // onExit → respawn (inbox>0) → starting
    expect(s.agents.a.status).toBe("starting");
    expect(s.agents.a.stoppingSince).toBeNull(); // cleared by onExit
    // The respawn never reaches running and gets stopped again (simulate another
    // idle-timeout path isn't reachable in starting; instead drive it via a
    // fresh stopping through the reset-stuck-like route is out of scope here).
    // Minimal: confirm a NEW stopping stamps a fresh clock.
    s = spawnRoot(s, 300); // running
    s = completeRoot(s, "turn-a", 300).state; // idle
    s = reduceManager(s, { type: "tick", nowMs: 400 }).state; // idle-timeout → stopping again
    expect(s.agents.a.status).toBe("stopping");
    expect(s.agents.a.stoppingSince).toBe(400); // fresh clock, not the old 100
    const r = reduceManager(s, { type: "tick", nowMs: 550 }); // 550-400=150>=100
    expect(r.effects).toEqual([{ type: "force_exit", agentId: "a", reason: "stopping_stuck" }]);
  });

  it("does NOT force_exit a healthy running agent (stoppingSince null)", () => {
    const s = bootRunningAgent({ state: createInitialManagerState(1_000_000, 1_000_000, 1_000_000, 100) });
    expect(s.agents.a.stoppingSince).toBeNull();
    expect(reduceManager(s, { type: "tick", nowMs: 10_000 }).effects).toEqual([]);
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
    s = reduceManager(s, { type: "wake", agentId: "a", message: { id: "old", text: "old exact text" }, nowMs: 0 }).state;
    s = reduceManager(s, {
      type: "attach_session",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      nowMs: 1,
    }).state;
    s = reduceManager(s, { type: "spawned", agentId: "a", nowMs: 1 }).state;
    s = reduceManager(s, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "reused-command",
      exactAgentMsg: { id: "reused-command", seq: 7, text: "old exact text" },
      mode: "busy",
      requeueOnFailure: true,
      nowMs: 2,
    }).state;

    const replacementSession = "session-instance-b";
    const rotated = reduceManager(s, {
      type: "attach_session",
      agentId: "a",
      sessionInstanceId: replacementSession,
      nowMs: 3,
    });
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
      const late = reduceManager(s, {
        type: "admission_settled",
        agentId: "a",
        sessionInstanceId: SESSION_INSTANCE,
        commandId: "reused-command",
        outcome,
      });
      expect(late.state).toBe(s);
      expect(late.effects).toEqual([]);
      expect(late.state.agents.a).toEqual(replacement);
    }
    const beforeOldTimeout = reduceManager(s, { type: "tick", nowMs: 150 });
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
    s = reduceManager(s, {
      type: "attach_session",
      agentId: "a",
      sessionInstanceId: replacementSession,
      nowMs: 4,
    }).state;
    s = startAdmission(s, "new-pending", 5, replacementSession);
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: replacementSession,
      turnId: "reused-turn",
      commandIds: ["new-pending"],
      nowMs: 6,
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
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "unexpected-turn",
      commandIds: [],
      nowMs: 2,
    }).state;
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
      state = reduceManager(state, { type: "session_activity", agentId: "a", sessionInstanceId: epoch, observation: { status, source: "native" }, nowMs }).state;
    };
    observe("running", 50);
    expect(state.agents.a).toMatchObject({ turnActive: false, idleSince: null });
    expect(isActivelyWorking(state.agents.a!)).toBe(true);
    expect(reduceManager(state, { type: "tick", nowMs: 500 }).effects).toEqual([]);
    observe("unknown", 600);
    expect(isActivelyWorking(state.agents.a!)).toBe(false);
    expect(reduceManager(state, { type: "tick", nowMs: 5_000 }).effects).toEqual([]);
    observe("idle", 5_001);
    expect(isActivelyWorking(state.agents.a!)).toBe(false);
    expect(state.agents.a?.idleSince).toBe(5_001);
    expect(reduceManager(state, { type: "tick", nowMs: 5_050 }).effects).toEqual([]);
    expect(reduceManager(state, { type: "tick", nowMs: 5_102 }).effects).toEqual([{ type: "stop", agentId: "a", reason: "idle_timeout" }]);
    const before = state;
    observe("running", 5_200, "old-session");
    expect(state).toBe(before);
    state = reduceManager(state, { type: "session_closed", agentId: "a", sessionInstanceId: SESSION_INSTANCE }).state;
    observe("running", 5_201);
    expect(state.agents.a?.sessionActivity).toBeUndefined();
  });
});

describe("drainInbox unread wake collapsing", () => {
  it("collapses multiple queued unread wakes into one while preserving FIFO order of external IM and webhook messages", () => {
    let state = register(createInitialManagerState(), "a");
    state = reduceManager(state, { type: "wake", agentId: "a", message: { text: "boot" }, nowMs: 0 }).state;
    // Queue a mixed batch while status === "starting":
    state = reduceManager(state, {
      type: "wake",
      agentId: "a",
      message: { id: "wake_1", text: "unread 1", includeWakeFooter: true },
      nowMs: 1,
    }).state;
    state = reduceManager(state, {
      type: "wake",
      agentId: "a",
      message: { id: "im_1", text: '{"kind":"im","text":"tg"}' },
      nowMs: 2,
    }).state;
    state = reduceManager(state, {
      type: "wake",
      agentId: "a",
      message: { id: "wake_2", text: "unread 2", includeWakeFooter: true },
      nowMs: 3,
    }).state;
    state = reduceManager(state, {
      type: "wake",
      agentId: "a",
      message: { id: "wh_1", text: "[Webhook] build passed" },
      nowMs: 4,
    }).state;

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

  it("ignores timestamps outside [05:00, 08:00), empty sessions, and freshly created sessions under min age", () => {
    const tBefore = localMs(2026, 12, 10, 4, 59, 59);
    const tAfter = localMs(2026, 12, 10, 8, 0, 0);
    let s = register(register(createInitialManagerState(), "empty"), "fresh");
    s = reduceManager(s, { type: "backend_session", agentId: "fresh", sessionId: "sess-fresh", nowMs: localMs(2026, 12, 10, 7, 59, 30) }).state;

    expect(reduceManager(s, { type: "tick", nowMs: tBefore }).effects).toEqual([]);
    expect(reduceManager(s, { type: "tick", nowMs: tAfter }).effects).toEqual([]);
    // Empty session (sessionId === null) and 10s-old session (< 60s) must not trigger.
    expect(reduceManager(s, { type: "tick", nowMs: localMs(2026, 12, 10, 7, 59, 40) }).effects).toEqual([]);
    // Once session age >= 60s inside window (and past slot), daily reset fires.
    const slot = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "fresh")!;
    const sOld = reduceManager(
      register(createInitialManagerState(), "fresh"),
      { type: "backend_session", agentId: "fresh", sessionId: "sess-fresh", nowMs: slot.slotMs - DAILY_RESET_MIN_SESSION_AGE_MS },
    ).state;
    expect(reduceManager(sOld, { type: "tick", nowMs: slot.slotMs }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "fresh", sessionId: "sess-fresh", reason: "daily" },
    ]);
  });

  it("triggers continuously active non-empty sessions serially in daily randomized slot order and deduplicates per day", () => {
    const dayStart = localMs(2026, 12, 10, 5, 0);
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const slots = ["bot-a", "bot-b", "bot-c"]
      .map((id) => ({ id, slot: dailyResetSlotMs(dayStart, id)! }))
      .sort((a, b) => a.slot.slotMs - b.slot.slotMs || a.id.localeCompare(b.id));
    const [first, second, third] = slots;

    let s = createInitialManagerState();
    for (const { id } of slots) {
      s = register(s, id);
      s = reduceManager(s, { type: "wake", agentId: id, message: { text: "busy" }, nowMs: prevNight }).state;
      s = reduceManager(s, { type: "backend_session", agentId: id, sessionId: `sess-${id}`, nowMs: prevNight }).state;
    }

    // Even when all bots are continuously active (idleSince === null), ticking at 07:59 fires strictly one at a time in randomized slot order.
    const tLate = localMs(2026, 12, 10, 7, 59);
    const firstTick = reduceManager(s, { type: "tick", nowMs: tLate });
    expect(firstTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: `sess-${first!.id}`, reason: "daily" },
    ]);

    // While first bot is still resetting, adjacent ticks do NOT dispatch second bot concurrently.
    const blockedTick = reduceManager(firstTick.state, { type: "tick", nowMs: tLate + 2_000 });
    expect(blockedTick.effects).toEqual([]);

    // Once first bot completes reset_session, second bot dispatches immediately on next tick.
    const afterFirstReset = reduceManager(blockedTick.state, { type: "reset_session", agentId: first!.id }).state;
    const secondTick = reduceManager(afterFirstReset, { type: "tick", nowMs: tLate + 4_000 });
    expect(secondTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: second!.id, sessionId: `sess-${second!.id}`, reason: "daily" },
    ]);

    // If second bot hangs past 15m cap, serial lock clears so third bot is not starved.
    const capStart = localMs(2026, 12, 10, 7, 40);
    const capState: ManagerState = {
      ...secondTick.state,
      activeDailyReset: { agentId: second!.id, startedAtMs: capStart },
    };
    const thirdTick = reduceManager(capState, { type: "tick", nowMs: capStart + DAILY_RESET_ACTIVE_TIMEOUT_MS });
    expect(thirdTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: third!.id, sessionId: `sess-${third!.id}`, reason: "daily" },
    ]);

    // After third resets, no bot triggers again on the same day.
    const allDone = reduceManager(thirdTick.state, { type: "reset_session", agentId: third!.id }).state;
    expect(reduceManager(allDone, { type: "tick", nowMs: localMs(2026, 12, 10, 7, 59, 59) }).effects).toEqual([]);

    // Next day with a new non-empty session becomes eligible again.
    const nextDaySession = reduceManager(allDone, {
      type: "backend_session",
      agentId: first!.id,
      sessionId: "sess-next-day",
      nowMs: localMs(2026, 12, 10, 20, 0),
    }).state;
    const nextSlot = dailyResetSlotMs(localMs(2026, 12, 11, 5, 0), first!.id)!;
    expect(reduceManager(nextDaySession, { type: "tick", nowMs: nextSlot.slotMs }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: "sess-next-day", reason: "daily" },
    ]);
  });

  it("holds serial daily reset lock while the active bot still has queued or pending maintenance admissions", () => {
    const dayStart = localMs(2026, 12, 10, 5, 0);
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const [first, second] = ["bot-a", "bot-b"]
      .map((id) => ({ id, slot: dailyResetSlotMs(dayStart, id)! }))
      .sort((a, b) => a.slot.slotMs - b.slot.slotMs || a.id.localeCompare(b.id));

    let s = createInitialManagerState();
    for (const id of [first!.id, second!.id]) {
      s = register(s, id);
      s = reduceManager(s, { type: "wake", agentId: id, message: { text: "busy" }, nowMs: prevNight }).state;
      s = reduceManager(s, { type: "backend_session", agentId: id, sessionId: `sess-${id}`, nowMs: prevNight }).state;
    }

    const tLate = localMs(2026, 12, 10, 7, 50);
    const firstTick = reduceManager(s, { type: "tick", nowMs: tLate });
    expect(firstTick.effects).toEqual([
      { type: "maintain_idle_memory", agentId: first!.id, sessionId: `sess-${first!.id}`, reason: "daily" },
    ]);

    // Simulate prior turn completing (idleSince stamped >= startedAtMs) while maintenance is still queued in inbox/pendingAdmissions.
    const withPendingMaintenance: ManagerState = {
      ...firstTick.state,
      agents: {
        ...firstTick.state.agents,
        [first!.id]: {
          ...firstTick.state.agents[first!.id]!,
          status: "running",
          idleSince: tLate + 1_000,
          inbox: [{ id: "maint-1", text: "maintenance" }],
        },
      },
    };
    expect(reduceManager(withPendingMaintenance, { type: "tick", nowMs: tLate + 2_000 }).effects).toEqual([]);

    // Once active work is truly finished (inbox empty, not actively working), serial lock releases for second bot.
    const trulyIdle: ManagerState = {
      ...withPendingMaintenance,
      agents: {
        ...withPendingMaintenance.agents,
        [first!.id]: {
          ...withPendingMaintenance.agents[first!.id]!,
          inbox: [],
          execution: {
            sessionInstanceId: SESSION_INSTANCE,
            lease: {
              state: "none",
              lastTerminal: {
                identity: { sessionInstanceId: SESSION_INSTANCE, turnId: "t1" },
                at: tLate + 1_000,
              },
            },
          },
        },
      },
    };
    expect(reduceManager(trulyIdle, { type: "tick", nowMs: tLate + 4_000 }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: second!.id, sessionId: `sess-${second!.id}`, reason: "daily" },
    ]);
  });

  it("coalescing unread wakes in drainInbox preserves the newest unreadLaunchId", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" } });
    // Stopping while two unread wakes queue in inbox -> exit drains and coalesces them.
    s = { ...s, agents: { ...s.agents, a: { ...s.agents.a, status: "stopping" } } };
    s = reduceManager(s, {
      type: "wake",
      agentId: "a",
      message: { id: "u1", text: "unread", includeWakeFooter: true, unreadLaunchId: "l_old" },
      nowMs: 3,
    }).state;
    s = reduceManager(s, {
      type: "wake",
      agentId: "a",
      message: { id: "u2", text: "unread", includeWakeFooter: true, unreadLaunchId: "l_new" },
      nowMs: 4,
    }).state;
    const exited = reduceManager(s, { type: "exit", agentId: "a" });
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

  it("admission_settled('rejected') restores idleSince when clearing the last pending admission on a non-working running agent", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" }, completeAt: 3 });
    s = reduceManager(s, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "steer-1",
      exactAgentMsg: { id: "steer-1", text: "steer" },
      mode: "idle",
      requeueOnFailure: false,
      nowMs: 4,
    }).state;
    expect(s.agents.a.idleSince).toBeNull();

    const settled = reduceManager(s, {
      type: "admission_settled",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "steer-1",
      outcome: "rejected",
      nowMs: 5,
    });
    expect(settled.state.agents.a.turnActive).toBe(false);
    expect(settled.state.agents.a.idleSince).toBe(5);
  });

  it("drops ephemeral inbox reminders on exit and delivery_rejected instead of requeuing or spawning a zombie session", () => {
    let s = bootRunningAgent({ wakeAt: 1, spawnAt: 2, message: { id: "root", text: "root" }, completeAt: 3 });
    const rejected = reduceManager(s, {
      type: "delivery_rejected",
      agentId: "a",
      message: { id: "a:memory-token:200000:1", text: "[Memory Reminder] 200k", ephemeral: true },
      mode: "idle",
    });
    expect(rejected.state.agents.a.inbox).toEqual([]);
    expect(rejected.effects).toEqual([]);

    s = reduceManager(s, {
      type: "queue_delivery",
      agentId: "a",
      messages: [{ id: "a:memory-token:200000:1", text: "[Memory Reminder] 200k", ephemeral: true }],
    }).state;
    const exited = reduceManager(s, { type: "exit", agentId: "a", terminationSemantics: "owner_request" });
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
    unworked = reduceManager(unworked, { type: "backend_session", agentId: "a", sessionId: "sess-1" }).state;
    unworked = {
      ...unworked,
      agents: { ...unworked.agents, a: { ...unworked.agents.a, idleSince: 0 } },
    };
    expect(reduceManager(unworked, { type: "tick", nowMs: 1_000 }).effects).toEqual([]);

    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 100, 100_000, 100_000, 1_000),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;
    s = reduceManager(s, { type: "session_closed", agentId: "a", sessionInstanceId: SESSION_INSTANCE }).state;
    s = reduceManager(s, { type: "exit", agentId: "a", terminationSemantics: "idle_stop" }).state;

    const firstDue = reduceManager(s, { type: "tick", nowMs: 1_000 });
    expect(firstDue.effects).toEqual([{ type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" }]);

    // Deliver the maintenance turn and complete cleanly WITHOUT calling reset_session.
    let afterMaint = reduceManager(firstDue.state, {
      type: "wake",
      agentId: "a",
      message: { id: "a:memory-maintenance:1", text: "maintain", memoryMaintenance: true },
      nowMs: 1_001,
    }).state;
    afterMaint = reduceManager(afterMaint, {
      type: "attach_session",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      nowMs: 1_002,
    }).state;
    afterMaint = reduceManager(afterMaint, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "a:memory-maintenance:1",
      exactAgentMsg: { id: "a:memory-maintenance:1", text: "maintain", memoryMaintenance: true },
      mode: "idle",
      requeueOnFailure: false,
      nowMs: 1_002,
    }).state;
    afterMaint = reduceManager(afterMaint, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-maint",
      commandIds: ["a:memory-maintenance:1"],
      nowMs: 1_003,
    }).state;
    afterMaint = reduceManager(afterMaint, { type: "spawned", agentId: "a", nowMs: 1_003 }).state;
    afterMaint = completeRoot(afterMaint, "turn-maint", 1_010).state;

    // Even after hibernation and another 3h, maintenance must NOT fire again.
    afterMaint = reduceManager(afterMaint, { type: "tick", nowMs: 1_110 }).state;
    afterMaint = reduceManager(afterMaint, {
      type: "session_closed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
    }).state;
    afterMaint = reduceManager(afterMaint, { type: "exit", agentId: "a", terminationSemantics: "idle_stop" }).state;
    expect(reduceManager(afterMaint, { type: "tick", nowMs: 3_000 }).effects).toEqual([]);

    // A subsequent clean real turn re-arms dirty and triggers maintenance once after 3h.
    let rearmed = reduceManager(afterMaint, {
      type: "wake",
      agentId: "a",
      message: { id: "real-2", text: "new task" },
      nowMs: 3_001,
    }).state;
    rearmed = spawnRoot(rearmed, 3_002, "turn-real-2");
    rearmed = completeRoot(rearmed, "turn-real-2", 3_010).state;
    expect(reduceManager(rearmed, { type: "tick", nowMs: 4_010 }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
  });

  it("marks dirty when real work is steered into or queued behind a maintenance turn", () => {
    let s = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    s = reduceManager(s, { type: "tick", nowMs: 100 }).state;

    // Start maintenance on the live running session.
    s = reduceManager(s, {
      type: "wake",
      agentId: "a",
      message: { id: "maint-1", text: "maintain", memoryMaintenance: true },
      nowMs: 101,
    }).state;
    s = reduceManager(s, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "maint-1",
      exactAgentMsg: { id: "maint-1", text: "maintain", memoryMaintenance: true },
      mode: "idle",
      requeueOnFailure: false,
      nowMs: 101,
    }).state;
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-m1",
      commandIds: ["maint-1"],
      nowMs: 102,
    }).state;

    // Busy-steer a real user message and settle it accepted into the active turn.
    s = reduceManager(s, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "steer-real",
      exactAgentMsg: { id: "steer-real", text: "urgent question" },
      mode: "busy",
      requeueOnFailure: true,
      nowMs: 103,
    }).state;
    s = reduceManager(s, {
      type: "admission_settled",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "steer-real",
      outcome: "accepted",
      nowMs: 104,
    }).state;
    s = completeRoot(s, "turn-m1", 110).state;

    expect(reduceManager(s, { type: "tick", nowMs: 210 }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);

    // Queued next-turn real message drained after maintenance marks dirty on its own clean turn.
    let q = reduceManager(s, { type: "tick", nowMs: 210 }).state;
    q = reduceManager(q, {
      type: "wake",
      agentId: "a",
      message: { id: "maint-2", text: "maintain", memoryMaintenance: true },
      nowMs: 211,
    }).state;
    q = reduceManager(q, {
      type: "admission_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      commandId: "maint-2",
      exactAgentMsg: { id: "maint-2", text: "maintain", memoryMaintenance: true },
      mode: "idle",
      requeueOnFailure: false,
      nowMs: 211,
    }).state;
    q = reduceManager(q, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-m2",
      commandIds: ["maint-2"],
      nowMs: 212,
    }).state;
    q = reduceManager(q, {
      type: "queue_delivery",
      agentId: "a",
      messages: [{ id: "queued-real", text: "after maintenance" }],
    }).state;
    const drained = reduceManager(q, {
      type: "turn_completed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-m2",
      nowMs: 215,
    });
    expect(drained.effects).toEqual([
      { type: "send", agentId: "a", message: { id: "queued-real", text: "after maintenance" }, mode: "idle" },
    ]);
    let next = reduceManager(drained.state, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-q",
      commandIds: [],
      nowMs: 216,
    }).state;
    next = completeRoot(next, "turn-q", 220).state;
    expect(reduceManager(next, { type: "tick", nowMs: 320 }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);
  });

  it("blocks maintenance after errored turns, stalls, admission timeouts, and failed exits until recovery", () => {
    // 1. Errored turn (429 / /login / turn_failed) sets circuit-breaker even though idleSince is stamped.
    let errored = bootRunningAgent({
      state: createInitialManagerState(100_000, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
    });
    errored = reduceManager(errored, {
      type: "turn_completed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-a",
      nowMs: 10,
      endReason: "errored",
      terminationCause: "runtime_error",
    }).state;
    expect(errored.agents.a.idleSince).toBe(10);
    expect(reduceManager(errored, { type: "tick", nowMs: 200 }).effects).toEqual([]);

    // Interrupted turn neither clears the breaker nor marks dirty.
    let interrupted = reduceManager(errored, {
      type: "wake",
      agentId: "a",
      message: { id: "int-1", text: "retry" },
      nowMs: 201,
    }).state;
    interrupted = reduceManager(interrupted, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-int",
      commandIds: [],
      nowMs: 202,
    }).state;
    interrupted = reduceManager(interrupted, {
      type: "turn_completed",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-int",
      nowMs: 210,
      endReason: "interrupted",
    }).state;
    expect(reduceManager(interrupted, { type: "tick", nowMs: 400 }).effects).toEqual([]);

    // Next clean real turn clears the circuit-breaker and marks dirty.
    let recovered = reduceManager(interrupted, {
      type: "wake",
      agentId: "a",
      message: { id: "ok-1", text: "healthy again" },
      nowMs: 401,
    }).state;
    recovered = reduceManager(recovered, {
      type: "turn_started",
      agentId: "a",
      sessionInstanceId: SESSION_INSTANCE,
      turnId: "turn-ok",
      commandIds: [],
      nowMs: 402,
    }).state;
    recovered = completeRoot(recovered, "turn-ok", 410).state;
    expect(reduceManager(recovered, { type: "tick", nowMs: 510 }).effects).toEqual([
      { type: "maintain_idle_memory", agentId: "a", sessionId: "sess-1" },
    ]);

    // 2. Failed exits (spawn failure, abnormal exit, killed_stalled, force_exit, commandFailed) trip breaker.
    const failedExitCases: Array<Partial<Extract<Parameters<typeof reduceManager>[1], { type: "exit" }>>> = [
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
      failed = reduceManager(failed, { type: "exit", agentId: "a", ...exitPatch }).state;
      failed = {
        ...failed,
        agents: { ...failed.agents, a: { ...failed.agents.a, idleSince: 0 } },
      };
      expect(reduceManager(failed, { type: "tick", nowMs: 500 }).effects).toEqual([]);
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
    stalled = reduceManager(stalled, { type: "tick", nowMs: 100 }).state;
    expect(stalled.agents.a.memoryMaintenanceBlocked).toBe(true);
    expect(stalled.agents.a.memoryMaintenanceDirty).toBe(false);

    let expired = bootRunningAgent({
      state: createInitialManagerState(50, 0, 100_000, 100_000, 100),
      sessionId: "sess-1",
      completeAt: 0,
    });
    expired = startAdmission(expired, "stuck-cmd", 10);
    expired = reduceManager(expired, { type: "tick", nowMs: 100 }).state;
    expect(expired.agents.a.memoryMaintenanceBlocked).toBe(true);
    expect(expired.agents.a.memoryMaintenanceDirty).toBe(false);

    // 4. Manual reset_session clears breaker and dirty (and keeps maintenance off until next clean turn).
    const reset = reduceManager(errored, { type: "reset_session", agentId: "a" }).state;
    expect(reset.agents.a).toMatchObject({
      sessionId: null,
      memoryMaintenanceBlocked: false,
      memoryMaintenanceDirty: false,
    });
  });

  it("skips daily 05:00-08:00 reset when circuit-broken while preserving healthy daily reset semantics", () => {
    const prevNight = localMs(2026, 12, 9, 23, 0);
    const slotA = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-broken")!;
    const slotB = dailyResetSlotMs(localMs(2026, 12, 10, 5, 0), "bot-healthy")!;
    const afterBothSlots = Math.max(slotA.slotMs, slotB.slotMs) + 1_000;

    let s = register(
      register(createInitialManagerState(100_000, 0), "bot-broken"),
      "bot-healthy",
    );
    // Healthy bot has only backend_session (dirty = false, blocked = false) -> daily reset must still fire.
    s = reduceManager(s, {
      type: "backend_session",
      agentId: "bot-healthy",
      sessionId: "sess-healthy",
      nowMs: prevNight,
    }).state;

    // Broken bot had a failed turn -> blocked = true -> daily reset must skip it.
    s = reduceManager(s, {
      type: "wake",
      agentId: "bot-broken",
      message: { id: "m-fail", text: "work" },
      nowMs: prevNight,
    }).state;
    s = reduceManager(s, {
      type: "attach_session",
      agentId: "bot-broken",
      sessionInstanceId: "si-broken",
      nowMs: prevNight,
    }).state;
    s = reduceManager(s, {
      type: "turn_started",
      agentId: "bot-broken",
      sessionInstanceId: "si-broken",
      turnId: "t-broken",
      commandIds: [],
      nowMs: prevNight,
    }).state;
    s = reduceManager(s, { type: "spawned", agentId: "bot-broken", nowMs: prevNight }).state;
    s = reduceManager(s, {
      type: "backend_session",
      agentId: "bot-broken",
      sessionId: "sess-broken",
      nowMs: prevNight,
    }).state;
    s = reduceManager(s, {
      type: "turn_completed",
      agentId: "bot-broken",
      sessionInstanceId: "si-broken",
      turnId: "t-broken",
      nowMs: prevNight + 10_000,
      endReason: "errored",
    }).state;

    const tick1 = reduceManager(s, { type: "tick", nowMs: afterBothSlots });
    expect(tick1.effects).toEqual([
      { type: "maintain_idle_memory", agentId: "bot-healthy", sessionId: "sess-healthy", reason: "daily" },
    ]);

    // After bot-healthy finishes daily reset, bot-broken is still skipped.
    const doneHealthy = reduceManager(tick1.state, { type: "reset_session", agentId: "bot-healthy" }).state;
    expect(reduceManager(doneHealthy, { type: "tick", nowMs: afterBothSlots + 10_000 }).effects).toEqual([]);
  });
});
