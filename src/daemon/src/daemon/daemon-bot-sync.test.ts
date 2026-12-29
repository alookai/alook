import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeRuntimeConfig } from "@alook/shared";
import { createDaemonLocalCloneRuntime } from "../clones/daemon-runtime.js";
import { CredentialBroker } from "../credentials/credential-broker.js";
import {
  AgentProcessManager,
  type AgentActivityState,
  type DaemonAgentSession,
  type ManagerTraceRecord,
} from "../manager/index.js";
import { fakeSession, taggedStubLogger } from "../test-utils/daemon-test-harness.js";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import { createDaemonRecovery } from "./daemon-recovery.js";
import { createDaemonImConnectorManager } from "./daemon-ws-handlers.js";
import { registerInactiveBotForDelivery, type DaemonBot } from "./daemon-types.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { createTimelineRecorder } from "../timeline/index.js";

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
    hasLiveSession: (botId: string) => activeAgentIds.has(botId),
    forgetAgent: vi.fn((botId: string) => activeAgentIds.delete(botId)),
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
    expect(h.stopCalls).toEqual([
      { botId: "bot_removed", options: { awaitPendingSpawn: true, clearAgentConfig: true } },
    ]);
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
    expect(h.stopCalls).toEqual([
      { botId: "bot_gone", options: { awaitPendingSpawn: true, clearAgentConfig: true } },
    ]);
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
      hasLiveSession: () => false,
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
      clearAgentConfig: true,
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
        hasLiveSession: () => false,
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
        hasLiveSession: () => false,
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

  it(
    "A2-P1-1: coldStartWarmup enforces warmupEpoch, stopSignal backoff cancel, and shared seq monotonicity",
    async () => {
    const abort = new AbortController();
    const scheduleStatuses: boolean[] = [];
    const botSync = createDaemonBotSync({
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: abort.signal,
      log: taggedStubLogger(),
      timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
        typeof createTimelineRecorder
      >,
      isStopping: () => abort.signal.aborted,
      getBroker: () => null,
      getManager: () => null,
      getChannel: () => null,
      invalidateAgentUnreadBoundary: vi.fn(),
      onSchedulesStatus: (active) => scheduleStatuses.push(active),
    });

    // 1. Out-of-order refreshBotCache (seq 1) vs coldStartWarmup (seq 2): stale seq 1 must be dropped.
    const seq1Gate = makeDeferred<Response>();
    const seq2Gate = makeDeferred<Response>();
    let fetchIdx = 0;
    const fetchMock = vi.fn(() => {
      fetchIdx += 1;
      return fetchIdx === 1 ? seq1Gate.promise : seq2Gate.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const refresh1 = botSync.refreshBotCache();
    await Promise.resolve();
    const warmup2 = botSync.coldStartWarmup();
    await Promise.resolve();
    // Refresh coalesces into the active warmup2 fetch instead of firing a 3rd HTTP request.
    const refreshCoalesced = botSync.refreshBotCache();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Newer seq 2 resolves first with bot_new (and without bot_old) plus schedule status.
    seq2Gate.resolve(new Response(
      JSON.stringify({ bots: [makeBot("bot_new")], hasActiveSchedules: true }),
      { status: 200 },
    ));
    expect(await warmup2).toBe(true);
    await refreshCoalesced;
    expect(botSync.hasBot("bot_new")).toBe(true);
    expect(scheduleStatuses).toEqual([true]);

    // Older seq 1 resolves last with bot_old -> MUST be discarded, never resurrecting bot_old or wiping bot_new.
    seq1Gate.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_old")] }), { status: 200 }));
    await refresh1;
    expect(botSync.hasBot("bot_new")).toBe(true);
    expect(botSync.hasBot("bot_old")).toBe(false);

    // 1b. refreshBotCache loops across multiple superseding warmups, swallows stale rejections, and falls through
    //     when a superseded warmup settles without applying.
    const wGate1 = makeDeferred<Response>();
    const wGate2 = makeDeferred<Response>();
    const wGate3 = makeDeferred<Response>();
    let wIdx = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      wIdx += 1;
      if (wIdx === 1) return wGate1.promise;
      if (wIdx === 2) return wGate2.promise;
      return wGate3.promise;
    }));
    const wFirst = botSync.coldStartWarmup();
    await Promise.resolve();
    const joinRefresh = botSync.refreshBotCache();
    const wSecond = botSync.coldStartWarmup();
    const wThird = botSync.coldStartWarmup();
    // Stale warmup #1 rejects after #2/#3 already took over -> joinRefresh must NOT fail.
    wGate1.reject(new Error("stale network drop"));
    expect(await wFirst).toBe(false);
    wGate2.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_superseded")] }), { status: 200 }));
    expect(await wSecond).toBe(false);
    wGate3.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_winner")] }), { status: 200 }));
    await Promise.all([wThird, joinRefresh]);
    expect(botSync.hasBot("bot_winner")).toBe(true);
    expect(botSync.hasBot("bot_superseded")).toBe(false);

    // 1c. When joined warmup resolves unapplied with no newer inFlight refresh, refreshBotCache runs a fresh fetch.
    const wUnappliedGate = makeDeferred<Response>();
    const wStopGate = makeDeferred<Response>();
    let fIdx = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      fIdx += 1;
      if (fIdx === 1) return wUnappliedGate.promise;
      if (fIdx === 2) return wStopGate.promise;
      return Promise.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_fallthrough")] }), { status: 200 }));
    }));
    const wU1 = botSync.coldStartWarmup();
    await Promise.resolve();
    const refreshFallthrough = botSync.refreshBotCache();
    const wU2 = botSync.coldStartWarmup();
    // Fail wU2 first (enters backoff, clears inFlightBotCacheRefresh), then settle wU1 as superseded (applied=false).
    wStopGate.reject(new Error("transient 503"));
    await Promise.resolve();
    await Promise.resolve();
    wUnappliedGate.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_stale_u1")] }), { status: 200 }));
    expect(await wU1).toBe(false);
    await refreshFallthrough;
    expect(botSync.hasBot("bot_fallthrough")).toBe(true);
    expect(botSync.hasBot("bot_stale_u1")).toBe(false);
    // Cancel wU2's backoff timer via a clean final warmup before next section.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ bots: [makeBot("bot_fallthrough")] }), {
      status: 200,
    })));
    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(await wU2).toBe(false);

    // 2. Overlapping coldStartWarmup #2 cancels #1's backoff retry timer immediately and drops #1.
    const retryGate = makeDeferred<Response>();
    let retryCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      retryCall += 1;
      if (retryCall === 1) return Promise.resolve(new Response("err", { status: 503 }));
      return retryGate.promise;
    }));
    const w1 = botSync.coldStartWarmup();
    await Promise.resolve();
    await Promise.resolve();
    const w2 = botSync.coldStartWarmup();
    expect(await w1).toBe(false);
    retryGate.resolve(new Response(JSON.stringify({ bots: [makeBot("bot_w2")] }), { status: 200 }));
    expect(await w2).toBe(true);
    expect(botSync.hasBot("bot_w2")).toBe(true);

    // 3. stopSignal abort during warmup backoff exits immediately with false.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 503 })));
    const wAbort = botSync.coldStartWarmup();
    await Promise.resolve();
    await Promise.resolve();
    abort.abort();
    expect(await wAbort).toBe(false);
  });

  it(
    "A2-P1-2: teardownRemovedBot revokes main bot voucher synchronously and re-revokes after stop unless re-added",
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-p1-2-broker-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://daemon-bot-sync.test",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const stopGates = new Map<string, ReturnType<typeof makeDeferred<void>>>();
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => ({
          snapshot: () => ({ agents: {} }),
          hasLiveSession: () => false,
          forgetAgent: vi.fn(),
          stop: vi.fn(async (botId: string) => {
            const gate = stopGates.get(botId);
            if (gate) await gate.promise;
          }),
        }) as unknown as AgentProcessManager,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: vi.fn(),
      });

      // 1. Sync revoke + post-stop re-revoke kills late-minted voucher while bot stays removed.
      const v1 = broker.mint("bot_rev", "l1", ["read"], "crk_1");
      const gate1 = makeDeferred<void>();
      stopGates.set("bot_rev", gate1);
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_rev" });
      expect(broker.check(`Bearer ${v1.voucher}`).ok).toBe(false);

      // Simulate a racing spawn minting a late voucher before manager.stop resolves.
      const vLate = broker.mint("bot_rev", "l2", ["read"], "crk_1");
      expect(broker.check(`Bearer ${vLate.voucher}`).ok).toBe(true);
      gate1.resolve();
      await vi.waitFor(() => expect(broker.check(`Bearer ${vLate.voucher}`).ok).toBe(false));

      // 2. Post-stop re-revoke also runs if stopWork rejects while bot remains removed.
      const gateErr = makeDeferred<void>();
      stopGates.set("bot_err_rev", gateErr);
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_err_rev", reason: "deleted" });
      const vErrLate = broker.mint("bot_err_rev", "l3", ["read"], "crk_2");
      gateErr.reject(new Error("stop failed"));
      await vi.waitFor(() => expect(broker.check(`Bearer ${vErrLate.voucher}`).ok).toBe(false));

      // 3. Re-adding the bot mid-stop skips post-stop revoke so the re-bound bot's voucher stays valid.
      const gateRebind = makeDeferred<void>();
      stopGates.set("bot_rebind", gateRebind);
      const vOld = broker.mint("bot_rebind", "l4", ["read"], "crk_old");
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_rebind" });
      expect(broker.check(`Bearer ${vOld.voucher}`).ok).toBe(false);
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_rebind",
        name: "Rebound",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      const vFresh = broker.mint("bot_rebind", "l5", ["read"], "crk_new");
      gateRebind.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(broker.check(`Bearer ${vFresh.voucher}`).ok).toBe(true);

      // 4. Non-delete bot:removed passes awaitPendingSpawn:true to real manager.stop and revokes late-minted voucher.
      const factoryGate = makeDeferred<DaemonAgentSession>();
      let lateVoucher = "";
      const realMgr = new AgentProcessManager({
        driverFor: () => ({ id: "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_pending", capabilities: ["read"] },
        }),
        sessionFactory: async () => {
          const s = await factoryGate.promise;
          lateVoucher = broker.mint("bot_pending_vch", "late_l", ["read"], "crk_pending").voucher;
          return s;
        },
        logger: taggedStubLogger(),
      });
      const syncPending = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => realMgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
      });
      realMgr.register("bot_pending_vch", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_p",
      });
      realMgr.deliver("bot_pending_vch", { id: "m_p", text: "wake" });
      syncPending.handleBotFrame({ type: "bot:removed", botId: "bot_pending_vch" });
      factoryGate.resolve(fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession);
      await vi.waitFor(() => expect(lateVoucher).not.toBe(""));
      await vi.waitFor(() => expect(broker.check(`Bearer ${lateVoucher}`).ok).toBe(false));
      expect(realMgr.snapshot().agents.bot_pending_vch).toBeUndefined();
      await realMgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2-P1-3: forgetAgent cleans stopped manager state and all 3 reuse paths require hasLiveSession", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-p1-3-forget-"));
    try {
      const sessions: ReturnType<typeof fakeSession>[] = [];
      const manager = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: {
            broker: new CredentialBroker({
              upstreamBaseUrl: "http://daemon-bot-sync.test",
              voucherDir: path.join(tmpDir, "vouchers"),
            }),
            proxyUrl: "http://127.0.0.1:1",
            runnerKey: "crk_live",
            capabilities: ["read"],
          },
        }),
        sessionFactory: () => {
          const s = fakeSession({ immediateStart: true, closeOnStop: true });
          sessions.push(s);
          return s as unknown as DaemonAgentSession;
        },
        logger: taggedStubLogger(),
      });

      const cacheRemovedCalls: string[] = [];
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => null,
        getManager: () => manager,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        onBotCacheRemoved: (id) => cacheRemovedCalls.push(id),
      });

      // Seed bot_x as a live running session in AgentProcessManager.
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_live" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [makeBot("bot_x")] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_x");
      manager.register("bot_x", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_old",
      });
      manager.deliver("bot_x", { id: "m1", text: "wake" });
      await vi.waitFor(() => expect(manager.hasLiveSession("bot_x")).toBe(true));

      // forgetAgent refuses while a live session exists.
      expect(manager.forgetAgent("bot_x")).toBe(false);
      expect(manager.snapshot().agents.bot_x).toBeDefined();

      // bot:removed stops and forgets bot_x from both state.agents and runtimeConfigs.
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_x" });
      await vi.waitFor(() => expect(manager.snapshot().agents.bot_x).toBeUndefined());
      expect(manager.agentRuntimeConfig("bot_x")).toBeNull();
      expect(manager.hasLiveSession("bot_x")).toBe(false);

      // Subsequent refreshBotCache with empty bots does NOT re-trigger teardown for bot_x.
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ bots: [] }), { status: 200 })));
      await botSync.refreshBotCache();
      expect(cacheRemovedCalls).toEqual([]);

      // Simulate an idle (non-live) leftover agent in manager with stale "claude" config while server has "codex".
      manager.register("bot_idle_stale", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_stale",
      });
      expect(manager.snapshot().agents.bot_idle_stale).toBeDefined();
      expect(manager.hasLiveSession("bot_idle_stale")).toBe(false);

      const updatedBot: DaemonBot = {
        ...makeBot("bot_idle_stale"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 2,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_fresh" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [updatedBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_idle_stale");

      // 3a. clones/daemon-runtime openSession + resolveMainAgent reuse shouldKeepExistingRuntimeConfig
      //     (equal-rev custom provider, omitted-rev stale drop, and deliverLocalPromptToMain hasLiveSession).
      const openedConfigs: Array<{ runtime: string; hasCustomProvider: boolean }> = [];
      const ensureCloneRt = vi.fn(async () => {});
      const deliverLocalSpy = vi.fn(async () => true);
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "clone-vouchers"),
      });
      const localClones = createDaemonLocalCloneRuntime({
        stateRootDir: tmpDir,
        broker,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => tmpDir,
        daemonSessionFactory: async ({ runtimeConfig }) => {
          openedConfigs.push({
            runtime: runtimeConfig.runtime,
            hasCustomProvider: runtimeConfig.provider?.kind === "custom",
          });
          return fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession;
        },
        getBot: (id) => botSync.getBot(id),
        ensureBotRuntime: ensureCloneRt,
        getEnrolledKey: (id) => botSync.getEnrolledKey(id),
        deliverLocalMessage: deliverLocalSpy,
        getManager: () => manager,
        log: taggedStubLogger(),
      });
      localClones.setProxyUrl("http://127.0.0.1:1");
      await localClones.runtime.createClone("bot_idle_stale", "Verify non-live manager bypass");
      expect(openedConfigs).toEqual([{ runtime: "codex", hasCustomProvider: false }]);

      // Equal-rev hibernated custom provider is preserved in both resolveMainAgent and openSession.
      manager.register("bot_eq_custom", {
        runtimeConfig: makeRuntimeConfig({
          runtime: "claude",
          provider: { kind: "custom", apiUrl: "https://custom.invalid", apiKey: "k_eq" },
          runtimeConfigRevision: 1,
        }),
        launchId: "l_eq",
      });
      const eqBot: DaemonBot = {
        ...makeBot("bot_eq_custom"),
        runtime: "claude",
        modelName: null,
        runtimeConfigRevision: 1,
      };
      // Omitted-rev stale manager config ("claude") vs omitted-rev fresh botMeta ("codex") uses "codex".
      manager.register("bot_omit_rev", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude" }),
        launchId: "l_omit",
      });
      const omitBot: DaemonBot = {
        id: "bot_omit_rev",
        name: "OmitRev",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
        runtime: "codex",
        modelName: "gpt-5",
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_fresh" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [updatedBot, eqBot, omitBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_eq_custom");
      await botSync.enrollAgent("bot_omit_rev");

      const eqClone = await localClones.runtime.createClone("bot_eq_custom", "Keep equal-rev custom");
      const omitClone = await localClones.runtime.createClone("bot_omit_rev", "Drop omitted-rev stale");
      expect(eqClone.backend).toBe("claude");
      expect(omitClone.backend).toBe("codex");
      expect(omitClone.model).toBe("gpt-5");
      expect(openedConfigs).toEqual([
        { runtime: "codex", hasCustomProvider: false },
        { runtime: "claude", hasCustomProvider: true },
        { runtime: "codex", hasCustomProvider: false },
      ]);

      // deliverLocalPromptToMain delegates to deliverLocalMessage when !manager.hasLiveSession (idle leftover).
      expect(await localClones.deliverLocalPromptToMain("bot_omit_rev", { id: "dl_1", text: "hi" })).toBe(true);
      expect(deliverLocalSpy).toHaveBeenCalledWith("bot_omit_rev", { id: "dl_1", text: "hi" });
      await localClones.runtime.closeAll();
      manager.forgetAgent("bot_eq_custom");
      manager.forgetAgent("bot_omit_rev");

      // 3b. daemon-ws-handlers onDeliverImEvent re-registers with fresh rev-2 codex config when !hasLiveSession.
      const imManager = createDaemonImConnectorManager({
        stateRootDir: tmpDir,
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        isStopping: () => false,
        getChannel: () => null,
        getManager: () => manager,
        getRouter: () => null,
        getBotSync: () => botSync,
      });
      const deliverIm = (
        imManager as unknown as {
          opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
        }
      ).opts.onDeliverImEvent;
      await deliverIm("bot_idle_stale", "[IM] fresh");
      expect(manager.agentRuntimeConfig("bot_idle_stale")?.runtime).toBe("codex");
      await manager.stop("bot_idle_stale");
      manager.forgetAgent("bot_idle_stale");

      // 3c. daemon-recovery deliverLocalMessage checks hasLiveSession and calls ensureBotRuntime when missing.
      manager.register("bot_rec_stale", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_rec_stale",
      });
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_rec_stale",
        name: "RecStale",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      const recBot: DaemonBot = {
        ...makeBot("bot_rec_stale"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 2,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_rec" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [recBot] }), { status: 200 });
      }));
      const recovery = createDaemonRecovery({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        botSync,
        isStopping: () => false,
        getManager: () => manager,
        cancelFollowHydrationRetry: vi.fn(),
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: vi.fn(),
        scheduleFollowHydrationRetry: vi.fn(),
      });
      expect(await recovery.deliverLocalMessage("bot_rec_stale", { id: "rec_m1", text: "wake" })).toBe(true);
      expect(manager.agentRuntimeConfig("bot_rec_stale")?.runtime).toBe("codex");

      // 3d. Hibernated (non-live) bot with richer custom provider at matching rev keeps existing config on IM delivery.
      await manager.stop("bot_rec_stale");
      manager.forgetAgent("bot_rec_stale");
      manager.register("bot_hib_custom", {
        runtimeConfig: makeRuntimeConfig({
          runtime: "codex",
          model: { kind: "named", name: "gpt-5" },
          provider: { kind: "custom", apiUrl: "https://custom.invalid", apiKey: "k1" },
          runtimeConfigRevision: 2,
        }),
        launchId: "l_hib_custom",
      });
      const hibBot: DaemonBot = {
        ...makeBot("bot_hib_custom"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 2,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_hib" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [hibBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await expect(deliverIm("bot_hib_custom", "[IM] keep custom")).resolves.toBeUndefined();
      expect(manager.agentRuntimeConfig("bot_hib_custom")?.provider).toEqual({
        kind: "custom",
        apiUrl: "https://custom.invalid",
        apiKey: "k1",
      });

      // 3e. forgetAgent refuses while an async sessionFactory spawn is still pending.
      const pendingSpawnGate = makeDeferred<DaemonAgentSession>();
      const pendingMgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: {
            broker,
            proxyUrl: "http://127.0.0.1:1",
            runnerKey: "crk_live",
            capabilities: ["read"],
          },
        }),
        sessionFactory: () => pendingSpawnGate.promise,
        logger: taggedStubLogger(),
      });
      pendingMgr.register("bot_spawning", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_spawning",
      });
      pendingMgr.deliver("bot_spawning", { id: "sp_1", text: "wake" });
      expect(pendingMgr.hasLiveSession("bot_spawning")).toBe(false);
      expect(pendingMgr.forgetAgent("bot_spawning")).toBe(false);
      await pendingMgr.stop("bot_spawning");
      expect(pendingMgr.forgetAgent("bot_spawning")).toBe(true);
      pendingSpawnGate.resolve(
        fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession,
      );
      await pendingMgr.stopAll();

      // 3f. interrupted_turn recovery skips when live session already exists or record is expired.
      const recDir = path.join(tmpDir, "rec-dir");
      fs.mkdirSync(recDir, { recursive: true });
      fs.writeFileSync(
        path.join(recDir, "interrupted-turns.json"),
        JSON.stringify([
          { agentId: "bot_hib_custom", sessionId: null, interruptedAt: Date.now() },
          { agentId: "bot_rec_stale", sessionId: null, interruptedAt: Date.now() - 20 * 60_000 },
        ]),
        { mode: 0o600 },
      );
      const recWithDisk = createDaemonRecovery({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        daemonDir: recDir,
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        botSync,
        isStopping: () => false,
        getManager: () => manager,
        cancelFollowHydrationRetry: vi.fn(),
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: vi.fn(),
        scheduleFollowHydrationRetry: vi.fn(),
      });
      await vi.waitFor(() => expect(manager.hasLiveSession("bot_hib_custom")).toBe(true));
      expect(
        await recWithDisk.deliverLocalMessage("bot_hib_custom", { id: "it_1", text: "rec" }, "interrupted_turn"),
      ).toBe(false);
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_exp" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [hibBot, recBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      expect(
        await recWithDisk.deliverLocalMessage("bot_rec_stale", { id: "it_2", text: "exp" }, "interrupted_turn"),
      ).toBe(false);

      // 3g. Hibernated bot config change at the SAME revision replaces stale non-live config cleanly (no throw).
      manager.register("bot_same_rev_im", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_same_im",
      });
      manager.register("bot_same_rev_rec", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_same_rec",
      });
      const sameRevImBot: DaemonBot = {
        ...makeBot("bot_same_rev_im"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 1,
      };
      const sameRevRecBot: DaemonBot = {
        ...makeBot("bot_same_rev_rec"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 1,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_same" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [sameRevImBot, sameRevRecBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await expect(deliverIm("bot_same_rev_im", "[IM] same rev switch")).resolves.toBeUndefined();
      expect(manager.agentRuntimeConfig("bot_same_rev_im")?.runtime).toBe("codex");
      expect(await recovery.deliverLocalMessage("bot_same_rev_rec", { id: "sr_1", text: "wake" })).toBe(true);
      expect(manager.agentRuntimeConfig("bot_same_rev_rec")?.runtime).toBe("codex");

      // 3h. Remove -> immediate re-add before live stopWork settles clears state/activeSpawnState synchronously:
      //     (a) zero zombie status:"running" or old sessionId, (b) updateRuntimeConfig returns "saved_for_start",
      //     (c) old stop settling never strips the re-added bot's unread wake.
      const slowStopGate = makeDeferred<void>();
      const slowStopSession = fakeSession({ immediateStart: true, closeOnStop: false });
      const origStop = slowStopSession.stop.bind(slowStopSession);
      slowStopSession.stop = async (input) => {
        await slowStopGate.promise;
        return origStop(input);
      };
      const newWakeGate = makeDeferred<DaemonAgentSession>();
      const droppedLaunchIds: string[] = [];
      let spawnTurn = 0;
      const readdMgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_readd", capabilities: ["read"] },
        }),
        sessionFactory: () => {
          spawnTurn += 1;
          return spawnTurn === 1
            ? (slowStopSession as unknown as DaemonAgentSession)
            : newWakeGate.promise;
        },
        onUnreadDropped: (_agentId, launchId) => {
          if (launchId) droppedLaunchIds.push(launchId);
        },
        logger: taggedStubLogger(),
      });
      const readdSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => readdMgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
      });
      readdMgr.register("bot_readd_live", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        sessionId: "old_resume_sid",
        launchId: "l_old_live",
      });
      readdMgr.deliver("bot_readd_live", {
        id: "m_old",
        text: "wake",
        includeWakeFooter: true,
        unreadLaunchId: "old_unread_1",
      });
      await vi.waitFor(() => expect(readdMgr.hasLiveSession("bot_readd_live")).toBe(true));

      // Remove while live -> state.agents, activeSpawnState, and pre-removal config cleared synchronously.
      readdSync.handleBotFrame({ type: "bot:removed", botId: "bot_readd_live" });
      expect(readdMgr.snapshot().agents.bot_readd_live).toBeUndefined();
      expect(readdMgr.agentRuntimeConfig("bot_readd_live")).toBeNull();
      expect(readdMgr.hasLiveSession("bot_readd_live")).toBe(false);

      // Immediately re-add and push runtime_config_update before old stopWork resolves -> "saved_for_start".
      readdSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_readd_live",
        name: "ReaddedLive",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      const cfgRes = await readdMgr.updateRuntimeConfig(
        "bot_readd_live",
        makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 1 }),
      );
      expect(cfgRes).toBe("saved_for_start");
      readdMgr.register("bot_readd_live", { launchId: "l_new_live" });
      expect(readdMgr.snapshot().agents.bot_readd_live?.status).toBe("idle");
      expect(readdMgr.snapshot().agents.bot_readd_live?.sessionId).toBeNull();
      readdMgr.deliver("bot_readd_live", {
        id: "m_new_unread",
        text: "new wake",
        includeWakeFooter: true,
        unreadLaunchId: "new_unread_1",
      });
      expect(readdMgr.snapshot().agents.bot_readd_live?.status).toBe("starting");

      // Settling old stop & exit must NOT drop new_unread_1 or clobber new config/state.
      slowStopGate.resolve();
      await slowStopSession.fire("exit", { reason: "requested", code: 0 });
      await Promise.resolve();
      await Promise.resolve();
      expect(readdMgr.agentRuntimeConfig("bot_readd_live")?.runtime).toBe("codex");
      expect(readdMgr.snapshot().agents.bot_readd_live?.status).toBe("starting");
      expect(droppedLaunchIds).not.toContain("new_unread_1");

      // 3i. Local/IM delivery while bot is status:"starting" delivers directly without forgetAgent/register,
      //     preventing Conflicting runtime config throws and launchId overwrite.
      const startGate = makeDeferred<DaemonAgentSession>();
      const startMgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_start", capabilities: ["read"] },
        }),
        sessionFactory: () => startGate.promise,
        logger: taggedStubLogger(),
      });
      startMgr.register("bot_starting_im", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_orig_start",
      });
      startMgr.deliver("bot_starting_im", { id: "boot_1", text: "boot" });
      expect(startMgr.snapshot().agents.bot_starting_im?.status).toBe("starting");
      expect(startMgr.hasLiveSession("bot_starting_im")).toBe(false);

      const startBot: DaemonBot = {
        ...makeBot("bot_starting_im"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 1,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_start" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [startBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();

      const startIm = createDaemonImConnectorManager({
        stateRootDir: tmpDir,
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        isStopping: () => false,
        getChannel: () => null,
        getManager: () => startMgr,
        getRouter: () => null,
        getBotSync: () => botSync,
      });
      const deliverStartIm = (
        startIm as unknown as {
          opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
        }
      ).opts.onDeliverImEvent;
      await expect(deliverStartIm("bot_starting_im", "[IM] while starting")).resolves.toBeUndefined();

      const startRecovery = createDaemonRecovery({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        botSync,
        isStopping: () => false,
        getManager: () => startMgr,
        cancelFollowHydrationRetry: vi.fn(),
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: vi.fn(),
        scheduleFollowHydrationRetry: vi.fn(),
      });
      expect(
        await startRecovery.deliverLocalMessage("bot_starting_im", { id: "loc_start_1", text: "[Local] starting" }),
      ).toBe(true);
      expect(startMgr.auditContext("bot_starting_im").launchId).toBe("l_orig_start");
      expect(startMgr.agentRuntimeConfig("bot_starting_im")?.runtime).toBe("claude");
      expect(startMgr.snapshot().agents.bot_starting_im?.inbox.map((m) => m.text)).toEqual([
        "[IM] while starting",
        "[Local] starting",
      ]);

      newWakeGate.resolve(fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession);
      startGate.resolve(fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession);
      await startMgr.stopAll();
      await readdMgr.stopAll();
      await manager.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    "A2-P1-3 R3: clearAgentConfig aborts active turn, emits idle/locallyStopped, and honors saved_for_start",
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-p1-3-r3-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });

      // 1. P1-1 + P1-2: clearAgentConfig synchronously aborts active turn with requested_stop BEFORE stop() settles,
      //    fires onAgentActivity("idle") + onAgentLocallyStopped("stop") synchronously, clears handshakeTimer,
      //    and late exit after re-add does not clobber the new bot's active turn.
      const slowStopGate = makeDeferred<void>();
      const slowStopSession = fakeSession({
        immediateStart: true,
        establish: true,
        emitOnImmediateStart: true,
        closeOnStop: false,
      });
      const origStop = slowStopSession.stop.bind(slowStopSession);
      slowStopSession.stop = async (input) => {
        await slowStopGate.promise;
        return origStop(input);
      };
      const nextSession = fakeSession({
        immediateStart: true,
        establish: true,
        emitOnImmediateStart: true,
        closeOnStop: true,
      });
      const handshakeSession = fakeSession({
        immediateStart: true,
        establish: false,
        closeOnStop: true,
      });

      const traces: ManagerTraceRecord[] = [];
      const activities: Array<{ agentId: string; state: AgentActivityState }> = [];
      const locallyStopped: Array<{ agentId: string; reason: string }> = [];
      const auditScopes: string[] = [];
      let abortBotSpawns = 0;

      const mgr = new AgentProcessManager({
        handshakeTimeoutMs: 40,
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r3", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_handshake") return handshakeSession as unknown as DaemonAgentSession;
          abortBotSpawns += 1;
          return (abortBotSpawns === 1 ? slowStopSession : nextSession) as unknown as DaemonAgentSession;
        },
        onFsmTransition: (rec) => traces.push(rec),
        onAgentActivity: (info) => activities.push(info),
        onAgentLocallyStopped: (info) => locallyStopped.push(info),
        onBotAuditEvent: (_agentId, evt) => {
          if (evt.kind === "error") auditScopes.push(evt.payload.scope);
        },
        logger: taggedStubLogger(),
      });

      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
      });

      mgr.register("bot_sync_abort", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_abort_1",
      });
      mgr.deliver("bot_sync_abort", { id: "m_abort_1", text: "work" });
      await vi.waitFor(() =>
        expect(traces.some((t) => t.recordKind === "turn_span" && t.event === "turn_begin")).toBe(true),
      );
      await vi.waitFor(() =>
        expect(activities.some((a) => a.agentId === "bot_sync_abort" && a.state === "running")).toBe(true),
      );
      const firstBegin = traces.find((t) => t.recordKind === "turn_span" && t.event === "turn_begin");

      // bot:removed triggers stopAgent(..., { clearAgentConfig: true }) — verify synchronous abort & cleanup.
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_sync_abort" });
      const syncAborts = traces.filter(
        (t) => t.recordKind === "turn_span" && t.event === "turn_abort" && t.agentId === "bot_sync_abort",
      );
      expect(syncAborts).toHaveLength(1);
      expect(syncAborts[0]).toMatchObject({
        event: "turn_abort",
        abortCause: "requested_stop",
        traceTurnId: firstBegin?.traceTurnId,
      });
      expect(activities.at(-1)).toEqual({ agentId: "bot_sync_abort", state: "idle" });
      expect(locallyStopped).toContainEqual({ agentId: "bot_sync_abort", reason: "stop" });

      // Re-add and start a new active turn BEFORE old session.stop() settles; old exit must not abort new turn.
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_sync_abort",
        name: "ReaddedAbort",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      mgr.register("bot_sync_abort", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 1 }),
        launchId: "l_abort_2",
      });
      mgr.deliver("bot_sync_abort", { id: "m_abort_2", text: "new work" });
      await vi.waitFor(() =>
        expect(
          traces.filter(
            (t) => t.recordKind === "turn_span" && t.event === "turn_begin" && t.agentId === "bot_sync_abort",
          ),
        ).toHaveLength(2),
      );
      slowStopGate.resolve();
      await slowStopSession.fire("exit", { reason: "requested", code: 0 });
      await Promise.resolve();
      await Promise.resolve();
      expect(
        traces.filter(
          (t) => t.recordKind === "turn_span" && t.event === "turn_abort" && t.agentId === "bot_sync_abort",
        ),
      ).toHaveLength(1);
      expect(mgr.snapshot().agents.bot_sync_abort?.turnActive).toBe(true);

      // Pre-handshake bot removed clears handshakeTimer synchronously (no handshake_timeout audit fires).
      mgr.register("bot_handshake", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_hs",
      });
      mgr.deliver("bot_handshake", { id: "m_hs", text: "boot" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_handshake")).toBe(true));
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_handshake" });
      await new Promise((r) => setTimeout(r, 60));
      expect(auditScopes).not.toContain("handshake_timeout");

      // 2. P1-3: saved_for_start on unregistered bots is honored by clone openSession/resolveMainAgent,
      //    preserved by IM delivery when matching, and replaced cleanly via forgetAgent when differing.
      const sfsKeepBot: DaemonBot = {
        ...makeBot("bot_sfs_keep"),
        runtime: "claude",
        modelName: null,
        runtimeConfigRevision: 1,
      };
      const sfsReplaceBot: DaemonBot = {
        ...makeBot("bot_sfs_replace"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 1,
      };
      const sfsRecBot: DaemonBot = {
        ...makeBot("bot_sfs_rec"),
        runtime: "codex",
        modelName: "gpt-5",
        runtimeConfigRevision: 1,
      };
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_sfs" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [sfsKeepBot, sfsReplaceBot, sfsRecBot] }), { status: 200 });
      }));
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_sfs_keep");

      expect(
        await mgr.updateRuntimeConfig(
          "bot_sfs_keep",
          makeRuntimeConfig({
            runtime: "codex",
            model: { kind: "named", name: "gpt-5" },
            mode: { kind: "fast" },
            runtimeConfigRevision: 2,
          }),
        ),
      ).toBe("saved_for_start");
      expect(
        await mgr.updateRuntimeConfig(
          "bot_sfs_replace",
          makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        ),
      ).toBe("saved_for_start");
      expect(
        await mgr.updateRuntimeConfig(
          "bot_sfs_rec",
          makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        ),
      ).toBe("saved_for_start");
      expect(mgr.snapshot().agents.bot_sfs_keep).toBeUndefined();
      expect(mgr.snapshot().agents.bot_sfs_replace).toBeUndefined();
      expect(mgr.snapshot().agents.bot_sfs_rec).toBeUndefined();

      const openedConfigs: Array<{ runtime: string; modeKind: string; revision?: number }> = [];
      const localClones = createDaemonLocalCloneRuntime({
        stateRootDir: tmpDir,
        broker,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => tmpDir,
        daemonSessionFactory: async ({ runtimeConfig }) => {
          openedConfigs.push({
            runtime: runtimeConfig.runtime,
            modeKind: runtimeConfig.mode.kind,
            revision: runtimeConfig.runtimeConfigRevision,
          });
          return fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession;
        },
        getBot: (id) => botSync.getBot(id),
        ensureBotRuntime: vi.fn(async () => {}),
        getEnrolledKey: (id) => botSync.getEnrolledKey(id),
        deliverLocalMessage: vi.fn(async () => true),
        getManager: () => mgr,
        log: taggedStubLogger(),
      });
      localClones.setProxyUrl("http://127.0.0.1:1");
      await localClones.runtime.createClone("bot_sfs_keep", "Honor saved_for_start before main wake");
      expect(openedConfigs).toEqual([{ runtime: "codex", modeKind: "fast", revision: 2 }]);
      await localClones.runtime.closeAll();

      const imManager = createDaemonImConnectorManager({
        stateRootDir: tmpDir,
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        isStopping: () => false,
        getChannel: () => null,
        getManager: () => mgr,
        getRouter: () => null,
        getBotSync: () => botSync,
      });
      const deliverIm = (
        imManager as unknown as {
          opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
        }
      ).opts.onDeliverImEvent;
      await expect(deliverIm("bot_sfs_keep", "[IM] keep sfs")).resolves.toBeUndefined();
      expect(mgr.agentRuntimeConfig("bot_sfs_keep")).toMatchObject({
        runtime: "codex",
        mode: { kind: "fast" },
        runtimeConfigRevision: 2,
      });
      await expect(deliverIm("bot_sfs_replace", "[IM] replace sfs")).resolves.toBeUndefined();
      expect(mgr.agentRuntimeConfig("bot_sfs_replace")?.runtime).toBe("codex");

      const recovery = createDaemonRecovery({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        botSync,
        isStopping: () => false,
        getManager: () => mgr,
        cancelFollowHydrationRetry: vi.fn(),
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: vi.fn(),
        scheduleFollowHydrationRetry: vi.fn(),
      });
      expect(await recovery.deliverLocalMessage("bot_sfs_rec", { id: "sfs_rec_1", text: "wake" })).toBe(true);
      expect(mgr.agentRuntimeConfig("bot_sfs_rec")?.runtime).toBe("codex");

      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    "A2-P2-1: bot:updated bumps mutation epoch, preserves live fields over stale snapshot, and hydrates runtime",
    async () => {
    const h = makeBotSyncHarness();
    const snapGate = makeDeferred<Response>();
    let fetchCount = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      fetchCount += 1;
      if (fetchCount === 1) return snapGate.promise;
      return Promise.resolve(new Response(JSON.stringify({
        bots: [{
          ...makeBot("bot_upd_new", "UpdatedWithoutPrev"),
          runtime: "codex",
          modelName: "gpt-5",
          runtimeConfigRevision: 4,
        }],
      }), { status: 200 }));
    }));

    // 1. In-flight snapshot has stale name/description while live bot:updated changes them.
    const refreshPromise = h.botSync.refreshBotCache();
    await Promise.resolve();
    h.botSync.handleBotFrame({
      type: "bot:updated",
      botId: "bot_upd",
      name: "LiveFreshName",
      discriminator: "9999",
      description: "LiveFreshDesc",
      ownerName: "LiveOwner",
      ownerDiscriminator: "1234",
    });
    snapGate.resolve(new Response(JSON.stringify({
      bots: [{
        ...makeBot("bot_upd", "StaleSnapshotName"),
        description: "StaleSnapshotDesc",
        runtime: "claude",
        modelName: "claude-opus-4-6",
        runtimeConfigRevision: 2,
      }],
    }), { status: 200 }));
    await refreshPromise;

    const merged = h.botSync.getBot("bot_upd");
    expect(merged?.name).toBe("LiveFreshName");
    expect(merged?.discriminator).toBe("9999");
    expect(merged?.description).toBe("LiveFreshDesc");
    expect(merged?.ownerName).toBe("LiveOwner");
    expect(merged?.runtime).toBe("claude");

    // 2. bot:updated when prev?.runtime is missing triggers hydrateAddedBot and populates runtime.
    h.botSync.handleBotFrame({
      type: "bot:updated",
      botId: "bot_upd_new",
      name: "UpdatedWithoutPrev",
      discriminator: "0001",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    await vi.waitFor(() => expect(h.botSync.getBot("bot_upd_new")?.runtime).toBe("codex"));
    expect(h.botSync.getBot("bot_upd_new")?.modelName).toBe("gpt-5");

    // 3. Subsequent bot:updated preserves prev.runtimeConfigRevision when runtime is already present.
    h.botSync.handleBotFrame({
      type: "bot:updated",
      botId: "bot_upd_new",
      name: "UpdatedAgain",
      discriminator: "0002",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    expect(h.botSync.getBot("bot_upd_new")?.runtimeConfigRevision).toBe(4);
    expect(h.botSync.getBot("bot_upd_new")?.name).toBe("UpdatedAgain");

    // 4. Stale lower-revision HTTP snapshot does NOT overwrite a fresher liveEntry runtimeConfigRevision.
    const staleRevGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => staleRevGate.promise));
    const staleRefresh = h.botSync.refreshBotCache();
    await Promise.resolve();
    h.botSync.handleBotFrame({
      type: "bot:updated",
      botId: "bot_upd_new",
      name: "LiveRev4Name",
      discriminator: "0003",
      ownerName: "Owner",
      ownerDiscriminator: "0001",
    });
    staleRevGate.resolve(new Response(JSON.stringify({
      bots: [{
        ...makeBot("bot_upd_new", "OldRev1Name"),
        runtime: "claude",
        modelName: "claude-sonnet-4-6",
        runtimeConfigRevision: 1,
      }],
    }), { status: 200 }));
    await staleRefresh;
    expect(h.botSync.getBot("bot_upd_new")?.runtime).toBe("codex");
    expect(h.botSync.getBot("bot_upd_new")?.runtimeConfigRevision).toBe(4);
    expect(h.botSync.getBot("bot_upd_new")?.name).toBe("LiveRev4Name");
  });

  it("A2-P2-3: enrollAgent passes stopSignal-linked AbortSignal and refuses state writes when stopping", async () => {
    const abort = new AbortController();
    let stopping = false;
    const updateRunnerKey = vi.fn();
    const drainPendingOwnerDmDeletes = vi.fn(async () => {});
    const botSync = createDaemonBotSync({
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: abort.signal,
      log: taggedStubLogger(),
      timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
        typeof createTimelineRecorder
      >,
      isStopping: () => stopping,
      getBroker: () => ({ updateRunnerKey }) as unknown as CredentialBroker,
      getLocalClones: () => ({
        runtime: {
          loadedCloneAgentIds: () => [],
          drainPendingOwnerDmDeletes,
        },
      }) as unknown as DaemonLocalClonesRuntime,
      getManager: () => null,
      getChannel: () => null,
      invalidateAgentUnreadBoundary: vi.fn(),
    });

    // 1. Mid-flight stopping flag prevents state writes even if HTTP response succeeds.
    const enrollGate = makeDeferred<Response>();
    let observedSignal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return enrollGate.promise;
    }));
    const p1 = botSync.enrollAgent("bot_stop_mid");
    await Promise.resolve();
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    stopping = true;
    enrollGate.resolve(new Response(JSON.stringify({ runnerKey: "crk_late" }), { status: 200 }));
    await expect(p1).rejects.toThrow("daemon is stopping");
    expect(botSync.getEnrolledKey("bot_stop_mid")).toBeUndefined();
    expect(updateRunnerKey).not.toHaveBeenCalled();
    expect(drainPendingOwnerDmDeletes).not.toHaveBeenCalled();

    // 2. Aborting stopSignal propagates to the fetch signal and rejects new enrollAgent immediately.
    stopping = false;
    const abortGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      init?.signal?.addEventListener("abort", () => abortGate.reject(new DOMException("Aborted", "AbortError")));
      return abortGate.promise;
    }));
    const p2 = botSync.enrollAgent("bot_abort");
    await Promise.resolve();
    abort.abort();
    expect(observedSignal?.aborted).toBe(true);
    await expect(p2).rejects.toThrow();
    await expect(botSync.enrollAgent("bot_already_stopped")).rejects.toThrow("daemon is stopping");
  });

  it("A2 R4 P1-1: forgetAgent refuses in-flight superseded spawn owner and delete awaits pendingFactory", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r4-p1-1-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const removedDirs: string[] = [];
      const locallyStopped: Array<{ agentId: string; reason: string }> = [];
      const supersededSpawnGate = makeDeferred<DaemonAgentSession>();
      const lateStopGate = makeDeferred<void>();
      const lateSession = fakeSession({ immediateStart: true, closeOnStop: false });
      const origLateStop = lateSession.stop.bind(lateSession);
      lateSession.stop = async (input) => {
        await lateStopGate.promise;
        await lateSession.fire("exit", { reason: "requested", code: 0 });
        return origLateStop(input);
      };

      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r4", capabilities: ["read"] },
        }),
        sessionFactory: () => supersededSpawnGate.promise,
        onAgentLocallyStopped: (info) => locallyStopped.push(info),
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      });

      mgr.register("bot_sup_spawn", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_sup",
      });
      mgr.deliver("bot_sup_spawn", { id: "m_sup", text: "boot" });
      mgr.markResetting("bot_sup_spawn");
      expect(mgr.forgetAgent("bot_sup_spawn")).toBe(false);

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_sup_spawn", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_sup_spawn");
      expect(locallyStopped).toContainEqual({ agentId: "bot_sup_spawn", reason: "stop" });

      supersededSpawnGate.resolve(lateSession as unknown as DaemonAgentSession);
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_sup_spawn");
      lateStopGate.resolve();
      await vi.waitFor(() => expect(removedDirs).toContain("bot_sup_spawn"));
      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 R4 P1-2: clearAgentConfig awaits lifecycle.done on already_stopping and propagates failure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r4-p1-2-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const removedDirs: string[] = [];

      const alreadyStoppingOk = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      alreadyStoppingOk.stop = async () => ({ status: "already_stopping" as const } as never);

      const alreadyStoppingFail = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      alreadyStoppingFail.stop = async () => ({ status: "already_stopping" as const } as never);
      (alreadyStoppingFail as unknown as { closed: Promise<unknown> }).closed = alreadyStoppingFail.closed.then(
        (res) => ({
          ...res,
          cleanup: { status: "failed" as const, error: new Error("proc cleanup failed") },
        }),
      );

      const alreadyStoppingCatch = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      alreadyStoppingCatch.stop = async () => ({ status: "already_stopping" as const } as never);
      (alreadyStoppingCatch as unknown as { closed: Promise<unknown> }).closed = alreadyStoppingCatch.closed.then(
        (res) => ({
          ...res,
          cleanup: { status: "failed" as const, error: new Error("non-throw cleanup failed") },
        }),
      );

      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r4", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_as_ok") return alreadyStoppingOk as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_as_fail") return alreadyStoppingFail as unknown as DaemonAgentSession;
          return alreadyStoppingCatch as unknown as DaemonAgentSession;
        },
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      });

      // 1. Delete waits for already_stopping session to finish closing before removing dir.
      mgr.register("bot_as_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_as_ok",
      });
      mgr.deliver("bot_as_ok", { id: "m_as_ok", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_as_ok")).toBe(true));

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_as_ok", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_as_ok");
      await alreadyStoppingOk.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_as_ok"));

      // 2. Delete with throwOnStopFailure propagates cleanup failure and skips dir removal.
      mgr.register("bot_as_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_as_fail",
      });
      mgr.deliver("bot_as_fail", { id: "m_as_fail", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_as_fail")).toBe(true));

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_as_fail", reason: "deleted" });
      await alreadyStoppingFail.fire("exit", { reason: "requested", code: 0 });
      await new Promise((r) => setTimeout(r, 20));
      expect(removedDirs).not.toContain("bot_as_fail");

      // 3. Non-throwing clearAgentConfig awaits already_stopping done and swallows rejection.
      mgr.register("bot_as_catch", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_as_catch",
      });
      mgr.deliver("bot_as_catch", { id: "m_as_catch", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_as_catch")).toBe(true));

      let catchSettled = false;
      const catchStop = mgr.stop("bot_as_catch", { clearAgentConfig: true }).then(() => {
        catchSettled = true;
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(catchSettled).toBe(false);
      await alreadyStoppingCatch.fire("exit", { reason: "requested", code: 0 });
      await expect(catchStop).resolves.toBeUndefined();
      expect(catchSettled).toBe(true);
      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 R4 P2: pickManagerRuntimeConfig honors saved_for_start when botMeta lacks runtime yet", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r4-p2-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r4", capabilities: ["read"] },
        }),
        sessionFactory: () =>
          fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession,
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
      });

      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_sfs_norun" }), { status: 200 });
        }
        return new Response(JSON.stringify({ bots: [] }), { status: 503 });
      }));
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_sfs_norun",
        name: "NoRuntimeYet",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      await botSync.enrollAgent("bot_sfs_norun");
      expect(botSync.getBot("bot_sfs_norun")?.runtime).toBeUndefined();
      expect(
        await mgr.updateRuntimeConfig(
          "bot_sfs_norun",
          makeRuntimeConfig({
            runtime: "codex",
            model: { kind: "named", name: "gpt-5" },
            mode: { kind: "fast" },
            runtimeConfigRevision: 1,
          }),
        ),
      ).toBe("saved_for_start");

      const openedConfigs: Array<{ runtime: string; modeKind: string; revision?: number }> = [];
      let hideBotMetaDuringOpen = false;
      const localClones = createDaemonLocalCloneRuntime({
        stateRootDir: tmpDir,
        broker,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => tmpDir,
        daemonSessionFactory: async ({ runtimeConfig }) => {
          openedConfigs.push({
            runtime: runtimeConfig.runtime,
            modeKind: runtimeConfig.mode.kind,
            revision: runtimeConfig.runtimeConfigRevision,
          });
          return fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession;
        },
        getBot: (id) => (hideBotMetaDuringOpen ? undefined : botSync.getBot(id)),
        ensureBotRuntime: (id) => botSync.ensureBotRuntime(id),
        getEnrolledKey: (id) => botSync.getEnrolledKey(id),
        deliverLocalMessage: vi.fn(async () => true),
        getManager: () => mgr,
        log: taggedStubLogger(),
      });
      localClones.setProxyUrl("http://127.0.0.1:1");
      await localClones.runtime.createClone("bot_sfs_norun", "Honor saved_for_start before runtime hydration");
      expect(openedConfigs).toEqual([{ runtime: "codex", modeKind: "fast", revision: 1 }]);

      // P2-2 negative: when ensureBotRuntime throws 503 and NO saved_for_start exists, openSession rethrows.
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_no_sfs_503",
        name: "NoSfs503",
        discriminator: "0002",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      await botSync.enrollAgent("bot_no_sfs_503");
      await expect(
        localClones.runtime.createClone("bot_no_sfs_503", "Rethrow 503 without saved_for_start"),
      ).rejects.toThrow(/503/);

      // If botMeta vanishes before openSession completes, pickManagerRuntimeConfig returns null (no stale reuse).
      const localClonesMissing = createDaemonLocalCloneRuntime({
        stateRootDir: path.join(tmpDir, "missing-meta"),
        broker,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => tmpDir,
        daemonSessionFactory: async () =>
          fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession,
        getBot: (id) => (hideBotMetaDuringOpen ? undefined : botSync.getBot(id)),
        ensureBotRuntime: async () => {
          hideBotMetaDuringOpen = true;
        },
        getEnrolledKey: (id) => botSync.getEnrolledKey(id),
        deliverLocalMessage: vi.fn(async () => true),
        getManager: () => mgr,
        log: taggedStubLogger(),
      });
      localClonesMissing.setProxyUrl("http://127.0.0.1:1");
      await expect(
        localClonesMissing.runtime.createClone("bot_sfs_norun", "Removed mid-hydration"),
      ).rejects.toThrow("runtime unavailable");

      // IM delivery for an inactive bot whose runtime stays absent throws missingRuntimeError cleanly.
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_im_norun" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          bots: [{
            id: "bot_im_norun",
            name: "ImNoRun",
            discriminator: "0003",
            ownerName: "Owner",
            ownerDiscriminator: "0001",
          }],
        }), { status: 200 });
      }));
      const imNoRun = createDaemonImConnectorManager({
        stateRootDir: path.join(tmpDir, "im-norun"),
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        isStopping: () => false,
        getChannel: () => null,
        getManager: () => mgr,
        getRouter: () => null,
        getBotSync: () => botSync,
      });
      const deliverImNoRun = (
        imNoRun as unknown as {
          opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
        }
      ).opts.onDeliverImEvent;
      await expect(deliverImNoRun("bot_im_norun", "[IM] no runtime")).rejects.toThrow(
        "runtime unavailable for external IM delivery",
      );

      await localClones.runtime.closeAll();
      await localClonesMissing.runtime.closeAll();
      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 R5 P1-1: clearAgentConfig awaits lifecycle.done on accepted and falls back to owner.session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r5-p1-1-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const removedDirs: string[] = [];
      const traces: ManagerTraceRecord[] = [];

      const accOk = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      accOk.stop = async () => ({ status: "accepted" as const, requestId: "stop_acc_ok" });

      const accFail = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      accFail.stop = async () => ({ status: "accepted" as const, requestId: "stop_acc_fail" });
      (accFail as unknown as { closed: Promise<unknown> }).closed = accFail.closed.then((res) => ({
        ...res,
        cleanup: { status: "failed" as const, error: new Error("accepted cleanup failed") },
      }));

      const failNonThrow = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      failNonThrow.stop = async () => ({
        status: "failed" as const,
        error: new Error("non-throw stop fail"),
      }) as never;

      let priorStopCalls = 0;
      const priorSession = fakeSession({
        immediateStart: true,
        establish: true,
        emitOnImmediateStart: true,
        closeOnStop: false,
      });
      priorSession.stop = async () => {
        priorStopCalls += 1;
        if (priorStopCalls === 1) {
          await priorSession.pushAgentEvent({
            type: "turn_started",
            turnId: "late-turn-2",
            commandIds: ["m_prior_2"],
          } as never);
          return { status: "accepted" as const, requestId: "prior_1" };
        }
        return { status: "already_stopping" as const } as never;
      };

      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r5", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_acc_ok") return accOk as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_acc_fail") return accFail as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_fail_nt") return failNonThrow as unknown as DaemonAgentSession;
          return priorSession as unknown as DaemonAgentSession;
        },
        onFsmTransition: (rec) => traces.push(rec),
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      });

      // 1a. "accepted" receipt waits for lifecycle.done before removing managed bot directory.
      mgr.register("bot_acc_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_acc_ok",
      });
      mgr.deliver("bot_acc_ok", { id: "m_acc_ok", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_acc_ok")).toBe(true));
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_acc_ok", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_acc_ok");
      await accOk.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_acc_ok"));

      // 1b. "accepted" receipt with cleanup failure rejects under throwOnStopFailure and skips dir delete.
      mgr.register("bot_acc_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_acc_fail",
      });
      mgr.deliver("bot_acc_fail", { id: "m_acc_fail", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_acc_fail")).toBe(true));
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_acc_fail", reason: "deleted" });
      await accFail.fire("exit", { reason: "requested", code: 0 });
      await new Promise((r) => setTimeout(r, 20));
      expect(removedDirs).not.toContain("bot_acc_fail");

      // 1c. "failed" receipt without throwOnStopFailure returns cleanly without throwing.
      mgr.register("bot_fail_nt", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_fail_nt",
      });
      mgr.deliver("bot_fail_nt", { id: "m_fail_nt", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_fail_nt")).toBe(true));
      await expect(mgr.stop("bot_fail_nt", { clearAgentConfig: true })).resolves.toBeUndefined();
      await failNonThrow.fire("exit", { reason: "requested", code: 0 });

      // 1d. Prior stop() already deleted host.sessions while capturedOwner.session is still closing:
      //     clearAgentConfig falls back to capturedOwner.session, aborts activeSpan, and awaits done.
      mgr.register("bot_prior_stop", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_prior",
      });
      mgr.deliver("bot_prior_stop", { id: "m_prior", text: "work" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_prior_stop")).toBe(true));
      await priorSession.fire("runtime_event", { kind: "turn_end" });
      await mgr.stop("bot_prior_stop");
      expect(mgr.hasLiveSession("bot_prior_stop")).toBe(false);

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_prior_stop", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(priorStopCalls).toBe(2);
      expect(removedDirs).not.toContain("bot_prior_stop");
      expect(
        traces.some(
          (t) =>
            t.recordKind === "turn_span"
            && t.agentId === "bot_prior_stop"
            && t.event === "turn_abort"
            && t.abortCause === "requested_stop",
        ),
      ).toBe(true);
      await priorSession.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_prior_stop"));

      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 R5 P1-2: late-attaching superseded spawn awaits lifecycle.done and honors throwOnStopFailure", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r5-p1-2-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const removedDirs: string[] = [];

      const gateOk = makeDeferred<DaemonAgentSession>();
      const lateOk = fakeSession({ immediateStart: true, closeOnStop: false });
      lateOk.stop = async () => ({ status: "accepted" as const, requestId: "late_ok" });

      const gateFail = makeDeferred<DaemonAgentSession>();
      const lateFail = fakeSession({ immediateStart: true, closeOnStop: false });
      lateFail.stop = async () => ({ status: "accepted" as const, requestId: "late_fail" });
      (lateFail as unknown as { closed: Promise<unknown> }).closed = lateFail.closed.then((res) => ({
        ...res,
        cleanup: { status: "failed" as const, error: new Error("late done cleanup fail") },
      }));

      const gateNonThrow = makeDeferred<DaemonAgentSession>();
      const lateNonThrow = fakeSession({ immediateStart: true, closeOnStop: false });
      lateNonThrow.stop = async () => ({
        status: "failed" as const,
        error: new Error("late shutdown failed"),
      }) as never;

      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r5p2", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_late_ok") return gateOk.promise;
          if (ctx.agentId === "bot_late_fail") return gateFail.promise;
          return gateNonThrow.promise;
        },
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      });

      // 2a. Delete waits for late-attaching superseded session's lifecycle.done, not just stop() receipt.
      mgr.register("bot_late_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_late_ok",
      });
      mgr.deliver("bot_late_ok", { id: "m_late_ok", text: "boot" });
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_late_ok", reason: "deleted" });
      gateOk.resolve(lateOk as unknown as DaemonAgentSession);
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_late_ok");
      await lateOk.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_late_ok"));

      // 2b. Late-attaching superseded session cleanup failure propagates under throwOnStopFailure:true.
      mgr.register("bot_late_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_late_fail",
      });
      mgr.deliver("bot_late_fail", { id: "m_late_fail", text: "boot" });
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_late_fail", reason: "deleted" });
      gateFail.resolve(lateFail as unknown as DaemonAgentSession);
      await new Promise((r) => setTimeout(r, 15));
      await lateFail.fire("exit", { reason: "requested", code: 0 });
      await new Promise((r) => setTimeout(r, 20));
      expect(removedDirs).not.toContain("bot_late_fail");

      // 2c. Non-throwing stopAgent({ awaitPendingSpawn: true, clearAgentConfig: true }) swallows rejection.
      mgr.register("bot_late_nt", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_late_nt",
      });
      mgr.deliver("bot_late_nt", { id: "m_late_nt", text: "boot" });
      const stopNonThrow = mgr.stop("bot_late_nt", {
        awaitPendingSpawn: true,
        clearAgentConfig: true,
      });
      gateNonThrow.resolve(lateNonThrow as unknown as DaemonAgentSession);
      await expect(stopNonThrow).resolves.toBeUndefined();
      await lateNonThrow.fire("exit", { reason: "requested", code: 0 });

      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A2 R6 P1-1: clearAgentConfig stops detached pending spawns and superseded lifecycles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r6-p1-1-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const removedDirs: string[] = [];

      // Trace A: prior stop() during pending spawn detaches activeSpawnState, then bot:removed(deleted) arrives.
      const gateDetOk = makeDeferred<DaemonAgentSession>();
      const detOkSession = fakeSession({ immediateStart: true, closeOnStop: false });
      detOkSession.stop = async () => ({ status: "accepted" as const, requestId: "det_ok" });

      const gateDetFail = makeDeferred<DaemonAgentSession>();
      const detFailSession = fakeSession({ immediateStart: true, closeOnStop: false });
      detFailSession.stop = async () => ({ status: "accepted" as const, requestId: "det_fail" });
      (detFailSession as unknown as { closed: Promise<unknown> }).closed = detFailSession.closed.then((res) => ({
        ...res,
        cleanup: { status: "failed" as const, error: new Error("detached spawn cleanup failed") },
      }));

      // Trace B: superseded lifecycle still closing in host.sessionLifecycles while a replacement session runs.
      const supOldOk = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      supOldOk.stop = async () => ({ status: "accepted" as const, requestId: "sup_old_ok" });
      const supNewOk = fakeSession({ immediateStart: true, establish: true, closeOnStop: true });

      const supOldFail = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      supOldFail.stop = async () => ({ status: "accepted" as const, requestId: "sup_old_fail" });
      (supOldFail as unknown as { closed: Promise<unknown> }).closed = supOldFail.closed.then((res) => ({
        ...res,
        cleanup: { status: "failed" as const, error: new Error("superseded lifecycle cleanup failed") },
      }));
      const supNewFail = fakeSession({ immediateStart: true, establish: true, closeOnStop: true });

      const spawnCounts = new Map<string, number>();
      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r6", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => {
          const n = (spawnCounts.get(ctx.agentId) ?? 0) + 1;
          spawnCounts.set(ctx.agentId, n);
          if (ctx.agentId === "bot_det_ok") return gateDetOk.promise;
          if (ctx.agentId === "bot_det_fail") return gateDetFail.promise;
          if (ctx.agentId === "bot_sup_lc_ok") {
            return (n === 1 ? supOldOk : supNewOk) as unknown as DaemonAgentSession;
          }
          return (n === 1 ? supOldFail : supNewFail) as unknown as DaemonAgentSession;
        },
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
        removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      });

      // Trace A1: prior stop() without awaitPendingSpawn, then bot:removed(deleted) awaits detached pending spawn.
      mgr.register("bot_det_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_det_ok",
      });
      mgr.deliver("bot_det_ok", { id: "m_det_ok", text: "boot" });
      await mgr.stop("bot_det_ok");
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_det_ok", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_det_ok");

      gateDetOk.resolve(detOkSession as unknown as DaemonAgentSession);
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_det_ok");
      await detOkSession.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_det_ok"));

      // Trace A2: detached pending spawn cleanup failure propagates under throwOnStopFailure and skips dir delete.
      mgr.register("bot_det_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_det_fail",
      });
      mgr.deliver("bot_det_fail", { id: "m_det_fail", text: "boot" });
      await mgr.stop("bot_det_fail");
      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_det_fail", reason: "deleted" });
      gateDetFail.resolve(detFailSession as unknown as DaemonAgentSession);
      await new Promise((r) => setTimeout(r, 15));
      await detFailSession.fire("exit", { reason: "requested", code: 0 });
      await new Promise((r) => setTimeout(r, 20));
      expect(removedDirs).not.toContain("bot_det_fail");

      // Trace B1: superseded lifecycle still closing while replacement session runs -> delete waits for BOTH.
      mgr.register("bot_sup_lc_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_sup_lc_1",
      });
      mgr.deliver("bot_sup_lc_ok", { id: "m_sup_lc_1", text: "old" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_sup_lc_ok")).toBe(true));
      void mgr.stop("bot_sup_lc_ok", { clearAgentConfig: true });
      mgr.register("bot_sup_lc_ok", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 2 }),
        launchId: "l_sup_lc_2",
      });
      mgr.deliver("bot_sup_lc_ok", { id: "m_sup_lc_2", text: "new" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_sup_lc_ok")).toBe(true));

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_sup_lc_ok", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      expect(removedDirs).not.toContain("bot_sup_lc_ok");
      await supOldOk.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(removedDirs).toContain("bot_sup_lc_ok"));

      // Trace B2: superseded lifecycle cleanup failure propagates and skips dir delete even when new session exits ok.
      mgr.register("bot_sup_lc_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_sup_f_1",
      });
      mgr.deliver("bot_sup_lc_fail", { id: "m_sup_f_1", text: "old" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_sup_lc_fail")).toBe(true));
      void mgr.stop("bot_sup_lc_fail", { clearAgentConfig: true });
      mgr.register("bot_sup_lc_fail", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 2 }),
        launchId: "l_sup_f_2",
      });
      mgr.deliver("bot_sup_lc_fail", { id: "m_sup_f_2", text: "new" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_sup_lc_fail")).toBe(true));

      botSync.handleBotFrame({ type: "bot:removed", botId: "bot_sup_lc_fail", reason: "deleted" });
      await new Promise((r) => setTimeout(r, 15));
      await supOldFail.fire("exit", { reason: "requested", code: 0 });
      await new Promise((r) => setTimeout(r, 20));
      expect(removedDirs).not.toContain("bot_sup_lc_fail");

      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    "A2 R6 P2-1: live IM skips 503 hydration, inactive IM/recovery fallback saved_for_start, higher-rev upgrade",
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r6-p2-1-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const stoppingSession = fakeSession({ immediateStart: true, establish: true, closeOnStop: false });
      stoppingSession.stop = async () => ({ status: "accepted" as const, requestId: "stop_rev" });
      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r6p2", capabilities: ["read"] },
        }),
        sessionFactory: ({ ctx }) => (
          ctx.agentId === "bot_stopping_rev"
            ? (stoppingSession as unknown as DaemonAgentSession)
            : (fakeSession({
                immediateStart: true,
                establish: true,
                closeOnStop: true,
              }) as unknown as DaemonAgentSession)
        ),
        logger: taggedStubLogger(),
      });
      const botSync = createDaemonBotSync({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
          typeof createTimelineRecorder
        >,
        isStopping: () => false,
        getBroker: () => broker,
        getManager: () => mgr,
        getChannel: () => null,
        invalidateAgentUnreadBoundary: vi.fn(),
      });
      let myBotsFetches = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/enroll-agent")) {
          return new Response(JSON.stringify({ runnerKey: "crk_r6p2" }), { status: 200 });
        }
        myBotsFetches += 1;
        return new Response("down", { status: 503 });
      }));
      const imMgr = createDaemonImConnectorManager({
        stateRootDir: path.join(tmpDir, "im"),
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        isStopping: () => false,
        getChannel: () => null,
        getManager: () => mgr,
        getRouter: () => null,
        getBotSync: () => botSync,
      });
      const deliverIm = (
        imMgr as unknown as {
          opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
        }
      ).opts.onDeliverImEvent;
      const recovery = createDaemonRecovery({
        serverUrl: "http://daemon-bot-sync.test",
        machineKey: "cmk_test",
        stopSignal: new AbortController().signal,
        log: taggedStubLogger(),
        botSync,
        isStopping: () => false,
        getManager: () => mgr,
        cancelFollowHydrationRetry: vi.fn(),
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true, follows: {} }),
        applyFollowSnapshot: vi.fn(),
        scheduleFollowHydrationRetry: vi.fn(),
      });

      // 1. Live bot IM delivery skips ensureBotRuntime completely even when botMeta.runtime is absent and /bots is 503.
      botSync.handleBotFrame({
        type: "bot:added",
        botId: "bot_im_live_503",
        name: "Live503",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      });
      await botSync.enrollAgent("bot_im_live_503");
      mgr.register("bot_im_live_503", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_live_503",
      });
      mgr.deliver("bot_im_live_503", { id: "m_live_boot", text: "boot" });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_im_live_503")).toBe(true));
      const fetchesBeforeLiveIm = myBotsFetches;
      await expect(deliverIm("bot_im_live_503", "[IM] live during 503")).resolves.toBeUndefined();
      expect(myBotsFetches).toBe(fetchesBeforeLiveIm);

      // 2. Inactive IM & recovery fall back to saved_for_start when ensureBotRuntime throws 503.
      for (const id of ["bot_im_sfs_503", "bot_rec_sfs_503", "bot_nosfs_503"]) {
        botSync.handleBotFrame({
          type: "bot:added",
          botId: id,
          name: id,
          discriminator: "0002",
          ownerName: "Owner",
          ownerDiscriminator: "0001",
        });
        await botSync.enrollAgent(id);
      }
      expect(
        await mgr.updateRuntimeConfig(
          "bot_im_sfs_503",
          makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 1 }),
        ),
      ).toBe("saved_for_start");
      expect(
        await mgr.updateRuntimeConfig(
          "bot_rec_sfs_503",
          makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 1 }),
        ),
      ).toBe("saved_for_start");

      await expect(deliverIm("bot_im_sfs_503", "[IM] sfs 503")).resolves.toBeUndefined();
      expect(mgr.agentRuntimeConfig("bot_im_sfs_503")?.runtime).toBe("codex");
      expect(
        await recovery.deliverLocalMessage("bot_rec_sfs_503", { id: "rec_503", text: "wake" }),
      ).toBe(true);
      expect(mgr.agentRuntimeConfig("bot_rec_sfs_503")?.runtime).toBe("codex");

      // Negative: without saved_for_start, both IM and recovery rethrow the 503 error.
      await expect(deliverIm("bot_nosfs_503", "[IM] fail 503")).rejects.toThrow(/503/);
      await expect(
        recovery.deliverLocalMessage("bot_nosfs_503", { id: "rec_fail_503", text: "wake" }),
      ).rejects.toThrow(/503/);

      // 3. registerInactiveBotForDelivery passes higher-rev config even when forgetAgent returns false while stopping.
      mgr.register("bot_stopping_rev", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_stop_rev1",
      });
      mgr.deliver("bot_stopping_rev", { id: "m_stop_rev1", text: "work" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_stopping_rev?.status).toBe("running"));
      await mgr.stop("bot_stopping_rev");
      expect(mgr.hasLiveSession("bot_stopping_rev")).toBe(false);
      expect(mgr.forgetAgent("bot_stopping_rev")).toBe(false);

      expect(
        registerInactiveBotForDelivery(
          mgr,
          "bot_stopping_rev",
          {
            ...makeBot("bot_stopping_rev"),
            runtime: "codex",
            modelName: "gpt-5",
            runtimeConfigRevision: 2,
          },
          "l_stop_rev2",
          "missing",
        ),
      ).toBe(true);
      expect(mgr.agentRuntimeConfig("bot_stopping_rev")).toMatchObject({
        runtime: "codex",
        runtimeConfigRevision: 2,
      });

      // 4. R7 P2-2: when snapshot has agent state without existingConfig and forgetAgent returns false,
      //    registerInactiveBotForDelivery still passes runtimeConfig.
      const registerMock = vi.fn();
      const configlessMgr = {
        hasLiveSession: () => false,
        snapshot: () => ({ agents: { bot_cfgless: { status: "idle" } } }),
        agentRuntimeConfig: () => null,
        forgetAgent: () => false,
        register: registerMock,
      } as unknown as AgentProcessManager;
      expect(
        registerInactiveBotForDelivery(
          configlessMgr,
          "bot_cfgless",
          { ...makeBot("bot_cfgless"), runtime: "codex", modelName: "gpt-5", runtimeConfigRevision: 1 },
          "l_cfgless",
          "missing",
        ),
      ).toBe(true);
      expect(registerMock).toHaveBeenCalledWith(
        "bot_cfgless",
        expect.objectContaining({
          launchId: "l_cfgless",
          runtimeConfig: expect.objectContaining({ runtime: "codex", runtimeConfigRevision: 1 }),
        }),
      );

      await stoppingSession.fire("exit", { reason: "requested", code: 0 });
      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    "A2 R6 P2-3: clearAgentConfig avoids double initialUnread drop and notifies inbox unreads without owner",
    async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-r6-p2-3-"));
    try {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://127.0.0.1:1",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const droppedCalls: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
      const mgr = new AgentProcessManager({
        driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
        baseContextFor: (agentId) => ({
          agentId,
          workingDirectory: tmpDir,
          credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "crk_r6p3", capabilities: ["read"] },
        }),
        sessionFactory: () =>
          fakeSession({
            immediateStart: true,
            establish: true,
            emitOnImmediateStart: true,
            closeOnStop: true,
          }) as unknown as DaemonAgentSession,
        onUnreadDropped: (agentId, launchId, retryable) => {
          droppedCalls.push({ agentId, launchId, retryable });
        },
        logger: taggedStubLogger(),
      });

      // 1. Attached live session: initialUnreadLaunchId already handed to session -> NOT spuriously dropped again.
      mgr.register("bot_attached_unread", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_att",
      });
      mgr.deliver("bot_attached_unread", {
        id: "m_att_1",
        text: "boot unread",
        includeWakeFooter: true,
        unreadLaunchId: "init_launch_attached",
      });
      await vi.waitFor(() => expect(mgr.hasLiveSession("bot_attached_unread")).toBe(true));
      await mgr.stop("bot_attached_unread", { clearAgentConfig: true });
      expect(droppedCalls.filter((c) => c.launchId === "init_launch_attached")).toHaveLength(0);

      // 2. Absent capturedOwner with queued inbox unread: strippedInboxUnread IS notified.
      mgr.register("bot_no_owner_inbox", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_no_owner",
      });
      mgr.enqueueRewake("bot_no_owner_inbox", {
        id: "m_inbox_q",
        text: "queued unread",
        includeWakeFooter: true,
        unreadLaunchId: "inbox_launch_no_owner",
      });
      expect(mgr.snapshot().agents.bot_no_owner_inbox?.inbox).toHaveLength(1);
      await mgr.stop("bot_no_owner_inbox", { clearAgentConfig: true });
      expect(droppedCalls).toContainEqual({
        agentId: "bot_no_owner_inbox",
        launchId: "inbox_launch_no_owner",
        retryable: true,
      });

      await mgr.stopAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
