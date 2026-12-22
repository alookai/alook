import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3"
import Sqlite from "better-sqlite3"
import { vi } from "vitest"
import type { Database } from "../../src/db"

type NativeStatement = {
  toSQL(): { sql: string; params: unknown[] }
  all(): unknown
  run(): unknown
}

let cachedMigratedSnapshot: Buffer | null = null

function getMigratedSnapshot(throughMigration?: string): Buffer {
  if (!throughMigration && cachedMigratedSnapshot) return cachedMigratedSnapshot
  const seed = new Sqlite(":memory:")
  try {
    seed.pragma("foreign_keys = ON")
    const root = new URL("../../../web/migrations/", import.meta.url)
    for (const name of readdirSync(fileURLToPath(root.href)).filter(name => name.endsWith(".sql")).sort()) {
      if (throughMigration && name > throughMigration) break
      seed.exec(readFileSync(fileURLToPath(new URL(name, root).href), "utf8"))
    }
    const buf = seed.serialize()
    if (!throughMigration) cachedMigratedSnapshot = buf
    return buf
  } finally {
    seed.close()
  }
}

export function createMigratedDb(options?: {
  logQuery?(sql: string, params: unknown[]): void
  foreignKeys?: boolean
  throughMigration?: string
}) {
  const sqlite = new Sqlite(getMigratedSnapshot(options?.throughMigration))
  try {
    sqlite.pragma(`foreign_keys = ${options?.foreignKeys === false ? "OFF" : "ON"}`)
    const errors: unknown[] = []
    const orm = options?.logQuery
      ? drizzleSqlite(sqlite, { logger: { logQuery: options.logQuery } })
      : drizzleSqlite(sqlite)
    const batch = vi.fn(async (statements: NativeStatement[]) => {
      try {
        return sqlite.transaction(() => statements.map(statement => {
          const query = statement.toSQL()
          return sqlite.prepare(query.sql).reader ? statement.all() : statement.run()
        }))()
      } catch (error) {
        errors.push(error)
        throw error
      }
    })
    const db = Object.assign(orm, { batch }) as unknown as Database
    return { sqlite, db, batch, errors }
  } catch (error) {
    sqlite.close()
    throw error
  }
}
