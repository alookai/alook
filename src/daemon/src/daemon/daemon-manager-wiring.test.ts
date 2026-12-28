import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import { createDaemonManagerOptions, createDaemonRouter, createEffectiveActivitySync } from "./daemon-manager-wiring.js";
import { deliverToRegisteredAgent } from "./daemon-recovery.js";
import { createDaemonCredentialProxyOptions, createDaemonLocalServices } from "./daemon-unread-wiring.js";
import { registerDaemonWsHandlers } from "./daemon-ws-handlers.js";

function makeSyncHarness(options?: {
  hasWorkingClones?: boolean;
  hasLiveSession?: boolean;
  parentActivity?: "idle" | "starting" | "running" | "stopping";
}) {
  let hasWorkingClones = options?.hasWorkingClones ?? false;
  let hasLiveSession = options?.hasLiveSession ?? true;
  let parentActivity: "idle" | "starting" | "running" | "stopping" = options?.parentActivity ?? "idle";
  const reportAgentActivity = vi.fn();
  const refreshMachineQuota = vi.fn();
  const startActivityReassert = vi.fn();
  const stopActivityReassert = vi.fn();
  const markLocallyStarted = vi.fn();
  const markLocallyStopped = vi.fn();
  const followObserve = vi.fn();
  const livenessObserve = vi.fn();
  const livenessClear = vi.fn();

  const rawSync = createEffectiveActivitySync({
    isStopping: () => false,
    telemetry: {
      reportAgentActivity,
      refreshMachineQuota,
      startActivityReassert,
      stopActivityReassert,
    } as never,
    getManager: () => ({
      agentActivity: () => parentActivity,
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

  const sync = Object.assign(
    (
      agentId: string,
      source: "parent" | "clone",
      parentStateOverride?: "idle" | "starting" | "running" | "stopping",
      backendIdOverride?: never,
    ) => {
      if (source === "parent" && parentStateOverride !== undefined) {
        parentActivity = parentStateOverride;
      }
      return rawSync(agentId, source, parentStateOverride, backendIdOverride);
    },
    { clearAgent: rawSync.clearAgent },
  );

  return {
    sync,
    setHasWorkingClones: (value: boolean) => { hasWorkingClones = value; },
    setHasLiveSession: (value: boolean) => { hasLiveSession = value; },
    setParentActivity: (value: "idle" | "starting" | "running" | "stopping") => { parentActivity = value; },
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

    expect(h.reportAgentActivity).toHaveBeenCalledWith({
      agentId: "bot-1",
      state: "stopping",
      mainState: "stopping",
    });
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

    expect(h.reportAgentActivity).toHaveBeenCalledWith({
      agentId: "bot-1",
      state: "running",
      mainState: "stopping",
    });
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
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith({
      agentId: "bot-1",
      state: "running",
      mainState: "idle",
    });
    expect(h.livenessObserve).toHaveBeenLastCalledWith("bot-1", true);

    // Parent wakes again while clone is still working -> emits mainState:"running" without re-running start hooks.
    expect(h.sync("bot-1", "parent", "running")).toBe(true);
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith({
      agentId: "bot-1",
      state: "running",
      mainState: "running",
    });
    expect(h.markLocallyStarted).toHaveBeenCalledTimes(2);

    // Parent returns to idle and clone finishes -> effective state transitions to idle -> cancels liveness.
    h.sync("bot-1", "parent", "idle");
    h.setHasWorkingClones(false);
    h.sync("bot-1", "clone");
    expect(h.reportAgentActivity).toHaveBeenLastCalledWith({
      agentId: "bot-1",
      state: "idle",
      mainState: "idle",
    });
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

  it("hibernates unpinned clones on config-changing agent:reset and machine:reset_all", () => {
    const commandHandlers: Array<(cmd: unknown) => unknown> = [];
    const onBotCommand = vi.fn(async () => undefined);
    const configs = new Map<string, Record<string, unknown>>([
      ["bot-1", {
        version: 1,
        runtime: "codex-cli",
        model: { kind: "named", name: "gpt-5" },
        mode: { kind: "default" },
        reasoningEffort: "medium",
        runtimeConfigRevision: 1,
      }],
    ]);

    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.test", machineKey: "cmk_test" },
      channel: {
        onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
        onWakeDesiredAdvance: vi.fn(),
        onOpen: vi.fn(),
      } as never,
      imConnectorManager: {} as never,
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
      getManager: () => ({ agentRuntimeConfig: (id: string) => configs.get(id) }) as never,
      getLocalClones: () => ({ onBotCommand }) as never,
      invalidateAgentUnreadBoundary: vi.fn(),
      refreshMachineQuotas: vi.fn(),
    });

    const fire = (cmd: unknown) => {
      for (const fn of commandHandlers) fn(cmd);
    };

    // 1. Same-config agent:reset (even with provider stripped from current or reordered keys)
    //    and stale revisions (nextRev < curRev) do NOT hibernate live clones.
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l1",
      config: {
        ...configs.get("bot-1"),
        provider: { kind: "custom", apiUrl: "https://x.test", apiKey: "k" },
      },
    });
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l1-stale",
      config: { ...configs.get("bot-1"), runtime: "claude", runtimeConfigRevision: 0 },
    });
    fire({
      type: "agent:runtime_config_update",
      agentId: "bot-1",
      config: { ...configs.get("bot-1"), runtime: "claude", runtimeConfigRevision: 0 },
    });
    expect(onBotCommand).not.toHaveBeenCalled();

    // 2. Provider/runtime switch via agent:reset hibernates unpinned clones via onBotCommand("model_switch").
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l2",
      config: { ...configs.get("bot-1"), runtime: "claude" },
    });
    expect(onBotCommand).toHaveBeenCalledWith("bot-1", "model_switch");

    // 3. Revision, reasoningEffort, model (named/default), mode, runtime_config_update, or
    //    uninitialized-bot config changes hibernate unpinned clones.
    onBotCommand.mockClear();
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l3",
      config: { ...configs.get("bot-1"), runtimeConfigRevision: 2 },
    });
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l4",
      config: { ...configs.get("bot-1"), reasoningEffort: "high" },
    });
    fire({
      type: "agent:reset",
      agentId: "bot-1",
      launchId: "l5",
      config: { ...configs.get("bot-1"), model: { kind: "default" } },
    });
    fire({
      type: "agent:runtime_config_update",
      agentId: "bot-1",
      config: { ...configs.get("bot-1"), mode: { kind: "fast" } },
    });
    fire({
      type: "agent:reset",
      agentId: "bot-cold",
      launchId: "l6",
      config: configs.get("bot-1"),
    });
    expect(onBotCommand.mock.calls).toEqual([
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-1", "model_switch"],
      ["bot-cold", "model_switch"],
    ]);

    // 4. machine:reset_all hibernates unpinned clones for every agent in resets.
    onBotCommand.mockClear();
    fire({
      type: "machine:reset_all",
      resets: [
        { agentId: "bot-1", launchId: "ra1", config: configs.get("bot-1") },
        { agentId: "bot-2", launchId: "ra2", config: configs.get("bot-1") },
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

  it(
    "resyncs authoritative allowlist on im:qr_start race, retries transient /im-triggers errors, and cancels on close",
    async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "alook-ws-im-sync-"));
    const commandHandlers: Array<(cmd: unknown) => unknown> = [];
    const openHooks: Array<() => void> = [];
    const closeHooks: Array<() => void> = [];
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
              {
                message_id: "m_evil",
                from_user_id: "stranger_race",
                message_type: 1,
                context_token: "ctx_evil",
                create_time_ms: 1764334000000,
                item_list: [{ type: 1, text_item: { text: "sneak in" } }],
              },
              {
                message_id: "m_good",
                from_user_id: "owner_race",
                message_type: 1,
                context_token: "ctx_good",
                create_time_ms: 1764334001000,
                item_list: [{ type: 1, text_item: { text: "hello" } }],
              },
            ],
          });
        }
        await new Promise((r) => setTimeout(r, 80));
        return Response.json({ ret: 0, get_updates_buf: "cur_race", msgs: [] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const imConnectorManager = new ImConnectorManager({
      stateRootDir: rootDir,
      onStatus: (frame) => statuses.push({ status: frame.status }),
      onDeliverImEvent: async (botId, line) => { delivered.push({ botId, line }); },
      onReportDelivery: async (report) => { reports.push({ status: report.status, senderId: report.senderId }); },
      fetchImpl: wechatFetch,
      qrPollIntervalMs: 5,
    });

    let resolveFirstImSync!: (res: Response) => void;
    let imSyncCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/community/daemon/im-triggers")) {
        imSyncCalls += 1;
        if (imSyncCalls === 1) {
          return await new Promise<Response>((resolve) => {
            resolveFirstImSync = resolve;
          });
        }
        if (imSyncCalls === 2) {
          return new Response("service unavailable", { status: 503 });
        }
        if (imSyncCalls === 3) {
          return Response.json({
            triggers: [
              {
                triggerId: "bwh_wx_race",
                botId: "bot_race",
                provider: "wechat",
                name: "WeChat Race",
                enabled: true,
                accessPolicy: "allowlist",
                allowedSenders: ["owner_race"],
                instruction: "",
              },
            ],
          });
        }
        return new Response("still failing", { status: 503 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const onBotRemoved = vi.fn();
    try {
      registerDaemonWsHandlers({
        opts: { serverUrl: "https://alook.test", machineKey: "cmk_test" },
        channel: {
          onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
          onWakeDesiredAdvance: vi.fn(),
          onOpen: (fn: () => void) => { openHooks.push(fn); },
          onClose: (fn: () => void) => { closeHooks.push(fn); },
        } as never,
        imConnectorManager,
        localPiiStore: {} as never,
        inboxAckBeacons: { clearAgent: vi.fn() } as never,
        selfSleepScheduler: null,
        botSync: { handleBotFrame: vi.fn() } as never,
        recovery: {
          restoreLocalWork: async () => {},
          resyncPendingDiagnostics: async () => {},
          bumpServerWakeEpoch: vi.fn(),
          bumpLocalMessageEpoch: vi.fn(),
          clearInterruptedTurnBestEffort: vi.fn(),
        } as never,
        stopSignal: new AbortController().signal,
        log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
        isStopping: () => false,
        getFollowWatchdog: () => null,
        onBotRemoved,
        invalidateAgentUnreadBoundary: vi.fn(),
        refreshMachineQuotas: vi.fn(),
        imTriggerSyncRetryDelaysMs: [15, 25],
      });

      // 1) WS opens -> first /im-triggers is in flight.
      for (const hook of openHooks) hook();
      await vi.waitFor(() => expect(imSyncCalls).toBe(1));

      // 2) im:qr_start arrives while first /im-triggers is in flight (generation race!).
      for (const handler of commandHandlers) {
        if (handler({
          type: "im:qr_start",
          requestId: "req_race_1",
          botId: "bot_race",
          triggerId: "bwh_wx_race",
          provider: "wechat",
        })) break;
      }

      // Wait for QR confirmation; fallback connector MUST stay fail-closed while sync is unresolved.
      await vi.waitFor(() => expect(statuses.some((s) => s.status === "confirmed")).toBe(true), { timeout: 2000 });
      await new Promise((r) => setTimeout(r, 40));
      expect(pollCalls).toBe(0);
      expect(delivered).toHaveLength(0);

      // 3) First /im-triggers resolves stale -> generation mismatch triggers immediate re-sync (#2 -> 503),
      //    which schedules bounded retry (#3 -> authoritative allowlist).
      resolveFirstImSync(Response.json({ triggers: [] }));

      await vi.waitFor(() => {
        expect(imSyncCalls).toBe(3);
        expect(delivered).toHaveLength(1);
        expect(reports.some((r) => r.status === "blocked" && r.senderId === "stranger_race")).toBe(true);
      }, { timeout: 3000 });
      expect(JSON.parse(delivered[0]!.line).sender.id).toBe("owner_race");

      // 4) WS close cancels pending retry timers cleanly.
      for (const hook of openHooks) hook();
      await vi.waitFor(() => expect(imSyncCalls).toBe(4));
      for (const hook of closeHooks) hook();
      await new Promise((r) => setTimeout(r, 60));
      expect(imSyncCalls).toBe(4);

      // 5) bot:removed with reason="deleted" forwards reason to onBotRemoved.
      for (const fn of commandHandlers) fn({ type: "bot:removed", botId: "bot_race", reason: "deleted" });
      expect(onBotRemoved).toHaveBeenCalledWith("bot_race", "deleted");
    } finally {
      imConnectorManager.stopAll();
      globalThis.fetch = origFetch;
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it(
    "preserves pendingAuthoritativeImSync across concurrent commands during fallback sync and resyncs triggers on bot:added",
    async () => {
      const rootDir = mkdtempSync(join(tmpdir(), "alook-ws-im-p2-"));
      const commandHandlers: Array<(cmd: unknown) => unknown> = [];
      const imConnectorManager = new ImConnectorManager({
        stateRootDir: rootDir,
        onStatus: () => {},
        onDeliverImEvent: async () => {},
        onReportDelivery: async () => {},
        fetchImpl: vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes("/ilink/bot/get_bot_qrcode")) {
            return Response.json({ qrcode: "qr_p2", qrcode_img_content: "https://ilinkai.weixin.qq.com/qr/p2" });
          }
          return Response.json({ status: "wait" });
        }) as typeof fetch,
        disableEmailBackgroundLoop: true,
        qrPollIntervalMs: 50,
      });

      let resolveFallbackFetch!: (res: Response) => void;
      let syncCalls = 0;
      const syncTriggersSpy = vi.spyOn(imConnectorManager, "syncTriggers");
      const origFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/api/community/daemon/im-triggers")) {
          syncCalls += 1;
          if (syncCalls === 1) {
            return await new Promise<Response>((resolve) => {
              resolveFallbackFetch = resolve;
            });
          }
          if (syncCalls === 2) {
            return Response.json({
              triggers: [
                {
                  triggerId: "bwh_wx_p2",
                  botId: "bot_p2",
                  provider: "wechat",
                  name: "WeChat P2",
                  enabled: true,
                  accessPolicy: "allowlist",
                  allowedSenders: ["owner_p2"],
                  instruction: "",
                },
              ],
            });
          }
          return Response.json({
            triggers: [
              {
                triggerId: "bwh_gm_readded",
                botId: "bot_readded",
                provider: "gmail",
                name: "Readded Gmail",
                enabled: true,
                accessPolicy: "allowlist",
                allowedSenders: ["boss@example.test"],
                instruction: "",
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      try {
        registerDaemonWsHandlers({
          opts: { serverUrl: "https://alook.test", machineKey: "cmk_p2" },
          channel: {
            onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
            onWakeDesiredAdvance: vi.fn(),
            onOpen: vi.fn(),
            onClose: vi.fn(),
          } as never,
          imConnectorManager,
          localPiiStore: {} as never,
          inboxAckBeacons: { clearAgent: vi.fn() } as never,
          selfSleepScheduler: null,
          botSync: { handleBotFrame: vi.fn() } as never,
          recovery: {
            restoreLocalWork: async () => {},
            resyncPendingDiagnostics: async () => {},
            bumpServerWakeEpoch: vi.fn(),
            bumpLocalMessageEpoch: vi.fn(),
            clearInterruptedTurnBestEffort: vi.fn(),
          } as never,
          stopSignal: new AbortController().signal,
          log: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
          isStopping: () => false,
          getFollowWatchdog: () => null,
          onBotRemoved: (botId, reason) => {
            imConnectorManager.stopAndPurgeBot(botId, reason === "deleted");
          },
          invalidateAgentUnreadBoundary: vi.fn(),
          refreshMachineQuotas: vi.fn(),
          imTriggerSyncRetryDelaysMs: [10, 20],
        });

        const dispatch = (cmd: unknown) => {
          for (const handler of commandHandlers) {
            if (handler(cmd)) break;
          }
        };

        // P2-1: im:qr_start when no sync is in flight starts fallback sync (#1).
        dispatch({
          type: "im:qr_start",
          requestId: "req_p2_1",
          botId: "bot_p2",
          triggerId: "bwh_wx_p2",
          provider: "wechat",
        });
        await vi.waitFor(() => expect(syncCalls).toBe(1));

        // Concurrent command bumps imCommandGeneration while sync #1 is in flight.
        dispatch({
          type: "im:config_sync",
          botId: "bot_other",
          triggerId: "bwh_other",
          provider: "gmail",
          action: "delete",
        });

        // Sync #1 finishes stale -> pendingAuthoritativeImSync is still true -> sync #2 runs and applies policy!
        resolveFallbackFetch(Response.json({ triggers: [] }));
        await vi.waitFor(() => {
          expect(syncCalls).toBe(2);
          expect(syncTriggersSpy).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({ triggerId: "bwh_wx_p2", enabled: true, accessPolicy: "allowlist" }),
            ]),
          );
        }, { timeout: 2000 });

        // P2-2: bot:removed stops connectors; subsequent bot:added triggers syncImTriggers (#3) to restore triggers.
        dispatch({ type: "bot:removed", botId: "bot_readded" });
        expect(imConnectorManager.listEmailAccounts("bot_readded")).toEqual([]);
        dispatch({ type: "bot:added", botId: "bot_readded", name: "ReaddedBot", discriminator: "1234" });

        await vi.waitFor(() => {
          expect(syncCalls).toBe(3);
          expect(imConnectorManager.listEmailAccounts("bot_readded")).toHaveLength(1);
        }, { timeout: 2000 });
      } finally {
        imConnectorManager.stopAll();
        globalThis.fetch = origFetch;
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  it("wires onContextUsage, onAgentSession, and sessionForgotten reset into telemetry context usage lifecycle", () => {
    const observeMainSession = vi.fn();
    const recordContextUsage = vi.fn();
    const clearContextLimit = vi.fn();
    const clearContextUsage = vi.fn();
    const clearTokenUsageAvailability = vi.fn();
    const reportAgentSession = vi.fn(async () => {});
    const invalidateAgentUnreadBoundary = vi.fn();
    const managerOpts = createDaemonManagerOptions({
      opts: { driverFor: vi.fn() } as never,
      broker: {} as never,
      proxyUrl: "http://127.0.0.1:0",
      channel: { reportAgentSession } as never,
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      telemetry: {
        clearTokenUsageAvailability,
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
      syncEffectiveActivity: vi.fn(),
      emitBotAuditEvent: vi.fn(),
      invalidateAgentUnreadBoundary,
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

  it("handles sidechat:deleted by soft-deleting bound active clones with preserveOwnerDm and ignores deleted/unknown channels", async () => {
    const commandHandlers: Array<(cmd: unknown) => unknown> = [];
    const deleteClone = vi.fn(async () => ({ deleted: true }));
    const removePendingOwnerDmDelete = vi.fn();
    const syncOwnerDmThreadTitle = vi.fn(() => true);
    const findByOwnerDmChannelId = vi.fn((botId: string, channelId: string) => {
      if (botId === "bot-1" && channelId === "ch_active") {
        return { record: { handle: "Bot#0001#1111" }, deleted: false };
      }
      if (botId === "bot-1" && channelId === "ch_deleted") {
        return { record: { handle: "Bot#0001#2222" }, deleted: true };
      }
      if (botId === "bot-1" && channelId === "ch_err") {
        return { record: { handle: "Bot#0001#3333" }, deleted: false };
      }
      return null;
    });
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.test", machineKey: "cmk_sidechat" },
      channel: {
        onCommand: (fn: (cmd: unknown) => unknown) => { commandHandlers.push(fn); },
        onWakeDesiredAdvance: vi.fn(),
        onOpen: vi.fn(),
        onClose: vi.fn(),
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
      botSync: { handleBotFrame: vi.fn() } as never,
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
      getLocalClones: () => ({
        runtime: {
          store: { findByOwnerDmChannelId, removePendingOwnerDmDelete },
          deleteClone,
          syncOwnerDmThreadTitle,
        },
      }) as never,
      invalidateAgentUnreadBoundary: vi.fn(),
      refreshMachineQuotas: vi.fn(),
    });

    const dispatch = (cmd: unknown) => {
      for (const handler of commandHandlers) {
        const res = handler(cmd);
        if (res) return res;
      }
      return undefined;
    };

    expect(dispatch({ type: "sidechat:deleted", botId: "bot-1", channelId: "ch_active" })).toBeDefined();
    expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_active");
    expect(deleteClone).toHaveBeenCalledExactlyOnceWith(
      "bot-1",
      "Bot#0001#1111",
      { preserveOwnerDm: true, clearOwnerDm: true },
    );

    // Already soft-deleted and unknown channels still clear pending DM delete without re-deleting clone
    deleteClone.mockClear();
    removePendingOwnerDmDelete.mockClear();
    expect(dispatch({ type: "sidechat:deleted", botId: "bot-1", channelId: "ch_deleted" })).toBeDefined();
    expect(dispatch({ type: "sidechat:deleted", botId: "bot-1", channelId: "ch_missing" })).toBeDefined();
    expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_deleted");
    expect(removePendingOwnerDmDelete).toHaveBeenCalledWith("bot-1", "ch_missing");
    expect(deleteClone).not.toHaveBeenCalled();

    // Teardown errors are logged and swallowed
    deleteClone.mockRejectedValueOnce(new Error("teardown_failed"));
    expect(dispatch({ type: "sidechat:deleted", botId: "bot-1", channelId: "ch_err" })).toBeDefined();
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledWith(
      "failed to soft-delete clone on sidechat deletion",
      expect.objectContaining({ botId: "bot-1", channelId: "ch_err", handle: "Bot#0001#3333" }),
    ));

    // sidechat:renamed syncs Owner DM thread title into local clone store/AGENTS.md
    expect(dispatch({
      type: "sidechat:renamed",
      botId: "bot-1",
      channelId: "ch_active",
      name: "Renamed",
    })).toBeDefined();
    expect(syncOwnerDmThreadTitle).toHaveBeenCalledExactlyOnceWith("bot-1", "ch_active", "Renamed");
  });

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
      log: { child: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }) } as never,
    });
    await router.start();
    const snap = resyncProvider!();
    snap.onActivitySent?.({ agentId: "bot-main", state: "running" });
    expect(markActivityReported).toHaveBeenCalledWith({ agentId: "bot-main", state: "running" });

    const ready = router.buildReady();
    expect(ready.runningAgents).toEqual(["bot-main", "bot-clone-only"]);
    expect(ready.runningMainAgents).toEqual(["bot-main"]);
  });
});
