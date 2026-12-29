import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FORUM_ARCHIVE_TAG } from "../../src/constants/community";
import type { Database } from "../../src/db";
import {
  accountChannelCursor,
  communityAttachment,
  communityChannelPin,
  communityMessageAttachment,
  communityMessageTag,
  communityPin,
  communityQuestionTodo,
  communityReaction,
  communityReadStateRevision,
  communityUserProfile,
} from "../../src/db/community-schema";
import {
  batchEnrichEntryMessages,
  batchReadArchivedForumPostOpenerAndTags,
  batchReadEntryCore,
} from "../../src/db/queries/community/batch-entry-reads";
import {
  batchReadForumEntryCore,
  batchReadForumThreadIncludes,
} from "../../src/db/queries/community/batch-forum-reads";
import { batchReadResourceBundle } from "../../src/db/queries/community/batch-reads";
import {
  batchResolveRefContainersAndTopLevelChannels,
  batchResolveThreadChannelsByRootSeqs,
} from "../../src/db/queries/community/batch-ref-reads";
import {
  batchListSidebarThreadsForParents,
  batchReadSidebarHydration,
  listServerChannelsForServerMember,
} from "../../src/db/queries/community/batch-sidebar-reads";
import {
  discoverAgentInboxPull,
  toAgentMessages,
} from "../../src/db/queries/community/agent-inbox";
import {
  listServerChannelsForViewer,
} from "../../src/db/queries/community/channel";
import { listEligibleUnreadChannels } from "../../src/db/queries/community/inbox";
import {
  buildMessagesWithAuthorProfilesByIdsInChannelsQuery,
  extractAuthorProfileRows,
  listMessagesAround,
} from "../../src/db/queries/community/message";
import {
  hiddenBotIdsFromServerProfileRows,
  parseResourceProfileRows,
} from "../../src/db/queries/community/user-profile";
import { listPinnedMessageIds } from "../../src/db/queries/community/pin";
import { setChannelLevel } from "../../src/db/queries/community/notification-setting";
import {
  listPinnedSidebarThreadsInServer,
  listPinnedThreadsInParent,
} from "../../src/db/queries/community/thread-pin";
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedMessages,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures";
import { createMigratedDb } from "../helpers/migrated-db";

describe("Community D1 batching queries (real migrated SQLite)", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
  });

  afterEach(() => {
    sqlite.close();
  });

  it("listServerChannelsForServerMember enforces membership, empty-server [], private categories, and strict perm_none precedence", async () => {
    await seedUsers(db, [
      { id: "owner", name: "Owner" },
      { id: "member", name: "Member" },
      { id: "outsider", name: "Outsider" },
      { id: "bot-u", name: "Bot", isBot: true, ownerUserId: "owner" },
    ]);
    await seedServers(db, [
      { id: "srv-1", ownerId: "owner" },
      { id: "srv-empty", ownerId: "owner" },
    ]);
    await seedServerMembers(db, [
      { id: "sm-1", serverId: "srv-1", userId: "owner", role: "owner", hideMyBots: false },
      { id: "sm-2", serverId: "srv-1", userId: "member", role: "member" },
      { id: "sm-3", serverId: "srv-1", userId: "bot-u", role: "member", hideMyBots: false },
      { id: "sm-4", serverId: "srv-empty", userId: "owner", role: "owner" },
    ]);
    await seedCategories(db, [
      { id: "cat-priv", serverId: "srv-1", name: "Secret", private: 1, creatorId: "owner" },
    ]);
    await seedChannels(db, [
      { id: "ch-pub", serverId: "srv-1", name: "general", type: "text", position: 0 },
      { id: "ch-priv-denied", serverId: "srv-1", categoryId: "cat-priv", name: "hidden", type: "text", position: 1, creatorId: "owner" },
      { id: "ch-priv-ok", serverId: "srv-1", categoryId: "cat-priv", name: "vip", type: "text", position: 2, creatorId: "owner" },
      { id: "ch-perm-none", serverId: "srv-1", name: "blocked", type: "text", position: 3 },
      { id: "ch-bot-none", serverId: "srv-1", name: "humans", type: "text", position: 4, botDefaultPermission: "none" },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-1", channelId: "ch-priv-ok", userId: "member", relation: "access" },
      // Deliberately insert both `poster` and `perm_none` to prove `perm_none` always wins.
      { id: "cm-2", channelId: "ch-perm-none", userId: "member", relation: "poster" },
      { id: "cm-3", channelId: "ch-perm-none", userId: "member", relation: "perm_none" },
      { id: "cm-4", channelId: "ch-perm-none", userId: "owner", relation: "perm_none" },
    ]);

    // Non-member -> null (403)
    expect(await listServerChannelsForServerMember(db, "srv-1", "outsider")).toBeNull();
    // Member of empty server -> [] (NOT null/403!)
    expect(await listServerChannelsForServerMember(db, "srv-empty", "owner")).toEqual([]);

    // Exact parity with listServerChannelsForViewer for member, owner, and bot.
    const memberChannels = await listServerChannelsForServerMember(db, "srv-1", "member");
    expect(memberChannels?.map((c) => c.id)).toEqual(["ch-pub", "ch-priv-ok", "ch-bot-none"]);

    const ownerChannels = await listServerChannelsForServerMember(db, "srv-1", "owner");
    const legacyOwnerChannels = await listServerChannelsForViewer(db, "srv-1", "owner");
    expect(ownerChannels?.map((c) => c.id)).toEqual(legacyOwnerChannels.map((c) => c.id));

    const botChannels = await listServerChannelsForServerMember(db, "srv-1", "bot-u");
    const legacyBotChannels = await listServerChannelsForViewer(db, "srv-1", "bot-u");
    expect(botChannels?.map((c) => c.id)).toEqual(legacyBotChannels.map((c) => c.id));
    expect(botChannels?.map((c) => c.id)).toEqual(["ch-pub", "ch-perm-none"]);
  });

  it("batchListSidebarThreadsForParents preserves full CHANNEL_COLUMNS, excludes archived openers via LEFT JOIN, and handles retainId dispositions", async () => {
    const now = new Date();
    const recentIso = new Date(now.getTime() - 60_000).toISOString();
    const staleIso = new Date(now.getTime() - 40 * 86_400_000).toISOString();
    const activeAfter = new Date(now.getTime() - 30 * 86_400_000).toISOString();

    await seedUsers(db, [{ id: "alice", name: "Alice" }, { id: "bob", name: "Bob" }]);
    await seedServers(db, [{ id: "srv-1", ownerId: "alice" }]);
    await seedServerMembers(db, [
      { id: "sm-a", serverId: "srv-1", userId: "alice", role: "owner" },
      { id: "sm-b", serverId: "srv-1", userId: "bob", role: "member" },
    ]);
    await seedChannels(db, [
      { id: "ch-forum", serverId: "srv-1", name: "forum", type: "forum" },
      {
        id: "th-pinned",
        serverId: "srv-1",
        name: "Pinned Post",
        type: "thread",
        parentChannelId: "ch-forum",
        parentMessageId: "fm-1",
        postingPolicy: "admins_only",
        botDefaultPermission: "read",
        defaultNotificationLevel: "mentions",
        lastMessageAt: recentIso,
        createdAt: recentIso,
      },
      {
        id: "th-active",
        serverId: "srv-1",
        name: "Active Post",
        type: "thread",
        parentChannelId: "ch-forum",
        parentMessageId: "fm-2",
        postingPolicy: "admins_only",
        botDefaultPermission: "none",
        defaultNotificationLevel: "all",
        lastMessageAt: recentIso,
        createdAt: recentIso,
      },
      {
        id: "th-stale",
        serverId: "srv-1",
        name: "Stale Retained",
        type: "thread",
        parentChannelId: "ch-forum",
        parentMessageId: "fm-3",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        lastMessageAt: staleIso,
        createdAt: staleIso,
      },
      {
        id: "th-archived-tag",
        serverId: "srv-1",
        name: "Archived Opener",
        type: "thread",
        parentChannelId: "ch-forum",
        parentMessageId: "fm-4",
        lastMessageAt: recentIso,
        createdAt: recentIso,
      },
    ]);
    await seedMessages(db, [
      { id: "fm-1", channelId: "ch-forum", authorId: "bob", content: "Opener 1", seq: 1, createdAt: recentIso },
      { id: "fm-2", channelId: "ch-forum", authorId: "bob", content: "Opener 2", seq: 2, createdAt: recentIso },
      { id: "fm-3", channelId: "ch-forum", authorId: "bob", content: "Opener 3", seq: 3, createdAt: staleIso },
      { id: "fm-4", channelId: "ch-forum", authorId: "bob", content: "Opener 4", seq: 4, createdAt: recentIso },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-1", channelId: "th-active", userId: "alice", relation: "notify" },
      { id: "cm-2", channelId: "th-stale", userId: "alice", relation: "notify" },
      { id: "cm-3", channelId: "th-archived-tag", userId: "alice", relation: "notify" },
    ]);
    await db.insert(communityChannelPin).values([
      { userId: "alice", channelId: "th-pinned", pinnedAt: recentIso },
      { userId: "alice", channelId: "th-archived-tag", pinnedAt: recentIso },
    ]);
    await db.insert(communityMessageTag).values([
      { id: "tag-arch", messageId: "fm-4", channelId: "ch-forum", tag: FORUM_ARCHIVE_TAG },
    ]);

    // Empty parents short-circuit
    const empty = await batchListSidebarThreadsForParents(db, {
      userId: "alice",
      serverId: "srv-1",
      parentChannelIds: [],
      activeAfter,
      limitPerParent: 5,
      retainId: "th-stale",
    });
    expect(empty).toEqual({
      pinnedRows: [],
      canonical: [],
      retained: null,
      retainedDisposition: "genuine-negative",
    });

    // Eligible retainId + full CHANNEL_COLUMNS on both pinned and canonical threads
    const res = await batchListSidebarThreadsForParents(db, {
      userId: "alice",
      serverId: "srv-1",
      parentChannelIds: ["ch-forum"],
      activeAfter,
      limitPerParent: 5,
      retainId: "th-stale",
    });
    expect(res.pinnedRows.map((r) => r.id)).toEqual(["th-pinned"]);
    expect(res.pinnedRows[0]?.postingPolicy).toBe("admins_only");
    expect(res.pinnedRows[0]?.botDefaultPermission).toBe("read");
    expect(res.pinnedRows[0]?.defaultNotificationLevel).toBe("mentions");

    expect(res.canonical.map((r) => r.id)).toEqual(["th-active"]);
    expect(res.canonical[0]?.postingPolicy).toBe("admins_only");
    expect(res.canonical[0]?.botDefaultPermission).toBe("none");
    expect(res.canonical[0]?.defaultNotificationLevel).toBe("all");

    expect(res.retained?.id).toBe("th-stale");
    expect(res.retainedDisposition).toBe("eligible");

    // Opener-archived retainId
    const archivedRetained = await batchListSidebarThreadsForParents(db, {
      userId: "alice",
      serverId: "srv-1",
      parentChannelIds: ["ch-forum"],
      activeAfter,
      limitPerParent: 5,
      retainId: "th-archived-tag",
    });
    expect(archivedRetained.retained).toBeNull();
    expect(archivedRetained.retainedDisposition).toBe("opener-archived");

    // Standalone listPinnedSidebarThreadsInServer also excludes archived openers via LEFT JOIN
    const standalonePinned = await listPinnedSidebarThreadsInServer(db, "alice", "srv-1", ["ch-forum"]);
    expect(standalonePinned.map((r) => r.id)).toEqual(["th-pinned"]);
  });

  it("batchReadSidebarHydration matches listEligibleUnreadChannels(includePassive:true) across all/mentions/nothing and pinned non-participating threads", async () => {
    const oldIso = "2026-01-01T00:00:00.000Z";
    const msgIso = "2026-01-02T00:00:00.000Z";
    await seedUsers(db, [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
    ]);
    await db.insert(communityUserProfile).values([
      { userId: "bob", aboutMe: "Bob bio" },
    ]);
    await seedServers(db, [{ id: "srv-1", ownerId: "alice" }]);
    await seedServerMembers(db, [
      { id: "sm-a", serverId: "srv-1", userId: "alice", role: "owner", joinedAt: oldIso },
      { id: "sm-b", serverId: "srv-1", userId: "bob", role: "member", joinedAt: oldIso },
    ]);
    await seedChannels(db, [
      { id: "ch-forum", serverId: "srv-1", name: "forum", type: "forum", createdAt: oldIso },
      { id: "th-all", serverId: "srv-1", name: "All", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-all", createdAt: oldIso, lastMessageAt: msgIso },
      { id: "th-mentions", serverId: "srv-1", name: "Mentions", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-mentions", createdAt: oldIso, lastMessageAt: msgIso },
      { id: "th-nothing", serverId: "srv-1", name: "Nothing", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-nothing", createdAt: oldIso, lastMessageAt: msgIso },
      { id: "th-pinned-no-notify", serverId: "srv-1", name: "PinnedNotJoined", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-pinned", createdAt: oldIso, lastMessageAt: msgIso },
      { id: "th-read", serverId: "srv-1", name: "AlreadyRead", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-read", createdAt: oldIso, lastMessageAt: msgIso },
    ]);
    await seedMessages(db, [
      { id: "fm-all", channelId: "ch-forum", authorId: "bob", content: "Opener all", seq: 1, createdAt: oldIso },
      { id: "fm-mentions", channelId: "ch-forum", authorId: "bob", content: "Opener mentions", seq: 2, createdAt: oldIso },
      { id: "fm-nothing", channelId: "ch-forum", authorId: "bob", content: "Opener nothing", seq: 3, createdAt: oldIso },
      { id: "fm-pinned", channelId: "ch-forum", authorId: "bob", content: "Opener pinned", seq: 4, createdAt: oldIso },
      { id: "fm-read", channelId: "ch-forum", authorId: "bob", content: "Opener read", seq: 5, createdAt: oldIso },
      { id: "m-all", channelId: "th-all", authorId: "bob", content: "Unread all", seq: 1, createdAt: msgIso },
      { id: "m-mentions", channelId: "th-mentions", authorId: "bob", content: "Unread mentions", seq: 1, createdAt: msgIso },
      { id: "m-nothing", channelId: "th-nothing", authorId: "bob", content: "Unread nothing", seq: 1, createdAt: msgIso },
      { id: "m-pinned", channelId: "th-pinned-no-notify", authorId: "bob", content: "Unread non-notify", seq: 1, createdAt: msgIso },
      { id: "m-read", channelId: "th-read", authorId: "bob", content: "Read msg", seq: 1, createdAt: msgIso },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-all", channelId: "th-all", userId: "alice", relation: "notify" },
      { id: "cm-men", channelId: "th-mentions", userId: "alice", relation: "notify" },
      { id: "cm-not", channelId: "th-nothing", userId: "alice", relation: "notify" },
      { id: "cm-read", channelId: "th-read", userId: "alice", relation: "notify", hasUnread: 0 },
    ]);
    await db.insert(accountChannelCursor).values([
      { accountId: "alice", channelId: "th-read", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m-read", readAt: msgIso, hasUnread: 0, updatedRev: 0 },
    ]).onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: { readSeq: 1, readMessageId: "m-read", readAt: msgIso, hasUnread: 0 },
    });
    await setChannelLevel(db, { userId: "alice", channelId: "th-mentions", level: "mentions", actorKind: "human" });
    await setChannelLevel(db, { userId: "alice", channelId: "th-nothing", level: "nothing", actorKind: "human" });

    await db.insert(communityAttachment).values([
      { id: "att-1", uploaderId: "bob", r2Key: "k1", filename: "a.png", contentType: "image/png", size: 100, createdAt: oldIso },
    ]);
    await db.insert(communityMessageAttachment).values([
      { messageId: "fm-all", attachmentId: "att-1", position: 0 },
    ]);
    await db.insert(communityReaction).values([
      { id: "rx-1", messageId: "fm-all", userId: "alice", emoji: "👍", createdAt: oldIso },
    ]);

    const threadIds = ["th-all", "th-mentions", "th-nothing", "th-pinned-no-notify", "th-read"];
    const parentMessageIds = ["fm-all", "fm-mentions", "fm-nothing", "fm-pinned", "fm-read"];
    const hydrated = await batchReadSidebarHydration(db, {
      viewerId: "alice",
      serverId: "srv-1",
      allowedChannelIds: ["ch-forum", ...threadIds],
      parentMessageIds,
      threadIds,
    });
    const referenceUnread = await listEligibleUnreadChannels(db, "alice", threadIds, { includePassive: true });

    expect([...hydrated.unreadThreadIds].sort()).toEqual(referenceUnread.map((r) => r.channelId).sort());
    expect([...hydrated.unreadThreadIds].sort()).toEqual(["th-all", "th-mentions", "th-nothing"]);
    expect(hydrated.messageRows).toHaveLength(5);
    expect(hydrated.contextAttachments).toHaveLength(1);
    expect(hydrated.contextReactionsByMessage["fm-all"]?.[0]?.emoji).toBe("👍");
    expect(hydrated.initialProfiles.map((p) => p.id).sort()).toEqual(["alice", "bob"]);
    expect(hydrated.serverRows.map((s) => s.id)).toEqual(["srv-1"]);

    // Verify batchReadResourceBundle skips serverRail for 1 server while keeping exact result.
    const singleServerBundle = await batchReadResourceBundle(db, {
      viewerId: "alice",
      allowedChannelIds: ["ch-forum"],
      messageIdsToFetch: [],
      serverIds: ["srv-1"],
      categoryIds: [],
      dmIds: [],
      initialProfileIds: ["alice"],
    });
    expect(singleServerBundle.serverRows.map((s) => s.id)).toEqual(["srv-1"]);
  });

  it(
    "batchReadEntryCore, batchEnrichEntryMessages, batchReadArchivedForumPostOpenerAndTags, and listMessagesAround cover all modes",
    async () => {
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const t3 = "2026-01-01T00:00:03.000Z";
    await seedUsers(db, [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
    ]);
    await seedServers(db, [{ id: "srv-1", ownerId: "alice" }]);
    await seedServerMembers(db, [
      { id: "sm-a", serverId: "srv-1", userId: "alice", role: "owner" },
      { id: "sm-b", serverId: "srv-1", userId: "bob", role: "member" },
    ]);
    await seedChannels(db, [
      { id: "ch-forum", serverId: "srv-1", name: "forum", type: "forum" },
      { id: "th-1", serverId: "srv-1", name: "Post 1", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-1" },
    ]);
    await seedMessages(db, [
      { id: "fm-reply", channelId: "ch-forum", authorId: "alice", content: "Earlier", seq: 1, createdAt: t1 },
      { id: "fm-1", channelId: "ch-forum", authorId: "bob", content: "Opener", seq: 2, replyToId: "fm-reply", createdAt: t2 },
      { id: "m-1", channelId: "th-1", authorId: "alice", content: "Self msg", seq: 1, createdAt: t1 },
      { id: "m-2", channelId: "th-1", authorId: "bob", content: "Peer unread", seq: 2, replyToId: "m-1", createdAt: t2 },
      { id: "m-3", channelId: "th-1", authorId: "bob", content: "Later peer", seq: 3, createdAt: t3 },
    ]);
    await db.insert(communityMessageTag).values([
      { id: "t-arch", messageId: "fm-1", channelId: "ch-forum", tag: FORUM_ARCHIVE_TAG },
      { id: "t-bug", messageId: "m-2", channelId: "th-1", tag: "bug" },
    ]);
    await db.insert(communityChannelPin).values([
      { userId: "alice", channelId: "th-1", pinnedAt: t2 },
    ]);
    await db.insert(accountChannelCursor).values([
      { accountId: "alice", channelId: "th-1", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m-1", readAt: t1, hasUnread: 0, updatedRev: 0 },
    ]);
    await db.insert(communityReadStateRevision).values([
      { userId: "alice", revision: 7 },
    ]);

    // Archived opener + tags batch
    const archived = await batchReadArchivedForumPostOpenerAndTags(db, "ch-forum", "fm-1");
    expect(archived.opener?.id).toBe("fm-1");
    expect(archived.tags).toEqual([FORUM_ARCHIVE_TAG]);

    // Seed channel pins and verify listPinnedMessageIds + batchReadEntryCore(includePinnedMessageIds)
    await db.insert(communityPin).values([
      { channelId: "th-1", messageId: "m-2", pinnedBy: "alice", createdAt: t2 },
    ]);
    expect(await listPinnedMessageIds(db, "th-1")).toEqual(["m-2"]);
    expect(await listPinnedMessageIds(db, "ch-empty-pins")).toEqual([]);

    // Mode: tail (with & without tag) + opener + pin + pinnedMessageIds + peerProfile
    const tailCore = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "tail", limit: 10 },
      opener: { parentChannelId: "ch-forum", parentMessageId: "fm-1" },
      includeThreadPin: true,
      includePinnedMessageIds: true,
      peerUserId: "bob",
    });
    expect(tailCore.revision).toBe(7);
    expect(tailCore.readState?.lastReadSeq).toBe(1);
    expect(tailCore.tailRows?.map((r) => r.id)).toEqual(["m-3", "m-2", "m-1"]);
    expect(tailCore.openerRow?.id).toBe("fm-1");
    expect(tailCore.threadPinnedAt).toBe(t2);
    expect(tailCore.pinnedMessageIds).toEqual(["m-2"]);
    expect(tailCore.peerProfile?.id).toBe("bob");

    const taggedTail = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "tail", limit: 10, tag: "bug" },
      archivedOpenerId: "fm-1",
    });
    expect(taggedTail.tailRows?.map((r) => r.id)).toEqual(["m-2"]);

    // Mode: anchor_id, anchor_seq, read_pointer
    const anchorById = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "anchor_id", anchorId: "m-2" },
    });
    expect(anchorById.anchorRow).toEqual({ id: "m-2", createdAt: t2 });

    const anchorBySeq = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "anchor_seq", anchorSeq: 2 },
    });
    expect(anchorBySeq.anchorRow).toEqual({ id: "m-2", createdAt: t2 });

    const readPtr = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "read_pointer" },
    });
    expect(readPtr.readState?.lastReadMessageId).toBe("m-1");
    expect(readPtr.readPointerAnchor?.id).toBe("m-1");

    // Cursor row with read_message_id IS NULL (participating/floor_seq set, never marked read) must return readState: null
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('bob', 'th-1', 1, 5, 3, NULL, NULL, 1, 2)`,
    ).run();
    const nullReadPtr = await batchReadEntryCore(db, {
      viewerId: "bob",
      channelId: "th-1",
      mode: { kind: "read_pointer" },
    });
    expect(nullReadPtr.readState).toBeNull();
    expect(nullReadPtr.readPointerAnchor).toBeUndefined();

    // batchEnrichEntryMessages (normal thread with openerReplyTo + newBoundary + childChannels)
    // Intentionally omit 'alice' from initialProfileIds to verify openerReplyTo author folding supplies it.
    const enrichedThread = await batchEnrichEntryMessages(db, {
      channelId: "th-1",
      viewerId: "alice",
      messageIds: ["m-1", "m-2", "m-3"],
      replyToIds: ["m-1"],
      includeChildChannels: true,
      childChannelType: null,
      initialProfileIds: ["bob"],
      openerReplyTo: { parentChannelId: "ch-forum", replyToId: "fm-reply" },
      newBoundary: { afterSeq: 1 },
    });
    expect(enrichedThread.latestSeq).toBe(3);
    expect(enrichedThread.openerReplyRows.map((r) => r.id)).toEqual(["fm-reply"]);
    expect(enrichedThread.newBoundaryTarget?.id).toBe("m-2");
    expect(enrichedThread.initialProfiles.map((p) => p.id).sort()).toEqual(["alice", "bob"]);

    const enrichedForum = await batchEnrichEntryMessages(db, {
      channelId: "ch-forum",
      viewerId: "alice",
      messageIds: ["fm-1"],
      replyToIds: [],
      includeChildChannels: true,
      childChannelType: "thread",
      initialProfileIds: [],
    });
    expect(enrichedForum.childChannels.map((c) => c.id)).toEqual(["th-1"]);

    // listMessagesAround via runBatch (both untagged and tagged)
    const around = await listMessagesAround(db, {
      channelId: "th-1",
      anchor: { id: "m-2", createdAt: t2 },
      limit: 4,
    });
    expect(around.older.map((m) => m.id)).toEqual(["m-1"]);
    expect(around.newer.map((m) => m.id)).toEqual(["m-2", "m-3"]);

    const aroundTagged = await listMessagesAround(db, {
      channelId: "th-1",
      anchor: { id: "m-2", createdAt: t2 },
      limit: 4,
      tag: "bug",
    });
    expect(aroundTagged.older).toEqual([]);
    expect(aroundTagged.newer.map((m) => m.id)).toEqual(["m-2"]);

    // Verify EXPLAIN QUERY PLAN uses indexed seeks (no table SCAN) on caller-first Wave 2 and PK-seek author profiles.
    const wave2Plan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT community_channel.id, community_server_member.role
         FROM community_server_member
         LEFT JOIN user ON user.id = community_server_member.user_id
         LEFT JOIN community_channel ON community_channel.server_id = community_server_member.server_id AND community_channel.parent_channel_id IS NULL
         WHERE community_server_member.server_id = ? AND community_server_member.user_id = ?`,
      )
      .all("srv-1", "alice") as Array<{ detail: string }>;
    expect(wave2Plan.every((row) => !/\bSCAN\b/.test(row.detail))).toBe(true);

    const authorProfilePlan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT DISTINCT user.id, community_user_profile.about_me
         FROM community_message
         INNER JOIN user ON user.id = community_message.author_id
         LEFT JOIN community_user_profile ON community_user_profile.user_id = user.id
         WHERE community_message.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
           AND +community_message.channel_id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
      )
      .all(JSON.stringify(["fm-1"]), JSON.stringify(["ch-forum"])) as Array<{ detail: string }>;
    expect(
      authorProfilePlan.every(
        (row) => !/\bSCAN\b/.test(row.detail) || row.detail.includes("json_each"),
      ),
    ).toBe(true);
  });

  it("batchReadForumEntryCore and batchReadForumThreadIncludes batch pinned/tag/archive forum reads and thread includes with zero correlated EXISTS on pins", async () => {
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const t3 = "2026-01-01T00:00:03.000Z";
    await seedUsers(db, [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
      { id: "carol", name: "Carol" },
      { id: "dave", name: "Dave" },
      { id: "erin", name: "Erin" },
      { id: "frank", name: "Frank" },
      { id: "grace", name: "Grace" },
    ]);
    await seedServers(db, [{ id: "srv-1", ownerId: "alice" }]);
    await seedServerMembers(db, [
      { id: "sm-a", serverId: "srv-1", userId: "alice", role: "owner" },
      { id: "sm-b", serverId: "srv-1", userId: "bob", role: "member" },
    ]);
    await seedChannels(db, [
      { id: "ch-forum", serverId: "srv-1", name: "ideas", type: "forum", createdAt: t1 },
      { id: "th-pinned", serverId: "srv-1", name: "Pinned Bug", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-1", createdAt: t1, lastMessageAt: t2 },
      { id: "th-ordinary", serverId: "srv-1", name: "Ordinary Post", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-2", createdAt: t2, lastMessageAt: t3 },
      { id: "th-archived", serverId: "srv-1", name: "Archived Post", type: "thread", parentChannelId: "ch-forum", parentMessageId: "fm-3", archived: 0, createdAt: t3, lastMessageAt: t3 },
    ]);
    await seedMessages(db, [
      { id: "fm-1", channelId: "ch-forum", authorId: "bob", content: "Bug opener", seq: 1, createdAt: t1 },
      { id: "fm-2", channelId: "ch-forum", authorId: "carol", content: "Feature opener", seq: 2, createdAt: t2 },
      { id: "fm-3", channelId: "ch-forum", authorId: "dave", content: "Archived opener", seq: 3, createdAt: t3 },
      { id: "tm-1-del", channelId: "th-pinned", authorId: "bob", content: "Deleted first", seq: 1, deletedAt: t1, createdAt: t1 },
      { id: "tm-1-live", channelId: "th-pinned", authorId: "carol", content: "First live reply", seq: 2, createdAt: t2 },
      { id: "tm-2-live", channelId: "th-ordinary", authorId: "dave", content: "Second thread reply", seq: 1, createdAt: t3 },
    ]);
    await db.insert(communityMessageTag).values([
      { id: "tg-1", messageId: "fm-1", channelId: "ch-forum", tag: "bug" },
      { id: "tg-2", messageId: "fm-2", channelId: "ch-forum", tag: "feature" },
      { id: "tg-3", messageId: "fm-3", channelId: "ch-forum", tag: FORUM_ARCHIVE_TAG },
    ]);
    await db.insert(communityChannelPin).values([
      { userId: "alice", channelId: "th-pinned", pinnedAt: t2 },
      { userId: "alice", channelId: "th-archived", pinnedAt: t3 },
    ]);
    await db.insert(accountChannelCursor).values([
      { accountId: "alice", channelId: "ch-forum", participating: 0, floorSeq: 0, readSeq: 1, readMessageId: "fm-1", readAt: t1, hasUnread: 0, updatedRev: 0 },
    ]);
    await db.insert(communityReadStateRevision).values([
      { userId: "alice", revision: 11 },
    ]);
    await seedChannelMembers(db, [
      { id: "p-1", channelId: "th-pinned", userId: "alice", relation: "notify", addedAt: "2026-01-01T00:00:01.000Z" },
      { id: "p-2", channelId: "th-pinned", userId: "bob", relation: "notify", addedAt: "2026-01-01T00:00:02.000Z" },
      { id: "p-3", channelId: "th-pinned", userId: "carol", relation: "notify", addedAt: "2026-01-01T00:00:03.000Z" },
      { id: "p-4", channelId: "th-pinned", userId: "dave", relation: "notify", addedAt: "2026-01-01T00:00:04.000Z" },
      { id: "p-5", channelId: "th-pinned", userId: "erin", relation: "notify", addedAt: "2026-01-01T00:00:05.000Z" },
      { id: "p-6", channelId: "th-pinned", userId: "frank", relation: "notify", addedAt: "2026-01-01T00:00:06.000Z" },
    ]);

    // Entry mode (with readState): excludes archived-opener pinned thread, returns active threads.
    const entryCore = await batchReadForumEntryCore(db, {
      viewerId: "alice",
      parentChannelId: "ch-forum",
      limit: 10,
      includeReadState: true,
    });
    expect(entryCore.revision).toBe(11);
    expect(entryCore.readState?.lastReadSeq).toBe(1);
    expect(entryCore.pinnedRows.map((r) => r.id)).toEqual(["th-pinned"]);
    expect(entryCore.initialRows.map((r) => r.id)).toEqual(["th-ordinary", "th-pinned"]);

    // Tag filter mode (via INNER JOIN on pinned threads + canonical forum query)
    const tagCore = await batchReadForumEntryCore(db, {
      viewerId: "alice",
      parentChannelId: "ch-forum",
      tag: "bug",
      limit: 10,
      includeReadState: false,
    });
    expect(tagCore.pinnedRows.map((r) => r.id)).toEqual(["th-pinned"]);
    expect(tagCore.initialRows.map((r) => r.id)).toEqual(["th-pinned"]);

    const featurePinned = await listPinnedThreadsInParent(db, "alice", "ch-forum", { tag: "feature" });
    expect(featurePinned).toEqual([]);

    // Archive tag mode skips pins and returns archived thread
    const archivedCore = await batchReadForumEntryCore(db, {
      viewerId: "alice",
      parentChannelId: "ch-forum",
      tag: FORUM_ARCHIVE_TAG,
      limit: 10,
      includeReadState: true,
    });
    expect(archivedCore.pinnedRows).toEqual([]);
    expect(archivedCore.initialRows.map((r) => r.id)).toEqual(["th-archived"]);

    // Cursor pagination mode
    const cursorCore = await batchReadForumEntryCore(db, {
      viewerId: "alice",
      parentChannelId: "ch-forum",
      cursor: { createdAt: t2, id: "th-ordinary" },
      limit: 10,
      includeReadState: false,
    });
    expect(cursorCore.initialRows.map((r) => r.id)).toEqual(["th-pinned"]);

    // Empty includes short-circuit
    const emptyIncludes = await batchReadForumThreadIncludes(db, {
      parentChannelId: "ch-forum",
      parentMessageIds: [],
      threadIds: [],
      includeParentMessages: true,
      includeFirstMessages: true,
      includeTags: true,
      includeParticipants: true,
    });
    expect(emptyIncludes).toEqual({
      parentMessages: [],
      firstMessages: [],
      tags: [],
      participants: [],
    });

    // Full Wave 4 includes: parentMessages + firstMessages (skips soft-deleted seq=1) + tags + top-5 participants
    const includes = await batchReadForumThreadIncludes(db, {
      parentChannelId: "ch-forum",
      parentMessageIds: ["fm-1", "fm-2"],
      threadIds: ["th-pinned", "th-ordinary"],
      includeParentMessages: true,
      includeFirstMessages: true,
      includeTags: true,
      includeParticipants: true,
      participantsLimitPerChannel: 5,
    });
    expect(includes.parentMessages.map((m) => m.id).sort()).toEqual(["fm-1", "fm-2"]);
    expect(includes.firstMessages.map((m) => m.id).sort()).toEqual(["tm-1-live", "tm-2-live"]);
    expect(includes.tags.map((t) => `${t.messageId}:${t.tag}`).sort()).toEqual([
      "fm-1:bug",
      "fm-2:feature",
    ]);
    expect(includes.participants).toHaveLength(5);
    expect(includes.participants[0]?.participantCount).toBe(6);
    expect(includes.participants.map((p) => p.userId)).toEqual(["alice", "bob", "carol", "dave", "erin"]);
  });

  it("batchResolveRefContainersAndTopLevelChannels and batchResolveThreadChannelsByRootSeqs enforce ACL, soft-deleted roots, group DMs, and >90 bind chunking", async () => {
    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    await seedUsers(db, [
      { id: "owner", name: "Owner" },
      { id: "member", name: "Member" },
      { id: "carol", name: "Carol" },
      { id: "outsider", name: "Outsider" },
      { id: "bot-u", name: "Bot", isBot: true, ownerUserId: "owner" },
    ]);
    await seedServers(db, [
      { id: "srv-1", name: "AlphaHub", discriminator: "1234", ownerId: "owner" },
      { id: "srv-2", name: "BetaHub", discriminator: "5678", ownerId: "owner" },
    ]);
    await seedServerMembers(db, [
      { id: "sm-1", serverId: "srv-1", userId: "owner", role: "owner", hideMyBots: false, joinedAt: t1 },
      { id: "sm-2", serverId: "srv-1", userId: "member", role: "member", joinedAt: t1 },
      { id: "sm-3", serverId: "srv-1", userId: "bot-u", role: "member", hideMyBots: false, joinedAt: t1 },
      { id: "sm-4", serverId: "srv-2", userId: "member", role: "member", joinedAt: t2 },
    ]);
    await seedCategories(db, [
      { id: "cat-priv", serverId: "srv-1", name: "Private", private: 1, creatorId: "owner" },
    ]);
    await seedChannels(db, [
      { id: "ch-pub", serverId: "srv-1", name: "general", type: "text", position: 0 },
      { id: "ch-priv-denied", serverId: "srv-1", categoryId: "cat-priv", name: "secret", type: "text", position: 1, creatorId: "owner" },
      { id: "ch-priv-ok", serverId: "srv-1", categoryId: "cat-priv", name: "vip", type: "text", position: 2, creatorId: "owner" },
      { id: "ch-perm-none", serverId: "srv-1", name: "muted", type: "text", position: 3 },
      { id: "ch-bot-none", serverId: "srv-1", name: "humans", type: "text", position: 4, botDefaultPermission: "none" },
      { id: "gdm-named", serverId: null, name: "Launch", type: "group_dm", creatorId: "owner" },
      { id: "gdm-unnamed", serverId: null, name: null, type: "group_dm", creatorId: "owner" },
      { id: "gdm-foreign", serverId: null, name: "PrivateGroup", type: "group_dm", creatorId: "outsider" },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-vip", channelId: "ch-priv-ok", userId: "member", relation: "access" },
      // Deliberately insert both `poster` and `perm_none` to verify strict `perm_none` precedence.
      { id: "cm-pn-1", channelId: "ch-perm-none", userId: "member", relation: "poster" },
      { id: "cm-pn-2", channelId: "ch-perm-none", userId: "member", relation: "perm_none" },
      { id: "cm-g1", channelId: "gdm-named", userId: "member", relation: "access", addedAt: t1 },
      { id: "cm-g2", channelId: "gdm-unnamed", userId: "member", relation: "access", addedAt: t1 },
      { id: "cm-g3", channelId: "gdm-unnamed", userId: "carol", relation: "access", addedAt: t2 },
      { id: "cm-gf", channelId: "gdm-foreign", userId: "outsider", relation: "access", addedAt: t1 },
    ]);

    // Empty short-circuits
    expect(
      await batchResolveRefContainersAndTopLevelChannels(db, {
        viewerId: "member",
        serverLookups: [],
        groupIds: [],
      }),
    ).toEqual({ servers: [], topLevelChannels: [], groups: [], threadChannels: [] });
    expect(await batchResolveThreadChannelsByRootSeqs(db, [{ parentChannelId: "ch-pub", seqs: [0, -1] }])).toEqual([]);

    // Case-insensitive server handle lookup + private category + perm_none exclusion + group DM previews + isolation
    const memberWave1 = await batchResolveRefContainersAndTopLevelChannels(db, {
      viewerId: "member",
      serverLookups: [
        {
          serverName: "alphahub",
          discriminator: "1234",
          channelNames: ["general", "secret", "vip", "muted", "humans"],
        },
      ],
      groupIds: ["gdm-named", "gdm-unnamed", "gdm-foreign"],
    });
    expect(memberWave1.servers.map((s) => s.id)).toEqual(["srv-1", "srv-2"]);
    expect(memberWave1.topLevelChannels.map((c) => c.channel.id).sort()).toEqual([
      "ch-bot-none",
      "ch-priv-denied",
      "ch-priv-ok",
      "ch-pub",
    ]);
    const secretEntry = memberWave1.topLevelChannels.find((c) => c.channel.id === "ch-priv-denied");
    expect(secretEntry).toMatchObject({ isPrivate: true, isCreator: false, isChannelMember: false });
    const vipEntry = memberWave1.topLevelChannels.find((c) => c.channel.id === "ch-priv-ok");
    expect(vipEntry).toMatchObject({ isPrivate: true, isCreator: false, isChannelMember: true });
    expect(memberWave1.groups.map((g) => g.id).sort()).toEqual(["gdm-named", "gdm-unnamed"]);
    const unnamedGroup = memberWave1.groups.find((g) => g.id === "gdm-unnamed");
    expect(unnamedGroup?.memberPreviews.map((p) => p.name)).toEqual(["Member", "Carol"]);

    // Bot viewer excludes `botDefaultPermission = "none"` channel
    const botWave1 = await batchResolveRefContainersAndTopLevelChannels(db, {
      viewerId: "bot-u",
      serverLookups: [
        { serverName: "AlphaHub", discriminator: "1234", channelNames: ["general", "humans"] },
      ],
      groupIds: [],
    });
    expect(botWave1.topLevelChannels.map((c) => c.channel.id)).toEqual(["ch-pub"]);

    // Seed 100 root messages (including soft-deleted seq=1) + child threads to prove >90 D1 bind chunking + soft-deleted root parity
    const rootMessages = Array.from({ length: 100 }, (_, i) => ({
      id: `rm-${i + 1}`,
      channelId: "ch-pub",
      authorId: "owner",
      content: `Root ${i + 1}`,
      seq: i + 1,
      deletedAt: i === 0 ? t2 : null,
      createdAt: t1,
    }));
    const childThreads = Array.from({ length: 100 }, (_, i) => ({
      id: `rt-${i + 1}`,
      serverId: "srv-1",
      name: `Thread ${i + 1}`,
      type: "thread" as const,
      parentChannelId: "ch-pub",
      parentMessageId: `rm-${i + 1}`,
    }));
    await seedMessages(db, [
      ...rootMessages,
      { id: "pm-denied-1", channelId: "ch-priv-denied", authorId: "owner", content: "Private root", seq: 1, createdAt: t1 },
      { id: "gm-1", channelId: "gdm-named", authorId: "member", content: "Group root", seq: 1, createdAt: t1 },
    ]);
    await seedChannels(db, [
      ...childThreads,
      {
        id: "pt-denied-1",
        serverId: "srv-1",
        name: "Private Thread",
        type: "thread",
        parentChannelId: "ch-priv-denied",
        parentMessageId: "pm-denied-1",
      },
      {
        id: "gt-1",
        serverId: null,
        name: "Group Thread",
        type: "thread",
        parentChannelId: "gdm-named",
        parentMessageId: "gm-1",
      },
    ]);

    const resolvedThreads = await batchResolveThreadChannelsByRootSeqs(db, [
      { parentChannelId: "ch-pub", seqs: Array.from({ length: 100 }, (_, i) => i + 1) },
      { parentChannelId: "gdm-named", seqs: [1] },
    ]);
    expect(resolvedThreads).toHaveLength(101);
    // Soft-deleted root message at seq=1 still resolves its child thread
    expect(resolvedThreads.find((r) => r.parentChannelId === "ch-pub" && r.rootSeq === 1)?.id).toBe("rt-1");
    expect(resolvedThreads.find((r) => r.parentChannelId === "ch-pub" && r.rootSeq === 100)?.id).toBe("rt-100");
    expect(resolvedThreads.find((r) => r.parentChannelId === "gdm-named" && r.rootSeq === 1)?.id).toBe("gt-1");

    const inlineResolved = await batchResolveRefContainersAndTopLevelChannels(db, {
      viewerId: "member",
      serverLookups: [{ serverName: "alphahub", discriminator: "1234", channelNames: ["general", "secret"] }],
      groupIds: ["gdm-named"],
      serverThreadLookups: [
        { serverName: "alphahub", discriminator: "1234", channelName: "general", seqs: Array.from({ length: 100 }, (_, i) => i + 1) },
        { serverName: "alphahub", discriminator: "1234", channelName: "secret", seqs: [1] },
      ],
      groupThreadLookups: [{ groupId: "gdm-named", seqs: [1] }],
    });
    expect(inlineResolved.threadChannels).toHaveLength(101);
    expect(inlineResolved.threadChannels.some((r) => r.id === "pt-denied-1")).toBe(false);
    expect(inlineResolved.threadChannels.find((r) => r.parentChannelId === "ch-pub" && r.rootSeq === 1)?.id).toBe("rt-1");
    expect(inlineResolved.threadChannels.find((r) => r.parentChannelId === "gdm-named" && r.rootSeq === 1)?.id).toBe("gt-1");

    // Verify EXPLAIN QUERY PLAN uses index seeks (zero full table SCANs) on Ref Wave 3+4 JOIN
    const refThreadJoinPlan = sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT community_channel.id, community_message.seq AS root_seq
         FROM community_message
         INNER JOIN community_channel
           ON community_channel.parent_channel_id = community_message.channel_id
          AND community_channel.parent_message_id = community_message.id
         WHERE community_message.channel_id = ?
           AND community_message.seq IN (?, ?)`,
      )
      .all("ch-pub", 1, 2) as Array<{ detail: string }>;
    expect(refThreadJoinPlan.every((row) => !/\bSCAN\b/.test(row.detail))).toBe(true);
  });

  it("batchReadEntryCore readPointerAround matches listMessagesAround at start, middle, tail, null cursor, and tag filter", async () => {
    await seedUsers(db, [
      { id: "alice", name: "Alice" },
      { id: "bob", name: "Bob" },
    ]);
    await seedServers(db, [{ id: "srv-rp", ownerId: "alice" }]);
    await seedServerMembers(db, [
      { id: "sm-rp-1", serverId: "srv-rp", userId: "alice", role: "owner" },
      { id: "sm-rp-2", serverId: "srv-rp", userId: "bob", role: "member" },
    ]);
    await seedChannels(db, [{ id: "ch-rp", serverId: "srv-rp", name: "timeline", type: "text" }]);
    const msgTimes = Array.from({ length: 10 }, (_, i) => `2026-02-01T00:00:${String(i + 1).padStart(2, "0")}.000Z`);
    await seedMessages(
      db,
      msgTimes.map((createdAt, i) => ({
        id: `rp-m${i + 1}`,
        channelId: "ch-rp",
        authorId: i % 2 === 0 ? "alice" : "bob",
        content: `msg ${i + 1}`,
        seq: i + 1,
        createdAt,
      })),
    );
    await db.insert(communityMessageTag).values([
      { id: "rp-tag-2", messageId: "rp-m2", channelId: "ch-rp", tag: "bug" },
      { id: "rp-tag-5", messageId: "rp-m5", channelId: "ch-rp", tag: "bug" },
      { id: "rp-tag-8", messageId: "rp-m8", channelId: "ch-rp", tag: "bug" },
    ]);

    // 1. Null cursor (first visit): readPointerAround must be undefined
    const firstVisit = await batchReadEntryCore(db, { viewerId: "alice", channelId: "ch-rp", mode: { kind: "read_pointer", pageSize: 4 } });
    expect(firstVisit.readState).toBeNull();
    expect(firstVisit.readPointerAnchor).toBeUndefined();
    expect(firstVisit.readPointerAround).toBeUndefined();

    // 2. Start (m1), middle (m5), tail (m10), and tagged middle (m5 + tag:"bug")
    for (const c of [{ seq: 1 }, { seq: 5 }, { seq: 10 }, { seq: 5, tag: "bug" }] as Array<{ seq: number; tag?: string }>) {
      const anchorId = `rp-m${c.seq}`;
      const anchorCreatedAt = msgTimes[c.seq - 1]!;
      sqlite
        .prepare(
          `INSERT OR REPLACE INTO account_channel_cursor
           (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
           VALUES ('alice', 'ch-rp', 0, 0, ?, ?, ?, 0, 0)`,
        )
        .run(c.seq, anchorId, anchorCreatedAt);
      const core = await batchReadEntryCore(db, {
        viewerId: "alice",
        channelId: "ch-rp",
        mode: { kind: "read_pointer", pageSize: 4, ...(c.tag ? { tag: c.tag } : {}) },
      });
      const expected = await listMessagesAround(db, {
        channelId: "ch-rp",
        anchor: { id: anchorId, createdAt: anchorCreatedAt },
        limit: 4,
        ...(c.tag ? { tag: c.tag } : {}),
      });
      expect(core.readPointerAnchor).toEqual({ id: anchorId, createdAt: anchorCreatedAt });
      expect(core.readPointerAround).toEqual(expected);
    }
  });

  it("discoverAgentInboxPull prefetches thread opener seq refs so toAgentMessages avoids extra channel/server queries", async () => {
    const loggedSql: string[] = [];
    const loggedHandle = createMigratedDb({ foreignKeys: false, logQuery: (s) => loggedSql.push(s) });
    try {
      const ldb = loggedHandle.db;
      await seedUsers(ldb, [
        { id: "alice", name: "Alice", discriminator: "0001" },
        { id: "bot-1", name: "Maia", discriminator: "6751", isBot: true, ownerUserId: "alice" },
      ]);
      await seedServers(ldb, [{ id: "srv-t", name: "alook", discriminator: "5620", ownerId: "alice" }]);
      await seedServerMembers(ldb, [
        { id: "sm-t1", serverId: "srv-t", userId: "alice", role: "owner" },
        { id: "sm-t2", serverId: "srv-t", userId: "bot-1", role: "member" },
      ]);
      await seedChannels(ldb, [
        { id: "ch-gen", serverId: "srv-t", name: "general", type: "text" },
        { id: "th-side", serverId: "srv-t", name: "Side", type: "thread", parentChannelId: "ch-gen", parentMessageId: "op-42" },
      ]);
      await seedMessages(ldb, [
        { id: "op-42", channelId: "ch-gen", authorId: "alice", content: "Root", seq: 42, createdAt: "2026-02-01T00:00:01.000Z" },
        { id: "th-m1", channelId: "th-side", authorId: "alice", content: "Reply in thread", seq: 1, createdAt: "2026-02-01T00:00:02.000Z" },
      ]);
      await ldb.insert(accountChannelCursor).values({
        accountId: "bot-1",
        channelId: "th-side",
        participating: 1,
        floorSeq: 0,
        readSeq: 0,
        readMessageId: null,
        readAt: null,
        hasUnread: 1,
        updatedRev: 0,
      });

      const discovered = await discoverAgentInboxPull(ldb, "bot-1");
      expect(discovered.prefetchedScopeRefs.get("th-side")).toEqual({
        ref: "/alook#5620/general/#42",
        isThread: true,
        isDm: false,
        isForum: false,
      });

      loggedSql.length = 0;
      const hydrated = await toAgentMessages(
        ldb,
        [{ id: "th-m1", channelId: "th-side", authorId: "alice", content: "Reply in thread", seq: 1, createdAt: "2026-02-01T00:00:02.000Z", replyToId: null }],
        "bot-1",
        undefined,
        {
          prefetchedChannels: discovered.resolvedChannels,
          prefetchedScopeRefs: discovered.prefetchedScopeRefs,
          prefetchedUsers: new Map([["alice", { id: "alice", name: "Alice", discriminator: "0001" }]]),
        },
      );
      expect(hydrated[0]?.channel).toBe("/alook#5620/general/#42");
      expect(loggedSql).toHaveLength(0);
    } finally {
      loggedHandle.sqlite.close();
    }
  });

  it("batchReadResourceBundle enforces reply scope/deletion/dedup and single-query question hydration", async () => {
    const logged: Array<{ sql: string; params: unknown[] }> = [];
    const loggedHandle = createMigratedDb({
      foreignKeys: false,
      logQuery: (sqlText, params) => logged.push({ sql: sqlText, params }),
    });
    try {
      const ldb = loggedHandle.db;
      const lsql = loggedHandle.sqlite;
      const t0 = "2026-03-01T00:00:00.000Z";
      await seedUsers(ldb, [
        { id: "alice", name: "Alice", discriminator: "0001" },
        { id: "bob", name: "Bob", discriminator: "0002" },
      ]);
      await seedServers(ldb, [{ id: "srv-b", name: "S", discriminator: "1001", ownerId: "alice" }]);
      await seedChannels(ldb, [
        { id: "ch-b", serverId: "srv-b", name: "gen", type: "text" },
        { id: "ch-b2", serverId: "srv-b", name: "ops", type: "text" },
        { id: "ch-secret", serverId: "srv-b", name: "secret", type: "text" },
      ]);
      await seedMessages(ldb, [
        { id: "m-orig", channelId: "ch-b", authorId: "bob", content: "Orig", seq: 1, createdAt: t0 },
        { id: "m-rep", channelId: "ch-b", authorId: "bob", content: "Rep", seq: 2, createdAt: t0 },
        { id: "m-q", channelId: "ch-b", authorId: "bob", content: "Q?", seq: 3, createdAt: t0 },
        { id: "m-q-ans", channelId: "ch-b", authorId: "alice", content: "A!", seq: 4, createdAt: t0 },
        { id: "m-del", channelId: "ch-b", authorId: "bob", content: "Del", seq: 5, createdAt: t0 },
        { id: "m-rep-del", channelId: "ch-b", authorId: "bob", content: "RD", seq: 6, createdAt: t0 },
        { id: "m-rep-xch", channelId: "ch-b", authorId: "bob", content: "RX", seq: 7, createdAt: t0 },
        { id: "m-q2", channelId: "ch-b2", authorId: "bob", content: "Q2?", seq: 1, createdAt: t0 },
        { id: "m-q2-ans", channelId: "ch-b2", authorId: "bob", content: "A2!", seq: 2, createdAt: t0 },
        { id: "m-secret", channelId: "ch-secret", authorId: "bob", content: "Sec", seq: 1, createdAt: t0 },
        { id: "m-sec-ans", channelId: "ch-secret", authorId: "bob", content: "SA", seq: 2, createdAt: t0 },
      ]);
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-orig' WHERE id = 'm-rep'`).run();
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-q' WHERE id = 'm-q-ans'`).run();
      lsql.prepare(`UPDATE community_message SET deleted_at = '${t0}' WHERE id = 'm-del'`).run();
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-del' WHERE id = 'm-rep-del'`).run();
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-secret' WHERE id = 'm-rep-xch'`).run();
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-q2' WHERE id = 'm-q2-ans'`).run();
      lsql.prepare(`UPDATE community_message SET reply_to_id = 'm-secret' WHERE id = 'm-sec-ans'`).run();
      await ldb.insert(communityAttachment).values([
        {
          id: "att-b1",
          uploaderId: "bob",
          r2Key: "u/b1.png",
          filename: "b1.png",
          contentType: "image/png",
          size: 64,
          createdAt: t0,
        },
        {
          id: "att-del",
          uploaderId: "bob",
          r2Key: "u/d.png",
          filename: "d.png",
          contentType: "image/png",
          size: 64,
          createdAt: t0,
        },
        {
          id: "att-sec",
          uploaderId: "bob",
          r2Key: "u/s.png",
          filename: "s.png",
          contentType: "image/png",
          size: 64,
          createdAt: t0,
        },
      ]);
      await ldb.insert(communityMessageAttachment).values([
        { messageId: "m-orig", attachmentId: "att-b1", position: 0 },
        { messageId: "m-del", attachmentId: "att-del", position: 0 },
        { messageId: "m-secret", attachmentId: "att-sec", position: 0 },
      ]);
      await ldb.insert(communityReaction).values([
        { id: "rx-b1", messageId: "m-orig", userId: "alice", emoji: "👍", createdAt: t0 },
        { id: "rx-del", messageId: "m-del", userId: "alice", emoji: "🔥", createdAt: t0 },
        { id: "rx-sec", messageId: "m-secret", userId: "bob", emoji: "🔒", createdAt: t0 },
      ]);
      await ldb.insert(communityQuestionTodo).values([
        { userId: "alice", messageId: "m-q", channelId: "ch-b", createdAt: t0, dismissedAt: t0 },
        { userId: "alice", messageId: "m-secret", channelId: "ch-secret", createdAt: t0, dismissedAt: t0 },
      ]);

      // Non-overlap case: m-orig is ONLY a reply target (not in contextMessageIds) -> reply media fetched & merged.
      const inferredOnly = await batchReadResourceBundle(ldb, {
        viewerId: "alice",
        messageIdsToFetch: ["m-rep", "m-q", "m-rep-del", "m-rep-xch"],
        allowedChannelIds: ["ch-b", "ch-b2"],
        serverIds: [],
        categoryIds: [],
        dmIds: [],
        initialProfileIds: ["alice", "bob"],
        contextMessageIds: ["m-rep", "m-q", "m-rep-del", "m-rep-xch"],
        contextReplyToIds: [],
      });
      expect(inferredOnly.contextAttachments.map((a) => `${a.messageId}:${a.id}`)).toEqual(["m-orig:att-b1"]);
      expect(inferredOnly.contextReactionsByMessage["m-orig"]?.[0]?.emoji).toBe("👍");
      expect(inferredOnly.contextReactionsByMessage["m-del"]).toBeUndefined();
      expect(inferredOnly.contextReactionsByMessage["m-secret"]).toBeUndefined();

      logged.length = 0;
      const bundle = await batchReadResourceBundle(ldb, {
        viewerId: "alice",
        messageIdsToFetch: ["m-orig", "m-rep", "m-q", "m-rep-del", "m-rep-xch"],
        allowedChannelIds: ["ch-b", "ch-b2"],
        serverIds: [],
        categoryIds: [],
        dmIds: [],
        initialProfileIds: ["alice", "bob"],
        contextMessageIds: ["m-orig", "m-rep", "m-q", "m-rep-del", "m-rep-xch"],
        contextReplyToIds: [],
        contextQuestionMessages: [
          { id: "m-q", channelId: "ch-b" },
          { id: "m-q", channelId: "ch-b" },
          { id: "m-q2", channelId: "ch-b2" },
          { id: "m-secret", channelId: "ch-secret" },
          { id: "", channelId: "ch-b" },
        ],
      });
      // P0-1: root + reply target overlap never duplicates m-orig:att-b1
      expect(bundle.contextAttachments.map((a) => `${a.messageId}:${a.id}`)).toEqual(["m-orig:att-b1"]);
      // P0-2: soft-deleted reply keeps in-scope stub, leaks 0 media; cross-channel target leaks nothing
      expect(bundle.contextReplyRows.map((m) => m.id).sort()).toEqual(["m-del", "m-orig"]);
      expect(bundle.contextReactionsByMessage["m-orig"]?.[0]?.emoji).toBe("👍");
      expect(bundle.contextReactionsByMessage["m-del"]).toBeUndefined();
      expect(bundle.contextReactionsByMessage["m-secret"]).toBeUndefined();
      expect(bundle.contextIncludesReplyMedia).toBe(true);
      // P1-2: unauthorized channel target ignored, multi-channel targets run in 1 SQL using reply index
      expect([...(bundle.contextDismissedQuestionMessageIds ?? [])]).toEqual(["m-q"]);
      expect(bundle.contextRespondedUserIdsByMessageId?.get("m-q")).toEqual(["alice"]);
      expect(bundle.contextRespondedUserIdsByMessageId?.get("m-q2")).toEqual(["bob"]);
      expect(bundle.contextRespondedUserIdsByMessageId?.has("m-secret")).toBe(false);
      const replierQueries = logged.filter((q) => q.sql.includes("AS q_target"));
      expect(replierQueries).toHaveLength(1);
      const eqp = lsql
        .prepare(`EXPLAIN QUERY PLAN ${replierQueries[0]!.sql}`)
        .all(...replierQueries[0]!.params) as Array<{ detail: string }>;
      const replyIdxRe =
        /idx_(?:community_message_channel_reply_author|message_channel_reply_seq) \(channel_id=\? AND reply_to_id=\?\)/;
      expect(eqp.some((r) => replyIdxRe.test(r.detail))).toBe(true);
      expect(eqp.some((r) => r.detail.includes("TEMP B-TREE"))).toBe(false);

      const emptyQ = await batchReadResourceBundle(ldb, {
        viewerId: "alice",
        messageIdsToFetch: [],
        allowedChannelIds: ["ch-b"],
        serverIds: [],
        categoryIds: [],
        dmIds: [],
        initialProfileIds: [],
        contextMessageIds: [],
        contextReplyToIds: [],
        contextQuestionMessages: [{ id: "m-secret", channelId: "ch-secret" }],
      });
      expect(emptyQ.contextDismissedQuestionMessageIds).toBeUndefined();
      expect(emptyQ.contextRespondedUserIdsByMessageId).toBeUndefined();
    } finally {
      loggedHandle.sqlite.close();
    }
  });

  it(
    "fails closed for orphan/deleted-owner/self-owned bots with hide_my_bots=0 in reply profiles and sidebar hydration",
    async () => {
      const loggedHandle = createMigratedDb();
      try {
        const ldb = loggedHandle.db;
        const lsql = loggedHandle.sqlite;
        const t0 = "2026-01-01T00:00:00.000Z";
        const t1 = "2026-01-01T00:01:00.000Z";

        lsql.exec(`
          INSERT INTO user (id, name, email, "emailVerified", discriminator, "isBot", "ownerUserId", "deletedAt") VALUES
            ('viewer', 'Viewer', 'v@test.dev', 1, '0001', 0, NULL, NULL),
            ('owner_active', 'ActiveOwner', 'oa@test.dev', 1, '0002', 0, NULL, NULL),
            ('owner_left', 'LeftOwner', 'ol@test.dev', 1, '0003', 0, NULL, NULL),
            ('owner_del', 'DeletedOwner', 'od@test.dev', 1, '0004', 0, NULL, '${t0}'),
            ('bot_visible', 'VisBot', 'bv@bot.dev', 1, '6001', 1, 'owner_active', NULL),
            ('bot_hidden', 'HidBot', 'bh@bot.dev', 1, '6002', 1, 'owner_active', NULL),
            ('bot_left', 'LeftBot', 'bl@bot.dev', 1, '6003', 1, 'owner_left', NULL),
            ('bot_del', 'DelBot', 'bd@bot.dev', 1, '6004', 1, 'owner_del', NULL),
            ('bot_self', 'SelfBot', 'bs@bot.dev', 1, '6005', 1, 'bot_self', NULL);
          INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
            ('bot_visible', 'vis bio', '⚡', 'visible'),
            ('bot_hidden', 'hid bio', '🤖', 'hidden'),
            ('bot_left', 'left bio', '🤖', 'left'),
            ('bot_del', 'del bio', '🤖', 'deleted'),
            ('bot_self', 'self bio', '🤖', 'self');
          INSERT INTO community_server (id, name, owner_id, created_at)
          VALUES ('srv_orph', 'OrphSrv', 'viewer', '${t0}');
          INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
            ('sm_v', 'srv_orph', 'viewer', 'owner', 0, '${t0}'),
            ('sm_oa', 'srv_orph', 'owner_active', 'member', 0, '${t0}'),
            ('sm_od', 'srv_orph', 'owner_del', 'member', 0, '${t0}'),
            ('sm_bv', 'srv_orph', 'bot_visible', 'member', 0, '${t0}'),
            ('sm_bh', 'srv_orph', 'bot_hidden', 'member', 1, '${t0}'),
            ('sm_bl', 'srv_orph', 'bot_left', 'member', 0, '${t0}'),
            ('sm_bd', 'srv_orph', 'bot_del', 'member', 0, '${t0}'),
            ('sm_bs', 'srv_orph', 'bot_self', 'member', 0, '${t0}');
          INSERT INTO community_channel (
            id, server_id, name, type, parent_channel_id, parent_message_id, created_at
          ) VALUES
            ('ch_f', 'srv_orph', 'forum', 'forum', NULL, NULL, '${t0}');
          INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
            ('m_bv', 'ch_f', 'bot_visible', 'vis', 1, '${t1}'),
            ('m_bh', 'ch_f', 'bot_hidden', 'hid', 2, '${t1}'),
            ('m_bl', 'ch_f', 'bot_left', 'left', 3, '${t1}'),
            ('m_bd', 'ch_f', 'bot_del', 'del', 4, '${t1}'),
            ('m_bs', 'ch_f', 'bot_self', 'self', 5, '${t1}');
          INSERT INTO community_channel (
            id, server_id, name, type, parent_channel_id, parent_message_id, created_at
          ) VALUES
            ('th_bv', 'srv_orph', 't1', 'thread', 'ch_f', 'm_bv', '${t0}'),
            ('th_bh', 'srv_orph', 't2', 'thread', 'ch_f', 'm_bh', '${t0}'),
            ('th_bl', 'srv_orph', 't3', 'thread', 'ch_f', 'm_bl', '${t0}'),
            ('th_bd', 'srv_orph', 't4', 'thread', 'ch_f', 'm_bd', '${t0}'),
            ('th_bs', 'srv_orph', 't5', 'thread', 'ch_f', 'm_bs', '${t0}');
        `);

        const msgIds = ["m_bv", "m_bh", "m_bl", "m_bd", "m_bs"];
        const replyQuery = buildMessagesWithAuthorProfilesByIdsInChannelsQuery(
          ldb,
          msgIds,
          ["ch_f"],
          "srv_orph",
        );
        const { sql: replySql, params: replyParams } = replyQuery.toSQL();
        const replyEqp = lsql
          .prepare(`EXPLAIN QUERY PLAN ${replySql}`)
          .all(...replyParams) as Array<{ detail: string }>;
        expect(replyEqp.some((r) => /\bSCAN (?:user|community_server_member)\b/.test(r.detail))).toBe(false);

        const rawReplyRows = await replyQuery;
        const extracted = extractAuthorProfileRows(rawReplyRows, true);
        const replyProfiles = parseResourceProfileRows(
          extracted,
          hiddenBotIdsFromServerProfileRows(extracted),
        );
        const replyKinds = Object.fromEntries(replyProfiles.map((p) => [p.id, p.kind]));
        expect(replyKinds).toEqual({
          bot_visible: "bot",
          bot_hidden: "human",
          bot_left: "human",
          bot_del: "human",
          bot_self: "human",
        });

        const hydrated = await batchReadSidebarHydration(ldb, {
          viewerId: "viewer",
          serverId: "srv_orph",
          allowedChannelIds: ["ch_f", "th_bv", "th_bh", "th_bl", "th_bd", "th_bs"],
          parentMessageIds: msgIds,
          threadIds: ["th_bv", "th_bh", "th_bl", "th_bd", "th_bs"],
        });
        const sidebarKinds = Object.fromEntries(
          hydrated.initialProfiles
            .filter((p) => p.id.startsWith("bot_"))
            .map((p) => [p.id, p.kind]),
        );
        expect(sidebarKinds).toEqual({
          bot_visible: "bot",
          bot_hidden: "human",
          bot_left: "human",
          bot_del: "human",
          bot_self: "human",
        });
      } finally {
        loggedHandle.sqlite.close();
      }
    },
  );
});
