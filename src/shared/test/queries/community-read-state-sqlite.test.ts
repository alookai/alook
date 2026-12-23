import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { eq, or } from "drizzle-orm"
import { user } from "../../src/db/schema"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { markManyKernelCursorsBuilder } from "../../src/community/kernel"
import {
  advanceReadStateRevisionWhenBuilder,
  getChannelReadStateSnapshot,
} from "../../src/db/queries/community/read-state"

describe("community read-state SQLite monotonicity", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE user (id TEXT PRIMARY KEY);
      CREATE TABLE community_channel (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL DEFAULT 'text',
        last_seq INTEGER NOT NULL DEFAULT 0,
        last_visible_seq INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE community_channel_member (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        relation TEXT NOT NULL DEFAULT 'access'
      );
      CREATE TABLE community_message (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        author_role TEXT NOT NULL DEFAULT 'member',
        content TEXT NOT NULL DEFAULT '',
        type TEXT DEFAULT 'default',
        seq INTEGER NOT NULL,
        deleted_at TEXT
      );
      CREATE TABLE community_message_attachment (
        message_id TEXT NOT NULL,
        attachment_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY(message_id, attachment_id),
        UNIQUE(message_id, position)
      );
      INSERT INTO community_channel (id, type, last_seq, last_visible_seq) VALUES ('c1', 'text', 6, 6), ('c2', 'text', 2, 2);
      CREATE TABLE account_channel_cursor (
        account_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        participating INTEGER NOT NULL DEFAULT 0,
        floor_seq INTEGER NOT NULL DEFAULT 0,
        read_seq INTEGER NOT NULL DEFAULT 0,
        read_message_id TEXT,
        read_at TEXT,
        has_unread INTEGER NOT NULL DEFAULT 0,
        updated_rev INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(account_id, channel_id)
      );
      CREATE TABLE community_read_state_revision (
        user_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 0,
        full_sync_revision INTEGER NOT NULL DEFAULT 0
      );
    `)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("orders equal-timestamp messages by seq and never regresses the aligned triple", () => {
    ;(markManyKernelCursorsBuilder(db, "u1", [
      { id: "m5", channelId: "c1", createdAt: "2026-08-24T00:00:00.000Z", seq: 5 },
    ]) as any).run()
    ;(markManyKernelCursorsBuilder(db, "u1", [
      { id: "m6", channelId: "c1", createdAt: "2026-08-24T00:00:00.000Z", seq: 6 },
    ]) as any).run()
    ;(markManyKernelCursorsBuilder(db, "u1", [
      { id: "m4", channelId: "c1", createdAt: "2026-08-24T00:01:00.000Z", seq: 4 },
    ]) as any).run()

    expect(sqlite.prepare(`
      SELECT read_message_id AS id, read_at AS at, read_seq AS seq
      FROM account_channel_cursor WHERE account_id = 'u1' AND channel_id = 'c1'
    `).get()).toEqual({
      id: "m6",
      at: "2026-08-24T00:00:00.000Z",
      seq: 6,
    })
  })

  it("reads one viewer and channel with its account revision in one snapshot batch", async () => {
    sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, read_at, read_message_id, read_seq) VALUES (?, ?, ?, ?, ?)").run("viewer", "c1", "at1", "m1", 1)
    sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, read_at, read_message_id, read_seq) VALUES (?, ?, ?, ?, ?)").run("viewer", "c2", "at2", "m2", 2)
    sqlite.prepare("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, read_at, read_message_id, read_seq) VALUES (?, ?, ?, ?, ?)").run("other", "c1", "private", "private", 9)
    sqlite.prepare("INSERT INTO community_read_state_revision (user_id, revision) VALUES (?, ?)").run("viewer", 4)
    sqlite.prepare("INSERT INTO community_read_state_revision (user_id, revision) VALUES (?, ?)").run("other", 9)
    Object.assign(db, { batch: async (statements: Array<{ all: () => unknown }>) => sqlite.transaction(() => statements.map((statement) => statement.all()))() })
    await expect(getChannelReadStateSnapshot(db, { userId: "viewer", channelId: "c1" })).resolves.toEqual({
      revision: 4, readState: { channelId: "c1", lastReadMessageId: "m1", lastReadAt: "at1", lastReadSeq: 1 },
    })
    await expect(getChannelReadStateSnapshot(db, { userId: "viewer", channelId: "missing" })).resolves.toEqual({ revision: 4, readState: null })
    await expect(getChannelReadStateSnapshot(db, { userId: "missing", channelId: "c1" })).resolves.toEqual({ revision: 0, readState: null })
  })

  describe("advanceReadStateRevisionWhenAnyBuilder real SQLite", () => {
    it.each([
      { left: 0, right: 0, expectedRevision: 0 },
      { left: 1, right: 0, expectedRevision: 1 },
      { left: 0, right: 1, expectedRevision: 1 },
      { left: 1, right: 1, expectedRevision: 1 },
    ])("advances only the target account for effects $left/$right", ({ left, right, expectedRevision }) => {
      sqlite.exec("INSERT INTO user (id) VALUES ('target'), ('neighbor')")
      sqlite.exec("INSERT INTO community_read_state_revision (user_id, revision) VALUES ('neighbor', 9)")

      const rows = (advanceReadStateRevisionWhenBuilder(db, "target", or(
        eq(user.id, left ? "target" : "neighbor"),
        eq(user.id, right ? "target" : "neighbor"),
      )!) as any).all()

      expect(rows).toEqual(expectedRevision === 0 ? [] : [{ revision: 1 }])
      expect(sqlite.prepare(`
        SELECT user_id AS userId, revision FROM community_read_state_revision ORDER BY user_id
      `).all()).toEqual(expectedRevision === 0
        ? [{ userId: "neighbor", revision: 9 }]
        : [{ userId: "neighbor", revision: 9 }, { userId: "target", revision: 1 }])
    })
  })
})
