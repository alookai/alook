import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMention,
  communityMessage,
  communityNotificationSetting,
  communityQuestionTodo,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { getAccountAttentionProjection } from "../../src/db/queries/community/attention";
import { listEligibleUnreadChannels } from "../../src/db/queries/community/inbox";
import { listUnreadMentions, listUnreadMentionScopes, markChannelMentionsReadBuilder } from "../../src/db/queries/community/mention";
import { createMessage } from "../../src/db/queries/community/message";
import { loadUserNotificationSettingLookup } from "../../src/db/queries/community/notification-eligibility";
import { markReadToExistingMessageBuilder } from "../../src/db/queries/community/read-state";
import {
  buildDecisionCardEmbed,
  DecisionCardInputSchema,
  type DecisionCardAssignee,
} from "../../src/community/decision-card";

function makeCardEmbeds(assignees: DecisionCardAssignee[], summary = "Approve rollout") {
  const embed = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary,
      questions: [
        {
          id: "q1",
          question: "Proceed with release?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    }),
    assignees,
  );
  return JSON.stringify([embed]);
}

describe("HTTP account attention muted mention suppression", () => {
  it("suppresses level='nothing' mentions across public text, private text, thread, forum, and group_dm while keeping unmuted scopes", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
        { id: "peer", name: "Peer", email: "peer@example.test", discriminator: "0003" },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Workspace",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_1", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityCategory).values([
        { id: "cat_pub", serverId: "srv_1", name: "Public", position: 0, private: 0 },
        { id: "cat_priv", serverId: "srv_1", name: "Private", position: 1, private: 1 },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_pub_muted", serverId: "srv_1", categoryId: "cat_pub", name: "general", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_pub_live", serverId: "srv_1", categoryId: "cat_pub", name: "alerts", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_priv_muted", serverId: "srv_1", categoryId: "cat_priv", name: "secret", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_forum_muted", serverId: "srv_1", categoryId: "cat_pub", name: "ideas", type: "forum", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_thread_parent", serverId: "srv_1", categoryId: "cat_pub", name: "discussion", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "grp_muted", serverId: null, categoryId: null, name: "Muted Crew", type: "group_dm", creatorId: "author", createdAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_thread_opener", channelId: "ch_thread_parent", authorId: "author", content: "Thread starter", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
        { id: "m_forum_opener", channelId: "ch_forum_muted", authorId: "author", content: "Forum post @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:01:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_thread_muted", serverId: "srv_1", categoryId: "cat_pub", name: "Muted thread", type: "thread", parentChannelId: "ch_thread_parent", parentMessageId: "m_thread_opener", createdAt: "2026-01-02T00:00:00.000Z" },
        { id: "ch_forum_post", serverId: "srv_1", categoryId: "cat_pub", name: "Forum post", type: "thread", parentChannelId: "ch_forum_muted", parentMessageId: "m_forum_opener", createdAt: "2026-01-02T00:01:00.000Z" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm_priv_viewer", channelId: "ch_priv_muted", userId: "viewer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_thread_notify", channelId: "ch_thread_muted", userId: "viewer", relation: "notify", source: "added", addedAt: "2026-01-02T00:00:00.000Z" },
        { id: "cm_grp_viewer", channelId: "grp_muted", userId: "viewer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_grp_author", channelId: "grp_muted", userId: "author", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_grp_peer", channelId: "grp_muted", userId: "peer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityReadState).values([
        { id: "rs_parent", userId: "viewer", channelId: "ch_thread_parent", lastReadAt: "2026-01-02T00:00:30.000Z", lastReadMessageId: "m_thread_opener", lastReadSeq: 1 },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_pub_muted", channelId: "ch_pub_muted", authorId: "author", content: "hi @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:02:00.000Z" },
        { id: "m_priv_muted", channelId: "ch_priv_muted", authorId: "author", content: "secret @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:03:00.000Z" },
        { id: "m_thread_muted", channelId: "ch_thread_muted", authorId: "author", content: "thread @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:04:00.000Z" },
        { id: "m_grp_muted", channelId: "grp_muted", authorId: "author", content: "group @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:05:00.000Z" },
        { id: "m_pub_live", channelId: "ch_pub_live", authorId: "author", content: "live @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:01:30.000Z" },
      ]).run();
      await db.insert(communityMention).values([
        { id: "men_pub_muted", messageId: "m_pub_muted", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:02:00.000Z" },
        { id: "men_priv_muted", messageId: "m_priv_muted", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:03:00.000Z" },
        { id: "men_thread_muted", messageId: "m_thread_muted", userId: "viewer", kind: "reply", read: 0, createdAt: "2026-01-02T00:04:00.000Z" },
        { id: "men_forum_muted", messageId: "m_forum_opener", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "men_grp_muted", messageId: "m_grp_muted", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:05:00.000Z" },
        { id: "men_pub_live", messageId: "m_pub_live", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:01:30.000Z" },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_pub", userId: "viewer", channelId: "ch_pub_muted", level: "nothing" },
        { id: "ns_priv", userId: "viewer", channelId: "ch_priv_muted", level: "nothing" },
        { id: "ns_thread", userId: "viewer", channelId: "ch_thread_muted", level: "nothing" },
        { id: "ns_forum", userId: "viewer", channelId: "ch_forum_muted", level: "nothing" },
        { id: "ns_grp", userId: "viewer", channelId: "grp_muted", level: "nothing" },
      ]).run();

      const snapshot = await getAccountAttentionProjection(db, "viewer", 1);

      const activeScopes = snapshot.scopes.filter((scope) => scope.ordinaryUnread || scope.attentionCount > 0);
      expect(activeScopes.map((scope) => scope.scopeId)).toEqual(["ch_pub_live"]);
      expect(activeScopes[0]).toMatchObject({ scopeId: "ch_pub_live", ordinaryUnread: true, passiveUnread: true, attentionCount: 1 });
      const passiveScopes = snapshot.scopes.filter((scope) => !scope.ordinaryUnread && scope.attentionCount === 0);
      expect(passiveScopes.map((scope) => scope.scopeId).sort()).toEqual([
        "ch_forum_muted",
        "ch_priv_muted",
        "ch_pub_muted",
        "ch_thread_muted",
        "grp_muted",
      ]);
      for (const scope of passiveScopes) {
        expect(scope).toMatchObject({
          ordinaryUnread: false,
          passiveUnread: true,
          attentionCount: 0,
          lastAttentionSeq: null,
        });
        expect(scope.unreadCount).toBeUndefined();
      }
      expect(snapshot.items.map((item) => item.id)).toEqual(["mention:men_pub_live"]);
      expect(snapshot.items.filter((item) => item.kind === "forum_post")).toEqual([]);
      expect(snapshot.included.groupDms?.map((group) => group.id)).toEqual(["grp_muted"]);
      expect(snapshot.truncated).toBe(false);

      // Legacy visibleChannelIds and non-anchor scopes respect settings identically.
      const settings = await loadUserNotificationSettingLookup(db, "viewer");
      const allChannelIds = ["ch_pub_muted", "ch_pub_live", "ch_priv_muted", "ch_thread_muted", "ch_forum_muted", "grp_muted"];
      const legacyMentions = await listUnreadMentions(db, "viewer", { visibleChannelIds: allChannelIds, limit: 1, settings });
      expect(legacyMentions.map((row) => row.mention.id)).toEqual(["men_pub_live"]);
      const legacyScopes = await listUnreadMentionScopes(db, "viewer", allChannelIds, { settings });
      expect(legacyScopes.map((row) => row.channelId)).toEqual(["ch_pub_live"]);
    } finally {
      sqlite.close();
    }
  });

  it("enforces thread > parent > server precedence and accurate truncation when muted mentions outnumber the limit", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_muted",
        name: "Muted Server",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_muted", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_muted", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_inherit_muted", serverId: "srv_muted", name: "inherit", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_parent_mentions", serverId: "srv_muted", name: "parent-mentions", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_open_1", channelId: "ch_inherit_muted", authorId: "author", content: "Opener 1", seq: 1, createdAt: "2026-01-02T00:00:00.000Z" },
        { id: "m_open_2", channelId: "ch_parent_mentions", authorId: "author", content: "Opener 2", seq: 1, createdAt: "2026-01-02T00:00:01.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "th_unmuted_override", serverId: "srv_muted", name: "Thread Override", type: "thread", parentChannelId: "ch_inherit_muted", parentMessageId: "m_open_1", createdAt: "2026-01-02T00:00:00.000Z" },
        { id: "th_muted_override", serverId: "srv_muted", name: "Muted Thread Override", type: "thread", parentChannelId: "ch_parent_mentions", parentMessageId: "m_open_2", createdAt: "2026-01-02T00:00:01.000Z" },
      ]).run();
      await db.insert(communityReadState).values([
        { id: "rs_1", userId: "viewer", channelId: "ch_inherit_muted", lastReadAt: "2026-01-02T00:00:05.000Z", lastReadMessageId: "m_open_1", lastReadSeq: 1 },
        { id: "rs_2", userId: "viewer", channelId: "ch_parent_mentions", lastReadAt: "2026-01-02T00:00:05.000Z", lastReadMessageId: "m_open_2", lastReadSeq: 1 },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_srv", userId: "viewer", serverId: "srv_muted", level: "nothing" },
        { id: "ns_parent_mentions", userId: "viewer", channelId: "ch_parent_mentions", level: "mentions" },
        { id: "ns_th_unmuted", userId: "viewer", channelId: "th_unmuted_override", level: "mentions" },
        { id: "ns_th_muted", userId: "viewer", channelId: "th_muted_override", level: "nothing" },
      ]).run();

      // Two older eligible mentions (one in parent-mentions, one in thread overriding muted server/parent).
      await db.insert(communityMessage).values([
        { id: "m_ok_1", channelId: "ch_parent_mentions", authorId: "author", content: "ok 1", seq: 2, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "m_ok_2", channelId: "th_unmuted_override", authorId: "author", content: "ok 2", seq: 1, createdAt: "2026-01-02T00:02:00.000Z" },
      ]).run();
      await db.insert(communityMention).values([
        { id: "men_ok_1", messageId: "m_ok_1", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "men_ok_2", messageId: "m_ok_2", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:02:00.000Z" },
      ]).run();

      // Five newer muted mentions (inherited server mute + explicit thread mute) that would crowd out limit=2 if filtered post-limit.
      for (let i = 1; i <= 5; i += 1) {
        const channelId = i <= 3 ? "ch_inherit_muted" : "th_muted_override";
        const seq = i <= 3 ? i + 1 : i;
        const ts = `2026-01-02T00:1${i}:00.000Z`;
        await db.insert(communityMessage).values({
          id: `m_muted_${i}`,
          channelId,
          authorId: "author",
          content: `muted ${i}`,
          seq,
          createdAt: ts,
        }).run();
        await db.insert(communityMention).values({
          id: `men_muted_${i}`,
          messageId: `m_muted_${i}`,
          userId: "viewer",
          kind: "mention",
          read: 0,
          createdAt: ts,
        }).run();
      }

      const exactFit = await getAccountAttentionProjection(db, "viewer", 2);
      expect(exactFit.scopes.filter((s) => s.ordinaryUnread || s.attentionCount > 0).map((s) => s.scopeId).sort()).toEqual(["ch_parent_mentions", "th_unmuted_override"]);
      expect(exactFit.scopes.find((s) => s.scopeId === "ch_inherit_muted")).toMatchObject({
        ordinaryUnread: false,
        passiveUnread: true,
        attentionCount: 0,
        lastUnreadSeq: 4,
      });
      expect(exactFit.items.map((item) => item.id)).toEqual(["mention:men_ok_2", "mention:men_ok_1"]);
      expect(exactFit.truncated).toBe(false);

      const truncated = await getAccountAttentionProjection(db, "viewer", 1);
      expect(truncated.scopes.filter((s) => s.ordinaryUnread || s.attentionCount > 0).map((s) => s.scopeId).sort()).toEqual(["ch_parent_mentions", "th_unmuted_override"]);
      expect(truncated.items.map((item) => item.id)).toEqual(["mention:men_ok_2"]);
      expect(truncated.truncated).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("suppresses regular mentions in a Nothing-muted channel while keeping an assigned question card pending and hydrated for Inbox", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "bot", name: "Helper", email: "helper@example.test", discriminator: "0002", isBot: true },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Ops",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "owner", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_bot", serverId: "srv_1", userId: "bot", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "ch_nothing",
        serverId: "srv_1",
        name: "quiet-channel",
        type: "text",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityNotificationSetting).values({
        id: "ns_nothing",
        userId: "viewer",
        channelId: "ch_nothing",
        level: "nothing",
      }).run();
      await db.insert(communityMessage).values([
        {
          id: "m_regular_mention",
          channelId: "ch_nothing",
          authorId: "bot",
          content: "Heads up @Viewer#0001",
          type: "default",
          seq: 1,
          createdAt: "2026-01-02T00:01:00.000Z",
        },
        {
          id: "m_question_card",
          channelId: "ch_nothing",
          authorId: "bot",
          content: "Please decide @Viewer#0001",
          type: "question",
          embeds: makeCardEmbeds([{ userId: "viewer", handle: "Viewer#0001" }]),
          seq: 2,
          createdAt: "2026-01-02T00:02:00.000Z",
        },
      ]).run();
      await db.insert(communityMention).values([
        { id: "men_regular", messageId: "m_regular_mention", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "men_question", messageId: "m_question_card", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:02:00.000Z" },
      ]).run();
      await db.insert(communityQuestionTodo).values({
        userId: "viewer",
        messageId: "m_question_card",
        channelId: "ch_nothing",
        createdAt: "2026-01-02T00:02:00.000Z",
      }).run();

      const snapshot = await getAccountAttentionProjection(db, "viewer", 50);

      expect(snapshot.scopes).toEqual([expect.objectContaining({
        scopeId: "ch_nothing",
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 2,
        attentionCount: 0,
        lastAttentionSeq: null,
      })]);
      expect(snapshot.items.filter((item) => item.kind === "mention" || item.kind === "reply")).toEqual([]);
      expect(snapshot.items).toEqual([
        expect.objectContaining({
          id: "question:m_question_card",
          kind: "question",
          scopeId: "ch_nothing",
          messageId: "m_question_card",
        }),
      ]);
      expect(snapshot.included.channels).toEqual([
        expect.objectContaining({ id: "ch_nothing", serverId: "srv_1", name: "quiet-channel" }),
      ]);
      expect(snapshot.included.messages).toEqual([
        expect.objectContaining({ id: "m_question_card", channelId: "ch_nothing", type: "question" }),
      ]);
      expect(snapshot.truncated).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("emits passiveUnread for mentions-only unmentioned scopes, preserves mixed mentions lastUnreadSeq, excludes blocked 1:1 DMs, and clears on read", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
        { id: "blocked_peer", name: "Blocked", email: "blocked@example.test", discriminator: "0003" },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Workspace",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_1", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityFriendship).values({
        id: "fr_block",
        requesterId: "viewer",
        addresseeId: "blocked_peer",
        status: "blocked",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityChannel).values([
        { id: "ch_mentions_plain", serverId: "srv_1", name: "mentions-plain", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_mentions_mixed", serverId: "srv_1", name: "mentions-mixed", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_forum_mentions", serverId: "srv_1", name: "forum-mentions", type: "forum", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "dm_muted", serverId: null, name: null, type: "dm", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "dm_blocked", serverId: null, name: null, type: "dm", createdAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "cm_dm_v", channelId: "dm_muted", userId: "viewer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_dm_a", channelId: "dm_muted", userId: "author", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_blk_v", channelId: "dm_blocked", userId: "viewer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
        { id: "cm_blk_b", channelId: "dm_blocked", userId: "blocked_peer", relation: "access", source: "added", addedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_1", userId: "viewer", channelId: "ch_mentions_plain", level: "mentions" },
        { id: "ns_2", userId: "viewer", channelId: "ch_mentions_mixed", level: "mentions" },
        { id: "ns_3", userId: "viewer", channelId: "ch_forum_mentions", level: "mentions" },
        { id: "ns_4", userId: "viewer", channelId: "dm_muted", level: "nothing" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "m_plain_1", channelId: "ch_mentions_plain", authorId: "author", content: "plain update", seq: 1, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "m_mix_1", channelId: "ch_mentions_mixed", authorId: "author", content: "before mention", seq: 1, createdAt: "2026-01-02T00:01:00.000Z" },
        { id: "m_mix_2", channelId: "ch_mentions_mixed", authorId: "author", content: "ping @Viewer#0001", seq: 2, createdAt: "2026-01-02T00:02:00.000Z" },
        { id: "m_mix_3", channelId: "ch_mentions_mixed", authorId: "author", content: "after mention", seq: 3, createdAt: "2026-01-02T00:03:00.000Z" },
        { id: "m_mix_4", channelId: "ch_mentions_mixed", authorId: "author", content: "latest plain", seq: 4, createdAt: "2026-01-02T00:04:00.000Z" },
        { id: "m_forum_1", channelId: "ch_forum_mentions", authorId: "author", content: "Unmentioned post", seq: 1, createdAt: "2026-01-02T00:02:00.000Z" },
        { id: "m_dm_1", channelId: "dm_muted", authorId: "author", content: "quiet dm", seq: 1, createdAt: "2026-01-02T00:02:00.000Z" },
        { id: "m_blk_1", channelId: "dm_blocked", authorId: "blocked_peer", content: "blocked msg", seq: 1, createdAt: "2026-01-02T00:02:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "th_forum_post_1",
        serverId: "srv_1",
        name: "Unmentioned post",
        type: "thread",
        parentChannelId: "ch_forum_mentions",
        parentMessageId: "m_forum_1",
        createdAt: "2026-01-02T00:02:00.000Z",
      }).run();
      await db.insert(communityMention).values({
        id: "men_mix_2",
        messageId: "m_mix_2",
        userId: "viewer",
        kind: "mention",
        read: 0,
        createdAt: "2026-01-02T00:02:00.000Z",
      }).run();

      const initial = await getAccountAttentionProjection(db, "viewer", 50);
      expect(initial.scopes.map((s) => s.scopeId).sort()).toEqual([
        "ch_forum_mentions",
        "ch_mentions_mixed",
        "ch_mentions_plain",
        "dm_muted",
      ]);
      expect(initial.scopes.find((s) => s.scopeId === "dm_blocked")).toBeUndefined();
      expect(initial.scopes.find((s) => s.scopeId === "ch_mentions_plain")).toMatchObject({
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 1,
        attentionCount: 0,
      });
      expect(initial.scopes.find((s) => s.scopeId === "ch_forum_mentions")).toMatchObject({
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 1,
        attentionCount: 0,
      });
      expect(initial.items.filter((i) => i.kind === "forum_post")).toEqual([]);
      expect(initial.scopes.find((s) => s.scopeId === "ch_mentions_mixed")).toEqual({
        scopeId: "ch_mentions_mixed",
        channelId: "ch_mentions_mixed",
        serverId: "srv_1",
        parentChannelId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: 2,
        attentionCount: 1,
      });
      expect(initial.scopes.find((s) => s.scopeId === "dm_muted")).toMatchObject({
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 1,
        attentionCount: 0,
      });

      // Reading through the mention (seq 2) clears active mention/ordinary unread but retains passiveUnread through seq 4.
      await db.insert(communityReadState).values({
        id: "rs_mix_2",
        userId: "viewer",
        channelId: "ch_mentions_mixed",
        lastReadAt: "2026-01-02T00:02:00.000Z",
        lastReadMessageId: "m_mix_2",
        lastReadSeq: 2,
      }).run();
      sqlite.prepare("UPDATE community_mention SET read = 1 WHERE id = 'men_mix_2'").run();
      const afterMentionRead = await getAccountAttentionProjection(db, "viewer", 50);
      expect(afterMentionRead.scopes.find((s) => s.scopeId === "ch_mentions_mixed")).toEqual({
        scopeId: "ch_mentions_mixed",
        channelId: "ch_mentions_mixed",
        serverId: "srv_1",
        parentChannelId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      });

      // Reading past seq 4 clears passiveUnread completely.
      sqlite.prepare("UPDATE community_read_state SET last_read_seq = 4, last_read_message_id = 'm_mix_4', last_read_at = '2026-01-02T00:04:00.000Z' WHERE id = 'rs_mix_2'").run();
      const afterFullRead = await getAccountAttentionProjection(db, "viewer", 50);
      expect(afterFullRead.scopes.find((s) => s.scopeId === "ch_mentions_mixed")).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("omits passiveUnread on mentionScopeRows-only non-participating threads so dismissing the mention clears the dot", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Workspace",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_1", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "ch_parent",
        serverId: "srv_1",
        name: "general",
        type: "text",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityMessage).values({
        id: "m_opener",
        channelId: "ch_parent",
        authorId: "author",
        content: "Thread starter",
        seq: 1,
        createdAt: "2026-01-02T00:00:00.000Z",
      }).run();
      await db.insert(communityReadState).values({
        id: "rs_parent",
        userId: "viewer",
        channelId: "ch_parent",
        lastReadMessageId: "m_opener",
        lastReadAt: "2026-01-02T00:00:00.000Z",
        lastReadSeq: 1,
      }).run();
      await db.insert(communityChannel).values({
        id: "th_non_part",
        serverId: "srv_1",
        name: "Thread starter",
        type: "thread",
        parentChannelId: "ch_parent",
        parentMessageId: "m_opener",
        createdAt: "2026-01-02T00:00:00.000Z",
      }).run();
      await db.insert(communityMessage).values({
        id: "m_ping",
        channelId: "th_non_part",
        authorId: "author",
        content: "ping @Viewer#0001",
        seq: 1,
        createdAt: "2026-01-02T00:01:00.000Z",
      }).run();
      await db.insert(communityMention).values({
        id: "men_non_part",
        messageId: "m_ping",
        userId: "viewer",
        kind: "mention",
        read: 0,
        createdAt: "2026-01-02T00:01:00.000Z",
      }).run();

      const snapshot = await getAccountAttentionProjection(db, "viewer", 50);
      const threadScope = snapshot.scopes.find((s) => s.scopeId === "th_non_part");
      expect(threadScope).toEqual({
        scopeId: "th_non_part",
        channelId: "th_non_part",
        serverId: "srv_1",
        parentChannelId: "ch_parent",
        ordinaryUnread: false,
        lastUnreadSeq: 1,
        lastAttentionSeq: 1,
        attentionCount: 1,
      });
      expect(threadScope?.passiveUnread).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it("probes muted and mentions-only backlogs in O(1) per channel via LIMIT 1 without COUNT(*) or mention EXISTS", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Workspace",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_1", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_muted_rs", serverId: "srv_1", name: "muted-with-rs", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_muted_no_rs", serverId: "srv_1", name: "muted-no-rs", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_mentions_backlog", serverId: "srv_1", name: "mentions-backlog", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_m1", userId: "viewer", channelId: "ch_muted_rs", level: "nothing" },
        { id: "ns_m2", userId: "viewer", channelId: "ch_muted_no_rs", level: "nothing" },
        { id: "ns_m3", userId: "viewer", channelId: "ch_mentions_backlog", level: "mentions" },
      ]).run();
      await db.insert(communityReadState).values({
        id: "rs_m1",
        userId: "viewer",
        channelId: "ch_muted_rs",
        lastReadMessageId: "m_rs_1",
        lastReadAt: "2026-01-02T00:00:01.000Z",
        lastReadSeq: 1,
      }).run();
      const backlog = [];
      for (let seq = 1; seq <= 40; seq++) {
        const ts = `2026-01-02T00:00:${String(seq).padStart(2, "0")}.000Z`;
        backlog.push(
          { id: `m_rs_${seq}`, channelId: "ch_muted_rs", authorId: "author", content: `muted ${seq}`, seq, createdAt: ts },
          { id: `m_nors_${seq}`, channelId: "ch_muted_no_rs", authorId: "author", content: `nors ${seq}`, seq, createdAt: ts },
          { id: `m_men_${seq}`, channelId: "ch_mentions_backlog", authorId: "author", content: `plain ${seq}`, seq, createdAt: ts },
        );
      }
      await db.insert(communityMessage).values(backlog).run();

      const capturedSql: Array<{ sql: string; plan: string[] }> = [];
      const origPrepare = sqlite.prepare.bind(sqlite);
      sqlite.prepare = ((sqlText: string) => {
        const stmt = origPrepare(sqlText);
        if (/SELECT/i.test(sqlText) && !/EXPLAIN/i.test(sqlText)) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            const planRows = origPrepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...args) as Array<{ detail: string }>;
            capturedSql.push({ sql: sqlText, plan: planRows.map((row) => row.detail) });
            return origAll(...args);
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof sqlite.prepare;

      try {
        // Exercise explicit visibleChannelIds branch with includePassive: true (also covers route fallback).
        const rows = await listEligibleUnreadChannels(
          db,
          "viewer",
          ["ch_muted_rs", "ch_muted_no_rs", "ch_mentions_backlog"],
          { includePassive: true },
        );
        expect(rows.map((r) => ({ id: r.channelId, seq: r.lastUnreadSeq, ordinary: r.ordinaryUnread, count: r.unreadCount }))
          .sort((a, b) => a.id.localeCompare(b.id)))
          .toEqual([
            { id: "ch_mentions_backlog", seq: 40, ordinary: false, count: 0 },
            { id: "ch_muted_no_rs", seq: 40, ordinary: false, count: 0 },
            { id: "ch_muted_rs", seq: 40, ordinary: false, count: 0 },
          ]);

        // Passive probe uses LIMIT 1 scalar index seeks without COUNT(*) or community_mention EXISTS.
        const passiveProbe = capturedSql.find((entry) => entry.sql.includes("passive_msg"));
        expect(passiveProbe).toBeDefined();
        expect(passiveProbe!.sql).toMatch(/ORDER BY passive_msg\.seq DESC\s+LIMIT 1/i);
        expect(passiveProbe!.sql).toMatch(/ORDER BY passive_msg\.created_at DESC\s+LIMIT 1/i);
        expect(passiveProbe!.sql).not.toMatch(/COUNT\(/i);
        expect(passiveProbe!.sql).not.toMatch(/community_mention/i);
        expect(passiveProbe!.plan.some((line) => line.includes("idx_message_channel_seq"))).toBe(true);
        expect(passiveProbe!.plan.some((line) => line.includes("idx_message_channel_created"))).toBe(true);

        // No GROUP BY / COUNT(*) aggregation ran for the muted-only channels when no `all`-level channels exist.
        const activeAggQueries = capturedSql.filter((entry) => /GROUP BY/i.test(entry.sql));
        expect(activeAggQueries).toHaveLength(1); // Only the mentions-level query driven via idx_mention_user_channel_seq
        expect(activeAggQueries[0]!.sql).not.toMatch(/EXISTS\s*\(/i);
        expect(activeAggQueries[0]!.plan.some((line) => line.includes("idx_mention_user_channel_seq"))).toBe(true);
      } finally {
        sqlite.prepare = origPrepare;
      }
    } finally {
      sqlite.close();
    }
  });

  it("keeps mentions-only channels strict (ordinaryUnread: false, exact mention count), supports mentions-only forum openers, and advances watermarks cleanly across mark-read, human replies, and stale read=0 mentions", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001", isBot: false },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002", isBot: false },
      ]).run();
      await db.insert(communityServer).values({
        id: "srv_1",
        name: "Workspace",
        discriminator: "0001",
        ownerId: "viewer",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).run();
      await db.insert(communityServerMember).values([
        { id: "sm_viewer", serverId: "srv_1", userId: "viewer", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
        { id: "sm_author", serverId: "srv_1", userId: "author", role: "member", joinedAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "ch_mentions", serverId: "srv_1", name: "alerts", type: "text", createdAt: "2026-01-01T00:00:00.000Z" },
        { id: "ch_forum_mentions", serverId: "srv_1", name: "forum-alerts", type: "forum", createdAt: "2026-01-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityNotificationSetting).values([
        { id: "ns_1", userId: "viewer", channelId: "ch_mentions", level: "mentions" },
        { id: "ns_2", userId: "viewer", channelId: "ch_forum_mentions", level: "mentions" },
      ]).run();

      // Old read watermark at seq 1, followed by deep non-mention chatter + 2 mentions + trailing non-mention.
      await db.insert(communityMessage).values([
        { id: "m1", channelId: "ch_mentions", authorId: "author", content: "old read", seq: 1, createdAt: "2026-01-02T00:00:01.000Z" },
        { id: "m2", channelId: "ch_mentions", authorId: "author", content: "plain 2", seq: 2, createdAt: "2026-01-02T00:00:02.000Z" },
        { id: "m3", channelId: "ch_mentions", authorId: "author", content: "ping 1 @Viewer#0001", seq: 3, createdAt: "2026-01-02T00:00:03.000Z" },
        { id: "m4", channelId: "ch_mentions", authorId: "author", content: "plain 4", seq: 4, createdAt: "2026-01-02T00:00:04.000Z" },
        { id: "m5", channelId: "ch_mentions", authorId: "author", content: "ping 2 @Viewer#0001", seq: 5, createdAt: "2026-01-02T00:00:05.000Z" },
        { id: "m6", channelId: "ch_mentions", authorId: "author", content: "trailing plain 6", seq: 6, createdAt: "2026-01-02T00:00:06.000Z" },
        { id: "mf1", channelId: "ch_forum_mentions", authorId: "author", content: "Forum ping @Viewer#0001", seq: 1, createdAt: "2026-01-02T00:00:07.000Z" },
      ]).run();
      await db.insert(communityChannel).values({
        id: "th_forum_ping",
        serverId: "srv_1",
        name: "Forum ping",
        type: "thread",
        parentChannelId: "ch_forum_mentions",
        parentMessageId: "mf1",
        createdAt: "2026-01-02T00:00:07.000Z",
      }).run();
      await db.insert(communityReadState).values({
        id: "rs_1",
        userId: "viewer",
        channelId: "ch_mentions",
        lastReadMessageId: "m1",
        lastReadAt: "2026-01-02T00:00:01.000Z",
        lastReadSeq: 1,
      }).run();
      // Include a historical stale read=0 mention at seq 1 (already <= lastReadSeq) — must never resurface!
      await db.insert(communityMention).values([
        { id: "men_stale_1", messageId: "m1", channelId: "ch_mentions", messageSeq: 1, userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:00:01.000Z" },
        { id: "men_3", messageId: "m3", channelId: "ch_mentions", messageSeq: 3, userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:00:03.000Z" },
        { id: "men_5", messageId: "m5", channelId: "ch_mentions", messageSeq: 5, userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:00:05.000Z" },
        { id: "men_f1", messageId: "mf1", channelId: "ch_forum_mentions", messageSeq: 1, userId: "viewer", kind: "mention", read: 0, createdAt: "2026-01-02T00:00:07.000Z" },
      ]).run();

      const snap1 = await getAccountAttentionProjection(db, "viewer", 50);
      expect(snap1.scopes.find((s) => s.scopeId === "ch_mentions")).toEqual({
        scopeId: "ch_mentions",
        channelId: "ch_mentions",
        serverId: "srv_1",
        parentChannelId: null,
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 6,
        lastAttentionSeq: 5,
        attentionCount: 2,
      });
      expect(snap1.items.filter((i) => i.scopeId === "ch_mentions").map((i) => i.messageId)).toEqual(["m5", "m3"]);
      expect(snap1.items.filter((i) => i.kind === "forum_post").map((i) => i.messageId)).toEqual(["mf1"]);

      // Clicking ✓ advances watermark through seq 6 and marks mentions <= 6 read.
      await db.batch([
        markReadToExistingMessageBuilder(db, {
          userId: "viewer",
          channelId: "ch_mentions",
          message: { id: "m6", channelId: "ch_mentions", createdAt: "2026-01-02T00:00:06.000Z", seq: 6 },
        }),
        markChannelMentionsReadBuilder(db, "viewer", "ch_mentions", 6),
      ] as any);
      const snapAfterMark = await getAccountAttentionProjection(db, "viewer", 50);
      expect(snapAfterMark.scopes.find((s) => s.scopeId === "ch_mentions")).toBeUndefined();

      // New non-mention + new @mention arrive after mark-read -> only the new @mention surfaces.
      await db.insert(communityMessage).values([
        { id: "m7", channelId: "ch_mentions", authorId: "author", content: "plain 7", seq: 7, createdAt: "2026-01-02T00:00:08.000Z" },
        { id: "m8", channelId: "ch_mentions", authorId: "author", content: "ping 3 @Viewer#0001", seq: 8, createdAt: "2026-01-02T00:00:09.000Z" },
      ]).run();
      await db.insert(communityMention).values({
        id: "men_8",
        messageId: "m8",
        channelId: "ch_mentions",
        messageSeq: 8,
        userId: "viewer",
        kind: "mention",
        read: 0,
        createdAt: "2026-01-02T00:00:09.000Z",
      }).run();
      const snapAfterNewPing = await getAccountAttentionProjection(db, "viewer", 50);
      expect(snapAfterNewPing.scopes.find((s) => s.scopeId === "ch_mentions")).toMatchObject({
        ordinaryUnread: false,
        passiveUnread: true,
        lastUnreadSeq: 8,
        lastAttentionSeq: 8,
        attentionCount: 1,
      });
      expect(snapAfterNewPing.items.filter((i) => i.scopeId === "ch_mentions").map((i) => i.messageId)).toEqual(["m8"]);

      // Human reply via createMessage advances last_read_seq AND marks prior channel mentions read=1 atomically.
      sqlite.prepare("INSERT OR REPLACE INTO community_message_seq (channel_id, next_seq) VALUES ('ch_mentions', 8)").run();
      await createMessage(db, {
        channelId: "ch_mentions",
        authorId: "viewer",
        authorKind: "human",
        content: "On it!",
      });
      const mentionRow = sqlite.prepare("SELECT read FROM community_mention WHERE id = 'men_8'").get() as { read: number };
      expect(mentionRow.read).toBe(1);
      const snapAfterReply = await getAccountAttentionProjection(db, "viewer", 50);
      expect(snapAfterReply.scopes.find((s) => s.scopeId === "ch_mentions")).toBeUndefined();
      expect(snapAfterReply.items.filter((i) => i.scopeId === "ch_mentions")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
