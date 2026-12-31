import { afterEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { render } from "@/test/react-dom-harness"
import { collectHtmlPreviewFonts, loadHtmlPreviewFonts } from "./html-preview-fonts"

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe("HTML preview host fonts", () => {
  it("selects only named public Next font assets from the current host", () => {
    const view = render(createElement("style", null, '@font-face{font-family:"Host Sans";font-weight:400 900;src:url("/_next/static/media/sans.woff2")}@font-face{font-family:Other;src:url("/_next/static/media/other.woff2")}@font-face{font-family:"Host Sans";src:url("https://external.test/secret.woff2")}@font-face{font-family:"Host Sans";src:url("/api/private.woff2")}'))
    const style = view.container.querySelector("style")!
    const sources = ['url("/_next/static/media/sans.woff2")', 'url("/_next/static/media/other.woff2")', 'url("https://external.test/secret.woff2")', 'url("/api/private.woff2")']
    Array.from(style.sheet!.cssRules).forEach((rule, index) => {
      const declaration = (rule as CSSFontFaceRule).style
      const original = declaration.getPropertyValue.bind(declaration)
      vi.spyOn(declaration, "getPropertyValue").mockImplementation((name) => name === "src" ? sources[index]! : name === "font-weight" ? "400 900" : original(name))
    })
    try {
      const first = collectHtmlPreviewFonts(document, '"Host Sans", serif')
      expect(Object.isFrozen(first)).toBe(true)
      expect(first).toEqual([
        {
          family: "Host Sans",
          weight: "400 900",
          style: "normal",
          url: new URL("/_next/static/media/sans.woff2", location.href).href,
        },
      ])
      // Repeated call with unchanged stylesheets returns the cached array without re-scanning cssRules
      const cssRulesGetter = vi.spyOn(style.sheet!, "cssRules", "get")
      const second = collectHtmlPreviewFonts(document, '"Host Sans", serif')
      expect(second).toBe(first)
      expect(cssRulesGetter).not.toHaveBeenCalled()

      // Appending a new stylesheet invalidates the per-document cache
      const tail = document.createElement("style")
      tail.textContent = "body { color: inherit; }"
      document.head.appendChild(tail)
      try {
        const afterAppend = collectHtmlPreviewFonts(document, '"Host Sans", serif')
        expect(afterAppend).not.toBe(first)
        expect(cssRulesGetter).toHaveBeenCalled()

        // Replacing a mid-list stylesheet (same sheet count & same lastSheet) still invalidates
        const midBefore = document.createElement("style")
        midBefore.textContent = ".a { opacity: 1; }"
        document.head.insertBefore(midBefore, tail)
        const cachedWithMid = collectHtmlPreviewFonts(document, '"Host Sans", serif')
        const midAfter = document.createElement("style")
        midAfter.textContent = ".b { opacity: 1; }"
        document.head.replaceChild(midAfter, midBefore)
        try {
          const afterMidReplace = collectHtmlPreviewFonts(document, '"Host Sans", serif')
          expect(afterMidReplace).not.toBe(cachedWithMid)
        } finally {
          midAfter.remove()
        }
      } finally {
        tail.remove()
      }
    } finally { view.unmount() }
  })
  it("does not poison cache when an initial scan finds no matching font rules", () => {
    const empty = collectHtmlPreviewFonts(document, '"Late Sans"')
    expect(empty).toEqual([])
    expect(Object.isFrozen(empty)).toBe(true)

    const view = render(
      createElement("style", null, '@font-face{font-family:"Late Sans";src:url("/_next/static/media/late.woff2")}'),
    )
    const style = view.container.querySelector("style")!
    const decl = (style.sheet!.cssRules[0] as CSSFontFaceRule).style
    const original = decl.getPropertyValue.bind(decl)
    vi.spyOn(decl, "getPropertyValue").mockImplementation((name) =>
      name === "src" ? 'url("/_next/static/media/late.woff2")' : original(name),
    )
    try {
      const loaded = collectHtmlPreviewFonts(document, '"Late Sans"')
      expect(loaded).toHaveLength(1)
      expect(loaded[0]?.family).toBe("Late Sans")
    } finally { view.unmount() }
  })
  it("embeds bounded public font bytes without credentials, bypassing opaque-origin font CORS", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
    vi.stubGlobal("fetch", fetch)
    const font = { family: "Host Sans", weight: "400 900", style: "normal", url: "http://localhost/_next/static/media/sans.woff2" }
    const abort = new AbortController()
    const css = await loadHtmlPreviewFonts([font], abort.signal)
    expect(fetch).toHaveBeenCalledWith(font.url, { credentials: "omit", cache: "force-cache", signal: abort.signal })
    expect(css).toContain("data:font/woff2;base64,AQID")
    expect(css).toContain('font-family:"Host Sans"')
    expect(css).not.toContain(font.url)
    const cancel = vi.fn()
    fetch.mockResolvedValue(new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(256 * 1024 + 1)) }, cancel })))
    await expect(loadHtmlPreviewFonts([font], abort.signal)).rejects.toThrow("too large")
    expect(cancel).toHaveBeenCalledOnce()
  })
})
