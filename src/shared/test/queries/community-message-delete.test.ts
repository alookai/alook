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
    expect(res.wasPinned).toBe(true)
    expect(res.lastMessageAt).toBe(t1)
    expect(res.orphanedR2Keys.sort()).toEqual(["k_orphan", "k_orphan_t"])
    expect(res.readStateRevisions).toEqual([{ userId: "u_reader", revision: 1 }])

    // Repeat call exercises early already-deleted path cleanly.
    const again = await softDeleteMessage(db as never, { messageId: "m2", channelId: "c1" })
    expect(again.deleted).toBe(false)

    // Deleting last remaining message sets lastMessageAt to null and exercises no-impacted-humans branch.
    const last = await softDeleteMessage(db as never, { messageId: "m1", channelId: "c1" })
    expect(last.deleted).toBe(true)
    expect(last.lastMessageAt).toBeNull()
    expect(last.orphanedR2Keys.sort()).toEqual(["k_shared", "k_shared_t"])
  })
})
