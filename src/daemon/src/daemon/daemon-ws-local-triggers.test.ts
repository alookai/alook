import { describe, expect, it, vi } from "vitest";
import type { HostCommand, LocalTriggerResultFrame, LocalTriggerSummary } from "@alook/shared";
import { WS_CONTROL_COMMAND_CONSUMED } from "../server/ws-control-channel.js";
import { LocalTriggerError } from "../triggers/types.js";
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
  boundBotIds?: string[];
  localTriggers?: RegisterDaemonWsHandlersDeps["localTriggers"];
} = {}) {
  const listeners: Array<(cmd: HostCommand) => unknown> = [];
  const reported: LocalTriggerResultFrame[] = [];
  const listMyBotsHttp = vi.fn(async () =>
    (overrides.boundBotIds ?? ["bot-1"]).map((id) => ({ id })),
  );
  const localTriggers = "localTriggers" in overrides
    ? overrides.localTriggers
    : {
      status: vi.fn(() => ({ triggers: [triggerItem] })),
      start: vi.fn(() => triggerItem),
      stop: vi.fn(async () => ({ ...triggerItem, enabled: false, running: false })),
      runNow: vi.fn(() => ({ ...triggerItem, inFlight: true })),
      delete: vi.fn(async () => ({ deleted: true as const, id: "lt_abcdef" })),
    };

  const deps = {
    opts: { serverUrl: "https://alook.ai", machineKey: "k" },
    channel: {
      onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
      onWakeDesiredAdvance: vi.fn(),
      onOpen: vi.fn(),
      onClose: vi.fn(),
      reportLocalTriggersResult: (frame: LocalTriggerResultFrame) => { reported.push(frame); },
      reportPiiResult: vi.fn(),
      reportAccountsResult: vi.fn(),
      reportImStatus: vi.fn(),
      reportEmailConnectResult: vi.fn(),
      reportEmailApproveSendResult: vi.fn(),
      reportRuntimeModels: vi.fn(),
      reportMachineUpdateStatus: vi.fn(),
      sendTunnelRes: vi.fn(),
      invalidateAgentWakeCoverage: vi.fn(),
    },
    imConnectorManager: {
      applyConfigSync: vi.fn(),
      startQrLogin: vi.fn(),
      connectEmail: vi.fn(),
      approveEmailSend: vi.fn(),
    },
    localPiiStore: { manage: vi.fn() },
    localTriggers,
    inboxAckBeacons: { clearAgent: vi.fn() },
    selfSleepScheduler: null,
    botSync: { listMyBotsHttp, handleBotFrame: vi.fn() },
    recovery: {},
    stopSignal: new AbortController().signal,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: vi.fn() },
    isStopping: () => false,
    getFollowWatchdog: () => null,
    invalidateAgentUnreadBoundary: vi.fn(),
    refreshMachineQuotas: vi.fn(),
  } as unknown as RegisterDaemonWsHandlersDeps;

  registerDaemonWsHandlers(deps);

  const dispatch = async (cmd: HostCommand) => {
    for (const fn of listeners) {
      if (fn(cmd) === WS_CONTROL_COMMAND_CONSUMED) break;
    }
    await new Promise((r) => setTimeout(r, 10));
  };

  return { dispatch, reported, localTriggers, listMyBotsHttp };
}

describe("daemon WS local_triggers:manage handler", () => {
  it("executes list, setEnabled (start/stop), runNow, and delete for bound bots", async () => {
    const { dispatch, reported, localTriggers } = setupHarness();

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r1",
      botId: "bot-1",
      operation: { action: "list" },
    });
    expect(reported.at(-1)).toEqual({
      type: "local_triggers_result",
      botId: "bot-1",
      requestId: "r1",
      result: { status: "complete", triggers: [triggerItem] },
    });

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r2",
      botId: "bot-1",
      operation: { action: "setEnabled", triggerId: "lt_abcdef", enabled: true },
    });
    expect(localTriggers!.start).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r3",
      botId: "bot-1",
      operation: { action: "setEnabled", triggerId: "lt_abcdef", enabled: false },
    });
    expect(localTriggers!.stop).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r4",
      botId: "bot-1",
      operation: { action: "runNow", triggerId: "lt_abcdef" },
    });
    expect(localTriggers!.runNow).toHaveBeenCalledWith("bot-1", "lt_abcdef");

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r5",
      botId: "bot-1",
      operation: { action: "delete", triggerId: "lt_abcdef" },
    });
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
    const { dispatch, reported } = setupHarness({
      localTriggers: {
        status: vi.fn(() => ({ triggers: [poisoned] })),
        start: vi.fn(() => poisoned),
        stop: vi.fn(async () => poisoned),
        runNow: vi.fn(() => poisoned),
        delete: vi.fn(async () => ({ deleted: true as const, id: "lt_abcdef" })),
      },
    });

    await dispatch({
      type: "local_triggers:manage",
      requestId: "r-sanitize",
      botId: "bot-1",
      operation: { action: "list" },
    });
    const res = reported.at(-1)?.result;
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

  it("returns BOT_NOT_FOUND for unbound bots, TRIGGER_NOT_FOUND with snapshot, and TRIGGER_UNAVAILABLE on failure", async () => {
    const unbound = setupHarness({ boundBotIds: ["other-bot"] });
    await unbound.dispatch({
      type: "local_triggers:manage",
      requestId: "r-unbound",
      botId: "bot-1",
      operation: { action: "list" },
    });
    expect(unbound.reported.at(-1)?.result).toEqual({ status: "error", code: "BOT_NOT_FOUND" });

    const missingService = setupHarness({ localTriggers: undefined });
    await missingService.dispatch({
      type: "local_triggers:manage",
      requestId: "r-nosvc",
      botId: "bot-1",
      operation: { action: "list" },
    });
    expect(missingService.reported.at(-1)?.result).toEqual({ status: "error", code: "TRIGGER_UNAVAILABLE" });

    const notFound = setupHarness({
      localTriggers: {
        status: vi.fn(() => ({ triggers: [] })),
        start: vi.fn(() => { throw new LocalTriggerError("not_found", 404, "missing"); }),
        stop: vi.fn(async () => { throw new Error("boom"); }),
        runNow: vi.fn(() => { throw new LocalTriggerError("not_found", 404, "missing"); }),
        delete: vi.fn(async () => ({ deleted: true as const, id: "lt_abcdef" })),
      },
    });
    await notFound.dispatch({
      type: "local_triggers:manage",
      requestId: "r-nf",
      botId: "bot-1",
      operation: { action: "runNow", triggerId: "lt_abcdef" },
    });
    expect(notFound.reported.at(-1)?.result).toEqual({
      status: "error",
      code: "TRIGGER_NOT_FOUND",
      triggers: [],
    });

    await notFound.dispatch({
      type: "local_triggers:manage",
      requestId: "r-err",
      botId: "bot-1",
      operation: { action: "setEnabled", triggerId: "lt_abcdef", enabled: false },
    });
    expect(notFound.reported.at(-1)?.result).toEqual({
      status: "error",
      code: "TRIGGER_UNAVAILABLE",
    });
  });
});
