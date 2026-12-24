import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, BuiltinBackendId, BuiltinBackendSpecs } from "@alook/agent-driver";
import { MachineTelemetryMessageSchema } from "@alook/shared";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { WsControlChannel, type WebSocketLike } from "../server/ws-control-channel.js";
import { PiiStore } from "../pii/store.js";
import { PiiError, PiiRunner } from "../pii/evaluator.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { executeComputerPayload, type ComputerProxyController } from "../credentials/proxy-local-computer.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { loadOrCreateMachineE2eeKey } from "../clones/e2ee.js";
import { PeerKeyPinStore } from "../clones/e2ee-trust.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { WorkThreadManager } from "../work-threads/manager.js";
import type { DaemonOpEvent } from "./op-telemetry-buffer.js";

class MockSocket extends EventEmitter implements WebSocketLike {
  sent: string[] = [];
  closed = false;
  terminated = false;
  send(data: string) { this.sent.push(data); }
  ping() {}
  close() { this.closed = true; }
  terminate() { this.terminated = true; }
}

function makeFakeSession(backendId: BuiltinBackendId = "claude-code") {
  const queue: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  let resolveClosed!: (res: unknown) => void;
  const closedPromise = new Promise((r) => { resolveClosed = r; });
  let seq = 1;
  const sessionInstanceId = `sess_${Math.random().toString(36).slice(2, 8)}`;

  const push = (ev: Record<string, unknown>) => {
    queue.push({ ...ev, sessionInstanceId, sequence: seq++ } as unknown as AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>);
    notify?.();
    notify = null;
  };
  const end = (result: unknown = { outcome: "completed", requested: true, exitCode: 0, signal: null, cleanup: { status: "released" } }) => {
    closed = true;
    resolveClosed(result);
    notify?.();
    notify = null;
  };
  const session = {
    backendId,
    sessionInstanceId,
    events: {
      async *[Symbol.asyncIterator]() {
        while (!closed || queue.length > 0) {
          if (queue.length > 0) yield queue.shift()!;
          else await new Promise<void>((r) => { notify = r; });
        }
      },
    },
    closed: closedPromise,
    snapshot: () => ({ state: closed ? "closed" : "running", diagnostics: { deliveryPhase: "idle" } }),
    start: vi.fn(async () => ({ status: "accepted" as const })),
    send: vi.fn(async () => ({ status: "accepted" as const })),
    interrupt: vi.fn(async () => ({ status: "accepted" as const })),
    stop: vi.fn(async () => { end(); return { status: "stopped" as const }; }),
  };
  return { session, push, end };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe("Track 3 daemon op telemetry hooks", () => {
  it("flushes buffered op telemetry and non-zero wake counter deltas via machine_telemetry", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-op-tel-"));
    try {
      const sentFrames: unknown[] = [];
      let status: "open" | "closed" = "open";
      const wakeCounters = { localWin: 2, wsWin: 1, localErr: 0 };
      const channel = {
        get status() { return status; },
        getLocalWakeCounters: () => ({ ...wakeCounters }),
        reportMachineTelemetry: (info: unknown) => {
          sentFrames.push(info);
          return true;
        },
      };
      const telemetry = createDaemonTelemetry({
        opts: { runtimeReport: [] },
        workingDirectoryBase: dir,
        log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
        isStopping: () => false,
        getManager: () => null,
        getChannel: () => channel as never,
        getRouter: () => null,
      });

      telemetry.recordOpTelemetry({ kind: "operation", name: "daemon.agent_ttft", surface: "claude-code", target: "bot_turn", outcome: "ok", durationMs: 310 });
      expect(telemetry.flushOpTelemetry()).toBe(true);
      expect(sentFrames).toHaveLength(1);
      const frame = { type: "machine_telemetry", ...(sentFrames[0] as Record<string, unknown>) };
      expect(MachineTelemetryMessageSchema.safeParse(frame).success).toBe(true);
      const events = (sentFrames[0] as { analyticsEvents: DaemonOpEvent[] }).analyticsEvents;
      expect(events.map((e) => `${e.name}:${e.target ?? ""}:${e.value ?? ""}`)).toEqual([
        "daemon.local_wake:local_win:2",
        "daemon.local_wake:ws_win:1",
        "daemon.agent_ttft:bot_turn:",
      ]);

      expect(telemetry.flushOpTelemetry()).toBe(false);
      wakeCounters.localErr = 1;
      status = "closed";
      expect(telemetry.flushOpTelemetry()).toBe(false);
      status = "open";
      expect(telemetry.flushOpTelemetry()).toBe(true);
      expect((sentFrames[1] as { analyticsEvents: DaemonOpEvent[] }).analyticsEvents).toEqual([
        { kind: "operation", name: "daemon.local_wake", surface: "wake_ingress", target: "local_err", outcome: "error", errorCode: "local_err", value: 1 },
      ]);
      telemetry.startOpTelemetryTimer();
      telemetry.stopOpTelemetryTimer();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps PII and WS control telemetry helpers and preserves buffered ops while WS is offline during reportWorkThreadUsage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-op-offline-"));
    try {
      const sentFrames: Array<Record<string, unknown>> = [];
      let status: "open" | "closed" = "closed";
      const wakeCounters = { localWin: 3, wsWin: 0, localErr: 0 };
      const channel = {
        get status() { return status; },
        getLocalWakeCounters: () => ({ ...wakeCounters }),
        reportMachineTelemetry: (info: Record<string, unknown>) => {
          sentFrames.push(info);
          return true;
        },
      };
      const telemetry = createDaemonTelemetry({
        opts: { runtimeReport: [] },
        workingDirectoryBase: dir,
        log: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
        isStopping: () => false,
        getManager: () => null,
        getChannel: () => channel as never,
        getRouter: () => null,
      });

      telemetry.recordPiiTelemetry({ outcome: "blocked" });
      telemetry.recordPiiTelemetry({ outcome: "blocked" });
      telemetry.recordPiiTelemetry({ outcome: "timeout", code: "PII_PLUGIN_TIMEOUT" });
      telemetry.recordPiiTelemetry({ outcome: "error" });
      telemetry.recordWsControlTelemetry({ kind: "reconnect", attempt: 2, durationMs: 420 });
      telemetry.recordWsControlTelemetry({ kind: "pong_timeout" });

      telemetry.observeWorkThreadActivity("wt_offline", true, { backendId: "claude-code", model: "claude-sonnet-4-6" });
      telemetry.recordWorkThreadTokenUsage({
        channelId: "wt_offline",
        backendId: "claude-code",
        model: "claude-sonnet-4-6",
        usage: { input: 50, output: 20, cache: 0 },
      });
      await telemetry.workThreadDailyUsage.usageWindow();

      telemetry.reportWorkThreadUsage();
      await telemetry.sealAndDrain();
      expect(sentFrames).toHaveLength(0);

      status = "open";
      telemetry.reportWorkThreadUsage();
      await vi.waitFor(() => expect(sentFrames).toHaveLength(1));
      const events = sentFrames[0]!.analyticsEvents as DaemonOpEvent[];
      expect(events).toEqual(expect.arrayContaining([
        { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "blocked", outcome: "ok", value: 2 },
        { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "plugin_error", outcome: "timeout", errorCode: "pii_plugin_timeout", value: 1 },
        { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "plugin_error", outcome: "error", value: 1 },
        { kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws", target: "reconnect", outcome: "ok", durationMs: 420, value: 2 },
        { kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws", target: "heartbeat", outcome: "timeout", errorCode: "pong_timeout" },
        { kind: "operation", name: "daemon.local_wake", surface: "wake_ingress", target: "local_win", outcome: "ok", value: 3 },
      ]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits WS reconnect duration/attempt and heartbeat pong_timeout events", () => {
    vi.useFakeTimers();
    try {
      let clock = 1_000;
      const sockets: MockSocket[] = [];
      const seen: unknown[] = [];
      const channel = new WsControlChannel({
        url: "ws://localhost:8789",
        webSocketFactory: () => {
          const s = new MockSocket();
          sockets.push(s);
          return s;
        },
        reconnect: { baseMs: 100, maxMs: 100 },
        heartbeat: { pingIntervalMs: 50, pongTimeoutMs: 80 },
        now: () => clock,
        onTelemetry: (ev) => seen.push(ev),
      });
      channel.connect();
      sockets[0]!.emit("open");
      clock += 100;
      vi.advanceTimersByTime(50);
      expect(seen).toContainEqual({ kind: "pong_timeout" });

      sockets[0]!.emit("close", 1006, "drop");
      clock += 350;
      vi.advanceTimersByTime(100);
      sockets[1]!.emit("open");
      expect(seen).toContainEqual({ kind: "reconnect", attempt: 1, durationMs: 350 });
      channel.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits daemon.agent_ttft, daemon.agent_turn, and handshake_timeout from AgentProcessManager", async () => {
    vi.useFakeTimers();
    try {
      let clock = 10_000;
      const events: DaemonOpEvent[] = [];
      const fakes: ReturnType<typeof makeFakeSession>[] = [];
      const manager = new AgentProcessManager({
        driverFor: () => ({ id: "claude-code" }),
        baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
        sessionFactory: () => {
          const fake = makeFakeSession("claude-code");
          fakes.push(fake);
          return fake.session as never;
        },
        handshakeTimeoutMs: 500,
        now: () => clock,
        onOpTelemetry: (ev) => events.push(ev),
      });
      manager.register("bot_1", { runtimeConfig: { version: 1, runtime: "claude-code", model: { kind: "default" }, mode: { kind: "default" } } as never });
      manager.deliver("bot_1", { id: "cmd_1", text: "hi" });
      await vi.advanceTimersByTimeAsync(10);

      fakes[0]!.push({ type: "session_started", backendSessionId: "bs_1" });
      fakes[0]!.push({ type: "turn_started", turnId: "t1", commandIds: ["cmd_1"] });
      await vi.advanceTimersByTimeAsync(1);
      clock += 220;
      fakes[0]!.push({ type: "assistant_message_completed", turnId: "t1", text: "hello" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 300;
      fakes[0]!.push({ type: "turn_completed", turnId: "t1", commandIds: ["cmd_1"], result: { outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(10);

      expect(events).toContainEqual({ kind: "operation", name: "daemon.agent_ttft", surface: "claude-code", target: "bot_turn", outcome: "ok", durationMs: 220 });
      expect(events).toContainEqual({ kind: "operation", name: "daemon.agent_turn", surface: "claude-code", target: "bot_turn", outcome: "ok", durationMs: 520 });

      clock += 100;
      fakes[0]!.push({ type: "turn_started", turnId: "t2", commandIds: ["cmd_1b"] });
      await vi.advanceTimersByTimeAsync(1);
      clock += 75;
      fakes[0]!.push({ type: "assistant_message_delta", turnId: "t2", text: "par" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 25;
      fakes[0]!.push({ type: "assistant_reasoning_delta", turnId: "t2", text: "think" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 100;
      fakes[0]!.push({ type: "turn_completed", turnId: "t2", commandIds: ["cmd_1b"], result: { outcome: "interrupted" } });
      await vi.advanceTimersByTimeAsync(10);

      expect(events).toContainEqual({ kind: "operation", name: "daemon.agent_ttft", surface: "claude-code", target: "bot_turn", outcome: "ok", durationMs: 75 });
      expect(events).toContainEqual({ kind: "operation", name: "daemon.agent_turn", surface: "claude-code", target: "bot_turn", outcome: "cancelled", durationMs: 200 });

      manager.register("bot_2", { runtimeConfig: { version: 1, runtime: "claude-code", model: { kind: "default" }, mode: { kind: "default" } } as never });
      manager.deliver("bot_2", { id: "cmd_2", text: "hi" });
      await vi.advanceTimersByTimeAsync(10);
      clock += 500;
      await vi.advanceTimersByTimeAsync(500);
      expect(events.some((e) => e.name === "daemon.agent_turn" && e.outcome === "timeout" && e.errorCode === "handshake_timeout")).toBe(true);

      fakes[0]!.end();
      await manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits daemon.work_ttft across all first-output event paths without timers", async () => {
    const firstOutputEvents: Array<Record<string, unknown>> = [
      { type: "assistant_reasoning_delta", text: "r" },
      { type: "assistant_reasoning_completed", text: "rc" },
      { type: "assistant_message_delta", text: "m" },
      { type: "assistant_message_completed", text: "mc" },
      { type: "tool_started", callId: "c1", name: "read", input: {} },
    ];
    for (let idx = 0; idx < firstOutputEvents.length; idx += 1) {
      let clock = 5_000;
      const events: DaemonOpEvent[] = [];
      const fake = makeFakeSession("codex-cli");
      const wt = new WorkThreadManager({
        sendFrame: () => {},
        openSession: async () => ({ ok: true as const, session: fake.session as never }),
        now: () => clock,
        onOpTelemetry: (ev) => events.push(ev),
      });

      await wt.handleCommand({
        type: "work:send",
        channelId: `ch_w${idx}`,
        turnId: `turn_${idx}`,
        cwd: null,
        runtime: "codex-cli",
        model: null,
        effort: null,
        externalSessionId: null,
        prompt: "hello",
      });
      clock += 180;
      fake.push(firstOutputEvents[idx]!);
      await flushMicrotasks();
      clock += 200;
      fake.push({ type: "turn_completed", turnId: `turn_${idx}`, commandIds: [`turn_${idx}`], result: { outcome: "completed" } });
      await vi.waitFor(() => expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.work_ttft",
        surface: "codex-cli",
        target: "cloud",
        outcome: "ok",
        durationMs: 180,
      }));
      await wt.closeAll();
    }
  });

  it("emits PII block, plugin timeout, plugin error, and isolates throwing onTelemetry callbacks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-pii-tel-"));
    try {
      const seen: unknown[] = [];
      const store = new PiiStore(dir, { onTelemetry: (ev) => seen.push(ev) });
      await store.local("bot_pii", {
        action: "add",
        name: "secret",
        description: "block secret",
        source: "export default (t: string) => t.includes('TOPSECRET');",
      });
      const res = await store.filterWithResult("bot_pii", "contains TOPSECRET value");
      expect(res.triggeredFilters).toHaveLength(1);
      const batch = await store.filterBatchWithResult("bot_pii", ["clean", "TOPSECRET"]);
      expect(batch.triggeredFilters).toHaveLength(1);

      await store.local("bot_fail", {
        action: "add",
        name: "boom",
        description: "throws on trigger",
        source: "export default (t: string) => { if (t.includes('BOOM')) throw new Error('boom'); return false; };",
      });
      await expect(store.filterWithResult("bot_fail", "trigger BOOM")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED" });

      await store.local("bot_bad", {
        action: "add",
        name: "badret",
        description: "returns non-boolean on trigger",
        source: "export default (t: string) => (t.includes('BADRET') ? (123 as unknown as boolean) : false);",
      });
      await expect(store.filterBatchWithResult("bot_bad", ["trigger BADRET"])).rejects.toMatchObject({ code: "PII_INVALID_RESULT" });

      const timeoutSingle = vi.spyOn(PiiRunner.prototype, "evaluateWithResult")
        .mockRejectedValueOnce(new PiiError("PII_PLUGIN_TIMEOUT", "slow-plugin"));
      await expect(store.filterWithResult("bot_pii", "trigger timeout")).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT" });
      timeoutSingle.mockRestore();

      const timeoutBatch = vi.spyOn(PiiRunner.prototype, "evaluateBatchWithResult")
        .mockRejectedValueOnce(new PiiError("PII_PLUGIN_TIMEOUT", "slow-plugin"));
      await expect(store.filterBatchWithResult("bot_pii", ["trigger batch timeout"])).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT" });
      timeoutBatch.mockRestore();

      expect(seen).toEqual([
        { outcome: "blocked" },
        { outcome: "blocked" },
        { outcome: "error", code: "PII_PLUGIN_FAILED" },
        { outcome: "error", code: "PII_INVALID_RESULT" },
        { outcome: "timeout", code: "PII_PLUGIN_TIMEOUT" },
        { outcome: "timeout", code: "PII_PLUGIN_TIMEOUT" },
      ]);
      await store.close();

      const throwingStore = new PiiStore(dir, {
        onTelemetry: () => { throw new Error("telemetry boom"); },
      });
      const safeRes = await throwingStore.filterWithResult("bot_pii", "contains TOPSECRET value");
      expect(safeRes.triggeredFilters).toHaveLength(1);
      await throwingStore.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits client-side E2EE tunnel errors from createRemoteTunnelClient", async () => {
    const events: DaemonOpEvent[] = [];
    const e2ee = loadOrCreateMachineE2eeKey();
    const peerA = loadOrCreateMachineE2eeKey();
    const peerB = loadOrCreateMachineE2eeKey();
    const pinStore = new PeerKeyPinStore();
    pinStore.pin("bot_1", "cm_target", peerA.pubKeyB64Url);
    const broker = new CredentialBroker({ upstreamBaseUrl: "https://alook.ai" });
    const reg = { agentId: "bot_1", runnerKey: "rk", capabilities: new Set(["read"]), voucher: "v" } as never;

    const client = createRemoteTunnelClient({
      fetchUpstream: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ e2eePubKey: peerB.pubKeyB64Url }),
      }) as never,
      broker,
      selfMachineId: "cm_self",
      e2eeKey: e2ee,
      peerKeyPinStore: pinStore,
      onOpTelemetry: (ev) => events.push(ev),
    });
    const pinMismatch = await client.sendTunnelRpc("cm_target", reg, { kind: "computer", payload: { op: "status" } });
    expect(pinMismatch.status).toBe(403);
    expect(events[0]?.name).toBe("daemon.tunnel");
    expect(events[0]?.errorCode).toBe("e2ee_key_pin_mismatch");

    const timeoutClient = createRemoteTunnelClient({
      fetchUpstream: async () => {
        const err = new Error("aborted");
        err.name = "TimeoutError";
        throw err;
      },
      broker,
      selfMachineId: "cm_self",
      e2eeKey: e2ee,
      peerKeyPinStore: new PeerKeyPinStore(),
      onOpTelemetry: (ev) => events.push(ev),
    });
    const timedOut = await timeoutClient.sendTunnelRpc("cm_other", reg, { kind: "computer", payload: { op: "status" } });
    expect(timedOut.status).toBe(504);
    expect(events[1]?.outcome).toBe("timeout");
    expect(events[1]?.errorCode).toBe("tunnel_timeout");
  });

  it("emits daemon.computer_exec telemetry for ok, timeout, and error executions", async () => {
    const events: DaemonOpEvent[] = [];
    const controller: ComputerProxyController = {
      isInitialized: () => true,
      execute: async (_actor, cmd) => {
        if (cmd.op === "status") return { ok: true };
        if (cmd.op === "click") throw Object.assign(new Error("timed out"), { code: "action_timeout" });
        throw Object.assign(new Error("denied"), { code: "permission_denied" });
      },
      executeBatch: async () => ({ ok: true, completed: 1, total: 1, steps: [] }),
      dispose: async () => {},
    };

    const ok = await executeComputerPayload({ op: "status" }, { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) });
    expect(ok.status).toBe(200);
    const timeout = await executeComputerPayload({ op: "click", params: {} }, { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) });
    expect(timeout.status).toBe(408);
    const denied = await executeComputerPayload({ op: "observe" }, { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) });
    expect(denied.status).toBe(403);

    expect(events.map((e) => [e.name, e.surface, e.outcome, e.errorCode ?? ""])).toEqual([
      ["daemon.computer_exec", "status", "ok", ""],
      ["daemon.computer_exec", "click", "timeout", "action_timeout"],
      ["daemon.computer_exec", "observe", "error", "permission_denied"],
    ]);
  });
});
