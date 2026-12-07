export const BRAND_CJK_FONT_FAMILY = "Ma Shan Zheng"
export const BRAND_CJK_FONT_STYLESHEET_HREF = "/fonts/ma-shan-zheng/5.3.2/400.css"
export const BRAND_CJK_FONT_LINK_ID = "alook-brand-cjk-font"

const CJK_BRAND_INITIAL_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303F\uFF00-\uFFEF]/u

export function isCjkBrandInitial(text: string): boolean {
  return CJK_BRAND_INITIAL_PATTERN.test(text)
}

export const brandCjkFontBootstrapScript =
  `(()=>{if(document.getElementById(${JSON.stringify(BRAND_CJK_FONT_LINK_ID)}))return;`
  + `var l=document.createElement("link");`
  + `l.id=${JSON.stringify(BRAND_CJK_FONT_LINK_ID)};`
  + `l.rel="stylesheet";`
  + `l.href=${JSON.stringify(BRAND_CJK_FONT_STYLESHEET_HREF)};`
  + `l.media="print";`
  + `l.onload=function(){l.media="all"};`
  + `document.head.appendChild(l);})()`

function parseUnicodeRangeSegment(segment: string): [number, number] | null {
  const trimmed = segment.trim()
  if (!trimmed) return null
  const wildcard = /^u\+([0-9a-f?]{1,6})$/i.exec(trimmed)
  if (wildcard && wildcard[1].includes("?")) {
    const start = Number.parseInt(wildcard[1].replace(/\?/g, "0"), 16)
    const end = Number.parseInt(wildcard[1].replace(/\?/g, "f"), 16)
    return Number.isNaN(start) || Number.isNaN(end) || start > end ? null : [start, end]
  }
  const range = /^u\+([0-9a-f]{1,6})(?:-([0-9a-f]{1,6}))?$/i.exec(trimmed)
  if (!range) return null
  const start = Number.parseInt(range[1], 16)
  const end = range[2] ? Number.parseInt(range[2], 16) : start
  return Number.isNaN(start) || Number.isNaN(end) || start > end ? null : [start, end]
}

export function matchesUnicodeRange(unicodeRange: string, codePoints: ReadonlySet<number>): boolean {
  if (codePoints.size === 0) return false
  const trimmed = unicodeRange.trim()
  if (!trimmed) return true
  const ranges: [number, number][] = []
  for (const segment of trimmed.split(",")) {
    const parsed = parseUnicodeRangeSegment(segment)
    if (parsed) ranges.push(parsed)
  }
  if (ranges.length === 0) return false
  for (const cp of codePoints) {
    for (const [start, end] of ranges) {
      if (cp >= start && cp <= end) return true
    }
  }
  return false
}
