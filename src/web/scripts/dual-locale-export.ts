import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { readLocaleDictManifest } from "./ensure-paraglide.mjs"

const NEXT_STATIC_REF_RE = /\/_next\/static\/[A-Za-z0-9_./~%-]+/g
const LOCALE_DICT_FILE_RE = /^[a-zA-Z0-9_-]+\.[a-f0-9]{12}\.js$/
const FIRST_CHUNK_SCRIPT_RE = /<script\b[^>]*\bsrc="\/_next\/static\/chunks\/[^"]+"[^>]*>/i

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

/**
 * Copies content-hashed per-locale dictionary scripts from `.cache/paraglide/dicts/`
 * into `<baseOutDir>/_next/static/i18n/` so Cloudflare Workers Static Assets serves
 * them with immutable caching alongside Pass 1 chunks.
 */
export function stageLocaleDictScripts(params: {
  webRoot: string
  baseOutDir: string
}): Record<string, string> {
  const { webRoot, baseOutDir } = params
  const manifest = readLocaleDictManifest(webRoot)
  const targetDir = join(baseOutDir, "_next/static/i18n")
  rmSync(targetDir, { recursive: true, force: true })
  const entries = Object.entries(manifest.files ?? {})
  if (entries.length === 0) return {}
  mkdirSync(targetDir, { recursive: true })
  const dictsRoot = join(webRoot, ".cache/paraglide/dicts")
  const urls: Record<string, string> = {}
  for (const [locale, fileName] of entries) {
    if (!LOCALE_DICT_FILE_RE.test(fileName)) {
      throw new Error(`Invalid locale dictionary filename for "${locale}": ${fileName}`)
    }
    const srcPath = join(dictsRoot, fileName)
    if (!existsSync(srcPath)) {
      throw new Error(`Missing compiled locale dictionary script for "${locale}": ${srcPath}`)
    }
    cpSync(srcPath, join(targetDir, fileName))
    urls[locale] = `/_next/static/i18n/${fileName}`
  }
  return urls
}

/**
 * Injects the synchronous per-locale dictionary `<script>` strictly before the
 * first `/_next/static/chunks/` hydration script (so the browser blocks HTML
 * parsing and loads the dictionary before any `async` Next.js chunk executes).
 */
export function injectSyncLocaleDictScript(html: string, localeDictUrl: string): string {
  const tag = `<script src="${localeDictUrl}"></script>`
  if (html.includes(tag)) return html
  const chunkMatch = FIRST_CHUNK_SCRIPT_RE.exec(html)
  if (chunkMatch && chunkMatch.index >= 0) {
    return `${html.slice(0, chunkMatch.index)}${tag}${html.slice(chunkMatch.index)}`
  }
  const headCloseIdx = html.search(/<\/head>/i)
  if (headCloseIdx >= 0) {
    return `${html.slice(0, headCloseIdx)}${tag}${html.slice(headCloseIdx)}`
  }
  return `${tag}${html}`
}

export function assertSyncLocaleDictScriptOrder(
  html: string,
  localeDictUrl: string,
  label: string,
): void {
  const escapedUrl = localeDictUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const dictTagMatch = new RegExp(`<script\\b[^>]*\\bsrc="${escapedUrl}"[^>]*>`, "i").exec(html)
  if (!dictTagMatch) {
    throw new Error(`${label} is missing synchronous locale dictionary script "${localeDictUrl}".`)
  }
  if (/\b(?:async|defer)\b/i.test(dictTagMatch[0])) {
    throw new Error(`${label} locale dictionary script "${localeDictUrl}" must be synchronous (no async/defer).`)
  }
  const chunkMatch = FIRST_CHUNK_SCRIPT_RE.exec(html)
  if (chunkMatch && dictTagMatch.index > chunkMatch.index) {
    throw new Error(
      `${label} locale dictionary script "${localeDictUrl}" must appear before Next.js hydration chunks.`,
    )
  }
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
 * chunks identically (aside from its synchronous per-locale dictionary script)
 * so zero duplicate JS/CSS assets are shipped.
 */
export function stageLocalizedExportArtifacts(params: {
  baseOutDir: string
  localeOutDir: string
  locale: string
  localeDictUrl?: string
}): StageLocalizedExportResult {
  const { baseOutDir, localeOutDir, locale, localeDictUrl } = params
  if (localeDictUrl) {
    const dictDiskPath = join(baseOutDir, localeDictUrl.slice(1))
    if (!existsSync(dictDiskPath)) {
      throw new Error(
        `Localized export (${locale}) is missing staged dictionary asset "${localeDictUrl}".`,
      )
    }
  }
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
      mkdirSync(dirname(dstPath), { recursive: true })
      if (localeDictUrl) {
        const injectedHtml = injectSyncLocaleDictScript(localeHtml, localeDictUrl)
        assertSyncLocaleDictScriptOrder(injectedHtml, localeDictUrl, `Localized export (${locale}) "${rel}"`)
        writeFileSync(dstPath, injectedHtml, "utf8")
      } else {
        cpSync(srcPath, dstPath)
      }
      continue
    }
    copiedRscCount += 1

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
