import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentActivityMessageSchema, type HostAgentActivity } from "@alook/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
  type BuiltinBackendId,
  type ProviderQuotaObservation,
} from "@alook/agent-driver/host";
import { createLogger } from "../logger.js";
import { createDaemonTelemetry } from "./daemon-telemetry.js";

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const UNAUTH_QUOTA: ProviderQuotaObservation = {
  status: "error",
  sourceEpoch: "U".repeat(22),
  code: "unauthorized",
  retryable: false,
};

const AVAILABLE_QUOTA: ProviderQuotaObservation = {
  status: "available",
  sourceEpoch: "A".repeat(22),
  freshForSeconds: 300,
  limits: [],
};

function makeTempDir(prefix = "alook-daemon-telemetry-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeTelemetry(options: {
  providerQuotaReader?: (((backend: BuiltinBackendId) => Promise<ProviderQuotaObservation | null>) & {
    clearAuthBackoff?: (backend?: BuiltinBackendId) => void;
  });
  runtimeIds?: BuiltinBackendId[];
  workingDirectoryBase?: string;
  telemetryDir?: string;
  legacyTelemetryDir?: string;
  header?: string;
  activityReassertMs?: number;
  hasBot?: (agentId: string) => boolean;
  getManager?: () => unknown;
  getLocalClones?: () => unknown;
  getChannel?: () => unknown;
  getRouter?: () => unknown;
} = {}) {
  const dir = options.workingDirectoryBase ?? makeTempDir();
  const sendReady = vi.fn();
  const telemetry = createDaemonTelemetry({
    opts: {
      providerQuotaReader: options.providerQuotaReader ?? (async () => null),
      runtimeReport: (options.runtimeIds ?? []).map((id) => ({ id, status: "healthy" as const })),
      ...(options.activityReassertMs !== undefined ? { activityReassertMs: options.activityReassertMs } : {}),
    },
    workingDirectoryBase: dir,
    ...(options.telemetryDir ? { telemetryDir: options.telemetryDir } : {}),
    ...(options.legacyTelemetryDir ? { legacyTelemetryDir: options.legacyTelemetryDir } : {}),
    log: createLogger({ header: options.header ?? "test-telemetry" }),
    isStopping: () => false,
    getManager: () => (options.getManager ? options.getManager() : null) as never,
    ...(options.getLocalClones ? { getLocalClones: () => options.getLocalClones!() as never } : {}),
    ...(options.hasBot ? { hasBot: options.hasBot } : {}),
    getChannel: () => (options.getChannel ? options.getChannel() : { sendReady }) as never,
    getRouter: () => (options.getRouter ? options.getRouter() : null) as never,
  });
  return { telemetry, sendReady, dir };
}

function makeClaudeManager(overrides: Partial<{
  agentActivity: (agentId: string) => HostAgentActivity["state"] | null;
  agentBackendId: (agentId: string) => string | null;
  agentCurrentModel: (agentId: string) => string | null;
  liveAgentActivities: () => Array<{ agentId: string; state: HostAgentActivity["state"] }>;
}> = {}) {
  return {
    agentActivity: overrides.agentActivity ?? (() => "idle" as const),
    agentBackendId: overrides.agentBackendId ?? (() => "claude" as const),
    agentCurrentModel: overrides.agentCurrentModel ?? (() => "claude-opus-4-6"),
    modelReportFor: () => undefined,
    liveAgentActivities: overrides.liveAgentActivities ?? (() => []),
  };
}

type CloneSnapshot = NonNullable<HostAgentActivity["clones"]>[number];

function makeLocalClones(overrides: Partial<{
  hasWorkingClones: (id: string) => boolean;
  workingCloneAgentIds: () => string[];
  loadedCloneAgentIds: () => string[];
  listCloneSnapshots: (id: string) => CloneSnapshot[];
  activeBackendId: () => BuiltinBackendId | null;
  activeModel: () => string | null;
}> = {}) {
  return {
    hasWorkingClones: overrides.hasWorkingClones ?? (() => false),
    workingCloneAgentIds: overrides.workingCloneAgentIds ?? (() => []),
    loadedCloneAgentIds: overrides.loadedCloneAgentIds ?? (() => []),
    listCloneSnapshots: overrides.listCloneSnapshots ?? (() => []),
    activeBackendId: overrides.activeBackendId ?? (() => null),
    activeModel: overrides.activeModel ?? (() => null),
  };
}

function makeRecordingChannel(
  sent: HostAgentActivity[],
  opts?: {
    status?: () => "open" | "closed";
    onReport?: (payload: HostAgentActivity) => boolean | void | Promise<boolean | void>;
  },
) {
  return () => ({
    status: opts?.status ? opts.status() : "open",
    reportAgentActivity: vi.fn((payload: HostAgentActivity) => {
      if (opts?.onReport) {
        let res: boolean | void | Promise<boolean | void>;
        try {
          res = opts.onReport(payload);
        } catch (err) {
          return Promise.reject(err);
        }
        if (res instanceof Promise) {
          return res.then((v) => {
            if (v === false) return false;
            sent.push(payload);
            return true;
          });
        }
        if (res === false) return false;
      }
      sent.push(payload);
      return true;
    }),
  });
}

function makeCloneSnapshot(handle: string, overrides: Partial<CloneSnapshot> = {}): CloneSnapshot {
  return {
    handle,
    purpose: "Task",
    status: "working",
    createdAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

function recordDuration(
  telemetry: ReturnType<typeof createDaemonTelemetry>,
  botId: string,
  durationMs: number,
  backendId: BuiltinBackendId,
  model: string | null = null,
) {
  const now = Date.now();
  return telemetry.dailyTokenUsage.recordActiveDuration(
    botId,
    now - durationMs,
    now,
    { backendId, model },
  );
}

function makeGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function gateNextUsageWindow(
  telemetry: ReturnType<typeof createDaemonTelemetry>,
  matchBotId?: string,
) {
  const orig = telemetry.dailyTokenUsage.usageWindow.bind(telemetry.dailyTokenUsage);
  const entered = makeGate();
  const gate = makeGate();
  let blocked = false;
  const spy = vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockImplementation(async (botId) => {
    if (!blocked && (!matchBotId || botId === matchBotId)) {
      blocked = true;
      entered.release();
      await gate.promise;
    }
    return orig(botId);
  });
  return { waitEntered: () => entered.promise, release: gate.release, spy };
}

describe("daemon-telemetry quota auth-failure backoff", () => {
  it("pauses 5-minute quota polling on unauthorized until cooldown expires or a successful turn occurs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    const clearAuthBackoff = vi.fn();
    let agyState: ProviderQuotaObservation = UNAUTH_QUOTA;
    const reader = Object.assign(
      vi.fn(async (backend: BuiltinBackendId) => (backend === "agy" ? agyState : AVAILABLE_QUOTA)),
      { clearAuthBackoff },
    );

    const { telemetry } = makeTelemetry({
      providerQuotaReader: reader,
      runtimeIds: ["agy", "claude"],
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) }),
    });
    telemetry.startQuotaRefreshTimer();

    try {
      // Initial poll hits unauthorized for agy and available for claude.
      telemetry.refreshMachineQuotas();
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);
      expect(reader.mock.calls.filter(([b]) => b === "claude")).toHaveLength(1);

      // 5 consecutive 5-minute ticks (25m total) must NOT re-poll agy, while claude continues normally.
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(300_000);
      }
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);
      expect(reader.mock.calls.filter(([b]) => b === "claude")).toHaveLength(6);

      // Explicit refreshMachineQuota (e.g. WS reconnect or failed-turn idle) stays paused during cooldown.
      telemetry.refreshMachineQuota("agy");
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(1);

      // At 30m cooldown expiry, agy retries once; still unauthorized -> escalates to 60m cooldown.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(2);

      // Another 30m (6 ticks) must stay paused under the 60m step-2 cooldown.
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(300_000);
      }
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(2);

      // A successful turn clears the auth pause and reader backoff immediately.
      agyState = AVAILABLE_QUOTA;
      telemetry.observeSuccessfulTurn("agy");
      expect(clearAuthBackoff).toHaveBeenCalledWith("agy");

      telemetry.refreshMachineQuota("agy");
      await vi.advanceTimersByTimeAsync(0);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(3);
      expect(telemetry.providerQuotaSnapshots()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            agentBackendId: "agy",
            observation: expect.objectContaining({ status: "available" }),
          }),
        ]),
      );

      // Subsequent 5-minute ticks resume normal polling for agy.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(reader.mock.calls.filter(([b]) => b === "agy")).toHaveLength(4);
    } finally {
      telemetry.stopQuotaRefreshTimer();
    }
  });

  it("pauses polling when a live session emits unauthorized rate_limits and resumes after a non-unauthorized observation", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    const clearAuthBackoff = vi.fn();
    const reader = Object.assign(vi.fn(async () => AVAILABLE_QUOTA), { clearAuthBackoff });
    const { telemetry } = makeTelemetry({
      providerQuotaReader: reader,
      runtimeIds: ["agy"],
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) }),
    });

    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: UNAUTH_QUOTA });
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // Still paused right before 30m expires.
    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0] - 1);
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // A healthy live-session observation clears the pause and reader backoff.
    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: AVAILABLE_QUOTA });
    expect(clearAuthBackoff).toHaveBeenCalledWith("agy");
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale in-flight unauthorized probe that started before a successful turn", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    let resolveInFlight!: (value: ProviderQuotaObservation | null) => void;
    const reader = vi.fn()
      .mockReturnValueOnce(new Promise<ProviderQuotaObservation | null>((resolve) => { resolveInFlight = resolve; }))
      .mockResolvedValueOnce(AVAILABLE_QUOTA);
    const { telemetry } = makeTelemetry({
      providerQuotaReader: reader,
      runtimeIds: ["agy"],
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) }),
    });

    telemetry.refreshMachineQuota("agy");
    telemetry.observeSuccessfulTurn("agy");
    resolveInFlight(UNAUTH_QUOTA);
    await vi.advanceTimersByTimeAsync(0);

    // Must not stay paused because the successful turn happened after the probe started.
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(2);
  });
});

function makeUsageSyncHarness(options?: {
  root?: string;
  initialParentState?: HostAgentActivity["state"] | null;
  hasWorkingClones?: boolean;
  reportAgentActivityImpl?: (payload: HostAgentActivity) => Promise<void>;
}) {
  const root = options?.root ?? makeTempDir("alook-daemon-telemetry-sync-");
  let parentState: HostAgentActivity["state"] | null = options?.initialParentState === undefined
    ? "idle"
    : options.initialParentState;
  const hasWorkingClones = options?.hasWorkingClones ?? false;
  const sent: HostAgentActivity[] = [];

  const { telemetry } = makeTelemetry({
    workingDirectoryBase: root,
    header: "test-telemetry-sync",
    getManager: () => makeClaudeManager({
      agentActivity: (agentId) => (agentId === "bot-1" ? parentState : null),
      agentBackendId: (agentId) => (agentId === "bot-1" ? "codex-cli" : null),
      agentCurrentModel: (agentId) => (agentId === "bot-1" ? "gpt-5.4" : null),
      liveAgentActivities: () => (parentState ? [{ agentId: "bot-1", state: parentState }] : []),
    }),
    getLocalClones: () => makeLocalClones({
      hasWorkingClones: (agentId) => agentId === "bot-1" && hasWorkingClones,
      workingCloneAgentIds: () => (hasWorkingClones ? ["bot-1"] : []),
    }),
    getChannel: makeRecordingChannel(sent, {
      onReport: options?.reportAgentActivityImpl,
    }),
  });

  return {
    root,
    telemetry,
    sent,
    setParentState: (state: HostAgentActivity["state"] | null) => { parentState = state; },
  };
}

describe("daemon-telemetry dailyUsage sync reliability", () => {
  it("does not drop dailyUsage on rapid idle -> running re-wake and preserves live running state", async () => {
    const h = makeUsageSyncHarness({ initialParentState: "idle" });
    await recordDuration(h.telemetry, "bot-1", 45_000, "codex-cli", "gpt-5.4");

    h.telemetry.reportAgentActivity({ agentId: "bot-1", state: "idle" });
    h.setParentState("running");
    h.telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });

    await vi.waitFor(() => {
      const usageFrame = h.sent.find((frame) => frame.dailyUsage && frame.dailyUsage.length > 0);
      expect(usageFrame).toBeDefined();
      expect(usageFrame?.state).toBe("running");
      expect(usageFrame?.dailyUsage?.at(-1)?.metrics.activeMs).toBe(45_000);
    });
    expect(h.sent.some((frame) => frame.state === "idle")).toBe(false);
  });

  it("syncs dailyUsage on syncDailyUsage while another clone is still running without emitting idle", async () => {
    const h = makeUsageSyncHarness({ initialParentState: "idle", hasWorkingClones: true });
    await recordDuration(h.telemetry, "bot-1", 90_000, "claude", "claude-opus-4-6");

    h.telemetry.syncDailyUsage("bot-1");

    await vi.waitFor(() => {
      const usageFrame = h.sent.find((frame) => frame.dailyUsage && frame.dailyUsage.length > 0);
      expect(usageFrame).toBeDefined();
      expect(usageFrame?.state).toBe("running");
      expect(usageFrame?.dailyUsage?.at(-1)?.metrics.activeMs).toBe(90_000);
    });
    expect(h.sent.some((frame) => frame.state === "idle")).toBe(false);
  });

  it("resyncActivities includes locally persisted idle bots that have not woken yet after restart", async () => {
    const first = makeUsageSyncHarness({ initialParentState: "idle" });
    await recordDuration(first.telemetry, "bot-persisted", 120_000, "cursor", null);
    await first.telemetry.sealAndDrain();

    const restarted = makeUsageSyncHarness({
      root: first.root,
      initialParentState: null,
      hasWorkingClones: false,
    });
    const activities = await restarted.telemetry.resyncActivities();

    expect(activities).toEqual([
      expect.objectContaining({
        agentId: "bot-persisted",
        state: "idle",
        dailyUsage: [
          expect.objectContaining({
            botId: "bot-persisted",
            metrics: expect.objectContaining({ activeMs: 120_000 }),
          }),
        ],
      }),
    ]);
  });

  it("recovers cleanly when reportAgentActivity rejects during syncDailyUsage without breaking later syncs", async () => {
    let failFirst = true;
    const h = makeUsageSyncHarness({
      initialParentState: "running",
      reportAgentActivityImpl: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error("transient ws send failure");
        }
      },
    });
    await recordDuration(h.telemetry, "bot-1", 30_000, "codex-cli", "gpt-5.4");

    h.telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(failFirst).toBe(false));
    await h.telemetry.sealAndDrain();
    expect(h.sent).toHaveLength(0);

    // A fresh telemetry controller after failure recovers cleanly; also test subsequent sync on same controller before seal:
    let failOnce = true;
    const h2 = makeUsageSyncHarness({
      initialParentState: "running",
      reportAgentActivityImpl: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("ws drop");
        }
      },
    });
    await recordDuration(h2.telemetry, "bot-1", 60_000, "codex-cli", "gpt-5.4");
    h2.telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(failOnce).toBe(false));
    await new Promise((r) => setTimeout(r, 10));
    h2.telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(h2.sent).toHaveLength(1));
    expect(h2.sent[0]?.dailyUsage?.at(-1)?.metrics.activeMs).toBe(60_000);
  });

  it("includes sorted clone snapshots on activity reports, resyncs, and clears with empty array when last clone is removed", async () => {
    let snapshots: CloneSnapshot[] = [
      makeCloneSnapshot("Bot#0001#2001", {
        purpose: "Working task",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      }),
      makeCloneSnapshot("Bot#0001#2002", {
        purpose: "Idle task",
        status: "idle",
        createdAt: "2026-12-13T09:55:00.000Z",
        workingSince: null,
        model: null,
      }),
    ];
    const sent: HostAgentActivity[] = [];
    const codexManager = makeClaudeManager({
      agentBackendId: () => "codex-cli",
      agentCurrentModel: () => "gpt-5.4",
    });
    const { telemetry } = makeTelemetry({
      header: "test-telemetry-clones",
      getManager: () => codexManager,
      getLocalClones: () => makeLocalClones({
        hasWorkingClones: (id) => id === "bot-1" && snapshots.some((c) => c.status === "working"),
        workingCloneAgentIds: () => (snapshots.some((c) => c.status === "working") ? ["bot-1"] : []),
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: makeRecordingChannel(sent),
    });

    telemetry.reportClonesSnapshot("bot-1");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      agentId: "bot-1",
      state: "running",
      clones: snapshots,
    });

    // Idle-only clone still included in resyncActivities()
    snapshots = [snapshots[1]!];
    const resynced = await telemetry.resyncActivities();
    expect(resynced).toContainEqual(expect.objectContaining({
      agentId: "bot-1",
      state: "idle",
      clones: snapshots,
    }));

    // Removing the last clone emits an explicit empty array so WS-DO clears cached clones
    snapshots = [];
    telemetry.reportClonesSnapshot("bot-1");
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      agentId: "bot-1",
      state: "idle",
      clones: [],
    });

    // Subsequent routine running frame with no clones omits `clones`
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });
    await Promise.resolve();
    expect(sent.at(-1)?.clones).toBeUndefined();

    // Freshly restarted daemon with 0 clones MUST emit explicit `clones: []` on resyncActivities()
    const { telemetry: restartedTelemetry } = makeTelemetry({
      header: "test-telemetry-restart",
      getManager: () => ({ ...codexManager, liveAgentActivities: () => [{ agentId: "bot-1", state: "idle" }] }),
      getLocalClones: () => makeLocalClones({
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: () => null,
    });
    const restartedResync = await restartedTelemetry.resyncActivities();
    expect(restartedResync).toContainEqual(expect.objectContaining({
      agentId: "bot-1",
      state: "idle",
      clones: [],
    }));
  });

  it("never contaminates cross-backend token usage with parent model and preserves supported cross-backend totals when parent backend token usage is unavailable", async () => {
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      header: "test-telemetry-xbackend",
      getManager: () => makeClaudeManager({
        liveAgentActivities: () => [{ agentId: "bot-1", state: "idle" }],
      }),
      getChannel: makeRecordingChannel(sent),
    });

    // Cross-backend clone usage with omitted model MUST NOT fall back to parent's claude-opus-4-6
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "codex-cli",
      usage: { input: 1200, output: 300, cache: 150, cacheRead: 100, cacheWrite: 50 },
    });
    // Same-backend usage with omitted model still falls back to parent's claude-opus-4-6
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "claude",
      usage: { input: 400, output: 100, cache: 0 },
    });
    await recordDuration(telemetry, "bot-1", 5_000, "claude", "claude-opus-4-6");

    await vi.waitFor(async () => {
      const winBefore = await telemetry.dailyTokenUsage.usageWindow("bot-1");
      const todayBefore = winBefore?.snapshots.find((s) => s.day === winBefore.usageDay);
      expect(todayBefore?.breakdowns).toEqual(expect.arrayContaining([
        expect.objectContaining({ backendId: "codex-cli", model: null }),
        expect.objectContaining({ backendId: "claude", model: "claude-opus-4-6" }),
      ]));
    });

    // Now mark parent backend ("claude") token usage unavailable:
    // earlier same-day non-null claude tokens MUST NOT be wiped to null,
    // and codex-cli breakdown & totals stay intact alongside claude.
    telemetry.setTokenUsageAvailability({ agentId: "bot-1", backendId: "claude", status: "unavailable" });
    telemetry.recordTurnEndReason("bot-1", "usage_unavailable");
    await vi.waitFor(() => {
      const hasUnavailable = sent.some((f) =>
        f.dailyTurnEnds?.some((t) => t.reasons.usage_unavailable === 1),
      );
      expect(hasUnavailable).toBe(true);
    });

    const latest = sent.at(-1)!;
    expect(AgentActivityMessageSchema.safeParse({ type: "agent_activity", ...latest }).success).toBe(true);
    const todayAfter = latest.dailyUsage?.find((s) => s.day === latest.usageDay);
    expect(todayAfter?.metrics).toMatchObject({
      input: 1600,
      output: 400,
      cache: 150,
    });
    expect("cacheRead" in todayAfter!.metrics).toBe(false);
    expect("cacheWrite" in todayAfter!.metrics).toBe(false);
    expect(todayAfter?.breakdowns).toEqual(expect.arrayContaining([
      expect.objectContaining({
        backendId: "claude",
        model: "claude-opus-4-6",
        metrics: expect.objectContaining({ input: 400, output: 100, cache: 0 }),
      }),
      expect.objectContaining({
        backendId: "codex-cli",
        model: null,
        metrics: expect.objectContaining({ input: 1200, output: 300, cache: 150, cacheRead: 100, cacheWrite: 50 }),
      }),
    ]));
    await telemetry.sealAndDrain();
  });

  it("keeps null tokens for unavailable host backend with no recorded tokens while preserving cross-backend clone totals after host hibernation", async () => {
    let hostBackend: BuiltinBackendId | null = "claude";
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      header: "test-telemetry-hib-unavail",
      getManager: () => makeClaudeManager({
        agentBackendId: () => hostBackend,
        agentCurrentModel: () => (hostBackend ? "claude-opus-4-6" : null),
      }),
      getLocalClones: () => makeLocalClones({
        loadedCloneAgentIds: () => ["bot-1"],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: makeRecordingChannel(sent),
    });

    await recordDuration(telemetry, "bot-1", 8_000, "claude", "claude-opus-4-6");
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "codex-cli",
      model: "gpt-5.4",
      usage: { input: 900, output: 200, cache: 50, cacheRead: 30, cacheWrite: 20 },
    });
    telemetry.setTokenUsageAvailability({ agentId: "bot-1", backendId: "claude", status: "unavailable" });
    await vi.waitFor(() => expect(sent.some((f) => f.dailyUsage?.some((s) => s.metrics.input === 900))).toBe(true));

    // Host hibernates while codex-cli clone remains active -> claude stays null (with activeMs), codex-cli totals preserved!
    hostBackend = null;
    sent.length = 0;
    telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(sent.length).toBeGreaterThanOrEqual(1));
    const latest = sent.at(-1)!;
    expect(AgentActivityMessageSchema.safeParse({ type: "agent_activity", ...latest }).success).toBe(true);
    const today = latest.dailyUsage?.find((s) => s.day === latest.usageDay);
    expect(today?.metrics).toMatchObject({ input: 900, output: 200, cache: 50 });
    expect("cacheRead" in today!.metrics).toBe(false);
    expect("cacheWrite" in today!.metrics).toBe(false);
    expect(today?.breakdowns).toEqual(expect.arrayContaining([
      expect.objectContaining({
        backendId: "claude",
        model: "claude-opus-4-6",
        metrics: expect.objectContaining({ input: null, output: null, cache: null }),
      }),
      expect.objectContaining({
        backendId: "codex-cli",
        model: "gpt-5.4",
        metrics: expect.objectContaining({ input: 900, output: 200, cache: 50, cacheRead: 30, cacheWrite: 20 }),
      }),
    ]));
    await telemetry.sealAndDrain();
  });

  it("prevents host default-model contamination from clone activeModel and respects explicit null model on same-backend default clone (P1-2)", async () => {
    let hostModel: string | null = null;
    const { telemetry } = makeTelemetry({
      header: "test-telemetry-model-iso",
      getManager: () => makeClaudeManager({ agentCurrentModel: () => hostModel }),
      getLocalClones: () => makeLocalClones({
        loadedCloneAgentIds: () => ["bot-1"],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: () => null,
    });

    // Problem A: host on default model (agentCurrentModel === null) with live codex-cli(gpt-5.4) clone
    // -> host token usage MUST stay (claude, null), never (claude, gpt-5.4)!
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "claude",
      usage: { input: 200, output: 50, cache: 0 },
    });
    // Problem B: host switches to named model, same-backend --backend claude default clone reports explicit model: null
    // -> MUST record (claude, null), never parent's claude-opus-4-6!
    hostModel = "claude-opus-4-6";
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "claude",
      model: null,
      usage: { input: 300, output: 75, cache: 0 },
    });

    await vi.waitFor(async () => {
      const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
      const today = win?.snapshots.find((s) => s.day === win.usageDay);
      expect(today?.breakdowns).toEqual([
        expect.objectContaining({
          backendId: "claude",
          model: null,
          metrics: expect.objectContaining({ input: 500, output: 125, cache: 0 }),
        }),
      ]);
    });
    await telemetry.sealAndDrain();
  });
});

describe("daemon-telemetry per-machine isolation and legacy migration", () => {
  it("inherits only owned bots on upgrade, rejects traversal keys, and isolates 0-bot siblings", async () => {
    const base = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-legacy-"));
    dirs.push(base);
    const machineA = join(base, "daemons", "machine-a");
    const machineB = join(base, "daemons", "machine-b");
    const machineCorrupt = join(base, "daemons", "machine-corrupt");
    mkdirSync(join(base, "daemons", "escape"), { recursive: true });
    mkdirSync(join(machineA, "vouchers", "bot-a"), { recursive: true });
    mkdirSync(join(machineA, "bot-pii", "pii"), { recursive: true });
    mkdirSync(join(machineA, "local-clones"), { recursive: true });
    writeFileSync(join(machineA, "local-clones", "bot-clone.jsonl"), "", "utf8");
    mkdirSync(join(machineA, "diagnostics"), { recursive: true });
    mkdirSync(join(machineB, "diagnostics"), { recursive: true });
    mkdirSync(machineCorrupt, { recursive: true });

    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    const legacyTelemetryDir = join(base, ".telemetry");
    mkdirSync(legacyTelemetryDir, { recursive: true });
    const legacyBotFile = join(legacyTelemetryDir, "daily-token-usage.json");
    writeFileSync(legacyBotFile, JSON.stringify({
      version: 1,
      bots: {
        "bot-a": [{ botId: "bot-a", day: today, metrics: { input: 120, output: 30, cache: 5 } }],
        "bot-pii": [{ botId: "bot-pii", day: today, metrics: { input: 60, output: 15, cache: 2 } }],
        "bot-clone": [{ botId: "bot-clone", day: today, metrics: { input: 40, output: 10, cache: 1 } }],
        "bot-b": [{ botId: "bot-b", day: today, metrics: { input: 999, output: 88, cache: 7 } }],
        diagnostics: [{ botId: "diagnostics", day: today, metrics: { input: 333, output: 22, cache: 1 } }],
        "../escape": [{ botId: "../escape", day: today, metrics: { input: 777, output: 66, cache: 5 } }],
      },
      sources: {
        "bot-a": { "src-a": { ranges: [[0, 0]], day: today } },
        "bot-pii": { "src-pii": { ranges: [[0, 0]], day: today } },
        "bot-clone": { "src-clone": { ranges: [[0, 0]], day: today } },
        "bot-b": { "src-b": { ranges: [[0, 0]], day: today } },
        diagnostics: { "src-diag": { ranges: [[0, 0]], day: today } },
        "../escape": { "src-esc": { ranges: [[0, 0]], day: today } },
      },
    }), "utf8");
    const legacyBotBefore = readFileSync(legacyBotFile, "utf8");

    const build = (telemetryDir: string, reportMachineTelemetry = vi.fn(() => true)) => {
      const { telemetry } = makeTelemetry({
        workingDirectoryBase: base,
        telemetryDir,
        legacyTelemetryDir: base,
        header: "test-telemetry-migration",
        getManager: () => makeClaudeManager(),
        getChannel: () => ({
          status: "open",
          reportMachineTelemetry,
          reportAgentActivity: vi.fn(async () => {}),
        }),
      });
      return { telemetry, reportMachineTelemetry };
    };

    const a = build(machineA);
    const activitiesA = await a.telemetry.resyncActivities();
    expect(activitiesA.map((x) => x.agentId).sort()).toEqual(["bot-a", "bot-clone", "bot-pii"]);
    expect(activitiesA.find((x) => x.agentId === "bot-a")?.dailyUsage).toEqual([
      expect.objectContaining({ botId: "bot-a", day: today, metrics: { input: 120, output: 30, cache: 5 } }),
    ]);
    expect(existsSync(join(machineA, ".telemetry", "daily-token-usage.json"))).toBe(true);
    expect(readFileSync(legacyBotFile, "utf8")).toBe(legacyBotBefore);

    const b = build(machineB);
    expect(await b.telemetry.resyncActivities()).toEqual([]);
    await b.telemetry.sealAndDrain();
    expect(b.reportMachineTelemetry).not.toHaveBeenCalled();
    expect(existsSync(join(machineB, ".telemetry"))).toBe(false);

    writeFileSync(legacyBotFile, "{corrupt", "utf8");

    const aRestarted = build(machineA);
    expect((await aRestarted.telemetry.resyncActivities()).map((x) => x.agentId).sort()).toEqual(["bot-a", "bot-clone", "bot-pii"]);

    const corrupt = build(machineCorrupt);
    expect(await corrupt.telemetry.resyncActivities()).toEqual([]);
    await corrupt.telemetry.sealAndDrain();
    expect(corrupt.reportMachineTelemetry).not.toHaveBeenCalled();
    await corrupt.telemetry.dailyTokenUsage.record("bot-fresh", { input: 10, output: 4, cache: 1 });
    expect((await corrupt.telemetry.dailyTokenUsage.snapshots("bot-fresh"))[0]?.metrics).toEqual({
      input: 10,
      output: 4,
      cache: 1,
    });
  });

  it("activeAgentIds returns only starting/running agents and working clones, omitting idle/stopping resident bots", () => {
    const dir = makeTempDir("daemon-telemetry-active-ids-");
    let manager: { liveAgentActivities: () => Array<{ agentId: string; state: "starting" | "running" | "stopping" | "idle" }> } | null = {
      liveAgentActivities: () => [
        { agentId: "bot-idle-resident", state: "idle" },
        { agentId: "bot-stopping", state: "stopping" },
        { agentId: "bot-starting", state: "starting" },
        { agentId: "bot-running", state: "running" },
      ],
    };
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-active-ids",
      getManager: () => manager,
      getLocalClones: () => ({ workingCloneAgentIds: () => ["bot-running", "bot-clone-only"] }),
      getChannel: () => null,
    });

    expect(telemetry.activeAgentIds()).toEqual(["bot-starting", "bot-running", "bot-clone-only"]);
    expect(telemetry.activeMainAgentIds()).toEqual(["bot-starting", "bot-running"]);

    manager = null;
    expect(telemetry.activeAgentIds()).toEqual(["bot-running", "bot-clone-only"]);
    expect(telemetry.activeMainAgentIds()).toEqual([]);

    const { telemetry: noClones } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-active-ids-no-clones",
      getChannel: () => null,
    });
    expect(noClones.activeAgentIds()).toEqual([]);
    expect(noClones.activeMainAgentIds()).toEqual([]);
  });

  it("emits mainState:'idle' separately from effective state:'running' during clone-only work and resyncActivities", async () => {
    const dir = makeTempDir("daemon-telemetry-main-state-");
    const sent: HostAgentActivity[] = [];
    let parentState: HostAgentActivity["state"] = "idle";
    const cloneSnap = makeCloneSnapshot("Bot#0001#9001", {
      purpose: "Background task",
      createdAt: "2026-12-26T00:00:00.000Z",
      workingSince: "2026-12-26T00:00:01.000Z",
    });
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-main-state",
      getManager: () => makeClaudeManager({
        agentActivity: () => parentState,
        liveAgentActivities: () => [{ agentId: "bot-1", state: parentState }],
      }),
      getLocalClones: () => makeLocalClones({
        hasWorkingClones: () => true,
        workingCloneAgentIds: () => ["bot-1"],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [cloneSnap],
        activeBackendId: () => "claude",
        activeModel: () => "claude-opus-4-6",
      }),
      getChannel: makeRecordingChannel(sent),
    });

    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running", mainState: "idle" });
    telemetry.reportClonesSnapshot("bot-1");
    expect(sent).toHaveLength(2);
    for (const frame of sent) {
      expect(frame).toMatchObject({ agentId: "bot-1", state: "running", mainState: "idle", clones: [cloneSnap] });
      expect(AgentActivityMessageSchema.safeParse({ type: "agent_activity", ...frame }).success).toBe(true);
    }

    const resynced = await telemetry.resyncActivities();
    expect(resynced).toHaveLength(1);
    expect(resynced[0]).toMatchObject({ agentId: "bot-1", state: "running", mainState: "idle", clones: [cloneSnap] });

    parentState = "running";
    telemetry.reportClonesSnapshot("bot-1");
    expect(sent.at(-1)).toMatchObject({ agentId: "bot-1", state: "running", mainState: "running" });
  });

  it("tracks, coalesces, dedupes, resyncs, strips limit, retries failed clear, and clears live bot contextUsage", async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir("daemon-telemetry-context-");
      const sent: HostAgentActivity[] = [];
      let failNextSend = false;
      const { telemetry } = makeTelemetry({
        workingDirectoryBase: dir,
        header: "test-context-usage",
        getManager: () => makeClaudeManager({
          agentActivity: (id) => (id === "bot-1" ? "running" : "idle"),
          agentBackendId: () => "codex",
          agentCurrentModel: () => "gpt-5.4",
          liveAgentActivities: () => [{ agentId: "bot-1", state: "running" }],
        }),
        getChannel: makeRecordingChannel(sent, {
          onReport: () => {
            if (failNextSend) {
              failNextSend = false;
              throw new Error("transient_ws_drop");
            }
          },
        }),
      });

      telemetry.observeMainSession("bot-1", "sess-1");
      // Leading edge fires immediately; rapid mid-turn deltas coalesce to one trailing send
      telemetry.recordContextUsage({ agentId: "bot-1", used: 42_000, limit: 272_000 });
      telemetry.recordContextUsage({ agentId: "bot-1", used: 42_000, limit: 272_000 });
      telemetry.recordContextUsage({ agentId: "bot-1", used: -1, limit: 272_000 });
      telemetry.recordContextUsage({ agentId: "bot-1", used: 50_000, limit: 272_000 });
      telemetry.recordContextUsage({ agentId: "bot-1", used: 58_000, limit: 272_000 });
      await Promise.resolve();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ agentId: "bot-1", contextUsage: { used: 42_000, limit: 272_000 } });

      vi.advanceTimersByTime(1_500);
      await Promise.resolve();
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({ agentId: "bot-1", contextUsage: { used: 58_000, limit: 272_000 } });

      // Model switch clears limit immediately while preserving used
      telemetry.clearContextLimit("bot-1");
      await Promise.resolve();
      expect(sent).toHaveLength(3);
      expect(sent[2]).toMatchObject({ agentId: "bot-1", contextUsage: { used: 58_000 } });
      expect(sent[2]!.contextUsage).not.toHaveProperty("limit");

      // Same session id preserves live context usage on resyncActivities
      telemetry.observeMainSession("bot-1", "sess-1");
      const resynced = await telemetry.resyncActivities();
      expect(resynced[0]).toMatchObject({ agentId: "bot-1", contextUsage: { used: 58_000 } });

      // Failed clear keeps reportedContextUsageAgents dirty so a subsequent clear retries
      failNextSend = true;
      telemetry.observeMainSession("bot-1", "sess-2");
      await Promise.resolve();
      expect(sent).toHaveLength(3);
      telemetry.clearContextUsage("bot-1");
      await Promise.resolve();
      expect(sent).toHaveLength(4);
      expect(sent[3]).toMatchObject({ agentId: "bot-1", contextUsage: null });

      // Duplicate clear after successful null send is a no-op
      telemetry.clearContextUsage("bot-1");
      await Promise.resolve();
      expect(sent).toHaveLength(4);

      // Silent clear (bot:removed) emits no extra frame
      telemetry.recordContextUsage({ agentId: "bot-1", used: 64_200 });
      await Promise.resolve();
      const countBeforeSilentClear = sent.length;
      telemetry.clearContextUsage("bot-1", { notify: false });
      await Promise.resolve();
      expect(sent).toHaveLength(countBeforeSilentClear);

      // Idle bot with cached contextUsage not in liveAgentActivities still appears in resyncActivities
      telemetry.recordContextUsage({ agentId: "bot-idle", used: 3_000 });
      await Promise.resolve();
      const resyncedIdle = await telemetry.resyncActivities();
      expect(resyncedIdle.find((row) => row.agentId === "bot-idle")).toMatchObject({
        agentId: "bot-idle",
        contextUsage: { used: 3_000 },
      });
      await telemetry.sealAndDrain();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps reportedClonesAgents and reportedContextUsageAgents dirty when sendFrame returns false and clears them once delivery succeeds", async () => {
    const dir = makeTempDir("daemon-telemetry-send-false-");
    let sendResult = true;
    const sent: Array<{ payload: HostAgentActivity; delivered: boolean }> = [];
    let snapshots = [makeCloneSnapshot("Bot#0001#1111", { createdAt: "2026-12-27T00:00:00.000Z" })];

    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-send-false",
      getManager: () => makeClaudeManager({
        agentActivity: () => "running",
        liveAgentActivities: () => [{ agentId: "bot-1", state: "running" }],
      }),
      getLocalClones: () => makeLocalClones({
        hasWorkingClones: () => snapshots.length > 0,
        workingCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "claude",
        activeModel: () => "claude-opus-4-6",
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
          sent.push({ payload, delivered: sendResult });
          return sendResult;
        }),
      }),
    });

    // 1. Deliver non-empty clones + contextUsage while socket is open -> sets both reported sets
    telemetry.recordContextUsage({ agentId: "bot-1", used: 25_000, limit: 200_000 });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      delivered: true,
      payload: { agentId: "bot-1", clones: snapshots, contextUsage: { used: 25_000, limit: 200_000 } },
    });

    // 2. Socket drops (sendFrame returns false): clears MUST NOT drop dirty flags
    sendResult = false;
    snapshots = [];
    telemetry.reportClonesSnapshot("bot-1");
    telemetry.clearContextUsage("bot-1");
    await Promise.resolve();
    expect(sent.at(-1)?.delivered).toBe(false);

    // 3. Socket reconnects (sendFrame returns true): next routine activity STILL carries clones: [] and contextUsage: null
    sendResult = true;
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({
      delivered: true,
      payload: { agentId: "bot-1", clones: [], contextUsage: null },
    });

    // 4. After confirmed delivery, subsequent routine activity omits both clear markers
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });
    await Promise.resolve();
    expect(sent.at(-1)?.payload.clones).toBeUndefined();
    expect(sent.at(-1)?.payload.contextUsage).toBeUndefined();
  });

  it("samples live state/clones/contextUsage after async usageWindow and tracks via markActivityReported", async () => {
    const dir = makeTempDir("daemon-telemetry-resync-race-");
    const sent: HostAgentActivity[] = [];
    let parentState: HostAgentActivity["state"] = "idle";
    let snapshots = [
      makeCloneSnapshot("Bot#0001#4444", {
        purpose: "Active sidechat",
        status: "idle",
      }),
    ];

    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-resync-race",
      getManager: () => makeClaudeManager({
        agentActivity: () => parentState,
        liveAgentActivities: () => [{ agentId: "bot-1", state: parentState }],
      }),
      getLocalClones: () => makeLocalClones({
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "claude",
        activeModel: () => "claude-opus-4-6",
      }),
      getChannel: makeRecordingChannel(sent),
    });

    telemetry.recordContextUsage({ agentId: "bot-1", used: 42_000, limit: 200_000 });
    await Promise.resolve();
    sent.length = 0;

    // Hold usageWindow open to simulate async I/O during resyncActivities().
    const g1 = gateNextUsageWindow(telemetry);
    const resyncPromise = telemetry.resyncActivities();
    await g1.waitEntered();

    // Concurrently delete the clone and clear contextUsage while usageWindow is in flight (state stays idle).
    snapshots = [];
    telemetry.clearContextUsage("bot-1", { notify: false });
    g1.release();
    g1.spy.mockRestore();

    const activities = await resyncPromise;
    expect(activities).toHaveLength(1);
    // Must reflect post-await live clones/contextUsage: NEVER resurrect deleted clone or pre-clear contextUsage!
    expect(activities[0]).toMatchObject({
      agentId: "bot-1",
      state: "idle",
      mainState: "idle",
      clones: [],
      contextUsage: null,
    });

    // If state moves while usageWindow is in flight, the stale pre-await snapshot is dropped cleanly.
    const g2 = gateNextUsageWindow(telemetry);
    const movedPromise = telemetry.resyncActivities();
    await g2.waitEntered();
    parentState = "running";
    g2.release();
    g2.spy.mockRestore();
    expect(await movedPromise).toEqual([]);

    // resyncActivities alone MUST NOT mark reported sets (e.g. if socket closed before sendFrame).
    const freshSnap = [
      makeCloneSnapshot("Bot#0001#5555", {
        purpose: "Fresh",
        status: "idle",
        createdAt: "2026-12-28T00:01:00.000Z",
      }),
    ];
    snapshots = freshSnap;
    telemetry.recordContextUsage({ agentId: "bot-1", used: 10_000 });
    // Clear via notify: false so reported sets start empty, then resync without calling markActivityReported.
    telemetry.clearContextUsage("bot-1", { notify: false });
    const unsent = await telemetry.resyncActivities();
    expect(unsent[0]).toMatchObject({ agentId: "bot-1", clones: freshSnap, contextUsage: null });

    // Without markActivityReported, dropping the clone does not emit clones: [] on routine activity
    // until markActivityReported confirms transmission.
    telemetry.markActivityReported(unsent[0]!);
    snapshots = [];
    sent.length = 0;
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });
    await Promise.resolve();
    expect(sent.at(-1)).toMatchObject({ agentId: "bot-1", clones: [] });
  });

  it("fails open on DailyTokenUsageStore read errors without dropping idle or resyncActivities", async () => {
    const dir = makeTempDir("daemon-telemetry-corrupt-");
    // Place a directory where the JSON file lives so real fs.readFile throws EISDIR.
    mkdirSync(join(dir, ".telemetry", "daily-token-usage.json"), { recursive: true });
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-corrupt-daily-usage",
      getManager: () => makeClaudeManager({
        agentActivity: (id) => (id === "bot-2" ? "running" : "idle"),
        liveAgentActivities: () => [
          { agentId: "bot-1", state: "idle" },
          { agentId: "bot-2", state: "running" },
        ],
      }),
      getChannel: makeRecordingChannel(sent),
    });

    // 1. Real unreadable daily-token-usage.json: idle transition still emits without dailyUsage.
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "idle" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ agentId: "bot-1", state: "idle", mainState: "idle" });
    expect(sent[0]?.dailyUsage).toBeUndefined();

    // 2. Real unreadable store + explicit rejection: resyncActivities() still returns all live bots.
    const resyncedReal = await telemetry.resyncActivities();
    expect(resyncedReal.map((a) => [a.agentId, a.state])).toEqual([
      ["bot-1", "idle"],
      ["bot-2", "running"],
    ]);
    expect(resyncedReal.every((a) => a.dailyUsage === undefined)).toBe(true);

    vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockRejectedValue(new Error("EACCES: corrupt"));
    vi.spyOn(telemetry.dailyTokenUsage, "trackedBotIds").mockRejectedValue(new Error("EACCES: corrupt"));
    const resyncedSpy = await telemetry.resyncActivities();
    expect(resyncedSpy.map((a) => [a.agentId, a.state])).toEqual([
      ["bot-1", "idle"],
      ["bot-2", "running"],
    ]);
    expect(resyncedSpy.every((a) => a.dailyUsage === undefined)).toBe(true);
    await telemetry.sealAndDrain();
  });

  it("resyncActivities includes idle bots with unreported clone or contextUsage clears after disconnect", async () => {
    const dir = makeTempDir("daemon-telemetry-resync-clears-");
    let connected = true;
    let snapshots: CloneSnapshot[] = [
      makeCloneSnapshot("Bot#0001#2001", {
        workingSince: "2026-12-28T00:01:00.000Z",
        model: "gpt-5.4",
      }),
    ];
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-resync-dirty-clears",
      getManager: () => makeClaudeManager(),
      getLocalClones: () => makeLocalClones({
        listCloneSnapshots: (id) => (id === "bot-clones" ? snapshots : []),
      }),
      getChannel: makeRecordingChannel(sent, {
        status: () => (connected ? "open" : "closed"),
        onReport: () => connected,
      }),
    });

    // 1. Online: report clones for bot-clones and contextUsage for bot-ctx.
    telemetry.reportClonesSnapshot("bot-clones");
    telemetry.recordContextUsage({ agentId: "bot-ctx", used: 5_000, limit: 100_000 });
    await vi.waitFor(() => expect(sent).toHaveLength(2));

    // 2. Half-open disconnect: clone deleted and context cleared while sendFrame returns false.
    connected = false;
    snapshots = [];
    telemetry.reportClonesSnapshot("bot-clones");
    telemetry.clearContextUsage("bot-ctx");
    await Promise.resolve();

    // 3. Reconnect: resyncActivities MUST explicitly emit empty clones and null contextUsage.
    const resynced = await telemetry.resyncActivities();
    expect(resynced).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ agentId: "bot-clones", state: "idle", mainState: "idle", clones: [] }),
        expect.objectContaining({ agentId: "bot-ctx", state: "idle", mainState: "idle", contextUsage: null }),
      ]),
    );

    // 4. Once sent and marked reported, dirty sets clear and subsequent resync is empty.
    for (const activity of resynced) telemetry.markActivityReported(activity);
    expect(await telemetry.resyncActivities()).toEqual([]);
    await telemetry.sealAndDrain();
  });

  it(
    "clearAgent stops activityReassert, clears reportedClonesAgents/activeRuntimeTracker, and fences stale reports",
    async () => {
    vi.useFakeTimers();
    try {
      const dir = makeTempDir("daemon-telemetry-clear-agent-");
      let working = true;
      const sent: HostAgentActivity[] = [];
      const snap = makeCloneSnapshot("Bot#0001#2002", {
        workingSince: "2026-12-28T00:01:00.000Z",
        model: "claude-opus-4-6",
      });
      const { telemetry } = makeTelemetry({
        workingDirectoryBase: dir,
        header: "test-clear-agent",
        activityReassertMs: 50,
        getManager: () => makeClaudeManager(),
        getLocalClones: () => makeLocalClones({
          workingCloneAgentIds: () => (working ? ["bot-rm"] : []),
          hasWorkingClones: (id) => working && id === "bot-rm",
          activeBackendId: () => "claude",
          listCloneSnapshots: (id) => (working && id === "bot-rm" ? [snap] : []),
        }),
        getChannel: makeRecordingChannel(sent),
      });

      await telemetry.activeRuntimeTracker.observeActivity(
        "bot-rm",
        "running",
        { backendId: "claude", model: "claude-opus-4-6" },
        "clone:bot-rm:Bot#0001#2002",
      );
      telemetry.recordContextUsage({ agentId: "bot-rm", used: 4_000, limit: 100_000 });
      telemetry.reportClonesSnapshot("bot-rm");
      telemetry.startActivityReassert("bot-rm");
      // Immediately remove agent while the reportClonesSnapshot microtask is still pending.
      working = false;
      telemetry.clearAgent("bot-rm");
      expect(telemetry.activeRuntimeTracker.isRunning("bot-rm")).toBe(false);

      const sentAtClear = sent.length;
      await vi.advanceTimersByTimeAsync(200);
      expect(sent.length).toBe(sentAtClear);
      expect(await telemetry.resyncActivities()).toEqual([]);

      // Re-adding the same bot after clearAgent gets a fresh uncancelled guard and reports cleanly.
      working = true;
      telemetry.reportClonesSnapshot("bot-rm");
      await Promise.resolve();
      expect(sent.length).toBe(sentAtClear + 1);
      await telemetry.sealAndDrain();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resyncActivities filters removed trackedBotIds via deps.hasBot after clearAgent flushes activeMs", async () => {
    const dir = makeTempDir("daemon-telemetry-hasbot-resync-");
    const activeBots = new Set(["bot-rm", "bot-keep"]);
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-hasbot-resync",
      hasBot: (agentId) => activeBots.has(agentId),
      getManager: () => makeClaudeManager(),
    });

    await recordDuration(telemetry, "bot-rm", 5_000, "claude", "claude-opus-4-6");
    await recordDuration(telemetry, "bot-keep", 5_000, "claude", "claude-opus-4-6");
    activeBots.delete("bot-rm");
    telemetry.clearAgent("bot-rm");

    const resynced = await telemetry.resyncActivities();
    expect(resynced.map((a) => a.agentId)).toEqual(["bot-keep"]);
    await telemetry.sealAndDrain();
  });

  it(
    "drops bot removed mid-await in resyncActivities, suppresses idle quota when !hasBot, and isolates queuedUsageSync",
    async () => {
    const dir = makeTempDir("daemon-telemetry-r2-races-");
    const activeBots = new Set(["bot-race", "bot-keep"]);
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-r2-races",
      hasBot: (agentId) => activeBots.has(agentId),
      getManager: () => makeClaudeManager({
        liveAgentActivities: () => [
          { agentId: "bot-race", state: "idle" },
          { agentId: "bot-keep", state: "idle" },
        ],
      }),
      getChannel: makeRecordingChannel(sent),
    });

    // 1. resyncActivities post-await removal: bot-race is active when resync starts, removed while usageWindow awaits.
    const gResync = gateNextUsageWindow(telemetry, "bot-race");
    const resyncPromise = telemetry.resyncActivities();
    await Promise.resolve();
    activeBots.delete("bot-race");
    telemetry.clearAgent("bot-race");
    gResync.release();
    const resynced = await resyncPromise;
    expect(resynced.map((a) => a.agentId)).toEqual(["bot-keep"]);
    gResync.spy.mockRestore();

    // 2. reportTelemetryForIdleAgent (via handleProviderQuota) skips removed bot when hasBot === false.
    const sentBeforeQuota = sent.length;
    telemetry.handleProviderQuota({
      agentId: "bot-race",
      backendId: "claude",
      quota: AVAILABLE_QUOTA,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(sentBeforeQuota);

    // 3. Remove/re-add queuedUsageSync isolation: stale cancelled syncDailyUsage does not suppress re-added bot's sync.
    const gSync = gateNextUsageWindow(telemetry, "bot-race");
    activeBots.add("bot-race");
    await telemetry.dailyTokenUsage.record(
      "bot-race",
      { input: 10, output: 5, cache: 0 },
      undefined,
      { backendId: "claude", model: "claude-opus-4-6" },
    );
    telemetry.syncDailyUsage("bot-race");
    telemetry.syncDailyUsage("bot-race");
    telemetry.clearAgent("bot-race");
    // Re-add immediately while first cancelled sync is still awaiting usageWindow.
    telemetry.syncDailyUsage("bot-race");
    gSync.release();
    await vi.waitFor(() => {
      expect(sent.some((p) => p.agentId === "bot-race" && p.dailyUsage !== undefined)).toBe(true);
    });
    gSync.spy.mockRestore();

    // 4. recordTokenUsage resolving after bot:removed + clearAgent emits 0 phantom agent_activity frames.
    const origRecord = telemetry.dailyTokenUsage.record.bind(telemetry.dailyTokenUsage);
    const recordGate = makeGate();
    const recordSpy = vi.spyOn(telemetry.dailyTokenUsage, "record").mockImplementation(async (...args) => {
      await recordGate.promise;
      return origRecord(...args);
    });
    const sentBeforeLateRecord = sent.length;
    telemetry.recordTokenUsage({
      agentId: "bot-race",
      backendId: "claude",
      usage: { input: 20, output: 10, cache: 0 },
    });
    activeBots.delete("bot-race");
    telemetry.clearAgent("bot-race");
    recordGate.release();
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.length).toBe(sentBeforeLateRecord);
    recordSpy.mockRestore();
    await telemetry.sealAndDrain();
  });

  it("A2-P2-2: activeMainAgentIds and activeAgentIds exclude removed bots", async () => {
    const dir = makeTempDir("daemon-telemetry-active-filter-");
    const activeBots = new Set(["bot-main-live", "bot-clone-live"]);
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-active-filter",
      hasBot: (agentId) => activeBots.has(agentId),
      getManager: () => makeClaudeManager({
        agentActivity: () => "running",
        liveAgentActivities: () => [
          { agentId: "bot-main-live", state: "running" },
          { agentId: "bot-main-removed", state: "starting" },
        ],
      }),
      getLocalClones: () => makeLocalClones({
        workingCloneAgentIds: () => ["bot-clone-live", "bot-clone-removed"],
        hasWorkingClones: () => true,
        activeBackendId: () => "claude",
      }),
    });

    expect(telemetry.activeMainAgentIds()).toEqual(["bot-main-live"]);
    expect(telemetry.activeAgentIds()).toEqual(["bot-main-live", "bot-clone-live"]);
    await telemetry.sealAndDrain();
  });

  it("enforces single-flight quota polling and tracks dynamic runtime health on periodic 5m ticks", async () => {
    vi.useFakeTimers();
    const dir = makeTempDir("daemon-telemetry-reconciler-");
    let healthyRuntimes: string[] = [];
    const gates: Array<() => void> = [];
    const calls: string[] = [];
    const reader = vi.fn(async (backend: BuiltinBackendId) => {
      calls.push(backend);
      await new Promise<void>((resolve) => { gates.push(resolve); });
      return AVAILABLE_QUOTA;
    });
    const sendReady = vi.fn();
    const telemetry = createDaemonTelemetry({
      opts: { providerQuotaReader: reader, runtimeReport: [] },
      workingDirectoryBase: dir,
      listHealthyRuntimes: () => healthyRuntimes,
      log: createLogger({ header: "test-quota-reconciler" }),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => ({ sendReady }) as never,
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) }) as never,
    });

    try {
      // Timer starts with 0 healthy runtimes; claude self-heals later and gets polled on next 5m tick.
      telemetry.startQuotaRefreshTimer();
      healthyRuntimes = ["claude"];
      await vi.advanceTimersByTimeAsync(300_000);
      telemetry.refreshMachineQuota("claude");
      telemetry.refreshMachineQuota("claude");
      expect(calls).toEqual(["claude"]);
      expect(gates).toHaveLength(1);

      // Account switch while poll is in flight triggers 1 dirty follow-up poll once flight #1 finishes.
      telemetry.applyAccountSwitchedQuota("claude", null);
      gates[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(["claude", "claude"]);
      gates[1]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalled();

      // When claude becomes unhealthy, subsequent 5m ticks stop polling it!
      healthyRuntimes = [];
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls).toEqual(["claude", "claude"]);
    } finally {
      telemetry.stopQuotaRefreshTimer();
      await telemetry.sealAndDrain();
      vi.useRealTimers();
    }
  });

  it("skips redundant ready quota resends when unchanged and not near expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2027, 0, 2, 10, 0, 0));
    const dir = makeTempDir("daemon-telemetry-quota-dedupe-");
    let currentQuota: ProviderQuotaObservation = {
      ...AVAILABLE_QUOTA,
      freshForSeconds: 300,
    };
    const sendReady = vi.fn();
    const telemetry = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async () => currentQuota,
        runtimeReport: [{ id: "claude", status: "healthy" }],
      },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-quota-dedupe" }),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => ({ status: "open", sendReady }) as never,
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) }) as never,
    });
    try {
      // Initial poll sends ready once.
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(1);

      // 60s later with only ticking freshForSeconds -> skipped!
      vi.advanceTimersByTime(60_000);
      currentQuota = { ...AVAILABLE_QUOTA, freshForSeconds: 240 };
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(1);

      // Semantic change (usedPercent 20 -> 45) -> resends immediately!
      vi.advanceTimersByTime(10_000);
      currentQuota = {
        ...AVAILABLE_QUOTA,
        freshForSeconds: 300,
        limits: [{ ...AVAILABLE_QUOTA.limits[0]!, usedPercent: 45 }],
      };
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(2);

      // Crossing near-expiry (300 * 600 = 180_000ms) -> resends even if unchanged!
      vi.advanceTimersByTime(180_000);
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(3);

      // P0-1 regression: t=0 (300s) -> t=250 (50s) -> t=300 (300s) MUST resend the fresh t=300 poll!
      vi.advanceTimersByTime(250_000);
      currentQuota = { ...currentQuota, freshForSeconds: 50 };
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(4);

      vi.advanceTimersByTime(50_000);
      currentQuota = { ...currentQuota, freshForSeconds: 300 };
      telemetry.refreshMachineQuota("claude");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendReady).toHaveBeenCalledTimes(5);
    } finally {
      await telemetry.sealAndDrain();
      vi.useRealTimers();
    }
  });

  it("coalesces working daily_token_usage syncs, flushes on idle/shutdown, and sends dirty days", async () => {
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.setSystemTime(Date.UTC(2027, 0, 5, 10, 0, 0));
    const dir = makeTempDir("daemon-telemetry-dirty-days-");
    let state: "idle" | "running" = "running";
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-dirty-days",
      getManager: () => makeClaudeManager({
        agentActivity: () => state,
        liveAgentActivities: () => [{ agentId: "bot-1", state }],
      }),
      getChannel: makeRecordingChannel(sent),
    });
    try {
      // Seed 3 historical days (Jan 2, Jan 3, Jan 4) + today (Jan 5) via store.
      for (const dayMs of [
        Date.UTC(2027, 0, 2, 12, 0, 0),
        Date.UTC(2027, 0, 3, 12, 0, 0),
        Date.UTC(2027, 0, 4, 12, 0, 0),
        Date.UTC(2027, 0, 5, 9, 0, 0),
      ]) {
        await telemetry.dailyTokenUsage.recordActiveDuration(
          "bot-1",
          dayMs,
          dayMs + 10_000,
          { backendId: "claude", model: "claude-opus-4-6" },
        );
      }

      // 1. Initial resyncActivities sends full multi-day window; markActivityReported latches baseline.
      const resynced = await telemetry.resyncActivities();
      const first = resynced.find((a) => a.agentId === "bot-1")!;
      expect(first.dailyUsage?.map((s) => s.day)).toEqual([
        "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05",
      ]);
      telemetry.markActivityReported(first);

      // 2. While running, repeated recordTokenUsage calls coalesce to 45s and send ONLY [today].
      const waitRealIo = async (check: () => Promise<boolean> | boolean) => {
        for (let i = 0; i < 200; i++) {
          if (await check()) return;
          await new Promise<void>((resolve) => { realSetTimeout(resolve, 5); });
        }
      };
      telemetry.recordTokenUsage({
        agentId: "bot-1",
        backendId: "claude",
        usage: { input: 100, output: 20, cache: 0 },
      });
      telemetry.recordTokenUsage({
        agentId: "bot-1",
        backendId: "claude",
        usage: { input: 50, output: 10, cache: 0 },
      });
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.snapshots.find((s) => s.day === "2027-01-05")?.metrics.input === 150;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sent).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(35_000);
      await waitRealIo(() => sent.length >= 1);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.dailyUsage?.map((s) => s.day)).toEqual(["2027-01-05"]);

      // 3. Transitioning to idle before 45s flushes immediately.
      sent.length = 0;
      telemetry.recordTokenUsage({
        agentId: "bot-1",
        backendId: "claude",
        usage: { input: 30, output: 5, cache: 0 },
      });
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.snapshots.find((s) => s.day === "2027-01-05")?.metrics.input === 180;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toHaveLength(0);
      state = "idle";
      telemetry.reportAgentActivity({ agentId: "bot-1", state: "idle" });
      await waitRealIo(() => sent.length >= 1);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.state).toBe("idle");
      expect(sent[0]?.dailyUsage?.map((s) => s.day)).toEqual(["2027-01-05"]);

      // 4. Crossing midnight sends [yesterday, today]; subsequent same-day sync sends only [newToday].
      sent.length = 0;
      vi.setSystemTime(Date.UTC(2027, 0, 6, 0, 5, 0));
      await telemetry.dailyTokenUsage.recordActiveDuration(
        "bot-1",
        Date.UTC(2027, 0, 6, 0, 1, 0),
        Date.UTC(2027, 0, 6, 0, 2, 0),
        { backendId: "claude", model: "claude-opus-4-6" },
      );
      telemetry.syncDailyUsage("bot-1");
      await waitRealIo(() => sent.length >= 1);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.dailyUsage?.map((s) => s.day)).toEqual(["2027-01-05", "2027-01-06"]);

      // P1-5: >8 distinct historical dirty days are all preserved (no cap-of-8 loss), and
      // activeRuntimeTracker cross-midnight segments mark yesterday dirty even when lastSyncedDay is already today.
      sent.length = 0;
      vi.setSystemTime(new Date(2027, 0, 17, 23, 59, 55));
      await telemetry.activeRuntimeTracker.observeActivity("bot-1", "running");
      vi.advanceTimersByTime(10_000);
      const resynced2 = await telemetry.resyncActivities();
      telemetry.markActivityReported(resynced2.find((a) => a.agentId === "bot-1")!);
      state = "running";
      for (let d = 1; d <= 10; d++) {
        telemetry.recordTurnEndReason("bot-1", "completed_no_usage", new Date(2027, 0, d, 12, 0, 0).getTime());
      }
      await telemetry.activeRuntimeTracker.observeActivity("bot-1", "idle");
      await telemetry.activeRuntimeTracker.observeActivity("bot-1", "running");
      vi.advanceTimersByTime(5_000);
      await telemetry.activeRuntimeTracker.flushAll();
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return (win?.turnEnds?.length ?? 0) >= 10
          && Boolean(win?.snapshots.find((s) => s.day === "2027-01-17"))
          && Boolean(win?.snapshots.find((s) => s.day === "2027-01-18"));
      });
      telemetry.syncDailyUsage("bot-1");
      await waitRealIo(() => sent.length >= 1);
      const sentTurnDays = sent[0]?.dailyTurnEnds?.map((t) => t.day) ?? [];
      for (let d = 1; d <= 10; d++) {
        expect(sentTurnDays).toContain(`2027-01-${String(d).padStart(2, "0")}`);
      }
      expect(sent[0]?.dailyUsage?.map((s) => s.day)).toEqual(
        expect.arrayContaining(["2027-01-17", "2027-01-18"]),
      );

      // P1-6: sealAndDrain cancels coalesced working timers cleanly and persists to disk for restart resync.
      sent.length = 0;
      state = "running";
      telemetry.recordTokenUsage({
        agentId: "bot-1",
        backendId: "claude",
        usage: { input: 77, output: 11, cache: 0 },
      });
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.snapshots.find((s) => s.day === "2027-01-18")?.metrics.input === 77;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toHaveLength(0);
      await telemetry.sealAndDrain();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toHaveLength(0);

      // Fresh daemon telemetry controller after restart recovers persisted usage losslessly via resyncActivities.
      const restarted = makeTelemetry({
        workingDirectoryBase: dir,
        header: "test-dirty-days-restart",
        getManager: () => makeClaudeManager({
          agentActivity: () => "idle",
          liveAgentActivities: () => [{ agentId: "bot-1", state: "idle" }],
        }),
        getChannel: makeRecordingChannel(sent),
      });
      const recovered = await restarted.telemetry.resyncActivities();
      expect(
        recovered.find((a) => a.agentId === "bot-1")?.dailyUsage?.find((s) => s.day === "2027-01-18")?.metrics.input,
      ).toBe(77);
      await restarted.telemetry.sealAndDrain();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves concurrent dirty-day V2 writes during in-flight V1 send and ignores removed bots", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const waitRealIo = async (check: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await new Promise<void>((resolve) => { realSetTimeout(resolve, 5); });
      }
    };
    vi.useFakeTimers({
      toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.setSystemTime(new Date(2027, 0, 20, 12, 0, 0));
    const dir = makeTempDir("daemon-telemetry-dirty-seq-");
    let removed = false;
    let v1Suspended = false;
    let releaseV1Send: (() => void) | null = null;
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-dirty-seq",
      hasBot: (id) => !(removed && id === "bot-1"),
      getManager: () => makeClaudeManager({
        agentActivity: () => "running",
        liveAgentActivities: () => (removed ? [] : [{ agentId: "bot-1", state: "running" }]),
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: (payload: HostAgentActivity) => {
          sent.push(payload);
          if (!v1Suspended) {
            v1Suspended = true;
            return new Promise<boolean>((resolve) => {
              releaseV1Send = () => resolve(true);
            });
          }
          return true;
        },
      }) as never,
    });
    try {
      const jan5Ms = new Date(2027, 0, 5, 12, 0, 0).getTime();
      await telemetry.dailyTokenUsage.recordActiveDuration(
        "bot-1",
        new Date(2027, 0, 20, 10, 0, 0).getTime(),
        new Date(2027, 0, 20, 10, 1, 0).getTime(),
        { backendId: "claude", model: "claude-opus-4-6" },
      );
      const baseline = await telemetry.resyncActivities();
      telemetry.markActivityReported(baseline.find((a) => a.agentId === "bot-1")!);

      // P1-2: V1 on historical day Jan 5 begins sending; V2 on Jan 5 settles before V1 confirms.
      telemetry.recordTurnEndReason("bot-1", "completed_no_usage", jan5Ms);
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.turnEnds?.find((t) => t.day === "2027-01-05")?.reasons.completed_no_usage === 1;
      });
      telemetry.syncDailyUsage("bot-1");
      await waitRealIo(() => releaseV1Send !== null);
      expect(sent[0]?.dailyTurnEnds?.find((t) => t.day === "2027-01-05")?.reasons).toEqual({
        completed_no_usage: 1,
      });

      telemetry.recordTurnEndReason("bot-1", "errored", jan5Ms);
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.turnEnds?.find((t) => t.day === "2027-01-05")?.reasons.errored === 1;
      });
      releaseV1Send!();
      await Promise.resolve();
      await Promise.resolve();

      telemetry.syncDailyUsage("bot-1");
      await waitRealIo(() => sent.length >= 2);
      expect(sent[1]?.dailyTurnEnds?.find((t) => t.day === "2027-01-05")?.reasons).toEqual({
        completed_no_usage: 1,
        errored: 1,
      });

      // P2-3: in-flight write resolving after bot removal must not re-insert removed bot into dirtyDaysByAgent.
      const jan6Ms = new Date(2027, 0, 6, 12, 0, 0).getTime();
      telemetry.recordTurnEndReason("bot-1", "interrupted", jan6Ms);
      removed = true;
      telemetry.clearAgent("bot-1");
      await waitRealIo(async () => {
        const win = await telemetry.dailyTokenUsage.usageWindow("bot-1");
        return win?.turnEnds?.find((t) => t.day === "2027-01-06")?.reasons.interrupted === 1;
      });
      telemetry.markActivityReported({ agentId: "bot-1", state: "running", usageDay: "2027-01-20" });
      removed = false;
      sent.length = 0;
      telemetry.syncDailyUsage("bot-1");
      await waitRealIo(() => sent.length >= 1);
      expect(sent[0]?.dailyTurnEnds?.map((t) => t.day) ?? []).not.toContain("2027-01-06");

      // Turn-end ordering: recordTurnEndReason called right before reportAgentActivity("idle")
      // must NOT emit a duplicate second idle activity frame after disk persistence settles.
      sent.length = 0;
      telemetry.recordTurnEndReason("bot-1", "completed_no_usage");
      telemetry.reportAgentActivity({ agentId: "bot-1", state: "idle", mainState: "idle" });
      await waitRealIo(() => sent.length >= 1);
      await new Promise<void>((resolve) => { realSetTimeout(resolve, 40); });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.state).toBe("idle");
      expect(sent[0]?.dailyTurnEnds?.find((t) => t.day === "2027-01-20")?.reasons.completed_no_usage).toBe(1);
    } finally {
      await telemetry.sealAndDrain();
      vi.useRealTimers();
    }
  });
});
