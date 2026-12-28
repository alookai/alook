import { describe, it, expect, vi } from "vitest";
import * as q from "../../src/db/queries/community/friendship";
import { user } from "../../src/db/schema";
import { communityFriendship, communityUserProfile } from "../../src/db/community-schema";
import { createMigratedDb } from "../helpers/migrated-db";

describe("getFriendUserIds, getFriendUserIdsForUsers & listDirectPresencePeersForUsers", () => {
  it("resolves accepted friendships in both directions without duplicates and excludes non-accepted rows", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u_me", name: "Me", email: "me@example.test" },
        { id: "u_friend1", name: "F1", email: "f1@example.test" },
        { id: "u_friend2", name: "F2", email: "f2@example.test" },
        { id: "u_pending", name: "P", email: "p@example.test" },
        { id: "u_blocked", name: "B", email: "b@example.test" },
        { id: "u_lonely", name: "L", email: "l@example.test" },
      ]).run();
      await db.insert(communityFriendship).values([
        { id: "f1", requesterId: "u_me", addresseeId: "u_friend1", status: "accepted" },
        { id: "f2", requesterId: "u_friend2", addresseeId: "u_me", status: "accepted" },
        { id: "f3", requesterId: "u_me", addresseeId: "u_pending", status: "pending" },
        { id: "f4", requesterId: "u_me", addresseeId: "u_blocked", status: "blocked", blockerId: "u_me" },
      ]).run();

      expect((await q.getFriendUserIds(db, "u_me")).sort()).toEqual(["u_friend1", "u_friend2"]);
      expect(await q.getFriendUserIds(db, "u_friend1")).toEqual(["u_me"]);
      expect(await q.getFriendUserIds(db, "u_lonely")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("resolves owner-bot links in a single batch with zero extra live-account RTT and filters soft-deleted owners/bots", async () => {
    const logQuery = vi.fn();
    const { sqlite, db } = createMigratedDb({ logQuery });
    try {
      await db.insert(user).values([
        { id: "owner-1", name: "Owner1", email: "owner-1@example.test" },
        { id: "owner-dead", name: "DeadOwner", email: "dead@example.test", deletedAt: "2026-08-29T00:00:00.000Z" },
        { id: "friend-x", name: "FriendX", email: "fx@example.test" },
        { id: "bot-1", name: "Bot1", email: "bot-1@example.test", isBot: true, ownerUserId: "owner-1" },
        { id: "bot-2", name: "Bot2", email: "bot-2@example.test", isBot: true, ownerUserId: "owner-1" },
        { id: "bot-dead", name: "BotDead", email: "bot-dead@example.test", isBot: true, ownerUserId: "owner-1", deletedAt: "2026-08-29T00:00:00.000Z" },
        { id: "bot-orphan", name: "BotOrphan", email: "bot-orphan@example.test", isBot: true, ownerUserId: "owner-dead" },
      ]).run();
      await db.insert(communityFriendship).values([
        { id: "f-x", requesterId: "owner-1", addresseeId: "friend-x", status: "accepted" },
        { id: "f-dup", requesterId: "owner-1", addresseeId: "bot-1", status: "accepted" },
      ]).run();

      logQuery.mockClear();
      expect(await q.getFriendUserIds(db, "unrelated")).toEqual([]);
      const unrelatedCount = logQuery.mock.calls.length;
      expect(unrelatedCount).toBe(3);

      logQuery.mockClear();
      expect(await q.getFriendUserIds(db, "bot-1")).toEqual(["owner-1"]);
      expect(logQuery.mock.calls.length).toBe(unrelatedCount);

      logQuery.mockClear();
      expect((await q.getFriendUserIds(db, "owner-1")).sort()).toEqual(["bot-1", "bot-2", "friend-x"]);
      expect(logQuery.mock.calls.length).toBe(unrelatedCount);

      // Soft-deleted owner is filtered out for bot-orphan; soft-deleted bot-dead is filtered out for owner-1
      expect(await q.getFriendUserIds(db, "bot-orphan")).toEqual([]);
      expect(await q.getFriendUserIds(db, "bot-dead")).toEqual([]);

      // Multi-user batch returns exact per-user sets in the same O(1) statement count
      logQuery.mockClear();
      const batch = await q.getFriendUserIdsForUsers(db, ["bot-1", "bot-2", "bot-orphan", "owner-1"]);
      expect(logQuery.mock.calls.length).toBe(3);
      expect(batch.get("bot-1")).toEqual(["owner-1"]);
      expect(batch.get("bot-2")).toEqual(["owner-1"]);
      expect(batch.get("bot-orphan")).toBeUndefined();
      expect((batch.get("owner-1") ?? []).sort()).toEqual(["bot-1", "bot-2", "friend-x"]);
    } finally {
      sqlite.close();
    }
  });

  it("batches friends, unblocked DMs, and group DMs across multiple users while respecting blocks and soft deletes", async () => {
    const logQuery = vi.fn();
    const { sqlite, db } = createMigratedDb({ logQuery });
    try {
      const now = "2026-12-24T05:00:00.000Z";
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, deletedAt, createdAt, updatedAt) VALUES
          ('owner-1', 'Owner', 'owner@example.test', '0001', 0, NULL, NULL, '${now}', '${now}'),
          ('bot-1', 'Bot1', 'b1@example.test', '0001', 1, 'owner-1', NULL, '${now}', '${now}'),
          ('bot-2', 'Bot2', 'b2@example.test', '0002', 1, 'owner-1', NULL, '${now}', '${now}'),
          ('friend-1', 'Friend1', 'f1@example.test', '0003', 0, NULL, NULL, '${now}', '${now}'),
          ('dm-ok', 'DmOk', 'dmok@example.test', '0004', 0, NULL, NULL, '${now}', '${now}'),
          ('dm-blocked', 'DmBlocked', 'dmb@example.test', '0005', 0, NULL, NULL, '${now}', '${now}'),
          ('dm-blocked-out', 'DmBlockedOut', 'dmbo@example.test', '0008', 0, NULL, NULL, '${now}', '${now}'),
          ('dm-history-ok', 'DmHistoryOk', 'dmh@example.test', '0009', 0, NULL, NULL, '${now}', '${now}'),
          ('dm-deleted', 'DmDeleted', 'dmd@example.test', '0006', 0, NULL, '${now}', '${now}', '${now}'),
          ('gdm-peer', 'GdmPeer', 'gdm@example.test', '0007', 0, NULL, NULL, '${now}', '${now}');

        INSERT INTO community_friendship (id, requester_id, addressee_id, status, blocker_id, created_at, updated_at) VALUES
          ('fr-1', 'bot-1', 'friend-1', 'accepted', NULL, '${now}', '${now}'),
          ('bl-in', 'dm-blocked', 'bot-1', 'blocked', 'dm-blocked', '${now}', '${now}'),
          ('bl-out', 'bot-1', 'dm-blocked-out', 'blocked', 'bot-1', '${now}', '${now}'),
          ('hist-denied', 'bot-1', 'dm-history-ok', 'denied', NULL, '${now}', '${now}'),
          ('hist-cancelled', 'dm-history-ok', 'bot-1', 'cancelled', NULL, '${now}', '${now}');

        INSERT INTO community_channel (id, type, created_at) VALUES
          ('ch-dm-ok', 'dm', '${now}'),
          ('ch-dm-blocked', 'dm', '${now}'),
          ('ch-dm-blocked-out', 'dm', '${now}'),
          ('ch-dm-history-ok', 'dm', '${now}'),
          ('ch-dm-self', 'dm', '${now}'),
          ('ch-dm-deleted', 'dm', '${now}'),
          ('ch-gdm', 'group_dm', '${now}');

        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('m1', 'ch-dm-ok', 'bot-1', 'access', '${now}'),
          ('m2', 'ch-dm-ok', 'dm-ok', 'access', '${now}'),
          ('m3', 'ch-dm-blocked', 'bot-1', 'access', '${now}'),
          ('m4', 'ch-dm-blocked', 'dm-blocked', 'access', '${now}'),
          ('m10', 'ch-dm-blocked-out', 'bot-1', 'access', '${now}'),
          ('m11', 'ch-dm-blocked-out', 'dm-blocked-out', 'access', '${now}'),
          ('m12', 'ch-dm-history-ok', 'bot-1', 'access', '${now}'),
          ('m13', 'ch-dm-history-ok', 'dm-history-ok', 'access', '${now}'),
          ('m14', 'ch-dm-self', 'bot-1', 'access', '${now}'),
          ('m5', 'ch-dm-deleted', 'bot-1', 'access', '${now}'),
          ('m6', 'ch-dm-deleted', 'dm-deleted', 'access', '${now}'),
          ('m7', 'ch-gdm', 'bot-1', 'access', '${now}'),
          ('m8', 'ch-gdm', 'bot-2', 'access', '${now}'),
          ('m9', 'ch-gdm', 'gdm-peer', 'access', '${now}');
      `);

      logQuery.mockClear();
      const peers = await q.listDirectPresencePeersForUsers(db, ["bot-1", "bot-2"]);
      expect(logQuery.mock.calls.length).toBe(5);

      const b1 = peers.get("bot-1")!;
      expect(b1.friendIds.sort()).toEqual(["friend-1", "owner-1"]);
      expect(b1.dmPeerIds.sort()).toEqual(["dm-history-ok", "dm-ok"]);
      expect(b1.groupDmPeerIds.sort()).toEqual(["bot-2", "gdm-peer"]);
      expect(b1.allPeerIds.sort()).toEqual(["bot-2", "dm-history-ok", "dm-ok", "friend-1", "gdm-peer", "owner-1"]);

      const b2 = peers.get("bot-2")!;
      expect(b2.friendIds).toEqual(["owner-1"]);
      expect(b2.dmPeerIds).toEqual([]);
      expect(b2.groupDmPeerIds.sort()).toEqual(["bot-1", "gdm-peer"]);
      expect(b2.allPeerIds.sort()).toEqual(["bot-1", "gdm-peer", "owner-1"]);

      // Single-user parity check
      const single = await q.listDirectPresencePeersForUsers(db, ["bot-1"]);
      expect(single.get("bot-1")?.allPeerIds.sort()).toEqual(b1.allPeerIds.sort());
    } finally {
      sqlite.close();
    }
  });
});

/**
 * `listFriends` runs three sequential sub-queries (asRequester, asAddressee,
 * ownBots) — each `leftJoin`s `communityUserProfile` to pick up
 * statusEmoji/statusText. Route each call's resolved rows in call order
 * rather than by table, since the mock chain doesn't distinguish tables.
 */
function createListFriendsDb(opts: {
  asRequesterRows?: unknown[];
  asAddresseeRows?: unknown[];
  ownBotRows?: unknown[];
} = {}) {
  const callRows = [opts.asRequesterRows ?? [], opts.asAddresseeRows ?? [], opts.ownBotRows ?? []];
  let call = 0;
  const leftJoinCalls: unknown[] = [];
  const db: any = {
    select: vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.leftJoin = vi.fn((...args: unknown[]) => {
        leftJoinCalls.push(args);
        return chain;
      });
      chain.where = vi.fn(() => Promise.resolve(callRows[call++]));
      return chain;
    }),
  };
  db.__leftJoinCalls = leftJoinCalls;
  return db;
}

describe("listFriends", () => {
  it("leftJoins communityUserProfile on all three sub-queries (asRequester, asAddressee, ownBots)", async () => {
    const db = createListFriendsDb();
    await q.listFriends(db, "u_me");
    expect(db.__leftJoinCalls).toHaveLength(3);
  });

  it("passes through statusEmoji/statusText for asRequester and asAddressee rows", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values(["u_me", "u_1", "u_2", "other-user"].map(id => ({
        id,
        name: id,
        email: id + "@example.test",
      }))).run();
      await db.insert(communityFriendship).values([
        { id: "f1", requesterId: "u_me", addresseeId: "u_1", status: "accepted" },
        { id: "f2", requesterId: "u_2", addresseeId: "u_me", status: "accepted" },
        { id: "unrelated", requesterId: "u_1", addresseeId: "other-user", status: "accepted" },
      ]).run();
      await db.insert(communityUserProfile).values({
        userId: "u_1", statusEmoji: "🎧", statusText: "Vibing",
      }).run();

      const result = await q.listFriends(db, "u_me");
      expect(result).toMatchObject([
        { id: "f1", friendUserId: "u_1", statusEmoji: "🎧", statusText: "Vibing" },
        { id: "f2", friendUserId: "u_2", statusEmoji: null, statusText: null },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("defaults to null (no crash) for a friend with no communityUserProfile row via the leftJoin", async () => {
    const db = createListFriendsDb({
      asRequesterRows: [{ id: "f1", friendUserId: "u_1", statusEmoji: null, statusText: null }],
    });
    const result = await q.listFriends(db, "u_me");
    expect(result[0]).toMatchObject({ statusEmoji: null, statusText: null });
  });

  it("carries statusEmoji/statusText through the ownBots mapping onto the self-bot friendship rows", async () => {
    const db = createListFriendsDb({
      ownBotRows: [{ botUserId: "bot-1", botName: "Zoe", statusEmoji: "🎮", statusText: "Gaming" }],
    });
    const result = await q.listFriends(db, "u_me");
    expect(result).toEqual([
      {
        id: q.SELF_BOT_FRIENDSHIP_PREFIX + "bot-1",
        friendUserId: "bot-1",
        friendName: "Zoe",
        friendEmail: undefined,
        friendImage: undefined,
        friendDiscriminator: undefined,
        statusEmoji: "🎮",
        statusText: "Gaming",
      },
    ]);
  });
});

/**
 * `ensureSiblingBotFriendship` precondition guard — the only branch reachable
 * without a full db.batch harness. It loads both users' flags then throws if
 * they aren't sibling bots. Route each `.from(user)` select to canned rows.
 */
function createFlagsDb(rows: Array<{ id: string; isBot: boolean; ownerUserId: string | null; name: string }>) {
  const db: any = {
    select: vi.fn(() => {
      const chain: any = {}
      chain.from = vi.fn(() => chain)
      chain.where = vi.fn(() => Promise.resolve(rows))
      return chain
    }),
  }
  return db
}

describe("ensureSiblingBotFriendship precondition guard", () => {
  it("throws when one party is a human", async () => {
    const db = createFlagsDb([
      { id: "a", isBot: false, ownerUserId: null, name: "Human" },
      { id: "b", isBot: true, ownerUserId: "owner", name: "Bot" },
    ])
    await expect(q.ensureSiblingBotFriendship(db, { botA: "a", botB: "b" })).rejects.toThrow(
      /parties must be sibling bots/,
    )
  })

  it("throws when both are bots but owned by different owners", async () => {
    const db = createFlagsDb([
      { id: "a", isBot: true, ownerUserId: "owner1", name: "BotA" },
      { id: "b", isBot: true, ownerUserId: "owner2", name: "BotB" },
    ])
    await expect(q.ensureSiblingBotFriendship(db, { botA: "a", botB: "b" })).rejects.toThrow(
      /parties must be sibling bots/,
    )
  })
})

it.each([
  { scenario: "the first insert", ignoreFirstInsert: false },
  { scenario: "a retry after an ignored insert without a survivor", ignoreFirstInsert: true },
])("persists one accepted sibling friendship on $scenario", async ({ ignoreFirstInsert }) => {
  const { db, sqlite } = createMigratedDb()
  try {
    await db.insert(user).values([
      { id: "owner", name: "Owner", email: "owner@example.test" },
      { id: "bot-a", name: "Bot A", email: "bot-a@example.test", isBot: true, ownerUserId: "owner" },
      { id: "bot-b", name: "Bot B", email: "bot-b@example.test", isBot: true, ownerUserId: "owner" },
    ]).run()
    let insertAttempts = 0
    sqlite.function("ignore_first_sibling_insert", () => ++insertAttempts === 1 && ignoreFirstInsert ? 1 : 0)
    sqlite.exec(`
      CREATE TEMP TRIGGER ignore_first_sibling_insert BEFORE INSERT ON community_friendship
      WHEN ignore_first_sibling_insert() = 1
      BEGIN SELECT RAISE(IGNORE); END
    `)

    const created = await q.ensureSiblingBotFriendship(db, { botA: "bot-a", botB: "bot-b" })
    expect(created).toMatchObject({ blocked: false, wasCreated: true })
    if (created.blocked) throw new Error("expected an accepted sibling friendship")
    await expect(q.ensureSiblingBotFriendship(db, { botA: "bot-b", botB: "bot-a" })).resolves.toEqual({
      blocked: false, friendshipId: created.friendshipId, wasCreated: false,
    })
    expect(await db.select().from(communityFriendship)).toMatchObject([{
      id: created.friendshipId, requesterId: "bot-a", addresseeId: "bot-b",
      status: "accepted", needsOwnerApproval: null,
    }])
    expect(insertAttempts).toBe(ignoreFirstInsert ? 2 : 1)
  } finally {
    sqlite.close()
  }
})

/**
 * `cancelPendingRequest` — soft-cancels a pending row and returns the
 * DM_MESSAGE_UPDATED fanout for cards referencing it. `updateReturns` is what
 * the `UPDATE ... RETURNING` resolves to; `refMessages` is what
 * `listMessagesReferencingFriendship` (a `.select().from().innerJoin().where()`
 * chain) resolves to.
 */
function createCancelDb(updateReturns: any[], refMessages: any[] = []) {
  const db: any = {
    update: vi.fn(() => {
      const chain: any = {}
      chain.set = vi.fn(() => chain)
      chain.where = vi.fn(() => chain)
      chain.returning = vi.fn(() => Promise.resolve(updateReturns))
      return chain
    }),
    // Only reached when a row came back — buildCardUpdateBroadcasts →
    // listMessagesReferencingFriendship.
    select: vi.fn(() => {
      const chain: any = {}
      chain.from = vi.fn(() => chain)
      chain.innerJoin = vi.fn(() => chain)
      chain.where = vi.fn(() => Promise.resolve(refMessages))
      return chain
    }),
  }
  return db
}

describe("cancelPendingRequest", () => {
  it("no-ops when the row is missing or already non-pending (empty RETURNING)", async () => {
    const db = createCancelDb([])
    const res = await q.cancelPendingRequest(db, "fr_missing")
    expect(res.row).toBeNull()
    expect(res.broadcasts).toEqual([])
    // Must NOT walk the card-broadcast path when nothing was cancelled.
    expect(db.select).not.toHaveBeenCalled()
  })

  it("cancels a pending row and returns it; no cards referencing it → no broadcasts", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "u_alice", name: "Alice", email: "alice@example.test" },
        { id: "owner_carol", name: "Carol", email: "carol@example.test" },
        { id: "bot_yara", name: "Yara", email: "yara@example.test", isBot: true, ownerUserId: "owner_carol" },
      ]).run()
      await db.insert(communityFriendship).values({
        id: "fr_1", requesterId: "u_alice", addresseeId: "bot_yara",
        status: "pending", needsOwnerApproval: "owner_carol",
      }).run()
      const select = vi.spyOn(db, "select")

      const res = await q.cancelPendingRequest(db, "fr_1")
      expect(res.row).toMatchObject({ id: "fr_1", status: "cancelled" })
      expect(res.broadcasts).toEqual([])
      expect(select).toHaveBeenCalled()
      await expect(q.getFriendship(db, "fr_1")).resolves.toMatchObject({ status: "cancelled" })
    } finally {
      sqlite.close()
    }
  })
})

describe("rejectRequest", () => {
  it("no-ops when the row is missing or already non-pending (empty RETURNING)", async () => {
    const db = createCancelDb([])
    const res = await q.rejectRequest(db, "fr_missing")
    expect(res.row).toBeNull()
    expect(res.broadcasts).toEqual([])
    expect(db.select).not.toHaveBeenCalled()
  })

  it("denies a pending row and returns the card-rehydration broadcasts", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "owner_bob", name: "Bob's owner", email: "owner-bob@example.test" },
        { id: "bot_bob", name: "Bob", email: "bob@example.test", isBot: true, ownerUserId: "owner_bob" },
        { id: "u_alice", name: "Alice", email: "alice@example.test" },
      ]).run()
      await db.insert(communityFriendship).values({
        id: "fr_1", requesterId: "bot_bob", addresseeId: "u_alice",
        status: "pending", needsOwnerApproval: null,
      }).run()
      const select = vi.spyOn(db, "select")

      const res = await q.rejectRequest(db, "fr_1")
      expect(res.row).toMatchObject({ id: "fr_1", status: "denied" })
      expect(res.broadcasts).toEqual([])
      expect(select).toHaveBeenCalled()
      await expect(q.getFriendship(db, "fr_1")).resolves.toMatchObject({ status: "denied" })
    } finally {
      sqlite.close()
    }
  })
})

/**
 * `block()` branch logic. It runs, in order: `findActive` (select #1),
 * then for a pending row an UPDATE→'cancelled' (returning), else for accepted a
 * DELETE; then always an INSERT of the 'blocked' row (returning). A pending
 * soft-cancel also runs `buildCardUpdateBroadcasts` (select #2 =
 * listMessagesReferencingFriendship). This mock sequences the two selects and
 * records which write path fired.
 */
function createBlockDb(opts: {
  existing: any | null
  refMessages?: any[]
  memberRows?: any[]
  profiles?: any[]
}) {
  // `listMessagesReferencingFriendship` runs the card-message and access-member
  // selects. `loadProfiles` then builds a JSON-set subquery before its user
  // select, so the mock reserves one builder-only select result.
  const refMessages = opts.refMessages ?? []
  const selectReturns = [
    opts.existing ? [opts.existing] : [], // #1 findActive
    refMessages, // #2 listMessagesReferencingFriendship — card message rows
    ...(refMessages.length > 0
      ? [
          opts.memberRows ?? [],
          [],
          opts.profiles ?? [],
        ]
      : []),
  ]
  let selectCall = 0
  const calls = { updated: null as any, deleted: false, inserted: null as any }
  const db: any = {
    select: vi.fn(() => {
      const rows = selectReturns[selectCall] ?? []
      selectCall += 1
      const chain: any = {}
      chain.from = vi.fn(() => chain)
      chain.innerJoin = vi.fn(() => chain)
      chain.where = vi.fn(() => Promise.resolve(rows))
      return chain
    }),
    update: vi.fn(() => {
      const chain: any = {}
      chain.set = vi.fn((v: any) => {
        calls.updated = v
        return chain
      })
      chain.where = vi.fn(() => chain)
      chain.returning = vi.fn(() =>
        Promise.resolve([{ ...opts.existing, status: calls.updated?.status ?? opts.existing?.status }]),
      )
      return chain
    }),
    delete: vi.fn(() => {
      calls.deleted = true
      const chain: any = {}
      chain.where = vi.fn(() => Promise.resolve(undefined))
      return chain
    }),
    insert: vi.fn(() => {
      const chain: any = {}
      chain.values = vi.fn((v: any) => {
        calls.inserted = v
        return chain
      })
      chain.returning = vi.fn(() => Promise.resolve([{ id: "fr_blocked", ...calls.inserted }]))
      return chain
    }),
  }
  return { db, calls }
}

describe("block", () => {
  it("soft-cancels a gated pending row (keeps its card) and inserts the blocked row", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "u_alice", name: "Alice", email: "alice@example.test" },
        { id: "owner_carol", name: "Carol", email: "carol@example.test" },
        { id: "bot_yara", name: "Yara", email: "yara@example.test", isBot: true, ownerUserId: "owner_carol" },
      ]).run()
      await db.insert(communityFriendship).values({
        id: "fr_old", requesterId: "u_alice", addresseeId: "bot_yara",
        status: "pending", needsOwnerApproval: "owner_carol",
      }).run()
      const remove = vi.spyOn(db, "delete")

      const res = await q.block(db, { blockerId: "u_alice", targetId: "bot_yara" })
      await expect(q.getFriendship(db, "fr_old")).resolves.toMatchObject({ status: "cancelled" })
      expect(remove).not.toHaveBeenCalled()
      expect(res.row).toMatchObject({ status: "blocked", blockerId: "u_alice" })
      expect(res.removedFriendshipId).toBeNull()
      expect(Array.isArray(res.broadcasts)).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it("soft-cancel with a card referencing the row fans MESSAGE_UPDATED to the owner, not the bot", async () => {
    const { db } = createBlockDb({
      existing: {
        id: "fr_old", requesterId: "u_alice", addresseeId: "bot_yara",
        status: "pending", needsOwnerApproval: "owner_carol",
      },
      // listMessagesReferencingFriendship select #1: card message rows, now
      // keyed by channelId (the DM's channel), not dmConversationId.
      refMessages: [
        { messageId: "m_1", channelId: "dm_ch_1" },
      ],
      // select #2: the DM channel's relation='access' member rows → peerUserIds.
      memberRows: [
        { channelId: "dm_ch_1", userId: "owner_carol" },
        { channelId: "dm_ch_1", userId: "bot_yara" },
      ],
      // loadProfiles rows — owner_carol is human, bot_yara is a bot.
      profiles: [
        { id: "owner_carol", name: "Carol", discriminator: "0003", image: null, isBot: 0, ownerUserId: null },
        { id: "bot_yara", name: "Yara", discriminator: "0007", image: null, isBot: 1, ownerUserId: "owner_carol" },
        { id: "u_alice", name: "Alice", discriminator: "0042", image: null, isBot: 0, ownerUserId: null },
      ],
    })
    const res = await q.block(db, { blockerId: "u_alice", targetId: "bot_yara" })
    // Exactly one broadcast, to the human owner peer (the sessionless bot is skipped).
    expect(res.broadcasts).toHaveLength(1)
    expect(res.broadcasts[0]!.userId).toBe("owner_carol")
    expect(res.broadcasts[0]!.event.type).toBe("community:message.updated")
    expect((res.broadcasts[0]!.event as any).channelId).toBe("dm_ch_1")
    expect((res.broadcasts[0]!.event as any).approval.status).toBe("cancelled")
  })

  it("soft-cancels an UNGATED pending row too (J2 post-approve card)", async () => {
    const { db, calls } = createBlockDb({
      existing: {
        id: "fr_old", requesterId: "bot_bob", addresseeId: "u_alice",
        status: "pending", needsOwnerApproval: null,
      },
    })
    await q.block(db, { blockerId: "u_alice", targetId: "bot_bob" })
    expect(calls.updated?.status).toBe("cancelled")
    expect(calls.deleted).toBe(false)
  })

  it("hard-deletes an accepted friendship and reports removedFriendshipId", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "u_alice", name: "Alice", email: "alice@example.test" },
        { id: "u_zoe", name: "Zoe", email: "zoe@example.test" },
      ]).run()
      await db.insert(communityFriendship).values({
        id: "fr_old", requesterId: "u_alice", addresseeId: "u_zoe",
        status: "accepted", needsOwnerApproval: null,
      }).run()
      const update = vi.spyOn(db, "update")

      const res = await q.block(db, { blockerId: "u_alice", targetId: "u_zoe" })
      await expect(q.getFriendship(db, "fr_old")).resolves.toBeNull()
      expect(update).not.toHaveBeenCalled()
      expect(res.removedFriendshipId).toBe("fr_old")
      expect(res.broadcasts).toEqual([])

      const repeated = await q.block(db, { blockerId: "u_alice", targetId: "u_zoe" })
      expect(repeated.row.id).toBe(res.row.id)
      await expect(q.unblock(db, { blockerId: "u_zoe", targetId: "u_alice" })).resolves.toBeNull()
      await expect(q.getFriendship(db, res.row.id)).resolves.toMatchObject({ status: "blocked" })
      await expect(q.unblock(db, { blockerId: "u_alice", targetId: "u_zoe" })).resolves.toMatchObject({ id: res.row.id })
      await expect(q.getFriendship(db, res.row.id)).resolves.toBeNull()
    } finally {
      sqlite.close()
    }
  })

  it("no prior row → just inserts the blocked row, empty broadcasts", async () => {
    const { db, calls } = createBlockDb({ existing: null })
    const res = await q.block(db, { blockerId: "u_alice", targetId: "u_new" })
    expect(calls.updated).toBeNull()
    expect(calls.deleted).toBe(false)
    expect(calls.inserted?.status).toBe("blocked")
    expect(res.broadcasts).toEqual([])
  })

  it("listGroupDmPeerUserIds excludes peers blocked in either direction when excludeBlocked is true", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      const { listGroupDmPeerUserIds } = await import("../../src/db/queries/community/presence-peers")
      const nowIso = "2026-12-28T00:00:00.000Z"
      await db.insert(user).values([
        { id: "u_me", name: "Me", email: "me@example.test", discriminator: "1001" },
        { id: "u_ok", name: "Ok", email: "ok@example.test", discriminator: "1002" },
        { id: "u_blocked_by_me", name: "BlkOut", email: "bo@example.test", discriminator: "1003" },
        { id: "u_blocked_me", name: "BlkIn", email: "bi@example.test", discriminator: "1004" },
      ]).run()
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, name, type, position, creator_id, created_at)
        VALUES ('gdm_presence', NULL, 'Room', 'group_dm', 0, 'u_me', '${nowIso}');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('m1', 'gdm_presence', 'u_me', 'access', '${nowIso}'),
          ('m2', 'gdm_presence', 'u_ok', 'access', '${nowIso}'),
          ('m3', 'gdm_presence', 'u_blocked_by_me', 'access', '${nowIso}'),
          ('m4', 'gdm_presence', 'u_blocked_me', 'access', '${nowIso}');
      `)
      await db.insert(communityFriendship).values([
        {
          id: "blk_1",
          requesterId: "u_me",
          addresseeId: "u_blocked_by_me",
          status: "blocked",
          blockerId: "u_me",
        },
        {
          id: "blk_2",
          requesterId: "u_blocked_me",
          addresseeId: "u_me",
          status: "blocked",
          blockerId: "u_blocked_me",
        },
      ]).run()

      expect((await listGroupDmPeerUserIds(db, "u_me")).sort()).toEqual([
        "u_blocked_by_me",
        "u_blocked_me",
        "u_ok",
      ])
      expect(await listGroupDmPeerUserIds(db, "u_me", { excludeBlocked: true })).toEqual(["u_ok"])
    } finally {
      sqlite.close()
    }
  })
})
