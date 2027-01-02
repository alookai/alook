import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  AUTH_WAKE_COOLDOWN_CEILING_MS,
  DIRECT_WAKE_PROBE_INTERVAL_MS,
  isCustomEndpointConfig,
  RESET_HINT_BUFFER_MS,
  SERVER_OVERLOADED_BACKOFF_MS,
  SPAWN_FAILURE_BACKOFF_MS,
  SPAWN_RAPID_FAILURE_WINDOW_MS,
  WAKE_COOLDOWN_BACKOFF_MS,
  WakeCooldownController,
} from "./wake-cooldown.js";
import { OpTelemetryBuffer } from "../telemetry/op-telemetry-buffer.js";
import { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import { RunningLivenessReminder } from "./running-liveness-reminder.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import { AgentRouter } from "../manager/agent-router.js";
import { LocalMachineService } from "./local-machine-service.js";
import { AgentProcessManager, type DaemonAgentSession } from "../manager/manager-runtime.js";
import { WakeCoordinator } from "../manager/wake-coordinator.js";
import { createDaemonRecovery } from "./daemon-recovery.js";
import { createDaemonWakeCooldown } from "./daemon-manager-wiring.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WakeCooldownController", () => {
  it("arms cooldown using Claude reset hint + buffer, shares across managed pool, and isolates custom endpoints", () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const scopes: Record<
      string,
      { backendId: BuiltinBackendId; accountId: string | null; hasCustomEndpoint: boolean }
    > = {
      bot_a: { backendId: "claude", accountId: "acc_1", hasCustomEndpoint: false },
      bot_b: { backendId: "claude", accountId: "acc_1", hasCustomEndpoint: false },
      bot_custom: { backendId: "claude", accountId: null, hasCustomEndpoint: true },
      bot_other: { backendId: "claude", accountId: "acc_2", hasCustomEndpoint: false },
    };
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const cooldown = new WakeCooldownController({
      resolveScope: (id) => scopes[id] ?? { backendId: null, accountId: null, hasCustomEndpoint: false },
      now: () => nowMs,
      log,
    });

    const armed = cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "You've hit your limit · resets 3pm (UTC)",
      accountId: "acc_1",
    });
    expect(armed?.kind).toBe("usage_limit");
    expect(armed?.untilMs).toBe(Date.parse("2026-04-01T15:00:00.000Z") + RESET_HINT_BUFFER_MS);

    // Sibling on the same managed account pool is protected immediately
    expect(cooldown.canRunBackgroundWake("bot_a", "cloud_schedule")).toBe(false);
    expect(cooldown.canRunBackgroundWake("bot_b", "maintain_idle_memory")).toBe(false);
    // Custom-endpoint bot and different account are strictly isolated
    expect(cooldown.canRunBackgroundWake("bot_custom", "cloud_schedule")).toBe(true);
    expect(cooldown.canRunBackgroundWake("bot_other", "cloud_schedule")).toBe(true);

    // Custom-endpoint bot hitting a limit does not poison managed pool bots
    cooldown.observeRuntimeError({
      agentId: "bot_custom",
      backendId: "claude",
      code: "claude.rate_limited",
      message: "API Error: 429 rate limited",
      accountId: null,
      hasCustomEndpoint: true,
    });
    expect(cooldown.canRunBackgroundWake("bot_custom", "local_trigger")).toBe(false);
    expect(cooldown.canRunBackgroundWake("bot_other", "local_trigger")).toBe(true);

    // After reset + buffer elapses, background wakes resume
    nowMs = Date.parse("2026-04-01T15:00:10.000Z");
    expect(cooldown.canRunBackgroundWake("bot_a", "cloud_schedule")).toBe(true);
    expect(cooldown.canRunBackgroundWake("bot_b", "maintain_idle_memory")).toBe(true);
  });

  it("escalates bounded fallback backoff [5m, 15m, 30m, 60m] and resets on successful turn", () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: null, hasCustomEndpoint: false }),
      now: () => nowMs,
    });

    for (const expectedMs of [...WAKE_COOLDOWN_BACKOFF_MS, WAKE_COOLDOWN_BACKOFF_MS.at(-1)!]) {
      const entry = cooldown.observeRuntimeError({
        agentId: "bot_1",
        backendId: "claude",
        code: "claude.rate_limited",
        message: "API Error: 429 rate limited",
      });
      expect(entry?.untilMs).toBe(nowMs + expectedMs);
      nowMs += expectedMs;
    }

    cooldown.observeTurnSuccess("bot_1");
    const resetEntry = cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "claude.rate_limited",
      message: "API Error: 429 rate limited",
    });
    expect(resetEntry?.untilMs).toBe(nowMs + WAKE_COOLDOWN_BACKOFF_MS[0]);
  });

  it("latches auth cooldown with 6h ceiling and clears on pool login/switch or agent clear", () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const cooldown = new WakeCooldownController({
      resolveScope: (id) => (
        id === "bot_grok"
          ? { backendId: "grok", accountId: null, hasCustomEndpoint: false }
          : { backendId: "claude", accountId: null, hasCustomEndpoint: false }
      ),
      now: () => nowMs,
    });

    const claudeAuth = cooldown.observeRuntimeError({
      agentId: "bot_claude",
      backendId: "claude",
      code: "claude.unauthorized",
      message: "Not logged in · Please run /login",
    });
    expect(claudeAuth?.kind).toBe("auth");
    expect(claudeAuth?.untilMs).toBe(nowMs + AUTH_WAKE_COOLDOWN_CEILING_MS);
    expect(cooldown.canRunBackgroundWake("bot_claude", "follow_watchdog")).toBe(false);

    cooldown.clearPool("claude", "other_acc");
    expect(cooldown.canRunBackgroundWake("bot_claude", "follow_watchdog")).toBe(false);
    cooldown.clearPool("claude");
    expect(cooldown.canRunBackgroundWake("bot_claude", "follow_watchdog")).toBe(true);

    const grokAuth = cooldown.observeRuntimeError({
      agentId: "bot_grok",
      backendId: "grok",
      code: "authentication_required",
      message: "Grok authentication failed; run `grok login` and retry",
    });
    expect(grokAuth?.kind).toBe("auth");
    expect(cooldown.canRunBackgroundWake("bot_grok", "marked_reconnect")).toBe(false);

    cooldown.clearAgent("bot_grok");
    expect(cooldown.canRunBackgroundWake("bot_grok", "marked_reconnect")).toBe(true);

    expect(isCustomEndpointConfig({
      version: 1,
      runtime: "claude",
      provider: { kind: "custom", baseUrl: "https://x", apiKey: "k" },
    } as never)).toBe(true);
    expect(isCustomEndpointConfig({
      version: 1,
      runtime: "claude",
      provider: { kind: "default" },
    } as never)).toBe(false);
  });

  it("falls back to cached quota reset timestamp and ignores non-limit/non-auth errors", () => {
    const nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const cachedReset = "2026-04-01T14:30:00.000Z";
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: "acc_1", hasCustomEndpoint: false }),
      getCachedQuotaResetAt: () => cachedReset,
      now: () => nowMs,
    });

    expect(cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "claude.result_error",
      message: "Unexpected tool JSON",
    })).toBeNull();

    const armed = cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "Usage limit exceeded",
    });
    expect(armed?.untilMs).toBe(Date.parse(cachedReset) + RESET_HINT_BUFFER_MS);
  });
});

describe("Daemon background-wake cooldown gates", () => {
  it("suppresses ChannelFollowWatchdog during cooldown even after incoming channel chatter", async () => {
    let nowMs = 1_000;
    let cooledDown = true;
    const timers: Array<{ cb: () => void; delay: number }> = [];
    const deliver = vi.fn().mockReturnValue(true);
    const watchdog = new ChannelFollowWatchdog({
      canDeliver: () => !cooledDown,
      deliver,
      scheduleMs: [100, 200],
      now: () => nowMs,
      setTimer: (cb, delay) => {
        timers.push({ cb, delay });
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "following", channel: "/srv/ch" });
    // Incoming channel chatter clears pausedByError, but cooldown still gates delivery
    watchdog.observeIncomingChannelMessage("bot_1", "/srv/ch");
    nowMs += 100;
    const firstTimer = timers.pop()!;
    await firstTimer.cb();
    expect(deliver).not.toHaveBeenCalled();
    expect(watchdog.isPausedByError("bot_1")).toBe(false);

    // Once cooldown clears, reminder delivers normally
    cooledDown = false;
    nowMs += 100;
    const nextTimer = timers.pop()!;
    await nextTimer.cb();
    expect(deliver).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("suppresses RunningLivenessReminder during cooldown without counting delivery errors", async () => {
    let nowMs = 10_000;
    let cooledDown = true;
    const timers: Array<() => void> = [];
    const deliver = vi.fn().mockReturnValue(true);
    let activity = { parentRunning: false, hasWorkingClones: true };
    const reminder = new RunningLivenessReminder({
      getActivity: () => activity,
      canDeliver: () => !cooledDown,
      deliver,
      intervalMs: 1_000,
      now: () => nowMs,
      setTimer: (cb) => {
        timers.push(cb);
        return timers.length as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
    });

    reminder.observeActivity("bot_1", true);
    nowMs += 1_000;
    await timers.shift()!();
    expect(deliver).not.toHaveBeenCalled();
    expect(timers.length).toBeGreaterThan(0);

    cooledDown = false;
    nowMs += 1_000;
    await timers.shift()!();
    expect(deliver).toHaveBeenCalledTimes(1);

    // Also gates turn-boundary flush (observeMainIdle) during cooldown without counting errors.
    cooledDown = true;
    activity = { parentRunning: true, hasWorkingClones: false };
    nowMs += 1_000;
    await timers.shift()!();
    expect(deliver).toHaveBeenCalledTimes(1);
    activity = { parentRunning: false, hasWorkingClones: false };
    reminder.observeMainIdle("bot_1", false);
    await Promise.resolve();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(reminder.isTracking("bot_1")).toBe(false);
    reminder.stop();
  });

  it("skips LocalTriggerManager scheduled ticks during cooldown without auto-pausing while keeping manual runNow working", async () => {
    const root = makeTmp("alook-trigger-cooldown-");
    let cooledDown = true;
    const deliverWake = vi.fn().mockResolvedValue(true);
    const mgr = new LocalTriggerManager({
      stateRootDir: root,
      workdirFor: () => root,
      canDeliverScheduledWake: () => !cooledDown,
      deliverWake,
      maxConsecutiveFailures: 2,
    });
    const summary = mgr.add("bot_1", {
      name: "check",
      intervalSec: 60,
      source: 'export default async function () { return { fire: true, prompt: "ping" }; }',
      start: true,
    });
    try {
      // Periodic scheduled ticks skipped cleanly with 0 failures and trigger still enabled
      await mgr.runScheduledTick("bot_1", summary.id);
      await mgr.runScheduledTick("bot_1", summary.id);
      expect(deliverWake).not.toHaveBeenCalled();
      const afterSkip = mgr.status("bot_1", summary.id);
      expect("trigger" in afterSkip && afterSkip.trigger.consecutiveFailures).toBe(0);
      expect("trigger" in afterSkip && afterSkip.trigger.enabled).toBe(true);

      // Manual runNow bypasses scheduled cooldown gate (even while trigger is running)
      mgr.runNow("bot_1", summary.id);
      await vi.waitFor(() => {
        expect(deliverWake).toHaveBeenCalledTimes(1);
      }, { timeout: 5_000 });
    } finally {
      await mgr.stopAll();
    }
  });

  it("suppresses schrun_ cloud schedules in AgentRouter while keeping human agent:wake allowed and clearing on reset/config", async () => {
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: null, hasCustomEndpoint: false }),
    });
    cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "You've hit your limit",
    });

    const delivered: Array<{ agentId: string; id?: string }> = [];
    const manager = {
      register: vi.fn(),
      deliver: vi.fn((agentId: string, msg: { id?: string }) => {
        delivered.push({ agentId, id: msg.id });
        return true;
      }),
      resetSession: vi.fn().mockResolvedValue(undefined),
      switchModel: vi.fn().mockResolvedValue(undefined),
      updateRuntimeConfig: vi.fn().mockResolvedValue("applied"),
      stop: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      hasLiveSession: vi.fn().mockReturnValue(false),
    };
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const channel = {
      onCommand: (cb: (cmd: unknown) => void | Promise<void>) => { onCmd = cb; },
      onOpen: () => {},
      onReconnect: () => {},
      sendReady: () => {},
      reportReady: vi.fn().mockResolvedValue(undefined),
      reportWakeAck: vi.fn().mockResolvedValue(undefined),
    };
    const machineService = new LocalMachineService({
      runtimeReport: [{ id: "claude", status: "healthy", version: "2.1.0" }],
    });

    const router = new AgentRouter({
      manager: manager as never,
      channel: channel as never,
      runtimeReport: [{ id: "claude", status: "healthy", version: "2.1.0" }],
      machineService,
      canDeliverScheduledEvent: (agentId) => cooldown.canRunBackgroundWake(agentId, "cloud_schedule"),
      onAgentConfigOrReset: (agentId) => cooldown.clearAgent(agentId),
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();

    const baseConfig = { version: 1, runtime: "claude", model: { kind: "default" }, mode: "default" };

    // Cloud schedule (schrun_*) is suppressed
    await onCmd({
      type: "agent:event",
      agentId: "bot_1",
      launchId: "schrun_123",
      config: baseConfig,
      prompt: "scheduled check",
    });
    expect(manager.deliver).not.toHaveBeenCalled();

    // Explicit human agent:wake still passes through
    await onCmd({
      type: "agent:wake",
      agentId: "bot_1",
      launchId: "wake_human_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.dm/alice#1234", latestSeq: 1 },
    });
    expect(manager.deliver).toHaveBeenCalledTimes(1);

    // Non-schedule agent:event (e.g. onboarding/welcome) still passes through
    await onCmd({
      type: "agent:event",
      agentId: "bot_1",
      launchId: "welcome_1",
      config: baseConfig,
      prompt: "welcome",
    });
    expect(manager.deliver).toHaveBeenCalledTimes(2);

    // Owner reset / model_switch / runtime_config_update clears per-agent cooldown
    await onCmd({
      type: "agent:runtime_config_update",
      agentId: "bot_1",
      config: baseConfig,
    });
    expect(manager.updateRuntimeConfig).toHaveBeenCalledTimes(1);
  });

  it("gates maintain_idle_memory via canRunBackgroundWake and forwards authentication_required spawn errors", async () => {
    const errors: Array<{ code: string; message: string }> = [];
    const runtimeErrors: Array<{ agentId: string; code: string; message: string }> = [];
    const failingSession = {
      backend: "grok",
      sessionInstanceId: "inst_grok_1",
      events: {
        maxBufferedBytes: 4_194_304,
        async *[Symbol.asyncIterator]() {},
      },
      closed: Promise.resolve({
        outcome: "failed_to_start" as const,
        requested: false as const,
        error: {
          category: "authentication" as const,
          code: "authentication_required",
          message: "Grok authentication failed; run `grok login` and retry",
          retryable: false,
        },
        cleanup: { status: "released" as const },
      }),
      start: async () => ({ status: "accepted" as const, delivery: "prompt" as const, commandId: "c1", turnId: "t1" }),
      send: async () => ({ status: "rejected" as const, reason: "closed" as const }),
      interrupt: async () => ({ status: "closed" as const }),
      stop: async () => ({ status: "accepted" as const, requestId: "r1" }),
      snapshot: () => ({ state: "closed", diagnostics: { turnSilence: {} } }),
    };

    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "grok" }) as never,
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }) as never,
      sessionFactory: () => failingSession as unknown as DaemonAgentSession,
      onBotAuditEvent: (_agentId, event) => {
        if (event.kind === "error") errors.push({ code: event.payload.code, message: event.payload.message });
      },
      onRuntimeError: (info) => {
        runtimeErrors.push({ agentId: info.agentId, code: info.code, message: info.message });
      },
      canRunBackgroundWake: () => false,
    });

    try {
      mgr.register("bot_grok", {
        runtimeConfig: { version: 1, runtime: "grok", model: { kind: "default" }, mode: "default" } as never,
      });
      mgr.deliver("bot_grok", { id: "m1", text: "hello" });

      await vi.waitFor(() => {
        expect(errors).toEqual([{
          code: "authentication_required",
          message: "Grok authentication failed; run `grok login` and retry",
        }]);
      });
      expect(runtimeErrors).toEqual([{
        agentId: "bot_grok",
        code: "authentication_required",
        message: "Grok authentication failed; run `grok login` and retry",
      }]);
    } finally {
      await mgr.stopAll();
    }
  });

  it("suppresses maintain_idle_memory effect during cooldown and gates DaemonRecovery interrupted_turn/marked_reconnect", async () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const sends: string[] = [];
    let emitEvent!: (ev: unknown) => void;
    let closeResolve!: (res: unknown) => void;
    const closed = new Promise((r) => { closeResolve = r; });
    const queue: unknown[] = [];
    let wakeIter: (() => void) | null = null;
    const session = {
      backend: "claude",
      sessionInstanceId: "inst_mem_1",
      events: {
        maxBufferedBytes: 4_194_304,
        async *[Symbol.asyncIterator]() {
          while (true) {
            if (queue.length > 0) {
              const item = queue.shift();
              if (item === null) return;
              yield item;
            } else {
              await new Promise<void>((r) => { wakeIter = r; });
            }
          }
        },
      },
      closed,
      start: async (msg: { text: string; id: string }) => {
        sends.push(msg.text);
        emitEvent({
          type: "session_started",
          sessionInstanceId: "inst_mem_1",
          backendSessionId: "s_mem",
          sequence: 1,
          at: nowMs,
        });
        emitEvent({
          type: "turn_started",
          sessionInstanceId: "inst_mem_1",
          turnId: "t1",
          commandIds: [msg.id],
          sequence: 2,
          at: nowMs,
        });
        emitEvent({
          type: "turn_completed",
          sessionInstanceId: "inst_mem_1",
          turnId: "t1",
          commandIds: [msg.id],
          result: { outcome: "success", backendSessionId: "s_mem" },
          sequence: 3,
          at: nowMs,
        });
        return { status: "accepted" as const, delivery: "prompt" as const, commandId: msg.id, turnId: "t1" };
      },
      send: async (msg: { text: string; id: string }) => {
        sends.push(msg.text);
        return { status: "accepted" as const, delivery: "prompt" as const, commandId: msg.id, turnId: "t2" };
      },
      interrupt: async () => ({ status: "not_running" as const }),
      stop: async () => {
        queue.push(null);
        wakeIter?.();
        closeResolve({ outcome: "stopped", requested: true, cleanup: { status: "released" } });
        return { status: "accepted" as const, requestId: "stop_1" };
      },
      snapshot: () => ({ state: "idle", diagnostics: { turnSilence: {} } }),
    };
    emitEvent = (ev) => {
      queue.push(ev);
      wakeIter?.();
      wakeIter = null;
    };

    let allowMaintenance = false;
    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "claude" }) as never,
      baseContextFor: (agentId) => ({ agentId, workingDirectory: "/tmp" }) as never,
      sessionFactory: () => session as unknown as DaemonAgentSession,
      now: () => nowMs,
      idleTimeoutMs: 10 * 60 * 60_000,
      idleResetTimeoutMs: 60_000,
      tickIntervalMs: 60_000,
      canRunBackgroundWake: () => allowMaintenance,
    });
    const cfg = { version: 1, runtime: "claude", model: { kind: "default" }, mode: "default" } as never;
    mgr.register("bot_mem", { runtimeConfig: cfg });
    mgr.deliver("bot_mem", { id: "real_1", text: "hi" });
    await vi.waitFor(() => expect(mgr.snapshot().agents.bot_mem?.idleSince).not.toBeNull());

    // Advance past idleResetTimeoutMs: maintain_idle_memory is suppressed when canRunBackgroundWake returns false
    nowMs += 120_000;
    (mgr as unknown as { dispatch: (ev: { type: "tick"; nowMs: number }) => void }).dispatch({ type: "tick", nowMs });
    expect(sends).toEqual(["hi"]);

    // Verify createDaemonWakeCooldown scope resolution & cached quota fallback
    const wiredCooldown = createDaemonWakeCooldown({
      botSync: { getBot: () => ({ runtime: "claude", name: "Bot", discriminator: "0001" }) },
      accountCoordinator: { getCachedQuota: () => ({ earliestResetAt: "2026-04-01T15:00:00.000Z" }) },
      getManager: () => mgr,
      activeAccountIdFor: () => null,
      now: () => nowMs,
      log: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) } as never,
    });
    wiredCooldown.observeRuntimeError({
      agentId: "bot_mem",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "Usage limit exceeded",
    });
    expect(wiredCooldown.canRunBackgroundWake("bot_mem", "maintain_idle_memory")).toBe(false);

    // Verify DaemonRecovery skips interrupted_turn and marked_reconnect during cooldown
    const daemonDir = makeTmp("alook-recovery-cooldown-");
    const deliveredRecovery: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ markedBotIds: ["bot_mem"] }), { status: 200 }),
    ) as never;
    try {
      const recovery = createDaemonRecovery({
        serverUrl: "http://127.0.0.1:1",
        machineKey: "mk_test",
        daemonDir,
        stopSignal: new AbortController().signal,
        log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never,
        botSync: {
          coldStartWarmup: async () => true,
          hasBot: () => true,
          getBot: () => ({ runtime: "claude" }),
          ensureBotEnrolled: async () => "rk",
          ensureBotRuntime: async () => {},
          listBotIds: () => ["bot_mem"],
        } as never,
        isStopping: () => false,
        getManager: () => ({
          snapshot: () => ({ agents: {} }),
          hasLiveSession: () => false,
          register: () => {},
          deliver: (_id: string, msg: { text: string }) => {
            deliveredRecovery.push(msg.text);
            return true;
          },
          interruptedTurns: () => [{ agentId: "bot_mem", sessionId: "s_old" }],
        }) as never,
        canDeliverBackgroundWake: () => false,
        now: () => nowMs,
      });
      recovery.snapshotInterruptedTurnsForShutdown({
        interruptedTurns: () => [{ agentId: "bot_mem", sessionId: "s_old" }],
      } as never);
      await recovery.restoreLocalWork({ isInitialConnect: false, disconnectedDurationMs: 5 * 60_000 });
      expect(deliveredRecovery).toEqual([]);
    } finally {
      globalThis.fetch = origFetch;
      await mgr.stopAll();
    }
  });

  it("arms per-agent spawn_failure backoff on definitive OS EPERM and rapid failed_to_start without affecting siblings or codex.unsupported_model", async () => {
    let nowMs = Date.parse("2026-12-31T03:00:00.000Z");
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_1", hasCustomEndpoint: false }),
      now: () => nowMs,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });

    // codex.unsupported_model is non-retryable configuration error -> never arms wake cooldown
    expect(cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.unsupported_model",
      message: "The 'o3-pro' model is not supported when using Codex with a ChatGPT account. Choose a supported model in Bot Settings.",
    })).toBeNull();
    expect(cooldown.canRunBackgroundWake("bot_a", "cloud_schedule")).toBe(true);

    // Single generic failed_to_start without definitive errno does not arm yet
    expect(cooldown.observeRuntimeError({
      agentId: "bot_generic",
      backendId: "codex-cli",
      code: "failed_to_start",
      message: "Launch failed (failed_to_start)",
    })).toBeNull();
    // Second rapid generic failed_to_start within 60s arms per-agent backoff
    nowMs += SPAWN_RAPID_FAILURE_WINDOW_MS - 1_000;
    const rapidArmed = cooldown.observeRuntimeError({
      agentId: "bot_generic",
      backendId: "codex-cli",
      code: "failed_to_start",
      message: "Launch failed (failed_to_start)",
    });
    expect(rapidArmed).toMatchObject({ kind: "spawn_failure", code: "failed_to_start", consecutiveFailures: 1 });
    expect(cooldown.canRunBackgroundWake("bot_generic", "local_trigger")).toBe(false);
    expect(cooldown.canRunBackgroundWake("bot_sibling", "local_trigger")).toBe(true);

    // Definitive OS EPERM arms immediately and escalates [15s, 60s, 5m, 15m] strictly per-agent
    for (let i = 0; i < SPAWN_FAILURE_BACKOFF_MS.length; i += 1) {
      const entry = cooldown.observeRuntimeError({
        agentId: "bot_win",
        backendId: "codex-cli",
        code: "failed_to_start",
        message: "Failed to start runtime (stage=supervisor_powershell, errno=EPERM)",
        spawnStage: "supervisor_powershell",
        errno: "EPERM",
      });
      expect(entry?.kind).toBe("spawn_failure");
      expect(entry?.untilMs).toBe(nowMs + SPAWN_FAILURE_BACKOFF_MS[i]!);
      expect(cooldown.canRunBackgroundWake("bot_win", "cloud_schedule")).toBe(false);
      // Sibling on the exact same backend/account is strictly unaffected
      expect(cooldown.canRunBackgroundWake("bot_sibling", "cloud_schedule")).toBe(true);
    }

    // Turn success and clearAgent clear both active cooldown and rapid failure window
    cooldown.observeTurnSuccess("bot_win");
    expect(cooldown.canRunBackgroundWake("bot_win", "cloud_schedule")).toBe(true);
    cooldown.clearAgent("bot_generic");
    expect(cooldown.canRunBackgroundWake("bot_generic", "local_trigger")).toBe(true);

    // agent_cli_missing arms per-agent background-wake cooldown and clears on observeTurnSuccess
    const cliCooldownOps: Array<{ name: string; surface?: string; outcome?: string; errorCode?: string }> = [];
    const cliCooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: null, hasCustomEndpoint: false }),
      onOpTelemetry: (ev) => {
        cliCooldownOps.push({
          name: ev.name,
          surface: ev.surface,
          outcome: ev.outcome,
          errorCode: ev.errorCode,
        });
      },
      now: () => nowMs,
    });
    expect(cliCooldown.observeRuntimeError({
      agentId: "bot_cli",
      backendId: "codex-cli",
      code: "agent_cli_missing",
      message: "Daemon CLI entrypoint is missing on disk.",
    })).toBeNull();
    expect(cliCooldown.canRunBackgroundWake("bot_cli", "cloud_schedule")).toBe(true);
    const cliArmed = cliCooldown.observeRuntimeError({
      agentId: "bot_cli",
      backendId: "codex-cli",
      code: "agent_cli_missing",
      message: "Daemon CLI entrypoint is missing on disk.",
    });
    expect(cliArmed).toMatchObject({
      kind: "spawn_failure",
      code: "agent_cli_missing",
      untilMs: nowMs + SPAWN_FAILURE_BACKOFF_MS[0]!,
    });
    expect(cliCooldown.canRunBackgroundWake("bot_cli", "cloud_schedule")).toBe(false);
    expect(cliCooldown.canRunBackgroundWake("bot_cli", "local_trigger")).toBe(false);
    expect(cliCooldown.canRunBackgroundWake("bot_other", "cloud_schedule")).toBe(true);
    expect(cliCooldownOps).toEqual([
      { name: "daemon.wake_cooldown", surface: "codex-cli", outcome: "error", errorCode: "agent_cli_missing" },
      { name: "daemon.wake_cooldown", surface: "cloud_schedule", outcome: "cancelled", errorCode: "spawn_failure" },
      { name: "daemon.wake_cooldown", surface: "local_trigger", outcome: "cancelled", errorCode: "spawn_failure" },
    ]);
    cliCooldown.observeTurnSuccess("bot_cli");
    expect(cliCooldown.canRunBackgroundWake("bot_cli", "cloud_schedule")).toBe(true);

    // End-to-end manager teardown check: failed_to_start details -> telemetry, audit, and cooldown arming
    const opEvents: Array<{ errorCode?: string; target?: string }> = [];
    const auditEvents: Array<{ kind: string; payload: { code?: string } }> = [];
    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }) as never,
      baseContextFor: (agentId) => ({ agentId, workingDirectory: tmpdir() }),
      onOpTelemetry: (ev) => { opEvents.push({ errorCode: ev.errorCode, target: ev.target }); },
      onBotAuditEvent: (_id, ev) => { auditEvents.push(ev as never); },
      onRuntimeError: (info) => { cooldown.observeRuntimeError(info); },
      sessionFactory: () => {
        const closedResult = {
          outcome: "failed_to_start" as const,
          requested: false as const,
          error: {
            category: "process" as const,
            code: "failed_to_start",
            message: "Failed to start runtime (stage=supervisor_powershell, errno=EPERM)",
            retryable: false,
            details: { spawnStage: "supervisor_powershell", errno: "EPERM" },
          },
          cleanup: { status: "released" as const },
        };
        const session = {
          backend: "codex-cli",
          sessionInstanceId: "si_eperm",
          events: (async function* () {
            yield {
              sequence: 1,
              sessionInstanceId: "si_eperm",
              at: nowMs,
              type: "session_failed",
              error: closedResult.error,
            };
            yield {
              sequence: 2,
              sessionInstanceId: "si_eperm",
              at: nowMs,
              type: "session_closed",
              result: closedResult,
            };
          })() as never,
          closed: Promise.resolve(closedResult),
          start: async () => ({
            status: "rejected",
            reason: "runtime_unavailable",
            error: closedResult.error,
          }),
          send: async () => ({ status: "rejected", reason: "closed" }),
          interrupt: async () => ({ status: "closed" }),
          stop: async () => ({ status: "closed", result: closedResult }),
          snapshot: () => ({ state: "closed", diagnostics: {} }) as never,
        } as unknown as DaemonAgentSession;
        return session;
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        child: () => ({
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        }),
      } as never,
    });
    try {
      mgr.register("bot_mgr_eperm", {
        runtimeConfig: { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" } },
      });
      mgr.deliver("bot_mgr_eperm", { id: "m1", text: "hi" });
      await vi.waitFor(() => expect(opEvents.some((e) => e.target === "spawn")).toBe(true));
      expect(opEvents.find((e) => e.target === "spawn")?.errorCode).toBe("spawn.supervisor_powershell.eperm");
      expect(auditEvents.find((e) => e.kind === "error")?.payload.code).toBe("failed_to_start");
      expect(cooldown.canRunBackgroundWake("bot_mgr_eperm", "cloud_schedule")).toBe(false);
    } finally {
      await mgr.stopAll();
    }
  });

  it("releases queued unread launchIds on failedOpen and failed_to_start teardown without wedging wakes", async () => {
    const dropped: Array<{ agentId: string; launchId?: string; retryable?: boolean }> = [];
    const coord = new WakeCoordinator();
    let rejectOpen: ((err: Error) => void) | null = null;
    const callsByAgent = new Map<string, number>();
    const deliveredTexts: string[] = [];

    const makeSuccessSession = (id: string): DaemonAgentSession => {
      let resolveStop!: () => void;
      const stopped = new Promise<void>((resolve) => { resolveStop = resolve; });
      const stoppedResult = {
        outcome: "stopped" as const,
        requested: true as const,
        exitCode: 0,
        signal: null,
        cleanup: { status: "released" as const },
      };
      return {
        backend: "codex-cli",
        sessionInstanceId: `si_ok_${id}`,
        events: (async function* () {
          await stopped;
          yield {
            sequence: 1,
            sessionInstanceId: `si_ok_${id}`,
            at: 1000,
            type: "session_closed",
            result: stoppedResult,
          };
        })() as never,
        closed: stopped.then(() => stoppedResult),
        start: async (input: { text: string }) => {
          deliveredTexts.push(input.text);
          return { status: "accepted", acceptedAs: "prompt" };
        },
        send: async (input: { text: string }) => {
          deliveredTexts.push(input.text);
          return { status: "accepted", acceptedAs: "prompt" };
        },
        interrupt: async () => ({ status: "closed" }),
        stop: async () => {
          resolveStop();
          return { status: "closed", result: stoppedResult };
        },
        snapshot: () => ({ state: "running", diagnostics: {} }) as never,
      } as unknown as DaemonAgentSession;
    };

    const wakeConfig = {
      version: 1 as const,
      runtime: "codex-cli" as const,
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
    };

    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }) as never,
      baseContextFor: (agentId) => ({ agentId, workingDirectory: tmpdir() }),
      onUnreadDropped: (agentId, launchId, retryable) => {
        dropped.push({ agentId, launchId, retryable });
        if (launchId !== undefined) {
          coord.releaseInFlight(agentId, launchId, retryable === true);
        }
      },
      sessionFactory: ({ agentId }) => {
        const n = (callsByAgent.get(agentId) ?? 0) + 1;
        callsByAgent.set(agentId, n);
        if (agentId === "bot_wake_open" && n === 1) {
          return new Promise<DaemonAgentSession>((_resolve, reject) => {
            rejectOpen = reject;
          });
        }
        if (agentId === "bot_wake_td" && n === 1) {
          const closedResult = {
            outcome: "failed_to_start" as const,
            requested: false as const,
            error: {
              category: "process" as const,
              code: "failed_to_start",
              message: "Failed to start runtime (stage=supervisor_powershell, errno=EPERM)",
              retryable: false,
              details: { spawnStage: "supervisor_powershell", errno: "EPERM" },
            },
            cleanup: { status: "released" as const },
          };
          let resolveClose!: () => void;
          const closeGate = new Promise<void>((resolve) => { resolveClose = resolve; });
          return {
            backend: "codex-cli",
            sessionInstanceId: "si_teardown_fail",
            events: (async function* () {
              await closeGate;
              yield {
                sequence: 1,
                sessionInstanceId: "si_teardown_fail",
                at: 1000,
                type: "session_failed",
                error: closedResult.error,
              };
              yield {
                sequence: 2,
                sessionInstanceId: "si_teardown_fail",
                at: 1000,
                type: "session_closed",
                result: closedResult,
              };
            })() as never,
            closed: closeGate.then(() => closedResult),
            start: async () => {
              await coord.run(
                {
                  type: "agent:wake",
                  agentId: "bot_wake_td",
                  config: wakeConfig,
                  unreadNotice: { kind: "unread_notice", channel: "/srv/ch", latestSeq: 2 },
                  launchId: "l_td_2",
                },
                (cmd) => {
                  mgr.deliver(cmd.agentId, {
                    id: `m_${cmd.launchId}`,
                    text: "wake-td-2",
                    includeWakeFooter: true,
                    unreadLaunchId: cmd.launchId,
                  });
                },
              );
              resolveClose();
              return {
                status: "rejected" as const,
                reason: "runtime_unavailable" as const,
                error: closedResult.error,
              };
            },
            send: async () => ({ status: "rejected", reason: "closed" }),
            interrupt: async () => ({ status: "closed" }),
            stop: async () => ({ status: "closed", result: closedResult }),
            snapshot: () => ({ state: "closed", diagnostics: {} }) as never,
          } as unknown as DaemonAgentSession;
        }
        return makeSuccessSession(`${agentId}_${n}`);
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        child: () => ({
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
        }),
      } as never,
    });

    try {
      mgr.register("bot_wake_open", { runtimeConfig: wakeConfig });
      mgr.register("bot_wake_td", { runtimeConfig: wakeConfig });

      // 1. failedOpen: unread wake l2 queued in agent.inbox while non-unread open is pending
      mgr.deliver("bot_wake_open", { id: "m_bg_1", text: "background-1" });
      await vi.waitFor(() => expect(rejectOpen).not.toBeNull());
      const resOpen = await coord.run(
        {
          type: "agent:wake",
          agentId: "bot_wake_open",
          config: wakeConfig,
          unreadNotice: { kind: "unread_notice", channel: "/srv/ch", latestSeq: 1 },
          launchId: "l2",
        },
        (cmd) => {
          mgr.deliver(cmd.agentId, {
            id: `m_${cmd.launchId}`,
            text: "wake-l2",
            includeWakeFooter: true,
            unreadLaunchId: cmd.launchId,
          });
        },
      );
      expect(resOpen.state).toBe("accepted");
      rejectOpen!(new Error("factory open failed"));

      // 2. failed_to_start teardown: unread wake l_td_2 queued in agent.inbox while start fails
      mgr.deliver("bot_wake_td", { id: "m_bg_2", text: "background-2" });

      await vi.waitFor(() => {
        expect(dropped.some((d) => d.agentId === "bot_wake_open" && d.launchId === "l2" && d.retryable === true))
          .toBe(true);
        expect(dropped.some((d) => d.agentId === "bot_wake_td" && d.launchId === "l_td_2" && d.retryable === true))
          .toBe(true);
        expect(deliveredTexts.some((t) => t.includes("wake-l2"))).toBe(true);
        expect(deliveredTexts.some((t) => t.includes("wake-td-2"))).toBe(true);
      });
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it("defers ambient agent:wake during cooldown, replays on expiry/clear, bypasses DM/@mention", async () => {
    let nowMs = 1_000_000;
    const replayed: Array<{ agentId: string; channel: string; latestSeq: number }> = [];
    const timers: Array<{ id: number; atMs: number; cb: () => void; cleared: boolean }> = [];
    let nextTimerId = 1;

    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acct_1", hasCustomEndpoint: false }),
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const entry = { id: nextTimerId++, atMs: nowMs + delayMs, cb, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        (timer as unknown as { cleared: boolean }).cleared = true;
      },
      onReplayDeferredWake: (cmd) => {
        replayed.push({
          agentId: cmd.agentId,
          channel: cmd.unreadNotice.channel,
          latestSeq: cmd.unreadNotice.latestSeq,
        });
      },
    });

    const onBeforeAgent = vi.fn().mockResolvedValue(undefined);
    const deliver = vi.fn(() => true);
    const manager = {
      register: vi.fn(),
      deliver,
      resetSession: vi.fn().mockResolvedValue(undefined),
      switchModel: vi.fn().mockResolvedValue(undefined),
      updateRuntimeConfig: vi.fn().mockResolvedValue("applied"),
      stop: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      hasLiveSession: vi.fn().mockReturnValue(false),
    };
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const reportWakeAck = vi.fn().mockResolvedValue(undefined);
    const releaseInFlight = vi.fn();
    const channel = {
      onCommand: (cb: (cmd: unknown) => void | Promise<void>) => { onCmd = cb; },
      onOpen: () => {},
      onReconnect: () => {},
      sendReady: () => {},
      reportReady: vi.fn().mockResolvedValue(undefined),
      reportWakeAck,
      releaseInFlight,
    };
    const router = new AgentRouter({
      manager: manager as never,
      channel: channel as never,
      runtimeReport: [{ id: "codex-cli", status: "healthy", version: "1.0.0" }],
      machineService: new LocalMachineService({
        runtimeReport: [{ id: "codex-cli", status: "healthy", version: "1.0.0" }],
      }),
      onBeforeAgent,
      deferAmbientWakeIfCooledDown: (cmd) => cooldown.deferAmbientWake(cmd),
      onAgentConfigOrReset: (agentId) => cooldown.clearAgent(agentId),
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();

    const baseConfig = { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: "default" };
    cooldown.observeRuntimeError({
      agentId: "bot_codex",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Usage limit exceeded",
    });

    // 1. Ambient non-mention channel wakes during cooldown are deferred with 0 enroll/deliver calls.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "amb_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 10, direct: false },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "amb_2",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 11, direct: false },
    });
    expect(onBeforeAgent).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(reportWakeAck).toHaveBeenCalledTimes(2);
    expect(releaseInFlight).toHaveBeenCalledWith("bot_codex", "amb_1", false);
    expect(releaseInFlight).toHaveBeenCalledWith("bot_codex", "amb_2", false);
    // Older timer was cleared when superseded by seq 11.
    expect(timers[0]!.cleared).toBe(true);
    expect(timers[1]!.cleared).toBe(false);

    // 2. Direct DM (even with direct: false) and explicit @mention (direct: true) bypass cooldown immediately.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "dm_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.dm/alice#1234", latestSeq: 3, direct: false },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "mention_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 12, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(2);

    // 3. If cooldown is extended before the timer fires, the timer reschedules instead of replaying early.
    cooldown.observeRuntimeError({
      agentId: "bot_codex",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Still limited",
    });
    nowMs = timers[1]!.atMs;
    timers[1]!.cb();
    expect(replayed).toEqual([]);
    expect(timers).toHaveLength(3);

    // 4. Once extended cooldown expires, the timer replays the latest deferred ambient wake (seq 11).
    nowMs = timers[2]!.atMs;
    timers[2]!.cb();
    expect(replayed).toEqual([{ agentId: "bot_codex", channel: "/srv#1/general", latestSeq: 11 }]);

    // 5. Pool clear / turn success replays deferred sibling wakes; dropDeferred & dispose suppress replay.
    cooldown.observeRuntimeError({
      agentId: "bot_codex",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limited again",
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_sibling",
      launchId: "sib_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 20, direct: false },
    });
    cooldown.observeTurnSuccess("bot_codex");
    expect(replayed).toHaveLength(2);
    expect(replayed[1]).toEqual({ agentId: "bot_sibling", channel: "/srv#1/general", latestSeq: 20 });

    cooldown.observeRuntimeError({
      agentId: "bot_codex",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limited 3",
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "amb_drop",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 30, direct: false },
    });
    cooldown.clearAgent("bot_codex", { dropDeferred: true });
    expect(replayed).toHaveLength(2);
    cooldown.observeRuntimeError({
      agentId: "bot_codex",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limited 4",
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "amb_dispose",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 31, direct: false },
    });
    cooldown.dispose();
    expect(timers.at(-1)!.cleared).toBe(true);
    expect(cooldown.deferAmbientWake({
      type: "agent:wake",
      agentId: "bot_codex",
      launchId: "amb_after_dispose",
      config: baseConfig as never,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 32, direct: false },
    })).toBe(false);

    // 6. Without onReplayDeferredWake configured, deferAmbientWake refuses to swallow wakes.
    const noReplay = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: null, hasCustomEndpoint: false }),
    });
    noReplay.observeRuntimeError({
      agentId: "bot_nr",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limit",
    });
    expect(noReplay.deferAmbientWake({
      type: "agent:wake",
      agentId: "bot_nr",
      launchId: "nr_1",
      config: baseConfig as never,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 1, direct: false },
    })).toBe(false);

    // 7. A throwing onReplayDeferredWake callback is caught and logged cleanly.
    const warn = vi.fn();
    const throwing = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: null, hasCustomEndpoint: false }),
      onReplayDeferredWake: () => { throw new Error("boom"); },
      log: { info: vi.fn(), warn, debug: vi.fn() },
    });
    throwing.observeRuntimeError({
      agentId: "bot_err",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limit",
    });
    expect(throwing.deferAmbientWake({
      type: "agent:wake",
      agentId: "bot_err",
      launchId: "err_1",
      config: baseConfig as never,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 1, direct: false },
    })).toBe(true);
    expect(() => throwing.observeTurnSuccess("bot_err")).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      "deferred ambient wake replay failed",
      expect.objectContaining({ agentId: "bot_err", error: "boom" }),
    );
    throwing.dispose();
  });

  it("releases inFlight before reportWakeAck, replays after runtime_config_update, drops on reset", async () => {
    let runtime: BuiltinBackendId = "claude";
    const order: string[] = [];
    const replayed: string[] = [];
    const savedConfigs = new Map<string, unknown>();
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: runtime, accountId: null, hasCustomEndpoint: false }),
      onReplayDeferredWake: (cmd) => { replayed.push(`${cmd.agentId}:${cmd.unreadNotice.latestSeq}`); },
    });
    cooldown.observeRuntimeError({
      agentId: "bot_sw",
      backendId: "claude",
      code: "claude.unauthorized",
      message: "Please run /login",
    });

    const register = vi.fn();
    const manager = {
      register,
      deliver: vi.fn(() => true),
      agentRuntimeConfig: (id: string) => savedConfigs.get(id),
      resetSession: vi.fn().mockResolvedValue(undefined),
      switchModel: vi.fn().mockResolvedValue(undefined),
      updateRuntimeConfig: vi.fn(async (id: string, cfg: { runtime: BuiltinBackendId }) => {
        runtime = cfg.runtime;
        savedConfigs.set(id, cfg);
        return "saved_for_start";
      }),
      stop: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      hasLiveSession: vi.fn().mockReturnValue(false),
    };
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const router = new AgentRouter({
      manager: manager as never,
      channel: {
        onCommand: (cb: (cmd: unknown) => void | Promise<void>) => { onCmd = cb; },
        onOpen: () => {},
        onReconnect: () => {},
        sendReady: () => {},
        reportReady: vi.fn().mockResolvedValue(undefined),
        releaseInFlight: () => { order.push("releaseInFlight"); },
        reportWakeAck: async () => { order.push("reportWakeAck"); },
      } as never,
      runtimeReport: [
        { id: "claude", status: "healthy", version: "2.1.0" },
        { id: "codex-cli", status: "healthy", version: "1.0.0" },
      ],
      machineService: new LocalMachineService({
        runtimeReport: [
          { id: "claude", status: "healthy", version: "2.1.0" },
          { id: "codex-cli", status: "healthy", version: "1.0.0" },
        ],
      }),
      deferAmbientWakeIfCooledDown: (cmd) => cooldown.deferAmbientWake(cmd),
      onAgentConfigOrReset: (id, opts) => cooldown.clearAgent(id, opts),
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();

    const claudeCfg = { version: 1, runtime: "claude", model: { kind: "default" }, mode: "default" };
    const codexCfg = { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: "default" };

    // P1-2: releaseInFlight must run synchronously before reportWakeAck resolves.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_sw",
      launchId: "amb_sw_1",
      config: claudeCfg,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/gen", latestSeq: 5, direct: false },
    });
    expect(order).toEqual(["releaseInFlight", "reportWakeAck"]);

    // P1-3: switching runtime via agent:runtime_config_update applies config BEFORE clearing/replaying.
    await onCmd({ type: "agent:runtime_config_update", agentId: "bot_sw", config: codexCfg });
    expect(replayed).toEqual(["bot_sw:5"]);

    // P2-4: doorbell replay for a never-registered bot with saved_for_start config preserves saved config.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_sw",
      launchId: "doorbell-replay-1",
      config: claudeCfg,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/gen", latestSeq: 5, direct: false },
    });
    expect(register).toHaveBeenCalledWith("bot_sw", { launchId: "doorbell-replay-1" });

    // P1-3: agent:reset drops deferred wake (REWAKE_PROMPT already pulls inbox).
    cooldown.observeRuntimeError({
      agentId: "bot_sw",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Limit",
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_sw",
      launchId: "amb_reset_1",
      config: codexCfg,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/gen", latestSeq: 6, direct: false },
    });
    await onCmd({ type: "agent:reset", agentId: "bot_sw", launchId: "rst_1", config: codexCfg });
    expect(replayed).toEqual(["bot_sw:5"]);
    cooldown.dispose();
  });

  it("replays cold unregistered bot wake with real AgentProcessManager and prefers cfg.runtime", async () => {
    const started: Array<{ agentId: string; runtime: string }> = [];
    const replayed: Array<Parameters<WakeCooldownController["deferAmbientWake"]>[0]> = [];
    let mgr!: AgentProcessManager;
    const cooldown = createDaemonWakeCooldown({
      botSync: { getBot: () => ({ runtime: "codex-cli" }) as never },
      accountCoordinator: { getCachedQuota: () => null },
      getManager: () => mgr,
      activeAccountIdFor: () => "acct_1",
      onReplayDeferredWake: (cmd) => { replayed.push(cmd); },
      log: {
        info: vi.fn(), warn: vi.fn(), debug: vi.fn(),
        child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }),
      } as never,
    });
    mgr = new AgentProcessManager({
      driverFor: (_agentId, cfg) => {
        if (!cfg?.runtime) throw new Error("missing runtimeConfig on cold doorbell replay");
        return { id: cfg.runtime } as never;
      },
      baseContextFor: (agentId) => ({ agentId, workingDirectory: tmpdir() }),
      sessionFactory: ({ agentId, runtimeConfig }) => {
        started.push({ agentId, runtime: runtimeConfig.runtime });
        const closedResult = {
          outcome: "stopped" as const,
          requested: true as const,
          cleanup: { status: "clean" as const },
        };
        const instId = `inst_${agentId}_${started.length}`;
        let resolveStop!: () => void;
        const gate = new Promise<void>((resolve) => { resolveStop = resolve; });
        return {
          backend: runtimeConfig.runtime,
          sessionInstanceId: instId,
          events: (async function* () {
            yield { type: "session_started", sessionInstanceId: instId, backendSessionId: `s_${agentId}` };
            yield { type: "turn_started", sessionInstanceId: instId, turnId: "t1", commandIds: [] };
            yield {
              type: "turn_completed",
              sessionInstanceId: instId,
              turnId: "t1",
              commandIds: [],
              result: { outcome: "success", backendSessionId: `s_${agentId}` },
            };
            await gate;
            yield { type: "session_closed", result: closedResult };
          })() as never,
          closed: gate.then(() => closedResult),
          start: async () => ({ status: "accepted" as const }),
          send: async () => ({ status: "accepted" as const }),
          interrupt: async () => ({ status: "accepted" as const }),
          stop: async () => {
            resolveStop();
            return { status: "accepted" as const, result: closedResult };
          },
          snapshot: () => ({ state: "idle", diagnostics: {} }) as never,
        } as unknown as DaemonAgentSession;
      },
      logger: {
        info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
        child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      } as never,
    });
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const router = new AgentRouter({
      manager: mgr,
      channel: {
        onCommand: (cb: (cmd: unknown) => void | Promise<void>) => { onCmd = cb; },
        onOpen: () => {},
        onReconnect: () => {},
        sendReady: () => {},
        reportReady: vi.fn().mockResolvedValue(undefined),
        reportWakeAck: vi.fn().mockResolvedValue(undefined),
        releaseInFlight: vi.fn(),
      } as never,
      runtimeReport: [
        { id: "codex-cli", status: "healthy", version: "1.0.0" },
        { id: "claude", status: "healthy", version: "2.1.0" },
      ],
      machineService: new LocalMachineService({
        runtimeReport: [
          { id: "codex-cli", status: "healthy", version: "1.0.0" },
          { id: "claude", status: "healthy", version: "2.1.0" },
        ],
      }),
      deferAmbientWakeIfCooledDown: (cmd) => cooldown.deferAmbientWake(cmd),
      onAgentConfigOrReset: (id, opts) => cooldown.clearAgent(id, opts),
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();
    try {
      const codexCfg = { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: "default" };
      const claudeCfg = {
        version: 1,
        runtime: "claude",
        model: { kind: "default" },
        mode: "default",
        runtimeConfigRevision: 1,
      };
      // Arm codex pool cooldown from another bot.
      cooldown.observeRuntimeError({
        agentId: "bot_other",
        backendId: "codex-cli",
        code: "codex.usage_limit_exceeded",
        message: "Limit",
      });
      // Cold unregistered sibling bot gets ambient wake -> deferred; agentRuntimeConfig("bot_cold") is null.
      expect(mgr.agentRuntimeConfig("bot_cold")).toBeNull();
      await onCmd({
        type: "agent:wake",
        agentId: "bot_cold",
        launchId: "amb_cold_1",
        config: codexCfg,
        unreadNotice: { kind: "unread_notice", channel: "/srv#1/gen", latestSeq: 9, direct: false },
      });
      expect(started).toHaveLength(0);
      // Clearing pool replays as doorbell-*; router must pass cmd.config when agentRuntimeConfig is null!
      cooldown.clearPool("codex");
      expect(replayed).toHaveLength(1);
      await onCmd({ ...replayed[0]!, launchId: "doorbell-cold-1" });
      await vi.waitFor(() => expect(started).toEqual([{ agentId: "bot_cold", runtime: "codex-cli" }]));

      // Live idle bot on codex-cli deferred under codex pool cooldown -> switching to claude must replay immediately
      // even while liveBackendIds still transiently holds codex-cli.
      cooldown.observeRuntimeError({
        agentId: "bot_cold",
        backendId: "codex-cli",
        code: "codex.usage_limit_exceeded",
        message: "Limit again",
      });
      await onCmd({
        type: "agent:wake",
        agentId: "bot_cold",
        launchId: "amb_live_switch",
        config: codexCfg,
        unreadNotice: { kind: "unread_notice", channel: "/srv#1/gen", latestSeq: 10, direct: false },
      });
      await onCmd({ type: "agent:runtime_config_update", agentId: "bot_cold", config: claudeCfg });
      expect(replayed).toHaveLength(2);
      expect(replayed[1]!.unreadNotice.latestSeq).toBe(10);
    } finally {
      cooldown.dispose();
      await mgr.stopAll().catch(() => {});
    }
  });

  it("arms rapid spawn_failure cooldown for runtime_exit/pre_handshake_exit/handshake_timeout", () => {
    let nowMs = 5_000_000;
    const ops: Array<{ name: string; surface?: string; target?: string; outcome?: string; errorCode?: string }> = [];
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: null, hasCustomEndpoint: false }),
      onOpTelemetry: (e) => { ops.push(e); },
      now: () => nowMs,
    });

    for (const code of ["runtime_exit", "pre_handshake_exit", "handshake_timeout"] as const) {
      const agentId = `bot_${code}`;
      expect(cooldown.observeRuntimeError({
        agentId,
        backendId: "codex-cli",
        code,
        message: `failed (${code})`,
      })).toBeNull();
      nowMs += code === "handshake_timeout" ? 65_000 : 5_000;
      const armed = cooldown.observeRuntimeError({
        agentId,
        backendId: "codex-cli",
        code,
        message: `failed again (${code})`,
      });
      expect(armed?.kind).toBe("spawn_failure");
      expect(armed?.code).toBe(code);
      expect(cooldown.canRunBackgroundWake(agentId, "follow_watchdog")).toBe(false);
    }
    expect(ops.filter((e) => e.name === "daemon.wake_cooldown" && e.outcome === "error")).toHaveLength(3);
    expect(ops.filter((e) => e.name === "daemon.wake_cooldown" && e.outcome === "cancelled")).toHaveLength(3);
  });

  it("suppresses duplicate bot_turn session_closed op on spawn failure and uses timeout on stall", async () => {
    const ops: Array<{ name: string; target?: string; outcome?: string; errorCode?: string }> = [];
    const cfg = {
      version: 1 as const,
      runtime: "codex-cli",
      model: { kind: "default" as const },
      mode: { kind: "default" as const },
    };
    let mode: "spawn_crash" | "stalled" = "spawn_crash";
    let resolveStallTurn!: () => void;

    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex-cli" }) as never,
      baseContextFor: (agentId) => ({ agentId, workingDirectory: tmpdir() }),
      onOpTelemetry: (event) => { ops.push(event); },
      sessionFactory: () => {
        if (mode === "spawn_crash") {
          const closedResult = {
            outcome: "crashed" as const,
            requested: false as const,
            exitCode: 1,
            signal: null,
            error: {
              category: "process" as const,
              code: "runtime_exit",
              message: "Runtime exited unexpectedly",
              retryable: true,
            },
            cleanup: { status: "clean" as const },
          };
          return {
            backend: "codex-cli",
            sessionInstanceId: "inst_crash",
            events: (async function* () {
              yield {
                type: "session_failed",
                sessionInstanceId: "inst_crash",
                error: closedResult.error,
              };
              yield {
                type: "turn_completed",
                sessionInstanceId: "inst_crash",
                turnId: "t_crash",
                commandIds: ["cmd_crash"],
                result: {
                  outcome: "failed",
                  error: { category: "process", code: "session_closed", message: "Session closed", retryable: true },
                },
              };
              yield { type: "session_closed", result: closedResult };
            })() as never,
            closed: Promise.resolve(closedResult),
            start: async () => ({ status: "accepted" as const }),
            send: async () => ({ status: "rejected" as const, reason: "closed" as const }),
            interrupt: async () => ({ status: "closed" as const }),
            stop: async () => ({ status: "closed" as const, result: closedResult }),
            snapshot: () => ({ state: "closed", diagnostics: {} }) as never,
          } as unknown as DaemonAgentSession;
        }
        const closedResult = {
          outcome: "stopped" as const,
          requested: true as const,
          backendSessionId: "sess_stall",
          cleanup: { status: "clean" as const },
        };
        const gate = new Promise<void>((resolve) => { resolveStallTurn = resolve; });
        return {
          backend: "codex-cli",
          sessionInstanceId: "inst_stall",
          events: (async function* () {
            yield { type: "session_started", sessionInstanceId: "inst_stall", backendSessionId: "sess_stall" };
            yield {
              type: "turn_started",
              sessionInstanceId: "inst_stall",
              turnId: "t_stall",
              commandIds: ["cmd_stall"],
            };
            await gate;
            yield {
              type: "turn_completed",
              sessionInstanceId: "inst_stall",
              turnId: "t_stall",
              commandIds: ["cmd_stall"],
              result: { outcome: "interrupted", backendSessionId: "sess_stall" },
            };
            yield { type: "session_closed", result: closedResult };
          })() as never,
          closed: gate.then(() => closedResult),
          start: async () => ({ status: "accepted" as const }),
          send: async () => ({ status: "accepted" as const }),
          interrupt: async () => ({ status: "accepted" as const }),
          stop: async () => {
            resolveStallTurn();
            return { status: "accepted" as const, result: closedResult };
          },
          snapshot: () => ({ state: "running", diagnostics: {} }) as never,
        } as unknown as DaemonAgentSession;
      },
      logger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
        child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      } as never,
    });

    try {
      mgr.register("bot_crash", { runtimeConfig: cfg });
      mgr.deliver("bot_crash", { id: "cmd_crash", text: "hi" });
      await vi.waitFor(() => {
        expect(ops.some((e) => e.name === "daemon.agent_turn" && e.target === "spawn")).toBe(true);
      });
      await new Promise((r) => setTimeout(r, 20));
      const crashTurns = ops.filter((e) => e.name === "daemon.agent_turn");
      expect(crashTurns).toEqual([
        expect.objectContaining({ target: "spawn", outcome: "error", errorCode: "runtime_exit" }),
      ]);

      mode = "stalled";
      mgr.register("bot_stall", { runtimeConfig: cfg });
      mgr.deliver("bot_stall", { id: "cmd_stall", text: "work" });
      await vi.waitFor(() => expect(mgr.snapshot().agents.bot_stall?.turnActive).toBe(true));
      (mgr as unknown as { nonCleanEndMarker: Map<string, { cause: "killed_stalled" }> })
        .nonCleanEndMarker.set("bot_stall", { cause: "killed_stalled" });
      resolveStallTurn();
      await vi.waitFor(() => {
        expect(ops.some((e) => e.name === "daemon.agent_turn" && e.errorCode === "killed_stalled")).toBe(true);
      });
      expect(ops.find((e) => e.errorCode === "killed_stalled")).toMatchObject({
        target: "bot_turn",
        outcome: "timeout",
        errorCode: "killed_stalled",
      });
    } finally {
      await mgr.stopAll().catch(() => {});
    }
  });

  it(
    "paces direct wakes after confirmed cooldown, preserves urgency, resets expired counts, and excludes spawn_failure",
    async () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const resetAtIso = "2026-04-01T15:00:00.000Z";
    const replayed: Array<Parameters<WakeCooldownController["deferAmbientWake"]>[0]> = [];
    const timers: Array<{ id: number; atMs: number; cb: () => void; cleared: boolean }> = [];
    let nextTimerId = 1;
    const buffer = new OpTelemetryBuffer();
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acct_1", hasCustomEndpoint: false }),
      onOpTelemetry: (ev) => buffer.record(ev),
      now: () => nowMs,
      setTimer: (cb, delayMs) => {
        const entry = { id: nextTimerId++, atMs: nowMs + delayMs, cb, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (timer) => {
        (timer as unknown as { cleared: boolean }).cleared = true;
      },
      onReplayDeferredWake: (cmd) => {
        replayed.push(cmd);
      },
    });

    const deliver = vi.fn(() => true);
    const manager = {
      register: vi.fn(),
      deliver,
      resetSession: vi.fn().mockResolvedValue(undefined),
      switchModel: vi.fn().mockResolvedValue(undefined),
      updateRuntimeConfig: vi.fn().mockResolvedValue("applied"),
      stop: vi.fn().mockResolvedValue(undefined),
      interrupt: vi.fn().mockResolvedValue(undefined),
      hasLiveSession: vi.fn().mockReturnValue(false),
    };
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const reportWakeAck = vi.fn().mockResolvedValue(undefined);
    const releaseInFlight = vi.fn();
    const channel = {
      onCommand: (cb: (cmd: unknown) => void | Promise<void>) => { onCmd = cb; },
      onOpen: () => {},
      onReconnect: () => {},
      sendReady: () => {},
      reportReady: vi.fn().mockResolvedValue(undefined),
      reportWakeAck,
      releaseInFlight,
    };
    const router = new AgentRouter({
      manager: manager as never,
      channel: channel as never,
      runtimeReport: [{ id: "codex-cli", status: "healthy", version: "1.0.0" }],
      machineService: new LocalMachineService({
        runtimeReport: [{ id: "codex-cli", status: "healthy", version: "1.0.0" }],
      }),
      deferWakeIfCooledDown: (cmd, wakeOpts) => cooldown.deferWake(cmd, wakeOpts),
      scheduleReadyResend: (fn) => fn(),
    });
    await router.start();

    const baseConfig = { version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: "default" };
    // Failure #1 arms cooldown with consecutiveFailures === 1.
    const first = cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Usage limit exceeded",
      resetsAt: resetAtIso,
    });
    expect(first?.consecutiveFailures).toBe(1);

    // Direct probe #1 while consecutiveFailures < 2 passes through and records lastDirectProbeAt.
    nowMs += 10_000;
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_probe_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 1, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(cooldown.getActiveCooldown("bot_a")?.lastDirectProbeAt).toBe(nowMs);

    // Failure #2 during active cooldown confirms cooldown (consecutiveFailures === 2) and preserves lastDirectProbeAt.
    const probeAt = nowMs;
    nowMs += 2_000;
    const second = cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Still limited",
      resetsAt: resetAtIso,
    });
    expect(second?.consecutiveFailures).toBe(2);
    expect(second?.lastDirectProbeAt).toBe(probeAt);

    // Direct wakes inside the 5m probe interval are paced & deferred (both bot_a and sibling bot_b on shared pool).
    nowMs += 1_000;
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_paced_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 2, direct: true },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_b",
      launchId: "dir_paced_2",
      config: baseConfig,
      unreadNotice: {
        kind: "unread_notice",
        channel: "/srv#1/tasks",
        latestSeq: 5,
        direct: false,
        taskAutoUnblocked: { taskSeq: 5, remainingBlocked: false },
      },
    });
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(releaseInFlight).toHaveBeenCalledWith("bot_a", "dir_paced_1", false);
    expect(releaseInFlight).toHaveBeenCalledWith("bot_b", "dir_paced_2", false);
    expect(reportWakeAck).toHaveBeenCalledWith({ agentId: "bot_a", launchId: "dir_paced_1", status: "ok" });
    expect(reportWakeAck).toHaveBeenCalledWith({ agentId: "bot_b", launchId: "dir_paced_2", status: "ok" });

    // Subsequent ambient wakes coalesced into deferredWakes preserve direct: true and taskAutoUnblocked monotonically.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "amb_after_dir",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 9, direct: false },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_b",
      launchId: "amb_after_task",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 10, direct: false },
    });

    // After DIRECT_WAKE_PROBE_INTERVAL_MS (5m), exactly 1 direct probe is allowed through; next is paced again.
    nowMs = probeAt + DIRECT_WAKE_PROBE_INTERVAL_MS;
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_probe_2",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 11, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(cooldown.getActiveCooldown("bot_a")?.lastDirectProbeAt).toBe(nowMs);

    nowMs += 1_000;
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_paced_3",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 12, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(2);

    // Expiry replays deferred wakes with monotonic urgency intact.
    nowMs = Date.parse(resetAtIso) + RESET_HINT_BUFFER_MS;
    for (const t of timers.filter((item) => !item.cleared)) t.cb();
    expect(replayed).toEqual(expect.arrayContaining([
      expect.objectContaining({
        agentId: "bot_a",
        unreadNotice: expect.objectContaining({ channel: "/.group/g1", latestSeq: 12, direct: true }),
      }),
      expect.objectContaining({
        agentId: "bot_b",
        unreadNotice: expect.objectContaining({
          channel: "/srv#1/tasks",
          latestSeq: 5,
          taskAutoUnblocked: { taskSeq: 5, remainingBlocked: false },
        }),
      }),
    ]));

    // Verify monotonic direct: true preservation when ambient wake supersedes a deferred direct wake.
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Again 1",
    });
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.usage_limit_exceeded",
      message: "Again 2",
    });
    // First probe after expiry resets consecutiveFailures -> wait: first failure was 1, second made it 2.
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_probe_fresh",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 20, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(3);
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "dir_paced_mono",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: 21, direct: true },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_a",
      launchId: "amb_mono",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 22, direct: false },
    });
    cooldown.observeTurnSuccess("bot_a");
    expect(replayed.at(-1)?.unreadNotice).toMatchObject({
      channel: "/srv#1/general",
      latestSeq: 22,
      direct: true,
    });

    // Expired entry hours later resets both consecutiveFailures and fallback backoff step cleanly.
    const armedBeforeGap = cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.rate_limited",
      message: "429",
    });
    expect(armedBeforeGap?.consecutiveFailures).toBe(1);
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.rate_limited",
      message: "429 again",
    });
    nowMs += 3 * 60 * 60_000;
    const freshAfterGap = cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "codex.rate_limited",
      message: "429 hours later",
    });
    expect(freshAfterGap?.consecutiveFailures).toBe(1);
    expect(freshAfterGap?.untilMs).toBe(nowMs + WAKE_COOLDOWN_BACKOFF_MS[0]);
    expect(freshAfterGap?.lastDirectProbeAt).toBeUndefined();

    // spawn_failure cooldowns never pace direct wakes (even after consecutiveFailures >= 2).
    cooldown.observeTurnSuccess("bot_a");
    for (let i = 0; i < 3; i += 1) {
      cooldown.observeRuntimeError({
        agentId: "bot_spawn",
        backendId: "codex-cli",
        code: "failed_to_start",
        errno: "EPERM",
        message: "spawn EPERM",
      });
    }
    expect(cooldown.getActiveCooldown("bot_spawn")?.consecutiveFailures).toBe(3);
    await onCmd({
      type: "agent:wake",
      agentId: "bot_spawn",
      launchId: "dir_spawn_1",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.dm/alice#1234", latestSeq: 1, direct: true },
    });
    await onCmd({
      type: "agent:wake",
      agentId: "bot_spawn",
      launchId: "dir_spawn_2",
      config: baseConfig,
      unreadNotice: { kind: "unread_notice", channel: "/.dm/alice#1234", latestSeq: 2, direct: true },
    });
    expect(deliver).toHaveBeenCalledTimes(5);

    // 0-PII WAE suppression counters aggregate cleanly in OpTelemetryBuffer with outcome: "cancelled".
    const drained = buffer.drain();
    expect(drained).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "operation",
        name: "daemon.wake_cooldown",
        surface: "agent_wake_direct_paced",
        target: "usage_limit",
        outcome: "cancelled",
        errorCode: "usage_limit",
        value: 4,
      }),
      expect.objectContaining({
        kind: "operation",
        name: "daemon.wake_cooldown",
        surface: "agent_wake_ambient",
        target: "usage_limit",
        outcome: "cancelled",
        errorCode: "usage_limit",
        value: 3,
      }),
    ]));
    cooldown.dispose();
  });

  it(
    "classifies server_overloaded/529 with short backoff, ignores cached quota reset, and preserves longer limits",
    () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const cachedFiveHourReset = "2026-04-01T17:00:00.000Z";
    const ops: Array<{
      name: string;
      surface?: string;
      target?: string;
      outcome?: string;
      errorCode?: string;
    }> = [];
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: "acc_1", hasCustomEndpoint: false }),
      getCachedQuotaResetAt: () => cachedFiveHourReset,
      onOpTelemetry: (ev) => ops.push(ev),
      now: () => nowMs,
    });

    // Must ignore cachedFiveHourReset and escalate short [30s, 2m, 5m, 15m, 15m] backoff.
    for (const expectedMs of [...SERVER_OVERLOADED_BACKOFF_MS, SERVER_OVERLOADED_BACKOFF_MS.at(-1)!]) {
      const armed = cooldown.observeRuntimeError({
        agentId: "bot_1",
        backendId: "claude",
        code: "claude.server_overloaded",
        message: "API Error: 529 overloaded_error",
      });
      expect(armed?.kind).toBe("server_overloaded");
      expect(armed?.untilMs).toBe(nowMs + expectedMs);
      nowMs += expectedMs;
    }

    // Also classifies codex.server_overloaded and explicit error resetsAt without touching cached quota.
    const codexCooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_1", hasCustomEndpoint: false }),
      getCachedQuotaResetAt: () => cachedFiveHourReset,
      onOpTelemetry: (ev) => ops.push(ev),
      now: () => nowMs,
    });
    const explicitReset = new Date(nowMs + 90_000).toISOString();
    const explicitArmed = codexCooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "codex-cli",
      code: "codex.server_overloaded",
      message: "overloaded",
      resetsAt: explicitReset,
    });
    expect(explicitArmed?.kind).toBe("server_overloaded");
    expect(explicitArmed?.untilMs).toBe(Date.parse(explicitReset) + RESET_HINT_BUFFER_MS);
    expect(codexCooldown.canRunBackgroundWake("bot_1", "gmail_inbound")).toBe(false);

    // A transient 529 arriving during an active 5h usage_limit never shortens the existing cooldown.
    cooldown.observeTurnSuccess("bot_1");
    const longLimit = cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "Usage limit exceeded",
    });
    const longUntil = longLimit!.untilMs;
    expect(longUntil).toBe(Date.parse(cachedFiveHourReset) + RESET_HINT_BUFFER_MS);
    const after529 = cooldown.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "",
      message: "HTTP 529",
    });
    expect(after529?.kind).toBe("server_overloaded");
    expect(after529?.code).toBe("server_overloaded");
    expect(after529?.untilMs).toBe(longUntil);

    expect(ops).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "daemon.wake_cooldown",
        surface: "claude",
        target: "server_overloaded",
        outcome: "error",
        errorCode: "server_overloaded",
      }),
      expect.objectContaining({
        name: "daemon.wake_cooldown",
        surface: "gmail_inbound",
        target: "server_overloaded",
        outcome: "cancelled",
        errorCode: "server_overloaded",
      }),
    ]));

    // Throwing telemetry callback never breaks suppression checks.
    const resilient = new WakeCooldownController({
      resolveScope: () => ({ backendId: "claude", accountId: null, hasCustomEndpoint: false }),
      onOpTelemetry: () => { throw new Error("telemetry boom"); },
      now: () => nowMs,
    });
    resilient.observeRuntimeError({
      agentId: "bot_1",
      backendId: "claude",
      code: "provider_overloaded",
      message: "provider overloaded",
    });
    expect(resilient.canRunBackgroundWake("bot_1", "gmail_inbound")).toBe(false);
  });

  it("P0-2: schedules and replays paced direct owner wakes at the 5m probe window instead of waiting 6h auth / 7d quota cooldown", () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const timers: Array<{ id: number; cb: () => void; delay: number; cleared: boolean }> = [];
    type ReplayCmd = Parameters<
      NonNullable<ConstructorParameters<typeof WakeCooldownController>[0]["onReplayDeferredWake"]>
    >[0];
    const replayed: ReplayCmd[] = [];
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_1", hasCustomEndpoint: false }),
      onReplayDeferredWake: (cmd) => { replayed.push(cmd); },
      now: () => nowMs,
      setTimer: (cb, delay) => {
        const entry = { id: timers.length + 1, cb, delay, cleared: false };
        timers.push(entry);
        return entry.id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (t) => {
        const entry = timers.find((item) => item.id === (t as unknown as number));
        if (entry) entry.cleared = true;
      },
    });

    // Arm a 6h auth cooldown with consecutiveFailures === 2 and a probe at T0.
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "unauthorized",
      message: "401 unauthorized",
    });
    const probeCmd = (
      agentId: string,
      seq: number,
      direct = true,
    ): Parameters<WakeCooldownController["deferWake"]>[0] => ({
      type: "agent:wake",
      agentId,
      launchId: `l-${agentId}-${seq}`,
      config: { version: 1, runtime: "codex-cli", model: { mode: "default" } } as never,
      unreadNotice: { kind: "unread_notice", channel: "/.group/g1", latestSeq: seq, direct },
    });
    expect(cooldown.deferWake(probeCmd("bot_a", 1, true), { immediate: true })).toBe(false);
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "unauthorized",
      message: "401 still unauthorized",
    });

    // Owner sends a 2nd direct wake 30s later -> paced, timer armed for 4m30s (NOT 6h!).
    nowMs += 30_000;
    expect(cooldown.deferWake(probeCmd("bot_a", 2, true), { immediate: true })).toBe(true);
    const pacedTimer = timers.at(-1)!;
    expect(pacedTimer.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 30_000);

    // Firing early (< 5m) re-arms for remaining probe interval instead of replaying prematurely.
    nowMs += 60_000;
    pacedTimer.cb();
    expect(replayed).toHaveLength(0);
    const rearmedTimer = timers.at(-1)!;
    expect(rearmedTimer.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 90_000);

    // At T0 + 5m (still 5h55m left on auth cooldown!), flushDeferredAgent replays the direct wake!
    nowMs += DIRECT_WAKE_PROBE_INTERVAL_MS - 90_000;
    rearmedTimer.cb();
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.unreadNotice.latestSeq).toBe(2);

    // Ambient wake during the same 6h auth cooldown STILL waits for full active.untilMs (zero background spam).
    expect(cooldown.deferWake(probeCmd("bot_a", 3, false), { immediate: false })).toBe(true);
    expect(timers.at(-1)!.delay).toBe(AUTH_WAKE_COOLDOWN_CEILING_MS - DIRECT_WAKE_PROBE_INTERVAL_MS);

    // If cooldown is replaced by a fresh 1st failure (consecutiveFailures < 2) while a direct wake is deferred,
    // its timer replays immediately at nowMs rather than waiting 5m.
    expect(cooldown.deferWake(probeCmd("bot_a", 4, true), { immediate: true })).toBe(false);
    expect(cooldown.deferWake(probeCmd("bot_a", 5, true), { immediate: true })).toBe(true);
    const pendingDirectTimer = timers.at(-1)!;
    nowMs += AUTH_WAKE_COOLDOWN_CEILING_MS + 10 * 60_000;
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "unauthorized",
      message: "fresh first 401",
    });
    pendingDirectTimer.cb();
    expect(replayed.at(-1)?.unreadNotice.latestSeq).toBe(5);
    cooldown.dispose();
  });

  it("P1-1: local clone spawn_failure / custom-endpoint / non-pooled errors NEVER arm main-bot agent cooldown, while shared pool limits still protect the pool", () => {
    const nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_main", hasCustomEndpoint: false }),
      now: () => nowMs,
    });

    // 1. Clone spawn_failure (even definitive EPERM) must NEVER arm agent:<mainBotId> cooldown.
    expect(cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "claude",
      code: "failed_to_start",
      errno: "EPERM",
      message: "clone spawn EPERM",
      isClone: true,
    })).toBeNull();
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();
    expect(cooldown.canRunBackgroundWake("bot_main", "follow_watchdog")).toBe(true);

    // 2. Clone custom-endpoint auth/rate-limit or non-pooled backend error must NEVER arm agent:<mainBotId>.
    expect(cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "codex-cli",
      code: "unauthorized",
      message: "custom key invalid",
      hasCustomEndpoint: true,
      isClone: true,
    })).toBeNull();
    expect(cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "cursor",
      code: "rate_limited",
      message: "429",
      hasCustomEndpoint: false,
      isClone: true,
    })).toBeNull();
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();

    // 3. Clone on a DIFFERENT managed pool (claude) does NOT affect codex-cli main bot.
    const claudeEntry = cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "Usage limit exceeded",
      hasCustomEndpoint: false,
      isClone: true,
    });
    expect(claudeEntry?.kind).toBe("usage_limit");
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();

    // 4. Clone sharing the EXACT same managed pool + accountId legitimately arms shared pool cooldown.
    const sharedEntry = cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "codex-cli",
      accountId: "acc_main",
      code: "codex.usage_limit_exceeded",
      message: "Usage limit exceeded",
      hasCustomEndpoint: false,
      isClone: true,
    });
    expect(sharedEntry?.kind).toBe("usage_limit");
    expect(cooldown.getActiveCooldown("bot_main")?.kind).toBe("usage_limit");
    cooldown.dispose();
  });

  it("R1 P1-3/P2-1: real AgentProcessManager clone workload runtime errors emit isClone:true and never arm main-bot cooldown or leak main accountId to cached quota lookup", async () => {
    const observedErrors: Array<Parameters<WakeCooldownController["observeRuntimeError"]>[0]> = [];
    const quotaLookups: Array<{ pool: string; accountId: string | null }> = [];
    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_main", hasCustomEndpoint: false }),
      getCachedQuotaResetAt: (pool, accountId) => {
        quotaLookups.push({ pool, accountId });
        return undefined;
      },
      now: () => Date.parse("2026-04-01T12:00:00.000Z"),
    });

    // P2-1: clone on different managed backend (claude vs main codex-cli) with omitted accountId must pass null (never acc_main)!
    cooldown.observeRuntimeError({
      agentId: "bot_main",
      backendId: "claude",
      code: "claude.usage_limit_exceeded",
      message: "Usage limit exceeded",
      hasCustomEndpoint: false,
      isClone: true,
    });
    expect(quotaLookups).toEqual([{ pool: "claude", accountId: null }]);
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();

    // P1-3: real AgentProcessManager clone workload -> emitWorkloadRuntimeError -> WakeCooldownController.observeRuntimeError.
    const dir = makeTmp("clone-cooldown-p13-");
    let spawnAttempt = 0;
    const manager = new AgentProcessManager({
      driverFor: (_id, cfg) => ({ id: (cfg?.runtime ?? "codex-cli") as BuiltinBackendId }),
      baseContextFor: (id) => ({ agentId: id, launchId: "l_main", workingDirectory: dir }),
      onRuntimeError: (info) => {
        observedErrors.push(info);
        cooldown.observeRuntimeError(info);
      },
      idleTimeoutMs: 60_000,
    });

    // Register a clone workload that fails spawn with definitive EPERM on attempt 1, then fails mid-turn with custom-endpoint 401 on attempt 2.
    manager.registerWorkload(
      {
        kind: "clone",
        workloadId: "clone:bot_main:bot_clone",
        ownerAgentId: "bot_main",
        cloneHandle: "bot_clone",
        idleTimeoutMs: 60_000,
        driverFor: (cfg) => ({ id: (cfg?.runtime ?? "claude") as BuiltinBackendId }),
        baseContextFor: () => ({ agentId: "bot_main", launchId: "l_clone", workingDirectory: dir }),
        sessionFactory: async () => {
          spawnAttempt += 1;
          const listeners: Array<(res: IteratorResult<unknown>) => void> = [];
          const queue: unknown[] = [];
          let closed = false;
          const push = (ev: unknown) => {
            const waiter = listeners.shift();
            if (waiter) waiter({ value: ev, done: false });
            else queue.push(ev);
          };
          const endEvents = () => {
            closed = true;
            while (listeners.length > 0) listeners.shift()!({ value: undefined, done: true });
          };
          let resolveClosed!: (r: unknown) => void;
          const closedP = new Promise((r) => { resolveClosed = r; });
          const session = {
            backend: "claude",
            sessionInstanceId: `si_clone_${spawnAttempt}`,
            events: {
              [Symbol.asyncIterator]: () => ({
                next: () => {
                  if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
                  if (closed) return Promise.resolve({ value: undefined, done: true });
                  return new Promise<IteratorResult<unknown>>((r) => listeners.push(r));
                },
              }),
            },
            closed: closedP,
            snapshot: () => ({
              backend: "claude",
              state: "idle",
              sessionId: "s_c",
              sessionInstanceId: `si_clone_${spawnAttempt}`,
            }),
            start: async () => {
              if (spawnAttempt === 1) {
                return {
                  status: "rejected",
                  reason: "failed_to_start",
                  error: {
                    category: "process",
                    code: "failed_to_start",
                    message: "clone EPERM",
                    retryable: false,
                    details: { errno: "EPERM", stage: "spawn" },
                  },
                };
              }
              const sid = `si_clone_${spawnAttempt}`;
              queueMicrotask(() => {
                push({ type: "session_started", sessionInstanceId: sid, backendSessionId: "s_clone_2" });
                push({ type: "turn_started", sessionInstanceId: sid, turnId: "t_c2", commandIds: ["c_turn"] });
                push({
                  type: "command_failed",
                  sessionInstanceId: sid,
                  scope: "turn",
                  commandId: "c_turn",
                  turnId: "t_c2",
                  error: {
                    category: "runtime",
                    code: "unauthorized",
                    message: "custom endpoint 401",
                    retryable: false,
                  },
                });
              });
              return { status: "accepted", delivery: "prompt", commandId: "c_turn", turnId: "t_c2" };
            },
            send: async () => ({ status: "accepted", delivery: "prompt", commandId: "c_send", turnId: "t_c" }),
            interrupt: async () => ({ status: "accepted" }),
            stop: async () => {
              endEvents();
              resolveClosed({ outcome: "stopped", requested: true, backendSessionId: null, cleanup: { status: "ok" } });
              return { status: "stopped" };
            },
          } as unknown as DaemonAgentSession;
          return session;
        },
      },
      {
        runtimeConfig: {
          version: 1,
          runtime: "claude",
          mode: "auto",
          model: { mode: "default" },
          provider: { kind: "custom", baseUrl: "https://clone.invalid", apiKey: "bad" },
        } as never,
      },
    );

    manager.deliver("clone:bot_main:bot_clone", { id: "c_spawn", text: "go 1" });
    await vi.waitFor(() => expect(observedErrors.some((e) => e.code === "failed_to_start")).toBe(true));
    expect(observedErrors.find((e) => e.code === "failed_to_start")).toMatchObject({
      agentId: "bot_main",
      isClone: true,
      errno: "EPERM",
    });
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();
    await vi.waitFor(() => expect(manager.snapshot().agents["clone:bot_main:bot_clone"]?.status).toBe("idle"));

    manager.deliver("clone:bot_main:bot_clone", { id: "c_turn", text: "go 2" });
    await vi.waitFor(() => expect(observedErrors.some((e) => e.code === "unauthorized")).toBe(true));
    expect(observedErrors.find((e) => e.code === "unauthorized")).toMatchObject({
      agentId: "bot_main",
      isClone: true,
      hasCustomEndpoint: true,
    });
    expect(cooldown.getActiveCooldown("bot_main")).toBeNull();

    await manager.stopAll();
    cooldown.dispose();
  });

  it("R1 P2-2: direct-paced 5m replay through AgentRouter avoids 0ms retry loops on 3rd failure, paces 3rd DM to 10m, and preserves 5m delay across both ambient/direct merge orders", async () => {
    let nowMs = Date.parse("2026-04-01T12:00:00.000Z");
    const timers: Array<{ id: number; cb: () => void; delay: number; cleared: boolean }> = [];
    const delivered: Array<{ agentId: string; seq?: number }> = [];
    let listener: ((cmd: Parameters<WakeCooldownController["deferWake"]>[0]) => Promise<void> | void) | null = null;
    const baseCfg = { version: 1, runtime: "codex-cli", mode: "auto", model: { mode: "default" } } as never;
    const makeCmd = (
      agentId: string,
      seq: number,
      direct: boolean,
    ): Parameters<WakeCooldownController["deferWake"]>[0] => ({
      type: "agent:wake",
      agentId,
      launchId: `l-${agentId}-${seq}`,
      config: baseCfg,
      unreadNotice: {
        kind: "unread_notice",
        channel: direct ? "/.group/g1" : "/srv#1/general",
        latestSeq: seq,
        direct,
      },
    });

    const cooldown = new WakeCooldownController({
      resolveScope: () => ({ backendId: "codex-cli", accountId: "acc_1", hasCustomEndpoint: false }),
      onReplayDeferredWake: (cmd) => { void listener?.({ ...cmd, launchId: `replay-${cmd.unreadNotice.latestSeq}` }); },
      now: () => nowMs,
      setTimer: (cb, delay) => {
        const entry = { id: timers.length + 1, cb, delay, cleared: false };
        timers.push(entry);
        return entry.id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (t) => {
        const entry = timers.find((item) => item.id === (t as unknown as number));
        if (entry) entry.cleared = true;
      },
    });

    const router = new AgentRouter({
      manager: {
        register: vi.fn(),
        deliver: vi.fn((agentId: string, msg: { seq?: number }) => {
          delivered.push({ agentId, seq: msg.seq });
          return true;
        }),
        snapshot: () => ({ agents: {} }),
      } as never,
      channel: {
        onCommand: (cb: typeof listener) => { listener = cb; },
        onResync: vi.fn(),
        reportReady: vi.fn(async () => {}),
        sendReady: vi.fn(),
        reportWakeAck: vi.fn(async () => {}),
        reportStoppedAck: vi.fn(async () => {}),
        reportSessionError: vi.fn(async () => {}),
        releaseInFlight: vi.fn(),
      } as never,
      runtimeReport: [{ id: "codex-cli" }],
      deferWakeIfCooledDown: (cmd, options) => cooldown.deferWake(cmd, options),
    });
    await router.start();

    // (a) 6h auth cooldown: probe 1 at T0 -> fails (consecutiveFailures=2) -> DM 2 at T0+30s paced to T0+5m
    //     -> timer fires at T0+5m -> replayed via AgentRouter/deferWake -> fails again (error #3, ZERO 0ms loop!)
    //     -> DM 3 at T0+5m10s paces cleanly to T0+10m!
    cooldown.observeRuntimeError({ agentId: "bot_a", backendId: "codex-cli", code: "unauthorized", message: "401 #1" });
    await listener!(makeCmd("bot_a", 1, true));
    expect(delivered).toHaveLength(1);
    cooldown.observeRuntimeError({ agentId: "bot_a", backendId: "codex-cli", code: "unauthorized", message: "401 #2" });

    nowMs += 30_000;
    await listener!(makeCmd("bot_a", 2, true));
    expect(delivered).toHaveLength(1);
    const probe2Timer = timers.at(-1)!;
    expect(probe2Timer.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 30_000);

    // Fire at T0 + 5m -> replayed cleanly through AgentRouter -> stamps lastDirectProbeAt = T0+5m!
    nowMs += DIRECT_WAKE_PROBE_INTERVAL_MS - 30_000;
    const timersBeforeProbe2 = timers.length;
    probe2Timer.cb();
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.seq).toBe(2);
    // Probe fails again (#3) -> MUST NOT arm any 0ms retry timer!
    cooldown.observeRuntimeError({ agentId: "bot_a", backendId: "codex-cli", code: "unauthorized", message: "401 #3" });
    expect(timers.length).toBe(timersBeforeProbe2);

    // DM 3 at T0+5m10s paces to T0+10m (4m50s remaining).
    nowMs += 10_000;
    await listener!(makeCmd("bot_a", 3, true));
    expect(delivered).toHaveLength(2);
    expect(timers.at(-1)!.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000);

    // (b) Merge order 1: ambient first (6h) then direct -> timer shrinks to 5m probe window!
    cooldown.dropDeferredWake("bot_a");
    await listener!(makeCmd("bot_a", 10, false));
    expect(timers.at(-1)!.delay).toBeGreaterThan(DIRECT_WAKE_PROBE_INTERVAL_MS);
    await listener!(makeCmd("bot_a", 11, true));
    expect(timers.at(-1)!.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000);

    // (c) Merge order 2: direct first (5m) then ambient -> timer STAYS at 5m (NEVER pushed back to 6h)!
    await listener!(makeCmd("bot_a", 12, false));
    expect(timers.at(-1)!.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000);

    // (d) R2 P2: deferred immediate wake evaluated under spawn_failure cooldown MUST replay at nowMs (0ms), not active.untilMs!
    cooldown.dropDeferredWake("bot_a");
    cooldown.clearAgent("bot_a");
    cooldown.observeRuntimeError({
      agentId: "bot_a",
      backendId: "codex-cli",
      code: "failed_to_start",
      errno: "EPERM",
      message: "spawn EPERM",
    });
    // Defer ambient first (arms spawn_failure timer), then verify merging direct or flushing under spawn_failure targets nowMs (0ms)!
    expect(cooldown.deferWake(makeCmd("bot_a", 20, false), { immediate: false })).toBe(true);
    expect(timers.at(-1)!.delay).toBeGreaterThan(0);
    // Simulate ambient promoted by direct before flush: call deferWake({ immediate: false }) carrying direct:true notice
    // (or direct wake while spawn_failure is active) -> deferredReplayTargetMs MUST return nowMs (delayMs === 0)!
    expect(cooldown.deferWake(makeCmd("bot_a", 21, true), { immediate: false })).toBe(true);
    const spawnTimer = timers.at(-1)!;
    expect(spawnTimer.delay).toBe(0);
    spawnTimer.cb();
    await vi.waitFor(() => expect(delivered.some((d) => d.seq === 21)).toBe(true));

    cooldown.dispose();
  });
});
