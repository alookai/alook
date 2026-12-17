import { describe, it, expect, vi } from "vitest";
import { formatLocalUnreadPrompt } from "../clones/prompt.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createPrepareUnreadDelivery } from "../daemon/daemon-unread-wiring.js";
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
    const expectedNoAckTail =
      "If any unread message addresses you, pause your current work immediately to reply and help first, then resume. Otherwise stay silent or continue your work (already marked read, no ack needed).";
    expect(kept.text).toContain(expectedNoAckTail);
    expect(kept.text).not.toContain("no tool calls needed");

    // Local clone unread formatter matches the exact same already-marked-read tail when !ackBeaconId && !hasMore.
    const localNoAck = formatLocalUnreadPrompt([mA], false, null);
    expect(localNoAck).toContain(expectedNoAckTail);
    expect(localNoAck).not.toContain("[ack:");
    const localMore = formatLocalUnreadPrompt([mA], true, null);
    expect(localMore).toContain("More unread remain. Run `inbox pull` to read the rest.");
    expect(localMore).not.toContain("already marked read");
  });

  it("createPrepareUnreadDelivery: drains overlapping >20 stashed messages via defensive follow-up wake and falls back on malformed pull payload", async () => {
    let epoch = 0;
    const acceptedCalls: Array<Record<string, unknown>> = [];
    const returnedCalls: Array<Record<string, unknown>> = [];
    let nextBody: unknown = null;
    const beacons = new InboxAckBeaconStore();
    const prepare = createPrepareUnreadDelivery({
      serverUrl: "http://127.0.0.1:1",
      useProxyUpstreamPool: true,
      stopSignal: new AbortController().signal,
      proxy: {
        fetchUpstream: vi.fn(async () =>
          nextBody === null
            ? new Response("boom", { status: 500 })
            : new Response(JSON.stringify(nextBody), { status: 200 })),
      },
      inboxAckBeacons: beacons,
      log: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as never,
      isStopping: () => false,
      getEnrolledKey: () => "rk_test",
      getChannel: () => ({
        modelSeenGeneration: () => epoch,
        beginInboxPull: () => ({ dirtyVersion: 1 }),
        recordAccepted: (_id: string, _ep: number, meta: Record<string, unknown>) => acceptedCalls.push(meta),
        recordReturned: (_id: string, _ep: number, meta: Record<string, unknown>) => returnedCalls.push(meta),
        recordSkipped: () => {},
      } as never),
      getFollowWatchdog: () => null,
    });

    // 1. Malformed non-object JSON payload falls back cleanly.
    nextBody = ["not-an-object"];
    const malformed = await prepare("a1", { id: "m0", text: "fallback-text", includeWakeFooter: true }, { delivery: "prompt" });
    expect(malformed.kind).toBe("deliver");
    if (malformed.kind === "deliver") expect(malformed.text).toBe("fallback-text");

    // 2. Overlap race: Turn 1 pulls #1..#15 (ackPulled), accepted; epoch bumps; Turn 2 pulls #16..#30 (ackPulled);
    //    then Turn 1's late retryable return merges #1..#15 back into stash (30 total) -> Turn 2 onAccepted leaves 15
    //    remaining in stash and schedules a defensive recordReturned follow-up wake to drain them without stranding!
    const batch1 = Array.from({ length: 15 }, (_, i) => msg(i + 1, `b1-${i + 1}`, "/Alook#5620/ch-ov"));
    const batch2 = Array.from({ length: 15 }, (_, i) => msg(i + 16, `b2-${i + 16}`, "/Alook#5620/ch-ov"));
    nextBody = {
      messages: batch1,
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 15 }],
      ackApplied: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 15 }],
    };
    const p1 = await prepare("a1", { id: "m1", text: "w1", includeWakeFooter: true, unreadLaunchId: "l1" }, { delivery: "prompt" });
    expect(p1.kind).toBe("deliver");
    if (p1.kind !== "deliver") return;
    p1.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);

    epoch = 1;
    nextBody = {
      messages: batch2,
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 30 }],
      ackApplied: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 30 }],
    };
    const p2 = await prepare("a1", { id: "m2", text: "w2", includeWakeFooter: true, unreadLaunchId: "l2" }, { delivery: "prompt" });
    expect(p2.kind).toBe("deliver");
    if (p2.kind !== "deliver") return;

    // Late retryable return from epoch 0 merges batch1 into the active stash alongside batch2 (30 msgs stashed).
    p1.onReturned?.(true);
    expect(prepare.hasStashed("a1")).toBe(true);

    // Turn 2 accepts batch2 (15 msgs) -> 15 msgs from batch1 remain in stash -> defensive follow-up wake!
    p2.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(true);
    expect(acceptedCalls.at(-1)?.truncated).toBe(false);
    expect(returnedCalls.at(-1)).toMatchObject({ retryable: true, launchId: "l2" });

    // Re-stash duplicate key to verify dedup inside stashServerAcked before draining via HTTP 500 fallback.
    p1.onReturned?.(true);
    nextBody = null;
    const p3 = await prepare("a1", { id: "m3", text: "w3", includeWakeFooter: true, unreadLaunchId: "l3" }, { delivery: "prompt" });
    expect(p3.kind).toBe("deliver");
    if (p3.kind !== "deliver") return;
    expect(p3.text).toContain("b1-1");
    expect(p3.text).toContain("b1-15");
    // Clearing stash before onAccepted exercises the defensive !prev early return in clearStashedMessages.
    prepare.clearAgent("a1");
    p3.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);

    // 3. Non-positive/malformed seq message alongside valid acked message is safely ignored without crashing.
    const badSeqMsg = { ...msg(1, "bad-seq", "/Alook#5620/ch-ov"), seq: "not-a-seq" };
    nextBody = {
      messages: [badSeqMsg, msg(31, "good-31", "/Alook#5620/ch-ov")],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 31 }],
      ackApplied: [{ channel: "/Alook#5620/ch-ov", channelId: "ch_ov", seq: 31 }],
    };
    const p4 = await prepare("a1", { id: "m4", text: "w4", includeWakeFooter: true, unreadLaunchId: "l4" }, { delivery: "prompt" });
    expect(p4.kind).toBe("deliver");
    if (p4.kind === "deliver") {
      expect(p4.text).toContain("good-31");
      p4.onAccepted?.();
    }
    prepare.clearAgent("a1");

    // 4. Channel rename (same channelId, new channel ref) between stashed retryable batch and next pull
    //    preserves both channel-ref mappings, emits a beacon ONLY for the new unacked message, and clears
    //    the stash completely on onAccepted() with zero infinite replay!
    returnedCalls.length = 0;
    nextBody = {
      messages: [msg(1, "before-rename", "/Alook#5620/old-name")],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/old-name", channelId: "ch_ren", seq: 1 }],
      ackApplied: [{ channel: "/Alook#5620/old-name", channelId: "ch_ren", seq: 1 }],
    };
    const p5 = await prepare("a1", { id: "m5", text: "w5", includeWakeFooter: true, unreadLaunchId: "l5" }, { delivery: "prompt" });
    expect(p5.kind).toBe("deliver");
    if (p5.kind !== "deliver") return;
    p5.onReturned?.(true);
    expect(prepare.hasStashed("a1")).toBe(true);

    // Channel renamed to /Alook#5620/new-name (same channelId "ch_ren"), msg #2 arrives (read-only pull because stash non-empty).
    nextBody = {
      messages: [msg(2, "after-rename", "/Alook#5620/new-name")],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/new-name", channelId: "ch_ren", seq: 2 }],
    };
    const p6 = await prepare("a1", { id: "m6", text: "w6", includeWakeFooter: true, unreadLaunchId: "l6" }, { delivery: "prompt" });
    expect(p6.kind).toBe("deliver");
    if (p6.kind !== "deliver") return;
    expect(p6.text).toContain("before-rename");
    expect(p6.text).toContain("after-rename");
    expect(p6.text).toMatch(/\[ack:[a-z0-9]{4}\]/);
    const prevReturnedLen = returnedCalls.length;
    p6.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);
    expect(returnedCalls.length).toBe(prevReturnedLen);
  });
});
