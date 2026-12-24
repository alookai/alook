import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import * as fc from "fast-check"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  DM_SERVER,
  formatCanonicalMessageRef,
  formatRef,
  GROUP_SERVER,
  isDmRef,
  parseFullMessageRef,
  parseRef,
  WORK_SERVER,
} from "./cli-contract"
import { advanceCursor } from "./kernel/cursor"
import type { Database } from "../db"

const SEED = 20261224
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../web/migrations")

function openMigratedDb(): { sqlite: Sqlite.Database; db: Database } {
  const sqlite = new Sqlite(":memory:")
  sqlite.pragma("foreign_keys = OFF")
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
  }
  const orm = drizzle(sqlite)
  const batch = async (
    statements: Array<{ toSQL: () => { sql: string }; all: () => unknown; run: () => unknown }>,
  ) =>
    sqlite.transaction(() =>
      statements.map((stmt) =>
        sqlite.prepare(stmt.toSQL().sql).reader ? stmt.all() : stmt.run(),
      ),
    )()
  return { sqlite, db: Object.assign(orm, { batch }) as unknown as Database }
}

const slugArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,14}$/)
const discArb = fc.integer({ min: 0, max: 9999 }).map((n) => String(n).padStart(4, "0"))
const handleArb = fc.tuple(slugArb, discArb).map(([n, d]) => `${n}#${d}`)
const shortIdArb = fc.stringMatching(/^[a-z0-9]{8}$/)
const seqArb = fc.integer({ min: 1, max: 1_000_000 })

describe("Canonical Ref / #seq and cursor monotonicity property invariants", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeAll(() => {
    const opened = openMigratedDb()
    sqlite = opened.sqlite
    db = opened.db
  })

  afterAll(() => {
    sqlite.close()
  })

  it("formatRef / formatCanonicalMessageRef / parseFullMessageRef round-trip losslessly and never drop #seq across all surface types", async () => {
    const surfaceArb = fc.oneof(
      // Server channel
      fc.record({
        server: handleArb,
        channel: slugArb,
        threadRootSeq: fc.constant(undefined as number | undefined),
      }),
      // Server thread / forum post
      fc.record({
        server: handleArb,
        channel: slugArb,
        threadRootSeq: seqArb,
      }),
      // DM
      fc.record({
        server: fc.constant(DM_SERVER),
        channel: handleArb,
        threadRootSeq: fc.constant(undefined as number | undefined),
      }),
      // Group DM
      fc.record({
        server: fc.constant(GROUP_SERVER),
        channel: shortIdArb,
        threadRootSeq: fc.constant(undefined as number | undefined),
      }),
      // Group DM side thread
      fc.record({
        server: fc.constant(GROUP_SERVER),
        channel: shortIdArb,
        threadRootSeq: seqArb,
      }),
      // Work Thread
      fc.record({
        server: fc.constant(WORK_SERVER),
        channel: shortIdArb,
        threadRootSeq: fc.constant(undefined as number | undefined),
      }),
    )

    await fc.assert(
      fc.property(surfaceArb, seqArb, (surface, seq) => {
        const channelRef = formatRef(surface)
        const parsedChannel = parseRef(channelRef)
        expect(parsedChannel.server).toBe(surface.server)
        expect(parsedChannel.channel).toBe(surface.channel)
        expect(parsedChannel.threadRootSeq).toBe(surface.threadRootSeq)
        expect(parsedChannel.seq).toBeUndefined()

        // Channel ref without #seq must be rejected by parseFullMessageRef
        expect(parseFullMessageRef(channelRef)).toBeNull()
        expect(isDmRef(channelRef)).toBe(surface.server === DM_SERVER)

        // Full message ref MUST round-trip both channelRef and exact #seq
        const fullRef = formatCanonicalMessageRef(channelRef, seq)
        expect(fullRef).toBe(formatRef({ ...surface, seq }))
        const parsedFull = parseFullMessageRef(fullRef)
        expect(parsedFull).toEqual({ channelRef, seq })
        expect(isDmRef(fullRef)).toBe(surface.server === DM_SERVER)

        // Malformed / non-positive seq tails must never produce a valid full message ref
        expect(parseFullMessageRef(`${channelRef}#0`)).toBeNull()
        expect(parseFullMessageRef(`${channelRef}##${seq}`)).toBeNull()
        expect(parseFullMessageRef(`${channelRef}#`)).toBeNull()
      }),
      { seed: SEED, numRuns: 200 },
    )
  })

  it("advanceCursor is strictly monotonically non-decreasing under arbitrary out-of-order seq arrivals and tracks hasUnread accurately", async () => {
    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, isBot, createdAt, updatedAt)
       VALUES (?, ?, ?, 1, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
    )
    const insertChannel = sqlite.prepare(
      `INSERT INTO community_channel (id, type, creator_id, last_seq, last_visible_seq, created_at)
       VALUES ('dm_1', 'dm', 'alice', ?, ?, '2026-01-01T00:00:00Z')`,
    )
    const insertMember = sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
       VALUES (?, 'dm_1', ?, 'access', '2026-01-01T00:00:00Z')`,
    )
    const insertMessage = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at)
       VALUES (?, 'dm_1', ?, 'hi', ?, '2026-01-01T00:00:00Z')`,
    )

    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.array(fc.integer({ min: -1, max: 14 }), { minLength: 1, maxLength: 15 }),
        async (messageCount, targetSeqs) => {
          sqlite.exec(`
            DELETE FROM community_read_state_revision;
            DELETE FROM account_channel_cursor;
            DELETE FROM community_mention;
            DELETE FROM community_message;
            DELETE FROM community_channel_member;
            DELETE FROM community_channel;
            DELETE FROM user;
          `)

          insertUser.run("alice", "Alice", "alice@test.local")
          insertUser.run("bob", "Bob", "bob@test.local")
          insertChannel.run(messageCount, messageCount)
          insertMember.run("m_alice", "alice")
          insertMember.run("m_bob", "bob")
          for (let seq = 1; seq <= messageCount; seq += 1) {
            insertMessage.run(`msg_${seq}`, "bob", seq)
          }
          sqlite.exec(`
            INSERT OR IGNORE INTO account_channel_cursor (
              account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev
            ) VALUES ('alice', 'dm_1', 1, 0, 0, 1, 0);
          `)

          let highWater = 0
          for (const targetSeq of targetSeqs) {
            const res = await advanceCursor(db, "alice", "dm_1", targetSeq, { actorKind: "human" })
            if (targetSeq < 1 || targetSeq > messageCount) {
              expect(res.found).toBe(false)
              expect(res.advanced).toBe(false)
            } else {
              expect(res.found).toBe(true)
              const expectedHighWater = Math.max(highWater, targetSeq)
              expect(res.advanced).toBe(targetSeq > highWater)
              expect(res.readSeq).toBe(expectedHighWater)
              expect(res.readSeq).toBeGreaterThanOrEqual(highWater)
              expect(res.hasUnread).toBe(expectedHighWater < messageCount)
              highWater = expectedHighWater
            }

            // Confirm persisted DB row never regresses
            const persisted = sqlite
              .prepare(`SELECT read_seq FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id = 'dm_1'`)
              .get() as { read_seq: number } | undefined
            expect(persisted?.read_seq ?? 0).toBe(highWater)
          }
        },
      ),
      { seed: SEED, numRuns: 30 },
    )
  })
})
