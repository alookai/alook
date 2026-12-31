import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import {
  createDaemonManagerOptions,
  createDaemonRouter,
} from "./daemon-manager-wiring.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { deliverToRegisteredAgent } from "./daemon-types.js";
import { createDaemonCredentialProxyOptions, createDaemonLocalServices } from "./daemon-unread-wiring.js";
import { registerDaemonWsHandlers } from "./daemon-ws-handlers.js";

const makeLog = () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() });

const activity = (state: string, mainState: string) => ({ agentId: "bot-1", state, mainState });

const makeTriggersResponse = (overrides: {
  triggerId: string;
  botId: string;
  provider: string;
  name: string;
  allowedSenders: string[];
}) => Response.json({ triggers: [{ enabled: true, accessPolicy: "allowlist", instruction: "", ...overrides }] });

const makeWeChatMsg = (
  messageId: string,
  fromUserId: string,
  contextToken: string,
  createTimeMs: number,
  text: string,
) => ({
  message_id: messageId,
  from_user_id: fromUserId,
  message_type: 1,
  context_token: contextToken,
  create_time_ms: createTimeMs,
  item_list: [{ type: 1, text_item: { text } }],
});

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function mockImTriggersFetch(handlers: Array<() => Response | Promise<Response>>) {
  let calls = 0;
  globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
    if (!String(input).endsWith("/api/community/daemon/im-triggers")) {
      return new Response("not found", { status: 404 });
    }
    const idx = calls;
    calls += 1;
    const handler = handlers[idx] ?? handlers.at(-1)!;
    return await handler();
  }) as typeof fetch;
  return { getCalls: () => calls };
}

function makeWsHandlersHarness(
  overrides: Partial<Omit<Parameters<typeof registerDaemonWsHandlers>[0], "channel">> & {
    channel?: Record<string, unknown>;
  } = {},
) {
  const commandHandlers: Array<(cmd: unknown) => unknown> = [];
  const openHooks: Array<(info?: unknown) => void> = [];
  const closeHooks: Array<() => void> = [];
  const reportMachineTunnelRes = vi.fn();
  const log = makeLog();
  const { channel: channelOverrides, ...rest } = overrides;

  const handlers = registerDaemonWsHandlers({
    opts: { serverUrl: "https://alook.test", machineKey: "cmk_test" },
    channel: {
      onCommand: (fn: (cmd: unknown) => unknown) => commandHandlers.push(fn),
      onWakeDesiredAdvance: vi.fn(),
      onOpen: (fn: (info?: unknown) => void) => openHooks.push(fn),
      onClose: (fn: () => void) => closeHooks.push(fn),
      reportMachineTunnelRes,
      ...channelOverrides,
    } as never,
    imConnectorManager: {
      startWeChatQrLogin: vi.fn(),
      connectEmail: vi.fn(),
      approveEmailSend: vi.fn(),
      syncTriggers: vi.fn(),
      stopAll: vi.fn(),
    } as never,
    localPiiStore: {} as never,
    inboxAckBeacons: { clearAgent: vi.fn() } as never,
    selfSleepScheduler: null,
    botSync: { getBot: vi.fn(), handleBotFrame: vi.fn() } as never,
    recovery: {
      restoreLocalWork: async () => {},
      resyncPendingDiagnostics: async () => {},
      bumpServerWakeEpoch: vi.fn(),
      bumpLocalMessageEpoch: vi.fn(),
      clearInterruptedTurnBestEffort: vi.fn(),
    } as never,
    stopSignal: new AbortController().signal,
    log: log as never,
    isStopping: () => false,
    getFollowWatchdog: () => null,
    invalidateAgentUnreadBoundary: vi.fn(),
    refreshMachineQuotas: vi.fn(),
    ...rest,
  });

  return {
    log,
    handlers,
    reportMachineTunnelRes,
    fire: (cmd: unknown) => {
      for (const fn of commandHandlers) fn(cmd);
    },
    dispatch: (cmd: unknown) => {
      for (const handler of commandHandlers) {
        const res = handler(cmd);
        if (res) return res;
      }
      return undefined;
    },
    emitOpen: () => {
      for (const hook of openHooks) hook();
    },
    emitClose: () => {
      for (const hook of closeHooks) hook();
    },
  };
}

async function withImTestEnv(
  prefix: string,
  run: (
    rootDir: string,
    createManager: (opts: Partial<ConstructorParameters<typeof ImConnectorManager>[0]>) => ImConnectorManager,
  ) => Promise<void>,
) {
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  const origFetch = globalThis.fetch;
  const managers: ImConnectorManager[] = [];
  const createManager = (opts: Partial<ConstructorParameters<typeof ImConnectorManager>[0]>) => {
    const mgr = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: () => {},
      onDeliverImEvent: async () => {},
      onReportDelivery: async () => {},
      ...opts,
    });
    managers.push(mgr);
    return mgr;
  };
  try {
    await run(rootDir, createManager);
  } finally {
    for (const mgr of managers) mgr.stopAll();
    globalThis.fetch = origFetch;
    rmSync(rootDir, { recursive: true, force: true });
  }
}

function makeSyncHarness(options?: {
  hasWorkingClones?: boolean;
  hasLiveSession?: boolean;
  parentActivity?: "idle" | "starting" | "running" | "stopping";
}) {
  let hasWorkingClones = options?.hasWorkingClones ?? false;
  const hasLiveSession = options?.hasLiveSession ?? true;
  let parentActivity: "idle" | "starting" | "running" | "stopping" = options?.parentActivity ?? "idle";
  const spies = {
    reportAgentActivity: vi.fn(),
    refreshMachineQuota: vi.fn(),
    startActivityReassert: vi.fn(),
    stopActivityReassert: vi.fn(),
    markLocallyStarted: vi.fn(),
    markLocallyStopped: vi.fn(),
    followObserve: vi.fn(),
    livenessObserve: vi.fn(),
    livenessClear: vi.fn(),
  };

  let managerRef: AgentProcessManager | null = null;
  const managerOpts = createDaemonManagerOptions({
    opts: { driverFor: () => ({ id: "codex-cli" }) as never } as never,
    resolvedCliPath: undefined,
    workdirFor: () => "/tmp",
    broker: {} as never,
    proxyUrl: "http://127.0.0.1:0",
    channel: { recordAgentActivity: vi.fn(), clearWaitingForPull: vi.fn() } as never,
    inboxAckBeacons: { clearActiveTurn: vi.fn() } as never,
    timeline: {} as never,
    telemetry: {
      activeRuntimeTracker: { observeActivity: vi.fn(), checkpointWorker: vi.fn() },
      reportAgentActivity: spies.reportAgentActivity,
      refreshMachineQuota: spies.refreshMachineQuota,
      startActivityReassert: spies.startActivityReassert,
      stopActivityReassert: spies.stopActivityReassert,
      handleProviderQuota: vi.fn(),
      recordOpTelemetry: vi.fn(),
    } as never,
    botSync: { hasBot: () => true } as never,
    selfSleepScheduler: null,
    diagnosticTrace: {} as never,
    sessionFactory: vi.fn() as never,
    prepareUnreadDelivery: vi.fn(),
    emitBotAuditEvent: vi.fn(),
    invalidateAgentUnreadBoundary: vi.fn(),
    log: { child: () => ({}) } as never,
    isStopping: () => false,
    getManager: () => managerRef,
    getRouter: () => ({
      markLocallyStarted: spies.markLocallyStarted,
      markLocallyStopped: spies.markLocallyStopped,
    } as never),
    getFollowWatchdog: () => ({ observeAgentActivity: spies.followObserve } as never),
    getLivenessReminder: () => ({
      observeActivity: spies.livenessObserve,
      clearAgent: spies.livenessClear,
    }),
  });
  const manager = new AgentProcessManager(managerOpts);
  managerRef = manager;
  vi.spyOn(manager, "hasWorkingClones").mockImplementation(() => hasWorkingClones);
  vi.spyOn(manager, "agentActivity").mockImplementation(() => parentActivity);
  vi.spyOn(manager, "agentBackendId").mockImplementation(() => "codex-cli");
  vi.spyOn(manager, "agentCurrentModel").mockImplementation(() => "gpt-5");
  vi.spyOn(manager, "hasLiveSession").mockImplementation(() => hasLiveSession);

  const sync = Object.assign(
    (
      agentId: string,
      source: "parent" | "clone",
      parentStateOverride?: "idle" | "starting" | "running" | "stopping",
    ) => {
      if (source === "parent" && parentStateOverride !== undefined) {
        parentActivity = parentStateOverride;
      }
      return manager.emitEffectiveActivity(agentId, source, parentStateOverride);
    },
    {
      clearAgent: (agentId: string) => {
        manager.clearEffectiveActivity(agentId);
        spies.livenessClear(agentId);
      },
    },
  );

  return {
    sync,
    setHasWorkingClones: (value: boolean) => {
      hasWorkingClones = value;
    },
    ...spies,
  };
}

describe("createEffectiveActivitySync", () => {
  it(
    "stops activity reassert and does not mark locally started when parent transitions to stopping "
      + "with 0 working clones",
    () => {
      const h = makeSyncHarness({ hasWorkingClones: false });
      h.sync("bot-1", "parent", "stopping");

      expect(h.reportAgentActivity).toHaveBeenCalledWith(activity("stopping", "stopping"));
      expect(h.stopActivityReassert).toHaveBeenCalledExactlyOnceWith("bot-1");
      expect(h.startActivityReassert).not.toHaveBeenCalled();
      expect(h.markLocallyStarted).not.toHaveBeenCalled();
      expect(h.refreshMachineQuota).not.toHaveBeenCalled();
      expect(h.followObserve).toHaveBeenCalledWith("bot-1", true);
    },
  );

  it("stops reasserting when transitioning running -> stopping -> idle with 0 working clones", () => {
    const h = makeSyncHarness({ hasWorkingClones: false, hasLiveSession: false });

    h.sync("bot-1", "parent", "running");
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(1);
    expect(h.startActivityReassert).toHaveBeenCalledTimes(1);

    h.sync("bot-1", "parent", "stopping");
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(1);
    expect(h.startActivityReassert).toHaveBeenCalledTimes(1);
    expect(h.stopActivityReassert).toHaveBeenCalledTimes(1);

    h.sync("bot-1", "parent", "idle");
    expect(h.stopActivityReassert).toHaveBeenCalledTimes(2);
    expect(h.refreshMachineQuota).toHaveBeenCalledWith("codex-cli");
    expect(h.markLocallyStopped).toHaveBeenCalledWith("bot-1");
  });

  it("keeps effective state running and reasserting when parent is stopping while a clone is still working", () => {
    const h = makeSyncHarness({ hasWorkingClones: true });
    h.sync("bot-1", "parent", "stopping");

    expect(h.reportAgentActivity).toHaveBeenCalledWith(activity("running", "stopping"));
    expect(h.markLocallyStarted).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.startActivityReassert).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.stopActivityReassert).not.toHaveBeenCalled();
    expect(h.livenessObserve).toHaveBeenCalledExactlyOnceWith("bot-1", true);
  });

  it("tracks running liveness continuously across parent->clone handoff and cancels only when both are idle", () => {
    const h = makeSyncHarness({ hasWorkingClones: false });

    h.sync("bot-1", "parent", "starting");
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", false);

    h.sync("bot-1", "parent", "running");
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", true);
    expect(h.livenessObserve).toHaveBeenCalledTimes(2);

    // Clone starts while parent is running (no redundant emit), then parent becomes idle -> emits mainState:"idle".
    h.setHasWorkingClones(true);
    expect(h.sync("bot-1", "clone")).toBe(false);
    expect(h.sync("bot-1", "parent", "idle")).toBe(true);
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(3);
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith(activity("running", "idle"));
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", true);

    // Parent wakes again while clone is still working -> emits mainState:"running" without re-running start hooks.
    expect(h.sync("bot-1", "parent", "running")).toBe(true);
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith(activity("running", "running"));
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(2);

    // Parent returns to idle and clone finishes -> effective state transitions to idle -> cancels liveness.
    h.sync("bot-1", "parent", "idle");
    h.setHasWorkingClones(false);
    h.sync("bot-1", "clone");
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith(activity("idle", "idle"));
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", false);
  });

  it("self-heals liveness tracking when fire() auto-clears during resetting while effective state stays running", () => {
    const h = makeSyncHarness({ hasWorkingClones: false });

    h.sync("bot-1", "parent", "running");
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(1);
    expect(h.livenessObserve).toHaveBeenCalledTimes(1);

    // Simulate fire() auto-clearing livenessReminder during transient resetting without changing lastEffectiveState.
    h.setHasWorkingClones(true);
    expect(h.sync("bot-1", "clone")).toBe(false);
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(1);
    expect(h.livenessObserve).toHaveBeenCalledTimes(2);
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", true);

    // bot:removed clearAgent clears both lastEffectiveState and livenessReminder.
    h.sync.clearAgent("bot-1");
    expect(h.livenessClear).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.sync("bot-1", "clone")).toBe(true);
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(2);
  });
});

describe("liveness reminder outbound send, recovery helper & WS handler wiring", () => {
  it("forwards onOutboundMessageSent to CredentialProxyOptions without firing from pre-flight onProxyRequest", () => {
    const onOutboundMessageSent = vi.fn();
    const proxyOpts = createDaemonCredentialProxyOptions({
      localServices: {} as never,
      timeline: {} as never,
      inboxAckBeacons: {} as never,
      log: makeLog() as never,
      getManager: () => null,
      getChannel: () => null,
      emitBotAuditEvent: vi.fn(),
      onOutboundMessageSent,
    });

    expect(proxyOpts.onOutboundMessageSent).toBe(onOutboundMessageSent);
    proxyOpts.onProxyRequest?.("bot-1", "POST", "/api/community/channels/ch_1/messages", undefined, "send");
    expect(onOutboundMessageSent).not.toHaveBeenCalled();
  });

  it("deliverToRegisteredAgent returns false only when delivery is neither accepted nor queued in inbox", () => {
    const runDeliver = (deliver: boolean, msgId: string, inbox?: Array<{ id: string; text: string }>) =>
      deliverToRegisteredAgent(
        {
          deliver: () => deliver,
          snapshot: () => ({ agents: inbox ? { "bot-1": { inbox } } : {} }),
        } as never,
        "bot-1",
        { id: msgId, text: "hi" },
      );

    expect(runDeliver(true, "m1")).toBe(true);
    expect(runDeliver(false, "m2", [{ id: "m2", text: "hi" }])).toBe(true);
    expect(runDeliver(false, "m3", [])).toBe(false);
  });

  it(
    "clears livenessReminder and fires onBotStopped on agent:stop, "
      + "fires onBotRemoved on bot:removed, and preserves agent:reset",
    () => {
      const livenessClear = vi.fn();
      const onBotStopped = vi.fn();
      const onBotRemoved = vi.fn();
      const ws = makeWsHandlersHarness({
        getLivenessReminder: () => ({ clearAgent: livenessClear }),
        onBotStopped,
        onBotRemoved,
      });

      ws.fire({ type: "agent:reset", agentId: "bot-1" });
      expect(livenessClear).not.toHaveBeenCalled();
      expect(onBotStopped).not.toHaveBeenCalled();
      expect(onBotRemoved).not.toHaveBeenCalled();

      ws.fire({ type: "agent:stop", agentId: "bot-1" });
      expect(livenessClear).toHaveBeenCalledExactlyOnceWith("bot-1");
      expect(onBotStopped).toHaveBeenCalledExactlyOnceWith("bot-1");
      expect(onBotRemoved).not.toHaveBeenCalled();

      ws.fire({ type: "bot:removed", botId: "bot-2" });
      expect(livenessClear).toHaveBeenCalledTimes(1);
      expect(onBotStopped).toHaveBeenCalledTimes(1);
      expect(onBotRemoved).toHaveBeenCalledExactlyOnceWith("bot-2");
    },
  );

  it("hibernates unpinned clones on config-changing agent:reset and machine:reset_all", () => {
    const onBotCommand = vi.fn(async () => undefined);
    const baseCfg = {
      version: 1,
      runtime: "codex-cli",
      model: { kind: "named", name: "gpt-5" },
      mode: { kind: "default" },
      reasoningEffort: "medium",
      runtimeConfigRevision: 1,
    };
    const configs = new Map<string, Record<string, unknown>>([["bot-1", baseCfg]]);
    const ws = makeWsHandlersHarness({
      getManager: () => ({ agentRuntimeConfig: (id: string) => configs.get(id) }) as never,
      getLocalClones: () => ({ onBotCommand }) as never,
    });
    const fireReset = (agentId: string, launchId: string, patch: Record<string, unknown> = {}) =>
      ws.fire({ type: "agent:reset", agentId, launchId, config: { ...baseCfg, ...patch } });
    const fireConfigUpdate = (patch: Record<string, unknown>) =>
      ws.fire({ type: "agent:runtime_config_update", agentId: "bot-1", config: { ...baseCfg, ...patch } });

    // 1. Same-config agent:reset (even with provider stripped) and stale revisions do NOT hibernate live clones.
    fireReset("bot-1", "l1", { provider: { kind: "custom", apiUrl: "https://x.test", apiKey: "k" } });
    fireReset("bot-1", "l1-stale", { runtime: "claude", runtimeConfigRevision: 0 });
    fireConfigUpdate({ runtime: "claude", runtimeConfigRevision: 0 });
    expect(onBotCommand).not.toHaveBeenCalled();

    // 2. Provider/runtime switch via agent:reset hibernates unpinned clones via onBotCommand("model_switch").
    fireReset("bot-1", "l2", { runtime: "claude" });
    expect(onBotCommand).toHaveBeenCalledWith("bot-1", "model_switch");

    // 3. Revision, reasoningEffort, model, mode, runtime_config_update, or uninitialized-bot changes hibernate clones.
    onBotCommand.mockClear();
    fireReset("bot-1", "l3", { runtimeConfigRevision: 2 });
    fireReset("bot-1", "l4", { reasoningEffort: "high" });
    fireReset("bot-1", "l5", { model: { kind: "default" } });
    fireConfigUpdate({ mode: { kind: "fast" } });
    fireReset("bot-cold", "l6");
    expect(onBotCommand.mock.calls).toEqual([
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-cold", "model_switch"],
    ]);

    // 4. machine:reset_all hibernates unpinned clones for every agent in resets.
    onBotCommand.mockClear();
    ws.fire({
      type: "machine:reset_all",
      resets: [
        { agentId: "bot-1", launchId: "ra1", config: baseCfg },
        { agentId: "bot-2", launchId: "ra2", config: baseCfg },
      ],
    });
    expect(onBotCommand.mock.calls).toEqual([
      ["bot-1", "model_switch"],
      ["bot-2", "model_switch"],
    ]);
  });
});

describe("daemon secret scrubbing on onResetError and machine:tunnel_req failure", () => {
  it("scrubs secrets and caps length in memory.onResetError before logging and emitting audit event", () => {
    const log = makeLog();
    const emitBotAuditEvent = vi.fn();
    const services = createDaemonLocalServices({
      localMachineService: {} as never,
      localPiiStore: {} as never,
      imConnectorManager: {} as never,
      localFollowService: {} as never,
      localSelfUploadCache: {} as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      workdirFor: () => "/tmp",
      log: log as never,
      hasBot: () => true,
      getManager: () => ({ auditContext: () => ({ runId: "r1" }) } as never),
      getRouter: () => null,
      getChannel: () => null,
      emitBotAuditEvent,
    });

    const rawSecret =
      "reset failed aac_secret123456 ghp_secretToken998877 https://user:pw@host.test/a "
      + "z".repeat(3000);
    services.memory.onResetError!("bot-1", new Error(rawSecret));

    const logged = log.error.mock.calls[0]?.[1] as { error: string };
    const audited = emitBotAuditEvent.mock.calls[0]?.[1] as { payload: { message: string } };
    for (const text of [logged.error, audited.payload.message]) {
      expect(text).not.toContain("aac_secret123456");
      expect(text).not.toContain("ghp_secretToken998877");
      expect(text).not.toContain("user:pw");
      expect(text.length).toBeLessThanOrEqual(2000);
    }
  });

  it("notifies manager.notifyMemoryCommitted on both --no-reset and reset commits, and skips when timeline write fails", () => {
    const workdir = mkdtempSync(join(tmpdir(), "alook-commit-notify-"));
    try {
      const notifyMemoryCommitted = vi.fn();
      const prepareLocalReset = vi.fn(() => vi.fn(async () => {}));
      let recordCommitOk = true;
      const services = createDaemonLocalServices({
        localMachineService: {} as never,
        localPiiStore: {} as never,
        imConnectorManager: {} as never,
        localFollowService: {} as never,
        localSelfUploadCache: {} as never,
        inboxAckBeacons: {} as never,
        timeline: { recordCommit: () => recordCommitOk } as never,
        workdirFor: () => workdir,
        log: makeLog() as never,
        hasBot: () => true,
        getManager: () => ({ prepareLocalReset, notifyMemoryCommitted } as never),
        getRouter: () => null,
        getChannel: () => null,
        emitBotAuditEvent: vi.fn(),
      });

      const noReset = services.memory.commit(
        { agentId: "bot-1", launchId: "l1" },
        { log: "fresh wake review", reset: false },
      );
      expect(noReset).toEqual({ no: 0, reset: false });
      expect(notifyMemoryCommitted).toHaveBeenCalledTimes(1);
      expect(notifyMemoryCommitted).toHaveBeenLastCalledWith("bot-1");

      const withReset = services.memory.commit(
        { agentId: "bot-1", launchId: "l1" },
        { log: "hard reset review", reset: true },
      );
      expect(withReset.no).toBe(1);
      expect(withReset.reset).toBe(true);
      expect(typeof withReset.resetSession).toBe("function");
      expect(notifyMemoryCommitted).toHaveBeenCalledTimes(2);

      recordCommitOk = false;
      expect(() =>
        services.memory.commit({ agentId: "bot-1", launchId: "l1" }, { log: "failed timeline", reset: false }),
      ).toThrow("timeline write failed");
      expect(notifyMemoryCommitted).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("Round 12 P1-4: createDaemonLocalServices wires botWriteFence into setEmailApproveSendExecutor", async () => {
    let executor: ((cmd: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
    let status: "ok" | "stopped" | "removed" = "stopped";
    const fakeConnector = {
      isStopped: false,
      store: { tryClaimApproval: vi.fn() },
    };
    const fakeImManager = {
      setEmailApproveSendExecutor: (fn: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
        executor = fn;
      },
      findGmailConnectorByApproval: () => fakeConnector,
    };
    createDaemonLocalServices({
      localMachineService: {} as never,
      localPiiStore: {} as never,
      imConnectorManager: fakeImManager as never,
      localFollowService: {} as never,
      localSelfUploadCache: {} as never,
      inboxAckBeacons: {} as never,
      botWriteFence: {
        capture: (botId) => ({ botId, lifecycleEpoch: 1 }),
        check: () => status,
      },
      timeline: {} as never,
      workdirFor: () => "/tmp",
      log: makeLog() as never,
      hasBot: () => true,
      getManager: () => null,
      getRouter: () => null,
      getChannel: () => null,
      emitBotAuditEvent: vi.fn(),
    });
    expect(executor).toBeTypeOf("function");
    const cmd = {
      type: "email:approve_send",
      requestId: "req-wire-1",
      botId: "bot-1",
      approvalId: "ap-1",
      decision: "approve",
      digest: "b".repeat(64),
    };
    expect(await executor!(cmd)).toMatchObject({ ok: false, code: "trigger_paused" });
    status = "removed";
    expect(await executor!(cmd)).toMatchObject({ ok: false, code: "not_found" });
    expect(fakeConnector.store.tryClaimApproval).not.toHaveBeenCalled();
  });

  it("Round 13 P1-2: createDaemonLocalServices forwards isWriteAlive opts to imConnectorManager", async () => {
    const sendExternalReply = vi.fn(async () => ({
      ok: true as const,
      response: {
        state: "sent" as const,
        externalRef: "ext_wx_wire_1",
        platform: "wechat" as const,
        messageId: "wx_wire_1",
      },
    }));
    const services = createDaemonLocalServices({
      localMachineService: {} as never,
      localPiiStore: {} as never,
      imConnectorManager: {
        setEmailApproveSendExecutor: vi.fn(),
        sendExternalReply,
      } as never,
      localFollowService: {} as never,
      localSelfUploadCache: {} as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      workdirFor: () => "/tmp",
      log: makeLog() as never,
      hasBot: () => true,
      getManager: () => null,
      getRouter: () => null,
      getChannel: () => null,
      emitBotAuditEvent: vi.fn(),
    });
    const isWriteAlive = () => true;
    const res = await services.im.sendExternalReply(
      { agentId: "bot-1", externalRef: "ext_wx_wire_1", text: "hello" },
      { isWriteAlive },
    );
    expect(res).toMatchObject({ ok: true });
    expect(sendExternalReply).toHaveBeenCalledWith(
      "bot-1",
      "ext_wx_wire_1",
      "hello",
      undefined,
      { isWriteAlive },
    );
  });

  it(
    "returns generic internal error on machine:tunnel_req rpc rejection while logging scrubbed error locally",
    async () => {
    const handleTunnelReq = vi.fn().mockRejectedValue(
      new Error("rpc blew up Bearer superSecretToken123 cmk_machineSecret99"),
    );
    const ws = makeWsHandlersHarness({ getLocalClones: () => ({ handleTunnelReq } as never) });

    ws.dispatch({ type: "machine:tunnel_req", kind: "rpc", requestId: "req_1", agentId: "bot_1" });
    await vi.waitFor(() => expect(ws.reportMachineTunnelRes).toHaveBeenCalledOnce());

    expect(ws.reportMachineTunnelRes).toHaveBeenCalledWith({
      type: "machine:tunnel_res",
      requestId: "req_1",
      status: 500,
      error: "internal error",
      code: "internal_error",
    });
    const warnMeta = ws.log.warn.mock.calls.find(
      ([msg]) => msg === "machine tunnel rpc failed",
    )?.[1] as { error: string };
    expect(warnMeta?.error).toBeDefined();
    expect(warnMeta.error).not.toContain("superSecretToken123");
    expect(warnMeta.error).not.toContain("cmk_machineSecret99");
  });

  it(
    "resyncs authoritative allowlist on im:qr_start race, retries transient /im-triggers errors, and cancels on close",
    async () => {
      await withImTestEnv("alook-ws-im-sync-", async (_rootDir, createManager) => {
        const delivered: Array<{ botId: string; line: string }> = [];
        const reports: Array<{ status: string; senderId?: string | null }> = [];
        const statuses: Array<{ status: string }> = [];

        let pollCalls = 0;
        const wechatFetch = vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/ilink/bot/get_bot_qrcode")) {
            return Response.json({ qrcode: "qr_race_1", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/r1" });
          }
          if (url.includes("/ilink/bot/get_qrcode_status")) {
            return Response.json({
              status: "confirmed",
              bot_token: "wx_race_tok",
              ilink_bot_id: "race@im.bot",
              baseurl: "https://ilinkai.weixin.qq.com",
            });
          }
          if (url.includes("/ilink/bot/getupdates")) {
            pollCalls += 1;
            if (pollCalls === 1) {
              return Response.json({
                ret: 0,
                get_updates_buf: "cur_race",
                msgs: [
                  makeWeChatMsg("m_evil", "stranger_race", "ctx_evil", 1764334000000, "sneak in"),
                  makeWeChatMsg("m_good", "owner_race", "ctx_good", 1764334001000, "hello"),
                ],
              });
            }
            await new Promise((r) => setTimeout(r, 80));
            return Response.json({ ret: 0, get_updates_buf: "cur_race", msgs: [] });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch;

        const imConnectorManager = createManager({
          onStatus: (frame) => statuses.push({ status: frame.status }),
          onDeliverImEvent: async (botId, line) => {
            delivered.push({ botId, line });
          },
          onReportDelivery: async (report) => {
            reports.push({ status: report.status, senderId: report.senderId });
          },
          fetchImpl: wechatFetch,
          qrPollIntervalMs: 5,
        });

        const firstSync = makeDeferred<Response>();
        const syncEndpoint = mockImTriggersFetch([
          () => firstSync.promise,
          () => new Response("service unavailable", { status: 503 }),
          () => makeTriggersResponse({
            triggerId: "bwh_wx_race",
            botId: "bot_race",
            provider: "wechat",
            name: "WeChat Race",
            allowedSenders: ["owner_race"],
          }),
          () => new Response("still failing", { status: 503 }),
        ]);

        const onBotRemoved = vi.fn();
        const ws = makeWsHandlersHarness({
          imConnectorManager,
          onBotRemoved,
          imTriggerSyncRetryDelaysMs: [15, 25],
        });

        // 1) WS opens -> first /im-triggers is in flight.
        ws.emitOpen();
        await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(1));

        // 2) im:qr_start arrives while first /im-triggers is in flight (generation race!).
        ws.dispatch({
          type: "im:qr_start",
          requestId: "req_race_1",
          botId: "bot_race",
          triggerId: "bwh_wx_race",
          provider: "wechat",
        });

        // Wait for QR confirmation; fallback connector MUST stay fail-closed while sync is unresolved.
        await vi.waitFor(
          () => expect(statuses.some((s) => s.status === "confirmed")).toBe(true),
          { timeout: 2000 },
        );
        await new Promise((r) => setTimeout(r, 40));
        expect(pollCalls).toBe(0);
        expect(delivered).toHaveLength(0);

        // 3) First /im-triggers resolves stale -> generation mismatch triggers immediate re-sync (#2 -> 503),
        //    which schedules bounded retry (#3 -> authoritative allowlist).
        firstSync.resolve(Response.json({ triggers: [] }));

        await vi.waitFor(
          () => {
            expect(syncEndpoint.getCalls()).toBe(3);
            expect(delivered).toHaveLength(1);
            expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_race")).toBe(true);
          },
          { timeout: 3000 },
        );
        expect(JSON.parse(delivered[0]!.line).sender.id).toBe("owner_race");

        // 4) WS close cancels pending retry timers cleanly.
        ws.emitOpen();
        await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(4));
        ws.emitClose();
        await new Promise((r) => setTimeout(r, 60));
        expect(syncEndpoint.getCalls()).toBe(4);

        // 5) bot:removed with reason="deleted" forwards reason to onBotRemoved.
        ws.fire({ type: "bot:removed", botId: "bot_race", reason: "deleted" });
        expect(onBotRemoved).toHaveBeenCalledWith("bot_race", "deleted");
      });
    },
  );

  it(
    "preserves pendingAuthoritativeImSync across concurrent commands during fallback sync "
      + "and resyncs triggers on bot:added",
    async () => {
      await withImTestEnv("alook-ws-im-p2-", async (_rootDir, createManager) => {
        const imConnectorManager = createManager({
          fetchImpl: vi.fn(async (input: string | URL | Request) =>
            String(input).includes("/ilink/bot/get_bot_qrcode")
              ? Response.json({ qrcode: "qr_p2", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/p2" })
              : Response.json({ status: "wait" }),
          ) as typeof fetch,
          disableEmailBackgroundLoop: true,
          qrPollIntervalMs: 50,
        });

        const fallbackSync = makeDeferred<Response>();
        const syncTriggersSpy = vi.spyOn(imConnectorManager, "syncTriggers");
        const syncEndpoint = mockImTriggersFetch([
          () => fallbackSync.promise,
          () => makeTriggersResponse({
            triggerId: "bwh_wx_p2",
            botId: "bot_p2",
            provider: "wechat",
            name: "WeChat P2",
            allowedSenders: ["owner_p2"],
          }),
          () => makeTriggersResponse({
            triggerId: "bwh_gm_readded",
            botId: "bot_readded",
            provider: "gmail",
            name: "Readded Gmail",
            allowedSenders: ["boss@example.test"],
          }),
        ]);

        const ws = makeWsHandlersHarness({
          opts: { serverUrl: "https://alook.test", machineKey: "cmk_p2" },
          imConnectorManager,
          onBotRemoved: (botId, reason) => imConnectorManager.stopAndPurgeBot(botId, reason === "deleted"),
          imTriggerSyncRetryDelaysMs: [10, 20],
        });

        // P2-1: im:qr_start when no sync is in flight starts fallback sync (#1).
        ws.dispatch({
          type: "im:qr_start",
          requestId: "req_p2_1",
          botId: "bot_p2",
          triggerId: "bwh_wx_p2",
          provider: "wechat",
        });
        await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(1));

        // Concurrent command bumps imCommandGeneration while sync #1 is in flight.
        ws.dispatch({
          type: "im:config_sync",
          botId: "bot_other",
          triggerId: "bwh_other",
          provider: "gmail",
          action: "delete",
        });

        // Sync #1 finishes stale -> pendingAuthoritativeImSync is still true -> sync #2 runs and applies policy!
        fallbackSync.resolve(Response.json({ triggers: [] }));
        await vi.waitFor(
          () => {
            expect(syncEndpoint.getCalls()).toBe(2);
            expect(syncTriggersSpy).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({ triggerId: "bwh_wx_p2", enabled: true, accessPolicy: "allowlist" }),
              ]),
            );
          },
          { timeout: 2000 },
        );

        // P2-2: bot:removed stops connectors; subsequent bot:added triggers syncImTriggers (#3) to restore triggers.
        ws.dispatch({ type: "bot:removed", botId: "bot_readded" });
        expect(imConnectorManager.listEmailAccounts("bot_readded")).toEqual([]);
        ws.dispatch({ type: "bot:added", botId: "bot_readded", name: "ReaddedBot", discriminator: "1234" });

        await vi.waitFor(
          () => {
            expect(syncEndpoint.getCalls()).toBe(3);
            expect(imConnectorManager.listEmailAccounts("bot_readded")).toHaveLength(1);
          },
          { timeout: 2000 },
        );
      });
    },
  );

  it("wires onContextUsage, onAgentSession, and sessionForgotten reset into telemetry context usage lifecycle", () => {
    const observeMainSession = vi.fn();
    const recordContextUsage = vi.fn();
    const clearContextLimit = vi.fn();
    const clearContextUsage = vi.fn();
    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: vi.fn() } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:0",
      channel: { reportAgentSession: vi.fn(async () => {}) } as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      telemetry: {
        clearTokenUsageAvailability: vi.fn(),
        observeMainSession,
        recordContextUsage,
        clearContextLimit,
        clearContextUsage,
        setTokenUsageAvailability: vi.fn(),
        recordTokenUsage: vi.fn(),
        handleProviderQuota: vi.fn(),
        recordOpTelemetry: vi.fn(),
      } as never,
      botSync: { hasBot: (id: string) => id === "bot-1" } as never,
      diagnosticTrace: {} as never,
      log: { child: () => ({}) } as never,
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => null,
      workdirFor: () => "/tmp",
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      prepareUnreadDelivery: vi.fn(),
      resolvedCliPath: undefined,
      selfSleepScheduler: null,
      sessionFactory: vi.fn() as never,
    });

    managerOpts.onAgentSession?.({ agentId: "bot-1", sessionId: "sess-1", launchId: "l-1" });
    expect(observeMainSession).toHaveBeenCalledExactlyOnceWith("bot-1", "sess-1");

    managerOpts.onContextUsage?.({ agentId: "bot-1", backendId: "codex-cli", used: 42_000, limit: 272_000 });
    managerOpts.onContextUsage?.({ agentId: "bot-unknown", backendId: "codex-cli", used: 10_000 });
    expect(recordContextUsage).toHaveBeenCalledExactlyOnceWith({
      agentId: "bot-1",
      backendId: "codex-cli",
      used: 42_000,
      limit: 272_000,
    });

    managerOpts.onSessionBoundaryReset?.("bot-1", { preservePending: true, sessionForgotten: false });
    expect(clearContextUsage).not.toHaveBeenCalled();
    expect(clearContextLimit).not.toHaveBeenCalled();

    managerOpts.onSessionBoundaryReset?.("bot-1", { preservePending: true, modelSwitched: true });
    expect(clearContextLimit).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(clearContextUsage).not.toHaveBeenCalled();

    managerOpts.onSessionBoundaryReset?.("bot-1", { preservePending: false, sessionForgotten: true });
    expect(clearContextUsage).toHaveBeenCalledExactlyOnceWith("bot-1");
  });

  it(
    "handles sidechat:deleted by soft-deleting bound active clones with preserveOwnerDm "
      + "and ignores deleted/unknown channels",
    async () => {
      const deleteClone = vi.fn(async () => ({ deleted: true }));
      const removePendingOwnerDmDelete = vi.fn();
      const syncOwnerDmThreadTitle = vi.fn(() => true);
      const channels: Record<string, { record: { handle: string }; deleted: boolean }> = {
        ch_active: { record: { handle: "Bot#0001#1111" }, deleted: false },
        ch_deleted: { record: { handle: "Bot#0001#2222" }, deleted: true },
        ch_err: { record: { handle: "Bot#0001#3333" }, deleted: false },
      };
      const findByOwnerDmChannelId = vi.fn((botId: string, channelId: string) =>
        botId === "bot-1" ? (channels[channelId] ?? null) : null,
      );
      const ws = makeWsHandlersHarness({
        opts: { serverUrl: "https://alook.test", machineKey: "cmk_sidechat" },
        getLocalClones: () => ({
          runtime: {
            store: { findByOwnerDmChannelId, removePendingOwnerDmDelete },
            deleteClone,
            syncOwnerDmThreadTitle,
          },
        }) as never,
      });
      const sidechat = (type: string, channelId: string, extra: Record<string, unknown> = {}) =>
        ws.dispatch({ type, botId: "bot-1", channelId, ...extra });

      expect(sidechat("sidechat:deleted", "ch_active")).toBeDefined();
      expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_active");
      expect(deleteClone).toHaveBeenCalledExactlyOnceWith(
        "bot-1",
        "Bot#0001#1111",
        { preserveOwnerDm: true, clearOwnerDm: true },
      );

      // Already soft-deleted and unknown channels still clear pending DM delete without re-deleting clone
      deleteClone.mockClear();
      removePendingOwnerDmDelete.mockClear();
      expect(sidechat("sidechat:deleted", "ch_deleted")).toBeDefined();
      expect(sidechat("sidechat:deleted", "ch_missing")).toBeDefined();
      expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_deleted");
      expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_missing");
      expect(deleteClone).not.toHaveBeenCalled();

      // Teardown errors are logged and swallowed
      deleteClone.mockRejectedValueOnce(new Error("teardown_failed"));
      expect(sidechat("sidechat:deleted", "ch_err")).toBeDefined();
      await vi.waitFor(() =>
        expect(ws.log.warn).toHaveBeenCalledWith(
          "failed to soft-delete clone on sidechat deletion",
          expect.objectContaining({ botId: "bot-1", channelId: "ch_err", handle: "Bot#0001#3333" }),
        ),
      );

      // sidechat:renamed syncs Owner DM thread title into local clone store/AGENTS.md
      expect(sidechat("sidechat:renamed", "ch_active", { name: "Renamed" })).toBeDefined();
      expect(syncOwnerDmThreadTitle).toHaveBeenCalledExactlyOnceWith("bot-1", "ch_active", "Renamed");
    },
  );

  it("wires activeMainAgentIds into AgentRouter buildReady().runningMainAgents", async () => {
    let resyncProvider: (() => { onActivitySent?: (activity: unknown) => void }) | null = null;
    const markActivityReported = vi.fn();
    const router = createDaemonRouter({
      opts: {
        runtimeReport: [{ id: "claude", status: "healthy" }],
        hostname: "host",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24",
        daemonVersion: "0.1.95",
      },
      manager: { liveSessionReports: () => [] } as never,
      channel: {
        onCommand: () => {},
        onResync: (provider: () => { onActivitySent?: (activity: unknown) => void }) => {
          resyncProvider = provider;
        },
        reportReady: async () => {},
      } as never,
      machineService: { listRuntimes: () => [{ id: "claude", status: "healthy" }] } as never,
      telemetry: {
        dailyTokenUsage: { timeZone: "UTC" },
        providerQuotaSnapshots: () => [],
        activeAgentIds: () => ["bot-main", "bot-clone-only"],
        activeMainAgentIds: () => ["bot-main"],
        markActivityReported,
        resyncActivities: async () => [],
      } as never,
      botSync: { ensureBotEnrolled: vi.fn() } as never,
      appendRecentContext: async (prompt) => prompt,
      log: { child: makeLog } as never,
    });
    await router.start();
    const snap = resyncProvider!();
    snap.onActivitySent?.({ agentId: "bot-main", state: "running" });
    expect(markActivityReported).toHaveBeenCalledWith({ agentId: "bot-main", state: "running" });

    const ready = router.buildReady();
    expect(ready.runningAgents).toEqual(["bot-main", "bot-clone-only"]);
    expect(ready.runningMainAgents).toEqual(["bot-main"]);
  });

  it("suppresses post-bot:removed teardown callbacks when botSync.hasBot is false", () => {
    const observeActivity = vi.fn();
    const checkpointWorker = vi.fn();
    const syncDailyUsage = vi.fn();
    const setTokenUsageAvailability = vi.fn();
    const recordTokenUsage = vi.fn();
    const observeSuccessfulTurn = vi.fn();
    const reportAgentActivity = vi.fn();
    const observeTurnOutcome = vi.fn();
    const clearWaitingForPull = vi.fn();
    const recordAgentActivity = vi.fn();
    const clearActiveTurn = vi.fn();

    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: vi.fn() } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:0",
      channel: { clearWaitingForPull, recordAgentActivity } as never,
      inboxAckBeacons: { clearActiveTurn } as never,
      timeline: {} as never,
      telemetry: {
        activeRuntimeTracker: { observeActivity, checkpointWorker },
        reportAgentActivity,
        syncDailyUsage,
        setTokenUsageAvailability,
        recordTokenUsage,
        observeSuccessfulTurn,
        handleProviderQuota: vi.fn(),
        recordOpTelemetry: vi.fn(),
      } as never,
      botSync: { hasBot: (id: string) => id === "bot-live" } as never,
      diagnosticTrace: {} as never,
      log: { child: () => ({}) } as never,
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => ({ observeTurnOutcome }) as never,
      workdirFor: () => "/tmp",
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      prepareUnreadDelivery: vi.fn(),
      resolvedCliPath: undefined,
      selfSleepScheduler: null,
      sessionFactory: vi.fn() as never,
    });

    managerOpts.onWorkloadActivity?.({
      workloadId: "bot-rm", ownerAgentId: "bot-rm", kind: "main", state: "running",
      effectiveState: "running", mainState: "running", stateChanged: true, mainStateChanged: true,
      backendId: null, model: null,
    });
    expect(observeActivity).not.toHaveBeenCalled();
    expect(reportAgentActivity).not.toHaveBeenCalled();

    managerOpts.onWorkloadActivity?.({
      workloadId: "bot-rm", ownerAgentId: "bot-rm", kind: "main", state: "idle",
      effectiveState: "idle", mainState: "idle", stateChanged: true, mainStateChanged: true,
      backendId: null, model: null,
    });
    expect(clearActiveTurn).toHaveBeenCalledWith("bot-rm");
    expect(observeActivity).toHaveBeenCalledWith("bot-rm", "idle", { backendId: null, model: null }, undefined);
    expect(reportAgentActivity).not.toHaveBeenCalled();

    managerOpts.onTurnCompleted?.({
      agentId: "bot-rm",
      ok: true,
      interrupted: false,
      sessionClosing: false,
      sessionId: "s-1",
      launchId: "l-1",
    });
    managerOpts.onTokenUsageStatus?.({ agentId: "bot-rm", backendId: "claude", status: "available" });
    managerOpts.onTokenUsage?.({
      agentId: "bot-rm",
      backendId: "claude",
      usage: { input: 100, output: 50, cache: 0 },
    });

    expect(clearWaitingForPull).toHaveBeenCalledWith("bot-rm");
    expect(observeSuccessfulTurn).not.toHaveBeenCalled();
    expect(checkpointWorker).not.toHaveBeenCalled();
    expect(syncDailyUsage).not.toHaveBeenCalled();
    expect(observeTurnOutcome).not.toHaveBeenCalled();
    expect(setTokenUsageAvailability).not.toHaveBeenCalled();
    expect(recordTokenUsage).not.toHaveBeenCalled();
  });

  it("A2-P2-2: suppresses onAgentSession and onBotAuditEvent when bot is removed or daemon is stopping", () => {
    let stopping = false;
    const activeBots = new Set(["bot-live"]);
    const clearTokenUsageAvailability = vi.fn();
    const observeMainSession = vi.fn();
    const observeReminderSession = vi.fn();
    const observeTurnStart = vi.fn();
    const beginTurn = vi.fn();
    const reportAgentSession = vi.fn(async () => {});
    const emitBotAuditEvent = vi.fn();
    const observeTurnOutcome = vi.fn();

    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: vi.fn() } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:0",
      channel: { reportAgentSession } as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      memoryTurnTracker: {
        beginTurn,
        finishTurn: vi.fn(async () => {}),
        fenceReminder: vi.fn(),
        clearAgent: vi.fn(),
        observeFileWrite: vi.fn(),
      } as never,
      memoryReminder: {
        observeMainSession: observeReminderSession,
        observeTurnStart,
        observeTokenUsage: vi.fn(),
        cancelPending: vi.fn(),
        clearSession: vi.fn(),
      },
      telemetry: {
        clearTokenUsageAvailability,
        observeMainSession,
        handleProviderQuota: vi.fn(),
        recordOpTelemetry: vi.fn(),
      } as never,
      botSync: { hasBot: (id: string) => activeBots.has(id) } as never,
      diagnosticTrace: {} as never,
      log: { child: () => ({}) } as never,
      isStopping: () => stopping,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => ({ observeTurnOutcome }) as never,
      workdirFor: () => "/tmp",
      emitBotAuditEvent,
      invalidateAgentUnreadBoundary: vi.fn(),
      prepareUnreadDelivery: vi.fn(),
      resolvedCliPath: undefined,
      selfSleepScheduler: null,
      sessionFactory: vi.fn() as never,
    });

    // Removed bot is suppressed for session, turn-start, and audit events.
    managerOpts.onAgentSession?.({ agentId: "bot-rm", sessionId: "s-rm", launchId: "l-rm" });
    managerOpts.onTurnStarted?.({ agentId: "bot-rm" });
    managerOpts.onBotAuditEvent?.("bot-rm", {
      kind: "error",
      payload: { scope: "runtime", code: "err", message: "boom", model: null },
    }, { sessionId: null, launchId: null });
    expect(clearTokenUsageAvailability).not.toHaveBeenCalled();
    expect(observeMainSession).not.toHaveBeenCalled();
    expect(observeReminderSession).not.toHaveBeenCalled();
    expect(observeTurnStart).not.toHaveBeenCalled();
    expect(beginTurn).not.toHaveBeenCalled();
    expect(reportAgentSession).not.toHaveBeenCalled();
    expect(emitBotAuditEvent).not.toHaveBeenCalled();
    expect(observeTurnOutcome).not.toHaveBeenCalled();

    // Stopping daemon suppresses even live bots.
    stopping = true;
    managerOpts.onAgentSession?.({ agentId: "bot-live", sessionId: "s-1", launchId: "l-1" });
    managerOpts.onTurnStarted?.({ agentId: "bot-live" });
    managerOpts.onBotAuditEvent?.("bot-live", {
      kind: "error",
      payload: { scope: "runtime", code: "err", message: "boom", model: null },
    }, { sessionId: null, launchId: null });
    expect(reportAgentSession).not.toHaveBeenCalled();
    expect(observeTurnStart).not.toHaveBeenCalled();
    expect(beginTurn).not.toHaveBeenCalled();
    expect(emitBotAuditEvent).not.toHaveBeenCalled();
    expect(observeTurnOutcome).not.toHaveBeenCalled();

    // Live bot when not stopping emits normally.
    stopping = false;
    managerOpts.onAgentSession?.({ agentId: "bot-live", sessionId: "s-2", launchId: "l-2" });
    managerOpts.onTurnStarted?.({ agentId: "bot-live" });
    managerOpts.onBotAuditEvent?.("bot-live", {
      kind: "error",
      payload: { scope: "runtime", code: "err", message: "boom", model: null },
    }, { sessionId: null, launchId: null });
    expect(observeMainSession).toHaveBeenCalledExactlyOnceWith("bot-live", "s-2");
    expect(observeReminderSession).toHaveBeenCalledExactlyOnceWith("bot-live", "s-2");
    expect(observeTurnStart).toHaveBeenCalledExactlyOnceWith("bot-live");
    expect(beginTurn).toHaveBeenCalledExactlyOnceWith("bot-live");
    expect(reportAgentSession).toHaveBeenCalledTimes(1);
    expect(emitBotAuditEvent).toHaveBeenCalledTimes(1);
    expect(observeTurnOutcome).toHaveBeenCalledExactlyOnceWith("bot-live", false);
  });

  it(
    "A2-P1-5: registerDaemonWsHandlers delegates bot:removed to onBotRemoved and clears watchdog on agent:stop",
    () => {
    const onBotRemoved = vi.fn();
    const watchdogClear = vi.fn();
    const h = makeWsHandlersHarness({
      onBotRemoved,
      getFollowWatchdog: () => ({ clearAgent: watchdogClear }) as never,
    });

    h.fire({ type: "bot:removed", botId: "bot-rm" });
    expect(onBotRemoved).toHaveBeenCalledExactlyOnceWith("bot-rm");
    expect(watchdogClear).not.toHaveBeenCalled();

    h.fire({ type: "agent:stop", agentId: "bot-live" });
    expect(watchdogClear).toHaveBeenCalledExactlyOnceWith("bot-live");
    expect(onBotRemoved).toHaveBeenCalledTimes(1);
  });

  it("forwards ControlChannelOpenInfo to recovery.restoreLocalWork and logs on rejection", async () => {
    const restoreLocalWork = vi.fn().mockRejectedValueOnce(new Error("restore boom"));
    const openHooks: Array<(info: unknown) => void> = [];
    const h = makeWsHandlersHarness({
      channel: {
        onOpen: (fn: (info: unknown) => void) => openHooks.push(fn),
      },
      recovery: {
        restoreLocalWork,
        resyncPendingDiagnostics: async () => {},
        bumpServerWakeEpoch: vi.fn(),
        bumpLocalMessageEpoch: vi.fn(),
        clearInterruptedTurnBestEffort: vi.fn(),
      } as never,
    });
    const openInfo = { isInitialConnect: false, disconnectedDurationMs: 125_000 };
    for (const hook of openHooks) hook(openInfo);
    await vi.waitFor(() => {
      expect(h.log.warn).toHaveBeenCalledWith("local work restore failed", {
        error: "Error: restore boom",
      });
    });
    expect(restoreLocalWork).toHaveBeenCalledExactlyOnceWith(openInfo);
  });

  it("A2-P1-2 R3: idle & locallyStopped cleanup for removed bot clears scheduler/router with 0 WS frames", () => {
    const observeAgentActivity = vi.fn();
    const clearActiveTurn = vi.fn();
    const observeRuntimeActivity = vi.fn();
    const recordAgentActivity = vi.fn();
    const reportAgentActivity = vi.fn();
    const clearMemoryTurn = vi.fn();
    const markLocallyStopped = vi.fn();
    const observeWorkloadActivity = vi.fn();

    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: vi.fn() } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:0",
      channel: { recordAgentActivity } as never,
      inboxAckBeacons: { clearActiveTurn } as never,
      timeline: {} as never,
      memoryTurnTracker: { clearAgent: clearMemoryTurn } as never,
      telemetry: {
        activeRuntimeTracker: { observeActivity: observeRuntimeActivity },
        reportAgentActivity,
        handleProviderQuota: vi.fn(),
        recordOpTelemetry: vi.fn(),
      } as never,
      botSync: { hasBot: () => false } as never,
      diagnosticTrace: {} as never,
      log: { child: () => ({}) } as never,
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => ({ markLocallyStopped }) as never,
      getFollowWatchdog: () => null,
      workdirFor: () => "/tmp",
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      prepareUnreadDelivery: vi.fn(),
      resolvedCliPath: undefined,
      selfSleepScheduler: { observeAgentActivity, observeWorkloadActivity } as never,
      sessionFactory: vi.fn() as never,
    });

    managerOpts.onWorkloadActivity?.({
      workloadId: "bot-rm", ownerAgentId: "bot-rm", kind: "main", state: "idle",
      effectiveState: "idle", mainState: "idle", stateChanged: true, mainStateChanged: true,
      backendId: null, model: null,
    });
    managerOpts.onAgentLocallyStopped?.({ agentId: "bot-rm", reason: "stop" });

    expect(observeWorkloadActivity).toHaveBeenCalledExactlyOnceWith("bot-rm", false);
    expect(clearActiveTurn).toHaveBeenCalledExactlyOnceWith("bot-rm");
    expect(observeRuntimeActivity).toHaveBeenCalledTimes(1);
    expect(recordAgentActivity).toHaveBeenCalledExactlyOnceWith("bot-rm", "idle");
    expect(reportAgentActivity).not.toHaveBeenCalled();
    expect(clearMemoryTurn).toHaveBeenCalledExactlyOnceWith("bot-rm");
    expect(markLocallyStopped).toHaveBeenCalledExactlyOnceWith("bot-rm");
  });

  it("createSidechatCoordinator handles fallback seeding, non-owner wakes, and fencing", async () => {
    const { createSidechatCoordinator } = await import("./sidechat-coordinator.js");
    const ensureBotRuntime = vi.fn(async () => { throw new Error("offline"); });
    const seedBotRuntimeFallback = vi.fn();
    const wakeOrCreateSidechatClone = vi.fn<() => Promise<boolean>>();
    const wakeAcks: Array<Record<string, unknown>> = [];
    let ownerHandle: string | undefined = "other#9999";
    let runtimePresent = false;
    let fenceStatus: "ok" | "stopped" = "ok";
    const sidechat = createSidechatCoordinator({
      botSync: {
        getBot: () => (runtimePresent
          ? { name: "B", discriminator: "0001", runtime: "claude" }
          : { name: "B", discriminator: "0001" }),
        ensureBotRuntime,
        seedBotRuntimeFallback,
      },
      localClones: {
        store: { findByOwnerDmChannelId: () => null } as never,
        wakeOrCreateSidechatClone,
      },
      resolveOwnerHandle: () => ownerHandle,
      botWriteFence: {
        capture: (botId) => ({ botId, lifecycleEpoch: 0 }),
        check: () => fenceStatus,
      },
      getChannel: () => ({
        reportWakeAck: async (info) => { wakeAcks.push(info); },
      }),
    });
    const wakeCmd = {
      type: "agent:wake" as const,
      agentId: "bot-1",
      launchId: "l-1",
      config: {
        version: 1 as const,
        runtime: "claude" as const,
        model: { kind: "default" as const },
        mode: { kind: "default" as const },
      },
      unreadNotice: { kind: "unread_notice" as const, channelId: "ch_1", channel: "/.dm/gus#1813/#1", latestSeq: 1 },
    };

    // 1. Non-owner DM wake returns false immediately.
    expect(await sidechat.tryHandleWake(wakeCmd)).toBe(false);
    expect(ensureBotRuntime).not.toHaveBeenCalled();

    // 2. Missing runtime triggers ensureBotRuntime -> catches -> seeds fallback; !routed reports error ack.
    ownerHandle = "gus#1813";
    wakeOrCreateSidechatClone.mockResolvedValueOnce(false);
    expect(await sidechat.tryHandleWake(wakeCmd)).toBe(true);
    expect(ensureBotRuntime).toHaveBeenCalledWith("bot-1");
    expect(seedBotRuntimeFallback).toHaveBeenCalledTimes(1);
    expect(wakeAcks.at(-1)).toMatchObject({
      agentId: "bot-1",
      launchId: "l-1",
      status: "error",
      error: { message: expect.stringMatching(/Sidechat clone unavailable/) },
    });

    // 3. !routed acks ok when fence tripped to stopped mid-await.
    runtimePresent = true;
    wakeOrCreateSidechatClone.mockImplementationOnce(async () => {
      fenceStatus = "stopped";
      return false;
    });
    expect(await sidechat.tryHandleWake(wakeCmd)).toBe(true);
    expect(wakeAcks.at(-1)).toEqual({ agentId: "bot-1", launchId: "l-1", status: "ok" });

    // 4. Genuine error while fence is still ok reports error ack cleanly.
    fenceStatus = "ok";
    wakeOrCreateSidechatClone.mockRejectedValueOnce(new Error("clone_disk_full"));
    expect(await sidechat.tryHandleWake(wakeCmd)).toBe(true);
    expect(wakeAcks.at(-1)).toMatchObject({
      agentId: "bot-1",
      launchId: "l-1",
      status: "error",
      error: { message: "clone_disk_full" },
    });
  });

  it("converges IM triggers past 3+ concurrent mutations and filters removed bots", async () => {
    const syncTriggers = vi.fn();
    const activeBots = new Set(["bot_keep"]);
    const gates = [makeDeferred<Response>(), makeDeferred<Response>(), makeDeferred<Response>()];
    const syncEndpoint = mockImTriggersFetch([
      () => gates[0]!.promise,
      () => gates[1]!.promise,
      () => gates[2]!.promise,
      () => Response.json({
        triggers: [
          {
            triggerId: "t_keep",
            botId: "bot_keep",
            provider: "wechat",
            name: "Keep",
            enabled: true,
            accessPolicy: "allowlist",
            allowedSenders: ["u1"],
            instruction: "",
          },
          {
            triggerId: "t_gone",
            botId: "bot_removed",
            provider: "wechat",
            name: "Gone",
            enabled: true,
            accessPolicy: "allowlist",
            allowedSenders: ["u1"],
            instruction: "",
          },
        ],
      }),
    ]);

    const ws = makeWsHandlersHarness({
      imConnectorManager: {
        handleCommand: vi.fn(async () => {}),
        hasTrigger: () => false,
        syncTriggers,
      } as never,
      botSync: {
        hasBot: (id: string) => activeBots.has(id),
        isBotCacheReady: () => true,
        getBot: vi.fn(),
        handleBotFrame: vi.fn(() => true),
      } as never,
      imTriggerSyncRetryDelaysMs: [10, 20],
    });

    // 1. Trigger 3 consecutive generation mutations mid-flight (past old IM_TRIGGER_SYNC_MAX_GEN_RETRIES=2 cliff!).
    ws.emitOpen();
    await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(1));
    ws.dispatch({ type: "im:qr_start", requestId: "r1", botId: "bot_keep", triggerId: "t_keep", provider: "wechat" });
    gates[0]!.resolve(Response.json({ triggers: [] }));
    await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(2));

    ws.dispatch({
      type: "im:config_sync", botId: "bot_keep", triggerId: "t_other", provider: "gmail", action: "delete",
    });
    gates[1]!.resolve(Response.json({ triggers: [] }));
    await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(3));

    ws.dispatch({
      type: "im:config_sync", botId: "bot_keep", triggerId: "t_other2", provider: "gmail", action: "delete",
    });
    gates[2]!.resolve(Response.json({ triggers: [] }));
    await vi.waitFor(() => expect(syncEndpoint.getCalls()).toBe(4));

    // 2. Converges cleanly AND filters out bot_removed so removed-bot connector cannot resurrect!
    await vi.waitFor(() => expect(syncTriggers).toHaveBeenCalledTimes(1));
    expect(syncTriggers).toHaveBeenCalledWith([
      expect.objectContaining({ triggerId: "t_keep", botId: "bot_keep" }),
    ]);
  });

  it(
    "handles accounts:manage errors, sidechat delete/rename, teardown pin errors, and runtime update errors",
    async () => {
    const reportAccountsResult = vi.fn();
    const deleteClone = vi.fn(async () => { throw new Error("disk_busy"); });
    const syncOwnerDmThreadTitle = vi.fn();
    const handleRuntimeUpdate = vi.fn(async () => { throw new Error("update_failed"); });

    const wsNoAccounts = makeWsHandlersHarness({
      channel: { reportAccountsResult },
      peerKeyPinStore: { clear: () => { throw new Error("pin_err"); } } as never,
      getLocalClones: () => ({
        runtime: {
          store: {
            removePendingOwnerDmDelete: vi.fn(),
            findByOwnerDmChannelId: () => ({ deleted: false, record: { handle: "c1" } }),
          },
          deleteClone,
          syncOwnerDmThreadTitle,
        },
      }) as never,
      opts: { serverUrl: "https://alook.test", machineKey: "cmk_test", handleRuntimeUpdate },
    });

    wsNoAccounts.dispatch({ type: "accounts:manage", requestId: "req_no_acct", operation: { action: "list" } });
    wsNoAccounts.dispatch({ type: "local_clones:teardown_remote", agentId: "bot_1" });
    wsNoAccounts.dispatch({ type: "sidechat:deleted", botId: "bot_1", channelId: "ch_1" });
    wsNoAccounts.dispatch({ type: "sidechat:renamed", botId: "bot_1", channelId: "ch_1", name: "Renamed" });
    wsNoAccounts.dispatch({ type: "machine:update_runtime", runtimeId: "claude" });
    await vi.waitFor(() => expect(reportAccountsResult).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: "req_no_acct",
        error: expect.objectContaining({ code: "ACCOUNTS_UNAVAILABLE" }),
      }),
    ));
    expect(syncOwnerDmThreadTitle).toHaveBeenCalledWith("bot_1", "ch_1", "Renamed");
    await vi.waitFor(() => expect(wsNoAccounts.log.warn).toHaveBeenCalledWith(
      "runtime update command failed", expect.objectContaining({ runtimeId: "claude" }),
    ));

    const reportAccountsErr = vi.fn();
    const wsErrAccounts = makeWsHandlersHarness({
      channel: { reportAccountsResult: reportAccountsErr },
      accountsService: {
        handleManage: vi.fn(async () => { throw new Error("boom"); }),
        buildSnapshot: () => ({ revision: 3, pools: [] }),
        shouldPushInitialSnapshot: () => false,
      },
    });
    wsErrAccounts.dispatch({ type: "accounts:manage", requestId: "req_err", operation: { action: "list" } });
    await vi.waitFor(() => expect(reportAccountsErr).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req_err", snapshot: { revision: 3, pools: [] } }),
    ));
  });

  it(
    "re-syncs IM triggers for offline-added bots on reconnect when GET /im-triggers resolves before GET /bots",
    async () => {
    const origFetch = globalThis.fetch;
    const stop = new AbortController();
    const syncTriggers = vi.fn();
    let botsCall = 0;
    let imCalls = 0;
    const reconnectBotsGate = makeDeferred<Response>();

    const makeTrigger = (triggerId: string, botId: string) => ({
      triggerId,
      botId,
      provider: "wechat",
      name: triggerId,
      enabled: true,
      accessPolicy: "allowlist",
      allowedSenders: ["u1"],
      instruction: "",
    });
    const makeBotRecord = (id: string) => ({
      id,
      name: id,
      discriminator: "0001",
      runtime: "codex",
    });

    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/community/daemon/bots")) {
        botsCall += 1;
        if (botsCall === 1) return Response.json({ bots: [makeBotRecord("bot_existing")] });
        return reconnectBotsGate.promise;
      }
      if (url.endsWith("/api/community/daemon/im-triggers")) {
        imCalls += 1;
        return Response.json({
          triggers: [
            makeTrigger("t_existing", "bot_existing"),
            makeTrigger("t_offline", "bot_offline_added"),
          ],
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      let wsRef: ReturnType<typeof makeWsHandlersHarness> | null = null;
      const botSync = createDaemonBotSync({
        serverUrl: "https://alook.test",
        machineKey: "cmk_test",
        stopSignal: stop.signal,
        log: makeLog() as never,
        timeline: { pendingIdleResetEvents: () => [] } as never,
        isStopping: () => false,
        getBroker: () => null,
        getManager: () => null,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        onBotsAdded: () => wsRef?.handlers.onBotsCacheAdded(),
      });

      wsRef = makeWsHandlersHarness({
        stopSignal: stop.signal,
        botSync,
        imConnectorManager: {
          handleCommand: vi.fn(async () => {}),
          hasTrigger: () => false,
          syncTriggers,
        } as never,
        recovery: {
          restoreLocalWork: async () => {
            await botSync.coldStartWarmup();
          },
          resyncPendingDiagnostics: async () => {},
          bumpServerWakeEpoch: vi.fn(),
          bumpLocalMessageEpoch: vi.fn(),
          clearInterruptedTurnBestEffort: vi.fn(),
        } as never,
      });

      // 1. Initial session populates botCacheReady = true with only bot_existing.
      await expect(botSync.coldStartWarmup()).resolves.toBe(true);
      expect(botSync.isBotCacheReady()).toBe(true);
      expect(botSync.hasBot("bot_offline_added")).toBe(false);

      // 2. Disconnect, then reconnect: GET /im-triggers resolves BEFORE GET /bots finishes.
      wsRef.emitClose();
      wsRef.emitOpen();
      await vi.waitFor(() => expect(imCalls).toBe(1));
      await vi.waitFor(() => expect(syncTriggers).toHaveBeenCalledTimes(1));
      expect(syncTriggers).toHaveBeenLastCalledWith([
        expect.objectContaining({ triggerId: "t_existing", botId: "bot_existing" }),
      ]);

      // 3. GET /bots now completes with bot_offline_added -> automatically re-syncs IM triggers!
      reconnectBotsGate.resolve(Response.json({
        bots: [makeBotRecord("bot_existing"), makeBotRecord("bot_offline_added")],
      }));
      await vi.waitFor(() => expect(imCalls).toBe(2));
      await vi.waitFor(() => expect(syncTriggers).toHaveBeenCalledTimes(2));
      expect(syncTriggers).toHaveBeenLastCalledWith([
        expect.objectContaining({ triggerId: "t_existing", botId: "bot_existing" }),
        expect.objectContaining({ triggerId: "t_offline", botId: "bot_offline_added" }),
      ]);
    } finally {
      stop.abort();
      globalThis.fetch = origFetch;
    }
  });

  it("onAgentTeardown cascades stop/model_switch/crash/stalled while preserving reset and idle_stop", async () => {
    const hibernateAgentClones = vi.fn(async () => {});
    const { fakeSession } = await import("../test-utils/daemon-test-harness.js");
    const { AgentProcessManager } = await import("../manager/index.js");
    const { makeRuntimeConfig } = await import("@alook/shared");

    const opts = createDaemonManagerOptions({
      opts: {
        driverFor: () => ({ id: "codex" }) as never,
        capabilities: [],
        agentCliPath: undefined,
      },
      resolvedCliPath: undefined,
      workdirFor: () => "/tmp/w",
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:1",
      channel: {
        reportAgentSession: vi.fn(),
        recordAgentActivity: vi.fn(),
        clearWaitingForPull: vi.fn(),
        releaseInFlight: vi.fn(),
      } as never,
      inboxAckBeacons: { clearActiveTurn: vi.fn() } as never,
      timeline: {
        fenceSession: vi.fn(),
        forgetSession: () => true,
        setSession: () => true,
        resumeSessionId: () => null,
      } as never,
      telemetry: {
        clearTokenUsageAvailability: vi.fn(),
        observeMainSession: vi.fn(),
        activeRuntimeTracker: { observeActivity: vi.fn(), checkpointWorker: vi.fn() },
        reportAgentActivity: vi.fn(),
        refreshMachineQuota: vi.fn(),
        startActivityReassert: vi.fn(),
        stopActivityReassert: vi.fn(),
        observeSuccessfulTurn: vi.fn(),
        recordTurnEndReason: vi.fn(),
        syncDailyUsage: vi.fn(),
        setTokenUsageAvailability: vi.fn(),
        recordTokenUsage: vi.fn(),
        recordContextUsage: vi.fn(),
        handleProviderQuota: vi.fn(),
        recordOpTelemetry: vi.fn(),
        clearContextUsage: vi.fn(),
        clearContextLimit: vi.fn(),
      } as never,
      botSync: {
        hasBot: () => true,
        getBot: () => ({ name: "B", discriminator: "0001", runtime: "codex" }),
        getEnrolledKey: () => "rk",
      } as never,
      localClones: { hibernateAgentClones, hasWorkingClones: () => false } as never,
      selfSleepScheduler: null,
      diagnosticTrace: { source: null },
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      sessionFactory: (() => {
        throw new Error("unused");
      }) as never,
      prepareUnreadDelivery: (async () => ({ kind: "skip" as const })) as never,
      log: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } as never,
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => null,
    });

    // 1. Direct reason matrix on wired onAgentTeardown.
    await opts.onAgentTeardown?.("bot-1", "stop");
    expect(hibernateAgentClones).toHaveBeenLastCalledWith("bot-1", { clearRecovery: true });
    await opts.onAgentTeardown?.("bot-1", "model_switch");
    expect(hibernateAgentClones).toHaveBeenLastCalledWith("bot-1", { skipPinned: true });
    await opts.onAgentTeardown?.("bot-1", "stalled");
    expect(hibernateAgentClones).toHaveBeenLastCalledWith("bot-1");
    await opts.onAgentTeardown?.("bot-1", "force_exit");
    expect(hibernateAgentClones).toHaveBeenLastCalledWith("bot-1");
    await opts.onAgentTeardown?.("bot-1", "crash");
    expect(hibernateAgentClones).toHaveBeenLastCalledWith("bot-1");

    hibernateAgentClones.mockClear();
    await opts.onAgentTeardown?.("bot-1", "reset");
    await opts.onAgentTeardown?.("bot-1", "nap");
    await opts.onAgentTeardown?.("bot-1", "runtime_config");
    expect(hibernateAgentClones).not.toHaveBeenCalled();

    // 2. Real AgentProcessManager: hard_reset (resetSession) & idle_stop NEVER hibernate clones; stop DOES!
    const sessions: Array<ReturnType<typeof fakeSession>> = [];
    const manager = new AgentProcessManager({
      ...opts,
      idleTimeoutMs: 50,
      sessionFactory: () => {
        const s = fakeSession({ closeOnStop: true, immediateStart: true });
        sessions.push(s);
        return s as never;
      },
    });
    try {
      const cfg = makeRuntimeConfig({ runtime: "codex" });
      manager.register("bot-1", { runtimeConfig: cfg, launchId: "l1" });
      manager.deliver("bot-1", { id: "m1", text: "hi" });
      await vi.waitFor(() => expect(sessions).toHaveLength(1));

      // resetSession (hard_reset / commit --reset) preserves clones (zero spurious "stop" teardown).
      await manager.resetSession("bot-1", { runtimeConfig: cfg, launchId: "l2" });
      expect(hibernateAgentClones).not.toHaveBeenCalled();

      // Wake again and stop -> cascades clearRecovery: true!
      manager.deliver("bot-1", { id: "m2", text: "hi2" });
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
      await manager.stop("bot-1");
      expect(hibernateAgentClones).toHaveBeenCalledWith("bot-1", { clearRecovery: true });
    } finally {
      await manager.stopAll();
    }
  });

  it("syncs daily usage on onTurnCompleted when endReason is omitted without calling recordTurnEndReason", () => {
    const syncDailyUsage = vi.fn();
    const recordTurnEndReason = vi.fn();
    const checkpointWorker = vi.fn();
    const opts = createDaemonManagerOptions({
      opts: { capabilities: [], runtimeReport: [] } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:1",
      resolvedCliPath: undefined,
      timeline: {} as never,
      workdirFor: () => "/tmp",
      channel: { clearWaitingForPull: vi.fn(), recordAgentActivity: vi.fn() } as never,
      inboxAckBeacons: { clearActiveTurn: vi.fn() } as never,
      telemetry: {
        activeRuntimeTracker: { observeActivity: vi.fn(), checkpointWorker },
        observeSuccessfulTurn: vi.fn(),
        recordTurnEndReason,
        syncDailyUsage,
        reportAgentActivity: vi.fn(),
        refreshMachineQuota: vi.fn(),
        startActivityReassert: vi.fn(),
        stopActivityReassert: vi.fn(),
      } as never,
      botSync: { hasBot: () => true } as never,
      localClones: undefined,
      selfSleepScheduler: null,
      diagnosticTrace: { source: null },
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary: vi.fn(),
      sessionFactory: (() => {
        throw new Error("unused");
      }) as never,
      prepareUnreadDelivery: (async () => ({ kind: "skip" as const })) as never,
      log: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } as never,
      isStopping: () => false,
      getManager: () => null,
      getRouter: () => null,
      getFollowWatchdog: () => null,
    });

    opts.onTurnCompleted?.({
      agentId: "bot-1",
      ok: true,
      interrupted: false,
      sessionClosing: false,
      sessionId: "s1",
      launchId: "l1",
    });
    expect(checkpointWorker).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(recordTurnEndReason).not.toHaveBeenCalled();
    expect(syncDailyUsage).toHaveBeenCalledExactlyOnceWith("bot-1");
  });
});
