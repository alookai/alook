import { readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { discoverSelfTests } from "../../ui-perf-check/lib.mjs"
import { alookConfig } from "../../ui-perf-check/config.mjs"
import { collectBoundarySourceFiles, createPackageBoundaryInspector } from "./package-boundary-ast-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const LIB_ROOT = resolve(ROOT, "src/ui-perf-check")

const { inspectSourceTextAst, inspectFileAst } = createPackageBoundaryInspector({
  rootDir: ROOT,
  libRoot: LIB_ROOT,
  libRelLabel: "src/ui-perf-check/",
  allowedExternalPatterns: [
    /^node:/,
    /^typescript$/,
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
    "scripts/ui-perf-check",
    "changed-scopes",
    "workspace-packages",
    "@alook/",
    "alook.",
    "alook-",
    "ALOOK_",
    "data-alook",
    "data-community-",
    "community-route",
    "CommunityModuleRoute",
    "ThemeColorSync",
    "/api/community",
    "/api/work",
    "Alook Docs",
    "UserBar",
    "tiptap",
    "micromark",
    "work_threads",
  ],
})

describe("ui-perf-check library boundary contract", () => {
  it("keeps all files under src/ui-perf-check/** 100% free of escaping imports, Playwright deps, and Alook-specific literals", () => {
    const files = collectBoundarySourceFiles(LIB_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(18)
    expect(files.some((file) => relative(LIB_ROOT, file) === "eslint.config.mjs")).toBe(true)
    const violations = files.flatMap((file) => inspectFileAst(file))
    expect(violations).toEqual([])
  })

  it("rejects RegExp literal leaks, disallowed Playwright imports, and file:// URL escapes in AST inspection", () => {
    const syntheticFile = resolve(LIB_ROOT, "src/synthetic-probe.mjs")
    const regexViolations = inspectSourceTextAst(
      syntheticFile,
      `import { chromium } from '@playwright/test'; export const badAttr = /data-community-shell/i; export const badPath = /^src\\/web\\//; export const badRoute = /\\/api\\/community\\//;`,
    )
    expect(regexViolations.some((v) => v.includes('disallowed external import "@playwright/test"'))).toBe(true)
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "data-community-"'))).toBe(true)
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "src/web"'))).toBe(true)
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "/api/community"'))).toBe(true)

    const urlViolations = inspectSourceTextAst(
      syntheticFile,
      `export const u1 = new URL('file:///etc/passwd', import.meta.url); export const u2 = new URL('file:///etc/hosts'); export const u3 = new URL('../../other.mjs', import.meta.url); export const u4 = new URL('file://remote-host/share/secret.mjs');`,
    )
    expect(urlViolations).toHaveLength(4)
    expect(urlViolations.every((v) => v.includes("escapes src/ui-perf-check/"))).toBe(true)
  })

  it("recursively discovers all core library tests and Alook regression self-tests", () => {
    const expectedCoreTests = readdirSync(resolve(ROOT, "src/ui-perf-check/test"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "src/ui-perf-check/test", name))
    const expectedAlookRegressions = readdirSync(resolve(ROOT, "scripts/ui-perf-check/regressions"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "scripts/ui-perf-check/regressions", name))
    const discovered = discoverSelfTests(ROOT, alookConfig.selfTestDirs)

    expect(expectedCoreTests.length).toBeGreaterThanOrEqual(7)
    expect(expectedAlookRegressions.length).toBeGreaterThanOrEqual(2)
    expect(discovered).toEqual([...expectedCoreTests, ...expectedAlookRegressions].sort())
  })
})
