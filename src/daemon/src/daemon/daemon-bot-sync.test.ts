import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import type { DaemonBot } from "./daemon-types.js";
import type { AgentProcessManager } from "../manager/index.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import { taggedStubLogger } from "../test-utils/daemon-test-harness.js";

function makeBot(id: string, name = `Bot-${id}`): DaemonBot {
  return {
    id,
    name,
    discriminator: "0001",
    ownerName: "Owner",
    ownerDiscriminator: "0001",
    runtime: "claude",
    modelName: "claude-sonnet-4-6",
    reasoningEffort: null,
    runtimeConfigRevision: 1,
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBotSyncHarness(opts?: {
  activeAgents?: string[];
  loadedCloneAgents?: string[];
}) {
  const stopCalls: Array<{ botId: string; options: unknown }> = [];
  const cloneCommandCalls: Array<{ botId: string; cmd: string }> = [];
  const teardownCalls: Array<{ botId: string; deleted: boolean }> = [];
  const cacheRemovedCalls: string[] = [];
  const removedDirs: string[] = [];
  const activeAgentIds = new Set(opts?.activeAgents ?? []);
  const loadedCloneIds = new Set(opts?.loadedCloneAgents ?? []);

  const manager = {
    snapshot: () => ({
      agents: Object.fromEntries([...activeAgentIds].map((id) => [id, { status: "running" }])),
    }),
    stop: vi.fn(async (botId: string, options?: unknown) => {
      stopCalls.push({ botId, options });
      activeAgentIds.delete(botId);
    }),
    agentActivity: vi.fn(() => "idle"),
  } as unknown as AgentProcessManager;

  const localClones = {
    onBotCommand: vi.fn(async (botId: string, cmd: string) => {
      cloneCommandCalls.push({ botId, cmd });
      if (cmd === "removed") loadedCloneIds.delete(botId);
    }),
    runtime: {
      loadedCloneAgentIds: () => [...loadedCloneIds],
      drainPendingOwnerDmDeletes: vi.fn(async () => {}),
    },
  } as unknown as DaemonLocalClonesRuntime;

  const timeline = {
    pendingIdleResetEvents: () => [],
  } as unknown as ReturnType<typeof createTimelineRecorder>;

  const abort = new AbortController();
  const botSync = createDaemonBotSync({
    serverUrl: "http://daemon-bot-sync.test",
    machineKey: "cmk_test",
    stopSignal: abort.signal,
    log: taggedStubLogger(),
    timeline,
    isStopping: () => false,
    getBroker: () => null,
    getLocalClones: () => localClones,
    getManager: () => manager,
    getChannel: () => null,
    invalidateAgentUnreadBoundary: vi.fn(),
    removeManagedBotDirectory: (botId) => removedDirs.push(botId),
    onBotCacheRemoved: (botId) => cacheRemovedCalls.push(botId),
    onBotRemovedTeardown: async (botId, deleted) => {
      teardownCalls.push({ botId, deleted });
    },
  });

  return {
    botSync,
    stopCalls,
    cloneCommandCalls,
    teardownCalls,
    cacheRemovedCalls,
    removedDirs,
    activeAgentIds,
    loadedCloneIds,
  };
}

describe("daemon-bot-sync offline removal teardown & concurrent WS races", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("tears down bots removed while offline on reconnect coldStartWarmup without deleting managed dir", async () => {
    const h = makeBotSyncHarness({
      activeAgents: ["bot_removed", "bot_keep"],
      loadedCloneAgents: ["bot_clone_only"],
    });
    let serverBots = [makeBot("bot_removed"), makeBot("bot_keep")];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "crk_live" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ bots: serverBots, allowedRemoteBotIds: ["bot_removed", "bot_keep"] }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // Initial warmup loads both bots + enrolls bot_removed.
    expect(await h.botSync.coldStartWarmup()).toBe(true);
    await expect(h.botSync.enrollAgent("bot_removed")).resolves.toBe("crk_live");
    expect(h.botSync.getEnrolledKey("bot_removed")).toBe("crk_live");
    expect(h.botSync.hasBot("bot_removed")).toBe(true);
    // bot_clone_only was not in serverBots on initial warmup -> already torn down.
    expect(h.cloneCommandCalls).toContainEqual({ botId: "bot_clone_only", cmd: "removed" });

    h.stopCalls.length = 0;
    h.cloneCommandCalls.length = 0;
    h.teardownCalls.length = 0;
    h.cacheRemovedCalls.length = 0;
    h.loadedCloneIds.add("bot_removed");

    // Bot deactivated/deleted while offline; reconnect coldStartWarmup receives only bot_keep.
    serverBots = [makeBot("bot_keep")];
    expect(await h.botSync.coldStartWarmup()).toBe(true);

    expect(h.botSync.hasBot("bot_removed")).toBe(false);
    expect(h.botSync.hasBot("bot_keep")).toBe(true);
    expect(h.botSync.getEnrolledKey("bot_removed")).toBeUndefined();
    expect(h.cloneCommandCalls).toEqual([{ botId: "bot_removed", cmd: "removed" }]);
    expect(h.stopCalls).toEqual([{ botId: "bot_removed", options: undefined }]);
    expect(h.teardownCalls).toEqual([{ botId: "bot_removed", deleted: false }]);
    expect(h.cacheRemovedCalls).toEqual(["bot_removed"]);
    // Non-destructive teardown: never delete managed dir because deactivate vs delete is unknown on reconnect.
    expect(h.removedDirs).toEqual([]);
  });

  it("preserves concurrent bot:added and never resurrects concurrent bot:removed during warmup fetch", async () => {
    const h = makeBotSyncHarness({ activeAgents: ["bot_stale_removed", "bot_keep"] });
    h.botSync.replaceBotCache([makeBot("bot_stale_removed"), makeBot("bot_keep")]);
    h.stopCalls.length = 0;
    h.cacheRemovedCalls.length = 0;
    h.teardownCalls.length = 0;

    const gate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => gate.promise));

    const warmupPromise = h.botSync.coldStartWarmup();
    await Promise.resolve();

    // While HTTP snapshot is in flight:
    // 1. Live WS adds bot_new (absent from HTTP response) -> MUST survive.
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_new",
      name: "NewBot",
      discriminator: "1111",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    // 2. Live WS removes bot_stale_removed (still present in stale HTTP response) -> MUST NOT resurrect.
    h.botSync.handleBotFrame({
      type: "bot:removed",
      botId: "bot_stale_removed",
      reason: "deleted",
    });

    gate.resolve(new Response(
      JSON.stringify({ bots: [makeBot("bot_stale_removed"), makeBot("bot_keep")] }),
      { status: 200 },
    ));
    expect(await warmupPromise).toBe(true);

    expect(h.botSync.hasBot("bot_new")).toBe(true);
    expect(h.botSync.hasBot("bot_keep")).toBe(true);
    expect(h.botSync.hasBot("bot_stale_removed")).toBe(false);
    // bot_stale_removed was torn down ONCE by live bot:removed, NOT re-triggered by cache sync.
    expect(h.cacheRemovedCalls).toEqual([]);
    expect(h.stopCalls.filter((c) => c.botId === "bot_stale_removed")).toHaveLength(1);
    await vi.waitFor(() => expect(h.removedDirs).toEqual(["bot_stale_removed"]));
  });

  it("ensureBotEnrolled deferred refresh also tears down bots missing from server snapshot", async () => {
    const h = makeBotSyncHarness({ activeAgents: ["bot_gone"] });
    h.botSync.replaceBotCache([makeBot("bot_gone")]);
    h.stopCalls.length = 0;
    h.cacheRemovedCalls.length = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "crk_other" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [makeBot("bot_other")] }), { status: 200 });
    }));

    await h.botSync.ensureBotEnrolled("bot_other");
    expect(h.botSync.hasBot("bot_other")).toBe(true);
    expect(h.botSync.hasBot("bot_gone")).toBe(false);
    expect(h.stopCalls).toEqual([{ botId: "bot_gone", options: undefined }]);
    expect(h.cacheRemovedCalls).toEqual(["bot_gone"]);
  });

  it("skips deleting managed bot directory when teardown fails or bot is re-added mid-teardown", async () => {
    const h = makeBotSyncHarness({ activeAgents: ["bot_err", "bot_readd"] });
    const stopGate = makeDeferred<void>();
    const stopMock = vi.fn(async (botId: string) => {
      if (botId === "bot_err") throw new Error("stop failed");
      await stopGate.promise;
    });
    const abort = new AbortController();
    const removedDirs: string[] = [];
    const botSync = createDaemonBotSync({
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: abort.signal,
      log: taggedStubLogger(),
      timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
        typeof createTimelineRecorder
      >,
      isStopping: () => false,
      getBroker: () => null,
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        stop: stopMock,
      }) as unknown as AgentProcessManager,
      getChannel: () => null,
      invalidateAgentUnreadBoundary: vi.fn(),
      removeManagedBotDirectory: (botId) => removedDirs.push(botId),
    });

    // 1. Teardown rejection skips removeManagedBotDirectory and logs warning.
    botSync.handleBotFrame({ type: "bot:removed", botId: "bot_err", reason: "deleted" });
    await vi.waitFor(() => expect(stopMock).toHaveBeenCalledWith("bot_err", {
      awaitPendingSpawn: true,
      throwOnStopFailure: true,
    }));
    await Promise.resolve();
    expect(removedDirs).toEqual([]);

    // 2. Concurrent bot:added while teardown awaits stop skips removeManagedBotDirectory.
    botSync.handleBotFrame({ type: "bot:removed", botId: "bot_readd", reason: "deleted" });
    botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_readd",
      name: "ReAdded",
      discriminator: "2222",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    stopGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(removedDirs).toEqual([]);
    expect(h.removedDirs).toEqual([]);
  });
});
