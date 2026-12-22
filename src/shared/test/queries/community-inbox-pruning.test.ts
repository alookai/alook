import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  communityCategory,
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityMessageMark,
  communityNotificationSetting,
  communityQuestionTodo,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import {
  advanceCursor,
  discoverVisibleChannelIdsForUser,
  discoverVisibleTopLevelChannelsForUser,
} from "../../src/community/kernel";
import {
  listEligibleUnreadChannels,
  listEligibleUnreadDms,
  listEligibleUnreadGroupDms,
  listPendingQuestionMessages,
  listReadableDmChannelIds,
} from "../../src/db/queries/community/inbox";
import {
  buildFilterChannelIdsWithPotentialUnreadQuery,
  buildParticipatingUnreadCandidateThreadsQuery,
} from "../../src/db/queries/community/inbox-unread-helpers";
import { listGroupDmChannelIdsForUser } from "../../src/db/queries/community/group-dm";
import { loadNotificationSettingLookupsForUsers } from "../../src/db/queries/community/notification-eligibility";
import {
  getInboxSnapshotForAgent,
  getLatestUnreadMessageForAgent,
  listAccessVisibleAnchorScopeForUser,
  listUnreadMessagesForAgent,
  toAgentMessages,
  type PrefetchedScopeChannel,
} from "../../src/db/queries/community/agent-inbox";
import { createMessage } from "../../src/db/queries/community/message";
import { markAllServerChannelsRead } from "../../src/db/queries/community/read-state";
import {
  buildUnreadMentionScopesAnchorScopedQuery,
  listUnreadMentions,
} from "../../src/db/queries/community/mention";
import {
  countMarksForUser,
  listMarksForUser,
  listUserIdsWithAnyMarks,
} from "../../src/db/queries/community/mark";
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../../src/community/decision-card";
import { createMigratedDb } from "../helpers/migrated-db";

function makeCardEmbeds(assigneeUserId: string) {
  return JSON.stringify([
    buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Approve?",
        questions: [
          {
            id: "q1",
            question: "Proceed?",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          },
        ],
      }),
      [{ userId: assigneeUserId, handle: "Viewer#0001" }],
    ),
  ]);
}

describe("inbox historical thread fan-out pruning and anchor scoping", () => {
  it("matches full visibleChannelIds parity across human inbox, mentions, todos, DMs, and bot inbox/marks", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const joinedAt = "2026-06-01T00:00:00.000Z";
      const t1 = "2026-06-02T00:00:00.000Z";
      const t2 = "2026-06-03T00:00:00.000Z";
      const t3 = "2026-06-04T00:00:00.000Z";
      const beforeJoin = "2026-05-01T00:00:00.000Z";

      await db.insert(user).values([
        { id: "u_viewer", name: "Viewer", email: "viewer@test.dev", discriminator: "0001", isBot: false },
        { id: "u_bot", name: "Bot", email: "bot@test.dev", discriminator: "0002", isBot: true },
        { id: "u_author", name: "Author", email: "author@test.dev", discriminator: "0003", isBot: false },
        { id: "u_blocked", name: "Blocked", email: "blocked@test.dev", discriminator: "0004", isBot: false },
      ]).run();

      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Studio",
        discriminator: "1000",
        ownerId: "u_author",
        createdAt: beforeJoin,
      }).run();

      await db.insert(communityServerMember).values([
        { id: "sm_v", serverId: "srv_1", userId: "u_viewer", role: "member", joinedAt },
        { id: "sm_b", serverId: "srv_1", userId: "u_bot", role: "member", joinedAt },
        { id: "sm_a", serverId: "srv_1", userId: "u_author", role: "owner", joinedAt: beforeJoin },
      ]).run();

      await db.insert(communityCategory).values({
        id: "cat_priv",
        serverId: "srv_1",
        name: "Private",
        position: 1,
        private: 1,
      }).run();

      await db.insert(communityChannel).values([
        { id: "ch_pub_unread", serverId: "srv_1", name: "general", type: "text", position: 0, archived: 0, createdAt: beforeJoin },
        { id: "ch_pub_read", serverId: "srv_1", name: "quiet", type: "text", position: 1, archived: 0, createdAt: beforeJoin },
        { id: "ch_muted_parent", serverId: "srv_1", name: "muted", type: "text", position: 2, archived: 0, createdAt: beforeJoin },
        { id: "ch_priv_ok", serverId: "srv_1", categoryId: "cat_priv", name: "priv-ok", type: "text", position: 3, archived: 0, createdAt: beforeJoin },
        { id: "ch_priv_revoked", serverId: "srv_1", categoryId: "cat_priv", name: "priv-no", type: "text", position: 4, archived: 0, createdAt: beforeJoin },
        { id: "dm_unread", serverId: null, name: null, type: "dm", archived: 0, createdAt: beforeJoin },
        { id: "dm_read", serverId: null, name: null, type: "dm", archived: 0, createdAt: beforeJoin },
        { id: "dm_blocked", serverId: null, name: null, type: "dm", archived: 0, createdAt: beforeJoin },
        { id: "gdm_1", serverId: null, name: "Group", type: "group_dm", archived: 0, createdAt: beforeJoin },
      ]).run();

      // Seed root messages before child threads
      await db.insert(communityMessage).values([
        { id: "m_pub_1", authorId: "u_author", channelId: "ch_pub_unread", content: "hi", seq: 1, createdAt: t1 },
        { id: "m_pub_2", authorId: "u_author", channelId: "ch_pub_unread", content: "unread", seq: 2, createdAt: t2 },
        { id: "m_read_1", authorId: "u_author", channelId: "ch_pub_read", content: "old", seq: 1, createdAt: t1 },
        { id: "m_muted_1", authorId: "u_author", channelId: "ch_muted_parent", content: "muted", seq: 1, createdAt: t1 },
        { id: "m_priv_ok_1", authorId: "u_author", channelId: "ch_priv_ok", content: "priv ok", seq: 1, createdAt: t1 },
        { id: "m_priv_no_1", authorId: "u_author", channelId: "ch_priv_revoked", content: "secret", seq: 1, createdAt: t1 },
        { id: "m_dm_u_1", authorId: "u_author", channelId: "dm_unread", content: "dm hi", seq: 1, createdAt: t2 },
        { id: "m_dm_r_1", authorId: "u_author", channelId: "dm_read", content: "dm old", seq: 1, createdAt: t1 },
        { id: "m_dm_b_1", authorId: "u_blocked", channelId: "dm_blocked", content: "blocked", seq: 1, createdAt: t3 },
        { id: "m_gdm_1", authorId: "u_author", channelId: "gdm_1", content: "gdm root", seq: 1, createdAt: t1 },
      ]).run();

      await db.insert(communityChannel).values([
        // Read participating thread (should be pruned by next_seq <= last_read_seq)
        { id: "th_read", serverId: "srv_1", name: "th-read", type: "thread", parentChannelId: "ch_pub_read", parentMessageId: "m_read_1", archived: 0, createdAt: t1 },
        // Unread participating thread
        { id: "th_unread", serverId: "srv_1", name: "th-unread", type: "thread", parentChannelId: "ch_pub_unread", parentMessageId: "m_pub_1", archived: 0, createdAt: t1 },
        // Never-read participating thread (no read_state row; newer than joinedAt)
        { id: "th_never_read", serverId: "srv_1", name: "th-never", type: "thread", parentChannelId: "ch_pub_unread", parentMessageId: "m_pub_2", archived: 0, createdAt: t1 },
        // Raw-fixture participating thread without community_message_seq row (must be conservatively retained)
        { id: "th_no_seq_row", serverId: "srv_1", name: "th-noseq", type: "thread", parentChannelId: "ch_priv_ok", parentMessageId: "m_priv_ok_1", archived: 0, createdAt: t1 },
        // Thread with explicit level='all' override under a muted parent channel
        { id: "th_override_muted_parent", serverId: "srv_1", name: "th-override", type: "thread", parentChannelId: "ch_muted_parent", parentMessageId: "m_muted_1", archived: 0, createdAt: t1 },
        // Archived participating thread (excluded from human inbox, preserved in bot inbox)
        { id: "th_archived", serverId: "srv_1", name: "th-arch", type: "thread", parentChannelId: "ch_pub_read", parentMessageId: null, archived: 1, createdAt: t1 },
        // Non-participating visible thread (excluded from unread, included for marks/mentions)
        { id: "th_non_part", serverId: "srv_1", name: "th-nonpart", type: "thread", parentChannelId: "ch_pub_read", parentMessageId: null, archived: 0, createdAt: t1 },
        // Stale notify thread under revoked private parent (MUST be excluded everywhere)
        { id: "th_revoked", serverId: "srv_1", name: "th-revoked", type: "thread", parentChannelId: "ch_priv_revoked", parentMessageId: "m_priv_no_1", archived: 0, createdAt: t1 },
        // Group DM participating thread (included for bot, excluded from human server unread)
        { id: "th_gdm_unread", serverId: null, name: "th-gdm", type: "thread", parentChannelId: "gdm_1", parentMessageId: "m_gdm_1", archived: 0, createdAt: t1 },
      ]).run();

      await db.insert(communityMessage).values([
        { id: "m_th_read_1", authorId: "u_author", channelId: "th_read", content: "done", seq: 1, createdAt: t1 },
        { id: "m_th_unread_1", authorId: "u_author", channelId: "th_unread", content: "ping", seq: 1, createdAt: t1 },
        { id: "m_th_unread_2", authorId: "u_author", channelId: "th_unread", content: "new", seq: 2, createdAt: t2 },
        { id: "m_th_never_1", authorId: "u_author", channelId: "th_never_read", content: "fresh", seq: 1, createdAt: t2 },
        { id: "m_th_noseq_1", authorId: "u_author", channelId: "th_no_seq_row", content: "raw", seq: 1, createdAt: t1 },
        { id: "m_th_noseq_2", authorId: "u_author", channelId: "th_no_seq_row", content: "raw2", seq: 2, createdAt: t2 },
        { id: "m_th_over_1", authorId: "u_author", channelId: "th_override_muted_parent", content: "override", seq: 1, createdAt: t2 },
        { id: "m_th_arch_1", authorId: "u_author", channelId: "th_archived", content: "arch", seq: 1, createdAt: t2 },
        { id: "m_th_nonp_1", authorId: "u_author", channelId: "th_non_part", content: "nonpart", seq: 1, createdAt: t2 },
        { id: "m_th_rev_1", authorId: "u_author", channelId: "th_revoked", content: "secret", seq: 1, createdAt: t3 },
        { id: "m_th_gdm_1", authorId: "u_author", channelId: "th_gdm_unread", content: "gdm thread", seq: 1, createdAt: t2 },
        { id: "m_q_thread", authorId: "u_author", channelId: "th_read", content: "Q?", type: "question", embeds: makeCardEmbeds("u_viewer"), seq: 2, createdAt: t3 },
        { id: "m_q_revoked", authorId: "u_author", channelId: "th_revoked", content: "Secret Q?", type: "question", embeds: makeCardEmbeds("u_viewer"), seq: 2, createdAt: t3 },
      ]).run();

      // Update community_channel.last_seq / last_visible_seq (th_no_seq_row stays at 0 to test conservative retention!)
      for (const [channelId, seq] of [
        ["ch_pub_unread", 2],
        ["ch_pub_read", 1],
        ["ch_muted_parent", 1],
        ["ch_priv_ok", 1],
        ["ch_priv_revoked", 1],
        ["dm_unread", 1],
        ["dm_read", 1],
        ["dm_blocked", 1],
        ["gdm_1", 1],
        ["th_read", 2],
        ["th_unread", 2],
        ["th_never_read", 1],
        ["th_override_muted_parent", 1],
        ["th_archived", 1],
        ["th_non_part", 1],
        ["th_revoked", 2],
        ["th_gdm_unread", 1],
      ] as const) {
        sqlite.prepare("UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?").run(seq, seq, channelId);
      }

      await db.insert(communityChannelMember).values([
        // Private channel access
        { id: "cm_priv_v", channelId: "ch_priv_ok", userId: "u_viewer", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_priv_b", channelId: "ch_priv_ok", userId: "u_bot", relation: "access", source: "added", addedAt: joinedAt },
        // DM + group_dm access
        { id: "cm_dmu_v", channelId: "dm_unread", userId: "u_viewer", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmu_b", channelId: "dm_unread", userId: "u_bot", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmu_a", channelId: "dm_unread", userId: "u_author", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmr_v", channelId: "dm_read", userId: "u_viewer", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmr_a", channelId: "dm_read", userId: "u_author", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmb_v", channelId: "dm_blocked", userId: "u_viewer", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmb_b", channelId: "dm_blocked", userId: "u_bot", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_dmb_x", channelId: "dm_blocked", userId: "u_blocked", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_gdm_v", channelId: "gdm_1", userId: "u_viewer", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_gdm_b", channelId: "gdm_1", userId: "u_bot", relation: "access", source: "added", addedAt: joinedAt },
        { id: "cm_gdm_a", channelId: "gdm_1", userId: "u_author", relation: "access", source: "added", addedAt: joinedAt },
        // Thread notify memberships
        ...["th_read", "th_unread", "th_never_read", "th_no_seq_row", "th_override_muted_parent", "th_archived", "th_revoked", "th_gdm_unread"].flatMap((cid) => [
          { id: `ntf_v_${cid}`, channelId: cid, userId: "u_viewer", relation: "notify", source: "added", addedAt: joinedAt },
          { id: `ntf_b_${cid}`, channelId: cid, userId: "u_bot", relation: "notify", source: "added", addedAt: joinedAt },
        ]),
      ]).run();

      await db.insert(communityFriendship).values([
        { id: "fr_1", requesterId: "u_viewer", addresseeId: "u_blocked", status: "blocked", createdAt: beforeJoin, updatedAt: beforeJoin },
        { id: "fr_2", requesterId: "u_bot", addresseeId: "u_blocked", status: "blocked", createdAt: beforeJoin, updatedAt: beforeJoin },
      ]).run();

      // Mute ch_muted_parent, but explicitly override th_override_muted_parent to 'all'
      await db.insert(communityNotificationSetting).values([
        { id: "ns_v_1", userId: "u_viewer", serverId: null, channelId: "ch_muted_parent", level: "none" },
        { id: "ns_v_2", userId: "u_viewer", serverId: null, channelId: "th_override_muted_parent", level: "all" },
        { id: "ns_b_1", userId: "u_bot", serverId: null, channelId: "ch_muted_parent", level: "none" },
        { id: "ns_b_2", userId: "u_bot", serverId: null, channelId: "th_override_muted_parent", level: "all" },
      ]).run();

      // Cursors: ch_pub_read, ch_priv_ok, dm_read, gdm_1, th_read are fully caught up
      for (const uid of ["u_viewer", "u_bot"]) {
        await db.insert(accountChannelCursor).values([
          { accountId: uid, channelId: "ch_pub_unread", participating: 0, floorSeq: 0, readSeq: 1, readMessageId: "m_pub_1", readAt: t1, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "ch_pub_read", participating: 0, floorSeq: 0, readSeq: 1, readMessageId: "m_read_1", readAt: t1, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "ch_priv_ok", participating: 0, floorSeq: 0, readSeq: 1, readMessageId: "m_priv_ok_1", readAt: t1, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "dm_read", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m_dm_r_1", readAt: t1, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "gdm_1", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m_gdm_1", readAt: t1, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "th_read", participating: 1, floorSeq: 0, readSeq: 2, readMessageId: "m_q_thread", readAt: t3, hasUnread: 0, updatedRev: 0 },
          { accountId: uid, channelId: "th_unread", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m_th_unread_1", readAt: t1, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_no_seq_row", participating: 1, floorSeq: 0, readSeq: 1, readMessageId: "m_th_noseq_1", readAt: t1, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_never_read", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_override_muted_parent", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_archived", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_revoked", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
          { accountId: uid, channelId: "th_gdm_unread", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
        ]).onConflictDoUpdate({
          target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
          set: {
            participating: sql`excluded.participating`,
            floorSeq: sql`excluded.floor_seq`,
            readSeq: sql`excluded.read_seq`,
            readMessageId: sql`excluded.read_message_id`,
            readAt: sql`excluded.read_at`,
            hasUnread: sql`excluded.has_unread`,
            updatedRev: sql`excluded.updated_rev`,
          },
        }).run();
      }

      // Mentions, todos, and marks (including revoked private thread that must be excluded)
      await db.insert(communityMention).values([
        { id: "men_ok", messageId: "m_th_unread_2", userId: "u_viewer", kind: "mention", read: 0, createdAt: t2 },
        { id: "men_revoked", messageId: "m_th_rev_1", userId: "u_viewer", kind: "mention", read: 0, createdAt: t3 },
      ]).run();
      await db.insert(communityQuestionTodo).values([
        { userId: "u_viewer", messageId: "m_q_thread", channelId: "th_read", createdAt: t3 },
        { userId: "u_viewer", messageId: "m_q_revoked", channelId: "th_revoked", createdAt: t3 },
      ]).run();
      await db.insert(communityMessageMark).values([
        { id: "mk_top", userId: "u_bot", channelId: "ch_pub_unread", messageId: "m_pub_2", createdAt: t1 },
        { id: "mk_nonpart", userId: "u_bot", channelId: "th_non_part", messageId: "m_th_nonp_1", createdAt: t2 },
        { id: "mk_gdm_th", userId: "u_bot", channelId: "th_gdm_unread", messageId: "m_th_gdm_1", createdAt: "2026-06-03T12:00:00.000Z" },
        { id: "mk_revoked", userId: "u_bot", channelId: "th_revoked", messageId: "m_th_rev_1", createdAt: t3 },
      ]).run();

      // 1. Human server unread parity
      const legacyVisible = await discoverVisibleChannelIdsForUser(db, "u_viewer");
      const topLevel = await discoverVisibleTopLevelChannelsForUser(db, "u_viewer");
      const topLevelIds = topLevel.map((c) => c.id);
      expect(topLevelIds.sort()).toEqual(["ch_muted_parent", "ch_priv_ok", "ch_pub_read", "ch_pub_unread"]);

      // Verify already-read channels/threads are actually pruned before aggregation
      const nonReadTopLevel = (
        await buildFilterChannelIdsWithPotentialUnreadQuery(db, "u_viewer", topLevelIds)
      ).map((r) => r.channelId);
      expect(nonReadTopLevel).not.toContain("ch_pub_read");
      expect(nonReadTopLevel).not.toContain("ch_priv_ok");
      expect(nonReadTopLevel).toContain("ch_pub_unread");

      const candidateThreads = await buildParticipatingUnreadCandidateThreadsQuery(db, "u_viewer", topLevelIds, { unarchivedOnly: true });
      const candidateThreadIds = candidateThreads.map((t) => t.id).sort();
      expect(candidateThreadIds).toEqual(["th_never_read", "th_no_seq_row", "th_override_muted_parent", "th_unread"]);

      const legacyUnread = await listEligibleUnreadChannels(db, "u_viewer", legacyVisible);
      const prunedUnread = await listEligibleUnreadChannels(db, "u_viewer", [], { visibleTopLevelChannels: topLevel });
      const sortByChannel = <T extends { channelId: string }>(rows: T[]) =>
        [...rows].sort((a, b) => a.channelId.localeCompare(b.channelId));
      expect(sortByChannel(prunedUnread)).toEqual(sortByChannel(legacyUnread));
      expect(prunedUnread.map((r) => r.channelId).sort()).toEqual([
        "ch_pub_unread",
        "th_never_read",
        "th_no_seq_row",
        "th_override_muted_parent",
        "th_unread",
      ]);

      // 2. Mentions & pending question todos anchor-scoping parity
      const legacyMentions = await listUnreadMentions(db, "u_viewer", { visibleChannelIds: legacyVisible });
      const anchorMentions = await listUnreadMentions(db, "u_viewer", { visibleAnchorChannelIds: topLevelIds });
      expect(anchorMentions.map((r) => r.mention.id)).toEqual(legacyMentions.map((r) => r.mention.id));
      expect(anchorMentions.map((r) => r.mention.id)).toEqual(["men_ok"]);

      const anchorMentionScopes = await buildUnreadMentionScopesAnchorScopedQuery(db, "u_viewer", topLevelIds);
      expect(anchorMentionScopes).toMatchObject([{ channelId: "th_unread", attentionCount: 1 }]);

      const legacyTodos = await listPendingQuestionMessages(db, "u_viewer", legacyVisible, ["dm_unread", "dm_read"]);
      const anchorTodos = await listPendingQuestionMessages(db, "u_viewer", topLevelIds, ["dm_unread", "dm_read"], { anchorScoped: true });
      expect(anchorTodos.map((r) => r.id)).toEqual(legacyTodos.map((r) => r.id));
      expect(anchorTodos.map((r) => r.id)).toEqual(["m_q_thread"]);

      // 3. DM & group_dm unread parity
      const readableDmIds = await listReadableDmChannelIds(db, "u_viewer");
      expect(readableDmIds).not.toContain("dm_blocked");

      const unreadDms = await listEligibleUnreadDms(db, "u_viewer", { dmChannelIds: ["dm_unread", "dm_read"] });
      expect(unreadDms.map((r) => r.channelId)).toEqual(["dm_unread"]);
      const unreadGroupDms = await listEligibleUnreadGroupDms(db, "u_viewer", { groupDmChannelIds: ["gdm_1"] });
      expect(unreadGroupDms).toEqual([]);

      // Batched notification settings + mark prefilter parity
      const batchedSettings = await loadNotificationSettingLookupsForUsers(db, ["u_viewer", "u_bot"]);
      expect(batchedSettings.get("u_viewer")?.byChannelId.get("ch_muted_parent")).toBe("none");
      expect(batchedSettings.get("u_viewer")?.byChannelId.get("th_override_muted_parent")).toBe("all");
      const usersWithMarks = await listUserIdsWithAnyMarks(db, ["u_viewer", "u_bot", "u_author"]);
      expect([...usersWithMarks]).toEqual(["u_bot"]);

      // 4. Bot inbox (pull, snapshot, latest unread) + marks parity
      const [legacyBotServerChannels, legacyBotDmIds, legacyBotGroupIds] = await Promise.all([
        discoverVisibleChannelIdsForUser(db, "u_bot"),
        listReadableDmChannelIds(db, "u_bot"),
        listGroupDmChannelIdsForUser(db, "u_bot"),
      ]);
      const legacyBotVisible = [...new Set([...legacyBotServerChannels, ...legacyBotDmIds, ...legacyBotGroupIds, "th_gdm_unread"])];
      const botAnchorScope = await listAccessVisibleAnchorScopeForUser(db, "u_bot");

      const legacyPull = await listUnreadMessagesForAgent(db, "u_bot", { max: 50, visibleChannelIds: legacyBotVisible });
      const prunedPull = await listUnreadMessagesForAgent(db, "u_bot", { max: 50, anchorScope: botAnchorScope });
      expect(prunedPull).toEqual(legacyPull);
      // Verify bot sees group_dm thread + DM + server threads, never archived/revoked/blocked/non-participating
      const pulledChannels = [...new Set(prunedPull.map((m) => m.channelId))].sort();
      expect(pulledChannels).toEqual([
        "ch_pub_unread",
        "dm_unread",
        "th_gdm_unread",
        "th_never_read",
        "th_no_seq_row",
        "th_override_muted_parent",
        "th_unread",
      ]);

      const legacySnap = await getInboxSnapshotForAgent(db, "u_bot", { accessVisibleChannelIds: legacyBotVisible });
      const prunedSnap = await getInboxSnapshotForAgent(db, "u_bot", { anchorScope: botAnchorScope });
      expect(sortByChannel(prunedSnap)).toEqual(sortByChannel(legacySnap));

      const legacyLatest = await getLatestUnreadMessageForAgent(db, "u_bot", { accessVisibleChannelIds: legacyBotVisible });
      const prunedLatest = await getLatestUnreadMessageForAgent(db, "u_bot", { anchorScope: botAnchorScope });
      expect(prunedLatest).toEqual(legacyLatest);

      const legacyMarkCount = await countMarksForUser(db, "u_bot", { visibleChannelIds: legacyBotVisible });
      const anchorMarkCount = await countMarksForUser(db, "u_bot", { visibleAnchorChannelIds: botAnchorScope.anchorChannelIds });
      expect(anchorMarkCount).toBe(legacyMarkCount);
      expect(anchorMarkCount).toBe(3);

      const legacyMarkList = await listMarksForUser(db, "u_bot", { visibleChannelIds: legacyBotVisible });
      const anchorMarkList = await listMarksForUser(db, "u_bot", { visibleAnchorChannelIds: botAnchorScope.anchorChannelIds });
      expect(anchorMarkList.map((r) => r.mark.id)).toEqual(legacyMarkList.map((r) => r.mark.id));
      expect(anchorMarkList.map((r) => r.mark.id).sort()).toEqual(["mk_gdm_th", "mk_nonpart", "mk_top"]);

      // 5. Prefetched channels + Promise attachments parity in toAgentMessages
      const resolvedChannels = new Map<string, PrefetchedScopeChannel>();
      const prefetchedPull = await listUnreadMessagesForAgent(db, "u_bot", {
        max: 50,
        anchorScope: botAnchorScope,
        resolvedChannels,
      });
      expect(prefetchedPull).toEqual(prunedPull);
      // Exclude synthetic th_archived fixture (parentMessageId: null has no canonical thread ref).
      const resolvablePull = prefetchedPull.filter((m) => m.channelId !== "th_archived");
      const baselineFormatted = await toAgentMessages(db, resolvablePull, "u_bot", new Map());
      const prefetchedFormatted = await toAgentMessages(
        db,
        resolvablePull,
        "u_bot",
        Promise.resolve(new Map()),
        { prefetchedChannels: resolvedChannels },
      );
      expect(prefetchedFormatted).toEqual(baselineFormatted);
    } finally {
      sqlite.close();
    }
  });

  it("maintains account_channel_cursor.has_unread across message writes, ack, and bulk read via idx_cursor_account_unread (zero triggers)", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const t0 = "2026-06-01T00:00:00.000Z";
      await db.insert(user).values([
        { id: "u_bot", name: "Bot", email: "bot@test.dev", discriminator: "0001", isBot: true },
        { id: "u_peer", name: "Peer", email: "peer@test.dev", discriminator: "0002", isBot: false },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Ops",
        discriminator: "1000",
        ownerId: "u_peer",
        createdAt: t0,
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_b", serverId: "srv_1", userId: "u_bot", role: "member", joinedAt: t0 },
        { id: "sm_p", serverId: "srv_1", userId: "u_peer", role: "owner", joinedAt: t0 },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_parent", serverId: "srv_1", name: "general", type: "text", position: 0, archived: 0, createdAt: t0 },
        { id: "th_1", serverId: "srv_1", name: "thread-1", type: "thread", parentChannelId: "ch_parent", archived: 0, createdAt: t0 },
      ]).run();

      const readHasUnread = (userId: string, channelId: string): number | undefined => {
        const row = sqlite
          .prepare("SELECT has_unread FROM account_channel_cursor WHERE account_id = ? AND channel_id = ? AND participating = 1")
          .get(userId, channelId) as { has_unread: number } | undefined;
        return row?.has_unread;
      };

      // Author speaks in a thread: author's cursor stays has_unread = 0, peer's starts unread (1).
      await createMessage(db, {
        channelId: "th_1",
        authorId: "u_bot",
        authorKind: "bot",
        content: "bot opens thread reply",
        participants: [
          { userId: "u_bot", source: "spoke" },
          { userId: "u_peer", source: "mention" },
        ],
      });
      expect(readHasUnread("u_bot", "th_1")).toBe(0);
      expect(readHasUnread("u_peer", "th_1")).toBe(1);
      expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_bot", ["ch_parent"])).toEqual([]);

      // Peer replies: seq advances -> bot's cursor flips 0 -> 1.
      await createMessage(db, {
        channelId: "th_1",
        authorId: "u_peer",
        authorKind: "human",
        content: "peer replies",
        participants: [{ userId: "u_peer", source: "spoke" }],
      });
      expect(readHasUnread("u_bot", "th_1")).toBe(1);
      expect(readHasUnread("u_peer", "th_1")).toBe(0);
      expect((await buildParticipatingUnreadCandidateThreadsQuery(db, "u_bot", ["ch_parent"])).map((t) => t.id)).toEqual(["th_1"]);

      // Bot acks up to seq 2 -> has_unread flips 1 -> 0.
      await advanceCursor(db, "u_bot", "th_1", 2, { actorKind: "bot" });
      expect(readHasUnread("u_bot", "th_1")).toBe(0);
      expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_bot", ["ch_parent"])).toEqual([]);

      // Peer replies again -> has_unread flips 0 -> 1, then bulk mark-all-read clears back to 0.
      await createMessage(db, {
        channelId: "th_1",
        authorId: "u_peer",
        authorKind: "human",
        content: "peer follow-up",
        participants: [{ userId: "u_peer", source: "spoke" }],
      });
      expect(readHasUnread("u_bot", "th_1")).toBe(1);
      await markAllServerChannelsRead(db, "u_bot", ["ch_parent", "th_1"]);
      expect(readHasUnread("u_bot", "th_1")).toBe(0);
      expect(await buildParticipatingUnreadCandidateThreadsQuery(db, "u_bot", ["ch_parent"])).toEqual([]);

      // Verify SQLite uses the partial index idx_cursor_account_unread.
      const planRows = sqlite.prepare(`
        EXPLAIN QUERY PLAN
        SELECT c.id FROM account_channel_cursor cur
        INNER JOIN community_channel c ON c.id = cur.channel_id
        WHERE cur.account_id = ? AND cur.participating = 1 AND cur.has_unread = 1
          AND c.type = 'thread' AND c.parent_channel_id IN (?)
      `).all("u_bot", "ch_parent") as Array<{ detail: string }>;
      expect(planRows.map((r) => r.detail).join(" ")).toContain("idx_cursor_account_unread");
    } finally {
      sqlite.close();
    }
  });
});
