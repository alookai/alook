import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countSourceLines,
  isGuardedProductionSourceFile,
  MAX_PRODUCTION_FILE_LINES,
  type FileLineLimitRatchet,
  validateFileLineLimits,
} from "./file-line-limit-contract"

const root = resolve(import.meta.dirname, "../../..")
const ratchet = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../fixtures/file-line-limit-ratchet.json"), "utf8"),
) as FileLineLimitRatchet

describe("production file line-limit ratchet contract", () => {
  it("enforces the 1,000-line production file cap and monotonic ratchet across all guarded roots", { timeout: 60_000 }, () => {
    expect(ratchet.maxLines).toBe(MAX_PRODUCTION_FILE_LINES)
    expect(Object.keys(ratchet.maxLinesByFile).filter((file) => file.startsWith("src/daemon/"))).toEqual([])
    const report = validateFileLineLimits(root, ratchet)
    expect(report.scannedFileCount).toBeGreaterThan(2000)
    expect(report.violations).toEqual([])
    expect(Object.keys(report.overLimitFiles).sort()).toEqual(Object.keys(ratchet.maxLinesByFile).sort())
  })

  it("counts LF, CRLF, CR-only, and no-trailing-newline source lines accurately", () => {
    expect(countSourceLines("")).toBe(0)
    expect(countSourceLines("\n")).toBe(0)
    expect(countSourceLines("a\nb\nc\n")).toBe(3)
    expect(countSourceLines("a\r\nb\r\nc")).toBe(3)
    expect(countSourceLines("a\rb\rc\r")).toBe(3)
  })

  it("guards live /test/ API routes, multi-dot non-test files, and non-Rust gen/target paths while skipping real test roots and generated assets", () => {
    expect(
      isGuardedProductionSourceFile("src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts"),
    ).toBe(true)
    expect(isGuardedProductionSourceFile("src/web/src/lib/webhook.test.server.ts")).toBe(true)
    expect(isGuardedProductionSourceFile("src/daemon/src/gen/helper.ts")).toBe(true)
    expect(isGuardedProductionSourceFile("src/daemon/src/target/helper.ts")).toBe(true)

    expect(isGuardedProductionSourceFile("src/web/src/test/helper.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/shared/test/helper.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/daemon/src/foo.test.ts")).toBe(false)
    expect(isGuardedProductionSourceFile("src/desktop/src-tauri/gen/android/app.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/web/public/sw.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/web/public/community-shell/chunk.js")).toBe(false)
    expect(isGuardedProductionSourceFile("src/daemon/bundled/index.js")).toBe(false)
  })

  it("rejects new >1,000-line production files (including .jsx, src/desktop, and /test/ routes) and growth above ratchet caps", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1000,
      maxLinesByFile: {
        "src/web/src/legacy.ts": 1200,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/daemon/src/new-monster.ts": 1001,
        "src/daemon/src/new-monster.test.ts": 2500,
        "src/daemon/src/types.d.ts": 1500,
        "src/desktop/scripts/big.mjs": 1002,
        "src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts": 1004,
        "src/web/src/components/big.jsx": 1003,
        "src/web/src/lib/webhook.test.server.ts": 1005,
        "src/web/src/test/fixture-helper.ts": 1400,
        "src/web/src/legacy.ts": 1201,
        "src/web/src/ok.ts": 1000,
      },
    })
    expect(report.violations).toEqual([
      'Production file "src/daemon/src/new-monster.ts" has 1001 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/desktop/scripts/big.mjs" has 1002 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/web/src/app/api/community/bots/[id]/webhooks/[webhookId]/test/route.ts" has 1004 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/web/src/components/big.jsx" has 1003 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Ratcheted file "src/web/src/legacy.ts" grew beyond its cap: actual=1201, allowed=1200. Reduce or split it instead of raising the cap.',
      'Production file "src/web/src/lib/webhook.test.server.ts" has 1005 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
    ])
  })

  it("requires removing stale entries and tightening caps when ratcheted files shrink", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1000,
      maxLinesByFile: {
        "src/web/src/cleaned.ts": 1150,
        "src/web/src/missing.ts": 1300,
        "src/web/src/shrunk.ts": 1400,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/web/src/cleaned.ts": 850,
        "src/web/src/shrunk.ts": 1250,
      },
    })
    expect(report.violations).toEqual([
      'Stale ratchet entry "src/web/src/cleaned.ts": file is now 850 lines (<= 1000); remove it from file-line-limit-ratchet.json.',
      'Stale ratchet entry "src/web/src/missing.ts": file does not exist in guarded production roots.',
      'Ratchet cap for "src/web/src/shrunk.ts" can be tightened: actual=1250, allowed=1400; lower its cap in file-line-limit-ratchet.json.',
    ])
  })

  it("rejects unsorted ratchet keys, tampered maxLines, and boundary cap === maxLines", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1200,
      maxLinesByFile: {
        "src/web/src/z.ts": 1300,
        "src/web/src/a.ts": 1200,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/web/src/a.ts": 1200,
        "src/web/src/z.ts": 1300,
      },
    })
    expect(report.violations).toEqual([
      "Invalid ratchet maxLines: expected 1000, received 1200.",
      "file-line-limit-ratchet.json keys must remain sorted lexicographically.",
      'Invalid ratchet cap for "src/web/src/a.ts": expected integer > 1200, received 1200.',
    ])
  })

  it("traverses real disk trees honoring LF/CRLF/CR, SKIPPED_DIRS, and symlinked source files", () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), "file-line-limit-contract-"))
    try {
      const daemonDir = resolve(fixtureRoot, "src/daemon/src")
      const distDir = resolve(fixtureRoot, "src/daemon/dist")
      const routeDir = resolve(fixtureRoot, "src/web/src/app/api/webhooks/test")
      const externalDir = resolve(fixtureRoot, "external")
      mkdirSync(daemonDir, { recursive: true })
      mkdirSync(distDir, { recursive: true })
      mkdirSync(routeDir, { recursive: true })
      mkdirSync(externalDir, { recursive: true })

      const lines1001Crlf = Array.from({ length: 1001 }, () => "const x = 1").join("\r\n") + "\r\n"
      const lines1002Cr = Array.from({ length: 1002 }, () => "const y = 2").join("\r")
      const lines1003Lf = Array.from({ length: 1003 }, () => "export const z = 3").join("\n") + "\n"

      writeFileSync(resolve(daemonDir, "over-crlf.ts"), lines1001Crlf)
      writeFileSync(resolve(distDir, "ignored-dist.ts"), lines1003Lf)
      writeFileSync(resolve(routeDir, "route.ts"), lines1002Cr)
      writeFileSync(resolve(externalDir, "target.ts"), lines1003Lf)
      symlinkSync(resolve(externalDir, "target.ts"), resolve(daemonDir, "linked.ts"))

      const report = validateFileLineLimits(fixtureRoot, {
        schemaVersion: 1,
        policy: "test",
        maxLines: 1000,
        maxLinesByFile: {},
      })
      expect(report.scannedFileCount).toBe(3)
      expect(report.overLimitFiles).toEqual({
        "src/daemon/src/linked.ts": 1003,
        "src/daemon/src/over-crlf.ts": 1001,
        "src/web/src/app/api/webhooks/test/route.ts": 1002,
      })
      expect(report.violations).toHaveLength(3)
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})
