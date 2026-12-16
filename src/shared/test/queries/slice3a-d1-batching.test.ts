import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FORUM_ARCHIVE_TAG } from "../../src/constants/community";
import type { Database } from "../../src/db";
import {
  communityAttachment,
  communityChannelPin,
  communityMessageAttachment,
  communityMessageSeq,
  communityMessageTag,
  communityReaction,
  communityReadState,
  communityReadStateRevision,
  communityUserProfile,
} from "../../src/db/community-schema";
import {
  batchEnrichEntryMessages,
  batchReadArchivedForumPostOpenerAndTags,
  batchReadEntryCore,
} from "../../src/db/queries/community/batch-entry-reads";
import { batchReadResourceBundle } from "../../src/db/queries/community/batch-reads";
import {
  batchListSidebarThreadsForParents,
  batchReadSidebarHydration,
  listServerChannelsForServerMember,
} from "../../src/db/queries/community/batch-sidebar-reads";
import { listServerChannelsForViewer } from "../../src/db/queries/community/channel";
import { listEligibleUnreadChannels } from "../../src/db/queries/community/inbox";
import { listMessagesAround } from "../../src/db/queries/community/message";
import { setChannelLevel } from "../../src/db/queries/community/notification-setting";
import { listPinnedSidebarThreadsInServer } from "../../src/db/queries/community/thread-pin";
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

describe("Slice 3A D1 batching queries (real migrated SQLite)", () => {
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
      { id: "sm-1", serverId: "srv-1", userId: "owner", role: "owner" },
      { id: "sm-2", serverId: "srv-1", userId: "member", role: "member" },
      { id: "sm-3", serverId: "srv-1", userId: "bot-u", role: "member" },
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

    // Eligible retainId + Trap 1 full CHANNEL_COLUMNS on BOTH pinned & canonical threads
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
    await db.insert(communityMessageSeq).values([
      { channelId: "th-all", nextSeq: 1 },
      { channelId: "th-mentions", nextSeq: 1 },
      { channelId: "th-nothing", nextSeq: 1 },
      { channelId: "th-pinned-no-notify", nextSeq: 1 },
      { channelId: "th-read", nextSeq: 1 },
    ]);
    await seedChannelMembers(db, [
      { id: "cm-all", channelId: "th-all", userId: "alice", relation: "notify" },
      { id: "cm-men", channelId: "th-mentions", userId: "alice", relation: "notify" },
      { id: "cm-not", channelId: "th-nothing", userId: "alice", relation: "notify" },
      { id: "cm-read", channelId: "th-read", userId: "alice", relation: "notify" },
    ]);
    await db.insert(communityReadState).values([
      { id: "rs-read", userId: "alice", channelId: "th-read", lastReadMessageId: "m-read", lastReadAt: msgIso, lastReadSeq: 1 },
    ]);
    await setChannelLevel(db, { userId: "alice", channelId: "th-mentions", level: "mentions" });
    await setChannelLevel(db, { userId: "alice", channelId: "th-nothing", level: "nothing" });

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

  it("batchReadEntryCore, batchEnrichEntryMessages, batchReadArchivedForumPostOpenerAndTags, and listMessagesAround cover all modes and work_thread", async () => {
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
      { id: "wt-1", serverId: null, name: "Work 1", type: "work_thread", creatorId: "alice" },
    ]);
    await seedMessages(db, [
      { id: "fm-reply", channelId: "ch-forum", authorId: "alice", content: "Earlier", seq: 1, createdAt: t1 },
      { id: "fm-1", channelId: "ch-forum", authorId: "bob", content: "Opener", seq: 2, replyToId: "fm-reply", createdAt: t2 },
      { id: "m-1", channelId: "th-1", authorId: "alice", content: "Self msg", seq: 1, createdAt: t1 },
      { id: "m-2", channelId: "th-1", authorId: "bob", content: "Peer unread", seq: 2, replyToId: "m-1", createdAt: t2 },
      { id: "m-3", channelId: "th-1", authorId: "bob", content: "Later peer", seq: 3, createdAt: t3 },
      { id: "wt-m1", channelId: "wt-1", authorId: "alice", content: "Prompt", seq: 1, createdAt: t1 },
      { id: "wt-m2", channelId: "wt-1", authorId: "alice", content: "Assistant turn", seq: 2, clientNonce: "srv:work-turn:t1:1", createdAt: t2 },
    ]);
    await db.insert(communityMessageTag).values([
      { id: "t-arch", messageId: "fm-1", channelId: "ch-forum", tag: FORUM_ARCHIVE_TAG },
      { id: "t-bug", messageId: "m-2", channelId: "th-1", tag: "bug" },
    ]);
    await db.insert(communityChannelPin).values([
      { userId: "alice", channelId: "th-1", pinnedAt: t2 },
    ]);
    await db.insert(communityReadState).values([
      { id: "rs-1", userId: "alice", channelId: "th-1", lastReadMessageId: "m-1", lastReadAt: t1, lastReadSeq: 1 },
    ]);
    await db.insert(communityReadStateRevision).values([
      { userId: "alice", revision: 7 },
    ]);

    // Archived opener + tags batch
    const archived = await batchReadArchivedForumPostOpenerAndTags(db, "ch-forum", "fm-1");
    expect(archived.opener?.id).toBe("fm-1");
    expect(archived.tags).toEqual([FORUM_ARCHIVE_TAG]);

    // Mode: tail (with & without tag) + opener + pin + peerProfile
    const tailCore = await batchReadEntryCore(db, {
      viewerId: "alice",
      channelId: "th-1",
      mode: { kind: "tail", limit: 10 },
      opener: { parentChannelId: "ch-forum", parentMessageId: "fm-1" },
      includeThreadPin: true,
      peerUserId: "bob",
    });
    expect(tailCore.revision).toBe(7);
    expect(tailCore.readState?.lastReadSeq).toBe(1);
    expect(tailCore.tailRows?.map((r) => r.id)).toEqual(["m-3", "m-2", "m-1"]);
    expect(tailCore.openerRow?.id).toBe("fm-1");
    expect(tailCore.threadPinnedAt).toBe(t2);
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

    // batchEnrichEntryMessages (normal thread with openerReplyTo + newBoundary + childChannels)
    const enrichedThread = await batchEnrichEntryMessages(db, {
      channelId: "th-1",
      viewerId: "alice",
      messageIds: ["m-1", "m-2", "m-3"],
      replyToIds: ["m-1"],
      includeChildChannels: true,
      childChannelType: null,
      initialProfileIds: ["alice", "bob"],
      openerReplyTo: { parentChannelId: "ch-forum", replyToId: "fm-reply" },
      newBoundary: { afterSeq: 1, isWorkThread: false },
    });
    expect(enrichedThread.latestSeq).toBe(3);
    expect(enrichedThread.openerReplyRows.map((r) => r.id)).toEqual(["fm-reply"]);
    expect(enrichedThread.newBoundaryTarget?.id).toBe("m-2");
    expect(enrichedThread.initialProfiles.map((p) => p.id).sort()).toEqual(["alice", "bob"]);

    // batchEnrichEntryMessages (work_thread newBoundary + forum childChannelType:"thread")
    const enrichedWork = await batchEnrichEntryMessages(db, {
      channelId: "wt-1",
      viewerId: "alice",
      messageIds: ["wt-m1", "wt-m2"],
      replyToIds: [],
      includeChildChannels: false,
      childChannelType: null,
      initialProfileIds: ["alice"],
      newBoundary: { afterSeq: 1, isWorkThread: true },
    });
    expect(enrichedWork.newBoundaryTarget?.id).toBe("wt-m2");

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
});
