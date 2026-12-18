import { readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { collectCheckerFiles, discoverSelfTests } from "../../db-query-check/lib.mjs"
import { alookConfig } from "../../db-query-check/config.mjs"
import { collectBoundarySourceFiles, createPackageBoundaryInspector } from "./package-boundary-ast-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const LIB_ROOT = resolve(ROOT, "src/db-query-check")

const { inspectSourceTextAst, inspectFileAst } = createPackageBoundaryInspector({
  rootDir: ROOT,
  libRoot: LIB_ROOT,
  libRelLabel: "src/db-query-check/",
  allowedExternalPatterns: [
    /^node:/,
    /^better-sqlite3$/,
    /^drizzle-orm(?:\/.*)?$/,
    /^typescript$/,
    /^vitest(?:\/.*)?$/,
    /^better-auth(?:\/.*)?$/,
    /^@better-auth\/.+$/,
    /^kysely(?:\/.*)?$/,
  ],
  forbiddenLiterals: [
    "src/shared",
    "src/web",
    "src/api",
    "src/ws-do",
    "src/email-worker",
    "src/queue-worker",
    "src/daemon",
    "src/app",
    "scripts/db-query-check",
    "changed-scopes",
    "workspace-packages",
    "@alook/",
    "alook.",
    "alook-",
    "ALOOK_",
    "community_",
  ],
})

describe("db-query-check library boundary contract", () => {
  it("keeps all files under src/db-query-check/** 100% free of escaping imports and Alook-specific literals", () => {
    const files = collectBoundarySourceFiles(LIB_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(21)
    expect(files.some((file) => relative(LIB_ROOT, file) === "eslint.config.mjs")).toBe(true)
    const violations = files.flatMap((file) => inspectFileAst(file))
    expect(violations).toEqual([])
  })

  it("rejects RegExp literal leaks and file:// URL escapes in AST inspection", () => {
    const syntheticFile = resolve(LIB_ROOT, "src/synthetic-probe.mjs")
    const regexViolations = inspectSourceTextAst(
      syntheticFile,
      `export const badTable = /community_message/i; export const badPath = /^src\\/web\\//;`,
    )
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "community_"'))).toBe(true)
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "src/web"'))).toBe(true)

    const urlViolations = inspectSourceTextAst(
      syntheticFile,
      `export const u1 = new URL('file:///etc/passwd', import.meta.url); export const u2 = new URL('file:///etc/hosts'); export const u3 = new URL('../../other.mjs', import.meta.url); export const u4 = new URL('file://remote-host/share/secret.mjs');`,
    )
    expect(urlViolations).toHaveLength(4)
    expect(urlViolations.every((v) => v.includes("escapes src/db-query-check/"))).toBe(true)
  })

  it("recursively discovers nested checker files and all core + Alook self-tests", () => {
    const checkerFiles = collectCheckerFiles(ROOT, alookConfig.cache)
    expect(checkerFiles).toContain("src/db-query-check/package.json")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/analyze.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/seek-risks.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/planner-traps.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/harness/cache.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/harness/runner.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/config.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/lib.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/correlated-exists-ratchet.json")
    expect(checkerFiles).toContain("scripts/db-query-check/budgets/hot-path-budgets.ts")
    expect(checkerFiles).toContain("scripts/db-query-check/budgets/attention-passive-scaling.ts")
    expect(checkerFiles).toContain("scripts/db-query-check/regressions/historical-plans.test.mjs")

    const expectedCoreTests = readdirSync(resolve(ROOT, "src/db-query-check/test"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "src/db-query-check/test", name))
    const expectedAlookRegressions = readdirSync(resolve(ROOT, "scripts/db-query-check/regressions"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "scripts/db-query-check/regressions", name))
    const discovered = discoverSelfTests(ROOT, alookConfig.selfTestDirs)

    expect(expectedCoreTests.length).toBeGreaterThanOrEqual(8)
    expect(expectedAlookRegressions.length).toBeGreaterThanOrEqual(3)
    expect(discovered).toEqual([...expectedCoreTests, ...expectedAlookRegressions].sort())
  })
})
