import { describe, it, expect, vi } from "vitest";
import { WS_CONTROL_COMMAND_CONSUMED, WsControlChannel } from "./ws-control-channel";
import type { HostReady, AgentSessionReport, HostCommand } from "./contract";
import { HostRuntimeModelsFrameSchema } from "@alook/shared";
import { FakeSocket, stubLogger } from "../test-utils/daemon-test-harness.js";

function makeChannel(overrides: Partial<ConstructorParameters<typeof WsControlChannel>[0]> = {}) {
  const sockets: FakeSocket[] = [];
  const ch = new WsControlChannel({
    url: "ws://test",
    webSocketFactory: () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    reconnect: { baseMs: 1, maxMs: 1 },
    ...overrides,
  });
  return { ch, sockets };
}

describe("WsControlChannel — resync on (re)connect", () => {
  it("re-announces ready + live sessions on the new socket after a reconnect", async () => {
    const { ch, sockets } = makeChannel();
    const reasoning = {
      updateMode: "unsupported" as const,
      models: [{ id: "startup-model", supportedReasoningEfforts: [] }],
    };
    const ready: HostReady = {
      runtimeReport: [{ id: "mock", reasoning }],
      runningAgents: ["a1"],
    };
    const sessions: AgentSessionReport[] = [{ agentId: "a1", sessionId: "s1", launchId: "l1" }];
    const resync = vi.fn(() => ({ ready, sessions, activities: [] }));
    ch.onResync(resync);

    ch.connect();
    sockets[0].emit("open");
    // First connect: ready + agent_session sent. `ready` fields are spread flat
    // so the shape matches HostReadyMessageSchema in @alook/shared.
    let f = sockets[0].frames();
    expect(f[0]).toMatchObject({ type: "ready", runningAgents: ["a1"] });
    expect(f[0].runtimeReport[0].reasoning).toEqual(reasoning);
    expect(f[1]).toMatchObject({ type: "agent_session", agentId: "a1", sessionId: "s1" });

    // Drop the socket → channel schedules a reconnect → new socket created.
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 10)); // let the 1ms backoff fire
    expect(sockets.length).toBe(2);
    sockets[1].emit("open");

    // The NEW socket must carry a fresh ready + session (state recovered).
    f = sockets[1].frames();
    expect(f.find((x) => x.type === "ready")?.runtimeReport[0].reasoning).toEqual(reasoning);
    expect(f.some((x) => x.type === "agent_session" && x.agentId === "a1")).toBe(true);
    expect(resync).toHaveBeenCalledTimes(2);
  });

  it("2a — replays each live agent's current activity on (re)connect, recovering a frame dropped mid-disconnect", async () => {
    const { ch, sockets } = makeChannel();
    const ready: HostReady = { runtimeReport: [{ id: "mock" }], runningAgents: ["a1", "a2"] };
    ch.onResync(() => ({
      ready,
      sessions: [{ agentId: "a1", sessionId: "s1", launchId: "l1" }],
      activities: [
        { agentId: "a1", state: "running" },
        { agentId: "a2", state: "idle" },
      ],
    }));

    ch.connect();
    sockets[0].emit("open");

    // Simulate the reported failure: while the socket was down, a1's `running`
    // activity frame was dropped and never reached the server. On reconnect the
    // daemon re-asserts its OWN current truth, so the pill self-heals.
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 10));
    expect(sockets.length).toBe(2);
    sockets[1].emit("open");

    const f = sockets[1].frames();
    expect(f.some((x) => x.type === "agent_activity" && x.agentId === "a1" && x.state === "running")).toBe(true);
    expect(f.some((x) => x.type === "agent_activity" && x.agentId === "a2" && x.state === "idle")).toBe(true);
    // Activity replay comes after ready + sessions.
    const readyIdx = f.findIndex((x) => x.type === "ready");
    const activityIdx = f.findIndex((x) => x.type === "agent_activity");
    expect(readyIdx).toBeLessThan(activityIdx);
  });

  it("replays asynchronously enriched usage and quota after sending ready immediately", async () => {
    const { ch, sockets } = makeChannel();
    let resolveActivities!: (activities: Array<{
      agentId: string;
      state: "idle";
      dailyUsage: Array<{
        botId: string;
        day: string;
        metrics: {
          input: number;
          output: number;
          cache: null;
        };
      }>;
      quota: {
        agentBackendId: "codex";
        observation: {
          status: "error";
          sourceEpoch: string;
          code: "network";
          retryable: true;
        };
      };
    }>) => void;
    const activities = new Promise<Parameters<typeof resolveActivities>[0]>((resolve) => {
      resolveActivities = resolve;
    });
    ch.onResync(() => ({
      ready: { runtimeReport: [{ id: "codex" }], runningAgents: [] },
      sessions: [],
      activities,
    }));

    ch.connect();
    sockets[0].emit("open");
    expect(sockets[0].frames()).toEqual([
      expect.objectContaining({ type: "ready", runtimeReport: [{ id: "codex" }] }),
    ]);

    resolveActivities([{
      agentId: "bot_1",
      state: "idle",
      dailyUsage: [{
        botId: "bot_1",
        day: "2026-08-29",
        metrics: {
          input: 8,
          output: 3,
          cache: null,
        },
      }],
      quota: {
        agentBackendId: "codex",
        observation: {
          status: "error",
          sourceEpoch: "Q".repeat(22),
          code: "network",
          retryable: true,
        },
      },
    }]);
    await Promise.resolve();
    await Promise.resolve();

    expect(sockets[0].frames().at(-1)).toMatchObject({
      type: "agent_activity",
      agentId: "bot_1",
      state: "idle",
      dailyUsage: [{ botId: "bot_1", metrics: { input: 8 } }],
      quota: { agentBackendId: "codex", observation: { code: "network" } },
    });
  });

  it("2b — tolerates a resync provider that omits `activities` (no crash, still sends ready + sessions)", async () => {
    // Regression: `activities` is optional on ResyncProvider. A provider that
    // returns only { ready, sessions } must not throw "activities is not
    // iterable" — the resync loop treats a missing set as empty.
    const { ch, sockets } = makeChannel();
    const ready: HostReady = { runtimeReport: [{ id: "mock" }], runningAgents: ["a1"] };
    ch.onResync(() => ({ ready, sessions: [{ agentId: "a1", sessionId: "s1", launchId: "l1" }] }));

    ch.connect();
    expect(() => sockets[0].emit("open")).not.toThrow();

    const f = sockets[0].frames();
    expect(f.some((x) => x.type === "ready")).toBe(true);
    expect(f.some((x) => x.type === "agent_session" && x.agentId === "a1")).toBe(true);
    expect(f.some((x) => x.type === "agent_activity")).toBe(false);
  });

  it("does NOT replay a stale ready/session if the resync provider's state changed", async () => {
    const { ch, sockets } = makeChannel();
    let running = ["a1"];
    ch.onResync(() => ({ ready: { runtimeReport: [{ id: "mock" }], runningAgents: running }, sessions: [], activities: [] }));

    ch.connect();
    sockets[0].emit("open");
    expect(sockets[0].frames()[0]).toMatchObject({ type: "ready", runningAgents: ["a1"] });

    // Agent a1 went away before reconnect.
    running = [];
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 10));
    sockets[1].emit("open");
    // Fresh snapshot (empty), not the stale ["a1"].
    expect(sockets[1].frames()[0]).toMatchObject({ type: "ready", runningAgents: [] });
  });
});

describe("WsControlChannel — reconnect ownership", () => {
  it.each([false, true])("keeps the replacement when an old socket closes late (opened=%s)", async (opened) => {
    vi.useFakeTimers();
    const onAuthRejected = vi.fn();
    const { ch, sockets } = makeChannel({ onAuthRejected, reconnect: { baseMs: 50, maxMs: 50 } });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    try {
      ch.connect();
      const old = sockets[0];
      old.emit("open");
      old.close = () => {};
      ch.close();
      ch.connect();
      const current = sockets[1];
      if (opened) current.emit("open");
      old.emit("close", 1006);
      old.emit("open");
      old.emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED" }));
      old.emit("message", JSON.stringify({ type: "machine:heartbeat", nonce: "old-heartbeat" }));
      expect(ch.status).toBe(opened ? "open" : "connecting");
      if (!opened) current.emit("open");
      await ch.reportReady({ runtimeReport: [], runningAgents: [] });
      expect(current.frames().map(frame => frame.type)).toEqual(["ready", "ready"]);
      expect(onAuthRejected).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(sockets).toHaveLength(2);
    } finally { ch.close(); vi.useRealTimers(); }
  });

  it("does not let an old pong extend the current heartbeat deadline", async () => {
    vi.useFakeTimers();
    const { ch, sockets } = makeChannel({ heartbeat: { pingIntervalMs: 10, pongTimeoutMs: 15 }, reconnect: { baseMs: 50, maxMs: 50 } });
    try {
      ch.connect();
      const old = sockets[0];
      old.emit("open");
      old.close = () => {};
      ch.close();
      ch.connect();
      const current = sockets[1];
      current.emit("open");
      await vi.advanceTimersByTimeAsync(10);
      old.emit("pong");
      await vi.advanceTimersByTimeAsync(10);
      expect(current.terminated).toBe(true);
    } finally { ch.close(); vi.useRealTimers(); }
  });

  it("finishes an accepted wake after reconnect while rejecting new frames from its old socket", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started: number[] = [], finished: number[] = [];
    const { ch, sockets } = makeChannel();
    const command = (seq: number) => ({ type: "agent:wake", agentId: "bot_1", config: { runtime: "codex" }, launchId: `launch_${seq}`, unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: seq } });
    ch.onCommand(async command => {
      if (command.type !== "agent:wake") return;
      started.push(command.unreadNotice.latestSeq);
      await held;
      finished.push(command.unreadNotice.latestSeq);
    });
    try {
      ch.connect();
      const old = sockets[0];
      old.emit("open");
      old.emit("message", JSON.stringify(command(1)));
      expect(started).toEqual([1]);
      old.close = () => {};
      ch.close();
      ch.connect();
      sockets[1].emit("open");
      old.emit("message", JSON.stringify(command(2)));
      release();
      await held;
      expect(started).toEqual([1]);
      expect(finished).toEqual([1]);
    } finally { release(); ch.close(); }
  });

  it.each([false, true])("retires a queued retry when explicitly closing or reconnecting (%s)", async (reconnect) => {
    vi.useFakeTimers();
    const { ch, sockets } = makeChannel({ reconnect: { baseMs: 50, maxMs: 50 } });
    try {
      ch.connect();
      sockets[0].emit("close");
      expect(ch.status).toBe("reconnecting");
      if (reconnect) ch.connect();
      else ch.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(sockets).toHaveLength(reconnect ? 2 : 1);
      if (!reconnect) expect(ch.status).toBe("closed");
    } finally { ch.close(); vi.useRealTimers(); }
  });
});

describe("WsControlChannel — auth rejection", () => {
  it("stops reconnecting when server sends AUTH_REJECTED", async () => {
    const sockets: FakeSocket[] = [];
    let authRejectedCalled = false;
    const ch = new WsControlChannel({
      url: "ws://test",
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 1, maxMs: 1 },
      onAuthRejected: () => { authRejectedCalled = true; },
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));

    ch.connect();
    sockets[0].emit("open");
    // Server sends auth rejection frame then closes
    sockets[0].emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED" }));
    sockets[0].emit("close");

    await new Promise((r) => setTimeout(r, 20));
    // Should NOT have reconnected — only 1 socket total
    expect(sockets.length).toBe(1);
    expect(ch.status).toBe("closed");
    expect(authRejectedCalled).toBe(true);
  });

  it("does reconnect on normal close (no auth rejection)", async () => {
    const sockets: FakeSocket[] = [];
    const ch = new WsControlChannel({
      url: "ws://test",
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 1, maxMs: 1 },
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));

    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("close");

    await new Promise((r) => setTimeout(r, 20));
    // Should have reconnected — 2 sockets
    expect(sockets.length).toBe(2);
    expect(ch.status).toBe("reconnecting");
  });
});

describe("WsControlChannel — ready frame", () => {
  it("round-trips correlated native catalog and error replies over the machine socket", () => {
    const { ch, sockets } = makeChannel();
    ch.connect();
    sockets[0].emit("open");
    const frames = [
      { type: "runtime_models" as const, requestId: "catalog", runtimeId: "agy", result: { status: "complete" as const, runtimeReport: [{ id: "agy", status: "healthy" as const, reasoning: { updateMode: "unsupported" as const, models: [{ id: "native", supportedReasoningEfforts: [] }] } }] } },
      { type: "runtime_models" as const, requestId: "error", runtimeId: "agy", result: { status: "error" as const, code: "agy_model_probe_failed", message: "Could not load models" } },
    ];
    for (const frame of frames) ch.reportRuntimeModels(frame);
    expect(sockets[0].frames().filter((frame) => frame.type === "runtime_models").map((frame) => HostRuntimeModelsFrameSchema.parse(frame))).toEqual(frames);
    ch.close();
  });
  it("round-trips runtimeReport on the ready frame", async () => {
    const { ch, sockets } = makeChannel();
    const ready: HostReady = {
      runtimeReport: [{
        id: "claude",
        version: "1.0.0",
        reasoning: {
          updateMode: "unsupported",
          models: [{ id: "opus", supportedReasoningEfforts: [] }],
        },
      }],
      runningAgents: [],
    };
    ch.onResync(() => ({ ready, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    const frames = sockets[0].frames();
    expect(frames[0]).toMatchObject({
      type: "ready",
      runtimeReport: [{
        id: "claude",
        version: "1.0.0",
        reasoning: {
          updateMode: "unsupported",
          models: [{ id: "opus", supportedReasoningEfforts: [] }],
        },
      }],
    });
  });
});

describe("WsControlChannel — wake/stop acks", () => {
  it("sends agent_wake_ack when open", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    await ch.reportWakeAck({ agentId: "a1", launchId: "l1", status: "ok" });
    expect(sockets[0].frames().some((f) => f.type === "agent_wake_ack" && f.launchId === "l1")).toBe(true);
  });

  it("drops (does not throw, does not send) an ack issued before the socket is open", async () => {
    // Unlike the retired agent_deliver_ack, wake/stop acks are point-in-time —
    // there is no queue-side unacked-delivery store retiring them, so there
    // is nothing to buffer for. A dropped ack while offline is fine: the
    // server never addressed this wake attempt on this connection anyway.
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    await ch.reportWakeAck({ agentId: "a1", launchId: "l_early", status: "ok" });
    expect(sockets[0].frames().some((f) => f.type === "agent_wake_ack")).toBe(false);
    sockets[0].emit("open");
    expect(sockets[0].frames().some((f) => f.type === "agent_wake_ack" && f.launchId === "l_early")).toBe(false);
  });
});

describe("WsControlChannel — agent activity reports", () => {
  it("replays the latest native model on reconnect instead of buffering an old disconnected frame", async () => {
    const { ch, sockets } = makeChannel();
    let model = "latest";
    const report = () => ({ agentId: "a1", backendId: "codex", runtimeConfigRevision: 0, sessionInstanceId: "epoch", model, source: "response" as const, observedAt: "2026-11-17T02:00:00.000Z" });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [{ agentId: "a1", state: "idle", modelObservation: report() }] }));
    await ch.reportAgentActivity({ agentId: "a1", state: "idle", modelObservation: { ...report(), model: "disconnected-old" } });
    ch.connect();
    sockets[0].emit("open");
    expect(sockets[0].frames().filter((frame) => frame.type === "agent_activity")).toEqual([{ type: "agent_activity", agentId: "a1", state: "idle", modelObservation: report() }]);
    sockets[0].emit("close");
    model = "replacement";
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    sockets[1].emit("open");
    expect(sockets[1].frames().filter((frame) => frame.type === "agent_activity")).toEqual([{ type: "agent_activity", agentId: "a1", state: "idle", modelObservation: report() }]);
    ch.close();
  });
  it("sends agent_activity when open", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    await ch.reportAgentActivity({ agentId: "a1", state: "running" });
    expect(sockets[0].frames().some((f) => f.type === "agent_activity" && f.agentId === "a1" && f.state === "running")).toBe(true);
  });

  it("no-ops (does not throw) when the socket isn't open", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    await expect(ch.reportAgentActivity({ agentId: "a1", state: "idle" })).resolves.toBeUndefined();
    expect(sockets[0].frames().some((f) => f.type === "agent_activity")).toBe(false);
  });
});

describe("WsControlChannel — bot audit event reports", () => {
  it("sends a well-formed bot_audit_event frame when open", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    await ch.reportBotAuditEvent({
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "cli_invocation", payload: { subcommand: "send" } },
    });
    const frame = sockets[0].frames().find((f) => f.type === "bot_audit_event");
    expect(frame).toBeDefined();
    expect(frame.agentId).toBe("bot_1");
    expect(frame.event).toEqual({ kind: "cli_invocation", payload: { subcommand: "send" } });
  });

  it("no-ops when the socket isn't open", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    await expect(
      ch.reportBotAuditEvent({
        type: "bot_audit_event",
        agentId: "bot_1",
        event: { kind: "tool_call", payload: { name: "read", target: "AGENTS.md" } },
      })
    ).resolves.toBeUndefined();
    expect(sockets[0].frames().some((f) => f.type === "bot_audit_event")).toBe(false);
  });

  it("replays a disconnected idle reset and clears it only after the server ack", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
    ch.connect();

    await ch.reportBotAuditEvent({
      type: "bot_audit_event",
      eventId: "bae_disconnected",
      occurredAt: "2026-08-25T14:00:00.000Z",
      agentId: "bot_1",
      sessionId: null,
      launchId: null,
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    });
    expect(sockets[0].frames().some((f) => f.type === "bot_audit_event")).toBe(false);

    sockets[0].emit("open");
    const first = sockets[0].frames().find((f) => f.type === "bot_audit_event");
    expect(first).toMatchObject({
      agentId: "bot_1",
      sessionId: null,
      launchId: null,
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    });
    expect(first.eventId).toBe("bae_disconnected");

    sockets[0].emit("message", JSON.stringify({
      type: "bot_audit_event_ack",
      eventId: first.eventId,
    }));
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 10));
    sockets[1].emit("open");
    expect(sockets[1].frames().some((f) => f.type === "bot_audit_event")).toBe(false);
  });

  it("retries the same idle-reset event id when the socket drops before ack", async () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
    ch.connect();
    sockets[0].emit("open");

    await ch.reportBotAuditEvent({
      type: "bot_audit_event",
      eventId: "bae_before_ack",
      occurredAt: "2026-08-25T14:00:00.000Z",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    });
    const first = sockets[0].frames().find((f) => f.type === "bot_audit_event");

    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 10));
    sockets[1].emit("open");
    const replay = sockets[1].frames().find((f) => f.type === "bot_audit_event");
    expect(replay).toEqual(first);
  });

  it("retries on an open socket after the ack timeout and stops after ack", async () => {
    vi.useFakeTimers();
    try {
      const onBotAuditEventAck = vi.fn(() => true);
      const { ch, sockets } = makeChannel({ auditAckRetryMs: 100, onBotAuditEventAck });
      ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
      ch.connect();
      sockets[0].emit("open");
      await ch.reportBotAuditEvent({
        type: "bot_audit_event",
        eventId: "bae_no_ack",
        occurredAt: "2026-08-25T14:00:00.000Z",
        agentId: "bot_1",
        event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
      });

      expect(sockets[0].frames().filter((f) => f.eventId === "bae_no_ack")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(sockets[0].frames().filter((f) => f.eventId === "bae_no_ack")).toHaveLength(2);

      sockets[0].emit("message", JSON.stringify({
        type: "bot_audit_event_ack",
        eventId: "bae_no_ack",
      }));
      expect(onBotAuditEventAck).toHaveBeenCalledWith({ agentId: "bot_1", eventId: "bae_no_ack" });
      await vi.advanceTimersByTimeAsync(500);
      expect(sockets[0].frames().filter((f) => f.eventId === "bae_no_ack")).toHaveLength(2);
      ch.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains and replays unacked memory_updated events across reconnects without calling idle-reset onBotAuditEventAck", async () => {
    const onBotAuditEventAck = vi.fn(() => true);
    const { ch, sockets } = makeChannel({ auditAckRetryMs: 60_000, onBotAuditEventAck });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
    ch.connect();
    sockets[0].emit("open");

    await ch.reportBotAuditEvent({
      type: "bot_audit_event",
      eventId: "mem_replay_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      agentId: "bot_1",
      event: { kind: "memory_updated", payload: { memoryChanged: true, addedLines: 1, removedLines: 0 } },
    });
    expect(sockets[0].frames().filter((f) => f.eventId === "mem_replay_1")).toHaveLength(1);

    // Drop connection before ack, reconnect -> server receives replayed frame on resync.
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 15));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    sockets[1].emit("open");
    expect(sockets[1].frames().filter((f) => f.eventId === "mem_replay_1")).toHaveLength(1);

    // Server acks -> cleared cleanly without invoking idle-reset receipt callback.
    sockets[1].emit("message", JSON.stringify({ type: "bot_audit_event_ack", eventId: "mem_replay_1" }));
    expect(onBotAuditEventAck).not.toHaveBeenCalled();

    sockets[1].emit("close");
    await new Promise((r) => setTimeout(r, 15));
    sockets[2].emit("open");
    expect(sockets[2].frames().filter((f) => f.eventId === "mem_replay_1")).toHaveLength(0);
    ch.close();
  });
});

describe("WsControlChannel — HTTP 401s are non-terminal", () => {
  it("keeps reconnecting after 3+ consecutive 401 upgrade failures — no self-kill", async () => {
    const sockets: FakeSocket[] = [];
    let authRejectedCalls = 0;
    const ch = new WsControlChannel({
      url: "ws://test",
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 1, maxMs: 1 },
      onAuthRejected: () => { authRejectedCalls++; },
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));

    ch.connect();
    // Simulate 3 consecutive 401-then-close cycles. The channel MUST keep
    // reconnecting because AUTH_REJECTED is the only terminal signal now.
    for (let i = 0; i < 3; i++) {
      sockets[i].emit("close");
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(sockets.length).toBeGreaterThanOrEqual(4);
    expect(authRejectedCalls).toBe(0);
    expect(ch.status).not.toBe("closed");
  });

  it("does fire onAuthRejected when an AUTH_REJECTED FRAME arrives", async () => {
    // Duplicated from the "auth rejection" suite as the counter-invariant to
    // the test above: the frame remains the sole permanent-revoke authority.
    const sockets: FakeSocket[] = [];
    let authRejectedCalls = 0;
    const ch = new WsControlChannel({
      url: "ws://test",
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 1, maxMs: 1 },
      onAuthRejected: () => { authRejectedCalls++; },
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));

    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED" }));
    sockets[0].emit("close");
    await new Promise((r) => setTimeout(r, 20));

    expect(authRejectedCalls).toBe(1);
    expect(ch.status).toBe("closed");
    expect(sockets.length).toBe(1);
  });
});

describe("WsControlChannel — reconnect timer keeps the event loop alive", () => {
  it("schedules a real refed reconnect timer", () => {
    const originalSetTimeout = globalThis.setTimeout;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = originalSetTimeout(...args);
      if (args[1] === 50) timers.push(timer);
      return timer;
    }) as typeof setTimeout);
    const { ch, sockets } = makeChannel({ reconnect: { baseMs: 50, maxMs: 50 } });
    try {
      ch.connect();
      sockets[0].emit("open");
      sockets[0].emit("close");
      expect(timers).toHaveLength(1);
      expect(timers[0].hasRef()).toBe(true);
    } finally { ch.close(); spy.mockRestore(); }
  });
});

describe("WsControlChannel — downlink HostCommand validation (convergence #6)", () => {
  // A REAL `agent:wake` frame as `buildUnreadWakeCommand` (wake-dispatch.ts)
  // constructs it: type/agentId/config/launchId/unreadNotice, with the optional
  // load-bearing `sessionId` present. `config`/`unreadNotice` are opaque blobs
  // (validated as `z.unknown()`), so their interiors must survive untouched.
  const realWake: HostCommand = {
    type: "agent:wake",
    agentId: "bot_1",
    config: { runtime: "claude", model: { kind: "default" }, agentName: "Melisa" } as never,
    sessionId: "sess_abc",
    launchId: "launch_1",
    unreadNotice: {
      kind: "unread_notice",
      channel: "/demo#1234/general",
      latestSeq: 42,
      channelId: "chan_xyz",
    },
  };
  // Real reset/nap/model_switch frames as ws-do (`index.ts`) serializes them.
  const realReset: HostCommand = {
    type: "agent:reset",
    agentId: "bot_1",
    config: { runtime: "claude" } as never,
    launchId: "launch_r",
  };
  const realEvent: HostCommand = {
    type: "agent:event",
    agentId: "bot_1",
    config: { runtime: "claude" } as never,
    launchId: "launch_e",
    prompt: "Welcome the user.",
    includeRecentContext: true,
  };
  const realNap: HostCommand = {
    type: "agent:nap",
    agentId: "bot_1",
    config: { runtime: "claude" } as never,
    launchId: "launch_n",
    handoff: "note to my reborn self",
  };
  const realModelSwitch: HostCommand = {
    type: "agent:model_switch",
    agentId: "bot_1",
    config: { runtime: "claude", model: { kind: "named", id: "opus" } } as never,
    launchId: "launch_m",
  };
  const realStop: HostCommand = { type: "agent:stop", agentId: "bot_1" };

  function driven() {
    const { ch, sockets } = makeChannel();
    const received: HostCommand[] = [];
    ch.onCommand((c) => {
      received.push(c);
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    return { sockets, received };
  }

  it("fences an old inbox pull before awaiting lifecycle listeners", async () => {
    const { ch } = makeChannel();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    ch.onCommand((command) => command.type === "agent:stop" ? blocked : undefined);
    const stalePull = ch.beginInboxPull("bot_1");

    const stopping = ch.ingestCommand({ type: "agent:stop", agentId: "bot_1" });
    expect(ch.modelSeenGeneration("bot_1")).toBe(stalePull.epoch + 1);
    expect(ch.recordPullSettled("bot_1", stalePull, { hasMore: false, drained: true }))
      .toBe(false);
    release();
    await stopping;
  });

  it("routes one active-session delivery for a five-wake burst until pull settles", async () => {
    const { ch } = makeChannel();
    const received: Array<Extract<HostCommand, { type: "agent:wake" }>> = [];
    ch.onCommand(async (command) => {
      if (command.type !== "agent:wake") return;
      received.push(command);
      await ch.reportWakeAck({
        agentId: command.agentId,
        launchId: command.launchId,
        status: "ok",
      });
    });
    const command = (seq: number): Extract<HostCommand, { type: "agent:wake" }> => ({
      type: "agent:wake",
      agentId: "bot_1",
      config: { runtime: "codex" } as never,
      launchId: `launch_${seq}`,
      unreadNotice: {
        kind: "unread_notice",
        channel: "/demo#1234/general",
        latestSeq: seq,
      },
    });

    await ch.ingestCommand(command(1));
    await ch.reportAgentActivity({ agentId: "bot_1", state: "running" });
    ch.recordAccepted("bot_1", ch.modelSeenGeneration("bot_1"), { launchId: "launch_1" });

    for (let seq = 2; seq <= 6; seq++) await ch.ingestCommand(command(seq));
    expect(received.map((wake) => wake.unreadNotice.latestSeq)).toEqual([1, 2]);

    const pullToken = ch.beginInboxPull("bot_1");
    ch.recordAccepted("bot_1", pullToken.epoch, { launchId: "launch_2", dirtyVersion: pullToken.dirtyVersion });
    ch.recordPullSettled("bot_1", pullToken, { hasMore: false, drained: true });
    await Promise.resolve();
    expect(received.map((wake) => wake.unreadNotice.latestSeq)).toEqual([1, 2]);
  });

  it("preserves coalesced doorbell state and epoch when rejecting old nap", async () => {
    const { ch } = makeChannel();
    const received: number[] = [];
    ch.onCommand(async (command) => {
      if (command.type === "agent:wake") {
        received.push(command.unreadNotice.latestSeq);
        await ch.reportWakeAck({ agentId: command.agentId, launchId: command.launchId, status: "ok" });
      } else if (command.type === "agent:nap") {
        await ch.reportWakeAck({ agentId: command.agentId, launchId: command.launchId, status: "error", error: { code: "command_removed", message: "removed" } });
      }
    });
    const wake = (seq: number): Extract<HostCommand, { type: "agent:wake" }> => ({ ...realWake, launchId: `wake-${seq}`, unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: seq } });
    await ch.ingestCommand(wake(1));
    ch.recordAccepted("bot_1", ch.modelSeenGeneration("bot_1"), { launchId: "wake-1" });
    await ch.reportAgentActivity({ agentId: "bot_1", state: "running" });
    await ch.ingestCommand(wake(2));
    const pull2 = ch.beginInboxPull("bot_1");
    await ch.ingestCommand(wake(3));
    expect(received).toEqual([1, 2]);
    const generation = ch.modelSeenGeneration("bot_1");
    await ch.ingestCommand(realNap);
    expect(ch.modelSeenGeneration("bot_1")).toBe(generation);
    expect(ch.recordAccepted("bot_1", generation, { launchId: "wake-2", dirtyVersion: pull2.dirtyVersion })).toBe(true);
    await vi.waitFor(() => expect(received).toEqual([1, 2, 3]));
  });

  it("dispatches each valid arm unchanged (happy path — the transparent gate)", () => {
    for (const frame of [realWake, realEvent, realReset, realNap, realModelSwitch, realStop]) {
      const { sockets, received } = driven();
      sockets[0].emit("message", JSON.stringify(frame));
      expect(received).toHaveLength(1);
      expect(received[0].type).toBe(frame.type);
    }
  });

  it("Z5 — a real producer frame round-trips field-for-field at the top level (default-strip drops nothing real)", () => {
    // The strip risk: zod rebuilds `parsed.data`, so any top-level field the
    // schema forgot to enumerate is silently dropped. Assert every real frame's
    // top-level keys AND values survive — including optional load-bearing ones
    // (`wake.sessionId`) and the opaque blobs' interiors (`config`,
    // `unreadNotice.channelId`).
    for (const frame of [realWake, realEvent, realReset, realNap, realModelSwitch, realStop]) {
      const { sockets, received } = driven();
      sockets[0].emit("message", JSON.stringify(frame));
      expect(received).toHaveLength(1);
      // Deep-equal against the exact producer shape — nothing added, nothing lost.
      expect(received[0]).toEqual(frame);
      // Explicit belt-and-suspenders on the fields strip loves to eat.
      if (frame.type === "agent:wake") {
        expect(received[0]).toHaveProperty("sessionId", "sess_abc");
        expect((received[0] as typeof realWake).unreadNotice).toEqual(realWake.unreadNotice);
      }
    }
  });

  it("dispatches no-handoff nap without manufacturing a handoff", () => {
    const { sockets, received } = driven();
    const frame = { type: "agent:nap", agentId: "b", config: {}, launchId: "no-handoff" };
    sockets[0].emit("message", JSON.stringify(frame));
    expect(received).toEqual([frame]);
  });

  it("drops + logs a malformed frame instead of dispatching it", () => {
    const malformed: unknown[] = [
      { type: "agent:wake", config: {}, launchId: "l", unreadNotice: {} }, // missing agentId
      { type: "agent:wake", agentId: "b", config: {}, unreadNotice: {} }, // missing launchId
      { type: "agent:event", agentId: "b", config: {}, launchId: "l" }, // missing prompt
      { type: "agent:event", agentId: "b", config: {}, launchId: "l", prompt: "" }, // empty prompt
      { type: "agent:event", agentId: "b", config: {}, launchId: "l", prompt: "ok", includeRecentContext: "yes" },
      { type: "agent:nap", agentId: "b", config: {}, launchId: "l", handoff: "  " },
      { type: "agent:nap", agentId: "b", config: {}, launchId: "l", handoff: "" }, // empty handoff
      { type: "agent:reset", agentId: "", config: {}, launchId: "l" }, // empty agentId
      { type: "agent:unknown", agentId: "b" }, // unknown discriminant
    ];
    for (const frame of malformed) {
      const logger = stubLogger();
      const { ch, sockets } = makeChannel({ logger });
      const received: HostCommand[] = [];
      ch.onCommand((c) => received.push(c));
      ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
      ch.connect();
      sockets[0].emit("open");
      sockets[0].emit("message", JSON.stringify(frame));
      expect(received).toHaveLength(0);
      expect(logger.calls.warn.some(([m]) => m === "dropped malformed HostCommand frame")).toBe(true);
    }
  });

  it("keeps AUTH_REJECTED ahead of the schema gate — it is not a HostCommand", () => {
    // The `{type:"error", code:"AUTH_REJECTED"}` frame is NOT a HostCommand and
    // must short-circuit BEFORE `HostCommandSchema.safeParse`, still firing
    // onAuthRejected and never reaching a command listener.
    let authRejected = false;
    const received: HostCommand[] = [];
    const sockets: FakeSocket[] = [];
    const ch = new WsControlChannel({
      url: "ws://test",
      webSocketFactory: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      reconnect: { baseMs: 1, maxMs: 1 },
      onAuthRejected: () => {
        authRejected = true;
      },
    });
    ch.onCommand((c) => received.push(c));
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED" }));
    expect(authRejected).toBe(true);
    expect(received).toHaveLength(0);
  });

  it("config forward-compat — an unrecognized-but-well-formed config field still parses and is stripped (no hard drop)", () => {
    // Unknown fields on remote config do not hard-drop the frame on older daemons,
    // and are fail-closed stripped by the remote RuntimeConfig allowlist.
    const frame: HostCommand = {
      ...realReset,
      config: { runtime: "claude", someBrandNewFieldFromANewerServer: true } as never,
    };
    const { sockets, received } = driven();
    sockets[0].emit("message", JSON.stringify(frame));
    expect(received).toHaveLength(1);
    expect((received[0] as typeof realReset).config).toEqual({ runtime: "claude" });
  });

  it("stops listener broadcast synchronously only for the server-owned consume sentinel", async () => {
    const { ch, sockets } = makeChannel();
    const consumedSecond = vi.fn();
    ch.onCommand(() => WS_CONTROL_COMMAND_CONSUMED);
    ch.onCommand(consumedSecond);
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
    ch.connect();
    sockets[0].emit("open");

    sockets[0].emit("message", JSON.stringify(realStop));

    expect(consumedSecond).not.toHaveBeenCalled();

    const normal = makeChannel();
    const first = vi.fn(async () => {});
    const second = vi.fn();
    normal.ch.onCommand(first);
    normal.ch.onCommand(second);
    normal.ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
    normal.ch.connect();
    normal.sockets[0].emit("open");
    normal.sockets[0].emit("message", JSON.stringify(realStop));
    await Promise.resolve();

    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  it("dispatches one exact diagnostics command field-for-field", () => {
    const command = {
      type: "diagnostics:collect",
      reportId: "dbr_0123456789abcdef",
      agentId: "bot_1",
      fromMs: 1_700_000_000_000,
      deadlineAt: 1_700_087_000_000,
    } as const;
    const { sockets, received } = driven();

    sockets[0].emit("message", JSON.stringify(command));

    expect(received).toEqual([command]);
  });

  it("acks an app heartbeat at ingress without dispatching it to lifecycle listeners", () => {
    const { sockets, received } = driven();

    sockets[0].emit("message", JSON.stringify({ type: "machine:heartbeat", nonce: "nonce_1" }));

    expect(received).toEqual([]);
    expect(sockets[0].frames()).toContainEqual({
      type: "machine_heartbeat_ack",
      nonce: "nonce_1",
    });
  });

  it("acks every diagnostics frame at ingress, including duplicates, before dispatch", () => {
    const command = {
      type: "diagnostics:collect",
      reportId: "dbr_0123456789abcdef",
      agentId: "bot_1",
      fromMs: 1_700_000_000_000,
      deadlineAt: 1_700_087_000_000,
    } as const;
    const { sockets, received } = driven();

    sockets[0].emit("message", JSON.stringify(command));
    sockets[0].emit("message", JSON.stringify(command));

    expect(received).toEqual([command, command]);
    expect(sockets[0].frames().filter((frame) => frame.type === "diagnostics_ack"))
      .toEqual([
        { type: "diagnostics_ack", reportId: command.reportId },
        { type: "diagnostics_ack", reportId: command.reportId },
      ]);
  });

  it("drops diagnostics commands with missing or unknown top-level fields", () => {
    for (const command of [
      {
        type: "diagnostics:collect",
        agentId: "bot_1",
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
      },
      {
        type: "diagnostics:collect",
        reportId: "dbr_0123456789abcdef",
        agentId: "bot_1",
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
        objectKey: "attacker-controlled",
      },
    ]) {
      const logger = stubLogger();
      const { ch, sockets } = makeChannel({ logger });
      const received: HostCommand[] = [];
      ch.onCommand((value) => received.push(value));
      ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [] }));
      ch.connect();
      sockets[0].emit("open");

      sockets[0].emit("message", JSON.stringify(command));

      expect(received).toEqual([]);
      expect(logger.calls.warn.some(([message]) => message === "dropped malformed HostCommand frame")).toBe(true);
    }
  });
});

describe("WsControlChannel — logging", () => {
  it("logs info on open, and info on resync with runtime/session counts", async () => {
    const logger = stubLogger();
    const { ch, sockets } = makeChannel({ logger });
    ch.onResync(() => ({
      ready: { runtimeReport: [{ id: "claude" }], runningAgents: ["a1"] },
      sessions: [{ agentId: "a1", sessionId: "s1", launchId: "l1" }],
      activities: [],
    }));
    ch.connect();
    sockets[0].emit("open");

    expect(logger.calls.info.some(([m, d]) => m === "control channel open" && (d[0] as any).attempt === 0)).toBe(
      true,
    );
    expect(
      logger.calls.info.some(
        ([m, d]) => m === "resync sent" && (d[0] as any).ready === 1 && (d[0] as any).sessions === 1,
      ),
    ).toBe(true);
  });

  it("logs warn on close", async () => {
    const logger = stubLogger();
    const { ch, sockets } = makeChannel({ logger });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("close", 1006, "abnormal");

    expect(
      logger.calls.warn.some(([m, d]) => m === "control channel closed" && (d[0] as any).code === 1006),
    ).toBe(true);
  });

  it("logs info on each scheduled reconnect with the computed delayMs", async () => {
    const logger = stubLogger();
    const { ch, sockets } = makeChannel({ logger, reconnect: { baseMs: 10, maxMs: 100 } });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("close");

    expect(
      logger.calls.info.some(([m, d]) => m === "reconnecting" && (d[0] as any).attempt === 1 && (d[0] as any).delayMs === 10),
    ).toBe(true);
  });

  it("logs error on AUTH_REJECTED", async () => {
    const logger = stubLogger();
    const { ch, sockets } = makeChannel({ logger });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "error", code: "AUTH_REJECTED" }));

    expect(logger.calls.error.some(([m]) => m === "AUTH_REJECTED received — machine key rejected, not reconnecting")).toBe(
      true,
    );
  });

  it("logs warn when heartbeat pong times out", async () => {
    const logger = stubLogger();
    let now = 0;
    const { ch, sockets } = makeChannel({
      logger,
      now: () => now,
      heartbeat: { pingIntervalMs: 10, pongTimeoutMs: 20 },
    });
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.connect();
    sockets[0].emit("open");
    // Advance the injected clock past the pong deadline, then let the
    // heartbeat interval fire against real timers.
    now = 1000;
    await new Promise((r) => setTimeout(r, 30));

    expect(logger.calls.warn.some(([m]) => m === "heartbeat pong timeout — forcing reconnect")).toBe(true);
    expect(sockets[0].terminated).toBe(true);
  });

  it("flushes buffered work:turn_done BEFORE emitting work:reconcile and skips reconcile if flush fails mid-send", () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));
    ch.onWorkReconcile(() => ({
      type: "work:reconcile",
      activeTurns: [],
      warmChannelIds: ["ch_warm"],
    }));

    // Buffer a turn_done while disconnected.
    ch.reportWorkFrame({
      type: "work:turn_done",
      channelId: "ch_done",
      turnId: "t_done",
      status: "completed",
      blocks: [{ kind: "text", text: "ok" }],
      finalText: "ok",
    });

    ch.connect();
    sockets[0].emit("open");
    const frames = sockets[0].frames();
    const doneIdx = frames.findIndex((f) => f.type === "work:turn_done" && f.turnId === "t_done");
    const reconcileIdx = frames.findIndex((f) => f.type === "work:reconcile");
    expect(doneIdx).toBeGreaterThan(-1);
    expect(reconcileIdx).toBeGreaterThan(doneIdx);

    // If flushing buffered work:turn_done throws, work:reconcile MUST NOT be emitted before it commits.
    sockets[0].emit("close");
    ch.reportWorkFrame({
      type: "work:turn_done",
      channelId: "ch_fail_flush",
      turnId: "t_fail",
      status: "completed",
      blocks: [],
      finalText: "",
    });
    const reconcileSpy = vi.fn(() => ({ type: "work:reconcile" as const, activeTurns: [] }));
    ch.onWorkReconcile(reconcileSpy);
    ch.connect();
    const flakySocket = sockets[1]!;
    const origSend = flakySocket.send.bind(flakySocket);
    flakySocket.send = (data: string) => {
      if (data.includes('"work:turn_done"')) throw new Error("socket broken");
      origSend(data);
    };
    flakySocket.emit("open");
    expect(reconcileSpy).not.toHaveBeenCalled();
    expect(flakySocket.frames().some((f) => f.type === "work:reconcile")).toBe(false);
    ch.close();
  });

  it("threads optional machine_deleted reason and deletedBotIds on AUTH_REJECTED", () => {
    const sockets: FakeSocket[] = [];
    const seen: unknown[] = [];
    const ch = new WsControlChannel({
      url: "ws://local/test",
      webSocketFactory: () => {
        const ws = new FakeSocket();
        sockets.push(ws);
        return ws;
      },
      onAuthRejected: (info) => { seen.push(info); },
    });
    ch.connect();
    sockets[0]!.emit("open");
    sockets[0]!.emit("message", JSON.stringify({
      type: "error",
      code: "AUTH_REJECTED",
      reason: "machine_deleted",
      deletedBotIds: ["bot_1", "bot_2"],
    }));
    expect(seen).toEqual([{ reason: "machine_deleted", deletedBotIds: ["bot_1", "bot_2"] }]);
    ch.close();
  });

  it("returns whether reportMachineUpdateStatus actually transmitted post-ready so rollback markers are not lost", () => {
    const { ch, sockets } = makeChannel();
    ch.onResync(() => ({ ready: { runtimeReport: [], runningAgents: [] }, sessions: [], activities: [] }));

    // Closed socket -> returns false, does not drop caller's persisted marker.
    const statusFrame = { type: "machine_update_status" as const, phase: "rolled_back" as const, code: "rollback_ready" as const };
    expect(ch.reportMachineUpdateStatus(statusFrame)).toBe(false);

    ch.connect();
    const first = sockets[0]!;
    const origSend = first.send.bind(first);
    first.send = (data: string) => {
      if (data.includes('"machine_update_status"')) throw new Error("socket broke mid-send");
      origSend(data);
    };
    first.emit("open");
    expect(ch.reportMachineUpdateStatus(statusFrame)).toBe(false);

    // Healthy send returns true and lands after `ready`.
    first.send = origSend;
    expect(ch.reportMachineUpdateStatus(statusFrame)).toBe(true);
    const frames = first.frames();
    const readyIdx = frames.findIndex((f) => f.type === "ready");
    const statusIdx = frames.findIndex((f) => f.type === "machine_update_status");
    expect(readyIdx).toBeGreaterThanOrEqual(0);
    expect(statusIdx).toBeGreaterThan(readyIdx);
    expect(frames[statusIdx]).toEqual({
      type: "machine_update_status",
      phase: "rolled_back",
      code: "rollback_ready",
    });
    ch.close();
  });

  it("handles unexpected-response 401s safely: never exits on 1x 401, drains/terminates once, single-flight verifies at >=2, and drops stale results", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      const rejected: unknown[] = [];
      let resolveVerify!: (v: "valid" | "unauthorized" | "transient") => void;
      const verifyMachineIdentity = vi.fn(
        () => new Promise<"valid" | "unauthorized" | "transient">((r) => { resolveVerify = r; }),
      );
      const ch = new WsControlChannel({
        url: "ws://local/test",
        webSocketFactory: () => {
          const ws = new FakeSocket();
          const origTerminate = ws.terminate.bind(ws);
          ws.terminate = () => {
            origTerminate();
            ws.emit("close", 1006, "terminated");
          };
          sockets.push(ws);
          return ws;
        },
        reconnect: { baseMs: 10, maxMs: 50 },
        verifyMachineIdentity,
        onAuthRejected: (info) => { rejected.push(info); },
      });

      const makeHttpHandshake = (statusCode: number) => ({
        req: { destroy: vi.fn() },
        res: { statusCode, resume: vi.fn(), destroy: vi.fn() },
      });

      ch.connect();
      // 1st HTTP 401: drain/destroy response + abort req + terminate once, keep count across error/close, do NOT verify!
      const first = makeHttpHandshake(401);
      sockets[0]!.emit("unexpected-response", first.req, first.res);
      sockets[0]!.emit("error", new Error("Unexpected server response: 401"));
      expect(first.res.resume).toHaveBeenCalledOnce();
      expect(first.res.destroy).toHaveBeenCalledOnce();
      expect(first.req.destroy).toHaveBeenCalledOnce();
      expect(sockets[0]!.terminated).toBe(true);
      expect(verifyMachineIdentity).not.toHaveBeenCalled();
      expect(rejected).toEqual([]);

      // Reconnect fires -> 2nd consecutive 401 triggers single-flight verifyMachineIdentity.
      await vi.advanceTimersByTimeAsync(15);
      expect(sockets).toHaveLength(2);
      const second = makeHttpHandshake(401);
      sockets[1]!.emit("unexpected-response", second.req, second.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(1);

      // 3rd consecutive 401 while verify is still in flight stays single-flight (still 1 call).
      await vi.advanceTimersByTimeAsync(25);
      expect(sockets).toHaveLength(3);
      const third = makeHttpHandshake(401);
      sockets[2]!.emit("unexpected-response", third.req, third.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(1);

      // Transient result keeps reconnecting and never calls onAuthRejected.
      resolveVerify("transient");
      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).toEqual([]);
      expect(ch.status).toBe("reconnecting");

      // Next 401 triggers verify again; if socket opens while in-flight, stale unauthorized result is dropped!
      await vi.advanceTimersByTimeAsync(55);
      expect(sockets).toHaveLength(4);
      const fourth = makeHttpHandshake(401);
      sockets[3]!.emit("unexpected-response", fourth.req, fourth.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(55);
      expect(sockets).toHaveLength(5);
      sockets[4]!.emit("open");
      resolveVerify("unauthorized");
      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).toEqual([]);
      expect(ch.status).toBe("open");

      // Drop cleanly -> 503 resets counter -> 1x 401 does NOT verify -> 2nd 401 verifies and emits auth_401_verified!
      sockets[4]!.emit("close", 1006, "drop");
      await vi.advanceTimersByTimeAsync(55);
      const fifth = makeHttpHandshake(503);
      sockets[5]!.emit("unexpected-response", fifth.req, fifth.res);
      await vi.advanceTimersByTimeAsync(55);
      const sixth = makeHttpHandshake(401);
      sockets[6]!.emit("unexpected-response", sixth.req, sixth.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(55);
      const seventh = makeHttpHandshake(401);
      sockets[7]!.emit("unexpected-response", seventh.req, seventh.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(3);
      resolveVerify("unauthorized");
      await Promise.resolve();
      await Promise.resolve();
      expect(rejected).toEqual([{ reason: "auth_401_verified" }]);
      expect(ch.status).toBe("closed");

      ch.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a slow in-flight 401 identity check after a non-401 transport disconnect and reconnect", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeSocket[] = [];
      let resolveVerify!: (outcome: "valid" | "unauthorized" | "transient") => void;
      const verifyMachineIdentity = vi.fn(
        () => new Promise<"valid" | "unauthorized" | "transient">((resolve) => { resolveVerify = resolve; }),
      );
      const rejected: unknown[] = [];

      const ch = new WsControlChannel({
        url: "ws://local",
        webSocketFactory: () => {
          const ws = new FakeSocket();
          const origTerminate = ws.terminate.bind(ws);
          ws.terminate = () => {
            origTerminate();
            ws.emit("close", 1006, "terminated");
          };
          sockets.push(ws);
          return ws;
        },
        reconnect: { baseMs: 10, maxMs: 50 },
        verifyMachineIdentity,
        onAuthRejected: (info) => { rejected.push(info); },
      });

      const makeHttp401 = () => ({
        req: { destroy: vi.fn() },
        res: { statusCode: 401, resume: vi.fn(), destroy: vi.fn() },
      });

      ch.connect();
      // 2 consecutive 401s start slow identity verification (epoch E).
      const h1 = makeHttp401();
      sockets[0]!.emit("unexpected-response", h1.req, h1.res);
      await vi.advanceTimersByTimeAsync(15);
      const h2 = makeHttp401();
      sockets[1]!.emit("unexpected-response", h2.req, h2.res);
      expect(verifyMachineIdentity).toHaveBeenCalledTimes(1);

      // Reconnect #3 suffers a non-401 transport disconnect (!sawAuth401) -> bumps identityVerifyEpoch!
      await vi.advanceTimersByTimeAsync(25);
      expect(sockets).toHaveLength(3);
      sockets[2]!.emit("close", 1006, "network blip");

      // Reconnect #4 starts fresh while the slow verify from epoch E finally resolves "unauthorized".
      await vi.advanceTimersByTimeAsync(55);
      expect(sockets).toHaveLength(4);
      resolveVerify("unauthorized");
      await Promise.resolve();
      await Promise.resolve();

      // Stale epoch result MUST be dropped and NEVER tear down socket #4!
      expect(rejected).toEqual([]);
      expect(ch.status).toBe("reconnecting");
      sockets[3]!.emit("open");
      expect(ch.status).toBe("open");

      ch.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
