import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  scanTestTamperPatternsInSource,
  validateTestTamperPatterns,
} from "./test-tamper-pattern-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("test static token-tamper suffix contract", () => {
  it("passes across all test files in the live repository with zero violations", () => {
    const report = validateTestTamperPatterns(REPO_ROOT)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.violations).toEqual([])
  })

  it("rejects static suffix overwrites on .slice(0, -N) in template literals and + concatenation", () => {
    const badSource = [
      "const a = `${tok.slice(0, -2)}AA`",
      'const b = tok.slice(0, -1) + "X"',
      "const c = `${cookie.slice(0, -4)}AAAA`",
      "const d = `${obj.ticket!.slice(0, -1)}Z`",
    ].join("\n")

    const violations = scanTestTamperPatternsInSource("src/api/src/sample.test.ts", badSource)
    expect(violations).toHaveLength(4)
    expect(violations[0]).toContain('"AA"')
    expect(violations[1]).toContain('"X"')
    expect(violations[2]).toContain('"AAAA"')
    expect(violations[3]).toContain('"Z"')
  })

  it("allows deterministic conditional flips, Buffer.from() fixtures, and non-numeric slice offsets", () => {
    const goodSource = [
      'const a = `${tok.slice(0, -2)}${tok.endsWith("AA") ? "BB" : "AA"}`',
      'const b = `${cookie.slice(0, -4)}${cookie.endsWith("AAAA") ? "BBBB" : "AAAA"}`',
      'const flipped = roTicket!.at(-2) === "A" ? "B" : "A"',
      "const c = `${roTicket!.slice(0, -2)}${flipped}${roTicket!.at(-1)}`",
      'const d = ticket!.slice(0, -1) + (ticket!.endsWith("X") ? "Y" : "X")',
      'const e = `Basic ${Buffer.from("abc:def").toString("base64").slice(0, -3)}B==`',
      'const f = `${attrName.slice(0, -"ClassName".length)}Style`',
      'const g = "abcdef".slice(0, -2) + "AA"',
    ].join("\n")

    expect(scanTestTamperPatternsInSource("src/api/src/good.test.ts", goodSource)).toEqual([])
  })
})
