import { describe, it, expect } from "vitest";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";

describe("PullSendAlignmentGuard", () => {
  it("blocks same-channel send within parallelWindowMs (by ref or channelId) and allows at/after the window", () => {
    let now = 20_000;
    const guard = new PullSendAlignmentGuard({
      parallelWindowMs: 1_500,
      now: () => now,
    });

    guard.recordInboxPull("bot-a", {
      messages: [{ channel: "/Alook#5620/general" }],
      ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 830 }],
    });

    // Paired ack refreshes completedAtMs to the end of `alook inbox pull`.
    now += 200;
    guard.recordInboxAck("bot-a", {
      applied: [{ channel: "/Alook#5620/general", seq: 830 }],
    });

    // 1,400ms after ack (1,600ms after pull): still inside parallel/chained window.
    now += 1_400;
    const blocked = guard.checkSend("bot-a", { channel: "/alook#5620/general" });
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) {
      expect(blocked.reason).toBe("parallel_turn");
      expect(blocked.channel).toBe("/Alook#5620/general");
    }

    // Matches by channelId as well as case-insensitive channel ref.
    const byId = guard.checkSend("bot-a", { channelId: "ch_gen" });
    expect(byId.blocked).toBe(true);

    // At 1,500ms after ack: legitimate next turn is immediately allowed (no 60s PPID lock).
    now += 100;
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general" })).toEqual({ blocked: false });
    expect(guard.checkSend("bot-a", { channelId: "ch_gen" })).toEqual({ blocked: false });
    expect(guard.hasStateForAgent("bot-a")).toBe(false);
  });

  it("does not block empty pulls or unrelated channels", () => {
    const guard = new PullSendAlignmentGuard({ now: () => 1_000 });

    guard.recordInboxPull("bot-a", { messages: [] });
    expect(guard.hasStateForAgent("bot-a")).toBe(false);
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general" })).toEqual({ blocked: false });

    guard.recordInboxPull("bot-a", {
      messages: [{ channel: "/Alook#5620/general" }],
    });
    expect(guard.checkSend("bot-a", { channel: "/.dm/gus#1813" })).toEqual({ blocked: false });
  });

  it("strictly isolates state and in-flight waits across multiple bots on the same machine", async () => {
    const guard = new PullSendAlignmentGuard({ now: () => 5_000 });

    const releaseBotA = guard.beginInboxPull("bot-a");
    // Bot B never waits on Bot A's in-flight pull.
    await guard.waitForInFlightPulls("bot-b");

    guard.recordInboxPull("bot-a", {
      messages: [{ channel: "/Alook#5620/general" }],
      ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 830 }],
    });
    releaseBotA();

    // Bot A is blocked within the window, while Bot B sending to the exact same channel is untouched.
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general" }).blocked).toBe(true);
    expect(guard.checkSend("bot-b", { channel: "/Alook#5620/general" })).toEqual({ blocked: false });
    expect(guard.checkSend("bot-b", { channelId: "ch_gen" })).toEqual({ blocked: false });
  });
});
