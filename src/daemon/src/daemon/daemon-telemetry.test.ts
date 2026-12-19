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

function makeTelemetry(options: {
  providerQuotaReader: ((backend: BuiltinBackendId) => Promise<ProviderQuotaObservation | null>) & {
    clearAuthBackoff?: (backend?: BuiltinBackendId) => void;
  };
  runtimeIds?: BuiltinBackendId[];
}) {
  const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-"));
  dirs.push(dir);
  const sendReady = vi.fn();
  const telemetry = createDaemonTelemetry({
    opts: {
      providerQuotaReader: options.providerQuotaReader,
      runtimeReport: (options.runtimeIds ?? ["agy", "claude"]).map((id) => ({ id, status: "healthy" as const })),
    },
    workingDirectoryBase: dir,
    log: createLogger({ header: "test-telemetry" }),
    isStopping: () => false,
    getManager: () => null,
    getChannel: () => ({ sendReady } as never),
    getRouter: () => ({ buildReady: () => ({ type: "ready" }) } as never),
  });
  return { telemetry, sendReady };
}

describe("daemon-telemetry quota auth-failure backoff", () => {
  it("pauses 5-minute quota polling on unauthorized until cooldown expires or a successful turn occurs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };

    const clearAuthBackoff = vi.fn();
    let agyState: ProviderQuotaObservation = unauth;
    const reader = Object.assign(
      vi.fn(async (backend: BuiltinBackendId) => (backend === "agy" ? agyState : available)),
      { clearAuthBackoff },
    );

    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy", "claude"] });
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
      agyState = available;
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

    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const clearAuthBackoff = vi.fn();
    const reader = Object.assign(vi.fn(async () => available), { clearAuthBackoff });
    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy"] });

    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: unauth });
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // Still paused right before 30m expires.
    vi.advanceTimersByTime(UNAUTHORIZED_QUOTA_BACKOFF_MS[0] - 1);
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).not.toHaveBeenCalled();

    // A healthy live-session observation clears the pause and reader backoff.
    telemetry.handleProviderQuota({ agentId: "bot_1", backendId: "agy", quota: available });
    expect(clearAuthBackoff).toHaveBeenCalledWith("agy");
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it("ignores a stale in-flight unauthorized probe that started before a successful turn", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-11T00:00:00.000Z"));

    let resolveInFlight!: (value: ProviderQuotaObservation | null) => void;
    const unauth: ProviderQuotaObservation = {
      status: "error",
      sourceEpoch: "U".repeat(22),
      code: "unauthorized",
      retryable: false,
    };
    const available: ProviderQuotaObservation = {
      status: "available",
      sourceEpoch: "A".repeat(22),
      freshForSeconds: 300,
      limits: [],
    };
    const reader = vi.fn()
      .mockReturnValueOnce(new Promise<ProviderQuotaObservation | null>((resolve) => { resolveInFlight = resolve; }))
      .mockResolvedValueOnce(available);
    const { telemetry } = makeTelemetry({ providerQuotaReader: reader, runtimeIds: ["agy"] });

    telemetry.refreshMachineQuota("agy");
    telemetry.observeSuccessfulTurn("agy");
    resolveInFlight(unauth);
    await vi.advanceTimersByTimeAsync(0);

    // Must not stay paused because the successful turn happened after the probe started.
    telemetry.refreshMachineQuota("agy");
    await vi.advanceTimersByTimeAsync(0);
    expect(reader).toHaveBeenCalledTimes(2);
  });
});

describe("daemon-telemetry Work Threads daily usage", () => {
  it("keeps Work Threads usage separate from Bots, skips unchanged/idle frames, piggybacks onto agent_activity, and resyncs on reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-wt-telemetry-"));
    dirs.push(dir);
    const reportMachineTelemetry = vi.fn(() => true);
    const reportAgentActivity = vi.fn(async () => {});
    const telemetry = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async () => null,
        runtimeReport: [{ id: "claude", status: "healthy" as const }],
      },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-wt-telemetry" }),
      isStopping: () => false,
      getManager: () => ({
        agentBackendId: () => "claude",
        agentCurrentModel: () => "claude-opus-4-6",
        modelReportFor: () => undefined,
        agentActivity: () => "idle",
      } as never),
      getChannel: () => ({
        status: "open",
        reportMachineTelemetry,
        reportAgentActivity,
      } as never),
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) } as never),
    });

    // Empty usage -> reportWorkThreadUsage is a no-op (zero frames when idle)
    telemetry.reportWorkThreadUsage();
    await telemetry.workThreadDailyUsage.usageWindow();
    await new Promise((r) => setTimeout(r, 20));
    expect(reportMachineTelemetry).not.toHaveBeenCalled();

    // While a Work Thread turn is running, token_usage writes locally without emitting WS frames per event
    telemetry.observeWorkThreadActivity("wt_1", true, { backendId: "claude", model: "claude-sonnet-4-6" });
    telemetry.recordWorkThreadTokenUsage({
      channelId: "wt_1",
      backendId: "claude",
      model: "claude-sonnet-4-6",
      usage: { input: 300, output: 100, cache: 50 },
      identity: { source: "wt-session-1", index: 0, occurredAt: new Date().toISOString() },
    });
    await telemetry.workThreadDailyUsage.usageWindow();
    expect(reportMachineTelemetry).not.toHaveBeenCalled();

    // Bot daily token usage remains 100% isolated (zero entries)
    expect(await telemetry.dailyTokenUsage.snapshots("bot_1")).toEqual([]);
    expect(await telemetry.dailyTokenUsage.snapshots("wt_1")).toEqual([]);

    // Settling the turn flushes activeMs and sends ONE machine_telemetry frame
    telemetry.observeWorkThreadActivity("wt_1", false, { backendId: "claude", model: "claude-sonnet-4-6" });
    await vi.waitFor(() => expect(reportMachineTelemetry).toHaveBeenCalledTimes(1));
    const firstFrame = (reportMachineTelemetry.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(firstFrame.workThreadUsage).toEqual([
      expect.objectContaining({
        metrics: expect.objectContaining({ input: 300, output: 100, cache: 50 }),
      }),
    ]);

    // Calling reportWorkThreadUsage again without changes skips sending (zero redundant frames)
    telemetry.reportWorkThreadUsage();
    await new Promise((r) => setTimeout(r, 20));
    expect(reportMachineTelemetry).toHaveBeenCalledTimes(1);

    // Reconnect resets sync state and resyncs persisted Work Threads usage once
    telemetry.resetWorkThreadUsageSync();
    telemetry.reportWorkThreadUsage();
    await vi.waitFor(() => expect(reportMachineTelemetry).toHaveBeenCalledTimes(2));

    // New usage recorded while idle piggybacks onto agent_activity(idle) when a bot reports idle
    telemetry.observeWorkThreadActivity("wt_2", true, { backendId: "codex-app", model: "gpt-5.4" });
    telemetry.recordWorkThreadTokenUsage({
      channelId: "wt_2",
      backendId: "codex-app",
      model: "gpt-5.4",
      usage: { input: 50, output: 20, cache: 0 },
    });
    await telemetry.workThreadDailyUsage.usageWindow();
    telemetry.reportAgentActivity({ agentId: "bot_1", state: "idle" });
    await vi.waitFor(() => expect(reportAgentActivity).toHaveBeenCalledTimes(1));
    const activityFrame = (reportAgentActivity.mock.calls[0] as unknown as [Record<string, unknown>])[0]!;
    expect(activityFrame.workThreadUsage).toEqual([
      expect.objectContaining({
        metrics: expect.objectContaining({ input: 350, output: 120, cache: 50 }),
      }),
    ]);
    await telemetry.sealAndDrain();
  });

  it("P2-3: workThreadUsageSyncGen prevents an in-flight flush from swallowing a concurrent reconnect or newly recorded usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-wt-race-"));
    dirs.push(dir);
    let releaseActivitySend!: () => void;
    let notifyActivityStarted!: () => void;
    const waitForActivityStart = new Promise<void>((resolve) => { notifyActivityStarted = resolve; });
    const reportMachineTelemetry = vi.fn(() => true);
    const reportAgentActivity = vi.fn(async () => {
      notifyActivityStarted();
      await new Promise<void>((resolve) => { releaseActivitySend = resolve; });
    });

    const telemetry = createDaemonTelemetry({
      opts: {
        providerQuotaReader: async () => null,
        runtimeReport: [{ id: "claude", status: "healthy" as const }],
      },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-wt-race" }),
      isStopping: () => false,
      getManager: () => ({
        agentBackendId: () => "claude",
        agentCurrentModel: () => "claude-opus-4-6",
        modelReportFor: () => undefined,
        agentActivity: () => "idle",
      } as never),
      getChannel: () => ({
        status: "open",
        reportMachineTelemetry,
        reportAgentActivity,
      } as never),
      getRouter: () => ({ buildReady: () => ({ type: "ready" }) } as never),
    });

    // Seed initial Work Thread usage while active, then start an idle bot activity piggyback that hangs in-flight
    telemetry.observeWorkThreadActivity("wt_race", true, { backendId: "claude", model: "claude-sonnet-4-6" });
    telemetry.recordWorkThreadTokenUsage({
      channelId: "wt_race",
      backendId: "claude",
      model: "claude-sonnet-4-6",
      usage: { input: 100, output: 40, cache: 10 },
    });
    await telemetry.workThreadDailyUsage.usageWindow();

    telemetry.reportAgentActivity({ agentId: "bot_1", state: "idle" });
    await waitForActivityStart;

    // While reportAgentActivity is still in-flight, reconnect fires (resetWorkThreadUsageSync) AND new usage arrives
    telemetry.resetWorkThreadUsageSync();
    telemetry.recordWorkThreadTokenUsage({
      channelId: "wt_race",
      backendId: "claude",
      model: "claude-sonnet-4-6",
      usage: { input: 250, output: 60, cache: 20 },
    });

    // Now the stale in-flight reportAgentActivity finishes — it MUST NOT stamp the old fingerprint over the new generation!
    releaseActivitySend();
    await new Promise((r) => setTimeout(r, 20));

    // Settling the turn (or reconnect flush) MUST send the updated 350/100/30 snapshot
    telemetry.observeWorkThreadActivity("wt_race", false, { backendId: "claude", model: "claude-sonnet-4-6" });
    await vi.waitFor(() => {
      const frames = reportMachineTelemetry.mock.calls.map((c) => (c as unknown as [Record<string, unknown>])[0]);
      expect(frames.some((frame) => {
        const list = frame.workThreadUsage as Array<{ metrics: { input: number; output: number; cache: number } }> | undefined;
        return list?.some((s) => s.metrics.input === 350 && s.metrics.output === 100 && s.metrics.cache === 30);
      })).toBe(true);
    });

    // Also test in-flight reportWorkThreadUsage + concurrent resetWorkThreadUsageSync during usageWindow()
    const origUsageWindow = telemetry.workThreadDailyUsage.usageWindow.bind(telemetry.workThreadDailyUsage);
    let releaseWindow!: () => void;
    let notifyWindowStarted!: () => void;
    const waitWindowStart = new Promise<void>((resolve) => { notifyWindowStarted = resolve; });
    const spy = vi.spyOn(telemetry.workThreadDailyUsage, "usageWindow").mockImplementationOnce(async () => {
      notifyWindowStarted();
      await new Promise<void>((resolve) => { releaseWindow = resolve; });
      return origUsageWindow();
    });

    const callsBefore = reportMachineTelemetry.mock.calls.length;
    telemetry.resetWorkThreadUsageSync();
    telemetry.reportWorkThreadUsage();
    await waitWindowStart;

    // A second reconnect occurs while usageWindow() is awaiting disk I/O
    telemetry.resetWorkThreadUsageSync();
    releaseWindow();

    // Must execute the follow-up flush (callsBefore + 2 total sends) so the second reconnect is never swallowed!
    await vi.waitFor(() => expect(reportMachineTelemetry.mock.calls.length).toBeGreaterThanOrEqual(callsBefore + 2));
    spy.mockRestore();
    await telemetry.sealAndDrain();
  });
});

function makeUsageSyncHarness(options?: {
  root?: string;
  initialParentState?: HostAgentActivity["state"] | null;
  hasWorkingClones?: boolean;
  reportAgentActivityImpl?: (payload: HostAgentActivity) => Promise<void>;
}) {
  const root = options?.root ?? (() => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-sync-"));
    dirs.push(dir);
    return dir;
  })();
  let parentState: HostAgentActivity["state"] | null = options?.initialParentState === undefined
    ? "idle"
    : options.initialParentState;
  const hasWorkingClones = options?.hasWorkingClones ?? false;
  const sent: HostAgentActivity[] = [];

  const telemetry = createDaemonTelemetry({
    opts: {
      runtimeReport: [],
      providerQuotaReader: async () => null,
    },
    workingDirectoryBase: root,
    log: createLogger({ header: "test-telemetry-sync" }),
    isStopping: () => false,
    getManager: () => ({
      agentActivity: (agentId: string) => (agentId === "bot-1" ? parentState : null),
      agentBackendId: (agentId: string) => (agentId === "bot-1" ? "codex-cli" : null),
      agentCurrentModel: (agentId: string) => (agentId === "bot-1" ? "gpt-5.4" : null),
      modelReportFor: () => undefined,
      liveAgentActivities: () => (parentState ? [{ agentId: "bot-1", state: parentState }] : []),
    } as never),
    getLocalClones: () => ({
      hasWorkingClones: (agentId: string) => agentId === "bot-1" && hasWorkingClones,
      workingCloneAgentIds: () => (hasWorkingClones ? ["bot-1"] : []),
      activeBackendId: () => null,
      activeModel: () => null,
    } as never),
    getChannel: () => ({
      reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
        if (options?.reportAgentActivityImpl) {
          await options.reportAgentActivityImpl(payload);
        }
        sent.push(payload);
      }),
    } as never),
    getRouter: () => null,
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
    const root = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-clones-"));
    dirs.push(root);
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
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: root,
      log: createLogger({ header: "test-telemetry-clones" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => "codex-cli",
        agentCurrentModel: () => "gpt-5.4",
        modelReportFor: () => undefined,
        liveAgentActivities: () => [],
      } as never),
      getLocalClones: () => ({
        hasWorkingClones: (id: string) => id === "bot-1" && snapshots.some((c) => c.status === "working"),
        workingCloneAgentIds: () => (snapshots.some((c) => c.status === "working") ? ["bot-1"] : []),
        loadedCloneAgentIds: () => (snapshots.length > 0 ? ["bot-1"] : []),
        listCloneSnapshots: (id: string) => (id === "bot-1" ? snapshots : []),
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      } as never),
      getChannel: () => ({
        reportAgentActivity: vi.fn(async (payload: HostAgentActivity) => {
          sent.push(payload);
        }),
      } as never),
      getRouter: () => null,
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
    expect(sent.at(-1)).toMatchObject({
      agentId: "bot-1",
      state: "idle",
      clones: [],
    });

    // Subsequent routine running frame with no clones omits `clones`
    telemetry.reportAgentActivity({ agentId: "bot-1", state: "running" });
    expect(sent.at(-1)?.clones).toBeUndefined();

    // Freshly restarted daemon with 0 clones MUST emit explicit `clones: []` on resyncActivities()
    const restartedRoot = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-restart-"));
    dirs.push(restartedRoot);
    const restartedTelemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: restartedRoot,
      log: createLogger({ header: "test-telemetry-restart" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => "codex-cli",
        agentCurrentModel: () => "gpt-5.4",
        modelReportFor: () => undefined,
        liveAgentActivities: () => [{ agentId: "bot-1", state: "idle" }],
      } as never),
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => [],
        listCloneSnapshots: () => [],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      } as never),
      getChannel: () => null,
      getRouter: () => null,
    });
    const restartedResync = await restartedTelemetry.resyncActivities();
    expect(restartedResync).toContainEqual(expect.objectContaining({
      agentId: "bot-1",
      state: "idle",
      clones: [],
    }));
  });

  it("never contaminates cross-backend token usage with parent model and preserves supported cross-backend totals when parent backend token usage is unavailable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-xbackend-"));
    dirs.push(dir);
    const sent: HostAgentActivity[] = [];
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-telemetry-xbackend" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => "claude",
        agentCurrentModel: () => "claude-opus-4-6",
        modelReportFor: () => undefined,
        liveAgentActivities: () => [{ agentId: "bot-1", state: "idle" }],
      } as never),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      } as never),
      getRouter: () => null,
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
    // claude tokens blank to null (keeping activeMs), while codex-cli breakdown & recomputed totals stay intact!
    telemetry.setTokenUsageAvailability({ agentId: "bot-1", backendId: "claude", status: "unavailable" });
    await vi.waitFor(() => expect(sent.some((f) => f.dailyUsage?.some((s) => s.breakdowns?.some((b) => b.backendId === "claude" && b.metrics.input === null)))).toBe(true));

    const latest = sent.at(-1)!;
    expect(AgentActivityMessageSchema.safeParse({ type: "agent_activity", ...latest }).success).toBe(true);
    const todayAfter = latest.dailyUsage?.find((s) => s.day === latest.usageDay);
    expect(todayAfter?.metrics).toMatchObject({
      input: 1200,
      output: 300,
      cache: 150,
    });
    expect("cacheRead" in todayAfter!.metrics).toBe(false);
    expect("cacheWrite" in todayAfter!.metrics).toBe(false);
    expect(todayAfter?.breakdowns).toEqual(expect.arrayContaining([
      expect.objectContaining({
        backendId: "claude",
        model: "claude-opus-4-6",
        metrics: expect.objectContaining({ input: null, output: null, cache: null }),
      }),
      expect.objectContaining({
        backendId: "codex-cli",
        model: null,
        metrics: expect.objectContaining({ input: 1200, output: 300, cache: 150, cacheRead: 100, cacheWrite: 50 }),
      }),
    ]));
    await telemetry.sealAndDrain();
  });

  it("still redacts unavailable host backend when host is hibernated and only a cross-backend clone is active (P1-1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-hib-unavail-"));
    dirs.push(dir);
    let hostBackend: BuiltinBackendId | null = "claude";
    const sent: HostAgentActivity[] = [];
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-telemetry-hib-unavail" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => hostBackend,
        agentCurrentModel: () => (hostBackend ? "claude-opus-4-6" : null),
        modelReportFor: () => undefined,
        liveAgentActivities: () => [],
      } as never),
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      } as never),
      getChannel: () => ({
        status: "open",
        reportAgentActivity: async (payload: HostAgentActivity) => { sent.push(payload); },
      } as never),
      getRouter: () => null,
    });

    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "claude",
      usage: { input: 500, output: 100, cache: 20 },
    });
    telemetry.recordTokenUsage({
      agentId: "bot-1",
      backendId: "codex-cli",
      model: "gpt-5.4",
      usage: { input: 900, output: 200, cache: 50, cacheRead: 30, cacheWrite: 20 },
    });
    telemetry.setTokenUsageAvailability({ agentId: "bot-1", backendId: "claude", status: "unavailable" });
    await vi.waitFor(() => expect(sent.some((f) => f.dailyUsage?.some((s) => s.metrics.input === 900))).toBe(true));

    // Host hibernates while codex-cli clone remains active -> claude MUST stay redacted!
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
    expect(today?.breakdowns).toEqual([
      expect.objectContaining({
        backendId: "codex-cli",
        model: "gpt-5.4",
        metrics: expect.objectContaining({ input: 900, output: 200, cache: 50, cacheRead: 30, cacheWrite: 20 }),
      }),
    ]);
    await telemetry.sealAndDrain();
  });

  it("prevents host default-model contamination from clone activeModel and respects explicit null model on same-backend default clone (P1-2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-daemon-telemetry-model-iso-"));
    dirs.push(dir);
    let hostModel: string | null = null;
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-telemetry-model-iso" }),
      isStopping: () => false,
      getManager: () => ({
        agentActivity: () => "idle",
        agentBackendId: () => "claude",
        agentCurrentModel: () => hostModel,
        modelReportFor: () => undefined,
        liveAgentActivities: () => [],
      } as never),
      getLocalClones: () => ({
        hasWorkingClones: () => false,
        workingCloneAgentIds: () => [],
        loadedCloneAgentIds: () => ["bot-1"],
        listCloneSnapshots: () => [],
        activeBackendId: () => "codex-cli",
        activeModel: () => "gpt-5.4",
      } as never),
      getChannel: () => null,
      getRouter: () => null,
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
  it("inherits only owned bots and work-thread history on upgrade, rejects traversal keys, and isolates 0-bot siblings", async () => {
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
    mkdirSync(join(machineA, "work_threads", "pii"), { recursive: true });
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
    const legacyWtFile = join(legacyTelemetryDir, "work-thread-daily-token-usage.json");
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
    writeFileSync(legacyWtFile, JSON.stringify({
      version: 1,
      bots: {
        work_threads: [{ botId: "work_threads", day: today, metrics: { input: 500, output: 100, cache: 20 } }],
      },
    }), "utf8");
    const legacyBotBefore = readFileSync(legacyBotFile, "utf8");
    const legacyWtBefore = readFileSync(legacyWtFile, "utf8");

    const build = (telemetryDir: string, reportMachineTelemetry = vi.fn(() => true)) => {
      const telemetry = createDaemonTelemetry({
        opts: { runtimeReport: [], providerQuotaReader: async () => null },
        workingDirectoryBase: base,
        telemetryDir,
        legacyTelemetryDir: base,
        log: createLogger({ header: "test-telemetry-migration" }),
        isStopping: () => false,
        getManager: () => ({
          agentActivity: () => "idle",
          agentBackendId: () => "claude",
          agentCurrentModel: () => "claude-opus-4-6",
          modelReportFor: () => undefined,
          liveAgentActivities: () => [],
        } as never),
        getChannel: () => ({
          status: "open",
          reportMachineTelemetry,
          reportAgentActivity: vi.fn(async () => {}),
        } as never),
        getRouter: () => null,
      });
      return { telemetry, reportMachineTelemetry };
    };

    const a = build(machineA);
    expect(a.telemetry.workThreadDailyUsage.hasAnyUsage()).toBe(true);
    const activitiesA = await a.telemetry.resyncActivities();
    expect(activitiesA.map((x) => x.agentId).sort()).toEqual(["bot-a", "bot-clone", "bot-pii"]);
    expect(activitiesA.find((x) => x.agentId === "bot-a")?.dailyUsage).toEqual([
      expect.objectContaining({ botId: "bot-a", day: today, metrics: { input: 120, output: 30, cache: 5 } }),
    ]);
    a.telemetry.reportWorkThreadUsage();
    await vi.waitFor(() => expect(a.reportMachineTelemetry).toHaveBeenCalledTimes(1));
    expect(a.reportMachineTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      workThreadUsage: [expect.objectContaining({ day: today, metrics: { input: 500, output: 100, cache: 20 } })],
    }));
    expect(existsSync(join(machineA, ".telemetry", "daily-token-usage.json"))).toBe(true);
    expect(existsSync(join(machineA, ".telemetry", "work-thread-daily-token-usage.json"))).toBe(true);
    expect(readFileSync(legacyBotFile, "utf8")).toBe(legacyBotBefore);
    expect(readFileSync(legacyWtFile, "utf8")).toBe(legacyWtBefore);

    const b = build(machineB);
    expect(b.telemetry.workThreadDailyUsage.hasAnyUsage()).toBe(false);
    expect(await b.telemetry.resyncActivities()).toEqual([]);
    b.telemetry.reportWorkThreadUsage();
    await b.telemetry.sealAndDrain();
    expect(b.reportMachineTelemetry).not.toHaveBeenCalled();
    expect(existsSync(join(machineB, ".telemetry"))).toBe(false);

    writeFileSync(legacyBotFile, "{corrupt", "utf8");
    writeFileSync(legacyWtFile, "{corrupt", "utf8");

    const aRestarted = build(machineA);
    expect((await aRestarted.telemetry.resyncActivities()).map((x) => x.agentId).sort()).toEqual(["bot-a", "bot-clone", "bot-pii"]);
    expect((await aRestarted.telemetry.workThreadDailyUsage.snapshots())[0]?.metrics).toEqual({
      input: 500,
      output: 100,
      cache: 20,
    });

    mkdirSync(join(machineCorrupt, "work_threads", "pii"), { recursive: true });
    const corrupt = build(machineCorrupt);
    expect(await corrupt.telemetry.resyncActivities()).toEqual([]);
    corrupt.telemetry.reportWorkThreadUsage();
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
    const dir = mkdtempSync(join(tmpdir(), "daemon-telemetry-active-ids-"));
    dirs.push(dir);
    let manager: { liveAgentActivities: () => Array<{ agentId: string; state: "starting" | "running" | "stopping" | "idle" }> } | null = {
      liveAgentActivities: () => [
        { agentId: "bot-idle-resident", state: "idle" },
        { agentId: "bot-stopping", state: "stopping" },
        { agentId: "bot-starting", state: "starting" },
        { agentId: "bot-running", state: "running" },
      ],
    };
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-active-ids" }),
      isStopping: () => false,
      getManager: () => manager as never,
      getLocalClones: () => ({
        workingCloneAgentIds: () => ["bot-running", "bot-clone-only"],
      } as never),
      getChannel: () => null,
      getRouter: () => null,
    });

    expect(telemetry.activeAgentIds()).toEqual(["bot-starting", "bot-running", "bot-clone-only"]);

    manager = null;
    expect(telemetry.activeAgentIds()).toEqual(["bot-running", "bot-clone-only"]);

    const noClones = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader: async () => null },
      workingDirectoryBase: dir,
      log: createLogger({ header: "test-active-ids-no-clones" }),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => null,
      getRouter: () => null,
    });
    expect(noClones.activeAgentIds()).toEqual([]);
  });
});
