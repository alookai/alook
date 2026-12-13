import { describe, expect, it } from "vitest"
import { hasInlineMarkdownSyntax, parseInlineMarkdown } from "./inline-markdown"

describe("parseInlineMarkdown", () => {
  it("parses inline code, bold, italic, strikethrough, nested formatting, and CJK punctuation boundaries", () => {
    const title = "Move `/api/*` from OpenNext (`alook-web`) to a native TS Worker"
    expect(hasInlineMarkdownSyntax(title)).toBe(true)
    expect(parseInlineMarkdown(title)).toEqual([
      { type: "text", value: "Move " }, { type: "code", value: "/api/*" }, { type: "text", value: " from OpenNext (" },
      { type: "code", value: "alook-web" }, { type: "text", value: ") to a native TS Worker" },
    ])
    expect(parseInlineMarkdown("Check **bold**, *italic*, ~~strike~~, and ``a ` b``")).toEqual([
      { type: "text", value: "Check " }, { type: "strong", children: [{ type: "text", value: "bold" }] },
      { type: "text", value: ", " }, { type: "em", children: [{ type: "text", value: "italic" }] },
      { type: "text", value: ", " }, { type: "del", children: [{ type: "text", value: "strike" }] },
      { type: "text", value: ", and " }, { type: "code", value: "a ` b" },
    ])
    expect(parseInlineMarkdown("***both*** and ~~**strike**~~ and **use `/api/*`**")).toEqual([
      { type: "em", children: [{ type: "strong", children: [{ type: "text", value: "both" }] }] }, { type: "text", value: " and " },
      { type: "del", children: [{ type: "strong", children: [{ type: "text", value: "strike" }] }] }, { type: "text", value: " and " },
      { type: "strong", children: [{ type: "text", value: "use " }, { type: "code", value: "/api/*" }] },
    ])
    expect(parseInlineMarkdown("测试（**粗体**）、*斜体*与`alook-web`")).toEqual([ // cjk-fixture
      { type: "text", value: "测试（" }, { type: "strong", children: [{ type: "text", value: "粗体" }] }, // cjk-fixture
      { type: "text", value: "）、" }, { type: "em", children: [{ type: "text", value: "斜体" }] }, // cjk-fixture
      { type: "text", value: "与" }, { type: "code", value: "alook-web" }, // cjk-fixture
    ])
  })

  it("fast-paths plain text and keeps disabled blocks, footnotes, links, HTML, and URLs literal through the parser", () => {
    expect(hasInlineMarkdownSyntax("Plain forum title")).toBe(false)
    expect(parseInlineMarkdown("")).toEqual([])
    expect(parseInlineMarkdown("Plain forum title")).toEqual([{ type: "text", value: "Plain forum title" }])
    for (const s of ["fix_user_id_bug and a~b~c", "[^a_b]:", "***", "___", "unclosed `code and **bold", "https://example.com/foo_bar_baz"]) {
      expect(parseInlineMarkdown(s)).toEqual([{ type: "text", value: s }])
    }
    for (const prefix of [
      "# Heading ", "> Quote ", "- Bullet ", "- [x] Task ", "1. Ordered ", "| a | b | ", "--- ",
      "[click](https://example.com/a_b_c) ", "![alt](https://example.com/a_b.png) ", "<b>raw</b> &amp; ",
      "https://example.com/foo_bar_baz ", "fix_user_id_bug and a~b~c ",
    ]) {
      expect(parseInlineMarkdown(`${prefix}\`code\``)).toEqual([{ type: "text", value: prefix }, { type: "code", value: "code" }])
    }
    expect(parseInlineMarkdown("[^a_b]: fix `bug` (see [^a_b])")).toEqual([
      { type: "text", value: "[^a_b]: fix " }, { type: "code", value: "bug" }, { type: "text", value: " (see [^a_b])" },
    ])
    expect(parseInlineMarkdown("\\*escaped\\* `code`")).toEqual([{ type: "text", value: "*escaped* " }, { type: "code", value: "code" }])
    expect(parseInlineMarkdown("line 1\n\n`code`")).toEqual([{ type: "text", value: "line 1 " }, { type: "code", value: "code" }])
  })
})
