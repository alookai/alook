import { readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { getTableName } from "drizzle-orm"
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3"
import { getTableConfig, type AnySQLiteTable } from "drizzle-orm/sqlite-core"
import Sqlite from "better-sqlite3"
import { expect, vi } from "vitest"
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

export function createMigratedSqlite(options?: {
  foreignKeys?: boolean
  throughMigration?: string
}): Sqlite.Database {
  const sqlite = new Sqlite(getMigratedSnapshot(options?.throughMigration))
  sqlite.pragma(`foreign_keys = ${options?.foreignKeys === false ? "OFF" : "ON"}`)
  return sqlite
}

export function syncSeededKernelState(sqlite: Sqlite.Database): void {
  sqlite.exec(`
    UPDATE community_channel
    SET
      last_seq = MAX(
        last_seq,
        COALESCE((SELECT MAX(m.seq) FROM community_message m WHERE m.channel_id = community_channel.id), 0)
      ),
      last_visible_seq = COALESCE((
        SELECT MAX(m.seq) FROM community_message m
        WHERE m.channel_id = community_channel.id
          AND m.deleted_at IS NULL
          AND COALESCE(m.type, 'default') != 'system'
      ), 0);

    INSERT OR IGNORE INTO account_channel_cursor (
      account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev
    )
    SELECT cm.user_id, cm.channel_id, 1, 0, 0, 0, 0
    FROM community_channel_member cm
    INNER JOIN community_channel c ON c.id = cm.channel_id
    WHERE (c.type = 'thread' AND cm.relation = 'notify')
       OR (c.type IN ('dm', 'group_dm', 'work_thread') AND cm.relation = 'access');

    UPDATE account_channel_cursor
    SET has_unread = CASE
      WHEN participating = 1
        AND EXISTS (
          SELECT 1
          FROM community_channel c
          INNER JOIN community_message m ON m.channel_id = c.id
          WHERE c.id = account_channel_cursor.channel_id
            AND c.type IN ('dm', 'group_dm', 'thread', 'work_thread')
            AND COALESCE(c.archived, 0) = 0
            AND m.deleted_at IS NULL
            AND COALESCE(m.type, 'default') != 'system'
            AND m.seq > MAX(account_channel_cursor.read_seq, account_channel_cursor.floor_seq)
            AND (m.author_id != account_channel_cursor.account_id OR (c.type = 'work_thread' AND m.author_role = 'work_agent'))
        )
      THEN 1
      ELSE 0
    END
    WHERE participating = 1;
  `)
}

export function createMigratedDb(options?: {
  logQuery?(sql: string, params: unknown[]): void
  foreignKeys?: boolean
  throughMigration?: string
  schema?: Record<string, unknown>
}) {
  const sqlite = createMigratedSqlite(options)
  try {
    const errors: unknown[] = []
    const drizzleOpts = {
      ...(options?.schema ? { schema: options.schema } : {}),
      ...(options?.logQuery ? { logger: { logQuery: options.logQuery } } : {}),
    }
    const orm = Object.keys(drizzleOpts).length > 0
      ? drizzleSqlite(sqlite, drizzleOpts)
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

export function assertMigratedTableConstraints(
  sqlite: Sqlite.Database,
  table: AnySQLiteTable,
  options: {
    expectedForeignKeyCount: number
    expectedIndexes: string[]
    verifyIndexColumns?: boolean
  },
) {
  const config = getTableConfig(table)
  const declared = config.foreignKeys
    .map((key) => {
      const reference = key.reference()
      return {
        from: reference.columns[0]!.name,
        table: getTableName(reference.foreignTable),
        to: reference.foreignColumns[0]!.name,
        on_delete: key.onDelete!.toUpperCase(),
      }
    })
    .sort((a, b) => a.from.localeCompare(b.from))
  const migrated = (sqlite.pragma(`foreign_key_list(${getTableName(table)})`) as typeof declared)
    .map(({ from, table: targetTable, to, on_delete }) => ({ from, table: targetTable, to, on_delete }))
    .sort((a, b) => a.from.localeCompare(b.from))

  expect(declared).toHaveLength(options.expectedForeignKeyCount)
  expect(migrated).toEqual(declared)
  expect(config.indexes.map((index) => index.config.name).sort()).toEqual([...options.expectedIndexes].sort())
  if (options.verifyIndexColumns) {
    for (const index of config.indexes) {
      const columns = index.config.columns.map((column) => ("name" in column ? column.name : undefined))
      expect(sqlite.pragma(`index_info(${index.config.name})`)).toEqual(
        columns.map((name, seqno) => expect.objectContaining({ name, seqno })),
      )
    }
  }
}
