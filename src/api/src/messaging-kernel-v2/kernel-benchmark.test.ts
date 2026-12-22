import { writeFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  formatKernelBenchmarkMarkdown,
  runKernelBenchmarks,
  type KernelBenchPreset,
} from "../../test/messaging-kernel-v2/kernel-benchmark-runner.harness"

describe("Messaging Kernel V2 quantitative benchmark & scaling harness", () => {
  it(
    "captures exact SQL, batch, D1 wave, DO RPC, EQP, and P50/P95 latency metrics across all hot-path and scale scenarios",
    async () => {
      const preset: KernelBenchPreset =
        process.env.ALOOK_KERNEL_BENCH === "1" ? "bench" : "ci"
      const report = await runKernelBenchmarks(preset)
      const markdown = formatKernelBenchmarkMarkdown(report)

      const jsonOut = process.env.ALOOK_KERNEL_BENCH_OUT?.trim()
      if (jsonOut) {
        writeFileSync(jsonOut, JSON.stringify(report, null, 2) + "\n")
      }
      const mdOut = process.env.ALOOK_KERNEL_BENCH_MD?.trim()
      if (mdOut) {
        writeFileSync(mdOut, markdown)
      }
      if (preset === "bench") {
        console.log("\n" + markdown)
      }

      const expectedRows = preset === "bench" ? 16 : 15
      expect(report.rows).toHaveLength(expectedRows)
      for (const row of report.rows) {
        expect(row.syncSqlCount).toBeGreaterThan(0)
        expect(row.syncD1Waves).toBeGreaterThan(0)
        expect(row.p50Ms).toBeGreaterThanOrEqual(0)
        expect(row.p95Ms).toBeGreaterThanOrEqual(row.p50Ms)
      }
      const contention = report.rows.find((r) => r.id.startsWith("scale_concurrent_send_"))
      expect(contention).toBeDefined()
      expect(typeof contention?.extra?.casRetries).toBe("number")
    },
    180_000,
  )
})
