import { describe, it, expect } from "vitest";
import { createTypingScopeTracker } from "./typing-scope-tracker.js";

describe("typingScopeTracker", () => {
  it("add + snapshot yields the current scope set", () => {
    const t = createTypingScopeTracker();
    t.add("bot_1", "dm_a");
    t.add("bot_1", "dm_b");
    expect(t.snapshot("bot_1").sort()).toEqual(["dm_a", "dm_b"]);
  });

  it("add is idempotent — set semantics prevent duplicate scopes and report new additions", () => {
    const t = createTypingScopeTracker();
    expect(t.add("bot_1", "dm_a")).toBe(true);
    expect(t.add("bot_1", "dm_a")).toBe(false);
    expect(t.add("bot_1", "dm_a", "/.dm/alice#0001")).toBe(false);
    expect(t.snapshot("bot_1")).toEqual(["dm_a"]);
    expect(t.resolveChannelId("bot_1", "/.dm/Alice#0001")).toBe("dm_a");
  });

  it("maps channel refs (DM, channel, thread, case-insensitive) and removes only the targeted channel", () => {
    const t = createTypingScopeTracker();
    t.add("bot_1", "dm_a", "/.dm/Alice#0001");
    t.add("bot_1", "thread_42", "/Demo#1234/fix/#42");
    t.add("bot_2", "dm_a", "/.dm/Alice#0001");

    expect(t.resolveChannelId("bot_1", "/.dm/alice#0001")).toBe("dm_a");
    expect(t.resolveChannelId("bot_1", "/demo#1234/fix/#42")).toBe("thread_42");
    expect(t.resolveChannelId("bot_1", "/demo#1234/fix/#42#7")).toBe("thread_42");
    expect(t.resolveChannelId("bot_1", "/.dm/bob#0002")).toBeUndefined();

    expect(t.remove("bot_1", "dm_a")).toBe(true);
    expect(t.remove("bot_1", "dm_a")).toBe(false);
    expect(t.snapshot("bot_1")).toEqual(["thread_42"]);
    expect(t.resolveChannelId("bot_1", "/.dm/alice#0001")).toBeUndefined();
    expect(t.resolveChannelId("bot_1", "/Demo#1234/fix/#42")).toBe("thread_42");
    expect(t.resolveChannelId("bot_2", "/.dm/alice#0001")).toBe("dm_a");
  });

  it("clear removes both active scopes and ref mappings for one agent", () => {
    const t = createTypingScopeTracker();
    t.add("bot_1", "dm_a", "/.dm/alice#0001");
    t.add("bot_2", "dm_b", "/.dm/bob#0002");
    t.clear("bot_1");
    expect(t.snapshot("bot_1")).toEqual([]);
    expect(t.resolveChannelId("bot_1", "/.dm/alice#0001")).toBeUndefined();
    expect(t.snapshot("bot_2")).toEqual(["dm_b"]);
    expect(t.resolveChannelId("bot_2", "/.dm/bob#0002")).toBe("dm_b");
  });

  it("hasAny reflects presence — false for unknown agents and after clear", () => {
    const t = createTypingScopeTracker();
    expect(t.hasAny("bot_1")).toBe(false);
    t.add("bot_1", "dm_a");
    expect(t.hasAny("bot_1")).toBe(true);
    t.clear("bot_1");
    expect(t.hasAny("bot_1")).toBe(false);
  });

  it("snapshot for an unknown agent returns an empty array", () => {
    const t = createTypingScopeTracker();
    expect(t.snapshot("nobody")).toEqual([]);
  });

  it("clear drops all scopes for one agent — other agents unaffected", () => {
    const t = createTypingScopeTracker();
    t.add("bot_1", "dm_a");
    t.add("bot_2", "dm_b");
    t.clear("bot_1");
    expect(t.snapshot("bot_1")).toEqual([]);
    expect(t.snapshot("bot_2")).toEqual(["dm_b"]);
  });

  it("tracks activation timestamps and concurrent multi-channel state per turn", () => {
    const t = createTypingScopeTracker();
    expect(t.isConcurrent("bot_1")).toBe(false);
    t.add("bot_1", "ch_a", undefined, 1000);
    expect(t.isConcurrent("bot_1")).toBe(false);
    expect(t.snapshotEntries("bot_1")).toEqual([{ channelId: "ch_a", activatedAtMs: 1000 }]);

    // Re-adding refreshes timestamp without flipping concurrent.
    t.add("bot_1", "ch_a", undefined, 1500);
    expect(t.isConcurrent("bot_1")).toBe(false);
    expect(t.snapshotEntries("bot_1")).toEqual([{ channelId: "ch_a", activatedAtMs: 1500 }]);

    // Adding a second channel flips concurrent until clear() resets the turn.
    t.add("bot_1", "ch_b", undefined, 2000);
    expect(t.isConcurrent("bot_1")).toBe(true);
    t.remove("bot_1", "ch_a");
    expect(t.isConcurrent("bot_1")).toBe(true);
    t.clear("bot_1");
    expect(t.isConcurrent("bot_1")).toBe(false);
  });

  it("does not flip isConcurrent when passive pre-existing follow scopes are added alongside one active channel", () => {
    const t = createTypingScopeTracker();
    t.add("bot_1", "ch_followed_idle", "/Alook#5620/old", 1000, { passive: true });
    t.add("bot_1", "ch_active", "/Alook#5620/new", 1100);
    expect(t.isConcurrent("bot_1")).toBe(false);
    expect(t.snapshot("bot_1").sort()).toEqual(["ch_active", "ch_followed_idle"]);

    // Passive refresh must not reset an already-present active channel's timestamp.
    expect(t.add("bot_1", "ch_active", undefined, 5000, { passive: true })).toBe(false);
    expect(t.snapshotEntries("bot_1")).toContainEqual({ channelId: "ch_active", activatedAtMs: 1100 });

    // Active work in a second channel (including the followed channel) flips concurrent.
    t.add("bot_1", "ch_followed_idle", undefined, 2000);
    expect(t.isConcurrent("bot_1")).toBe(true);

    // resetConcurrency clears per-turn concurrency without dropping surviving followed scopes.
    t.remove("bot_1", "ch_active");
    t.resetConcurrency("bot_1");
    expect(t.isConcurrent("bot_1")).toBe(false);
    expect(t.snapshot("bot_1")).toEqual(["ch_followed_idle"]);
    t.add("bot_1", "ch_next_single", undefined, 3000);
    expect(t.isConcurrent("bot_1")).toBe(false);
  });
});
