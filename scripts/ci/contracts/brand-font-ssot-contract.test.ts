import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  BRAND_FONT_CAVEAT_ALLOWLIST,
  BRAND_FONT_SCAN_ROOTS,
  collectBrandFontSourceFiles,
  findRawFontCaveatViolations,
  formatBrandFontViolationReport,
  stripSourceComments,
} from "./brand-font-ssot-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("Brand font (--font-brand) SSOT contract", () => {
  it("catches raw --font-caveat in css, module.css, ts, and tsx while allowing comments and --font-brand", () => {
    const violations = findRawFontCaveatViolations([
      {
        file: "src/web/src/components/sample.css",
        content: [
          "/* var(--font-caveat) in comment is ignored */",
          ".bad { font-family: var(--font-caveat), cursive; }",
          ".good { font-family: var(--font-brand); }",
        ].join("\n"),
      },
      {
        file: "src/web/src/components/sample.module.css",
        content: ".title { font-family: var(--font-caveat), cursive; }",
      },
      {
        file: "src/web/blog/src/components/demo.tsx",
        content: [
          "// var(--font-caveat) in comment is ignored",
          'export const Demo = () => <span className="font-(family-name:--font-caveat)">Alook</span>',
          'export const Url = "https://alook.ai/fonts/caveat-latin.woff2"',
        ].join("\n"),
      },
      {
        file: "src/shared/src/community/sample.ts",
        content: 'export const CSS = "font-family:var(--font-caveat,cursive)"',
      },
      {
        file: "src/web/src/app/fonts.ts",
        content: 'export const caveat = { variable: "--font-caveat" }',
      },
    ])

    expect(violations).toEqual([
      {
        file: "src/web/src/components/sample.css",
        line: 2,
        snippet: ".bad { font-family: var(--font-caveat), cursive; }",
      },
      {
        file: "src/web/src/components/sample.module.css",
        line: 1,
        snippet: ".title { font-family: var(--font-caveat), cursive; }",
      },
      {
        file: "src/web/blog/src/components/demo.tsx",
        line: 2,
        snippet: 'export const Demo = () => <span className="font-(family-name:--font-caveat)">Alook</span>',
      },
      {
        file: "src/shared/src/community/sample.ts",
        line: 1,
        snippet: 'export const CSS = "font-family:var(--font-caveat,cursive)"',
      },
    ])
    expect(formatBrandFontViolationReport(violations)).toContain("Use var(--font-brand) or Tailwind font-brand")
    expect(
      stripSourceComments('const s = "a // b" // tail\n/* multi\nline */const x = 1', false)
        .split("\n")
        .map((line) => line.trim()),
    ).toEqual(['const s = "a // b"', "", "const x = 1"])
  })

  it("enforces canonical --font-brand SSOT definitions and zero raw --font-caveat outside the 4-file allowlist", () => {
    expect([...BRAND_FONT_CAVEAT_ALLOWLIST]).toEqual([
      "src/web/src/app/fonts.ts",
      "src/web/src/app/globals.css",
      "src/web/src/app/tailwind-theme.css",
      "src/web/src/lib/community/media/share-image-session.ts",
    ])

    for (const rel of BRAND_FONT_CAVEAT_ALLOWLIST) {
      const full = resolve(REPO_ROOT, rel)
      expect(existsSync(full), `Allowlisted file missing: ${rel}`).toBe(true)
      expect(readFileSync(full, "utf8"), `Stale allowlist entry without --font-caveat: ${rel}`).toContain(
        "--font-caveat",
      )
    }

    for (const cssRel of ["src/web/src/app/globals.css", "src/web/src/app/tailwind-theme.css"]) {
      const css = readFileSync(resolve(REPO_ROOT, cssRel), "utf8")
      expect(css, `${cssRel} must define --font-brand with var(--font-caveat) and Zhi Mang Xing`).toMatch(
        /--font-brand:\s*var\(--font-caveat\),\s*"Zhi Mang Xing",\s*cursive;/,
      )
    }

    const files = collectBrandFontSourceFiles(REPO_ROOT, BRAND_FONT_SCAN_ROOTS)
    expect(files.length).toBeGreaterThan(100)

    const violations = findRawFontCaveatViolations(files)
    expect(violations, formatBrandFontViolationReport(violations)).toEqual([])
  })
})
