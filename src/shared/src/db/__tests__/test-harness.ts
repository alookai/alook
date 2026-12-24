import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import Sqlite from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import type { Database } from ".."

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../../web/migrations")
const READER_SQL_RE = /^\s*(?:SELECT|WITH|PRAGMA|EXPLAIN)\b|\bRETURNING\b/i
let cachedSnapshot: Buffer | null = null

function getMigratedSnapshot(): Buffer {
  if (cachedSnapshot) return cachedSnapshot
  const seed = new Sqlite(":memory:")
  try {
    seed.pragma("foreign_keys = ON")
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      seed.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
    }
    cachedSnapshot = seed.serialize()
    return cachedSnapshot
  } finally {
    seed.close()
  }
}

export function createMigratedSqlite(options?: { foreignKeys?: boolean }): Sqlite.Database {
  const sqlite = new Sqlite(getMigratedSnapshot())
  sqlite.pragma(`foreign_keys = ${options?.foreignKeys === false ? "OFF" : "ON"}`)
  return sqlite
}

export function createD1LikeDb(
  sqlite: Sqlite.Database,
  schema?: Record<string, unknown>,
): Database {
  const orm = schema ? drizzle(sqlite, { schema }) : drizzle(sqlite)
  const batch = async (
    statements: Array<{ toSQL: () => { sql: string }; all?: () => unknown; run?: () => unknown }>,
  ) =>
    sqlite.transaction(() =>
      statements.map((stmt) =>
        READER_SQL_RE.test(stmt.toSQL().sql) && typeof stmt.all === "function"
          ? stmt.all()
          : stmt.run?.(),
      ),
    )()
  return Object.assign(orm, { batch }) as unknown as Database
}
