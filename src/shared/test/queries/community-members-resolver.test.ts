import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the underlying channel/member primitives the resolver builds on, so we
// test the resolver's split + source-tagging logic in isolation (no real DB).
const mockIsChannelPrivate = vi.fn<() => Promise<boolean>>();
const mockGetChannelScopeDescriptor = vi.fn<() => Promise<{
  id: string;
  type: string;
  serverId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  anchorId: string;
  anchorCreatorId: string | null;
  anchorBotDefaultPermission: string;
  isPrivate: boolean;
} | null>>();
const mockListPrivateAnchorAudienceUserIds = vi.fn<() => Promise<string[]>>();
const mockFilterChannelReadableUserIds = vi.fn<(db: unknown, channelId: string, ids: string[]) => Promise<string[]>>();
const mockListReadableServerChannelMemberUserIds = vi.fn<() => Promise<string[]>>();
const mockListChannelMemberUserIds = vi.fn<() => Promise<string[]>>();
const mockListReadableDmMemberUserIds = vi.fn<() => Promise<string[]>>();
const mockGetChannelType = vi.fn<() => Promise<string | null>>();
const mockListThreadParticipantUserIds = vi.fn<() => Promise<string[]>>();

vi.mock("../../src/db/queries/community/channel", () => ({
  isChannelPrivate: (...a: unknown[]) => mockIsChannelPrivate(...(a as [])),
  getChannelScopeDescriptor: (...a: unknown[]) => mockGetChannelScopeDescriptor(...(a as [])),
  listPrivateAnchorAudienceUserIds: (...a: unknown[]) =>
    mockListPrivateAnchorAudienceUserIds(...(a as [])),
  filterChannelReadableUserIds: (db: unknown, channelId: string, ids: string[]) =>
    mockFilterChannelReadableUserIds(db, channelId, ids),
  listReadableServerChannelMemberUserIds: (...a: unknown[]) =>
    mockListReadableServerChannelMemberUserIds(...(a as [])),
  listChannelMemberUserIds: (...a: unknown[]) => mockListChannelMemberUserIds(...(a as [])),
  getChannelType: (...a: unknown[]) => mockGetChannelType(...(a as [])),
}));

vi.mock("../../src/db/queries/community/dm", () => ({
  listReadableDmMemberUserIds: (...a: unknown[]) => mockListReadableDmMemberUserIds(...(a as [])),
}));

vi.mock("../../src/db/queries/community/thread", () => ({
  listThreadParticipantUserIds: (...a: unknown[]) =>
    mockListThreadParticipantUserIds(...(a as [])),
}));

import {
  getServerPresenceRoster,
  resolveChannelNotificationRecipientUserIds,
  resolveScopeMemberUserIds,
  resolveScopeMembers,
} from "../../src/db/queries/community/members-resolver";
import { createMigratedDb } from "../helpers/migrated-db";
import { communityChannel, communityServer, communityServerMember } from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import type { Database } from "../../src/db";

/**
 * `makeDb` returns a fake Database whose `.select().from().where().limit()`
 * chain resolves to a queued set of rows. The resolver calls `.select` twice
 * for the id path (channel lookup) and more for the member path; we queue rows
 * per invocation so each `await` gets the intended shape.
 */
function makeDb(rowQueues: Record<string, unknown[][]>): Database {
  const counters: Record<string, number> = {};
  const builder = (rows: unknown[]) => {
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.from = () => b;
    b.innerJoin = () => b;
    b.leftJoin = () => b;
    b.where = () => b;
    b.orderBy = () => b;
    b.limit = () => Promise.resolve(rows);
    b.then = (resolve: (v: unknown) => void) => resolve(rows);
    return b;
  };
  // `select` pops the next queued row-set keyed by call order across all
  // `select` invocations. We key queues by a label the tests set up.
  const db = {
    select: () => {
      const key = "select";
      const idx = counters[key] ?? 0;
      counters[key] = idx + 1;
      const q = rowQueues[key] ?? [];
      return builder(q[idx] ?? []);
    },
  } as unknown as Database;
  return db;
}

const CHANNEL = "chan-1";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetChannelType.mockResolvedValue("text");
  mockListThreadParticipantUserIds.mockResolvedValue([]);
  mockListChannelMemberUserIds.mockResolvedValue([]);
  mockListReadableDmMemberUserIds.mockResolvedValue([]);
  mockIsChannelPrivate.mockResolvedValue(false);
  mockGetChannelScopeDescriptor.mockResolvedValue({
    id: CHANNEL,
    type: "text",
    serverId: "srv-1",
    parentChannelId: null,
    creatorId: null,
    anchorId: CHANNEL,
    anchorCreatorId: null,
    anchorBotDefaultPermission: "write",
    isPrivate: false,
  });
  mockListPrivateAnchorAudienceUserIds.mockResolvedValue([]);
  mockFilterChannelReadableUserIds.mockImplementation(async (_db, _channelId, ids) => ids);
  mockListReadableServerChannelMemberUserIds.mockResolvedValue([]);
});

describe("resolveChannelNotificationRecipientUserIds", () => {
  const runWithPhaseLog = (phases: string[]) =>
    async <T>(phase: string, query: () => Promise<T>): Promise<T> => {
      phases.push(phase);
      return query();
    };

  it("participant-set routes only to thread participants with ordered phases", async () => {
    mockGetChannelType.mockResolvedValue("thread");
    mockListThreadParticipantUserIds.mockResolvedValue(["p1", "p2"]);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).resolves.toEqual(["p1", "p2"]);

    expect(phases).toEqual(["channel-type", "thread-participants"]);
    expect(mockListChannelMemberUserIds).not.toHaveBeenCalled();
    expect(mockIsChannelPrivate).not.toHaveBeenCalled();
  });

  it("dm-pair routes only to readable (unblocked) DM access members", async () => {
    mockGetChannelType.mockResolvedValue("dm");
    mockListReadableDmMemberUserIds.mockResolvedValue(["u1", "u2"]);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).resolves.toEqual(["u1", "u2"]);

    expect(phases).toEqual(["channel-type", "dm-members"]);
    expect(mockListReadableDmMemberUserIds).toHaveBeenCalledTimes(1);
    expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled();
    expect(mockIsChannelPrivate).not.toHaveBeenCalled();
  });

  it("server-or-roster routes only to the existing scope resolver", async () => {
    mockGetChannelType.mockResolvedValue("text");
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["u1", "u2"]);
    const phases: string[] = [];
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    await expect(resolveChannelNotificationRecipientUserIds(db, CHANNEL, runWithPhaseLog(phases)))
      .resolves.toEqual(["u1", "u2"]);

    expect(phases).toEqual(["channel-type", "scope-members"]);
    expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled();
    expect(mockListChannelMemberUserIds).not.toHaveBeenCalled();
  });

  it.each(["unknown", "retired_surface", null])(
    "%s channel type fails closed with empty recipients and zero scope queries",
    async (type) => {
      mockGetChannelType.mockResolvedValue(type);
      mockListReadableServerChannelMemberUserIds.mockResolvedValue(["should-not-read"]);
      const phases: string[] = [];
      const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

      await expect(resolveChannelNotificationRecipientUserIds(db, CHANNEL, runWithPhaseLog(phases)))
        .resolves.toEqual([]);
      expect(phases).toEqual(["channel-type"]);
      expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
      expect(mockGetChannelScopeDescriptor).not.toHaveBeenCalled();
    },
  );

  it("fails closed with zero queries when preloadedChannel has an unknown channel type", async () => {
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["should-not-read"]);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds(
        {} as Database,
        CHANNEL,
        runWithPhaseLog(phases),
        {
          id: CHANNEL,
          type: "retired_surface" as unknown as "text",
          serverId: null,
          categoryId: null,
          parentChannelId: null,
          creatorId: "u1",
        },
      ),
    ).resolves.toEqual([]);

    expect(phases).toEqual([]);
    expect(mockGetChannelType).not.toHaveBeenCalled();
    expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
    expect(mockGetChannelScopeDescriptor).not.toHaveBeenCalled();
  });

  it("propagates a selected phase failure unchanged", async () => {
    const failure = new Error("thread lookup failed");
    mockGetChannelType.mockResolvedValue("thread");
    mockListThreadParticipantUserIds.mockRejectedValue(failure);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).rejects.toBe(failure);
    expect(phases).toEqual(["channel-type", "thread-participants"]);
  });
});

describe("resolveScopeMemberUserIds", () => {
  it("private channel → the private audience (explicit ∪ creator) filtered by readability", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue({
      id: CHANNEL,
      type: "text",
      serverId: "srv-1",
      parentChannelId: null,
      creatorId: "creator1",
      anchorId: CHANNEL,
      anchorCreatorId: "creator1",
      anchorBotDefaultPermission: "write",
      isPrivate: true,
    });
    mockListPrivateAnchorAudienceUserIds.mockResolvedValue(["u1", "u2", "admin1"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);

    expect(ids).toEqual(["u1", "u2", "admin1"]);
    expect(mockListPrivateAnchorAudienceUserIds).toHaveBeenCalledTimes(1);
    expect(mockFilterChannelReadableUserIds).toHaveBeenCalledTimes(1);
    expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
  });

  it("public / uncategorized channel → all readable server members", async () => {
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["u1", "u2", "u3"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);

    expect(ids).toEqual(["u1", "u2", "u3"]);
    expect(mockListReadableServerChannelMemberUserIds).toHaveBeenCalledTimes(1);
    expect(mockListPrivateAnchorAudienceUserIds).not.toHaveBeenCalled();
  });

  it("forum resolves identically to channel (delegates to the same primitives)", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue({
      id: CHANNEL,
      type: "forum",
      serverId: "srv-1",
      parentChannelId: null,
      creatorId: "creator1",
      anchorId: CHANNEL,
      anchorCreatorId: "creator1",
      anchorBotDefaultPermission: "write",
      isPrivate: true,
    });
    mockListPrivateAnchorAudienceUserIds.mockResolvedValue(["u1"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);
    expect(ids).toEqual(["u1"]);
  });

  it("unknown channel → empty (scope isolation — nothing leaks)", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue(null);
    const db = makeDb({ select: [[]] });
    const ids = await resolveScopeMemberUserIds(db, "nope");
    expect(ids).toEqual([]);
    expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
  });
});

describe("resolveScopeMembers — source tagging", () => {
  it("public channel: owner/admin → admin, plain member → inherited", async () => {
    mockIsChannelPrivate.mockResolvedValue(false);
    const db = makeDb({
      select: [
        [{ id: CHANNEL, serverId: "srv-1", creatorId: null, parentChannelId: null }], // target lookup
        [ // ordered server member role rows
          { userId: "owner1", role: "owner" },
          { userId: "admin1", role: "admin" },
          { userId: "member1", role: "member" },
        ],
      ],
    });

    const members = await resolveScopeMembers(db, CHANNEL);

    expect(members).toEqual([
      { userId: "owner1", role: "owner", source: "admin" },
      { userId: "admin1", role: "admin", source: "admin" },
      { userId: "member1", role: "member", source: "inherited" },
    ]);
  });

  it("private channel: returns explicit members and creator tagged explicit with scoped role lookup", async () => {
    mockIsChannelPrivate.mockResolvedValue(true);
    mockListChannelMemberUserIds.mockResolvedValue(["member1"]);
    const db = makeDb({
      select: [
        // resolveScopeMembers target lookup — top-level channel is its own
        // anchor, so its creatorId is read directly (no separate anchor query).
        [{ id: CHANNEL, serverId: "srv-1", parentChannelId: null, creatorId: "creator1" }],
        [ // scoped role rows for explicit + creator only (evaluated before jsonTextSet subquery)
          { userId: "member1", role: "member" },
          { userId: "creator1", role: "admin" },
        ],
        [], // jsonTextSet subquery builder slot
      ],
    });

    const members = await resolveScopeMembers(db, CHANNEL);

    expect(members).toEqual([
      { userId: "member1", role: "member", source: "explicit" },
      { userId: "creator1", role: "admin", source: "explicit" },
    ]);
  });
});

describe("getServerPresenceRoster on migrated SQLite", () => {
  it("scopes by caller membership and splits capped humans vs D1-authoritative bot presence in one query", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "h1", name: "H1", email: "h1@t.test" },
        { id: "h2", name: "H2", email: "h2@t.test" },
        { id: "h3", name: "H3", email: "h3@t.test" },
        { id: "h-deleted", name: "HDel", email: "hdel@t.test", deletedAt: "2026-12-01T00:00:00.000Z" },
        { id: "outsider", name: "Out", email: "out@t.test" },
        { id: "bot-on", name: "BotOn", email: "bon@bot.test", isBot: true, ownerUserId: "h1" },
        { id: "bot-off", name: "BotOff", email: "boff@bot.test", isBot: true, ownerUserId: "h2" },
        { id: "bot-inactive", name: "BotIn", email: "bin@bot.test", isBot: true, ownerUserId: "h3" },
        { id: "bot-deleted", name: "BotDel", email: "bdel@bot.test", isBot: true, ownerUserId: "h1", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      sqlite.prepare("UPDATE product_plan_entitlement SET value_json = ? WHERE plan_id = ? AND entitlement_key = ?").run("10", "free", "bots.max_active");
      await db.insert(communityMachine).values([
        { id: "m-on", userId: "h1", status: "online" },
        { id: "m-off", userId: "h2", status: "offline" },
        { id: "m-on-3", userId: "h3", status: "online" },
      ]).run();
      await db.insert(communityBotBinding).values([
        { userId: "bot-on", machineId: "m-on", runtime: "claude", isActive: true },
        { userId: "bot-off", machineId: "m-off", runtime: "claude", isActive: true },
        { userId: "bot-inactive", machineId: "m-on-3", runtime: "claude", isActive: false },
        { userId: "bot-deleted", machineId: "m-on", runtime: "claude", isActive: true },
      ]).run();
      await db.insert(communityServer).values({ id: "srv-1", name: "S1", ownerId: "h1" }).run();
      await db.insert(communityServerMember).values([
        { id: "m1", serverId: "srv-1", userId: "h1", role: "owner" },
        { id: "m2", serverId: "srv-1", userId: "h2", role: "member" },
        { id: "m3", serverId: "srv-1", userId: "h3", role: "member" },
        { id: "m4", serverId: "srv-1", userId: "bot-on", role: "member" },
        { id: "m5", serverId: "srv-1", userId: "bot-off", role: "member" },
        { id: "m6", serverId: "srv-1", userId: "bot-inactive", role: "member" },
        { id: "m7", serverId: "srv-1", userId: "bot-deleted", role: "member" },
        { id: "m8", serverId: "srv-1", userId: "h-deleted", role: "member" },
      ]).run();

      await expect(getServerPresenceRoster(db, "srv-1", "outsider")).resolves.toBeNull();
      await expect(getServerPresenceRoster(db, "missing-srv", "h1")).resolves.toBeNull();

      const full = await getServerPresenceRoster(db, "srv-1", "h1", 50);
      expect(full).not.toBeNull();
      expect(full!.truncated).toBe(false);
      expect(full!.humanUserIds.sort()).toEqual(["h1", "h2", "h3"]);
      expect(full!.onlineBotUserIds).toEqual(["bot-on"]);
      expect(full!.offlineBotUserIds.sort()).toEqual(["bot-inactive", "bot-off"]);

      // Member beyond the cap is still authorized and sees truncated=true with exact cap size.
      const capped = await getServerPresenceRoster(db, "srv-1", "h3", 3);
      expect(capped).not.toBeNull();
      expect(capped!.truncated).toBe(true);
      expect(
        capped!.humanUserIds.length + capped!.onlineBotUserIds.length + capped!.offlineBotUserIds.length,
      ).toBe(3);
    } finally {
      sqlite.close();
    }
  });

  it("drives from caller_membership covering index first so non-member probes on large servers read 0 member rows", async () => {
    const logged: Array<{ sql: string; params: unknown[] }> = [];
    const { db, sqlite } = createMigratedDb({
      logQuery(sql, params) {
        logged.push({ sql, params });
      },
    });
    try {
      const now = "2026-12-13T00:00:00.000Z";
      const insertUser = sqlite.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot) VALUES (?, ?, ?, 1, ?, ?, ?, 0)",
      );
      const insertMember = sqlite.prepare(
        "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, 'srv-big', ?, 'member', ?)",
      );
      sqlite.exec("BEGIN");
      insertUser.run("outsider", "Outsider", "outsider@big.test", now, now, "0000");
      for (let i = 0; i < 2000; i++) {
        insertUser.run(`u-${i}`, `U${i}`, `u-${i}@big.test`, now, now, String(1000 + i));
      }
      sqlite.prepare(
        "INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES ('srv-big', 'Big', '0001', '', 'u-0', ?)",
      ).run(now);
      for (let i = 0; i < 2000; i++) {
        insertMember.run(`mb-${i}`, `u-${i}`, now);
      }
      sqlite.exec("COMMIT");

      logged.length = 0;
      await expect(getServerPresenceRoster(db, "srv-big", "outsider", 1000)).resolves.toBeNull();
      expect(logged).toHaveLength(1);
      const { sql, params } = logged[0]!;

      // EXPLAIN QUERY PLAN must drive from caller_membership via covering unique index
      // (server_id=? AND user_id=?) BEFORE scanning community_server_member, with no EXISTS subquery.
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...(params as never[])) as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail);
      expect(details[0]).toMatch(
        /SEARCH .*caller_membership USING COVERING INDEX uq_server_member_server_user \(server_id=\? AND user_id=\?\)/i,
      );
      expect(details.some((d) => /SCALAR SUBQUERY/i.test(d))).toBe(false);

      // Verify VDBE opcode bytecode does NOT emit a Once-guarded EXISTS inside the outer scan loop.
      const vdbe = sqlite
        .prepare(`EXPLAIN ${sql}`)
        .all(...(params as never[])) as Array<{ opcode: string }>;
      expect(vdbe.some((op) => op.opcode === "Once")).toBe(false);

      // Authorized member on the same large server still gets exact capped roster in 1 query.
      logged.length = 0;
      const memberRoster = await getServerPresenceRoster(db, "srv-big", "u-1999", 1000);
      expect(logged).toHaveLength(1);
      expect(memberRoster).not.toBeNull();
      expect(memberRoster!.truncated).toBe(true);
      expect(memberRoster!.humanUserIds).toHaveLength(1000);
    } finally {
      sqlite.close();
    }
  });

  it("resolveScopeMembers excludes soft-deleted users on private-channel non-search branch", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "creator-live", name: "Creator", email: "creator@t.test" },
        { id: "member-live", name: "Live", email: "live@t.test" },
        { id: "member-deleted", name: "Deleted", email: "del@t.test", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv-priv", name: "Priv", ownerId: "creator-live" }).run();
      await db.insert(communityServerMember).values([
        { id: "pm1", serverId: "srv-priv", userId: "creator-live", role: "owner" },
        { id: "pm2", serverId: "srv-priv", userId: "member-live", role: "member" },
        { id: "pm3", serverId: "srv-priv", userId: "member-deleted", role: "member" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "ch-priv",
        serverId: "srv-priv",
        name: "secret",
        type: "text",
        creatorId: "creator-live",
      }).run();

      mockIsChannelPrivate.mockResolvedValue(true);
      mockListChannelMemberUserIds.mockResolvedValue(["member-live", "member-deleted"]);

      const members = await resolveScopeMembers(db, "ch-priv");
      expect(members).toEqual([
        { userId: "creator-live", role: "owner", source: "explicit" },
        { userId: "member-live", role: "member", source: "explicit" },
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("resolveScopeMembers paginates private channels without truncating around soft-deleted members", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "u1", name: "U1", email: "u1@t.test" },
        { id: "u2", name: "U2", email: "u2@t.test", deletedAt: "2026-12-01T00:00:00.000Z" },
        { id: "u3", name: "U3", email: "u3@t.test" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv-page", name: "Page", ownerId: "u1" }).run();
      await db.insert(communityServerMember).values([
        { id: "sp1", serverId: "srv-page", userId: "u1", role: "owner" },
        { id: "sp2", serverId: "srv-page", userId: "u2", role: "member" },
        { id: "sp3", serverId: "srv-page", userId: "u3", role: "member" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "ch-priv-page",
        serverId: "srv-page",
        name: "priv-page",
        type: "text",
        creatorId: "u1",
      }).run();

      mockIsChannelPrivate.mockResolvedValue(true);
      mockListChannelMemberUserIds.mockResolvedValue(["u1", "u2", "u3"]);

      // API pagination requests limit = pageSize + 1 (here pageSize = 1 -> limit = 2).
      const page1WithLookahead = await resolveScopeMembers(db, "ch-priv-page", { limit: 2 });
      expect(page1WithLookahead.map((m) => m.userId)).toEqual(["u1", "u3"]);
      const page1 = page1WithLookahead.slice(0, 1);
      const hasMore1 = page1WithLookahead.length > 1;
      expect(page1.map((m) => m.userId)).toEqual(["u1"]);
      expect(hasMore1).toBe(true);

      const page2WithLookahead = await resolveScopeMembers(db, "ch-priv-page", {
        limit: 2,
        cursor: page1[0]!.userId,
      });
      expect(page2WithLookahead.map((m) => m.userId)).toEqual(["u3"]);
      expect(page2WithLookahead.length > 1).toBe(false);

      // Direct limit: 1 pagination also skips soft-deleted u2 cleanly without returning empty page.
      const exactPage1 = await resolveScopeMembers(db, "ch-priv-page", { limit: 1 });
      expect(exactPage1.map((m) => m.userId)).toEqual(["u1"]);
      const exactPage2 = await resolveScopeMembers(db, "ch-priv-page", {
        limit: 1,
        cursor: exactPage1[0]!.userId,
      });
      expect(exactPage2.map((m) => m.userId)).toEqual(["u3"]);
    } finally {
      sqlite.close();
    }
  });
});
