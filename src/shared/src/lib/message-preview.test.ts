import { describe, expect, it } from "vitest"
import { MESSAGE_PREVIEW_LENGTH } from "../constants/community"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../community/decision-card"
import { messagePreview, messagePreviewText } from "./message-preview"

describe("semantic message previews", () => {
  it("projects complete chat syntax and preserves literal code and filenames", () => {
    expect(messagePreviewText({ content: "**Hello** [read me](https://example.test/a_(b)) `file_name.ts`\n\n> second\n\n- third" }))
      .toBe("Hello read me file_name.ts second third")
    expect(messagePreviewText({ content: "界**界** /team#0042/design#7" })).toBe("界界 /team#0042/design#7")
    expect(messagePreviewText({ content: "界**界**，~~界~~。 @user#0042 https://example.test。Next" }))
      .toBe("界界，界。 @user#0042 https://example.test。Next")
    expect(messagePreviewText({ content: 'Agree with [[> /team#0042/design#7 "ship inline pills"]] today.' }))
      .toBe("Agree with “ship inline pills” today.")
  })

  it("masks spoilers and the existing redaction syntax without exposing hidden text", () => {
    const text = messagePreviewText({ content: "before ||**private** [secret](https://hidden.test)|| after [REDACTED_EMAIL] `a_[REDACTED_TOKEN]`" })
    expect(text).toBe("before [Spoiler] after [redacted] a_[redacted]")
    for (const hidden of ["private", "secret", "hidden.test", "REDACTED_EMAIL", "REDACTED_TOKEN"]) expect(text).not.toContain(hidden)
  })

  it("keeps block boundaries and supplies readable non-rendering labels", () => {
    expect(messagePreviewText({ content: "```ts\nconst file_name = 1\n```\n\n| Name | Value |\n| --- | --- |\n| a | b |\n\n$$x + y$$\n\n```mermaid\ngraph LR; A-->B\n```\n\n![a photo](https://example.test/a.png)" }))
      .toBe("Code: const file_name = 1 Name Value a b Math: x + y Diagram Photo: a photo")
  })

  it("retains typed HTML as literal safe text, as the body does", () => {
    expect(messagePreviewText({ content: "<b>literal</b> and x < y" })).toBe("<b>literal</b> and x < y")
  })

  it("uses exact HTML marker binding and includes attachment-only messages", () => {
    const html = { id: "html1", name: "page.html", contentType: "text/html", sizeBytes: 50 }
    expect(messagePreviewText({ content: "[alook-html-preview](html1)", attachments: [html] })).toBe("HTML preview")
    expect(messagePreviewText({ content: "[alook-html-preview](html1)\n\n[alook-html-preview](html1)", attachments: [html] })).toBe("HTML preview")
    for (const content of ["[alook-html-preview](missing)", "[alook-html-preview](html1 \"title\")", "x[alook-html-preview](html1)"]) {
      expect(messagePreviewText({ content, attachments: [html] })).toContain("alook-html-preview")
    }
    expect(messagePreviewText({ content: "[alook-html-preview](html1)", attachments: [{ ...html, sizeBytes: 2 * 1024 * 1024 + 1 }] })).toContain("alook-html-preview")
    expect(messagePreviewText({ attachments: [{ name: "photo_one.png", contentType: "image/png" }, { name: "clip.mp4", contentType: "video/mp4" }, { name: "voice.wav", contentType: "audio/wav" }, { name: "file_name.zip" }] }))
      .toBe("Photo: photo_one.png Video: clip.mp4 Audio: voice.wav Attachment: file_name.zip")
  })

  it("summarizes structured cards from their canonical metadata", () => {
    expect(messagePreviewText({ content: '{"internal":"data"}', approval: { friendshipId: "f1" } })).toBe("Friend request")
    expect(messagePreviewText({ botCreation: { requestId: "b1" } })).toBe("Bot creation request")
    expect(messagePreviewText({ type: "system", systemKind: "thread" })).toBe("Thread created")

    const card = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "发布窗口",
        questions: [
          { question: "哪天开会？", options: [{ label: "周四", recommended: true }, { label: "周五" }] },
        ],
      }),
      [{ userId: "u1", handle: "gus#1813" }],
    )
    expect(messagePreviewText({ content: "@gus#1813 legacy verbose text\n周四 (Recommended) / 周五", embeds: [card] }))
      .toBe("发布窗口")
    expect(messagePreviewText({ content: "legacy verbose text", decisionCard: card }))
      .toBe("发布窗口")
  })

  it("parses the entire message before the existing UTF-16 truncation", () => {
    const label = "x".repeat(MESSAGE_PREVIEW_LENGTH + 20)
    expect(messagePreview({ content: `[${label}](https://example.test)` })).toBe(`${"x".repeat(MESSAGE_PREVIEW_LENGTH - 1)}…`)
    expect(messagePreview({ content: `||${"hidden".repeat(100)}|| visible` })).toBe("[Spoiler] visible")
  })

  it("unwraps KaTeX styled-text and badge macros in double-dollar math without a Math: prefix", () => {
    expect(messagePreviewText({ content: "$$\\textcolor{#22c55e}{{\\lt}\\textbf{New Reply}{\\gt}}$$" }))
      .toBe("<New Reply>")
    expect(messagePreviewText({ content: "$$\\textcolor{#22c55e}{{\\lt}\\textbf{New Reply}{\\gt}}$$ Ready for review" }))
      .toBe("<New Reply> Ready for review")
    expect(messagePreviewText({ content: "$$\\colorbox{#dcfce7}{\\textcolor{#166534}{\\textsf{Passed}}}$$" }))
      .toBe("Passed")
    expect(messagePreviewText({ content: "$$\\fcolorbox{#22c55e}{#dcfce7}{\\small\\textbf{CI \\& QA 100\\%}}$$" }))
      .toBe("CI & QA 100%")
    expect(messagePreviewText({ content: "$${\\color{#ef4444} \\Large \\text{Blocked}}$$" }))
      .toBe("Blocked")
    expect(messagePreviewText({ content: "$$\\textcolor[HTML]{22c55e}{\\mathsf{LIVE}}$$" }))
      .toBe("LIVE")
    expect(messagePreviewText({ content: "$$\\mathrm{v2.0}\\ \\mathbf{Beta}\\,\\mathtt{ok}$$" }))
      .toBe("v2.0 Beta ok")
    expect(messagePreviewText({ content: "$$\\text{R\\&D \\_ 100\\% \\#1 \\{ok\\}}$$" }))
      .toBe("R&D _ 100% #1 {ok}")
    expect(messagePreviewText({ content: "$$\\textcolor{#22c55e}{{{{\\textbf{Nested}}}}}$$" }))
      .toBe("Nested")
    expect(messagePreviewText({ content: "$$\\textcolor{#22c55e}{\\textbf{C++ / v1.0 - Beta}}$$" }))
      .toBe("C++ / v1.0 - Beta")
  })

  it("keeps single-dollar currency/env vars and disabled Markdown traps as literal readable text", () => {
    expect(messagePreviewText({ content: "Price rose from $10 to $20" })).toBe("Price rose from $10 to $20")
    expect(messagePreviewText({ content: "echo $HOME and $PATH" })).toBe("echo $HOME and $PATH")
    expect(messagePreviewText({ content: "latency ~100ms~200ms range" })).toBe("latency ~100ms~200ms range")
    expect(messagePreviewText({ content: "[docs]: https://example.com\nBody text" })).toBe("[docs]: https://example.com Body text")
    expect(messagePreviewText({ content: "export default {\n  async fetch() {\n\n    const a = 1;\n  }\n}" }))
      .not.toContain("Code:")
  })

  it("keeps real double-dollar math, unbalanced braces, and deep nesting prefixed with Math:", () => {
    expect(messagePreviewText({ content: "$$x + y$$" })).toBe("Math: x + y")
    expect(messagePreviewText({ content: "$$a^2 + b^2$$" })).toBe("Math: a^2 + b^2")
    expect(messagePreviewText({ content: "$$x$$" })).toBe("Math: x")
    expect(messagePreviewText({ content: "$$x \\lt y$$" })).toBe("Math: x \\lt y")
    expect(messagePreviewText({ content: "$$\\frac{1}{2}$$" })).toBe("Math: \\frac{1}{2}")
    expect(messagePreviewText({ content: "$$\\textcolor{red}{x^2 + 1}$$" })).toBe("Math: \\textcolor{red}{x^2 + 1}")
    expect(messagePreviewText({ content: "$$\\mathbf{x} + \\mathbf{y}$$" })).toBe("Math: \\mathbf{x} + \\mathbf{y}")
    expect(messagePreviewText({ content: "$$\\textcolor{#22c55e}{\\textbf{Unclosed}$$" }))
      .toBe("Math: \\textcolor{#22c55e}{\\textbf{Unclosed}")
    expect(messagePreviewText({ content: "$$\\textbf{Extra}}$$" }))
      .toBe("Math: \\textbf{Extra}}")
    expect(messagePreviewText({ content: "$$\\textcolor{red}{}$$" }))
      .toBe("Math: \\textcolor{red}{}")

    const deep = `${"\\text{".repeat(40)}deep${"}".repeat(40)}`
    expect(messagePreviewText({ content: `$$${deep}$$` })).toBe(`Math: ${deep}`)

    const deepBraces = `\\textbf{${"{".repeat(40)}deep${"}".repeat(40)}}`
    expect(messagePreviewText({ content: `$$${deepBraces}$$` })).toBe(`Math: ${deepBraces}`)
  })
})
