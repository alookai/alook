import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  countSourceLines,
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

  it("rejects new >1,000-line production files (including .jsx and src/desktop) and growth above ratchet caps while ignoring tests and declarations", () => {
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
        "src/web/src/components/big.jsx": 1003,
        "src/web/src/test/fixture-helper.ts": 1400,
        "src/web/src/legacy.ts": 1201,
        "src/web/src/ok.ts": 1000,
      },
    })
    expect(report.violations).toEqual([
      'Production file "src/daemon/src/new-monster.ts" has 1001 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/desktop/scripts/big.mjs" has 1002 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Production file "src/web/src/components/big.jsx" has 1003 lines (limit 1000). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.',
      'Ratcheted file "src/web/src/legacy.ts" grew beyond its cap: actual=1201, allowed=1200. Reduce or split it instead of raising the cap.',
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

  it("rejects unsorted ratchet keys and invalid caps <= maxLines", () => {
    const fixtureRatchet: FileLineLimitRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxLines: 1000,
      maxLinesByFile: {
        "src/web/src/z.ts": 1100,
        "src/web/src/a.ts": 900,
      },
    }
    const report = validateFileLineLimits(root, fixtureRatchet, {
      lineCountsOverride: {
        "src/web/src/a.ts": 900,
        "src/web/src/z.ts": 1100,
      },
    })
    expect(report.violations).toEqual([
      "file-line-limit-ratchet.json keys must remain sorted lexicographically.",
      'Invalid ratchet cap for "src/web/src/a.ts": expected integer > 1000, received 900.',
    ])
  })
})
