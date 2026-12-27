import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig } from "@alook/shared";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { createTimelineRecorder } from "../timeline/recorder.js";
import { readResumeControlState } from "../timeline/timeline.js";
import { fakeDriver, fakeSession, stubLogger, type FakeSession } from "../test-utils/daemon-test-harness.js";
import { resolveAccountEnvPatch, resolvePinnedLaunchAccount } from "./account-env.js";
import { AccountStoreError, type AccountStore } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-rollover-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SEED_MSG = {
  seq: "#1",
  channel: "/s#1/c",
  sender: "@u#1",
  content: { text: "prior" },
  time: "2026-12-27T00:00:00+00:00",
};

describe("Account session rollover & account ownership", () => {
  it("persists sessionAccountId and reset_session barriers across idle, busy, stopped, sleeping, and cold-start bots", async () => {
    const workRoot = makeTmp();
    const botIds = ["bot_idle", "bot_busy", "bot_stopped", "bot_sleeping", "bot_other"] as const;
    for (const id of botIds) mkdirSync(join(workRoot, id), { recursive: true });
    const runtimeByBot: Record<string, BuiltinBackendId> = {
      bot_idle: "agy",
      bot_busy: "agy",
      bot_stopped: "agy",
      bot_sleeping: "agy",
      bot_other: "claude",
    };
    const activeByBackend: Record<string, string | null> = { agy: "acc_a", claude: "acc_claude_1" };
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: (id) => runtimeByBot[id] ?? null,
    });
    timeline.setSession("bot_stopped", "sess-stopped-a", undefined, "acc_a");
    timeline.recordInboxPull("bot_stopped", null, [SEED_MSG]);
    timeline.setSession("bot_sleeping", "sess-sleeping-a", undefined, "acc_a");
    timeline.recordInboxPull("bot_sleeping", null, [SEED_MSG]);
    timeline.setSession("bot_other", "sess-other-claude", undefined, "acc_claude_1");
    timeline.recordInboxPull("bot_other", null, [SEED_MSG]);

    const seenSessionIds: Record<string, Array<string | undefined>> = {
      bot_idle: [], bot_busy: [], bot_stopped: [], bot_sleeping: [], bot_other: [],
    };
    const sessions: Record<string, FakeSession[]> = {
      bot_idle: [], bot_busy: [], bot_stopped: [], bot_sleeping: [], bot_other: [],
    };
    const mgr = new AgentProcessManager({
      driverFor: (agentId, rc) => fakeDriver(rc?.runtime ?? runtimeByBot[agentId] ?? "claude"),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: join(workRoot, agentId) }),
      activeAccountIdFor: (backendId) => activeByBackend[backendId] ?? null,
      sessionFactory: ({ ctx }) => {
        seenSessionIds[ctx.agentId]!.push(ctx.config.sessionId);
        const s = fakeSession({ closeOnStop: true });
        sessions[ctx.agentId]!.push(s);
        return s as never;
      },
      timeline,
      logger: stubLogger(),
    });
    try {
      mgr.register("bot_idle", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-idle-a" });
      mgr.register("bot_busy", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-busy-a" });
      mgr.register("bot_stopped", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-stopped-a" });
      mgr.register("bot_other", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude" }),
        sessionId: "sess-other-claude",
      });

      mgr.deliver("bot_idle", { id: "m-idle-1", text: "hi" });
      mgr.deliver("bot_busy", { id: "m-busy-1", text: "working" });
      await drainEventTasks();
      sessions.bot_idle[0]!.startResolver?.();
      sessions.bot_busy[0]!.startResolver?.();
      await vi.waitFor(() => {
        expect(mgr.snapshot().agents.bot_idle.turnId).toBe("test-turn");
        expect(mgr.snapshot().agents.bot_busy.turnId).toBe("test-turn");
      });
      await sessions.bot_idle[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-idle-a" });
      await sessions.bot_busy[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-busy-a" });
      await sessions.bot_idle[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["m-idle-1"],
        result: { outcome: "success", backendSessionId: "sess-idle-a" },
      });
      await drainEventTasks();
      expect(readResumeControlState(join(workRoot, "bot_idle", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { sessionAccountId: "acc_a" },
      });

      // Switch agy acc_a -> acc_b without passing sleeping bot IDs.
      activeByBackend.agy = "acc_b";
      await mgr.rolloverBackendSessions(["agy"]);
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_idle.status).toBe("idle"); });

      for (const id of ["bot_idle", "bot_stopped"] as const) {
        expect(readResumeControlState(join(workRoot, id, ".context_timeline"))).toMatchObject({
          kind: "state",
          state: { fullBarrier: "reset_session" },
        });
      }
      expect(readResumeControlState(join(workRoot, "bot_other", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: null, sessionAccountId: "acc_claude_1" },
      });

      await sessions.bot_busy[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["m-busy-1"],
        result: { outcome: "success", backendSessionId: "sess-busy-a" },
      });
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_busy.status).toBe("idle"); });
      expect(readResumeControlState(join(workRoot, "bot_busy", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: "reset_session" },
      });

      // Cloud agent:wake re-injects stale acc_a sessionId for every agy bot (incl. unregistered bot_sleeping).
      mgr.register("bot_idle", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-idle-a" });
      mgr.register("bot_busy", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-busy-a" });
      mgr.register("bot_stopped", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-stopped-a" });
      mgr.register("bot_sleeping", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        sessionId: "sess-sleeping-a",
      });
      mgr.deliver("bot_idle", { id: "m-idle-2", text: "after switch" });
      mgr.deliver("bot_busy", { id: "m-busy-2", text: "after switch" });
      mgr.deliver("bot_stopped", { id: "m-stopped-2", text: "after switch" });
      mgr.deliver("bot_sleeping", { id: "m-sleeping-2", text: "after switch" });
      mgr.deliver("bot_other", { id: "m-other-1", text: "still claude" });

      await vi.waitFor(() => {
        expect(seenSessionIds.bot_idle).toHaveLength(2);
        expect(seenSessionIds.bot_busy).toHaveLength(2);
        expect(seenSessionIds.bot_stopped).toHaveLength(1);
        expect(seenSessionIds.bot_sleeping).toHaveLength(1);
        expect(seenSessionIds.bot_other).toHaveLength(1);
      });
      expect(seenSessionIds.bot_idle).toEqual([undefined, undefined]);
      expect(seenSessionIds.bot_busy).toEqual([undefined, undefined]);
      expect(seenSessionIds.bot_stopped).toEqual([undefined]);
      expect(seenSessionIds.bot_sleeping).toEqual([undefined]);
      expect(seenSessionIds.bot_other).toEqual(["sess-other-claude"]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("rolls over in-flight spawning, crashing, stopAgent-during-start, and TOCTOU-pinned bots cleanly", async () => {
    const workRoot = makeTmp();
    for (const id of ["bot_spawn", "bot_crash", "bot_stop_start"]) {
      mkdirSync(join(workRoot, id), { recursive: true });
    }
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: () => "claude",
    });
    let activeAccount: string | null = "acc_a";
    let releaseFirstSpawn!: () => void;
    const firstSpawnGate = new Promise<void>((resolve) => { releaseFirstSpawn = resolve; });
    let releaseStopStart!: () => void;
    const stopStartGate = new Promise<void>((resolve) => { releaseStopStart = resolve; });
    const seenSpawns: Record<string, Array<{ sessionId: string | undefined; pinned: string | null | undefined }>> = {
      bot_spawn: [], bot_crash: [], bot_stop_start: [],
    };
    const sessions: Record<string, FakeSession[]> = { bot_spawn: [], bot_crash: [], bot_stop_start: [] };

    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(workRoot, agentId),
        resolveAccountEnv: () => ({ pool: "claude", accountId: activeAccount, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => activeAccount,
      sessionFactory: async ({ ctx }) => {
        seenSpawns[ctx.agentId]!.push({
          sessionId: ctx.config.sessionId,
          pinned: ctx.pinnedAccountEnv?.accountId,
        });
        if (ctx.agentId === "bot_spawn" && seenSpawns.bot_spawn.length === 1) await firstSpawnGate;
        if (ctx.agentId === "bot_stop_start" && seenSpawns.bot_stop_start.length === 1) await stopStartGate;
        const s = fakeSession({ closeOnStop: true });
        sessions[ctx.agentId]!.push(s);
        return s as never;
      },
      timeline,
      logger: stubLogger(),
    });
    try {
      timeline.setSession("bot_stop_start", "sess-stop-a", undefined, "acc_a");
      timeline.recordInboxPull("bot_stop_start", null, [SEED_MSG]);

      mgr.register("bot_spawn", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.register("bot_crash", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.register("bot_stop_start", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude" }),
        sessionId: "sess-stop-a",
      });

      mgr.deliver("bot_spawn", { id: "sp-1", text: "spawning" });
      mgr.deliver("bot_crash", { id: "cr-1", text: "running" });
      mgr.deliver("bot_stop_start", { id: "st-1", text: "starting" });
      await drainEventTasks();
      sessions.bot_crash[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_crash.turnId).toBe("test-turn"); });
      await sessions.bot_crash[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-crash-a" });
      await drainEventTasks();

      activeAccount = "acc_b";
      await mgr.rolloverBackendSessions(["claude"]);

      await mgr.stop("bot_stop_start");
      releaseStopStart();
      await drainEventTasks();
      expect(readResumeControlState(join(workRoot, "bot_stop_start", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: "reset_session" },
      });
      mgr.deliver("bot_stop_start", { id: "st-2", text: "wake acc_b" });
      await vi.waitFor(() => { expect(seenSpawns.bot_stop_start).toHaveLength(2); });
      expect(seenSpawns.bot_stop_start).toEqual([
        { sessionId: "sess-stop-a", pinned: "acc_a" },
        { sessionId: undefined, pinned: "acc_b" },
      ]);

      releaseFirstSpawn();
      await vi.waitFor(() => { expect(seenSpawns.bot_spawn).toHaveLength(2); });
      expect(seenSpawns.bot_spawn).toEqual([
        { sessionId: undefined, pinned: "acc_a" },
        { sessionId: undefined, pinned: "acc_b" },
      ]);
      sessions.bot_spawn[1]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_spawn.turnId).toBe("test-turn"); });
      await sessions.bot_spawn[1]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-spawn-b" });
      await sessions.bot_spawn[1]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["sp-1"],
        result: { outcome: "success", backendSessionId: "sess-spawn-b" },
      });
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_spawn.status).toBe("running"); });

      await sessions.bot_crash[0]!.fire("exit", { code: 1 });
      await vi.waitFor(() => { expect(seenSpawns.bot_crash).toHaveLength(2); });
      expect(seenSpawns.bot_crash).toEqual([
        { sessionId: undefined, pinned: "acc_a" },
        { sessionId: undefined, pinned: "acc_b" },
      ]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("blocks deliver() during async teardown, converges skipped admissions, and serializes rollover with updateSettings", async () => {
    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => { releaseTeardown = resolve; });
    let releaseLiveSettings!: () => void;
    const liveSettingsGate = new Promise<void>((resolve) => { releaseLiveSettings = resolve; });
    const teardownCalls: string[] = [];
    const sentToOld: string[] = [];
    const updateSettingsBusy = vi.fn(async () => ({ status: "applied" as const }));
    const updateSettingsIdle = vi.fn(async () => {
      await liveSettingsGate;
      return { status: "applied" as const };
    });
    const sessions: Record<string, FakeSession[]> = {
      bot_teardown: [], bot_cfg: [], bot_idle_cfg: [], bot_skip: [],
    };
    let releaseSkipPrep!: () => void;
    const skipPrepGate = new Promise<void>((resolve) => { releaseSkipPrep = resolve; });

    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      onAgentTeardown: async (agentId, reason) => {
        teardownCalls.push(`${agentId}:${reason}`);
        if (agentId === "bot_teardown" && reason === "runtime_config") await teardownGate;
      },
      prepareUnreadDelivery: async (agentId) => {
        if (agentId === "bot_skip") {
          await skipPrepGate;
          return { kind: "skip" };
        }
        return { kind: "deliver", text: "ok", includeWakeFooter: false };
      },
      sessionFactory: ({ ctx }) => {
        const idx = sessions[ctx.agentId]!.length;
        const s = fakeSession({
          closeOnStop: true,
          onSend: (m) => { if (ctx.agentId === "bot_teardown" && idx === 0) sentToOld.push(m.text); },
        });
        if (ctx.agentId === "bot_cfg") {
          (s as unknown as { updateSettings: typeof updateSettingsBusy }).updateSettings = updateSettingsBusy;
        } else if (ctx.agentId === "bot_idle_cfg") {
          (s as unknown as { updateSettings: typeof updateSettingsIdle }).updateSettings = updateSettingsIdle;
        }
        sessions[ctx.agentId]!.push(s);
        return s as never;
      },
      logger: stubLogger(),
    });
    try {
      // 1. deliver() arriving during async onAgentTeardown queues for S2 and never hits discarded S1.
      mgr.register("bot_teardown", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.deliver("bot_teardown", { id: "td-1", text: "boot" });
      await drainEventTasks();
      sessions.bot_teardown[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_teardown.turnId).toBe("test-turn"); });
      await sessions.bot_teardown[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["td-1"],
        result: { outcome: "success", backendSessionId: "sess-td-1" },
      });
      await drainEventTasks();

      const rolloverPromise = mgr.rolloverBackendSessions(["claude"]);
      await drainEventTasks();
      mgr.deliver("bot_teardown", { id: "td-2", text: "must-hit-new-session" });
      releaseTeardown();
      await rolloverPromise;
      await vi.waitFor(() => { expect(sessions.bot_teardown).toHaveLength(2); });
      expect(sentToOld).toEqual([]);
      expect(teardownCalls.filter((c) => c === "bot_teardown:runtime_config")).toHaveLength(1);

      // 2. Busy bot with concurrent updateSettings + pendingAccountRollover skips updateSettings and rolls over.
      mgr.register("bot_cfg", { runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }) });
      mgr.deliver("bot_cfg", { id: "cfg-1", text: "work" });
      await drainEventTasks();
      sessions.bot_cfg[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_cfg.turnId).toBe("test-turn"); });
      await mgr.updateRuntimeConfig("bot_cfg", makeRuntimeConfig({
        runtime: "claude", reasoningEffort: "high", runtimeConfigRevision: 2,
      }));
      await mgr.rolloverBackendSessions(["claude"]);
      await sessions.bot_cfg[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["cfg-1"],
        result: { outcome: "success", backendSessionId: "sess-cfg-1" },
      });
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_cfg.status).toBe("idle"); });
      expect(updateSettingsBusy).not.toHaveBeenCalled();

      // 3. Idle bot mid-await session.updateSettings + concurrent rolloverBackendSessions serializes cleanly.
      mgr.register("bot_idle_cfg", {
        runtimeConfig: makeRuntimeConfig({ runtime: "claude", runtimeConfigRevision: 1 }),
      });
      mgr.deliver("bot_idle_cfg", { id: "ic-1", text: "boot" });
      await drainEventTasks();
      sessions.bot_idle_cfg[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_idle_cfg.turnId).toBe("test-turn"); });
      await sessions.bot_idle_cfg[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["ic-1"],
        result: { outcome: "success", backendSessionId: "sess-ic-1" },
      });
      await drainEventTasks();
      const cfgPromise = mgr.updateRuntimeConfig("bot_idle_cfg", makeRuntimeConfig({
        runtime: "claude", reasoningEffort: "high", runtimeConfigRevision: 2,
      }));
      await vi.waitFor(() => expect(updateSettingsIdle).toHaveBeenCalledTimes(1));
      await mgr.rolloverBackendSessions(["claude"]);
      releaseLiveSettings();
      await expect(cfgPromise).resolves.toBe("saved_for_start");
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_idle_cfg.status).toBe("idle"); });
      expect(teardownCalls.filter((c) => c === "bot_idle_cfg:runtime_config")).toHaveLength(1);

      // 4. Skipped admission triggers pendingAccountRollover instead of stranding idle bot.
      mgr.register("bot_skip", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.deliver("bot_skip", { id: "sk-1", text: "boot" });
      await drainEventTasks();
      sessions.bot_skip[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_skip.turnId).toBe("test-turn"); });
      await sessions.bot_skip[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["sk-1"],
        result: { outcome: "success", backendSessionId: "sess-sk-1" },
      });
      await drainEventTasks();
      mgr.deliver("bot_skip", { id: "sk-2", text: "unread", includeWakeFooter: true, unreadLaunchId: "l-sk" });
      await drainEventTasks();
      await mgr.rolloverBackendSessions(["claude"]);
      releaseSkipPrep();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_skip.status).toBe("idle"); });
    } finally {
      await mgr.stopAll();
    }
  });

  it("keeps Claude custom-endpoint bots untouched on managed Claude account switches without per-turn session wipes", async () => {
    const workRoot = makeTmp();
    mkdirSync(join(workRoot, "bot_custom"), { recursive: true });
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: () => "claude",
    });
    const sessions: FakeSession[] = [];
    const seenSessions: Array<string | undefined> = [];
    const customConfig = makeRuntimeConfig({
      runtime: "claude",
      provider: { kind: "custom", apiUrl: "https://proxy.example.invalid", apiKey: "sk-test" },
    });
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(workRoot, agentId),
        resolveAccountEnv: (_b, opts) => ({
          pool: "claude",
          accountId: opts?.hasCustomEndpoint ? null : "acc_managed_1",
          env: {},
          stripKeys: [],
        }),
      }),
      activeAccountIdFor: (_b, opts) => (opts?.hasCustomEndpoint ? null : "acc_managed_1"),
      sessionFactory: ({ ctx }) => {
        seenSessions.push(ctx.config.sessionId);
        const s = fakeSession({ closeOnStop: true });
        sessions.push(s);
        return s as never;
      },
      timeline,
      logger: stubLogger(),
    });
    try {
      mgr.register("bot_custom", { runtimeConfig: customConfig });
      mgr.deliver("bot_custom", { id: "c1", text: "turn 1" });
      await drainEventTasks();
      sessions[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_custom.turnId).toBe("test-turn"); });
      await sessions[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-custom-1" });
      await sessions[0]!.pushAgentEvent({
        type: "turn_completed", turnId: "test-turn", commandIds: ["c1"],
        result: { outcome: "success", backendSessionId: "sess-custom-1" },
      });
      await drainEventTasks();

      // Must remain running (NOT wiped after turn_completed) and untouched by Claude pool rollover!
      expect(mgr.snapshot().agents.bot_custom.status).toBe("running");
      await mgr.rolloverBackendSessions(["claude"]);
      await drainEventTasks();
      expect(mgr.snapshot().agents.bot_custom.status).toBe("running");
      expect(readResumeControlState(join(workRoot, "bot_custom", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: null, sessionAccountId: null },
      });
      expect(seenSessions).toEqual([undefined]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("aborts sync spawn cleanly on non-AccountStoreError, pins AccountStoreError, and clears state on barrier/open failure", async () => {
    const logger = stubLogger();
    const fenceSession = vi.fn();
    let resolveBehavior: "fs_error" | "store_error" | "ok" = "fs_error";
    let rejectOpen = true;
    const seen: Array<{ sessionId: string | undefined; pinnedError?: string }> = [];
    let activeAccount: string | null = "acc_a";
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const droppedLaunches: string[] = [];

    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => {
          if (resolveBehavior === "fs_error") throw new Error("EACCES: permission denied");
          if (resolveBehavior === "store_error") {
            throw new AccountStoreError("AGY_VERSION_UNSUPPORTED", "upgrade agy");
          }
          return { pool: "claude", accountId: activeAccount, env: {}, stripKeys: [] };
        },
      }),
      activeAccountIdFor: () => activeAccount,
      onUnreadDropped: (_id, launchId) => { if (launchId) droppedLaunches.push(launchId); },
      sessionFactory: async ({ ctx }) => {
        seen.push({ sessionId: ctx.config.sessionId, pinnedError: ctx.pinnedAccountError?.code });
        if (rejectOpen) {
          await openGate;
          rejectOpen = false;
          throw new Error("spawn exploded");
        }
        return fakeSession({ closeOnStop: true }) as never;
      },
      timeline: {
        barrierGeneration: () => 0,
        beginTurn: () => {},
        recordInboxPull: () => {},
        recordAssistantMessage: () => {},
        finalizeTurn: () => {},
        fenceSession,
        setSession: () => true,
        resumeSessionId: () => null,
        resolveResumeSession: () => ({
          kind: "none", stalledSessionId: null, fencedSessionId: null, sessionAccountId: "acc_a",
        }),
        recordSessionStall: () => true,
        clearSessionStall: () => true,
        forgetSession: () => false,
      },
      logger,
    });
    try {
      // 1. Non-AccountStoreError from resolveAccountEnv aborts cleanly (never wedges in "starting").
      mgr.register("bot_fs", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      expect(() => mgr.deliver("bot_fs", {
        id: "fs-1", text: "wake", includeWakeFooter: true, unreadLaunchId: "launch-fs",
      })).toThrow("EACCES");
      expect(mgr.snapshot().agents.bot_fs.status).toBe("idle");
      expect(droppedLaunches).toEqual(["launch-fs"]);

      // 2. AccountStoreError is pinned on ctx.pinnedAccountError without crashing sync spawn.
      resolveBehavior = "store_error";
      rejectOpen = false;
      mgr.register("bot_err", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.deliver("bot_err", { id: "err-1", text: "wake" });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toEqual({ sessionId: undefined, pinnedError: "AGY_VERSION_UNSUPPORTED" });

      // 3. failedOpen + timeline.forgetSession returning false clears in-memory state and fences session.
      resolveBehavior = "ok";
      rejectOpen = true;
      mgr.register("bot_fail", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }), sessionId: "sess-a" });
      mgr.deliver("bot_fail", { id: "f1", text: "first" });
      await drainEventTasks();

      activeAccount = "acc_b";
      await mgr.rolloverBackendSessions(["claude"]);
      releaseOpen();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_fail.status).toBe("idle"); });
      expect(fenceSession).toHaveBeenCalledWith("bot_fail");
      expect(logger.calls.warn.some(([msg]) => msg.includes("failed to persist resume barrier"))).toBe(true);

      mgr.deliver("bot_fail", { id: "f2", text: "second" });
      await vi.waitFor(() => expect(seen).toHaveLength(3));
      expect(seen.slice(1)).toEqual([
        { sessionId: "sess-a", pinnedError: undefined },
        { sessionId: undefined, pinnedError: undefined },
      ]);
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it("defers queued messages while starting under rollover, aborts stale open before start, and tolerates omitted/throwing activeAccountIdFor", async () => {
    // 1. Async sessionFactory open-time switch aborts before session.start(first) and respawns on acc_b with first.
    let activeAccount: string | null = "acc_a";
    let releaseFirstOpen!: () => void;
    const firstOpenGate = new Promise<void>((resolve) => { releaseFirstOpen = resolve; });
    const starts: Array<{ account: string | null; text: string }> = [];
    const sends: Array<{ account: string | null; text: string }> = [];
    const sessions: Array<{ account: string | null; sess: ReturnType<typeof fakeSession> }> = [];
    let spawnCount = 0;

    const mgr1 = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: activeAccount, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => activeAccount,
      sessionFactory: async ({ ctx }) => {
        spawnCount += 1;
        const pinned = ctx.pinnedAccountEnv?.accountId ?? null;
        if (spawnCount === 1) await firstOpenGate;
        const s = fakeSession({ closeOnStop: true });
        const origStart = s.start.bind(s);
        const origSend = s.send.bind(s);
        s.start = (input) => {
          starts.push({ account: pinned, text: input.text });
          return origStart(input);
        };
        s.send = (input) => {
          sends.push({ account: pinned, text: input.text });
          return origSend(input);
        };
        sessions.push({ account: pinned, sess: s });
        return s as never;
      },
    });
    try {
      mgr1.register("bot_open", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgr1.deliver("bot_open", { id: "m1", text: "first message" });
      await vi.waitFor(() => expect(spawnCount).toBe(1));
      activeAccount = "acc_b";
      await mgr1.rolloverBackendSessions(["codex-cli"]);
      releaseFirstOpen();
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      expect(starts[0]).toEqual({ account: "acc_b", text: "first message" });
    } finally {
      await mgr1.stopAll().catch(() => {});
    }

    // 2. Queued M2 during "starting" + pendingAccountRollover is NOT sent to stale acc_a when session.start resolves.
    let active2: string | null = "acc_a";
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
    const s2Starts: Array<{ account: string | null; text: string }> = [];
    const s2Sends: Array<{ account: string | null; text: string }> = [];
    const s2Sessions: Array<{ account: string | null; sess: ReturnType<typeof fakeSession> }> = [];
    let s2Count = 0;

    const mgr2 = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: active2, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => active2,
      sessionFactory: ({ ctx }) => {
        s2Count += 1;
        const pinned = ctx.pinnedAccountEnv?.accountId ?? null;
        const s = fakeSession({ closeOnStop: true });
        const origStart = s.start.bind(s);
        const origSend = s.send.bind(s);
        s.start = async (input) => {
          s2Starts.push({ account: pinned, text: input.text });
          if (s2Count === 1) await startGate;
          return origStart(input);
        };
        s.send = (input) => {
          s2Sends.push({ account: pinned, text: input.text });
          return origSend(input);
        };
        s2Sessions.push({ account: pinned, sess: s });
        return s as never;
      },
    });
    try {
      mgr2.register("bot_q", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgr2.deliver("bot_q", { id: "q1", text: "turn one" });
      await vi.waitFor(() => expect(s2Starts).toHaveLength(1));
      active2 = "acc_b";
      await mgr2.rolloverBackendSessions(["codex-cli"]);
      mgr2.deliver("bot_q", { id: "q2", text: "queued for acc_b" });
      releaseStart();
      await drainEventTasks();
      expect(s2Sends).toEqual([]);
      await s2Sessions[0]!.sess.pushAgentEvent({
        type: "turn_completed",
        turnId: "test-turn",
        commandIds: ["q1"],
        result: { outcome: "success", backendSessionId: "sess-q1" },
      });
      await vi.waitFor(() => expect(s2Starts).toHaveLength(2));
      expect(s2Starts[1]).toEqual({ account: "acc_b", text: "queued for acc_b" });
    } finally {
      await mgr2.stopAll().catch(() => {});
    }

    // 3. Omitting activeAccountIdFor with resolveAccountEnv does not cause a rollover loop,
    // and throwing AccountStoreError from activeAccountIdFor does not wedge in "starting".
    let omitSpawns = 0;
    const omitSessions: Array<ReturnType<typeof fakeSession>> = [];
    const mgrOmit = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: "acc_a", env: {}, stripKeys: [] }),
      }),
      sessionFactory: () => {
        omitSpawns += 1;
        const s = fakeSession({ closeOnStop: true });
        omitSessions.push(s);
        return s as never;
      },
    });
    const throwSessions: Array<ReturnType<typeof fakeSession>> = [];
    const mgrThrow = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      activeAccountIdFor: () => { throw new AccountStoreError("UNSAFE_PATH", "unsafe home"); },
      sessionFactory: ({ ctx }) => {
        expect(ctx.pinnedAccountError?.code).toBe("UNSAFE_PATH");
        const s = fakeSession({ closeOnStop: true });
        throwSessions.push(s);
        return s as never;
      },
    });
    try {
      mgrOmit.register("bot_omit", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrOmit.deliver("bot_omit", { id: "o1", text: "hello" });
      await vi.waitFor(() => expect(omitSessions).toHaveLength(1));
      omitSessions[0]!.startResolver?.();
      await vi.waitFor(() => expect(mgrOmit.snapshot().agents.bot_omit.status).toBe("running"));
      await omitSessions[0]!.pushAgentEvent({
        type: "turn_completed",
        turnId: "test-turn",
        commandIds: ["o1"],
        result: { outcome: "success", backendSessionId: "sess-o1" },
      });
      await drainEventTasks();
      expect(omitSpawns).toBe(1);
      expect(mgrOmit.snapshot().agents.bot_omit.status).toBe("running");

      mgrThrow.register("bot_throw", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrThrow.deliver("bot_throw", { id: "th1", text: "hello" });
      await vi.waitFor(() => expect(throwSessions).toHaveLength(1));
      throwSessions[0]!.startResolver?.();
      await vi.waitFor(() => expect(mgrThrow.snapshot().agents.bot_throw.status).toBe("running"));
    } finally {
      await mgrOmit.stopAll().catch(() => {});
      await mgrThrow.stopAll().catch(() => {});
    }

    // 4. resolveAccountEnvPatch short-circuits claude + hasCustomEndpoint before calling getActiveAccount.
    const throwingStore = {
      getActiveAccount: () => { throw new AccountStoreError("UNSAFE_PATH", "should not be called"); },
    } as unknown as AccountStore;
    expect(resolveAccountEnvPatch(throwingStore, "claude", { hasCustomEndpoint: true })).toEqual({
      pool: "claude", accountId: null, env: {}, stripKeys: [],
    });

    // 5. resolvePinnedLaunchAccount captures AccountStoreError from resolveAccountEnv without calling activeAccountIdFor.
    const activeSpy = vi.fn(() => "acc_a");
    expect(resolvePinnedLaunchAccount({
      backendId: "agy",
      hasCustomEndpoint: false,
      resolveAccountEnv: () => { throw new AccountStoreError("UNSAFE_PATH", "bad path"); },
      activeAccountIdFor: activeSpy,
    })).toEqual({ accountId: null, pinnedAccountError: { code: "UNSAFE_PATH", message: "bad path" } });
    expect(activeSpy).not.toHaveBeenCalled();

    // 6. timeline.setSession(..., undefined) clears stale sessionAccountId instead of leaving it sticky.
    const tlWorkRoot = makeTmp();
    mkdirSync(join(tlWorkRoot, "bot_sticky"), { recursive: true });
    const tlRec = createTimelineRecorder({
      timelineDirFor: (id) => join(tlWorkRoot, id, ".context_timeline"),
      providerFor: () => "codex-cli",
    });
    expect(tlRec.setSession("bot_sticky", "sess-a", "inst-1", "acc_a")).toBe(true);
    expect(readResumeControlState(join(tlWorkRoot, "bot_sticky", ".context_timeline"))).toMatchObject({
      kind: "state",
      state: { sessionAccountId: "acc_a" },
    });
    expect(tlRec.setSession("bot_sticky", "sess-b", "inst-2", undefined)).toBe(true);
    const cleared = readResumeControlState(join(tlWorkRoot, "bot_sticky", ".context_timeline"));
    expect(cleared.kind === "state" && cleared.state.sessionAccountId).toBeUndefined();

    // 7. Non-batch prepareUnreadDelivery aborts before start if rollover fires during runUnreadPreparation.
    let activePrep: string | null = "acc_a";
    let releasePrep!: () => void;
    const prepGate = new Promise<void>((resolve) => { releasePrep = resolve; });
    const prepStarts: Array<{ account: string | null; text: string }> = [];
    const prepDrops: Array<{ launchId?: string; retryable?: boolean }> = [];
    const mgrPrep = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: activePrep, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => activePrep,
      prepareUnreadDelivery: async () => {
        await prepGate;
        return { kind: "deliver", text: "prepared unread", includeWakeFooter: true };
      },
      onUnreadDropped: (_id, launchId, retryable) => { prepDrops.push({ launchId, retryable }); },
      sessionFactory: ({ ctx }) => {
        const pinned = ctx.pinnedAccountEnv?.accountId ?? null;
        const s = fakeSession({ closeOnStop: true });
        const origStart = s.start.bind(s);
        s.start = (input) => {
          prepStarts.push({ account: pinned, text: input.text });
          return origStart(input);
        };
        return s as never;
      },
    });
    try {
      mgrPrep.register("bot_prep", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrPrep.deliver("bot_prep", {
        id: "p1", text: "unread", includeWakeFooter: true, unreadLaunchId: "launch-p1",
      });
      await drainEventTasks();
      activePrep = "acc_b";
      await mgrPrep.rolloverBackendSessions(["codex-cli"]);
      releasePrep();
      await vi.waitFor(() => expect(mgrPrep.snapshot().agents.bot_prep.status).toBe("idle"));
      expect(prepStarts).toEqual([]);
      expect(prepDrops).toContainEqual({ launchId: "launch-p1", retryable: true });
    } finally {
      await mgrPrep.stopAll().catch(() => {});
    }

    // 8. Throwing activeAccountIdFor in attach(session) when resolveAccountEnv succeeded must NOT
    // fabricate a rollover, wipe session state, or loop.
    const attachRoot = makeTmp();
    mkdirSync(join(attachRoot, "bot_attach_throw"), { recursive: true });
    const attachTl = createTimelineRecorder({
      timelineDirFor: (id) => join(attachRoot, id, ".context_timeline"),
      providerFor: () => "codex-cli",
    });
    attachTl.setSession("bot_attach_throw", "sess-legacy", undefined, undefined);
    let attachSpawns = 0;
    const attachSessions: Array<ReturnType<typeof fakeSession>> = [];
    const mgrAttachThrow = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(attachRoot, agentId),
        resolveAccountEnv: () => ({ pool: "codex", accountId: null, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => { throw new Error("transient EMFILE"); },
      timeline: attachTl,
      sessionFactory: ({ ctx }) => {
        attachSpawns += 1;
        // Legacy undefined sessionAccountId is preserved for Default (null) launches!
        expect(ctx.config.sessionId).toBe("sess-legacy");
        const s = fakeSession({ closeOnStop: true });
        attachSessions.push(s);
        return s as never;
      },
    });
    try {
      mgrAttachThrow.register("bot_attach_throw", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }),
        sessionId: "sess-legacy",
      });
      mgrAttachThrow.deliver("bot_attach_throw", { id: "at1", text: "hello" });
      await vi.waitFor(() => expect(attachSessions).toHaveLength(1));
      attachSessions[0]!.startResolver?.();
      await vi.waitFor(() => expect(mgrAttachThrow.snapshot().agents.bot_attach_throw.status).toBe("running"));
      await drainEventTasks();
      expect(attachSpawns).toBe(1);
      expect(readResumeControlState(join(attachRoot, "bot_attach_throw", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: null },
      });
    } finally {
      await mgrAttachThrow.stopAll().catch(() => {});
    }

    // 9. Production batch path (sessionSupportsBatchPreparation: true) aborts mixed [unread, non-unread]
    // batch cleanly on rollover during runUnreadPreparation, requeuing non-unread onto acc_b!
    let batchAcct: string | null = "acc_a";
    let releaseBatchPrep!: () => void;
    const batchPrepGate = new Promise<void>((resolve) => { releaseBatchPrep = resolve; });
    const batchDrops: Array<{ launchId?: string; retryable?: boolean }> = [];
    const batchSpawns: Array<{ account: string | null; text: string }> = [];
    let batchSpawnCount = 0;
    const mgrBatch = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      sessionSupportsBatchPreparation: true,
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: batchAcct, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => batchAcct,
      prepareUnreadDelivery: async () => {
        await batchPrepGate;
        return { kind: "deliver", text: "batch unread", includeWakeFooter: true };
      },
      onUnreadDropped: (_id, launchId, retryable) => { batchDrops.push({ launchId, retryable }); },
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        batchSpawnCount += 1;
        const pinned = ctx.pinnedAccountEnv?.accountId ?? null;
        const s = fakeSession({ closeOnStop: true });
        const origStart = s.start.bind(s);
        s.start = async (input) => {
          if (batchSpawnCount === 1 && prepareDeliveryBatch) {
            const prepared = await prepareDeliveryBatch([input], { delivery: "prompt" });
            if (prepared.length === 0) return { status: "skipped", commandId: input.id };
          }
          batchSpawns.push({ account: pinned, text: input.text });
          return origStart(input);
        };
        return s as never;
      },
    });
    try {
      mgrBatch.register("bot_batch", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrBatch.deliver("bot_batch", {
        id: "b1", text: "unread", includeWakeFooter: true, unreadLaunchId: "launch-b1",
      });
      await drainEventTasks();
      batchAcct = "acc_b";
      await mgrBatch.rolloverBackendSessions(["codex-cli"]);
      releaseBatchPrep();
      await vi.waitFor(() => expect(mgrBatch.snapshot().agents.bot_batch.status).toBe("idle"));
      expect(batchSpawns).toEqual([]);
      expect(batchDrops).toContainEqual({ launchId: "launch-b1", retryable: true });
    } finally {
      await mgrBatch.stopAll().catch(() => {});
    }
  });
});
