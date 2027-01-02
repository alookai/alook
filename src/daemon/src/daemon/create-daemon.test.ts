import * as builtinDriverHost from "@alook/agent-driver/host";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as http from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { ActiveRuntimeTracker } from "../telemetry/active-runtime-tracker.js";
import { DailyTokenUsageStore } from "../telemetry/daily-token-usage.js";
import { OpTelemetryBuffer } from "../telemetry/op-telemetry-buffer.js";
import { PeerKeyPinStore } from "../clones/e2ee-trust.js";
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
    completeAndFlush: async (turnId: string) => {
      emitEventFn({ type: "turn_completed", turnId, commandIds: [], result: { outcome: "completed" } });
      await flushQueuedFn();
    },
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
    detectSystemProxy: async () => ({}),
    capabilities: [],
    ...overrides,
  });
}

function makeGate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function trackSettled(promise: Promise<unknown>): () => boolean {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  void promise.then(mark, mark);
  return () => settled;
}

function mintCtxVoucher(
  ctx: Parameters<SessionFactory>[0]["ctx"],
  opts: { launchId?: string; capabilities?: string[] } = {},
): string {
  if (!ctx.credentialProxy) return "";
  return ctx.credentialProxy.broker.mint(
    ctx.agentId,
    opts.launchId ?? ctx.launchId ?? "l",
    opts.capabilities ?? ctx.credentialProxy.capabilities,
    ctx.credentialProxy.runnerKey,
  ).voucher;
}

async function withUpstream<T>(
  handler: Parameters<typeof startJsonUpstream>[0],
  fn: (upstream: Awaited<ReturnType<typeof startJsonUpstream>>) => Promise<T>,
): Promise<T> {
  const upstream = await startJsonUpstream(handler);
  try {
    return await fn(upstream);
  } finally {
    await upstream.close();
  }
}

async function withFakeTimers<T>(fn: () => Promise<T> | T, opts?: Parameters<typeof vi.useFakeTimers>[0]): Promise<T> {
  vi.useFakeTimers(opts);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const emitJson = (socket: FakeSocket, payload: Record<string, unknown>) =>
  socket.emit("message", JSON.stringify(payload));
const botMeta = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, discriminator: "0001", runtime: "codex", ...extra });
const observedMsg = (seq: string, text: string, channel = "/demo#1234/general", time = "2026-09-07T12:00:00Z") =>
  [{ seq, channel, sender: "@gus#1813", content: { text }, time }];

function observeInboxPull(
  agentId: string,
  channel: string,
  seq: number,
  token = credentialProxyHarness.onInboxPullStart?.(agentId),
) {
  credentialProxyHarness.onInboxPullResponse?.(agentId, [{ channel, seq: `#${seq}` }], token);
  credentialProxyHarness.onInboxPullSettled?.(agentId, token, { hasMore: false, emptyPull: false, drained: true });
}

const emitFailedTurn = (
  session: DaemonFakeSession,
  opts: { code?: string; message?: string; turnId?: string } = {},
) => session.fire("agent_event", {
  type: "turn_completed",
  turnId: opts.turnId ?? "daemon-test-turn",
  commandIds: [],
  result: {
    outcome: "failed",
    error: {
      category: "runtime",
      code: opts.code ?? "turn_failed",
      message: opts.message ?? "simulated runtime failure",
      retryable: false,
    },
  },
});

const emitTokenUsage = (
  session: DaemonFakeSession,
  usage: Record<string, number | null>,
  extra: Record<string, unknown> = {},
) => session.fire("agent_event", { type: "token_usage", source: "codex", usage, ...extra });

function captureOpTelemetry() {
  const events: Array<Record<string, unknown>> = [];
  const origRecord = OpTelemetryBuffer.prototype.record;
  vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (this: OpTelemetryBuffer, ev) {
    events.push(ev as unknown as Record<string, unknown>);
    return origRecord.call(this, ev);
  });
  return events;
}

function makeWarnLogger() {
  const warnCalls: string[] = [];
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((msg: string) => { warnCalls.push(msg); }),
    error: vi.fn(),
    child() { return this; },
  };
  return { logger: logger as never, warnCalls };
}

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

type WithDaemonOpts = Omit<Partial<Parameters<typeof createDaemon>[0]>, "machineKey"> & {
  machineKey: string;
  workdir?: string | [string, ...string[]];
  daemonDirMode?: "root" | "state";
  fetch?: Parameters<typeof stubDaemonFetch>[0];
  autoOpen?: boolean;
  openDelayMs?: number;
  sessionOpts?: Parameters<typeof daemonFakeSession>[0];
  captureSessions?: boolean;
  backend?: string;
  minimal?: boolean;
  seedDir?: (root: string) => void;
};

async function openDaemonHarness(opts: WithDaemonOpts) {
  const {
    workdir, daemonDirMode, fetch: fetchOpts, autoOpen = true,
    openDelayMs, sessionOpts, captureSessions, backend, minimal, seedDir, ...daemonOpts
  } = opts;
  const root = workdir ? (Array.isArray(workdir) ? makeTempWorkdir(...workdir) : makeTempWorkdir(workdir)) : "";
  if (root && seedDir) seedDir(root);
  if (fetchOpts) stubDaemonFetch(fetchOpts);
  const sockets: FakeSocket[] = [];
  const sessions: DaemonFakeSession[] = [];
  const logger = daemonOpts.logger ?? stubLogger();
  const sessionFactory = daemonOpts.sessionFactory
    ?? (captureSessions || sessionOpts ? capturingSessionFactory(sessions, sessionOpts) : undefined);
  const daemon = await makeTestDaemon(sockets, {
    ...(root ? { workingDirectoryBase: root } : {}),
    ...(root && daemonDirMode ? { daemonDir: daemonDirMode === "state" ? join(root, "state") : root } : {}),
    ...(minimal ? { runtimeReport: [], driverFor: () => fakeDriver } : {}),
    ...(backend ? { runtimeReport: [{ id: backend }], driverFor: () => fullFakeDriver(backend) } : {}),
    ...(sessionFactory ? { sessionFactory } : {}),
    logger,
    ...daemonOpts,
  });
  const ws = sockets[0]!;
  if (autoOpen) {
    ws.emit("open");
    if (openDelayMs) await sleep(openDelayMs);
  }
  return {
    daemon, ws, sockets, sessions, root, logger: logger as ReturnType<typeof stubLogger>,
    frames: (idx = 0) => sockets[idx]!.frames() as any[],
    send: (payload: Record<string, unknown>, idx = 0) => emitJson(sockets[idx]!, payload),
    wake: (
      agentId: string,
      launchId: string,
      latestSeq: number,
      extra: { channel?: string; runtime?: string; channelId?: string } = {},
    ) => emitUnreadWake(
      ws, agentId, launchId, extra.channel ?? "/demo#1234/general", latestSeq,
      { runtime: extra.runtime ?? backend, channelId: extra.channelId },
    ),
    event: (agentId: string, prompt: string, overrides: Record<string, unknown> = {}, runtime = backend ?? "codex") =>
      ws.emit("message", makeEventFrame(agentId, prompt, overrides, runtime)),
    addBot: (botId: string, name = botId, discriminator = "0001", extra: Record<string, unknown> = {}) =>
      emitJson(ws, { type: "bot:added", botId, name, discriminator, ...extra }),
    removeBot: (botId: string, reason?: string) =>
      emitJson(ws, { type: "bot:removed", botId, ...(reason ? { reason } : {}) }),
    stopBot: (agentId: string) => emitJson(ws, { type: "agent:stop", agentId }),
  };
}

type DaemonHarness = Awaited<ReturnType<typeof openDaemonHarness>>;

async function withDaemon<T>(opts: WithDaemonOpts, fn: (ctx: DaemonHarness) => Promise<T>): Promise<T> {
  const ctx = await openDaemonHarness(opts);
  try {
    return await fn(ctx);
  } finally {
    await ctx.daemon.stop().catch(() => {});
  }
}

describe("daemon durable local work", () => {
  const seedInterrupted = (root: string, entries: unknown[]) => {
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify(entries));
    return filePath;
  };
  const blockingEnrollRoute = (
    gate: { promise: Promise<unknown> },
    onStart: () => void,
  ): [string, FetchRouteHandler] => [
    "/enroll-agent",
    async () => {
      onStart();
      await gate.promise;
      return { runnerKey: "runner_test" };
    },
  ];

  it("keeps unread wake delivery working when follow observation throws unexpectedly", async () => {
    const starts = vi.fn();
    vi.spyOn(ChannelFollowWatchdog.prototype, "observeIncomingChannelMessage").mockImplementation(() => {
      throw new Error("unexpected follow error");
    });
    await withDaemon({
      machineKey: "cmk_io",
      workdir: ["daemon-recover-io-", "a"],
      daemonDirMode: "root",
      fetch: { bots: [botMeta("a", { name: "A" })], follows: {}, runnerKey: "runner_test" },
      sessionOpts: { onStart: starts },
    }, async ({ ws }) => {
      ws.emit("message", makeWakeFrame("a", {
        launchId: "real-wake",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 8 },
      }));
      await vi.waitFor(() => expect(starts).toHaveBeenCalledOnce());
    });
  });

  it.each(["stop", "remove", "shutdown"])("fences pending recovery enrollment on %s", async (action) => {
    const starts = vi.fn();
    const gate = makeGate();
    let enrolling = false;
    let filePath = "";
    try {
      await withDaemon({
        machineKey: "cmk_cancel",
        workdir: "daemon-recover-cancel-",
        daemonDirMode: "root",
        seedDir: (root) => {
          filePath = seedInterrupted(root, [{ agentId: "a", sessionId: null, interruptedAt: Date.now() }]);
        },
        fetch: {
          bots: [botMeta("a", { name: "A" })],
          routes: [blockingEnrollRoute(gate, () => {
            enrolling = true;
          })],
        },
        sessionOpts: { onStart: starts },
      }, async ({ daemon, stopBot, removeBot }) => {
        await vi.waitFor(() => expect(enrolling).toBe(true));
        if (action === "shutdown") await daemon.stop();
        else if (action === "stop") stopBot("a");
        else removeBot("a");
        gate.resolve();
        await drainEventTasks();
        expect(starts).not.toHaveBeenCalled();
        expect(JSON.parse(readFileSync(filePath, "utf8"))).toHaveLength(action === "shutdown" ? 1 : 0);
      });
    } finally {
      gate.resolve();
    }
  });

  it("hydrates server-persisted followed channels on daemon restart/reconnect and verifies before waking", async () => {
    const starts: string[] = [];
    const followClock = makeFakeFollowClock();
    let serverFollows: Array<{ channelId: string; channel: string; updatedAt: string }> = [
      { channelId: "ch_1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" },
    ];
    const followFetchUrls: string[] = [];
    await withDaemon({
      machineKey: "cmk_follow_restart",
      serverUrl: "http://server.invalid",
      workdir: ["daemon-recover-follow-", "a"],
      daemonDirMode: "root",
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
      fetch: {
        bots: [botMeta("a", { name: "A" })],
        runnerKey: "runner_test",
        routes: [["/daemon/follow", (url) => {
          followFetchUrls.push(url);
          return { follows: { a: serverFollows } };
        }]],
      },
      sessionOpts: { onStart: (input) => starts.push(input.text) },
    }, async ({ sessions }) => {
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
    });
  });

  it("recovers only interrupted active turns once using the current warmup configuration", async () => {
    const root = makeTempWorkdir("daemon-recover-turn-", "active", "idle");
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const sessions: DaemonFakeSession[] = [];
    let modelName = "before";
    stubDaemonFetch({
      runnerKey: "runner_test",
      routes: [["/daemon/bots", () => ({
        bots: ["active", "idle"].map((id) => botMeta(id, { modelName })),
      })]],
    });
    const configs: unknown[] = [];
    const make = () => makeTestDaemon(sockets, {
      daemonDir: join(root, "state"),
      workingDirectoryBase: root,
      machineKey: "cmk_recovery",
      sessionFactory: ({ runtimeConfig }) => {
        configs.push(runtimeConfig);
        const session = daemonFakeSession({ onStart: (input) => starts.push(input.text) });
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
      expect(sockets[1].frames().filter((frame) => frame.type === "ready").at(-1)?.runningAgents).toContain("active");
    } finally {
      await second.stop();
    }
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
    const third = await make();
    try {
      sockets[2].emit("open");
      await drainEventTasks();
      expect(starts).toHaveLength(3);
    } finally {
      await third.stop();
    }
  });

  it("prunes expired and removed records and skips a bot already woken during warmup", async () => {
    const starts: string[] = [];
    const gate = makeGate();
    let filePath = "";
    try {
      await withDaemon({
        machineKey: "cmk_skip",
        workdir: ["daemon-recover-skip-", "awake"],
        daemonDirMode: "root",
        seedDir: (root) => {
          filePath = seedInterrupted(root, [
            ...["removed", "expired", "awake"].map((agentId) => ({
              agentId,
              sessionId: null,
              interruptedAt: Date.now() - (agentId === "expired" ? 900_000 : 0),
            })),
            null,
            { agentId: "awake", interruptedAt: "invalid" },
          ]);
        },
        fetch: {
          bots: ["awake", "expired"].map((id) => botMeta(id)),
          runnerKey: "runner_test",
          routes: [["/resync-wakes", async () => {
            await gate.promise;
            return { attempted: 0 };
          }]],
        },
        sessionOpts: { onStart: (input) => starts.push(input.text) },
      }, async ({ event }) => {
        event("awake", "normal wake", { launchId: "normal" });
        await vi.waitFor(() => expect(starts).toHaveLength(1));
        gate.resolve();
        await vi.waitFor(() => expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]));
        expect(starts).toEqual([expect.stringContaining("normal wake")]);
      });
    } finally {
      gate.resolve();
    }
  });

  it("wakes an unregistered marked bot on reconnect using current warmup config", async () => {
    const starts: string[] = [];
    const configs: unknown[] = [];
    await withDaemon({
      machineKey: "cmk_marked",
      workdir: ["daemon-recover-marked-", "marked"],
      daemonDirMode: "state",
      fetch: {
        bots: [botMeta("marked", { name: "Maia", discriminator: "6751", modelName: "gpt-5" })],
        runnerKey: "runner_test",
        routes: [["/resync-wakes", { attempted: 0, markedBotIds: ["marked"] }]],
        fallback: {},
      },
      sessionFactory: ({ runtimeConfig }) => {
        configs.push(runtimeConfig);
        return daemonFakeSession({ onStart: (input) => starts.push(input.text) });
      },
    }, async ({ frames }) => {
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(starts[0]).toContain("[System Recovery]");
      expect(starts[0]).toContain("alook message mark list");
      expect(configs[0]).toMatchObject({ runtime: "codex", model: { kind: "named", name: "gpt-5" } });
      expect(frames().filter((frame) => frame.type === "ready").at(-1)?.runningAgents).toContain("marked");
    });
  });

  it("gates marked_reconnect to >=2m outages with a 30m per-bot cooldown without delaying real unread wakes or double-waking active bots", async () => {
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions = new Map<string, DaemonFakeSession>();
    let resyncMarked: string[] = [];
    let clockNow = 10_000;
    await withDaemon({
      machineKey: "cmk_sleep",
      workdir: ["daemon-recover-sleep-", "idle_marked", "busy_marked"],
      daemonDirMode: "state",
      clockNow: () => clockNow,
      fetch: {
        bots: ["idle_marked", "busy_marked"].map((id) => botMeta(id)),
        runnerKey: "runner_test",
        routes: [["/resync-wakes", () => ({ attempted: 0, markedBotIds: resyncMarked })]],
        fallback: {},
      },
      sessionFactory: ({ agentId }) => {
        const session = daemonFakeSession({
          onStart: (input) => starts.push({ id: agentId, text: input.text }),
          onSend: (input) => sends.push({ id: agentId, text: input.text }),
        });
        sessions.set(agentId, session);
        return session;
      },
    }, async ({ ws, sockets, event }) => {
      for (const id of ["idle_marked", "busy_marked"]) event(id, `initial ${id}`, { launchId: `init_${id}` });
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      await sessions.get("idle_marked")!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();

      // 1. Brief <2m transient WS blip must NOT trigger marked_reconnect, while real unread wakes stay immediate.
      resyncMarked = ["idle_marked", "busy_marked"];
      ws.emit("close");
      clockNow += 30_000;
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      sockets[1]!.emit("open");
      await drainEventTasks();
      expect(sends).toEqual([]);

      // Real unread event still wakes immediately after brief blip.
      sockets[1]!.emit(
        "message",
        makeEventFrame("idle_marked", "real unread message", { launchId: "unread_after_blip" }),
      );
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      expect(sends[0]).toEqual({ id: "idle_marked", text: expect.stringContaining("real unread message") });
      await sessions.get("idle_marked")!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();

      // 2. Prolonged >=2m disconnect wakes idle_marked once without double-waking busy_marked.
      sockets[1]!.emit("close");
      clockNow += 2 * 60_000;
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(3), { timeout: 3_000 });
      sockets[2]!.emit("open");
      await vi.waitFor(() => expect(sends).toHaveLength(2));
      await drainEventTasks();

      expect(starts).toHaveLength(2);
      expect(sends[1]).toEqual({ id: "idle_marked", text: expect.stringContaining("[System Recovery]") });
      expect(sends[1]!.text).toContain("alook message mark list");
      await sessions.get("idle_marked")!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();

      // 3. Another >=2m disconnect within the 30m per-bot cooldown is suppressed.
      sockets[2]!.emit("close");
      clockNow += 5 * 60_000;
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(4), { timeout: 3_000 });
      sockets[3]!.emit("open");
      await drainEventTasks();
      expect(sends).toHaveLength(2);

      // 4. After 30m cooldown elapses, a >=2m disconnect wakes idle_marked again.
      sockets[3]!.emit("close");
      clockNow += 30 * 60_000;
      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(5), { timeout: 3_000 });
      sockets[4]!.emit("open");
      await vi.waitFor(() => expect(sends).toHaveLength(3));
      expect(sends[2]).toEqual({ id: "idle_marked", text: expect.stringContaining("[System Recovery]") });
    });
  });

  it("latches marked_reconnect across mid-warmup WS flutter so initial/prolonged recovery is not lost", async () => {
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions = new Map<string, DaemonFakeSession>();
    let clockNow = 20_000;
    let resyncAttempt = 0;
    const firstResyncGate = makeGate();
    try {
      await withDaemon({
        machineKey: "cmk_latch_flutter",
        workdir: ["daemon-recover-latch-", "marked_flutter"],
        daemonDirMode: "state",
        clockNow: () => clockNow,
        fetch: {
          bots: [botMeta("marked_flutter")],
          runnerKey: "runner_test",
          routes: [
            [
              "/resync-wakes",
              async () => {
                resyncAttempt += 1;
                if (resyncAttempt === 1) await firstResyncGate.promise;
                return { attempted: 0, markedBotIds: ["marked_flutter"] };
              },
            ],
          ],
          fallback: {},
        },
        sessionFactory: ({ agentId }) => {
          const session = daemonFakeSession({
            onStart: (input) => starts.push({ id: agentId, text: input.text }),
            onSend: (input) => sends.push({ id: agentId, text: input.text }),
          });
          sessions.set(agentId, session);
          return session;
        },
      }, async ({ ws, sockets }) => {
        // Initial connect is still mid-warmup (blocked on firstResyncGate).
        await vi.waitFor(() => expect(resyncAttempt).toBe(1));
        expect(starts).toHaveLength(0);

        // Brief 5s WS flutter supersedes initial restoreLocalWork before warmup completes.
        ws.emit("close");
        clockNow += 5_000;
        await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
        sockets[1]!.emit("open");
        firstResyncGate.resolve();

        // Latched initial recovery still fires once on the superseding restoreLocalWork.
        await vi.waitFor(() => expect(starts).toHaveLength(1));
        expect(starts[0]).toEqual({
          id: "marked_flutter",
          text: expect.stringContaining("[System Recovery]"),
        });

        await sessions.get("marked_flutter")!.fire("runtime_event", { kind: "turn_end" });
        await drainEventTasks();

        // Subsequent brief <2m blip after latch is consumed remains suppressed (even past 30m cooldown).
        clockNow += 45 * 60_000;
        sockets[1]!.emit("close");
        clockNow += 10_000;
        await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(3), { timeout: 3_000 });
        sockets[2]!.emit("open");
        await drainEventTasks();
        expect(sends).toHaveLength(0);
      });
    } finally {
      firstResyncGate.resolve();
    }
  });

  it("does not double-wake a bot already recovered by interruptedTurns or a live server wake", async () => {
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const resyncGate = makeGate();
    try {
      await withDaemon({
        machineKey: "cmk_dedupe",
        workdir: ["daemon-recover-marked-dedupe-", "restarted", "woken"],
        daemonDirMode: "root",
        seedDir: (root) => {
          seedInterrupted(root, [{ agentId: "restarted", sessionId: null, interruptedAt: Date.now() }]);
        },
        fetch: {
          bots: ["restarted", "woken"].map((id) => botMeta(id)),
          runnerKey: "runner_test",
          routes: [["/resync-wakes", async () => {
            await resyncGate.promise;
            return { attempted: 0, markedBotIds: ["restarted", "woken"] };
          }]],
          fallback: {},
        },
        sessionFactory: ({ agentId }) => daemonFakeSession({
          onStart: (input) => starts.push({ id: agentId, text: input.text }),
          onSend: (input) => sends.push({ id: agentId, text: input.text }),
        }),
      }, async ({ ws }) => {
        ws.emit("message", makeWakeFrame("woken", {
          launchId: "live_wake",
          unreadNotice: { channel: "/demo#1234/general", latestSeq: 4 },
        }));
        await vi.waitFor(() => expect(starts.some((entry) => entry.id === "woken")).toBe(true));
        resyncGate.resolve();
        await vi.waitFor(() => expect(starts).toHaveLength(2));
        await drainEventTasks();
        expect(starts).toEqual(expect.arrayContaining([
          { id: "woken", text: expect.stringContaining("You have unread messages.") },
          { id: "restarted", text: expect.stringContaining("daemon_restart") },
        ]));
        expect(sends).toEqual([]);
      });
    } finally {
      resyncGate.resolve();
    }
  });

  it.each(["stop", "remove", "shutdown"])("fences pending marked reconnect enrollment on %s", async (action) => {
    const starts = vi.fn();
    const gate = makeGate();
    let enrolling = false;
    try {
      await withDaemon({
        machineKey: "cmk_marked_cancel",
        workdir: "daemon-recover-marked-cancel-",
        daemonDirMode: "root",
        fetch: {
          bots: [botMeta("a", { name: "A" })],
          routes: [
            ["/resync-wakes", { attempted: 0, markedBotIds: ["a"] }],
            blockingEnrollRoute(gate, () => {
              enrolling = true;
            }),
          ],
          fallback: {},
        },
        sessionOpts: { onStart: starts },
      }, async ({ daemon, stopBot, removeBot }) => {
        await vi.waitFor(() => expect(enrolling).toBe(true));
        if (action === "shutdown") await daemon.stop();
        else if (action === "stop") stopBot("a");
        else removeBot("a");
        gate.resolve();
        await drainEventTasks();
        expect(starts).not.toHaveBeenCalled();
      });
    } finally {
      gate.resolve();
    }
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
  const withRouterDaemon = (
    machineKey: string,
    extra: Partial<WithDaemonOpts>,
    fn: (ctx: DaemonHarness) => Promise<void>,
  ) => withDaemon({ machineKey, minimal: true, fetch: { fallback: { bots: [] } }, ...extra }, fn);

  const withStatusDaemon = async (
    prefix: string,
    agentDirs: string[],
    opts: Omit<WithDaemonOpts, "statusFilePath" | "workingDirectoryBase" | "tickIntervalMs">,
    fn: (ctx: DaemonHarness, summary: () => { total: number | null; running: number }) => Promise<void>,
  ) => {
    const root = makeTempWorkdir(prefix, ...agentDirs);
    const statusFilePath = join(root, "status.json");
    const summary = () => JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary;
    await withDaemon({ ...opts, statusFilePath, workingDirectoryBase: root, tickIntervalMs: 1_000_000 }, (ctx) =>
      fn(ctx, summary));
  };

  function makeBuiltinSessionFixture(dir: string, opts: {
    agentId?: string;
    workingDirectory?: string;
    standingPrompt?: string;
    launchId?: string;
    runnerKey?: string;
    command?: string;
  } = {}) {
    const broker = new CredentialBroker({ upstreamBaseUrl: "https://upstream.test", voucherDir: dir });
    const ctx = {
      workingDirectory: opts.workingDirectory ?? dir,
      agentId: opts.agentId ?? "a1",
      standingPrompt: opts.standingPrompt ?? "",
      prompt: "",
      agentCliPath: process.execPath,
      launchId: opts.launchId ?? "launch-1",
      credentialProxy: {
        broker,
        proxyUrl: "http://127.0.0.1:9/proxy",
        runnerKey: opts.runnerKey ?? "runner-test",
        capabilities: ["send"],
      },
      config: {},
    };
    const runtimeConfig = {
      version: 1 as const,
      runtime: "codex-cli" as const,
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
      ...(opts.command ? { command: opts.command } : {}),
    };
    return { broker, ctx, runtimeConfig };
  }

  it("uses the builtin SDK adapter for opted-in onboarding recent context", async () => {
    const starts: Array<{ id: string; text: string }> = [];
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
    await withDaemon({
      machineKey: "cmk_onboarding_context",
      backend: "codex-cli",
      workdir: "daemon-onboarding-context-",
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_lead", name: "Lead", discriminator: "0001" }] },
      sessionOpts: { onStart: (input) => starts.push(input) },
    }, async ({ event }) => {
      event("bot_lead", "Lead briefing", { launchId: "onboard-lead", includeRecentContext: true }, "codex-cli");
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
    });
  });

  it("records each agent's actual backend in timeline rows instead of the first reported runtime", async () => {
    await withDaemon({
      machineKey: "cmk_timeline_provider",
      workdir: ["daemon-timeline-provider-", "bot_codex", "bot_claude", "bot_unknown"],
      fetch: { runnerKey: "runner_test", fallback: { bots: [] } },
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, runtimeConfig) => fullFakeDriver(runtimeConfig?.runtime ?? "claude"),
      captureSessions: true,
    }, async ({ sessions, root, addBot, wake }) => {
      for (const [agentId, runtime, latestSeq] of [
        ["bot_codex", "codex", 1],
        ["bot_claude", "claude", 2],
      ] as const) {
        addBot(agentId, agentId, latestSeq.toString().padStart(4, "0"));
        wake(agentId, `launch_${agentId}`, latestSeq, { runtime });
      }
      await vi.waitFor(() => expect(sessions).toHaveLength(2));

      expect(timelineRecorderHarness.providerFor?.("bot_codex")).toBe("codex");
      expect(timelineRecorderHarness.providerFor?.("bot_claude")).toBe("claude");
      expect(timelineRecorderHarness.providerFor?.("bot_unknown")).toBeNull();

      credentialProxyHarness.onInboxPullResponse?.("bot_codex", observedMsg("#1", "codex row"));
      credentialProxyHarness.onInboxPullResponse?.("bot_claude", observedMsg("#2", "claude row"));
      credentialProxyHarness.onInboxPullResponse?.("bot_unknown", observedMsg("#3", "unknown row"));

      expect(readRecentEntries(join(root, "bot_codex", ".context_timeline"))[0]?.provider).toBe("codex");
      expect(readRecentEntries(join(root, "bot_claude", ".context_timeline"))[0]?.provider).toBe("claude");
      expect(readRecentEntries(join(root, "bot_unknown", ".context_timeline"))[0]?.provider).toBeNull();
    });
  });

  it.each(["codex-app", "codex-cli", "grok", "agy"] as const)(
    "re-emits enriched idle when terminal %s telemetry arrives after turn completion",
    async (backendId) => {
      await withDaemon({
        machineKey: "cmk_telemetry",
        backend: backendId,
        workdir: ["daemon-provider-telemetry-", "bot_1"],
        fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
        providerQuotaReader: async () => null,
        captureSessions: true,
      }, async ({ sessions, root, frames, wake }) => {
        wake("bot_1", "launch_1", 1);
        await vi.waitFor(() => expect(sessions).toHaveLength(1));
        await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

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

        const agyIdentity = { source: "native:test", index: 0, occurredAt: new Date().toISOString() };
        await emitTokenUsage(sessions[0]!, { input: 20, output: 5, cache: null }, {
          turnId: "daemon-test-turn",
          source: `${backendId}_settled_usage`,
          ...(backendId === "agy" ? { identity: agyIdentity } : {}),
        });
        if (backendId === "agy") {
          await emitTokenUsage(sessions[0]!, { input: 20, output: 5, cache: null }, {
            source: "native:replay",
            identity: agyIdentity,
          });
        }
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
                product: {
                  kind: "reported",
                  id: backendId,
                  displayName: backendId === "grok" ? "Grok Build" : "Codex",
                },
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
        const usageFile = join(root, ".telemetry", "daily-token-usage.json");
        expect(existsSync(usageFile)).toBe(true);

        const lastIdleMetrics = () => frames()
          .filter((frame) => frame.type === "agent_activity" && frame.state === "idle")
          .at(-1)?.dailyUsage?.at(-1)?.metrics;
        if (backendId === "agy") {
          const emitUsageStatus = (status: "available" | "unavailable") =>
            sessions[0]!.fire("agent_event", { type: "token_usage_status", source: "native", status });
          // Earlier same-day recorded tokens MUST NOT be wiped when a subsequent turn emits unavailable.
          await emitUsageStatus("unavailable");
          await vi.waitFor(() => expect(lastIdleMetrics()?.input).toBe(20));
          const stored = () => JSON.parse(readFileSync(usageFile, "utf8"));
          expect(stored().bots.bot_1[0].metrics.input).toBe(20);
          const switched = vi.spyOn(AgentProcessManager.prototype, "agentBackendId").mockReturnValue("codex-cli");
          await emitUsageStatus("unavailable");
          await vi.waitFor(() => expect(lastIdleMetrics()?.input).toBe(20));
          switched.mockRestore();
          await emitUsageStatus("available");
          await vi.waitFor(() => expect(lastIdleMetrics()?.input).toBe(20));
          expect(stored().bots.bot_1[0].metrics.input).toBe(20);
        }
        const readyBefore = frames().filter((frame) => frame.type === "ready").length;
        await sessions[0]!.fire("agent_event", {
          type: "rate_limits",
          source: `${backendId}_rate_limits_updated`,
          quota: { status: "error", sourceEpoch: "B".repeat(22), code: "unauthorized", retryable: false },
        });
        await vi.waitFor(() => expect(
          frames().filter((frame) => frame.type === "ready"),
        ).toHaveLength(readyBefore + 1));
        expect(frames().filter((frame) => frame.type === "ready").at(-1)?.providerQuotas).toEqual([{
          agentBackendId: backendId,
          observation: { status: "error", sourceEpoch: "B".repeat(22), code: "unauthorized", retryable: false },
        }]);
      });
    },
  );

  it.each(["pi", "agy"] as const)("uploads persisted %s token usage when the bot becomes idle", async (backendId) => {
    await withDaemon({
      machineKey: "cmk_pi_telemetry",
      backend: backendId,
      workdir: ["daemon-pi-telemetry-", "bot_1"],
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Pi Bot", discriminator: "0001" }] },
      providerQuotaReader: async () => null,
      captureSessions: true,
    }, async ({ sessions, root, frames, wake }) => {
      wake("bot_1", "launch_pi", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      const agyIdentity = { source: "agy:native", index: 2, occurredAt: new Date().toISOString() };
      await emitTokenUsage(sessions[0]!, { input: 13, output: 5, cache: 7 }, {
        turnId: "daemon-test-turn",
        source: `${backendId}_step_usage`,
        ...(backendId === "agy" ? { identity: agyIdentity } : {}),
      });
      if (backendId === "agy") {
        await emitTokenUsage(sessions[0]!, { input: 13, output: 5, cache: 7 }, {
          source: "replay",
          identity: agyIdentity,
        });
      }
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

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
      expect(frames().filter((frame) => frame.type === "agent_activity" && frame.state === "idle").at(-1)?.quota)
        .toBeUndefined();
      expect(JSON.parse(readFileSync(join(root, ".telemetry", "daily-token-usage.json"), "utf8"))).toMatchObject({
        version: 1,
        bots: { bot_1: [{ metrics: { input: 13, output: 5, cache: 7 } }] },
      });
    });
  });

  it("logs and contains daily token usage persistence failures", async () => {
    await withDaemon({
      machineKey: "cmk_telemetry_failure",
      workdir: ["daemon-telemetry-failure-", "bot_1"],
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
      captureSessions: true,
    }, async ({ logger, sessions, wake }) => {
      wake("bot_1", "launch_telemetry_failure", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await emitTokenUsage(sessions[0]!, { input: -1, output: 0, cache: 0 }, {
        turnId: "daemon-test-turn",
        source: "test_invalid_usage",
      });
      await vi.waitFor(() => expect(logger.calls.warn).toContainEqual([
        "root",
        "daily token usage persistence failed",
        [{ agentId: "bot_1" }],
      ]));
    });
  });

  it("opens the builtin session factory and reports host preparation failures", async () => {
    const dir = makeTempWorkdir("daemon-builtin-session-");
    const { ctx, runtimeConfig } = makeBuiltinSessionFixture(dir);
    const session = await createBuiltinDaemonSessionFactory(vi.fn())({ agentId: "a1", ctx, runtimeConfig });
    expect(session.backend).toBe("codex-cli");
    await session.stop({ reason: "shutdown", forceAfterMs: 10 });
    await expect(createBuiltinDaemonSessionFactory()({
      agentId: "a1",
      ctx: { ...ctx, credentialProxy: undefined },
      runtimeConfig,
    })).rejects.toMatchObject({ code: "credential_proxy_required" });
  });

  it("starts the builtin Codex lane from a fresh nested daemon workspace", async () => {
    const base = makeTempWorkdir("daemon-fresh-workspace-");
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

    const { ctx, runtimeConfig } = makeBuiltinSessionFixture(base, {
      agentId: "agent-fresh",
      workingDirectory,
      standingPrompt: "Fresh daemon instructions.",
      launchId: "fresh-launch",
      runnerKey: "runner-fresh",
      command: fakeRuntime,
    });
    const session = await createBuiltinDaemonSessionFactory(
      (_, line) => rawLines.push(line),
      (_, chunk) => stderrChunks.push(chunk),
    )({ agentId: "agent-fresh", ctx, runtimeConfig });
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
            `fresh Codex admission timed out after ${admissionTimeoutMs}ms; `
            + `raw stdout: ${JSON.stringify(rawLines)}; stderr: ${JSON.stringify(stderrChunks)}; `
            + `events: ${JSON.stringify(events)}`,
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
      expect(readFileSync(join(workingDirectory, ALOOK_RICH_FORMAT_GUIDE_FILENAME), "utf8"))
        .toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      expect(readFileSync(join(workingDirectory, ALOOK_DOC_GUIDE_FILENAME), "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readFileSync(join(workingDirectory, ALOOK_MEMORY_GUIDE_FILENAME), "utf8"))
        .toBe(ALOOK_MEMORY_GUIDE_CONTENT);
    } finally {
      await session.stop({ reason: "shutdown", forceAfterMs: 10 });
      await session.closed;
      await collectEvents;
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("routes follow watchdog expiry through the manager, resets on followed wake, and stops on agent:stop/daemon stop", async () => {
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
    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));

    await withDaemon({
      machineKey: "cmk_follow",
      backend: "mock",
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
      captureSessions: true,
      fetch: {
        passthroughProxyUrl: "",
        runnerKey: "runner_test",
        bots: [botMeta("bot_1", { name: "Bot", runtime: "mock" })],
        follows: {
          bot_1: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
        },
      },
    }, async ({ daemon, sessions, frames, wake, stopBot }) => {
      const wakeAcked = (launchId: string) => frames().some((frame) =>
        frame.type === "agent_wake_ack" && frame.launchId === launchId && frame.status === "ok");
      const stopAcked = () => frames().some((frame) =>
        frame.type === "agent_stopped_ack" && frame.agentId === "bot_1" && frame.status === "ok");

      await vi.waitFor(() => expect(followClock.timers.length).toBeGreaterThanOrEqual(1));
      expect(followClock.timers[0]!.delay).toBe(5 * 60_000);

      followClock.timers[0]!.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(1));
      expect(followDeliveries()[0]).toEqual(["bot_1", expect.objectContaining({
        text: expect.stringContaining("/demo#1234/general"),
      })]);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(followClock.timers.at(-1)?.delay).toBe(15 * 60_000));

      wake("bot_1", "launch_1", 11);
      await vi.waitFor(() => expect(wakeAcked("launch_1")).toBe(true));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(followClock.timers.at(-1)?.delay).toBe(5 * 60_000));

      const beforeStopTimer = followClock.timers.at(-1)!;
      stopBot("bot_1");
      await vi.waitFor(() => expect(stopAcked()).toBe(true));
      expect(beforeStopTimer.cancelled).toBe(true);

      await daemon.stop();
      expect(followDeliveries()).toHaveLength(1);
    });
  });

  it("trips the 3-consecutive-error follow circuit breaker on failed turn_completed events without resetting on onTurnCompleted", async () => {
    const followClock = makeFakeFollowClock();
    const deliver = vi.spyOn(AgentProcessManager.prototype, "deliver");
    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));

    await withDaemon({
      machineKey: "cmk_follow_err",
      workdir: ["daemon-follow-err-", "bot_err"],
      backend: "mock",
      capabilities: ["send"],
      channelFollowClock: followClock.clock,
      captureSessions: true,
      fetch: {
        passthroughProxyUrl: "",
        runnerKey: "runner_test",
        bots: [botMeta("bot_err", { name: "BotErr", discriminator: "0002", runtime: "mock" })],
        follows: {
          bot_err: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
        },
      },
    }, async ({ sessions, wake }) => {
      const { activeTimers } = followClock;
      const fireTimer = () => {
        const timer = activeTimers()[0]!;
        timer.cancelled = true;
        timer.callback();
      };

      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(5 * 60_000);

      fireTimer();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(1));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await emitFailedTurn(sessions[0]!);
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(15 * 60_000);

      fireTimer();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(2));
      await emitFailedTurn(sessions[0]!);
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(30 * 60_000);

      fireTimer();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(3));
      await emitFailedTurn(sessions[0]!);
      await sleep(30);
      expect(activeTimers()).toHaveLength(0);
      expect(followDeliveries()).toHaveLength(3);

      wake("bot_err", "launch_recover", 12);
      await vi.waitFor(() => expect(deliver.mock.calls.length).toBeGreaterThanOrEqual(4));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(5 * 60_000);
    });
  });

  it("resets self-sleep only for newer wakes and suspends it while an agent works", async () => {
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
    await withDaemon({
      machineKey: "cmk_self_sleep",
      workdir: ["daemon-self-sleep-", "bot_1"],
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
      captureSessions: true,
      onSelfSleep,
      selfSleepClock: clock,
      autoOpen: false,
    }, async ({ ws, sessions, frames, wake }) => {
      const wakeAckCount = (seq: number) => frames()
        .filter((f) => f.type === "agent_wake_ack" && f.launchId === `launch_${seq}` && f.status === "ok").length;
      const activityCount = (state: "running" | "idle") => frames()
        .filter((f) => f.type === "agent_activity" && f.agentId === "bot_1" && f.state === state).length;

      expect(timers).toHaveLength(1);
      expect(timers[0]?.delayMs).toBe(DAEMON_SELF_SLEEP_TIMEOUT_MS);
      ws.emit("open");
      wake("bot_1", "launch_1", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await vi.waitFor(() => expect(wakeAckCount(1)).toBe(1));
      await vi.waitFor(() => expect(activityCount("running")).toBe(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(timers).toHaveLength(2));
      expect(timers.slice(0, 2).every((timer) => timer.cancelled)).toBe(true);

      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });
      await vi.waitFor(() => expect(activityCount("idle")).toBe(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(timers).toHaveLength(3));
      expect(timers[2]?.cancelled).toBe(false);

      wake("bot_1", "launch_2", 2);
      await vi.waitFor(() => expect(wakeAckCount(2)).toBe(1));
      await vi.waitFor(() => expect(timers.length).toBeGreaterThanOrEqual(4));
      expect(timers[2]?.cancelled).toBe(true);
      expect(timers[3]?.cancelled).toBe(false);
      timers[2]?.callback();
      expect(onSelfSleep).not.toHaveBeenCalled();
    });
  });

  it("supplies only the canonical default FSM snapshot source and status path", async () => {
    const root = makeTempWorkdir("daemon-diagnostic-sources-");
    const onDiagnosticSources = vi.fn();
    vi.stubEnv("ALOOK_FSM_TRACE", "");
    await withDaemon({
      machineKey: "cmk_diagnostics_sources",
      minimal: true,
      fsmTraceDir: root,
      statusFilePath: join(root, "status.json"),
      onDiagnosticSources,
      fetch: { fallback: { bots: [] } },
      autoOpen: false,
    }, async () => {
      expect(onDiagnosticSources).toHaveBeenCalledOnce();
      const sources = onDiagnosticSources.mock.calls[0]![0] as Record<string, unknown>;
      expect(Object.keys(sources).sort()).toEqual(["fsmTraceSource", "statusFilePath"]);
      expect(sources.statusFilePath).toBe(join(root, "status.json"));
      expect(sources.fsmTraceSource).toEqual(expect.objectContaining({
        openSnapshot: expect.any(Function),
      }));
    });
  });

  it("uses one clock sample for status writtenAt and agent progress ages", async () => {
    const root = makeTempWorkdir("daemon-status-clock-");
    const statusFilePath = join(root, "status.json");
    const projectionTimes: number[] = [];
    let nowMs = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => ++nowMs);
    vi.spyOn(AgentProcessManager.prototype, "statusProjection").mockImplementation((sampledNowMs) => {
      projectionTimes.push(sampledNowMs);
      return [];
    });
    await withDaemon({
      machineKey: "cmk_status_clock",
      minimal: true,
      statusFilePath,
      fetch: { fallback: { bots: [] } },
      autoOpen: false,
    }, async () => {
      const snapshot = JSON.parse(readFileSync(statusFilePath, "utf8")) as { writtenAt: number };
      expect(projectionTimes).toHaveLength(1);
      expect(snapshot.writtenAt).toBe(projectionTimes[0]);
    });
  });

  it("writes machine-bound bot totals after warmup and keeps bot pushes in sync", () => withFakeTimers(() =>
    withStatusDaemon("daemon-status-summary-", [], {
      machineKey: "cmk_status_summary",
      minimal: true,
      autoOpen: false,
      fetch: {
        bots: [botMeta("bot_1", { name: "One" }), botMeta("bot_2", { name: "Two", discriminator: "0002" })],
        fallback: {},
      },
    }, async ({ ws, addBot, removeBot }, summary) => {
      expect(summary()).toEqual({ total: null, running: 0 });
      ws.emit("open");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 2, running: 0 });

      addBot("bot_3", "Three", "0003");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary().total).toBe(3);

      removeBot("bot_2");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary().total).toBe(2);
    }),
  ));

  it("counts manager-owned sessions across bot removal and physical exit", () => withFakeTimers(() =>
    withStatusDaemon("daemon-status-running-", ["bot_1", "bot_2"], {
      machineKey: "cmk_status_running",
      captureSessions: true,
      fetch: {
        bots: [botMeta("bot_1", { name: "One" }), botMeta("bot_2", { name: "Two", discriminator: "0002" })],
        runnerKey: "runner_test",
      },
    }, async ({ sessions, wake, removeBot }, summary) => {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 2, running: 0 });

      wake("bot_1", "launch_1", 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 2, running: 1 });

      removeBot("bot_1");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(summary()).toEqual({ total: 1, running: 0 });

      wake("bot_2", "launch_2", 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 1 });

      await sessions[1]!.fire("exit");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(summary()).toEqual({ total: 1, running: 0 });
    }),
  ));

  it("marks a deferred roster fetch authoritative after warmup exhaustion", () => withFakeTimers(() => {
    let allowRoster = false;
    return withStatusDaemon("daemon-status-deferred-roster-", ["bot_1"], {
      machineKey: "cmk_status_deferred_roster",
      captureSessions: true,
      fetch: {
        runnerKey: "runner_test",
        routes: [["/api/community/daemon/bots", () => allowRoster
          ? { bots: [botMeta("bot_1", { name: "One" })] }
          : Response.json({ error: "unavailable" }, { status: 503 })]],
      },
    }, async ({ sessions, wake }, summary) => {
      await vi.advanceTimersByTimeAsync(35_000);
      expect(summary()).toEqual({ total: null, running: 0 });

      allowRoster = true;
      wake("bot_1", "launch_deferred", 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sessions).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(summary()).toEqual({ total: 1, running: 1 });
    });
  }));

  it("consumes diagnostics before Router and invokes the injected handler once", async () => {
    const routerEntry = spyOnRouterCommandEntry();
    const handleDiagnosticCommand = vi.fn(async () => {});
    const reportDiagnosticFailure = vi.fn(async () => {});
    await withRouterDaemon("cmk_diagnostics", {
      handleDiagnosticCommand,
      reportDiagnosticFailure,
      fetch: { bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
    }, async ({ send }) => {
      const command = {
        type: "diagnostics:collect",
        reportId: "dbr_0123456789abcdef",
        agentId: "bot_1",
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
      };
      send(command);
      await vi.waitFor(() => expect(handleDiagnosticCommand).toHaveBeenCalledOnce());
      expect(handleDiagnosticCommand).toHaveBeenCalledWith(command);
      expect(reportDiagnosticFailure).not.toHaveBeenCalled();
      expect(routerEntry).not.toHaveBeenCalledWith(command);
      expect(fakeDriver.start).not.toHaveBeenCalled();
      expect(fakeDriver.stop).not.toHaveBeenCalled();
    });
  });

  it("advertises and consumes machine:stop before bot observers and AgentRouter", async () => {
    const routerEntry = spyOnRouterCommandEntry();
    const onStopRequested = vi.fn();
    await withRouterDaemon("cmk_remote_stop", { onStopRequested }, async ({ frames, send }) => {
      await vi.waitFor(() => expect(frames()).toContainEqual(
        expect.objectContaining({ type: "ready", capabilities: expect.arrayContaining(["machine-stop-v1"]) }),
      ));
      send({ type: "machine:stop" });
      await vi.waitFor(() => expect(onStopRequested).toHaveBeenCalledOnce());
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:stop" }));
      expect(fakeDriver.start).not.toHaveBeenCalled();
    });
  });

  it.each(["success", "failure"] as const)("consumes machine:refresh before bot routing on %s", async (outcome) => {
    const routerEntry = spyOnRouterCommandEntry();
    const handleRefresh = vi.fn(async () => {
      if (outcome === "failure") throw new Error("PRIVATE_REFRESH_DETAIL");
    });
    await withRouterDaemon("cmk_refresh_fixture", { handleRefresh }, async ({ ws, send }) => {
      send({ type: "machine:refresh" });
      await vi.waitFor(() => expect(handleRefresh).toHaveBeenCalledExactlyOnceWith());
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:refresh" }));
      expect(fakeDriver.start).not.toHaveBeenCalled();
      expect(ws.sent.join("")).not.toContain("PRIVATE_REFRESH_DETAIL");
    });
  });

  it("consumes machine:update before bot observers and AgentRouter", async () => {
    const routerEntry = spyOnRouterCommandEntry();
    const handleSelfUpdate = vi.fn(async () => {});
    await withRouterDaemon("cmk_self_update", { handleSelfUpdate }, async ({ send }) => {
      send({ type: "machine:update" });
      await vi.waitFor(() => expect(handleSelfUpdate).toHaveBeenCalledOnce());
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "machine:update" }));
    });
  });

  it.each([
    ["missing", undefined],
    ["sync throw", vi.fn(() => { throw new Error("private sync detail"); })],
    ["async reject", vi.fn(async () => { throw new Error("private async detail"); })],
  ])("keeps %s diagnostics handler failure out of Router/Manager/FSM", async (_label, handler) => {
    const routerEntry = spyOnRouterCommandEntry();
    const reportDiagnosticFailure = vi.fn(async () => {});
    const startCalls = fakeDriver.start.mock.calls.length;
    const stopCalls = fakeDriver.stop.mock.calls.length;
    await withRouterDaemon("cmk_diagnostics_failure", {
      handleDiagnosticCommand: handler,
      reportDiagnosticFailure,
      fetch: { bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
    }, async ({ send }) => {
      send({
        type: "diagnostics:collect",
        reportId: "dbr_0123456789abcdef",
        agentId: "bot_1",
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
      });
      await vi.waitFor(() => expect(reportDiagnosticFailure).toHaveBeenCalledOnce());
      expect(reportDiagnosticFailure).toHaveBeenCalledWith({
        reportId: "dbr_0123456789abcdef",
        failureCode: "diagnostics_unavailable",
      });
      expect(JSON.stringify(reportDiagnosticFailure.mock.calls)).not.toMatch(/private|detail/);
      expect(routerEntry).not.toHaveBeenCalledWith(expect.objectContaining({ type: "diagnostics:collect" }));
      expect(fakeDriver.start.mock.calls).toHaveLength(startCalls);
      expect(fakeDriver.stop.mock.calls).toHaveLength(stopCalls);
    });
  });

  it("dials the WS control plane with Authorization: Bearer <machineKey>", async () => {
    await withDaemon({
      machineKey: "cmk_abc123",
      serverWsUrl: "ws://example/control",
      minimal: true,
      autoOpen: false,
    }, async ({ sockets, ws }) => {
      expect(sockets.length).toBe(1);
      expect(ws.url).toBe("ws://example/control");
      expect(ws.headers.Authorization).toBe("Bearer cmk_abc123");
    });
  });

  it("reports machine default plans for new backends on connect without launching bots", async () => {
    const backends = ["cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const;
    const reader = vi.fn(async (_backend: string) => ({
      status: "available" as const,
      sourceEpoch: "A".repeat(22),
      planName: "Pro",
      freshForSeconds: 300,
      limits: [],
    }));
    await withDaemon({
      machineKey: "cmk_machine_plans",
      runtimeReport: [
        ...backends.map((id) => ({ id, status: "healthy" as const })),
        { id: "pi", status: "healthy" as const },
      ],
      driverFor: () => fakeDriver,
      providerQuotaReader: reader,
      fetch: { fallback: { bots: [], attempted: 0 } },
      autoOpen: false,
    }, async ({ ws, frames }) => {
      reader.mockClear();
      ws.emit("open");
      const quotaFrames = () => frames().filter((frame) => frame.type === "ready" && frame.providerQuotas?.length);
      await vi.waitFor(() => expect(quotaFrames()).toHaveLength(backends.length));
      expect(quotaFrames().every((frame) => frame.providerQuotas.length === 1)).toBe(true);
      expect(reader.mock.calls.map((args) => args[0]).sort()).toEqual([...backends].sort());
      expect(fakeDriver.start).not.toHaveBeenCalled();
    });
  });

  it("ages saved quota on reconnect and never refreshes other backends when one machine read fails", async () => {
    let pending = false;
    const wait = makeGate<import("@alook/shared").ProviderQuotaObservation>();
    const errorObs = {
      status: "error" as const,
      sourceEpoch: "A".repeat(22),
      code: "network" as const,
      retryable: true,
    };
    const reader = vi.fn(async (backend: string) => {
      if (pending && backend === "copilot") return wait.promise;
      if (pending) return null;
      return { status: "available" as const, sourceEpoch: "A".repeat(22), planName: "Pro", freshForSeconds: 300, limits: [] };
    });
    try {
      await withDaemon({
        machineKey: "cmk_aged_plans",
        runtimeReport: [{ id: "copilot", status: "healthy" }, { id: "cursor", status: "healthy" }],
        driverFor: () => fakeDriver,
        providerQuotaReader: reader,
        fetch: { fallback: { bots: [], attempted: 0 } },
      }, async ({ ws, frames }) => {
        const ready = () => frames().filter((frame) => frame.type === "ready");
        await vi.waitFor(() => expect(ready().filter((frame) => frame.providerQuotas.length)).toHaveLength(2));
        pending = true;
        const originalNow = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => originalNow() + 120_000);
        const count = ready().length;
        ws.emit("open");
        await drainEventTasks();
        const reconnect = ready()[count];
        expect(reconnect.providerQuotas).toHaveLength(2);
        expect(reconnect.providerQuotas.every((item: any) => item.observation.freshForSeconds <= 180)).toBe(true);
        wait.resolve(errorObs);
        await drainEventTasks();
        expect(ready().at(-1).providerQuotas).toEqual([{ agentBackendId: "copilot", observation: errorObs }]);
        clock.mockRestore();
      });
    } finally {
      wait.resolve(errorObs);
    }
  });

  it("pauses agy background quota polling on unauthorized across reconnects and failed turns until a successful turn", async () => {
    let agyObservation: import("@alook/shared").ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const reader = vi.fn(async (_backend: string) => agyObservation);
    let sendCount = 0;
    await withDaemon({
      machineKey: "cmk_agy_auth_backoff",
      serverUrl: "http://server.invalid",
      workdir: ["daemon-agy-auth-backoff-", "bot_1"],
      runtimeReport: [{ id: "agy", status: "healthy" }],
      driverFor: () => fullFakeDriver("agy"),
      sessionOpts: { onSend: () => { sendCount += 1; } },
      providerQuotaReader: reader,
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Agy Bot", discriminator: "0001" }] },
    }, async ({ ws, sessions, frames, wake }) => {
      await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(1));
      await drainEventTasks();

      ws.emit("open");
      await drainEventTasks();
      expect(reader).toHaveBeenCalledTimes(1);

      wake("bot_1", "launch_fail", 1, { runtime: "agy" });
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await emitFailedTurn(sessions[0]!, { message: "auth failed" });
      await vi.waitFor(() => expect(
        frames().some((frame) => frame.type === "agent_activity" && frame.state === "idle"),
      ).toBe(true));
      await drainEventTasks();
      expect(reader).toHaveBeenCalledTimes(1);

      agyObservation = { status: "available", sourceEpoch: "A".repeat(22), freshForSeconds: 300, limits: [] };
      wake("bot_1", "launch_ok", 2, { runtime: "agy" });
      await vi.waitFor(() => expect(sendCount).toBe(1));
      await sessions[0]!.fire("agent_event", { type: "turn_started", turnId: "daemon-test-turn-2", commandIds: [] });
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "daemon-test-turn-2",
        commandIds: [],
        result: { outcome: "success" },
      });
      await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(2));
      const readyFrames = () => frames().filter((frame) => frame.type === "ready" && frame.providerQuotas?.length);
      await vi.waitFor(() => expect(readyFrames().at(-1)?.providerQuotas).toEqual([{
        agentBackendId: "agy",
        observation: expect.objectContaining({ status: "available", sourceEpoch: "A".repeat(22) }),
      }]));
    });
  });

  it("includes hostname/os/arch/daemonVersion/deviceFingerprint in the ready frame", async () => {
    const deviceFingerprint = "c".repeat(64);
    await withDaemon({
      machineKey: "cmk_zzz",
      minimal: true,
      hostname: "my-mac",
      platform: "darwin",
      arch: "arm64",
      daemonVersion: "1.2.3",
      osRelease: "23.0.0",
      deviceFingerprint,
    }, async ({ frames }) => {
      const ready = frames().find((f) => f.type === "ready");
      expect(ready).toBeDefined();
      expect(ready).toMatchObject({
        type: "ready",
        hostname: "my-mac",
        platform: "darwin",
        arch: "arm64",
        daemonVersion: "1.2.3",
        osRelease: "23.0.0",
        deviceFingerprint,
      });
    });
  });

  it("exposes a non-empty credential proxy URL (proxy is always started)", async () => {
    await withDaemon({
      machineKey: "cmk_x",
      minimal: true,
      autoOpen: false,
    }, async ({ daemon }) => {
      expect(daemon.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    });
  });

  it("projects validated property metadata into the daemon audit event", async () => {
    const reportAudit = vi.spyOn(WsControlChannel.prototype, "reportBotAuditEvent");
    await withDaemon({
      machineKey: "cmk_property_audit",
      minimal: true,
      autoOpen: false,
    }, async () => {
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
    });
  });

  it("wires inbox observation failures to one bounded redacted daemon warning", async () => {
    await withDaemon({
      machineKey: "cmk_observation_warning",
      minimal: true,
      autoOpen: false,
    }, async ({ logger }) => {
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
    });
  });

  it("records pulled messages and forwards inbox pull settlement with pullToken to doorbell", async () => {
    const recordPullSettled = vi.spyOn(WsControlChannel.prototype, "recordPullSettled");
    await withDaemon({
      machineKey: "cmk_invalid_observation_token",
      minimal: true,
      workdir: "timeline-invalid-token-",
      autoOpen: false,
    }, async () => {
      const messages = observedMsg("#1", "ownerless", "/demo#1234/general", "2026-08-24T12:00:00Z");
      credentialProxyHarness.onInboxPullResponse?.("bot_1", messages, "invalid-token");
      credentialProxyHarness.onInboxPullResponse?.("bot_1", messages);
      credentialProxyHarness.onInboxPullSettled?.("bot_1", "invalid-token", {
        hasMore: false,
        emptyPull: false,
        drained: true,
      });

      expect(timelineRecorderHarness.pulls.map((pull) => pull.owner)).toEqual([null, null]);
      expect(recordPullSettled).not.toHaveBeenCalled();
      const pullToken = credentialProxyHarness.onInboxPullStart?.("bot_1") as {
        pullToken: { epoch: number; dirtyVersion: number };
      };
      credentialProxyHarness.onInboxPullSettled?.("bot_1", pullToken, {
        hasMore: false,
        emptyPull: false,
        drained: true,
      });
      expect(recordPullSettled).toHaveBeenCalledOnce();
      expect(recordPullSettled).toHaveBeenCalledWith(
        "bot_1",
        pullToken.pullToken,
        { hasMore: false, drained: true },
      );
    });
  });

  it("starts the timeline sweep immediately without awaiting its completion", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = makeTempWorkdir("timeline-startup-");
    const sweep = makeGate();
    timelineSweepHarness.setImplementation(() => sweep.promise);

    const daemonPromise = makeTestDaemon(sockets, {
      machineKey: "cmk_sweep",
      runtimeReport: [],
      driverFor: () => fakeDriver,
      workingDirectoryBase,
    });

    expect(timelineSweepHarness.calls).toEqual([workingDirectoryBase]);
    const daemon = await daemonPromise;
    expect(timelineSweepHarness.calls).toEqual([workingDirectoryBase]);
    sweep.resolve();
    await daemon.stop();
  });

  it("observes a rejected timeline sweep with one static safe warning and still becomes ready", async () => {
    const workingDirectoryBase = makeTempWorkdir("timeline-startup-");
    timelineSweepHarness.setImplementation(() => Promise.reject(
      new Error(`private failure at ${workingDirectoryBase}/agent-secret`),
    ));

    await withDaemon({
      machineKey: "cmk_sweep_reject",
      minimal: true,
      workingDirectoryBase,
      autoOpen: false,
    }, async ({ ws, logger, frames }) => {
      await vi.waitFor(() => {
        expect(logger.calls.warn.filter(([, message]) => message === "timeline startup sweep failed")).toHaveLength(1);
      });
      const warning = logger.calls.warn.find(([, message]) => message === "timeline startup sweep failed");
      expect(warning).toEqual(["root", "timeline startup sweep failed", []]);
      expect(JSON.stringify(warning)).not.toContain(workingDirectoryBase);
      expect(JSON.stringify(warning)).not.toContain("private failure");

      ws.emit("open");
      expect(frames().some((frame) => frame.type === "ready")).toBe(true);
    });
  });
});

describe("createDaemon — terminal usage shutdown contract", () => {
  function holdUsageWindow(opts: { initialHold?: boolean; failFirst?: boolean } = {}) {
    const started = makeGate();
    const release = makeGate();
    let hold = opts.initialHold ?? true;
    let reads = 0;
    const original = DailyTokenUsageStore.prototype.usageWindow;
    const spy = vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
        if (hold) {
          reads += 1;
          if (opts.failFirst && reads === 1) throw new Error("usage read failed");
          started.resolve();
          await release.promise;
        }
        return original.apply(this, args);
      },
    );
    return {
      spy,
      started: started.promise,
      release: () => release.resolve(),
      setHold: (next: boolean) => { hold = next; },
      getReads: () => reads,
    };
  }

  async function openContract(extra: Partial<Parameters<typeof createDaemon>[0]>, backend: BuiltinBackendId) {
    const base = await openDaemonHarness({
      machineKey: "cmk_terminal_contract",
      workdir: ["daemon-terminal-contract-", "bot_1", "bot_2"],
      backend,
      captureSessions: true,
      providerQuotaReader: async () => null,
      fetch: {
        runnerKey: "runner_test",
        bots: [
          { id: "bot_1", name: "Bot", discriminator: "0001" },
          { id: "bot_2", name: "Bot2", discriminator: "0002" },
        ],
      },
      ...extra,
    });
    const activityFrames = (agentId?: string) =>
      base.frames().filter((f) => f.type === "agent_activity" && (!agentId || f.agentId === agentId));
    return {
      ...base,
      workingDirectoryBase: base.root,
      wake: (agentId = "bot_1", latestSeq = 1) =>
        base.wake(agentId, "launch_terminal", latestSeq, { runtime: backend }),
      activityFrames,
      hasActivity: (state: string, agentId?: string) => activityFrames(agentId).some((f) => f.state === state),
    };
  }

  async function withContract(
    extra: Partial<Parameters<typeof createDaemon>[0]>,
    backend: BuiltinBackendId,
    fn: (ctx: Awaited<ReturnType<typeof openContract>>) => Promise<void>,
  ) {
    const ctx = await openContract(extra, backend);
    try {
      await fn(ctx);
    } finally {
      await ctx.daemon.stop().catch(() => {});
    }
  }

  it("piggybacks native model snapshots on existing heartbeat, idle and every resync state", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    await withContract({ activityReassertMs: 500 }, "codex-cli", async (ctx) => {
      const { frames, hasActivity, activityFrames } = ctx;
      ctx.wake();
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
      await vi.waitFor(() => expect(hasActivity("running")).toBe(true));
      const session = ctx.sessions[0]!;
      const snapshot = session.snapshot.bind(session);
      const observedModel = {
        model: "native-served",
        source: "response" as const,
        responseId: "native-response",
        observedAt: Date.now(),
      };
      vi.spyOn(session, "snapshot").mockImplementation(() => ({ ...snapshot(), observedModel }));
      const before = activityFrames().length;
      await session.fire("agent_event", {
        type: "model_observed",
        observation: observedModel,
        attribution: { scope: "root" },
      });
      await drainEventTasks();
      expect(activityFrames()).toHaveLength(before);
      await vi.waitFor(() => expect(activityFrames().some(
        (f) => f.state === "running" && f.modelObservation?.model === "native-served",
      )).toBe(true), { timeout: 6_500 });
      const live = vi.spyOn(AgentProcessManager.prototype, "liveAgentActivities");
      const current = vi.spyOn(AgentProcessManager.prototype, "agentActivity");
      for (const state of ["starting", "running", "stopping", "idle"] as const) {
        live.mockReturnValue([{ agentId: "bot_1", state }]);
        current.mockReturnValue(state);
        const activities = await resync.mock.calls[0]![0]().activities;
        expect(activities).toMatchObject([
          { agentId: "bot_1", state, modelObservation: { model: "native-served", responseId: "native-response" } },
        ]);
      }
      live.mockRestore();
      current.mockRestore();
      await session.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(activityFrames().some(
        (f) => f.state === "idle" && f.modelObservation?.model === "native-served",
      )).toBe(true));
      expect(frames().some((f) => f.type === "agent_model")).toBe(false);
    });
  });

  it.each(["claude", "cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const)(
    "keeps %s turns and activity live while background quota is pending",
    async (backend) => {
      const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
      const quota = makeGate<null>();
      const reader = vi.fn((_backend: string) => quota.promise);
      try {
        await withContract(
          { runtimeReport: [{ id: backend, status: "healthy" }], providerQuotaReader: reader },
          backend,
          async (ctx) => {
            await vi.waitFor(() =>
              expect(reader.mock.calls.some(([calledBackend]) => calledBackend === backend)).toBe(true),
            );
            ctx.wake();
            await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
            await vi.waitFor(() => expect(ctx.hasActivity("running")).toBe(true));
            await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
            await vi.waitFor(() =>
              expect(ctx.frames().at(-1)).toMatchObject({ type: "agent_activity", state: "idle" }),
            );
            const activities = Promise.resolve(resync.mock.calls[0]![0]().activities);
            const resynced = trackSettled(activities);
            await vi.waitFor(() => expect(resynced()).toBe(true));
            expect(await activities).toMatchObject([{ agentId: "bot_1", state: "idle" }]);
            const send = vi.spyOn(ctx.sessions[0]!, "send");
            const previousFrames = ctx.ws.sent.length;
            ctx.wake("bot_1", 2);
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
            await ctx.sessions[0]!.fire("agent_event", {
              type: "turn_started",
              turnId: "next-turn",
              commandIds: [send.mock.calls[0]![0].id],
            });
            await vi.waitFor(() => expect(ctx.frames().slice(previousFrames).some(
              (f) => f.type === "agent_activity" && f.state === "running",
            )).toBe(true));
            expect(ctx.sessions).toHaveLength(1);
          },
        );
      } finally {
        quota.resolve(null);
      }
    },
  );

  it("omits idle persistent resident bots from quota-resend ready.runningAgents while preserving genuinely working bots", async () => {
    let epoch = 0;
    const reader = vi.fn(async () => ({
      status: "available" as const,
      sourceEpoch: `${++epoch}`.padStart(22, "0"),
      freshForSeconds: 300,
      limits: [],
    }));
    await withContract(
      { runtimeReport: [{ id: "claude", status: "healthy" }], providerQuotaReader: reader },
      "claude",
      async (ctx) => {
        const quotaReadys = () => ctx.frames().filter(
          (f) => f.type === "ready" && Array.isArray(f.providerQuotas) && f.providerQuotas.length > 0,
        );
        await vi.waitFor(() => expect(quotaReadys().length).toBeGreaterThanOrEqual(1));
        ctx.wake("bot_1", 1);
        ctx.wake("bot_2", 1);
        await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
        await vi.waitFor(() => {
          const running = new Set(ctx.activityFrames().filter((f) => f.state === "running").map((f) => f.agentId));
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
      },
    );
  });

  it("does not block daemon.stop() on a pending background provider quota poll", async () => {
    const quota = makeGate<null>();
    const reader = vi.fn((_backend: string) => quota.promise);
    try {
      await withContract(
        { runtimeReport: [{ id: "claude", status: "healthy" }], providerQuotaReader: reader },
        "claude",
        async (ctx) => {
          await vi.waitFor(() =>
            expect(reader.mock.calls.some(([calledBackend]) => calledBackend === "claude")).toBe(true),
          );
          await expect(Promise.race([
            ctx.daemon.stop().then(() => "stopped"),
            sleep(2_000).then(() => "timed_out"),
          ])).resolves.toBe("stopped");
        },
      );
    } finally {
      quota.resolve(null);
    }
  });

  it.each([false, true])("closes WS early and settles accepted persistence despite failed stop=%s", async (failedStop) => {
    const persistenceStarted = makeGate();
    const persist = makeGate();
    const originalRecord = DailyTokenUsageStore.prototype.record;
    vi.spyOn(DailyTokenUsageStore.prototype, "record").mockImplementation(
      async function (this: DailyTokenUsageStore, ...args) {
        if (args[1].input === 13) {
          persistenceStarted.resolve();
          await persist.promise;
        }
        return originalRecord.apply(this, args);
      },
    );
    await withContract({}, "agy", async (ctx) => {
      ctx.wake();
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
      const session = ctx.sessions[0]!;
      const stopping = makeGate();
      const closeProducer = makeGate();
      const stop = session.stop.bind(session);
      session.stop = vi.fn(async (input) => {
        stopping.resolve();
        await closeProducer.promise;
        const receipt = await stop(input);
        return failedStop
          ? {
              status: "failed" as const,
              error: { category: "process" as const, code: "stop_failed", message: "stop failed", retryable: false },
            }
          : receipt;
      });
      const closeWs = vi.spyOn(ctx.ws, "close");
      const shutdown = ctx.daemon.stop();
      expect(ctx.daemon.stop()).toBe(shutdown);
      const settled = trackSettled(shutdown);
      const completed = failedStop
        ? expect(shutdown).rejects.toThrow("Daemon shutdown did not complete cleanly")
        : expect(shutdown).resolves.toBeUndefined();
      await stopping.promise;
      expect(closeWs).toHaveBeenCalledOnce();
      expect(ctx.daemon.isOpen()).toBe(false);
      const framesAtStop = ctx.ws.sent.length;
      const identity = { source: "native:terminal", index: 0, occurredAt: new Date().toISOString() };
      await emitTokenUsage(session, { input: 13, output: 5, cache: 2 }, { source: "native:test", identity });
      await persistenceStarted.promise;
      await emitTokenUsage(session, { input: 13, output: 5, cache: 2 }, { source: "native:test", identity });
      await emitTokenUsage(session, { input: -1, output: 0, cache: 0 }, { source: "invalid" });
      await emitTokenUsage(session, { input: 7, output: 3, cache: 1 }, { source: "later" });
      closeProducer.resolve();
      await session.closed;
      await drainEventTasks();
      expect(settled()).toBe(false);
      persist.resolve();
      await completed;
      expect(JSON.parse(readFileSync(join(ctx.workingDirectoryBase, ".telemetry", "daily-token-usage.json"), "utf8")))
        .toMatchObject({ bots: { bot_1: [{ metrics: { input: 20, output: 8, cache: 3 } }] } });
      const persistWarns = () => ctx.logger.calls.warn.filter(([, m]) => m === "daily token usage persistence failed");
      expect(persistWarns()).toHaveLength(1);
      expect(ctx.ws.sent).toHaveLength(framesAtStop);
      expect(session.stop).toHaveBeenCalledOnce();
      rmSync(ctx.workingDirectoryBase, { recursive: true, force: true });
      await drainEventTasks();
      expect(persistWarns()).toHaveLength(1);
    });
  });

  it(
    "normal resync keeps current idle activity and drops an idle snapshot superseded by public root work",
    async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const held = holdUsageWindow({ initialHold: false });
    try {
      await withContract({}, "agy", async (ctx) => {
        ctx.wake();
        ctx.wake("bot_2");
        await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
        await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
        await ctx.sessions[1]!.fire("runtime_event", { kind: "turn_end" });
        await drainEventTasks();
        held.setHold(true);
        const activities = resync.mock.calls[0]![0]().activities;
        await held.started;
        await ctx.sessions[0]!.fire("agent_event", {
          type: "internal_progress",
          turnId: "daemon-test-turn",
          source: "native",
          itemType: "root-work",
        });
        held.release();
        const snapshot = await activities;
        expect(snapshot?.map((activity) => ({ agentId: activity.agentId, state: activity.state }))).toEqual([
          { agentId: "bot_2", state: "idle" },
        ]);
        expect(ctx.hasActivity("running", "bot_1")).toBe(true);
      });
    } finally {
      held.release();
    }
  });

  it("releases WakeCoordinator immediately on idle while DailyTokenUsageStore is blocked and drops the stale idle frame", async () => {
    const held = holdUsageWindow({ initialHold: false });
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions: DaemonFakeSession[] = [];
    try {
      await withContract({
        driverFor: () => ({
          ...fullFakeDriver("codex"),
          supportsStdinNotification: false,
          busyDeliveryMode: "none",
        } as Driver),
        sessionFactory: capturingSessionFactory(sessions, {
          onStart: (input) => starts.push(input),
          onSend: (input) => sends.push(input),
        }),
      }, "codex-cli", async (ctx) => {
        const bot1Activity = () => ctx.activityFrames("bot_1");
        ctx.wake("bot_1", 1);
        await vi.waitFor(() => expect(starts).toHaveLength(1));
        await vi.waitFor(() => expect(bot1Activity().at(-1)?.state).toBe("running"));

        emitUnreadWake(ctx.ws, "bot_1", "launch_queued_while_usage_blocked", "/demo#1234/general", 2);
        await sleep(20);
        expect(sends).toHaveLength(0);

        held.setHold(true);
        await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
        await held.started;

        await vi.waitFor(() => expect(sends).toHaveLength(1));
        await sessions[0]!.fire("agent_event", {
          type: "turn_started",
          turnId: "daemon-test-turn-2",
          commandIds: [sends[0]!.id],
        });
        await vi.waitFor(() => expect(bot1Activity().filter((f) => f.state === "running")).toHaveLength(2));

        held.setHold(false);
        held.release();
        await drainEventTasks();
        expect(bot1Activity().at(-1)?.state).toBe("running");
      });
    } finally {
      held.release();
    }
  });

  it("joins an accepted resync root through its usage-window read after stop", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    await withContract({}, "agy", async (ctx) => {
      ctx.wake();
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(1));
      await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      const held = holdUsageWindow();
      ctx.ws.emit("open");
      await held.started;
      const shutdown = ctx.daemon.stop();
      const settled = trackSettled(shutdown);
      await ctx.sessions[0]!.closed;
      await drainEventTasks();
      expect(settled()).toBe(false);
      expect(held.spy).toHaveBeenCalledOnce();
      const framesAtStop = ctx.ws.sent.length;
      held.release();
      await shutdown;
      const reads = held.spy.mock.calls.length;
      await resync.mock.calls[0]![0]().activities;
      await drainEventTasks();
      expect(held.spy).toHaveBeenCalledTimes(reads);
      expect(ctx.ws.sent).toHaveLength(framesAtStop);
    });
  });

  it("settles all accepted resync reads and fails open when one usage-window read fails", async () => {
    const resync = vi.spyOn(WsControlChannel.prototype, "onResync");
    const held = holdUsageWindow({ initialHold: false, failFirst: true });
    await withContract({}, "agy", async (ctx) => {
      ctx.wake();
      ctx.wake("bot_2");
      await vi.waitFor(() => expect(ctx.sessions).toHaveLength(2));
      await ctx.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await ctx.sessions[1]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      held.setHold(true);
      const root = resync.mock.calls[0]![0]().activities as Promise<unknown>;
      await held.started;
      const shutdown = ctx.daemon.stop();
      const settled = trackSettled(shutdown);
      await Promise.all(ctx.sessions.map((session) => session.closed));
      await drainEventTasks();
      expect(settled()).toBe(false);
      held.release();
      await expect(root).resolves.toEqual([]);
      await shutdown;
      expect(held.getReads()).toBe(2);
    });
  });

  it("rejects a router wake that resumes enrollment after shutdown without spawning", async () => {
    await withContract({}, "agy", async (ctx) => {
      const enrolling = makeGate();
      const enroll = makeGate();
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
});

describe("createDaemon — opt-in raw runtime trace (P0-1)", () => {
  const expectSecureMode = (path: string) => {
    if (process.platform === "win32") return;
    expect(statSync(path).mode & 0o777).toBe(0o600);
  };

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
    const dir = makeTempWorkdir("runtime-raw-trace-");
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
    const dir = makeTempWorkdir("runtime-raw-trace-");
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
    const dir = makeTempWorkdir("runtime-raw-trace-");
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
    const dir = makeTempWorkdir("runtime-raw-trace-");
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
    let spawnedPrompt = "";
    await withDaemon({
      machineKey: "cmk_wake_prompt",
      fetch: { runnerKey: "rk_1", fallback: { bots: [] } },
      sessionOpts: { onStart: ({ text }) => { spawnedPrompt = text; } },
      openDelayMs: 20,
    }, async ({ addBot, wake }) => {
      addBot("bot_1", "Bot One", "4821");
      wake("bot_1", "l1", 1);
      await sleep(20);
      expect(spawnedPrompt).toContain("You have unread messages.");
      expect(spawnedPrompt).toContain(
        "Use `alook inbox pull` to read your messages. "
        + "If any message addresses you, pause your current work immediately to reply/ack and help first, then resume.",
      );
      expect(spawnedPrompt).not.toContain("/demo#1234/general");
      expect(spawnedPrompt).not.toContain("message send");
    });
  });

  it.skipIf(process.platform === "win32")(
    "steers working unread through built-in agy ACP and retains coverage until inbox ack",
    async () => {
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
        existsSync(requestsFile)
          ? readFileSync(requestsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
          : [];
      const prompts = () => requests().filter((request) => request.method === "session/prompt");
      const channel = "/demo#1234/general";
      const pullSettled = vi.spyOn(WsControlChannel.prototype, "recordPullSettled");
      let pid: number | undefined;
      await withDaemon({
        machineKey: "cmk_agy_coverage",
        runtimeReport: [{ id: "agy" }],
        driverFor: () => ({ id: "agy" } as Driver),
        providerQuotaReader: async () => null,
        workingDirectoryBase,
        agentCliPath: process.execPath,
        fetch: {
          runnerKey: "rk_agy_coverage",
          fallback: { bots: [{ id: "bot_agy", name: "AGY", discriminator: "0001" }] },
        },
      }, async ({ frames, addBot, wake }) => {
        const acked = (seq: number) => frames().some((frame) =>
          frame.type === "agent_wake_ack" && frame.launchId === `agy_${seq}` && frame.status === "ok");
        addBot("bot_agy", "AGY", "0001");
        wake("bot_agy", "agy_1", 1, { runtime: "agy" });
        await vi.waitFor(() => expect(prompts()).toHaveLength(1), { timeout: 5000 });
        pid = requests().find((request) => request.pid)?.pid;
        await vi.waitFor(() => expect(acked(1)).toBe(true));
        await vi.waitFor(() => expect(
          frames().some((frame) => frame.type === "agent_activity" && frame.state === "running"),
        ).toBe(true));
        expect(pullSettled).not.toHaveBeenCalled();
        observeInboxPull("bot_agy", channel, 1);
        expect(pullSettled).toHaveBeenCalledTimes(1);
        for (let seq = 2; seq <= 6; seq++) wake("bot_agy", `agy_${seq}`, seq, { runtime: "agy" });
        await vi.waitFor(() => expect(acked(6)).toBe(true));
        await vi.waitFor(() => expect(prompts()).toHaveLength(2));
        expect(existsSync(finishFile)).toBe(false);
        const pull6 = credentialProxyHarness.onInboxPullStart?.("bot_agy");
        credentialProxyHarness.onInboxPullResponse?.("bot_agy", [{ channel, seq: "#6" }], pull6);
        expect(pullSettled).toHaveBeenCalledTimes(1);
        observeInboxPull("bot_agy", channel, 6, pull6);
        wake("bot_agy", "agy_7", 7, { runtime: "agy" });
        const pull7 = credentialProxyHarness.onInboxPullStart?.("bot_agy");
        wake("bot_agy", "agy_8", 8, { runtime: "agy" });
        await vi.waitFor(() => expect(acked(8)).toBe(true));
        await vi.waitFor(() => expect(prompts()).toHaveLength(3));
        observeInboxPull("bot_agy", channel, 7, pull7);
        await vi.waitFor(() => expect(prompts()).toHaveLength(4));
        observeInboxPull("bot_agy", channel, 8);
        expect(prompts().map((request) => request.params?.sessionId)).toEqual(Array(4).fill("native-coverage"));
        expect(requests().filter((request) => request.method === "session/new")).toHaveLength(1);
        writeFileSync(finishFile, "done");
        await vi.waitFor(() => expect(frames().some((frame) =>
          frame.type === "agent_activity" && frame.agentId === "bot_agy" && frame.state === "idle")).toBe(true));
      });
      expect(pid).toEqual(expect.any(Number));
      expect(() => process.kill(pid!, 0)).toThrow();
    },
  );

  it("keeps every working unread covered while coalescing wake bursts into one real session delivery", async () => {
    const channel = "/demo#1234/general";
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string; sequence?: number }> = [];
    await withDaemon({
      machineKey: "cmk_working_coverage",
      workdir: ["working-unread-coverage-", "bot_working"],
      fetch: { runnerKey: "rk_working_coverage", fallback: { bots: [] } },
      sessionOpts: { onStart: (input) => starts.push(input), onSend: (input) => sends.push(input) },
      openDelayMs: 20,
    }, async ({ frames, addBot, wake }) => {
      const wakeAcked = (seq: number) => frames().some(
        (frame) => frame.type === "agent_wake_ack" && frame.launchId === `launch_${seq}` && frame.status === "ok",
      );
      addBot("bot_working", "Working Bot", "0001");
      wake("bot_working", "launch_1", 1);
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      await vi.waitFor(() => expect(wakeAcked(1)).toBe(true));
      observeInboxPull("bot_working", channel, 1);

      for (let seq = 2; seq <= 6; seq++) wake("bot_working", `launch_${seq}`, seq);
      await vi.waitFor(() => expect(wakeAcked(6)).toBe(true));
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({ sequence: 2 });

      observeInboxPull("bot_working", channel, 6);
      await drainEventTasks();
      expect(sends).toHaveLength(1);

      wake("bot_working", "launch_7", 7);
      const pull7 = credentialProxyHarness.onInboxPullStart?.("bot_working");
      wake("bot_working", "launch_8", 8);
      await vi.waitFor(() => expect(wakeAcked(8)).toBe(true));
      expect(sends).toHaveLength(2);
      expect(sends[1]).toMatchObject({ sequence: 7 });

      observeInboxPull("bot_working", channel, 7, pull7);
      await vi.waitFor(() => expect(sends).toHaveLength(3));
      expect(sends[2]).toMatchObject({ sequence: 8 });
    });
  });

  it("re-injects partial multi-channel coverage with a fresh driver command id while the session stays active", async () => {
    const enrollGate = makeGate();
    let enrollStarted = false;
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string; sequence?: number }> = [];
    let stopCount = 0;
    try {
      await withDaemon({
        machineKey: "cmk_unobserved_replay",
        workdir: ["unobserved-wake-replay-", "bot_replay"],
        openDelayMs: 20,
        fetch: {
          routes: [["/enroll-agent", async () => {
            enrollStarted = true;
            await enrollGate.promise;
            return { runnerKey: "rk_unobserved_replay" };
          }]],
          fallback: { bots: [] },
        },
        sessionOpts: {
          onStart: (input) => starts.push(input),
          onSend: (input) => sends.push(input),
          onStop: () => { stopCount += 1; },
          enforceCommandIdempotency: true,
        },
      }, async ({ frames, addBot, wake }) => {
        const wakeAcked = (launchId: string) => frames().some(
          (frame) => frame.type === "agent_wake_ack" && frame.launchId === launchId && frame.status === "ok",
        );
        addBot("bot_replay", "Replay Bot", "0001");
        wake("bot_replay", "root", 1, { channel: "/demo#1234/root" });
        await vi.waitFor(() => expect(enrollStarted).toBe(true));

        const pullRoot = credentialProxyHarness.onInboxPullStart?.("bot_replay");
        wake("bot_replay", "c1", 2, { channel: "/demo#1234/c1" });
        credentialProxyHarness.onInboxPullStart?.("bot_replay");
        wake("bot_replay", "c2", 7, { channel: "/demo#1234/c2" });
        await vi.waitFor(() => expect(wakeAcked("c1")).toBe(true));
        await vi.waitFor(() => expect(wakeAcked("c2")).toBe(true));
        enrollGate.resolve();

        await vi.waitFor(() => expect(starts).toHaveLength(1));
        await vi.waitFor(() => expect(wakeAcked("root")).toBe(true));
        observeInboxPull("bot_replay", "/demo#1234/root", 1, pullRoot);
        await vi.waitFor(() => expect(sends).toHaveLength(1));

        const pullMid = credentialProxyHarness.onInboxPullStart?.("bot_replay");
        wake("bot_replay", "c2_replay", 8, { channel: "/demo#1234/c2" });
        await sleep(2);
        observeInboxPull("bot_replay", "/demo#1234/c1", 2, pullMid);
        await vi.waitFor(() => expect(sends).toHaveLength(2));

        expect(starts[0]!.id).toContain(":admission:1");
        expect(sends[0]!.id).toContain(":admission:2");
        expect(sends[1]!.id).toContain(":admission:3");
        expect(sends[0]).toMatchObject({ sequence: 7 });
        expect(sends[1]).toMatchObject({ sequence: 8 });
        expect(sends[1]!.id).not.toBe(sends[0]!.id);
        expect(sends[1]!.text).not.toBe(sends[0]!.text);
        expect(stopCount).toBe(0);
      });
    } finally {
      enrollGate.resolve();
    }
  });

  it("uses only the immutable pull-start owner when the active turn changes before response", async () => {
    await withDaemon({
      machineKey: "cmk_pull_owner",
      workdir: ["timeline-pull-owner-", "bot_1"],
      fetch: { runnerKey: "rk_pull_owner", fallback: { bots: [] } },
      captureSessions: true,
      autoOpen: false,
    }, async ({ ws, sessions, addBot, wake }) => {
      const ownerlessToken = credentialProxyHarness.onInboxPullStart?.("bot_1");
      ws.emit("open");
      addBot("bot_1", "Bot One", "0001");
      wake("bot_1", "launch_1", 1);
      await vi.waitFor(() => expect(sessions[0]).toBeDefined());
      await vi.waitFor(() => {
        const token = credentialProxyHarness.onInboxPullStart?.("bot_1") as { owner?: unknown } | undefined;
        expect(token?.owner).toMatchObject({ sessionInstanceId: "daemon-test", rootTurnId: "daemon-test-turn" });
      });
      const ownedToken = credentialProxyHarness.onInboxPullStart?.("bot_1");
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

      credentialProxyHarness.onInboxPullResponse?.(
        "bot_1",
        observedMsg("#1", "late owned", "/demo#1234/general", "2026-08-24T12:00:00Z"),
        ownedToken,
      );
      credentialProxyHarness.onInboxPullResponse?.(
        "bot_1",
        observedMsg("#2", "late ownerless", "/demo#1234/general", "2026-08-24T12:00:00Z"),
        ownerlessToken,
      );

      expect(timelineRecorderHarness.pulls).toHaveLength(2);
      expect(timelineRecorderHarness.pulls[0]!.owner).toMatchObject({
        sessionInstanceId: "daemon-test",
        rootTurnId: "daemon-test-turn",
        barrierGeneration: 0,
      });
      expect(timelineRecorderHarness.pulls[1]!.owner).toBeNull();
    });
  });

  it("retries a later wake after handshake_timeout instead of globally disabling the runtime", async () => {
    const spawn = vi.fn();
    await withDaemon({
      machineKey: "cmk_handshake_retry",
      backend: "cursor",
      handshakeTimeoutMs: 10,
      openDelayMs: 20,
      fetch: { runnerKey: "rk_retry", fallback: { bots: [] } },
      sessionFactory: () => {
        spawn();
        return daemonFakeSession({ establish: false });
      },
    }, async ({ logger, addBot, wake }) => {
      addBot("bot_retry", "Retry Bot", "0001");
      wake("bot_retry", "launch_1", 1);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(logger.calls.warn.some(
        ([, message, detail]) =>
          message === "spawn failed" && (detail[0] as { reason?: string })?.reason === "handshake_timeout",
      )).toBe(true));

      wake("bot_retry", "launch_2", 2);
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
      expect(logger.calls.warn.some(([, message]) => message === "runtime marked unhealthy")).toBe(false);
      expect(logger.calls.info.some(
        ([, message, detail]) =>
          message === "agent:wake ack"
          && (detail[0] as { status?: string; "error.code"?: string })?.["error.code"] === "bot_runtime_missing",
      )).toBe(false);
    });
  });

  it("threads the shared logger into WsControlChannel/AgentRouter/AgentProcessManager, and logs bot:removed + a successful wake through the manager", async () => {
    await withDaemon({
      machineKey: "cmk_log",
      fetch: { runnerKey: "rk_1", fallback: { bots: [] } },
      sessionFactory: daemonSessionFactory(),
    }, async ({ logger, addBot, wake, removeBot }) => {
      expect(logger.calls.info.some(([tag, m]) => tag.includes("ws") && m === "control channel open")).toBe(true);
      addBot("bot_1", "Bot One", "4821");
      expect(logger.calls.debug.some(([, m]) => m === "bot:added")).toBe(true);
      wake("bot_1", "l1", 1);
      await sleep(20);
      expect(logger.calls.info.some(([tag, m]) => tag.includes("router") && m === "agent:wake received")).toBe(true);
      expect(logger.calls.info.some(([tag, m]) => tag.includes("manager") && m === "spawning agent")).toBe(true);
      removeBot("bot_1");
      expect(logger.calls.debug.some(([, m]) => m === "bot:removed")).toBe(true);
    });
  });

  it("baseContextFor builds config.agentHandle from the botsById cache's name+discriminator, and bot:updated refreshes it", async () => {
    const seenConfigs: Array<{ agentName?: string; agentHandle?: string }> = [];
    await withDaemon({
      machineKey: "cmk_handle",
      openDelayMs: 20,
      fetch: { runnerKey: "rk_1", fallback: { bots: [] } },
      sessionFactory: ({ ctx }) => {
        seenConfigs.push(ctx.config);
        return daemonFakeSession();
      },
    }, async ({ addBot, send, wake }) => {
      addBot("bot_1", "Bot One", "4821");
      wake("bot_1", "l1", 1);
      await sleep(20);
      expect(seenConfigs).toContainEqual(
        expect.objectContaining({ agentName: "Bot One", agentHandle: "@Bot One#4821" }),
      );

      addBot("bot_2", "Wrong Name", "0000");
      send({ type: "bot:updated", botId: "bot_2", name: "Bot Two", discriminator: "1111" });
      wake("bot_2", "l2", 2);
      await sleep(20);
      expect(seenConfigs).toContainEqual(
        expect.objectContaining({ agentName: "Bot Two", agentHandle: "@Bot Two#1111" }),
      );
    });
  });

  it("logs cold-start warmup success with the bot count", async () => {
    await withDaemon({
      machineKey: "cmk_warmup_ok",
      minimal: true,
      openDelayMs: 20,
      fetch: { fallback: { bots: [{ id: "b1", name: "n" }] } },
    }, async ({ logger }) => {
      expect(logger.calls.info.some(
        ([, m, d]) => m === "cold-start bot-cache warmup succeeded" && (d[0] as any).bots === 1,
      )).toBe(true);
    });
  });

  it("replays the same durable idle-reset completion after daemon reconstruction", async () => {
    const base = makeTempWorkdir("daemon-audit-outbox-", "bot_1");
    const completion = { eventId: "bae_process_rebuild", occurredAt: "2026-08-25T12:00:00.000Z" };
    const timelineDirFor = (agentId: string) => join(base, agentId, ".context_timeline");
    const recorder = createTimelineRecorder({ timelineDirFor });
    expect(recorder.forgetSession("bot_1", "reset_session", "sess-old", completion)).toBe(true);
    stubDaemonFetch({ fallback: { bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] } });

    const runDaemon = () => ({
      machineKey: "cmk_outbox",
      minimal: true,
      workingDirectoryBase: base,
      openDelayMs: 20,
    });

    let firstFrame: unknown;
    await withDaemon(runDaemon(), async ({ frames }) => {
      firstFrame = frames().find((frame) => frame.type === "bot_audit_event");
      expect(firstFrame).toMatchObject({ ...completion, agentId: "bot_1" });
    });
    await withDaemon(runDaemon(), async ({ frames, send }) => {
      const replay = frames().find((frame) => frame.type === "bot_audit_event");
      expect(replay).toEqual(firstFrame);
      send({ type: "bot_audit_event_ack", eventId: completion.eventId });
      expect(createTimelineRecorder({ timelineDirFor }).pendingIdleResetEvents("bot_1")).toEqual([]);
    });
  });

  it("logs enrollAgent's failure branch (bot known, enroll HTTP call fails)", async () => {
    await withDaemon({
      machineKey: "cmk_enroll_fail",
      fetch: {
        routes: [["/enroll-agent", Response.json({ error: "server exploded" }, { status: 500 })]],
        fallback: { bots: [] },
      },
    }, async ({ logger, send, wake }) => {
      send({ type: "bot:added", botId: "bot_1", name: "Bot One" });
      wake("bot_1", "l1", 1);
      await sleep(20);
      expect(logger.calls.warn.some(
        ([, m, d]) => m === "agent enroll failed" && (d[0] as any).agentId === "bot_1",
      )).toBe(true);
    });
  });

  it("preserves status and bounded text when enroll-agent returns a non-JSON error", async () => {
    await withDaemon({
      machineKey: "cmk_enroll_text_error",
      fetch: {
        routes: [["/enroll-agent", new Response("upstream overloaded", { status: 503 })]],
        fallback: { bots: [] },
      },
    }, async ({ logger, send, wake }) => {
      send({ type: "bot:added", botId: "bot_text", name: "Bot Text" });
      wake("bot_text", "l_text", 1);
      await vi.waitFor(() => {
        expect(logger.calls.warn.some(([, m, d]) => {
          const err = String((d[0] as any).err);
          return m === "agent enroll failed" && err.includes("503") && err.includes("upstream overloaded");
        })).toBe(true);
      }, { timeout: 3_000 });
    });
  });

  it("calls resync-wakes with the machine key bearer on open and logs the attempted count", async () => {
    await withDaemon({
      machineKey: "cmk_resync",
      minimal: true,
      openDelayMs: 20,
      fetch: {
        routes: [["/resync-wakes", (_url, init) => {
          expect((init?.headers as Record<string, string>).authorization).toBe("Bearer cmk_resync");
          return { attempted: 2 };
        }]],
        fallback: { bots: [] },
      },
    }, async ({ logger }) => {
      expect(logger.calls.info.some(
        ([, m, d]) => m === "wake resync completed" && (d[0] as any).attempted === 2,
      )).toBe(true);
    });
  });

  it("logs (never throws) when resync-wakes fails", async () => {
    await withDaemon({
      machineKey: "cmk_resync_fail",
      minimal: true,
      openDelayMs: 20,
      fetch: {
        routes: [["/resync-wakes", new Response("boom", { status: 500 })]],
        fallback: { bots: [] },
      },
    }, async ({ logger }) => {
      expect(logger.calls.warn.some(([, m]) => m === "wake resync failed")).toBe(true);
    });
  });
});

describe("createDaemon — level-triggered activity heartbeat (2b: live-connection self-heal)", () => {
  it(
    "re-asserts a running agent's current activity every heartbeat with NO intervening transition"
    + " — recovery path for a dropped frame on a live socket",
    () => withFakeTimers(async () => {
      const setIntervalCalls: Array<Parameters<typeof setInterval>> = [];
      const fakeSetInterval = globalThis.setInterval;
      globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
        setIntervalCalls.push(args);
        return fakeSetInterval(...args);
      }) as typeof setInterval;
      let commandId: string | undefined;
      try {
        await withDaemon({
          machineKey: "cmk_hb",
          workdir: ["daemon-heartbeat-", "bot_1"],
          driverFor: persistentDirectDriver,
          tickIntervalMs: 1_000_000,
          fetch: { runnerKey: "rk_1", fallback: { bots: [] } },
          sessionOpts: { establish: false, emitTurnStarted: false, onStart: (input) => { commandId = input.id; } },
        }, async ({ ws, sessions, frames, addBot, wake }) => {
          addBot("bot_1", "Bot One", "4821");
          wake("bot_1", "l1", 1);
          const activityFrames = () => frames().filter((f) => f.type === "agent_activity");

          await vi.advanceTimersByTimeAsync(50);
          expect(sessions).toHaveLength(1);
          expect(commandId).toBeTypeOf("string");
          const idleFrame = ws.waitForFrame((frame) =>
            frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "idle",
          );
          await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
          await expect(idleFrame).resolves.toMatchObject({ type: "agent_activity", agentId: "bot_1", state: "idle" });

          const runningFrame = ws.waitForFrame((frame) =>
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

          const heartbeatCalls = setIntervalCalls.filter(([, delay]) => delay === 30_000);
          expect(heartbeatCalls.length).toBeGreaterThan(0);
          const heartbeatInstallCount = heartbeatCalls.length;
          const heartbeat = heartbeatCalls.at(-1)![0];
          expect(heartbeat).toBeTypeOf("function");
          if (typeof heartbeat !== "function") throw new Error("heartbeat callback was not installed");
          const heartbeatFrame = ws.waitForFrame((frame) =>
            frame.type === "agent_activity" && frame.agentId === "bot_1" && frame.state === "running",
          );
          heartbeat();
          await heartbeatFrame;
          const after = activityFrames();
          expect(setIntervalCalls.filter(([, delay]) => delay === 30_000)).toHaveLength(heartbeatInstallCount);
          expect(after).toHaveLength(beforeCount + 1);
          expect(after.at(-1)).toMatchObject({ type: "agent_activity", agentId: "bot_1", state: "running" });
          expect(frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
        });
      } finally {
        globalThis.setInterval = fakeSetInterval;
      }
    }),
  );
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
    let bound = true;
    let inventoryFailure = false;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (inventoryFailure) throw new Error("inventory unavailable");
      const url = new URL(String(input));
      return Response.json({
        bots: bound && url.searchParams.get("includeInactive") === "true"
          ? [{ id: "inactive", name: "Inactive", discriminator: "0001" }]
          : [],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sessionFactory = vi.fn();
    const routerEntry = spyOnRouterCommandEntry();
    await withDaemon({
      machineKey: "synthetic-pii-machine",
      workdir: "daemon-inactive-pii-",
      minimal: true,
      sessionFactory,
    }, async ({ root, logger, frames, send }) => {
      const manage = async (
        requestId: string,
        operation: import("@alook/shared").PiiOperation = { action: "list" },
      ) => {
        send({ type: "pii:manage", botId: "inactive", requestId, operation });
        let response:
          | { result: { status: string; code?: string; output?: string; snapshot?: { plugins: unknown[] } } }
          | undefined;
        await vi.waitFor(() => {
          response = frames().find((frame) => frame.type === "pii_result" && frame.requestId === requestId);
          expect(response).toBeDefined();
        });
        return response!.result;
      };
      const listed = await manage("before-unbind");
      expect(listed.status).toBe("complete");
      expect(listed.snapshot?.plugins).toHaveLength(5);
      expect(await credentialProxyHarness.pii!.local("inactive", { action: "list" })).toMatchObject({
        revision: 0,
        plugins: expect.any(Array),
      });
      expect(await credentialProxyHarness.pii!.filterWithResult("inactive", "person@company.cn")).toEqual({
        text: "person@company.cn",
        triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
      });
      const configFile = join(root, "inactive", "pii", "pipelines.json");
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
    });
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
  async function withCommitDaemon(
    opts: { machineKey: string; workdir: string; initialMemory?: string },
    fn: (
      ctx: DaemonHarness & { memPath: string; wakeBot: (launchId: string, latestSeq: number) => void },
    ) => Promise<void>,
  ) {
    let memPath = "";
    await withDaemon({
      machineKey: opts.machineKey,
      workdir: [opts.workdir, "bot_1"],
      seedDir: opts.initialMemory
        ? (root) => {
            memPath = join(root, "bot_1", "memory.md");
            writeFileSync(memPath, opts.initialMemory!, "utf8");
          }
        : undefined,
      fetch: { runnerKey: "runner_test", bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] },
      providerQuotaReader: async () => null,
      captureSessions: true,
    }, (ctx) => fn({
      ...ctx,
      memPath: memPath || join(ctx.root, "bot_1", "memory.md"),
      wakeBot: (launchId, latestSeq) => ctx.wake("bot_1", launchId, latestSeq),
    }));
  }

  it("records commit without resetting, then records a separate reset and wakes only on new work", async () => {
    await withCommitDaemon({ machineKey: "cmk_commit", workdir: "daemon-memory-commit-" }, async ({
      sessions,
      root,
      frames,
      wakeBot: wake,
    }) => {
      wake("launch_1", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      wake("later-wake-same-process", 2);
      await vi.waitFor(() => expect(frames().some(
        (f) => f.type === "agent_wake_ack" && f.launchId === "later-wake-same-process",
      )).toBe(true));
      expect(sessions).toHaveLength(1);
      const commit = credentialProxyHarness.onMemoryCommit!;
      expect(() => commit({ agentId: "bot_1", launchId: "old" }, { log: "I reviewed.", reset: false }))
        .toThrow("no longer current");
      const pullToken = () =>
        (credentialProxyHarness.onInboxPullStart!("bot_1") as { pullToken: { epoch: number; dirtyVersion: number } })
          .pullToken;
      const oldPull = credentialProxyHarness.onInboxPullStart!("bot_1");
      const oldGeneration = (oldPull as { pullToken: { epoch: number } }).pullToken.epoch;
      credentialProxyHarness.onInboxPullSettled!("bot_1", oldPull, {
        hasMore: false,
        emptyPull: false,
        drained: true,
      });
      const onlyCommit = commit(
        { agentId: "bot_1", launchId: "launch_1" },
        { log: "I reviewed the first source.", reset: false },
      );
      expect(onlyCommit.resetSession).toBeUndefined();
      expect(pullToken().epoch).toBe(oldGeneration);
      const timelineDir = join(root, "bot_1", ".context_timeline");
      expect(readRecentEntries(timelineDir).filter((e) => e.system).map((e) => e.system?.type)).toEqual(["commit"]);
      const withReset = commit(
        { agentId: "bot_1", launchId: "launch_1" },
        { log: "I completed the review.", reset: true },
      );
      await withReset.resetSession!();
      expect(pullToken().epoch).toBe(oldGeneration + 1);
      expect(readRecentEntries(timelineDir).filter((e) => e.system).map((e) => e.system?.type)).toEqual([
        "commit",
        "commit",
        "reset_session",
      ]);
      expect(sessions).toHaveLength(1);
      await expect(withReset.resetSession!()).rejects.toThrow("replaced");
      wake("launch_3", 3);
      await vi.waitFor(() => expect(sessions).toHaveLength(2));
    });
  });

  it("flushes memory_updated before alook commit --reset tears down the session and clears stale baseline", async () => {
    await withCommitDaemon({
      machineKey: "cmk_commit_diff",
      workdir: "daemon-memory-commit-diff-",
      initialMemory: "## Rules\n\n- Initial rule\n",
    }, async ({ sessions, memPath, frames, wakeBot: wake }) => {
      wake("launch_1", 1);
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

      const memoryFrames = frames().filter((f) => f.type === "bot_audit_event" && f.event?.kind === "memory_updated");
      expect(memoryFrames).toHaveLength(1);
      expect(memoryFrames[0]?.event?.payload?.addedLines).toBe(1);
    });
  });

  it("checkpoints memory_updated mid-turn on proxy message send without duplicating at turn_completed", async () => {
    await withCommitDaemon({
      machineKey: "cmk_send_cp",
      workdir: "daemon-memory-send-checkpoint-",
      initialMemory: "## Rules\n\n- Initial rule\n",
    }, async ({ sessions, memPath, frames, wakeBot: wake }) => {
      wake("launch_1", 1);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      const pull = credentialProxyHarness.onInboxPullStart!("bot_1");
      credentialProxyHarness.onInboxPullSettled!("bot_1", pull, { hasMore: false, emptyPull: false, drained: true });
      await sessions[0]!.fire("agent_event", { type: "turn_started", turnId: "t1", commandIds: [] });

      writeFileSync(memPath, "## Rules\n\n- Initial rule\n- Saved mid-turn before reply\n", "utf8");
      credentialProxyHarness.onProxyRequest!("bot_1", "POST", "/v1/messages", undefined, "send");

      const readMemFrames = () => frames().filter(
        (f) => f.type === "bot_audit_event" && f.event?.kind === "memory_updated",
      );
      await vi.waitFor(() => expect(readMemFrames()).toHaveLength(1));
      expect(readMemFrames()[0]?.event?.payload?.addedLines).toBe(1);

      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "t1",
        commandIds: [],
        result: { outcome: "completed" },
      });
      await sleep(20);
      expect(readMemFrames()).toHaveLength(1);
    });
  });
});

describe("WeChat IM cold-start registration parity with Alook agent:wake", () => {
  it("registers bot with its real runtime/model/revision on cold WeChat inbound so subsequent Alook wakes never hit Conflicting runtime config", async () => {
    let pollCount = 0;
    const receivedInputs: string[] = [];
    const seenDriverRuntimes: string[] = [];
    await withDaemon({
      machineKey: "cmk_wx_parity",
      workdir: ["daemon-wx-wake-parity-", "bot_wx"],
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, cfg) => {
        if (!cfg) throw new Error("expected runtime config");
        seenDriverRuntimes.push(cfg.runtime);
        return fullFakeDriver(cfg.runtime);
      },
      sessionOpts: {
        onStart: (input) => { receivedInputs.push(input.text); },
        onSend: (input) => { receivedInputs.push(input.text); },
      },
      providerQuotaReader: async () => null,
      fetch: {
        runnerKey: "runner_wx",
        bots: [botMeta("bot_wx", {
          name: "WxBot",
          discriminator: "1234",
          modelName: "gpt-5.4",
          reasoningEffort: "high",
          runtimeConfigRevision: 0,
        })],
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
            await sleep(80);
            return { ret: 0, get_updates_buf: "buf_1", msgs: [] };
          }],
        ],
      },
    }, async ({ sessions, frames, send }) => {
      send({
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
      });
      send({
        type: "im:qr_start",
        requestId: "req_p1",
        botId: "bot_wx",
        triggerId: "bwh_wx_1",
        provider: "wechat",
      });

      await vi.waitFor(() => {
        expect(sessions).toHaveLength(1);
        expect(receivedInputs.some((m) => m.includes("hello from wechat"))).toBe(true);
      }, { timeout: 3000 });
      expect(seenDriverRuntimes).toEqual(["codex"]);

      send({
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
      });

      await vi.waitFor(() => {
        const ack = frames().find(
          (frame) => frame.type === "agent_wake_ack" && frame.launchId === "alook_wake_after_wx",
        );
        expect(ack).toBeDefined();
        expect(ack.status).toBe("ok");
      }, { timeout: 3000 });
    });
  });

  it("stops Gmail/WeChat connectors and purges plaintext credential dirs on bot:removed with reason deleted", async () => {
    const fsmTraceDir = makeTempWorkdir("daemon-im-purge-state-");
    let pollCalls = 0;

    const wxDir = join(fsmTraceDir, "bot_purge", "im");
    const gmDir = join(fsmTraceDir, "email", "bot_purge", "bwh_gm_purge");
    mkdirSync(wxDir, { recursive: true });
    mkdirSync(gmDir, { recursive: true });
    writeFileSync(join(wxDir, "wechat-bwh_wx_purge.json"), JSON.stringify({
      version: 1,
      accountId: "wx_bot@im.bot",
      ownerUserId: "gus_wx",
      token: "wx_secret_token",
      baseUrl: "https://ilinkai.weixin.qq.com",
      cursor: "",
      replyRefs: {},
    }));
    writeFileSync(join(gmDir, "credentials.json"), JSON.stringify({
      accountEmail: "owner@example.test",
      appPassword: "abcd efgh ijkl mnop",
      updatedAt: new Date().toISOString(),
    }));

    await withDaemon({
      machineKey: "cmk_im_purge",
      workdir: ["daemon-im-purge-work-", "bot_purge"],
      backend: "mock",
      sessionFactory: daemonSessionFactory(),
      providerQuotaReader: async () => null,
      fsmTraceDir,
      fetch: {
        passthroughProxyUrl: "",
        bots: [botMeta("bot_purge", { name: "PurgeBot", discriminator: "1111", runtime: "mock" })],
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
        routes: [["/ilink/bot/getupdates", async () => {
          pollCalls += 1;
          await sleep(40);
          return { ret: 0, get_updates_buf: "buf_p", msgs: [] };
        }]],
      },
    }, async ({ removeBot }) => {
      await vi.waitFor(() => expect(pollCalls).toBeGreaterThanOrEqual(1), { timeout: 3000 });
      removeBot("bot_purge", "deleted");
      await vi.waitFor(() => {
        expect(existsSync(join(fsmTraceDir, "email", "bot_purge"))).toBe(false);
        expect(existsSync(join(fsmTraceDir, "bot_purge", "im"))).toBe(false);
      }, { timeout: 2000 });

      const callsAtRemoval = pollCalls;
      await sleep(120);
      expect(pollCalls).toBeLessThanOrEqual(callsAtRemoval + 1);
    });
  });
});

describe("Track 2B unified read-only pre-pull & per-bot --ack beacon", () => {
  const emptyPullResponse = (ackApplied: unknown = []) => ({
    json: { messages: [], hasMore: false, markedCount: 0, ackApplied, ackFailed: [] },
  });
  const singlePull = (
    channel: string,
    channelId: string,
    seq: number,
    text: string,
    time = "2026-12-10T10:00:00Z",
  ) => ({
    messages: observedMsg(`#${seq}`, text, channel, time),
    hasMore: false,
    markedCount: 0,
    ackCursors: [{ channel, channelId, seq }],
  });

  async function withJitBeaconHarness(
    opts: {
      id: string;
      botName?: string;
      discriminator?: string;
      upstreamHandler?: Parameters<typeof startJsonUpstream>[0];
      pullRoute: FetchRouteHandler;
      extraRoutes?: Array<[string, FetchRouteHandler]>;
      fallback?: Record<string, unknown>;
      batch?: Parameters<typeof createBatchPreparedSessionFactory>[0];
      sessionFactory?: SessionFactory;
    },
    fn: (ctx: DaemonHarness & {
      batch: ReturnType<typeof createBatchPreparedSessionFactory> | null;
      realFetch: typeof globalThis.fetch;
      sendWake: (launchId: string, channel: string, latestSeq: number) => void;
      postProxy: (pathname: string, body: Record<string, unknown>, voucher?: string) => Promise<Response>;
    }) => Promise<void>,
  ) {
    const botId = `bot_${opts.id}`;
    const realFetch = globalThis.fetch;
    const upstream = opts.upstreamHandler ? await startJsonUpstream(opts.upstreamHandler) : null;
    const batch = opts.batch ? createBatchPreparedSessionFactory(opts.batch) : null;
    try {
      await withDaemon({
        machineKey: `cmk_${opts.id}`,
        ...(upstream ? { serverUrl: upstream.url } : {}),
        workdir: [`daemon-jit-${opts.id}-`, botId],
        ...(batch
          ? { sessionSupportsBatchPreparation: true, sessionFactory: batch.sessionFactory }
          : { sessionFactory: opts.sessionFactory }),
        providerQuotaReader: async () => null,
        capabilities: ["send", "read"],
        fetch: {
          ...(upstream ? { passthroughProxyUrl: upstream.url, realFetch } : {}),
          bots: [botMeta(botId, { name: opts.botName ?? opts.id, discriminator: opts.discriminator ?? "1234" })],
          runnerKey: `runner_${opts.id}`,
          imTriggers: [],
          routes: [["/api/community/users/me/inbox/pull", opts.pullRoute], ...(opts.extraRoutes ?? [])],
          ...(opts.fallback ? { fallback: opts.fallback } : {}),
        },
      }, (ctx) => fn({
        ...ctx,
        batch,
        realFetch,
        sendWake: (launchId, channel, latestSeq) => ctx.wake(botId, launchId, latestSeq, { channel }),
        postProxy: (pathname, body, voucher) =>
          postProxyJson(realFetch, ctx.daemon.proxyUrl, pathname, voucher ?? batch!.getVoucher(), body),
      }));
    } finally {
      await upstream?.close();
    }
  }

  it("inlines unread messages on cold wake with a 4-char [ack:<id>] beacon (zero background ack) and expands --ack into ackCursors on proxy send", async () => {
    const receivedInputs: string[] = [];
    const sendPayloads: Array<Record<string, unknown>> = [];
    const order: string[] = [];
    let capturedVoucher = "";

    await withJitBeaconHarness({
      id: "jit",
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
        capturedVoucher = mintCtxVoucher(ctx, { launchId: "launch_jit_1" });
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
      id: "edge",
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
      expect(pullCalls).toBe(4);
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
      id: "q",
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

      await batch.completeAndFlush("turn_1");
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

      await batch.completeAndFlush("turn_2");
      await vi.waitFor(() => expect(batch.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(batch.deliveredPrompts[2]).toContain("arrived during pull 1");
      expect(batch.deliveredPrompts[2]).toMatch(/\[ack:[a-z0-9]{4}\]/);

      await sleep(80);
      expect(pullCalls).toBe(2);
      expect(batch.queuedMessages).toHaveLength(0);
    });
  });

  it("preserves external IM and webhook in a mixed queued batch when Alook JIT pull returns empty", async () => {
    let pullCalls = 0;

    await withJitBeaconHarness({
      id: "mix",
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

      await batch.completeAndFlush("turn_1");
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
      id: "steer",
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
      id: "unacc",
      upstreamHandler: ({ url, body }) => {
        if (url === "/api/community/users/me/inbox/pull") {
          seenPullBodies.push(body);
          return emptyPullResponse();
        }
        return null;
      },
      pullRoute: () => {
        pullStep += 1;
        return pullStep === 1
          ? singlePull("/demo#1234/ch-unaccepted", "ch_u", 5, "dropped steer", "2026-12-10T00:00:00Z")
          : singlePull("/demo#1234/ch-accepted", "ch_a", 9, "real delivery", "2026-12-10T00:00:01Z");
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
      id: "trunc",
      discriminator: "0001",
      upstreamHandler: ({ body }) => {
        seenPullBodies.push(body);
        return emptyPullResponse(body.ackCursors ?? []);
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
      id: "rst",
      discriminator: "0001",
      upstreamHandler: ({ body }) => {
        seenPullBodies.push(body);
        return emptyPullResponse(body.ackCursors ?? []);
      },
      pullRoute: () => {
        pullNum += 1;
        return pullNum === 1
          ? singlePull("/demo#1234/ch-pre-reset", "ch_old", 5, "old", "2026-12-10T10:00:00Z")
          : singlePull("/demo#1234/ch-post-reset", "ch_new", 2, "new", "2026-12-10T10:01:00Z");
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
    let activeCommandId = "";
    await withDaemon({
      machineKey: "cmk_rule_a",
      workdir: ["daemon-rule-a-activity-", "bot_a2"],
      driverFor: persistentDirectDriver,
      activityReassertMs: 40,
      tickIntervalMs: 1_000_000,
      sessionOpts: { establish: false, emitTurnStarted: false, onStart: (input) => { activeCommandId = input.id; } },
      fetch: {
        runnerKey: "rk_a2",
        follows: {
          bot_a2: [{ channelId: "ch_followed", channel: "/Alook#5620/followed", markRefs: ["/Alook#5620/followed#1"] }],
        },
        routes: [["/inbox/pull", {
          messages: [{
            msg_ref: "/Alook#5620/unfollowed#9",
            sender: "@gus#1813",
            content: { text: "quick check" },
            time: new Date().toISOString(),
          }],
          hasMore: false,
          markedCount: 1,
          ackCursors: [{ channelId: "ch_unfollowed", channel: "/Alook#5620/unfollowed", seq: 9 }],
        }]],
        fallback: { bots: [] },
      },
    }, async ({ sessions, frames, addBot, wake }) => {
      const botActivity = () => frames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2");
      addBot("bot_a2", "Bot A2", "1234");
      wake("bot_a2", "launch_a2", 9, { channel: "/Alook#5620/unfollowed", channelId: "ch_unfollowed" });

      await vi.waitFor(() => {
        expect(sessions).toHaveLength(1);
        expect(activeCommandId).not.toBe("");
      }, { timeout: 5_000 });
      await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "s_a2" });
      await vi.waitFor(
        () => expect(botActivity().map((f) => f.state).at(-1)).toBe("idle"),
        { timeout: 5_000 },
      );

      const runningBeforeTurn = botActivity().filter((f) => f.state === "running").length;
      await sessions[0]!.fire("agent_event", {
        type: "turn_started",
        turnId: "turn_a2_1",
        commandIds: [activeCommandId],
      });
      await vi.waitFor(() => {
        expect(botActivity().filter((f) => f.state === "running").length)
          .toBeGreaterThanOrEqual(runningBeforeTurn + 2);
      }, { timeout: 5_000 });

      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId: "turn_a2_1",
        commandIds: [activeCommandId],
        result: { outcome: "completed" },
      });
      await vi.waitFor(
        () => expect(botActivity().map((f) => f.state).at(-1)).toBe("idle"),
        { timeout: 5_000 },
      );

      const countAtIdle = botActivity().length;
      await sleep(120);
      expect(botActivity()).toHaveLength(countAtIdle);
      expect(frames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
    });
  });

  it("emits zero typing frames across real proxy mark/send(--ack), isolates sibling bots, and stops reassert timer on daemon.stop()", async () => {
    const realFetch = globalThis.fetch;
    const vouchers = new Map<string, string>();
    const sessionsByBot = new Map<string, DaemonFakeSession>();
    const commandIdByBot = new Map<string, string>();
    const seenUpstreamSendBodies: Array<Record<string, unknown>> = [];
    const seenStartPrompts = new Map<string, string>();

    await withUpstream(({ method, url, body }) => {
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
    }, async (upstream) => {
      await withDaemon({
        machineKey: "cmk_rule_a_proxy",
        serverUrl: upstream.url,
        workdir: ["daemon-rule-a-proxy-", "bot_alpha", "bot_beta"],
        activityReassertMs: 40,
        tickIntervalMs: 1_000_000,
        capabilities: ["send", "read"],
        fetch: {
          passthroughProxyUrl: upstream.url,
          realFetch,
          bots: [
            botMeta("bot_alpha", { name: "Alpha" }),
            botMeta("bot_beta", { name: "Beta", discriminator: "0002" }),
          ],
          runnerKey: "rk_rule_a_proxy",
          follows: {},
          routes: [["/inbox/pull", {
            messages: observedMsg("#9", "ping", "/Alook#5620/alpha", new Date().toISOString()),
            ackCursors: [{ channelId: "ch_alpha", channel: "/Alook#5620/alpha", seq: 9 }],
            hasMore: false,
            markedCount: 0,
          }]],
        },
        sessionFactory: ({ ctx }) => {
          const v = mintCtxVoucher(ctx, { launchId: `launch_${ctx.agentId}` });
          if (v) vouchers.set(ctx.agentId, v);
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
      }, async ({ daemon, frames, wake }) => {
        const botActivity = (agentId: string) => frames().filter(
          (f) => f.type === "agent_activity" && f.agentId === agentId,
        );
        const typingFrames = () => frames().filter(
          (f) => f.type === "agent_typing" || f.type === "agent_typing_stop",
        );

        wake("bot_alpha", "launch_bot_alpha", 9, { channel: "/Alook#5620/alpha", channelId: "ch_alpha" });
        wake("bot_beta", "launch_bot_beta", 2, { channel: "/Alook#5620/beta", channelId: "ch_beta" });

        await vi.waitFor(() => {
          expect(sessionsByBot.size).toBe(2);
          expect(commandIdByBot.has("bot_alpha")).toBe(true);
          expect(commandIdByBot.has("bot_beta")).toBe(true);
        }, { timeout: 5_000 });
        await sessionsByBot.get("bot_alpha")!.fire("runtime_event", { kind: "session_init", sessionId: "s_alpha" });
        await sessionsByBot.get("bot_beta")!.fire("runtime_event", { kind: "session_init", sessionId: "s_beta" });
        const alphaRunningBefore = botActivity("bot_alpha").filter((f) => f.state === "running").length;
        await sessionsByBot.get("bot_alpha")!.fire("agent_event", {
          type: "turn_started",
          turnId: "turn_alpha_1",
          commandIds: [commandIdByBot.get("bot_alpha")!],
        });

        await vi.waitFor(() => {
          expect(botActivity("bot_alpha").filter((f) => f.state === "running").length)
            .toBeGreaterThanOrEqual(alphaRunningBefore + 2);
        }, { timeout: 5_000 });
        expect(botActivity("bot_beta").filter((f) => f.state === "running")).toEqual([]);

        const voucher = vouchers.get("bot_alpha")!;
        const beaconMatch = seenStartPrompts.get("bot_alpha")?.match(/\[ack:([a-z0-9]{4})\]/);
        expect(beaconMatch).not.toBeNull();
        const beaconId = beaconMatch![1]!;
        const markRes = await postProxyJson(
          realFetch,
          daemon.proxyUrl,
          "/api/community/messages/resolve/properties",
          voucher,
          { channel: "/Alook#5620/alpha", seq: 9, property: { type: "mark", value: true } },
          "PUT",
        );
        expect(markRes.status).toBe(200);
        const sendRes = await postProxyJson(
          realFetch,
          daemon.proxyUrl,
          "/api/community/channels/resolve/messages",
          voucher,
          { channel: "/Alook#5620/alpha", content: { text: "working on it" }, ack: beaconId },
        );
        expect(sendRes.status).toBe(200);
        expect(seenUpstreamSendBodies.at(-1)?.ackCursors).toEqual([
          { channelId: "ch_alpha", channel: "/Alook#5620/alpha", seq: 9 },
        ]);
        expect(typingFrames()).toEqual([]);

        await daemon.stop();
        const countAfterStop = botActivity("bot_alpha").length;
        await sleep(140);
        expect(botActivity("bot_alpha")).toHaveLength(countAfterStop);
        expect(typingFrames()).toEqual([]);
      });
    });
  });
});

describe("createDaemon — enrollAgent concurrency", () => {
  async function withEnrollHarness(
    opts: {
      id: string;
      resyncWakes?: Record<string, unknown>;
      seedDir?: (root: string) => void;
      onEnroll: () => Response | Record<string, unknown> | Promise<Response | Record<string, unknown>>;
    },
    fn: (ctx: DaemonHarness & {
      capturedRunnerKeys: string[];
      sendWake: (launchId: string, latestSeq: number) => void;
    }) => Promise<void>,
  ) {
    const botId = `bot_${opts.id}`;
    const capturedRunnerKeys: string[] = [];
    await withDaemon({
      machineKey: `cmk_enroll_${opts.id}`,
      workdir: `daemon-enroll-${opts.id}-`,
      daemonDirMode: "root",
      seedDir: opts.seedDir,
      runtimeReport: [{ id: "codex-cli" }],
      fetch: {
        bots: [botMeta(botId, { runtime: "codex-cli" })],
        follows: {},
        routes: [
          ["/resync-wakes", opts.resyncWakes ?? { attempted: 0, markedBotIds: [] }],
          ["/enroll-agent", opts.onEnroll],
        ],
        fallback: {},
      },
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) capturedRunnerKeys.push(ctx.credentialProxy.runnerKey);
        return daemonFakeSession();
      },
    }, (ctx) => fn({
      ...ctx,
      capturedRunnerKeys,
      sendWake: (launchId, latestSeq) => ctx.wake(botId, launchId, latestSeq, { runtime: "codex-cli" }),
    }));
  }

  it("coalesces concurrent enrollAgent calls on startup so mintAgentRunnerKey never hard-deletes an active session's key", async () => {
    let enrollCount = 0;
    const enrollGate = makeGate();
    await withEnrollHarness({
      id: "race",
      resyncWakes: { attempted: 1, markedBotIds: ["bot_race"] },
      seedDir: (root) => {
        writeFileSync(
          join(root, "interrupted-turns.json"),
          JSON.stringify([{ agentId: "bot_race", sessionId: null, interruptedAt: Date.now() }]),
        );
      },
      onEnroll: async () => {
        enrollCount += 1;
        const issued = `rk_seq_${enrollCount}`;
        await enrollGate.promise;
        return { runnerKey: issued };
      },
    }, async ({ capturedRunnerKeys, sendWake }) => {
      try {
        await vi.waitFor(() => expect(enrollCount).toBe(1));
        sendWake("wake-during-enroll", 12);
        await drainEventTasks();
        expect(enrollCount).toBe(1);
        enrollGate.resolve();
        await vi.waitFor(() => expect(capturedRunnerKeys.length).toBeGreaterThanOrEqual(1));
        expect(new Set(capturedRunnerKeys)).toEqual(new Set(["rk_seq_1"]));
        expect(enrollCount).toBe(1);
      } finally {
        enrollGate.resolve();
      }
    });
  });

  it("clears in-flight enrollAgent state on failure so a subsequent wake retries and succeeds", async () => {
    let enrollCount = 0;
    await withEnrollHarness({
      id: "retry",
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
    const firstGate = makeGate();
    await withEnrollHarness({
      id: "rem",
      onEnroll: async () => {
        enrollCount += 1;
        if (enrollCount === 1) {
          await firstGate.promise;
          return { runnerKey: "rk_stale_before_remove" };
        }
        return { runnerKey: "rk_fresh_after_readd" };
      },
    }, async ({ removeBot, capturedRunnerKeys, sendWake }) => {
      try {
        await drainEventTasks();
        sendWake("wake-before-remove", 1);
        await vi.waitFor(() => expect(enrollCount).toBe(1));
        removeBot("bot_rem");
        firstGate.resolve();
        await drainEventTasks();

        sendWake("wake-after-readd", 2);
        await vi.waitFor(() => expect(capturedRunnerKeys).toEqual(["rk_fresh_after_readd"]));
        expect(enrollCount).toBe(2);
      } finally {
        firstGate.resolve();
      }
    });
  });
});

describe("createDaemon — follow hydration", () => {
  it("retries transient startup follow-hydration failures and hydrates the follow watchdog without emitting typing frames", async () => {
    let followAttempts = 0;
    const followClock = makeFakeFollowClock({ scheduleMs: [60_000] });
    const deliveredPrompts: string[] = [];

    await withDaemon({
      machineKey: "cmk_follow_retry",
      workdir: ["daemon-follow-retry-", "bot_evan"],
      backend: "mock",
      followHydrationRetryDelaysMs: [20, 20],
      channelFollowClock: followClock.clock,
      sessionOpts: { onStart: (input) => { deliveredPrompts.push(input.text); } },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      fetch: {
        passthroughProxyUrl: "",
        bots: [botMeta("bot_evan", { name: "Evan", discriminator: "6524", runtime: "mock" })],
        runnerKey: "rk_evan",
        imTriggers: [],
        routes: [["/api/community/daemon/follow", () => {
          followAttempts += 1;
          if (followAttempts === 1) throw new TypeError("fetch failed");
          if (followAttempts === 2) return new Response("unavailable", { status: 503 });
          return {
            follows: {
              bot_evan: [{ channelId: "ch_uiux", channel: "/Alook#5620/gus-uiux", updatedAt: "2026-12-09T16:55:42Z" }],
            },
          };
        }]],
      },
    }, async ({ ws }) => {
      await vi.waitFor(() => expect(followAttempts).toBe(3), { timeout: 3000 });
      await vi.waitFor(() => expect(followClock.timers).toHaveLength(1), { timeout: 3000 });

      followClock.timers[0]!.callback();
      await vi.waitFor(() => expect(
        deliveredPrompts.some((text) => text.includes("/Alook#5620/gus-uiux")),
      ).toBe(true), { timeout: 3000 });
      expect(ws.sent.some((m) => m.includes('"type":"agent_typing"') || m.includes('"type":"agent_typing_stop"'))).toBe(false);
    });
  });

  it("discards a stale in-flight follow hydration retry if a local follow mutation landed meanwhile and re-fetches fresh state", async () => {
    const realFetch = globalThis.fetch;
    let capturedVoucher = "";
    let followAttempts = 0;
    const secondFetchGate = makeGate();
    const secondFetchStarted = makeGate();

    try {
      await withUpstream(({ method, url, body }) => {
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
      }, async (upstream) => {
        await withDaemon({
          machineKey: "cmk_follow_stale",
          serverUrl: upstream.url,
          workdir: ["daemon-follow-stale-", "bot_stale"],
          runtimeReport: [{ id: "codex-cli" }],
          followHydrationRetryDelaysMs: [20],
          providerQuotaReader: async () => null,
          capabilities: ["send", "read"],
          fetch: {
            passthroughProxyUrl: upstream.url,
            realFetch,
            bots: [botMeta("bot_stale", { name: "StaleBot", runtime: "codex-cli" })],
            runnerKey: "rk_stale",
            imTriggers: [],
            routes: [["/api/community/daemon/follow", async () => {
              followAttempts += 1;
              if (followAttempts === 1) return new Response("err", { status: 502 });
              if (followAttempts === 2) {
                secondFetchStarted.resolve();
                await secondFetchGate.promise;
                return { follows: {} };
              }
              return {
                follows: {
                  bot_stale: [{
                    channelId: "ch_new",
                    channel: "/Alook#5620/ch-new",
                    updatedAt: "2026-12-09T17:30:00Z",
                  }],
                },
              };
            }]],
          },
          sessionFactory: ({ ctx }) => {
            capturedVoucher = mintCtxVoucher(ctx, { launchId: "launch_stale" });
            return daemonFakeSession();
          },
        }, async ({ daemon, ws }) => {
          await vi.waitFor(() => expect(ws.sent.some((m) => m.includes('"type":"ready"'))).toBe(true));
          ws.emit("message", makeWakeFrame("bot_stale", {
            launchId: "launch_stale",
            unreadNotice: { channel: "/Alook#5620/ch-new", latestSeq: 1 },
          }, "codex-cli"));
          await secondFetchStarted.promise;
          await vi.waitFor(() => expect(capturedVoucher.length).toBeGreaterThan(0), { timeout: 3000 });

          const followStart = await postProxyJson(
            realFetch,
            daemon.proxyUrl,
            "/api/community/messages/resolve/properties",
            capturedVoucher,
            { channel: "/Alook#5620/ch-new", seq: 1, property: { type: "mark", value: true } },
            "PUT",
          );
          expect(followStart.status).toBe(200);
          secondFetchGate.resolve();
          await vi.waitFor(() => expect(followAttempts).toBe(3), { timeout: 3000 });
        });
      });
    } finally {
      secondFetchGate.resolve();
    }
  });

  it("keeps open non-blocked channel follow active across max-backoff reminders and reconnects without calling DELETE /api/community/daemon/follow", async () => {
    let deleteAttempts = 0;
    const followClock = makeFakeFollowClock({ scheduleMs: [60_000] });

    await withDaemon({
      machineKey: "cmk_no_auto_unfollow",
      workdir: "daemon-follow-no-autocancel-",
      backend: "mock",
      sessionFactory: daemonSessionFactory(),
      followHydrationRetryDelaysMs: [25],
      channelFollowClock: followClock.clock,
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      fetch: {
        passthroughProxyUrl: "",
        bots: [botMeta("bot_auto", { name: "AutoBot", runtime: "mock" })],
        runnerKey: "rk_auto",
        imTriggers: [],
        routes: [["/api/community/daemon/follow", async (_url, init) => {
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
        }]],
      },
    }, async ({ ws }) => {
      await vi.waitFor(() => expect(followClock.activeTimers()).toHaveLength(1), { timeout: 3000 });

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

      ws.emit("open");
      await sleep(30);
      expect(deleteAttempts).toBe(0);
      expect(followClock.activeTimers()).toHaveLength(1);
    });
  });

  it("does not retry non-retryable follow-hydration 404 errors", async () => {
    let followAttempts = 0;
    await withDaemon({
      machineKey: "cmk_follow_404",
      workdir: "daemon-follow-404-",
      followHydrationRetryDelaysMs: [15],
      providerQuotaReader: async () => null,
      fetch: {
        bots: [],
        routes: [["/api/community/daemon/follow", () => {
          followAttempts += 1;
          return new Response("not found", { status: 404 });
        }]],
      },
    }, async () => {
      await vi.waitFor(() => expect(followAttempts).toBe(1), { timeout: 2000 });
      await sleep(80);
      expect(followAttempts).toBe(1);
    });
  });

  it("awaits stop & mid-spawn teardown before deleting managed bot dir, and skips deletion on stop failure or deactivation", async () => {
    const botIds = ["bot_pause", "bot_pending", "bot_fail_stop", "bot_mid_spawn"] as const;
    const pendingStopGate = makeGate();
    const midSpawnGate = makeGate();
    const started = new Set<string>();
    const spawnStarted = new Set<string>();
    const root = makeTempWorkdir("daemon-bot-removed-dir-");
    for (const id of botIds) {
      mkdirSync(join(root, id, ".context_timeline"), { recursive: true });
      writeFileSync(join(root, id, "memory.md"), `# ${id}\n`);
    }

    try {
      await withDaemon({
        machineKey: "cmk_bot_rm",
        workingDirectoryBase: root,
        daemonDir: join(root, "daemons", "cm_test_bot_rm"),
        fetch: { bots: botIds.map((id) => botMeta(id)), follows: {}, runnerKey: "runner_test" },
        sessionFactory: async ({ agentId, ctx }) => {
          spawnStarted.add(agentId);
          if (agentId === "bot_mid_spawn") {
            await midSpawnGate.promise;
            mkdirSync(ctx.workingDirectory, { recursive: true });
            writeFileSync(join(ctx.workingDirectory, "late-file.txt"), "late\n");
          }
          const session = daemonFakeSession({ onStart: () => { started.add(agentId); } });
          let failStopOnce = true;
          const origStop = session.stop.bind(session);
          session.stop = async (opts) => {
            if (agentId === "bot_pending") await pendingStopGate.promise;
            if (agentId === "bot_fail_stop" && failStopOnce) {
              failStopOnce = false;
              return { status: "failed", error: new Error("still alive") } as never;
            }
            return origStop(opts);
          };
          return session;
        },
      }, async ({ ws, removeBot }) => {
        for (const id of ["bot_pending", "bot_fail_stop", "bot_mid_spawn"]) {
          ws.emit("message", makeWakeFrame(id, {
            launchId: `wake-${id}`,
            unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
          }));
        }
        await vi.waitFor(() => {
          expect(started.has("bot_pending")).toBe(true);
          expect(started.has("bot_fail_stop")).toBe(true);
          expect(spawnStarted.has("bot_mid_spawn")).toBe(true);
        });

        removeBot("bot_pause");
        removeBot("bot_pending", "deleted");
        removeBot("bot_fail_stop", "deleted");
        removeBot("bot_mid_spawn", "deleted");

        await sleep(40);
        expect(existsSync(join(root, "bot_pause"))).toBe(true);
        expect(existsSync(join(root, "bot_pending"))).toBe(true);
        expect(existsSync(join(root, "bot_fail_stop"))).toBe(true);
        expect(existsSync(join(root, "bot_mid_spawn"))).toBe(true);

        pendingStopGate.resolve();
        midSpawnGate.resolve();
        await vi.waitFor(() => {
          expect(existsSync(join(root, "bot_pending"))).toBe(false);
          expect(existsSync(join(root, "bot_mid_spawn"))).toBe(false);
        });
        expect(existsSync(join(root, "bot_pause"))).toBe(true);
        expect(existsSync(join(root, "bot_fail_stop"))).toBe(true);
      });
    } finally {
      pendingStopGate.resolve();
      midSpawnGate.resolve();
    }
  });

  it(
    "isolates per-daemonDir telemetry so a 0-bot sibling reconnect after midnight never wipes another machine's usage",
    () => withFakeTimers(async () => {
      const root = makeTempWorkdir("daemon-telemetry-isolation-", "bot_1");
      const machineADir = join(root, "daemons", "machine-a");
      const machineBDir = join(root, "daemons", "machine-b");
      mkdirSync(machineADir, { recursive: true });
      mkdirSync(machineBDir, { recursive: true });

      const sessionsA: DaemonFakeSession[] = [];
      const started: RunningDaemon[] = [];
      const openMachine = async (
        machineKey: string,
        daemonDir: string,
        extra: Partial<Parameters<typeof createDaemon>[0]> = {},
      ) => {
        const sockets: FakeSocket[] = [];
        const daemon = await makeTestDaemon(sockets, {
          machineKey,
          workingDirectoryBase: root,
          daemonDir,
          tickIntervalMs: 60_000,
          runtimeReport: [{ id: "claude", status: "healthy" }],
          ...extra,
        });
        started.push(daemon);
        sockets[0]!.emit("open");
        return { daemon, sockets, frames: (i = 0) => sockets[i]!.frames() as any[] };
      };

      stubDaemonFetch({
        runnerKey: "runner_test",
        bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }],
      });

      try {
        vi.setSystemTime(new Date("2026-10-01T12:00:00.000Z"));
        const mA = await openMachine("cmk_machine_a", machineADir, {
          driverFor: () => fullFakeDriver("claude"),
          sessionFactory: capturingSessionFactory(sessionsA),
        });
        emitUnreadWake(mA.sockets[0]!, "bot_1", "launch_d_minus_31", "/demo#1234/general", 1, { runtime: "claude" });
        await vi.waitFor(() => expect(sessionsA).toHaveLength(1));
        await emitTokenUsage(sessionsA[0]!, { input: 100, output: 10, cache: 5 }, { source: "claude_d_minus_31" });
        await sessionsA[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });
        await vi.waitFor(() => expect(
          mA.frames().some((f) => f.type === "agent_activity" && f.state === "idle"),
        ).toBe(true));

        vi.setSystemTime(new Date("2026-11-01T12:00:00.000Z"));
        await emitTokenUsage(sessionsA[0]!, { input: 200, output: 20, cache: 10 }, { source: "claude_day_d" });
        await vi.waitFor(() => expect(
          mA.frames().some((f) =>
            f.type === "agent_activity"
            && f.dailyUsage?.some((s: any) => s.day === "2026-11-01" && s.metrics.input === 200)),
        ).toBe(true));

        const mB = await openMachine("cmk_machine_b", machineBDir);
        await vi.waitFor(() => expect(mB.frames().some((f) => f.type === "ready")).toBe(true));

        vi.setSystemTime(new Date("2026-11-02T12:00:00.000Z"));
        await emitTokenUsage(sessionsA[0]!, { input: 300, output: 30, cache: 15 }, { source: "claude_day_d1" });
        await vi.waitFor(() => expect(
          mA.frames().some((f) =>
            f.type === "agent_activity"
            && f.dailyUsage?.some((s: any) => s.day === "2026-11-02" && s.metrics.input === 300)),
        ).toBe(true));

        vi.setSystemTime(new Date("2026-11-03T01:00:00.000Z"));
        mB.sockets[0]!.emit("close");
        await vi.waitFor(() => expect(mB.sockets.length).toBeGreaterThanOrEqual(2));
        mB.sockets[1]!.emit("open");
        await vi.waitFor(() => expect(mB.frames(1).some((f) => f.type === "ready")).toBe(true));

        await mA.daemon.stop();

        const mA2 = await openMachine("cmk_machine_a", machineADir);
        await vi.waitFor(() => expect(
          mA2.frames().some((f) => f.type === "agent_activity" && f.agentId === "bot_1"),
        ).toBe(true));

        const botActivity = mA2.frames().find((f) => f.type === "agent_activity" && f.agentId === "bot_1");
        expect(botActivity?.dailyUsage).toEqual(expect.arrayContaining([
          expect.objectContaining({ day: "2026-11-01", metrics: { input: 200, output: 20, cache: 10 } }),
          expect.objectContaining({ day: "2026-11-02", metrics: { input: 300, output: 30, cache: 15 } }),
        ]));

        const activityBFrames = [...mB.frames(0), ...mB.frames(1)].filter((f) => f.type === "agent_activity");
        expect(activityBFrames).toEqual([]);
        expect(existsSync(join(machineADir, ".telemetry", "daily-token-usage.json"))).toBe(true);
        expect(existsSync(join(machineBDir, ".telemetry", "daily-token-usage.json"))).toBe(false);
        expect(existsSync(join(root, ".telemetry", "daily-token-usage.json"))).toBe(false);
      } finally {
        for (const d of started) await d.stop().catch(() => {});
      }
    }, { toFake: ["Date"] }));

  it("resolveAgentWorkdir rejects path traversal, separators, dots, and NUL bytes while preserving safe bot IDs", () => {
    const base = "/tmp/alook-daemon-base";
    expect(resolveAgentWorkdir(base, "bot_1")).toBe(join(base, "bot_1"));
    expect(resolveAgentWorkdir(base, "bot-abc.2")).toBe(join(base, "bot-abc.2"));
    for (const bad of ["", ".", "..", "...", "../escape", "a/b", "a\\b", "bot\0id", "bot id"]) {
      expect(() => resolveAgentWorkdir(base, bad), `agentId=${JSON.stringify(bad)}`).toThrow(/invalid agentId/i);
    }
  });

  it("ensureAgentWorkdir creates missing leaf directories safely and never follows symlinks", () => {
    const root = makeTempWorkdir("alook-ensure-workdir-");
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
  });

  it("seeds memory.md on bot:added (greet:false) and before spawning agent on agent:event without overwriting", async () => {
    const observedAtSpawn: Array<{ botId: string; memoryContent: string | null }> = [];
    const seedA = "## Red Lines\n\n1. Seed from bot:added.\n";
    const seedB = "## Red Lines\n\n1. Seed from agent:event.\n";
    const existingContent = "## Red Lines\n\n1. Pre-existing owner memory.\n";
    await withDaemon({
      machineKey: "cmk_seed_memory",
      workdir: "daemon-seed-memory-",
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      driverFor: () => fullFakeDriver("codex-cli"),
      sessionFactory: ({ agentId, ctx }) => {
        const memPath = join(ctx.workingDirectory, "memory.md");
        observedAtSpawn.push({
          botId: agentId,
          memoryContent: existsSync(memPath) ? readFileSync(memPath, "utf8") : null,
        });
        return daemonFakeSession({ establish: false });
      },
      autoOpen: false,
      fetch: {
        bots: [
          botMeta("bot_event_only", { name: "EventBot", runtime: "codex-cli" }),
          botMeta("bot_existing", { name: "ExistingBot", runtime: "codex-cli" }),
        ],
        runnerKey: "rk_seed",
      },
    }, async ({ ws, root, frames, send }) => {
      // Pre-create memory.md for bot_existing to prove wx never overwrites it
      mkdirSync(join(root, "bot_existing"), { recursive: true });
      writeFileSync(join(root, "bot_existing", "memory.md"), existingContent, "utf8");

      ws.emit("open");
      await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));

      // 1. bot:added with seedMemoryMd writes memory.md immediately (covers greet: false)
      send({
        type: "bot:added",
        botId: "bot_added_only",
        name: "AddedBot",
        discriminator: "0001",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
        seedMemoryMd: seedA,
      });
      await vi.waitFor(() => expect(existsSync(join(root, "bot_added_only", "memory.md"))).toBe(true));
      expect(readFileSync(join(root, "bot_added_only", "memory.md"), "utf8")).toBe(seedA);

      // 2. agent:event with seedMemoryMd seeds memory.md BEFORE agent process spawns (race guard)
      send({
        type: "agent:event",
        agentId: "bot_event_only",
        config: defaultRuntimeConfig("codex-cli"),
        launchId: "launch_seed_event",
        prompt: "Read `memory.md` in your workspace first.",
        seedMemoryMd: seedB,
      });
      await vi.waitFor(() =>
        expect(observedAtSpawn).toContainEqual({ botId: "bot_event_only", memoryContent: seedB }),
      );

      // 3. Existing memory.md is never overwritten by bot:added or agent:event
      send({
        type: "bot:added",
        botId: "bot_existing",
        name: "ExistingBot",
        discriminator: "0002",
        ownerName: "Owner",
        ownerDiscriminator: "0001",
        seedMemoryMd: seedA,
      });
      send({
        type: "agent:event",
        agentId: "bot_existing",
        config: defaultRuntimeConfig("codex-cli"),
        launchId: "launch_seed_existing",
        prompt: "Hello",
        seedMemoryMd: seedB,
      });
      await vi.waitFor(() =>
        expect(observedAtSpawn).toContainEqual({ botId: "bot_existing", memoryContent: existingContent }),
      );
      expect(readFileSync(join(root, "bot_existing", "memory.md"), "utf8")).toBe(existingContent);
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "logs a warning and stays alive when seedBotMemory cannot create a bot workdir",
    async () => {
      const seed = "## Red Lines\n\n1. Safe seed.\n";
      const root = makeTempWorkdir("daemon-seed-readonly-");
      const readonlyBase = join(root, "bots");
      const stateDir = join(root, "state");
      mkdirSync(readonlyBase, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      chmodSync(readonlyBase, 0o500);
      try {
        await withDaemon({
          machineKey: "cmk_seed_readonly_base",
          workingDirectoryBase: readonlyBase,
          daemonDir: stateDir,
          runtimeReport: [{ id: "codex-cli", status: "healthy" }],
          driverFor: () => fullFakeDriver("codex-cli"),
          autoOpen: false,
          fetch: { bots: [], runnerKey: "rk_seed_readonly" },
        }, async ({ ws, frames, send, logger }) => {
          ws.emit("open");
          await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));

          send({
            type: "bot:added",
            botId: "bot_readonly_fail",
            name: "ReadonlyBot",
            discriminator: "0001",
            ownerName: "Owner",
            ownerDiscriminator: "0001",
            seedMemoryMd: seed,
          });

          await vi.waitFor(() =>
            expect(logger.calls.warn.map(([, message]) => message)).toContain(
              "failed to prepare bot workdir for seed memory",
            ),
          );
          expect(existsSync(join(readonlyBase, "bot_readonly_fail", "memory.md"))).toBe(false);

          // Restoring write permissions proves daemon stayed alive and processes later bot:added frames.
          chmodSync(readonlyBase, 0o700);
          send({
            type: "bot:added",
            botId: "bot_after_readonly",
            name: "ValidBot",
            discriminator: "0002",
            ownerName: "Owner",
            ownerDiscriminator: "0001",
            seedMemoryMd: seed,
          });
          await vi.waitFor(() =>
            expect(existsSync(join(readonlyBase, "bot_after_readonly", "memory.md"))).toBe(true),
          );
          expect(readFileSync(join(readonlyBase, "bot_after_readonly", "memory.md"), "utf8")).toBe(seed);
        });
      } finally {
        chmodSync(readonlyBase, 0o700);
      }
    },
  );

  it.each(["agent:reset", "machine:reset_all"] as const)(
    "resets a never-started bound bot via %s without resume_control_update_failed",
    async (commandType) => {
      const spawned: string[] = [];
      await withDaemon({
        machineKey: "cmk_unstarted",
        workdir: "daemon-unstarted-reset-",
        runtimeReport: [{ id: "codex-cli", status: "healthy" }],
        driverFor: () => fullFakeDriver("codex-cli"),
        sessionOpts: { establish: false, onStart: () => { spawned.push("bot_fresh"); } },
        autoOpen: false,
        fetch: { bots: [botMeta("bot_fresh", { name: "Fresh", runtime: "codex-cli" })], runnerKey: "rk_fresh" },
      }, async ({ ws, root, frames, send }) => {
        expect(existsSync(join(root, "bot_fresh"))).toBe(false);
        ws.emit("open");
        await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));

        const payload = commandType === "agent:reset"
          ? { type: "agent:reset", agentId: "bot_fresh", launchId: "launch_fresh", config: defaultRuntimeConfig("codex-cli") }
          : {
              type: "machine:reset_all",
              resets: [{ agentId: "bot_fresh", launchId: "launch_fresh", config: defaultRuntimeConfig("codex-cli") }],
            };
        send(payload);

        await vi.waitFor(() => expect(spawned).toEqual(["bot_fresh"]), { timeout: 3000 });
        const resumeControlPath = join(root, "bot_fresh", ".context_timeline", ".resume-control.json");
        expect(JSON.parse(readFileSync(resumeControlPath, "utf8"))).toMatchObject({ fullBarrier: "reset_session" });
        const failedAudit = frames().filter(
          (f) => f.type === "bot_audit_event" && f.event?.payload?.code === "resume_control_update_failed",
        );
        expect(failedAudit).toEqual([]);
      });
    },
  );

  it("keeps symlinked agent workdirs failing closed on agent:reset and never creates dirs for unknown bots", async () => {
    const root = makeTempWorkdir("daemon-reset-safety-");
    const workingDirectoryBase = join(root, "daemon");
    const outsideTarget = join(root, "outside");
    mkdirSync(workingDirectoryBase);
    mkdirSync(outsideTarget);
    symlinkSync(outsideTarget, join(workingDirectoryBase, "bot_symlink"));

    await withDaemon({
      machineKey: "cmk_safety",
      workingDirectoryBase,
      runtimeReport: [{ id: "codex-cli", status: "healthy" }],
      driverFor: () => fullFakeDriver("codex-cli"),
      sessionFactory: daemonSessionFactory(),
      fetch: { bots: [botMeta("bot_symlink", { name: "Link", runtime: "codex-cli" })], runnerKey: "rk_symlink" },
    }, async ({ frames, send }) => {
      await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));
      send({
        type: "agent:reset",
        agentId: "bot_symlink",
        launchId: "launch_sym",
        config: defaultRuntimeConfig("codex-cli"),
      });
      await vi.waitFor(() => expect(frames().some(
        (f) => f.type === "bot_audit_event" && f.agentId === "bot_symlink"
          && f.event?.payload?.code === "resume_control_update_failed",
      )).toBe(true), { timeout: 3000 });
      expect(existsSync(join(outsideTarget, ".context_timeline"))).toBe(false);

      send({
        type: "agent:reset",
        agentId: "bot_foreign",
        launchId: "launch_unknown",
        config: defaultRuntimeConfig("codex-cli"),
      });
      await vi.waitFor(() => expect(frames().some(
        (f) => f.type === "agent_wake_ack" && f.agentId === "bot_foreign"
          && f.status === "error" && f.error?.code === "bot_unknown",
      )).toBe(true), { timeout: 3000 });
      expect(existsSync(join(workingDirectoryBase, "bot_foreign"))).toBe(false);
    });
  });

  it("self-heals an initially unhealthy agy runtime on agent:wake without emitting runtime_not_available", async () => {
    const refreshPath = vi.fn(async () => true);
    const probeRuntime = vi.fn(async () => ({
      status: "healthy" as const,
      version: "1.5.17",
      installMethod: "native" as const,
      updateCapability: "supported" as const,
      capabilities: getBuiltinBackendCapabilities("agy"),
    }));

    await withDaemon({
      machineKey: "cmk_agy_selfheal",
      runtimeReport: [
        { id: "claude", status: "healthy" },
        { id: "agy", status: "unhealthy", lastError: "not_on_path" },
      ],
      driverFor: (_agentId, cfg) => fullFakeDriver(cfg?.runtime ?? "agy"),
      captureSessions: true,
      providerQuotaReader: async () => null,
      runtimeSelfHeal: { refreshPath, probeRuntime },
      fetch: { runnerKey: "rk_agy_heal", bots: [botMeta("bot_agy", { name: "AgyBot", runtime: "agy" })] },
    }, async ({ sessions, frames, wake }) => {
      await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));
      wake("bot_agy", "launch_agy_1", 1, { runtime: "agy" });
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await vi.waitFor(() => expect(frames().some(
        (f) => f.type === "agent_wake_ack" && f.agentId === "bot_agy"
          && f.launchId === "launch_agy_1" && f.status === "ok",
      )).toBe(true));

      expect(refreshPath).toHaveBeenCalledTimes(1);
      expect(probeRuntime).toHaveBeenCalledExactlyOnceWith("agy");
      expect(frames().filter((f) => f.type === "session.error")).toEqual([]);
      expect(frames().some(
        (f) => f.type === "ready"
          && f.runtimeReport?.some((r: any) => r.id === "agy" && r.status === "healthy" && r.version === "1.5.17"),
      )).toBe(true);
    });
  });

  it("wires resolveOwnerHandle for synced bots with and without owner metadata", async () => {
    await withDaemon({
      machineKey: "cmk_mainbot_identity",
      fetch: {
        runnerKey: "rk_mainbot_identity",
        bots: [
          { id: "bot_owned", name: "Maia", discriminator: "6751", ownerName: "gus", ownerDiscriminator: "1813" },
          { id: "bot_no_owner", name: "Solo", discriminator: "0042" },
        ],
      },
    }, async () => {
      await vi.waitFor(() => expect(credentialProxyHarness.resolveOwnerHandle?.("bot_owned")).toBe("gus#1813"));
      expect(credentialProxyHarness.resolveOwnerHandle?.("bot_no_owner")).toBeUndefined();
      expect(credentialProxyHarness.resolveOwnerHandle?.("bot_missing")).toBeUndefined();
    });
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

    const rejected: unknown[] = [];
    const emit401 = (sock: FakeSocket) => {
      const origTerminate = sock.terminate?.bind(sock);
      sock.terminate = () => {
        origTerminate?.();
        sock.emit("close", 1006, "terminated");
      };
      sock.emit("unexpected-response", { destroy: vi.fn() }, { statusCode: 401, resume: vi.fn(), destroy: vi.fn() });
    };
    await withDaemon({
      machineKey: "cmk_identity_probe_key",
      serverUrl: "https://alook.ai/",
      onAuthRejected: (info) => { rejected.push(info); },
      autoOpen: false,
    }, async ({ sockets }) => {
      emit401(sockets[0]!);
      expect(fetchCalls.some((c) => c.url.includes("/api/community/daemon/identity"))).toBe(false);

      await vi.waitFor(() => expect(sockets.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      emit401(sockets[1]!);

      await vi.waitFor(() => expect(rejected).toEqual([{ reason: "auth_401_verified" }]));
      const identityCall = fetchCalls.find((c) => c.url === "https://alook.ai/api/community/daemon/identity");
      expect(identityCall).toBeDefined();
      expect(identityCall?.init?.redirect).toBe("error");
      expect((identityCall?.init?.headers as Record<string, string>)?.authorization)
        .toBe("Bearer cmk_identity_probe_key");
    });
  });
});

const reminderRealFetch = globalThis.fetch;
const postReminderProxyJson = (proxyUrl: string, voucher: string, reqPath: string, body: Record<string, unknown>) =>
  postProxyJson(reminderRealFetch, proxyUrl, reqPath, voucher, body);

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
  activityReassertMs?: number;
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
    else {
      mainVoucher = mintCtxVoucher(ctx, {
        launchId: ctx.launchId ?? `launch_${opts.botId}`,
        capabilities: ["read", "send"],
      });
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
    ...(opts.serverUrl ? { serverUrl: opts.serverUrl } : {}),
    workingDirectoryBase: root,
    daemonDir: root,
    runtimeReport: [{ id: "codex" }],
    driverFor: () => persistentDirectDriver(),
    sessionFactory,
    capabilities: ["read", "send"],
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.activityReassertMs !== undefined ? { activityReassertMs: opts.activityReassertMs } : {}),
    runningLivenessClock: clock.clock,
  });
  sockets[0]!.emit("open");
  const postMain = (reqPath: string, body: Record<string, unknown>) =>
    postReminderProxyJson(daemon.proxyUrl, mainVoucher, reqPath, body);
  return {
    daemon,
    sockets,
    clock,
    memoryPath: join(root, opts.botId, "memory.md"),
    mainDelivered,
    cloneDelivered,
    mainSessions,
    cloneSessions,
    event: (text: string, launchId: string) =>
      sockets[0]!.emit("message", makeEventFrame(opts.botId, text, { launchId }, "codex")),
    endTurn: (idx = 0) => mainSessions[idx]!.fire("runtime_event", { kind: "turn_end" }),
    endCloneTurn: (idx = 0) => cloneSessions[idx]!.fire("runtime_event", { kind: "turn_end" }),
    interruptTurn: (idx = 0) => mainSessions[idx]!.fire("agent_event", {
      type: "turn_completed",
      turnId: "daemon-test-turn",
      commandIds: [],
      result: { outcome: "interrupted" },
    }),
    commitReset: async (launchId: string, log: string) => {
      await credentialProxyHarness.onMemoryCommit!(
        { agentId: opts.botId, launchId },
        { log, reset: true },
      ).resetSession!();
      await drainEventTasks();
    },
    stopBot: () => emitJson(sockets[0]!, { type: "agent:stop", agentId: opts.botId }),
    removeBot: () => emitJson(sockets[0]!, { type: "bot:removed", botId: opts.botId }),
    postMain,
    postClone: (reqPath: string, body: Record<string, unknown>) =>
      postReminderProxyJson(daemon.proxyUrl, cloneVoucher, reqPath, body),
    spawnClone: async (purpose: string, initialTask: string) => {
      const createRes = await postMain("/__alook/local/clones", { purpose });
      const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
      const cloneHandle = created.handle ?? created.clone?.handle ?? "";
      const msgRes = await postMain("/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} ${initialTask}`,
      });
      return { cloneHandle, createRes, msgRes };
    },
    fireAt: (ms: number) => {
      clock.setNow(ms);
      clock.activeTimers()[0]!.callback();
    },
    livenessDeliveries: () => mainDelivered.filter((m) => m.id.includes(":liveness:")),
    sizeReminders: () => mainDelivered.filter((m) => m.id.includes(":memory-size:")),
    tokenReminders: () => mainDelivered.filter((m) => m.id.includes(":memory-token:")),
  };
}

async function withReminderDaemon(
  opts: Parameters<typeof startReminderDaemon>[0],
  fn: (h: Awaited<ReturnType<typeof startReminderDaemon>>) => Promise<void>,
) {
  const h = await startReminderDaemon(opts);
  try {
    await fn(h);
  } finally {
    await h.daemon.stop().catch(() => {});
  }
}

const opEvent = (
  name: string,
  surface: string,
  target: string,
  value: number,
  extra: Record<string, unknown> = {},
) => ({ kind: "operation", name, surface, target, outcome: "ok", value, ...extra });

describe("running liveness reminder integration", () => {
  it("defers busy-parent 30m reminder to turn end without JIT inbox/pull, cancels on 2xx cloud send or failed turn, emits WAE telemetry, and cancels on agent:stop", async () => {
    const inboxPullUrls: string[] = [];
    const recordedOpEvents = captureOpTelemetry();
    await withUpstream(() => ({ json: { ok: true, id: "msg_1", seq: 42 } }), async (upstream) => {
      await withReminderDaemon({
        botId: "bot_live",
        name: "LiveBot",
        discriminator: "1001",
        emitTurnStartedOnSend: true,
        serverUrl: upstream.url,
        passthroughProxyUrl: upstream.url,
        routes: [["/inbox/pull", (url) => {
          inboxPullUrls.push(url);
          return { messages: [], hasMore: false };
        }]],
      }, async (h) => {
        h.event("start long research", "launch_live");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
        expect(h.clock.activeTimers()[0]!.delay).toBe(30 * 60_000);

        const t1 = h.clock.activeTimers()[0]!;
        h.clock.setNow(15 * 60_000);
        expect((await h.postMain("/__alook/local/clones/messages", {
          channel: "/.local/clones",
          text: "internal",
        })).status).toBe(200);
        expect(t1.cancelled).toBe(false);

        // 30m timer fires mid-turn -> deferred (0 mid-turn steer), flushes on turn end with fresh elapsed duration.
        h.fireAt(30 * 60_000);
        await drainEventTasks();
        expect(h.livenessDeliveries()).toHaveLength(0);
        h.clock.setNow(35 * 60_000);
        await h.endTurn();
        await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
        expect(h.livenessDeliveries()[0]!.text).toContain("35 minutes");
        expect(h.livenessDeliveries()[0]!.text).not.toContain("alook inbox pull");
        expect(inboxPullUrls).toHaveLength(0);

        // Next 30m latches during liveness turn, then cancels if bot sends a cloud update before turn end.
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
        h.fireAt(65 * 60_000);
        await drainEventTasks();
        expect(h.livenessDeliveries()).toHaveLength(1);
        h.clock.setNow(70 * 60_000);
        expect((await h.postMain("/api/community/channels/ch_1/messages", {
          channel: "/demo#1234/general",
          content: { text: "progress sync" },
        })).status).toBe(200);
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

        // 30m silent after outbound update -> latches, then flushes on turn end as reminder #1 ("30 minutes").
        h.fireAt(100 * 60_000);
        await drainEventTasks();
        expect(h.livenessDeliveries()).toHaveLength(1);
        await h.endTurn();
        await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(2));
        expect(h.livenessDeliveries()[1]!.text).toContain("30 minutes");

        // Errored turn cancels a latched pending liveness reminder instead of waking the bot.
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
        h.fireAt(130 * 60_000);
        await drainEventTasks();
        await emitFailedTurn(h.mainSessions[0]!);
        await drainEventTasks();
        expect(h.livenessDeliveries()).toHaveLength(2);
        expect(h.clock.activeTimers()).toHaveLength(0);

        // Starting another turn arms a fresh timer which cancels on agent:stop.
        h.event("restart work", "launch_live_2");
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
        const beforeStop = h.clock.activeTimers()[0]!;
        h.stopBot();
        await vi.waitFor(() => expect(beforeStop.cancelled).toBe(true));
        expect(h.clock.activeTimers()).toHaveLength(0);

        await h.daemon.stop();
        expect(recordedOpEvents.filter((e) => e.name === "daemon.liveness_reminder")).toEqual([
          opEvent("daemon.liveness_reminder", "bot", "next_turn", 1, { durationMs: 35 * 60_000 }),
          opEvent("daemon.liveness_reminder", "bot", "next_turn", 1, { durationMs: 30 * 60_000 }),
        ]);
      });
    });
  });

  it("keeps timer running when main bot idles with an active local clone, wakes ONLY the main bot at 30m & 60m, ignores clone /.local/clones chatter, and cancels once clone stops", async () => {
    await withReminderDaemon({ botId: "bot_parent", name: "ParentBot", discriminator: "2002" }, async (h) => {
      h.event("delegate", "launch_parent");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      const initialTimer = h.clock.activeTimers()[0]!;

      const { createRes, msgRes } = await h.spawnClone("background analysis", "run deep job");
      expect(createRes.status).toBe(200);
      expect(msgRes.status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));

      h.clock.setNow(10 * 60_000);
      await h.endTurn();
      expect(initialTimer.cancelled).toBe(false);

      h.clock.setNow(20 * 60_000);
      expect((await h.postClone("/api/community/users/me/inbox/pull", { max: 10 })).status).toBe(200);
      expect((await h.postClone("/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: "crunching",
      })).status).toBe(200);
      expect(initialTimer.cancelled).toBe(false);

      const cloneBeforeFire = h.cloneDelivered.length;
      h.fireAt(30 * 60_000);
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("30 minutes");
      expect(h.cloneDelivered).toHaveLength(cloneBeforeFire);

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      await h.endTurn();
      h.fireAt(60 * 60_000);
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(2));
      expect(h.livenessDeliveries()[1]!.text).toContain("1 hour");
      expect(h.cloneDelivered).toHaveLength(cloneBeforeFire);

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      const finalTimer = h.clock.activeTimers()[0]!;
      await h.endTurn();
      expect(finalTimer.cancelled).toBe(false);
      await h.endCloneTurn();
      await vi.waitFor(() => expect(finalTimer.cancelled).toBe(true));
      expect(h.clock.activeTimers()).toHaveLength(0);
    });
  });

  it("falls back to recovery.deliverLocalMessage for an unregistered bot, clears on bot:removed, and logs fail-open on delivery failure", async () => {
    const { logger, warnCalls } = makeWarnLogger();
    await withReminderDaemon({ botId: "bot_cold", name: "ColdBot", discriminator: "3003", logger }, async (h) => {
      h.event("boot", "launch_cold");
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      const { createRes, msgRes } = await h.spawnClone("background", "keep running");
      expect(createRes.status).toBe(200);
      expect(msgRes.status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
      await h.endTurn();

      vi.spyOn(AgentProcessManager.prototype, "hasLiveSession")
        .mockReturnValueOnce(false);
      h.fireAt(30 * 60_000);
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      await h.endTurn();
      vi.spyOn(AgentProcessManager.prototype, "deliver").mockImplementationOnce(() => {
        throw new Error("deliver boom");
      });
      h.fireAt(60 * 60_000);
      await vi.waitFor(() => expect(warnCalls).toContain("running liveness reminder delivery failed"));
      expect(h.clock.activeTimers()).toHaveLength(1);

      const beforeRemove = h.clock.activeTimers()[0]!;
      h.removeBot();
      await vi.waitFor(() => expect(beforeRemove.cancelled).toBe(true));
    });
  });

  it(
    "skips liveness delivery when !botSync.hasBot and logs fail-open if peerKeyPinStore.clear throws on bot:removed",
    async () => {
    const { logger, warnCalls } = makeWarnLogger();
    await withReminderDaemon({ botId: "bot_rm_race", name: "RaceBot", discriminator: "3004", logger }, async (h) => {
      h.event("boot", "launch_rm_race");
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      vi.spyOn(PeerKeyPinStore.prototype, "clear").mockImplementationOnce(() => {
        throw new Error("pin clear boom");
      });
      vi.spyOn(AgentProcessManager.prototype, "agentActivity").mockImplementationOnce(() => {
        h.removeBot();
        return "running";
      });
      h.fireAt(30 * 60_000);
      await drainEventTasks();

      expect(h.livenessDeliveries()).toHaveLength(0);
      expect(warnCalls).toContain("failed to clear peer E2EE pins on bot removal");
      expect(h.clock.activeTimers()).toHaveLength(0);
    });
  });

  it(
    "marks liveness reminders ephemeral across turn-end and idle-parent delivery while preserving idle-parent wake",
    async () => {
      await withReminderDaemon({
        botId: "bot_eph_live",
        name: "EphBot",
        discriminator: "3005",
        emitTurnStartedOnSend: true,
      }, async (h) => {
        h.event("start task", "launch_eph_live");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

        const deliverSpy = vi.spyOn(AgentProcessManager.prototype, "deliver");
        h.fireAt(30 * 60_000);
        await drainEventTasks();
        expect(h.livenessDeliveries()).toHaveLength(0);
        await h.endTurn();
        await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
        const liveCall = deliverSpy.mock.calls.find(([, msg]) => msg.id?.includes(":liveness:"));
        expect(liveCall?.[1]?.ephemeral).toBe(true);
        expect(liveCall?.[1]?.delivery).toBe("next_turn");

        deliverSpy.mockClear();
        await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
        vi.spyOn(AgentProcessManager.prototype, "hasLiveSession").mockReturnValueOnce(false);
        h.fireAt(60 * 60_000);
        await h.endTurn();
        await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(2));
        const fallbackCall = deliverSpy.mock.calls.find(([, msg]) => msg.id?.includes(":liveness:"));
        expect(fallbackCall?.[1]?.ephemeral).toBe(true);
        expect(fallbackCall?.[1]?.delivery).toBe("next_turn");
      });
    },
  );

  it("P1-1/P1-2: cancels latched liveness on unexpected session crash (0 zombie respawn) and yields Turn 2 to parked deferred unread", async () => {
    // Part A (P1-1): unexpected crash while pendingSurface is latched -> 0 zombie respawn!
    await withReminderDaemon({
      botId: "bot_crash_live",
      name: "CrashBot",
      discriminator: "3006",
      emitTurnStartedOnSend: true,
    }, async (h) => {
      h.event("start long job", "launch_crash");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      h.fireAt(30 * 60_000);
      await drainEventTasks();
      expect(h.livenessDeliveries()).toHaveLength(0);

      await h.mainSessions[0]!.fire("exit", { reason: "crash", code: 1 });
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
      expect(h.livenessDeliveries()).toHaveLength(0);

      // Second crash during recovery (recoveryAttempted=true) with newly latched liveness -> 0 zombie respawn!
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      h.fireAt(60 * 60_000);
      await drainEventTasks();
      await h.mainSessions[1]!.fire("exit", { reason: "crash", code: 1 });
      await drainEventTasks();
      await sleep(30);
      expect(h.livenessDeliveries()).toHaveLength(0);
      expect(h.mainSessions).toHaveLength(2);
    });

    // Part B (P1-2): Turn 1 finishes with BOTH latched liveness AND parked non-direct unread ->
    // unread runs Turn 2 first (prompt, ackPulled:true), liveness waits until Turn 2 ends idle!
    const pullBodies: Array<Record<string, unknown>> = [];
    let unreadServed = false;
    await withReminderDaemon({
      botId: "bot_yield_live",
      name: "YieldBot",
      discriminator: "3007",
      emitTurnStartedOnSend: true,
      routes: [["/inbox/pull", (_url, init) => {
        pullBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        if (unreadServed) return { messages: [], hasMore: false };
        unreadServed = true;
        return {
          messages: [{
            channel: "/demo#1234/general",
            seq: "#5",
            sender: "@gus#1813",
            content: { text: "parked-turn2-unread" },
            time: "2026-12-10T12:00:00Z",
          }],
          hasMore: false,
          ackPulled: true,
          acked: [{ channel: "/demo#1234/general", seq: 5 }],
        };
      }]],
    }, async (h) => {
      h.event("start turn 1", "launch_yield_1");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      // Park non-direct unread AND latch 30m liveness during Turn 1.
      emitJson(h.sockets[0]!, {
        type: "agent:wake",
        agentId: "bot_yield_live",
        launchId: "launch_yield_def",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 5, direct: false },
      });
      await drainEventTasks();
      h.fireAt(30 * 60_000);
      await drainEventTasks();
      expect(h.mainDelivered).toHaveLength(1);

      // End Turn 1 -> Turn 2 MUST be the parked unread (ackPulled:true), NOT liveness!
      await h.endTurn();
      await vi.waitFor(() => expect(h.mainDelivered).toHaveLength(2));
      expect(h.mainDelivered[1]!.text).toContain("parked-turn2-unread");
      expect(h.livenessDeliveries()).toHaveLength(0);
      expect(pullBodies[0]?.ackPulled).toBe(true);

      // End Turn 2 -> now liveness flushes cleanly as Turn 3!
      h.clock.setNow(35 * 60_000);
      await h.endTurn();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("35 minutes");
    });
  });

  it("R2 P1-1: flushes latched liveness (and keeps clone timer alive when clone runs) when parked Turn 2 unread pull returns empty", async () => {
    // Part A: no clones -> Turn 1 ends, parked unread pulls empty (skipped admission) -> onAgentIdleSettled flushes liveness!
    await withReminderDaemon({
      botId: "bot_empty_skip",
      name: "EmptySkipBot",
      discriminator: "3008",
      emitTurnStartedOnSend: true,
      routes: [["/inbox/pull", () => ({ messages: [], hasMore: false })]],
    }, async (h) => {
      h.event("start turn 1", "launch_skip_1");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      emitJson(h.sockets[0]!, {
        type: "agent:wake",
        agentId: "bot_empty_skip",
        launchId: "launch_skip_def",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 5, direct: false },
      });
      await drainEventTasks();
      h.fireAt(30 * 60_000);
      await drainEventTasks();

      h.clock.setNow(32 * 60_000);
      await h.endTurn();
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("32 minutes");
    });

    // Part B: clone still working -> parked unread pulls empty with no latched liveness -> timer stays armed for clone!
    await withReminderDaemon({
      botId: "bot_empty_clone",
      name: "EmptyCloneBot",
      discriminator: "3009",
      emitTurnStartedOnSend: true,
      routes: [["/inbox/pull", () => ({ messages: [], hasMore: false })]],
    }, async (h) => {
      h.event("delegate", "launch_ec_1");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      const { createRes, msgRes } = await h.spawnClone("worker", "run background");
      expect(createRes.status).toBe(200);
      expect(msgRes.status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));

      emitJson(h.sockets[0]!, {
        type: "agent:wake",
        agentId: "bot_empty_clone",
        launchId: "launch_ec_def",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 6, direct: false },
      });
      await drainEventTasks();
      await h.endTurn();
      await drainEventTasks();
      await sleep(30);

      // Clone is still working -> liveness timer MUST remain active and wake main bot at 30m!
      expect(h.clock.activeTimers()).toHaveLength(1);
      h.fireAt(30 * 60_000);
      await vi.waitFor(() => expect(h.livenessDeliveries()).toHaveLength(1));
      expect(h.livenessDeliveries()[0]!.text).toContain("30 minutes");
    });

    // Part C (R3 P2-4): unexpected exit-code-0 mid-turn teardown cancels latched liveness with 0 zombie respawn!
    await withReminderDaemon({
      botId: "bot_zero_exit",
      name: "ZeroExitBot",
      discriminator: "3010",
      emitTurnStartedOnSend: true,
    }, async (h) => {
      h.event("start clean exit job", "launch_z0");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

      h.fireAt(30 * 60_000);
      await drainEventTasks();
      await h.mainSessions[0]!.fire("exit", { reason: "exit", code: 0 });
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
      expect(h.livenessDeliveries()).toHaveLength(0);

      await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
      h.fireAt(60 * 60_000);
      await drainEventTasks();
      await h.mainSessions[1]!.fire("exit", { reason: "exit", code: 0 });
      await drainEventTasks();
      await sleep(30);
      expect(h.livenessDeliveries()).toHaveLength(0);
      expect(h.mainSessions).toHaveLength(2);
    });
  });
});

describe("memory size reminder integration", () => {
  it(
    "reminds main bot without wake footer or JIT inbox/pull, repeats without cooldown until <=16 KiB, and never reminds clones",
    async () => {
      const inboxPullUrls: string[] = [];
      const recordedOpEvents = captureOpTelemetry();
      await withReminderDaemon({
        botId: "bot_mem",
        name: "MemBot",
        discriminator: "4004",
        emitTurnStartedOnSend: true,
        routes: [["/inbox/pull", (url) => {
          inboxPullUrls.push(url);
          return { messages: [], hasMore: false };
        }]],
      }, async (h) => {
        h.clock.setNow(10_000);
        h.event("work 1", "launch_mem");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
        const payload19k = `## Red Lines\n\n- ${"x".repeat(19_850)}\n`;
        writeFileSync(h.memoryPath, payload19k, "utf8");
        await h.endTurn();

        await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(1));
        expect(h.sizeReminders()[0]!.text.endsWith(
          "] [Memory Size Reminder] Your `./memory.md` is now 19.4 KiB (target <= 16 KiB); "
          + "read `@alook-memory.md` to deduplicate/trim stale or redundant entries "
          + "and move multi-step detail into `experiences/` (no need to reply).",
        )).toBe(true);
        expect(h.sizeReminders()[0]!.text).not.toContain("alook inbox pull");
        expect(inboxPullUrls).toHaveLength(0);

        const { createRes, msgRes } = await h.spawnClone("helper", "check");
        expect(createRes.status).toBe(200);
        expect(msgRes.status).toBe(200);
        await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
        await h.endCloneTurn();
        expect(h.cloneDelivered.some((m) => m.id.includes(":memory-size:") || m.text.includes("Memory Size Reminder")))
          .toBe(false);

        h.clock.setNow(10_000 + 60_000);
        writeFileSync(h.memoryPath, `## Red Lines\n\n- ${"x".repeat(17_900)}\n`, "utf8");
        await h.endTurn();
        await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(2));

        writeFileSync(h.memoryPath, "## Red Lines\n\n- Compact.\n", "utf8");
        await h.endTurn();
        await drainEventTasks();
        writeFileSync(h.memoryPath, payload19k, "utf8");
        h.event("work 6", "launch_mem");
        await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("work 6"))).toBe(true));
        await h.endTurn();
        await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(3));
        expect(h.cloneDelivered.some((m) => m.id.includes(":memory-size:") || m.text.includes("Memory Size Reminder")))
          .toBe(false);

        await h.daemon.stop();
        expect(recordedOpEvents.filter((e) => e.name === "daemon.memory_size_reminder")).toEqual([
          opEvent("daemon.memory_size_reminder", "memory", "initial", 20),
          opEvent("daemon.memory_size_reminder", "memory", "repeat", 18),
          opEvent("daemon.memory_size_reminder", "memory", "initial", 20),
        ]);
      });
    },
  );

  it("skips reminder on commit --reset without respawning or burning cooldown, clears cooldown on trim + commit --reset, fences agent:stop mid-PII-await, skips stopping silently, and clears on bot:removed", async () => {
    const { logger, warnCalls } = makeWarnLogger();
    const recordedOpEvents = captureOpTelemetry();
    await withReminderDaemon({
      botId: "bot_mem_life",
      name: "LifeBot",
      discriminator: "5005",
      emitTurnStartedOnSend: true,
      logger,
    }, async (h) => {
      const payload19k = `## Red Lines\n\n- ${"m".repeat(19 * 1024)}\n`;
      h.clock.setNow(10_000);
      h.event("boot", "launch_life_1");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

      writeFileSync(h.memoryPath, payload19k, "utf8");
      await h.commitReset("launch_life_1", "review over limit");
      expect(h.sizeReminders()).toHaveLength(0);
      expect(h.mainSessions).toHaveLength(1);

      h.event("after reset", "launch_life_2");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
      writeFileSync(h.memoryPath, `${payload19k}- more\n`, "utf8");
      await h.endTurn(1);
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(1));

      writeFileSync(h.memoryPath, "## Red Lines\n\n- Slim.\n", "utf8");
      await h.commitReset("launch_life_2", "trimmed under 16k");
      h.event("regrow", "launch_life_3");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(3));
      writeFileSync(h.memoryPath, payload19k, "utf8");
      await h.endTurn(2);
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(2));

      const piiGate = makeGate();
      const hasFiltersSpy = vi.spyOn(PiiStore.prototype, "hasEnabledFilters").mockReturnValue(true);
      const filterSpy = vi.spyOn(PiiStore.prototype, "filterWithResult").mockImplementation(async (_botId, text) => {
        await piiGate.promise;
        return { text, triggeredFilters: [] };
      });
      try {
        h.event("big growth", "launch_life_3");
        await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("big growth"))).toBe(true));
        writeFileSync(h.memoryPath, `${payload19k}- ${"g".repeat(5 * 1024)}\n`, "utf8");
        await h.endTurn(2);
        await vi.waitFor(() => expect(filterSpy).toHaveBeenCalledTimes(1));

        h.stopBot();
        piiGate.resolve();
        await drainEventTasks();
      } finally {
        hasFiltersSpy.mockRestore();
        filterSpy.mockRestore();
      }
      expect(h.mainSessions).toHaveLength(3);
      expect(h.sizeReminders()).toHaveLength(2);

      h.event("after stop", "launch_life_4");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(4));
      await h.endTurn(3);
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(3));

      await emitFailedTurn(h.mainSessions[3]!, { code: "upstream_error", message: "provider failed" });
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);

      h.event("interrupt work", "launch_life_4");
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("interrupt work"))).toBe(true));
      await h.interruptTurn(3);
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);

      h.event("stopping skip", "launch_life_4");
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("stopping skip"))).toBe(true));
      vi.spyOn(AgentProcessManager.prototype, "snapshot").mockReturnValueOnce({
        agents: { bot_mem_life: { status: "stopping", resetting: false, inbox: [] } },
      } as never);
      await h.endTurn(3);
      await drainEventTasks();
      expect(h.sizeReminders()).toHaveLength(3);
      expect(warnCalls.filter((m) => m.includes("memory size reminder"))).toHaveLength(0);
      expect(recordedOpEvents.filter(
        (e) => e.name === "daemon.memory_size_reminder" && e.outcome === "error",
      )).toHaveLength(0);

      h.event("deliver boom", "launch_life_4");
      await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("deliver boom"))).toBe(true));
      vi.spyOn(AgentProcessManager.prototype, "deliver").mockImplementationOnce(() => {
        throw new Error("deliver boom");
      });
      await h.endTurn(3);
      await vi.waitFor(() => expect(warnCalls).toContain("memory size reminder delivery failed"));
      expect(recordedOpEvents.some(
        (e) => e.name === "daemon.memory_size_reminder" && e.errorCode === "deliver_threw",
      )).toBe(true);

      h.removeBot();
      await drainEventTasks();
      emitJson(h.sockets[0]!, {
        type: "bot:added",
        botId: "bot_mem_life",
        name: "LifeBot",
        discriminator: "5005",
        runtime: "codex",
      });
      h.event("reborn", "launch_life_5");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(5));
      await h.endTurn(4);
      await vi.waitFor(() => expect(h.sizeReminders()).toHaveLength(4));
    });
  });
});

describe("memory token reminder integration", () => {
  it(
    "reminds main bot at 200k/400k non-cached tokens (keeps across stop, resets on commit) and prepends idle clones",
    async () => {
      const inboxPullUrls: string[] = [];
      const recordedOpEvents = captureOpTelemetry();
      await withReminderDaemon({
        botId: "bot_tok",
        name: "TokBot",
        discriminator: "6006",
        emitTurnStartedOnSend: true,
        cloneMidTurnDelivery: "next_turn_queue",
        routes: [["/inbox/pull", (url) => {
          inboxPullUrls.push(url);
          return { messages: [], hasMore: false };
        }]],
      }, async (h) => {
        h.event("work 1", "launch_tok_1");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

        await emitTokenUsage(h.mainSessions[0]!, {
          input: 100_000,
          output: 0,
          cache: 500_000,
          cacheRead: 500_000,
          cacheWrite: 0,
        });
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(0);

        await emitTokenUsage(h.mainSessions[0]!, { input: 80_000, output: 20_000, cache: 0 });
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(0);
        await h.interruptTurn();
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(0);

        h.event("work 2", "launch_tok_1");
        await vi.waitFor(() => expect(h.mainDelivered.some((m) => m.text.includes("work 2"))).toBe(true));
        await h.endTurn();
        await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(1));
        expect(h.tokenReminders()[0]!.text).toContain("[Memory Reminder] 200k new tokens in this session.");
        expect(h.tokenReminders()[0]!.text).toContain("You MUST re-read `./memory.md` (and matching `experiences/`)");
        expect(h.tokenReminders()[0]!.text).toContain("Clean up stale, duplicate, or useless entries");
        expect(h.tokenReminders()[0]!.text).not.toContain("alook inbox pull");
        expect(inboxPullUrls).toHaveLength(0);

        await h.endTurn();
        await drainEventTasks();
        await emitTokenUsage(h.mainSessions[0]!, { input: 100_000, output: 0, cache: 0 });
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(1);
        await emitTokenUsage(h.mainSessions[0]!, { input: 100_000, output: 0, cache: 0 });
        await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(2));
        expect(h.tokenReminders()[1]!.text).toContain("400k new tokens");

        const { cloneHandle, createRes, msgRes } = await h.spawnClone("worker", "task 1");
        expect(createRes.status).toBe(200);
        expect(msgRes.status).toBe(200);
        await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
        await emitTokenUsage(h.cloneSessions[0]!, { input: 200_000, output: 0, cache: 400_000 });
        await h.endCloneTurn();
        await drainEventTasks();
        expect(h.cloneDelivered).toHaveLength(1);

        expect((await h.postMain("/__alook/local/clones/messages", {
          channel: "/.local/clones",
          text: `@${cloneHandle} task 2`,
        })).status).toBe(200);
        await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(2));
        expect(h.cloneDelivered[1]!.text).toContain("[Memory Compliance Reminder] 200k new tokens in this session.");
        expect(h.cloneDelivered[1]!.text).toContain("You MUST re-read `./memory.md` (and matching `experiences/`)");
        expect(h.cloneDelivered[1]!.text).toContain("Do not edit memory directly");
        expect(h.cloneDelivered[1]!.text).toContain("task 2");

        await h.commitReset("launch_tok_1", "reset token counter");
        h.event("after reset", "launch_tok_2");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(2));
        await emitTokenUsage(h.mainSessions[1]!, { input: 150_000, output: 0, cache: 0 });
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(2);
        h.stopBot();
        await drainEventTasks();
        expect(h.mainSessions).toHaveLength(2);
        h.event("resumed", "launch_tok_3");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(3));
        await emitTokenUsage(h.mainSessions[2]!, { input: 50_000, output: 0, cache: 0 });
        await h.endTurn(2);
        await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(3));
        expect(h.tokenReminders()[2]!.text).toContain("200k new tokens");

        await emitTokenUsage(h.mainSessions[2]!, { input: 100_000, output: 0, cache: 0 });
        await h.endTurn(2);
        await drainEventTasks();
        expect(h.tokenReminders()).toHaveLength(3);

        await emitTokenUsage(h.mainSessions[2]!, { input: 100_000, output: 0, cache: 0 });
        await h.endTurn(2);
        await vi.waitFor(() => expect(h.tokenReminders()).toHaveLength(4));
        expect(h.tokenReminders()[3]!.text).toContain("400k new tokens");
        h.removeBot();
        await emitTokenUsage(h.mainSessions[2]!, { input: 200_000, output: 0, cache: 0 });
        await drainEventTasks();
        expect(h.mainSessions).toHaveLength(3);
        expect(h.tokenReminders()).toHaveLength(4);

        expect(recordedOpEvents.filter((e) => e.name === "daemon.memory_token_reminder")).toEqual([
          opEvent("daemon.memory_token_reminder", "main", "deliver", 200),
          opEvent("daemon.memory_token_reminder", "main", "deliver", 400),
          opEvent("daemon.memory_token_reminder", "clone", "prepend", 200),
          opEvent("daemon.memory_token_reminder", "main", "deliver", 200),
          opEvent("daemon.memory_token_reminder", "main", "deliver", 400),
        ]);
      });
    },
  );

  it("defers 200k compliance reminder on a busy steerable local clone until next fresh prompt turn (never mid-turn steers)", async () => {
    await withReminderDaemon({
      botId: "bot_tok_steer",
      name: "SteerBot",
      discriminator: "6007",
      emitTurnStartedOnSend: true,
      cloneMidTurnDelivery: "steer",
    }, async (h) => {
      h.event("boot", "launch_steer");
      await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));

      const { cloneHandle, msgRes } = await h.spawnClone("steerable", "long work");
      expect(msgRes.status).toBe(200);
      await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(1));

      // Crossing 200k mid-turn must NOT steer the busy clone.
      await emitTokenUsage(h.cloneSessions[0]!, { input: 200_000, output: 0, cache: 0 });
      await drainEventTasks();
      expect(h.cloneDelivered).toHaveLength(1);

      // A chat steer while busy stays clean (no compliance reminder injected mid-turn).
      expect((await h.postMain("/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} urgent mid-turn check`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(2));
      expect(h.cloneDelivered[1]!.text).toContain("urgent mid-turn check");
      expect(h.cloneDelivered[1]!.text).not.toContain("[Memory Compliance Reminder]");

      // Turn finishes -> idle clone is NOT woken solely for compliance.
      await h.endCloneTurn();
      await drainEventTasks();
      expect(h.cloneDelivered).toHaveLength(2);

      // Next fresh prompt turn prepends [Memory Compliance Reminder] cleanly.
      expect((await h.postMain("/__alook/local/clones/messages", {
        channel: "/.local/clones",
        text: `@${cloneHandle} follow-up`,
      })).status).toBe(200);
      await vi.waitFor(() => expect(h.cloneDelivered).toHaveLength(3));
      expect(h.cloneDelivered[2]!.text).toContain("[Memory Compliance Reminder] 200k new tokens in this session.");
      expect(h.cloneDelivered[2]!.text).toContain("follow-up");
    });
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
    seedTimeline.recordInboxPull(
      "bot_acct_sleep",
      null,
      observedMsg("#1", "before switch", "/s#1/c", "2026-12-27T00:00:00+00:00"),
    );

    const seenSpawns: Array<{ sessionId: string | undefined; pinnedAccountId: string | null | undefined }> = [];
    const infoLogs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const switchLogger = {
      debug: () => {},
      info: (msg: string, fields?: Record<string, unknown>) => { infoLogs.push({ msg, fields }); },
      warn: () => {},
      error: () => {},
      child: () => switchLogger,
    };
    await withDaemon({
      machineKey: "cmk_acct_rollover",
      workingDirectoryBase: root,
      daemonDir: root,
      accountsDir,
      logger: switchLogger as never,
      runtimeReport: [{ id: "codex-cli" }],
      driverFor: () => ({ ...persistentDirectDriver(), id: "codex-cli" }),
      fetch: {
        runnerKey: "runner_bot_acct_sleep",
        bots: [botMeta("bot_acct_sleep", { name: "SleepBot", discriminator: "6010", runtime: "codex-cli" })],
        follows: {},
      },
      sessionFactory: ({ ctx }) => {
        seenSpawns.push({
          sessionId: ctx.config.sessionId,
          pinnedAccountId: ctx.resolveAccountEnv?.("codex-cli")?.accountId,
        });
        return daemonFakeSession({ establish: true }) as never;
      },
    }, async ({ frames, send, event }) => {
      await vi.waitFor(() => expect(frames().some((f) => f.type === "ready")).toBe(true));
      await drainEventTasks();

      send({
        type: "accounts:manage",
        requestId: "req-sw",
        operation: {
          type: "switch",
          poolId: "codex",
          accountId: "acc_b",
          expectedRevision: seedStore.list("codex").revision,
        },
      });
      await vi.waitFor(() => expect(frames().some(
        (f) => f.type === "accounts_result" && f.requestId === "req-sw",
      )).toBe(true));
      expect(infoLogs).toContainEqual({
        msg: "account_switched",
        fields: { pool: "codex", reason: "manual", immediateBots: 0, deferredBots: 0, recoveredClones: 0 },
      });

      event("bot_acct_sleep", "wake after switch", {
        launchId: "launch_acct_b",
        sessionId: "sess-old-acc-a",
      }, "codex-cli");
      await vi.waitFor(() => expect(seenSpawns).toHaveLength(1));
      expect(seenSpawns).toEqual([{ sessionId: undefined, pinnedAccountId: "acc_b" }]);
    });
  });
});

describe("local triggers daemon lifecycle wiring", () => {
  it(
    "resumes enabled triggers on boot, delivers cold wake, disarms self-sleep, and cleans up on stop/remove/delete",
    { timeout: 20_000 },
    async () => {
    const { LocalTriggerManager } = await import("../triggers/manager.js");
    const root = makeTempWorkdir("daemon-local-triggers-", "bot_lt_a", "bot_lt_b");
    const seedMgr = new LocalTriggerManager({
      stateRootDir: root,
      workdirFor: (id) => join(root, id),
      deliverWake: () => true,
      now: () => Date.now() - 120_000,
    });
    seedMgr.add("bot_lt_a", {
      name: "boot-overdue",
      intervalSec: 60,
      source: 'export default () => ({ fire: true, prompt: "overdue-boot-wake" });',
      start: true,
    });
    seedMgr.add("bot_lt_b", {
      name: "delete-me",
      intervalSec: 60,
      source: "export default () => null;",
      start: true,
    });
    await seedMgr.stopAll();

    const sleepTimers: Array<{ callback: () => void; cancelled: boolean; handle: ReturnType<typeof setTimeout> }> = [];
    const selfSleepClock = {
      setTimer: (callback: () => void) => {
        const handle = { unref() {} } as ReturnType<typeof setTimeout>;
        sleepTimers.push({ callback, cancelled: false, handle });
        return handle;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        const t = sleepTimers.find((c) => c.handle === handle);
        if (t) t.cancelled = true;
      },
    };
    const onSelfSleep = vi.fn();
    const wakes: string[] = [];

    await withDaemon({
      machineKey: "cmk_local_triggers",
      workingDirectoryBase: root,
      daemonDir: root,
      onSelfSleep,
      selfSleepClock,
      fetch: {
        runnerKey: "runner_lt",
        bots: [
          botMeta("bot_lt_a", { name: "LtA", discriminator: "7101" }),
          botMeta("bot_lt_b", { name: "LtB", discriminator: "7102" }),
        ],
        follows: {},
      },
      sessionOpts: { onStart: (input) => wakes.push(input.text) },
    }, async ({ sessions, stopBot, send }) => {
      // Cold bot wakes from overdue resumed trigger + self-sleep timer is disarmed while triggers are active
      await vi.waitFor(() => expect(wakes).toHaveLength(1), { timeout: 10_000 });
      expect(wakes[0]).toContain("[Local Trigger: boot-overdue");
      expect(wakes[0]).toContain("overdue-boot-wake");
      expect(sleepTimers.every((t) => t.cancelled)).toBe(true);

      // End bot turn so only active local triggers keep self-sleep suspended
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await drainEventTasks();
      expect(sleepTimers.every((t) => t.cancelled)).toBe(true);

      // agent:stop stops bot_lt_a triggers (keeps files on disk); bot:removed (non-deleted) keeps files too
      stopBot("bot_lt_a");
      await drainEventTasks();
      expect(existsSync(join(root, "bot_lt_a", "local-triggers", "registry.json"))).toBe(true);

      send({ type: "bot:removed", botId: "bot_lt_a", reason: "unassigned" });
      await drainEventTasks();
      expect(existsSync(join(root, "bot_lt_a", "local-triggers", "registry.json"))).toBe(true);

      // bot:removed with reason === "deleted" purges bot_lt_b local-triggers dir AND re-arms self-sleep!
      send({ type: "bot:removed", botId: "bot_lt_b", reason: "deleted" });
      await vi.waitFor(() => {
        expect(existsSync(join(root, "bot_lt_b", "local-triggers"))).toBe(false);
      });
      await vi.waitFor(() => expect(sleepTimers.some((t) => !t.cancelled)).toBe(true));
    });
  });

  it("tears down bots deactivated while offline when WS reconnect warmup omits them", async () => {
    const root = makeTempWorkdir("daemon-offline-bot-remove-", "bot_off_rm", "bot_off_keep");
    let serverBots = [
      botMeta("bot_off_rm", { name: "OffRm", discriminator: "7201" }),
      botMeta("bot_off_keep", { name: "OffKeep", discriminator: "7202" }),
    ];
    const stopSpy = vi.fn();
    const sessions = new Map<string, DaemonFakeSession>();

    await withDaemon({
      machineKey: "cmk_offline_rm",
      workingDirectoryBase: root,
      daemonDir: root,
      fetch: {
        runnerKey: "runner_off_rm",
        routes: [
          ["/api/community/daemon/bots", () => ({ bots: serverBots })],
        ],
        follows: {},
      },
      sessionFactory: ({ agentId }) => {
        const session = daemonFakeSession({
          onStop: () => {
            stopSpy(agentId);
          },
        });
        sessions.set(agentId, session);
        return session;
      },
    }, async ({ ws, event }) => {
      event("bot_off_rm", "start rm", { launchId: "init_rm" });
      event("bot_off_keep", "start keep", { launchId: "init_keep" });
      await vi.waitFor(() => expect(sessions.size).toBe(2));

      // Bot is deactivated while WS is down -> reconnect warmup no longer lists bot_off_rm.
      serverBots = [botMeta("bot_off_keep", { name: "OffKeep", discriminator: "7202" })];
      ws.emit("open");

      await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledWith("bot_off_rm"));
      expect(stopSpy).not.toHaveBeenCalledWith("bot_off_keep");
      // Managed bot directory must stay intact on reconnect (cannot distinguish deactivate vs delete).
      expect(existsSync(join(root, "bot_off_rm"))).toBe(true);
    });
  });

  it("clears clone ActiveRuntimeTracker, activityReassert timer, and reportedClonesAgents on bot:removed", async () => {
    const observeSpy = vi.spyOn(ActiveRuntimeTracker.prototype, "observeActivity");
    try {
      let serverBots = [{ id: "bot_clone_rm", name: "CloneRmBot", discriminator: "7301", runtime: "codex" }];
      await withReminderDaemon({
        botId: "bot_clone_rm",
        name: "CloneRmBot",
        discriminator: "7301",
        emitTurnStartedOnSend: true,
        activityReassertMs: 40,
        routes: [["/api/community/daemon/bots", () => ({ bots: serverBots })]],
      }, async (h) => {
        h.event("kickoff", "launch_clone_rm");
        await vi.waitFor(() => expect(h.mainSessions).toHaveLength(1));
        await h.endTurn();

        const { createRes, msgRes } = await h.spawnClone("worker", "busy clone work");
        expect(createRes.status).toBe(200);
        expect(msgRes.status).toBe(200);
        await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));

        // Wait until clone is actively tracked as running and reported via agent_activity.
        const runningIdx = await vi.waitFor(() => {
          const idx = observeSpy.mock.calls.findIndex(
            (call) => call[0] === "bot_clone_rm" && call[1] === "running" && String(call[3]).startsWith("clone:"),
          );
          expect(idx).toBeGreaterThanOrEqual(0);
          return idx;
        });
        const cloneWorkerKey = String(observeSpy.mock.calls[runningIdx]![3]);
        const trackerInstance = observeSpy.mock.instances[runningIdx] as ActiveRuntimeTracker;
        expect(trackerInstance.isRunning("bot_clone_rm", cloneWorkerKey)).toBe(true);

        const ws = h.sockets[0]!;
        const sentActivityForBot = () =>
          ws.sent
            .map((raw) => JSON.parse(raw) as Record<string, unknown>)
            .filter((frame) => frame.type === "agent_activity" && frame.agentId === "bot_clone_rm");
        await vi.waitFor(() => expect(sentActivityForBot().length).toBeGreaterThanOrEqual(1));

        // Wait past 10ms so ActiveRuntimeTracker.clearAgent flushes non-zero activeMs to disk.
        await new Promise((r) => setTimeout(r, 20));
        const mainSession = h.mainSessions[0]!;
        const cloneSession = h.cloneSessions[0]!;

        // Remove bot while its clone is actively running.
        serverBots = [];
        h.removeBot();
        await vi.waitFor(() => expect(trackerInstance.isRunning("bot_clone_rm")).toBe(false));

        // Late teardown callbacks on main/clone sessions must emit 0 phantom agent_activity frames.
        const countAfterRemove = sentActivityForBot().length;
        await emitTokenUsage(mainSession, { input: 500, output: 100, cache: 0 });
        await emitTokenUsage(cloneSession, { input: 500, output: 100, cache: 0 });
        await mainSession.fire("runtime_event", { kind: "turn_end" });
        await new Promise((r) => setTimeout(r, 120));
        expect(sentActivityForBot().length).toBe(countAfterRemove);

        // Reconnect: resyncActivities emits individual agent_activity frames (never on ready);
        // removed bot must emit 0 post-reconnect agent_activity frames even with flushed activeMs.
        const readyBefore = ws.sent.filter((raw) => (JSON.parse(raw) as { type?: string }).type === "ready").length;
        ws.emit("open");
        await vi.waitFor(() => {
          const readyCount = ws.sent.filter((raw) => (JSON.parse(raw) as { type?: string }).type === "ready").length;
          expect(readyCount).toBeGreaterThan(readyBefore);
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(sentActivityForBot().length).toBe(countAfterRemove);
      });
    } finally {
      observeSpy.mockRestore();
    }
  });

  it("reprobes runtimes via local bridge POST /v1/runtimes/reprobe and emits one coalesced ready frame", async () => {
    const net = await import("node:net");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const dataDir = makeTempWorkdir("reprobe-e2e-");
    const detectAllRuntimes = vi.fn(async () => [
      { id: "opencode", status: "healthy" as const, version: "1.4.0" },
      { id: "codex-cli", status: "unhealthy" as const, lastError: "not_on_path" },
    ]);

    await withDaemon({
      machineKey: "cmk_reprobe_e2e",
      machineId: "cm_reprobe_e2e",
      daemonDataDir: dataDir,
      minimal: true,
      runtimeReport: [
        { id: "opencode", status: "unhealthy", lastError: "UNKNOWN_spawn_-4094_exe_direct" },
        { id: "codex-cli", status: "unhealthy", lastError: "not_on_path" },
      ],
      runtimeReprobe: {
        platform: "win32",
        refreshLivePath: async () => true,
        detectAllRuntimes,
      },
    }, async ({ daemon, frames }) => {
      const endpoint = daemon.localBridge?.endpoint;
      expect(endpoint).toBeTruthy();
      const tokenPath = path.join(dataDir, "local-bridge.token");
      const token = fs.readFileSync(tokenPath, "utf8").trim();
      const readyBefore = frames().filter((f) => f.type === "ready").length;

      const body = JSON.stringify({ machineId: "cm_reprobe_e2e" });
      const rawReq = [
        "POST /v1/runtimes/reprobe HTTP/1.1",
        "Host: localhost",
        "Connection: close",
        `Authorization: Bearer ${token}`,
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ].join("\r\n");

      const response = await new Promise<{ status: number; json: unknown }>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const sock = net.createConnection(endpoint!, () => sock.write(rawReq));
        sock.on("data", (chunk: Buffer) => chunks.push(chunk));
        sock.on("error", reject);
        sock.on("end", () => {
          const full = Buffer.concat(chunks).toString("utf8");
          const [head, payload = ""] = full.split("\r\n\r\n");
          resolve({ status: Number(head?.split(" ")[1] ?? 0), json: JSON.parse(payload) });
        });
      });

      expect(response.status).toBe(200);
      expect(response.json).toEqual({ ok: true, healthyCount: 1, changed: true });
      expect(detectAllRuntimes).toHaveBeenCalledTimes(1);

      await vi.waitFor(() => {
        const readyFrames = frames().filter((f) => f.type === "ready");
        expect(readyFrames.length).toBe(readyBefore + 1);
        const latest = readyFrames[readyFrames.length - 1] as {
          runtimeReport?: Array<{ id: string; status?: string; version?: string }>;
        };
        expect(latest.runtimeReport).toContainEqual({ id: "opencode", status: "healthy", version: "1.4.0" });
      });
    });
  });

  it("warms opencode models in the background on connect and publishes updated ready frame", async () => {
    const opencodeCatalog = {
      updateMode: "unsupported" as const,
      models: [{ id: "anthropic/claude-sonnet-4-5", supportedReasoningEfforts: [] }],
    };
    const probeCapabilities = {
      modelSelection: "launchable" as const,
      providerConfiguration: true,
      reasoningEffort: false,
      fastMode: false,
      disallowedTools: false,
      commandOverride: true,
      resume: "by_id" as const,
      sessionLifetime: "persistent" as const,
      midTurnDelivery: "steer" as const,
      interrupt: true,
    };
    const discoverModels = vi.fn(async (runtimeId: string) => ({
      status: "healthy" as const,
      version: "1.4.0",
      capabilities: probeCapabilities,
      reasoning: runtimeId === "opencode" ? opencodeCatalog : undefined,
    }));

    await withDaemon({
      machineKey: "cmk_opencode_warmup",
      machineId: "cm_opencode_warmup",
      minimal: true,
      runtimeReport: [
        { id: "claude", status: "healthy", version: "2.0.0" },
        { id: "opencode", status: "healthy", version: "1.4.0" },
      ],
      discoverModels,
    }, async ({ frames }) => {
      await vi.waitFor(() => {
        const readyFrames = frames().filter((f) => f.type === "ready") as Array<{
          runtimeReport?: Array<{ id: string; reasoning?: typeof opencodeCatalog }>;
        }>;
        const withModels = readyFrames.find((f) =>
          f.runtimeReport?.some((r) => r.id === "opencode" && r.reasoning?.models?.length === 1),
        );
        expect(withModels).toBeDefined();
      });
      expect(discoverModels).toHaveBeenCalledExactlyOnceWith("opencode");
    });

    const recordedOps: Array<{ name: string; target?: string; outcome?: string; errorCode?: string }> = [];
    const origRecord = OpTelemetryBuffer.prototype.record;
    const recordSpy = vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (
      this: OpTelemetryBuffer,
      ev,
    ) {
      recordedOps.push({
        name: ev.name,
        target: ev.target,
        outcome: ev.outcome,
        errorCode: ev.errorCode,
      });
      return origRecord.call(this, ev);
    });
    try {
      await withDaemon({
        machineKey: "cmk_opencode_telemetry",
        machineId: "cm_opencode_telemetry",
        minimal: true,
        runtimeReport: [{ id: "opencode", status: "healthy", version: "1.4.0" }],
        discoverModels: vi.fn(async () => ({
          status: "healthy" as const,
          version: "1.4.0",
          capabilities: probeCapabilities,
          reasoning: opencodeCatalog,
        })),
      }, async ({ frames }) => {
        await vi.waitFor(() => {
          const readyFrames = frames().filter((f) => f.type === "ready") as Array<{
            runtimeReport?: Array<{ id: string; reasoning?: typeof opencodeCatalog }>;
          }>;
          expect(readyFrames.some((f) =>
            f.runtimeReport?.some((r) => r.id === "opencode" && r.reasoning?.models?.length === 1),
          )).toBe(true);
        });
      });
      expect(recordedOps).toContainEqual({
        name: "daemon.model_discovery",
        target: "opencode",
        outcome: "ok",
        errorCode: undefined,
      });
    } finally {
      recordSpy.mockRestore();
    }
  });

  it("reports live auto-update busyness, operational activity, and op telemetry flush", async () => {
    let releaseRefresh!: () => void;
    const refreshPending = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let releaseDiag!: () => void;
    const diagPending = new Promise<void>((resolve) => { releaseDiag = resolve; });
    let releaseIm!: () => void;
    const imPending = new Promise<void>((resolve) => { releaseIm = resolve; });
    const imSpy = vi.spyOn(
      (await import("../im/im-connector-manager.js")).ImConnectorManager.prototype,
      "handleCommand",
    ).mockImplementationOnce(() => imPending);

    let activeSession: DaemonFakeSession | null = null;
    const botId = "bot_auto_activity_1";
    await withDaemon({
      machineKey: "cmk_auto_busy_probe",
      machineId: "cm_auto_busy_probe",
      fetch: {
        bots: [{ id: botId, name: "Bot", discriminator: "1234", runtime: "codex", isActive: true }],
        runnerKey: "runner_auto_busy",
      },
      sessionFactory: async () => {
        activeSession = daemonFakeSession({ emitTurnStarted: true });
        return activeSession;
      },
      handleRefresh: () => refreshPending,
      handleDiagnosticCommand: () => diagPending,
    }, async ({ daemon, ws, frames, event }) => {
      expect(daemon.getAutoUpdateBusyReason()).toBeNull();
      let activityCount = 0;
      const unsubscribe = daemon.onOperationalActivity(() => { activityCount += 1; });

      // 1. machine:refresh RPC marks busy_rpc and bumps activity on start & finish.
      ws.emit("message", JSON.stringify({ type: "machine:refresh" }));
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBe("busy_rpc"));
      expect(activityCount).toBeGreaterThanOrEqual(1);
      releaseRefresh();
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBeNull());

      // 2. diagnostics:collect RPC marks busy_rpc and bumps activity on start & finish.
      const beforeDiag = activityCount;
      ws.emit("message", JSON.stringify({
        type: "diagnostics:collect",
        reportId: "dbr_auto_diag_1",
        agentId: botId,
        fromMs: 1_700_000_000_000,
        deadlineAt: 1_700_087_000_000,
      }));
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBe("busy_rpc"));
      expect(activityCount).toBeGreaterThan(beforeDiag);
      releaseDiag();
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBeNull());

      // 3. imConnectorManager.handleCommand marks busy_rpc and bumps activity on start & finish.
      const beforeIm = activityCount;
      ws.emit("message", JSON.stringify({
        type: "im:qr_start",
        requestId: "req_im_busy_1",
        botId,
        triggerId: "trg_im_busy_1",
        provider: "wechat",
      }));
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBe("busy_rpc"));
      expect(imSpy).toHaveBeenCalledTimes(1);
      expect(activityCount).toBeGreaterThan(beforeIm);
      releaseIm();
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBeNull());

      // 4. Bot workload start and finish reset operational activity for 5m idle dwell.
      const beforeWake = activityCount;
      event(botId, "ping", { launchId: "launch-auto-1" });
      await vi.waitFor(() => expect(activeSession).not.toBeNull());
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBe("busy_agent"));
      const duringTurn = activityCount;
      expect(duringTurn).toBeGreaterThan(beforeWake);
      await activeSession!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(daemon.getAutoUpdateBusyReason()).toBeNull());
      expect(activityCount).toBeGreaterThan(duringTurn);

      const countBeforeUnsub = activityCount;
      unsubscribe();

      daemon.recordOpTelemetry({
        kind: "operation",
        name: "daemon.auto_update",
        surface: "managed_slot_poller",
        target: "up_to_date",
        outcome: "ok",
      });
      daemon.flushOpTelemetry();
      await vi.waitFor(() => expect(frames().some((f) => f.type === "machine_telemetry")).toBe(true));
      expect(activityCount).toBe(countBeforeUnsub);
    });
  });

  it("emits owner:security_block over WS control channel when pinned daemon rejects unsigned command", async () => {
    const { OwnerTrustStore } = await import("../auth/owner-trust-store.js");
    const { generateEd25519KeyPair } = await import("../auth/owner-auth.test-helpers.js");
    const trustDir = mkdtempSync(join(tmpdir(), "alook-daemon-sec-block-"));
    try {
      const root = generateEd25519KeyPair();
      const ownerTrustStore = new OwnerTrustStore({
        daemonDir: trustDir,
        machineId: "cm_sec_block_emit",
      });
      ownerTrustStore.bootstrap({
        ownerUserId: "u_owner_emit",
        ownerRootPubKey: root.pubKey,
        ownerHandle: "alex#1024",
      });
      await withDaemon({
        machineKey: "cmk_sec_block_emit",
        machineId: "cm_sec_block_emit",
        ownerTrustStore,
        minimal: true,
      }, async ({ ws, frames }) => {
        ws.emit("message", JSON.stringify({
          type: "bot:added",
          botId: "b_unsigned_1",
          name: "UnsignedBot",
        }));
        await vi.waitFor(() => {
          expect(frames()).toContainEqual(expect.objectContaining({
            type: "owner:security_block",
            item: expect.objectContaining({
              machineId: "cm_sec_block_emit",
              category: "bot_settings",
            }),
          }));
        });

        // P1-3b: external `daemon trust-owner` rebind on disk triggers live HostReady resend with new pinnedRootKeyId
        const nextRoot = generateEd25519KeyPair();
        const cliStore = new OwnerTrustStore({
          daemonDir: trustDir,
          machineId: "cm_sec_block_emit",
        });
        expect(cliStore.rebind({
          ownerUserId: "u_owner_emit",
          newOwnerRootPubKey: nextRoot.pubKey,
          nativeConfirmed: true,
        }).ok).toBe(true);
        await vi.waitFor(() => {
          expect(frames()).toContainEqual(expect.objectContaining({
            type: "ready",
            pinnedRootKeyId: nextRoot.keyId,
          }));
        }, { timeout: 3_000 });
      });
    } finally {
      rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("defers ambient wakes during cooldown and replays them through createDaemon once turn succeeds", async () => {
    const starts: string[] = [];
    const sends: string[] = [];
    await withDaemon({
      machineKey: "cmk_cooldown_replay",
      backend: "codex-cli",
      workdir: ["daemon-cooldown-replay-", "bot_cd"],
      fetch: {
        runnerKey: "runner_test",
        bots: [botMeta("bot_cd", { name: "CodexBot", runtime: "codex-cli" })],
      },
      captureSessions: true,
      sessionOpts: {
        onStart: (input) => starts.push(input.text),
        onSend: (input) => sends.push(input.text),
      },
    }, async ({ ws, sessions, stopBot, removeBot }) => {
      // 1. First turn fails with codex.usage_limit_exceeded -> arms cooldown.
      ws.emit("message", makeWakeFrame("bot_cd", {
        launchId: "w_init",
        unreadNotice: { kind: "unread_notice", channel: "/.dm/owner#0001", latestSeq: 1, direct: true },
      }, "codex-cli"));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", {
        kind: "error",
        code: "codex.usage_limit_exceeded",
        message: "You hit your 5-hour usage limit",
      });
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", outcome: "failed" });
      await drainEventTasks();

      // 2. Ambient non-mention channel wake is deferred (no send to session).
      ws.emit("message", makeWakeFrame("bot_cd", {
        launchId: "w_amb",
        unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 10, direct: false },
      }, "codex-cli"));
      await drainEventTasks();
      expect(sends).toHaveLength(0);

      // 3. Direct owner DM bypasses cooldown; ok completion clears cooldown & replays deferred ambient wake.
      ws.emit("message", makeWakeFrame("bot_cd", {
        launchId: "w_dm",
        unreadNotice: { kind: "unread_notice", channel: "/.dm/owner#0001", latestSeq: 2, direct: true },
      }, "codex-cli"));
      await vi.waitFor(() => expect(sends).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", outcome: "success" });
      await vi.waitFor(() => expect(sends).toHaveLength(2));

      // 4. Config update clears cooldown via createDaemonRouter; stopping/removing drops deferred wakes.
      ws.emit("message", JSON.stringify({
        type: "agent:runtime_config_update",
        agentId: "bot_cd",
        config: defaultRuntimeConfig("codex-cli"),
      }));
      await drainEventTasks();
      await sessions[0]!.fire("runtime_event", {
        kind: "error",
        code: "codex.usage_limit_exceeded",
        message: "Limit again",
      });
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", outcome: "failed" });
      await drainEventTasks();
      ws.emit("message", makeWakeFrame("bot_cd", {
        launchId: "w_amb_drop",
        unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 11, direct: false },
      }, "codex-cli"));
      await drainEventTasks();
      stopBot("bot_cd");
      removeBot("bot_cd");
      await drainEventTasks();
      expect(sends).toHaveLength(2);
    });
  });

  it("wires completeRemoteBotPair and onBotCertInstalled through createDaemon local bridge and WS channel", async () => {
    const net = await import("node:net");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { OwnerTrustStore } = await import("../auth/owner-trust-store.js");
    const { generateEd25519KeyPair, makeDeviceCert } = await import("../auth/owner-auth.test-helpers.js");
    const dataDir = makeTempWorkdir("remote-bot-pair-e2e-");
    const trustDir = mkdtempSync(join(tmpdir(), "alook-daemon-bot-pair-"));
    try {
      const root = generateEd25519KeyPair();
      const ownerTrustStore = new OwnerTrustStore({
        daemonDir: trustDir,
        machineId: "cm_bot_pair_e2e",
      });
      ownerTrustStore.bootstrap({
        ownerUserId: "u_owner_pair",
        ownerRootPubKey: root.pubKey,
        ownerHandle: "alex#1024",
      });
      const ma = ownerTrustStore.ensureMachineAuthKey()!;

      await withDaemon({
        machineKey: "cmk_bot_pair_e2e",
        machineId: "cm_bot_pair_e2e",
        daemonDataDir: dataDir,
        ownerTrustStore,
        minimal: true,
      }, async ({ daemon, ws, frames }) => {
        const endpoint = daemon.localBridge?.endpoint;
        expect(endpoint).toBeTruthy();
        const token = fs.readFileSync(path.join(dataDir, "local-bridge.token"), "utf8").trim();

        // 1. Calling complete-bot-pair via live local bridge invokes createDaemon's completeRemoteBotPair wiring.
        const body = JSON.stringify({ code: "123456", machineId: "cm_bot_pair_e2e" });
        const rawReq = [
          "POST /v1/owner-trust/complete-bot-pair HTTP/1.1",
          "Host: localhost",
          "Connection: close",
          `Authorization: Bearer ${token}`,
          "Content-Type: application/json",
          `Content-Length: ${Buffer.byteLength(body)}`,
          "",
          body,
        ].join("\r\n");
        const response = await new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const sock = net.createConnection(endpoint!, () => sock.write(rawReq));
          sock.on("data", (chunk: Buffer) => chunks.push(chunk));
          sock.on("error", reject);
          sock.on("end", () => {
            const full = Buffer.concat(chunks).toString("utf8");
            const [head, payload = ""] = full.split("\r\n\r\n");
            resolve({ status: Number(head?.split(" ")[1] ?? 0), json: JSON.parse(payload) as Record<string, unknown> });
          });
        });
        expect(response.status).toBe(400);
        expect(response.json.code).toBe("NO_ACTIVE_CHALLENGE");

        // 2. Installing a bot:message cert over WS triggers onBotCertInstalled -> fresh HostReady with cert expiry.
        const now = Date.now();
        const botCert = makeDeviceCert({
          root,
          device: ma,
          ownerUserId: "u_owner_pair",
          allowedScopes: ["bot:message"],
          issuedAt: now,
          expiresAt: now + 14 * 86_400_000,
        });
        ws.emit("message", JSON.stringify({
          type: "owner:bot_cert_install",
          requestId: "bren_e2e_1",
          cert: botCert,
        }));
        await vi.waitFor(() => {
          expect(frames()).toContainEqual(expect.objectContaining({
            type: "ready",
            machineBotCertExpiresAt: botCert.expiresAt,
          }));
        }, { timeout: 3_000 });
      });
    } finally {
      rmSync(trustDir, { recursive: true, force: true });
    }
  });
});
