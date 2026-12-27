import * as builtinDriverHost from "@alook/agent-driver/host";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as http from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { DailyTokenUsageStore } from "../telemetry/daily-token-usage.js";
import { OpTelemetryBuffer } from "../telemetry/op-telemetry-buffer.js";
import { PiiStore } from "../pii/store.js";
import {
  ALOOK_DOC_GUIDE_CONTENT,
  ALOOK_DOC_GUIDE_FILENAME,
  ALOOK_MEMORY_GUIDE_CONTENT,
  ALOOK_MEMORY_GUIDE_FILENAME,
  ALOOK_RICH_FORMAT_GUIDE_CONTENT,
  ALOOK_RICH_FORMAT_GUIDE_FILENAME,
} from "../drivers/workspace-guides.js";
import {
  createDaemon,
  createBuiltinDaemonSessionFactory,
  createRuntimeRawLineTap,
  deriveAuditLogSubcommand,
  ensureAgentWorkdir,
  parseRuntimeRawTraceAgentIds,
  resolveAgentWorkdir,
  type RunningDaemon,
} from "./create-daemon";
import {
  AgentProcessManager,
  type SessionFactory,
} from "../manager/manager-runtime";
import {
  getBuiltinBackendCapabilities,
  type AgentEvent,
  type BuiltinBackendId,
  type BuiltinBackendSpecs,
} from "@alook/agent-driver";
import { AgentRouter } from "../manager/agent-router";
import { WsControlChannel } from "../server/ws-control-channel";
import { CredentialBroker } from "../credentials/credential-proxy";
import type { AgentBackend as Driver } from "../drivers/index.js";
import {
  DAEMON_SELF_SLEEP_TIMEOUT_MS,
  type DaemonSelfSleepClock,
} from "./daemon-self-sleep";
import { createTimelineRecorder, readRecentEntries } from "../timeline/index.js";
import { ChannelFollowWatchdog } from "./channel-follow-watchdog";
import {
  FakeSocket,
  fakeDriver as fullFakeDriver,
  fakeSession,
  persistentFakeDriver,
  taggedStubLogger as stubLogger,
  type FakeSession,
} from "../test-utils/daemon-test-harness.js";

const timelineSweepHarness = vi.hoisted(() => {
  let implementation: (workingDirectoryBase: string) => Promise<unknown> =
    () => new Promise(() => {});
  const calls: string[] = [];
  return {
    calls,
    run: (workingDirectoryBase: string) => {
      calls.push(workingDirectoryBase);
      return implementation(workingDirectoryBase);
    },
    setImplementation: (next: (workingDirectoryBase: string) => Promise<unknown>) => {
      implementation = next;
    },
    reset: () => {
      calls.splice(0);
      implementation = () => new Promise(() => {});
    },
  };
});

const credentialProxyHarness = vi.hoisted(() => ({
  onMemoryCommit: undefined as import("../credentials/credential-proxy.js").CredentialProxyOptions["onMemoryCommit"],
  pii: undefined as import("../pii/proxy.js").PiiProxy | undefined,
  resolveOwnerHandle: undefined as import("../credentials/credential-proxy.js").CredentialProxyOptions["resolveOwnerHandle"],
  onInboxPullStart: undefined as ((agentId: string) => unknown) | undefined,
  onInboxPullResponse: undefined as (
    ((
      agentId: string,
      messages: unknown[],
      observationToken?: unknown,
      ackCursors?: Array<{ channel: string; channelId: string; seq: number }>,
    ) => void) | undefined
  ),
  onInboxPullSettled: undefined as (
    ((agentId: string, observationToken: unknown, meta: { hasMore: boolean; emptyPull: boolean; drained: boolean }) => void) | undefined
  ),
  onInboxPullObservationError: undefined as ((failure: Record<string, unknown>) => void) | undefined,
  onProxyRequest: undefined as ((
    agentId: string,
    method: string,
    pathname: string,
    metadata?: { propertyType: "emoji" | "tag" | "mark" },
    operation?: string | null,
    sendTarget?: { channel?: string; channelId?: string },
  ) => void) | undefined,
}));

const timelineRecorderHarness = vi.hoisted(() => ({
  pulls: [] as Array<{ agentId: string; owner: unknown; messages: unknown[] }>,
  providerFor: undefined as ((agentId: string) => string | null) | undefined,
}));

vi.mock("../timeline/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../timeline/index.js")>();
  return {
    ...actual,
    sweepTimelineHistory: (workingDirectoryBase: string) => timelineSweepHarness.run(workingDirectoryBase),
    createTimelineRecorder: (...args: Parameters<typeof actual.createTimelineRecorder>) => {
      timelineRecorderHarness.providerFor = args[0].providerFor;
      const recorder = actual.createTimelineRecorder(...args);
      return {
        ...recorder,
        recordInboxPull(agentId: string, owner: Parameters<typeof recorder.recordInboxPull>[1], messages: Parameters<typeof recorder.recordInboxPull>[2]) {
          timelineRecorderHarness.pulls.push({ agentId, owner, messages });
          recorder.recordInboxPull(agentId, owner, messages);
        },
      };
    },
  };
});

vi.mock("../credentials/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../credentials/index.js")>();
  return {
    ...actual,
    startCredentialProxy: (
      ...args: Parameters<typeof actual.startCredentialProxy>
    ): ReturnType<typeof actual.startCredentialProxy> => {
      credentialProxyHarness.onMemoryCommit = args[1]?.localServices?.memory?.commit ?? args[1]?.onMemoryCommit;
      credentialProxyHarness.pii = args[1]?.localServices?.pii ?? args[1]?.pii;
      credentialProxyHarness.resolveOwnerHandle = args[1]?.resolveOwnerHandle;
      credentialProxyHarness.onInboxPullStart = args[1]?.onInboxPullStart;
      credentialProxyHarness.onInboxPullResponse = args[1]?.onInboxPullResponse as
        | ((
            agentId: string,
            messages: unknown[],
            observationToken?: unknown,
            ackCursors?: Array<{ channel: string; channelId: string; seq: number }>,
          ) => void)
        | undefined;
      credentialProxyHarness.onInboxPullSettled = args[1]?.onInboxPullSettled;
      credentialProxyHarness.onInboxPullObservationError = args[1]?.onInboxPullObservationError as
        | ((failure: Record<string, unknown>) => void)
        | undefined;
      credentialProxyHarness.onProxyRequest = args[1]?.onProxyRequest;
      return actual.startCredentialProxy(...args);
    },
  };
});

const startupSweepDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  timelineSweepHarness.reset();
  credentialProxyHarness.pii = undefined;
  credentialProxyHarness.resolveOwnerHandle = undefined;
  credentialProxyHarness.onInboxPullStart = undefined;
  credentialProxyHarness.onInboxPullResponse = undefined;
  credentialProxyHarness.onInboxPullSettled = undefined;
  credentialProxyHarness.onInboxPullObservationError = undefined;
  credentialProxyHarness.onProxyRequest = undefined;
  timelineRecorderHarness.pulls.splice(0);
  timelineRecorderHarness.providerFor = undefined;
  for (const dir of startupSweepDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spyOnRouterCommandEntry() {
  return vi.spyOn(
    AgentRouter.prototype as unknown as { onCommand(command: unknown): Promise<void> },
    "onCommand",
  );
}

const fakeDriver = Object.assign(fullFakeDriver("codex"), {
  start: vi.fn(),
  stop: vi.fn(),
  status: vi.fn(),
}) as Driver & {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
};

const persistentDirectDriver = (): Driver =>
  persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });

type DaemonFakeSession = FakeSession;

function daemonFakeSession(options: {
  onStart?: (input: { id: string; text: string }) => void;
  onSend?: (input: { id: string; text: string; sequence?: number }) => void;
  onStop?: () => void;
  establish?: boolean;
  emitTurnStarted?: boolean;
  emitTurnStartedOnSend?: boolean;
  enforceCommandIdempotency?: boolean;
} = {}): DaemonFakeSession {
  return fakeSession({
    sessionInstanceId: "daemon-test",
    turnId: "daemon-test-turn",
    immediateStart: true,
    emitOnImmediateStart: true,
    emitTurnStarted: options.emitTurnStarted !== false,
    emitTurnStartedOnSend: options.emitTurnStartedOnSend === true,
    establish: options.establish !== false,
    closeOnStop: true,
    defaultExitRequested: true,
    enforceCommandIdempotency: options.enforceCommandIdempotency,
    onStart: options.onStart,
    onSend: options.onSend,
    onStop: options.onStop,
  });
}

function makeTempWorkdir(prefix: string, ...agentDirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  startupSweepDirs.push(dir);
  for (const sub of agentDirs) mkdirSync(join(dir, sub), { recursive: true });
  return dir;
}

function defaultRuntimeConfig(runtime = "codex") {
  return { version: 1, runtime, model: { kind: "default" }, mode: { kind: "default" } };
}

function makeWakeFrame(
  agentId: string,
  overrides: Record<string, unknown> = {},
  runtime = "codex",
): string {
  return JSON.stringify({
    type: "agent:wake",
    agentId,
    config: defaultRuntimeConfig(runtime),
    ...overrides,
  });
}

function makeEventFrame(
  agentId: string,
  prompt: string,
  overrides: Record<string, unknown> = {},
  runtime = "codex",
): string {
  return JSON.stringify({
    type: "agent:event",
    agentId,
    config: defaultRuntimeConfig(runtime),
    prompt,
    ...overrides,
  });
}

type FetchRouteHandler =
  | Response
  | Record<string, unknown>
  | ((url: string, init?: RequestInit) => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>);

function stubDaemonFetch(options: {
  bots?: unknown[];
  runnerKey?: string;
  follows?: unknown;
  imTriggers?: unknown[];
  passthroughProxyUrl?: string;
  realFetch?: typeof fetch;
  routes?: Array<[string | RegExp, FetchRouteHandler]>;
  fallback?: FetchRouteHandler;
} = {}) {
  const realFetch = options.realFetch ?? globalThis.fetch;
  const resolveHandler = async (handler: FetchRouteHandler, url: string, init?: RequestInit): Promise<Response> => {
    if (handler instanceof Response) return handler.clone();
    const value = typeof handler === "function" ? await handler(url, init) : handler;
    return value instanceof Response ? value : Response.json(value);
  };
  const mock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (
      options.passthroughProxyUrl !== undefined
      && url.startsWith("http://127.0.0.1:")
      && (options.passthroughProxyUrl === "" || !url.startsWith(options.passthroughProxyUrl))
    ) {
      return realFetch(input, init);
    }
    for (const [pattern, handler] of options.routes ?? []) {
      const matched = typeof pattern === "string" ? url.includes(pattern) : pattern.test(url);
      if (matched) return resolveHandler(handler, url, init);
    }
    if (options.bots !== undefined && url.includes("/daemon/bots")) return Response.json({ bots: options.bots });
    if (options.runnerKey !== undefined && url.includes("/enroll-agent")) return Response.json({ runnerKey: options.runnerKey });
    if (options.follows !== undefined && url.includes("/daemon/follow")) return Response.json({ follows: options.follows });
    if (options.imTriggers !== undefined && url.includes("/daemon/im-triggers")) return Response.json({ triggers: options.imTriggers });
    if (options.fallback !== undefined) return resolveHandler(options.fallback, url, init);
    return Response.json({ attempted: 0 });
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

async function startJsonUpstream(
  handler: (req: { method: string; url: string; body: Record<string, unknown> }) => { status?: number; json: unknown } | null | undefined,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const result = handler({ method: req.method ?? "GET", url: req.url ?? "", body });
      if (!result) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.writeHead(result.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(result.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    url,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeFakeFollowClock(opts: { now?: number; scheduleMs?: number[] } = {}) {
  let currentNow = opts.now ?? 1000;
  const timers: Array<{ callback: () => void; delay: number; cancelled: boolean; fired: boolean; unref: () => void }> = [];
  const clock = {
    ...(opts.scheduleMs ? { scheduleMs: opts.scheduleMs } : {}),
    now: () => currentNow,
    setTimer: (callback: () => void, delay: number) => {
      const timer = {
        callback: () => { timer.fired = true; callback(); },
        delay,
        cancelled: false,
        fired: false,
        unref() {},
      };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      const record = timers.find((t) => t === (handle as unknown));
      if (record) record.cancelled = true;
    },
  };
  return {
    clock,
    timers,
    activeTimers: () => timers.filter((t) => !t.cancelled && !t.fired),
    setNow: (ms: number) => { currentNow = ms; },
  };
}

function createBatchPreparedSessionFactory(opts: {
  mode: "queued" | "steer" | "direct";
  establishSessionId?: string;
  mintVoucher?: boolean | { launchId?: string; capabilities?: string[] };
  onBeforeAccept?: (ctx: {
    attempt: number;
    resolved: Array<{ id: string; kind: "user"; text: string }>;
    delivery: "prompt" | "steer";
  }) => Record<string, unknown> | undefined;
}) {
  const deliveredPrompts: string[] = [];
  const queuedMessages: Array<{ id: string; kind: "user"; text: string }> = [];
  let voucher = "";
  let activeTurn = false;
  let activeTurnId: string | null = null;
  let turnSeq = 0;
  let attempt = 0;
  let emitEventFn: (evt: Record<string, unknown>) => void = () => {};
  let flushQueuedFn: () => Promise<void> = async () => {};

  const sessionFactory: SessionFactory = ({ ctx, prepareDeliveryBatch }) => {
    if (opts.mintVoucher && ctx.credentialProxy) {
      const cfg = typeof opts.mintVoucher === "object" ? opts.mintVoucher : {};
      voucher = ctx.credentialProxy.broker.mint(
        ctx.agentId,
        cfg.launchId ?? ctx.launchId ?? "l",
        cfg.capabilities ?? ctx.credentialProxy.capabilities,
        ctx.credentialProxy.runnerKey,
      ).voucher;
    }
    const base = daemonFakeSession();
    let established = false;
    emitEventFn = (evt) => {
      if (evt.type === "turn_completed") activeTurnId = null;
      void base.fire("agent_event", evt);
    };

    const deliver = async (
      raw: Array<{ id: string; kind: "user"; text: string }>,
      delivery: "prompt" | "steer",
    ) => {
      attempt += 1;
      const resolved = prepareDeliveryBatch
        ? (opts.mode === "queued"
          ? [...await prepareDeliveryBatch(raw as never)]
          : [...await prepareDeliveryBatch(raw as never, { delivery })])
        : raw;
      if (resolved.length === 0) return { status: "skipped" as const, commandId: raw.at(-1)!.id };
      deliveredPrompts.push(resolved.map((m) => m.text).join("\n\n"));
      if (opts.establishSessionId && !established) {
        established = true;
        await base.fire("runtime_event", { kind: "session_init", sessionId: opts.establishSessionId });
      }
      const earlyReturn = opts.onBeforeAccept?.({
        attempt,
        resolved: resolved as Array<{ id: string; kind: "user"; text: string }>,
        delivery,
      });
      if (earlyReturn) return earlyReturn as never;
      const wasActive = activeTurn;
      activeTurn = true;
      const turnId = opts.mode === "steer" && delivery === "steer" && activeTurnId
        ? activeTurnId
        : `turn_${++turnSeq}`;
      activeTurnId = turnId;
      for (const m of resolved) {
        await base.fire("agent_event", { type: "command_accepted", commandId: m.id, turnId, delivery });
      }
      if (delivery === "prompt" || !wasActive) {
        await base.fire("agent_event", { type: "turn_started", turnId, commandIds: resolved.map((m) => m.id) });
      }
      return { status: "accepted" as const, delivery, commandId: resolved.at(-1)!.id, turnId };
    };

    flushQueuedFn = async () => {
      activeTurn = false;
      if (queuedMessages.length === 0) return;
      const batch = queuedMessages.splice(0);
      await deliver(batch, "prompt");
    };

    base.start = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "prompt");
    base.send = async (msg) => {
      if (opts.mode === "queued" && activeTurn) {
        queuedMessages.push(msg as { id: string; kind: "user"; text: string });
        await base.fire("agent_event", { type: "command_queued", commandId: msg.id, reason: "runtime_busy" });
        return { status: "queued" as const, reason: "runtime_busy" as const, commandId: msg.id };
      }
      const delivery: "prompt" | "steer" = opts.mode === "queued"
        ? "prompt"
        : opts.mode === "steer"
          ? (activeTurnId ? "steer" : "prompt")
          : "steer";
      return deliver([msg as { id: string; kind: "user"; text: string }], delivery);
    };
    return base;
  };

  return {
    sessionFactory,
    deliveredPrompts,
    queuedMessages,
    getVoucher: () => voucher,
    getActiveTurnId: () => activeTurnId,
    emitEvent: (evt: Record<string, unknown>) => emitEventFn(evt),
    flushQueued: () => flushQueuedFn(),
  };
}

function daemonSessionFactory(
  options: Parameters<typeof daemonFakeSession>[0] = {},
): SessionFactory {
  return () => {
    const session = daemonFakeSession(options);
    return session;
  };
}

function capturingSessionFactory(
  sessions: DaemonFakeSession[],
  options: Parameters<typeof daemonFakeSession>[0] = {},
): SessionFactory {
  return () => {
    const session = daemonFakeSession(options);
    sessions.push(session);
    return session;
  };
}

function makeTestDaemon(
  sockets: FakeSocket[],
  overrides: Omit<Partial<Parameters<typeof createDaemon>[0]>, "machineKey"> & { machineKey: string },
) {
  return createDaemon({
    serverUrl: "http://localhost:9999",
    serverWsUrl: "ws://x",
    webSocketFactory: factory(sockets) as never,
    runtimeReport: [{ id: "codex" }],
    driverFor: () => fullFakeDriver("codex"),
    capabilities: [],
    ...overrides,
  });
}

describe("daemon durable local work", () => {
  it("keeps unread wake delivery working when follow observation throws unexpectedly", async () => {
    const root = makeTempWorkdir("daemon-recover-io-", "a");
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    vi.spyOn(ChannelFollowWatchdog.prototype, "observeIncomingChannelMessage").mockImplementation(() => {
      throw new Error("unexpected follow error");
    });
    stubDaemonFetch({
      bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }],
      follows: {},
      runnerKey: "runner_test",
    });
    const daemon = await makeTestDaemon(sockets, { daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_io", serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: starts }) });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", makeWakeFrame("a", { launchId: "real-wake", unreadNotice: { channel: "/demo#1234/general", latestSeq: 8 } }));
      await vi.waitFor(() => expect(starts).toHaveBeenCalledOnce());
    } finally { await daemon.stop(); }
  });

  it.each(["stop", "remove", "shutdown"])("fences pending recovery enrollment on %s", async (action) => {
    const root = makeTempWorkdir("daemon-recover-cancel-");
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([{ agentId: "a", sessionId: null, interruptedAt: Date.now() }]));
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    let release!: () => void;
    let enrolling = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stubDaemonFetch({
      bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }],
      routes: [["/enroll-agent", async () => { enrolling = true; await gate; return { runnerKey: "runner_test" }; }]],
    });
    const daemon = await makeTestDaemon(sockets, { daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_cancel", serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: starts }) });
    try {
      sockets[0].emit("open");
      await vi.waitFor(() => expect(enrolling).toBe(true));
      if (action === "shutdown") await daemon.stop();
      else sockets[0].emit("message", JSON.stringify(action === "stop" ? { type: "agent:stop", agentId: "a" } : { type: "bot:removed", botId: "a" }));
      release();
      await drainEventTasks();
      expect(starts).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(filePath, "utf8"))).toHaveLength(action === "shutdown" ? 1 : 0);
    } finally { release(); await daemon.stop(); }
  });

  it("hydrates server-persisted followed channels on daemon restart/reconnect and verifies before waking", async () => {
    const root = makeTempWorkdir("daemon-recover-follow-", "a");
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const followClock = makeFakeFollowClock();
    let serverFollows: Array<{ channelId: string; channel: string; updatedAt: string }> = [
      { channelId: "ch_1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" },
    ];
    const followFetchUrls: string[] = [];
    stubDaemonFetch({
      bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }],
      runnerKey: "runner_test",
      routes: [["/daemon/follow", (url) => { followFetchUrls.push(url); return { follows: { a: serverFollows } }; }]],
    });
    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: "cmk_follow_restart",
      serverUrl: "http://server.invalid",
      sessionFactory: capturingSessionFactory(sessions, { onStart: (input) => starts.push(input.text) }),
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
    });
    try {
      sockets[0].emit("open");
      await vi.waitFor(() => expect(followClock.timers).toHaveLength(1));
      expect(followClock.timers[0]!.delay).toBe(5 * 60_000);
      expect(followFetchUrls[0]).toBe("http://server.invalid/api/community/daemon/follow");

      followClock.timers[0]!.callback();
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(starts[0]).toContain("/demo#1234/general");
      expect(followFetchUrls[1]).toBe("http://server.invalid/api/community/daemon/follow?botId=a");

      // While bot is still busy, no second timer is armed.
      expect(followClock.timers).toHaveLength(1);

      // Once turn completes and bot becomes idle, next timer arms at 15m; if server follow is now empty, wake is skipped.
      serverFollows = [];
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(followClock.timers).toHaveLength(2));
      expect(followClock.timers[1]!.delay).toBe(15 * 60_000);
      followClock.timers[1]!.callback();
      await drainEventTasks();
      expect(starts).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  it("recovers only interrupted active turns once using the current warmup configuration", async () => {
    const root = makeTempWorkdir("daemon-recover-turn-", "active", "idle");
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const sessions: DaemonFakeSession[] = [];
    let modelName = "before";
    stubDaemonFetch({
      runnerKey: "runner_test",
      routes: [["/daemon/bots", () => ({ bots: ["active", "idle"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex", modelName })) })]],
    });
    const configs: unknown[] = [];
    const make = () => makeTestDaemon(sockets, {
      daemonDir: join(root, "state"), workingDirectoryBase: root,
      machineKey: "cmk_recovery", serverUrl: "http://server.invalid",
      sessionFactory: ({ runtimeConfig }) => {
        configs.push(runtimeConfig);
        const session = daemonFakeSession({ onStart: input => starts.push(input.text) });
        sessions.push(session);
        return session;
      },
    });
    const first = await make();
    sockets[0].emit("open");
    for (const id of ["active", "idle"]) {
      sockets[0].emit("message", makeEventFrame(id, id, { launchId: id }));
    }
    await vi.waitFor(() => expect(starts).toHaveLength(2));
    await sessions[1].fire("runtime_event", { kind: "turn_end" });
    await drainEventTasks();
    await first.stop();
    const filePath = join(root, "state/interrupted-turns.json");
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([expect.objectContaining({ agentId: "active" })]);
    if (process.platform !== "win32") expect(statSync(filePath).mode & 0o777).toBe(0o600);
    modelName = "  after  ";
    const second = await make();
    try {
      sockets[1].emit("open");
      await vi.waitFor(() => expect(starts).toHaveLength(3));
      expect(starts[2]).toContain("[System Recovery]");
      expect(starts[2]).toContain("alook message mark list");
      expect(configs[2]).toMatchObject({ runtime: "codex", model: { kind: "named", name: "after" } });
      expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
      sockets[1].emit("open");
      await drainEventTasks();
      expect(starts).toHaveLength(3);
      expect(sockets[1].frames().filter(frame => frame.type === "ready").at(-1)?.runningAgents).toContain("active");
    } finally { await second.stop(); }
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
    const third = await make();
    try { sockets[2].emit("open"); await drainEventTasks(); expect(starts).toHaveLength(3); }
    finally { await third.stop(); }
  });

  it("prunes expired and removed records and skips a bot already woken during warmup", async () => {
    const root = makeTempWorkdir("daemon-recover-skip-", "awake");
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([
      ...["removed", "expired", "awake"].map(agentId => ({ agentId, sessionId: null, interruptedAt: Date.now() - (agentId === "expired" ? 900_000 : 0) })),
      null, { agentId: "awake", interruptedAt: "invalid" },
    ]));
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stubDaemonFetch({
      bots: ["awake", "expired"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
      runnerKey: "runner_test",
      routes: [["/resync-wakes", async () => { await gate; return { attempted: 0 }; }]],
    });
    const daemon = await makeTestDaemon(sockets, { daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_skip", serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: input => starts.push(input.text) }) });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", makeEventFrame("awake", "normal wake", { launchId: "normal" }));
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      release();
      await vi.waitFor(() => expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]));
      expect(starts).toEqual([expect.stringContaining("normal wake")]);
    } finally { release(); await daemon.stop(); }
  });

  it("wakes an unregistered marked bot on reconnect using current warmup config", async () => {
    const root = makeTempWorkdir("daemon-recover-marked-", "marked");
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const configs: unknown[] = [];
    stubDaemonFetch({
      bots: [{ id: "marked", name: "Maia", discriminator: "6751", runtime: "codex", modelName: "gpt-5" }],
      runnerKey: "runner_test",
      routes: [["/resync-wakes", { attempted: 0, markedBotIds: ["marked"] }]],
      fallback: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: join(root, "state"), workingDirectoryBase: root,
      machineKey: "cmk_marked", serverUrl: "http://server.invalid",
      sessionFactory: ({ runtimeConfig }) => {
        configs.push(runtimeConfig);
        return daemonFakeSession({ onStart: input => starts.push(input.text) });
      },
    });
    try {
      sockets[0].emit("open");
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(starts[0]).toContain("[System Recovery]");
      expect(starts[0]).toContain("alook message mark list");
      expect(configs[0]).toMatchObject({ runtime: "codex", model: { kind: "named", name: "gpt-5" } });
      expect(sockets[0].frames().filter(frame => frame.type === "ready").at(-1)?.runningAgents).toContain("marked");
    } finally { await daemon.stop(); }
  });

  it("wakes an idle in-memory marked session on WS reconnect without double-waking an active bot", async () => {
    const root = makeTempWorkdir("daemon-recover-sleep-", "idle_marked", "busy_marked");
    const sockets: FakeSocket[] = [];
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions = new Map<string, DaemonFakeSession>();
    let resyncMarked: string[] = [];
    stubDaemonFetch({
      bots: ["idle_marked", "busy_marked"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
      runnerKey: "runner_test",
      routes: [["/resync-wakes", () => ({ attempted: 0, markedBotIds: resyncMarked })]],
      fallback: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: join(root, "state"), workingDirectoryBase: root,
      machineKey: "cmk_sleep", serverUrl: "http://server.invalid",
      sessionFactory: ({ agentId }) => {
        const session = daemonFakeSession({
          onStart: input => starts.push({ id: agentId, text: input.text }),
          onSend: input => sends.push({ id: agentId, text: input.text }),
        });
        sessions.set(agentId, session);
        return session;
      },
    });
    try {
      sockets[0].emit("open");
      for (const id of ["idle_marked", "busy_marked"]) {
        sockets[0].emit("message", makeEventFrame(id, `initial ${id}`, { launchId: `init_${id}` }));
      }
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      await sessions.get("idle_marked")!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();

      resyncMarked = ["idle_marked", "busy_marked"];
      sockets[0].emit("open");
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      await drainEventTasks();

      expect(starts).toHaveLength(2);
      expect(sends).toEqual([
        { id: "idle_marked", text: expect.stringContaining("[System Recovery]") },
      ]);
      expect(sends[0].text).toContain("alook message mark list");
    } finally { await daemon.stop(); }
  });

  it("does not double-wake a bot already recovered by interruptedTurns or a live server wake", async () => {
    const root = makeTempWorkdir("daemon-recover-marked-dedupe-", "restarted", "woken");
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([{ agentId: "restarted", sessionId: null, interruptedAt: Date.now() }]));
    const sockets: FakeSocket[] = [];
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    let releaseResync!: () => void;
    const resyncGate = new Promise<void>(resolve => { releaseResync = resolve; });
    stubDaemonFetch({
      bots: ["restarted", "woken"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
      runnerKey: "runner_test",
      routes: [["/resync-wakes", async () => { await resyncGate; return { attempted: 0, markedBotIds: ["restarted", "woken"] }; }]],
      fallback: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root, workingDirectoryBase: root,
      machineKey: "cmk_dedupe", serverUrl: "http://server.invalid",
      sessionFactory: ({ agentId }) => daemonFakeSession({
        onStart: input => starts.push({ id: agentId, text: input.text }),
        onSend: input => sends.push({ id: agentId, text: input.text }),
      }),
    });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", makeWakeFrame("woken", {
        launchId: "live_wake",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 4 },
      }));
      await vi.waitFor(() => expect(starts.some(entry => entry.id === "woken")).toBe(true));
      releaseResync();
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      await drainEventTasks();
      expect(starts).toEqual(expect.arrayContaining([
        { id: "woken", text: expect.stringContaining("You have unread messages.") },
        { id: "restarted", text: expect.stringContaining("daemon_restart") },
      ]));
      expect(sends).toEqual([]);
    } finally { releaseResync(); await daemon.stop(); }
  });

  it.each(["stop", "remove", "shutdown"])("fences pending marked reconnect enrollment on %s", async (action) => {
    const root = makeTempWorkdir("daemon-recover-marked-cancel-");
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    let release!: () => void;
    let enrolling = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stubDaemonFetch({
      bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }],
      routes: [
        ["/resync-wakes", { attempted: 0, markedBotIds: ["a"] }],
        ["/enroll-agent", async () => { enrolling = true; await gate; return { runnerKey: "runner_test" }; }],
      ],
      fallback: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_marked_cancel",
      serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: starts }),
    });
    try {
      sockets[0].emit("open");
      await vi.waitFor(() => expect(enrolling).toBe(true));
      if (action === "shutdown") await daemon.stop();
      else sockets[0].emit("message", JSON.stringify(action === "stop" ? { type: "agent:stop", agentId: "a" } : { type: "bot:removed", botId: "a" }));
      release();
      await drainEventTasks();
      expect(starts).not.toHaveBeenCalled();
    } finally { release(); await daemon.stop(); }
  });
});

function factory(sockets: FakeSocket[]) {
  return (url: string, headers: Record<string, string>) => {
    const s = new FakeSocket(url, headers);
    sockets.push(s);
    return s;
  };
}

describe("createDaemon", () => {
  it("uses the builtin SDK adapter for opted-in onboarding recent context", async () => {
    const sockets: FakeSocket[] = [];
    const starts: Array<{ id: string; text: string }> = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-onboarding-context-");
    const sdk = builtinDriverHost.createBuiltinAgentDriverSdk();
    const discover = vi.fn(async () => ({
      ok: true as const,
      sessionFiles: { capability: "supported" as const, items: [] },
      recentProjects: [],
    }));
    vi.spyOn(builtinDriverHost, "createBuiltinAgentDriverSdk").mockReturnValue({
      ...sdk,
      discoverRecentContext: discover,
    });
    stubDaemonFetch({
      runnerKey: "runner_test",
      bots: [{ id: "bot_lead", name: "Lead", discriminator: "0001" }],
    });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_onboarding_context",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "codex-cli" }],
      driverFor: () => fullFakeDriver("codex-cli"),
      sessionFactory: daemonSessionFactory({ onStart: (input) => starts.push(input) }),
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeEventFrame("bot_lead", "Lead briefing", {
        launchId: "onboard-lead",
        includeRecentContext: true,
      }, "codex-cli"));

      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(discover).toHaveBeenCalledWith({
        backend: "codex-cli",
        recentSessionFilesTopK: 20,
        recentProjectsTopK: 5,
      });
      expect(starts[0]!.text).toContain("Lead briefing\n\n## Recent local context");
      expect(starts[0]!.text).toContain("No recent session files were found.");
      expect(starts[0]!.text).toMatch(/^\[[^\]]+\] Lead briefing/);
      expect(starts[0]!.text).not.toContain("Use `alook inbox pull` to read your messages.");
    } finally {
      await daemon.stop();
    }
  });

  it("records each agent's actual backend in timeline rows instead of the first reported runtime", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-timeline-provider-", "bot_codex", "bot_claude", "bot_unknown");
    stubDaemonFetch({ runnerKey: "runner_test", fallback: { bots: [] } });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_timeline_provider",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, runtimeConfig) => fullFakeDriver(runtimeConfig?.runtime ?? "claude"),
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
    });

    const wake = (agentId: string, runtime: "claude" | "codex", latestSeq: number) => {
      sockets[0]!.emit("message", makeWakeFrame(agentId, {
        launchId: `launch_${agentId}`,
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
      }, runtime));
    };
    const observed = (seq: string, text: string) => [{
      seq,
      channel: "/demo#1234/general",
      sender: "@gus#1813",
      content: { text },
      time: "2026-09-07T12:00:00Z",
    }];

    try {
      sockets[0]!.emit("open");
      for (const [agentId, runtime, latestSeq] of [
        ["bot_codex", "codex", 1],
        ["bot_claude", "claude", 2],
      ] as const) {
        sockets[0]!.emit("message", JSON.stringify({
          type: "bot:added",
          botId: agentId,
          name: agentId,
          discriminator: latestSeq.toString().padStart(4, "0"),
        }));
        wake(agentId, runtime, latestSeq);
      }
      await vi.waitFor(() => expect(sessions).toHaveLength(2));

      expect(timelineRecorderHarness.providerFor?.("bot_codex")).toBe("codex");
      expect(timelineRecorderHarness.providerFor?.("bot_claude")).toBe("claude");
      expect(timelineRecorderHarness.providerFor?.("bot_unknown")).toBeNull();

      credentialProxyHarness.onInboxPullResponse?.("bot_codex", observed("#1", "codex row"));
      credentialProxyHarness.onInboxPullResponse?.("bot_claude", observed("#2", "claude row"));
      credentialProxyHarness.onInboxPullResponse?.("bot_unknown", observed("#3", "unknown row"));

      expect(readRecentEntries(join(workingDirectoryBase, "bot_codex", ".context_timeline"))[0]?.provider)
        .toBe("codex");
      expect(readRecentEntries(join(workingDirectoryBase, "bot_claude", ".context_timeline"))[0]?.provider)
        .toBe("claude");
      expect(readRecentEntries(join(workingDirectoryBase, "bot_unknown", ".context_timeline"))[0]?.provider)
        .toBeNull();
    } finally {
      await daemon.stop();
    }
  });

  it.each(["codex-app", "codex-cli", "grok", "agy"] as const)("re-emits enriched idle when terminal %s telemetry arrives after turn completion", async (backendId) => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-provider-telemetry-", "bot_1");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_telemetry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: backendId }],
      driverFor: () => fullFakeDriver(backendId),
      sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null,
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }, backendId));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

      const frames = () => sockets[0]!.frames() as any[];
      await vi.waitFor(() => expect(frames().some((frame) =>
        frame.type === "agent_activity"
        && frame.agentId === "bot_1"
        && frame.state === "idle"
        && (frame.dailyUsage === undefined || (
          frame.dailyUsage[0]?.metrics.input === null
          && frame.dailyUsage[0]?.metrics.output === null
          && frame.dailyUsage[0]?.metrics.cache === null
        ))
        && frame.quota === undefined
      )).toBe(true));

      await sessions[0]!.fire("agent_event", {
        type: "token_usage",
        turnId: "daemon-test-turn",
        source: `${backendId}_settled_usage`,
        ...(backendId === "agy" ? { identity: { source: "native:test", index: 0, occurredAt: new Date().toISOString() } } : {}),
        usage: {
          input: 20,
          output: 5,
          cache: null,
        },
      });
      if (backendId === "agy") await sessions[0]!.fire("agent_event", { type: "token_usage", source: "native:replay", usage: { input: 20, output: 5, cache: null }, identity: { source: "native:test", index: 0, occurredAt: new Date().toISOString() } });
      await sessions[0]!.fire("agent_event", {
        type: "rate_limits",
        source: `${backendId}_rate_limits_updated`,
        quota: {
          status: "available",
          sourceEpoch: "A".repeat(22),
          freshForSeconds: 300,
          limits: [{
            bucket: {
              limitId: backendId,
              product: { kind: "reported", id: backendId, displayName: backendId === "grok" ? "Grok Build" : "Codex" },
              model: { kind: "not_applicable" },
              window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour usage limit" },
            },
            usedPercent: 30,
          }],
        },
      });

      expect(frames().find((frame) => frame.type === "ready")?.timeZone)
        .toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
      await vi.waitFor(() => expect(frames().some((frame) =>
        frame.type === "agent_activity"
        && frame.agentId === "bot_1"
        && frame.state === "idle"
        && typeof frame.usageTimeZone === "string"
        && /^\d{4}-\d{2}-\d{2}$/.test(frame.usageDay ?? "")
        && frame.dailyUsage?.[0]?.metrics.input === 20
        && frame.quota?.observation?.limits?.[0]?.usedPercent === 30
      )).toBe(true));
      expect(existsSync(join(workingDirectoryBase, ".telemetry", "daily-token-usage.json"))).toBe(true);

      if (backendId === "agy") {
        await sessions[0]!.fire("agent_event", { type: "token_usage_status", source: "native", status: "unavailable" });
        await vi.waitFor(() => expect(frames().filter((frame) => frame.type === "agent_activity" && frame.state === "idle").at(-1)?.dailyUsage?.at(-1)?.metrics).toMatchObject({ input: null, output: null, cache: null }));
        const stored = () => JSON.parse(readFileSync(join(workingDirectoryBase, ".telemetry", "daily-token-usage.json"), "utf8"));
        expect(stored().bots.bot_1[0].metrics.input).toBe(20);
        const switched = vi.spyOn(AgentProcessManager.prototype, "agentBackendId").mockReturnValue("codex-cli");
        await sessions[0]!.fire("agent_event", { type: "token_usage_status", source: "native", status: "unavailable" });
        await vi.waitFor(() => expect(frames().filter((frame) => frame.type === "agent_activity" && frame.state === "idle").at(-1)?.dailyUsage?.at(-1)?.metrics.input).toBe(20));
        switched.mockRestore();
        await sessions[0]!.fire("agent_event", { type: "token_usage_status", source: "native", status: "available" });
        await vi.waitFor(() => expect(frames().filter((frame) => frame.type === "agent_activity" && frame.state === "idle").at(-1)?.dailyUsage?.at(-1)?.metrics.input).toBe(20));
        expect(stored().bots.bot_1[0].metrics.input).toBe(20);
      }
      const readyBefore = frames().filter((frame) => frame.type === "ready").length;
      await sessions[0]!.fire("agent_event", {
        type: "rate_limits",
        source: `${backendId}_rate_limits_updated`,
        quota: {
          status: "error",
          sourceEpoch: "B".repeat(22),
          code: "unauthorized",
          retryable: false,
        },
      });
      await vi.waitFor(() => expect(frames().filter((frame) => frame.type === "ready")).toHaveLength(readyBefore + 1));
      expect(frames().filter((frame) => frame.type === "ready").at(-1)?.providerQuotas).toEqual([{
        agentBackendId: backendId,
        observation: {
          status: "error",
          sourceEpoch: "B".repeat(22),
          code: "unauthorized",
          retryable: false,
        },
      }]);
    } finally {
      await daemon.stop();
    }
  });

  it.each(["pi", "agy"] as const)("uploads persisted %s token usage when the bot becomes idle", async (backendId) => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-pi-telemetry-", "bot_1");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Pi Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_pi_telemetry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: backendId }],
      driverFor: () => fullFakeDriver(backendId),
      sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null,
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_pi",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }, backendId));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("agent_event", {
        type: "token_usage",
        turnId: "daemon-test-turn",
        source: `${backendId}_step_usage`,
        ...(backendId === "agy" ? { identity: { source: "agy:native", index: 2, occurredAt: new Date().toISOString() } } : {}),
        usage: {
          input: 13,
          output: 5,
          cache: 7,
        },
      });
      if (backendId === "agy") await sessions[0]!.fire("agent_event", { type: "token_usage", source: "replay", usage: { input: 13, output: 5, cache: 7 }, identity: { source: "agy:native", index: 2, occurredAt: new Date().toISOString() } });
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

      const frames = () => sockets[0]!.frames() as any[];
      await vi.waitFor(() => expect(frames().some((frame) =>
        frame.type === "agent_activity"
        && frame.agentId === "bot_1"
        && frame.state === "idle"
        && typeof frame.usageTimeZone === "string"
        && /^\d{4}-\d{2}-\d{2}$/.test(frame.usageDay ?? "")
        && frame.dailyUsage?.[0]?.metrics.input === 13
        && frame.dailyUsage?.[0]?.metrics.output === 5
        && frame.dailyUsage?.[0]?.metrics.cache === 7
      )).toBe(true));
      expect(frames().filter((frame) => frame.type === "agent_activity" && frame.state === "idle").at(-1)?.quota).toBeUndefined();
      expect(JSON.parse(readFileSync(
        join(workingDirectoryBase, ".telemetry", "daily-token-usage.json"),
        "utf8",
      ))).toMatchObject({
        version: 1,
        bots: {
          bot_1: [{ metrics: { input: 13, output: 5, cache: 7 } }],
        },
      });
    } finally {
      await daemon.stop();
    }
  });

  it("logs and contains daily token usage persistence failures", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const logger = stubLogger();
    const workingDirectoryBase = makeTempWorkdir("daemon-telemetry-failure-", "bot_1");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_telemetry_failure",
      serverUrl: "http://server.invalid",
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
      logger,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_telemetry_failure",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("agent_event", {
        type: "token_usage",
        turnId: "daemon-test-turn",
        source: "test_invalid_usage",
        usage: { input: -1, output: 0, cache: 0 },
      });

      await vi.waitFor(() => expect(logger.calls.warn).toContainEqual([
        "root",
        "daily token usage persistence failed",
        [{ agentId: "bot_1" }],
      ]));
    } finally {
      await daemon.stop();
    }
  });

  it("opens the builtin session factory and reports host preparation failures", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daemon-builtin-session-"));
    try {
      const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: dir });
      const ctx = {
        workingDirectory: dir,
        agentId: "a1",
        standingPrompt: "",
        prompt: "",
        agentCliPath: process.execPath,
        launchId: "launch-1",
        credentialProxy: {
          broker,
          proxyUrl: "http://127.0.0.1:9/proxy",
          runnerKey: "runner-test",
          capabilities: ["send"],
        },
        config: {},
      };
      const runtimeConfig = {
        version: 1 as const,
        runtime: "codex-cli" as const,
        model: { kind: "default" as const },
        mode: { kind: "default" as const },
      };
      const session = await createBuiltinDaemonSessionFactory(vi.fn())({ agentId: "a1", ctx, runtimeConfig });
      expect(session.backend).toBe("codex-cli");
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
      await expect(createBuiltinDaemonSessionFactory()({
        agentId: "a1",
        ctx: { ...ctx, credentialProxy: undefined },
        runtimeConfig,
      })).rejects.toMatchObject({ code: "credential_proxy_required" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts the builtin Codex lane from a fresh nested daemon workspace", async () => {
    const base = mkdtempSync(join(tmpdir(), "daemon-fresh-workspace-"));
    startupSweepDirs.push(base);
    const rawLines: string[] = [];
    const stderrChunks: string[] = [];
    const workingDirectory = join(base, "daemon", "agent-fresh");
    const fakeRuntime = join(base, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    const fakeModule = join(base, "fake-codex.mjs");
    writeFileSync(fakeModule, `
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  } else if (message.method === "thread/start") {
    send({ jsonrpc: "2.0", id: message.id, result: { thread: { id: "fresh-thread" } } });
  } else if (message.method === "turn/start") {
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: "fresh-thread", turn: { id: "fresh-turn" } } });
  }
}
`);
    if (process.platform === "win32") {
      writeFileSync(fakeRuntime, `@node "%~dp0\\fake-codex.mjs" %*\r\n`);
    } else {
      writeFileSync(fakeRuntime, `#!/usr/bin/env node\nawait import(${JSON.stringify(fakeModule)});\n`);
      chmodSync(fakeRuntime, 0o755);
    }

    const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: base });
    const ctx = {
      workingDirectory,
      agentId: "agent-fresh",
      standingPrompt: "Fresh daemon instructions.",
      prompt: "",
      agentCliPath: process.execPath,
      launchId: "fresh-launch",
      credentialProxy: {
        broker,
        proxyUrl: "http://127.0.0.1:9/proxy",
        runnerKey: "runner-fresh",
        capabilities: ["send"],
      },
      config: {},
    };
    const runtimeConfig = {
      version: 1 as const,
      runtime: "codex-cli" as const,
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
      command: fakeRuntime,
    };

    const session = await createBuiltinDaemonSessionFactory(
      (_, line) => rawLines.push(line),
      (_, chunk) => stderrChunks.push(chunk),
    )({
      agentId: "agent-fresh",
      ctx,
      runtimeConfig,
    });
    const events: AgentEvent<BuiltinBackendSpecs, "codex-cli">[] = [];
    const collectEvents = (async () => {
      for await (const event of session.events) events.push(event);
    })();
    const admissionTimeoutMs = process.platform === "win32" ? 45_000 : 15_000;
    try {
      const started = session.start({ id: "first", kind: "user", text: "hello" });
      const admission = await new Promise<Awaited<typeof started>>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(
            `fresh Codex admission timed out after ${admissionTimeoutMs}ms; raw stdout: ${JSON.stringify(rawLines)}; stderr: ${JSON.stringify(stderrChunks)}; events: ${JSON.stringify(events)}`,
          ));
        }, admissionTimeoutMs);
        void started.then(
          (result) => {
            clearTimeout(timer);
            resolve(result);
          },
          (error: unknown) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });
      expect(admission).toMatchObject({ status: "accepted" });
      expect(readFileSync(join(workingDirectory, "AGENTS.md"), "utf8")).toBe("Fresh daemon instructions.");
      expect(existsSync(join(workingDirectory, "CLAUDE.md"))).toBe(false);
      expect(readFileSync(join(workingDirectory, ALOOK_RICH_FORMAT_GUIDE_FILENAME), "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      expect(readFileSync(join(workingDirectory, ALOOK_DOC_GUIDE_FILENAME), "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readFileSync(join(workingDirectory, ALOOK_MEMORY_GUIDE_FILENAME), "utf8")).toBe(ALOOK_MEMORY_GUIDE_CONTENT);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
      await session.closed;
      await collectEvents;
      // `session.closed` is a teardown ownership boundary: the spawned shell and
      // every runtime descendant must have released the workspace by this point.
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("routes follow watchdog expiry through the manager, resets on followed wake, and stops on agent:stop/daemon stop", async () => {
    const sockets: FakeSocket[] = [];
    const followClock = makeFakeFollowClock();
    const deliver = vi.spyOn(AgentProcessManager.prototype, "deliver");
    vi.spyOn(CredentialBroker.prototype, "check").mockReturnValue({
      ok: true,
      reg: {
        agentId: "bot_1",
        launchId: "launch_1",
        capabilities: new Set(["send"]),
        voucherFile: "/unused",
        runnerKey: "runner_test",
      },
    } as never);
    stubDaemonFetch({
      passthroughProxyUrl: "",
      runnerKey: "runner_test",
      bots: [{ id: "bot_1", name: "Bot", discriminator: "0001", runtime: "mock" }],
      follows: {
        bot_1: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
      },
    });

    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: capturingSessionFactory(sessions),
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
    });

    const wakeAcked = (launchId: string) => sockets[0]!.frames().some((frame) =>
      frame.type === "agent_wake_ack" && frame.launchId === launchId && frame.status === "ok");
    const stopAcked = () => sockets[0]!.frames().some((frame) =>
      frame.type === "agent_stopped_ack" && frame.agentId === "bot_1" && frame.status === "ok");
    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(followClock.timers.length).toBeGreaterThanOrEqual(1));
      expect(followClock.timers[0]!.delay).toBe(5 * 60_000);

      // First watchdog fire -> delivers follow prompt; after turn ends, arms at 15m.
      followClock.timers[0]!.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(1));
      expect(followDeliveries()[0]).toEqual(["bot_1", expect.objectContaining({
        text: expect.stringContaining("/demo#1234/general"),
      })]);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(followClock.timers.at(-1)?.delay).toBe(15 * 60_000));

      // Incoming wake on followed channel resets backoff back to 5m once idle again.
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 11 },
      }, "mock"));
      await vi.waitFor(() => expect(wakeAcked("launch_1")).toBe(true));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(followClock.timers.at(-1)?.delay).toBe(5 * 60_000));

      // agent:stop cancels local follow timer.
      const beforeStopTimer = followClock.timers.at(-1)!;
      sockets[0]!.emit("message", JSON.stringify({ type: "agent:stop", agentId: "bot_1" }));
      await vi.waitFor(() => expect(stopAcked()).toBe(true));
      expect(beforeStopTimer.cancelled).toBe(true);

      await daemon.stop();
      expect(followDeliveries()).toHaveLength(1);
    } finally {
      // stop is idempotent enough for the failure path and keeps the loopback
      // server from leaking if an assertion above throws early.
      await daemon.stop();
    }
  });

  it("trips the 3-consecutive-error follow circuit breaker on failed turn_completed events without resetting on onTurnCompleted", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-follow-err-", "bot_err");
    const sockets: FakeSocket[] = [];
    const followClock = makeFakeFollowClock();
    const deliver = vi.spyOn(AgentProcessManager.prototype, "deliver");
    stubDaemonFetch({
      passthroughProxyUrl: "",
      runnerKey: "runner_test",
      bots: [{ id: "bot_err", name: "BotErr", discriminator: "0002", runtime: "mock" }],
      follows: {
        bot_err: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
      },
    });

    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_err",
      serverUrl: "http://server.invalid",
      workingDirectoryBase,
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: capturingSessionFactory(sessions),
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
    });

    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));
    const activeTimers = followClock.activeTimers;
    const fireFailedTurn = async () => {
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn",
        commandIds: [],
        result: {
          outcome: "failed",
          error: { category: "runtime", code: "turn_failed", message: "simulated runtime failure", retryable: false },
        },
      });
    };

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(5 * 60_000);

      // Failure #1 -> backoff advances to 15m.
      const t1 = activeTimers()[0]!;
      t1.cancelled = true;
      t1.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(1));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await fireFailedTurn();
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(15 * 60_000);

      // Failure #2 -> backoff advances to 30m.
      const t2 = activeTimers()[0]!;
      t2.cancelled = true;
      t2.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(2));
      await fireFailedTurn();
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(30 * 60_000);

      // Failure #3 -> circuit breaker trips; no 4th timer is armed.
      const t3 = activeTimers()[0]!;
      t3.cancelled = true;
      t3.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(3));
      await fireFailedTurn();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(activeTimers()).toHaveLength(0);
      expect(followDeliveries()).toHaveLength(3);

      // Clean turn after an incoming wake clears the circuit breaker and re-arms at 5m.
      sockets[0]!.emit("message", makeWakeFrame("bot_err", {
        launchId: "launch_recover",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 12 },
      }, "mock"));
      await vi.waitFor(() => expect(deliver.mock.calls.length).toBeGreaterThanOrEqual(4));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(5 * 60_000);
    } finally {
      await daemon.stop();
    }
  });

  it("resets self-sleep only for newer wakes and suspends it while an agent works", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    // The real driver SDK prepares the agent directory before session_started.
    // This test uses a fake session, so reproduce that precondition explicitly.
    const workingDirectoryBase = makeTempWorkdir("daemon-self-sleep-", "bot_1");
    const timers: Array<{
      callback: () => void;
      delayMs: number;
      cancelled: boolean;
      handle: ReturnType<typeof setTimeout>;
    }> = [];
    const clock: DaemonSelfSleepClock = {
      setTimer: (callback, delayMs) => {
        const handle = { unref() {} } as ReturnType<typeof setTimeout>;
        timers.push({ callback, delayMs, cancelled: false, handle });
        return handle;
      },
      clearTimer: (handle) => {
        const timer = timers.find((candidate) => candidate.handle === handle);
        if (timer) timer.cancelled = true;
      },
    };
    const onSelfSleep = vi.fn();
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_self_sleep",
      serverUrl: "http://server.invalid",
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
      onSelfSleep,
      selfSleepClock: clock,
    });
    const wake = (seq: number) => sockets[0]!.emit("message", makeWakeFrame("bot_1", {
      launchId: `launch_${seq}`,
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: seq },
    }));
    const wakeAckCount = (seq: number) => sockets[0]!.frames()
      .filter((frame) => frame.type === "agent_wake_ack" && frame.launchId === `launch_${seq}` && frame.status === "ok")
      .length;
    const activityCount = (state: "running" | "idle") => sockets[0]!.frames()
      .filter((frame) => frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === state)
      .length;

    try {
      expect(timers).toHaveLength(1);
      expect(timers[0]?.delayMs).toBe(DAEMON_SELF_SLEEP_TIMEOUT_MS);
      sockets[0]!.emit("open");
      wake(1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await vi.waitFor(() => expect(wakeAckCount(1)).toBe(1));
      await vi.waitFor(() => expect(activityCount("running")).toBe(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(timers).toHaveLength(2));
      expect(timers.slice(0, 2).every((timer) => timer.cancelled)).toBe(true);

      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });
      await vi.waitFor(() => expect(activityCount("idle")).toBe(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(timers).toHaveLength(3));
      expect(timers[2]?.cancelled).toBe(false);

      wake(2);
      await vi.waitFor(() => expect(wakeAckCount(2)).toBe(1));
      await vi.waitFor(() => expect(timers.length).toBeGreaterThanOrEqual(4));
      expect(timers[2]?.cancelled).toBe(true);
      expect(timers[3]?.cancelled).toBe(false);
      timers[2]?.callback();
      expect(onSelfSleep).not.toHaveBeenCalled();
    } finally {
      await daemon.stop();
    }
  });

  it("supplies only the canonical default FSM snapshot source and status path", async () => {
    const sockets: FakeSocket[] = [];
    const root = makeTempWorkdir("daemon-diagnostic-sources-");
    const onDiagnosticSources = vi.fn();
    vi.stubEnv("ALOOK_FSM_TRACE", "");
    stubDaemonFetch({ fallback: { bots: [] } });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_diagnostics_sources",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      fsmTraceDir: root,
      statusFilePath: join(root, "status.json"),
      onDiagnosticSources,
    });

    try {
      expect(onDiagnosticSources).toHaveBeenCalledOnce();
      const sources = onDiagnosticSources.mock.calls[0]![0] as Record<string, unknown>;
      expect(Object.keys(sources).sort()).toEqual(["fsmTraceSource", "statusFilePath"]);
      expect(sources.statusFilePath).toBe(join(root, "status.json"));
      expect(sources.fsmTraceSource).toEqual(expect.objectContaining({
        openSnapshot: expect.any(Function),
      }));
    } finally {
      await daemon.stop();
    }
  });

  it("uses one clock sample for status writtenAt and agent progress ages", async () => {
    const sockets: FakeSocket[] = [];
    const root = makeTempWorkdir("daemon-status-clock-");
    const statusFilePath = join(root, "status.json");
    const projectionTimes: number[] = [];
    let nowMs = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => ++nowMs);
    vi.spyOn(AgentProcessManager.prototype, "statusProjection").mockImplementation((sampledNowMs) => {
      projectionTimes.push(sampledNowMs);
      return [];
    });
    stubDaemonFetch({ fallback: { bots: [] } });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_status_clock",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      statusFilePath,
    });

    try {
      const snapshot = JSON.parse(readFileSync(statusFilePath, "utf8")) as { writtenAt: number };
      expect(projectionTimes).toHaveLength(1);
      expect(snapshot.writtenAt).toBe(projectionTimes[0]);
    } finally {
      await daemon.stop();
    }
  });

  it("writes machine-bound bot totals after warmup and keeps bot pushes in sync", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const root = makeTempWorkdir("daemon-status-summary-");
    const statusFilePath = join(root, "status.json");
    stubDaemonFetch({
      bots: [
        { id: "bot_1", name: "One", discriminator: "0001" },
        { id: "bot_2", name: "Two", discriminator: "0002" },
      ],
      fallback: {},
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_status_summary",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      statusFilePath,
      workingDirectoryBase: root,
      tickIntervalMs: 1_000_000,
    });

    try {
      expect(JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary).toEqual({
        total: null,
        running: 0,
      });

      sockets[0].emit("open");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary).toEqual({
        total: 2,
        running: 0,
      });

      sockets[0].emit("message", JSON.stringify({
        type: "bot:added",
        botId: "bot_3",
        name: "Three",
        discriminator: "0003",
      }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary.total).toBe(3);

      sockets[0].emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_2" }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary.total).toBe(2);
    } finally {
      await daemon.stop();
      vi.useRealTimers();
    }
  });

  it("counts manager-owned sessions across bot removal and physical exit", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const root = makeTempWorkdir("daemon-status-running-", "bot_1", "bot_2");
    const statusFilePath = join(root, "status.json");
    stubDaemonFetch({
      bots: [
        { id: "bot_1", name: "One", discriminator: "0001" },
        { id: "bot_2", name: "Two", discriminator: "0002" },
      ],
      runnerKey: "runner_test",
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_status_running",
      sessionFactory: capturingSessionFactory(sessions),
      statusFilePath,
      workingDirectoryBase: root,
      tickIntervalMs: 1_000_000,
    });
    const summary = () => JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary;
    const wake = (agentId: string, latestSeq: number) => sockets[0].emit("message", makeWakeFrame(agentId, {
      launchId: `launch_${latestSeq}`,
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
    }));

    try {
      sockets[0].emit("open");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 2, running: 0 });

      wake("bot_1", 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 2, running: 1 });

      sockets[0].emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_1" }));
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 0 });

      wake("bot_2", 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 1 });

      await sessions[1]!.fire("exit");
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 0 });
    } finally {
      await daemon.stop();
      vi.useRealTimers();
    }
  });

  it("marks a deferred roster fetch authoritative after warmup exhaustion", async () => {
    vi.useFakeTimers();
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const root = makeTempWorkdir("daemon-status-deferred-roster-", "bot_1");
    const statusFilePath = join(root, "status.json");
    let allowRoster = false;
    stubDaemonFetch({
      runnerKey: "runner_test",
      routes: [["/api/community/daemon/bots", () => allowRoster
        ? { bots: [{ id: "bot_1", name: "One", discriminator: "0001" }] }
        : Response.json({ error: "unavailable" }, { status: 503 })]],
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_status_deferred_roster",
      sessionFactory: capturingSessionFactory(sessions),
      statusFilePath,
      workingDirectoryBase: root,
      tickIntervalMs: 1_000_000,
    });
    const summary = () => JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary;

    try {
      sockets[0].emit("open");
      await vi.advanceTimersByTimeAsync(35_000);
      expect(summary()).toEqual({ total: null, running: 0 });

      allowRoster = true;
      sockets[0].emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_deferred",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 1 });
    } finally {
      await daemon.stop();
      vi.useRealTimers();
    }
  });

  it("consumes diagnostics before Router and invokes the injected handler once", async () => {
    const sockets: FakeSocket[] = [];
    const routerEntry = spyOnRouterCommandEntry();
    const handleDiagnosticCommand = vi.fn(async () => {});
    const reportDiagnosticFailure = vi.fn(async () => {});
    stubDaemonFetch({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_diagnostics",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      handleDiagnosticCommand,
      reportDiagnosticFailure,
    });
    sockets[0].emit("open");
    const command = {
      type: "diagnostics:collect",
      reportId: "dbr_0123456789abcdef",
      agentId: "bot_1",
      fromMs: 1_700_000_000_000,
      deadlineAt: 1_700_087_000_000,
    };

    sockets[0].emit("message", JSON.stringify(command));

    await vi.waitFor(() => expect(handleDiagnosticCommand).toHaveBeenCalledOnce());
    expect(handleDiagnosticCommand).toHaveBeenCalledWith(command);
    expect(reportDiagnosticFailure).not.toHaveBeenCalled();
    expect(routerEntry).not.toHaveBeenCalledWith(command);
    expect(fakeDriver.start).not.toHaveBeenCalled();
    expect(fakeDriver.stop).not.toHaveBeenCalled();
    await daemon.stop();
  });

  it("advertises and consumes machine:stop before bot observers and AgentRouter", async () => {
    const sockets: FakeSocket[] = [];
    const routerEntry = spyOnRouterCommandEntry();
    const onStopRequested = vi.fn();
    stubDaemonFetch({ fallback: { bots: [] } });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_remote_stop",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      onStopRequested,
    });
    sockets[0].emit("open");
    await vi.waitFor(() => expect(sockets[0].frames())
      .toContainEqual(expect.objectContaining({ type: "ready", capabilities: expect.arrayContaining(["machine-stop-v1"]) })));
    sockets[0].emit("message", JSON.stringify({ type: "machine:stop" }));
    await vi.waitFor(() => expect(onStopRequested).toHaveBeenCalledOnce());
    expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:stop" }));
    expect(fakeDriver.start).not.toHaveBeenCalled();
    await daemon.stop();
  });

  it.each(["success", "failure"] as const)("consumes machine:refresh before bot routing on %s", async (outcome) => {
    const sockets: FakeSocket[] = [];
    const routerEntry = spyOnRouterCommandEntry();
    const handleRefresh = vi.fn(async () => { if (outcome === "failure") throw new Error("PRIVATE_REFRESH_DETAIL"); });
    stubDaemonFetch({ fallback: { bots: [] } });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_refresh_fixture",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      handleRefresh,
    });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", JSON.stringify({ type: "machine:refresh" }));
      await vi.waitFor(() => expect(handleRefresh).toHaveBeenCalledExactlyOnceWith());
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:refresh" }));
      expect(fakeDriver.start).not.toHaveBeenCalled();
      expect(sockets[0].sent.join("")).not.toContain("PRIVATE_REFRESH_DETAIL");
    } finally { await daemon.stop(); }
  });

  it("consumes machine:update before bot observers and AgentRouter", async () => {
    const sockets: FakeSocket[] = [];
    const routerEntry = spyOnRouterCommandEntry();
    const handleSelfUpdate = vi.fn(async () => {});
    stubDaemonFetch({ fallback: { bots: [] } });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_self_update",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      handleSelfUpdate,
    });
    sockets[0].emit("open");

    sockets[0].emit("message", JSON.stringify({ type: "machine:update" }));

    await vi.waitFor(() => expect(handleSelfUpdate).toHaveBeenCalledOnce());
    expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:update" }));
    await daemon.stop();
  });

  it.each([
    ["missing", undefined],
    ["sync throw", vi.fn(() => { throw new Error("private sync detail"); })],
    ["async reject", vi.fn(async () => { throw new Error("private async detail"); })],
  ])("keeps %s diagnostics handler failure out of Router/Manager/FSM", async (_label, handler) => {
    const sockets: FakeSocket[] = [];
    const routerEntry = spyOnRouterCommandEntry();
    const reportDiagnosticFailure = vi.fn(async () => {});
    const startCalls = fakeDriver.start.mock.calls.length;
    const stopCalls = fakeDriver.stop.mock.calls.length;
    stubDaemonFetch({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_diagnostics_failure",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      handleDiagnosticCommand: handler,
      reportDiagnosticFailure,
    });
    sockets[0].emit("open");

    sockets[0].emit("message", JSON.stringify({
      type: "diagnostics:collect",
      reportId: "dbr_0123456789abcdef",
      agentId: "bot_1",
      fromMs: 1_700_000_000_000,
      deadlineAt: 1_700_087_000_000,
    }));

    await vi.waitFor(() => expect(reportDiagnosticFailure).toHaveBeenCalledOnce());
    expect(reportDiagnosticFailure).toHaveBeenCalledWith({
      reportId: "dbr_0123456789abcdef",
      failureCode: "diagnostics_unavailable",
    });
    expect(JSON.stringify(reportDiagnosticFailure.mock.calls)).not.toMatch(/private|detail/);
    expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "diagnostics:collect" }));
    expect(fakeDriver.start.mock.calls).toHaveLength(startCalls);
    expect(fakeDriver.stop.mock.calls).toHaveLength(stopCalls);
    await daemon.stop();
  });

  it("dials the WS control plane with Authorization: Bearer <machineKey>", async () => {
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_abc123",
      serverWsUrl: "ws://example/control",
      runtimeReport: [],
      driverFor: () => fakeDriver,
    });
    expect(sockets.length).toBe(1);
    // No URL-token path anymore — the credential travels only in the header.
    expect(sockets[0].url).toBe("ws://example/control");
    expect(sockets[0].headers.Authorization).toBe("Bearer cmk_abc123");
    await daemon.stop();
  });

  it("reports machine default plans for new backends on connect without launching bots", async () => {
    const sockets: FakeSocket[] = [];
    stubDaemonFetch({ fallback: { bots: [], attempted: 0 } });
    const backends = ["cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const;
    const reader = vi.fn(async (_backend: string) => ({ status: "available" as const, sourceEpoch: "A".repeat(22), planName: "Pro", freshForSeconds: 300, limits: [] }));
    const daemon = await makeTestDaemon(sockets, { machineKey: "cmk_machine_plans", runtimeReport: [...backends.map((id) => ({ id, status: "healthy" as const })), { id: "pi", status: "healthy" as const }],
      driverFor: () => fakeDriver, providerQuotaReader: reader });
    try {
      reader.mockClear();
      sockets[0].emit("open");
      const quotaFrames = () => (sockets[0].frames() as any[]).filter((frame) => frame.type === "ready" && frame.providerQuotas?.length);
      await vi.waitFor(() => expect(quotaFrames()).toHaveLength(backends.length));
      expect(quotaFrames().every((frame) => frame.providerQuotas.length === 1)).toBe(true);
      expect(reader.mock.calls.map((args) => args[0]).sort()).toEqual([...backends].sort());
      expect(fakeDriver.start).not.toHaveBeenCalled();
    } finally { await daemon.stop(); }
  });

  it("ages saved quota on reconnect and never refreshes other backends when one machine read fails", async () => {
    const sockets: FakeSocket[] = [];
    stubDaemonFetch({ fallback: { bots: [], attempted: 0 } });
    let pending = false;
    let resolveQuota!: (quota: import("@alook/shared").ProviderQuotaObservation) => void;
    const wait = { promise: new Promise<import("@alook/shared").ProviderQuotaObservation>((resolve) => { resolveQuota = resolve; }), resolve: (quota: import("@alook/shared").ProviderQuotaObservation) => resolveQuota(quota) };
    const reader = vi.fn(async (backend: string) => {
      if (pending && backend === "copilot") return wait.promise;
      if (pending) return null;
      return { status: "available" as const, sourceEpoch: "A".repeat(22), planName: "Pro", freshForSeconds: 300, limits: [] };
    });
    const daemon = await makeTestDaemon(sockets, { machineKey: "cmk_aged_plans", runtimeReport: [{ id: "copilot", status: "healthy" }, { id: "cursor", status: "healthy" }], driverFor: () => fakeDriver, providerQuotaReader: reader });
    try {
      sockets[0].emit("open");
      const ready = () => (sockets[0].frames() as any[]).filter((frame) => frame.type === "ready");
      await vi.waitFor(() => expect(ready().filter((frame) => frame.providerQuotas.length)).toHaveLength(2));
      pending = true;
      const originalNow = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow() + 120_000);
      const count = ready().length;
      sockets[0].emit("open");
      await drainEventTasks();
      const reconnect = ready()[count];
      expect(reconnect.providerQuotas).toHaveLength(2);
      expect(reconnect.providerQuotas.every((item: any) => item.observation.freshForSeconds <= 180)).toBe(true);
      wait.resolve({ status: "error", sourceEpoch: "A".repeat(22), code: "network", retryable: true });
      await drainEventTasks();
      expect(ready().at(-1).providerQuotas).toEqual([{ agentBackendId: "copilot", observation: { status: "error", sourceEpoch: "A".repeat(22), code: "network", retryable: true } }]);
      clock.mockRestore();
    } finally { wait.resolve({ status: "error", sourceEpoch: "A".repeat(22), code: "network", retryable: true }); await daemon.stop(); }
  });

  it("pauses agy background quota polling on unauthorized across reconnects and failed turns until a successful turn", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-agy-auth-backoff-", "bot_1");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Agy Bot", discriminator: "0001" }] });
    let agyObservation: import("@alook/shared").ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const reader = vi.fn(async (_backend: string) => agyObservation);
    let sendCount = 0;
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_agy_auth_backoff",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "agy", status: "healthy" }],
      driverFor: () => fullFakeDriver("agy"),
      sessionFactory: capturingSessionFactory(sessions, { onSend: () => { sendCount += 1; } }),
      providerQuotaReader: reader,
      workingDirectoryBase,
    });
    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));

      // Reconnect must NOT re-poll agy while auth backoff is active.
      sockets[0]!.emit("open");
      await drainEventTasks();
      expect(reader).toHaveBeenCalledTimes(1);

      // Wake a turn that fails: idle transition must NOT re-poll agy.
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_fail",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }, "agy"));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn",
        commandIds: [],
        result: {
          outcome: "failed",
          error: { category: "runtime", code: "turn_failed", message: "auth failed", retryable: false },
        },
      });
      await vi.waitFor(() => expect(
        sockets[0]!.sent
          .map((frame) => JSON.parse(frame))
          .some((frame) => frame.type === "agent_activity" && frame.state === "idle"),
      ).toBe(true));
      await drainEventTasks();
      expect(reader).toHaveBeenCalledTimes(1);

      // Once re-authenticated, a successful turn clears the backoff and the idle transition re-polls agy.
      agyObservation = {
        status: "available",
        sourceEpoch: "A".repeat(22),
        freshForSeconds: 300,
        limits: [],
      };
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "agy", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_ok",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 2 },
      }));
      await vi.waitFor(() => expect(sendCount).toBe(1));
      await sessions[0]!.fire("agent_event", {
        type: "turn_started",
        turnId: "daemon-test-turn-2",
        commandIds: [],
      });
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn-2",
        commandIds: [],
        result: { outcome: "success" },
      });
      await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(2));
      const readyFrames = () => sockets[0]!.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "ready" && frame.providerQuotas?.length);
      await vi.waitFor(() => expect(readyFrames().at(-1)?.providerQuotas).toEqual([{
        agentBackendId: "agy",
        observation: expect.objectContaining({ status: "available", sourceEpoch: "A".repeat(22) }),
      }]));
    } finally {
      await daemon.stop();
    }
  });

  it("includes hostname/os/arch/daemonVersion/deviceFingerprint in the ready frame", async () => {
    const sockets: FakeSocket[] = [];
    const deviceFingerprint = "c".repeat(64);
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_zzz",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      hostname: "my-mac",
      platform: "darwin",
      arch: "arm64",
      daemonVersion: "1.2.3",
      osRelease: "23.0.0",
      deviceFingerprint,
    });
    sockets[0].emit("open");
    const ready = sockets[0].sent
      .map((s) => JSON.parse(s))
      .find((f: any) => f.type === "ready");
    expect(ready).toBeDefined();
    // Fields are spread FLAT into the frame so it validates against
    // HostReadyMessageSchema in @alook/shared (see WsControlChannel).
    expect(ready).toMatchObject({
      type: "ready",
      hostname: "my-mac",
      platform: "darwin",
      arch: "arm64",
      daemonVersion: "1.2.3",
      osRelease: "23.0.0",
      deviceFingerprint,
    });
    await daemon.stop();
  });

  it("exposes a non-empty credential proxy URL (proxy is always started)", async () => {
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_x",
      runtimeReport: [],
      driverFor: () => fakeDriver,
    });
    expect(daemon.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    await daemon.stop();
  });

  it("projects validated property metadata into the daemon audit event", async () => {
    const sockets: FakeSocket[] = [];
    const reportAudit = vi.spyOn(WsControlChannel.prototype, "reportBotAuditEvent");
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_property_audit",
      runtimeReport: [],
      driverFor: () => fakeDriver,
    });

    expect(credentialProxyHarness.onProxyRequest).toBeDefined();
    credentialProxyHarness.onProxyRequest?.(
      "bot_1",
      "PUT",
      "/api/community/messages/resolve/properties",
      { propertyType: "mark" },
      "messagePropertySet",
    );
    expect(reportAudit).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "bot_1",
      event: {
        kind: "cli_invocation",
        payload: { subcommand: "messagePropertySet", propertyType: "mark" },
      },
    }));

    reportAudit.mockClear();
    credentialProxyHarness.onProxyRequest?.(
      "bot_1",
      "POST",
      "/api/community/messages/resolve/properties",
      undefined,
      null,
    );
    expect(reportAudit).not.toHaveBeenCalled();
    await daemon.stop();
  });

  it("wires inbox observation failures to one bounded redacted daemon warning", async () => {
    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_observation_warning",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      logger,
    });

    expect(credentialProxyHarness.onInboxPullObservationError).toBeTypeOf("function");
    credentialProxyHarness.onInboxPullObservationError?.({
      agentId: "agent-1",
      reason: "invalid_json",
      contentEncoding: "gzip",
      body: "private message body",
      authorization: "Bearer private-runner-key",
    });

    const warnings = logger.calls.warn.filter(([, message]) => message === "inbox pull timeline observation failed");
    expect(warnings).toEqual([[
      "root",
      "inbox pull timeline observation failed",
      [{ agentId: "agent-1", reason: "invalid_json", contentEncoding: "gzip" }],
    ]]);
    expect(JSON.stringify(warnings)).not.toContain("private");
    expect(JSON.stringify(warnings)).not.toContain("Bearer");
    await daemon.stop();
  });

  it("records pulled messages and forwards inbox pull settlement with pullToken to doorbell", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "timeline-invalid-token-"));
    startupSweepDirs.push(workingDirectoryBase);
    const recordPullSettled = vi.spyOn(WsControlChannel.prototype, "recordPullSettled");
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_invalid_observation_token",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      workingDirectoryBase,
    });
    const messages = [{
      seq: "#1",
      channel: "/demo#1234/general",
      sender: "@gus#1813",
      content: { text: "ownerless" },
      time: "2026-08-24T12:00:00Z",
    }];

    credentialProxyHarness.onInboxPullResponse?.("bot_1", messages, "invalid-token");
    credentialProxyHarness.onInboxPullResponse?.("bot_1", messages);
    credentialProxyHarness.onInboxPullSettled?.("bot_1", "invalid-token", { hasMore: false, emptyPull: false, drained: true });

    expect(timelineRecorderHarness.pulls.map((pull) => pull.owner)).toEqual([null, null]);
    expect(recordPullSettled).not.toHaveBeenCalled();
    const pullToken = credentialProxyHarness.onInboxPullStart?.("bot_1") as { pullToken: { epoch: number; dirtyVersion: number } };
    credentialProxyHarness.onInboxPullSettled?.("bot_1", pullToken, { hasMore: false, emptyPull: false, drained: true });
    expect(recordPullSettled).toHaveBeenCalledOnce();
    expect(recordPullSettled).toHaveBeenCalledWith(
      "bot_1",
      pullToken.pullToken,
      { hasMore: false, drained: true },
    );
    await daemon.stop();
  });

  it("starts the timeline sweep immediately without awaiting its completion", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "timeline-startup-"));
    startupSweepDirs.push(workingDirectoryBase);
    let resolveSweep!: () => void;
    timelineSweepHarness.setImplementation(() => new Promise<void>((resolve) => { resolveSweep = resolve; }));

    const daemonPromise = makeTestDaemon(sockets, {
      machineKey: "cmk_sweep",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      workingDirectoryBase,
    });

    expect(timelineSweepHarness.calls).toEqual([workingDirectoryBase]);
    const daemon = await daemonPromise;
    expect(timelineSweepHarness.calls).toEqual([workingDirectoryBase]);
    resolveSweep();
    await daemon.stop();
  });

  it("observes a rejected timeline sweep with one static safe warning and still becomes ready", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "timeline-startup-"));
    startupSweepDirs.push(workingDirectoryBase);
    const logger = stubLogger();
    timelineSweepHarness.setImplementation(() => Promise.reject(
      new Error(`private failure at ${workingDirectoryBase}/agent-secret`),
    ));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_sweep_reject",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      workingDirectoryBase,
      logger,
    });
    await vi.waitFor(() => {
      expect(logger.calls.warn.filter(([, message]) => message === "timeline startup sweep failed")).toHaveLength(1);
    });
    const warning = logger.calls.warn.find(([, message]) => message === "timeline startup sweep failed");
    expect(warning).toEqual(["root", "timeline startup sweep failed", []]);
    expect(JSON.stringify(warning)).not.toContain(workingDirectoryBase);
    expect(JSON.stringify(warning)).not.toContain("private failure");

    sockets[0].emit("open");
    expect(sockets[0].sent.map((frame) => JSON.parse(frame)).some((frame) => frame.type === "ready")).toBe(true);
    await daemon.stop();
  });
});

describe("createDaemon — terminal usage shutdown contract", () => {
  function gate<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((finish) => { resolve = finish; });
    return { promise, resolve };
  }

  async function setup(extra: Partial<Parameters<typeof createDaemon>[0]> = {}, backend: BuiltinBackendId = "agy") {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const logger = stubLogger();
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-terminal-contract-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    mkdirSync(join(workingDirectoryBase, "bot_2"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }, { id: "bot_2", name: "Bot2", discriminator: "0002" }] });
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_terminal_contract",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: backend }],
      driverFor: () => fullFakeDriver(backend),
      sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null,
      workingDirectoryBase,
      logger,
      ...extra,
    });
    sockets[0]!.emit("open");
    const wake = (agentId = "bot_1", latestSeq = 1) => sockets[0]!.emit("message", JSON.stringify({
      type: "agent:wake",
      agentId,
      config: { version: 1, runtime: backend, model: { kind: "default" }, mode: { kind: "default" } },
      launchId: "launch_terminal",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
    }));
    return { daemon, sockets, sessions, logger, workingDirectoryBase, wake };
  }

  it("piggybacks native model snapshots on existing heartbeat, idle and every resync state", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const ctx = await setup({ activityReassertMs: 500 }, "codex-cli");
    const frames = () => ctx.sockets[0]!.sent.map(frame => JSON.parse(frame));
    try {
      ctx.wake();
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
      await vi.waitFor(() => expect(frames().some(frame => frame.type === "agent_activity" && frame.state === "running")).toBe(true));
      const session = ctx.sessions[0]!;
      const snapshot = session.snapshot.bind(session);
      const observedModel = { model: "native-served", source: "response" as const, responseId: "native-response", observedAt: Date.now() };
      vi.spyOn(session, "snapshot").mockImplementation(() => ({ ...snapshot(), observedModel }));
      const before = frames().filter(frame => frame.type === "agent_activity").length;
      await session.fire("agent_event", { type: "model_observed", observation: observedModel, attribution: { scope: "root" } });
      await drainEventTasks();
      expect(frames().filter(frame => frame.type === "agent_activity")).toHaveLength(before);
      await vi.waitFor(() => expect(frames().some(frame => frame.type === "agent_activity" && frame.state === "running" && frame.modelObservation?.model === "native-served")).toBe(true), { timeout: 6_500 });
      const live = vi.spyOn(AgentProcessManager.prototype, "liveAgentActivities");
      const current = vi.spyOn(AgentProcessManager.prototype, "agentActivity");
      for (const state of ["starting", "running", "stopping", "idle"] as const) {
        live.mockReturnValue([{ agentId: "bot_1", state }]);
        current.mockReturnValue(state);
        const activities = await resync.mock.calls[0]![0]().activities;
        expect(activities).toMatchObject([{ agentId: "bot_1", state, modelObservation: { model: "native-served", responseId: "native-response" } }]);
      }
      live.mockRestore();
      current.mockRestore();
      await session.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(frames().some(frame => frame.type === "agent_activity" && frame.state === "idle" && frame.modelObservation?.model === "native-served")).toBe(true));
      expect(frames().some(frame => frame.type === "agent_model")).toBe(false);
    } finally { await ctx.daemon.stop(); }
  });

  it.each(["claude", "cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const)("keeps %s turns and activity live while background quota is pending", async (backend) => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const quota = gate<null>();
    const reader = vi.fn(() => quota.promise);
    const ctx = await setup({ runtimeReport: [{ id: backend, status: "healthy" }], providerQuotaReader: reader }, backend);
    const frames = () => ctx.sockets[0]!.sent.map((frame) => JSON.parse(frame));
    try {
      await vi.waitFor(() => expect(reader).toHaveBeenCalledWith(backend));
      ctx.wake();
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
      await vi.waitFor(() => expect(frames().some((frame) => frame.type === "agent_activity" && frame.state === "running")).toBe(true));
      await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(frames().at(-1)).toMatchObject({ type: "agent_activity", state: "idle" }));
      let resynced = false;
      const activities = Promise.resolve(resync.mock.calls[0]![0]().activities).then((snapshot) => { resynced = true; return snapshot; });
      await vi.waitFor(() => expect(resynced).toBe(true));
      expect(await activities).toMatchObject([{ agentId: "bot_1", state: "idle" }]);
      const send = vi.spyOn(ctx.sessions[0]!, "send");
      const previousFrames = ctx.sockets[0]!.sent.length;
      ctx.wake("bot_1", 2);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await ctx.sessions[0]!.fire("agent_event", { type: "turn_started", turnId: "next-turn", commandIds: [send.mock.calls[0]![0].id] });
      await vi.waitFor(() => expect(frames().slice(previousFrames).some((frame) => frame.type === "agent_activity" && frame.state === "running")).toBe(true));
      expect(ctx.sessions).toHaveLength(1);
    } finally { quota.resolve(null); await ctx.daemon.stop(); }
  });

  it("omits idle persistent resident bots from quota-resend ready.runningAgents while preserving genuinely working bots", async () => {
    let epoch = 0;
    const reader = vi.fn(async () => ({
      status: "available" as const,
      sourceEpoch: `${++epoch}`.padStart(22, "0"),
      freshForSeconds: 300,
      limits: [],
    }));
    const ctx = await setup({ runtimeReport: [{ id: "claude", status: "healthy" }], providerQuotaReader: reader }, "claude");
    const frames = () => ctx.sockets[0]!.sent.map((frame) => JSON.parse(frame));
    const quotaReadys = () => frames().filter((frame) => frame.type === "ready" && Array.isArray(frame.providerQuotas) && frame.providerQuotas.length > 0);
    try {
      await vi.waitFor(() => expect(quotaReadys().length).toBeGreaterThanOrEqual(1));
      ctx.wake("bot_1", 1);
      ctx.wake("bot_2", 1);
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
      await vi.waitFor(() => {
        const running = new Set(frames().filter((f) => f.type === "agent_activity" && f.state === "running").map((f) => f.agentId));
        expect(running.has("bot_1") && running.has("bot_2")).toBe(true);
      });

      const beforeIdleResends = quotaReadys().length;
      await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(quotaReadys().length).toBeGreaterThan(beforeIdleResends));
      expect(quotaReadys().at(-1)?.runningAgents).toEqual(["bot_2"]);

      const beforeSecondIdleResends = quotaReadys().length;
      await ctx.sessions[1]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(quotaReadys().length).toBeGreaterThan(beforeSecondIdleResends));
      expect(quotaReadys().at(-1)?.runningAgents).toEqual([]);
    } finally {
      await ctx.daemon.stop();
    }
  });

  it("does not block daemon.stop() on a pending background provider quota poll", async () => {
    const quota = gate<null>();
    const reader = vi.fn(() => quota.promise);
    const ctx = await setup({ runtimeReport: [{ id: "claude", status: "healthy" }], providerQuotaReader: reader }, "claude");
    try {
      await vi.waitFor(() => expect(reader).toHaveBeenCalledWith("claude"));
      await expect(Promise.race([
        ctx.daemon.stop().then(() => "stopped"),
        new Promise((resolve) => setTimeout(() => resolve("timed_out"), 2_000)),
      ])).resolves.toBe("stopped");
    } finally {
      quota.resolve(null);
      await ctx.daemon.stop();
    }
  });

  it.each([false, true])("closes WS early and settles accepted persistence despite failed stop=%s", async (failedStop) => {
    const persistenceStarted = gate<void>();
    const persist = gate<void>();
    const originalRecord = DailyTokenUsageStore.prototype.record;
    vi.spyOn(DailyTokenUsageStore.prototype, "record").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
      if (args[1].input === 13) {
        persistenceStarted.resolve();
        await persist.promise;
      }
      return originalRecord.apply(this, args);
    });
    const ctx = await setup();
    ctx.wake();
    await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
    const session = ctx.sessions[0]!;
    const stopping = gate<void>();
    const closeProducer = gate<void>();
    const stop = session.stop.bind(session);
    session.stop = vi.fn(async (input) => {
      stopping.resolve();
      await closeProducer.promise;
      const receipt = await stop(input);
      return failedStop
        ? { status: "failed" as const, error: { category: "process" as const, code: "stop_failed", message: "stop failed", retryable: false } }
        : receipt;
    });
    const closeWs = vi.spyOn(ctx.sockets[0]!, "close");
    const shutdown = ctx.daemon.stop();
    expect(ctx.daemon.stop()).toBe(shutdown);
    let settled = false;
    void shutdown.then(() => { settled = true; }, () => { settled = true; });
    const completed = failedStop
      ? expect(shutdown).rejects.toThrow("Daemon shutdown did not complete cleanly")
      : expect(shutdown).resolves.toBeUndefined();
    await stopping.promise;
    expect(closeWs).toHaveBeenCalledOnce();
    expect(ctx.daemon.isOpen()).toBe(false);
    const framesAtStop = ctx.sockets[0]!.sent.length;
    const identity = { source: "native:terminal", index: 0, occurredAt: new Date().toISOString() };
    const sample = { type: "token_usage", source: "native:test", usage: { input: 13, output: 5, cache: 2 }, identity };
    await session.fire("agent_event", sample);
    await persistenceStarted.promise;
    await session.fire("agent_event", sample); // Native replay must stay exactly once.
    await session.fire("agent_event", { type: "token_usage", source: "invalid", usage: { input: -1, output: 0, cache: 0 } });
    await session.fire("agent_event", { type: "token_usage", source: "later", usage: { input: 7, output: 3, cache: 1 } });
    closeProducer.resolve();
    await session.closed;
    await drainEventTasks();
    expect(settled).toBe(false);
    persist.resolve();
    await completed;
    expect(JSON.parse(readFileSync(join(ctx.workingDirectoryBase, ".telemetry", "daily-token-usage.json"), "utf8"))).toMatchObject({
      bots: { bot_1: [{ metrics: { input: 20, output: 8, cache: 3 } }] },
    });
    expect(ctx.logger.calls.warn.filter(([, message]) => message === "daily token usage persistence failed")).toHaveLength(1);
    expect(ctx.sockets[0]!.sent).toHaveLength(framesAtStop);
    expect(session.stop).toHaveBeenCalledOnce();
    rmSync(ctx.workingDirectoryBase, { recursive: true, force: true });
    await drainEventTasks();
    expect(ctx.logger.calls.warn.filter(([, message]) => message === "daily token usage persistence failed")).toHaveLength(1);
  });

  it("normal resync keeps current idle activity and drops an idle snapshot superseded by public root work", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const readStarted = gate<void>();
    const read = gate<void>();
    let holdRead = false;
    const originalWindow = DailyTokenUsageStore.prototype.usageWindow;
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
      if (holdRead) { readStarted.resolve(); await read.promise; }
      return originalWindow.apply(this, args);
    });
    const ctx = await setup();
    try {
      ctx.wake();
      ctx.wake("bot_2");
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
      await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await ctx.sessions[1]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      holdRead = true;
      const activities = resync.mock.calls[0]![0]().activities;
      await readStarted.promise;
      await ctx.sessions[0]!.fire("agent_event", { type: "internal_progress", turnId: "daemon-test-turn", source: "native", itemType: "root-work" });
      read.resolve();
      const snapshot = await activities;
      expect(snapshot?.map((activity) => ({ agentId: activity.agentId, state: activity.state }))).toEqual([
        { agentId: "bot_2", state: "idle" },
      ]);
      expect(ctx.sockets[0]!.sent.map((frame) => JSON.parse(frame)).some((frame) =>
        frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "running",
      )).toBe(true);
    } finally {
      read.resolve();
      await ctx.daemon.stop();
    }
  });

  it("releases WakeCoordinator immediately on idle while DailyTokenUsageStore is blocked and drops the stale idle frame", async () => {
    const readStarted = gate<void>();
    const read = gate<void>();
    let holdRead = false;
    const originalWindow = DailyTokenUsageStore.prototype.usageWindow;
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
      if (holdRead) {
        readStarted.resolve();
        await read.promise;
      }
      return originalWindow.apply(this, args);
    });

    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions: DaemonFakeSession[] = [];
    const ctx = await setup({
      driverFor: () => ({
        ...fullFakeDriver("codex"),
        supportsStdinNotification: false,
        busyDeliveryMode: "none",
      } as Driver),
      sessionFactory: () => {
        const session = daemonFakeSession({
          onStart: (input) => starts.push(input),
          onSend: (input) => sends.push(input),
        });
        sessions.push(session);
        return session;
      },
    }, "codex-cli");
    const activityFrames = () => ctx.sockets[0]!.sent
      .map((raw) => JSON.parse(raw))
      .filter((frame) => frame.type === "agent_activity" && frame.agentId === "bot_1");

    try {
      ctx.wake("bot_1", 1);
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      await vi.waitFor(() => expect(activityFrames().at(-1)?.state).toBe("running"));

      // Queue a second wake while bot_1 is busy so WakeCoordinator waits for idle.
      ctx.sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_queued_while_usage_blocked",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 2 },
      }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(sends).toHaveLength(0);

      holdRead = true;
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await readStarted.promise;

      // While DailyTokenUsageStore.usageWindow is still blocked, WakeCoordinator must
      // immediately admit the queued wake and deliver it to the session.
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      await sessions[0]!.fire("agent_event", {
        type: "turn_started",
        turnId: "daemon-test-turn-2",
        commandIds: [sends[0]!.id],
      });
      await vi.waitFor(() => expect(activityFrames().filter((f) => f.state === "running")).toHaveLength(2));

      // Now unblock the stale idle usageWindow read: it must not overwrite running with stale idle.
      holdRead = false;
      read.resolve();
      await drainEventTasks();
      expect(activityFrames().at(-1)?.state).toBe("running");
    } finally {
      read.resolve();
      await ctx.daemon.stop();
    }
  });

  it("joins an accepted resync root through its usage-window read after stop", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const ctx = await setup();
    ctx.wake();
    await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
    await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
    await drainEventTasks();
    const readStarted = gate<void>();
    const read = gate<void>();
    const originalWindow = DailyTokenUsageStore.prototype.usageWindow;
    const windowSpy = vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
      readStarted.resolve();
      await read.promise;
      return originalWindow.apply(this, args);
    });
    ctx.sockets[0]!.emit("open");
    await readStarted.promise;
    const shutdown = ctx.daemon.stop();
    let settled = false;
    void shutdown.then(() => { settled = true; });
    await ctx.sessions[0]!.closed;
    await drainEventTasks();
    expect(settled).toBe(false);
    expect(windowSpy).toHaveBeenCalledOnce();
    const framesAtStop = ctx.sockets[0]!.sent.length;
    read.resolve();
    await shutdown;
    const reads = windowSpy.mock.calls.length;
    await resync.mock.calls[0]![0]().activities;
    await drainEventTasks();
    expect(windowSpy).toHaveBeenCalledTimes(reads);
    // The old snapshot cannot publish late activity after closure.
    expect(ctx.sockets[0]!.sent).toHaveLength(framesAtStop);
  });

  it("settles all accepted resync reads when one usage-window read fails", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const started = gate<void>();
    const read = gate<void>();
    let reads = 0;
    let hold = false;
    const originalWindow = DailyTokenUsageStore.prototype.usageWindow;
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
      if (hold) {
        if (++reads === 1) throw new Error("usage read failed");
        started.resolve();
        await read.promise;
      }
      return originalWindow.apply(this, args);
    });
    const ctx = await setup();
    ctx.wake();
    ctx.wake("bot_2");
    await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
    await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
    await ctx.sessions[1]!.fire("runtime_event", { kind: "turn_end" });
    await drainEventTasks();
    hold = true;
    const root = resync.mock.calls[0]![0]().activities as Promise<unknown>;
    const rootFailure = expect(root).rejects.toThrow("usage read failed");
    await started.promise;
    const shutdown = ctx.daemon.stop();
    let settled = false;
    void shutdown.then(() => { settled = true; });
    await Promise.all(ctx.sessions.map((session) => session.closed));
    await drainEventTasks();
    expect(settled).toBe(false);
    read.resolve();
    await rootFailure;
    await shutdown;
    expect(reads).toBe(2);
  });

  it("rejects a router wake that resumes enrollment after shutdown without spawning", async () => {
    const ctx = await setup();
    const enrolling = gate<void>();
    const enroll = gate<void>();
    stubDaemonFetch({
      routes: [["/enroll-agent", async () => {
        enrolling.resolve();
        await enroll.promise;
        return { runnerKey: "runner_test" };
      }]],
      fallback: { bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }], attempted: 0 },
    });
    const command = spyOnRouterCommandEntry();
    ctx.wake();
    await enrolling.promise;
    const commandDone = command.mock.results[0]!.value as Promise<void>;
    await ctx.daemon.stop();
    enroll.resolve();
    await commandDone;
    expect(ctx.sessions).toHaveLength(0);
    expect(ctx.daemon.isOpen()).toBe(false);
  });
});

describe("createDaemon — opt-in raw runtime trace (P0-1)", () => {
  const dirs: string[] = [];
  const expectSecureMode = (path: string) => {
    if (process.platform === "win32") return;
    expect(statSync(path).mode & 0o777).toBe(0o600);
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("parses only explicit comma-separated agent ids and rejects the all-agents wildcard", () => {
    expect([...parseRuntimeRawTraceAgentIds(" agent_a,agent_b,agent_a,*, ")]).toEqual([
      "agent_a",
      "agent_b",
    ]);
    expect(parseRuntimeRawTraceAgentIds(undefined).size).toBe(0);
  });

  it("stays disabled without both a trace directory and an explicit agent", () => {
    const logger = stubLogger();
    expect(createRuntimeRawLineTap({ traceDir: "/tmp/no-create", enabledAgentIds: new Set(), logger })).toBeUndefined();
    expect(createRuntimeRawLineTap({ enabledAgentIds: new Set(["a1"]), logger })).toBeUndefined();
  });

  it("writes only selected agents, preserves raw lines, and encodes the agent filename", () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-raw-trace-"));
    dirs.push(dir);
    const selectedAgent = "../agent_a";
    const tap = createRuntimeRawLineTap({
      traceDir: dir,
      enabledAgentIds: new Set([selectedAgent]),
      logger: stubLogger(),
    });
    expect(tap).toBeDefined();

    tap?.("agent_b", '{"ignored":true}');
    tap?.(selectedAgent, '{"jsonrpc":"2.0","vendor":"kept"}');

    const path = join(dir, "runtime-raw-events-%2E%2E%2Fagent_a.jsonl");
    expect(readFileSync(path, "utf8")).toBe('{"jsonrpc":"2.0","vendor":"kept"}\n');
    expectSecureMode(path);
    expect(existsSync(join(dir, "runtime-raw-events-agent_b.jsonl"))).toBe(false);
  });

  it("rotates each selected agent independently and keeps both generations at 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-raw-trace-"));
    dirs.push(dir);
    const tap = createRuntimeRawLineTap({
      traceDir: dir,
      enabledAgentIds: new Set(["a1", "a2"]),
      logger: stubLogger(),
      maxBytes: 20,
    });
    tap?.("a1", "x".repeat(19));
    tap?.("a1", "latest-a1");
    tap?.("a2", "only-a2");

    const a1 = join(dir, "runtime-raw-events-a1.jsonl");
    const a2 = join(dir, "runtime-raw-events-a2.jsonl");
    expect(readFileSync(a1, "utf8")).toBe("latest-a1\n");
    expect(existsSync(`${a1}.1`)).toBe(true);
    expect(readFileSync(a2, "utf8")).toBe("only-a2\n");
    for (const path of [a1, `${a1}.1`, a2]) {
      expectSecureMode(path);
      expect(statSync(path).size).toBeLessThanOrEqual(20);
    }
  });

  it("drops an oversized multibyte line, warns once, and keeps the file hard-capped", () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-raw-trace-"));
    dirs.push(dir);
    const logger = stubLogger();
    const tap = createRuntimeRawLineTap({
      traceDir: dir,
      enabledAgentIds: new Set(["a1"]),
      logger,
      maxBytes: 6,
    });

    tap?.("a1", "ééé");
    tap?.("a1", "ééé");
    tap?.("a1", "ok");

    const path = join(dir, "runtime-raw-events-a1.jsonl");
    expect(readFileSync(path, "utf8")).toBe("ok\n");
    expect(statSync(path).size).toBeLessThanOrEqual(6);
    expect(logger.calls.warn.filter(([, message]) => message === "runtime raw trace sink failed")).toHaveLength(1);
  });

  it("warns once per agent when the sink is unwritable and never throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "runtime-raw-trace-"));
    dirs.push(dir);
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "x");
    const logger = stubLogger();
    const tap = createRuntimeRawLineTap({
      traceDir: blocker,
      enabledAgentIds: new Set(["a1"]),
      logger,
    });

    expect(() => {
      tap?.("a1", "one");
      tap?.("a1", "two");
    }).not.toThrow();
    expect(logger.calls.warn.filter(([, message]) => message === "runtime raw trace sink failed")).toHaveLength(1);
  });
});

describe("createDaemon — logging", () => {
  it("asks a woken agent to pull unread messages without exposing the selected channel", async () => {
    stubDaemonFetch({ runnerKey: "rk_1", fallback: { bots: [] } });

    let spawnedPrompt = "";
    const driver = fullFakeDriver("codex");

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_wake_prompt",
      driverFor: () => driver,
      sessionFactory: daemonSessionFactory({
        onStart: ({ text }) => { spawnedPrompt = text; },
      }),
    });
    sockets[0].emit("open");
    await new Promise((r) => setTimeout(r, 20));

    sockets[0].emit(
      "message",
      JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One", discriminator: "4821" }),
    );
    sockets[0].emit("message", makeWakeFrame("bot_1", {
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    expect(spawnedPrompt).toContain("You have unread messages.");
    expect(spawnedPrompt).toContain(
      "Use `alook inbox pull` to read your messages. If any message addresses you, pause your current work immediately to reply/ack and help first, then resume.",
    );
    expect(spawnedPrompt).not.toContain("/demo#1234/general");
    expect(spawnedPrompt).not.toContain("message send");

    await daemon.stop();
  });

  it.skipIf(process.platform === "win32")("steers working unread through built-in agy ACP and retains coverage until inbox ack", async () => {
    const workingDirectoryBase = makeTempWorkdir("agy-working-coverage-");
    vi.stubEnv("GEMINI_HOME", join(workingDirectoryBase, "gemini"));
    vi.stubEnv("PATH", `${workingDirectoryBase}:${process.env.PATH ?? ""}`);
    const command = join(workingDirectoryBase, "agy");
    const requestsFile = join(workingDirectoryBase, "requests.jsonl");
    const finishFile = join(workingDirectoryBase, "finish");
    writeFileSync(command, `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const pending = new Map();
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const gemini = process.argv[process.argv.indexOf('--gemini-dir')+1];
const conversations = path.join(gemini,'antigravity-cli','conversations');
fs.mkdirSync(conversations,{recursive:true});
const db = new DatabaseSync(path.join(conversations,'native-coverage.db'));
db.exec('CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,has_subtrajectory INTEGER)');
let executionIndex = 0;
const send = (value) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const result = (id, value) => send({id,result:value});
fs.appendFileSync(${JSON.stringify(requestsFile)},JSON.stringify({pid:process.pid})+'\\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(requestsFile)},line+'\\n');
  if(m.method==='initialize') result(m.id,{protocolVersion:1,agentInfo:{name:'Antigravity ACP Server',version:'1.5.17'},agentCapabilities:{loadSession:true,sessionCapabilities:{resume:{},list:{}},_meta:{antigravity:{systemPrompt:{append:true}}}}});
  else if(m.method==='session/new') result(m.id,{sessionId:'native-coverage',configOptions:[]});
  else if(m.method==='session/prompt') {
    pending.set(m.id,m);
    send({method:'session/update',params:{sessionId:'native-coverage',update:{sessionUpdate:'user_message_chunk',content:m.params.prompt[0]}}});
  }
});
setInterval(()=>{
  if(!fs.existsSync(${JSON.stringify(finishFile)})) return;
  if(pending.size) {
    const identity = Buffer.from('fixture-execution-'+executionIndex);
    const data = Buffer.concat([Buffer.from([8,4,74,identity.length]),identity]);
    db.prepare('INSERT INTO executor_metadata(idx,data) VALUES(?,?)').run(executionIndex++,data);
  }
  for(const [id] of pending) result(id,{stopReason:'end_turn'});
  pending.clear();
},10);
`, { mode: 0o755 });
    const requests = (): Array<{ pid?: number; method?: string; params?: { sessionId?: string } }> =>
      existsSync(requestsFile) ? readFileSync(requestsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    const prompts = () => requests().filter((request) => request.method === "session/prompt");
    const channel = "/demo#1234/general";
    const sockets: FakeSocket[] = [];
    const pullSettled = vi.spyOn(WsControlChannel.prototype, "recordPullSettled");
    const logger = stubLogger();
    stubDaemonFetch({
      runnerKey: "rk_agy_coverage",
      fallback: { bots: [{ id: "bot_agy", name: "AGY", discriminator: "0001" }] },
    });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_agy_coverage", serverUrl: "http://server.invalid", runtimeReport: [{ id: "agy" }],
      driverFor: () => ({ id: "agy" } as Driver), providerQuotaReader: async () => null,
      workingDirectoryBase, agentCliPath: process.execPath, logger,
    });
    const wake = (seq: number) => sockets[0]!.emit("message", makeWakeFrame("bot_agy", {
      launchId: `agy_${seq}`,
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq },
    }, "agy"));
    const acked = (seq: number) => sockets[0]!.frames().some((frame) =>
      frame.type === "agent_wake_ack" && frame.launchId === `agy_${seq}` && frame.status === "ok");
    const observe = (seq: number, pull = credentialProxyHarness.onInboxPullStart?.("bot_agy")) => {
      credentialProxyHarness.onInboxPullResponse?.("bot_agy", [{ channel, seq: `#${seq}` }], pull);
      credentialProxyHarness.onInboxPullSettled?.("bot_agy", pull, { hasMore: false, emptyPull: false, drained: true });
    };
    let pid: number | undefined;
    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:added", botId: "bot_agy", name: "AGY", discriminator: "0001" }));
      wake(1);
      await vi.waitFor(() => expect(prompts()).toHaveLength(1), { timeout: 5000 });
      pid = requests().find((request) => request.pid)?.pid;
      await vi.waitFor(() => expect(acked(1)).toBe(true));
      await vi.waitFor(() => expect(sockets[0]!.frames().some((frame) => frame.type === "agent_activity" && frame.state === "running")).toBe(true));
      expect(pullSettled).not.toHaveBeenCalled();
      observe(1);
      expect(pullSettled).toHaveBeenCalledTimes(1);
      for (let seq = 2; seq <= 6; seq++) wake(seq);
      await vi.waitFor(() => expect(acked(6)).toBe(true));
      await vi.waitFor(() => expect(prompts()).toHaveLength(2));
      expect(existsSync(finishFile)).toBe(false);
      const pull6 = credentialProxyHarness.onInboxPullStart?.("bot_agy");
      credentialProxyHarness.onInboxPullResponse?.("bot_agy", [{ channel, seq: "#6" }], pull6);
      expect(pullSettled).toHaveBeenCalledTimes(1);
      observe(6, pull6);
      wake(7);
      const pull7 = credentialProxyHarness.onInboxPullStart?.("bot_agy");
      wake(8);
      await vi.waitFor(() => expect(acked(8)).toBe(true));
      await vi.waitFor(() => expect(prompts()).toHaveLength(3));
      observe(7, pull7);
      await vi.waitFor(() => expect(prompts()).toHaveLength(4));
      observe(8);
      expect(prompts().map((request) => request.params?.sessionId)).toEqual(Array(4).fill("native-coverage"));
      expect(requests().filter((request) => request.method === "session/new")).toHaveLength(1);
      writeFileSync(finishFile, "done");
      await vi.waitFor(() => expect(sockets[0]!.frames().some((frame) =>
        frame.type === "agent_activity" && frame.agentId === "bot_agy" && frame.state === "idle")).toBe(true));
    } finally { await daemon.stop(); }
    expect(pid).toEqual(expect.any(Number));
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("keeps every working unread covered while coalescing wake bursts into one real session delivery", async () => {
    stubDaemonFetch({ runnerKey: "rk_working_coverage", fallback: { bots: [] } });

    const channel = "/demo#1234/general";
    // The real driver SDK prepares this directory before session_started. This
    // test uses a fake session, so reproduce that precondition explicitly.
    const workingDirectoryBase = makeTempWorkdir("working-unread-coverage-", "bot_working");
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string; sequence?: number }> = [];
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_working_coverage",
      workingDirectoryBase,
      sessionFactory: daemonSessionFactory({
        onStart: (input) => starts.push(input),
        onSend: (input) => sends.push(input),
      }),
    });
    const wake = (seq: number) => sockets[0].emit("message", makeWakeFrame("bot_working", {
      launchId: `launch_${seq}`,
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq },
    }));
    const wakeAcked = (seq: number) => sockets[0].frames().some(
      (frame) => frame.type === "agent_wake_ack" && frame.launchId === `launch_${seq}` && frame.status === "ok",
    );
    const observeDelivery = (seq: number, observationToken = credentialProxyHarness.onInboxPullStart?.("bot_working")) => {
      credentialProxyHarness.onInboxPullResponse?.(
        "bot_working",
        [{ channel, seq: `#${seq}` }],
        observationToken,
      );
      credentialProxyHarness.onInboxPullSettled?.("bot_working", observationToken, { hasMore: false, emptyPull: false, drained: true });
    };

    try {
      sockets[0].emit("open");
      await new Promise((resolve) => setTimeout(resolve, 20));
      sockets[0].emit(
        "message",
        JSON.stringify({
          type: "bot:added",
          botId: "bot_working",
          name: "Working Bot",
          discriminator: "0001",
        }),
      );

      wake(1);
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      await vi.waitFor(() => expect(wakeAcked(1)).toBe(true));
      observeDelivery(1);

      for (let seq = 2; seq <= 6; seq++) wake(seq);
      await vi.waitFor(() => expect(wakeAcked(6)).toBe(true));
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({ sequence: 2 });

      observeDelivery(6);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sends).toHaveLength(1);

      wake(7);
      const pull7 = credentialProxyHarness.onInboxPullStart?.("bot_working");
      wake(8);
      await vi.waitFor(() => expect(wakeAcked(8)).toBe(true));
      expect(sends).toHaveLength(2);
      expect(sends[1]).toMatchObject({ sequence: 7 });

      observeDelivery(7, pull7);
      await vi.waitFor(() => expect(sends).toHaveLength(3));
      expect(sends[2]).toMatchObject({ sequence: 8 });
    } finally {
      await daemon.stop();
    }
  });

  it("re-injects partial multi-channel coverage with a fresh driver command id while the session stays active", async () => {
    let releaseEnroll!: () => void;
    const enrollGate = new Promise<void>((resolve) => { releaseEnroll = resolve; });
    let enrollStarted = false;
    stubDaemonFetch({
      routes: [["/enroll-agent", async () => {
        enrollStarted = true;
        await enrollGate;
        return { runnerKey: "rk_unobserved_replay" };
      }]],
      fallback: { bots: [] },
    });

    const workingDirectoryBase = makeTempWorkdir("unobserved-wake-replay-", "bot_replay");
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string; sequence?: number }> = [];
    let stopCount = 0;
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_unobserved_replay",
      workingDirectoryBase,
      sessionFactory: daemonSessionFactory({
        onStart: (input) => starts.push(input),
        onSend: (input) => sends.push(input),
        onStop: () => { stopCount += 1; },
        enforceCommandIdempotency: true,
      }),
    });
    const wake = (channel: string, latestSeq: number, launchId: string) => sockets[0].emit("message", makeWakeFrame("bot_replay", {
      launchId,
      unreadNotice: { kind: "unread_notice", channel, latestSeq },
    }));
    const wakeAcked = (launchId: string) => sockets[0].frames().some(
      (frame) => frame.type === "agent_wake_ack"
        && frame.launchId === launchId
        && frame.status === "ok",
    );
    const observeDelivery = (
      channel: string,
      seq: number,
      observationToken = credentialProxyHarness.onInboxPullStart?.("bot_replay"),
    ) => {
      credentialProxyHarness.onInboxPullResponse?.(
        "bot_replay",
        [{ channel, seq: `#${seq}` }],
        observationToken,
      );
      credentialProxyHarness.onInboxPullSettled?.("bot_replay", observationToken, { hasMore: false, emptyPull: false, drained: true });
    };

    try {
      sockets[0].emit("open");
      await new Promise((resolve) => setTimeout(resolve, 20));
      sockets[0].emit("message", JSON.stringify({
        type: "bot:added",
        botId: "bot_replay",
        name: "Replay Bot",
        discriminator: "0001",
      }));

      wake("/demo#1234/root", 1, "root");
      await vi.waitFor(() => expect(enrollStarted).toBe(true));

      const pullRoot = credentialProxyHarness.onInboxPullStart?.("bot_replay");
      wake("/demo#1234/c1", 2, "c1");
      credentialProxyHarness.onInboxPullStart?.("bot_replay");
      wake("/demo#1234/c2", 7, "c2");
      await vi.waitFor(() => expect(wakeAcked("c1")).toBe(true));
      await vi.waitFor(() => expect(wakeAcked("c2")).toBe(true));
      releaseEnroll();

      await vi.waitFor(() => expect(starts).toHaveLength(1));
      await vi.waitFor(() => expect(wakeAcked("root")).toBe(true));
      observeDelivery("/demo#1234/root", 1, pullRoot);
      await vi.waitFor(() => expect(sends).toHaveLength(1));

      // Pull started before a new c2 wake settles -> c2 must be re-admitted into
      // the still-running session with a fresh driver command identity.
      const pullMid = credentialProxyHarness.onInboxPullStart?.("bot_replay");
      wake("/demo#1234/c2", 8, "c2_replay");
      await new Promise((resolve) => setTimeout(resolve, 2));
      observeDelivery("/demo#1234/c1", 2, pullMid);
      await vi.waitFor(() => expect(sends).toHaveLength(2));

      expect(starts[0]!.id).toContain(":admission:1");
      expect(sends[0]!.id).toContain(":admission:2");
      expect(sends[1]!.id).toContain(":admission:3");
      expect(sends[0]).toMatchObject({ sequence: 7 });
      expect(sends[1]).toMatchObject({ sequence: 8 });
      expect(sends[1]!.id).not.toBe(sends[0]!.id);
      expect(sends[1]!.text).not.toBe(sends[0]!.text);
      expect(stopCount).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  it("uses only the immutable pull-start owner when the active turn changes before response", async () => {
    stubDaemonFetch({ runnerKey: "rk_pull_owner", fallback: { bots: [] } });

    const workingDirectoryBase = makeTempWorkdir("timeline-pull-owner-", "bot_1");
    const sockets: FakeSocket[] = [];
    let session: DaemonFakeSession | undefined;
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_pull_owner",
      sessionFactory: () => {
        session = daemonFakeSession();
        return session;
      },
      workingDirectoryBase,
    });

    try {
      const ownerlessToken = credentialProxyHarness.onInboxPullStart?.("bot_1");
      sockets[0].emit("open");
      sockets[0].emit("message", JSON.stringify({
        type: "bot:added",
        botId: "bot_1",
        name: "Bot One",
        discriminator: "0001",
      }));
      sockets[0].emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(session).toBeDefined());
      await vi.waitFor(() => {
        const token = credentialProxyHarness.onInboxPullStart?.("bot_1") as { owner?: unknown } | undefined;
        expect(token?.owner).toMatchObject({ sessionInstanceId: "daemon-test", rootTurnId: "daemon-test-turn" });
      });
      const ownedToken = credentialProxyHarness.onInboxPullStart?.("bot_1");
      await session!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

      const observed = (seq: string, text: string) => [{
        seq,
        channel: "/demo#1234/general",
        sender: "@gus#1813",
        content: { text },
        time: "2026-08-24T12:00:00Z",
      }];
      credentialProxyHarness.onInboxPullResponse?.("bot_1", observed("#1", "late owned"), ownedToken);
      credentialProxyHarness.onInboxPullResponse?.("bot_1", observed("#2", "late ownerless"), ownerlessToken);

      expect(timelineRecorderHarness.pulls).toHaveLength(2);
      expect(timelineRecorderHarness.pulls[0]!.owner).toMatchObject({
        sessionInstanceId: "daemon-test",
        rootTurnId: "daemon-test-turn",
        barrierGeneration: 0,
      });
      expect(timelineRecorderHarness.pulls[1]!.owner).toBeNull();
    } finally {
      await daemon.stop();
    }
  });

  it("retries a later wake after handshake_timeout instead of globally disabling the runtime", async () => {
    stubDaemonFetch({ runnerKey: "rk_retry", fallback: { bots: [] } });

    const spawn = vi.fn();
    const driver = fullFakeDriver("cursor");
    const sessionFactory: SessionFactory = () => {
      spawn();
      return daemonFakeSession({ establish: false });
    };
    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_handshake_retry",
      runtimeReport: [{ id: "cursor" }],
      driverFor: () => driver,
      sessionFactory,
      handshakeTimeoutMs: 10,
      logger,
    });

    try {
      sockets[0].emit("open");
      await new Promise((resolve) => setTimeout(resolve, 20));
      sockets[0].emit(
        "message",
        JSON.stringify({ type: "bot:added", botId: "bot_retry", name: "Retry Bot", discriminator: "0001" }),
      );
      const wake = (launchId: string, latestSeq: number) =>
        sockets[0].emit("message", makeWakeFrame("bot_retry", {
          launchId,
          unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
        }, "cursor"));

      wake("launch_1", 1);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(
          logger.calls.warn.some(
            ([, message, detail]) =>
              message === "spawn failed" && (detail[0] as { reason?: string })?.reason === "handshake_timeout",
          ),
        ).toBe(true),
      );

      wake("launch_2", 2);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      expect(logger.calls.warn.some(([, message]) => message === "runtime marked unhealthy")).toBe(false);
      expect(
        logger.calls.info.some(
          ([, message, detail]) =>
            message === "agent:wake ack" &&
            (detail[0] as { status?: string; "error.code"?: string })?.["error.code"] === "bot_runtime_missing",
        ),
      ).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("threads the shared logger into WsControlChannel/AgentRouter/AgentProcessManager, and logs bot:removed + a successful wake through the manager", async () => {
    stubDaemonFetch({ runnerKey: "rk_1", fallback: { bots: [] } });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_log",
      sessionFactory: daemonSessionFactory(),
      logger,
    });
    sockets[0].emit("open");
    // ws-tagged log proves the channel got `.child("ws")`.
    expect(logger.calls.info.some(([tag, m]) => tag.includes("ws") && m === "control channel open")).toBe(true);

    sockets[0].emit(
      "message",
      JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One", discriminator: "4821" }),
    );
    // bot:added is logged directly on the root logger (createDaemon's own tag).
    expect(logger.calls.debug.some(([, m]) => m === "bot:added")).toBe(true);

    sockets[0].emit("message", makeWakeFrame("bot_1", {
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    // router-tagged log proves AgentRouter got `.child("router")`.
    expect(logger.calls.info.some(([tag, m]) => tag.includes("router") && m === "agent:wake received")).toBe(true);
    // manager-tagged log proves AgentProcessManager got `.child("manager")`.
    expect(logger.calls.info.some(([tag, m]) => tag.includes("manager") && m === "spawning agent")).toBe(true);

    sockets[0].emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_1" }));
    expect(logger.calls.debug.some(([, m]) => m === "bot:removed")).toBe(true);

    await daemon.stop();
  });

  it("baseContextFor builds config.agentHandle from the botsById cache's name+discriminator, and bot:updated refreshes it", async () => {
    stubDaemonFetch({ runnerKey: "rk_1", fallback: { bots: [] } });

    const seenConfigs: Array<{ agentName?: string; agentHandle?: string }> = [];
    const driver = fullFakeDriver("codex");

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_handle",
      driverFor: () => driver,
      sessionFactory: (hooks) => {
        const { ctx } = hooks;
        seenConfigs.push(ctx.config);
        return daemonFakeSession();
      },
    });
    sockets[0].emit("open");
    // Let cold-start warmup's async fetch (bots: []) settle first — it
    // `botsById.clear()`s on resolve, which would otherwise wipe out the
    // bot:added entry below if it lands first.
    await new Promise((r) => setTimeout(r, 20));

    sockets[0].emit(
      "message",
      JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One", discriminator: "4821" }),
    );
    sockets[0].emit("message", makeWakeFrame("bot_1", {
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    expect(seenConfigs).toContainEqual(
      expect.objectContaining({ agentName: "Bot One", agentHandle: "@Bot One#4821" }),
    );

    // A second bot, added then immediately corrected via bot:updated BEFORE
    // its first spawn — proves bot:updated's discriminator/name land in the
    // cache the next spawn reads from (not just bot:added's).
    sockets[0].emit(
      "message",
      JSON.stringify({ type: "bot:added", botId: "bot_2", name: "Wrong Name", discriminator: "0000" }),
    );
    sockets[0].emit(
      "message",
      JSON.stringify({ type: "bot:updated", botId: "bot_2", name: "Bot Two", discriminator: "1111" }),
    );
    sockets[0].emit("message", makeWakeFrame("bot_2", {
      launchId: "l2",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 2 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    expect(seenConfigs).toContainEqual(
      expect.objectContaining({ agentName: "Bot Two", agentHandle: "@Bot Two#1111" }),
    );

    await daemon.stop();
  });

  it("logs cold-start warmup success with the bot count", async () => {
    stubDaemonFetch({ fallback: { bots: [{ id: "b1", name: "n" }] } });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_warmup_ok",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      logger,
    });
    sockets[0].emit("open");
    await new Promise((r) => setTimeout(r, 20));

    expect(
      logger.calls.info.some(([, m, d]) => m === "cold-start bot-cache warmup succeeded" && (d[0] as any).bots === 1),
    ).toBe(true);
    await daemon.stop();
  });

  it("replays the same durable idle-reset completion after daemon reconstruction", async () => {
    const base = makeTempWorkdir("daemon-audit-outbox-", "bot_1");
    const completion = {
      eventId: "bae_process_rebuild",
      occurredAt: "2026-08-25T12:00:00.000Z",
    };
    const timelineDirFor = (agentId: string) => join(base, agentId, ".context_timeline");
    const recorder = createTimelineRecorder({ timelineDirFor });
    expect(recorder.forgetSession("bot_1", "reset_session", "sess-old", completion)).toBe(true);
    stubDaemonFetch({ fallback: { bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] } });

    const start = async (sockets: FakeSocket[]) => {
      const daemon = await makeTestDaemon(sockets, {
        machineKey: "cmk_outbox",
        runtimeReport: [],
        driverFor: () => fakeDriver,
        workingDirectoryBase: base,
      });
      sockets[0].emit("open");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return daemon;
    };

    const firstSockets: FakeSocket[] = [];
    const firstDaemon = await start(firstSockets);
    const firstFrame = firstSockets[0].frames().find((frame) => frame.type === "bot_audit_event");
    expect(firstFrame).toMatchObject({ ...completion, agentId: "bot_1" });
    await firstDaemon.stop();

    const rebuiltSockets: FakeSocket[] = [];
    const rebuiltDaemon = await start(rebuiltSockets);
    const replay = rebuiltSockets[0].frames().find((frame) => frame.type === "bot_audit_event");
    expect(replay).toEqual(firstFrame);
    rebuiltSockets[0].emit("message", JSON.stringify({
      type: "bot_audit_event_ack",
      eventId: completion.eventId,
    }));
    expect(createTimelineRecorder({ timelineDirFor }).pendingIdleResetEvents("bot_1")).toEqual([]);
    await rebuiltDaemon.stop();
  });

  it("logs enrollAgent's failure branch (bot known, enroll HTTP call fails)", async () => {
    stubDaemonFetch({
      routes: [["/enroll-agent", Response.json({ error: "server exploded" }, { status: 500 })]],
      fallback: { bots: [] },
    });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_enroll_fail",
      logger,
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One" }));
    sockets[0].emit("message", makeWakeFrame("bot_1", {
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    expect(
      logger.calls.warn.some(([, m, d]) => m === "agent enroll failed" && (d[0] as any).agentId === "bot_1"),
    ).toBe(true);
    await daemon.stop();
  });

  it("preserves status and bounded text when enroll-agent returns a non-JSON error", async () => {
    stubDaemonFetch({
      routes: [["/enroll-agent", new Response("upstream overloaded", { status: 503 })]],
      fallback: { bots: [] },
    });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_enroll_text_error",
      logger,
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_text", name: "Bot Text" }));
    sockets[0].emit("message", makeWakeFrame("bot_text", {
      launchId: "l_text",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    await new Promise((r) => setTimeout(r, 20));

    expect(
      logger.calls.warn.some(([, m, d]) => {
        const err = String((d[0] as any).err);
        return m === "agent enroll failed" && err.includes("503") && err.includes("upstream overloaded");
      }),
    ).toBe(true);
    await daemon.stop();
  });

  it("calls resync-wakes with the machine key bearer on open and logs the attempted count", async () => {
    stubDaemonFetch({
      routes: [["/resync-wakes", (_url, init) => {
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer cmk_resync");
        return { attempted: 2 };
      }]],
      fallback: { bots: [] },
    });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_resync",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      logger,
    });
    sockets[0].emit("open");
    await new Promise((r) => setTimeout(r, 20));

    expect(
      logger.calls.info.some(([, m, d]) => m === "wake resync completed" && (d[0] as any).attempted === 2),
    ).toBe(true);
    await daemon.stop();
  });

  it("logs (never throws) when resync-wakes fails", async () => {
    stubDaemonFetch({
      routes: [["/resync-wakes", new Response("boom", { status: 500 })]],
      fallback: { bots: [] },
    });

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_resync_fail",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      logger,
    });
    sockets[0].emit("open");
    await new Promise((r) => setTimeout(r, 20));

    expect(logger.calls.warn.some(([, m]) => m === "wake resync failed")).toBe(true);
    await daemon.stop();
  });
});

describe("createDaemon — level-triggered activity heartbeat (2b: live-connection self-heal)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("re-asserts a running agent's current activity every heartbeat with NO intervening transition — recovery path for a dropped frame on a live socket", async () => {
    vi.useFakeTimers();
    const setIntervalCalls: Array<Parameters<typeof setInterval>> = [];
    const fakeSetInterval = globalThis.setInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      setIntervalCalls.push(args);
      return fakeSetInterval(...args);
    }) as typeof setInterval;
    try {
    stubDaemonFetch({ runnerKey: "rk_1", fallback: { bots: [] } });

    // A persistent, stdin-capable driver stays `running` after session_init
    // without emitting turn_end — so the agent sits in a STEADY working state,
    // which is exactly the window 2b exercises.
    const sessions: DaemonFakeSession[] = [];
    let commandId: string | undefined;
    const sockets: FakeSocket[] = [];
    // Real driver sessions create the per-agent directory before the timeline
    // records session_started; this fake session must establish it explicitly.
    const workingDirectoryBase = makeTempWorkdir("daemon-heartbeat-", "bot_1");
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_hb",
      workingDirectoryBase,
      driverFor: persistentDirectDriver,
      sessionFactory: capturingSessionFactory(sessions, {
        establish: false,
        emitTurnStarted: false,
        onStart: (input) => { commandId = input.id; },
      }),
      tickIntervalMs: 1_000_000, // park the stall/hibernation loop out of the way
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One", discriminator: "4821" }));
    sockets[0].emit("message", makeWakeFrame("bot_1", {
      launchId: "l1",
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
    }));
    const activityFrames = () => sockets[0].frames().filter((f) => f.type === "agent_activity");

    // Let enroll + spawn resolve, then land the runtime handshake so the FSM
    // settles its command admission before we explicitly enter a turn.
    await vi.advanceTimersByTimeAsync(50);
    expect(sessions).toHaveLength(1);
    expect(commandId).toBeTypeOf("string");
    const idleFrame = sockets[0].waitForFrame((frame) =>
      frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "idle",
    );
    await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await expect(idleFrame).resolves.toMatchObject({
      type: "agent_activity",
      agentId: "bot_1",
      state: "idle",
    });

    // Observe the actual serialized socket send rather than polling fake time:
    // waitForFrame is registered before the event and resolves only after the
    // activity payload has traversed the per-agent report tail.
    const runningFrame = sockets[0].waitForFrame((frame) =>
      frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "running",
    );
    await sessions[0]!.fire("agent_event", {
      type: "turn_started",
      turnId: "daemon-test-turn",
      commandIds: [commandId!],
    });
    await expect(runningFrame).resolves.toMatchObject({
      type: "agent_activity",
      agentId: "bot_1",
      state: "running",
    });
    const beforeCount = activityFrames().length;

    // Invoke the latest installed heartbeat with no further runtime events.
    // Setup may legitimately reinstall it across starting -> idle -> running;
    // the last registration is the active steady-state callback.
    // Calling
    // the registered callback directly keeps this test independent of the
    // platform-specific fake-timer handling for unref'ed intervals.
    const heartbeatCalls = setIntervalCalls.filter(([, delay]) => delay === 30_000);
    expect(heartbeatCalls.length).toBeGreaterThan(0);
    const heartbeatInstallCount = heartbeatCalls.length;
    const heartbeat = heartbeatCalls.at(-1)![0];
    expect(heartbeat).toBeTypeOf("function");
    if (typeof heartbeat !== "function") throw new Error("heartbeat callback was not installed");
    const heartbeatFrame = sockets[0].waitForFrame((frame) =>
      frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "running",
    );
    heartbeat();
    await heartbeatFrame;
    const after = activityFrames();
    expect(setIntervalCalls.filter(([, delay]) => delay === 30_000)).toHaveLength(heartbeatInstallCount);
    expect(after).toHaveLength(beforeCount + 1);
    expect(after.at(-1)).toMatchObject({ type: "agent_activity", agentId: "bot_1", state: "running" });
    expect(
      sockets[0].frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop"),
    ).toEqual([]);

    await daemon.stop();
    } finally {
      globalThis.setInterval = fakeSetInterval;
    }
  });
});

describe("deriveAuditLogSubcommand", () => {
  it("does not normalize deleted flat or legacy-agent inputs", () => {
    expect(deriveAuditLogSubcommand("/api/send")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/attachmentUpload?target=/x/y")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/send")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/agent/send")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/ack")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/agent/ack")).toBe(null);
  });

  it("returns null for non-/api pathnames", () => {
    expect(deriveAuditLogSubcommand("/health")).toBe(null);
    expect(deriveAuditLogSubcommand("/")).toBe(null);
  });

  it("maps the canonical id-in-path door shapes back to the logical verb (route/disc retarget)", () => {
    // Without this, slicing the first segment would log the DOOR (`channels` /
    // `messages`), losing which action the bot invoked in the cli_invocation row.
    // Messages door is dual-verb — method disambiguates read vs send.
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/messages", "POST")).toBe("send");
    expect(deriveAuditLogSubcommand("/api/community/channels/abc123/messages", "POST")).toBe("send");
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/messages", "GET")).toBe("read");
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/messages?ref=%2Fs%2Fg", "GET")).toBe("read");
    // message-keyed write doors.
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/properties", "GET")).toBe("messagePropertyList");
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/properties", "PUT")).toBe("messagePropertySet");
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/properties", "DELETE")).toBe("messagePropertyRemove");
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/reactions/%F0%9F%91%8D", "PUT")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/marks", "PUT")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/marks", "DELETE")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/users/me/marks", "GET")).toBe("markList");
    expect(deriveAuditLogSubcommand("/api/community/messages/m1/marks", "GET")).toBe(null);
    // seq→id lookup (folded resolve).
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/messages/seq/42", "GET")).toBe("resolve");
    // single-message hydrate door GET messages/{id} = the folded `resolve` verb.
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve?ref=%2Fs%2Fg&seq=42", "GET")).toBe("resolve");
    expect(deriveAuditLogSubcommand("/api/community/messages/m1", "GET")).toBe("resolve");
    // hydrate door must not shadow the write sub-paths.
    expect(deriveAuditLogSubcommand("/api/community/messages/m1/reactions/x", "PUT")).toBe(null);
    // members door (folded channelMember).
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/members?ref=%2Fs%2Fg", "GET")).toBe("channelMember");
    expect(deriveAuditLogSubcommand("/api/community/channels/c1/members", "GET")).toBe("channelMember");
    // server-scoped list doors: servers/{id}/members = listMembers;
    // servers/{id}/channels + servers/channels (all-servers collection) = listChannels.
    expect(deriveAuditLogSubcommand("/api/community/servers/resolve/members?server=studio", "GET")).toBe("listMembers");
    expect(deriveAuditLogSubcommand("/api/community/servers/srv_1/members", "GET")).toBe("listMembers");
    expect(deriveAuditLogSubcommand("/api/community/servers/resolve/channels?server=studio", "GET")).toBe("listChannels");
    expect(deriveAuditLogSubcommand("/api/community/servers/srv_1/channels", "GET")).toBe("listChannels");
    expect(deriveAuditLogSubcommand("/api/community/servers/channels", "GET")).toBe("listChannels");
    // friends bucket doors: accepted + pending map back to listFriends
    // (the bot's `alook friend list` fans out to both). blocked is bot-403 → not mapped.
    expect(deriveAuditLogSubcommand("/api/community/friends/accepted", "GET")).toBe("listFriends");
    expect(deriveAuditLogSubcommand("/api/community/friends/pending", "GET")).toBe("listFriends");
    // friend-request door (friendRequest fold): POST friends/request maps back to
    // `friendRequest`, not the `friends` segment (audit is daemon/proxy = bot path).
    expect(deriveAuditLogSubcommand("/api/community/friends/request", "POST")).toBe("friendRequest");
    expect(deriveAuditLogSubcommand("/api/community/friends/resolve", "DELETE")).toBe("friendRemove");
    // inbox bucket doors: users/me/inbox/{pull,snapshot} map back to
    // the logical verb, not the `users` segment.
    expect(deriveAuditLogSubcommand("/api/community/users/me/inbox/pull", "POST")).toBe("inboxPull");
    expect(deriveAuditLogSubcommand("/api/community/users/me/inbox/snapshot", "GET")).toBe("inboxSnapshot");
    // ack is the advance op of the trinity but writes NO audit row here (re-homed
    // to the daemon reborn-ready signal) — null, same as flat /ack, NOT `users`.
    expect(deriveAuditLogSubcommand("/api/community/users/me/inbox/ack", "POST")).toBe(null);
    // One combined profile command issues two independently auditable writes.
    expect(deriveAuditLogSubcommand("/api/community/users/me/avatar", "POST")).toBe("profileAvatarUpdate");
    expect(deriveAuditLogSubcommand("/api/community/users/me/profile", "PATCH")).toBe("profileBioUpdate");
    expect(deriveAuditLogSubcommand("/api/community/users/me/profile", "GET")).toBe(null);
    expect(deriveAuditLogSubcommand("/api/community/users/me/avatar", "PATCH")).toBe(null);
    // Removed nap endpoint is a declarative 410 denied route and writes no audit subcommand.
    expect(deriveAuditLogSubcommand("/api/community/bots/me/nap", "POST")).toBe(null);
    // attachments door (attachments fold): channels/{id}/attachments = upload,
    // channels/{id}/attachments/{attachmentId} = download. Map back to the
    // logical verb, not the `channels` door segment. Download shape (has the
    // sub-segment) must win over the bare-upload shape.
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/attachments", "POST")).toBe("attachmentUpload");
    expect(deriveAuditLogSubcommand("/api/community/channels/c1/attachments", "POST")).toBe("attachmentUpload");
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/attachments?target=%2Fs%2Fg", "POST")).toBe("attachmentUpload");
    expect(deriveAuditLogSubcommand("/api/community/channels/resolve/attachments/att_1", "GET")).toBe("attachmentDownload");
    expect(deriveAuditLogSubcommand("/api/community/channels/c1/attachments/att_1", "GET")).toBe("attachmentDownload");
  });
});

describe("createDaemon — inactive bot PII management", () => {
  it("uses fresh inclusive inventory for configuration without starting a model, and rejects a bot after unbinding", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-inactive-pii-"));
    startupSweepDirs.push(workingDirectoryBase);
    let bound = true;
    let inventoryFailure = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (inventoryFailure) throw new Error("inventory unavailable");
      const url = new URL(String(input));
      return Response.json({ bots: bound && url.searchParams.get("includeInactive") === "true"
        ? [{ id: "inactive", name: "Inactive", discriminator: "0001" }]
        : [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sessionFactory = vi.fn();
    const routerEntry = spyOnRouterCommandEntry();
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "synthetic-pii-machine", serverUrl: "http://server.invalid", runtimeReport: [], driverFor: () => fakeDriver, workingDirectoryBase, logger, sessionFactory,
    });
    sockets[0]!.emit("open");
    const manage = async (requestId: string, operation: import("@alook/shared").PiiOperation = { action: "list" }) => {
      sockets[0]!.emit("message", JSON.stringify({ type: "pii:manage", botId: "inactive", requestId, operation }));
      let response: { result: { status: string; code?: string; output?: string; snapshot?: { plugins: unknown[] } } } | undefined;
      await vi.waitFor(() => {
        response = sockets[0]!.sent.map(frame => JSON.parse(frame)).find(frame => frame.type === "pii_result" && frame.requestId === requestId);
        expect(response).toBeDefined();
      });
      return response!.result;
    };
    try {
      const listed = await manage("before-unbind");
      expect(listed.status).toBe("complete");
      expect(listed.snapshot?.plugins).toHaveLength(5);
      expect(await credentialProxyHarness.pii!.local("inactive", { action: "list" })).toMatchObject({ revision: 0, plugins: expect.any(Array) });
      expect(await credentialProxyHarness.pii!.filterWithResult("inactive", "person@company.cn")).toEqual({
        text: "person@company.cn",
        triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
      });
      const configFile = join(workingDirectoryBase, "inactive", "pii", "pipelines.json");
      const configuration = readFileSync(configFile, "utf8");
      expect(await manage("preview", { action: "preview", text: "person@company.cn", expectedRevision: 0 }))
        .toMatchObject({
          status: "complete",
          output: "person@company.cn",
          triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
        });
      expect(readFileSync(configFile, "utf8")).toBe(configuration);
      expect(JSON.stringify(logger.calls)).not.toContain("person@company.cn");
      bound = false;
      expect(await manage("after-unbind")).toEqual({ status: "error", code: "PII_BOT_NOT_FOUND" });
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/daemon/bots"))).toBe(true);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/daemon/bots?includeInactive=true"))).toHaveLength(3);
      inventoryFailure = true;
      expect(await manage("inventory-down")).toEqual({ status: "error", code: "PII_UNAVAILABLE" });
      expect(sessionFactory).not.toHaveBeenCalled();
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "pii:manage" }));
    } finally { await daemon.stop(); }
  });
});

describe("AgentProcessManager.auditContext", () => {
  // Producer B (credential-proxy sighting) reads this so `cli_invocation`
  // rows carry the same context Producer A's tool_call / thinking rows do.
  it("returns nulls before any register() / session_init", async () => {
    const { AgentProcessManager } = await import("../manager/manager-runtime");
    const mgr = new AgentProcessManager({
      driverFor: () => ({} as never),
      baseContextFor: () => ({} as never),
    });
    expect(mgr.auditContext("unknown_agent")).toEqual({ sessionId: null, launchId: null });
  });

  it("reports launchId once register() has stashed one, and sessionId once a runtime session_init has landed", async () => {
    const { AgentProcessManager } = await import("../manager/manager-runtime");
    const session = daemonFakeSession({ establish: false });
    const mgr = new AgentProcessManager({
      driverFor: () => ({
        id: "codex",
        lifecycle: { kind: "per_turn" },
        supportsStdinNotification: false,
        busyDeliveryMode: "none",
      } as never),
      baseContextFor: () => ({ workingDirectory: "/tmp", agentId: "a1", config: {} }) as never,
      sessionFactory: () => session,
    });
    mgr.register("a1", { launchId: "l_XYZ" });
    expect(mgr.auditContext("a1")).toEqual({ sessionId: null, launchId: "l_XYZ" });

    mgr.deliver("a1", { seq: 1, text: "hi" } as never);
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s_ABC" });
    expect(mgr.auditContext("a1")).toEqual({ sessionId: "s_ABC", launchId: "l_XYZ" });
  });
});


describe("local memory commit daemon wiring", () => {
  it("records commit without resetting, then records a separate reset and wakes only on new work", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-memory-commit-", "bot_1");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_commit", serverUrl: "http://server.invalid", sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null, workingDirectoryBase,
    });
    const wake = (launchId: string, latestSeq: number) => sockets[0]!.emit("message", makeWakeFrame("bot_1", {
      launchId,
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
    }));
    try {
      sockets[0]!.emit("open"); wake("launch_1", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      wake("later-wake-same-process", 2);
      await vi.waitFor(() => expect(sockets[0]!.sent.some((frame) => JSON.parse(frame).type === "agent_wake_ack" && JSON.parse(frame).launchId === "later-wake-same-process")).toBe(true));
      expect(sessions).toHaveLength(1);
      const commit = credentialProxyHarness.onMemoryCommit!;
      expect(() => commit({ agentId: "bot_1", launchId: "old" }, { log: "I reviewed.", reset: false })).toThrow("no longer current");
      const pullToken = () => (credentialProxyHarness.onInboxPullStart!("bot_1") as { pullToken: { epoch: number; dirtyVersion: number } }).pullToken;
      const oldPull = credentialProxyHarness.onInboxPullStart!("bot_1");
      const oldGeneration = (oldPull as { pullToken: { epoch: number } }).pullToken.epoch;
      credentialProxyHarness.onInboxPullSettled!("bot_1", oldPull, { hasMore: false, emptyPull: false, drained: true });
      const onlyCommit = commit({ agentId: "bot_1", launchId: "launch_1" }, { log: "I reviewed the first source.", reset: false });
      expect(onlyCommit.resetSession).toBeUndefined();
      expect(pullToken().epoch).toBe(oldGeneration);
      const timelineDir = join(workingDirectoryBase, "bot_1", ".context_timeline");
      expect(readRecentEntries(timelineDir).filter((entry) => entry.system).map((entry) => entry.system?.type)).toEqual(["commit"]);
      const withReset = commit({ agentId: "bot_1", launchId: "launch_1" }, { log: "I completed the review.", reset: true });
      await withReset.resetSession!();
      expect(pullToken().epoch).toBe(oldGeneration + 1);
      expect(readRecentEntries(timelineDir).filter((entry) => entry.system).map((entry) => entry.system?.type)).toEqual(["commit", "commit", "reset_session"]);
      expect(sessions).toHaveLength(1);
      await expect(withReset.resetSession!()).rejects.toThrow("replaced");
      wake("launch_3", 3);
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
    } finally { await daemon.stop(); }
  });

  it("flushes memory_updated before alook commit --reset tears down the session and clears stale baseline", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-memory-commit-diff-", "bot_1");
    const memPath = join(workingDirectoryBase, "bot_1", "memory.md");
    writeFileSync(memPath, "## Rules\n\n- Initial rule\n", "utf8");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_commit_diff", serverUrl: "http://server.invalid", sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null, workingDirectoryBase,
    });
    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      const pull = credentialProxyHarness.onInboxPullStart!("bot_1");
      credentialProxyHarness.onInboxPullSettled!("bot_1", pull, { hasMore: false, emptyPull: false, drained: true });
      await sessions[0]!.fire("agent_event", { type: "turn_started", turnId: "t1", commandIds: [] });
      writeFileSync(memPath, "## Rules\n\n- Initial rule\n- Committed before reset\n", "utf8");

      const withReset = credentialProxyHarness.onMemoryCommit!(
        { agentId: "bot_1", launchId: "launch_1" },
        { log: "Updated rules before reset.", reset: true },
      );
      await withReset.resetSession!();

      const memoryFrames = sockets[0]!.sent
        .map((raw) => JSON.parse(raw) as { type?: string; event?: { kind?: string; payload?: { addedLines?: number } } })
        .filter((f) => f.type === "bot_audit_event" && f.event?.kind === "memory_updated");
      expect(memoryFrames).toHaveLength(1);
      expect(memoryFrames[0]?.event?.payload?.addedLines).toBe(1);
    } finally { await daemon.stop(); }
  });

  it("checkpoints memory_updated mid-turn on proxy message send without duplicating at turn_completed", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-memory-send-checkpoint-", "bot_1");
    const memPath = join(workingDirectoryBase, "bot_1", "memory.md");
    writeFileSync(memPath, "## Rules\n\n- Initial rule\n", "utf8");
    stubDaemonFetch({ runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_send_cp", serverUrl: "http://server.invalid", sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null, workingDirectoryBase,
    });
    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      const pull = credentialProxyHarness.onInboxPullStart!("bot_1");
      credentialProxyHarness.onInboxPullSettled!("bot_1", pull, { hasMore: false, emptyPull: false, drained: true });
      await sessions[0]!.fire("agent_event", { type: "turn_started", turnId: "t1", commandIds: [] });

      writeFileSync(memPath, "## Rules\n\n- Initial rule\n- Saved mid-turn before reply\n", "utf8");
      credentialProxyHarness.onProxyRequest!("bot_1", "POST", "/v1/messages", undefined, "send");

      const readMemFrames = () => sockets[0]!.sent
        .map((raw) => JSON.parse(raw) as { type?: string; event?: { kind?: string; payload?: { addedLines?: number } } })
        .filter((f) => f.type === "bot_audit_event" && f.event?.kind === "memory_updated");

      await vi.waitFor(() => expect(readMemFrames()).toHaveLength(1));
      expect(readMemFrames()[0]?.event?.payload?.addedLines).toBe(1);

      // Ending the same turn with no further edits must not emit a duplicate notification.
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "t1",
        commandIds: [],
        result: { outcome: "completed" },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(readMemFrames()).toHaveLength(1);
    } finally { await daemon.stop(); }
  });
});

describe("WeChat IM cold-start registration parity with Alook agent:wake", () => {
  it("registers bot with its real runtime/model/revision on cold WeChat inbound so subsequent Alook wakes never hit Conflicting runtime config", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = makeTempWorkdir("daemon-wx-wake-parity-", "bot_wx");

    let pollCount = 0;
    stubDaemonFetch({
      runnerKey: "runner_wx",
      bots: [{
        id: "bot_wx",
        name: "WxBot",
        discriminator: "1234",
        runtime: "codex",
        modelName: "gpt-5.4",
        reasoningEffort: "high",
        runtimeConfigRevision: 0,
      }],
      imTriggers: [],
      routes: [
        ["/daemon/im-deliveries", { ok: true }],
        ["/ilink/bot/get_bot_qrcode", { qrcode: "qr_p1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/p1" }],
        ["/ilink/bot/get_qrcode_status", {
          status: "confirmed",
          bot_token: "wx_tok_p1",
          ilink_bot_id: "wxbot@im.bot",
          ilink_user_id: "user_wx_1",
          baseurl: "https://ilinkai.weixin.qq.com",
        }],
        ["/ilink/bot/getupdates", async () => {
          pollCount += 1;
          if (pollCount === 1) {
            return {
              ret: 0,
              get_updates_buf: "buf_1",
              msgs: [{
                message_id: "wx_msg_1",
                from_user_id: "user_wx_1",
                message_type: 1,
                context_token: "ctx_1",
                item_list: [{ type: 1, text_item: { text: "hello from wechat" } }],
              }],
            };
          }
          await new Promise((r) => setTimeout(r, 80));
          return { ret: 0, get_updates_buf: "buf_1", msgs: [] };
        }],
      ],
    });

    const receivedInputs: string[] = [];
    const seenDriverRuntimes: string[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_wx_parity",
      serverUrl: "http://server.invalid",
      // Intentionally put "claude" first to verify cold WeChat delivery uses botMeta.runtime ("codex"), not runtimeReport[0].
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, cfg) => {
        if (!cfg) throw new Error("expected runtime config");
        seenDriverRuntimes.push(cfg.runtime);
        return fullFakeDriver(cfg.runtime);
      },
      sessionFactory: capturingSessionFactory(sessions, {
        onStart: (input) => { receivedInputs.push(input.text); },
        onSend: (input) => { receivedInputs.push(input.text); },
      }),
      providerQuotaReader: async () => null,
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "im:config_sync",
        botId: "bot_wx",
        triggerId: "bwh_wx_1",
        provider: "wechat",
        action: "upsert",
        enabled: true,
        name: "WeChat",
        accessPolicy: "anyone",
        allowedSenders: [],
        instruction: "",
      }));
      sockets[0]!.emit("message", JSON.stringify({
        type: "im:qr_start",
        requestId: "req_p1",
        botId: "bot_wx",
        triggerId: "bwh_wx_1",
        provider: "wechat",
      }));

      // Wait for cold-start WeChat message to spawn and deliver to bot_wx.
      await vi.waitFor(() => {
        expect(sessions).toHaveLength(1);
        expect(receivedInputs.some((m) => m.includes("hello from wechat"))).toBe(true);
      }, { timeout: 3000 });
      expect(seenDriverRuntimes).toEqual(["codex"]);

      // Now send a standard Alook agent:wake with the bot's real server runtime config at revision 0.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_wx",
        config: {
          version: 1,
          runtime: "codex",
          model: { kind: "named", name: "gpt-5.4" },
          mode: { kind: "default" },
          reasoningEffort: "high",
          runtimeConfigRevision: 0,
        },
        launchId: "alook_wake_after_wx",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 10 },
      }));

      await vi.waitFor(() => {
        const ack = sockets[0]!.sent
          .map((raw) => JSON.parse(raw))
          .find((frame) => frame.type === "agent_wake_ack" && frame.launchId === "alook_wake_after_wx");
        expect(ack).toBeDefined();
        expect(ack.status).toBe("ok");
      }, { timeout: 3000 });
    } finally {
      await daemon.stop();
    }
  });

  it("stops Gmail/WeChat connectors and purges plaintext credential dirs on bot:removed with reason deleted", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-im-purge-work-", "bot_purge");
    const fsmTraceDir = makeTempWorkdir("daemon-im-purge-state-");
    const sockets: FakeSocket[] = [];
    let pollCalls = 0;

    stubDaemonFetch({
      passthroughProxyUrl: "",
      bots: [{ id: "bot_purge", name: "PurgeBot", discriminator: "1111", runtime: "mock" }],
      runnerKey: "rk_purge",
      imTriggers: [
        {
          triggerId: "bwh_wx_purge",
          botId: "bot_purge",
          provider: "wechat",
          name: "WeChat",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: ["gus_wx"],
          instruction: "",
        },
        {
          triggerId: "bwh_gm_purge",
          botId: "bot_purge",
          provider: "gmail",
          name: "Gmail",
          enabled: true,
          accessPolicy: "allowlist",
          allowedSenders: [],
          instruction: "",
        },
      ],
      routes: [
        ["/ilink/bot/getupdates", async () => {
          pollCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return { ret: 0, get_updates_buf: "buf_p", msgs: [] };
        }],
      ],
    });

    // Pre-seed plaintext WeChat token and Gmail App Password credentials in daemon state dir.
    const wxDir = join(fsmTraceDir, "bot_purge", "im");
    const gmDir = join(fsmTraceDir, "email", "bot_purge", "bwh_gm_purge");
    mkdirSync(wxDir, { recursive: true });
    mkdirSync(gmDir, { recursive: true });
    writeFileSync(
      join(wxDir, "wechat-bwh_wx_purge.json"),
      JSON.stringify({
        version: 1,
        accountId: "wx_bot@im.bot",
        ownerUserId: "gus_wx",
        token: "wx_secret_token",
        baseUrl: "https://ilinkai.weixin.qq.com",
        cursor: "",
        replyRefs: {},
      }),
    );
    writeFileSync(
      join(gmDir, "credentials.json"),
      JSON.stringify({
        accountEmail: "owner@example.test",
        appPassword: "abcd efgh ijkl mnop",
        updatedAt: new Date().toISOString(),
      }),
    );

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_im_purge",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: daemonSessionFactory(),
      providerQuotaReader: async () => null,
      workingDirectoryBase,
      fsmTraceDir,
    });

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(pollCalls).toBeGreaterThanOrEqual(1), { timeout: 3000 });

      sockets[0]!.emit("message", JSON.stringify({
        type: "bot:removed",
        botId: "bot_purge",
        reason: "deleted",
      }));

      await vi.waitFor(() => {
        expect(existsSync(join(fsmTraceDir, "email", "bot_purge"))).toBe(false);
        expect(existsSync(join(fsmTraceDir, "bot_purge", "im"))).toBe(false);
      }, { timeout: 2000 });

      // Confirm WeChat poll loop stopped after bot:removed.
      const callsAtRemoval = pollCalls;
      await new Promise((r) => setTimeout(r, 120));
      expect(pollCalls).toBeLessThanOrEqual(callsAtRemoval + 1);
    } finally {
      await daemon.stop();
    }
  });
});

function extractAckBeacon(prompt: string | undefined): string {
  const match = /\[ack:([a-z0-9]{4})\]/.exec(prompt ?? "");
  expect(match).not.toBeNull();
  return match![1]!;
}

function postProxyJson(
  fetchImpl: typeof globalThis.fetch,
  proxyUrl: string,
  pathname: string,
  voucher: string,
  body: Record<string, unknown>,
  method: "POST" | "PUT" = "POST",
) {
  return fetchImpl(`${proxyUrl}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${voucher}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function emitUnreadWake(
  socket: FakeSocket,
  agentId: string,
  launchId: string,
  channel: string,
  latestSeq: number,
  opts: { runtime?: string; channelId?: string } = {},
) {
  socket.emit("message", makeWakeFrame(agentId, {
    launchId,
    unreadNotice: {
      kind: "unread_notice",
      channel,
      latestSeq,
      ...(opts.channelId ? { channelId: opts.channelId } : {}),
    },
  }, opts.runtime));
}

describe("Track 2B unified read-only pre-pull & per-bot --ack beacon", () => {
  async function withJitBeaconHarness(
    opts: {
      prefix: string;
      botId: string;
      botName: string;
      discriminator?: string;
      machineKey: string;
      runnerKey: string;
      upstreamHandler?: Parameters<typeof startJsonUpstream>[0];
      pullRoute: FetchRouteHandler;
      extraRoutes?: Array<[string, FetchRouteHandler]>;
      fallback?: Record<string, unknown>;
      batch?: Parameters<typeof createBatchPreparedSessionFactory>[0];
      sessionFactory?: SessionFactory;
    },
    fn: (ctx: {
      sockets: FakeSocket[];
      daemon: RunningDaemon;
      batch: ReturnType<typeof createBatchPreparedSessionFactory> | null;
      realFetch: typeof globalThis.fetch;
      sendWake: (launchId: string, channel: string, latestSeq: number) => void;
      postProxy: (pathname: string, body: Record<string, unknown>, voucher?: string) => Promise<Response>;
    }) => Promise<void>,
  ) {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = makeTempWorkdir(opts.prefix, opts.botId);
    const realFetch = globalThis.fetch;
    const upstream = opts.upstreamHandler ? await startJsonUpstream(opts.upstreamHandler) : null;
    stubDaemonFetch({
      ...(upstream ? { passthroughProxyUrl: upstream.url, realFetch } : {}),
      bots: [{ id: opts.botId, name: opts.botName, discriminator: opts.discriminator ?? "1234", runtime: "codex" }],
      runnerKey: opts.runnerKey,
      imTriggers: [],
      routes: [
        ["/api/community/users/me/inbox/pull", opts.pullRoute],
        ...(opts.extraRoutes ?? []),
      ],
      ...(opts.fallback ? { fallback: opts.fallback } : {}),
    });
    const batch = opts.batch ? createBatchPreparedSessionFactory(opts.batch) : null;
    const daemon = await makeTestDaemon(sockets, {
      machineKey: opts.machineKey,
      serverUrl: upstream?.url ?? "http://server.invalid",
      ...(batch ? { sessionSupportsBatchPreparation: true, sessionFactory: batch.sessionFactory } : { sessionFactory: opts.sessionFactory }),
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });
    try {
      sockets[0]!.emit("open");
      await fn({
        sockets,
        daemon,
        batch,
        realFetch,
        sendWake: (launchId, channel, latestSeq) => emitUnreadWake(sockets[0]!, opts.botId, launchId, channel, latestSeq),
        postProxy: (pathname, body, voucher) =>
          postProxyJson(realFetch, daemon.proxyUrl, pathname, voucher ?? batch!.getVoucher(), body),
      });
    } finally {
      await daemon.stop();
      await upstream?.close();
    }
  }

  it("inlines unread messages on cold wake with a 4-char [ack:<id>] beacon (zero background ack) and expands --ack into ackCursors on proxy send", async () => {
    const receivedInputs: string[] = [];
    const sendPayloads: Array<Record<string, unknown>> = [];
    const order: string[] = [];
    let capturedVoucher = "";

    await withJitBeaconHarness({
      prefix: "daemon-jit-pull-",
      botId: "bot_jit",
      botName: "JitBot",
      machineKey: "cmk_jit",
      runnerKey: "runner_jit",
      upstreamHandler: ({ method, url, body }) => {
        if (url === "/api/community/channels/resolve/messages" && method === "POST") {
          order.push("upstream_send");
          sendPayloads.push(body);
          return {
            json: {
              state: "sent",
              message: { seq: "#11", channel: "/demo#1234/general" },
              ackApplied: [{ channel: "/demo#1234/general", seq: 10 }],
            },
          };
        }
        return null;
      },
      pullRoute: () => {
        order.push("jit_pull");
        return {
          messages: [{ seq: "#10", channel: "/demo#1234/general", sender: "@gus#1813", content: { text: "ping jit" }, time: "2026-12-01T10:00:00Z" }],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_gen_1", seq: 10 }],
        };
      },
      extraRoutes: [
        ["/api/community/users/me/inbox/ack", () => {
          order.push("unexpected_bg_ack");
          return { ok: true, applied: [], failed: [] };
        }],
      ],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) {
          capturedVoucher = ctx.credentialProxy.broker.mint(
            ctx.agentId, "launch_jit_1", ctx.credentialProxy.capabilities, ctx.credentialProxy.runnerKey,
          ).voucher;
        }
        return daemonFakeSession({
          onStart: (input) => { receivedInputs.push(input.text); },
          onSend: (input) => { receivedInputs.push(input.text); },
        });
      },
    }, async ({ sendWake, postProxy }) => {
      sendWake("launch_jit_1", "/demo#1234/general", 10);
      await vi.waitFor(() => expect(receivedInputs).toHaveLength(1), { timeout: 3000 });

      expect(receivedInputs[0]).toContain("ping jit");
      expect(receivedInputs[0]).not.toContain("Use `alook inbox pull`");
      const beaconId = extractAckBeacon(receivedInputs[0]);
      expect(order).toEqual(["jit_pull"]);

      const sendRes = await postProxy("/api/community/channels/resolve/messages", {
        channel: "/demo#1234/general",
        content: { text: "pong jit" },
        ack: beaconId,
      }, capturedVoucher);
      expect(sendRes.status).toBe(200);
      expect(order).toEqual(["jit_pull", "upstream_send"]);
      expect(sendPayloads).toEqual([{
        channel: "/demo#1234/general",
        content: { text: "pong jit" },
        ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_gen_1", seq: 10 }],
      }]);
    });
  });

  it("skips empty JIT pull without forging modelSeenSeq and falls back cleanly on pull error", async () => {
    const receivedInputs: string[] = [];
    let pullCalls = 0;

    await withJitBeaconHarness({
      prefix: "daemon-jit-edge-",
      botId: "bot_edge",
      botName: "EdgeBot",
      machineKey: "cmk_edge",
      runnerKey: "runner_edge",
      pullRoute: () => {
        pullCalls += 1;
        return pullCalls === 1
          ? { messages: [], hasMore: false, markedCount: 2 }
          : new Response("upstream error", { status: 503 });
      },
      sessionFactory: () => daemonFakeSession({
        onStart: (input) => { receivedInputs.push(input.text); },
        onSend: (input) => { receivedInputs.push(input.text); },
      }),
    }, async ({ sendWake }) => {
      sendWake("launch_empty_1", "/demo#1234/general", 20);
      await vi.waitFor(() => expect(pullCalls).toBe(1), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedInputs).toHaveLength(0);

      sendWake("launch_fallback_2", "/demo#1234/general", 20);
      await vi.waitFor(() => expect(receivedInputs).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(receivedInputs[0]).toContain("You have unread messages.");
      expect(receivedInputs[0]).toContain("Use `alook inbox pull` to read your messages.");
    });
  });

  it("defers JIT pull to dequeue for multi-batch queued wakes + private inbox (external IM & webhook), cancels covered wakes on ack, and keeps mid-pull arrivals", async () => {
    const serverMessages: Array<{
      seq: string;
      seqNum: number;
      channel: string;
      sender: string;
      content: { text: string };
      time: string;
    }> = [];
    let readCursor = 0;
    let pullCalls = 0;
    let midPullInjected = false;
    let activeSockets: FakeSocket[] = [];

    await withJitBeaconHarness({
      prefix: "daemon-jit-queue-merge-",
      botId: "bot_q",
      botName: "QueueBot",
      machineKey: "cmk_q",
      runnerKey: "runner_q",
      pullRoute: () => {
        pullCalls += 1;
        const unread = serverMessages.filter((m) => m.seqNum > readCursor);
        const maxSeq = unread.reduce((acc, m) => Math.max(acc, m.seqNum), 0);
        if (pullCalls === 1 && !midPullInjected) {
          midPullInjected = true;
          serverMessages.push({
            seq: "#12",
            seqNum: 12,
            channel: "/demo#1234/general",
            sender: "@gus#1813",
            content: { text: "arrived during pull 1" },
            time: "2026-12-01T11:30:05.000Z",
          });
          emitUnreadWake(activeSockets[0]!, "bot_q", "launch_q_12", "/demo#1234/general", 12);
        }
        return {
          messages: unread.map(({ seq, channel, sender, content, time }) => ({ seq, channel, sender, content, time })),
          hasMore: false,
          markedCount: 1,
          ...(maxSeq > 0 ? { ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_q_1", seq: maxSeq }] } : {}),
        };
      },
      extraRoutes: [
        ["/api/community/users/me/inbox/ack", (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { cursors: Array<{ channel: string; seq: number }> };
          for (const c of parsed.cursors) {
            if (c.seq > readCursor) readCursor = c.seq;
          }
          return { ok: true, applied: parsed.cursors.map((c) => ({ channel: c.channel, seq: c.seq })), failed: [] };
        }],
      ],
      batch: { mode: "queued", establishSessionId: "test-session" },
    }, async ({ sockets, batch: b, sendWake }) => {
      activeSockets = sockets;
      const batch = b!;
      sockets[0]!.emit("message", makeEventFrame("bot_q", "Initial Turn 1 work", { launchId: "launch_q_init" }));
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      serverMessages.push({
        seq: "#10", seqNum: 10, channel: "/demo#1234/general", sender: "@gus#1813",
        content: { text: "batch 1 alook msg" }, time: "2026-12-01T11:30:01.000Z",
      });
      sendWake("launch_q_10", "/demo#1234/general", 10);
      await vi.waitFor(() => expect(batch.queuedMessages).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      sockets[0]!.emit("message", makeEventFrame(
        "bot_q",
        '{"kind":"im","platform":"telegram","externalRef":"ext_tg_99","sender":"@alice","text":"ping from telegram"}',
        { launchId: "launch_q_im" },
      ));
      await vi.waitFor(() => expect(batch.queuedMessages).toHaveLength(2), { timeout: 3000 });

      serverMessages.push({
        seq: "#11", seqNum: 11, channel: "/demo#1234/general", sender: "@gus#1813",
        content: { text: "batch 2 alook msg" }, time: "2026-12-01T11:30:03.000Z",
      });
      sendWake("launch_q_11", "/demo#1234/general", 11);

      sockets[0]!.emit("message", makeEventFrame("bot_q", "[Webhook: GitHub] PR #1620 opened by Elwira", { launchId: "launch_q_wh" }));
      await vi.waitFor(() => expect(batch.queuedMessages).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      batch.emitEvent({ type: "turn_completed", turnId: "turn_1", commandIds: [], result: { outcome: "completed" } });
      await batch.flushQueued();
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(2), { timeout: 3000 });

      const turn2Prompt = batch.deliveredPrompts[1]!;
      expect(pullCalls).toBe(1);
      expect(turn2Prompt).toMatch(/You have 2 new unread messages \[ack:[a-z0-9]{4}\]:/);
      expect(turn2Prompt).toContain("batch 1 alook msg");
      expect(turn2Prompt).toContain("batch 2 alook msg");
      expect(turn2Prompt).toContain("You have 1 marked message. Resolve it before going dark unless on hold.");
      expect(turn2Prompt).not.toContain("message mark list");
      expect(turn2Prompt).toContain('"platform":"telegram"');
      expect(turn2Prompt).toContain("[Webhook: GitHub] PR #1620 opened by Elwira");

      expect(readCursor).toBe(0);
      readCursor = 11;
      await vi.waitFor(() => expect(batch.queuedMessages).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(1);

      batch.emitEvent({ type: "turn_completed", turnId: "turn_2", commandIds: [], result: { outcome: "completed" } });
      await batch.flushQueued();
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(batch.deliveredPrompts[2]).toContain("arrived during pull 1");
      expect(batch.deliveredPrompts[2]).toMatch(/\[ack:[a-z0-9]{4}\]/);

      await new Promise((r) => setTimeout(r, 80));
      expect(pullCalls).toBe(2);
      expect(batch.queuedMessages).toHaveLength(0);
    });
  });

  it("preserves external IM and webhook in a mixed queued batch when Alook JIT pull returns empty", async () => {
    let pullCalls = 0;

    await withJitBeaconHarness({
      prefix: "daemon-jit-mixed-empty-",
      botId: "bot_mix",
      botName: "MixBot",
      machineKey: "cmk_mix",
      runnerKey: "runner_mix",
      pullRoute: () => {
        pullCalls += 1;
        return { messages: [], hasMore: false, markedCount: 2 };
      },
      batch: { mode: "queued", establishSessionId: "test-session" },
    }, async ({ sockets, batch: b, sendWake }) => {
      const batch = b!;
      sockets[0]!.emit("message", makeEventFrame("bot_mix", "Turn 1", { launchId: "launch_mix_init" }));
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      sendWake("launch_mix_empty", "/demo#1234/general", 5);
      sockets[0]!.emit("message", makeEventFrame(
        "bot_mix",
        '{"kind":"im","platform":"feishu","externalRef":"ext_fs_1","text":"keep me"}',
        { launchId: "launch_mix_im" },
      ));
      sockets[0]!.emit("message", makeEventFrame("bot_mix", "[Webhook: Linear] Issue updated", { launchId: "launch_mix_wh" }));
      await vi.waitFor(() => expect(batch.queuedMessages).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      batch.emitEvent({ type: "turn_completed", turnId: "turn_1", commandIds: [], result: { outcome: "completed" } });
      await batch.flushQueued();
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(2), { timeout: 3000 });

      expect(pullCalls).toBe(1);
      expect(batch.deliveredPrompts[1]).not.toContain("You have unread messages");
      expect(batch.deliveredPrompts[1]).not.toContain("You have 2 marked messages");
      expect(batch.deliveredPrompts[1]).toContain('"platform":"feishu"');
      expect(batch.deliveredPrompts[1]).toContain("[Webhook: Linear] Issue updated");
    });
  });

  it("runs unified read-only pre-pull with per-bot cumulative --ack beacons on both idle wake and mid-turn steer (zero background ack, zero bodiless steer)", async () => {
    const channel = "/demo#1234/general";
    const channelId = "ch_gen_steer";
    let serverReadSeq = 0;
    let pullCalls = 0;
    const allMessages: Array<{ seq: number; text: string }> = [{ seq: 10, text: "initial question" }];
    const bgAckCalls: number[] = [];

    const formatMessages = (rows: typeof allMessages) =>
      rows.map((m) => ({ seq: `#${m.seq}`, channel, sender: "@peer#0001", content: { text: m.text }, time: "2026-12-07T08:00:00Z" }));

    await withJitBeaconHarness({
      prefix: "daemon-jit-steer-skip-",
      botId: "bot_steer",
      botName: "SteerBot",
      machineKey: "cmk_steer_skip",
      runnerKey: "runner_steer",
      upstreamHandler: ({ method, url, body }) => {
        if (url === "/api/community/channels/resolve/messages" && method === "POST") {
          const parsed = body as { channel: string; ackCursors?: Array<{ channel: string; channelId?: string; seq: number }> };
          const latestSeq = allMessages.at(-1)!.seq;
          const targetAck = (parsed.ackCursors ?? [])
            .filter((c) => c.channelId === channelId || c.channel === channel)
            .reduce((acc, c) => Math.max(acc, c.seq), 0);
          const effectiveSeen = Math.max(serverReadSeq, targetAck);
          if (latestSeq > effectiveSeen) {
            return { json: { state: "blocked", reason: "unaligned", unreadCount: latestSeq - effectiveSeen, latestSeq } };
          }
          serverReadSeq = Math.max(serverReadSeq, effectiveSeen, latestSeq + 1);
          return {
            json: {
              state: "sent",
              message: { seq: `#${latestSeq + 1}`, channel },
              ...(targetAck > 0 ? { ackApplied: [{ channel, seq: targetAck }] } : {}),
            },
          };
        }
        if (url === "/api/community/users/me/inbox/pull" && method === "POST") {
          const parsed = body as { ackCursors?: Array<{ channel: string; seq: number }>; ackPulled?: boolean };
          const applied: Array<{ channel: string; seq: number }> = [];
          for (const c of parsed.ackCursors ?? []) {
            if (c.channel === channel) {
              serverReadSeq = Math.max(serverReadSeq, c.seq);
              applied.push({ channel: c.channel, seq: c.seq });
            }
          }
          const unread = allMessages.filter((m) => m.seq > serverReadSeq);
          if (parsed.ackPulled && unread.length > 0) {
            const maxSeq = unread.at(-1)!.seq;
            serverReadSeq = Math.max(serverReadSeq, maxSeq);
            applied.push({ channel, seq: maxSeq });
          }
          return { json: { messages: formatMessages(unread), hasMore: false, markedCount: 0, ackApplied: applied, ackFailed: [] } };
        }
        return null;
      },
      pullRoute: () => {
        pullCalls += 1;
        const unread = allMessages.filter((m) => m.seq > serverReadSeq);
        return {
          messages: formatMessages(unread),
          hasMore: false,
          markedCount: 0,
          ackCursors: unread.length > 0 ? [{ channel, channelId, seq: unread.at(-1)!.seq }] : [],
        };
      },
      extraRoutes: [
        ["/api/community/users/me/inbox/ack", () => {
          bgAckCalls.push(1);
          return { ok: true, applied: [], failed: [] };
        }],
      ],
      batch: { mode: "steer", establishSessionId: "steer-sess", mintVoucher: { launchId: "launch_steer_1" } },
    }, async ({ batch: b, sendWake, postProxy }) => {
      const batch = b!;
      sendWake("launch_steer_10", channel, 10);

      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(1);
      expect(serverReadSeq).toBe(0);
      expect(bgAckCalls).toEqual([]);
      expect(batch.deliveredPrompts[0]).toContain("initial question");
      expect(batch.deliveredPrompts[0]).not.toContain("Use `alook inbox pull`");
      const beacon1 = extractAckBeacon(batch.deliveredPrompts[0]);

      allMessages.push({ seq: 11, text: "peer already replied" });
      sendWake("launch_steer_11", channel, 11);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(serverReadSeq).toBe(0);
      expect(bgAckCalls).toEqual([]);
      expect(batch.deliveredPrompts[1]).toContain("peer already replied");
      expect(batch.deliveredPrompts[1]).not.toContain("initial question");
      expect(batch.deliveredPrompts[1]).not.toContain("Use `alook inbox pull`");
      const beacon2 = extractAckBeacon(batch.deliveredPrompts[1]);
      expect(beacon2).not.toBe(beacon1);

      const blockedRes = await postProxy("/api/community/channels/resolve/messages", {
        channel, content: { text: "stale reply" }, ack: beacon1,
      });
      expect(blockedRes.status).toBe(200);
      expect(await blockedRes.json()).toEqual({ state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: 11 });

      const sentRes = await postProxy("/api/community/channels/resolve/messages", {
        channel, content: { text: "aligned reply" }, ack: beacon2,
      });
      expect(sentRes.status).toBe(200);
      expect(await sentRes.json()).toMatchObject({ state: "sent" });
      expect(serverReadSeq).toBeGreaterThanOrEqual(11);

      batch.emitEvent({ type: "turn_completed", turnId: batch.getActiveTurnId()!, commandIds: [], result: { outcome: "completed" } });

      allMessages.push({ seq: 13, text: "fresh idle turn" });
      sendWake("launch_steer_13", channel, 13);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(3);
      expect(batch.deliveredPrompts[2]).toContain("fresh idle turn");
      const beacon3 = extractAckBeacon(batch.deliveredPrompts[2]);

      const silentPull = await postProxy("/api/community/users/me/inbox/pull", { ack: beacon3, ackPulled: true });
      expect(silentPull.status).toBe(200);
      expect(await silentPull.json()).toMatchObject({ messages: [], ackApplied: [{ channel, seq: 13 }] });
      expect(serverReadSeq).toBe(13);
      expect(bgAckCalls).toEqual([]);
    });
  });

  it("does not enqueue or cumulatively swallow an unaccepted steer beacon when delivery never fires command_accepted", async () => {
    const seenPullBodies: Array<Record<string, unknown>> = [];
    let pullStep = 0;

    await withJitBeaconHarness({
      prefix: "daemon-unaccepted-beacon-",
      botId: "bot_unacc",
      botName: "UnaccBot",
      machineKey: "cmk_unacc",
      runnerKey: "runner_unacc",
      upstreamHandler: ({ url, body }) => {
        if (url === "/api/community/users/me/inbox/pull") {
          seenPullBodies.push(body);
          return { json: { messages: [], hasMore: false, markedCount: 0, ackApplied: [], ackFailed: [] } };
        }
        return null;
      },
      pullRoute: () => {
        pullStep += 1;
        return pullStep === 1
          ? {
              messages: [{ seq: "#5", channel: "/demo#1234/ch-unaccepted", sender: "@gus#1813", content: { text: "dropped steer" }, time: "2026-12-10T00:00:00Z" }],
              hasMore: false,
              markedCount: 0,
              ackCursors: [{ channel: "/demo#1234/ch-unaccepted", channelId: "ch_u", seq: 5 }],
            }
          : {
              messages: [{ seq: "#9", channel: "/demo#1234/ch-accepted", sender: "@gus#1813", content: { text: "real delivery" }, time: "2026-12-10T00:00:01Z" }],
              hasMore: false,
              markedCount: 0,
              ackCursors: [{ channel: "/demo#1234/ch-accepted", channelId: "ch_a", seq: 9 }],
            };
      },
      batch: {
        mode: "direct",
        establishSessionId: "unacc-sess",
        mintVoucher: { launchId: "launch_unacc" },
        onBeforeAccept: ({ attempt, resolved }) => attempt === 1
          ? {
              status: "rejected",
              commandId: resolved[0]!.id,
              error: { category: "cancelled", code: "turn_completed_before_command_acceptance", message: "cancelled", retryable: false },
            }
          : undefined,
      },
    }, async ({ batch: b, sendWake, postProxy }) => {
      const batch = b!;
      sendWake("launch_u1", "/demo#1234/ch-unaccepted", 5);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      extractAckBeacon(batch.deliveredPrompts[0]);

      sendWake("launch_u2", "/demo#1234/ch-accepted", 9);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
      const acceptedBeacon = extractAckBeacon(batch.deliveredPrompts[1]);

      const res = await postProxy("/api/community/users/me/inbox/pull", { ack: acceptedBeacon, ackPulled: true });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([{
        ackPulled: true,
        excludeDmChildThreads: true,
        ackCursors: [{ channel: "/demo#1234/ch-accepted", channelId: "ch_a", seq: 9 }],
      }]);
    });
  });

  it("does not trigger a mid-turn steer storm on truncated delivery (>20 messages) and keeps beacon ackable", async () => {
    const seenPullBodies: Array<Record<string, unknown>> = [];
    const unread21 = Array.from({ length: 21 }, (_, i) => ({
      channel: "/demo#1234/ch-burst",
      seq: `#${i + 1}`,
      sender: "@gus#1813",
      content: { text: `burst-${i + 1}` },
      time: "2026-12-10T10:00:00Z",
    }));

    await withJitBeaconHarness({
      prefix: "daemon-trunc-no-storm-",
      botId: "bot_trunc",
      botName: "Trunc",
      discriminator: "0001",
      machineKey: "cmk_trunc",
      runnerKey: "rk_trunc",
      upstreamHandler: ({ body }) => {
        seenPullBodies.push(body);
        return { json: { messages: [], hasMore: false, markedCount: 0, ackApplied: body.ackCursors ?? [], ackFailed: [] } };
      },
      pullRoute: {
        messages: unread21,
        hasMore: true,
        markedCount: 0,
        ackCursors: [{ channel: "/demo#1234/ch-burst", channelId: "ch_burst", seq: 21 }],
      },
      fallback: {},
      batch: { mode: "direct", mintVoucher: { capabilities: ["send", "read"] } },
    }, async ({ batch: b, sendWake, postProxy }) => {
      const batch = b!;
      sendWake("launch_trunc_25", "/demo#1234/ch-burst", 25);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(batch.deliveredPrompts).toHaveLength(1);
      expect(batch.deliveredPrompts[0]).toContain("(more unread remain)");
      const beaconId = extractAckBeacon(batch.deliveredPrompts[0]);

      const res = await postProxy("/api/community/users/me/inbox/pull", { ack: beaconId, ackPulled: true });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([{
        ackPulled: true,
        excludeDmChildThreads: true,
        ackCursors: [{ channel: "/demo#1234/ch-burst", channelId: "ch_burst", seq: 20 }],
      }]);
    });
  });

  it("clears pending inboxAckBeacons on server-initiated agent:reset so a fresh session never swallows pre-reset unreads", async () => {
    const seenPullBodies: Array<Record<string, unknown>> = [];
    let pullNum = 0;

    await withJitBeaconHarness({
      prefix: "daemon-reset-clear-beacons-",
      botId: "bot_rst",
      botName: "Rst",
      discriminator: "0001",
      machineKey: "cmk_rst",
      runnerKey: "rk_rst",
      upstreamHandler: ({ body }) => {
        seenPullBodies.push(body);
        return { json: { messages: [], hasMore: false, markedCount: 0, ackApplied: body.ackCursors ?? [], ackFailed: [] } };
      },
      pullRoute: () => {
        pullNum += 1;
        return pullNum === 1
          ? {
              messages: [{ channel: "/demo#1234/ch-pre-reset", seq: "#5", sender: "@gus#1813", content: { text: "old" }, time: "2026-12-10T10:00:00Z" }],
              hasMore: false,
              markedCount: 0,
              ackCursors: [{ channel: "/demo#1234/ch-pre-reset", channelId: "ch_old", seq: 5 }],
            }
          : {
              messages: [{ channel: "/demo#1234/ch-post-reset", seq: "#2", sender: "@gus#1813", content: { text: "new" }, time: "2026-12-10T10:01:00Z" }],
              hasMore: false,
              markedCount: 0,
              ackCursors: [{ channel: "/demo#1234/ch-post-reset", channelId: "ch_new", seq: 2 }],
            };
      },
      fallback: {},
      batch: { mode: "direct", mintVoucher: { capabilities: ["send", "read"] } },
    }, async ({ sockets, batch: b, sendWake, postProxy }) => {
      const batch = b!;
      sendWake("launch_pre", "/demo#1234/ch-pre-reset", 5);
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:reset",
        agentId: "bot_rst",
        launchId: "launch_reset",
        config: defaultRuntimeConfig(),
      }));
      await new Promise((resolve) => setTimeout(resolve, 40));

      sendWake("launch_post", "/demo#1234/ch-post-reset", 2);
      let postResetPrompt = "";
      await vi.waitFor(() => {
        const match = batch.deliveredPrompts.find((p) => p.includes("/demo#1234/ch-post-reset"));
        expect(match).toBeTruthy();
        postResetPrompt = match!;
      }, { timeout: 3000 });
      const postResetBeacon = extractAckBeacon(postResetPrompt);

      const res = await postProxy("/api/community/users/me/inbox/pull", { ack: postResetBeacon, ackPulled: true });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([{
        ackPulled: true,
        excludeDmChildThreads: true,
        ackCursors: [{ channel: "/demo#1234/ch-post-reset", channelId: "ch_new", seq: 2 }],
      }]);
    });
  });
});


describe("createDaemon — Rule A activity-only sync (zero daemon typing frames)", () => {
  it("emits zero agent_typing/agent_typing_stop frames across wake, proxy mark/send, and idle while self-healing running activity and stopping timers on idle", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-rule-a-activity-", "bot_a2");

    stubDaemonFetch({
      runnerKey: "rk_a2",
      follows: {
        bot_a2: [{ channelId: "ch_followed", channel: "/Alook#5620/followed", markRefs: ["/Alook#5620/followed#1"] }],
      },
      routes: [
        ["/inbox/pull", {
          messages: [{
            msg_ref: "/Alook#5620/unfollowed#9",
            sender: "@gus#1813",
            content: { text: "quick check" },
            time: new Date().toISOString(),
          }],
          hasMore: false,
          markedCount: 1,
          ackCursors: [{ channelId: "ch_unfollowed", channel: "/Alook#5620/unfollowed", seq: 9 }],
        }],
      ],
      fallback: { bots: [] },
    });

    const sessions: DaemonFakeSession[] = [];
    let activeCommandId = "";
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_rule_a",
      workingDirectoryBase,
      driverFor: persistentDirectDriver,
      activityReassertMs: 40,
      tickIntervalMs: 1_000_000,
      sessionFactory: capturingSessionFactory(sessions, {
        establish: false,
        emitTurnStarted: false,
        onStart: (input) => { activeCommandId = input.id; },
      }),
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      ws.emit("message", JSON.stringify({ type: "bot:added", botId: "bot_a2", name: "Bot A2", discriminator: "1234" }));
      ws.emit("message", makeWakeFrame("bot_a2", {
        launchId: "launch_a2",
        unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/unfollowed", latestSeq: 9, channelId: "ch_unfollowed" },
      }));

      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "s_a2" });
      await vi.waitFor(() => {
        const states = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").map((f) => f.state);
        expect(states.at(-1)).toBe("idle");
      });

      await sessions[0]!.fire("agent_event", {
        type: "turn_started",
        turnId: "turn_a2_1",
        commandIds: [activeCommandId],
      });

      // Wait for at least two `running` activity frames (initial transition + 40ms self-heal tick).
      await vi.waitFor(() => {
        const runningFrames = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2" && f.state === "running");
        expect(runningFrames.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 2_000 });

      // Complete turn -> idle stops the activity self-heal timer cleanly.
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "turn_a2_1",
        commandIds: [activeCommandId],
        result: { outcome: "completed" },
      });
      await vi.waitFor(() => {
        const activityStates = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").map((f) => f.state);
        expect(activityStates.at(-1)).toBe("idle");
      });

      const countAtIdle = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").length;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2")).toHaveLength(countAtIdle);

      // Daemon MUST NEVER emit any agent_typing or agent_typing_stop frames.
      expect(ws.frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("emits zero typing frames across real proxy mark/send(--ack), isolates sibling bots, and stops reassert timer on daemon.stop()", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-rule-a-proxy-", "bot_alpha", "bot_beta");
    const realFetch = globalThis.fetch;
    const vouchers = new Map<string, string>();
    const sessionsByBot = new Map<string, DaemonFakeSession>();
    const commandIdByBot = new Map<string, string>();
    const seenUpstreamSendBodies: Array<Record<string, unknown>> = [];
    const seenStartPrompts = new Map<string, string>();

    const upstream = await startJsonUpstream(({ method, url, body }) => {
      if (url === "/api/community/messages/resolve/properties" && method === "PUT") {
        return {
          json: {
            type: "mark",
            value: true,
            following: true,
            changed: true,
            follow: { state: "following", channel: body.channel, channelId: "ch_alpha", resetBackoff: true },
          },
        };
      }
      if (url === "/api/community/channels/resolve/messages" && method === "POST") {
        seenUpstreamSendBodies.push(body);
        return {
          json: {
            state: "sent",
            message: { id: "msg_proxy_1", channel: body.channel, seq: "#10", createdAt: new Date().toISOString() },
            ackApplied: [{ channel: body.channel, channelId: "ch_alpha", seq: 9 }],
            ackFailed: [],
          },
        };
      }
      return { json: { ok: true } };
    });

    stubDaemonFetch({
      passthroughProxyUrl: upstream.url,
      realFetch,
      bots: [
        { id: "bot_alpha", name: "Alpha", discriminator: "0001", runtime: "codex" },
        { id: "bot_beta", name: "Beta", discriminator: "0002", runtime: "codex" },
      ],
      runnerKey: "rk_rule_a_proxy",
      follows: {},
      routes: [
        ["/inbox/pull", {
          messages: [{
            seq: "#9",
            channel: "/Alook#5620/alpha",
            sender: "@gus#1813",
            content: { text: "ping" },
            time: new Date().toISOString(),
          }],
          ackCursors: [{ channelId: "ch_alpha", channel: "/Alook#5620/alpha", seq: 9 }],
          hasMore: false,
          markedCount: 0,
        }],
      ],
    });

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_rule_a_proxy",
      serverUrl: upstream.url,
      workingDirectoryBase,
      activityReassertMs: 40,
      tickIntervalMs: 1_000_000,
      capabilities: ["send", "read"],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) {
          vouchers.set(
            ctx.agentId,
            ctx.credentialProxy.broker.mint(ctx.agentId, `launch_${ctx.agentId}`, ctx.credentialProxy.capabilities, ctx.credentialProxy.runnerKey).voucher,
          );
        }
        const session = daemonFakeSession({
          establish: false,
          emitTurnStarted: false,
          onStart: (input) => {
            commandIdByBot.set(ctx.agentId, input.id);
            seenStartPrompts.set(ctx.agentId, input.text);
          },
        });
        sessionsByBot.set(ctx.agentId, session);
        return session;
      },
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");

      // Wake both bots; only bot_alpha enters running while bot_beta stays idle.
      ws.emit("message", makeWakeFrame("bot_alpha", {
        launchId: "launch_bot_alpha",
        unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/alpha", latestSeq: 9, channelId: "ch_alpha" },
      }));
      ws.emit("message", makeWakeFrame("bot_beta", {
        launchId: "launch_bot_beta",
        unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/beta", latestSeq: 2, channelId: "ch_beta" },
      }));

      await vi.waitFor(() => expect(sessionsByBot.size).toBe(2), { timeout: 3_000 });
      await sessionsByBot.get("bot_alpha")!.fire("runtime_event", { kind: "session_init", sessionId: "s_alpha" });
      await sessionsByBot.get("bot_beta")!.fire("runtime_event", { kind: "session_init", sessionId: "s_beta" });
      await sessionsByBot.get("bot_alpha")!.fire("agent_event", {
        type: "turn_started",
        turnId: "turn_alpha_1",
        commandIds: [commandIdByBot.get("bot_alpha")!],
      });

      await vi.waitFor(() => {
        const alphaRunning = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha" && f.state === "running");
        expect(alphaRunning.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 2_000 });
      expect(ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_beta" && f.state === "running")).toEqual([]);

      // Drive real proxy mark + message send with real --ack beacon expansion while running.
      const voucher = vouchers.get("bot_alpha")!;
      const beaconMatch = seenStartPrompts.get("bot_alpha")?.match(/\[ack:([a-z0-9]{4})\]/);
      expect(beaconMatch).not.toBeNull();
      const markRes = await realFetch(`${daemon.proxyUrl}/api/community/messages/resolve/properties`, {
        method: "PUT",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/Alook#5620/alpha", seq: 9, property: { type: "mark", value: true } }),
      });
      expect(markRes.status).toBe(200);
      const sendRes = await realFetch(`${daemon.proxyUrl}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/Alook#5620/alpha",
          content: { text: "working on it" },
          ack: beaconMatch![1],
        }),
      });
      expect(sendRes.status).toBe(200);
      expect(seenUpstreamSendBodies.at(-1)?.ackCursors).toEqual([
        { channelId: "ch_alpha", channel: "/Alook#5620/alpha", seq: 9 },
      ]);
      expect(ws.frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);

      // Stopping the daemon while bot_alpha is still running must clear its 40ms reassert timer cleanly.
      await daemon.stop();
      const countAfterStop = ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha").length;
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(ws.frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha")).toHaveLength(countAfterStop);
      expect(ws.frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
    } finally {
      await daemon.stop().catch(() => {});
      await upstream.close();
    }
  });
});

describe("createDaemon — enrollAgent concurrency", () => {
  async function withEnrollHarness(
    opts: {
      prefix: string;
      botId: string;
      botName: string;
      machineKey: string;
      resyncWakes?: Record<string, unknown>;
      seedDir?: (root: string) => void;
      onEnroll: () => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>;
    },
    fn: (ctx: {
      ws: FakeSocket;
      capturedRunnerKeys: string[];
      sendWake: (launchId: string, latestSeq: number) => void;
    }) => Promise<void>,
  ) {
    const root = makeTempWorkdir(opts.prefix);
    opts.seedDir?.(root);
    const sockets: FakeSocket[] = [];
    const capturedRunnerKeys: string[] = [];
    stubDaemonFetch({
      bots: [{ id: opts.botId, name: opts.botName, discriminator: "0001", runtime: "codex-cli" }],
      follows: {},
      routes: [
        ["/resync-wakes", opts.resyncWakes ?? { attempted: 0, markedBotIds: [] }],
        ["/enroll-agent", opts.onEnroll],
      ],
      fallback: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: opts.machineKey,
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "codex-cli" }],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) capturedRunnerKeys.push(ctx.credentialProxy.runnerKey);
        return daemonFakeSession();
      },
    });
    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await fn({
        ws,
        capturedRunnerKeys,
        sendWake: (launchId, latestSeq) => emitUnreadWake(ws, opts.botId, launchId, "/demo#1234/general", latestSeq, { runtime: "codex-cli" }),
      });
    } finally {
      await daemon.stop();
    }
  }

  it("coalesces concurrent enrollAgent calls on startup so mintAgentRunnerKey never hard-deletes an active session's key", async () => {
    let enrollCount = 0;
    let releaseEnroll!: () => void;
    const enrollGate = new Promise<void>((resolve) => { releaseEnroll = resolve; });

    await withEnrollHarness({
      prefix: "daemon-enroll-dedupe-",
      botId: "bot_race",
      botName: "RaceBot",
      machineKey: "cmk_enroll_dedupe",
      resyncWakes: { attempted: 1, markedBotIds: ["bot_race"] },
      seedDir: (root) => {
        writeFileSync(join(root, "interrupted-turns.json"), JSON.stringify([{ agentId: "bot_race", sessionId: null, interruptedAt: Date.now() }]));
      },
      onEnroll: async () => {
        enrollCount += 1;
        const issued = `rk_seq_${enrollCount}`;
        await enrollGate;
        return { runnerKey: issued };
      },
    }, async ({ capturedRunnerKeys, sendWake }) => {
      try {
        await vi.waitFor(() => expect(enrollCount).toBe(1));
        sendWake("wake-during-enroll", 12);
        await drainEventTasks();
        expect(enrollCount).toBe(1);
        releaseEnroll();
        await vi.waitFor(() => expect(capturedRunnerKeys.length).toBeGreaterThanOrEqual(1));
        expect(new Set(capturedRunnerKeys)).toEqual(new Set(["rk_seq_1"]));
        expect(enrollCount).toBe(1);
      } finally {
        releaseEnroll();
      }
    });
  });

  it("clears in-flight enrollAgent state on failure so a subsequent wake retries and succeeds", async () => {
    let enrollCount = 0;
    await withEnrollHarness({
      prefix: "daemon-enroll-retry-",
      botId: "bot_retry",
      botName: "RetryBot",
      machineKey: "cmk_enroll_retry",
      onEnroll: () => {
        enrollCount += 1;
        return enrollCount === 1
          ? Response.json({ error: "transient 503" }, { status: 503 })
          : { runnerKey: "rk_after_retry" };
      },
    }, async ({ capturedRunnerKeys, sendWake }) => {
      await drainEventTasks();
      sendWake("wake-1", 1);
      await vi.waitFor(() => expect(enrollCount).toBe(1));
      await drainEventTasks();
      expect(capturedRunnerKeys).toEqual([]);

      sendWake("wake-2", 2);
      await vi.waitFor(() => expect(capturedRunnerKeys).toEqual(["rk_after_retry"]));
      expect(enrollCount).toBe(2);
    });
  });

  it("does not cache a stale in-flight enrollAgent key if bot:removed arrived mid-flight", async () => {
    let enrollCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    await withEnrollHarness({
      prefix: "daemon-enroll-removed-",
      botId: "bot_rem",
      botName: "RemBot",
      machineKey: "cmk_enroll_removed",
      onEnroll: async () => {
        enrollCount += 1;
        if (enrollCount === 1) {
          await firstGate;
          return { runnerKey: "rk_stale_before_remove" };
        }
        return { runnerKey: "rk_fresh_after_readd" };
      },
    }, async ({ ws, capturedRunnerKeys, sendWake }) => {
      try {
        await drainEventTasks();
        sendWake("wake-before-remove", 1);
        await vi.waitFor(() => expect(enrollCount).toBe(1));
        ws.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_rem" }));
        releaseFirst();
        await drainEventTasks();

        sendWake("wake-after-readd", 2);
        await vi.waitFor(() => expect(capturedRunnerKeys).toEqual(["rk_fresh_after_readd"]));
        expect(enrollCount).toBe(2);
      } finally {
        releaseFirst();
      }
    });
  });
});

describe("createDaemon — follow hydration", () => {
  it("retries transient startup follow-hydration failures and hydrates the follow watchdog without emitting typing frames", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-follow-retry-", "bot_evan");
    const sockets: FakeSocket[] = [];
    let followAttempts = 0;
    const followClock = makeFakeFollowClock({ scheduleMs: [60_000] });
    const deliveredPrompts: string[] = [];

    stubDaemonFetch({
      passthroughProxyUrl: "",
      bots: [{ id: "bot_evan", name: "Evan", discriminator: "6524", runtime: "mock" }],
      runnerKey: "rk_evan",
      imTriggers: [],
      routes: [
        ["/api/community/daemon/follow", () => {
          followAttempts += 1;
          if (followAttempts === 1) throw new TypeError("fetch failed");
          if (followAttempts === 2) return new Response("unavailable", { status: 503 });
          return {
            follows: {
              bot_evan: [
                { channelId: "ch_uiux", channel: "/Alook#5620/gus-uiux", updatedAt: "2026-12-09T16:55:42Z" },
              ],
            },
          };
        }],
      ],
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_retry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      followHydrationRetryDelaysMs: [20, 20],
      channelFollowClock: followClock.clock,
      sessionFactory: daemonSessionFactory({ onStart: (input) => { deliveredPrompts.push(input.text); } }),
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => expect(followAttempts).toBe(3), { timeout: 3000 });
      await vi.waitFor(() => expect(followClock.timers).toHaveLength(1), { timeout: 3000 });

      followClock.timers[0]!.callback();
      await vi.waitFor(() => expect(deliveredPrompts.some((text) => text.includes("/Alook#5620/gus-uiux"))).toBe(true), { timeout: 3000 });
      expect(ws.sent.some((m) => m.includes('"type":"agent_typing"') || m.includes('"type":"agent_typing_stop"'))).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("discards a stale in-flight follow hydration retry if a local follow mutation landed meanwhile and re-fetches fresh state", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-follow-stale-", "bot_stale");
    const sockets: FakeSocket[] = [];
    const realFetch = globalThis.fetch;
    let capturedVoucher = "";
    let followAttempts = 0;
    let releaseSecondFetch!: () => void;
    const secondFetchGate = new Promise<void>((resolve) => { releaseSecondFetch = resolve; });
    let secondFetchStarted!: () => void;
    const secondFetchStartedPromise = new Promise<void>((resolve) => { secondFetchStarted = resolve; });

    const upstream = await startJsonUpstream(({ method, url, body }) => {
      if (url === "/api/community/messages/resolve/properties" && method === "PUT") {
        return {
          json: {
            type: "mark",
            value: true,
            following: true,
            changed: true,
            follow: { state: "following", channel: body.channel, channelId: "ch_new", resetBackoff: true },
          },
        };
      }
      return null;
    });

    stubDaemonFetch({
      passthroughProxyUrl: upstream.url,
      realFetch,
      bots: [{ id: "bot_stale", name: "StaleBot", discriminator: "0001", runtime: "codex-cli" }],
      runnerKey: "rk_stale",
      imTriggers: [],
      routes: [
        ["/api/community/daemon/follow", async () => {
          followAttempts += 1;
          if (followAttempts === 1) return new Response("err", { status: 502 });
          if (followAttempts === 2) {
            secondFetchStarted();
            await secondFetchGate;
            return { follows: {} };
          }
          return {
            follows: {
              bot_stale: [
                { channelId: "ch_new", channel: "/Alook#5620/ch-new", updatedAt: "2026-12-09T17:30:00Z" },
              ],
            },
          };
        }],
      ],
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_stale",
      serverUrl: upstream.url,
      runtimeReport: [{ id: "codex-cli" }],
      followHydrationRetryDelaysMs: [20],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) {
          capturedVoucher = ctx.credentialProxy.broker.mint(
            ctx.agentId,
            "launch_stale",
            ctx.credentialProxy.capabilities,
            ctx.credentialProxy.runnerKey,
          ).voucher;
        }
        return daemonFakeSession();
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => expect(ws.sent.some((m) => m.includes('"type":"ready"'))).toBe(true));

      ws.emit("message", makeWakeFrame("bot_stale", {
        launchId: "launch_stale",
        unreadNotice: { channel: "/Alook#5620/ch-new", latestSeq: 1 },
      }, "codex-cli"));
      await secondFetchStartedPromise;
      await vi.waitFor(() => expect(capturedVoucher.length).toBeGreaterThan(0), { timeout: 3000 });

      const followStart = await realFetch(`${daemon.proxyUrl}/api/community/messages/resolve/properties`, {
        method: "PUT",
        headers: { authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/Alook#5620/ch-new", seq: 1, property: { type: "mark", value: true } }),
      });
      expect(followStart.status).toBe(200);

      releaseSecondFetch();
      await vi.waitFor(() => expect(followAttempts).toBe(3), { timeout: 3000 });
    } finally {
      releaseSecondFetch();
      await daemon.stop();
      await upstream.close();
    }
  });

  it("keeps open non-blocked channel follow active across max-backoff reminders and reconnects without calling DELETE /api/community/daemon/follow", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-follow-no-autocancel-");
    const sockets: FakeSocket[] = [];
    let deleteAttempts = 0;
    const followClock = makeFakeFollowClock({ scheduleMs: [60_000] });

    stubDaemonFetch({
      passthroughProxyUrl: "",
      bots: [{ id: "bot_auto", name: "AutoBot", discriminator: "0001", runtime: "mock" }],
      runnerKey: "rk_auto",
      imTriggers: [],
      routes: [
        ["/api/community/daemon/follow", async (_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
            deleteAttempts += 1;
            return { ok: true, cleared: ["ch_auto"] };
          }
          return {
            follows: {
              bot_auto: [{
                channelId: "ch_auto",
                channel: "/Alook#5620/auto-chan",
                updatedAt: "2026-12-10T06:00:00Z",
                lastActivityAt: "2026-12-09T00:00:00Z",
                markRefs: ["/Alook#5620/auto-chan#1"],
              }],
            },
          };
        }],
      ],
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_no_auto_unfollow",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: daemonSessionFactory(),
      followHydrationRetryDelaysMs: [25],
      channelFollowClock: followClock.clock,
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => expect(followClock.activeTimers()).toHaveLength(1), { timeout: 3000 });

      // Fire two consecutive max-backoff reminders -> channel stays followed, 0 DELETE calls.
      const fireCurrentTimer = (atMs: number) => {
        followClock.setNow(atMs);
        const current = followClock.activeTimers()[0]!;
        current.cancelled = true;
        current.callback();
      };
      fireCurrentTimer(1000 + 60_000);
      await vi.waitFor(() => expect(followClock.activeTimers()).toHaveLength(1), { timeout: 3000 });
      fireCurrentTimer(1000 + 120_000);
      await vi.waitFor(() => expect(followClock.activeTimers()).toHaveLength(1), { timeout: 3000 });
      expect(followClock.timers).toHaveLength(3);
      expect(deleteAttempts).toBe(0);

      // Reconnect hydration keeps the timer active and still never sends DELETE.
      ws.emit("open");
      await new Promise((r) => setTimeout(r, 30));
      expect(deleteAttempts).toBe(0);
      expect(followClock.activeTimers()).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  it("does not retry non-retryable follow-hydration 404 errors", async () => {
    const workingDirectoryBase = makeTempWorkdir("daemon-follow-404-");
    const sockets: FakeSocket[] = [];
    let followAttempts = 0;

    stubDaemonFetch({
      bots: [],
      routes: [
        ["/api/community/daemon/follow", () => {
          followAttempts += 1;
          return new Response("not found", { status: 404 });
        }],
      ],
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_404",
      serverUrl: "http://server.invalid",
      followHydrationRetryDelaysMs: [15],
      providerQuotaReader: async () => null,
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(followAttempts).toBe(1), { timeout: 2000 });
      await new Promise((r) => setTimeout(r, 80));
      expect(followAttempts).toBe(1);
    } finally {
      await daemon.stop();
    }
  });

  it("awaits stop & mid-spawn teardown before deleting managed bot dir, and skips deletion on stop failure or deactivation", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-bot-removed-dir-"));
    const sockets: FakeSocket[] = [];
    const botIds = ["bot_pause", "bot_pending", "bot_fail_stop", "bot_mid_spawn"] as const;
    for (const id of botIds) {
      mkdirSync(join(root, id, ".context_timeline"), { recursive: true });
      writeFileSync(join(root, id, "memory.md"), `# ${id}\n`);
    }

    let releasePendingStop!: () => void;
    const pendingStopGate = new Promise<void>((r) => { releasePendingStop = r; });
    let releaseMidSpawn!: () => void;
    const midSpawnGate = new Promise<void>((r) => { releaseMidSpawn = r; });
    const started = new Set<string>();
    const spawnStarted = new Set<string>();

    stubDaemonFetch({
      bots: botIds.map((id) => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
      follows: {},
      runnerKey: "runner_test",
    });

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_bot_rm",
      workingDirectoryBase: root,
      daemonDir: join(root, "daemons", "cm_test_bot_rm"),
      serverUrl: "http://server.invalid",
      sessionFactory: async ({ agentId, ctx }) => {
        spawnStarted.add(agentId);
        if (agentId === "bot_mid_spawn") {
          await midSpawnGate;
          // Simulate late adapter init touching workingDirectory right before returning session
          mkdirSync(ctx.workingDirectory, { recursive: true });
          writeFileSync(join(ctx.workingDirectory, "late-file.txt"), "late\n");
        }
        const session = daemonFakeSession({
          onStart: () => { started.add(agentId); },
        });
        let failStopOnce = true;
        const origStop = session.stop.bind(session);
        session.stop = async (opts) => {
          if (agentId === "bot_pending") await pendingStopGate;
          if (agentId === "bot_fail_stop" && failStopOnce) {
            failStopOnce = false;
            return { status: "failed", error: new Error("still alive") } as never;
          }
          return origStop(opts);
        };
        return session;
      },
    });
    try {
      sockets[0]!.emit("open");
      for (const id of ["bot_pending", "bot_fail_stop", "bot_mid_spawn"]) {
        sockets[0]!.emit("message", makeWakeFrame(id, {
          launchId: `wake-${id}`,
          unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
        }));
      }
      await vi.waitFor(() => {
        expect(started.has("bot_pending")).toBe(true);
        expect(started.has("bot_fail_stop")).toBe(true);
        expect(spawnStarted.has("bot_mid_spawn")).toBe(true);
      });

      // 1. Deactivation without reason preserves workspace
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_pause" }));
      // 2. Live bot with pending stop stays intact until stop resolves
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_pending", reason: "deleted" }));
      // 3. Failed stop skips workspace deletion
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_fail_stop", reason: "deleted" }));
      // 4. Mid-spawn deletion awaits spawn factory & stops late session before rmSync
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_mid_spawn", reason: "deleted" }));

      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(existsSync(join(root, "bot_pause"))).toBe(true);
      expect(existsSync(join(root, "bot_pending"))).toBe(true);
      expect(existsSync(join(root, "bot_fail_stop"))).toBe(true);
      expect(existsSync(join(root, "bot_mid_spawn"))).toBe(true);

      releasePendingStop();
      releaseMidSpawn();
      await vi.waitFor(() => {
        expect(existsSync(join(root, "bot_pending"))).toBe(false);
        expect(existsSync(join(root, "bot_mid_spawn"))).toBe(false);
      });
      expect(existsSync(join(root, "bot_pause"))).toBe(true);
      expect(existsSync(join(root, "bot_fail_stop"))).toBe(true);
    } finally {
      releasePendingStop();
      releaseMidSpawn();
      await daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates per-daemonDir telemetry so a 0-bot sibling reconnect after midnight never wipes another machine's usage", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const root = mkdtempSync(join(tmpdir(), "daemon-telemetry-isolation-"));
    const machineADir = join(root, "daemons", "machine-a");
    const machineBDir = join(root, "daemons", "machine-b");
    mkdirSync(join(root, "bot_1"), { recursive: true });
    mkdirSync(machineADir, { recursive: true });
    mkdirSync(machineBDir, { recursive: true });

    const socketsA: FakeSocket[] = [];
    const socketsB: FakeSocket[] = [];
    const socketsA2: FakeSocket[] = [];
    const sessionsA: DaemonFakeSession[] = [];
    let daemonA: RunningDaemon | null = null;
    let daemonB: RunningDaemon | null = null;
    let daemonA2: RunningDaemon | null = null;

    stubDaemonFetch({
      runnerKey: "runner_test",
      bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }],
    });

    try {
      vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
      daemonA = await makeTestDaemon(socketsA, {
        machineKey: "cmk_machine_a",
        workingDirectoryBase: root,
        daemonDir: machineADir,
        serverUrl: "http://server.invalid",
        runtimeReport: [{ id: "claude", status: "healthy" }],
        driverFor: () => fullFakeDriver("claude"),
        sessionFactory: capturingSessionFactory(sessionsA),
      });
      socketsA[0]!.emit("open");
      socketsA[0]!.emit("message", makeWakeFrame("bot_1", {
        launchId: "launch_d_minus_31",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }, "claude"));
      await vi.waitFor(() => expect(sessionsA).toHaveLength(1));
      await sessionsA[0]!.fire("agent_event", {
        type: "token_usage",
        source: "claude_d_minus_31",
        usage: { input: 100, output: 10, cache: 5 },
      });
      await sessionsA[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });
      await vi.waitFor(() => expect(
        (socketsA[0]!.frames() as any[]).some((f) => f.type === "agent_activity" && f.state === "idle"),
      ).toBe(true));

      vi.setSystemTime(new Date("2026-11-01T12:00:00.000Z"));
      await sessionsA[0]!.fire("agent_event", {
        type: "token_usage",
        source: "claude_day_d",
        usage: { input: 200, output: 20, cache: 10 },
      });
      await vi.waitFor(() => expect(
        (socketsA[0]!.frames() as any[]).some((f) =>
          f.type === "agent_activity"
          && f.dailyUsage?.some((s: any) => s.day === "2026-11-01" && s.metrics.input === 200)),
      ).toBe(true));

      daemonB = await makeTestDaemon(socketsB, {
        machineKey: "cmk_machine_b",
        workingDirectoryBase: root,
        daemonDir: machineBDir,
        serverUrl: "http://server.invalid",
        runtimeReport: [{ id: "claude", status: "healthy" }],
      });
      socketsB[0]!.emit("open");
      await vi.waitFor(() => expect(
        (socketsB[0]!.frames() as any[]).some((f) => f.type === "ready"),
      ).toBe(true));

      vi.setSystemTime(new Date("2026-11-02T12:00:00.000Z"));
      await sessionsA[0]!.fire("agent_event", {
        type: "token_usage",
        source: "claude_day_d1",
        usage: { input: 300, output: 30, cache: 15 },
      });
      await vi.waitFor(() => expect(
        (socketsA[0]!.frames() as any[]).some((f) =>
          f.type === "agent_activity"
          && f.dailyUsage?.some((s: any) => s.day === "2026-11-02" && s.metrics.input === 300)),
      ).toBe(true));

      vi.setSystemTime(new Date("2026-11-03T01:00:00.000Z"));
      socketsB[0]!.emit("close");
      await vi.waitFor(() => expect(socketsB.length).toBeGreaterThanOrEqual(2));
      socketsB[1]!.emit("open");
      await vi.waitFor(() => expect(
        (socketsB[1]!.frames() as any[]).some((f) => f.type === "ready"),
      ).toBe(true));

      await daemonA.stop();
      daemonA = null;

      daemonA2 = await makeTestDaemon(socketsA2, {
        machineKey: "cmk_machine_a",
        workingDirectoryBase: root,
        daemonDir: machineADir,
        serverUrl: "http://server.invalid",
        runtimeReport: [{ id: "claude", status: "healthy" }],
      });
      socketsA2[0]!.emit("open");
      await vi.waitFor(() => expect(
        (socketsA2[0]!.frames() as any[]).some((f) => f.type === "agent_activity" && f.agentId === "bot_1"),
      ).toBe(true));

      const botActivity = (socketsA2[0]!.frames() as any[]).find((f) => f.type === "agent_activity" && f.agentId === "bot_1");
      expect(botActivity?.dailyUsage).toEqual(expect.arrayContaining([
        expect.objectContaining({ day: "2026-11-01", metrics: { input: 200, output: 20, cache: 10 } }),
        expect.objectContaining({ day: "2026-11-02", metrics: { input: 300, output: 30, cache: 15 } }),
      ]));

      const activityBFrames = [...socketsB[0]!.frames(), ...socketsB[1]!.frames()].filter((f: any) => f.type === "agent_activity");
      expect(activityBFrames).toEqual([]);
      expect(existsSync(join(machineADir, ".telemetry", "daily-token-usage.json"))).toBe(true);
      expect(existsSync(join(machineBDir, ".telemetry", "daily-token-usage.json"))).toBe(false);
      expect(existsSync(join(root, ".telemetry", "daily-token-usage.json"))).toBe(false);
    } finally {
      await daemonA?.stop();
      await daemonB?.stop();
      await daemonA2?.stop();
      vi.useRealTimers();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveAgentWorkdir rejects path traversal, separators, dots, and NUL bytes while preserving safe bot IDs", () => {
    const base = "/tmp/alook-daemon-base";
    expect(resolveAgentWorkdir(base, "bot_1")).toBe(join(base, "bot_1"));
    expect(resolveAgentWorkdir(base, "bot-abc.2")).toBe(join(base, "bot-abc.2"));
    for (const bad of ["", ".", "..", "...", "../escape", "a/b", "a\\b", "bot\0id", "bot id"]) {
      expect(() => resolveAgentWorkdir(base, bad), `agentId=${JSON.stringify(bad)}`).toThrow(/invalid agentId/i);
    }
  });

  it("ensureAgentWorkdir creates missing leaf directories safely and never follows symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "alook-ensure-workdir-"));
    try {
      const missingBase = join(root, "nested", "daemon");
      const created = ensureAgentWorkdir(missingBase, "bot_new");
      expect(created).toBe(join(missingBase, "bot_new"));
      expect(lstatSync(created).isDirectory()).toBe(true);

      const outsideTarget = join(root, "outside");
      mkdirSync(outsideTarget);
      const symlinkedAgent = join(missingBase, "bot_link");
      symlinkSync(outsideTarget, symlinkedAgent);
      ensureAgentWorkdir(missingBase, "bot_link");
      expect(lstatSync(symlinkedAgent).isSymbolicLink()).toBe(true);

      const symlinkedBase = join(root, "base_link");
      symlinkSync(outsideTarget, symlinkedBase);
      ensureAgentWorkdir(symlinkedBase, "bot_in_link");
      expect(existsSync(join(outsideTarget, "bot_in_link"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["agent:reset", "machine:reset_all"] as const)(
    "resets a never-started bound bot via %s without resume_control_update_failed",
    async (commandType) => {
      stubDaemonFetch({
        bots: [{ id: "bot_fresh", name: "Fresh", discriminator: "0001", runtime: "codex-cli" }],
        runnerKey: "rk_fresh",
      });

      const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-unstarted-reset-"));
      const sockets: FakeSocket[] = [];
      const spawned: string[] = [];
      const daemon = await makeTestDaemon(sockets, {
        machineKey: "cmk_unstarted",
        serverUrl: "http://server.invalid",
        workingDirectoryBase,
        runtimeReport: [{ id: "codex-cli", status: "healthy" }],
        driverFor: () => fullFakeDriver("codex-cli"),
        sessionFactory: daemonSessionFactory({
          establish: false,
          onStart: () => {
            spawned.push("bot_fresh");
          },
        }),
      });

      try {
        expect(existsSync(join(workingDirectoryBase, "bot_fresh"))).toBe(false);
        sockets[0]!.emit("open");
        await vi.waitFor(() => expect(
          (sockets[0]!.frames() as any[]).some((f) => f.type === "ready"),
        ).toBe(true));

        const payload = commandType === "agent:reset"
          ? { type: "agent:reset", agentId: "bot_fresh", launchId: "launch_fresh", config: defaultRuntimeConfig("codex-cli") }
          : {
              type: "machine:reset_all",
              resets: [{ agentId: "bot_fresh", launchId: "launch_fresh", config: defaultRuntimeConfig("codex-cli") }],
            };
        sockets[0]!.emit("message", JSON.stringify(payload));

        await vi.waitFor(() => expect(spawned).toEqual(["bot_fresh"]), { timeout: 3000 });
        const resumeControlPath = join(workingDirectoryBase, "bot_fresh", ".context_timeline", ".resume-control.json");
        expect(JSON.parse(readFileSync(resumeControlPath, "utf8"))).toMatchObject({
          fullBarrier: "reset_session",
        });
        const failedAudit = (sockets[0]!.frames() as any[]).filter(
          (f) => f.type === "bot_audit_event" && f.event?.payload?.code === "resume_control_update_failed",
        );
        expect(failedAudit).toEqual([]);
      } finally {
        await daemon.stop();
        rmSync(workingDirectoryBase, { recursive: true, force: true });
      }
    },
  );

  it("keeps symlinked agent workdirs failing closed on agent:reset and never creates dirs for unknown bots", async () => {
    stubDaemonFetch({
      bots: [{ id: "bot_symlink", name: "Link", discriminator: "0001", runtime: "codex-cli" }],
      runnerKey: "rk_symlink",
    });

    const root = mkdtempSync(join(tmpdir(), "daemon-reset-safety-"));
    const workingDirectoryBase = join(root, "daemon");
    const outsideTarget = join(root, "outside");
    mkdirSync(workingDirectoryBase);
    mkdirSync(outsideTarget);
    symlinkSync(outsideTarget, join(workingDirectoryBase, "bot_symlink"));

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_safety",
      serverUrl: "http://server.invalid",
      workingDirectoryBase,
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      driverFor: () => fullFakeDriver("codex-cli"),
      sessionFactory: daemonSessionFactory(),
    });

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(
        (sockets[0]!.frames() as any[]).some((f) => f.type === "ready"),
      ).toBe(true));

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:reset",
        agentId: "bot_symlink",
        launchId: "launch_sym",
        config: defaultRuntimeConfig("codex-cli"),
      }));

      await vi.waitFor(() => expect(
        (sockets[0]!.frames() as any[]).some(
          (f) => f.type === "bot_audit_event" && f.agentId === "bot_symlink" && f.event?.payload?.code === "resume_control_update_failed",
        ),
      ).toBe(true), { timeout: 3000 });
      expect(existsSync(join(outsideTarget, ".context_timeline"))).toBe(false);

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:reset",
        agentId: "bot_foreign",
        launchId: "launch_unknown",
        config: defaultRuntimeConfig("codex-cli"),
      }));

      await vi.waitFor(() => expect(
        (sockets[0]!.frames() as any[]).some(
          (f) => f.type === "agent_wake_ack" && f.agentId === "bot_foreign" && f.status === "error" && f.error?.code === "bot_unknown",
        ),
      ).toBe(true), { timeout: 3000 });
      expect(existsSync(join(workingDirectoryBase, "bot_foreign"))).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("self-heals an initially unhealthy agy runtime on agent:wake without emitting runtime_not_available", async () => {
    stubDaemonFetch({
      runnerKey: "rk_agy_heal",
      bots: [{ id: "bot_agy", name: "AgyBot", discriminator: "0001", runtime: "agy" }],
    });
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const refreshPath = vi.fn(async () => true);
    const probeRuntime = vi.fn(async () => ({
      status: "healthy" as const,
      version: "1.5.17",
      installMethod: "native" as const,
      updateCapability: "supported" as const,
      capabilities: getBuiltinBackendCapabilities("agy"),
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_agy_selfheal",
      serverUrl: "http://server.invalid",
      runtimeReport: [
        { id: "claude", status: "healthy" },
        { id: "agy", status: "unhealthy", lastError: "not_on_path" },
      ],
      driverFor: (_agentId, cfg) => fullFakeDriver(cfg?.runtime ?? "agy"),
      sessionFactory: capturingSessionFactory(sessions),
      providerQuotaReader: async () => null,
      runtimeSelfHeal: { refreshPath, probeRuntime },
    });

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(
        (sockets[0]!.frames() as any[]).some((f) => f.type === "ready"),
      ).toBe(true));

      sockets[0]!.emit("message", makeWakeFrame("bot_agy", {
        launchId: "launch_agy_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }, "agy"));

      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await vi.waitFor(() => expect(
        (sockets[0]!.frames() as any[]).some(
          (f) => f.type === "agent_wake_ack" && f.agentId === "bot_agy" && f.launchId === "launch_agy_1" && f.status === "ok",
        ),
      ).toBe(true));

      expect(refreshPath).toHaveBeenCalledTimes(1);
      expect(probeRuntime).toHaveBeenCalledExactlyOnceWith("agy");
      expect(
        (sockets[0]!.frames() as any[]).filter((f) => f.type === "session.error"),
      ).toEqual([]);
      expect(
        (sockets[0]!.frames() as any[]).some(
          (f) => f.type === "ready" && f.runtimeReport?.some((r: any) => r.id === "agy" && r.status === "healthy" && r.version === "1.5.17"),
        ),
      ).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it("wires resolveOwnerHandle for synced bots with and without owner metadata", async () => {
    stubDaemonFetch({
      runnerKey: "rk_mainbot_identity",
      bots: [
        { id: "bot_owned", name: "Maia", discriminator: "6751", ownerName: "gus", ownerDiscriminator: "1813" },
        { id: "bot_no_owner", name: "Solo", discriminator: "0042" },
      ],
    });
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_mainbot_identity",
      serverUrl: "http://server.invalid",
    });

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(
        credentialProxyHarness.resolveOwnerHandle?.("bot_owned"),
      ).toBe("gus#1813"));
      expect(credentialProxyHarness.resolveOwnerHandle?.("bot_no_owner")).toBeUndefined();
      expect(credentialProxyHarness.resolveOwnerHandle?.("bot_missing")).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });

  it("verifies persistent WS 401s via GET /api/community/daemon/identity with redirect:error before firing auth_401_verified", async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCalls.push({ url, init });
      if (url.endsWith("/api/community/daemon/identity")) {
        return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }));

    const sockets: FakeSocket[] = [];
    const rejected: unknown[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_identity_probe_key",
      serverUrl: "https://alook.ai/",
      onAuthRejected: (info) => { rejected.push(info); },
    });

    try {
      const first = sockets[0]!;
      const origTerminate = first.terminate?.bind(first);
      first.terminate = () => {
        origTerminate?.();
        first.emit("close", 1006, "terminated");
      };
      first.emit("unexpected-response", { destroy: vi.fn() }, { statusCode: 401, resume: vi.fn(), destroy: vi.fn() });
      expect(fetchCalls.some((c) => c.url.includes("/api/community/daemon/identity"))).toBe(false);

      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      const second = sockets[1]!;
      const origTerminate2 = second.terminate?.bind(second);
      second.terminate = () => {
        origTerminate2?.();
        second.emit("close", 1006, "terminated");
      };
      second.emit("unexpected-response", { destroy: vi.fn() }, { statusCode: 401, resume: vi.fn(), destroy: vi.fn() });

      await vi.waitFor(() => {
        expect(rejected).toEqual([{ reason: "auth_401_verified" }]);
      });
      const identityCall = fetchCalls.find((c) => c.url === "https://alook.ai/api/community/daemon/identity");
      expect(identityCall).toBeDefined();
      expect(identityCall?.init?.redirect).toBe("error");
      expect((identityCall?.init?.headers as Record<string, string>)?.authorization).toBe("Bearer cmk_identity_probe_key");
    } finally {
      await daemon.stop();
    }
  });
});

const reminderRealFetch = globalThis.fetch;
const postReminderProxyJson = (proxyUrl: string, voucher: string, reqPath: string, body: unknown) =>
  reminderRealFetch(`${proxyUrl}${reqPath}`, {
    method: "POST",
    headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function startReminderDaemon(opts: {
  botId: string;
  name: string;
  discriminator: string;
  serverUrl?: string;
  passthroughProxyUrl?: string;
  routes?: NonNullable<Parameters<typeof stubDaemonFetch>[0]>["routes"];
  logger?: Parameters<typeof makeTestDaemon>[1]["logger"];
  emitTurnStartedOnSend?: boolean;
  cloneMidTurnDelivery?: "steer" | "next_turn_queue";
}) {
  const root = makeTempWorkdir(`daemon-reminder-${opts.botId}-`, opts.botId);
  const sockets: FakeSocket[] = [];
  const clock = makeFakeFollowClock({ now: 0 });
  const mainDelivered: Array<{ id: string; text: string }> = [];
  const cloneDelivered: Array<{ id: string; text: string }> = [];
  const mainSessions: DaemonFakeSession[] = [];
  const cloneSessions: DaemonFakeSession[] = [];
  let mainVoucher = "";
  let cloneVoucher = "";

  const sessionFactory: SessionFactory = ({ ctx }) => {
    const preMinted = ctx.credentialProxy?.preMintedVoucher;
    if (preMinted) cloneVoucher = preMinted.voucher;
    else if (ctx.credentialProxy) {
      mainVoucher = ctx.credentialProxy.broker.mint(
        ctx.agentId,
        ctx.launchId ?? `launch_${opts.botId}`,
        ["read", "send"],
        ctx.credentialProxy.runnerKey,
      ).voucher;
    }
    const bucket = preMinted ? cloneDelivered : mainDelivered;
    const list = preMinted ? cloneSessions : mainSessions;
    const session = daemonFakeSession({
      emitTurnStartedOnSend: opts.emitTurnStartedOnSend,
      onStart: (input) => bucket.push({ id: input.id, text: input.text }),
      onSend: (input) => bucket.push({ id: input.id, text: input.text }),
    });
    if (preMinted && opts.cloneMidTurnDelivery) {
      Object.defineProperty(session, "capabilities", {
        value: { ...session.capabilities, midTurnDelivery: opts.cloneMidTurnDelivery },
        configurable: true,
      });
    }
    list.push(session);
    return session;
  };

  stubDaemonFetch({
    realFetch: reminderRealFetch,
    passthroughProxyUrl: opts.passthroughProxyUrl ?? "",
    runnerKey: `runner_${opts.botId}`,
    bots: [{ id: opts.botId, name: opts.name, discriminator: opts.discriminator, runtime: "codex" }],
    follows: {},
    ...(opts.routes ? { routes: opts.routes } : {}),
  });

  const daemon = await makeTestDaemon(sockets, {
    machineKey: `cmk_reminder_${opts.botId}`,
    serverUrl: opts.serverUrl ?? "http://server.invalid",
    workingDirectoryBase: root,
    daemonDir: root,
    runtimeReport: [{ id: "codex" }],
    driverFor: () => persistentDirectDriver(),
    sessionFactory,
    capabilities: ["read", "send"],
    ...(opts.logger ? { logger: opts.logger } : {}),
    runningLivenessClock: clock.clock,
  });
  sockets[0]!.emit("open");
  return {
    daemon,
    sockets,
    clock,
    memoryPath: join(root, opts.botId, "memory.md"),
    mainDelivered,
    cloneDelivered,
    mainSessions,
    cloneSessions,
    getMainVoucher: () => mainVoucher,
    getCloneVoucher: () => cloneVoucher,
    livenessDeliveries: () => mainDelivered.filter((m) => m.id.includes(":liveness:")),
    sizeReminders: () => mainDelivered.filter((m) => m.id.includes(":memory-size:")),
    tokenReminders: () => mainDelivered.filter((m) => m.id.includes(":memory-token:")),
  };
}

describe("running liveness reminder integration", () => {
  const postProxyJson = postReminderProxyJson;
  const startLivenessDaemon = startReminderDaemon;

  it("steers a running main bot every 30m without JIT inbox/pull, ignores /.local/clones, resets on 2xx cloud send, emits WAE telemetry, and cancels on agent:stop", async () => {
    const inboxPullUrls: string[] = [];
    const recordedOpEvents: Array<Record<string, unknown>> = [];
    const origRecord = OpTelemetryBuffer.prototype.record;
    vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (this: OpTelemetryBuffer, ev) {
      recordedOpEvents.push(ev as unknown as Record<string, unknown>);
      return origRecord.call(this, ev);
    });
    const upstream = await startJsonUpstream(() => ({ json: { ok: true, id: "msg_1", seq: 42 } }));
    const h = await startLivenessDaemon({
      botId: "bot_live",
      name: "LiveBot",
      discriminator: "1001",
      serverUrl: upstream.url,
      passthroughProxyUrl: upstream.url,
      routes: [
        [
          "/inbox/pull",
          (url) => {
            inboxPullUrls.push(url);
            return { messages: [], hasMore: false };
          },
        ],
      ],
    });

    try {
      h.sockets[0]!.emit("message", makeEventFrame("bot_live", "start long research", { launchId: "launch_live" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      expect(h.clock.activeTimers()[0]!.delay).toBe(30 * 60_000);

      // Sending to /.local/clones must NOT reset the external-sync timer.
      const t1 = h.clock.activeTimers()[0]!;
      h.clock.setNow(15 * 60_000);
      expect((await postProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", { channel: "/.local/clones", text: "internal" })).status).toBe(200);
      expect(t1.cancelled).toBe(false);

      // 30m & 60m fires -> steer without JIT inbox/pull.
      h.clock.setNow(30 * 60_000);
      t1.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("30 minutes");
      expect(h.livenessDeliveries()[0]!.text).not.toContain("alook inbox pull");
      expect(inboxPullUrls).toHaveLength(0);

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      h.clock.setNow(60 * 60_000);
      h.clock.activeTimers()[0]!.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(2));
      expect(h.livenessDeliveries()[1]!.text).toContain("1 hour");

      // 2xx cloud send resets timer & duration back to 30m.
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      const beforeCloud = h.clock.activeTimers()[0]!;
      h.clock.setNow(70 * 60_000);
      expect((await postProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/api/community/channels/ch_1/messages", {
        channel: "/demo#1234/general", content: { text: "progress sync" },
      })).status).toBe(200);
      expect(beforeCloud.cancelled).toBe(true);

      h.clock.setNow(100 * 60_000);
      h.clock.activeTimers()[0]!.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(3));
      expect(h.livenessDeliveries()[2]!.text).toContain("30 minutes");

      const beforeStop = h.clock.activeTimers()[0]!;
      h.sockets[0]!.emit("message", JSON.stringify({ type: "agent:stop", agentId: "bot_live" }));
      await vi.waitFor(() => expect(beforeStop.cancelled).toBe(true));
      expect(h.clock.activeTimers()).toHaveLength(0);

      await h.daemon.stop();
      expect(recordedOpEvents.filter((e) => e.name === "daemon.liveness_reminder")).toEqual([
        { kind: "operation", name: "daemon.liveness_reminder", surface: "bot", target: "steer", outcome: "ok", durationMs: 30 * 60_000, value: 1 },
        { kind: "operation", name: "daemon.liveness_reminder", surface: "bot", target: "steer", outcome: "ok", durationMs: 60 * 60_000, value: 2 },
        { kind: "operation", name: "daemon.liveness_reminder", surface: "bot", target: "steer", outcome: "ok", durationMs: 30 * 60_000, value: 1 },
      ]);
    } finally {
      await h.daemon.stop();
      await upstream.close();
    }
  });

  it("keeps timer running when main bot idles with an active local clone, wakes ONLY the main bot at 30m & 60m, ignores clone /.local/clones chatter, and cancels once clone stops", async () => {
    const h = await startLivenessDaemon({ botId: "bot_parent", name: "ParentBot", discriminator: "2002" });
    try {
      h.sockets[0]!.emit("message", makeEventFrame("bot_parent", "delegate", { launchId: "launch_parent" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      const initialTimer = h.clock.activeTimers()[0]!;

      const createRes = await postProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones", { purpose: "background analysis" });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
      const cloneHandle = created.handle ?? created.clone?.handle ?? "";
      expect((await postProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones", text: `@${cloneHandle} run deep job`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));

      // Main bot idles while clone stays running -> timer stays armed; clone /.local/clones chatter does NOT reset it.
      h.clock.setNow(10 * 60_000);
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      expect(initialTimer.cancelled).toBe(false);

      h.clock.setNow(20 * 60_000);
      expect((await postProxyJson(h.daemon.proxyUrl, h.getCloneVoucher(), "/api/community/users/me/inbox/pull", { max: 10 })).status).toBe(200);
      expect((await postProxyJson(h.daemon.proxyUrl, h.getCloneVoucher(), "/__alook/local/clones/messages", { channel: "/.local/clones", text: "crunching" })).status).toBe(200);
      expect(initialTimer.cancelled).toBe(false);

      // 30m fire wakes MAIN BOT ONLY; main bot finishes without cloud send -> 60m second reminder fires.
      const cloneBeforeFire = h.cloneDelivered.length;
      h.clock.setNow(30 * 60_000);
      initialTimer.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("30 minutes");
      expect(h.cloneDelivered).toHaveLength(cloneBeforeFire);

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      h.clock.setNow(60 * 60_000);
      h.clock.activeTimers()[0]!.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(2));
      expect(h.livenessDeliveries()[1]!.text).toContain("1 hour");
      expect(h.cloneDelivered).toHaveLength(cloneBeforeFire);

      // Both finish -> timer cancels cleanly.
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      const finalTimer = h.clock.activeTimers()[0]!;
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      expect(finalTimer.cancelled).toBe(false);
      await h.cloneSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(finalTimer.cancelled).toBe(true));
      expect(h.clock.activeTimers()).toHaveLength(0);
    } finally {
      await h.daemon.stop();
    }
  });

  it("falls back to recovery.deliverLocalMessage for an unregistered bot, clears on bot:removed, and logs fail-open on delivery failure", async () => {
    const warnCalls: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn((msg: string) => { warnCalls.push(msg); }), error: vi.fn(), child() { return this; } };
    const h = await startLivenessDaemon({ botId: "bot_cold", name: "ColdBot", discriminator: "3003", logger: logger as never });
    try {
      h.sockets[0]!.emit("message", makeEventFrame("bot_cold", "boot", { launchId: "launch_cold" }, "codex"));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      const origSnapshot = AgentProcessManager.prototype.snapshot;
      vi.spyOn(AgentProcessManager.prototype, "snapshot")
        .mockImplementationOnce(function (this: AgentProcessManager) { return origSnapshot.call(this); })
        .mockImplementationOnce(() => ({ agents: {} } as never));
      h.clock.setNow(30 * 60_000);
      h.clock.activeTimers()[0]!.callback();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      vi.spyOn(AgentProcessManager.prototype, "deliver").mockImplementationOnce(() => { throw new Error("deliver boom"); });
      h.clock.setNow(60 * 60_000);
      h.clock.activeTimers()[0]!.callback();
      await vi.waitFor(() => expect(warnCalls).toContain("running liveness reminder delivery failed"));
      expect(h.clock.activeTimers()).toHaveLength(1);

      const beforeRemove = h.clock.activeTimers()[0]!;
      h.sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_cold" }));
      await vi.waitFor(() => expect(beforeRemove.cancelled).toBe(true));
    } finally {
      await h.daemon.stop();
    }
  });
});

describe("memory size reminder integration", () => {
  it(
    "reminds main bot without wake footer or JIT inbox/pull, repeats without cooldown until <=16 KiB, and never reminds clones",
    async () => {
    const inboxPullUrls: string[] = [];
    const recordedOpEvents: Array<Record<string, unknown>> = [];
    const origRecord = OpTelemetryBuffer.prototype.record;
    vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (this: OpTelemetryBuffer, ev) {
      recordedOpEvents.push(ev as unknown as Record<string, unknown>);
      return origRecord.call(this, ev);
    });
    const h = await startReminderDaemon({
      botId: "bot_mem",
      name: "MemBot",
      discriminator: "4004",
      emitTurnStartedOnSend: true,
      routes: [
        [
          "/inbox/pull",
          (url) => {
            inboxPullUrls.push(url);
            return { messages: [], hasMore: false };
          },
        ],
      ],
    });

    try {
      h.clock.setNow(10_000);
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem", "work 1", { launchId: "launch_mem" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      const payload19k = `## Red Lines\n\n- ${"x".repeat(19_850)}\n`;
      writeFileSync(h.memoryPath, payload19k, "utf8");
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });

      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(1));
      expect(h.sizeReminders()[0]!.text.endsWith(
        "] [Memory Size Reminder] Your `./memory.md` is now 19.4 KiB (target <= 16 KiB); "
        + "read `@alook-memory.md` to deduplicate/trim stale or redundant entries and move multi-step detail into `experiences/` "
        + "(no need to reply).",
      )).toBe(true);
      expect(h.sizeReminders()[0]!.text).not.toContain("alook inbox pull");
      expect(inboxPullUrls).toHaveLength(0);

      // Local clone never receives any memory size reminder.
      const createRes = await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones", { purpose: "helper" });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
      const cloneHandle = created.handle ?? created.clone?.handle ?? "";
      expect((await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} check`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
      await h.cloneSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      expect(h.cloneDelivered.some((m) => m.id.includes(":memory-size:") || m.text.includes("Memory Size Reminder"))).toBe(false);

      // No cooldown: partial shrink (19.4 -> 17.5 KiB) reminds immediately on the next turn.
      h.clock.setNow(10_000 + 60_000);
      writeFileSync(h.memoryPath, `## Red Lines\n\n- ${"x".repeat(17_900)}\n`, "utf8");
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(2));

      // Trim <= 16 KiB clears reminder state immediately -> unchanged regrowth reminds as initial.
      writeFileSync(h.memoryPath, "## Red Lines\n\n- Compact.\n", "utf8");
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      writeFileSync(h.memoryPath, payload19k, "utf8");
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem", "work 6", { launchId: "launch_mem" }, "codex"));
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("work 6"))).toBe(true));
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(3));
      expect(h.cloneDelivered.some((m) => m.id.includes(":memory-size:") || m.text.includes("Memory Size Reminder"))).toBe(false);

      await h.daemon.stop();
      expect(recordedOpEvents.filter((e) => e.name === "daemon.memory_size_reminder")).toEqual([
        { kind: "operation", name: "daemon.memory_size_reminder", surface: "memory", target: "initial", outcome: "ok", value: 20 },
        { kind: "operation", name: "daemon.memory_size_reminder", surface: "memory", target: "repeat", outcome: "ok", value: 18 },
        { kind: "operation", name: "daemon.memory_size_reminder", surface: "memory", target: "initial", outcome: "ok", value: 20 },
      ]);
    } finally {
      await h.daemon.stop();
    }
  });

  it("skips reminder on commit --reset without respawning or burning cooldown, clears cooldown on trim + commit --reset, fences agent:stop mid-PII-await, skips stopping silently, and clears on bot:removed", async () => {
    const warnCalls: string[] = [];
    const recordedOpEvents: Array<Record<string, unknown>> = [];
    const origRecord = OpTelemetryBuffer.prototype.record;
    vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (this: OpTelemetryBuffer, ev) {
      recordedOpEvents.push(ev as unknown as Record<string, unknown>);
      return origRecord.call(this, ev);
    });
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((msg: string) => { warnCalls.push(msg); }),
      error: vi.fn(),
      child() { return this; },
    };
    const h = await startReminderDaemon({
      botId: "bot_mem_life",
      name: "LifeBot",
      discriminator: "5005",
      emitTurnStartedOnSend: true,
      logger: logger as never,
    });

    try {
      const payload19k = `## Red Lines\n\n- ${"m".repeat(19 * 1024)}\n`;
      h.clock.setNow(10_000);
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "boot", { launchId: "launch_life_1" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

      // P1-1a: commit --reset with memory.md > 16 KiB skips reminder (0 respawn, 0 cooldown burned, 0 errors).
      writeFileSync(h.memoryPath, payload19k, "utf8");
      const commitOver = credentialProxyHarness.onMemoryCommit!(
        { agentId: "bot_mem_life", launchId: "launch_life_1" },
        { log: "review over limit", reset: true },
      );
      await commitOver.resetSession!();
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(0);
      expect(h.mainSessions).toHaveLength(1);

      // Next wake + edit > 16 KiB reminds immediately as initial (proving commit --reset did not burn cooldown).
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "after reset", { launchId: "launch_life_2" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
      writeFileSync(h.memoryPath, `${payload19k}- more\n`, "utf8");
      await h.mainSessions[1]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(1));

      // P1-1b: trim <= 16 KiB + commit --reset clears cooldown -> next wake + regrowth reminds immediately.
      writeFileSync(h.memoryPath, "## Red Lines\n\n- Slim.\n", "utf8");
      const commitSlim = credentialProxyHarness.onMemoryCommit!(
        { agentId: "bot_mem_life", launchId: "launch_life_2" },
        { log: "trimmed under 16k", reset: true },
      );
      await commitSlim.resetSession!();
      await drainEventTasks();
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "regrow", { launchId: "launch_life_3" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(3));
      writeFileSync(h.memoryPath, payload19k, "utf8");
      await h.mainSessions[2]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(2));

      // P1-2: delayed pii.filterWithResult during finishTurn + agent:stop mid-await -> 0 zombie respawn, 0 reminder, 0 error telemetry, cooldown preserved.
      let releasePii!: () => void;
      const piiGate = new Promise<void>((resolve) => { releasePii = resolve; });
      const hasFiltersSpy = vi.spyOn(PiiStore.prototype, "hasEnabledFilters").mockReturnValue(true);
      const filterSpy = vi.spyOn(PiiStore.prototype, "filterWithResult").mockImplementation(async (_botId, text) => {
        await piiGate;
        return { text, triggeredFilters: [] };
      });
      try {
        h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "big growth", { launchId: "launch_life_3" }, "codex"));
        await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("big growth"))).toBe(true));
        writeFileSync(h.memoryPath, `${payload19k}- ${"g".repeat(5 * 1024)}\n`, "utf8");
        await h.mainSessions[2]!.fire("runtime_event", { kind: "turn_end" });
        await vi.waitFor(() => expect(filterSpy).toHaveBeenCalledTimes(1));

        h.sockets[0]!.emit("message", JSON.stringify({ type: "agent:stop", agentId: "bot_mem_life" }));
        releasePii();
        await drainEventTasks();
      } finally {
        hasFiltersSpy.mockRestore();
        filterSpy.mockRestore();
      }
      expect(h.mainSessions).toHaveLength(3);
      expect(h.sizeReminders()).toHaveLength(2);

      // After agent:stop, next real turn above 16 KiB reminds immediately with no cooldown.
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "after stop", { launchId: "launch_life_4" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(4));
      await h.mainSessions[3]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(3));

      // Failed/interrupted turn (ok: false) skips size reminder so failed turns never self-chain.
      await h.mainSessions[3]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn",
        commandIds: [],
        result: {
          outcome: "failed",
          error: { category: "runtime", code: "upstream_error", message: "provider failed", retryable: false },
        },
      });
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);

      // Interrupted turn (outcome: "interrupted") also skips size reminder so explicit interrupts stay quiet.
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "interrupt work", { launchId: "launch_life_4" }, "codex"));
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("interrupt work"))).toBe(true));
      await h.mainSessions[3]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn",
        commandIds: [],
        result: { outcome: "interrupted" },
      });
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);

      // P2-2: non-running/stopping state skips via canDeliver with 0 error telemetry and 0 warn logs.
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "stopping skip", { launchId: "launch_life_4" }, "codex"));
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("stopping skip"))).toBe(true));
      vi.spyOn(AgentProcessManager.prototype, "snapshot").mockReturnValueOnce({
        agents: { bot_mem_life: { status: "stopping", resetting: false, inbox: [] } },
      } as never);
      await h.mainSessions[3]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);
      expect(warnCalls.filter((m) => m.includes("memory size reminder"))).toHaveLength(0);
      expect(recordedOpEvents.filter((e) => e.name === "daemon.memory_size_reminder" && e.outcome === "error")).toHaveLength(0);

      // Genuine deliver throw logs warn and emits error telemetry.
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "deliver boom", { launchId: "launch_life_4" }, "codex"));
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("deliver boom"))).toBe(true));
      vi.spyOn(AgentProcessManager.prototype, "deliver").mockImplementationOnce(() => {
        throw new Error("deliver boom");
      });
      await h.mainSessions[3]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(warnCalls).toContain("memory size reminder delivery failed"));
      expect(
        recordedOpEvents.some((e) => e.name === "daemon.memory_size_reminder" && e.errorCode === "deliver_threw"),
      ).toBe(true);

      // bot:removed clears reminder state -> re-adding and finishing turn > 16 KiB reminds immediately as initial.
      h.sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_mem_life" }));
      await drainEventTasks();
      h.sockets[0]!.emit("message", JSON.stringify({
        type: "bot:added",
        botId: "bot_mem_life",
        name: "LifeBot",
        discriminator: "5005",
        runtime: "codex",
      }));
      h.sockets[0]!.emit("message", makeEventFrame("bot_mem_life", "reborn", { launchId: "launch_life_5" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(5));
      await h.mainSessions[4]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(4));
    } finally {
      await h.daemon.stop();
    }
  });
});

describe("memory token reminder integration", () => {
  it(
    "reminds main bot at 200k/300k non-cached tokens (preserving across stop, resetting on commit) and prepends idle clones",
    async () => {
    const inboxPullUrls: string[] = [];
    const recordedOpEvents: Array<Record<string, unknown>> = [];
    const origRecord = OpTelemetryBuffer.prototype.record;
    vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (this: OpTelemetryBuffer, ev) {
      recordedOpEvents.push(ev as unknown as Record<string, unknown>);
      return origRecord.call(this, ev);
    });
    const h = await startReminderDaemon({
      botId: "bot_tok",
      name: "TokBot",
      discriminator: "6006",
      emitTurnStartedOnSend: true,
      cloneMidTurnDelivery: "next_turn_queue",
      routes: [
        [
          "/inbox/pull",
          (url) => {
            inboxPullUrls.push(url);
            return { messages: [], hasMore: false };
          },
        ],
      ],
    });

    try {
      h.sockets[0]!.emit("message", makeEventFrame("bot_tok", "work 1", { launchId: "launch_tok_1" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

      // Cache-only and 100k non-cached tokens do NOT trigger.
      await h.mainSessions[0]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 100_000, output: 0, cache: 500_000, cacheRead: 500_000, cacheWrite: 0 },
      });
      await drainEventTasks();
      expect(h.tokenReminders()).toHaveLength(0);

      // Crossing 200k while busy latches; interrupted turn must NOT wake main bot.
      await h.mainSessions[0]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 80_000, output: 20_000, cache: 0 },
      });
      await drainEventTasks();
      expect(h.tokenReminders()).toHaveLength(0);
      await h.mainSessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn",
        commandIds: [],
        result: { outcome: "interrupted" },
      });
      await drainEventTasks();
      expect(h.tokenReminders()).toHaveLength(0);

      // Next clean turn flushes the latched 200k reminder at idle turn end without inbox pull or wake footer.
      h.sockets[0]!.emit("message", makeEventFrame("bot_tok", "work 2", { launchId: "launch_tok_1" }, "codex"));
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("work 2"))).toBe(true));
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(1));
      expect(h.tokenReminders()[0]!.text).toContain("[Memory Reminder] 200k new tokens in this session.");
      expect(h.tokenReminders()[0]!.text).toContain("clean up stale, duplicate, or useless entries");
      expect(h.tokenReminders()[0]!.text).not.toContain("alook inbox pull");
      expect(inboxPullUrls).toHaveLength(0);

      // Finish the reminder turn cleanly, then post-turn_end terminal 300k usage flushes on clean idle session.
      await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      await h.mainSessions[0]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 100_000, output: 0, cache: 0 },
      });
      await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(2));
      expect(h.tokenReminders()[1]!.text).toContain("300k new tokens");

      // Non-steerable local clone hitting 200k at turn end does NOT wake idle clone; prepends on next task.
      const createRes = await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones", { purpose: "worker" });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
      const cloneHandle = created.handle ?? created.clone?.handle ?? "";
      expect((await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} task 1`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
      await h.cloneSessions[0]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 200_000, output: 0, cache: 400_000 },
      });
      await h.cloneSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      expect(h.cloneDelivered).toHaveLength(1);

      // Next message to that clone prepends the compliance-only reminder.
      expect((await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} task 2`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(2));
      expect(h.cloneDelivered[1]!.text).toContain("[Memory Compliance Reminder] 200k new tokens in this session.");
      expect(h.cloneDelivered[1]!.text).toContain("Do not edit memory directly");
      expect(h.cloneDelivered[1]!.text).toContain("task 2");

      // Main bot commit --reset clears session token counter -> 150k after reset stays silent, 200k fires 200k.
      const commitRes = credentialProxyHarness.onMemoryCommit!(
        { agentId: "bot_tok", launchId: "launch_tok_1" },
        { log: "reset token counter", reset: true },
      );
      await commitRes.resetSession!();
      await drainEventTasks();
      h.sockets[0]!.emit("message", makeEventFrame("bot_tok", "after reset", { launchId: "launch_tok_2" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
      await h.mainSessions[1]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 150_000, output: 0, cache: 0 },
      });
      await drainEventTasks();
      expect(h.tokenReminders()).toHaveLength(2);
      // Stopping & resuming the same session preserves the 150k count without zombie-respawning on late usage.
      h.sockets[0]!.emit("message", JSON.stringify({ type: "agent:stop", agentId: "bot_tok" }));
      await drainEventTasks();
      expect(h.mainSessions).toHaveLength(2);
      h.sockets[0]!.emit("message", makeEventFrame("bot_tok", "resumed", { launchId: "launch_tok_3" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(3));
      await h.mainSessions[2]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 50_000, output: 0, cache: 0 },
      });
      await h.mainSessions[2]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(3));
      expect(h.tokenReminders()[2]!.text).toContain("200k new tokens");

      // bot:removed blocks late token_usage and drops unaccepted ephemeral reminders without zombie respawn.
      await h.mainSessions[2]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 100_000, output: 0, cache: 0 },
      });
      await h.mainSessions[2]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(4));
      h.sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_tok" }));
      await h.mainSessions[2]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 200_000, output: 0, cache: 0 },
      });
      await drainEventTasks();
      expect(h.mainSessions).toHaveLength(3);
      expect(h.tokenReminders()).toHaveLength(4);

      expect(recordedOpEvents.filter((e) => e.name === "daemon.memory_token_reminder")).toEqual([
        { kind: "operation", name: "daemon.memory_token_reminder", surface: "main", target: "deliver", outcome: "ok", value: 200 },
        { kind: "operation", name: "daemon.memory_token_reminder", surface: "main", target: "deliver", outcome: "ok", value: 300 },
        { kind: "operation", name: "daemon.memory_token_reminder", surface: "clone", target: "prepend", outcome: "ok", value: 200 },
        { kind: "operation", name: "daemon.memory_token_reminder", surface: "main", target: "deliver", outcome: "ok", value: 200 },
        { kind: "operation", name: "daemon.memory_token_reminder", surface: "main", target: "deliver", outcome: "ok", value: 300 },
      ]);
    } finally {
      await h.daemon.stop();
    }
  });

  it("steers a busy steerable local clone immediately at 200k tokens and preserves reminder if steer_returned bounces it", async () => {
    const h = await startReminderDaemon({
      botId: "bot_tok_steer",
      name: "SteerBot",
      discriminator: "6007",
      emitTurnStartedOnSend: true,
      cloneMidTurnDelivery: "steer",
    });

    try {
      h.sockets[0]!.emit("message", makeEventFrame("bot_tok_steer", "boot", { launchId: "launch_steer" }, "codex"));
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

      const createRes = await postReminderProxyJson(
        h.daemon.proxyUrl,
        h.getMainVoucher(),
        "/__alook/local/clones",
        { purpose: "steerable" },
      );
      const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
      const cloneHandle = created.handle ?? created.clone?.handle ?? "";
      expect((await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} long work`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(1));

      // Crossing 200k while busy + steerable steers immediately.
      await h.cloneSessions[0]!.fire("agent_event", {
        type: "token_usage",
        source: "codex",
        usage: { input: 200_000, output: 0, cache: 0 },
      });
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(2));
      expect(h.cloneDelivered[1]!.text).toContain("[Memory Compliance Reminder] 200k new tokens in this session.");

      // Simulate steer_returned bouncing that steer back, then finish turn -> next prompt still prepends 200k.
      await h.cloneSessions[0]!.fire("agent_event", {
        type: "command_returned",
        input: { commandId: h.cloneDelivered[1]!.id },
        reason: "turn_ending",
      });
      await h.cloneSessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      expect(h.cloneDelivered).toHaveLength(2);

      expect((await postReminderProxyJson(h.daemon.proxyUrl, h.getMainVoucher(), "/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} follow-up`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(3));
      expect(h.cloneDelivered[2]!.text).toContain("[Memory Compliance Reminder] 200k new tokens in this session.");
      expect(h.cloneDelivered[2]!.text).toContain("follow-up");
    } finally {
      await h.daemon.stop();
    }
  });
});

describe("account switch rollover integration", () => {
  it("E2E: manual accounts:manage switch blocks stale cloud wake sessionId for sleeping bots", async () => {
    const { AccountStore } = await import("../accounts/account-store.js");
    const { createTimelineRecorder } = await import("../timeline/recorder.js");
    const root = makeTempWorkdir("daemon-acct-rollover-", "bot_acct_sleep");
    const accountsDir = join(root, "accounts");
    const seedStore = new AccountStore({ accountsDir });
    seedStore.addOrUpdateAccount("codex", { id: "acc_b", label: "Backup" });
    const seedTimeline = createTimelineRecorder({
      timelineDirFor: (id) => join(root, id, ".context_timeline"),
      providerFor: () => "codex-cli",
    });
    seedTimeline.setSession("bot_acct_sleep", "sess-old-acc-a", undefined, null);
    seedTimeline.recordInboxPull("bot_acct_sleep", null, [{
      seq: "#1",
      channel: "/s#1/c",
      sender: "@u#1",
      content: { text: "before switch" },
      time: "2026-12-27T00:00:00+00:00",
    }]);

    const sockets: FakeSocket[] = [];
    const seenSpawns: Array<{ sessionId: string | undefined; pinnedAccountId: string | null | undefined }> = [];
    stubDaemonFetch({
      runnerKey: "runner_bot_acct_sleep",
      bots: [{ id: "bot_acct_sleep", name: "SleepBot", discriminator: "6010", runtime: "codex-cli" }],
      follows: {},
    });
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_acct_rollover",
      serverUrl: "http://server.invalid",
      workingDirectoryBase: root,
      daemonDir: root,
      accountsDir,
      runtimeReport: [{ id: "codex-cli" }],
      driverFor: () => ({ ...persistentDirectDriver(), id: "codex-cli" }),
      sessionFactory: ({ ctx }) => {
        seenSpawns.push({
          sessionId: ctx.config.sessionId,
          pinnedAccountId: ctx.resolveAccountEnv?.("codex-cli")?.accountId,
        });
        return daemonFakeSession({ establish: true }) as never;
      },
    });
    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => {
        expect(ws.sent.some((raw) => JSON.parse(raw).type === "ready")).toBe(true);
      });
      await drainEventTasks();

      ws.emit("message", JSON.stringify({
        type: "accounts:manage",
        requestId: "req-sw",
        operation: {
          type: "switch",
          poolId: "codex",
          accountId: "acc_b",
          expectedRevision: seedStore.list("codex").revision,
        },
      }));
      await vi.waitFor(() => {
        expect(ws.sent.some((raw) => {
          const f = JSON.parse(raw) as { type?: string; requestId?: string };
          return f.type === "accounts_result" && f.requestId === "req-sw";
        })).toBe(true);
      });

      ws.emit("message", makeEventFrame("bot_acct_sleep", "wake after switch", {
        launchId: "launch_acct_b",
        sessionId: "sess-old-acc-a",
      }, "codex-cli"));
      await vi.waitFor(() => expect(seenSpawns).toHaveLength(1));
      expect(seenSpawns).toEqual([{ sessionId: undefined, pinnedAccountId: "acc_b" }]);
    } finally {
      await daemon.stop();
    }
  });
});
