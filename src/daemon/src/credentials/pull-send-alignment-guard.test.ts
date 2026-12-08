import { describe, it, expect } from "vitest";
import {
  PullSendAlignmentGuard,
  parseShellPpidHeader,
} from "./pull-send-alignment-guard.js";

describe("parseShellPpidHeader", () => {
  it("parses positive integer PIDs and rejects invalid values", () => {
    expect(parseShellPpidHeader("42190")).toBe(42190);
    expect(parseShellPpidHeader(["1234", "5678"])).toBe(1234);
    expect(parseShellPpidHeader(undefined)).toBeNull();
    expect(parseShellPpidHeader("")).toBeNull();
    expect(parseShellPpidHeader("0")).toBeNull();
    expect(parseShellPpidHeader("-5")).toBeNull();
    expect(parseShellPpidHeader("123abc")).toBeNull();
  });
});

describe("PullSendAlignmentGuard", () => {
  it("blocks same-channel send from the same shell ppid even after parallelWindowMs", () => {
    let now = 10_000;
    const guard = new PullSendAlignmentGuard({
      parallelWindowMs: 1_500,
      samePpidTtlMs: 60_000,
      now: () => now,
    });

    guard.recordInboxPull("bot-a", {
      ppid: 9001,
      messages: [{ channel: "/Alook#5620/general" }],
      ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 830 }],
    });

    now += 5_000; // Beyond 1.5s, still same shell command (e.g. pull && slow_cmd && send)
    const verdict = guard.checkSend("bot-a", { channel: "/alook#5620/general", ppid: 9001 });
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) {
      expect(verdict.reason).toBe("same_shell");
      expect(verdict.channel).toBe("/Alook#5620/general");
    }

    // Matches by channelId as well as case-insensitive channel ref.
    const byId = guard.checkSend("bot-a", { channelId: "ch_gen", ppid: 9001 });
    expect(byId.blocked).toBe(true);

    // After samePpidTtlMs, PID reuse does not collide.
    now += 60_001;
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general", ppid: 9001 })).toEqual({ blocked: false });
  });

  it("blocks same-channel send from a different shell within parallelWindowMs and allows after", () => {
    let now = 20_000;
    const guard = new PullSendAlignmentGuard({
      parallelWindowMs: 1_500,
      samePpidTtlMs: 60_000,
      now: () => now,
    });

    guard.recordInboxPull("bot-a", {
      ppid: 1001,
      messages: [{ channel: "/Alook#5620/general" }],
    });

    // Paired ack refreshes completedAtMs to the end of `alook inbox pull`.
    now += 200;
    guard.recordInboxAck("bot-a", {
      ppid: 1001,
      applied: [{ channel: "/Alook#5620/general", seq: 830 }],
    });

    // 1,400ms after ack (1,600ms after pull): still inside parallel turn window.
    now += 1_400;
    const blocked = guard.checkSend("bot-a", { channel: "/Alook#5620/general", ppid: 2002 });
    expect(blocked.blocked).toBe(true);
    if (blocked.blocked) {
      expect(blocked.reason).toBe("parallel_turn");
    }

    // 1,500ms after ack with a different shell ppid: legitimate next turn passes.
    now += 100;
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general", ppid: 2002 })).toEqual({ blocked: false });
  });

  it("does not block empty pulls or unrelated channels", () => {
    const guard = new PullSendAlignmentGuard({ now: () => 1_000 });

    guard.recordInboxPull("bot-a", { ppid: 1001, messages: [] });
    expect(guard.hasStateForAgent("bot-a")).toBe(false);
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general", ppid: 1001 })).toEqual({ blocked: false });

    guard.recordInboxPull("bot-a", {
      ppid: 1001,
      messages: [{ channel: "/Alook#5620/general" }],
    });
    expect(guard.checkSend("bot-a", { channel: "/.dm/gus#1813", ppid: 1001 })).toEqual({ blocked: false });
  });

  it("strictly isolates state and in-flight waits across multiple bots on the same machine", async () => {
    const guard = new PullSendAlignmentGuard({ now: () => 5_000 });

    const releaseBotA = guard.beginInboxPull("bot-a");
    // Bot B never waits on Bot A's in-flight pull.
    await guard.waitForInFlightPulls("bot-b");

    guard.recordInboxPull("bot-a", {
      ppid: 7777,
      messages: [{ channel: "/Alook#5620/general" }],
      ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 830 }],
    });
    releaseBotA();

    // Bot A is blocked, while Bot B sending to the exact same channel (even same ppid) is untouched.
    expect(guard.checkSend("bot-a", { channel: "/Alook#5620/general", ppid: 7777 }).blocked).toBe(true);
    expect(guard.checkSend("bot-b", { channel: "/Alook#5620/general", ppid: 7777 })).toEqual({ blocked: false });
    expect(guard.checkSend("bot-b", { channelId: "ch_gen", ppid: 7777 })).toEqual({ blocked: false });
  });
});
