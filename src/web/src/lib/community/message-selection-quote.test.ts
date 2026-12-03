import { describe, expect, it } from "vitest"
import {
  composeQuotedMessageMarkdown,
  computeFloatingQuotePosition,
  formatQuotedBlockquote,
  formatQuotedSelectionPreview,
  MAX_SELECTION_QUOTE_CHARS,
  normalizeQuotedSelectionText,
} from "./message-selection-quote"

describe("message-selection-quote formatting", () => {
  it("normalizes line endings, trims outer whitespace, and ignores blank selections", () => {
    expect(normalizeQuotedSelectionText("   \r\n  ")).toBe("")
    expect(normalizeQuotedSelectionText("  first line\r\nsecond line\rthird  ")).toBe(
      "first line\nsecond line\nthird",
    )
  })

  it("caps quoted text at 1,000 characters without splitting surrogate pairs", () => {
    const exact = "a".repeat(MAX_SELECTION_QUOTE_CHARS)
    expect(normalizeQuotedSelectionText(exact)).toBe(exact)

    const over = "a".repeat(MAX_SELECTION_QUOTE_CHARS + 50)
    const capped = normalizeQuotedSelectionText(over)
    expect(capped.length).toBe(MAX_SELECTION_QUOTE_CHARS)
    expect(capped.endsWith("…")).toBe(true)

    // Place a surrogate-pair emoji directly across index 998..999 so a naive slice at 999 would leave an orphan high surrogate.
    const withBoundaryEmoji = `${"x".repeat(MAX_SELECTION_QUOTE_CHARS - 2)}🚀tail`
    const safeCapped = normalizeQuotedSelectionText(withBoundaryEmoji)
    expect(safeCapped.length).toBeLessThanOrEqual(MAX_SELECTION_QUOTE_CHARS)
    expect(safeCapped.endsWith("…")).toBe(true)
    const beforeEllipsis = safeCapped.charCodeAt(safeCapped.length - 2)
    expect(beforeEllipsis < 0xd800 || beforeEllipsis > 0xdbff).toBe(true)
  })

  it("formats line-by-line blockquotes and prepends them with a blank line before body", () => {
    expect(formatQuotedBlockquote("alpha\nbeta\n\ngamma")).toBe(
      "> alpha\n> beta\n>\n> gamma",
    )
    expect(composeQuotedMessageMarkdown("Sounds good!", "alpha\nbeta")).toBe(
      "> alpha\n> beta\n\nSounds good!",
    )
    expect(composeQuotedMessageMarkdown("Plain reply", undefined)).toBe("Plain reply")
    expect(composeQuotedMessageMarkdown("Plain reply", "   ")).toBe("Plain reply")
    expect(composeQuotedMessageMarkdown("", "Only quote")).toBe("> Only quote")
    expect(formatQuotedSelectionPreview("line one\n\n  line   two")).toBe("line one line two")
  })
})

describe("computeFloatingQuotePosition", () => {
  it("centers above the selection when headroom exists", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 200, left: 300, right: 420, bottom: 220, width: 120, height: 20 },
      pillWidth: 84,
      pillHeight: 34,
      viewportWidth: 1024,
      viewportHeight: 768,
    })
    expect(pos).toEqual({
      left: 318,
      top: 158,
      placement: "above",
    })
  })

  it("flips below the selection when near the top viewport or boundary edge", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 24, left: 200, right: 300, bottom: 44, width: 100, height: 20 },
      pillWidth: 84,
      pillHeight: 34,
      viewportWidth: 1024,
      viewportHeight: 768,
    })
    expect(pos).toEqual({
      left: 208,
      top: 52,
      placement: "below",
    })
  })

  it("clamps horizontally inside viewport and scroller boundary margins", () => {
    const leftClamped = computeFloatingQuotePosition({
      selectionRect: { top: 200, left: 4, right: 20, bottom: 220, width: 16, height: 20 },
      pillWidth: 84,
      pillHeight: 34,
      viewportWidth: 600,
      viewportHeight: 600,
      boundaryRect: { top: 60, left: 40, right: 560, bottom: 540, width: 520, height: 480 },
    })
    expect(leftClamped.left).toBe(52)

    const rightClamped = computeFloatingQuotePosition({
      selectionRect: { top: 200, left: 540, right: 558, bottom: 220, width: 18, height: 20 },
      pillWidth: 84,
      pillHeight: 34,
      viewportWidth: 600,
      viewportHeight: 600,
      boundaryRect: { top: 60, left: 40, right: 560, bottom: 540, width: 520, height: 480 },
    })
    expect(rightClamped.left).toBe(464)
  })
})
