import { describe, expect, it, vi } from "vitest";
import type { HostCommand, LocalTriggerOperation, LocalTriggerResultFrame, LocalTriggerSummary } from "@alook/shared";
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
  const listMyBotsHttp = vi.fn(async () => (overrides.boundBotIds ?? ["bot-1"]).map((id) => ({ id })));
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
      sendTunnelRes: noop,
      invalidateAgentWakeCoverage: noop,
    },
    imConnectorManager: { applyConfigSync: noop, startQrLogin: noop, connectEmail: noop, approveEmailSend: noop },
    localPiiStore: { manage: noop },
    localTriggers,
    inboxAckBeacons: { clearAgent: noop },
    selfSleepScheduler: null,
    botSync: { listMyBotsHttp, handleBotFrame: noop },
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
});
