import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { LocalCloneRuntime } from "../clones/runtime.js";
import { createDaemonLocalCloneRuntime } from "../clones/daemon-runtime.js";
import { FakeCloneDaemonSession } from "../test-utils/clone-test-session.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
import { createDaemon } from "../daemon/create-daemon.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import type { WebSocketLike } from "../server/ws-control-channel.js";
import type { DaemonOpEvent } from "./op-telemetry-buffer.js";

class MockSocket extends EventEmitter implements WebSocketLike {
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  ping() {}
  close() {}
  terminate() {}
}

const cleanupDirs: string[] = [];
function makeTmp(prefix = "alook-rt-clone-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function assertAllValid0Pii(events: readonly DaemonOpEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  for (const ev of events) {
    const parsed = parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "macos" });
    expect(parsed, `invalid analytics event: ${JSON.stringify(ev)}`).not.toBeNull();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  while (cleanupDirs.length > 0) {
    const d = cleanupDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

describe("daemon runtime, clone, and account-login wiring telemetry", () => {
  it("P1-2 & P1-3: preserves spawnStage, sanitized exits, and allowlisted clone errors", async () => {
    const dir = makeTmp("alook-teardown-clone-");
    const events: DaemonOpEvent[] = [];
    const ends: Array<(res: unknown) => void> = [];
    const pushes: Array<(ev: Record<string, unknown>) => void> = [];

    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "claude" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: dir }),
      sessionFactory: () => {
        const queue: Record<string, unknown>[] = [];
        let notify: (() => void) | null = null;
        let closed = false;
        let seq = 1;
        let resolveClosed!: (res: unknown) => void;
        const closedPromise = new Promise((r) => { resolveClosed = r; });
        const push = (ev: Record<string, unknown>) => {
          queue.push({ ...ev, sessionInstanceId: "s1", sequence: seq++ });
          notify?.();
          notify = null;
        };
        const end = (res: unknown) => {
          closed = true;
          resolveClosed(res);
          notify?.();
          notify = null;
        };
        pushes.push(push);
        ends.push(end);
        return {
          backendId: "claude",
          sessionInstanceId: "s1",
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
          stop: vi.fn(async () => {
            end({ outcome: "completed", requested: true, exitCode: 0, signal: null, cleanup: { status: "released" } });
            return { status: "stopped" as const };
          }),
        } as never;
      },
      onOpTelemetry: (e) => events.push(e),
    });

    manager.register("bot_sig", {
      runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
    });
    manager.deliver("bot_sig", { id: "c1", text: "hi" });
    await vi.waitFor(() => expect(pushes).toHaveLength(1));
    pushes[0]!({ type: "session_started", backendSessionId: "b1" });
    pushes[0]!({ type: "turn_started", turnId: "t1", commandIds: ["c1"] });
    await new Promise((r) => setTimeout(r, 10));
    ends[0]!({
      outcome: "crashed",
      requested: false,
      exitCode: null,
      signal: "SIGKILL",
      cleanup: { status: "released" },
    });
    await vi.waitFor(() => expect(events.some((e) => e.errorCode === "signal_sigkill")).toBe(true));

    // P0-2: spawnStage is preserved on enoent/eacces instead of collapsing to bare enoent
    const stageEvents: DaemonOpEvent[] = [];
    const stageMgr = new AgentProcessManager({
      driverFor: () => ({ id: "claude" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: dir }),
      sessionFactory: () => {
        let resolveStageClosed!: (res: unknown) => void;
        const stageClosed = new Promise((r) => { resolveStageClosed = r; });
        return {
          backendId: "claude",
          sessionInstanceId: "s_stage",
          events: { async *[Symbol.asyncIterator]() {} },
          closed: stageClosed,
          snapshot: () => ({ state: "closed", diagnostics: { deliveryPhase: "idle" } }),
          start: vi.fn(async () => ({
            status: "rejected" as const,
            reason: "runtime_unavailable" as const,
            error: {
              category: "process" as const,
              code: "enoent",
              message: "powershell missing",
              details: { spawnStage: "supervisor_powershell", errno: "ENOENT" },
            },
          })),
          send: vi.fn(async () => ({ status: "rejected" as const })),
          interrupt: vi.fn(async () => ({ status: "rejected" as const })),
          stop: vi.fn(async () => {
            resolveStageClosed({
              outcome: "completed", requested: true, exitCode: 0, signal: null, cleanup: { status: "released" },
            });
            return { status: "stopped" as const };
          }),
        } as never;
      },
      onOpTelemetry: (e) => stageEvents.push(e),
    });
    stageMgr.register("bot_stage", {
      runtimeConfig: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" } },
    });
    stageMgr.deliver("bot_stage", { id: "c_stage", text: "hi" });
    await vi.waitFor(() => {
      expect(stageEvents).toContainEqual(expect.objectContaining({
        name: "daemon.agent_turn",
        errorCode: "spawn.supervisor_powershell.enoent",
      }));
    });
    await stageMgr.stopAll();

    // Local clone openSession terminal failure -> daemon.agent_turn target="clone_spawn"
    const cloneEvents: DaemonOpEvent[] = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:0" });
    const cloneRuntime = new LocalCloneRuntime({
      stateDir: path.join(dir, "clones"),
      broker,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        runnerKey: "rk",
        capabilities: ["read"],
        online: true,
        idle: true,
        workingDirectory: dir,
        backendId: "codex-cli",
        hostConfig: {},
      }),
      openSession: async () => {
        throw Object.assign(new Error("codex not installed"), { code: "not_installed" });
      },
      deliverToMain: () => true,
      onOpTelemetry: (e) => cloneEvents.push(e),
    });
    await expect(cloneRuntime.createClone("bot_sig", "spawn fail")).rejects.toThrow("codex not installed");
    expect(cloneEvents).toContainEqual(expect.objectContaining({
      name: "daemon.agent_turn",
      surface: "codex-cli",
      target: "clone_spawn",
      outcome: "error",
      errorCode: "not_installed",
    }));

    // Local clone mid-turn session_closed, stuck_turn, and turn_failed allowlist sanitization
    const cloneTurnEnds: Array<{ endReason: string; errorCode?: string }> = [];
    const cloneSessions: FakeCloneDaemonSession[] = [];
    const cloneRuntime2 = new LocalCloneRuntime({
      stateDir: path.join(dir, "clones2"),
      broker,
      stuckTurnTimeoutMs: 40,
      resolveMainAgent: () => ({
        handle: "Maia#6751",
        name: "Maia",
        runnerKey: "rk",
        capabilities: ["read"],
        online: true,
        idle: true,
        workingDirectory: dir,
        backendId: "claude",
        hostConfig: {},
      }),
      openSession: async () => {
        const s = new FakeCloneDaemonSession({ backend: "claude" });
        cloneSessions.push(s);
        return s.asDaemonSession();
      },
      deliverToMain: () => true,
      onCloneTurnEnded: (ev) => cloneTurnEnds.push({ endReason: ev.endReason, errorCode: ev.errorCode }),
      onOpTelemetry: (e) => cloneEvents.push(e),
    });
    const c1 = await cloneRuntime2.createClone("bot_sig", "close while busy");
    cloneRuntime2.sendMessage("bot_sig", { isMain: true }, { threadSeq: null, text: `@${c1.handle} go` });
    await vi.waitFor(() => expect(cloneSessions[0]?.sent).toHaveLength(1));
    cloneSessions[0]!.emit({ type: "session_started", sessionId: "ext_1" });
    cloneSessions[0]!.emit({ type: "turn_started" });
    cloneSessions[0]!.finishClosed({
      outcome: "crashed",
      requested: false,
      exitCode: null,
      signal: "SIGTERM",
      cleanup: { status: "released" },
    });
    await vi.waitFor(() => expect(cloneTurnEnds).toContainEqual({
      endReason: "abnormal_exit", errorCode: "signal_sigterm",
    }));

    const c2 = await cloneRuntime2.createClone("bot_sig", "stuck turn");
    cloneRuntime2.pullInbox("bot_sig", { isMain: true });
    cloneRuntime2.sendMessage("bot_sig", { isMain: true }, {
      threadSeq: null,
      text: `@${c2.handle} hang`,
    });
    await vi.waitFor(() => expect(cloneSessions[1]?.sent).toHaveLength(1));
    cloneSessions[1]!.emit({ type: "session_started", sessionId: "ext_2" });
    cloneSessions[1]!.emit({ type: "turn_started" });
    await vi.waitFor(() => expect(cloneTurnEnds).toContainEqual({
      endReason: "stall_timeout", errorCode: "stuck_turn",
    }));

    const c3 = await cloneRuntime2.createClone("bot_sig", "turn fail codes");
    cloneRuntime2.pullInbox("bot_sig", { isMain: true });
    cloneRuntime2.sendMessage("bot_sig", { isMain: true }, {
      threadSeq: null,
      text: `@${c3.handle} fail1`,
    });
    await vi.waitFor(() => expect(cloneSessions[2]?.sent).toHaveLength(1));
    cloneSessions[2]!.emit({ type: "session_started", sessionId: "ext_3" });
    const turnFailCases: Array<[string, string, string]> = [
      ["ERR_UNALLOWLISTED_CUSTOM", "secret error", "errored"],
      ["429", "http 429", "errored"],
      ["claude.rate_limited", "provider rate limit", "claude.rate_limited"],
    ];
    for (let i = 0; i < turnFailCases.length; i += 1) {
      const [code, reason, expected] = turnFailCases[i]!;
      cloneTurnEnds.length = 0;
      if (i > 0) {
        cloneRuntime2.pullInbox("bot_sig", { isMain: true });
        cloneRuntime2.sendMessage("bot_sig", { isMain: true }, {
          threadSeq: null,
          text: `@${c3.handle} fail${i}`,
        });
        await vi.waitFor(() => expect(cloneSessions[2]!.sent.length).toBe(i + 1));
      }
      cloneSessions[2]!.emit({ type: "turn_started" });
      cloneSessions[2]!.emit({ type: "turn_failed", reason, code });
      await vi.waitFor(() => expect(cloneTurnEnds).toContainEqual({
        endReason: "errored", errorCode: expected,
      }));
    }

    await cloneRuntime2.closeAll();
    await manager.stopAll();
    assertAllValid0Pii([...events, ...stageEvents, ...cloneEvents]);
  });

  it("P1-3: wires AccountLoginManager onOpTelemetry through real createDaemon", async () => {
    const dir = makeTmp("alook-login-wire-");
    const emptyBin = path.join(dir, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    vi.stubEnv("PATH", emptyBin);
    vi.stubEnv("Path", emptyBin);
    const sockets: MockSocket[] = [];
    const daemon = await createDaemon({
      machineId: "cm_login_wire",
      machineKey: "cmk_login_wire",
      serverUrl: "http://127.0.0.1:1",
      analyticsServerUrl: "",
      serverWsUrl: "ws://127.0.0.1:1",
      workingDirectoryBase: dir,
      daemonDir: dir,
      daemonDataDir: dir,
      accountsDir: path.join(dir, "accounts"),
      capabilities: [],
      runtimeReport: [],
      driverFor: () => ({ id: "claude" } as never),
      webSocketFactory: () => {
        const s = new MockSocket();
        sockets.push(s);
        return s;
      },
      sessionFactory: () => ({} as never),
      localBridgePath: resolveLocalBridgePath({ daemonDataDir: dir })!,
    });

    const sock = sockets[0]!;
    sock.emit("open");
    sock.emit("message", JSON.stringify({
      type: "accounts:manage",
      requestId: "req_login_wire_1",
      operation: { type: "login_start", poolId: "devin", label: "Work" },
    }));
    await vi.waitFor(() => {
      const frames = sock.sent.map((raw) => JSON.parse(raw) as { type?: string; requestId?: string });
      expect(frames.some((f) => f.type === "accounts_result" && f.requestId === "req_login_wire_1")).toBe(true);
    });

    await daemon.stop();
    const flushedEvents = sock.sent
      .map((raw) => JSON.parse(raw) as { type?: string; analyticsEvents?: DaemonOpEvent[] })
      .filter((f) => f.type === "machine_telemetry")
      .flatMap((f) => f.analyticsEvents ?? []);
    expect(flushedEvents).toContainEqual(expect.objectContaining({
      name: "daemon.account_login",
      surface: "devin",
      target: "oauth",
      outcome: "error",
      errorCode: "login_start_failed",
    }));
    assertAllValid0Pii(flushedEvents);
  });

  it("emits 0-PII daemon.clone_lifecycle error telemetry on create, delete, and restore rejections", async () => {
    const stateDir = makeTmp("alook-clone-lifecycle-tel-");
    const mainDir = makeTmp("alook-clone-lifecycle-main-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: "http://127.0.0.1:9",
      voucherDir: makeTmp("alook-clone-lifecycle-vch-"),
    });
    const events: DaemonOpEvent[] = [];
    let failSpawn = false;
    const runtime = new LocalCloneRuntime({
      stateDir,
      broker,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      storeOptions: { maxClonesPerAgent: 1 },
      resolveMainAgent: () => ({
        handle: "Main#1234",
        name: "Main",
        runnerKey: "rk_test",
        online: true,
        workingDirectory: mainDir,
      }),
      openSession: async () => {
        if (failSpawn) throw new Error("unexpected secret path /Users/alice/private");
        return new FakeCloneDaemonSession().asDaemonSession();
      },
      deliverToMain: () => {},
      onOpTelemetry: (ev) => events.push(ev),
    });

    const mkLife = (target: string, errorCode: string) => ({
      kind: "operation", name: "daemon.clone_lifecycle", surface: "clone_ctl", target, outcome: "error", errorCode,
    });

    try {
      // create: purpose_required
      await expect(runtime.createClone("bot_1", "   ")).rejects.toThrow();
      // create: unexpected non-LocalClonesError collapses to "unknown" (0-PII)
      failSpawn = true;
      await expect(runtime.createClone("bot_1", "failing spawn")).rejects.toThrow();
      failSpawn = false;
      // create: succeed 1st, then hit clone_limit_reached on 2nd
      const c1 = await runtime.createClone("bot_1", "first worker");
      await expect(runtime.createClone("bot_1", "second worker")).rejects.toThrow();
      // restore: clone_already_active & clone_not_found
      await expect(runtime.recoverClone("bot_1", c1.handle)).rejects.toThrow();
      await expect(runtime.recoverClone("bot_1", "Missing#9999")).rejects.toThrow();
      // delete: invalid_handle & clone_not_found
      await expect(runtime.deleteClone("bot_1", "   ")).rejects.toThrow();
      await expect(runtime.deleteClone("bot_1", "Missing#9999")).rejects.toThrow();

      const lifecycle = events.filter((e) => e.name === "daemon.clone_lifecycle");
      expect(lifecycle).toEqual([
        mkLife("create", "purpose_required"),
        mkLife("create", "unknown"),
        mkLife("create", "clone_limit_reached"),
        mkLife("restore", "clone_already_active"),
        mkLife("restore", "clone_not_found"),
        mkLife("delete", "invalid_handle"),
        mkLife("delete", "clone_not_found"),
      ]);
      assertAllValid0Pii(lifecycle);
    } finally {
      await runtime.closeAll();
    }

    // Verify production factory createDaemonLocalCloneRuntime wires onOpTelemetry into LocalCloneRuntime
    const factoryEvents: DaemonOpEvent[] = [];
    const wired = createDaemonLocalCloneRuntime({
      stateRootDir: makeTmp("alook-clone-factory-tel-"),
      broker,
      capabilities: [],
      agentCliPath: undefined,
      workdirFor: () => mainDir,
      daemonSessionFactory: async () => new FakeCloneDaemonSession().asDaemonSession(),
      getBot: () => ({ name: "Main", discriminator: "1234", runtime: "codex-cli" } as never),
      getEnrolledKey: () => "rk_test",
      deliverLocalMessage: async () => true,
      getManager: () => null,
      onOpTelemetry: (ev) => factoryEvents.push(ev),
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    });
    try {
      await expect(wired.runtime.createClone("bot_1", "   ")).rejects.toThrow();
      await expect(wired.runtime.deleteClone("bot_1", "Missing#9999")).rejects.toThrow();
      expect(factoryEvents).toEqual([
        mkLife("create", "purpose_required"),
        mkLife("delete", "clone_not_found"),
      ]);
      assertAllValid0Pii(factoryEvents);
    } finally {
      await wired.runtime.closeAll();
    }
  });
});
