import { eq, sql } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import {
  NON_CHAT_SYSTEM_MESSAGE_TYPES,
  isSystemMessageType,
} from "../../src/community/message-types";
import { appendMessage } from "../../src/community/kernel/append";
import {
  communityChannel,
  communityMention,
  communityMessage,
  communityQuestionTodo,
} from "../../src/db/community-schema";
import { deleteForumPost } from "../../src/db/queries/community/forum-post-delete";
import {
  listPendingQuestionMessages,
  listUnreadForumOpeners,
} from "../../src/db/queries/community/inbox";
import {
  buildUnreadMentionScopesAnchorScopedQuery,
  listUnreadMentions,
} from "../../src/db/queries/community/mention";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";
import { listUserServers } from "../../src/db/queries/community/server";
import { isNotSystemMessageSql } from "../../src/db/queries/community/system-message-sql";
import {
  seedChannels,
  seedMessages,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures";
import { createMigratedDb } from "../helpers/migrated-db";

describe("system message type SSOT", () => {
  it("classifies system and thread_created uniformly and compiles static SQL literals with zero bind params", () => {
    expect(NON_CHAT_SYSTEM_MESSAGE_TYPES).toEqual(["system", "thread_created"]);
    expect(isSystemMessageType("system")).toBe(true);
    expect(isSystemMessageType("thread_created")).toBe(true);
    for (const value of ["default", "chat", "question", "", null, undefined]) {
      expect(isSystemMessageType(value)).toBe(false);
    }

    const dialect = new SQLiteSyncDialect();
    const expectedLiterals = NON_CHAT_SYSTEM_MESSAGE_TYPES.map((t) => `'${t}'`).join(", ");
    const colQuery = dialect.sqlToQuery(isNotSystemMessageSql(communityMessage.type));
    expect(colQuery.params).toEqual([]);
    expect(colQuery.sql).toBe(
      `COALESCE("community_message"."type", 'default') NOT IN (${expectedLiterals})`,
    );

    const rawQuery = dialect.sqlToQuery(isNotSystemMessageSql(sql.raw("m.type")));
    expect(rawQuery.params).toEqual([]);
    expect(rawQuery.sql).toBe(`COALESCE(m.type, 'default') NOT IN (${expectedLiterals})`);
  });

  it("excludes thread_created identically to system across mention, server rail, forum unread, and forum-post-delete", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, [
        { id: "viewer", name: "Viewer", discriminator: "0001" },
        { id: "author", name: "Author", discriminator: "0002" },
      ]);
      await seedServers(db, [
        {
          id: "srv-1",
          name: "Alpha",
          discriminator: "0001",
          ownerId: "author",
          createdAt: "2025-01-01T00:00:00Z",
        },
      ]);
      await seedServerMembers(db, [
        { id: "mem-v", serverId: "srv-1", userId: "viewer", joinedAt: "2025-01-01T00:00:00Z" },
        { id: "mem-a", serverId: "srv-1", userId: "author", joinedAt: "2025-01-01T00:00:00Z" },
      ]);
      await seedChannels(db, [
        { id: "ch-text", serverId: "srv-1", name: "general", type: "text" },
        { id: "ch-forum", serverId: "srv-1", name: "forum", type: "forum" },
      ]);
      const msg = (id: string, channelId: string, seq: number, content: string, type: string, min: number) => ({
        id,
        channelId,
        seq,
        authorId: "author",
        content,
        type,
        createdAt: `2026-01-02T00:0${min}:00Z`,
      });
      await seedMessages(db, [
        msg("m-chat", "ch-text", 1, "hello", "default", 1),
        msg("m-sys", "ch-text", 2, "sys", "system", 2),
        msg("m-tc", "ch-text", 3, "thread created", "thread_created", 3),
        msg("f-chat", "ch-forum", 1, "real post", "default", 1),
        msg("f-sys", "ch-forum", 2, "sys post", "system", 2),
        msg("f-tc", "ch-forum", 3, "tc post", "thread_created", 3),
        msg("f-del", "ch-forum", 4, "to delete", "default", 4),
      ]);
      const forumPost = (id: string, name: string, parentMessageId: string) => ({
        id,
        serverId: "srv-1",
        type: "thread" as const,
        name,
        parentChannelId: "ch-forum",
        parentMessageId,
        archived: 0,
      });
      await db.insert(communityChannel).values([
        forumPost("post-chat", "Real", "f-chat"),
        forumPost("post-sys", "Sys", "f-sys"),
        forumPost("post-tc", "Tc", "f-tc"),
        forumPost("post-del", "Del", "f-del"),
      ]).run();
      await db.insert(communityMention).values([
        { id: "mn-chat", messageId: "m-chat", userId: "viewer", kind: "mention", read: 0 },
        { id: "mn-sys", messageId: "m-sys", userId: "viewer", kind: "mention", read: 0 },
        { id: "mn-tc", messageId: "m-tc", userId: "viewer", kind: "mention", read: 0 },
      ]).run();

      // mention.ts: listUnreadMentions & buildUnreadMentionScopesAnchorScopedQuery
      const unreadMentions = await listUnreadMentions(db, "viewer", {
        visibleChannelIds: ["ch-text"],
      });
      expect(unreadMentions.map((row) => row.mention.id)).toEqual(["mn-chat"]);
      const scopes = await buildUnreadMentionScopesAnchorScopedQuery(db, "viewer", ["ch-text"]);
      expect(scopes).toMatchObject([{ channelId: "ch-text", attentionCount: 1, lastAttentionSeq: 1 }]);

      // server.ts: unreadRailMentionWhere
      const servers = await listUserServers(db, "viewer");
      expect(servers).toMatchObject([{ id: "srv-1", mentions: 1 }]);

      // inbox.ts: listUnreadForumOpeners
      const forumOpeners = await listUnreadForumOpeners(db, "viewer", ["ch-forum"]);
      expect(forumOpeners.map((row) => row.openerMessageId)).toEqual(["f-del", "f-chat"]);

      // forum-post-delete.ts: surviving thread_created / system rows do not count for lastVisibleSeq / lastMessageAt
      const delRes = await deleteForumPost(db, {
        openerId: "f-del",
        openerSeq: 4,
        forumChannelId: "ch-forum",
        childChannelId: "post-del",
      });
      expect(delRes.deleted).toBe(true);
      const [forumRow] = await db
        .select({
          lastVisibleSeq: communityChannel.lastVisibleSeq,
          lastMessageAt: communityChannel.lastMessageAt,
        })
        .from(communityChannel)
        .where(eq(communityChannel.id, "ch-forum"));
      expect(forumRow).toEqual({
        lastVisibleSeq: 1,
        lastMessageAt: "2026-01-02T00:01:00Z",
      });
    } finally {
      sqlite.close();
    }
  });

  it("ignores thread_created replies in appendMessage, listPendingQuestionMessages, and softDeleteMessage todo reopen", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await seedUsers(db, [
        { id: "viewer", name: "Viewer", discriminator: "0001" },
        { id: "asker", name: "Asker", discriminator: "0002" },
      ]);
      await seedChannels(db, [{ id: "dm-1", type: "dm" }]);
      await seedMessages(db, [
        {
          id: "q-1",
          channelId: "dm-1",
          seq: 1,
          authorId: "asker",
          content: "Please pick",
          type: "question",
          createdAt: "2026-01-02T00:01:00Z",
        },
      ]);
      await db
        .update(communityChannel)
        .set({ lastSeq: 1, lastVisibleSeq: 1, messageCount: 1 })
        .where(eq(communityChannel.id, "dm-1"))
        .run();
      await db
        .insert(communityQuestionTodo)
        .values({
          userId: "viewer",
          messageId: "q-1",
          channelId: "dm-1",
          createdAt: "2026-01-02T00:01:00Z",
        })
        .run();

      // append.ts: thread_created reply must NOT mark question todo answered
      const tcReply = await appendMessage(db, {
        id: "r-tc",
        channelId: "dm-1",
        authorId: "viewer",
        authorKind: "human",
        content: "Thread created",
        type: "thread_created",
        replyToId: "q-1",
        now: "2026-01-02T00:02:00Z",
      });
      expect(tcReply.kind).toBe("committed");

      const [todoAfterTc] = await db
        .select({ answeredAt: communityQuestionTodo.answeredAt })
        .from(communityQuestionTodo)
        .where(eq(communityQuestionTodo.messageId, "q-1"));
      expect(todoAfterTc?.answeredAt).toBeNull();

      // inbox.ts: thread_created reply must NOT suppress pending question todo
      const pendingBeforeReal = await listPendingQuestionMessages(db, "viewer", [], ["dm-1"]);
      expect(pendingBeforeReal.map((row) => row.id)).toEqual(["q-1"]);

      // A real reply answers the todo
      const realReply = await appendMessage(db, {
        id: "r-real",
        channelId: "dm-1",
        authorId: "viewer",
        authorKind: "human",
        content: "Yes",
        type: "default",
        replyToId: "q-1",
        now: "2026-01-02T00:03:00Z",
      });
      expect(realReply.kind).toBe("committed");

      const pendingAfterReal = await listPendingQuestionMessages(db, "viewer", [], ["dm-1"]);
      expect(pendingAfterReal).toEqual([]);

      // message-delete.ts: deleting real reply reopens todo despite surviving thread_created reply
      const deleteRes = await softDeleteMessage(db, {
        messageId: "r-real",
        channelId: "dm-1",
      });
      expect(deleteRes.deleted).toBe(true);

      const [todoAfterDelete] = await db
        .select({ answeredAt: communityQuestionTodo.answeredAt })
        .from(communityQuestionTodo)
        .where(eq(communityQuestionTodo.messageId, "q-1"));
      expect(todoAfterDelete?.answeredAt).toBeNull();

      const pendingAfterDelete = await listPendingQuestionMessages(db, "viewer", [], ["dm-1"]);
      expect(pendingAfterDelete.map((row) => row.id)).toEqual(["q-1"]);
    } finally {
      sqlite.close();
    }
  });
});
