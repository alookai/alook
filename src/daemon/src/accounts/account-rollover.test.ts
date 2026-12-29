import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getBuiltinBackendCapabilities,
  type BuiltinBackendId,
  type BuiltinBackendSpecs,
} from "@alook/agent-driver";
import {
  createAgentDriverRegistry,
  createAgentDriverSdkWithRegistry,
  type BackendAdapter,
  type RuntimeLane,
} from "@alook/agent-driver/adapter-author";
import { createFakeAgentDriverHost } from "@alook/agent-driver/testing";
import { makeRuntimeConfig } from "@alook/shared";
import { CredentialBroker } from "../credentials/credential-broker.js";
import { createDaemonAgentDriverHost } from "../manager/agent-driver-host.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { createTimelineRecorder } from "../timeline/recorder.js";
import { readResumeControlState } from "../timeline/timeline.js";
import { fakeDriver, fakeSession, type FakeSession } from "../test-utils/daemon-test-harness.js";
import {
  AGY_DEFAULT_ISOLATED_SESSION_SCOPE,
  createAccountEnvResolver,
  pinLaunchAccountEnv,
  resolveAccountEnvPatch,
} from "./account-env.js";
import { AccountStore, AccountStoreError } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(prefix = "account-rollover-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function completeTurn(session: FakeSession, commandId: string, backendSessionId: string): Promise<void> {
  return session.pushAgentEvent({
    type: "turn_completed",
    turnId: "test-turn",
    commandIds: [commandId],
    result: { outcome: "success", backendSessionId },
  });
}

function createHarness(opts: {
  workRoot?: string;
  runtimes?: Record<string, BuiltinBackendId>;
  active?: Record<string, string | null>;
  withTimeline?: boolean;
  extra?: Partial<ConstructorParameters<typeof AgentProcessManager>[0]>;
  onSession?: (
    agentId: string,
    session: FakeSession,
    pinned: string | null | undefined,
    sessionId: string | undefined,
  ) => void | Promise<void>;
}) {
  const workRoot = opts.workRoot ?? makeTmp();
  const runtimes = opts.runtimes ?? {};
  const active = opts.active ?? { agy: "acc_a", claude: "acc_a", "codex-cli": "acc_a" };
  const timeline = opts.withTimeline === false
    ? undefined
    : createTimelineRecorder({
        timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
        providerFor: (id) => runtimes[id] ?? "codex-cli",
      });
  const sessions: Record<string, FakeSession[]> = {};
  const spawns: Record<string, Array<{ sessionId: string | undefined; pinned: string | null | undefined }>> = {};

  const mgr = new AgentProcessManager({
    driverFor: (id) => fakeDriver(runtimes[id] ?? "codex-cli"),
    baseContextFor: (agentId) => ({
      agentId,
      workingDirectory: join(workRoot, agentId),
      resolveAccountEnv: (backend, launchOpts) => ({
        pool: backend === "claude" ? "claude" : backend === "agy" ? "agy" : "codex",
        accountId: backend === "claude" && launchOpts?.hasCustomEndpoint ? null : (active[backend] ?? null),
        env: {},
        stripKeys: [],
      }),
    }),
    activeAccountIdFor: (backend, launchOpts) =>
      backend === "claude" && launchOpts?.hasCustomEndpoint ? null : (active[backend] ?? null),
    ...(timeline ? { timeline } : {}),
    sessionFactory: async ({ agentId, ctx }) => {
      const backend = ctx.config.runtimeConfig?.runtime ?? runtimes[agentId] ?? "codex-cli";
      let pinned: string | null | undefined;
      try {
        pinned = ctx.resolveAccountEnv?.(backend as BuiltinBackendId)?.accountId;
      } catch {
        pinned = undefined;
      }
      (spawns[agentId] ??= []).push({ sessionId: ctx.config.sessionId, pinned });
      const s = fakeSession({ closeOnStop: true });
      await opts.onSession?.(agentId, s, pinned, ctx.config.sessionId);
      (sessions[agentId] ??= []).push(s);
      return s as never;
    },
    ...opts.extra,
  });

  return { workRoot, active, timeline, sessions, spawns, mgr };
}

describe("Account session rollover & declarative sessionOwner SSOT", () => {
  it("blocks stale sessionId across idle, busy, stopped, sleeping, and preserves a->b->a bounce", async () => {
    const workRoot = makeTmp();
    const ids = ["bot_idle", "bot_busy", "bot_stopped", "bot_sleep", "bot_bounce"] as const;
    for (const id of ids) mkdirSync(join(workRoot, id), { recursive: true });
    const runtimes: Record<string, BuiltinBackendId> = {
      bot_idle: "agy",
      bot_busy: "agy",
      bot_stopped: "agy",
      bot_sleep: "agy",
      bot_bounce: "agy",
    };
    const h = createHarness({ workRoot, runtimes, active: { agy: "acc_a" } });
    for (const id of ["bot_stopped", "bot_sleep", "bot_bounce"] as const) {
      h.timeline!.setSession(id, `sess-${id}-a`, undefined, "acc_a");
      h.timeline!.recordInboxPull(id, null, [SEED_MSG]);
    }

    try {
      for (const id of ["bot_idle", "bot_busy", "bot_stopped"] as const) {
        h.mgr.register(id, { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      }
      h.mgr.deliver("bot_idle", { id: "i1", text: "wake idle" });
      h.mgr.deliver("bot_busy", { id: "b1", text: "wake busy" });
      await vi.waitFor(() => {
        expect(h.sessions.bot_idle).toHaveLength(1);
        expect(h.sessions.bot_busy).toHaveLength(1);
      });
      h.sessions.bot_idle[0]!.startResolver?.();
      h.sessions.bot_busy[0]!.startResolver?.();
      await vi.waitFor(() => {
        expect(h.mgr.snapshot().agents.bot_idle.turnId).toBe("test-turn");
        expect(h.mgr.snapshot().agents.bot_busy.turnId).toBe("test-turn");
      });
      await h.sessions.bot_idle[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-idle-a" });
      await h.sessions.bot_busy[0]!.pushAgentEvent({ type: "session_started", backendSessionId: "sess-busy-a" });
      await completeTurn(h.sessions.bot_idle[0]!, "i1", "sess-idle-a");
      await drainEventTasks();
      expect(readResumeControlState(join(workRoot, "bot_idle", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { sessionOwner: { sessionId: "sess-idle-a", accountId: "acc_a" } },
      });

      // Switch agy acc_a -> acc_b. Live idle rolls over; sleeping/stopped keep sessionOwner on disk (no disk wipe!).
      h.active.agy = "acc_b";
      await h.mgr.rolloverBackendSessions(["agy"]);
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_idle.status).toBe("idle"));
      expect(readResumeControlState(join(workRoot, "bot_bounce", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fullBarrier: null, sessionOwner: { sessionId: "sess-bot_bounce-a", accountId: "acc_a" } },
      });

      // Busy bot finishes acc_a turn, then rolls over cleanly.
      await completeTurn(h.sessions.bot_busy[0]!, "b1", "sess-busy-a");
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_busy.status).toBe("idle"));

      // Cloud wake re-injects stale acc_a sessionIds -> all agy bots on acc_b start fresh (sessionId: undefined).
      for (const id of ["bot_idle", "bot_busy", "bot_stopped", "bot_sleep"] as const) {
        h.mgr.register(id, { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: `sess-${id}-a` });
        h.mgr.deliver(id, { id: `w-${id}`, text: "after switch" });
      }
      await vi.waitFor(() => {
        expect(h.spawns.bot_idle).toHaveLength(2);
        expect(h.spawns.bot_busy).toHaveLength(2);
        expect(h.spawns.bot_stopped).toHaveLength(1);
        expect(h.spawns.bot_sleep).toHaveLength(1);
      });
      expect(h.spawns.bot_idle[1]).toEqual({ sessionId: undefined, pinned: "acc_b" });
      expect(h.spawns.bot_busy[1]).toEqual({ sessionId: undefined, pinned: "acc_b" });
      expect(h.spawns.bot_stopped[0]).toEqual({ sessionId: undefined, pinned: "acc_b" });
      expect(h.spawns.bot_sleep[0]).toEqual({ sessionId: undefined, pinned: "acc_b" });

      // Accidental bounce acc_b -> acc_a preserves bot_bounce's acc_a session (SSOT advantage over eager wipe!).
      h.active.agy = "acc_a";
      h.mgr.register("bot_bounce", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        sessionId: "sess-bot_bounce-a",
      });
      h.mgr.deliver("bot_bounce", { id: "bn-1", text: "back on acc_a" });
      await vi.waitFor(() => expect(h.spawns.bot_bounce).toHaveLength(1));
      expect(h.spawns.bot_bounce[0]).toEqual({ sessionId: "sess-bot_bounce-a", pinned: "acc_a" });
    } finally {
      await h.mgr.stopAll().catch(() => {});
    }
  });

  it("blocks cross-provider sessionOwner pollution, preserves Default legacy, and resumes no-timeline", async () => {
    const workRoot = makeTmp();
    mkdirSync(join(workRoot, "bot_xprov"), { recursive: true });
    mkdirSync(join(workRoot, "bot_legacy"), { recursive: true });
    const runtimes: Record<string, BuiltinBackendId> = { bot_xprov: "claude", bot_legacy: "codex-cli" };
    const h = createHarness({ workRoot, runtimes, active: { claude: "acc_c1", "codex-cli": null } });

    // P1-1: bot_xprov runs claude (acc_c1, sess-c1), switches to codex-cli (Default null, sess-x1),
    // then claude pool switches to Default null and bot returns to claude -> MUST NOT resume acc_c1's sess-c1!
    h.timeline!.setSession("bot_xprov", "sess-c1", undefined, "acc_c1");
    h.timeline!.recordInboxPull("bot_xprov", null, [SEED_MSG]);
    runtimes.bot_xprov = "codex-cli";
    h.timeline!.setSession("bot_xprov", "sess-x1", undefined, null);
    h.timeline!.recordInboxPull("bot_xprov", null, [SEED_MSG]);
    runtimes.bot_xprov = "claude";
    h.active.claude = null;

    // Legacy undefined sessionOwner preserves Default launches and clears stale owner on undefined.
    h.timeline!.setSession("bot_legacy", "sess-leg-1", undefined, "acc_old");
    h.timeline!.setSession("bot_legacy", "sess-leg-1", undefined, undefined);
    h.timeline!.recordInboxPull("bot_legacy", null, [SEED_MSG]);
    const legacyCtl = readResumeControlState(join(workRoot, "bot_legacy", ".context_timeline"));
    expect(legacyCtl.kind === "state" && legacyCtl.state.sessionOwner).toBeUndefined();

    // P1-2: no-timeline manager still resumes managed-account sessions and clears on rolloverBackendSessions.
    const noTl = createHarness({ withTimeline: false, active: { "codex-cli": "acc_a" } });
    try {
      h.mgr.register("bot_xprov", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }), sessionId: "sess-c1" });
      h.mgr.deliver("bot_xprov", { id: "xp-1", text: "back to claude" });
      h.mgr.register("bot_legacy", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }),
        sessionId: "sess-leg-1",
      });
      h.mgr.deliver("bot_legacy", { id: "lg-1", text: "legacy default" });
      await vi.waitFor(() => {
        expect(h.spawns.bot_xprov).toHaveLength(1);
        expect(h.spawns.bot_legacy).toHaveLength(1);
      });
      expect(h.spawns.bot_xprov[0]).toEqual({ sessionId: undefined, pinned: null });
      expect(h.spawns.bot_legacy[0]).toEqual({ sessionId: "sess-leg-1", pinned: null });

      noTl.mgr.register("bot_notl", {
        runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }),
        sessionId: "sess-notl-a",
      });
      noTl.mgr.deliver("bot_notl", { id: "nt-1", text: "resume on acc_a" });
      await vi.waitFor(() => expect(noTl.sessions.bot_notl[0]?.startResolver).toBeTypeOf("function"));
      expect(noTl.spawns.bot_notl[0]).toEqual({ sessionId: "sess-notl-a", pinned: "acc_a" });
      noTl.sessions.bot_notl[0]!.startResolver!();
      await vi.waitFor(() => expect(noTl.mgr.snapshot().agents.bot_notl.status).toBe("running"));
      await completeTurn(noTl.sessions.bot_notl[0]!, "nt-1", "sess-notl-a");
      noTl.active["codex-cli"] = "acc_b";
      await noTl.mgr.rolloverBackendSessions(["codex-cli"]);
      await vi.waitFor(() => expect(noTl.mgr.snapshot().agents.bot_notl.status).toBe("idle"));
      noTl.mgr.deliver("bot_notl", { id: "nt-2", text: "fresh on acc_b" });
      await vi.waitFor(() => expect(noTl.spawns.bot_notl).toHaveLength(2));
      expect(noTl.spawns.bot_notl[1]).toEqual({ sessionId: undefined, pinned: "acc_b" });
    } finally {
      await h.mgr.stopAll().catch(() => {});
      await noTl.mgr.stopAll().catch(() => {});
    }
  });

  it("handles async open abort, starting queue guard, teardown race, updateSettings, and custom Claude", async () => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((r) => { releaseOpen = r; });
    let releaseTeardown!: () => void;
    const tdGate = new Promise<void>((r) => { releaseTeardown = r; });
    let holdOpen = true;
    let holdTd = false;
    const starts: Array<{ id: string; pinned: string | null | undefined; text: string }> = [];
    const sends: string[] = [];

    const h = createHarness({
      runtimes: { bot_open: "codex-cli", bot_start: "codex-cli", bot_cfg: "codex-cli", bot_custom: "claude" },
      active: { "codex-cli": "acc_a", claude: "acc_c1" },
      extra: {
        onAgentTeardown: async (agentId, reason) => {
          if (agentId === "bot_cfg" && reason === "runtime_config" && holdTd) await tdGate;
        },
      },
      onSession: async (agentId, s, pinned) => {
        if (agentId === "bot_open" && holdOpen) {
          holdOpen = false;
          await openGate;
        }
        const origStart = s.start.bind(s);
        const origSend = s.send.bind(s);
        s.start = (input) => {
          starts.push({ id: agentId, pinned, text: input.text });
          return origStart(input);
        };
        s.send = (input) => {
          sends.push(`${agentId}:${input.text}`);
          return origSend(input);
        };
      },
    });

    try {
      // 1. Async open-time switch aborts stale acc_a before start() and immediately respawns on acc_b with first msg.
      h.mgr.register("bot_open", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      h.mgr.deliver("bot_open", { id: "o1", text: "open-first" });
      await vi.waitFor(() => expect(h.spawns.bot_open).toHaveLength(1));
      h.active["codex-cli"] = "acc_b";
      await h.mgr.rolloverBackendSessions(["codex-cli"]);
      releaseOpen();
      await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_open")).toHaveLength(1));
      expect(starts.find((x) => x.id === "bot_open")).toEqual({ id: "bot_open", pinned: "acc_b", text: "open-first" });

      // 2. Starting bot with queued M2 under rollover defers M2 (canSend=false) until acc_c respawn.
      h.mgr.register("bot_start", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      h.mgr.deliver("bot_start", { id: "s1", text: "turn-1" });
      await vi.waitFor(() => expect(h.sessions.bot_start).toHaveLength(1));
      h.active["codex-cli"] = "acc_c";
      await h.mgr.rolloverBackendSessions(["codex-cli"]);
      h.mgr.deliver("bot_start", { id: "s2", text: "queued-for-acc-c" });
      h.sessions.bot_start[0]!.startResolver?.();
      await drainEventTasks();
      expect(sends.filter((x) => x.startsWith("bot_start:"))).toEqual([]);
      await completeTurn(h.sessions.bot_start[0]!, "s1", "sess-st-b");
      await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_start")).toHaveLength(2));
      expect(starts.filter((x) => x.id === "bot_start")[1]).toEqual({
        id: "bot_start",
        pinned: "acc_c",
        text: "queued-for-acc-c",
      });

      // 3. updateSettings throw + async teardown deliver() guard + custom Claude untouched.
      const customCfg = makeRuntimeConfig({
        runtime: "claude",
        provider: { kind: "custom", apiUrl: "https://custom.invalid", apiKey: "test-key" },
      });
      h.mgr.register("bot_custom", { runtimeConfig: customCfg });
      h.mgr.deliver("bot_custom", { id: "cu-1", text: "custom hi" });
      await vi.waitFor(() => expect(h.sessions.bot_custom).toHaveLength(1));
      h.sessions.bot_custom[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_custom.status).toBe("running"));
      await completeTurn(h.sessions.bot_custom[0]!, "cu-1", "sess-cu-1");
      h.active.claude = "acc_c2";
      await h.mgr.rolloverBackendSessions(["claude"]);
      expect(h.mgr.snapshot().agents.bot_custom.status).toBe("running");

      h.mgr.register("bot_cfg", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli", reasoningEffort: "low" }) });
      h.mgr.deliver("bot_cfg", { id: "cf-1", text: "init" });
      await vi.waitFor(() => expect(h.sessions.bot_cfg).toHaveLength(1));
      h.sessions.bot_cfg[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg.status).toBe("running"));
      await completeTurn(h.sessions.bot_cfg[0]!, "cf-1", "sess-cf-1");

      let rejectSettings!: (err: Error) => void;
      h.sessions.bot_cfg[0]!.updateSettings = () => new Promise((_res, rej) => { rejectSettings = rej; });
      holdTd = true;
      const updP = h.mgr.updateRuntimeConfig(
        "bot_cfg",
        makeRuntimeConfig({ runtime: "codex-cli", reasoningEffort: "high", runtimeConfigRevision: 2 }),
      );
      await vi.waitFor(() => expect(rejectSettings).toBeTypeOf("function"));
      h.active["codex-cli"] = "acc_d";
      await h.mgr.rolloverBackendSessions(["codex-cli"]);
      rejectSettings(new Error("settings boom"));
      await drainEventTasks();
      // deliver() during async onAgentTeardown must NOT send onto dying acc_c session!
      h.mgr.deliver("bot_cfg", { id: "cf-2", text: "during-teardown" });
      expect(sends.filter((x) => x.startsWith("bot_cfg:"))).toEqual([]);
      releaseTeardown();
      await updP;
      await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_cfg")).toHaveLength(2));
      expect(starts.filter((x) => x.id === "bot_cfg")[1]).toEqual({
        id: "bot_cfg",
        pinned: "acc_d",
        text: "during-teardown",
      });

      // Second updateSettings resolves after rollover marks pendingAccountRollover -> while-loop restarts cleanly.
      h.sessions.bot_cfg[1]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg.status).toBe("running"));
      await completeTurn(h.sessions.bot_cfg[1]!, "cf-2", "sess-cf-2");
      let resolveSettings2!: (r: { status: "applied" }) => void;
      h.sessions.bot_cfg[1]!.updateSettings = () => new Promise((res) => { resolveSettings2 = res as never; });
      holdTd = false;
      const updP2 = h.mgr.updateRuntimeConfig(
        "bot_cfg",
        makeRuntimeConfig({ runtime: "codex-cli", reasoningEffort: "medium", runtimeConfigRevision: 3 }),
      );
      await vi.waitFor(() => expect(resolveSettings2).toBeTypeOf("function"));
      h.active["codex-cli"] = "acc_e";
      await h.mgr.rolloverBackendSessions(["codex-cli"]);
      resolveSettings2({ status: "applied" });
      expect(await updP2).toBe("saved_for_start");
    } finally {
      await h.mgr.stopAll().catch(() => {});
    }
  });

  it("aborts batch/non-batch unread prep cleanly (onSkipped/onReturned + mixed non-unread requeue)", async () => {
    const events: string[] = [];
    let activeAcct: string | null = "acc_a";
    let releasePrep!: () => void;
    const prepGate = new Promise<void>((r) => { releasePrep = r; });

    // 1. Production batch path on a RUNNING idle session with REAL mixed [unread, non-unread] in inputDeliveries!
    const batchStarts: Array<{ pinned: string | null | undefined; text: string }> = [];
    let batchCount = 0;
    let firstSession!: FakeSession;
    let releaseCoalesce!: () => void;
    const coalesceGate = new Promise<void>((r) => { releaseCoalesce = r; });
    const queuedForBatch: Array<{ id: string; kind: "user"; text: string }> = [];
    const mgrBatch = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      sessionSupportsBatchPreparation: true,
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: activeAcct, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => activeAcct,
      prepareUnreadDelivery: async () => {
        await prepGate;
        return {
          kind: "deliver",
          text: "prepared unread",
          includeWakeFooter: true,
          onReturned: (retryable) => { events.push(`batch:onReturned:${retryable}`); },
        };
      },
      onUnreadDropped: (_id, launchId, retryable) => { events.push(`batch:drop:${launchId}:${retryable}`); },
      sessionFactory: ({ ctx, prepareDeliveryBatch }) => {
        batchCount += 1;
        const pinned = ctx.resolveAccountEnv?.("codex-cli")?.accountId;
        const s = fakeSession({ closeOnStop: true });
        if (batchCount === 1) firstSession = s;
        const origStart = s.start.bind(s);
        const origSend = s.send.bind(s);
        s.start = async (input) => {
          batchStarts.push({ pinned, text: input.text });
          return origStart(input);
        };
        s.send = async (input) => {
          if (batchCount === 1 && prepareDeliveryBatch) {
            queuedForBatch.push({ id: input.id, kind: "user", text: input.text });
            if (queuedForBatch.length === 1) {
              await coalesceGate;
              const prepared = await prepareDeliveryBatch([...queuedForBatch], { delivery: "prompt" });
              if (prepared.length === 0) return { status: "skipped", commandId: input.id };
            }
            return { status: "accepted", commandId: input.id, delivery: "prompt", turnId: "t-batch" };
          }
          return origSend(input);
        };
        return s as never;
      },
    });

    // 2. Non-batch paths: post-prep skip (onSkipped without drop) and open-time unread abort.
    let releaseSkip!: () => void;
    const skipGate = new Promise<void>((r) => { releaseSkip = r; });
    let releaseOpenUnread!: () => void;
    const openUnreadGate = new Promise<void>((r) => { releaseOpenUnread = r; });
    const mgrSkip = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        resolveAccountEnv: () => ({ pool: "codex", accountId: activeAcct, env: {}, stripKeys: [] }),
      }),
      activeAccountIdFor: () => activeAcct,
      prepareUnreadDelivery: async () => {
        await skipGate;
        return { kind: "skip", onSkipped: () => { events.push("nonbatch:onSkipped"); } };
      },
      onUnreadDropped: (_id, launchId, retryable) => { events.push(`nonbatch:drop:${launchId}:${retryable}`); },
      sessionFactory: async ({ agentId }) => {
        if (agentId === "bot_open_u") await openUnreadGate;
        return fakeSession({ closeOnStop: true }) as never;
      },
    });

    try {
      // Establish running idle session on acc_a first so BOTH u1 and nu-1 enter state.inputDeliveries!
      mgrBatch.register("bot_b", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrBatch.deliver("bot_b", { id: "boot", text: "boot" });
      await vi.waitFor(() => expect(firstSession).toBeDefined());
      firstSession.startResolver?.();
      await vi.waitFor(() => expect(mgrBatch.snapshot().agents.bot_b.status).toBe("running"));
      await completeTurn(firstSession, "boot", "s-boot");
      await drainEventTasks();

      mgrBatch.deliver("bot_b", { id: "u1", text: "unread", includeWakeFooter: true, unreadLaunchId: "L-1" });
      mgrBatch.deliver("bot_b", { id: "nu-1", text: "direct non-unread" });
      await vi.waitFor(() => expect(queuedForBatch).toHaveLength(2));
      releaseCoalesce();
      await drainEventTasks();
      activeAcct = "acc_b";
      await mgrBatch.rolloverBackendSessions(["codex-cli"]);
      releasePrep();
      await vi.waitFor(() => expect(batchStarts).toHaveLength(2));
      expect(batchStarts[1]).toEqual({ pinned: "acc_b", text: "direct non-unread" });
      expect(events).toContain("batch:onReturned:true");
      expect(events).toContain("batch:drop:L-1:true");

      // Non-batch skip under rollover: calls onSkipped, never calls notifyUnreadDropped!
      mgrSkip.register("bot_s", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrSkip.deliver("bot_s", { id: "u2", text: "unread", includeWakeFooter: true, unreadLaunchId: "L-2" });
      await drainEventTasks();
      activeAcct = "acc_c";
      await mgrSkip.rolloverBackendSessions(["codex-cli"]);
      releaseSkip();
      await vi.waitFor(() => expect(mgrSkip.snapshot().agents.bot_s.status).toBe("idle"));
      expect(events).toContain("nonbatch:onSkipped");
      expect(events.some((e) => e.startsWith("nonbatch:drop:L-2"))).toBe(false);

      // Open-time rollover on unread wake aborts cleanly with retryable drop (no prep run).
      mgrSkip.register("bot_open_u", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrSkip.deliver("bot_open_u", { id: "u3", text: "unread", includeWakeFooter: true, unreadLaunchId: "L-open" });
      await drainEventTasks();
      activeAcct = "acc_d";
      await mgrSkip.rolloverBackendSessions(["codex-cli"]);
      releaseOpenUnread();
      await vi.waitFor(() => expect(events).toContain("nonbatch:drop:L-open:true"));
    } finally {
      await mgrBatch.stopAll().catch(() => {});
      await mgrSkip.stopAll().catch(() => {});
    }
  });

  it("verifies real createDaemonAgentDriverHost isolation, zero voucher leak, and safe callbacks", async () => {
    const root = makeTmp("real-host-rollover-");
    const accountsDir = join(root, "accounts");
    const voucherDir = join(root, "vouchers");
    const store = new AccountStore({ accountsDir, hostHomeDir: root });
    const accA = store.addOrUpdateAccount("codex", { id: "acc_a", label: "Primary" });
    const accB = store.addOrUpdateAccount("codex", { id: "acc_b", label: "Backup" });
    store.switchAccount("codex", "acc_a");
    const resolver = createAccountEnvResolver(store, { hostHomeDir: root });
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1", voucherDir });
    const mintSpy = vi.spyOn(broker, "mint");

    const releaseCtx = {
      reason: "requested_stop" as const,
      signal: AbortSignal.timeout(5_000),
      deadlineAt: Date.now() + 5_000,
    };
    const prepHost = (
      agentId: string,
      backend: BuiltinBackendId,
      launchId: string,
      resolveAccountEnv: ReturnType<typeof pinLaunchAccountEnv>["resolveAccountEnv"],
    ) => createDaemonAgentDriverHost({
      agentId,
      workingDirectory: root,
      standingPrompt: "test",
      prompt: "hi",
      agentCliPath: "/usr/local/bin/alook",
      resolveAccountEnv,
      credentialProxy: { broker, proxyUrl: "http://127.0.0.1:1", runnerKey: "rk_1", capabilities: ["read"] },
      config: { runtimeConfig: makeRuntimeConfig({ runtime: backend }) },
    }).prepareExecution!({ launchId, workingDirectory: root, backend });

    // 1. Real createDaemonAgentDriverHost pins acc_a CODEX_HOME even after store switches to acc_b.
    const pinnedA = pinLaunchAccountEnv({
      backendId: "codex-cli",
      hasCustomEndpoint: false,
      resolveAccountEnv: resolver,
    });
    store.switchAccount("codex", "acc_b");
    const prepA = await prepHost("bot_real", "codex-cli", "L1", pinnedA.resolveAccountEnv);
    expect(prepA.ok).toBe(true);
    if (prepA.ok) {
      expect(prepA.resource.environmentLayers.hostStatic?.CODEX_HOME).toBe(accA.homeDir);
      await prepA.resource.release(releaseCtx);
    }

    // 2. Next launch resolves acc_b CODEX_HOME.
    const pinnedB = pinLaunchAccountEnv({
      backendId: "codex-cli",
      hasCustomEndpoint: false,
      resolveAccountEnv: resolver,
    });
    const prepB = await prepHost("bot_real", "codex-cli", "L2", pinnedB.resolveAccountEnv);
    expect(prepB.ok).toBe(true);
    if (prepB.ok) {
      expect(prepB.resource.environmentLayers.hostStatic?.CODEX_HOME).toBe(accB.homeDir);
      await prepB.resource.release(releaseCtx);
    }

    // 3. Pinned AccountStoreError returns configuration error AND never mints a voucher (zero voucher leak!).
    mintSpy.mockClear();
    const pinnedErr = pinLaunchAccountEnv({
      backendId: "agy",
      hasCustomEndpoint: false,
      resolveAccountEnv: () => { throw new AccountStoreError("AGY_VERSION_UNSUPPORTED", "upgrade agy"); },
    });
    expect(pinnedErr.hasError).toBe(true);
    const prepErr = await prepHost("bot_err", "agy", "L3", pinnedErr.resolveAccountEnv);
    expect(prepErr).toEqual({
      ok: false,
      error: { category: "configuration", code: "AGY_VERSION_UNSUPPORTED", message: "upgrade agy", retryable: false },
    });
    expect(mintSpy).not.toHaveBeenCalled();

    // 4. resolveAccountEnvPatch short-circuits claude + hasCustomEndpoint; pinLaunchAccountEnv falls back to
    // activeAccountIdFor when resolveAccountEnv is omitted; non-AccountStoreError in sync spawn aborts & drops unread;
    // throwing activeAccountIdFor during attach() neither loops nor wipes state.
    const throwingStore = {
      getActiveAccount: () => { throw new AccountStoreError("UNSAFE_PATH", "should not run"); },
    } as unknown as AccountStore;
    expect(resolveAccountEnvPatch(throwingStore, "claude", { hasCustomEndpoint: true })).toEqual({
      pool: "claude",
      accountId: null,
      env: {},
      stripKeys: [],
    });

    expect(pinLaunchAccountEnv({
      backendId: "codex-cli",
      hasCustomEndpoint: false,
      activeAccountIdFor: () => "acc_a",
    })).toEqual({ accountId: "acc_a", hasError: false });

    const droppedEio: Array<string | undefined> = [];
    const mgrSyncErr = new AgentProcessManager({
      driverFor: () => fakeDriver("codex-cli"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: root,
        resolveAccountEnv: () => { throw new Error("unexpected EIO"); },
      }),
      onUnreadDropped: (_id, launchId) => { droppedEio.push(launchId); },
      sessionFactory: () => fakeSession({ closeOnStop: true }) as never,
    });
    mgrSyncErr.register("bot_eio", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
    expect(() => mgrSyncErr.deliver("bot_eio", {
      id: "u-eio",
      text: "hi",
      includeWakeFooter: true,
      unreadLaunchId: "L-eio",
    })).toThrow("unexpected EIO");
    expect(droppedEio).toEqual(["L-eio"]);

    const mgrThrow = createHarness({
      extra: {
        activeAccountIdFor: () => { throw new Error("transient EMFILE"); },
      },
    });
    try {
      mgrThrow.mgr.register("bot_t", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      mgrThrow.mgr.deliver("bot_t", { id: "t1", text: "ok" });
      await vi.waitFor(() => expect(mgrThrow.sessions.bot_t).toHaveLength(1));
      mgrThrow.sessions.bot_t[0]!.startResolver?.();
      await vi.waitFor(() => expect(mgrThrow.mgr.snapshot().agents.bot_t.status).toBe("running"));
      await drainEventTasks();
      expect(mgrThrow.spawns.bot_t).toHaveLength(1);
    } finally {
      await mgrThrow.mgr.stopAll().catch(() => {});
    }
  });

  it("clears contextUsage via onSessionBoundaryReset for hibernated bots on backend rollover", async () => {
    const boundaryResets: Array<{ agentId: string; sessionForgotten?: boolean }> = [];
    const h = createHarness({
      runtimes: { bot_hib: "codex-cli", bot_other: "claude" },
      active: { "codex-cli": "acc_a", claude: "acc_c1" },
      extra: {
        idleTimeoutMs: 50,
        onSessionBoundaryReset: (agentId, opts) => {
          boundaryResets.push({ agentId, sessionForgotten: opts.sessionForgotten });
        },
      },
    });
    try {
      h.mgr.register("bot_hib", { runtimeConfig: makeRuntimeConfig({ runtime: "codex-cli" }) });
      h.mgr.register("bot_other", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      h.mgr.deliver("bot_hib", { id: "hib-1", text: "hi" });
      await vi.waitFor(() => expect(h.sessions.bot_hib).toHaveLength(1));
      h.sessions.bot_hib[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_hib.status).toBe("running"));
      await completeTurn(h.sessions.bot_hib[0]!, "hib-1", "sess-hib-1");

      // Hibernate bot_hib cleanly (process stops, liveSessions cleared, agent returns to idle).
      await h.mgr.stop("bot_hib");
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_hib.status).toBe("idle"));
      boundaryResets.length = 0;

      // Account rolls over for codex-cli: hibernated bot_hib must get sessionForgotten: true,
      // while unrelated claude bot_other is untouched.
      h.active["codex-cli"] = "acc_b";
      await h.mgr.rolloverBackendSessions(["codex-cli"]);

      expect(boundaryResets).toEqual([{ agentId: "bot_hib", sessionForgotten: true }]);
    } finally {
      await h.mgr.stopAll().catch(() => {});
    }
  });

  it("smoothly transitions upgraded default AGY bots to the isolated default slot once", async () => {
    const workRoot = makeTmp();
    const hostHome = makeTmp();
    const store = new AccountStore({ alookHome: join(hostHome, ".alook"), hostHomeDir: hostHome });
    for (const id of ["bot_legacy_owner", "bot_null_owner"]) mkdirSync(join(workRoot, id), { recursive: true });
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: () => "agy",
    });

    // Legacy bot (no sessionOwner) and pre-isolation bot (sessionOwner with accountId: null, no sessionScope)
    timeline.setSession("bot_legacy_owner", "sess-old-legacy");
    timeline.recordInboxPull("bot_legacy_owner", null, [SEED_MSG]);
    timeline.setSession("bot_null_owner", "sess-old-default", undefined, null);
    timeline.recordInboxPull("bot_null_owner", null, [SEED_MSG]);

    let baseEnv: NodeJS.ProcessEnv = {};
    const resolveEnv = (
      backend: BuiltinBackendId,
      launchOpts?: { hasCustomEndpoint?: boolean; userEnv?: Readonly<Record<string, string | undefined>> },
    ) =>
      resolveAccountEnvPatch(store, backend, {
        hostHomeDir: hostHome,
        platform: "darwin",
        baseEnv,
        hasCustomEndpoint: launchOpts?.hasCustomEndpoint,
        userEnv: launchOpts?.userEnv,
      });

    const sessions: Record<string, FakeSession[]> = {};
    const spawns: Record<string, Array<string | undefined>> = {};
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("agy"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(workRoot, agentId),
        resolveAccountEnv: resolveEnv,
      }),
      activeAccountIdFor: () => null,
      timeline,
      sessionFactory: async ({ agentId, ctx }) => {
        (spawns[agentId] ??= []).push(ctx.config.sessionId);
        const s = fakeSession({ closeOnStop: true });
        (sessions[agentId] ??= []).push(s);
        return s as never;
      },
    });

    try {
      // 1. First launch after upgrade skips old un-isolated sessionIds cleanly (starts fresh once)
      for (const id of ["bot_legacy_owner", "bot_null_owner"]) {
        mgr.register(id, { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: `sess-old-${id}` });
        mgr.deliver(id, { id: `u1-${id}`, text: "first after upgrade" });
      }
      await vi.waitFor(() => {
        expect(spawns.bot_legacy_owner).toEqual([undefined]);
        expect(spawns.bot_null_owner).toEqual([undefined]);
      });

      // Establish fresh isolated sessions and persist sessionScope: "default:isolated"
      for (const [id, newSess] of [["bot_legacy_owner", "sess-new-1"], ["bot_null_owner", "sess-new-2"]] as const) {
        const s = sessions[id]![0]!;
        s.startResolver?.();
        await vi.waitFor(() => expect(mgr.snapshot().agents[id].status).toBe("running"));
        await s.pushAgentEvent({ type: "session_started", backendSessionId: newSess });
        await completeTurn(s, `u1-${id}`, newSess);
        await mgr.stop(id);
        await vi.waitFor(() => expect(mgr.snapshot().agents[id].status).toBe("idle"));
      }
      expect(readResumeControlState(join(workRoot, "bot_null_owner", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: {
          sessionOwner: {
            sessionId: "sess-new-2",
            accountId: null,
            sessionScope: AGY_DEFAULT_ISOLATED_SESSION_SCOPE,
          },
        },
      });

      // 2. Subsequent wake in isolated default slot resumes sess-new-2 normally
      mgr.register("bot_null_owner", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-new-2" });
      mgr.deliver("bot_null_owner", { id: "u2-null", text: "second in isolated slot" });
      await vi.waitFor(() => expect(spawns.bot_null_owner).toHaveLength(2));
      expect(spawns.bot_null_owner[1]).toBe("sess-new-2");
      sessions.bot_null_owner![1]!.startResolver?.();
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_null_owner.status).toBe("running"));
      await mgr.stop("bot_null_owner");
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_null_owner.status).toBe("idle"));

      // 3. Opting out via explicit GEMINI_HOME drops sessionScope and cleanly starts fresh once
      baseEnv = { GEMINI_HOME: join(hostHome, "custom-gemini") };
      mgr.deliver("bot_null_owner", { id: "u3-optout", text: "after opt out" });
      await vi.waitFor(() => expect(spawns.bot_null_owner).toHaveLength(3));
      expect(spawns.bot_null_owner[2]).toBeUndefined();
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it("recovers once on start reset_required for stale sessions without looping on fresh rejections", async () => {
    const workRoot = makeTmp();
    for (const id of ["bot_reset", "bot_unread", "bot_fresh_fail"]) {
      mkdirSync(join(workRoot, id), { recursive: true });
    }
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: () => "agy",
    });
    timeline.setSession("bot_reset", "sess-dead-1", undefined, null);
    timeline.recordInboxPull("bot_reset", null, [SEED_MSG]);
    timeline.setSession("bot_unread", "sess-dead-2", undefined, null);
    timeline.recordInboxPull("bot_unread", null, [SEED_MSG]);

    const spawns: Record<string, Array<string | undefined>> = {};
    const auditErrors: Array<{ agentId: string; code: string }> = [];
    const unreadDrops: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("agy"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(workRoot, agentId),
      }),
      activeAccountIdFor: () => null,
      timeline,
      onBotAuditEvent: (agentId, event) => {
        if (event.kind === "error") auditErrors.push({ agentId, code: event.payload.code });
      },
      onUnreadDropped: (agentId, launchId, retryable) => {
        unreadDrops.push({ agentId, launchId, retryable });
      },
      sessionFactory: async ({ agentId, ctx }) => {
        (spawns[agentId] ??= []).push(ctx.config.sessionId);
        const rejectReset = ctx.config.sessionId !== undefined || agentId === "bot_fresh_fail";
        const s = fakeSession({ closeOnStop: true, immediateStart: !rejectReset });
        if (rejectReset) {
          s.start = async () => ({
            status: "rejected" as const,
            reason: "runtime_unavailable" as const,
            error: {
              category: "configuration" as const,
              code: "reset_required",
              message: "missing session",
              retryable: false,
            },
          });
        }
        return s as never;
      },
    });

    try {
      // Non-unread message: stale sess-dead-1 rejects with reset_required -> retries fresh once automatically
      mgr.register("bot_reset", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-dead-1" });
      mgr.deliver("bot_reset", { id: "m-1", text: "recover me" });
      await vi.waitFor(() => expect(spawns.bot_reset).toEqual(["sess-dead-1", undefined]));
      expect(auditErrors.filter((e) => e.agentId === "bot_reset")).toEqual([]);
      expect(readResumeControlState(join(workRoot, "bot_reset", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fencedSessionId: "sess-dead-1" },
      });

      // Unread wake message: stale sess-dead-2 rejects with reset_required -> fences & returns retryable unread drop
      mgr.register("bot_unread", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-dead-2" });
      mgr.deliver("bot_unread", {
        id: "w-1",
        text: "unread wake",
        includeWakeFooter: true,
        unreadLaunchId: "launch-r1",
      });
      await vi.waitFor(() => {
        expect(unreadDrops).toContainEqual({ agentId: "bot_unread", launchId: "launch-r1", retryable: true });
      });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_unread.status).toBe("idle"));
      expect(auditErrors.filter((e) => e.agentId === "bot_unread")).toEqual([]);
      // Retry wake after fence starts fresh (sessionId: undefined)
      mgr.deliver("bot_unread", {
        id: "w-2",
        text: "unread wake retry",
        includeWakeFooter: true,
        unreadLaunchId: "launch-r2",
      });
      await vi.waitFor(() => expect(spawns.bot_unread).toEqual(["sess-dead-2", undefined]));

      // Fresh launch (sessionId: undefined) rejecting with reset_required reports failure & never loops
      mgr.register("bot_fresh_fail", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      mgr.deliver("bot_fresh_fail", { id: "f-1", text: "fresh fail" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_fresh_fail.status).toBe("idle"));
      expect(spawns.bot_fresh_fail).toEqual([undefined]);
      expect(auditErrors).toContainEqual({ agentId: "bot_fresh_fail", code: "reset_required" });
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it(
    "recovers once on reset_required against real LogicalAgentSession preserving FIFO order and batch unread hooks",
    async () => {
    const workRoot = makeTmp("real-logical-reset-");
    const botIds = ["bot_fifo", "bot_batch_hook", "bot_batch_fallback", "bot_fresh", "bot_unfenced"] as const;
    for (const id of botIds) mkdirSync(join(workRoot, id), { recursive: true });
    const timeline = createTimelineRecorder({
      timelineDirFor: (id) => join(workRoot, id, ".context_timeline"),
      providerFor: () => "agy",
    });
    for (const [id, sid] of [
      ["bot_fifo", "sess-stale-fifo"],
      ["bot_batch_hook", "sess-stale-hook"],
      ["bot_batch_fallback", "sess-stale-fb"],
      ["bot_unfenced", "sess-stale-unfence"],
    ] as const) {
      timeline.setSession(id, sid, undefined, null);
      timeline.recordInboxPull(id, null, [SEED_MSG]);
    }
    const origForget = timeline.forgetSession.bind(timeline);
    const wrappedTimeline = {
      ...timeline,
      forgetSession: (
        agentId: string,
        barrierType?: Parameters<typeof origForget>[1],
        forgottenSessionId?: string,
      ) => (agentId === "bot_unfenced" ? false : origForget(agentId, barrierType, forgottenSessionId)),
    };

    const spawns: Record<string, Array<string | undefined>> = {};
    const deliveredTexts: Record<string, string[]> = {};
    const auditErrors: Array<{ agentId: string; code: string }> = [];
    const runtimeErrors: Array<{ agentId: string; code: string }> = [];
    const boundaryResets: Array<{
      agentId: string;
      preservePending: boolean;
      dropLaunchId?: string;
      sessionForgotten?: boolean;
    }> = [];
    const unreadReturns: Array<{ agentId: string; retryable: boolean }> = [];
    const unreadDrops: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
    let holdFifoStart!: () => void;
    const fifoStartGate = new Promise<void>((resolve) => { holdFifoStart = resolve; });
    let heldFifoOnce = false;

    const makeAdapter = (agentId: string): BackendAdapter<"agy", BuiltinBackendSpecs["agy"]["config"]> => ({
      id: "agy",
      instructionDelivery: { kind: "native" },
      execution: {
        lifetime: "session",
        transport: { kind: "stdio_rpc", protocol: "acp" },
        wakeStart: "immediate",
        terminalOwnership: "prompt_invocation",
      },
      probe: () => ({ status: "healthy", version: "1.6.4" }),
      openLane: async () => {
        const emitter = new EventEmitter();
        let seq = 0;
        const lane: RuntimeLane = {
          currentSessionId: null,
          start: async (input) => {
            if (agentId === "bot_fifo" && input.sessionId && !heldFifoOnce) {
              heldFifoOnce = true;
              await fifoStartGate;
            }
            if (input.sessionId !== undefined || agentId === "bot_fresh") {
              return { ok: false, reason: "reset_required", error: "missing session" };
            }
            const receipt = `r-${++seq}`;
            (deliveredTexts[agentId] ??= []).push(input.text);
            emitter.emit("runtime_event", { kind: "session_init", sessionId: `fresh-${agentId}` });
            queueMicrotask(() => {
              emitter.emit("runtime_event", {
                kind: "turn_end",
                sessionId: `fresh-${agentId}`,
                turnOwner: receipt,
                outcome: "success",
              });
            });
            return { ok: true, acceptedAs: "prompt", receipt };
          },
          send: async (input) => {
            const receipt = `r-${++seq}`;
            (deliveredTexts[agentId] ??= []).push(input.text);
            queueMicrotask(() => {
              emitter.emit("runtime_event", {
                kind: "turn_end",
                sessionId: `fresh-${agentId}`,
                turnOwner: receipt,
                outcome: "success",
              });
            });
            return { ok: true, acceptedAs: "prompt", receipt };
          },
          interrupt: async () => false,
          stop: async () => {},
          on: (event, listener) => { emitter.on(event, listener as (...args: unknown[]) => void); },
        };
        return lane;
      },
    });

    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("agy"),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: join(workRoot, agentId),
      }),
      activeAccountIdFor: () => null,
      timeline: wrappedTimeline,
      sessionSupportsBatchPreparation: true,
      prepareUnreadDelivery: async (agentId) => {
        if (agentId === "bot_batch_hook") {
          return {
            kind: "deliver",
            text: "inlined unread",
            includeWakeFooter: false,
            onReturned: (retryable) => { unreadReturns.push({ agentId, retryable }); },
          };
        }
        return { kind: "deliver", text: "fallback unread", includeWakeFooter: true };
      },
      onBotAuditEvent: (agentId, event) => {
        if (event.kind === "error") auditErrors.push({ agentId, code: event.payload.code });
      },
      onRuntimeError: (info) => {
        runtimeErrors.push({ agentId: info.agentId, code: info.code });
      },
      onSessionBoundaryReset: (agentId, opts) => {
        boundaryResets.push({ agentId, ...opts });
      },
      onUnreadDropped: (agentId, launchId, retryable) => {
        unreadDrops.push({ agentId, launchId, retryable });
      },
      sessionFactory: async ({ agentId, ctx, prepareDeliveryBatch }) => {
        (spawns[agentId] ??= []).push(ctx.config.sessionId);
        const host = {
          ...createFakeAgentDriverHost(),
          ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
        };
        const sdk = createAgentDriverSdkWithRegistry<BuiltinBackendSpecs>({
          host,
          registry: createAgentDriverRegistry([{
            id: "agy",
            contractVersion: 2,
            capabilities: getBuiltinBackendCapabilities("agy"),
            createAdapter: () => makeAdapter(agentId),
          }] as never),
        });
        const opened = await sdk.open({
          backend: "agy",
          launch: {
            workingDirectory: ctx.workingDirectory,
            launchId: ctx.launchId ?? agentId,
            resumeSessionId: ctx.config.sessionId,
            instructions: { format: "markdown", content: "" },
          },
          config: { model: { kind: "default" } },
        });
        if (!opened.ok) throw new Error(opened.error.message);
        return opened.session as never;
      },
    });

    try {
      // 1. Non-unread stale session + queued M2 while starting -> recovers on real LogicalAgentSession in FIFO order
      mgr.register("bot_fifo", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }), sessionId: "sess-stale-fifo" });
      mgr.deliver("bot_fifo", { id: "m-1", text: "first msg" });
      await vi.waitFor(() => expect(heldFifoOnce).toBe(true));
      mgr.deliver("bot_fifo", { id: "m-2", text: "second msg" });
      holdFifoStart();
      await vi.waitFor(() => expect(deliveredTexts.bot_fifo).toEqual(["first msg", "second msg"]));
      expect(spawns.bot_fifo).toEqual(["sess-stale-fifo", undefined]);
      expect(auditErrors.filter((e) => e.agentId === "bot_fifo")).toEqual([]);
      expect(runtimeErrors.filter((e) => e.agentId === "bot_fifo")).toEqual([]);
      expect(readResumeControlState(join(workRoot, "bot_fifo", ".context_timeline"))).toMatchObject({
        kind: "state",
        state: { fencedSessionId: "sess-stale-fifo" },
      });

      // 2. Batch-prepared unread wake with onReturned hook -> returns retryable: true, no dropLaunchId, no audit error
      mgr.register("bot_batch_hook", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        sessionId: "sess-stale-hook",
      });
      mgr.deliver("bot_batch_hook", {
        id: "w-hook-1",
        text: "wake hook",
        includeWakeFooter: true,
        unreadLaunchId: "launch-hook-1",
      });
      await vi.waitFor(() => expect(unreadReturns).toContainEqual({ agentId: "bot_batch_hook", retryable: true }));
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_batch_hook.status).toBe("idle"));
      expect(auditErrors.filter((e) => e.agentId === "bot_batch_hook")).toEqual([]);
      expect(runtimeErrors.filter((e) => e.agentId === "bot_batch_hook")).toEqual([]);
      expect(boundaryResets.filter((b) => b.agentId === "bot_batch_hook")).toEqual([
        { agentId: "bot_batch_hook", preservePending: true, sessionForgotten: true },
      ]);
      mgr.deliver("bot_batch_hook", {
        id: "w-hook-2",
        text: "wake hook retry",
        includeWakeFooter: true,
        unreadLaunchId: "launch-hook-2",
      });
      await vi.waitFor(() => expect(spawns.bot_batch_hook).toEqual(["sess-stale-hook", undefined]));

      // 3. Batch-prepared unread wake without hooks -> falls back to retryable notifyUnreadDropped with launchId
      mgr.register("bot_batch_fallback", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        sessionId: "sess-stale-fb",
      });
      mgr.deliver("bot_batch_fallback", {
        id: "w-fb-1",
        text: "wake fb",
        includeWakeFooter: true,
        unreadLaunchId: "launch-fb-1",
      });
      await vi.waitFor(() => expect(unreadDrops).toContainEqual({
        agentId: "bot_batch_fallback",
        launchId: "launch-fb-1",
        retryable: true,
      }));
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_batch_fallback.status).toBe("idle"));
      expect(auditErrors.filter((e) => e.agentId === "bot_batch_fallback")).toEqual([]);

      // 4. Fresh launch & unfenceable timeline both fail closed without looping
      mgr.register("bot_fresh", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      mgr.deliver("bot_fresh", { id: "fr-1", text: "fresh fail" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_fresh.status).toBe("idle"));
      expect(spawns.bot_fresh).toEqual([undefined]);
      expect(auditErrors).toContainEqual({ agentId: "bot_fresh", code: "reset_required" });

      mgr.register("bot_unfenced", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        sessionId: "sess-stale-unfence",
      });
      mgr.deliver("bot_unfenced", { id: "uf-1", text: "unfenceable" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_unfenced.status).toBe("idle"));
      expect(spawns.bot_unfenced).toEqual(["sess-stale-unfence"]);
      expect(auditErrors).toContainEqual({ agentId: "bot_unfenced", code: "reset_required" });
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it(
    "bounds busy rollover with grace/immediate interrupt, recovers work, and silences session_closed warn",
    async () => {
    const warnLogs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string, fields?: Record<string, unknown>) => { warnLogs.push({ msg, fields }); },
      error: () => {},
      child: () => logger,
    };
    const starts: Array<{ id: string; pinned: string | null | undefined; text: string }> = [];
    const interruptCalls: Array<{ id: string; reason: string }> = [];
    const unreadDrops: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
    const h = createHarness({
      runtimes: {
        bot_queued: "agy",
        bot_recover: "agy",
        bot_imm: "agy",
        bot_unread: "agy",
        bot_fast: "agy",
        bot_shutdown: "agy",
      },
      active: { agy: "acc_a" },
      extra: {
        accountRolloverGraceMs: 40,
        logger: logger as never,
        onUnreadDropped: (agentId, launchId, retryable) => {
          unreadDrops.push({ agentId, launchId, retryable });
        },
      },
      onSession: (agentId, s, pinned) => {
        const origStart = s.start.bind(s);
        s.start = (input) => {
          starts.push({ id: agentId, pinned, text: input.text });
          return origStart(input);
        };
        s.interrupt = async (input) => {
          interruptCalls.push({ id: agentId, reason: input.reason });
          if (agentId === "bot_imm") {
            queueMicrotask(() => {
              void s.pushAgentEvent({
                type: "turn_completed",
                turnId: "test-turn",
                commandIds: ["im-1"],
                result: { outcome: "interrupted", backendSessionId: "sess-imm-a" },
              });
            });
            return { status: "accepted", requestId: input.requestId, turnId: "test-turn" };
          }
          return { status: "not_running" };
        };
      },
    });

    try {
      // 1. Busy bots exceeding grace roll over cleanly: queued message drains; active-only bot gets recovery wake.
      for (const id of ["bot_queued", "bot_recover"] as const) {
        h.mgr.register(id, { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver(id, { id: `${id}-1`, text: "long task" });
      }
      await vi.waitFor(() => {
        expect(h.sessions.bot_queued).toHaveLength(1);
        expect(h.sessions.bot_recover).toHaveLength(1);
      });
      h.sessions.bot_queued[0]!.startResolver?.();
      h.sessions.bot_recover[0]!.startResolver?.();
      await vi.waitFor(() => {
        expect(h.mgr.snapshot().agents.bot_queued.turnId).toBe("test-turn");
        expect(h.mgr.snapshot().agents.bot_recover.turnId).toBe("test-turn");
      });

      h.active.agy = "acc_b";
      const res1 = await h.mgr.rolloverBackendSessions(["agy"]);
      expect(res1).toEqual({ immediate: 0, deferred: 2 });
      h.mgr.deliver("bot_queued", { id: "q-after", text: "queued-after-switch" });

      await vi.waitFor(() => {
        expect(starts.filter((x) => x.id === "bot_queued")).toHaveLength(2);
        expect(starts.filter((x) => x.id === "bot_recover")).toHaveLength(2);
      });
      expect(starts.filter((x) => x.id === "bot_queued")[1]).toEqual({
        id: "bot_queued",
        pinned: "acc_b",
        text: "queued-after-switch",
      });
      expect(starts.filter((x) => x.id === "bot_recover")[1]?.pinned).toBe("acc_b");
      expect(starts.filter((x) => x.id === "bot_recover")[1]?.text).toContain("interrupted (account_switch)");
      // Expected session_closed during intentional discardEvents rollover must NOT emit spurious warn.
      expect(warnLogs.filter((w) => w.msg.includes("discarded backend session owner"))).toEqual([]);

      // 2. Immediate switch (e.g. auto_rate_limit) calls session.interrupt immediately and recovers interrupted turn.
      h.mgr.register("bot_imm", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_imm", { id: "im-1", text: "rate-limited turn" });
      await vi.waitFor(() => expect(h.sessions.bot_imm).toHaveLength(1));
      h.sessions.bot_imm[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_imm.turnId).toBe("test-turn"));
      h.active.agy = "acc_c";
      const res2 = await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 5_000 });
      expect(res2.deferred).toBeGreaterThanOrEqual(1);
      expect(interruptCalls).toContainEqual({ id: "bot_imm", reason: "account_switch" });
      await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_imm")).toHaveLength(2));
      expect(starts.filter((x) => x.id === "bot_imm")[1]?.pinned).toBe("acc_c");
      expect(starts.filter((x) => x.id === "bot_imm")[1]?.text).toContain("interrupted (account_switch)");

      // 3. Stuck starting unread wake releases retryable=true when grace expires (zero lost unread).
      h.mgr.register("bot_unread", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_unread", {
        id: "u-stuck-1",
        text: "unread wake",
        includeWakeFooter: true,
        unreadLaunchId: "launch-stuck-1",
      });
      await vi.waitFor(() => expect(h.sessions.bot_unread).toHaveLength(1));
      h.active.agy = "acc_d";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
      await vi.waitFor(() => {
        expect(unreadDrops).toContainEqual({ agentId: "bot_unread", launchId: "launch-stuck-1", retryable: true });
      });
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_unread.status).toBe("idle"));

      // 4. Natural turn completion before grace expires cancels timer cleanly (stays idle, no recovery spawn).
      h.mgr.register("bot_fast", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_fast", { id: "f-1", text: "quick task" });
      await vi.waitFor(() => expect(h.sessions.bot_fast).toHaveLength(1));
      h.sessions.bot_fast[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_fast.turnId).toBe("test-turn"));
      h.active.agy = "acc_e";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 60 });
      await completeTurn(h.sessions.bot_fast[0]!, "f-1", "sess-fast-d");
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_fast.status).toBe("idle"));
      await new Promise((r) => setTimeout(r, 90));
      expect(starts.filter((x) => x.id === "bot_fast")).toHaveLength(1);

      // 5. Armed grace timer is cleared cleanly on shutdown; non-close event after discard still warns.
      h.mgr.register("bot_shutdown", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_shutdown", { id: "sd-1", text: "shutting down" });
      await vi.waitFor(() => expect(h.sessions.bot_shutdown).toHaveLength(1));
      h.sessions.bot_shutdown[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_shutdown.turnId).toBe("test-turn"));
      h.active.agy = "acc_f";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 5_000 });
    } finally {
      await h.mgr.stopAll().catch(() => {});
    }

    // 6. Verify prepared unread hook (onReturned) & non-close discarded-event warning.
    const hookReturns: boolean[] = [];
    const hookWarnLogs: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
    const hookLogger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string, fields?: Record<string, unknown>) => { hookWarnLogs.push({ msg, fields }); },
      error: () => {},
      child: () => hookLogger,
    };
    const hHook = createHarness({
      runtimes: { bot_hook: "agy", bot_warn: "agy" },
      active: { agy: "acc_1" },
      extra: {
        logger: hookLogger as never,
        prepareUnreadDelivery: async () => ({
          kind: "deliver",
          text: "prepared unread",
          includeWakeFooter: false,
          onReturned: (retryable) => { hookReturns.push(retryable); },
        }),
      },
      onSession: (agentId, s) => {
        if (agentId === "bot_warn") {
          s.stop = async () => ({ status: "accepted" as const, requestId: "hold-stop" });
        }
      },
    });
    try {
      hHook.mgr.register("bot_hook", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      hHook.mgr.deliver("bot_hook", {
        id: "hk-1",
        text: "wake",
        includeWakeFooter: true,
        unreadLaunchId: "launch-hk-1",
      });
      await vi.waitFor(() => expect(hHook.sessions.bot_hook).toHaveLength(1));
      hHook.active.agy = "acc_2";
      await hHook.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
      await vi.waitFor(() => expect(hookReturns).toEqual([true]));

      hHook.mgr.register("bot_warn", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      hHook.mgr.deliver("bot_warn", { id: "wn-1", text: "init" });
      await vi.waitFor(() => expect(hHook.sessions.bot_warn).toHaveLength(1));
      hHook.sessions.bot_warn[0]!.startResolver?.();
      await vi.waitFor(() => expect(hHook.mgr.snapshot().agents.bot_warn.turnId).toBe("test-turn"));
      await completeTurn(hHook.sessions.bot_warn[0]!, "wn-1", "sess-wn-1");
      hHook.active.agy = "acc_3";
      await hHook.mgr.rolloverBackendSessions(["agy"]);
      await hHook.sessions.bot_warn[0]!.pushAgentEvent({ type: "work_heartbeat", turnId: "test-turn" });
      expect(hookWarnLogs).toContainEqual({
        msg: "ignored event from discarded backend session owner",
        fields: { agentId: "bot_warn", event: "work_heartbeat" },
      });
      await hHook.sessions.bot_warn[0]!.fire("exit", { reason: "requested", code: 0 });
    } finally {
      await hHook.mgr.stopAll().catch(() => {});
    }
  });

  it("enforces one-shot recovery, stop/teardown fencing, and safe interrupt on busy rollover", async () => {
    const starts: Array<{ id: string; text: string; pinned: string | null }> = [];
    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((r) => { releaseTeardown = r; });
    let teardownEntered = false;
    let releaseStopHold!: () => void;
    const stopHoldGate = new Promise<void>((r) => { releaseStopHold = r; });
    let stopHoldEntered = false;
    let releaseCommitStop!: () => void;
    const commitStopGate = new Promise<void>((r) => { releaseCommitStop = r; });
    let commitStopEntered = false;

    const h = createHarness({
      runtimes: {
        bot_oneshot: "agy",
        bot_stop_race: "agy",
        bot_stopping: "agy",
        bot_throw_int: "agy",
        bot_undef_int: "agy",
        bot_driver_stopping: "agy",
        bot_starting_nonunread: "agy",
        bot_starting_unread: "agy",
        bot_commit_stop: "agy",
      },
      active: { agy: "acc_1" },
      extra: {
        onAgentTeardown: async (agentId) => {
          if (agentId === "bot_stop_race") {
            teardownEntered = true;
            await teardownGate;
          }
        },
      },
      onSession: (agentId, s, pinned) => {
        const origStart = s.start.bind(s);
        s.start = async (input) => {
          starts.push({ id: agentId, text: input.text, pinned: pinned ?? null });
          return origStart(input);
        };
        if (agentId === "bot_throw_int") {
          s.interrupt = () => { throw new Error("sync interrupt failure"); };
        }
        if (agentId === "bot_undef_int") {
          (s as unknown as { interrupt?: unknown }).interrupt = undefined;
        }
        if (agentId === "bot_stopping") {
          const origStop = s.stop.bind(s);
          s.stop = async (req) => {
            stopHoldEntered = true;
            await stopHoldGate;
            return origStop(req);
          };
        }
        if (agentId === "bot_commit_stop") {
          const origStop = s.stop.bind(s);
          s.stop = async (req) => {
            commitStopEntered = true;
            await commitStopGate;
            return origStop(req);
          };
        }
      },
    });

    try {
      // (a) 2nd account switch during main-bot recovery does NOT loop recovery (recoveryAttempted one-shot).
      h.mgr.register("bot_oneshot", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_oneshot", { id: "os-1", text: "original work" });
      await vi.waitFor(() => expect(h.sessions.bot_oneshot).toHaveLength(1));
      h.sessions.bot_oneshot[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_oneshot.turnId).toBe("test-turn"));

      h.active.agy = "acc_2";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
      await vi.waitFor(() => expect(h.sessions.bot_oneshot).toHaveLength(2));
      h.sessions.bot_oneshot[1]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_oneshot.turnId).toBe("test-turn"));
      expect(starts.filter((x) => x.id === "bot_oneshot")[1]?.text).toContain("interrupted (account_switch)");

      h.active.agy = "acc_3";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_oneshot.status).toBe("idle"));
      await new Promise((r) => setTimeout(r, 50));
      expect(starts.filter((x) => x.id === "bot_oneshot")).toHaveLength(2);

      // (b) agent:stop racing an armed rollover grace timer cancels the timer before awaiting teardown.
      h.mgr.register("bot_stop_race", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_stop_race", { id: "sr-1", text: "busy before stop" });
      await vi.waitFor(() => expect(h.sessions.bot_stop_race).toHaveLength(1));
      h.sessions.bot_stop_race[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_stop_race.turnId).toBe("test-turn"));

      h.active.agy = "acc_4";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
      const stopRaceP = h.mgr.stop("bot_stop_race");
      await vi.waitFor(() => expect(teardownEntered).toBe(true));
      await new Promise((r) => setTimeout(r, 60));
      expect(starts.filter((x) => x.id === "bot_stop_race")).toHaveLength(1);
      releaseTeardown();
      await stopRaceP;
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_stop_race.status).toBe("idle"));
      expect(starts.filter((x) => x.id === "bot_stop_race")).toHaveLength(1);

      // (c) 2nd rolloverBackendSessions skips sessions already stopping/in teardown.
      h.mgr.register("bot_stopping", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_stopping", { id: "st-1", text: "stopping turn" });
      await vi.waitFor(() => expect(h.sessions.bot_stopping).toHaveLength(1));
      h.sessions.bot_stopping[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_stopping.turnId).toBe("test-turn"));
      const stopHoldP = h.mgr.stop("bot_stopping");
      await vi.waitFor(() => expect(stopHoldEntered).toBe(true));
      h.active.agy = "acc_5";
      const duringStop = await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 20 });
      expect(duringStop).toEqual({ immediate: 0, deferred: 0 });
      releaseStopHold();
      await stopHoldP;
      expect(starts.filter((x) => x.id === "bot_stopping")).toHaveLength(1);

      // (d) Sync-throwing or undefined session.interrupt never aborts rolloverBackendSessions.
      h.mgr.register("bot_throw_int", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.register("bot_undef_int", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_throw_int", { id: "ti-1", text: "throw int" });
      h.mgr.deliver("bot_undef_int", { id: "ui-1", text: "undef int" });
      await vi.waitFor(() => {
        expect(h.sessions.bot_throw_int).toHaveLength(1);
        expect(h.sessions.bot_undef_int).toHaveLength(1);
      });
      h.sessions.bot_throw_int[0]!.startResolver?.();
      h.sessions.bot_undef_int[0]!.startResolver?.();
      await vi.waitFor(() => {
        expect(h.mgr.snapshot().agents.bot_throw_int.turnId).toBe("test-turn");
        expect(h.mgr.snapshot().agents.bot_undef_int.turnId).toBe("test-turn");
      });
      h.active.agy = "acc_6";
      const safeRes = await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 25 });
      expect(safeRes.deferred).toBe(2);
      await vi.waitFor(() => {
        expect(starts.filter((x) => x.id === "bot_throw_int")).toHaveLength(2);
        expect(starts.filter((x) => x.id === "bot_undef_int")).toHaveLength(2);
      });
      expect(starts.filter((x) => x.id === "bot_throw_int")[1]?.pinned).toBe("acc_6");
      expect(starts.filter((x) => x.id === "bot_undef_int")[1]?.pinned).toBe("acc_6");

      // (e) Armed grace timer bails cleanly when driver transitions to stopping before timer fires.
      h.mgr.register("bot_driver_stopping", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_driver_stopping", { id: "ds-1", text: "driver stopping" });
      await vi.waitFor(() => expect(h.sessions.bot_driver_stopping).toHaveLength(1));
      const dsSession = h.sessions.bot_driver_stopping[0]!;
      dsSession.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_driver_stopping.turnId).toBe("test-turn"));
      h.active.agy = "acc_7";
      await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 30 });
      const origSnap = dsSession.snapshot.bind(dsSession);
      dsSession.snapshot = () => ({ ...origSnap(), state: "stopping" });
      await new Promise((r) => setTimeout(r, 60));
      expect(starts.filter((x) => x.id === "bot_driver_stopping")).toHaveLength(1);

      // (f) P2-4: forceAccountRollover while status==="starting" with a non-unread initial message
      //     (e.g. schedule/local trigger) classifies hadActiveWork=true and enqueues recovery on new account.
      h.mgr.register("bot_starting_nonunread", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
      h.mgr.deliver("bot_starting_nonunread", { id: "sched-1", text: "scheduled cron task" });
      await vi.waitFor(() => expect(h.sessions.bot_starting_nonunread).toHaveLength(1));
      expect(h.mgr.snapshot().agents.bot_starting_nonunread.status).toBe("starting");

      h.active.agy = "acc_8";
      await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 25 });
      await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_starting_nonunread")).toHaveLength(2));
      expect(starts.filter((x) => x.id === "bot_starting_nonunread")[1]).toEqual(expect.objectContaining({
        id: "bot_starting_nonunread",
        pinned: "acc_8",
        text: expect.stringContaining("interrupted (account_switch)"),
      }));

      // (g) P2-4: forceAccountRollover while status==="starting" with an initialUnreadLaunchId and no
      //     pendingDeliverySpans yet (async prepareUnreadDelivery window) treats releasedUnread=true so it
      //     does NOT enqueue a duplicate synthetic account_switch recovery message.
      h.mgr.register("bot_starting_unread", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        launchId: "launch_start_unread",
      });
      h.mgr.deliver("bot_starting_unread", {
        id: "w-start-unread-1",
        text: "initial unread wake",
        includeWakeFooter: true,
        unreadLaunchId: "launch_start_unread",
      });
      await vi.waitFor(() => expect(h.sessions.bot_starting_unread).toHaveLength(1));
      expect(h.mgr.snapshot().agents.bot_starting_unread.status).toBe("starting");

      h.active.agy = "acc_9";
      await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 25 });
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_starting_unread.status).toBe("idle"));
      await new Promise((r) => setTimeout(r, 40));
      expect(starts.filter((x) => x.id === "bot_starting_unread")).toHaveLength(1);

      // (h) P2-5: prepareLocalReset rejects synchronously AND inside returned async callback when
      //     owner.terminationSemantics !== null (mid-stop local commit reset must not respawn stopped bot).
      h.mgr.register("bot_commit_stop", {
        runtimeConfig: makeRuntimeConfig({ runtime: "agy" }),
        launchId: "launch_commit_stop",
      });
      h.mgr.deliver("bot_commit_stop", { id: "cs-1", text: "commit turn" });
      await vi.waitFor(() => expect(h.sessions.bot_commit_stop).toHaveLength(1));
      h.sessions.bot_commit_stop[0]!.startResolver?.();
      await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_commit_stop.turnId).toBe("test-turn"));

      const resetFn = h.mgr.prepareLocalReset("bot_commit_stop", "launch_commit_stop");
      const stopCommitP = h.mgr.stop("bot_commit_stop");
      await vi.waitFor(() => expect(commitStopEntered).toBe(true));
      expect(() => h.mgr.prepareLocalReset("bot_commit_stop", "launch_commit_stop")).toThrow(
        /no longer current/,
      );
      await expect(resetFn()).rejects.toThrow(/reset skipped/);
      releaseCommitStop();
      await stopCommitP;
      expect(starts.filter((x) => x.id === "bot_commit_stop")).toHaveLength(1);
    } finally {
      await h.mgr.stopAll().catch(() => {});
    }
  });

  it(
    "strips ephemeral reminders, preserves recoveryAttempted/deadline parity, and resets recoveryAttempted on drain",
    async () => {
      const starts: Array<{ id: string; text: string; pinned: string | null }> = [];
      const h = createHarness({
        runtimes: {
          bot_eph: "agy",
          bot_idle_eph: "agy",
          bot_second_sw: "agy",
          bot_no_downgrade: "agy",
          bot_eph_wake: "agy",
          bot_cfg_drain: "agy",
        },
        active: { agy: "acc_1" },
        onSession: (agentId, s, pinned) => {
          const origStart = s.start.bind(s);
          s.start = async (input) => {
            starts.push({ id: agentId, text: input.text, pinned: pinned ?? null });
            return origStart(input);
          };
        },
      });

      try {
        // 1. Ephemeral [Liveness Reminder] queued while busy under pendingAccountRollover is stripped on onExit
        // and does NOT suppress interruptedTurnMessage recovery.
        h.mgr.register("bot_eph", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver("bot_eph", { id: "e-1", text: "long busy task" });
        await vi.waitFor(() => expect(h.sessions.bot_eph).toHaveLength(1));
        h.sessions.bot_eph[0]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_eph.turnId).toBe("test-turn"));

        h.active.agy = "acc_2";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 30 });
        h.mgr.deliver("bot_eph", {
          id: "bot_eph:liveness:1:1",
          text: "[Liveness Reminder] You have been running continuously for 30 minutes",
          ephemeral: true,
        });
        await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_eph")).toHaveLength(2));
        expect(starts.filter((x) => x.id === "bot_eph")[1]?.pinned).toBe("acc_2");
        expect(starts.filter((x) => x.id === "bot_eph")[1]?.text).toContain("interrupted (account_switch)");
        expect(starts.filter((x) => x.id === "bot_eph")[1]?.text).not.toContain("[Liveness Reminder]");

        // 2. Idle parent wake with ephemeral: true still spawns and delivers cleanly (onWake drains before onExit).
        h.mgr.register("bot_idle_eph", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver("bot_idle_eph", {
          id: "bot_idle_eph:liveness:1:1",
          text: "[Liveness Reminder] You have been running continuously for 30 minutes",
          ephemeral: true,
        });
        await vi.waitFor(() => expect(starts.filter((x) => x.id === "bot_idle_eph")).toHaveLength(1));
        expect(starts.filter((x) => x.id === "bot_idle_eph")[0]?.text).toContain("[Liveness Reminder]");

        // 3. onExit resets recoveryAttempted when spawning queued real work after a recovery turn, so a 2nd
        // account switch interrupting that real turn STILL delivers interruptedTurnMessage.
        h.mgr.register("bot_second_sw", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver("bot_second_sw", { id: "sw-1", text: "first task" });
        await vi.waitFor(() => expect(h.sessions.bot_second_sw).toHaveLength(1));
        h.sessions.bot_second_sw[0]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_second_sw.turnId).toBe("test-turn"));

        h.active.agy = "acc_3";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
        await vi.waitFor(() => expect(h.sessions.bot_second_sw).toHaveLength(2));
        h.sessions.bot_second_sw[1]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_second_sw.turnId).toBe("test-turn"));
        expect(h.mgr.snapshot().agents.bot_second_sw.recoveryAttempted).toBe(true);

        // Ephemeral liveness reminder onWake during recovery turn MUST NOT clobber recoveryAttempted!
        h.mgr.deliver("bot_second_sw", {
          id: "bot_second_sw:liveness:1:1",
          text: "[Liveness Reminder] 30m",
          ephemeral: true,
        });
        expect(h.mgr.snapshot().agents.bot_second_sw.recoveryAttempted).toBe(true);

        // Switch with queued real work -> onExit spawns real work & resets recoveryAttempted=false.
        h.active.agy = "acc_4";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
        h.mgr.deliver("bot_second_sw", { id: "sw-real", text: "real follow-up task" });
        await vi.waitFor(() => expect(h.sessions.bot_second_sw).toHaveLength(3));
        h.sessions.bot_second_sw[2]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_second_sw.turnId).toBe("test-turn"));
        expect(starts.filter((x) => x.id === "bot_second_sw")[2]?.text).toBe("real follow-up task");
        expect(h.mgr.snapshot().agents.bot_second_sw.recoveryAttempted).toBe(false);

        // Next switch during that real turn MUST deliver interruptedTurnMessage (not suppressed!).
        h.active.agy = "acc_5";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 25 });
        await vi.waitFor(() => expect(h.sessions.bot_second_sw).toHaveLength(4));
        expect(starts.filter((x) => x.id === "bot_second_sw")[3]?.pinned).toBe("acc_5");
        expect(starts.filter((x) => x.id === "bot_second_sw")[3]?.text).toContain("interrupted (account_switch)");

        // 4. Main-bot scheduleBusyAccountRollover never downgrades a shorter 429 timer to a longer manual timer,
        // and DOES escalate a longer manual timer to a shorter 429 timer.
        h.mgr.register("bot_no_downgrade", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver("bot_no_downgrade", { id: "nd-1", text: "busy work" });
        await vi.waitFor(() => expect(h.sessions.bot_no_downgrade).toHaveLength(1));
        h.sessions.bot_no_downgrade[0]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_no_downgrade.turnId).toBe("test-turn"));

        h.active.agy = "acc_6";
        await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 40 });
        h.active.agy = "acc_7";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 10_000 });
        await vi.waitFor(() => expect(h.sessions.bot_no_downgrade).toHaveLength(2), { timeout: 500 });
        expect(starts.filter((x) => x.id === "bot_no_downgrade")[1]?.pinned).toBe("acc_7");

        // Escalation: long manual timer (10s) -> short 429 timer (35ms) fires immediately within 500ms.
        h.mgr.register("bot_eph_wake", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });
        h.mgr.deliver("bot_eph_wake", { id: "ew-1", text: "busy work 2" });
        await vi.waitFor(() => expect(h.sessions.bot_eph_wake).toHaveLength(1));
        h.sessions.bot_eph_wake[0]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_eph_wake.turnId).toBe("test-turn"));
        h.active.agy = "acc_8";
        await h.mgr.rolloverBackendSessions(["agy"], { graceMs: 10_000 });
        h.active.agy = "acc_9";
        await h.mgr.rolloverBackendSessions(["agy"], { immediate: true, graceMs: 35 });
        await vi.waitFor(() => expect(h.sessions.bot_eph_wake).toHaveLength(2), { timeout: 500 });
        expect(starts.filter((x) => x.id === "bot_eph_wake")[1]?.pinned).toBe("acc_9");

        // 5. onTurnCompleted & onRuntimeConfigApplied draining queued real work reset recoveryAttempted=false.
        h.mgr.register("bot_cfg_drain", {
          runtimeConfig: makeRuntimeConfig({ runtime: "agy", reasoningEffort: "low" }),
        });
        h.mgr.deliver("bot_cfg_drain", { id: "cd-1", text: "recovery seed", recovery: true });
        await vi.waitFor(() => expect(h.sessions.bot_cfg_drain).toHaveLength(1));
        h.sessions.bot_cfg_drain[0]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg_drain.turnId).toBe("test-turn"));
        expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(true);
        let resolveSettings!: (r: { status: "applied" }) => void;
        h.sessions.bot_cfg_drain[0]!.updateSettings = () => new Promise((res) => { resolveSettings = res as never; });
        await completeTurn(h.sessions.bot_cfg_drain[0]!, "cd-1", "sess-cd-1");
        const cfgP = h.mgr.updateRuntimeConfig(
          "bot_cfg_drain",
          makeRuntimeConfig({ runtime: "agy", reasoningEffort: "high", runtimeConfigRevision: 2 }),
        );
        await vi.waitFor(() => expect(resolveSettings).toBeTypeOf("function"));
        h.mgr.deliver("bot_cfg_drain", { id: "cd-real", text: "queued during cfg" });
        resolveSettings({ status: "applied" });
        await cfgP;
        expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(false);

        // onTurnCompleted draining a queued next_turn real message after a recovery turn resets recoveryAttempted!
        await completeTurn(h.sessions.bot_cfg_drain[0]!, "cd-real", "sess-cd-1");
        h.mgr.deliver("bot_cfg_drain", { id: "cd-rec-2", text: "recovery seed 2", recovery: true });
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(true));
        h.mgr.deliver("bot_cfg_drain", {
          id: "cd-next-turn",
          text: "queued next turn real",
          preparedInput: { id: "cd-next-turn", kind: "user", text: "queued next turn real", delivery: "next_turn" },
        });
        await completeTurn(h.sessions.bot_cfg_drain[0]!, "cd-rec-2", "sess-cd-1");
        expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(false);

        // onSpawned draining queued real work while starting after a recovery spawn resets recoveryAttempted=false.
        await h.mgr.stop("bot_cfg_drain");
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg_drain.status).toBe("idle"));
        h.mgr.deliver("bot_cfg_drain", { id: "cd-rec-spawn", text: "recovery while starting", recovery: true });
        await vi.waitFor(() => expect(h.sessions.bot_cfg_drain).toHaveLength(2));
        expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(true);
        h.mgr.deliver("bot_cfg_drain", { id: "cd-real-starting", text: "real queued while starting" });
        h.sessions.bot_cfg_drain[1]!.startResolver?.();
        await vi.waitFor(() => expect(h.mgr.snapshot().agents.bot_cfg_drain.status).toBe("running"));
        expect(h.mgr.snapshot().agents.bot_cfg_drain.recoveryAttempted).toBe(false);
      } finally {
        await h.mgr.stopAll().catch(() => {});
      }
    },
  );
});
