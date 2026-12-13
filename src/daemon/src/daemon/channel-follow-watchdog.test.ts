import { describe, expect, it, vi } from "vitest";
import {
  ChannelFollowWatchdog,
  FOLLOW_BACKOFF_SCHEDULE_MS,
  FOLLOW_HARD_TTL_MS,
} from "./channel-follow-watchdog";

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

  return {
    now: () => nowMs,
    setTimer,
    clearTimer,
    advanceBy,
    activeCount: () => timers.size,
    nextDelayMs: () => {
      const entries = [...timers.values()];
      return entries.length === 1 ? entries[0]!.delayMs : undefined;
    },
  };
}

describe("ChannelFollowWatchdog", () => {
  it("runs independent per-channel 1m -> 5m -> 15m -> 30m -> 45m -> 60m backoff, includes markRefs only, and auto-unfollows at 60m", async () => {
    const clock = createFakeClock();
    const delivered: Array<{ agentId: string; text: string }> = [];
    const autoUnfollowed: Array<{ agentId: string; channels: string[] }> = [];
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (agentId, msg) => {
        delivered.push({ agentId, text: msg.text });
        return true;
      },
      onAutoUnfollow: (agentId, entries) => {
        autoUnfollowed.push({ agentId, channels: entries.map((e) => e.channel) });
      },
    });

    expect(FOLLOW_BACKOFF_SCHEDULE_MS).toEqual([
      60_000,
      5 * 60_000,
      15 * 60_000,
      30 * 60_000,
      45 * 60_000,
      60 * 60_000,
    ]);

    watchdog.applyMutation({
      agentId: "bot_1",
      state: "following",
      channelId: "c1",
      channel: "/Alook#5620/gus-infra",
      resetBackoff: true,
      markRefs: ["/Alook#5620/gus-infra#3033"],
    });

    expect(clock.activeCount()).toBe(1);
    expect(clock.nextDelayMs()).toBe(60_000);

    // 1m -> 5m -> 15m -> 30m -> 45m -> 60m (auto-unfollow)
    await clock.advanceBy(60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.text).toContain("/Alook#5620/gus-infra (idle 1m)");
    expect(delivered[0]!.text).toContain("• /Alook#5620/gus-infra#3033");
    expect(delivered[0]!.text).toContain(
      "If marked work is still progressing, follow up to ask for results or move it forward — do not cancel follow.",
    );
    expect(delivered[0]!.text).toContain(
      "Only pause follow (`alook message property set -h`, `\"follow\":false`) after the blocker explicitly confirms to pause.",
    );
    expect(delivered[0]!.text).toContain(
      "If finished, remove the mark (`alook message property remove -h`).",
    );
    expect(delivered[0]!.text).not.toContain("If a task needs a push");
    expect(delivered[0]!.text).not.toContain("To pause or resume reminders");
    expect(clock.nextDelayMs()).toBe(5 * 60_000);

    await clock.advanceBy(5 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(clock.nextDelayMs()).toBe(15 * 60_000);

    await clock.advanceBy(15 * 60_000);
    expect(delivered).toHaveLength(3);
    expect(clock.nextDelayMs()).toBe(30 * 60_000);

    await clock.advanceBy(30 * 60_000);
    expect(delivered).toHaveLength(4);
    expect(clock.nextDelayMs()).toBe(45 * 60_000);

    await clock.advanceBy(45 * 60_000);
    expect(delivered).toHaveLength(5);
    expect(clock.nextDelayMs()).toBe(60 * 60_000);
    expect(autoUnfollowed).toEqual([]);

    await clock.advanceBy(60 * 60_000);
    expect(delivered).toHaveLength(6);
    expect(delivered[5]!.text).toContain("idle 60m — auto-unfollowed; marks kept");
    expect(autoUnfollowed).toEqual([{ agentId: "bot_1", channels: ["/Alook#5620/gus-infra"] }]);
    expect(watchdog.hasFollowedChannels("bot_1")).toBe(false);
    expect(clock.activeCount()).toBe(0);

    watchdog.stop();
  });

  it("keeps sibling channel clocks independent, preserves remaining time across busy, and only resets on external message or resetBackoff:true", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({
      agentId: "bot_1",
      state: "following",
      channelId: "c1",
      channel: "/Alook#5620/ch-a",
      resetBackoff: true,
      markRefs: ["/Alook#5620/ch-a#1"],
    });
    await clock.advanceBy(60_000);
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c1" })).toBe(1);

    // Adding a second channel does NOT reset c1's backoff step.
    watchdog.applyMutation({
      agentId: "bot_1",
      state: "following",
      channelId: "c2",
      channel: "/Alook#5620/ch-b",
      resetBackoff: true,
      markRefs: ["/Alook#5620/ch-b#1"],
    });
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c1" })).toBe(1);
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c2" })).toBe(0);
    expect(clock.nextDelayMs()).toBe(60_000);

    // Incoming message on c2 resets c2 only, leaving c1 untouched.
    await clock.advanceBy(60_000); // c2 fires at 1m (now step 1), c1 has 4m left
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c2" })).toBe(1);
    watchdog.observeIncomingChannelMessage("bot_1", "/Alook#5620/ch-b", "c2");
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c2" })).toBe(0);
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c1" })).toBe(1);

    // Note-only / partial-unfollow update (resetBackoff: false) updates markRefs without resetting clock.
    watchdog.applyMutation({
      agentId: "bot_1",
      state: "following",
      channelId: "c1",
      channel: "/Alook#5620/ch-a",
      resetBackoff: false,
      markRefs: ["/Alook#5620/ch-a#1", "/Alook#5620/ch-a#2"],
    });
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c1" })).toBe(1);

    // Becoming busy pauses remainingMs without resetting backoff; returning to idle resumes remaining time.
    watchdog.observeAgentActivity("bot_1", true);
    expect(clock.activeCount()).toBe(0);
    await clock.advanceBy(10 * 60_000);
    expect(delivered).toHaveLength(2);
    watchdog.observeAgentActivity("bot_1", false);
    expect(clock.nextDelayMs()).toBe(60_000); // c2 had 1m remaining

    // Explicit resetBackoff:true resets c1 back to 1m.
    watchdog.applyMutation({
      agentId: "bot_1",
      state: "following",
      channelId: "c1",
      channel: "/Alook#5620/ch-a",
      resetBackoff: true,
    });
    expect(watchdog.getBackoffStep("bot_1", { channelId: "c1" })).toBe(0);
    // Firing c1 after resetBackoff:true delivers the markRefs updated in-place by resetBackoff:false above.
    await clock.advanceBy(60_000);
    const latestReminder = delivered[delivered.length - 1] ?? "";
    expect(latestReminder).toContain("/Alook#5620/ch-a#1");
    expect(latestReminder).toContain("/Alook#5620/ch-a#2");

    // Unfollowing both clears state and timer.
    watchdog.applyMutation({ agentId: "bot_1", state: "unfollowed", channelId: "c1", channel: "/Alook#5620/ch-a" });
    watchdog.applyMutation({ agentId: "bot_1", state: "unfollowed", channelId: "c2", channel: "/Alook#5620/ch-b" });
    expect(clock.activeCount()).toBe(0);
    expect(watchdog.hasFollowedChannels("bot_1")).toBe(false);
  });

  it("verifies server follow state before waking, skips wake when server returns empty, and falls back on sync failure", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const syncAgentFollow = vi.fn();
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      syncAgentFollow,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "following", channelId: "c1", channel: "/Alook#5620/old-name" });

    syncAgentFollow.mockResolvedValueOnce([
      { channelId: "c1", channel: "/Alook#5620/new-name", updatedAt: "2026-12-04T06:00:00.000Z" },
    ]);
    await clock.advanceBy(60_000);
    expect(syncAgentFollow).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("/Alook#5620/new-name");

    syncAgentFollow.mockRejectedValueOnce(new Error("offline"));
    await clock.advanceBy(5 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("/Alook#5620/new-name");

    syncAgentFollow.mockResolvedValueOnce([]);
    await clock.advanceBy(15 * 60_000);
    expect(delivered).toHaveLength(2);
    expect(clock.activeCount()).toBe(0);
    expect(watchdog.hasFollowedChannels("bot_1")).toBe(false);
  });

  it("pauses local timer after 3 consecutive watchdog turn errors while keeping followed channels, and resumes on new channel or incoming message", async () => {
    const clock = createFakeClock();
    const delivered: string[] = [];
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (_agentId, msg) => {
        delivered.push(msg.text);
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "following", channelId: "c1", channel: "/Alook#5620/gus-infra" });

    await clock.advanceBy(60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(false);

    await clock.advanceBy(5 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(false);

    await clock.advanceBy(15 * 60_000);
    watchdog.observeTurnOutcome("bot_1", false);
    expect(watchdog.isPausedByError("bot_1")).toBe(true);
    expect(watchdog.hasFollowedChannels("bot_1")).toBe(true);
    expect(clock.activeCount()).toBe(0);

    await clock.advanceBy(2 * 60 * 60_000);
    expect(delivered).toHaveLength(3);

    // Routine WS reconnect hydrating the exact same follow set must NOT clear the circuit breaker.
    watchdog.hydrateAll({
      bot_1: [{ channelId: "c1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" }],
    });
    expect(watchdog.isPausedByError("bot_1")).toBe(true);
    expect(clock.activeCount()).toBe(0);

    // Hydrating a genuinely new followed channel clears error pause and arms 1m for the new channel.
    watchdog.hydrateAll({
      bot_1: [
        { channelId: "c1", channel: "/Alook#5620/gus-infra", updatedAt: "2026-12-04T06:00:00.000Z" },
        { channelId: "c2", channel: "/Alook#5620/gus-issues/#337", updatedAt: "2026-12-04T06:05:00.000Z" },
      ],
    });
    expect(watchdog.isPausedByError("bot_1")).toBe(false);
    expect(clock.nextDelayMs()).toBe(60_000);

    watchdog.stop();
  });

  it("expires stale follows exceeding the 3h cross-restart hard TTL immediately on hydrateAll", () => {
    const startMs = Date.parse("2026-12-10T10:00:00.000Z");
    const clock = createFakeClock(startMs);
    const expiredCalls: Array<{ agentId: string; channels: string[] }> = [];
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: () => true,
      onAutoUnfollow: (agentId, entries) => {
        expiredCalls.push({ agentId, channels: entries.map((e) => e.channel) });
      },
    });

    const staleAt = new Date(startMs - FOLLOW_HARD_TTL_MS - 60_000).toISOString();
    const freshAt = new Date(startMs - 10 * 60_000).toISOString();
    watchdog.hydrateAll({
      bot_1: [
        { channelId: "c_stale", channel: "/Alook#5620/stale", updatedAt: staleAt, lastActivityAt: staleAt },
        { channelId: "c_fresh", channel: "/Alook#5620/fresh", updatedAt: freshAt, lastActivityAt: freshAt },
      ],
    });

    expect(expiredCalls).toEqual([{ agentId: "bot_1", channels: ["/Alook#5620/stale"] }]);
    expect(watchdog.hasFollowedChannels("bot_1")).toBe(true);
    watchdog.stop();
  });

  it("delivers watchdog wakes without typing metadata and matches followed channels by id or ref", async () => {
    const clock = createFakeClock();
    const delivered: Array<{ agentId: string; id: string; text: string }> = [];
    const watchdog = new ChannelFollowWatchdog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      deliver: (agentId, msg) => {
        delivered.push({ agentId, id: msg.id, text: msg.text });
        return true;
      },
    });

    watchdog.applyMutation({ agentId: "bot_1", state: "following", channelId: "c1", channel: "/Alook#5620/gus-infra" });
    watchdog.applyMutation({ agentId: "bot_1", state: "following", channel: "/Alook#5620/no-id" });
    watchdog.applyMutation({ agentId: "bot_1", state: "unfollowed", channel: "/alook#5620/no-id" });

    await clock.advanceBy(60_000);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.agentId).toBe("bot_1");
    expect(delivered[0]!.text).toContain("/Alook#5620/gus-infra");
    expect(delivered[0]!.text).not.toContain("/Alook#5620/no-id");

    watchdog.stop();
  });
});
