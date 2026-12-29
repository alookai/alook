import { describe, expect, it } from "vitest"
import { ALOOK_FORWARD_EMBED_KIND, formatForwardedMessagePreview } from "../community/forward"
import { ALOOK_PAGE_EMBED_KIND } from "../community/page"
import { messagePreview, messagePreviewText } from "./message-preview"
import {
  formatSelectionQuotePreview,
  messagePreviewCore,
  messagePreviewCoreText,
  sanitizeInlinePreviewMarkup,
} from "./message-preview-core"
import { formatPlainMessagePreview } from "./plain-message-preview"
import {
  stripHtmlMarkup,
  stripMentionDiscriminators,
  stripOrphanPreviewMarkers,
} from "./notification-preview"

const ALL_SIX_SYNTAXES = [
  'Agree with [[> #42 "ship \\"clean\\" preview"]] now',
  "hide ||top secret payload|| safely",
  "orphan [alook-html-preview](missing-1) and [alook-ui](missing-2) markers",
  "<!-- slide: theme=dark --> visible `<!-- literal -->` <br/>",
  "ping @Alice#1234 in /team#0042/design#7 not foo@bar#1234 or #1234 or `@Bob#5678`",
  "cost $5 and $$\\textcolor{#22c55e}{\\textbf{Passed}}$$ plus $$x + y$$",
].join("\n")

describe("unified message preview 6-syntax x 3-mode matrix", () => {
  it("sanitizes all 6 syntaxes in single-line mode while preserving safe literals", () => {
    const out = messagePreviewText({ content: ALL_SIX_SYNTAXES })
    expect(out).toContain('“ship "clean" preview”')
    expect(out).toContain("hide [Spoiler] safely")
    expect(out).not.toContain("top secret payload")
    expect(out).not.toContain("alook-html-preview")
    expect(out).not.toContain("alook-ui")
    expect(out).not.toContain("slide: theme=dark")
    expect(out).toContain("<!-- literal -->")
    expect(out).toContain("<br/>")
    expect(out).toContain("ping @Alice in /team#0042/design#7")
    expect(out).not.toContain("@Alice#1234")
    expect(out).toContain("foo@bar#1234")
    expect(out).toContain("#1234")
    expect(out).toContain("@Bob#5678")
    expect(out).toContain("cost $5 and Passed plus Math: x + y")
    expect(out).not.toContain("$$")
    expect(out).not.toContain("\n")
  })

  it("sanitizes all 6 syntaxes in multiline mode while preserving intentional line breaks", () => {
    const out = messagePreviewText({ content: ALL_SIX_SYNTAXES }, { multiline: true })
    const lines = out.split("\n")
    expect(lines.length).toBeGreaterThanOrEqual(5)
    expect(out).toContain('“ship "clean" preview”')
    expect(out).toContain("hide [Spoiler] safely")
    expect(out).not.toContain("top secret payload")
    expect(out).not.toContain("alook-html-preview")
    expect(out).not.toContain("alook-ui")
    expect(out).not.toContain("slide: theme=dark")
    expect(out).toContain("<!-- literal -->")
    expect(out).toContain("<br/>")
    expect(out).toContain("ping @Alice in /team#0042/design#7")
    expect(out).not.toContain("@Alice#1234")
    expect(out).toContain("cost $5 and Passed plus Math: x + y")
    expect(out).not.toContain("$$")

    const capped = messagePreviewCoreText(
      { content: "first line long text\nsecond line\nthird line" },
      { mode: "multiline", maxLines: 2, maxLineLength: 10 },
    )
    expect(capped.split("\n")).toHaveLength(2)
    expect(capped.split("\n")[0]!.length).toBeLessThanOrEqual(10)
  })

  it("sanitizes all 6 syntaxes plus raw HTML tags in notification mode", () => {
    const out = messagePreviewText({ content: ALL_SIX_SYNTAXES }, { forNotification: true })
    expect(out).toContain('“ship "clean" preview”')
    expect(out).toContain("hide [Spoiler] safely")
    expect(out).not.toContain("top secret payload")
    expect(out).not.toContain("alook-html-preview")
    expect(out).not.toContain("alook-ui")
    expect(out).not.toContain("slide: theme=dark")
    expect(out).not.toContain("<br/>")
    expect(out).toContain("ping @Alice in /team#0042/design#7")
    expect(out).not.toContain("@Alice#1234")
    expect(out).toContain("cost $5 and Passed plus Math: x + y")
  })

  it("sanitizes all 6 syntaxes in inline markup mode while keeping bold/code intact", () => {
    expect(sanitizeInlinePreviewMarkup("")).toBe("")
    expect(sanitizeInlinePreviewMarkup(null)).toBe("")
    const inline = sanitizeInlinePreviewMarkup([
      "```ts",
      "# **Deploy** `app.ts` [docs](https://example.test) ![img](https://example.test/a.png)",
      "```",
      '[[> #7 "quote\\nline"]] ||hidden|| <!-- note --> [alook-ui](x) @Alice#1234',
      "keep `@Bob#5678` `||lit||` `$$a$$` $5 $$\\textbf{OK}$$ $$x + y$$ [REDACTED_TOKEN]",
    ].join("\n"))
    expect(inline).toContain("**Deploy** `app.ts` docs Photo: img")
    expect(inline).toContain("[Spoiler]")
    expect(inline).not.toContain("hidden")
    expect(inline).not.toContain("note")
    expect(inline).not.toContain("alook-ui")
    expect(inline).toContain("@Alice")
    expect(inline).not.toContain("@Alice#1234")
    expect(inline).toContain("`@Bob#5678` `||lit||` `$$a$$`")
    expect(inline).toContain("$5 OK Math: x + y [redacted]")
    expect(sanitizeInlinePreviewMarkup("![](https://example.test/a.png) `unclosed")).toBe("Photo `unclosed")
    expect(sanitizeInlinePreviewMarkup("$$   $$")).toBe("")
  })

  it("handles multiline inline quotes, fenced code protection, multiline spoilers, and grapheme-safe truncation", () => {
    expect(messagePreviewText({ content: '[[> #9 "line one\nline two"]]' })).toBe("“line one line two”")
    expect(
      messagePreviewText({ content: '```md\n[[> #9 "inside\nfence"]]\n```\n[[> #10 "outside\nfence"]]' }),
    ).toContain("“outside fence”")
    expect(
      messagePreviewText({ content: 'keep `[[> #9 "in\ncode"]]` and \\[[> #10 "escaped\nquote"]]' }),
    ).toContain("in code")
    expect(messagePreviewText({ content: `||line1\n${"secret".repeat(40)}|| visible` })).toBe("[Spoiler] visible")
    const zwj = `${"a".repeat(116)}👨‍👩‍👧‍👦end`
    const clipped = messagePreview({ content: zwj })
    expect(clipped).toBe(`${"a".repeat(116)}…`)
    expect(clipped).not.toContain("\u200D")
    expect(messagePreviewCore({ content: zwj })).toBe(`${"a".repeat(116)}…`)
    expect(formatSelectionQuotePreview("plain  text\nline")).toBe("plain text line")
    expect(formatSelectionQuotePreview("||secret|| @Alice#1234")).toBe("[Spoiler] @Alice")
  })

  it("protects fenced code blocks in HTML, marker, and mention discriminator helpers", () => {
    const fenced = "```md\n<!-- keep -->\n[alook-ui](keep)\n@Keep#1234\n```\n<!-- drop --> [alook-ui](drop) @Drop#1234"
    expect(stripHtmlMarkup(fenced, { stripTags: false })).toContain("<!-- keep -->")
    expect(stripHtmlMarkup(fenced, { stripTags: false })).not.toContain("<!-- drop -->")
    expect(stripOrphanPreviewMarkers(fenced)).toContain("[alook-ui](keep)")
    expect(stripOrphanPreviewMarkers(fenced)).not.toContain("[alook-ui](drop)")
    expect(stripMentionDiscriminators(fenced)).toContain("@Keep#1234")
    expect(stripMentionDiscriminators(fenced)).not.toContain("@Drop#1234")
  })

  it("supports emailSendApproval, pages, structured cards, and embed fallbacks", () => {
    expect(messagePreviewText({ content: "", emailSendApproval: { summary: { subject: "Quarterly Invoice" } } }))
      .toBe("Email approval: Quarterly Invoice")
    expect(messagePreviewText({ content: "", emailSendApproval: { summary: { subject: "" } } }))
      .toBe("Email send request")
    expect(
      messagePreviewText({
        content: "",
        embeds: [
          {
            kind: "email_send_approval",
            approvalId: "emap_1",
            triggerId: "tr_1",
            botId: "b1",
            accountEmail: "bot@alook.ai",
            digest: "a".repeat(64),
            summary: {
              to: ["user@example.test"],
              cc: [],
              bcc: [],
              subject: "Embed Subject",
              attachmentCount: 0,
              attachments: [],
              bodyTruncated: false,
              bodyCharLength: 4,
            },
            expiresAt: "2026-12-30T00:00:00.000Z",
            status: "pending",
          },
        ],
      }),
    ).toBe("Email approval: Embed Subject")
    expect(messagePreviewText({ content: "", pages: [{ title: "Launch Spec" }] })).toBe("Launch Spec")
    expect(
      messagePreviewText({
        content: "",
        embeds: [
          {
            kind: ALOOK_PAGE_EMBED_KIND,
            id: "pg_1",
            type: "docs",
            title: "Embedded Doc",
          },
        ],
      }),
    ).toBe("Embedded Doc")
    expect(messagePreviewCoreText({ serverSetup: { name: "Acme" } })).toBe("Server setup request: Acme")
    expect(messagePreviewCoreText({ serverSetup: {} })).toBe("Server setup request")
    expect(messagePreviewCoreText({ botTrigger: { targetName: "Digest" } })).toBe("Trigger request: Digest")
    expect(messagePreviewCoreText({ botTrigger: {} })).toBe("Trigger request")
    expect(messagePreviewCoreText({ embeds: [{ title: "Generic Embed" }] })).toBe("Generic Embed")
    expect(messagePreviewCoreText({ systemKind: "thread" })).toBe("Thread created")
    expect(messagePreviewCoreText({ content: "Hello world" }, { maxLineLength: 6 })).toBe("Hello…")
  })

  it("sanitizes forwarded single-message previews through the remark-free plain preview pipeline", () => {
    expect(formatPlainMessagePreview("")).toBe("")
    expect(formatPlainMessagePreview(null)).toBe("")
    expect(formatPlainMessagePreview("**Plain** `code.ts` @Bob#0042")).toBe("Plain code.ts @Bob")
    expect(
      formatPlainMessagePreview(
        "# **Title**\n> _sub_ ~~old~~ `unclosed\n- $$a + b$$ ||secret|| [alook-ui](x) <!-- c --> [REDACTED_TOKEN]",
      ),
    ).toBe("Title sub old `unclosed Math: a + b [Spoiler] [redacted]")
    const out = formatForwardedMessagePreview({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "channel",
      items: [
        {
          authorName: "Alice",
          content: "<!-- note --> **Hi** @Bob#0042 ||hidden|| [alook-ui](x) $$a + b$$",
          createdAt: "2026-12-29T12:00:00.000Z",
        },
      ],
    })
    expect(out).toBe("Forwarded: Hi @Bob [Spoiler] Math: a + b")
    expect(out).not.toContain("hidden")
    expect(out).not.toContain("alook-ui")
    expect(out).not.toContain("#0042")
  })

  it("handles adversarial inputs in sanitizeInlinePreviewMarkup in linear time", () => {
    const t0 = performance.now()
    expect(sanitizeInlinePreviewMarkup("||".repeat(10_000)).length).toBeGreaterThan(0)
    expect(sanitizeInlinePreviewMarkup("$$".repeat(10_000)).length).toBeGreaterThanOrEqual(0)
    expect(sanitizeInlinePreviewMarkup('[[> "'.repeat(5_000)).length).toBeGreaterThan(0)
    expect(performance.now() - t0).toBeLessThan(1500)
  })
})
