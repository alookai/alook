import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { prepareNativeD1BatchStatement } from "./native-batch-prepare"

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../web/migrations")

interface BudgetCounters {
  d1Waves: number
  d1Rpcs: number
  d1Batches: number
  d1Queries: number
  maxParallelD1Burst: number
  sqlLog: string[]
  withSessionModes: string[]
  wsDoRpcs: Array<{ path: string; method: string; body: unknown }>
}

interface BudgetPreparedStatement {
  bind(...args: unknown[]): BudgetPreparedStatement
  all(): Promise<{ success: boolean; results: unknown[]; meta: { changes: number; last_row_id: number } }>
  first(): Promise<unknown>
  run(): Promise<{ success: boolean; results: never[]; meta: { changes: number | bigint; last_row_id: number | bigint } }>
  raw(): Promise<unknown[]>
  _execBatchSync(): { success: boolean; results: unknown[]; meta: { changes: number | bigint; last_row_id: number | bigint } }
}

export function createMigratedBudgetSqlite(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec("PRAGMA foreign_keys = ON;")
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
  }
  return sqlite
}

export function signBetterAuthSessionCookie(token: string, secret: string, secure = false): string {
  const name = secure ? "__Secure-better-auth.session_token" : "better-auth.session_token"
  const signature = createHmac("sha256", secret).update(token).digest("base64")
  return `${name}=${encodeURIComponent(`${token}.${signature}`)}`
}

export function createBudgetedD1(sqlite: DatabaseSync) {
  const counters: BudgetCounters = {
    d1Waves: 0,
    d1Rpcs: 0,
    d1Batches: 0,
    d1Queries: 0,
    maxParallelD1Burst: 0,
    sqlLog: [],
    withSessionModes: [],
    wsDoRpcs: [],
  }
  let inFlight = 0
  let waveOpen = false

  const enterRpc = async <T>(fn: () => T): Promise<T> => {
    if (!waveOpen) {
      counters.d1Waves += 1
      waveOpen = true
    }
    inFlight += 1
    if (inFlight > counters.maxParallelD1Burst) {
      counters.maxParallelD1Burst = inFlight
    }
    counters.d1Rpcs += 1
    await Promise.resolve()
    try {
      return fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  const recordQuery = (sql: string) => {
    counters.d1Queries += 1
    counters.sqlLog.push(sql)
  }

  const normalizeBindings = (args: unknown[]): SQLInputValue[] =>
    args.map((v) => (typeof v === "boolean" ? Number(v) : (v as SQLInputValue)))

  const d1: D1Database = {
    withSession(mode?: string): D1Database {
      counters.withSessionModes.push(mode ?? "default")
      return d1
    },
    prepare(sqlText: string): BudgetPreparedStatement {
      let params: SQLInputValue[] = []
      const execSync = (arrays: boolean, batched: boolean): unknown[] => {
        recordQuery(sqlText)
        const compiled = batched ? prepareNativeD1BatchStatement(sqlite, stmt, sqlText) : sqlite.prepare(sqlText)
        compiled.setReturnArrays(arrays)
        return compiled.all(...params)
      }
      const runSync = () => {
        recordQuery(sqlText)
        const r = sqlite.prepare(sqlText).run(...params)
        return { success: true as const, results: [] as never[], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
      }
      const stmt: BudgetPreparedStatement = {
        bind(...args: unknown[]) {
          params = normalizeBindings(args)
          return stmt
        },
        all: () => enterRpc(() => ({ success: true, results: execSync(false, false), meta: { changes: 0, last_row_id: 0 } })),
        first: () => enterRpc(() => {
          recordQuery(sqlText)
          const compiled = sqlite.prepare(sqlText)
          compiled.setReturnArrays(false)
          return compiled.get(...params) ?? null
        }),
        run: () => enterRpc(runSync),
        raw: () => enterRpc(() => execSync(true, false)),
        _execBatchSync() {
          const trimmed = sqlText.trimStart().toUpperCase()
          if (
            (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE"))
            && !trimmed.includes("RETURNING")
          ) {
            return runSync()
          }
          return { success: true, results: execSync(false, true), meta: { changes: 0, last_row_id: 0 } }
        },
      }
      return stmt
    },
    batch(stmts: Array<{ _execBatchSync: () => unknown }>) {
      counters.d1Batches += 1
      return enterRpc(() => stmts.map((s) => s._execBatchSync()))
    },
    exec(sqlText: string) {
      return enterRpc(() => {
        recordQuery(sqlText)
        sqlite.exec(sqlText)
        return { count: 1, duration: 0 }
      })
    },
  } as unknown as D1Database

  const reset = () => {
    counters.d1Waves = 0
    counters.d1Rpcs = 0
    counters.d1Batches = 0
    counters.d1Queries = 0
    counters.maxParallelD1Burst = 0
    counters.sqlLog.length = 0
    counters.withSessionModes.length = 0
    counters.wsDoRpcs.length = 0
    inFlight = 0
    waveOpen = false
  }

  return { d1, counters, reset }
}
