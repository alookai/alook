import { MEMORY_MAINTENANCE_PROMPT } from "./memory-maintenance-prompt.js";
import { dailyResetSlotMs } from "./manager-policy.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import type { ChildProcess } from "child_process";
import { PassThrough } from "stream";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import {
  AgentProcessManager,
  truncateAuditText,
  canonicalToolName,
  extractToolAudit,
  isAlookShellInvocation,
  truncateTargetToCodeUnits,
  type SessionFactory,
} from "./manager-runtime.js";
import { scrubAuditSecrets } from "./tool-audit-extractor.js";
import type {
  AgentMessage,
  AgentSessionResult,
  DeliveryReceipt,
} from "@alook/agent-driver";
import type { AdapterEvent } from "@alook/agent-driver/adapter-author";
import { createBuiltinAgentDriverRegistry } from "@alook/agent-driver/adapter-author";
import type { AgentBackend as Driver } from "../drivers/index.js";
import type { HostLaunchContext as LaunchContext } from "./host-context.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { createTimelineRecorder } from "../timeline/recorder.js";
import {
  fakeDriver,
  fakeSession,
  persistentFakeDriver,
  stubLogger,
  type FakeSession,
} from "../test-utils/daemon-test-harness.js";

function controllableChildDriver(id: string): { driver: Driver; stdout: PassThrough; parseLine: ReturnType<typeof vi.fn> } {
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    pid: undefined,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as ChildProcess;
  const parseLine = vi.fn(() => []);
  const driver = {
    ...fakeDriver(id),
    lifecycle: { kind: "persistent", start: "immediate", exit: "natural", inFlightWake: "queue" },
    spawn: async () => ({ process: proc }),
    parseLine,
  } as unknown as Driver;
  return { driver, stdout, parseLine };
}

function persistentDriverWithStdin(stdin: "direct" | "gated"): Driver {
  return persistentFakeDriver({
    lifecycle: {
      kind: "persistent",
      start: "immediate",
      exit: "natural",
      inFlightWake: "queue",
      stdin,
    } as never,
  });
}

function defaultBaseContext(overrides: Partial<LaunchContext> = {}): LaunchContext {
  return {
    workingDirectory: "/tmp",
    agentId: "a1",
    standingPrompt: "",
    prompt: "",
    config: {} as LaunchContext["config"],
    credentialProxy: {} as LaunchContext["credentialProxy"],
    ...overrides,
  };
}

function createTestManager(
  overrides: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> = {},
): AgentProcessManager {
  return new AgentProcessManager({
    driverFor: () => fakeDriver("codex"),
    baseContextFor: () => defaultBaseContext(),
    ...overrides,
  });
}

function sessionFactoryFor(session: FakeSession): SessionFactory {
  return () => session;
}

function withDiagnosticsSnapshot(
  session: FakeSession,
  overrides: {
    deliveryPhase?: string | (() => string);
    turnSilence?: {
      nativeIdleTimeoutMs: number;
      daemonGraceMs: number;
      recoveryGraceMs: number;
      maxRecoveryExtensions: number;
      normalBudgetMs: number;
    };
    metrics?: Record<string, unknown>;
  } = {},
): FakeSession {
  const baseSnapshot = session.snapshot.bind(session);
  session.snapshot = () => ({
    ...baseSnapshot(),
    diagnostics: {
      deliveryPhase: typeof overrides.deliveryPhase === "function"
        ? overrides.deliveryPhase()
        : (overrides.deliveryPhase ?? "working"),
      ...(overrides.turnSilence ? { turnSilence: overrides.turnSilence } : {}),
      metrics: {
        physicalOpenCount: 1,
        turnCount: 1,
        commandAdmissionCount: 1,
        commandAdmissionLatencyTotalMs: 0,
        queueDwellCount: 0,
        queueDwellTotalMs: 0,
        sseReconnectCount: 0,
        resumeOutcome: "not_requested",
        terminalOwnerKind: "transport_request",
        ...overrides.metrics,
      },
    },
  }) as ReturnType<FakeSession["snapshot"]>;
  return session;
}

function emitInternalEvent(
  mgr: AgentProcessManager,
  event: Record<string, unknown>,
  opts: {
    agentId?: string;
    runtimeId?: string;
    sequence?: number;
    sessionInstanceId?: string;
    at?: number;
    owner?: object;
  } = {},
): void {
  const agentId = opts.agentId ?? "a1";
  const internal = mgr as unknown as {
    activeSpawnState: Map<string, object>;
    onAgentEvent(agentId: string, ev: unknown, runtimeId: string, owner: object): void;
  };
  const owner = opts.owner ?? internal.activeSpawnState.get(agentId)!;
  internal.onAgentEvent(agentId, {
    sequence: opts.sequence ?? 1,
    sessionInstanceId: opts.sessionInstanceId ?? "test-instance",
    at: opts.at ?? Date.now(),
    ...event,
  }, opts.runtimeId ?? "codex", owner);
}

function timelineStub(
  overrides: Record<string, unknown> = {},
): NonNullable<ConstructorParameters<typeof AgentProcessManager>[0]["timeline"]> {
  return {
    barrierGeneration: () => 0,
    resumeSessionId: () => null,
    setSession: () => true,
    beginTurn: vi.fn(),
    recordAssistantMessage: vi.fn(),
    finalizeTurn: vi.fn(),
    fenceSession: vi.fn(),
    ...overrides,
  } as never;
}

async function withFakeTimers<T>(fn: () => Promise<T> | T): Promise<T> {
  vi.useFakeTimers();
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function dispatchTick(mgr: AgentProcessManager, nowMs: number): unknown[] {
  return (mgr as unknown as { dispatch(event: object): unknown[] }).dispatch({ type: "tick", nowMs });
}

describe("one-shot active exit recovery", () => {
  it.each(["crash", "stall"])("recovers %s only once and keeps normal wakes usable", async (cause) => {
    const sessions: FakeSession[] = [];
    const starts: string[] = [];
    const mgr = createTestManager({
      baseContextFor: () => defaultBaseContext({ workingDirectory: os.tmpdir() }),
      sessionFactory: () => {
        const session = fakeSession();
        const original = session.start.bind(session);
        vi.spyOn(session, "start").mockImplementation(input => { starts.push(input.text); return original(input); });
        sessions.push(session);
        return session;
      },
      logger: stubLogger(),
    });
    mgr.register("a");
    try {
      mgr.deliver("a", { id: "work", text: "do work" });
      sessions[0].startResolver?.();
      await sessions[0].fire("runtime_event", { kind: "session_init", sessionId: "backend-a" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a.turnActive).toBe(true));
      expect(mgr.interruptedTurns()).toEqual([{ agentId: "a", sessionId: "backend-a" }]);
      if (cause === "stall") {
        const internal = mgr as unknown as { dispatch: (event: unknown) => unknown };
        internal.dispatch({ type: "tick", nowMs: Date.now() + 10_000_000 });
      }
      await sessions[0].fire("exit", { code: 1 });
      await vi.waitFor(() => expect(starts).toHaveLength(2));
      expect(starts[1]).toContain("[System Recovery]");
      sessions[1].startResolver?.();
      await sessions[1].fire("runtime_event", { kind: "session_init", sessionId: "backend-a" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a.turnActive).toBe(true));
      expect(mgr.interruptedTurns()).toEqual([]);
      if (cause === "stall") expect(mgr.snapshot().agents.a.stalledSessionId).toBe("backend-a");
      await sessions[1].fire("exit", { code: 1 });
      expect(starts).toHaveLength(2);
      expect(mgr.snapshot().agents.a.status).toBe("idle");
      mgr.deliver("a", { id: "new", text: "new work" });
      expect(starts).toHaveLength(3);
    } finally { await mgr.stopAll(); }
  });

  it("does not recover after an explicit owner stop even if the process reports a crash", async () => {
    const session = fakeSession();
    const factory = vi.fn(() => session);
    const mgr = createTestManager({
      baseContextFor: () => defaultBaseContext({ workingDirectory: os.tmpdir() }),
      sessionFactory: factory,
      logger: stubLogger(),
    });
    mgr.register("a");
    mgr.deliver("a", { text: "work" });
    session.startResolver?.();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "backend-a" });
    await mgr.stop("a");
    expect(mgr.interruptedTurns()).toEqual([]);
    await session.fire("exit", { code: 1 });
    expect(factory).toHaveBeenCalledOnce();
    await mgr.stopAll();
  });
});

function fireManagedError(
  mgr: AgentProcessManager,
  message: string,
  superseded: boolean,
): void {
  const internal = mgr as unknown as { activeSpawnState: Map<string, { superseded: boolean }> };
  if (!internal.activeSpawnState.has("a1")) mgr.deliver("a1", { seq: 1, text: "hello" });
  const owner = internal.activeSpawnState.get("a1")!;
  owner.superseded = superseded;
  emitInternalEvent(mgr, {
    type: "session_failed",
    error: { category: "process", code: "runtime_error", message, retryable: true },
  }, { owner });
}

function fireManagedTurnFailure(
  mgr: AgentProcessManager,
  message: string,
): void {
  const internal = mgr as unknown as { activeSpawnState: Map<string, object> };
  if (!internal.activeSpawnState.has("a1")) mgr.deliver("a1", { seq: 1, text: "hello" });
  emitInternalEvent(mgr, {
    type: "turn_completed",
    turnId: "test-turn",
    commandIds: ["test-start"],
    result: {
      outcome: "failed",
      error: { category: "process", code: "runtime_error", message, retryable: true },
    },
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const flushTick = () => sleep(0);

function defaultRuntimeCfg(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    version: 1,
    runtime: "codex",
    model: { kind: "default" },
    mode: { kind: "default" },
    ...overrides,
  };
}

function mgrInternal<T = Record<string, any>>(mgr: AgentProcessManager): T {
  return mgr as unknown as T;
}

function auditErrors(spy: ReturnType<typeof vi.fn>, code?: string) {
  return spy.mock.calls.filter(([, ev]) => {
    const row = ev as { kind?: string; payload?: { code?: string } } | undefined;
    return code === undefined ? row?.kind === "error" : row?.payload?.code === code;
  });
}

function hasLog(
  calls: Array<[string, unknown[]]>,
  message: string,
  match?: Record<string, unknown>,
): boolean {
  return calls.some(([m, d]) => {
    if (m !== message) return false;
    if (!match) return true;
    const detail = (d[0] ?? {}) as Record<string, unknown>;
    return Object.entries(match).every(([k, v]) => detail[k] === v);
  });
}

function makeReturnedEvent(
  input: AgentMessage,
  opts: {
    commandId?: string;
    ordinal?: number;
    evidence?: "explicitly_rejected" | "unknown";
    reason?: string;
    retryable?: boolean;
  } = {},
) {
  return {
    type: "command_returned" as const,
    input: { commandId: opts.commandId ?? input.id, attemptId: input.attemptId ?? input.id },
    message: input,
    ordinal: opts.ordinal ?? 2,
    evidence: opts.evidence ?? ("explicitly_rejected" as const),
    reason: opts.reason ?? "native_busy",
    retryable: opts.retryable ?? true,
  };
}

function makeCommandFailed(
  commandId: string,
  code: string,
  opts: {
    scope?: "turn" | "input";
    turnId?: string;
    category?: "process" | "cancelled";
    message?: string;
    retryable?: boolean;
  } = {},
) {
  return {
    type: "command_failed" as const,
    scope: opts.scope ?? ("input" as const),
    commandId,
    turnId: opts.turnId ?? "root-turn",
    error: {
      category: opts.category ?? ("process" as const),
      code,
      message: opts.message ?? "failed",
      retryable: opts.retryable ?? false,
    },
  };
}

function makeRejectedReceipt(
  code: string,
  opts: {
    reason?: "runtime_unavailable" | "closed";
    category?: "process" | "cancelled";
    message?: string;
    retryable?: boolean;
  } = {},
) {
  return {
    status: "rejected" as const,
    reason: opts.reason ?? ("closed" as const),
    error: {
      category: opts.category ?? ("process" as const),
      code,
      message: opts.message ?? "closed",
      retryable: opts.retryable ?? true,
    },
  };
}

function makeQueuedSend(
  session: FakeSession,
  reason: "runtime_busy" | "unsafe_boundary" = "unsafe_boundary",
  opts: { emitEvent?: boolean; onQueue?: (input: AgentMessage) => void } = {},
) {
  session.send = vi.fn(async (input: AgentMessage) => {
    opts.onQueue?.(input);
    if (opts.emitEvent) {
      void session.pushAgentEvent({ type: "command_queued", commandId: input.id, reason });
    }
    return { status: "queued" as const, reason, commandId: input.id };
  });
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackSettled(promise: Promise<unknown>): () => boolean {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  void promise.then(mark, mark);
  return () => settled;
}

function setSessionProp(session: FakeSession, key: "events" | "closed", value: unknown): void {
  Object.defineProperty(session, key, { value });
}

function makeTestClock(initial = 0, stepMs = 10) {
  let now = initial;
  return {
    now: () => now,
    set: (ms: number) => {
      now = ms;
    },
    advance: async (toMs: number, step = stepMs) => {
      now = toMs;
      await vi.advanceTimersByTimeAsync(step);
    },
  };
}

async function startAndInit(
  mgr: AgentProcessManager,
  session: FakeSession,
  opts: {
    agentId?: string;
    msg?: Record<string, unknown>;
    sessionId?: string | false;
    turnEnd?: boolean;
    extraMicrotask?: boolean;
  } = {},
): Promise<void> {
  const agentId = opts.agentId ?? "a1";
  mgr.deliver(agentId, (opts.msg ?? { seq: 1, text: "hello" }) as never);
  session.startResolver?.();
  await Promise.resolve();
  if (opts.extraMicrotask) await Promise.resolve();
  if (opts.sessionId !== false) {
    await session.fire("runtime_event", { kind: "session_init", sessionId: opts.sessionId ?? "s1" });
  }
  if (opts.turnEnd) {
    await session.fire("runtime_event", { kind: "turn_end" });
  }
}

async function completeTurn(
  session: FakeSession,
  opts: { turnId?: string; commandIds?: string[]; backendSessionId?: string } = {},
): Promise<void> {
  await session.pushAgentEvent({
    type: "turn_completed",
    turnId: opts.turnId ?? "test-turn",
    commandIds: opts.commandIds ?? ["root"],
    result: { outcome: "success", backendSessionId: opts.backendSessionId ?? "thread_1" },
  });
}

function pushTurnEvent(
  session: FakeSession,
  type: string,
  fields: Record<string, unknown> = {},
): Promise<void> {
  return session.pushAgentEvent({ type, turnId: "test-turn", ...fields } as never);
}

function makeManager(
  opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
    driver?: Driver;
    sessions?: FakeSession[];
    autoCreateSessions?: boolean;
    launchId?: string | null;
  } = {},
) {
  const { driver, sessions: providedSessions, autoCreateSessions, launchId, ...managerOpts } = opts;
  const sessions = providedSessions ?? [fakeSession()];
  let sessionIndex = 0;
  const defaultFactory: SessionFactory = () => {
    if (!providedSessions && !autoCreateSessions) return sessions[0]!;
    const next = sessions[sessionIndex] ?? fakeSession();
    if (!sessions[sessionIndex]) sessions.push(next);
    sessionIndex += 1;
    return next;
  };
  const logger = managerOpts.logger ?? stubLogger();
  const onBotAuditEvent = managerOpts.onBotAuditEvent ?? vi.fn();
  const onRuntimeSpawnFailed = managerOpts.onRuntimeSpawnFailed ?? vi.fn();
  const onRuntimeSessionEstablished = managerOpts.onRuntimeSessionEstablished ?? vi.fn();
  const onTokenUsage = managerOpts.onTokenUsage ?? vi.fn();
  const mgr = createTestManager({
    ...(driver ? { driverFor: () => driver } : {}),
    sessionFactory: managerOpts.sessionFactory ?? defaultFactory,
    logger,
    onBotAuditEvent,
    onRuntimeSpawnFailed,
    onRuntimeSessionEstablished,
    onTokenUsage,
    ...managerOpts,
  });
  if (launchId === undefined || launchId === null) mgr.register("a1");
  else mgr.register("a1", { launchId });
  return {
    mgr,
    session: sessions[0]!,
    sessions,
    logger: logger as ReturnType<typeof stubLogger>,
    onBotAuditEvent: onBotAuditEvent as ReturnType<typeof vi.fn>,
    onRuntimeSpawnFailed,
    onRuntimeSessionEstablished,
    onTokenUsage,
  };
}

describe("AgentProcessManager returned input responsibility", () => {
  it("requeues a proven-unsent input ahead of unsent work, keeps its identity, and ignores an old attempt", async () => {
    const { mgr, session } = makeManager();
    const send = vi.spyOn(session, "send");
    const stop = vi.spyOn(session, "stop");
    mgr.deliver("a1", { id: "A", seq: 1, text: "root" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    mgr.deliver("a1", { id: "B", seq: 2, text: "extra" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const original = send.mock.calls[0]![0];
    const returned = makeReturnedEvent(original, { commandId: "B" });
    await session.pushAgentEvent(returned);
    expect(stop).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    mgr.deliver("a1", { id: "C", seq: 3, text: "later" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(mgr.snapshot().agents.a1.inbox.map((input) => input.id)).toEqual(["B", "C"]);
    await completeTurn(session, { commandIds: ["A"] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const retried = send.mock.calls[1]![0];
    expect(retried).toMatchObject({ id: "B", text: original.text, sequence: 2 });
    expect(retried.attemptId).not.toBe(returned.input.attemptId);
    expect(send.mock.calls[2]![0].id).toBe("C");
    await session.pushAgentEvent(returned);
    expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
    expect(send).toHaveBeenCalledTimes(3);
    await mgr.stopAll();
  });

  it("does not replay or reorder C that was already admitted before B returned", async () => {
    const { mgr, session } = makeManager();
    const send = vi.spyOn(session, "send");
    mgr.deliver("a1", { id: "A", text: "root" });
    session.startResolver?.();
    await drainEventTasks();
    mgr.deliver("a1", { id: "B", text: "extra" });
    mgr.deliver("a1", { id: "C", text: "already delivered" });
    await drainEventTasks();
    const input = send.mock.calls[0]![0];
    await session.pushAgentEvent(makeReturnedEvent(input, { commandId: "B", reason: "native refused" }));
    expect(send.mock.calls.map(([msg]) => msg.id)).toEqual(["B", "C"]);
    expect(mgr.snapshot().agents.a1.inbox.map((msg) => msg.id)).toEqual(["B"]);
    await completeTurn(session, { commandIds: ["A", "C"] });
    await drainEventTasks();
    expect(send.mock.calls.map(([msg]) => msg.id)).toEqual(["B", "C", "B"]);
    expect(send.mock.calls[2]![0].attemptId).not.toBe(input.attemptId ?? input.id);
    await mgr.stopAll();
  });

  it.each(["event", "receipt", "throw", "promise"] as const)(
    "keeps root A alive after immediate busy-input refusal via %s",
    async (failure) => {
      const { mgr, session } = makeManager();
      const stop = vi.spyOn(session, "stop");
      mgr.deliver("a1", { id: "A", text: "root" });
      session.startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      const error = {
        category: "process",
        code: "delivery_failed",
        message: "input refused",
        retryable: false,
      } as const;
      vi.spyOn(session, "send").mockImplementation(() => {
        if (failure === "throw") throw new Error(error.message);
        if (failure === "promise") return Promise.reject(new Error(error.message));
        if (failure === "event") {
          void session.pushAgentEvent({
            type: "command_failed",
            scope: "input",
            commandId: "B",
            turnId: "test-turn",
            error,
          });
        }
        return Promise.resolve({ status: "rejected", reason: "runtime_unavailable", error });
      });
      mgr.deliver("a1", { id: "B", text: "extra" });
      await drainEventTasks();
      expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
      expect(stop).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
      await completeTurn(session, { commandIds: ["A"] });
      expect(mgr.snapshot().agents.a1.turnActive).toBe(false);
      await mgr.stopAll();
    },
  );

  it("releases completed input text while retaining inputs queued for a later turn", async () => {
    const { mgr, session } = makeManager();
    mgr.deliver("a1", { id: "A", text: "root" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    mgr.deliver("a1", { id: "B", text: "extra" });
    await drainEventTasks();
    const inputs = mgrInternal(mgr).activeSpawnState.get("a1").inputDeliveries as Map<string, unknown>;
    expect([...inputs.keys()]).toEqual(["A", "B"]);
    await completeTurn(session, { commandIds: ["A", "B"] });
    expect(inputs.size).toBe(0);
    await mgr.stopAll();
  });

  it.each(["unknown", "explicitly_rejected"] as const)(
    "does not blindly replay %s or stop a healthy root",
    async (evidence) => {
      const { mgr, session } = makeManager();
      const send = vi.spyOn(session, "send");
      const stop = vi.spyOn(session, "stop");
      mgr.deliver("a1", { id: "A", text: "root" });
      session.startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      mgr.deliver("a1", { id: "B", text: "extra" });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      const input = send.mock.calls[0]![0];
      await session.pushAgentEvent(makeReturnedEvent(input, {
        commandId: "B",
        evidence,
        reason: "not safe to replay",
        retryable: evidence === "unknown",
      }));
      expect(send).toHaveBeenCalledTimes(1);
      expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
      expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
      expect(stop).not.toHaveBeenCalled();
      await mgr.stopAll();
    },
  );
});

describe("AgentProcessManager — running-turn interrupt", () => {
  function setupInterrupt(opts: {
    interruptImpl: NonNullable<FakeSession["interrupt"]>;
    onBotAuditEvent?: ReturnType<typeof vi.fn>;
    logger?: ReturnType<typeof stubLogger>;
  }) {
    const onBotAuditEvent = opts.onBotAuditEvent ?? vi.fn();
    const { mgr } = makeManager({
      onBotAuditEvent: onBotAuditEvent as NonNullable<
        ConstructorParameters<typeof AgentProcessManager>[0]["onBotAuditEvent"]
      >,
      ...(opts.logger ? { logger: opts.logger } : {}),
    });
    const session = fakeSession("interrupt-session");
    session.interrupt = vi.fn(opts.interruptImpl);
    mgrInternal(mgr).sessions.set("a1", session);
    return { mgr, session, onBotAuditEvent };
  }

  it("audits a daemon-accepted interrupt without deleting the session", async () => {
    const { mgr, session, onBotAuditEvent } = setupInterrupt({
      interruptImpl: async ({ requestId }) => ({ status: "accepted" as const, requestId, turnId: "turn_1" }),
    });
    await mgr.interrupt("a1");

    expect(session.interrupt).toHaveBeenCalledWith({ requestId: expect.any(String), reason: "owner_request" });
    expect(mgrInternal(mgr).sessions.get("a1")).toBe(session);
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "turn_interrupt", payload: { status: "accepted" } },
      { sessionId: null, launchId: null },
    );
  });

  it.each(["not_running", "closed"] as const)("does not audit a %s interrupt as successful", async (status) => {
    const { mgr, onBotAuditEvent } = setupInterrupt({ interruptImpl: async () => ({ status }) });
    await mgr.interrupt("a1");
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("keeps an accepted interrupt successful when the audit observer throws", async () => {
    const logger = stubLogger();
    const { mgr, onBotAuditEvent } = setupInterrupt({
      logger,
      onBotAuditEvent: vi.fn(() => { throw new Error("audit unavailable"); }),
      interruptImpl: async ({ requestId }) => ({ status: "accepted" as const, requestId, turnId: "turn_1" }),
    });
    await expect(mgr.interrupt("a1")).resolves.toBeUndefined();
    expect(onBotAuditEvent).toHaveBeenCalledOnce();
    expect(logger.calls.debug.map(([message]) => message)).toContain("audit emit failed (turn interrupt)");
  });
});

describe("AgentProcessManager — nap without handoff", () => {
  it.each([false, true])("waits for physical close and preserves real queued work (%s)", async (newWork) => {
    const old = fakeSession("nap-old");
    const next = fakeSession("nap-new");
    const factory = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next);
    const forgetSession = vi.fn(() => true);
    const setSession = vi.fn((..._args: unknown[]) => true);
    const mgr = createTestManager({
      sessionFactory: factory,
      timeline: timelineStub({ setSession, forgetSession, resumeSessionId: () => null }),
    });
    mgr.register("a1");
    await startAndInit(mgr, old, { msg: { id: "first", text: "original work" }, sessionId: "old-backend" });
    expect(mgr.snapshot().agents.a1.sessionId).toBe("old-backend");
    const nap = mgr.resetSession("a1", {
      runtimeConfig: B1_RUNTIME_CONFIG,
      launchId: "nap-launch",
      barrierType: "nap",
    });
    const napDone = trackSettled(nap);
    await Promise.resolve();
    await Promise.resolve();
    expect(napDone()).toBe(false);
    const secondNap = mgr.resetSession("a1", {
      runtimeConfig: B1_RUNTIME_CONFIG,
      launchId: "second-nap",
      barrierType: "nap",
    });
    const secondDone = trackSettled(secondNap);
    await Promise.resolve();
    expect(secondDone()).toBe(false);
    await old.fire("runtime_event", { kind: "session_init", sessionId: "late-old" });
    expect(setSession).toHaveBeenCalledTimes(1);
    expect(mgr.snapshot().agents.a1.sessionId).toBeNull();
    expect(forgetSession).toHaveBeenCalledWith("a1", "nap", undefined);
    if (newWork) mgr.deliver("a1", { id: "real", text: "new real work" });
    expect(factory).toHaveBeenCalledTimes(1);
    await old.fire("exit", { reason: "requested", code: 0 });
    await Promise.all([nap, secondNap]);
    expect(napDone()).toBe(true);
    expect(secondDone()).toBe(true);
    expect(factory).toHaveBeenCalledTimes(newWork ? 2 : 1);
    if (newWork) {
      expect(factory.mock.calls[1][0].ctx.prompt).toContain("new real work");
      expect(factory.mock.calls[1][0].ctx.config.sessionId).toBeUndefined();
      await old.fire("runtime_event", { kind: "session_init", sessionId: "stale-old" });
      expect(mgr.snapshot().agents.a1.sessionId).not.toBe("stale-old");
    } else {
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null, resetting: false });
      for (const hours of [3, 6, 9, 24, 48, 72]) {
        const effects = dispatchTick(mgr, Date.now() + hours * 60 * 60 * 1_000);
        expect(effects).toEqual([]);
        expect(factory).toHaveBeenCalledTimes(1);
      }
      mgr.deliver("a1", { id: "later", text: "later real work" });
      expect(factory).toHaveBeenCalledTimes(2);
      expect(factory.mock.calls[1][0].ctx.prompt).toContain("later real work");
    }
  });

  it("leaves an empty session idle for three days and naps without a synthetic wake", async () => {
    const { mgr } = makeManager();
    for (const hours of [3, 6, 24, 48, 72]) {
      const effects = dispatchTick(mgr, hours * 60 * 60 * 1_000);
      expect(effects).toEqual([]);
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null });
    }
    await mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "nap-idle", barrierType: "nap" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null, resetting: false, inbox: [] });
  });
});

describe("AgentProcessManager — idle memory maintenance", () => {
  it.each([false, true])("forgets old session and wakes a fresh session with concise prompt (hibernated=%s), clearing dirty only on commit", async (hibernated) => {
    let now = 0;
    let forgotten = false;
    const first = fakeSession("maintenance-first");
    const fresh = fakeSession("maintenance-fresh");
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(fresh);
    const forgetSession = vi.fn(() => {
      forgotten = true;
      return true;
    });
    const stopFirst = vi.spyOn(first, "stop");
    const sendFirst = vi.spyOn(first, "send");
    const mgr = createTestManager({
      sessionFactory: factory,
      timeline: timelineStub({
        setSession: () => true,
        forgetSession,
        resumeSessionId: () => (forgotten ? null : "saved-session"),
      }),
      now: () => now,
      idleTimeoutMs: 0,
      idleResetTimeoutMs: 1_000,
    });
    mgr.register("a1");
    await startAndInit(mgr, first, {
      msg: { id: "first", text: "original" },
      sessionId: "saved-session",
      turnEnd: true,
    });
    if (hibernated) await first.fire("exit", { reason: "requested", code: 0 });
    const tick = (time: number) => {
      now = time;
      dispatchTick(mgr, now);
    };
    tick(1_000);
    tick(1_001);
    expect(forgetSession).toHaveBeenCalledWith("a1", "reset_session", "saved-session");
    expect(sendFirst).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1).toMatchObject({
      sessionId: null,
      memoryMaintenanceDirty: true,
      memoryMaintenanceInFlight: true,
    });
    if (!hibernated) {
      await vi.waitFor(() => expect(stopFirst).toHaveBeenCalledOnce());
      await first.fire("exit", { reason: "requested", code: 0 });
    }
    expect(factory).toHaveBeenCalledTimes(2);
    // Brand-new empty session: NEVER resumes old expired-cache sessionId.
    expect(factory.mock.calls[1][0].ctx.config.sessionId).toBeUndefined();
    const deliveredPrompt = factory.mock.calls[1][0].ctx.prompt;
    expect(deliveredPrompt).toBe(MEMORY_MAINTENANCE_PROMPT);
    expect(deliveredPrompt).toContain("You just woke up in a fresh session");
    expect(deliveredPrompt).toContain("$ALOOK_CLI commit --no-reset --stdin");
    expect(deliveredPrompt).toContain("$ALOOK_CLI message mark list");
    fresh.startResolver?.();
    await Promise.resolve();
    await fresh.fire("runtime_event", { kind: "session_init", sessionId: "fresh-session" });
    // Before commit, dirty and inFlight remain true.
    expect(mgr.snapshot().agents.a1).toMatchObject({
      sessionId: "fresh-session",
      memoryMaintenanceDirty: true,
      memoryMaintenanceInFlight: true,
    });
    // Bot runs `commit --no-reset`: clears dirty & inFlight and stays awake in fresh-session.
    mgr.notifyMemoryCommitted("a1");
    await fresh.fire("runtime_event", { kind: "turn_end", sessionId: "fresh-session" });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      sessionId: "fresh-session",
      memoryMaintenanceDirty: false,
      memoryMaintenanceInFlight: false,
      memoryMaintenanceBlocked: false,
    });
  });

  it("blocks maintenance without infinite loop when fresh maintenance turn finishes without calling commit", async () => {
    let now = 0;
    const first = fakeSession("maint-no-commit-1");
    const fresh = fakeSession("maint-no-commit-2");
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(fresh);
    const mgr = createTestManager({
      sessionFactory: factory,
      now: () => now,
      idleTimeoutMs: 0,
      idleResetTimeoutMs: 1_000,
    });
    mgr.register("a1");
    await startAndInit(mgr, first, {
      msg: { id: "initial", text: "work" },
      sessionId: "old-session",
      turnEnd: true,
    });
    await first.fire("exit", { reason: "requested", code: 0 });
    now = 1_000;
    dispatchTick(mgr, now);
    expect(factory).toHaveBeenCalledTimes(2);
    fresh.startResolver?.();
    await Promise.resolve();
    await fresh.fire("runtime_event", { kind: "session_init", sessionId: "fresh-no-commit" });
    await fresh.fire("runtime_event", { kind: "turn_end", sessionId: "fresh-no-commit" });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      sessionId: "fresh-no-commit",
      memoryMaintenanceInFlight: false,
      memoryMaintenanceBlocked: true,
    });
    now = 10_000;
    dispatchTick(mgr, now);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("keeps live Claude set_model without restarting and falls back to restart when effort also changes", async () => {
    const claudeCfg = (
      revision: number,
      modelName: string,
      reasoningEffort?: RuntimeConfig["reasoningEffort"],
    ): RuntimeConfig => ({
      version: 1,
      runtime: "claude",
      model: { kind: "named", name: modelName },
      mode: { kind: "default" },
      ...(reasoningEffort ? { reasoningEffort } : {}),
      runtimeConfigRevision: revision,
    });
    const first = fakeSession("claude-live-1");
    const second = fakeSession("claude-live-2");
    const updateSettings = vi.fn(async (input: { reasoningEffort: string | null; model?: string | null }) => ({
      status: "applied" as const,
      observed: input,
    }));
    first.updateSettings = updateSettings;
    const stopFirst = vi.spyOn(first, "stop");
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const mgr = createTestManager({
      driverFor: () => fakeDriver("claude"),
      sessionFactory: factory,
    });
    mgr.register("a1", { runtimeConfig: claudeCfg(1, "opus", "high") });
    await startAndInit(mgr, first, { msg: { id: "m1", text: "hi" }, sessionId: "s-claude", turnEnd: true });

    // Model-only change invokes live updateSettings without stopping the process.
    await expect(mgr.updateRuntimeConfig("a1", claudeCfg(2, "sonnet", "high"))).resolves.toBe("applied");
    expect(updateSettings).toHaveBeenCalledWith({ reasoningEffort: "high", model: "sonnet" });
    expect(stopFirst).not.toHaveBeenCalled();

    // Changing both model and effort falls back to safe-boundary restart.
    await expect(mgr.updateRuntimeConfig("a1", claudeCfg(3, "haiku", "low"))).resolves.toBe("saved_for_start");
    expect(stopFirst).toHaveBeenCalledOnce();
    await mgr.stopAll();
  });

  it("preserves idle_stop semantics on running maintenance_wake (no teardown stop) and handles unread/reset/steer/commit races", async () => {
    // 1. P1-1 + P2-4a: running maintenance_wake preserves idle_stop (skips onAgentTeardown('stop') & endReason='interrupted')
    //    and strips unread arriving during the stop window with retryable onUnreadDropped.
    {
      let now = 0;
      const first = fakeSession("maint-stop-1");
      const fresh = fakeSession("maint-stop-2");
      const onAgentTeardown = vi.fn();
      const onTurnEnded = vi.fn();
      const onUnreadDropped = vi.fn();
      const stopSpy = vi.spyOn(first, "stop");
      const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(fresh);
      const mgr = createTestManager({
        sessionFactory: factory,
        onAgentTeardown,
        onTurnEnded,
        onUnreadDropped,
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
      });
      mgr.register("a1");
      await startAndInit(mgr, first, { msg: { id: "real-1", text: "work" }, sessionId: "s-1", turnEnd: true });

      now = 1_000;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledWith(expect.objectContaining({ reason: "idle_timeout" })));
      // Unread arrives while oldSession is stopping.
      mgr.deliver("a1", {
        id: "u-race",
        text: "unread during stop",
        includeWakeFooter: true,
        unreadLaunchId: "l-race",
      });
      await first.fire("exit", { reason: "requested", code: 0 });
      expect(onAgentTeardown).not.toHaveBeenCalled();
      expect(onTurnEnded).not.toHaveBeenCalledWith(expect.objectContaining({ endReason: "interrupted" }));
      expect(onUnreadDropped).toHaveBeenCalledWith("a1", "l-race", true);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(factory.mock.calls[1]![0].ctx.prompt).toBe(MEMORY_MAINTENANCE_PROMPT);
      fresh.startResolver?.();
      await Promise.resolve();
      await fresh.fire("runtime_event", { kind: "session_init", sessionId: "s-fresh" });
      mgr.notifyMemoryCommitted("a1");
      await fresh.fire("runtime_event", { kind: "turn_end", sessionId: "s-fresh" });
      expect(mgr.snapshot().agents.a1).toMatchObject({
        memoryMaintenanceDirty: false,
        memoryMaintenanceInFlight: false,
      });
      await mgr.stopAll();
    }

    // 2. P2-4b + P2-4c: mid-maintenance real steer keeps dirty=true (no false blocked), and manual-turn commit stays clean.
    {
      const slot = dailyResetSlotMs(new Date(2026, 11, 10, 5, 0, 0, 0).getTime(), "a1")!;
      let now = slot.slotMs - 120_000;
      const first = fakeSession("maint-steer-1");
      const fresh = fakeSession("maint-steer-2");
      const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(fresh);
      const mgr = createTestManager({
        sessionFactory: factory,
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 3 * 60 * 60_000,
      });
      mgr.register("a1");
      await startAndInit(mgr, first, { msg: { id: "real-init", text: "init" }, sessionId: "s-init", turnEnd: true });
      now = slot.slotMs;
      dispatchTick(mgr, now);
      await first.fire("exit", { reason: "requested", code: 0 });
      fresh.startResolver?.();
      await Promise.resolve();
      await fresh.fire("runtime_event", { kind: "session_init", sessionId: "s-daily-fresh" });
      expect(mgr.snapshot().activeDailyReset?.agentId).toBe("a1");

      // Real user message steers mid-maintenance turn.
      mgr.deliver("a1", { id: "steer-user", text: "urgent question" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.activeTurnReal).toBe(true));
      await fresh.fire("runtime_event", { kind: "turn_end", sessionId: "s-daily-fresh" });
      expect(mgr.snapshot().agents.a1).toMatchObject({
        memoryMaintenanceDirty: true,
        memoryMaintenanceInFlight: false,
        memoryMaintenanceBlocked: false,
      });
      expect(mgr.snapshot().activeDailyReset).toBeNull();

      // Manual commit --no-reset during a real turn must NOT be re-dirtied on turn_end.
      mgr.deliver("a1", { id: "manual-turn", text: "do commit --no-reset" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.activeTurnReal).toBe(true));
      mgr.notifyMemoryCommitted("a1");
      await fresh.fire("runtime_event", { kind: "turn_end", sessionId: "s-daily-fresh" });
      expect(mgr.snapshot().agents.a1.memoryMaintenanceDirty).toBe(false);
      await mgr.stopAll();
    }

    // 3. P2-4d: agent:reset racing a stopping maintenance_wake strips stale maintenance prompt ahead of REWAKE_PROMPT.
    {
      let now = 0;
      const first = fakeSession("maint-reset-race-1");
      const afterReset = fakeSession("maint-reset-race-2");
      const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(afterReset);
      const mgr = createTestManager({
        sessionFactory: factory,
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
      });
      mgr.register("a1");
      await startAndInit(mgr, first, { msg: { id: "w1", text: "work" }, sessionId: "s-race", turnEnd: true });
      now = 1_000;
      dispatchTick(mgr, now);
      // Before old session exits, owner issues explicit resetSession.
      await mgr.resetSession("a1", {
        runtimeConfig: B1_RUNTIME_CONFIG,
        launchId: "owner-reset",
        rewakePrompt: "owner rewake only",
      });
      await first.fire("exit", { reason: "requested", code: 0 });
      expect(factory).toHaveBeenCalledTimes(2);
      expect(factory.mock.calls[1]![0].ctx.prompt).toBe("owner rewake only");
      await mgr.stopAll();
    }
  });
});

describe("AgentProcessManager runtime config revisions", () => {
  const config = (revision: number, reasoningEffort: RuntimeConfig["reasoningEffort"]): RuntimeConfig => ({
    version: 1,
    runtime: "codex",
    model: { kind: "default" },
    mode: { kind: "default" },
    reasoningEffort,
    runtimeConfigRevision: revision,
  });

  async function startConfigTurn(
    mgr: AgentProcessManager,
    session: FakeSession,
    opts: { text?: string; register?: boolean; complete?: boolean; waitIdle?: boolean } = {},
  ) {
    if (opts.register !== false) mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: opts.text ?? "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    if (opts.complete) {
      await completeTurn(session);
      if (opts.waitIdle !== false) {
        await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("none"));
      }
    }
  }

  function makeFallbackPair(oldName: string, newName: string) {
    const oldSession = fakeSession(oldName);
    const replacementSession = fakeSession(newName);
    const created: FakeSession[] = [];
    const mgr = createTestManager({
      sessionFactory: () => {
        const session = created.length === 0 ? oldSession : replacementSession;
        created.push(session);
        return session;
      },
    });
    return {
      mgr,
      oldSession,
      replacementSession,
      created,
      oldStop: vi.spyOn(oldSession, "stop"),
      oldSend: vi.spyOn(oldSession, "send"),
      replacementStart: vi.spyOn(replacementSession, "start"),
    };
  }

  it("settles an acknowledged revision without restarting or applying it twice", async () => {
    const { mgr, session } = makeManager();
    session.updateSettings = vi.fn(async () => ({ status: "acknowledged", effective: "next_turn" } as const));
    const stop = vi.spyOn(session, "stop");
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "work" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    await completeTurn(session);
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("acknowledged");
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("idempotent");
    expect(session.updateSettings).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    await mgr.stopAll();
  });

  it("coalesces busy updates and applies only the newest revision after turn completion", async () => {
    const { mgr, session } = makeManager();
    const updateSettings = vi.fn(async () => ({
      status: "applied" as const,
      observed: { reasoningEffort: "high" as const },
    }));
    session.updateSettings = updateSettings;
    await startConfigTurn(mgr, session, { text: "work" });

    await expect(mgr.updateRuntimeConfig("a1", config(2, "medium"))).resolves.toBe("deferred");
    await expect(mgr.updateRuntimeConfig("a1", config(3, "high"))).resolves.toBe("deferred");
    expect(updateSettings).not.toHaveBeenCalled();

    await completeTurn(session);
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledTimes(1));
    expect(updateSettings).toHaveBeenCalledWith({ reasoningEffort: "high" });
  });

  it("ignores stale updates and rejects a conflicting tuple at the same revision", async () => {
    const { mgr } = makeManager();
    await expect(mgr.updateRuntimeConfig("offline", config(4, "high"))).resolves.toBe("saved_for_start");
    await expect(mgr.updateRuntimeConfig("offline", config(3, "low"))).resolves.toBe("stale");
    await expect(mgr.updateRuntimeConfig("offline", config(4, "high"))).resolves.toBe("idempotent");
    await expect(mgr.updateRuntimeConfig("offline", config(4, "medium"))).rejects.toThrow(
      "Conflicting runtime config",
    );
  });

  it("holds an idle admission until an in-flight native update succeeds", async () => {
    const { mgr, session } = makeManager();
    const pendingUpdate = makeDeferred<{ status: "applied"; observed: { reasoningEffort: "high" } }>();
    const updateSettings = vi.fn(() => pendingUpdate.promise);
    session.updateSettings = updateSettings;
    const send = vi.spyOn(session, "send");
    await startConfigTurn(mgr, session, { complete: true });

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledOnce());
    mgr.deliver("a1", { id: "after-update", text: "after update" });
    expect(send).not.toHaveBeenCalled();

    pendingUpdate.resolve({ status: "applied", observed: { reasoningEffort: "high" } });
    await expect(updating).resolves.toBe("applied");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      id: "after-update",
      text: "after update",
    }));
  });

  it("converges a newer config supplied by an idle re-registration", async () => {
    const { mgr, session } = makeManager();
    session.updateSettings = vi.fn(async () => ({
      status: "applied" as const,
      observed: { reasoningEffort: "high" as const },
    }));
    await startConfigTurn(mgr, session, { complete: true });

    mgr.register("a1", { runtimeConfig: config(2, "high") });

    await vi.waitFor(() => expect(session.updateSettings).toHaveBeenCalledWith({ reasoningEffort: "high" }));
  });

  it("classifies already-applied pending revisions as idempotent or stale", async () => {
    const { mgr, session } = makeManager();
    await startConfigTurn(mgr, session, { register: false, complete: true, waitIdle: false });
    const internal = mgr as unknown as {
      appliedRuntimeConfigs: Map<string, RuntimeConfig>;
      pendingRuntimeConfigUpdates: Map<string, RuntimeConfig>;
      convergeRuntimeConfig(agentId: string): Promise<string>;
    };
    internal.appliedRuntimeConfigs.set("a1", config(4, "high"));

    internal.pendingRuntimeConfigUpdates.set("a1", config(4, "high"));
    await expect(internal.convergeRuntimeConfig("a1")).resolves.toBe("idempotent");

    internal.pendingRuntimeConfigUpdates.set("a1", config(3, "medium"));
    await expect(internal.convergeRuntimeConfig("a1")).resolves.toBe("stale");
  });

  it("saves a newer revision for the next start when the session changes during a native apply", async () => {
    const { mgr, session } = makeManager();
    const pendingUpdate = makeDeferred<{ status: "applied"; observed: { reasoningEffort: "high" } }>();
    session.updateSettings = vi.fn(() => pendingUpdate.promise);
    await startConfigTurn(mgr, session, { complete: true });

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(session.updateSettings).toHaveBeenCalledOnce());
    await expect(mgr.updateRuntimeConfig("a1", config(3, "medium"))).resolves.toBe("deferred");
    (mgr as unknown as { sessions: Map<string, FakeSession> }).sessions.delete("a1");
    pendingUpdate.resolve({ status: "applied", observed: { reasoningEffort: "high" } });

    await expect(updating).resolves.toBe("saved_for_start");
  });

  it("recovers when boundary convergence itself rejects", async () => {
    const { mgr, session, logger } = makeManager();
    session.updateSettings = vi.fn(async () => Object.defineProperty({}, "status", {
      get() { throw new Error("malformed settings result"); },
    }) as never);
    const stop = vi.spyOn(session, "stop");
    await startConfigTurn(mgr, session);
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("deferred");

    await completeTurn(session);

    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(hasLog(logger.calls.error, "runtime config convergence failed")).toBe(true);
  });

  it("falls back once at the boundary and keeps queued work recoverable when native apply is unsupported", async () => {
    const { mgr, oldSession, replacementSession, created, oldStop, oldSend, replacementStart } =
      makeFallbackPair("reasoning-old", "reasoning-new");
    const updateSettings = vi.fn(async () => ({ status: "unsupported" as const }));
    oldSession.updateSettings = updateSettings;

    await startConfigTurn(mgr, oldSession, { text: "current turn" });
    await expect(mgr.updateRuntimeConfig("a1", config(2, "xhigh"))).resolves.toBe("deferred");
    mgr.deliver("a1", { id: "queued-first", text: "first queued message" });
    mgr.deliver("a1", { id: "queued-second", text: "second queued message" });
    expect(oldSend).not.toHaveBeenCalled();

    await completeTurn(oldSession);
    await vi.waitFor(() => expect(oldStop).toHaveBeenCalledTimes(1));
    expect(updateSettings).toHaveBeenCalledOnce();
    expect(oldSend).not.toHaveBeenCalled();

    await oldSession.fire("exit", { reason: "requested", code: 0, signal: null });
    await vi.waitFor(() => expect(created).toEqual([oldSession, replacementSession]));
    expect(replacementStart).toHaveBeenCalledTimes(1);
    expect(replacementStart).toHaveBeenCalledWith(expect.objectContaining({
      id: "queued-first",
      text: "first queued message",
    }));
  });

  it("falls back from an idle native apply throw without stranding revision-fenced unread", async () => {
    const { mgr, oldSession, replacementSession, created, oldStop, oldSend, replacementStart } =
      makeFallbackPair("reasoning-idle-throw-old", "reasoning-idle-throw-new");
    const pendingUpdate = makeDeferred<never>();
    oldSession.updateSettings = vi.fn(() => pendingUpdate.promise);

    await startConfigTurn(mgr, oldSession, { text: "first turn", complete: true });

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(oldSession.updateSettings).toHaveBeenCalledOnce());
    mgr.deliver("a1", { id: "queued-idle-throw", text: "must survive" });
    expect(oldSend).not.toHaveBeenCalled();

    pendingUpdate.reject(new Error("idle settings exploded"));
    await expect(updating).resolves.toBe("saved_for_start");
    expect(oldStop).toHaveBeenCalledOnce();
    expect(oldSend).not.toHaveBeenCalled();

    await oldSession.fire("exit", { reason: "requested", code: 0, signal: null });
    await vi.waitFor(() => expect(created).toEqual([oldSession, replacementSession]));
    expect(replacementStart).toHaveBeenCalledWith(expect.objectContaining({
      id: "queued-idle-throw",
      text: "must survive",
    }));
  });

  it("keeps queued work behind the revision barrier when a live apply throws", async () => {
    const { mgr, oldSession, replacementSession, created, oldStop, oldSend, replacementStart } =
      makeFallbackPair("reasoning-throw-old", "reasoning-throw-new");
    oldSession.updateSettings = vi.fn(async () => {
      throw new Error("native settings exploded");
    });

    await startConfigTurn(mgr, oldSession, { text: "current turn" });
    await expect(mgr.updateRuntimeConfig("a1", config(2, "max"))).resolves.toBe("deferred");
    mgr.deliver("a1", { id: "queued-after-throw", text: "must wait" });

    await completeTurn(oldSession);
    await vi.waitFor(() => expect(oldStop).toHaveBeenCalledOnce());
    expect(oldSend).not.toHaveBeenCalled();

    await oldSession.fire("exit", { reason: "requested", code: 0, signal: null });
    await vi.waitFor(() => expect(created).toEqual([oldSession, replacementSession]));
    expect(replacementStart).toHaveBeenCalledWith(expect.objectContaining({
      id: "queued-after-throw",
      text: "must wait",
    }));
  });
});

function recordObservedTurn(
  recorder: ReturnType<typeof createTimelineRecorder>,
  agentId: string,
  rootTurnId: string,
  messages: Parameters<ReturnType<typeof createTimelineRecorder>["recordInboxPull"]>[2],
): void {
  const owner = {
    sessionInstanceId: `fixture-${rootTurnId}`,
    rootTurnId,
    barrierGeneration: recorder.barrierGeneration(agentId),
  };
  recorder.beginTurn(agentId, owner);
  recorder.recordInboxPull(agentId, owner, messages);
  recorder.finalizeTurn(agentId, owner);
}

describe("AgentProcessManager — repeated backend-session stall recovery", () => {
  const stallTimeline = (overrides: Record<string, unknown> = {}) => timelineStub({
    recordSessionStall: () => true,
    clearSessionStall: () => true,
    forgetSession: () => true,
    ...overrides,
  });

  const poisonedResume = (sessionId = "sess-poison") => ({
    resumeSessionId: () => sessionId,
    resolveResumeSession: () => ({
      kind: "session" as const,
      sessionId,
      stalledSessionId: sessionId,
      fencedSessionId: null,
    }),
  });

  const poisonedBase = () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] });

  const makeStallRecorder = (timelineDir: string, now?: () => number) => createTimelineRecorder({
    timelineDirFor: () => timelineDir,
    providerFor: () => "codex",
    ...(now ? { now: () => new Date(now()) } : {}),
  });

  const recordHealthyTurn = (
    recorder: ReturnType<typeof createTimelineRecorder>,
    turnId: string,
    text: string,
    atMs?: number,
  ) => recordObservedTurn(recorder, "a1", turnId, [{
    seq: "#1",
    channel: "/test/general",
    sender: "@tester#0001",
    content: { text },
    time: new Date(atMs ?? Date.now()).toISOString(),
  }]);

  async function bootStallSession(opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
    name: string;
    sessionId: string;
    msg: Record<string, unknown>;
    registerSessionId?: string;
    startManager?: boolean;
  }) {
    const { name, sessionId, msg, registerSessionId, startManager, ...managerOpts } = opts;
    const session = fakeSession(name);
    session.stop = vi.fn(session.stop.bind(session));
    const manager = createTestManager({
      sessionFactory: () => session,
      ...(startManager ? { tickIntervalMs: 5, staleThresholdMs: 100 } : {}),
      ...managerOpts,
    });
    if (startManager) manager.start();
    manager.register("a1", registerSessionId ? { sessionId: registerSessionId } : undefined);
    await startAndInit(manager, session, { msg, sessionId });
    return { manager, session };
  }

  it("rejects a backend session before publishing it when setSession cannot persist control", async () => {
    const onAgentSession = vi.fn();
    const onRuntimeSessionEstablished = vi.fn();
    const onRuntimeSpawnFailed = vi.fn();
    const { manager, session } = await bootStallSession({
      name: "set-session-control-failure",
      sessionId: "sess-uncommitted",
      msg: { id: "set-failure", text: "hello" },
      timeline: stallTimeline({ setSession: () => false }),
      onAgentSession,
      onRuntimeSessionEstablished,
      onRuntimeSpawnFailed,
    });

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(onAgentSession).not.toHaveBeenCalled();
    expect(onRuntimeSessionEstablished).not.toHaveBeenCalled();
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "resume_control_update_failed");
    expect(manager.snapshot().agents.a1.sessionId).toBeNull();
  });

  it("defers a first stall termination when the durable attempt transition fails", () => withFakeTimers(async () => {
    const clock = makeTestClock(0, 5);
    const onBotAuditEvent = vi.fn();
    let controlWritable = false;
    const recordSessionStall = vi.fn(() => controlWritable);
    const { manager, session } = await bootStallSession({
      name: "attempt-control-failure",
      sessionId: "sess-poison",
      msg: { id: "attempt-failure", text: "hello" },
      startManager: true,
      timeline: stallTimeline({ recordSessionStall }),
      onBotAuditEvent,
      now: clock.now,
    });

    await clock.advance(100);
    expect(session.stop).not.toHaveBeenCalled();
    expect(manager.snapshot().agents.a1).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: null,
      stoppingSince: null,
    });
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      expect.objectContaining({
        kind: "error",
        payload: expect.objectContaining({ code: "resume_control_update_failed" }),
      }),
      expect.anything(),
    );
    expect(auditErrors(onBotAuditEvent, "stall_timeout")).toHaveLength(0);

    controlWritable = true;
    await clock.advance(105);
    expect(recordSessionStall).toHaveBeenCalledTimes(2);
    expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(manager.snapshot().agents.a1).toMatchObject({ status: "stopping", stalledSessionId: "sess-poison" });
    expect(auditErrors(onBotAuditEvent, "stall_timeout")).toHaveLength(1);
  }));

  it("defers a repeated stall termination and restores the exact session when fencing fails", () => withFakeTimers(async () => {
    const clock = makeTestClock(0, 5);
    const onBotAuditEvent = vi.fn();
    let controlWritable = false;
    const forgetSession = vi.fn(() => controlWritable);
    const { manager, session } = await bootStallSession({
      name: "fence-control-failure",
      sessionId: "sess-poison",
      msg: { id: "fence-failure", text: "hello" },
      startManager: true,
      timeline: stallTimeline({ ...poisonedResume(), forgetSession }),
      onBotAuditEvent,
      now: clock.now,
    });

    await clock.advance(100);
    expect(session.stop).not.toHaveBeenCalled();
    expect(manager.snapshot().agents.a1).toMatchObject({
      status: "running",
      sessionId: "sess-poison",
      stalledSessionId: "sess-poison",
      stoppingSince: null,
    });
    expect(auditErrors(onBotAuditEvent, "resume_control_update_failed")).toHaveLength(1);
    expect(auditErrors(onBotAuditEvent, "stall_timeout")).toHaveLength(0);

    controlWritable = true;
    await clock.advance(105);
    expect(forgetSession).toHaveBeenCalledTimes(2);
    expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(manager.snapshot().agents.a1).toMatchObject({
      status: "stopping",
      sessionId: null,
      stalledSessionId: null,
    });
    expect(auditErrors(onBotAuditEvent, "stall_timeout")).toHaveLength(1);
  }));

  it("keeps the allowance consumed when its durable clear transition fails", async () => {
    const clearSessionStall = vi.fn(() => false);
    const { manager, session } = await bootStallSession({
      name: "clear-control-failure",
      sessionId: "sess-poison",
      msg: { id: "clear-failure", text: "hello" },
      timeline: stallTimeline({ ...poisonedResume(), clearSessionStall }),
    });
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "sess-poison" });

    expect(clearSessionStall).toHaveBeenCalledWith("a1", "sess-poison");
    expect(manager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");
  });

  for (const barrierType of ["reset_session", "nap"] as const) {
    it(`aborts ${barrierType} before spawn/stop when its control transition fails`, async () => {
      const sessionFactory = vi.fn(() => fakeSession());
      const manager = createTestManager({
        sessionFactory,
        timeline: stallTimeline({ forgetSession: () => false }),
      });
      await expect(manager.resetSession("a1", {
        runtimeConfig: defaultRuntimeCfg(),
        launchId: "control-failure",
        rewakePrompt: "rewake",
        barrierType,
      })).rejects.toThrow("resume control could not be persisted");
      expect(sessionFactory).not.toHaveBeenCalled();
      expect(manager.snapshot().agents.a1).toBeUndefined();
    });
  }

  it("allows a genuinely different server session after an exact-session fence", () => withTempDir("stall-new-session-", async (timelineDir) => {
    makeStallRecorder(timelineDir).forgetSession("a1", "stall_recovery", "sess-poison");
    let launch: LaunchContext | undefined;
    const manager = createTestManager({
      baseContextFor: poisonedBase,
      sessionFactory: (hooks) => {
        launch = hooks.ctx;
        return fakeSession("different-session");
      },
      timeline: makeStallRecorder(timelineDir),
    });
    manager.register("a1", { sessionId: "sess-fresh" });
    manager.deliver("a1", { id: "fresh-candidate", seq: 1, text: "fresh" });
    expect(launch?.config.sessionId).toBe("sess-fresh");
    await manager.stopAll();
  }));

  it("rejects a stale fenced server candidate after a newer healthy timeline session", () => withTempDir("stall-stale-after-fresh-", async (timelineDir) => {
    const writer = makeStallRecorder(timelineDir);
    writer.forgetSession("a1", "stall_recovery", "sess-poison");
    writer.setSession("a1", "sess-healthy");
    recordHealthyTurn(writer, "healthy-after-fence", "healthy");
    const reader = makeStallRecorder(timelineDir);
    expect(reader.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "session", sessionId: "sess-healthy", stalledSessionId: null, fencedSessionId: "sess-poison" },
    );

    let launch: LaunchContext | undefined;
    const manager = createTestManager({
      baseContextFor: poisonedBase,
      sessionFactory: (hooks) => {
        launch = hooks.ctx;
        return fakeSession("fresh-after-stale");
      },
      timeline: reader,
    });
    manager.register("a1", { sessionId: "sess-poison" });
    manager.deliver("a1", { id: "stale-candidate", seq: 2, text: "must fresh-start" });
    expect(launch?.config.sessionId).toBeUndefined();
    await manager.stopAll();
  }));

  it("a durable clean marker replenishes the allowance after manager reconstruction", () => withFakeTimers(() => withTempDir("stall-clean-restart-", async (timelineDir) => {
    const clock = makeTestClock(0, 5);
    const writer = makeStallRecorder(timelineDir, clock.now);
    writer.setSession("a1", "sess-healthy");
    recordHealthyTurn(writer, "healthy-clean-marker", "healthy", clock.now());
    writer.recordSessionStall("a1", "sess-healthy");
    writer.clearSessionStall("a1", "sess-healthy");

    const reader = makeStallRecorder(timelineDir, clock.now);
    const { manager } = await bootStallSession({
      name: "clean-restart",
      sessionId: "sess-healthy",
      registerSessionId: "sess-healthy",
      msg: { id: "healthy-retry", seq: 2, text: "next" },
      startManager: true,
      timeline: reader,
      now: clock.now,
    });
    expect(manager.snapshot().agents.a1.stalledSessionId).toBeNull();

    await clock.advance(100);
    expect(manager.snapshot().agents.a1.sessionId).toBe("sess-healthy");
    expect(reader.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "session", sessionId: "sess-healthy", stalledSessionId: "sess-healthy", fencedSessionId: null },
    );
    await manager.stopAll();
  })));

  it("restores a marker-only allowance against a stale server/base session candidate", () => withFakeTimers(() => withTempDir("stall-marker-only-", async (timelineDir) => {
    const clock = makeTestClock(0, 5);
    makeStallRecorder(timelineDir, clock.now).recordSessionStall("a1", "sess-poison");

    const reader = makeStallRecorder(timelineDir, clock.now);
    expect(reader.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "none", stalledSessionId: "sess-poison", fencedSessionId: null },
    );
    const { manager } = await bootStallSession({
      name: "marker-only-restart",
      sessionId: "sess-poison",
      registerSessionId: "sess-poison",
      msg: { id: "marker-only-wake", seq: 1, text: "resume" },
      startManager: true,
      baseContextFor: poisonedBase,
      timeline: reader,
      now: clock.now,
    });
    expect(manager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");

    await clock.advance(100);
    expect(manager.snapshot().agents.a1.sessionId).toBeNull();
    expect(reader.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "barrier", type: "stall_recovery", forgottenSessionId: "sess-poison", fencedSessionId: "sess-poison" },
    );
    await manager.stopAll();
  })));

  it("restores the consumed allowance after rebuilding both manager and timeline recorder", () => withFakeTimers(() => withTempDir("stall-restart-", async (timelineDir) => {
    const clock = makeTestClock(0, 5);
    const firstRecorder = makeStallRecorder(timelineDir, clock.now);
    const { manager: firstManager } = await bootStallSession({
      name: "before-daemon-restart",
      sessionId: "sess-poison",
      registerSessionId: "sess-poison",
      msg: { id: "wake-before-restart", seq: 1, text: "first" },
      startManager: true,
      timeline: firstRecorder,
      now: clock.now,
    });
    recordHealthyTurn(firstRecorder, "before-daemon-restart", "first", clock.now());
    await clock.advance(100);
    expect(firstRecorder.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "session", sessionId: "sess-poison", stalledSessionId: "sess-poison", fencedSessionId: null },
    );
    await firstManager.stopAll();

    const secondRecorder = makeStallRecorder(timelineDir, clock.now);
    const { manager: secondManager, session: secondSession } = await bootStallSession({
      name: "after-daemon-restart",
      sessionId: "sess-poison",
      registerSessionId: "sess-poison",
      msg: { id: "wake-after-restart", seq: 2, text: "second" },
      startManager: true,
      baseContextFor: poisonedBase,
      timeline: secondRecorder,
      now: clock.now,
    });
    expect(secondManager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");

    await clock.advance(200);
    expect(secondSession.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(secondManager.snapshot().agents.a1.sessionId).toBeNull();
    expect(secondRecorder.resolveResumeSession("a1", "codex")).toEqual(
      { kind: "barrier", type: "stall_recovery", forgottenSessionId: "sess-poison", fencedSessionId: "sess-poison" },
    );
    await secondManager.stopAll();
  })));

  it("resumes once, then durably fences the poisoned session across every fallback source", () => withFakeTimers(async () => {
    let now = 0;
    const tracker = makeStallTracker("sess-poison", "instance");
    const mgr = createTestManager({
      baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
      sessionFactory: tracker.sessionFactory,
      timeline: tracker.timeline,
      now: () => now,
      tickIntervalMs: 5,
      staleThresholdMs: 100,
    });
    mgr.start();
    mgr.register("a1", { sessionId: "sess-poison" });
    mgr.deliver("a1", { id: "wake-1", seq: 1, text: "first" });
    tracker.sessions[0]!.startResolver?.();
    await tracker.sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

    now = 100;
    await vi.advanceTimersByTimeAsync(5);
    expect(tracker.sessions[0]!.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(tracker.recordSessionStall).toHaveBeenCalledWith("a1", "sess-poison");
    expect(tracker.forgetSession).not.toHaveBeenCalled();

    await tracker.sessions[0]!.fire("runtime_event", { kind: "turn_end" });
    mgr.deliver("a1", { id: "wake-2", seq: 2, text: "second" });
    await tracker.sessions[0]!.fire("exit", { code: 0, reason: "requested" });
    expect(tracker.launches[1]!.config.sessionId).toBe("sess-poison");
    tracker.sessions[1]!.startResolver?.();
    await tracker.sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

    now = 200;
    await vi.advanceTimersByTimeAsync(5);
    expect(tracker.forgetSession).toHaveBeenCalledWith("a1", "stall_recovery", "sess-poison");
    expect(mgr.snapshot().agents.a1.sessionId).toBeNull();

    await tracker.sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
    expect(tracker.setSession).toHaveBeenCalledTimes(2);

    mgr.register("a1", { sessionId: "sess-poison" });
    mgr.deliver("a1", { id: "wake-3", seq: 3, text: "third" });
    await tracker.sessions[1]!.fire("exit", { code: 0, reason: "requested" });
    expect(tracker.launches[2]!.config.sessionId).toBeUndefined();
    expect(tracker.sessions).toHaveLength(3);
  }));
});

function makeStallTracker(sessionId: string, prefix: string) {
  const sessions: FakeSession[] = [];
  const launches: LaunchContext[] = [];
  let resolution:
    | { kind: "session"; sessionId: string; stalledSessionId: string | null; fencedSessionId: string | null }
    | { kind: "barrier"; type: "stall_recovery"; forgottenSessionId: string | null; fencedSessionId: string | null } = {
    kind: "session",
    sessionId,
    stalledSessionId: null,
    fencedSessionId: null,
  };
  const setSession = vi.fn();
  const recordSessionStall = vi.fn((_agentId: string, sid: string) => {
    resolution = { kind: "session", sessionId: sid, stalledSessionId: sid, fencedSessionId: null };
    return true;
  });
  const forgetSession = vi.fn((_agentId: string, _type?: string, forgottenSessionId?: string) => {
    resolution = {
      kind: "barrier",
      type: "stall_recovery",
      forgottenSessionId: forgottenSessionId ?? null,
      fencedSessionId: forgottenSessionId ?? null,
    };
    return true;
  });
  const sessionFactory: SessionFactory = (hooks) => {
    launches.push(hooks.ctx);
    const session = fakeSession(`${prefix}-${sessions.length + 1}`);
    session.stop = vi.fn(session.stop.bind(session));
    sessions.push(session);
    return session;
  };
  const timeline = timelineStub({
    setSession,
    resumeSessionId: () => (resolution.kind === "session" ? resolution.sessionId : null),
    resolveResumeSession: () => resolution,
    recordSessionStall,
    clearSessionStall: vi.fn(() => true),
    forgetSession,
  });
  return { sessions, launches, setSession, recordSessionStall, forgetSession, sessionFactory, timeline };
}

describe("AgentProcessManager — stall timeout error audit", () => {
  const EXPECTED_STALL_MESSAGE =
    "No response before timeout. Check your AI agent sign-in or network connection, then try again.";

  async function startAuditRun(
    opts: Parameters<typeof makeManager>[0] & { text?: string; sessionId: string; turnEnd?: boolean },
  ) {
    const { text = "hi", sessionId, turnEnd, ...rest } = opts;
    const clock = makeTestClock();
    const created = makeManager({ now: clock.now, tickIntervalMs: 5, ...rest });
    const stopSpy = vi.spyOn(created.session, "stop");
    created.mgr.start();
    await startAndInit(created.mgr, created.session, { msg: { seq: 1, text }, sessionId, turnEnd });
    return { ...created, clock, stopSpy };
  }

  it(
    "emits a single zero-PII stall_timeout audit on active-turn watchdog termination"
    + " and keeps post-kill exit free of abnormal_exit",
    () => withFakeTimers(async () => {
      const { session, onBotAuditEvent, clock } = await startAuditRun({
        staleThresholdMs: 100,
        text: "secret-prompt-token",
        sessionId: "sess-active-1",
      });
      await clock.advance(100);
      await session.fire("exit", { signal: "SIGKILL", reason: "requested" });

      const errorCalls = auditErrors(onBotAuditEvent);
      expect(errorCalls).toHaveLength(1);
      expect(errorCalls[0]).toEqual([
        "a1",
        {
          kind: "error",
          payload: { scope: "runtime", code: "stall_timeout", message: EXPECTED_STALL_MESSAGE, model: null },
        },
        expect.objectContaining({ sessionId: "sess-active-1" }),
      ]);
      expect(JSON.stringify(errorCalls[0])).not.toContain("secret-prompt-token");
    }),
  );

  it(
    "keeps intentional idle stop and stuck-reset termination silent with zero stall_timeout audit",
    () => withFakeTimers(async () => {
      const idleRun = await startAuditRun({
        staleThresholdMs: 500,
        idleTimeoutMs: 50,
        sessionId: "sess-idle",
        turnEnd: true,
      });
      await idleRun.clock.advance(60);
      expect(idleRun.stopSpy).toHaveBeenCalledWith({ reason: "idle_timeout", forceAfterMs: 2_000 });
      expect(auditErrors(idleRun.onBotAuditEvent)).toHaveLength(0);

      const resetRun = await startAuditRun({
        staleThresholdMs: 500,
        resetStuckThresholdMs: 50,
        sessionId: "sess-reset",
      });
      resetRun.mgr.markResetting("a1");
      await resetRun.clock.advance(60);
      expect(resetRun.stopSpy).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(auditErrors(resetRun.onBotAuditEvent)).toHaveLength(0);
    }),
  );

  it(
    "emits identical stall_timeout audits on first stall and fenced retry stall,"
    + " and dedupes duplicate effects per spawn",
    () => withFakeTimers(async () => {
      const clock = makeTestClock(0, 5);
      const onBotAuditEvent = vi.fn();
      const tracker = makeStallTracker("sess-repeat", "repeat");
      const mgr = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-repeat" } as LaunchContext["config"] }),
        sessionFactory: tracker.sessionFactory,
        timeline: tracker.timeline,
        onBotAuditEvent: onBotAuditEvent as never,
        now: clock.now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      mgr.start();
      mgr.register("a1", { sessionId: "sess-repeat" });
      mgr.deliver("a1", { id: "w1", seq: 1, text: "first" });
      tracker.sessions[0]!.startResolver?.();
      await tracker.sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-repeat" });

      await clock.advance(100);
      mgrInternal(mgr).host.applyEffect({ type: "terminate_stalled", agentId: "a1" });

      await tracker.sessions[0]!.fire("exit", { signal: "SIGKILL", reason: "requested" });
      tracker.sessions[1]!.startResolver?.();
      await tracker.sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-repeat" });
      await clock.advance(200);
      await tracker.sessions[1]!.fire("exit", { signal: "SIGKILL", reason: "requested" });

      const stallAudits = auditErrors(onBotAuditEvent, "stall_timeout");
      expect(stallAudits).toHaveLength(2);
      expect(stallAudits[0]![1]).toEqual(stallAudits[1]![1]);
      expect((stallAudits[0]![1] as { payload: { message: string } }).payload.message).toBe(EXPECTED_STALL_MESSAGE);
      expect(auditErrors(onBotAuditEvent, "abnormal_exit")).toHaveLength(0);
    }),
  );
});

describe("AgentProcessManager — runtime health callbacks", () => {
  it("ENOENT `error` followed by `exit` reports the failure ONCE with the specific code", async () => {
    const { mgr, session, onRuntimeSpawnFailed } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });

    // child_process emits `error` first (with ENOENT), then `exit`.
    await session.fire("error", { code: "ENOENT" });
    await session.fire("exit");

    expect(onRuntimeSpawnFailed).toHaveBeenCalledTimes(1);
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "ENOENT");
  });

  it("session.start().catch after `error` does NOT re-report — first path wins", async () => {
    const { mgr, session, onRuntimeSpawnFailed } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("error", { code: "ENOENT" });
    session.startRejector?.({ code: "spawn_threw" });
    // Let the .catch microtask drain.
    await new Promise((r) => setTimeout(r, 0));

    expect(onRuntimeSpawnFailed).toHaveBeenCalledTimes(1);
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "ENOENT");
  });

  it("`exit` alone (no `error`) reports as pre_handshake_exit", async () => {
    const { mgr, session, onRuntimeSpawnFailed } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("exit");

    expect(onRuntimeSpawnFailed).toHaveBeenCalledTimes(1);
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "pre_handshake_exit");
  });

  it("runtime_event marks the session established AND heals the runtime; subsequent error is session-level (no spawn-failed)", async () => {
    const session = fakeSession();
    const replacement = fakeSession();
    let opens = 0;
    const { mgr, onRuntimeSpawnFailed, onRuntimeSessionEstablished } = makeManager({ sessionFactory: () => opens++ === 0 ? session : replacement });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "text", text: "hi" });
    await session.fire("error", { code: "EPIPE" });
    await session.fire("exit");

    expect(onRuntimeSessionEstablished).toHaveBeenCalledWith("codex");
    expect(onRuntimeSpawnFailed).not.toHaveBeenCalled();
    expect(opens).toBe(2);
    await mgr.stopAll();
  });

  it("heals runtime health only from the typed session_started event", async () => {
    const { mgr, session, onRuntimeSessionEstablished } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "text", text: "one" });
    await session.fire("runtime_event", { kind: "text", text: "two" });
    await session.fire("runtime_event", { kind: "text", text: "three" });

    expect(onRuntimeSessionEstablished).not.toHaveBeenCalled();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    expect(onRuntimeSessionEstablished).toHaveBeenCalledTimes(1);
  });
});

describe("AgentProcessManager — raw runtime line tap (P0-1)", () => {
  it("keeps raw child-process parsing behind the injected logical-session boundary", async () => {
    const { driver, stdout, parseLine } = controllableChildDriver("codex");
    const onRuntimeRawLine = vi.fn();
    const { mgr } = makeManager({ driver, onRuntimeRawLine });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await flushTick();
    stdout.write('{"vendor":"field"}\n');
    expect(onRuntimeRawLine).not.toHaveBeenCalled();
    expect(parseLine).not.toHaveBeenCalled();
  });

  it("does not attach the child stdout tap to a custom session factory", async () => {
    const sessionFactory = vi.fn(() => fakeSession());
    const onRuntimeRawLine = vi.fn();
    const { mgr } = makeManager({ driver: fakeDriver("custom"), sessionFactory, onRuntimeRawLine });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(onRuntimeRawLine).not.toHaveBeenCalled();
  });
});

describe("AgentProcessManager — logging", () => {
  it("logs info on spawn start with agentId + runtime", async () => {
    const { mgr, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    expect(hasLog(logger.calls.info, "spawning agent", { agentId: "a1", runtime: "codex" })).toBe(true);
  });

  it("logs info on session established (session_init) with agentId/sessionId/runtime", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    expect(
      hasLog(logger.calls.info, "agent session established", { agentId: "a1", sessionId: "s1", runtime: "codex" }),
    ).toBe(true);
  });

  it("describes a busy wake as submitted until the logical session accepts it", async () => {
    const { mgr, session, logger } = makeManager({
      driver: persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" }),
    });
    mgr.deliver("a1", { seq: 1, text: "start" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.agentActivity("a1")).toBe("running"));

    mgr.deliver("a1", { seq: 2, text: "follow" });

    expect(logger.calls.info).toEqual(expect.arrayContaining([
      ["steering message submitted to logical session", [{ agentId: "a1", mode: "busy" }]],
    ]));
    expect(hasLog(logger.calls.info, "steering message sent to running agent")).toBe(false);
  });

  it("logs warn on a pre-handshake spawn failure (ENOENT)", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("error", { code: "ENOENT" });
    await session.fire("exit");
    expect(hasLog(logger.calls.warn, "spawn failed", { agentId: "a1", reason: "ENOENT" })).toBe(true);
  });

  it("logs info on session ended with reason=turn_end", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });
    expect(hasLog(logger.calls.info, "agent session ended", { reason: "turn_end", sessionId: "s1" })).toBe(true);
  });

  it("logs info on session ended with reason=exit for an ESTABLISHED session's process exit", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit");
    expect(hasLog(logger.calls.info, "agent session ended", { reason: "exit", sessionId: "s1" })).toBe(true);
  });

  it("does NOT log session-ended for a pre-handshake exit (already a spawn-failed warning)", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("exit");
    expect(hasLog(logger.calls.info, "agent session ended")).toBe(false);
  });

  it("logs one logical turn end without observing a backend's hidden physical exit", async () => {
    const { mgr, session, logger } = makeManager();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });
    const ended = logger.calls.info.filter(([m]) => m === "agent session ended");
    expect(ended).toHaveLength(1);
    expect((ended[0]![1][0] as any).reason).toBe("turn_end");
  });
});

describe("AgentProcessManager — launchId threading", () => {
  function captureLaunchContext(opts: { registerLaunchId?: string; baseLaunchId?: string } = {}) {
    let capturedCtx: LaunchContext | undefined;
    const mgr = createTestManager({
      ...(opts.baseLaunchId ? { baseContextFor: () => defaultBaseContext({ launchId: opts.baseLaunchId }) } : {}),
      sessionFactory: ({ ctx }) => {
        capturedCtx = ctx;
        return fakeSession();
      },
      onRuntimeSpawnFailed: vi.fn(),
      onRuntimeSessionEstablished: vi.fn(),
    });
    mgr.register("a1", opts.registerLaunchId ? { launchId: opts.registerLaunchId } : undefined);
    mgr.deliver("a1", { seq: 1, text: "hello" });
    return capturedCtx;
  }

  it("passes the latest agent:wake's launchId into the spawned driver's LaunchContext", async () => {
    expect(captureLaunchContext({ registerLaunchId: "wake-launch-42" })?.launchId).toBe("wake-launch-42");
  });

  it("falls back to baseContextFor's launchId when no wake launchId is tracked", async () => {
    expect(captureLaunchContext({ baseLaunchId: "base-fallback" })?.launchId).toBe("base-fallback");
  });
});

describe("AgentProcessManager — session race conditions", () => {
  async function bootSilenceTest(opts: {
    id: string;
    text?: string;
    turnSilence?: NonNullable<Parameters<typeof withDiagnosticsSnapshot>[1]>["turnSilence"];
    metrics?: Record<string, unknown>;
    startManager?: boolean;
    onFsmTransition?: ConstructorParameters<typeof AgentProcessManager>[0]["onFsmTransition"];
  }) {
    let currentTime = 0;
    const { mgr, session } = makeManager({
      now: () => currentTime,
      ...(opts.startManager !== false ? { tickIntervalMs: 5 } : {}),
      ...(opts.onFsmTransition ? { onFsmTransition: opts.onFsmTransition } : {}),
    });
    if (opts.turnSilence || opts.metrics) {
      withDiagnosticsSnapshot(session, { turnSilence: opts.turnSilence, metrics: opts.metrics });
    }
    const stop = vi.spyOn(session, "stop");
    if (opts.startManager !== false) mgr.start();
    await startAndInit(mgr, session, {
      msg: { id: opts.id, seq: 1, text: opts.text ?? "hello" },
      sessionId: false,
      extraMicrotask: true,
    });
    return {
      mgr,
      session,
      stop,
      setTime: (t: number) => { currentTime = t; },
      advanceTo: async (t: number, step = 5) => {
        currentTime = t;
        await vi.advanceTimersByTimeAsync(step);
      },
    };
  }

  async function bootStoppingWedge(opts: {
    logger?: ReturnType<typeof stubLogger>;
    stopSpy?: ReturnType<typeof vi.fn>;
  } = {}) {
    let currentTime = 0;
    const { mgr, session } = makeManager({
      driver: persistentFakeDriver(),
      ...(opts.logger ? { logger: opts.logger } : {}),
      now: () => currentTime,
      tickIntervalMs: 5,
      idleTimeoutMs: 50,
      stoppingStuckThresholdMs: 100,
    });
    if (opts.stopSpy) session.stop = opts.stopSpy as unknown as FakeSession["stop"];
    await startAndInit(mgr, session, { turnEnd: true });
    mgr.start();
    currentTime = 100;
    await vi.advanceTimersByTimeAsync(10);
    return {
      mgr,
      session,
      advanceTo: async (t: number) => {
        currentTime = t;
        await vi.advanceTimersByTimeAsync(10);
      },
    };
  }

  const SHORT_SILENCE = {
    nativeIdleTimeoutMs: 80,
    daemonGraceMs: 20,
    recoveryGraceMs: 50,
    maxRecoveryExtensions: 1,
    normalBudgetMs: 100,
  };
  const LONG_SILENCE = {
    nativeIdleTimeoutMs: 300_000,
    daemonGraceMs: 60_000,
    recoveryGraceMs: 60_000,
    maxRecoveryExtensions: 1,
    normalBudgetMs: 360_000,
  };

  async function bootStallLogger() {
    let currentTime = 0;
    const logger = stubLogger();
    const { mgr, session } = makeManager({
      logger,
      now: () => currentTime,
      tickIntervalMs: 5,
      staleThresholdMs: 100,
    });
    mgr.start();
    await startAndInit(mgr, session);
    return {
      mgr,
      session,
      logger,
      setTime: (t: number) => {
        currentTime = t;
      },
      advanceTo: async (t: number, step = 10) => {
        currentTime = t;
        await vi.advanceTimersByTimeAsync(step);
      },
    };
  }

  it(
    "a stop that races and wins against an in-flight start() does not let start()'s"
    + " later resolution revive the FSM into 'running'",
    async () => {
      const logger = stubLogger();
      const { mgr, sessions } = makeManager({ autoCreateSessions: true, logger });
      mgr.deliver("a1", { seq: 1, text: "hello" });
      const session1 = sessions[0]!;

      await session1.fire("exit");
      session1.startResolver?.();
      await Promise.resolve();
      await Promise.resolve();

      mgr.deliver("a1", { seq: 2, text: "are you there" });

      expect(sessions).toHaveLength(2);
      const spawnLogs = logger.calls.info.filter(([m]) => m === "spawning agent");
      expect(spawnLogs).toHaveLength(2);
    },
  );

  it.each(["reset", "model_switch"] as const)(
    "%s keeps an exit-driven replacement session when the old stop resolves late",
    async (restartKind) => {
      let now = 0;
      const oldSession = fakeSession("restart-race-old");
      const replacementSession = fakeSession("restart-race-new");
      const created: FakeSession[] = [];
      let releaseOldStop!: () => void;
      vi.spyOn(oldSession, "stop").mockImplementation(() => new Promise((resolve) => {
        releaseOldStop = () => resolve({ status: "accepted", requestId: "restart-race-stop" });
      }));
      const mgr = createTestManager({
        sessionFactory: () => {
          const session = created.length === 0 ? oldSession : replacementSession;
          created.push(session);
          return session;
        },
        now: () => now,
        resetStuckThresholdMs: 100,
      });
      const runtimeConfig = defaultRuntimeCfg();

      mgr.register("a1", { runtimeConfig, launchId: "wake-launch" });
      mgr.deliver("a1", { seq: 1, text: "before restart" });
      oldSession.startResolver?.();
      await flushTick();
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });

      const restart = restartKind === "reset"
        ? mgr.resetSession("a1", { runtimeConfig, launchId: "restart-launch", rewakePrompt: "rewake" })
        : mgr.switchModel("a1", { runtimeConfig, launchId: "restart-launch", rewakePrompt: "rewake" });

      await oldSession.fire("exit", { reason: "requested", code: 0, signal: null });
      await flushTick();
      expect(created).toEqual([oldSession, replacementSession]);

      releaseOldStop();
      await restart;
      replacementSession.startResolver?.();
      await flushTick();
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });

      const send = vi.spyOn(replacementSession, "send");
      mgr.deliver("a1", { seq: 2, text: "after restart" });
      expect(send).toHaveBeenCalledTimes(1);
      await replacementSession.fire("runtime_event", { kind: "turn_end" });

      now = 1_000;
      const effects = dispatchTick(mgr, now) as Array<{ type: string }>;
      expect(effects.map((effect) => effect.type)).not.toContain("terminate_stalled");
      expect(effects.map((effect) => effect.type)).not.toContain("force_exit");
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });
    },
  );

  it(
    "does NOT double-log session-ended when the process exit follows an explicit stop/terminate_stalled",
    () => withFakeTimers(async () => {
      const { session, logger, advanceTo } = await bootStallLogger();
      await advanceTo(200);
      await session.fire("exit");

      const ended = logger.calls.info.filter(([m]) => m === "agent session ended");
      expect(ended).toHaveLength(1);
      expect((ended[0]![1][0] as any).reason).toBe("terminate_stalled");
    }),
  );

  it("logs info on session ended with reason=terminate_stalled from the stall watchdog", () => withFakeTimers(async () => {
    const { logger, advanceTo } = await bootStallLogger();
    await advanceTo(200);

    expect(
      hasLog(logger.calls.info, "agent session ended", { reason: "terminate_stalled", sessionId: "s1" }),
    ).toBe(true);
  }));

  it("renews only the exact root lease from payload-free heartbeats and stalls when they stop", () => withFakeTimers(async () => {
    const { mgr, session, stop, setTime, advanceTo } = await bootSilenceTest({
      id: "heartbeat-stall",
      turnSilence: SHORT_SILENCE,
    });

    setTime(90);
    await session.pushAgentEvent({ type: "work_heartbeat", turnId: "test-turn" });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 90,
      lastNativeActivityKind: "internal_progress",
      runtimePhase: "inference",
    });
    expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 190 });

    await advanceTo(189);
    expect(stop).not.toHaveBeenCalled();
    await advanceTo(190);
    expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
  }));

  it(
    "extends the 360s silence budget while agy.native subagent_progress advances and terminates once progress stops",
    () => withFakeTimers(async () => {
      const { mgr, session, stop, setTime, advanceTo } = await bootSilenceTest({
        id: "subagent-stall-guard",
        text: "launch subagents",
        turnSilence: LONG_SILENCE,
      });

      setTime(200_000);
      await pushTurnEvent(session, "internal_progress", { source: "agy.native", itemType: "subagent_progress" });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 560_000 });

      await advanceTo(400_000);
      expect(stop).not.toHaveBeenCalled();

      await pushTurnEvent(session, "internal_progress", { source: "agy.native", itemType: "subagent_progress" });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      await advanceTo(759_999);
      expect(stop).not.toHaveBeenCalled();

      await advanceTo(760_000);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    }),
  );

  it(
    "keeps an active session-scoped agy turn alive past 360s on agy.acp internal_progress"
    + " and terminates once silent despite running session_activity",
    () => withFakeTimers(async () => {
      const traces: Array<{ recordKind: string; event: string; effects: string[] }> = [];
      const { mgr, session, stop, setTime, advanceTo } = await bootSilenceTest({
        id: "session-scoped-liveness",
        text: "long multi-step task",
        turnSilence: LONG_SILENCE,
        metrics: { turnCount: 2, commandAdmissionCount: 2, outstandingToolUses: 0 },
        onFsmTransition: (rec) => traces.push(rec as never),
      });

      setTime(200_000);
      await session.pushAgentEvent({
        type: "activity",
        attribution: { scope: "session" },
        kind: "tool_call",
        callId: "tool-1",
        name: "run_command",
      });
      await pushTurnEvent(session, "internal_progress", { source: "agy.acp", itemType: "session_tool_call" });
      expect(mgr.snapshot().agents.a1).toMatchObject({
        lastProgressAt: 200_000,
        lastNativeActivityAt: 200_000,
        lastNativeActivityKind: "internal_progress",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 560_000 });

      await advanceTo(400_000);
      expect(stop).not.toHaveBeenCalled();

      await pushTurnEvent(session, "internal_progress", { source: "agy.acp", itemType: "session_tool_update" });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      setTime(600_000);
      await session.pushAgentEvent({
        type: "session_activity",
        observation: { status: "running", source: "agy.native" },
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      await advanceTo(759_999);
      expect(stop).not.toHaveBeenCalled();

      await advanceTo(760_000);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(traces.some((rec) => rec.recordKind === "fsm" && rec.effects.includes("terminate_stalled"))).toBe(true);
    }),
  );

  it("rejects stale heartbeat ownership and maps complete semantic events to typed native evidence", async () => {
    const { mgr, session, setTime } = await bootSilenceTest({ id: "typed-evidence", startManager: false });

    setTime(40);
    emitInternalEvent(mgr, { type: "work_heartbeat", turnId: "test-turn" }, {
      sequence: 100,
      sessionInstanceId: "stale-epoch",
      at: 40,
    });
    await session.pushAgentEvent({ type: "work_heartbeat", turnId: "child-turn" });
    await pushTurnEvent(session, "diagnostic", { severity: "info", source: "test", message: "observational only" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ lastNativeActivityAt: 0, lastNativeActivityKind: "turn_started" });

    await pushTurnEvent(session, "assistant_reasoning_completed", { text: "reasoning", truncated: false });
    expect(mgr.snapshot().agents.a1).toMatchObject({ lastNativeActivityAt: 40, lastNativeActivityKind: "thinking" });
    setTime(50);
    await pushTurnEvent(session, "assistant_message_completed", { text: "answer", truncated: false });
    expect(mgr.snapshot().agents.a1).toMatchObject({ lastNativeActivityAt: 50, lastNativeActivityKind: "text" });
    await mgr.stopAll();
  });

  it("does not let turn-scoped telemetry or diagnostics refresh the native silence deadline", () => withFakeTimers(async () => {
    const { mgr, session, stop, setTime, advanceTo } = await bootSilenceTest({
      id: "telemetry-stall",
      turnSilence: SHORT_SILENCE,
    });

    setTime(90);
    await pushTurnEvent(session, "diagnostic", { severity: "info", source: "heartbeat", message: "still here" });
    await pushTurnEvent(session, "rate_limits", { source: "account", details: { remaining: 1 } });
    await pushTurnEvent(session, "token_usage", { source: "account", usage: {}, details: { sampled: true } });

    expect(mgr.snapshot().agents.a1).toMatchObject({ lastNativeActivityAt: 0, lastNativeActivityKind: "turn_started" });
    await advanceTo(100);
    expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(mgr.snapshot().agents.a1.status).toBe("stopping");
  }));

  it("maps backend retry activity to one bounded recovery extension", async () => {
    const { mgr, session, setTime } = await bootSilenceTest({
      id: "retry",
      turnSilence: SHORT_SILENCE,
      startManager: false,
    });

    const lease = () => mgr.snapshot().agents.a1.execution.lease;
    setTime(90);
    await pushTurnEvent(session, "recovery", { stage: "retrying", source: "codex_stream" });
    expect(mgr.snapshot().agents.a1).toMatchObject(
      { lastNativeActivityAt: 90, lastNativeActivityKind: "recovery", runtimePhase: "recovery" },
    );
    expect(lease()).toMatchObject({ nativeDeadlineAt: 140, recoveryExtensionsUsed: 1 });

    setTime(135);
    await pushTurnEvent(session, "recovery", { stage: "recovered", source: "pi_auto_retry" });
    expect(mgr.snapshot().agents.a1).toMatchObject(
      { lastNativeActivityAt: 135, lastNativeActivityKind: "recovery", runtimePhase: "inference" },
    );
    expect(lease()).toMatchObject({ nativeDeadlineAt: 235, recoveryExtensionsUsed: 1 });

    setTime(200);
    await pushTurnEvent(session, "recovery", { stage: "retrying", source: "codex_stream" });
    expect(lease()).toMatchObject({ nativeDeadlineAt: 235, recoveryExtensionsUsed: 1 });
    await mgr.stopAll();
  });

  it("turn-correlated internal progress renews the execution lease after a false terminal", () => withFakeTimers(async () => {
    const { mgr, session, logger, setTime, advanceTo } = await bootStallLogger();
    setTime(10);
    await session.fire("runtime_event", { kind: "turn_end" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: false, idleSince: 10 });

    setTime(50);
    await session.fire("runtime_event", { kind: "internal_progress", source: "claude_system", itemType: "stream_event" });
    setTime(150);
    await session.fire("runtime_event", { kind: "internal_progress", source: "claude_system", itemType: "stream_event" });

    await advanceTo(200);

    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", turnActive: true, idleSince: null });
    expect(hasLog(logger.calls.info, "agent session ended", { reason: "terminate_stalled" })).toBe(false);
  }));

  it("logs info on session ended with reason=stopped from the idle-hibernation tick", () => withFakeTimers(async () => {
    let currentTime = 0;
    const logger = stubLogger();
    const { mgr, session } = makeManager({
      driver: persistentFakeDriver(),
      logger,
      now: () => currentTime,
      tickIntervalMs: 5,
      idleTimeoutMs: 50,
    });
    await startAndInit(mgr, session, { turnEnd: true });
    mgr.start();
    currentTime = 100;
    await vi.advanceTimersByTimeAsync(10);
    expect(hasLog(logger.calls.info, "agent session ended", { reason: "stopped", sessionId: "s1" })).toBe(true);
  }));

  it(
    "force_exits an agent wedged in `stopping` when its stop produced no exit (batch L3 black-hole escape)",
    () => withFakeTimers(async () => {
      const stopSpy = vi.fn();
      const { mgr, advanceTo } = await bootStoppingWedge({ stopSpy });
      const stopCallsAfterIdle = stopSpy.mock.calls.length;

      await advanceTo(300);

      expect(stopSpy.mock.calls.length).toBeGreaterThan(stopCallsAfterIdle);
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping");
    }),
  );

  it(
    "force_exit delegates bounded teardown to the logical session without reading a pid",
    () => withFakeTimers(async () => {
      const stopSpy = vi.fn().mockRejectedValue(new Error("stop rejected"));
      const { mgr, advanceTo } = await bootStoppingWedge({ stopSpy });

      await advanceTo(300);

      expect(stopSpy).toHaveBeenCalled();
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping");
    }),
  );

  it(
    "force_exit with neither session handle nor recorded pid warns and does not crash (SDK-style)",
    () => withFakeTimers(async () => {
      const logger = stubLogger();
      const { mgr, advanceTo } = await bootStoppingWedge({ logger });
      mgrInternal(mgr).sessions.delete("a1");

      await advanceTo(300);

      expect(logger.calls.warn.some(
        ([m]) => typeof m === "string" && m.includes("logical session handle is already absent"),
      )).toBe(true);
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping");
    }),
  );
});

describe("AgentProcessManager — onAgentActivity (derived activity reporting)", () => {
  const directDriver = () => persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
  const activitiesOf = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.map((c) => c[0]);

  it.each(["turn-before-spawn", "spawn-before-turn"] as const)(
    "publishes one running edge without a transient idle when admission order is %s",
    async (order) => {
      const session = fakeSession(`activity-${order}`);
      const onAgentActivity = vi.fn();
      const { mgr } = makeManager({ sessions: [session], onAgentActivity });
      const dispatch = (event: Record<string, unknown>) => mgrInternal(mgr).dispatch(event);

      mgr.deliver("a1", { id: "root", text: "hello" });
      expect(activitiesOf(onAgentActivity)).toEqual([{ agentId: "a1", state: "starting" }]);

      const turnStarted = {
        type: "turn_started",
        agentId: "a1",
        sessionInstanceId: session.sessionInstanceId,
        turnId: "root-turn",
        commandIds: ["root"],
        nowMs: 1,
      };
      if (order === "turn-before-spawn") {
        dispatch(turnStarted);
        dispatch({ type: "spawned", agentId: "a1", nowMs: 2 });
      } else {
        dispatch({ type: "spawned", agentId: "a1", nowMs: 1 });
        dispatch({
          type: "admission_settled",
          agentId: "a1",
          sessionInstanceId: session.sessionInstanceId,
          commandId: "root",
          outcome: "accepted",
        });
        dispatch(turnStarted);
      }

      expect(activitiesOf(onAgentActivity)).toEqual([
        { agentId: "a1", state: "starting" },
        { agentId: "a1", state: "running" },
      ]);
    },
  );

  it("fires exactly once per real derived transition — the turn_end→idle transition fires once, not re-fired while the FSM stays running until hibernation", () => withFakeTimers(async () => {
    const clock = makeTestClock();
    const onAgentActivity = vi.fn();
    const { mgr, session } = makeManager({
      driver: directDriver(),
      onAgentActivity,
      now: clock.now,
      tickIntervalMs: 5,
      idleTimeoutMs: 50,
    });
    await startAndInit(mgr, session, { turnEnd: true });

    mgr.start();
    await clock.advance(100);

    // Idle 30m hibernation keeps derived activity "idle" (never projects spurious "stopping"/"working").
    expect(activitiesOf(onAgentActivity)).toEqual([
      { agentId: "a1", state: "starting" },
      { agentId: "a1", state: "running" },
      { agentId: "a1", state: "idle" },
    ]);
    expect(mgr.snapshot().agents.a1.status).toBe("stopping");
    expect(mgr.agentActivity("a1")).toBe("idle");
    expect(activitiesOf(onAgentActivity).filter((c) => c.state === "idle")).toHaveLength(1);
  }));

  it("full cycle on a persistent agent — wake, spawned, turn_end, re-wake, turn_end — fires the right derived state at each step", async () => {
    const onAgentActivity = vi.fn();
    const { mgr, session } = makeManager({ driver: directDriver(), onAgentActivity });
    await startAndInit(mgr, session, { turnEnd: true });

    mgr.deliver("a1", { seq: 2, text: "second turn" });
    await session.fire("runtime_event", { kind: "turn_end" });

    expect(activitiesOf(onAgentActivity)).toEqual([
      { agentId: "a1", state: "starting" },
      { agentId: "a1", state: "running" },
      { agentId: "a1", state: "idle" },
      { agentId: "a1", state: "running" },
      { agentId: "a1", state: "idle" },
    ]);
  });

  it("liveAgentActivities / agentActivity report the DERIVED state (running while a turn is in flight, idle once it ends) — the level-triggered source for resync + heartbeat re-assert", async () => {
    const { mgr, session } = makeManager({ driver: directDriver() });
    expect(mgr.agentActivity("a1")).toBe("idle");

    await startAndInit(mgr, session);
    expect(mgr.agentActivity("a1")).toBe("running");
    expect(mgr.liveAgentActivities()).toEqual([{ agentId: "a1", state: "running" }]);

    await session.fire("runtime_event", { kind: "turn_end" });
    expect(mgr.agentActivity("a1")).toBe("idle");
    expect(mgr.liveAgentActivities()).toEqual([{ agentId: "a1", state: "idle" }]);

    expect(mgr.agentActivity("nope")).toBeNull();
  });

  it("hibernating idle agents stays idle while stalled active turns emit stopping", () =>
    withFakeTimers(async () => {
    const clock = makeTestClock();
    const sessionA = fakeSession();
    const sessionB = fakeSession();
    const onAgentActivity = vi.fn();
    const mgr = createTestManager({
      driverFor: directDriver,
      baseContextFor: (agentId) => defaultBaseContext({ agentId }),
      sessionFactory: (hooks) => (hooks.agentId === "a1" ? sessionA : sessionB),
      onAgentActivity,
      now: clock.now,
      tickIntervalMs: 5,
      idleTimeoutMs: 50,
    });
    mgr.register("a1");
    mgr.register("b1");
    await startAndInit(mgr, sessionA, { agentId: "a1", sessionId: "sa", turnEnd: true });
    await startAndInit(mgr, sessionB, { agentId: "b1", sessionId: "sb", turnEnd: true });
    onAgentActivity.mockClear();

    mgr.start();
    await clock.advance(100);

    expect(mgr.snapshot().agents.a1.status).toBe("stopping");
    expect(mgr.snapshot().agents.b1.status).toBe("stopping");
    expect(onAgentActivity).not.toHaveBeenCalled();

    // Active stalled turns (idleSince === null) still emit "stopping".
    const stalledClock = makeTestClock();
    const stalledSession = fakeSession();
    const stalledActivity = vi.fn();
    const stalledMgr = createTestManager({
      driverFor: directDriver,
      baseContextFor: (agentId) => defaultBaseContext({ agentId }),
      sessionFactory: () => stalledSession,
      onAgentActivity: stalledActivity,
      now: stalledClock.now,
      tickIntervalMs: 5,
      idleTimeoutMs: 0,
    });
    stalledMgr.register("s1");
    await startAndInit(stalledMgr, stalledSession, { agentId: "s1", sessionId: "ss", turnEnd: false });
    stalledActivity.mockClear();
    stalledMgr.start();
    await stalledClock.advance(400_000);
    expect(activitiesOf(stalledActivity)).toContainEqual({ agentId: "s1", state: "stopping" });
    await stalledMgr.stopAll();
  }));

  it("register alone (no wake) never fires onAgentActivity", async () => {
    const onAgentActivity = vi.fn();
    makeManager({ onAgentActivity });
    expect(onAgentActivity).not.toHaveBeenCalled();
  });
});

describe("truncateAuditText", () => {
  it("retains exactly 1024 ASCII bytes without a truncation flag", () => {
    const input = "a".repeat(1024);
    expect(truncateAuditText(input)).toEqual({ text: input, truncated: false, chars: 1024 });
  });

  it.each([
    { input: "a".repeat(1025), expected: "a".repeat(1024), chars: 1025 },
    { input: "€".repeat(341) + "😀", expected: "€".repeat(341), chars: 342 },
    { input: "a".repeat(1021) + "😀", expected: "a".repeat(1021), chars: 1022 },
    { input: "😀".repeat(256) + "x", expected: "😀".repeat(256), chars: 257 },
  ])("keeps a complete UTF-8 prefix and original code-point count ($chars)", ({ input, expected, chars }) => {
    const result = truncateAuditText(input);
    expect(result).toEqual({ text: expected, truncated: true, chars });
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(1024);
    expect(result.text).not.toContain("\ufffd");
  });
});

function makeAuditedManager(
  opts: Parameters<typeof makeManager>[0] & { autoDeliver?: boolean } = {},
) {
  const { autoDeliver = true, ...rest } = opts;
  const onBotAuditEvent = rest.onBotAuditEvent ?? vi.fn();
  const created = makeManager({ ...rest, onBotAuditEvent });
  if (autoDeliver) created.mgr.deliver("a1", { seq: 1, text: "hello" });
  const auditEventsOfKind = <T = Record<string, unknown>>(kind: string): T[] =>
    (onBotAuditEvent as ReturnType<typeof vi.fn>).mock.calls
      .filter(([, ev]) => (ev as { kind?: string })?.kind === kind)
      .map(([, ev]) => (ev as { payload: T }).payload);
  return { ...created, onBotAuditEvent, auditEventsOfKind };
}

describe("AgentProcessManager — bot audit event emission", () => {
  it("contains audit observer failures for completed text and tool-start events", async () => {
    const logger = stubLogger();
    const { session } = makeAuditedManager({ logger, onBotAuditEvent: vi.fn(() => { throw new Error("observer failed"); }) });
    await expect(session.fire("runtime_event", { kind: "text", text: "completed text" })).resolves.toBeUndefined();
    await expect(session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/x" } })).resolves.toBeUndefined();
    expect(logger.calls.debug.map(([message]) => message)).toEqual(expect.arrayContaining([
      "audit emit failed (text)", "audit emit failed (tool_call)",
    ]));
  });

  it("emits completed text with source truncation metadata", async () => {
    const { session, onBotAuditEvent } = makeAuditedManager();
    await session.pushAgentEvent({ type: "assistant_message_completed", turnId: "test-turn", text: "hello", truncated: true });
    expect(onBotAuditEvent).toHaveBeenCalledWith("a1", {
      kind: "text", payload: { text: "hello", truncated: true, chars: 5 },
    }, expect.objectContaining({ sessionId: null, launchId: null }));
  });

  it("uploads only one bounded row per nonempty completed text and never uploads thinking", async () => {
    const { session, onBotAuditEvent } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "text", text: "" });
    await session.fire("runtime_event", { kind: "thinking", text: "local reasoning only" });
    await session.fire("runtime_event", { kind: "text", text: "€".repeat(400) });
    await session.fire("runtime_event", { kind: "text", text: "" });
    expect((onBotAuditEvent as ReturnType<typeof vi.fn>).mock.calls.map(([, event]) => event)).toEqual([
      { kind: "text", payload: { text: "€".repeat(341), truncated: true, chars: 400 } },
    ]);
  });

  it("emits `tool_call` with canonical name + resolved target", async () => {
    const { session, onBotAuditEvent } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/etc/passwd" } });
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "tool_call", payload: { name: "read", target: "/etc/passwd" } },
      expect.objectContaining({ sessionId: null, launchId: null }),
    );
  });

  it("scrubs secrets and tokens from bot:audit_event text and tool_call.target while preserving file paths and Alook refs (RedTeam #14 / P1-4)", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();

    await session.fire("runtime_event", {
      kind: "text",
      text: "Posted in /Alook#5620/general after reading /src/app.ts with Authorization: Bearer super_secret_tok and OPENAI_API_KEY=sk-proj-abc123456 and https://alice:hunter2@api.example.test/v1",
    });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Bash",
      input: { command: "curl -H 'Authorization: Bearer topsecret99' https://api.example.test/v1?token=leaked123" },
    });

    const textPayload = auditEventsOfKind<{ text?: string }>("text")[0];
    const toolPayload = auditEventsOfKind<{ target?: string }>("tool_call")[0];
    expect(textPayload?.text).not.toContain("super_secret_tok");
    expect(textPayload?.text).not.toContain("sk-proj-abc123456");
    expect(textPayload?.text).not.toContain("hunter2");
    expect(textPayload?.text).toContain("/Alook#5620/general");
    expect(textPayload?.text).toContain("/src/app.ts");
    expect(textPayload?.text).toContain("[redacted");
    expect(toolPayload?.target).not.toContain("topsecret99");
    expect(toolPayload?.target).not.toContain("leaked123");
    expect(toolPayload?.target).toContain("[redacted");

    // Multiple PEM private key blocks and pathological repeated unmatched headers stay O(n)
    const multiPem = [
      "first -----BEGIN PRIVATE KEY-----\nkey-body-1\n-----END PRIVATE KEY-----",
      "second -----BEGIN RSA PRIVATE KEY-----\nkey-body-2\n-----END RSA PRIVATE KEY-----",
      "keep -----BEGIN PUBLIC KEY-----\npub-body\n-----END PUBLIC KEY-----",
    ].join("\n");
    const scrubbedMulti = scrubAuditSecrets(multiPem);
    expect(scrubbedMulti).toBe(
      "first [redacted-private-key]\nsecond [redacted-private-key]\nkeep -----BEGIN PUBLIC KEY-----\npub-body\n-----END PUBLIC KEY-----",
    );

    const repeatedUnmatched = `${"-----BEGIN PRIVATE KEY-----".repeat(4000)}-----END X-----`;
    const started = performance.now();
    expect(scrubAuditSecrets(repeatedUnmatched)).toBe("[redacted-private-key]");
    expect(performance.now() - started).toBeLessThan(100);
    expect(scrubAuditSecrets("env npm_execpath token npm_AbCdEf12345678901234")).toBe(
      "env npm_execpath token [redacted-token]",
    );

    // Voucher (vch_) and access code (aac_) tokens are redacted alongside cmk_/cmt_/crk_.
    const scrubbedAlookTokens = scrubAuditSecrets("tokens vch_secretVoucher_123 aac_accessCode-456 cmk_machine_789");
    expect(scrubbedAlookTokens).not.toContain("vch_secretVoucher_123");
    expect(scrubbedAlookTokens).not.toContain("aac_accessCode-456");
    expect(scrubbedAlookTokens).not.toContain("cmk_machine_789");
    expect(scrubbedAlookTokens).toBe("tokens [redacted-token] [redacted-token] [redacted-token]");
  });

  it("carries sessionId (populated after session_init) into the context arg", async () => {
    const { session, onBotAuditEvent } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s_abc" });
    await session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/x" } });
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "tool_call", payload: { name: "read", target: "/x" } },
      { sessionId: "s_abc", launchId: null },
    );
  });

  it("DROPS bash-family tool_call whose command is `alook <sub>` for BOTH capitalized and lowercase names", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    for (const [name, command] of [
      ["Bash", "alook inbox pull --max 5"],
      ["bash", "  alook message send @gus hi"],
      ["Bash", "alook"],
      ["shell", "alook inbox pull"],
    ]) {
      await session.fire("runtime_event", { kind: "tool_call", name, input: { command } });
    }
    expect(auditEventsOfKind("tool_call")).toHaveLength(0);
  });

  it("EMITS bash tool_call for non-alook shell work with canonical `bash` name + target", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "rm -rf /tmp/xxx" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "bash", input: { command: "sed -i '' '/pattern/d' todo.md" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "echo -n > todo.md" } });

    expect(auditEventsOfKind<{ name: string; target?: string }>("tool_call")).toEqual([
      { name: "bash", target: "rm -rf /tmp/xxx" },
      { name: "bash", target: "sed -i '' '/pattern/d' todo.md" },
      { name: "bash", target: "echo -n > todo.md" },
    ]);
  });

  it("truncates a long Bash target to <= 200 chars with an ellipsis", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "echo " + "x".repeat(400) } });

    const target = auditEventsOfKind<{ target?: string }>("tool_call")[0]!.target!;
    expect(target.length).toBeLessThanOrEqual(200);
    expect(target.endsWith("…")).toBe(true);
  });

  it("emits bash tool_call without `target` when input has no command string", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: {} });
    expect(auditEventsOfKind("tool_call")[0]).toEqual({ name: "bash" });
  });

  it("canonicalizes tool names on tool_calls (Edit → edit, MultiEdit → edit, Grep → grep, Glob → glob) with resolved target", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Edit", input: { file_path: "/x" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Write", input: { file_path: "/y" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "MultiEdit", input: { file_path: "/z" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Grep", input: { pattern: "TODO" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Glob", input: { pattern: "**/*.ts" } });

    expect(auditEventsOfKind<{ name: string; target?: string }>("tool_call")).toEqual([
      { name: "edit", target: "/x" },
      { name: "write", target: "/y" },
      { name: "edit", target: "/z" },
      { name: "grep", target: "TODO" },
      { name: "glob", target: "**/*.ts" },
    ]);
  });

  it("does not upload thinking or lifecycle-only events", async () => {
    const { session, onBotAuditEvent } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "thinking", text: "local reasoning" });
    await session.fire("runtime_event", { kind: "turn_end" });
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("payload never contains extra fields beyond {name, target?} (T11)", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Edit", input: { file_path: "/x", oldText: "a", newText: "b", edits: [] } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "rm x", stdin: "secret" } });

    for (const p of auditEventsOfKind<Record<string, unknown>>("tool_call")) {
      for (const k of Object.keys(p)) expect(["name", "target"]).toContain(k);
    }
  });
});

describe("AgentProcessManager — error audit emission", () => {
  it("emits an `error` row on a pre-handshake exit (spawn scope)", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("exit");
    const errPayloads = auditEventsOfKind<{ scope: string; code: string }>("error");
    expect(errPayloads).toHaveLength(1);
    expect(errPayloads[0]).toEqual(expect.objectContaining({ scope: "spawn", code: "pre_handshake_exit" }));
  });

  it("emits an `error` row for a runtime `{kind:'error'}` event (runtime scope) and does NOT count it as progress", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", {
      kind: "error",
      code: "codex.server_overloaded",
      message: "rate limited: 429 Too Many Requests",
    });
    const errPayloads = auditEventsOfKind<{ scope: string; code: string; message: string }>("error");
    expect(errPayloads).toHaveLength(1);
    expect(errPayloads[0]).toMatchObject({ scope: "runtime", code: "codex.server_overloaded" });
    expect(errPayloads[0]!.message).toContain("429");
  });

  it("falls back to runtime_error when a driver error code is not audit-safe", () => {
    const { mgr, onBotAuditEvent } = makeAuditedManager();
    emitInternalEvent(mgr, {
      type: "session_failed",
      error: { category: "process", code: "secret/provider/value", message: "failed", retryable: true },
    });
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      expect.objectContaining({ kind: "error", payload: expect.objectContaining({ code: "runtime_error" }) }),
      expect.anything(),
    );
  });

  it("emits the failed turn result message as a runtime error", () => {
    const { mgr, auditEventsOfKind } = makeAuditedManager({ autoDeliver: false });
    fireManagedTurnFailure(mgr, "turn failed after the provider stopped");
    const errPayloads = auditEventsOfKind<{ message: string }>("error");
    expect(errPayloads).toHaveLength(1);
    expect(errPayloads[0]!.message).toContain("turn failed after the provider stopped");
  });

  it("does NOT emit a `runtime_error` row for the death rattle of a session an intentional kill superseded", async () => {
    const { mgr, session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    mgr.markResetting("a1");
    await session.fire("runtime_event", { kind: "error", message: "turn interrupted" });
    expect(auditEventsOfKind("error")).toHaveLength(0);
  });

  it("DOES emit a `runtime_error` for a REBORN (non-superseded) session's error even while the agent's reset window is still open — batch C reader-C fix", async () => {
    const { mgr, auditEventsOfKind } = makeAuditedManager({ autoDeliver: false });
    fireManagedError(mgr, "reborn hit a rate limit", false);
    const errPayloads = auditEventsOfKind<{ message: string }>("error");
    expect(errPayloads).toHaveLength(1);
    expect(errPayloads[0]!.message).toContain("rate limit");
  });

  it("does NOT emit for a SUPERSEDED session's death rattle (the outgoing session an intentional kill interrupted) — batch C reader-C fix", async () => {
    const { mgr, auditEventsOfKind } = makeAuditedManager({ autoDeliver: false });
    fireManagedError(mgr, "turn interrupted", true);
    expect(auditEventsOfKind("error")).toHaveLength(0);
  });

  it("adds a stuck-reset correlation trace for a reborn error while the reset window is wedged without suppressing the error", async () => {
    let clock = 0;
    const { mgr, logger, auditEventsOfKind } = makeAuditedManager({ now: () => clock, resetStuckThresholdMs: 100 });
    clock = 10;
    mgr.markResetting("a1");
    clock = 200;
    fireManagedError(mgr, "reborn hit a rate limit", false);
    expect(auditEventsOfKind("error")).toHaveLength(1);
    expect(hasLog(logger.calls.warn, "runtime error during a stuck reset window")).toBe(true);
  });

  it("does NOT add the stuck-reset trace for a reborn error when the reset window is NOT stuck (batch D)", async () => {
    let clock = 0;
    const { mgr, logger, auditEventsOfKind } = makeAuditedManager({ now: () => clock, resetStuckThresholdMs: 100 });
    clock = 10;
    mgr.markResetting("a1");
    clock = 50;
    fireManagedError(mgr, "reborn hit a rate limit", false);
    expect(auditEventsOfKind("error")).toHaveLength(1);
    expect(hasLog(logger.calls.warn, "runtime error during a stuck reset window")).toBe(false);
  });

  it("scrubs secrets and caps an error message before it becomes an audit row", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", {
      kind: "error",
      message: `auth failed sk-ant-abc123DEF456 OPENAI_API_KEY=provider-secret {"apiKey":"json-secret"} Authorization: Basic basic-secret at /Users/Alice Smith/private key.json?token=query-secret\n${"x".repeat(3_000)}`,
    });

    const message = auditEventsOfKind<{ message: string }>("error")[0]!.message;
    expect(message).not.toMatch(/sk-ant-abc123DEF456|provider-secret|json-secret|basic-secret|Alice Smith|private key|query-secret/);
    expect(message).toContain("[redacted-token]");
    expect(message).toHaveLength(1_000);
    expect(message.length).toBeLessThanOrEqual(2_000);
  });
});

describe("AgentProcessManager — handshake watchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function setupHandshake(exitOnStop = false) {
    const onBotAuditEvent = vi.fn();
    const session = fakeSession();
    const stopSpy = exitOnStop ? vi.fn(() => session.fire("exit", { reason: "requested" })) : vi.fn();
    session.stop = stopSpy as never;
    const onRuntimeSpawnFailed = vi.fn();
    const { mgr } = makeManager({
      sessions: [session],
      onRuntimeSpawnFailed,
      onBotAuditEvent: onBotAuditEvent as never,
      handshakeTimeoutMs: 1000,
    });
    await startAndInit(mgr, session, { sessionId: false, extraMicrotask: true });
    return { mgr, session, stopSpy, onBotAuditEvent, onRuntimeSpawnFailed };
  }

  it("terminates a session that never handshakes, emits an `error` row, and returns the FSM to idle", async () => {
    const { mgr, stopSpy, onBotAuditEvent, onRuntimeSpawnFailed } = await setupHandshake(true);
    expect(mgr.snapshot().agents["a1"]?.status).toBe("running");

    await vi.advanceTimersByTimeAsync(1000);

    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "handshake_timeout");
    expect(stopSpy).toHaveBeenCalledTimes(1);
    const errCalls = auditErrors(onBotAuditEvent);
    expect(errCalls).toHaveLength(1);
    expect((errCalls[0]![1] as { payload: { scope: string } }).payload.scope).toBe("handshake_timeout");
    expect(mgr.snapshot().agents["a1"]?.status).toBe("idle");
  });

  it("does NOT fire when the handshake arrives before the deadline", async () => {
    const { session, stopSpy, onBotAuditEvent, onRuntimeSpawnFailed } = await setupHandshake(false);
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    vi.advanceTimersByTime(1000);

    expect(onRuntimeSpawnFailed).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
    expect(auditErrors(onBotAuditEvent)).toHaveLength(0);
  });
});

describe("canonicalToolName", () => {
  it("canonicalizes bash/shell to bash (case-insensitive)", async () => {
    expect(canonicalToolName("Bash")).toBe("bash");
    expect(canonicalToolName("bash")).toBe("bash");
    expect(canonicalToolName("BASH")).toBe("bash");
    expect(canonicalToolName("shell")).toBe("bash");
  });
  it("canonicalizes file-target tools", async () => {
    expect(canonicalToolName("Read")).toBe("read");
    expect(canonicalToolName("read")).toBe("read");
    expect(canonicalToolName("Edit")).toBe("edit");
    expect(canonicalToolName("MultiEdit")).toBe("edit");
    expect(canonicalToolName("file_change")).toBe("edit");
    expect(canonicalToolName("Write")).toBe("write");
    expect(canonicalToolName("LS")).toBe("ls");
    expect(canonicalToolName("NotebookEdit")).toBe("notebook_edit");
  });
  it("canonicalizes pattern tools", async () => {
    expect(canonicalToolName("Grep")).toBe("grep");
    expect(canonicalToolName("Glob")).toBe("glob");
    expect(canonicalToolName("Find")).toBe("find");
  });
  it("canonicalizes web + todo tools", async () => {
    expect(canonicalToolName("WebSearch")).toBe("web_search");
    expect(canonicalToolName("web_search")).toBe("web_search");
    expect(canonicalToolName("WebFetch")).toBe("web_fetch");
    expect(canonicalToolName("TodoWrite")).toBe("todo_write");
  });
  it("falls through to lowercase for unknown names", async () => {
    expect(canonicalToolName("mcp_search")).toBe("mcp_search");
    expect(canonicalToolName("Frobnicate")).toBe("frobnicate");
    expect(canonicalToolName("collab_tool_call")).toBe("collab_tool_call");
  });
});

describe("extractToolAudit — shell class", () => {
  it.each([
    [
      "Anthropic Bash + non-alook command yields {name: 'bash', target, suppressed: false}",
      "Bash",
      { command: "rm -rf tmp" },
      { name: "bash", target: "rm -rf tmp", suppressed: false },
    ],
    [
      "pi lowercase bash + non-alook command yields the same shape",
      "bash",
      { command: "sed -i '' '/x/d' todo.md" },
      { name: "bash", target: "sed -i '' '/x/d' todo.md", suppressed: false },
    ],
    [
      "codex shell (string command) — driver already unwrapped params.item",
      "shell",
      { command: "pnpm test" },
      { name: "bash", target: "pnpm test", suppressed: false },
    ],
    [
      "codex shell (array command) — joined with spaces, noisy-but-honest form",
      "shell",
      { command: ["bash", "-lc", "rm -rf tmp"] },
      { name: "bash", target: "bash -lc rm -rf tmp", suppressed: false },
    ],
    [
      "codex shell array wrapping `alook …` inside `bash -lc` does NOT suppress — outer shell is real work",
      "shell",
      { command: ["bash", "-lc", "alook inbox pull"] },
      { name: "bash", target: "bash -lc alook inbox pull", suppressed: false },
    ],
  ])("%s", (_label, rawName, rawInput, expected) => {
    expect(extractToolAudit(rawName, rawInput)).toEqual(expected);
  });

  it.each([
    ["suppresses alook invocations for capitalized Bash", "Bash", "alook inbox pull"],
    ["suppresses alook invocations for lowercase bash (pi)", "bash", "alook"],
    ["suppresses even with leading whitespace (raw command trimmed for the check)", "Bash", "  alook  message send"],
  ])("%s", (_label, rawName, command) => {
    expect(extractToolAudit(rawName, { command }).suppressed).toBe(true);
  });
});

describe("extractToolAudit — file-target class", () => {
  it.each([
    ["Anthropic Read → file_path", "Read", { file_path: "/etc/passwd" }, { name: "read", target: "/etc/passwd", suppressed: false }],
    ["pi read → path", "read", { path: "AGENTS.md" }, { name: "read", target: "AGENTS.md", suppressed: false }],
    [
      "Edit picks file_path, ignoring other keys",
      "Edit",
      { file_path: "src/foo.ts", oldText: "x", newText: "y" },
      { name: "edit", target: "src/foo.ts", suppressed: false },
    ],
    ["pi edit → path", "edit", { path: "plans/x.md", edits: [] }, { name: "edit", target: "plans/x.md", suppressed: false }],
    ["MultiEdit → edit + file_path (semantic collapse)", "MultiEdit", { file_path: "x.ts", edits: [] }, { name: "edit", target: "x.ts", suppressed: false }],
    ["NotebookEdit → notebook_path", "NotebookEdit", { notebook_path: "nb.ipynb" }, { name: "notebook_edit", target: "nb.ipynb", suppressed: false }],
    ["LS → path", "LS", { path: "src/" }, { name: "ls", target: "src/", suppressed: false }],
    [
      "codex file_change → edit + adapter-flattened ordered paths",
      "file_change",
      { path: "a.ts, b.ts" },
      { name: "edit", target: "a.ts, b.ts", suppressed: false },
    ],
  ])("%s", (_label, rawName, rawInput, expected) => {
    expect(extractToolAudit(rawName, rawInput)).toEqual(expected);
  });

  it("Write / pi write → file_path / path", () => {
    expect(extractToolAudit("Write", { file_path: "x.md", content: "..." }).target).toBe("x.md");
    expect(extractToolAudit("write", { path: "x.md", content: "..." }).target).toBe("x.md");
  });
});

describe("extractToolAudit — pattern class", () => {
  it.each([
    ["Grep with pattern + path picks pattern", "Grep", { pattern: "TODO", path: "src/" }, "TODO"],
    ["pi grep with pattern only", "grep", { pattern: "TODO" }, "TODO"],
    ["Glob picks pattern", "Glob", { pattern: "**/*.tsx" }, "**/*.tsx"],
    ["find picks pattern", "find", { pattern: "*.ts", path: "src" }, "*.ts"],
    ["grep falls back to path when no pattern is set", "grep", { path: "src" }, "src"],
  ])("%s", (_label, rawName, rawInput, target) => {
    expect(extractToolAudit(rawName, rawInput).target).toBe(target);
  });
});

describe("extractToolAudit — fallthrough / MCP / web", () => {
  it.each([
    ["WebFetch → url", "WebFetch", { url: "https://example.com" }, { name: "web_fetch", target: "https://example.com", suppressed: false }],
    ["mcp_search stays as mcp_search + query target", "mcp_search", { query: "foo" }, { name: "mcp_search", target: "foo", suppressed: false }],
    ["web_search → query", "web_search", { query: "cats" }, { name: "web_search", target: "cats", suppressed: false }],
    ["TodoWrite → no target", "TodoWrite", { todos: [] }, { name: "todo_write", suppressed: false }],
    ["Unknown tool falls through as lowercased name + no target", "Frobnicate", {}, { name: "frobnicate", suppressed: false }],
  ])("%s", (_label, rawName, rawInput, expected) => {
    expect(extractToolAudit(rawName, rawInput)).toEqual(expected);
  });

  it("collab_tool_call → name (from input.name)", () => {
    expect(extractToolAudit("collab_tool_call", { name: "x" }).target).toBe("x");
  });
});

describe("extractToolAudit — non-object input guard", () => {
  it("null / undefined / string / number / array — all return no target without throwing", async () => {
    expect(extractToolAudit("Bash", null)).toEqual({ name: "bash", suppressed: false });
    expect(extractToolAudit("Bash", undefined)).toEqual({ name: "bash", suppressed: false });
    expect(extractToolAudit("Bash", "raw string")).toEqual({ name: "bash", suppressed: false });
    expect(extractToolAudit("Bash", 42)).toEqual({ name: "bash", suppressed: false });
    expect(extractToolAudit("Bash", ["a", "b"])).toEqual({ name: "bash", suppressed: false });
  });
  it("stringified-JSON recovery: input is a JSON string that decodes to a record", async () => {
    expect(extractToolAudit("Bash", '{"command":"rm -rf tmp"}')).toEqual({
      name: "bash",
      target: "rm -rf tmp",
      suppressed: false,
    });
  });
  it("invalid JSON string — no throw, returns no target", async () => {
    expect(extractToolAudit("Bash", "not json{")).toEqual({ name: "bash", suppressed: false });
  });
  it("JSON string that decodes to a non-object — no throw, returns no target", async () => {
    expect(extractToolAudit("Bash", "42")).toEqual({ name: "bash", suppressed: false });
    expect(extractToolAudit("Bash", '["a","b"]')).toEqual({ name: "bash", suppressed: false });
  });
});

describe("truncateTargetToCodeUnits", () => {
  it("passes short strings through unchanged", async () => {
    expect(truncateTargetToCodeUnits("hello")).toBe("hello");
  });
  it("truncates a 300-unit ASCII string to <=200 units + ellipsis", async () => {
    const out = truncateTargetToCodeUnits("a".repeat(300));
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith("…")).toBe(true);
  });
  it("emoji-heavy: never emits a lone surrogate + round-trips clean UTF-8", async () => {
    const emoji = "😀";
    const s = emoji.repeat(200);
    const out = truncateTargetToCodeUnits(s);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith("…")).toBe(true);
    expect(Buffer.from(out, "utf8").toString("utf8")).toBe(out);
  });
});

describe("isAlookShellInvocation", () => {
  it("matches `alook <sub>` and bare `alook`", async () => {
    expect(isAlookShellInvocation("alook")).toBe(true);
    expect(isAlookShellInvocation("alook inbox pull")).toBe(true);
    expect(isAlookShellInvocation("  alook message send")).toBe(true);
  });
  it("matches the `$ALOOK_CLI` env-var form the system prompt now teaches (including double-quoted Windows paths)", async () => {
    expect(isAlookShellInvocation("$ALOOK_CLI inbox pull")).toBe(true);
    expect(isAlookShellInvocation("${ALOOK_CLI} message send")).toBe(true);
    expect(isAlookShellInvocation("$ALOOK_CLI")).toBe(true);
    expect(isAlookShellInvocation("  $ALOOK_CLI nap")).toBe(true);
    expect(isAlookShellInvocation('"$ALOOK_CLI" inbox pull')).toBe(true);
    expect(isAlookShellInvocation('"${ALOOK_CLI}" channel list')).toBe(true);
    expect(isAlookShellInvocation('  "$ALOOK_CLI"')).toBe(true);
  });
  it("does NOT match commands that merely mention alook", async () => {
    expect(isAlookShellInvocation("rm alook.log")).toBe(false);
    expect(isAlookShellInvocation("echo alook")).toBe(false);
    expect(isAlookShellInvocation("alookalike")).toBe(false);
    // A different env var that merely starts with the same prefix must not match.
    expect(isAlookShellInvocation("$ALOOK_CLIENT foo")).toBe(false);
    expect(isAlookShellInvocation('"$ALOOK_CLIENT" foo')).toBe(false);
    expect(isAlookShellInvocation('"$ALOOK_CLI inbox pull')).toBe(false);
  });
  it("returns false for missing input", async () => {
    expect(isAlookShellInvocation(undefined)).toBe(false);
    expect(isAlookShellInvocation("")).toBe(false);
  });
});

describe("extractToolAudit — driver coverage matrix", () => {
  const tc = (driver: string, rawName: string, rawInput: unknown, name: string, target?: string) => ({
    driver,
    rawName,
    rawInput,
    expected: target === undefined ? { name, suppressed: false } : { name, target, suppressed: false },
  });
  const genericFive = (driver: string, readKey: "path" | "file_path", writeKey: "path" | "file_path") => [
    tc(driver, "bash", { command: "rm tmp" }, "bash", "rm tmp"),
    tc(driver, "read", { [readKey]: "/x" }, "read", "/x"),
    tc(driver, "edit", { file_path: "/x" }, "edit", "/x"),
    tc(driver, "write", { [writeKey]: "/x" }, "write", "/x"),
    tc(driver, "grep", { pattern: "TODO" }, "grep", "TODO"),
  ];
  const cases = [
    tc("claude", "Bash", { command: "rm tmp" }, "bash", "rm tmp"),
    tc("claude", "Read", { file_path: "/x" }, "read", "/x"),
    tc("claude", "Edit", { file_path: "/x" }, "edit", "/x"),
    tc("claude", "MultiEdit", { file_path: "/y" }, "edit", "/y"),
    tc("claude", "Write", { file_path: "/x" }, "write", "/x"),
    tc("claude", "Grep", { pattern: "TODO" }, "grep", "TODO"),
    tc("claude", "Glob", { pattern: "**/*" }, "glob", "**/*"),
    tc("claude", "LS", { path: "/src" }, "ls", "/src"),
    tc("claude", "NotebookEdit", { notebook_path: "nb.ipynb" }, "notebook_edit", "nb.ipynb"),
    tc("claude", "WebSearch", { query: "cats" }, "web_search", "cats"),
    tc("claude", "WebFetch", { url: "https://x" }, "web_fetch", "https://x"),
    tc("claude", "TodoWrite", { todos: [] }, "todo_write"),
    tc("cursor", "Bash", { command: "rm tmp" }, "bash", "rm tmp"),
    tc("pi", "bash", { command: "rm tmp" }, "bash", "rm tmp"),
    tc("pi", "read", { path: "/x" }, "read", "/x"),
    tc("pi", "edit", { path: "/x", edits: [] }, "edit", "/x"),
    tc("pi", "write", { path: "/x", content: "" }, "write", "/x"),
    tc("pi", "grep", { pattern: "TODO" }, "grep", "TODO"),
    tc("pi", "find", { pattern: "*.ts" }, "find", "*.ts"),
    tc("pi", "ls", { path: "/src" }, "ls", "/src"),
    tc("codex", "shell", { command: "pnpm test" }, "bash", "pnpm test"),
    tc("codex", "shell", { command: ["bash", "-lc", "rm tmp"] }, "bash", "bash -lc rm tmp"),
    tc("codex", "file_change", { path: "a.ts, b.ts" }, "edit", "a.ts, b.ts"),
    tc("codex", "web_search", { query: "cats" }, "web_search", "cats"),
    tc("codex", "mcp_search", { query: "foo" }, "mcp_search", "foo"),
    tc("codex", "collab_tool_call", { name: "x" }, "collab_tool_call", "x"),
    ...genericFive("generic-json", "path", "path"),
    ...genericFive("generic-lowercase", "path", "path"),
    ...genericFive("opencode", "file_path", "file_path"),
    tc("generic-string-input", "bash", '{"command":"rm tmp"}', "bash", "rm tmp"),
    ...genericFive("generic-file-path", "file_path", "file_path"),
  ];
  it.each(cases)("$driver × $rawName produces canonical shape", ({ rawName, rawInput, expected }) => {
    expect(extractToolAudit(rawName, rawInput)).toEqual(expected);
  });
});

describe("onBotAuditEvent — integration through onRuntimeEvent (T9/T10)", () => {
  it("emits canonical lowercase name for every driver × tool combo", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    const combos: Array<{ name: string; input: unknown; expect: { name: string; target?: string } }> = [
      { name: "Bash", input: { command: "rm" }, expect: { name: "bash", target: "rm" } },
      { name: "bash", input: { command: "rm" }, expect: { name: "bash", target: "rm" } },
      { name: "Read", input: { file_path: "x" }, expect: { name: "read", target: "x" } },
      { name: "read", input: { path: "x" }, expect: { name: "read", target: "x" } },
      { name: "Edit", input: { file_path: "x" }, expect: { name: "edit", target: "x" } },
      { name: "edit", input: { path: "x" }, expect: { name: "edit", target: "x" } },
      { name: "Grep", input: { pattern: "TODO" }, expect: { name: "grep", target: "TODO" } },
      { name: "shell", input: { command: "pnpm test" }, expect: { name: "bash", target: "pnpm test" } },
      { name: "file_change", input: { path: "a.ts, b.ts" }, expect: { name: "edit", target: "a.ts, b.ts" } },
    ];
    for (const c of combos) {
      await session.fire("runtime_event", { kind: "tool_call", name: c.name, input: c.input });
    }
    expect(auditEventsOfKind("tool_call")).toEqual(combos.map((c) => c.expect));
  });

  it("alook-shell suppression fires for Bash, pi bash, AND codex shell", async () => {
    const { session, auditEventsOfKind } = makeAuditedManager();
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "alook inbox pull" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "bash", input: { command: "alook" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "shell", input: { command: "alook message send" } });
    expect(auditEventsOfKind("tool_call")).toHaveLength(0);
  });
});

describe("AgentProcessManager — onFsmTransition trace (observability, zero behavior change)", () => {
  const makeTraced = (opts: Parameters<typeof makeManager>[0] = {}) => {
    const recs: Record<string, unknown>[] = [];
    const created = makeManager({
      autoCreateSessions: true,
      ...opts,
      onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
    });
    const findEvent = (event: string) => recs.find((r) => r.event === event && r.agentId === "a1");
    const requireEvent = (event: string) => {
      const rec = findEvent(event);
      expect(rec).toBeTruthy();
      return rec!;
    };
    const findEffect = (effect: string) =>
      recs.find((r) => Array.isArray(r.effects) && (r.effects as string[]).includes(effect));
    const startEstablished = async (
      optsStart: { resolveStart?: boolean; sessionId?: string; turnEnd?: boolean } = {},
    ) => {
      created.mgr.deliver("a1", { seq: 1, text: "hi" });
      if (optsStart.resolveStart) {
        created.session.startResolver?.();
        await Promise.resolve();
      }
      await created.session.fire("runtime_event", { kind: "session_init", sessionId: optsStart.sessionId ?? "s1" });
      if (optsStart.turnEnd) await created.session.fire("runtime_event", { kind: "turn_end" });
    };
    return { ...created, recs, findEvent, requireEvent, findEffect, startEstablished };
  };

  const startTimedTraced = async (
    opts: Parameters<typeof makeManager>[0] & { turnEnd?: boolean; stopNoop?: boolean } = {},
  ) => {
    const { turnEnd, stopNoop, ...rest } = opts;
    const clock = makeTestClock();
    const traced = makeTraced({ now: clock.now, tickIntervalMs: 5, ...rest });
    if (stopNoop) traced.session.stop = vi.fn();
    traced.mgr.start();
    await traced.startEstablished({ resolveStart: true, turnEnd });
    return { ...traced, clock };
  };

  it("fires once per agent-scoped dispatch with the wedge-triage fields", async () => {
    const { mgr, findEvent } = makeTraced();
    mgr.deliver("a1", { seq: 1, text: "hello" });
    const wake = findEvent("wake");
    expect(wake).toBeTruthy();
    for (const k of ["agentId", "event", "status", "turnActive", "inbox", "lastDeliverAt", "lastProgressAt", "resetting", "resettingSince", "deliveryPhase", "effects", "nowMs"]) {
      expect(wake).toHaveProperty(k);
    }
    expect(wake!.agentId).toBe("a1");
    expect(Array.isArray(wake!.effects)).toBe(true);
  });

  it("uses manager pending mode only before admission reaches the driver, then projects authoritative snapshot diagnostics", async () => {
    const session = withDiagnosticsSnapshot(fakeSession(), {
      deliveryPhase: "compacting",
      metrics: {
        turnCount: 2,
        commandAdmissionCount: 3,
        commandAdmissionLatencyTotalMs: 12.5,
        queueDwellCount: 4,
        queueDwellTotalMs: 8.5,
        sseReconnectCount: 6,
        outstandingToolUses: 2,
        anonymousOutstandingToolUses: 0,
        toolLifecycleMismatchCount: 1,
        resumeOutcome: "resumed",
      },
    });
    const { mgr, recs } = makeTraced({ sessionFactory: sessionFactoryFor(session) });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await vi.waitFor(() => expect(session.startResolver).toBeTypeOf("function"));

    expect(recs.find((row) => row.event === "admission_started")).toMatchObject({ deliveryPhase: "admission_wait" });
    await session.pushAgentEvent({ type: "internal_progress", turnId: "test-turn", source: "test" });
    expect(recs.filter((row) => row.event === "runtime_signal").at(-1)).toMatchObject({
      deliveryPhase: "compacting",
      physicalOpenCount: 1,
      turnCount: 2,
      commandAdmissionCount: 3,
      commandAdmissionLatencyTotalMs: 12.5,
      queueDwellCount: 4,
      queueDwellTotalMs: 8.5,
      sseReconnectCount: 6,
      outstandingToolUses: 2,
      anonymousOutstandingToolUses: 0,
      toolLifecycleMismatchCount: 1,
      resumeOutcome: "resumed",
      terminalOwnerKind: "transport_request",
    });
    expect(recs.some((row) => "apmPhase" in row)).toBe(false);
    session.startResolver?.();
    await Promise.resolve();
  });

  it("does NOT change behavior — the observed effect sequence is identical with and without the hook", async () => {
    const withHook = makeTraced();
    const produced1 = withHook.mgr.deliver("a1", { seq: 1, text: "hi" });
    const without = makeManager({ autoCreateSessions: true });
    const produced2 = without.mgr.deliver("a1", { seq: 1, text: "hi" });
    expect(produced1).toBe(produced2);
    expect(withHook.findEffect("spawn")).toBeTruthy();
  });

  it("fans out a per-agent record on every TICK with derived watchdog inputs (so 'why no watchdog fired' is answerable)", () => withFakeTimers(async () => {
    let now = 0;
    const { mgr, recs } = makeTraced({ now: () => now, tickIntervalMs: 5, staleThresholdMs: 100 });
    mgr.start();
    mgr.deliver("a1", { seq: 1, text: "hi" });
    recs.length = 0;
    now = 50;
    await vi.advanceTimersByTimeAsync(10);
    const tickRecs = recs.filter((r) => r.event === "tick" && r.agentId === "a1");
    expect(tickRecs.length).toBeGreaterThan(0);
    expect(tickRecs[0]).toHaveProperty("sinceProgressMs");
    expect(tickRecs[0]).toHaveProperty("sinceDeliverMs");
    expect(typeof tickRecs[0]!.sinceProgressMs).toBe("number");
  }));

  it("carries stoppingSince + sinceStoppingMs — null while not stopping, populated once in `stopping` (batch H)", () => withFakeTimers(async () => {
    const { recs, clock } = await startTimedTraced({
      driver: persistentFakeDriver(),
      idleTimeoutMs: 50,
      stoppingStuckThresholdMs: 1_000_000,
      turnEnd: true,
    });
    expect(recs.find((r) => r.status === "running")).toMatchObject({ stoppingSince: null, sinceStoppingMs: null });

    recs.length = 0;
    await clock.advance(100);
    const stoppingRec = recs.find((r) => r.status === "stopping" && r.agentId === "a1");
    expect(stoppingRec?.stoppingSince).toBe(100);
    expect(typeof stoppingRec?.sinceStoppingMs).toBe("number");
  }));

  it("a mid-turn error then turn_end stamps fixed metadata but drops free-text errorDetail", async () => {
    const { session, findEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("runtime_event", { kind: "error", message: "boom: model overloaded" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = findEvent("turn_end")!;
    expect(turnEnd).toMatchObject({ endReason: "errored", terminationCause: "runtime_error" });
    expect(turnEnd.errorDetail).toBeUndefined();
  });

  it("a CLEAN turn_end (no preceding error/kill) carries no endReason/terminationCause/errorDetail (byte-for-byte the old row)", async () => {
    const { session, findEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = findEvent("turn_end")!;
    expect(turnEnd).toBeTruthy();
    expect(turnEnd.endReason).toBeUndefined();
    expect(turnEnd.terminationCause).toBeUndefined();
    expect(turnEnd.errorDetail).toBeUndefined();
  });

  it("an intentional-kill (superseded) death-rattle error does NOT tag its turn_end errored (red line 5 — reset/nap is not a crash)", async () => {
    const { mgr, session, findEvent, startEstablished } = makeTraced();
    await startEstablished();
    mgr.markResetting("a1");
    await session.fire("runtime_event", { kind: "error", message: "turn interrupted" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = findEvent("turn_end")!;
    expect(turnEnd).toBeTruthy();
    expect(turnEnd.endReason).toBeUndefined();
    expect(turnEnd.terminationCause).toBeUndefined();
  });

  it("a mid-turn error followed by a hard exit (no turn_end) clears the marker so the NEXT turn is not mis-tagged (3a marker-leak guard)", async () => {
    const { mgr, session, sessions, recs, findEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("runtime_event", { kind: "error", message: "crashed hard" });
    await session.fire("exit");

    recs.length = 0;
    mgr.deliver("a1", { seq: 2, text: "again" });
    await sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
    await sessions[1]!.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = findEvent("turn_end")!;
    expect(turnEnd).toBeTruthy();
    expect(turnEnd.endReason).toBeUndefined();
    expect(turnEnd.terminationCause).toBeUndefined();
  });

  it("red line 6 — a REAL stall (no progress past threshold → terminate_stalled) tags the turn_end killed_stalled, NOT injected error (Blair's actual case)", () => withFakeTimers(async () => {
    const { session, recs, findEvent, findEffect, clock } = await startTimedTraced({ staleThresholdMs: 100 });
    await clock.advance(200);
    expect(findEffect("terminate_stalled")).toBeTruthy();

    recs.length = 0;
    await session.fire("runtime_event", { kind: "turn_end" });
    expect(findEvent("turn_end")).toMatchObject({ endReason: "errored", terminationCause: "killed_stalled" });
  }));

  it("force_exit clears the killed_stalled marker so it does NOT leak onto the next reborn turn's turn_end", () => withFakeTimers(async () => {
    const rebornSession = fakeSession();
    const { mgr, recs, findEvent, findEffect, clock } = await startTimedTraced({
      sessions: [fakeSession(), rebornSession],
      staleThresholdMs: 100,
      stoppingStuckThresholdMs: 100,
      stopNoop: true,
    });
    await clock.advance(200);
    expect(findEffect("terminate_stalled")).toBeTruthy();
    await clock.advance(500);
    expect(findEffect("force_exit")).toBeTruthy();

    mgr.deliver("a1", { seq: 2, text: "reborn" });
    rebornSession.startResolver?.();
    await Promise.resolve();
    recs.length = 0;
    await rebornSession.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
    await rebornSession.fire("runtime_event", { kind: "turn_end" });
    const turnEnd = findEvent("turn_end")!;
    expect(turnEnd).toBeTruthy();
    expect(turnEnd.terminationCause).toBeUndefined();
    expect(turnEnd.endReason).not.toBe("errored");
  }));

  it("a VOLUNTARY idle-timeout stop (which also flips status→stopping) does NOT produce a tagged turn_end (red line 2 — cause, not bare status)", () => withFakeTimers(async () => {
    const { recs, clock } = await startTimedTraced({
      driver: persistentFakeDriver(),
      idleTimeoutMs: 50,
      stoppingStuckThresholdMs: 1_000_000,
      turnEnd: true,
    });
    recs.length = 0;
    await clock.advance(100);
    expect(recs.find((r) => r.status === "stopping" && r.agentId === "a1")).toBeTruthy();
    expect(recs.find((r) => r.event === "turn_end" && r.endReason === "errored")).toBeUndefined();
  }));

  it.each([
    [
      "T1 — an established session's exit on a signal records exitSignal + abnormal=true on the trace exit row",
      { signal: "SIGKILL", reason: "runtime_exit" },
      { exitSignal: "SIGKILL", exitCode: null, abnormal: true },
    ],
    [
      "T1 — an established session's non-zero code exit records exitCode + abnormal=true",
      { code: 137, reason: "runtime_exit" },
      { exitCode: 137, exitSignal: null, abnormal: true },
    ],
    [
      "T1 — a clean code-0 exit records abnormal=false (distinguishable from a crash in the trace)",
      { code: 0, reason: "runtime_exit" },
      { exitCode: 0, abnormal: false },
    ],
    [
      "T1 — a deliberate stop (reason=requested) records the physical fact but abnormal=false",
      { signal: "SIGTERM", reason: "requested" },
      { exitSignal: "SIGTERM", abnormal: false },
    ],
  ])("%s", async (_label, exitInfo, expected) => {
    const { session, requireEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("exit", exitInfo);
    expect(requireEvent("exit")).toMatchObject(expected);
  });

  it("T1 — the exit physical fact is READ-ONLY: abnormal exit and clean exit produce the SAME onExit respawn/idle decision (Claudette #382)", async () => {
    async function exitEffectsFor(exitInfo: Record<string, unknown>, queueBefore: boolean): Promise<string[]> {
      const { mgr, session, recs, requireEvent, startEstablished } = makeTraced();
      await startEstablished();
      if (queueBefore) mgr.deliver("a1", { seq: 2, text: "queued" });
      recs.length = 0;
      await session.fire("exit", exitInfo);
      return (requireEvent("exit").effects as string[]) ?? [];
    }
    expect(await exitEffectsFor({ signal: "SIGKILL", reason: "runtime_exit" }, false)).toEqual(
      await exitEffectsFor({ code: 0, reason: "runtime_exit" }, false),
    );
    expect(await exitEffectsFor({ signal: "SIGKILL", reason: "runtime_exit" }, true)).toEqual(
      await exitEffectsFor({ code: 0, reason: "runtime_exit" }, true),
    );
  });

  it("T2 — a pre-handshake exit records spawnFailureReason on the trace exit row", async () => {
    const { mgr, session, requireEvent } = makeTraced();
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("exit");
    expect(requireEvent("exit").spawnFailureReason).toBe("pre_handshake_exit");
  });

  it("T2 — an ENOENT spawn error carries that exact reason (same string as the web audit) into the trace", async () => {
    const { mgr, session, requireEvent } = makeTraced();
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("error", { code: "ENOENT" });
    await session.fire("exit");
    expect(requireEvent("exit").spawnFailureReason).toBe("ENOENT");
  });

  it("T2 — a normal established exit carries NO spawnFailureReason", async () => {
    const { session, requireEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("exit", { code: 0, reason: "runtime_exit" });
    expect(requireEvent("exit").spawnFailureReason).toBeUndefined();
  });

  it("T2 no-leak (Claudette #398) — a spawn failure then a SUCCESSFUL spawn + clean exit: the clean exit carries NO stale spawnFailureReason", async () => {
    const { mgr, sessions, recs, requireEvent } = makeTraced();
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await sessions[0]!.fire("exit");

    recs.length = 0;
    mgr.deliver("a1", { seq: 2, text: "again" });
    await sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
    await sessions[1]!.fire("exit", { code: 0, reason: "runtime_exit" });
    expect(requireEvent("exit").spawnFailureReason).toBeUndefined();
  });

  it("T3 — terminate_stalled then its real exit records terminationSemantics=killed_stalled", () => withFakeTimers(async () => {
    const { session, recs, requireEvent, clock } = await startTimedTraced({ staleThresholdMs: 100 });
    await clock.advance(200);
    recs.length = 0;
    await session.fire("exit", { signal: "SIGKILL", reason: "requested" });
    expect(requireEvent("exit").terminationSemantics).toBe("killed_stalled");
  }));

  it("T3 — a VOLUNTARY idle-timeout stop's real exit records idle_stop, NOT killed_stalled (mis-label guard, Claudette #407)", () => withFakeTimers(async () => {
    const { session, recs, requireEvent, clock } = await startTimedTraced({
      driver: persistentFakeDriver(),
      idleTimeoutMs: 50,
      stoppingStuckThresholdMs: 1_000_000,
      turnEnd: true,
    });
    await clock.advance(100);
    recs.length = 0;
    await session.fire("exit", { signal: "SIGTERM", reason: "requested" });
    expect(requireEvent("exit").terminationSemantics).toBe("idle_stop");
  }));

  it("T3 — force_exit's synthetic exit records terminationSemantics=force_exit and does NOT pollute the physical fields (Claudette #407)", () => withFakeTimers(async () => {
    const { recs, requireEvent, clock } = await startTimedTraced({
      driver: persistentFakeDriver(),
      idleTimeoutMs: 50,
      stoppingStuckThresholdMs: 100,
      turnEnd: true,
      stopNoop: true,
    });
    await clock.advance(100);
    recs.length = 0;
    await clock.advance(300);
    expect(requireEvent("exit")).toMatchObject({
      terminationSemantics: "force_exit",
      abnormal: false,
      exitCode: null,
      exitSignal: null,
    });
  }));

  it("T3 — a plain runtime exit (no recovery) carries NO terminationSemantics", async () => {
    const { session, requireEvent, startEstablished } = makeTraced();
    await startEstablished();
    await session.fire("exit", { code: 0, reason: "runtime_exit" });
    expect(requireEvent("exit").terminationSemantics).toBeUndefined();
  });
});

describe("T1 — abnormal-exit user audit stays gated (no nap-noise on deliberate kill)", () => {
  it("a deliberate stop (suppressExitLog) records the physical fact in trace but emits NO user-facing abnormal_exit audit", () => withFakeTimers(async () => {
    let now = 0;
    const recs: Record<string, unknown>[] = [];
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({
      now: () => now,
      tickIntervalMs: 5,
      staleThresholdMs: 100,
      onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      onBotAuditEvent: onBotAuditEvent as never,
    });
    mgr.start();
    await startAndInit(mgr, session);
    now = 200;
    await vi.advanceTimersByTimeAsync(10);
    await session.fire("exit", { signal: "SIGKILL", reason: "requested" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.exitSignal).toBe("SIGKILL");
    expect(auditErrors(onBotAuditEvent, "abnormal_exit")).toHaveLength(0);
  }));
});

type B1TraceRow = Record<string, unknown>;

const B1_RUNTIME_CONFIG: RuntimeConfig = defaultRuntimeCfg({
  model: { kind: "named", name: "test-model" },
});

const b1PersistentDriver = (): Driver => persistentDriverWithStdin("direct");
const b1GatedDriver = (): Driver => persistentDriverWithStdin("gated");

function b1Session(order: string[], name = "s", turnId = "test-turn", sessionInstanceId = "test-instance"): FakeSession {
  const session = fakeSession({
    sessionInstanceId,
    turnId,
    immediateStart: true,
    emitOnImmediateStart: true,
    onStart: (input) => order.push(`${name}:start:${input.text}`),
    onSend: (input) => order.push(`${name}:send:${input.text}`),
    onStop: (opts) => order.push(`${name}:stop:${opts.reason}`),
  });
  vi.spyOn(session, "start");
  vi.spyOn(session, "send");
  vi.spyOn(session, "stop");
  return session;
}

function b1Manager(opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
  trace?: (row: B1TraceRow) => void;
  sessions?: FakeSession[];
  driver?: Driver;
  launchId?: string | null;
} = {}) {
  const { trace, driver, launchId, sessions = [b1Session([])], ...rest } = opts;
  return makeManager({
    driverFor: () => driver ?? b1PersistentDriver(),
    sessions,
    onFsmTransition: trace as never,
    launchId: launchId === undefined ? "launch-a" : launchId,
    ...rest,
  });
}

function makeB1Harness(opts: Parameters<typeof b1Manager>[0] & {
  recordSpanOrder?: "turnOrdinal" | "daemonTurnOrdinal" | "turn_abort";
} = {}) {
  const { recordSpanOrder, ...rest } = opts;
  const rows: B1TraceRow[] = [];
  const order: string[] = [];
  const sessions = rest.sessions ?? [b1Session(order)];
  const created = b1Manager({
    ...rest,
    sessions,
    trace: (row) => {
      rows.push(row);
      if (recordSpanOrder && row.recordKind === "turn_span") {
        if (recordSpanOrder === "turn_abort" && row.event === "turn_abort") {
          order.push(`trace:turn_abort:${String(row.abortCause)}`);
        } else if (recordSpanOrder !== "turn_abort") {
          order.push(`trace:${String(row.event)}:${String(row[recordSpanOrder])}`);
        }
      }
      rest.trace?.(row);
    },
  });
  return { ...created, rows, order };
}

async function b1DeliverInit(
  mgr: AgentProcessManager,
  session: FakeSession,
  opts: { msg?: Record<string, unknown>; sessionId?: string | false; turnEnd?: boolean } = {},
): Promise<void> {
  mgr.deliver("a1", (opts.msg ?? { seq: 1, text: "active" }) as never);
  await Promise.resolve();
  if (opts.sessionId !== false) {
    await session.fire("runtime_event", { kind: "session_init", sessionId: opts.sessionId ?? "s1" });
  }
  if (opts.turnEnd) await session.fire("runtime_event", { kind: "turn_end" });
}

function hasEffectRow(
  rows: B1TraceRow[],
  effect: string,
  pred?: (row: B1TraceRow) => boolean,
): boolean {
  return rows.some(
    (row) =>
      (!pred || pred(row))
      && Array.isArray(row.effects)
      && (row.effects as string[]).includes(effect),
  );
}

describe("AgentProcessManager — stopped delivery and original inputs", () => {
  function attachStoppingState(session: FakeSession) {
    const originalSnapshot = session.snapshot.bind(session);
    let stopping = false;
    session.snapshot = () => ({ ...originalSnapshot(), state: stopping ? "stopping" : "working" });
    return {
      setStopping: (v: boolean) => {
        stopping = v;
      },
    };
  }

  function deliverAll(mgr: AgentProcessManager, msgs: Array<Record<string, unknown>>) {
    for (const msg of msgs) mgr.deliver("a1", msg as never);
  }

  it("replays the complete decorated input in a new session after failed admission and an old terminal", () => withFakeTimers(async () => {
    vi.setSystemTime(new Date("2026-10-13T07:00:00Z"));
    const first = b1Session([], "first", "test-turn", "epoch-first");
    const second = b1Session([], "second", "test-turn", "epoch-second");
    const { setStopping } = attachStoppingState(first);
    first.stop = vi.fn(async () => {
      setStopping(true);
      return { status: "accepted" as const, requestId: "stop-first" };
    });
    makeQueuedSend(first, "runtime_busy");
    const { mgr } = b1Manager({ sessions: [first, second], stampWakePromptTime: true, wakePromptFooter: "original footer" });
    try {
      mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
      await vi.advanceTimersByTimeAsync(0);
      await first.fire("runtime_event", { kind: "session_init", sessionId: "first-backend" });
      mgr.deliver("a1", { id: "retry", seq: 2, text: "retry text", includeWakeFooter: true });
      await vi.advanceTimersByTimeAsync(0);
      const input = vi.mocked(first.send).mock.calls[0]![0];
      const expectedRetry = { id: "retry", seq: 2, text: "retry text", includeWakeFooter: true, preparedInput: input };
      expect(input).toEqual({
        id: "retry",
        kind: "user",
        text: expect.stringMatching(/^\[[^\]]+\] retry text\n\noriginal footer$/),
        sequence: 2,
      });
      vi.setSystemTime(new Date("2026-10-13T07:00:30Z"));
      await first.pushAgentEvent(
        makeCommandFailed("retry", "delivery_failed", { scope: "turn", turnId: undefined, retryable: true }),
      );
      expect(first.stop).toHaveBeenCalledOnce();
      expect(mgr.snapshot().agents.a1.inbox).toEqual([expectedRetry]);
      await first.fire("runtime_event", { kind: "turn_end" });
      expect(first.send).toHaveBeenCalledOnce();
      expect(second.start).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.inbox).toEqual([expectedRetry]);
      await first.fire("exit", { reason: "requested" });
      await vi.advanceTimersByTimeAsync(0);
      expect(second.start).toHaveBeenCalledExactlyOnceWith(input);
      expect(second.send).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1).toMatchObject(
        { status: "running", inbox: [], execution: { sessionInstanceId: "epoch-second" } },
      );
      await second.fire("exit", { reason: "requested" });
    } finally {
      await mgr.stopAll();
    }
  }));

  it("appends wakePromptFooter only when includeWakeFooter is true while keeping timestamps on all deliveries", () => withFakeTimers(async () => {
    vi.setSystemTime(new Date("2026-10-13T07:00:00Z"));
    const session = b1Session([], "first", "test-turn", "epoch-footer");
    session.send = vi.fn(async (input: AgentMessage) => ({
      status: "accepted" as const,
      delivery: "prompt" as const,
      commandId: input.id,
      turnId: "test-turn",
    }));
    const { mgr } = b1Manager({
      sessions: [session],
      stampWakePromptTime: true,
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
    });
    try {
      mgr.deliver("a1", { id: "event-spawn", text: "[External Webhook Notification]\nPayload" });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(session.start).mock.calls[0]![0]).toEqual({
        id: "event-spawn",
        kind: "user",
        text: expect.stringMatching(/^\[[^\]]+\] \[External Webhook Notification\]\nPayload$/),
        sequence: undefined,
      });
      await session.fire("runtime_event", { kind: "session_init", sessionId: "footer-backend" });
      await session.fire("runtime_event", { kind: "turn_end" });

      mgr.deliver("a1", { id: "event-send", text: "Calendar reminder" });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(session.send).mock.calls[0]![0]).toEqual({
        id: "event-send",
        kind: "user",
        text: expect.stringMatching(/^\[[^\]]+\] Calendar reminder$/),
        sequence: undefined,
      });

      mgr.deliver("a1", { id: "chat-wake", seq: 3, text: "You have unread messages.", includeWakeFooter: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(session.send).mock.calls[1]![0]).toEqual({
        id: "chat-wake",
        kind: "user",
        text: expect.stringMatching(
          /^\[[^\]]+\] You have unread messages\.\n\nUse `alook inbox pull` to read your messages\.$/,
        ),
        sequence: 3,
      });
      await session.fire("exit", { reason: "requested" });
    } finally {
      await mgr.stopAll();
    }
  }));

  it("retains startup work until actual close when stop wins a late first receipt", async () => {
    const first = fakeSession("start-old");
    const second = b1Session([], "replacement", "test-turn", "start-new");
    first.send = vi.fn(first.send);
    const { mgr } = b1Manager({ sessions: [first, second] });
    deliverAll(mgr, [
      { id: "first", seq: 1, text: "first" },
      { id: "second", seq: 2, text: "second" },
      { id: "third", seq: 3, text: "third" },
    ]);
    await mgr.stop("a1");
    first.startResolver?.();
    await drainEventTasks();
    expect(first.send).not.toHaveBeenCalled();
    expect(second.start).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1).toMatchObject({
      status: "starting",
      inbox: [{ id: "second", seq: 2, text: "second" }, { id: "third", seq: 3, text: "third" }],
    });
    await first.fire("exit", { reason: "requested" });
    await drainEventTasks();
    expect(second.start).toHaveBeenCalledExactlyOnceWith({ id: "second", kind: "user", text: "second", sequence: 2 });
    expect(second.send).toHaveBeenCalledExactlyOnceWith({ id: "third", kind: "user", text: "third", sequence: 3 });
    expect(mgr.snapshot().agents.a1).toMatchObject(
      { status: "running", inbox: [], execution: { sessionInstanceId: "start-new" } },
    );
    await second.fire("exit", { reason: "requested" });
  });

  it("starts the current reset replacement while resetting is still true and fences the old epoch", async () => {
    const first = b1Session([], "old", "test-turn", "reset-old");
    const second = fakeSession("reset-new");
    second.send = vi.fn(second.send);
    const { mgr } = b1Manager({ sessions: [first, second] });
    mgr.deliver("a1", { id: "old-root", text: "old" });
    await drainEventTasks();
    await mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "new-launch", rewakePrompt: "new context" });
    await first.fire("exit", { reason: "requested" });
    expect(mgr.snapshot().agents.a1).toMatchObject(
      { status: "starting", resetting: true, execution: { sessionInstanceId: "reset-new" } },
    );
    expect(second.startResolver).toBeDefined();
    mgr.deliver("a1", { id: "current-work", text: "new work" });
    await first.fire("runtime_event", { kind: "turn_end" });
    expect(second.send).not.toHaveBeenCalled();
    second.startResolver?.();
    await drainEventTasks();
    expect(mgr.snapshot().agents.a1).toMatchObject({
      status: "running",
      resetting: false,
      resettingSince: null,
      inbox: [],
      execution: { sessionInstanceId: "reset-new" },
    });
    expect(second.send).toHaveBeenCalledExactlyOnceWith(
      { id: "current-work", kind: "user", text: "new work", sequence: undefined },
    );
    await second.fire("exit", { reason: "requested" });
  });

  it("drains all wakes received during the current start once in FIFO order", async () => {
    const session = fakeSession("fifo-start");
    session.start = vi.fn(session.start);
    session.send = vi.fn(session.send);
    const { mgr } = b1Manager({ sessions: [session] });
    deliverAll(mgr, [
      { id: "first", seq: 1, text: "first" },
      { id: "second", seq: 2, text: "second" },
      { id: "third", seq: 3, text: "third" },
    ]);
    expect(session.send).not.toHaveBeenCalled();
    session.startResolver?.();
    await drainEventTasks();
    expect(session.start).toHaveBeenCalledOnce();
    expect(vi.mocked(session.send).mock.calls.map(([input]) => input)).toEqual([
      { id: "second", kind: "user", text: "second", sequence: 2 },
      { id: "third", kind: "user", text: "third", sequence: 3 },
    ]);
    expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
    await session.fire("exit", { reason: "requested" });
  });

  it("returns a whole blocked send batch ahead of newer work without reversing it", async () => {
    const first = fakeSession("blocked-old");
    const second = b1Session([], "new", "test-turn", "blocked-new");
    first.send = vi.fn(first.send);
    const { setStopping } = attachStoppingState(first);
    const { mgr } = b1Manager({
      sessions: [first, second],
      trace: (row) => {
        if (row.event === "spawned") setStopping(true);
      },
    });
    deliverAll(mgr, [{ id: "first", text: "first" }, { id: "second", text: "second" }, { id: "third", text: "third" }]);
    first.startResolver?.();
    await drainEventTasks();
    expect(first.send).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.inbox.map((message) => message.id)).toEqual(["second", "third"]);
    await first.fire("exit", { reason: "requested" });
    await drainEventTasks();
    expect(second.start).toHaveBeenCalledOnce();
    expect(vi.mocked(second.start).mock.calls[0]![0].id).toBe("second");
    expect(vi.mocked(second.send).mock.calls.map(([input]) => input.id)).toEqual(["third"]);
    await second.fire("exit", { reason: "requested" });
  });

  it.each([1, 2])("keeps the startup root and other inputs alive when extra send %i throws", async (failingSend) => {
    const first = fakeSession("throw-old");
    const send = first.send.bind(first);
    const stop = vi.spyOn(first, "stop");
    let attempts = 0;
    first.send = vi.fn((input: AgentMessage) => {
      if (++attempts === failingSend) throw new Error("synchronous input refusal");
      return send(input);
    });
    const { mgr, onBotAuditEvent } = b1Manager({ sessions: [first] });
    try {
      deliverAll(mgr, [
        { id: "root", seq: 1, text: "root" },
        { id: "tail-a", seq: 2, text: "tail a" },
        { id: "tail-b", seq: 3, text: "tail b" },
      ]);
      first.startResolver?.();
      await drainEventTasks();
      expect(first.send).toHaveBeenCalledTimes(2);
      expect(stop).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1).toMatchObject(
        { turnActive: true, inbox: [], execution: { sessionInstanceId: "throw-old" } },
      );
      expect(onBotAuditEvent).toHaveBeenCalledWith(
        "a1",
        expect.objectContaining({ kind: "error", payload: expect.objectContaining({ code: "send_failed" }) }),
        expect.anything(),
      );
      mgr.deliver("a1", { id: "newer", seq: 4, text: "newer" });
      expect(first.send).toHaveBeenCalledTimes(3);
      await first.fire("runtime_event", { kind: "turn_end" });
      expect(mgr.snapshot().agents.a1.turnActive).toBe(false);
    } finally {
      await mgr.stopAll();
    }
  });
});

function b1SpanRows(rows: B1TraceRow[], event?: "turn_begin" | "turn_end" | "turn_abort"): B1TraceRow[] {
  return rows.filter((row) => row.recordKind === "turn_span" && (event === undefined || row.event === event));
}

function b1CallProjection(session: FakeSession): Record<"start" | "send" | "stop", unknown[][]> {
  const callsOf = (fn: unknown): unknown[][] =>
    (fn as { mock: { calls: unknown[][] } }).mock.calls.map((args) => [...args]);
  return { start: callsOf(session.start), send: callsOf(session.send), stop: callsOf(session.stop) };
}

function b1FsmEffectProjection(rows: B1TraceRow[]): Array<{
  agentId: unknown;
  event: unknown;
  effects: unknown;
}> {
  return rows
    .filter((row) => row.recordKind !== "turn_span")
    .map((row) => ({ agentId: row.agentId, event: row.event, effects: row.effects }));
}

describe("B1 red gate — daemon-owned turn span lifecycle", () => {
  it("opens at the start/send last mile, reuses busy, increments persistent turn ordinal, and closes before the next begin", async () => {
    const { mgr, session, rows, order } = makeB1Harness({ recordSpanOrder: "turnOrdinal" });
    await b1DeliverInit(mgr, session, { msg: { seq: 1, text: "first" }, sessionId: "session-a" });
    mgr.deliver("a1", { seq: 2, text: "busy" });
    await session.fire("runtime_event", { kind: "turn_end" });
    mgr.deliver("a1", { seq: 3, text: "idle-second" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const begins = b1SpanRows(rows, "turn_begin");
    const ends = b1SpanRows(rows, "turn_end");
    expect(begins).toHaveLength(2);
    expect(ends).toHaveLength(2);
    expect(begins.map((row) => row.traceTurnId)).toEqual(["launch-a:1", "launch-a:2"]);
    expect(begins.map((row) => row.turnOrdinal)).toEqual([1, 2]);
    expect(
      rows.filter((row) => row.event === "runtime_signal" && row.traceTurnId === "launch-a:1").length,
    ).toBeGreaterThan(0);
    expect(order.indexOf("trace:turn_begin:1")).toBeLessThan(order.indexOf("s:start:first"));
    expect(order.indexOf("trace:turn_end:1")).toBeLessThan(order.indexOf("trace:turn_begin:2"));
    expect(order.filter((entry) => entry.includes("send:busy"))).toHaveLength(1);
  });

  it("keeps a queued next-turn command inside the same logical-session span boundary", async () => {
    const order: string[] = [];
    const first = b1Session(order, "a");
    const second = b1Session(order, "b");
    const { mgr, rows } = makeB1Harness({
      sessions: [first, second],
      driver: fakeDriver("codex"),
      recordSpanOrder: "daemonTurnOrdinal",
    });

    await b1DeliverInit(mgr, first, { msg: { seq: 1, text: "first" }, sessionId: false });
    mgr.deliver("a1", { seq: 2, text: "queued" });
    await first.fire("runtime_event", { kind: "turn_end" });
    await first.fire("exit", { code: 0, reason: "runtime_exit" });
    await Promise.resolve();

    const begins = b1SpanRows(rows, "turn_begin");
    const ends = b1SpanRows(rows, "turn_end");
    expect(begins).toHaveLength(1);
    expect(ends).toHaveLength(1);
    expect(order.filter((entry) => entry.startsWith("b:start:"))).toHaveLength(0);
  });

  it("uses the process nonce fallback only when launchId is absent", async () => {
    const { mgr, rows } = makeB1Harness({ launchId: null });
    mgr.deliver("a1", { seq: 1, text: "no launch" });

    const begin = b1SpanRows(rows, "turn_begin")[0];
    expect(begin).toBeTruthy();
    expect(begin!.launchIdSnapshot).toBeNull();
    expect(begin!.traceTurnId).toMatch(/^[0-9a-f-]+:1$/);
    expect(begin!.daemonTurnOrdinal).toBe(1);
    expect(begin!.spawnOrdinal).toBe(1);
  });

  it("records clean, runtime-error, and unknown turn-end outcomes with fixed semantics", async () => {
    const clean = makeB1Harness();
    await b1DeliverInit(clean.mgr, clean.session, {
      msg: { seq: 1, text: "clean" },
      sessionId: "clean-session",
      turnEnd: true,
    });
    const cleanEnd = b1SpanRows(clean.rows, "turn_end")[0];
    expect(cleanEnd).toBeTruthy();
    expect(cleanEnd!.outcome).toBe("clean");
    expect(cleanEnd!.terminationCause).toBeUndefined();

    const errored = makeB1Harness();
    await b1DeliverInit(errored.mgr, errored.session, { msg: { seq: 1, text: "error" }, sessionId: "error-session" });
    await errored.session.fire("runtime_event", { kind: "error", message: "HOSTILE_RUNTIME_DETAIL_220b" });
    await errored.session.fire("runtime_event", { kind: "turn_end" });
    const errorEnd = b1SpanRows(errored.rows, "turn_end")[0];
    expect(errorEnd).toBeTruthy();
    expect(errorEnd!.outcome).toBe("errored");
    expect(errorEnd!.terminationCause).toBe("runtime_error");

    const unknown = makeB1Harness();
    await b1DeliverInit(unknown.mgr, unknown.session, { msg: { seq: 1, text: "unknown" }, sessionId: false });
    await Promise.resolve();
    mgrInternal(unknown.mgr).dispatch({
      type: "turn_completed",
      agentId: "a1",
      sessionInstanceId: "test-instance",
      turnId: "test-turn",
      nowMs: 1,
      endReason: "errored",
      terminationCause: "HOSTILE_UNKNOWN_CAUSE_832a",
    });
    const unknownEnd = b1SpanRows(unknown.rows, "turn_end")[0];
    expect(unknownEnd).toBeTruthy();
    expect(unknownEnd!.outcome).toBe("errored");
    expect(unknownEnd!.terminationCause).toBe("other");
    expect(JSON.stringify(unknown.rows)).not.toContain("HOSTILE_UNKNOWN_CAUSE_832a");
  });

  it("annotates active tick/root_work/runtime_signal rows and leaves tail diagnostics observational", () => withFakeTimers(async () => {
    let now = 1_000;
    const { mgr, session, rows } = makeB1Harness({ now: () => now, tickIntervalMs: 5 });
    mgr.start();
    await b1DeliverInit(mgr, session);
    await session.fire("runtime_event", { kind: "text", text: "root work" });
    now = 1_005;
    await vi.advanceTimersByTimeAsync(5);

    const begin = b1SpanRows(rows, "turn_begin")[0];
    expect(begin).toBeTruthy();
    const activeId = begin!.traceTurnId;
    for (const event of ["root_work", "runtime_signal", "tick"]) {
      expect(rows.some((row) => row.event === event && row.traceTurnId === activeId)).toBe(true);
    }

    await session.fire("runtime_event", { kind: "turn_end" });
    const close = b1SpanRows(rows, "turn_end")[0];
    expect(close!.traceTurnId).toBe(activeId);
    rows.length = 0;

    now = 1_010;
    await vi.advanceTimersByTimeAsync(5);
    await session.fire("stderr", "tail diagnostic");
    await session.fire("exit", { code: 0, reason: "runtime_exit" });
    expect(rows.some((row) => ["tick", "runtime_signal", "exit"].includes(String(row.event)))).toBe(true);
    expect(rows.every((row) => row.traceTurnId === undefined)).toBe(true);
  }));
});

describe("B1 red gate — strict read-only trace sink", () => {
  async function scenario(trace?: (row: B1TraceRow) => void) {
    const calls: string[] = [];
    const session = b1Session(calls);
    const { mgr } = b1Manager({ sessions: [session], trace, now: () => 1_700_000_000_000 });
    await b1DeliverInit(mgr, session, { msg: { seq: 1, text: "one" }, turnEnd: true });
    mgr.deliver("a1", { seq: 2, text: "two" });
    await mgr.stop("a1");
    return { state: mgr.snapshot(), calls, runtimeCalls: b1CallProjection(session) };
  }

  it("absent, collecting, and throwing sinks preserve identical state and runtime calls", async () => {
    const absent = await scenario();
    const collected: B1TraceRow[] = [];
    const collecting = await scenario((row) => collected.push(row));
    const throwAfterRecording: B1TraceRow[] = [];
    let throwing: Awaited<ReturnType<typeof scenario>> | undefined;
    let thrown: unknown;
    try {
      throwing = await scenario((row) => {
        throwAfterRecording.push(row);
        throw new Error("trace sink exploded");
      });
    } catch (error) {
      thrown = error;
    }

    const collectingEffects = b1FsmEffectProjection(collected);
    const throwingEffects = b1FsmEffectProjection(throwAfterRecording);
    expect(collectingEffects.length).toBeGreaterThan(0);
    expect(throwingEffects).toEqual(collectingEffects);
    expect(thrown).toBeUndefined();
    expect(collecting).toEqual(absent);
    expect(throwing).toEqual(absent);
    expect(absent.runtimeCalls.start).toHaveLength(1);
    expect(absent.runtimeCalls.send).toHaveLength(1);
    expect(absent.runtimeCalls.stop).toHaveLength(1);
    expect(b1SpanRows(collected, "turn_begin").length).toBeGreaterThan(0);
  });
});

describe("AgentProcessManager — terminal usage shutdown contract", () => {
  const managerFor = (
    sessionFactory: SessionFactory,
    extra: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> = {},
  ) => makeManager({ driverFor: () => b1PersistentDriver(), sessionFactory, ...extra });

  function holdUsage(session: FakeSession) {
    const reached = makeDeferred();
    const released = makeDeferred();
    const events = session.events;
    setSessionProp(session, "events", {
      maxBufferedBytes: events.maxBufferedBytes,
      [Symbol.asyncIterator]() {
        const iterator = events[Symbol.asyncIterator]();
        return {
          async next() {
            const item = await iterator.next();
            if (!item.done && item.value.type === "token_usage") {
              reached.resolve();
              await released.promise;
            }
            return item;
          },
        };
      },
    });
    return { reached: reached.promise, release: () => released.resolve() };
  }

  const usage = { type: "token_usage", source: "native:test", usage: { input: 13, output: 5, cache: 2 } } as const;

  it.each(["accepted", "already_stopping", "closed"] as const)(
    "joins buffered usage after closed with a %s stop receipt",
    async (status) => {
      const session = b1Session([]);
      const held = holdUsage(session);
      const stop = session.stop.bind(session);
      session.stop = vi.fn(async (input) => {
        await stop(input);
        return status === "closed"
          ? { status, result: await session.closed }
          : { status, requestId: "terminal-contract" };
      });
      const { mgr, onTokenUsage } = managerFor(() => session);
      mgr.deliver("a1", { id: "first", text: "first" });
      await session.fire("runtime_event", { kind: "session_init" });
      await session.pushAgentEvent(usage);
      await held.reached;

      const shutdown = mgr.stopAll();
      expect(mgr.stopAll()).toBe(shutdown);
      const settled = trackSettled(shutdown);
      await session.closed;
      await drainEventTasks();
      expect(settled()).toBe(false);
      expect(onTokenUsage).not.toHaveBeenCalled();
      expect(mgr.deliver("a1", { text: "new work" })).toBe(false);
      expect(() => mgr.register("new")).toThrow("shutting down");
      await expect(
        mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "reset" }),
      ).rejects.toThrow("shutting down");

      held.release();
      await shutdown;
      expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ agentId: "a1", usage: usage.usage }),
      );
      expect(session.stop).toHaveBeenCalledTimes(1);
      expect(session.send).not.toHaveBeenCalled();
    },
  );

  it("forwards context_usage only for non-superseded sessions, flags switchModel, and notifies boundary reset on idle account rollover", () => withFakeTimers(async () => {
    const clock = makeTestClock(0, 5);
    const first = b1Session([], "old-ctx", "t1", "old-ctx-inst");
    const second = b1Session([], "new-ctx", "t2", "new-ctx-inst");
    const sessions = [first, second];
    const onContextUsage = vi.fn();
    const boundaryResets: Array<{ agentId: string; sessionForgotten?: boolean; modelSwitched?: boolean }> = [];
    const { mgr } = managerFor(() => sessions.shift()!, {
      now: clock.now,
      tickIntervalMs: 5,
      resetStuckThresholdMs: 50,
      stoppingStuckThresholdMs: 50,
      onContextUsage,
      onSessionBoundaryReset: (agentId, opts) => {
        boundaryResets.push({
          agentId,
          ...(opts.sessionForgotten !== undefined ? { sessionForgotten: opts.sessionForgotten } : {}),
          ...(opts.modelSwitched !== undefined ? { modelSwitched: opts.modelSwitched } : {}),
        });
      },
    });
    mgr.start();
    mgr.deliver("a1", { id: "ctx-1", text: "first" });
    await first.fire("runtime_event", { kind: "session_init", sessionId: "sess-1" });
    await first.pushAgentEvent({ type: "context_usage", source: "codex.thread_token_usage", used: 42_000, limit: 272_000 });
    await drainEventTasks();
    expect(onContextUsage).toHaveBeenCalledExactlyOnceWith({
      agentId: "a1",
      backendId: B1_RUNTIME_CONFIG.runtime,
      used: 42_000,
      limit: 272_000,
    });

    // Supersede first session via switchModel so owner.superseded === true while still draining before force_exit
    await mgr.switchModel("a1", {
      runtimeConfig: { ...B1_RUNTIME_CONFIG, model: { kind: "named", name: "gpt-5.4-mini" } },
      launchId: "sw-1",
      rewakePrompt: "switched",
    });
    expect(boundaryResets).toContainEqual({ agentId: "a1", modelSwitched: true });

    // Late context_usage from superseded first session MUST be blocked by !sessionSuperseded at event handler
    await first.pushAgentEvent({ type: "context_usage", source: "codex.thread_token_usage", used: 99_999, limit: 272_000 });
    await drainEventTasks();
    expect(onContextUsage).toHaveBeenCalledTimes(1);

    await clock.advance(100);
    await clock.advance(200);

    await second.fire("runtime_event", { kind: "session_init", sessionId: "sess-1" });
    await second.pushAgentEvent({ type: "context_usage", source: "codex.thread_token_usage", used: 12_000, limit: 128_000 });
    await drainEventTasks();
    expect(onContextUsage).toHaveBeenLastCalledWith({
      agentId: "a1",
      backendId: B1_RUNTIME_CONFIG.runtime,
      used: 12_000,
      limit: 128_000,
    });
    await first.fire("exit", { reason: "requested", code: 0 });

    // Idle agent with only resumeSessions populated (no live session) still fires sessionForgotten on account rollover
    mgr.register("a-idle", { sessionId: "sess-idle", runtimeConfig: B1_RUNTIME_CONFIG });
    boundaryResets.length = 0;
    await mgr.rolloverBackendSessions([B1_RUNTIME_CONFIG.runtime as never]);
    expect(boundaryResets).toContainEqual({ agentId: "a-idle", sessionForgotten: true });
    await mgr.stopAll();
  }));

  it("waits for a late factory and closes its public stream without starting a prompt", async () => {
    const factory = makeDeferred<FakeSession>();
    const session = b1Session([]);
    const held = holdUsage(session);
    const stop = session.stop.bind(session);
    session.stop = vi.fn(async (input) => {
      await session.pushAgentEvent(usage);
      return stop(input);
    });
    const { mgr, onTokenUsage } = managerFor(() => factory.promise);
    mgr.deliver("a1", { text: "queued before shutdown" });
    const shutdown = mgr.stopAll();
    const settled = trackSettled(shutdown);
    await drainEventTasks();
    expect(settled()).toBe(false);
    factory.resolve(session);
    await held.reached;
    await session.closed;
    expect(session.start).not.toHaveBeenCalled();
    expect(settled()).toBe(false);
    held.release();
    await shutdown;
    expect(onTokenUsage).toHaveBeenCalledOnce();
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("does not execute queued business from terminal events during shutdown", async () => {
    const session = b1Session([]);
    const held = holdUsage(session);
    const factory = vi.fn(() => session);
    const { mgr, onTokenUsage } = managerFor(factory);
    mgr.deliver("a1", { id: "first", text: "first" });
    await session.pushAgentEvent(usage);
    await held.reached;
    mgr.enqueueRewake("a1", { id: "queued", text: "queued work" });
    await completeTurn(session, { commandIds: ["first"], backendSessionId: "test-session" });
    await session.pushAgentEvent(usage);
    const shutdown = mgr.stopAll();
    await session.closed;
    held.release();
    await shutdown;
    expect(onTokenUsage).toHaveBeenCalledTimes(2);
    expect(factory).toHaveBeenCalledOnce();
    expect(session.start).toHaveBeenCalledOnce();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("joins a retired owner while its late closure leaves the replacement intact", () => withFakeTimers(async () => {
    const clock = makeTestClock(0, 5);
    const first = b1Session([], "old", "old-turn", "old-instance");
    const second = b1Session([], "new", "new-turn", "new-instance");
    const held = holdUsage(first);
    const sessions = [first, second];
    const factory = vi.fn(() => sessions.shift()!);
    const { mgr, onTokenUsage } = managerFor(factory, {
      now: clock.now,
      tickIntervalMs: 5,
      resetStuckThresholdMs: 50,
      stoppingStuckThresholdMs: 50,
    });
    mgr.start();
    mgr.deliver("a1", { id: "first", text: "first" });
    await first.fire("runtime_event", { kind: "session_init", sessionId: "old-backend" });
    await first.pushAgentEvent(usage);
    await held.reached;
    await mgr.switchModel("a1", {
      runtimeConfig: B1_RUNTIME_CONFIG,
      launchId: "replacement",
      rewakePrompt: "new work",
    });
    await clock.advance(100);
    await clock.advance(200);
    expect(factory).toHaveBeenCalledTimes(2);
    await second.fire("runtime_event", { kind: "session_init", sessionId: "new-backend" });
    await second.pushAgentEvent(usage);
    expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage: usage.usage }));
    await first.fire("exit", { reason: "requested" });
    held.release();
    await drainEventTasks();
    expect(mgr.snapshot().agents.a1.execution.sessionInstanceId).toBe("new-instance");
    expect(mgr.liveSessionReports()[0]?.sessionId).toBe("new-backend");
    expect(mgr.runningAgentCount()).toBe(1);
    expect(onTokenUsage).toHaveBeenCalledOnce();
    await mgr.stopAll();
  }));

  it("does not rearm handshake work when a pre-stop start receipt resolves during drainage", () => withFakeTimers(async () => {
    const session = fakeSession();
    const held = holdUsage(session);
    const { mgr } = managerFor(() => session);
    mgr.deliver("a1", { text: "first" });
    await session.pushAgentEvent(usage);
    await held.reached;
    const shutdown = mgr.stopAll();
    await session.closed;
    session.startResolver!();
    await drainEventTasks();
    expect(vi.getTimerCount()).toBe(0);
    held.release();
    await shutdown;
  }));

  it("a late old factory rejection cannot exit or audit the replacement owner", () => withFakeTimers(async () => {
    const clock = makeTestClock(0, 5);
    const old = makeDeferred<FakeSession>();
    const replacement = b1Session([], "replacement", "new-turn", "new-instance");
    const factory = vi.fn<SessionFactory>().mockReturnValueOnce(old.promise).mockReturnValue(replacement);
    const { mgr, onRuntimeSpawnFailed } = managerFor(factory, {
      now: clock.now,
      tickIntervalMs: 5,
      resetStuckThresholdMs: 50,
      stoppingStuckThresholdMs: 50,
    });
    mgr.start();
    mgr.deliver("a1", { text: "old factory" });
    await mgr.switchModel("a1", {
      runtimeConfig: B1_RUNTIME_CONFIG,
      launchId: "replacement",
      rewakePrompt: "new work",
    });
    await clock.advance(100);
    await clock.advance(200);
    expect(factory).toHaveBeenCalledTimes(2);
    await replacement.fire("runtime_event", { kind: "session_init", sessionId: "new-backend" });
    const before = mgr.snapshot().agents.a1;
    old.reject(Object.assign(new Error("old factory rejected"), { code: "old_factory_failed" }));
    await drainEventTasks();
    expect(mgr.snapshot().agents.a1).toEqual(before);
    expect(mgr.liveSessionReports()[0]?.sessionId).toBe("new-backend");
    expect(onRuntimeSpawnFailed).not.toHaveBeenCalledWith("codex", "old_factory_failed");
    await expect(mgr.stopAll()).rejects.toThrow("Agent shutdown did not complete cleanly");
  }));

  it("rejects mismatched instances in the public consumer before session or usage side effects", async () => {
    const session = b1Session([], "current", "test-turn", "current-instance");
    const events = session.events;
    setSessionProp(session, "events", {
      maxBufferedBytes: events.maxBufferedBytes,
      async *[Symbol.asyncIterator]() {
        for await (const event of events) {
          const hostile = (event.type === "session_started" && event.backendSessionId === "stale-backend")
            || (event.type === "token_usage" && event.source === "stale-usage");
          yield hostile ? { ...event, sessionInstanceId: "wrong-instance" } : event;
        }
      },
    });
    const setSession = vi.fn((..._args: unknown[]) => true);
    const onAgentSession = vi.fn();
    const onRuntimeSessionEstablished = vi.fn();
    const { mgr, onTokenUsage } = managerFor(() => session, {
      timeline: timelineStub({ setSession, forgetSession: () => true }),
      onAgentSession,
      onRuntimeSessionEstablished,
    });
    mgr.deliver("a1", { text: "first" });
    await session.pushAgentEvent({ type: "session_started", backendSessionId: "stale-backend" });
    await session.pushAgentEvent({ ...usage, source: "stale-usage" });
    await drainEventTasks();
    expect(setSession).not.toHaveBeenCalled();
    expect(onAgentSession).not.toHaveBeenCalled();
    expect(onRuntimeSessionEstablished).not.toHaveBeenCalled();
    expect(onTokenUsage).not.toHaveBeenCalled();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "current-backend" });
    await session.pushAgentEvent(usage);
    await drainEventTasks();
    expect(setSession).toHaveBeenCalledExactlyOnceWith("a1", "current-backend", "current-instance");
    expect(onRuntimeSessionEstablished).toHaveBeenCalledOnce();
    expect(mgr.liveSessionReports()[0]?.sessionId).toBe("current-backend");
    expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage: usage.usage }));
    await mgr.stopAll();
  });

  it("rejects public events from a still-draining old owner after replacement attachment", async () => {
    const old = b1Session([], "old", "old-turn", "old-instance");
    const replacement = b1Session([], "new", "new-turn", "new-instance");
    const held = holdUsage(old);
    const closed = makeDeferred<AgentSessionResult>();
    setSessionProp(old, "closed", closed.promise);
    const sessions = [old, replacement];
    const setSession = vi.fn((..._args: unknown[]) => true);
    const onAgentSession = vi.fn();
    const { mgr, onTokenUsage } = managerFor(() => sessions.shift()!, {
      timeline: timelineStub({ setSession, forgetSession: () => true }),
      onAgentSession,
    });
    mgr.deliver("a1", { text: "first" });
    await old.fire("runtime_event", { kind: "session_init", sessionId: "old-backend" });
    await old.pushAgentEvent(usage);
    await held.reached;
    mgr.enqueueRewake("a1", { id: "replacement-command", text: "replacement work" });
    closed.reject(new Error("old public closed rejected"));
    await drainEventTasks();
    await replacement.fire("runtime_event", { kind: "session_init", sessionId: "new-backend" });
    const before = mgr.snapshot().agents.a1;
    held.release();
    await old.pushAgentEvent({ type: "session_started", backendSessionId: "late-old-backend" });
    await drainEventTasks();
    expect(setSession.mock.calls.map((call) => call[1])).toEqual(["old-backend", "new-backend"]);
    expect(onAgentSession.mock.calls.map(([info]) => info.sessionId)).toEqual(["old-backend", "new-backend"]);
    expect(onTokenUsage).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1).toEqual(before);
    expect(mgr.liveSessionReports()[0]?.sessionId).toBe("new-backend");
    await replacement.pushAgentEvent(usage);
    await drainEventTasks();
    expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage: usage.usage }));
    await expect(mgr.stopAll()).rejects.toThrow("Agent shutdown did not complete cleanly");
  });

  it("retains factory rejection as a failed shutdown", async () => {
    const factory = makeDeferred<FakeSession>();
    const { mgr } = managerFor(() => factory.promise);
    mgr.deliver("a1", { text: "first" });
    const shutdown = mgr.stopAll();
    const rejected = expect(shutdown).rejects.toThrow("Agent shutdown did not complete cleanly");
    factory.reject(new Error("factory rejected"));
    await rejected;
  });

  it.each(["event_stream", "closed", "stop", "cleanup", "timed_out", "forced"] as const)(
    "keeps %s failure while another owner consumes valid tail usage",
    async (failure) => {
      const failed = b1Session([], "failed", "failed-turn", "failed-instance");
      if (failure === "event_stream") {
        setSessionProp(failed, "events", {
          maxBufferedBytes: 4_194_304,
          [Symbol.asyncIterator]: async function* () {
            throw new Error("stream rejected");
          },
        });
      } else if (failure === "closed") {
        setSessionProp(failed, "closed", Promise.reject(new Error("closed rejected")));
      } else if (failure === "stop") {
        const stop = failed.stop.bind(failed);
        failed.stop = vi.fn(async (input) => {
          await stop(input);
          return {
            status: "failed" as const,
            requestId: "failed-stop",
            error: { category: "process" as const, code: "stop_failed", message: "stop failed", retryable: false },
          };
        });
      } else {
        const error = {
          category: "process" as const,
          code: "cleanup_failed",
          message: "cleanup failed",
          retryable: false,
        };
        const result: AgentSessionResult = failure === "forced"
          ? { outcome: "forced", requested: true, error, cleanup: { status: "released" } }
          : {
              outcome: "stopped",
              requested: true,
              exitCode: null,
              signal: null,
              cleanup: { status: failure === "timed_out" ? "timed_out" : "failed", error },
            };
        setSessionProp(failed, "closed", Promise.resolve(result));
      }
      const other = b1Session([], "other", "other-turn", "other-instance");
      const held = holdUsage(other);
      const { mgr, onTokenUsage } = managerFor(({ agentId }) => (agentId === "a1" ? failed : other));
      mgr.register("a2");
      mgr.deliver("a1", { text: "first" });
      mgr.deliver("a2", { text: "second" });
      await other.pushAgentEvent(usage);
      await held.reached;
      const shutdown = mgr.stopAll();
      const rejected = expect(shutdown).rejects.toThrow("Agent shutdown did not complete cleanly");
      const settled = trackSettled(shutdown);
      await other.closed;
      await drainEventTasks();
      expect(settled()).toBe(false);
      held.release();
      await rejected;
      expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ agentId: "a2", usage: usage.usage }),
      );
    },
  );
});

describe("B1 red gate — exact-once terminal matrix", () => {
  const b1Reset = (rewakePrompt: string, barrierType?: "nap") => ({
    runtimeConfig: B1_RUNTIME_CONFIG,
    launchId: "launch-b",
    rewakePrompt,
    ...(barrierType ? { barrierType } : {}),
  });
  const requestedCases: Array<{
    name: string;
    cause: string;
    run: (mgr: AgentProcessManager) => Promise<void>;
  }> = [
    { name: "requested stop", cause: "requested_stop", run: (mgr) => mgr.stop("a1") },
    { name: "shutdown", cause: "shutdown", run: (mgr) => mgr.stopAll() },
    { name: "reset", cause: "reset", run: (mgr) => mgr.resetSession("a1", b1Reset("reset")) },
    { name: "nap", cause: "nap", run: (mgr) => mgr.resetSession("a1", b1Reset("nap", "nap")) },
    { name: "model switch", cause: "model_switch", run: (mgr) => mgr.switchModel("a1", b1Reset("switch")) },
  ];

  for (const terminal of requestedCases) {
    it(`${terminal.name} aborts the active span once before the existing stop path`, async () => {
      const { mgr, rows, order } = makeB1Harness({ recordSpanOrder: "turn_abort" });
      mgr.deliver("a1", { seq: 1, text: "active" });
      await Promise.resolve();
      await terminal.run(mgr);

      const aborts = b1SpanRows(rows, "turn_abort");
      expect(aborts).toHaveLength(1);
      expect(aborts[0]!.abortCause).toBe(terminal.cause);
      const abortIndex = order.indexOf(`trace:turn_abort:${terminal.cause}`);
      const stopIndex = order.findIndex((entry) => entry.startsWith("s:stop:"));
      expect(abortIndex).toBeGreaterThan(-1);
      expect(stopIndex).toBeGreaterThan(-1);
      expect(abortIndex).toBeLessThan(stopIndex);
    });
  }

  it("resolves default stop() on failed receipt (no unhandledRejection) and rejects only with throwOnStopFailure", async () => {
    const failedReceipt = {
      status: "failed" as const,
      requestId: "stop-fail",
      error: { category: "process" as const, code: "stop_failed", message: "still alive", retryable: true },
    };
    const makeFailingStop = async () => {
      const { mgr, session } = b1Manager();
      session.stop = vi.fn(async () => failedReceipt);
      mgr.deliver("a1", { seq: 1, text: "active" });
      await Promise.resolve();
      return mgr;
    };
    const mgr1 = await makeFailingStop();
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      void mgr1.stop("a1");
      await drainEventTasks();
      expect(rejections).toEqual([]);
      expect(mgr1.hasLiveSession("a1")).toBe(false);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    const mgr2 = await makeFailingStop();
    await expect(mgr2.stop("a1", { throwOnStopFailure: true })).rejects.toThrow("Agent session stop failed");
    expect(mgr2.hasLiveSession("a1")).toBe(true);
  });

  it("shutdown joins a session cleanup that was already stopping", async () => {
    const cleanup = makeDeferred<AgentSessionResult>();
    const { mgr, session } = b1Manager();
    setSessionProp(session, "closed", cleanup.promise);
    session.stop = vi.fn(async () => ({ status: "already_stopping" as const, requestId: "cleanup-in-flight" }));
    mgr.deliver("a1", { seq: 1, text: "active Cursor turn" });
    await Promise.resolve();

    const shutdown = mgr.stopAll();
    const settled = trackSettled(shutdown);
    await drainEventTasks();

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(settled()).toBe(false);

    await session.fire("exit", { reason: "requested", code: 0 });
    cleanup.resolve({
      outcome: "stopped",
      requested: true,
      exitCode: null,
      signal: null,
      cleanup: { status: "released" },
    });
    await shutdown;
    expect(settled()).toBe(true);
  });

  it("physical exit aborts once and its duplicate late exit cannot close again", async () => {
    const { mgr, session, rows } = makeB1Harness();
    await b1DeliverInit(mgr, session);
    await session.fire("exit", { signal: "SIGKILL", reason: "runtime_exit" });
    await session.fire("exit", { signal: "SIGKILL", reason: "runtime_exit" });

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("physical_exit");
  });

  it("start synchronous throw aborts once and reports the public open failure", async () => {
    const { mgr, session, rows } = makeB1Harness();
    session.start = vi.fn(() => {
      throw new Error("unique-start-sync-secret");
    });

    expect(() => mgr.deliver("a1", { seq: 1, text: "active" })).not.toThrow();
    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("start_threw");
  });

  it("start promise rejection closes in the existing rejection branch exactly once", async () => {
    const { mgr, session, rows } = makeB1Harness();
    session.start = vi.fn(() => Promise.reject(new Error("unique-start-reject-secret")));
    mgr.deliver("a1", { seq: 1, text: "active" });
    await flushTick();

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("start_rejected");
  });

  it("a rejected start receipt reports the public reason and stops the session", async () => {
    const { mgr, session, onRuntimeSpawnFailed } = b1Manager();
    session.start = vi.fn(async () => makeRejectedReceipt("start_denied", {
      reason: "runtime_unavailable",
      message: "denied",
    }));
    mgr.deliver("a1", { seq: 1, text: "active" });
    await flushTick();

    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "start_denied");
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("drains messages queued during start and audits a rejected queued receipt", async () => {
    const session = fakeSession();
    session.send = vi.fn(async () => makeRejectedReceipt("queued_denied"));
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await flushTick();

    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("audits a queued send promise rejection without leaking it", async () => {
    const session = fakeSession();
    session.send = vi.fn(() => Promise.reject(new Error("queued send rejected")));
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await flushTick();

    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("stops a session whose asynchronous factory resolves after its spawn state was superseded", async () => {
    const created = makeDeferred<FakeSession>();
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessionFactory: () => created.promise });
    mgr.deliver("a1", { seq: 1, text: "first" });
    mgrInternal(mgr).activeSpawnState.delete("a1");
    created.resolve(session);
    await flushTick();

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(session.start).not.toHaveBeenCalled();
  });

  it.each([
    ["rejected receipt", () => Promise.resolve(makeRejectedReceipt("send_denied"))],
    ["rejected promise", () => Promise.reject(new Error("send rejected"))],
  ] as const)("%s from an extra input preserves the active turn", async (_name, send) => {
    const { mgr, session, rows } = makeB1Harness();
    await b1DeliverInit(mgr, session, { msg: { seq: 1, text: "first" } });
    session.send = vi.fn(send);
    mgr.deliver("a1", { seq: 2, text: "second" });
    await flushTick();

    expect(session.send).toHaveBeenCalledTimes(1);
    expect(b1SpanRows(rows, "turn_abort").filter((row) => row.abortCause === "send_threw")).toHaveLength(0);
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    expect(session.stop).not.toHaveBeenCalled();
    await mgr.stopAll();
  });

  it("reports an event-stream rejection and a closed-promise rejection", async () => {
    const eventFailure = b1Session([]);
    setSessionProp(eventFailure, "events", {
      maxBufferedBytes: 4_194_304,
      [Symbol.asyncIterator]() {
        return { next: () => Promise.reject(new Error("event stream rejected")) };
      },
    });
    const { mgr: eventMgr, onRuntimeSpawnFailed: eventFailureReported } = b1Manager({ sessions: [eventFailure] });
    eventMgr.deliver("a1", { seq: 1, text: "event failure" });
    await flushTick();
    expect(eventFailureReported).toHaveBeenCalledWith("codex", "event_stream_failed");

    const closeFailure = b1Session([]);
    setSessionProp(closeFailure, "closed", Promise.reject(new Error("closed rejected")));
    const { mgr: closeMgr, onRuntimeSpawnFailed: closeFailureReported } = b1Manager({ sessions: [closeFailure] });
    closeMgr.deliver("a1", { seq: 1, text: "close failure" });
    await flushTick();
    expect(closeFailureReported).toHaveBeenCalledWith("codex", "session_closed_rejected");
  });

  it("maps only turn activity into runtime signals and excludes telemetry/diagnostics", async () => {
    const { mgr, rows } = makeB1Harness();
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    const baselineSignals = rows.filter((row) => row.event === "runtime_signal").length;
    let sequence = 100;
    const publish = (event: Record<string, unknown>) => emitInternalEvent(mgr, event, { sequence: ++sequence });
    publish({ type: "tool_started", turnId: "test-turn", name: "Read", input: {} });
    publish({ type: "tool_finished", turnId: "test-turn", name: "Read" });
    publish({ type: "diagnostic", severity: "warning", source: "codex", message: "warning" });
    publish({ type: "token_usage", turnId: "test-turn", source: "codex", usage: {}, details: {} });
    publish({ type: "rate_limits", turnId: "test-turn", source: "codex", details: {} });
    publish({ type: "work_heartbeat", turnId: "test-turn" });
    publish({ type: "assistant_reasoning_completed", turnId: "test-turn", text: "reasoning", truncated: false });
    publish({ type: "assistant_message_completed", turnId: "test-turn", text: "answer", truncated: false });
    publish({ type: "command_queued", commandId: "queued", reason: "runtime_busy" });
    publish({ type: "command_accepted", commandId: "accepted", turnId: "test-turn", delivery: "steer" });
    publish(makeCommandFailed("failed", "failed", { retryable: true }));
    publish({ type: "turn_started", turnId: "test-turn", commandIds: ["accepted"] });

    expect(rows.filter((row) => row.event === "runtime_signal")).toHaveLength(baselineSignals + 6);
  });

  it("keeps tail telemetry observational while turn-correlated work can recover a false terminal", async () => {
    const { mgr } = b1Manager({ sessions: [b1Session([], "s", "root-turn")] });
    mgr.deliver("a1", { id: "root-command", seq: 1, text: "active" });
    await Promise.resolve();
    let sequence = 200;
    const publish = (event: Record<string, unknown>) => emitInternalEvent(mgr, event, { sequence: ++sequence });

    publish({ type: "turn_started", turnId: "root-turn", commandIds: ["root-command"] });
    publish({
      type: "turn_completed",
      turnId: "root-turn",
      commandIds: ["root-command"],
      result: { outcome: "success", backendSessionId: "s1" },
    });
    const idleSince = mgr.snapshot().agents.a1.idleSince;
    expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: false, turnId: "root-turn" });

    publish({ type: "diagnostic", turnId: "root-turn", severity: "warning", source: "codex", message: "tail" });
    publish({ type: "token_usage", turnId: "root-turn", source: "codex", usage: {}, details: {} });
    publish({ type: "rate_limits", source: "codex", details: {} });
    expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: false, idleSince });

    publish({ type: "internal_progress", turnId: "root-turn", source: "codex", itemType: "root-work" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: true, turnId: "root-turn", idleSince: null });
  });

  it("requeues a later asynchronous command_failed exactly once by delivery id", async () => {
    const { mgr, session } = b1Manager();
    await b1DeliverInit(mgr, session, { msg: { id: "first", seq: 1, text: "first" } });
    makeQueuedSend(session, "unsafe_boundary");
    mgr.deliver("a1", { id: "later", seq: 2, text: "later" });
    await Promise.resolve();

    const failed = makeCommandFailed("later", "delivery_failed", {
      scope: "turn",
      turnId: "test-turn",
      retryable: true,
    });
    emitInternalEvent(mgr, failed, { sequence: 300 });
    emitInternalEvent(mgr, failed, { sequence: 301 });

    expect(mgr.snapshot().agents.a1.inbox).toEqual([{
      id: "later",
      seq: 2,
      text: "later",
      preparedInput: { id: "later", kind: "user", text: "later", sequence: 2 },
    }]);
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("does not expire a driver-acknowledged queued admission while the active root keeps making progress", () => withFakeTimers(async () => {
    let now = 0;
    const session = b1Session([], "codex", "root-turn");
    const { mgr, rows } = makeB1Harness({
      sessions: [session],
      driver: fakeDriver("codex"),
      now: () => now,
      tickIntervalMs: 5,
      staleThresholdMs: 50,
    });
    mgr.start();
    await b1DeliverInit(mgr, session, { msg: { id: "root", seq: 1, text: "root" }, sessionId: false });
    await Promise.resolve();

    makeQueuedSend(session, "runtime_busy", { emitEvent: true });

    now = 10;
    mgr.deliver("a1", { id: "next", seq: 2, text: "next" });
    await Promise.resolve();
    await Promise.resolve();
    expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);

    now = 55;
    await session.pushAgentEvent({ type: "internal_progress", turnId: "root-turn", source: "codex" });
    now = 70;
    await vi.advanceTimersByTimeAsync(10);

    expect(mgr.snapshot().agents.a1.status).toBe("running");
    expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(hasEffectRow(rows, "expire_admission")).toBe(false);

    await mgr.stopAll();
  }));

  it("does not terminate a long tool wait hidden by a next-turn queue, but resumes ordinary stall detection", () => withFakeTimers(async () => {
    let now = 0;
    let deliveryPhase: "working" | "tool_wait" | "next_turn_queued" = "working";
    const session = withDiagnosticsSnapshot(b1Session([], "codex", "root-turn"), {
      deliveryPhase: () => deliveryPhase,
      metrics: { resumeOutcome: "fresh" },
    });
    const { mgr, rows } = makeB1Harness({
      sessions: [session],
      driver: fakeDriver("codex"),
      now: () => now,
      tickIntervalMs: 5,
      staleThresholdMs: 50,
    });
    mgr.start();
    await b1DeliverInit(mgr, session, { msg: { id: "root", seq: 1, text: "run a long command" }, sessionId: false });
    await Promise.resolve();
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", turnActive: true });

    await session.pushAgentEvent({
      type: "tool_started",
      turnId: "root-turn",
      callId: "long-call",
      name: "Shell",
      input: { command: "long-running" },
    });
    deliveryPhase = "tool_wait";
    makeQueuedSend(session, "runtime_busy", {
      emitEvent: true,
      onQueue: () => {
        deliveryPhase = "next_turn_queued";
      },
    });
    now = 10;
    mgr.deliver("a1", { id: "next", seq: 2, text: "handle this next" });
    await Promise.resolve();
    await Promise.resolve();
    expect(mgr.snapshot().agents.a1.pendingAdmissions).toMatchObject([
      { commandId: "next", driverAcknowledged: true },
    ]);

    now = 60;
    await vi.advanceTimersByTimeAsync(10);
    expect(mgr.snapshot().agents.a1.status).toBe("running");
    expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(hasEffectRow(rows, "terminate_stalled", (row) => row.deliveryPhase === "next_turn_queued")).toBe(false);

    now = 65;
    await session.pushAgentEvent({
      type: "tool_finished",
      turnId: "root-turn",
      callId: "long-call",
      name: "Shell",
    });
    deliveryPhase = "working";
    now = 120;
    await vi.advanceTimersByTimeAsync(10);
    expect(mgr.snapshot().agents.a1.status).toBe("stopping");
    expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    expect(rows.filter((row) => hasEffectRow([row], "terminate_stalled"))).toHaveLength(1);

    await mgr.stopAll();
  }));

  for (const mode of ["idle", "busy"] as const) {
    it(`${mode} send synchronous throw follows root ownership without another send`, async () => {
      const error = new Error(`unique-send-${mode}-secret`);
      const { mgr, session, rows } = makeB1Harness();
      await b1DeliverInit(mgr, session, { msg: { seq: 1, text: "first" }, turnEnd: mode === "idle" });
      session.send = vi.fn(() => {
        throw error;
      });

      if (mode === "idle") expect(() => mgr.deliver("a1", { seq: 2, text: "throw" })).toThrow(error);
      else expect(() => mgr.deliver("a1", { seq: 2, text: "throw" })).not.toThrow();
      expect(session.send).toHaveBeenCalledTimes(1);
      const aborts = b1SpanRows(rows, "turn_abort");
      expect(aborts.filter((row) => row.abortCause === "send_threw")).toHaveLength(mode === "idle" ? 1 : 0);
      if (mode === "busy") expect(session.stop).not.toHaveBeenCalled();
      await mgr.stopAll();
    });
  }

  it("handshake timeout aborts once before the session's terminal close", () => withFakeTimers(async () => {
    const { mgr, session, rows } = makeB1Harness({ handshakeTimeoutMs: 100 });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(101);
    await session.fire("exit", { reason: "requested" });

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("handshake_timeout");
    const exit = rows.find((row) => row.recordKind === "fsm" && row.event === "exit");
    expect(exit!.traceTurnId).toBeUndefined();
  }));

  it("terminate_stalled then force_exit emits one abort total", () => withFakeTimers(async () => {
    let now = 0;
    const { mgr, session, rows } = makeB1Harness({
      driver: fakeDriver("codex"),
      now: () => now,
      tickIntervalMs: 5,
      staleThresholdMs: 50,
      stoppingStuckThresholdMs: 50,
    });
    session.stop = vi.fn();
    mgr.start();
    await b1DeliverInit(mgr, session);
    now = 100;
    await vi.advanceTimersByTimeAsync(10);
    now = 200;
    await vi.advanceTimersByTimeAsync(60);

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("terminate_stalled");
    expect(hasEffectRow(rows, "force_exit")).toBe(true);
  }));
});

describe("B1 red gate — stale owner isolation", () => {
  it("old launch callbacks and a late deferred start rejection never borrow or close the replacement span", async () => {
    const first = fakeSession();
    const second = b1Session([], "b");
    const { mgr, rows } = makeB1Harness({ sessions: [first, second], launchId: "launch-a" });
    mgr.deliver("a1", { seq: 1, text: "first" });
    await mgr.resetSession("a1", {
      runtimeConfig: B1_RUNTIME_CONFIG,
      launchId: "launch-b",
      rewakePrompt: "reborn",
    });
    await first.fire("exit", { signal: "SIGTERM", reason: "requested" });
    await Promise.resolve();

    const begins = b1SpanRows(rows, "turn_begin");
    expect(begins).toHaveLength(2);
    const replacementId = begins[1]!.traceTurnId;
    rows.length = 0;
    await first.fire("runtime_event", { kind: "text", text: "late old output" });
    await first.fire("runtime_event", { kind: "turn_end" });
    first.startRejector!(new Error("HOSTILE_LATE_START_REJECTION_19cf"));
    await flushTick();
    const staleRows = [...rows];
    expect(staleRows.every((row) => row.traceTurnId !== replacementId), JSON.stringify(staleRows)).toBe(true);
    const closesForReplacement = () =>
      b1SpanRows(rows).filter(
        (row) => row.traceTurnId === replacementId && (row.event === "turn_end" || row.event === "turn_abort"),
      );
    expect(closesForReplacement()).toHaveLength(0);
    expect(JSON.stringify(rows)).not.toContain("HOSTILE_LATE_START_REJECTION_19cf");

    await second.fire("runtime_event", { kind: "turn_end" });
    expect(closesForReplacement()).toHaveLength(1);
  });
});

describe("AgentProcessManager — defensive owner fences", () => {
  it("drops stale and superseded public events before state mutation", () => {
    const logger = stubLogger();
    const { mgr } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    const internal = mgrInternal(mgr);
    const owner = internal.activeSpawnState.get("a1");
    owner.sessionInstanceId = "test-instance";
    emitInternalEvent(mgr, {
      type: "assistant_reasoning_completed",
      turnId: "turn",
      text: "stale",
      truncated: false,
    }, { sequence: 1, sessionInstanceId: "stale-instance", owner });
    owner.superseded = true;
    internal.state.agents.a1.execution.sessionInstanceId = "replacement-instance";
    emitInternalEvent(mgr, {
      type: "assistant_reasoning_completed",
      turnId: "turn",
      text: "superseded",
      truncated: false,
    }, { sequence: 2, sessionInstanceId: "test-instance", owner });
    expect(logger.calls.warn.map(([message]) => message)).toEqual([
      "ignored event from stale session epoch",
      "ignored event from superseded session owner",
    ]);
  });

  it.each(["resolve", "reject"] as const)("ignores a stale send promise %s", async (outcome) => {
    const { mgr, session } = b1Manager();
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    const pending = makeDeferred<DeliveryReceipt>();
    session.send = vi.fn(() => pending.promise);
    mgr.deliver("a1", { id: "later", seq: 2, text: "later" });
    mgrInternal(mgr).activeSpawnState.get("a1").torndown = true;
    if (outcome === "resolve") pending.resolve({ status: "rejected", reason: "closed" });
    else pending.reject(new Error("late rejection"));
    await Promise.resolve();
    await Promise.resolve();
    expect(session.stop).not.toHaveBeenCalled();
  });

  it("rejects a send with no attached session and expires owned admissions", async () => {
    const { mgr, session } = makeManager();
    const internal = mgrInternal(mgr);
    internal.applyEffect({
      type: "send",
      agentId: "a1",
      message: { id: "missing", seq: 1, text: "missing" },
      mode: "busy",
    });
    mgr.deliver("a1", { id: "first", seq: 2, text: "first" });
    session.stop = vi.fn(session.stop);
    const owner = internal.activeSpawnState.get("a1");
    owner.sessionInstanceId = "test-instance";
    owner.pendingDeliverySpans.set("expired", { sessionInstanceId: "test-instance", span: null });
    internal.applyEffect({
      type: "expire_admission",
      agentId: "a1",
      sessionInstanceId: "test-instance",
      commandIds: ["expired"],
    });
    expect(owner.pendingDeliverySpans.has("expired")).toBe(false);
    expect(owner.terminationSemantics).toBe("killed_stalled");
    expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
  });

  it("marks a previous spawn owner superseded before replacing it", () => {
    const { mgr } = b1Manager({ sessionFactory: () => new Promise<FakeSession>(() => {}) });
    const internal = mgrInternal(mgr);
    internal.doSpawn("a1", [{ id: "one", seq: 1, text: "one" }], null);
    const first = internal.activeSpawnState.get("a1");
    internal.doSpawn("a1", [{ id: "two", seq: 2, text: "two" }], null);
    expect(first.superseded).toBe(true);
  });

  it("abandons queued startup delivery when its owner is replaced before admission effects", async () => {
    const session = fakeSession();
    session.send = vi.fn(session.send);
    const { mgr } = b1Manager({ sessions: [session] });
    const internal = mgrInternal(mgr);
    const dispatch = internal.dispatch.bind(mgr);
    vi.spyOn(internal, "dispatch").mockImplementation((...args: unknown[]) => {
      const [event, owner] = args as [{ type: string }, object | undefined];
      if (event.type === "spawned") internal.activeSpawnState.delete("a1");
      return dispatch(event, owner);
    });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await flushTick();
    expect(session.send).not.toHaveBeenCalled();
  });

  it("abandons a queued receipt that settles after owner teardown", async () => {
    const session = fakeSession();
    session.stop = vi.fn(session.stop);
    const pending = makeDeferred<DeliveryReceipt>();
    session.send = vi.fn(() => pending.promise);
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.send).toHaveBeenCalledOnce();
    mgrInternal(mgr).activeSpawnState.get("a1").torndown = true;
    pending.resolve({ status: "accepted", delivery: "steer", commandId: "queued", turnId: "test-turn" });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.stop).not.toHaveBeenCalled();
  });

  it("audits an unexpected queued-delivery orchestration failure", async () => {
    const session = fakeSession();
    const { mgr } = b1Manager({ sessions: [session] });
    const internal = mgrInternal(mgr);
    const begin = internal.beginPendingDelivery.bind(mgr);
    let calls = 0;
    vi.spyOn(internal, "beginPendingDelivery").mockImplementation((...args: unknown[]) => {
      if (++calls === 2) throw new Error("queued orchestration failed");
      begin(...args);
    });
    const audit = vi.spyOn(internal, "emitErrorAudit");
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await flushTick();
    expect(audit).toHaveBeenCalledWith("a1", "runtime", "send_failed", "Error: queued orchestration failed");
  });
});

describe("B1 red gate — privacy normalization and coherent time", () => {
  it("drops hostile prompt/error detail, normalizes unknown spawn reason, and preserves the audit callback input", async () => {
    const { mgr, session, rows, onRuntimeSpawnFailed } = makeB1Harness();
    const prompt = "UNIQUE_PROMPT_SECRET_8f26";
    const hostileCode = "UNIQUE_RAW_REASON_SECRET_71ac";
    mgr.deliver("a1", { seq: 1, text: prompt });
    await session.fire("error", { code: hostileCode, message: "UNIQUE_DETAIL_SECRET_5d44" });
    await session.fire("exit");

    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain(prompt);
    expect(serialized).not.toContain(hostileCode);
    expect(serialized).not.toContain("UNIQUE_DETAIL_SECRET_5d44");
    expect(serialized).not.toContain("errorDetail");
    const exit = rows.find((row) => row.event === "exit");
    expect(exit!.spawnFailureReason).toBe("other");
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", hostileCode);
  });

  it("drops send/response/thinking/tool and gated-hold detail at every producer boundary", async () => {
    const { mgr, session, rows } = makeB1Harness({ driver: b1GatedDriver() });
    const secrets = {
      prompt: "HOSTILE_INITIAL_PROMPT_ea31",
      send: "HOSTILE_SEND_TEXT_581b",
      response: "HOSTILE_RESPONSE_TEXT_98ac",
      thinking: "HOSTILE_THINKING_TEXT_1d7f",
      tool: "HOSTILE_TOOL_PAYLOAD_6c23",
      recentEvent: "HOSTILE_RECENT_EVENT_47bd",
    };

    await b1DeliverInit(mgr, session, { msg: { seq: 1, text: secrets.prompt } });
    await session.fire("runtime_event", { kind: "text", text: secrets.response });
    await session.fire("runtime_event", { kind: "thinking", text: secrets.thinking });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Read",
      input: { file_path: secrets.tool, nested: { raw: secrets.tool } },
    });
    await session.fire("runtime_event", { kind: secrets.recentEvent, text: secrets.response });
    mgr.deliver("a1", { seq: 2, text: secrets.send });

    expect(hasEffectRow(rows, "gated_hold")).toBe(false);
    const serialized = JSON.stringify(rows);
    for (const secret of Object.values(secrets)) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("mid_turn_wake");
    expect(serialized).not.toContain("recentEvents");
  });

  it("normalizes unknown termination semantics without leaking the raw token", async () => {
    const { mgr, rows } = makeB1Harness();
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    mgrInternal(mgr).dispatch({
      type: "exit",
      agentId: "a1",
      terminationSemantics: "HOSTILE_TERMINATION_SEMANTIC_03cc",
    });

    const exit = rows.find((row) => row.recordKind === "fsm" && row.event === "exit");
    expect(exit).toBeTruthy();
    expect(exit!.terminationSemantics).toBe("other");
    expect(JSON.stringify(rows)).not.toContain("HOSTILE_TERMINATION_SEMANTIC_03cc");
  });

  it("derives every row timeIso from that row's single nowMs sample", async () => {
    let tick = 0;
    const { mgr, session, rows } = makeB1Harness({ now: () => Date.UTC(2026, 0, 1) + tick++ });
    await b1DeliverInit(mgr, session, { msg: { seq: 1, text: "time" }, turnEnd: true });

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.timeIso).toBe(new Date(row.nowMs as number).toISOString());
    }
  });
});

describe("Codex root event ownership — subagent completion isolation", () => {
  it("ignores multiple child completions while the parent keeps working past idle timeout, then hibernates after the true root completion", () => withFakeTimers(async () => {
    let now = 0;
    const adapter = createBuiltinAgentDriverRegistry().get("codex-cli").createAdapter() as unknown as {
      normalizeLine(line: string): readonly AdapterEvent[];
    };
    const { mgr, session } = makeManager({
      now: () => now,
      tickIntervalMs: 5,
      idleTimeoutMs: 50,
      staleThresholdMs: 1_000,
    });

    const publishNormalized = async (events: readonly AdapterEvent[]) => {
      for (const event of events) {
        if (event.attribution?.scope === "child" || event.attribution?.scope === "unknown") {
          await session.pushAgentEvent({ type: "activity", attribution: event.attribution, kind: event.kind });
        } else if (event.kind === "session_init") {
          await session.pushAgentEvent({ type: "session_started", backendSessionId: event.sessionId });
        } else if (event.kind === "assistant_reasoning_completed") {
          await session.pushAgentEvent({ type: "assistant_reasoning_completed", turnId: "test-turn", text: event.text, truncated: false });
        } else if (event.kind === "tool_call") {
          await session.pushAgentEvent({ type: "tool_started", turnId: "test-turn", name: event.name, input: event.input as never });
        } else if (event.kind === "tool_output") {
          await session.pushAgentEvent({ type: "tool_finished", turnId: "test-turn", name: event.name });
        } else if (event.kind === "turn_end") {
          await session.pushAgentEvent({
            type: "turn_completed",
            turnId: "test-turn",
            commandIds: ["root-command"],
            result: { outcome: "success", backendSessionId: event.sessionId ?? "root-thread" },
          });
        }
      }
    };
    const notify = (method: string, params: unknown) => JSON.stringify({ jsonrpc: "2.0", method, params });

    mgr.start();
    mgr.deliver("a1", { id: "root-command", text: "work" });
    session.startResolver?.();
    await Promise.resolve();
    await publishNormalized(adapter.normalizeLine(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { thread: { id: "root-thread" } } })));
    await publishNormalized(adapter.normalizeLine(notify("turn/started", {
      threadId: "root-thread",
      turn: { id: "root-turn", status: "inProgress" },
    })));

    for (let child = 1; child <= 3; child += 1) {
      const events = adapter.normalizeLine(notify("turn/completed", {
        threadId: `child-thread-${child}`,
        turn: { id: `child-turn-${child}`, status: "completed" },
      }));
      expect(events).toEqual([expect.objectContaining({ attribution: expect.objectContaining({ scope: "unknown", agentId: `child-thread-${child}` }) })]);
      await publishNormalized(events);
      now += 40;
      await publishNormalized(adapter.normalizeLine(notify(child % 2 === 0 ? "item/completed" : "item/started", {
        threadId: "root-thread",
        turnId: "root-turn",
        item: { type: "commandExecution" },
      })));
      await vi.advanceTimersByTimeAsync(40);
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", turnActive: true });
    }

    await publishNormalized(adapter.normalizeLine(notify("turn/completed", {
      threadId: "root-thread",
      turn: { id: "root-turn", status: "completed" },
    })));
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", turnActive: false });
    now += 60;
    await vi.advanceTimersByTimeAsync(60);
    expect(mgr.snapshot().agents.a1.status).toBe("stopping");
  }));
});


describe("local commit reset authority", () => {
  const config = { version: 1 as const, runtime: "codex" as const, model: { kind: "default" as const }, mode: { kind: "default" as const } };
  it.each([false, true])("invalidates coverage only after reset persistence succeeds (persisted=%s)", async (persisted) => {
    const order: string[] = [];
    const { mgr, session } = makeManager({
      timeline: timelineStub({ forgetSession: () => { order.push("persist"); return persisted; } }),
    });
    mgr.register("a1", { runtimeConfig: config, launchId: "launch" });
    mgr.deliver("a1", { id: "first", text: "review" });
    session.startResolver?.(); await Promise.resolve();
    const stop = vi.spyOn(session, "stop");
    const pending = mgr.prepareLocalReset("a1", "launch", () => { order.push("invalidate"); })();
    if (persisted) {
      await session.fire("exit", { reason: "requested", code: 0 });
      await pending;
      expect(order).toEqual(["persist", "invalidate"]);
    } else {
      await expect(pending).rejects.toThrow("could not be persisted");
      expect(order).toEqual(["persist"]);
      expect(stop).not.toHaveBeenCalled();
    }
    await mgr.stopAll();
  });

  it("rejects a foreign launch and a reset continuation after the session was replaced", async () => {
    const { mgr } = makeManager();
    mgr.register("a1", { runtimeConfig: config, launchId: "launch-A" });
    mgr.deliver("a1", { id: "first", text: "review" });
    expect(() => mgr.prepareLocalReset("a1", "foreign")).toThrow("no longer current");
    const reset = mgr.prepareLocalReset("a1", "launch-A");
    const spy = vi.spyOn(mgr, "resetSession").mockResolvedValue();
    mgr.markResetting("a1");
    await expect(reset()).rejects.toThrow("replaced");
    expect(spy).not.toHaveBeenCalled();
    await mgr.stopAll();
  });
  it("accepts the original process voucher after later wakes and resets without rewake", async () => {
    const { mgr, session } = makeManager();
    mgr.register("a1", { runtimeConfig: config, launchId: "launch" });
    mgr.deliver("a1", { id: "first", text: "review" });
    session.startResolver?.();
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "persisted" });
    mgr.register("a1", { runtimeConfig: config, launchId: "later-wake" });
    mgr.deliver("a1", { id: "second", text: "another message in the same process" });
    const spy = vi.spyOn(mgr, "resetSession").mockResolvedValue();
    const reset = mgr.prepareLocalReset("a1", "launch");
    expect(spy).not.toHaveBeenCalled();
    await reset();
    expect(spy).toHaveBeenCalledWith("a1", { runtimeConfig: config, launchId: expect.any(String) });
    await mgr.stopAll();
  });
});

describe("native background session activity", () => {
  it("protects a completed root from idle stop and publishes complete session replies through the existing audit hook", async () => {
    const audit = vi.fn();
    const { mgr, session } = makeManager({ tickIntervalMs: 5, idleTimeoutMs: 20, onBotAuditEvent: audit });
    const stop = vi.spyOn(session, "stop");
    mgr.start();
    try {
      mgr.deliver("a1", { id: "first", text: "first" });
      session.startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      await session.pushAgentEvent({ type: "session_activity", observation: { status: "running", source: "native" } });
      await session.fire("runtime_event", { kind: "turn_end" });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(mgr.agentActivity("a1")).toBe("running");
      expect(mgr.snapshot().agents.a1.turnActive).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      await session.pushAgentEvent({ type: "activity", attribution: { scope: "session" }, kind: "assistant_message_completed", text: "COMPLETE_REPLY\nSECOND_LINE", truncated: false });
      expect(audit.mock.calls.filter(([, event]) => event.kind === "text").map(([, event]) => event.payload.text)).toEqual(["COMPLETE_REPLY\nSECOND_LINE"]);
      await session.pushAgentEvent({ type: "session_activity", observation: { status: "unknown", source: "native" } });
      expect(mgr.agentActivity("a1")).toBe("idle");
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(stop).not.toHaveBeenCalled();
      await session.pushAgentEvent({ type: "session_activity", observation: { status: "idle", source: "native" } });
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    } finally { await mgr.stopAll(); }
  });
});

describe("JIT pre-delivery unread preparation", () => {
  const runtimeConfig = defaultRuntimeCfg();
  const namedCfg = (rev: number, model: string, extra: Partial<RuntimeConfig> = {}): RuntimeConfig =>
    defaultRuntimeCfg({ model: { kind: "named", name: model }, runtimeConfigRevision: rev, ...extra });

  const makeDeliverPrep = (text: string, extra: Record<string, unknown> = {}) =>
    vi.fn(async () => ({ kind: "deliver" as const, text, includeWakeFooter: false, ...extra }));

  function makeCountingUnreadPrep(prefix = "inline batch") {
    let pullCount = 0;
    const acceptedBeacons: string[] = [];
    const returnedCalls: Array<{ beacon: string; retryable: boolean }> = [];
    const prepareUnreadDelivery = vi.fn(async () => {
      const beacon = `b${++pullCount}`;
      return {
        kind: "deliver" as const,
        text: `${prefix} ${beacon}`,
        includeWakeFooter: false,
        onAccepted: () => {
          acceptedBeacons.push(beacon);
        },
        onReturned: (retryable: boolean) => {
          returnedCalls.push({ beacon, retryable });
        },
      };
    });
    return { prepareUnreadDelivery, acceptedBeacons, returnedCalls };
  }

  function makeJitManager(opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
    launchId: string;
    onSession?: (s: FakeSession, hooks: Parameters<SessionFactory>[0]) => void;
  }) {
    const { launchId, onSession, ...managerOpts } = opts;
    let capturedSession!: FakeSession;
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: (hooks) => {
        const s = fakeSession();
        onSession?.(s, hooks);
        capturedSession = s;
        return s;
      },
      ...managerOpts,
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId });
    return { mgr, getSession: () => capturedSession };
  }

  async function bootPersistent(opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
    agentId?: string;
    launchId?: string;
    sessionId?: string;
    runtimeConfig?: RuntimeConfig;
    session?: ReturnType<typeof b1Session>;
    deliverMsg?: Record<string, unknown>;
    init?: boolean;
    turnEnd?: boolean;
  } = {}) {
    const {
      agentId = "a1", launchId, sessionId, runtimeConfig: rc, session: provided, deliverMsg, init, turnEnd,
      ...managerOpts
    } = opts;
    const session = provided ?? b1Session([], "codex");
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: () => session,
      ...managerOpts,
    });
    mgr.register(agentId, { launchId: launchId ?? `l_${agentId}`, ...(rc ? { runtimeConfig: rc } : {}) });
    mgr.deliver(agentId, (deliverMsg ?? { id: `m_${agentId}`, seq: 1, text: "root" }) as never);
    await vi.waitFor(() => expect(mgr.snapshot().agents[agentId]?.status).toBe("running"));
    if (init) await session.fire("runtime_event", { kind: "session_init", sessionId: sessionId ?? `s_${agentId}` });
    if (turnEnd) await session.fire("runtime_event", { kind: "turn_end", sessionId: sessionId ?? `s_${agentId}` });
    return { mgr, session };
  }

  const pushSessionActivity = (session: FakeSession, status: "running" | "idle" | "unknown") =>
    session.pushAgentEvent({ type: "session_activity", observation: { status, source: "native" } });

  async function bootBatchPrep(opts: {
    agentId: string;
    launchId: string;
    sessionId: string;
    prepareUnreadDelivery: ConstructorParameters<typeof AgentProcessManager>[0]["prepareUnreadDelivery"];
    onUnreadDropped?: ConstructorParameters<typeof AgentProcessManager>[0]["onUnreadDropped"];
  }) {
    const session = b1Session([], "codex");
    let prepareBatch!: (
      batch: Array<{ id: string; kind: "user"; text: string }>,
    ) => Promise<Array<{ id: string; kind: "user"; text: string }>>;
    const { mgr } = await bootPersistent({
      agentId: opts.agentId,
      launchId: opts.launchId,
      sessionId: opts.sessionId,
      session,
      init: true,
      sessionSupportsBatchPreparation: true,
      prepareUnreadDelivery: opts.prepareUnreadDelivery,
      ...(opts.onUnreadDropped ? { onUnreadDropped: opts.onUnreadDropped } : {}),
      sessionFactory: (hooks) => {
        prepareBatch = hooks.prepareDeliveryBatch as unknown as typeof prepareBatch;
        return session;
      },
    });
    makeQueuedSend(session, "unsafe_boundary");
    return { mgr, session, prepareBatch: () => prepareBatch };
  }

  const deliverUnread = (
    mgr: AgentProcessManager,
    agentId: string,
    id: string,
    seq: number,
    unreadLaunchId?: string,
    text = "You have unread messages.",
  ) => mgr.deliver(agentId, {
    id,
    seq,
    text,
    includeWakeFooter: true,
    ...(unreadLaunchId ? { unreadLaunchId } : {}),
  });

  function startFailManager(opts: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> & {
    agentId: string;
    launchId: string;
    msg: Record<string, unknown>;
    mode: "throw" | "reject";
    error: Error;
  }) {
    const { agentId, launchId, msg, mode, error, ...managerOpts } = opts;
    const session = b1Session([], "codex");
    const stopSpy = vi.spyOn(session, "stop");
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: () => Object.assign({}, session, {
        start: () => {
          if (mode === "throw") throw error;
          return Promise.reject(error);
        },
      }),
      ...managerOpts,
    });
    mgr.register(agentId, { launchId });
    mgr.deliver(agentId, msg as never);
    return { mgr, session, stopSpy };
  }

  it("runs prepareUnreadDelivery once right before cold delivery and triggers onAccepted + timeline on acceptance", async () => {
    const startInputs: Array<{ id: string; text: string }> = [];
    const onAccepted = vi.fn();
    const beginTurn = vi.fn();
    const recordInboxPull = vi.fn();
    const abortTurn = vi.fn();
    const inlinedMessages = [
      {
        seq: "#12",
        channel: "/demo#1234/general",
        sender: "@alice#0001",
        content: { text: "hello jit" },
        time: "2026-12-01T10:00:00Z",
      },
    ];
    const prepareUnreadDelivery = makeDeliverPrep(
      "You have 1 new Alook message(s) below. They are already delivered; do not run `alook inbox pull`.\n\n"
      + JSON.stringify(inlinedMessages[0]),
      { inlinedMessages, onAccepted },
    );
    const { mgr, getSession } = makeJitManager({
      launchId: "launch-jit-1",
      onSession: (s) => {
        const origStart = s.start.bind(s);
        s.start = (msg) => {
          startInputs.push({ id: msg.id, text: msg.text });
          return origStart(msg);
        };
      },
      timeline: timelineStub({ beginTurn, recordInboxPull, abortTurn }),
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(startInputs).toHaveLength(1));
      expect(prepareUnreadDelivery).toHaveBeenCalledTimes(1);
      expect(startInputs[0]!.text).toContain("hello jit");
      expect(startInputs[0]!.text).not.toContain("Use `alook inbox pull`");
      expect(onAccepted).not.toHaveBeenCalled();

      getSession().startResolver?.();
      await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(recordInboxPull).toHaveBeenCalledTimes(1));
      expect(recordInboxPull).toHaveBeenCalledWith(
        "a1",
        { barrierGeneration: 0, rootTurnId: "test-turn", sessionInstanceId: "test-instance" },
        inlinedMessages,
      );
      expect(beginTurn).toHaveBeenCalledTimes(1);
      expect(abortTurn).not.toHaveBeenCalled();

      const sentWhileBusy: string[] = [];
      const origSend = getSession().send.bind(getSession());
      getSession().send = async (msg) => {
        sentWhileBusy.push(msg.text);
        return origSend(msg);
      };
      mgr.deliver("a1", { id: "wake-busy-steer", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(sentWhileBusy).toHaveLength(1));
      expect(prepareUnreadDelivery).toHaveBeenCalledTimes(2);
      expect(onAccepted).toHaveBeenCalledTimes(2);
      expect(sentWhileBusy[0]).toContain("hello jit");
      expect(sentWhileBusy[0]).not.toContain("Use `alook inbox pull` to read your messages.");
    } finally {
      await mgr.stopAll();
    }
  });

  it("delegates retryable command_returned on pre-pulled unread steer to onReturned(true) without re-queuing into agent.inbox", async () => {
    const { prepareUnreadDelivery, acceptedBeacons, returnedCalls } = makeCountingUnreadPrep();
    const sentInputs: AgentMessage[] = [];
    const { mgr, getSession } = makeJitManager({
      launchId: "launch-returned-unread",
      onSession: (s) => {
        const origSend = s.send.bind(s);
        s.send = async (msg) => {
          sentInputs.push(msg);
          if (sentInputs.length === 1) {
            await s.pushAgentEvent(makeReturnedEvent(msg, { reason: "turn_closing" }));
            return { status: "queued" as const, reason: "unsafe_boundary" as const, commandId: msg.id };
          }
          return origSend(msg);
        };
      },
      timeline: timelineStub(),
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(getSession()?.startResolver).toBeDefined());
      getSession().startResolver?.();
      await vi.waitFor(() => expect(acceptedBeacons).toEqual(["b1"]));

      mgr.deliver("a1", { id: "wake-2", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(sentInputs).toHaveLength(1));
      expect(sentInputs[0]!.text).toContain("inline batch b2");
      expect(returnedCalls).toEqual([{ beacon: "b2", retryable: true }]);
      expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);

      await getSession().fire("runtime_event", { kind: "turn_end" });
      await sleep(20);
      expect(sentInputs).toHaveLength(1);
      expect(acceptedBeacons).toEqual(["b1"]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("rolls back beacon via onReturned(true) and never re-queues old commandId when command_accepted is followed by retryable command_returned", async () => {
    const { prepareUnreadDelivery, acceptedBeacons, returnedCalls: rolledBackBeacons } = makeCountingUnreadPrep();
    let capturedPrepareBatch:
      | ((batch: readonly AgentMessage[]) => Promise<readonly AgentMessage[]>)
      | undefined;
    const queued: AgentMessage[] = [];
    const { mgr, getSession } = makeJitManager({
      launchId: "launch-coalesced-returned",
      onSession: (s, { prepareDeliveryBatch }) => {
        capturedPrepareBatch = prepareDeliveryBatch;
        const origStart = s.start.bind(s);
        s.start = async (msg) => {
          const prepared = capturedPrepareBatch ? [...await capturedPrepareBatch([msg])] : [msg];
          return origStart(prepared[0]!);
        };
        makeQueuedSend(s, "unsafe_boundary", {
          onQueue: (msg) => {
            queued.push(msg);
          },
        });
      },
      sessionSupportsBatchPreparation: true,
      timeline: timelineStub(),
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "wake 1", includeWakeFooter: true });
      await vi.waitFor(() => expect(getSession()?.startResolver).toBeDefined());
      getSession().startResolver?.();
      await vi.waitFor(() => expect(acceptedBeacons).toEqual(["b1"]));

      mgr.deliver("a1", { id: "wake-2", text: "wake 2 original", includeWakeFooter: true });
      mgr.deliver("a1", { id: "wake-3", text: "wake 3 newer", includeWakeFooter: true });
      await vi.waitFor(() => expect(queued).toHaveLength(2));

      const batch1 = queued.splice(0, queued.length);
      const prepared1 = [...await capturedPrepareBatch!(batch1)];
      expect(prepared1).toHaveLength(1);
      expect(prepared1[0]!.id).toBe("wake-2");
      expect(prepared1[0]!.text).toContain("inline batch b2");

      await getSession().pushAgentEvent({
        type: "command_accepted",
        commandId: prepared1[0]!.id,
        turnId: "test-turn",
        delivery: "steer",
      });
      expect(acceptedBeacons).toEqual(["b1", "b2"]);

      await getSession().pushAgentEvent(makeReturnedEvent(prepared1[0]!, { reason: "turn_closing" }));
      expect(rolledBackBeacons).toEqual([{ beacon: "b2", retryable: true }]);
      expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);

      await getSession().fire("runtime_event", { kind: "turn_end" });
      await sleep(20);
      expect(queued).toHaveLength(0);
    } finally {
      await mgr.stopAll();
    }
  });

  it("skips warm delivery without calling session.send, opening a turn, or stopping the live session on empty pull", async () => {
    const sendSpy = vi.fn();
    const onSkipped = vi.fn();
    const beginTurn = vi.fn();
    const abortTurn = vi.fn();
    let callCount = 0;
    const { mgr, getSession } = makeJitManager({
      launchId: "launch-jit-2",
      onSession: (s) => {
        const origSend = s.send.bind(s);
        s.send = async (msg) => {
          sendSpy(msg);
          return origSend(msg);
        };
      },
      timeline: timelineStub({ beginTurn, abortTurn }),
      prepareUnreadDelivery: vi.fn(async () => (
        ++callCount === 1
          ? { kind: "deliver" as const, text: "first inline", includeWakeFooter: false }
          : { kind: "skip" as const, onSkipped }
      )),
    });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(getSession()?.startResolver).toBeDefined());
      getSession().startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("running"));
      await getSession().fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));
      const stopSpy = vi.spyOn(getSession(), "stop");

      mgr.deliver("a1", { id: "wake-2", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(onSkipped).toHaveBeenCalledTimes(1));

      expect(sendSpy).not.toHaveBeenCalled();
      expect(stopSpy).not.toHaveBeenCalled();
      expect(beginTurn).toHaveBeenCalledTimes(1);
      expect(abortTurn).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.status).toBe("running");
      expect(mgr.snapshot().agents.a1.idleSince).not.toBeNull();
    } finally {
      await mgr.stopAll();
    }
  });

  it("stops unused cold session cleanly and emits zero turn open/abort when cold pull returns empty", async () => {
    const startSpy = vi.fn();
    const onSkipped = vi.fn();
    const beginTurn = vi.fn();
    const abortTurn = vi.fn();
    let stopSpy!: ReturnType<typeof vi.spyOn>;
    const { mgr } = makeJitManager({
      launchId: "launch-jit-3",
      onSession: (s) => {
        const origStart = s.start.bind(s);
        s.start = (msg) => {
          startSpy(msg);
          return origStart(msg);
        };
        stopSpy = vi.spyOn(s, "stop");
      },
      timeline: timelineStub({ beginTurn, abortTurn }),
      prepareUnreadDelivery: vi.fn(async () => ({ kind: "skip" as const, onSkipped })),
    });
    try {
      mgr.deliver("a1", { id: "wake-empty-cold", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(onSkipped).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));

      expect(startSpy).not.toHaveBeenCalled();
      expect(beginTurn).not.toHaveBeenCalled();
      expect(abortTurn).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
    }
  });

  it("never calls onAccepted when command_failed occurs before command_accepted", async () => {
    const onAccepted = vi.fn();
    const { mgr, getSession } = makeJitManager({
      launchId: "launch-jit-4",
      prepareUnreadDelivery: makeDeliverPrep("inline payload", { onAccepted }),
    });
    try {
      mgr.deliver("a1", { id: "wake-fail", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(getSession()?.startRejector).toBeDefined());
      await getSession().pushAgentEvent({
        type: "command_failed",
        commandId: "wake-fail",
        code: "aborted",
        message: "driver rejected before acceptance",
      } as never);
      getSession().startRejector?.(new Error("driver rejected"));
      await getSession().fire("exit", { reason: "crash", code: 1 });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("idle"));
      expect(onAccepted).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
    }
  });

  it("notifies onRejected(true) on turn_completed_before_command_acceptance without error audit or agent.inbox requeue", async () => {
    const session = b1Session([], "codex", "root-turn");
    const onAcceptedRetry = vi.fn();
    const onRejected = vi.fn();
    let prepareCount = 0;
    const { mgr, onBotAuditEvent } = b1Manager({
      sessions: [session],
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: vi.fn(async () => ({
        kind: "deliver" as const,
        text: `unread batch ${++prepareCount}`,
        includeWakeFooter: false,
        onAccepted: onAcceptedRetry,
        onRejected,
      })),
    });
    await b1DeliverInit(mgr, session, { msg: { id: "first", seq: 1, text: "first" } });

    const sentInputs: Array<{ id: string; attemptId?: string; text: string }> = [];
    session.send = vi.fn(async (input) => {
      sentInputs.push({ id: input.id, attemptId: input.attemptId, text: input.text });
      return { status: "accepted" as const, delivery: "steer" as const, commandId: input.id, turnId: "root-turn" };
    });

    mgr.deliver("a1", { id: "steer-1", seq: 2, text: "You have 1 new unread message.", includeWakeFooter: true });
    await vi.waitFor(() => expect(sentInputs).toHaveLength(1));
    expect(prepareCount).toBe(1);
    expect(sentInputs[0]!.text).toContain("unread batch 1");

    const owner = mgrInternal(mgr).activeSpawnState.get("a1");
    emitInternalEvent(mgr, makeCommandFailed("steer-1", "turn_completed_before_command_acceptance", {
      category: "cancelled",
      message: "Turn completed before command acceptance",
    }), { sequence: 300, owner });

    expect(owner.pendingUnreadMessages.has("steer-1")).toBe(false);
    expect(owner.acceptedCallbacks.has("steer-1")).toBe(false);
    expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);
    expect(onRejected).toHaveBeenCalledWith(true);
    expect(session.stop).not.toHaveBeenCalled();
    expect(onBotAuditEvent).not.toHaveBeenCalled();
    expect(onAcceptedRetry).not.toHaveBeenCalled();

    emitInternalEvent(mgr, {
      type: "turn_completed",
      turnId: "root-turn",
      commandIds: ["first"],
      result: { outcome: "success", backendSessionId: "s1" },
    }, { sequence: 301, owner });
    await sleep(20);
    expect(sentInputs).toHaveLength(1);
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    "turn_completed_before_command_acceptance",
    "turn_closed_before_command_acceptance",
  ] as const)("handles %s rejection receipt before command_failed once without error audit", async (code) => {
    const session = b1Session([], "codex", "root-turn");
    const { mgr, onBotAuditEvent } = b1Manager({ sessions: [session] });
    await b1DeliverInit(mgr, session, { msg: { id: "first", seq: 1, text: "first" } });

    const sentInputs: Array<{ id: string; attemptId?: string }> = [];
    let attempt = 0;
    session.send = vi.fn(async (input) => {
      attempt += 1;
      sentInputs.push({ id: input.id, attemptId: input.attemptId });
      if (attempt === 1) {
        return makeRejectedReceipt(code, {
          reason: "runtime_unavailable",
          category: "cancelled",
          message: "Turn completed before command acceptance",
          retryable: false,
        });
      }
      return { status: "accepted" as const, delivery: "prompt" as const, commandId: input.id, turnId: "next-turn" };
    });

    mgr.deliver("a1", { id: "steer-race", seq: 2, text: "follow-up" });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.inbox).toHaveLength(1));

    emitInternalEvent(mgr, makeCommandFailed("steer-race", code, {
      category: "cancelled",
      message: "Turn completed before command acceptance",
    }), { sequence: 300 });

    expect(mgr.snapshot().agents.a1.inbox).toHaveLength(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(onBotAuditEvent).not.toHaveBeenCalled();

    emitInternalEvent(mgr, {
      type: "turn_completed",
      turnId: "root-turn",
      commandIds: ["first"],
      result: { outcome: "success", backendSessionId: "s1" },
    }, { sequence: 301 });

    await vi.waitFor(() => expect(sentInputs).toHaveLength(2));
    expect(sentInputs[1]!.id).toBe("steer-race");
    expect(sentInputs[1]!.attemptId).toBeTruthy();
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("still rejects and emits an error audit for non-boundary input failures", async () => {
    const session = b1Session([], "codex", "root-turn");
    const { mgr, onBotAuditEvent } = b1Manager({ sessions: [session] });
    await b1DeliverInit(mgr, session, { msg: { id: "first", seq: 1, text: "first" } });

    makeQueuedSend(session, "runtime_busy");
    mgr.deliver("a1", { id: "steer-err", seq: 2, text: "follow-up" });
    await Promise.resolve();

    emitInternalEvent(mgr, makeCommandFailed("steer-err", "delivery_failed", {
      message: "pipe write failed",
      retryable: true,
    }), { sequence: 300 });

    expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
    expect(session.stop).not.toHaveBeenCalled();
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      expect.objectContaining({
        kind: "error",
        payload: expect.objectContaining({ scope: "runtime", code: "delivery_failed" }),
      }),
      expect.anything(),
    );
  });

  it("waits while active at daily slot, then wakes a fresh session with concise MEMORY_MAINTENANCE_PROMPT once idle and dirty", async () => {
    const slot = dailyResetSlotMs(new Date(2026, 11, 10, 5, 0, 0, 0).getTime(), "a1")!;
    let now = slot.slotMs - 90_000;
    const sentTexts: string[] = [];
    const session = b1Session([], "codex", "root-turn");
    const fresh = b1Session([], "codex", "fresh-turn");
    const origSend = session.send.bind(session);
    session.send = vi.fn(async (input) => {
      sentTexts.push(input.text);
      return origSend(input);
    });
    const freshPrompts: string[] = [];
    const origFreshStart = fresh.start.bind(fresh);
    fresh.start = vi.fn(async (input) => {
      freshPrompts.push(input.text);
      return origFreshStart(input);
    });
    const { mgr } = b1Manager({ sessions: [session, fresh], now: () => now });
    await b1DeliverInit(mgr, session, {
      msg: { id: "first", seq: 1, text: "initial work" },
      sessionId: "s-active",
      turnEnd: true,
    });

    // Busy user turn at daily slot MUST NOT be interrupted.
    now = slot.slotMs - 10_000;
    mgr.deliver("a1", { id: "second", seq: 2, text: "working continuously" });
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(mgr.snapshot().agents.a1.idleSince).toBeNull();

    now = slot.slotMs;
    dispatchTick(mgr, now);
    expect(sentTexts).toHaveLength(1);
    expect(freshPrompts).toHaveLength(0);

    // Once the active turn completes cleanly, the next daily tick forgets the old session and wakes a fresh one.
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-active" });
    now = slot.slotMs + 1_000;
    dispatchTick(mgr, now);
    await session.fire("exit", { reason: "requested", code: 0 });
    await vi.waitFor(() => expect(freshPrompts).toHaveLength(1));
    expect(freshPrompts[0]).toBe(MEMORY_MAINTENANCE_PROMPT);
    expect(freshPrompts[0]).toContain("You just woke up in a fresh session");
    expect(freshPrompts[0]).toContain("$ALOOK_CLI commit --no-reset --stdin");
    expect(freshPrompts[0]).toContain("$ALOOK_CLI message mark list");
  });

  it("invokes onUnreadDropped and onSessionBoundaryReset on expire_admission, force_exit, and first terminate_stalled", async () => {
    for (const mode of ["expire_admission", "force_exit"] as const) {
      let now = 1_000;
      const dropped: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
      const boundaryResets: Array<{ agentId: string; preservePending: boolean }> = [];
      const session = b1Session([], "codex");
      session.send = vi.fn(() => new Promise(() => {})) as never;
      const { mgr } = await bootPersistent({
        launchId: "launch-root",
        sessionId: "s-exp",
        session,
        init: true,
        turnEnd: true,
        now: () => now,
        staleThresholdMs: 5_000,
        stoppingStuckThresholdMs: 5_000,
        prepareUnreadDelivery: makeDeliverPrep("prepared unread"),
        onUnreadDropped: (agentId, launchId, retryable) => {
          dropped.push({ agentId, launchId, retryable });
        },
        onSessionBoundaryReset: (agentId, opts) => {
          boundaryResets.push({ agentId, ...opts });
        },
      });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));

      deliverUnread(mgr, "a1", `unread-${mode}`, 2, `l_${mode}`);
      await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);

      now += 6_000;
      dispatchTick(mgr, now);
      if (mode === "force_exit") {
        dropped.length = 0;
        boundaryResets.length = 0;
        const st = mgrInternal(mgr).activeSpawnState.get("a1");
        const pendingSpan = { sessionInstanceId: "test-instance", span: null, mode: "busy", driverObserved: true };
        st.pendingDeliverySpans.set("force-cmd", pendingSpan);
        st.pendingUnreadMessages.set("force-cmd", {
          id: "force-cmd",
          text: "unread",
          includeWakeFooter: true,
          unreadLaunchId: "l_force_exit",
        });
        st.unreadHooks.set("force-cmd", { launchId: "l_force_exit" });
        st.unreadHooks.set("already-accepted", { launchId: "l_old_accepted" });
        st.pendingDeliverySpans.set("no-launch", { ...pendingSpan });
        st.pendingUnreadMessages.set("no-launch", { id: "no-launch", text: "unread", includeWakeFooter: true });
        now += 6_000;
        dispatchTick(mgr, now);
      }

      expect(dropped).toEqual([{ agentId: "a1", launchId: `l_${mode}`, retryable: false }]);
      expect(boundaryResets).toEqual([{ agentId: "a1", preservePending: true }]);
    }

    let nowStall = 1_000;
    const stallResets: Array<{ agentId: string; preservePending: boolean }> = [];
    const { mgr: stallMgr } = await bootPersistent({
      launchId: "launch-stall",
      sessionId: "s-stall",
      init: true,
      now: () => nowStall,
      staleThresholdMs: 5_000,
      onSessionBoundaryReset: (agentId, opts) => {
        stallResets.push({ agentId, ...opts });
      },
    });
    nowStall += 6_000;
    dispatchTick(stallMgr, nowStall);
    expect(stallResets).toEqual([{ agentId: "a1", preservePending: true }]);

    const auditEvents: unknown[] = [];
    const { mgr: stopMgr, session: stopSession } = await bootPersistent({
      launchId: "launch-stop",
      sessionId: "s-stop",
      init: true,
      deliverMsg: { id: "stop-root", seq: 1, text: "root" },
      onBotAuditEvent: (_agentId, ev) => {
        auditEvents.push(ev);
      },
    });
    const stopSpy = vi.spyOn(stopSession, "stop");
    const stopOwner = mgrInternal(stopMgr).activeSpawnState.get("a1");
    stopOwner.terminationSemantics = "owner_request";
    emitInternalEvent(stopMgr, makeCommandFailed("stop-root", "session_stopping", {
      scope: "turn",
      turnId: "test-turn",
      category: "cancelled",
      message: "stopping",
    }), { sequence: 99, owner: stopOwner });
    expect(auditEvents).toEqual([]);
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it("needsAsyncPrep (non-batch) opens Turn 2 span when Turn 1 ends mid-prep and requeues non-unread behind unread prep on superseded", async () => {
    const prepGate = makeDeferred<{ kind: "deliver"; text: string; includeWakeFooter: boolean }>();
    const { mgr, session } = await bootPersistent({
      launchId: "launch-nb",
      sessionId: "s-nb",
      init: true,
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: () => prepGate.promise,
    });

    mgr.deliver("a1", { id: "u-nb", seq: 2, text: "unread", includeWakeFooter: true, unreadLaunchId: "l_nb" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-nb" });
    await vi.waitFor(() => expect(mgrInternal(mgr).activeSpawnState.get("a1")?.activeSpan).toBeNull());

    prepGate.resolve({ kind: "deliver", text: "prepared-nb", includeWakeFooter: false });
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
    expect(mgrInternal(mgr).activeSpawnState.get("a1").activeSpan).not.toBeNull();

    const prepGate2 = makeDeferred<{ kind: "deliver"; text: string; includeWakeFooter: boolean }>();
    const { mgr: mgr2 } = await bootPersistent({
      launchId: "launch-nb2",
      sessionId: "s-nb2",
      init: true,
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: () => prepGate2.promise,
    });
    mgr2.deliver("a1", { id: "u-nb2", seq: 2, text: "unread2", includeWakeFooter: true, unreadLaunchId: "l_nb2" });
    mgr2.deliver("a1", { id: "durable-behind-unread", seq: 3, text: "must-not-drop" });
    await Promise.resolve();

    mgrInternal(mgr2).activeSpawnState.get("a1").superseded = true;
    prepGate2.resolve({ kind: "deliver", text: "prepared-2", includeWakeFooter: false });
    await vi.waitFor(() =>
      expect(mgr2.snapshot().agents.a1.inbox.some((m) => m.id === "durable-behind-unread")).toBe(true),
    );
  });

  it("publishes idle on spawned when a turn completes during starting (fast finish) and suppresses error audit on clean close codes", async () => {
    const activities: string[] = [];
    const auditEvents: unknown[] = [];
    const startGate = makeDeferred();
    const session = b1Session([], "codex");
    const origStart = session.start.bind(session);
    session.start = vi.fn(async (input) => {
      const res = await origStart(input);
      await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-fast" });
      await startGate.promise;
      return res;
    });
    const { mgr } = b1Manager({
      sessions: [session],
      launchId: "l-fast",
      onAgentActivity: ({ state }) => {
        activities.push(state);
      },
      onBotAuditEvent: (_id, event) => {
        auditEvents.push(event);
      },
    });
    mgr.deliver("a1", { id: "fast-root", seq: 1, text: "fast" });
    await vi.waitFor(() => expect(activities).toContain("starting"));
    startGate.resolve();
    await vi.waitFor(() => expect(activities.at(-1)).toBe("idle"));

    const owner = mgrInternal(mgr).activeSpawnState.get("a1");
    owner.terminationSemantics = "owner_request";
    mgrInternal(mgr).handleFailedCommand({
      agentId: "a1",
      owner,
      commandId: "non-pending-cmd",
      inputFailure: true,
      code: "closed",
      detail: "closed",
      requirePending: true,
    });
    expect(auditEvents).toEqual([]);
  });

  it("scopes onAgentIdleSettled strictly to the exiting agentId and recovers to idle when driverFor throws synchronously", async () => {
    const idleSettled: string[] = [];
    const sessions = new Map<string, ReturnType<typeof b1Session>>();
    let failB = true;
    const mgr = createTestManager({
      driverFor: (agentId) => {
        if (agentId === "bot-sync-fail" && failB) throw new Error("runtime unavailable");
        return b1PersistentDriver();
      },
      sessionFactory: (hooks) => {
        const s = b1Session([], "codex");
        sessions.set(hooks.agentId, s);
        return s;
      },
      onAgentActivity: () => {},
      onAgentIdleSettled: (agentId) => {
        idleSettled.push(agentId);
      },
    });

    mgr.register("bot-sync-fail", { launchId: "l-fail" });
    expect(() => mgr.deliver("bot-sync-fail", { id: "m-fail", seq: 1, text: "fail" })).toThrow("runtime unavailable");
    expect(mgr.snapshot().agents["bot-sync-fail"]?.status).toBe("idle");
    failB = false;
    mgr.deliver("bot-sync-fail", { id: "m-ok", seq: 2, text: "ok" });
    await vi.waitFor(() => expect(sessions.has("bot-sync-fail")).toBe(true));

    mgr.register("bot-A", { launchId: "l-a" });
    mgr.register("bot-B", { launchId: "l-b" });
    mgr.deliver("bot-A", { id: "ma", seq: 1, text: "a" });
    mgr.deliver("bot-B", { id: "mb", seq: 1, text: "b" });
    await vi.waitFor(() => expect(sessions.has("bot-A") && sessions.has("bot-B")).toBe(true));
    await sessions.get("bot-A")!.fire("runtime_event", { kind: "turn_end", sessionId: "sa" });
    await sessions.get("bot-B")!.fire("runtime_event", { kind: "turn_end", sessionId: "sb" });
    idleSettled.length = 0;
    await sessions.get("bot-A")!.fire("exit", { reason: "requested" });
    await vi.waitFor(() => expect(idleSettled).toEqual(["bot-A"]));
  });

  it("R5/R9 runtime boundary contracts: onExit sync doSpawn throw notifies onUnreadDropped, session.closed rejection runs teardown+boundaryReset, startResult rejection settles+stops, and handshake_timeout/killed_stalled suppress spurious runtime audits", async () => {
    const dropped: Array<{ agentId: string; launchId?: string }> = [];
    let throwOnSecondSpawn = false;
    let spawnCount = 0;
    const { mgr: mgr1, session: s1 } = await bootPersistent({
      agentId: "bot-exit-throw",
      launchId: "l1",
      sessionId: "s1",
      turnEnd: true,
      deliverMsg: { id: "m1", seq: 1, text: "first", includeWakeFooter: true, unreadLaunchId: "l1" },
      driverFor: () => {
        spawnCount += 1;
        if (spawnCount >= 2 && throwOnSecondSpawn) throw new Error("runtime_unavailable");
        return b1PersistentDriver();
      },
      onUnreadDropped: (agentId, launchId) => {
        dropped.push({ agentId, launchId });
      },
    });
    dispatchTick(mgr1, Date.now() + 60 * 60_000);
    await vi.waitFor(() => expect(mgr1.snapshot().agents["bot-exit-throw"]?.status).toBe("stopping"));
    throwOnSecondSpawn = true;
    deliverUnread(mgr1, "bot-exit-throw", "m2", 2, "l2_queued", "queued");
    await s1.fire("exit", { reason: "requested" });
    await vi.waitFor(() => expect(dropped).toContainEqual({ agentId: "bot-exit-throw", launchId: "l2_queued" }));
    expect(mgr1.snapshot().agents["bot-exit-throw"]?.status).toBe("idle");

    const resets: Array<{ agentId: string; preservePending: boolean }> = [];
    const s2 = b1Session([], "codex");
    const closedDef = makeDeferred<never>();
    closedDef.promise.catch(() => {});
    let s2Spawns = 0;
    await bootPersistent({
      agentId: "bot-closed-rej",
      launchId: "l_cr",
      sessionId: "s_cr",
      session: s2,
      init: true,
      sessionFactory: () => {
        s2Spawns += 1;
        return s2Spawns === 1 ? Object.assign({}, s2, { closed: closedDef.promise }) : b1Session([], "codex");
      },
      onSessionBoundaryReset: (agentId, opts) => {
        resets.push({ agentId, ...opts });
      },
    });
    closedDef.reject(new Error("transport closed unexpectedly"));
    await vi.waitFor(() => expect(resets).toEqual([{ agentId: "bot-closed-rej", preservePending: true }]));

    const s3Dropped: string[] = [];
    const { stopSpy: s3Stop } = startFailManager({
      agentId: "bot-start-rej",
      launchId: "l_sr",
      msg: { id: "m_sr", seq: 1, text: "hi", includeWakeFooter: true, unreadLaunchId: "l_sr" },
      mode: "reject",
      error: Object.assign(new Error("start boom"), { code: "start_boom" }),
      prepareUnreadDelivery: makeDeliverPrep("hi"),
      onUnreadDropped: (_id, launchId) => {
        if (launchId) s3Dropped.push(launchId);
      },
    });
    await vi.waitFor(() => expect(s3Stop).toHaveBeenCalled());
    expect(s3Dropped).toEqual(["l_sr"]);

    const audits: Array<{ scope: string; code: string }> = [];
    const { mgr: mgr4 } = await bootPersistent({
      agentId: "bot-hs",
      launchId: "l_hs",
      onBotAuditEvent: (_id, ev) => {
        if (ev.kind === "error") audits.push({ scope: ev.payload.scope, code: ev.payload.code });
      },
    });
    const internal4 = mgrInternal(mgr4);
    const owner4 = internal4.activeSpawnState.get("bot-hs");
    owner4.spawnFailureReason = "handshake_timeout";
    internal4.handleFailedCommand({
      agentId: "bot-hs",
      owner: owner4,
      commandId: "q_hs",
      inputFailure: true,
      code: "session_stopping",
      detail: "stopping for handshake timeout",
    });
    owner4.spawnFailureReason = null;
    owner4.terminationSemantics = "killed_stalled";
    internal4.handleFailedCommand({
      agentId: "bot-hs",
      owner: owner4,
      commandId: "q_st",
      inputFailure: true,
      code: "session_stopping",
      detail: "stopping for stall",
    });
    expect(audits).toEqual([]);

    let nowIdle = 1_000;
    const idleResets: Array<{ agentId: string; preservePending: boolean; dropLaunchId?: string }> = [];
    const { mgr: mgr5 } = await bootPersistent({
      agentId: "bot-hib",
      launchId: "l_hib",
      sessionId: "s_hib",
      turnEnd: true,
      now: () => nowIdle,
      idleTimeoutMs: 50,
      onSessionBoundaryReset: (agentId, opts) => {
        idleResets.push({ agentId, ...opts });
      },
    });
    nowIdle += 100;
    dispatchTick(mgr5, nowIdle);
    expect(idleResets).toEqual([{ agentId: "bot-hib", preservePending: true }]);
  });

  it("R8/R12 guards: non-batch sync start throw stops session, teardown try/finally releases stripped unread on respawn throw, and register without runtimeConfig converges pending update", async () => {
    const { stopSpy: sSyncStop } = startFailManager({
      agentId: "bot-sync-throw",
      launchId: "l_sync",
      msg: { id: "m_sync", seq: 1, text: "hi", includeWakeFooter: true, unreadLaunchId: "l_sync" },
      mode: "throw",
      error: Object.assign(new Error("sync start boom"), { code: "sync_boom" }),
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: makeDeliverPrep("hi"),
    });
    await vi.waitFor(() => expect(sSyncStop).toHaveBeenCalled());

    const droppedOnThrow: Array<{ launchId: string; retryable: boolean }> = [];
    let driverCalls = 0;
    const { mgr: mgrThrow, session: sExit } = await bootPersistent({
      agentId: "bot-exit-throw",
      launchId: "l_e1",
      sessionId: "s_e1",
      init: true,
      driverFor: () => {
        driverCalls += 1;
        if (driverCalls >= 2) throw new Error("respawn driver unavailable");
        return b1PersistentDriver();
      },
      onUnreadDropped: (_id, launchId, retryable) => {
        if (launchId) droppedOnThrow.push({ launchId, retryable: Boolean(retryable) });
      },
    });
    mgrInternal(mgrThrow).state.agents["bot-exit-throw"].inbox.push(
      { id: "m_e2", seq: 2, text: "keep-respawn" },
      { id: "m_e3", seq: 3, text: "unread-wake", includeWakeFooter: true, unreadLaunchId: "l_e3" },
    );
    await mgrThrow.stop("bot-exit-throw").catch(() => {});
    await sExit.fire("exit", { reason: "requested" }).catch(() => {});
    await vi.waitFor(() => expect(droppedOnThrow).toContainEqual({ launchId: "l_e3", retryable: true }));

    const { mgr: mgrReg, session: sReg } = await bootPersistent({
      agentId: "bot-reg-rc",
      launchId: "l_r1",
      sessionId: "s_r1",
      init: true,
      runtimeConfig: namedCfg(1, "gpt-5.4"),
    });
    const sRegStop = vi.spyOn(sReg, "stop");
    await expect(mgrReg.updateRuntimeConfig("bot-reg-rc", namedCfg(2, "o3"))).resolves.toBe("deferred");
    await sReg.fire("runtime_event", { kind: "turn_end", sessionId: "s_r1" });
    mgrReg.register("bot-reg-rc", { launchId: "l_r2" });
    await vi.waitFor(() => expect(sRegStop).toHaveBeenCalled());
  });

  it("R9/R13 guards: async-spawn runtimeConfig preservation, turn_completed crash ownership, session_activity/deliver convergence, terminate_stalled reset order, and sync start/resetSession cleanup", async () => {
    const openGate = makeDeferred<ReturnType<typeof b1Session>>();
    const sSpawn1 = b1Session([], "codex");
    const sSpawn1Stop = vi.spyOn(sSpawn1, "stop");
    let openCount = 0;
    const mgrSpawn = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: () => (++openCount === 1 ? openGate.promise : b1Session([], "codex")),
    });
    mgrSpawn.register("bot-open-rc", { launchId: "l_o1", runtimeConfig: namedCfg(1, "gpt-5.4") });
    mgrSpawn.deliver("bot-open-rc", { id: "m_o1", seq: 1, text: "hi" });
    await expect(mgrSpawn.updateRuntimeConfig("bot-open-rc", namedCfg(2, "o3"))).resolves.toBe("deferred");
    openGate.resolve(sSpawn1);
    await vi.waitFor(() => expect(mgrSpawn.snapshot().agents["bot-open-rc"]?.status).toBe("running"));
    await sSpawn1.fire("runtime_event", { kind: "turn_end", sessionId: "s_o1" });
    await vi.waitFor(() => expect(sSpawn1Stop).toHaveBeenCalled());

    const settingsGate = makeDeferred<{ status: "unsupported" }>();
    const sOld = b1Session([], "codex");
    sOld.updateSettings = vi.fn(() => settingsGate.promise);
    const sNew = b1Session([], "codex");
    let sIdx = 0;
    const { mgr: mgrOwn } = await bootPersistent({
      agentId: "bot-own-rc",
      launchId: "l_w1",
      runtimeConfig: namedCfg(1, "gpt-5.4"),
      sessionFactory: () => (++sIdx === 1 ? sOld : sNew),
    });
    const nextCfg = namedCfg(2, "gpt-5.4", { reasoningEffort: "high" });
    await expect(mgrOwn.updateRuntimeConfig("bot-own-rc", nextCfg)).resolves.toBe("deferred");
    await sOld.fire("runtime_event", { kind: "turn_end", sessionId: "s_w1" });
    await vi.waitFor(() => expect(sOld.updateSettings).toHaveBeenCalledTimes(1));
    await sOld.fire("exit", { code: 1 });
    mgrOwn.register("bot-own-rc", { launchId: "l_w2", runtimeConfig: nextCfg });
    mgrOwn.deliver("bot-own-rc", { id: "m_w2", seq: 2, text: "t2" });
    await vi.waitFor(() => expect(mgrOwn.snapshot().agents["bot-own-rc"]?.status).toBe("running"));
    settingsGate.resolve({ status: "unsupported" });
    await sleep(20);
    expect(mgrOwn.snapshot().agents["bot-own-rc"]?.resetting).toBe(false);

    const { mgr: mgrAct, session: sAct } = await bootPersistent({
      agentId: "bot-act-rc",
      launchId: "l_a1",
      sessionId: "s_a1",
      turnEnd: true,
      runtimeConfig: namedCfg(1, "gpt-5.4"),
    });
    const sActStop = vi.spyOn(sAct, "stop");
    await pushSessionActivity(sAct, "running");
    await expect(mgrAct.updateRuntimeConfig("bot-act-rc", namedCfg(2, "o3"))).resolves.toBe("deferred");
    await pushSessionActivity(sAct, "idle");
    await vi.waitFor(() => expect(sActStop).toHaveBeenCalled());

    const order: string[] = [];
    const sOrd = b1Session([], "codex");
    sOrd.stop = vi.fn(async () => {
      order.push("session.stop");
      return { status: "accepted" as const, requestId: "r" };
    });
    let nowOrd = 1_000;
    const { mgr: mgrOrd } = await bootPersistent({
      agentId: "bot-ord",
      launchId: "l_ord",
      session: sOrd,
      now: () => nowOrd,
      staleThresholdMs: 50,
      onSessionBoundaryReset: () => {
        order.push("boundary_reset");
      },
    });
    nowOrd += 100;
    dispatchTick(mgrOrd, nowOrd);
    expect(order).toEqual(["boundary_reset", "session.stop"]);

    const { mgr: mgrLeak, stopSpy: sLeakStop } = startFailManager({
      agentId: "bot-leak",
      launchId: "l_lk",
      msg: { id: "m_lk", seq: 1, text: "hi" },
      mode: "throw",
      error: Object.assign(new Error("sync open throw"), { code: "sync_open_boom" }),
      sessionSupportsBatchPreparation: true,
    });
    await vi.waitFor(() => expect(sLeakStop).toHaveBeenCalled());
    expect(mgrInternal(mgrLeak).sessions.has("bot-leak")).toBe(false);
    expect(mgrLeak.snapshot().agents["bot-leak"]?.status).toBe("idle");

    const { mgr: mgrEv, session: sEv } = await bootPersistent({
      agentId: "bot-ev-crash",
      launchId: "l_ev1",
      sessionId: "s_ev1",
      init: true,
    });
    makeQueuedSend(sEv, "unsafe_boundary");
    mgrEv.deliver("bot-ev-crash", { id: "m_ev_steer", seq: 2, text: "important webhook" });
    await Promise.resolve();
    await sEv.pushAgentEvent(makeCommandFailed("m_ev_steer", "session_closed", {
      turnId: "test-turn",
      message: "crashed",
    }));
    expect(mgrEv.snapshot().agents["bot-ev-crash"]?.inbox.some((m) => m.id === "m_ev_steer")).toBe(true);

    const preparedLaunchIds: Array<string | undefined> = [];
    const { mgr: mgrBatch, prepareBatch } = await bootBatchPrep({
      agentId: "bot-batch-launch",
      launchId: "l_root",
      sessionId: "s_batch",
      prepareUnreadDelivery: async (_agentId, msg) => {
        preparedLaunchIds.push(msg.unreadLaunchId);
        return { kind: "deliver", text: msg.text, includeWakeFooter: false };
      },
    });
    deliverUnread(mgrBatch, "bot-batch-launch", "m_cloud_wake", 2, "launch-cloud-1", "cloud wake");
    deliverUnread(mgrBatch, "bot-batch-launch", "m_local_clone_wake", 3, undefined, "local clone wake");
    await Promise.resolve();
    const prepared = await prepareBatch()([
      { id: "m_cloud_wake", kind: "user", text: "cloud wake" },
      { id: "m_local_clone_wake", kind: "user", text: "local clone wake" },
    ]);
    expect(prepared).toHaveLength(1);
    expect(preparedLaunchIds).toEqual(["launch-cloud-1"]);
  });

  it("Cecilia P1-2 regression: pre-pull liveness guards skip prepareUnreadDelivery across spawner, batch teardown, and non-batch queued non-unread follow-up", async () => {
    const sSpawn = b1Session([], "codex");
    const spawnStop = vi.spyOn(sSpawn, "stop");
    const spawnPrep = makeDeliverPrep("never");
    const spawnDropped: string[] = [];
    const mgrSpawn = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionSupportsBatchPreparation: false,
      sessionFactory: () => sSpawn,
      prepareUnreadDelivery: spawnPrep,
      onUnreadDropped: (_id, l) => {
        if (l) spawnDropped.push(l);
      },
    });
    mgrSpawn.register("bot-pre-spawn", { launchId: "l_ps1" });
    deliverUnread(mgrSpawn, "bot-pre-spawn", "m_ps1", 1, "l_ps1", "cold wake");
    void mgrSpawn.stopAll();
    await vi.waitFor(() => expect(spawnStop).toHaveBeenCalled());
    await sleep(20);
    expect(spawnPrep).toHaveBeenCalledTimes(0);
    expect(spawnDropped).toContain("l_ps1");

    const batchPrep = makeDeliverPrep("never");
    const batchDropped: string[] = [];
    const { mgr: mgrBatch, prepareBatch } = await bootBatchPrep({
      agentId: "bot-pre-batch",
      launchId: "l_pb_root",
      sessionId: "s_pb",
      prepareUnreadDelivery: batchPrep,
      onUnreadDropped: (_id, l) => {
        if (l) batchDropped.push(l);
      },
    });
    await vi.waitFor(() => expect(prepareBatch()).toBeDefined());
    deliverUnread(mgrBatch, "bot-pre-batch", "m_pb_unread", 2, "l_pb_unread", "unread wake");
    mgrInternal(mgrBatch).shuttingDown = true;
    expect(await prepareBatch()([{ id: "m_pb_unread", kind: "user", text: "unread wake" }])).toEqual([]);
    expect(batchPrep).toHaveBeenCalledTimes(0);
    expect(batchDropped).toEqual(["l_pb_unread"]);

    const sEff = b1Session([], "codex");
    const effGate = makeDeferred<{ kind: "deliver"; text: string; includeWakeFooter: false }>();
    const effPrep = vi.fn(() => effGate.promise);
    const effSent: string[] = [];
    const origEffSend = sEff.send.bind(sEff);
    sEff.send = vi.fn(async (input: AgentMessage) => {
      effSent.push(input.text);
      return origEffSend(input);
    });
    const { mgr: mgrEff } = await bootPersistent({
      agentId: "bot-eff",
      launchId: "l_eff",
      sessionId: "s_eff",
      session: sEff,
      init: true,
      turnEnd: true,
      deliverMsg: { id: "m_eff_0", seq: 1, text: "boot" },
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: effPrep,
    });
    expect(mgrEff.snapshot().agents["bot-eff"]?.status).toBe("running");
    deliverUnread(mgrEff, "bot-eff", "m_eff_1", 2, "l_eff_1", "wake");
    await vi.waitFor(() => expect(effPrep).toHaveBeenCalledTimes(1));
    mgrEff.deliver("bot-eff", { id: "m_eff_2", seq: 3, text: "plain-local-msg", includeWakeFooter: false });
    effGate.resolve({ kind: "deliver", text: "inlined-unread", includeWakeFooter: false });
    await vi.waitFor(() => expect(effSent).toContain("plain-local-msg"));
    expect(effPrep).toHaveBeenCalledTimes(1);
    await mgrEff.stopAll();
  });

  it("interrupt() cancels in-flight startup during pre-attach factory and post-attach handshake windows", async () => {
    // 1. Pre-attach window: releases initialUnreadLaunchId + liveBackendIds so subsequent wakes work.
    {
      const lateSession = fakeSession();
      const lateStop = vi.spyOn(lateSession, "stop");
      const lateStart = vi.spyOn(lateSession, "start");
      const nextSession = fakeSession({ immediateStart: true, establish: true, closeOnStop: true });
      const factoryGate = makeDeferred<FakeSession>();
      const auditEvents: unknown[] = [];
      const dropped: Array<[string, string | undefined, boolean | undefined]> = [];
      let spawnCount = 0;
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        baseContextFor: (agentId) => defaultBaseContext({ agentId }),
        sessionFactory: () => {
          spawnCount += 1;
          return spawnCount === 1 ? factoryGate.promise : nextSession;
        },
        onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
        onUnreadDropped: (agentId, launchId, requeued) => { dropped.push([agentId, launchId, requeued]); },
      });
      mgr.register("bot-pre");
      mgr.deliver("bot-pre", { id: "m1", seq: 1, text: "wake", includeWakeFooter: true, unreadLaunchId: "l1" });
      expect(mgr.snapshot().agents["bot-pre"]?.status).toBe("starting");

      await mgr.interrupt("bot-pre");
      expect(mgr.snapshot().agents["bot-pre"]?.status).toBe("idle");
      expect(mgr.agentBackendId("bot-pre")).toBeNull();
      expect(dropped).toContainEqual(["bot-pre", "l1", false]);
      expect(auditEvents).toContainEqual({ kind: "turn_interrupt", payload: { status: "accepted" } });

      // Late session resolves after interrupt: must stop immediately without calling start().
      factoryGate.resolve(lateSession);
      await vi.waitFor(() => expect(lateStop).toHaveBeenCalled());
      expect(lateStart).not.toHaveBeenCalled();

      // Calling interrupt again while already idle is a clean no-op, and next wake succeeds.
      auditEvents.length = 0;
      await mgr.interrupt("bot-pre");
      expect(auditEvents).toEqual([]);
      mgr.deliver("bot-pre", { id: "m1b", seq: 2, text: "wake-2", includeWakeFooter: true, unreadLaunchId: "l2" });
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-pre"]?.status).toBe("running"));
      await mgr.stopAll();
    }

    // 2. Post-attach startup window + concurrent interrupt dedup: stops once and emits 1 audit.
    {
      const startGate = makeDeferred<DeliveryReceipt>();
      const intGate = makeDeferred<{ status: "not_running" }>();
      const session = fakeSession({ closeOnStop: true });
      const sessionStart = vi.spyOn(session, "start").mockImplementation(() => startGate.promise);
      const sessionInterrupt = vi.spyOn(session, "interrupt").mockImplementation(() => intGate.promise);
      const sessionStop = vi.spyOn(session, "stop");
      const auditEvents: unknown[] = [];
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        baseContextFor: (agentId) => defaultBaseContext({ agentId }),
        sessionFactory: () => session,
        onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
      });
      mgr.register("bot-start");
      mgr.deliver("bot-start", { id: "m2", seq: 1, text: "wake" });
      await vi.waitFor(() => expect(sessionStart).toHaveBeenCalledTimes(1));
      expect(mgr.snapshot().agents["bot-start"]?.status).toBe("starting");

      const p1 = mgr.interrupt("bot-start");
      const p2 = mgr.interrupt("bot-start");
      intGate.resolve({ status: "not_running" });
      await Promise.all([p1, p2]);
      expect(sessionInterrupt).toHaveBeenCalledTimes(2);
      expect(sessionStop).toHaveBeenCalledTimes(1);
      expect(sessionStop).toHaveBeenCalledWith(expect.objectContaining({ reason: "owner_request" }));
      expect(auditEvents).toEqual([{ kind: "turn_interrupt", payload: { status: "accepted" } }]);
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-start"]?.status).toBe("idle"));

      startGate.resolve({ status: "accepted", delivery: "prompt", commandId: "m2", turnId: "t1" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mgr.snapshot().agents["bot-start"]?.status).toBe("idle");
      await mgr.stopAll();
    }

    // 3. Post-start pre-handshake window: !hasEstablished -> interrupt cancels instead of letting turn run.
    {
      const session = fakeSession({ immediateStart: true, closeOnStop: true });
      const sessionInterrupt = vi.spyOn(session, "interrupt").mockResolvedValue({ status: "not_running" });
      const sessionStop = vi.spyOn(session, "stop");
      const auditEvents: unknown[] = [];
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        baseContextFor: (agentId) => defaultBaseContext({ agentId }),
        sessionFactory: () => session,
        onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
      });
      mgr.register("bot-hs");
      mgr.deliver("bot-hs", { id: "m3", seq: 1, text: "wake" });
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-hs"]?.status).toBe("running"));

      await mgr.interrupt("bot-hs");
      expect(sessionInterrupt).toHaveBeenCalledTimes(1);
      expect(sessionStop).toHaveBeenCalledWith(expect.objectContaining({ reason: "owner_request" }));
      expect(auditEvents).toContainEqual({ kind: "turn_interrupt", payload: { status: "accepted" } });
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-hs"]?.status).toBe("idle"));
      await mgr.stopAll();
    }

    // 4. Fast-turn completion during await session.interrupt: established idle session is NOT killed.
    {
      const intGate = makeDeferred<{ status: "not_running" }>();
      const session = fakeSession({ immediateStart: true, closeOnStop: true });
      vi.spyOn(session, "interrupt").mockImplementation(() => intGate.promise);
      const sessionStop = vi.spyOn(session, "stop");
      const auditEvents: unknown[] = [];
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        baseContextFor: (agentId) => defaultBaseContext({ agentId }),
        sessionFactory: () => session,
        onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
      });
      mgr.register("bot-fast");
      mgr.deliver("bot-fast", { id: "m4", seq: 1, text: "wake" });
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-fast"]?.status).toBe("running"));

      const intPromise = mgr.interrupt("bot-fast");
      await session.fire("runtime_event", { kind: "session_init", sessionId: "bs-fast" });
      await session.fire("runtime_event", { kind: "turn_end", sessionId: "bs-fast" });
      intGate.resolve({ status: "not_running" });
      await intPromise;
      expect(sessionStop).not.toHaveBeenCalled();
      expect(auditEvents).toEqual([]);
      expect(mgr.snapshot().agents["bot-fast"]?.status).toBe("running");
      await mgr.stopAll();
    }

    // 5. session.interrupt returns "closed" while starting: no stopAgent call and no bogus audit.
    {
      const session = fakeSession({ immediateStart: true, closeOnStop: true });
      vi.spyOn(session, "interrupt").mockResolvedValue({ status: "closed" });
      const sessionStop = vi.spyOn(session, "stop");
      const auditEvents: unknown[] = [];
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        baseContextFor: (agentId) => defaultBaseContext({ agentId }),
        sessionFactory: () => session,
        onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
      });
      mgr.register("bot-closed");
      mgr.deliver("bot-closed", { id: "m5", seq: 1, text: "wake" });
      await vi.waitFor(() => expect(mgr.snapshot().agents["bot-closed"]?.status).toBe("running"));

      await mgr.interrupt("bot-closed");
      expect(sessionStop).not.toHaveBeenCalled();
      expect(auditEvents).toEqual([]);

      // Teardown gap (host.sessions deleted while owner.session is still non-null): no spurious audit.
      mgrInternal(mgr).sessions.delete("bot-closed");
      await mgr.interrupt("bot-closed");
      expect(auditEvents).toEqual([]);
      await mgr.stopAll();
    }
  });

  it("fires 3h idle memory maintenance once per clean real turn and skips errored or command-failed sessions", async () => {
    // 1. Clean real turn -> 3h maintenance forgets old session, spawns fresh session once -> commit clears dirty -> +3h does NOT re-fire.
    {
      let now = 1_000;
      const freshPrompts: string[] = [];
      const freshIds: string[] = [];
      const session = b1Session([], "codex", "turn-real");
      const fresh = b1Session([], "codex", "turn-maint");
      const origFreshStart = fresh.start.bind(fresh);
      fresh.start = vi.fn(async (input) => {
        freshPrompts.push(input.text);
        freshIds.push(input.id);
        return origFreshStart(input);
      });
      const { mgr } = b1Manager({
        sessions: [session, fresh],
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
      });
      await b1DeliverInit(mgr, session, {
        msg: { id: "real-1", seq: 1, text: "hello" },
        sessionId: "s-idle-once",
        turnEnd: true,
      });

      now = 2_000;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(session.stop).toHaveBeenCalled());
      await session.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(freshPrompts).toHaveLength(1));
      expect(freshPrompts[0]).toBe(MEMORY_MAINTENANCE_PROMPT);

      const maintCmdId = freshIds[0]!;
      const freshOwner = mgrInternal(mgr).activeSpawnState.get("a1");
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      const maintTurnId = mgr.snapshot().agents.a1.turnId!;
      mgr.notifyMemoryCommitted("a1");
      emitInternalEvent(mgr, {
        type: "turn_completed",
        turnId: maintTurnId,
        commandIds: [maintCmdId],
        result: { outcome: "success", backendSessionId: "s-fresh-once" },
      }, { sequence: 11, owner: freshOwner });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));
      expect(mgr.snapshot().agents.a1.idleSince).toBe(2_000);
      expect(mgr.snapshot().agents.a1.memoryMaintenanceDirty).toBe(false);

      now = 5_000;
      dispatchTick(mgr, now);
      await sleep(20);
      expect(freshPrompts).toHaveLength(1);
      await mgr.stopAll();
    }

    // 2. Failed turn (both with explicit 429 error and without error detail) trips circuit-breaker until recovery.
    {
      let now = 1_000;
      const sentTexts: string[] = [];
      const freshPrompts: string[] = [];
      const session = b1Session([], "codex", "turn-fail-1");
      const fresh = b1Session([], "codex", "turn-maint-2");
      const origSend = session.send.bind(session);
      session.send = vi.fn(async (input) => {
        sentTexts.push(input.text);
        return origSend(input);
      });
      const origFreshStart = fresh.start.bind(fresh);
      fresh.start = vi.fn(async (input) => {
        freshPrompts.push(input.text);
        return origFreshStart(input);
      });
      const { mgr } = b1Manager({
        sessions: [session, fresh],
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
      });
      await b1DeliverInit(mgr, session, {
        msg: { id: "fail-1", seq: 1, text: "first" },
        sessionId: "s-fail",
        turnEnd: false,
      });
      const owner = mgrInternal(mgr).activeSpawnState.get("a1");
      // Emit failed outcome with NO result.error object to prove outcome === "failed" alone sets endReason="errored".
      emitInternalEvent(mgr, {
        type: "turn_completed",
        turnId: "turn-fail-1",
        commandIds: ["fail-1"],
        result: { outcome: "failed", backendSessionId: "s-fail" },
      }, { sequence: 20, owner });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));

      now = 3_000;
      dispatchTick(mgr, now);
      await sleep(20);
      expect(sentTexts).toHaveLength(0);
      expect(freshPrompts).toHaveLength(0);

      // Interrupted turn does NOT clear circuit-breaker.
      mgr.deliver("a1", { id: "int-1", seq: 2, text: "interrupted attempt" });
      await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      emitInternalEvent(mgr, {
        type: "turn_completed",
        turnId: mgr.snapshot().agents.a1.turnId!,
        commandIds: ["int-1"],
        result: { outcome: "interrupted", backendSessionId: "s-fail" },
      }, { sequence: 22, owner });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));
      now = 5_000;
      dispatchTick(mgr, now);
      await sleep(20);
      expect(sentTexts).toHaveLength(1);
      expect(freshPrompts).toHaveLength(0);

      // Clean real turn clears breaker and re-enables 3h maintenance (spawning fresh session).
      mgr.deliver("a1", { id: "ok-1", seq: 3, text: "real recovery" });
      await vi.waitFor(() => expect(sentTexts).toHaveLength(2));
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      emitInternalEvent(mgr, {
        type: "turn_completed",
        turnId: mgr.snapshot().agents.a1.turnId!,
        commandIds: ["ok-1"],
        result: { outcome: "success", backendSessionId: "s-fail" },
      }, { sequence: 24, owner });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));
      now = 7_000;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(session.stop).toHaveBeenCalled());
      await session.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(freshPrompts).toHaveLength(1));
      expect(freshPrompts[0]).toBe(MEMORY_MAINTENANCE_PROMPT);
      await mgr.stopAll();
    }

    // 3. Mid-session root command failure stops session with commandFailed=true and trips circuit-breaker.
    {
      let now = 1_000;
      const session = b1Session([], "codex", "turn-root");
      session.send = vi.fn(async () => ({
        status: "rejected" as const,
        reason: "runtime_unavailable" as const,
        error: { category: "process" as const, code: "delivery_failed", message: "send failed", retryable: false },
      }));
      const { mgr } = b1Manager({
        sessions: [session],
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
      });
      await b1DeliverInit(mgr, session, {
        msg: { id: "root-1", seq: 1, text: "ok" },
        sessionId: "s-cmd-fail",
        turnEnd: true,
      });

      mgr.deliver("a1", { id: "bad-send", seq: 2, text: "trigger failure", ephemeral: true });
      await vi.waitFor(() => expect(session.stop).toHaveBeenCalled());
      await session.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("idle"));
      expect(mgr.snapshot().agents.a1.memoryMaintenanceBlocked).toBe(true);
      expect(mgr.snapshot().agents.a1.memoryMaintenanceDirty).toBe(false);
      await mgr.stopAll();
    }
  });

  it("handles maintenance-wake barrier failure, idle spawn throw, hard-reset teardown/throw, and unapplied config", async () => {
    // 1. maintenance_wake aborts and blocks when timeline.forgetSession fails to persist the barrier.
    {
      let now = 1_000;
      const audits: Array<{ code: string; agentId: string }> = [];
      const session = b1Session([], "codex", "turn-bar-1");
      const timeline = {
        barrierGeneration: () => 0,
        beginTurn: () => {},
        recordAssistantMessage: () => {},
        finalizeTurn: () => {},
        fenceSession: () => {},
        setSession: () => true,
        resumeSessionId: () => null,
        forgetSession: () => false,
      };
      const { mgr } = b1Manager({
        sessions: [session],
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
        timeline,
        onBotAuditEvent: (agentId, event) => {
          if (event.kind === "error") {
            audits.push({ code: String(event.payload.code ?? ""), agentId });
          }
        },
      });
      await b1DeliverInit(mgr, session, {
        msg: { id: "bar-1", seq: 1, text: "real work" },
        sessionId: "s-bar-fail",
        turnEnd: true,
      });
      now = 3_000;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.memoryMaintenanceBlocked).toBe(true));
      expect(audits).toContainEqual({ code: "resume_control_update_failed", agentId: "a1" });
      await mgr.stopAll();
    }

    // 2. Daily maintenance_wake on an idle agent recovers cleanly if the fresh spawn throws synchronously.
    {
      const prevNight = new Date(2026, 11, 9, 23, 0, 0, 0).getTime();
      const morning = new Date(2026, 11, 10, 7, 59, 0, 0).getTime();
      let now = prevNight;
      const first = b1Session([], "codex", "turn-idle-throw");
      let spawnCount = 0;
      const { mgr } = b1Manager({
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 24 * 60 * 60_000,
        sessionFactory: () => {
          spawnCount += 1;
          if (spawnCount === 1) return first;
          throw new Error("fresh maintenance spawn boom");
        },
      });
      await b1DeliverInit(mgr, first, {
        msg: { id: "night-1", seq: 1, text: "work before sleep" },
        sessionId: "s-idle-throw",
        turnEnd: true,
      });
      await mgr.stop("a1");
      await first.fire("exit", { reason: "requested", code: 0 });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("idle"));

      now = morning;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.memoryMaintenanceBlocked).toBe(true));
      expect(mgr.snapshot().agents.a1.status).toBe("idle");
      expect(mgr.snapshot().agents.a1.sessionId).toBeNull();
      await mgr.stopAll();
    }

    // 3. hard_reset invokes onAgentTeardown and recovers from idle-branch synchronous spawn throws.
    {
      const teardowns: Array<{ agentId: string; reason: string }> = [];
      const { mgr } = b1Manager({
        onAgentTeardown: (agentId, reason) => {
          teardowns.push({ agentId, reason });
        },
        sessionFactory: () => {
          throw new Error("hard reset spawn boom");
        },
      });
      mgr.register("a1");
      await expect(mgr.resetSession("a1", {
        runtimeConfig: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId: "reset-l1",
        rewakePrompt: "fresh start",
      })).rejects.toThrow(/hard reset spawn boom/);
      expect(teardowns).toContainEqual({ agentId: "a1", reason: "reset" });
      expect(mgr.snapshot().agents.a1.status).toBe("idle");
      await mgr.stopAll();
    }

    // 4. updateRuntimeConfig on a live session started without an initial runtimeConfig restarts safely.
    {
      const s1 = b1Session([], "codex", "turn-no-applied");
      const s2 = b1Session([], "codex", "turn-after-cfg");
      const { mgr } = b1Manager({ sessions: [s1, s2] });
      await b1DeliverInit(mgr, s1, {
        msg: { id: "no-cfg-1", seq: 1, text: "hello" },
        sessionId: "s-no-cfg",
        turnEnd: true,
      });
      const updatePromise = mgr.updateRuntimeConfig("a1", {
        version: 1,
        runtime: "codex",
        model: { kind: "named", name: "gpt-5.4" },
        mode: { kind: "default" },
        runtimeConfigRevision: 1,
      });
      await vi.waitFor(() => expect(s1.stop).toHaveBeenCalled());
      await s1.fire("exit", { reason: "requested", code: 0 });
      await expect(updatePromise).resolves.toBe("saved_for_start");
      await mgr.stopAll();
    }

    // 5. maintenance_wake aborts cleanly without forgetting the session when canRunBackgroundWake denies.
    {
      let now = 1_000;
      const session = b1Session([], "codex", "turn-bg-deny");
      const { mgr } = b1Manager({
        sessions: [session],
        now: () => now,
        idleTimeoutMs: 0,
        idleResetTimeoutMs: 1_000,
        canRunBackgroundWake: () => false,
      });
      await b1DeliverInit(mgr, session, {
        msg: { id: "bg-1", seq: 1, text: "real work" },
        sessionId: "s-keep-on-deny",
        turnEnd: true,
      });
      now = 3_000;
      dispatchTick(mgr, now);
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.memoryMaintenanceInFlight).toBe(false));
      expect(mgr.snapshot().agents.a1.sessionId).toBe("s-keep-on-deny");
      expect(session.stop).not.toHaveBeenCalled();
      await mgr.stopAll();
    }

    // 6. Multi-item delivery:'next_turn' drain forwards preparedInput.delivery:'next_turn' so item #2 never steers into item #1's new turn.
    {
      const seenDeliveries: Array<{ id: string; delivery?: string }> = [];
      const session = b1Session([], "codex", "turn-next");
      const origSend = session.send.bind(session);
      session.send = vi.fn(async (input) => {
        seenDeliveries.push({ id: input.id, delivery: input.delivery });
        return origSend(input);
      });
      const { mgr } = b1Manager({ sessions: [session], idleTimeoutMs: 0, idleResetTimeoutMs: 0 });
      await b1DeliverInit(mgr, session, {
        msg: { id: "root", seq: 1, text: "root" },
        sessionId: "s-next",
        turnEnd: false,
      });
      mgr.deliver("a1", { id: "nt-1", text: "deferred one", delivery: "next_turn" });
      mgr.deliver("a1", { id: "nt-2", text: "deferred two", delivery: "next_turn" });
      await drainEventTasks();
      expect(seenDeliveries).toEqual([]);

      await session.pushAgentEvent({
        type: "turn_completed",
        turnId: "turn-next",
        commandIds: ["root"],
        result: { outcome: "success", backendSessionId: "s-next" },
      });
      await vi.waitFor(() => expect(seenDeliveries).toHaveLength(2));
      expect(seenDeliveries).toEqual([
        { id: "nt-1", delivery: "next_turn" },
        { id: "nt-2", delivery: "next_turn" },
      ]);
      await mgr.stopAll();
    }

    // 7. R3 P2-2: non-requeue admission settling with outcome:"failed" forwards nowMs so idleSince is stamped.
    {
      let now = 5_000;
      const session = b1Session([], "codex", "turn-fail-idle");
      session.send = vi.fn(async () => ({
        status: "rejected" as const,
        reason: "runtime_unavailable" as const,
        error: { category: "protocol" as const, code: "delivery_failed", message: "boom", retryable: false },
      }));
      const { mgr } = b1Manager({ sessions: [session], now: () => now, idleTimeoutMs: 0, idleResetTimeoutMs: 0 });
      await b1DeliverInit(mgr, session, {
        msg: { id: "root", seq: 1, text: "root" },
        sessionId: "s-fail-idle",
        turnEnd: true,
      });
      now = 9_500;
      mgr.deliver("a1", { id: "eph-fail", text: "ephemeral", ephemeral: true });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.idleSince).toBe(9_500));
      await mgr.stopAll();
    }
  });
});
