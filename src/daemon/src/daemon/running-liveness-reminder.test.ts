import { describe, expect, it, vi } from "vitest";
import {
  buildLivenessReminderPrompt,
  DEFAULT_LIVENESS_REMINDER_INTERVAL_MS,
  formatSilentDuration,
  RunningLivenessReminder,
  type RunningLivenessActivity,
  type RunningLivenessTelemetryEvent,
} from "./running-liveness-reminder.js";

function makeFakeClock(initialNow = 10_000) {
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
    advance: (deltaMs: number) => {
      nowMs += deltaMs;
    },
    setTimer: (callback: () => void, delayMs: number) => {
      const entry = {
        callback: () => {
          entry.fired = true;
          callback();
        },
        delayMs,
        cancelled: false,
        fired: false,
        unrefCalls: 0,
        unref() {
          entry.unrefCalls += 1;
        },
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

describe("formatSilentDuration & buildLivenessReminderPrompt", () => {
  it("formats sub-minute, minute, whole-hour, and mixed hour-minute durations cleanly", () => {
    expect(formatSilentDuration(500)).toBe("500ms");
    expect(formatSilentDuration(15_000)).toBe("15s");
    expect(formatSilentDuration(59_400)).toBe("59s");
    expect(formatSilentDuration(59_600)).toBe("1 minute");
    expect(formatSilentDuration(60_000)).toBe("1 minute");
    expect(formatSilentDuration(30 * 60_000)).toBe("30 minutes");
    expect(formatSilentDuration(60 * 60_000)).toBe("1 hour");
    expect(formatSilentDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatSilentDuration(120 * 60_000)).toBe("2 hours");
  });

  it("tailors self-contained reminder copy to bot-only, clone-only, and bot+clone activity", () => {
    const botOnly = buildLivenessReminderPrompt(30 * 60_000, { parentRunning: true, hasWorkingClones: false });
    expect(botOnly).toContain("You have been running continuously for 30 minutes");
    expect(botOnly).not.toContain("local clone");

    const cloneOnly = buildLivenessReminderPrompt(60 * 60_000, { parentRunning: false, hasWorkingClones: true });
    expect(cloneOnly).toContain("Your local clone(s) have been running continuously for 1 hour");
    expect(cloneOnly).toContain("Check your active local clone(s)");

    const both = buildLivenessReminderPrompt(90 * 60_000, { parentRunning: true, hasWorkingClones: true });
    expect(both).toContain("You and your local clone(s) have been running continuously for 1h 30m");
    expect(both).toContain("Check your active local clone(s)");
  });
});

describe("RunningLivenessReminder", () => {
  it("arms a 30m unref'd timer on running, repeats at 30m/60m/90m, and emits WAE telemetry", async () => {
    const clock = makeFakeClock(0);
    const deliveries: Array<{ agentId: string; id: string; text: string }> = [];
    const telemetry: RunningLivenessTelemetryEvent[] = [];
    const activity: RunningLivenessActivity = { parentRunning: true, hasWorkingClones: false };

    const reminder = new RunningLivenessReminder({
      getActivity: () => activity,
      deliver: (agentId, msg) => {
        deliveries.push({ agentId, ...msg });
        return true;
      },
      onTelemetry: (ev) => telemetry.push(ev),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    reminder.observeActivity("bot-1", true);
    expect(reminder.isTracking("bot-1")).toBe(true);
    expect(clock.timers).toHaveLength(1);
    expect(clock.timers[0]!.delayMs).toBe(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);
    expect(clock.timers[0]!.unrefCalls).toBe(1);

    // Idempotent when already running.
    clock.advance(5 * 60_000);
    reminder.observeActivity("bot-1", true);
    expect(clock.timers).toHaveLength(1);

    // 30m fire
    clock.advance(25 * 60_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]!.text).toContain("30 minutes");
    expect(telemetry[0]).toEqual({
      surface: "bot",
      target: "steer",
      outcome: "ok",
      durationMs: 30 * 60_000,
      value: 1,
    });

    // 60m fire
    expect(clock.timers).toHaveLength(2);
    expect(clock.timers[1]!.delayMs).toBe(30 * 60_000);
    clock.advance(30 * 60_000);
    clock.timers[1]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]!.text).toContain("1 hour");
    expect(telemetry[1]).toEqual({
      surface: "bot",
      target: "steer",
      outcome: "ok",
      durationMs: 60 * 60_000,
      value: 2,
    });

    // 90m fire
    clock.advance(30 * 60_000);
    clock.timers[2]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(3));
    expect(deliveries[2]!.text).toContain("1h 30m");
    expect(telemetry[2]?.value).toBe(3);

    reminder.stop();
  });

  it("resets the silence window and reminder count when an outbound message is sent", async () => {
    const clock = makeFakeClock(0);
    const deliveries: Array<{ id: string; text: string }> = [];
    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
      deliver: (_agentId, msg) => {
        deliveries.push(msg);
        return true;
      },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Outbound message while not running is a no-op.
    reminder.observeOutboundMessage("bot-1");
    expect(clock.timers).toHaveLength(0);

    reminder.observeActivity("bot-1", true);
    clock.advance(30 * 60_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]!.text).toContain("30 minutes");

    // 10m later, bot sends an outbound message -> cancels prior timer and resets clock to 40m.
    clock.advance(10 * 60_000);
    const prevTimer = clock.timers[1]!;
    reminder.observeOutboundMessage("bot-1");
    expect(prevTimer.cancelled).toBe(true);
    expect(clock.timers).toHaveLength(3);
    expect(clock.timers[2]!.delayMs).toBe(30 * 60_000);

    // 30m after the outbound message -> reports 30 minutes again (not 70 minutes).
    clock.advance(30 * 60_000);
    clock.timers[2]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]!.text).toContain("30 minutes");
  });

  it("classifies clone-only and bot+clone surfaces/targets accurately and skips if non-running right before fire", async () => {
    const clock = makeFakeClock(0);
    let activity: RunningLivenessActivity = { parentRunning: false, hasWorkingClones: true };
    const deliveries: Array<{ agentId: string; text: string }> = [];
    const telemetry: RunningLivenessTelemetryEvent[] = [];

    const reminder = new RunningLivenessReminder({
      getActivity: () => activity,
      deliver: (agentId, msg) => {
        deliveries.push({ agentId, text: msg.text });
        return true;
      },
      onTelemetry: (ev) => telemetry.push(ev),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    reminder.observeActivity("bot-1", true);
    clock.advance(30 * 60_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(1));
    expect(deliveries[0]!.text).toContain("Your local clone(s)");
    expect(telemetry[0]).toMatchObject({ surface: "clone", target: "wake", outcome: "ok" });

    // Both parent and clone running at 60m -> bot_and_clone + steer.
    activity = { parentRunning: true, hasWorkingClones: true };
    clock.advance(30 * 60_000);
    clock.timers[1]!.callback();
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries[1]!.text).toContain("You and your local clone(s)");
    expect(telemetry[1]).toMatchObject({ surface: "bot_and_clone", target: "steer", outcome: "ok" });

    // Race: both parent and clone finished right before 90m timer fires -> skips cleanly without waking.
    activity = { parentRunning: false, hasWorkingClones: false };
    clock.advance(30 * 60_000);
    clock.timers[2]!.callback();
    await Promise.resolve();
    expect(deliveries).toHaveLength(2);
    expect(telemetry).toHaveLength(2);
    expect(reminder.isTracking("bot-1")).toBe(false);
    expect(clock.activeTimers()).toHaveLength(0);
  });

  it("handles async delivery races safely when outbound send or idle happens mid-delivery", async () => {
    const clock = makeFakeClock(0);
    let resolveDeliver: ((ok: boolean) => void) | null = null;
    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: false, hasWorkingClones: true }),
      deliver: () => new Promise<boolean>((resolve) => { resolveDeliver = resolve; }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    reminder.observeActivity("bot-1", true);
    clock.advance(30 * 60_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(resolveDeliver).not.toBeNull());

    // While async delivery is in-flight, outbound message arrives at t=35m.
    clock.advance(5 * 60_000);
    reminder.observeOutboundMessage("bot-1");
    expect(clock.timers).toHaveLength(1);

    // Delivery resolves at t=36m -> re-arms for remaining 29m (t=35m + 30m - 36m).
    clock.advance(1 * 60_000);
    resolveDeliver!(true);
    await vi.waitFor(() => expect(clock.timers).toHaveLength(2));
    expect(clock.timers[1]!.delayMs).toBe(29 * 60_000);

    // Next fire: agent goes idle while delivery is pending -> must NOT re-arm after resolution.
    resolveDeliver = null;
    clock.advance(29 * 60_000);
    clock.timers[1]!.callback();
    await vi.waitFor(() => expect(resolveDeliver).not.toBeNull());

    reminder.observeActivity("bot-1", false);
    resolveDeliver!(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(reminder.isTracking("bot-1")).toBe(false);
    expect(clock.timers).toHaveLength(2);
    expect(clock.activeTimers()).toHaveLength(0);
  });

  it("is fail-open on delivery errors and telemetry throws, trips circuit breaker after 3 errors, and recovers on outbound send", async () => {
    const clock = makeFakeClock(0);
    const logs: Array<{ level: string; msg: string }> = [];
    const telemetry: RunningLivenessTelemetryEvent[] = [];
    let mode: "reject" | "throw" | "ok" = "reject";
    let throwTelemetry = false;

    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
      deliver: () => {
        if (mode === "throw") throw new Error("boom");
        return mode === "ok";
      },
      onTelemetry: (ev) => {
        telemetry.push(ev);
        if (throwTelemetry) throw new Error("telemetry failed");
      },
      onLog: (level, msg) => logs.push({ level, msg }),
      maxConsecutiveErrors: 3,
      intervalMs: 0,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    // Non-positive intervalMs falls back to 30m default.
    reminder.observeActivity("bot-1", true);
    expect(clock.timers[0]!.delayMs).toBe(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);

    // Error 1: deliver returns false.
    clock.advance(30 * 60_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(telemetry).toHaveLength(1));
    expect(telemetry[0]).toMatchObject({ outcome: "error", errorCode: "deliver_rejected" });

    // Error 2: deliver throws + telemetry throws (both fail-open).
    mode = "throw";
    throwTelemetry = true;
    clock.advance(30 * 60_000);
    clock.timers[1]!.callback();
    await vi.waitFor(() => expect(telemetry).toHaveLength(2));
    expect(telemetry[1]).toMatchObject({ outcome: "error", errorCode: "deliver_threw" });

    // Error 3: trips circuit breaker -> no further timer armed.
    throwTelemetry = false;
    clock.advance(30 * 60_000);
    clock.timers[2]!.callback();
    await vi.waitFor(() => expect(telemetry).toHaveLength(3));
    expect(clock.timers).toHaveLength(3);
    expect(logs.some((l) => l.msg.includes("paused after consecutive delivery failures"))).toBe(true);

    // Outbound message clears error pause and re-arms.
    mode = "ok";
    reminder.observeOutboundMessage("bot-1");
    expect(clock.timers).toHaveLength(4);
    clock.advance(30 * 60_000);
    clock.timers[3]!.callback();
    await vi.waitFor(() => expect(telemetry).toHaveLength(4));
    expect(telemetry[3]).toMatchObject({ outcome: "ok", value: 1 });
  });

  it("isolates multiple agents and cancels all timers on clearAgent and stop", () => {
    const clock = makeFakeClock(0);
    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
      deliver: () => true,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    reminder.observeActivity("bot-a", true);
    reminder.observeActivity("bot-b", true);
    expect(clock.activeTimers()).toHaveLength(2);

    reminder.clearAgent("bot-a");
    expect(reminder.isTracking("bot-a")).toBe(false);
    expect(reminder.isTracking("bot-b")).toBe(true);
    expect(clock.activeTimers()).toHaveLength(1);

    reminder.stop();
    expect(reminder.isTracking("bot-b")).toBe(false);
    expect(clock.activeTimers()).toHaveLength(0);

    // Post-stop calls are ignored, and clearing an untracked agent is a no-op.
    reminder.clearAgent("never-tracked");
    reminder.observeActivity("bot-c", true);
    reminder.observeOutboundMessage("bot-c");
    expect(clock.activeTimers()).toHaveLength(0);
  });

  it("supports explicit positive intervalMs, untracked clearAgent, and stop() while async delivery is in-flight", async () => {
    const clock = makeFakeClock(0);
    let resolveDeliver: ((ok: boolean) => void) | null = null;
    const reminder = new RunningLivenessReminder({
      getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
      deliver: () => new Promise<boolean>((resolve) => { resolveDeliver = resolve; }),
      intervalMs: 120_000,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    reminder.clearAgent("not-tracked");
    reminder.observeActivity("bot-1", true);
    expect(clock.timers[0]!.delayMs).toBe(120_000);

    clock.advance(120_000);
    clock.timers[0]!.callback();
    await vi.waitFor(() => expect(resolveDeliver).not.toBeNull());

    reminder.stop();
    resolveDeliver!(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(clock.activeTimers()).toHaveLength(0);
    expect(reminder.isTracking("bot-1")).toBe(false);
  });

  it("works end-to-end with default Node timers and handles non-Error throws", async () => {
    vi.useFakeTimers();
    try {
      const deliveries: string[] = [];
      const logs: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
      let failOnce = true;

      const reminder = new RunningLivenessReminder({
        getActivity: () => ({ parentRunning: true, hasWorkingClones: false }),
        deliver: (_agentId, msg) => {
          if (failOnce) {
            failOnce = false;
            throw "string-failure";
          }
          deliveries.push(msg.text);
          return true;
        },
        onLog: (level, msg, fields) => logs.push({ level, msg, fields }),
      });

      reminder.observeActivity("bot-default", true);
      await vi.advanceTimersByTimeAsync(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);
      expect(logs.some((l) => l.fields?.error === "string-failure")).toBe(true);

      await vi.advanceTimersByTimeAsync(DEFAULT_LIVENESS_REMINDER_INTERVAL_MS);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toContain("1 hour");

      reminder.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
