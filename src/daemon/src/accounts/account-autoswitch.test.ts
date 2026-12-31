import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId, ProviderQuotaObservation } from "@alook/agent-driver";
import { makeRuntimeConfig } from "@alook/shared";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import { createDaemonTelemetry } from "../daemon/daemon-telemetry.js";
import { isCustomEndpointConfig, WakeCooldownController } from "../daemon/wake-cooldown.js";
import { fakeDriver, fakeSession, stubLogger, type FakeSession } from "../test-utils/daemon-test-harness.js";
import { AccountAutoSwitchCoordinator, deriveAccountSourceEpoch } from "./account-autoswitch.js";
import { AccountStore } from "./account-store.js";

const tmpDirs: string[] = [];
function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "account-autoswitch-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function quotaWithRemaining(
  remainingPercent: number,
  extra: { sourceEpoch?: string; resetsAt?: string } = {},
): ProviderQuotaObservation {
  return {
    status: "available",
    sourceEpoch: extra.sourceEpoch ?? "A".repeat(22),
    freshForSeconds: 300,
    limits: [
      {
        bucket: {
          limitId: "five_hour",
          product: { kind: "reported", id: "claude", displayName: "Claude" },
          model: { kind: "not_applicable" },
          window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour usage limit" },
        },
        usedPercent: 100 - remainingPercent,
        ...(extra.resetsAt ? { resetsAt: extra.resetsAt } : {}),
      },
    ],
  };
}

describe("AccountAutoSwitchCoordinator", () => {
  it("tags managed accounts with valid 22-char base64url sourceEpoch while preserving Default epoch", () => {
    const base = "A".repeat(22);
    expect(deriveAccountSourceEpoch(null, base)).toBe(base);
    expect(deriveAccountSourceEpoch("default", base)).toBe(base);
    const e1 = deriveAccountSourceEpoch("acc_1", base);
    const e2 = deriveAccountSourceEpoch("acc_2", base);
    expect(e1).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(e2).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(e1).not.toBe(base);
    expect(e1).not.toBe(e2);
  });

  it("gates lazy backup probing to warning zone (< threshold + 10%) and switches proactively at < threshold with +5% hysteresis", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("claude", { id: "acc_low", label: "Low 8%" });
    store.addOrUpdateAccount("claude", { id: "acc_healthy", label: "Healthy 40%" });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const probeQuota = vi.fn(async (_pool, accountId: string | null) => {
      if (accountId === "acc_low") return quotaWithRemaining(8); // below 5% + 5% = 10% hysteresis!
      if (accountId === "acc_healthy") return quotaWithRemaining(40);
      return quotaWithRemaining(50);
    });
    const onAccountSwitched = vi.fn();

    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota,
      now: () => nowMs,
      onAccountSwitched,
    });

    // Healthy active account (50% >= 15%): zero backup probes!
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(50))).resolves.toBe(false);
    expect(probeQuota).not.toHaveBeenCalled();

    // Entering warning zone (12% < 5% + 10% = 15%): lazy-probes backups once, does NOT switch yet
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(12))).resolves.toBe(false);
    expect(probeQuota).toHaveBeenCalledTimes(2);
    expect(store.getState("claude").activeAccountId).toBeNull();

    // Another tick within 60s TTL: cache hit, zero extra backup probes
    nowMs += 10_000;
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(11))).resolves.toBe(false);
    expect(probeQuota).toHaveBeenCalledTimes(2);

    // Dropping below 5% threshold: skips acc_low (8% < 10% hysteresis) and switches straight to acc_healthy (40%)!
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(4))).resolves.toBe(true);
    expect(store.getState("claude").activeAccountId).toBe("acc_healthy");
    expect(onAccountSwitched).toHaveBeenCalledWith(expect.objectContaining({
      pool: "claude",
      previousAccountId: null,
      nextAccountId: "acc_healthy",
      reason: "auto_threshold",
    }));
  });

  it("does NOT ping-pong when all accounts are below threshold + hysteresis", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_1", label: "One" });
    store.addOrUpdateAccount("claude", { id: "acc_2", label: "Two" });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const probeQuota = vi.fn(async () => quotaWithRemaining(6)); // below 5% + 5% = 10%
    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({ store, probeQuota, onAccountSwitched });

    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(2))).resolves.toBe(false);
    expect(store.getState("claude").activeAccountId).toBeNull();
    expect(onAccountSwitched).not.toHaveBeenCalled();
  });

  it("reserves unknown-quota fallback strictly for auto_rate_limit (never auto_threshold)", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("codex", { id: "acc_unknown", label: "Unknown" });
    store.addOrUpdateAccount("codex", { id: "acc_low", label: "Low" });
    store.setPolicy("codex", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async (_pool, accountId) => (accountId === "acc_low" ? quotaWithRemaining(3) : null),
    });

    // Proactive auto_threshold refuses unknown fallback (no ping-pong)
    await expect(coordinator.observeActiveQuota("codex-cli", quotaWithRemaining(1))).resolves.toBe(false);
    expect(store.getState("codex").activeAccountId).toBeNull();

    // Reactive auto_rate_limit DOES fall back to unknown-quota backup
    await expect(coordinator.handleRuntimeError({
      backendId: "codex-cli",
      code: "rate_limited",
      message: "HTTP 429",
    })).resolves.toBe(true);
    expect(store.getState("codex").activeAccountId).toBe("acc_unknown");
  });

  it("isolates stale quota/429 events from deferred accounts, honors manualPin, ignores cross-pool revisions, bounds probe concurrency, and enforces agy >= 1.5.16", async () => {
    const root = makeTmp();
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("claude", { id: "acc_a", label: "A" });
    store.addOrUpdateAccount("claude", { id: "acc_b", label: "B" });
    store.addOrUpdateAccount("claude", { id: "acc_c", label: "C" });
    store.addOrUpdateAccount("claude", { id: "acc_d", label: "D" });
    store.addOrUpdateAccount("agy", { id: "acc_agy", label: "Agy" });
    store.switchAccount("claude", "acc_b");
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    let concurrent = 0;
    let maxConcurrent = 0;
    const probeQuota = vi.fn(async (_pool: string, accountId: string | null) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      concurrent -= 1;
      return accountId === "acc_c" ? quotaWithRemaining(80) : quotaWithRemaining(50);
    });

    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota,
      getAgyVersion: () => "1.5.15",
      isPoolInstalled: (pool) => pool !== "codex",
    });

    // 1. Stale quota & 429 from deferred acc_a while acc_b is active must NOT poison acc_b or trigger switch
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(1), "acc_a")).resolves.toBe(false);
    await expect(coordinator.handleRuntimeError({
      backendId: "claude",
      code: "rate_limited",
      message: "429",
      accountId: "acc_a",
    })).resolves.toBe(false);
    expect(store.getState("claude").activeAccountId).toBe("acc_b");
    expect(store.getState("claude").accounts.find((a) => a.id === "acc_b")?.cooldownUntil).toBeUndefined();

    // 2. Manual switch pins acc_b so auto_threshold does NOT immediately bounce user off a low-quota account
    await coordinator.notifyManualSwitch("claude", "acc_a", "acc_b");
    await new Promise((r) => setTimeout(r, 25));
    maxConcurrent = 0;
    await expect(coordinator.observeActiveQuota("claude", quotaWithRemaining(2), "acc_b")).resolves.toBe(false);
    expect(store.getState("claude").activeAccountId).toBe("acc_b");

    // Clearing manual pin (e.g. policy change) re-enables proactive switch AND cross-pool mutation does not abort it
    coordinator.clearManualPin("claude");
    const autoTask = coordinator.observeActiveQuota("claude", quotaWithRemaining(2), "acc_b");
    store.addOrUpdateAccount("codex", { id: "acc_x", label: "CrossPool" });
    await expect(autoTask).resolves.toBe(true);
    expect(store.getState("claude").activeAccountId).toBe("acc_c");

    // 3. Bounded concurrency (<= 3) and uninstalled pool (codex) skipped
    expect(maxConcurrent).toBeLessThanOrEqual(3);
    expect((await coordinator.refreshPoolQuotas("codex")).size).toBe(0);

    // 4. Agy < 1.5.16 downgrade refuses probing without invoking probeQuota
    probeQuota.mockClear();
    const agyRes = await coordinator.probeAccount("agy", "acc_agy", { force: true });
    expect(agyRes.observation).toBeNull();
    expect(probeQuota).not.toHaveBeenCalled();
  });

  it("delegates active Codex probeAccount to probeQuota so auth logout/re-auth is never masked", async () => {
    const root = makeTmp();
    const nowMs = 1_000_000;
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const probeQuota = vi.fn(
      async (_pool: string, _id: string | null, _opts?: { force?: boolean }): Promise<ProviderQuotaObservation> => ({
        status: "error",
        sourceEpoch: "codex:default",
        code: "unauthorized",
        retryable: false,
      }),
    );
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota,
      now: () => nowMs,
      inactiveTtlMs: 60_000,
    });

    await coordinator.observeActiveQuota("codex-cli", quotaWithRemaining(64), null);
    // Even within the 60s window and without force, active Codex delegates to probeQuota
    // (where readCodexQuota verifies auth.json identity before reusing live cache).
    const afterLogout = await coordinator.probeAccount("codex", null);
    expect(probeQuota).toHaveBeenCalledTimes(1);
    expect(probeQuota.mock.calls[0]?.[2]?.force).toBeUndefined();
    expect(afterLogout.observation).toMatchObject({ status: "error", code: "unauthorized" });

    // Explicit force forwards force: true to probeQuota.
    probeQuota.mockResolvedValueOnce(quotaWithRemaining(88));
    const forced = await coordinator.probeAccount("codex", null, { force: true });
    expect(probeQuota).toHaveBeenCalledTimes(2);
    expect(probeQuota).toHaveBeenLastCalledWith("codex", null, expect.objectContaining({ force: true }));
    expect(forced.minRemainingPercent).toBe(88);
  });

  it("clears stale Codex quota on applyAccountSwitchedQuota(null)", () => {
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], sessionFactory: vi.fn() as never },
      workingDirectoryBase: makeTmp(),
      log: stubLogger(),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => null,
      getRouter: () => null,
    });
    telemetry.handleProviderQuota({ agentId: "b1", backendId: "codex-cli", quota: quotaWithRemaining(50) });
    expect(telemetry.providerQuotaSnapshots()).toHaveLength(1);
    telemetry.applyAccountSwitchedQuota("codex-cli", null);
    expect(telemetry.providerQuotaSnapshots()).toHaveLength(0);
  });

  it("lets a concurrent manual switch win via revision check while auto-switch is probing backups", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("claude", { id: "acc_auto", label: "Auto" });
    store.addOrUpdateAccount("claude", { id: "acc_manual", label: "Manual" });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    const onAccountSwitched = vi.fn();

    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async () => {
        await probeGate;
        return quotaWithRemaining(80);
      },
      onAccountSwitched,
    });

    const autoTask = coordinator.observeActiveQuota("claude", quotaWithRemaining(2));
    // User manually switches to acc_manual while backup probe is in flight
    store.switchAccount("claude", "acc_manual");
    releaseProbe();

    await expect(autoTask).resolves.toBe(false);
    expect(store.getState("claude").activeAccountId).toBe("acc_manual");
    expect(onAccountSwitched).not.toHaveBeenCalled();
  });

  it("marks cooldown on rate_limited runtime error and rotates to next eligible account (wrapping to Default)", async () => {
    const root = makeTmp();
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("codex", { id: "acc_1", label: "One" });
    store.addOrUpdateAccount("codex", { id: "acc_signed_out", label: "SignedOut" });
    store.markAccountStatus("codex", "acc_signed_out", { signedOutAt: "2026-12-22T11:00:00.000Z" });
    store.switchAccount("codex", "acc_1");
    store.setPolicy("codex", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota: async (_pool, accountId) => (accountId === null ? quotaWithRemaining(75) : quotaWithRemaining(0)),
      onAccountSwitched,
    });

    // Seed reset time for acc_1
    const resetAt = "2026-12-22T14:00:00.000Z";
    await coordinator.observeActiveQuota("codex-app", quotaWithRemaining(20, { resetsAt: resetAt }));

    const switched = await coordinator.handleRuntimeError({
      backendId: "codex-app",
      code: "codex.usage_limit_exceeded",
      message: "Usage limit exceeded",
    });

    expect(switched).toBe(true);
    // Skips acc_signed_out and wraps around to Default (null)
    expect(store.getState("codex").activeAccountId).toBeNull();
    const acc1 = store.getState("codex").accounts.find((a) => a.id === "acc_1");
    expect(acc1?.cooldownUntil).toBe(resetAt);
    expect(onAccountSwitched).toHaveBeenCalledWith(expect.objectContaining({
      pool: "codex",
      previousAccountId: "acc_1",
      nextAccountId: null,
      reason: "auto_rate_limit",
    }));
  });

  it("records Claude cooldownUntil even when autoSwitchEnabled is false and isolates custom endpoints", async () => {
    const root = makeTmp();
    const nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("claude", { id: "acc_backup", label: "Backup" });
    store.setPolicy("claude", { autoSwitchEnabled: false, switchThresholdPercent: 5 });

    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      probeQuota: async () => quotaWithRemaining(90),
      onAccountSwitched,
    });

    // Custom-endpoint bot must never mark cooldown on the managed default account
    const customSwitched = await coordinator.handleRuntimeError({
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "You've hit your limit · resets 3pm (UTC)",
      accountId: null,
      hasCustomEndpoint: true,
    });
    expect(customSwitched).toBe(false);
    expect(store.list("claude").accounts.find((a) => a.isDefault)?.cooldownUntil).toBeUndefined();

    // Managed bot with autoSwitchEnabled: false records cooldownUntil WITHOUT switching
    const switched = await coordinator.handleRuntimeError({
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "You've hit your limit · resets 3pm (UTC)",
      accountId: null,
    });
    expect(switched).toBe(false);
    expect(store.getState("claude").activeAccountId).toBeNull();
    expect(store.list("claude").accounts.find((a) => a.isDefault)?.cooldownUntil).toBe(
      "2026-04-01T15:00:00.000Z",
    );
    expect(onAccountSwitched).not.toHaveBeenCalled();
  });

  it("rolls over idle bots immediately, defers busy bots until turn_completed, and skips unrelated backends", async () => {
    const sessions = new Map<string, FakeSession>();
    const onRuntimeError = vi.fn();
    const mgr = new AgentProcessManager({
      driverFor: (_agentId, runtimeConfig) => fakeDriver((runtimeConfig?.runtime ?? "claude") as BuiltinBackendId),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: ({ agentId }) => {
        const s = fakeSession();
        sessions.set(agentId, s);
        return s as never;
      },
      onRuntimeError,
      logger: stubLogger(),
    });

    try {
      mgr.register("bot_idle", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.register("bot_busy", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }) });
      mgr.register("bot_other", { runtimeConfig: makeRuntimeConfig({ runtime: "agy" }) });

      mgr.deliver("bot_idle", { id: "m1", text: "hi" });
      mgr.deliver("bot_busy", { id: "m2", text: "work" });
      mgr.deliver("bot_other", { id: "m3", text: "other" });
      await drainEventTasks();

      const idleSession = sessions.get("bot_idle")!;
      const busySession = sessions.get("bot_busy")!;
      const otherSession = sessions.get("bot_other")!;
      const idleStop = vi.spyOn(idleSession, "stop");
      const busyStop = vi.spyOn(busySession, "stop");
      const otherStop = vi.spyOn(otherSession, "stop");

      // Resolve start() for all three sessions; complete turns on idle & other, keep busy active
      idleSession.startResolver?.();
      busySession.startResolver?.();
      otherSession.startResolver?.();
      await vi.waitFor(() => {
        expect(mgr.snapshot().agents.bot_idle.turnActive).toBe(true);
        expect(mgr.snapshot().agents.bot_busy.turnActive).toBe(true);
        expect(mgr.snapshot().agents.bot_other.turnActive).toBe(true);
      });

      await idleSession.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["m1"], result: { outcome: "success", backendSessionId: "sess-idle" } });
      await otherSession.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["m3"], result: { outcome: "success", backendSessionId: "sess-other" } });
      await drainEventTasks();

      await mgr.rolloverBackendSessions(["claude"]);
      await drainEventTasks();

      // Idle claude bot stopped immediately; busy claude bot and unrelated agy bot kept running
      expect(idleStop).toHaveBeenCalledTimes(1);
      expect(busyStop).not.toHaveBeenCalled();
      expect(otherStop).not.toHaveBeenCalled();

      // Busy bot completes turn with a rate_limited error -> surfaces onRuntimeError & rolls over cleanly
      await busySession.pushAgentEvent({
        type: "turn_completed",
        turnId: "test-turn",
        commandIds: ["m2"],
        result: {
          outcome: "failed",
          error: {
            category: "process",
            code: "rate_limited",
            message: "HTTP 429 rate limit exceeded",
            retryable: true,
          },
        },
      });
      await drainEventTasks();

      expect(onRuntimeError).toHaveBeenCalledWith({
        agentId: "bot_busy",
        backendId: "claude",
        code: "rate_limited",
        message: "HTTP 429 rate limit exceeded",
        accountId: null,
      });
      expect(busyStop).toHaveBeenCalledTimes(1);
      expect(otherStop).not.toHaveBeenCalled();
    } finally {
      await mgr.stopAll();
    }
  });

  it("forgets resumeSessions on account rollover for both live idle and stopped bots", async () => {
    const seenSessionIds: Record<string, Array<string | undefined>> = { bot_1: [], bot_stopped: [] };
    const sessions: Record<string, FakeSession[]> = { bot_1: [], bot_stopped: [] };
    const mgr = new AgentProcessManager({
      driverFor: () => fakeDriver("claude"),
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }),
      sessionFactory: ({ ctx }) => {
        seenSessionIds[ctx.agentId]!.push(ctx.config.sessionId);
        const s = fakeSession({ closeOnStop: true });
        sessions[ctx.agentId]!.push(s);
        return s as never;
      },
      logger: stubLogger(),
    });
    try {
      mgr.register("bot_1", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }), sessionId: "sess-acc-a" });
      mgr.register("bot_stopped", { runtimeConfig: makeRuntimeConfig({ runtime: "claude" }), sessionId: "sess-stopped-a" });
      mgr.deliver("bot_1", { id: "m1", text: "first" });
      await drainEventTasks();
      sessions.bot_1[0]!.startResolver?.();
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_1.turnActive).toBe(true); });
      await sessions.bot_1[0]!.pushAgentEvent({ type: "turn_completed", turnId: "test-turn", commandIds: ["m1"], result: { outcome: "success", backendSessionId: "sess-acc-a" } });
      await drainEventTasks();

      await mgr.rolloverBackendSessions(["claude"]);
      await vi.waitFor(() => { expect(mgr.snapshot().agents.bot_1.status).toBe("idle"); });

      mgr.deliver("bot_1", { id: "m2", text: "second" });
      mgr.deliver("bot_stopped", { id: "m3", text: "wake stopped" });
      await vi.waitFor(() => {
        expect(seenSessionIds.bot_1).toHaveLength(2);
        expect(seenSessionIds.bot_stopped).toHaveLength(1);
      });
      expect(seenSessionIds.bot_1).toEqual(["sess-acc-a", undefined]);
      expect(seenSessionIds.bot_stopped).toEqual([undefined]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("marks signedOutAt on unauthorized observation, clears it on recovery, and handles probe failures gracefully", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    const { account } = store.addOrUpdateAccount("claude", { id: "acc_1", label: "One" });
    store.switchAccount("claude", account.id);

    const unauth: ProviderQuotaObservation = { status: "error", sourceEpoch: "U".repeat(22), code: "unauthorized", retryable: false };
    let mode: "throw" | "unauth" | "ok" = "throw";
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async () => {
        if (mode === "throw") throw new Error("network down");
        return mode === "unauth" ? unauth : quotaWithRemaining(80);
      },
    });

    expect(coordinator.resolveActiveQuotaReadTarget("claude")).toMatchObject({ kind: "active", accountId: "acc_1" });
    expect(coordinator.resolveActiveQuotaReadTarget("cursor")).toEqual({ kind: "unmanaged" });
    expect(coordinator.isActiveAccount("claude", "acc_1")).toBe(true);
    expect(coordinator.tagObservation("claude", unauth, "acc_1").sourceEpoch).not.toBe(unauth.sourceEpoch);

    // Unmanaged backend (cursor) still polls in daemon-telemetry while downgraded agy < 1.5.16 managed account is blocked
    const agyStore = new AccountStore({ alookHome: join(makeTmp(), ".alook"), hostHomeDir: root });
    agyStore.addOrUpdateAccount("agy", { id: "acc_agy", label: "Agy" });
    agyStore.switchAccount("agy", "acc_agy");
    const agyCoordinator = new AccountAutoSwitchCoordinator({ store: agyStore, getAgyVersion: () => "1.5.15" });
    expect(agyCoordinator.resolveActiveQuotaReadTarget("agy")).toEqual({ kind: "blocked" });

    const providerQuotaReader = vi.fn(async () => quotaWithRemaining(70));
    const telemetry = createDaemonTelemetry({
      opts: { runtimeReport: [], providerQuotaReader },
      workingDirectoryBase: makeTmp(),
      log: stubLogger(),
      isStopping: () => false,
      getManager: () => null,
      getChannel: () => null,
      getRouter: () => null,
      accountCoordinator: agyCoordinator,
    });
    telemetry.refreshMachineQuota("cursor");
    telemetry.refreshMachineQuota("agy");
    await drainEventTasks();
    expect(providerQuotaReader).toHaveBeenCalledTimes(1);
    expect(providerQuotaReader).toHaveBeenCalledWith("cursor");

    // Probe error falls back cleanly without throwing
    expect((await coordinator.probeAccount("claude", "acc_1", { force: true })).observation).toBeNull();

    // Unauthorized marks signedOutAt
    mode = "unauth";
    await coordinator.probeAccount("claude", "acc_1", { force: true });
    expect(store.getState("claude").accounts[0]?.signedOutAt).toBeTruthy();

    // Recovery clears signedOutAt
    mode = "ok";
    await coordinator.notifyLoginCompleted("claude", "acc_1");
    expect(store.getState("claude").accounts[0]?.signedOutAt).toBeUndefined();

    // Default-account quota read options omit accountKey to share cache/401 bucket with refreshMachineQuota,
    // and only pass home when hostHomeDir differs from os.homedir() so real hosts keep builtin quota cache/backoff
    expect(coordinator.buildQuotaReadOptions("claude", null).accountKey).toBeUndefined();
    expect(coordinator.buildQuotaReadOptions("claude", null).home).toBe(root);
    store.switchAccount("claude", null);
    expect(coordinator.resolveActiveQuotaReadTarget("claude")).toEqual({
      kind: "active",
      accountId: null,
      readOptions: { home: root },
    });
    const defaultHostStore = new AccountStore({ alookHome: join(root, ".alook-host") });
    const defaultHostCoordinator = new AccountAutoSwitchCoordinator({ store: defaultHostStore });
    expect(defaultHostCoordinator.buildQuotaReadOptions("claude", null).home).toBeUndefined();
    expect(defaultHostCoordinator.resolveActiveQuotaReadTarget("claude")).toEqual({
      kind: "active",
      accountId: null,
    });
  });

  it("retries coalesced auto_rate_limit with unknown fallback when in-flight auto_threshold returns false", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("codex", { id: "acc_unknown", label: "Unknown" });
    store.setPolicy("codex", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((r) => { releaseProbe = r; });
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: async () => {
        await probeGate;
        return null;
      },
    });

    // Threshold switch starts probing; rate_limited arrives while threshold switch is in flight
    const thresholdTask = coordinator.observeActiveQuota("codex-cli", quotaWithRemaining(1));
    const rateLimitTask = coordinator.handleRuntimeError({ backendId: "codex-cli", code: "rate_limited", message: "429" });
    releaseProbe();

    await expect(thresholdTask).resolves.toBe(true);
    await expect(rateLimitTask).resolves.toBe(true);
    expect(store.getState("codex").activeAccountId).toBe("acc_unknown");
  });

  it("keeps reactive-only devin and opencode pools free of proactive quota polling while auto-switching on rate limits with parsed resetsAt", async () => {
    const root = makeTmp();
    const fixedNow = Date.UTC(2026, 11, 22, 10, 0, 0);
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => fixedNow });
    store.addOrUpdateAccount("devin", { id: "acc_d1", label: "Devin Alt" });
    store.setPolicy("devin", { autoSwitchEnabled: true, switchThresholdPercent: 5 });
    store.addOrUpdateAccount("opencode", { id: "acc_o1", label: "OpenCode Alt" });
    store.setPolicy("opencode", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const probeQuota = vi.fn(async () => quotaWithRemaining(80));
    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota,
      now: () => fixedNow,
      onAccountSwitched,
    });

    // Reactive-only pools NEVER trigger quota polling
    expect(coordinator.resolveActiveQuotaReadTarget("devin")).toEqual({ kind: "unmanaged" });
    expect(coordinator.resolveActiveQuotaReadTarget("opencode")).toEqual({ kind: "unmanaged" });
    await coordinator.probeAccount("devin", null, { force: true });
    await coordinator.refreshPoolQuotas("devin", { force: true });
    await coordinator.refreshPoolQuotas("opencode", { force: true });
    await coordinator.notifyManualSwitch("devin", null, "acc_d1");
    await coordinator.notifyManualSwitch("devin", "acc_d1", null);
    expect(probeQuota).not.toHaveBeenCalled();

    // Devin quota_exhausted parses exact UTC reset time into cooldownUntil and switches to acc_d1
    await expect(coordinator.handleRuntimeError({
      backendId: "devin",
      code: "devin.quota_exhausted",
      message: "Your daily usage quota has been exhausted. Resets at 14:15 UTC.",
      accountId: null,
    })).resolves.toBe(true);
    expect(store.getState("devin").activeAccountId).toBe("acc_d1");
    expect(store.getState("devin").defaultCooldownUntil).toBe("2026-12-22T14:16:00.000Z");

    // Second Devin rate limit parses relative wait ("in 10 minutes") and refuses switching back to cooling default
    await expect(coordinator.handleRuntimeError({
      backendId: "devin",
      code: "devin.rate_limited",
      message: "Reached free model rate limit. Try again in 10 minutes.",
      accountId: "acc_d1",
    })).resolves.toBe(false);
    expect(store.getState("devin").accounts[0]?.cooldownUntil).toBe("2026-12-22T10:10:00.000Z");

    // OpenCode 429 triggers reactive auto-switch with default cooldown
    await expect(coordinator.handleRuntimeError({
      backendId: "opencode",
      code: "opencode.turn_failed",
      message: "HTTP 429 Too Many Requests",
      accountId: null,
    })).resolves.toBe(true);
    expect(store.getState("opencode").activeAccountId).toBe("acc_o1");
    expect(store.getState("opencode").defaultCooldownUntil).toBeTruthy();

    // Extreme Devin relative wait (300 days) is clamped to 14 days max so state.json is never poisoned
    await coordinator.handleRuntimeError({
      backendId: "devin",
      code: "devin.rate_limited",
      message: "Reached free model rate limit. Try again in 300 days.",
      accountId: "acc_d1",
    });
    expect(store.getState("devin").accounts[0]?.cooldownUntil).toBe(
      new Date(fixedNow + 14 * 24 * 60 * 60_000).toISOString(),
    );
    expect(probeQuota).not.toHaveBeenCalled();

    // Local clone turn_failed forwards onRuntimeError with backendId + accountId into auto-switch
    const { handleCloneSessionEvent } = await import("../clones/runtime-events.js");
    const cloneStore = new AccountStore({ alookHome: join(makeTmp(), ".alook"), hostHomeDir: root, now: () => fixedNow });
    cloneStore.addOrUpdateAccount("devin", { id: "acc_d2", label: "Devin Clone Alt" });
    cloneStore.setPolicy("devin", { autoSwitchEnabled: true, switchThresholdPercent: 5 });
    const cloneCoord = new AccountAutoSwitchCoordinator({ store: cloneStore, now: () => fixedNow });
    const runtimeErrors: Array<Parameters<typeof cloneCoord.handleRuntimeError>[0]> = [];
    handleCloneSessionEvent(
      {
        store: {} as never, idleTimeoutMs: 0, stuckTurnTimeoutMs: 0, sendRetryBaseMs: 10, maxConsecutiveSendFailures: 3,
        isClosing: () => true, resolveMainHandle: () => null, setCloneWorking: vi.fn(),
        wakeMainBot: () => false,
        hibernateEntry: vi.fn(async () => {}), onCloneIdle: vi.fn(), fallbackFromStaleResume: vi.fn(),
        terminateCloneWithNotice: vi.fn(async () => {}), postCloneNoticeAndWake: vi.fn(async () => {}),
        onRuntimeError: (info) => { runtimeErrors.push(info); },
      },
      {
        agentId: "bot_1", handle: "Elwira#8700#1", pinned: false, voucher: "v", session: {} as never,
        backendId: "devin", accountId: null, configuredModel: null, observedModel: null, ephemeralWorkDir: root,
        resumedFromSessionId: null, sessionEstablished: true, unsubscribe: vi.fn(), busy: true,
        steeringInFlight: false, steerReturnedWhileInFlight: false, inFlightReturnedSteerIds: new Set(),
        committedSteerReverts: [],
        workingReported: true, workingSince: null, turnStartedForCurrentSend: true, dirty: false,
        stopping: false, flushGen: 0, consecutiveSendFailures: 0, retryTimer: null, idleTimer: null,
        stuckTurnTimer: null, pendingCommit: null,
      },
      { type: "turn_failed", code: "devin.rate_limited", reason: "Reached free model rate limit. Try again in 10 minutes." },
    );
    expect(runtimeErrors).toHaveLength(1);
    await expect(cloneCoord.handleRuntimeError(runtimeErrors[0]!)).resolves.toBe(true);
    expect(cloneStore.getState("devin").activeAccountId).toBe("acc_d2");
  });

  it("raises per-pool concurrency to 6, caps global concurrency at 8, forwards force, and reports probe samples", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    for (let i = 1; i <= 7; i += 1) store.addOrUpdateAccount("agy", { id: `acc_agy_${i}`, label: `Agy ${i}` });
    for (let i = 1; i <= 5; i += 1) store.addOrUpdateAccount("claude", { id: `acc_cl_${i}`, label: `Claude ${i}` });
    for (let i = 1; i <= 5; i += 1) store.addOrUpdateAccount("codex", { id: `acc_cx_${i}`, label: `Codex ${i}` });

    let active = 0;
    let maxPerPool = 0;
    let maxGlobal = 0;
    const perPoolActive = new Map<string, number>();
    const forcedCalls: boolean[] = [];
    const samples: Array<{ pool: string; threw?: boolean; status: string | null }> = [];
    const observedCalls: Array<{ pool: string; id: string | null }> = [];
    const probedIds: Array<string | null> = [];

    let waveReleased = false;
    let releaseWave!: () => void;
    const waveGate = new Promise<void>((resolve) => { releaseWave = resolve; });

    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => nowMs,
      onQuotaObserved: (pool, id) => { observedCalls.push({ pool, id }); },
      probeQuota: async (pool, accountId, readOpts) => {
        forcedCalls.push(Boolean(readOpts.force));
        active += 1;
        maxGlobal = Math.max(maxGlobal, active);
        const poolCount = (perPoolActive.get(pool) ?? 0) + 1;
        perPoolActive.set(pool, poolCount);
        maxPerPool = Math.max(maxPerPool, poolCount);
        if (!waveReleased) {
          if (active >= 8) {
            waveReleased = true;
            releaseWave();
          } else {
            await waveGate;
          }
        }
        active -= 1;
        perPoolActive.set(pool, (perPoolActive.get(pool) ?? 1) - 1);
        nowMs += 5;
        if (accountId === "acc_cl_1") return null;
        if (accountId === "acc_cl_2") throw new Error("probe boom");
        return quotaWithRemaining(75);
      },
    });

    const recordSample = (s: { pool: string; observation: ProviderQuotaObservation | null; threw?: boolean }) => {
      samples.push({ pool: s.pool, threw: s.threw, status: s.observation?.status ?? null });
    };
    await Promise.all([
      coordinator.refreshPoolQuotas("agy", {
        force: true,
        onAccountProbed: (id) => { probedIds.push(id); },
        onProbeSample: recordSample,
      }),
      coordinator.refreshPoolQuotas("claude", { force: true, onProbeSample: recordSample }),
      coordinator.refreshPoolQuotas("codex", { force: true, onProbeSample: recordSample }),
    ]);

    expect(maxPerPool).toBeGreaterThan(3);
    expect(maxPerPool).toBeLessThanOrEqual(6);
    expect(maxGlobal).toBeLessThanOrEqual(8);
    expect(forcedCalls.every(Boolean)).toBe(true);
    expect(probedIds).toHaveLength(8);
    expect(samples).toContainEqual({ pool: "claude", threw: undefined, status: null });
    expect(samples).toContainEqual({ pool: "claude", threw: true, status: null });

    await coordinator.observeActiveQuota("claude", quotaWithRemaining(60));
    expect(observedCalls.some((c) => c.pool === "claude")).toBe(true);
  });

  it("upgrades queued non-force probes on force: true and starts fresh probe when non-force already started", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    for (let i = 1; i <= 9; i += 1) {
      store.addOrUpdateAccount("agy", { id: `acc_${i}`, label: `Acc ${i}` });
    }

    const gates = new Map<string, Array<{ force: boolean; resolve: (obs: ProviderQuotaObservation) => void }>>();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: (_pool, accountId, opts) =>
        new Promise<ProviderQuotaObservation>((resolve) => {
          const id = accountId ?? "default";
          const list = gates.get(id) ?? [];
          list.push({ force: Boolean(opts.force), resolve });
          gates.set(id, list);
        }),
    });

    // Saturate all 8 global probe slots with non-force probes (acc_1..acc_8)
    const fillers = Array.from({ length: 8 }, (_, idx) => coordinator.probeAccount("agy", `acc_${idx + 1}`));
    await vi.waitFor(() => {
      expect(gates.size).toBe(8);
    });

    // 1. acc_9 is queued behind the 8 active slots (!started); force: true upgrades it in place
    const queuedNonForce = coordinator.probeAccount("agy", "acc_9");
    const queuedUpgraded = coordinator.probeAccount("agy", "acc_9", { force: true });

    // 2. acc_1 is already started without force; force: true MUST start a new probe (and not reuse non-force)
    const startedForced = coordinator.probeAccount("agy", "acc_1", { force: true });

    // Release fillers 1..8 so acc_9 and forced acc_1 acquire slots
    for (let i = 1; i <= 8; i += 1) {
      gates.get(`acc_${i}`)![0]!.resolve(quotaWithRemaining(20 + i));
    }
    await Promise.all(fillers);

    await vi.waitFor(() => {
      expect(gates.get("acc_9")).toHaveLength(1);
      expect(gates.get("acc_1")).toHaveLength(2);
    });
    expect(gates.get("acc_9")![0]!.force).toBe(true);
    expect(gates.get("acc_1")![0]!.force).toBe(false);
    expect(gates.get("acc_1")![1]!.force).toBe(true);

    gates.get("acc_9")![0]!.resolve(quotaWithRemaining(91));
    gates.get("acc_1")![1]!.resolve(quotaWithRemaining(88));
    const [resNonForce, resUpgraded] = await Promise.all([queuedNonForce, queuedUpgraded]);
    expect(resUpgraded).toBe(resNonForce);
    expect(resUpgraded.minRemainingPercent).toBe(91);
    expect((await startedForced).minRemainingPercent).toBe(88);
  });

  it("throttles null and retryable backup errors for inactiveTtlMs in background paths unless retryErrors is set", async () => {
    const root = makeTmp();
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => nowMs });
    store.addOrUpdateAccount("codex", { id: "acc_null", label: "Null Backup" });
    store.addOrUpdateAccount("codex", { id: "acc_net", label: "Net Err Backup" });
    store.setPolicy("codex", { autoSwitchEnabled: true, switchThresholdPercent: 5 });

    const probeQuota = vi.fn(async (_pool: string, accountId: string | null) => {
      if (accountId === "acc_null") return null;
      return { status: "error", sourceEpoch: "E".repeat(22), code: "network", retryable: true } as const;
    });
    const coordinator = new AccountAutoSwitchCoordinator({ store, now: () => nowMs, probeQuota });

    // Warning-zone observeActiveQuota probes backups once, then throttles repeats within 60s inactiveTtlMs
    await coordinator.observeActiveQuota("codex-cli", quotaWithRemaining(12));
    expect(probeQuota).toHaveBeenCalledTimes(2);
    nowMs += 10_000;
    await coordinator.observeActiveQuota("codex-cli", quotaWithRemaining(11));
    expect(probeQuota).toHaveBeenCalledTimes(2);

    // Explicit retryErrors: true (used on Manage Accounts open) bypasses the 60s error/null cache
    await coordinator.probeAccount("codex", "acc_null", { retryErrors: true });
    await coordinator.probeAccount("codex", "acc_net", { retryErrors: true });
    expect(probeQuota).toHaveBeenCalledTimes(4);
  });

  it("fences stale probes against newer force probes and live observations without polluting cache or telemetry", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("agy", { id: "acc_1", label: "Acc 1" });
    store.addOrUpdateAccount("agy", { id: "acc_2", label: "Acc 2" });
    store.addOrUpdateAccount("agy", { id: "acc_3", label: "Acc 3" });

    type Gate = {
      resolve: (obs: ProviderQuotaObservation | null) => void;
      reject: (err: Error) => void;
    };
    const gates = new Map<string, Gate[]>();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: (_pool, accountId) =>
        new Promise<ProviderQuotaObservation | null>((resolve, reject) => {
          const id = accountId ?? "default";
          const list = gates.get(id) ?? [];
          list.push({ resolve, reject });
          gates.set(id, list);
        }),
    });

    const staleSamples: Array<{ pool: string; threw?: boolean }> = [];
    const oldAcc1 = coordinator.probeAccount("agy", "acc_1", {
      onProbeSample: (s) => { staleSamples.push({ pool: s.pool, threw: s.threw }); },
    });
    const oldAcc2 = coordinator.probeAccount("agy", "acc_2", {
      onProbeSample: (s) => { staleSamples.push({ pool: s.pool, threw: s.threw }); },
    });
    const oldAcc3 = coordinator.probeAccount("agy", "acc_3", {
      onProbeSample: (s) => { staleSamples.push({ pool: s.pool, threw: s.threw }); },
    });
    await vi.waitFor(() => {
      expect(gates.get("acc_1")).toHaveLength(1);
      expect(gates.get("acc_2")).toHaveLength(1);
      expect(gates.get("acc_3")).toHaveLength(1);
    });

    // Supersede acc_1 & acc_2 with force probes, and acc_3 with a live observation
    const forcedAcc1 = coordinator.probeAccount("agy", "acc_1", { force: true });
    const forcedAcc2 = coordinator.probeAccount("agy", "acc_2", { force: true });
    await vi.waitFor(() => {
      expect(gates.get("acc_1")).toHaveLength(2);
      expect(gates.get("acc_2")).toHaveLength(2);
    });
    gates.get("acc_1")![1]!.resolve(quotaWithRemaining(85));
    gates.get("acc_2")![1]!.resolve(quotaWithRemaining(90));
    await Promise.all([forcedAcc1, forcedAcc2]);
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(72), "acc_3");

    // Stale probes settle AFTER newer results with unauthorized, thrown error, and null
    gates.get("acc_1")![0]!.resolve({
      status: "error",
      sourceEpoch: "E".repeat(22),
      code: "unauthorized",
      retryable: false,
    });
    gates.get("acc_2")![0]!.reject(new Error("stale probe boom"));
    gates.get("acc_3")![0]!.resolve(null);
    await Promise.all([oldAcc1, oldAcc2, oldAcc3]);

    expect(coordinator.getCachedQuota("agy", "acc_1")?.minRemainingPercent).toBe(85);
    expect(coordinator.getCachedQuota("agy", "acc_2")?.minRemainingPercent).toBe(90);
    expect(coordinator.getCachedQuota("agy", "acc_3")?.minRemainingPercent).toBe(72);
    expect(store.list("agy").accounts.find((a) => a.id === "acc_1")?.signedOutAt).toBeUndefined();
    expect(staleSamples).toHaveLength(0);
  });

  it("prevents cleared or removed in-flight probes from leaking back into quotaCache or telemetry", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("agy", { id: "acc_del_ok", label: "Del Ok" });
    store.addOrUpdateAccount("agy", { id: "acc_del_err", label: "Del Err" });

    const gates = new Map<
      string,
      { resolve: (v: ProviderQuotaObservation | null) => void; reject: (e: Error) => void }
    >();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: (_pool, accountId) =>
        new Promise<ProviderQuotaObservation | null>((resolve, reject) => {
          gates.set(accountId ?? "default", { resolve, reject });
        }),
    });

    const samples: unknown[] = [];
    const pOk = coordinator.probeAccount("agy", "acc_del_ok", { onProbeSample: (s) => { samples.push(s); } });
    const pErr = coordinator.probeAccount("agy", "acc_del_err", { onProbeSample: (s) => { samples.push(s); } });
    await vi.waitFor(() => {
      expect(gates.has("acc_del_ok")).toBe(true);
      expect(gates.has("acc_del_err")).toBe(true);
    });

    await store.remove("agy", "acc_del_ok");
    coordinator.clearCachedQuota("agy", "acc_del_ok");
    await store.remove("agy", "acc_del_err");
    coordinator.clearCachedQuota("agy", "acc_del_err");

    gates.get("acc_del_ok")!.resolve(quotaWithRemaining(64));
    gates.get("acc_del_err")!.reject(new Error("ACCOUNT_NOT_FOUND"));
    await Promise.all([pOk, pErr]);

    expect(coordinator.getCachedQuota("agy", "acc_del_ok")).toBeNull();
    expect(coordinator.getCachedQuota("agy", "acc_del_err")).toBeNull();
    expect(samples).toHaveLength(0);
  });

  it("evicts superseded in-flight force probes on observeActiveQuota and clearCachedQuota", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("agy", { id: "acc_obs", label: "Obs" });
    store.addOrUpdateAccount("agy", { id: "acc_clr", label: "Clr" });

    const gates = new Map<string, Array<(obs: ProviderQuotaObservation) => void>>();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      probeQuota: (_pool, accountId) =>
        new Promise<ProviderQuotaObservation>((resolve) => {
          const id = accountId ?? "default";
          const list = gates.get(id) ?? [];
          list.push(resolve);
          gates.set(id, list);
        }),
    });

    // Branch A: force probe in-flight -> observeActiveQuota -> new force probe must launch fresh
    const staleObs = coordinator.probeAccount("agy", "acc_obs", { force: true });
    await vi.waitFor(() => { expect(gates.get("acc_obs")).toHaveLength(1); });
    await coordinator.observeActiveQuota("agy", quotaWithRemaining(70), "acc_obs");
    const freshObs = coordinator.probeAccount("agy", "acc_obs", { force: true });
    await vi.waitFor(() => { expect(gates.get("acc_obs")).toHaveLength(2); });

    gates.get("acc_obs")![1]!(quotaWithRemaining(94));
    gates.get("acc_obs")![0]!(quotaWithRemaining(11));
    const [freshObsRes] = await Promise.all([freshObs, staleObs]);
    expect(freshObsRes.minRemainingPercent).toBe(94);
    expect(coordinator.getCachedQuota("agy", "acc_obs")?.minRemainingPercent).toBe(94);

    // Branch B: force probe in-flight -> clearCachedQuota -> new force probe must launch fresh
    const staleClr = coordinator.probeAccount("agy", "acc_clr", { force: true });
    await vi.waitFor(() => { expect(gates.get("acc_clr")).toHaveLength(1); });
    coordinator.clearCachedQuota("agy", "acc_clr");
    const freshClr = coordinator.probeAccount("agy", "acc_clr", { force: true });
    await vi.waitFor(() => { expect(gates.get("acc_clr")).toHaveLength(2); });

    gates.get("acc_clr")![1]!(quotaWithRemaining(89));
    gates.get("acc_clr")![0]!(quotaWithRemaining(22));
    const [freshClrRes] = await Promise.all([freshClr, staleClr]);
    expect(freshClrRes.minRemainingPercent).toBe(89);
    expect(coordinator.getCachedQuota("agy", "acc_clr")?.minRemainingPercent).toBe(89);
  });

  it("never triggers account cooldown or auto-switch on codex.unsupported_model", async () => {
    const root = makeTmp();
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root });
    store.addOrUpdateAccount("codex", { id: "acc_alt", label: "Alt" });
    store.setPolicy("codex", { autoSwitchEnabled: true, switchThresholdPercent: 5 });
    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      onAccountSwitched,
      probeQuota: async () => quotaWithRemaining(80),
    });

    await expect(coordinator.handleRuntimeError({
      backendId: "codex-cli",
      code: "codex.unsupported_model",
      message: "The 'o3-pro' model is not supported when using Codex with a ChatGPT account. Choose a supported model in Bot Settings.",
      accountId: null,
    })).resolves.toBe(false);
    expect(store.getState("codex").activeAccountId).toBeNull();
    expect(store.getState("codex").defaultCooldownUntil).toBeUndefined();
    expect(onAccountSwitched).not.toHaveBeenCalled();
  });

  it("custom-endpoint clone 429 never poisons host OAuth auto-switch; OAuth clone forwards resetsAt", async () => {
    const { handleCloneSessionEvent } = await import("../clones/runtime-events.js");
    const root = makeTmp();
    const fixedNow = Date.parse("2026-12-31T18:00:00.000Z");
    const store = new AccountStore({ alookHome: join(root, ".alook"), hostHomeDir: root, now: () => fixedNow });
    store.addOrUpdateAccount("claude", { id: "acc_c1", label: "Claude Alt" });
    store.setPolicy("claude", { autoSwitchEnabled: true, switchThresholdPercent: 5 });
    const onAccountSwitched = vi.fn();
    const coordinator = new AccountAutoSwitchCoordinator({
      store,
      now: () => fixedNow,
      onAccountSwitched,
      probeQuota: async () => quotaWithRemaining(80),
    });
    type ObservedErr = Parameters<typeof coordinator.handleRuntimeError>[0] & { agentId: string };
    const observedErrors: ObservedErr[] = [];
    const host = {
      store: {} as never,
      idleTimeoutMs: 0,
      stuckTurnTimeoutMs: 0,
      sendRetryBaseMs: 10,
      maxConsecutiveSendFailures: 3,
      isClosing: () => true,
      resolveMainHandle: () => null,
      setCloneWorking: vi.fn(),
      wakeMainBot: () => false,
      hibernateEntry: vi.fn(async () => {}),
      onCloneIdle: vi.fn(),
      fallbackFromStaleResume: vi.fn(),
      terminateCloneWithNotice: vi.fn(async () => {}),
      postCloneNoticeAndWake: vi.fn(async () => {}),
      onRuntimeError: (info: ObservedErr) => {
        observedErrors.push(info);
      },
    };
    const makeEntry = (hasCustomEndpoint: boolean) => ({
      agentId: "bot_1",
      handle: hasCustomEndpoint ? "Custom#0001#1" : "OAuth#0001#2",
      pinned: false,
      voucher: "v",
      session: {} as never,
      backendId: "claude" as const,
      accountId: null,
      ...(hasCustomEndpoint ? { hasCustomEndpoint: true } : {}),
      configuredModel: null,
      observedModel: null,
      ephemeralWorkDir: root,
      resumedFromSessionId: null,
      sessionEstablished: true,
      unsubscribe: vi.fn(),
      busy: true,
      steeringInFlight: false,
      steerReturnedWhileInFlight: false,
      inFlightReturnedSteerIds: new Set<string>(),
      committedSteerReverts: [],
      workingReported: false,
      workingSince: null,
      turnStartedForCurrentSend: true,
      dirty: false,
      stopping: false,
      flushGen: 0,
      consecutiveSendFailures: 0,
      retryTimer: null,
      idleTimer: null,
      stuckTurnTimer: null,
      pendingCommit: null,
    });

    // 1. Custom-endpoint Claude clone 429 forwards hasCustomEndpoint: true -> zero auto-switch / zero cooldown!
    handleCloneSessionEvent(host, makeEntry(true), {
      type: "turn_failed",
      code: "claude.rate_limit",
      reason: "HTTP 429 custom endpoint throttled",
      resetsAt: "2026-12-31T19:00:00.000Z",
    });
    expect(observedErrors).toHaveLength(1);
    expect(observedErrors[0]).toMatchObject({
      backendId: "claude",
      hasCustomEndpoint: true,
      resetsAt: "2026-12-31T19:00:00.000Z",
    });
    await expect(coordinator.handleRuntimeError(observedErrors[0]!)).resolves.toBe(false);
    expect(store.getState("claude").activeAccountId).toBeNull();
    expect(store.getState("claude").defaultCooldownUntil).toBeUndefined();
    expect(onAccountSwitched).not.toHaveBeenCalled();

    // 2. Managed OAuth Claude clone 429 forwards explicit hasCustomEndpoint: false + resetsAt!
    handleCloneSessionEvent(host, makeEntry(false), {
      type: "turn_failed",
      code: "claude.rate_limit",
      reason: "HTTP 429 quota exceeded",
      resetsAt: "2026-12-31T19:30:00.000Z",
    });
    expect(observedErrors).toHaveLength(2);
    expect(observedErrors[1]!.hasCustomEndpoint).toBe(false);
    expect(observedErrors[1]!.resetsAt).toBe("2026-12-31T19:30:00.000Z");

    // P1-1: managed-OAuth override clone under a custom-endpoint parent MUST cool down pool scope, NOT parent agent!
    const cooldown = new WakeCooldownController({
      now: () => fixedNow,
      resolveScope: (agentId) => (
        agentId === "bot_1"
          ? { backendId: "claude", accountId: null, hasCustomEndpoint: true }
          : { backendId: "claude", accountId: null, hasCustomEndpoint: false }
      ),
    });
    expect(isCustomEndpointConfig({ provider: { kind: "custom_endpoint" } } as never)).toBe(true);
    cooldown.observeRuntimeError(observedErrors[1]!);
    expect(cooldown.canRunBackgroundWake("bot_1", "local_trigger")).toBe(true);
    expect(cooldown.canRunBackgroundWake("bot_sibling_oauth", "local_trigger")).toBe(false);

    await expect(coordinator.handleRuntimeError(observedErrors[1]!)).resolves.toBe(true);
    expect(store.getState("claude").activeAccountId).toBe("acc_c1");
    expect(store.getState("claude").defaultCooldownUntil).toBe("2026-12-31T19:30:00.000Z");
    expect(onAccountSwitched).toHaveBeenCalledTimes(1);
  });
});
