import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  mergeIstanbulCoverageReports,
  mergeUnitExecutionReceipts,
  mergeUnitShardDirectory,
  sanitizeV8CoverageReport,
} from "./merge-unit-coverage.mjs"
import { buildExecutionPlan } from "./changed-scopes.mjs"
import { verifyCoveragePlan } from "./verify-coverage-plan.mjs"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function istanbulFile(path: string, s: Record<string, number>, f: Record<string, number>, b: Record<string, number[]>) {
  const loc = { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } }
  return {
    path,
    statementMap: Object.fromEntries(Object.keys(s).map((id) => [id, loc])),
    fnMap: Object.fromEntries(Object.keys(f).map((id) => [id, { name: `fn${id}`, decl: loc, loc }])),
    branchMap: Object.fromEntries(
      Object.keys(b).map((id) => [id, { type: "if", loc, locations: b[id].map(() => loc) }]),
    ),
    s,
    f,
    b,
  }
}

function shardReceipt({
  index,
  total,
  planHash = "plan-123",
  totalSelected,
  files,
  executed = files.map((entry) => ({ ...entry, state: "passed", ok: true })),
  unhandledErrors = 0,
}: {
  index: number
  total: number
  planHash?: string
  totalSelected: number
  files: Array<{ project: string; file: string }>
  executed?: Array<{ project: string; file: string; state: string; ok: boolean }>
  unhandledErrors?: number
}) {
  return {
    plan_hash: planHash,
    mode: "policy_change",
    fallback: null,
    cache: "bypassed",
    shard: { index, total },
    total_selected_files: totalSelected,
    discovered_files: totalSelected + 7,
    delegated_files: [{ project: "daemon-node", file: "src/daemon/src/cli/daemon-stop.test.ts" }],
    selected_files: files.length,
    projects: [...new Set(files.map((entry) => entry.project))].sort(),
    files,
    execution: {
      unhandled_errors: unhandledErrors,
      files: executed,
    },
  }
}

describe("mergeIstanbulCoverageReports", () => {
  it("sums overlapping statement, function, and branch counters and unions disjoint files", () => {
    const sharedPath = "/repo/src/shared/src/a.ts"
    const onlyShard1 = "/repo/src/shared/src/b.ts"
    const onlyShard2 = "/repo/src/web/src/c.ts"

    const report1 = {
      [sharedPath]: istanbulFile(sharedPath, { "0": 2, "1": 0 }, { "0": 1 }, { "0": [1, 0] }),
      [onlyShard1]: istanbulFile(onlyShard1, { "0": 3 }, { "0": 2 }, {}),
    }
    const report2 = {
      [sharedPath]: istanbulFile(sharedPath, { "0": 5, "1": 4 }, { "0": 2 }, { "0": [0, 3] }),
      [onlyShard2]: istanbulFile(onlyShard2, { "0": 1 }, { "0": 1 }, { "0": [2, 1] }),
    }

    const merged = mergeIstanbulCoverageReports([report1, report2], { root: "/repo" })
    expect(Object.keys(merged)).toEqual([sharedPath, onlyShard1, onlyShard2])
    expect(merged[sharedPath].s).toEqual({ "0": 7, "1": 4 })
    expect(merged[sharedPath].f).toEqual({ "0": 3 })
    expect(merged[sharedPath].b).toEqual({ "0": [1, 3] })
    expect(merged[onlyShard1].s).toEqual({ "0": 3 })
    expect(merged[onlyShard2].b).toEqual({ "0": [2, 1] })
  })

  it("merges location-aligned statements and branches when shards differ in branch IDs or environment-specific branches", () => {
    const path = "/repo/src/web/src/lib/community/notifications/desktop-system-notification.ts"
    const locA = { start: { line: 10, column: 2 }, end: { line: 10, column: 20 } }
    const locB = { start: { line: 15, column: 2 }, end: { line: 15, column: 25 } }
    const locC = { start: { line: 20, column: 2 }, end: { line: 20, column: 30 } }
    const report1 = {
      [path]: {
        path,
        statementMap: { "0": locA, "1": locB },
        fnMap: { "0": { name: "f0", decl: locA, loc: locA } },
        branchMap: {
          "0": { type: "if", loc: locA, locations: [locA, locB] },
          "1": { type: "cond-expr", loc: locC, locations: [locB, locC] },
        },
        s: { "0": 2, "1": 0 },
        f: { "0": 1 },
        b: { "0": [1, 0], "1": [3, 0] },
      },
    }
    const report2 = {
      [path]: {
        path,
        statementMap: { "0": locB, "1": locA },
        fnMap: { "0": { name: "f0", decl: locA, loc: locA } },
        branchMap: {
          "0": { type: "if", loc: locA, locations: [locA, locB] },
        },
        s: { "0": 4, "1": 1 },
        f: { "0": 2 },
        b: { "0": [0, 5] },
      },
    }
    const merged = mergeIstanbulCoverageReports([report1, report2], { root: "/repo" })
    expect(merged[path].s).toEqual({ "0": 3, "1": 4 })
    expect(merged[path].f).toEqual({ "0": 3 })
    expect(merged[path].b).toEqual({ "0": [1, 5], "1": [3, 0] })
    expect(() => mergeIstanbulCoverageReports([{ [path]: { path, s: {} } }], { root: "/repo" })).toThrow("invalid Istanbul")
  })

  it("clamps V8 negative branch-arm sentinels to 0 while still rejecting corrupt counters", () => {
    const path = "/repo/src/web/src/lib/community/server/automation-message.server.ts"
    const v8Report = {
      [path]: istanbulFile(path, { "0": 2 }, { "0": 1 }, { "0": [1, -1], "1": [0, 3] }),
    }
    const sanitized = sanitizeV8CoverageReport(v8Report)
    expect(sanitized[path].b).toEqual({ "0": [1, 0], "1": [0, 3] })
    const badStmt = { [path]: istanbulFile(path, { "0": -1 }, { "0": 1 }, {}) }
    expect(() => sanitizeV8CoverageReport(badStmt)).toThrow("invalid Istanbul s counter")
  })
})

describe("mergeUnitExecutionReceipts", () => {
  it("merges complete disjoint shards and rejects missing, duplicate, or failed entries", () => {
    const f1 = { project: "web-node", file: "src/web/src/a.test.ts" }
    const f2 = { project: "web-dom", file: "src/web/src/b.dom.test.tsx" }
    const r1 = shardReceipt({ index: 1, total: 2, totalSelected: 2, files: [f1] })
    const r2 = shardReceipt({ index: 2, total: 2, totalSelected: 2, files: [f2] })

    const merged = mergeUnitExecutionReceipts([r2, r1], { expectedShards: 2, planHash: "plan-123" })
    expect(merged.shards).toBe(2)
    expect(merged.selected_files).toBe(2)
    expect(merged.files).toEqual([f2, f1])
    expect(merged.execution.files).toHaveLength(2)
    expect(merged.delegated_files).toHaveLength(1)

    expect(() => mergeUnitExecutionReceipts([r1], { expectedShards: 2, planHash: "plan-123" }))
      .toThrow("expected 2 unit shard receipt(s)")
    expect(() => mergeUnitExecutionReceipts([r1, shardReceipt({ index: 2, total: 2, totalSelected: 2, files: [f1] })], { expectedShards: 2, planHash: "plan-123" }))
      .toThrow("duplicate assigned unit file")
    expect(() => mergeUnitExecutionReceipts([r1, shardReceipt({ index: 2, total: 2, totalSelected: 2, files: [f2], executed: [{ ...f2, state: "failed", ok: false }] })], { expectedShards: 2, planHash: "plan-123" }))
      .toThrow("unit test file failed")
    expect(() => mergeUnitExecutionReceipts([r1, shardReceipt({ index: 2, total: 2, totalSelected: 2, files: [f2], planHash: "other" })], { expectedShards: 2, planHash: "plan-123" }))
      .toThrow("plan_hash mismatch")
  })
})

describe("mergeUnitShardDirectory", () => {
  const emailWorkerChanged = "src/email-worker/src/index.ts"
  const makeEmailWorkerPlan = () => buildExecutionPlan(
    [{ status: "M", path: emailWorkerChanged }],
    {
      baseSha: "1111111111111111111111111111111111111111",
      headSha: "2222222222222222222222222222222222222222",
      nativeTasks: {
        inventory: [
          { fullName: "@alook/email-worker#typecheck", package: { name: "@alook/email-worker" }, name: "typecheck" },
          { fullName: "@alook/email-worker#test", package: { name: "@alook/email-worker" }, name: "test" },
        ],
        affected: [
          { fullName: "@alook/email-worker#typecheck", package: { name: "@alook/email-worker" }, name: "typecheck" },
          { fullName: "@alook/email-worker#test", package: { name: "@alook/email-worker" }, name: "test" },
        ],
      },
      uiDiscovery: null,
    },
  )

  it("merges shard receipts and coverage into a report accepted by verifyCoveragePlan", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-merge-shards-"))
    tempDirs.push(dir)
    const changed = emailWorkerChanged
    const plan = makeEmailWorkerPlan()

    const f1 = { project: "email-worker-node", file: "src/email-worker/src/index.test.ts" }
    const f2 = { project: "email-worker-runtime", file: "src/email-worker/test-runtime/worker.runtime.test.ts" }
    const shard1Dir = join(dir, "unit-shard-1")
    const shard2Dir = join(dir, "unit-shard-2")
    mkdirSync(join(shard1Dir, ".ci"), { recursive: true })
    mkdirSync(join(shard1Dir, "coverage"), { recursive: true })
    mkdirSync(join(shard2Dir, ".ci"), { recursive: true })
    mkdirSync(join(shard2Dir, "coverage"), { recursive: true })

    writeFileSync(join(shard1Dir, ".ci/unit-execution-shard-1.json"), JSON.stringify(
      shardReceipt({ index: 1, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f1] }),
    ))
    writeFileSync(join(shard2Dir, ".ci/unit-execution-shard-2.json"), JSON.stringify(
      shardReceipt({ index: 2, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f2] }),
    ))
    writeFileSync(join(shard1Dir, "coverage/coverage-final.json"), JSON.stringify({
      [changed]: istanbulFile(changed, { "0": 1, "1": 0 }, { "0": 1 }, {}),
    }))
    writeFileSync(join(shard2Dir, "coverage/coverage-final.json"), JSON.stringify({
      [changed]: istanbulFile(changed, { "0": 0, "1": 2 }, { "0": 0 }, {}),
    }))

    const outReceipt = join(dir, "out/unit-execution.json")
    const outCoverage = join(dir, "out/coverage-final.json")
    const summary = mergeUnitShardDirectory({
      shardsDir: dir,
      expectedShards: 2,
      plan,
      outputReceipt: outReceipt,
      outputCoverage: outCoverage,
    })
    expect(summary).toEqual({ shards: 2, selectedFiles: 2, coverageFiles: 1 })
    const mergedCoverage = JSON.parse(readFileSync(outCoverage, "utf8"))
    expect(mergedCoverage[changed].s).toEqual({ "0": 1, "1": 2 })
    const verified = verifyCoveragePlan(plan, mergedCoverage)
    expect(verified.required_changed_files).toEqual([changed])
  })

  it("selects the latest attempt <= maxAttempt per shard across --failed reruns and copies only selected blobs", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-merge-shards-rerun-"))
    tempDirs.push(dir)
    const changed = emailWorkerChanged
    const plan = makeEmailWorkerPlan()
    const f1 = { project: "email-worker-node", file: "src/email-worker/src/index.test.ts" }
    const f2 = { project: "email-worker-runtime", file: "src/email-worker/test-runtime/worker.runtime.test.ts" }
    const writeShard = (name: string, shardIndex: number, receipt: ReturnType<typeof shardReceipt>, s: Record<string, number>, blob: string) => {
      const shardDir = join(dir, name)
      mkdirSync(join(shardDir, ".ci"), { recursive: true })
      mkdirSync(join(shardDir, "coverage"), { recursive: true })
      mkdirSync(join(shardDir, ".vitest-reports"), { recursive: true })
      writeFileSync(join(shardDir, `.ci/unit-execution-shard-${shardIndex}.json`), JSON.stringify(receipt))
      writeFileSync(join(shardDir, "coverage/coverage-final.json"), JSON.stringify({ [changed]: istanbulFile(changed, s, { "0": 1 }, {}) }))
      writeFileSync(join(shardDir, `.vitest-reports/unit-shard-${shardIndex}.blob`), blob)
    }

    // Attempt 1: shard 1 passed, shard 2 failed; attempt 2 (--failed): only shard 2 reran and passed.
    writeShard("unit-shard-48010893540-1-1", 1, shardReceipt({ index: 1, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f1] }), { "0": 1, "1": 0 }, "s1-a1")
    writeShard("unit-shard-48010893540-1-2", 2, shardReceipt({ index: 2, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f2], executed: [{ ...f2, state: "failed", ok: false }] }), { "0": 0, "1": 0 }, "stale-s2-a1")
    writeShard("unit-shard-48010893540-2-2", 2, shardReceipt({ index: 2, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f2] }), { "0": 0, "1": 3 }, "fresh-s2-a2")
    // Future attempt and unrelated run must be ignored.
    writeShard("unit-shard-48010893540-3-2", 2, shardReceipt({ index: 2, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f2], executed: [{ ...f2, state: "failed", ok: false }] }), { "0": 99, "1": 99 }, "future")
    writeShard("unit-shard-99999999999-2-1", 1, shardReceipt({ index: 1, total: 2, planHash: plan.plan_hash, totalSelected: 2, files: [f1] }), { "0": 99, "1": 0 }, "other-run")

    const outReceipt = join(dir, "out/unit-execution.json")
    const outCoverage = join(dir, "out/coverage-final.json")
    const outBlobsDir = join(dir, "out/blobs")
    const summary = mergeUnitShardDirectory({
      shardsDir: dir,
      expectedShards: 2,
      plan,
      outputReceipt: outReceipt,
      outputCoverage: outCoverage,
      outputBlobsDir: outBlobsDir,
      runId: "48010893540",
      maxAttempt: 2,
    })

    expect(summary).toEqual({ shards: 2, selectedFiles: 2, coverageFiles: 1 })
    expect(JSON.parse(readFileSync(outCoverage, "utf8"))[changed].s).toEqual({ "0": 1, "1": 3 })
    expect(readFileSync(join(outBlobsDir, "unit-shard-1.blob"), "utf8")).toBe("s1-a1")
    expect(readFileSync(join(outBlobsDir, "unit-shard-2.blob"), "utf8")).toBe("fresh-s2-a2")
  })

  it("handles actions/download-artifact flattening a single matching 1-shard artifact into shardsDir root", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-merge-1shard-flat-"))
    tempDirs.push(dir)
    const changed = emailWorkerChanged
    const plan = makeEmailWorkerPlan()
    const f1 = { project: "email-worker-node", file: "src/email-worker/src/index.test.ts" }
    const f2 = { project: "email-worker-runtime", file: "src/email-worker/test-runtime/worker.runtime.test.ts" }

    mkdirSync(join(dir, ".ci"), { recursive: true })
    mkdirSync(join(dir, "coverage"), { recursive: true })
    mkdirSync(join(dir, ".vitest-reports"), { recursive: true })
    writeFileSync(join(dir, ".ci/unit-execution-shard-1.json"), JSON.stringify(
      shardReceipt({ index: 1, total: 1, planHash: plan.plan_hash, totalSelected: 2, files: [f1, f2] }),
    ))
    writeFileSync(join(dir, "coverage/coverage-final.json"), JSON.stringify({
      [changed]: istanbulFile(changed, { "0": 1, "1": 2 }, { "0": 1 }, {}),
    }))
    writeFileSync(join(dir, ".vitest-reports/unit-shard-1.blob"), "single-shard-blob")

    const outReceipt = join(dir, "out/unit-execution.json")
    const outCoverage = join(dir, "out/coverage-final.json")
    const outBlobsDir = join(dir, "out/blobs")
    const summary = mergeUnitShardDirectory({
      shardsDir: dir,
      expectedShards: 1,
      plan,
      outputReceipt: outReceipt,
      outputCoverage: outCoverage,
      outputBlobsDir: outBlobsDir,
      runId: "48023309344",
      maxAttempt: 1,
    })

    expect(summary).toEqual({ shards: 1, selectedFiles: 2, coverageFiles: 1 })
    expect(JSON.parse(readFileSync(outCoverage, "utf8"))[changed].s).toEqual({ "0": 1, "1": 2 })
    expect(readFileSync(join(outBlobsDir, "unit-shard-1.blob"), "utf8")).toBe("single-shard-blob")
  })

  it("still rejects foreign runId directories when expectedShards is 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-merge-1shard-foreign-"))
    tempDirs.push(dir)
    const changed = emailWorkerChanged
    const plan = makeEmailWorkerPlan()
    const f1 = { project: "email-worker-node", file: "src/email-worker/src/index.test.ts" }
    const foreignDir = join(dir, "unit-shard-99999999999-1-1")
    mkdirSync(join(foreignDir, ".ci"), { recursive: true })
    mkdirSync(join(foreignDir, "coverage"), { recursive: true })
    writeFileSync(join(foreignDir, ".ci/unit-execution-shard-1.json"), JSON.stringify(
      shardReceipt({ index: 1, total: 1, planHash: plan.plan_hash, totalSelected: 1, files: [f1] }),
    ))
    writeFileSync(join(foreignDir, "coverage/coverage-final.json"), JSON.stringify({
      [changed]: istanbulFile(changed, { "0": 1, "1": 1 }, { "0": 1 }, {}),
    }))

    expect(() => mergeUnitShardDirectory({
      shardsDir: dir,
      expectedShards: 1,
      plan,
      outputReceipt: join(dir, "out/unit-execution.json"),
      outputCoverage: join(dir, "out/coverage-final.json"),
      runId: "48023309344",
      maxAttempt: 1,
    })).toThrow(/expected 1 unit shard receipt\(s\), found 0/)
  })
})
