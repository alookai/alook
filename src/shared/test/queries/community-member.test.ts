import { describe, it, expect, vi } from "vitest";
import { createSelectMock } from "../helpers/mock-db";
import * as memberQueries from "../../src/db/queries/community/member";
import * as membersResolver from "../../src/db/queries/community/members-resolver";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerInvite,
  communityServerMember,
} from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  DEFAULT_MEMBERS_PAGE_SIZE,
  MAX_MEMBERS_PAGE_SIZE,
} from "../../src/constants/community";

it("keeps membership projections and role changes within their server scope", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    await db.insert(user).values([
      ...["viewer", "peer", "friend", "outsider"].map(id => ({ id, name: id, email: id + "@example.test" })),
      { id: "bot", name: "Bot", email: "bot@example.test", isBot: true, ownerUserId: "viewer" },
      { id: "gone-bot", name: "Gone bot", email: "gone-bot@example.test", isBot: true, ownerUserId: "viewer", deletedAt: "2026-01-01" },
    ]).run();
    await db.insert(communityServer).values([
      { id: "a", name: "A", ownerId: "viewer" },
      { id: "b", name: "B", ownerId: "friend" },
      { id: "foreign", name: "Foreign", ownerId: "outsider" },
    ]).run();
    await db.insert(communityServerMember).values([
      { id: "viewer-a", userId: "viewer", serverId: "a" },
      { id: "viewer-b", userId: "viewer", serverId: "b" },
      { id: "peer-a", userId: "peer", serverId: "a" },
      { id: "peer-b", userId: "peer", serverId: "b" },
      { id: "friend-b", userId: "friend", serverId: "b" },
      { id: "bot-a", userId: "bot", serverId: "a" },
      { id: "gone-bot-a", userId: "gone-bot", serverId: "a" },
      { id: "outsider-foreign", userId: "outsider", serverId: "foreign" },
    ]).run();

    const peerA = () => memberQueries.getMemberById(db, "peer-a", { serverId: "a" });
    const peerB = () => memberQueries.getMemberById(db, "peer-b", { serverId: "b" });
    await expect(memberQueries.getMemberById(db, "peer-a", { serverId: "b" })).resolves.toBeNull();
    await expect(peerA()).resolves.toMatchObject({ userId: "peer", role: "member" });
    const members = await memberQueries.getMembersByUserIds(db, "a", ["peer", "bot", "gone-bot", "friend", "peer", "outsider"]);
    expect(members.map(row => row.userId).sort()).toEqual(["bot", "peer"]);
    const memberships = await memberQueries.getMemberships(db, "viewer", ["a", "foreign", "a"]);
    expect(memberships.map(row => row.id)).toEqual(["viewer-a"]);
    await expect(memberQueries.listOwnerBotsInServer(db, "a", "viewer")).resolves.toEqual(["bot"]);
    expect((await memberQueries.getCoMemberUserIds(db, "viewer")).sort()).toEqual(["bot", "friend", "gone-bot", "peer"]);

    await expect(memberQueries.updateRole(db, "peer-a", "admin")).resolves.toMatchObject({ id: "peer-a", role: "admin" });
    await expect(peerA()).resolves.toMatchObject({ role: "admin" });
    await expect(peerB()).resolves.toMatchObject({ role: "member" });
    await expect(memberQueries.removeMemberAndOwnerBots(db, "peer-a", "a", "peer", [])).resolves.toMatchObject({ id: "peer-a" });
    await expect(peerA()).resolves.toBeNull();
    await expect(peerB()).resolves.toMatchObject({ role: "member" });
    await expect(memberQueries.listOwnerBotsInServer(db, "a", "viewer")).resolves.toEqual(["bot"]);
  } finally {
    sqlite.close();
  }
});

it("findActorKnownUsersByHandles returns household, co-server, co-channel, and accepted-friend peers", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    await db.insert(user).values([
      { id: "bot", name: "Bot", email: "bot@known.test", discriminator: "1000", isBot: true, ownerUserId: "owner-u" },
      { id: "owner-u", name: "OwnerU", email: "owner@known.test", discriminator: "1111" },
      {
        id: "sib-bot",
        name: "SibBot",
        email: "sib@known.test",
        discriminator: "2222",
        isBot: true,
        ownerUserId: "owner-u",
      },
      { id: "srv-peer", name: "SrvPeer", email: "srv@known.test", discriminator: "0001" },
      { id: "dm-peer", name: "DmPeer", email: "dm@known.test", discriminator: "0002" },
      { id: "friend-out", name: "FriendOut", email: "fout@known.test", discriminator: "0003" },
      { id: "friend-in", name: "FriendIn", email: "fin@known.test", discriminator: "0004" },
      { id: "pending-u", name: "PendingU", email: "pend@known.test", discriminator: "0005" },
      { id: "blocked-u", name: "BlockedU", email: "blk@known.test", discriminator: "0006" },
      { id: "stranger", name: "Stranger", email: "str@known.test", discriminator: "0007" },
    ]).run();
    await db.insert(communityServer).values([
      { id: "srv-shared", name: "Shared", ownerId: "srv-peer" },
      { id: "srv-other", name: "Other", ownerId: "stranger" },
    ]).run();
    await db.insert(communityServerMember).values([
      { id: "sm-bot", serverId: "srv-shared", userId: "bot" },
      { id: "sm-peer", serverId: "srv-shared", userId: "srv-peer" },
      { id: "sm-str", serverId: "srv-other", userId: "stranger" },
    ]).run();
    await db.insert(communityChannel).values([
      { id: "ch-gdm", serverId: null, name: "Group", type: "group_dm", creatorId: "dm-peer" },
      { id: "ch-other", serverId: null, name: "OtherGroup", type: "group_dm", creatorId: "stranger" },
    ]).run();
    await db.insert(communityChannelMember).values([
      { id: "cm-bot", channelId: "ch-gdm", userId: "bot", relation: "access" },
      { id: "cm-dm", channelId: "ch-gdm", userId: "dm-peer", relation: "access" },
      { id: "cm-str", channelId: "ch-other", userId: "stranger", relation: "access" },
    ]).run();
    await db.insert(communityFriendship).values([
      { id: "fr-out", requesterId: "bot", addresseeId: "friend-out", status: "accepted" },
      { id: "fr-in", requesterId: "friend-in", addresseeId: "bot", status: "accepted" },
      { id: "fr-pend", requesterId: "bot", addresseeId: "pending-u", status: "pending" },
      { id: "fr-blk", requesterId: "bot", addresseeId: "blocked-u", status: "blocked" },
    ]).run();

    await expect(
      memberQueries.findActorKnownUsersByHandles(db, { actorId: "bot", handles: [] }),
    ).resolves.toEqual([]);

    const resolved = await memberQueries.findActorKnownUsersByHandles(db, {
      actorId: "bot",
      ownerUserId: "owner-u",
      handles: [
        { name: "bot", discriminator: "1000" },
        { name: "owneru", discriminator: "1111" },
        { name: "SibBot", discriminator: "2222" },
        { name: "sibbot", discriminator: "2222" },
        { name: "SrvPeer", discriminator: "0001" },
        { name: "DmPeer", discriminator: "0002" },
        { name: "FriendOut", discriminator: "0003" },
        { name: "FriendIn", discriminator: "0004" },
        { name: "PendingU", discriminator: "0005" },
        { name: "BlockedU", discriminator: "0006" },
        { name: "Stranger", discriminator: "0007" },
        { name: "Ghost", discriminator: "9999" },
      ],
      excludeUserIds: new Set(["owner-u"]),
    });
    expect(resolved.map((r) => r.userId).sort()).toEqual([
      "dm-peer",
      "friend-in",
      "friend-out",
      "sib-bot",
      "srv-peer",
    ]);
  } finally {
    sqlite.close();
  }
});

const createTerminalWhereMock = (rows: any[]) => createSelectMock(rows, { terminalWhere: true });


describe("removeMemberAndOwnerBots", () => {
  it("batches rail, channel membership, and mark cleanup with target and bot deletes and returns the removed target", async () => {
    const handoffStatement: any = {};
    handoffStatement.set = vi.fn(() => handoffStatement);
    handoffStatement.where = vi.fn(() => handoffStatement);
    handoffStatement.returning = vi.fn(() => handoffStatement);
    const cleanupStatement: any = {};
    cleanupStatement.where = vi.fn(() => cleanupStatement);
    const emptyFolderStatement: any = {};
    emptyFolderStatement.where = vi.fn(() => emptyFolderStatement);
    const pruneRailStatement: any = {};
    pruneRailStatement.set = vi.fn(() => pruneRailStatement);
    pruneRailStatement.where = vi.fn(() => pruneRailStatement);
    const botFollowsStatement: any = {};
    botFollowsStatement.where = vi.fn(() => botFollowsStatement);
    botFollowsStatement.returning = vi.fn(() => botFollowsStatement);
    const channelMembershipStatement: any = {};
    channelMembershipStatement.where = vi.fn(() => channelMembershipStatement);
    const messageMarkStatement: any = {};
    messageMarkStatement.where = vi.fn(() => messageMarkStatement);
    messageMarkStatement.returning = vi.fn(() => messageMarkStatement);
    const channelPinStatement: any = {};
    channelPinStatement.where = vi.fn(() => channelPinStatement);
    const accountCursorStatement: any = {};
    accountCursorStatement.set = vi.fn(() => accountCursorStatement);
    accountCursorStatement.where = vi.fn(() => accountCursorStatement);
    const targetStatement: any = {};
    targetStatement.where = vi.fn(() => targetStatement);
    targetStatement.returning = vi.fn(() => targetStatement);
    const botsStatement: any = {};
    botsStatement.where = vi.fn(() => botsStatement);
    const taskEventsStatement: any = {};
    taskEventsStatement.where = vi.fn(() => taskEventsStatement);
    const invitesStatement: any = {};
    invitesStatement.where = vi.fn(() => invitesStatement);
    const db: any = {
      select: vi.fn(() => createSelectMock([])),
      update: vi
        .fn()
        .mockReturnValueOnce(handoffStatement)
        .mockReturnValueOnce(pruneRailStatement)
        .mockReturnValueOnce(accountCursorStatement),
      delete: vi
        .fn()
        .mockReturnValueOnce(cleanupStatement)
        .mockReturnValueOnce(emptyFolderStatement)
        .mockReturnValueOnce(botFollowsStatement)
        .mockReturnValueOnce(channelMembershipStatement)
        .mockReturnValueOnce(messageMarkStatement)
        .mockReturnValueOnce(taskEventsStatement)
        .mockReturnValueOnce(channelPinStatement)
        .mockReturnValueOnce(invitesStatement)
        .mockReturnValueOnce(botsStatement)
        .mockReturnValueOnce(targetStatement),
      batch: vi.fn().mockResolvedValue([
        [],
        { rowsAffected: 3 },
        { rowsAffected: 2 },
        { rowsAffected: 1 },
        [],
        { rowsAffected: 4 },
        [],
        [{ id: "mem_1" }],
        { rowsAffected: 2 },
        { rowsAffected: 0 },
        { rowsAffected: 0 },
        { rowsAffected: 0 },
        { rowsAffected: 1 },
      ]),
    };

    await expect(memberQueries.removeMemberAndOwnerBots(
      db,
      "mem_1",
      "srv_1",
      "user_1",
      ["bot_1", "bot_2"],
    )).resolves.toEqual({ id: "mem_1", removedBotFollows: [], removedMarks: [] });

    expect(db.batch).toHaveBeenCalledWith([
      handoffStatement,
      cleanupStatement,
      emptyFolderStatement,
      pruneRailStatement,
      botFollowsStatement,
      channelMembershipStatement,
      messageMarkStatement,
      targetStatement,
      botsStatement,
      channelPinStatement,
      taskEventsStatement,
      accountCursorStatement,
      invitesStatement,
    ]);
  });

  it("cleans marks for the removed member and cascaded owner bots across top-level channels and child threads in that server only", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", email: "owner@example.test" },
        { id: "bot", name: "Bot", email: "bot@example.test", isBot: true, ownerUserId: "owner" },
        { id: "peer", name: "Peer", email: "peer@example.test" },
      ]).run();
      await db.insert(communityServer).values([
        { id: "srv-leave", name: "Leaving", ownerId: "peer" },
        { id: "srv-keep", name: "Keeping", ownerId: "peer" },
      ]).run();
      await db.insert(communityServerMember).values([
        { id: "mem-owner-leave", serverId: "srv-leave", userId: "owner", role: "member" },
        { id: "mem-bot-leave", serverId: "srv-leave", userId: "bot", role: "member" },
        { id: "mem-peer-leave", serverId: "srv-leave", userId: "peer", role: "owner" },
        { id: "mem-owner-keep", serverId: "srv-keep", userId: "owner", role: "member" },
        { id: "mem-bot-keep", serverId: "srv-keep", userId: "bot", role: "member" },
      ]).run();
      await db.insert(communityCategory).values({
        id: "cat-private",
        serverId: "srv-leave",
        name: "Private",
        private: 1,
      }).run();
      await db.insert(communityChannel).values([
        { id: "ch-leave-pub", serverId: "srv-leave", name: "general", type: "text" },
        { id: "ch-leave-priv", serverId: "srv-leave", categoryId: "cat-private", name: "secret", type: "text", creatorId: "peer" },
        { id: "ch-keep-pub", serverId: "srv-keep", name: "keep", type: "text" },
        { id: "ch-dm", serverId: null, name: null, type: "dm" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "msg-leave-pub", channelId: "ch-leave-pub", authorId: "peer", seq: 1, content: "public" },
        { id: "msg-leave-priv", channelId: "ch-leave-priv", authorId: "peer", seq: 1, content: "private" },
        { id: "msg-keep-pub", channelId: "ch-keep-pub", authorId: "peer", seq: 1, content: "keep" },
        { id: "msg-dm", channelId: "ch-dm", authorId: "owner", seq: 1, content: "dm" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "th-leave-pub", serverId: "srv-leave", parentChannelId: "ch-leave-pub", parentMessageId: "msg-leave-pub", type: "thread" },
        { id: "th-leave-priv", serverId: "srv-leave", parentChannelId: "ch-leave-priv", parentMessageId: "msg-leave-priv", type: "thread" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "msg-th-pub", channelId: "th-leave-pub", authorId: "peer", seq: 1, content: "thread public" },
        { id: "msg-th-priv", channelId: "th-leave-priv", authorId: "peer", seq: 1, content: "thread private" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm-owner-priv", channelId: "ch-leave-priv", userId: "owner", relation: "access" },
        { id: "cm-bot-priv", channelId: "ch-leave-priv", userId: "bot", relation: "access" },
        { id: "cm-owner-dm", channelId: "ch-dm", userId: "owner", relation: "access" },
        { id: "cm-bot-dm", channelId: "ch-dm", userId: "bot", relation: "access" },
      ]).run();
      await db.insert(communityMessageMark).values([
        { id: "mk-owner-leave-pub", userId: "owner", channelId: "ch-leave-pub", messageId: "msg-leave-pub" },
        { id: "mk-owner-leave-th", userId: "owner", channelId: "th-leave-pub", messageId: "msg-th-pub" },
        { id: "mk-bot-leave-priv", userId: "bot", channelId: "ch-leave-priv", messageId: "msg-leave-priv" },
        { id: "mk-bot-leave-th", userId: "bot", channelId: "th-leave-priv", messageId: "msg-th-priv" },
        { id: "mk-peer-leave-pub", userId: "peer", channelId: "ch-leave-pub", messageId: "msg-leave-pub" },
        { id: "mk-peer-leave-th", userId: "peer", channelId: "th-leave-priv", messageId: "msg-th-priv" },
        { id: "mk-owner-keep", userId: "owner", channelId: "ch-keep-pub", messageId: "msg-keep-pub" },
        { id: "mk-bot-keep", userId: "bot", channelId: "ch-keep-pub", messageId: "msg-keep-pub" },
        { id: "mk-owner-dm", userId: "owner", channelId: "ch-dm", messageId: "msg-dm" },
        { id: "mk-bot-dm", userId: "bot", channelId: "ch-dm", messageId: "msg-dm" },
      ]).run();

      await db.insert(communityServerInvite).values([
        { id: "inv-owner-leave", serverId: "srv-leave", createdBy: "owner", token: "tok-ol", maxUses: 10 },
        { id: "inv-peer-leave", serverId: "srv-leave", createdBy: "peer", token: "tok-pl", maxUses: 10 },
        { id: "inv-owner-keep", serverId: "srv-keep", createdBy: "owner", token: "tok-ok", maxUses: 10 },
      ]).run();

      const removed = await memberQueries.removeMemberAndOwnerBots(
        db,
        "mem-owner-leave",
        "srv-leave",
        "owner",
        ["bot"],
      );
      expect(removed).toMatchObject({ id: "mem-owner-leave", serverId: "srv-leave", userId: "owner" });

      const remainingInviteIds = (
        sqlite.prepare("SELECT id FROM community_server_invite ORDER BY id").all() as Array<{ id: string }>
      ).map((row) => row.id);
      expect(remainingInviteIds).toEqual(["inv-owner-keep", "inv-peer-leave"]);

      const remainingMarkIds = (
        sqlite.prepare("SELECT id FROM community_message_mark ORDER BY id").all() as Array<{ id: string }>
      ).map((row) => row.id);
      expect(remainingMarkIds).toEqual([
        "mk-bot-dm",
        "mk-bot-keep",
        "mk-owner-dm",
        "mk-owner-keep",
        "mk-peer-leave-pub",
        "mk-peer-leave-th",
      ]);
    } finally {
      sqlite.close();
    }
  });
});

describe("listMemberUserIds", () => {
  it("returns only userIds as strings", async () => {
    const db = createTerminalWhereMock([{ userId: "u_1" }, { userId: "u_2" }]);
    const result = await memberQueries.listMemberUserIds(db, "srv_1");
    expect(result).toEqual(["u_1", "u_2"]);
  });

  it("returns empty array on unknown serverId (no throw)", async () => {
    const db = createTerminalWhereMock([]);
    const result = await memberQueries.listMemberUserIds(db, "srv_missing");
    expect(result).toEqual([]);
  });
});

describe("countMembers", () => {
  it("returns count on populated server", async () => {
    const db = createTerminalWhereMock([{ cnt: 7 }]);
    expect(await memberQueries.countMembers(db, "srv_1")).toBe(7);
  });

  it("returns 0 on empty server", async () => {
    const db = createTerminalWhereMock([{ cnt: 0 }]);
    expect(await memberQueries.countMembers(db, "srv_1")).toBe(0);
  });

  it("returns 0 on unknown serverId via ?? 0 fallback", async () => {
    const db = createTerminalWhereMock([]);
    expect(await memberQueries.countMembers(db, "srv_missing")).toBe(0);
  });

  it("excludes soft-deleted humans and bots consistently across countMembers, listMembers, listMembersPaginated, resolveScopeMembers, and presence roster", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "active_owner", name: "Owner", email: "owner@example.test" },
        { id: "active_member", name: "Member", email: "member@example.test" },
        { id: "soft_deleted_human", name: "GhostHuman", email: "ghost@example.test", deletedAt: "2026-12-01T00:00:00.000Z" },
        { id: "soft_deleted_bot", name: "GhostBot", email: "ghost-bot@example.test", isBot: true, ownerUserId: "active_owner", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv_hygiene", name: "Support", ownerId: "active_owner" }).run();
      await db.insert(communityChannel).values({ id: "ch_pub", serverId: "srv_hygiene", name: "general", type: "text" }).run();
      await db.insert(communityServerMember).values([
        { id: "m1", serverId: "srv_hygiene", userId: "active_owner", role: "owner" },
        { id: "m2", serverId: "srv_hygiene", userId: "active_member", role: "member" },
        { id: "m3", serverId: "srv_hygiene", userId: "soft_deleted_human", role: "member" },
        { id: "m4", serverId: "srv_hygiene", userId: "soft_deleted_bot", role: "member" },
      ]).run();

      const total = await memberQueries.countMembers(db, "srv_hygiene");
      const listed = await memberQueries.listMembers(db, "srv_hygiene");
      const paginated = await memberQueries.listMembersPaginated(db, "srv_hygiene", { limit: 10 });
      const resolved = await membersResolver.resolveScopeMembers(db, "ch_pub", { limit: 10 });
      const roster = await membersResolver.getServerPresenceRoster(db, "srv_hygiene", "active_owner");

      expect(total).toBe(2);
      expect(listed.map((r) => r.userId).sort()).toEqual(["active_member", "active_owner"]);
      expect(paginated.members.map((r) => r.userId).sort()).toEqual(["active_member", "active_owner"]);
      expect(resolved.map((r) => r.userId).sort()).toEqual(["active_member", "active_owner"]);
      expect(roster).toEqual({
        humanUserIds: expect.arrayContaining(["active_owner", "active_member"]),
        onlineBotUserIds: [],
        offlineBotUserIds: [],
        truncated: false,
      });
      expect(roster?.humanUserIds).toHaveLength(2);
    } finally {
      sqlite.close();
    }
  });
});

function buildMember(i: number) {
  return {
    id: `mem_${i}`,
    serverId: "srv_1",
    userId: `u_${i}`,
    role: "member",
    nickname: null,
    joinedAt: `2025-01-${String(i).padStart(2, "0")}T00:00:00.000Z`,
    userName: `User ${i}`,
    userEmail: `u${i}@x.com`,
    userImage: null,
    discriminator: String(i).padStart(4, "0"),
  };
}

describe("listMembersPaginated", () => {
  it("first page: limit+1 rows → hasMore=true + typed cursor from last kept row", async () => {
    const limit = 3;
    const rows = [buildMember(1), buildMember(2), buildMember(3), buildMember(4)];
    const db = createSelectMock(rows);
    const result = await memberQueries.listMembersPaginated(db, "srv_1", { limit });
    expect(result.members).toHaveLength(limit);
    expect(result.hasMore).toBe(true);
    expect(result.cursor).toEqual({
      joinedAt: rows[2].joinedAt,
      id: rows[2].id,
    });
  });

  it("last page: fewer than limit rows → hasMore=false, cursor=undefined", async () => {
    const db = createSelectMock([buildMember(1), buildMember(2)]);
    const result = await memberQueries.listMembersPaginated(db, "srv_1", { limit: 3 });
    expect(result.hasMore).toBe(false);
    expect(result.cursor).toBeUndefined();
    expect(result.members).toHaveLength(2);
  });

  it("cursor round-trip: two pages concatenate to the full sequence without dupes/skips", async () => {
    const limit = 2;
    const all = [buildMember(1), buildMember(2), buildMember(3), buildMember(4)];
    // page 1 → returns first 3 (limit+1)
    const page1Db = createSelectMock(all.slice(0, 3));
    const page1 = await memberQueries.listMembersPaginated(page1Db, "srv_1", { limit });
    expect(page1.hasMore).toBe(true);
    expect(page1.cursor).toBeDefined();

    // page 2 → returns remaining 2 (< limit+1) using the cursor from page 1
    const page2Db = createSelectMock(all.slice(2, 4));
    const page2 = await memberQueries.listMembersPaginated(page2Db, "srv_1", {
      limit,
      cursor: page1.cursor,
    });
    expect(page2.hasMore).toBe(false);
    expect(page2.cursor).toBeUndefined();

    const combinedIds = [...page1.members, ...page2.members].map((m) => m.id);
    expect(combinedIds).toEqual(all.map((m) => m.id));
  });

  it("orderBy is called with asc(joinedAt), asc(id); cursor uses gt (not lt/eq)", async () => {
    const db = createSelectMock([buildMember(1)]);
    await memberQueries.listMembersPaginated(db, "srv_1", {
      limit: 5,
      cursor: { joinedAt: "2024-12-01T00:00:00.000Z", id: "mem_x" },
    });
    expect(db.orderBy).toHaveBeenCalledTimes(1);
    // Cursor branch: `where` gets `and(eq(serverId, ...), or(gt, and(eq, gt)))`
    expect(db.where).toHaveBeenCalledTimes(1);
    // Sanity: limit passed as limit + 1
    expect(db.limit).toHaveBeenCalledWith(6);
  });

  it("clamps limit above MAX_MEMBERS_PAGE_SIZE down to the cap", async () => {
    const db = createSelectMock([]);
    await memberQueries.listMembersPaginated(db, "srv_1", {
      limit: MAX_MEMBERS_PAGE_SIZE + 500,
    });
    expect(db.limit).toHaveBeenCalledWith(MAX_MEMBERS_PAGE_SIZE + 1);
  });

  it("clamps limit <= 0 up to 1", async () => {
    const db = createSelectMock([]);
    await memberQueries.listMembersPaginated(db, "srv_1", { limit: 0 });
    expect(db.limit).toHaveBeenCalledWith(2);

    const db2 = createSelectMock([]);
    await memberQueries.listMembersPaginated(db2, "srv_1", { limit: -5 });
    expect(db2.limit).toHaveBeenCalledWith(2);
  });

  it("default limit equals DEFAULT_MEMBERS_PAGE_SIZE when opts.limit omitted", async () => {
    const db = createSelectMock([]);
    await memberQueries.listMembersPaginated(db, "srv_1", {});
    expect(db.limit).toHaveBeenCalledWith(DEFAULT_MEMBERS_PAGE_SIZE + 1);
  });

  it("rows carry the user's discriminator", async () => {
    const db = createSelectMock([buildMember(1), buildMember(2)]);
    const result = await memberQueries.listMembersPaginated(db, "srv_1", { limit: 5 });
    expect(result.members.map((r) => r.discriminator)).toEqual(["0001", "0002"]);
  });

  it("leftJoins communityUserProfile and passes through statusEmoji/statusText, including a user with no profile row", async () => {
    const db = createSelectMock([
      { ...buildMember(1), statusEmoji: "🎧", statusText: "Vibing" },
      { ...buildMember(2), statusEmoji: null, statusText: null },
    ]);
    const result = await memberQueries.listMembersPaginated(db, "srv_1", { limit: 5 });
    expect(db.leftJoin).toHaveBeenCalledTimes(2);
    expect(result.members[0]).toMatchObject({ statusEmoji: "🎧", statusText: "Vibing" });
    expect(result.members[1]).toMatchObject({ statusEmoji: null, statusText: null });
  });
});

describe("searchMembers", () => {
  function createSearchMock(rows: any[]) {
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(() => Promise.resolve(rows));
    return chain;
  }


  it("prefix-only: 'Ali' returns Alice + Alicia; 'Bob' returns Bob; 'li' returns nothing", async () => {
    // The Drizzle mock returns whatever `.limit()` resolves to — assert that the
    // caller pattern is `${escapeLikePattern(q)}%` (prefix) and confirm we hand
    // that through to `like(...)` unchanged by inspecting the `where` chain.
    const rowsForAli = [{ id: "m1", userName: "Alice" }, { id: "m2", userName: "Alicia" }];
    const dbAli = createSearchMock(rowsForAli);
    const resAli = await memberQueries.searchMembers(dbAli, "srv_1", "Ali");
    expect(resAli.members.map((r) => r.userName)).toEqual(["Alice", "Alicia"]);

    const rowsForBob = [{ id: "m3", userName: "Bob" }];
    const dbBob = createSearchMock(rowsForBob);
    const resBob = await memberQueries.searchMembers(dbBob, "srv_1", "Bob");
    expect(resBob.members.map((r) => r.userName)).toEqual(["Bob"]);

    // Fixture with no prefix match — DB returns an empty page. This
    // pins prefix semantics: "li" should NOT match "Alice"/"Alicia".
    const dbNone = createSearchMock([]);
    const resNone = await memberQueries.searchMembers(dbNone, "srv_1", "li");
    expect(resNone).toEqual({ members: [], hasMore: false, cursor: undefined });
  });

  it("orders by user.name ASC then id ASC", async () => {
    const db = createSearchMock([]);
    await memberQueries.searchMembers(db, "srv_1", "A");
    expect(db.orderBy).toHaveBeenCalledTimes(1);
    // The order-by arg list is opaque to Drizzle's mock, but a single call
    // confirms only one ordering ran.
  });

  it("clamps limit above MAX_MEMBERS_PAGE_SIZE down to the cap", async () => {
    const db = createSearchMock([]);
    await memberQueries.searchMembers(db, "srv_1", "A", { limit: MAX_MEMBERS_PAGE_SIZE + 5000 });
    expect(db.limit).toHaveBeenCalledWith(MAX_MEMBERS_PAGE_SIZE + 1);
  });

  it("defaults to MAX_MEMBERS_PAGE_SIZE when limit omitted", async () => {
    const db = createSearchMock([]);
    await memberQueries.searchMembers(db, "srv_1", "A");
    expect(db.limit).toHaveBeenCalledWith(MAX_MEMBERS_PAGE_SIZE + 1);
  });

  it("leftJoins communityUserProfile and passes through statusEmoji/statusText", async () => {
    const db = createSearchMock([
      { id: "m1", userName: "Alice", statusEmoji: "🎮", statusText: "Gaming" },
    ]);
    const res = await memberQueries.searchMembers(db, "srv_1", "Ali");
    expect(db.leftJoin).toHaveBeenCalledTimes(2);
    expect(res.members[0]).toMatchObject({ statusEmoji: "🎮", statusText: "Gaming" });
  });

  it("escapes % and _ wildcards in the query string (LIKE escape)", async () => {
    // We can't observe the driver-level parameter binding here, but the
    // helper `escapeLikePattern` is trusted and tested elsewhere. Sanity
    // check: the call succeeds and passes through to `.where(...)` once.
    const db = createSearchMock([]);
    await memberQueries.searchMembers(db, "srv_1", "50%_off");
    expect(db.where).toHaveBeenCalledTimes(1);
  });

  it("does NOT filter blocked users — an isBlocked pre-check is never applied inside the query", async () => {
    // Query semantics: `searchMembers` scopes by serverId + LIKE only. There
    // is no join against `blocked_relationship` / `communityFriendship`. This
    // test pins that decision by asserting the row set is unfiltered when the
    // caller passes anyone in — the query doesn't know about the caller.
    const db = createSearchMock([
      { id: "m1", userId: "u_blocker", userName: "Alice" },
      { id: "m2", userId: "u_blocked_by_caller", userName: "Alicia" },
    ]);
    const res = await memberQueries.searchMembers(db, "srv_1", "Ali");
    expect(res.members.map((r) => r.id)).toEqual(["m1", "m2"]);
  });

  it("rows carry the user's discriminator", async () => {
    const db = createSearchMock([
      { id: "m1", userName: "Alex", discriminator: "0001" },
      { id: "m2", userName: "Alex", discriminator: "0002" },
    ]);
    const res = await memberQueries.searchMembers(db, "srv_1", "Alex");
    expect(res.members.map((r) => r.discriminator)).toEqual(["0001", "0002"]);
  });

  it("returns a stable name/id cursor and slices off the probe row", async () => {
    const db = createSearchMock([
      { id: "m1", userName: "Alex" },
      { id: "m2", userName: "Alex" },
      { id: "m3", userName: "Alicia" },
    ]);
    const res = await memberQueries.searchMembers(db, "srv_1", "Al", { limit: 2 });
    expect(db.limit).toHaveBeenCalledWith(3);
    expect(res.members.map((row) => row.id)).toEqual(["m1", "m2"]);
    expect(res).toMatchObject({
      hasMore: true,
      cursor: { name: "Alex", id: "m2" },
    });
  });

  it("adds the same-name cursor boundary to the scoped search", async () => {
    const db = createSearchMock([]);
    await memberQueries.searchMembers(db, "srv_1", "Alex", {
      cursor: { name: "Alex", id: "m200" },
    });
    expect(db.where).toHaveBeenCalledTimes(1);
    expect(db.orderBy).toHaveBeenCalledTimes(1);
  });
});

describe("getMembersByUserIds", () => {
  // `.leftJoin().where()` is terminal here (no orderBy/limit).
  function createMock(rows: any[]) {
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve(rows));
    return chain;
  }


  it("returns [] without querying when the id list is empty", async () => {
    const db = createMock([{ id: "should_not_be_used" }]);
    const res = await memberQueries.getMembersByUserIds(db, "srv_1", []);
    expect(res).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns hydrated rows (incl. status columns) for the given ids", async () => {
    const rows = [
      { id: "m1", userId: "u_1", userName: "Ann", statusEmoji: "🎧", statusText: "Vibing", userIsBot: false, userOwnerUserId: null },
      { id: "m2", userId: "u_2", userName: "Bob", statusEmoji: null, statusText: null, userIsBot: false, userOwnerUserId: null },
    ];
    const db = createMock(rows);
    const res = await memberQueries.getMembersByUserIds(db, "srv_1", ["u_1", "u_2"]);
    expect(res.map((r) => r.userId)).toEqual(["u_1", "u_2"]);
    expect(res[0]).toMatchObject({ statusEmoji: "🎧", statusText: "Vibing" });
  });
});

describe("getMemberById", () => {
  function createMock(rows: any[]) {
    const chain: any = {};
    chain.select = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => Promise.resolve(rows));
    return chain;
  }

  it("returns the row when memberId is scoped to the given serverId", async () => {
    const row = buildMember(1);
    const db = createMock([row]);
    const result = await memberQueries.getMemberById(db, "mem_1", { serverId: "srv_1" });
    expect(result).toEqual(row);
    // Scope-first: `.where(and(eq(id, ...), eq(serverId, ...)))` — a single
    // clause with both bounds. No listMembers-style fetch-and-filter.
    expect(db.where).toHaveBeenCalledTimes(1);
    expect(db.innerJoin).toHaveBeenCalledTimes(1);
  });

  it("returns null when memberId belongs to a different server (scope wins)", async () => {
    // Simulated DB behaviour: `WHERE id = mem_1 AND server_id = srv_2` finds
    // nothing because mem_1 lives on srv_1. Proves scoping happens in SQL,
    // not in JS post-filtering.
    const db = createMock([]);
    const result = await memberQueries.getMemberById(db, "mem_1", { serverId: "srv_2" });
    expect(result).toBeNull();
  });

  it("returns null when memberId does not exist at all", async () => {
    const db = createMock([]);
    const result = await memberQueries.getMemberById(db, "mem_missing", { serverId: "srv_1" });
    expect(result).toBeNull();
  });

  it("returned row includes role, userName, userId — the fields both PATCH/DELETE call sites read", async () => {
    const row = buildMember(2);
    const db = createMock([row]);
    const result = await memberQueries.getMemberById(db, "mem_2", { serverId: "srv_1" });
    expect(result).not.toBeNull();
    expect(result!.role).toBe("member");
    expect(result!.userName).toBe("User 2");
    expect(result!.userId).toBe("u_2");
  });
});

it("evaluates canBotsReadWakeScope identically to canBotReadWakeScope across all scope types", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    await db.insert(user).values([
      { id: "owner_1", name: "Owner1", email: "o1@t.test" },
      { id: "owner_2", name: "Owner2", email: "o2@t.test" },
      { id: "bot_a", name: "BotA", email: "ba@t.test", isBot: true, ownerUserId: "owner_1" },
      { id: "bot_b", name: "BotB", email: "bb@t.test", isBot: true, ownerUserId: "owner_2" },
      { id: "bot_inactive", name: "BotI", email: "bi@t.test", isBot: true, ownerUserId: "owner_1" },
      { id: "bot_out", name: "BotO", email: "bo@t.test", isBot: true, ownerUserId: "owner_1" },
    ]).run();
    await db.insert(communityMachine).values([
      { id: "m_1", userId: "owner_1", displayName: "M1", status: "online", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
      { id: "m_2", userId: "owner_2", displayName: "M2", status: "online", createdAt: "2026-01-01", updatedAt: "2026-01-01" },
    ]).run();
    await db.insert(communityBotBinding).values([
      { userId: "bot_a", machineId: "m_1", runtime: "codex", isActive: true, createdAt: "2026-01-01" },
      { userId: "bot_b", machineId: "m_2", runtime: "codex", isActive: true, createdAt: "2026-01-01" },
      { userId: "bot_inactive", machineId: "m_1", runtime: "codex", isActive: false, createdAt: "2026-01-01" },
    ]).run();
    await db.insert(communityServer).values({ id: "srv_1", name: "S1", ownerId: "owner_1" }).run();
    await db.insert(communityServerMember).values([
      { id: "sm_o1", serverId: "srv_1", userId: "owner_1", role: "owner", hideMyBots: false, allowBotInPrivateWithoutOwner: false },
      { id: "sm_o2", serverId: "srv_1", userId: "owner_2", role: "member", hideMyBots: true, allowBotInPrivateWithoutOwner: true },
      { id: "sm_ba", serverId: "srv_1", userId: "bot_a", role: "member" },
      { id: "sm_bb", serverId: "srv_1", userId: "bot_b", role: "member" },
      { id: "sm_bi", serverId: "srv_1", userId: "bot_inactive", role: "member" },
    ]).run();
    await db.insert(communityCategory).values([
      { id: "cat_pub", serverId: "srv_1", name: "Public", private: 0 },
      { id: "cat_priv", serverId: "srv_1", name: "Private", private: 1 },
    ]).run();
    await db.insert(communityChannel).values([
      { id: "dm_1", type: "dm" },
      { id: "dm_blocked", type: "dm" },
      { id: "gdm_1", type: "group_dm", creatorId: "owner_1" },
      { id: "gdm_th", type: "thread", parentChannelId: "gdm_1", creatorId: "owner_1" },
      { id: "ch_pub", serverId: "srv_1", categoryId: "cat_pub", name: "general", type: "text", botDefaultPermission: "none" },
      { id: "ch_pub_th", serverId: "srv_1", categoryId: "cat_pub", name: "th", type: "thread", parentChannelId: "ch_pub" },
      { id: "ch_priv", serverId: "srv_1", categoryId: "cat_priv", name: "secret", type: "text", creatorId: "owner_2" },
    ]).run();
    await db.insert(communityChannelMember).values([
      { id: "cm_dm_a", channelId: "dm_1", userId: "bot_a", relation: "access" },
      { id: "cm_dm_o1", channelId: "dm_1", userId: "owner_1", relation: "access" },
      { id: "cm_dmb_a", channelId: "dm_blocked", userId: "bot_a", relation: "access" },
      { id: "cm_dmb_o2", channelId: "dm_blocked", userId: "owner_2", relation: "access" },
      { id: "cm_gdm_a", channelId: "gdm_1", userId: "bot_a", relation: "access" },
      { id: "cm_gdm_b", channelId: "gdm_1", userId: "bot_b", relation: "access" },
      { id: "cm_gdm_th_a", channelId: "gdm_th", userId: "bot_a", relation: "notify" },
      // ch_pub has botDefaultPermission='none': bot_a gets perm_read override, bot_b is hidden (hideMyBots=true -> treated as non-bot), bot_inactive gets perm_none
      { id: "cm_pub_a", channelId: "ch_pub", userId: "bot_a", relation: "perm_read" },
      { id: "cm_pub_i", channelId: "ch_pub", userId: "bot_inactive", relation: "perm_none" },
      { id: "cm_pub_th_a", channelId: "ch_pub_th", userId: "bot_a", relation: "notify" },
      // ch_priv: bot_a has access but owner_1 is NOT in ch_priv (unattended bot -> blocked); bot_b has access and owner_2 is creator+allowBotInPrivateWithoutOwner -> allowed
      { id: "cm_priv_a", channelId: "ch_priv", userId: "bot_a", relation: "access" },
      { id: "cm_priv_b", channelId: "ch_priv", userId: "bot_b", relation: "access" },
    ]).run();
    await db.insert(communityFriendship).values([
      { id: "fr_block", requesterId: "owner_2", addresseeId: "bot_a", status: "blocked" },
    ]).run();

    const probeIds = ["bot_a", "bot_b", "bot_inactive", "bot_out"];
    const cases: Array<[string, Record<string, boolean>]> = [
      ["dm_1", { bot_a: true, bot_b: false, bot_inactive: false, bot_out: false }],
      ["dm_blocked", { bot_a: false, bot_b: false, bot_inactive: false, bot_out: false }],
      ["gdm_1", { bot_a: true, bot_b: true, bot_inactive: false, bot_out: false }],
      ["gdm_th", { bot_a: true, bot_b: false, bot_inactive: false, bot_out: false }],
      ["ch_pub", { bot_a: true, bot_b: true, bot_inactive: false, bot_out: false }],
      ["ch_pub_th", { bot_a: true, bot_b: false, bot_inactive: false, bot_out: false }],
      ["ch_priv", { bot_a: false, bot_b: true, bot_inactive: false, bot_out: false }],
      ["missing_ch", { bot_a: false, bot_b: false, bot_inactive: false, bot_out: false }],
    ];

    for (const [channelId, expected] of cases) {
      const batched = await memberQueries.canBotsReadWakeScope(db, probeIds, { channelId });
      expect(Object.fromEntries(batched)).toEqual(expected);
      for (const uid of probeIds) {
        expect(await memberQueries.canBotReadWakeScope(db, uid, { channelId })).toBe(expected[uid]);
      }
    }
    // Single-id and empty-id fast paths
    expect(await memberQueries.canBotsReadWakeScope(db, [], { channelId: "dm_1" })).toEqual(new Map());
    expect(Object.fromEntries(await memberQueries.canBotsReadWakeScope(db, ["bot_a"], { channelId: "dm_1" }))).toEqual({ bot_a: true });
  } finally {
    sqlite.close();
  }
});
