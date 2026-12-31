import { describe, expect, it } from "vitest"
import { renderSlideCoverHtml, renderSlideSectionHtml } from "./slide-html"
import { extractSlideBrandAccentTexts, parseSlidesDeck } from "./slide-markdown"
import { SLIDE_BUILTIN_THEME_CSS } from "./slide-theme-css"

describe("renderSlideSectionHtml", () => {
  it("renders split, two-col with click numbering, quote, code, inline formatting, and eager/lazy images", () => {
    const md = [
      "<!-- layout: split -->",
      "<!-- kicker: Launch <2026> -->",
      "<!-- class: hero-card -->",
      "",
      "# Ship *Fast* **Now** `cli` [Docs](https://alook.ai?a=1&b=2)",
      "",
      "![Hero <img/>](./assets/hero.png)",
      "",
      "---",
      "",
      "<!-- layout: two-col -->",
      "<!-- clicks -->",
      "",
      "## Compare",
      "",
      "- First",
      "- Second",
      "",
      "|||",
      "",
      "1. Third",
      "",
      "```ts",
      "const x = '<tag>'",
      "```",
      "",
      "---",
      "",
      "<!-- layout: quote -->",
      "",
      "> Keep *craft* tight.",
      "> — Alli <Design>",
    ].join("\n")

    const deck = parseSlidesDeck(md)
    const s0Lazy = renderSlideSectionHtml(deck.slides[0]!, 0, "/p/tok/assets")
    expect(s0Lazy).toContain('data-idx="0"')
    expect(s0Lazy).toContain('data-active="true"')
    expect(s0Lazy).toContain('data-layout="split"')
    expect(s0Lazy).toContain('class="slide alook-slide-canvas hero-card"')
    expect(s0Lazy).toContain('data-slide-class="hero-card"')
    expect(s0Lazy).toContain('<div class="alook-slide-kicker">Launch &lt;2026&gt;</div>')
    expect(s0Lazy).toContain("<em>Fast</em> <strong>Now</strong> <code>cli</code>")
    expect(s0Lazy).toContain('<a href="https://alook.ai?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Docs</a>')
    expect(s0Lazy).toContain('src="/p/tok/assets/hero.png" alt="Hero &lt;img/&gt;" loading="lazy"')

    const s0Eager = renderSlideSectionHtml(deck.slides[0]!, 0, "/assets", { eagerImages: true })
    expect(s0Eager).toContain('src="/assets/hero.png" alt="Hero &lt;img/&gt;" loading="eager"')

    const s1 = renderSlideSectionHtml(deck.slides[1]!, 1, "/assets")
    expect(s1).not.toContain('data-active="true"')
    expect(s1).toContain('data-click="1">First</li>')
    expect(s1).toContain('data-click="2">Second</li>')
    expect(s1).toContain('data-click="3">Third</li>')
    expect(s1).toContain("<pre><code>const x = &#39;&lt;tag&gt;&#39;</code></pre>")

    const s2 = renderSlideSectionHtml(deck.slides[2]!, 2, "/assets")
    expect(s2).toContain('<blockquote class="alook-slide-quote"><p>Keep <em>craft</em> tight.</p><cite>Alli &lt;Design&gt;</cite></blockquote>')
  })

  it("drops unsafe image URLs while preserving valid local assets", () => {
    const deck = parseSlidesDeck("![Bad](javascript:alert(1))\n\n![Good](./assets/ok.png)")
    const html = renderSlideSectionHtml(deck.slides[0]!, 0, "/assets")
    expect(html).not.toContain("javascript:")
    expect(html).toContain('src="/assets/ok.png"')
  })
})

describe("renderSlideCoverHtml", () => {
  it("renders only Slide 1 with theme, accent overrides, eager images, and optional Caveat font URL", () => {
    const md = [
      "<!-- theme: alook-dark -->",
      "<!-- font: sans -->",
      "<!-- accent: #5B7CFF -->",
      "",
      "# Ship *Faster* Together",
      "",
      "![Cover](./assets/cover.png)",
      "",
      "---",
      "",
      "## Hidden Slide Two",
    ].join("\n")

    const html = renderSlideCoverHtml({
      markdown: md,
      title: 'Launch <script>"x"</script>',
      assetBase: "/assets",
      caveatFontUrl: "/__fonts/caveat-latin.woff2",
      width: 1280,
      height: 800,
    })

    expect(html).toContain('data-theme="alook-dark"')
    expect(html).toContain('data-font="sans"')
    expect(html).toContain('data-slide-scope="cover"')
    expect(html).toContain('.alook-slide-stage{--slide-accent:#5B7CFF}')
    expect(html).toContain('@font-face{font-family:"Caveat";font-style:normal;font-weight:400 700;font-display:block;src:url("/__fonts/caveat-latin.woff2") format("woff2")}')
    expect(html).toContain('<title>Launch &lt;script&gt;&quot;x&quot;&lt;/script&gt;</title>')
    expect(html).toContain("Ship <em>Faster</em> Together")
    expect(html).toContain('src="/assets/cover.png" alt="Cover" loading="eager"')
    expect(html).not.toContain("Hidden Slide Two")
  })

  it("scopes custom themeCss to cover scope, sets data-theme=custom, and ignores unsafe caveatFontUrl", () => {
    const html = renderSlideCoverHtml({
      markdown: "<!-- class: brand -->\n\n# Custom Cover",
      themeCss: '@import url("https://evil.example/x.css"); .alook-slide-canvas.brand { background-image: url("./assets/bg.png"); }',
      assetBase: "/assets",
      caveatFontUrl: 'javascript:alert("xss")',
    })

    expect(html).toContain('data-theme="custom"')
    expect(html).toContain('[data-slide-scope="cover"] .alook-slide-canvas.brand')
    expect(html).toContain('url("/assets/bg.png")')
    expect(html).not.toContain("evil.example")
    expect(html).not.toContain("@font-face")
    expect(html).not.toContain("javascript:")
  })

  it("uses --font-brand fallback in builtin theme CSS and extracts brand-accent texts only when active", () => {
    expect(SLIDE_BUILTIN_THEME_CSS).toContain('var(--font-brand,"Caveat","Zhi Mang Xing",cursive)')
    expect(SLIDE_BUILTIN_THEME_CSS).not.toContain("--font-caveat")

    const alookDeck = parseSlidesDeck([
      "<!-- theme: alook-light -->",
      "",
      "# 2026 *\u8def\u7ebf\u56fe*",
      "",
      "Body *ignored* paragraph.",
      "",
      "> Keep *\u6838\u5fc3* tight.",
    ].join("\n"))
    expect(extractSlideBrandAccentTexts(alookDeck)).toEqual(["\u8def\u7ebf\u56fe", "\u6838\u5fc3"])

    const swissDeck = parseSlidesDeck("<!-- theme: swiss -->\n\n# 2026 *\u8def\u7ebf\u56fe*")
    expect(extractSlideBrandAccentTexts(swissDeck)).toEqual([])

    const customDeck = parseSlidesDeck(
      "<!-- kicker: \u5b63\u5ea6 -->\n\n# \u8def\u7ebf\u56fe\n\n---\n\n## Second",
    )
    expect(extractSlideBrandAccentTexts(customDeck, true)).toEqual([
      "\u5b63\u5ea6",
      "# \u8def\u7ebf\u56fe",
      "## Second",
    ])
  })
})
