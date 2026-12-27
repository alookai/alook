import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { buildExecutionPlan } from "./changed-scopes.mjs"
import { sanitizeV8CoverageReport } from "./merge-unit-coverage.mjs"
import {
  collectChangedPatchCoverage,
  evaluatePatchCoverageGate,
  executableLineCounters,
  formatPatchCoverageSummary,
  parseAddedLines,
  parseArgs,
  parseMinPct,
  readDiff,
  runCli,
  runIfMain,
  validateCoverageReport,
} from "./report-changed-patch-coverage.mjs"
import { verifyCoveragePlan } from "./verify-coverage-plan.mjs"

function location(line: number) {
  return { start: { line, column: 0 }, end: { line, column: 1 } }
}

it("keeps malformed reports fatal while allowing genuine uncovered counters", () => {
  const file = { path: "source.ts", statementMap: { "0": location(1) }, s: { "0": 0 }, fnMap: {}, f: {}, branchMap: {}, b: {} }
  expect(validateCoverageReport({ "source.ts": file })).toEqual({ "source.ts": file })
  for (const value of [null, [], "not a file map"]) {
    expect(() => validateCoverageReport(value)).toThrow("Istanbul file map")
  }
  expect(() => validateCoverageReport({ "source.ts": { ...file, s: {} } })).toThrow("invalid Istanbul s map")
  expect(() => validateCoverageReport({ "source.ts": { ...file, s: { "0": "1" } } })).toThrow("invalid Istanbul s counter")
  expect(() => validateCoverageReport({ "source.ts": { ...file, branchMap: { "0": {} }, b: { "0": -1 } } })).toThrow("invalid Istanbul b counter")
})

function git(root: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: isolatedRepositoryGitEnvironment(),
  }).trim()
}

function fixtureRepository() {
  const root = mkdtempSync(join(tmpdir(), "changed-patch-coverage-"))
  git(root, "init", "--quiet")
  const hooksPath = join(root, ".git", "fixture-hooks")
  mkdirSync(hooksPath)
  git(root, "config", "core.hooksPath", hooksPath)
  git(root, "config", "user.email", "coverage@example.test")
  git(root, "config", "user.name", "Coverage Test")
  mkdirSync(join(root, "src"))
  writeFileSync(join(root, "src/base.mjs"), "export const base = 1\n")
  git(root, "add", "src/base.mjs")
  git(root, "commit", "--quiet", "-m", "base")
  return root
}

function poisonParentGitEnvironment() {
  const parent = mkdtempSync(join(tmpdir(), "changed-patch-parent-"))
  git(parent, "init", "--quiet")
  git(parent, "config", "user.email", "parent@example.test")
  git(parent, "config", "user.name", "Parent Test")
  writeFileSync(join(parent, "parent.mjs"), "export const parent = true\n")
  git(parent, "add", "parent.mjs")
  git(parent, "commit", "--quiet", "-m", "parent")

  const parentGitDir = join(parent, ".git")
  const parentIndex = join(parentGitDir, "index")
  const parentIndexBefore = readFileSync(parentIndex)
  const parentHookMarker = join(parent, "parent-hook-ran")
  const parentHooksPath = join(parentGitDir, "parent-hooks")
  mkdirSync(parentHooksPath)
  const parentHook = join(parentHooksPath, "pre-commit")
  writeFileSync(parentHook, [
    "#!/bin/sh",
    `touch '${parentHookMarker}'`,
    "exit 1",
    "",
  ].join("\n"))
  chmodSync(parentHook, 0o755)
  git(parent, "config", "core.hooksPath", parentHooksPath)

  const previousGitEnv = new Map<string, string | undefined>()
  const poisonedGitEnv = {
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(parentGitDir, "objects"),
    GIT_COMMON_DIR: parentGitDir,
    GIT_DIR: parentGitDir,
    GIT_INDEX_FILE: parentIndex,
    GIT_OBJECT_DIRECTORY: join(parentGitDir, "objects"),
    GIT_PREFIX: "poisoned/",
    GIT_QUARANTINE_PATH: join(parentGitDir, "objects"),
    GIT_WORK_TREE: parent,
  }
  for (const [name, value] of Object.entries(poisonedGitEnv)) {
    previousGitEnv.set(name, process.env[name])
    process.env[name] = value
  }

  return {
    expectUnchanged() {
      expect(readFileSync(parentIndex)).toEqual(parentIndexBefore)
      expect(existsSync(parentHookMarker)).toBe(false)
    },
    restore() {
      for (const [name, value] of previousGitEnv) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(parent, { recursive: true, force: true })
    },
  }
}

function writeReport(root: string, path: string, count: number) {
  const reportPath = join(root, "report.json")
  writeFileSync(reportPath, JSON.stringify({
    [join(root, path)]: {
      path: join(root, path),
      statementMap: { "0": location(1) },
      s: { "0": count },
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    },
  }))
  return reportPath
}

describe("changed patch coverage", () => {
  it("parses added and replaced head lines without counting deletions", () => {
    const changed = parseAddedLines([
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,3 @@",
      "@@ -8,2 +9,0 @@",
      "diff --git a/src/deleted.ts b/src/deleted.ts",
      "--- a/src/deleted.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
    ].join("\n"))

    expect([...changed.get("src/a.ts")!]).toEqual([1, 2, 3])
    expect(changed.has("src/deleted.ts")).toBe(false)
  })

  it("uses statement starts, function body starts, and every branch-arm start", () => {
    const report = {
      "/host/work/repo/src/a.ts": {
        path: "/host/work/repo/src/a.ts",
        statementMap: {
          "0": location(2),
          "1": location(6),
          "2": location(7),
        },
        s: { "0": 3, "1": 0, "2": 2 },
        fnMap: {
          "0": { name: "run", decl: location(1), loc: location(3) },
        },
        f: { "0": 1 },
        branchMap: {
          "0": { type: "cond-expr", locations: [location(4), location(5)] },
          "1": { type: "binary-expr", locations: [location(7)] },
        },
        b: { "0": [0, 2], "1": [0] },
      },
    }
    const changed = new Map([["src/a.ts", new Set([1, 2, 3, 4, 5, 6, 7])]])

    const result = collectChangedPatchCoverage(changed, report, { root: "/repo" })

    expect(result).toMatchObject({
      covered_lines: 4,
      missed_lines: 2,
      total_lines: 6,
      files: [{ path: "src/a.ts", missed_lines: [4, 6] }],
    })
    expect(result.files[0]!.lines.map(({ line }) => line)).not.toContain(1)
    expect(result.files[0]!.lines.find(({ line }) => line === 7)).toMatchObject({ covered: true })
  })

  it("merges counters for the same line across coverage sessions", () => {
    const file = {
      statementMap: { "0": location(8) },
      s: { "0": 0 },
      fnMap: {},
      f: {},
      branchMap: { "0": { type: "binary-expr", locations: [location(8)] } },
      b: { "0": [4] },
    }

    expect(executableLineCounters(file).get(8)).toEqual([
      { kind: "statement", id: "0", count: 0 },
      { kind: "branch", id: "0", arm: 0, branchType: "binary-expr", count: 4 },
    ])
  })

  it("ignores report paths that cannot be mapped to exactly one changed file", () => {
    const changed = new Map([
      ["one/src/a.ts", new Set([1])],
      ["two/src/a.ts", new Set([1])],
    ])
    const report = {
      "/host/src/a.ts": {
        path: "/host/src/a.ts",
        statementMap: { "0": location(1) },
        s: { "0": 1 },
      },
    }

    expect(collectChangedPatchCoverage(changed, report, { root: "/repo" }))
      .toMatchObject({ total_lines: 0, percent: 100, files: [] })
  })

  it("sorts covered changed files by repository path", () => {
    const changed = new Map([
      ["src/z.ts", new Set([1])],
      ["src/a.ts", new Set([1])],
    ])
    const coveredFile = (path: string) => ({
      path,
      statementMap: { "0": location(1) },
      s: { "0": 1 },
      fnMap: {},
      f: {},
      branchMap: {},
      b: {},
    })

    const result = collectChangedPatchCoverage(changed, {
      "/repo/src/z.ts": coveredFile("/repo/src/z.ts"),
      "/repo/src/a.ts": coveredFile("/repo/src/a.ts"),
    }, { root: "/repo" })

    expect(result.files.map((file) => file.path)).toEqual(["src/a.ts", "src/z.ts"])
  })

  it("includes untracked worktree source and writes a successful CLI report", () => {
    const parent = poisonParentGitEnvironment()
    let root: string | undefined
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      root = fixtureRepository()
      expect(git(root, "rev-parse", "HEAD")).toMatch(/^[0-9a-f]{40}$/)
      writeFileSync(join(root, "src/new.mjs"), "export const added = true\n")
      const reportPath = writeReport(root, "src/new.mjs", 1)
      const outputPath = join(root, "result.json")

      const result = runCli([
        "--base", "HEAD",
        "--report", reportPath,
        "--root", root,
        "--head", "WORKTREE",
        "--output", outputPath,
        "--unused-option", "covered",
      ])

      expect(result).toMatchObject({ covered_lines: 1, missed_lines: 0, total_lines: 1 })
      expect(JSON.parse(readFileSync(outputPath, "utf8"))).toMatchObject({ percent: 100 })
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining("1/1 lines"))
      parent.expectUnchanged()
    } finally {
      stdout.mockRestore()
      parent.restore()
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  it("supports an explicit head and reports misses without enforcing a percentage", () => {
    const parent = poisonParentGitEnvironment()
    let root: string | undefined
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      root = fixtureRepository()
      const base = git(root, "rev-parse", "HEAD")
      writeFileSync(join(root, "src/base.mjs"), "export const base = 2\n")
      git(root, "add", "src/base.mjs")
      git(root, "commit", "--quiet", "-m", "head")
      const reportPath = writeReport(root, "src/base.mjs", 0)

      const result = runCli([
        "--base", base,
        "--head", "HEAD",
        "--report", reportPath,
        "--root", root,
      ])
      expect(result).toMatchObject({ covered_lines: 0, missed_lines: 1, total_lines: 1, percent: 0 })
      expect(stdout).toHaveBeenCalledWith(expect.stringContaining("0/1 lines"))
      expect(stdout).toHaveBeenCalledWith("src/base.mjs: 1\n")
      parent.expectUnchanged()
    } finally {
      stdout.mockRestore()
      parent.restore()
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  it("requires the CLI inputs before invoking git", () => {
    expect(() => runCli([])).toThrow("--base and --report")
    expect(() => parseArgs(["--base"])).toThrow("invalid or incomplete CLI option")
    expect(() => parseArgs(["positional", "value"])).toThrow("invalid or incomplete CLI option")
  })

  it("validates --min-pct bounds and evaluates gate pass/fail including empty diffs", () => {
    expect(parseMinPct(undefined)).toBeNull()
    expect(parseMinPct("0")).toBe(0)
    expect(parseMinPct(95)).toBe(95)
    expect(parseMinPct("95")).toBe(95)
    expect(parseMinPct("100")).toBe(100)
    for (const bad of [null, false, {}, "", "   ", "abc", "-1", "100.1", "NaN", "Infinity"]) {
      expect(() => parseMinPct(bad as unknown as string)).toThrow("--min-pct")
    }

    const zeroResult = { covered_lines: 0, missed_lines: 0, total_lines: 0, percent: 100, files: [] }
    expect(evaluatePatchCoverageGate(zeroResult, null)).toEqual({
      passed: true,
      enforced: false,
      min_pct: null,
    })
    expect(evaluatePatchCoverageGate(zeroResult, 95)).toEqual({
      passed: true,
      enforced: true,
      min_pct: 95,
    })
    expect(formatPatchCoverageSummary(zeroResult, { passed: true, enforced: true, min_pct: 95 }))
      .toContain("No executable changed lines")
    expect(formatPatchCoverageSummary(zeroResult, { passed: true, enforced: false, min_pct: null }))
      .toContain("threshold: informational")

    // Exact BigInt scaling avoids IEEE-754 false failures on integer and decimal thresholds
    const exact29 = { covered_lines: 29, missed_lines: 71, total_lines: 100, percent: (29 / 100) * 100, files: [] }
    expect(evaluatePatchCoverageGate(exact29, 29)).toEqual({ passed: true, enforced: true, min_pct: 29 })
    const exact014 = {
      covered_lines: 14,
      missed_lines: 9986,
      total_lines: 10000,
      percent: (14 / 10000) * 100,
      files: [],
    }
    expect(evaluatePatchCoverageGate(exact014, 0.14)).toEqual({ passed: true, enforced: true, min_pct: 0.14 })
    expect(evaluatePatchCoverageGate({ ...exact014, covered_lines: 13 }, 0.14)).toEqual({
      passed: false,
      enforced: true,
      min_pct: 0.14,
    })

    // Sub-0.01% miss must not render misleadingly as "95.00% is below required 95%"
    const near95 = {
      covered_lines: 94999,
      missed_lines: 5001,
      total_lines: 100000,
      percent: (94999 / 100000) * 100,
      files: [],
    }
    const nearGate = evaluatePatchCoverageGate(near95, 95)
    expect(nearGate).toEqual({ passed: false, enforced: true, min_pct: 95 })
    expect(formatPatchCoverageSummary(near95, nearGate)).toContain("94.9990%")
  })

  it("enforces --min-pct 95 fail-closed on uncovered lines, passes at >=95% and 0 lines, and writes summary", () => {
    const parent = poisonParentGitEnvironment()
    let root: string | undefined
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
    try {
      root = fixtureRepository()
      const base = git(root, "rev-parse", "HEAD")
      const lines = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i}`).join("\n") + "\n"
      writeFileSync(join(root, "src/base.mjs"), lines)
      git(root, "add", "src/base.mjs")
      git(root, "commit", "--quiet", "-m", "add twenty lines")

      const makeMultiLineReport = (coveredCount: number) => {
        const statementMap: Record<string, ReturnType<typeof location>> = {}
        const s: Record<string, number> = {}
        for (let i = 0; i < 20; i += 1) {
          statementMap[String(i)] = location(i + 1)
          s[String(i)] = i < coveredCount ? 1 : 0
        }
        const reportPath = join(root!, `report-${coveredCount}.json`)
        writeFileSync(reportPath, JSON.stringify({
          [join(root!, "src/base.mjs")]: {
            path: join(root!, "src/base.mjs"),
            statementMap,
            s,
            fnMap: {},
            f: {},
            branchMap: {},
            b: {},
          },
        }))
        return reportPath
      }

      const passSummary = join(root, "summary-pass.md")
      const passOutput = join(root, "out-pass.json")
      const passReport = makeMultiLineReport(19)
      const passResult = runCli([
        "--base", base,
        "--head", "HEAD",
        "--report", passReport,
        "--root", root,
        "--min-pct", "95",
        "--output", passOutput,
        "--summary", passSummary,
      ])
      expect(passResult).toMatchObject({ covered_lines: 19, total_lines: 20, percent: 95, min_pct: 95, passed: true })
      expect(readFileSync(passSummary, "utf8")).toContain("PASS (19/20 lines, 95.00%, threshold: >= 95%)")
      expect(readFileSync(passSummary, "utf8")).toContain("src/base.mjs")

      const failSummary = join(root, "summary-fail.md")
      const failReport = makeMultiLineReport(18)
      expect(() => runCli([
        "--base", base,
        "--head", "HEAD",
        "--report", failReport,
        "--root", root,
        "--min-pct", "95",
        "--summary", failSummary,
      ])).toThrow("90.00% (18/20 lines) is below required 95%")
      expect(readFileSync(failSummary, "utf8")).toContain("FAIL (18/20 lines, 90.00%, threshold: >= 95%)")

      const zeroDiffResult = runCli([
        "--base", "HEAD",
        "--head", "HEAD",
        "--report", failReport,
        "--root", root,
        "--min-pct", "95",
      ])
      expect(zeroDiffResult).toMatchObject({ total_lines: 0, percent: 100, passed: true })

      expect(() => runCli([
        "--base", base,
        "--head", "HEAD",
        "--report", join(root, "missing-report.json"),
        "--root", root,
        "--min-pct", "95",
      ])).toThrow()
      parent.expectUnchanged()
    } finally {
      stdout.mockRestore()
      parent.restore()
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  it("uses three-dot base...head diff so diverged base commits do not pollute PR patch lines", () => {
    const parent = poisonParentGitEnvironment()
    let root: string | undefined
    try {
      root = fixtureRepository()
      git(root, "checkout", "--quiet", "-b", "feature")
      writeFileSync(join(root, "src/feature.mjs"), "export const feat = 1\n")
      git(root, "add", "src/feature.mjs")
      git(root, "commit", "--quiet", "-m", "feature commit")
      const featureHead = git(root, "rev-parse", "HEAD")

      git(root, "checkout", "--quiet", "-")
      writeFileSync(join(root, "src/main-only.mjs"), "export const onMain = 1\n")
      git(root, "add", "src/main-only.mjs")
      git(root, "commit", "--quiet", "-m", "main advanced")
      const mainBase = git(root, "rev-parse", "HEAD")

      const diff = readDiff(root, mainBase, featureHead)
      const added = parseAddedLines(diff)
      expect([...added.keys()]).toEqual(["src/feature.mjs"])
      parent.expectUnchanged()
    } finally {
      parent.restore()
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  it("handles >1 MiB diffs without ENOBUFS and disables color, ext-diff, and quotepath", () => {
    const parent = poisonParentGitEnvironment()
    let root: string | undefined
    try {
      root = fixtureRepository()
      git(root, "config", "color.diff", "always")
      git(root, "config", "diff.external", "false")
      const base = git(root, "rev-parse", "HEAD")
      const bigBody = Array.from(
        { length: 24_000 },
        (_, i) => `export const line_${i} = "${"x".repeat(40)}"`,
      ).join("\n")
      const unicodeFile = "src/caf\u00e9-file.mjs"
      writeFileSync(join(root, "src/large.mjs"), `${bigBody}\n`)
      writeFileSync(join(root, unicodeFile), "export const ok = 1\n")
      git(root, "add", "src/large.mjs", unicodeFile)
      git(root, "commit", "--quiet", "-m", "large diff with unicode path")

      const diff = readDiff(root, base, "HEAD")
      expect(Buffer.byteLength(diff, "utf8")).toBeGreaterThan(1024 * 1024)
      expect(diff).not.toContain("\u001b[")
      const added = parseAddedLines(diff)
      expect(added.get("src/large.mjs")?.size).toBe(24_000)
      expect([...(added.get(unicodeFile) ?? [])]).toEqual([1])
      parent.expectUnchanged()
    } finally {
      parent.restore()
      if (root) rmSync(root, { recursive: true, force: true })
    }
  })

  it("invokes runCli via runIfMain only when argvPath matches module URL", () => {
    const fakeUrl = pathToFileURL("/tmp/report-changed-patch-coverage-main.mjs").href
    expect(() => runIfMain(fakeUrl, "/tmp/other.mjs", [])).not.toThrow()
    expect(() => runIfMain(fakeUrl, fileURLToPath(fakeUrl), [])).toThrow("--base and --report")
  })

  it("emits LCOV and flags uncovered lines for src/desktop/scripts/*.mjs end to end", () => {
    const repoRoot = resolve(import.meta.dirname, "../../..")
    const serverScript = "src/desktop/scripts/smoke-cache-reset-server.mjs"
    const probesScript = "src/desktop/scripts/smoke-cache-reset-probes.mjs"
    const cliScript = "src/desktop/scripts/smoke-cache-reset.mjs"
    const emptyNative = { inventory: [], affected: [] }
    const plan = buildExecutionPlan([{ status: "M", path: serverScript }], { nativeTasks: emptyNative })
    const cliPlan = buildExecutionPlan([{ status: "M", path: cliScript }], { nativeTasks: emptyNative })
    expect(plan.coverage.include_roots).toEqual(["src/desktop/scripts/**/*.mjs"])
    expect(plan.coverage.required_changed_files).toEqual([serverScript])
    expect(plan.suites.ci_contracts).toContain("scripts/ci/contracts/workflow-contract.test.ts")
    expect(cliPlan.coverage.required_changed_files).toEqual([cliScript])

    const scratch = mkdtempSync(join(tmpdir(), "desktop-scripts-cov-"))
    const planPath = join(scratch, "plan.json")
    const childEnv = { ...process.env }
    for (const key of ["TEST", "VITEST", "NODE_ENV"]) delete childEnv[key]
    const runner = [
      'import { readFileSync } from "node:fs"',
      'import { createVitest } from "vitest/node"',
      'import { buildUnitVitestOptions, unitProjects } from "./scripts/ci/runners/run-unit-tests.mjs"',
      "const [reportsDir, planFile] = process.argv.slice(1)",
      'const plan = JSON.parse(readFileSync(planFile, "utf8"))',
      "const opts = buildUnitVitestOptions(plan, unitProjects(plan), {",
      "  ci: true, coverage: true, fsModuleCache: false, blobFile: null, coverageDir: reportsDir,",
      "})",
      "const ctx = await createVitest({",
      "  ...opts,",
      "  testNamePattern: /smoke-cache-reset probe scripts|Windows EBWebView teardown/,",
      '  coverage: { ...opts.coverage, reporter: ["json", "lcov"] },',
      "})",
      "try {",
      "  await ctx.standalone()",
      '  const specs = await ctx.globTestSpecifications(["scripts/ci/contracts/workflow-contract.test.ts"])',
      '  if (specs.length !== 1) throw new Error("expected workflow-contract spec")',
      "  const res = await ctx.runTestSpecifications(specs, true)",
      '  if (res.unhandledErrors.length > 0 || res.testModules.some((m) => !m.ok())) throw new Error("vitest failed")',
      "} finally {",
      "  await ctx.close()",
      "}",
    ].join("\n")

    try {
      writeFileSync(planPath, JSON.stringify(plan))
      execFileSync(
        process.execPath,
        ["--input-type=module", "-e", runner, scratch, planPath],
        { cwd: repoRoot, env: childEnv, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
      )

      const lcov = readFileSync(join(scratch, "lcov.info"), "utf8")
      const records = lcov.split("end_of_record")
      const serverRecord = records.find((block) => block.includes(`SF:${serverScript}`)) ?? ""
      const probesRecord = records.find((block) => block.includes(`SF:${probesScript}`)) ?? ""
      expect(serverRecord).toContain(`SF:${serverScript}`)
      expect(probesRecord).toContain(`SF:${probesScript}`)
      expect(serverRecord).toMatch(/^DA:\d+,[1-9]\d*$/m)
      expect(probesRecord).toMatch(/^DA:\d+,[1-9]\d*$/m)

      const rawReport = JSON.parse(readFileSync(join(scratch, "coverage-final.json"), "utf8"))
      const report = sanitizeV8CoverageReport(rawReport)
      expect(verifyCoveragePlan(plan, report, { root: repoRoot }).required_changed_files)
        .toEqual([serverScript])
      expect(verifyCoveragePlan(cliPlan, report, { root: repoRoot }).required_changed_files)
        .toEqual([cliScript])
      expect(() => verifyCoveragePlan(plan, {}, { root: repoRoot }))
        .toThrow(`required changed coverage file is missing from merged report: ${serverScript}`)

      const serverKey = Object.keys(report).find((k) => k.replaceAll("\\", "/").endsWith(`/${serverScript}`))
      const cliKey = Object.keys(report).find((k) => k.replaceAll("\\", "/").endsWith(`/${cliScript}`))
      expect(serverKey).toBeDefined()
      expect(cliKey).toBeDefined()

      const serverLines = [...executableLineCounters(report[serverKey!]).entries()]
      const coveredLine = serverLines.find(([, entries]) => entries.some((e) => e.count > 0))?.[0]
      expect(coveredLine).toBeDefined()
      const hitResult = collectChangedPatchCoverage(
        new Map([[serverScript, new Set([coveredLine!])]]),
        report,
        { root: repoRoot },
      )
      expect(hitResult).toMatchObject({ covered_lines: 1, missed_lines: 0, total_lines: 1, percent: 100 })

      const cliLines = [...executableLineCounters(report[cliKey!]).entries()]
      const unhitCliLine = cliLines.find(([, entries]) => entries.every((e) => e.count === 0))?.[0]
      expect(unhitCliLine).toBeDefined()
      const missedCli = collectChangedPatchCoverage(
        new Map([[cliScript, new Set([unhitCliLine!])]]),
        report,
        { root: repoRoot },
      )
      expect(missedCli).toMatchObject({
        covered_lines: 0,
        missed_lines: 1,
        total_lines: 1,
        percent: 0,
        files: [{ path: cliScript, missed_lines: [unhitCliLine!] }],
      })
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})
