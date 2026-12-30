import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, BuiltinBackendId, BuiltinBackendSpecs } from "@alook/agent-driver";
import { MachineTelemetryMessageSchema } from "@alook/shared";
import { BOT_STEER_EVENT, BOT_TTFT_EVENT, parseAnalyticsEvent } from "@alook/shared/analytics";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { WsControlChannel, type WebSocketLike } from "../server/ws-control-channel.js";
import { PiiStore } from "../pii/store.js";
import { PiiError, PiiRunner } from "../pii/evaluator.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { executeComputerPayload, type ComputerProxyController } from "../credentials/proxy-local-computer.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { loadOrCreateMachineE2eeKey } from "../clones/e2ee.js";
import { PeerKeyPinStore } from "../clones/e2ee-trust.js";
import { LocalCloneRuntime, adaptDaemonSessionForClone } from "../clones/runtime.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { emitBotSteer, emitBotTtft, type DaemonOpEvent } from "./op-telemetry-buffer.js";

class MockSocket extends EventEmitter implements WebSocketLike {
  sent: string[] = [];
  closed = false;
  terminated = false;
  send(data: string) { this.sent.push(data); }
  ping() {}
  close() { this.closed = true; }
  terminate() { this.terminated = true; }
}

function makeFakeSession(backendId: BuiltinBackendId = "claude") {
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

  it("maps PII and WS control telemetry helpers and preserves buffered ops while WS is offline", () => {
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

      expect(telemetry.flushOpTelemetry()).toBe(false);
      expect(sentFrames).toHaveLength(0);

      status = "open";
      expect(telemetry.flushOpTelemetry()).toBe(true);
      expect(sentFrames).toHaveLength(1);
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
        driverFor: () => ({ id: "claude" }),
        baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
        sessionFactory: () => {
          const fake = makeFakeSession("claude");
          fakes.push(fake);
          return fake.session as never;
        },
        handshakeTimeoutMs: 500,
        now: () => clock,
        onOpTelemetry: (ev) => events.push(ev),
      });
      manager.register("bot_1", {
        runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
      });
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

      expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.agent_ttft",
        surface: "claude",
        target: "bot_turn",
        outcome: "ok",
        durationMs: 220,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: BOT_TTFT_EVENT,
        surface: "bot_wake",
        target: "cold",
        outcome: "ok",
        durationMs: 220,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: "claude",
        target: "bot_turn",
        outcome: "ok",
        endReason: "completed_no_usage",
        durationMs: 520,
      });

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

      expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.agent_ttft",
        surface: "claude",
        target: "bot_turn",
        outcome: "ok",
        durationMs: 75,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: BOT_TTFT_EVENT,
        surface: "bot_wake",
        target: "warm",
        outcome: "ok",
        durationMs: 75,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: "claude",
        target: "bot_turn",
        outcome: "cancelled",
        endReason: "interrupted",
        durationMs: 200,
      });

      manager.register("bot_2", {
        runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
      });
      manager.deliver("bot_2", { id: "cmd_2", text: "hi" });
      await vi.advanceTimersByTimeAsync(10);
      clock += 500;
      await vi.advanceTimersByTimeAsync(500);
      expect(events.some((e) =>
        e.name === "daemon.agent_turn"
        && e.outcome === "timeout"
        && e.errorCode === "handshake_timeout"
        && e.endReason === "admission_timeout"
      )).toBe(true);

      fakes[0]!.end();
      await manager.stopAll();
    } finally {
      vi.useRealTimers();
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
      dispose: async () => {},
    };

    const ok = await executeComputerPayload(
      { op: "run", params: { code: "return await c.status();" } },
      { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) },
    );
    expect(ok.status).toBe(200);
    const timeout = await executeComputerPayload(
      { op: "run", params: { code: "return await c.click({ app: 'Notes', elementIndex: 1 });" } },
      { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) },
    );
    expect(timeout.status).toBe(408);
    const denied = await executeComputerPayload(
      { op: "run", params: { code: "return await c.observe({ app: 'Notes' });" } },
      { actorKey: "a1", allowMutations: true, controller, onOpTelemetry: (ev) => events.push(ev) },
    );
    expect(denied.status).toBe(403);

    expect(events.map((e) => [e.name, e.surface, e.outcome, e.errorCode ?? ""])).toEqual([
      ["daemon.computer_exec", "run", "ok", ""],
      ["daemon.computer_exec", "run", "timeout", "action_timeout"],
      ["daemon.computer_exec", "run", "error", "permission_denied"],
    ]);
  });

  it("emits 0-PII J23 bot.ttft (cold/warm) and J24 bot.steer for main bot and local clones", async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "alook-bot-ttft-steer-"));
    try {
      let clock = 50_000;
      const events: DaemonOpEvent[] = [];
      const fakes: ReturnType<typeof makeFakeSession>[] = [];
      const manager = new AgentProcessManager({
        driverFor: () => ({ id: "claude" }),
        baseContextFor: (agentId) => ({ agentId, workingDirectory: dir }),
        sessionFactory: () => {
          const fake = makeFakeSession("claude");
          fakes.push(fake);
          return fake.session as never;
        },
        now: () => clock,
        tickIntervalMs: 1_000,
        staleThresholdMs: 5_000,
        onOpTelemetry: (ev) => events.push(ev),
      });
      manager.register("bot_j23", {
        runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
      });
      manager.deliver("bot_j23", { id: "cmd_cold", text: "wake up" });
      await vi.advanceTimersByTimeAsync(10);
      // Cold spawn overhead (150ms) before turn_started + 80ms to first token -> cold bot.ttft = 230ms.
      clock += 150;
      fakes[0]!.push({ type: "session_started", backendSessionId: "bs_j23" });
      fakes[0]!.push({ type: "turn_started", turnId: "t_cold", commandIds: ["cmd_cold"] });
      await vi.advanceTimersByTimeAsync(1);
      clock += 80;
      fakes[0]!.push({ type: "assistant_message_delta", turnId: "t_cold", text: "first" });
      await vi.advanceTimersByTimeAsync(1);

      // J24 mid-turn steer: ok (+ late return) -> boundary cancelled -> error -> stale attemptId -> returned (no dup).
      manager.deliver("bot_j23", { id: "cmd_steer_ok", text: "adjust 1" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 35;
      fakes[0]!.push({ type: "command_accepted", commandId: "cmd_steer_ok" });
      await vi.advanceTimersByTimeAsync(1);
      // Real agent-driver late return AFTER command_accepted emits steer_returned once; duplicate is ignored.
      clock += 10;
      fakes[0]!.push({
        type: "command_returned",
        input: { commandId: "cmd_steer_ok", attemptId: "cmd_steer_ok" },
        reason: "returned_after_accept",
        evidence: "driver",
        retryable: false,
      });
      fakes[0]!.push({
        type: "command_returned",
        input: { commandId: "cmd_steer_ok", attemptId: "cmd_steer_ok" },
        reason: "dup_return",
        evidence: "driver",
        retryable: false,
      });
      await vi.advanceTimersByTimeAsync(1);

      manager.deliver("bot_j23", { id: "cmd_steer_cancel", text: "adjust 2" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 20;
      fakes[0]!.push({
        type: "command_failed",
        commandId: "cmd_steer_cancel",
        scope: "input",
        error: { code: "turn_completed_before_command_acceptance", message: "turn closed" },
      });
      await vi.advanceTimersByTimeAsync(1);

      manager.deliver("bot_j23", { id: "cmd_steer_err", text: "adjust 3" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 15;
      fakes[0]!.push({
        type: "command_failed",
        commandId: "cmd_steer_err",
        scope: "input",
        error: { code: "429", message: "rate limited" },
      });
      await vi.advanceTimersByTimeAsync(1);

      manager.deliver("bot_j23", { id: "cmd_steer_ret", text: "adjust 4" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 12;
      // Stale attemptId command_returned must emit 0 telemetry.
      fakes[0]!.push({
        type: "command_returned",
        input: { commandId: "cmd_steer_ret", attemptId: "stale_attempt_id" },
        reason: "stale",
        evidence: "driver",
        retryable: false,
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(events.filter((e) => e.name === BOT_STEER_EVENT && e.errorCode === "steer_returned")).toHaveLength(1);
      // Matching attemptId emits once; subsequent command_failed must NOT double-emit.
      fakes[0]!.push({
        type: "command_returned",
        input: { commandId: "cmd_steer_ret", attemptId: "cmd_steer_ret" },
        reason: "late_return",
        evidence: "driver",
        retryable: false,
      });
      fakes[0]!.push({
        type: "command_failed",
        commandId: "cmd_steer_ret",
        scope: "input",
        error: { code: "steer_rejected", message: "after return" },
      });
      await vi.advanceTimersByTimeAsync(1);

      fakes[0]!.push({
        type: "turn_completed",
        turnId: "t_cold",
        commandIds: ["cmd_cold"],
        result: { outcome: "completed" },
      });
      await vi.advanceTimersByTimeAsync(10);

      // Warm turn via manager.deliver(): 45ms delivery->turn_started + 60ms -> bot.ttft (105ms) > agent_ttft (60ms).
      manager.deliver("bot_j23", { id: "cmd_warm", text: "turn 2" });
      await vi.advanceTimersByTimeAsync(1);
      clock += 45;
      fakes[0]!.push({ type: "turn_started", turnId: "t_warm", commandIds: ["cmd_warm"] });
      await vi.advanceTimersByTimeAsync(1);
      clock += 60;
      fakes[0]!.push({ type: "assistant_message_delta", turnId: "t_warm", text: "second" });
      await vi.advanceTimersByTimeAsync(1);
      fakes[0]!.push({
        type: "turn_completed",
        turnId: "t_warm",
        commandIds: ["cmd_warm"],
        result: { outcome: "completed" },
      });
      await vi.advanceTimersByTimeAsync(10);

      expect(events).toContainEqual({
        kind: "operation",
        name: BOT_TTFT_EVENT,
        surface: "bot_wake",
        target: "cold",
        outcome: "ok",
        durationMs: 230,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: "daemon.agent_ttft",
        surface: "claude",
        target: "bot_turn",
        outcome: "ok",
        durationMs: 60,
      });
      expect(events).toContainEqual({
        kind: "operation",
        name: BOT_TTFT_EVENT,
        surface: "bot_wake",
        target: "warm",
        outcome: "ok",
        durationMs: 105,
      });
      expect(events.filter((e) => e.name === BOT_STEER_EVENT)).toEqual([
        {
          kind: "operation",
          name: BOT_STEER_EVENT,
          surface: "bot_wake",
          target: "mid_turn",
          outcome: "ok",
          durationMs: 35,
        },
        {
          kind: "operation",
          name: BOT_STEER_EVENT,
          surface: "bot_wake",
          target: "mid_turn",
          outcome: "cancelled",
          errorCode: "steer_returned",
          durationMs: 45,
        },
        {
          kind: "operation",
          name: BOT_STEER_EVENT,
          surface: "bot_wake",
          target: "mid_turn",
          outcome: "cancelled",
          errorCode: "turn_boundary_cancelled",
          durationMs: 20,
        },
        {
          kind: "operation",
          name: BOT_STEER_EVENT,
          surface: "bot_wake",
          target: "mid_turn",
          outcome: "error",
          errorCode: "send_failed",
          durationMs: 15,
        },
        {
          kind: "operation",
          name: BOT_STEER_EVENT,
          surface: "bot_wake",
          target: "mid_turn",
          outcome: "cancelled",
          errorCode: "steer_returned",
          durationMs: 12,
        },
      ]);

      fakes[0]!.end();
      await manager.stopAll();

      // expire_admission on a stalled mid-turn steer emits bot.steer timeout.
      const timeoutFakes: ReturnType<typeof makeFakeSession>[] = [];
      let toClock = 100_000;
      const toManager = new AgentProcessManager({
        driverFor: () => ({ id: "claude" }),
        baseContextFor: (agentId) => ({ agentId, workingDirectory: dir }),
        sessionFactory: () => {
          const fake = makeFakeSession("claude");
          fake.session.send = vi.fn(() => new Promise(() => {})) as never;
          timeoutFakes.push(fake);
          return fake.session as never;
        },
        now: () => toClock,
        tickIntervalMs: 1_000,
        staleThresholdMs: 5_000,
        onOpTelemetry: (ev) => events.push(ev),
      });
      toManager.start();
      toManager.register("bot_j24_timeout", {
        runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
      });
      toManager.deliver("bot_j24_timeout", { id: "cmd_t1", text: "root" });
      await vi.advanceTimersByTimeAsync(10);
      const timeoutFake = timeoutFakes[0]!;
      timeoutFake.push({ type: "session_started", backendSessionId: "bs_to" });
      timeoutFake.push({ type: "turn_started", turnId: "t_to", commandIds: ["cmd_t1"] });
      await vi.advanceTimersByTimeAsync(1);
      toManager.deliver("bot_j24_timeout", { id: "cmd_steer_to", text: "stalled steer" });
      await vi.advanceTimersByTimeAsync(1);
      toClock += 3_000;
      timeoutFake.push({ type: "work_heartbeat", turnId: "t_to" });
      await vi.advanceTimersByTimeAsync(1);
      toClock += 3_000;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events).toContainEqual({
        kind: "operation",
        name: BOT_STEER_EVENT,
        surface: "bot_wake",
        target: "mid_turn",
        outcome: "timeout",
        errorCode: "expire_admission",
        durationMs: 6_000,
      });
      timeoutFake.end();
      await toManager.stopAll();

      // Local clone surface ("local_clone"): pre-warmed idle dwell, cold wake, retry, backend_turn_started, steer.
      vi.setSystemTime(new Date("2026-12-30T00:00:00.000Z"));
      const cloneEvents: DaemonOpEvent[] = [];
      const cloneTurnEnds: Array<{ endReason: string; durationMs: number }> = [];
      let steerMode: "accepted" | "queued" | "refused" | "throw" = "accepted";
      const lastSteerIds: string[] = [];
      const cloneFakes: ReturnType<typeof makeFakeSession>[] = [];
      const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:0" });
      const runtime = new LocalCloneRuntime({
        stateDir: join(dir, "clones"),
        broker,
        idleTimeoutMs: 600_000,
        sendRetryBaseMs: 500,
        ownerDmHttp: { fetchImpl: async () => new Response(null, { status: 404 }) },
        resolveMainAgent: () => ({
          handle: "Maia#6751",
          name: "Maia",
          runnerKey: "rk_test",
          capabilities: ["read"],
          online: true,
          idle: true,
          workingDirectory: dir,
          backendId: "claude",
          hostConfig: {},
        }),
        openSession: async () => {
          vi.advanceTimersByTime(120);
          const fakeClone = makeFakeSession("claude");
          fakeClone.session.send = vi.fn(async (msg: { id?: string; delivery?: string }) => {
            if (msg?.delivery === "steer_only") {
              if (msg.id) lastSteerIds.push(msg.id);
              vi.advanceTimersByTime(25);
              if (steerMode === "refused") return { status: "rejected" as const, reason: "busy" };
              if (steerMode === "throw") throw Object.assign(new Error("429"), { code: "429" });
              return { status: steerMode };
            }
            return { status: "accepted" as const };
          }) as never;
          cloneFakes.push(fakeClone);
          return adaptDaemonSessionForClone(
            { ...fakeClone.session, capabilities: { midTurnDelivery: "steer" } } as never,
            { backendId: "claude" },
          );
        },
        deliverToMain: () => true,
        onCloneTurnEnded: (ev) => cloneTurnEnds.push({ endReason: ev.endReason, durationMs: ev.durationMs }),
        onOpTelemetry: (ev) => cloneEvents.push(ev),
      });
      const created = await runtime.createClone("bot_j23", "J23 telemetry test");
      // Idle dwell of 120s after createClone() must NOT be billed into bot.ttft.
      await vi.advanceTimersByTimeAsync(120_000);
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} start clone` });
      await vi.advanceTimersByTimeAsync(10);
      const fakeClone = cloneFakes[0]!;
      fakeClone.push({ type: "session_started", backendSessionId: "cs_1" });
      fakeClone.push({ type: "turn_started", turnId: "ct1", commandIds: ["c1"] });
      // Non-output events (including backend_turn_started) must NOT prematurely record TTFT.
      fakeClone.push({ type: "backend_turn_started", turnId: "ct1" });
      fakeClone.push({ type: "work_heartbeat", turnId: "ct1" });
      await vi.advanceTimersByTimeAsync(40);
      expect(cloneEvents.filter((e) => e.name === BOT_TTFT_EVENT)).toHaveLength(0);
      fakeClone.push({ type: "assistant_message_delta", turnId: "ct1", text: "delta" });
      await vi.advanceTimersByTimeAsync(1);

      // Steer accepted + late command_returned -> queued + late command_failed -> refused -> numeric error fallback.
      steerMode = "accepted";
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} steer 1` });
      await vi.advanceTimersByTimeAsync(30);
      fakeClone.push({
        type: "command_returned",
        input: { commandId: lastSteerIds[0]!, attemptId: lastSteerIds[0]! },
        reason: "late_clone_return",
      });
      await vi.advanceTimersByTimeAsync(1);

      steerMode = "queued";
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} steer 2` });
      await vi.advanceTimersByTimeAsync(30);
      fakeClone.push({
        type: "command_failed",
        commandId: lastSteerIds[1]!,
        scope: "input",
        error: { code: "steer_dropped", message: "dropped" },
      });
      await vi.advanceTimersByTimeAsync(1);

      steerMode = "refused";
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} steer 3` });
      await vi.advanceTimersByTimeAsync(30);
      steerMode = "throw";
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} steer 4` });
      await vi.advanceTimersByTimeAsync(30);

      // Complete turn 1 -> dirty steer messages launch turn 2 (warm TTFT).
      fakeClone.push({ type: "turn_completed", turnId: "ct1", commandIds: ["c1"], result: { outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(10);
      fakeClone.push({ type: "turn_started", turnId: "ct2", commandIds: ["c2"] });
      await vi.advanceTimersByTimeAsync(55);
      fakeClone.push({ type: "tool_started", turnId: "ct2", callId: "tc1", name: "read" });
      await vi.advanceTimersByTimeAsync(1);
      fakeClone.push({ type: "turn_completed", turnId: "ct2", commandIds: ["c2"], result: { outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(10);

      // Hibernate, then wake on message -> cold TTFT includes 120ms spawn.
      await runtime.hibernateAgentClones("bot_j23");
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} cold wake` });
      await vi.advanceTimersByTimeAsync(150);
      const coldClone = cloneFakes[1]!;
      coldClone.push({ type: "session_started", backendSessionId: "cs_2" });
      coldClone.push({ type: "turn_started", turnId: "ct3", commandIds: ["c3"] });
      await vi.advanceTimersByTimeAsync(45);
      coldClone.push({ type: "assistant_message_delta", turnId: "ct3", text: "cold ok" });
      await vi.advanceTimersByTimeAsync(1);
      coldClone.push({ type: "turn_completed", turnId: "ct3", commandIds: ["c3"], result: { outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(10);

      // Hibernate again -> cold wake fails before output -> retry after backoff must NOT re-bill spawn + backoff.
      await runtime.hibernateAgentClones("bot_j23");
      runtime.sendMessage("bot_j23", { isMain: true }, { threadSeq: null, text: `@${created.handle} fail then ok` });
      await vi.advanceTimersByTimeAsync(150);
      const retryClone = cloneFakes[2]!;
      retryClone.push({ type: "session_started", backendSessionId: "cs_3" });
      retryClone.push({
        type: "turn_completed",
        turnId: "ct4",
        result: { outcome: "failed", error: { message: "err" } },
      });
      await vi.advanceTimersByTimeAsync(600);
      retryClone.push({ type: "turn_started", turnId: "ct5", commandIds: ["c5"] });
      await vi.advanceTimersByTimeAsync(35);
      retryClone.push({ type: "assistant_message_delta", turnId: "ct5", text: "recovered" });
      await vi.advanceTimersByTimeAsync(1);
      retryClone.push({ type: "turn_completed", turnId: "ct5", commandIds: ["c5"], result: { outcome: "completed" } });
      await vi.advanceTimersByTimeAsync(10);

      const cloneTtfts = cloneEvents.filter((e) => e.name === BOT_TTFT_EVENT);
      expect(cloneTtfts.map((e) => [e.surface, e.target, e.outcome])).toEqual([
        ["local_clone", "warm", "ok"],
        ["local_clone", "warm", "ok"],
        ["local_clone", "cold", "ok"],
        ["local_clone", "warm", "ok"],
      ]);
      expect(cloneTtfts[0]!.durationMs).toBeLessThan(5_000);
      expect(cloneTtfts[1]!.durationMs).toBeGreaterThanOrEqual(55);
      expect(cloneTtfts[2]!.durationMs).toBeGreaterThanOrEqual(165);
      expect(cloneTtfts[3]!.durationMs).toBeLessThan(200);
      expect(cloneEvents.filter((e) => e.name === BOT_STEER_EVENT).map((e) => [
        e.surface, e.target, e.outcome, e.errorCode ?? "",
      ])).toEqual([
        ["local_clone", "mid_turn", "ok", ""],
        ["local_clone", "mid_turn", "cancelled", "steer_returned"],
        ["local_clone", "mid_turn", "ok", ""],
        ["local_clone", "mid_turn", "cancelled", "steer_returned"],
        ["local_clone", "mid_turn", "cancelled", "steer_refused"],
        ["local_clone", "mid_turn", "error", "send_failed"],
      ]);

      // Verify clone turn-end durations use monotonic clock (never epoch-scale 86_400_000ms).
      const completedTurnEnds = cloneTurnEnds.filter((e) => e.endReason === "completed_no_usage");
      expect(completedTurnEnds).toHaveLength(4);
      for (const end of completedTurnEnds) {
        expect(end.durationMs).toBeGreaterThanOrEqual(30);
        expect(end.durationMs).toBeLessThan(5_000);
      }
      for (const end of cloneTurnEnds) {
        expect(end.durationMs).toBeGreaterThanOrEqual(0);
        expect(end.durationMs).toBeLessThan(5_000);
      }

      // Direct emitBotTtft / emitBotSteer calls guard non-finite durations to 0.
      const nonFiniteEvents: DaemonOpEvent[] = [];
      emitBotTtft((ev) => nonFiniteEvents.push(ev), "bot_wake", "warm", Number.NaN);
      emitBotSteer((ev) => nonFiniteEvents.push(ev), "bot_wake", "ok", Number.POSITIVE_INFINITY);
      expect(nonFiniteEvents.map((e) => e.durationMs)).toEqual([0, 0]);

      // Verify every emitted bot.ttft / bot.steer event passes 0-PII allowlist with zero workbench naming.
      const allJ23J24 = [...events, ...cloneEvents].filter(
        (e) => e.name === BOT_TTFT_EVENT || e.name === BOT_STEER_EVENT,
      );
      expect(allJ23J24.length).toBeGreaterThanOrEqual(12);
      for (const ev of allJ23J24) {
        expect(JSON.stringify(ev)).not.toContain("workbench");
        expect(parseAnalyticsEvent(ev, { actorId: "u_owner", clientType: "daemon", platform: "macos" })).not.toBeNull();
      }

      for (const f of cloneFakes) f.end();
      await runtime.closeAll();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
