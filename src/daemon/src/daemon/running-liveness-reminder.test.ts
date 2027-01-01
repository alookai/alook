import { describe, expect, it, vi } from "vitest";
import {
  buildLivenessReminderPrompt,
  DEFAULT_LIVENESS_REMINDER_INTERVAL_MS,
  formatSilentDuration,
  RunningLivenessReminder,
  type RunningLivenessActivity,
  type RunningLivenessReminderOptions,
  type RunningLivenessTelemetryEvent,
} from "./running-liveness-reminder.js";

function makeFakeClock(initialNow = 0) {
  let nowMs = initialNow;
  const timers: Array<{
    callback: () => void;
    delayMs: number;
    cancelled: boolean;
    fired: boolean;
    unrefCalls: number;
    unref: () => void;
  }> = [];

  return {
    now: () => nowMs,
    advance: (deltaMs: number) => { nowMs += deltaMs; },
    setTimer: (callback: () => void, delayMs: number) => {
      const entry = {
        callback: () => { entry.fired = true; callback(); },
        delayMs,
        cancelled: false,
        fired: false,
        unrefCalls: 0,
        unref() { entry.unrefCalls += 1; },
      };
      timers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (handle: ReturnType<typeof setTimeout>) => {
      const entry = timers.find((t) => t === (handle as unknown));
      if (entry) entry.cancelled = true;
    },
    timers,
    activeTimers: () => timers.filter((t) => !t.cancelled && !t.fired),
  };
}

function makeReminder(overrides: Partial<RunningLivenessReminderOptions> = {}) {
  const clock = makeFakeClock(0);
  const deliveries: Array<{ agentId: string; id: string; text: string }> = [];
  const telemetry: RunningLivenessTelemetryEvent[] = [];
  const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  let activity: RunningLivenessActivity = { parentRunning: true, hasWorkingClones: false };

  const reminder = new RunningLivenessReminder({
    getActivity: () => activity,
    deliver: (agentId, msg) => { deliveries.push({ agentId, ...msg }); return true; },
    onTelemetry: (ev) => telemetry.push(ev),
    onLog: (level, msg, fields) => logs.push({ level, msg, fields }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...overrides,
  });

  return {
    clock,
    deliveries,
    telemetry,
    logs,
    reminder,
    setActivity: (next: RunningLivenessActivity) => { activity = next; },
  };
}

describe("formatSilentDuration & buildLivenessReminderPrompt", () => {
  it("formats durations cleanly and builds a single unified reminder prompt", () => {
    expect(formatSilentDuration(0)).toBe("1 minute");
    expect(formatSilentDuration(59_600)).toBe("1 minute");
    expect(formatSilentDuration(60_000)).toBe("1 minute");
    expect(formatSilentDuration(30 * 60_000)).toBe("30 minutes");
    expect(formatSilentDuration(60 * 60_000)).toBe("1 hour");
    expect(formatSilentDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatSilentDuration(120 * 60_000)).toBe("2 hours");

    const prompt = buildLivenessReminderPrompt(30 * 60_000);
    expect(prompt).toBe(
      "[Liveness Reminder] You have been running continuously for 30 minutes without sending a message update. Consider sending a brief progress update to sync if appropriate (no need to reply to this reminder).",
    );
  });
});

describe("RunningLivenessReminder", () => {
  it("defers busy-parent 30m reminder to turn end (observeMainIdle) with fresh elapsed duration and repeats across turns", async () => {
    const h = makeReminder();

    h.reminder.observeActivity("bot-1", true);
    expect(h.reminder.isTracking("bot-1")).toBe(true);
    expect(h.clock.timers[0]!.delayMs).toBe(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);
    expect(h.clock.timers[0]!.unrefCalls).toBe(1);

    h.clock.advance(5 * 60_000);
    h.reminder.observeActivity("bot-1", true);
    expect(h.clock.timers).toHaveLength(1);

    // 30m timer fires while parent is still mid-turn -> latches pendingAfterTurn (0 mid-turn delivery).
    h.clock.advance(25 * 60_000);
    h.clock.timers[0]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(0);
    expect(h.telemetry).toHaveLength(0);

    // Turn finishes 35m later (total 1h 5m silent) -> flushes once with fresh "1h 5m" duration and target:"next_turn".
    h.clock.advance(35 * 60_000);
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]!.text).toContain("1h 5m");
    expect(h.telemetry[0]).toEqual({
      surface: "bot",
      target: "next_turn",
      outcome: "ok",
      durationMs: 65 * 60_000,
      value: 1,
    });

    // Next turn stays busy past the re-armed 30m window -> latches again and flushes as reminder #2 (1h 35m).
    h.setActivity({ parentRunning: true, hasWorkingClones: false });
    h.clock.advance(30 * 60_000);
    h.clock.timers[1]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(1);
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(2));
    expect(h.deliveries[1]!.text).toContain("1h 35m");
    expect(h.telemetry[1]).toEqual({
      surface: "bot",
      target: "next_turn",
      outcome: "ok",
      durationMs: 95 * 60_000,
      value: 2,
    });
    h.reminder.stop();
  });

  it("cancels a latched pendingAfterTurn reminder if the bot sends an outbound message before turn end, and resets count", async () => {
    const h = makeReminder({ intervalMs: 120_000 });

    h.reminder.observeOutboundMessage("bot-1");
    expect(h.clock.timers).toHaveLength(0);

    h.reminder.observeActivity("bot-1", true);
    expect(h.clock.timers[0]!.delayMs).toBe(120_000);
    h.clock.advance(120_000);
    h.clock.timers[0]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(0);

    // Outbound message before turn end clears pendingAfterTurn and resets the silence window.
    h.clock.advance(30_000);
    h.reminder.observeOutboundMessage("bot-1");
    expect(h.clock.timers[1]!.delayMs).toBe(120_000);

    // Turning idle after sending an outbound update must NOT fire a stale liveness reminder.
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(0);
    expect(h.reminder.isTracking("bot-1")).toBe(false);

    // Starting a new silent busy turn delivers after turn end with count reset to 1 ("2 minutes").
    h.setActivity({ parentRunning: true, hasWorkingClones: false });
    h.reminder.observeActivity("bot-1", true);
    h.clock.advance(120_000);
    h.clock.timers[2]!.callback();
    await Promise.resolve();
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]!.text).toContain("2 minutes");
    expect(h.telemetry[0]).toMatchObject({ target: "next_turn", value: 1 });
  });

  it("classifies clone-only (wake) and bot+clone (next_turn) surfaces, handles cancelPending and canDeliver, and skips if idle before fire", async () => {
    let allowDeliver = true;
    const h = makeReminder({ canDeliver: () => allowDeliver });
    h.setActivity({ parentRunning: false, hasWorkingClones: true });

    // Idle parent + working clones wakes immediately with target:"wake".
    h.reminder.observeActivity("bot-1", true);
    h.clock.advance(30 * 60_000);
    h.clock.timers[0]!.callback();
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]!.text).toContain("30 minutes");
    expect(h.telemetry[0]).toMatchObject({ surface: "clone", target: "wake", outcome: "ok" });

    // Parent + clone both running -> latches bot_and_clone and flushes on observeMainIdle(stillRunning:true).
    h.setActivity({ parentRunning: true, hasWorkingClones: true });
    h.clock.advance(30 * 60_000);
    h.clock.timers[1]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(1);
    h.setActivity({ parentRunning: false, hasWorkingClones: true });
    h.reminder.observeMainIdle("bot-1", true);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(2));
    expect(h.telemetry[1]).toMatchObject({ surface: "bot_and_clone", target: "next_turn", outcome: "ok" });

    // cancelPending while clones still working clears pendingAfterTurn and re-arms timer without delivering.
    h.setActivity({ parentRunning: true, hasWorkingClones: true });
    h.clock.advance(30 * 60_000);
    h.clock.timers[2]!.callback();
    await Promise.resolve();
    h.setActivity({ parentRunning: false, hasWorkingClones: true });
    h.reminder.cancelPending("bot-1");
    h.reminder.observeMainIdle("bot-1", true);
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(2);
    expect(h.clock.activeTimers()).toHaveLength(1);

    // canDeliver=false while clones working re-arms; when nothing running clears tracking.
    allowDeliver = false;
    h.clock.advance(30 * 60_000);
    h.clock.timers[3]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(2);
    expect(h.clock.activeTimers()).toHaveLength(1);

    // cancelPending when no clones working clears tracking cleanly.
    allowDeliver = true;
    h.setActivity({ parentRunning: true, hasWorkingClones: false });
    h.clock.advance(30 * 60_000);
    h.clock.timers[4]!.callback();
    await Promise.resolve();
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.cancelPending("bot-1");
    expect(h.reminder.isTracking("bot-1")).toBe(false);
    expect(h.clock.activeTimers()).toHaveLength(0);

    // Non-running right before fire clears tracking without delivering.
    h.reminder.observeActivity("bot-2", true);
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.clock.advance(30 * 60_000);
    h.clock.timers[5]!.callback();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(2);
    expect(h.reminder.isTracking("bot-2")).toBe(false);
  });

  it("handles async delivery races safely and suppresses false error telemetry/logs when stopped or cleared mid-delivery", async () => {
    let resolveDeliver: ((ok: boolean) => void) | null = null;
    let rejectDeliver: ((err: unknown) => void) | null = null;
    const h = makeReminder({
      deliver: () => new Promise<boolean>((resolve, reject) => {
        resolveDeliver = resolve;
        rejectDeliver = reject;
      }),
    });
    h.setActivity({ parentRunning: false, hasWorkingClones: true });

    // Outbound send mid-delivery re-arms for remaining new window.
    h.reminder.observeActivity("bot-1", true);
    h.clock.advance(30 * 60_000);
    h.clock.timers[0]!.callback();
    await vi.waitFor(() => expect(resolveDeliver).not.toBeNull());
    h.clock.advance(5 * 60_000);
    h.reminder.observeOutboundMessage("bot-1");
    h.clock.advance(1 * 60_000);
    resolveDeliver!(true);
    await vi.waitFor(() => expect(h.clock.timers).toHaveLength(2));
    expect(h.clock.timers[1]!.delayMs).toBe(29 * 60_000);
    expect(h.telemetry).toHaveLength(1);

    // clearAgent mid-delivery returning false -> 0 error telemetry, 0 warn logs, no re-arm.
    resolveDeliver = null;
    h.clock.advance(29 * 60_000);
    h.clock.timers[1]!.callback();
    await vi.waitFor(() => expect(resolveDeliver).not.toBeNull());
    h.reminder.observeActivity("bot-1", false);
    resolveDeliver!(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);
    expect(h.clock.activeTimers()).toHaveLength(0);

    // stop() mid-delivery rejecting -> 0 error telemetry, 0 warn logs, no re-arm.
    rejectDeliver = null;
    h.reminder.observeActivity("bot-2", true);
    h.clock.advance(30 * 60_000);
    h.clock.timers[2]!.callback();
    await vi.waitFor(() => expect(rejectDeliver).not.toBeNull());
    h.reminder.stop();
    rejectDeliver!(new Error("stopped mid-flight"));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.telemetry).toHaveLength(1);
    expect(h.logs).toHaveLength(0);
    expect(h.clock.activeTimers()).toHaveLength(0);
  });

  it("is fail-open on errors/telemetry throws, scrubs & truncates error logs, trips circuit breaker, and recovers on outbound send", async () => {
    let mode: "reject" | "throw_secret" | "throw_raw" | "ok" = "reject";
    let throwTelemetry = false;
    const h = makeReminder({
      intervalMs: 0,
      maxConsecutiveErrors: 3,
      deliver: () => {
        if (mode === "throw_secret") {
          throw new Error(`failed\nBearer superSecretToken123 aac_secret999 ${"x".repeat(220)}`);
        }
        if (mode === "throw_raw") throw "raw-error";
        return mode === "ok";
      },
      onTelemetry: (ev) => {
        h.telemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry failed");
      },
    });
    h.setActivity({ parentRunning: false, hasWorkingClones: true });

    h.reminder.observeActivity("bot-1", true);
    expect(h.clock.timers[0]!.delayMs).toBe(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);

    h.clock.advance(30 * 60_000);
    h.clock.timers[0]!.callback();
    await vi.waitFor(() => expect(h.telemetry).toHaveLength(1));
    expect(h.telemetry[0]).toMatchObject({ outcome: "error", errorCode: "deliver_rejected" });

    mode = "throw_secret";
    throwTelemetry = true;
    h.clock.advance(30 * 60_000);
    h.clock.timers[1]!.callback();
    await vi.waitFor(() => expect(h.telemetry).toHaveLength(2));
    expect(h.telemetry[1]).toMatchObject({ outcome: "error", errorCode: "deliver_threw" });
    const loggedError = String(h.logs[1]?.fields?.error ?? "");
    expect(loggedError).not.toContain("superSecretToken123");
    expect(loggedError).not.toContain("aac_secret999");
    expect(loggedError).not.toContain("\n");
    expect(loggedError.length).toBeLessThanOrEqual(160);

    mode = "throw_raw";
    throwTelemetry = false;
    h.clock.advance(30 * 60_000);
    h.clock.timers[2]!.callback();
    await vi.waitFor(() => expect(h.telemetry).toHaveLength(3));
    expect(h.logs[2]?.fields?.error).toBe("raw-error");
    expect(h.clock.timers).toHaveLength(3);
    expect(h.logs.some((l) => l.msg.includes("paused after consecutive delivery failures"))).toBe(true);

    mode = "ok";
    h.reminder.observeOutboundMessage("bot-1");
    h.clock.advance(30 * 60_000);
    h.clock.timers[3]!.callback();
    await vi.waitFor(() => expect(h.telemetry).toHaveLength(4));
    expect(h.telemetry[3]).toMatchObject({ outcome: "ok", value: 1 });

    // Idle flush failure clears tracking rather than re-arming a dead timer when nothing is running.
    mode = "reject";
    h.setActivity({ parentRunning: true, hasWorkingClones: false });
    h.reminder.observeActivity("bot-flush-err", true);
    h.clock.advance(30 * 60_000);
    h.clock.activeTimers().at(-1)!.callback();
    await Promise.resolve();
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-flush-err", false);
    await vi.waitFor(() => expect(h.telemetry).toHaveLength(5));
    expect(h.telemetry[4]).toMatchObject({ target: "next_turn", outcome: "error", errorCode: "deliver_rejected" });
    expect(h.reminder.isTracking("bot-flush-err")).toBe(false);
  });

  it("isolates multiple agents, cleans up on clearAgent/stop, and works with default Node timers", async () => {
    const h = makeReminder();
    h.reminder.clearAgent("never-tracked");
    h.reminder.cancelPending("never-tracked");
    h.reminder.observeMainIdle("never-tracked", false);
    h.reminder.observeActivity("bot-a", true);
    h.reminder.observeActivity("bot-b", true);
    h.reminder.clearAgent("bot-a");
    expect(h.reminder.isTracking("bot-a")).toBe(false);
    expect(h.reminder.isTracking("bot-b")).toBe(true);
    h.reminder.stop();
    expect(h.clock.activeTimers()).toHaveLength(0);
    h.reminder.observeActivity("bot-c", true);
    h.reminder.observeOutboundMessage("bot-c");
    h.reminder.observeMainIdle("bot-c", false);
    expect(h.clock.activeTimers()).toHaveLength(0);

    vi.useFakeTimers();
    try {
      const deliveries: string[] = [];
      const defaultReminder = new RunningLivenessReminder({
        getActivity: () => ({ parentRunning: false, hasWorkingClones: true }),
        deliver: (_agentId, msg) => { deliveries.push(msg.text); return true; },
      });
      defaultReminder.observeActivity("bot-default", true);
      await vi.advanceTimersByTimeAsync(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toContain("30 minutes");
      defaultReminder.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P1-2/P1-3: defers idle flush if Turn 2 starts synchronously (keeps latched) and self-heals tracking when clones stay running", async () => {
    const h = makeReminder();

    // P1-2: Turn 1 ends -> observeMainIdle queues microtask -> parked unread immediately starts Turn 2 (parentRunning=true).
    h.reminder.observeActivity("bot-1", true);
    h.clock.advance(30 * 60_000);
    h.clock.timers[0]!.callback();
    await Promise.resolve();
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    // Synchronously (before microtask runs), Turn 2 starts!
    h.setActivity({ parentRunning: true, hasWorkingClones: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.deliveries).toHaveLength(0);
    expect(h.telemetry).toHaveLength(0);

    // Once Turn 2 finishes idle, the still-latched reminder flushes cleanly!
    h.clock.advance(5 * 60_000);
    h.setActivity({ parentRunning: false, hasWorkingClones: false });
    h.reminder.observeMainIdle("bot-1", false);
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(1));
    expect(h.deliveries[0]!.text).toContain("35 minutes");
    expect(h.telemetry[0]).toMatchObject({ surface: "bot", target: "next_turn", outcome: "ok" });

    // P1-3: Untracked agent finishing main idle while clones still run self-heals tracking.
    h.reminder.clearAgent("bot-heal");
    h.setActivity({ parentRunning: false, hasWorkingClones: true });
    h.reminder.observeMainIdle("bot-heal", true);
    expect(h.reminder.isTracking("bot-heal")).toBe(true);
    h.clock.advance(30 * 60_000);
    h.clock.activeTimers().at(-1)!.callback();
    await vi.waitFor(() => expect(h.deliveries).toHaveLength(2));
    expect(h.deliveries[1]!.agentId).toBe("bot-heal");
    expect(h.telemetry[1]).toMatchObject({ surface: "clone", target: "wake", outcome: "ok" });

    // R3 P2-3: Clone finishes before observeMainIdle microtask runs -> live activity (stillRunning=false) clears tracking cleanly.
    const h2 = makeReminder({ canDeliver: () => false });
    h2.setActivity({ parentRunning: true, hasWorkingClones: true });
    h2.reminder.observeActivity("bot-stale-flag", true);
    h2.clock.advance(30 * 60_000);
    h2.clock.timers[0]!.callback();
    await Promise.resolve();
    h2.setActivity({ parentRunning: false, hasWorkingClones: true });
    h2.reminder.observeMainIdle("bot-stale-flag", true);
    // Clone finishes before microtask executes!
    h2.setActivity({ parentRunning: false, hasWorkingClones: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(h2.reminder.isTracking("bot-stale-flag")).toBe(false);
    expect(h2.clock.activeTimers()).toHaveLength(0);
  });
});
