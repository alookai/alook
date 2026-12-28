import { describe, expect, it } from "vitest"
import type { PhrasingContent, Root } from "mdast"
import {
  chatMarkdownProcessor,
  detectChatMentionType,
  extractChatMentionHandles,
} from "./chat-markdown"
import { extractChannelRefsFromText } from "./channel-ref-syntax"
import { replaceInlineQuotesForPreview } from "./chat-markdown-scan"
import {
  formatInlineQuote,
  isValidInlineQuoteSourceRef,
  type InlineQuoteNode,
} from "./inline-quote-syntax"

function parse(markdown: string): Root {
  return chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(markdown)) as Root
}

function paragraphChildren(tree: Root): PhrasingContent[] {
  const first = tree.children[0]
  if (first?.type !== "paragraph") throw new Error(`expected paragraph, got ${first?.type ?? "none"}`)
  return first.children
}

describe("inline-quote-syntax", () => {
  it("formats and round-trips inline quotes with channel, thread, group, DM, and omitted refs", () => {
    const cases: Array<{ text: string; sourceRef?: string | null; expectedRef?: string }> = [
      { text: "ship inline pills", sourceRef: "/Alook#5620/general#42", expectedRef: "/Alook#5620/general#42" },
      { text: "thread reply snippet", sourceRef: "/Alook#5620/fix/#259#18", expectedRef: "/Alook#5620/fix/#259#18" },
      { text: "group snippet", sourceRef: "/.group/ab12cd34#12", expectedRef: "/.group/ab12cd34#12" },
      { text: "dm snippet", sourceRef: "#9581", expectedRef: "#9581" },
      { text: "unreferenced snippet", sourceRef: null, expectedRef: undefined },
      { text: 'He said "ok" and kept \\path\\ and ]] inside', sourceRef: "/Alook#5620/general#7", expectedRef: "/Alook#5620/general#7" },
      { text: "A".repeat(260), sourceRef: "/Alook#5620/general#8", expectedRef: "/Alook#5620/general#8" },
    ]

    for (const item of cases) {
      const formatted = formatInlineQuote(item.text, item.sourceRef)
      expect(formatted).not.toBe("")
      const children = paragraphChildren(parse(`Check ${formatted} now.`))
      expect(children.map((node) => node.type)).toEqual(["text", "inlineQuote", "text"])
      const quoteNode = children[1] as InlineQuoteNode
      expect(quoteNode.value).toBe(item.text)
      expect(quoteNode.sourceRef).toBe(item.expectedRef)
      expect(quoteNode.raw).toBe(formatted)
    }
  })

  it("supports multiple inline quotes in one sentence and adjacent CJK text without spaces", () => {
    const first = formatInlineQuote("第一段内容", "/界-🎉#0042/设计#12") // cjk-fixture
    const second = formatInlineQuote("second phrase", "#44")
    const children = paragraphChildren(parse(`关于${first}和${second}，我们今天落地。`)) // cjk-fixture
    const quotes = children.filter((node): node is InlineQuoteNode => node.type === "inlineQuote")
    expect(quotes).toHaveLength(2)
    expect(quotes[0]).toMatchObject({
      value: "第一段内容", // cjk-fixture
      sourceRef: "/界-🎉#0042/设计#12", // cjk-fixture
      raw: first,
    })
    expect(quotes[1]).toMatchObject({
      value: "second phrase",
      sourceRef: "#44",
      raw: second,
    })
  })

  it("keeps markdown metacharacters, HTML, and mentions opaque inside inline quotes so quoted mentions never broadcast", () => {
    const raw = formatInlineQuote(
      "Ping @everyone and @Alice#0042 about **bold** `code` ||spoiler|| <b>raw</b> /Alook#5620/general#9",
      "/Alook#5620/general#1",
    )
    const content = `Review ${raw} before release`
    const children = paragraphChildren(parse(content))
    expect(children.map((node) => node.type)).toEqual(["text", "inlineQuote", "text"])
    expect(detectChatMentionType(content)).toBeUndefined()
    expect(extractChatMentionHandles(content)).toEqual([])
    expect(extractChannelRefsFromText(content)).toContain("/Alook#5620/general#1")
  })

  it("stays literal in inline code, fenced code blocks, escaped brackets, explicit links, and normal prose", () => {
    const token = formatInlineQuote("keep literal", "/Alook#5620/general#42")

    // Inline code
    const inlineCodeChildren = paragraphChildren(parse(`use \`${token}\` here`))
    expect(inlineCodeChildren.map((node) => node.type)).toEqual(["text", "inlineCode", "text"])

    // Fenced code
    const fencedTree = parse(`\`\`\`md\n${token}\n\`\`\``)
    expect(fencedTree.children.map((node) => node.type)).toEqual(["code"])

    // Escaped opening bracket
    const escapedChildren = paragraphChildren(parse(`\\${token}`))
    expect(escapedChildren.some((node) => node.type === "inlineQuote")).toBe(false)

    // Inside explicit Markdown link
    const linkChildren = paragraphChildren(parse(`[see ${token}](https://example.com)`))
    expect(linkChildren[0]?.type).toBe("link")
    const linkNode = linkChildren[0]
    if (linkNode && "children" in linkNode) {
      expect(linkNode.children.some((node) => node.type === "inlineQuote")).toBe(false)
    }

    // Ordinary prose, wiki links, invalid refs, empty quotes, and multiline strings stay plain text
    const nonMatches = [
      'Normal "quoted" text',
      "[[Wiki Link]]",
      "[[> 0]]",
      '[[> ""]]',
      '[[> "   "]]',
      '[[> /invalid-ref "hello"]]',
      '[[> /.dm/alice#0042#12 "viewer relative dm ref rejected"]]',
      '[[> /Alook#5620/general "missing message seq"]]',
      '[[> "line one\nline two"]]',
      '[[> "unclosed\\"]]',
      "[normal link](https://example.com)",
      "[[nested link](https://example.com)]",
    ]
    for (const sample of nonMatches) {
      const tree = parse(sample)
      const json = JSON.stringify(tree)
      expect(json, sample).not.toContain('"type":"inlineQuote"')
    }
  })

  it("rejects empty, multiline, and invalid source refs in formatInlineQuote", () => {
    expect(formatInlineQuote("   ")).toBe("")
    expect(formatInlineQuote("line one\nline two")).toBe("")
    expect(formatInlineQuote("valid", "/.dm/alice#0042#9")).toBe('[[> "valid"]]')
    expect(formatInlineQuote("valid", "msg_internal_123")).toBe('[[> "valid"]]')
    expect(isValidInlineQuoteSourceRef("/Alook#5620/general#42")).toBe(true)
    expect(isValidInlineQuoteSourceRef("/Alook#5620/fix/#10#4")).toBe(true)
    expect(isValidInlineQuoteSourceRef("/.group/ab12cd34#12")).toBe(true)
    expect(isValidInlineQuoteSourceRef("#42")).toBe(true)
    expect(isValidInlineQuoteSourceRef("/.dm/alice#0042#42")).toBe(false)
    expect(isValidInlineQuoteSourceRef("/Alook#5620/general")).toBe(false)
  })

  it("shares Unicode punctuation terminator rules with channel-ref-syntax", () => {
    expect(isValidInlineQuoteSourceRef("/Gus-Team#5994/front_end-v2#42")).toBe(true)
    expect(isValidInlineQuoteSourceRef("/界-🎉#0042/设计_v1#12")).toBe(true) // cjk-fixture
    for (const invalid of [
      "/Alook#5620/gen(eral)#42",
      "/Alook#5620/gen[eral]#42",
      "/Alook#5620/gen（注）#42", // cjk-fixture
      "/Alook#5620/gen【注】#42", // cjk-fixture
      "/Alook#5620/gen“q”#42",
      "/Alook#5620/gen–dash#42",
      "/Alook#5620/gen—dash#42",
      "/A(b)#5620/general#42",
    ]) {
      expect(isValidInlineQuoteSourceRef(invalid), invalid).toBe(false)
      expect(formatInlineQuote("valid", invalid), invalid).toBe('[[> "valid"]]')
    }
  })

  it("replaces inline quotes for preview text while keeping code spans, escapes, and invalid quotes literal", () => {
    expect(replaceInlineQuotesForPreview("Plain text without quotes")).toBe("Plain text without quotes")
    expect(
      replaceInlineQuotesForPreview('Fix [[> #14560 "bottom shadow clips"]] now'),
    ).toBe("Fix “bottom shadow clips” now")
    expect(
      replaceInlineQuotesForPreview('[[> /team#0042/design#7 "first"]] and [[> "second"]]'),
    ).toBe("“first” and “second”")
    expect(
      replaceInlineQuotesForPreview('关于[[> #12 "第一段内容"]]和[[> #13 "第二段！"]]'), // cjk-fixture
    ).toBe("关于“第一段内容”和“第二段！”") // cjk-fixture
    expect(
      replaceInlineQuotesForPreview('[[> #1 "outer [[> #2 \\"inner\\"]]"]]'),
    ).toBe('“outer [[> #2 "inner"]]”')
    expect(replaceInlineQuotesForPreview('Keep `[[> #1 "in code"]]` and replace [[> #2 "outside"]]'))
      .toBe('Keep `[[> #1 "in code"]]` and replace “outside”')
    expect(replaceInlineQuotesForPreview('Unclosed ` backtick then [[> #3 "still matches"]]'))
      .toBe("Unclosed ` backtick then “still matches”")
    expect(replaceInlineQuotesForPreview('Escaped \\[[> #4 "stay literal"]] vs \\\\[[> #5 "parsed"]]'))
      .toBe('Escaped \\[[> #4 "stay literal"]] vs \\\\“parsed”')
    expect(
      replaceInlineQuotesForPreview('Broken [[> ""]] and [[> "   "]] stay literal'),
    ).toBe('Broken [[> ""]] and [[> "   "]] stay literal')
    expect(
      replaceInlineQuotesForPreview('Broken [[> bad [[> #6 "recovered"]] tail'),
    ).toBe("Broken [[> bad “recovered” tail")
  })
})
