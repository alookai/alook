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
  AgentEvent,
  BuiltinBackendSpecs,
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

function persistentFakeDriver(extra: Record<string, unknown> = {}): Driver {
  return {
    ...fakeDriver("codex"),
    lifecycle: { kind: "persistent", start: "immediate", exit: "natural", inFlightWake: "queue" } as never,
    ...extra,
  } as Driver;
}

function defaultBaseContext(overrides: Partial<LaunchContext> = {}): LaunchContext {
  return {
    workingDirectory: "/tmp",
    agentId: "a1",
    standingPrompt: "",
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

describe("one-shot active exit recovery", () => {
  it.each(["crash", "stall"])("recovers %s only once and keeps normal wakes usable", async (cause) => {
    const sessions: FakeSession[] = [];
    const starts: string[] = [];
    const mgr = createTestManager({
      baseContextFor: () => ({ workingDirectory: os.tmpdir() }),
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
    const mgr = createTestManager({ baseContextFor: () => ({ workingDirectory: os.tmpdir() }), sessionFactory: factory, logger: stubLogger() });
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
  const internal = mgr as unknown as {
    activeSpawnState: Map<string, { superseded: boolean }>;
    onAgentEvent(
      agentId: string,
      event: AgentEvent<BuiltinBackendSpecs, "codex-cli">,
      runtimeId: "codex",
      owner: { superseded: boolean },
    ): void;
  };
  if (!internal.activeSpawnState.has("a1")) mgr.deliver("a1", { seq: 1, text: "hello" });
  const owner = internal.activeSpawnState.get("a1")!;
  owner.superseded = superseded;
  internal.onAgentEvent("a1", {
    type: "session_failed",
    error: { category: "process", code: "runtime_error", message, retryable: true },
    sequence: 1,
    sessionInstanceId: "test-instance",
    at: Date.now(),
  }, "codex", owner);
}

function fireManagedTurnFailure(
  mgr: AgentProcessManager,
  message: string,
): void {
  const internal = mgr as unknown as {
    activeSpawnState: Map<string, { superseded: boolean }>;
    onAgentEvent(
      agentId: string,
      event: AgentEvent<BuiltinBackendSpecs, "codex-cli">,
      runtimeId: "codex",
      owner: { superseded: boolean },
    ): void;
  };
  if (!internal.activeSpawnState.has("a1")) mgr.deliver("a1", { seq: 1, text: "hello" });
  const owner = internal.activeSpawnState.get("a1")!;
  internal.onAgentEvent("a1", {
    type: "turn_completed",
    turnId: "test-turn",
    commandIds: ["test-start"],
    result: {
      outcome: "failed",
      error: { category: "process", code: "runtime_error", message, retryable: true },
    },
    sequence: 1,
    sessionInstanceId: "test-instance",
    at: Date.now(),
  }, "codex", owner);
}

function bindFactorySession(
  _args: Parameters<SessionFactory>[0],
  session: FakeSession,
): FakeSession {
  return session;
}

function makeManager(opts: { sessionFactory?: SessionFactory; timeline?: ConstructorParameters<typeof AgentProcessManager>[0]["timeline"]; logger?: Logger; tickIntervalMs?: number; idleTimeoutMs?: number; idleResetTimeoutMs?: number; staleThresholdMs?: number; resetStuckThresholdMs?: number; handshakeTimeoutMs?: number; now?: () => number; onBotAuditEvent?: (agentId: string, event: unknown, context: { sessionId: string | null; launchId: string | null }) => void } = {}) {
  const session = fakeSession();
  const factory = sessionFactoryFor(session);
  const onRuntimeSpawnFailed = vi.fn();
  const onRuntimeSessionEstablished = vi.fn();
  const mgr = createTestManager({
    sessionFactory: factory,
    onRuntimeSpawnFailed,
    onRuntimeSessionEstablished,
    onBotAuditEvent: opts.onBotAuditEvent as never,
    ...opts,
  });
  mgr.register("a1");
  return { mgr, session, onRuntimeSpawnFailed, onRuntimeSessionEstablished };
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
    const returned = { type: "command_returned", input: { commandId: "B", attemptId: original.attemptId ?? original.id }, message: original, ordinal: 2, evidence: "explicitly_rejected", reason: "native_busy", retryable: true } as const;
    await session.pushAgentEvent(returned);
    expect(stop).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    mgr.deliver("a1", { id: "C", seq: 3, text: "later" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(mgr.snapshot().agents.a1.inbox.map((input) => input.id)).toEqual(["B", "C"]);
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["A"], result: { outcome: "success", backendSessionId: "thread_1" } });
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
    await session.pushAgentEvent({ type: "command_returned", input: { commandId: "B", attemptId: input.attemptId ?? input.id }, message: input, ordinal: 2, evidence: "explicitly_rejected", reason: "native refused", retryable: true });
    expect(send.mock.calls.map(([input]) => input.id)).toEqual(["B", "C"]);
    expect(mgr.snapshot().agents.a1.inbox.map(input => input.id)).toEqual(["B"]);
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["A", "C"], result: { outcome: "success", backendSessionId: "thread_1" } });
    await drainEventTasks();
    expect(send.mock.calls.map(([input]) => input.id)).toEqual(["B", "C", "B"]);
    expect(send.mock.calls[2]![0].attemptId).not.toBe(input.attemptId ?? input.id);
    await mgr.stopAll();
  });

  it.each(["event", "receipt", "throw", "promise"] as const)("keeps root A alive after immediate busy-input refusal via %s", async (failure) => {
    const { mgr, session } = makeManager();
    const stop = vi.spyOn(session, "stop");
    mgr.deliver("a1", { id: "A", text: "root" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    const error = { category: "process", code: "delivery_failed", message: "input refused", retryable: false } as const;
    vi.spyOn(session, "send").mockImplementation(() => {
      if (failure === "throw") throw new Error(error.message);
      if (failure === "promise") return Promise.reject(new Error(error.message));
      if (failure === "event") void session.pushAgentEvent({ type: "command_failed", scope: "input", commandId: "B", turnId: "test-turn", error });
      return Promise.resolve({ status: "rejected", reason: "runtime_unavailable", error });
    });
    mgr.deliver("a1", { id: "B", text: "extra" });
    await drainEventTasks();
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["A"], result: { outcome: "success", backendSessionId: "thread_1" } });
    expect(mgr.snapshot().agents.a1.turnActive).toBe(false);
    await mgr.stopAll();
  });

  it("releases completed input text while retaining inputs queued for a later turn", async () => {
    const { mgr, session } = makeManager();
    mgr.deliver("a1", { id: "A", text: "root" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    mgr.deliver("a1", { id: "B", text: "extra" });
    await drainEventTasks();
    const internal = mgr as unknown as { activeSpawnState: Map<string, { inputDeliveries: Map<string, unknown> }> };
    const inputs = internal.activeSpawnState.get("a1")!.inputDeliveries;
    expect([...inputs.keys()]).toEqual(["A", "B"]);
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["A", "B"], result: { outcome: "success", backendSessionId: "thread_1" } });
    expect(inputs.size).toBe(0);
    await mgr.stopAll();
  });

  it.each(["unknown", "explicitly_rejected"] as const)("does not blindly replay %s or stop a healthy root", async (evidence) => {
    const { mgr, session } = makeManager();
    const send = vi.spyOn(session, "send");
    const stop = vi.spyOn(session, "stop");
    mgr.deliver("a1", { id: "A", text: "root" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    mgr.deliver("a1", { id: "B", text: "extra" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const input = send.mock.calls[0]![0];
    await session.pushAgentEvent({ type: "command_returned", input: { commandId: "B", attemptId: input.attemptId ?? input.id }, message: input, ordinal: 2, evidence, reason: "not safe to replay", retryable: evidence === "unknown" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(mgr.snapshot().agents.a1.inbox).toEqual([]);
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    await mgr.stopAll();
  });
});

describe("AgentProcessManager — running-turn interrupt", () => {
  it("audits a daemon-accepted interrupt without deleting the session", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });
    const session = fakeSession("interrupt-session");
    session.interrupt = vi.fn(async ({ requestId }) => ({ status: "accepted", requestId, turnId: "turn_1" }));
    (mgr as unknown as { sessions: Map<string, TestAgentSession> }).sessions.set("a1", session);

    await mgr.interrupt("a1");

    expect(session.interrupt).toHaveBeenCalledWith({
      requestId: expect.any(String),
      reason: "owner_request",
    });
    expect((mgr as unknown as { sessions: Map<string, TestAgentSession> }).sessions.get("a1")).toBe(session);
    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "turn_interrupt", payload: { status: "accepted" } },
      { sessionId: null, launchId: null },
    );
  });

  it.each(["not_running", "closed"] as const)("does not audit a %s interrupt as successful", async (status) => {
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });
    const session = fakeSession("interrupt-session");
    session.interrupt = vi.fn(async () => ({ status }));
    (mgr as unknown as { sessions: Map<string, TestAgentSession> }).sessions.set("a1", session);

    await mgr.interrupt("a1");

    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("keeps an accepted interrupt successful when the audit observer throws", async () => {
    const logger = stubLogger();
    const onBotAuditEvent = vi.fn(() => {
      throw new Error("audit unavailable");
    });
    const { mgr } = makeManager({ logger, onBotAuditEvent });
    const session = fakeSession("interrupt-session");
    session.interrupt = vi.fn(async ({ requestId }) => ({ status: "accepted", requestId, turnId: "turn_1" }));
    (mgr as unknown as { sessions: Map<string, TestAgentSession> }).sessions.set("a1", session);

    await expect(mgr.interrupt("a1")).resolves.toBeUndefined();
    expect(onBotAuditEvent).toHaveBeenCalledOnce();
    expect(logger.calls.debug.map(([message]) => message)).toContain("audit emit failed (turn interrupt)");
  });
});

function exactTimelineLifecycleStub() {
  return {
    barrierGeneration: () => 0,
    beginTurn: vi.fn(),
    recordAssistantMessage: vi.fn(),
    finalizeTurn: vi.fn(),
    fenceSession: vi.fn(),
  };
}

describe("AgentProcessManager — nap without handoff", () => {
  it.each([false, true])("waits for physical close and preserves real queued work (%s)", async (newWork) => {
    const old = fakeSession("nap-old");
    const next = fakeSession("nap-new");
    const factory = vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next);
    const forgetSession = vi.fn(() => true);
    const setSession = vi.fn(() => true);
    const mgr = createTestManager({
      sessionFactory: factory,
      timeline: { ...exactTimelineLifecycleStub(), setSession, forgetSession, resumeSessionId: () => null } as never,
    });
    mgr.register("a1");
    mgr.deliver("a1", { id: "first", text: "original work" });
    old.startResolver?.();
    await Promise.resolve();
    await old.fire("runtime_event", { kind: "session_init", sessionId: "old-backend" });
    expect(mgr.snapshot().agents.a1.sessionId).toBe("old-backend");
    let done = false;
    const nap = mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "nap-launch", barrierType: "nap" }).then(() => { done = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);
    let secondDone = false;
    const secondNap = mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "second-nap", barrierType: "nap" }).then(() => { secondDone = true; });
    await Promise.resolve();
    expect(secondDone).toBe(false);
    await old.fire("runtime_event", { kind: "session_init", sessionId: "late-old" });
    expect(setSession).toHaveBeenCalledTimes(1);
    expect(mgr.snapshot().agents.a1.sessionId).toBeNull();
    expect(forgetSession).toHaveBeenCalledWith("a1", "nap", undefined);
    if (newWork) mgr.deliver("a1", { id: "real", text: "new real work" });
    expect(factory).toHaveBeenCalledTimes(1);
    await old.fire("exit", { reason: "requested", code: 0 });
    await Promise.all([nap, secondNap]);
    expect(done).toBe(true);
    expect(secondDone).toBe(true);
    expect(factory).toHaveBeenCalledTimes(newWork ? 2 : 1);
    if (newWork) {
      expect(factory.mock.calls[1][0].ctx.prompt).toContain("new real work");
      expect(factory.mock.calls[1][0].ctx.config.sessionId).toBeUndefined();
      await old.fire("runtime_event", { kind: "session_init", sessionId: "stale-old" });
      expect(mgr.snapshot().agents.a1.sessionId).not.toBe("stale-old");
    } else {
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null, resetting: false });
      for (const hours of [3, 6, 9, 24, 48, 72]) {
        const effects = (mgr as unknown as { dispatch(event: object): unknown[] }).dispatch({ type: "tick", nowMs: Date.now() + hours * 60 * 60 * 1_000 });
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
      const effects = (mgr as unknown as { dispatch(event: object): unknown[] }).dispatch({ type: "tick", nowMs: hours * 60 * 60 * 1_000 });
      expect(effects).toEqual([]);
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null });
    }
    await mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "nap-idle", barrierType: "nap" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "idle", sessionId: null, resetting: false, inbox: [] });
  });
});

describe("AgentProcessManager — idle memory maintenance", () => {
  it.each([false, true])("delivers once into the prior session, including hibernation (%s), without resetting on completion", async (hibernated) => {
    let now = 0;
    const first = fakeSession("maintenance-first");
    const resumed = fakeSession("maintenance-resumed");
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(resumed);
    const forgetSession = vi.fn(() => true);
    const send = vi.spyOn(first, "send");
    const mgr = createTestManager({
      sessionFactory: factory,
      timeline: { ...exactTimelineLifecycleStub(), setSession: () => true, forgetSession, resumeSessionId: () => "saved-session" } as never,
      now: () => now,
      idleTimeoutMs: 0,
      idleResetTimeoutMs: 1_000,
    });
    mgr.register("a1");
    mgr.deliver("a1", { id: "first", text: "original" });
    first.startResolver?.();
    await Promise.resolve();
    await first.fire("runtime_event", { kind: "session_init", sessionId: "saved-session" });
    await first.fire("runtime_event", { kind: "turn_end", sessionId: "saved-session" });
    if (hibernated) await first.fire("exit", { reason: "requested", code: 0 });
    const tick = (time: number) => {
      now = time;
      (mgr as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: now });
    };
    tick(1_000);
    tick(1_001);
    expect(forgetSession).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.sessionId).toBe("saved-session");
    if (hibernated) {
      expect(factory).toHaveBeenCalledTimes(2);
      expect(factory.mock.calls[1][0].ctx.config.sessionId).toBe("saved-session");
      expect(factory.mock.calls[1][0].ctx.prompt).toContain(MEMORY_MAINTENANCE_PROMPT);
      resumed.startResolver?.();
      await Promise.resolve();
      await resumed.fire("runtime_event", { kind: "session_init", sessionId: "saved-session" });
      await resumed.fire("runtime_event", { kind: "turn_end", sessionId: "saved-session" });
    } else {
      expect(factory).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0]).toMatchObject({ text: expect.stringContaining(MEMORY_MAINTENANCE_PROMPT) });
      await first.fire("runtime_event", { kind: "turn_end", sessionId: "saved-session" });
    }
    const deliveredPrompt = hibernated ? factory.mock.calls[1][0].ctx.prompt : send.mock.calls[0][0].text;
    expect(deliveredPrompt).toContain("3. Learn: Use .context_timeline to find channels and threads you recently participated in");
    expect(deliveredPrompt).toContain("the full history of each recent discussion, from the initial request through the work, intermediate corrections, and any final decisions");
    expect(deliveredPrompt).toContain("the user's guidance on communication, collaboration, and how to do work");
    expect(deliveredPrompt).toContain("the underlying goals, reasons, and constraints");
    expect(deliveredPrompt).toContain("Preserve its scope and source links");
    expect(deliveredPrompt).toContain("distinguish explicit user instructions from your own inferences");
    expect(deliveredPrompt).toContain("Update or remove superseded notes");
    expect(deliveredPrompt).toContain("internal maintenance; perform it silently");
    expect(deliveredPrompt).toContain("Do not proactively send the owner, users, or channels progress updates, completion notices, or details about your memory state");
    expect(deliveredPrompt).toContain("Communicate task-relevant results, questions, and blockers normally");
    expect(deliveredPrompt).toContain("If nothing needs a user-facing response, send no message");
    expect(deliveredPrompt).toContain("update its mark note with current progress, blockers, and the exact next step");
    expect(deliveredPrompt).toContain("If new work arrives during this review, briefly acknowledge it and mark it");
    expect(deliveredPrompt).toContain("prioritize finishing this memory review, updating unfinished mark notes, and resetting yourself first");
    expect(deliveredPrompt).toContain("The mark's follow-up reminder will wake your fresh session to handle that work");
    expect(deliveredPrompt).not.toContain("--handoff");
    expect(deliveredPrompt).toContain("$ALOOK_CLI commit --file <log-file>");
    expect(forgetSession).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.sessionId).toBe("saved-session");
  });
  it.each(["failed", "timeout"] as const)("does not force reset when maintenance ends with %s", async (outcome) => {
    let now = 0;
    const { mgr, session } = makeManager({ now: () => now, idleTimeoutMs: 0, idleResetTimeoutMs: 100, staleThresholdMs: 1_000 });
    const forget = vi.spyOn(mgr, "forgetSession");
    mgr.deliver("a1", { id: "initial", text: "work" });
    session.startResolver?.();
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "retained" });
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "retained" });
    const tick = (time: number) => {
      now = time;
      (mgr as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: time });
    };
    tick(100);
    await Promise.resolve();
    await Promise.resolve();
    if (outcome === "failed") {
      fireManagedTurnFailure(mgr, "maintenance failed");
    } else {
      tick(1_101);
      await session.fire("exit", { reason: "requested", code: 0 });
    }
    expect(forget).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.sessionId).toBe("retained");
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

  it("settles an acknowledged revision without restarting or applying it twice", async () => {
    const { mgr, session } = makeManager();
    session.updateSettings = vi.fn(async () => ({ status: "acknowledged", effective: "next_turn" } as const));
    const stop = vi.spyOn(session, "stop");
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "work" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["root"], result: { outcome: "success", backendSessionId: "thread_1" } });
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("acknowledged");
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("idempotent");
    expect(session.updateSettings).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    await mgr.stopAll();
  });

  it("coalesces busy updates and applies only the newest revision after turn completion", async () => {
    const { mgr, session } = makeManager();
    const updateSettings = vi.fn(async () => ({ status: "applied" as const }));
    session.updateSettings = updateSettings;
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "work" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));

    await expect(mgr.updateRuntimeConfig("a1", config(2, "medium"))).resolves.toBe("deferred");
    await expect(mgr.updateRuntimeConfig("a1", config(3, "high"))).resolves.toBe("deferred");
    expect(updateSettings).not.toHaveBeenCalled();

    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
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
    let resolveUpdate!: (value: { status: "applied" }) => void;
    const updateSettings = vi.fn(() => new Promise<{ status: "applied" }>((resolve) => {
      resolveUpdate = resolve;
    }));
    session.updateSettings = updateSettings;
    const send = vi.spyOn(session, "send");
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("none"));

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(updateSettings).toHaveBeenCalledOnce());
    mgr.deliver("a1", { id: "after-update", text: "after update" });
    expect(send).not.toHaveBeenCalled();

    resolveUpdate({ status: "applied" });
    await expect(updating).resolves.toBe("applied");
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      id: "after-update",
      text: "after update",
    }));
  });

  it("converges a newer config supplied by an idle re-registration", async () => {
    const { mgr, session } = makeManager();
    session.updateSettings = vi.fn(async () => ({ status: "applied" as const }));
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("none"));

    mgr.register("a1", { runtimeConfig: config(2, "high") });

    await vi.waitFor(() => expect(session.updateSettings).toHaveBeenCalledWith({ reasoningEffort: "high" }));
  });

  it("classifies already-applied pending revisions as idempotent or stale", async () => {
    const { mgr, session } = makeManager();
    mgr.deliver("a1", { id: "root", text: "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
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
    let resolveUpdate!: (result: { status: "applied" }) => void;
    session.updateSettings = vi.fn(() => new Promise((resolve) => {
      resolveUpdate = resolve;
    }));
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("none"));

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(session.updateSettings).toHaveBeenCalledOnce());
    await expect(mgr.updateRuntimeConfig("a1", config(3, "medium"))).resolves.toBe("deferred");
    (mgr as unknown as { sessions: Map<string, FakeSession> }).sessions.delete("a1");
    resolveUpdate({ status: "applied" });

    await expect(updating).resolves.toBe("saved_for_start");
  });

  it("recovers when boundary convergence itself rejects", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    session.updateSettings = vi.fn(async () => Object.defineProperty({}, "status", {
      get() { throw new Error("malformed settings result"); },
    }) as never);
    const stop = vi.spyOn(session, "stop");
    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "first" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await expect(mgr.updateRuntimeConfig("a1", config(2, "high"))).resolves.toBe("deferred");

    await session.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });

    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(logger.calls.error.some(([message]) => message === "runtime config convergence failed")).toBe(true);
  });

  it("falls back once at the boundary and keeps queued work recoverable when native apply is unsupported", async () => {
    const oldSession = fakeSession("reasoning-old");
    const replacementSession = fakeSession("reasoning-new");
    const created: FakeSession[] = [];
    const factory: SessionFactory = () => {
      const session = created.length === 0 ? oldSession : replacementSession;
      created.push(session);
      return session;
    };
    const mgr = createTestManager({
      sessionFactory: factory,
    });
    const updateSettings = vi.fn(async () => ({ status: "unsupported" as const }));
    oldSession.updateSettings = updateSettings;
    const oldStop = vi.spyOn(oldSession, "stop");
    const oldSend = vi.spyOn(oldSession, "send");
    const replacementStart = vi.spyOn(replacementSession, "start");

    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "current turn" });
    oldSession.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await expect(mgr.updateRuntimeConfig("a1", config(2, "xhigh"))).resolves.toBe("deferred");
    mgr.deliver("a1", { id: "queued-first", text: "first queued message" });
    mgr.deliver("a1", { id: "queued-second", text: "second queued message" });
    expect(oldSend).not.toHaveBeenCalled();

    await oldSession.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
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
    const oldSession = fakeSession("reasoning-idle-throw-old");
    const replacementSession = fakeSession("reasoning-idle-throw-new");
    const created: FakeSession[] = [];
    const mgr = createTestManager({
      sessionFactory: () => {
        const session = created.length === 0 ? oldSession : replacementSession;
        created.push(session);
        return session;
      },
    });
    let rejectUpdate!: (error: unknown) => void;
    oldSession.updateSettings = vi.fn(() => new Promise((_resolve, reject) => {
      rejectUpdate = reject;
    }));
    const oldStop = vi.spyOn(oldSession, "stop");
    const oldSend = vi.spyOn(oldSession, "send");
    const replacementStart = vi.spyOn(replacementSession, "start");

    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "first turn" });
    oldSession.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await oldSession.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("none"));

    const updating = mgr.updateRuntimeConfig("a1", config(2, "high"));
    await vi.waitFor(() => expect(oldSession.updateSettings).toHaveBeenCalledOnce());
    mgr.deliver("a1", { id: "queued-idle-throw", text: "must survive" });
    expect(oldSend).not.toHaveBeenCalled();

    rejectUpdate(new Error("idle settings exploded"));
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
    const oldSession = fakeSession("reasoning-throw-old");
    const replacementSession = fakeSession("reasoning-throw-new");
    const created: FakeSession[] = [];
    const mgr = createTestManager({
      sessionFactory: () => {
        const session = created.length === 0 ? oldSession : replacementSession;
        created.push(session);
        return session;
      },
    });
    oldSession.updateSettings = vi.fn(async () => {
      throw new Error("native settings exploded");
    });
    const oldStop = vi.spyOn(oldSession, "stop");
    const oldSend = vi.spyOn(oldSession, "send");
    const replacementStart = vi.spyOn(replacementSession, "start");

    mgr.register("a1", { runtimeConfig: config(1, "low") });
    mgr.deliver("a1", { id: "root", text: "current turn" });
    oldSession.startResolver?.();
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.execution.lease.state).toBe("active"));
    await expect(mgr.updateRuntimeConfig("a1", config(2, "max"))).resolves.toBe("deferred");
    mgr.deliver("a1", { id: "queued-after-throw", text: "must wait" });

    await oldSession.pushAgentEvent({
      type: "turn_completed",
      turnId: "test-turn",
      commandIds: ["root"],
      result: { outcome: "success", backendSessionId: "thread_1" },
    });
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
  it("rejects a backend session before publishing it when setSession cannot persist control", async () => {
    const session = fakeSession("set-session-control-failure");
    session.stop = vi.fn(session.stop.bind(session));
    const onAgentSession = vi.fn();
    const onRuntimeSessionEstablished = vi.fn();
    const onRuntimeSpawnFailed = vi.fn();
    const manager = createTestManager({
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      timeline: {
        ...exactTimelineLifecycleStub(),
        setSession: () => false,
        resumeSessionId: () => null,
        recordSessionStall: () => true,
        clearSessionStall: () => true,
        forgetSession: () => true,
      },
      onAgentSession,
      onRuntimeSessionEstablished,
      onRuntimeSpawnFailed,
    });
    manager.register("a1");
    manager.deliver("a1", { id: "set-failure", text: "hello" });
    session.startResolver?.();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-uncommitted" });

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(onAgentSession).not.toHaveBeenCalled();
    expect(onRuntimeSessionEstablished).not.toHaveBeenCalled();
    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "resume_control_update_failed");
    expect(manager.snapshot().agents.a1.sessionId).toBeNull();
  });

  it("defers a first stall termination when the durable attempt transition fails", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const session = fakeSession("attempt-control-failure");
      session.stop = vi.fn(session.stop.bind(session));
      const onBotAuditEvent = vi.fn();
      let controlWritable = false;
      const recordSessionStall = vi.fn(() => controlWritable);
      const manager = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        timeline: {
          ...exactTimelineLifecycleStub(),
          setSession: () => true,
          resumeSessionId: () => null,
          recordSessionStall,
          clearSessionStall: () => true,
          forgetSession: () => true,
        },
        onBotAuditEvent,
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      manager.start();
      manager.register("a1");
      manager.deliver("a1", { id: "attempt-failure", text: "hello" });
      session.startResolver?.();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

      now = 100;
      await vi.advanceTimersByTimeAsync(5);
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

      controlWritable = true;
      now = 105;
      await vi.advanceTimersByTimeAsync(5);
      expect(recordSessionStall).toHaveBeenCalledTimes(2);
      expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(manager.snapshot().agents.a1).toMatchObject({
        status: "stopping",
        stalledSessionId: "sess-poison",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers a repeated stall termination and restores the exact session when fencing fails", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const session = fakeSession("fence-control-failure");
      session.stop = vi.fn(session.stop.bind(session));
      let controlWritable = false;
      const forgetSession = vi.fn(() => controlWritable);
      const manager = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        timeline: {
          ...exactTimelineLifecycleStub(),
          setSession: () => true,
          resumeSessionId: () => "sess-poison",
          resolveResumeSession: () => ({
            kind: "session",
            sessionId: "sess-poison",
            stalledSessionId: "sess-poison",
            fencedSessionId: null,
          }),
          recordSessionStall: () => true,
          clearSessionStall: () => true,
          forgetSession,
        },
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      manager.start();
      manager.register("a1");
      manager.deliver("a1", { id: "fence-failure", text: "hello" });
      session.startResolver?.();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(session.stop).not.toHaveBeenCalled();
      expect(manager.snapshot().agents.a1).toMatchObject({
        status: "running",
        sessionId: "sess-poison",
        stalledSessionId: "sess-poison",
        stoppingSince: null,
      });

      controlWritable = true;
      now = 105;
      await vi.advanceTimersByTimeAsync(5);
      expect(forgetSession).toHaveBeenCalledTimes(2);
      expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(manager.snapshot().agents.a1).toMatchObject({
        status: "stopping",
        sessionId: null,
        stalledSessionId: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the allowance consumed when its durable clear transition fails", async () => {
    const session = fakeSession("clear-control-failure");
    const clearSessionStall = vi.fn(() => false);
    const manager = createTestManager({
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      timeline: {
        ...exactTimelineLifecycleStub(),
        setSession: () => true,
        resumeSessionId: () => "sess-poison",
        resolveResumeSession: () => ({
          kind: "session",
          sessionId: "sess-poison",
          stalledSessionId: "sess-poison",
          fencedSessionId: null,
        }),
        recordSessionStall: () => true,
        clearSessionStall,
        forgetSession: () => true,
      },
    });
    manager.register("a1");
    manager.deliver("a1", { id: "clear-failure", text: "hello" });
    session.startResolver?.();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "sess-poison" });

    expect(clearSessionStall).toHaveBeenCalledWith("a1", "sess-poison");
    expect(manager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");
  });

  for (const barrierType of ["reset_session", "nap"] as const) {
    it(`aborts ${barrierType} before spawn/stop when its control transition fails`, async () => {
      const sessionFactory = vi.fn(() => fakeSession());
      const manager = createTestManager({
        sessionFactory,
        timeline: {
          ...exactTimelineLifecycleStub(),
          setSession: () => true,
          resumeSessionId: () => null,
          recordSessionStall: () => true,
          clearSessionStall: () => true,
          forgetSession: () => false,
        },
      });
      await expect(manager.resetSession("a1", {
        runtimeConfig: {
          version: 1,
          runtime: "codex",
          model: { kind: "default" },
          mode: { kind: "default" },
        },
        launchId: "control-failure",
        rewakePrompt: "rewake",
        barrierType,
      })).rejects.toThrow("resume control could not be persisted");
      expect(sessionFactory).not.toHaveBeenCalled();
      expect(manager.snapshot().agents.a1).toBeUndefined();
    });
  }

  it("allows a genuinely different server session after an exact-session fence", async () => {
    const timelineDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stall-new-session-"));
    try {
      const writer = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
      });
      writer.forgetSession("a1", "stall_recovery", "sess-poison");
      const reader = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
      });
      let launch: LaunchContext | undefined;
      const session = fakeSession("different-session");
      const manager = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
        sessionFactory: (hooks) => {
          launch = hooks.ctx;
          return bindFactorySession(hooks, session);
        },
        timeline: reader,
      });
      manager.register("a1", { sessionId: "sess-fresh" });
      manager.deliver("a1", { id: "fresh-candidate", seq: 1, text: "fresh" });
      expect(launch?.config.sessionId).toBe("sess-fresh");
      await manager.stopAll();
    } finally {
      fs.rmSync(timelineDir, { recursive: true, force: true });
    }
  });

  it("rejects a stale fenced server candidate after a newer healthy timeline session", async () => {
    const timelineDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stall-stale-after-fresh-"));
    try {
      const writer = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
      });
      writer.forgetSession("a1", "stall_recovery", "sess-poison");
      writer.setSession("a1", "sess-healthy");
      recordObservedTurn(writer, "a1", "healthy-after-fence", [{
        seq: "#1",
        channel: "/test/general",
        sender: "@tester#0001",
        content: { text: "healthy" },
        time: new Date().toISOString(),
      }]);
      const reader = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
      });
      expect(reader.resolveResumeSession("a1", "codex")).toEqual({
        kind: "session",
        sessionId: "sess-healthy",
        stalledSessionId: null,
        fencedSessionId: "sess-poison",
      });

      let launch: LaunchContext | undefined;
      const session = fakeSession("fresh-after-stale");
      const manager = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
        sessionFactory: (hooks) => {
          launch = hooks.ctx;
          return bindFactorySession(hooks, session);
        },
        timeline: reader,
      });
      manager.register("a1", { sessionId: "sess-poison" });
      manager.deliver("a1", { id: "stale-candidate", seq: 2, text: "must fresh-start" });
      expect(launch?.config.sessionId).toBeUndefined();
      await manager.stopAll();
    } finally {
      fs.rmSync(timelineDir, { recursive: true, force: true });
    }
  });

  it("a durable clean marker replenishes the allowance after manager reconstruction", async () => {
    vi.useFakeTimers();
    const timelineDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stall-clean-restart-"));
    try {
      let now = 0;
      const writer = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
        now: () => new Date(now),
      });
      writer.setSession("a1", "sess-healthy");
      recordObservedTurn(writer, "a1", "healthy-clean-marker", [{
        seq: "#1",
        channel: "/test/general",
        sender: "@tester#0001",
        content: { text: "healthy" },
        time: new Date(now).toISOString(),
      }]);
      writer.recordSessionStall("a1", "sess-healthy");
      writer.clearSessionStall("a1", "sess-healthy");

      const reader = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
        now: () => new Date(now),
      });
      const session = fakeSession("clean-restart");
      session.stop = vi.fn(session.stop.bind(session));
      const manager = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        timeline: reader,
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      manager.start();
      manager.register("a1", { sessionId: "sess-healthy" });
      manager.deliver("a1", { id: "healthy-retry", seq: 2, text: "next" });
      session.startResolver?.();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-healthy" });
      expect(manager.snapshot().agents.a1.stalledSessionId).toBeNull();

      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(manager.snapshot().agents.a1.sessionId).toBe("sess-healthy");
      expect(reader.resolveResumeSession("a1", "codex")).toEqual({
        kind: "session",
        sessionId: "sess-healthy",
        stalledSessionId: "sess-healthy",
        fencedSessionId: null,
      });
      await manager.stopAll();
    } finally {
      fs.rmSync(timelineDir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it("restores a marker-only allowance against a stale server/base session candidate", async () => {
    vi.useFakeTimers();
    const timelineDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stall-marker-only-"));
    try {
      let now = 0;
      const writer = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
        now: () => new Date(now),
      });
      writer.recordSessionStall("a1", "sess-poison");

      // Rebuild the recorder with no in-memory map and no ordinary session row.
      const reader = createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
        now: () => new Date(now),
      });
      expect(reader.resolveResumeSession("a1", "codex")).toEqual({
        kind: "none",
        stalledSessionId: "sess-poison",
        fencedSessionId: null,
      });
      const session = fakeSession("marker-only-restart");
      session.stop = vi.fn(session.stop.bind(session));
      const manager = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        timeline: reader,
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      manager.start();
      manager.register("a1", { sessionId: "sess-poison" });
      manager.deliver("a1", { id: "marker-only-wake", seq: 1, text: "resume" });
      session.startResolver?.();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
      expect(manager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");

      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(manager.snapshot().agents.a1.sessionId).toBeNull();
      expect(reader.resolveResumeSession("a1", "codex")).toEqual({
        kind: "barrier",
        type: "stall_recovery",
        forgottenSessionId: "sess-poison",
        fencedSessionId: "sess-poison",
      });
      await manager.stopAll();
    } finally {
      fs.rmSync(timelineDir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it("restores the consumed allowance after rebuilding both manager and timeline recorder", async () => {
    vi.useFakeTimers();
    const timelineDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "stall-restart-"));
    try {
      let now = 0;
      const makeRecorder = () => createTimelineRecorder({
        timelineDirFor: () => timelineDir,
        providerFor: () => "codex",
        now: () => new Date(now),
      });
      const firstSession = fakeSession("before-daemon-restart");
      firstSession.stop = vi.fn(firstSession.stop.bind(firstSession));
      const firstRecorder = makeRecorder();
      const firstManager = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, firstSession),
        timeline: firstRecorder,
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      firstManager.start();
      firstManager.register("a1", { sessionId: "sess-poison" });
      firstManager.deliver("a1", { id: "wake-before-restart", seq: 1, text: "first" });
      firstSession.startResolver?.();
      await firstSession.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
      recordObservedTurn(firstRecorder, "a1", "before-daemon-restart", [{
        seq: "#1",
        channel: "/test/general",
        sender: "@tester#0001",
        content: { text: "first" },
        time: new Date(now).toISOString(),
      }]);
      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(firstRecorder.resolveResumeSession("a1", "codex")).toEqual({
        kind: "session",
        sessionId: "sess-poison",
        stalledSessionId: "sess-poison",
        fencedSessionId: null,
      });
      await firstManager.stopAll();

      // New objects model a real daemon process restart: no AgentState or
      // recorder map survives; only the local timeline directory is reused.
      const secondSession = fakeSession("after-daemon-restart");
      secondSession.stop = vi.fn(secondSession.stop.bind(secondSession));
      const secondRecorder = makeRecorder();
      const secondManager = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
        sessionFactory: (hooks) => bindFactorySession(hooks, secondSession),
        timeline: secondRecorder,
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      secondManager.start();
      secondManager.register("a1", { sessionId: "sess-poison" });
      secondManager.deliver("a1", { id: "wake-after-restart", seq: 2, text: "second" });
      secondSession.startResolver?.();
      await secondSession.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
      expect(secondManager.snapshot().agents.a1.stalledSessionId).toBe("sess-poison");

      now = 200;
      await vi.advanceTimersByTimeAsync(5);
      expect(secondSession.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(secondManager.snapshot().agents.a1.sessionId).toBeNull();
      expect(secondRecorder.resolveResumeSession("a1", "codex")).toEqual({
        kind: "barrier",
        type: "stall_recovery",
        forgottenSessionId: "sess-poison",
        fencedSessionId: "sess-poison",
      });
      await secondManager.stopAll();
    } finally {
      fs.rmSync(timelineDir, { recursive: true, force: true });
      vi.useRealTimers();
    }
  });

  it("resumes once, then durably fences the poisoned session across every fallback source", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const sessions: FakeSession[] = [];
      const launches: LaunchContext[] = [];
      let resolution = {
        kind: "session" as const,
        sessionId: "sess-poison",
        stalledSessionId: null,
        fencedSessionId: null,
      } as
        | {
            kind: "session";
            sessionId: string;
            stalledSessionId: string | null;
            fencedSessionId: string | null;
          }
        | {
            kind: "barrier";
            type: "stall_recovery";
            forgottenSessionId: string | null;
            fencedSessionId: string | null;
          };
      const setSession = vi.fn();
      const recordSessionStall = vi.fn((_agentId: string, sessionId: string) => {
        resolution = { kind: "session", sessionId, stalledSessionId: sessionId, fencedSessionId: null };
      });
      const forgetSession = vi.fn((_agentId: string, type?: string, forgottenSessionId?: string) => {
        resolution = {
          kind: "barrier",
          type: "stall_recovery",
          forgottenSessionId: forgottenSessionId ?? null,
          fencedSessionId: forgottenSessionId ?? null,
        };
      });
      const mgr = createTestManager({
        baseContextFor: () => defaultBaseContext({ config: { sessionId: "sess-poison" } as LaunchContext["config"] }),
        sessionFactory: (hooks) => {
          launches.push(hooks.ctx);
          const session = fakeSession(`instance-${sessions.length + 1}`);
          session.stop = vi.fn(session.stop.bind(session));
          sessions.push(session);
          return bindFactorySession(hooks, session);
        },
        timeline: {
          ...exactTimelineLifecycleStub(),
          setSession,
          resumeSessionId: () => resolution.kind === "session" ? resolution.sessionId : null,
          resolveResumeSession: () => resolution,
          recordSessionStall,
          clearSessionStall: vi.fn(),
          forgetSession,
        },
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
      });
      mgr.start();
      mgr.register("a1", { sessionId: "sess-poison" });
      mgr.deliver("a1", { id: "wake-1", seq: 1, text: "first" });
      sessions[0]!.startResolver?.();
      await sessions[0]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(sessions[0]!.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(recordSessionStall).toHaveBeenCalledWith("a1", "sess-poison");
      expect(forgetSession).not.toHaveBeenCalled();

      await sessions[0]!.fire("runtime_event", { kind: "turn_end" });
      mgr.deliver("a1", { id: "wake-2", seq: 2, text: "second" });
      await sessions[0]!.fire("exit", { code: 0, reason: "requested" });
      expect(launches[1]!.config.sessionId).toBe("sess-poison");
      sessions[1]!.startResolver?.();
      await sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });

      now = 200;
      await vi.advanceTimersByTimeAsync(5);
      expect(forgetSession).toHaveBeenCalledWith("a1", "stall_recovery", "sess-poison");
      expect(mgr.snapshot().agents.a1.sessionId).toBeNull();

      // A death-rattle session event from the fenced owner must not repopulate
      // either the runtime cache or timeline after the barrier was written.
      await sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "sess-poison" });
      expect(setSession).toHaveBeenCalledTimes(2);

      // Model the next server wake still carrying its stale session id. The
      // durable barrier must also beat register(), timeline, and base config.
      mgr.register("a1", { sessionId: "sess-poison" });
      mgr.deliver("a1", { id: "wake-3", seq: 3, text: "third" });
      await sessions[1]!.fire("exit", { code: 0, reason: "requested" });
      expect(launches[2]!.config.sessionId).toBeUndefined();
      expect(sessions).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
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
    const session = fakeSession();
    const onRuntimeRawLine = vi.fn();
    const mgr = createTestManager({
      driverFor: () => driver,
      baseContextFor: () => defaultBaseContext({ agentId: "agent_a" }),
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      onRuntimeRawLine,
    });
    mgr.register("agent_a");
    mgr.deliver("agent_a", { seq: 1, text: "hello" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    stdout.write('{"vendor":"field"}\n');

    expect(onRuntimeRawLine).not.toHaveBeenCalled();
    expect(parseLine).not.toHaveBeenCalled();
  });

  it("does not attach the child stdout tap to a custom session factory", async () => {
    const session = fakeSession();
    const sessionFactory = vi.fn(() => session);
    const onRuntimeRawLine = vi.fn();
    const mgr = createTestManager({
      driverFor: () => fakeDriver("custom"),
      baseContextFor: () => defaultBaseContext({ agentId: "agent_a" }),
      sessionFactory,
      onRuntimeRawLine,
    });
    mgr.register("agent_a");
    mgr.deliver("agent_a", { seq: 1, text: "hello" });

    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(onRuntimeRawLine).not.toHaveBeenCalled();
  });
});

describe("AgentProcessManager — logging", () => {
  it("logs info on spawn start with agentId + runtime", async () => {
    const logger = stubLogger();
    const { mgr } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    expect(
      logger.calls.info.some(
        ([m, d]) => m === "spawning agent" && (d[0] as any).agentId === "a1" && (d[0] as any).runtime === "codex",
      ),
    ).toBe(true);
  });

  it("logs info on session established (session_init) with agentId/sessionId/runtime", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

    expect(
      logger.calls.info.some(
        ([m, d]) =>
          m === "agent session established" &&
          (d[0] as any).agentId === "a1" &&
          (d[0] as any).sessionId === "s1" &&
          (d[0] as any).runtime === "codex",
      ),
    ).toBe(true);
  });

  it("describes a busy wake as submitted until the logical session accepts it", async () => {
    const logger = stubLogger();
    const persistentDriver = persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
    const session = fakeSession();
    const mgr = createTestManager({
      driverFor: () => persistentDriver,
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      logger,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "start" });
    session.startResolver?.();
    await vi.waitFor(() => expect(mgr.agentActivity("a1")).toBe("running"));

    mgr.deliver("a1", { seq: 2, text: "follow" });

    expect(logger.calls.info).toEqual(expect.arrayContaining([
      ["steering message submitted to logical session", [{ agentId: "a1", mode: "busy" }]],
    ]));
    expect(logger.calls.info.some(([message]) => message === "steering message sent to running agent")).toBe(false);
  });

  it("logs warn on a pre-handshake spawn failure (ENOENT)", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("error", { code: "ENOENT" });
    await session.fire("exit");

    expect(
      logger.calls.warn.some(
        ([m, d]) => m === "spawn failed" && (d[0] as any).agentId === "a1" && (d[0] as any).reason === "ENOENT",
      ),
    ).toBe(true);
  });

  it("logs info on session ended with reason=turn_end", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });

    expect(
      logger.calls.info.some(
        ([m, d]) =>
          m === "agent session ended" && (d[0] as any).reason === "turn_end" && (d[0] as any).sessionId === "s1",
      ),
    ).toBe(true);
  });

  it("logs info on session ended with reason=exit for an ESTABLISHED session's process exit", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit");

    expect(
      logger.calls.info.some(
        ([m, d]) => m === "agent session ended" && (d[0] as any).reason === "exit" && (d[0] as any).sessionId === "s1",
      ),
    ).toBe(true);
  });

  it("does NOT log session-ended for a pre-handshake exit (already a spawn-failed warning)", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("exit");

    expect(logger.calls.info.some(([m]) => m === "agent session ended")).toBe(false);
  });

  it("logs one logical turn end without observing a backend's hidden physical exit", async () => {
    const logger = stubLogger();
    const { mgr, session } = makeManager({ logger }); // fakeDriver's lifecycle.kind is "per_turn"
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });
    const ended = logger.calls.info.filter(([m]) => m === "agent session ended");
    expect(ended).toHaveLength(1);
    expect((ended[0]![1][0] as any).reason).toBe("turn_end");
  });

});

describe("AgentProcessManager — launchId threading", () => {
  // Regression test: `doSpawn` used to leave `ctx.launchId` as whatever
  // `baseContextFor` returned (almost always undefined, since no host wires
  // it there) instead of the launchId tracked from the latest agent:wake —
  // every real spawn's voucher silently collided on cliTransport's "default"
  // fallback path, causing unrelated launches to share one credential proxy.
  it("passes the latest agent:wake's launchId into the spawned driver's LaunchContext", async () => {
    let capturedCtx: LaunchContext | undefined;
    const factory: SessionFactory = (hooks) => {
      const { ctx } = hooks;
      capturedCtx = ctx;
      return bindFactorySession(hooks, fakeSession());
    };
    const mgr = createTestManager({
      sessionFactory: factory,
      onRuntimeSpawnFailed: vi.fn(),
      onRuntimeSessionEstablished: vi.fn(),
    });
    mgr.register("a1", { launchId: "wake-launch-42" });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    expect(capturedCtx?.launchId).toBe("wake-launch-42");
  });

  it("falls back to baseContextFor's launchId when no wake launchId is tracked", async () => {
    let capturedCtx: LaunchContext | undefined;
    const factory: SessionFactory = (hooks) => {
      const { ctx } = hooks;
      capturedCtx = ctx;
      return bindFactorySession(hooks, fakeSession());
    };
    const mgr = createTestManager({
      baseContextFor: () => ({
        workingDirectory: "/tmp",
        agentId: "a1",
        launchId: "base-fallback",
        standingPrompt: "",
        config: {} as LaunchContext["config"],
        credentialProxy: {} as LaunchContext["credentialProxy"],
      }),
      sessionFactory: factory,
      onRuntimeSpawnFailed: vi.fn(),
      onRuntimeSessionEstablished: vi.fn(),
    });
    mgr.register("a1"); // no launch metadata at all
    mgr.deliver("a1", { seq: 1, text: "hello" });

    expect(capturedCtx?.launchId).toBe("base-fallback");
  });
});

describe("AgentProcessManager — session race conditions", () => {
  // Regression test: a `stop()`/`terminate_stalled` effect can race a
  // still-in-flight `session.start()` and win — its `exit` handler runs
  // first, deleting the session from the manager's map and dispatching
  // `{type: "exit"}` (FSM → idle) — all BEFORE the original `start()` call
  // finally resolves. Without an identity check, `doSpawn`'s `.then()`
  // would still unconditionally dispatch `{type: "spawned"}` afterward,
  // reviving the FSM into "running" for a session nobody tracks anymore —
  // any later wake would then just queue forever behind a dead spawn
  // instead of triggering a fresh one.
  it("a stop that races and wins against an in-flight start() does not let start()'s later resolution revive the FSM into 'running'", async () => {
    const logger = stubLogger();
    const sessions: FakeSession[] = [];
    const factory: SessionFactory = (hooks) => {
      const s = fakeSession();
      sessions.push(s);
      return bindFactorySession(hooks, s);
    };
    const mgr = createTestManager({
      sessionFactory: factory,
      logger,
    });
    mgr.register("a1");

    mgr.deliver("a1", { seq: 1, text: "hello" }); // spawns sessions[0]; start() left pending
    const session1 = sessions[0]!;

    // The race: exit fires (as it would from a stop()/terminate_stalled
    // effect) WHILE start() is still pending.
    await session1.fire("exit");
    // Only now does the slow start() finally resolve.
    session1.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();

    // A later wake must trigger a genuinely fresh spawn.
    mgr.deliver("a1", { seq: 2, text: "are you there" });

    expect(sessions).toHaveLength(2);
    const spawnLogs = logger.calls.info.filter(([m]) => m === "spawning agent");
    expect(spawnLogs).toHaveLength(2);
  });

  it.each(["reset", "model_switch"] as const)(
    "%s keeps an exit-driven replacement session when the old stop resolves late",
    async (restartKind) => {
      let now = 0;
      const oldSession = fakeSession("restart-race-old");
      const replacementSession = fakeSession("restart-race-new");
      const created: FakeSession[] = [];
      const factory: SessionFactory = () => {
        const session = created.length === 0 ? oldSession : replacementSession;
        created.push(session);
        return session;
      };
      let releaseOldStop!: () => void;
      vi.spyOn(oldSession, "stop").mockImplementation(() => new Promise((resolve) => {
        releaseOldStop = () => resolve({ status: "accepted", requestId: "restart-race-stop" });
      }));
      const mgr = createTestManager({
        sessionFactory: factory,
        now: () => now,
        resetStuckThresholdMs: 100,
      });
      const runtimeConfig: RuntimeConfig = {
        version: 1,
        runtime: "codex",
        model: { kind: "default" },
        mode: { kind: "default" },
      };
      const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

      mgr.register("a1", { runtimeConfig, launchId: "wake-launch" });
      mgr.deliver("a1", { seq: 1, text: "before restart" });
      oldSession.startResolver?.();
      await flush();
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });

      const restart = restartKind === "reset"
        ? mgr.resetSession("a1", { runtimeConfig, launchId: "restart-launch", rewakePrompt: "rewake" })
        : mgr.switchModel("a1", { runtimeConfig, launchId: "restart-launch", rewakePrompt: "rewake" });

      await oldSession.fire("exit", { reason: "requested", code: 0, signal: null });
      await flush();
      expect(created).toEqual([oldSession, replacementSession]);

      releaseOldStop();
      await restart;
      replacementSession.startResolver?.();
      await flush();
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });

      const send = vi.spyOn(replacementSession, "send");
      mgr.deliver("a1", { seq: 2, text: "after restart" });
      expect(send).toHaveBeenCalledTimes(1);
      await replacementSession.fire("runtime_event", { kind: "turn_end" });

      now = 1_000;
      const effects = (mgr as unknown as {
        dispatch(event: { type: "tick"; nowMs: number }): Array<{ type: string }>;
      }).dispatch({ type: "tick", nowMs: now });
      expect(effects.map((effect) => effect.type)).not.toContain("terminate_stalled");
      expect(effects.map((effect) => effect.type)).not.toContain("force_exit");
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false });
    },
  );

  it("does NOT double-log session-ended when the process exit follows an explicit stop/terminate_stalled", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const logger = stubLogger();
      const { mgr, session } = makeManager({ logger, now: () => currentTime, tickIntervalMs: 5, staleThresholdMs: 100 });
      mgr.start();
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

      currentTime = 200;
      await vi.advanceTimersByTimeAsync(10);
      // The stall watchdog issued session.stop() — simulate the underlying
      // process actually exiting shortly after.
      await session.fire("exit");

      const ended = logger.calls.info.filter(([m]) => m === "agent session ended");
      expect(ended).toHaveLength(1);
      expect((ended[0]![1][0] as any).reason).toBe("terminate_stalled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs info on session ended with reason=terminate_stalled from the stall watchdog", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const logger = stubLogger();
      const { mgr, session } = makeManager({ logger, now: () => currentTime, tickIntervalMs: 5, staleThresholdMs: 100 });
      mgr.start();
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

      currentTime = 200;
      await vi.advanceTimersByTimeAsync(10);

      expect(
        logger.calls.info.some(
          ([m, d]) =>
            m === "agent session ended" &&
            (d[0] as any).reason === "terminate_stalled" &&
            (d[0] as any).sessionId === "s1",
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews only the exact root lease from payload-free heartbeats and stalls when they stop", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const { mgr, session } = makeManager({ now: () => currentTime, tickIntervalMs: 5 });
      const baseSnapshot = session.snapshot.bind(session);
      session.snapshot = () => ({
        ...baseSnapshot(),
        diagnostics: {
          deliveryPhase: "working",
          turnSilence: {
            nativeIdleTimeoutMs: 80,
            daemonGraceMs: 20,
            recoveryGraceMs: 50,
            maxRecoveryExtensions: 1,
            normalBudgetMs: 100,
          },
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
          },
        },
      });
      const stop = vi.spyOn(session, "stop");
      mgr.start();
      mgr.deliver("a1", { id: "heartbeat-stall", seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await Promise.resolve();

      currentTime = 90;
      await session.pushAgentEvent({ type: "work_heartbeat", turnId: "test-turn" });
      expect(mgr.snapshot().agents.a1).toMatchObject({
        lastNativeActivityAt: 90,
        lastNativeActivityKind: "internal_progress",
        runtimePhase: "inference",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 190 });

      currentTime = 189;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();
      currentTime = 190;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("extends the 360s silence budget while agy.native subagent_progress advances and terminates once progress stops", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const { mgr, session } = makeManager({ now: () => currentTime, tickIntervalMs: 5 });
      const baseSnapshot = session.snapshot.bind(session);
      session.snapshot = () => ({
        ...baseSnapshot(),
        diagnostics: {
          deliveryPhase: "working",
          turnSilence: {
            nativeIdleTimeoutMs: 300_000,
            daemonGraceMs: 60_000,
            recoveryGraceMs: 60_000,
            maxRecoveryExtensions: 1,
            normalBudgetMs: 360_000,
          },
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
          },
        },
      });
      const stop = vi.spyOn(session, "stop");
      mgr.start();
      mgr.deliver("a1", { id: "subagent-stall-guard", seq: 1, text: "launch subagents" });
      session.startResolver?.();
      await Promise.resolve();
      await Promise.resolve();

      currentTime = 200_000;
      await session.pushAgentEvent({
        type: "internal_progress",
        turnId: "test-turn",
        source: "agy.native",
        itemType: "subagent_progress",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 560_000 });

      currentTime = 400_000;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();

      await session.pushAgentEvent({
        type: "internal_progress",
        turnId: "test-turn",
        source: "agy.native",
        itemType: "subagent_progress",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      currentTime = 759_999;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();

      currentTime = 760_000;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an active session-scoped agy turn alive past 360s on agy.acp internal_progress and terminates once silent despite running session_activity", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const traces: Array<{ recordKind: string; event: string; effects: string[]; lastNativeActivityKind?: string | null }> = [];
      const { mgr, session } = makeManager({
        now: () => currentTime,
        tickIntervalMs: 5,
        onFsmTransition: (rec) => traces.push(rec as never),
      });
      const baseSnapshot = session.snapshot.bind(session);
      session.snapshot = () => ({
        ...baseSnapshot(),
        diagnostics: {
          deliveryPhase: "working",
          turnSilence: {
            nativeIdleTimeoutMs: 300_000,
            daemonGraceMs: 60_000,
            recoveryGraceMs: 60_000,
            maxRecoveryExtensions: 1,
            normalBudgetMs: 360_000,
          },
          metrics: {
            physicalOpenCount: 1,
            turnCount: 2,
            commandAdmissionCount: 2,
            commandAdmissionLatencyTotalMs: 0,
            queueDwellCount: 0,
            queueDwellTotalMs: 0,
            sseReconnectCount: 0,
            outstandingToolUses: 0,
            resumeOutcome: "not_requested",
            terminalOwnerKind: "transport_request",
          },
        },
      });
      const stop = vi.spyOn(session, "stop");
      mgr.start();
      mgr.deliver("a1", { id: "session-scoped-liveness", seq: 1, text: "long multi-step task" });
      session.startResolver?.();
      await Promise.resolve();
      await Promise.resolve();

      currentTime = 200_000;
      await session.pushAgentEvent({
        type: "activity",
        attribution: { scope: "session" },
        kind: "tool_call",
        callId: "tool-1",
        name: "run_command",
      });
      await session.pushAgentEvent({
        type: "internal_progress",
        turnId: "test-turn",
        source: "agy.acp",
        itemType: "session_tool_call",
      });
      expect(mgr.snapshot().agents.a1).toMatchObject({
        lastProgressAt: 200_000,
        lastNativeActivityAt: 200_000,
        lastNativeActivityKind: "internal_progress",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 560_000 });

      currentTime = 400_000;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();

      await session.pushAgentEvent({
        type: "internal_progress",
        turnId: "test-turn",
        source: "agy.acp",
        itemType: "session_tool_update",
      });
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      currentTime = 600_000;
      await session.pushAgentEvent({
        type: "session_activity",
        observation: { status: "running", source: "agy.native" },
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({ nativeDeadlineAt: 760_000 });

      currentTime = 759_999;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).not.toHaveBeenCalled();

      currentTime = 760_000;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(traces.some((rec) => rec.recordKind === "fsm" && rec.effects.includes("terminate_stalled"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects stale heartbeat ownership and maps complete semantic events to typed native evidence", async () => {
    let currentTime = 0;
    const { mgr, session } = makeManager({ now: () => currentTime });
    mgr.deliver("a1", { id: "typed-evidence", seq: 1, text: "hello" });
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();
    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;

    currentTime = 40;
    internal.onAgentEvent("a1", {
      type: "work_heartbeat",
      turnId: "test-turn",
      sequence: 100,
      sessionInstanceId: "stale-epoch",
      at: currentTime,
    }, "codex", owner);
    await session.pushAgentEvent({ type: "work_heartbeat", turnId: "child-turn" });
    await session.pushAgentEvent({
      type: "diagnostic",
      turnId: "test-turn",
      severity: "info",
      source: "test",
      message: "observational only",
    });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 0,
      lastNativeActivityKind: "turn_started",
    });

    await session.pushAgentEvent({
      type: "assistant_reasoning_completed",
      turnId: "test-turn",
      text: "reasoning",
      truncated: false,
    });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 40,
      lastNativeActivityKind: "thinking",
    });
    currentTime = 50;
    await session.pushAgentEvent({
      type: "assistant_message_completed",
      turnId: "test-turn",
      text: "answer",
      truncated: false,
    });
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 50,
      lastNativeActivityKind: "text",
    });
    await mgr.stopAll();
  });

  it("does not let turn-scoped telemetry or diagnostics refresh the native silence deadline", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const { mgr, session } = makeManager({ now: () => currentTime, tickIntervalMs: 5 });
      const baseSnapshot = session.snapshot.bind(session);
      session.snapshot = () => ({
        ...baseSnapshot(),
        diagnostics: {
          deliveryPhase: "working",
          turnSilence: {
            nativeIdleTimeoutMs: 80,
            daemonGraceMs: 20,
            recoveryGraceMs: 50,
            maxRecoveryExtensions: 1,
            normalBudgetMs: 100,
          },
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
          },
        },
      });
      const stop = vi.spyOn(session, "stop");
      mgr.start();
      mgr.deliver("a1", { id: "telemetry-stall", seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await Promise.resolve();

      currentTime = 90;
      await session.pushAgentEvent({
        type: "diagnostic",
        turnId: "test-turn",
        severity: "info",
        source: "heartbeat",
        message: "still here",
      } as never);
      await session.pushAgentEvent({
        type: "rate_limits",
        turnId: "test-turn",
        source: "account",
        details: { remaining: 1 },
      } as never);
      await session.pushAgentEvent({
        type: "token_usage",
        turnId: "test-turn",
        source: "account",
        usage: {},
        details: { sampled: true },
      } as never);

      expect(mgr.snapshot().agents.a1).toMatchObject({
        lastNativeActivityAt: 0,
        lastNativeActivityKind: "turn_started",
      });
      currentTime = 100;
      await vi.advanceTimersByTimeAsync(5);
      expect(stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
      expect(mgr.snapshot().agents.a1.status).toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps backend retry activity to one bounded recovery extension", async () => {
    let currentTime = 0;
    const { mgr, session } = makeManager({ now: () => currentTime });
    const baseSnapshot = session.snapshot.bind(session);
    session.snapshot = () => ({
      ...baseSnapshot(),
      diagnostics: {
        deliveryPhase: "working",
        turnSilence: {
          nativeIdleTimeoutMs: 80,
          daemonGraceMs: 20,
          recoveryGraceMs: 50,
          maxRecoveryExtensions: 1,
          normalBudgetMs: 100,
        },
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
        },
      },
    });
    mgr.deliver("a1", { id: "retry", seq: 1, text: "hello" });
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();

    currentTime = 90;
    await session.pushAgentEvent({
      type: "recovery",
      turnId: "test-turn",
      stage: "retrying",
      source: "codex_stream",
    } as never);
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 90,
      lastNativeActivityKind: "recovery",
      runtimePhase: "recovery",
    });
    expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({
      nativeDeadlineAt: 140,
      recoveryExtensionsUsed: 1,
    });

    currentTime = 135;
    await session.pushAgentEvent({
      type: "recovery",
      turnId: "test-turn",
      stage: "recovered",
      source: "pi_auto_retry",
    } as never);
    expect(mgr.snapshot().agents.a1).toMatchObject({
      lastNativeActivityAt: 135,
      lastNativeActivityKind: "recovery",
      runtimePhase: "inference",
    });
    expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({
      nativeDeadlineAt: 235,
      recoveryExtensionsUsed: 1,
    });

    currentTime = 200;
    await session.pushAgentEvent({
      type: "recovery",
      turnId: "test-turn",
      stage: "retrying",
      source: "codex_stream",
    } as never);
    expect(mgr.snapshot().agents.a1.execution.lease).toMatchObject({
      nativeDeadlineAt: 235,
      recoveryExtensionsUsed: 1,
    });
    await mgr.stopAll();
  });

  it("turn-correlated internal progress renews the execution lease after a false terminal", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const logger = stubLogger();
      const { mgr, session } = makeManager({ logger, now: () => currentTime, tickIntervalMs: 5, staleThresholdMs: 100 });
      mgr.start();
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      currentTime = 10;
      await session.fire("runtime_event", { kind: "turn_end" });
      expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: false, idleSince: 10 });

      currentTime = 50;
      await session.fire("runtime_event", { kind: "internal_progress", source: "claude_system", itemType: "stream_event" });
      currentTime = 150;
      await session.fire("runtime_event", { kind: "internal_progress", source: "claude_system", itemType: "stream_event" });

      currentTime = 200;
      await vi.advanceTimersByTimeAsync(10);

      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", turnActive: true, idleSince: null });
      expect(logger.calls.info.some(([m, d]) => m === "agent session ended" && (d[0] as any).reason === "terminate_stalled")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs info on session ended with reason=stopped from the idle-hibernation tick", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const logger = stubLogger();
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      const factory: SessionFactory = (hooks) => bindFactorySession(hooks, session);
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: factory,
        logger,
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
      });
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });

      mgr.start();
      currentTime = 100;
      await vi.advanceTimersByTimeAsync(10);

      expect(
        logger.calls.info.some(
          ([m, d]) =>
            m === "agent session ended" && (d[0] as any).reason === "stopped" && (d[0] as any).sessionId === "s1",
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("force_exits an agent wedged in `stopping` when its stop produced no exit (batch L3 black-hole escape)", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const stopSpy = vi.fn();
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      session.stop = stopSpy; // spy: was the process asked to die?
      // A live session handle is present → force_exit takes the kill path
      // (session.stop), not the orphan-warn path.
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
        stoppingStuckThresholdMs: 100,
      });
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });
      mgr.start();

      // Idle-timeout tick → status=stopping, issues a stop. Crucially we DO NOT
      // fire the session's `exit` — the wedge: stop was requested, exit never came.
      currentTime = 100;
      await vi.advanceTimersByTimeAsync(10);
      const stopCallsAfterIdle = stopSpy.mock.calls.length; // idle-timeout stop

      // Now sit in `stopping` past the stopping-stuck threshold with NO exit.
      currentTime = 300; // 300 - 100(stoppingSince) = 200 >= 100
      await vi.advanceTimersByTimeAsync(10);

      // force_exit fired: the handler force-killed (a 2nd stop) AND dispatched a
      // synthetic exit that drove the FSM out of `stopping`.
      expect(stopSpy.mock.calls.length).toBeGreaterThan(stopCallsAfterIdle);
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
  });

  it("force_exit delegates bounded teardown to the logical session without reading a pid", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      const stopSpy = vi.fn().mockRejectedValue(new Error("stop rejected"));
      session.stop = stopSpy;
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
        stoppingStuckThresholdMs: 100,
      });
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });
      mgr.start();
      currentTime = 100;
      await vi.advanceTimersByTimeAsync(10); // → stopping

      currentTime = 300;
      await vi.advanceTimersByTimeAsync(10); // → force_exit through AgentSession.stop

      expect(stopSpy).toHaveBeenCalled();
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping"); // escaped via synthetic exit
    } finally {
      vi.useRealTimers();
    }
  });

  it("force_exit with neither session handle nor recorded pid warns and does not crash (SDK-style)", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const logger = stubLogger();
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession(); // no pid set → getter returns undefined → recorded pid stays null
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        logger,
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
        stoppingStuckThresholdMs: 100,
      });
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hello" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });
      mgr.start();
      currentTime = 100;
      await vi.advanceTimersByTimeAsync(10); // → stopping
      (mgr as unknown as { sessions: Map<string, unknown> }).sessions.delete("a1"); // no handle
      currentTime = 300;
      await vi.advanceTimersByTimeAsync(10); // → force_exit: no session, no pid

      // Warned about the unkillable orphan, and still escaped stopping (no crash).
      expect(logger.calls.warn.some(([m]) => typeof m === "string" && m.includes("logical session handle is already absent"))).toBe(true);
      expect(mgr.snapshot().agents["a1"]?.status).not.toBe("stopping");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AgentProcessManager — onAgentActivity (derived activity reporting)", () => {
  it.each(["turn-before-spawn", "spawn-before-turn"] as const)(
    "publishes one running edge without a transient idle when admission order is %s",
    async (order) => {
      const session = fakeSession(`activity-${order}`);
      const onAgentActivity = vi.fn();
      const mgr = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        onAgentActivity,
      });
      const dispatch = (event: Record<string, unknown>) => (
        mgr as unknown as { dispatch(value: unknown): void }
      ).dispatch(event);

      mgr.register("a1");
      mgr.deliver("a1", { id: "root", text: "hello" });
      expect(onAgentActivity.mock.calls.map((call) => call[0])).toEqual([
        { agentId: "a1", state: "starting" },
      ]);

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

      expect(onAgentActivity.mock.calls.map((call) => call[0])).toEqual([
        { agentId: "a1", state: "starting" },
        { agentId: "a1", state: "running" },
      ]);
    },
  );

  it("fires exactly once per real derived transition — the turn_end→idle transition fires once, not re-fired while the FSM stays running until hibernation", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const persistentDriver = persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
      const session = fakeSession();
      const factory: SessionFactory = (hooks) => bindFactorySession(hooks, session);
      const onAgentActivity = vi.fn();
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: factory,
        onAgentActivity,
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
      });
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hello" }); // idle -> starting
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" }); // spawned -> running
      await session.fire("runtime_event", { kind: "turn_end" }); // running,turnActive=false -> derived idle

      mgr.start();
      currentTime = 100; // past idleTimeoutMs — FSM flips running->stopping via hibernation
      await vi.advanceTimersByTimeAsync(10);

      // turn_end's derived "idle" already fired once; the later hibernation
      // stop flips the raw FSM status to "stopping" — a real derived
      // transition too — but must NOT re-fire a second "idle".
      expect(onAgentActivity.mock.calls.map((c) => c[0])).toEqual([
        { agentId: "a1", state: "starting" },
        { agentId: "a1", state: "running" },
        { agentId: "a1", state: "idle" },
        { agentId: "a1", state: "stopping" },
      ]);
      expect(onAgentActivity.mock.calls.filter((c) => c[0].state === "idle")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("full cycle on a persistent agent — wake, spawned, turn_end, re-wake, turn_end — fires the right derived state at each step", async () => {
    const persistentDriver = persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
    const session = fakeSession();
    const factory: SessionFactory = (hooks) => bindFactorySession(hooks, session);
    const onAgentActivity = vi.fn();
    const mgr = createTestManager({
      driverFor: () => persistentDriver,
      sessionFactory: factory,
      onAgentActivity,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hello" }); // idle -> starting
    session.startResolver?.();
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" }); // -> running
    await session.fire("runtime_event", { kind: "turn_end" }); // -> idle (derived)

    mgr.deliver("a1", { seq: 2, text: "second turn" }); // re-wake: running,turnActive=false -> running
    await session.fire("runtime_event", { kind: "turn_end" }); // -> idle again

    expect(onAgentActivity.mock.calls.map((c) => c[0])).toEqual([
      { agentId: "a1", state: "starting" },
      { agentId: "a1", state: "running" },
      { agentId: "a1", state: "idle" },
      { agentId: "a1", state: "running" },
      { agentId: "a1", state: "idle" },
    ]);
  });

  it("liveAgentActivities / agentActivity report the DERIVED state (running while a turn is in flight, idle once it ends) — the level-triggered source for resync + heartbeat re-assert", async () => {
    const persistentDriver = persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
    const session = fakeSession();
    const mgr = createTestManager({
      driverFor: () => persistentDriver,
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
    });
    mgr.register("a1");
    // register alone: known but not running ⇒ idle.
    expect(mgr.agentActivity("a1")).toBe("idle");

    mgr.deliver("a1", { seq: 1, text: "hello" });
    session.startResolver?.();
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" }); // -> running, turnActive
    expect(mgr.agentActivity("a1")).toBe("running");
    expect(mgr.liveAgentActivities()).toEqual([{ agentId: "a1", state: "running" }]);

    await session.fire("runtime_event", { kind: "turn_end" }); // running, !turnActive, empty inbox -> idle
    expect(mgr.agentActivity("a1")).toBe("idle");
    expect(mgr.liveAgentActivities()).toEqual([{ agentId: "a1", state: "idle" }]);

    // Unknown agent has no derivable activity.
    expect(mgr.agentActivity("nope")).toBeNull();
  });

  it("a tick that stalls/hibernates two different agents at once fires onAgentActivity for both", async () => {
    vi.useFakeTimers();
    try {
      let currentTime = 0;
      const persistentDriver = persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "direct" });
      const sessionA = fakeSession();
      const sessionB = fakeSession();
      const factory: SessionFactory = (hooks) => bindFactorySession(
        hooks,
        hooks.agentId === "a1" ? sessionA : sessionB,
      );
      const onAgentActivity = vi.fn();
      const mgr = new AgentProcessManager({
        driverFor: () => persistentDriver,
        baseContextFor: (agentId: string) => ({
          workingDirectory: "/tmp",
          agentId,
          standingPrompt: "",
          config: {} as LaunchContext["config"],
          credentialProxy: {} as LaunchContext["credentialProxy"],
        }),
        sessionFactory: factory,
        onAgentActivity,
        now: () => currentTime,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
      });
      mgr.register("a1");
      mgr.register("b1");
      mgr.deliver("a1", { seq: 1, text: "hello" });
      mgr.deliver("b1", { seq: 1, text: "hello" });
      sessionA.startResolver?.();
      sessionB.startResolver?.();
      await Promise.resolve();
      await sessionA.fire("runtime_event", { kind: "session_init", sessionId: "sa" });
      await sessionA.fire("runtime_event", { kind: "turn_end" });
      await sessionB.fire("runtime_event", { kind: "session_init", sessionId: "sb" });
      await sessionB.fire("runtime_event", { kind: "turn_end" });
      onAgentActivity.mockClear();

      mgr.start();
      currentTime = 100; // both past idleTimeoutMs
      await vi.advanceTimersByTimeAsync(10);

      // Hibernation flips both agents' FSM status to "stopping" in the SAME
      // tick — the derived value changes for both (idle -> stopping), so a
      // single dispatch must fire onAgentActivity for each independently.
      expect(onAgentActivity.mock.calls.map((c) => c[0])).toEqual(
        expect.arrayContaining([
          { agentId: "a1", state: "stopping" },
          { agentId: "b1", state: "stopping" },
        ]),
      );
      expect(onAgentActivity).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("register alone (no wake) never fires onAgentActivity", async () => {
    const onAgentActivity = vi.fn();
    const mgr = createTestManager({
      sessionFactory: (hooks) => bindFactorySession(hooks, fakeSession()),
      onAgentActivity,
    });
    mgr.register("a1");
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

describe("AgentProcessManager — bot audit event emission", () => {
  it("contains audit observer failures for completed text and tool-start events", async () => {
    const logger = stubLogger();
    const onBotAuditEvent = vi.fn(() => { throw new Error("observer failed"); });
    const { mgr, session } = makeManager({ logger, onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await expect(session.fire("runtime_event", { kind: "text", text: "completed text" })).resolves.toBeUndefined();
    await expect(session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/x" } })).resolves.toBeUndefined();
    expect(logger.calls.debug.map(([message]) => message)).toEqual(expect.arrayContaining([
      "audit emit failed (text)", "audit emit failed (tool_call)",
    ]));
  });

  it("emits completed text with source truncation metadata", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.pushAgentEvent({ type: "assistant_message_completed", turnId: "test-turn", text: "hello", truncated: true });
    expect(onBotAuditEvent).toHaveBeenCalledWith("a1", {
      kind: "text", payload: { text: "hello", truncated: true, chars: 5 },
    }, expect.objectContaining({ sessionId: null, launchId: null }));
  });

  it("uploads only one bounded row per nonempty completed text and never uploads thinking", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await session.fire("runtime_event", { kind: "text", text: "" });
    await session.fire("runtime_event", { kind: "thinking", text: "local reasoning only" });
    await session.fire("runtime_event", { kind: "text", text: "€".repeat(400) });
    await session.fire("runtime_event", { kind: "text", text: "" });
    expect(onBotAuditEvent.mock.calls.map(([, event]) => event)).toEqual([
      { kind: "text", payload: { text: "€".repeat(341), truncated: true, chars: 400 } },
    ]);
  });

  it("emits `tool_call` with canonical name + resolved target", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/etc/passwd" } });

    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "tool_call", payload: { name: "read", target: "/etc/passwd" } },
      expect.objectContaining({ sessionId: null, launchId: null })
    );
  });

  it("scrubs secrets and tokens from bot:audit_event text and tool_call.target while preserving file paths and Alook refs (RedTeam #14 / P1-4)", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", {
      kind: "text",
      text: "Posted in /Alook#5620/general after reading /src/app.ts with Authorization: Bearer super_secret_tok and OPENAI_API_KEY=sk-proj-abc123456 and https://alice:hunter2@api.example.test/v1",
    });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Bash",
      input: { command: "curl -H 'Authorization: Bearer topsecret99' https://api.example.test/v1?token=leaked123" },
    });

    const events = onBotAuditEvent.mock.calls.map(([, ev]) => ev as { kind: string; payload: { text?: string; target?: string } });
    const textEvent = events.find((e) => e.kind === "text");
    const toolEvent = events.find((e) => e.kind === "tool_call");
    expect(textEvent?.payload.text).not.toContain("super_secret_tok");
    expect(textEvent?.payload.text).not.toContain("sk-proj-abc123456");
    expect(textEvent?.payload.text).not.toContain("hunter2");
    expect(textEvent?.payload.text).toContain("/Alook#5620/general");
    expect(textEvent?.payload.text).toContain("/src/app.ts");
    expect(textEvent?.payload.text).toContain("[redacted");
    expect(toolEvent?.payload.target).not.toContain("topsecret99");
    expect(toolEvent?.payload.target).not.toContain("leaked123");
    expect(toolEvent?.payload.target).toContain("[redacted");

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
    expect(scrubAuditSecrets(repeatedUnmatched)).toBe(repeatedUnmatched);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("carries sessionId (populated after session_init) into the context arg", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s_abc" });
    await session.fire("runtime_event", { kind: "tool_call", name: "Read", input: { file_path: "/x" } });

    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      { kind: "tool_call", payload: { name: "read", target: "/x" } },
      { sessionId: "s_abc", launchId: null }
    );
  });

  it("DROPS bash-family tool_call whose command is `alook <sub>` for BOTH capitalized and lowercase names", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Bash",
      input: { command: "alook inbox pull --max 5" },
    });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "bash",
      input: { command: "  alook message send @gus hi" },
    });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Bash",
      input: { command: "alook" },
    });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "shell",
      input: { command: "alook inbox pull" },
    });

    const bashCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "tool_call"
    );
    expect(bashCalls).toHaveLength(0);
  });

  it("EMITS bash tool_call for non-alook shell work with canonical `bash` name + target", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "rm -rf /tmp/xxx" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "bash", input: { command: "sed -i '' '/pattern/d' todo.md" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "echo -n > todo.md" } });

    const bashCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "tool_call"
    );
    expect(bashCalls).toHaveLength(3);
    for (const call of bashCalls) {
      expect((call![1] as { payload: { name: string } }).payload.name).toBe("bash");
    }
    expect((bashCalls[0]![1] as { payload: { target?: string } }).payload.target).toBe("rm -rf /tmp/xxx");
    expect((bashCalls[1]![1] as { payload: { target?: string } }).payload.target).toBe("sed -i '' '/pattern/d' todo.md");
    expect((bashCalls[2]![1] as { payload: { target?: string } }).payload.target).toBe("echo -n > todo.md");
  });

  it("truncates a long Bash target to <= 200 chars with an ellipsis", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    const long = "echo " + "x".repeat(400);
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: long } });

    const [call] = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "tool_call",
    );
    const target = (call![1] as { payload: { target?: string } }).payload.target!;
    expect(target.length).toBeLessThanOrEqual(200);
    expect(target.endsWith("…")).toBe(true);
  });

  it("emits bash tool_call without `target` when input has no command string", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: {} });

    const [call] = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "tool_call",
    );
    expect((call![1] as { payload: unknown }).payload).toEqual({ name: "bash" });
  });

  it("canonicalizes tool names on tool_calls (Edit → edit, MultiEdit → edit, Grep → grep, Glob → glob) with resolved target", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Edit", input: { file_path: "/x" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Write", input: { file_path: "/y" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "MultiEdit", input: { file_path: "/z" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Grep", input: { pattern: "TODO" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Glob", input: { pattern: "**/*.ts" } });

    const payloads = onBotAuditEvent.mock.calls
      .filter(([, ev]) => (ev as { kind?: string })?.kind === "tool_call")
      .map(([, ev]) => (ev as { payload: { name: string; target?: string } }).payload);
    expect(payloads).toEqual([
      { name: "edit", target: "/x" },
      { name: "write", target: "/y" },
      { name: "edit", target: "/z" },
      { name: "grep", target: "TODO" },
      { name: "glob", target: "**/*.ts" },
    ]);
  });

  it("does not upload thinking or lifecycle-only events", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "thinking", text: "local reasoning" });
    await session.fire("runtime_event", { kind: "turn_end" });

    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("payload never contains extra fields beyond {name, target?} (T11)", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Edit", input: { file_path: "/x", oldText: "a", newText: "b", edits: [] } });
    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "rm x", stdin: "secret" } });

    const payloads = onBotAuditEvent.mock.calls
      .filter(([, ev]) => (ev as { kind?: string })?.kind === "tool_call")
      .map(([, ev]) => (ev as { payload: Record<string, unknown> }).payload);
    for (const p of payloads) {
      const keys = Object.keys(p);
      for (const k of keys) expect(["name", "target"]).toContain(k);
    }
  });
});

describe("AgentProcessManager — error audit emission", () => {
  it("emits an `error` row on a pre-handshake exit (spawn scope)", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("exit");

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    expect((errCalls[0]![1] as { payload: { scope: string; code: string } }).payload).toEqual(
      expect.objectContaining({ scope: "spawn", code: "pre_handshake_exit" }),
    );
  });

  it("emits an `error` row for a runtime `{kind:'error'}` event (runtime scope) and does NOT count it as progress", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    // Establish first so the error is session-level (runtime), not spawn.
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", {
      kind: "error",
      code: "codex.server_overloaded",
      message: "rate limited: 429 Too Many Requests",
    });

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    const payload = (errCalls[0]![1] as { payload: { scope: string; code: string; message: string } }).payload;
    expect(payload.scope).toBe("runtime");
    expect(payload.code).toBe("codex.server_overloaded");
    expect(payload.message).toContain("429");
  });

  it("falls back to runtime_error when a driver error code is not audit-safe", () => {
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });
    const internal = mgr as unknown as {
      activeSpawnState: Map<string, { superseded: boolean }>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: { superseded: boolean }): void;
    };
    mgr.deliver("a1", { seq: 1, text: "hello" });
    const owner = internal.activeSpawnState.get("a1")!;
    internal.onAgentEvent("a1", {
      type: "session_failed",
      error: {
        category: "process",
        code: "secret/provider/value",
        message: "failed",
        retryable: true,
      },
      sequence: 1,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    }, "codex", owner);

    expect(onBotAuditEvent).toHaveBeenCalledWith(
      "a1",
      expect.objectContaining({
        kind: "error",
        payload: expect.objectContaining({ code: "runtime_error" }),
      }),
      expect.anything(),
    );
  });

  it("emits the failed turn result message as a runtime error", () => {
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });
    fireManagedTurnFailure(mgr, "turn failed after the provider stopped");

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    expect((errCalls[0]![1] as { payload: { message: string } }).payload.message)
      .toContain("turn failed after the provider stopped");
  });

  it("does NOT emit a `runtime_error` row for the death rattle of a session an intentional kill superseded", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    // Establish, then enter the reset/nap kill window before the dying
    // process fires its interrupted-turn "death rattle" error. `markResetting`
    // marks THIS live session's per-session state `superseded`, so the gate
    // suppresses its rattle by session identity (not the agent-level reset
    // flag) — the reborn session, a fresh state, would still surface its own.
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    mgr.markResetting("a1");
    await session.fire("runtime_event", { kind: "error", message: "turn interrupted" });

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(0);
  });

  it("DOES emit a `runtime_error` for a REBORN (non-superseded) session's error even while the agent's reset window is still open — batch C reader-C fix", async () => {
    // Batch C keeps `resetting` open across the respawn until the reborn
    // process reaches `running`, so the reborn session is live while the reset
    // window is still open. Gating the audit on the agent-level reset window
    // would swallow the reborn session's OWN genuine error. The gate instead
    // keys on per-session identity: only a SUPERSEDED (outgoing/killed)
    // session's rattle is suppressed. A reborn session gets a fresh state
    // (`superseded=false`), so its real error must SURFACE.
    //
    // The fake harness reuses one session object; we assert the gate's
    // behavior directly by driving the typed event consumer with the reborn session's
    // (non-superseded) identity — mirroring what the real per-session
    // subscriber closure passes.
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });

    // Reborn session identity → superseded=false (the subscriber passes its own
    // session state's flag). A genuine startup error must be audited.
    fireManagedError(mgr, "reborn hit a rate limit", false);

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    expect((errCalls[0]![1] as { payload: { message: string } }).payload.message).toContain("rate limit");
  });

  it("does NOT emit for a SUPERSEDED session's death rattle (the outgoing session an intentional kill interrupted) — batch C reader-C fix", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr } = makeManager({ onBotAuditEvent });
    // Superseded session identity → its interrupted-turn error is teardown
    // noise, suppressed regardless of the agent's status.
    fireManagedError(mgr, "turn interrupted", true);

    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(0);
  });

  it("adds a stuck-reset correlation trace for a reborn error while the reset window is wedged without suppressing the error", async () => {
    // Additive stuck-reset diagnostics must preserve a reborn session's original audit error.
    let clock = 0;
    const onBotAuditEvent = vi.fn();
    const logger = stubLogger();
    const { mgr } = makeManager({ onBotAuditEvent, logger, now: () => clock, resetStuckThresholdMs: 100 });

    // Put the agent into a reset window that has aged past the threshold.
    mgr.deliver("a1", { seq: 1, text: "hello" });
    clock = 10;
    mgr.markResetting("a1"); // resetting=true, resettingSince=10
    clock = 200; // now - resettingSince = 190 >= 100 → stuck

    // Reborn (superseded=false) error fires while the window is wedged.
    fireManagedError(mgr, "reborn hit a rate limit", false);

    // Additional tracing must not suppress the original error.
    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    // AND the correlation trace fired.
    expect(logger.calls.warn.some(([m]) => m === "runtime error during a stuck reset window")).toBe(true);
  });

  it("does NOT add the stuck-reset trace for a reborn error when the reset window is NOT stuck (batch D)", async () => {
    let clock = 0;
    const onBotAuditEvent = vi.fn();
    const logger = stubLogger();
    const { mgr } = makeManager({ onBotAuditEvent, logger, now: () => clock, resetStuckThresholdMs: 100 });

    mgr.deliver("a1", { seq: 1, text: "hello" });
    clock = 10;
    mgr.markResetting("a1"); // resettingSince=10
    clock = 50; // now - resettingSince = 40 < 100 → NOT stuck

    fireManagedError(mgr, "reborn hit a rate limit", false);

    // Error still surfaces (it's a real reborn error), but no stuck-reset trace.
    expect(onBotAuditEvent.mock.calls.filter(([, ev]) => (ev as { kind?: string })?.kind === "error")).toHaveLength(1);
    expect(logger.calls.warn.some(([m]) => m === "runtime error during a stuck reset window")).toBe(false);
  });

  it("scrubs secrets and caps an error message before it becomes an audit row", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", {
      kind: "error",
      message: `auth failed sk-ant-abc123DEF456 OPENAI_API_KEY=provider-secret {"apiKey":"json-secret"} Authorization: Basic basic-secret at /Users/Alice Smith/private key.json?token=query-secret\n${"x".repeat(3_000)}`,
    });

    const errCall = onBotAuditEvent.mock.calls.find(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    const message = (errCall![1] as { payload: { message: string } }).payload.message;
    expect(message).not.toMatch(/sk-ant-abc123DEF456|provider-secret|json-secret|basic-secret|Alice Smith|private key|query-secret/);
    expect(message).toContain("[redacted-token]");
    expect(message).toHaveLength(1_000);
    expect(message.length).toBeLessThanOrEqual(2_000);
  });
});

describe("AgentProcessManager — handshake watchdog", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("terminates a session that never handshakes, emits an `error` row, and returns the FSM to idle", async () => {
    const onBotAuditEvent = vi.fn();
    const session = fakeSession();
    const stopSpy = vi.fn(() => session.fire("exit", { reason: "requested" }));
    session.stop = stopSpy as never;
    const onRuntimeSpawnFailed = vi.fn();
    const mgr = createTestManager({
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      onRuntimeSpawnFailed,
      onBotAuditEvent: onBotAuditEvent as never,
      handshakeTimeoutMs: 1000,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hello" });

    // start() resolves → `spawned` dispatched → watchdog armed. Drain microtasks.
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(mgr.snapshot().agents["a1"]?.status).toBe("running");

    // No handshake ever arrives; the deadline elapses.
    await vi.advanceTimersByTimeAsync(1000);

    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "handshake_timeout");
    expect(stopSpy).toHaveBeenCalledTimes(1);
    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(1);
    expect((errCalls[0]![1] as { payload: { scope: string } }).payload.scope).toBe("handshake_timeout");
    // FSM returned to idle so a subsequent wake can retry.
    expect(mgr.snapshot().agents["a1"]?.status).toBe("idle");
  });

  it("does NOT fire when the handshake arrives before the deadline", async () => {
    const onBotAuditEvent = vi.fn();
    const stopSpy = vi.fn();
    const session = fakeSession();
    session.stop = stopSpy as never;
    const onRuntimeSpawnFailed = vi.fn();
    const mgr = createTestManager({
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      onRuntimeSpawnFailed,
      onBotAuditEvent: onBotAuditEvent as never,
      handshakeTimeoutMs: 1000,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hello" });
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();

    // Handshake lands well within the window.
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    vi.advanceTimersByTime(1000);

    expect(onRuntimeSpawnFailed).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
    const errCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "error",
    );
    expect(errCalls).toHaveLength(0);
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
  it("Anthropic Bash + non-alook command yields {name: 'bash', target, suppressed: false}", async () => {
    expect(extractToolAudit("Bash", { command: "rm -rf tmp" })).toEqual({
      name: "bash",
      target: "rm -rf tmp",
      suppressed: false,
    });
  });
  it("pi lowercase bash + non-alook command yields the same shape", async () => {
    expect(extractToolAudit("bash", { command: "sed -i '' '/x/d' todo.md" })).toEqual({
      name: "bash",
      target: "sed -i '' '/x/d' todo.md",
      suppressed: false,
    });
  });
  it("suppresses alook invocations for capitalized Bash", async () => {
    expect(extractToolAudit("Bash", { command: "alook inbox pull" }).suppressed).toBe(true);
  });
  it("suppresses alook invocations for lowercase bash (pi)", async () => {
    expect(extractToolAudit("bash", { command: "alook" }).suppressed).toBe(true);
  });
  it("suppresses even with leading whitespace (raw command trimmed for the check)", async () => {
    expect(extractToolAudit("Bash", { command: "  alook  message send" }).suppressed).toBe(true);
  });
  it("codex shell (string command) — driver already unwrapped params.item", async () => {
    expect(extractToolAudit("shell", { command: "pnpm test" })).toEqual({
      name: "bash",
      target: "pnpm test",
      suppressed: false,
    });
  });
  it("codex shell (array command) — joined with spaces, noisy-but-honest form", async () => {
    expect(extractToolAudit("shell", { command: ["bash", "-lc", "rm -rf tmp"] })).toEqual({
      name: "bash",
      target: "bash -lc rm -rf tmp",
      suppressed: false,
    });
  });
  it("codex shell array wrapping `alook …` inside `bash -lc` does NOT suppress — outer shell is real work", async () => {
    const out = extractToolAudit("shell", { command: ["bash", "-lc", "alook inbox pull"] });
    expect(out.suppressed).toBe(false);
    expect(out.name).toBe("bash");
    expect(out.target).toBe("bash -lc alook inbox pull");
  });
});

describe("extractToolAudit — file-target class", () => {
  it("Anthropic Read → file_path", async () => {
    expect(extractToolAudit("Read", { file_path: "/etc/passwd" })).toEqual({
      name: "read",
      target: "/etc/passwd",
      suppressed: false,
    });
  });
  it("pi read → path", async () => {
    expect(extractToolAudit("read", { path: "AGENTS.md" })).toEqual({
      name: "read",
      target: "AGENTS.md",
      suppressed: false,
    });
  });
  it("Edit picks file_path, ignoring other keys", async () => {
    expect(extractToolAudit("Edit", { file_path: "src/foo.ts", oldText: "x", newText: "y" })).toEqual({
      name: "edit",
      target: "src/foo.ts",
      suppressed: false,
    });
  });
  it("pi edit → path", async () => {
    expect(extractToolAudit("edit", { path: "plans/x.md", edits: [] })).toEqual({
      name: "edit",
      target: "plans/x.md",
      suppressed: false,
    });
  });
  it("Write / pi write → file_path / path", async () => {
    expect(extractToolAudit("Write", { file_path: "x.md", content: "..." }).target).toBe("x.md");
    expect(extractToolAudit("write", { path: "x.md", content: "..." }).target).toBe("x.md");
  });
  it("MultiEdit → edit + file_path (semantic collapse)", async () => {
    expect(extractToolAudit("MultiEdit", { file_path: "x.ts", edits: [] })).toEqual({
      name: "edit",
      target: "x.ts",
      suppressed: false,
    });
  });
  it("NotebookEdit → notebook_path", async () => {
    expect(extractToolAudit("NotebookEdit", { notebook_path: "nb.ipynb" })).toEqual({
      name: "notebook_edit",
      target: "nb.ipynb",
      suppressed: false,
    });
  });
  it("LS → path", async () => {
    expect(extractToolAudit("LS", { path: "src/" })).toEqual({
      name: "ls",
      target: "src/",
      suppressed: false,
    });
  });
  it("codex file_change → edit + adapter-flattened ordered paths", async () => {
    expect(extractToolAudit("file_change", { path: "a.ts, b.ts" })).toEqual({
      name: "edit",
      target: "a.ts, b.ts",
      suppressed: false,
    });
  });
});

describe("extractToolAudit — pattern class", () => {
  it("Grep with pattern + path picks pattern", async () => {
    expect(extractToolAudit("Grep", { pattern: "TODO", path: "src/" }).target).toBe("TODO");
  });
  it("pi grep with pattern only", async () => {
    expect(extractToolAudit("grep", { pattern: "TODO" }).target).toBe("TODO");
  });
  it("Glob picks pattern", async () => {
    expect(extractToolAudit("Glob", { pattern: "**/*.tsx" }).target).toBe("**/*.tsx");
  });
  it("find picks pattern", async () => {
    expect(extractToolAudit("find", { pattern: "*.ts", path: "src" }).target).toBe("*.ts");
  });
  it("grep falls back to path when no pattern is set", async () => {
    expect(extractToolAudit("grep", { path: "src" }).target).toBe("src");
  });
});

describe("extractToolAudit — fallthrough / MCP / web", () => {
  it("WebFetch → url", async () => {
    expect(extractToolAudit("WebFetch", { url: "https://example.com" })).toEqual({
      name: "web_fetch",
      target: "https://example.com",
      suppressed: false,
    });
  });
  it("mcp_search stays as mcp_search + query target", async () => {
    expect(extractToolAudit("mcp_search", { query: "foo" })).toEqual({
      name: "mcp_search",
      target: "foo",
      suppressed: false,
    });
  });
  it("web_search → query", async () => {
    expect(extractToolAudit("web_search", { query: "cats" })).toEqual({
      name: "web_search",
      target: "cats",
      suppressed: false,
    });
  });
  it("collab_tool_call → name (from input.name)", async () => {
    expect(extractToolAudit("collab_tool_call", { name: "x" }).target).toBe("x");
  });
  it("TodoWrite → no target", async () => {
    expect(extractToolAudit("TodoWrite", { todos: [] })).toEqual({
      name: "todo_write",
      suppressed: false,
    });
  });
  it("Unknown tool falls through as lowercased name + no target", async () => {
    expect(extractToolAudit("Frobnicate", {})).toEqual({
      name: "frobnicate",
      suppressed: false,
    });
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
  it("matches the `$ALOOK_CLI` env-var form the system prompt now teaches", async () => {
    expect(isAlookShellInvocation("$ALOOK_CLI inbox pull")).toBe(true);
    expect(isAlookShellInvocation("${ALOOK_CLI} message send")).toBe(true);
    expect(isAlookShellInvocation("$ALOOK_CLI")).toBe(true);
    expect(isAlookShellInvocation("  $ALOOK_CLI nap")).toBe(true);
  });
  it("does NOT match commands that merely mention alook", async () => {
    expect(isAlookShellInvocation("rm alook.log")).toBe(false);
    expect(isAlookShellInvocation("echo alook")).toBe(false);
    expect(isAlookShellInvocation("alookalike")).toBe(false);
    // A different env var that merely starts with the same prefix must not match.
    expect(isAlookShellInvocation("$ALOOK_CLIENT foo")).toBe(false);
  });
  it("returns false for missing input", async () => {
    expect(isAlookShellInvocation(undefined)).toBe(false);
    expect(isAlookShellInvocation("")).toBe(false);
  });
});

describe("extractToolAudit — driver coverage matrix", () => {
  const cases: Array<{ driver: string; rawName: string; rawInput: unknown; expected: { name: string; target?: string; suppressed: boolean } }> = [
    { driver: "claude", rawName: "Bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "claude", rawName: "Read", rawInput: { file_path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "claude", rawName: "Edit", rawInput: { file_path: "/x" }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "claude", rawName: "MultiEdit", rawInput: { file_path: "/y" }, expected: { name: "edit", target: "/y", suppressed: false } },
    { driver: "claude", rawName: "Write", rawInput: { file_path: "/x" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "claude", rawName: "Grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },
    { driver: "claude", rawName: "Glob", rawInput: { pattern: "**/*" }, expected: { name: "glob", target: "**/*", suppressed: false } },
    { driver: "claude", rawName: "LS", rawInput: { path: "/src" }, expected: { name: "ls", target: "/src", suppressed: false } },
    { driver: "claude", rawName: "NotebookEdit", rawInput: { notebook_path: "nb.ipynb" }, expected: { name: "notebook_edit", target: "nb.ipynb", suppressed: false } },
    { driver: "claude", rawName: "WebSearch", rawInput: { query: "cats" }, expected: { name: "web_search", target: "cats", suppressed: false } },
    { driver: "claude", rawName: "WebFetch", rawInput: { url: "https://x" }, expected: { name: "web_fetch", target: "https://x", suppressed: false } },
    { driver: "claude", rawName: "TodoWrite", rawInput: { todos: [] }, expected: { name: "todo_write", suppressed: false } },

    { driver: "cursor", rawName: "Bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },

    { driver: "pi", rawName: "bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "pi", rawName: "read", rawInput: { path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "pi", rawName: "edit", rawInput: { path: "/x", edits: [] }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "pi", rawName: "write", rawInput: { path: "/x", content: "" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "pi", rawName: "grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },
    { driver: "pi", rawName: "find", rawInput: { pattern: "*.ts" }, expected: { name: "find", target: "*.ts", suppressed: false } },
    { driver: "pi", rawName: "ls", rawInput: { path: "/src" }, expected: { name: "ls", target: "/src", suppressed: false } },

    { driver: "codex", rawName: "shell", rawInput: { command: "pnpm test" }, expected: { name: "bash", target: "pnpm test", suppressed: false } },
    { driver: "codex", rawName: "shell", rawInput: { command: ["bash", "-lc", "rm tmp"] }, expected: { name: "bash", target: "bash -lc rm tmp", suppressed: false } },
    { driver: "codex", rawName: "file_change", rawInput: { path: "a.ts, b.ts" }, expected: { name: "edit", target: "a.ts, b.ts", suppressed: false } },
    { driver: "codex", rawName: "web_search", rawInput: { query: "cats" }, expected: { name: "web_search", target: "cats", suppressed: false } },
    { driver: "codex", rawName: "mcp_search", rawInput: { query: "foo" }, expected: { name: "mcp_search", target: "foo", suppressed: false } },
    { driver: "codex", rawName: "collab_tool_call", rawInput: { name: "x" }, expected: { name: "collab_tool_call", target: "x", suppressed: false } },

    { driver: "generic-json", rawName: "bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "generic-json", rawName: "read", rawInput: { path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "generic-json", rawName: "edit", rawInput: { file_path: "/x" }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "generic-json", rawName: "write", rawInput: { path: "/x" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "generic-json", rawName: "grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },

    { driver: "generic-lowercase", rawName: "bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "generic-lowercase", rawName: "read", rawInput: { path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "generic-lowercase", rawName: "edit", rawInput: { file_path: "/x" }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "generic-lowercase", rawName: "write", rawInput: { path: "/x" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "generic-lowercase", rawName: "grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },

    { driver: "opencode", rawName: "bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "opencode", rawName: "read", rawInput: { file_path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "opencode", rawName: "edit", rawInput: { file_path: "/x" }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "opencode", rawName: "write", rawInput: { file_path: "/x" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "opencode", rawName: "grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },

    { driver: "generic-string-input", rawName: "bash", rawInput: '{"command":"rm tmp"}', expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "generic-file-path", rawName: "bash", rawInput: { command: "rm tmp" }, expected: { name: "bash", target: "rm tmp", suppressed: false } },
    { driver: "generic-file-path", rawName: "read", rawInput: { file_path: "/x" }, expected: { name: "read", target: "/x", suppressed: false } },
    { driver: "generic-file-path", rawName: "edit", rawInput: { file_path: "/x" }, expected: { name: "edit", target: "/x", suppressed: false } },
    { driver: "generic-file-path", rawName: "write", rawInput: { file_path: "/x" }, expected: { name: "write", target: "/x", suppressed: false } },
    { driver: "generic-file-path", rawName: "grep", rawInput: { pattern: "TODO" }, expected: { name: "grep", target: "TODO", suppressed: false } },
  ];
  it.each(cases)("$driver × $rawName produces canonical shape", ({ rawName, rawInput, expected }) => {
    expect(extractToolAudit(rawName, rawInput)).toEqual(expected);
  });
});

describe("onBotAuditEvent — integration through onRuntimeEvent (T9/T10)", () => {
  it("emits canonical lowercase name for every driver × tool combo", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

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

    const payloads = onBotAuditEvent.mock.calls
      .filter(([, ev]) => (ev as { kind?: string })?.kind === "tool_call")
      .map(([, ev]) => (ev as { payload: { name: string; target?: string } }).payload);
    expect(payloads).toEqual(combos.map((c) => c.expect));
  });

  it("alook-shell suppression fires for Bash, pi bash, AND codex shell", async () => {
    const onBotAuditEvent = vi.fn();
    const { mgr, session } = makeManager({ onBotAuditEvent });
    mgr.deliver("a1", { seq: 1, text: "hello" });

    await session.fire("runtime_event", { kind: "tool_call", name: "Bash", input: { command: "alook inbox pull" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "bash", input: { command: "alook" } });
    await session.fire("runtime_event", { kind: "tool_call", name: "shell", input: { command: "alook message send" } });

    const toolCalls = onBotAuditEvent.mock.calls.filter(
      ([, ev]) => (ev as { kind?: string })?.kind === "tool_call"
    );
    expect(toolCalls).toHaveLength(0);
  });
});

// FSM transition trace: pure-observability hook
// used to make a wedge that logs nothing else reconstructable. Two guarantees:
// it fires per dispatch with the fields the wedge-triage needs, and it does NOT
// change behavior (effects identical whether or not the hook is wired).
describe("AgentProcessManager — onFsmTransition trace (observability, zero behavior change)", () => {
  function makeWithTrace(trace?: (rec: Record<string, unknown>) => void) {
    const session = fakeSession();
    const sessions = [session];
    let sessionIndex = 0;
    const mgr = createTestManager({
      sessionFactory: () => {
        const next = sessions[sessionIndex] ?? fakeSession();
        if (!sessions[sessionIndex]) sessions.push(next);
        sessionIndex += 1;
        return next;
      },
      onFsmTransition: trace as never,
    });
    mgr.register("a1");
    return { mgr, session, sessions };
  }

  it("fires once per agent-scoped dispatch with the wedge-triage fields", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hello" });
    expect(recs.length).toBeGreaterThan(0);
    const wake = recs.find((r) => r.event === "wake");
    expect(wake).toBeTruthy();
    // Every field the triage needs to split the three "why no watchdog" exits.
    for (const k of ["agentId", "event", "status", "turnActive", "inbox", "lastDeliverAt", "lastProgressAt", "resetting", "resettingSince", "deliveryPhase", "effects", "nowMs"]) {
      expect(wake).toHaveProperty(k);
    }
    expect(wake!.agentId).toBe("a1");
    expect(Array.isArray(wake!.effects)).toBe(true);
  });

  it("uses manager pending mode only before admission reaches the driver, then projects authoritative snapshot diagnostics", async () => {
    const recs: Record<string, unknown>[] = [];
    const session = fakeSession();
    const baseSnapshot = session.snapshot.bind(session);
    session.snapshot = () => ({
      ...baseSnapshot(),
      diagnostics: {
        deliveryPhase: "compacting",
        metrics: {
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
        },
      },
    });
    const mgr = createTestManager({
      sessionFactory: sessionFactoryFor(session),
      onFsmTransition: ((row: Record<string, unknown>) => recs.push(row)) as never,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hello" });
    await vi.waitFor(() => expect(session.startResolver).toBeTypeOf("function"));

    expect(recs.find((row) => row.event === "admission_started")).toMatchObject({
      deliveryPhase: "admission_wait",
    });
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
    // deliver() returns a boolean (produced-effect), so compare the effect
    // SEQUENCE the trace observed instead: it reflects exactly what the reducer
    // emitted. A wired hook must not perturb that sequence.
    const seq: string[][] = [];
    const withHook = makeWithTrace((r) => seq.push(r.effects as string[]));
    const produced1 = withHook.mgr.deliver("a1", { seq: 1, text: "hi" });
    const without = makeWithTrace(undefined);
    const produced2 = without.mgr.deliver("a1", { seq: 1, text: "hi" });
    // Same producedEffect result …
    expect(produced1).toBe(produced2);
    // … and the wake dispatch emitted a spawn (single-flight from idle),
    // observed identically through the trace.
    expect(seq.some((effs) => effs.includes("spawn"))).toBe(true);
  });

  it("fans out a per-agent record on every TICK with derived watchdog inputs (so 'why no watchdog fired' is answerable)", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const session = fakeSession();
      const mgr = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start(); // arm the tick timer
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      recs.length = 0;
      now = 50;
      await vi.advanceTimersByTimeAsync(10); // fires ticks
      const tickRecs = recs.filter((r) => r.event === "tick" && r.agentId === "a1");
      expect(tickRecs.length).toBeGreaterThan(0);
      // The derived inputs that let triage judge WHY a watchdog didn't fire.
      const t = tickRecs[0];
      expect(t).toHaveProperty("sinceProgressMs");
      expect(t).toHaveProperty("sinceDeliverMs");
      expect(typeof t.sinceProgressMs).toBe("number");
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries stoppingSince + sinceStoppingMs — null while not stopping, populated once in `stopping` (batch H)", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        idleTimeoutMs: 50, // drive into `stopping` via idle-timeout
        stoppingStuckThresholdMs: 1_000_000, // huge so it does NOT force_exit during this test — we just want the stopping snapshot
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });

      // While running/idle-not-stopping, the field is null.
      const runningRec = recs.find((r) => r.status === "running");
      expect(runningRec).toBeTruthy();
      expect(runningRec!.stoppingSince).toBeNull();
      expect(runningRec!.sinceStoppingMs).toBeNull();

      recs.length = 0;
      now = 100; // past idleTimeout=50 → idle-hibernation tick sets status=stopping, stoppingSince=100
      await vi.advanceTimersByTimeAsync(10);
      const stoppingRec = recs.find((r) => r.status === "stopping" && r.agentId === "a1");
      expect(stoppingRec).toBeTruthy();
      expect(stoppingRec!.stoppingSince).toBe(100);
      expect(typeof stoppingRec!.sinceStoppingMs).toBe("number"); // now - 100, populated
    } finally {
      vi.useRealTimers();
    }
  });

  // ---- B1: crashed-turn tag -----------------------------------------------
  // The trailing turn_end after a mid-turn `error` carries `endReason:"errored"`
  // + `errorDetail` into the trace, so a crashed turn is externally
  // distinguishable from a clean nap/idle (red line 7). B1 only RECORDS it —
  // onTurnEnd behavior is unchanged (verified in the "clean" case below).

  it("a mid-turn error then turn_end stamps fixed metadata but drops free-text errorDetail", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    // Genuinely interrupt the turn: an `error` event (as the normalizer emits
    // from an is_error result) FOLLOWED by the trailing turn_end.
    await session.fire("runtime_event", { kind: "error", message: "boom: model overloaded" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
    expect(turnEnd).toBeTruthy();
    expect(turnEnd!.endReason).toBe("errored");
    expect(turnEnd!.terminationCause).toBe("runtime_error");
    expect(turnEnd!.errorDetail).toBeUndefined();
  });

  it("a CLEAN turn_end (no preceding error/kill) carries no endReason/terminationCause/errorDetail (byte-for-byte the old row)", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
    expect(turnEnd).toBeTruthy();
    expect(turnEnd!.endReason).toBeUndefined();
    expect(turnEnd!.terminationCause).toBeUndefined();
    expect(turnEnd!.errorDetail).toBeUndefined();
  });

  it("an intentional-kill (superseded) death-rattle error does NOT tag its turn_end errored (red line 5 — reset/nap is not a crash)", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    // Enter the reset/nap kill window, THEN the dying process rattles. The
    // marker is gated by the same `!sessionSuperseded` as the audit, so it must
    // NOT set — a nap must stay indistinguishable-from-clean, not read as crash.
    mgr.markResetting("a1");
    await session.fire("runtime_event", { kind: "error", message: "turn interrupted" });
    await session.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
    expect(turnEnd).toBeTruthy();
    expect(turnEnd!.endReason).toBeUndefined();
    expect(turnEnd!.terminationCause).toBeUndefined();
  });

  it("a mid-turn error followed by a hard exit (no turn_end) clears the marker so the NEXT turn is not mis-tagged (3a marker-leak guard)", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session, sessions } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    // Error with NO trailing turn_end, then a hard process exit (bypasses the
    // normalizer) — the marker would otherwise leak in the map.
    await session.fire("runtime_event", { kind: "error", message: "crashed hard" });
    await session.fire("exit");

    // A fresh wake spawns a new session; its clean turn_end must NOT inherit the
    // stale marker.
    recs.length = 0;
    mgr.deliver("a1", { seq: 2, text: "again" });
    const rebornSession = sessions[1]!;
    await rebornSession.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
    await rebornSession.fire("runtime_event", { kind: "turn_end" });

    const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
    expect(turnEnd).toBeTruthy();
    expect(turnEnd!.endReason).toBeUndefined();
    expect(turnEnd!.terminationCause).toBeUndefined();
  });

  it("red line 6 — a REAL stall (no progress past threshold → terminate_stalled) tags the turn_end killed_stalled, NOT injected error (Blair's actual case)", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      // Default fakeDriver (per_turn) satisfies the `stalled` predicate's first
      // sub-clause — the same setup the proven "terminate_stalled from the stall
      // watchdog" test uses. We only add the trace sink.
      const session = fakeSession();
      const mgr = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100, // wedge → terminate_stalled after 100ms of no progress
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      // Turn is in flight (turnActive) and makes NO progress. No error injected —
      // this is a genuine hang, exactly Blair's case.
      now = 200; // past staleThreshold=100 → stalled watchdog fires terminate_stalled
      await vi.advanceTimersByTimeAsync(10);
      const killTick = recs.find((r) => Array.isArray(r.effects) && (r.effects as string[]).includes("terminate_stalled"));
      expect(killTick).toBeTruthy(); // the stall kill actually fired

      // The SIGKILL makes the process emit its trailing turn_end (no error
      // rattle needed — that's the whole point of keying on cause, not rattle).
      recs.length = 0;
      await session.fire("runtime_event", { kind: "turn_end" });
      const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
      expect(turnEnd).toBeTruthy();
      expect(turnEnd!.endReason).toBe("errored");
      expect(turnEnd!.terminationCause).toBe("killed_stalled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("force_exit clears the killed_stalled marker so it does NOT leak onto the next reborn turn's turn_end", async () => {
    // Regression: terminate_stalled sets nonCleanEndMarker=killed_stalled. If the
    // kill's stop() produces no exit, stoppingStuck escalates force_exit — whose
    // teardown must clear the marker. Otherwise the leaked marker is consumed by
    // the NEXT (healthy, reborn) turn's turn_end and mislabels it killed_stalled
    // (a forensic lie that corrupted our codex-wedge trace read).
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      // stop() never drives an exit → the terminate_stalled kill wedges in
      // `stopping` → stoppingStuck escalates force_exit (the path that leaks).
      const stopSpy = vi.fn();
      const session = fakeSession();
      const rebornSession = fakeSession();
      session.stop = stopSpy;
      const mgr = createTestManager({ // per_turn — same stall setup as the killed_stalled test above
        sessionFactory: (() => {
          let index = 0;
          const sessions = [session, rebornSession];
          return (hooks: Parameters<SessionFactory>[0]) => bindFactorySession(hooks, sessions[index++]!);
        })(),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
        stoppingStuckThresholdMs: 100,
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      // Turn is in flight (turnActive) and makes NO progress → terminate_stalled
      // sets killed_stalled marker. (Same trigger as the killed_stalled test.)
      now = 200;
      await vi.advanceTimersByTimeAsync(10);
      expect(recs.find((r) => Array.isArray(r.effects) && (r.effects as string[]).includes("terminate_stalled"))).toBeTruthy();
      // stop() produced no exit → sit in stopping past stoppingStuck → force_exit.
      now = 500;
      await vi.advanceTimersByTimeAsync(10);
      expect(recs.find((r) => Array.isArray(r.effects) && (r.effects as string[]).includes("force_exit"))).toBeTruthy();

      // A later wake opens a fresh logical session. The reborn turn runs and
      // ends CLEANLY. Its turn_end must NOT inherit the leaked marker.
      mgr.deliver("a1", { seq: 2, text: "reborn" });
      rebornSession.startResolver?.();
      await Promise.resolve();
      recs.length = 0;
      await rebornSession.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
      await rebornSession.fire("runtime_event", { kind: "turn_end" });
      const turnEnd = recs.find((r) => r.event === "turn_end" && r.agentId === "a1");
      expect(turnEnd).toBeTruthy();
      // The whole point: marker was cleared at force_exit, so this healthy turn
      // is a CLEAN end — no leaked killed_stalled.
      expect(turnEnd!.terminationCause).toBeUndefined();
      expect(turnEnd!.endReason).not.toBe("errored");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a VOLUNTARY idle-timeout stop (which also flips status→stopping) does NOT produce a tagged turn_end (red line 2 — cause, not bare status)", async () => {
    // Cecilia's "don't treat 'not seen' as 'won't happen'": idle-hibernation's
    // `stop(idle_timeout)` flips status→stopping too, but it is a CLEAN end. We
    // key on the terminate_stalled EFFECT, not on status, so no marker is set →
    // any turn_end around a voluntary stop stays untagged.
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        idleTimeoutMs: 50, // idle → voluntary stop(idle_timeout), flips stopping
        stoppingStuckThresholdMs: 1_000_000, // don't force_exit during the test
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" }); // clean end → idle
      recs.length = 0;
      now = 100; // past idleTimeout=50 → idle-hibernation issues a voluntary stop
      await vi.advanceTimersByTimeAsync(10);
      const stoppingRec = recs.find((r) => r.status === "stopping" && r.agentId === "a1");
      expect(stoppingRec).toBeTruthy(); // it DID flip stopping (voluntary)
      // No terminate_stalled marker was set, so no tagged turn_end can appear.
      const tagged = recs.find((r) => r.event === "turn_end" && r.endReason === "errored");
      expect(tagged).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  // ---- T1: hard-exit physical fact into trace (daemon-trace-completeness-charter) ----
  // A hard exit (segfault/OOM/external SIGKILL) bypasses the normalizer, emits no
  // turn_end, and would otherwise be indistinguishable from a clean exit in the
  // trace. T1 threads the raw physical fact (exitCode/exitSignal/abnormal) onto
  // the exit event → trace. Physical fact only; onExit behavior UNCHANGED.

  it("T1 — an established session's exit on a signal records exitSignal + abnormal=true on the trace exit row", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" }); // hasEstablished
    // Hard death on SIGKILL, NOT a requested stop → abnormal physical fact.
    await session.fire("exit", { signal: "SIGKILL", reason: "runtime_exit" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.exitSignal).toBe("SIGKILL");
    expect(exitRec!.exitCode).toBeNull();
    expect(exitRec!.abnormal).toBe(true);
  });

  it("T1 — an established session's non-zero code exit records exitCode + abnormal=true", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit", { code: 137, reason: "runtime_exit" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.exitCode).toBe(137);
    expect(exitRec!.exitSignal).toBeNull();
    expect(exitRec!.abnormal).toBe(true);
  });

  it("T1 — a clean code-0 exit records abnormal=false (distinguishable from a crash in the trace)", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit", { code: 0, reason: "runtime_exit" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.exitCode).toBe(0);
    expect(exitRec!.abnormal).toBe(false);
  });

  it("T1 — a deliberate stop (reason=requested) records the physical fact but abnormal=false", async () => {
    // A requested stop that still died on a signal (SIGTERM grace → the process
    // exits): the physical fact (signal) is recorded, but it's NOT abnormal —
    // reason==="requested" gates that. So trace shows how it died without
    // mislabeling an intentional stop as a crash.
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit", { signal: "SIGTERM", reason: "requested" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.exitSignal).toBe("SIGTERM");
    expect(exitRec!.abnormal).toBe(false);
  });

  it("T1 — the exit physical fact is READ-ONLY: abnormal exit and clean exit produce the SAME onExit respawn/idle decision (Claudette #382)", async () => {
    // With a queued inbox, onExit respawns (spawn effect); with empty inbox it
    // settles idle. That decision keys on inbox.length ONLY — the new
    // exitCode/exitSignal/abnormal fields must NOT change the branch.
    async function exitEffectsFor(exitInfo: Record<string, unknown>, queueBefore: boolean): Promise<string[]> {
      const recs: Record<string, unknown>[] = [];
      const { mgr, session } = makeWithTrace((r) => recs.push(r));
      mgr.deliver("a1", { seq: 1, text: "hi" });
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      if (queueBefore) mgr.deliver("a1", { seq: 2, text: "queued" }); // inbox non-empty at exit
      recs.length = 0;
      await session.fire("exit", exitInfo);
      const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
      return (exitRec!.effects as string[]) ?? [];
    }
    // Empty inbox: idle (no spawn), identical for abnormal vs clean.
    expect(await exitEffectsFor({ signal: "SIGKILL", reason: "runtime_exit" }, false)).toEqual(
      await exitEffectsFor({ code: 0, reason: "runtime_exit" }, false),
    );
    // Queued inbox: respawn (spawn), identical for abnormal vs clean.
    expect(await exitEffectsFor({ signal: "SIGKILL", reason: "runtime_exit" }, true)).toEqual(
      await exitEffectsFor({ code: 0, reason: "runtime_exit" }, true),
    );
  });

  // ---- T2: launch-failure reason into trace (audit↔trace two-skins closure) ----
  // A spawn that never establishes (ENOENT / pre_handshake_exit / handshake_timeout
  // / spawn_threw) previously reached the web audit but dispatched a BARE exit —
  // in the trace it was indistinguishable from a clean exit. T2 carries the
  // failure reason (same value as the audit) onto the exit event → trace.

  it("T2 — a pre-handshake exit records spawnFailureReason on the trace exit row", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    // Exit with NO prior runtime_event (never established) → pre_handshake_exit.
    await session.fire("exit");

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.spawnFailureReason).toBe("pre_handshake_exit");
  });

  it("T2 — an ENOENT spawn error carries that exact reason (same string as the web audit) into the trace", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("error", { code: "ENOENT" });
    await session.fire("exit");

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.spawnFailureReason).toBe("ENOENT");
  });

  it("T2 — a normal established exit carries NO spawnFailureReason", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" }); // established
    await session.fire("exit", { code: 0, reason: "runtime_exit" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.spawnFailureReason).toBeUndefined();
  });

  it("T2 no-leak (Claudette #398) — a spawn failure then a SUCCESSFUL spawn + clean exit: the clean exit carries NO stale spawnFailureReason", async () => {
    // Guards the per-spawn `state` isolation: the failure reason lives on the
    // spawn's own `state` object (fresh each doSpawn), so a later spawn's exit
    // can't inherit it. This assertion would also catch a regression to a
    // per-agent map that forgot to clear (the B1 3a leak class).
    const recs: Record<string, unknown>[] = [];
    // Fresh session per spawn so the second (successful) launch is a real new
    // session, exercising a real second doSpawn with its own `state`.
    const sessions: FakeSession[] = [];
    const mgr = createTestManager({
      sessionFactory: (hooks) => {
        const s = fakeSession();
        sessions.push(s);
        return bindFactorySession(hooks, s);
      },
      onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
    });
    mgr.register("a1");

    // Spawn #1: fails pre-handshake.
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await sessions[0]!.fire("exit"); // → pre_handshake_exit, agent back to idle

    // Spawn #2: succeeds (establishes), then exits cleanly.
    recs.length = 0;
    mgr.deliver("a1", { seq: 2, text: "again" });
    await sessions[1]!.fire("runtime_event", { kind: "session_init", sessionId: "s2" });
    await sessions[1]!.fire("exit", { code: 0, reason: "runtime_exit" });

    const cleanExit = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(cleanExit).toBeTruthy();
    expect(cleanExit!.spawnFailureReason).toBeUndefined(); // no stale reason from spawn #1
  });

  // ---- T3: recovery-transition semantics into trace ----
  // A stall-kill that exits WITHOUT a turn_end is physically identical to a
  // clean idle-timeout stop (reason=requested, signal set, abnormal=false); a
  // force_exit synthetic exit is bare. T3 layers a `terminationSemantics` label
  // (killed_stalled / idle_stop / force_exit) ON TOP of the physical fact —
  // never overwriting it, and read by NO policy (kept out of B2's gate).

  it("T3 — terminate_stalled then its real exit records terminationSemantics=killed_stalled", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const session = fakeSession();
      const mgr = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      now = 200; // past staleThreshold → terminate_stalled (sets the semantic marker)
      await vi.advanceTimersByTimeAsync(10);
      // The killed process's real exit (via the exit listener, where state lives).
      recs.length = 0;
      await session.fire("exit", { signal: "SIGKILL", reason: "requested" });

      const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
      expect(exitRec).toBeTruthy();
      expect(exitRec!.terminationSemantics).toBe("killed_stalled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T3 — a VOLUNTARY idle-timeout stop's real exit records idle_stop, NOT killed_stalled (mis-label guard, Claudette #407)", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
        stoppingStuckThresholdMs: 1_000_000, // don't force_exit during the test
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" }); // clean end → idle
      now = 100; // past idleTimeout → voluntary stop (sets idle_stop, NOT killed_stalled)
      await vi.advanceTimersByTimeAsync(10);
      recs.length = 0;
      await session.fire("exit", { signal: "SIGTERM", reason: "requested" });

      const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
      expect(exitRec).toBeTruthy();
      expect(exitRec!.terminationSemantics).toBe("idle_stop");
      expect(exitRec!.terminationSemantics).not.toBe("killed_stalled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T3 — force_exit's synthetic exit records terminationSemantics=force_exit and does NOT pollute the physical fields (Claudette #407)", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const persistentDriver = persistentFakeDriver();
      const session = fakeSession();
      session.stop = vi.fn(); // swallow the stop so no real exit fires — force wedge
      const mgr = createTestManager({
        driverFor: () => persistentDriver,
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        idleTimeoutMs: 50,
        stoppingStuckThresholdMs: 100,
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      await session.fire("runtime_event", { kind: "turn_end" });
      now = 100; // idle-timeout → stopping (stop swallowed, no exit)
      await vi.advanceTimersByTimeAsync(10);
      recs.length = 0;
      now = 300; // stopping-stuck past threshold → force_exit synthetic exit
      await vi.advanceTimersByTimeAsync(10);

      const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
      expect(exitRec).toBeTruthy();
      expect(exitRec!.terminationSemantics).toBe("force_exit");
      // Physical layer NOT polluted by the semantic label (synthetic exit has no
      // real code/signal): abnormal false, code/signal null.
      expect(exitRec!.abnormal).toBe(false);
      expect(exitRec!.exitCode).toBeNull();
      expect(exitRec!.exitSignal).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("T3 — a plain runtime exit (no recovery) carries NO terminationSemantics", async () => {
    const recs: Record<string, unknown>[] = [];
    const { mgr, session } = makeWithTrace((r) => recs.push(r));
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit", { code: 0, reason: "runtime_exit" });

    const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
    expect(exitRec).toBeTruthy();
    expect(exitRec!.terminationSemantics).toBeUndefined();
  });
});

describe("T1 — abnormal-exit user audit stays gated (no nap-noise on deliberate kill)", () => {
  it("a deliberate stop (suppressExitLog) records the physical fact in trace but emits NO user-facing abnormal_exit audit", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const recs: Record<string, unknown>[] = [];
      const onBotAuditEvent = vi.fn();
      const session = fakeSession();
      const mgr = createTestManager({
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 100,
        onFsmTransition: ((r: Record<string, unknown>) => recs.push(r)) as never,
        onBotAuditEvent: onBotAuditEvent as never,
      });
      mgr.start();
      mgr.register("a1");
      mgr.deliver("a1", { seq: 1, text: "hi" });
      session.startResolver?.();
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      // Stall → terminate_stalled sets suppressExitLog before the kill.
      now = 200;
      await vi.advanceTimersByTimeAsync(10);
      // The killed process exits on a signal (a requested/deliberate stop path).
      await session.fire("exit", { signal: "SIGKILL", reason: "requested" });

      // Trace: the physical fact IS recorded (forensics needs it).
      const exitRec = recs.find((r) => r.event === "exit" && r.agentId === "a1");
      expect(exitRec).toBeTruthy();
      expect(exitRec!.exitSignal).toBe("SIGKILL");
      // User audit: NO abnormal_exit row — a deliberate kill must not look like a
      // fault in the user's activity (the nap-noise bug must not reappear here).
      const abnormalAudits = onBotAuditEvent.mock.calls.filter(
        ([, ev]) => (ev as { kind?: string; payload?: { code?: string } })?.payload?.code === "abnormal_exit",
      );
      expect(abnormalAudits).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

type B1TraceRow = Record<string, unknown>;

const B1_RUNTIME_CONFIG: RuntimeConfig = {
  version: 1,
  runtime: "codex",
  model: { kind: "named", name: "test-model" },
  mode: { kind: "default" },
};

function b1PersistentDriver(): Driver {
  return {
    ...fakeDriver("codex"),
    lifecycle: {
      kind: "persistent",
      start: "immediate",
      exit: "natural",
      inFlightWake: "queue",
      stdin: "direct",
    } as never,
  } as Driver;
}

function b1GatedDriver(): Driver {
  return {
    ...fakeDriver("codex"),
    lifecycle: {
      kind: "persistent",
      start: "immediate",
      exit: "natural",
      inFlightWake: "queue",
      stdin: "gated",
    } as never,
  } as Driver;
}

function b1Session(order: string[], name = "s", turnId = "test-turn", sessionInstanceId = "test-instance"): FakeSession {
  const session = fakeSession(sessionInstanceId);
  session.start = vi.fn(async (input: { id: string; text: string }) => {
    order.push(`${name}:start:${input.text}`);
    void session.pushAgentEvent({ type: "command_accepted", commandId: input.id, turnId, delivery: "prompt" });
    void session.pushAgentEvent({ type: "turn_started", turnId, commandIds: [input.id] });
    return { status: "accepted" as const, delivery: "prompt" as const, commandId: input.id, turnId };
  });
  session.send = vi.fn(async (input: { id: string; text: string }) => {
    order.push(`${name}:send:${input.text}`);
    void session.pushAgentEvent({ type: "command_accepted", commandId: input.id, turnId, delivery: "steer" });
    void session.pushAgentEvent({ type: "turn_started", turnId, commandIds: [input.id] });
    return { status: "accepted" as const, delivery: "steer" as const, commandId: input.id, turnId };
  });
  const stop = session.stop.bind(session);
  session.stop = vi.fn(async (opts) => {
    order.push(`${name}:stop:${opts.reason}`);
    return stop(opts);
  });
  return session;
}

function b1Manager(opts: {
  trace?: (row: B1TraceRow) => void;
  sessions?: FakeSession[];
  driver?: Driver;
  launchId?: string | null;
  now?: () => number;
  handshakeTimeoutMs?: number;
  tickIntervalMs?: number;
  staleThresholdMs?: number;
  stoppingStuckThresholdMs?: number;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  wakePromptFooter?: string;
  stampWakePromptTime?: boolean;
  onBotAuditEvent?: (agentId: string, event: unknown) => void;
} = {}) {
  const sessions = opts.sessions ?? [b1Session([])];
  let index = 0;
  const mgr = createTestManager({
    driverFor: () => opts.driver ?? b1PersistentDriver(),
    sessionFactory: (hooks) => bindFactorySession(hooks, sessions[index++]!),
    onFsmTransition: opts.trace as never,
    now: opts.now,
    ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
    ...(opts.tickIntervalMs !== undefined ? { tickIntervalMs: opts.tickIntervalMs } : {}),
    ...(opts.staleThresholdMs !== undefined ? { staleThresholdMs: opts.staleThresholdMs } : {}),
    ...(opts.stoppingStuckThresholdMs !== undefined
      ? { stoppingStuckThresholdMs: opts.stoppingStuckThresholdMs }
      : {}),
    onRuntimeSpawnFailed: opts.onRuntimeSpawnFailed,
    wakePromptFooter: opts.wakePromptFooter,
    stampWakePromptTime: opts.stampWakePromptTime,
    onBotAuditEvent: opts.onBotAuditEvent,
  });
  if (opts.launchId === null) mgr.register("a1");
  else mgr.register("a1", { launchId: opts.launchId ?? "launch-a" });
  return { mgr, sessions };
}

describe("AgentProcessManager — stopped delivery and original inputs", () => {
  it("replays the complete decorated input in a new session after failed admission and an old terminal", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T07:00:00Z"));
    const first = b1Session([], "first", "test-turn", "epoch-first");
    const second = b1Session([], "second", "test-turn", "epoch-second");
    const originalSnapshot = first.snapshot.bind(first);
    let stopping = false;
    first.snapshot = () => ({ ...originalSnapshot(), state: stopping ? "stopping" : "working" });
    first.stop = vi.fn(async () => {
      stopping = true;
      return { status: "accepted" as const, requestId: "stop-first" };
    });
    first.send = vi.fn(async (input: AgentMessage) => ({ status: "queued" as const, reason: "runtime_busy" as const, commandId: input.id }));
    const { mgr } = b1Manager({ sessions: [first, second], stampWakePromptTime: true, wakePromptFooter: "original footer" });
    try {
      mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
      await vi.advanceTimersByTimeAsync(0);
      await first.fire("runtime_event", { kind: "session_init", sessionId: "first-backend" });
      mgr.deliver("a1", { id: "retry", seq: 2, text: "retry text", includeWakeFooter: true });
      await vi.advanceTimersByTimeAsync(0);
      const input = vi.mocked(first.send).mock.calls[0]![0];
      expect(input).toEqual({ id: "retry", kind: "user", text: expect.stringMatching(/^\[[^\]]+\] retry text\n\noriginal footer$/), sequence: 2 });
      vi.setSystemTime(new Date("2026-10-13T07:00:30Z"));
      await first.pushAgentEvent({
        type: "command_failed", scope: "turn", commandId: "retry",
        error: { category: "process", code: "delivery_failed", message: "failed", retryable: true },
      });
      expect(first.stop).toHaveBeenCalledOnce();
      expect(mgr.snapshot().agents.a1.inbox).toEqual([{ id: "retry", seq: 2, text: "retry text", includeWakeFooter: true, preparedInput: input }]);
      await first.fire("runtime_event", { kind: "turn_end" });
      expect(first.send).toHaveBeenCalledOnce();
      expect(second.start).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1.inbox).toEqual([{ id: "retry", seq: 2, text: "retry text", includeWakeFooter: true, preparedInput: input }]);
      await first.fire("exit", { reason: "requested" });
      await vi.advanceTimersByTimeAsync(0);
      expect(second.start).toHaveBeenCalledExactlyOnceWith(input);
      expect(second.send).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", inbox: [], execution: { sessionInstanceId: "epoch-second" } });
      await second.fire("exit", { reason: "requested" });
    } finally {
      await mgr.stopAll();
      vi.useRealTimers();
    }
  });

  it("appends wakePromptFooter only when includeWakeFooter is true while keeping timestamps on all deliveries", async () => {
    vi.useFakeTimers();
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

      mgr.deliver("a1", {
        id: "chat-wake",
        seq: 3,
        text: "You have unread messages.",
        includeWakeFooter: true,
      });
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
      vi.useRealTimers();
    }
  });

  it("retains startup work until actual close when stop wins a late first receipt", async () => {
    const first = fakeSession("start-old");
    const second = b1Session([], "replacement", "test-turn", "start-new");
    first.send = vi.fn(first.send);
    const { mgr } = b1Manager({ sessions: [first, second] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "second", seq: 2, text: "second" });
    mgr.deliver("a1", { id: "third", seq: 3, text: "third" });
    await mgr.stop("a1");
    first.startResolver?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first.send).not.toHaveBeenCalled();
    expect(second.start).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "starting", inbox: [
      { id: "second", seq: 2, text: "second" }, { id: "third", seq: 3, text: "third" },
    ] });
    await first.fire("exit", { reason: "requested" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(second.start).toHaveBeenCalledExactlyOnceWith({ id: "second", kind: "user", text: "second", sequence: 2 });
    expect(second.send).toHaveBeenCalledExactlyOnceWith({ id: "third", kind: "user", text: "third", sequence: 3 });
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", inbox: [], execution: { sessionInstanceId: "start-new" } });
    await second.fire("exit", { reason: "requested" });
  });

  it("starts the current reset replacement while resetting is still true and fences the old epoch", async () => {
    const first = b1Session([], "old", "test-turn", "reset-old");
    const second = fakeSession("reset-new");
    second.send = vi.fn(second.send);
    const { mgr } = b1Manager({ sessions: [first, second] });
    mgr.deliver("a1", { id: "old-root", text: "old" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "new-launch", rewakePrompt: "new context" });
    await first.fire("exit", { reason: "requested" });
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "starting", resetting: true, execution: { sessionInstanceId: "reset-new" } });
    expect(second.startResolver).toBeDefined();
    mgr.deliver("a1", { id: "current-work", text: "new work" });
    await first.fire("runtime_event", { kind: "turn_end" });
    expect(second.send).not.toHaveBeenCalled();
    second.startResolver?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mgr.snapshot().agents.a1).toMatchObject({ status: "running", resetting: false, resettingSince: null, inbox: [], execution: { sessionInstanceId: "reset-new" } });
    expect(second.send).toHaveBeenCalledExactlyOnceWith({ id: "current-work", kind: "user", text: "new work", sequence: undefined });
    await second.fire("exit", { reason: "requested" });
  });

  it("drains all wakes received during the current start once in FIFO order", async () => {
    const session = fakeSession("fifo-start");
    session.start = vi.fn(session.start);
    session.send = vi.fn(session.send);
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "second", seq: 2, text: "second" });
    mgr.deliver("a1", { id: "third", seq: 3, text: "third" });
    expect(session.send).not.toHaveBeenCalled();
    session.startResolver?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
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
    const snapshot = first.snapshot.bind(first);
    let stopping = false;
    first.snapshot = () => ({ ...snapshot(), state: stopping ? "stopping" : "working" });
    const { mgr } = b1Manager({ sessions: [first, second], trace: (row) => {
      if (row.event === "spawned") stopping = true;
    } });
    mgr.deliver("a1", { id: "first", text: "first" });
    mgr.deliver("a1", { id: "second", text: "second" });
    mgr.deliver("a1", { id: "third", text: "third" });
    first.startResolver?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first.send).not.toHaveBeenCalled();
    expect(mgr.snapshot().agents.a1.inbox.map((message) => message.id)).toEqual(["second", "third"]);
    await first.fire("exit", { reason: "requested" });
    await new Promise<void>((resolve) => setImmediate(resolve));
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
    const onBotAuditEvent = vi.fn();
    const { mgr } = b1Manager({ sessions: [first], onBotAuditEvent });
    try {
      mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
      mgr.deliver("a1", { id: "tail-a", seq: 2, text: "tail a" });
      mgr.deliver("a1", { id: "tail-b", seq: 3, text: "tail b" });
      first.startResolver?.();
      await drainEventTasks();
      expect(first.send).toHaveBeenCalledTimes(2);
      expect(stop).not.toHaveBeenCalled();
      expect(mgr.snapshot().agents.a1).toMatchObject({ turnActive: true, inbox: [], execution: { sessionInstanceId: "throw-old" } });
      expect(onBotAuditEvent).toHaveBeenCalledWith("a1", expect.objectContaining({
        kind: "error", payload: expect.objectContaining({ code: "send_failed" }),
      }), expect.anything());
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
  return {
    start: callsOf(session.start),
    send: callsOf(session.send),
    stop: callsOf(session.stop),
  };
}

function b1FsmEffectProjection(rows: B1TraceRow[]): Array<{
  agentId: unknown;
  event: unknown;
  effects: unknown;
}> {
  return rows
    // Pre-B1 rows are unstamped; B1 stamps them `fsm`. In either shape, every
    // non-span trace row belongs to the FSM projection under comparison.
    .filter((row) => row.recordKind !== "turn_span")
    .map((row) => ({ agentId: row.agentId, event: row.event, effects: row.effects }));
}

describe("B1 red gate — daemon-owned turn span lifecycle", () => {
  it("opens at the start/send last mile, reuses busy, increments persistent turn ordinal, and closes before the next begin", async () => {
    const order: string[] = [];
    const rows: B1TraceRow[] = [];
    const session = b1Session(order);
    const { mgr } = b1Manager({
      sessions: [session],
      trace: (row) => {
        rows.push(row);
        if (row.recordKind === "turn_span") order.push(`trace:${String(row.event)}:${String(row.turnOrdinal)}`);
      },
    });

    mgr.deliver("a1", { seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "session-a" });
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
    expect(rows.filter((row) => row.event === "runtime_signal" && row.traceTurnId === "launch-a:1").length).toBeGreaterThan(0);
    expect(order.indexOf("trace:turn_begin:1")).toBeLessThan(order.indexOf("s:start:first"));
    expect(order.indexOf("trace:turn_end:1")).toBeLessThan(order.indexOf("trace:turn_begin:2"));
    expect(order.filter((entry) => entry.includes("send:busy"))).toHaveLength(1);
  });

  it("keeps a queued next-turn command inside the same logical-session span boundary", async () => {
    const order: string[] = [];
    const rows: B1TraceRow[] = [];
    const first = b1Session(order, "a");
    const second = b1Session(order, "b");
    const { mgr } = b1Manager({
      sessions: [first, second],
      driver: fakeDriver("codex"),
      trace: (row) => {
        rows.push(row);
        if (row.recordKind === "turn_span") order.push(`trace:${String(row.event)}:${String(row.daemonTurnOrdinal)}`);
      },
    });

    mgr.deliver("a1", { seq: 1, text: "first" });
    await Promise.resolve();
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
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session], launchId: null, trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "no launch" });

    const begin = b1SpanRows(rows, "turn_begin")[0];
    expect(begin).toBeTruthy();
    expect(begin!.launchIdSnapshot).toBeNull();
    expect(begin!.traceTurnId).toMatch(/^[0-9a-f-]+:1$/);
    expect(begin!.daemonTurnOrdinal).toBe(1);
    expect(begin!.spawnOrdinal).toBe(1);
  });

  it("records clean, runtime-error, and unknown turn-end outcomes with fixed semantics", async () => {
    const cleanRows: B1TraceRow[] = [];
    const cleanSession = b1Session([]);
    const { mgr: cleanManager } = b1Manager({
      sessions: [cleanSession],
      trace: (row) => cleanRows.push(row),
    });
    cleanManager.deliver("a1", { seq: 1, text: "clean" });
    await Promise.resolve();
    await cleanSession.fire("runtime_event", { kind: "session_init", sessionId: "clean-session" });
    await cleanSession.fire("runtime_event", { kind: "turn_end" });

    const cleanEnd = b1SpanRows(cleanRows, "turn_end")[0];
    expect(cleanEnd).toBeTruthy();
    expect(cleanEnd!.outcome).toBe("clean");
    expect(cleanEnd!.terminationCause).toBeUndefined();

    const errorRows: B1TraceRow[] = [];
    const errorSession = b1Session([]);
    const { mgr: errorManager } = b1Manager({
      sessions: [errorSession],
      trace: (row) => errorRows.push(row),
    });
    errorManager.deliver("a1", { seq: 1, text: "error" });
    await Promise.resolve();
    await errorSession.fire("runtime_event", { kind: "session_init", sessionId: "error-session" });
    await errorSession.fire("runtime_event", { kind: "error", message: "HOSTILE_RUNTIME_DETAIL_220b" });
    await errorSession.fire("runtime_event", { kind: "turn_end" });

    const errorEnd = b1SpanRows(errorRows, "turn_end")[0];
    expect(errorEnd).toBeTruthy();
    expect(errorEnd!.outcome).toBe("errored");
    expect(errorEnd!.terminationCause).toBe("runtime_error");

    const unknownRows: B1TraceRow[] = [];
    const unknownSession = b1Session([]);
    const { mgr: unknownManager } = b1Manager({
      sessions: [unknownSession],
      trace: (row) => unknownRows.push(row),
    });
    unknownManager.deliver("a1", { seq: 1, text: "unknown" });
    await Promise.resolve();
    await Promise.resolve();
    (unknownManager as unknown as { dispatch(event: unknown): void }).dispatch({
      type: "turn_completed",
      agentId: "a1",
      sessionInstanceId: "test-instance",
      turnId: "test-turn",
      nowMs: 1,
      endReason: "errored",
      terminationCause: "HOSTILE_UNKNOWN_CAUSE_832a",
    });

    const unknownEnd = b1SpanRows(unknownRows, "turn_end")[0];
    expect(unknownEnd).toBeTruthy();
    expect(unknownEnd!.outcome).toBe("errored");
    expect(unknownEnd!.terminationCause).toBe("other");
    expect(JSON.stringify(unknownRows)).not.toContain("HOSTILE_UNKNOWN_CAUSE_832a");
  });

  it("annotates active tick/root_work/runtime_signal rows and leaves tail diagnostics observational", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const rows: B1TraceRow[] = [];
      const session = b1Session([]);
      const { mgr } = b1Manager({
        sessions: [session],
        trace: (row) => rows.push(row),
        now: () => now,
        tickIntervalMs: 5,
      });
      mgr.start();
      mgr.deliver("a1", { seq: 1, text: "active" });
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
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
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("B1 red gate — strict read-only trace sink", () => {
  async function scenario(trace?: (row: B1TraceRow) => void) {
    const calls: string[] = [];
    const session = b1Session(calls);
    const { mgr } = b1Manager({ sessions: [session], trace, now: () => 1_700_000_000_000 });
    mgr.deliver("a1", { seq: 1, text: "one" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });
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
  function gate<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((finish) => { resolve = finish; });
    return { promise, resolve };
  }

  function managerFor(sessionFactory: SessionFactory, extra: Partial<ConstructorParameters<typeof AgentProcessManager>[0]> = {}) {
    const onTokenUsage = vi.fn();
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory,
      onTokenUsage,
      ...extra,
    });
    mgr.register("a1");
    return { mgr, onTokenUsage };
  }

  function holdUsage(session: FakeSession) {
    const reached = gate<void>();
    const released = gate<void>();
    const events = session.events;
    Object.defineProperty(session, "events", { value: {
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
    } });
    return { reached: reached.promise, release: () => released.resolve() };
  }

  const usage = { type: "token_usage", source: "native:test", usage: { input: 13, output: 5, cache: 2 } } as const;

  it.each(["accepted", "already_stopping", "closed"] as const)("joins buffered usage after closed with a %s stop receipt", async (status) => {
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
    let settled = false;
    void shutdown.then(() => { settled = true; });
    await session.closed;
    await drainEventTasks();
    expect(settled).toBe(false);
    expect(onTokenUsage).not.toHaveBeenCalled();
    expect(mgr.deliver("a1", { text: "new work" })).toBe(false);
    expect(() => mgr.register("new")).toThrow("shutting down");
    await expect(mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "reset" })).rejects.toThrow("shutting down");

    held.release();
    await shutdown;
    expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "a1", usage: usage.usage }));
    expect(session.stop).toHaveBeenCalledTimes(1);
    expect(session.send).not.toHaveBeenCalled();
  });

  it("waits for a late factory and closes its public stream without starting a prompt", async () => {
    const factory = gate<FakeSession>();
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
    let settled = false;
    void shutdown.then(() => { settled = true; });
    await drainEventTasks();
    expect(settled).toBe(false);
    factory.resolve(session);
    await held.reached;
    await session.closed;
    expect(session.start).not.toHaveBeenCalled();
    expect(settled).toBe(false);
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
    await session.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["first"], result: { outcome: "success", backendSessionId: "test-session" } });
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

  it("joins a retired owner while its late closure leaves the replacement intact", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const first = b1Session([], "old", "old-turn", "old-instance");
      const second = b1Session([], "new", "new-turn", "new-instance");
      const held = holdUsage(first);
      const sessions = [first, second];
      const factory = vi.fn(() => sessions.shift()!);
      const { mgr, onTokenUsage } = managerFor(factory, {
        now: () => now, tickIntervalMs: 5, resetStuckThresholdMs: 50, stoppingStuckThresholdMs: 50,
      });
      mgr.start();
      mgr.deliver("a1", { id: "first", text: "first" });
      await first.fire("runtime_event", { kind: "session_init", sessionId: "old-backend" });
      await first.pushAgentEvent(usage);
      await held.reached;
      await mgr.switchModel("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "replacement", rewakePrompt: "new work" });
      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      now = 200;
      await vi.advanceTimersByTimeAsync(5);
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
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not rearm handshake work when a pre-stop start receipt resolves during drainage", async () => {
    vi.useFakeTimers();
    try {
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
    } finally {
      vi.useRealTimers();
    }
  });

  it("a late old factory rejection cannot exit or audit the replacement owner", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      let reject!: (error: unknown) => void;
      const old = new Promise<FakeSession>((_resolve, fail) => { reject = fail; });
      const replacement = b1Session([], "replacement", "new-turn", "new-instance");
      const factory = vi.fn<SessionFactory>().mockReturnValueOnce(old).mockReturnValue(replacement);
      const onRuntimeSpawnFailed = vi.fn();
      const { mgr } = managerFor(factory, {
        now: () => now, tickIntervalMs: 5, resetStuckThresholdMs: 50, stoppingStuckThresholdMs: 50,
        onRuntimeSpawnFailed,
      });
      mgr.start();
      mgr.deliver("a1", { text: "old factory" });
      await mgr.switchModel("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "replacement", rewakePrompt: "new work" });
      now = 100;
      await vi.advanceTimersByTimeAsync(5);
      now = 200;
      await vi.advanceTimersByTimeAsync(5);
      expect(factory).toHaveBeenCalledTimes(2);
      await replacement.fire("runtime_event", { kind: "session_init", sessionId: "new-backend" });
      const before = mgr.snapshot().agents.a1;
      reject(Object.assign(new Error("old factory rejected"), { code: "old_factory_failed" }));
      await drainEventTasks();
      expect(mgr.snapshot().agents.a1).toEqual(before);
      expect(mgr.liveSessionReports()[0]?.sessionId).toBe("new-backend");
      expect(onRuntimeSpawnFailed).not.toHaveBeenCalledWith("codex", "old_factory_failed");
      await expect(mgr.stopAll()).rejects.toThrow("Agent shutdown did not complete cleanly");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects mismatched instances in the public consumer before session or usage side effects", async () => {
    const session = b1Session([], "current", "test-turn", "current-instance");
    const events = session.events;
    Object.defineProperty(session, "events", { value: {
      maxBufferedBytes: events.maxBufferedBytes,
      async *[Symbol.asyncIterator]() {
        for await (const event of events) {
          const hostile = event.type === "session_started" && event.backendSessionId === "stale-backend"
            || event.type === "token_usage" && event.source === "stale-usage";
          yield hostile ? { ...event, sessionInstanceId: "wrong-instance" } : event;
        }
      },
    } });
    const setSession = vi.fn(() => true);
    const onAgentSession = vi.fn();
    const onRuntimeSessionEstablished = vi.fn();
    const { mgr, onTokenUsage } = managerFor(() => session, {
      timeline: { ...exactTimelineLifecycleStub(), setSession, resumeSessionId: () => null, forgetSession: () => true },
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
    let rejectClosed!: (error: unknown) => void;
    const closed = new Promise<AgentSessionResult>((_resolve, reject) => { rejectClosed = reject; });
    Object.defineProperty(old, "closed", { value: closed });
    const sessions = [old, replacement];
    const setSession = vi.fn(() => true);
    const onAgentSession = vi.fn();
    const { mgr, onTokenUsage } = managerFor(() => sessions.shift()!, {
      timeline: { ...exactTimelineLifecycleStub(), setSession, resumeSessionId: () => null, forgetSession: () => true },
      onAgentSession,
    });
    mgr.deliver("a1", { text: "first" });
    await old.fire("runtime_event", { kind: "session_init", sessionId: "old-backend" });
    await old.pushAgentEvent(usage);
    await held.reached;
    mgr.enqueueRewake("a1", { id: "replacement-command", text: "replacement work" });
    rejectClosed(new Error("old public closed rejected"));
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
    let reject!: (error: unknown) => void;
    const factory = new Promise<FakeSession>((_resolve, fail) => { reject = fail; });
    const { mgr } = managerFor(() => factory);
    mgr.deliver("a1", { text: "first" });
    const shutdown = mgr.stopAll();
    const rejected = expect(shutdown).rejects.toThrow("Agent shutdown did not complete cleanly");
    reject(new Error("factory rejected"));
    await rejected;
  });

  it.each(["event_stream", "closed", "stop", "cleanup", "timed_out", "forced"] as const)("keeps %s failure while another owner consumes valid tail usage", async (failure) => {
    const failed = b1Session([], "failed", "failed-turn", "failed-instance");
    if (failure === "event_stream") {
      Object.defineProperty(failed, "events", { value: {
        maxBufferedBytes: 4_194_304,
        [Symbol.asyncIterator]: async function* () { throw new Error("stream rejected"); },
      } });
    } else if (failure === "closed") {
      Object.defineProperty(failed, "closed", { value: Promise.reject(new Error("closed rejected")) });
    } else if (failure === "stop") {
      const stop = failed.stop.bind(failed);
      failed.stop = vi.fn(async (input) => {
        await stop(input);
        return { status: "failed", requestId: "failed-stop", error: { category: "process", code: "stop_failed", message: "stop failed", retryable: false } };
      });
    } else {
      const error = { category: "process" as const, code: "cleanup_failed", message: "cleanup failed", retryable: false };
      const result: AgentSessionResult = failure === "forced"
        ? { outcome: "forced", requested: true, error, cleanup: { status: "released" } }
        : { outcome: "stopped", requested: true, exitCode: null, signal: null, cleanup: { status: failure === "timed_out" ? "timed_out" : "failed", error } };
      Object.defineProperty(failed, "closed", { value: Promise.resolve(result) });
    }
    const other = b1Session([], "other", "other-turn", "other-instance");
    const held = holdUsage(other);
    const { mgr, onTokenUsage } = managerFor(({ agentId }) => agentId === "a1" ? failed : other);
    mgr.register("a2");
    mgr.deliver("a1", { text: "first" });
    mgr.deliver("a2", { text: "second" });
    await other.pushAgentEvent(usage);
    await held.reached;
    const shutdown = mgr.stopAll();
    const rejected = expect(shutdown).rejects.toThrow("Agent shutdown did not complete cleanly");
    let settled = false;
    void shutdown.catch(() => { settled = true; });
    await other.closed;
    await drainEventTasks();
    expect(settled).toBe(false);
    held.release();
    await rejected;
    expect(onTokenUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: "a2", usage: usage.usage }));
  });
});

describe("B1 red gate — exact-once terminal matrix", () => {
  const requestedCases: Array<{
    name: string;
    cause: string;
    run: (mgr: AgentProcessManager) => Promise<void>;
  }> = [
    { name: "requested stop", cause: "requested_stop", run: (mgr) => mgr.stop("a1") },
    { name: "shutdown", cause: "shutdown", run: (mgr) => mgr.stopAll() },
    {
      name: "reset",
      cause: "reset",
      run: (mgr) => mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "launch-b", rewakePrompt: "reset" }),
    },
    {
      name: "nap",
      cause: "nap",
      run: (mgr) => mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "launch-b", rewakePrompt: "nap", barrierType: "nap" }),
    },
    {
      name: "model switch",
      cause: "model_switch",
      run: (mgr) => mgr.switchModel("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "launch-b", rewakePrompt: "switch" }),
    },
  ];

  for (const terminal of requestedCases) {
    it(`${terminal.name} aborts the active span once before the existing stop path`, async () => {
      const rows: B1TraceRow[] = [];
      const order: string[] = [];
      const session = b1Session(order);
      const { mgr } = b1Manager({
        sessions: [session],
        trace: (row) => {
          rows.push(row);
          if (row.recordKind === "turn_span" && row.event === "turn_abort") {
            order.push(`trace:turn_abort:${String(row.abortCause)}`);
          }
        },
      });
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

  it("shutdown joins a session cleanup that was already stopping", async () => {
    const session = b1Session([]);
    let finishCleanup!: (result: AgentSessionResult) => void;
    const cleanupFinished = new Promise<AgentSessionResult>((resolve) => {
      finishCleanup = resolve;
    });
    Object.defineProperty(session, "closed", { value: cleanupFinished });
    session.stop = vi.fn(async () => ({
      status: "already_stopping" as const,
      requestId: "cleanup-in-flight",
    }));
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { seq: 1, text: "active Cursor turn" });
    await Promise.resolve();

    let shutdownSettled = false;
    const shutdown = mgr.stopAll().then(() => {
      shutdownSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(shutdownSettled).toBe(false);

    await session.fire("exit", { reason: "requested", code: 0 });
    finishCleanup({
      outcome: "stopped",
      requested: true,
      exitCode: null,
      signal: null,
      cleanup: { status: "released" },
    });
    await shutdown;
    expect(shutdownSettled).toBe(true);
  });

  it("physical exit aborts once and its duplicate late exit cannot close again", async () => {
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("exit", { signal: "SIGKILL", reason: "runtime_exit" });
    await session.fire("exit", { signal: "SIGKILL", reason: "runtime_exit" });

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("physical_exit");
  });

  it("start synchronous throw aborts once and reports the public open failure", async () => {
    const rows: B1TraceRow[] = [];
    const error = new Error("unique-start-sync-secret");
    const session = b1Session([]);
    session.start = vi.fn(() => {
      throw error;
    });
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });

    expect(() => mgr.deliver("a1", { seq: 1, text: "active" })).not.toThrow();
    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("start_threw");
  });

  it("start promise rejection closes in the existing rejection branch exactly once", async () => {
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    session.start = vi.fn(() => Promise.reject(new Error("unique-start-reject-secret")));
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const aborts = b1SpanRows(rows, "turn_abort");
    expect(aborts).toHaveLength(1);
    expect(aborts[0]!.abortCause).toBe("start_rejected");
  });

  it("a rejected start receipt reports the public reason and stops the session", async () => {
    const session = b1Session([]);
    session.start = vi.fn(async () => ({
      status: "rejected" as const,
      reason: "runtime_unavailable" as const,
      error: { category: "process" as const, code: "start_denied", message: "denied", retryable: true },
    }));
    const onRuntimeSpawnFailed = vi.fn();
    const { mgr } = b1Manager({ sessions: [session], onRuntimeSpawnFailed });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onRuntimeSpawnFailed).toHaveBeenCalledWith("codex", "start_denied");
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("drains messages queued during start and audits a rejected queued receipt", async () => {
    const session = fakeSession();
    session.send = vi.fn(async () => ({
      status: "rejected" as const,
      reason: "closed" as const,
      error: { category: "process" as const, code: "queued_denied", message: "closed", retryable: true },
    }));
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("audits a queued send promise rejection without leaking it", async () => {
    const session = fakeSession();
    session.send = vi.fn(() => Promise.reject(new Error("queued send rejected")));
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(session.send).toHaveBeenCalledTimes(1);
  });

  it("stops a session whose asynchronous factory resolves after its spawn state was superseded", async () => {
    let resolveFactory!: (session: FakeSession) => void;
    const created = new Promise<FakeSession>((resolve) => { resolveFactory = resolve; });
    const session = b1Session([]);
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (() => created) as SessionFactory,
    });
    mgr.register("a1", { launchId: "launch-a" });
    mgr.deliver("a1", { seq: 1, text: "first" });
    const internal = mgr as unknown as { activeSpawnState: Map<string, object> };
    internal.activeSpawnState.delete("a1");
    resolveFactory(session);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(session.stop).toHaveBeenCalledWith({ reason: "shutdown", forceAfterMs: 2_000 });
    expect(session.start).not.toHaveBeenCalled();
  });

  it.each([
    ["rejected receipt", () => Promise.resolve({
      status: "rejected" as const,
      reason: "closed" as const,
      error: { category: "process" as const, code: "send_denied", message: "closed", retryable: true },
    })],
    ["rejected promise", () => Promise.reject(new Error("send rejected"))],
  ] as const)("%s from an extra input preserves the active turn", async (_name, send) => {
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    session.send = vi.fn(send);
    mgr.deliver("a1", { seq: 2, text: "second" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(session.send).toHaveBeenCalledTimes(1);
    expect(b1SpanRows(rows, "turn_abort").filter((row) => row.abortCause === "send_threw")).toHaveLength(0);
    expect(mgr.snapshot().agents.a1.turnActive).toBe(true);
    expect(session.stop).not.toHaveBeenCalled();
    await mgr.stopAll();
  });

  it("reports an event-stream rejection and a closed-promise rejection", async () => {
    const eventFailure = b1Session([]);
    Object.defineProperty(eventFailure, "events", {
      value: {
        maxBufferedBytes: 4_194_304,
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(new Error("event stream rejected")) };
        },
      },
    });
    const eventFailureReported = vi.fn();
    const { mgr: eventMgr } = b1Manager({ sessions: [eventFailure], onRuntimeSpawnFailed: eventFailureReported });
    eventMgr.deliver("a1", { seq: 1, text: "event failure" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(eventFailureReported).toHaveBeenCalledWith("codex", "event_stream_failed");

    const closeFailure = b1Session([]);
    Object.defineProperty(closeFailure, "closed", { value: Promise.reject(new Error("closed rejected")) });
    const closeFailureReported = vi.fn();
    const { mgr: closeMgr } = b1Manager({ sessions: [closeFailure], onRuntimeSpawnFailed: closeFailureReported });
    closeMgr.deliver("a1", { seq: 1, text: "close failure" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closeFailureReported).toHaveBeenCalledWith("codex", "session_closed_rejected");
  });

  it("maps only turn activity into runtime signals and excludes telemetry/diagnostics", async () => {
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    const baselineSignals = rows.filter((row) => row.event === "runtime_signal").length;
    let sequence = 100;
    const publish = (event: object) => internal.onAgentEvent("a1", {
      ...event,
      sequence: ++sequence,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);
    publish({ type: "tool_started", turnId: "test-turn", name: "Read", input: {} });
    publish({ type: "tool_finished", turnId: "test-turn", name: "Read" });
    publish({ type: "diagnostic", severity: "warning", source: "codex", message: "warning" });
    publish({ type: "token_usage", turnId: "test-turn", source: "codex", usage: {}, details: {} });
    publish({ type: "rate_limits", turnId: "test-turn", source: "codex", details: {} });
    publish({ type: "work_heartbeat", turnId: "test-turn" });
    publish({
      type: "assistant_reasoning_completed",
      turnId: "test-turn",
      text: "reasoning",
      truncated: false,
    });
    publish({
      type: "assistant_message_completed",
      turnId: "test-turn",
      text: "answer",
      truncated: false,
    });
    publish({ type: "command_queued", commandId: "queued", reason: "runtime_busy" });
    publish({ type: "command_accepted", commandId: "accepted", turnId: "test-turn", delivery: "steer" });
    publish({
      type: "command_failed",
      commandId: "failed",
      error: { category: "process", code: "failed", message: "failed", retryable: true },
    });
    publish({ type: "turn_started", turnId: "test-turn", commandIds: ["accepted"] });

    expect(rows.filter((row) => row.event === "runtime_signal")).toHaveLength(baselineSignals + 6);
  });

  it("keeps tail telemetry observational while turn-correlated work can recover a false terminal", async () => {
    const session = b1Session([], "s", "root-turn");
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "root-command", seq: 1, text: "active" });
    await Promise.resolve();
    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    let sequence = 200;
    const publish = (event: object) => internal.onAgentEvent("a1", {
      ...event,
      sequence: ++sequence,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);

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
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    session.send = vi.fn(async () => ({ status: "queued" as const, reason: "unsafe_boundary" as const, commandId: "later" }));
    mgr.deliver("a1", { id: "later", seq: 2, text: "later" });
    await Promise.resolve();

    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    const failed = {
      type: "command_failed",
      scope: "turn",
      commandId: "later",
      turnId: "test-turn",
      error: { category: "process", code: "delivery_failed", message: "failed", retryable: true },
      sequence: 300,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as const;
    internal.onAgentEvent("a1", failed as never, "codex", owner);
    internal.onAgentEvent("a1", { ...failed, sequence: 301 } as never, "codex", owner);

    expect(mgr.snapshot().agents.a1.inbox).toEqual([{
      id: "later", seq: 2, text: "later",
      preparedInput: { id: "later", kind: "user", text: "later", sequence: 2 },
    }]);
    expect(session.stop).toHaveBeenCalledTimes(1);
  });

  it("does not expire a driver-acknowledged queued admission while the active root keeps making progress", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const rows: B1TraceRow[] = [];
      const session = b1Session([], "codex", "root-turn");
      const { mgr } = b1Manager({
        sessions: [session],
        driver: fakeDriver("codex"),
        trace: (row) => rows.push(row),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 50,
      });
      mgr.start();
      mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
      await Promise.resolve();
      await Promise.resolve();

      session.send = vi.fn(async (input: { id: string }) => {
        void session.pushAgentEvent({
          type: "command_queued",
          commandId: input.id,
          reason: "runtime_busy",
        });
        return { status: "queued" as const, reason: "runtime_busy" as const, commandId: input.id };
      });

      now = 10;
      mgr.deliver("a1", { id: "next", seq: 2, text: "next" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);

      // The driver owns the queued command while the original root is
      // demonstrably healthy. Queue dwell may exceed the generic admission
      // watchdog without turning into a send stall.
      now = 55;
      await session.pushAgentEvent({
        type: "internal_progress",
        turnId: "root-turn",
        source: "codex",
      });
      now = 70;
      await vi.advanceTimersByTimeAsync(10);

      expect(mgr.snapshot().agents.a1.status).toBe("running");
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);
      expect(session.stop).not.toHaveBeenCalled();
      expect(rows.some((row) =>
        Array.isArray(row.effects) && (row.effects as string[]).includes("expire_admission")
      )).toBe(false);

      await mgr.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not terminate a long tool wait hidden by a next-turn queue, but resumes ordinary stall detection", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      let deliveryPhase: "working" | "tool_wait" | "next_turn_queued" = "working";
      const rows: B1TraceRow[] = [];
      const session = b1Session([], "codex", "root-turn");
      const baseSnapshot = session.snapshot.bind(session);
      session.snapshot = () => ({
        ...baseSnapshot(),
        diagnostics: {
          deliveryPhase,
          metrics: {
            physicalOpenCount: 1,
            turnCount: 1,
            commandAdmissionCount: 1,
            commandAdmissionLatencyTotalMs: 0,
            queueDwellCount: 0,
            queueDwellTotalMs: 0,
            sseReconnectCount: 0,
            resumeOutcome: "fresh",
            terminalOwnerKind: "transport_request",
          },
        },
      });
      const { mgr } = b1Manager({
        sessions: [session],
        driver: fakeDriver("codex"),
        trace: (row) => rows.push(row),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 50,
      });
      mgr.start();
      mgr.deliver("a1", { id: "root", seq: 1, text: "run a long command" });
      await Promise.resolve();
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
      session.send = vi.fn(async (input: { id: string }) => {
        deliveryPhase = "next_turn_queued";
        void session.pushAgentEvent({
          type: "command_queued",
          commandId: input.id,
          reason: "runtime_busy",
        });
        return { status: "queued" as const, reason: "runtime_busy" as const, commandId: input.id };
      });
      now = 10;
      mgr.deliver("a1", { id: "next", seq: 2, text: "handle this next" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toMatchObject([
        { commandId: "next", driverAcknowledged: true },
      ]);

      // The single diagnostics phase is now the queue overlay, not tool_wait.
      // The independently fenced tool lifecycle must keep the legitimate long
      // command alive beyond the generic root-silence threshold.
      now = 60;
      await vi.advanceTimersByTimeAsync(10);
      expect(mgr.snapshot().agents.a1.status).toBe("running");
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);
      expect(session.stop).not.toHaveBeenCalled();
      expect(rows.some((row) =>
        row.deliveryPhase === "next_turn_queued"
        && Array.isArray(row.effects)
        && (row.effects as string[]).includes("terminate_stalled")
      )).toBe(false);

      // Finishing the tool removes the blocker and counts as root work. Do not
      // turn this into a global watchdog bypass: ordinary silence after that
      // point must still hit the existing threshold exactly once.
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
      expect(rows.filter((row) =>
        Array.isArray(row.effects) && (row.effects as string[]).includes("terminate_stalled")
      )).toHaveLength(1);

      await mgr.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  for (const mode of ["idle", "busy"] as const) {
    it(`${mode} send synchronous throw follows root ownership without another send`, async () => {
      const rows: B1TraceRow[] = [];
      const error = new Error(`unique-send-${mode}-secret`);
      const session = b1Session([]);
      const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
      mgr.deliver("a1", { seq: 1, text: "first" });
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      if (mode === "idle") await session.fire("runtime_event", { kind: "turn_end" });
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

  it("handshake timeout aborts once before the session's terminal close", async () => {
    vi.useFakeTimers();
    try {
      const rows: B1TraceRow[] = [];
      const session = b1Session([]);
      const { mgr } = b1Manager({
        sessions: [session],
        trace: (row) => rows.push(row),
        handshakeTimeoutMs: 100,
      });
      mgr.deliver("a1", { seq: 1, text: "active" });
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(101);
      await session.fire("exit", { reason: "requested" });

      const aborts = b1SpanRows(rows, "turn_abort");
      expect(aborts).toHaveLength(1);
      expect(aborts[0]!.abortCause).toBe("handshake_timeout");
      const exit = rows.find((row) => row.recordKind === "fsm" && row.event === "exit");
      expect(exit!.traceTurnId).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminate_stalled then force_exit emits one abort total", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const rows: B1TraceRow[] = [];
      const session = b1Session([]);
      session.stop = vi.fn();
      const { mgr } = b1Manager({
        sessions: [session],
        driver: fakeDriver("codex"),
        trace: (row) => rows.push(row),
        now: () => now,
        tickIntervalMs: 5,
        staleThresholdMs: 50,
        stoppingStuckThresholdMs: 50,
      });
      mgr.start();
      mgr.deliver("a1", { seq: 1, text: "active" });
      await Promise.resolve();
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
      now = 100;
      await vi.advanceTimersByTimeAsync(10);
      now = 200;
      await vi.advanceTimersByTimeAsync(60);

      const aborts = b1SpanRows(rows, "turn_abort");
      expect(aborts).toHaveLength(1);
      expect(aborts[0]!.abortCause).toBe("terminate_stalled");
      expect(rows.some((row) => Array.isArray(row.effects) && (row.effects as string[]).includes("force_exit"))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("B1 red gate — stale owner isolation", () => {
  it("old launch callbacks and a late deferred start rejection never borrow or close the replacement span", async () => {
    const rows: B1TraceRow[] = [];
    const first = fakeSession();
    const second = b1Session([], "b");
    const { mgr } = b1Manager({ sessions: [first, second], trace: (row) => rows.push(row), launchId: "launch-a" });
    mgr.deliver("a1", { seq: 1, text: "first" });
    await mgr.resetSession("a1", { runtimeConfig: B1_RUNTIME_CONFIG, launchId: "launch-b", rewakePrompt: "reborn" });
    await first.fire("exit", { signal: "SIGTERM", reason: "requested" });
    await Promise.resolve();

    const begins = b1SpanRows(rows, "turn_begin");
    expect(begins).toHaveLength(2);
    const replacementId = begins[1]!.traceTurnId;
    rows.length = 0;
    await first.fire("runtime_event", { kind: "text", text: "late old output" });
    await first.fire("runtime_event", { kind: "turn_end" });
    first.startRejector!(new Error("HOSTILE_LATE_START_REJECTION_19cf"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const staleRows = [...rows];
    expect(
      staleRows.every((row) => row.traceTurnId !== replacementId),
      JSON.stringify(staleRows),
    ).toBe(true);
    expect(
      b1SpanRows(rows).filter(
        (row) => row.traceTurnId === replacementId && (row.event === "turn_end" || row.event === "turn_abort"),
      ),
    ).toHaveLength(0);
    expect(JSON.stringify(rows)).not.toContain("HOSTILE_LATE_START_REJECTION_19cf");

    await second.fire("runtime_event", { kind: "turn_end" });
    const replacementCloses = b1SpanRows(rows).filter((row) => row.traceTurnId === replacementId && (row.event === "turn_end" || row.event === "turn_abort"));
    expect(replacementCloses).toHaveLength(1);
  });
});

describe("AgentProcessManager — defensive owner fences", () => {
  it("drops stale and superseded public events before state mutation", () => {
    const logger = stubLogger();
    const { mgr } = makeManager({ logger });
    mgr.deliver("a1", { seq: 1, text: "hello" });
    const internal = mgr as unknown as {
      activeSpawnState: Map<string, { sessionInstanceId: string | null; superseded: boolean }>;
      onAgentEvent(agentId: string, event: object, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    owner.sessionInstanceId = "test-instance";
    internal.onAgentEvent("a1", {
      type: "assistant_reasoning_completed", turnId: "turn", text: "stale", truncated: false, sequence: 1,
      sessionInstanceId: "stale-instance", at: Date.now(),
    }, "codex", owner);
    owner.superseded = true;
    (mgr as unknown as { state: { agents: { a1: { execution: { sessionInstanceId: string } } } } })
      .state.agents.a1.execution.sessionInstanceId = "replacement-instance";
    internal.onAgentEvent("a1", {
      type: "assistant_reasoning_completed", turnId: "turn", text: "superseded", truncated: false, sequence: 2,
      sessionInstanceId: "test-instance", at: Date.now(),
    }, "codex", owner);
    expect(logger.calls.warn.map(([message]) => message)).toEqual([
      "ignored event from stale session epoch",
      "ignored event from superseded session owner",
    ]);
  });

  it.each(["resolve", "reject"] as const)("ignores a stale send promise %s", async (outcome) => {
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session] });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    let resolve!: (receipt: DeliveryReceipt) => void;
    let reject!: (error: unknown) => void;
    session.send = vi.fn(() => new Promise<DeliveryReceipt>((yes, no) => {
      resolve = yes;
      reject = no;
    }));
    mgr.deliver("a1", { id: "later", seq: 2, text: "later" });
    const internal = mgr as unknown as { activeSpawnState: Map<string, { torndown: boolean }> };
    internal.activeSpawnState.get("a1")!.torndown = true;
    if (outcome === "resolve") {
      resolve({ status: "rejected", reason: "closed" });
    } else {
      reject(new Error("late rejection"));
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(session.stop).not.toHaveBeenCalled();
  });

  it("rejects a send with no attached session and expires owned admissions", async () => {
    const { mgr, session } = makeManager();
    const internal = mgr as unknown as {
      applyEffect(effect: object): void;
      activeSpawnState: Map<string, {
        sessionInstanceId: string | null;
        pendingDeliverySpans: Map<string, object>;
        terminationSemantics: string | null;
      }>;
    };
    internal.applyEffect({
      type: "send", agentId: "a1", message: { id: "missing", seq: 1, text: "missing" }, mode: "busy",
    });
    mgr.deliver("a1", { id: "first", seq: 2, text: "first" });
    session.stop = vi.fn(session.stop);
    const owner = internal.activeSpawnState.get("a1")!;
    owner.sessionInstanceId = "test-instance";
    owner.pendingDeliverySpans.set("expired", { sessionInstanceId: "test-instance", span: null });
    internal.applyEffect({
      type: "expire_admission", agentId: "a1", sessionInstanceId: "test-instance", commandIds: ["expired"],
    });
    expect(owner.pendingDeliverySpans.has("expired")).toBe(false);
    expect(owner.terminationSemantics).toBe("killed_stalled");
    expect(session.stop).toHaveBeenCalledWith({ reason: "stalled", forceAfterMs: 2_000 });
  });

  it("marks a previous spawn owner superseded before replacing it", () => {
    const mgr = new AgentProcessManager({
      driverFor: () => b1PersistentDriver(),
      baseContextFor: () => ({
        workingDirectory: "/tmp", agentId: "a1", standingPrompt: "",
        config: {} as LaunchContext["config"], credentialProxy: {} as LaunchContext["credentialProxy"],
      }),
      sessionFactory: (() => new Promise<FakeSession>(() => {})) as SessionFactory,
    });
    mgr.register("a1");
    const internal = mgr as unknown as {
      doSpawn(agentId: string, messages: Array<{ id: string; seq: number; text: string }>, resumeSessionId: null): void;
      activeSpawnState: Map<string, { superseded: boolean }>;
    };
    internal.doSpawn("a1", [{ id: "one", seq: 1, text: "one" }], null);
    const first = internal.activeSpawnState.get("a1")!;
    internal.doSpawn("a1", [{ id: "two", seq: 2, text: "two" }], null);
    expect(first.superseded).toBe(true);
  });

  it("abandons queued startup delivery when its owner is replaced before admission effects", async () => {
    const session = fakeSession();
    session.send = vi.fn(session.send);
    const { mgr } = b1Manager({ sessions: [session] });
    const internal = mgr as unknown as {
      doSpawn(agentId: string, messages: Array<{ id: string; seq: number; text: string }>, resumeSessionId: null): void;
      dispatch(event: { type: string }, owner?: object): unknown[];
      activeSpawnState: Map<string, object>;
    };
    const dispatch = internal.dispatch.bind(mgr);
    vi.spyOn(internal, "dispatch").mockImplementation((event, owner) => {
      if (event.type === "spawned") internal.activeSpawnState.delete("a1");
      return dispatch(event, owner);
    });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.send).not.toHaveBeenCalled();
  });

  it("abandons a queued receipt that settles after owner teardown", async () => {
    const session = fakeSession();
    session.stop = vi.fn(session.stop);
    let resolve!: (receipt: DeliveryReceipt) => void;
    session.send = vi.fn(() => new Promise<DeliveryReceipt>((done) => { resolve = done; }));
    const { mgr } = b1Manager({ sessions: [session] });
    const internal = mgr as unknown as {
      doSpawn(agentId: string, messages: Array<{ id: string; seq: number; text: string }>, resumeSessionId: null): void;
      activeSpawnState: Map<string, { torndown: boolean }>;
    };
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.send).toHaveBeenCalledOnce();
    internal.activeSpawnState.get("a1")!.torndown = true;
    resolve({ status: "accepted", delivery: "steer", commandId: "queued", turnId: "test-turn" });
    await Promise.resolve();
    await Promise.resolve();
    expect(session.stop).not.toHaveBeenCalled();
  });

  it("audits an unexpected queued-delivery orchestration failure", async () => {
    const session = fakeSession();
    const { mgr } = b1Manager({ sessions: [session] });
    const internal = mgr as unknown as {
      doSpawn(agentId: string, messages: Array<{ id: string; seq: number; text: string }>, resumeSessionId: null): void;
      beginPendingDelivery(...args: unknown[]): void;
      emitErrorAudit(...args: unknown[]): void;
    };
    const begin = internal.beginPendingDelivery.bind(mgr);
    let calls = 0;
    vi.spyOn(internal, "beginPendingDelivery").mockImplementation((...args) => {
      if (++calls === 2) throw new Error("queued orchestration failed");
      begin(...args);
    });
    const audit = vi.spyOn(internal, "emitErrorAudit");
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    mgr.deliver("a1", { id: "queued", seq: 2, text: "queued" });
    session.startResolver?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(audit).toHaveBeenCalledWith("a1", "runtime", "send_failed", "Error: queued orchestration failed");
  });
});

describe("B1 red gate — privacy normalization and coherent time", () => {
  it("drops hostile prompt/error detail, normalizes unknown spawn reason, and preserves the audit callback input", async () => {
    const rows: B1TraceRow[] = [];
    const onRuntimeSpawnFailed = vi.fn();
    const session = b1Session([]);
    const { mgr } = b1Manager({
      sessions: [session],
      trace: (row) => rows.push(row),
      onRuntimeSpawnFailed,
    });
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
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({
      sessions: [session],
      driver: b1GatedDriver(),
      trace: (row) => rows.push(row),
    });
    const secrets = {
      prompt: "HOSTILE_INITIAL_PROMPT_ea31",
      send: "HOSTILE_SEND_TEXT_581b",
      response: "HOSTILE_RESPONSE_TEXT_98ac",
      thinking: "HOSTILE_THINKING_TEXT_1d7f",
      tool: "HOSTILE_TOOL_PAYLOAD_6c23",
      recentEvent: "HOSTILE_RECENT_EVENT_47bd",
    };

    mgr.deliver("a1", { seq: 1, text: secrets.prompt });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "text", text: secrets.response });
    await session.fire("runtime_event", { kind: "thinking", text: secrets.thinking });
    await session.fire("runtime_event", {
      kind: "tool_call",
      name: "Read",
      input: { file_path: secrets.tool, nested: { raw: secrets.tool } },
    });
    await session.fire("runtime_event", { kind: secrets.recentEvent, text: secrets.response });
    mgr.deliver("a1", { seq: 2, text: secrets.send });

    expect(rows.some((row) => Array.isArray(row.effects) && (row.effects as string[]).includes("gated_hold"))).toBe(false);
    const serialized = JSON.stringify(rows);
    for (const secret of Object.values(secrets)) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("mid_turn_wake");
    expect(serialized).not.toContain("recentEvents");
  });

  it("normalizes unknown termination semantics without leaking the raw token", async () => {
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({ sessions: [session], trace: (row) => rows.push(row) });
    mgr.deliver("a1", { seq: 1, text: "active" });
    await Promise.resolve();
    (mgr as unknown as { dispatch(event: unknown): void }).dispatch({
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
    const rows: B1TraceRow[] = [];
    const session = b1Session([]);
    const { mgr } = b1Manager({
      sessions: [session],
      trace: (row) => rows.push(row),
      now: () => Date.UTC(2026, 0, 1) + tick++,
    });
    mgr.deliver("a1", { seq: 1, text: "time" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });
    await session.fire("runtime_event", { kind: "turn_end" });

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.timeIso).toBe(new Date(row.nowMs as number).toISOString());
    }
  });
});

describe("Codex root event ownership — subagent completion isolation", () => {
  it("ignores multiple child completions while the parent keeps working past idle timeout, then hibernates after the true root completion", async () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const session = fakeSession();
      const adapter = createBuiltinAgentDriverRegistry().get("codex-cli").createAdapter();
      const mgr = createTestManager({
        sessionFactory: sessionFactoryFor(session),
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
      mgr.register("a1");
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
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("local commit reset authority", () => {
  const config = { version: 1 as const, runtime: "codex" as const, model: { kind: "default" as const }, mode: { kind: "default" as const } };
  it.each([false, true])("invalidates coverage only after reset persistence succeeds (persisted=%s)", async (persisted) => {
    const order: string[] = [];
    const { mgr, session } = makeManager({ timeline: { ...exactTimelineLifecycleStub(), resumeSessionId: () => null, setSession: () => true, forgetSession: () => { order.push("persist"); return persisted; } } as never });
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
  const runtimeConfig: RuntimeConfig = {
    version: 1,
    runtime: "codex",
    model: { kind: "default" },
    mode: { kind: "default" },
  };

  it("runs prepareUnreadDelivery once right before cold delivery and triggers onAccepted + timeline on acceptance", async () => {
    const startInputs: Array<{ id: string; text: string }> = [];
    const onAccepted = vi.fn();
    const beginTurn = vi.fn();
    const recordInboxPull = vi.fn();
    const abortTurn = vi.fn();
    const timeline = {
      ...exactTimelineLifecycleStub(),
      resumeSessionId: () => null,
      setSession: () => true,
      beginTurn,
      recordInboxPull,
      abortTurn,
    };
    const inlinedMessages = [
      { seq: "#12", channel: "/demo#1234/general", sender: "@alice#0001", content: { text: "hello jit" }, time: "2026-12-01T10:00:00Z" },
    ];
    const prepareUnreadDelivery = vi.fn(async () => ({
      kind: "deliver" as const,
      text: "You have 1 new Alook message(s) below. They are already delivered; do not run `alook inbox pull`.\n\n" + JSON.stringify(inlinedMessages[0]),
      includeWakeFooter: false,
      inlinedMessages,
      onAccepted,
    }));
    let capturedSession!: FakeSession;
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => {
        const s = fakeSession();
        const origStart = s.start.bind(s);
        s.start = (msg) => {
          startInputs.push({ id: msg.id, text: msg.text });
          return origStart(msg);
        };
        capturedSession = s;
        return s;
      },
      timeline: timeline as never,
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-jit-1" });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(startInputs).toHaveLength(1));
      expect(prepareUnreadDelivery).toHaveBeenCalledTimes(1);
      expect(startInputs[0]!.text).toContain("hello jit");
      expect(startInputs[0]!.text).not.toContain("Use `alook inbox pull`");
      expect(onAccepted).not.toHaveBeenCalled();

      capturedSession.startResolver?.();
      await vi.waitFor(() => expect(onAccepted).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(recordInboxPull).toHaveBeenCalledTimes(1));
      expect(recordInboxPull).toHaveBeenCalledWith(
        "a1",
        { barrierGeneration: 0, rootTurnId: "test-turn", sessionInstanceId: "test-instance" },
        inlinedMessages,
      );
      expect(beginTurn).toHaveBeenCalledTimes(1);
      expect(abortTurn).not.toHaveBeenCalled();

      // Mid-turn steer while a turn is active ALSO runs prepareUnreadDelivery (read-only pre-pull + beacon, zero bodiless notice).
      const sentWhileBusy: string[] = [];
      const origSend = capturedSession.send.bind(capturedSession);
      capturedSession.send = async (msg) => {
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
    let pullCount = 0;
    const acceptedBeacons: string[] = [];
    const returnedCalls: Array<{ beacon: string; retryable: boolean }> = [];
    const prepareUnreadDelivery = vi.fn(async () => {
      pullCount += 1;
      const beacon = `b${pullCount}`;
      return {
        kind: "deliver" as const,
        text: `inline batch ${beacon}`,
        includeWakeFooter: false,
        onAccepted: () => {
          acceptedBeacons.push(beacon);
        },
        onReturned: (retryable: boolean) => {
          returnedCalls.push({ beacon, retryable });
        },
      };
    });
    let capturedSession!: FakeSession;
    const sentInputs: AgentMessage[] = [];
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => {
        const s = fakeSession();
        const origSend = s.send.bind(s);
        s.send = async (msg) => {
          sentInputs.push(msg);
          if (sentInputs.length === 1) {
            await s.pushAgentEvent({
              type: "command_returned",
              input: { commandId: msg.id, attemptId: msg.attemptId ?? msg.id },
              message: msg,
              ordinal: 2,
              evidence: "explicitly_rejected",
              reason: "turn_closing",
              retryable: true,
            });
            return { status: "queued" as const };
          }
          return origSend(msg);
        };
        capturedSession = s;
        return s;
      },
      timeline: {
        ...exactTimelineLifecycleStub(),
        resumeSessionId: () => null,
        setSession: () => true,
      } as never,
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-returned-unread" });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(capturedSession?.startResolver).toBeDefined());
      capturedSession.startResolver?.();
      await vi.waitFor(() => expect(acceptedBeacons).toEqual(["b1"]));

      mgr.deliver("a1", { id: "wake-2", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(sentInputs).toHaveLength(1));
      expect(sentInputs[0]!.text).toContain("inline batch b2");
      expect(returnedCalls).toEqual([{ beacon: "b2", retryable: true }]);
      expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);

      // Turn 1 ends -> manager-runtime MUST NOT auto-requeue wake-2; doorbell owns fresh retry.
      await capturedSession.fire("runtime_event", { kind: "turn_end" });
      await new Promise((r) => setTimeout(r, 20));
      expect(sentInputs).toHaveLength(1);
      expect(acceptedBeacons).toEqual(["b1"]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("rolls back beacon via onReturned(true) and never re-queues old commandId when command_accepted is followed by retryable command_returned", async () => {
    let pullCount = 0;
    const acceptedBeacons: string[] = [];
    const rolledBackBeacons: Array<{ beacon: string; retryable: boolean }> = [];
    const prepareUnreadDelivery = vi.fn(async () => {
      pullCount += 1;
      const beacon = `b${pullCount}`;
      return {
        kind: "deliver" as const,
        text: `inline batch ${beacon}`,
        includeWakeFooter: false,
        onAccepted: () => {
          acceptedBeacons.push(beacon);
        },
        onReturned: (retryable: boolean) => {
          rolledBackBeacons.push({ beacon, retryable });
        },
      };
    });
    let capturedSession!: FakeSession;
    let capturedPrepareBatch:
      | ((batch: readonly AgentMessage[]) => Promise<readonly AgentMessage[]>)
      | undefined;
    const queued: AgentMessage[] = [];

    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionSupportsBatchPreparation: true,
      sessionFactory: ({ prepareDeliveryBatch }) => {
        capturedPrepareBatch = prepareDeliveryBatch;
        const s = fakeSession();
        const origStart = s.start.bind(s);
        s.start = async (msg) => {
          const prepared = capturedPrepareBatch ? [...await capturedPrepareBatch([msg])] : [msg];
          return origStart(prepared[0]!);
        };
        s.send = async (msg) => {
          queued.push(msg);
          return { status: "queued" as const };
        };
        capturedSession = s;
        return s;
      },
      timeline: {
        ...exactTimelineLifecycleStub(),
        resumeSessionId: () => null,
        setSession: () => true,
      } as never,
      wakePromptFooter: "Use `alook inbox pull` to read your messages.",
      prepareUnreadDelivery,
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-coalesced-returned" });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "wake 1", includeWakeFooter: true });
      await vi.waitFor(() => expect(capturedSession?.startResolver).toBeDefined());
      capturedSession.startResolver?.();
      await vi.waitFor(() => expect(acceptedBeacons).toEqual(["b1"]));

      mgr.deliver("a1", { id: "wake-2", text: "wake 2 original", includeWakeFooter: true });
      mgr.deliver("a1", { id: "wake-3", text: "wake 3 newer", includeWakeFooter: true });
      await vi.waitFor(() => expect(queued).toHaveLength(2));

      const batch1 = queued.splice(0, queued.length);
      const prepared1 = [...await capturedPrepareBatch!(batch1)];
      expect(prepared1).toHaveLength(1);
      expect(prepared1[0]!.id).toBe("wake-2");
      expect(prepared1[0]!.text).toContain("inline batch b2");

      await capturedSession.pushAgentEvent({
        type: "command_accepted",
        commandId: prepared1[0]!.id,
        turnId: "test-turn",
        delivery: "steer",
      });
      expect(acceptedBeacons).toEqual(["b1", "b2"]);

      await capturedSession.pushAgentEvent({
        type: "command_returned",
        input: { commandId: prepared1[0]!.id, attemptId: prepared1[0]!.attemptId ?? prepared1[0]!.id },
        message: prepared1[0]!,
        ordinal: 2,
        evidence: "explicitly_rejected",
        reason: "turn_closing",
        retryable: true,
      });
      expect(rolledBackBeacons).toEqual([{ beacon: "b2", retryable: true }]);
      expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);

      // End Turn 1 -> manager-runtime never re-queues wake-2; doorbell dispatches a fresh commandId instead.
      await capturedSession.fire("runtime_event", { kind: "turn_end" });
      await new Promise((r) => setTimeout(r, 20));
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
    const prepareUnreadDelivery = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return { kind: "deliver" as const, text: "first inline", includeWakeFooter: false };
      }
      return { kind: "skip" as const, onSkipped };
    });
    let capturedSession!: FakeSession;
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => {
        const s = fakeSession();
        const origSend = s.send.bind(s);
        s.send = async (msg) => {
          sendSpy(msg);
          return origSend(msg);
        };
        capturedSession = s;
        return s;
      },
      timeline: {
        ...exactTimelineLifecycleStub(),
        resumeSessionId: () => null,
        setSession: () => true,
        beginTurn,
        abortTurn,
      } as never,
      prepareUnreadDelivery,
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-jit-2" });
    try {
      mgr.deliver("a1", { id: "wake-1", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(capturedSession?.startResolver).toBeDefined());
      capturedSession.startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("running"));
      await capturedSession.fire("runtime_event", { kind: "turn_end" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));
      const stopSpy = vi.spyOn(capturedSession, "stop");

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
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => {
        const s = fakeSession();
        const origStart = s.start.bind(s);
        s.start = (msg) => {
          startSpy(msg);
          return origStart(msg);
        };
        stopSpy = vi.spyOn(s, "stop");
        return s;
      },
      timeline: {
        ...exactTimelineLifecycleStub(),
        resumeSessionId: () => null,
        setSession: () => true,
        beginTurn,
        abortTurn,
      } as never,
      prepareUnreadDelivery: vi.fn(async () => ({ kind: "skip" as const, onSkipped })),
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-jit-3" });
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
    let capturedSession!: FakeSession;
    const mgr = createTestManager({
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: () => {
        const s = fakeSession();
        capturedSession = s;
        return s;
      },
      prepareUnreadDelivery: vi.fn(async () => ({
        kind: "deliver" as const,
        text: "inline payload",
        includeWakeFooter: false,
        onAccepted,
      })),
    });
    mgr.start();
    mgr.register("a1", { runtimeConfig, launchId: "launch-jit-4" });
    try {
      mgr.deliver("a1", { id: "wake-fail", text: "You have unread messages.", includeWakeFooter: true });
      await vi.waitFor(() => expect(capturedSession?.startRejector).toBeDefined());
      await capturedSession.pushAgentEvent({
        type: "command_failed",
        commandId: "wake-fail",
        code: "aborted",
        message: "driver rejected before acceptance",
      } as never);
      capturedSession.startRejector?.(new Error("driver rejected"));
      await capturedSession.fire("exit", { reason: "crash", code: 1 });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.status).toBe("idle"));
      expect(onAccepted).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
    }
  });

  it("notifies onRejected(true) on turn_completed_before_command_acceptance without error audit or agent.inbox requeue", async () => {
    const session = b1Session([], "codex", "root-turn");
    const onBotAuditEvent = vi.fn();
    const onAcceptedRetry = vi.fn();
    const onRejected = vi.fn();
    let prepareCount = 0;
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      onBotAuditEvent,
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: vi.fn(async () => {
        prepareCount += 1;
        return {
          kind: "deliver" as const,
          text: `unread batch ${prepareCount}`,
          includeWakeFooter: false,
          onAccepted: onAcceptedRetry,
          onRejected,
        };
      }),
    });
    mgr.register("a1", { launchId: "launch-a" });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

    const sentInputs: Array<{ id: string; attemptId?: string; text: string }> = [];
    session.send = vi.fn(async (input) => {
      sentInputs.push({ id: input.id, attemptId: input.attemptId, text: input.text });
      return { status: "accepted" as const, delivery: "steer" as const, commandId: input.id, turnId: "root-turn" };
    });

    mgr.deliver("a1", {
      id: "steer-1",
      seq: 2,
      text: "You have 1 new unread message.",
      includeWakeFooter: true,
    });
    await vi.waitFor(() => expect(sentInputs).toHaveLength(1));
    expect(prepareCount).toBe(1);
    expect(sentInputs[0]!.text).toContain("unread batch 1");

    const internal = mgr as unknown as {
      activeSpawnState: Map<string, {
        pendingUnreadMessages: Map<string, unknown>;
        acceptedCallbacks: Map<string, unknown>;
      }>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    internal.onAgentEvent("a1", {
      type: "command_failed",
      scope: "input",
      commandId: "steer-1",
      turnId: "root-turn",
      error: {
        category: "cancelled",
        code: "turn_completed_before_command_acceptance",
        message: "Turn completed before command acceptance",
        retryable: false,
      },
      sequence: 300,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);

    expect(owner.pendingUnreadMessages.has("steer-1")).toBe(false);
    expect(owner.acceptedCallbacks.has("steer-1")).toBe(false);
    expect(mgr.snapshot().agents.a1.inbox).toHaveLength(0);
    expect(onRejected).toHaveBeenCalledWith(true);
    expect(session.stop).not.toHaveBeenCalled();
    expect(onBotAuditEvent).not.toHaveBeenCalled();
    expect(onAcceptedRetry).not.toHaveBeenCalled();

    internal.onAgentEvent("a1", {
      type: "turn_completed",
      turnId: "root-turn",
      commandIds: ["first"],
      result: { outcome: "success", backendSessionId: "s1" },
      sequence: 301,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);
    await new Promise((r) => setTimeout(r, 20));
    expect(sentInputs).toHaveLength(1);
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it.each([
    "turn_completed_before_command_acceptance",
    "turn_closed_before_command_acceptance",
  ] as const)("handles %s rejection receipt before command_failed once without error audit", async (code) => {
    const session = b1Session([], "codex", "root-turn");
    const onBotAuditEvent = vi.fn();
    const { mgr } = b1Manager({
      sessions: [session],
      onBotAuditEvent,
    });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

    const sentInputs: Array<{ id: string; attemptId?: string }> = [];
    let attempt = 0;
    session.send = vi.fn(async (input) => {
      attempt += 1;
      sentInputs.push({ id: input.id, attemptId: input.attemptId });
      if (attempt === 1) {
        return {
          status: "rejected" as const,
          reason: "runtime_unavailable" as const,
          error: {
            category: "cancelled" as const,
            code,
            message: "Turn completed before command acceptance",
            retryable: false,
          },
        };
      }
      return { status: "accepted" as const, delivery: "prompt" as const, commandId: input.id, turnId: "next-turn" };
    });

    mgr.deliver("a1", { id: "steer-race", seq: 2, text: "follow-up" });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.inbox).toHaveLength(1));

    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    internal.onAgentEvent("a1", {
      type: "command_failed",
      scope: "input",
      commandId: "steer-race",
      turnId: "root-turn",
      error: {
        category: "cancelled",
        code,
        message: "Turn completed before command acceptance",
        retryable: false,
      },
      sequence: 300,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);

    expect(mgr.snapshot().agents.a1.inbox).toHaveLength(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(onBotAuditEvent).not.toHaveBeenCalled();

    internal.onAgentEvent("a1", {
      type: "turn_completed",
      turnId: "root-turn",
      commandIds: ["first"],
      result: { outcome: "success", backendSessionId: "s1" },
      sequence: 301,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);

    await vi.waitFor(() => expect(sentInputs).toHaveLength(2));
    expect(sentInputs[1]!.id).toBe("steer-race");
    expect(sentInputs[1]!.attemptId).toBeTruthy();
    expect(onBotAuditEvent).not.toHaveBeenCalled();
  });

  it("still rejects and emits an error audit for non-boundary input failures", async () => {
    const session = b1Session([], "codex", "root-turn");
    const onBotAuditEvent = vi.fn();
    const { mgr } = b1Manager({
      sessions: [session],
      onBotAuditEvent,
    });
    mgr.deliver("a1", { id: "first", seq: 1, text: "first" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s1" });

    session.send = vi.fn(async () => ({ status: "queued" as const, reason: "runtime_busy" as const, commandId: "steer-err" }));
    mgr.deliver("a1", { id: "steer-err", seq: 2, text: "follow-up" });
    await Promise.resolve();

    const internal = mgr as unknown as {
      activeSpawnState: Map<string, object>;
      onAgentEvent(agentId: string, event: AgentEvent<BuiltinBackendSpecs, "codex-cli">, runtimeId: "codex", owner: object): void;
    };
    const owner = internal.activeSpawnState.get("a1")!;
    internal.onAgentEvent("a1", {
      type: "command_failed",
      scope: "input",
      commandId: "steer-err",
      turnId: "root-turn",
      error: {
        category: "process",
        code: "delivery_failed",
        message: "pipe write failed",
        retryable: true,
      },
      sequence: 300,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    } as never, "codex", owner);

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

  it("delivers shared MEMORY_MAINTENANCE_PROMPT (with step 5 follow-up and mark-first reset priority) for daily maintain_idle_memory even when bot is active", async () => {
    const slot = dailyResetSlotMs(new Date(2026, 11, 10, 5, 0, 0, 0).getTime(), "a1")!;
    let now = slot.slotMs - 90_000;
    const sentTexts: string[] = [];
    const session = b1Session([], "codex", "root-turn");
    const origSend = session.send.bind(session);
    session.send = vi.fn(async (input) => {
      sentTexts.push(input.text);
      return origSend(input);
    });
    const { mgr } = b1Manager({ sessions: [session], now: () => now });
    mgr.deliver("a1", { id: "first", seq: 1, text: "initial work" });
    await Promise.resolve();
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s-active" });
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-active" });

    // Start fresh active turn 10s before a1's daily slot so bot is actively working (idleSince === null, not stalled).
    now = slot.slotMs - 10_000;
    mgr.deliver("a1", { id: "second", seq: 2, text: "working continuously" });
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(mgr.snapshot().agents.a1.idleSince).toBeNull();

    // Tick at a1's daily slot inside [05:00, 08:00) -> fires shared MEMORY_MAINTENANCE_PROMPT even though idleSince is null.
    now = slot.slotMs;
    (mgr as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: now });
    await vi.waitFor(() => expect(sentTexts).toHaveLength(2));
    expect(sentTexts[1]).toContain("First, read `@alook-memory.md`");
    expect(sentTexts[1]).toContain("1. Consistency & Inventory: Read `@alook-memory.md` first");
    expect(sentTexts[1]).toContain("target <= 32 KiB");
    expect(sentTexts[1]).not.toContain("6 KiB");
    expect(sentTexts[1]).toContain("four sections (in order)");
    expect(sentTexts[1]).not.toContain("three sections");
    const maintStep1RedLines = sentTexts[1].indexOf("`## Red Lines`");
    const maintStep1Facts = sentTexts[1].indexOf("`## Facts`");
    const maintStep1Rules = sentTexts[1].indexOf("`## Rules`");
    const maintStep1Experiences = sentTexts[1].indexOf("`## Experiences`");
    expect(maintStep1RedLines).toBeGreaterThan(-1);
    expect(maintStep1Facts).toBeGreaterThan(maintStep1RedLines);
    expect(maintStep1Rules).toBeGreaterThan(maintStep1Facts);
    expect(maintStep1Experiences).toBeGreaterThan(maintStep1Rules);
    const maintStep4RedLines = sentTexts[1].indexOf("- `## Red Lines`:");
    const maintStep4Facts = sentTexts[1].indexOf("- `## Facts`:");
    const maintStep4Rules = sentTexts[1].indexOf("- `## Rules`:");
    const maintStep4Experiences = sentTexts[1].indexOf("- `## Experiences`:");
    expect(maintStep4RedLines).toBeGreaterThan(-1);
    expect(maintStep4Facts).toBeGreaterThan(maintStep4RedLines);
    expect(maintStep4Rules).toBeGreaterThan(maintStep4Facts);
    expect(maintStep4Experiences).toBeGreaterThan(maintStep4Rules);
    expect(sentTexts[1]).toContain(
      "never compress them into cryptic fragments, never evict them into `experiences/`, and remove or alter them only when your owner explicitly lifts or replaces them",
    );
    expect(sentTexts[1]).toContain("5. Follow up & save in-flight state:");
    expect(sentTexts[1]).toContain("update its mark note with current progress, blockers, and the exact next step");
    expect(sentTexts[1]).toContain("message mark list");
    expect(sentTexts[1]).toContain("prioritize finishing this memory review, updating unfinished mark notes, and resetting yourself first");
    expect(sentTexts[1]).toContain("commit");
  });

  it("invokes onUnreadDropped and onSessionBoundaryReset on expire_admission, force_exit, and first terminate_stalled", async () => {
    for (const mode of ["expire_admission", "force_exit"] as const) {
      let now = 1_000;
      const dropped: Array<{ agentId: string; launchId?: string; retryable: boolean }> = [];
      const boundaryResets: Array<{ agentId: string; preservePending: boolean }> = [];
      const session = b1Session([], "codex");
      // Hold `send()` unacknowledged so the unread admission stays pending!
      session.send = vi.fn(() => new Promise(() => {})) as never;
      const mgr = createTestManager({
        driverFor: () => b1PersistentDriver(),
        sessionFactory: (hooks) => bindFactorySession(hooks, session),
        now: () => now,
        staleThresholdMs: 5_000,
        stoppingStuckThresholdMs: 5_000,
        prepareUnreadDelivery: async () => ({ kind: "deliver" as const, text: "prepared unread", includeWakeFooter: false }),
        onUnreadDropped: (agentId, launchId, retryable) => {
          dropped.push({ agentId, launchId, retryable });
        },
        onSessionBoundaryReset: (agentId, opts) => {
          boundaryResets.push({ agentId, ...opts });
        },
      });
      mgr.register("a1", { launchId: "launch-root" });
      mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
      await session.fire("runtime_event", { kind: "session_init", sessionId: "s-exp" });
      await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-exp" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(false));

      // Deliver a pending unread wake while session is idle so `expire_admission` (not root stall) fires on tick!
      mgr.deliver("a1", {
        id: `unread-${mode}`,
        seq: 2,
        text: "You have unread messages.",
        includeWakeFooter: true,
        unreadLaunchId: `l_${mode}`,
      });
      await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
      expect(mgr.snapshot().agents.a1.pendingAdmissions).toHaveLength(1);

      if (mode === "expire_admission") {
        now += 6_000;
        (mgr as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: now });
      } else {
        // First expire admission -> stopping, then advance past stoppingStuckThresholdMs -> force_exit!
        const internal = mgr as unknown as {
          activeSpawnState: Map<string, {
            pendingDeliverySpans: Map<string, unknown>;
            pendingUnreadMessages: Map<string, { id: string; text: string; includeWakeFooter?: boolean; unreadLaunchId?: string }>;
            unreadHooks: Map<string, { launchId?: string }>;
          }>;
          dispatch(event: object): void;
        };
        now += 6_000;
        internal.dispatch({ type: "tick", nowMs: now });
        // Re-seed pending + already-accepted unread entries to verify force_exit deduplicates and ignores already-accepted hooks!
        dropped.length = 0;
        boundaryResets.length = 0;
        const st = internal.activeSpawnState.get("a1")!;
        st.pendingDeliverySpans.set("force-cmd", { sessionInstanceId: "test-instance", span: null, mode: "busy", driverObserved: true });
        st.pendingUnreadMessages.set("force-cmd", {
          id: "force-cmd",
          text: "unread",
          includeWakeFooter: true,
          unreadLaunchId: "l_force_exit",
        });
        st.unreadHooks.set("force-cmd", { launchId: "l_force_exit" });
        // Already-accepted hook (NOT in pendingDeliverySpans) and undefined-launchId entry MUST be ignored!
        st.unreadHooks.set("already-accepted", { launchId: "l_old_accepted" });
        st.pendingDeliverySpans.set("no-launch", { sessionInstanceId: "test-instance", span: null, mode: "busy", driverObserved: true });
        st.pendingUnreadMessages.set("no-launch", { id: "no-launch", text: "unread", includeWakeFooter: true });
        now += 6_000;
        internal.dispatch({ type: "tick", nowMs: now });
      }

      expect(dropped).toEqual([
        { agentId: "a1", launchId: `l_${mode}`, retryable: false },
      ]);
      expect(boundaryResets).toEqual([{ agentId: "a1", preservePending: true }]);
    }

    // Also verify `terminate_stalled` invokes onSessionBoundaryReset(agentId, { preservePending: true })!
    let nowStall = 1_000;
    const stallResets: Array<{ agentId: string; preservePending: boolean }> = [];
    const stallSession = b1Session([], "codex");
    const stallMgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, stallSession),
      now: () => nowStall,
      staleThresholdMs: 5_000,
      onSessionBoundaryReset: (agentId, opts) => {
        stallResets.push({ agentId, ...opts });
      },
    });
    stallMgr.register("a1", { launchId: "launch-stall" });
    stallMgr.deliver("a1", { id: "stall-root", seq: 1, text: "root" });
    await vi.waitFor(() => expect(stallMgr.snapshot().agents.a1.turnActive).toBe(true));
    await stallSession.fire("runtime_event", { kind: "session_init", sessionId: "s-stall" });
    nowStall += 6_000;
    (stallMgr as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: nowStall });
    expect(stallResets).toEqual([{ agentId: "a1", preservePending: true }]);

    // Verify clean `agent:stop` (owner_request) receiving command_failed("session_stopping") emits ZERO runtime error audit and does not double-stop!
    const auditEvents: unknown[] = [];
    const stopSession = b1Session([], "codex");
    const stopSpy = vi.spyOn(stopSession, "stop");
    const stopMgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, stopSession),
      onBotAuditEvent: (_agentId, ev) => { auditEvents.push(ev); },
    });
    stopMgr.register("a1", { launchId: "launch-stop" });
    stopMgr.deliver("a1", { id: "stop-root", seq: 1, text: "root" });
    await vi.waitFor(() => expect(stopMgr.snapshot().agents.a1.turnActive).toBe(true));
    await stopSession.fire("runtime_event", { kind: "session_init", sessionId: "s-stop" });
    const stopInternal = stopMgr as unknown as {
      activeSpawnState: Map<string, { terminationSemantics: string | null }>;
      onAgentEvent: (agentId: string, event: unknown, runtimeId: string, owner: unknown) => void;
    };
    const stopOwner = stopInternal.activeSpawnState.get("a1")!;
    stopOwner.terminationSemantics = "owner_request";
    stopInternal.onAgentEvent("a1", {
      type: "command_failed",
      scope: "turn",
      commandId: "stop-root",
      turnId: "test-turn",
      error: { category: "cancelled", code: "session_stopping", message: "stopping", retryable: false },
      sequence: 99,
      sessionInstanceId: "test-instance",
      at: Date.now(),
    }, "codex", stopOwner);
    expect(auditEvents).toEqual([]);
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it("needsAsyncPrep (non-batch) opens Turn 2 span when Turn 1 ends mid-prep and requeues non-unread behind unread prep on superseded", async () => {
    let resolvePrep!: (value: { kind: "deliver"; text: string; includeWakeFooter: boolean }) => void;
    const prepGate = new Promise<{ kind: "deliver"; text: string; includeWakeFooter: boolean }>((resolve) => {
      resolvePrep = resolve;
    });
    const session = b1Session([], "codex");
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: () => prepGate,
    });
    mgr.register("a1", { launchId: "launch-nb" });
    mgr.deliver("a1", { id: "root", seq: 1, text: "root" });
    await vi.waitFor(() => expect(mgr.snapshot().agents.a1.turnActive).toBe(true));
    await session.fire("runtime_event", { kind: "session_init", sessionId: "s-nb" });

    // Unread steer starts async prep while Turn 1 is active (effect.mode === "busy"),
    // followed by a durable non-unread message queued behind it in deliveryPreparationTails.
    mgr.deliver("a1", { id: "u-nb", seq: 2, text: "unread", includeWakeFooter: true, unreadLaunchId: "l_nb" });
    await Promise.resolve();

    // Turn 1 completes while unread prep is STILL in flight!
    await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-nb" });
    await vi.waitFor(() => expect((mgr as unknown as { activeSpawnState: Map<string, { activeSpan: unknown }> }).activeSpawnState.get("a1")?.activeSpan).toBeNull());

    // Resolve unread prep -> MUST open Turn 2's activeSpan even though effect.mode was "busy"!
    resolvePrep({ kind: "deliver", text: "prepared-nb", includeWakeFooter: false });
    await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
    const owner = (mgr as unknown as { activeSpawnState: Map<string, { activeSpan: unknown }> }).activeSpawnState.get("a1")!;
    expect(owner.activeSpan).not.toBeNull();

    // Part 2: durable non-unread message queued behind an in-flight unread prep when owner is superseded MUST requeue into agent.inbox!
    let resolvePrep2!: (value: { kind: "deliver"; text: string; includeWakeFooter: boolean }) => void;
    const prepGate2 = new Promise<{ kind: "deliver"; text: string; includeWakeFooter: boolean }>((resolve) => {
      resolvePrep2 = resolve;
    });
    const session2 = b1Session([], "codex");
    const mgr2 = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, session2),
      sessionSupportsBatchPreparation: false,
      prepareUnreadDelivery: () => prepGate2,
    });
    mgr2.register("a1", { launchId: "launch-nb2" });
    mgr2.deliver("a1", { id: "root2", seq: 1, text: "root2" });
    await vi.waitFor(() => expect(mgr2.snapshot().agents.a1.turnActive).toBe(true));
    await session2.fire("runtime_event", { kind: "session_init", sessionId: "s-nb2" });

    mgr2.deliver("a1", { id: "u-nb2", seq: 2, text: "unread2", includeWakeFooter: true, unreadLaunchId: "l_nb2" });
    mgr2.deliver("a1", { id: "durable-behind-unread", seq: 3, text: "must-not-drop" });
    await Promise.resolve();

    // Mark owner superseded before prep2 finishes -> durable message settles as "failed" -> requeued into inbox!
    const owner2 = (mgr2 as unknown as { activeSpawnState: Map<string, { superseded: boolean }> }).activeSpawnState.get("a1")!;
    owner2.superseded = true;
    resolvePrep2({ kind: "deliver", text: "prepared-2", includeWakeFooter: false });
    await vi.waitFor(() => expect(mgr2.snapshot().agents.a1.inbox.some((m) => m.id === "durable-behind-unread")).toBe(true));
  });

  it("publishes idle on spawned when a turn completes during starting (fast finish) and suppresses error audit on clean close codes", async () => {
    const activities: string[] = [];
    const auditEvents: unknown[] = [];
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    const session = b1Session([], "codex");
    const origStart = session.start.bind(session);
    session.start = vi.fn(async (input) => {
      const res = await origStart(input);
      // Emit turn_end BEFORE start() resolves so turn_completed arrives while agent.status === "starting"!
      await session.fire("runtime_event", { kind: "turn_end", sessionId: "s-fast" });
      await startGate;
      return res;
    });
    const mgr = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, session),
      onAgentActivity: ({ state }) => { activities.push(state); },
      onBotAuditEvent: (_id, event) => { auditEvents.push(event); },
    });
    mgr.register("a1", { launchId: "l-fast" });
    mgr.deliver("a1", { id: "fast-root", seq: 1, text: "fast" });
    await vi.waitFor(() => expect(activities).toContain("starting"));
    releaseStart();
    // spawned MUST publish "idle" because the startup turn already terminated!
    await vi.waitFor(() => expect(activities.at(-1)).toBe("idle"));

    // Clean close codes ("closed" / "session_closed") under owner_request emit ZERO error audit!
    const owner = (mgr as unknown as { activeSpawnState: Map<string, { terminationSemantics: string | null }> }).activeSpawnState.get("a1")!;
    owner.terminationSemantics = "owner_request";
    (mgr as unknown as {
      handleFailedCommand: (opts: unknown) => void;
    }).handleFailedCommand({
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
        return bindFactorySession(hooks, s);
      },
      onAgentActivity: () => {},
      onAgentIdleSettled: (agentId) => { idleSettled.push(agentId); },
    });

    // Synchronous throw in driverFor MUST exit cleanly back to idle (never wedge at "starting")!
    mgr.register("bot-sync-fail", { launchId: "l-fail" });
    expect(() => mgr.deliver("bot-sync-fail", { id: "m-fail", seq: 1, text: "fail" })).toThrow("runtime unavailable");
    expect(mgr.snapshot().agents["bot-sync-fail"]?.status).toBe("idle");
    failB = false;
    mgr.deliver("bot-sync-fail", { id: "m-ok", seq: 2, text: "ok" });
    await vi.waitFor(() => expect(sessions.has("bot-sync-fail")).toBe(true));

    // Exiting bot-A MUST NOT fire onAgentIdleSettled for unrelated warm-idle bot-B!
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
    // 1. Synchronous doSpawn throw triggered from onExit MUST notify onUnreadDropped so inFlightLaunchId never wedges!
    const dropped: Array<{ agentId: string; launchId?: string }> = [];
    let throwOnSecondSpawn = false;
    let spawnCount = 0;
    const s1 = b1Session([], "codex");
    const mgr1 = createTestManager({
      driverFor: () => {
        spawnCount += 1;
        if (spawnCount >= 2 && throwOnSecondSpawn) throw new Error("runtime_unavailable");
        return b1PersistentDriver();
      },
      sessionFactory: (hooks) => bindFactorySession(hooks, s1),
      onUnreadDropped: (agentId, launchId) => { dropped.push({ agentId, launchId }); },
    });
    mgr1.register("bot-exit-throw", { launchId: "l1" });
    mgr1.deliver("bot-exit-throw", { id: "m1", seq: 1, text: "first", includeWakeFooter: true, unreadLaunchId: "l1" });
    await vi.waitFor(() => expect(mgr1.snapshot().agents["bot-exit-throw"]?.status).toBe("running"));
    await s1.fire("runtime_event", { kind: "turn_end", sessionId: "s1" });
    // Enter idle_stop so a queued wake stays in agent.inbox and spawns on exit!
    (mgr1 as unknown as { dispatch(event: object): void }).dispatch({
      type: "tick",
      nowMs: Date.now() + 60 * 60_000,
    });
    await vi.waitFor(() => expect(mgr1.snapshot().agents["bot-exit-throw"]?.status).toBe("stopping"));
    throwOnSecondSpawn = true;
    mgr1.deliver("bot-exit-throw", { id: "m2", seq: 2, text: "queued", includeWakeFooter: true, unreadLaunchId: "l2_queued" });
    await s1.fire("exit", { reason: "requested" });
    await vi.waitFor(() => expect(dropped).toContainEqual({ agentId: "bot-exit-throw", launchId: "l2_queued" }));
    expect(mgr1.snapshot().agents["bot-exit-throw"]?.status).toBe("idle");

    // 2. session.closed rejection runs full teardown + onSessionBoundaryReset (preservePending: true on established S1,
    //    and preservePending: false on pre-establishment failure so broken startup never loops infinitely)!
    const resets: Array<{ agentId: string; preservePending: boolean }> = [];
    const s2 = b1Session([], "codex");
    let rejectClosed!: (err: Error) => void;
    const rejectedClosed = new Promise<never>((_res, rej) => { rejectClosed = rej; });
    rejectedClosed.catch(() => {});
    let s2Spawns = 0;
    const mgr2 = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => {
        s2Spawns += 1;
        const bound = bindFactorySession(hooks, s2Spawns === 1 ? s2 : b1Session([], "codex"));
        return s2Spawns === 1 ? Object.assign({}, bound, { closed: rejectedClosed }) : bound;
      },
      onSessionBoundaryReset: (agentId, opts) => { resets.push({ agentId, ...opts }); },
    });
    mgr2.register("bot-closed-rej", { launchId: "l_cr" });
    mgr2.deliver("bot-closed-rej", { id: "m_cr", seq: 1, text: "hi" });
    await vi.waitFor(() => expect(mgr2.snapshot().agents["bot-closed-rej"]?.status).toBe("running"));
    await s2.fire("runtime_event", { kind: "session_init", sessionId: "s_cr" });
    rejectClosed(new Error("transport closed unexpectedly"));
    await vi.waitFor(() => expect(resets).toEqual([{ agentId: "bot-closed-rej", preservePending: true }]));

    // 3. startResult rejection settles pending delivery, calls session.stop, and notifies unread drop!
    const s3 = b1Session([], "codex");
    const s3Stop = vi.spyOn(s3, "stop");
    const s3Dropped: string[] = [];
    const mgr3 = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => {
        const bound = bindFactorySession(hooks, s3);
        return Object.assign({}, bound, {
          start: () => Promise.reject(Object.assign(new Error("start boom"), { code: "start_boom" })),
        });
      },
      prepareUnreadDelivery: async () => ({ kind: "deliver" as const, text: "hi", includeWakeFooter: false }),
      onUnreadDropped: (_id, launchId) => { if (launchId) s3Dropped.push(launchId); },
    });
    mgr3.register("bot-start-rej", { launchId: "l_sr" });
    mgr3.deliver("bot-start-rej", { id: "m_sr", seq: 1, text: "hi", includeWakeFooter: true, unreadLaunchId: "l_sr" });
    await vi.waitFor(() => expect(s3Stop).toHaveBeenCalled());
    expect(s3Dropped).toEqual(["l_sr"]);

    // 4. handshake_timeout & killed_stalled command_failed("session_stopping") emit ZERO spurious runtime error audits!
    const audits: Array<{ scope: string; code: string }> = [];
    const s4 = b1Session([], "codex");
    const mgr4 = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, s4),
      onBotAuditEvent: (_id, ev) => { if (ev.kind === "error") audits.push({ scope: ev.payload.scope, code: ev.payload.code }); },
    });
    mgr4.register("bot-hs", { launchId: "l_hs" });
    mgr4.deliver("bot-hs", { id: "m_hs", seq: 1, text: "hi" });
    await vi.waitFor(() => expect(mgr4.snapshot().agents["bot-hs"]?.status).toBe("running"));
    const owner4 = (mgr4 as unknown as {
      activeSpawnState: Map<string, { spawnFailureReason: string | null; terminationSemantics: string | null }>;
    }).activeSpawnState.get("bot-hs")!;
    owner4.spawnFailureReason = "handshake_timeout";
    (mgr4 as unknown as { handleFailedCommand: (opts: unknown) => void }).handleFailedCommand({
      agentId: "bot-hs",
      owner: owner4,
      commandId: "q_hs",
      inputFailure: true,
      code: "session_stopping",
      detail: "stopping for handshake timeout",
    });
    owner4.spawnFailureReason = null;
    owner4.terminationSemantics = "killed_stalled";
    (mgr4 as unknown as { handleFailedCommand: (opts: unknown) => void }).handleFailedCommand({
      agentId: "bot-hs",
      owner: owner4,
      commandId: "q_st",
      inputFailure: true,
      code: "session_stopping",
      detail: "stopping for stall",
    });
    expect(audits).toEqual([]);

    // 5. idle_timeout hibernation invokes onSessionBoundaryReset(agentId, { preservePending: true })
    //    so pre-hibernation beacons are cleared while any racing in-flight wake in AgentRouter is preserved!
    let nowIdle = 1_000;
    const idleResets: Array<{ agentId: string; preservePending: boolean; dropLaunchId?: string }> = [];
    const s5 = b1Session([], "codex");
    const mgr5 = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, s5),
      now: () => nowIdle,
      idleTimeoutMs: 50,
      onSessionBoundaryReset: (agentId, opts) => { idleResets.push({ agentId, ...opts }); },
    });
    mgr5.register("bot-hib", { launchId: "l_hib" });
    mgr5.deliver("bot-hib", { id: "m_hib", seq: 1, text: "hi" });
    await vi.waitFor(() => expect(mgr5.snapshot().agents["bot-hib"]?.status).toBe("running"));
    await s5.fire("runtime_event", { kind: "turn_end", sessionId: "s_hib" });
    nowIdle += 100;
    (mgr5 as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: nowIdle });
    expect(idleResets).toEqual([{ agentId: "bot-hib", preservePending: true }]);
  });

  it("R8/R12 guards: non-batch sync start throw stops session, teardown try/finally releases stripped unread on respawn throw, and register without runtimeConfig converges pending update", async () => {
    // 1. Non-batch startAttachedSession sync throw MUST call session.stop (no leaked session).
    const sSync = b1Session([], "codex");
    const sSyncStop = vi.spyOn(sSync, "stop");
    const mgrSync = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionSupportsBatchPreparation: false,
      sessionFactory: (hooks) => {
        const bound = bindFactorySession(hooks, sSync);
        return Object.assign({}, bound, {
          start: () => { throw Object.assign(new Error("sync start boom"), { code: "sync_boom" }); },
        });
      },
      prepareUnreadDelivery: async () => ({ kind: "deliver" as const, text: "hi", includeWakeFooter: false }),
    });
    mgrSync.register("bot-sync-throw", { launchId: "l_sync" });
    mgrSync.deliver("bot-sync-throw", { id: "m_sync", seq: 1, text: "hi", includeWakeFooter: true, unreadLaunchId: "l_sync" });
    await vi.waitFor(() => expect(sSyncStop).toHaveBeenCalled());

    // 2. Teardown with strippedInboxUnread whose synchronous respawn throws MUST still invoke onUnreadDropped(..., true).
    const sExit = b1Session([], "codex");
    const droppedOnThrow: Array<{ launchId: string; retryable: boolean }> = [];
    let driverCalls = 0;
    const mgrThrow = createTestManager({
      driverFor: () => {
        driverCalls += 1;
        if (driverCalls >= 2) throw new Error("respawn driver unavailable");
        return b1PersistentDriver();
      },
      sessionFactory: (hooks) => bindFactorySession(hooks, sExit),
      onUnreadDropped: (_id, launchId, retryable) => {
        if (launchId) droppedOnThrow.push({ launchId, retryable: Boolean(retryable) });
      },
    });
    mgrThrow.register("bot-exit-throw", { launchId: "l_e1" });
    mgrThrow.deliver("bot-exit-throw", { id: "m_e1", seq: 1, text: "first" });
    await vi.waitFor(() => expect(mgrThrow.snapshot().agents["bot-exit-throw"]?.status).toBe("running"));
    await sExit.fire("runtime_event", { kind: "session_init", sessionId: "s_e1" });
    // Queue both a non-unread message (triggers respawn on exit) and an unread wake into inbox during stopping.
    const internalThrow = mgrThrow as unknown as {
      state: { agents: Record<string, { inbox: Array<Record<string, unknown>> }> };
    };
    internalThrow.state.agents["bot-exit-throw"]!.inbox.push(
      { id: "m_e2", seq: 2, text: "keep-respawn" },
      { id: "m_e3", seq: 3, text: "unread-wake", includeWakeFooter: true, unreadLaunchId: "l_e3" },
    );
    await mgrThrow.stop("bot-exit-throw").catch(() => {});
    await sExit.fire("exit", { reason: "requested" }).catch(() => {});
    await vi.waitFor(() => expect(droppedOnThrow).toContainEqual({ launchId: "l_e3", retryable: true }));

    // 3. register() without runtimeConfig (e.g. doorbell replay) MUST still converge pendingRuntimeConfigUpdates on warm-idle session.
    const sReg = b1Session([], "codex");
    const sRegStop = vi.spyOn(sReg, "stop");
    const mgrReg = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, sReg),
    });
    mgrReg.register("bot-reg-rc", {
      launchId: "l_r1",
      runtimeConfig: { version: 1, runtime: "codex", model: "gpt-5.4", mode: "default", runtimeConfigRevision: 1 },
    });
    mgrReg.deliver("bot-reg-rc", { id: "m_r1", seq: 1, text: "first" });
    await vi.waitFor(() => expect(mgrReg.snapshot().agents["bot-reg-rc"]?.status).toBe("running"));
    await sReg.fire("runtime_event", { kind: "session_init", sessionId: "s_r1" });
    await expect(mgrReg.updateRuntimeConfig("bot-reg-rc", {
      version: 1, runtime: "codex", model: "o3", mode: "default", runtimeConfigRevision: 2,
    })).resolves.toBe("deferred");
    await sReg.fire("runtime_event", { kind: "turn_end", sessionId: "s_r1" });
    // Simulate a warm-idle doorbell replay arriving via register() without runtimeConfig while pending update exists.
    mgrReg.register("bot-reg-rc", { launchId: "l_r2" });
    await vi.waitFor(() => expect(sRegStop).toHaveBeenCalled());
  });

  it("R9/R13 guards: async-spawn runtimeConfig preservation, turn_completed crash ownership, session_activity/deliver convergence, terminate_stalled reset order, and sync start/resetSession cleanup", async () => {
    const cfg = (rev: number, model: string) => ({
      version: 1 as const,
      runtime: "codex" as const,
      model,
      mode: "default" as const,
      runtimeConfigRevision: rev,
    });

    // 1. updateRuntimeConfig arriving during async sessionFactory open defers & survives attach(), then converges on turn_end.
    let releaseOpen!: () => void;
    const sSpawn1 = b1Session([], "codex");
    const sSpawn1Stop = vi.spyOn(sSpawn1, "stop");
    let openCount = 0;
    const mgrSpawn = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => {
        openCount += 1;
        if (openCount === 1) {
          const bound = bindFactorySession(hooks, sSpawn1);
          return new Promise<typeof bound>((res) => { releaseOpen = () => res(bound); }) as never;
        }
        return bindFactorySession(hooks, b1Session([], "codex"));
      },
    });
    mgrSpawn.register("bot-open-rc", { launchId: "l_o1", runtimeConfig: cfg(1, "gpt-5.4") });
    mgrSpawn.deliver("bot-open-rc", { id: "m_o1", seq: 1, text: "hi" });
    await expect(mgrSpawn.updateRuntimeConfig("bot-open-rc", cfg(2, "o3"))).resolves.toBe("deferred");
    releaseOpen();
    await vi.waitFor(() => expect(mgrSpawn.snapshot().agents["bot-open-rc"]?.status).toBe("running"));
    await sSpawn1.fire("runtime_event", { kind: "turn_end", sessionId: "s_o1" });
    await vi.waitFor(() => expect(sSpawn1Stop).toHaveBeenCalled());

    // 2. turn_completed convergence whose updateSettings resolves after S1 exits & S2 spawns MUST NOT poison S2 with resetting!
    let resolveSettings!: (v: { status: "unsupported" }) => void;
    const sOld = b1Session([], "codex");
    sOld.updateSettings = vi.fn(() => new Promise<{ status: "unsupported" }>((res) => { resolveSettings = res; }));
    const sNew = b1Session([], "codex");
    let sIdx = 0;
    const mgrOwn = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => {
        sIdx += 1;
        return bindFactorySession(hooks, sIdx === 1 ? sOld : sNew);
      },
    });
    mgrOwn.register("bot-own-rc", { launchId: "l_w1", runtimeConfig: cfg(1, "gpt-5.4") });
    mgrOwn.deliver("bot-own-rc", { id: "m_w1", seq: 1, text: "t1" });
    await vi.waitFor(() => expect(mgrOwn.snapshot().agents["bot-own-rc"]?.status).toBe("running"));
    await expect(mgrOwn.updateRuntimeConfig("bot-own-rc", {
      ...cfg(2, "gpt-5.4"),
      reasoningEffort: "high",
    })).resolves.toBe("deferred");
    await sOld.fire("runtime_event", { kind: "turn_end", sessionId: "s_w1" });
    await vi.waitFor(() => expect(sOld.updateSettings).toHaveBeenCalledTimes(1));
    // Crash S1 while updateSettings is in flight, then spawn S2!
    await sOld.fire("exit", { code: 1 });
    mgrOwn.register("bot-own-rc", { launchId: "l_w2", runtimeConfig: { ...cfg(2, "gpt-5.4"), reasoningEffort: "high" } });
    mgrOwn.deliver("bot-own-rc", { id: "m_w2", seq: 2, text: "t2" });
    await vi.waitFor(() => expect(mgrOwn.snapshot().agents["bot-own-rc"]?.status).toBe("running"));
    resolveSettings({ status: "unsupported" });
    await new Promise((r) => setTimeout(r, 20));
    expect(mgrOwn.snapshot().agents["bot-own-rc"]?.resetting).toBe(false);

    // 3. session_activity -> idle converges deferred runtimeConfig (no wedge on subsequent non-register deliver).
    const sAct = b1Session([], "codex");
    const sActStop = vi.spyOn(sAct, "stop");
    const mgrAct = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, sAct),
    });
    mgrAct.register("bot-act-rc", { launchId: "l_a1", runtimeConfig: cfg(1, "gpt-5.4") });
    mgrAct.deliver("bot-act-rc", { id: "m_a1", seq: 1, text: "t1" });
    await vi.waitFor(() => expect(mgrAct.snapshot().agents["bot-act-rc"]?.status).toBe("running"));
    await sAct.fire("runtime_event", { kind: "turn_end", sessionId: "s_a1" });
    await sAct.pushAgentEvent({ type: "session_activity", observation: { status: "running", source: "native" } });
    await expect(mgrAct.updateRuntimeConfig("bot-act-rc", cfg(2, "o3"))).resolves.toBe("deferred");
    await sAct.pushAgentEvent({ type: "session_activity", observation: { status: "idle", source: "native" } });
    await vi.waitFor(() => expect(sActStop).toHaveBeenCalled());

    // 4. terminate_stalled calls onSessionBoundaryReset BEFORE session.stop() and sets terminationSemantics first.
    const order: string[] = [];
    const sOrd = b1Session([], "codex");
    sOrd.stop = vi.fn(async () => {
      order.push("session.stop");
      return { status: "accepted" as const, requestId: "r" };
    });
    let nowOrd = 1_000;
    const mgrOrd = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, sOrd),
      now: () => nowOrd,
      staleThresholdMs: 50,
      onSessionBoundaryReset: () => { order.push("boundary_reset"); },
    });
    mgrOrd.register("bot-ord", { launchId: "l_ord" });
    mgrOrd.deliver("bot-ord", { id: "m_ord", seq: 1, text: "hi" });
    await vi.waitFor(() => expect(mgrOrd.snapshot().agents["bot-ord"]?.status).toBe("running"));
    nowOrd += 100;
    (mgrOrd as unknown as { dispatch(event: object): void }).dispatch({ type: "tick", nowMs: nowOrd });
    expect(order).toEqual(["boundary_reset", "session.stop"]);

    // 5. Sync throw in batch/direct session.start() cleans up sessions map & stops leaked session (failedOpen).
    const sLeak = b1Session([], "codex");
    const sLeakStop = vi.spyOn(sLeak, "stop");
    const mgrLeak = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionSupportsBatchPreparation: true,
      sessionFactory: (hooks) => {
        const bound = bindFactorySession(hooks, sLeak);
        return Object.assign({}, bound, {
          start: () => { throw Object.assign(new Error("sync open throw"), { code: "sync_open_boom" }); },
        });
      },
    });
    mgrLeak.register("bot-leak", { launchId: "l_lk" });
    mgrLeak.deliver("bot-leak", { id: "m_lk", seq: 1, text: "hi" });
    await vi.waitFor(() => expect(sLeakStop).toHaveBeenCalled());
    expect((mgrLeak as unknown as { sessions: Map<string, unknown> }).sessions.has("bot-leak")).toBe(false);
    expect(mgrLeak.snapshot().agents["bot-leak"]?.status).toBe("idle");

    // 6. Unaccepted mid-steer non-unread message (agent:event / IM) hitting command_failed(scope=input, session_closed)
    //    on crash is requeued into agent.inbox (never dropped), while owner stop does NOT requeue it!
    const sEv = b1Session([], "codex");
    const mgrEv = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionFactory: (hooks) => bindFactorySession(hooks, sEv),
    });
    mgrEv.register("bot-ev-crash", { launchId: "l_ev1" });
    mgrEv.deliver("bot-ev-crash", { id: "m_ev_root", seq: 1, text: "root" });
    await vi.waitFor(() => expect(mgrEv.snapshot().agents["bot-ev-crash"]?.status).toBe("running"));
    await sEv.fire("runtime_event", { kind: "session_init", sessionId: "s_ev1" });
    sEv.send = vi.fn(async () => ({ status: "queued" as const, reason: "unsafe_boundary" as const, commandId: "m_ev_steer" }));
    mgrEv.deliver("bot-ev-crash", { id: "m_ev_steer", seq: 2, text: "important webhook" });
    await Promise.resolve();
    await sEv.pushAgentEvent({
      type: "command_failed",
      scope: "input",
      commandId: "m_ev_steer",
      turnId: "test-turn",
      error: { category: "process", code: "session_closed", message: "crashed", retryable: false },
    });
    expect(mgrEv.snapshot().agents["bot-ev-crash"]?.inbox.some((m) => m.id === "m_ev_steer")).toBe(true);

    // 7. R3 P1-1: prepareDeliveryBatch preserves defined unreadLaunchId when coalescing
    //    a cloud wake (with unreadLaunchId) with a trailing local-clone wake (unreadLaunchId: undefined).
    const sBatch = b1Session([], "codex");
    let capturedPrepareBatch:
      | ((batch: Array<{ id: string; kind: "user"; text: string }>) => Promise<Array<{ id: string; kind: "user"; text: string }>>)
      | undefined;
    const preparedLaunchIds: Array<string | undefined> = [];
    const mgrBatch = createTestManager({
      driverFor: () => b1PersistentDriver(),
      sessionSupportsBatchPreparation: true,
      prepareUnreadDelivery: async (_agentId, msg) => {
        preparedLaunchIds.push(msg.unreadLaunchId);
        return { kind: "deliver", text: msg.text, includeWakeFooter: false };
      },
      sessionFactory: (hooks) => {
        capturedPrepareBatch = hooks.prepareDeliveryBatch as typeof capturedPrepareBatch;
        return bindFactorySession(hooks, sBatch);
      },
    });
    mgrBatch.register("bot-batch-launch", { launchId: "l_root" });
    mgrBatch.deliver("bot-batch-launch", { id: "m_root", seq: 1, text: "root" });
    await vi.waitFor(() => expect(capturedPrepareBatch).toBeDefined());
    await sBatch.fire("runtime_event", { kind: "session_init", sessionId: "s_batch" });
    sBatch.send = vi.fn(async (input: { id: string }) => ({ status: "queued" as const, reason: "unsafe_boundary" as const, commandId: input.id }));
    mgrBatch.deliver("bot-batch-launch", {
      id: "m_cloud_wake",
      seq: 2,
      text: "cloud wake",
      includeWakeFooter: true,
      unreadLaunchId: "launch-cloud-1",
    });
    mgrBatch.deliver("bot-batch-launch", {
      id: "m_local_clone_wake",
      seq: 3,
      text: "local clone wake",
      includeWakeFooter: true,
    });
    await Promise.resolve();
    const prepared = await capturedPrepareBatch!([
      { id: "m_cloud_wake", kind: "user", text: "cloud wake" },
      { id: "m_local_clone_wake", kind: "user", text: "local clone wake" },
    ]);
    expect(prepared).toHaveLength(1);
    expect(preparedLaunchIds).toEqual(["launch-cloud-1"]);
  });
});
