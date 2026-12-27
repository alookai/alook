import { communityWriteDb } from "../helpers/community-write-db";
import { createMigratedDb } from "../helpers/migrated-db";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";

vi.mock("../../src/logger", () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { resolveAndAuthorize } from "../../src/community/kernel";
import * as channelQueries from "../../src/db/queries/community/channel";
import { resolveScopeMembers } from "../../src/db/queries/community/members-resolver";

it("tracks inherited private channel access and scoped writes on the migrated schema", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    await db.insert(user).values(["owner", "viewer", "outsider"].map(id => ({
      id, name: id, email: id + "@example.test",
    }))).run();
    await db.insert(communityServer).values([
      { id: "studio", name: "Studio", ownerId: "owner" },
      { id: "elsewhere", name: "Elsewhere", ownerId: "owner" },
    ]).run();
    await db.insert(communityServerMember).values({ serverId: "studio", userId: "viewer", role: "admin" }).run();
    await db.insert(communityCategory).values({ id: "private-category", serverId: "studio", name: "Private", private: 1 }).run();
    await db.insert(communityChannel).values([
      { id: "public", name: "public", type: "text", serverId: "studio", position: 0, topic: "public topic" },
      { id: "private", name: "private", type: "text", serverId: "studio", position: 1, categoryId: "private-category", creatorId: "owner" },
      { id: "foreign", name: "foreign", type: "text", serverId: "elsewhere" },
    ]).run();
    await db.insert(communityMessage).values([
      { id: "root-1", authorId: "owner", channelId: "private", seq: 1 },
      { id: "root-2", authorId: "owner", channelId: "private", seq: 2 },
    ]).run();
    await db.insert(communityChannel).values([
      { id: "thread", type: "thread", serverId: "studio", parentChannelId: "private", parentMessageId: "root-1" },
      { id: "archived", type: "thread", serverId: "studio", parentChannelId: "private", parentMessageId: "root-2", archived: 1 },
    ]).run();

    expect((await channelQueries.listServerChannels(db, "studio")).map(row => row.id)).toEqual(["public", "private"]);
    const visible = async () => (await channelQueries.listServerChannelsForViewer(db, "studio", "viewer")).map(row => row.id);
    await expect(visible()).resolves.toEqual(["public"]);
    await expect(resolveScopeMembers(db, "public")).resolves.toEqual([
      { userId: "viewer", role: "admin", source: "admin" },
    ]);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: "thread", accountId: "outsider" })).ok).toBe(false);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: "thread", accountId: "viewer" })).ok).toBe(false);

    const membership = { channelId: "private", userId: "viewer" };
    await channelQueries.createChannelMember(db, { ...membership, relation: "notify" });
    await expect(visible()).resolves.toEqual(["public"]);
    await expect(channelQueries.createChannelMember(db, membership)).resolves.toMatchObject({ ...membership, relation: "access" });
    await expect(channelQueries.createChannelMember(db, membership)).resolves.toBeNull();
    await expect(visible()).resolves.toEqual(["public", "private"]);
    expect(await resolveAndAuthorize(db, { kind: "channel_id", channelId: "thread", accountId: "viewer" })).toMatchObject({
      ok: true,
      resolved: { channel: { id: "thread" }, parentChannel: { id: "private" }, caps: { isPrivate: true } },
    });
    expect([...(await resolveScopeMembers(db, "thread"))].sort((a, b) => a.userId.localeCompare(b.userId))).toEqual([
      { userId: "owner", role: "member", source: "explicit" },
      { userId: "viewer", role: "admin", source: "explicit" },
    ]);
    await expect(resolveScopeMembers(db, "unknown")).resolves.toEqual([]);
    await expect(channelQueries.deleteChannelMemberAndChildParticipants(db, "private", "viewer")).resolves.toMatchObject({ status: "removed", removed: { relation: "access" } });
    await expect(channelQueries.isChannelMember(db, "private", "viewer", "notify")).resolves.toBe(true);
    await expect(visible()).resolves.toEqual(["public"]);

    expect((await channelQueries.listChildChannels(db, "private", { archived: false, type: "thread" })).map(row => row.id)).toEqual(["thread"]);
    expect((await channelQueries.getDirectChildThreadsByIds(db, "private", ["public", "thread", "archived", "foreign"])).map(row => row.id)).toEqual(["thread"]);
    expect((await channelQueries.getDirectChildThreadsByIds(db, "private", ["public", "thread", "archived", "foreign"], { includeArchived: true })).map(row => row.id).sort()).toEqual(["archived", "thread"]);
    await expect(channelQueries.updateChannel(db, "private", { topic: "updated topic" })).resolves.toMatchObject({ id: "private", topic: "updated topic" });
    const rows = await channelQueries.getChannelsByIds(db, ["private", "public"]);
    expect(rows.map(row => [row.id, row.topic]).sort()).toEqual([["private", "updated topic"], ["public", "public topic"]]);
  } finally {
    sqlite.close();
  }
});

describe("deleteChannelMemberAndChildParticipants", () => {
  it("batches access removal with child notify and mark cleanup", async () => {
    const handoffStatement: any = {};
    handoffStatement.set = vi.fn(() => handoffStatement);
    handoffStatement.where = vi.fn(() => handoffStatement);
    handoffStatement.returning = vi.fn(() => handoffStatement);
    const accessStatement: any = {};
    accessStatement.where = vi.fn(() => accessStatement);
    accessStatement.returning = vi.fn(() => accessStatement);
    const notifyStatement: any = {};
    notifyStatement.where = vi.fn(() => notifyStatement);
    const marksStatement: any = {};
    marksStatement.where = vi.fn(() => marksStatement);
    marksStatement.returning = vi.fn(() => marksStatement);
    const botFollowsStatement: any = {};
    botFollowsStatement.where = vi.fn(() => botFollowsStatement);
    botFollowsStatement.returning = vi.fn(() => botFollowsStatement);
    const posterGrantsStatement: any = {};
    posterGrantsStatement.where = vi.fn(() => posterGrantsStatement);
    const threadPinsStatement: any = {};
    threadPinsStatement.where = vi.fn(() => threadPinsStatement);
    const taskEventsStatement: any = {};
    taskEventsStatement.where = vi.fn(() => taskEventsStatement);
    const selectStatement: any = {};
    selectStatement.from = vi.fn(() => selectStatement);
    selectStatement.innerJoin = vi.fn(() => selectStatement);
    selectStatement.where = vi.fn(() => selectStatement);
    const db: any = {
      update: vi.fn(() => handoffStatement),
      delete: vi
        .fn()
        .mockReturnValueOnce(accessStatement)
        .mockReturnValueOnce(notifyStatement)
        .mockReturnValueOnce(marksStatement)
        .mockReturnValueOnce(botFollowsStatement)
        .mockReturnValueOnce(posterGrantsStatement)
        .mockReturnValueOnce(threadPinsStatement)
        .mockReturnValueOnce(taskEventsStatement),
      select: vi.fn(() => selectStatement),
      batch: vi.fn().mockResolvedValue([[], [], [{ id: "cm1" }], { rowsAffected: 3 }, [], { rowsAffected: 0 }, [], { rowsAffected: 0 }, { rowsAffected: 0 }, { rowsAffected: 0 }, { rowsAffected: 0 }]),
    };

    await expect(channelQueries.deleteChannelMemberAndChildParticipants(
      db,
      "c1",
      "u2",
    )).resolves.toEqual({ status: "removed", removed: { id: "cm1" }, removedFollows: [], removedMarks: [] });

    expect(db.batch).toHaveBeenCalledWith([
      selectStatement,
      handoffStatement,
      accessStatement,
      notifyStatement,
      marksStatement,
      taskEventsStatement,
      botFollowsStatement,
      posterGrantsStatement,
      threadPinsStatement,
      handoffStatement,
      handoffStatement,
    ]);
  });

  it("cleans marks in the left private channel and its child threads, preserves marks on blocked last-human leave, and keeps marks on thread unfollow", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", email: "owner@example.test" },
        { id: "member", name: "Member", email: "member@example.test" },
        { id: "bot", name: "Bot", email: "bot@example.test", isBot: true, ownerUserId: "owner" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv", name: "Studio", ownerId: "owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm-owner", serverId: "srv", userId: "owner", role: "owner", hideMyBots: false },
        { id: "sm-member", serverId: "srv", userId: "member", role: "member" },
        { id: "sm-bot", serverId: "srv", userId: "bot", role: "member" },
      ]).run();
      await db.insert(communityCategory).values({
        id: "cat-priv",
        serverId: "srv",
        name: "Private",
        private: 1,
      }).run();
      await db.insert(communityChannel).values([
        { id: "ch-priv", serverId: "srv", categoryId: "cat-priv", name: "vault", type: "text", creatorId: "owner" },
        { id: "ch-pub", serverId: "srv", name: "general", type: "text", creatorId: "owner" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m-priv", channelId: "ch-priv", authorId: "owner", seq: 1, content: "secret" },
        { id: "m-pub", channelId: "ch-pub", authorId: "owner", seq: 1, content: "public" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "th-priv", serverId: "srv", parentChannelId: "ch-priv", parentMessageId: "m-priv", type: "thread", creatorId: "owner" },
        { id: "th-pub", serverId: "srv", parentChannelId: "ch-pub", parentMessageId: "m-pub", type: "thread", creatorId: "owner" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m-th-priv", channelId: "th-priv", authorId: "owner", seq: 1, content: "secret thread" },
        { id: "m-th-pub", channelId: "th-pub", authorId: "owner", seq: 1, content: "public thread" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm-owner-priv", channelId: "ch-priv", userId: "owner", relation: "access" },
        { id: "cm-member-priv", channelId: "ch-priv", userId: "member", relation: "access" },
        { id: "cm-bot-priv", channelId: "ch-priv", userId: "bot", relation: "access" },
        { id: "cm-member-th", channelId: "th-priv", userId: "member", relation: "notify" },
        { id: "cm-bot-th", channelId: "th-priv", userId: "bot", relation: "notify" },
        { id: "cm-owner-th-pub", channelId: "th-pub", userId: "owner", relation: "notify" },
      ]).run();
      await db.insert(communityMessageMark).values([
        { id: "mk-member-priv", userId: "member", channelId: "ch-priv", messageId: "m-priv" },
        { id: "mk-member-th-priv", userId: "member", channelId: "th-priv", messageId: "m-th-priv" },
        { id: "mk-member-pub", userId: "member", channelId: "ch-pub", messageId: "m-pub" },
        { id: "mk-owner-priv", userId: "owner", channelId: "ch-priv", messageId: "m-priv" },
        { id: "mk-owner-th-priv", userId: "owner", channelId: "th-priv", messageId: "m-th-priv" },
        { id: "mk-owner-th-pub", userId: "owner", channelId: "th-pub", messageId: "m-th-pub" },
        { id: "mk-bot-priv", userId: "bot", channelId: "ch-priv", messageId: "m-priv" },
        { id: "mk-bot-th-priv", userId: "bot", channelId: "th-priv", messageId: "m-th-priv" },
      ]).run();

      const memberRemoved = await channelQueries.deleteChannelMemberAndChildParticipants(
        db,
        "ch-priv",
        "member",
        { requireSurvivingHuman: true },
      );
      expect(memberRemoved.status).toBe("removed");

      const readMarks = () => (
        sqlite.prepare("SELECT id FROM community_message_mark ORDER BY id").all() as Array<{ id: string }>
      ).map((row) => row.id);
      expect(readMarks()).toEqual([
        "mk-bot-priv",
        "mk-bot-th-priv",
        "mk-member-pub",
        "mk-owner-priv",
        "mk-owner-th-priv",
        "mk-owner-th-pub",
      ]);

      // Owner is now the last human (only bot remains); blocked leave must preserve owner's marks.
      const blocked = await channelQueries.deleteChannelMemberAndChildParticipants(
        db,
        "ch-priv",
        "owner",
        { requireSurvivingHuman: true },
      );
      expect(blocked).toEqual({ status: "last-human" });
      expect(readMarks()).toContain("mk-owner-priv");
      expect(readMarks()).toContain("mk-owner-th-priv");

      // Bot can leave without requiring another human; its marks in the private channel and thread are deleted.
      const botRemoved = await channelQueries.deleteChannelMemberAndChildParticipants(
        db,
        "ch-priv",
        "bot",
        { requireSurvivingHuman: false },
      );
      expect(botRemoved.status).toBe("removed");
      expect(readMarks()).toEqual([
        "mk-member-pub",
        "mk-owner-priv",
        "mk-owner-th-priv",
        "mk-owner-th-pub",
      ]);

      // Unfollowing a child thread while retaining parent-channel access must keep marks intact.
      await expect(
        channelQueries.deleteThreadParticipantWithCreatorHandoff(db, "th-pub", "owner"),
      ).resolves.not.toBeNull();
      expect(readMarks()).toContain("mk-owner-th-pub");
    } finally {
      sqlite.close();
    }
  });
});

describe("canonical scoped channel visibility through real SQLite", () => {
  let fixture: ReturnType<typeof createMigratedDb>;
  const getChannelForMember = async (channelId: string, accountId: string) => {
    const res = await resolveAndAuthorize(fixture.db, { kind: "channel_id", channelId, accountId });
    return res.ok ? res.resolved.channel : null;
  };
  beforeEach(() => {
    fixture = createMigratedDb({ foreignKeys: false });
    fixture.sqlite.exec(`
      INSERT INTO user(id, email, name, discriminator) VALUES
        ('viewer', 'v@t.local', 'V', '0001'),
        ('creator', 'c@t.local', 'C', '0002'),
        ('outsider', 'o@t.local', 'O', '0003');
      INSERT INTO community_server(id, name, discriminator, owner_id, created_at) VALUES ('server', 'Srv', '0001', 'creator', 'now');
      INSERT INTO community_server_member(id, server_id, user_id, role, joined_at) VALUES
        ('viewer-member', 'server', 'viewer', 'member', 'now'),
        ('creator-member', 'server', 'creator', 'member', 'now');
      INSERT INTO community_category(id, server_id, name, private) VALUES ('private', 'server', 'Private', 1);
      INSERT INTO community_channel(id, server_id, category_id, creator_id, type, created_at) VALUES
        ('public', 'server', NULL, 'creator', 'text', 'now'),
        ('private', 'server', 'private', 'creator', 'text', 'now'),
        ('dm', NULL, NULL, NULL, 'dm', 'now');
      INSERT INTO community_channel_member(id, channel_id, user_id, relation, added_at) VALUES
        ('dm-peer', 'dm', 'creator', 'access', 'now');
      INSERT INTO community_channel(id, server_id, parent_channel_id, creator_id, type, created_at) VALUES ('child', 'server', 'private', 'outsider', 'thread', 'now');
    `);
  });
  afterEach(() => fixture.sqlite.close());
  it("admits a public server member, denies an outsider, and returns only channel columns", async () => {
    const channel = await getChannelForMember('public', 'viewer');
    expect(channel).toMatchObject({ id: 'public', serverId: 'server' });
    expect(channel).not.toHaveProperty('memberRole');
    expect(await getChannelForMember('public', 'outsider')).toBeNull();
  });
  it.each(['member', 'admin', 'owner'])("denies private content to %s without access, then admits an explicit access grant", async role => {
    fixture.sqlite.prepare('UPDATE community_server_member SET role = ? WHERE user_id = ?').run(role, 'viewer');
    for (const id of ['private', 'child']) expect(await getChannelForMember(id, 'viewer')).toBeNull();
    fixture.sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('notify','private','viewer','notify','now')");
    expect(await getChannelForMember('private', 'viewer')).toBeNull();
    fixture.sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('access','private','viewer','access','now')");
    for (const id of ['private', 'child']) expect(await getChannelForMember(id, 'viewer')).toMatchObject({ id });
  });
  it("inherits the private anchor creator and denies a child creator without anchor access", async () => {
    expect(await getChannelForMember('child', 'creator')).toMatchObject({ id: 'child' });
    fixture.sqlite.exec("INSERT INTO community_server_member(id,server_id,user_id,joined_at) VALUES ('outside-member','server','outsider','now')");
    expect(await getChannelForMember('child', 'outsider')).toBeNull();
  });
  it("requires a DM access relation rather than notification membership", async () => {
    fixture.sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('dm-notify','dm','viewer','notify','now')");
    expect(await getChannelForMember('dm', 'viewer')).toBeNull();
    fixture.sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('dm-access','dm','viewer','access','now')");
    expect(await getChannelForMember('dm', 'viewer')).toMatchObject({ id: 'dm', serverId: null });
  });
});

describe("read-only channel allowed posters through real SQLite", () => {
  it("lists, adds, removes posters, resolves isAllowedPoster on anchor + child thread, excludes poster from attention memberships, and cleans poster on private removal", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "owner", name: "Owner", email: "owner@example.test" },
        { id: "member", name: "Member", email: "member@example.test" },
        { id: "bot", name: "HelperBot", email: "bot@example.test", isBot: true, ownerUserId: "owner" },
      ]).run();
      await db.insert(communityServer).values({ id: "srv", name: "Studio", ownerId: "owner" }).run();
      await db.insert(communityServerMember).values([
        { id: "sm-owner", serverId: "srv", userId: "owner", role: "owner", hideMyBots: false },
        { id: "sm-member", serverId: "srv", userId: "member", role: "member" },
        { id: "sm-bot", serverId: "srv", userId: "bot", role: "member" },
      ]).run();
      await db.insert(communityCategory).values({
        id: "cat-priv",
        serverId: "srv",
        name: "Private",
        private: 1,
        creatorId: "owner",
      }).run();

      const ch = await channelQueries.createChannel(db, {
        serverId: "srv",
        categoryId: "cat-priv",
        name: "announcements",
        type: "text",
        postingPolicy: "admins_only",
        creatorId: "owner",
      });
      expect(ch.postingPolicy).toBe("admins_only");

      await channelQueries.createChannelMember(db, { channelId: ch.id, userId: "owner", relation: "access" });
      await channelQueries.createChannelMember(db, { channelId: ch.id, userId: "member", relation: "access" });

      const thread = await channelQueries.createChannel(db, {
        serverId: "srv",
        parentChannelId: ch.id,
        name: "release-notes",
        type: "thread",
        creatorId: "owner",
      });

      // Before grant: canWrite is false on both anchor and child thread.
      const beforeAnchor = await resolveAndAuthorize(db, { kind: "channel_id", channelId: ch.id, accountId: "member", includeCommunicationChecks: true });
      const beforeThread = await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.id, accountId: "member", includeCommunicationChecks: true });
      expect(beforeAnchor.ok && beforeAnchor.resolved.canWrite).toBe(false);
      expect(beforeThread.ok && beforeThread.resolved.canWrite).toBe(false);

      // Grant poster to member and bot.
      await channelQueries.addChannelPoster(db, { channelId: ch.id, userId: "member", addedBy: "owner" });
      await channelQueries.addChannelPoster(db, { channelId: ch.id, userId: "bot", addedBy: "owner" });
      // Idempotent re-add succeeds cleanly.
      await expect(
        channelQueries.addChannelPoster(db, { channelId: ch.id, userId: "member", addedBy: "owner" }),
      ).resolves.toBeNull();

      const posters = await channelQueries.listChannelPosters(db, ch.id, "srv");
      expect(posters.map((row) => ({ userId: row.userId, isBot: row.isBot }))).toEqual([
        { userId: "bot", isBot: true },
        { userId: "member", isBot: false },
      ]);

      // After grant: canWrite is true on both anchor and child thread.
      const afterAnchor = await resolveAndAuthorize(db, { kind: "channel_id", channelId: ch.id, accountId: "member", includeCommunicationChecks: true });
      const afterThread = await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.id, accountId: "member", includeCommunicationChecks: true });
      expect(afterAnchor.ok && afterAnchor.resolved.canWrite).toBe(true);
      expect(afterThread.ok && afterThread.resolved.canWrite).toBe(true);

      // listChannelMembershipsForUserInChannels must only return access/notify, never poster.
      const attentionMemberships = await channelQueries.listChannelMembershipsForUserInChannels(db, "member", [ch.id]);
      expect(attentionMemberships.map((row) => row.relation)).toEqual(["access"]);

      // Explicit remove revokes poster.
      const removedBot = await channelQueries.clearChannelPermissionOverride(db, {
        channelId: ch.id,
        userId: "bot",
        targetIsBot: true,
        resultingPermission: "read",
        onlyRelation: "poster",
      });
      expect(removedBot.removed).toBe(true);
      expect(
        (
          await channelQueries.clearChannelPermissionOverride(db, {
            channelId: ch.id,
            userId: "bot",
            targetIsBot: true,
            resultingPermission: "read",
            onlyRelation: "poster",
          })
        ).removed,
      ).toBe(false);

      // Removing member from private channel also cleans up their poster row.
      await expect(
        channelQueries.deleteChannelMemberAndChildParticipants(db, ch.id, "member"),
      ).resolves.toMatchObject({ status: "removed" });
      expect(await channelQueries.listChannelPosters(db, ch.id, "srv")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
