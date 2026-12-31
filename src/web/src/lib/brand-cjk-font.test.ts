import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  BRAND_CJK_FONT_FAMILY,
  BRAND_CJK_FONT_LINK_ID,
  BRAND_CJK_FONT_STYLESHEET_HREF,
  containsCjkBrandChar,
  ensureBrandCjkFontLoaded,
  isCjkBrandInitial,
  matchesUnicodeRange,
} from "./brand-cjk-font"

const webRoot = path.resolve(import.meta.dirname, "../..")

describe("self-hosted Zhi Mang Xing brand CJK fallback", () => {
  it("serves exactly 93 unicode-range woff2 slices and woff2-only CSS with OFL license", () => {
    const cssPath = path.join(webRoot, "public", BRAND_CJK_FONT_STYLESHEET_HREF.replace(/^\//, ""))
    const filesDir = path.join(path.dirname(cssPath), "files")
    const licensePath = path.join(webRoot, "src/app/fonts/licenses/zhi-mang-xing-OFL.txt")

    expect(existsSync(cssPath)).toBe(true)
    expect(existsSync(licensePath)).toBe(true)
    expect(readFileSync(licensePath, "utf8")).toContain("SIL OPEN FONT LICENSE Version 1.1")

    const diskFiles = readdirSync(filesDir).sort()
    expect(diskFiles).toHaveLength(93)
    expect(diskFiles.every((file) => file.endsWith(".woff2"))).toBe(true)
    expect(diskFiles).not.toContain("zhi-mang-xing-chinese-simplified-400-normal.woff2")

    const css = readFileSync(cssPath, "utf8")
    expect(css).not.toMatch(/https?:\/\//i)
    expect(css).not.toMatch(/\.woff(?:[)'"\s]|$)/i)
    expect(css).not.toMatch(/format\(['"]?woff['"]?\)/i)

    const blocks = css.split("@font-face").slice(1)
    expect(blocks).toHaveLength(93)

    const referencedFiles = new Set<string>()
    for (const block of blocks) {
      expect(block).toContain(`font-family: '${BRAND_CJK_FONT_FAMILY}'`)
      expect(block).toContain("font-weight: 400 700;")
      expect(block).not.toContain("font-weight: 400;")
      expect(block).toContain("font-display: swap")
      expect(block).toContain("unicode-range:")
      const match = /src:\s*url\(\.\/files\/([^)]+\.woff2)\)\s*format\('woff2'\);/.exec(block)
      expect(match).not.toBeNull()
      referencedFiles.add(match![1])
    }

    expect([...referencedFiles].sort()).toEqual(diskFiles)
  })

  it("matches single codepoints, ranges, wildcards, and rejects non-matching ranges", () => {
    const fu = new Set([0x798f])
    expect(matchesUnicodeRange("U+798f", fu)).toBe(true)
    expect(matchesUnicodeRange("U+4e00, U+7980-7990", fu)).toBe(true)
    expect(matchesUnicodeRange("U+79??", fu)).toBe(true)
    expect(matchesUnicodeRange("U+4e00-4eff, U+0000-00ff", fu)).toBe(false)
    expect(matchesUnicodeRange("", fu)).toBe(true)
    expect(matchesUnicodeRange("U+798f", new Set())).toBe(false)
  })

  it("classifies CJK initials separately from Latin/ASCII initials", () => {
    for (const cjk of ["\u798f", "\u4e2d", "\u3042", "\u30a2", "\ud55c"]) {
      expect(isCjkBrandInitial(cjk), cjk).toBe(true)
    }
    for (const nonCjk of ["A", "a", "Z", "0", "?", "\u00c9", ""]) {
      expect(isCjkBrandInitial(nonCjk), nonCjk).toBe(false)
    }

    expect(containsCjkBrandChar(null)).toBe(false)
    expect(containsCjkBrandChar(undefined)).toBe(false)
    expect(containsCjkBrandChar("")).toBe(false)
    expect(containsCjkBrandChar("Alook")).toBe(false)
    expect(containsCjkBrandChar(["Alook", null, undefined, "General"])).toBe(false)
    expect(containsCjkBrandChar(new Set(["Alook", "\u5f00\u53d1\u7ec4"]))).toBe(true)
    expect(containsCjkBrandChar(["Alook", null, "\u4ea7\u54c1\u8ba8\u8bba"])).toBe(true)
  })

  it("loads the stylesheet on demand only for CJK initials via media=print -> all and is idempotent", () => {
    const appended: Array<{
      id: string
      rel: string
      href: string
      media: string
      onload: (() => void) | null
    }> = []
    const fakeDocument = {
      getElementById(id: string) {
        return appended.find((node) => node.id === id) ?? null
      },
      createElement(tag: string) {
        expect(tag).toBe("link")
        return { id: "", rel: "", href: "", media: "", onload: null as (() => void) | null }
      },
      head: {
        appendChild(node: (typeof appended)[number]) {
          appended.push(node)
          return node
        },
      },
    } as unknown as Pick<Document, "getElementById" | "createElement" | "head">

    expect(ensureBrandCjkFontLoaded("\u798f")).toBe(false)
    expect(ensureBrandCjkFontLoaded("A", fakeDocument)).toBe(false)
    expect(ensureBrandCjkFontLoaded("", fakeDocument)).toBe(false)
    expect(ensureBrandCjkFontLoaded(["Alook", null, "General"], fakeDocument)).toBe(false)
    expect(appended).toHaveLength(0)

    expect(ensureBrandCjkFontLoaded(["Alook", "\u798f"], fakeDocument)).toBe(true)
    expect(ensureBrandCjkFontLoaded("\u4e2d", fakeDocument)).toBe(true)
    expect(appended).toHaveLength(1)
    expect(appended[0]).toMatchObject({
      id: BRAND_CJK_FONT_LINK_ID,
      rel: "stylesheet",
      href: BRAND_CJK_FONT_STYLESHEET_HREF,
      media: "print",
    })
    expect(typeof appended[0].onload).toBe("function")
    appended[0].onload?.()
    expect(appended[0].media).toBe("all")
  })
})
