import { describe, expect, it, vi } from "vitest";
import { ChannelFocusWatchdog, FOCUS_BACKOFF_SCHEDULE_MS } from "./channelFocusWatchdog";

function createFakeClock(startMs = 1_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { dueAt: number; delayMs: number; callback: () => void }>();

  const setTimer = (callback: () => void, delayMs: number) => {
    const id = nextId++;
    timers.set(id, { dueAt: nowMs + delayMs, delayMs, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  };
  const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    timers.delete(handle as unknown as number);
  };
  const advanceBy = async (deltaMs: number) => {
    const target = nowMs + deltaMs;
    while (true) {
      let next: { id: number; dueAt: number; callback: () => void } | null = null;
      for (const [id, entry] of timers) {
        if (entry.dueAt <= target && (!next || entry.dueAt < next.dueAt)) {
          next = { id, dueAt: entry.dueAt, callback: entry.callback };
        }
      }
      if (!next) break;
      timers.delete(next.id);
      nowMs = next.dueAt;
      next.callback();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
    nowMs = target;
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  return {
    now: () => nowMs,
    setTimer,
    clearTimer,
    advanceBy,
    flushMicrotasks,
    activeCount: () => timers.size,
    nextDelayMs: () => {
      const entries = [...timers.values()];
      return entries.length === 1 ? entries[0]!.delayMs : undefined;
    },
  };
}

describe("ChannelFocusWatchdog", () => {
  it("runs one per-bot clock with 1m -> 5m -> 15m -> 60m -> 60m repeat and merges focused channels", async () => {
    const clock = createFakeClock();
    const delivered: Array<{ agentId: string; text: string }> = [];
    const watchdog = new ChannelFocusWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (agentId, msg) => {
        delivered.push({ agentId, text: msg.text });
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c1", channel: "/Alook#5620/gus-infra" });
    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c2", channel: "/Alook#5620/gus-infra/#2608" });

    expect(clock.activeCount()).toBe(1);
    expect(clock.nextDelayMs()).toBe(FOCUS_BACKOFF_SCHEDULE_MS[0]);

    await clock.advanceBy(60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain("/Alook#5620/gus-infra");
    expect(delivered[0]!.text).toContain("/Alook#5620/gus-infra/#2608");
    expect(delivered[0]!.text).toContain("--end-focus");
    expect(clock.nextDelayMs()).toBe(5 * 60_000);

    await clock.advanceBy(5 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(clock.nextDelayMs()).toBe(15 * 60_000);

    await clock.advanceBy(15 * 60_000);
    expect(delivered).toHaveLength(3);
    expect(clock.nextDelayMs()).toBe(60 * 60_000);

    await clock.advanceBy(60 * 60_000);
    expect(delivered).toHaveLength(4);
    expect(clock.nextDelayMs()).toBe(60 * 60_000);

    await clock.advanceBy(60 * 60_000);
    expect(delivered).toHaveLength(5);
    expect(clock.nextDelayMs()).toBe(60 * 60_000);

    watchdog.stop();
  });

  it("cancels timer while busy, preserves backoff step on idle return, and resets only on incoming focused-channel messages or new focus", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const watchdog = new ChannelFocusWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c1", channel: "/Alook#5620/gus-infra" });
    await clock.advanceBy(60_000);
    expect(delivered).toHaveLength(1);
    expect(watchdog.getBackoffStep("bot_1")).toBe(1);

    // Becoming busy cancels timer; returning to idle resumes at 5m (not 1m).
    watchdog.observeAgentActivity("bot_1", true);
    expect(clock.activeCount()).toBe(0);
    await clock.advanceBy(10 * 60_000);
    expect(delivered).toHaveLength(1);

    watchdog.observeAgentActivity("bot_1", false);
    expect(clock.nextDelayMs()).toBe(5 * 60_000);

    // Unfocused channel message does NOT reset backoff.
    watchdog.observeIncomingChannelMessage("bot_1", "/Alook#5620/other", "c_other");
    expect(watchdog.getBackoffStep("bot_1")).toBe(1);
    expect(clock.nextDelayMs()).toBe(5 * 60_000);

    // Duplicate focus mutation on already-focused channel does NOT reset backoff.
    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c1", channel: "/Alook#5620/gus-infra" });
    expect(watchdog.getBackoffStep("bot_1")).toBe(1);

    // Incoming message in focused channel resets backoff to 1m.
    watchdog.observeIncomingChannelMessage("bot_1", "/Alook#5620/gus-infra");
    expect(watchdog.getBackoffStep("bot_1")).toBe(0);
    expect(clock.nextDelayMs()).toBe(60_000);

    // Ending the only focused channel stops timer and clears state.
    watchdog.applyMutation({ agentId: "bot_1", state: "unfocused", channelId: "c1", channel: "/Alook#5620/gus-infra" });
    expect(clock.activeCount()).toBe(0);
    expect(watchdog.hasFocusedChannels("bot_1")).toBe(false);
  });

  it("verifies server focus before waking, skips wake when server returns empty, and falls back on sync failure", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const syncAgentFocus = vi.fn();
    const watchdog = new ChannelFocusWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      syncAgentFocus,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c1", channel: "/Alook#5620/old-name" });

    // Server returns renamed channel ref.
    syncAgentFocus.mockResolvedValueOnce([
      { channelId: "c1", channel: "/Alook#5620/new-name", updatedAt: "2026-12-04T06:00:00.000Z" },
    ]);
    await clock.advanceBy(60_000);
    expect(syncAgentFocus).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("/Alook#5620/new-name");

    // Transient network error falls back to cached ref.
    syncAgentFocus.mockRejectedValueOnce(new Error("offline"));
    await clock.advanceBy(5 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("/Alook#5620/new-name");

    // Server reports channel deleted / unfocused -> skips wake and stops timer.
    syncAgentFocus.mockResolvedValueOnce([]);
    await clock.advanceBy(15 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(clock.activeCount()).toBe(0);
    expect(watchdog.hasFocusedChannels("bot_1")).toBe(false);
  });

  it("pauses local timer after 3 consecutive watchdog turn errors while keeping focused channels, and resumes on incoming message or clean turn", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const watchdog = new ChannelFocusWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "focused", channelId: "c1", channel: "/Alook#5620/gus-infra" });

    // Error #1
    await clock.advanceBy(60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(false);

    // Error #2
    await clock.advanceBy(5 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(false);

    // Error #3 -> circuit breaker pauses local timer, keeps focused set.
    await clock.advanceBy(15 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(true);
    expect(watchdog.hasFocusedChannels("bot_1")).toBe(true);
    expect(clock.activeCount()).toBe(0);

    await clock.advanceBy(2 * 60 * 60_000);
    expect(delivered).toHaveLength(3);

    // Routine WS reconnect hydrating the exact same focus set must NOT clear the circuit breaker.
    watchdog.hydrateAll({
      bot_1: [{ channelId: "c1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" }],
    });
    expect(watchdog.isPausedByError("bot_1")).toBe(true);
    expect(clock.activeCount()).toBe(0);
    await clock.advanceBy(2 * 60 * 60_000);
    expect(delivered).toHaveLength(3);

    // Hydrating a genuinely new focused channel clears error pause and resets to 1m.
    watchdog.hydrateAll({
      bot_1: [
        { channelId: "c1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" },
        { channelId: "c2", channel: "/Alook#5620/gus-issues/#337", updatedAt: "2026-12-04T06:05:00.000Z" },
      ],
    });
    expect(watchdog.isPausedByError("bot_1")).toBe(false);
    expect(clock.nextDelayMs()).toBe(60_000);

    // Pause again (3 errors) and verify incoming focused-channel message also clears error pause.
    await clock.advanceBy(60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    await clock.advanceBy(5 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    await clock.advanceBy(15 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(true);
    expect(delivered).toHaveLength(6);

    // New incoming message in focused channel clears error pause and resets to 1m.
    watchdog.observeIncomingChannelMessage("bot_1", "/Alook#5620/gus-infra");
    expect(watchdog.isPausedByError("bot_1")).toBe(false);
    expect(clock.nextDelayMs()).toBe(60_000);

    await clock.advanceBy(60_000);
    expect(delivered).toHaveLength(7);
    watchdog.observeTurnOutcome("bot_1", true);
    expect(watchdog.isPausedByError("bot_1")).toBe(false);
  });
});
