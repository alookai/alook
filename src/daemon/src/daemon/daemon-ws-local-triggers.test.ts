import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  HostCommand,
  LocalTriggerOperation,
  LocalTriggerResultFrame,
  LocalTriggerSummary,
  PiiOperation,
} from "@alook/shared";
import { MACHINE_INHERITED_PII_ID, PiiStore } from "../pii/store.js";
import { WS_CONTROL_COMMAND_CONSUMED } from "../server/ws-control-channel.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import { LocalTriggerError } from "../triggers/types.js";
import { buildScheduleEventPrompt } from "@alook/shared";
import { createPinnedGateway, makeStubWsHandlersDeps } from "../auth/owner-auth.test-helpers.js";
import { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import { registerDaemonWsHandlers, type RegisterDaemonWsHandlersDeps } from "./daemon-ws-handlers.js";

const triggerItem: LocalTriggerSummary = {
  id: "lt_abcdef",
  name: "Build watcher",
  description: "Checks local build log.",
  intervalSec: 300,
  timeoutSec: 30,
  enabled: true,
  nextDueAt: "2026-12-29T12:00:00.000Z",
  createdAt: "2026-12-29T10:00:00.000Z",
  updatedAt: "2026-12-29T11:55:00.000Z",
  lastRunAt: "2026-12-29T11:55:00.000Z",
  lastFiredAt: null,
  lastStatus: "silent",
  lastDurationMs: 120,
  lastError: null,
  lastSummary: null,
  runCount: 2,
  fireCount: 0,
  consecutiveFailures: 0,
  skippedOverlaps: 0,
  running: true,
  inFlight: false,
  nextRunAt: "2026-12-29T12:00:00.000Z",
};

function setupHarness(overrides: {
  bots?: Array<{ id: string; isActive?: boolean }>;
  boundBotIds?: string[];
  activeBotIds?: string[];
  localTriggers?: RegisterDaemonWsHandlersDeps["localTriggers"];
} = {}) {
  const listeners: Array<(cmd: HostCommand) => unknown> = [];
  const reported: LocalTriggerResultFrame[] = [];
  const boundIds = overrides.boundBotIds ?? ["bot-1"];
  const activeIds = overrides.activeBotIds ?? boundIds;
  const listMyBotsHttp = vi.fn(async () => overrides.bots ?? boundIds.map((id) => ({ id })));
  const hasBot = vi.fn((id: string) => activeIds.includes(id));
  const makeTriggers = (item: LocalTriggerSummary = triggerItem) => ({
    status: vi.fn(() => ({ triggers: [item] })),
    start: vi.fn(() => item),
    stop: vi.fn(async () => ({ ...item, enabled: false, running: false })),
    runNow: vi.fn(() => ({ ...item, inFlight: true })),
    delete: vi.fn(async () => ({ deleted: true as const, id: "lt_abcdef" })),
  });
  const localTriggers = "localTriggers" in overrides ? overrides.localTriggers : makeTriggers();

  const noop = vi.fn();
  registerDaemonWsHandlers({
    opts: { serverUrl: "https://alook.ai", machineKey: "k" },
    channel: {
      onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
      onWakeDesiredAdvance: noop,
      onOpen: noop,
      onClose: noop,
      reportLocalTriggersResult: (frame: LocalTriggerResultFrame) => { reported.push(frame); },
      reportPiiResult: noop,
      reportAccountsResult: noop,
      reportImStatus: noop,
      reportEmailConnectResult: noop,
      reportEmailApproveSendResult: noop,
      reportRuntimeModels: noop,
      reportMachineUpdateStatus: noop,
      reportMachineTunnelRes: noop,
      invalidateAgentWakeCoverage: noop,
    },
    imConnectorManager: { handleCommand: vi.fn(async () => {}), hasTrigger: () => false, syncTriggers: noop },
    localPiiStore: { manage: noop },
    localTriggers,
    inboxAckBeacons: { clearAgent: noop },
    selfSleepScheduler: null,
    botSync: { listMyBotsHttp, hasBot, handleBotFrame: noop },
    recovery: {},
    stopSignal: new AbortController().signal,
    log: { info: noop, warn: noop, error: noop, debug: noop, child: noop },
    isStopping: () => false,
    getFollowWatchdog: () => null,
    invalidateAgentUnreadBoundary: noop,
    refreshMachineQuotas: noop,
  } as unknown as RegisterDaemonWsHandlersDeps);

  const sendOp = async (requestId: string, operation: LocalTriggerOperation) => {
    const cmd: HostCommand = { type: "local_triggers:manage", requestId, botId: "bot-1", operation };
    for (const fn of listeners) {
      if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
    }
    await new Promise((r) => setTimeout(r, 10));
    return reported.at(-1);
  };

  return { sendOp, localTriggers };
}

describe("daemon WS local_triggers:manage handler", () => {
  it("executes list, setEnabled (start/stop), runNow, and delete for bound bots", async () => {
    const { sendOp, localTriggers } = setupHarness();

    expect(await sendOp("r1", { action: "list" })).toEqual({
      type: "local_triggers_result",
      botId: "bot-1",
      requestId: "r1",
      result: { status: "complete", triggers: [triggerItem] },
    });

    await sendOp("r2", { action: "setEnabled", triggerId: "lt_abcdef", enabled: true });
    expect(localTriggers!.start).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await sendOp("r3", { action: "setEnabled", triggerId: "lt_abcdef", enabled: false });
    expect(localTriggers!.stop).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await sendOp("r4", { action: "runNow", triggerId: "lt_abcdef" });
    expect(localTriggers!.runNow).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await sendOp("r5", { action: "delete", triggerId: "lt_abcdef" });
    expect(localTriggers!.delete).toHaveBeenCalledWith("bot-1", "lt_abcdef");
  });

  it("scrubs secrets and clamps oversized trigger text fields before reporting frames", async () => {
    const poisoned: LocalTriggerSummary = {
      ...triggerItem,
      name: "N".repeat(120),
      description: "D".repeat(500),
      lastError: `Authorization: Bearer sk-secret-token-1234567890 ${"E".repeat(1_500)}`,
      lastSummary: `token=ghp_abcdefghijklmnopqrstuvwxyz123456 ${"S".repeat(1_500)}`,
    };
    const { sendOp } = setupHarness({
      localTriggers: {
        status: vi.fn(() => ({ triggers: [poisoned] })),
        start: vi.fn(),
        stop: vi.fn(),
        runNow: vi.fn(),
        delete: vi.fn(),
      } as unknown as RegisterDaemonWsHandlersDeps["localTriggers"],
    });

    const res = (await sendOp("r-sanitize", { action: "list" }))?.result;
    expect(res?.status).toBe("complete");
    if (res?.status === "complete") {
      const out = res.triggers[0]!;
      expect(out.name.length).toBe(80);
      expect(out.description?.length).toBe(400);
      expect(out.lastError?.length).toBeLessThanOrEqual(1_024);
      expect(out.lastError).not.toContain("sk-secret-token-1234567890");
      expect(out.lastSummary?.length).toBeLessThanOrEqual(1_024);
      expect(out.lastSummary).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    }
  });

  it("handles unbound bots, missing service, TRIGGER_NOT_FOUND, and generic errors", async () => {
    const unbound = setupHarness({ boundBotIds: ["other-bot"] });
    expect((await unbound.sendOp("r-unbound", { action: "list" }))?.result).toEqual({
      status: "error",
      code: "BOT_NOT_FOUND",
    });

    const missingService = setupHarness({ localTriggers: undefined });
    expect((await missingService.sendOp("r-nosvc", { action: "list" }))?.result).toEqual({
      status: "error",
      code: "TRIGGER_UNAVAILABLE",
    });

    const notFound = setupHarness({
      localTriggers: {
        status: vi.fn(() => ({ triggers: [] })),
        start: vi.fn(),
        stop: vi.fn(async () => { throw new Error("boom"); }),
        runNow: vi.fn(() => { throw new LocalTriggerError("not_found", 404, "missing"); }),
        delete: vi.fn(),
      } as unknown as RegisterDaemonWsHandlersDeps["localTriggers"],
    });
    expect((await notFound.sendOp("r-nf", { action: "runNow", triggerId: "lt_abcdef" }))?.result).toEqual({
      status: "error",
      code: "TRIGGER_NOT_FOUND",
      triggers: [],
    });
    expect(
      (await notFound.sendOp("r-err", { action: "setEnabled", triggerId: "lt_abcdef", enabled: false }))?.result,
    ).toEqual({ status: "error", code: "TRIGGER_UNAVAILABLE" });
  });

  it(
    "refuses setEnabled(true) and runNow with BOT_INACTIVE on inactive bots without sleep lock or paused_failures",
    async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "alook-lt-inactive-"));
    const setTimer = vi.fn(
      (_cb: () => void, _ms: number) => ({ unref: vi.fn() }) as unknown as ReturnType<typeof setTimeout>,
    );
    const clearTimer = vi.fn();
    const selfSleep = new DaemonSelfSleepScheduler({
      onSleep: vi.fn(),
      clock: { setTimer, clearTimer },
    });
    selfSleep.start();

    const manager = new LocalTriggerManager({
      stateRootDir: rootDir,
      workdirFor: (agentId) => join(rootDir, "bots", agentId),
      deliverWake: async () => false,
      onActiveCountChange: (count) => {
        selfSleep.setHasActiveLocalTriggers(count > 0);
      },
      maxConsecutiveFailures: 1,
    });
    try {
      const created = manager.add("bot-1", {
        name: "Inactive guard trigger",
        intervalSec: 60,
        source: 'export default () => ({ fire: true, summary: "ping" });',
        start: true,
      });
      expect(manager.activeTriggerCount()).toBe(1);

      // Simulate bot deactivation teardown: timers stop and sleep lock releases.
      await manager.stopForAgent("bot-1");
      expect(manager.activeTriggerCount()).toBe(0);
      setTimer.mockClear();
      clearTimer.mockClear();

      const { sendOp } = setupHarness({
        boundBotIds: ["bot-1"],
        activeBotIds: [],
        localTriggers: manager,
      });

      expect((await sendOp("r-start", { action: "setEnabled", triggerId: created.id, enabled: true }))?.result)
        .toEqual({ status: "error", code: "BOT_INACTIVE" });
      expect((await sendOp("r-run", { action: "runNow", triggerId: created.id }))?.result)
        .toEqual({ status: "error", code: "BOT_INACTIVE" });

      // Sleep lock was never re-activated and persisted trigger was never executed or paused_failures.
      expect(manager.activeTriggerCount()).toBe(0);
      expect(clearTimer).not.toHaveBeenCalled();

      const listed = (await sendOp("r-list", { action: "list" }))?.result;
      expect(listed?.status).toBe("complete");
      if (listed?.status === "complete") {
        expect(listed.triggers).toHaveLength(1);
        expect(listed.triggers[0]).toMatchObject({
          id: created.id,
          running: false,
          inFlight: false,
          lastStatus: "never",
          consecutiveFailures: 0,
          runCount: 0,
        });
      }

      const disabled = (
        await sendOp("r-stop", { action: "setEnabled", triggerId: created.id, enabled: false })
      )?.result;
      expect(disabled?.status).toBe("complete");
      if (disabled?.status === "complete") {
        expect(disabled.triggers[0]?.enabled).toBe(false);
      }

      const deleted = (await sendOp("r-del", { action: "delete", triggerId: created.id }))?.result;
      expect(deleted).toEqual({ status: "complete", triggers: [] });
    } finally {
      selfSleep.stop();
      await manager.stopAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("uses primary-DB isActive to close deactivation TOCTOU and reconnect-warmup false BOT_INACTIVE", async () => {
    // 1. Deactivation TOCTOU: primary DB says isActive=false while local botSync.hasBot is still true.
    const toctou = setupHarness({
      bots: [{ id: "bot-1", isActive: false }],
      activeBotIds: ["bot-1"],
    });
    expect((await toctou.sendOp("r-toctou-start", {
      action: "setEnabled",
      triggerId: "lt_abcdef",
      enabled: true,
    }))?.result).toEqual({ status: "error", code: "BOT_INACTIVE" });
    expect((await toctou.sendOp("r-toctou-run", {
      action: "runNow",
      triggerId: "lt_abcdef",
    }))?.result).toEqual({ status: "error", code: "BOT_INACTIVE" });
    expect(toctou.localTriggers!.start).not.toHaveBeenCalled();
    expect(toctou.localTriggers!.runNow).not.toHaveBeenCalled();
    expect((await toctou.sendOp("r-toctou-list", { action: "list" }))?.result?.status).toBe("complete");

    // 2. Reconnect warmup: primary DB says isActive=true while local botSync.hasBot is temporarily false.
    const warmup = setupHarness({
      bots: [{ id: "bot-1", isActive: true }],
      activeBotIds: [],
    });
    expect((await warmup.sendOp("r-warmup-start", {
      action: "setEnabled",
      triggerId: "lt_abcdef",
      enabled: true,
    }))?.result?.status).toBe("complete");
    expect((await warmup.sendOp("r-warmup-run", {
      action: "runNow",
      triggerId: "lt_abcdef",
    }))?.result?.status).toBe("complete");
    expect(warmup.localTriggers!.start).toHaveBeenCalledWith("bot-1", "lt_abcdef");
    expect(warmup.localTriggers!.runNow).toHaveBeenCalledWith("bot-1", "lt_abcdef");
  });

  it(
    "P1-3: fences local_triggers:manage TOCTOU against mid-await bot:removed, warm cache miss, and stopping",
    async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "alook-lt-toctou-"));
    const manager = new LocalTriggerManager({
      stateRootDir: rootDir,
      workdirFor: (agentId) => join(rootDir, "bots", agentId),
      deliverWake: async () => false,
    });
    const created = manager.add("bot-1", {
      name: "Race trigger",
      intervalSec: 60,
      source: 'export default () => ({ fire: false });',
      start: false,
    });

    const listeners: Array<(cmd: HostCommand) => unknown> = [];
    const reported: LocalTriggerResultFrame[] = [];
    const piiReported: Array<{ requestId: string; result: { status: string; code?: string } }> = [];
    const piiManage = vi.fn(async () => ({ status: "complete" as const, snapshot: { revision: 0, plugins: [] } }));
    const imHandleCommand = vi.fn(async () => {});
    const emailConnectReported: Array<Record<string, unknown>> = [];
    const emailApproveReported: Array<Record<string, unknown>> = [];
    let active = true;
    let botStopped = false;
    let epoch = 0;
    let deletedEpoch = 0;
    let cacheReady = true;
    let stopping = false;
    const clearBotStopped = vi.fn();
    let releaseHttp!: (bots: Array<{ id: string; isActive?: boolean }>) => void;
    const listMyBotsHttp = vi.fn(
      () => new Promise<Array<{ id: string; isActive?: boolean }>>((resolve) => { releaseHttp = resolve; }),
    );
    const noop = vi.fn();
    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.ai", machineKey: "k" },
      channel: {
        onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
        onWakeDesiredAdvance: noop,
        onOpen: noop,
        onClose: noop,
        reportLocalTriggersResult: (frame: LocalTriggerResultFrame) => { reported.push(frame); },
        reportPiiResult: (frame: { requestId: string; result: { status: string; code?: string } }) => {
          piiReported.push(frame);
        },
        reportAccountsResult: noop,
        reportImStatus: noop,
        reportEmailConnectResult: (frame: Record<string, unknown>) => { emailConnectReported.push(frame); },
        reportEmailApproveSendResult: (frame: Record<string, unknown>) => { emailApproveReported.push(frame); },
        reportRuntimeModels: noop,
        reportMachineUpdateStatus: noop,
        reportMachineTunnelRes: noop,
        invalidateAgentWakeCoverage: noop,
      },
      imConnectorManager: {
        handleCommand: imHandleCommand,
        hasTrigger: () => true,
        syncTriggers: noop,
      },
      localPiiStore: { manage: piiManage },
      localTriggers: manager,
      inboxAckBeacons: { clearAgent: noop },
      selfSleepScheduler: null,
      botSync: {
        listMyBotsHttp,
        hasBot: (id: string) => id === "bot-1" && active,
        isBotCacheReady: () => cacheReady,
        clearBotStopped,
        writeFence: {
          capture: (botId: string) => ({ botId, lifecycleEpoch: epoch, deletedEpoch }),
          check: (
            token: { botId: string; lifecycleEpoch: number; deletedEpoch?: number },
            opts?: { requireCached?: boolean; requireNotStopped?: boolean },
          ) => {
            if (stopping) return "stopped";
            if (token.deletedEpoch !== undefined && deletedEpoch !== token.deletedEpoch) return "removed";
            if (opts?.requireCached !== false && !active) return "removed";
            if (epoch !== token.lifecycleEpoch) return active ? "stopped" : "removed";
            if (opts?.requireNotStopped && botStopped) return "stopped";
            return "ok";
          },
          wasDeletedSince: (token: { deletedEpoch?: number }) =>
            token.deletedEpoch !== undefined && deletedEpoch !== token.deletedEpoch,
        },
        handleBotFrame: (cmd: HostCommand) => {
          if (cmd.type === "bot:removed" && cmd.botId === "bot-1") {
            active = false;
            epoch += 1;
            if (cmd.reason === "deleted") deletedEpoch += 1;
            void manager.stopForAgent("bot-1");
          }
        },
      },
      recovery: { bumpLocalMessageEpoch: noop, clearInterruptedTurnBestEffort: noop },
      stopSignal: new AbortController().signal,
      log: { info: noop, warn: noop, error: noop, debug: noop, child: noop },
      isStopping: () => stopping,
      getFollowWatchdog: () => null,
      invalidateAgentUnreadBoundary: noop,
      refreshMachineQuotas: noop,
    } as unknown as RegisterDaemonWsHandlersDeps);

    const dispatch = (cmd: HostCommand) => {
      for (const fn of listeners) {
        if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
      }
    };

    try {
      // 1. Mid-await bot:removed (deactivated) while listMyBotsHttp(true) returns stale isActive: true -> BOT_INACTIVE.
      dispatch({
        type: "local_triggers:manage",
        requestId: "r-race-1",
        botId: "bot-1",
        operation: { action: "setEnabled", triggerId: created.id, enabled: true },
      });
      await Promise.resolve();
      dispatch({ type: "bot:removed", botId: "bot-1" });
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(reported).toHaveLength(1));
      expect(reported[0]?.result).toEqual({ status: "error", code: "BOT_INACTIVE" });
      expect(manager.activeTriggerCount()).toBe(0);

      // 2. Warm cache miss (!hasBot while isBotCacheReady=true) with stale HTTP isActive=true -> BOT_INACTIVE.
      dispatch({
        type: "local_triggers:manage",
        requestId: "r-race-2",
        botId: "bot-1",
        operation: { action: "runNow", triggerId: created.id },
      });
      await Promise.resolve();
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(reported).toHaveLength(2));
      expect(reported[1]?.result).toEqual({ status: "error", code: "BOT_INACTIVE" });
      expect(manager.activeTriggerCount()).toBe(0);

      // 3. P2-2: Mid-await bot:removed(deleted) fails with BOT_NOT_FOUND for ALL actions (incl. list/stop/delete).
      active = true;
      for (const [idx, op] of ([
        { action: "list" },
        { action: "setEnabled", triggerId: created.id, enabled: false },
        { action: "delete", triggerId: created.id },
      ] as const).entries()) {
        active = true;
        const countBefore = reported.length;
        dispatch({ type: "local_triggers:manage", requestId: `r-del-${idx}`, botId: "bot-1", operation: op });
        await Promise.resolve();
        dispatch({ type: "bot:removed", botId: "bot-1", reason: "deleted" });
        releaseHttp([{ id: "bot-1", isActive: true }]);
        await vi.waitFor(() => expect(reported).toHaveLength(countBefore + 1));
        expect(reported[countBefore]?.result).toEqual({ status: "error", code: "BOT_NOT_FOUND" });
      }
      expect(manager.status("bot-1")).toMatchObject({ triggers: [expect.objectContaining({ id: created.id })] });

      // 4. P1-A: Successful setEnabled(true) clears stoppedBots so future refreshBotCache includes bot.
      active = true;
      clearBotStopped.mockClear();
      const beforeEnable = reported.length;
      dispatch({
        type: "local_triggers:manage",
        requestId: "r-enable-clear",
        botId: "bot-1",
        operation: { action: "setEnabled", triggerId: created.id, enabled: true },
      });
      await Promise.resolve();
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(reported).toHaveLength(beforeEnable + 1));
      expect(reported[beforeEnable]?.result?.status).toBe("complete");
      expect(clearBotStopped).toHaveBeenCalledWith("bot-1");

      // 5. Daemon stopping mid-await -> TRIGGER_UNAVAILABLE.
      const beforeStop = reported.length;
      dispatch({
        type: "local_triggers:manage",
        requestId: "r-race-3",
        botId: "bot-1",
        operation: { action: "list" },
      });
      await Promise.resolve();
      stopping = true;
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(reported).toHaveLength(beforeStop + 1));
      expect(reported[beforeStop]?.result).toEqual({ status: "error", code: "TRIGGER_UNAVAILABLE" });

      // 6. P1-2: pii:manage fenced against mid-await bot:removed (PII_BOT_NOT_FOUND) and stopping (PII_UNAVAILABLE).
      stopping = false;
      active = true;
      piiManage.mockClear();
      dispatch({
        type: "pii:manage",
        requestId: "pii-ok",
        botId: "bot-1",
        operation: { action: "list" },
      });
      await Promise.resolve();
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(piiReported).toHaveLength(1));
      expect(piiReported[0]?.result.status).toBe("complete");
      expect(piiManage).toHaveBeenCalledTimes(1);

      dispatch({
        type: "pii:manage",
        requestId: "pii-removed",
        botId: "bot-1",
        operation: { action: "remove", pluginId: "p1", expectedRevision: 0 },
      });
      await Promise.resolve();
      dispatch({ type: "bot:removed", botId: "bot-1", reason: "deleted" });
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(piiReported).toHaveLength(2));
      expect(piiReported[1]?.result).toEqual({ status: "error", code: "PII_BOT_NOT_FOUND" });
      expect(piiManage).toHaveBeenCalledTimes(1);

      active = true;
      dispatch({
        type: "pii:manage",
        requestId: "pii-stopping",
        botId: "bot-1",
        operation: { action: "setEnabled", pluginId: "p1", enabled: false, expectedRevision: 0 },
      });
      await Promise.resolve();
      stopping = true;
      releaseHttp([{ id: "bot-1", isActive: true }]);
      await vi.waitFor(() => expect(piiReported).toHaveLength(3));
      expect(piiReported[2]?.result).toEqual({ status: "error", code: "PII_UNAVAILABLE" });
      expect(piiManage).toHaveBeenCalledTimes(1);

      // 7. Round 12 P1-4: im:qr_start / im:config_sync / email:connect / email:approve_send fenced via writeFence!
      stopping = false;
      active = false;
      botStopped = false;
      imHandleCommand.mockClear();
      const digest = "a".repeat(64);
      dispatch({ type: "im:qr_start", requestId: "qr-rm", botId: "bot-1", triggerId: "t1", provider: "wechat" });
      dispatch({
        type: "im:config_sync", botId: "bot-1", triggerId: "t1", provider: "gmail", action: "upsert", enabled: true,
      });
      dispatch({
        type: "email:connect",
        requestId: "ec-rm",
        botId: "bot-1",
        triggerId: "t1",
        provider: "gmail",
        accountEmail: "bot@example.test",
        appPassword: "abcd efgh ijkl mnop",
      });
      dispatch({
        type: "email:approve_send",
        requestId: "ea-rm",
        botId: "bot-1",
        approvalId: "ap-1",
        decision: "approve",
        digest,
      });
      expect(imHandleCommand).not.toHaveBeenCalled();
      expect(emailConnectReported.at(-1)).toMatchObject({ requestId: "ec-rm", ok: false, code: "machine_offline" });
      expect(emailApproveReported.at(-1)).toMatchObject({ requestId: "ea-rm", ok: false, code: "not_found" });

      // im:config_sync delete still allowed for removed bot when daemon is NOT stopping.
      dispatch({ type: "im:config_sync", botId: "bot-1", triggerId: "t1", provider: "gmail", action: "delete" });
      expect(imHandleCommand).toHaveBeenCalledTimes(1);

      // agent:stop (botStopped=true) blocks email:approve_send with trigger_paused without touching handleCommand.
      active = true;
      botStopped = true;
      imHandleCommand.mockClear();
      dispatch({
        type: "email:approve_send",
        requestId: "ea-stop",
        botId: "bot-1",
        approvalId: "ap-2",
        decision: "approve",
        digest,
      });
      expect(imHandleCommand).not.toHaveBeenCalled();
      expect(emailApproveReported.at(-1)).toMatchObject({ requestId: "ea-stop", ok: false, code: "trigger_paused" });

      // Daemon stopping blocks ALL 4 IM/email commands (including im:config_sync delete).
      botStopped = false;
      stopping = true;
      dispatch({ type: "im:config_sync", botId: "bot-1", triggerId: "t1", provider: "gmail", action: "delete" });
      dispatch({
        type: "email:connect",
        requestId: "ec-stop",
        botId: "bot-1",
        triggerId: "t1",
        provider: "gmail",
        accountEmail: "bot@example.test",
        appPassword: "abcd efgh ijkl mnop",
      });
      dispatch({
        type: "email:approve_send",
        requestId: "ea-dstop",
        botId: "bot-1",
        approvalId: "ap-3",
        decision: "approve",
        digest,
      });
      expect(imHandleCommand).not.toHaveBeenCalled();
      expect(emailConnectReported.at(-1)).toMatchObject({ requestId: "ec-stop", ok: false, code: "machine_offline" });
      expect(emailApproveReported.at(-1)).toMatchObject({ requestId: "ea-dstop", ok: false, code: "machine_offline" });
    } finally {
      await manager.stopAll();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("daemon WS reserved machine ID and invalid botId guards", () => {
  it("short-circuits pii:manage, local_triggers:manage, IM/email, syncImTriggers, and bot:* frames", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "alook-ws-pii-guard-"));
    const piiStore = new PiiStore(rootDir);
    try {
      const seeded = await piiStore.local(MACHINE_INHERITED_PII_ID, {
        action: "add",
        name: "MachineWsRule",
        description: "Blocks MACHINE_WS_SECRET",
        source: 'export default (text: string): boolean => text.includes("MACHINE_WS_SECRET");',
      });
      const customId = seeded.plugins.find((plugin) => plugin.name === "MachineWsRule")!.id;

      const listeners: Array<(cmd: HostCommand) => unknown> = [];
      const openHooks: Array<(info: { isInitialConnect: boolean }) => void> = [];
      const piiReported: Array<{
        type: string;
        botId: string;
        requestId: string;
        result: { status: string; code?: string };
      }> = [];
      const ltReported: LocalTriggerResultFrame[] = [];
      const emailConnectReported: Array<Record<string, unknown>> = [];
      const emailApproveReported: Array<Record<string, unknown>> = [];
      const invalidIds = [MACHINE_INHERITED_PII_ID, "Machine", "work_threads", "WORK_THREADS", "../escape"] as const;
      const listMyBotsHttp = vi.fn(async () => [
        ...invalidIds.map((id) => ({ id })),
        { id: "bot-1" },
      ]);
      const manageSpy = vi.spyOn(piiStore, "manage");
      const imHandleCommand = vi.fn(async () => {});
      const imSyncTriggers = vi.fn();
      const ltStatus = vi.fn(() => ({ triggers: [triggerItem] }));
      const onBotRemoved = vi.fn();
      const clearBeacon = vi.fn();
      const bumpLocalEpoch = vi.fn();
      const noop = vi.fn();

      registerDaemonWsHandlers({
        opts: { serverUrl: "https://alook.ai", machineKey: "k" },
        channel: {
          onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
          onWakeDesiredAdvance: noop,
          onOpen: (cb: (info: { isInitialConnect: boolean }) => void) => { openHooks.push(cb); },
          onClose: noop,
          reportLocalTriggersResult: (frame: LocalTriggerResultFrame) => { ltReported.push(frame); },
          reportPiiResult: (frame: (typeof piiReported)[number]) => { piiReported.push(frame); },
          reportAccountsResult: noop,
          reportImStatus: noop,
          reportEmailConnectResult: (frame: Record<string, unknown>) => { emailConnectReported.push(frame); },
          reportEmailApproveSendResult: (frame: Record<string, unknown>) => { emailApproveReported.push(frame); },
          reportRuntimeModels: noop,
          reportMachineUpdateStatus: noop,
          reportMachineTunnelRes: noop,
          invalidateAgentWakeCoverage: noop,
        },
        imConnectorManager: { handleCommand: imHandleCommand, hasTrigger: () => false, syncTriggers: imSyncTriggers },
        localPiiStore: piiStore,
        localTriggers: { status: ltStatus, start: noop, stop: noop, runNow: noop, delete: noop },
        inboxAckBeacons: { clearAgent: clearBeacon },
        selfSleepScheduler: null,
        botSync: { listMyBotsHttp, hasBot: () => true, handleBotFrame: noop },
        recovery: {
          restoreLocalWork: vi.fn(async () => {}),
          resyncPendingDiagnostics: vi.fn(async () => {}),
          bumpLocalMessageEpoch: bumpLocalEpoch,
          clearInterruptedTurnBestEffort: noop,
        },
        stopSignal: new AbortController().signal,
        log: { info: noop, warn: noop, error: noop, debug: noop, child: noop },
        isStopping: () => false,
        getFollowWatchdog: () => null,
        onBotRemoved,
        invalidateAgentUnreadBoundary: noop,
        refreshMachineQuotas: noop,
      } as unknown as RegisterDaemonWsHandlersDeps);

      const dispatch = (cmd: HostCommand) => {
        for (const fn of listeners) {
          if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
        }
      };

      // 1. pii:manage short-circuits reserved, case-variant, and invalid IDs before listMyBotsHttp/manage.
      const ops: PiiOperation[] = [
        { action: "list" },
        { action: "preview", text: "MACHINE_WS_SECRET", expectedRevision: seeded.revision },
        { action: "setEnabled", pluginId: "builtin.emails", enabled: false, expectedRevision: seeded.revision },
        { action: "remove", pluginId: customId, expectedRevision: seeded.revision },
      ];
      for (const badId of invalidIds) {
        for (const [idx, operation] of ops.entries()) {
          const requestId = `pii-${badId}-${idx}`;
          dispatch({ type: "pii:manage", botId: badId, requestId, operation });
          expect(piiReported.at(-1)).toEqual({
            type: "pii_result",
            botId: badId,
            requestId,
            result: { status: "error", code: "PII_BOT_NOT_FOUND" },
          });
        }
      }

      // 2. local_triggers:manage short-circuits before listMyBotsHttp/localTriggers.
      for (const badId of invalidIds) {
        dispatch({
          type: "local_triggers:manage",
          botId: badId,
          requestId: `lt-${badId}`,
          operation: { action: "list" },
        });
        expect(ltReported.at(-1)).toEqual({
          type: "local_triggers_result",
          botId: badId,
          requestId: `lt-${badId}`,
          result: { status: "error", code: "BOT_NOT_FOUND" },
        });
      }

      // 3. IM/email WS commands short-circuit invalid/reserved botIds without invoking handleCommand.
      const digest = "b".repeat(64);
      for (const badId of invalidIds) {
        dispatch({ type: "im:qr_start", requestId: `qr-${badId}`, botId: badId, triggerId: "t1", provider: "wechat" });
        dispatch({
          type: "im:config_sync", botId: badId, triggerId: "t1", provider: "gmail", action: "delete",
        });
        dispatch({
          type: "email:connect",
          requestId: `ec-${badId}`,
          botId: badId,
          triggerId: "t1",
          provider: "gmail",
          accountEmail: "bot@example.test",
          appPassword: "abcd efgh ijkl mnop",
        });
        expect(emailConnectReported.at(-1)).toMatchObject({ requestId: `ec-${badId}`, ok: false });
        dispatch({
          type: "email:approve_send",
          requestId: `ea-${badId}`,
          botId: badId,
          approvalId: "ap-1",
          decision: "approve",
          digest,
        });
        expect(emailApproveReported.at(-1)).toMatchObject({ requestId: `ea-${badId}`, ok: false, code: "not_found" });
      }

      // 4. Pre-handleBotFrame WS listener ignores invalid/reserved bot:added and bot:removed frames.
      const fetchSpy = vi.fn(async () => new Response(JSON.stringify({
        triggers: [
          { botId: "bot-1", triggerId: "t-ok", provider: "wechat", enabled: true },
          ...invalidIds.map((botId, idx) => ({ botId, triggerId: `t-${idx}`, provider: "wechat", enabled: true })),
        ],
      }), { status: 200 }));
      vi.stubGlobal("fetch", fetchSpy);
      try {
        for (const badId of invalidIds) {
          dispatch({
            type: "bot:added",
            botId: badId,
            name: "Injected",
            discriminator: "0001",
            ownerName: "Owner",
            ownerDiscriminator: "0001",
          });
          dispatch({ type: "bot:removed", botId: badId, reason: "deleted" });
        }
        expect(onBotRemoved).not.toHaveBeenCalled();
        expect(clearBeacon).not.toHaveBeenCalled();
        expect(bumpLocalEpoch).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();

        // 5. syncImTriggers filters out reserved/case-variant/invalid botIds before passing to imConnectorManager.
        openHooks[0]!({ isInitialConnect: true });
        await vi.waitFor(() => expect(imSyncTriggers).toHaveBeenCalledTimes(1));
        expect(imSyncTriggers).toHaveBeenCalledWith([
          expect.objectContaining({ botId: "bot-1", triggerId: "t-ok" }),
        ]);
      } finally {
        vi.unstubAllGlobals();
      }

      expect(listMyBotsHttp).not.toHaveBeenCalled();
      expect(manageSpy).not.toHaveBeenCalled();
      expect(ltStatus).not.toHaveBeenCalled();
      expect(imHandleCommand).not.toHaveBeenCalled();
      expect(existsSync(join(rootDir, "work_threads"))).toBe(false);
      expect(await piiStore.filter(MACHINE_INHERITED_PII_ID, "MACHINE_WS_SECRET")).toBe(true);
      expect(await piiStore.filter(MACHINE_INHERITED_PII_ID, "alice@example.com")).toBe(true);

      // Positive control: legitimate bound bot still resolves normally.
      dispatch({ type: "pii:manage", botId: "bot-1", requestId: "pii-valid-bot", operation: { action: "list" } });
      await vi.waitFor(() =>
        expect(piiReported.some((frame) => frame.requestId === "pii-valid-bot")).toBe(true),
      );
      expect(piiReported.at(-1)?.result.status).toBe("complete");
      expect(listMyBotsHttp).toHaveBeenCalledExactlyOnceWith(true);
    } finally {
      await piiStore.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("ignores accounts:manage when stopping and suppresses late replies if stopping begins mid-flight", async () => {
    const listeners: Array<(cmd: HostCommand) => unknown> = [];
    const accountsReported: unknown[] = [];
    let stopping = true;
    let releaseManage!: (res: { type: "accounts_result"; requestId: string; snapshot: unknown }) => void;
    const handleManage = vi.fn(
      () => new Promise<{ type: "accounts_result"; requestId: string; snapshot: unknown }>((r) => {
        releaseManage = r;
      }),
    );
    const noop = vi.fn();

    registerDaemonWsHandlers({
      opts: { serverUrl: "https://alook.ai", machineKey: "k" },
      channel: {
        onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
        onWakeDesiredAdvance: noop,
        onOpen: noop,
        onClose: noop,
        reportLocalTriggersResult: noop,
        reportPiiResult: noop,
        reportAccountsResult: (frame: unknown) => { accountsReported.push(frame); },
        reportImStatus: noop,
        reportEmailConnectResult: noop,
        reportEmailApproveSendResult: noop,
        reportRuntimeModels: noop,
        reportMachineUpdateStatus: noop,
        reportMachineTunnelRes: noop,
        invalidateAgentWakeCoverage: noop,
      },
      imConnectorManager: { handleCommand: vi.fn(async () => {}), hasTrigger: () => false, syncTriggers: noop },
      localPiiStore: { manage: noop },
      accountsService: { handleManage },
      inboxAckBeacons: { clearAgent: noop },
      selfSleepScheduler: null,
      botSync: { listMyBotsHttp: vi.fn(async () => []), hasBot: () => false, handleBotFrame: noop },
      recovery: {},
      stopSignal: new AbortController().signal,
      log: { info: noop, warn: noop, error: noop, debug: noop, child: noop },
      isStopping: () => stopping,
      getFollowWatchdog: () => null,
      invalidateAgentUnreadBoundary: noop,
      refreshMachineQuotas: noop,
    } as unknown as RegisterDaemonWsHandlersDeps);

    const dispatch = (cmd: HostCommand) => {
      for (const fn of listeners) {
        if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) return;
      }
    };

    // 1. Stopping at entry -> consumed without invoking accountsService.handleManage
    dispatch({
      type: "accounts:manage",
      requestId: "req_stop_entry",
      operation: { type: "list", refreshQuota: false },
    });
    expect(handleManage).not.toHaveBeenCalled();
    expect(accountsReported).toHaveLength(0);

    // 2. Stopping flips true mid-flight -> late reply is suppressed
    stopping = false;
    dispatch({
      type: "accounts:manage",
      requestId: "req_stop_mid",
      operation: { type: "list", refreshQuota: false },
    });
    expect(handleManage).toHaveBeenCalledTimes(1);
    stopping = true;
    releaseManage({ type: "accounts_result", requestId: "req_stop_mid", snapshot: { revision: 1, pools: [] } });
    await new Promise((r) => setTimeout(r, 15));
    expect(accountsReported).toHaveLength(0);
  });

  it("V12 P0-1: triggerScheduleSeed enrolls idle bots, marks 0-bot machines seeded, and re-seeds concurrent bot:added", async () => {
    const dirs: string[] = [];
    const makeStoreGw = () => {
      const dir = mkdtempSync(join(tmpdir(), "alook-seed-ws-"));
      dirs.push(dir);
      return createPinnedGateway({ daemonDir: dir, machineId: "cm_seed_1", ownerUserId: "u_1" });
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      // (a) Idle bound bot is actively enrolled via botSync.enrollAgent and seeded cleanly on channel.onOpen!
      const a = makeStoreGw();
      const keysA = new Map<string, string>();
      const enrollA = vi.fn(async (id: string) => {
        keysA.set(id, `rk_${id}`);
        return `rk_${id}`;
      });
      fetchSpy.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/schedule/events")) {
          const cid = new URL(url).searchParams.get("creatorId")!;
          return new Response(JSON.stringify({
            events: [{
              id: `sch_${cid}`, title: "Idle Task", description: "Run",
              createdBy: { id: cid }, sourceMessage: { ref: "/.dm/gus#1813#1" },
            }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      });
      const openHooksA: Array<(info: { isInitialConnect: boolean }) => void> = [];
      registerDaemonWsHandlers(makeStubWsHandlersDeps({
        opts: { serverUrl: "http://127.0.0.1:9999", machineKey: "mk" },
        channel: { onOpen: (cb: (info: { isInitialConnect: boolean }) => void) => openHooksA.push(cb) },
        ownerIngress: a.gateway,
        selfSleepScheduler: null,
        botSync: {
          listBotIds: () => ["bot_idle"], getEnrolledKey: (id: string) => keysA.get(id), enrollAgent: enrollA,
        },
      }));
      openHooksA[0]!({ isInitialConnect: true });
      await vi.waitFor(() => expect(a.gateway.needsScheduleSeed()).toBe(false));
      expect(enrollA).toHaveBeenCalledWith("bot_idle");
      expect(a.gateway.gateWsCommand({
        type: "agent:event",
        agentId: "bot_idle",
        launchId: "schrun_sch_bot_idle",
        config: { runtime: "codex-cli" } as never,
        prompt: buildScheduleEventPrompt({
          eventId: "sch_bot_idle", title: "Idle Task", description: "Run", scheduledAtMs: Date.now(),
          channelRef: "/.dm/gus#1813", seq: 1, channelType: "dm",
        }),
      })).toMatchObject({ ok: true });

      // (b) 0-bot pinned machine sets schedulesSeeded = true immediately once botSync.isBotCacheReady() is true
      const b = makeStoreGw();
      const openHooksB: Array<(info: { isInitialConnect: boolean }) => void> = [];
      registerDaemonWsHandlers(makeStubWsHandlersDeps({
        opts: { serverUrl: "http://127.0.0.1:9999", machineKey: "mk" },
        channel: { onOpen: (cb: (info: { isInitialConnect: boolean }) => void) => openHooksB.push(cb) },
        ownerIngress: b.gateway,
        selfSleepScheduler: null,
        botSync: { listBotIds: () => [], enrollAgent: vi.fn() },
      }));
      openHooksB[0]!({ isInitialConnect: true });
      await vi.waitFor(() => expect(b.gateway.needsScheduleSeed()).toBe(false));

      // (c) Concurrent bot:added during in-flight seed re-seeds new bot before setting schedulesSeeded = true
      const c = makeStoreGw();
      const botsC = ["bot_1"];
      const keysC = new Map<string, string>([["bot_1", "rk_1"]]);
      let releaseFirstFetch!: () => void;
      let firstFetchBlocked = false;
      fetchSpy.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/schedule/events")) {
          const cid = new URL(url).searchParams.get("creatorId")!;
          if (cid === "bot_1" && !firstFetchBlocked) {
            firstFetchBlocked = true;
            await new Promise<void>((r) => { releaseFirstFetch = r; });
          }
          return new Response(JSON.stringify({
            events: [{
              id: `sch_${cid}`, title: `Task ${cid}`, description: "Go",
              createdBy: { id: cid }, sourceMessage: { ref: "/.dm/gus#1813#2" },
            }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      });
      const openHooksC: Array<(info: { isInitialConnect: boolean }) => void> = [];
      registerDaemonWsHandlers(makeStubWsHandlersDeps({
        opts: { serverUrl: "http://127.0.0.1:9999", machineKey: "mk" },
        channel: { onOpen: (cb: (info: { isInitialConnect: boolean }) => void) => openHooksC.push(cb) },
        ownerIngress: c.gateway,
        selfSleepScheduler: null,
        botSync: {
          listBotIds: () => [...botsC],
          getEnrolledKey: (id: string) => keysC.get(id),
          enrollAgent: async (id: string) => {
            keysC.set(id, `rk_${id}`);
            return `rk_${id}`;
          },
        },
      }));
      openHooksC[0]!({ isInitialConnect: true });
      await vi.waitFor(() => expect(firstFetchBlocked).toBe(true));
      botsC.push("bot_2");
      releaseFirstFetch();
      await vi.waitFor(() => expect(c.gateway.needsScheduleSeed()).toBe(false));
      expect(c.gateway.gateWsCommand({
        type: "agent:event",
        agentId: "bot_2",
        launchId: "schrun_sch_bot_2",
        config: { runtime: "codex-cli" } as never,
        prompt: buildScheduleEventPrompt({
          eventId: "sch_bot_2", title: "Task bot_2", description: "Go", scheduledAtMs: Date.now(),
          channelRef: "/.dm/gus#1813", seq: 2, channelType: "dm",
        }),
      })).toMatchObject({ ok: true });
    } finally {
      fetchSpy.mockRestore();
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  });

  it("reports error frames on rejected owner-gated WS commands, IM delta/delete, and pin clear warn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-ws-rej-"));
    try {
      const imTriggerCfg = {
        triggerId: "tr_wx", botId: "bot_1", provider: "wechat" as const, enabled: true,
        name: "WX", accessPolicy: "allowlist" as const, allowedSenders: ["alice"], instruction: "help",
      };
      const { gateway } = createPinnedGateway({
        daemonDir: dir, machineId: "cm_wu_1234567890", ownerUserId: "owner_wu_1",
        seedBotIds: ["bot_1"], seedImTriggers: [imTriggerCfg],
      });
      const listeners: Array<(cmd: HostCommand) => unknown> = [];
      let onRejected: ((cmd: HostCommand, err: { code: string; error: string }) => void) | undefined;
      const reports = {
        localTriggers: vi.fn(), accounts: vi.fn(), emailApprove: vi.fn(), emailConnect: vi.fn(), imStatus: vi.fn(),
      };
      const warn = vi.fn();
      const imHandleCommand = vi.fn(async () => {});
      registerDaemonWsHandlers(makeStubWsHandlersDeps({
        channel: {
          onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
          setOwnerIngressRejectionHandler: (cb: (cmd: HostCommand, err: { code: string; error: string }) => void) => {
            onRejected = cb;
          },
          reportLocalTriggersResult: reports.localTriggers,
          reportAccountsResult: reports.accounts,
          reportImStatus: reports.imStatus,
          reportEmailConnectResult: reports.emailConnect,
          reportEmailApproveSendResult: reports.emailApprove,
        },
        imConnectorManager: {
          handleCommand: imHandleCommand, hasTrigger: () => true, getTriggerConfig: () => imTriggerCfg,
        },
        localTriggers: undefined,
        selfSleepScheduler: null,
        botSync: { listBotIds: () => ["bot_1"], handleBotFrame: vi.fn() },
        log: { warn },
        ownerIngress: gateway,
        resolvePinStore: () => ({ clear: () => { throw new Error("pin clear fail"); } }),
      }));

      const rejErr = { code: "OWNER_SIG_REQUIRED", error: "signature required" };
      const rejCases: Array<[Record<string, unknown>, ReturnType<typeof vi.fn>, Record<string, unknown>]> = [
        [
          { type: "local_triggers:manage", requestId: "r_lt", botId: "bot_1",
            operation: { action: "delete", triggerId: "t1" } },
          reports.localTriggers, { requestId: "r_lt" },
        ],
        [
          { type: "accounts:manage", requestId: "r_ac",
            operation: { type: "remove", poolId: "claude", expectedRevision: 1, accountId: "a1" } },
          reports.accounts, { requestId: "r_ac" },
        ],
        [
          { type: "email:approve_send", requestId: "r_ea", botId: "bot_1",
            approvalId: "ap_1", decision: "approve", digest: "sha256:abc" },
          reports.emailApprove, { requestId: "r_ea", ok: false },
        ],
        [
          { type: "email:connect", requestId: "r_ec", botId: "bot_1",
            triggerId: "tr_gm", provider: "gmail", accountEmail: "me@example.com" },
          reports.emailConnect, { requestId: "r_ec", ok: false },
        ],
        [
          { type: "im:qr_start", requestId: "r_qr", botId: "bot_1", triggerId: "tr_wx", provider: "wechat" },
          reports.imStatus, { status: "error" },
        ],
      ];
      for (const [cmd, spy, expected] of rejCases) {
        onRejected?.(cmd as HostCommand, rejErr);
        expect(spy).toHaveBeenCalledWith(expect.objectContaining(expected));
      }

      const dispatch = (cmd: HostCommand) => {
        for (const fn of listeners) if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
      };
      imHandleCommand.mockResolvedValueOnce(undefined);
      dispatch({
        type: "im:config_sync", action: "set_enabled", botId: "bot_1", triggerId: "tr_wx", enabled: false,
      } as HostCommand);
      imHandleCommand.mockRejectedValueOnce(new Error("delta fail"));
      dispatch({
        type: "im:config_sync", action: "allow_sender", botId: "bot_1",
        triggerId: "tr_unknown_in_store", senderId: "bob",
      } as HostCommand);
      imHandleCommand.mockResolvedValueOnce(undefined);
      dispatch({ type: "im:config_sync", action: "upsert", ...imTriggerCfg } as HostCommand);
      imHandleCommand.mockRejectedValueOnce(new Error("upsert fail"));
      dispatch({ type: "im:config_sync", action: "upsert", ...imTriggerCfg } as HostCommand);
      dispatch({ type: "local_clones:teardown_remote", agentId: "bot_1" } as HostCommand);
      await new Promise((r) => setTimeout(r, 15));
      expect(imHandleCommand).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
