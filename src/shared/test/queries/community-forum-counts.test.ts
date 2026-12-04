import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "../../src/db"
import { countUnarchivedForumPosts } from "../../src/db/queries/community/thread"
import { createMigratedDb } from "../helpers/migrated-db"

describe("forum counts against migrated SQLite", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    const migrated = createMigratedDb()
    sqlite = migrated.sqlite
    db = migrated.db
    sqlite.exec(`
      INSERT INTO user (id, name, email) VALUES ('u1', 'User 1', 'u1@example.test');
      INSERT INTO community_server (id, name, owner_id, created_at)
      VALUES
        ('s1', 'Server 1', 'u1', '2026-09-01T00:00:00Z'),
        ('s2', 'Server 2', 'u1', '2026-09-01T00:00:00Z');
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, archived, created_at)
      VALUES
        ('f1', 's1', NULL, NULL, 'forum-1', 'forum', 0, '2026-09-01T00:00:00Z'),
        ('empty', 's1', NULL, NULL, 'forum-empty', 'forum', 0, '2026-09-01T00:00:00Z'),
        ('private', 's1', NULL, NULL, 'forum-private', 'forum', 0, '2026-09-01T00:00:00Z');
      INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at)
      VALUES
        ('m1', 'u1', 'f1', 1, 'open post', '2026-09-01T00:00:01Z'),
        ('m2', 'u1', 'f1', 2, 'tagged post', '2026-09-01T00:00:02Z'),
        ('m3', 'u1', 'f1', 3, 'closed post', '2026-09-01T00:00:03Z'),
        ('m4', 'u1', 'f1', 4, 'other-server post', '2026-09-01T00:00:04Z'),
        ('m5', 'u1', 'private', 1, 'hidden post', '2026-09-01T00:00:05Z'),
        ('m6', 'u1', 'f1', 5, 'not-post', '2026-09-01T00:00:06Z');
      INSERT INTO community_message_tag (id, message_id, channel_id, tag)
      VALUES
        ('t1', 'm1', 'f1', 'bug'),
        ('t2', 'm2', 'f1', 'archived');
      INSERT INTO community_channel (id, server_id, parent_channel_id, parent_message_id, name, type, archived, created_at)
      VALUES
        ('open', 's1', 'f1', 'm1', 'open', 'thread', 0, '2026-09-01T00:00:01Z'),
        ('tagged', 's1', 'f1', 'm2', 'tagged', 'thread', 0, '2026-09-01T00:00:02Z'),
        ('closed', 's1', 'f1', 'm3', 'closed', 'thread', 1, '2026-09-01T00:00:03Z'),
        ('other-server', 's2', 'f1', 'm4', 'other-server', 'thread', 0, '2026-09-01T00:00:04Z'),
        ('hidden', 's1', 'private', 'm5', 'hidden', 'thread', 0, '2026-09-01T00:00:05Z'),
        ('no-opener', 's1', 'f1', NULL, 'no-opener', 'thread', 0, '2026-09-01T00:00:05Z'),
        ('not-post', 's1', 'f1', 'm6', 'not-post', 'text', 0, '2026-09-01T00:00:06Z');
    `)
  })

  afterEach(() => sqlite.close())

  it("scopes before counting, maintains counts across tag/channel/cascade mutations, and preserves explicit zero", async () => {
    expect(await countUnarchivedForumPosts(db, "s1", ["f1", "empty"])).toEqual({ f1: 1, empty: 0 })

    // Removing the archived tag immediately increments unarchived count.
    sqlite.exec("DELETE FROM community_message_tag WHERE message_id = 'm2'")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 2 })

    // Re-adding archived tag decrements back to 1.
    sqlite.exec("INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES ('t2b', 'm2', 'f1', 'archived')")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 1 })

    // Cascade deleting an already-archived opener message keeps net count unchanged (1).
    sqlite.exec("DELETE FROM community_message WHERE id = 'm2'")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 1 })

    // Unarchiving a closed thread increments to 2, then archiving back drops to 1.
    sqlite.exec("UPDATE community_channel SET archived = 0 WHERE id = 'closed'")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 2 })
    sqlite.exec("UPDATE community_channel SET archived = 1 WHERE id = 'closed'")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 1 })

    // Deleting an open post via channel delete or opener cascade drops to 0.
    sqlite.exec("DELETE FROM community_channel WHERE id = 'open'")
    expect(await countUnarchivedForumPosts(db, "s1", ["f1"])).toEqual({ f1: 0 })

    // Deleting an entire forum channel cascades cleanly without trigger FK errors.
    sqlite.exec("DELETE FROM community_channel WHERE id = 'private'")
    expect(await countUnarchivedForumPosts(db, "s1", ["private"])).toEqual({ private: 0 })
  })

  it("does no query for no visible forums and reads via O(1) primary-key lookup", async () => {
    const select = vi.spyOn(db, "select")
    expect(await countUnarchivedForumPosts(db, "s1", [])).toEqual({})
    expect(select).not.toHaveBeenCalled()

    const queries: Array<{ sql: string; params: unknown[] }> = []
    const measured = drizzle(sqlite, {
      logger: { logQuery: (sql, params) => { queries.push({ sql, params }) } },
    }) as unknown as Database
    const counts = await countUnarchivedForumPosts(measured, "s1", ["f1", "empty"])
    expect(counts).toEqual({ f1: 1, empty: 0 })
    expect(queries).toHaveLength(1)
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${queries[0]!.sql}`)
      .all(...queries[0]!.params)
      .map((row: any) => String(row.detail))
      .join(" | ")
    expect(plan).toContain("sqlite_autoindex_community_forum_post_count_1")
    expect(plan).not.toContain("SCAN community_channel")
  })

  it.each<[number, number[]]>([
    [1, [2]],
    [90, [2]],
    [91, [2]],
    [181, [2]],
    [1500, [2]],
  ])("keeps actual emitted SQL to 2 binds below D1's bind limit for %i parents", async (size, expectedBinds) => {
    const bindCounts: number[] = []
    const measured = drizzle(sqlite, {
      logger: { logQuery: (_query, params) => { bindCounts.push(params.length) } },
    }) as unknown as Database
    const ids = ["f1", ...Array.from({ length: size - 1 }, (_, index) => `extra-${index}`)]
    const counts = await countUnarchivedForumPosts(measured, "s1", ids)
    expect(bindCounts).toEqual(expectedBinds)
    expect(bindCounts.every(value => value <= 100)).toBe(true)
    expect(Object.keys(counts)).toHaveLength(size)
    expect(counts.f1).toBe(1)
  })
})
