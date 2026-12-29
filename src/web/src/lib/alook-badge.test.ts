import { describe, expect, it } from "vitest"
import {
  ALOOK_FAVICON_32_PNG_BASE64,
  BADGE_LEFT_BG,
  BADGE_RIGHT_BG,
  buildAlookBadgeDataUri,
  buildAlookBadgeUrl,
  buildInviteBadgeHtml,
  buildInviteBadgeMarkdown,
  DEFAULT_BADGE_LEFT_LABEL,
  DEFAULT_BADGE_RIGHT_LABEL,
  DEFAULT_INVITE_BADGE_RIGHT_LABEL,
  MAX_BADGE_LABEL_CODE_POINTS,
  measureBadgeTextWidth,
  renderAlookBadgeSvg,
  resolveBadgeLabels,
  resolveDefaultBadgeLeftLabel,
  sanitizeBadgeLabel,
} from "./alook-badge"

describe("alook-badge", () => {
  it("measures proportional ASCII, CJK, emoji, zero-width, and fallback glyphs", () => {
    expect(measureBadgeTextWidth("")).toBe(1)
    expect(measureBadgeTextWidth("WWWW")).toBeGreaterThan(measureBadgeTextWidth("iiii") * 2)
    // cjk-fixture
    expect(measureBadgeTextWidth("社区")).toBe(Math.ceil(2 * 11.2))
    expect(measureBadgeTextWidth("🚀")).toBe(Math.ceil(11.2))
    expect(measureBadgeTextWidth("❤\uFE0F")).toBe(Math.ceil(11.2))
    expect(measureBadgeTextWidth("🧑\u200D💻")).toBe(Math.ceil(2 * 11.2))
    expect(measureBadgeTextWidth("é")).toBe(Math.ceil(6.8))
  })

  it("sanitizes control characters and enforces the 64 code-point limit", () => {
    expect(sanitizeBadgeLabel("  Preview\u0000 studio\u007f  ")).toBe("Preview studio")
    expect(sanitizeBadgeLabel(" \u0001\u009f\uFFFE\uFFFF ")).toBeNull()
    expect(sanitizeBadgeLabel("")).toBeNull()

    const exact64Ascii = "a".repeat(MAX_BADGE_LABEL_CODE_POINTS)
    const over64Ascii = "a".repeat(MAX_BADGE_LABEL_CODE_POINTS + 1)
    const exact64Emoji = "🚀".repeat(MAX_BADGE_LABEL_CODE_POINTS)
    const over64Emoji = "🚀".repeat(MAX_BADGE_LABEL_CODE_POINTS + 1)

    expect(sanitizeBadgeLabel(exact64Ascii)).toBe(exact64Ascii)
    expect(sanitizeBadgeLabel(over64Ascii)).toBeNull()
    expect(sanitizeBadgeLabel(exact64Emoji)).toBe(exact64Emoji)
    expect(sanitizeBadgeLabel(over64Emoji)).toBeNull()
  })

  it("resolves default left label from serverName with truncation and fallback", () => {
    expect(resolveDefaultBadgeLeftLabel("Preview studio")).toBe("Preview studio")
    expect(resolveDefaultBadgeLeftLabel("   ")).toBe(DEFAULT_BADGE_LEFT_LABEL)
    expect(resolveDefaultBadgeLeftLabel(undefined)).toBe(DEFAULT_BADGE_LEFT_LABEL)
    expect(resolveDefaultBadgeLeftLabel("\u0000\u0001".repeat(40))).toBe(DEFAULT_BADGE_LEFT_LABEL)

    const longName = "🚀".repeat(MAX_BADGE_LABEL_CODE_POINTS + 5)
    expect(resolveDefaultBadgeLeftLabel(longName)).toBe("🚀".repeat(MAX_BADGE_LABEL_CODE_POINTS))
  })

  it("resolves badge labels with defaults and custom overrides", () => {
    expect(resolveBadgeLabels()).toEqual({
      left: DEFAULT_BADGE_LEFT_LABEL,
      right: DEFAULT_BADGE_RIGHT_LABEL,
    })
    expect(
      resolveBadgeLabels(
        { left: "   ", right: "" },
        { left: "Preview studio", right: DEFAULT_INVITE_BADGE_RIGHT_LABEL },
      ),
    ).toEqual({
      left: "Preview studio",
      right: "Join",
    })
    expect(resolveBadgeLabels({ left: "Team", right: "Chat" })).toEqual({
      left: "Team",
      right: "Chat",
    })
  })

  it("renders valid XML-escaped SVG and decodable data URIs", () => {
    const svg = renderAlookBadgeSvg("A & <B>", `"Join" 'us'`)
    expect(svg).toContain(`fill="${BADGE_LEFT_BG}"`)
    expect(svg).toContain(`fill="${BADGE_RIGHT_BG}"`)
    expect(svg).toContain(ALOOK_FAVICON_32_PNG_BASE64)
    expect(svg).toContain('aria-label="A &amp; &lt;B&gt;: &quot;Join&quot; &apos;us&apos;"')

    const uri = buildAlookBadgeDataUri({ left: "Preview studio", right: "Join" })
    expect(uri.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true)
    const decoded = decodeURIComponent(uri.slice("data:image/svg+xml;charset=utf-8,".length))
    expect(decoded).toBe(renderAlookBadgeSvg("Preview studio", "Join"))
    expect(buildAlookBadgeDataUri()).toContain(encodeURIComponent("Alook: Join us"))
  })

  it("builds canonical badge URLs across all 3 path tiers and escapes parentheses", () => {
    expect(buildAlookBadgeUrl("https://alook.ai/")).toBe("https://alook.ai/badge")
    expect(
      buildAlookBadgeUrl("https://alook.ai", { left: "Alook", right: "Join us" }),
    ).toBe("https://alook.ai/badge")
    expect(
      buildAlookBadgeUrl("https://alook.ai", { left: "Alook", right: "Join" }),
    ).toBe("https://alook.ai/badge/Join")
    expect(
      buildAlookBadgeUrl("https://alook.ai", { left: "Preview studio", right: "Join" }),
    ).toBe("https://alook.ai/badge/Preview%20studio/Join")
    expect(
      buildAlookBadgeUrl("https://alook.ai", { left: "Studio (Dev)", right: "Join (Now)" }),
    ).toBe("https://alook.ai/badge/Studio%20%28Dev%29/Join%20%28Now%29")
    expect(
      // cjk-fixture
      buildAlookBadgeUrl("https://alook.ai", { left: "研究社", right: "加入 🚀" }),
    ).toBe("https://alook.ai/badge/%E7%A0%94%E7%A9%B6%E7%A4%BE/%E5%8A%A0%E5%85%A5%20%F0%9F%9A%80")
  })

  it("escapes Markdown alt brackets/backslashes and keeps parentheses safe in URLs", () => {
    const invite = "https://alook.ai/c/invite/nC7ax53lwm"
    expect(
      buildInviteBadgeMarkdown(invite, "https://alook.ai", {
        left: "A & B [Dev] (1)\\x",
        right: "Join [Now]",
      }),
    ).toBe(
      "[![A & B \\[Dev\\] (1)\\\\x: Join \\[Now\\]]"
        + "(https://alook.ai/badge/A%20%26%20B%20%5BDev%5D%20%281%29%5Cx/Join%20%5BNow%5D)]"
        + "(https://alook.ai/c/invite/nC7ax53lwm)",
    )
    expect(buildInviteBadgeMarkdown(invite, "https://alook.ai")).toBe(
      "[![Alook: Join us](https://alook.ai/badge)](https://alook.ai/c/invite/nC7ax53lwm)",
    )
  })

  it("produces XSS-safe HTML snippets with escaped href, src, and alt attributes", () => {
    const html = buildInviteBadgeHtml(
      'https://alook.ai/c/invite/tok?x="><script>',
      "https://alook.ai",
      { left: 'A & B "Dev" <1>', right: "Join 'us'" },
    )
    expect(html).toBe(
      '<a href="https://alook.ai/c/invite/tok?x=&quot;&gt;&lt;script&gt;">'
        + '<img src="https://alook.ai/badge/A%20%26%20B%20%22Dev%22%20%3C1%3E/Join%20&apos;us&apos;" '
        + 'alt="A &amp; B &quot;Dev&quot; &lt;1&gt;: Join &apos;us&apos;" /></a>',
    )
    expect(html).not.toContain("<script>")
    expect(buildInviteBadgeHtml("https://alook.ai/c/invite/tok", "https://alook.ai")).toBe(
      '<a href="https://alook.ai/c/invite/tok">'
        + '<img src="https://alook.ai/badge" alt="Alook: Join us" /></a>',
    )
  })
})
