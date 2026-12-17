import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import type { Element as HastElement, Root as HastRoot } from "hast"
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize"
import type { BlockProps, Components } from "streamdown"
import type { PluggableList } from "unified"
import { CHAT_REMARK_PLUGINS } from "@alook/shared/chat-markdown"
import { chatSyntaxHandlers } from "@/lib/community/messages/chat-syntax-plugin"
import { render } from "@/test/react-dom-harness"
import { localFileLinkPlugin } from "./local-file-link"
import { MD_ALLOWED_TAGS } from "./message-markdown"
import { CachedStaticMarkdownBlock, cachedParseMarkdownIntoBlocks } from "./static-markdown-cache"

const TEST_SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), ...Object.keys(MD_ALLOWED_TAGS)],
  attributes: {
    ...defaultSchema.attributes,
    ...MD_ALLOWED_TAGS,
  },
}

const TEST_REHYPE_PLUGINS: PluggableList = [
  localFileLinkPlugin,
  [rehypeSanitize, TEST_SANITIZE_SCHEMA],
]

const TEST_REMARK_REHYPE_OPTIONS = { handlers: chatSyntaxHandlers }

function renderCachedBlock(
  content: string,
  overrides: Partial<BlockProps> = {},
) {
  const props: BlockProps = {
    content,
    shouldParseIncompleteMarkdown: false,
    shouldNormalizeHtmlIndentation: false,
    isIncomplete: false,
    index: 0,
    remarkPlugins: CHAT_REMARK_PLUGINS,
    rehypePlugins: TEST_REHYPE_PLUGINS,
    remarkRehypeOptions: TEST_REMARK_REHYPE_OPTIONS,
    ...overrides,
  }
  return render(createElement(CachedStaticMarkdownBlock, props))
}

describe("static-markdown-cache", () => {
  it("memoizes parsed blocks and evicts oldest entries past the 500-entry LRU limit", () => {
    const first = cachedParseMarkdownIntoBlocks("unique-lru-first-entry")
    expect(cachedParseMarkdownIntoBlocks("unique-lru-first-entry")).toBe(first)

    for (let i = 0; i < 520; i += 1) {
      cachedParseMarkdownIntoBlocks(`unique-lru-evict-filler-${i}`)
    }

    const reparsed = cachedParseMarkdownIntoBlocks("unique-lru-first-entry")
    expect(reparsed).toEqual(first)
    expect(reparsed).not.toBe(first)
  })

  it("bounds processorPairCache at 64 pipelines without breaking compilation", () => {
    const firstPlugin = () => (tree: HastRoot) => tree
    const firstView = renderCachedBlock("first-pipeline-text", {
      rehypePlugins: [firstPlugin],
    })
    expect(firstView.container.textContent).toContain("first-pipeline-text")
    firstView.unmount()

    for (let i = 0; i < 70; i += 1) {
      const uniquePlugin = () => (tree: HastRoot) => tree
      const view = renderCachedBlock(`pipeline-${i}`, {
        rehypePlugins: [uniquePlugin],
      })
      expect(view.container.textContent).toContain(`pipeline-${i}`)
      view.unmount()
    }

    const rerunView = renderCachedBlock("first-pipeline-text-recompiled", {
      rehypePlugins: [firstPlugin],
    })
    expect(rerunView.container.textContent).toContain("first-pipeline-text-recompiled")
    rerunView.unmount()
  })

  it("strips dangerous props (dangerouslySetInnerHTML, on*, string style) and kebab-cases data/aria attrs", () => {
    const injectAttrsPlugin = () => (tree: HastRoot) => {
      const target: HastElement = {
        type: "element",
        tagName: "div",
        properties: {
          className: ["alpha", "beta"],
          style: "color: red; background: url(javascript:alert(1))",
          dangerouslySetInnerHTML: { __html: "<img src=x onerror=alert(1)>" },
          onClick: "alert(1)",
          onMouseEnter: () => {},
          dataCustomFlag: true,
          dataTestToken: "ok-42",
          ariaLabel: "safe-region",
          ariaCurrent: "page",
          tabIndex: 0,
        } as unknown as HastElement["properties"],
        children: [{ type: "text", value: "sanitized-body" }],
      }
      tree.children = [target]
    }

    const view = renderCachedBlock("ignored", {
      remarkPlugins: [],
      rehypePlugins: [injectAttrsPlugin],
      remarkRehypeOptions: undefined,
    })

    const div = view.container.querySelector("div")!
    expect(div).not.toBeNull()
    expect(div.className).toBe("alpha beta")
    expect(div.getAttribute("style")).toBeNull()
    expect(div.getAttribute("onclick")).toBeNull()
    expect(div.getAttribute("data-custom-flag")).toBe("")
    expect(div.getAttribute("data-test-token")).toBe("ok-42")
    expect(div.getAttribute("aria-label")).toBe("safe-region")
    expect(div.getAttribute("aria-current")).toBe("page")
    expect(div.getAttribute("tabindex")).toBe("0")
    expect(div.querySelector("img")).toBeNull()
    expect(div.textContent).toBe("sanitized-body")
    view.unmount()
  })

  it("renders GFM tables with column alignment and task-list checkboxes without whitespace hydration warnings", () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const markdown = [
      "| Left | Center | Right |",
      "| :--- | :---: | ---: |",
      "| a | b | c |",
      "",
      "- [x] Done item",
      "- [ ] Open item",
    ].join("\n")

    try {
      const view = renderCachedBlock(markdown)
      const table = view.container.querySelector("table")
      expect(table).not.toBeNull()
      const headers = Array.from(view.container.querySelectorAll("th"))
      expect(headers.map((th) => th.textContent)).toEqual(["Left", "Center", "Right"])
      const cells = Array.from(view.container.querySelectorAll("td"))
      expect(cells.map((td) => td.textContent)).toEqual(["a", "b", "c"])

      const checkboxes = Array.from(view.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      expect(checkboxes).toHaveLength(2)
      expect(checkboxes[0]?.checked).toBe(true)
      expect(checkboxes[1]?.checked).toBe(false)
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it("renders custom chat syntax tags (mention, spoiler, channelref, serverref, inlinequote, localfilelink)", () => {
    const customComponents = {
      mention: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "mention", "data-id": props["data-id"] }, props.children as string),
      spoiler: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "spoiler" }, props.children as string),
      channelref: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "channelref", "data-ref": props["data-ref"] }, props.children as string),
      serverref: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "serverref", "data-ref": props["data-ref"] }, props.children as string),
      inlinequote: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "inlinequote" }, props.children as string),
      localfilelink: (props: Record<string, unknown>) =>
        createElement("span", { "data-custom-tag": "localfilelink", "data-file-path": props["data-file-path"] }, props.children as string),
    } as unknown as Components

    const markdown = [
      "Ping @Alice#1234 with ||secret|| in /Demo#1234/general and /Demo#1234",
      "Check [index.ts](file:///Users/dev/project/src/index.ts#L42)",
    ].join("\n\n")

    const view = renderCachedBlock(markdown, { components: customComponents })
    expect(view.container.querySelector('[data-custom-tag="mention"]')).not.toBeNull()
    expect(view.container.querySelector('[data-custom-tag="spoiler"]')?.textContent).toBe("secret")
    expect(view.container.querySelector('[data-custom-tag="channelref"]')).not.toBeNull()
    expect(view.container.querySelector('[data-custom-tag="serverref"]')).not.toBeNull()
    const localFileNode = view.container.querySelector('[data-custom-tag="localfilelink"]')
    expect(localFileNode).not.toBeNull()
    expect(localFileNode?.getAttribute("data-file-path")).toBe("/Users/dev/project/src/index.ts#L42")
    view.unmount()

    const inlineQuoteView = renderCachedBlock("`quoted`", {
      remarkPlugins: [],
      rehypePlugins: [
        () => (tree: HastRoot) => {
          tree.children = [{
            type: "element",
            tagName: "inlinequote",
            properties: {},
            children: [{ type: "text", value: "quoted snippet" }],
          }]
        },
      ],
      components: customComponents,
    })
    expect(inlineQuoteView.container.querySelector('[data-custom-tag="inlinequote"]')?.textContent).toBe("quoted snippet")
    inlineQuoteView.unmount()
  })

  it("renders user-typed raw HTML as literal text rather than parsed DOM elements", () => {
    const view = renderCachedBlock("Literal <b>bold</b> and <script>alert(1)</script> stay text")
    expect(view.container.querySelector("b")).toBeNull()
    expect(view.container.querySelector("script")).toBeNull()
    expect(view.container.textContent).toContain("<b>bold</b>")
    expect(view.container.textContent).toContain("<script>alert(1)</script>")
    view.unmount()
  })
})
