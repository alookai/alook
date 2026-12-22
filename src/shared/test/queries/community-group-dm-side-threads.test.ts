import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  accountChannelCursor,
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityNotificationSetting,
  communityQuestionTodo,
  communityUserProfile,
} from "../../src/db/community-schema";
import { communityBotBinding, communityMachine } from "../../src/db/community-machine-schema";
import { user } from "../../src/db/schema";
import { getAccountAttentionProjection } from "../../src/db/queries/community/attention";
import { markAllDmsRead } from "../../src/db/queries/community/read-state";
import { listFollowingBotsForParentMessage, listFollowingBotsForUserDms } from "../../src/db/queries/community/bot-follow";
import { AccountAttentionProjectionSchema } from "../../src/community/attention";
import {
  buildDecisionCardEmbed,
  DECISION_CARD_MESSAGE_TYPE,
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
          question: "Ship?",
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

describe("group_dm side threads across attention, markAllDmsRead, and DM following bots", () => {
  it("projects ordinary unreads, mentions, mute precedence, preserved assigned question_todo, and markAllDmsRead", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
        { id: "author", name: "Author", email: "author@example.test", discriminator: "0002" },
        { id: "peer", name: "Peer", email: "peer@example.test", discriminator: "0003" },
      ]).run();

      await db.insert(communityChannel).values([
        { id: "gdm_live", serverId: null, name: "Launch Crew", type: "group_dm", creatorId: "author", createdAt: "2026-12-01T00:00:00.000Z" },
        { id: "gdm_muted", serverId: null, name: "Muted Crew", type: "group_dm", creatorId: "author", createdAt: "2026-12-01T00:00:00.000Z" },
      ]).run();

      await db.insert(communityMessage).values([
        { id: "op_live_1", channelId: "gdm_live", authorId: "author", content: "Release checklist", seq: 1, createdAt: "2026-12-01T00:01:00.000Z" },
        { id: "op_live_2", channelId: "gdm_live", authorId: "author", content: "Muted side thread opener", seq: 2, createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "op_muted_1", channelId: "gdm_muted", authorId: "author", content: "Inherited mute opener", seq: 1, createdAt: "2026-12-01T00:03:00.000Z" },
        { id: "op_muted_2", channelId: "gdm_muted", authorId: "author", content: "Explicit override opener", seq: 2, createdAt: "2026-12-01T00:04:00.000Z" },
      ]).run();

      await db.insert(communityChannel).values([
        { id: "th_live", serverId: null, name: "Release notes", type: "thread", parentChannelId: "gdm_live", parentMessageId: "op_live_1", creatorId: "author", lastMessageAt: "2026-12-01T00:10:00.000Z", createdAt: "2026-12-01T00:01:30.000Z" },
        { id: "th_child_muted", serverId: null, name: "Noisy side thread", type: "thread", parentChannelId: "gdm_live", parentMessageId: "op_live_2", creatorId: "author", lastMessageAt: "2026-12-01T00:11:00.000Z", createdAt: "2026-12-01T00:02:30.000Z" },
        { id: "th_parent_muted", serverId: null, name: "Inherits mute", type: "thread", parentChannelId: "gdm_muted", parentMessageId: "op_muted_1", creatorId: "author", lastMessageAt: "2026-12-01T00:12:00.000Z", createdAt: "2026-12-01T00:03:30.000Z" },
        { id: "th_override_all", serverId: null, name: "Explicit unmute", type: "thread", parentChannelId: "gdm_muted", parentMessageId: "op_muted_2", creatorId: "author", lastMessageAt: "2026-12-01T00:13:00.000Z", createdAt: "2026-12-01T00:04:30.000Z" },
      ]).run();

      await db.insert(communityChannelMember).values([
        { id: "acc_v1", channelId: "gdm_live", userId: "viewer", relation: "access", source: "explicit" },
        { id: "acc_a1", channelId: "gdm_live", userId: "author", relation: "access", source: "explicit" },
        { id: "acc_p1", channelId: "gdm_live", userId: "peer", relation: "access", source: "explicit" },
        { id: "acc_v2", channelId: "gdm_muted", userId: "viewer", relation: "access", source: "explicit" },
        { id: "acc_a2", channelId: "gdm_muted", userId: "author", relation: "access", source: "explicit" },
        { id: "not_live", channelId: "th_live", userId: "viewer", relation: "notify", source: "added", hasUnread: 1 },
        { id: "not_cmuted", channelId: "th_child_muted", userId: "viewer", relation: "notify", source: "added", hasUnread: 1 },
        { id: "not_pmuted", channelId: "th_parent_muted", userId: "viewer", relation: "notify", source: "added", hasUnread: 1 },
        { id: "not_override", channelId: "th_override_all", userId: "viewer", relation: "notify", source: "added", hasUnread: 1 },
      ]).run();

      await db.insert(communityNotificationSetting).values([
        { id: "ns_gdm_muted", userId: "viewer", channelId: "gdm_muted", level: "nothing", updatedAt: "2026-12-01T00:00:00.000Z" },
        { id: "ns_th_muted", userId: "viewer", channelId: "th_child_muted", level: "nothing", updatedAt: "2026-12-01T00:00:00.000Z" },
        { id: "ns_th_override", userId: "viewer", channelId: "th_override_all", level: "all", updatedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();

      await db.insert(communityMessage).values([
        { id: "m_live_1", channelId: "th_live", authorId: "author", content: "Ordinary update", seq: 1, createdAt: "2026-12-01T00:09:00.000Z" },
        { id: "m_live_2", channelId: "th_live", authorId: "author", content: "Hey @Viewer#0001 check this", seq: 2, createdAt: "2026-12-01T00:10:00.000Z" },
        { id: "m_cmuted_1", channelId: "th_child_muted", authorId: "author", content: "Muted mention @Viewer#0001", seq: 1, createdAt: "2026-12-01T00:11:00.000Z" },
        {
          id: "m_cmuted_q",
          channelId: "th_child_muted",
          authorId: "author",
          type: DECISION_CARD_MESSAGE_TYPE,
          content: "Approve rollout",
          embeds: makeCardEmbeds([{ userId: "viewer", handle: "Viewer#0001" }]),
          seq: 2,
          createdAt: "2026-12-01T00:11:30.000Z",
        },
        {
          id: "m_live_unassigned_q",
          channelId: "th_live",
          authorId: "author",
          type: DECISION_CARD_MESSAGE_TYPE,
          content: "Open poll",
          embeds: makeCardEmbeds([]),
          seq: 3,
          createdAt: "2026-12-01T00:10:30.000Z",
        },
        { id: "m_pmuted_1", channelId: "th_parent_muted", authorId: "author", content: "Parent muted @Viewer#0001", seq: 1, createdAt: "2026-12-01T00:12:00.000Z" },
        { id: "m_override_1", channelId: "th_override_all", authorId: "author", content: "Explicitly unmuted @Viewer#0001", seq: 1, createdAt: "2026-12-01T00:13:00.000Z" },
      ]).run();

      for (const [channelId, seq] of [
        ["gdm_live", 2],
        ["gdm_muted", 2],
        ["th_live", 3],
        ["th_child_muted", 2],
        ["th_parent_muted", 1],
        ["th_override_all", 1],
      ] as const) {
        sqlite.prepare("UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?").run(seq, seq, channelId);
      }
      await db.insert(accountChannelCursor).values([
        { accountId: "viewer", channelId: "th_live", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
        { accountId: "viewer", channelId: "th_child_muted", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
        { accountId: "viewer", channelId: "th_parent_muted", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
        { accountId: "viewer", channelId: "th_override_all", participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 1, updatedRev: 0 },
      ]).onConflictDoNothing().run();

      await db.insert(communityMention).values([
        { id: "men_live", messageId: "m_live_2", channelId: "th_live", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-12-01T00:10:00.000Z" },
        { id: "men_cmuted", messageId: "m_cmuted_1", channelId: "th_child_muted", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-12-01T00:11:00.000Z" },
        { id: "men_pmuted", messageId: "m_pmuted_1", channelId: "th_parent_muted", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-12-01T00:12:00.000Z" },
        { id: "men_override", messageId: "m_override_1", channelId: "th_override_all", userId: "viewer", kind: "mention", read: 0, createdAt: "2026-12-01T00:13:00.000Z" },
      ]).run();

      await db.insert(communityQuestionTodo).values([
        { userId: "viewer", messageId: "m_cmuted_q", channelId: "th_child_muted", createdAt: "2026-12-01T00:11:30.000Z" },
        { userId: "viewer", messageId: "m_live_unassigned_q", channelId: "th_live", createdAt: "2026-12-01T00:10:30.000Z" },
      ]).run();

      const projection = await getAccountAttentionProjection(db, "viewer", 1);
      AccountAttentionProjectionSchema.parse(projection);

      // Ordinary unreads & mentions include live thread + explicitly overridden thread; muted group/threads are passive-only.
      const activeScopeIds = projection.scopes.filter((s) => s.ordinaryUnread || s.attentionCount > 0).map((s) => s.scopeId).sort();
      expect(activeScopeIds).toEqual(["gdm_live", "th_live", "th_override_all"]);
      const passiveScopeIds = projection.scopes.filter((s) => !s.ordinaryUnread && s.passiveUnread).map((s) => s.scopeId).sort();
      expect(passiveScopeIds).toEqual(["gdm_muted", "th_child_muted", "th_parent_muted"]);

      const liveScope = projection.scopes.find((s) => s.scopeId === "th_live")!;
      expect(liveScope).toMatchObject({
        serverId: null,
        parentChannelId: "gdm_live",
        ordinaryUnread: true,
        unreadCount: 3,
        attentionCount: 1,
        lastAttentionSeq: 2,
      });

      const overrideScope = projection.scopes.find((s) => s.scopeId === "th_override_all")!;
      expect(overrideScope).toMatchObject({
        serverId: null,
        parentChannelId: "gdm_muted",
        ordinaryUnread: true,
        unreadCount: 1,
        attentionCount: 1,
      });

      // Exact mention count = 2 (th_live + th_override_all); with limit=1, truncated must be true!
      expect(projection.truncated).toBe(true);
      expect(projection.items.filter((item) => item.kind === "mention")).toHaveLength(1);

      // Assigned question_todo in muted group_dm side thread is preserved; unassigned poll excluded!
      const questionItems = projection.items.filter((item) => item.kind === "question");
      expect(questionItems).toHaveLength(1);
      expect(questionItems[0]).toMatchObject({
        sourceId: "m_cmuted_q",
        scopeId: "th_child_muted",
      });

      // Included channels contain group_dm side threads with serverId: null and opener hints.
      expect(projection.included.channels.find((ch) => ch.id === "th_live")).toMatchObject({
        serverId: null,
        type: "thread",
        parentChannelId: "gdm_live",
        openerSeq: 1,
      });
      expect(projection.included.groupDms?.map((g) => g.id).sort()).toEqual(["gdm_live", "gdm_muted"]);

      // markAllDmsRead advances read state for participating group_dm side threads (active & passive) too.
      const marked = await markAllDmsRead(db, "viewer");
      expect(marked.changed).toBe(true);
      const afterRead = await getAccountAttentionProjection(db, "viewer", 50);
      expect(afterRead.scopes.filter((s) => s.ordinaryUnread || s.attentionCount === 0)).toEqual([]);
      // Assigned question_todo remains pending even after markAllDmsRead.
      expect(afterRead.items.some((i) => i.kind === "question" && i.sourceId === "m_cmuted_q")).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("includes readable active following bots on group_dm side threads in listFollowingBotsForUserDms", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001", isBot: false },
        { id: "bot_in", name: "BotIn", email: "botin@example.test", discriminator: "0010", isBot: true, ownerUserId: "viewer" },
        { id: "bot_out", name: "BotOut", email: "botout@example.test", discriminator: "0011", isBot: true, ownerUserId: "viewer" },
      ]).run();
      await db.insert(communityMachine).values({
        id: "m1",
        userId: "viewer",
        displayName: "Dev Mac",
      }).run();
      await db.insert(communityBotBinding).values([
        { userId: "bot_in", machineId: "m1", runtime: "codex", isActive: true, createdAt: "2026-12-01T00:00:00.000Z" },
        { userId: "bot_out", machineId: "m1", runtime: "codex", isActive: true, createdAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityUserProfile).values([
        { userId: "bot_in", statusEmoji: "⚡", statusText: "Running" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "gdm_1", serverId: null, name: "Crew", type: "group_dm", creatorId: "viewer", createdAt: "2026-12-01T00:00:00.000Z" },
        { id: "gdm_other", serverId: null, name: "Other", type: "group_dm", creatorId: "bot_out", createdAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "op_1", channelId: "gdm_1", authorId: "viewer", content: "Root", seq: 1, createdAt: "2026-12-01T00:01:00.000Z" },
        { id: "op_2", channelId: "gdm_1", authorId: "viewer", content: "Root 2", seq: 2, createdAt: "2026-12-01T00:01:30.000Z" },
        { id: "op_other", channelId: "gdm_other", authorId: "bot_out", content: "Other root", seq: 1, createdAt: "2026-12-01T00:01:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "th_gdm_1", serverId: null, name: "Side thread", type: "thread", parentChannelId: "gdm_1", parentMessageId: "op_1", creatorId: "viewer", createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "th_gdm_archived", serverId: null, name: "Archived", type: "thread", parentChannelId: "gdm_1", parentMessageId: "op_2", creatorId: "viewer", archived: 1, createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "th_gdm_other", serverId: null, name: "Private other", type: "thread", parentChannelId: "gdm_other", parentMessageId: "op_other", creatorId: "bot_out", createdAt: "2026-12-01T00:02:00.000Z" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "m_v", channelId: "gdm_1", userId: "viewer", relation: "access", source: "explicit" },
        { id: "m_b", channelId: "gdm_1", userId: "bot_in", relation: "access", source: "explicit" },
        { id: "m_o", channelId: "gdm_other", userId: "bot_out", relation: "access", source: "explicit" },
      ]).run();
      await db.insert(communityBotChannelFollow).values([
        { id: "f1", botId: "bot_in", channelId: "gdm_1", serverId: null, updatedAt: "2026-12-01T00:03:00.000Z" },
        { id: "f2", botId: "bot_in", channelId: "th_gdm_1", serverId: null, updatedAt: "2026-12-01T00:04:00.000Z" },
        { id: "f3", botId: "bot_in", channelId: "th_gdm_archived", serverId: null, updatedAt: "2026-12-01T00:04:00.000Z" },
        { id: "f4", botId: "bot_out", channelId: "th_gdm_1", serverId: null, updatedAt: "2026-12-01T00:04:00.000Z" },
        { id: "f5", botId: "bot_out", channelId: "th_gdm_other", serverId: null, updatedAt: "2026-12-01T00:04:00.000Z" },
      ]).run();

      const rows = await listFollowingBotsForUserDms(db, "viewer");
      expect(rows.map((r) => `${r.channelId}:${r.id}`).sort()).toEqual([
        "gdm_1:bot_in",
        "th_gdm_1:bot_in",
      ]);
      expect(rows.find((r) => r.channelId === "th_gdm_1")).toMatchObject({
        id: "bot_in",
        name: "BotIn",
        discriminator: "0010",
      });
      expect(rows.find((r) => r.channelId === "th_gdm_1")).not.toHaveProperty("statusEmoji");
      expect(rows.find((r) => r.channelId === "th_gdm_1")).not.toHaveProperty("statusText");
    } finally {
      sqlite.close();
    }
  });

  it("projects parent group_dm follow marks onto side threads in listFollowingBotsForUserDms without scans or duplicates", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values([
        { id: "viewer", name: "Viewer", email: "viewer@example.test", discriminator: "0001", isBot: false },
        { id: "other_owner", name: "OtherOwner", email: "other@example.test", discriminator: "0002", isBot: false },
        { id: "bot_in", name: "BotIn", email: "botin@example.test", discriminator: "0010", isBot: true, ownerUserId: "viewer" },
        { id: "bot_out", name: "BotOut", email: "botout@example.test", discriminator: "0011", isBot: true, ownerUserId: "viewer" },
        { id: "bot_foreign", name: "BotForeign", email: "botf@example.test", discriminator: "0012", isBot: true, ownerUserId: "other_owner" },
      ]).run();
      await db.insert(communityMachine).values([
        { id: "m1", userId: "viewer", displayName: "Dev Mac" },
        { id: "m2", userId: "other_owner", displayName: "Other Mac" },
      ]).run();
      await db.insert(communityBotBinding).values([
        { userId: "bot_in", machineId: "m1", runtime: "codex", isActive: true, createdAt: "2026-12-01T00:00:00.000Z" },
        { userId: "bot_out", machineId: "m1", runtime: "codex", isActive: true, createdAt: "2026-12-01T00:00:00.000Z" },
        { userId: "bot_foreign", machineId: "m2", runtime: "codex", isActive: true, createdAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "gdm_1", serverId: null, name: "Crew", type: "group_dm", creatorId: "viewer", createdAt: "2026-12-01T00:00:00.000Z" },
        { id: "gdm_other", serverId: null, name: "Other", type: "group_dm", creatorId: "bot_out", createdAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await db.insert(communityMessage).values([
        { id: "op_proj", channelId: "gdm_1", authorId: "viewer", content: "Root proj", seq: 1, createdAt: "2026-12-01T00:01:00.000Z" },
        { id: "op_both", channelId: "gdm_1", authorId: "viewer", content: "Root both", seq: 2, createdAt: "2026-12-01T00:01:30.000Z" },
        { id: "op_arch", channelId: "gdm_1", authorId: "viewer", content: "Root arch", seq: 3, createdAt: "2026-12-01T00:01:40.000Z" },
        { id: "op_other", channelId: "gdm_other", authorId: "bot_out", content: "Other root", seq: 1, createdAt: "2026-12-01T00:01:00.000Z" },
      ]).run();
      await db.insert(communityChannel).values([
        { id: "th_proj", serverId: null, name: "Projected thread", type: "thread", parentChannelId: "gdm_1", parentMessageId: "op_proj", creatorId: "viewer", createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "th_both", serverId: null, name: "Both thread", type: "thread", parentChannelId: "gdm_1", parentMessageId: "op_both", creatorId: "viewer", createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "th_arch", serverId: null, name: "Archived thread", type: "thread", parentChannelId: "gdm_1", parentMessageId: "op_arch", creatorId: "viewer", archived: 1, createdAt: "2026-12-01T00:02:00.000Z" },
        { id: "th_other", serverId: null, name: "No viewer access", type: "thread", parentChannelId: "gdm_other", parentMessageId: "op_other", creatorId: "bot_out", createdAt: "2026-12-01T00:02:00.000Z" },
      ]).run();
      await db.insert(communityChannelMember).values([
        { id: "m_v", channelId: "gdm_1", userId: "viewer", relation: "access", source: "explicit" },
        { id: "m_b", channelId: "gdm_1", userId: "bot_in", relation: "access", source: "explicit" },
        { id: "m_f", channelId: "gdm_1", userId: "bot_foreign", relation: "access", source: "explicit" },
        { id: "m_o", channelId: "gdm_other", userId: "bot_out", relation: "access", source: "explicit" },
      ]).run();
      await db.insert(communityBotChannelFollow).values([
        { botId: "bot_in", channelId: "gdm_1", serverId: null, updatedAt: "2026-12-01T00:03:00.000Z" },
        { botId: "bot_in", channelId: "th_both", serverId: null, updatedAt: "2026-12-01T00:04:00.000Z" },
      ]).run();
      sqlite.exec(`
        INSERT INTO community_message_mark (id, user_id, channel_id, message_id, following, updated_at, created_at) VALUES
          ('mk_1', 'bot_in', 'gdm_1', 'op_proj', 1, '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z'),
          ('mk_2', 'bot_in', 'gdm_1', 'op_both', 1, '2026-12-01T00:06:00.000Z', '2026-12-01T00:06:00.000Z'),
          ('mk_3', 'bot_in', 'gdm_1', 'op_arch', 1, '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z'),
          ('mk_4', 'bot_out', 'gdm_1', 'op_proj', 1, '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z'),
          ('mk_5', 'bot_foreign', 'gdm_1', 'op_proj', 1, '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z'),
          ('mk_6', 'bot_out', 'gdm_other', 'op_other', 1, '2026-12-01T00:05:00.000Z', '2026-12-01T00:05:00.000Z');
      `);

      const capturedSql: Array<{ query: string; params: unknown[] }> = [];
      const loggedDb = drizzle(sqlite, {
        logger: {
          logQuery(query, params) {
            capturedSql.push({ query, params });
          },
        },
      }) as unknown as Database;

      const rows = await listFollowingBotsForUserDms(loggedDb, "viewer");
      expect(rows.map((r) => `${r.channelId}:${r.id}`).sort()).toEqual([
        "gdm_1:bot_in",
        "th_both:bot_in",
        "th_proj:bot_in",
      ]);
      expect(rows.find((r) => r.channelId === "th_proj")?.followUpdatedAt).toBe("2026-12-01T00:05:00.000Z");
      expect(rows.find((r) => r.channelId === "th_both")?.followUpdatedAt).toBe("2026-12-01T00:06:00.000Z");

      for (const stmt of capturedSql) {
        const plan = sqlite
          .prepare(`EXPLAIN QUERY PLAN ${stmt.query}`)
          .all(...(stmt.params as never[])) as Array<{ detail: string }>;
        expect(plan.some((p) => p.detail.includes("SCAN") && !p.detail.includes("json_each"))).toBe(false);
      }

      // Non-member group_dm (gdm_other): bot_out can read th_other, but owner viewer cannot -> zero leakage.
      expect(
        await listFollowingBotsForParentMessage(db, {
          messageId: "op_other",
          threadChannelId: "th_other",
        }),
      ).toEqual([]);
      // Member group_dm (gdm_1): both bot_in and owner viewer can read th_proj -> returned.
      expect(
        (await listFollowingBotsForParentMessage(db, {
          messageId: "op_proj",
          threadChannelId: "th_proj",
        })).map((b) => `${b.id}:${b.ownerUserId}`),
      ).toEqual(["bot_in:viewer"]);
    } finally {
      sqlite.close();
    }
  });
});
