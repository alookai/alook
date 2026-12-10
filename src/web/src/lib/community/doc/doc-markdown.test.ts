import { describe, expect, it } from "vitest"
import {
  docJsonToMarkdown,
  extractDocHeadings,
  isSafeDocUrl,
  markdownToDocJson,
  renderDocJsonToHtml,
} from "./doc-markdown"

describe("Alook Docs Markdown engine", () => {
  it("round-trips GFM headings, inline marks, lists, task lists, quotes, GitHub Alert callouts, code blocks, tables, rules, and images", () => {
    const source = [
      "# Launch Plan",
      "",
      "Ship **bold**, *italic*, ~~strike~~, `inline`, and [Alook](https://alook.ai).",
      "",
      "## Architecture",
      "",
      "> [!NOTE]",
      "> Zero Durable Objects with ETag optimistic locking.",
      "",
      "> [!WARNING]",
      "> Never bypass ETag conflict checks.",
      "",
      "> Plain quote line.",
      "",
      "- Bullet one",
      "- Bullet two",
      "",
      "1. Step one",
      "2. Step two",
      "",
      "- [x] Ship R2 direct reads",
      "- [ ] Add version diff in V2",
      "",
      "```ts",
      "export const fast = true",
      "```",
      "",
      "| Layer | Target |",
      "| --- | --- |",
      "| Read | < 500ms |",
      "| Edit | Lazy Tiptap |",
      "",
      "---",
      "",
      "![Diagram](https://alook.ai/diagram.png)",
      "",
    ].join("\n")

    const doc = markdownToDocJson(source)
    const serialized = docJsonToMarkdown(doc)
    expect(serialized).toBe(source)

    const reparsed = markdownToDocJson(serialized)
    expect(reparsed).toEqual(doc)
  })

  it("extracts H2/H3 headings with deduplicated stable slugs for TOC and SSR HTML", () => {
    const doc = markdownToDocJson([
      "# Doc Title",
      "## Overview",
      "### Details",
      "## Overview",
    ].join("\n\n"))

    expect(extractDocHeadings(doc)).toEqual([
      { id: "overview", level: 2, text: "Overview" },
      { id: "details", level: 3, text: "Details" },
      { id: "overview-2", level: 2, text: "Overview" },
    ])

    const html = renderDocJsonToHtml(doc)
    expect(html).toContain('<h2 id="overview">Overview</h2>')
    expect(html).toContain('<h3 id="details">Details</h3>')
    expect(html).toContain('<h2 id="overview-2">Overview</h2>')
  })

  it("escapes raw HTML and strips unsafe link/image protocols", () => {
    expect(isSafeDocUrl("https://alook.ai")).toBe(true)
    expect(isSafeDocUrl("/c/channels/1")).toBe(true)
    expect(isSafeDocUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeDocUrl("data:text/html,<script>alert(1)</script>")).toBe(false)
    expect(isSafeDocUrl("//evil.example")).toBe(false)

    const malicious = [
      "<script>alert(1)</script>",
      "",
      "[click](javascript:alert(1))",
      "",
      "![x](javascript:alert(2))",
    ].join("\n")

    const html = renderDocJsonToHtml(markdownToDocJson(malicious))
    expect(html).not.toContain("<script>")
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
    expect(html).not.toContain("javascript:")
    expect(html).not.toContain("<img")
  })
})
