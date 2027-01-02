import { describe, expect, it, vi } from "vitest"
import type { Root } from "mdast"
import { MESSAGE_PREVIEW_LENGTH } from "../constants/community"
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../community/decision-card"
import { chatMarkdownProcessor } from "./chat-markdown"
import {
  BOT_WEBHOOK_PROVIDER_LABELS,
  BOT_WEBHOOK_PROVIDERS,
  isBotWebhookProvider,
} from "../community/bot-webhook-providers"
import { messagePreview, messagePreviewText } from "./message-preview"
import { formatPlainMessagePreview, sanitizeInlinePreviewMarkup } from "./plain-message-preview"
import { stripHtmlMarkup, stripOrphanPreviewMarkers } from "./notification-preview"
import { REDACTED } from "./redaction"

describe("semantic message previews", () => {
  it("projects complete chat syntax and preserves literal code and filenames", () => {
    expect(messagePreviewText({ content: "**Hello** [read me](https://example.test/a_(b)) `file_name.ts`\n\n> second\n\n- third" }))
      .toBe("Hello read me file_name.ts second third")
    expect(messagePreviewText({ content: "界**界** /team#0042/design#7" })).toBe("界界 /team#0042/design#7")
    expect(messagePreviewText({ content: "界**界**，~~界~~。 @user#0042 https://example.test。Next" })) // cjk-fixture
      .toBe("界界，界。 @user https://example.test。Next") // cjk-fixture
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
    expect(messagePreviewText({ content: "[alook-html-preview](html1)", attachments: [html] })).toBe("Web preview")
    expect(
      messagePreviewText({ content: "[alook-html-preview](html1)\n\n[alook-html-preview](html1)", attachments: [html] }),
    ).toBe("Web preview")
    for (const content of ["[alook-html-preview](missing)", "[alook-html-preview](html1 \"title\")", "x[alook-html-preview](html1)"]) {
      expect(messagePreviewText({ content, attachments: [html] })).not.toContain("alook-html-preview")
    }
    expect(
      messagePreviewText({
        content: "[alook-html-preview](html1)",
        attachments: [{ ...html, sizeBytes: 2 * 1024 * 1024 + 1 }],
      }),
    ).toBe("Web preview")
    const ui = { id: "ui1", name: "plan.jsx", contentType: "text/jsx", sizeBytes: 250 }
    expect(messagePreviewText({ content: "[alook-ui](ui1)", attachments: [ui] })).toBe("Interactive card")
    expect(messagePreviewText({ content: "Pick one:\n\n[alook-ui](ui1)\n\n[alook-ui](ui1)", attachments: [ui] })).toBe("Pick one: Interactive card")
    expect(messagePreviewText({ content: "[alook-ui](missing)", attachments: [ui] })).not.toContain("alook-ui")
    expect(messagePreviewText({ attachments: [{ name: "photo_one.png", contentType: "image/png" }, { name: "clip.mp4", contentType: "video/mp4" }, { name: "voice.wav", contentType: "audio/wav" }, { name: "file_name.zip" }] }))
      .toBe("Photo: photo_one.png Video: clip.mp4 Audio: voice.wav Attachment: file_name.zip")
  })

  it("renders sticker attachments as Sticker without leaking the raw filename", () => {
    expect(messagePreviewText({
      attachments: [{
        id: "st1",
        name: "secret_meme_99.webp",
        contentType: "image/webp",
        displayMode: "sticker",
      }],
    })).toBe("Sticker")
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

  it("matches chatMarkdownProcessor AST output across 500 seeded markdown documents and adversarial edge cases", { timeout: 20_000 }, () => {
    type AstNode = {
      type: string
      value?: string
      alt?: string | null
      lang?: string | null
      discriminator?: string
      children?: AstNode[]
    }
    function referencePreview(content: string): string {
      const cleaned = stripHtmlMarkup(content, { stripTags: false })
      const tree = chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(cleaned)) as Root
      function readable(node: AstNode): string {
        const children = () => (node.children ?? []).map(readable)
        switch (node.type) {
          case "spoiler": return "[Spoiler]"
          case "inlineQuote": return node.value ? `“${node.value}”` : ""
          case "image":
          case "imageReference": return node.alt ? `Photo: ${node.alt}` : "Photo"
          case "mention": return node.value ?? ""
          case "code": return node.lang?.toLowerCase() === "mermaid" ? "Diagram" : `Code: ${node.value ?? ""}`
          case "math":
          case "inlineMath": return `Math: ${node.value ?? ""}`
          case "break":
          case "thematicBreak": return " "
          case "definition":
          case "footnoteDefinition": return ""
          case "root":
          case "blockquote":
          case "list":
          case "listItem":
          case "table":
          case "tableRow": return children().join(" ")
          default: return node.children ? children().join("") : node.value ?? ""
        }
      }
      return stripOrphanPreviewMarkers(readable(tree as unknown as AstNode))
        .replace(REDACTED, "[redacted]")
        .replace(/\s+/gu, " ")
        .trim()
    }

    const edgeCases = [
      "[multi\nline](https://example.test)",
      "![multi\nline](https://example.test/a.png)",
      "`unclosed\nbacktick`",
      "$$x +\ny$$",
      "$$x $$b",
      "$$  x  $$b",
      "$$ a",
      "$$ a\nb",
      "$$   $$",
      "$$$ x $$$",
      "$$$ a\nb\n$$$",
      "> quote\nlazy continuation\n| A | B |\n| --- | --- |\n| 1 | 2 |",
      "> `code\n> end`",
      "> [link\n> text](https://x.com)",
      "> **bold\n> end**",
      "> ||secret\n> end||",
      "> hello\\\n> world",
      "> | A | B |\n> | --- | --- |\n> | 1 | 2 |",
      "> Header\n> :---\n> Cell",
      "## # ",
      "####### seven hashes",
      "#foo",
      "# foo \\#",
      "# ###",
      "` code `",
      "**a_b_**",
      "@Alice*b*#0001",
      "```ts\\x\ncode\n```",
      "1.x not a list",
      "1234567890. ten digits",
      "**𠮷**", // cjk-fixture
      "    # indented heading",
      "\t# tab heading",
      "\uFEFF# heading",
      "hello\r# heading",
      "hello\r> quote",
      "hello\r- item",
      "hello\r---",
      "a\r```ts\rcode\r```",
      "- [x] \nnext line",
      "- [x] done item",
      "- [\t] hello",
      "- [\t]\nnext",
      "1. [\t] hello",
      "-  [\t] hello",
      "  - [\t] hello",
      "10. [\t] hello",
      "-\t[\t] hello",
      "1.\t[\t] hello",
      "-\t[x] hello",
      "1. - nested\n",
      "Hello world\n2. second line",
      "Hello world\n1. second line",
      "1. a\n2. b",
      "1. a\n2.",
      "1. first\n   wrapped\n2. second",
      "1. item\n 2. subitem",
      "-\n  2. sub",
      "-\n  [x] item",
      "  - a\n\t2. b",
      "-   item\n\t```\n  @Alice#0001\n\t```",
      "```mermaid\u00a0foo\nA-->B\n```",
      "```\u00a0mermaid\nA-->B\n```",
      "[hello](a\x01b)",
      "https://example.com/\x01*bold*x",
      "[_em_]",
      "- item\n  2. subitem",
      "- item\n  -",
      "- hello\\\nworld",
      "- item 1\n    - nested item",
      "- item 1\n    ```ts\n    code\n    ```",
      "- item\n  ```\n  code\n```\nhello",
      "- item\n  ~~~\n  code\n~~~\nhello",
      "- item\n  $$\n  code\n$$\nhello",
      "- [x] |\r\n| A | B |\n| --- | --- |\n| 1 | 2 |",
      "- | A | B |\n  | --- | --- |\n  | 1 | 2 |",
      "Header\n:---\nCell",
      "Header\n|---|",
      "Name | Value\n:--- | ---:\na | b",
      "| A |\n---",
      "| A |\n:---:",
      "| `a | b` | c |\n| --- | --- |\n| 1 | 2 |",
      "| A | B |\n| --- | --- |\n$$x$$ | y",
      "| ||secret|| | B |\n| --- | --- |",
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n||secret||",
      "| A | B |\n| --- | --- |\n| 1 | 2 |\nplain\nA | B\n:--- | ---:\n1 | 2",
      "<123@example.com>",
      "<+a@example.com>",
      `<https://example.com/${"a".repeat(600)}>`,
      "https://example.com/a**b**c",
      "https://example.com/a~~b~~c",
      "https://example.com/a||b||c",
      "https://example.com/a`b`c",
      "https://example.com/a\\*b",
      "https://example.com/a[b](c)",
      "https://example.com/a$$b$$c",
      "www.example.com/a**b**c",
      "||https://example.com/a||b",
      "*https://example.com/a*b",
      "**https://example.com/a**b",
      "~~https://example.com/a~~b",
      "*www.example.com/a*b",
      "~~www.example.com/a~~b",
      "||a *b|| c*d*",
      "||a ~~b|| c~~d~~",
      "Hello [^1]\n\n[^1]: footnote text",
      "[^1]: only footnote",
      "hello\\",
      "hello\\\n\nnext",
      "hello\\\\\nworld",
      "||[a||](https://x.com)",
      "||<https://x.com/||>||",
      "||@Alice||#0001",
      "*@Alice*#0001",
      "*<https://x.com/*>",
      "~~@Alice~~#0001",
      "[foo @Alice](https://x.com)#0001",
      "[$$a]b$$](https://x.com)",
      "[@Alice]foo#0001](https://x.com)",
      "[https://example.com/?@Alice]foo#0001](https://y.com)",
      "[a](<https://x.com>\"title\")",
      "[a](https://x.com (a(b)))",
      "[<https://x.com/]> b](https://y.com)",
      "![~~old~~](https://x.com/a.png)",
      "![_em_](https://x.com/a.png)",
      "![||secret||](https://x.com/a.png)",
      "![<https://x.com>](https://x.com/a.png)",
      "@Alice\\*Bob#0001",
      "@Alice<https://x.com>#0001",
      "@Alice$$x$$#0001",
      "<!-- comment --> hello",
      "<script>alert(1)</script>",
      "hello\0world",
      "[REDACTED_EMAIL]> ||~~del~~<b>tag</b>||a_b_c",
      "a**（hello）**b", // cjk-fixture
      "a~~（hello）~~b", // cjk-fixture
      "a||（hello）||b", // cjk-fixture
      "界**（界）**界", // cjk-fixture
      "| a\n| ---\n| 1",
      "| `foo | @Alice#0001`\n| ---\n| 1",
      "||foo *bar|| baz*qux*",
      "||foo **bar|| baz**qux**",
      "||foo ~~bar|| baz~~qux~~",
      "||foo _bar|| baz_qux_",
      "1. first\n- bullet\n2. second",
      "- a\n  1. nested\n- b\n  2. literal",
      "1. first\n2) second",
      "- a\n      - b",
      "    - item",
      "1. a\n  1. nested",
    ]
    for (const sample of edgeCases) {
      expect(messagePreviewText({ content: sample }), sample).toBe(referencePreview(sample))
    }

    let seed = 1337
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const tokens = [
      "Hello", " world ", "file_name.ts", "@Alice#0001", "/team#0042/design#7",
      "界", "（", "）", "𠮷", // cjk-fixture
      "[REDACTED_EMAIL]", "\n", "\r\n", "\n\n", "\t", "    ", "# ", "## ", "> ", "- ", "- [x] ", "1. ", "2. ",
      "**bold**", "*em*", "~~del~~", "`code`", "`", "```ts\nconst a = 1;\n```\n",
      "```mermaid\ngraph LR\n```\n", "~~~\nhello\n~~~\n", "---\n", "***\n",
      "[link](https://example.test/a_(b))", "[link](<https://x.com>\"t\")", "![pic](https://example.test/a.png)",
      "||secret||", "||", "$$x + y$$", "$$\na + b\n$$\n", '[[> /team#0042/design#7 "ship it"]]',
      "<https://example.test>", "<123@example.com>", "https://example.com/a", "www.example.com/a",
      "<b>tag</b>", "<!-- c -->", "\\*", "\\\\", "\\", "|",
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n", "A | B\n:--- | ---:\n1 | 2\n",
      "~100ms~", "$10", "_under_", "a_b_c", "[^1]", "[^1]: note", "\0",
    ]
    for (let t = 0; t < 500; t += 1) {
      const len = 2 + Math.floor(next() * 12)
      let sample = ""
      for (let k = 0; k < len; k += 1) sample += tokens[Math.floor(next() * tokens.length)]!
      expect(messagePreviewText({ content: sample }), sample).toBe(referencePreview(sample))
    }
  })

  it("hits the fast path (zero AST parse calls) on plain and common formatted chat messages and falls back on complex syntax", () => {
    const plainMsg = "Hey @Alice#0001 can you check /Demo#5620/general#42? Thanks!"
    const formattedMsg = [
      "## Wave 3 Update",
      "",
      "@Alice#0001 shipped **fast previews** and ~~slow AST~~ for `file_name.ts`:",
      "",
      "- See [the benchmark doc](https://example.com/bench) and https://example.com/pr/2238",
      "- [x] Verified `extractChatMentionHandles`",
      "",
      "> Ready for review",
      "",
      "```ts",
      "const x = 1",
      "```",
      "",
      "```mermaid",
      "graph LR; A-->B",
      "```",
    ].join("\n")

    const parseSpy = vi.spyOn(chatMarkdownProcessor, "parse")
    try {
      expect(messagePreviewText({ content: plainMsg })).toBe(
        "Hey @Alice can you check /Demo#5620/general#42? Thanks!",
      )
      expect(messagePreviewText({ content: formattedMsg })).toBe(
        "Wave 3 Update @Alice shipped fast previews and slow AST for file_name.ts: See the benchmark doc and https://example.com/pr/2238 Verified extractChatMentionHandles Ready for review Code: const x = 1 Diagram",
      )
      expect(parseSpy).not.toHaveBeenCalled()

      // Everyday bot/engineering markdown (punctuated bold, code-in-bold, nested lists, spoilers,
      // inline quotes, images, italic, and backtick backslashes) also stays on the fast path
      const botEngineeringMsg = [
        "**Summary:** Fixed `a < b` | **Done!**",
        "- Updated **`src/api/foo.ts`**",
        "  - Tested on `C:\\Users\\dev\\alook`",
        "[[> \"ship it\"]] _Status:_ ![shot](https://example.com/a.png) ||hidden||",
      ].join("\n")
      expect(messagePreviewText({ content: botEngineeringMsg })).toBe(
        "Summary: Fixed a < b | Done! Updated src/api/foo.ts Tested on C:\\Users\\dev\\alook “ship it” Status: Photo: shot [Spoiler]",
      )
      expect(parseSpy).not.toHaveBeenCalled()

      // Complex constructs (tables, math) cleanly fall back to AST
      expect(messagePreviewText({ content: "| A | B |\n| --- | --- |\n| 1 | 2 |" })).toBe("A B 1 2")
      expect(messagePreviewText({ content: "$$x + y$$" })).toBe("Math: x + y")
      expect(parseSpy).toHaveBeenCalled()
    } finally {
      parseSpy.mockRestore()
    }
  })

  it("handles large adversarial inputs in linear time without ReDoS", () => {
    const fastInputs: Array<[string, string | null]> = [
      ["<".repeat(50_000), null],
      [`# ${" ".repeat(50_000)}x`, "x"],
      ["\t".repeat(50_000), ""],
      [`*\t${"\t".repeat(50_000)}x`, "x"],
      [`${"` ".repeat(10_000)}\n\nend`, null],
      [`${"@".repeat(50_000)}#`, null],
      ["[a](x) ".repeat(10_000), null],
    ]
    const parseSpy = vi.spyOn(chatMarkdownProcessor, "parse")
    try {
      const t0 = performance.now()
      for (const [input, expected] of fastInputs) {
        const result = messagePreviewText({ content: input })
        if (expected !== null) expect(result).toBe(expected)
        else expect(result.length).toBeGreaterThan(0)
      }
      expect(parseSpy).not.toHaveBeenCalled()
      expect(performance.now() - t0).toBeLessThan(2000)
    } finally {
      parseSpy.mockRestore()
    }

    // Empty list item with 50k tabs (CodeQL regression) + fallback-path adversarial inputs
    const tFallback = performance.now()
    expect(messagePreviewText({ content: `*\t${"\t".repeat(50_000)}` })).toBe("")
    expect(messagePreviewText({ content: "[@a](x)".repeat(200) }).length).toBeGreaterThan(0)
    expect(messagePreviewText({ content: `<https://example.com/${"a".repeat(2_000)}>` }).length).toBeGreaterThan(0)
    expect(performance.now() - tFallback).toBeLessThan(2000)
  })

  it("extracts email send approval previews without pulling full email contract validators", () => {
    const validBase = {
      kind: "email_send_approval",
      approvalId: "apr_1",
      triggerId: "trg_1",
      botId: "bot_1",
      accountEmail: "bot@example.test",
      digest: "a".repeat(64),
      status: "pending",
    }
    expect(messagePreviewText({
      embeds: [
        null,
        "invalid",
        { ...validBase, kind: "other", summary: { to: ["a@example.test"], subject: "Ignored" } },
        { ...validBase, status: "sent", summary: { to: ["a@example.test"], subject: "Invalid status" } },
        { ...validBase, status: "failed", summary: { to: ["a@example.test"], subject: "Invalid status" } },
        { ...validBase, digest: "short", summary: { to: ["a@example.test"], subject: "Bad digest" } },
        { ...validBase, summary: "not-an-object" },
        { ...validBase, summary: { to: [], cc: [], bcc: [], subject: "Empty recipients" } },
        {
          ...validBase,
          summary: { to: ["alice@example.test"], subject: "Quarterly update" },
        },
      ],
    })).toBe("Email approval: Quarterly update")

    expect(messagePreviewText({
      embeds: [{ ...validBase, status: "expired", summary: { to: [], cc: ["cc@example.test"], subject: "CC note" } }],
    })).toBe("Email approval: CC note")

    expect(messagePreviewText({
      embeds: [{ ...validBase, summary: { to: [], bcc: ["bcc@example.test"], subject: "" } }],
    })).toBe("Email send request")
  })

  it("exposes lightweight webhook provider lookup and labels", () => {
    for (const provider of BOT_WEBHOOK_PROVIDERS) {
      expect(isBotWebhookProvider(provider)).toBe(true)
      expect(BOT_WEBHOOK_PROVIDER_LABELS[provider].length).toBeGreaterThan(0)
    }
    expect(isBotWebhookProvider("unknown_provider")).toBe(false)
  })

  it("handles unmatched varying-length backtick runs in linear time without regressing normal short previews", () => {
    const unmatchedBackticks = Array.from({ length: 250 }, (_, i) => `${"`".repeat(i + 1)} entry_${i}`).join(" ")
    const t0 = performance.now()
    const sanitized = sanitizeInlinePreviewMarkup(unmatchedBackticks)
    const formatted = formatPlainMessagePreview(`**bold** ${unmatchedBackticks}`)
    expect(performance.now() - t0).toBeLessThan(50)
    expect(sanitized).toContain("entry_0")
    expect(sanitized).toContain("entry_249")
    expect(formatted).toContain("bold")

    const moderateBackticks = Array.from({ length: 40 }, (_, i) => `${"`".repeat(i + 1)} entry_${i}`).join(" ")
    const withMultilineQuote = `${moderateBackticks}\n[[> ch#1 "line1\nline2"]]`
    const t1 = performance.now()
    const preview = messagePreviewText({ content: withMultilineQuote })
    expect(performance.now() - t1).toBeLessThan(100)
    expect(preview).toContain("line1")

    expect(sanitizeInlinePreviewMarkup("Deployed **v27.1.101** with `pnpm bump` — see [notes](https://alook.ai)."))
      .toBe("Deployed **v27.1.101** with `pnpm bump` — see notes.")
  })
})
