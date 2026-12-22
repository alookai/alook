import type Sqlite from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import {
  accountChannelCursor,
  communityAttachment,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityNotificationSetting,
  communityQuestionTodo,
  communityReadStateRevision,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import { createMessage } from "../../src/db/queries/community/message";
import { createChannelMember, deleteChannelMemberAndChildParticipants, channelReadableSql } from "../../src/db/queries/community/channel";
import { addGroupDmMembers } from "../../src/db/queries/community/group-dm";
import { addThreadParticipant } from "../../src/db/queries/community/thread";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";
import { deleteForumPost } from "../../src/db/queries/community/forum-post-delete";
import { listEligibleUnreadGroupDms, listUnreadForumOpeners } from "../../src/db/queries/community/inbox";
import { getAccountAttentionProjection } from "../../src/db/queries/community/attention";
import { listUnreadMessagesForAgent } from "../../src/db/queries/community/agent-inbox";
import { listUnreadMentions } from "../../src/db/queries/community/mention";
import { listUserServers } from "../../src/db/queries/community/server";
import { resolveNotificationEligibilityForUsers } from "../../src/db/queries/community/notification-eligibility";
import { enrichChannelListMetadata } from "../../src/db/queries/community/channel-list-enrichment";
import { getReadableAttachmentById } from "../../src/db/queries/community/attachment";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  advanceCursor,
  appendMessage,
  discoverVisibleChannelIdsForUser,
  getChannelCaps,
  markManyKernelCursorsBuilder,
  resolveAndAuthorize,
} from "../../src/community/kernel";

describe("V2.1 Messaging Kernel — Phase 1 (Expand)", () => {
  let sqlite: Sqlite.Database | undefined;

  afterEach(() => {
    sqlite?.close();
    sqlite = undefined;
  });

  describe("getChannelCaps", () => {
    it("derives exact participating vs sparse capabilities for every StoredChannelType", () => {
      const pubText = getChannelCaps("text", false);
      expect(pubText).toEqual({
        type: "text",
        isPrivate: false,
        cursorModel: "sparse",
        participating: false,
        maintainHasUnread: false,
        defaultNotificationLevel: "all",
        systemAdvancesVisibleHead: false,
        supportsThreads: true,
        supportsForumArchive: false,
        supportsWorkAgentRole: false,
        usesFloorSeqOnJoin: true,
      });

      const privForum = getChannelCaps("forum", true);
      expect(privForum.isPrivate).toBe(true);
      expect(privForum.cursorModel).toBe("sparse");
      expect(privForum.maintainHasUnread).toBe(false);
      expect(privForum.supportsForumArchive).toBe(true);

      const pubThread = getChannelCaps("thread", false);
      expect(pubThread.cursorModel).toBe("participating");
      expect(pubThread.isPrivate).toBe(false);
      expect(pubThread.maintainHasUnread).toBe(true);
      expect(pubThread.usesFloorSeqOnJoin).toBe(true);
      expect(getChannelCaps("thread", true).isPrivate).toBe(true);

      const dm = getChannelCaps("dm", false);
      expect(dm.participating).toBe(true);
      expect(dm.isPrivate).toBe(true);
      expect(dm.usesFloorSeqOnJoin).toBe(false);

      const groupDm = getChannelCaps("group_dm", false);
      expect(groupDm.participating).toBe(true);
      expect(groupDm.supportsThreads).toBe(true);
      expect(groupDm.usesFloorSeqOnJoin).toBe(true);

      const wt = getChannelCaps("work_thread", false);
      expect(wt.participating).toBe(true);
      expect(wt.defaultNotificationLevel).toBe("mentions");
      expect(wt.supportsWorkAgentRole).toBe(true);
      expect(wt.usesFloorSeqOnJoin).toBe(false);
    });
  });

  async function seedKernelFixture(options?: { recursiveTriggers?: boolean }) {
    const setup = createMigratedDb();
    sqlite = setup.sqlite;
    if (options?.recursiveTriggers !== undefined) {
      sqlite.pragma(`recursive_triggers = ${options.recursiveTriggers ? "ON" : "OFF"}`);
    }
    const { db } = setup;
    const t0 = "2026-12-20T00:00:00.000Z";

    await db.insert(user).values([
      { id: "u_owner", name: "Owner", email: "owner@test.dev", discriminator: "1001", isBot: false },
      { id: "u_peer", name: "Peer", email: "peer@test.dev", discriminator: "1002", isBot: false },
      { id: "u_outsider", name: "Outsider", email: "out@test.dev", discriminator: "1003", isBot: false },
      { id: "b_owner", name: "OwnerBot", email: "obot@bot.dev", discriminator: "2001", isBot: true, ownerUserId: "u_owner" },
      { id: "b_peer", name: "PeerBot", email: "pbot@bot.dev", discriminator: "2002", isBot: true, ownerUserId: "u_peer" },
    ]).run();

    await db.insert(communityMachine).values({
      id: "m_1",
      userId: "u_owner",
      displayName: "dev-mac",
      hostname: "dev-mac.local",
      createdAt: t0,
    }).run();

    await db.insert(communityBotBinding).values([
      { userId: "b_owner", machineId: "m_1", runtime: "claude", isActive: true },
      { userId: "b_peer", machineId: "m_1", runtime: "claude", isActive: true },
    ]).run();

    await db.insert(communityServer).values({
      id: "srv_main",
      name: "KernelSrv",
      discriminator: "4570",
      ownerId: "u_owner",
      defaultNotificationLevel: "all",
      createdAt: t0,
    }).run();

    await db.insert(communityServerMember).values([
      { id: "sm_owner", serverId: "srv_main", userId: "u_owner", role: "owner", joinedAt: t0, hideMyBots: false, allowBotInPrivateWithoutOwner: false },
      { id: "sm_peer", serverId: "srv_main", userId: "u_peer", role: "member", joinedAt: t0, hideMyBots: true, allowBotInPrivateWithoutOwner: false },
      { id: "sm_b_owner", serverId: "srv_main", userId: "b_owner", role: "member", joinedAt: t0, hideMyBots: true, allowBotInPrivateWithoutOwner: false },
      { id: "sm_b_peer", serverId: "srv_main", userId: "b_peer", role: "member", joinedAt: t0, hideMyBots: true, allowBotInPrivateWithoutOwner: false },
    ]).run();

    await db.insert(communityCategory).values({
      id: "cat_priv",
      serverId: "srv_main",
      name: "Secret",
      position: 1,
      private: 1,
      creatorId: "u_owner",
    }).run();

    await db.insert(communityChannel).values([
      {
        id: "ch_pub",
        serverId: "srv_main",
        name: "general",
        type: "text",
        creatorId: "u_owner",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        createdAt: t0,
      },
      {
        id: "ch_ro_bot",
        serverId: "srv_main",
        name: "announcements",
        type: "text",
        creatorId: "u_owner",
        postingPolicy: "everyone",
        botDefaultPermission: "read",
        createdAt: t0,
      },
      {
        id: "ch_none_bot",
        serverId: "srv_main",
        name: "humans-only",
        type: "text",
        creatorId: "u_owner",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        createdAt: t0,
      },
      {
        id: "ch_priv",
        serverId: "srv_main",
        categoryId: "cat_priv",
        name: "vip",
        type: "text",
        creatorId: "u_owner",
        createdAt: t0,
      },
      {
        id: "ch_dm",
        serverId: null,
        name: null,
        type: "dm",
        creatorId: "u_owner",
        createdAt: t0,
      },
      {
        id: "ch_gdm",
        serverId: null,
        name: "Squad",
        type: "group_dm",
        creatorId: "u_owner",
        createdAt: t0,
      },
      {
        id: "ch_wt",
        serverId: null,
        name: "Kernel task",
        type: "work_thread",
        creatorId: "u_owner",
        createdAt: t0,
      },
    ]).run();

    await db.insert(communityChannelMember).values([
      { id: "cm_priv_bpeer", channelId: "ch_priv", userId: "b_peer", relation: "access", source: "added", addedAt: t0 },
      { id: "cm_dm_o", channelId: "ch_dm", userId: "u_owner", relation: "access", source: "added", addedAt: t0 },
      { id: "cm_dm_p", channelId: "ch_dm", userId: "u_peer", relation: "access", source: "added", addedAt: t0 },
      { id: "cm_gdm_o", channelId: "ch_gdm", userId: "u_owner", relation: "access", source: "added", addedAt: t0 },
      { id: "cm_gdm_p", channelId: "ch_gdm", userId: "u_peer", relation: "access", source: "added", addedAt: t0 },
      { id: "cm_wt_bo", channelId: "ch_wt", userId: "b_owner", relation: "access", source: "added", addedAt: t0 },
    ]).run();

    await db.insert(accountChannelCursor).values([
      { accountId: "u_owner", channelId: "ch_dm", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      { accountId: "u_peer", channelId: "ch_dm", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      { accountId: "u_owner", channelId: "ch_gdm", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      { accountId: "u_peer", channelId: "ch_gdm", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      { accountId: "u_owner", channelId: "ch_wt", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      { accountId: "b_owner", channelId: "ch_wt", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
    ]).onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: { participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
    }).run();

    await db.insert(communityFriendship).values({
      id: "fr_op",
      requesterId: "u_owner",
      addresseeId: "u_peer",
      status: "accepted",
      createdAt: t0,
      updatedAt: t0,
    }).run();

    return setup;
  }

  describe("resolveAndAuthorize", () => {
    it("resolves channel_id and canonical refs with exact ACL, hideMyBots, unattendedPrivate, readonly bot, DM, group_dm, thread, and work_thread semantics", async () => {
      const { db } = await seedKernelFixture();

      // Public text channel by ref
      const pubRes = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/general",
        accountId: "u_owner",
      });
      expect(pubRes.ok).toBe(true);
      if (pubRes.ok) {
        expect(pubRes.resolved.channel.id).toBe("ch_pub");
        expect(pubRes.resolved.canRead).toBe(true);
        expect(pubRes.resolved.canWrite).toBe(true);
        expect(pubRes.resolved.canManage).toBe(true);
        expect(pubRes.resolved.canonicalRef).toBe("/KernelSrv#4570/general");
      }

      // Visible bot (u_owner has hideMyBots=false) gets read-only on ch_ro_bot and 404 on ch_none_bot
      const visRo = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "ch_ro_bot", accountId: "b_owner" });
      expect(visRo.ok && visRo.resolved.canWrite).toBe(false);
      const visNone = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "ch_none_bot", accountId: "b_owner" });
      expect(visNone.ok).toBe(false);

      // Hidden bot (u_peer has hideMyBots=true) keeps read+write parity on ch_ro_bot and ch_none_bot
      const hidRo = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "ch_ro_bot", accountId: "b_peer" });
      expect(hidRo.ok && hidRo.resolved.isHiddenBot && hidRo.resolved.canWrite).toBe(true);
      const hidNone = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "ch_none_bot", accountId: "b_peer" });
      expect(hidNone.ok && hidNone.resolved.isHiddenBot && hidNone.resolved.canWrite).toBe(true);

      // Unattended private bot (b_peer has access row on ch_priv, but u_peer is NOT in ch_priv & allowBotInPrivateWithoutOwner=false) -> 403
      const unatt = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "ch_priv", accountId: "b_peer" });
      expect(unatt.ok).toBe(false);
      if (!unatt.ok) expect(unatt.status).toBe(403);

      // DM ref with communication checks (accepted friendship)
      const dmRef = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/.dm/Peer#1002",
        accountId: "u_owner",
        includeCommunicationChecks: true,
      });
      expect(dmRef.ok).toBe(true);
      if (dmRef.ok) {
        expect(dmRef.resolved.channel.id).toBe("ch_dm");
        expect(dmRef.resolved.dmOtherUserId).toBe("u_peer");
        expect(dmRef.resolved.dmAreFriends).toBe(true);
        expect(dmRef.resolved.canWrite).toBe(true);
      }

      // Group DM ref + WorkThread ref (owner & invited owner bot allowed, outsider denied)
      const gdmRef = await resolveAndAuthorize(db, { kind: "ref", ref: "/.group/ch_gdm", accountId: "u_peer" });
      expect(gdmRef.ok && gdmRef.resolved.channel.id === "ch_gdm").toBe(true);
      const wtOwner = await resolveAndAuthorize(db, { kind: "ref", ref: "/.work/ch_wt", accountId: "u_owner" });
      expect(wtOwner.ok && wtOwner.resolved.canManage).toBe(true);
      const wtBot = await resolveAndAuthorize(db, { kind: "ref", ref: "/.work/ch_wt", accountId: "b_owner" });
      expect(wtBot.ok && wtBot.resolved.canRead).toBe(true);
      const wtOut = await resolveAndAuthorize(db, { kind: "ref", ref: "/.work/ch_wt", accountId: "u_outsider" });
      expect(wtOut.ok).toBe(false);

      // Thread ref: thread_not_found before creation, resolves after creation (server + group_dm)
      const rootRes = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Root post",
      });
      expect(rootRes.kind).toBe("committed");
      const missingThread = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/general/#1",
        accountId: "u_owner",
      });
      expect(missingThread.ok).toBe(false);
      if (!missingThread.ok) expect(missingThread.code).toBe("thread_not_found");

      const rootId = rootRes.kind === "committed" ? rootRes.message.id : "";
      await db.insert(communityChannel).values({
        id: "th_pub_1",
        serverId: "srv_main",
        parentChannelId: "ch_pub",
        parentMessageId: rootId,
        name: "Side",
        type: "thread",
        creatorId: "u_owner",
      }).run();
      // P0-2 fail-closed: private channel thread ref MUST reject unauthorized callers with 403 BEFORE leaking thread_not_found/rootMessageId!
      const privRoot = await appendMessage(db, {
        channelId: "ch_priv",
        authorId: "u_owner",
        authorKind: "human",
        content: "Secret root",
      });
      expect(privRoot.kind).toBe("committed");
      const unauthPrivThreadRef = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/vip/#1",
        accountId: "u_peer",
      });
      expect(unauthPrivThreadRef.ok).toBe(false);
      if (!unauthPrivThreadRef.ok) {
        expect(unauthPrivThreadRef.status).toBe(403);
        expect(unauthPrivThreadRef.code).toBe("forbidden");
        expect(unauthPrivThreadRef.rootMessageId).toBeUndefined();
      }
      const unattBotPrivThreadRef = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/vip/#1",
        accountId: "b_peer",
      });
      expect(!unattBotPrivThreadRef.ok && unattBotPrivThreadRef.status === 403 && unattBotPrivThreadRef.code === "forbidden").toBe(true);
      // bot_default_permission='none' also fails closed BEFORE thread_not_found
      await appendMessage(db, { channelId: "ch_none_bot", authorId: "u_owner", authorKind: "human", content: "Humans only root" });
      const noneBotThreadRef = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/humans-only/#1",
        accountId: "b_owner",
      });
      expect(!noneBotThreadRef.ok && noneBotThreadRef.code === "not_found" && noneBotThreadRef.rootMessageId === undefined).toBe(true);

      const foundThread = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/KernelSrv#4570/general/#1",
        accountId: "u_owner",
      });
      expect(foundThread.ok && foundThread.resolved.channel.id === "th_pub_1" && foundThread.resolved.channel.isPrivate === false).toBe(true);

      // Group DM thread ref
      const gRoot = await appendMessage(db, {
        channelId: "ch_gdm",
        authorId: "u_owner",
        authorKind: "human",
        content: "Group root",
      });
      const gRootId = gRoot.kind === "committed" ? gRoot.message.id : "";
      const missingGThread = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/.group/ch_gdm/#1",
        accountId: "u_peer",
      });
      expect(!missingGThread.ok && missingGThread.code === "thread_not_found").toBe(true);
      await db.insert(communityChannel).values({
        id: "th_gdm_1",
        serverId: null,
        parentChannelId: "ch_gdm",
        parentMessageId: gRootId,
        name: "Group side",
        type: "thread",
        creatorId: "u_owner",
      }).run();
      const foundGThread = await resolveAndAuthorize(db, {
        kind: "ref",
        ref: "/.group/ch_gdm/#1",
        accountId: "u_peer",
      });
      expect(foundGThread.ok && foundGThread.resolved.channel.id === "th_gdm_1").toBe(true);

      // Self-DM ref lookup must fail-closed with 404 (never match caller's own DM row!)
      const selfDmRef = await resolveAndAuthorize(db, { kind: "ref", ref: "/.dm/Owner#0001", accountId: "u_owner" });
      expect(selfDmRef.ok).toBe(false);
      if (!selfDmRef.ok) expect(selfDmRef.status).toBe(404);

      // Invalid ref returns 400
      const invalid = await resolveAndAuthorize(db, { kind: "ref", ref: "bad-ref", accountId: "u_owner" });
      expect(!invalid.ok && invalid.status === 400 && invalid.code === "invalid_ref").toBe(true);
    });
  });

  describe("appendMessage, updateMessage, softDeleteKernelMessage, advanceCursor, and N <-> N+1 dual-write", () => {
    it("enforces client_nonce idempotency before alignment, PR #2305 system rule, participating has_unread, work_agent role, attachments, mentions, todos, and soft-delete recalc", async () => {
      const { db, sqlite: raw } = await seedKernelFixture();

      // Seed an attachment owned by u_owner
      await db.insert(communityAttachment).values({
        id: "att_1",
        uploaderId: "u_owner",
        r2Key: "k/att1",
        filename: "note.txt",
        uploadScope: "human",
      }).run();

      // 1. Append message #1 to DM (participating channel) with client_nonce, mention, attachment, question todo
      const m1 = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_owner",
        authorKind: "human",
        content: "Question for @peer",
        type: "question",
        clientNonce: "nonce-dm-1",
        expectedSeq: 0,
        attachmentIds: ["att_1"],
        mentions: [{ userId: "u_peer", kind: "mention" }],
        questionAssigneeUserIds: ["u_peer"],
      });
      expect(m1.kind).toBe("committed");
      if (m1.kind !== "committed") throw new Error("expected committed");
      expect(m1.message.seq).toBe(1);
      expect(m1.message.mentionIdsJson).toBe('["u_peer"]');
      expect(m1.channelHead.lastSeq).toBe(1);
      expect(m1.channelHead.lastVisibleSeq).toBe(1);
      expect(m1.channelHead.messageCount).toBe(1);
      expect(m1.readStateRevision).toBe(1);

      // Verify participating peer has_unread = 1 while author has_unread = 0 & read_seq = 1
      const dmCursors = await db
        .select()
        .from(accountChannelCursor)
        .where(eq(accountChannelCursor.channelId, "ch_dm"));
      const ownerCursor = dmCursors.find((c) => c.accountId === "u_owner");
      const peerCursor = dmCursors.find((c) => c.accountId === "u_peer");
      expect(ownerCursor?.readSeq).toBe(1);
      expect(ownerCursor?.hasUnread).toBe(0);
      expect(peerCursor?.hasUnread).toBe(1);

      // Verify community_question_todo & pure-kernel channel head + cursor
      const todos = await db.select().from(communityQuestionTodo).where(eq(communityQuestionTodo.messageId, m1.message.id));
      expect(todos.map((t) => t.userId)).toEqual(["u_peer"]);
      const dmHead = await db.select({ lastSeq: communityChannel.lastSeq, lastVisibleSeq: communityChannel.lastVisibleSeq }).from(communityChannel).where(eq(communityChannel.id, "ch_dm"));
      expect(dmHead[0]).toEqual({ lastSeq: 1, lastVisibleSeq: 1 });

      // 2. Idempotent client_nonce replay BEFORE alignment check (even with stale expectedSeq: 0 -> still replays!)
      const replay = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_owner",
        authorKind: "human",
        content: "Question for @peer",
        clientNonce: "nonce-dm-1",
        expectedSeq: 0,
      });
      expect(replay.kind).toBe("idempotent_replay");
      if (replay.kind === "idempotent_replay") expect(replay.message.id).toBe(m1.message.id);

      // Cross-channel nonce conflict
      const conflict = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Reused nonce elsewhere",
        clientNonce: "nonce-dm-1",
      });
      expect(conflict.kind).toBe("nonce_conflict");
      if (conflict.kind === "nonce_conflict") expect(conflict.existingChannelId).toBe("ch_dm");

      // Alignment mismatch on fresh nonce
      const unaligned = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_peer",
        authorKind: "human",
        content: "Stale seq",
        expectedSeq: 0,
      });
      expect(unaligned).toEqual({ kind: "unaligned", expectedSeq: 0, currentSeq: 1 });

      // 3. System message (PR #2305): advances last_seq ONLY, NEVER last_visible_seq / last_message_at / message_count
      const sysMsg = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_owner",
        authorKind: "human",
        content: "Call started",
        type: "system",
        advanceAuthorRead: false,
      });
      expect(sysMsg.kind).toBe("committed");
      if (sysMsg.kind === "committed") {
        expect(sysMsg.message.seq).toBe(2);
        expect(sysMsg.channelHead.lastSeq).toBe(2);
        expect(sysMsg.channelHead.lastVisibleSeq).toBe(1);
        expect(sysMsg.channelHead.lastMessageAt).toBe(m1.channelHead.lastMessageAt);
        expect(sysMsg.channelHead.messageCount).toBe(2);
      }

      // 4. WorkThread work_agent turn sets author_role = 'work_agent' AND marks owner's has_unread = 1
      await appendMessage(db, {
        channelId: "ch_wt",
        authorId: "u_owner",
        authorKind: "human",
        content: "Run tests",
      });
      const wtTurn = await appendMessage(db, {
        channelId: "ch_wt",
        authorId: "u_owner",
        authorKind: "bot",
        content: "All green",
        clientNonce: "srv:work-turn:turn-42",
        advanceAuthorRead: false,
      });
      expect(wtTurn.kind).toBe("committed");
      if (wtTurn.kind === "committed") {
        expect(wtTurn.message.authorRole).toBe("work_agent");
      }
      const wtOwnerCursor = raw
        .prepare("SELECT read_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'ch_wt'")
        .get() as { read_seq: number; has_unread: number };
      expect(wtOwnerCursor).toEqual({ read_seq: 1, has_unread: 1 });

      // 5. Public channel write is O(1): does NOT create or touch other members' cursors
      const pubM1 = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Broadcast to 50k",
      });
      expect(pubM1.kind).toBe("committed");
      const pubCursorCount = raw
        .prepare("SELECT COUNT(*) AS n FROM account_channel_cursor WHERE channel_id = 'ch_pub'")
        .get() as { n: number };
      expect(pubCursorCount.n).toBe(1); // Author cursor only!

      // 7. preserveReadStateWhenOtherUnread: reply to m1 while m3 is unread preserves peer's watermark
      const m3 = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_owner",
        authorKind: "human",
        content: "Second unread",
        mentions: [{ userId: "u_peer", kind: "mention" }],
      });
      expect(m3.kind).toBe("committed");
      const peerReply = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_peer",
        authorKind: "human",
        content: "Replying to m1",
        replyToId: m1.message.id,
        preserveReadStateWhenOtherUnread: {},
        markReplyMentionRead: true,
      });
      expect(peerReply.kind).toBe("committed");
      const peerAfterPreserve = raw
        .prepare("SELECT read_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'ch_dm'")
        .get() as { read_seq: number; has_unread: number };
      expect(peerAfterPreserve.read_seq).toBe(0); // Preserved because m3 is still unread!

      // 8. softDeleteMessage recalculates last_visible_seq, last_message_at, message_count, and clears has_unread on tail delete
      const m4Id = peerReply.kind === "committed" ? peerReply.message.id : "";
      const delM4 = await softDeleteMessage(db, { messageId: m4Id, channelId: "ch_dm" });
      expect(delM4).not.toBeNull();
      const dmHeadAfterDel = raw
        .prepare("SELECT last_visible_seq FROM community_channel WHERE id = 'ch_dm'")
        .get() as { last_visible_seq: number };
      expect(dmHeadAfterDel.last_visible_seq).toBe(3); // Fell back to m3!

      // Cross-user readable attachment reuse (exercises verifyAttachmentsReadable foreign attachment branch)
      const peerReuse = await appendMessage(db, {
        channelId: "ch_dm",
        authorId: "u_peer",
        authorKind: "human",
        content: "Reusing owner's attachment from DM",
        attachmentIds: ["att_1"],
      });
      expect(peerReuse.kind).toBe("committed");

      // 9. N <-> N+1 dual-write equivalence: legacy createMessage interleaved with kernel appendMessage
      const legacyMsg = await createMessage(db, {
        channelId: "ch_pub",
        authorId: "u_peer",
        authorKind: "human",
        content: "Written by N worker",
      });
      expect(legacyMsg.seq).toBe(2);
      const kernelNext = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Written by N+1 worker",
      });
      expect(kernelNext.kind).toBe("committed");
      if (kernelNext.kind === "committed") {
        expect(kernelNext.message.seq).toBe(3);
        expect(kernelNext.channelHead.lastSeq).toBe(3);
      }
      const seqRow = raw
        .prepare("SELECT last_seq FROM community_channel WHERE id = 'ch_pub'")
        .get() as { last_seq: number };
      expect(seqRow.last_seq).toBe(3);
    });

    it("advanceCursor unifies human & bot 1-wave advance, protects partial ack, clears zombie bot mentions, and preserves full_sync_revision", async () => {
      const { db, sqlite: raw } = await seedKernelFixture();

      // Seed a thread with 3 messages + bot & human mentions on seq 1 and seq 3
      await db.insert(communityChannel).values({
        id: "th_ack",
        serverId: "srv_main",
        parentChannelId: "ch_pub",
        name: "Ack thread",
        type: "thread",
        creatorId: "u_owner",
      }).run();

      const m1 = await appendMessage(db, {
        channelId: "th_ack",
        authorId: "u_owner",
        authorKind: "human",
        content: "msg 1 @peer @obot",
        participants: [
          { userId: "u_peer", source: "mention", floorSeq: 0 },
          { userId: "b_owner", source: "mention", floorSeq: 0 },
        ],
        mentions: [
          { userId: "u_peer", kind: "mention" },
          { userId: "b_owner", kind: "mention" },
        ],
      });
      const m2 = await appendMessage(db, {
        channelId: "th_ack",
        authorId: "u_owner",
        authorKind: "human",
        content: "msg 2",
      });
      const m3 = await appendMessage(db, {
        channelId: "th_ack",
        authorId: "u_owner",
        authorKind: "human",
        content: "msg 3 @peer @obot",
        mentions: [
          { userId: "u_peer", kind: "mention" },
          { userId: "b_owner", kind: "mention" },
        ],
      });
      expect(m1.kind === "committed" && m2.kind === "committed" && m3.kind === "committed").toBe(true);

      // Seed existing human full_sync_revision = 3 to prove advanceCursor preserves it!
      await db.insert(communityReadStateRevision).values({
        userId: "u_peer",
        revision: 5,
        fullSyncRevision: 3,
      }).run();

      // Partial ack by human at seq 1 (last_visible_seq = 3): has_unread MUST stay true!
      // participating is derived directly from community_channel.type in SQL (P1-7)!
      const hPartial = await advanceCursor(db, "u_peer", "th_ack", 1, { actorKind: "human" });
      expect(hPartial).toMatchObject({
        found: true,
        advanced: true,
        changed: true,
        revision: 6,
        readSeq: 1,
        hasUnread: true,
      });
      const revRow = raw
        .prepare("SELECT revision, full_sync_revision FROM community_read_state_revision WHERE user_id = 'u_peer'")
        .get() as { revision: number; full_sync_revision: number };
      expect(revRow).toEqual({ revision: 6, full_sync_revision: 3 });

      // Mention at seq 1 is read=1, mention at seq 3 is still read=0
      const peerMentionsAfter1 = await db
        .select({ seq: communityMention.messageSeq, read: communityMention.read })
        .from(communityMention)
        .where(eq(communityMention.userId, "u_peer"));
      expect(peerMentionsAfter1.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))).toEqual([
        { seq: 1, read: 1 },
        { seq: 3, read: 0 },
      ]);

      // Full ack by human at seq 3 -> clears has_unread = false & clears seq 3 mention
      const hFull = await advanceCursor(db, "u_peer", "th_ack", 3, { actorKind: "human" });
      expect(hFull).toMatchObject({
        found: true,
        advanced: true,
        changed: true,
        revision: 7,
        readSeq: 3,
        hasUnread: false,
      });
      const peerCursorAfterFull = raw
        .prepare("SELECT read_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_ack'")
        .get() as { read_seq: number; has_unread: number };
      expect(peerCursorAfterFull).toEqual({ read_seq: 3, has_unread: 0 });

      // Re-acking older seq 2 is monotonic no-op (never regresses!)
      const hRegress = await advanceCursor(db, "u_peer", "th_ack", 2, { actorKind: "human" });
      expect(hRegress).toMatchObject({
        found: true,
        advanced: false,
        changed: false,
        readSeq: 3,
        hasUnread: false,
      });

      // Bot partial ack at seq 1 -> clears seq 1 bot mention, keeps has_unread = true, does NOT bump human revision table
      const bPartial = await advanceCursor(db, "b_owner", "th_ack", 1, { actorKind: "bot" });
      expect(bPartial).toMatchObject({
        found: true,
        advanced: true,
        changed: true,
        readSeq: 1,
        hasUnread: true,
      });
      // Bot full ack at seq 3 -> clears ALL bot mentions (kills zombie bot mentions!) and clears has_unread = false
      const bFull = await advanceCursor(db, "b_owner", "th_ack", 3, { actorKind: "bot" });
      expect(bFull).toMatchObject({
        found: true,
        advanced: true,
        changed: true,
        readSeq: 3,
        hasUnread: false,
      });
      const botUnreadMentions = raw
        .prepare("SELECT COUNT(*) AS n FROM community_mention WHERE user_id = 'b_owner' AND read = 0")
        .get() as { n: number };
      expect(botUnreadMentions.n).toBe(0);

      // Nonexistent seq returns found: false with zero mutations
      const missing = await advanceCursor(db, "u_peer", "th_ack", 99, { actorKind: "human" });
      expect(missing.found).toBe(false);
      expect(missing.advanced).toBe(false);

      // Invalid seq <= 0 returns found: false
      const zeroSeq = await advanceCursor(db, "u_peer", "th_ack", 0, { actorKind: "human" });
      expect(zeroSeq.found).toBe(false);
    });

    it("covers all Phase 1 R2 + Phase 3 pure-kernel regressions (atomic last_seq CAS, bot human-attachment reuse, client_nonce race, read_seq=0 preserve, bot mention clear, 12-table softDelete + floor_seq, forumThread + authorProfile)", async () => {
      const { db, sqlite: raw } = await seedKernelFixture();

      // Atomic last_seq increment directly on community_channel (zero legacy community_message_seq table)
      raw.prepare("UPDATE community_channel SET last_seq = 5, last_visible_seq = 5 WHERE id = 'ch_pub'").run();
      const reconciled = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "After head bump",
        includeAuthorProfile: true,
      });
      expect(reconciled.kind).toBe("committed");
      if (reconciled.kind === "committed") {
        expect(reconciled.message.seq).toBe(6);
        expect(reconciled.authorProfile?.name).toBe("Owner");
      }
      expect(raw.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'ch_pub'").get()).toEqual({ last_seq: 6, last_visible_seq: 6 });

      const nextPure = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Pure kernel CAS write",
        expectedSeq: 6,
      });
      expect(nextPure.kind).toBe("committed");
      if (nextPure.kind === "committed") expect(nextPure.message.seq).toBe(7);

      // P0-4: Bot can reuse/forward a human-uploaded attachment from a readable non-DM channel,
      // while reusing a human attachment from another DM is rejected!
      await db.insert(communityAttachment).values([
        { id: "att_pub_h", uploaderId: "u_owner", r2Key: "k/pub", filename: "pub.png", uploadScope: "human" },
        { id: "att_dm_h", uploaderId: "u_owner", r2Key: "k/dm", filename: "dm.png", uploadScope: "human" },
      ]).run();
      await appendMessage(db, { channelId: "ch_pub", authorId: "u_owner", authorKind: "human", content: "pub att", attachmentIds: ["att_pub_h"] });
      await appendMessage(db, { channelId: "ch_dm", authorId: "u_owner", authorKind: "human", content: "dm att", attachmentIds: ["att_dm_h"] });
      const botReusePub = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "b_owner",
        authorKind: "bot",
        content: "Bot forwarding public human attachment",
        attachmentIds: ["att_pub_h"],
      });
      expect(botReusePub.kind).toBe("committed");
      await expect(
        appendMessage(db, {
          channelId: "ch_pub",
          authorId: "b_owner",
          authorKind: "bot",
          content: "Bot trying to leak DM attachment",
          attachmentIds: ["att_dm_h"],
        }),
      ).rejects.toThrow();

      // P1-5a: Bot appendMessage clears bot's own unread channel mentions (read=1)
      await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Hey @OwnerBot",
        mentions: [{ userId: "b_owner", kind: "mention" }],
      });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_mention WHERE user_id = 'b_owner' AND channel_id = 'ch_pub' AND read = 0").get()).toEqual({ n: 1 });
      await appendMessage(db, { channelId: "ch_pub", authorId: "b_owner", authorKind: "bot", content: "On it!" });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_mention WHERE user_id = 'b_owner' AND channel_id = 'ch_pub' AND read = 0").get()).toEqual({ n: 0 });

      // P1-5b: preserveReadStateWhenOtherUnread with read_seq = 0 cursor row MUST respect joinedAt (not pre-join history!)
      raw.prepare("UPDATE community_server_member SET joined_at = '2099-01-01T00:00:00.000Z' WHERE server_id = 'srv_main' AND user_id = 'u_peer'").run();
      raw.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev) VALUES ('u_peer', 'ch_pub', 0, 0, 0, 0, 0)").run();
      const postJoinMsg = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Post-join question",
        now: "2099-01-01T01:00:00.000Z",
      });
      const postJoinId = postJoinMsg.kind === "committed" ? postJoinMsg.message.id : "";
      const peerReplyPostJoin = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_peer",
        authorKind: "human",
        content: "Reply to only post-join msg",
        replyToId: postJoinId,
        preserveReadStateWhenOtherUnread: { serverId: "srv_main" },
        now: "2099-01-01T01:01:00.000Z",
      });
      expect(peerReplyPostJoin.kind).toBe("committed");
      const peerPubCursor = raw.prepare("SELECT read_seq FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").get() as { read_seq: number };
      expect(peerPubCursor.read_seq).toBe(peerReplyPostJoin.kind === "committed" ? peerReplyPostJoin.message.seq : -1);

      // P2-3: forumThread atomic creation, work-thread approval card infers author_role='work_agent', silent NO_REPLY skips has_unread=1
      await db.insert(communityChannel).values({ id: "ch_forum_k", serverId: "srv_main", name: "board", type: "forum", creatorId: "u_owner" }).run();
      const forumPost = await appendMessage(db, {
        channelId: "ch_forum_k",
        authorId: "u_owner",
        authorKind: "human",
        content: "New RFC",
        forumThread: { id: "th_rfc", serverId: "srv_main", name: "New RFC" },
      });
      expect(forumPost.kind === "committed" && forumPost.createdThread?.id === "th_rfc").toBe(true);

      await appendMessage(db, { channelId: "ch_wt", authorId: "u_owner", authorKind: "human", content: "Start" });
      const silentTurn = await appendMessage(db, {
        channelId: "ch_wt",
        authorId: "u_owner",
        authorKind: "bot",
        content: "NO_REPLY",
        clientNonce: "srv:work-turn:silent-1",
        advanceAuthorRead: false,
      });
      expect(silentTurn.kind).toBe("committed");
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'ch_wt'").get()).toEqual({ has_unread: 0 });
      const approvalTurn = await appendMessage(db, {
        channelId: "ch_wt",
        authorId: "u_owner",
        authorKind: "bot",
        content: "Approve bot",
        type: "bot_creation_request",
        advanceAuthorRead: false,
      });
      expect(approvalTurn.kind === "committed" && approvalTurn.message.authorRole === "work_agent").toBe(true);
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'ch_wt'").get()).toEqual({ has_unread: 1 });

      // P0-3: softDeleteKernelMessage cleans all 12 FK child tables (approval requests + child thread), bumps revision + full_sync_revision (including threadMentionHumans!), and uses MAX(read_seq, floor_seq) for has_unread!
      const openerMsg = await appendMessage(db, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Opener with approvals & child thread",
        mentions: [{ userId: "u_peer", kind: "mention" }],
      });
      const openerId = openerMsg.kind === "committed" ? openerMsg.message.id : "";
      await db.insert(communityChannel).values({ id: "th_doomed", serverId: "srv_main", parentChannelId: "ch_pub", parentMessageId: openerId, name: "Doomed", type: "thread", creatorId: "u_owner" }).run();
      await db.insert(accountChannelCursor).values({ accountId: "u_peer", channelId: "th_doomed", participating: 1, floorSeq: 0, readSeq: 1, hasUnread: 0, updatedRev: 0 }).run();
      await appendMessage(db, {
        channelId: "th_doomed",
        authorId: "u_owner",
        authorKind: "human",
        content: "Mention inside doomed thread",
        mentions: [{ userId: "u_outsider", kind: "mention" }],
      });
      raw.prepare("INSERT INTO community_bot_creation_request (id, requester_id, owner_id, channel_id, message_id, bots, status, created_at) VALUES ('bcr_1', 'b_owner', 'u_owner', 'ch_pub', ?, '[]', 'pending', '2026-12-22T00:00:00.000Z')").run(openerId);
      raw.prepare("INSERT INTO community_bot_trigger_request (id, requester_id, owner_id, channel_id, message_id, spec, status, created_at) VALUES ('btr_1', 'b_owner', 'u_owner', 'ch_pub', ?, '{}', 'pending', '2026-12-22T00:00:00.000Z')").run(openerId);
      raw.prepare("INSERT INTO community_server_setup_request (id, requester_id, owner_id, channel_id, message_id, spec, status, created_at) VALUES ('ssr_1', 'b_owner', 'u_owner', 'ch_pub', ?, '{}', 'pending', '2026-12-22T00:00:00.000Z')").run(openerId);

      const delOpener = await softDeleteMessage(db, { messageId: openerId, channelId: "ch_pub" });
      expect(delOpener.deleted).toBe(true);
      expect(delOpener.deletedThreadId).toBe("th_doomed");
      expect(delOpener.readStateRevisions.some((r) => r.userId === "u_peer")).toBe(true);
      expect(delOpener.readStateRevisions.some((r) => r.userId === "u_outsider")).toBe(true);
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_bot_creation_request WHERE message_id = ?").get(openerId)).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_bot_trigger_request WHERE message_id = ?").get(openerId)).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_server_setup_request WHERE message_id = ?").get(openerId)).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM community_channel WHERE id = 'th_doomed'").get()).toEqual({ n: 0 });
      const peerRevAfterThreadDel = raw.prepare("SELECT revision, full_sync_revision FROM community_read_state_revision WHERE user_id = 'u_peer'").get() as { revision: number; full_sync_revision: number };
      expect(peerRevAfterThreadDel.full_sync_revision).toBe(peerRevAfterThreadDel.revision);

      // P0-3 floor_seq clear: participant joined at floor_seq = 1 with read_seq = 0; deleting seq 2 clears has_unread -> 0!
      await db.insert(communityChannel).values({ id: "th_floor", serverId: "srv_main", parentChannelId: "ch_pub", name: "Floor", type: "thread", creatorId: "u_owner" }).run();
      await appendMessage(db, { channelId: "th_floor", authorId: "u_owner", authorKind: "human", content: "seq 1" });
      const seq2 = await appendMessage(db, {
        channelId: "th_floor",
        authorId: "u_owner",
        authorKind: "human",
        content: "seq 2",
        participants: [{ userId: "u_peer", source: "mention", floorSeq: 1 }],
      });
      expect(raw.prepare("SELECT has_unread, floor_seq, read_seq FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_floor'").get()).toEqual({ has_unread: 1, floor_seq: 1, read_seq: 0 });
      await softDeleteMessage(db, { messageId: seq2.kind === "committed" ? seq2.message.id : "", channelId: "th_floor" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_floor'").get()).toEqual({ has_unread: 0 });

      // P1-4: Concurrent client_nonce race — UNIQUE constraint violation caught & mapped cleanly to idempotent_replay (same channel) or nonce_conflict (cross-channel)
      const raceNonce = "race-nonce-1";
      const origBatch = db.batch.bind(db);
      let injected = false;
      const racingDb = Object.create(db) as typeof db;
      racingDb.batch = (async (...args: Parameters<typeof db.batch>) => {
        if (!injected) {
          injected = true;
          await appendMessage(db, { channelId: "ch_pub", authorId: "u_owner", authorKind: "human", content: "Winner", clientNonce: raceNonce });
        }
        return origBatch(...args);
      }) as typeof db.batch;
      const sameChRace = await appendMessage(racingDb, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Loser same channel",
        clientNonce: raceNonce,
      });
      expect(sameChRace.kind).toBe("idempotent_replay");
      expect(sameChRace.kind === "idempotent_replay" ? sameChRace.message.content : "").toBe("Winner");

      const raceNonceCross = "race-nonce-cross";
      let injectedCross = false;
      const racingCrossDb = Object.create(db) as typeof db;
      racingCrossDb.batch = (async (...args: Parameters<typeof db.batch>) => {
        if (!injectedCross) {
          injectedCross = true;
          await appendMessage(db, { channelId: "ch_dm", authorId: "u_owner", authorKind: "human", content: "Winner DM", clientNonce: raceNonceCross });
        }
        return origBatch(...args);
      }) as typeof db.batch;
      const crossChRace = await appendMessage(racingCrossDb, {
        channelId: "ch_pub",
        authorId: "u_owner",
        authorKind: "human",
        content: "Loser pub channel",
        clientNonce: raceNonceCross,
      });
      expect(crossChRace.kind).toBe("nonce_conflict");
      expect(crossChRace.kind === "nonce_conflict" ? crossChRace.existingChannelId : "").toBe("ch_dm");
    });

    it("lists simultaneous all-level and mentions-level unread forum openers via runBatchDynamic with unique child_* SQL aliases", async () => {
      const { db } = await seedKernelFixture();
      await db.insert(communityChannel).values([
        { id: "ch_forum_all", serverId: "srv_main", name: "all-forum", type: "forum", creatorId: "u_owner" },
        { id: "ch_forum_mentions", serverId: "srv_main", name: "mentions-forum", type: "forum", creatorId: "u_owner" },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_forum_all", userId: "u_peer", channelId: "ch_forum_all", level: "all" },
        { id: "ns_forum_mentions", userId: "u_peer", channelId: "ch_forum_mentions", level: "mentions" },
      ]).run();

      const allOpener = await appendMessage(db, {
        channelId: "ch_forum_all",
        authorId: "u_owner",
        authorKind: "human",
        content: "All-forum opener",
        forumThread: { id: "th_forum_all_1", serverId: "srv_main", name: "All-forum opener" },
      });
      const mentionOpener = await appendMessage(db, {
        channelId: "ch_forum_mentions",
        authorId: "u_owner",
        authorKind: "human",
        content: "Mentions-forum opener @Peer",
        mentions: [{ userId: "u_peer", kind: "mention" }],
        forumThread: { id: "th_forum_mentions_1", serverId: "srv_main", name: "Mentions-forum opener" },
      });
      expect(allOpener.kind).toBe("committed");
      expect(mentionOpener.kind).toBe("committed");

      const openers = await listUnreadForumOpeners(
        db,
        "u_peer",
        ["ch_forum_all", "ch_forum_mentions"],
        { limit: 20, includeChildChannel: true },
      );
      expect(openers.map((row) => row.forumChannelId).sort()).toEqual([
        "ch_forum_all",
        "ch_forum_mentions",
      ]);
      expect(openers.every((row) => row.childChannel?.createdAt != null && row.createdAt != null)).toBe(true);

      // P1-2 regression: deleteForumPost recalculates community_channel.last_visible_seq cleanly
      const allOpener2 = await appendMessage(db, {
        channelId: "ch_forum_all",
        authorId: "u_owner",
        authorKind: "human",
        content: "Second opener",
        forumThread: { id: "th_forum_all_2", serverId: "srv_main", name: "Second opener" },
      });
      expect(allOpener2.kind).toBe("committed");
      const opener2Id = allOpener2.kind === "committed" ? allOpener2.message.id : "";
      const opener2Seq = allOpener2.kind === "committed" ? allOpener2.message.seq : 0;
      expect(opener2Seq).toBe(2);
      const delPost = await deleteForumPost(db, {
        openerId: opener2Id,
        openerSeq: opener2Seq,
        forumChannelId: "ch_forum_all",
        childChannelId: "th_forum_all_2",
      });
      expect(delPost.deleted).toBe(true);
      const [forumHead] = await db
        .select({ lastSeq: communityChannel.lastSeq, lastVisibleSeq: communityChannel.lastVisibleSeq })
        .from(communityChannel)
        .where(eq(communityChannel.id, "ch_forum_all"));
      expect(forumHead).toEqual({ lastSeq: 2, lastVisibleSeq: 1 });
    });

    it("R2 regressions: N<->N+1 bridge, P0-2 participating isolation, P1-1 group_dm thread canManage, P1-4/P1-5 leave+floor_seq, P1-7 ghost has_unread, and P2-1 aligned nonce replay", async () => {
      const { db, sqlite: raw } = await seedKernelFixture();

      // [P0-1] Bidirectional v0.1.113 <-> v0.1.114 rolling bridge triggers
      await db.insert(communityChannel).values({ id: "ch_bridge", serverId: "srv_main", name: "bridge", type: "text", creatorId: "u_owner", lastSeq: 10, lastVisibleSeq: 10 }).run();
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('ch_bridge', 10)").run();
      // Simulate v0.1.113 bumping community_message_seq 10 -> 11 and inserting visible message seq 11
      raw.prepare("UPDATE community_message_seq SET next_seq = 11 WHERE channel_id = 'ch_bridge'").run();
      raw.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_legacy_11', 'u_owner', 'from v0.1.113', '2026-12-22T00:00:00.000Z', 'ch_bridge', 11)").run();
      expect(raw.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'ch_bridge'").get()).toEqual({ last_seq: 11, last_visible_seq: 11 });
      // New v0.1.114 appendMessage cleanly claims seq 12 and updates BOTH tables (0 UNIQUE conflict!)
      const m12 = await appendMessage(db, { channelId: "ch_bridge", authorId: "u_owner", authorKind: "human", content: "from v0.1.114" });
      expect(m12.kind === "committed" && m12.message.seq === 12).toBe(true);
      expect(raw.prepare("SELECT next_seq FROM community_message_seq WHERE channel_id = 'ch_bridge'").get()).toEqual({ next_seq: 12 });
      // New advanceCursor propagates to community_read_state (rollback-safe) and retry does not double-bump revision!
      const adv1 = await advanceCursor(db, "u_peer", "ch_bridge", 12, { actorKind: "human" });
      expect(adv1.changed).toBe(true);
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_bridge'").get()).toEqual({
        last_read_seq: 12,
        last_read_message_id: m12.kind === "committed" ? m12.message.id : "",
      });
      const advRetry = await advanceCursor(db, "u_peer", "ch_bridge", 12, { actorKind: "human" });
      expect(advRetry.changed).toBe(false);
      expect(advRetry.revision).toBe(adv1.revision);

      // [P0-2] Reading/acking/read-all on an unjoined public thread NEVER sets participating = 1
      await db.insert(communityChannel).values({ id: "th_public_unjoined", serverId: "srv_main", parentChannelId: "ch_pub", name: "Public Thread", type: "thread", creatorId: "u_owner" }).run();
      const thMsg1 = await appendMessage(db, { channelId: "th_public_unjoined", authorId: "u_owner", authorKind: "human", content: "first" });
      expect(thMsg1.kind).toBe("committed");
      await advanceCursor(db, "u_peer", "th_public_unjoined", 1, { actorKind: "human" });
      expect(raw.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_public_unjoined'").get()).toEqual({ participating: 0, has_unread: 0 });
      await advanceCursor(db, "b_owner", "th_public_unjoined", 1, { actorKind: "bot" });
      expect(raw.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'b_owner' AND channel_id = 'th_public_unjoined'").get()).toEqual({ participating: 0, has_unread: 0 });
      const readAllIds = await discoverVisibleChannelIdsForUser(db, "u_peer", { onlyParticipatingThreads: true });
      expect(readAllIds).not.toContain("th_public_unjoined");
      await markManyKernelCursorsBuilder(db, "u_outsider", [{ id: thMsg1.kind === "committed" ? thMsg1.message.id : "", channelId: "th_public_unjoined", createdAt: "2026-12-22T00:00:00.000Z", seq: 1 }]);
      expect(raw.prepare("SELECT participating FROM account_channel_cursor WHERE account_id = 'u_outsider' AND channel_id = 'th_public_unjoined'").get()).toEqual({ participating: 0 });
      // Legacy v0.1.113 INSERT INTO community_read_state on unjoined thread also keeps participating = 0!
      raw.prepare("INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq, revision) VALUES ('legacy_rs_unjoined', 'b_peer', 'th_public_unjoined', '2026-12-22T00:00:00.000Z', ?, 1, 0)").run(thMsg1.kind === "committed" ? thMsg1.message.id : "");
      expect(raw.prepare("SELECT participating FROM account_channel_cursor WHERE account_id = 'b_peer' AND channel_id = 'th_public_unjoined'").get()).toEqual({ participating: 0 });

      // [P1-1] Group DM side-thread canManage checks group_dm anchor creator + !isBot
      await db.insert(communityChannel).values([
        { id: "gdm_mgr", serverId: null, name: "Crew", type: "group_dm", creatorId: "u_owner" },
        { id: "gdm_th_peer", serverId: null, parentChannelId: "gdm_mgr", name: "Peer thread", type: "thread", creatorId: "u_peer" },
        { id: "gdm_th_bot", serverId: null, parentChannelId: "gdm_mgr", name: "Bot thread", type: "thread", creatorId: "b_owner" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { channelId: "gdm_mgr", userId: "u_owner", relation: "access", source: "added" },
        { channelId: "gdm_mgr", userId: "u_peer", relation: "access", source: "added" },
        { channelId: "gdm_mgr", userId: "b_owner", relation: "access", source: "added" },
      ]).run();
      const ownerAuth = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "gdm_th_peer", accountId: "u_owner" });
      const peerAuth = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "gdm_th_peer", accountId: "u_peer" });
      const botAuth = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "gdm_th_bot", accountId: "b_owner" });
      expect(ownerAuth.ok && ownerAuth.resolved.canManage).toBe(true);
      expect(peerAuth.ok && peerAuth.resolved.canManage).toBe(false);
      expect(botAuth.ok && botAuth.resolved.canManage).toBe(false);

      // [P1-4] + [P1-5] Leaving group_dm deactivates participating=0, re-adding atomically sets fresh floor_seq
      await db.insert(accountChannelCursor).values({ accountId: "u_peer", channelId: "gdm_mgr", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 }).onConflictDoUpdate({
        target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
        set: { participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
      }).run();
      const rmRes = await deleteChannelMemberAndChildParticipants(db, "gdm_mgr", "u_peer");
      expect(rmRes.status).toBe("removed");
      expect(raw.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'gdm_mgr'").get()).toEqual({ participating: 0, has_unread: 0 });
      await appendMessage(db, { channelId: "gdm_mgr", authorId: "u_owner", authorKind: "human", content: "While peer away" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'gdm_mgr'").get()).toEqual({ has_unread: 0 });
      await addGroupDmMembers(db, { channelId: "gdm_mgr", userIds: ["u_peer"], inviterId: "u_owner" });
      expect(raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'gdm_mgr'").get()).toEqual({ participating: 1, floor_seq: 1, has_unread: 0 });
      expect(await listEligibleUnreadGroupDms(db, "u_peer", { groupDmChannelIds: ["gdm_mgr"] })).toEqual([]);

      // [P1-7] Partial read leaving only self-authored messages clears has_unread -> 0
      await db.insert(communityChannel).values({ id: "dm_partial", serverId: null, name: null, type: "dm" }).run();
      await db.insert(accountChannelCursor).values([
        { accountId: "u_owner", channelId: "dm_partial", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
        { accountId: "u_peer", channelId: "dm_partial", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0 },
      ]).run();
      const d1 = await appendMessage(db, { channelId: "dm_partial", authorId: "u_owner", authorKind: "human", content: "m1" });
      const d2 = await appendMessage(db, { channelId: "dm_partial", authorId: "u_peer", authorKind: "human", content: "m2", advanceAuthorRead: false });
      expect(d1.kind === "committed" && d2.kind === "committed").toBe(true);
      await advanceCursor(db, "u_peer", "dm_partial", 1, { actorKind: "human" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'dm_partial'").get()).toEqual({ has_unread: 0 });

      // [P2-1] Concurrent aligned retry loser (expectedSeq + clientNonce) returns idempotent_replay
      await db.insert(communityChannel).values({ id: "ch_aligned_race", serverId: "srv_main", name: "aligned-race", type: "text", creatorId: "u_owner" }).run();
      const origAlignedBatch = db.batch.bind(db);
      let injectedAligned = false;
      const racingAlignedDb = Object.create(db) as typeof db;
      racingAlignedDb.batch = (async (...args: Parameters<typeof db.batch>) => {
        if (!injectedAligned) {
          injectedAligned = true;
          await appendMessage(db, { channelId: "ch_aligned_race", authorId: "b_owner", authorKind: "bot", content: "Aligned winner", clientNonce: "aligned-race-1", expectedSeq: 0 });
        }
        return origAlignedBatch(...args);
      }) as typeof db.batch;
      const alignedLoser = await appendMessage(racingAlignedDb, {
        channelId: "ch_aligned_race",
        authorId: "b_owner",
        authorKind: "bot",
        content: "Aligned loser",
        clientNonce: "aligned-race-1",
        expectedSeq: 0,
      });
      expect(alignedLoser.kind).toBe("idempotent_replay");

      // [P0-1] Non-aligned UNIQUE(channel_id, seq) collision reconciles last_seq and commits cleanly on retry
      raw.prepare("UPDATE community_channel SET last_seq = 0 WHERE id = 'ch_aligned_race'").run();
      const recovered = await appendMessage(db, {
        channelId: "ch_aligned_race",
        authorId: "u_owner",
        authorKind: "human",
        content: "Recovered after stale last_seq",
      });
      expect(recovered.kind).toBe("committed");
      if (recovered.kind === "committed") {
        expect(recovered.message.seq).toBe(2);
      }
    });

    it("R3 regressions: full 0168 rolling bridge, floor_seq symmetry, archived forum post, bulk ack self-tail, group_dm removed-creator attachment ACL, and bot group_dm canManage", async () => {
      const { db, sqlite: raw } = await seedKernelFixture();

      // [P0-1] v0.1.113 -> v0.1.114 bridge: thread creation, notify member join/leave, message insert, work_thread create + turn, soft/hard delete
      const bridgeRoot = await appendMessage(db, { channelId: "ch_pub", authorId: "u_owner", authorKind: "human", content: "Legacy bridge opener" });
      const bridgeRootId = bridgeRoot.kind === "committed" ? bridgeRoot.message.id : "";
      raw.prepare(
        "INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at) VALUES ('th_legacy_bridge', 'srv_main', 'ch_pub', ?, 'Legacy Thread', 'thread', 'u_owner', '2026-12-22T00:00:00.000Z')",
      ).run(bridgeRootId);
      raw.prepare(
        "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('ccm_leg_1', 'th_legacy_bridge', 'u_peer', 'notify', 'added', '2026-12-22T00:00:00.000Z'), ('ccm_leg_2', 'th_legacy_bridge', 'b_owner', 'notify', 'added', '2026-12-22T00:00:00.000Z')",
      ).run();
      expect(
        raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get(),
      ).toEqual({ participating: 1, floor_seq: 0, has_unread: 0 });
      // v0.1.113 posts a message via community_message_seq + community_message + last_message_at
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('th_legacy_bridge', 1)").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_leg_th_1', 'u_owner', 'Hello from v0.1.113', '2099-01-01T00:01:00.000Z', 'th_legacy_bridge', 1)",
      ).run();
      raw.prepare("UPDATE community_channel SET last_message_at = '2099-01-01T00:01:00.000Z', message_count = 1 WHERE id = 'th_legacy_bridge'").run();
      expect(
        raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get(),
      ).toEqual({ has_unread: 1 });
      const peerAttn = await getAccountAttentionProjection(db, "u_peer");
      expect(peerAttn.scopes.some((s) => s.channelId === "th_legacy_bridge")).toBe(true);
      const botUnread = await listUnreadMessagesForAgent(db, "b_owner", { limit: 20 });
      expect(botUnread.some((m) => m.channelId === "th_legacy_bridge")).toBe(true);
      // v0.1.113 soft-delete & hard-delete recalculate last_visible_seq and clear has_unread -> 0
      raw.prepare("UPDATE community_message SET deleted_at = '2026-12-22T00:02:00.000Z' WHERE id = 'm_leg_th_1'").run();
      expect(raw.prepare("SELECT last_visible_seq FROM community_channel WHERE id = 'th_legacy_bridge'").get()).toEqual({ last_visible_seq: 0 });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get()).toEqual({ has_unread: 0 });
      raw.prepare("UPDATE community_message_seq SET next_seq = 2 WHERE channel_id = 'th_legacy_bridge'").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_leg_th_2', 'u_owner', 'Second legacy', '2026-12-22T00:03:00.000Z', 'th_legacy_bridge', 2)",
      ).run();
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get()).toEqual({ has_unread: 1 });
      raw.prepare("DELETE FROM community_message WHERE id = 'm_leg_th_2'").run();
      expect(raw.prepare("SELECT last_visible_seq FROM community_channel WHERE id = 'th_legacy_bridge'").get()).toEqual({ last_visible_seq: 0 });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get()).toEqual({ has_unread: 0 });
      // v0.1.113 member removal clears participating = 0, has_unread = 0
      raw.prepare("DELETE FROM community_channel_member WHERE channel_id = 'th_legacy_bridge' AND user_id = 'u_peer'").run();
      expect(raw.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_legacy_bridge'").get()).toEqual({ participating: 0, has_unread: 0 });

      // v0.1.113 work_thread creation auto-creates owner cursor; work_turn sets author_role='work_agent' & flips owner has_unread=1
      raw.prepare(
        "INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES ('wt_legacy_bridge', NULL, 'Legacy Work', 'work_thread', 'u_owner', '2026-12-22T00:00:00.000Z')",
      ).run();
      expect(raw.prepare("SELECT participating, floor_seq FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'wt_legacy_bridge'").get()).toEqual({ participating: 1, floor_seq: 0 });
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('wt_legacy_bridge', 1)").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, client_nonce, created_at, channel_id, seq) VALUES ('m_wt_leg_1', 'u_owner', 'Agent reply', 'srv:work-turn:legacy-1', '2026-12-22T00:01:00.000Z', 'wt_legacy_bridge', 1)",
      ).run();
      expect(raw.prepare("SELECT author_role FROM community_message WHERE id = 'm_wt_leg_1'").get()).toEqual({ author_role: "work_agent" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'wt_legacy_bridge'").get()).toEqual({ has_unread: 1 });

      // [P1-1] v0.1.113 community_read_state -> account_channel_cursor stamps real updated_rev & downward rewind mirrors back
      raw.prepare("INSERT OR REPLACE INTO community_read_state_revision (user_id, revision, full_sync_revision) VALUES ('u_peer', 5, 1)").run();
      raw.prepare(
        "INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq, revision) VALUES ('rs_rev_test', 'u_peer', 'ch_pub', '2026-12-22T00:00:00.000Z', 'm_x2', 2, 0)",
      ).run();
      const bridgedCursor = raw
        .prepare("SELECT read_seq, updated_rev FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'")
        .get() as { read_seq: number; updated_rev: number };
      expect(bridgedCursor.read_seq).toBe(2);
      expect(bridgedCursor.updated_rev).toBeGreaterThanOrEqual(5);
      // Downward read_seq rewind (2 -> 1 updates row; 1 -> 0 deletes legacy row)
      raw.prepare("UPDATE account_channel_cursor SET read_seq = 1, read_message_id = 'm_x1' WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").run();
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toEqual({
        last_read_seq: 1,
        last_read_message_id: "m_x1",
      });
      raw.prepare("UPDATE account_channel_cursor SET read_seq = 0, read_message_id = NULL WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").run();
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toBeUndefined();

      // [P1-2] floor_seq symmetry across leave+re-mention, explicit join, and all 5 read surfaces
      await db.insert(communityChannel).values({ id: "th_floor_sym", serverId: "srv_main", parentChannelId: "ch_pub", name: "Floor Sym", type: "thread", creatorId: "u_owner" }).run();
      const f1 = await appendMessage(db, {
        channelId: "th_floor_sym",
        authorId: "u_owner",
        authorKind: "human",
        content: "Old @Peer mention",
        mentions: [{ userId: "u_peer", kind: "mention" }],
        participants: [{ userId: "u_peer", source: "mention", floorSeq: 0 }],
      });
      expect(f1.kind).toBe("committed");
      // Explicit join at seq=1 sets floor_seq=1, has_unread=0
      await addThreadParticipant(db, { threadChannelId: "th_floor_sym", userId: "u_outsider", source: "added" });
      expect(raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_outsider' AND channel_id = 'th_floor_sym'").get()).toEqual({
        participating: 1,
        floor_seq: 1,
        has_unread: 0,
      });
      await createChannelMember(db, { channelId: "th_floor_sym", userId: "b_peer", relation: "notify", source: "added" });
      expect(raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'b_peer' AND channel_id = 'th_floor_sym'").get()).toEqual({
        participating: 1,
        floor_seq: 1,
        has_unread: 0,
      });
      // Leave + post 2 messages + re-mention rejoin advances floor_seq from 0 -> 3 (NOT stuck at 0!)
      await deleteChannelMemberAndChildParticipants(db, "th_floor_sym", "u_peer");
      await appendMessage(db, { channelId: "th_floor_sym", authorId: "u_owner", authorKind: "human", content: "While away 1" });
      await appendMessage(db, { channelId: "th_floor_sym", authorId: "u_owner", authorKind: "human", content: "While away 2" });
      const f4 = await appendMessage(db, {
        channelId: "th_floor_sym",
        authorId: "u_owner",
        authorKind: "human",
        content: "Welcome back @Peer",
        mentions: [{ userId: "u_peer", kind: "mention" }],
        participants: [{ userId: "u_peer", source: "mention", floorSeq: 3 }],
      });
      expect(f4.kind).toBe("committed");
      expect(raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_floor_sym'").get()).toEqual({
        participating: 1,
        floor_seq: 3,
        has_unread: 1,
      });
      // All read queries suppress seq <= floor_seq (f1 at seq=1 must NOT appear as unread!)
      const peerMentions = await listUnreadMentions(db, "u_peer", {
        limit: 20,
        visibleChannelIds: ["th_floor_sym"],
      });
      expect(peerMentions.some((m) => m.message.id === (f1.kind === "committed" ? f1.message.id : ""))).toBe(false);
      expect(peerMentions.some((m) => m.message.id === (f4.kind === "committed" ? f4.message.id : ""))).toBe(true);
      const eligF1 = await resolveNotificationEligibilityForUsers(
        db,
        ["u_peer"],
        f1.kind === "committed" ? f1.message.id : "",
      );
      expect(eligF1.get("u_peer")?.isUnread).toBe(false);
      const eligF4 = await resolveNotificationEligibilityForUsers(
        db,
        ["u_peer"],
        f4.kind === "committed" ? f4.message.id : "",
      );
      expect(eligF4.get("u_peer")?.isUnread).toBe(true);
      // Enrich metadata & listUserServers treat floor_seq=1 as caught-up for u_outsider (who joined at seq 1)
      await db.insert(communityChannel).values({ id: "th_floor_clean", serverId: "srv_main", parentChannelId: "ch_pub", name: "Clean Floor", type: "thread", creatorId: "u_owner" }).run();
      await appendMessage(db, {
        channelId: "th_floor_clean",
        authorId: "u_owner",
        authorKind: "human",
        content: "Pre-join @Peer",
        mentions: [{ userId: "u_peer", kind: "mention" }],
      });
      await addThreadParticipant(db, { threadChannelId: "th_floor_clean", userId: "u_peer", source: "added" });
      const enriched = await enrichChannelListMetadata(db, "u_peer", [
        { id: "th_floor_clean", ref: "/Main#1000/general/#1", type: "thread", serverId: "srv_main" },
      ]);
      expect(enriched.get("th_floor_clean")?.unread).toBe(0);
      const serversAfterClean = await listUserServers(db, "u_peer");
      expect(serversAfterClean.some((s) => s.id === "srv_main")).toBe(true);

      // [P1-3] Tag-archived forum post keeps participating cursor has_unread = 0 on new message
      await db.insert(communityChannel).values({ id: "ch_forum_arch", serverId: "srv_main", name: "arch-forum", type: "forum", creatorId: "u_owner" }).run();
      const archOpener = await appendMessage(db, {
        channelId: "ch_forum_arch",
        authorId: "u_owner",
        authorKind: "human",
        content: "Archived RFC",
        forumThread: { id: "th_arch_post", serverId: "srv_main", name: "Archived RFC" },
      });
      expect(archOpener.kind).toBe("committed");
      await addThreadParticipant(db, { threadChannelId: "th_arch_post", userId: "u_peer", source: "added" });
      raw.prepare("INSERT INTO community_message_tag (id, message_id, tag) VALUES ('tag_arch_1', ?, 'archived')").run(archOpener.kind === "committed" ? archOpener.message.id : "");
      await appendMessage(db, { channelId: "th_arch_post", authorId: "u_owner", authorKind: "human", content: "Reply inside archived post" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_arch_post'").get()).toEqual({ has_unread: 0 });

      // [P1-4] markManyKernelCursorsBuilder clears has_unread -> 0 when tail has only self-authored (DM) or silent NO_REPLY (work_thread) messages
      await db.insert(communityChannel).values({ id: "dm_bulk_tail", serverId: null, name: null, type: "dm" }).run();
      await db.insert(communityChannelMember).values([
        { channelId: "dm_bulk_tail", userId: "u_owner", relation: "access", source: "added" },
        { channelId: "dm_bulk_tail", userId: "u_peer", relation: "access", source: "added" },
      ]).run();
      const bt1 = await appendMessage(db, { channelId: "dm_bulk_tail", authorId: "u_owner", authorKind: "human", content: "from owner" });
      await appendMessage(db, { channelId: "dm_bulk_tail", authorId: "u_peer", authorKind: "human", content: "from peer", advanceAuthorRead: false });
      expect(bt1.kind).toBe("committed");
      await markManyKernelCursorsBuilder(db, "u_peer", [
        { id: bt1.kind === "committed" ? bt1.message.id : "", channelId: "dm_bulk_tail", createdAt: "2026-12-22T00:00:00.000Z", seq: 1 },
      ]);
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'dm_bulk_tail'").get()).toEqual({ has_unread: 0 });
      await db.insert(communityChannel).values({ id: "wt_bulk_tail", serverId: null, name: "Bulk Tail", type: "work_thread", creatorId: "u_owner" }).run();
      const wbt1 = await appendMessage(db, { channelId: "wt_bulk_tail", authorId: "u_owner", authorKind: "bot", content: "Agent reply", clientNonce: "srv:work-turn:bt-1", advanceAuthorRead: false });
      await appendMessage(db, { channelId: "wt_bulk_tail", authorId: "u_owner", authorKind: "bot", content: "NO_REPLY", clientNonce: "srv:work-turn:bt-2", advanceAuthorRead: false });
      expect(wbt1.kind).toBe("committed");
      await markManyKernelCursorsBuilder(db, "u_owner", [
        { id: wbt1.kind === "committed" ? wbt1.message.id : "", channelId: "wt_bulk_tail", createdAt: "2026-12-22T00:00:00.000Z", seq: 1 },
      ]);
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'wt_bulk_tail'").get()).toEqual({ has_unread: 0 });

      // [P1-6] Removed original creator of group_dm cannot read attachments or channelReadableSql
      await db.insert(communityChannel).values([
        { id: "gdm_leak", serverId: null, name: "Secret Group", type: "group_dm", creatorId: "u_owner" },
        { id: "gdm_leak_th", serverId: null, parentChannelId: "gdm_leak", name: "Secret Thread", type: "thread", creatorId: "u_owner" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { channelId: "gdm_leak", userId: "u_owner", relation: "access", source: "added" },
        { channelId: "gdm_leak", userId: "u_peer", relation: "access", source: "added" },
      ]).run();
      await db.insert(communityAttachment).values({
        id: "att_gdm_secret",
        uploaderId: "u_peer",
        r2Key: "k/gdm-secret",
        filename: "secret.png",
        uploadScope: "human",
      }).run();
      await appendMessage(db, { channelId: "gdm_leak_th", authorId: "u_peer", authorKind: "human", content: "Secret file", attachmentIds: ["att_gdm_secret"] });
      expect(await getReadableAttachmentById(db, "att_gdm_secret", "u_owner")).not.toBeNull();
      // Remove original creator u_owner from group_dm
      await deleteChannelMemberAndChildParticipants(db, "gdm_leak", "u_owner");
      expect(await getReadableAttachmentById(db, "att_gdm_secret", "u_owner")).toBeNull();
      const readableLeak = await db
        .select({ id: communityChannel.id })
        .from(communityChannel)
        .where(eq(communityChannel.id, "gdm_leak_th"))
        .all();
      expect(readableLeak).toHaveLength(1);
      const readableByRemovedCreator = await db
        .select({ id: communityChannel.id })
        .from(communityChannel)
        .where(channelReadableSql("u_owner", communityChannel))
        .all();
      expect(readableByRemovedCreator.some((r) => r.id === "gdm_leak" || r.id === "gdm_leak_th")).toBe(false);

      // [P2-2] Bot who is group_dm creatorId still gets canManage = false (!isBotAccount)
      await db.insert(communityChannel).values({ id: "gdm_bot_creator", serverId: null, name: "Bot Group", type: "group_dm", creatorId: "b_owner" }).run();
      await db.insert(communityChannelMember).values({ channelId: "gdm_bot_creator", userId: "b_owner", relation: "access", source: "added" }).run();
      const botCreatorAuth = await resolveAndAuthorize(db, { kind: "channel_id", channelId: "gdm_bot_creator", accountId: "b_owner" });
      expect(botCreatorAuth.ok).toBe(true);
      if (botCreatorAuth.ok) {
        expect(botCreatorAuth.resolved.canManage).toBe(false);
      }
    });
  });

  describe.each([false, true])("0168 bidirectional bridge trigger parity (PRAGMA recursive_triggers = %s)", (recursiveTriggers) => {
    it("exercises all 15 bridge triggers without loops, conflicts, or stale rows and proves recursive trigger detection", async () => {
      const { db, sqlite: raw } = await seedKernelFixture({ recursiveTriggers });
      expect(raw.pragma("recursive_triggers", { simple: true })).toBe(recursiveTriggers ? 1 : 0);

      const bridgeTriggers = raw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_bridge_%' ORDER BY name")
        .all() as Array<{ name: string }>;
      expect(bridgeTriggers.map((t) => t.name)).toEqual([
        "trg_bridge_channel_member_del",
        "trg_bridge_channel_member_ins",
        "trg_bridge_cursor_to_read_state_ins",
        "trg_bridge_cursor_to_read_state_rewind",
        "trg_bridge_cursor_to_read_state_upd",
        "trg_bridge_msg_hard_del",
        "trg_bridge_msg_soft_del_upd",
        "trg_bridge_msg_visible_seq_ins",
        "trg_bridge_msg_work_role_ins",
        "trg_bridge_read_state_to_cursor_ins",
        "trg_bridge_read_state_to_cursor_upd",
        "trg_bridge_seq_channel_to_legacy_upd",
        "trg_bridge_seq_legacy_to_channel_ins",
        "trg_bridge_seq_legacy_to_channel_upd",
        "trg_bridge_work_thread_ch_ins",
      ]);

      // 1-3, 11-12: community_message_seq <-> community_channel.last_seq & account_channel_cursor INS/UPD -> community_read_state
      await db.insert(communityChannel).values({
        id: "ch_bridge_rt",
        serverId: "srv_main",
        name: "bridge-rt",
        type: "text",
        creatorId: "u_owner",
        lastSeq: 10,
        lastVisibleSeq: 10,
      }).run();
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('ch_bridge_rt', 10)").run();
      raw.prepare("UPDATE community_message_seq SET next_seq = 11 WHERE channel_id = 'ch_bridge_rt'").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_rt_11', 'u_owner', 'legacy 11', '2026-12-22T00:00:00.000Z', 'ch_bridge_rt', 11)",
      ).run();
      expect(raw.prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = 'ch_bridge_rt'").get()).toEqual({
        last_seq: 11,
        last_visible_seq: 11,
      });

      const m12 = await appendMessage(db, {
        channelId: "ch_bridge_rt",
        authorId: "u_owner",
        authorKind: "human",
        content: "kernel 12",
      });
      expect(m12.kind === "committed" && m12.message.seq === 12).toBe(true);
      expect(raw.prepare("SELECT next_seq FROM community_message_seq WHERE channel_id = 'ch_bridge_rt'").get()).toEqual({
        next_seq: 12,
      });

      // Cursor INSERT -> trg_bridge_cursor_to_read_state_ins, then Cursor UPDATE -> trg_bridge_cursor_to_read_state_upd
      const adv11 = await advanceCursor(db, "u_peer", "ch_bridge_rt", 11, { actorKind: "human" });
      expect(adv11.changed).toBe(true);
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_bridge_rt'").get()).toEqual({
        last_read_seq: 11,
        last_read_message_id: "m_rt_11",
      });
      const adv12 = await advanceCursor(db, "u_peer", "ch_bridge_rt", 12, { actorKind: "human" });
      expect(adv12.changed).toBe(true);
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_bridge_rt'").get()).toEqual({
        last_read_seq: 12,
        last_read_message_id: m12.kind === "committed" ? m12.message.id : "",
      });

      // 1, 5-9: thread notify member INS/DEL, message INS, soft-delete, hard-delete
      const root = await appendMessage(db, { channelId: "ch_pub", authorId: "u_owner", authorKind: "human", content: "rt root" });
      const rootId = root.kind === "committed" ? root.message.id : "";
      raw.prepare(
        "INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, creator_id, created_at) VALUES ('th_rt_bridge', 'srv_main', 'ch_pub', ?, 'RT Thread', 'thread', 'u_owner', '2026-12-22T00:00:00.000Z')",
      ).run(rootId);
      raw.prepare(
        "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('ccm_rt_1', 'th_rt_bridge', 'u_peer', 'notify', 'added', '2026-12-22T00:00:00.000Z')",
      ).run();
      expect(raw.prepare("SELECT participating, floor_seq, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        participating: 1,
        floor_seq: 0,
        has_unread: 0,
      });
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('th_rt_bridge', 1)").run();
      expect(raw.prepare("SELECT last_seq FROM community_channel WHERE id = 'th_rt_bridge'").get()).toEqual({ last_seq: 1 });
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_rt_th_1', 'u_owner', 'legacy thread 1', '2026-12-22T00:01:00.000Z', 'th_rt_bridge', 1)",
      ).run();
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        has_unread: 1,
      });
      raw.prepare("UPDATE community_message SET deleted_at = '2026-12-22T00:02:00.000Z' WHERE id = 'm_rt_th_1'").run();
      expect(raw.prepare("SELECT last_visible_seq FROM community_channel WHERE id = 'th_rt_bridge'").get()).toEqual({ last_visible_seq: 0 });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        has_unread: 0,
      });
      raw.prepare("UPDATE community_message_seq SET next_seq = 2 WHERE channel_id = 'th_rt_bridge'").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_rt_th_2', 'u_owner', 'legacy thread 2', '2026-12-22T00:03:00.000Z', 'th_rt_bridge', 2)",
      ).run();
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        has_unread: 1,
      });
      raw.prepare("DELETE FROM community_message WHERE id = 'm_rt_th_2'").run();
      expect(raw.prepare("SELECT last_visible_seq FROM community_channel WHERE id = 'th_rt_bridge'").get()).toEqual({ last_visible_seq: 0 });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        has_unread: 0,
      });
      raw.prepare("DELETE FROM community_channel_member WHERE channel_id = 'th_rt_bridge' AND user_id = 'u_peer'").run();
      expect(raw.prepare("SELECT participating, has_unread FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'th_rt_bridge'").get()).toEqual({
        participating: 0,
        has_unread: 0,
      });

      // 4, 10: work_thread auto-cursor + work_agent role inference
      raw.prepare(
        "INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES ('wt_rt_bridge', NULL, 'RT Work', 'work_thread', 'u_owner', '2026-12-22T00:00:00.000Z')",
      ).run();
      expect(raw.prepare("SELECT participating, floor_seq FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'wt_rt_bridge'").get()).toEqual({
        participating: 1,
        floor_seq: 0,
      });
      raw.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('wt_rt_bridge', 1)").run();
      raw.prepare(
        "INSERT INTO community_message (id, author_id, content, client_nonce, created_at, channel_id, seq) VALUES ('m_wt_rt_1', 'u_owner', 'Agent reply', 'srv:work-turn:rt-1', '2026-12-22T00:01:00.000Z', 'wt_rt_bridge', 1)",
      ).run();
      expect(raw.prepare("SELECT author_role FROM community_message WHERE id = 'm_wt_rt_1'").get()).toEqual({ author_role: "work_agent" });
      expect(raw.prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = 'u_owner' AND channel_id = 'wt_rt_bridge'").get()).toEqual({
        has_unread: 1,
      });

      // 13-15: community_read_state INS & UPD -> account_channel_cursor, then downward rewind (3 -> 1 -> 0)
      raw.prepare("INSERT OR REPLACE INTO community_read_state_revision (user_id, revision, full_sync_revision) VALUES ('u_peer', 7, 1)").run();
      raw.prepare(
        "INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq, revision) VALUES ('rs_rt_test', 'u_peer', 'ch_pub', '2026-12-22T00:00:00.000Z', 'm_rt_2', 2, 0)",
      ).run();
      expect(raw.prepare("SELECT read_seq, read_message_id, updated_rev FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toEqual({
        read_seq: 2,
        read_message_id: "m_rt_2",
        updated_rev: 7,
      });
      raw.prepare(
        "UPDATE community_read_state SET last_read_seq = 3, last_read_message_id = 'm_rt_3', last_read_at = '2026-12-22T00:05:00.000Z' WHERE user_id = 'u_peer' AND channel_id = 'ch_pub'",
      ).run();
      expect(raw.prepare("SELECT read_seq, read_message_id FROM account_channel_cursor WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toEqual({
        read_seq: 3,
        read_message_id: "m_rt_3",
      });
      raw.prepare("UPDATE account_channel_cursor SET read_seq = 1, read_message_id = 'm_rt_1' WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").run();
      expect(raw.prepare("SELECT last_read_seq, last_read_message_id FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toEqual({
        last_read_seq: 1,
        last_read_message_id: "m_rt_1",
      });
      raw.prepare("UPDATE account_channel_cursor SET read_seq = 0, read_message_id = NULL WHERE account_id = 'u_peer' AND channel_id = 'ch_pub'").run();
      expect(raw.prepare("SELECT last_read_seq FROM community_read_state WHERE user_id = 'u_peer' AND channel_id = 'ch_pub'").get()).toBeUndefined();

      // Direct DELETE FROM community_read_state fires 0137 trg_read_state_full_sync_on_delete cleanly under both OFF and ON
      raw.prepare("INSERT OR REPLACE INTO community_read_state_revision (user_id, revision, full_sync_revision) VALUES ('u_owner', 9, 2)").run();
      raw.prepare("DELETE FROM community_read_state WHERE user_id = 'u_owner' AND channel_id = 'ch_pub'").run();
      expect(raw.prepare("SELECT last_read_seq FROM community_read_state WHERE user_id = 'u_owner' AND channel_id = 'ch_pub'").get()).toBeUndefined();
      expect(raw.prepare("SELECT revision, full_sync_revision FROM community_read_state_revision WHERE user_id = 'u_owner'").get()).toEqual({
        revision: 9,
        full_sync_revision: 9,
      });

      // Fault-injection proof: an unguarded self-updating trigger loops and throws ONLY when recursive_triggers = ON
      raw.exec(`
        CREATE TEMP TABLE _rt_loop_probe (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);
        INSERT INTO _rt_loop_probe (id, n) VALUES (1, 0);
        CREATE TEMP TRIGGER _trg_rt_loop AFTER UPDATE ON _rt_loop_probe
        BEGIN
          UPDATE _rt_loop_probe SET n = NEW.n + 1 WHERE id = NEW.id;
        END;
      `);
      if (recursiveTriggers) {
        expect(() => raw.prepare("UPDATE _rt_loop_probe SET n = 1 WHERE id = 1").run()).toThrow(/too many levels of trigger recursion/i);
      } else {
        raw.prepare("UPDATE _rt_loop_probe SET n = 1 WHERE id = 1").run();
        expect(raw.prepare("SELECT n FROM _rt_loop_probe WHERE id = 1").get()).toEqual({ n: 2 });
      }
    });
  });
});
