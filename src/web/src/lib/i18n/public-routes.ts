export type PublicLocale = "en" | "zh-CN" | "zh-TW" | "ja" | "ko"

export const PUBLIC_LOCALES = ["en", "zh-CN", "zh-TW", "ja", "ko"] as const
export const LOCALIZED_PUBLIC_LOCALES = ["zh-CN", "zh-TW", "ja", "ko"] as const
export type LocalizedPublicLocale = (typeof LOCALIZED_PUBLIC_LOCALES)[number]
export const LOCALE_URL_SEGMENTS = ["zh-cn", "zh-tw", "ja", "ko"] as const
export type LocalizedUrlSegment = (typeof LOCALE_URL_SEGMENTS)[number]

export function isLocalizedPublicLocale(locale: string): locale is LocalizedPublicLocale {
  return locale === "zh-CN" || locale === "zh-TW" || locale === "ja" || locale === "ko"
}

export function toPublicLocale(locale: string): PublicLocale {
  return isLocalizedPublicLocale(locale) ? locale : "en"
}

export const WAVE1_CAMPAIGN_PILLAR_SLUGS = [
  "multiplayer-ai",
  "chatgpt-group-chat",
  "claude-group-chat",
  "ai-team-chat",
  "slack-alternative",
] as const
export type Wave1CampaignPillarSlug = (typeof WAVE1_CAMPAIGN_PILLAR_SLUGS)[number]

export const WAVE1_LOCALIZED_PATHS = [
  "/",
  "/solutions",
  "/multiplayer-ai",
  "/chatgpt-group-chat",
  "/claude-group-chat",
  "/ai-team-chat",
  "/slack-alternative",
  "/discord-alternative",
  "/pricing",
  "/download",
  "/security",
  "/contact",
] as const
export type Wave1LocalizedPath = (typeof WAVE1_LOCALIZED_PATHS)[number]

const WAVE1_LOCALIZED_PATH_SET: ReadonlySet<string> = new Set(WAVE1_LOCALIZED_PATHS)

const BCP47_LANG_TAGS: Readonly<Record<PublicLocale, string>> = {
  en: "en",
  "zh-CN": "zh-Hans",
  "zh-TW": "zh-Hant",
  ja: "ja",
  ko: "ko",
}

const OG_LOCALES: Readonly<Record<PublicLocale, string>> = {
  en: "en_US",
  "zh-CN": "zh_CN",
  "zh-TW": "zh_TW",
  ja: "ja_JP",
  ko: "ko_KR",
}

const LOCALE_TO_SEGMENT: Readonly<Record<Exclude<PublicLocale, "en">, LocalizedUrlSegment>> = {
  "zh-CN": "zh-cn",
  "zh-TW": "zh-tw",
  ja: "ja",
  ko: "ko",
}

const SEGMENT_TO_LOCALE: Readonly<Record<LocalizedUrlSegment, Exclude<PublicLocale, "en">>> = {
  "zh-cn": "zh-CN",
  "zh-tw": "zh-TW",
  ja: "ja",
  ko: "ko",
}

export function toBcp47LangTag(locale: PublicLocale): string {
  return BCP47_LANG_TAGS[locale]
}

export function toOgLocale(locale: PublicLocale): string {
  return OG_LOCALES[locale]
}

export function toOgAlternateLocales(locale: PublicLocale): string[] {
  return PUBLIC_LOCALES.filter((entry) => entry !== locale).map(toOgLocale)
}

export function toLocaleUrlSegment(locale: PublicLocale): LocalizedUrlSegment | "" {
  return locale === "en" ? "" : LOCALE_TO_SEGMENT[locale]
}

export function toLocaleUrlPrefix(locale: PublicLocale): "" | `/${LocalizedUrlSegment}` {
  return locale === "en" ? "" : `/${LOCALE_TO_SEGMENT[locale]}`
}

export function fromLocaleUrlSegment(segment: string): Exclude<PublicLocale, "en"> | null {
  const lower = segment.toLowerCase()
  return Object.hasOwn(SEGMENT_TO_LOCALE, lower)
    ? SEGMENT_TO_LOCALE[lower as LocalizedUrlSegment]
    : null
}

/**
 * Always returns all 4 localized route params across all 5 static-export passes
 * so Next.js emits identical `/_next/static/` chunk hashes and `_ssgManifest.js`.
 */
export function generateLocalizedStaticParams(): Array<{ locale: LocalizedUrlSegment }> {
  return LOCALE_URL_SEGMENTS.map((locale) => ({ locale }))
}

export function isLocalizedWave1Path(pathname: string): pathname is Wave1LocalizedPath {
  return WAVE1_LOCALIZED_PATH_SET.has(normalizePathname(pathname))
}

function splitPathAndSuffix(href: string): { pathname: string; suffix: string } {
  const queryIdx = href.indexOf("?")
  const hashIdx = href.indexOf("#")
  let splitIdx = -1
  if (queryIdx >= 0 && hashIdx >= 0) splitIdx = Math.min(queryIdx, hashIdx)
  else if (queryIdx >= 0) splitIdx = queryIdx
  else if (hashIdx >= 0) splitIdx = hashIdx
  if (splitIdx < 0) return { pathname: href, suffix: "" }
  return { pathname: href.slice(0, splitIdx), suffix: href.slice(splitIdx) }
}

function normalizePathname(pathname: string): string {
  if (!pathname || pathname === "/") return "/"
  const stripped = pathname.replace(/\/+$/, "")
  return stripped || "/"
}

export interface StrippedLocalePath {
  locale: PublicLocale
  basePath: string
  matchedSegment: LocalizedUrlSegment | "en" | null
  isExplicitEnPrefix: boolean
}

export function stripLocalePrefix(pathname: string): StrippedLocalePath {
  const normalized = normalizePathname(pathname)
  const match = /^\/([^/]+)(\/.*)?$/.exec(normalized)
  if (!match) {
    return {
      locale: "en",
      basePath: normalized,
      matchedSegment: null,
      isExplicitEnPrefix: false,
    }
  }
  const lowerSegment = match[1]!.toLowerCase()
  const rest = match[2] ? normalizePathname(match[2]) : "/"

  if (lowerSegment === "en") {
    return {
      locale: "en",
      basePath: rest,
      matchedSegment: "en",
      isExplicitEnPrefix: true,
    }
  }

  const locale = fromLocaleUrlSegment(lowerSegment)
  if (!locale) {
    return {
      locale: "en",
      basePath: normalized,
      matchedSegment: null,
      isExplicitEnPrefix: false,
    }
  }

  return {
    locale,
    basePath: rest,
    matchedSegment: LOCALE_TO_SEGMENT[locale],
    isExplicitEnPrefix: false,
  }
}

export function localizePublicPath(href: string, locale: PublicLocale): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href
  const { pathname, suffix } = splitPathAndSuffix(href)
  const { basePath, matchedSegment } = stripLocalePrefix(pathname)
  if (locale === "en" || !WAVE1_LOCALIZED_PATH_SET.has(basePath)) {
    return matchedSegment ? `${basePath}${suffix}` : href
  }
  const prefix = toLocaleUrlPrefix(locale)
  const localizedPath = basePath === "/" ? prefix : `${prefix}${basePath}`
  return `${localizedPath}${suffix}`
}

export function localizePublicUrl(
  basePath: string,
  locale: PublicLocale,
  siteUrl = "https://alook.ai",
): string {
  const normalizedBase = normalizePathname(basePath)
  const localizedPath = localizePublicPath(normalizedBase, locale)
  return localizedPath === "/" ? siteUrl : `${siteUrl}${localizedPath}`
}

export function buildWave1HreflangAlternates(
  basePath: string,
  siteUrl = "https://alook.ai",
): Record<string, string> {
  const enUrl = localizePublicUrl(basePath, "en", siteUrl)
  return {
    en: enUrl,
    "zh-Hans": localizePublicUrl(basePath, "zh-CN", siteUrl),
    "zh-Hant": localizePublicUrl(basePath, "zh-TW", siteUrl),
    ja: localizePublicUrl(basePath, "ja", siteUrl),
    ko: localizePublicUrl(basePath, "ko", siteUrl),
    "x-default": enUrl,
  }
}

export function isCrossLocaleNavigation(
  href: string,
  currentLocale: PublicLocale,
): boolean {
  if (!href.startsWith("/") || href.startsWith("//")) return false
  const { pathname } = splitPathAndSuffix(href)
  const target = stripLocalePrefix(pathname)
  return target.locale !== currentLocale
}

export function isWave1CampaignPillarSlug(value: string): value is Wave1CampaignPillarSlug {
  return (WAVE1_CAMPAIGN_PILLAR_SLUGS as readonly string[]).includes(value)
}
