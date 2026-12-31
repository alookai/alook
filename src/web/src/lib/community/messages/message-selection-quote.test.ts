import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { describe, expect, it } from "vitest"
import {
  buildCodeBlockQuote,
  buildHtmlPreviewBlockQuote,
  buildMermaidBlockQuote,
  buildTableBlockQuote,
  buildTextSelectionQuote,
  computeFloatingQuotePosition,
  formatQuotedBlockquote,
  formatQuotedSelectionPreview,
  formatQuoteSourceRef,
  MAX_SELECTION_QUOTE_CHARS,
  normalizeQuotedSelectionText,
  normalizeQuoteSourceRef,
  parseHtmlPreviewSelectionPayload,
  translateAndClipIframeSelectionRect,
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

  it("formats line-by-line blockquotes and collapses single-line selection previews", () => {
    expect(formatQuotedBlockquote("alpha\nbeta\n\ngamma")).toBe(
      "> alpha\n> beta\n>\n> gamma",
    )
    expect(
      formatQuotedBlockquote("alpha\nbeta", MAX_SELECTION_QUOTE_CHARS, "/Alook#5620/general#42"),
    ).toBe("> /Alook#5620/general#42\n> alpha\n> beta")
    expect(
      formatQuotedBlockquote("alpha", MAX_SELECTION_QUOTE_CHARS, "#9581"),
    ).toBe("> #9581\n> alpha")
    // Rejects viewer-relative DM refs and raw internal IDs from wire markdown
    expect(
      formatQuotedBlockquote("alpha", MAX_SELECTION_QUOTE_CHARS, "/.dm/peer#0042#9581"),
    ).toBe("> alpha")
    expect(
      formatQuotedBlockquote("alpha", MAX_SELECTION_QUOTE_CHARS, "msg_internal_123"),
    ).toBe("> alpha")
    expect(normalizeQuoteSourceRef("/server-id/channel-id#5")).toBeNull()

    expect(formatQuoteSourceRef({
      kind: "channel",
      serverHandle: "Alook#5620",
      channelName: "general",
      seq: 42,
    })).toBe("/Alook#5620/general#42")
    expect(formatQuoteSourceRef({
      kind: "thread",
      serverHandle: "Alook#5620",
      parentChannelName: "fix",
      rootSeq: 259,
      seq: 18,
    })).toBe("/Alook#5620/fix/#259#18")
    expect(formatQuoteSourceRef({ kind: "dm", seq: 9581 })).toBe("#9581")
    expect(formatQuoteSourceRef({ kind: "dm", seq: null })).toBeNull()
    expect(formatQuoteSourceRef({
      kind: "channel",
      serverHandle: "raw-server-id",
      channelName: "general",
      seq: 42,
    })).toBeNull()

    expect(formatQuotedSelectionPreview("line one\n\n  line   two")).toBe("line one line two")
    expect(
      formatQuotedSelectionPreview("<!-- c --> ||secret|| @Alice#1234 [alook-ui](x) $$x + y$$"),
    ).toBe("[Spoiler] @Alice Math: x + y")
    const quotedWithSyntax = buildTextSelectionQuote("m2", "||secret|| @Alice#1234")
    expect(quotedWithSyntax?.preview).toBe("[Spoiler] @Alice")
    expect(quotedWithSyntax?.quotedText).toBe("||secret|| @Alice#1234")
    expect(buildTextSelectionQuote("m1", "  alpha\r\nbeta  ", undefined, {
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch-1",
    })).toEqual({
      messageId: "m1",
      kind: "text",
      preview: "alpha beta",
      quotedText: "alpha\nbeta",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch-1",
    })
    expect(buildTextSelectionQuote("m1", "   ")).toBeNull()
  })

  it("builds capped code, mermaid, table, and html preview block quotes safely", () => {
    const longCode = Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1}`).join("\n")
    const codeQuote = buildCodeBlockQuote(longCode, "ts")!
    expect(codeQuote.kind).toBe("code")
    expect(codeQuote.preview).toBe("ts · const line1 = 1")
    expect(codeQuote.quotedText.startsWith("```ts\n")).toBe(true)
    expect(codeQuote.quotedText.endsWith("\n…\n```")).toBe(true)
    expect(codeQuote.quotedText.length).toBeLessThanOrEqual(MAX_SELECTION_QUOTE_CHARS)

    // Embedded triple backticks use a 4-backtick fence so Markdown never breaks
    const nestedFence = buildCodeBlockQuote("const md = '```ts\\nhi\\n```'", "js")!
    expect(nestedFence.quotedText.startsWith("````js\n")).toBe(true)
    expect(nestedFence.quotedText.endsWith("\n````")).toBe(true)

    const mermaidQuote = buildMermaidBlockQuote("flowchart TD\n  A --> B")!
    expect(mermaidQuote).toEqual({
      kind: "mermaid",
      preview: "Diagram",
      quotedText: "```mermaid\nflowchart TD\n  A --> B\n```",
    })

    const tableQuote = buildTableBlockQuote({
      headers: ["Module", "Owner"],
      rows: Array.from({ length: 15 }, (_, i) => [`svc-${i + 1}`, `owner-${i + 1}`]),
    })!
    expect(tableQuote.kind).toBe("table")
    expect(tableQuote.preview).toBe("Table · Module")
    expect(tableQuote.quotedText).toContain("| Module | Owner |")
    expect(tableQuote.quotedText).toContain("| … |  |")
    expect(tableQuote.quotedText.length).toBeLessThanOrEqual(MAX_SELECTION_QUOTE_CHARS)

    const escapedTableQuote = buildTableBlockQuote({
      headers: ["Expr"],
      rows: [["a\\|b"]],
    })!
    expect(escapedTableQuote.quotedText).toContain("| a\\\\\\|b |")

    expect(buildHtmlPreviewBlockQuote("dashboard.html")).toEqual({
      kind: "html",
      preview: "dashboard.html",
      quotedText: "[Web preview: dashboard.html]",
    })
  })
})

describe("computeFloatingQuotePosition", () => {
  it("centers above the selection when headroom exists", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 200, left: 300, right: 420, bottom: 220, width: 120, height: 20 },
      pillWidth: 80,
      pillHeight: 32,
      viewportWidth: 1024,
      viewportHeight: 768,
    })
    expect(pos).toEqual({
      left: 320,
      top: 160,
      placement: "above",
    })
  })

  it("flips below the selection when near the top viewport or boundary edge", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 24, left: 200, right: 300, bottom: 44, width: 100, height: 20 },
      pillWidth: 80,
      pillHeight: 32,
      viewportWidth: 1024,
      viewportHeight: 768,
      preferredPlacement: "above",
    })
    expect(pos).toEqual({
      left: 210,
      top: 52,
      placement: "below",
    })
  })

  it("places below the selection when preferredPlacement is below and bottom room exists", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 200, left: 100, right: 260, bottom: 224, width: 160, height: 24 },
      pillWidth: 80,
      pillHeight: 32,
      viewportWidth: 390,
      viewportHeight: 844,
      boundaryRect: { top: 64, left: 0, right: 390, bottom: 740, width: 390, height: 676 },
      preferredPlacement: "below",
      gap: 16,
    })
    expect(pos).toEqual({
      left: 140,
      top: 240,
      placement: "below",
    })
  })

  it("flips above the selection when preferredPlacement is below and bottom-clipped", () => {
    const pos = computeFloatingQuotePosition({
      selectionRect: { top: 688, left: 100, right: 260, bottom: 712, width: 160, height: 24 },
      pillWidth: 80,
      pillHeight: 32,
      viewportWidth: 390,
      viewportHeight: 844,
      boundaryRect: { top: 64, left: 0, right: 390, bottom: 740, width: 390, height: 676 },
      preferredPlacement: "below",
      gap: 16,
    })
    expect(pos).toEqual({
      left: 140,
      top: 640,
      placement: "above",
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

describe("HTML preview iframe selection payload and rect translation", () => {
  it("parses valid active/clear payloads, caps over-long host text, and rejects malformed payloads", () => {
    expect(parseHtmlPreviewSelectionPayload(null)).toBeNull()
    expect(parseHtmlPreviewSelectionPayload({ type: "other", text: "hi" })).toBeNull()
    expect(parseHtmlPreviewSelectionPayload({ type: "alook-html-selection", text: 123 })).toBeNull()

    expect(parseHtmlPreviewSelectionPayload({
      type: "alook-html-selection",
      text: "  hello\r\nworld  ",
      rect: { top: 10, left: 20, right: 120, bottom: 30, width: 100, height: 20 },
    })).toEqual({
      kind: "active",
      text: "hello\nworld",
      rect: { top: 10, left: 20, right: 120, bottom: 30, width: 100, height: 20 },
    })

    // Host enforces MAX_SELECTION_QUOTE_CHARS even if an iframe posts an uncapped string
    const overLong = parseHtmlPreviewSelectionPayload({
      type: "alook-html-selection",
      text: "z".repeat(MAX_SELECTION_QUOTE_CHARS + 200),
      rect: { top: 10, left: 20, right: 120, bottom: 30, width: 100, height: 20 },
    })
    expect(overLong?.kind).toBe("active")
    if (overLong?.kind === "active") {
      expect(overLong.text.length).toBe(MAX_SELECTION_QUOTE_CHARS)
      expect(overLong.text.endsWith("…")).toBe(true)
    }

    expect(parseHtmlPreviewSelectionPayload({
      type: "alook-html-selection",
      text: "",
      rect: null,
      reason: "blur",
    })).toEqual({ kind: "clear", reason: "blur" })

    expect(parseHtmlPreviewSelectionPayload({
      type: "alook-html-selection",
      text: "   \n ",
      rect: { top: 10, left: 20, right: 120, bottom: 30, width: 100, height: 20 },
    })).toEqual({ kind: "clear", reason: "selection" })

    // Invalid rects rejected
    for (const badRect of [
      { top: NaN, left: 0, right: 10, bottom: 10, width: 10, height: 10 },
      { top: 0, left: 0, right: 0, bottom: 10, width: 0, height: 10 },
      { top: 20, left: 0, right: 10, bottom: 10, width: 10, height: 10 },
      "not-a-rect",
    ]) {
      expect(parseHtmlPreviewSelectionPayload({
        type: "alook-html-selection",
        text: "hello",
        rect: badRect,
      })).toBeNull()
    }
  })

  it("translates iframe-local rects to host viewport coords and hides clipped selections", () => {
    const iframeRect = { top: 100, left: 50, right: 450, bottom: 350, width: 400, height: 250 }
    const clipRect = { top: 60, left: 20, right: 500, bottom: 500, width: 480, height: 440 }

    // Inside iframe and host container
    expect(translateAndClipIframeSelectionRect({
      iframeRect,
      selectionRect: { top: 25, left: 30, right: 150, bottom: 45, width: 120, height: 20 },
      clipRect,
      viewportWidth: 1024,
      viewportHeight: 768,
    })).toEqual({
      top: 125,
      left: 80,
      right: 200,
      bottom: 145,
      width: 120,
      height: 20,
    })

    // Scrolled above iframe viewport -> clipped out
    expect(translateAndClipIframeSelectionRect({
      iframeRect,
      selectionRect: { top: -30, left: 10, right: 100, bottom: -5, width: 90, height: 25 },
      clipRect,
      viewportWidth: 1024,
      viewportHeight: 768,
    })).toBeNull()

    // Scrolled below iframe viewport -> clipped out
    expect(translateAndClipIframeSelectionRect({
      iframeRect,
      selectionRect: { top: 260, left: 10, right: 100, bottom: 280, width: 90, height: 20 },
      clipRect,
      viewportWidth: 1024,
      viewportHeight: 768,
    })).toBeNull()

    // Inside iframe, but iframe top is scrolled above host scroll container clipRect -> clipped out
    expect(translateAndClipIframeSelectionRect({
      iframeRect: { top: -120, left: 50, right: 450, bottom: 130, width: 400, height: 250 },
      selectionRect: { top: 20, left: 10, right: 100, bottom: 40, width: 90, height: 20 },
      clipRect,
      viewportWidth: 1024,
      viewportHeight: 768,
    })).toBeNull()

    // Partially overlapping iframe bottom -> clamped to visible intersection
    expect(translateAndClipIframeSelectionRect({
      iframeRect,
      selectionRect: { top: 240, left: 20, right: 120, bottom: 270, width: 100, height: 30 },
      clipRect,
      viewportWidth: 1024,
      viewportHeight: 768,
    })).toEqual({
      top: 340,
      left: 70,
      right: 170,
      bottom: 350,
      width: 100,
      height: 10,
    })
  })

  it("localizes fallback table quote preview when headers are empty", () => {
    try {
      setLocale("zh-CN", { reload: false })
      const tableQuote = buildTableBlockQuote({ headers: [""], rows: [["val"]] })
      expect(tableQuote?.preview).toBe(m.community_messages_table_title())
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
