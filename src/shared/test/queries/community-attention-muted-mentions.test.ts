import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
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
import { listUnreadMentions, listUnreadMentionScopes } from "../../src/db/queries/community/mention";
import { loadUserNotificationSettingLookup } from "../../src/db/queries/community/notification-eligibility";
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

      expect(snapshot.scopes.map((scope) => scope.scopeId)).toEqual(["ch_pub_live"]);
      expect(snapshot.scopes[0]).toMatchObject({ scopeId: "ch_pub_live", attentionCount: 1 });
      expect(snapshot.items.map((item) => item.id)).toEqual(["mention:men_pub_live"]);
      expect(snapshot.included.groupDms).toBeUndefined();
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
      expect(exactFit.scopes.map((s) => s.scopeId).sort()).toEqual(["ch_parent_mentions", "th_unmuted_override"]);
      expect(exactFit.items.map((item) => item.id)).toEqual(["mention:men_ok_2", "mention:men_ok_1"]);
      expect(exactFit.truncated).toBe(false);

      const truncated = await getAccountAttentionProjection(db, "viewer", 1);
      expect(truncated.scopes.map((s) => s.scopeId).sort()).toEqual(["ch_parent_mentions", "th_unmuted_override"]);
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

      expect(snapshot.scopes).toEqual([]);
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
});
