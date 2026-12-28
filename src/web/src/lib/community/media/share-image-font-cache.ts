import { createContext, destroyContext, domToForeignObjectSvg } from "modern-screenshot"

export const SHARE_IMAGE_WOFF2_CACHE_MAX = 64
const SHARE_IMAGE_BASE_FONT_CSS_CACHE_MAX = 16

const woff2DataUrlCache = new Map<string, string>()
const baseFontCssCache = new Map<string, string>()

function getLru(cache: Map<string, string>, key: string): string | undefined {
  const value = cache.get(key)
  if (value === undefined) return undefined
  cache.delete(key)
  cache.set(key, value)
  return value
}

function setLru(cache: Map<string, string>, max: number, key: string, value: string): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > max) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function buildBaseFontCacheKey(card: HTMLElement): string {
  const doc = card.ownerDocument
  const families = new Set<string>()
  const rootFamily = getComputedStyle(card).fontFamily.trim()
  if (rootFamily) families.add(rootFamily)
  for (const element of [card, ...card.querySelectorAll<HTMLElement>("*")]) {
    const inlineFamily = element.style.fontFamily.trim()
    if (inlineFamily) families.add(inlineFamily)
  }
  const origin = doc.location?.origin ?? ""
  const sheetCount = doc.styleSheets?.length ?? 0
  const fontCount = doc.fonts?.size ?? 0
  return `${origin}|${sheetCount}|${fontCount}|${[...families].sort().join(";")}`
}

export async function resolveCachedWoff2DataUrl(
  url: string,
  load: () => Promise<string>,
): Promise<string> {
  const cached = getLru(woff2DataUrlCache, url)
  if (cached !== undefined) return cached
  const dataUrl = await load()
  if (dataUrl) setLru(woff2DataUrlCache, SHARE_IMAGE_WOFF2_CACHE_MAX, url, dataUrl)
  return dataUrl
}

export async function resolveCachedBaseFontCss(card: HTMLElement): Promise<string> {
  const key = buildBaseFontCacheKey(card)
  const cached = getLru(baseFontCssCache, key)
  if (cached !== undefined) return cached
  const context = await createContext(card, {
    autoDestruct: false,
    fetch: { bypassingCache: false },
    filter: (node) => !(node instanceof Element && node.tagName === "IMG"),
  })
  let baseCss = ""
  try {
    await domToForeignObjectSvg(context)
    baseCss = [...context.fontCssTexts.values()].join("\n")
  } finally {
    destroyContext(context)
  }
  setLru(baseFontCssCache, SHARE_IMAGE_BASE_FONT_CSS_CACHE_MAX, key, baseCss)
  return baseCss
}

export function clearShareImageFontCachesForTest(): void {
  woff2DataUrlCache.clear()
  baseFontCssCache.clear()
}
