import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRuntimeConfig } from "@alook/shared";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { AGENT_CLI_MISSING_CODE, AGENT_CLI_MISSING_MESSAGE } from "../discovery.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { AgentProcessManager, type DaemonAgentSession, type DeliveryBatchPreparer } from "./manager-runtime.js";
import { createDaemonManagerOptions } from "../daemon/daemon-manager-wiring.js";
import { createDaemonLocalCloneRuntime } from "../clones/daemon-runtime.js";
import { createDaemon } from "../daemon/create-daemon.js";
import { CredentialBroker } from "../credentials/credential-proxy.js";
import { FakeSocket, fakeSession, stubLogger } from "../test-utils/daemon-test-harness.js";

const tmpDirs: string[] = [];
function mkTmp(prefix = "cli-heal-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writeSlot(managedRoot: string, version: string): string {
  const entry = path.join(managedRoot, "slots", version, "dist", "cli", "index.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "#!/usr/bin/env node\n", { mode: 0o755 });
  return entry;
}

function makeWarmSession(id: string) {
  const sent: Array<{ id: string; text: string }> = [];
  const s = fakeSession({
    sessionInstanceId: id,
    immediateStart: true,
    emitOnImmediateStart: true,
    establish: true,
    closeOnStop: true,
    onSend: (msg) => { sent.push(msg); },
  });
  const sendSpy = vi.spyOn(s, "send");
  return { session: s as unknown as DaemonAgentSession, raw: s, sent, sendSpy };
}

describe("warm-session missing agentCliPath self-heal & fail-fast", () => {
  it("aborts warm wake without calling session.send when CLI disappears and recovers when a slot appears", async () => {
    const root = mkTmp();
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);

    const npxCli = path.join(
      root, ".npm", "_npx", "cache1", "node_modules", "@alook", "daemon", "dist", "cli", "index.js",
    );
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n", { mode: 0o755 });

    const workdir = path.join(root, "bot-ws");
    const stateDir = path.join(workdir, ".alook");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "proxy-config.json"),
      JSON.stringify({ proxyUrl: "http://127.0.0.1:9", tokenFile: "/tmp/v" }),
    );

    const warm = makeWarmSession("warm-1");
    const auditErrors: Array<{ code: string; message: string }> = [];
    const runtimeErrors: Array<{ code: string; message: string }> = [];
    const droppedUnreads: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
    const healedPaths: string[] = [];

    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: workdir,
        agentCliPath: npxCli,
        onAgentCliPathHealed: (nextPath) => { healedPaths.push(nextPath); },
      }),
      sessionSupportsBatchPreparation: true,
      prepareUnreadDelivery: async (_agentId, msg) => ({ kind: "deliver", text: msg.text, includeWakeFooter: false }),
      sessionFactory: () => warm.session,
      onBotAuditEvent: (_agentId, event) => {
        if (event.kind === "error") auditErrors.push({ code: event.payload.code, message: event.payload.message });
      },
      onRuntimeError: (info) => {
        runtimeErrors.push({ code: info.code, message: info.message });
      },
      onUnreadDropped: (agentId, launchId, retryable) => {
        droppedUnreads.push({ agentId, launchId, retryable });
      },
    });

    manager.register("bot_1");
    manager.deliver("bot_1", { id: "init_1", text: "boot" });
    await vi.waitFor(() => expect(manager.snapshot().agents["bot_1"]?.execution.lease.state).toBe("active"));
    await warm.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => expect(manager.agentActivity("bot_1")).toBe("idle"));

    // Evict _npx directory while the warm session is still alive in memory.
    fs.rmSync(path.join(root, ".npm"), { recursive: true, force: true });

    // Deliver a warm wake (unread): MUST abort before session.send and surface agent_cli_missing!
    manager.deliver("bot_1", {
      id: "wake_missing_1",
      text: "hello?",
      includeWakeFooter: true,
      unreadLaunchId: "launch_missing_1",
    });
    await vi.waitFor(() => expect(runtimeErrors).toHaveLength(1));
    expect(warm.sendSpy).not.toHaveBeenCalled();
    expect(auditErrors).toEqual([{ code: AGENT_CLI_MISSING_CODE, message: AGENT_CLI_MISSING_MESSAGE }]);
    expect(runtimeErrors).toEqual([{ code: AGENT_CLI_MISSING_CODE, message: AGENT_CLI_MISSING_MESSAGE }]);
    expect(droppedUnreads).toEqual([{ agentId: "bot_1", launchId: "launch_missing_1", retryable: false }]);
    expect(manager.agentActivity("bot_1")).toBe("idle");

    // Non-poisoning recovery: slot appears -> next warm wake heals, refreshes shim, and calls session.send.
    const slotCli = writeSlot(managedRoot, "27.1.101");
    manager.deliver("bot_1", { id: "wake_healed_2", text: "back online" });
    await vi.waitFor(() => expect(warm.sendSpy).toHaveBeenCalledTimes(1));
    expect(healedPaths).toEqual([slotCli]);
    const refreshedShim = fs.readFileSync(
      path.join(stateDir, "bin", process.platform === "win32" ? "alook.cmd" : "alook"),
      "utf8",
    );
    expect(refreshedShim).toContain(slotCli);
    expect(refreshedShim).toContain("ALOOK_PROXY_CONFIG=");

    await manager.stopAll();
  });

  it("aborts queued warm batch in prepareDeliveryBatch without waking LLM when CLI disappears mid-turn", async () => {
    const root = mkTmp();
    const managedRoot = path.join(root, "managed-empty");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    const workdir = path.join(root, "bot-ws");
    fs.mkdirSync(workdir, { recursive: true });

    const warm = makeWarmSession("warm-q");
    let capturedBatchPreparer: DeliveryBatchPreparer | undefined;
    const runtimeErrors: string[] = [];

    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: workdir, agentCliPath: npxCli }),
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ prepareDeliveryBatch }) => {
        capturedBatchPreparer = prepareDeliveryBatch;
        return warm.session;
      },
      onRuntimeError: (info) => { runtimeErrors.push(info.code); },
    });

    manager.register("bot_q");
    manager.deliver("bot_q", { id: "m0", text: "init" });
    await vi.waitFor(() => expect(manager.snapshot().agents["bot_q"]?.execution.lease.state).toBe("active"));
    await warm.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => expect(manager.agentActivity("bot_q")).toBe("idle"));
    expect(capturedBatchPreparer).toBeDefined();

    // Healthy dequeue passes through untouched when !hasUnreadPreparer.
    const healthy = await capturedBatchPreparer!([{ id: "m_ok", kind: "user", text: "ok" }], { delivery: "prompt" });
    expect(healthy).toHaveLength(1);

    // Delete CLI before queued dequeue runs prepareDeliveryBatch.
    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    const prepared = await capturedBatchPreparer!(
      [{ id: "m_queued", kind: "user", text: "next" }],
      { delivery: "prompt" },
    );
    expect(prepared).toEqual([]);
    expect(runtimeErrors).toEqual([AGENT_CLI_MISSING_CODE]);

    await manager.stopAll();
  });

  it("heals cold launch via ctx.onAgentCliPathHealed and refreshes each warm bot workspace independently", async () => {
    const root = mkTmp();
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    const wsA = path.join(root, "ws-a");
    const wsB = path.join(root, "ws-b");
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });

    const warmA = makeWarmSession("warm-a");
    const warmB = makeWarmSession("warm-b");
    const coldHealed: string[] = [];
    let liveCli = npxCli;

    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: agentId === "bot_a" ? wsA : wsB,
        agentCliPath: liveCli,
        onAgentCliPathHealed: (next) => {
          liveCli = next;
          coldHealed.push(next);
        },
      }),
      sessionFactory: ({ agentId, ctx }) => {
        if (agentId === "bot_cold") {
          ctx.onAgentCliPathHealed?.("/cold/healed.js");
          return makeWarmSession("warm-cold").session;
        }
        return agentId === "bot_a" ? warmA.session : warmB.session;
      },
    });

    manager.register("bot_a");
    manager.register("bot_b");
    manager.deliver("bot_a", { id: "a0", text: "boot" });
    manager.deliver("bot_b", { id: "b0", text: "boot" });
    await vi.waitFor(() => {
      expect(manager.snapshot().agents["bot_a"]?.execution.lease.state).toBe("active");
      expect(manager.snapshot().agents["bot_b"]?.execution.lease.state).toBe("active");
    });
    await warmA.raw.fire("runtime_event", { kind: "turn_end" });
    await warmB.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => {
      expect(manager.agentActivity("bot_a")).toBe("idle");
      expect(manager.agentActivity("bot_b")).toBe("idle");
    });

    // Evict _npx and add a managed slot; bot_a heals first, then bot_b MUST also refresh its own workspace shim.
    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    const slotCli = writeSlot(managedRoot, "27.1.101");

    manager.deliver("bot_a", { id: "a1", text: "wake a" });
    await vi.waitFor(() => expect(warmA.sendSpy).toHaveBeenCalledTimes(1));
    manager.deliver("bot_b", { id: "b1", text: "wake b" });
    await vi.waitFor(() => expect(warmB.sendSpy).toHaveBeenCalledTimes(1));

    const shimName = process.platform === "win32" ? "alook.cmd" : "alook";
    expect(fs.readFileSync(path.join(wsA, ".alook", "bin", shimName), "utf8")).toContain(slotCli);
    expect(fs.readFileSync(path.join(wsB, ".alook", "bin", shimName), "utf8")).toContain(slotCli);

    // Cold launch ctx.onAgentCliPathHealed updates state and propagates to base callback.
    manager.register("bot_cold");
    manager.deliver("bot_cold", { id: "c0", text: "cold" });
    await vi.waitFor(() => expect(coldHealed).toContain("/cold/healed.js"));

    await manager.stopAll();
  });

  it("fails closed when workspace .alook dir is a symlink during warm self-heal", async () => {
    const root = mkTmp();
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);
    writeSlot(managedRoot, "27.1.101");

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    const workdir = path.join(root, "bot-ws");
    const targetDir = path.join(root, "outside");
    fs.mkdirSync(workdir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(
      targetDir,
      path.join(workdir, ".alook"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const warm = makeWarmSession("warm-sym");
    const runtimeErrors: string[] = [];
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: workdir, agentCliPath: npxCli }),
      sessionFactory: () => warm.session,
      onRuntimeError: (info) => { runtimeErrors.push(info.code); },
    });

    manager.register("bot_sym");
    manager.deliver("bot_sym", { id: "s0", text: "init" });
    await vi.waitFor(() => expect(manager.snapshot().agents["bot_sym"]?.execution.lease.state).toBe("active"));
    await warm.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => expect(manager.agentActivity("bot_sym")).toBe("idle"));

    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    manager.deliver("bot_sym", { id: "s1", text: "wake" });
    await vi.waitFor(() => expect(runtimeErrors).toEqual([AGENT_CLI_MISSING_CODE]));
    expect(warm.sendSpy).not.toHaveBeenCalled();

    await manager.stopAll();
  });

  it("propagates live healed agentCliPath through createDaemon, daemon-manager-wiring, and local clones", async () => {
    const cliDir = mkTmp("live-cli-");
    const initialCli = path.join(cliDir, "initial.js");
    const healedSlotCli = path.join(cliDir, "slot.js");
    const healedCloneCli = path.join(cliDir, "clone.js");
    for (const p of [initialCli, healedSlotCli, healedCloneCli]) fs.writeFileSync(p, "#!/usr/bin/env node\n");

    let liveCli = initialCli;
    const healed = (next: string) => { liveCli = next; };
    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: () => ({ id: "codex-cli" }) as never, capabilities: ["read"] },
      resolvedCliPath: () => liveCli,
      onAgentCliPathHealed: healed,
      workdirFor: () => mkTmp(),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: mkTmp() }),
      proxyUrl: "http://127.0.0.1:1",
      channel: {} as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      telemetry: {} as never,
      botSync: { getEnrolledKey: () => "rk_1", getBot: () => ({ name: "Maia", discriminator: "6751" }) } as never,
      selfSleepScheduler: null,
      diagnosticTrace: { source: null },
      sessionFactory: vi.fn() as never,
      prepareUnreadDelivery: vi.fn() as never,
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      log: stubLogger(),
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => null,
    });
    const baseCtx1 = managerOpts.baseContextFor("bot_1");
    expect(baseCtx1.agentCliPath).toBe(initialCli);
    baseCtx1.onAgentCliPathHealed?.(healedSlotCli);
    expect(managerOpts.baseContextFor("bot_1").agentCliPath).toBe(healedSlotCli);

    // Local clones read the same live getter and propagate heals.
    const seenCloneCli: Array<string | undefined> = [];
    const mainDir = mkTmp("clone-main-");
    const cloneRt = createDaemonLocalCloneRuntime({
      stateRootDir: mkTmp("clone-state-"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: mkTmp() }),
      capabilities: ["read"],
      agentCliPath: () => liveCli,
      onAgentCliPathHealed: healed,
      workdirFor: () => mainDir,
      daemonSessionFactory: ({ ctx }) => {
        seenCloneCli.push(ctx.agentCliPath);
        ctx.onAgentCliPathHealed?.(healedCloneCli);
        return makeWarmSession("clone-1").session;
      },
      getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "codex-cli" }),
      getEnrolledKey: () => "rk_1",
      deliverLocalMessage: async () => true,
      getManager: () => null,
      log: stubLogger(),
    });
    const created = await cloneRt.runtime.createClone("bot_1", "test");
    await cloneRt.runtime.sendMessage("bot_1", { isMain: true }, { threadSeq: null, text: `@${created.handle} hi` });
    await vi.waitFor(() => expect(seenCloneCli).toEqual([healedSlotCli]));
    expect(liveCli).toBe(healedCloneCli);
    await cloneRt.runtime.closeAll();

    // End-to-end createDaemon preserves missing agentCliPath at startup and updates liveAgentCliPath on heal.
    const root = mkTmp("daemon-e2e-");
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);
    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");

    const seenDaemonCli: Array<string | undefined> = [];
    let sock!: FakeSocket;
    const jsonResp = (body: unknown) => new Response(
      JSON.stringify(body),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/bots")) {
        return jsonResp({
          bots: [{ id: "bot_d", name: "Maia", discriminator: "6751", runtime: "codex-cli", isActive: true }],
        });
      }
      if (url.includes("/enroll")) return jsonResp({ runnerKey: "rk_d" });
      if (url.includes("/follow")) return jsonResp({ follows: {} });
      return jsonResp({ messages: [], hasMore: false });
    });

    const daemon = await createDaemon({
      machineKey: "cmk_test",
      serverUrl: "http://127.0.0.1:9999",
      serverWsUrl: "ws://127.0.0.1:9999",
      workingDirectoryBase: root,
      agentCliPath: npxCli,
      daemonVersion: "27.1.101",
      capabilities: ["read"],
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      driverFor: () => ({ id: "codex-cli" }) as never,
      webSocketFactory: (url, headers) => {
        sock = new FakeSocket(url, headers);
        return sock;
      },
      sessionFactory: ({ ctx }) => {
        seenDaemonCli.push(ctx.agentCliPath);
        ctx.onAgentCliPathHealed?.("/healed/daemon/index.js");
        ctx.onAgentCliPathHealed?.("/healed/daemon/index.js");
        return makeWarmSession("daemon-1").session;
      },
      logger: stubLogger(),
    });
    try {
      sock.emit("open");
      await vi.waitFor(() => expect(sock.frames().some((f) => f.type === "ready")).toBe(true));
      sock.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_d",
        launchId: "ld_1",
        prompt: "hello",
        config: makeRuntimeConfig({ runtime: "codex-cli" }),
      }));
      await vi.waitFor(() => expect(seenDaemonCli).toEqual([npxCli]));
    } finally {
      await daemon.stop();
      fetchMock.mockRestore();
    }
  });

  it("aborts warm wake on refreshWorkspaceCliLink failure without poisoning agentCliPath, then recovers", async () => {
    const root = mkTmp();
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);
    const slotCli = writeSlot(managedRoot, "27.1.101");

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    const workdir = path.join(root, "bot-ws");
    fs.mkdirSync(workdir, { recursive: true });

    const warm = makeWarmSession("warm-norefresh");
    const runtimeErrors: string[] = [];
    const healedPaths: string[] = [];
    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: workdir,
        agentCliPath: npxCli,
        onAgentCliPathHealed: (next) => { healedPaths.push(next); },
      }),
      sessionFactory: () => warm.session,
      onRuntimeError: (info) => { runtimeErrors.push(info.code); },
    });

    manager.register("bot_nr");
    manager.deliver("bot_nr", { id: "nr0", text: "init" });
    await vi.waitFor(() => expect(manager.snapshot().agents["bot_nr"]?.execution.lease.state).toBe("active"));
    await warm.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => expect(manager.agentActivity("bot_nr")).toBe("idle"));

    // Evict _npx AND remove workdir so refreshWorkspaceCliLink returns false (not throwing).
    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });

    manager.deliver("bot_nr", { id: "nr1", text: "wake-blocked" });
    await vi.waitFor(() => expect(runtimeErrors).toEqual([AGENT_CLI_MISSING_CODE]));
    expect(warm.sendSpy).not.toHaveBeenCalled();
    expect(healedPaths).toEqual([]);

    // Restore workdir -> next wake heals, refreshes shim, and calls session.send (non-poisoned!).
    fs.mkdirSync(workdir, { recursive: true });
    manager.deliver("bot_nr", { id: "nr2", text: "wake-recovered" });
    await vi.waitFor(() => expect(warm.sendSpy).toHaveBeenCalledTimes(1));
    expect(healedPaths).toEqual([slotCli]);
    const shimName = process.platform === "win32" ? "alook.cmd" : "alook";
    expect(fs.readFileSync(path.join(workdir, ".alook", "bin", shimName), "utf8")).toContain(slotCli);
    await manager.stopAll();
  });

  it("guards warm-idle local clones, discards stale preopens, and preserves resumed clone sessionId", async () => {
    const root = mkTmp("clone-guard-");
    const managedRoot = path.join(root, "managed");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    let liveCli: string | undefined = npxCli;
    const healed: string[] = [];
    const onHealed = (next: string) => {
      liveCli = next;
      healed.push(next);
    };
    const mainDir = path.join(root, "main-ws");
    fs.mkdirSync(mainDir, { recursive: true });

    const cloneSessions: Array<{ warm: ReturnType<typeof makeWarmSession>; workdir: string }> = [];
    const cloneRt = createDaemonLocalCloneRuntime({
      stateRootDir: path.join(root, "state"),
      broker: new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir: mkTmp() }),
      capabilities: ["read"],
      sessionSupportsBatchPreparation: true,
      agentCliPath: () => liveCli,
      onAgentCliPathHealed: onHealed,
      workdirFor: () => mainDir,
      daemonSessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        const warm = makeWarmSession(`clone-${cloneSessions.length + 1}`);
        const origStart = warm.raw.start.bind(warm.raw);
        warm.raw.start = async (msg) => {
          await prepareDeliveryBatch?.(
            [{ id: msg.id, kind: "user", text: msg.text }],
            { delivery: "prompt" },
          );
          return origStart(msg);
        };
        cloneSessions.push({ warm, workdir: ctx.workingDirectory });
        return warm.session;
      },
      getBot: () => ({ name: "Maia", discriminator: "6751", runtime: "codex-cli" }),
      getEnrolledKey: () => "rk_1",
      deliverLocalMessage: async () => true,
      getManager: () => null,
      log: stubLogger(),
    });

    // 1. Warm-idle local clone aborts when _npx vanishes, notifies main, and heals once a slot appears.
    const c1 = await cloneRt.runtime.createClone("bot_1", "warm clone");
    await cloneRt.runtime.sendMessage("bot_1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 1` });
    await vi.waitFor(() => expect(cloneSessions).toHaveLength(1));
    await vi.waitFor(() => expect(cloneRt.runtime.hasWorkingClones("bot_1")).toBe(true));
    await cloneSessions[0]!.warm.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => expect(cloneRt.runtime.hasWorkingClones("bot_1")).toBe(false));

    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    await cloneRt.runtime.sendMessage("bot_1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 2` });
    await vi.waitFor(() => {
      const pulled = cloneRt.runtime.pullInbox("bot_1", { isMain: true });
      expect(pulled.messages.some((m) => m.content.text?.includes(AGENT_CLI_MISSING_MESSAGE))).toBe(true);
    });
    expect(cloneSessions[0]!.warm.sendSpy).not.toHaveBeenCalled();

    const slotCli = writeSlot(managedRoot, "27.1.101");
    await cloneRt.runtime.sendMessage("bot_1", { isMain: true }, { threadSeq: null, text: `@${c1.handle} turn 3` });
    await vi.waitFor(() => expect(cloneSessions[0]!.warm.sendSpy).toHaveBeenCalledTimes(1));
    expect(healed).toEqual([slotCli]);
    const shimName = process.platform === "win32" ? "alook.cmd" : "alook";
    const cloneShim = fs.readFileSync(path.join(cloneSessions[0]!.workdir, ".alook", "bin", shimName), "utf8");
    expect(cloneShim).toContain(slotCli);
    await cloneRt.runtime.closeAll();

    // 2. Stale preopened session is stopped and replaced by cold spawn when its CLI vanished before first message.
    const preNpx = path.join(root, "pre-npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(preNpx), { recursive: true });
    fs.writeFileSync(preNpx, "#!/usr/bin/env node\n");
    const preWarm1 = makeWarmSession("pre-1");
    const preWarm2 = makeWarmSession("pre-2");
    const preStart1 = vi.spyOn(preWarm1.raw, "start");
    const preStop1 = vi.spyOn(preWarm1.raw, "stop");
    const preStart2 = vi.spyOn(preWarm2.raw, "start");
    let preOpenCount = 0;
    const preMgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: mainDir, agentCliPath: preNpx }),
      sessionFactory: () => (++preOpenCount === 1 ? preWarm1.session : preWarm2.session),
    });
    preMgr.registerWorkload({
      kind: "clone", workloadId: "clone:bot_1:pre#0001", ownerAgentId: "bot_1", cloneHandle: "pre#0001",
    });
    await preMgr.preopenWorkload("clone:bot_1:pre#0001");
    fs.rmSync(path.join(root, "pre-npx"), { recursive: true, force: true });
    preMgr.deliver("clone:bot_1:pre#0001", { id: "p1", text: "first msg" });
    await vi.waitFor(() => expect(preStart2).toHaveBeenCalledTimes(1));
    expect(preStart1).not.toHaveBeenCalled();
    expect(preStop1).toHaveBeenCalledTimes(1);
    await preMgr.stopAll();

    // 3. Resumed local clone hitting agent_cli_missing on cold open preserves externalSessionId without retrying.
    const clearResumeSession = vi.fn();
    const spawnFailed = vi.fn();
    const factoryCalls = vi.fn(async () => {
      throw Object.assign(new Error(AGENT_CLI_MISSING_MESSAGE), { code: AGENT_CLI_MISSING_CODE });
    });
    const resumeMgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: mainDir, agentCliPath: "/missing/cli.js" }),
      sessionFactory: factoryCalls,
    });
    resumeMgr.registerWorkload({
      kind: "clone", workloadId: "clone:bot_1:res#0001", ownerAgentId: "bot_1", cloneHandle: "res#0001",
      resolveResumeSession: () => ({ sessionId: "sess_keep_1" }),
      clearResumeSession,
      callbacks: { onSpawnFailed: spawnFailed },
    });
    resumeMgr.deliver("clone:bot_1:res#0001", { id: "r1", text: "resume me" });
    await vi.waitFor(() => expect(spawnFailed).toHaveBeenCalledWith(AGENT_CLI_MISSING_CODE, expect.any(String)));
    expect(clearResumeSession).not.toHaveBeenCalled();
    expect(factoryCalls).toHaveBeenCalledTimes(1);
    await resumeMgr.stopAll();
  });

  it("emits 0-PII onOpTelemetry passing parseAnalyticsEvent for idle and busy warm aborts", async () => {
    const root = mkTmp("cli-tel-");
    const managedRoot = path.join(root, "managed-empty");
    vi.stubEnv("ALOOK_HOME", "");
    vi.stubEnv("ALOOK_MANAGED_ROOT", managedRoot);

    const npxCli = path.join(root, "npx", "dist", "cli", "index.js");
    fs.mkdirSync(path.dirname(npxCli), { recursive: true });
    fs.writeFileSync(npxCli, "#!/usr/bin/env node\n");

    const workdir = path.join(root, "ws");
    fs.mkdirSync(workdir, { recursive: true });

    const warmMain = makeWarmSession("tel-main");
    const warmClone = makeWarmSession("tel-clone");
    const opEvents: DaemonOpEvent[] = [];
    const cloneId = "clone:bot_tel:maia#0001";

    const manager = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: workdir, agentCliPath: npxCli }),
      sessionFactory: ({ agentId }) => (agentId === cloneId ? warmClone.session : warmMain.session),
      onOpTelemetry: (ev) => {
        opEvents.push(ev);
      },
    });

    manager.register("bot_tel");
    manager.registerWorkload({
      kind: "clone",
      workloadId: cloneId,
      ownerAgentId: "bot_tel",
      cloneHandle: "maia#0001",
    });

    manager.deliver("bot_tel", { id: "m_init", text: "boot main" });
    manager.deliver(cloneId, { id: "c_init", text: "boot clone" });
    await vi.waitFor(() => {
      expect(manager.snapshot().agents["bot_tel"]?.execution.lease.state).toBe("active");
      expect(manager.snapshot().agents[cloneId]?.execution.lease.state).toBe("active");
    });

    // Evict CLI while both sessions are mid-turn busy -> busy steers emit bot.steer errors.
    fs.rmSync(path.join(root, "npx"), { recursive: true, force: true });
    manager.deliver("bot_tel", { id: "m_busy", text: "steer main" });
    manager.deliver(cloneId, { id: "c_busy", text: "steer clone" });
    await vi.waitFor(() => {
      const steerErrs = opEvents.filter((e) => e.name === "bot.steer" && e.errorCode === AGENT_CLI_MISSING_CODE);
      expect(steerErrs).toHaveLength(2);
    });

    // Transition both to warm-idle -> idle wakes emit daemon.agent_turn errors.
    await warmMain.raw.fire("runtime_event", { kind: "turn_end" });
    await warmClone.raw.fire("runtime_event", { kind: "turn_end" });
    await vi.waitFor(() => {
      expect(manager.agentActivity("bot_tel")).toBe("idle");
      expect(manager.agentActivity(cloneId)).toBe("idle");
    });

    manager.deliver("bot_tel", { id: "m_idle", text: "idle main" });
    manager.deliver(cloneId, { id: "c_idle", text: "idle clone" });
    await vi.waitFor(() => {
      const turnErrs = opEvents.filter((e) => e.name === "daemon.agent_turn" && e.errorCode === AGENT_CLI_MISSING_CODE);
      expect(turnErrs).toHaveLength(2);
    });

    expect(warmMain.sendSpy).not.toHaveBeenCalled();
    expect(warmClone.sendSpy).not.toHaveBeenCalled();

    const cliErrEvents = opEvents.filter((e) => e.errorCode === AGENT_CLI_MISSING_CODE);
    expect(cliErrEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: "bot.steer",
        surface: "bot_wake",
        target: "mid_turn",
        outcome: "error",
        errorCode: AGENT_CLI_MISSING_CODE,
        durationMs: 0,
      }),
      expect.objectContaining({
        kind: "operation",
        name: "bot.steer",
        surface: "local_clone",
        target: "mid_turn",
        outcome: "error",
        errorCode: AGENT_CLI_MISSING_CODE,
        durationMs: 0,
      }),
      expect.objectContaining({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: "codex-cli",
        target: "bot_turn",
        outcome: "error",
        errorCode: AGENT_CLI_MISSING_CODE,
      }),
      expect.objectContaining({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: "codex-cli",
        target: "clone_turn",
        outcome: "error",
        errorCode: AGENT_CLI_MISSING_CODE,
      }),
    ]));

    for (const ev of cliErrEvents) {
      expect(parseAnalyticsEvent({ ...ev, clientType: "daemon", platform: "linux" })).not.toBeNull();
      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain(root);
      expect(serialized).not.toMatch(/[\\/]/);
    }

    await manager.stopAll();
  });
});
