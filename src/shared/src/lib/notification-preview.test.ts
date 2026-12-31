import { describe, expect, it } from "vitest"
import {
  findHtmlCommentEnd,
  NOTIFICATION_TITLE_MAX_GRAPHEMES,
  sanitizeNotificationText,
  stripHtmlMarkupForNotification,
  stripNotificationMentionDiscriminators,
  stripOrphanPreviewMarkers,
  truncateNotificationText,
} from "./notification-preview"
import { messagePreview, messagePreviewText } from "./message-preview"

describe("notification preview sanitizer", () => {
  it("finds closed HTML comments in O(n) including short forms and unclosed bails", () => {
    expect(findHtmlCommentEnd("<!-->ok", 0, -1)).toBe(5)
    expect(findHtmlCommentEnd("<!--->ok", 0, -1)).toBe(6)
    expect(findHtmlCommentEnd("<!-- hi -->ok", 0, 8)).toBe(11)
    expect(findHtmlCommentEnd("<!-- unclosed", 0, -1)).toBe(-1)
    expect(findHtmlCommentEnd("<!-- after", 0, 2)).toBe(-1)
  })

  it("strips HTML comments, slide directives, and raw tags while keeping code, math, autolinks, and comparisons", () => {
    expect(stripHtmlMarkupForNotification("plain text")).toBe("plain text")
    expect(sanitizeNotificationText(stripHtmlMarkupForNotification("<!-- theme: dark --><b>Hello</b><br/><div>world</div>")))
      .toBe("Hello world")
    expect(stripHtmlMarkupForNotification("<span class=\"a\" data-id='b' data-n=42 disabled>Hi</span>"))
      .toBe("Hi")
    expect(stripHtmlMarkupForNotification("x < y and x<y && y>z and <https://example.test> and <a@b.test>"))
      .toBe("x < y and x<y && y>z and <https://example.test> and <a@b.test>")
    expect(stripHtmlMarkupForNotification("`<div class=\"x\">` and `<span>`"))
      .toBe("`<div class=\"x\">` and `<span>`")
    expect(stripHtmlMarkupForNotification("```html\n<b>raw</b>\n```\n<b>outside</b>"))
      .toBe("```html\n<b>raw</b>\n```\noutside")
    expect(stripHtmlMarkupForNotification("```html\n<b>unclosed"))
      .toBe("```html\n<b>unclosed")
    expect(stripHtmlMarkupForNotification("```html"))
      .toBe("```html")
    expect(stripHtmlMarkupForNotification("$$\\textcolor{#22c55e}{{\\lt}\\textbf{New Reply}{\\gt}}$$ <i>ok</i>"))
      .toBe("$$\\textcolor{#22c55e}{{\\lt}\\textbf{New Reply}{\\gt}}$$ ok")
    expect(stripHtmlMarkupForNotification("unclosed <div class=\"x and `unclosed and $$unclosed"))
      .toBe("unclosed <div class=\"x and `unclosed and $$unclosed")
    expect(stripHtmlMarkupForNotification("malformed </div bad> and <div attr=> and <123>"))
      .toBe("malformed </div bad> and <div attr=> and <123>")
    expect(stripHtmlMarkupForNotification("```ts\nconst x = 1\n"))
      .toBe("```ts\nconst x = 1\n")
  })

  it("strips orphan preview markers outside code spans", () => {
    expect(stripOrphanPreviewMarkers("plain")).toBe("plain")
    expect(stripOrphanPreviewMarkers("before [alook-html-preview](id1) [alook-ui](id2) after"))
      .toBe("before     after")
    expect(stripOrphanPreviewMarkers("keep `[alook-ui](id2)` and [alook-ui](unclosed\nnext"))
      .toBe("keep `[alook-ui](id2)` and [alook-ui](unclosed\nnext")
    expect(stripOrphanPreviewMarkers("keep `unclosed [alook-ui](id2)"))
      .toBe("keep `unclosed  ")
  })

  it("strips mention discriminators while keeping channel refs, emails, and standalone hashes", () => {
    expect(stripNotificationMentionDiscriminators("no mentions")).toBe("no mentions")
    expect(
      stripNotificationMentionDiscriminators(
        "Ping @Alice#1234, @Bob Smith#0042, @everyone, /team#0042/general#7, foo@bar#1234, @bad#12",
      ),
    ).toBe(
      "Ping @Alice, @Bob Smith, @everyone, /team#0042/general#7, foo@bar#1234, @bad#12",
    )
    expect(stripNotificationMentionDiscriminators("Hi @Alice! issue#1234 and @Bob#1234x"))
      .toBe("Hi @Alice! issue#1234 and @Bob#1234x")
  })

  it("sanitizes control chars, bidi overrides, and newlines while preserving ZWJ emoji", () => {
    expect(sanitizeNotificationText("")).toBe("")
    expect(sanitizeNotificationText("  a\u202Eb\x07\u2066\n\tc\u00A0👨‍👩‍👧‍👦\uFEFF  "))
      .toBe("ab c 👨‍👩‍👧‍👦")
  })

  it("truncates on grapheme-cluster boundaries without splitting ZWJ emoji or flags", () => {
    expect(truncateNotificationText("", 10)).toBe("")
    expect(truncateNotificationText("hello", 0)).toBe("")
    expect(truncateNotificationText("hello", 10)).toBe("hello")
    const exact80Flags = "🇺🇸".repeat(NOTIFICATION_TITLE_MAX_GRAPHEMES)
    expect(truncateNotificationText(exact80Flags, NOTIFICATION_TITLE_MAX_GRAPHEMES)).toBe(exact80Flags)
    const over80Flags = "🇺🇸".repeat(NOTIFICATION_TITLE_MAX_GRAPHEMES + 5)
    const cappedTitle = truncateNotificationText(over80Flags, NOTIFICATION_TITLE_MAX_GRAPHEMES)
    const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(cappedTitle)]
    expect(graphemes).toHaveLength(NOTIFICATION_TITLE_MAX_GRAPHEMES)
    expect(cappedTitle.endsWith("…")).toBe(true)

    const bodyWithZwj = `${"a".repeat(115)}👨‍👩‍👧‍👦tail`
    const cappedBody = truncateNotificationText(bodyWithZwj, 120, 120)
    expect(cappedBody).toBe(`${"a".repeat(115)}…`)
    expect(cappedBody.length).toBeLessThanOrEqual(120)
    expect(messagePreview({ content: bodyWithZwj })).toBe(`${"a".repeat(115)}…`)
  })

  it("preserves spoiler and redaction masking before truncation in notification mode", () => {
    const text = messagePreviewText({
      content: `||<b>secret</b>|| [REDACTED_TOKEN] <!-- hidden --> ${"x".repeat(140)}`,
    }, { forNotification: true })
    expect(text).toContain("[Spoiler]")
    expect(text).toContain("[redacted]")
    expect(text).not.toContain("secret")
    expect(text).not.toContain("REDACTED_TOKEN")
    expect(text).not.toContain("hidden")
  })

  it("handles large adversarial markup inputs in linear time without ReDoS", () => {
    const start = performance.now()
    expect(stripHtmlMarkupForNotification("<!--".repeat(10_000)).length).toBe(40_000)
    expect(stripHtmlMarkupForNotification("<div ".repeat(10_000)).length).toBe(50_000)
    expect(stripHtmlMarkupForNotification(`<div ${"a='".repeat(5_000)}>`).length).toBeGreaterThan(0)
    expect(stripOrphanPreviewMarkers("[alook-ui](".repeat(10_000)).length).toBe(110_000)
    expect(stripNotificationMentionDiscriminators(`${"@".repeat(10_000)}#1234`).length).toBeGreaterThan(0)
    const runs = Array.from({ length: 80 }, (_, i) => `${"`".repeat(i + 2)} x `).join("")
    const distinctBackticks = `${runs}${"a".repeat(8_000)} @Alice#1234 <b>tag</b>`
    expect(stripHtmlMarkupForNotification(distinctBackticks)).not.toContain("<b>")
    expect(stripNotificationMentionDiscriminators(distinctBackticks)).toContain("@Alice")
    expect(stripNotificationMentionDiscriminators(distinctBackticks)).not.toContain("#1234")
    const quoted = messagePreviewText({
      content: `${runs} \`[[> "in-code"]]\` and [[> "quoted text"]]`,
    })
    expect(quoted).toContain("quoted text")
    expect(quoted).toContain('[[> "in-code"]]')
    expect(performance.now() - start).toBeLessThan(1500)
  })
})
