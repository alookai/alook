import { describe, it, expect } from "vitest";
import {
  buildAckCursorsForMessages,
  formatInlinedUnreadWakePrompt,
} from "./unread-delivery.js";
import type { Message } from "../server/contract.js";

function msg(seq: number, text: string, channel = "/Alook#5620/gus-infra"): Message {
  return {
    seq: `#${seq}`,
    channel,
    sender: "@gus#1813",
    content: { text },
    time: "2026-12-01T09:00:00.000Z",
  };
}

describe("unreadDelivery", () => {
  it("returns empty even when markedCount > 0 so idle marked bots do not spin on empty pulls", () => {
    expect(formatInlinedUnreadWakePrompt({
      messages: [],
      hasMore: false,
      markedCount: 3,
    })).toEqual({ kind: "empty" });
  });

  it("formats a normal unread batch inline with msg_ref and carries channelId cursors", () => {
    const m1: Message = {
      ...msg(10, "first"),
      content: { text: "first", replyTo: { seq: "#9", sender: "@Maia#6751" } },
    };
    const m2 = msg(11, "second", "/Alook#5620/gus-issues/#332");
    const m3 = msg(2, "dm hi", "/.dm/gus#1813");
    const result = formatInlinedUnreadWakePrompt({
      messages: [m1, m2, m3],
      hasMore: false,
      markedCount: 0,
      ackCursors: [
        { channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 10 },
        { channel: "/Alook#5620/gus-issues/#332", channelId: "ch_thread", seq: 11 },
        { channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 2 },
      ],
    });

    expect(result.kind).toBe("inlined");
    if (result.kind !== "inlined") return;
    expect(result.includeWakeFooter).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.text).toContain("You have 3 new unread messages:");
    expect(result.text).toContain(
      "If any unread message addresses you, pause your current work immediately to reply and help first, then resume.",
    );
    expect(result.text).not.toContain("inbox pull");
    const jsonLines = result.text.split("\n\n")[1]!.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(jsonLines).toHaveLength(3);
    expect(jsonLines[0]).toMatchObject({
      msg_ref: "/Alook#5620/gus-infra#10",
      sender: "@gus#1813",
      content: {
        text: "first",
        replyTo: { msg_ref: "/Alook#5620/gus-infra#9", sender: "@Maia#6751" },
      },
    });
    expect("seq" in jsonLines[0]!).toBe(false);
    expect("channel" in jsonLines[0]!).toBe(false);
    expect(jsonLines[1]).toMatchObject({ msg_ref: "/Alook#5620/gus-issues/#332#11" });
    expect(jsonLines[2]).toMatchObject({ msg_ref: "/.dm/gus#1813#2" });
    expect(result.inlinedMessages).toEqual([m1, m2, m3]);
    expect(result.ackCursors).toEqual([
      { channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 10 },
      { channel: "/Alook#5620/gus-issues/#332", channelId: "ch_thread", seq: 11 },
      { channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 2 },
    ]);
  });

  it("acks only the inlined prefix and appends an explicit inbox pull hint when count/byte budget or hasMore triggers", () => {
    const m1 = msg(10, "a".repeat(80));
    const m2 = msg(11, "b".repeat(80));
    const m3 = msg(12, "c".repeat(80));
    const result = formatInlinedUnreadWakePrompt(
      {
        messages: [m1, m2, m3],
        hasMore: false,
        markedCount: 2,
        ackCursors: [{ channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 12 }],
      },
      { maxMessages: 2 },
    );

    expect(result.kind).toBe("inlined");
    if (result.kind !== "inlined") return;
    expect(result.truncated).toBe(true);
    expect(result.inlinedMessages).toEqual([m1, m2]);
    expect(result.ackCursors).toEqual([
      { channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 11 },
    ]);
    expect(result.text).toContain(
      "If any unread message addresses you, pause your current work immediately to reply and help first, then resume. More unread remain. Run `inbox pull` to read the rest.",
    );
    expect(result.text).toContain("You have 2 marked messages. Resolve them before going dark unless blocked.");
    expect(result.text).not.toContain("message mark list");
  });

  it("includes [ack:<id>] beacon and explicit --ack guidance for normal and truncated batches", () => {
    const m1 = msg(10, "hello");
    const normal = formatInlinedUnreadWakePrompt(
      {
        messages: [m1],
        hasMore: false,
        markedCount: 0,
        ackCursors: [{ channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 10 }],
      },
      { issueAckBeacon: () => "a7f2" },
    );
    expect(normal.kind).toBe("inlined");
    if (normal.kind !== "inlined") return;
    expect(normal.ackBeaconId).toBe("a7f2");
    expect(normal.text).toContain("You have 1 new unread message [ack:a7f2]:");
    expect(normal.text).toContain(
      "If any unread message addresses you, pause your current work immediately to reply (passing `--ack a7f2` on `message send`) and help first, then resume. Otherwise run `inbox pull --ack a7f2`.",
    );

    const truncated = formatInlinedUnreadWakePrompt(
      {
        messages: [m1, msg(11, "second")],
        hasMore: false,
        markedCount: 0,
        ackCursors: [{ channel: "/Alook#5620/gus-infra", channelId: "ch_infra", seq: 11 }],
      },
      { maxMessages: 1, issueAckBeacon: () => "c3d9" },
    );
    expect(truncated.kind).toBe("inlined");
    if (truncated.kind !== "inlined") return;
    expect(truncated.ackBeaconId).toBe("c3d9");
    expect(truncated.text).toContain("You have 1 new unread message [ack:c3d9] (more unread remain):");
    expect(truncated.text).toContain(
      "If any unread message addresses you, pause your current work immediately to reply and help first, then resume. More unread remain. Run `inbox pull --ack c3d9` to ack and fetch the rest.",
    );
    expect(truncated.text).not.toContain("message send");
  });

  it("falls back to classic bodiless wake without acking when the very first message exceeds maxBytes", () => {
    const huge = msg(99, "x".repeat(500));
    const result = formatInlinedUnreadWakePrompt(
      { messages: [huge], hasMore: false, markedCount: 0 },
      { maxBytes: 128 },
    );
    expect(result).toEqual({
      kind: "fallback",
      text: "You have unread messages.",
      includeWakeFooter: true,
    });
  });

  it("falls back to classic bodiless wake when filtered messages are empty but hasMore is true", () => {
    const result = formatInlinedUnreadWakePrompt(
      { messages: [], hasMore: true, markedCount: 0 },
      { fallbackText: "You have unread messages." },
    );
    expect(result).toEqual({
      kind: "fallback",
      text: "You have unread messages.",
      includeWakeFooter: true,
    });
  });

  it("buildAckCursorsForMessages degrades cleanly when server omits ackCursors", () => {
    expect(buildAckCursorsForMessages([msg(4, "a"), msg(7, "b")])).toEqual([
      { channel: "/Alook#5620/gus-infra", seq: 7 },
    ]);
  });

  it("omits [ack:<id>] when alreadyAckedCursors confirms all inlined messages, and falls back to beacon for unacked/partial channels", () => {
    const mA = msg(10, "a", "/Alook#5620/ch-a");
    const mB = msg(5, "b", "/Alook#5620/ch-b");
    const ackCursors = [
      { channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 10 },
      { channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 5 },
    ];

    // All confirmed acked -> no beacon, no --ack footer, still keeps hasMore hint when truncated.
    let issuedFor: unknown = null;
    const allAcked = formatInlinedUnreadWakePrompt(
      { messages: [mA, mB], hasMore: true, markedCount: 0, ackCursors },
      {
        alreadyAckedCursors: ackCursors,
        issueAckBeacon: (cursors) => { issuedFor = cursors; return "xxxx"; },
      },
    );
    expect(allAcked.kind).toBe("inlined");
    if (allAcked.kind !== "inlined") return;
    expect(issuedFor).toBeNull();
    expect(allAcked.ackBeaconId).toBeUndefined();
    expect(allAcked.text).not.toContain("[ack:");
    expect(allAcked.text).not.toContain("--ack");
    expect(allAcked.text).toContain("Run `inbox pull` to read the rest.");

    // Partial ack (only ch-a confirmed; ch-b failed) -> issues beacon ONLY for ch-b.
    let partialCursors: unknown = null;
    const partial = formatInlinedUnreadWakePrompt(
      { messages: [mA, mB], hasMore: false, markedCount: 0, ackCursors },
      {
        alreadyAckedCursors: [{ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 10 }],
        issueAckBeacon: (cursors) => { partialCursors = cursors; return "b7e2"; },
      },
    );
    expect(partial.kind).toBe("inlined");
    if (partial.kind !== "inlined") return;
    expect(partial.ackBeaconId).toBe("b7e2");
    expect(partialCursors).toEqual([{ channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 5 }]);
    expect(partial.text).toContain("[ack:b7e2]");
    expect(partial.text).toContain("inbox pull --ack b7e2");

    // Never drops an already-server-acked message at the client byte cap (old-server rollouts without maxBytes).
    const bigAcked = msg(11, "z".repeat(400), "/Alook#5620/ch-a");
    const kept = formatInlinedUnreadWakePrompt(
      {
        messages: [bigAcked],
        hasMore: false,
        markedCount: 0,
        ackCursors: [{ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 11 }],
      },
      {
        maxBytes: 128,
        alreadyAckedCursors: [{ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 11 }],
        issueAckBeacon: () => "nope",
      },
    );
    expect(kept.kind).toBe("inlined");
    if (kept.kind !== "inlined") return;
    expect(kept.inlinedMessages).toEqual([bigAcked]);
    expect(kept.ackBeaconId).toBeUndefined();
  });
});
