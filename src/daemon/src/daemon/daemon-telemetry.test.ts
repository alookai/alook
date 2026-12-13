import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostAgentActivity } from "@alook/shared";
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
  });
});
