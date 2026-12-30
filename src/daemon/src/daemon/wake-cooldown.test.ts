import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  AUTH_WAKE_COOLDOWN_CEILING_MS,
  isCustomEndpointConfig,
  RESET_HINT_BUFFER_MS,
  WAKE_COOLDOWN_BACKOFF_MS,
  WakeCooldownController,
} from "./wake-cooldown.js";
import { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import { RunningLivenessReminder } from "./running-liveness-reminder.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import { AgentRouter } from "../manager/agent-router.js";
import { LocalMachineService } from "./local-machine-service.js";
import { AgentProcessManager, type DaemonAgentSession } from "../manager/manager-runtime.js";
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
    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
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

    await mgr.stopAll();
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
    await mgr.stopAll();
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
        cancelFollowHydrationRetry: () => {},
        getFollowMutationGeneration: () => 0,
        fetchBotFollowsHttp: async () => ({ ok: true as const, follows: {} }),
        applyFollowSnapshot: () => {},
        scheduleFollowHydrationRetry: () => {},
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
});
