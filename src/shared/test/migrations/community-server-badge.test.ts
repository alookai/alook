import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import {
  buildUserServerSummariesQuery,
  createServer,
  getServer,
  getServersByIds,
  listUserServerSummariesByIds,
  listUserServers,
  transferServerOwnership,
  updateServer,
} from "../../src/db/queries/community/server"
import { createMigratedDb, createMigratedSqlite } from "../helpers/migrated-db"

const migration0183 = readFileSync(
  new URL("../../../web/migrations/0183_community_server_badge.sql", import.meta.url),
  "utf8",
)
const migration0187 = readFileSync(
  new URL("../../../web/migrations/0187_drop_community_server_official.sql", import.meta.url),
  "utf8",
)

describe("community_server badge migration 0183 (pre-0187 replay)", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = createMigratedSqlite({ throughMigration: "0182_mobile_signin_handoff.sql" })
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator)
      VALUES ('owner', 'Owner', 'owner@example.test', 1, '2026-09-10', '2026-09-10', '0001');
      INSERT INTO community_server (id, name, discriminator, owner_id, official, created_at)
      VALUES
        ('srv_official', 'Alook', '0001', 'owner', 1, '2026-09-10'),
        ('srv_plain', 'Plain', '0002', 'owner', 0, '2026-09-10');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
      VALUES
        ('m1', 'srv_official', 'owner', 'owner', '2026-09-10T00:00:01Z'),
        ('m2', 'srv_plain', 'owner', 'owner', '2026-09-10T00:00:02Z');
    `)
    sqlite.exec(migration0183)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("backfills official=1 to badge='official', keeps plain servers null, and is idempotent", async () => {
    expect(await getServer(db, "srv_official")).toMatchObject({
      badge: "official",
      official: true,
    })
    expect(await getServer(db, "srv_plain")).toMatchObject({
      badge: null,
      official: false,
    })

    // Re-running the backfill UPDATE must be a 0-row no-op and preserve partner values.
    sqlite.exec("UPDATE community_server SET badge = 'partner' WHERE id = 'srv_official'")
    sqlite.exec("UPDATE community_server SET badge = 'official' WHERE official = 1 AND badge IS NULL")
    expect(await getServer(db, "srv_official")).toMatchObject({
      badge: "partner",
      official: false,
    })
  })

  it("derives official strictly from badge across getServer, getServersByIds, and summary queries", async () => {
    sqlite.exec("UPDATE community_server SET badge = 'partner' WHERE id = 'srv_plain'")
    sqlite.exec("UPDATE community_server SET badge = NULL WHERE id = 'srv_official'")

    const byIds = await getServersByIds(db, ["srv_official", "srv_plain"])
    expect(byIds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "srv_official", badge: null, official: false }),
        expect.objectContaining({ id: "srv_plain", badge: "partner", official: false }),
      ]),
    )

    sqlite.exec("UPDATE community_server SET badge = 'official' WHERE id = 'srv_plain'")
    const summaryRows = await buildUserServerSummariesQuery(db, "owner")
    expect(summaryRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "srv_official", badge: null, official: false }),
        expect.objectContaining({ id: "srv_plain", badge: "official", official: true }),
      ]),
    )

    const listed = await listUserServers(db, "owner")
    expect(listed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "srv_official", badge: null, official: false }),
        expect.objectContaining({ id: "srv_plain", badge: "official", official: true }),
      ]),
    )

    const bySummaryIds = await listUserServerSummariesByIds(db, "owner", ["srv_plain"])
    expect(bySummaryIds).toEqual([
      expect.objectContaining({ id: "srv_plain", badge: "official", official: true }),
    ])
  })

  it("enforces CHECK constraint on community_server.badge", () => {
    expect(() =>
      sqlite.exec("UPDATE community_server SET badge = 'verified' WHERE id = 'srv_plain'"),
    ).toThrow()
    expect(() =>
      sqlite.exec("UPDATE community_server SET badge = '' WHERE id = 'srv_plain'"),
    ).toThrow()
    expect(() =>
      sqlite.exec("UPDATE community_server SET badge = 'partner' WHERE id = 'srv_plain'"),
    ).not.toThrow()
    expect(() =>
      sqlite.exec("UPDATE community_server SET badge = NULL WHERE id = 'srv_plain'"),
    ).not.toThrow()
  })
})

describe("community_server drop official migration 0187", () => {
  let sqlite: Sqlite.Database | undefined

  afterEach(() => sqlite?.close())

  it("drops official cleanly from 0186 schema while preserving badge CHECK and derived official reads", async () => {
    sqlite = createMigratedSqlite({ throughMigration: "0186_partner_theme_packs.sql" })
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator)
      VALUES ('owner', 'Owner', 'owner@example.test', 1, '2026-09-10', '2026-09-10', '0001');
      INSERT INTO community_server (id, name, discriminator, owner_id, official, badge, created_at)
      VALUES
        ('srv_official', 'Alook', '0001', 'owner', 1, 'official', '2026-09-10'),
        ('srv_partner', 'Partner', '0002', 'owner', 0, 'partner', '2026-09-10'),
        ('srv_plain', 'Plain', '0003', 'owner', 0, NULL, '2026-09-10');
      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
      VALUES
        ('m1', 'srv_official', 'owner', 'owner', '2026-09-10T00:00:01Z'),
        ('m2', 'srv_partner', 'owner', 'owner', '2026-09-10T00:00:02Z'),
        ('m3', 'srv_plain', 'owner', 'owner', '2026-09-10T00:00:03Z');
    `)

    const columnsBefore = (
      sqlite.pragma("table_info(community_server)") as Array<{ name: string }>
    ).map((col) => col.name)
    expect(columnsBefore).toContain("official")
    expect(columnsBefore).toContain("badge")

    sqlite.exec(migration0187)

    const columnsAfter = (
      sqlite.pragma("table_info(community_server)") as Array<{ name: string }>
    ).map((col) => col.name)
    expect(columnsAfter).not.toContain("official")
    expect(columnsAfter).toContain("badge")
    expect(sqlite.pragma("foreign_key_check")).toEqual([])
    expect(sqlite.pragma("quick_check")).toEqual([{ quick_check: "ok" }])

    // Physical official column is gone; raw SQL referencing it must fail.
    expect(() =>
      sqlite!.exec("UPDATE community_server SET official = 1 WHERE id = 'srv_plain'"),
    ).toThrow()

    // Badge CHECK constraint remains enforced post-0187.
    expect(() =>
      sqlite!.exec("UPDATE community_server SET badge = 'verified' WHERE id = 'srv_plain'"),
    ).toThrow()
    expect(() =>
      sqlite!.exec("UPDATE community_server SET badge = '' WHERE id = 'srv_plain'"),
    ).toThrow()

    const db = drizzle(sqlite) as unknown as Database
    expect(await getServer(db, "srv_official")).toMatchObject({
      badge: "official",
      official: true,
    })
    expect(await getServer(db, "srv_partner")).toMatchObject({
      badge: "partner",
      official: false,
    })
    expect(await getServer(db, "srv_plain")).toMatchObject({
      badge: null,
      official: false,
    })

    const byIds = await getServersByIds(db, ["srv_official", "srv_partner", "srv_plain"])
    expect(byIds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "srv_official", badge: "official", official: true }),
        expect.objectContaining({ id: "srv_partner", badge: "partner", official: false }),
        expect.objectContaining({ id: "srv_plain", badge: null, official: false }),
      ]),
    )

    const summaryRows = await buildUserServerSummariesQuery(db, "owner")
    expect(summaryRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "srv_official", badge: "official", official: true }),
        expect.objectContaining({ id: "srv_partner", badge: "partner", official: false }),
        expect.objectContaining({ id: "srv_plain", badge: null, official: false }),
      ]),
    )
  })

  it("supports createServer, updateServer, and transferServerOwnership on full migrated post-0187 DB", async () => {
    const handle = createMigratedDb()
    sqlite = handle.sqlite
    const { db } = handle

    const columns = (
      sqlite.pragma("table_info(community_server)") as Array<{ name: string }>
    ).map((col) => col.name)
    expect(columns).not.toContain("official")
    expect(columns).toContain("badge")

    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator)
      VALUES
        ('owner_1', 'Owner One', 'owner1@example.test', 1, '2026-09-10', '2026-09-10', '0001'),
        ('owner_2', 'Owner Two', 'owner2@example.test', 1, '2026-09-10', '2026-09-10', '0002');
    `)

    const created = await createServer(db, {
      name: "Post0187",
      description: "Clean schema",
      ownerId: "owner_1",
    })
    expect(created.server.badge).toBeNull()
    expect(created.server.official).toBe(false)

    sqlite
      .prepare("UPDATE community_server SET badge = 'official' WHERE id = ?")
      .run(created.server.id)
    const updated = await updateServer(db, created.server.id, {
      description: "Marked official",
    })
    expect(updated).toMatchObject({
      id: created.server.id,
      badge: "official",
      official: true,
    })

    sqlite
      .prepare(
        "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', '2026-09-10T00:00:05Z')",
      )
      .run("m_owner2", created.server.id, "owner_2")
    const transferred = await transferServerOwnership(db, {
      serverId: created.server.id,
      currentOwnerId: "owner_1",
      targetUserId: "owner_2",
    })
    expect(transferred.ok).toBe(true)
    if (transferred.ok) {
      expect(transferred.server.badge).toBe("official")
      expect(transferred.server.official).toBe(true)
    }

    const listed = await listUserServers(db, "owner_2")
    expect(listed).toEqual([
      expect.objectContaining({
        id: created.server.id,
        badge: "official",
        official: true,
      }),
    ])
    const bySummaryIds = await listUserServerSummariesByIds(db, "owner_2", [created.server.id])
    expect(bySummaryIds).toEqual([
      expect.objectContaining({
        id: created.server.id,
        badge: "official",
        official: true,
      }),
    ])
  })
})
