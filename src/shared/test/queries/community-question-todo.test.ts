import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { communityQuestionTodo } from "../../src/db/community-schema";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  buildDecisionCardEmbed,
  DecisionCardInputSchema,
  type DecisionCardAssignee,
} from "../../src/community/decision-card";
import {
  dismissQuestionTodoWithRevision,
  listPendingQuestionMessages,
} from "../../src/db/queries/community/inbox";
import {
  getAccountAttentionProjection,
  MAX_ATTENTION_TODO_LIMIT,
} from "../../src/db/queries/community/attention";
import { appendMessage } from "../../src/community/kernel/append";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";

const MIGRATION_0122 = readFileSync(
  new URL("../../../web/migrations/0122_community_question_todo.sql", import.meta.url),
  "utf8",
);
const MIGRATION_0178 = readFileSync(
  new URL("../../../web/migrations/0178_d1_audit_20261225_indexes_and_todo_backfill.sql", import.meta.url),
  "utf8",
);

function makeCardEmbeds(assignees: DecisionCardAssignee[], summary = "Pick option") {
  const embed = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary,
      questions: [
        {
          id: "q1",
          question: "Continue?",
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

function createSqliteAttentionDb(applyMigration = true) {
  const { sqlite, db } = createMigratedDb();
  if (!applyMigration) {
    sqlite.exec("DROP TABLE IF EXISTS community_question_todo;");
  }
  return { sqlite, db };
}

describe("0122_community_question_todo migration and bounded per-user Todo queries", () => {
  it("keeps Todo foreign keys aligned and fills the creation time for an ORM insert", () => {
    const { sqlite, db } = createSqliteAttentionDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email) VALUES ('viewer', 'Viewer', 'viewer@test.local'), ('asker', 'Asker', 'asker@test.local');
        INSERT INTO community_channel (id, type, created_at) VALUES ('dm', 'dm', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_message (id, author_id, type, channel_id, seq, created_at)
          VALUES ('q', 'asker', 'question', 'dm', 1, '2026-01-01T00:00:00.000Z');
      `);

      const config = getTableConfig(communityQuestionTodo);
      const declared = config.foreignKeys.map((key) => {
        const reference = key.reference();
        return {
          from: reference.columns[0].name,
          table: getTableName(reference.foreignTable),
          to: reference.foreignColumns[0].name,
          on_delete: key.onDelete?.toUpperCase(),
        };
      });
      expect(declared).toHaveLength(3);
      expect(sqlite.pragma("foreign_key_list(community_question_todo)")).toEqual(
        expect.arrayContaining(declared.map((key) => expect.objectContaining(key))),
      );

      const startedAt = Date.now();
      const row = db.insert(communityQuestionTodo)
        .values({ userId: "viewer", messageId: "q", channelId: "dm" })
        .returning()
        .get();
      expect(Date.parse(row.createdAt)).toBeGreaterThanOrEqual(startedAt);
      expect(Date.parse(row.createdAt)).toBeLessThanOrEqual(Date.now());
      expect(row.dismissedAt).toBeNull();

      sqlite.prepare("DELETE FROM community_message WHERE id = 'q'").run();
      expect(db.select().from(communityQuestionTodo).all()).toEqual([]);
    } finally {
      sqlite.close();
    }
  });

  it("backfills assigned historical question cards safely and ignores invalid/self/unassigned rows", () => {
    const { sqlite } = createSqliteAttentionDb(false);
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot) VALUES
        ('viewer', 'Gus', 'viewer@test.local', '1813', 0),
        ('other', 'Other', 'other@test.local', '0002', 0),
        ('bot', 'Evan', 'bot@test.local', '6524', 1);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('s1', 'Alook', '5620', 'viewer', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, created_at)
        VALUES ('c1', 's1', 'general', 'text', '2026-01-01T00:00:00.000Z');
    `);

    const insertMsg = sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at)
      VALUES (?, ?, ?, ?, ?, 'c1', ?, ?)
    `);
    insertMsg.run("q_mine", "bot", "Mine", "question", makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }]), 1, "2026-01-01T00:01:00.000Z");
    insertMsg.run("q_other", "bot", "Other", "question", makeCardEmbeds([{ userId: "other", handle: "Other#0002" }]), 2, "2026-01-01T00:02:00.000Z");
    insertMsg.run("q_open", "bot", "Open poll", "question", makeCardEmbeds([]), 3, "2026-01-01T00:03:00.000Z");
    insertMsg.run("q_self", "viewer", "Self asked", "question", makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }]), 4, "2026-01-01T00:04:00.000Z");
    insertMsg.run("q_malformed", "bot", "Broken", "question", "{not-json", 5, "2026-01-01T00:05:00.000Z");
    insertMsg.run("q_ghost", "bot", "Ghost assignee", "question", makeCardEmbeds([{ userId: "deleted_user", handle: "Ghost#9999" }]), 6, "2026-01-01T00:06:00.000Z");
    insertMsg.run("chat_1", "bot", "Regular chat", "default", null, 7, "2026-01-01T00:07:00.000Z");

    // Plain string mixed with a valid decision card in `embeds`.
    const validCardObj = JSON.parse(makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }]))[0];
    insertMsg.run("q_mixed_embeds", "bot", "Mixed embeds", "question", JSON.stringify(["plain-string", validCardObj]), 8, "2026-01-01T00:08:00.000Z");

    // Plain string mixed with a valid assignee object in `assignees`.
    const mixedAssigneesCard = {
      ...validCardObj,
      assignees: ["plain-assignee-string", { userId: "viewer", handle: "Gus#1813" }],
    };
    insertMsg.run("q_mixed_assignees", "bot", "Mixed assignees", "question", JSON.stringify([mixedAssigneesCard]), 9, "2026-01-01T00:09:00.000Z");

    sqlite.exec(MIGRATION_0122);

    const rows = sqlite
      .prepare("SELECT user_id, message_id, channel_id, dismissed_at FROM community_question_todo ORDER BY message_id")
      .all();
    expect(rows).toEqual([
      { user_id: "viewer", message_id: "q_mine", channel_id: "c1", dismissed_at: null },
      { user_id: "viewer", message_id: "q_mixed_assignees", channel_id: "c1", dismissed_at: null },
      { user_id: "viewer", message_id: "q_mixed_embeds", channel_id: "c1", dismissed_at: null },
      { user_id: "other", message_id: "q_other", channel_id: "c1", dismissed_at: null },
    ]);
  });

  it("reads only viewer's own pending Todo from idx_community_question_todo_user_active even behind 150 other-user question cards", async () => {
    const { sqlite, db } = createSqliteAttentionDb(true);
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot) VALUES
        ('viewer', 'Gus', 'viewer@test.local', '1813', 0),
        ('other', 'Other', 'other@test.local', '0002', 0),
        ('bot', 'Evan', 'bot@test.local', '6524', 1);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('s1', 'Alook', '5620', 'viewer', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES ('m1', 's1', 'viewer', 'owner', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, created_at)
        VALUES ('c1', 's1', 'general', 'text', '2026-01-01T00:00:00.000Z');
    `);

    const insertMsg = sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at)
      VALUES (?, 'bot', ?, 'question', ?, 'c1', ?, ?)
    `);
    const insertTodo = sqlite.prepare(`
      INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at, dismissed_at)
      VALUES (?, ?, 'c1', ?, NULL)
    `);

    // One older question assigned to viewer.
    insertMsg.run("q_viewer_old", "Old viewer ask", makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }], "Old viewer ask"), 1, "2026-01-01T00:00:01.000Z");
    insertTodo.run("viewer", "q_viewer_old", "2026-01-01T00:00:01.000Z");

    // 150 newer questions assigned to another user in the same channel.
    const otherEmbeds = makeCardEmbeds([{ userId: "other", handle: "Other#0002" }], "Other user ask");
    for (let i = 1; i <= 150; i += 1) {
      const ts = `2026-01-02T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`;
      insertMsg.run(`q_other_${i}`, `Other ask ${i}`, otherEmbeds, i + 1, ts);
      insertTodo.run("other", `q_other_${i}`, ts);
    }

    // Channel is fully read by viewer.
    sqlite.prepare(`
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES ('viewer', 'c1', 0, 0, 151, 'q_other_150', '2026-01-03T00:00:00.000Z', 0, 0)
    `).run();

    // Capture the actual production SQL and bound parameters emitted by
    // `listPendingQuestionMessages` and run `EXPLAIN QUERY PLAN` directly on it.
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const origPrepare = sqlite.prepare.bind(sqlite);
    const prepareSpy = ((sqlText: string) => {
      const stmt = origPrepare(sqlText);
      const origAll = stmt.all.bind(stmt);
      stmt.all = ((...params: unknown[]) => {
        if (sqlText.includes("community_question_todo") && !sqlText.startsWith("EXPLAIN")) {
          capturedQueries.push({ sql: sqlText, params });
        }
        return origAll(...params);
      }) as typeof stmt.all;
      return stmt;
    }) as typeof sqlite.prepare;
    sqlite.prepare = prepareSpy;
    const pending = await listPendingQuestionMessages(db, "viewer", ["c1"], [], { limit: 10 });
    sqlite.prepare = origPrepare;

    expect(pending.map((row) => row.id)).toEqual(["q_viewer_old"]);
    expect(capturedQueries).toHaveLength(1);
    const prodQuery = capturedQueries[0]!;
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${prodQuery.sql}`)
      .all(...prodQuery.params) as Array<{ detail: string }>;
    const planText = plan.map((row) => row.detail).join("\n");
    expect(planText).toContain("idx_community_question_todo_user_pending");
    expect(planText).toContain("idx_community_message_channel_reply_author");
    expect(planText).not.toContain("TEMP B-TREE");

    const projection = await getAccountAttentionProjection(db, "viewer", 10);
    expect(projection.truncated).toBe(false);
    expect(projection.todosTruncated).toBe(false);
    expect(projection.items.filter((item) => item.kind === "question").map((item) => item.messageId)).toEqual(["q_viewer_old"]);
    expect(projection.included.messages.map((message) => message.id)).toEqual(["q_viewer_old"]);

    // Answering hides the Todo; deleting the reply restores it (single source of truth).
    sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, reply_to_id, channel_id, seq, created_at)
      VALUES ('reply_1', 'viewer', 'Yes', 'default', 'q_viewer_old', 'c1', 152, '2026-01-04T00:00:00.000Z')
    `).run();
    expect(await listPendingQuestionMessages(db, "viewer", ["c1"], [], { limit: 10 })).toEqual([]);

    sqlite.prepare("DELETE FROM community_message WHERE id = 'reply_1'").run();
    expect((await listPendingQuestionMessages(db, "viewer", ["c1"], [])).map((r) => r.id)).toEqual(["q_viewer_old"]);

    // Dismiss hides the Todo and is idempotent on retry.
    expect(await dismissQuestionTodoWithRevision(db, "viewer", "missing")).toEqual({ changed: false, revision: 0 });
    const firstDismiss = await dismissQuestionTodoWithRevision(db, "viewer", "q_viewer_old");
    expect(firstDismiss.changed).toBe(true);
    expect(firstDismiss.revision).toBe(1);
    expect(await listPendingQuestionMessages(db, "viewer", ["c1"], [], { limit: 10 })).toEqual([]);

    const secondDismiss = await dismissQuestionTodoWithRevision(db, "viewer", "q_viewer_old");
    expect(secondDismiss.changed).toBe(false);
    expect(secondDismiss.revision).toBe(1);
  });

  it("bounds Todo items and channel hydration to requested limit and MAX_ATTENTION_TODO_LIMIT", async () => {
    const { sqlite, db } = createSqliteAttentionDb(true);
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot) VALUES
        ('viewer', 'Gus', 'viewer@test.local', '1813', 0),
        ('bot', 'Evan', 'bot@test.local', '6524', 1);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
        VALUES ('s1', 'Alook', '5620', 'viewer', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES ('m1', 's1', 'viewer', 'owner', '2026-01-01T00:00:00.000Z');
    `);

    const insertChannel = sqlite.prepare(`
      INSERT INTO community_channel (id, server_id, name, type, created_at)
      VALUES (?, 's1', ?, 'text', '2026-01-01T00:00:00.000Z')
    `);
    const insertMsg = sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at)
      VALUES (?, 'bot', ?, 'question', ?, ?, 1, ?)
    `);
    const insertTodo = sqlite.prepare(`
      INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at, dismissed_at)
      VALUES ('viewer', ?, ?, ?, NULL)
    `);
    const insertRead = sqlite.prepare(`
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES ('viewer', ?, 0, 0, 1, ?, '2026-01-10T00:00:00.000Z', 0, 0)
    `);

    const embeds = makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }], "Need review");
    for (let i = 1; i <= 60; i += 1) {
      const idx = String(i).padStart(2, "0");
      const channelId = `ch_${idx}`;
      const messageId = `q_${idx}`;
      const ts = `2026-01-02T00:${idx}:00.000Z`;
      insertChannel.run(channelId, `chan-${idx}`);
      insertMsg.run(messageId, `Question ${idx}`, embeds, channelId, ts);
      insertTodo.run(messageId, channelId, ts);
      insertRead.run(channelId, messageId);
    }

    // Explicit small limit caps both Todo items and hydrated channels/messages.
    const small = await getAccountAttentionProjection(db, "viewer", 10);
    expect(small.truncated).toBe(false);
    expect(small.todosTruncated).toBe(true);
    expect(small.items.filter((item) => item.kind === "question")).toHaveLength(10);
    expect(small.items[0]).toMatchObject({ kind: "question", messageId: "q_60" });
    expect(small.included.messages).toHaveLength(10);
    expect(small.included.channels).toHaveLength(10);

    // Default limit=100 still caps Todo items and hydration at MAX_ATTENTION_TODO_LIMIT (50).
    const capped = await getAccountAttentionProjection(db, "viewer", 100);
    expect(capped.truncated).toBe(false);
    expect(capped.todosTruncated).toBe(true);
    expect(capped.items.filter((item) => item.kind === "question")).toHaveLength(MAX_ATTENTION_TODO_LIMIT);
    expect(capped.included.messages).toHaveLength(MAX_ATTENTION_TODO_LIMIT);
    expect(capped.included.channels).toHaveLength(MAX_ATTENTION_TODO_LIMIT);
  });

  it("hydrates a read DM with a pending Todo question via listReadableDmSummariesByChannelIds", async () => {
    const { sqlite, db } = createSqliteAttentionDb(true);
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot) VALUES
        ('viewer', 'Gus', 'viewer@test.local', '1813', 0),
        ('peer', 'Cecilia', 'peer@test.local', '7971', 1);
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, created_at, updated_at)
        VALUES ('f1', 'viewer', 'peer', 'accepted', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, last_message_at, created_at)
        VALUES ('dm_1', NULL, NULL, 'dm', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES
        ('cm1', 'dm_1', 'viewer', 'access', 'added', '2026-01-01T00:00:00.000Z'),
        ('cm2', 'dm_1', 'peer', 'access', 'added', '2026-01-01T00:00:00.000Z');
    `);
    const dmEmbeds = makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }], "DM review");
    sqlite.prepare(`
      INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at)
      VALUES ('q_dm_read', 'peer', 'DM review', 'question', ?, 'dm_1', 1, '2026-01-02T00:00:00.000Z')
    `).run(dmEmbeds);
    sqlite.prepare(`
      INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at, dismissed_at)
      VALUES ('viewer', 'q_dm_read', 'dm_1', '2026-01-02T00:00:00.000Z', NULL)
    `).run();
    const unread = await getAccountAttentionProjection(db, "viewer", 10);
    expect(unread.scopes).toEqual([expect.objectContaining({ scopeId: "dm_1", lastUnreadSeq: 1 })]);
    expect(unread.included.dms).toEqual([expect.objectContaining({ id: "dm_1", lastUnreadSeq: 1 })]);
    expect(unread.items).toEqual([expect.objectContaining({ kind: "question", messageId: "q_dm_read" })]);

    // Mark DM as fully read so listEligibleUnreadDms returns [] and attention hydrates dm_1 via listReadableDmSummariesByChannelIds.
    sqlite.prepare(`
      INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
      VALUES ('viewer', 'dm_1', 1, 0, 1, 'q_dm_read', '2026-01-02T00:01:00.000Z', 0, 0)
    `).run();

    const projection = await getAccountAttentionProjection(db, "viewer", 10);
    expect(projection.scopes).toEqual([]);
    expect(projection.todosTruncated).toBe(false);
    expect(projection.items.filter((item) => item.kind === "question").map((item) => item.messageId)).toEqual(["q_dm_read"]);
    expect(projection.included.dms).toEqual([
      expect.objectContaining({
        id: "dm_1",
        userId: "peer",
        name: "Cecilia",
        lastUnreadSeq: 0,
      }),
    ]);
  });

  it("0178 answered_at backfill (with MIN/MAX-trap EQP), appendMessage reply, channel scoping, and softDeleteMessage restore", async () => {
    const { sqlite, db } = createSqliteAttentionDb(true);
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('viewer', 'Gus', 'viewer@test.local', '1813', 0),
          ('bot', 'Evan', 'bot@test.local', '6524', 1);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
          VALUES ('s1', 'Alook', '5620', 'viewer', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
          VALUES ('m1', 's1', 'viewer', 'owner', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_channel (id, server_id, name, type, last_seq, last_visible_seq, created_at)
          VALUES ('c1', 's1', 'general', 'text', 10, 10, '2026-01-01T00:00:00.000Z'),
                 ('c2', 's1', 'other', 'text', 1, 1, '2026-01-01T00:00:00.000Z');
      `);
      const embeds = makeCardEmbeds([{ userId: "viewer", handle: "Gus#1813" }], "Pick one");
      sqlite.prepare(`
        INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at)
        VALUES ('q_hist', 'bot', 'Historical', 'question', ?, 'c1', 1, '2026-01-01T00:01:00.000Z'),
               ('q_deleted_rep', 'bot', 'DeletedReply', 'question', ?, 'c1', 2, '2026-01-01T00:02:00.000Z'),
               ('q_open', 'bot', 'Open', 'question', ?, 'c1', 3, '2026-01-01T00:03:00.000Z'),
               ('q_live', 'bot', 'Live', 'question', ?, 'c1', 4, '2026-01-01T00:04:00.000Z')
      `).run(embeds, embeds, embeds, embeds);
      sqlite.prepare(`
        INSERT INTO community_message (id, author_id, content, type, reply_to_id, channel_id, seq, created_at, deleted_at)
        VALUES ('r_hist', 'viewer', 'Done', 'default', 'q_hist', 'c1', 5, '2026-01-01T00:05:00.000Z', NULL),
               ('r_del', 'viewer', '', 'default', 'q_deleted_rep', 'c1', 6, '2026-01-01T00:06:00.000Z', '2026-01-01T00:07:00.000Z')
      `).run();
      sqlite.prepare(`
        INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at, dismissed_at, answered_at)
        VALUES ('viewer', 'q_hist', 'c1', '2026-01-01T00:01:00.000Z', NULL, NULL),
               ('viewer', 'q_deleted_rep', 'c1', '2026-01-01T00:02:00.000Z', NULL, NULL),
               ('viewer', 'q_open', 'c1', '2026-01-01T00:03:00.000Z', NULL, NULL),
               ('viewer', 'q_live', 'c1', '2026-01-01T00:04:00.000Z', NULL, NULL)
      `).run();

      // Verify 0178 backfill UPDATE defeats SQLite's MIN/MAX index-substitution trap (O(1) via reply_author index).
      const backfillSql = MIGRATION_0178.match(/UPDATE community_question_todo[\s\S]*?;/)?.[0];
      expect(backfillSql).toBeTruthy();
      const backfillPlan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${backfillSql!}`).all() as Array<{ detail: string }>)
        .map((r) => r.detail)
        .join("\n");
      expect(backfillPlan).toContain("idx_community_message_channel_reply_author");
      expect(backfillPlan).not.toContain("idx_message_channel_created");

      // Backfill sets answered_at (never dismissed_at), skips soft-deleted replies, and is idempotent.
      sqlite.exec(backfillSql!);
      sqlite.exec(backfillSql!);
      const afterBackfill = sqlite
        .prepare("SELECT message_id, dismissed_at, answered_at FROM community_question_todo ORDER BY message_id")
        .all() as Array<{ message_id: string; dismissed_at: string | null; answered_at: string | null }>;
      expect(afterBackfill).toEqual([
        { message_id: "q_deleted_rep", dismissed_at: null, answered_at: null },
        { message_id: "q_hist", dismissed_at: null, answered_at: "2026-01-01T00:05:00.000Z" },
        { message_id: "q_live", dismissed_at: null, answered_at: null },
        { message_id: "q_open", dismissed_at: null, answered_at: null },
      ]);

      // System reply & cross-channel reply must NOT mark q_open as answered.
      await appendMessage(db, {
        channelId: "c1", authorId: "viewer", authorKind: "human",
        content: "system event", type: "system", replyToId: "q_open",
      });
      await appendMessage(db, {
        channelId: "c2", authorId: "viewer", authorKind: "human",
        content: "wrong channel", replyToId: "q_open",
      });
      const openRow = sqlite
        .prepare("SELECT dismissed_at, answered_at FROM community_question_todo WHERE user_id = 'viewer' AND message_id = 'q_open'")
        .get() as { dismissed_at: string | null; answered_at: string | null };
      expect(openRow).toEqual({ dismissed_at: null, answered_at: null });

      // Live human reply sets answered_at atomically (leaving dismissed_at NULL).
      const liveReply1 = await appendMessage(db, {
        channelId: "c1", authorId: "viewer", authorKind: "human",
        content: "Yes, ship it", replyToId: "q_live",
      });
      const liveReply2 = await appendMessage(db, {
        channelId: "c1", authorId: "viewer", authorKind: "human",
        content: "Second confirmation", replyToId: "q_live",
      });
      const liveRow = sqlite
        .prepare("SELECT dismissed_at, answered_at FROM community_question_todo WHERE user_id = 'viewer' AND message_id = 'q_live'")
        .get() as { dismissed_at: string | null; answered_at: string | null };
      expect(liveRow.dismissed_at).toBeNull();
      expect(liveRow.answered_at).not.toBeNull();

      // Pending list shows q_open and q_deleted_rep (soft-deleted reply does not hide todo).
      const pendingBeforeDel = await listPendingQuestionMessages(db, "viewer", [], [], { limit: 10, unscoped: true });
      expect(pendingBeforeDel.map((row) => row.id).sort()).toEqual(["q_deleted_rep", "q_open"]);

      // Soft-deleting 1 of 2 replies keeps answered_at set; soft-deleting the last reply restores answered_at = NULL.
      await softDeleteMessage(db, { channelId: "c1", messageId: liveReply1.message.id });
      const afterFirstDel = sqlite
        .prepare("SELECT answered_at FROM community_question_todo WHERE user_id = 'viewer' AND message_id = 'q_live'")
        .get() as { answered_at: string | null };
      expect(afterFirstDel.answered_at).not.toBeNull();

      await softDeleteMessage(db, { channelId: "c1", messageId: liveReply2.message.id });
      const afterLastDel = sqlite
        .prepare("SELECT dismissed_at, answered_at FROM community_question_todo WHERE user_id = 'viewer' AND message_id = 'q_live'")
        .get() as { dismissed_at: string | null; answered_at: string | null };
      expect(afterLastDel).toEqual({ dismissed_at: null, answered_at: null });

      const pendingAfterDel = await listPendingQuestionMessages(db, "viewer", [], [], { limit: 10, unscoped: true });
      expect(pendingAfterDel.map((row) => row.id).sort()).toEqual(["q_deleted_rep", "q_live", "q_open"]);
    } finally {
      sqlite.close();
    }
  });
});
