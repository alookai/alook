import { describe, expect, it } from "vitest"
import { hasInlineMarkdownSyntax, parseInlineMarkdown } from "./inline-markdown"

describe("parseInlineMarkdown", () => {
  it("parses inline code, bold, italic, strikethrough, and nested CJK formatting", () => {
    const title = "评估：将 `/api/*` 从 OpenNext（`alook-web`）拆到独立纯原生 TS Worker"
    expect(hasInlineMarkdownSyntax(title)).toBe(true)
    expect(parseInlineMarkdown(title)).toEqual([
      { type: "text", value: "评估：将 " }, { type: "code", value: "/api/*" }, { type: "text", value: " 从 OpenNext（" },
      { type: "code", value: "alook-web" }, { type: "text", value: "）拆到独立纯原生 TS Worker" },
    ])
    expect(parseInlineMarkdown("测试（**粗体**）、*斜体*、~~删除~~与``a ` b``")).toEqual([
      { type: "text", value: "测试（" }, { type: "strong", children: [{ type: "text", value: "粗体" }] },
      { type: "text", value: "）、" }, { type: "em", children: [{ type: "text", value: "斜体" }] },
      { type: "text", value: "、" }, { type: "del", children: [{ type: "text", value: "删除" }] },
      { type: "text", value: "与" }, { type: "code", value: "a ` b" },
    ])
    expect(parseInlineMarkdown("***both*** and ~~**strike**~~ and **use `/api/*`**")).toEqual([
      { type: "em", children: [{ type: "strong", children: [{ type: "text", value: "both" }] }] },
      { type: "text", value: " and " },
      { type: "del", children: [{ type: "strong", children: [{ type: "text", value: "strike" }] }] },
      { type: "text", value: " and " },
      { type: "strong", children: [{ type: "text", value: "use " }, { type: "code", value: "/api/*" }] },
    ])
  })

  it("fast-paths plain text and keeps blocks, links, images, and raw HTML inline", () => {
    expect(hasInlineMarkdownSyntax("Plain forum title")).toBe(false)
    expect(parseInlineMarkdown("")).toEqual([])
    for (const s of ["Plain forum title", "fix_user_id_bug and a~b~c", "# Heading", "> Quote", "- Bullet", "1. Ordered", "---", "[click](https://example.com) https://example.com", "![alt](https://example.com/a.png)", "<b>raw</b> &amp;"]) {
      expect(parseInlineMarkdown(s)).toEqual([{ type: "text", value: s }])
    }
    expect(parseInlineMarkdown("line 1\n\n`code`")).toEqual([{ type: "text", value: "line 1 " }, { type: "code", value: "code" }])
  })
})
