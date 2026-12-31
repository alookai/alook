import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs"
import { dirname, join, relative, sep } from "node:path"

const NEXT_STATIC_REF_RE = /\/_next\/static\/[A-Za-z0-9_./~%-]+/g

const INCLUDED_LOCALIZED_SHELL_HTML = new Set([
  "c.html",
  "c/invite-shell.html",
])

const EXCLUDED_LOCALIZED_TOP_LEVEL = new Set([
  "_next",
  "_locales",
  "community-shell",
  "c",
  "c.txt",
  "d",
  "d.html",
  "d.txt",
  "404.html",
  "404.txt",
  "demo",
  "demo.html",
  "demo.txt",
  "analytics-events.html",
  "analytics-events.txt",
])

function toPosix(relPath: string): string {
  return relPath.split(sep).join("/")
}

function walkFiles(dir: string, baseDir = dir): string[] {
  if (!existsSync(dir)) return []
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, baseDir))
    } else if (entry.isFile()) {
      results.push(toPosix(relative(baseDir, full)))
    }
  }
  return results.sort()
}

export function extractNextStaticRefs(html: string): string[] {
  const refs = new Set<string>()
  for (const match of html.matchAll(NEXT_STATIC_REF_RE)) {
    const cleaned = match[0].replace(/[\\"',)>]+$/g, "")
    if (cleaned.length > "/_next/static/".length) {
      refs.add(cleaned)
    }
  }
  return [...refs].sort()
}

export function isLocalizableExportArtifact(relPosixPath: string): boolean {
  if (INCLUDED_LOCALIZED_SHELL_HTML.has(relPosixPath)) {
    return true
  }
  if (!relPosixPath.endsWith(".html") && !relPosixPath.endsWith(".txt")) {
    return false
  }
  const topSegment = relPosixPath.split("/")[0] ?? ""
  if (EXCLUDED_LOCALIZED_TOP_LEVEL.has(topSegment)) return false
  if (topSegment.startsWith(".")) return false
  if (relPosixPath === "robots.txt" || relPosixPath === "llms.txt") return false
  return true
}

export interface StageLocalizedExportResult {
  locale: string
  copiedHtmlCount: number
  copiedRscCount: number
  verifiedStaticRefCount: number
}

/**
 * Copies prerendered HTML and RSC .txt payloads from a non-base locale static
 * export into `<baseOutDir>/_locales/<locale>/`, asserting that every
 * `/_next/static/` reference in the localized HTML matches Pass 1's static
 * chunks identically so zero duplicate JS/CSS assets are shipped.
 */
export function stageLocalizedExportArtifacts(params: {
  baseOutDir: string
  localeOutDir: string
  locale: string
}): StageLocalizedExportResult {
  const { baseOutDir, localeOutDir, locale } = params
  const targetLocaleDir = join(baseOutDir, "_locales", locale)
  rmSync(targetLocaleDir, { recursive: true, force: true })
  mkdirSync(targetLocaleDir, { recursive: true })

  const localeFiles = walkFiles(localeOutDir).filter(isLocalizableExportArtifact)
  let copiedHtmlCount = 0
  let copiedRscCount = 0
  let verifiedStaticRefCount = 0

  for (const rel of localeFiles) {
    const srcPath = join(localeOutDir, rel)
    const dstPath = join(targetLocaleDir, rel)

    if (rel.endsWith(".html")) {
      const localeHtml = readFileSync(srcPath, "utf8")
      const localeRefs = extractNextStaticRefs(localeHtml)
      const baseHtmlPath = join(baseOutDir, rel)
      if (!existsSync(baseHtmlPath)) {
        throw new Error(
          `Localized export (${locale}) emitted "${rel}" without a matching base export HTML file.`,
        )
      }
      const baseRefs = extractNextStaticRefs(readFileSync(baseHtmlPath, "utf8"))
      if (
        localeRefs.length !== baseRefs.length
        || localeRefs.some((ref, idx) => ref !== baseRefs[idx])
      ) {
        throw new Error(
          `Localized export (${locale}) "${rel}" references divergent /_next/static/ chunks `
          + `compared to Pass 1 base export.`,
        )
      }
      for (const ref of localeRefs) {
        const assetPath = join(baseOutDir, ref.slice(1))
        if (!existsSync(assetPath)) {
          throw new Error(
            `Localized export (${locale}) "${rel}" references missing Pass 1 asset "${ref}".`,
          )
        }
        verifiedStaticRefCount += 1
      }
      copiedHtmlCount += 1
    } else {
      copiedRscCount += 1
    }

    mkdirSync(dirname(dstPath), { recursive: true })
    cpSync(srcPath, dstPath)
  }

  return {
    locale,
    copiedHtmlCount,
    copiedRscCount,
    verifiedStaticRefCount,
  }
}
