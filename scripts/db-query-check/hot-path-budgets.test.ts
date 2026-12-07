import { writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  assertHotPathBudgets,
  formatHotPathBudgetTable,
  runHotPathBudgets,
  type HotPathPresetName,
} from "./hot-path-budgets"

describe("db-query-check hot-path budgets", () => {
  it("enforces deterministic SQL-count, zero-write, and index-plan budgets on real production queries", async () => {
    const preset: HotPathPresetName = process.env.ALOOK_DB_QUERY_BENCH === "1" ? "bench" : "ci"
    const report = await runHotPathBudgets(preset)
    const benchOut = process.env.ALOOK_DB_QUERY_BENCH_OUT?.trim()
    if (benchOut) {
      writeFileSync(benchOut, JSON.stringify(report, null, 2) + "\n")
    }
    if (preset === "bench") {
      console.log("\n" + formatHotPathBudgetTable(report) + "\n")
    }
    assertHotPathBudgets(report)
    expect(report.budgets).toHaveLength(10)
    expect(report.failures).toEqual([])
  }, 60_000)

  it("throws an explicit failure when any hot-path budget regresses", () => {
    expect(() =>
      assertHotPathBudgets({
        preset: "ci",
        totalChannels: 100,
        seedMs: 1,
        budgets: [],
        failures: ["[hb.online_renew] expected 1 SQL for online renew, got 2"],
      }),
    ).toThrow(/hb\.online_renew/)
  })
})
