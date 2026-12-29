import { afterEach, describe, expect, it, vi } from "vitest";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import { createDaemonRecovery } from "./daemon-recovery.js";
import { createDaemonImConnectorManager } from "./daemon-ws-handlers.js";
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
    let allowedRemoteBotIds = ["bot_remote_ok", "bot_removed"];
    let allowedPeerMachineIds = ["cm_peer_ok"];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "crk_live" }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ bots: serverBots, allowedRemoteBotIds, allowedPeerMachineIds }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // Initial warmup loads both bots, tears down stale clone agent, AND still applies remote auth.
    expect(await h.botSync.coldStartWarmup()).toBe(true);
    await expect(h.botSync.enrollAgent("bot_removed")).resolves.toBe("crk_live");
    expect(h.botSync.getEnrolledKey("bot_removed")).toBe("crk_live");
    expect(h.botSync.hasBot("bot_removed")).toBe(true);
    // bot_clone_only was not in serverBots on initial warmup -> already torn down.
    expect(h.cloneCommandCalls).toContainEqual({ botId: "bot_clone_only", cmd: "removed" });
    const fetchesBeforeAuthCheck = fetchMock.mock.calls.length;
    expect(await h.botSync.isAllowedRemoteBot("bot_remote_ok")).toBe(true);
    expect(await h.botSync.isAllowedPeerMachine?.("cm_peer_ok")).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeAuthCheck);

    h.stopCalls.length = 0;
    h.cloneCommandCalls.length = 0;
    h.teardownCalls.length = 0;
    h.cacheRemovedCalls.length = 0;
    h.loadedCloneIds.add("bot_removed");

    // Bot deactivated/deleted while offline; reconnect coldStartWarmup receives only bot_keep
    // plus updated peer machine auth -> teardown must not self-skip replaceAllowedRemoteAuth.
    serverBots = [makeBot("bot_keep")];
    allowedRemoteBotIds = ["bot_remote_ok", "bot_remote_new"];
    allowedPeerMachineIds = ["cm_peer_new"];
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
    const fetchesAfterReconnect = fetchMock.mock.calls.length;
    expect(await h.botSync.isAllowedRemoteBot("bot_remote_new")).toBe(true);
    expect(await h.botSync.isAllowedPeerMachine?.("cm_peer_new")).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(fetchesAfterReconnect);
    expect(await h.botSync.isAllowedRemoteBot("bot_removed")).toBe(false);
  });

  it("preserves concurrent bot:added and never resurrects concurrent bot:removed during warmup fetch", async () => {
    const h = makeBotSyncHarness({ activeAgents: ["bot_stale_removed", "bot_keep"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(
        JSON.stringify({ bots: [makeBot("bot_stale_removed"), makeBot("bot_keep")] }),
        { status: 200 },
      )),
    );
    await h.botSync.refreshBotCache();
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ bots: [makeBot("bot_gone")] }), { status: 200 })),
    );
    await h.botSync.refreshBotCache();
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

  it("refreshBotCache guards concurrent WS mutations, coalesces calls, and propagates HTTP errors", async () => {
    const h = makeBotSyncHarness({ activeAgents: ["bot_stale", "bot_keep"] });
    const seedFetch = vi.fn(async () => new Response(
      JSON.stringify({ bots: [makeBot("bot_stale"), makeBot("bot_keep")] }),
      { status: 200 },
    ));
    vi.stubGlobal("fetch", seedFetch);
    await h.botSync.refreshBotCache();
    h.stopCalls.length = 0;
    h.cacheRemovedCalls.length = 0;

    // 1. Concurrent refreshBotCache coalesces, preserves live bot:added, and does not resurrect bot:removed.
    const gate = makeDeferred<Response>();
    const gatedFetch = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", gatedFetch);
    const p1 = h.botSync.refreshBotCache();
    const p2 = h.botSync.refreshBotCache();
    await Promise.resolve();
    expect(gatedFetch).toHaveBeenCalledTimes(1);

    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_live_add",
      name: "LiveAdd",
      discriminator: "3333",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    h.botSync.handleBotFrame({ type: "bot:removed", botId: "bot_stale" });

    gate.resolve(new Response(
      JSON.stringify({ bots: [makeBot("bot_stale"), makeBot("bot_keep")] }),
      { status: 200 },
    ));
    await Promise.all([p1, p2]);
    expect(h.botSync.hasBot("bot_live_add")).toBe(true);
    expect(h.botSync.hasBot("bot_stale")).toBe(false);
    expect(h.cacheRemovedCalls).toEqual([]);

    // 2. HTTP error propagates so IM delivery can retry, and clears in-flight state for the next call.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    await expect(h.botSync.refreshBotCache()).rejects.toThrow("listMyBots 503");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ bots: [makeBot("bot_keep")] }),
      { status: 200 },
    )));
    await expect(h.botSync.refreshBotCache()).resolves.toBeUndefined();
    expect(h.botSync.hasBot("bot_keep")).toBe(true);
  });

  it("createDaemonImConnectorManager refreshes cold bot cache via refreshBotCache and delivers IM prompt", async () => {
    const h = makeBotSyncHarness();
    const register = vi.fn();
    const deliver = vi.fn();
    const manager = {
      snapshot: () => ({ agents: {} }),
      register,
      deliver,
    } as unknown as AgentProcessManager;
    const imManager = createDaemonImConnectorManager({
      stateRootDir: "/tmp/alook-im-refresh-test",
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => false,
      getChannel: () => null,
      getManager: () => manager,
      getRouter: () => null,
      getBotSync: () => h.botSync,
    });
    const deliverIm = (
      imManager as unknown as {
        opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
      }
    ).opts.onDeliverImEvent;

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "crk_im" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [makeBot("bot_im")] }), { status: 200 });
    }));

    await deliverIm("bot_im", "[IM] hello");
    expect(h.botSync.hasBot("bot_im")).toBe(true);
    expect(register).toHaveBeenCalledWith("bot_im", expect.objectContaining({ runtimeConfig: expect.anything() }));
    expect(deliver).toHaveBeenCalledWith("bot_im", expect.objectContaining({ text: "[IM] hello" }));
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

  it(
    "hydrates runtime on bot:added and refreshes missing runtime in IM and local recovery",
    async () => {
    const h = makeBotSyncHarness();
    let serverBots: DaemonBot[] = [
      {
        ...makeBot("bot_async"),
        runtime: "codex",
        modelName: "gpt-5",
        reasoningEffort: "high",
        runtimeConfigRevision: 3,
      },
    ];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "crk_hydrated" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: serverBots }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. bot:added triggers async hydration to fill runtime/model metadata without tearing down live bots.
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_async",
      name: "AsyncBot",
      discriminator: "4444",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(h.botSync.getBot("bot_async")?.runtime).toBe("codex"));
    expect(h.botSync.getBot("bot_async")?.modelName).toBe("gpt-5");

    // 2. When bot:added entry still lacks runtime (e.g. initial async fetch returned empty/failed),
    //    IM delivery refreshes bot cache because !getBot(botId)?.runtime and succeeds.
    serverBots = [];
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_im_late",
      name: "LateImBot",
      discriminator: "5555",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(h.botSync.hasBot("bot_im_late")).toBe(true);
    expect(h.botSync.getBot("bot_im_late")?.runtime).toBeUndefined();

    serverBots = [makeBot("bot_im_late")];
    const registerIm = vi.fn();
    const deliverImMock = vi.fn();
    const imManager = createDaemonImConnectorManager({
      stateRootDir: "/tmp/alook-im-missing-runtime-test",
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => false,
      getChannel: () => null,
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        register: registerIm,
        deliver: deliverImMock,
      }) as unknown as AgentProcessManager,
      getRouter: () => null,
      getBotSync: () => h.botSync,
    });
    const deliverIm = (
      imManager as unknown as {
        opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
      }
    ).opts.onDeliverImEvent;
    await deliverIm("bot_im_late", "[IM] late runtime");
    expect(registerIm).toHaveBeenCalledWith(
      "bot_im_late",
      expect.objectContaining({ runtimeConfig: expect.anything() }),
    );
    expect(deliverImMock).toHaveBeenCalledWith(
      "bot_im_late",
      expect.objectContaining({ text: "[IM] late runtime" }),
    );

    // 3. Local recovery (deliverLocalMessage) refreshes missing runtime before register,
    //    and re-checks localMessageEpochs / isStopping after refreshBotCache().
    serverBots = [];
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_rec_ok",
      name: "RecBot",
      discriminator: "6666",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(5));
    expect(h.botSync.getBot("bot_rec_ok")?.runtime).toBeUndefined();

    serverBots = [makeBot("bot_rec_ok")];
    const registerRec = vi.fn();
    const deliverRec = vi.fn(() => true);
    const recovery = createDaemonRecovery({
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => false,
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        register: registerRec,
        deliver: deliverRec,
      }) as unknown as AgentProcessManager,
      botSync: h.botSync,
      cancelFollowHydrationRetry: vi.fn(),
      getFollowMutationGeneration: () => 0,
      fetchBotFollowsHttp: vi.fn(async () => ({ ok: true as const, follows: {} })),
      applyFollowSnapshot: vi.fn(),
      scheduleFollowHydrationRetry: vi.fn(),
    });
    const delivered = await recovery.deliverLocalMessage("bot_rec_ok", {
      id: "rec_1",
      text: "[Trigger] wake",
    });
    expect(delivered).toBe(true);
    expect(registerRec).toHaveBeenCalledWith(
      "bot_rec_ok",
      expect.objectContaining({ runtimeConfig: expect.anything() }),
    );
    expect(deliverRec).toHaveBeenCalledTimes(1);

    // 4. Epoch invalidation mid-refreshBotCache aborts deliverLocalMessage without registering.
    serverBots = [];
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_rec_fenced",
      name: "FencedBot",
      discriminator: "7777",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    await Promise.resolve();
    const refreshGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) {
        return Promise.resolve(new Response(JSON.stringify({ runnerKey: "crk_fenced" }), { status: 200 }));
      }
      return refreshGate.promise;
    }));
    registerRec.mockClear();
    const fencedPromise = recovery.deliverLocalMessage("bot_rec_fenced", {
      id: "rec_2",
      text: "[Trigger] fenced",
    });
    await vi.waitFor(() => expect(h.botSync.hasBot("bot_rec_fenced")).toBe(true));
    // Bump localMessageEpochs while refreshBotCache is pending.
    recovery.bumpLocalMessageEpoch("bot_rec_fenced");
    refreshGate.resolve(
      new Response(JSON.stringify({ bots: [makeBot("bot_rec_fenced")] }), { status: 200 }),
    );
    expect(await fencedPromise).toBe(false);
    expect(registerRec).not.toHaveBeenCalled();

    // 5. P1-3: hydrateAddedBot awaits in-flight refreshBotCache, then hydrates runtime once settled.
    const inFlightGate = makeDeferred<Response>();
    let fetchStep = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      fetchStep += 1;
      if (fetchStep === 1) return inFlightGate.promise;
      return new Response(
        JSON.stringify({ bots: [{ ...makeBot("bot_mid_add"), runtime: "claude" }] }),
        { status: 200 },
      );
    }));
    const refreshInFlight = h.botSync.refreshBotCache();
    await Promise.resolve();
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_mid_add",
      name: "MidAdd",
      discriminator: "8888",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    inFlightGate.resolve(new Response(JSON.stringify({ bots: [] }), { status: 200 }));
    await refreshInFlight;
    await vi.waitFor(() => expect(h.botSync.getBot("bot_mid_add")?.runtime).toBe("claude"));

    // 6. P1-3: ensureBotRuntime retries once if it joined a stale in-flight refresh.
    const staleGate = makeDeferred<Response>();
    let ensureStep = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      ensureStep += 1;
      if (ensureStep === 1) return staleGate.promise;
      return new Response(
        JSON.stringify({ bots: [{ ...makeBot("bot_retry_rt"), runtime: "codex" }] }),
        { status: 200 },
      );
    }));
    const staleRefresh = h.botSync.refreshBotCache();
    const ensurePromise = h.botSync.ensureBotRuntime("bot_retry_rt");
    staleGate.resolve(new Response(JSON.stringify({ bots: [] }), { status: 200 }));
    await Promise.all([staleRefresh, ensurePromise]);
    expect(h.botSync.getBot("bot_retry_rt")?.runtime).toBe("codex");

    // 6b. R1 P2-2: ensureBotRuntime skips redundant retry when bot:removed fires mid-refresh.
    h.botSync.handleBotFrame({
      type: "bot:added",
      botId: "bot_removed_mid_ensure",
      name: "Doomed",
      discriminator: "0009",
      description: "",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    const rmGate = makeDeferred<Response>();
    const rmFetch = vi.fn(async () => rmGate.promise);
    vi.stubGlobal("fetch", rmFetch);
    const inFlightRm = h.botSync.refreshBotCache();
    const ensureRm = h.botSync.ensureBotRuntime("bot_removed_mid_ensure");
    h.botSync.handleBotFrame({
      type: "bot:removed",
      botId: "bot_removed_mid_ensure",
      reason: "deleted",
    });
    rmGate.resolve(new Response(JSON.stringify({ bots: [] }), { status: 200 }));
    await Promise.all([inFlightRm, ensureRm]);
    expect(rmFetch).toHaveBeenCalledTimes(1);
    expect(h.botSync.hasBot("bot_removed_mid_ensure")).toBe(false);

    // 7. P1-3: IM delivery aborts without registering if bot is removed during enrollAgent.
    const enrollGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) return enrollGate.promise;
      return Promise.resolve(
        new Response(JSON.stringify({ bots: [makeBot("bot_removed_im")] }), { status: 200 }),
      );
    }));
    await h.botSync.refreshBotCache();
    registerIm.mockClear();
    const imRace = deliverIm("bot_removed_im", "[IM] mid-removal");
    await Promise.resolve();
    h.botSync.handleBotFrame({ type: "bot:removed", botId: "bot_removed_im", reason: "deleted" });
    enrollGate.resolve(
      new Response(JSON.stringify({ runnerKey: "crk_removed" }), { status: 200 }),
    );
    await expect(imRace).rejects.toThrow();
    expect(registerIm).not.toHaveBeenCalled();

    // 8. IM delivery rejects when bot is still unbound after ensureBotRuntime.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ bots: [] }), { status: 200 })),
    );
    await expect(deliverIm("bot_never_bound", "[IM] ghost")).rejects.toThrow(
      "is not bound to this machine",
    );
  });
});
