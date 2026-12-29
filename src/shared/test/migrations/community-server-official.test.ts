import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { getServer } from "../../src/db/queries/community/server"

const migration0100 = readFileSync(
  new URL("../../../web/migrations/0100_community_server_official.sql", import.meta.url),
  "utf8",
)
const badgeMigration = readFileSync(
  new URL("../../../web/migrations/0183_community_server_badge.sql", import.meta.url),
  "utf8",
)
const dropOfficialMigration = readFileSync(
  new URL("../../../web/migrations/0187_drop_community_server_official.sql", import.meta.url),
  "utf8",
)

function createPre0100ServerTable(sqlite: Sqlite.Database) {
  sqlite.exec(`
    CREATE TABLE community_server (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, discriminator TEXT NOT NULL DEFAULT '0000',
      description TEXT DEFAULT '', icon TEXT, owner_id TEXT NOT NULL, created_at TEXT NOT NULL,
      invite_policy TEXT NOT NULL DEFAULT 'everyone',
      private_channel_create_policy TEXT NOT NULL DEFAULT 'everyone',
      default_notification_level TEXT NOT NULL DEFAULT 'all',
      theme TEXT
    );
    INSERT INTO community_server (id, name, owner_id, created_at)
    VALUES ('existing', 'Alook', 'owner', '2026-09-10');
  `)
}

describe("official server migration 0100 -> 0183 (pre-0187 replay)", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    createPre0100ServerTable(sqlite)
    sqlite.exec(migration0100)
    sqlite.exec(badgeMigration)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("keeps existing and newly inserted servers unofficial by default", async () => {
    sqlite.exec("INSERT INTO community_server (id, name, owner_id, created_at) VALUES ('new', 'New', 'owner', '2026-09-10')")
    expect((await getServer(db, "existing"))?.official).toBe(false)
    expect((await getServer(db, "new"))?.official).toBe(false)
  })

  it("reads manual admin badge updates as official booleans and supports removing official status", async () => {
    sqlite.exec("UPDATE community_server SET badge = 'official' WHERE id = 'existing'")
    expect((await getServer(db, "existing"))?.official).toBe(true)
    sqlite.exec("UPDATE community_server SET badge = NULL WHERE id = 'existing'")
    expect((await getServer(db, "existing"))?.official).toBe(false)
  })

  it("rejects null and invalid flags on pre-0187 official column", () => {
    expect(() => sqlite.exec("UPDATE community_server SET official = NULL")).toThrow()
    expect(() => sqlite.exec("UPDATE community_server SET official = 2")).toThrow()
  })
})

describe("official server migration 0187 drop", () => {
  let sqlite: Sqlite.Database
  let db: Database

  beforeEach(() => {
    sqlite = new Sqlite(":memory:")
    createPre0100ServerTable(sqlite)
    sqlite.exec(migration0100)
    sqlite.exec("UPDATE community_server SET official = 1 WHERE id = 'existing'")
    sqlite.exec(badgeMigration)
    sqlite.exec(dropOfficialMigration)
    db = drizzle(sqlite) as unknown as Database
  })

  afterEach(() => sqlite.close())

  it("drops official column and inline CHECK while preserving derived official reads and badge CHECK", async () => {
    const columns = (
      sqlite.pragma("table_info(community_server)") as Array<{ name: string }>
    ).map((col) => col.name)
    expect(columns).not.toContain("official")
    expect(columns).toContain("badge")

    expect(await getServer(db, "existing")).toMatchObject({
      badge: "official",
      official: true,
    })

    sqlite.exec("INSERT INTO community_server (id, name, owner_id, created_at) VALUES ('new', 'New', 'owner', '2026-09-10')")
    expect(await getServer(db, "new")).toMatchObject({
      badge: null,
      official: false,
    })

    expect(() => sqlite.exec("UPDATE community_server SET official = 1 WHERE id = 'new'")).toThrow()
    expect(() => sqlite.exec("UPDATE community_server SET badge = 'invalid' WHERE id = 'new'")).toThrow()

    sqlite.exec("UPDATE community_server SET badge = NULL WHERE id = 'existing'")
    expect((await getServer(db, "existing"))?.official).toBe(false)
  })
})
