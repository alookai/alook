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
  agentBackendId: (agentId: string) => BuiltinBackendId | null;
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
    getManager: () => ({
      agentActivity: (agentId: string) => (agentId === "bot-1" ? parentState : null),
      agentBackendId: (agentId: string) => (agentId === "bot-1" ? "codex-cli" : null),
      agentCurrentModel: (agentId: string) => (agentId === "bot-1" ? "gpt-5.4" : null),
      modelReportFor: () => undefined,
      liveAgentActivities: () => (parentState ? [{ agentId: "bot-1", state: parentState }] : []),
    }),
    getLocalClones: () => ({
      hasWorkingClones: (agentId: string) => agentId === "bot-1" && hasWorkingClones,
      workingCloneAgentIds: () => (hasWorkingClones ? ["bot-1"] : []),
      activeBackendId: () => null,
      activeModel: () => null,
    }),
    getChannel: () => ({
      reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
        if (options?.reportAgentActivityImpl) {
          await options.reportAgentActivityImpl(payload);
        }
        sent.push(payload);
      }),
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
    const now = Date.now();
    await h.telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-1",
      now - 45_000,
      now,
      { backendId: "codex-cli", model: "gpt-5.4" },
    );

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
    const now = Date.now();
    await h.telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-1",
      now - 90_000,
      now,
      { backendId: "claude", model: "claude-opus-4-6" },
    );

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
    const now = Date.now();
    await first.telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-persisted",
      now - 120_000,
      now,
      { backendId: "cursor", model: null },
    );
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
    const now = Date.now();
    await h.telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-1",
      now - 30_000,
      now,
      { backendId: "codex-cli", model: "gpt-5.4" },
    );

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
    await h2.telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-1",
      now - 60_000,
      now,
      { backendId: "codex-cli", model: "gpt-5.4" },
    );
    h2.telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(failOnce).toBe(false));
    await new Promise((r) => setTimeout(r, 10));
    h2.telemetry.syncDailyUsage("bot-1");
    await vi.waitFor(() => expect(h2.sent).toHaveLength(1));
    expect(h2.sent[0]?.dailyUsage?.at(-1)?.metrics.activeMs).toBe(60_000);
  });

  it("includes sorted clone snapshots on activity reports, resyncs, and clears with empty array when last clone is removed", async () => {
    let snapshots: NonNullable<HostAgentActivity["clones"]> = [
      {
        handle: "Bot#0001#2001",
        purpose: "Working task",
        status: "working",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: "2026-12-13T10:01:00.000Z",
        model: "gpt-5.4",
      },
      {
        handle: "Bot#0001#2002",
        purpose: "Idle task",
        status: "idle",
        createdAt: "2026-12-13T09:55:00.000Z",
        workingSince: null,
        model: null,
      },
    ];
    const sent: HostAgentActivity[] = [];
    const codexManager = {
      agentActivity: () => "idle",
      agentBackendId: () => "codex-cli",
      agentCurrentModel: () => "gpt-5.4",
      modelReportFor: () => undefined,
      liveAgentActivities: () => [],
    };
    const { telemetry } = makeTelemetry({
      header: "test-telemetry-clones",
      getManager: () => codexManager,
      getLocalClones: () => ({
        hasWorkingClones: (id: string) => id === "bot-1" && snapshots.some((c) => c.status === "working"),
        workingCloneAgentIds: () => (snapshots.some((c) => c.status === "working") ? ["bot-1"] : []),
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id: string) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: () => ({
        reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
          sent.push(payload);
        }),
      }),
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
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => [],
        listCloneSnapshots: () => [],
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
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      }),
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
    await telemetry.dailyTokenUsage.recordActiveDuration("bot-1", Date.now() - 5_000, Date.now(), {
      backendId: "claude",
      model: "claude-opus-4-6",
    });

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
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      }),
    });

    await telemetry.dailyTokenUsage.recordActiveDuration("bot-1", Date.now() - 8_000, Date.now(), {
      backendId: "claude",
      model: "claude-opus-4-6",
    });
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
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [],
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
    const cloneSnap = {
      handle: "Bot#0001#9001",
      purpose: "Background task",
      status: "working" as const,
      createdAt: "2026-12-26T00:00:00.000Z",
      workingSince: "2026-12-26T00:00:01.000Z",
    };
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-main-state",
      getManager: () => ({
        agentActivity: () => parentState,
        agentBackendId: () => "claude",
        agentCurrentModel: () => "claude-opus-4-6",
        modelReportFor: () => undefined,
        liveAgentActivities: () => [{ agentId: "bot-1", state: parentState }],
      }),
      getLocalClones: () => ({
        hasWorkingClones: () => true,
        workingCloneAgentIds: () => ["bot-1"],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [cloneSnap],
        activeBackendId: () => "claude",
        activeModel: () => "claude-opus-4-6",
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      }),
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
        getManager: () => ({
          agentActivity: (id: string) => (id === "bot-1" ? "running" : "idle"),
          agentBackendId: () => "codex",
          agentCurrentModel: () => "gpt-5.4",
          modelReportFor: () => undefined,
          liveAgentActivities: () => [{ agentId: "bot-1", state: "running" }],
        }),
        getChannel: () => ({
          status: "open",
          reportAgentActivity: async (payload: HostAgentActivity) => {
            if (failNextSend) {
              failNextSend = false;
              throw new Error("transient_ws_drop");
            }
            sent.push(payload);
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
    let snapshots = [{
      handle: "Bot#0001#1111",
      purpose: "Task",
      status: "working" as const,
      createdAt: "2026-12-27T00:00:00.000Z",
    }];

    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-send-false",
      getManager: () => makeClaudeManager({
        agentActivity: () => "running",
        liveAgentActivities: () => [{ agentId: "bot-1", state: "running" }],
      }),
      getLocalClones: () => ({
        hasWorkingClones: () => snapshots.length > 0,
        workingCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id: string) => (id === "bot-1" ? snapshots : []),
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
    let snapshots = [{
      handle: "Bot#0001#4444",
      purpose: "Active sidechat",
      status: "idle" as const,
      createdAt: "2026-12-28T00:00:00.000Z",
    }];

    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-resync-race",
      getManager: () => makeClaudeManager({
        agentActivity: () => parentState,
        liveAgentActivities: () => [{ agentId: "bot-1", state: parentState }],
      }),
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id: string) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "claude",
        activeModel: () => "claude-opus-4-6",
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
          sent.push(payload);
          return true;
        }),
      }),
    });

    telemetry.recordContextUsage({ agentId: "bot-1", used: 42_000, limit: 200_000 });
    await Promise.resolve();
    sent.length = 0;

    // Hold usageWindow open to simulate async I/O during resyncActivities().
    let releaseUsage!: () => void;
    const origUsageWindow = telemetry.dailyTokenUsage.usageWindow.bind(telemetry.dailyTokenUsage);
    vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockImplementationOnce(async (botId) => {
      await new Promise<void>((resolve) => { releaseUsage = resolve; });
      return origUsageWindow(botId);
    });

    const resyncPromise = telemetry.resyncActivities();
    await vi.waitFor(() => expect(releaseUsage).toBeTypeOf("function"));

    // Concurrently delete the clone and clear contextUsage while usageWindow is in flight (state stays idle).
    snapshots = [];
    telemetry.clearContextUsage("bot-1", { notify: false });
    releaseUsage();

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
    let releaseUsage2!: () => void;
    vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockImplementationOnce(async (botId) => {
      await new Promise<void>((resolve) => { releaseUsage2 = resolve; });
      return origUsageWindow(botId);
    });
    const movedPromise = telemetry.resyncActivities();
    await vi.waitFor(() => expect(releaseUsage2).toBeTypeOf("function"));
    parentState = "running";
    releaseUsage2();
    expect(await movedPromise).toEqual([]);

    // resyncActivities alone MUST NOT mark reported sets (e.g. if socket closed before sendFrame).
    const freshSnap = [{
      handle: "Bot#0001#5555",
      purpose: "Fresh",
      status: "idle" as const,
      createdAt: "2026-12-28T00:01:00.000Z",
    }];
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
      getChannel: () => ({
        status: "open",
        reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
          sent.push(payload);
          return true;
        }),
      }),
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
    let snapshots: NonNullable<HostAgentActivity["clones"]> = [
      {
        handle: "Bot#0001#2001",
        purpose: "Task",
        status: "working",
        createdAt: "2026-12-28T00:00:00.000Z",
        workingSince: "2026-12-28T00:01:00.000Z",
        model: "gpt-5.4",
      },
    ];
    const sent: HostAgentActivity[] = [];
    const { telemetry } = makeTelemetry({
      workingDirectoryBase: dir,
      header: "test-resync-dirty-clears",
      getManager: () => makeClaudeManager({
        agentActivity: () => "idle",
        liveAgentActivities: () => [],
      }),
      getLocalClones: () => ({
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => [],
        hasWorkingClones: () => false,
        activeBackendId: () => null,
        listCloneSnapshots: (id: string) => (id === "bot-clones" ? snapshots : []),
      }),
      getChannel: () => ({
        status: connected ? "open" : "closed",
        reportAgentActivity: vi.fn((payload: HostAgentActivity) => {
          if (!connected) return false;
          sent.push(payload);
          return true;
        }),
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
      const { telemetry } = makeTelemetry({
        workingDirectoryBase: dir,
        header: "test-clear-agent",
        activityReassertMs: 50,
        getManager: () => makeClaudeManager({
          agentActivity: () => "idle",
          liveAgentActivities: () => [],
        }),
        getLocalClones: () => ({
          workingCloneAgentIds: () => (working ? ["bot-rm"] : []),
          loadedCloneAgentIds: () => [],
          hasWorkingClones: (id: string) => working && id === "bot-rm",
          activeBackendId: () => "claude",
          listCloneSnapshots: (id: string) =>
            working && id === "bot-rm"
              ? [{
                  handle: "Bot#0001#2002",
                  purpose: "Task",
                  status: "working",
                  createdAt: "2026-12-28T00:00:00.000Z",
                  workingSince: "2026-12-28T00:01:00.000Z",
                  model: "claude-opus-4-6",
                }]
              : [],
        }),
        getChannel: () => ({
          status: "open",
          reportAgentActivity: vi.fn((payload: HostAgentActivity) => {
            sent.push(payload);
            return true;
          }),
        }),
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
      getManager: () => makeClaudeManager({
        agentActivity: () => "idle",
        liveAgentActivities: () => [],
      }),
    });

    const now = Date.now();
    await telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-rm",
      now - 5_000,
      now,
      { backendId: "claude", model: "claude-opus-4-6" },
    );
    await telemetry.dailyTokenUsage.recordActiveDuration(
      "bot-keep",
      now - 5_000,
      now,
      { backendId: "claude", model: "claude-opus-4-6" },
    );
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
        agentActivity: () => "idle",
        liveAgentActivities: () => [
          { agentId: "bot-race", state: "idle" },
          { agentId: "bot-keep", state: "idle" },
        ],
      }),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: vi.fn((payload: HostAgentActivity) => {
          sent.push(payload);
          return true;
        }),
      }),
    });

    // 1. resyncActivities post-await removal: bot-race is active when resync starts, removed while usageWindow awaits.
    const origUsageWindow = telemetry.dailyTokenUsage.usageWindow.bind(telemetry.dailyTokenUsage);
    let releaseUsage!: () => void;
    const usageGate = new Promise<void>((resolve) => {
      releaseUsage = resolve;
    });
    const usageSpy = vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockImplementation(async (botId) => {
      if (botId === "bot-race") await usageGate;
      return origUsageWindow(botId);
    });
    const resyncPromise = telemetry.resyncActivities();
    await Promise.resolve();
    activeBots.delete("bot-race");
    telemetry.clearAgent("bot-race");
    releaseUsage();
    const resynced = await resyncPromise;
    expect(resynced.map((a) => a.agentId)).toEqual(["bot-keep"]);
    usageSpy.mockRestore();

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
    let releaseFirstSync!: () => void;
    const firstSyncGate = new Promise<void>((resolve) => {
      releaseFirstSync = resolve;
    });
    let blockedOnce = false;
    const syncSpy = vi.spyOn(telemetry.dailyTokenUsage, "usageWindow").mockImplementation(async (botId) => {
      if (botId === "bot-race" && !blockedOnce) {
        blockedOnce = true;
        await firstSyncGate;
      }
      return origUsageWindow(botId);
    });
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
    releaseFirstSync();
    await vi.waitFor(() => {
      expect(sent.some((p) => p.agentId === "bot-race" && p.dailyUsage !== undefined)).toBe(true);
    });
    syncSpy.mockRestore();

    // 4. recordTokenUsage resolving after bot:removed + clearAgent emits 0 phantom agent_activity frames.
    const origRecord = telemetry.dailyTokenUsage.record.bind(telemetry.dailyTokenUsage);
    let releaseRecord!: () => void;
    const recordGate = new Promise<void>((resolve) => {
      releaseRecord = resolve;
    });
    const recordSpy = vi.spyOn(telemetry.dailyTokenUsage, "record").mockImplementation(async (...args) => {
      await recordGate;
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
    releaseRecord();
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
      getLocalClones: () => ({
        workingCloneAgentIds: () => ["bot-clone-live", "bot-clone-removed"],
        loadedCloneAgentIds: () => [],
        hasWorkingClones: () => true,
        activeBackendId: () => "claude",
        listCloneSnapshots: () => [],
      }),
    });

    expect(telemetry.activeMainAgentIds()).toEqual(["bot-main-live"]);
    expect(telemetry.activeAgentIds()).toEqual(["bot-main-live", "bot-clone-live"]);
    await telemetry.sealAndDrain();
  });
});
