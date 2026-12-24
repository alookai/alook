import { describe, expect, it, vi } from "vitest";
import { createEffectiveActivitySync } from "./daemon-manager-wiring.js";
import { deliverToRegisteredAgent } from "./daemon-recovery.js";
import { createDaemonCredentialProxyOptions, createDaemonLocalServices } from "./daemon-unread-wiring.js";
import { registerDaemonWsHandlers } from "./daemon-ws-handlers.js";

function makeSyncHarness(options?: {
  hasWorkingClones?: boolean;
  hasLiveSession?: boolean;
}) {
  let hasWorkingClones = options?.hasWorkingClones ?? false;
  let hasLiveSession = options?.hasLiveSession ?? true;
  const reportAgentActivity = vi.fn();
  const refreshMachineQuota = vi.fn();
  const startActivityReassert = vi.fn();
  const stopActivityReassert = vi.fn();
  const markLocallyStarted = vi.fn();
  const markLocallyStopped = vi.fn();
  const followObserve = vi.fn();
  const livenessObserve = vi.fn();
  const livenessClear = vi.fn();

  const sync = createEffectiveActivitySync({
    isStopping: () => false,
    telemetry: {
      reportAgentActivity,
      refreshMachineQuota,
      startActivityReassert,
      stopActivityReassert,
    } as never,
    getManager: () => ({
      agentActivity: () => "idle",
      agentBackendId: () => "codex-cli",
      agentCurrentModel: () => "gpt-5",
      hasLiveSession: () => hasLiveSession,
    } as never),
    getRouter: () => ({
      markLocallyStarted,
      markLocallyStopped,
    } as never),
    getFollowWatchdog: () => ({
      observeAgentActivity: followObserve,
    } as never),
    getLivenessReminder: () => ({
      observeActivity: livenessObserve,
      clearAgent: livenessClear,
    }),
    getLocalClones: () => ({
      hasWorkingClones: () => hasWorkingClones,
      activeBackendId: () => null,
      activeModel: () => null,
    } as never),
  });

  return {
    sync,
    setHasWorkingClones: (value: boolean) => { hasWorkingClones = value; },
    setHasLiveSession: (value: boolean) => { hasLiveSession = value; },
    reportAgentActivity,
    refreshMachineQuota,
    startActivityReassert,
    stopActivityReassert,
    markLocallyStarted,
    markLocallyStopped,
    followObserve,
    livenessObserve,
    livenessClear,
  };
}

describe("createEffectiveActivitySync", () => {
  it("stops activity reassert and does not mark locally started when parent transitions to stopping with 0 working clones", () => {
    const h = makeSyncHarness({ hasWorkingClones: false });

    h.sync("bot-1", "parent", "stopping");

    expect(h.reportAgentActivity).toHaveBeenCalledWith({ agentId: "bot-1", state: "stopping" });
    expect(h.stopActivityReassert).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(h.startActivityReassert).not.toHaveBeenCalled();
    expect(h.markLocallyStarted).not.toHaveBeenCalled();
    expect(h.refreshMachineQuota).not.toHaveBeenCalled();
    expect(h.followObserve).toHaveBeenCalledWith("bot-1", true);
  });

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

    expect(h.reportAgentActivity).toHaveBeenCalledWith({ agentId: "bot-1", state: "running" });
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

    // Clone starts, parent becomes idle -> effective state remains running (idempotent liveness sync, no extra WS emit).
    h.setHasWorkingClones(true);
    h.sync("bot-1", "clone");
    h.sync("bot-1", "parent", "idle");
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(2);
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", true);

    // Clone finishes while parent is idle -> effective state transitions to idle -> cancels liveness.
    h.setHasWorkingClones(false);
    h.sync("bot-1", "clone");
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", false);
  });

  it("self-heals liveness tracking when fire() auto-clears during resetting while effective state stays running", () => {
    const h = makeSyncHarness({ hasWorkingClones: false });

    h.sync("bot-1", "parent", "running");
    expect(h.reportAgentActivity).toHaveBeenCalledTimes(1);
    expect(h.livenessObserve).toHaveBeenCalledTimes(1);

    // Simulate fire() auto-clearing livenessReminder during transient resetting without changing lastEffectiveState.
    // Next running sync (e.g., clone starts or parent stays running) returns false (no spurious WS emit)
    // but still re-arms livenessReminder via idempotent observeActivity(agentId, true).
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
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as never,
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
    const accepted = deliverToRegisteredAgent(
      { deliver: () => true, snapshot: () => ({ agents: {} }) } as never,
      "bot-1",
      { id: "m1", text: "hi" },
    );
    expect(accepted).toBe(true);

    const queued = deliverToRegisteredAgent(
      {
        deliver: () => false,
        snapshot: () => ({ agents: { "bot-1": { inbox: [{ id: "m2", text: "hi" }] } } }),
      } as never,
      "bot-1",
      { id: "m2", text: "hi" },
    );
    expect(queued).toBe(true);

    const rejected = deliverToRegisteredAgent(
      {
        deliver: () => false,
        snapshot: () => ({ agents: { "bot-1": { inbox: [] } } }),
      } as never,
      "bot-1",
      { id: "m3", text: "hi" },
    );
    expect(rejected).toBe(false);
  });

  it("clears livenessReminder and fires onBotStopped on agent:stop, fires onBotRemoved on bot:removed, and preserves agent:reset", () => {
    const commandHandlers: Array<(cmd: unknown) => unknown> = [];
    const livenessClear = vi.fn();
    const onBotStopped = vi.fn();
    const onBotRemoved = vi.fn();

    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.test", machineKey: "cmk_test" },
      channel: {
        onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
        onWakeDesiredAdvance: vi.fn(),
        onOpen: vi.fn(),
      } as never,
      imConnectorManager: {} as never,
      workThreads: {} as never,
      localPiiStore: {} as never,
      inboxAckBeacons: { clearAgent: vi.fn() } as never,
      selfSleepScheduler: null,
      botSync: { handleBotFrame: vi.fn() } as never,
      recovery: {
        bumpServerWakeEpoch: vi.fn(),
        bumpLocalMessageEpoch: vi.fn(),
        clearInterruptedTurnBestEffort: vi.fn(),
      } as never,
      stopSignal: new AbortController().signal,
      log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      isStopping: () => false,
      getFollowWatchdog: () => null,
      getLivenessReminder: () => ({ clearAgent: livenessClear }),
      onBotStopped,
      onBotRemoved,
      invalidateAgentUnreadBoundary: vi.fn(),
      refreshMachineQuotas: vi.fn(),
    });

    for (const fn of commandHandlers) fn({ type: "agent:reset", agentId: "bot-1" });
    expect(livenessClear).not.toHaveBeenCalled();
    expect(onBotStopped).not.toHaveBeenCalled();
    expect(onBotRemoved).not.toHaveBeenCalled();

    for (const fn of commandHandlers) fn({ type: "agent:stop", agentId: "bot-1" });
    expect(livenessClear).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(onBotStopped).toHaveBeenCalledExactlyOnceWith("bot-1");
    expect(onBotRemoved).not.toHaveBeenCalled();

    for (const fn of commandHandlers) fn({ type: "bot:removed", botId: "bot-2" });
    expect(livenessClear).toHaveBeenCalledTimes(1);
    expect(onBotStopped).toHaveBeenCalledTimes(1);
    expect(onBotRemoved).toHaveBeenCalledExactlyOnceWith("bot-2");
  });
});

describe("daemon secret scrubbing on onResetError and machine:tunnel_req failure", () => {
  it("scrubs secrets and caps length in memory.onResetError before logging and emitting audit event", () => {
    const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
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

    const rawSecret = "reset failed aac_secret123456 ghp_secretToken998877 https://user:pw@host.test/a " + "z".repeat(3000);
    services.memory.onResetError("bot-1", new Error(rawSecret));

    const logged = log.error.mock.calls[0]?.[1] as { error: string };
    const audited = emitBotAuditEvent.mock.calls[0]?.[1] as { payload: { message: string } };
    for (const text of [logged.error, audited.payload.message]) {
      expect(text).not.toContain("aac_secret123456");
      expect(text).not.toContain("ghp_secretToken998877");
      expect(text).not.toContain("user:pw");
      expect(text.length).toBeLessThanOrEqual(2000);
    }
  });

  it("returns generic internal error on machine:tunnel_req rpc rejection while logging scrubbed error locally", async () => {
    const commandHandlers: Array<(cmd: unknown) => unknown> = [];
    const reportMachineTunnelRes = vi.fn();
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const handleTunnelReq = vi.fn().mockRejectedValue(
      new Error("rpc blew up Bearer superSecretToken123 cmk_machineSecret99"),
    );

    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.test", machineKey: "cmk_test" },
      channel: {
        onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
        onWakeDesiredAdvance: vi.fn(),
        onOpen: vi.fn(),
        reportMachineTunnelRes,
      } as never,
      imConnectorManager: {} as never,
      workThreads: {} as never,
      localPiiStore: {} as never,
      inboxAckBeacons: {} as never,
      selfSleepScheduler: null,
      botSync: { getBot: vi.fn(), handleBotFrame: vi.fn() } as never,
      recovery: {} as never,
      stopSignal: new AbortController().signal,
      log: log as never,
      isStopping: () => false,
      getFollowWatchdog: () => null,
      getLocalClones: () => ({ handleTunnelReq } as never),
      invalidateAgentUnreadBoundary: vi.fn(),
      refreshMachineQuotas: vi.fn(),
    });

    const cmd = { type: "machine:tunnel_req", kind: "rpc", requestId: "req_1", agentId: "bot_1" };
    for (const handler of commandHandlers) {
      if (handler(cmd)) break;
    }
    await vi.waitFor(() => expect(reportMachineTunnelRes).toHaveBeenCalledOnce());

    expect(reportMachineTunnelRes).toHaveBeenCalledWith({
      type: "machine:tunnel_res",
      requestId: "req_1",
      status: 500,
      error: "internal error",
      code: "internal_error",
    });
    const warnMeta = log.warn.mock.calls.find(([msg]) => msg === "machine tunnel rpc failed")?.[1] as { error: string };
    expect(warnMeta?.error).toBeDefined();
    expect(warnMeta.error).not.toContain("superSecretToken123");
    expect(warnMeta.error).not.toContain("cmk_machineSecret99");
  });
});
