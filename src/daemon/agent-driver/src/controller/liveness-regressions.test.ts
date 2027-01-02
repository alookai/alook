import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  BackendCapabilities,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  CapabilitiesOf,
  ConfigOf,
} from "../contract.js";
import type {
  AdapterEvent,
  BackendAdapter,
  LaneAdmission,
  LaneSendInput,
  RuntimeLane,
  RuntimeLaneEventMap,
} from "../internal/adapter.js";
import { LogicalAgentSession } from "./logical-session.js";
import { capabilitiesFor } from "../registry.js";
import { createFakeAgentDriverHost } from "../testing/fake-host.js";
import {
  assistantTexts,
  completedTurns,
  createTempDirTracker,
  deferred,
} from "../testing/liveness-child-fixtures.spec.js";

const EMPTY_PREPARED = {
  environmentLayers: {
    base: {},
    hostStatic: {},
    identityProtected: {},
    platformProtected: {},
    runtimeProtected: {},
    networkProtected: {},
    credentialSensitive: {},
  },
  release: async () => {},
};

const tempDirs = createTempDirTracker();

class MockLane implements RuntimeLane {
  readonly events = new EventEmitter();
  currentSessionId: string | null = "sess-1";
  startImpl?: (input: { text: string; terminalOwner?: string }) => Promise<LaneAdmission>;
  sendImpl?: (input: LaneSendInput) => Promise<LaneAdmission>;
  readonly sends: LaneSendInput[] = [];
  readonly stops: string[] = [];

  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void {
    this.events.on(event, listener);
  }

  start(input: { text: string; terminalOwner?: string }): Promise<LaneAdmission> {
    if (this.startImpl) return this.startImpl(input);
    return Promise.resolve({
      ok: true,
      acceptedAs: "prompt",
      receipt: input.terminalOwner ?? "mock:turn:1",
    });
  }

  send(input: LaneSendInput): Promise<LaneAdmission> {
    this.sends.push(input);
    if (this.sendImpl) return this.sendImpl(input);
    return Promise.resolve({
      ok: true,
      acceptedAs: input.mode === "busy" ? "steer" : "prompt",
      receipt: input.terminalOwner ?? `mock:turn:${this.sends.length + 1}`,
    });
  }

  interrupt(): Promise<boolean> {
    return Promise.resolve(true);
  }

  stop(input?: { reason?: string }): Promise<void> {
    this.stops.push(input?.reason ?? "stop");
    return Promise.resolve();
  }

  emitEvent(event: AdapterEvent): void {
    this.events.emit("runtime_event", event);
  }

  emitExit(code = 0): void {
    this.events.emit("exit", { code, signal: null, reason: "runtime_exit" });
  }
}

function makeControlledSession<Id extends BuiltinBackendId>(
  backend: Id,
  opts: {
    lifetime?: "session" | "turn";
    wakeStart?: "immediate" | "deferred";
    midTurnDelivery?: BackendCapabilities["midTurnDelivery"];
    prepareDeliveryBatch?: NonNullable<ReturnType<typeof createFakeAgentDriverHost>["prepareDeliveryBatch"]>;
    createLane?: () => MockLane;
  } = {},
) {
  const lanes: MockLane[] = [];
  const baseCaps = capabilitiesFor(backend) as BackendCapabilities;
  const caps = {
    ...baseCaps,
    ...(opts.lifetime ? { sessionLifetime: opts.lifetime === "session" ? "persistent" : "per_turn" } : {}),
    ...(opts.midTurnDelivery ? { midTurnDelivery: opts.midTurnDelivery } : {}),
  } as CapabilitiesOf<BuiltinBackendSpecs, Id>;
  const adapter: BackendAdapter<Id, ConfigOf<BuiltinBackendSpecs, Id>> = {
    id: backend,
    instructionDelivery: { kind: "native" },
    execution: {
      lifetime: opts.lifetime ?? "session",
      transport: { kind: "stdio_rpc", protocol: `${backend}.test` },
      wakeStart: opts.wakeStart ?? "immediate",
      terminalOwnership: "transport_request",
    },
    probe: async () => ({ status: "healthy" }),
    openLane: async () => {
      const lane = opts.createLane ? opts.createLane() : new MockLane();
      lanes.push(lane);
      return lane;
    },
  };
  const baseHost = createFakeAgentDriverHost();
  const host = opts.prepareDeliveryBatch
    ? { ...baseHost, prepareDeliveryBatch: opts.prepareDeliveryBatch }
    : baseHost;
  const session = new LogicalAgentSession<BuiltinBackendSpecs, Id>(
    backend,
    { model: { kind: "default" } } as ConfigOf<BuiltinBackendSpecs, Id>,
    { workingDirectory: tempDirs.make(`alook-reg-${backend}-`), instructions: "", launchId: `reg-${backend}` },
    adapter,
    caps,
    host,
    EMPTY_PREPARED,
    500,
    [0],
  );
  const events: AgentEvent<BuiltinBackendSpecs, Id>[] = [];
  const collecting = (async () => {
    for await (const event of session.events) events.push(event);
  })();
  return { session, lanes, events, collecting };
}

afterEach(() => {
  vi.restoreAllMocks();
  tempDirs.cleanup();
});

describe("Layer 3 liveness regressions (P0-4, P0-5, P0-6, P1-5, P1-6, P1-7)", () => {
  it("P0-4: idle root work events never resurrect activeTurn or trigger terminal_owner_mismatch", async () => {
    const { session, lanes, events, collecting } = makeControlledSession("claude");
    try {
      await session.start({ id: "t1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");

      for (const idleEvent of [
        { kind: "internal_progress", source: "bg", itemType: "post_idle" },
        { kind: "compaction_started" },
        { kind: "review_started" },
        { kind: "tool_call", callId: "bg-1", name: "Bash", input: {} },
      ] satisfies AdapterEvent[]) {
        lanes[0]!.emitEvent(idleEvent);
      }

      expect(session.snapshot().state).toBe("idle");
      expect(session.snapshot().activeTurn).toBeUndefined();
      expect(session.snapshot().diagnostics.deliveryPhase).toBe("idle");

      const next = await session.send({ id: "t2", kind: "user", text: "second" });
      expect(next).toMatchObject({ status: "accepted", delivery: "prompt" });
      lanes[0]!.emitEvent({ kind: "turn_owner", receipt: "mock:turn:2" });
      lanes[0]!.emitEvent({ kind: "assistant_message_completed", text: "reply:second" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:2", outcome: "success" });

      expect(session.snapshot().state).toBe("idle");
      await vi.waitFor(() => expect(completedTurns(events)).toHaveLength(2));
      expect(assistantTexts(events)).toContain("reply:second");
      expect(events.filter((e) => e.type === "diagnostic" && e.severity === "error")).toEqual([]);
      expect(events.filter((e) => e.type === "activity" && e.attribution.scope === "session")).toHaveLength(4);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-5: idle runtime_busy preserves live lane, queues while running, and allows retry when idle", async () => {
    let busyOnce = true;
    const { session, lanes, events, collecting } = makeControlledSession("agy", {
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.mode === "idle" && busyOnce) {
            busyOnce = false;
            lane.emitEvent({
              kind: "runtime_diagnostic",
              severity: "info",
              source: "agy.native",
              message: "settling",
            });
            return { ok: false, reason: "runtime_busy", error: "still settling" };
          }
          return { ok: true, acceptedAs: "prompt", receipt: `agy:turn:${lane.sends.length + 1}` };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "t1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "running", source: "agy.native" } });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      expect(session.snapshot().state).toBe("working");

      const queued = await session.send({ id: "t2", kind: "user", text: "second" });
      expect(queued).toEqual({ status: "queued", reason: "runtime_busy", commandId: "t2" });
      expect(events.some((e) => e.type === "session_failed")).toBe(false);
      expect(lanes[0]!.stops).toEqual([]);

      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "idle", source: "agy.native" } });
      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["t2"]));
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:turn:3", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");

      busyOnce = true;
      const rejected = await session.send({ id: "t3", attemptId: "t3-1", kind: "user", text: "third" });
      expect(rejected).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "runtime_busy", retryable: true },
      });
      expect(session.snapshot().state).toBe("idle");
      expect(events.some((e) => e.type === "session_failed")).toBe(false);

      const retried = await session.send({ id: "t3", attemptId: "t3-2", kind: "user", text: "third" });
      expect(retried).toMatchObject({ status: "accepted", delivery: "prompt" });
      lanes[0]!.emitEvent({ kind: "assistant_message_completed", text: "reply:third" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:turn:5", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");
      await vi.waitFor(() => expect(assistantTexts(events)).toContain("reply:third"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-5b: startNextQueuedTurn hitting runtime_busy while running requeues without duplicate events", async () => {
    let failQueuedOnce = true;
    const { session, lanes, events, collecting } = makeControlledSession("agy", {
      midTurnDelivery: "next_turn_queue",
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.mode === "idle" && failQueuedOnce) {
            failQueuedOnce = false;
            return { ok: false, reason: "runtime_busy", error: "still running" };
          }
          return { ok: true, acceptedAs: "prompt", receipt: `agy:q:${lane.sends.length + 1}` };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "r1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "running", source: "agy.native" } });
      expect(await session.send({ id: "q1", kind: "user", text: "queued" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "q1",
      });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      await vi.waitFor(() => expect(lanes[0]!.sends).toHaveLength(1));
      expect(session.snapshot().queuedCommands).toEqual([{ commandId: "q1", kind: "user" }]);
      expect(events.filter((e) => e.type === "command_queued" && e.commandId === "q1")).toHaveLength(1);

      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "idle", source: "agy.native" } });
      await vi.waitFor(() => expect(session.snapshot()).toMatchObject({
        state: "working",
        activeTurn: { commandIds: ["q1"] },
      }));
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:q:3", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-5c (sub-race a): !wasRunning runtime_busy drains concurrent M2 queued during sendLane(M1)", async () => {
    const m1Gate = deferred<LaneAdmission>();
    const { session, lanes, events, collecting } = makeControlledSession("agy", {
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.text === "m1") return m1Gate.promise;
          return { ok: true, acceptedAs: "prompt", receipt: `agy:sub-a:${lane.sends.length}` };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "r1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");

      const m1Pending = session.send({ id: "m1", kind: "user", text: "m1" });
      await vi.waitFor(() => expect(lanes[0]!.sends).toHaveLength(1));
      const m2Receipt = await session.send({ id: "m2", kind: "user", text: "m2", delivery: "next_turn" });
      expect(m2Receipt).toEqual({ status: "queued", reason: "runtime_busy", commandId: "m2" });

      m1Gate.resolve({ ok: false, reason: "runtime_busy", error: "transient busy" });
      expect(await m1Pending).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "runtime_busy", retryable: true },
      });
      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["m2"]));
      lanes[0]!.emitEvent({ kind: "assistant_message_completed", text: "reply:m2" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:sub-a:2", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));
      await vi.waitFor(() => expect(assistantTexts(events)).toContain("reply:m2"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-5d (sub-race b): wasRunning runtime_busy unshifts M1 ahead of concurrent M2 in strict FIFO", async () => {
    const m1Gate = deferred<LaneAdmission>();
    const { session, lanes, events, collecting } = makeControlledSession("agy", {
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.text === "m1" && lane.sends.length === 1) return m1Gate.promise;
          return { ok: true, acceptedAs: "prompt", receipt: `agy:sub-b:${lane.sends.length}` };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "r1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "running", source: "agy.native" } });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });

      const m1Pending = session.send({ id: "m1", kind: "user", text: "m1" });
      await vi.waitFor(() => expect(lanes[0]!.sends).toHaveLength(1));
      const m2Receipt = await session.send({ id: "m2", kind: "user", text: "m2", delivery: "next_turn" });
      expect(m2Receipt).toEqual({ status: "queued", reason: "runtime_busy", commandId: "m2" });

      m1Gate.resolve({ ok: false, reason: "runtime_busy", error: "still running" });
      expect(await m1Pending).toEqual({ status: "queued", reason: "runtime_busy", commandId: "m1" });
      expect(session.snapshot().queuedCommands.map((c) => c.commandId)).toEqual(["m1", "m2"]);

      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "idle", source: "agy.native" } });
      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["m1", "m2"]));
      const deliveredText = lanes[0]!.sends.at(-1)!.text;
      expect(deliveredText.indexOf("m1")).toBeLessThan(deliveredText.indexOf("m2"));
      lanes[0]!.emitEvent({ kind: "assistant_message_completed", text: "reply:m1+m2" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:sub-b:2", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));
      await vi.waitFor(() => expect(assistantTexts(events)).toContain("reply:m1+m2"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-5e (sub-race c): buffered session_activity:idle during sendLane(M1) drains M1 before M2", async () => {
    const m1Gate = deferred<LaneAdmission>();
    const { session, lanes, events, collecting } = makeControlledSession("agy", {
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.text === "m1" && lane.sends.length === 1) return m1Gate.promise;
          return { ok: true, acceptedAs: "prompt", receipt: `agy:sub-c:${lane.sends.length}` };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "r1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "running", source: "agy.native" } });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });

      const m1Pending = session.send({ id: "m1", kind: "user", text: "m1" });
      await vi.waitFor(() => expect(lanes[0]!.sends).toHaveLength(1));
      expect(await session.send({ id: "m2", kind: "user", text: "m2", delivery: "next_turn" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "m2",
      });

      lanes[0]!.emitEvent({ kind: "session_activity", observation: { status: "idle", source: "agy.native" } });
      m1Gate.resolve({ ok: false, reason: "runtime_busy", error: "just finished" });
      expect(await m1Pending).toEqual({ status: "queued", reason: "runtime_busy", commandId: "m1" });

      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["m1", "m2"]));
      const deliveredText = lanes[0]!.sends.at(-1)!.text;
      expect(deliveredText.indexOf("m1")).toBeLessThan(deliveredText.indexOf("m2"));
      lanes[0]!.emitEvent({ kind: "assistant_message_completed", text: "reply:buffered-idle" });
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "agy:sub-c:2", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));
      await vi.waitFor(() => expect(assistantTexts(events)).toContain("reply:buffered-idle"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P0-6: lifetime:turn + safe_boundary_queue drains ctx.queued after lane exit race", async () => {
    const prepareGate = deferred<void>();
    let prepareCalls = 0;
    const { session, lanes, collecting } = makeControlledSession("claude", {
      lifetime: "turn",
      midTurnDelivery: "safe_boundary_queue",
      prepareDeliveryBatch: async (messages, context) => {
        prepareCalls += 1;
        if (context?.delivery === "steer") await prepareGate.promise;
        return [...messages];
      },
    });
    try {
      await session.start({ id: "t1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "tool_call", callId: "c1", name: "Bash", input: {} });
      expect(await session.send({ id: "t2", kind: "user", text: "follow" })).toEqual({
        status: "queued",
        reason: "unsafe_boundary",
        commandId: "t2",
      });
      lanes[0]!.emitEvent({ kind: "tool_output", callId: "c1", name: "Bash", outcome: "success" });
      await vi.waitFor(() => expect(prepareCalls).toBe(2));

      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      lanes[0]!.emitExit(0);
      await Promise.resolve();

      prepareGate.resolve();
      await vi.waitFor(() => expect(lanes).toHaveLength(2));
      expect(session.snapshot().activeTurn?.commandIds).toEqual(["t2"]);
      lanes[1]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      lanes[1]!.emitExit(0);
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P1-5: safe_boundary_queue handles turn_end requeue, finalized runtime_busy, and steer_only failure", async () => {
    const prepareGate = deferred<void>();
    const sendGate = deferred<LaneAdmission>();
    let steerPrepCount = 0;
    const { session, lanes, events, collecting } = makeControlledSession("claude", {
      midTurnDelivery: "safe_boundary_queue",
      prepareDeliveryBatch: async (messages, context) => {
        if (context?.delivery === "steer") {
          steerPrepCount += 1;
          if (steerPrepCount === 1) await prepareGate.promise;
        }
        return [...messages];
      },
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.mode === "busy" && input.text === "steer-only-busy") {
            return { ok: false, reason: "runtime_busy", error: "busy boundary" };
          }
          if (input.mode === "busy" && input.text === "race-finalized") return sendGate.promise;
          return {
            ok: true,
            acceptedAs: input.mode === "busy" ? "steer" : "prompt",
            receipt: `mock:t:${lane.sends.length + 1}`,
          };
        };
        return lane;
      },
    });
    try {
      await session.start({ id: "t1", kind: "user", text: "first" });
      lanes[0]!.emitEvent({ kind: "tool_call", callId: "c1", name: "Bash", input: {} });
      await session.send({ id: "auto-1", kind: "user", text: "auto follow" });
      await session.send({ id: "so-1", kind: "user", text: "steer only", delivery: "steer_only" });
      lanes[0]!.emitEvent({ kind: "tool_output", callId: "c1", name: "Bash", outcome: "success" });
      await vi.waitFor(() => expect(steerPrepCount).toBe(1));

      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      prepareGate.resolve();
      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["auto-1"]));
      expect(events).toContainEqual(expect.objectContaining({
        type: "command_failed",
        commandId: "so-1",
        error: expect.objectContaining({ code: "turn_completed_before_command_acceptance", retryable: true }),
      }));
      expect(events.some((e) => e.type === "command_failed" && e.commandId === "auto-1")).toBe(false);

      lanes[0]!.emitEvent({ kind: "tool_call", callId: "c2", name: "Bash", input: {} });
      await session.send({ id: "so-2", kind: "user", text: "steer-only-busy", delivery: "steer_only" });
      lanes[0]!.emitEvent({ kind: "tool_output", callId: "c2", name: "Bash", outcome: "success" });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
        type: "command_failed",
        commandId: "so-2",
        error: expect.objectContaining({ code: "runtime_busy", retryable: true }),
      })));

      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:t:2", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().state).toBe("idle"));

      await session.send({ id: "t3", kind: "user", text: "third" });
      lanes[0]!.emitEvent({ kind: "tool_call", callId: "c3", name: "Bash", input: {} });
      await session.send({ id: "r2", kind: "user", text: "race-finalized" });
      lanes[0]!.emitEvent({ kind: "tool_output", callId: "c3", name: "Bash", outcome: "success" });
      await vi.waitFor(() => expect(lanes[0]!.sends.some((s) => s.text === "race-finalized")).toBe(true));

      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:t:4", outcome: "success" });
      sendGate.resolve({ ok: false, reason: "runtime_busy", error: "late busy" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(session.snapshot().state).toBe("idle");
      expect(session.snapshot().queuedCommands).toEqual([]);
      expect(events.filter((e) => e.type === "command_failed" && e.commandId === "r2")).toHaveLength(1);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P1-6: concurrent send during preparingTurn queues cleanly instead of double-starting", async () => {
    const startGate = deferred<void>();
    let calls = 0;
    const { session, lanes, collecting } = makeControlledSession("claude", {
      prepareDeliveryBatch: async (messages) => {
        calls += 1;
        if (calls === 1) {
          await startGate.promise;
          return [];
        }
        return [...messages];
      },
    });
    try {
      const first = session.start({ id: "first", kind: "user", text: "first" });
      await vi.waitFor(() => expect(calls).toBe(1));

      const second = await session.send({ id: "second", kind: "user", text: "second" });
      expect(second).toEqual({ status: "queued", reason: "runtime_busy", commandId: "second" });
      expect(lanes).toHaveLength(0);

      startGate.resolve();
      expect(await first).toEqual({ status: "skipped", commandId: "first" });
      await vi.waitFor(() => expect(session.snapshot()).toMatchObject({
        state: "working",
        activeTurn: { commandIds: ["second"] },
      }));
      expect(lanes).toHaveLength(1);
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });

  it("P1-7: preserves FIFO behind ctx.queued, allows retryable retries, and fails closed on duplicates", async () => {
    let failSteerOnce = true;
    const { session, lanes, collecting } = makeControlledSession("claude", {
      midTurnDelivery: "steer",
      createLane: () => {
        const lane = new MockLane();
        lane.sendImpl = async (input) => {
          if (input.mode === "busy" && input.text === "non-retryable-fail") {
            throw {
              category: "protocol",
              code: "fatal_input",
              message: "non-retryable failure",
              retryable: false,
            };
          }
          if (input.mode === "busy" && failSteerOnce) {
            failSteerOnce = false;
            return { ok: false, reason: "input_rejected", error: "transient steer failure" };
          }
          return {
            ok: true,
            acceptedAs: input.mode === "busy" ? "steer" : "prompt",
            receipt: `mock:t:${lane.sends.length + 1}`,
          };
        };
        return lane;
      },
    });
    try {
      expect(await session.send({ id: "retry-1", attemptId: "a1", kind: "user", text: "hello" }))
        .toEqual({ status: "rejected", reason: "not_started" });
      await session.start({ id: "root", kind: "user", text: "root" });

      const failedSteer = await session.send({ id: "retry-1", attemptId: "a2", kind: "user", text: "hello" });
      expect(failedSteer).toMatchObject({ status: "rejected", reason: "runtime_unavailable" });
      const retryOk = await session.send({ id: "retry-1", attemptId: "a3", kind: "user", text: "hello" });
      expect(retryOk).toMatchObject({ status: "accepted", delivery: "steer" });

      expect(await session.send({ id: "retry-1", attemptId: "a4", kind: "user", text: "mutated" }))
        .toEqual({ status: "rejected", reason: "duplicate_conflict" });

      const nonRetryable = await session.send({
        id: "nr-1",
        attemptId: "nr-a1",
        kind: "user",
        text: "non-retryable-fail",
      });
      expect(nonRetryable).toMatchObject({
        status: "rejected",
        reason: "runtime_unavailable",
        error: { code: "fatal_input", retryable: false },
      });
      expect(await session.send({
        id: "nr-1",
        attemptId: "nr-a2",
        kind: "user",
        text: "non-retryable-fail",
      })).toEqual({ status: "rejected", reason: "duplicate_conflict" });

      expect(await session.send({ id: "nt-1", kind: "user", text: "next turn", delivery: "next_turn" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "nt-1",
      });
      expect(await session.send({ id: "auto-2", kind: "user", text: "must stay FIFO" })).toEqual({
        status: "queued",
        reason: "runtime_busy",
        commandId: "auto-2",
      });
      expect(session.snapshot().queuedCommands.map((c) => c.commandId)).toEqual(["nt-1", "auto-2"]);

      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:turn:1", outcome: "success" });
      await vi.waitFor(() => expect(session.snapshot().activeTurn?.commandIds).toEqual(["nt-1", "auto-2"]));
      lanes[0]!.emitEvent({ kind: "turn_end", sessionId: "sess-1", turnOwner: "mock:t:5", outcome: "success" });
      expect(session.snapshot().state).toBe("idle");
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 50 });
      await collecting;
    }
  });
});
