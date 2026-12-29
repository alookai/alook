import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"

export interface BrandFontSourceFile {
  file: string
  content: string
}

export interface BrandFontViolation {
  file: string
  line: number
  snippet: string
}

export const BRAND_FONT_SCAN_ROOTS = [
  "src/web/src",
  "src/web/blog/src",
  "src/web/app-store-capture",
  "src/web/readme-capture",
  "src/shared/src",
  "src/api/src",
  "src/storybook",
] as const

export const BRAND_FONT_CAVEAT_ALLOWLIST = new Set([
  "src/web/src/app/fonts.ts",
  "src/web/src/app/globals.css",
  "src/web/src/app/tailwind-theme.css",
  "src/web/src/lib/community/media/share-image-session.ts",
])

const SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "out",
  "storybook-static",
  ".audit-report",
])

const SCANNED_EXT_RE = /\.(?:css|ts|tsx)$/
const TEST_OR_DECL_RE = /(?:\.(?:test|spec)\.[a-z]+|\.d\.ts)$/
const RAW_CAVEAT_TOKEN_RE = /--font-caveat\b/g

function toPosix(filePath: string): string {
  return filePath.replaceAll("\\", "/")
}

export function stripSourceComments(source: string, isCss: boolean): string {
  let out = ""
  let i = 0
  const len = source.length

  while (i < len) {
    const ch = source[i]!
    const next = source[i + 1]

    if (ch === '"' || ch === "'" || (!isCss && ch === "`")) {
      const quote = ch
      out += ch
      i += 1
      while (i < len) {
        const cur = source[i]!
        out += cur
        i += 1
        if (cur === "\\" && i < len) {
          out += source[i]!
          i += 1
        } else if (cur === quote) {
          break
        }
      }
      continue
    }

    if (ch === "/" && next === "*") {
      i += 2
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2
          break
        }
        out += source[i] === "\n" ? "\n" : " "
        i += 1
      }
      continue
    }

    if (!isCss && ch === "/" && next === "/") {
      i += 2
      while (i < len && source[i] !== "\n") {
        i += 1
      }
      continue
    }

    out += ch
    i += 1
  }

  return out
}

export function collectBrandFontSourceFiles(
  repoRoot: string,
  scanRoots: readonly string[] = BRAND_FONT_SCAN_ROOTS,
): BrandFontSourceFile[] {
  const results: BrandFontSourceFile[] = []

  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
        continue
      }
      if (!entry.isFile()) continue
      if (!SCANNED_EXT_RE.test(entry.name) || TEST_OR_DECL_RE.test(entry.name)) continue
      results.push({
        file: toPosix(relative(repoRoot, full)),
        content: readFileSync(full, "utf8"),
      })
    }
  }

  for (const root of scanRoots) {
    walk(resolve(repoRoot, root))
  }

  return results.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

export function findRawFontCaveatViolations(
  files: readonly BrandFontSourceFile[],
  allowlist: ReadonlySet<string> = BRAND_FONT_CAVEAT_ALLOWLIST,
): BrandFontViolation[] {
  const violations: BrandFontViolation[] = []

  for (const { file, content } of files) {
    const normalized = toPosix(file)
    if (allowlist.has(normalized)) continue
    if (!content.includes("--font-caveat")) continue

    const stripped = stripSourceComments(content, normalized.endsWith(".css"))
    const lines = stripped.split("\n")
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx]!
      RAW_CAVEAT_TOKEN_RE.lastIndex = 0
      if (!RAW_CAVEAT_TOKEN_RE.test(lineText)) continue
      violations.push({
        file: normalized,
        line: idx + 1,
        snippet: lineText.trim().slice(0, 120),
      })
    }
  }

  return violations
}

export function formatBrandFontViolationReport(violations: readonly BrandFontViolation[]): string {
  return [
    "Found raw --font-caveat usage outside canonical brand-font definitions.",
    "Use var(--font-brand) or Tailwind font-brand so CJK falls back to Ma Shan Zheng:",
    ...violations.map((v) => `  - ${v.file}:${v.line}: ${v.snippet}`),
  ].join("\n")
}
