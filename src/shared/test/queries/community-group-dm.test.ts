import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import type { Database } from "../../src/db";
import { GROUP_DM_ID_RE, MAX_GROUP_DM_MEMBERS } from "../../src/constants/community";
import { CHANNEL_REF_RE, extractChannelRefsFromText } from "../../src/lib/channel-ref-syntax";
import { formatCanonicalRef, GROUP_SERVER, parseRef } from "../../src/community/cli-contract";
import { getUsersByIdsInternal } from "../../src/db/queries/user";
import {
  addGroupDmMembers,
  createGroupDM,
  findGroupDmMembersByHandles,
  generateGroupDmId,
  listGroupDmChannelIdsForUser,
  listGroupDmMembersWithMeta,
  listGroupDMs,
} from "../../src/db/queries/community/group-dm";
import { resolveAndAuthorize } from "../../src/community/kernel";
import {
  createChannel,
  deleteChannelMemberAndChildParticipants,
  filterChannelVisibleUserIds,
  getChannel,
  isChannelPrivate,
  listChannelMemberUserIds,
} from "../../src/db/queries/community/channel";
import { createMessage } from "../../src/db/queries/community/message";
import { markMessage } from "../../src/db/queries/community/mark";
import { deleteChannelWithMedia } from "../../src/db/queries/community/delete-media";
import { listEligibleUnreadGroupDms } from "../../src/db/queries/community/inbox";
import {
  listAccessVisibleAnchorScopeForUser,
  resolveUnreadNoticeChannel,
  toAgentMessages,
} from "../../src/db/queries/community/agent-inbox";
import {
  resolveChannelContentRecipientUserIds,
  resolveChannelNotificationRecipientUserIds,
} from "../../src/db/queries/community/members-resolver";

const NOW = "2026-12-02T14:00:00.000Z";

function insertUser(
  sqlite: Sqlite.Database,
  id: string,
  name: string,
  discriminator: string,
  opts: { isBot?: boolean; ownerUserId?: string | null; deletedAt?: string | null } = {},
) {
  sqlite
    .prepare(
      `INSERT INTO user (id, email, name, discriminator, "avatarVersion", "isBot", "ownerUserId", "deletedAt", "createdAt", "updatedAt")
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      `${id}@example.test`,
      name,
      discriminator,
      opts.isBot ? 1 : 0,
      opts.ownerUserId ?? null,
      opts.deletedAt ?? null,
      NOW,
      NOW,
    );
}

describe("group_dm D1 queries & ref syntax", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    const migrated = createMigratedDb();
    sqlite = migrated.sqlite;
    db = migrated.db;
    insertUser(sqlite, "u_owner", "Alice", "0001");
    insertUser(sqlite, "u_bob", "Bob", "0002");
    insertUser(sqlite, "u_carol", "Carol", "0003");
    insertUser(sqlite, "u_bot", "HelperBot", "9001", { isBot: true, ownerUserId: "u_owner" });
    insertUser(sqlite, "u_outsider", "Outsider", "0099");
  });

  afterEach(() => {
    sqlite.close();
  });

  it("generates 8-char lowercase alphanumeric IDs and parses/formats /.group/<id> refs", () => {
    for (let i = 0; i < 10; i++) {
      expect(generateGroupDmId()).toMatch(GROUP_DM_ID_RE);
    }
    expect(parseRef("/.group/k7m3p9x2")).toEqual({ server: GROUP_SERVER, channel: "k7m3p9x2" });
    expect(parseRef("/.group/k7m3p9x2#42")).toEqual({ server: GROUP_SERVER, channel: "k7m3p9x2", seq: 42 });
    expect(parseRef("/.group/k7m3p9x2/#42")).toEqual({ server: GROUP_SERVER, channel: "k7m3p9x2", threadRootSeq: 42 });
    expect(parseRef("/.group/k7m3p9x2/#42#5")).toEqual({
      server: GROUP_SERVER,
      channel: "k7m3p9x2",
      threadRootSeq: 42,
      seq: 5,
    });
    expect(formatCanonicalRef({ type: "group_dm", groupId: "k7m3p9x2" })).toBe("/.group/k7m3p9x2");
    expect(formatCanonicalRef({ type: "thread", groupId: "k7m3p9x2", rootSeq: 42 })).toBe("/.group/k7m3p9x2/#42");
    expect(extractChannelRefsFromText("check /.group/k7m3p9x2 and /.group/k7m3p9x2#42 and /.group/k7m3p9x2/#42#5")).toEqual([
      "/.group/k7m3p9x2",
      "/.group/k7m3p9x2#42",
      "/.group/k7m3p9x2/#42#5",
    ]);
    expect(new RegExp(CHANNEL_REF_RE.source, CHANNEL_REF_RE.flags).test("/.group/short")).toBe(false);
  });

  it("creates group_dm with PK collision retry, lists groups, enforces atomic 32 cap, and resolves handles/internal users", async () => {
    const first = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bob"],
      name: "周末 聚餐 🎉",
      idGenerator: () => "grp00001",
    });
    expect(first.id).toBe("grp00001");
    expect(first.type).toBe("group_dm");
    expect(first.serverId).toBeNull();
    expect(first.name).toBe("周末 聚餐 🎉");

    let attempt = 0;
    const second = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bob", "u_bot"],
      name: null,
      idGenerator: () => (attempt++ === 0 ? "grp00001" : "grp00002"),
    });
    expect(second.id).toBe("grp00002");
    expect(await getChannel(db, "grp00002")).not.toBeNull();

    const internalUsers = await getUsersByIdsInternal(db, ["u_owner", "u_bot"]);
    expect(internalUsers.find((u) => u.id === "u_bot")?.isBot).toBe(true);
    expect(internalUsers.find((u) => u.id === "u_bot")?.ownerUserId).toBe("u_owner");

    const groups = await listGroupDMs(db, "u_owner");
    expect(groups.map((g) => g.id).sort()).toEqual(["grp00001", "grp00002"]);
    expect(groups.find((g) => g.id === "grp00002")!.memberCount).toBe(3);

    const matchedHandles = await findGroupDmMembersByHandles(db, "grp00002", [
      { name: "helperbot", discriminator: "9001" },
      { name: "outsider", discriminator: "0099" },
    ]);
    expect(matchedHandles).toEqual([{ userId: "u_bot", userName: "HelperBot", discriminator: "9001" }]);

    // Fill grp00001 up to 30 members, then try adding 4 at once -> exactly 2 admitted, 2 full
    const extraIds: string[] = [];
    for (let i = 1; i <= 32; i++) {
      const uid = `u_extra_${i}`;
      insertUser(sqlite, uid, `User${i}`, String(1000 + i));
      extraIds.push(uid);
    }
    const batch1 = await addGroupDmMembers(db, {
      channelId: "grp00001",
      inviterId: "u_bob",
      userIds: ["u_bob", ...extraIds.slice(0, 28)],
    });
    expect(batch1.alreadyMemberIds).toEqual(["u_bob"]);
    expect(batch1.addedUserIds).toHaveLength(28);
    expect(batch1.memberCount).toBe(30);

    const batch2 = await addGroupDmMembers(db, {
      channelId: "grp00001",
      inviterId: "u_bob",
      userIds: extraIds.slice(28, 32),
    });
    expect(batch2.addedUserIds).toEqual(extraIds.slice(28, 30));
    expect(batch2.fullUserIds).toEqual(extraIds.slice(30, 32));
    expect(batch2.memberCount).toBe(MAX_GROUP_DM_MEMBERS);
    expect(await listChannelMemberUserIds(db, "grp00001")).toHaveLength(MAX_GROUP_DM_MEMBERS);
  });

  it("handles creator handoff to earliest active human (skipping bots/deleted), blocks last human leave, and supports hard delete", async () => {
    insertUser(sqlite, "u_deleted", "Ghost", "0008", { deletedAt: NOW });
    const group = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bot", "u_deleted", "u_bob", "u_carol"],
      name: "Core",
      idGenerator: () => "grp00003",
    });

    // Make sure added_at orders bot < deleted < bob < carol
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:01.000Z' WHERE channel_id = ? AND user_id = 'u_bot'").run(group.id);
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:02.000Z' WHERE channel_id = ? AND user_id = 'u_deleted'").run(group.id);
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:03.000Z' WHERE channel_id = ? AND user_id = 'u_bob'").run(group.id);
    sqlite.prepare("UPDATE community_channel_member SET added_at = '2026-12-02T14:00:04.000Z' WHERE channel_id = ? AND user_id = 'u_carol'").run(group.id);

    const membersMeta = await listGroupDmMembersWithMeta(db, group.id);
    expect(membersMeta.map((m) => m.userId)).not.toContain("u_deleted");

    // Creator leaves -> hands off to u_bob (earliest active human, skipping u_bot & u_deleted)
    const ownerLeave = await deleteChannelMemberAndChildParticipants(db, group.id, "u_owner", {
      requireSurvivingHuman: true,
    });
    expect(ownerLeave.status).toBe("removed");
    expect((await getChannel(db, group.id))?.creatorId).toBe("u_bob");

    // Carol leaves cleanly
    const carolLeave = await deleteChannelMemberAndChildParticipants(db, group.id, "u_carol", {
      requireSurvivingHuman: true,
    });
    expect(carolLeave.status).toBe("removed");

    // Bob is friends with u_bot, so u_bot is a visible bot and Bob is blocked as the last active human
    sqlite
      .prepare(
        `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
         VALUES ('fr-bob-ubot', 'u_bob', 'u_bot', 'accepted', ?, ?)`,
      )
      .run(NOW, NOW);
    const bobBlocked = await deleteChannelMemberAndChildParticipants(db, group.id, "u_bob", {
      requireSurvivingHuman: true,
    });
    expect(bobBlocked).toEqual({ status: "last-human" });
    expect((await getChannel(db, group.id))?.creatorId).toBe("u_bob");

    // Bot can leave itself without requiring surviving human
    const botLeave = await deleteChannelMemberAndChildParticipants(db, group.id, "u_bot", {
      requireSurvivingHuman: false,
    });
    expect(botLeave.status).toBe("removed");

    // Hard delete dissolves group + child thread + bumps read state revision
    const msg = await createMessage(db, {
      authorId: "u_bob",
      authorKind: "human",
      channelId: group.id,
      content: "hello group",
    });
    const thread = await createChannel(db, {
      serverId: null,
      parentChannelId: group.id,
      parentMessageId: msg!.id,
      name: "Side thread",
      type: "thread",
      creatorId: "u_bob",
    });
    expect(thread.parentChannelId).toBe(group.id);

    const deleted = await deleteChannelWithMedia(db, { channelId: group.id, serverId: null });
    expect(deleted.deleted).toBe(true);
    expect(await getChannel(db, group.id)).toBeNull();
  });

  it("integrates group_dm and group_dm threads with channel readability, recipients, unread counts, and agent-inbox refs", async () => {
    const group = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bob", "u_bot"],
      name: "Launch Squad",
      idGenerator: () => "grp00004",
    });

    expect(await isChannelPrivate(db, group.id)).toBe(true);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: group.id, accountId: "u_bob" })).ok).toBe(true);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: group.id, accountId: "u_outsider" })).ok).toBe(false);
    expect(await resolveAndAuthorize(db, { kind: "channel_id", channelId: group.id, accountId: "u_owner" })).toMatchObject({ ok: true, resolved: { canManage: true } });
    expect(await resolveAndAuthorize(db, { kind: "channel_id", channelId: group.id, accountId: "u_bob" })).toMatchObject({ ok: true, resolved: { canManage: false } });

    const visible = await filterChannelVisibleUserIds(db, group.id, ["u_owner", "u_bob", "u_outsider"]);
    expect([...visible].sort()).toEqual(["u_bob", "u_owner"]);

    expect((await resolveChannelContentRecipientUserIds(db, group.id)).sort()).toEqual(["u_bob", "u_bot", "u_owner"]);
    expect((await resolveChannelNotificationRecipientUserIds(db, group.id)).sort()).toEqual(["u_bob", "u_bot", "u_owner"]);

    const rootMsg = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: group.id,
      content: "hi @HelperBot#9001",
    });
    const thread = await createChannel(db, {
      serverId: null,
      parentChannelId: group.id,
      parentMessageId: rootMsg!.id,
      name: "Sub thread",
      type: "thread",
      creatorId: "u_owner",
      initialParticipants: [
        { userId: "u_owner", source: "spoke" },
        { userId: "u_bot", source: "added" },
      ],
    });
    const threadMsg = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: thread.id,
      content: "thread ping",
    });

    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.id, accountId: "u_bob" })).ok).toBe(true);
    expect((await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.id, accountId: "u_outsider" })).ok).toBe(false);
    expect(await resolveAndAuthorize(db, { kind: "channel_id", channelId: thread.id, accountId: "u_bob" })).toMatchObject({
      ok: true,
      resolved: { caps: { isPrivate: true }, canManage: false },
    });
    expect((await resolveChannelContentRecipientUserIds(db, thread.id)).sort()).toEqual(["u_bob", "u_bot", "u_owner"]);

    // Unread group DMs for Bob (default all -> sees rootMsg)
    const unreadAll = await listEligibleUnreadGroupDms(db, "u_bob");
    expect(unreadAll).toHaveLength(1);
    expect(unreadAll[0]).toMatchObject({ channelId: group.id, lastUnreadSeq: 1, unreadCount: 1 });

    // Switch Bob to mentions-only -> no mention on rootMsg -> 0 unread
    sqlite
      .prepare(
        `INSERT INTO community_notification_setting (id, user_id, channel_id, level)
         VALUES ('ns_1', 'u_bob', ?, 'mentions')`,
      )
      .run(group.id);
    const unreadMentions = await listEligibleUnreadGroupDms(db, "u_bob");
    expect(unreadMentions).toHaveLength(0);

    // Agent inbox sees group + child thread and emits /.group/<id> & /.group/<id>/#<seq>
    const botGroupIds = await listGroupDmChannelIdsForUser(db, "u_bot");
    expect(botGroupIds).toEqual([group.id]);
    const botScope = await listAccessVisibleAnchorScopeForUser(db, "u_bot");
    expect(botScope.anchorChannelIds).toContain(group.id);

    expect(await resolveUnreadNoticeChannel(db, { channelId: group.id }, "u_bot")).toBe("/.group/grp00004");
    expect(await resolveUnreadNoticeChannel(db, { channelId: thread.id }, "u_bot")).toBe("/.group/grp00004/#1");

    const hydrated = await toAgentMessages(
      db,
      [
        {
          id: rootMsg!.id,
          channelId: group.id,
          authorId: "u_owner",
          content: "hi @HelperBot#9001",
          type: "default",
          replyToId: null,
          embeds: null,
          seq: rootMsg!.seq,
          createdAt: rootMsg!.createdAt,
        },
        {
          id: threadMsg!.id,
          channelId: thread.id,
          authorId: "u_owner",
          content: "thread ping",
          type: "default",
          replyToId: null,
          embeds: null,
          seq: threadMsg!.seq,
          createdAt: threadMsg!.createdAt,
        },
      ],
      "u_bot",
    );
    expect(hydrated.map((m) => `${m.channel}${m.seq}`)).toEqual([
      "/.group/grp00004#1",
      "/.group/grp00004/#1#1",
    ]);
  });

  it("cleans group DM and child thread marks on leave/removal and preserves marks on blocked last-human leave", async () => {
    const group = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bob", "u_bot"],
      name: "Mark Cleanup Group",
      idGenerator: () => "grp00005",
    });
    const otherGroup = await createGroupDM(db, {
      creatorId: "u_owner",
      memberIds: ["u_bob", "u_bot"],
      name: "Other Group",
      idGenerator: () => "grp00006",
    });

    const rootMsg = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: group.id,
      content: "root task",
    });
    const thread = await createChannel(db, {
      serverId: null,
      parentChannelId: group.id,
      parentMessageId: rootMsg!.id,
      name: "Side thread",
      type: "thread",
      creatorId: "u_owner",
    });
    const threadMsg = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: thread.id,
      content: "thread task",
    });
    const otherMsg = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: otherGroup.id,
      content: "other group task",
    });

    for (const userId of ["u_owner", "u_bob", "u_bot"]) {
      await markMessage(db, { userId, channelId: group.id, messageId: rootMsg!.id });
      await markMessage(db, { userId, channelId: thread.id, messageId: threadMsg!.id });
      await markMessage(db, { userId, channelId: otherGroup.id, messageId: otherMsg!.id });
    }

    const readUserMarkChannels = (userId: string) =>
      (
        sqlite
          .prepare("SELECT channel_id FROM community_message_mark WHERE user_id = ? ORDER BY channel_id")
          .all(userId) as Array<{ channel_id: string }>
      ).map((row) => row.channel_id);

    // Removing u_bot cleans its marks in group + child thread only.
    const botRemoved = await deleteChannelMemberAndChildParticipants(db, group.id, "u_bot", {
      requireSurvivingHuman: false,
    });
    expect(botRemoved.status).toBe("removed");
    expect(readUserMarkChannels("u_bot")).toEqual([otherGroup.id]);
    expect(readUserMarkChannels("u_bob")).toEqual([group.id, otherGroup.id, thread.id].sort());
    expect(readUserMarkChannels("u_owner")).toEqual([group.id, otherGroup.id, thread.id].sort());

    // Owner leaves -> u_bob survives, so u_owner marks in group + thread are deleted.
    const ownerLeave = await deleteChannelMemberAndChildParticipants(db, group.id, "u_owner", {
      requireSurvivingHuman: true,
    });
    expect(ownerLeave.status).toBe("removed");
    expect(readUserMarkChannels("u_owner")).toEqual([otherGroup.id]);
    expect(readUserMarkChannels("u_bob")).toEqual([group.id, otherGroup.id, thread.id].sort());

    // u_bob is now the last human -> blocked leave must preserve u_bob's marks in group + thread.
    const bobBlocked = await deleteChannelMemberAndChildParticipants(db, group.id, "u_bob", {
      requireSurvivingHuman: true,
    });
    expect(bobBlocked).toEqual({ status: "last-human" });
    expect(readUserMarkChannels("u_bob")).toEqual([group.id, otherGroup.id, thread.id].sort());
  });
});
