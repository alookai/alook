import type Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import {
  buildUserServerSummariesQuery,
  getServer,
  getServersByIds,
  listUserServerSummariesByIds,
  listUserServers,
} from "../../src/db/queries/community/server"
import { createMigratedSqlite } from "../helpers/migrated-db"

const migration0183 = readFileSync(
  new URL("../../../web/migrations/0183_community_server_badge.sql", import.meta.url),
  "utf8",
)

describe("community_server badge migration 0183 and derived official reads", () => {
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
