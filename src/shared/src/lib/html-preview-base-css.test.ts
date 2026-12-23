import { describe, expect, it } from "vitest"
import { prepareHtmlPreview } from "./html-attachment-preview"
import { HTML_PREVIEW_BASE_CSS } from "./html-preview-base-css"

describe("HTML_PREVIEW_BASE_CSS (@layer alook-base)", () => {
  it("injects unlayered host rules and @layer alook-base into prepared HTML previews", () => {
    const html = prepareHtmlPreview("<!doctype html><html><body><div class='al-card'><h1>Hi</h1></div></body></html>")
    expect(html).toContain("@layer alook-base{")
    expect(html).toContain('table[data-alook-overflow-x="table"]{display:block!important;max-width:100%!important;min-width:0!important;overflow-x:auto!important')
    expect(html).toContain(".al-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))")
    expect(html).toContain("[hidden]{display:none}")
    expect(html).toContain("@media (prefers-reduced-motion:reduce)")
    expect(html).toContain("@media (pointer:coarse)")
    expect(html).toContain("@media (hover:hover) and (pointer:fine)")
  })

  it("never uses forbidden viewport height units or layout-thrashing CSS transitions", () => {
    expect(HTML_PREVIEW_BASE_CSS).not.toMatch(/\d(?:d|s|l)?vh\b/i)
    const transitions = Array.from(HTML_PREVIEW_BASE_CSS.matchAll(/transition\s*:([^;}]+)/g), (m) => m[1]!)
    expect(transitions.length).toBeGreaterThan(0)
    for (const value of transitions) {
      if (value.trim() === "none") continue
      expect(value).not.toMatch(/\b(?:height|width|padding|margin|inset|top|left|right|bottom|filter|box-shadow|all)\b/i)
    }
    expect(HTML_PREVIEW_BASE_CSS).toContain("var(--approval-pass")
    expect(HTML_PREVIEW_BASE_CSS).toContain("list-style:disclosure-closed")
    expect(HTML_PREVIEW_BASE_CSS).not.toContain("summary::before")
  })

  it("places author <style> after the base stylesheet so unlayered author CSS wins the cascade", () => {
    const authorCss = ".al-card{padding:24px;border-radius:4px} h1{color:red}"
    const prepared = prepareHtmlPreview(`<!doctype html><html><head><style>${authorCss}</style></head><body><h1>Custom</h1></body></html>`)
    const baseIdx = prepared.indexOf("@layer alook-base{")
    const authorIdx = prepared.indexOf(authorCss)
    expect(baseIdx).toBeGreaterThan(-1)
    expect(authorIdx).toBeGreaterThan(baseIdx)
  })
})
