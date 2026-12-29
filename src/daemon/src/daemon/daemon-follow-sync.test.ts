import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentProcessManager } from "../manager/index.js";
import { taggedStubLogger } from "../test-utils/daemon-test-harness.js";
import { createDaemonFollowSync } from "./daemon-follow-sync.js";

function makeFollowEntry(channelId: string, channel: string) {
  return {
    channelId,
    channel,
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

describe("daemon-follow-sync A2-P1-5 removal fencing & live-session delivery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("filters removed bots in applyFollowSnapshot and bumps generation on clearAgent", () => {
    const activeBots = new Set(["bot_keep"]);
    const manager = {
      snapshot: () => ({ agents: {} }),
      hasLiveSession: () => false,
      deliver: vi.fn(() => true),
    } as unknown as AgentProcessManager;

    const followSync = createDaemonFollowSync({
      serverUrl: "http://follow-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => false,
      hasBot: (agentId) => activeBots.has(agentId),
      getRestoreEpoch: () => 1,
      getManager: () => manager,
      deliverLocalMessage: vi.fn(async () => true),
      channelFollowClock: {
        now: () => 1_000,
        scheduleMs: [5_000],
        setTimer: (cb) => setTimeout(cb, 60_000),
        clearTimer: (t) => clearTimeout(t),
      },
    });
    followSync.initWatchdog();

    followSync.applyFollowSnapshot({
      bot_keep: [makeFollowEntry("ch_1", "/S#1/general")],
      bot_removed: [makeFollowEntry("ch_2", "/S#1/old")],
    });

    const watchdog = followSync.getWatchdog()!;
    expect(watchdog.hasFollowedChannels("bot_keep")).toBe(true);
    expect(watchdog.hasFollowedChannels("bot_removed")).toBe(false);

    const genBefore = followSync.getMutationGeneration();
    followSync.clearAgent("bot_keep");
    expect(followSync.getMutationGeneration()).toBe(genBefore + 1);
    expect(watchdog.hasFollowedChannels("bot_keep")).toBe(false);

    followSync.stop();
  });

  it("gates watchdog deliver and syncAgentFollow on hasBot, isStopping, and manager.hasLiveSession", async () => {
    const activeBots = new Set(["bot_live", "bot_idle", "bot_gone"]);
    let stopping = false;
    const liveSessions = new Set(["bot_live"]);
    const scheduled: Array<() => void> = [];
    const managerDeliver = vi.fn(() => true);
    const deliverLocalMessage = vi.fn(async () => true);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("botId=bot_live")) {
        return Response.json({ follows: { bot_live: [makeFollowEntry("ch_live", "/S#1/live")] } });
      }
      if (url.includes("botId=bot_idle")) {
        return Response.json({ follows: { bot_idle: [makeFollowEntry("ch_idle", "/S#1/idle")] } });
      }
      return Response.json({ follows: { bot_gone: [makeFollowEntry("ch_gone", "/S#1/gone")] } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const manager = {
      snapshot: () => ({
        agents: {
          bot_live: {
            status: "running",
            resetting: false,
            execution: { sessionInstanceId: "s1", lease: { state: "none", lastTerminal: null } },
            pendingAdmissions: [],
            inbox: [],
          },
          bot_idle: {
            status: "idle",
            resetting: false,
            execution: { sessionInstanceId: null, lease: { state: "detached" } },
            pendingAdmissions: [],
            inbox: [],
          },
          bot_gone: {
            status: "idle",
            resetting: false,
            execution: { sessionInstanceId: null, lease: { state: "detached" } },
            pendingAdmissions: [],
            inbox: [],
          },
        },
      }),
      hasLiveSession: (id: string) => liveSessions.has(id),
      deliver: managerDeliver,
    } as unknown as AgentProcessManager;

    let nowMs = 10_000;
    const followSync = createDaemonFollowSync({
      serverUrl: "http://follow-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => stopping,
      hasBot: (agentId) => activeBots.has(agentId),
      getRestoreEpoch: () => 1,
      getManager: () => manager,
      deliverLocalMessage,
      channelFollowClock: {
        now: () => nowMs,
        scheduleMs: [1_000],
        setTimer: (cb) => {
          scheduled.push(cb);
          return scheduled.length as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => {},
      },
    });
    followSync.initWatchdog();

    followSync.applyFollowSnapshot({
      bot_live: [makeFollowEntry("ch_live", "/S#1/live")],
      bot_idle: [makeFollowEntry("ch_idle", "/S#1/idle")],
      bot_gone: [makeFollowEntry("ch_gone", "/S#1/gone")],
    });
    expect(scheduled).toHaveLength(3);

    // 1. Live session delivers directly through manager.deliver, NOT deliverLocalMessage.
    nowMs = 11_000;
    scheduled[0]!();
    await vi.waitFor(() => expect(managerDeliver).toHaveBeenCalledTimes(1));
    expect(managerDeliver).toHaveBeenCalledWith("bot_live", expect.objectContaining({ text: expect.any(String) }));
    expect(deliverLocalMessage).not.toHaveBeenCalled();

    // 2. Non-live (idle leftover) session delegates to deliverLocalMessage instead of manager.deliver.
    scheduled[1]!();
    await vi.waitFor(() => expect(deliverLocalMessage).toHaveBeenCalledTimes(1));
    expect(deliverLocalMessage).toHaveBeenCalledWith(
      "bot_idle",
      expect.objectContaining({ text: expect.any(String) }),
    );
    expect(managerDeliver).toHaveBeenCalledTimes(1);

    // 3. Removed bot skips HTTP sync and delivers nothing when timer fires after removal.
    const fetchesBeforeGone = fetchMock.mock.calls.length;
    activeBots.delete("bot_gone");
    scheduled[2]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeGone);
    expect(managerDeliver).toHaveBeenCalledTimes(1);
    expect(deliverLocalMessage).toHaveBeenCalledTimes(1);

    // 4. Bot removed mid-syncAgentFollow returns [] without delivering after fetch settles.
    let releaseMidFetch!: (res: Response) => void;
    const midFetchGate = new Promise<Response>((resolve) => { releaseMidFetch = resolve; });
    fetchMock.mockImplementationOnce(() => midFetchGate);
    activeBots.add("bot_mid_gone");
    const watchdog = followSync.getWatchdog() as unknown as {
      options: {
        deliver: (agentId: string, msg: { id: string; text: string }) => unknown;
        syncAgentFollow: (agentId: string) => Promise<unknown>;
      };
    };
    const midSyncPromise = watchdog.options.syncAgentFollow("bot_mid_gone");
    await Promise.resolve();
    activeBots.delete("bot_mid_gone");
    releaseMidFetch(Response.json({ follows: { bot_mid_gone: [makeFollowEntry("ch_m", "/S#1/m")] } }));
    expect(await midSyncPromise).toEqual([]);

    // 5. Direct watchdog deliver when stopping returns false without touching manager or local delivery.
    stopping = true;
    expect(watchdog.options.deliver("bot_live", { id: "m1", text: "hi" })).toBe(false);
    expect(managerDeliver).toHaveBeenCalledTimes(1);

    followSync.stop();
  });
});
