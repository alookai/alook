import { describe, expect, it } from "vitest";
import {
  InboxAckBeaconStore,
  mergeCursorsMaxSeq,
  normalizeAckBeaconId,
} from "./inbox-ack-beacon-store.js";

describe("InboxAckBeaconStore", () => {
  it("isolates beacons and active-turn dedup strictly per agentId", () => {
    let seq = 0;
    const ids = ["a7f2", "b8e1", "a7f2"];
    const store = new InboxAckBeaconStore({
      generateId: () => ids[seq++ % ids.length]!,
    });

    const idA = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/general", channelId: "ch_1", seq: 10 },
    ]);
    const idB = store.commitAccepted("bot_b", store.allocateId("bot_b"), [
      { channel: "/demo#1/general", channelId: "ch_1", seq: 20 },
    ]);

    expect(idA).toBe("a7f2");
    expect(idB).toBe("b8e1");
    expect(store.resolveCumulativeCursors("bot_a", idB)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_b", idA)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_a", " A7F2 ")).toEqual({
      beaconId: "a7f2",
      cursors: [{ channel: "/demo#1/general", channelId: "ch_1", seq: 10 }],
    });
  });

  it("does not enqueue or cumulatively swallow an unaccepted delivery whose id was only allocated", () => {
    const ids = ["d001", "d002"];
    let idx = 0;
    const store = new InboxAckBeaconStore({ generateId: () => ids[idx++]! });

    // Delivery 1 allocates an id during prepareUnreadDelivery, then gets cancelled before onAccepted.
    const unacceptedId = store.allocateId("bot_a");
    expect(unacceptedId).toBe("d001");
    expect(store.pendingCount("bot_a")).toBe(0);
    expect(store.resolveCumulativeCursors("bot_a", unacceptedId)).toBeNull();

    // Delivery 2 is accepted: cumulative resolution for d002 must contain ONLY Delivery 2's cursors.
    const acceptedId = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/b", channelId: "ch_b", seq: 7 },
    ]);
    expect(acceptedId).toBe("d002");
    expect(store.resolveCumulativeCursors("bot_a", acceptedId)).toEqual({
      beaconId: "d002",
      cursors: [{ channel: "/demo#1/b", channelId: "ch_b", seq: 7 }],
    });
  });

  it("expands beacons cumulatively up to the requested id and prunes only acknowledged cursors", () => {
    const ids = ["a111", "b222", "c333"];
    let idx = 0;
    const store = new InboxAckBeaconStore({ generateId: () => ids[idx++]! });

    const id1 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 5 },
    ]);
    const id2 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 8 },
      { channel: "/demo#1/b", channelId: "ch_b", seq: 3 },
    ]);
    const id3 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/c", channelId: "ch_c", seq: 12 },
    ]);

    expect(store.resolveCumulativeCursors("bot_a", id2)).toEqual({
      beaconId: id2,
      cursors: [
        { channel: "/demo#1/a", channelId: "ch_a", seq: 8 },
        { channel: "/demo#1/b", channelId: "ch_b", seq: 3 },
      ],
    });

    // Partial ack (only /demo#1/a succeeded; sibling /demo#1/b failed):
    // id1 is fully covered and pruned, while id2 keeps ONLY the unacked /demo#1/b cursor.
    store.consumeAcknowledgedCursors("bot_a", [{ channel: "/demo#1/a", seq: 8 }]);
    expect(store.resolveCumulativeCursors("bot_a", id1)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_a", id2)).toEqual({
      beaconId: id2,
      cursors: [{ channel: "/demo#1/b", channelId: "ch_b", seq: 3 }],
    });

    // Once /demo#1/b is acknowledged too, id2 is pruned and id3 stays intact.
    store.consumeAcknowledgedCursors("bot_a", [{ channel: "/demo#1/b", seq: 3 }]);
    expect(store.resolveCumulativeCursors("bot_a", id2)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_a", id3)).toEqual({
      beaconId: id3,
      cursors: [{ channel: "/demo#1/c", channelId: "ch_c", seq: 12 }],
    });
  });

  it("coalesces oldest beacon cursors into the next entry when exceeding cap without dropping cursors", () => {
    let n = 0;
    const store = new InboxAckBeaconStore({
      generateId: () => `b00${++n}`,
      maxPendingPerAgent: 2,
    });

    const id1 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 4 },
    ]);
    const id2 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/b", channelId: "ch_b", seq: 7 },
    ]);
    const id3 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/c", channelId: "ch_c", seq: 9 },
    ]);

    expect(store.pendingCount("bot_a")).toBe(2);
    expect(store.resolveCumulativeCursors("bot_a", id1)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_a", id2)).toEqual({
      beaconId: id2,
      cursors: [
        { channel: "/demo#1/a", channelId: "ch_a", seq: 4 },
        { channel: "/demo#1/b", channelId: "ch_b", seq: 7 },
      ],
    });
    expect(store.resolveCumulativeCursors("bot_a", id3)?.cursors).toEqual([
      { channel: "/demo#1/a", channelId: "ch_a", seq: 4 },
      { channel: "/demo#1/b", channelId: "ch_b", seq: 7 },
      { channel: "/demo#1/c", channelId: "ch_c", seq: 9 },
    ]);
  });

  it("deduplicates already-accepted messages within the active turn and resets on clearActiveTurn", () => {
    const store = new InboxAckBeaconStore({ generateId: () => "aa11" });
    store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 10 },
    ]);

    const filtered = store.filterUndeliveredMessages("bot_a", [
      { channel: "/demo#1/a", seq: "#9" },
      { channel: "/demo#1/a", seq: "#10" },
      { channel: "/demo#1/a", seq: "#11" },
      { channel: "/demo#1/b", seq: "#1" },
    ]);
    expect(filtered).toEqual([
      { channel: "/demo#1/a", seq: "#11" },
      { channel: "/demo#1/b", seq: "#1" },
    ]);

    store.clearActiveTurn("bot_a");
    expect(
      store.filterUndeliveredMessages("bot_a", [{ channel: "/demo#1/a", seq: "#10" }]),
    ).toEqual([{ channel: "/demo#1/a", seq: "#10" }]);
  });

  it("clears both beacons and turn watermarks on clearAgent", () => {
    const store = new InboxAckBeaconStore({ generateId: () => "f00d" });
    const id = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 5 },
    ]);
    store.clearAgent("bot_a");

    expect(store.resolveCumulativeCursors("bot_a", id)).toBeNull();
    expect(
      store.filterUndeliveredMessages("bot_a", [{ channel: "/demo#1/a", seq: "#5" }]),
    ).toEqual([{ channel: "/demo#1/a", seq: "#5" }]);
  });

  it("validates beacon id grammar and merges cursors by max seq preserving channelId", () => {
    expect(normalizeAckBeaconId("A7f2")).toBe("a7f2");
    expect(normalizeAckBeaconId("")).toBeNull();
    expect(normalizeAckBeaconId("bad-id!")).toBeNull();
    expect(
      mergeCursorsMaxSeq(
        [{ channel: "/demo#1/a", seq: 4 }],
        [{ channel: "/demo#1/a", channelId: "ch_a", seq: 4 }],
        [{ channel: "/demo#1/a", seq: 6 }],
      ),
    ).toEqual([{ channel: "/demo#1/a", channelId: "ch_a", seq: 6 }]);
  });

  it("reserves uncommitted ids in allocateId to avoid colliding pipelined deliveries", () => {
    const ids = ["a111", "a111", "b222"];
    const store = new InboxAckBeaconStore({ generateId: () => ids.shift() ?? "c333" });

    const first = store.allocateId("bot_a");
    const second = store.allocateId("bot_a");
    expect(first).toBe("a111");
    expect(second).toBe("b222");
  });

  it("rollbackBeacon removes a returned steer beacon and rebuilds active-turn watermarks from remaining turn beacons", () => {
    const ids = ["a111", "b222"];
    const store = new InboxAckBeaconStore({ generateId: () => ids.shift() ?? "c333" });

    const b1 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 10 },
    ]);
    const b2 = store.commitAccepted("bot_a", store.allocateId("bot_a"), [
      { channel: "/demo#1/a", channelId: "ch_a", seq: 11 },
      { channel: "/demo#1/b", channelId: "ch_b", seq: 3 },
    ]);

    expect(store.rollbackBeacon("bot_a", b2)).toBe(true);
    expect(store.resolveCumulativeCursors("bot_a", b2)).toBeNull();
    expect(store.resolveCumulativeCursors("bot_a", b1)).toEqual({
      beaconId: "a111",
      cursors: [{ channel: "/demo#1/a", channelId: "ch_a", seq: 10 }],
    });

    // b1 (#10 in /a) remains deduplicated for the current turn, while rolled-back #11 in /a and #3 in /b are visible again!
    expect(
      store.filterUndeliveredMessages("bot_a", [
        { channel: "/demo#1/a", seq: "#10" },
        { channel: "/demo#1/a", seq: "#11" },
        { channel: "/demo#1/b", seq: "#3" },
      ]),
    ).toEqual([
      { channel: "/demo#1/a", seq: "#11" },
      { channel: "/demo#1/b", seq: "#3" },
    ]);
  });

  it("never promotes prior-turn unacked cursors into inCurrentTurn during overflow folding", () => {
    const store = new InboxAckBeaconStore({ maxPendingPerAgent: 2 });
    store.commitAccepted("bot_a", "a001", [{ channel: "/demo#1/prior", channelId: "ch_prior", seq: 5 }]);
    store.clearActiveTurn("bot_a");

    store.commitAccepted("bot_a", "b001", [{ channel: "/demo#1/curr1", channelId: "ch_c1", seq: 1 }]);
    store.commitAccepted("bot_a", "b002", [{ channel: "/demo#1/curr2", channelId: "ch_c2", seq: 2 }]);

    // Prior-turn unacked message MUST remain visible (not promoted to inCurrentTurn: true),
    // while current-turn messages remain deduplicated!
    expect(
      store.filterUndeliveredMessages("bot_a", [
        { channel: "/demo#1/prior", seq: "#5" },
        { channel: "/demo#1/curr1", seq: "#1" },
        { channel: "/demo#1/curr2", seq: "#2" },
      ]),
    ).toEqual([{ channel: "/demo#1/prior", seq: "#5" }]);

    // Cumulative resolution still includes the prior-turn cursor!
    expect(store.resolveCumulativeCursors("bot_a", "b002")?.cursors).toEqual(
      expect.arrayContaining([
        { channel: "/demo#1/prior", channelId: "ch_prior", seq: 5 },
        { channel: "/demo#1/curr1", channelId: "ch_c1", seq: 1 },
        { channel: "/demo#1/curr2", channelId: "ch_c2", seq: 2 },
      ]),
    );
  });

  it("mergeCursorsMaxSeq keys by canonical channelId so channel-name reuse never clobbers distinct channels", () => {
    // ch_1 was /demo#1/alpha#5 (later renamed away), and ch_2 now owns /demo#1/alpha#3!
    const merged = mergeCursorsMaxSeq(
      [{ channel: "/demo#1/alpha", channelId: "ch_1", seq: 5 }],
      [{ channel: "/demo#1/alpha", channelId: "ch_2", seq: 3 }],
    );
    expect(merged).toEqual([
      { channel: "/demo#1/alpha", channelId: "ch_1", seq: 5 },
      { channel: "/demo#1/alpha", channelId: "ch_2", seq: 3 },
    ]);

    // Out-of-order lower-seq pre-rename cursor must not revert channel name or regress seq!
    expect(
      mergeCursorsMaxSeq(
        [{ channel: "/demo#1/new", channelId: "ch_1", seq: 10 }],
        [{ channel: "/demo#1/old", channelId: "ch_1", seq: 4 }],
      ),
    ).toEqual([{ channel: "/demo#1/new", channelId: "ch_1", seq: 10 }]);

    // Migrating ref:new + id:ch_1(old) clears stale idByName["old"] so a later ID-less reused "/old" stays separate!
    expect(
      mergeCursorsMaxSeq(
        [{ channel: "/demo#1/old", channelId: "ch_1", seq: 10 }],
        [{ channel: "/demo#1/new", seq: 12 }],
        [{ channel: "/demo#1/new", channelId: "ch_1", seq: 11 }],
        [{ channel: "/demo#1/old", seq: 1 }],
      ),
    ).toEqual([
      { channel: "/demo#1/new", channelId: "ch_1", seq: 12 },
      { channel: "/demo#1/old", seq: 1 },
    ]);
  });

  it("never cross-matches distinct channelIds by reused channel name across filterUndeliveredMessages, consumeAcknowledgedCursors, and hasPendingCursor", () => {
    const store = new InboxAckBeaconStore();
    store.commitAccepted("bot_a", "b1", [{ channel: "/srv#1/general", channelId: "ch_1", seq: 10 }]);

    // ch_1 renamed/deleted and new ch_2 reuses "/srv#1/general":
    // 1. filterUndeliveredMessages MUST NOT drop ch_2 #1!
    expect(
      store.filterUndeliveredMessages(
        "bot_a",
        [{ channel: "/srv#1/general", seq: "#1" }],
        [{ channel: "/srv#1/general", channelId: "ch_2", seq: 1 }],
      ),
    ).toEqual([{ channel: "/srv#1/general", seq: "#1" }]);

    // 2. hasPendingCursor MUST return false for ch_2 #1 (distinct channelId), true for ch_1 #5!
    expect(store.hasPendingCursor("bot_a", "/srv#1/general", 1, "ch_2")).toBe(false);
    expect(store.hasPendingCursor("bot_a", "/srv#1/general", 5, "ch_1")).toBe(true);

    // 3. consumeAcknowledgedCursors for ch_2 #12 MUST NOT evict ch_1 #10!
    store.consumeAcknowledgedCursors("bot_a", [{ channel: "/srv#1/general", channelId: "ch_2", seq: 12 }]);
    expect(store.pendingCount("bot_a")).toBe(1);
    expect(store.resolveCumulativeCursors("bot_a", "b1")?.cursors).toEqual([
      { channel: "/srv#1/general", channelId: "ch_1", seq: 10 },
    ]);

    // Consuming ch_1 #10 (even under its new name) DOES evict b1!
    store.consumeAcknowledgedCursors("bot_a", [{ channel: "/srv#1/archive", channelId: "ch_1", seq: 10 }]);
    expect(store.pendingCount("bot_a")).toBe(0);
  });
});
