import { describe, expect, it, vi } from "vitest"
import type { Root } from "mdast"
import {
  chatMarkdownProcessor,
  detectChatMentionType,
  extractChatMentionedUserIds,
  extractChatMentionHandles,
} from "./chat-markdown"
import type { MentionNode } from "./chat-syntax-plugin"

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

function referenceMentions(content: string): MentionNode[] {
  const tree = parse(content)
  const out: MentionNode[] = []
  function visit(node: { type: string; children?: unknown[] }): void {
    if (node.type === "mention") out.push(node as MentionNode)
    if (node.children) {
      for (const child of node.children) visit(child as { type: string; children?: unknown[] })
    }
  }
  visit(tree)
  return out
}

function referenceHandles(content: string): Array<{ name: string; discriminator: string }> {
  const seen = new Set<string>()
  const handles: Array<{ name: string; discriminator: string }> = []
  for (const node of referenceMentions(content)) {
    if (node.everyone || !node.discriminator) continue
    const name = node.value.startsWith("@") ? node.value.slice(1) : node.value
    if (!name) continue
    const key = `${name.toLowerCase()}#${node.discriminator}`
    if (seen.has(key)) continue
    seen.add(key)
    handles.push({ name, discriminator: node.discriminator })
  }
  return handles
}

describe("fast mention scanner parity with chatMarkdownProcessor", () => {
  it("matches AST extraction on adversarial markdown and boundary edge cases", () => {
    const candidates = [
      { userId: "u_alice", name: "Alice", discriminator: "0001" },
      { userId: "u_bob", name: "Bob Smith", discriminator: "0042" },
      { userId: "u_maia", name: "Maia", discriminator: "6751" },
    ]
    const samples = [
      // Underscore, asterisk, tilde, spoiler delimiters touching mentions
      "_@everyone_",
      "__@Maia#6751__",
      "___@Maia#6751___",
      "_foo_@Maia#6751",
      "@Maia#6751_foo_",
      "_foo_@everyone",
      "@everyone_foo_",
      "a _bar_@Alice#0001",
      "a _bar_@everyone",
      "*@Alice#0001*",
      "**@Alice#0001**",
      "*@everyone*",
      "**@everyone**",
      "~@Alice#0001~",
      "~~@Alice#0001~~",
      "~~@everyone~~",
      "||@Alice#0001||",
      "||@everyone||",
      "*@Alice*#0001",
      "**@Alice**#0001",
      "||@Alice||#0001",
      "~~@Alice~~#0001",
      // Escapes before, inside, and after mentions
      "\\@Alice#0001 \\\\@Bob Smith#0042",
      "\\@everyone \\\\@everyone",
      "\\/@Alice#0001",
      "\\/@everyone",
      "\\_@Alice#0001",
      "\\_@everyone",
      "\\-@Alice#0001",
      "\\-@everyone",
      "@Alice\\#0001",
      "@Alice\\_Bob#0001",
      "@Alice#0001\\_",
      "@everyone\\_",
      // HTML comments, tags, and character references
      "<!-- @Alice#0001 -->",
      "<div>@Alice#0001</div>",
      "<span>@everyone</span>",
      "a&#47;@Alice#0001",
      "a&#95;@Alice#0001",
      "a&#64;Alice#0001",
      "a&#64;everyone",
      "@Alice&amp;#0001",
      "_@Alice&amp;#0001_",
      // Email and URL autolinks (angle and GFM literal)
      "a+@everyone.com",
      "a.@everyone.com",
      "a+@everyone.co.uk",
      "a+@Alice.com#0001",
      ".@Alice.com foo#0001",
      "a@b.com@Alice#0001",
      "a@b.com@everyone",
      "@everyone@example.com",
      "<https://example.com/@Alice#0001",
      "<https://example.com/@Alice#0001>",
      `<https://example.com/${"a".repeat(600)}/@Alice#0001>`,
      "<mailto:a+@everyone.com>",
      "https://localhost:@everyone",
      "https://localhost:@Alice#0001",
      "https://example.com,@Alice#0001",
      "https://example.com;@Alice#0001",
      "https://example.com!@Alice#0001",
      "https://example.com.@everyone",
      "www.example.com,@everyone",
      "https://example.com/` @Alice#0001 `",
      "https://example.com/$$@Alice#0001 @everyone $$",
      "www.example.com/\"]]@Bob Smith#0042",
      "@Alice#0001https://example.com/",
      "@everyonehttps://example.com/",
      "@Alice]bob#0001",
      "[doc](https://example.com)\n@Alice#0001",
      "a+@Alice#0001.com",
      // Links and images
      "![@Alice#0001](https://example.com/a.png)",
      "[<https://example.com/]> @Alice#0001](https://x.com)",
      "[$$a]b$$ @Alice#0001](https://x.com)",
      "[@Alice#0001](<https://x.com>\"title\")",
      "[@Alice#0001](https://x.com (a(b)))",
      "[foo @Alice](https://x.com)#0001",
      "![foo @Alice](https://x.com)#0001",
      // Adjacent mentions and non-ASCII spaces
      "@Alice#0001@Bob Smith#0042",
      "@Alice#0001@Bob Smith#0042@everyone",
      "@everyone@Bob Smith#0042",
      "@Alice#0001@Bob *x*#0042",
      "@Alice\u00a0#0001",
      "@Alice#0001@Bob\u00a0#0042",
      // Code spans, fenced blocks, math, headings, blockquotes, lists, tables, footnotes
      "| @Alice | bob#0001 |\n| --- | --- |",
      "**`| @Bob Smith#0042`\n| --- | --- |\n",
      "| $$a | @Alice#0001$$ |\n| --- | --- |",
      "| [a | @Alice#0001](https://x.com) |\n| --- | --- |",
      '| [[> "a | @Alice#0001"]] |\n| --- | --- |',
      "| <https://x.com/|@Alice#0001> |\n| --- | --- |",
      "| https://x.com/|@Alice#0001 |\n| --- | --- |",
      "$$\n@Alice#0001",
      "$$@Alice#0001",
      "$$@Alice#0001$$ @Bob Smith#0042",
      "$$$ @Alice#0001 $$",
      "$$a\n# @Alice#0001$$",
      "`code\n# @Alice#0001`",
      "`code\n> @Alice#0001`",
      "`code\n- @Alice#0001`",
      "`code\n---\n@Alice#0001`",
      "# `code\n@Alice#0001`",
      "[link\n# @Alice#0001](https://x.com)",
      "> ```\n> @Alice#0001\n> ```",
      "- ```\n  @Alice#0001\n  ```",
      "- item\n  ```\n  code\n@Alice#0001",
      "- item\n  ```\n  code\n```\n@Alice#0001",
      "- item\n  ~~~\n  code\n~~~\n@Alice#0001",
      "- item\n  $$\n  code\n$$\n@Alice#0001",
      "100. item\n     ```\n     @Alice#0001\n     ```",
      "-   item\n\n    ```\n    @Alice#0001\n    ```",
      "[hello](a\x01@Alice#0001)",
      "[hello](a\x01@everyone)",
      "@Alice\0#0001",
      "https://example.com/\0@Alice#0001",
      "https://example.com/\x01@Alice#0001",
      "https://example.com/\x01@everyone",
      "-   item\n\t```\n  @Alice#0001\n\t```",
      "-   item\n\t```\n  @everyone\n\t```",
      "1.\n\t```\n\t@Alice#0001\n\t```",
      "    ```\n    @Alice#0001\n    ```",
      "    @Alice#0001\n\n    @everyone",
      "`code\n@Alice#0001`\n:---",
      "`code\n@Alice#0001`\n|---|",
      "[^1]: @Alice#0001",
      "[^@Alice#0001]: note",
      "[^@everyone]: note",
      "See [^@Alice#0001].\n\n[^@Alice#0001]: note",
      "[^1]: ~~~\n    @Alice#0001\n    ~~~",
      "`code\n[^1]: @Alice#0001`",
      "\uFEFF~~~\n@Alice#0001\n~~~",
      "\uFEFF```\n@Alice#0001",
      "\uFEFF$$\n@Alice#0001",
      "hello\r```\r@Alice#0001\r```",
      '[[> #1 "@Alice#0001 @everyone"]] @Bob Smith#0042',
      // Unicode and CJK boundaries
      "你好@Alice#0001世界", // cjk-fixture
      "（@Alice#0001）", // cjk-fixture
      "界_@Alice#0001_界", // cjk-fixture
      "𠮷@Bob Smith#0042", // cjk-fixture
      "𠮷@everyone", // cjk-fixture
      "🎉@Alice#0001🎉",
    ]
    for (const sample of samples) {
      const refH = referenceHandles(sample)
      const refE = referenceMentions(sample).some((n) => n.everyone) ? "everyone" : undefined
      expect(extractChatMentionHandles(sample), sample).toEqual(refH)
      expect(detectChatMentionType(sample), sample).toBe(refE)
      const expectedIds = refH
        .map((h) => candidates.find((c) => c.name.toLowerCase() === h.name.toLowerCase() && c.discriminator === h.discriminator)?.userId)
        .filter((id): id is string => Boolean(id))
      expect(extractChatMentionedUserIds(sample, candidates), sample).toEqual(expectedIds)
    }
  })

  it("matches AST extraction across 500 seeded randomized markdown documents", { timeout: 20_000 }, () => {
    let seed = 42
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const tokens = [
      "@Alice#0001", "@Bob Smith#0042", "@everyone", "@fake", "#0001", "hello ", "\t", "\n", "\r\n", "\n\n",
      "`", "``", "```ts\n", "    ```\n", "\n```\n", "~~~\n", "\n~~~\n", "_", "__", "**", "*", "~", "~~", "||",
      "$$", "$$$", "$$\n", "\n$$\n", "$", "[", "]", "](https://example.com/a)", "![", "\\@", "\\_", "\\/", "\\-", "\\\\",
      "https://example.com/", "www.example.com/", "<https://example.com/", "> ", "- ", "1. ", "# ", "---\n",
      "| ", " | ", "\n| --- | --- |\n", '[[> #1 "', '"]]', "a+", ".com", "<!-- ", " -->", "<b>", "&#64;", "/",
      "界", "（", "）", "𠮷", "🎉", // cjk-fixture
    ]
    for (let t = 0; t < 500; t += 1) {
      const len = 3 + Math.floor(next() * 14)
      let sample = ""
      for (let k = 0; k < len; k += 1) sample += tokens[Math.floor(next() * tokens.length)]!
      expect(extractChatMentionHandles(sample), sample).toEqual(referenceHandles(sample))
      const expectedEveryone = referenceMentions(sample).some((n) => n.everyone) ? "everyone" : undefined
      expect(detectChatMentionType(sample), sample).toBe(expectedEveryone)
    }
  })

  it("hits the fast path (zero AST parse calls) on realistic chat messages and falls back cleanly on complex syntax", () => {
    const realisticChat = [
      "## Release Summary",
      "",
      "@Alice#0001 @Bob Smith#0042 shipped **wave 3**:",
      "",
      "- Fixed `src/api/src/services/message-create.ts` (`@Ignored#9999` in code)",
      "- See [the benchmark doc](https://example.com/@Ignored#1234) and https://example.com/pr/2238",
      "- [x] Verified task-list checkbox stays on fast path",
      "",
      "```ts",
      "const s = '@InsideCode#0001'",
      "```",
      "",
      "| Metric | Value |",
      "| --- | --- |",
      "| P50 | 4ms |",
      "",
      "cc @everyone",
    ].join("\n")

    const candidates = [
      { userId: "u_alice", name: "Alice", discriminator: "0001" },
      { userId: "u_bob", name: "Bob Smith", discriminator: "0042" },
    ]
    const parseSpy = vi.spyOn(chatMarkdownProcessor, "parse")
    try {
      expect(extractChatMentionHandles(realisticChat)).toEqual([
        { name: "Alice", discriminator: "0001" },
        { name: "Bob Smith", discriminator: "0042" },
      ])
      expect(detectChatMentionType(realisticChat)).toBe("everyone")
      expect(extractChatMentionedUserIds(realisticChat, candidates)).toEqual(["u_alice", "u_bob"])
      expect(parseSpy).not.toHaveBeenCalled()

      // Everyday engineering messages (JSX tags, comparisons, single pipes, spoilers, quotes,
      // images, and backtick paths) stay on the fast path
      const engineeringMsg = [
        '[[> "quoted context without mention"]]',
        '[[> "ignore @Ignored#9999"]] Checked <Component /> (a < b) | ![shot](https://example.com/a.png)',
        "Path `C:\\Users\\dev\\alook` ||note|| cc @Alice#0001",
      ].join("\n")
      expect(extractChatMentionHandles(engineeringMsg)).toEqual([{ name: "Alice", discriminator: "0001" }])
      expect(parseSpy).not.toHaveBeenCalled()

      // Single-column LF GFM tables must fall back to AST so `|` cell boundaries match remarkGfm
      const singleColTable = "| `foo | @Alice#0001`\n| ---\n| 1"
      expect(extractChatMentionHandles(singleColTable)).toEqual(referenceHandles(singleColTable))
      expect(extractChatMentionHandles("| a\n| ---\n| @Alice#0001")).toEqual([{ name: "Alice", discriminator: "0001" }])
      expect(parseSpy).toHaveBeenCalled()

      // Complex constructs fall back to AST with exact parity
      expect(detectChatMentionType("_@everyone_")).toBe("everyone")
      expect(extractChatMentionHandles("__@Alice#0001__")).toEqual([{ name: "Alice", discriminator: "0001" }])
      expect(extractChatMentionHandles("$$@Alice#0001$$")).toEqual([])
      expect(parseSpy).toHaveBeenCalled()
    } finally {
      parseSpy.mockRestore()
    }
  })

  it("handles large adversarial inputs in linear time without ReDoS", () => {
    const fastInputs = [
      `${"` ".repeat(10_000)}\n\n@Alice#0001`,
      `${"[a](x) ".repeat(10_000)}@Alice#0001`,
      `${"[x] ".repeat(10_000)}@Alice#0001`,
      `${"\t".repeat(50_000)}@Alice#0001`,
      `*\t${"\t".repeat(50_000)}@Alice#0001`,
      `${"@ ".repeat(20_000)}#0001`,
      `${"@ ".repeat(20_000)}@everyone`,
    ]
    const parseSpy = vi.spyOn(chatMarkdownProcessor, "parse")
    try {
      const t0 = performance.now()
      for (const input of fastInputs) {
        expect(extractChatMentionHandles(input)).toEqual(
          input.endsWith("@Alice#0001") ? [{ name: "Alice", discriminator: "0001" }] : [],
        )
        expect(detectChatMentionType(input)).toBe(input.endsWith("@everyone") ? "everyone" : undefined)
      }
      expect(parseSpy).not.toHaveBeenCalled()
      expect(performance.now() - t0).toBeLessThan(2000)
    } finally {
      parseSpy.mockRestore()
    }

    // Fallback-path adversarial inputs (verified for parity without benchmarking micromark on 20k links under coverage)
    const fallbackInputs = [
      `${"$$ ".repeat(200)}\n\n@Alice#0001`,
      `${"[a".repeat(200)} @Alice#0001`,
      `${"[@a](x)".repeat(200)}\n@Alice#0001`,
      `<https://example.com/${"a".repeat(2_000)}/@Alice#0001>`,
    ]
    for (const input of fallbackInputs) {
      expect(extractChatMentionHandles(input)).toEqual(
        input.endsWith("@Alice#0001") ? [{ name: "Alice", discriminator: "0001" }] : [],
      )
      expect(detectChatMentionType(input)).toBeUndefined()
    }
  })
})
