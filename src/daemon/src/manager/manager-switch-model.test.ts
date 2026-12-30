import { describe, it, expect, vi } from "vitest";
import { AgentProcessManager, type SessionFactory, type TimelineRecorder } from "./manager-runtime.js";
import type { HostLaunchContext as LaunchContext } from "./host-context.js";
import type { RuntimeConfig } from "../runtime-config.js";
import type { Logger } from "../logger.js";
import { fakeDriver, fakeSession as createFakeSession, stubLogger, type FakeSession } from "../test-utils/daemon-test-harness.js";

function fakeSession(): FakeSession {
  return createFakeSession({
    sessionInstanceId: "switch-model-test",
    immediateStart: true,
    defaultExitRequested: true,
  });
}

const NAMED_CFG: RuntimeConfig = {
  version: 1,
  runtime: "codex",
  model: { kind: "named", name: "opus" },
  mode: { kind: "default" },
};

function makeManager(
  opts: {
    logger?: Logger;
    onAgentSession?: (info: { agentId: string; sessionId: string; launchId: string }) => void;
  } = {},
) {
  const spawns: Array<{ ctx: LaunchContext; prompt: string }> = [];
  let session = fakeSession();
  const sessions: FakeSession[] = [];
  const factory: SessionFactory = ({ ctx }) => {
    spawns.push({ ctx, prompt: ctx.prompt });
    session = fakeSession();
    sessions.push(session);
    return session;
  };
  const mgr = new AgentProcessManager({
    driverFor: () => fakeDriver("codex"),
    baseContextFor: () => ({
      workingDirectory: "/tmp",
      agentId: "a1",
      standingPrompt: "",
      config: {} as LaunchContext["config"],
      credentialProxy: {} as LaunchContext["credentialProxy"],
    }),
    sessionFactory: factory,
    onRuntimeSpawnFailed: vi.fn(),
    onRuntimeSessionEstablished: vi.fn(),
    ...opts,
  });
  return { mgr, spawns, sessions, getSession: () => session };
}

const REWAKE = "You were just switched to a different model. Continue any unfinished work.";

describe("AgentProcessManager.switchModel", () => {
  it("on an idle agent: spawns immediately with the rewake prompt and the new config", () => {
    const { mgr, spawns } = makeManager();
    mgr.register("a1");
    void mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l1", rewakePrompt: REWAKE });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.prompt).toBe(REWAKE);
    expect(spawns[0]!.ctx.config.runtimeConfig).toEqual(NAMED_CFG);
  });

  it("registers a never-registered agent first, then spawns (no throw)", () => {
    const { mgr, spawns } = makeManager();
    // No prior register.
    expect(() =>
      mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l1", rewakePrompt: REWAKE }),
    ).not.toThrow();
    expect(spawns).toHaveLength(1);
  });

  it("on a live agent: enqueues rewake, stops, and respawns exactly once on exit — carrying the prior sessionId as resumeSessionId (no reset_session)", async () => {
    const { mgr, spawns, getSession } = makeManager();
    mgr.register("a1");
    // First spawn + establish a session id.
    mgr.deliver("a1", { seq: 1, text: "hi" });
    expect(spawns).toHaveLength(1);
    await getSession().fire("runtime_event", { kind: "session_init", sessionId: "sess-123" });

    // Switch while live. stop() → onExit drain → single respawn.
    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l2", rewakePrompt: REWAKE });
    await getSession().fire("exit");

    // Exactly two spawns total (initial + one respawn).
    expect(spawns).toHaveLength(2);
    // The respawn resumes the prior session id (preserved — switchModel never
    // dispatches reset_session) and carries the new model.
    expect(spawns[1]!.ctx.config.sessionId).toBe("sess-123");
    expect(spawns[1]!.ctx.config.runtimeConfig).toEqual(NAMED_CFG);
    // FSM sessionId is still set (not nulled by a reset_session).
    expect(mgr.snapshot().agents["a1"]!.sessionId).toBe("sess-123");
  });

  it("a wake landing between switchModel and the respawn queues to inbox (resetting gate), not a double-spawn", async () => {
    const { mgr, spawns, getSession } = makeManager();
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await Promise.resolve();
    await getSession().fire("runtime_event", { kind: "session_init", sessionId: "sess-1" });
    expect(spawns).toHaveLength(1);

    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l2", rewakePrompt: REWAKE });
    // A real unread wake lands mid-switch — must NOT spawn a second process.
    mgr.deliver("a1", { seq: 2, text: "new unread" });
    expect(spawns).toHaveLength(1);
    // The exit drain produces exactly one respawn for the queued rewake + unread.
    await getSession().fire("exit");
    expect(spawns).toHaveLength(2);
  });

  it("idle-branch synchronous spawn throw dispatches exit and clears the resetting gate", async () => {
    const logger = stubLogger();
    let firstSpawn = true;
    const factory: SessionFactory = () => {
      if (firstSpawn) {
        firstSpawn = false;
        throw new Error("spawn boom");
      }
      return fakeSession();
    };
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("codex"),
      baseContextFor: () => ({
        workingDirectory: "/tmp",
        agentId: "a1",
        standingPrompt: "",
        config: {} as LaunchContext["config"],
        credentialProxy: {} as LaunchContext["credentialProxy"],
      }),
      sessionFactory: factory,
      onRuntimeSpawnFailed: vi.fn(),
      onRuntimeSessionEstablished: vi.fn(),
      logger,
    });
    mgr.register("a1");
    await expect(
      mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l1", rewakePrompt: REWAKE }),
    ).rejects.toThrow(/spawn boom/);
    // The gate must have cleared (exit dispatched) — a subsequent wake spawns.
    expect(mgr.snapshot().agents["a1"]!.status).toBe("idle");
  });

  it("doSpawn's 'spawning agent' log includes the resolved model (named → 'opus')", () => {
    const logger = stubLogger();
    const { mgr } = makeManager({ logger });
    mgr.register("a1", { runtimeConfig: NAMED_CFG });
    mgr.deliver("a1", { seq: 1, text: "hi" });
    const spawnLog = logger.calls.info.find(([m]) => m === "spawning agent");
    expect(spawnLog).toBeTruthy();
    expect((spawnLog![1][0] as { model?: string }).model).toBe("opus");
  });

  it("doSpawn logs model 'default' when the config has no model", () => {
    const logger = stubLogger();
    const { mgr } = makeManager({ logger });
    mgr.register("a1"); // no runtimeConfig
    mgr.deliver("a1", { seq: 1, text: "hi" });
    const spawnLog = logger.calls.info.find(([m]) => m === "spawning agent");
    expect((spawnLog![1][0] as { model?: string }).model).toBe("default");
  });

  it("writes no durable reset barrier but fences old in-memory turn ownership", async () => {
    const timelineCalls: string[] = [];
    const timeline: TimelineRecorder = {
      barrierGeneration: () => 0,
      beginTurn: () => {},
      recordAssistantMessage: () => {},
      finalizeTurn: () => {},
      fenceSession: (a) => {
        timelineCalls.push(`fence:${a}`);
      },
      setSession: (a, s) => {
        timelineCalls.push(`session:${a}:${s}`);
        return true;
      },
      resumeSessionId: () => "resumable-sess",
      forgetSession: (a) => {
        timelineCalls.push(`forget:${a}`);
        return true;
      },
    };
    let session = fakeSession();
    const factory: SessionFactory = () => {
      session = fakeSession();
      return session;
    };
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("codex"),
      baseContextFor: () => ({
        workingDirectory: "/tmp",
        agentId: "a1",
        standingPrompt: "",
        config: {} as LaunchContext["config"],
        credentialProxy: {} as LaunchContext["credentialProxy"],
      }),
      sessionFactory: factory,
      onRuntimeSpawnFailed: vi.fn(),
      onRuntimeSessionEstablished: vi.fn(),
      timeline,
    });
    mgr.register("a1");
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await session.fire("runtime_event", { kind: "session_init", sessionId: "sess-live" });
    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l2", rewakePrompt: REWAKE });
    await session.fire("exit");
    // forgetSession — the writer of the reset_session barrier — must never run.
    expect(timelineCalls.some((c) => c.startsWith("forget:"))).toBe(false);
    expect(timelineCalls).toContain("fence:a1");
  });

  // #910 verify-by-test (Cecilia FINAL LOCK §7 / bot-provider-switch plan):
  // model_changed re-home to agent_session only works if a forgetSession:false
  // respawn still emits session_init AND threads the switch's launchId into
  // onAgentSession. Driver-side: resume already yields session_init
  // (codex.test "delivers the prompt on resume too"; cursor system/init;
  // the SDK lane's first typed event). This pins the manager half.
  it("after switchModel respawn, session_init emits onAgentSession with the switch launchId (not the prior wake's)", async () => {
    const sessionsSeen: Array<{ agentId: string; sessionId: string; launchId: string }> = [];
    const { mgr, getSession } = makeManager({
      onAgentSession: (info) => sessionsSeen.push(info),
    });
    mgr.register("a1", { launchId: "wake-l1" });
    mgr.deliver("a1", { seq: 1, text: "hi" });
    await getSession().fire("runtime_event", { kind: "session_init", sessionId: "sess-123" });
    expect(sessionsSeen).toEqual([
      { agentId: "a1", sessionId: "sess-123", launchId: "wake-l1" },
    ]);

    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "switch-l2", rewakePrompt: REWAKE });
    await getSession().fire("exit");
    // Respawn is live; driver resume path emits session_init again (same or new id).
    await getSession().fire("runtime_event", { kind: "session_init", sessionId: "sess-123" });

    expect(sessionsSeen).toHaveLength(2);
    expect(sessionsSeen[1]).toEqual({
      agentId: "a1",
      sessionId: "sess-123",
      launchId: "switch-l2",
    });
  });

  it("idle switchModel cold-start: session_init emits onAgentSession with the switch launchId", async () => {
    const sessionsSeen: Array<{ agentId: string; sessionId: string; launchId: string }> = [];
    const { mgr, getSession } = makeManager({
      onAgentSession: (info) => sessionsSeen.push(info),
    });
    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "switch-l1", rewakePrompt: REWAKE });
    await getSession().fire("runtime_event", { kind: "session_init", sessionId: "sess-new" });
    expect(sessionsSeen).toEqual([
      { agentId: "a1", sessionId: "sess-new", launchId: "switch-l1" },
    ]);
  });

  // Convergence contract (B1): resetSession and switchModel now both route
  // through the shared `restartAgent`; reset writes a durable barrier while a
  // model switch preserves resume state but still fences old in-memory owners.
  // This pins that contract in one place so a future refactor can't silently
  // make switchModel forget or resetSession preserve.
  it("resetSession writes a barrier while switchModel uses only an in-memory fence", async () => {
    const mk = () => {
      const timelineCalls: string[] = [];
      const timeline: TimelineRecorder = {
        barrierGeneration: () => 0,
        beginTurn: () => {},
        recordAssistantMessage: () => {},
        finalizeTurn: () => {},
        fenceSession: (a) => { timelineCalls.push(`fence:${a}`); },
        setSession: () => true,
        resumeSessionId: () => "resumable-sess",
        forgetSession: (a, barrierType) => {
          timelineCalls.push(`forget:${a}:${barrierType ?? "reset_session"}`);
          return true;
        },
      };
      const mgr = new AgentProcessManager({
        driverFor: () => fakeDriver("codex"),
        baseContextFor: () => ({
          workingDirectory: "/tmp",
          agentId: "a1",
          standingPrompt: "",
          config: {} as LaunchContext["config"],
          credentialProxy: {} as LaunchContext["credentialProxy"],
        }),
        sessionFactory: () => fakeSession(),
        onRuntimeSpawnFailed: vi.fn(),
        onRuntimeSessionEstablished: vi.fn(),
        timeline,
      });
      mgr.register("a1");
      return { mgr, timelineCalls };
    };

    // reset (idle branch) → forgetSession called with the reset_session barrier.
    const r = mk();
    await r.mgr.resetSession("a1", { runtimeConfig: NAMED_CFG, launchId: "l1", rewakePrompt: REWAKE });
    expect(r.timelineCalls).toContain("forget:a1:reset_session");

    // switch (idle branch) → forgetSession never called.
    const s = mk();
    await s.mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l1", rewakePrompt: REWAKE });
    expect(s.timelineCalls.some((c) => c.startsWith("forget:"))).toBe(false);
    expect(s.timelineCalls).toContain("fence:a1");
  });

  it("rejects switchModel after stopAll begins shutdown and invokes onAgentTeardown before switching", async () => {
    const teardowns: Array<{ agentId: string; reason: string }> = [];
    const { mgr } = makeManager({
      onAgentTeardown: (agentId, reason) => {
        teardowns.push({ agentId, reason });
      },
    } as Partial<Parameters<typeof makeManager>[0]> & {
      onAgentTeardown?: (agentId: string, reason: string) => void;
    });
    mgr.register("a1");
    await mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l-td", rewakePrompt: REWAKE });
    expect(teardowns).toEqual([{ agentId: "a1", reason: "model_switch" }]);

    await mgr.stopAll();
    await expect(
      mgr.switchModel("a1", { runtimeConfig: NAMED_CFG, launchId: "l-shut", rewakePrompt: REWAKE }),
    ).rejects.toThrow(/shutting down/i);
  });
});
