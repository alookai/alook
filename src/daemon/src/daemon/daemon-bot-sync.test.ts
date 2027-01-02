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
import { BotEnrollFailedError, UnknownBotError } from "../manager/agent-router.js";
import { fakeSession, taggedStubLogger } from "../test-utils/daemon-test-harness.js";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import { createDaemonRecovery } from "./daemon-recovery.js";
import { createDaemonImConnectorManager } from "./daemon-ws-handlers.js";
import { registerInactiveBotForDelivery, type DaemonBot } from "./daemon-types.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { createTimelineRecorder } from "../timeline/index.js";

function makeBot(id: string, nameOrOverrides?: string | Partial<DaemonBot>): DaemonBot {
  const overrides = typeof nameOrOverrides === "string" ? { name: nameOrOverrides } : (nameOrOverrides ?? {});
  return {
    id,
    name: `Bot-${id}`,
    discriminator: "0001",
    ownerName: "Owner",
    ownerDiscriminator: "0001",
    runtime: "claude",
    modelName: "claude-sonnet-4-6",
    reasoningEffort: null,
    runtimeConfigRevision: 1,
    ...overrides,
  };
}

function makeCodexBot(id: string, rev = 1, overrides: Partial<DaemonBot> = {}): DaemonBot {
  return makeBot(id, { runtime: "codex", modelName: "gpt-5", runtimeConfigRevision: rev, ...overrides });
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const botsRes = (bots: DaemonBot[], extra?: Record<string, unknown>, status = 200) =>
  jsonRes({ bots, ...extra }, status);

type BotSyncOpts = Parameters<typeof createDaemonBotSync>[0];

const activeBotSyncControllers: AbortController[] = [];

function makeBotSync(overrides: Partial<BotSyncOpts> = {}) {
  const ac = new AbortController();
  activeBotSyncControllers.push(ac);
  return createDaemonBotSync({
    serverUrl: "http://daemon-bot-sync.test",
    machineKey: "cmk_test",
    stopSignal: ac.signal,
    log: taggedStubLogger(),
    timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<
      typeof createTimelineRecorder
    >,
    isStopping: () => false,
    getBroker: () => null,
    getManager: () => null,
    getChannel: () => null,
    invalidateAgentUnreadBoundary: vi.fn(),
    ...overrides,
  });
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

  const botSync = makeBotSync({
    getLocalClones: () => localClones,
    getManager: () => manager,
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

async function withTmpDir<T>(prefix: string, fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

type MgrOpts = ConstructorParameters<typeof AgentProcessManager>[0];
type BotSyncHandle = ReturnType<typeof createDaemonBotSync>;

function makeRealManager(
  tmpDir: string,
  broker: CredentialBroker,
  sessionFactory: NonNullable<MgrOpts["sessionFactory"]>,
  extra?: Partial<MgrOpts> & { runnerKey?: string },
) {
  const { runnerKey = "crk_test", ...rest } = extra ?? {};
  return new AgentProcessManager({
    driverFor: (_agentId, cfg) => ({ id: cfg?.runtime ?? "claude" }) as never,
    baseContextFor: (agentId) => ({
      agentId,
      workingDirectory: tmpDir,
      credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey, capabilities: ["read"] },
    }),
    sessionFactory,
    logger: taggedStubLogger(),
    ...rest,
  });
}

function makeRealHarness(
  tmpDir: string,
  opts: {
    sessionFactory: NonNullable<MgrOpts["sessionFactory"]>;
    mgrExtra?: Partial<MgrOpts> & { runnerKey?: string };
    trackDirRemovals?: boolean;
    onBotCacheRemoved?: (botId: string) => void;
    brokerUpstream?: string;
  },
) {
  const broker = new CredentialBroker({
    upstreamBaseUrl: opts.brokerUpstream ?? "http://127.0.0.1:1",
    voucherDir: path.join(tmpDir, "vouchers"),
  });
  const removedDirs: string[] = [];
  const mgr = makeRealManager(tmpDir, broker, opts.sessionFactory, opts.mgrExtra);
  const botSync = makeBotSync({
    getBroker: () => broker,
    getManager: () => mgr,
    ...(opts.onBotCacheRemoved ? { onBotCacheRemoved: opts.onBotCacheRemoved } : {}),
    ...(opts.trackDirRemovals ? { removeManagedBotDirectory: (id) => removedDirs.push(id) } : {}),
  });
  return { broker, mgr, botSync, removedDirs };
}

type LocalCloneOpts = Parameters<typeof createDaemonLocalCloneRuntime>[0];

function makeTestLocalClones(
  tmpDir: string,
  broker: CredentialBroker,
  mgr: AgentProcessManager,
  botSync: BotSyncHandle,
  overrides: Partial<LocalCloneOpts> = {},
) {
  const localClones = createDaemonLocalCloneRuntime({
    stateRootDir: tmpDir,
    broker,
    capabilities: ["read", "send"],
    agentCliPath: undefined,
    workdirFor: () => tmpDir,
    daemonSessionFactory: async () =>
      fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession,
    getBot: (id) => botSync.getBot(id),
    ensureBotRuntime: vi.fn(async () => {}),
    getEnrolledKey: (id) => botSync.getEnrolledKey(id),
    deliverLocalMessage: vi.fn(async () => true),
    getManager: () => mgr,
    log: taggedStubLogger(),
    ...overrides,
  });
  localClones.setProxyUrl("http://127.0.0.1:1");
  return localClones;
}

function makeSlowStopSession(
  gate: ReturnType<typeof makeDeferred<void>>,
  opts?: { establish?: boolean; emitOnImmediateStart?: boolean; fireExitOnStop?: boolean },
) {
  const s = fakeSession({
    immediateStart: true,
    establish: opts?.establish,
    emitOnImmediateStart: opts?.emitOnImmediateStart,
    closeOnStop: false,
  });
  const origStop = s.stop.bind(s);
  s.stop = async (input) => {
    await gate.promise;
    if (opts?.fireExitOnStop) await s.fire("exit", { reason: "requested", code: 0 });
    return origStop(input);
  };
  return s;
}

const fireRequestedExit = (session: ReturnType<typeof fakeSession>) =>
  session.fire("exit", { reason: "requested", code: 0 });

const waitLive = (mgr: AgentProcessManager, botId: string) =>
  vi.waitFor(() => expect(mgr.hasLiveSession(botId)).toBe(true));

async function expectDeleteOnExit(
  botSync: BotSyncHandle,
  removedDirs: string[],
  botId: string,
  session: ReturnType<typeof fakeSession>,
  expectDeleted: boolean,
) {
  emitBotRemoved(botSync, botId, "deleted");
  if (expectDeleted) {
    await waitMs(15);
    expect(removedDirs).not.toContain(botId);
    await fireRequestedExit(session);
    await vi.waitFor(() => expect(removedDirs).toContain(botId));
    return;
  }
  await fireRequestedExit(session);
  await waitMs(20);
  expect(removedDirs).not.toContain(botId);
}

function makeImDeliverer(stateRootDir: string, mgr: AgentProcessManager, botSync: BotSyncHandle) {
  const imMgr = createDaemonImConnectorManager({
    stateRootDir,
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
  return (
    imMgr as unknown as {
      opts: { onDeliverImEvent: (botId: string, promptLine: string) => Promise<void> };
    }
  ).opts.onDeliverImEvent;
}

function makeTestRecovery(
  botSync: BotSyncHandle,
  mgr: AgentProcessManager,
  extra?: { daemonDir?: string },
) {
  return createDaemonRecovery({
    serverUrl: "http://daemon-bot-sync.test",
    machineKey: "cmk_test",
    ...(extra?.daemonDir ? { daemonDir: extra.daemonDir } : {}),
    stopSignal: new AbortController().signal,
    log: taggedStubLogger(),
    botSync,
    isStopping: () => false,
    getManager: () => mgr,
  });
}

function makeControlledSession(opts: {
  establish?: boolean;
  emitOnImmediateStart?: boolean;
  stopResult: Record<string, unknown>;
  failCleanupError?: string;
}) {
  const s = fakeSession({
    immediateStart: true,
    establish: opts.establish,
    emitOnImmediateStart: opts.emitOnImmediateStart,
    closeOnStop: false,
  });
  s.stop = async () => opts.stopResult as never;
  if (opts.failCleanupError) {
    (s as unknown as { closed: Promise<unknown> }).closed = s.closed.then((res) => ({
      ...res,
      cleanup: { status: "failed" as const, error: new Error(opts.failCleanupError) },
    }));
  }
  return s;
}

function bootBot(
  mgr: AgentProcessManager,
  botId: string,
  opts?: { runtime?: "claude" | "codex"; rev?: number; launchId?: string; msgId?: string; text?: string },
) {
  mgr.register(botId, {
    runtimeConfig: makeRuntimeConfig({
      runtime: opts?.runtime ?? "claude",
      runtimeConfigRevision: opts?.rev ?? 1,
    }),
    launchId: opts?.launchId ?? `l_${botId}`,
  });
  mgr.deliver(botId, { id: opts?.msgId ?? `m_${botId}`, text: opts?.text ?? "work" });
}

function emitBotAdded(
  botSync: BotSyncHandle,
  botId: string,
  name = botId,
  discriminator = "0001",
  extra?: { description?: string },
) {
  botSync.handleBotFrame({
    type: "bot:added",
    botId,
    name,
    discriminator,
    ownerName: "Owner",
    ownerDiscriminator: "0001",
    ...extra,
  });
}

function emitBotUpdated(
  botSync: BotSyncHandle,
  botId: string,
  overrides: {
    name: string;
    discriminator: string;
    description?: string;
    ownerName?: string;
    ownerDiscriminator?: string;
  },
) {
  botSync.handleBotFrame({
    type: "bot:updated",
    botId,
    ownerName: "Owner",
    ownerDiscriminator: "0001",
    ...overrides,
  });
}

function emitBotRemoved(botSync: BotSyncHandle, botId: string, reason?: "deleted") {
  botSync.handleBotFrame({
    type: "bot:removed",
    botId,
    ...(reason ? { reason } : {}),
  });
}

function stubBotsFetch(bots: DaemonBot[], runnerKey = "crk_live") {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    if (String(input).endsWith("/enroll-agent")) return jsonRes({ runnerKey });
    return botsRes(bots);
  }));
}

const waitMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("daemon-bot-sync offline removal teardown & concurrent WS races", () => {
  afterEach(() => {
    for (const ac of activeBotSyncControllers.splice(0)) ac.abort();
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
    // bot_clone_only was not in serverBots on initial warmup -> non-destructive stop (never wipes clones).
    expect(h.cloneCommandCalls).toContainEqual({ botId: "bot_clone_only", cmd: "stop" });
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
    expect(h.cloneCommandCalls).toContainEqual({ botId: "bot_removed", cmd: "stop" });
    expect(h.cloneCommandCalls.every((c) => c.cmd === "stop")).toBe(true);
    expect(h.stopCalls).toContainEqual({
      botId: "bot_removed",
      options: { awaitPendingSpawn: true, clearAgentConfig: true },
    });
    expect(h.teardownCalls).toContainEqual({ botId: "bot_removed", deleted: false });
    expect(h.cacheRemovedCalls).toContain("bot_removed");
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
    vi.stubGlobal("fetch", vi.fn(async () => botsRes([makeBot("bot_stale_removed"), makeBot("bot_keep")])));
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
    emitBotAdded(h.botSync, "bot_new", "NewBot", "1111");
    // 2. Live WS removes bot_stale_removed (still present in stale HTTP response) -> MUST NOT resurrect.
    emitBotRemoved(h.botSync, "bot_stale_removed", "deleted");

    gate.resolve(botsRes([makeBot("bot_stale_removed"), makeBot("bot_keep")]));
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
    vi.stubGlobal("fetch", vi.fn(async () => botsRes([makeBot("bot_gone")])));
    await h.botSync.refreshBotCache();
    h.stopCalls.length = 0;
    h.cacheRemovedCalls.length = 0;

    stubBotsFetch([makeBot("bot_other")], "crk_other");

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
    vi.stubGlobal("fetch", vi.fn(async () => botsRes([makeBot("bot_stale"), makeBot("bot_keep")])));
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

    emitBotAdded(h.botSync, "bot_live_add", "LiveAdd", "3333");
    emitBotRemoved(h.botSync, "bot_stale");

    gate.resolve(botsRes([makeBot("bot_stale"), makeBot("bot_keep")]));
    await Promise.all([p1, p2]);
    expect(h.botSync.hasBot("bot_live_add")).toBe(true);
    expect(h.botSync.hasBot("bot_stale")).toBe(false);
    expect(h.cacheRemovedCalls).toEqual([]);

    // 2. HTTP error propagates so IM delivery can retry, and clears in-flight state for the next call.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 503 })));
    await expect(h.botSync.refreshBotCache()).rejects.toThrow("listMyBots 503");

    vi.stubGlobal("fetch", vi.fn(async () => botsRes([makeBot("bot_keep")])));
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
    const deliverIm = makeImDeliverer("/tmp/alook-im-refresh-test", manager, h.botSync);

    stubBotsFetch([makeBot("bot_im")], "crk_im");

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
    const removedDirs: string[] = [];
    const botSync = makeBotSync({
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        stop: stopMock,
      }) as unknown as AgentProcessManager,
      removeManagedBotDirectory: (botId) => removedDirs.push(botId),
    });

    // 1. Teardown rejection skips removeManagedBotDirectory and logs warning.
    emitBotRemoved(botSync, "bot_err", "deleted");
    await vi.waitFor(() => expect(stopMock).toHaveBeenCalledWith("bot_err", {
      awaitPendingSpawn: true,
      clearAgentConfig: true,
      throwOnStopFailure: true,
    }));
    await Promise.resolve();
    expect(removedDirs).toEqual([]);

    // 2. Concurrent bot:added while teardown awaits stop skips removeManagedBotDirectory.
    emitBotRemoved(botSync, "bot_readd", "deleted");
    emitBotAdded(botSync, "bot_readd", "ReAdded", "2222");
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
      makeBot("bot_async", {
        runtime: "codex",
        modelName: "gpt-5",
        reasoningEffort: "high",
        runtimeConfigRevision: 3,
      }),
    ];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) return jsonRes({ runnerKey: "crk_hydrated" });
      return botsRes(serverBots);
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. bot:added triggers async hydration to fill runtime/model metadata without tearing down live bots.
    emitBotAdded(h.botSync, "bot_async", "AsyncBot", "4444");
    await vi.waitFor(() => expect(h.botSync.getBot("bot_async")?.runtime).toBe("codex"));
    expect(h.botSync.getBot("bot_async")?.modelName).toBe("gpt-5");

    // 2. When bot:added entry still lacks runtime (e.g. initial async fetch returned empty/failed),
    //    IM delivery refreshes bot cache because !getBot(botId)?.runtime and succeeds.
    serverBots = [];
    emitBotAdded(h.botSync, "bot_im_late", "LateImBot", "5555");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(h.botSync.hasBot("bot_im_late")).toBe(true);
    expect(h.botSync.getBot("bot_im_late")?.runtime).toBeUndefined();

    serverBots = [makeBot("bot_im_late")];
    const registerIm = vi.fn();
    const deliverImMock = vi.fn();
    const imMgrMock = {
      snapshot: () => ({ agents: {} }),
      hasLiveSession: () => false,
      register: registerIm,
      deliver: deliverImMock,
    } as unknown as AgentProcessManager;
    const deliverIm = makeImDeliverer("/tmp/alook-im-missing-runtime-test", imMgrMock, h.botSync);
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
    emitBotAdded(h.botSync, "bot_rec_ok", "RecBot", "6666");
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(5));
    expect(h.botSync.getBot("bot_rec_ok")?.runtime).toBeUndefined();

    serverBots = [makeBot("bot_rec_ok")];
    const registerRec = vi.fn();
    const deliverRec = vi.fn(() => true);
    const recMgrMock = {
      snapshot: () => ({ agents: {} }),
      hasLiveSession: () => false,
      register: registerRec,
      deliver: deliverRec,
    } as unknown as AgentProcessManager;
    const recovery = makeTestRecovery(h.botSync, recMgrMock);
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
    emitBotAdded(h.botSync, "bot_rec_fenced", "FencedBot", "7777");
    await Promise.resolve();
    const refreshGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) return Promise.resolve(jsonRes({ runnerKey: "crk_fenced" }));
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
    refreshGate.resolve(botsRes([makeBot("bot_rec_fenced")]));
    expect(await fencedPromise).toBe(false);
    expect(registerRec).not.toHaveBeenCalled();

    // 5. P1-3: hydrateAddedBot awaits in-flight refreshBotCache, then hydrates runtime once settled.
    const inFlightGate = makeDeferred<Response>();
    let fetchStep = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      fetchStep += 1;
      if (fetchStep === 1) return inFlightGate.promise;
      return botsRes([makeBot("bot_mid_add", { runtime: "claude" })]);
    }));
    const refreshInFlight = h.botSync.refreshBotCache();
    await Promise.resolve();
    emitBotAdded(h.botSync, "bot_mid_add", "MidAdd", "8888");
    inFlightGate.resolve(botsRes([]));
    await refreshInFlight;
    await vi.waitFor(() => expect(h.botSync.getBot("bot_mid_add")?.runtime).toBe("claude"));

    // 6. P1-3: ensureBotRuntime retries once if it joined a stale in-flight refresh.
    const staleGate = makeDeferred<Response>();
    let ensureStep = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      ensureStep += 1;
      if (ensureStep === 1) return staleGate.promise;
      return botsRes([makeBot("bot_retry_rt", { runtime: "codex" })]);
    }));
    const staleRefresh = h.botSync.refreshBotCache();
    const ensurePromise = h.botSync.ensureBotRuntime("bot_retry_rt");
    staleGate.resolve(botsRes([]));
    await Promise.all([staleRefresh, ensurePromise]);
    expect(h.botSync.getBot("bot_retry_rt")?.runtime).toBe("codex");

    // 6b. R1 P2-2: ensureBotRuntime skips redundant retry when bot:removed fires mid-refresh.
    emitBotAdded(h.botSync, "bot_removed_mid_ensure", "Doomed", "0009", { description: "" });
    const rmGate = makeDeferred<Response>();
    const rmFetch = vi.fn(async () => rmGate.promise);
    vi.stubGlobal("fetch", rmFetch);
    const inFlightRm = h.botSync.refreshBotCache();
    const ensureRm = h.botSync.ensureBotRuntime("bot_removed_mid_ensure");
    emitBotRemoved(h.botSync, "bot_removed_mid_ensure", "deleted");
    rmGate.resolve(botsRes([]));
    await Promise.all([inFlightRm, ensureRm]);
    expect(rmFetch).toHaveBeenCalledTimes(1);
    expect(h.botSync.hasBot("bot_removed_mid_ensure")).toBe(false);

    // 7. P1-3: IM delivery aborts without registering if bot is removed during enrollAgent.
    const enrollGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) return enrollGate.promise;
      return Promise.resolve(botsRes([makeBot("bot_removed_im")]));
    }));
    await h.botSync.refreshBotCache();
    registerIm.mockClear();
    const imRace = deliverIm("bot_removed_im", "[IM] mid-removal");
    await Promise.resolve();
    emitBotRemoved(h.botSync, "bot_removed_im", "deleted");
    enrollGate.resolve(jsonRes({ runnerKey: "crk_removed" }));
    await expect(imRace).rejects.toThrow();
    expect(registerIm).not.toHaveBeenCalled();

    // 8. IM delivery rejects when bot is still unbound after ensureBotRuntime.
    vi.stubGlobal("fetch", vi.fn(async () => botsRes([])));
    await expect(deliverIm("bot_never_bound", "[IM] ghost")).rejects.toThrow(
      "is not bound to this machine",
    );
  });

  it(
    "A2-P1-1: coldStartWarmup enforces single-flight coalescing, backoff retry, and stopSignal/pause cancellation",
    async () => {
    const abort = new AbortController();
    const scheduleStatuses: boolean[] = [];
    const botSync = makeBotSync({
      stopSignal: abort.signal,
      isStopping: () => abort.signal.aborted,
      onSchedulesStatus: (active) => scheduleStatuses.push(active),
      botSyncBackoffMs: [80, 120],
    });

    // 1. Concurrent refreshBotCache + coldStartWarmup + refreshBotCache coalesce into ONE single-flight HTTP fetch.
    const seq1Gate = makeDeferred<Response>();
    const fetchMock = vi.fn(() => seq1Gate.promise);
    vi.stubGlobal("fetch", fetchMock);

    const refresh1 = botSync.refreshBotCache();
    await Promise.resolve();
    const warmup2 = botSync.coldStartWarmup();
    const refreshCoalesced = botSync.refreshBotCache();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    seq1Gate.resolve(botsRes([makeBot("bot_new")], { hasActiveSchedules: true }));
    expect(await warmup2).toBe(true);
    await Promise.all([refresh1, refreshCoalesced]);
    expect(botSync.hasBot("bot_new")).toBe(true);
    expect(scheduleStatuses).toEqual([true]);

    // 2. Transient 503 during coldStartWarmup retries automatically and converges without stranding.
    let retryCall = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      retryCall += 1;
      if (retryCall < 3) return new Response("err", { status: 503 });
      return botsRes([makeBot("bot_recovered")]);
    }));
    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(retryCall).toBe(3);
    expect(botSync.hasBot("bot_recovered")).toBe(true);

    // 3. pause() during warmup backoff exits immediately with false and cancels pending retries.
    let pauseCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      pauseCalls += 1;
      return new Response("err", { status: 503 });
    }));
    const wPause = botSync.coldStartWarmup();
    await vi.waitFor(() => expect(pauseCalls).toBe(1));
    botSync.pause?.();
    expect(await wPause).toBe(false);
    await waitMs(50);
    expect(pauseCalls).toBe(1);

    // 4. stopSignal abort during warmup backoff exits immediately with false.
    const wAbort = botSync.coldStartWarmup();
    await vi.waitFor(() => expect(pauseCalls).toBe(2));
    abort.abort();
    expect(await wAbort).toBe(false);
  });

  it(
    "A2-P1-2: teardownRemovedBot revokes main bot voucher synchronously and re-revokes after stop unless re-added",
    () => withTmpDir("alook-p1-2-broker-", async (tmpDir) => {
      const broker = new CredentialBroker({
        upstreamBaseUrl: "http://daemon-bot-sync.test",
        voucherDir: path.join(tmpDir, "vouchers"),
      });
      const stopGates = new Map<string, ReturnType<typeof makeDeferred<void>>>();
      const botSync = makeBotSync({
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
        removeManagedBotDirectory: vi.fn(),
      });

      // 1. Sync revoke + post-stop re-revoke kills late-minted voucher while bot stays removed.
      const v1 = broker.mint("bot_rev", "l1", ["read"], "crk_1");
      const gate1 = makeDeferred<void>();
      stopGates.set("bot_rev", gate1);
      emitBotRemoved(botSync, "bot_rev");
      expect(broker.check(`Bearer ${v1.voucher}`).ok).toBe(false);

      // Simulate a racing spawn minting a late voucher before manager.stop resolves.
      const vLate = broker.mint("bot_rev", "l2", ["read"], "crk_1");
      expect(broker.check(`Bearer ${vLate.voucher}`).ok).toBe(true);
      gate1.resolve();
      await vi.waitFor(() => expect(broker.check(`Bearer ${vLate.voucher}`).ok).toBe(false));

      // 2. Post-stop re-revoke also runs if stopWork rejects while bot remains removed.
      const gateErr = makeDeferred<void>();
      stopGates.set("bot_err_rev", gateErr);
      emitBotRemoved(botSync, "bot_err_rev", "deleted");
      const vErrLate = broker.mint("bot_err_rev", "l3", ["read"], "crk_2");
      gateErr.reject(new Error("stop failed"));
      await vi.waitFor(() => expect(broker.check(`Bearer ${vErrLate.voucher}`).ok).toBe(false));

      // 3. Re-adding the bot mid-stop skips post-stop revoke so the re-bound bot's voucher stays valid.
      const gateRebind = makeDeferred<void>();
      stopGates.set("bot_rebind", gateRebind);
      const vOld = broker.mint("bot_rebind", "l4", ["read"], "crk_old");
      emitBotRemoved(botSync, "bot_rebind");
      expect(broker.check(`Bearer ${vOld.voucher}`).ok).toBe(false);
      emitBotAdded(botSync, "bot_rebind", "Rebound");
      const vFresh = broker.mint("bot_rebind", "l5", ["read"], "crk_new");
      gateRebind.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(broker.check(`Bearer ${vFresh.voucher}`).ok).toBe(true);

      // 4. Non-delete bot:removed passes awaitPendingSpawn:true to real manager.stop and revokes late-minted voucher.
      const factoryGate = makeDeferred<DaemonAgentSession>();
      let lateVoucher = "";
      const { broker: pBroker, mgr: realMgr, botSync: syncPending } = makeRealHarness(tmpDir, {
        mgrExtra: { runnerKey: "crk_pending" },
        sessionFactory: async () => {
          const s = await factoryGate.promise;
          lateVoucher = pBroker.mint("bot_pending_vch", "late_l", ["read"], "crk_pending").voucher;
          return s;
        },
      });
      bootBot(realMgr, "bot_pending_vch", { launchId: "l_p", msgId: "m_p", text: "wake" });
      emitBotRemoved(syncPending, "bot_pending_vch");
      factoryGate.resolve(fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession);
      await vi.waitFor(() => expect(lateVoucher).not.toBe(""));
      await vi.waitFor(() => expect(pBroker.check(`Bearer ${lateVoucher}`).ok).toBe(false));
      expect(realMgr.snapshot().agents.bot_pending_vch).toBeUndefined();
      await realMgr.stopAll();
    }),
  );

  it("A2-P1-3: forgetAgent cleans stopped manager state and all 3 reuse paths require hasLiveSession", () =>
    withTmpDir("alook-p1-3-forget-", async (tmpDir) => {
      const sessions: ReturnType<typeof fakeSession>[] = [];
      const cacheRemovedCalls: string[] = [];
      const { broker, mgr: manager, botSync } = makeRealHarness(tmpDir, {
        brokerUpstream: "http://daemon-bot-sync.test",
        mgrExtra: { runnerKey: "crk_live" },
        onBotCacheRemoved: (id) => cacheRemovedCalls.push(id),
        sessionFactory: () => {
          const s = fakeSession({ immediateStart: true, closeOnStop: true });
          sessions.push(s);
          return s as unknown as DaemonAgentSession;
        },
      });

      // Seed bot_x as a live running session in AgentProcessManager.
      stubBotsFetch([makeBot("bot_x")], "crk_live");
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_x");
      bootBot(manager, "bot_x", { launchId: "l_old", msgId: "m1", text: "wake" });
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
      stubBotsFetch([updatedBot], "crk_fresh");
      await botSync.refreshBotCache();
      await botSync.enrollAgent("bot_idle_stale");

      // 3a. clones/daemon-runtime openSession + resolveMainAgent reuse shouldKeepExistingRuntimeConfig
      //     (equal-rev custom provider, omitted-rev stale drop, and deliverLocalPromptToMain hasLiveSession).
      const openedConfigs: Array<{ runtime: string; hasCustomProvider: boolean }> = [];
      const deliverLocalSpy = vi.fn(async () => true);
      const localClones = makeTestLocalClones(tmpDir, broker, manager, botSync, {
        daemonSessionFactory: async ({ runtimeConfig }) => {
          openedConfigs.push({
            runtime: runtimeConfig.runtime,
            hasCustomProvider: runtimeConfig.provider?.kind === "custom",
          });
          return fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession;
        },
        deliverLocalMessage: deliverLocalSpy,
      });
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
      const eqBot = makeBot("bot_eq_custom", {
        runtime: "claude",
        modelName: null,
        runtimeConfigRevision: 1,
      });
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
      stubBotsFetch([updatedBot, eqBot, omitBot], "crk_fresh");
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
      const deliverIm = makeImDeliverer(tmpDir, manager, botSync);
      await deliverIm("bot_idle_stale", "[IM] fresh");
      expect(manager.agentRuntimeConfig("bot_idle_stale")?.runtime).toBe("codex");
      await manager.stop("bot_idle_stale");
      manager.forgetAgent("bot_idle_stale");

      // 3c. daemon-recovery deliverLocalMessage checks hasLiveSession and calls ensureBotRuntime when missing.
      manager.register("bot_rec_stale", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
        launchId: "l_rec_stale",
      });
      emitBotAdded(botSync, "bot_rec_stale", "RecStale");
      const recBot = makeCodexBot("bot_rec_stale", 2);
      stubBotsFetch([recBot], "crk_rec");
      const recovery = makeTestRecovery(botSync, manager);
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
      const hibBot = makeCodexBot("bot_hib_custom", 2);
      stubBotsFetch([hibBot], "crk_hib");
      await botSync.refreshBotCache();
      await expect(deliverIm("bot_hib_custom", "[IM] keep custom")).resolves.toBeUndefined();
      expect(manager.agentRuntimeConfig("bot_hib_custom")?.provider).toEqual({
        kind: "custom",
        apiUrl: "https://custom.invalid",
        apiKey: "k1",
      });

      // 3e. forgetAgent refuses while an async sessionFactory spawn is still pending.
      const pendingSpawnGate = makeDeferred<DaemonAgentSession>();
      const pendingMgr = makeRealManager(tmpDir, broker, () => pendingSpawnGate.promise, { runnerKey: "crk_live" });
      bootBot(pendingMgr, "bot_spawning", { launchId: "l_spawning", msgId: "sp_1", text: "wake" });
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
      const recWithDisk = makeTestRecovery(botSync, manager, { daemonDir: recDir });
      await waitLive(manager, "bot_hib_custom");
      expect(
        await recWithDisk.deliverLocalMessage("bot_hib_custom", { id: "it_1", text: "rec" }, "interrupted_turn"),
      ).toBe(false);
      stubBotsFetch([hibBot, recBot], "crk_exp");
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
      const sameRevImBot = makeCodexBot("bot_same_rev_im");
      const sameRevRecBot = makeCodexBot("bot_same_rev_rec");
      stubBotsFetch([sameRevImBot, sameRevRecBot], "crk_same");
      await botSync.refreshBotCache();
      await expect(deliverIm("bot_same_rev_im", "[IM] same rev switch")).resolves.toBeUndefined();
      expect(manager.agentRuntimeConfig("bot_same_rev_im")?.runtime).toBe("codex");
      expect(await recovery.deliverLocalMessage("bot_same_rev_rec", { id: "sr_1", text: "wake" })).toBe(true);
      expect(manager.agentRuntimeConfig("bot_same_rev_rec")?.runtime).toBe("codex");

      // 3h. Remove -> immediate re-add before live stopWork settles clears state/activeSpawnState synchronously:
      //     (a) zero zombie status:"running" or old sessionId, (b) updateRuntimeConfig returns "saved_for_start",
      //     (c) old stop settling never strips the re-added bot's unread wake.
      const slowStopGate = makeDeferred<void>();
      const slowStopSession = makeSlowStopSession(slowStopGate);
      const newWakeGate = makeDeferred<DaemonAgentSession>();
      const droppedLaunchIds: string[] = [];
      let spawnTurn = 0;
      const { mgr: readdMgr, botSync: readdSync } = makeRealHarness(tmpDir, {
        mgrExtra: {
          runnerKey: "crk_readd",
          onUnreadDropped: (_agentId, launchId) => { if (launchId) droppedLaunchIds.push(launchId); },
        },
        sessionFactory: () => {
          spawnTurn += 1;
          return spawnTurn === 1 ? (slowStopSession as unknown as DaemonAgentSession) : newWakeGate.promise;
        },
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
      await waitLive(readdMgr, "bot_readd_live");

      // Remove while live -> state.agents, activeSpawnState, and pre-removal config cleared synchronously.
      emitBotRemoved(readdSync, "bot_readd_live");
      expect(readdMgr.snapshot().agents.bot_readd_live).toBeUndefined();
      expect(readdMgr.agentRuntimeConfig("bot_readd_live")).toBeNull();
      expect(readdMgr.hasLiveSession("bot_readd_live")).toBe(false);

      // Immediately re-add and push runtime_config_update before old stopWork resolves -> "saved_for_start".
      emitBotAdded(readdSync, "bot_readd_live", "ReaddedLive");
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
      await fireRequestedExit(slowStopSession);
      await Promise.resolve();
      await Promise.resolve();
      expect(readdMgr.agentRuntimeConfig("bot_readd_live")?.runtime).toBe("codex");
      expect(readdMgr.snapshot().agents.bot_readd_live?.status).toBe("starting");
      expect(droppedLaunchIds).not.toContain("new_unread_1");

      // 3i. Local/IM delivery while bot is status:"starting" delivers directly without forgetAgent/register,
      //     preventing Conflicting runtime config throws and launchId overwrite.
      const startGate = makeDeferred<DaemonAgentSession>();
      const startMgr = makeRealManager(tmpDir, broker, () => startGate.promise, { runnerKey: "crk_start" });
      bootBot(startMgr, "bot_starting_im", { launchId: "l_orig_start", msgId: "boot_1", text: "boot" });
      expect(startMgr.snapshot().agents.bot_starting_im?.status).toBe("starting");
      expect(startMgr.hasLiveSession("bot_starting_im")).toBe(false);

      stubBotsFetch([makeCodexBot("bot_starting_im")], "crk_start");
      await botSync.refreshBotCache();

      const deliverStartIm = makeImDeliverer(tmpDir, startMgr, botSync);
      await expect(deliverStartIm("bot_starting_im", "[IM] while starting")).resolves.toBeUndefined();

      const startRecovery = makeTestRecovery(botSync, startMgr);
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
    }),
  );

  it(
    "A2-P1-3 R3: clearAgentConfig aborts active turn, emits idle/locallyStopped, and honors saved_for_start",
    () => withTmpDir("alook-p1-3-r3-", async (tmpDir) => {
      // 1. P1-1 + P1-2: clearAgentConfig synchronously aborts active turn with requested_stop BEFORE stop() settles,
      //    fires onAgentActivity("idle") + onAgentLocallyStopped("stop") synchronously, clears handshakeTimer,
      //    and late exit after re-add does not clobber the new bot's active turn.
      const slowStopGate = makeDeferred<void>();
      const slowStopSession = makeSlowStopSession(slowStopGate, {
        establish: true,
        emitOnImmediateStart: true,
      });
      const nextSession = fakeSession({
        immediateStart: true,
        establish: true,
        emitOnImmediateStart: true,
        closeOnStop: true,
      });
      const handshakeSession = fakeSession({ immediateStart: true, establish: false, closeOnStop: true });

      const traces: ManagerTraceRecord[] = [];
      const activities: Array<{ agentId: string; state: AgentActivityState }> = [];
      const locallyStopped: Array<{ agentId: string; reason: string }> = [];
      const auditScopes: string[] = [];
      let abortBotSpawns = 0;

      const { broker, mgr, botSync } = makeRealHarness(tmpDir, {
        mgrExtra: {
          handshakeTimeoutMs: 40,
          runnerKey: "crk_r3",
          onFsmTransition: (rec) => traces.push(rec),
          onAgentActivity: (info) => activities.push(info),
          onAgentLocallyStopped: (info) => locallyStopped.push(info),
          onBotAuditEvent: (_agentId, evt) => {
            if (evt.kind === "error") auditScopes.push(evt.payload.scope);
          },
        },
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_handshake") return handshakeSession as unknown as DaemonAgentSession;
          abortBotSpawns += 1;
          return (abortBotSpawns === 1 ? slowStopSession : nextSession) as unknown as DaemonAgentSession;
        },
      });

      bootBot(mgr, "bot_sync_abort", { launchId: "l_abort_1", msgId: "m_abort_1", text: "work" });
      await vi.waitFor(() =>
        expect(traces.some((t) => t.recordKind === "turn_span" && t.event === "turn_begin")).toBe(true),
      );
      await vi.waitFor(() =>
        expect(activities.some((a) => a.agentId === "bot_sync_abort" && a.state === "running")).toBe(true),
      );
      const firstBegin = traces.find((t) => t.recordKind === "turn_span" && t.event === "turn_begin");

      // bot:removed triggers stopAgent(..., { clearAgentConfig: true }) — verify synchronous abort & cleanup.
      emitBotRemoved(botSync, "bot_sync_abort");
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
      emitBotAdded(botSync, "bot_sync_abort", "ReaddedAbort");
      bootBot(mgr, "bot_sync_abort", {
        runtime: "codex",
        launchId: "l_abort_2",
        msgId: "m_abort_2",
        text: "new work",
      });
      await vi.waitFor(() =>
        expect(
          traces.filter(
            (t) => t.recordKind === "turn_span" && t.event === "turn_begin" && t.agentId === "bot_sync_abort",
          ),
        ).toHaveLength(2),
      );
      slowStopGate.resolve();
      await fireRequestedExit(slowStopSession);
      await Promise.resolve();
      await Promise.resolve();
      expect(
        traces.filter(
          (t) => t.recordKind === "turn_span" && t.event === "turn_abort" && t.agentId === "bot_sync_abort",
        ),
      ).toHaveLength(1);
      expect(mgr.snapshot().agents.bot_sync_abort?.turnActive).toBe(true);

      // Pre-handshake bot removed clears handshakeTimer synchronously (no handshake_timeout audit fires).
      bootBot(mgr, "bot_handshake", { launchId: "l_hs", msgId: "m_hs", text: "boot" });
      await waitLive(mgr, "bot_handshake");
      emitBotRemoved(botSync, "bot_handshake");
      await waitMs(60);
      expect(auditScopes).not.toContain("handshake_timeout");

      // 2. P1-3: saved_for_start on unregistered bots is honored by clone openSession/resolveMainAgent,
      //    preserved by IM delivery when matching, and replaced cleanly via forgetAgent when differing.
      const sfsKeepBot = makeBot("bot_sfs_keep", {
        runtime: "claude",
        modelName: null,
        runtimeConfigRevision: 1,
      });
      const sfsReplaceBot = makeCodexBot("bot_sfs_replace");
      const sfsRecBot = makeCodexBot("bot_sfs_rec");
      stubBotsFetch([sfsKeepBot, sfsReplaceBot, sfsRecBot], "crk_sfs");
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
      for (const id of ["bot_sfs_replace", "bot_sfs_rec"]) {
        expect(
          await mgr.updateRuntimeConfig(id, makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 })),
        ).toBe("saved_for_start");
      }
      expect(mgr.snapshot().agents.bot_sfs_keep).toBeUndefined();
      expect(mgr.snapshot().agents.bot_sfs_replace).toBeUndefined();
      expect(mgr.snapshot().agents.bot_sfs_rec).toBeUndefined();

      const openedConfigs: Array<{ runtime: string; modeKind: string; revision?: number }> = [];
      const localClones = makeTestLocalClones(tmpDir, broker, mgr, botSync, {
        daemonSessionFactory: async ({ runtimeConfig }) => {
          openedConfigs.push({
            runtime: runtimeConfig.runtime,
            modeKind: runtimeConfig.mode.kind,
            revision: runtimeConfig.runtimeConfigRevision,
          });
          return fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession;
        },
      });
      await localClones.runtime.createClone("bot_sfs_keep", "Honor saved_for_start before main wake");
      expect(openedConfigs).toEqual([{ runtime: "codex", modeKind: "fast", revision: 2 }]);
      await localClones.runtime.closeAll();

      const deliverIm = makeImDeliverer(tmpDir, mgr, botSync);
      await expect(deliverIm("bot_sfs_keep", "[IM] keep sfs")).resolves.toBeUndefined();
      expect(mgr.agentRuntimeConfig("bot_sfs_keep")).toMatchObject({
        runtime: "codex",
        mode: { kind: "fast" },
        runtimeConfigRevision: 2,
      });
      await expect(deliverIm("bot_sfs_replace", "[IM] replace sfs")).resolves.toBeUndefined();
      expect(mgr.agentRuntimeConfig("bot_sfs_replace")?.runtime).toBe("codex");

      const recovery = makeTestRecovery(botSync, mgr);
      expect(await recovery.deliverLocalMessage("bot_sfs_rec", { id: "sfs_rec_1", text: "wake" })).toBe(true);
      expect(mgr.agentRuntimeConfig("bot_sfs_rec")?.runtime).toBe("codex");

      await mgr.stopAll();
    }),
  );

  it(
    "A2-P2-1: bot:updated bumps mutation epoch, preserves live fields over stale snapshot, and hydrates runtime",
    async () => {
    const h = makeBotSyncHarness();
    const snapGate = makeDeferred<Response>();
    let fetchCount = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      fetchCount += 1;
      if (fetchCount === 1) return snapGate.promise;
      return Promise.resolve(botsRes([
        makeBot("bot_upd_new", {
          name: "UpdatedWithoutPrev",
          runtime: "codex",
          modelName: "gpt-5",
          runtimeConfigRevision: 4,
        }),
      ]));
    }));

    // 1. In-flight snapshot has stale name/description while live bot:updated changes them.
    const refreshPromise = h.botSync.refreshBotCache();
    await Promise.resolve();
    emitBotUpdated(h.botSync, "bot_upd", {
      name: "LiveFreshName",
      discriminator: "9999",
      description: "LiveFreshDesc",
      ownerName: "LiveOwner",
      ownerDiscriminator: "1234",
    });
    snapGate.resolve(botsRes([
      makeBot("bot_upd", {
        name: "StaleSnapshotName",
        description: "StaleSnapshotDesc",
        runtime: "claude",
        modelName: "claude-opus-4-6",
        runtimeConfigRevision: 2,
      }),
    ]));
    await refreshPromise;

    const merged = h.botSync.getBot("bot_upd");
    expect(merged?.name).toBe("LiveFreshName");
    expect(merged?.discriminator).toBe("9999");
    expect(merged?.description).toBe("LiveFreshDesc");
    expect(merged?.ownerName).toBe("LiveOwner");
    expect(merged?.runtime).toBe("claude");

    // 2. bot:updated when prev?.runtime is missing triggers hydrateAddedBot and populates runtime.
    emitBotUpdated(h.botSync, "bot_upd_new", {
      name: "UpdatedWithoutPrev",
      discriminator: "0001",
    });
    await vi.waitFor(() => expect(h.botSync.getBot("bot_upd_new")?.runtime).toBe("codex"));
    expect(h.botSync.getBot("bot_upd_new")?.modelName).toBe("gpt-5");

    // 3. Subsequent bot:updated preserves prev.runtimeConfigRevision when runtime is already present.
    emitBotUpdated(h.botSync, "bot_upd_new", {
      name: "UpdatedAgain",
      discriminator: "0002",
    });
    expect(h.botSync.getBot("bot_upd_new")?.runtimeConfigRevision).toBe(4);
    expect(h.botSync.getBot("bot_upd_new")?.name).toBe("UpdatedAgain");

    // 4. Stale lower-revision HTTP snapshot does NOT overwrite a fresher liveEntry runtimeConfigRevision.
    const staleRevGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => staleRevGate.promise));
    const staleRefresh = h.botSync.refreshBotCache();
    await Promise.resolve();
    emitBotUpdated(h.botSync, "bot_upd_new", {
      name: "LiveRev4Name",
      discriminator: "0003",
    });
    staleRevGate.resolve(botsRes([
      makeBot("bot_upd_new", {
        name: "OldRev1Name",
        runtime: "claude",
        modelName: "claude-sonnet-4-6",
        runtimeConfigRevision: 1,
      }),
    ]));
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
    const botSync = makeBotSync({
      stopSignal: abort.signal,
      isStopping: () => stopping,
      getBroker: () => ({ updateRunnerKey }) as unknown as CredentialBroker,
      getLocalClones: () => ({
        runtime: {
          loadedCloneAgentIds: () => [],
          drainPendingOwnerDmDeletes,
        },
      }) as unknown as DaemonLocalClonesRuntime,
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
    enrollGate.resolve(jsonRes({ runnerKey: "crk_late" }));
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

  it("A2 R4 P1-1: forgetAgent refuses in-flight superseded spawn owner and delete awaits pendingFactory", () =>
    withTmpDir("alook-r4-p1-1-", async (tmpDir) => {
      const locallyStopped: Array<{ agentId: string; reason: string }> = [];
      const supersededSpawnGate = makeDeferred<DaemonAgentSession>();
      const lateStopGate = makeDeferred<void>();
      const lateSession = makeSlowStopSession(lateStopGate, { fireExitOnStop: true });

      const { mgr, botSync, removedDirs } = makeRealHarness(tmpDir, {
        trackDirRemovals: true,
        mgrExtra: { runnerKey: "crk_r4", onAgentLocallyStopped: (info) => locallyStopped.push(info) },
        sessionFactory: () => supersededSpawnGate.promise,
      });

      bootBot(mgr, "bot_sup_spawn", { launchId: "l_sup", msgId: "m_sup", text: "boot" });
      mgr.markResetting("bot_sup_spawn");
      expect(mgr.forgetAgent("bot_sup_spawn")).toBe(false);

      emitBotRemoved(botSync, "bot_sup_spawn", "deleted");
      await waitMs(15);
      expect(removedDirs).not.toContain("bot_sup_spawn");
      expect(locallyStopped).toContainEqual({ agentId: "bot_sup_spawn", reason: "stop" });

      supersededSpawnGate.resolve(lateSession as unknown as DaemonAgentSession);
      await waitMs(15);
      expect(removedDirs).not.toContain("bot_sup_spawn");
      lateStopGate.resolve();
      await vi.waitFor(() => expect(removedDirs).toContain("bot_sup_spawn"));
      await mgr.stopAll();
    }),
  );

  it("A2 R4 P1-2: clearAgentConfig awaits lifecycle.done on already_stopping and propagates failure", () =>
    withTmpDir("alook-r4-p1-2-", async (tmpDir) => {
      const alreadyStoppingOk = makeControlledSession({ establish: true, stopResult: { status: "already_stopping" } });
      const alreadyStoppingFail = makeControlledSession({
        establish: true,
        stopResult: { status: "already_stopping" },
        failCleanupError: "proc cleanup failed",
      });
      const alreadyStoppingCatch = makeControlledSession({
        establish: true,
        stopResult: { status: "already_stopping" },
        failCleanupError: "non-throw cleanup failed",
      });

      const { mgr, botSync, removedDirs } = makeRealHarness(tmpDir, {
        trackDirRemovals: true,
        mgrExtra: { runnerKey: "crk_r4" },
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_as_ok") return alreadyStoppingOk as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_as_fail") return alreadyStoppingFail as unknown as DaemonAgentSession;
          return alreadyStoppingCatch as unknown as DaemonAgentSession;
        },
      });

      // 1. Delete waits for already_stopping session to finish closing before removing dir.
      bootBot(mgr, "bot_as_ok");
      await waitLive(mgr, "bot_as_ok");
      await expectDeleteOnExit(botSync, removedDirs, "bot_as_ok", alreadyStoppingOk, true);

      // 2. Delete with throwOnStopFailure propagates cleanup failure and skips dir removal.
      bootBot(mgr, "bot_as_fail");
      await waitLive(mgr, "bot_as_fail");
      await expectDeleteOnExit(botSync, removedDirs, "bot_as_fail", alreadyStoppingFail, false);

      // 3. Non-throwing clearAgentConfig awaits already_stopping done and swallows rejection.
      bootBot(mgr, "bot_as_catch");
      await waitLive(mgr, "bot_as_catch");
      let catchSettled = false;
      const catchStop = mgr.stop("bot_as_catch", { clearAgentConfig: true }).then(() => {
        catchSettled = true;
      });
      await waitMs(15);
      expect(catchSettled).toBe(false);
      await fireRequestedExit(alreadyStoppingCatch);
      await expect(catchStop).resolves.toBeUndefined();
      expect(catchSettled).toBe(true);
      await mgr.stopAll();
    }),
  );

  it("A2 R4 P2: pickManagerRuntimeConfig honors saved_for_start when botMeta lacks runtime yet", () =>
    withTmpDir("alook-r4-p2-", async (tmpDir) => {
      const { broker, mgr, botSync } = makeRealHarness(tmpDir, {
        mgrExtra: { runnerKey: "crk_r4" },
        sessionFactory: () =>
          fakeSession({ immediateStart: true, closeOnStop: true }) as unknown as DaemonAgentSession,
      });

      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) return jsonRes({ runnerKey: "crk_sfs_norun" });
        return botsRes([], undefined, 503);
      }));
      emitBotAdded(botSync, "bot_sfs_norun", "NoRuntimeYet");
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
      const localClones = makeTestLocalClones(tmpDir, broker, mgr, botSync, {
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
      });
      await localClones.runtime.createClone("bot_sfs_norun", "Honor saved_for_start before runtime hydration");
      expect(openedConfigs).toEqual([{ runtime: "codex", modeKind: "fast", revision: 1 }]);

      // P2-2 negative: when ensureBotRuntime throws 503 and NO saved_for_start exists, openSession rethrows.
      emitBotAdded(botSync, "bot_no_sfs_503", "NoSfs503", "0002");
      await botSync.enrollAgent("bot_no_sfs_503");
      await expect(
        localClones.runtime.createClone("bot_no_sfs_503", "Rethrow 503 without saved_for_start"),
      ).rejects.toThrow(/503/);

      // If botMeta vanishes before openSession completes, pickManagerRuntimeConfig returns null (no stale reuse).
      const localClonesMissing = makeTestLocalClones(path.join(tmpDir, "missing-meta"), broker, mgr, botSync, {
        workdirFor: () => tmpDir,
        getBot: (id) => (hideBotMetaDuringOpen ? undefined : botSync.getBot(id)),
        ensureBotRuntime: async () => { hideBotMetaDuringOpen = true; },
      });
      await expect(
        localClonesMissing.runtime.createClone("bot_sfs_norun", "Removed mid-hydration"),
      ).rejects.toThrow("runtime unavailable");

      // IM delivery for an inactive bot whose runtime stays absent throws missingRuntimeError cleanly.
      stubBotsFetch([{
        id: "bot_im_norun",
        name: "ImNoRun",
        discriminator: "0003",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
      }], "crk_im_norun");
      const deliverImNoRun = makeImDeliverer(path.join(tmpDir, "im-norun"), mgr, botSync);
      await expect(deliverImNoRun("bot_im_norun", "[IM] no runtime")).rejects.toThrow(
        "runtime unavailable for external IM delivery",
      );

      await localClones.runtime.closeAll();
      await localClonesMissing.runtime.closeAll();
      await mgr.stopAll();
    }),
  );

  it("A2 R5 P1-1: clearAgentConfig awaits lifecycle.done on accepted and falls back to owner.session", () =>
    withTmpDir("alook-r5-p1-1-", async (tmpDir) => {
      const traces: ManagerTraceRecord[] = [];
      const accOk = makeControlledSession({
        establish: true,
        stopResult: { status: "accepted", requestId: "stop_acc_ok" },
      });
      const accFail = makeControlledSession({
        establish: true,
        stopResult: { status: "accepted", requestId: "stop_acc_fail" },
        failCleanupError: "accepted cleanup failed",
      });
      const failNonThrow = makeControlledSession({
        establish: true,
        stopResult: { status: "failed", error: new Error("non-throw stop fail") },
      });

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

      const { mgr, botSync, removedDirs } = makeRealHarness(tmpDir, {
        trackDirRemovals: true,
        mgrExtra: { runnerKey: "crk_r5", onFsmTransition: (rec) => traces.push(rec) },
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_acc_ok") return accOk as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_acc_fail") return accFail as unknown as DaemonAgentSession;
          if (ctx.agentId === "bot_fail_nt") return failNonThrow as unknown as DaemonAgentSession;
          return priorSession as unknown as DaemonAgentSession;
        },
      });

      // 1a. "accepted" receipt waits for lifecycle.done before removing managed bot directory.
      bootBot(mgr, "bot_acc_ok");
      await waitLive(mgr, "bot_acc_ok");
      await expectDeleteOnExit(botSync, removedDirs, "bot_acc_ok", accOk, true);

      // 1b. "accepted" receipt with cleanup failure rejects under throwOnStopFailure and skips dir delete.
      bootBot(mgr, "bot_acc_fail");
      await waitLive(mgr, "bot_acc_fail");
      await expectDeleteOnExit(botSync, removedDirs, "bot_acc_fail", accFail, false);

      // 1c. "failed" receipt without throwOnStopFailure returns cleanly without throwing.
      bootBot(mgr, "bot_fail_nt");
      await waitLive(mgr, "bot_fail_nt");
      await expect(mgr.stop("bot_fail_nt", { clearAgentConfig: true })).resolves.toBeUndefined();
      await fireRequestedExit(failNonThrow);

      // 1d. Prior stop() already deleted host.sessions while capturedOwner.session is still closing:
      //     clearAgentConfig falls back to capturedOwner.session, aborts activeSpan, and awaits done.
      bootBot(mgr, "bot_prior_stop", { launchId: "l_prior", msgId: "m_prior" });
      await waitLive(mgr, "bot_prior_stop");
      await priorSession.fire("runtime_event", { kind: "turn_end" });
      await mgr.stop("bot_prior_stop");
      expect(mgr.hasLiveSession("bot_prior_stop")).toBe(false);

      emitBotRemoved(botSync, "bot_prior_stop", "deleted");
      await waitMs(15);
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
      await fireRequestedExit(priorSession);
      await vi.waitFor(() => expect(removedDirs).toContain("bot_prior_stop"));

      await mgr.stopAll();
    }),
  );

  it("A2 R5 P1-2: late-attaching superseded spawn awaits lifecycle.done and honors throwOnStopFailure", () =>
    withTmpDir("alook-r5-p1-2-", async (tmpDir) => {
      const gateOk = makeDeferred<DaemonAgentSession>();
      const lateOk = makeControlledSession({ stopResult: { status: "accepted", requestId: "late_ok" } });
      const gateFail = makeDeferred<DaemonAgentSession>();
      const lateFail = makeControlledSession({
        stopResult: { status: "accepted", requestId: "late_fail" },
        failCleanupError: "late done cleanup fail",
      });
      const gateNonThrow = makeDeferred<DaemonAgentSession>();
      const lateNonThrow = makeControlledSession({
        stopResult: { status: "failed", error: new Error("late shutdown failed") },
      });

      const { mgr, botSync, removedDirs } = makeRealHarness(tmpDir, {
        trackDirRemovals: true,
        mgrExtra: { runnerKey: "crk_r5p2" },
        sessionFactory: ({ ctx }) => {
          if (ctx.agentId === "bot_late_ok") return gateOk.promise;
          if (ctx.agentId === "bot_late_fail") return gateFail.promise;
          return gateNonThrow.promise;
        },
      });

      // 2a. Delete waits for late-attaching superseded session's lifecycle.done, not just stop() receipt.
      bootBot(mgr, "bot_late_ok", { text: "boot" });
      emitBotRemoved(botSync, "bot_late_ok", "deleted");
      gateOk.resolve(lateOk as unknown as DaemonAgentSession);
      await waitMs(15);
      expect(removedDirs).not.toContain("bot_late_ok");
      await fireRequestedExit(lateOk);
      await vi.waitFor(() => expect(removedDirs).toContain("bot_late_ok"));

      // 2b. Late-attaching superseded session cleanup failure propagates under throwOnStopFailure:true.
      bootBot(mgr, "bot_late_fail", { text: "boot" });
      emitBotRemoved(botSync, "bot_late_fail", "deleted");
      gateFail.resolve(lateFail as unknown as DaemonAgentSession);
      await waitMs(15);
      await fireRequestedExit(lateFail);
      await waitMs(20);
      expect(removedDirs).not.toContain("bot_late_fail");

      // 2c. Non-throwing stopAgent({ awaitPendingSpawn: true, clearAgentConfig: true }) swallows rejection.
      bootBot(mgr, "bot_late_nt", { text: "boot" });
      const stopNonThrow = mgr.stop("bot_late_nt", { awaitPendingSpawn: true, clearAgentConfig: true });
      gateNonThrow.resolve(lateNonThrow as unknown as DaemonAgentSession);
      await expect(stopNonThrow).resolves.toBeUndefined();
      await fireRequestedExit(lateNonThrow);

      await mgr.stopAll();
    }),
  );

  it("A2 R6 P1-1: clearAgentConfig stops detached pending spawns and superseded lifecycles", () =>
    withTmpDir("alook-r6-p1-1-", async (tmpDir) => {
      // Trace A: prior stop() during pending spawn detaches activeSpawnState, then bot:removed(deleted) arrives.
      const gateDetOk = makeDeferred<DaemonAgentSession>();
      const detOkSession = makeControlledSession({ stopResult: { status: "accepted", requestId: "det_ok" } });
      const gateDetFail = makeDeferred<DaemonAgentSession>();
      const detFailSession = makeControlledSession({
        stopResult: { status: "accepted", requestId: "det_fail" },
        failCleanupError: "detached spawn cleanup failed",
      });

      // Trace B: superseded lifecycle still closing in host.sessionLifecycles while a replacement session runs.
      const supOldOk = makeControlledSession({
        establish: true,
        stopResult: { status: "accepted", requestId: "sup_old_ok" },
      });
      const supNewOk = fakeSession({ immediateStart: true, establish: true, closeOnStop: true });
      const supOldFail = makeControlledSession({
        establish: true,
        stopResult: { status: "accepted", requestId: "sup_old_fail" },
        failCleanupError: "superseded lifecycle cleanup failed",
      });
      const supNewFail = fakeSession({ immediateStart: true, establish: true, closeOnStop: true });

      const spawnCounts = new Map<string, number>();
      const { mgr, botSync, removedDirs } = makeRealHarness(tmpDir, {
        trackDirRemovals: true,
        mgrExtra: { runnerKey: "crk_r6" },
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
      });

      // Trace A1: prior stop() without awaitPendingSpawn, then bot:removed(deleted) awaits detached pending spawn.
      bootBot(mgr, "bot_det_ok", { text: "boot" });
      await mgr.stop("bot_det_ok");
      emitBotRemoved(botSync, "bot_det_ok", "deleted");
      await waitMs(15);
      expect(removedDirs).not.toContain("bot_det_ok");
      gateDetOk.resolve(detOkSession as unknown as DaemonAgentSession);
      await waitMs(15);
      expect(removedDirs).not.toContain("bot_det_ok");
      await fireRequestedExit(detOkSession);
      await vi.waitFor(() => expect(removedDirs).toContain("bot_det_ok"));

      // Trace A2: detached pending spawn cleanup failure propagates under throwOnStopFailure and skips dir delete.
      bootBot(mgr, "bot_det_fail", { text: "boot" });
      await mgr.stop("bot_det_fail");
      emitBotRemoved(botSync, "bot_det_fail", "deleted");
      gateDetFail.resolve(detFailSession as unknown as DaemonAgentSession);
      await waitMs(15);
      await fireRequestedExit(detFailSession);
      await waitMs(20);
      expect(removedDirs).not.toContain("bot_det_fail");

      // Trace B1: superseded lifecycle still closing while replacement session runs -> delete waits for BOTH.
      bootBot(mgr, "bot_sup_lc_ok", { launchId: "l_sup_lc_1", msgId: "m_sup_lc_1", text: "old" });
      await waitLive(mgr, "bot_sup_lc_ok");
      void mgr.stop("bot_sup_lc_ok", { clearAgentConfig: true });
      bootBot(mgr, "bot_sup_lc_ok", {
        runtime: "codex",
        rev: 2,
        launchId: "l_sup_lc_2",
        msgId: "m_sup_lc_2",
        text: "new",
      });
      await waitLive(mgr, "bot_sup_lc_ok");
      await expectDeleteOnExit(botSync, removedDirs, "bot_sup_lc_ok", supOldOk, true);

      // Trace B2: superseded lifecycle cleanup failure propagates and skips dir delete even when new session exits ok.
      bootBot(mgr, "bot_sup_lc_fail", { launchId: "l_sup_f_1", msgId: "m_sup_f_1", text: "old" });
      await waitLive(mgr, "bot_sup_lc_fail");
      void mgr.stop("bot_sup_lc_fail", { clearAgentConfig: true });
      bootBot(mgr, "bot_sup_lc_fail", {
        runtime: "codex",
        rev: 2,
        launchId: "l_sup_f_2",
        msgId: "m_sup_f_2",
        text: "new",
      });
      await waitLive(mgr, "bot_sup_lc_fail");
      emitBotRemoved(botSync, "bot_sup_lc_fail", "deleted");
      await waitMs(15);
      await fireRequestedExit(supOldFail);
      await waitMs(20);
      expect(removedDirs).not.toContain("bot_sup_lc_fail");

      await mgr.stopAll();
    }),
  );

  it(
    "A2 R6 P2-1: live IM skips 503 hydration, inactive IM/recovery fallback saved_for_start, higher-rev upgrade",
    () => withTmpDir("alook-r6-p2-1-", async (tmpDir) => {
      const stoppingSession = makeControlledSession({
        establish: true,
        stopResult: { status: "accepted", requestId: "stop_rev" },
      });
      const { mgr, botSync } = makeRealHarness(tmpDir, {
        mgrExtra: { runnerKey: "crk_r6p2" },
        sessionFactory: ({ ctx }) => (
          ctx.agentId === "bot_stopping_rev"
            ? (stoppingSession as unknown as DaemonAgentSession)
            : (fakeSession({
                immediateStart: true,
                establish: true,
                closeOnStop: true,
              }) as unknown as DaemonAgentSession)
        ),
      });
      let myBotsFetches = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) return jsonRes({ runnerKey: "crk_r6p2" });
        myBotsFetches += 1;
        return new Response("down", { status: 503 });
      }));
      const deliverIm = makeImDeliverer(path.join(tmpDir, "im"), mgr, botSync);
      const recovery = makeTestRecovery(botSync, mgr);

      // 1. Live bot IM delivery skips ensureBotRuntime completely even when botMeta.runtime is absent and /bots is 503.
      emitBotAdded(botSync, "bot_im_live_503", "Live503");
      await botSync.enrollAgent("bot_im_live_503");
      bootBot(mgr, "bot_im_live_503", { launchId: "l_live_503", msgId: "m_live_boot", text: "boot" });
      await waitLive(mgr, "bot_im_live_503");
      const fetchesBeforeLiveIm = myBotsFetches;
      await expect(deliverIm("bot_im_live_503", "[IM] live during 503")).resolves.toBeUndefined();
      expect(myBotsFetches).toBe(fetchesBeforeLiveIm);

      // 2. Inactive IM & recovery fall back to saved_for_start when ensureBotRuntime throws 503.
      for (const id of ["bot_im_sfs_503", "bot_rec_sfs_503", "bot_nosfs_503"]) {
        emitBotAdded(botSync, id, id, "0002");
        await botSync.enrollAgent(id);
      }
      for (const id of ["bot_im_sfs_503", "bot_rec_sfs_503"]) {
        expect(
          await mgr.updateRuntimeConfig(id, makeRuntimeConfig({ runtime: "codex", runtimeConfigRevision: 1 })),
        ).toBe("saved_for_start");
      }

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
      bootBot(mgr, "bot_stopping_rev", { launchId: "l_stop_rev1", msgId: "m_stop_rev1" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_stopping_rev?.status).toBe("running"));
      await mgr.stop("bot_stopping_rev");
      expect(mgr.hasLiveSession("bot_stopping_rev")).toBe(false);
      expect(mgr.forgetAgent("bot_stopping_rev")).toBe(false);

      expect(
        registerInactiveBotForDelivery(
          mgr,
          "bot_stopping_rev",
          makeCodexBot("bot_stopping_rev", 2),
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
          makeCodexBot("bot_cfgless"),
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

      await fireRequestedExit(stoppingSession);
      await mgr.stopAll();
    }),
  );

  it(
    "A2 R6 P2-3: clearAgentConfig avoids double initialUnread drop and notifies inbox unreads without owner",
    () => withTmpDir("alook-r6-p2-3-", async (tmpDir) => {
      const droppedCalls: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
      const { mgr } = makeRealHarness(tmpDir, {
        mgrExtra: {
          runnerKey: "crk_r6p3",
          onUnreadDropped: (agentId, launchId, retryable) => {
            droppedCalls.push({ agentId, launchId, retryable });
          },
        },
        sessionFactory: () =>
          fakeSession({
            immediateStart: true,
            establish: true,
            emitOnImmediateStart: true,
            closeOnStop: true,
          }) as unknown as DaemonAgentSession,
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
    }),
  );

  it(
    "P2-3 & P1-A & P1-C: writeFence SSOT, stoppedBots clearing on IM wake, and onDeliverImEvent async fencing",
    async () => {
    const resumedBatches: Array<readonly string[]> = [];
    let modelSeenGen = 1;
    const botSync = createDaemonBotSync({
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      timeline: { pendingIdleResetEvents: () => [] } as unknown as ReturnType<typeof createTimelineRecorder>,
      isStopping: () => false,
      getBroker: () => null,
      getManager: () => null,
      getChannel: () => ({ modelSeenGeneration: () => modelSeenGen } as never),
      invalidateAgentUnreadBoundary: vi.fn(),
      onBotsReady: (botIds) => {
        resumedBatches.push([...botIds]);
      },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) {
        return jsonRes({ runnerKey: "crk_im_fence" });
      }
      return jsonRes({
        bots: [
          { id: "bot-stopped", name: "Stopped", discriminator: "0001", runtime: "claude" },
          { id: "bot-running", name: "Running", discriminator: "0002", runtime: "claude" },
        ],
      });
    }));

    await botSync.refreshBotCache();
    expect(resumedBatches).toEqual([["bot-stopped", "bot-running"]]);

    // 1. agent:stop -> refreshBotCache excludes bot-stopped from onBotsReady and requireNotStopped trips.
    botSync.markBotStopped("bot-stopped");
    await botSync.refreshBotCache();
    expect(resumedBatches).toEqual([
      ["bot-stopped", "bot-running"],
      ["bot-running"],
    ]);
    const stoppedFence = botSync.writeFence.capture("bot-stopped");
    expect(botSync.writeFence.check(stoppedFence, { requireNotStopped: true })).toBe("stopped");
    expect(botSync.writeFence.check(stoppedFence, { checkModelSeen: false })).toBe("ok");

    // 2. Clearing stoppedBots re-enables bot-stopped; modelSeenGen only fences when checkModelSeen=true.
    botSync.clearBotStopped("bot-stopped");
    modelSeenGen = 2;
    expect(botSync.writeFence.check(stoppedFence, { checkModelSeen: true })).toBe("stopped");
    expect(botSync.writeFence.check(stoppedFence, { checkModelSeen: false })).toBe("ok");
    modelSeenGen = 1;
    expect(botSync.writeFence.check(stoppedFence, { checkModelSeen: true })).toBe("ok");

    // 3. wasDeletedSince distinguishes deleted vs deactivated bot:removed.
    const preDeactivate = botSync.writeFence.capture("bot-running");
    botSync.handleBotFrame({ type: "bot:removed", botId: "bot-running" });
    expect(botSync.writeFence.check(preDeactivate, { requireCached: false })).toBe("removed");
    expect(botSync.writeFence.wasDeletedSince?.(preDeactivate)).toBe(false);
    const preDelete = botSync.writeFence.capture("bot-running");
    botSync.handleBotFrame({ type: "bot:removed", botId: "bot-running", reason: "deleted" });
    expect(botSync.writeFence.wasDeletedSince?.(preDelete)).toBe(true);
    await botSync.refreshBotCache();
    expect(resumedBatches[2]).toEqual(["bot-stopped", "bot-running"]);

    // 4. P1-A & P1-C: onDeliverImEvent clears stoppedBots on legitimate wake, returns cleanly on mid-await
    //    agent:stop, and throws not bound on mid-await bot:removed.
    const delivered: Array<{ botId: string; text: string }> = [];
    const fakeManager = {
      snapshot: () => ({ agents: {} }),
      hasLiveSession: () => false,
      register: vi.fn(),
      deliver: vi.fn((botId: string, msg: { text: string }) => {
        delivered.push({ botId, text: msg.text });
        return true;
      }),
    } as unknown as AgentProcessManager;
    const imMgr = createDaemonImConnectorManager({
      stateRootDir: "/tmp/alook-im-fence-test",
      serverUrl: "http://daemon-bot-sync.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: taggedStubLogger(),
      isStopping: () => false,
      getChannel: () => null,
      getManager: () => fakeManager,
      getRouter: () => null,
      getBotSync: () => botSync,
    });
    const deliverIm = (imMgr as unknown as {
      opts: { onDeliverImEvent: (botId: string, line: string) => Promise<void> };
    }).opts.onDeliverImEvent;

    // 4a. Stopped BEFORE IM arrives -> external IM is a legitimate wake, delivers & clears stoppedBots.
    botSync.markBotStopped("bot-stopped");
    await deliverIm("bot-stopped", "[IM] wake after stop");
    expect(delivered).toEqual([{ botId: "bot-stopped", text: "[IM] wake after stop" }]);
    const postImFence = botSync.writeFence.capture("bot-stopped");
    expect(botSync.writeFence.check(postImFence, { requireNotStopped: true })).toBe("ok");
    await botSync.refreshBotCache();
    expect(resumedBatches[3]).toEqual(["bot-stopped", "bot-running"]);

    // 4b. Mid-await agent:stop during enrollAgent -> rejects so IM/email connectors never advance cursor or mark dispatched.
    let releaseEnroll!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) {
        return await new Promise<Response>((resolve) => { releaseEnroll = resolve; });
      }
      return jsonRes({
        bots: [
          { id: "bot-stopped", name: "Stopped", discriminator: "0001", runtime: "claude" },
          { id: "bot-running", name: "Running", discriminator: "0002", runtime: "claude" },
        ],
      });
    }));
    const imStopP = deliverIm("bot-running", "[IM] raced by stop");
    await vi.waitFor(() => expect(releaseEnroll).toBeTypeOf("function"));
    botSync.markBotStopped("bot-running");
    releaseEnroll(jsonRes({ runnerKey: "crk_raced_stop" }));
    await expect(imStopP).rejects.toThrow(/stopped before IM delivery/);
    expect(delivered).toHaveLength(1);
    expect(
      botSync.writeFence.check(botSync.writeFence.capture("bot-running"), { requireNotStopped: true }),
    ).toBe("stopped");

    // 4c. Mid-await bot:removed during ensureBotRuntime -> throws not bound.
    let releaseBots!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(async () => await new Promise<Response>((resolve) => { releaseBots = resolve; })));
    emitBotAdded(botSync, "bot-rm-im", "RmIm", "0009");
    const imRmP = deliverIm("bot-rm-im", "[IM] raced by remove");
    await vi.waitFor(() => expect(releaseBots).toBeTypeOf("function"));
    botSync.handleBotFrame({ type: "bot:removed", botId: "bot-rm-im" });
    releaseBots(jsonRes({ bots: [{ id: "bot-rm-im", name: "RmIm", discriminator: "0009", runtime: "claude" }] }));
    await expect(imRmP).rejects.toThrow(/not bound to this machine/);
  });

  it("Round 12 P1-2 Path B: deliverLocalMessage & restoreLocalWork(marked_reconnect) never wake stopped bots", () =>
    withTmpDir("alook-r12-recovery-", async (tmpDir) => {
      const sessions: ReturnType<typeof fakeSession>[] = [];
      const { mgr, botSync } = makeRealHarness(tmpDir, {
        brokerUpstream: "http://daemon-recovery.test",
        mgrExtra: { runnerKey: "crk_rec" },
        sessionFactory: () => {
          const s = fakeSession({ immediateStart: true, closeOnStop: true });
          sessions.push(s);
          return s as unknown as DaemonAgentSession;
        },
      });
      stubBotsFetch([makeBot("bot-stopped"), makeBot("bot-race")], "crk_rec");
      await botSync.refreshBotCache();

      const recovery = makeTestRecovery(botSync, mgr, { daemonDir: tmpDir });

      // 1. Explicitly stopped bot: deliverLocalMessage & restoreLocalWork("marked_reconnect") both refuse
      //    and never clear stoppedBots.
      botSync.markBotStopped("bot-stopped");
      const deliveredDirect = await recovery.deliverLocalMessage("bot-stopped", {
        id: "m-local-1",
        text: "local wake",
      });
      expect(deliveredDirect).toBe(false);

      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/resync-wakes")) {
          return jsonRes({ attempted: 0, markedBotIds: ["bot-stopped"] });
        }
        if (url.includes("/daemon/bots")) {
          return jsonRes({ bots: [makeBot("bot-stopped"), makeBot("bot-race")] });
        }
        return jsonRes({ runnerKey: "crk_rec" });
      }));
      await recovery.restoreLocalWork({ isInitialConnect: true });
      expect(sessions).toHaveLength(0);
      expect(
        botSync.writeFence.check(botSync.writeFence.capture("bot-stopped"), { requireNotStopped: true }),
      ).toBe("stopped");

      // 2. Mid-await agent:stop during enrollAgent in deliverLocalMessage -> returns false, 0 sessions!
      let releaseEnroll!: (res: Response) => void;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/enroll-agent")) {
          return await new Promise<Response>((resolve) => { releaseEnroll = resolve; });
        }
        return jsonRes({ bots: [makeBot("bot-race")] });
      }));
      const pendingLocal = recovery.deliverLocalMessage("bot-race", { id: "m-race-1", text: "raced wake" });
      await vi.waitFor(() => expect(releaseEnroll).toBeTypeOf("function"));
      botSync.markBotStopped("bot-race");
      releaseEnroll(jsonRes({ runnerKey: "crk_race" }));
      expect(await pendingLocal).toBe(false);
      expect(sessions).toHaveLength(0);
      expect(
        botSync.writeFence.check(botSync.writeFence.capture("bot-race"), { requireNotStopped: true }),
      ).toBe("stopped");

      await mgr.stopAll();
    }));

  it("drops reserved machine PII IDs and invalid bot IDs across HTTP sync, WS bot frames, and enrollment", async () => {
    const seededMemories: Array<{ botId: string; content: string }> = [];
    const readyBatches: string[][] = [];
    const removedDirs: string[] = [];
    const teardownCalls: Array<{ botId: string; deleted: boolean }> = [];
    const stopCalls: string[] = [];
    const botSync = makeBotSync({
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        stop: vi.fn(async (botId: string) => { stopCalls.push(botId); }),
      }) as unknown as AgentProcessManager,
      removeManagedBotDirectory: (botId) => removedDirs.push(botId),
      onBotRemovedTeardown: async (botId, deleted) => { teardownCalls.push({ botId, deleted }); },
      onBotsReady: (botIds) => readyBatches.push([...botIds]),
      seedBotMemory: (botId, seedMemoryMd) => seededMemories.push({ botId, content: seedMemoryMd }),
    });

    const badIds = ["machine", "Machine", "work_threads", "WORK_THREADS", "../escape"] as const;
    let nonArrayBotsOnce = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/enroll-agent")) return jsonRes({ runnerKey: "crk_unexpected" });
      if (nonArrayBotsOnce) {
        nonArrayBotsOnce = false;
        return jsonRes({ bots: null });
      }
      return botsRes(
        [makeBot("bot_valid"), ...badIds.map((id) => makeBot(id))],
        { allowedRemoteBotIds: ["bot_remote_valid", ...badIds] },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. listMyBotsHttp / fetchMyBotsPayload filters out reserved, case-variant & invalid bot IDs.
    const listed = await botSync.listMyBotsHttp(true);
    expect(listed.map((bot) => bot.id)).toEqual(["bot_valid"]);
    nonArrayBotsOnce = true;
    expect(await botSync.listMyBotsHttp(true)).toEqual([]);

    // 2. coldStartWarmup & isAllowedRemoteBot retain only valid IDs and short-circuit invalid IDs.
    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(botSync.listBotIds()).toEqual(["bot_valid"]);
    expect(botSync.hasBot("bot_valid")).toBe(true);
    expect(await botSync.isAllowedRemoteBot("bot_remote_valid")).toBe(true);

    const fetchesBeforeRejects = fetchMock.mock.calls.length;
    for (const badId of badIds) {
      expect(botSync.hasBot(badId)).toBe(false);
      expect(await botSync.isAllowedRemoteBot(badId)).toBe(false);
    }
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeRejects);

    // 3. handleBotFrame ignores bot:added / bot:updated / bot:removed for reserved & invalid IDs.
    readyBatches.length = 0;
    botSync.handleBotFrame({ type: "machine:refresh" });
    for (const badId of badIds) {
      botSync.handleBotFrame({
        type: "bot:added",
        botId: badId,
        name: "Injected",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
        seedMemoryMd: "# injected",
      });
      emitBotUpdated(botSync, badId, { name: "Updated", discriminator: "0002" });
      emitBotRemoved(botSync, badId, "deleted");
      expect(botSync.hasBot(badId)).toBe(false);
    }
    expect(readyBatches).toEqual([]);
    expect(seededMemories).toEqual([]);
    expect(removedDirs).toEqual([]);
    expect(teardownCalls).toEqual([]);
    expect(stopCalls).toEqual([]);

    // 4. ensureBotEnrolled & enrollAgent immediately throw UnknownBotError without touching fetch.
    for (const badId of badIds) {
      await expect(botSync.ensureBotEnrolled(badId)).rejects.toBeInstanceOf(UnknownBotError);
      await expect(botSync.enrollAgent(badId)).rejects.toBeInstanceOf(UnknownBotError);
    }
    expect(fetchMock.mock.calls.length).toBe(fetchesBeforeRejects);
  });

  it(
    "fences bot:updated stop/hydration races and retries resync-wakes without re-warming or starving turns",
    async () => {
    // 1. bot:updated async manager.stop().then() must NOT emit idle if bot was removed mid-stop.
    const stopGate = makeDeferred<void>();
    const recordAgentActivity = vi.fn();
    const hydrateGate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => hydrateGate.promise));
    const botSync = makeBotSync({
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        stop: vi.fn(() => stopGate.promise),
        agentActivity: () => "idle",
      }) as unknown as AgentProcessManager,
      getChannel: () => ({ recordAgentActivity }) as never,
    });
    emitBotAdded(botSync, "bot_upd", "OldName", "0001");
    emitBotUpdated(botSync, "bot_upd", { name: "NewName", discriminator: "0001" });
    emitBotRemoved(botSync, "bot_upd");
    stopGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(recordAgentActivity).not.toHaveBeenCalled();

    // 2. P1-3: Non-authoritative bot:added hydration MUST NOT overwrite bot metadata after mid-flight remove + re-add.
    emitBotAdded(botSync, "bot_race", "OldName", "0001");
    emitBotRemoved(botSync, "bot_race");
    emitBotAdded(botSync, "bot_race", "FreshName", "0002");
    hydrateGate.resolve(Response.json({
      bots: [{ ...makeBot("bot_race", "OldName"), runtime: "codex", modelName: "stale-model" }],
    }));
    await Promise.resolve();
    await Promise.resolve();
    expect(botSync.getBot("bot_race")?.name).toBe("FreshName");
    expect(botSync.getBot("bot_race")?.runtime).toBeUndefined();

    // 3. P1-4: restoreLocalWork runs warmup + followSync ONCE across /resync-wakes 503 retries,
    //    recovers interrupted-turns.json immediately on attempt 0, and never double-wakes recovered bots.
    const order: string[] = [];
    const warmupGate = makeDeferred<boolean>();
    let warmupCalls = 0;
    let resyncAttempts = 0;
    let diagAttempts = 0;
    const delivered: Array<{ id: string; text: string }> = [];
    const followReasons: string[] = [];
    const resync2Gate = makeDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/resync-wakes")) {
        order.push("resync-wakes");
        resyncAttempts += 1;
        if (resyncAttempts === 1) return new Response("unavailable", { status: 503 });
        return resync2Gate.promise;
      }
      if (url.endsWith("/resync-diagnostics")) {
        diagAttempts += 1;
        if (diagAttempts === 1) return new Response("unavailable", { status: 503 });
        return Response.json({ pending: 1, attempted: 1, ambiguous: 0 });
      }
      return Response.json({});
    }));

    const recoveryStop = new AbortController();
    const recovery = createDaemonRecovery({
      serverUrl: "http://recovery-order.test",
      machineKey: "cmk_test",
      stopSignal: recoveryStop.signal,
      log: taggedStubLogger(),
      botSync: {
        coldStartWarmup: async () => {
          warmupCalls += 1;
          const ok = await warmupGate.promise;
          order.push("warmup-done");
          return ok;
        },
        hasBot: (id: string) => id === "bot_marked" || id === "bot_interrupted",
        getBot: (id: string) => makeBot(id),
        enrollAgent: async (id: string) => `crk_${id}`,
      } as never,
      isStopping: () => false,
      getManager: () => ({
        snapshot: () => ({ agents: {} }),
        hasLiveSession: () => false,
        interruptedTurns: () => [{ agentId: "bot_interrupted", sessionId: "s1" }],
        register: vi.fn(),
        deliver: (id: string, msg: { text: string }) => {
          delivered.push({ id, text: msg.text });
          return true;
        },
      }) as never,
      requestFollowSync: (r) => followReasons.push(r),
      recoveryRetryDelaysMs: [10, 20],
    });
    recovery.snapshotInterruptedTurnsForShutdown({
      interruptedTurns: () => [{ agentId: "bot_interrupted", sessionId: "s1" }],
    } as never);

    const restoreP = recovery.restoreLocalWork({ isInitialConnect: true });
    await Promise.resolve();
    expect(order).toEqual([]);
    warmupGate.resolve(true);

    // Interrupted turn is recovered IMMEDIATELY after attempt 0's 503 while attempt 1 is still blocked on resync2Gate!
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]!.id).toBe("bot_interrupted");

    // Attempt 1 succeeds with BOTH bot_interrupted and bot_marked -> only bot_marked gets marked_reconnect!
    resync2Gate.resolve(Response.json({ attempted: 1, markedBotIds: ["bot_interrupted", "bot_marked"] }));
    await restoreP;
    expect(resyncAttempts).toBe(2);
    expect(order).toEqual(["warmup-done", "resync-wakes", "resync-wakes"]);
    expect(warmupCalls).toBe(1);
    expect(followReasons).toEqual(["ws_open"]);
    expect(delivered.map((d) => d.id)).toEqual(["bot_interrupted", "bot_marked"]);

    await recovery.resyncPendingDiagnostics();
    expect(diagAttempts).toBe(2);
    recoveryStop.abort();
  });

  it("seeds verified seedMemoryMd on pinned pull sync only when durable bot:added proof applies", async () => {
    const seededMemories: Array<{ botId: string; content: string }> = [];
    const botA = { ...makeBot("bot_seed_ok"), seedMemoryMd: "# Verified Template" };
    const botB = { ...makeBot("bot_seed_bad"), seedMemoryMd: "# Tampered Template" };
    vi.stubGlobal("fetch", vi.fn(async () => botsRes([botA, botB])));

    const botSync = makeBotSync({
      seedBotMemory: (botId, content) => seededMemories.push({ botId, content }),
      ownerIngress: {
        isPinned: () => true,
        getPinnedOwnerHandle: () => "@gus#1813",
        filterSyncedBots: (bots) => bots.filter((b) => b.id === "bot_seed_ok"),
        getAuthorizedBotProfile: () => undefined,
        recordSyncedBot: () => {},
        removeSyncedBot: () => {},
        syncDurableBotProfile: (bot) =>
          bot.id === "bot_seed_ok"
            ? { kind: "applied", mode: "bot:added", coversDescription: true, profileSignedAt: 1, name: bot.name }
            : { kind: "rejected", code: "OWNER_PAYLOAD_HASH_MISMATCH", error: "tampered" },
      },
    });

    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(seededMemories).toEqual([{ botId: "bot_seed_ok", content: "# Verified Template" }]);
  });

  it("retries enrollAgent strictly on transient 502/503 with abort and bot-removal fencing", async () => {
    // 1. Recovers across 503 -> 502 -> 200 within the 3-attempt cap and updates broker.
    const broker = { updateRunnerKey: vi.fn() } as unknown as CredentialBroker;
    let attempts = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) return new Response("service temporarily unavailable", { status: 503 });
      if (attempts === 2) return new Response("bad gateway", { status: 502 });
      return Response.json({ runnerKey: "crk_recovered" });
    }));
    const botSync = makeBotSync({ getBroker: () => broker });
    await expect(botSync.enrollAgent("bot_retry_ok")).resolves.toBe("crk_recovered");
    expect(attempts).toBe(3);
    expect(broker.updateRunnerKey).toHaveBeenCalledWith("bot_retry_ok", "crk_recovered");

    // 2. Fails fast in 1 attempt on 404, 504, 429, and 401 (never retries non-502/503).
    for (const [status, expectedErr] of [
      [404, UnknownBotError],
      [504, BotEnrollFailedError],
      [429, BotEnrollFailedError],
      [401, BotEnrollFailedError],
    ] as const) {
      let calls = 0;
      vi.stubGlobal("fetch", vi.fn(async () => {
        calls += 1;
        return new Response(`status ${status}`, { status });
      }));
      const failFastSync = makeBotSync();
      await expect(failFastSync.enrollAgent(`bot_ff_${status}`)).rejects.toBeInstanceOf(expectedErr);
      expect(calls).toBe(1);
    }

    // 3. Exhausts after 3 attempts on persistent 503 and logs agent enroll failed once.
    const warnLog = taggedStubLogger();
    let persistentCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      persistentCalls += 1;
      return new Response("still unavailable", { status: 503 });
    }));
    const exhaustSync = makeBotSync({ log: warnLog });
    await expect(exhaustSync.enrollAgent("bot_exhaust")).rejects.toThrow(/503.*still unavailable/);
    expect(persistentCalls).toBe(3);
    expect(warnLog.calls.warn.filter(([, m]) => m === "agent enroll failed")).toHaveLength(1);

    // 4. Aborts mid-sleep immediately when stopSignal fires after a 503 response.
    const stopAc = new AbortController();
    let abortCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      abortCalls += 1;
      queueMicrotask(() => stopAc.abort(new Error("shutdown")));
      return new Response("unavailable", { status: 503 });
    }));
    const abortSync = makeBotSync({ stopSignal: stopAc.signal });
    const startedAt = Date.now();
    await expect(abortSync.enrollAgent("bot_abort")).rejects.toThrow("daemon is stopping");
    expect(abortCalls).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(120);

    // 5. Skips retry when bot:removed advances enrollEpochs mid-sleep after a 503 response.
    let removedCalls = 0;
    const removedSync = makeBotSync();
    vi.stubGlobal("fetch", vi.fn(async () => {
      removedCalls += 1;
      queueMicrotask(() => emitBotRemoved(removedSync, "bot_removed_mid_sleep"));
      return new Response("unavailable", { status: 503 });
    }));
    await expect(removedSync.enrollAgent("bot_removed_mid_sleep")).rejects.toBeInstanceOf(UnknownBotError);
    expect(removedCalls).toBe(1);
  });
});
