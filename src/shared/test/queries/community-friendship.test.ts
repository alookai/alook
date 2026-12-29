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

  it(
    "masks hidden bot avatar URLs and owner identity in J3 friend approval cards",
    async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        {
          id: "owner_a",
          name: "OwnerA",
          email: "ownera@example.test",
          discriminator: "1001",
          image: "/api/community/users/owner_a/avatar",
          avatarVersion: 1,
        },
        {
          id: "owner_b",
          name: "SecretOwnerB",
          email: "ownerb@example.test",
          discriminator: "2002",
          image: "/api/community/users/owner_b/avatar",
          avatarVersion: 2,
        },
        {
          id: "bot_a",
          name: "BotA",
          email: "bota@bots.alook.local",
          discriminator: "3003",
          isBot: true,
          ownerUserId: "owner_a",
          image: "/api/community/bots/bot_a/avatar",
          avatarVersion: 4,
        },
        {
          id: "bot_b",
          name: "HiddenBotB",
          email: "botb@bots.alook.local",
          discriminator: "4004",
          isBot: true,
          ownerUserId: "owner_b",
          image: "/api/community/bots/bot_b/avatar",
          avatarVersion: 7,
        },
        {
          id: "human_friend",
          name: "HumanFriend",
          email: "hf@example.test",
          discriminator: "5005",
        },
      ]).run()

      // Seed an accepted friendship for bot_a so listActiveFriendshipsForBot covers both accepted + pending.
      await db.insert(communityFriendship).values({
        id: "fr_accepted_hf",
        requesterId: "bot_a",
        addresseeId: "human_friend",
        status: "accepted",
        needsOwnerApproval: null,
      }).run()

      const sent = await q.sendRequest(db, { requesterId: "bot_a", addresseeId: "bot_b" })
      expect(sent.kind).toBe("created")
      if (sent.kind !== "created") throw new Error("expected created")

      // 1. Initial card for owner_a canonicalizes hidden bot_b avatar URL (never /bots/:id/avatar).
      expect(sent.cardMessage?.approval.otherProfile).toEqual({
        id: "bot_b",
        name: "HiddenBotB",
        discriminator: "4004",
        image: "/api/community/users/bot_b/avatar?v=7",
        avatarVersion: 7,
      })
      expect(sent.cardMessage?.approval.botProfile.image).toBe("/api/community/users/bot_a/avatar?v=4")
      expect(sent.cardMessage?.approval.waitingOn).toBe("you")

      // 2. OwnerA approves -> needsOwnerApproval moves to owner_b.
      // Because owner_a is NOT friends with bot_b, owner_a's card update MUST NOT leak owner_b!
      const approved = await q.ownerDecideOnRow(db, {
        friendshipId: sent.friendship.id,
        actorId: "owner_a",
        decision: "approve",
      })
      expect(approved.ok).toBe(true)
      if (!approved.ok) throw new Error("expected ok")

      const ownerAUpdate = approved.broadcasts.find(
        (b) => b.userId === "owner_a" && b.event.type === "community:message.updated",
      )
      expect(ownerAUpdate).toBeDefined()
      expect(JSON.stringify(ownerAUpdate)).not.toContain("owner_b")
      expect(JSON.stringify(ownerAUpdate)).not.toContain("SecretOwnerB")
      expect(JSON.stringify(ownerAUpdate)).not.toContain("/api/community/bots/")
      if (ownerAUpdate?.event.type === "community:message.updated") {
        expect(ownerAUpdate.event.approval).toMatchObject({
          status: "pending",
          waitingOn: "addressee",
          waitingOnProfile: {
            id: "bot_b",
            name: "HiddenBotB",
            discriminator: "4004",
            image: "/api/community/users/bot_b/avatar?v=7",
            avatarVersion: 7,
          },
        })
      }

      // OwnerB's newly created card canonicalizes bot_a's avatar too.
      const ownerBCreate = approved.broadcasts.find(
        (b) => b.userId === "owner_b" && b.event.type === "community:message.create",
      )
      expect(ownerBCreate).toBeDefined()
      expect(JSON.stringify(ownerBCreate)).not.toContain("/api/community/bots/")

      // 3. Cold DM hydration for owner_a ALSO masks owner_b and projects waitingOn="addressee".
      const hydrated = await q.hydrateApprovalsForDmMessages(db, [sent.cardMessage!.id], "owner_a")
      const hydratedCard = hydrated.get(sent.cardMessage!.id)
      expect(hydratedCard).toMatchObject({
        status: "pending",
        waitingOn: "addressee",
        waitingOnProfile: {
          id: "bot_b",
          image: "/api/community/users/bot_b/avatar?v=7",
        },
      })
      expect(JSON.stringify(hydratedCard)).not.toContain("owner_b")
      expect(JSON.stringify(hydratedCard)).not.toContain("SecretOwnerB")

      // 4. Snapshot active friendships & pre-delete cancelled approval-card broadcasts for bot_a.
      const activeForBotA = await q.listActiveFriendshipsForBot(db, "bot_a")
      expect(activeForBotA.map((f) => ({ id: f.id, peer: f.peerUserId, status: f.status })).sort(
        (a, b) => a.id.localeCompare(b.id),
      )).toEqual(
        [
          { id: "fr_accepted_hf", peer: "human_friend", status: "accepted" },
          { id: sent.friendship.id, peer: "bot_b", status: "pending" },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      )
      const cancelBroadcasts = await q.buildCancelledCardBroadcastsForFriendships(db, activeForBotA)
      expect(cancelBroadcasts.map((b) => b.userId).sort()).toEqual(["owner_a", "owner_b"])
      for (const b of cancelBroadcasts) {
        expect(b.event.type).toBe("community:message.updated")
        if (b.event.type === "community:message.updated") {
          expect(b.event.approval?.status).toBe("cancelled")
          expect(b.event.approval?.waitingOn).toBeNull()
        }
      }

      // 5. Control: once owner_a IS accepted friends with bot_b, waitingOn reveals other-owner.
      await db.insert(communityFriendship).values({
        id: "fr_owner_a_bot_b",
        requesterId: "owner_a",
        addresseeId: "bot_b",
        status: "accepted",
        needsOwnerApproval: null,
      }).run()
      const hydratedAsFriend = await q.hydrateApprovalsForDmMessages(db, [sent.cardMessage!.id], "owner_a")
      expect(hydratedAsFriend.get(sent.cardMessage!.id)).toMatchObject({
        status: "pending",
        waitingOn: "other-owner",
        waitingOnProfile: {
          id: "owner_b",
          name: "SecretOwnerB",
          image: "/api/community/users/owner_b/avatar?v=2",
        },
      })

      // 6. J2 (bot -> human): after owner_a approves, needsOwnerApproval is null -> waitingOn="addressee".
      await db.insert(user).values({
        id: "human_target",
        name: "HumanTarget",
        email: "ht@example.test",
        discriminator: "6006",
      }).run()
      const j2Sent = await q.sendRequest(db, { requesterId: "bot_a", addresseeId: "human_target" })
      expect(j2Sent.kind).toBe("created")
      if (j2Sent.kind !== "created") throw new Error("expected j2 created")
      const j2Approved = await q.ownerDecideOnRow(db, {
        friendshipId: j2Sent.friendship.id,
        actorId: "owner_a",
        decision: "approve",
      })
      expect(j2Approved.ok).toBe(true)
      const j2Hydrated = await q.hydrateApprovalsForDmMessages(db, [j2Sent.cardMessage!.id], "owner_a")
      expect(j2Hydrated.get(j2Sent.cardMessage!.id)).toMatchObject({
        status: "pending",
        waitingOn: "addressee",
        waitingOnProfile: { id: "human_target", name: "HumanTarget" },
      })
    } finally {
      sqlite.close()
    }
  })

  it("supports independent bidirectional blocks and preserves reverse block after one-sided unblock", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "blk_a", name: "Alice", email: "blka@example.test", discriminator: "1001" },
        { id: "blk_b", name: "Bob", email: "blkb@example.test", discriminator: "1002" },
      ]).run()

      // Seed accepted friendship, then A blocks B -> deletes accepted row and inserts A's block.
      await db.insert(communityFriendship).values({
        id: "fr_ab",
        requesterId: "blk_a",
        addresseeId: "blk_b",
        status: "accepted",
      }).run()
      const aBlocksB = await q.block(db, { blockerId: "blk_a", targetId: "blk_b" })
      expect(aBlocksB.removedFriendshipId).toBe("fr_ab")
      expect(aBlocksB.row.blockerId).toBe("blk_a")

      // B now blocks A -> MUST insert B's own block row while keeping A's block row intact.
      const bBlocksA = await q.block(db, { blockerId: "blk_b", targetId: "blk_a" })
      expect(bBlocksA.removedFriendshipId).toBeNull()
      expect(bBlocksA.row.blockerId).toBe("blk_b")
      expect(bBlocksA.row.id).not.toBe(aBlocksB.row.id)

      // Re-blocking by A is idempotent (updates A's existing row, no 3rd row inserted).
      const aReblocks = await q.block(db, { blockerId: "blk_a", targetId: "blk_b" })
      expect(aReblocks.row.id).toBe(aBlocksB.row.id)
      expect((await q.listBlocked(db, "blk_a")).map((r) => r.blockedUserId)).toEqual(["blk_b"])
      expect((await q.listBlocked(db, "blk_b")).map((r) => r.blockedUserId)).toEqual(["blk_a"])

      // A unblocks B -> ONLY A's block row is removed; B's block of A remains enforced!
      const unblocked = await q.unblock(db, { blockerId: "blk_a", targetId: "blk_b" })
      expect(unblocked?.id).toBe(aBlocksB.row.id)
      expect(await q.listBlocked(db, "blk_a")).toEqual([])
      expect((await q.listBlocked(db, "blk_b")).map((r) => r.blockedUserId)).toEqual(["blk_a"])
      expect(await q.isBlocked(db, "blk_a", "blk_b")).toBe(true)
      await expect(q.sendRequest(db, { requesterId: "blk_a", addresseeId: "blk_b" })).rejects.toThrow("blocked")
    } finally {
      sqlite.close()
    }
  })

  it("emits FRIEND_ACCEPT to both requester and addressee on explicit accept and mutual auto-accept", async () => {
    const { db, sqlite } = createMigratedDb()
    try {
      await db.insert(user).values([
        { id: "acc_a", name: "Alice", email: "acca@example.test", discriminator: "1001" },
        { id: "acc_b", name: "Bob", email: "accb@example.test", discriminator: "1002" },
        { id: "acc_c", name: "Carol", email: "accc@example.test", discriminator: "1003" },
      ]).run()

      // 1. Explicit acceptRequest emits FRIEND_ACCEPT to both requester and addressee.
      const created = await q.sendRequest(db, { requesterId: "acc_a", addresseeId: "acc_b" })
      expect(created.kind).toBe("created")
      if (created.kind !== "created") throw new Error("expected created")
      const accepted = await q.acceptRequest(db, { friendshipId: created.friendship.id, actorId: "acc_b" })
      expect(accepted.ok).toBe(true)
      if (!accepted.ok) throw new Error("expected ok")
      const acceptTargets = accepted.broadcasts
        .filter((b) => b.event.type === "community:friend.accept")
        .map((b) => b.userId)
        .sort()
      expect(acceptTargets).toEqual(["acc_a", "acc_b"])

      // 2. Mutual sendRequest auto-accept also emits FRIEND_ACCEPT to both requester and addressee.
      const pending = await q.sendRequest(db, { requesterId: "acc_a", addresseeId: "acc_c" })
      expect(pending.kind).toBe("created")
      const autoAccepted = await q.sendRequest(db, { requesterId: "acc_c", addresseeId: "acc_a" })
      expect(autoAccepted.kind).toBe("auto_accepted")
      const autoTargets = autoAccepted.broadcasts
        .filter((b) => b.event.type === "community:friend.accept")
        .map((b) => b.userId)
        .sort()
      expect(autoTargets).toEqual(["acc_a", "acc_c"])

      // 3. Owner approving human -> bot request also emits FRIEND_ACCEPT via friendAcceptBroadcasts.
      await db.insert(user).values({
        id: "acc_bot",
        name: "AccBot",
        email: "accbot@bots.test",
        discriminator: "1004",
        isBot: true,
        ownerUserId: "acc_b",
      }).run()
      const botPending = await q.sendRequest(db, { requesterId: "acc_a", addresseeId: "acc_bot" })
      expect(botPending.kind).toBe("created")
      if (botPending.kind !== "created") throw new Error("expected created")
      const ownerApproved = await q.ownerDecideOnRow(db, {
        friendshipId: botPending.friendship.id,
        actorId: "acc_b",
        decision: "approve",
      })
      expect(ownerApproved.ok).toBe(true)
      if (ownerApproved.ok) {
        const ownerTargets = ownerApproved.broadcasts
          .filter((b) => b.event.type === "community:friend.accept")
          .map((b) => b.userId)
          .sort()
        expect(ownerTargets).toEqual(["acc_a", "acc_bot"])
      }
    } finally {
      sqlite.close()
    }
  })
})
