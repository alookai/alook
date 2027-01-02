import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { prepareNativeBatchStatement } from "../helpers/native-batch-prepare"
import { createMigratedDb } from "../helpers/migrated-db"
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest"
import * as q from "../../src/db/queries/community/bot-audit-log"
import { touchBotRefreshContextForAuditEventStatement } from "../../src/db/queries/community/bot"
import { communityBotActivityEvent } from "../../src/db/community-schema"
import type { Database } from "../../src/db"
import {
  BotAuditEventAckFrameSchema,
  BotAuditEventSchema,
  HostBotAuditEventFrameSchema,
} from "../../src/schemas"

describe("listOwnedBotActivityEvents", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    q.resetBotAuditPruneCadenceForTests()
    sqlite = new Sqlite(":memory:")
    sqlite.exec(`
      CREATE TABLE user (
        id TEXT PRIMARY KEY,
        isBot INTEGER NOT NULL DEFAULT 0,
        ownerUserId TEXT,
        deletedAt TEXT,
        lastRefreshContextAt TEXT
      );
      CREATE TABLE community_bot_activity_event (
        id TEXT PRIMARY KEY,
        bot_id TEXT NOT NULL,
        session_id TEXT,
        launch_id TEXT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `)
    db = drizzle(sqlite) as unknown as Database
    ;(db as any).batch = (
      statements: Array<{ toSQL: () => { sql: string; params: unknown[] } }>,
    ) => sqlite.transaction(() =>
      statements.map((statement) => {
        const query = statement.toSQL()
        const prepared = prepareNativeBatchStatement(sqlite, query)
        if (!prepared.reader) return prepared.run(...query.params)
        return prepared.all(...query.params).map((row: any) => {
          if (!("created_at" in row)) return row
          const { created_at: createdAt, ...rest } = row
          return { ...rest, createdAt }
        })
      }),
    )()

    const insertUser = sqlite.prepare(
      "INSERT INTO user (id, isBot, ownerUserId, deletedAt) VALUES (?, ?, ?, ?)",
    )
    insertUser.run("owner_1", 0, null, null)
    insertUser.run("owner_2", 0, null, null)
    insertUser.run("bot_1", 1, "owner_1", null)
    insertUser.run("empty_bot", 1, "owner_1", null)
    insertUser.run("foreign_bot", 1, "owner_2", null)
    insertUser.run("human_1", 0, "owner_1", null)
    insertUser.run("deleted_bot", 1, "owner_1", "2026-08-01T00:00:00.000Z")

    const insertEvent = sqlite.prepare(`
      INSERT INTO community_bot_activity_event
        (id, bot_id, session_id, launch_id, kind, payload, created_at)
      VALUES (?, ?, NULL, NULL, 'tool_call', '{"name":"read"}', ?)
    `)
    insertEvent.run("bae_d", "bot_1", "2026-08-04T00:00:00.000Z")
    insertEvent.run("bae_c", "bot_1", "2026-08-03T00:00:00.000Z")
    insertEvent.run("bae_b", "bot_1", "2026-08-03T00:00:00.000Z")
    insertEvent.run("bae_a", "bot_1", "2026-08-01T00:00:00.000Z")
    insertEvent.run("bae_foreign", "foreign_bot", "2026-08-05T00:00:00.000Z")
    insertEvent.run("bae_human", "human_1", "2026-08-05T00:00:00.000Z")
    insertEvent.run("bae_deleted", "deleted_bot", "2026-08-05T00:00:00.000Z")
  })

  afterEach(() => sqlite.close())

  it("retains the newest 500 events with tied timestamps without pruning another bot", async () => {
    const createdAt = "2026-09-02T00:00:00.000Z"
    const insert = sqlite.prepare(`
      INSERT INTO community_bot_activity_event
        (id, bot_id, kind, payload, created_at)
      VALUES (?, 'empty_bot', 'tool_call', '{}', ?)
    `)
    for (let i = 0; i <= 500; i++) {
      insert.run(
        `retention_${String(i).padStart(3, "0")}`,
        i === 0 ? "2026-09-01T01:00:00.000Z" : "2026-09-01T00:00:00.000Z",
      )
    }
    const unrelatedBefore = sqlite.prepare(
      "SELECT * FROM community_bot_activity_event WHERE bot_id != ? ORDER BY id",
    ).all("empty_bot")

    await expect(q.insertBotActivityEventAndPrune(
      db,
      {
        id: "retention_501",
        botId: "empty_bot",
        kind: "tool_call",
        payload: "{}",
        createdAt,
      },
      [],
      { prune: true },
    )).resolves.toEqual({ id: "retention_501", createdAt })

    const retained = sqlite.prepare(
      "SELECT id FROM community_bot_activity_event WHERE bot_id = ? ORDER BY created_at DESC, id DESC",
    ).all("empty_bot")
    expect(retained).toEqual([
      { id: "retention_501" },
      { id: "retention_000" },
      ...Array.from({ length: 498 }, (_, i) => ({
        id: `retention_${String(500 - i).padStart(3, "0")}`,
      })),
    ])
    expect(sqlite.prepare(
      "SELECT * FROM community_bot_activity_event WHERE bot_id != ? ORDER BY id",
    ).all("empty_bot")).toEqual(unrelatedBefore)
  })

  it("insertBotAuditWakeTriggersBatch batches multiple bots in 1 db.batch call, chunks >50, and prunes cleanly", async () => {
    const batchSpy = vi.spyOn(db, "batch")
    const makePayload = (messageId: string): q.WakeTriggerPayload => ({
      messageId,
      channel: "/srv_1/general",
      seq: 1,
      senderId: "human_1",
      senderHandle: "@Human#0001",
      reason: "mention",
    })

    await expect(q.insertBotAuditWakeTriggersBatch(db, [])).resolves.toEqual([])
    expect(batchSpy).not.toHaveBeenCalled()

    const twoResults = await q.insertBotAuditWakeTriggersBatch(
      db,
      [
        { botId: "bot_1", payload: makePayload("m_1") },
        { botId: "empty_bot", payload: makePayload("m_2") },
      ],
      { prune: false },
    )
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(twoResults).toHaveLength(2)
    expect(twoResults[0]?.id).toMatch(/^bae_/)
    expect(twoResults[1]?.id).toMatch(/^bae_/)

    const insertedRows = sqlite
      .prepare(
        "SELECT id, bot_id, kind, payload FROM community_bot_activity_event WHERE id IN (?, ?) ORDER BY bot_id",
      )
      .all(twoResults[0]!.id, twoResults[1]!.id) as Array<{
      id: string
      bot_id: string
      kind: string
      payload: string
    }>
    expect(insertedRows).toHaveLength(2)
    expect(insertedRows.map((r) => r.kind)).toEqual(["wake_trigger", "wake_trigger"])
    expect(JSON.parse(insertedRows.find((r) => r.bot_id === "bot_1")!.payload).messageId).toBe("m_1")
    expect(JSON.parse(insertedRows.find((r) => r.bot_id === "empty_bot")!.payload).messageId).toBe("m_2")

    batchSpy.mockClear()
    const chunkedEntries = Array.from({ length: 52 }, (_, i) => ({
      botId: "empty_bot",
      payload: makePayload(`m_chunk_${i}`),
    }))
    const chunkedResults = await q.insertBotAuditWakeTriggersBatch(db, chunkedEntries, { prune: false })
    expect(batchSpy).toHaveBeenCalledTimes(2)
    expect(chunkedResults).toHaveLength(52)
    expect(chunkedResults.every((r) => Boolean(r?.id))).toBe(true)

    const seed = sqlite.prepare(
      "INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at) VALUES (?, 'empty_bot', 'tool_call', '{}', ?)",
    )
    for (let i = 0; i < 460; i++) {
      seed.run(`seed_batch_${String(i).padStart(3, "0")}`, "2026-08-01T00:00:00.000Z")
    }
    const bot1Before = sqlite
      .prepare("SELECT COUNT(*) as c FROM community_bot_activity_event WHERE bot_id = 'bot_1'")
      .get() as { c: number }

    await q.insertBotAuditWakeTriggersBatch(
      db,
      [{ botId: "empty_bot", payload: makePayload("m_prune_trigger") }],
      { prune: true },
    )

    const emptyBotCount = sqlite
      .prepare("SELECT COUNT(*) as c FROM community_bot_activity_event WHERE bot_id = 'empty_bot'")
      .get() as { c: number }
    const bot1After = sqlite
      .prepare("SELECT COUNT(*) as c FROM community_bot_activity_event WHERE bot_id = 'bot_1'")
      .get() as { c: number }
    expect(emptyBotCount.c).toBe(500)
    expect(bot1After.c).toBe(bot1Before.c)
  })

  it("returns a newest-first bounded page in exactly one SQL statement", async () => {
    const prepareSpy = vi.spyOn(sqlite, "prepare")
    const rows = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      limit: 3,
    })

    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(rows?.map((row) => row.id)).toEqual(["bae_d", "bae_c", "bae_b"])
  })

  it("keeps tied timestamps lossless with the composite cursor", async () => {
    const rows = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      beforeCreatedAt: "2026-08-03T00:00:00.000Z",
      beforeId: "bae_c",
      limit: 5,
    })

    expect(rows?.map((row) => row.id)).toEqual(["bae_b", "bae_a"])
  })

  it("filters kind before the page limit and keeps tied text cursors lossless", async () => {
    const insert = sqlite.prepare(`
      INSERT INTO community_bot_activity_event
        (id, bot_id, kind, payload, created_at)
      VALUES (?, 'bot_1', ?, '{}', ?)
    `)
    for (let i = 0; i < 100; i++) {
      insert.run(`tool_${i}`, "tool_call", "2026-09-01T00:00:00.000Z")
    }
    const textIds = Array.from({ length: 12 }, (_, i) => `text_${String(i).padStart(2, "0")}`)
    for (const id of textIds) insert.run(id, "text", "2026-08-06T00:00:00.000Z")

    const first = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1", ownerUserId: "owner_1", kind: "text", limit: 10,
    })
    expect(first?.map((row) => row.id)).toEqual(textIds.slice(2).reverse())
    expect(first?.every((row) => row.kind === "text")).toBe(true)

    const last = first!.at(-1)!
    const second = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1", ownerUserId: "owner_1", kind: "text", limit: 10,
      beforeCreatedAt: last.createdAt, beforeId: last.id,
    })
    expect(second?.map((row) => row.id)).toEqual(textIds.slice(0, 2).reverse())
    const mixed = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1", ownerUserId: "owner_1", limit: 10,
    })
    expect(mixed).toHaveLength(10)
    expect(mixed?.every((row) => row.kind === "tool_call")).toBe(true)
  })

  it("preserves the owned-bot sentinel when a kind has no matches", async () => {
    for (const botId of ["bot_1", "empty_bot"]) {
      await expect(q.listOwnedBotActivityEvents(db, {
        botId, ownerUserId: "owner_1", kind: "text", limit: 10,
      })).resolves.toEqual([])
    }
    for (const botId of ["foreign_bot", "human_1", "deleted_bot", "missing_bot"]) {
      await expect(q.listOwnedBotActivityEvents(db, {
        botId, ownerUserId: "owner_1", kind: "text", limit: 10,
      })).resolves.toBeNull()
    }
  })

  it("supports a timestamp-only cursor", async () => {
    const rows = await q.listOwnedBotActivityEvents(db, {
      botId: "bot_1",
      ownerUserId: "owner_1",
      beforeCreatedAt: "2026-08-03T00:00:00.000Z",
      limit: 5,
    })

    expect(rows?.map((row) => row.id)).toEqual(["bae_a"])
  })

  it("returns an empty page for an owned live bot with no matching events", async () => {
    await expect(
      q.listOwnedBotActivityEvents(db, {
        botId: "empty_bot",
        ownerUserId: "owner_1",
        limit: 5,
      }),
    ).resolves.toEqual([])

    await expect(
      q.listOwnedBotActivityEvents(db, {
        botId: "bot_1",
        ownerUserId: "owner_1",
        beforeCreatedAt: "2025-01-01T00:00:00.000Z",
        beforeId: "bae_0",
        limit: 5,
      }),
    ).resolves.toEqual([])
  })

  it.each([
    ["foreign bot", "foreign_bot"],
    ["human", "human_1"],
    ["deleted bot", "deleted_bot"],
    ["missing bot", "missing_bot"],
  ])("returns null for a %s", async (_label, botId) => {
    await expect(
      q.listOwnedBotActivityEvents(db, {
        botId,
        ownerUserId: "owner_1",
        limit: 5,
      }),
    ).resolves.toBeNull()
  })

  it("atomically inserts an idle reset and stamps Awake exactly once across a retry", async () => {
    const eventId = "bae_idle_atomic"
    const firstCreatedAt = "2026-08-25T14:00:00.000Z"
    const inserted = await q.insertBotActivityEventAndPrune(
      db,
      {
        id: eventId,
        botId: "bot_1",
        kind: "session_reset",
        payload: JSON.stringify({ trigger: "idle_timeout" }),
        createdAt: firstCreatedAt,
      },
      [touchBotRefreshContextForAuditEventStatement(
        db,
        "bot_1",
        eventId,
        firstCreatedAt,
      )],
    )
    expect(inserted).toEqual({ id: eventId, createdAt: firstCreatedAt })
    expect(sqlite.prepare(
      "SELECT lastRefreshContextAt FROM user WHERE id = 'bot_1'",
    ).get()).toEqual({ lastRefreshContextAt: firstCreatedAt })

    const retryCreatedAt = "2026-08-25T14:05:00.000Z"
    const duplicate = await q.insertBotActivityEventAndPrune(
      db,
      {
        id: eventId,
        botId: "bot_1",
        kind: "session_reset",
        payload: JSON.stringify({ trigger: "idle_timeout" }),
        createdAt: retryCreatedAt,
      },
      [touchBotRefreshContextForAuditEventStatement(
        db,
        "bot_1",
        eventId,
        retryCreatedAt,
      )],
    )
    expect(duplicate).toBeNull()
    expect(sqlite.prepare(
      "SELECT count(*) AS count FROM community_bot_activity_event WHERE id = ?",
    ).get(eventId)).toEqual({ count: 1 })
    expect(sqlite.prepare(
      "SELECT lastRefreshContextAt FROM user WHERE id = 'bot_1'",
    ).get()).toEqual({ lastRefreshContextAt: firstCreatedAt })
  })

  it("does not regress Awake when an older reset completion arrives late", async () => {
    const newerRefresh = "2026-08-25T16:00:00.000Z"
    sqlite.prepare(
      "UPDATE user SET lastRefreshContextAt = ? WHERE id = 'bot_1'",
    ).run(newerRefresh)
    const eventId = "bae_delayed_older_reset"
    const occurredAt = "2026-08-25T14:00:00.000Z"

    await expect(q.insertBotActivityEventAndPrune(
      db,
      {
        id: eventId,
        botId: "bot_1",
        kind: "session_reset",
        payload: JSON.stringify({ trigger: "idle_timeout" }),
        createdAt: occurredAt,
      },
      [touchBotRefreshContextForAuditEventStatement(db, "bot_1", eventId, occurredAt)],
    )).resolves.toEqual({ id: eventId, createdAt: occurredAt })
    expect(sqlite.prepare(
      "SELECT lastRefreshContextAt FROM user WHERE id = 'bot_1'",
    ).get()).toEqual({ lastRefreshContextAt: newerRefresh })
  })

  it("rolls back the audit insert and Awake stamp when any statement in the batch fails", async () => {
    sqlite.prepare(`
      INSERT INTO community_bot_activity_event
        (id, bot_id, kind, payload, created_at)
      VALUES ('bae_collision', 'bot_1', 'tool_call', '{}', '2026-08-25T13:00:00.000Z')
    `).run()
    const eventId = "bae_atomic_failure"
    const createdAt = "2026-08-25T14:00:00.000Z"
    const failingStatement = db
      .insert(communityBotActivityEvent)
      .values({
        id: "bae_collision",
        botId: "bot_1",
        kind: "tool_call",
        payload: "{}",
        createdAt,
      })

    await expect(q.insertBotActivityEventAndPrune(
      db,
      {
        id: eventId,
        botId: "bot_1",
        kind: "session_reset",
        payload: JSON.stringify({ trigger: "idle_timeout" }),
        createdAt,
      },
      [
        touchBotRefreshContextForAuditEventStatement(db, "bot_1", eventId, createdAt),
        failingStatement,
      ],
    )).rejects.toThrow(/UNIQUE constraint failed/)

    expect(sqlite.prepare(
      "SELECT count(*) AS count FROM community_bot_activity_event WHERE id = ?",
    ).get(eventId)).toEqual({ count: 0 })
    expect(sqlite.prepare(
      "SELECT lastRefreshContextAt FROM user WHERE id = 'bot_1'",
    ).get()).toEqual({ lastRefreshContextAt: null })
  })

  it("prunes overflow rows via a covering-index cutoff probe without OFFSET and batches prune cadence", async () => {
    const executed: Array<{ sql: string; params: unknown[] }> = []
    const migrated = createMigratedDb({ logQuery(sql, params) { executed.push({ sql, params }) } })
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId)
        VALUES ('owner_1', 'Owner', 'owner@example.com', 0, NULL),
               ('bot_1', 'Bot', 'bot@example.com', 1, 'owner_1');
      `)
      const insertStmt = migrated.sqlite.prepare(`
        INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at)
        VALUES (?, 'bot_1', 'tool_call', '{}', ?)
      `)
      for (let i = 0; i < 502; i++) {
        insertStmt.run(`e_${String(i).padStart(4, "0")}`, `2026-09-01T00:00:${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}Z`)
      }
      executed.length = 0
      await q.pruneBotActivityEvents(migrated.db, "bot_1")
      expect(executed.length).toBe(2)
      for (const entry of executed) {
        expect(entry.sql.toLowerCase()).not.toContain("offset")
        expect(entry.sql.toLowerCase()).not.toContain("not in")
        const plan = migrated.sqlite
          .prepare(`EXPLAIN QUERY PLAN ${entry.sql}`)
          .all(...entry.params)
          .map((row: any) => String(row.detail))
          .join(" | ")
        expect(plan).toContain("idx_bot_activity_event_bot_created")
        expect(plan).not.toContain("TEMP B-TREE")
      }
      const remaining = migrated.sqlite.prepare(
        "SELECT count(*) AS count FROM community_bot_activity_event WHERE bot_id = 'bot_1'",
      ).get() as { count: number }
      expect(remaining.count).toBe(500)
    } finally {
      migrated.sqlite.close()
    }
  })

  it("batches multi-bot retention pruning in insertBotAuditWakeTriggersBatch across overflowing and non-overflowing bots", async () => {
    const migrated = createMigratedDb()
    try {
      const now = "2026-09-01T00:00:00.000Z"
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId) VALUES
          ('owner_1', 'Owner1', 'o1@example.com', 0, NULL),
          ('owner_2', 'Owner2', 'o2@example.com', 0, NULL),
          ('bot_a', 'BotA', 'ba@example.com', 1, 'owner_1'),
          ('bot_b', 'BotB', 'bb@example.com', 1, 'owner_1'),
          ('bot_c', 'BotC', 'bc@example.com', 1, 'owner_2');
      `)
      const insertStmt = migrated.sqlite.prepare(`
        INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at)
        VALUES (?, ?, 'tool_call', '{}', ?)
      `)
      for (let i = 0; i < 502; i++) {
        // Tied timestamps on bot_a to verify deterministic (created_at, id) cutoff
        insertStmt.run(`a_${String(i).padStart(3, "0")}`, "bot_a", now)
        insertStmt.run(`b_${String(i).padStart(3, "0")}`, "bot_b", `2026-09-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`)
      }
      for (let i = 0; i < 4; i++) {
        insertStmt.run(`c_${i}`, "bot_c", now)
      }

      const makePayload = (messageId: string): q.WakeTriggerPayload => ({
        messageId,
        channel: "/srv_1/general",
        seq: 1,
        senderId: "owner_1",
        senderHandle: "@Owner1#0001",
        reason: "mention",
      })
      const inserted = await q.insertBotAuditWakeTriggersBatch(
        migrated.db,
        [
          { botId: "bot_a", payload: makePayload("m_a") },
          { botId: "bot_b", payload: makePayload("m_b") },
          { botId: "bot_c", payload: makePayload("m_c") },
        ],
        { prune: true },
      )
      expect(inserted.every((r) => Boolean(r?.id))).toBe(true)

      const countFor = (botId: string) =>
        (migrated.sqlite.prepare("SELECT count(*) AS c FROM community_bot_activity_event WHERE bot_id = ?").get(botId) as { c: number }).c
      expect(countFor("bot_a")).toBe(500)
      expect(countFor("bot_b")).toBe(500)
      expect(countFor("bot_c")).toBe(5)
      // Oldest tied rows on bot_a were evicted, newest retained
      expect(
        migrated.sqlite.prepare("SELECT id FROM community_bot_activity_event WHERE id IN ('a_000', 'a_001', 'a_002')").all(),
      ).toEqual([])
      expect(
        migrated.sqlite.prepare("SELECT id FROM community_bot_activity_event WHERE id = 'a_501'").get(),
      ).toEqual({ id: "a_501" })
    } finally {
      migrated.sqlite.close()
    }
  })

  it("avoids cold-start prune amplification and prunes exactly once per AUDIT_LOG_PRUNE_INTERVAL writes", async () => {
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5)
    try {
      q.resetBotAuditPruneCadenceForTests()
      const insert = sqlite.prepare(`
        INSERT INTO community_bot_activity_event
          (id, bot_id, kind, payload, created_at)
        VALUES (?, 'empty_bot', 'tool_call', '{}', ?)
      `)
      for (let i = 0; i <= 500; i++) {
        insert.run(`cold_${String(i).padStart(3, "0")}`, `2026-09-01T00:00:00.${String(i).padStart(3, "0")}Z`)
      }

      // Cold-start first write (phase = floor(0.5 * 250) = 125 != 0) must NOT trigger a 501-row prune scan.
      await q.insertBotActivityEventAndPrune(db, {
        id: "cold_first_write",
        botId: "empty_bot",
        kind: "tool_call",
        payload: "{}",
        createdAt: "2026-09-02T00:00:00.000Z",
      })
      expect(
        (sqlite.prepare("SELECT count(*) AS count FROM community_bot_activity_event WHERE bot_id = 'empty_bot'").get() as { count: number }).count,
      ).toBe(502)

      // Complete one full AUDIT_LOG_PRUNE_INTERVAL window: prune must trigger once and trim back to 500.
      const phase = Math.floor(0.5 * q.AUDIT_LOG_PRUNE_INTERVAL)
      const selectSpy = vi.spyOn(db, "select")
      for (let i = 1; i < q.AUDIT_LOG_PRUNE_INTERVAL; i++) {
        await q.insertBotActivityEventAndPrune(db, {
          id: `cold_burst_${i}`,
          botId: "empty_bot",
          kind: "tool_call",
          payload: "{}",
          createdAt: `2026-09-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        })
      }
      expect(selectSpy).toHaveBeenCalledTimes(1)
      expect(
        (sqlite.prepare("SELECT count(*) AS count FROM community_bot_activity_event WHERE bot_id = 'empty_bot'").get() as { count: number }).count,
      ).toBe(500 + (q.AUDIT_LOG_PRUNE_INTERVAL - 1 - (q.AUDIT_LOG_PRUNE_INTERVAL - phase)))
    } finally {
      randomSpy.mockRestore()
    }
  })

  it("bounds each prune DELETE to FIFO LIMIT 100 via covering index + rowid with zero TEMP B-TREE", async () => {
    expect(q.AUDIT_LOG_PRUNE_INTERVAL).toBe(50)
    expect(q.AUDIT_LOG_PRUNE_BATCH_SIZE).toBe(100)
    const executed: Array<{ sql: string; params: unknown[] }> = []
    const migrated = createMigratedDb({ logQuery(sql, params) { executed.push({ sql, params }) } })
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, isBot, ownerUserId)
        VALUES ('owner_1', 'Owner', 'owner@example.com', 0, NULL),
               ('bot_1', 'Bot', 'bot@example.com', 1, 'owner_1');
      `)
      const insertStmt = migrated.sqlite.prepare(`
        INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at)
        VALUES (?, 'bot_1', 'tool_call', '{}', ?)
      `)
      for (let i = 0; i < 650; i++) {
        insertStmt.run(
          `b_${String(i).padStart(4, "0")}`,
          `2026-09-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
        )
      }
      const countRows = () =>
        (migrated.sqlite.prepare(
          "SELECT count(*) AS count FROM community_bot_activity_event WHERE bot_id = 'bot_1'",
        ).get() as { count: number }).count
      const newestSql =
        "SELECT id FROM community_bot_activity_event WHERE bot_id = 'bot_1' ORDER BY created_at DESC, id DESC LIMIT 1"
      const oldestSql =
        "SELECT id FROM community_bot_activity_event WHERE bot_id = 'bot_1' ORDER BY created_at ASC, id ASC LIMIT 1"

      // Batch 1 deletes oldest 100 rows (b_0000..b_0099) in FIFO order — zero history holes.
      executed.length = 0
      await q.pruneBotActivityEvents(migrated.db, "bot_1")
      expect(countRows()).toBe(550)
      expect(migrated.sqlite.prepare(oldestSql).get()).toEqual({ id: "b_0100" })
      expect(migrated.sqlite.prepare(newestSql).get()).toEqual({ id: "b_0649" })
      const deleteQuery = executed.find((entry) => entry.sql.toLowerCase().startsWith("delete"))
      expect(deleteQuery).toBeDefined()
      const plan = migrated.sqlite
        .prepare(`EXPLAIN QUERY PLAN ${deleteQuery!.sql}`)
        .all(...deleteQuery!.params)
        .map((row: any) => String(row.detail))
        .join(" | ")
      expect(plan).toContain("COVERING INDEX idx_bot_activity_event_bot_created")
      expect(plan).toContain("INTEGER PRIMARY KEY")
      expect(plan).not.toContain("TEMP B-TREE")

      // Batch 2 finishes draining the remaining 50 overflow rows to exact 500 newest contiguous rows.
      await q.pruneBotActivityEvents(migrated.db, "bot_1")
      expect(countRows()).toBe(500)
      expect(migrated.sqlite.prepare(oldestSql).get()).toEqual({ id: "b_0150" })
      expect(migrated.sqlite.prepare(newestSql).get()).toEqual({ id: "b_0649" })
    } finally {
      migrated.sqlite.close()
    }
  })
})

describe("BotAuditEventSchema — payload discriminated union", () => {
  it("accepts only an accepted daemon turn interrupt receipt", () => {
    expect(BotAuditEventSchema.safeParse({
      kind: "turn_interrupt",
      payload: { status: "accepted" },
    }).success).toBe(true);
    expect(BotAuditEventSchema.safeParse({
      kind: "turn_interrupt",
      payload: { status: "stopped" },
    }).success).toBe(false);
  });

  it("accepts a cli_invocation payload", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "cli_invocation",
      payload: { subcommand: "send" },
    })
    expect(r.success).toBe(true)
  })
  it("accepts a tool_call payload", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "tool_call",
      payload: { name: "Read" },
    })
    expect(r.success).toBe(true)
  })
  it("accepts a thinking payload with truncated + chars", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "thinking",
      payload: { text: "hmm", truncated: false, chars: 3 },
    })
    expect(r.success).toBe(true)
  })
  it("accepts a wake_trigger payload with the six required fields", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "wake_trigger",
      payload: {
        messageId: "msg_1",
        channel: "/srv_1/general",
        seq: 12,
        senderId: "u_human",
        senderHandle: "@gustavo#0042",
        reason: "unread",
      },
    })
    expect(r.success).toBe(true)
  })
  it("accepts wake_trigger with reason=mention", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "wake_trigger",
      payload: {
        messageId: "msg_1",
        channel: "/srv_1/general",
        seq: 12,
        senderId: "u_human",
        senderHandle: "@gustavo#0042",
        reason: "mention",
      },
    })
    expect(r.success).toBe(true)
  })
  it("rejects wake_trigger with a missing required field", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "wake_trigger",
      payload: {
        // messageId missing
        channel: "/srv_1/general",
        seq: 12,
        senderId: "u_human",
        senderHandle: "@gustavo#0042",
        reason: "unread",
      },
    })
    expect(r.success).toBe(false)
  })
  it("rejects wake_trigger with an unknown reason", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "wake_trigger",
      payload: {
        messageId: "msg_1",
        channel: "/srv_1/general",
        seq: 12,
        senderId: "u_human",
        senderHandle: "@gustavo#0042",
        reason: "shouted",
      },
    })
    expect(r.success).toBe(false)
  })
  it("accepts an error payload with scope/code/message/model", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "error",
      payload: { scope: "handshake_timeout", code: "handshake_timeout", message: "no response after 60s", model: "claude-bogus" },
    })
    expect(r.success).toBe(true)
  })
  it.each(["single", "reset_all", "idle_timeout"])(
    "accepts session_reset trigger=%s",
    (trigger) => {
      const r = BotAuditEventSchema.safeParse({
        kind: "session_reset",
        payload: { trigger },
      })
      expect(r.success).toBe(true)
    },
  )
  it("rejects an error payload with a bad scope", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "error",
      payload: { scope: "meltdown", code: "x", message: "m", model: null },
    })
    expect(r.success).toBe(false)
  })
  it("rejects a kind/payload mismatch", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "tool_call",
      payload: { subcommand: "send" },
    })
    expect(r.success).toBe(false)
  })
  it("rejects an unknown kind", () => {
    const r = BotAuditEventSchema.safeParse({
      kind: "shell",
      payload: { name: "bash" },
    })
    expect(r.success).toBe(false)
  })
})

describe("HostBotAuditEventFrameSchema", () => {
  it("accepts a frame with optional sessionId/launchId", () => {
    const r = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      agentId: "bot_1",
      sessionId: "s_1",
      launchId: "l_1",
      event: { kind: "cli_invocation", payload: { subcommand: "send" } },
    })
    expect(r.success).toBe(true)
  })
  it("accepts a frame without sessionId/launchId", () => {
    const r = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "thinking", payload: { text: "x", truncated: false, chars: 1 } },
    })
    expect(r.success).toBe(true)
  })
  it("rejects an empty agentId (must be at least one char)", () => {
    const r = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      agentId: "",
      event: { kind: "tool_call", payload: { name: "Read" } },
    })
    expect(r.success).toBe(false)
  })
  it("requires a stable eventId and durable completion time for idle_timeout resets", () => {
    const withoutId = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    })
    const withId = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      eventId: "bae_reset_1",
      occurredAt: "2026-08-25T14:00:00.000Z",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    })
    const withoutOccurredAt = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      eventId: "bae_reset_1",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    })
    const withTimeWithoutId = HostBotAuditEventFrameSchema.safeParse({
      type: "bot_audit_event",
      occurredAt: "2026-08-25T14:00:00.000Z",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    })
    expect(withoutId.success).toBe(false)
    expect(withoutOccurredAt.success).toBe(false)
    expect(withTimeWithoutId.success).toBe(false)
    expect(withId.success).toBe(true)
  })
  it("accepts only a strict audit acknowledgement with an eventId", () => {
    expect(BotAuditEventAckFrameSchema.safeParse({
      type: "bot_audit_event_ack",
      eventId: "bae_reset_1",
    }).success).toBe(true)
    expect(BotAuditEventAckFrameSchema.safeParse({
      type: "bot_audit_event_ack",
      eventId: "",
    }).success).toBe(false)
    expect(BotAuditEventAckFrameSchema.safeParse({
      type: "bot_audit_event_ack",
      eventId: "bae_reset_1",
      unexpected: true,
    }).success).toBe(false)
  })
})
