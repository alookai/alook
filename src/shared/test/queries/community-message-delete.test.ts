import { afterEach, describe, expect, it } from "vitest"
import { createMigratedDb } from "../helpers/migrated-db"
import { softDeleteMessage } from "../../src/db/queries/community/message-delete"

describe("softDeleteMessage on migrated SQLite (db-query-check coverage)", () => {
  const handles: Array<ReturnType<typeof createMigratedDb>> = []

  afterEach(() => {
    for (const h of handles.splice(0)) h.sqlite.close()
  })

  it("executes all read/delete/update branches cleanly with indexed plans and refcount-safe attachment cleanup", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_author", "a@example.com", "Author", "0001", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_reader", "r@example.com", "Reader", "0002", 0)
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES (?, ?, '', ?, ?, ?)")
      .run("s1", "srv", "u_author", t1, "0001")
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES (?, ?, 'general', 'text', 2, ?, ?)")
      .run("c1", "s1", t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, type, mention_type, embeds, created_at, channel_id, seq) VALUES (?, ?, 'first', 'default', NULL, NULL, ?, ?, 1), (?, ?, 'second', 'default', 'user', '[{\"title\":\"x\"}]', ?, ?, 2)")
      .run("m1", "u_author", t1, "c1", "m2", "u_author", t2, "c1")
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES (?, ?, 'k_shared', 'k_shared_t', 's.png', ?), (?, ?, 'k_orphan', 'k_orphan_t', 'o.png', ?)")
      .run("a_shared", "u_author", t2, "a_orphan", "u_author", t2)
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'a_shared', 0), ('m2', 'a_shared', 0), ('m2', 'a_orphan', 1)")
      .run()
    sqlite.prepare("INSERT INTO community_pin (id, channel_id, message_id, pinned_by, created_at) VALUES ('p1', 'c1', 'm2', 'u_author', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at) VALUES ('rx1', 'm2', 'u_reader', '👍', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES ('mn1', 'm2', 'u_reader', 'mention', 0)")
      .run()
    sqlite.prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_reader', 'm2', 'c1', ?)")
      .run(t2)
    sqlite.prepare("INSERT INTO community_message_mark (id, user_id, channel_id, message_id, created_at) VALUES ('mk1', 'u_reader', 'c1', 'm2', ?)")
      .run(t2)

    const res = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(res.deleted).toBe(true)
    expect(res.deletedThreadId).toBeNull()
    expect(res.wasPinned).toBe(true)
    expect(res.lastMessageAt).toBe(t1)
    expect(res.orphanedR2Keys.sort()).toEqual(["k_orphan", "k_orphan_t"])
    expect(res.readStateRevisions).toEqual([{ userId: "u_reader", revision: 1 }])

    // Repeat call exercises early already-deleted path cleanly.
    const again = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(again.deleted).toBe(false)
    expect(again.deletedThreadId).toBeNull()

    // Deleting last remaining message sets lastMessageAt to null and exercises no-impacted-humans branch.
    const last = await softDeleteMessage(db as never, { messageId: "m1", channelId: "c1" })
    expect(last.deleted).toBe(true)
    expect(last.deletedThreadId).toBeNull()
    expect(last.lastMessageAt).toBeNull()
    expect(last.orphanedR2Keys.sort()).toEqual(["k_shared", "k_shared_t"])
  })

  it("cascade-deletes an attached text-channel side thread, cleans replies/unread/attention/attachments, and uses indexed lookup", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T01:00:00.000Z"
    const t2 = "2026-08-24T01:01:00.000Z"
    const t3 = "2026-08-24T01:02:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_author", "a@example.com", "Author", "0001", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_read", "r@example.com", "Reader", "0002", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_mention", "m@example.com", "Mentioned", "0003", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_todo", "t@example.com", "TodoUser", "0004", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_notify", "n@example.com", "NotifyUser", "0005", 0)
    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, ?, ?, ?)")
      .run("u_bot", "b@example.com", "Bot", "0006", 1)

    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'u_author', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'general', 'text', 2, ?, ?)").run(t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m1', 'u_author', 'keep', ?, 'c1', 1), ('m_root', 'u_author', 'root with thread', ?, 'c1', 2)").run(t1, t2)

    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_message_at, created_at) VALUES ('th1', 's1', 'side-thread', 'thread', 'c1', 'm_root', 'u_author', 1, ?, ?)").run(t3, t2)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('tm1', 'u_author', 'reply inside thread', ?, 'th1', 1)").run(t3)

    // Attachments:
    // - a_keep: same attachment row shared with surviving message m1
    // - a_thread_only: unique to thread reply tm1 (should be deleted + returned in orphanedR2Keys)
    // - a_thread_dup + a_other_surviving: two DISTINCT attachment rows sharing content-addressed
    //   SHA-256 r2_key & thumbnail_r2_key (a_thread_dup deleted by trigger 0106, a_other_surviving
    //   survives, so neither shared R2 key may be returned in orphanedR2Keys).
    sqlite.prepare("INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES ('a_keep', 'u_author', 'k_keep', NULL, 'keep.png', ?), ('a_thread_only', 'u_author', 'k_thread', 'k_thread_t', 'th.png', ?), ('a_thread_dup', 'u_author', 'attachments/sha256/shared-digest', 'attachments/sha256/shared-thumb', 'dup.png', ?), ('a_other_surviving', 'u_author', 'attachments/sha256/shared-digest', 'attachments/sha256/shared-thumb', 'dup2.png', ?)").run(t3, t3, t3, t3)
    sqlite.prepare("INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES ('m1', 'a_keep', 0), ('m1', 'a_other_surviving', 1), ('tm1', 'a_keep', 0), ('tm1', 'a_thread_only', 1), ('tm1', 'a_thread_dup', 2)").run()

    // Thread read-state, mentions, active question todo, unread notify member, bot notify member, pin, mark.
    sqlite.prepare("INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq) VALUES ('rs1', 'u_read', 'th1', ?, 'tm1', 1)").run(t3)
    sqlite.prepare("INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES ('mn_th', 'tm1', 'u_mention', 'mention', 0), ('mn_bot', 'tm1', 'u_bot', 'mention', 0)").run()
    sqlite.prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_todo', 'tm1', 'th1', ?)").run(t3)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES ('cm_n', 'th1', 'u_notify', 'notify', 'added', ?, 1), ('cm_b', 'th1', 'u_bot', 'notify', 'added', ?, 1)").run(t3, t3)
    sqlite.prepare("INSERT INTO community_channel_pin (user_id, channel_id, pinned_at) VALUES ('u_read', 'th1', ?)").run(t3)
    sqlite.prepare("INSERT INTO community_message_mark (id, user_id, channel_id, message_id, created_at) VALUES ('mk_th', 'u_read', 'th1', 'tm1', ?)").run(t3)

    // Verify child-thread lookup uses uq_community_channel_parent_message (zero full table scan).
    const plan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT "id" FROM "community_channel" WHERE ("parent_channel_id" = ? AND "parent_message_id" = ? AND "parent_channel_id" IS NOT NULL AND "parent_message_id" IS NOT NULL) LIMIT 1`,
    ).all("c1", "m_root") as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(" | ")).toMatch(/SEARCH community_channel USING (?:COVERING )?INDEX uq_community_channel_parent_message/i)

    const res = await softDeleteMessage(db as never, { messageId: "m_root", channelId: "c1" })
    expect(res.deleted).toBe(true)
    expect(res.deletedThreadId).toBe("th1")
    expect(res.lastMessageAt).toBe(t1)
    expect(res.orphanedR2Keys.sort()).toEqual(["k_thread", "k_thread_t"])
    expect(res.readStateRevisions.map((r) => r.userId).sort()).toEqual([
      "u_mention",
      "u_notify",
      "u_read",
      "u_todo",
    ])

    // Side thread and every cascaded row are completely removed from SQLite.
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_channel_member WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_read_state WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_mention WHERE message_id = 'tm1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT message_id FROM community_question_todo WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT channel_id FROM community_channel_pin WHERE channel_id = 'th1'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message_mark WHERE channel_id = 'th1'").get()).toBeUndefined()
    // Shared attachment row and distinct-row content-addressed sibling survive; unreferenced rows are deleted by 0106 trigger.
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_keep'").get()).toBeDefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_other_surviving'").get()).toBeDefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_thread_only'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_attachment WHERE id = 'a_thread_dup'").get()).toBeUndefined()
  })

  it("cascade-deletes a 0-reply empty side thread and a group_dm side thread cleanly", async () => {
    const store = createMigratedDb()
    handles.push(store)
    const { sqlite, db } = store

    const t1 = "2026-08-24T02:00:00.000Z"
    const t2 = "2026-08-24T02:01:00.000Z"

    sqlite.prepare("INSERT INTO user (id, email, name, discriminator, isBot) VALUES ('u1', 'u1@example.com', 'U1', '0001', 0), ('u2', 'u2@example.com', 'U2', '0002', 0)").run()
    sqlite.prepare("INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES ('s1', 'srv', '', 'u1', ?, '0001')").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, message_count, last_message_at, created_at) VALUES ('c1', 's1', 'general', 'text', 1, ?, ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_empty', 'u1', 'empty thread root', ?, 'c1', 1)").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, created_at) VALUES ('th_empty', 's1', 'empty-thread', 'thread', 'c1', 'm_empty', 'u1', 0, ?)").run(t1)

    const emptyRes = await softDeleteMessage(db as never, { messageId: "m_empty", channelId: "c1" })
    expect(emptyRes.deleted).toBe(true)
    expect(emptyRes.deletedThreadId).toBe("th_empty")
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th_empty'").get()).toBeUndefined()

    // Group DM side thread (server_id IS NULL).
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, creator_id, message_count, last_message_at, created_at) VALUES ('gdm1', NULL, 'Team', 'group_dm', 'u1', 1, ?, ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('gm1', 'gdm1', 'u1', 'access', 'added', ?), ('gm2', 'gdm1', 'u2', 'access', 'added', ?)").run(t1, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('m_gdm', 'u1', 'group root', ?, 'gdm1', 1)").run(t1)
    sqlite.prepare("INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_message_at, created_at) VALUES ('th_gdm', NULL, 'gdm-thread', 'thread', 'gdm1', 'm_gdm', 'u1', 1, ?, ?)").run(t2, t1)
    sqlite.prepare("INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES ('tm_gdm', 'u2', 'gdm reply', ?, 'th_gdm', 1)").run(t2)
    sqlite.prepare("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES ('tgm2', 'th_gdm', 'u2', 'notify', 'spoke', ?, 1)").run(t2)

    const gdmRes = await softDeleteMessage(db as never, { messageId: "m_gdm", channelId: "gdm1" })
    expect(gdmRes.deleted).toBe(true)
    expect(gdmRes.deletedThreadId).toBe("th_gdm")
    expect(gdmRes.readStateRevisions).toEqual([{ userId: "u2", revision: 1 }])
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'th_gdm'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_message WHERE id = 'tm_gdm'").get()).toBeUndefined()
    expect(sqlite.prepare("SELECT id FROM community_channel WHERE id = 'gdm1'").get()).toBeDefined()
  })
})
