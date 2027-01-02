import { describe, it, expect, vi } from "vitest";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createPrepareUnreadDelivery } from "../daemon/daemon-unread-wiring.js";
import {
  buildAckCursorsForMessages,
  formatInlinedUnreadWakePrompt,
  formatLocalUnreadPrompt,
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
    expect(result.text).toContain("You have 2 marked messages. Resolve them before going dark unless on hold.");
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
    expect(normal.text).not.toContain("marked message");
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

    // All confirmed acked -> no beacon, no --ack footer, keeps hasMore hint when truncated.
    let issuedFor: unknown = null;
    const allAcked = formatInlinedUnreadWakePrompt(
      { messages: [mA, mB], hasMore: true, markedCount: 0, ackCursors },
      { alreadyAckedCursors: ackCursors, issueAckBeacon: (c) => { issuedFor = c; return "xxxx"; } },
    );
    expect(allAcked.kind).toBe("inlined");
    if (allAcked.kind !== "inlined") return;
    expect(issuedFor).toBeNull();
    expect(allAcked.ackBeaconId).toBeUndefined();
    expect(allAcked.text).not.toContain("[ack:");
    expect(allAcked.text).not.toContain("--ack");
    expect(allAcked.text).toContain("Run `inbox pull` to read the rest.");

    // Partial ack (only ch-a confirmed) -> issues beacon ONLY for ch-b.
    let partialCursors: unknown = null;
    const partial = formatInlinedUnreadWakePrompt(
      { messages: [mA, mB], hasMore: false, markedCount: 0, ackCursors },
      { alreadyAckedCursors: [ackCursors[0]!], issueAckBeacon: (c) => { partialCursors = c; return "b7e2"; } },
    );
    expect(partial.kind).toBe("inlined");
    if (partial.kind !== "inlined") return;
    expect(partial.ackBeaconId).toBe("b7e2");
    expect(partialCursors).toEqual([ackCursors[1]]);
    expect(partial.text).toContain("[ack:b7e2]");
    expect(partial.text).toContain("inbox pull --ack b7e2");

    // Never drops an already-server-acked message at client byte cap; matches local clone no-ack tail.
    const bigAcked = msg(11, "z".repeat(400), "/Alook#5620/ch-a");
    const bigCursor = [{ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 11 }];
    const kept = formatInlinedUnreadWakePrompt(
      { messages: [bigAcked], hasMore: false, markedCount: 0, ackCursors: bigCursor },
      { maxBytes: 128, alreadyAckedCursors: bigCursor, issueAckBeacon: () => "nope" },
    );
    expect(kept.kind).toBe("inlined");
    if (kept.kind !== "inlined") return;
    expect(kept.inlinedMessages).toEqual([bigAcked]);
    expect(kept.ackBeaconId).toBeUndefined();
    const expectedNoAckTail =
      "If any unread message addresses you, pause your current work immediately to reply and help first, then resume. Otherwise stay silent or continue your work (already marked read, no ack needed).";
    expect(kept.text).toContain(expectedNoAckTail);
    expect(kept.text).not.toContain("no tool calls needed");
    expect(formatLocalUnreadPrompt([mA], false, null)).toContain(expectedNoAckTail);
    expect(formatLocalUnreadPrompt([mA], false, null)).not.toContain("[ack:");
    expect(formatLocalUnreadPrompt([mA], true, null)).toContain("More unread remain. Run `inbox pull` to read the rest.");
    expect(formatLocalUnreadPrompt([mA], true, null)).not.toContain("already marked read");
  });

  it("createPrepareUnreadDelivery: drains overlapping >20 stashed messages via defensive follow-up wake and falls back on malformed pull payload", async () => {
    let epoch = 0;
    const acceptedCalls: Array<Record<string, unknown>> = [];
    const returnedCalls: Array<Record<string, unknown>> = [];
    let nextBody: unknown = null;
    const prepare = createPrepareUnreadDelivery({
      serverUrl: "http://127.0.0.1:1", useProxyUpstreamPool: true, stopSignal: new AbortController().signal,
      proxy: { fetchUpstream: vi.fn(async () => nextBody === null ? new Response("boom", { status: 500 }) : new Response(JSON.stringify(nextBody), { status: 200 })) },
      inboxAckBeacons: new InboxAckBeaconStore(),
      log: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} } as never,
      isStopping: () => false, getEnrolledKey: () => "rk_test", getFollowWatchdog: () => null,
      getChannel: () => ({
        modelSeenGeneration: () => epoch, beginInboxPull: () => ({ dirtyVersion: 1 }), recordSkipped: () => {},
        recordAccepted: (_id: string, _ep: number, meta: Record<string, unknown>) => acceptedCalls.push(meta),
        recordReturned: (_id: string, _ep: number, meta: Record<string, unknown>) => returnedCalls.push(meta),
      } as never),
    });
    const pullBody = (messages: ReturnType<typeof msg>[], ch: string, chId: string, seq: number, acked = true) => ({
      messages, hasMore: false, markedCount: 0, ackCursors: [{ channel: ch, channelId: chId, seq }],
      ...(acked ? { ackApplied: [{ channel: ch, channelId: chId, seq }] } : {}),
    });
    const runPrompt = async (id: string, launchId?: string, text = id) => {
      const res = await prepare("a1", { id, text, includeWakeFooter: true, ...(launchId ? { unreadLaunchId: launchId } : {}) }, { delivery: "prompt" });
      expect(res.kind).toBe("deliver");
      return res as Extract<typeof res, { kind: "deliver" }>;
    };

    // 1. Malformed non-object JSON payload falls back cleanly.
    nextBody = ["not-an-object"];
    expect((await runPrompt("m0", undefined, "fallback-text")).text).toBe("fallback-text");

    // 2. Overlap race (>20 stashed): late retryable return merges batch1+batch2 -> defensive follow-up wake drains remainder.
    const batch1 = Array.from({ length: 15 }, (_, i) => msg(i + 1, `b1-${i + 1}`, "/Alook#5620/ch-ov"));
    const batch2 = Array.from({ length: 15 }, (_, i) => msg(i + 16, `b2-${i + 16}`, "/Alook#5620/ch-ov"));
    nextBody = pullBody(batch1, "/Alook#5620/ch-ov", "ch_ov", 15);
    const p1 = await runPrompt("m1", "l1");
    p1.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);

    epoch = 1;
    nextBody = pullBody(batch2, "/Alook#5620/ch-ov", "ch_ov", 30);
    const p2 = await runPrompt("m2", "l2");
    p1.onReturned?.(true);
    expect(prepare.hasStashed("a1")).toBe(true);
    p2.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(true);
    expect(acceptedCalls.at(-1)?.truncated).toBe(false);
    expect(returnedCalls.at(-1)).toMatchObject({ retryable: true, launchId: "l2" });

    // Duplicate re-stash + HTTP 500 drains stash; clearing stash before onAccepted exercises !prev early return.
    p1.onReturned?.(true);
    nextBody = null;
    const p3 = await runPrompt("m3", "l3");
    expect(p3.text).toContain("b1-1");
    expect(p3.text).toContain("b1-15");
    prepare.clearAgent("a1");
    p3.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);

    // 3. Non-positive/malformed seq alongside valid acked msg is safely ignored.
    nextBody = pullBody([{ ...msg(1, "bad-seq", "/Alook#5620/ch-ov"), seq: "not-a-seq" }, msg(31, "good-31", "/Alook#5620/ch-ov")], "/Alook#5620/ch-ov", "ch_ov", 31);
    const p4 = await runPrompt("m4", "l4");
    expect(p4.text).toContain("good-31");
    p4.onAccepted?.();
    prepare.clearAgent("a1");

    // 4. Channel rename (same channelId, new ref) between retryable stash & next pull clears stash with zero infinite replay.
    returnedCalls.length = 0;
    nextBody = pullBody([msg(1, "before-rename", "/Alook#5620/old-name")], "/Alook#5620/old-name", "ch_ren", 1);
    (await runPrompt("m5", "l5")).onReturned?.(true);
    expect(prepare.hasStashed("a1")).toBe(true);

    nextBody = pullBody([msg(2, "after-rename", "/Alook#5620/new-name")], "/Alook#5620/new-name", "ch_ren", 2, false);
    const p6 = await runPrompt("m6", "l6");
    expect(p6.text).toContain("before-rename");
    expect(p6.text).toContain("after-rename");
    expect(p6.text).toMatch(/\[ack:[a-z0-9]{4}\]/);
    const prevReturnedLen = returnedCalls.length;
    p6.onAccepted?.();
    expect(prepare.hasStashed("a1")).toBe(false);
    expect(returnedCalls.length).toBe(prevReturnedLen);
  });

  it("formatLocalUnreadPrompt enforces the 32 KiB inline byte cap with inbox pull fallback", () => {
    expect(formatLocalUnreadPrompt([], false, null)).toBe("");

    const small = [msg(1, "hello", "/.local/clones")];
    const inline = formatLocalUnreadPrompt(small, false, "ab12");
    expect(inline).toContain("hello");
    expect(inline).toContain("[ack:ab12]");

    // Single >32 KiB message falls back to inbox pull prompt instead of inlining oversized payload.
    const huge = [msg(2, "x".repeat(40_000), "/.local/clones")];
    const fallback = formatLocalUnreadPrompt(huge, false, "cd34");
    expect(fallback).toContain("inbox pull --ack cd34");
    expect(fallback).not.toContain("x".repeat(5_000));

    // Multi-message batch exceeding 32 KiB truncates cleanly and instructs inbox pull for remaining messages.
    const batch = [
      msg(3, "a".repeat(20_000), "/.local/clones"),
      msg(4, "b".repeat(20_000), "/.local/clones"),
    ];
    const truncated = formatLocalUnreadPrompt(batch, false, null);
    expect(truncated).toContain("a".repeat(100));
    expect(truncated).not.toContain("b".repeat(100));
    expect(truncated).toContain("More unread remain. Run `inbox pull` to read the rest.");
  });

  it(
    "retries JIT inbox pull strictly on HTTP 503 with bounded cap, abort hygiene, and single fallback logging",
    async () => {
    const makeHarness = (
      fetchUpstream: () => Promise<Response>,
      stopController = new AbortController(),
    ) => {
      const warns: Array<{ msg: string; ctx?: unknown }> = [];
      const prepare = createPrepareUnreadDelivery({
        serverUrl: "http://127.0.0.1:1",
        useProxyUpstreamPool: true,
        stopSignal: stopController.signal,
        proxy: { fetchUpstream },
        inboxAckBeacons: new InboxAckBeaconStore(),
        log: {
          warn: (msg: string, ctx?: unknown) => warns.push({ msg, ctx }),
          info: () => {},
          debug: () => {},
          error: () => {},
        } as never,
        isStopping: () => stopController.signal.aborted,
        getEnrolledKey: () => "rk_test",
        getFollowWatchdog: () => null,
        getChannel: () => ({
          modelSeenGeneration: () => 0,
          beginInboxPull: () => ({ dirtyVersion: 1 }),
          recordSkipped: () => {},
          recordAccepted: () => {},
          recordReturned: () => {},
        } as never),
      });
      return { prepare, warns, stopController };
    };

    const okPayload = {
      messages: [msg(1, "recovered-body", "/Alook#5620/ch-retry")],
      hasMore: false,
      markedCount: 0,
      ackCursors: [{ channel: "/Alook#5620/ch-retry", channelId: "ch_retry", seq: 1 }],
      ackApplied: [{ channel: "/Alook#5620/ch-retry", channelId: "ch_retry", seq: 1 }],
    };

    // 1. Recovers on 503 -> 503 -> 200 without falling back or logging a warning.
    let okAttempts = 0;
    const okFetch = vi.fn(async () => {
      okAttempts += 1;
      if (okAttempts < 3) return new Response("service temporarily unavailable", { status: 503 });
      return Response.json(okPayload);
    });
    const hOk = makeHarness(okFetch);
    const wakeMsg = (id: string) => ({ id, text: "fallback-text", includeWakeFooter: true });
    const resOk = await hOk.prepare("a1", wakeMsg("m1"), { delivery: "prompt" });
    expect(resOk.kind).toBe("deliver");
    if (resOk.kind === "deliver") expect(resOk.text).toContain("recovered-body");
    expect(okAttempts).toBe(3);
    expect(hOk.warns).toHaveLength(0);

    // 2. Fails fast in 1 attempt on 504, 400, and 429 (never retries non-503 statuses).
    for (const status of [504, 400, 429]) {
      const ffFetch = vi.fn(async () => new Response(`err ${status}`, { status }));
      const hFf = makeHarness(ffFetch);
      const resFf = await hFf.prepare("a1", wakeMsg(`m_${status}`), { delivery: "prompt" });
      expect(resFf.kind).toBe("deliver");
      if (resFf.kind === "deliver") expect(resFf.text).toBe("fallback-text");
      expect(ffFetch).toHaveBeenCalledTimes(1);
      expect(hFf.warns).toHaveLength(0);
    }

    // 3. Fails fast in 1 attempt on post-send transport throw and logs once.
    const errFetch = vi.fn(async () => {
      throw new Error("socket hang up");
    });
    const hErr = makeHarness(errFetch);
    const resErr = await hErr.prepare("a1", wakeMsg("m_err"), { delivery: "prompt" });
    expect(resErr.kind).toBe("deliver");
    if (resErr.kind === "deliver") expect(resErr.text).toBe("fallback-text");
    expect(errFetch).toHaveBeenCalledTimes(1);
    expect(hErr.warns).toHaveLength(1);
    expect(hErr.warns[0]?.msg).toBe("jit inbox pull failed; falling back to wake notice");

    // 4. Exhausts after 3 503 attempts and falls back cleanly without double logging.
    const exhaustFetch = vi.fn(async () => new Response("unavailable", { status: 503 }));
    const hExhaust = makeHarness(exhaustFetch);
    const resExhaust = await hExhaust.prepare("a1", wakeMsg("m_ex"), { delivery: "prompt" });
    expect(resExhaust.kind).toBe("deliver");
    if (resExhaust.kind === "deliver") expect(resExhaust.text).toBe("fallback-text");
    expect(exhaustFetch).toHaveBeenCalledTimes(3);
    expect(hExhaust.warns).toHaveLength(0);

    // 5. Aborts cleanly mid-sleep when stopSignal fires after a 503 response.
    const stopAc = new AbortController();
    const abortFetch = vi.fn(async () => {
      queueMicrotask(() => stopAc.abort(new Error("shutdown")));
      return new Response("unavailable", { status: 503 });
    });
    const hAbort = makeHarness(abortFetch, stopAc);
    const startedAt = Date.now();
    const resAbort = await hAbort.prepare("a1", wakeMsg("m_ab"), { delivery: "prompt" });
    expect(resAbort.kind).toBe("deliver");
    if (resAbort.kind === "deliver") expect(resAbort.text).toBe("fallback-text");
    expect(abortFetch).toHaveBeenCalledTimes(1);
    expect(Date.now() - startedAt).toBeLessThan(120);
    expect(hAbort.warns).toHaveLength(0);
  });
});
