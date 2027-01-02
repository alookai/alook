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
import {
  buildWave1HreflangAlternates,
  isLocalizedWave1Path,
  localizePublicUrl,
  toBcp47LangTag,
  toLocaleUrlSegment,
  type PublicLocale,
} from "../src/lib/i18n/public-routes"
import { readLocaleDictManifest } from "./ensure-paraglide.mjs"

const NEXT_STATIC_REF_RE = /\/_next\/static\/[A-Za-z0-9_./~%-]+/g
const LOCALE_DICT_FILE_RE = /^[a-zA-Z0-9_-]+\.[a-f0-9]{12}\.js$/
const FIRST_CHUNK_SCRIPT_RE = /<script\b[^>]*\bsrc="\/_next\/static\/chunks\/[^"]+"[^>]*>/i

const INCLUDED_LOCALIZED_SHELL_EXACT = new Set([
  "c.html",
  "c/invite-shell.html",
  "sign-in.html",
  "sign-in.txt",
])

export const FORBIDDEN_LOCALIZED_PUBLIC_SUBDIRS = [
  "blog",
  "usecases",
  "tutorials",
  "tools",
  "compare",
  "changelog",
  "c",
  "sign-in",
] as const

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

export function isLocalizableShellArtifact(relPosixPath: string): boolean {
  if (INCLUDED_LOCALIZED_SHELL_EXACT.has(relPosixPath)) return true
  return (
    relPosixPath.startsWith("sign-in/")
    && (relPosixPath.endsWith(".html") || relPosixPath.endsWith(".txt"))
  )
}

export function isLocalizedPublicRouteArtifact(
  relPosixPath: string,
  localeSegment: string,
): boolean {
  if (!localeSegment) return false
  if (relPosixPath === `${localeSegment}.html` || relPosixPath === `${localeSegment}.txt`) {
    return true
  }
  return (
    relPosixPath.startsWith(`${localeSegment}/`)
    && (relPosixPath.endsWith(".html") || relPosixPath.endsWith(".txt"))
  )
}

export function isLocalizableExportArtifact(
  relPosixPath: string,
  localeSegment = "",
): boolean {
  return (
    isLocalizableShellArtifact(relPosixPath)
    || isLocalizedPublicRouteArtifact(relPosixPath, localeSegment)
  )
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

function resolvePublicBasePathFromRel(rel: string, localeSegment: string): string {
  if (rel === `${localeSegment}.html`) return "/"
  const sub = rel.slice(localeSegment.length + 1, -".html".length)
  return `/${sub}`
}

export function assertLocalizedPublicHtmlSeo(
  html: string,
  rel: string,
  locale: PublicLocale,
): void {
  const localeSegment = toLocaleUrlSegment(locale)
  const basePath = resolvePublicBasePathFromRel(rel, localeSegment)
  const label = `Localized public HTML (${locale}) "${rel}"`
  if (!isLocalizedWave1Path(basePath)) {
    throw new Error(`${label} is not in the Wave 1 localized allowlist (basePath="${basePath}").`)
  }
  const expectedLang = toBcp47LangTag(locale)
  if (!new RegExp(`<html\\b[^>]*\\blang="${expectedLang}"`, "i").test(html)) {
    throw new Error(`${label} must declare <html lang="${expectedLang}">.`)
  }
  if (!html.includes(`data-alook-ssr-locale="${locale}"`)) {
    throw new Error(`${label} must declare data-alook-ssr-locale="${locale}".`)
  }
  const expectedCanonical = localizePublicUrl(basePath, locale)
  const canonicalRe = new RegExp(
    `<link\\b[^>]*\\brel="canonical"[^>]*\\bhref="${expectedCanonical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`
    + `|<link\\b[^>]*\\bhref="${expectedCanonical.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*\\brel="canonical"`,
    "i",
  )
  if (!canonicalRe.test(html)) {
    throw new Error(`${label} is missing self-referencing canonical "${expectedCanonical}".`)
  }
  const alternates = buildWave1HreflangAlternates(basePath)
  for (const [hreflang, href] of Object.entries(alternates)) {
    const escapedLang = hreflang.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const escapedHref = href.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const altRe = new RegExp(
      `<link\\b[^>]*\\brel="alternate"[^>]*\\bhrefLang="${escapedLang}"[^>]*\\bhref="${escapedHref}"`
      + `|<link\\b[^>]*\\bhrefLang="${escapedLang}"[^>]*\\brel="alternate"[^>]*\\bhref="${escapedHref}"`
      + `|<link\\b[^>]*\\brel="alternate"[^>]*\\bhref="${escapedHref}"[^>]*\\bhrefLang="${escapedLang}"`,
      "i",
    )
    if (!altRe.test(html)) {
      throw new Error(`${label} is missing hreflang="${hreflang}" pointing to "${href}".`)
    }
  }
}

function verifyStaticRefsAgainstPass1(params: {
  baseOutDir: string
  rel: string
  locale: string
  localeHtml: string
}): number {
  const { baseOutDir, rel, locale, localeHtml } = params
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
  }
  return localeRefs.length
}

export interface StageLocalizedExportResult {
  locale: string
  copiedHtmlCount: number
  copiedRscCount: number
  stagedPublicHtmlCount: number
  stagedPublicRscCount: number
  verifiedStaticRefCount: number
}

/**
 * Merges a non-base locale pass into Pass 1's `baseOutDir`:
 * 1. Overwrites `out/<prefix>.html`, `out/<prefix>.txt`, and `out/<prefix>/**`
 *    (Wave 1 public routes + Flight payloads) directly in `baseOutDir` with
 *    strict Pass 1 chunk-hash parity, sync dict injection, and fail-closed SEO checks.
 * 2. Stages allowlisted App/Auth shells (`c.html`, `c/invite-shell.html`,
 *    `sign-in.html`, `sign-in.txt`, `sign-in/**`) into `out/_locales/<locale>/`.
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
  const localeSegment =
    locale === "zh-CN" || locale === "zh-TW" || locale === "ja" || locale === "ko"
      ? toLocaleUrlSegment(locale)
      : ""
  const targetLocaleDir = join(baseOutDir, "_locales", locale)
  rmSync(targetLocaleDir, { recursive: true, force: true })
  mkdirSync(targetLocaleDir, { recursive: true })

  const allLocaleFiles = walkFiles(localeOutDir)
  let copiedHtmlCount = 0
  let copiedRscCount = 0
  let stagedPublicHtmlCount = 0
  let stagedPublicRscCount = 0
  let verifiedStaticRefCount = 0

  for (const rel of allLocaleFiles) {
    const isPublic = isLocalizedPublicRouteArtifact(rel, localeSegment)
    const isShell = !isPublic && isLocalizableShellArtifact(rel)
    if (!isPublic && !isShell) continue

    const srcPath = join(localeOutDir, rel)
    const dstPath = isPublic ? join(baseOutDir, rel) : join(targetLocaleDir, rel)

    if (rel.endsWith(".html")) {
      const localeHtml = readFileSync(srcPath, "utf8")
      verifiedStaticRefCount += verifyStaticRefsAgainstPass1({
        baseOutDir,
        rel,
        locale,
        localeHtml,
      })
      if (isPublic && (locale === "zh-CN" || locale === "zh-TW" || locale === "ja" || locale === "ko")) {
        assertLocalizedPublicHtmlSeo(localeHtml, rel, locale)
      }
      copiedHtmlCount += 1
      if (isPublic) stagedPublicHtmlCount += 1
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

    if (isPublic) {
      const rscPayload = readFileSync(srcPath, "utf8")
      if (rscPayload.includes('"data-alook-ssr-locale":"en"')) {
        throw new Error(
          `Localized RSC payload (${locale}) "${rel}" leaked Pass 1 "en" SSR locale marker.`,
        )
      }
      stagedPublicRscCount += 1
    }
    copiedRscCount += 1
    mkdirSync(dirname(dstPath), { recursive: true })
    cpSync(srcPath, dstPath)
  }

  if (localeSegment) {
    for (const forbidden of FORBIDDEN_LOCALIZED_PUBLIC_SUBDIRS) {
      if (
        existsSync(join(baseOutDir, localeSegment, forbidden))
        || existsSync(join(baseOutDir, localeSegment, `${forbidden}.html`))
      ) {
        throw new Error(
          `Localized export (${locale}) emitted forbidden English-shell/private route "${localeSegment}/${forbidden}".`,
        )
      }
    }
  }

  return {
    locale,
    copiedHtmlCount,
    copiedRscCount,
    stagedPublicHtmlCount,
    stagedPublicRscCount,
    verifiedStaticRefCount,
  }
}
