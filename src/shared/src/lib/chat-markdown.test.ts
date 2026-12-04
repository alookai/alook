import { describe, expect, it } from "vitest"
import type { Root } from "mdast"
import { chatMarkdownProcessor, extractChatMentionHandles } from "./chat-markdown"

function parse(markdown: string): Root {
  return chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(markdown)) as Root
}

function collectNodeTypes(node: { type: string; children?: unknown[] }, out: string[] = []): string[] {
  out.push(node.type)
  if (node.children) {
    for (const child of node.children) {
      collectNodeTypes(child as { type: string; children?: unknown[] }, out)
    }
  }
  return out
}

describe("chatMarkdownProcessor — hardened against common chat prose/code traps", () => {
  it("disables indented code blocks while keeping fenced code blocks", () => {
    const pasted = "export default {\n  async fetch() {\n\n    const a = 1;\n  }\n}"
    expect(collectNodeTypes(parse(pasted))).not.toContain("code")

    expect(collectNodeTypes(parse("```ts\nconst a = 1;\n```"))).toContain("code")
    expect(collectNodeTypes(parse("~~~txt\nconst a = 1;\n~~~"))).toContain("code")
  })

  it("disables single-dollar inline math while keeping double-dollar math", () => {
    expect(collectNodeTypes(parse("Price rose from $10 to $20"))).not.toContain("inlineMath")
    expect(collectNodeTypes(parse("echo $HOME and $PATH"))).not.toContain("inlineMath")

    expect(collectNodeTypes(parse("Inline $$x + y$$ math"))).toContain("inlineMath")
    expect(collectNodeTypes(parse("$$\nE = mc^2\n$$"))).toContain("math")
  })

  it("disables setext underline headings while keeping ATX headings and standalone thematic breaks", () => {
    expect(collectNodeTypes(parse("Plain paragraph line\n---"))).not.toContain("heading")
    expect(collectNodeTypes(parse("Plain paragraph line\n==="))).not.toContain("heading")

    expect(collectNodeTypes(parse("# Heading 1\n\n## Heading 2"))).toContain("heading")
    expect(collectNodeTypes(parse("First paragraph\n\n---\n\nSecond paragraph"))).toContain("thematicBreak")
  })

  it("disables single-tilde strikethrough while keeping double-tilde strikethrough (including CJK)", () => {
    expect(collectNodeTypes(parse("latency ~100ms~200ms range"))).not.toContain("delete")
    expect(collectNodeTypes(parse("~approx~"))).not.toContain("delete")

    expect(collectNodeTypes(parse("~~strike~~"))).toContain("delete")
    expect(collectNodeTypes(parse("界~~界~~。"))).toContain("delete")
  })

  it("disables reference link definitions so lines never vanish silently", () => {
    const tree = parse("[docs]: https://example.com\nBody text")
    expect(collectNodeTypes(tree)).not.toContain("definition")
    expect(collectNodeTypes(tree)).toContain("paragraph")
  })

  it("disables raw HTML flow/text while preserving <https://...> autolinks and chat syntax", () => {
    const blockTree = parse("<div\nPlain text @Alice#0001 /Demo#1234/general")
    const blockTypes = collectNodeTypes(blockTree)
    expect(blockTypes).not.toContain("html")
    expect(blockTypes).toContain("mention")
    expect(blockTypes).toContain("channelRef")
    expect(extractChatMentionHandles("<div\nPlain text @Alice#0001")).toEqual([
      { name: "Alice", discriminator: "0001" },
    ])

    const inlineTree = parse("literal <b>bold</b> and <https://example.com/a> and <hello@example.com>")
    const inlineTypes = collectNodeTypes(inlineTree)
    expect(inlineTypes).not.toContain("html")
    expect(inlineTypes.filter((t) => t === "link")).toHaveLength(2)
  })
})
