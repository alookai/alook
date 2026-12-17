import * as builtinDriverHost from "@alook/agent-driver/host";
import { describe, it, expect, vi, afterEach } from "vitest";
import * as http from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { DailyTokenUsageStore } from "../telemetry/daily-token-usage.js";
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
  parseRuntimeRawTraceAgentIds,
} from "./create-daemon";
import {
  AgentProcessManager,
  type SessionFactory,
} from "../manager/manager-runtime";
import type {
  AgentEvent,
  AgentSession,
  AgentSessionResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
} from "@alook/agent-driver";
import { AgentRouter } from "../manager/agent-router";
import { WsControlChannel } from "../server/ws-control-channel";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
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
  taggedStubLogger as stubLogger,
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

const fakeDriver: Driver = {
  start: vi.fn(),
  stop: vi.fn(),
  status: vi.fn(),
} as unknown as Driver;

type DaemonTestSession = AgentSession<BuiltinBackendSpecs, "codex-cli">;

interface DaemonFakeSession extends DaemonTestSession {
  fire(event: string, ...args: unknown[]): Promise<void>;
}

function daemonFakeSession(options: {
  onStart?: (input: { id: string; text: string }) => void;
  onSend?: (input: { id: string; text: string; sequence?: number }) => void;
  onStop?: () => void;
  establish?: boolean;
  emitTurnStarted?: boolean;
  enforceCommandIdempotency?: boolean;
} = {}): DaemonFakeSession {
  type Event = AgentEvent<BuiltinBackendSpecs, "codex-cli">;
  let sequence = 0;
  const queued: Event[] = [];
  const waiters: Array<(value: IteratorResult<Event>) => void> = [];
  let ended = false;
  const commands = new Map<string, { method: "start" | "send"; canonical: string }>();
  let resolveClosed!: (result: AgentSessionResult) => void;
  const closed = new Promise<AgentSessionResult>((resolve) => { resolveClosed = resolve; });
  const emit = (payload: Omit<Event, "sequence" | "sessionInstanceId" | "at">) => {
    if (ended) return;
    const event = { ...payload, sequence: ++sequence, sessionInstanceId: "daemon-test", at: Date.now() } as Event;
    const waiter = waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else queued.push(event);
  };
  const session: DaemonFakeSession = {
    backend: "codex-cli",
    capabilities: {} as DaemonTestSession["capabilities"],
    sessionInstanceId: "daemon-test",
    events: {
      maxBufferedBytes: 4_194_304,
      [Symbol.asyncIterator]() {
        return {
          next: () => queued.length > 0
            ? Promise.resolve({ done: false as const, value: queued.shift()! })
            : ended
              ? Promise.resolve({ done: true as const, value: undefined })
              : new Promise<IteratorResult<Event>>((resolve) => waiters.push(resolve)),
        };
      },
    },
    closed,
    async start(input) {
      options.onStart?.(input);
      commands.set(input.id, { method: "start", canonical: JSON.stringify(input) });
      if (options.establish !== false) {
        await session.fire("runtime_event", { kind: "session_init", sessionId: "test-session" });
      }
      emit({ type: "command_accepted", commandId: input.id, turnId: "daemon-test-turn", delivery: "prompt" } as never);
      if (options.emitTurnStarted !== false) {
        emit({ type: "turn_started", turnId: "daemon-test-turn", commandIds: [input.id] } as never);
      }
      return { status: "accepted", delivery: "prompt", commandId: input.id, turnId: "daemon-test-turn" };
    },
    async send(input) {
      options.onSend?.(input);
      const canonical = JSON.stringify(input);
      const existing = commands.get(input.id);
      if (options.enforceCommandIdempotency && existing) {
        if (existing.method !== "send" || existing.canonical !== canonical) {
          return { status: "rejected", reason: "duplicate_conflict" };
        }
        return { status: "accepted", delivery: "steer", commandId: input.id, turnId: "daemon-test-turn" };
      }
      commands.set(input.id, { method: "send", canonical });
      emit({ type: "command_accepted", commandId: input.id, turnId: "daemon-test-turn", delivery: "steer" } as never);
      return { status: "accepted", delivery: "steer", commandId: input.id, turnId: "daemon-test-turn" };
    },
    async interrupt() { return { status: "not_running" }; },
    async stop() {
      options.onStop?.();
      if (!ended) {
        const result: AgentSessionResult = { outcome: "stopped", requested: true, exitCode: null, signal: null, cleanup: { status: "released" } };
        emit({ type: "session_closed", result } as never);
        ended = true;
        for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
        resolveClosed(result);
      }
      return { status: "accepted", requestId: "daemon-test-stop" };
    },
    snapshot() {
      return { sessionInstanceId: "daemon-test", state: "working", queuedCommands: [], lastEventSequence: sequence };
    },
    async invokeExtension() {
      return { ok: false, error: { category: "internal", code: "unsupported", message: "unsupported", retryable: false } };
    },
    async fire(event, ...args) {
      if (event === "runtime_event") {
        const runtime = args[0] as { kind: string; sessionId?: string; text?: string };
        if (runtime.kind === "session_init") {
          emit({ type: "session_started", backendSessionId: runtime.sessionId ?? "test-session" } as never);
        } else if (runtime.kind === "turn_end") {
          emit({ type: "turn_completed", turnId: "daemon-test-turn", commandIds: [], result: { outcome: "success", backendSessionId: runtime.sessionId } } as never);
        } else if (runtime.kind === "text") {
          emit({ type: "assistant_message_completed", turnId: "daemon-test-turn", text: runtime.text ?? "", truncated: false } as never);
        }
      } else if (event === "agent_event") {
        emit(args[0] as never);
      } else if (event === "exit") {
        const result: AgentSessionResult = { outcome: "stopped", requested: true, exitCode: null, signal: null, cleanup: { status: "released" } };
        if (!ended) {
          emit({ type: "session_closed", result } as never);
          ended = true;
          for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
          resolveClosed(result);
        }
      }
      await Promise.resolve();
      await Promise.resolve();
    },
  } as DaemonFakeSession;
  return session;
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
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-io-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "a"));
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    vi.spyOn(ChannelFollowWatchdog.prototype, "observeIncomingChannelMessage").mockImplementation(() => {
      throw new Error("unexpected follow error");
    });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) return Response.json({ bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }] });
      if (String(input).includes("/daemon/follow")) return Response.json({ follows: {} });
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, { daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_io", serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: starts }) });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", JSON.stringify({ type: "agent:wake", agentId: "a", config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } }, launchId: "real-wake", unreadNotice: { channel: "/demo#1234/general", latestSeq: 8 } }));
      await vi.waitFor(() => expect(starts).toHaveBeenCalledOnce());
    } finally { await daemon.stop(); }
  });

  it.each(["stop", "remove", "shutdown"])("fences pending recovery enrollment on %s", async (action) => {
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-cancel-"));
    startupSweepDirs.push(root);
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([{ agentId: "a", sessionId: null, interruptedAt: Date.now() }]));
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    let release!: () => void;
    let enrolling = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) return Response.json({ bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }] });
      if (String(input).includes("/enroll-agent")) { enrolling = true; await gate; return Response.json({ runnerKey: "runner_test" }); }
      return Response.json({ attempted: 0 });
    }));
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
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-follow-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "a"));
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    let now = 1000;
    let serverFollows: Array<{ channelId: string; channel: string; updatedAt: string }> = [
      { channelId: "ch_1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" },
    ];
    const followFetchUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) return Response.json({ bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }] });
      if (url.includes("/daemon/follow")) {
        followFetchUrls.push(url);
        return Response.json({ follows: { a: serverFollows } });
      }
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({ attempted: 0 });
    }));
    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: "cmk_follow_restart",
      serverUrl: "http://server.invalid",
      sessionFactory: () => {
        const s = daemonFakeSession({ onStart: (input) => starts.push(input.text) });
        sessions.push(s);
        return s;
      },
      capabilities: ["send"],
      channelFollowClock: {
        now: () => now,
        setTimer: (callback, delay) => {
          const timer = { callback, delay, cancelled: false };
          timers.push(timer);
          return timer as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (timer) => {
          const record = timers.find((r) => r === (timer as unknown));
          if (record) record.cancelled = true;
        },
      },
    });
    try {
      sockets[0].emit("open");
      await vi.waitFor(() => expect(timers).toHaveLength(1));
      expect(timers[0]!.delay).toBe(5 * 60_000);
      expect(followFetchUrls[0]).toBe("http://server.invalid/api/community/daemon/follow");

      timers[0]!.callback();
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(starts[0]).toContain("/demo#1234/general");
      expect(followFetchUrls[1]).toBe("http://server.invalid/api/community/daemon/follow?botId=a");

      // While bot is still busy, no second timer is armed.
      expect(timers).toHaveLength(1);

      // Once turn completes and bot becomes idle, next timer arms at 15m; if server follow is now empty, wake is skipped.
      serverFollows = [];
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(timers).toHaveLength(2));
      expect(timers[1]!.delay).toBe(15 * 60_000);
      timers[1]!.callback();
      await drainEventTasks();
      expect(starts).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });

  it("recovers only interrupted active turns once using the current warmup configuration", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-turn-"));
    startupSweepDirs.push(root);
    for (const id of ["active", "idle"]) mkdirSync(join(root, id));
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const sessions: DaemonFakeSession[] = [];
    let modelName = "before";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) return Response.json({ bots: ["active", "idle"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex", modelName })) });
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({ attempted: 0 });
    }));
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
      sockets[0].emit("message", JSON.stringify({ type: "agent:event", agentId: id,
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } }, launchId: id, prompt: id }));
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
      expect(sockets[1].sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === "ready").at(-1).runningAgents).toContain("active");
    } finally { await second.stop(); }
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]);
    const third = await make();
    try { sockets[2].emit("open"); await drainEventTasks(); expect(starts).toHaveLength(3); }
    finally { await third.stop(); }
  });

  it("prunes expired and removed records and skips a bot already woken during warmup", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-skip-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "awake"));
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([
      ...["removed", "expired", "awake"].map(agentId => ({ agentId, sessionId: null, interruptedAt: Date.now() - (agentId === "expired" ? 900_000 : 0) })),
      null, { agentId: "awake", interruptedAt: "invalid" },
    ]));
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) return Response.json({ bots: ["awake", "expired"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })) });
      if (String(input).includes("/resync-wakes")) await gate;
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, { daemonDir: root, workingDirectoryBase: root, machineKey: "cmk_skip", serverUrl: "http://server.invalid", sessionFactory: daemonSessionFactory({ onStart: input => starts.push(input.text) }) });
    try {
      sockets[0].emit("open");
      sockets[0].emit("message", JSON.stringify({ type: "agent:event", agentId: "awake", config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } }, launchId: "normal", prompt: "normal wake" }));
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      release();
      await vi.waitFor(() => expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual([]));
      expect(starts).toEqual([expect.stringContaining("normal wake")]);
    } finally { release(); await daemon.stop(); }
  });

  it("wakes an unregistered marked bot on reconnect using current warmup config", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-marked-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "marked"));
    const sockets: FakeSocket[] = [];
    const starts: string[] = [];
    const configs: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "marked", name: "Maia", discriminator: "6751", runtime: "codex", modelName: "gpt-5" }] });
      }
      if (String(input).includes("/resync-wakes")) {
        return Response.json({ attempted: 0, markedBotIds: ["marked"] });
      }
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({});
    }));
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
      expect(sockets[0].sent.map(frame => JSON.parse(frame)).filter(frame => frame.type === "ready").at(-1).runningAgents).toContain("marked");
    } finally { await daemon.stop(); }
  });

  it("wakes an idle in-memory marked session on WS reconnect without double-waking an active bot", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-sleep-"));
    startupSweepDirs.push(root);
    for (const id of ["idle_marked", "busy_marked"]) mkdirSync(join(root, id));
    const sockets: FakeSocket[] = [];
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    const sessions = new Map<string, DaemonFakeSession>();
    let resyncMarked: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) {
        return Response.json({
          bots: ["idle_marked", "busy_marked"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
        });
      }
      if (String(input).includes("/resync-wakes")) {
        return Response.json({ attempted: 0, markedBotIds: resyncMarked });
      }
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({});
    }));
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
        sockets[0].emit("message", JSON.stringify({
          type: "agent:event", agentId: id,
          config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
          launchId: `init_${id}`, prompt: `initial ${id}`,
        }));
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
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-marked-dedupe-"));
    startupSweepDirs.push(root);
    for (const id of ["restarted", "woken"]) mkdirSync(join(root, id));
    const filePath = join(root, "interrupted-turns.json");
    writeFileSync(filePath, JSON.stringify([{ agentId: "restarted", sessionId: null, interruptedAt: Date.now() }]));
    const sockets: FakeSocket[] = [];
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string }> = [];
    let releaseResync!: () => void;
    const resyncGate = new Promise<void>(resolve => { releaseResync = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) {
        return Response.json({
          bots: ["restarted", "woken"].map(id => ({ id, name: id, discriminator: "0001", runtime: "codex" })),
        });
      }
      if (String(input).includes("/resync-wakes")) {
        await resyncGate;
        return Response.json({ attempted: 0, markedBotIds: ["restarted", "woken"] });
      }
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({});
    }));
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
      sockets[0].emit("message", JSON.stringify({
        type: "agent:wake", agentId: "woken",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "live_wake", unreadNotice: { channel: "/demo#1234/general", latestSeq: 4 },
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
    const root = mkdtempSync(join(tmpdir(), "daemon-recover-marked-cancel-"));
    startupSweepDirs.push(root);
    const sockets: FakeSocket[] = [];
    const starts = vi.fn();
    let release!: () => void;
    let enrolling = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "a", name: "A", discriminator: "0001", runtime: "codex" }] });
      }
      if (String(input).includes("/resync-wakes")) {
        return Response.json({ attempted: 0, markedBotIds: ["a"] });
      }
      if (String(input).includes("/enroll-agent")) { enrolling = true; await gate; return Response.json({ runnerKey: "runner_test" }); }
      return Response.json({});
    }));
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-onboarding-context-"));
    startupSweepDirs.push(workingDirectoryBase);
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_lead", name: "Lead", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));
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
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_lead",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "onboard-lead",
        prompt: "Lead briefing",
        includeRecentContext: true,
      }));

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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-timeline-provider-"));
    startupSweepDirs.push(workingDirectoryBase);
    for (const agentId of ["bot_codex", "bot_claude", "bot_unknown"]) {
      mkdirSync(join(workingDirectoryBase, agentId));
    }
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      return Response.json({ bots: [] });
    }));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_timeline_provider",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, runtimeConfig) => fullFakeDriver(runtimeConfig?.runtime ?? "claude"),
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
    });

    const wake = (agentId: string, runtime: "claude" | "codex", latestSeq: number) => {
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId,
        config: { version: 1, runtime, model: { kind: "default" }, mode: { kind: "default" } },
        launchId: `launch_${agentId}`,
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
      }));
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-provider-telemetry-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));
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
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: backendId, model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end", sessionId: "test-session" });

      const frames = () => sockets[0]!.sent.map((frame) => JSON.parse(frame) as any);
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
        const switched = vi.spyOn(AgentProcessManager.prototype, "agentBackendId").mockReturnValue("codex");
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-pi-telemetry-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Pi Bot", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_pi_telemetry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: backendId }],
      driverFor: () => fullFakeDriver(backendId),
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: backendId, model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_pi",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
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

      const frames = () => sockets[0]!.sent.map((frame) => JSON.parse(frame) as any);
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-telemetry-failure-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_telemetry_failure",
      serverUrl: "http://server.invalid",
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
      logger,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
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
    const realFetch = globalThis.fetch;
    const sockets: FakeSocket[] = [];
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    let now = 1_000;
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001", runtime: "mock" }] });
      }
      if (url.includes("/daemon/follow")) {
        return Response.json({
          follows: {
            bot_1: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
          },
        });
      }
      return Response.json({ attempted: 0 });
    }));

    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: () => {
        const s = daemonFakeSession();
        sessions.push(s);
        return s;
      },
      capabilities: ["send"],
      channelFollowClock: {
        now: () => now,
        setTimer: (callback, delay) => {
          const timer = { callback, delay, cancelled: false, unref() {} };
          timers.push(timer);
          return timer as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (handle) => {
          const index = timers.findIndex((timer) => timer === (handle as unknown));
          if (index >= 0) timers[index]!.cancelled = true;
        },
      },
    });

    const sentFrames = () => sockets[0]!.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);
    const wakeAcked = (launchId: string) => sentFrames().some((frame) =>
      frame.type === "agent_wake_ack" && frame.launchId === launchId && frame.status === "ok");
    const stopAcked = () => sentFrames().some((frame) =>
      frame.type === "agent_stopped_ack" && frame.agentId === "bot_1" && frame.status === "ok");
    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));

    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(timers.length).toBeGreaterThanOrEqual(1));
      expect(timers[0]!.delay).toBe(5 * 60_000);

      // First watchdog fire -> delivers follow prompt; after turn ends, arms at 15m.
      timers[0]!.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(1));
      expect(followDeliveries()[0]).toEqual(["bot_1", expect.objectContaining({
        text: expect.stringContaining("/demo#1234/general"),
      })]);
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(timers.at(-1)?.delay).toBe(15 * 60_000));

      // Incoming wake on followed channel resets backoff back to 5m once idle again.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 11 },
      }));
      await vi.waitFor(() => expect(wakeAcked("launch_1")).toBe(true));
      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(timers.at(-1)?.delay).toBe(5 * 60_000));

      // agent:stop cancels local follow timer.
      const beforeStopTimer = timers.at(-1)!;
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
    const realFetch = globalThis.fetch;
    const sockets: FakeSocket[] = [];
    const timers: Array<{ callback: () => void; delay: number; cancelled: boolean }> = [];
    let now = 1_000;
    const deliver = vi.spyOn(AgentProcessManager.prototype, "deliver");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_err", name: "BotErr", discriminator: "0002", runtime: "mock" }] });
      }
      if (url.includes("/daemon/follow")) {
        return Response.json({
          follows: {
            bot_err: [{ channelId: "c1", channel: "/demo#1234/general", updatedAt: "2026-12-04T06:00:00.000Z" }],
          },
        });
      }
      return Response.json({ attempted: 0 });
    }));

    const sessions: DaemonFakeSession[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_err",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: () => {
        const s = daemonFakeSession();
        sessions.push(s);
        return s;
      },
      capabilities: ["send"],
      channelFollowClock: {
        now: () => now,
        setTimer: (callback, delay) => {
          const timer = { callback, delay, cancelled: false, unref() {} };
          timers.push(timer);
          return timer as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (handle) => {
          const index = timers.findIndex((timer) => timer === (handle as unknown));
          if (index >= 0) timers[index]!.cancelled = true;
        },
      },
    });

    const followDeliveries = () => deliver.mock.calls.filter(([, message]) =>
      typeof message.id === "string" && message.id.includes(":follow:"));
    const activeTimers = () => timers.filter((timer) => !timer.cancelled);
    const fireFailedTurn = async (turnId: string) => {
      await sessions[0]!.fire("agent_event", {
        type: "turn_completed",
        turnId,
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
      await fireFailedTurn("fail-1");
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(15 * 60_000);

      // Failure #2 -> backoff advances to 30m.
      const t2 = activeTimers()[0]!;
      t2.cancelled = true;
      t2.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(2));
      await fireFailedTurn("fail-2");
      await vi.waitFor(() => expect(activeTimers()).toHaveLength(1));
      expect(activeTimers()[0]!.delay).toBe(30 * 60_000);

      // Failure #3 -> circuit breaker trips; no 4th timer is armed.
      const t3 = activeTimers()[0]!;
      t3.cancelled = true;
      t3.callback();
      await vi.waitFor(() => expect(followDeliveries()).toHaveLength(3));
      await fireFailedTurn("fail-3");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(activeTimers()).toHaveLength(0);
      expect(followDeliveries()).toHaveLength(3);

      // Clean turn after an incoming wake clears the circuit breaker and re-arms at 5m.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_err",
        config: { version: 1, runtime: "mock", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_recover",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 12 },
      }));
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-self-sleep-"));
    startupSweepDirs.push(workingDirectoryBase);
    // The real driver SDK prepares the agent directory before session_started.
    // This test uses a fake session, so reproduce that precondition explicitly.
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_self_sleep",
      serverUrl: "http://server.invalid",
      sessionFactory: capturingSessionFactory(sessions),
      workingDirectoryBase,
      onSelfSleep,
      selfSleepClock: clock,
    });
    const wake = (seq: number) => sockets[0]!.emit("message", JSON.stringify({
      type: "agent:wake",
      agentId: "bot_1",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: `launch_${seq}`,
      unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: seq },
    }));
    const sentFrames = () => sockets[0]!.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);
    const wakeAckCount = (seq: number) => sentFrames()
      .filter((frame) => frame.type === "agent_wake_ack" && frame.launchId === `launch_${seq}` && frame.status === "ok")
      .length;
    const activityCount = (state: "running" | "idle") => sentFrames()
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
    const root = mkdtempSync(join(tmpdir(), "daemon-diagnostic-sources-"));
    startupSweepDirs.push(root);
    const onDiagnosticSources = vi.fn();
    vi.stubEnv("ALOOK_FSM_TRACE", "");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [] })));

    const daemon = await createDaemon({
      machineKey: "cmk_diagnostics_sources",
      serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x",
      webSocketFactory: factory(sockets) as any,
      runtimeReport: [],
      driverFor: () => fakeDriver,
      capabilities: [],
      fsmTraceDir: root,
      statusFilePath: join(root, "status.json"),
      onDiagnosticSources,
    } as Parameters<typeof createDaemon>[0]);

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
    const root = mkdtempSync(join(tmpdir(), "daemon-status-clock-"));
    startupSweepDirs.push(root);
    const statusFilePath = join(root, "status.json");
    const projectionTimes: number[] = [];
    let nowMs = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => ++nowMs);
    vi.spyOn(AgentProcessManager.prototype, "statusProjection").mockImplementation((sampledNowMs) => {
      projectionTimes.push(sampledNowMs);
      return [];
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [] })));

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
    const root = mkdtempSync(join(tmpdir(), "daemon-status-summary-"));
    startupSweepDirs.push(root);
    const statusFilePath = join(root, "status.json");
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL) => {
      if (String(url).includes("/api/community/daemon/bots")) {
        return Response.json({
          bots: [
            { id: "bot_1", name: "One", discriminator: "0001" },
            { id: "bot_2", name: "Two", discriminator: "0002" },
          ],
        });
      }
      return Response.json({});
    }));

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
    const root = mkdtempSync(join(tmpdir(), "daemon-status-running-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "bot_1"));
    mkdirSync(join(root, "bot_2"));
    const statusFilePath = join(root, "status.json");
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/community/daemon/bots")) {
        return Response.json({
          bots: [
            { id: "bot_1", name: "One", discriminator: "0001" },
            { id: "bot_2", name: "Two", discriminator: "0002" },
          ],
        });
      }
      if (url.includes("/api/community/daemon/enroll-agent")) {
        return Response.json({ runnerKey: "runner_test" });
      }
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_status_running",
      sessionFactory: capturingSessionFactory(sessions),
      statusFilePath,
      workingDirectoryBase: root,
      tickIntervalMs: 1_000_000,
    });
    const summary = () => JSON.parse(readFileSync(statusFilePath, "utf8")).agentSummary;
    const wake = (agentId: string, latestSeq: number) => sockets[0].emit("message", JSON.stringify({
      type: "agent:wake",
      agentId,
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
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
    const root = mkdtempSync(join(tmpdir(), "daemon-status-deferred-roster-"));
    startupSweepDirs.push(root);
    mkdirSync(join(root, "bot_1"));
    const statusFilePath = join(root, "status.json");
    let allowRoster = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/community/daemon/bots")) {
        return allowRoster
          ? Response.json({ bots: [{ id: "bot_1", name: "One", discriminator: "0001" }] })
          : Response.json({ error: "unavailable" }, { status: 503 });
      }
      if (url.includes("/api/community/daemon/enroll-agent")) {
        return Response.json({ runnerKey: "runner_test" });
      }
      return Response.json({ attempted: 0 });
    }));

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
      sockets[0].emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/api/community/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }],
        });
      }
      return Response.json({ attempted: 0 });
    }));
    const daemon = await createDaemon({
      machineKey: "cmk_diagnostics",
      serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x",
      webSocketFactory: factory(sockets) as any,
      runtimeReport: [],
      driverFor: () => fakeDriver,
      capabilities: [],
      handleDiagnosticCommand,
      reportDiagnosticFailure,
    } as Parameters<typeof createDaemon>[0]);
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
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [] })));
    const daemon = await createDaemon({
      machineKey: "cmk_remote_stop",
      serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x",
      webSocketFactory: factory(sockets),
      runtimeReport: [],
      driverFor: () => fakeDriver,
      capabilities: [],
      onStopRequested,
    } as Parameters<typeof createDaemon>[0]);
    sockets[0].emit("open");
    await vi.waitFor(() => expect(sockets[0].sent.map((frame) => JSON.parse(frame)))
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
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [] })));
    const daemon = await createDaemon({ machineKey: "cmk_refresh_fixture", serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x", webSocketFactory: factory(sockets), runtimeReport: [],
      driverFor: () => fakeDriver, capabilities: [], handleRefresh,
    } as Parameters<typeof createDaemon>[0]);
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
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [] })));
    const daemon = await createDaemon({
      machineKey: "cmk_self_update",
      serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x",
      webSocketFactory: factory(sockets) as any,
      runtimeReport: [],
      driverFor: () => fakeDriver,
      capabilities: [],
      handleSelfUpdate,
    } as Parameters<typeof createDaemon>[0]);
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
    const startCalls = (fakeDriver.start as ReturnType<typeof vi.fn>).mock.calls.length;
    const stopCalls = (fakeDriver.stop as ReturnType<typeof vi.fn>).mock.calls.length;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return url.includes("/api/community/daemon/bots")
        ? Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] })
        : Response.json({ attempted: 0 });
    }));
    const daemon = await createDaemon({
      machineKey: "cmk_diagnostics_failure",
      serverUrl: "http://localhost:9999",
      serverWsUrl: "ws://x",
      webSocketFactory: factory(sockets) as any,
      runtimeReport: [],
      driverFor: () => fakeDriver,
      capabilities: [],
      handleDiagnosticCommand: handler,
      reportDiagnosticFailure,
    } as Parameters<typeof createDaemon>[0]);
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
    expect((fakeDriver.start as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(startCalls);
    expect((fakeDriver.stop as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(stopCalls);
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
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [], attempted: 0 })));
    const backends = ["cursor", "cursor-sdk", "copilot", "qoder", "agy"] as const;
    const reader = vi.fn(async (_backend: string) => ({ status: "available" as const, sourceEpoch: "A".repeat(22), planName: "Pro", freshForSeconds: 300, limits: [] }));
    const daemon = await makeTestDaemon(sockets, { machineKey: "cmk_machine_plans", runtimeReport: [...backends.map((id) => ({ id, status: "healthy" as const })), { id: "pi", status: "healthy" as const }],
      driverFor: () => fakeDriver, providerQuotaReader: reader });
    try {
      reader.mockClear();
      sockets[0].emit("open");
      const quotaFrames = () => sockets[0].sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "ready" && frame.providerQuotas?.length);
      await vi.waitFor(() => expect(quotaFrames()).toHaveLength(backends.length));
      expect(quotaFrames().every((frame) => frame.providerQuotas.length === 1)).toBe(true);
      expect(reader.mock.calls.map((args) => args[0]).sort()).toEqual([...backends].sort());
      expect(fakeDriver.start).not.toHaveBeenCalled();
    } finally { await daemon.stop(); }
  });

  it("ages saved quota on reconnect and never refreshes other backends when one machine read fails", async () => {
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ bots: [], attempted: 0 })));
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
      const ready = () => sockets[0].sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "ready");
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-agy-auth-backoff-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_1", name: "Agy Bot", discriminator: "0001" }] });
      }
      return Response.json({ attempted: 0 });
    }));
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
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "agy", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_fail",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }));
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
    const ctx = await setup({ activityReassertMs: 500 }, "codex");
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
    vi.spyOn(DailyTokenUsageStore.prototype, "record").mockImplementation(async function (...args) {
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
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(async function (...args) {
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
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(async function (...args) {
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
    }, "codex");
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
    const windowSpy = vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(async function (...args) {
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
    vi.spyOn(DailyTokenUsageStore.prototype, "usageWindow").mockImplementation(async function (...args) {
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/enroll-agent")) {
        enrolling.resolve();
        await enroll.promise;
        return Response.json({ runnerKey: "runner_test" });
      }
      return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }], attempted: 0 });
    }));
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
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("asks a woken agent to pull unread messages without exposing the selected channel", async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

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
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "agy-working-coverage-"));
    startupSweepDirs.push(workingDirectoryBase);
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
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).includes("/enroll-agent")
      ? Response.json({ runnerKey: "rk_agy_coverage" }) : Response.json({ bots: [{ id: "bot_agy", name: "AGY", discriminator: "0001" }] })));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_agy_coverage", serverUrl: "http://server.invalid", runtimeReport: [{ id: "agy" }],
      driverFor: () => ({ id: "agy" } as Driver), providerQuotaReader: async () => null,
      workingDirectoryBase, agentCliPath: process.execPath, logger,
    });
    const wake = (seq: number) => sockets[0]!.emit("message", JSON.stringify({
      type: "agent:wake", agentId: "bot_agy", launchId: `agy_${seq}`,
      config: { version: 1, runtime: "agy", model: { kind: "default" }, mode: { kind: "default" } },
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq },
    }));
    const acked = (seq: number) => sockets[0]!.sent.map((frame) => JSON.parse(frame)).some((frame) =>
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
      await vi.waitFor(() => expect(sockets[0]!.sent.map((frame) => JSON.parse(frame)).some((frame) => frame.type === "agent_activity" && frame.state === "running")).toBe(true));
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
      await vi.waitFor(() => expect(sockets[0]!.sent.map((frame) => JSON.parse(frame)).some((frame) =>
        frame.type === "agent_activity" && frame.agentId === "bot_agy" && frame.state === "idle")).toBe(true));
    } finally { await daemon.stop(); }
    expect(pid).toEqual(expect.any(Number));
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("keeps every working unread covered while coalescing wake bursts into one real session delivery", async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_working_coverage" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const channel = "/demo#1234/general";
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "working-unread-coverage-"));
    startupSweepDirs.push(workingDirectoryBase);
    // The real driver SDK prepares this directory before session_started. This
    // test uses a fake session, so reproduce that precondition explicitly.
    mkdirSync(join(workingDirectoryBase, "bot_working"));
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
    const wake = (seq: number) => sockets[0].emit("message", JSON.stringify({
      type: "agent:wake",
      agentId: "bot_working",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      launchId: `launch_${seq}`,
      unreadNotice: { kind: "unread_notice", channel, latestSeq: seq },
    }));
    const wakeAcked = (seq: number) => sockets[0].sent.map((frame) => JSON.parse(frame)).some(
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
    global.fetch = vi.fn(async (url: string | URL) => {
      if (String(url).includes("/enroll-agent")) {
        enrollStarted = true;
        await enrollGate;
        return new Response(JSON.stringify({ runnerKey: "rk_unobserved_replay" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "unobserved-wake-replay-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_replay"));
    const starts: Array<{ id: string; text: string }> = [];
    const sends: Array<{ id: string; text: string; sequence?: number }> = [];
    let stopCount = 0;
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_unobserved_replay",
      workingDirectoryBase,
      sessionFactory: () => daemonFakeSession({
        onStart: (input) => starts.push(input),
        onSend: (input) => sends.push(input),
        onStop: () => { stopCount += 1; },
        enforceCommandIdempotency: true,
      }),
    });
    const wake = (channel: string, latestSeq: number, launchId: string) => sockets[0].emit("message", JSON.stringify({
      type: "agent:wake",
      agentId: "bot_replay",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      launchId,
      unreadNotice: { kind: "unread_notice", channel, latestSeq },
    }));
    const wakeAcked = (launchId: string) => sockets[0].sent.map((frame) => JSON.parse(frame)).some(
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
      const pullC1 = credentialProxyHarness.onInboxPullStart?.("bot_replay");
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
    global.fetch = vi.fn(async (url: string | URL) => {
      if (String(url).includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_pull_owner" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "timeline-pull-owner-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"));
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
      sockets[0].emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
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
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_retry" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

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
        sockets[0].emit(
          "message",
          JSON.stringify({
            type: "agent:wake",
            agentId: "bot_retry",
            config: { version: 1, runtime: "cursor", model: { kind: "default" }, mode: { kind: "default" } },
            launchId,
            unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
          }),
        );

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
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_1" }), { status: 200 });
      }
      // Bots warmup — no bots needed, this test seeds botsById directly via bot:added.
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_log",
      sessionFactory: () => daemonFakeSession(),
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

    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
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
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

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
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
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
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_2",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l2",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 2 },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(seenConfigs).toContainEqual(
      expect.objectContaining({ agentName: "Bot Two", agentHandle: "@Bot Two#1111" }),
    );

    await daemon.stop();
  });

  it("logs cold-start warmup success with the bot count", async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ bots: [{ id: "b1", name: "n" }] }), { status: 200 })) as unknown as typeof fetch;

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
    const base = mkdtempSync(join(tmpdir(), "daemon-audit-outbox-"));
    startupSweepDirs.push(base);
    const completion = {
      eventId: "bae_process_rebuild",
      occurredAt: "2026-08-25T12:00:00.000Z",
    };
    const timelineDirFor = (agentId: string) => join(base, agentId, ".context_timeline");
    mkdirSync(join(base, "bot_1"));
    const recorder = createTimelineRecorder({ timelineDirFor });
    expect(recorder.forgetSession("bot_1", "reset_session", "sess-old", completion)).toBe(true);
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }],
    }), { status: 200 })) as unknown as typeof fetch;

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
    const firstFrame = firstSockets[0].sent.map((raw) => JSON.parse(raw)).find(
      (frame) => frame.type === "bot_audit_event",
    );
    expect(firstFrame).toMatchObject({ ...completion, agentId: "bot_1" });
    await firstDaemon.stop();

    const rebuiltSockets: FakeSocket[] = [];
    const rebuiltDaemon = await start(rebuiltSockets);
    const replay = rebuiltSockets[0].sent.map((raw) => JSON.parse(raw)).find(
      (frame) => frame.type === "bot_audit_event",
    );
    expect(replay).toEqual(firstFrame);
    rebuiltSockets[0].emit("message", JSON.stringify({
      type: "bot_audit_event_ack",
      eventId: completion.eventId,
    }));
    expect(createTimelineRecorder({ timelineDirFor }).pendingIdleResetEvents("bot_1")).toEqual([]);
    await rebuiltDaemon.stop();
  });

  it("logs enrollAgent's failure branch (bot known, enroll HTTP call fails)", async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ error: "server exploded" }), { status: 500 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_enroll_fail",
      logger,
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One" }));
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(
      logger.calls.warn.some(([, m, d]) => m === "agent enroll failed" && (d[0] as any).agentId === "bot_1"),
    ).toBe(true);
    await daemon.stop();
  });

  it("preserves status and bounded text when enroll-agent returns a non-JSON error", async () => {
    global.fetch = vi.fn(async (url: string | URL) => {
      if (String(url).includes("/enroll-agent")) {
        return new Response("upstream overloaded", { status: 503 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const sockets: FakeSocket[] = [];
    const logger = stubLogger();
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_enroll_text_error",
      logger,
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_text", name: "Bot Text" }));
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_text",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l_text",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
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
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (href.includes("/resync-wakes")) {
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer cmk_resync");
        return new Response(JSON.stringify({ attempted: 2 }), { status: 200 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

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
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/resync-wakes")) {
        return new Response("boom", { status: 500 });
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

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
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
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
    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) return new Response(JSON.stringify({ runnerKey: "rk_1" }), { status: 200 });
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    // A persistent, stdin-capable driver stays `running` after session_init
    // without emitting turn_end — so the agent sits in a STEADY working state,
    // which is exactly the window 2b exercises.
    const sessions: DaemonFakeSession[] = [];
    let commandId: string | undefined;
    const persistentDriver = {
      id: "codex",
      lifecycle: { kind: "persistent", start: "immediate", exit: "natural", inFlightWake: "queue" } as never,
      session: { recovery: "resume_or_fresh" } as never,
      model: { detectedModelsVerifiedAs: "launchable", toLaunchSpec: () => ({ args: [] }) } as never,
      supportsStdinNotification: true,
      busyDeliveryMode: "direct",
      probe: () => ({ status: "healthy" as const, version: "test" }),
      spawn: async () => {
        const proc = new EventEmitter() as unknown as { kill: () => void; stdin: unknown };
        (proc as unknown as { kill: () => void }).kill = () => {};
        return { process: proc as never };
      },
      parseLine: () => [],
      encodeStdinMessage: () => null,
      buildSystemPrompt: () => "",
    } as unknown as Driver;

    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-heartbeat-"));
    startupSweepDirs.push(workingDirectoryBase);
    // Real driver sessions create the per-agent directory before the timeline
    // records session_started; this fake session must establish it explicitly.
    mkdirSync(join(workingDirectoryBase, "bot_1"));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_hb",
      workingDirectoryBase,
      driverFor: () => persistentDriver,
      sessionFactory: () => {
        const session = daemonFakeSession({
          establish: false,
          emitTurnStarted: false,
          onStart: (input) => { commandId = input.id; },
        });
        sessions.push(session);
        return session;
      },
      tickIntervalMs: 1_000_000, // park the stall/hibernation loop out of the way
    });
    sockets[0].emit("open");
    sockets[0].emit("message", JSON.stringify({ type: "bot:added", botId: "bot_1", name: "Bot One", discriminator: "4821" }));
    sockets[0].emit(
      "message",
      JSON.stringify({
        type: "agent:wake",
        agentId: "bot_1",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "l1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 1 },
      }),
    );
    const activityFrames = () =>
      sockets[0].sent.map((s) => JSON.parse(s)).filter((f: any) => f.type === "agent_activity");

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
      sockets[0].sent.map((s) => JSON.parse(s)).filter((f: { type?: string }) =>
        f.type === "agent_typing" || f.type === "agent_typing_stop",
      ),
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
    expect(deriveAuditLogSubcommand("/api/community/messages/resolve/reactions/%F0%9F%91%8D", "PUT")).toBe("reactAdd");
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
    expect(deriveAuditLogSubcommand("/api/community/messages/m1/reactions/x", "PUT")).toBe("reactAdd");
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
        text: "[REDACTED_EMAIL]",
        triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
        spans: [{ start: 0, end: 16, filterId: "builtin.emails", filterName: "Email addresses" }],
      });
      const configFile = join(workingDirectoryBase, "inactive", "pii", "pipelines.json");
      const configuration = readFileSync(configFile, "utf8");
      expect(await manage("preview", { action: "preview", text: "person@company.cn", expectedRevision: 0 }))
        .toMatchObject({ status: "complete", output: "[REDACTED_EMAIL]" });
      expect(readFileSync(configFile, "utf8")).toBe(configuration);
      expect(JSON.stringify(logger.calls)).not.toContain("person@company.cn");
      expect(JSON.stringify(logger.calls)).not.toContain("[REDACTED_EMAIL]");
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
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-memory-commit-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_1"), { recursive: true });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("/enroll-agent")) return Response.json({ runnerKey: "runner_test" });
      if (String(input).includes("/daemon/bots")) return Response.json({ bots: [{ id: "bot_1", name: "Bot", discriminator: "0001" }] });
      return Response.json({ attempted: 0 });
    }));
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_commit", serverUrl: "http://server.invalid", sessionFactory: () => { const session = daemonFakeSession(); sessions.push(session); return session; },
      providerQuotaReader: async () => null, workingDirectoryBase,
    });
    const wake = (launchId: string, latestSeq: number) => sockets[0]!.emit("message", JSON.stringify({
      type: "agent:wake", agentId: "bot_1", config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      launchId, unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq },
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
});

describe("WeChat IM cold-start registration parity with Alook agent:wake", () => {
  it("registers bot with its real runtime/model/revision on cold WeChat inbound so subsequent Alook wakes never hit Conflicting runtime config", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-wx-wake-parity-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_wx"), { recursive: true });

    let pollCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_wx" });
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{
            id: "bot_wx",
            name: "WxBot",
            discriminator: "1234",
            runtime: "codex",
            modelName: "gpt-5.4",
            reasoningEffort: "high",
            runtimeConfigRevision: 0,
          }],
        });
      }
      if (url.includes("/daemon/im-triggers")) {
        return Response.json({ triggers: [] });
      }
      if (url.includes("/daemon/im-deliveries")) {
        return Response.json({ ok: true });
      }
      if (url.includes("/ilink/bot/get_bot_qrcode")) {
        return Response.json({ qrcode: "qr_p1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/p1" });
      }
      if (url.includes("/ilink/bot/get_qrcode_status")) {
        return Response.json({
          status: "confirmed",
          bot_token: "wx_tok_p1",
          ilink_bot_id: "wxbot@im.bot",
          ilink_user_id: "user_wx_1",
          baseurl: "https://ilinkai.weixin.qq.com",
        });
      }
      if (url.includes("/ilink/bot/getupdates")) {
        pollCount += 1;
        if (pollCount === 1) {
          return Response.json({
            ret: 0,
            get_updates_buf: "buf_1",
            msgs: [{
              message_id: "wx_msg_1",
              from_user_id: "user_wx_1",
              message_type: 1,
              context_token: "ctx_1",
              item_list: [{ type: 1, text_item: { text: "hello from wechat" } }],
            }],
          });
        }
        await new Promise((r) => setTimeout(r, 80));
        return Response.json({ ret: 0, get_updates_buf: "buf_1", msgs: [] });
      }
      return Response.json({ attempted: 0 });
    }));

    const receivedInputs: string[] = [];
    const seenDriverRuntimes: string[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_wx_parity",
      serverUrl: "http://server.invalid",
      // Intentionally put "claude" first to verify cold WeChat delivery uses botMeta.runtime ("codex"), not runtimeReport[0].
      runtimeReport: [{ id: "claude" }, { id: "codex" }],
      driverFor: (_agentId, cfg) => {
        seenDriverRuntimes.push(cfg.runtime);
        return fullFakeDriver(cfg.runtime);
      },
      sessionFactory: () => {
        const session = daemonFakeSession({
          onStart: (input) => { receivedInputs.push(input.text); },
          onSend: (input) => { receivedInputs.push(input.text); },
        });
        sessions.push(session);
        return session;
      },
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
});

describe("Track 2B unified read-only pre-pull & per-bot --ack beacon", () => {
  it("inlines unread messages on cold wake with a 4-char [ack:<id>] beacon (zero background ack) and expands --ack into ackCursors on proxy send", async () => {
    const sockets: FakeSocket[] = [];
    const sessions: DaemonFakeSession[] = [];
    const receivedInputs: string[] = [];
    const sendPayloads: Array<Record<string, unknown>> = [];
    const order: string[] = [];

    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-jit-pull-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_jit"), { recursive: true });

    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/community/channels/resolve/messages" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => { raw += String(chunk); });
        req.on("end", () => {
          order.push("upstream_send");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          sendPayloads.push(parsed);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            state: "sent",
            message: { seq: "#11", channel: "/demo#1234/general" },
            ackApplied: [{ channel: "/demo#1234/general", seq: 10 }],
          }));
        });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${upstreamPort}`;
    const realFetch = globalThis.fetch;

    let capturedVoucher = "";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:") && !url.startsWith(serverUrl)) {
        return realFetch(input, init);
      }
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_jit", name: "JitBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) {
        return Response.json({ runnerKey: "runner_jit" });
      }
      if (url.includes("/api/community/users/me/inbox/pull")) {
        order.push("jit_pull");
        return Response.json({
          messages: [
            {
              seq: "#10",
              channel: "/demo#1234/general",
              sender: "@gus#1813",
              content: { text: "ping jit" },
              time: "2026-12-01T10:00:00Z",
            },
          ],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_gen_1", seq: 10 }],
        });
      }
      if (url.includes("/api/community/users/me/inbox/ack")) {
        order.push("unexpected_bg_ack");
        return Response.json({ ok: true, applied: [], failed: [] });
      }
      if (url.includes("/daemon/im-triggers")) {
        return Response.json({ triggers: [] });
      }
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_jit",
      serverUrl,
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) {
          capturedVoucher = ctx.credentialProxy.broker.mint(
            ctx.agentId,
            "launch_jit_1",
            ctx.credentialProxy.capabilities,
            ctx.credentialProxy.runnerKey,
          ).voucher;
        }
        const session = daemonFakeSession({
          onStart: (input) => { receivedInputs.push(input.text); },
          onSend: (input) => { receivedInputs.push(input.text); },
        });
        sessions.push(session);
        return session;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_jit",
        config: {
          version: 1,
          runtime: "codex",
          model: { kind: "default" },
          mode: { kind: "default" },
        },
        launchId: "launch_jit_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 10 },
      }));

      await vi.waitFor(() => {
        expect(receivedInputs).toHaveLength(1);
      }, { timeout: 3000 });

      expect(receivedInputs[0]).toContain("ping jit");
      expect(receivedInputs[0]).not.toContain("Use `alook inbox pull`");
      const beaconMatch = /\[ack:([a-z0-9]{4})\]/.exec(receivedInputs[0]!);
      expect(beaconMatch).not.toBeNull();
      const beaconId = beaconMatch![1]!;
      expect(order).toEqual(["jit_pull"]);

      // Bot sends reply with `--ack <beaconId>` through credentialProxy; proxy strips `ack` and injects `ackCursors` in 1 request.
      const sendRes = await realFetch(`${daemon.proxyUrl}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/demo#1234/general", content: { text: "pong jit" }, ack: beaconId }),
      });

      expect(sendRes.status).toBe(200);
      expect(order).toEqual(["jit_pull", "upstream_send"]);
      expect(sendPayloads).toEqual([
        {
          channel: "/demo#1234/general",
          content: { text: "pong jit" },
          ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_gen_1", seq: 10 }],
        },
      ]);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("skips empty JIT pull without forging modelSeenSeq and falls back cleanly on pull error", async () => {
    const sockets: FakeSocket[] = [];
    const receivedInputs: string[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-jit-edge-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_edge"), { recursive: true });

    let pullCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_edge", name: "EdgeBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) {
        return Response.json({ runnerKey: "runner_edge" });
      }
      if (url.includes("/api/community/users/me/inbox/pull")) {
        pullCalls += 1;
        if (pullCalls === 1) {
          return Response.json({ messages: [], hasMore: false, markedCount: 2 });
        }
        return new Response("upstream error", { status: 503 });
      }
      if (url.includes("/daemon/im-triggers")) {
        return Response.json({ triggers: [] });
      }
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_edge",
      serverUrl: "http://server.invalid",
      sessionFactory: () => daemonFakeSession({
        onStart: (input) => { receivedInputs.push(input.text); },
        onSend: (input) => { receivedInputs.push(input.text); },
      }),
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      // Wake 1: pull returns empty (even with markedCount=2) -> must skip without delivering or forging modelSeenSeq.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_edge",
        config: {
          version: 1,
          runtime: "codex",
          model: { kind: "default" },
          mode: { kind: "default" },
        },
        launchId: "launch_empty_1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 20 },
      }));

      await vi.waitFor(() => expect(pullCalls).toBe(1), { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedInputs).toHaveLength(0);

      // Wake 2 for SAME seq #20: must be admitted (because seq #20 was NOT forged as modelSeen),
      // and 503 pull error must fall back cleanly to classic wake notice with `alook inbox pull`.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_edge",
        config: {
          version: 1,
          runtime: "codex",
          model: { kind: "default" },
          mode: { kind: "default" },
        },
        launchId: "launch_fallback_2",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 20 },
      }));

      await vi.waitFor(() => expect(receivedInputs).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(receivedInputs[0]).toContain("You have unread messages.");
      expect(receivedInputs[0]).toContain("Use `alook inbox pull` to read your messages.");
    } finally {
      await daemon.stop();
    }
  });

  it("defers JIT pull to dequeue for multi-batch queued wakes + private inbox (external IM & webhook), cancels covered wakes on ack, and keeps mid-pull arrivals", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-jit-queue-merge-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_q"), { recursive: true });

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
    const deliveredPrompts: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_q", name: "QueueBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) {
        return Response.json({ runnerKey: "runner_q" });
      }
      if (url.includes("/api/community/users/me/inbox/pull")) {
        pullCalls += 1;
        const unread = serverMessages.filter((m) => m.seqNum > readCursor);
        const maxSeq = unread.reduce((acc, m) => Math.max(acc, m.seqNum), 0);
        // On pull #1 (which reads #10 and #11), simulate #12 arriving WHILE pull #1 is in flight!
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
          sockets[0]!.emit("message", JSON.stringify({
            type: "agent:wake",
            agentId: "bot_q",
            config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
            launchId: "launch_q_12",
            unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 12 },
          }));
        }
        return Response.json({
          messages: unread.map(({ seq, channel, sender, content, time }) => ({ seq, channel, sender, content, time })),
          hasMore: false,
          markedCount: 1,
          ...(maxSeq > 0 ? { ackCursors: [{ channel: "/demo#1234/general", channelId: "ch_q_1", seq: maxSeq }] } : {}),
        });
      }
      if (url.includes("/api/community/users/me/inbox/ack")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { cursors: Array<{ channel: string; seq: number }> };
        for (const c of parsed.cursors) {
          if (c.seq > readCursor) readCursor = c.seq;
        }
        return Response.json({
          ok: true,
          applied: parsed.cursors.map((c) => ({ channel: c.channel, seq: c.seq })),
          failed: [],
        });
      }
      if (url.includes("/daemon/im-triggers")) {
        return Response.json({ triggers: [] });
      }
      return Response.json({ attempted: 0 });
    }));

    // Build a controllable queued session that exercises `prepareDeliveryBatch` at dequeue time
    // (mirroring LogicalSession's `next_turn_queue` / `safe_boundary_queue` contract).
    let activeTurn = false;
    let queuedMessages: Array<{ id: string; kind: "user"; text: string }> = [];
    let batchPreparer: ((msgs: readonly { id: string; kind: "user"; text: string }[]) => Promise<readonly { id: string; kind: "user"; text: string }[]>) | undefined;
    let emitEvent!: (evt: Record<string, unknown>) => void;
    let flushQueued!: () => Promise<void>;

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_q",
      serverUrl: "http://server.invalid",
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ prepareDeliveryBatch }) => {
        batchPreparer = prepareDeliveryBatch as typeof batchPreparer;
        const base = daemonFakeSession();
        let turnSeq = 0;
        let established = false;
        emitEvent = (evt) => { void base.fire("agent_event", evt); };
        const deliverBatch = async (raw: Array<{ id: string; kind: "user"; text: string }>) => {
          const resolved = batchPreparer ? [...await batchPreparer(raw)] : raw;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: raw.at(-1)!.id };
          activeTurn = true;
          const turnId = `turn_${++turnSeq}`;
          deliveredPrompts.push(resolved.map((m) => m.text).join("\n\n"));
          if (!established) {
            established = true;
            await base.fire("runtime_event", { kind: "session_init", sessionId: "test-session" });
          }
          for (const m of resolved) {
            await base.fire("agent_event", { type: "command_accepted", commandId: m.id, turnId, delivery: "prompt" });
          }
          await base.fire("agent_event", { type: "turn_started", turnId, commandIds: resolved.map((m) => m.id) });
          return { status: "accepted" as const, delivery: "prompt" as const, commandId: resolved.at(-1)!.id, turnId };
        };
        flushQueued = async () => {
          activeTurn = false;
          if (queuedMessages.length === 0) return;
          const batch = queuedMessages;
          queuedMessages = [];
          await deliverBatch(batch);
        };
        base.start = (msg) => deliverBatch([msg as { id: string; kind: "user"; text: string }]);
        base.send = async (msg) => {
          if (activeTurn) {
            queuedMessages.push(msg as { id: string; kind: "user"; text: string });
            await base.fire("agent_event", { type: "command_queued", commandId: msg.id, reason: "runtime_busy" });
            return { status: "queued" as const, reason: "runtime_busy" as const, commandId: msg.id };
          }
          return deliverBatch([msg as { id: string; kind: "user"; text: string }]);
        };
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      // Turn 1: start bot with an event so it is actively working.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_q",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_q_init",
        prompt: "Initial Turn 1 work",
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      // While Turn 1 is active:
      // 1) Alook #10 arrives -> queued in session (ZERO JIT pull while queued!)
      serverMessages.push({
        seq: "#10",
        seqNum: 10,
        channel: "/demo#1234/general",
        sender: "@gus#1813",
        content: { text: "batch 1 alook msg" },
        time: "2026-12-01T11:30:01.000Z",
      });
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_q",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_q_10",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 10 },
      }));
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      // 2) External IM (private inbox agent:event) arrives -> queued behind Alook #10
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_q",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_q_im",
        prompt: '{"kind":"im","platform":"telegram","externalRef":"ext_tg_99","sender":"@alice","text":"ping from telegram"}',
      }));
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(2), { timeout: 3000 });

      // 3) Alook #11 arrives -> coalesced by WakeCoordinator (still ZERO JIT pull!)
      serverMessages.push({
        seq: "#11",
        seqNum: 11,
        channel: "/demo#1234/general",
        sender: "@gus#1813",
        content: { text: "batch 2 alook msg" },
        time: "2026-12-01T11:30:03.000Z",
      });
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_q",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_q_11",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 11 },
      }));

      // 4) Webhook (private inbox agent:event) arrives -> queued behind External IM
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_q",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_q_wh",
        prompt: "[Webhook: GitHub] PR #1620 opened by Elwira",
      }));
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      // End Turn 1 -> dequeue runs ONE JIT pull fetching BOTH #10 and #11,
      // merges them with External IM and Webhook into ONE single Turn 2 prompt!
      emitEvent({ type: "turn_completed", turnId: "turn_1", commandIds: [], result: { outcome: "completed" } });
      await flushQueued();
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(2), { timeout: 3000 });

      const turn2Prompt = deliveredPrompts[1]!;
      expect(pullCalls).toBe(1);
      expect(turn2Prompt).toMatch(/You have 2 new unread messages \[ack:[a-z0-9]{4}\]:/);
      expect(turn2Prompt).toContain("batch 1 alook msg");
      expect(turn2Prompt).toContain("batch 2 alook msg");
      expect(turn2Prompt).toContain("You have 1 marked message. Resolve it before going dark unless blocked.");
      expect(turn2Prompt).not.toContain("message mark list");
      expect(turn2Prompt).toContain('"platform":"telegram"');
      expect(turn2Prompt).toContain("[Webhook: GitHub] PR #1620 opened by Elwira");

      // Because pre-pull is read-only (zero background ack), readCursor stays 0 until the bot explicitly acks.
      // Simulate the bot completing Turn 2 after acking #11: #12 (12 > 11) MUST NOT be cancelled and delivers in Turn 3.
      expect(readCursor).toBe(0);
      readCursor = 11;
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(1); // still deferred until Turn 2 ends!

      emitEvent({ type: "turn_completed", turnId: "turn_2", commandIds: [], result: { outcome: "completed" } });
      await flushQueued();
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(deliveredPrompts[2]).toContain("arrived during pull 1");
      expect(deliveredPrompts[2]).toMatch(/\[ack:[a-z0-9]{4}\]/);

      // Wait briefly to confirm zero spurious extra wakes/pulls.
      await new Promise((r) => setTimeout(r, 80));
      expect(pullCalls).toBe(2);
      expect(queuedMessages).toHaveLength(0);
    } finally {
      await daemon.stop();
    }
  });

  it("preserves external IM and webhook in a mixed queued batch when Alook JIT pull returns empty", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-jit-mixed-empty-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_mix"), { recursive: true });

    let pullCalls = 0;
    const deliveredPrompts: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_mix", name: "MixBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_mix" });
      if (url.includes("/api/community/users/me/inbox/pull")) {
        pullCalls += 1;
        return Response.json({ messages: [], hasMore: false, markedCount: 2 });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    let activeTurn = false;
    let queuedMessages: Array<{ id: string; kind: "user"; text: string }> = [];
    let emitEvent!: (evt: Record<string, unknown>) => void;
    let flushQueued!: () => Promise<void>;

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_mix",
      serverUrl: "http://server.invalid",
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ prepareDeliveryBatch }) => {
        const base = daemonFakeSession();
        let turnSeq = 0;
        let established = false;
        emitEvent = (evt) => { void base.fire("agent_event", evt); };
        const deliverBatch = async (raw: Array<{ id: string; kind: "user"; text: string }>) => {
          const resolved = prepareDeliveryBatch ? [...await prepareDeliveryBatch(raw as never)] : raw;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: raw.at(-1)!.id };
          activeTurn = true;
          const turnId = `turn_${++turnSeq}`;
          deliveredPrompts.push(resolved.map((m) => m.text).join("\n\n"));
          if (!established) {
            established = true;
            await base.fire("runtime_event", { kind: "session_init", sessionId: "test-session" });
          }
          for (const m of resolved) {
            await base.fire("agent_event", { type: "command_accepted", commandId: m.id, turnId, delivery: "prompt" });
          }
          await base.fire("agent_event", { type: "turn_started", turnId, commandIds: resolved.map((m) => m.id) });
          return { status: "accepted" as const, delivery: "prompt" as const, commandId: resolved.at(-1)!.id, turnId };
        };
        flushQueued = async () => {
          activeTurn = false;
          if (queuedMessages.length === 0) return;
          const batch = queuedMessages;
          queuedMessages = [];
          await deliverBatch(batch);
        };
        base.start = (msg) => deliverBatch([msg as { id: string; kind: "user"; text: string }]);
        base.send = async (msg) => {
          if (activeTurn) {
            queuedMessages.push(msg as { id: string; kind: "user"; text: string });
            await base.fire("agent_event", { type: "command_queued", commandId: msg.id, reason: "runtime_busy" });
            return { status: "queued" as const, reason: "runtime_busy" as const, commandId: msg.id };
          }
          return deliverBatch([msg as { id: string; kind: "user"; text: string }]);
        };
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_mix",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_mix_init",
        prompt: "Turn 1",
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_mix",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_mix_empty",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/general", latestSeq: 5 },
      }));
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_mix",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_mix_im",
        prompt: '{"kind":"im","platform":"feishu","externalRef":"ext_fs_1","text":"keep me"}',
      }));
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:event",
        agentId: "bot_mix",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_mix_wh",
        prompt: "[Webhook: Linear] Issue updated",
      }));
      await vi.waitFor(() => expect(queuedMessages).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(0);

      emitEvent({ type: "turn_completed", turnId: "turn_1", commandIds: [], result: { outcome: "completed" } });
      await flushQueued();
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(2), { timeout: 3000 });

      expect(pullCalls).toBe(1);
      expect(deliveredPrompts[1]).not.toContain("You have unread messages");
      expect(deliveredPrompts[1]).not.toContain("You have 2 marked messages");
      expect(deliveredPrompts[1]).toContain('"platform":"feishu"');
      expect(deliveredPrompts[1]).toContain("[Webhook: Linear] Issue updated");
    } finally {
      await daemon.stop();
    }
  });

  it("runs unified read-only pre-pull with per-bot cumulative --ack beacons on both idle wake and mid-turn steer (zero background ack, zero bodiless steer)", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-jit-steer-skip-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_steer"), { recursive: true });

    const channel = "/demo#1234/general";
    const channelId = "ch_gen_steer";
    let serverReadSeq = 0;
    let pullCalls = 0;
    const allMessages: Array<{ seq: number; text: string }> = [{ seq: 10, text: "initial question" }];
    const bgAckCalls: number[] = [];
    const deliveredPrompts: string[] = [];

    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/community/channels/resolve/messages" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => { raw += String(chunk); });
        req.on("end", () => {
          const parsed = JSON.parse(raw) as {
            channel: string;
            ackCursors?: Array<{ channel: string; channelId?: string; seq: number }>;
          };
          const latestSeq = allMessages.at(-1)!.seq;
          const targetAck = (parsed.ackCursors ?? [])
            .filter((c) => c.channelId === channelId || c.channel === channel)
            .reduce((acc, c) => Math.max(acc, c.seq), 0);
          const effectiveSeen = Math.max(serverReadSeq, targetAck);
          if (latestSeq > effectiveSeen) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              state: "blocked",
              reason: "unaligned",
              unreadCount: latestSeq - effectiveSeen,
              latestSeq,
            }));
            return;
          }
          serverReadSeq = Math.max(serverReadSeq, effectiveSeen, latestSeq + 1);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            state: "sent",
            message: { seq: `#${latestSeq + 1}`, channel },
            ...(targetAck > 0 ? { ackApplied: [{ channel, seq: targetAck }] } : {}),
          }));
        });
        return;
      }
      if (req.url === "/api/community/users/me/inbox/pull" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => { raw += String(chunk); });
        req.on("end", () => {
          const parsed = raw ? (JSON.parse(raw) as {
            ackCursors?: Array<{ channel: string; seq: number }>;
            ackPulled?: boolean;
          }) : {};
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
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: unread.map((m) => ({
              seq: `#${m.seq}`,
              channel,
              sender: "@peer#0001",
              content: { text: m.text },
              time: "2026-12-07T08:00:00Z",
            })),
            hasMore: false,
            markedCount: 0,
            ackApplied: applied,
            ackFailed: [],
          }));
        });
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upstreamPort = (upstream.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${upstreamPort}`;
    const realFetch = globalThis.fetch;

    let capturedVoucher = "";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:") && !url.startsWith(serverUrl)) {
        return realFetch(input, init);
      }
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_steer", name: "SteerBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_steer" });
      if (url.includes("/api/community/users/me/inbox/pull")) {
        pullCalls += 1;
        const unread = allMessages.filter((m) => m.seq > serverReadSeq);
        return Response.json({
          messages: unread.map((m) => ({
            seq: `#${m.seq}`,
            channel,
            sender: "@peer#0001",
            content: { text: m.text },
            time: "2026-12-07T08:00:00Z",
          })),
          hasMore: false,
          markedCount: 0,
          ackCursors: unread.length > 0 ? [{ channel, channelId, seq: unread.at(-1)!.seq }] : [],
        });
      }
      if (url.includes("/api/community/users/me/inbox/ack")) {
        bgAckCalls.push(1);
        return Response.json({ ok: true, applied: [], failed: [] });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    let activeTurnId: string | null = null;
    let turnSeq = 0;
    let emitEvent!: (evt: Record<string, unknown>) => void;

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_steer_skip",
      serverUrl,
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        if (ctx.credentialProxy) {
          capturedVoucher = ctx.credentialProxy.broker.mint(
            ctx.agentId,
            "launch_steer_1",
            ctx.credentialProxy.capabilities,
            ctx.credentialProxy.runnerKey,
          ).voucher;
        }
        const base = daemonFakeSession();
        let established = false;
        emitEvent = (evt) => { void base.fire("agent_event", evt); };
        const deliver = async (raw: Array<{ id: string; kind: "user"; text: string }>, delivery: "prompt" | "steer") => {
          const resolved = prepareDeliveryBatch
            ? [...await prepareDeliveryBatch(raw as never, { delivery })]
            : raw;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: raw.at(-1)!.id };
          deliveredPrompts.push(resolved.map((m) => m.text).join("\n\n"));
          if (!established) {
            established = true;
            await base.fire("runtime_event", { kind: "session_init", sessionId: "steer-sess" });
          }
          const turnId = delivery === "steer" && activeTurnId ? activeTurnId : `turn_${++turnSeq}`;
          activeTurnId = turnId;
          for (const m of resolved) {
            await base.fire("agent_event", { type: "command_accepted", commandId: m.id, turnId, delivery });
          }
          if (delivery === "prompt") {
            await base.fire("agent_event", { type: "turn_started", turnId, commandIds: resolved.map((m) => m.id) });
          }
          return { status: "accepted" as const, delivery, commandId: resolved.at(-1)!.id, turnId };
        };
        base.start = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "prompt");
        base.send = (msg) => deliver(
          [msg as { id: string; kind: "user"; text: string }],
          activeTurnId ? "steer" : "prompt",
        );
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    const sendWake = (seq: number, launchId: string) => {
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_steer",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId,
        unreadNotice: { kind: "unread_notice", channel, latestSeq: seq },
      }));
    };

    try {
      sockets[0]!.emit("open");
      sendWake(10, "launch_steer_10");

      // Turn 1 starts via delivery="prompt": read-only pre-pull with beacon (ZERO background ack!).
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      expect(pullCalls).toBe(1);
      expect(serverReadSeq).toBe(0);
      expect(bgAckCalls).toEqual([]);
      expect(deliveredPrompts[0]).toContain("initial question");
      expect(deliveredPrompts[0]).not.toContain("Use `alook inbox pull`");
      const beacon1 = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[0]!)?.[1];
      expect(beacon1).toBeTruthy();

      // Peer posts #11 while Turn 1 is active: mid-turn steer ALSO runs read-only pre-pull,
      // deduplicates #10 (already delivered in Turn 1), and inlines ONLY #11 with a new beacon!
      allMessages.push({ seq: 11, text: "peer already replied" });
      sendWake(11, "launch_steer_11");
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(2), { timeout: 3000 });
      expect(pullCalls).toBe(2);
      expect(serverReadSeq).toBe(0);
      expect(bgAckCalls).toEqual([]);
      expect(deliveredPrompts[1]).toContain("peer already replied");
      expect(deliveredPrompts[1]).not.toContain("initial question");
      expect(deliveredPrompts[1]).not.toContain("Use `alook inbox pull`");
      const beacon2 = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[1]!)?.[1];
      expect(beacon2).toBeTruthy();
      expect(beacon2).not.toBe(beacon1);

      // Pre-steer send using OLD beacon1 sees effectiveSeen=10 < latestSeq=11 and is blocked as unaligned!
      const blockedRes = await realFetch(`${daemon.proxyUrl}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel, content: { text: "stale reply" }, ack: beacon1 }),
      });
      expect(blockedRes.status).toBe(200);
      expect(await blockedRes.json()).toEqual({
        state: "blocked",
        reason: "unaligned",
        unreadCount: 1,
        latestSeq: 11,
      });

      // Send with latest beacon2 aligns + sends in ONE single request!
      const sentRes = await realFetch(`${daemon.proxyUrl}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel, content: { text: "aligned reply" }, ack: beacon2 }),
      });
      expect(sentRes.status).toBe(200);
      expect(await sentRes.json()).toMatchObject({ state: "sent" });
      expect(serverReadSeq).toBeGreaterThanOrEqual(11);

      // Turn 1 ends -> idle. Next wake #12 starts Turn 2 with beacon3, and bot stays silent via single-request inbox pull --ack.
      const turn1Id = activeTurnId!;
      activeTurnId = null;
      emitEvent({ type: "turn_completed", turnId: turn1Id, commandIds: [], result: { outcome: "completed" } });

      allMessages.push({ seq: 13, text: "fresh idle turn" });
      sendWake(13, "launch_steer_13");
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(3), { timeout: 3000 });
      expect(pullCalls).toBe(3);
      expect(deliveredPrompts[2]).toContain("fresh idle turn");
      const beacon3 = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[2]!)?.[1];
      expect(beacon3).toBeTruthy();

      const silentPull = await realFetch(`${daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ ack: beacon3, ackPulled: true }),
      });
      expect(silentPull.status).toBe(200);
      expect(await silentPull.json()).toMatchObject({
        messages: [],
        ackApplied: [{ channel, seq: 13 }],
      });
      expect(serverReadSeq).toBe(13);
      expect(bgAckCalls).toEqual([]);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("does not enqueue or cumulatively swallow an unaccepted steer beacon when delivery never fires command_accepted", async () => {
    const sockets: FakeSocket[] = [];
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-unaccepted-beacon-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_unacc"), { recursive: true });

    const seenPullBodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += String(c); });
      req.on("end", () => {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        if (req.url === "/api/community/users/me/inbox/pull") {
          seenPullBodies.push(body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ messages: [], hasMore: false, markedCount: 0, ackApplied: [], ackFailed: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const serverUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const realFetch = globalThis.fetch;

    let pullStep = 0;
    let capturedVoucher = "";
    const deliveredPrompts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:") && !url.startsWith(serverUrl)) {
        return realFetch(input, init);
      }
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [{ id: "bot_unacc", name: "UnaccBot", discriminator: "1234", runtime: "codex" }],
        });
      }
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "runner_unacc" });
      if (url.includes("/api/community/users/me/inbox/pull")) {
        pullStep += 1;
        if (pullStep === 1) {
          return Response.json({
            messages: [{ seq: "#5", channel: "/demo#1234/ch-unaccepted", sender: "@gus#1813", content: { text: "dropped steer" }, time: "2026-12-10T00:00:00Z" }],
            hasMore: false,
            markedCount: 0,
            ackCursors: [{ channel: "/demo#1234/ch-unaccepted", channelId: "ch_u", seq: 5 }],
          });
        }
        return Response.json({
          messages: [{ seq: "#9", channel: "/demo#1234/ch-accepted", sender: "@gus#1813", content: { text: "real delivery" }, time: "2026-12-10T00:00:01Z" }],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/demo#1234/ch-accepted", channelId: "ch_a", seq: 9 }],
        });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    let attempt = 0;
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_unacc",
      serverUrl,
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        if (ctx.credentialProxy) {
          capturedVoucher = ctx.credentialProxy.broker.mint(
            ctx.agentId,
            "launch_unacc",
            ctx.credentialProxy.capabilities,
            ctx.credentialProxy.runnerKey,
          ).voucher;
        }
        const base = daemonFakeSession();
        let established = false;
        const deliver = async (raw: Array<{ id: string; kind: "user"; text: string }>, delivery: "prompt" | "steer") => {
          attempt += 1;
          const resolved = prepareDeliveryBatch ? [...await prepareDeliveryBatch(raw as never, { delivery })] : raw;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: raw.at(-1)!.id };
          deliveredPrompts.push(resolved.map((m) => m.text).join("\n\n"));
          if (!established) {
            established = true;
            await base.fire("runtime_event", { kind: "session_init", sessionId: "unacc-sess" });
          }
          if (attempt === 1) {
            // Prepare ran and allocated a beacon, then delivery fails BEFORE command_accepted!
            return {
              status: "rejected" as const,
              commandId: resolved[0]!.id,
              error: { category: "cancelled" as const, code: "turn_completed_before_command_acceptance", message: "cancelled", retryable: false },
            };
          }
          for (const m of resolved) {
            await base.fire("agent_event", { type: "command_accepted", commandId: m.id, turnId: "t2", delivery: "prompt" });
          }
          await base.fire("agent_event", { type: "turn_started", turnId: "t2", commandIds: resolved.map((m) => m.id) });
          return { status: "accepted" as const, delivery: "prompt" as const, commandId: resolved[0]!.id, turnId: "t2" };
        };
        base.start = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "prompt");
        base.send = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "steer");
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_unacc",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_u1",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/ch-unaccepted", latestSeq: 5 },
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      const droppedBeacon = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[0]!)?.[1];
      expect(droppedBeacon).toBeTruthy();

      // Next wake succeeds and accepts ch-accepted#9 with a second beacon.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_unacc",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_u2",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/ch-accepted", latestSeq: 9 },
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(2), { timeout: 3000 });
      const acceptedBeacon = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[1]!)?.[1];
      expect(acceptedBeacon).toBeTruthy();

      // Acking acceptedBeacon must ONLY include ch-accepted#9 — NEVER ch-unaccepted#5!
      const res = await realFetch(`${daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ ack: acceptedBeacon, ackPulled: true }),
      });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([
        {
          ackPulled: true,
          ackCursors: [{ channel: "/demo#1234/ch-accepted", channelId: "ch_a", seq: 9 }],
        },
      ]);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("does not trigger a mid-turn steer storm on truncated delivery (>20 messages) and keeps beacon ackable", async () => {
    const realFetch = globalThis.fetch;
    const seenPullBodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
        seenPullBodies.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: [], hasMore: false, markedCount: 0, ackApplied: parsed.ackCursors ?? [], ackFailed: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const unread21 = Array.from({ length: 21 }, (_, i) => ({
      channel: "/demo#1234/ch-burst",
      seq: `#${i + 1}`,
      sender: "@gus#1813",
      content: { text: `burst-${i + 1}` },
      time: "2026-12-10T10:00:00Z",
    }));

    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("http://127.0.0.1:") && !u.startsWith(upstreamUrl)) return realFetch(url, init);
      if (u.includes("/daemon/bots")) {
        return new Response(JSON.stringify({ bots: [{ id: "bot_trunc", name: "Trunc", discriminator: "0001", runtime: "codex" }] }), { status: 200 });
      }
      if (u.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_trunc" }), { status: 200 });
      }
      if (u.includes("/api/community/users/me/inbox/pull")) {
        return new Response(JSON.stringify({
          messages: unread21,
          hasMore: true,
          markedCount: 0,
          ackCursors: [{ channel: "/demo#1234/ch-burst", channelId: "ch_burst", seq: 21 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-trunc-no-storm-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_trunc"), { recursive: true });

    let capturedVoucher = "";
    const deliveredPrompts: string[] = [];
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_trunc",
      serverUrl: upstreamUrl,
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        if (ctx.credentialProxy) {
          const reg = ctx.credentialProxy.broker.mint(ctx.agentId, ctx.launchId ?? "l", ["send", "read"], ctx.credentialProxy.runnerKey);
          capturedVoucher = reg.voucher;
        }
        const base = daemonFakeSession();
        const deliver = async (batch: Array<{ id: string; kind: "user"; text: string }>, delivery: "prompt" | "steer") => {
          const resolved = prepareDeliveryBatch ? [...await prepareDeliveryBatch(batch as never, { delivery })] : batch;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: batch[0]!.id };
          deliveredPrompts.push(resolved[0]!.text);
          await base.fire("agent_event", { type: "command_accepted", commandId: resolved[0]!.id, turnId: "t1", delivery });
          if (delivery === "prompt") {
            await base.fire("agent_event", { type: "turn_started", turnId: "t1", commandIds: [resolved[0]!.id] });
          }
          return { status: "accepted" as const, delivery, commandId: resolved[0]!.id, turnId: "t1" };
        };
        base.start = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "prompt");
        base.send = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "steer");
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_trunc",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_trunc_25",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/ch-burst", latestSeq: 25 },
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });
      // Allow any erroneous reconcile() microtasks/timers to run — must NOT steer again!
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(deliveredPrompts).toHaveLength(1);
      expect(deliveredPrompts[0]).toContain("(more unread remain)");
      const beaconId = /\[ack:([a-z0-9]{4})\]/.exec(deliveredPrompts[0]!)?.[1];
      expect(beaconId).toBeTruthy();

      const res = await realFetch(`${daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ ack: beaconId, ackPulled: true }),
      });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([
        {
          ackPulled: true,
          ackCursors: [{ channel: "/demo#1234/ch-burst", channelId: "ch_burst", seq: 20 }],
        },
      ]);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("clears pending inboxAckBeacons on server-initiated agent:reset so a fresh session never swallows pre-reset unreads", async () => {
    const realFetch = globalThis.fetch;
    const seenPullBodies: Array<Record<string, unknown>> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> : {};
        seenPullBodies.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: [], hasMore: false, markedCount: 0, ackApplied: parsed.ackCursors ?? [], ackFailed: [] }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    let pullNum = 0;
    global.fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith("http://127.0.0.1:") && !u.startsWith(upstreamUrl)) return realFetch(url, init);
      if (u.includes("/daemon/bots")) {
        return new Response(JSON.stringify({ bots: [{ id: "bot_rst", name: "Rst", discriminator: "0001", runtime: "codex" }] }), { status: 200 });
      }
      if (u.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_rst" }), { status: 200 });
      }
      if (u.includes("/api/community/users/me/inbox/pull")) {
        pullNum += 1;
        if (pullNum === 1) {
          return new Response(JSON.stringify({
            messages: [{ channel: "/demo#1234/ch-pre-reset", seq: "#5", sender: "@gus#1813", content: { text: "old" }, time: "2026-12-10T10:00:00Z" }],
            hasMore: false,
            markedCount: 0,
            ackCursors: [{ channel: "/demo#1234/ch-pre-reset", channelId: "ch_old", seq: 5 }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          messages: [{ channel: "/demo#1234/ch-post-reset", seq: "#2", sender: "@gus#1813", content: { text: "new" }, time: "2026-12-10T10:01:00Z" }],
          hasMore: false,
          markedCount: 0,
          ackCursors: [{ channel: "/demo#1234/ch-post-reset", channelId: "ch_new", seq: 2 }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as unknown as typeof fetch;

    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-reset-clear-beacons-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_rst"), { recursive: true });

    let capturedVoucher = "";
    const deliveredPrompts: string[] = [];
    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_rst",
      serverUrl: upstreamUrl,
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        if (ctx.credentialProxy) {
          const reg = ctx.credentialProxy.broker.mint(ctx.agentId, ctx.launchId ?? "l", ["send", "read"], ctx.credentialProxy.runnerKey);
          capturedVoucher = reg.voucher;
        }
        const base = daemonFakeSession();
        const deliver = async (batch: Array<{ id: string; kind: "user"; text: string }>, delivery: "prompt" | "steer") => {
          const resolved = prepareDeliveryBatch ? [...await prepareDeliveryBatch(batch as never, { delivery })] : batch;
          if (resolved.length === 0) return { status: "skipped" as const, commandId: batch[0]!.id };
          deliveredPrompts.push(resolved[0]!.text);
          await base.fire("agent_event", { type: "command_accepted", commandId: resolved[0]!.id, turnId: "t1", delivery });
          if (delivery === "prompt") {
            await base.fire("agent_event", { type: "turn_started", turnId: "t1", commandIds: [resolved[0]!.id] });
          }
          return { status: "accepted" as const, delivery, commandId: resolved[0]!.id, turnId: "t1" };
        };
        base.start = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "prompt");
        base.send = (msg) => deliver([msg as { id: string; kind: "user"; text: string }], "steer");
        return base;
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_rst",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_pre",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/ch-pre-reset", latestSeq: 5 },
      }));
      await vi.waitFor(() => expect(deliveredPrompts).toHaveLength(1), { timeout: 3000 });

      // Server initiates agent:reset before the old beacon was acked.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:reset",
        agentId: "bot_rst",
        launchId: "launch_reset",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
      }));
      await new Promise((resolve) => setTimeout(resolve, 40));

      // Fresh post-reset session receives ch-post-reset#2.
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_rst",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_post",
        unreadNotice: { kind: "unread_notice", channel: "/demo#1234/ch-post-reset", latestSeq: 2 },
      }));
      let postResetPrompt = "";
      await vi.waitFor(() => {
        const match = deliveredPrompts.find((p) => p.includes("/demo#1234/ch-post-reset"));
        expect(match).toBeTruthy();
        postResetPrompt = match!;
      }, { timeout: 3000 });
      const postResetBeacon = /\[ack:([a-z0-9]{4})\]/.exec(postResetPrompt)?.[1];
      expect(postResetBeacon).toBeTruthy();

      const res = await realFetch(`${daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${capturedVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ ack: postResetBeacon, ackPulled: true }),
      });
      expect(res.status).toBe(200);
      expect(seenPullBodies).toEqual([
        {
          ackPulled: true,
          ackCursors: [{ channel: "/demo#1234/ch-post-reset", channelId: "ch_new", seq: 2 }],
        },
      ]);
    } finally {
      await daemon.stop();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});


describe("createDaemon — Rule A activity-only sync (zero daemon typing frames)", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("emits zero agent_typing/agent_typing_stop frames across wake, proxy mark/send, and idle while self-healing running activity and stopping timers on idle", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-rule-a-activity-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_a2"));

    global.fetch = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.includes("/enroll-agent")) {
        return new Response(JSON.stringify({ runnerKey: "rk_a2" }), { status: 200 });
      }
      if (href.includes("/api/community/daemon/follow")) {
        return new Response(
          JSON.stringify({
            follows: {
              bot_a2: [{ channelId: "ch_followed", channel: "/Alook#5620/followed", markRefs: ["/Alook#5620/followed#1"] }],
            },
          }),
          { status: 200 },
        );
      }
      if (href.includes("/inbox/pull")) {
        return new Response(
          JSON.stringify({
            messages: [
              {
                msg_ref: "/Alook#5620/unfollowed#9",
                sender: "@gus#1813",
                content: { text: "quick check" },
                time: new Date().toISOString(),
              },
            ],
            hasMore: false,
            markedCount: 1,
            ackCursors: [{ channelId: "ch_unfollowed", channel: "/Alook#5620/unfollowed", seq: 9 }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ bots: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const sessions: DaemonFakeSession[] = [];
    let activeCommandId = "";
    const persistentDriver = {
      id: "codex",
      lifecycle: { kind: "persistent", start: "immediate", exit: "natural", inFlightWake: "queue" } as never,
      session: { recovery: "resume_or_fresh" } as never,
      model: { detectedModelsVerifiedAs: "launchable", toLaunchSpec: () => ({ args: [] }) } as never,
      supportsStdinNotification: true,
      busyDeliveryMode: "direct",
      probe: () => ({ status: "healthy" as const, version: "test" }),
      spawn: async () => {
        const proc = new EventEmitter() as unknown as { kill: () => void; stdin: unknown };
        (proc as unknown as { kill: () => void }).kill = () => {};
        return { process: proc as never };
      },
      parseLine: () => [],
      encodeStdinMessage: () => null,
      buildSystemPrompt: () => "",
    } as unknown as Driver;

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_rule_a",
      workingDirectoryBase,
      driverFor: () => persistentDriver,
      activityReassertMs: 40,
      tickIntervalMs: 1_000_000,
      sessionFactory: () => {
        const session = daemonFakeSession({
          establish: false,
          emitTurnStarted: false,
          onStart: (input) => { activeCommandId = input.id; },
        });
        sessions.push(session);
        return session;
      },
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      ws.emit("message", JSON.stringify({ type: "bot:added", botId: "bot_a2", name: "Bot A2", discriminator: "1234" }));
      ws.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_a2",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_a2",
        unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/unfollowed", latestSeq: 9, channelId: "ch_unfollowed" },
      }));

      const parsedFrames = () => ws.sent.map((raw) => JSON.parse(raw) as { type?: string; agentId?: string; state?: string });
      await vi.waitFor(() => expect(sessions).toHaveLength(1));
      await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "s_a2" });
      await vi.waitFor(() => {
        const states = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").map((f) => f.state);
        expect(states.at(-1)).toBe("idle");
      });

      await sessions[0]!.fire("agent_event", {
        type: "turn_started",
        turnId: "turn_a2_1",
        commandIds: [activeCommandId],
      });

      // Wait for at least two `running` activity frames (initial transition + 40ms self-heal tick).
      await vi.waitFor(() => {
        const runningFrames = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2" && f.state === "running");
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
        const activityStates = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").map((f) => f.state);
        expect(activityStates.at(-1)).toBe("idle");
      });

      const countAtIdle = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2").length;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_a2")).toHaveLength(countAtIdle);

      // Daemon MUST NEVER emit any agent_typing or agent_typing_stop frames.
      expect(parsedFrames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
    } finally {
      await daemon.stop();
    }
  });

  it("emits zero typing frames across real proxy mark/send(--ack), isolates sibling bots, and stops reassert timer on daemon.stop()", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-rule-a-proxy-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_alpha"), { recursive: true });
    mkdirSync(join(workingDirectoryBase, "bot_beta"), { recursive: true });
    const realFetch = globalThis.fetch;
    const vouchers = new Map<string, string>();
    const sessionsByBot = new Map<string, DaemonFakeSession>();
    const commandIdByBot = new Map<string, string>();

    const seenUpstreamSendBodies: Array<Record<string, unknown>> = [];
    const seenStartPrompts = new Map<string, string>();
    const upstream = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/community/messages/resolve/properties" && req.method === "PUT") {
          const parsed = JSON.parse(body) as { channel: string };
          res.end(JSON.stringify({
            type: "mark",
            value: true,
            following: true,
            changed: true,
            follow: { state: "following", channel: parsed.channel, channelId: "ch_alpha", resetBackoff: true },
          }));
          return;
        }
        if (req.url === "/api/community/channels/resolve/messages" && req.method === "POST") {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          seenUpstreamSendBodies.push(parsed);
          res.end(JSON.stringify({
            state: "sent",
            message: { id: "msg_proxy_1", channel: parsed.channel, seq: "#10", createdAt: new Date().toISOString() },
            ackApplied: [{ channel: parsed.channel, channelId: "ch_alpha", seq: 9 }],
            ackFailed: [],
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const serverUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:") && !url.startsWith(serverUrl)) return realFetch(input, init);
      if (url.includes("/daemon/bots")) {
        return Response.json({
          bots: [
            { id: "bot_alpha", name: "Alpha", discriminator: "0001", runtime: "codex" },
            { id: "bot_beta", name: "Beta", discriminator: "0002", runtime: "codex" },
          ],
        });
      }
      if (url.includes("/enroll-agent")) return Response.json({ runnerKey: "rk_rule_a_proxy" });
      if (url.includes("/api/community/daemon/follow")) return Response.json({ follows: {} });
      if (url.includes("/inbox/pull")) {
        return Response.json({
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
        });
      }
      return Response.json({ attempted: 0 });
    }));

    const sockets: FakeSocket[] = [];
    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_rule_a_proxy",
      serverUrl,
      workingDirectoryBase,
      driverFor: () => fullFakeDriver("codex"),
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
      const parsedFrames = () => ws.sent.map((raw) => JSON.parse(raw) as { type?: string; agentId?: string; state?: string });

      // Wake both bots; only bot_alpha enters running while bot_beta stays idle.
      ws.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_alpha",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_bot_alpha",
        unreadNotice: { kind: "unread_notice", channel: "/Alook#5620/alpha", latestSeq: 9, channelId: "ch_alpha" },
      }));
      ws.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_beta",
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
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
        const alphaRunning = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha" && f.state === "running");
        expect(alphaRunning.length).toBeGreaterThanOrEqual(2);
      }, { timeout: 2_000 });
      expect(parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_beta" && f.state === "running")).toEqual([]);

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
      expect(parsedFrames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);

      // Stopping the daemon while bot_alpha is still running must clear its 40ms reassert timer cleanly.
      await daemon.stop();
      const countAfterStop = parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha").length;
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(parsedFrames().filter((f) => f.type === "agent_activity" && f.agentId === "bot_alpha")).toHaveLength(countAfterStop);
      expect(parsedFrames().filter((f) => f.type === "agent_typing" || f.type === "agent_typing_stop")).toEqual([]);
    } finally {
      await daemon.stop().catch(() => {});
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

describe("createDaemon — enrollAgent concurrency", () => {
  it("coalesces concurrent enrollAgent calls on startup so mintAgentRunnerKey never hard-deletes an active session's key", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-enroll-dedupe-"));
    startupSweepDirs.push(root);
    writeFileSync(join(root, "interrupted-turns.json"), JSON.stringify([{ agentId: "bot_race", sessionId: null, interruptedAt: Date.now() }]));
    const sockets: FakeSocket[] = [];
    let enrollCount = 0;
    let releaseEnroll!: () => void;
    const enrollGate = new Promise<void>((resolve) => { releaseEnroll = resolve; });
    const capturedRunnerKeys: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) return Response.json({ bots: [{ id: "bot_race", name: "RaceBot", discriminator: "0001", runtime: "codex-cli" }] });
      if (url.includes("/daemon/follow")) return Response.json({ follows: {} });
      if (url.includes("/resync-wakes")) return Response.json({ attempted: 1, markedBotIds: ["bot_race"] });
      if (url.includes("/enroll-agent")) {
        enrollCount += 1;
        const issued = `rk_seq_${enrollCount}`;
        await enrollGate;
        return Response.json({ runnerKey: issued });
      }
      return Response.json({});
    }));

    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: "cmk_enroll_dedupe",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "codex-cli" }],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) capturedRunnerKeys.push(ctx.credentialProxy.runnerKey);
        return daemonFakeSession();
      },
    });
    try {
      sockets[0]!.emit("open");
      await vi.waitFor(() => expect(enrollCount).toBe(1));
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_race",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "wake-during-enroll",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 12 },
      }));
      await drainEventTasks();
      expect(enrollCount).toBe(1);
      releaseEnroll();
      await vi.waitFor(() => expect(capturedRunnerKeys.length).toBeGreaterThanOrEqual(1));
      expect(new Set(capturedRunnerKeys)).toEqual(new Set(["rk_seq_1"]));
      expect(enrollCount).toBe(1);
    } finally {
      releaseEnroll();
      await daemon.stop();
    }
  });

  it("clears in-flight enrollAgent state on failure so a subsequent wake retries and succeeds", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-enroll-retry-"));
    startupSweepDirs.push(root);
    const sockets: FakeSocket[] = [];
    let enrollCount = 0;
    const capturedRunnerKeys: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) return Response.json({ bots: [{ id: "bot_retry", name: "RetryBot", discriminator: "0001", runtime: "codex-cli" }] });
      if (url.includes("/daemon/follow")) return Response.json({ follows: {} });
      if (url.includes("/resync-wakes")) return Response.json({ attempted: 0, markedBotIds: [] });
      if (url.includes("/enroll-agent")) {
        enrollCount += 1;
        if (enrollCount === 1) return Response.json({ error: "transient 503" }, { status: 503 });
        return Response.json({ runnerKey: "rk_after_retry" });
      }
      return Response.json({});
    }));

    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: "cmk_enroll_retry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "codex-cli" }],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) capturedRunnerKeys.push(ctx.credentialProxy.runnerKey);
        return daemonFakeSession();
      },
    });
    try {
      sockets[0]!.emit("open");
      await drainEventTasks();
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_retry",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "wake-1",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(enrollCount).toBe(1));
      await drainEventTasks();
      expect(capturedRunnerKeys).toEqual([]);

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_retry",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "wake-2",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
      }));
      await vi.waitFor(() => expect(capturedRunnerKeys).toEqual(["rk_after_retry"]));
      expect(enrollCount).toBe(2);
    } finally {
      await daemon.stop();
    }
  });

  it("does not cache a stale in-flight enrollAgent key if bot:removed arrived mid-flight", async () => {
    const root = mkdtempSync(join(tmpdir(), "daemon-enroll-removed-"));
    startupSweepDirs.push(root);
    const sockets: FakeSocket[] = [];
    let enrollCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const capturedRunnerKeys: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/daemon/bots")) return Response.json({ bots: [{ id: "bot_rem", name: "RemBot", discriminator: "0001", runtime: "codex-cli" }] });
      if (url.includes("/daemon/follow")) return Response.json({ follows: {} });
      if (url.includes("/resync-wakes")) return Response.json({ attempted: 0, markedBotIds: [] });
      if (url.includes("/enroll-agent")) {
        enrollCount += 1;
        if (enrollCount === 1) {
          await firstGate;
          return Response.json({ runnerKey: "rk_stale_before_remove" });
        }
        return Response.json({ runnerKey: "rk_fresh_after_readd" });
      }
      return Response.json({});
    }));

    const daemon = await makeTestDaemon(sockets, {
      daemonDir: root,
      workingDirectoryBase: root,
      machineKey: "cmk_enroll_removed",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "codex-cli" }],
      sessionFactory: ({ ctx }) => {
        if (ctx.credentialProxy) capturedRunnerKeys.push(ctx.credentialProxy.runnerKey);
        return daemonFakeSession();
      },
    });
    try {
      sockets[0]!.emit("open");
      await drainEventTasks();
      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_rem",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "wake-before-remove",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 1 },
      }));
      await vi.waitFor(() => expect(enrollCount).toBe(1));
      sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_rem" }));
      releaseFirst();
      await drainEventTasks();

      sockets[0]!.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_rem",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "wake-after-readd",
        unreadNotice: { channel: "/demo#1234/general", latestSeq: 2 },
      }));
      await vi.waitFor(() => expect(capturedRunnerKeys).toEqual(["rk_fresh_after_readd"]));
      expect(enrollCount).toBe(2);
    } finally {
      releaseFirst();
      await daemon.stop();
    }
  });
});

describe("createDaemon — follow hydration", () => {
  it("retries transient startup follow-hydration failures and hydrates the follow watchdog without emitting typing frames", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-follow-retry-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_evan"), { recursive: true });
    const sockets: FakeSocket[] = [];
    const realFetch = globalThis.fetch;
    let followAttempts = 0;
    let followClockTick: (() => void) | null = null;
    const deliveredPrompts: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_evan", name: "Evan", discriminator: "6524", runtime: "mock" }] });
      }
      if (url.includes("/daemon/enroll-agent")) return Response.json({ runnerKey: "rk_evan" });
      if (url.includes("/api/community/daemon/follow")) {
        followAttempts += 1;
        if (followAttempts === 1) throw new TypeError("fetch failed");
        if (followAttempts === 2) return new Response("unavailable", { status: 503 });
        return Response.json({
          follows: {
            bot_evan: [
              { channelId: "ch_uiux", channel: "/Alook#5620/gus-uiux", updatedAt: "2026-12-09T16:55:42Z" },
            ],
          },
        });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_retry",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      followHydrationRetryDelaysMs: [20, 20],
      channelFollowClock: {
        scheduleMs: [60_000],
        setTimer: (cb) => {
          followClockTick = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => {},
      },
      sessionFactory: () => daemonFakeSession({
        onStart: (input) => { deliveredPrompts.push(input.text); },
      }),
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => expect(followAttempts).toBe(3), { timeout: 3000 });
      await vi.waitFor(() => expect(followClockTick).not.toBeNull(), { timeout: 3000 });

      followClockTick!();
      await vi.waitFor(() => expect(deliveredPrompts.some((text) => text.includes("/Alook#5620/gus-uiux"))).toBe(true), { timeout: 3000 });
      expect(ws.sent.some((m) => m.includes('"type":"agent_typing"') || m.includes('"type":"agent_typing_stop"'))).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("discards a stale in-flight follow hydration retry if a local follow mutation landed meanwhile and re-fetches fresh state", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-follow-stale-"));
    startupSweepDirs.push(workingDirectoryBase);
    mkdirSync(join(workingDirectoryBase, "bot_stale"), { recursive: true });
    const sockets: FakeSocket[] = [];
    const realFetch = globalThis.fetch;
    let capturedVoucher = "";
    let followAttempts = 0;
    let releaseSecondFetch!: () => void;
    const secondFetchGate = new Promise<void>((resolve) => { releaseSecondFetch = resolve; });
    let secondFetchStarted!: () => void;
    const secondFetchStartedPromise = new Promise<void>((resolve) => { secondFetchStarted = resolve; });

    const upstream = http.createServer((req, res) => {
      if (req.url === "/api/community/messages/resolve/properties" && req.method === "PUT") {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
          const parsed = JSON.parse(body) as { channel: string };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            type: "mark",
            value: true,
            following: true,
            changed: true,
            follow: { state: "following", channel: parsed.channel, channelId: "ch_new", resetBackoff: true },
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const serverUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:") && !url.startsWith(serverUrl)) return realFetch(input, init);
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_stale", name: "StaleBot", discriminator: "0001", runtime: "codex-cli" }] });
      }
      if (url.includes("/daemon/enroll-agent")) return Response.json({ runnerKey: "rk_stale" });
      if (url.includes("/api/community/daemon/follow")) {
        followAttempts += 1;
        if (followAttempts === 1) return new Response("err", { status: 502 });
        if (followAttempts === 2) {
          secondFetchStarted();
          await secondFetchGate;
          return Response.json({ follows: {} });
        }
        return Response.json({
          follows: {
            bot_stale: [
              { channelId: "ch_new", channel: "/Alook#5620/ch-new", updatedAt: "2026-12-09T17:30:00Z" },
            ],
          },
        });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_follow_stale",
      serverUrl,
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

      ws.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: "bot_stale",
        config: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "launch_stale",
        unreadNotice: { channel: "/Alook#5620/ch-new", latestSeq: 1 },
      }));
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
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("retries failed DELETE /api/community/daemon/follow after 60m auto-unfollow and blocks stale reconnect hydration from resurrecting pending channels", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-auto-unfollow-retry-"));
    startupSweepDirs.push(workingDirectoryBase);
    const sockets: FakeSocket[] = [];
    let deleteAttempts = 0;
    let firstDeleteSeen!: () => void;
    const firstDeleteSeenPromise = new Promise<void>((resolve) => { firstDeleteSeen = resolve; });
    let releaseFirstDelete!: () => void;
    const firstDeleteGate = new Promise<void>((resolve) => { releaseFirstDelete = resolve; });
    let followClockTick: (() => void) | null = null;
    const realFetch = globalThis.fetch;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("http://127.0.0.1:")) return realFetch(input, init);
      if (url.includes("/daemon/bots")) {
        return Response.json({ bots: [{ id: "bot_auto", name: "AutoBot", discriminator: "0001", runtime: "mock" }] });
      }
      if (url.includes("/daemon/enroll-agent")) return Response.json({ runnerKey: "rk_auto" });
      if (url.includes("/api/community/daemon/follow")) {
        if ((init?.method ?? "GET").toUpperCase() === "DELETE") {
          deleteAttempts += 1;
          if (deleteAttempts === 1) {
            firstDeleteSeen();
            await firstDeleteGate;
            return new Response("unavailable", { status: 503 });
          }
          return Response.json({ ok: true, cleared: ["ch_auto"] });
        }
        return Response.json({
          follows: {
            bot_auto: [{
              channelId: "ch_auto",
              channel: "/Alook#5620/auto-chan",
              updatedAt: "2026-12-10T06:00:00Z",
              markRefs: ["/Alook#5620/auto-chan#1"],
            }],
          },
        });
      }
      if (url.includes("/daemon/im-triggers")) return Response.json({ triggers: [] });
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineKey: "cmk_auto_unfollow",
      serverUrl: "http://server.invalid",
      runtimeReport: [{ id: "mock" }],
      driverFor: () => fullFakeDriver("mock"),
      sessionFactory: () => daemonFakeSession(),
      followHydrationRetryDelaysMs: [25],
      channelFollowClock: {
        scheduleMs: [60_000],
        setTimer: (cb) => {
          followClockTick = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: () => {},
      },
      providerQuotaReader: async () => null,
      capabilities: ["send", "read"],
      workingDirectoryBase,
    });

    try {
      const ws = sockets[0]!;
      ws.emit("open");
      await vi.waitFor(() => expect(followClockTick).not.toBeNull(), { timeout: 3000 });

      const tick = followClockTick!;
      followClockTick = null;
      tick();
      await firstDeleteSeenPromise;
      expect(deleteAttempts).toBe(1);
      ws.emit("open");
      await new Promise((r) => setTimeout(r, 30));
      expect(followClockTick).toBeNull();
      releaseFirstDelete();
      await vi.waitFor(() => expect(deleteAttempts).toBe(2), { timeout: 3000 });
      expect(followClockTick).toBeNull();
    } finally {
      releaseFirstDelete();
      await daemon.stop();
    }
  });

  it("does not retry non-retryable follow-hydration 404 errors", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-follow-404-"));
    startupSweepDirs.push(workingDirectoryBase);
    const sockets: FakeSocket[] = [];
    let followAttempts = 0;

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/daemon/bots")) return Response.json({ bots: [] });
      if (url.includes("/api/community/daemon/follow")) {
        followAttempts += 1;
        return new Response("not found", { status: 404 });
      }
      return Response.json({ attempted: 0 });
    }));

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

  it("strips trailing slashes from serverUrl when verifying work threads on /v1/work/send", async () => {
    const workingDirectoryBase = mkdtempSync(join(tmpdir(), "daemon-work-verify-slash-"));
    const daemonDataDir = join(workingDirectoryBase, "data");
    const workCwd = join(workingDirectoryBase, "workspace");
    mkdirSync(workCwd, { recursive: true });
    startupSweepDirs.push(workingDirectoryBase);
    const sockets: FakeSocket[] = [];
    const seenVerifyUrls: string[] = [];

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/community/daemon/work-threads/")) {
        seenVerifyUrls.push(url);
        return Response.json({ authorized: true, cwd: workCwd });
      }
      if (url.includes("/daemon/bots")) return Response.json({ bots: [] });
      return Response.json({ attempted: 0 });
    }));

    const daemon = await makeTestDaemon(sockets, {
      machineId: "cm_slash_1",
      machineKey: "cmk_slash_1",
      daemonDataDir,
      serverUrl: "http://server.invalid///",
      runtimeReport: [{ id: "claude", status: "healthy" }],
      providerQuotaReader: async () => null,
      workingDirectoryBase,
      workThreadOpenSession: async () => daemonFakeSession() as never,
    });

    try {
      const bridgePath = resolveLocalBridgePath({ daemonDataDir, env: {} });
      expect(bridgePath).toBeTruthy();
      const tokenPath = join(daemonDataDir, "local-bridge.token");
      const token = readFileSync(tokenPath, "utf8").trim();
      const body = JSON.stringify({
        machineId: "cm_slash_1",
        channelId: "ch_slash_1",
        turnId: "turn_slash_1",
        prompt: "hello",
        runtime: "claude",
        cwd: workCwd,
      });

      const { status, responseBody } = await new Promise<{ status: number; responseBody: string }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath: bridgePath!,
            method: "POST",
            path: "/v1/work/send",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, responseBody: Buffer.concat(chunks).toString("utf8") }));
          },
        );
        req.on("error", reject);
        req.end(body);
      });

      expect(status, responseBody).toBe(200);
      expect(seenVerifyUrls).toEqual([
        "http://server.invalid/api/community/daemon/work-threads/ch_slash_1",
      ]);
    } finally {
      await daemon.stop();
    }
  });
});
