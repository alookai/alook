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

  it("emits daemon.work_ttft with TTFT and cloud/local origin from WorkThreadManager", async () => {
    let clock = 5_000;
    const events: DaemonOpEvent[] = [];
    const fake = makeFakeSession("codex-cli");
    const wt = new WorkThreadManager({
      sendFrame: () => {},
      openSession: async () => ({ ok: true as const, session: fake.session as never }),
      now: () => clock,
      onOpTelemetry: (ev) => events.push(ev),
    });

    const cmdPromise = wt.handleCommand({
      type: "work:send",
      channelId: "ch_w1",
      turnId: "turn_1",
      cwd: null,
      runtime: "codex-cli",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "hello",
    });
    await new Promise((r) => setTimeout(r, 15));
    clock += 180;
    fake.push({ type: "assistant_message_delta", text: "ok" });
    await new Promise((r) => setTimeout(r, 15));
    clock += 200;
    fake.push({ type: "turn_completed", turnId: "turn_1", commandIds: ["turn_1"], result: { outcome: "completed" } });
    await cmdPromise;
    await new Promise((r) => setTimeout(r, 15));

    expect(events).toContainEqual({
      kind: "operation",
      name: "daemon.work_ttft",
      surface: "codex-cli",
      target: "cloud",
      outcome: "ok",
      durationMs: 180,
    });
    await wt.closeAll();
  });

  it("emits PII block and plugin timeout/error telemetry from PiiStore", async () => {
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
      expect(seen).toEqual([{ outcome: "blocked" }, { outcome: "blocked" }]);
      await store.close();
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
