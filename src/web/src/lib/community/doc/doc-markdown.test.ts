import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  docJsonToMarkdown,
  extractDocHeadings,
  isSafeDocUrl,
  markdownToDocJson,
  renderDocJsonToHtml,
} from "@alook/shared/doc-markdown"
import { fallbackTextToDocJson, type DocNode } from "@alook/shared/doc-markdown-ast"

interface AdversarialUrlFixture {
  previewBypassPaths: string[]
  apiPreviewBypassPaths: string[]
  malformedPercentPaths: string[]
  encodedBackslashPaths: string[]
  encodedSlashOpenRedirectPaths: string[]
  rawOpenRedirectPaths: string[]
  decodeLimitBoundary: {
    acceptedAtCap: Array<{ path: string }>
    rejectedAboveCap: Array<{ path: string }>
  }
  validControlPaths: Array<{ path: string }>
}

const adversarialUrlFixture: AdversarialUrlFixture = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../../../../scripts/ci/fixtures/adversarial-url-paths.json"),
    "utf8",
  ),
)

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
      { id: "alook-doc-h-overview", level: 2, text: "Overview" },
      { id: "alook-doc-h-details", level: 3, text: "Details" },
      { id: "alook-doc-h-overview-2", level: 2, text: "Overview" },
    ])

    const html = renderDocJsonToHtml(doc)
    expect(html).toContain('<h2 id="alook-doc-h-overview">Overview</h2>')
    expect(html).toContain('<h3 id="alook-doc-h-details">Details</h3>')
    expect(html).toContain('<h2 id="alook-doc-h-overview-2">Overview</h2>')
  })

  it("round-trips nested code fences, multi-backtick inline code, and H5/H6 headings without corruption", () => {
    const tricky = [
      "##### Fifth Level Heading",
      "",
      "###### Sixth Level Heading",
      "",
      "Inline code with double backticks: ```foo ``bar`` baz``` and edge `` `tick` ``.",
      "",
      "````markdown",
      "```ts",
      "const a = 1",
      "```",
      "~~~~",
      "tilde fence too",
      "~~~~",
      "````",
      "",
    ].join("\n")

    const doc = markdownToDocJson(tricky)
    const serialized = docJsonToMarkdown(doc)
    const reparsed = markdownToDocJson(serialized)
    expect(reparsed).toEqual(doc)
    expect(serialized).toContain("##### Fifth Level Heading")
    expect(serialized).toContain("###### Sixth Level Heading")
    expect(serialized).toContain("````markdown")
    expect(serialized).toContain("```foo ``bar`` baz```")
  })

  it("escapes raw HTML and strips unsafe link/image protocols", () => {
    expect(isSafeDocUrl("https://alook.ai")).toBe(true)
    expect(isSafeDocUrl("/c/channels/1")).toBe(true)
    expect(isSafeDocUrl("javascript:alert(1)")).toBe(false)
    expect(isSafeDocUrl("data:text/html,<script>alert(1)</script>")).toBe(false)
    expect(isSafeDocUrl("//evil.example")).toBe(false)
    expect(isSafeDocUrl("/\\evil.example")).toBe(false)
    expect(isSafeDocUrl("/api/community/channels/c1/attachments/att_1", false)).toBe(true)
    expect(isSafeDocUrl("https://alook.ai/api/community/channels/c1/attachments/att_1", false)).toBe(true)
    expect(isSafeDocUrl("https://alook.ai/diagram.png", false)).toBe(true)
    expect(isSafeDocUrl("/auth/native/start?attempt=1", false)).toBe(false)
    expect(isSafeDocUrl("https://alook.ai/auth/native/start?attempt=1", false)).toBe(false)
    expect(isSafeDocUrl("https://sub.alook.ai/auth/native/start?attempt=1", false)).toBe(false)
    expect(isSafeDocUrl("https://alook.ai/c/me", false)).toBe(false)
    expect(isSafeDocUrl("https://alook.ai/api/auth/signout", false)).toBe(false)
    expect(isSafeDocUrl("http://localhost:3000/auth/native/start?attempt=1", false)).toBe(false)
    expect(isSafeDocUrl("/c/preview/channels/c1/attachments/att_1?preview=html", false)).toBe(false)
    expect(isSafeDocUrl("/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true)).toBe(false)
    expect(isSafeDocUrl("https://alook.ai/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true)).toBe(false)
    expect(isSafeDocUrl("https://alook.page/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true)).toBe(true)
    expect(isSafeDocUrl("/c/me", false)).toBe(false)

    for (const path of [
      ...adversarialUrlFixture.previewBypassPaths,
      ...adversarialUrlFixture.apiPreviewBypassPaths,
    ]) {
      expect(isSafeDocUrl(path), path).toBe(false)
      expect(isSafeDocUrl(`https://alook.ai${path}`), `https://alook.ai${path}`).toBe(false)
    }
    for (const path of [
      ...adversarialUrlFixture.malformedPercentPaths,
      ...adversarialUrlFixture.encodedBackslashPaths,
      ...adversarialUrlFixture.encodedSlashOpenRedirectPaths,
      ...adversarialUrlFixture.rawOpenRedirectPaths,
    ]) {
      expect(isSafeDocUrl(path), path).toBe(false)
    }
    for (const entry of adversarialUrlFixture.decodeLimitBoundary.acceptedAtCap) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(true)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(true)
    }
    for (const entry of adversarialUrlFixture.decodeLimitBoundary.rejectedAboveCap) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(false)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(false)
    }
    for (const entry of adversarialUrlFixture.validControlPaths) {
      expect(isSafeDocUrl(entry.path), entry.path).toBe(true)
      expect(isSafeDocUrl(`https://alook.ai${entry.path}`), `https://alook.ai${entry.path}`).toBe(true)
    }

    for (const path of [
      "/c/./preview/channels/c1/attachments/att_1?preview=html",
      "/c/foo%3f/%2e%2e/preview/channels/c1/attachments/att_1?preview=html",
      "/c/foo%3F/%2e%2e/preview",
    ]) {
      expect(isSafeDocUrl(path), path).toBe(false)
      expect(isSafeDocUrl(`https://alook.ai${path}`), `https://alook.ai${path}`).toBe(false)
    }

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

    expect(isSafeDocUrl("/api/auth/signout", true)).toBe(false)
    expect(isSafeDocUrl("/pricing", true)).toBe(false)
    const upperUrl = "HTTPS://art-test.alook.page/_pub/abc12345/hash/sig/index.html"
    const upperHtml = renderDocJsonToHtml({
      type: "doc",
      content: [{
        type: "paragraph",
        content: [{ type: "text", text: "Open", marks: [{ type: "link", attrs: { href: upperUrl } }] }],
      }],
    })
    expect(upperHtml).toContain('target="_blank" rel="noopener noreferrer"')
    expect(upperHtml).toContain('href="https://art-test.alook.page/_pub/abc12345/hash/sig/index.html"')
  })

  it("builds a zero-dependency paragraph AST fallback when server AST is omitted", () => {
    expect(fallbackTextToDocJson("")).toEqual({
      type: "doc",
      content: [{ type: "paragraph" }],
    })
    expect(fallbackTextToDocJson("First para\r\n\r\nSecond para")).toEqual({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "First para" }] },
        { type: "paragraph", content: [{ type: "text", text: "Second para" }] },
      ],
    })
  })

  it("escapes backslashes before pipes in serialized markdown table cells", () => {
    const doc: DocNode = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Pattern" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "a\\|b" }] }] },
              ],
            },
          ],
        },
      ],
    }
    expect(docJsonToMarkdown(doc)).toContain("| a\\\\\\|b |")
  })

  it("round-trips inline code backslashes and pipes in markdown table cells without doubling", () => {
    const doc: DocNode = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Path" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Expr" }] }] },
                { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Plain" }] }] },
              ],
            },
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "C:\\foo\\bar", marks: [{ type: "code" }] }] }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "a|b", marks: [{ type: "code" }] }] }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "C:\\plain|x" }] }] },
              ],
            },
          ],
        },
      ],
    }
    const md1 = docJsonToMarkdown(doc)
    expect(md1).toContain("| `C:\\foo\\bar` | `a\\|b` | C:\\\\plain\\|x |")
    const reparsed = markdownToDocJson(md1)
    expect(docJsonToMarkdown(reparsed)).toBe(md1)
  })

  it("parses CJK-friendly bold and strikethrough adjacent to full-width punctuation", () => {
    // cjk-fixture
    const doc = markdownToDocJson("前置**重要！**后续与~~旧版！~~新版")
    const paragraph = doc.content?.[0]
    expect(paragraph?.type).toBe("paragraph")
    const boldNode = paragraph?.content?.find((n) => n.marks?.some((m) => m.type === "bold"))
    const strikeNode = paragraph?.content?.find((n) => n.marks?.some((m) => m.type === "strike"))
    expect(boldNode?.text).toBe("重要！") // cjk-fixture
    expect(strikeNode?.text).toBe("旧版！") // cjk-fixture
  })
})
