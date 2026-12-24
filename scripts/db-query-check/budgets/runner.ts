import type Sqlite from "better-sqlite3"
import { explainQueryPlan } from "../lib.mjs"

export type HotPathPresetName = "ci" | "bench"

export interface HotPathBudgetMetric {
  readonly id: string
  readonly iterations: number
  readonly sqlPerOp: number
  readonly changesPerOp: number
  readonly indexSummary: string
  readonly totalMs: number
  readonly avgMs: number
  readonly pass: boolean
  readonly failures: string[]
}

export interface HotPathBudgetReport {
  readonly preset: HotPathPresetName
  readonly totalChannels: number
  readonly seedMs: number
  readonly budgets: HotPathBudgetMetric[]
  readonly failures: string[]
}

export interface CapturedSql {
  readonly sql: string
  readonly params: unknown[]
}

export function d1Adapter(
  sqlite: Sqlite.Database,
  onRun?: (sql: string, params: unknown[], changes: number) => void,
): D1Database {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql)
      return {
        bind(...values: unknown[]) {
          return {
            run() {
              const info = statement.run(...values)
              onRun?.(sql, values, info.changes)
              return info
            },
          }
        },
      }
    },
  } as unknown as D1Database
}

export function runD1Statement(statement: D1PreparedStatement): { changes: number } {
  return (statement as unknown as { run(): { changes: number } }).run()
}

export function explainDetails(sqlite: Sqlite.Database, query: CapturedSql): string[] {
  return explainQueryPlan(sqlite, query)
}

export function recordMetric(
  id: string,
  iterations: number,
  sqlPerOp: number,
  changesPerOp: number,
  indexSummary: string,
  totalMs: number,
  failures: string[],
): HotPathBudgetMetric {
  return {
    id,
    iterations,
    sqlPerOp,
    changesPerOp,
    indexSummary,
    totalMs: Number(totalMs.toFixed(2)),
    avgMs: Number((totalMs / Math.max(iterations, 1)).toFixed(4)),
    pass: failures.length === 0,
    failures,
  }
}

export function assertHotPathBudgets(report: HotPathBudgetReport): void {
  if (report.failures.length > 0) {
    throw new Error(`DB hot-path budget check failed:\n- ${report.failures.join("\n- ")}`)
  }
}

export function assertConstantQueryScaling(
  label: string,
  small: { n: number; sqlCount: number },
  large: { n: number; sqlCount: number },
  failures: string[],
  maxDelta = 0,
): void {
  if (large.sqlCount - small.sqlCount > maxDelta) {
    failures.push(
      `${label} SQL count scaled with N (N=${small.n}: ${small.sqlCount} SQL -> N=${large.n}: ${large.sqlCount} SQL, allowed delta <= ${maxDelta})`,
    )
  }
}

export async function captureSql<T>(
  captured: CapturedSql[],
  setCapturing: (on: boolean) => void,
  fn: () => Promise<T>,
): Promise<{ result: T; queries: CapturedSql[]; sqlCount: number }> {
  captured.length = 0
  setCapturing(true)
  try {
    const result = await fn()
    const queries = [...captured]
    return { result, queries, sqlCount: queries.length }
  } finally {
    setCapturing(false)
  }
}

export async function benchLoop(iterations: number, fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now()
  for (let i = 0; i < iterations; i++) {
    await fn()
  }
  return performance.now() - t0
}

export function formatHotPathBudgetTable(report: HotPathBudgetReport): string {
  const lines = [
    `DB Hot-Path Budgets & Benchmark (preset=${report.preset}, channels=${report.totalChannels.toLocaleString()}, seed=${report.seedMs}ms)`,
    "",
    "| Budget | Iters | SQL/op | Writes/op | Index / Fast Path | Total (ms) | Avg (ms) | Status |",
    "|---|---:|---:|---:|---|---:|---:|---|",
  ]
  for (const row of report.budgets) {
    lines.push(
      `| ${row.id} | ${row.iterations} | ${row.sqlPerOp} | ${row.changesPerOp} | ${row.indexSummary} | ${row.totalMs.toFixed(2)} | ${row.avgMs.toFixed(4)} | ${row.pass ? "PASS" : "FAIL"} |`,
    )
  }
  return lines.join("\n")
}
