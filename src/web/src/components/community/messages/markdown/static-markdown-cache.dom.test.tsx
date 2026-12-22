import { createElement, useContext } from "react"
import { describe, expect, it, vi } from "vitest"
import type { Element as HastElement, Root as HastRoot } from "hast"
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize"
import { Streamdown, StreamdownContext, type BlockProps, type Components } from "streamdown/core"
import type { PluggableList } from "unified"
import { CHAT_REMARK_PLUGINS } from "@alook/shared/chat-markdown"
import { chatSyntaxHandlers } from "@/lib/community/messages/chat-syntax-plugin"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { render } from "@/test/react-dom-harness"
import { localFileLinkPlugin } from "./local-file-link"
import { MD_ALLOWED_TAGS } from "./message-markdown"
import { CachedStaticMarkdownBlock } from "./static-markdown-cache"

const TEST_SANITIZE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), ...Object.keys(MD_ALLOWED_TAGS)],
  attributes: { ...defaultSchema.attributes, ...MD_ALLOWED_TAGS },
}
const TEST_REHYPE_PLUGINS: PluggableList = [localFileLinkPlugin, [rehypeSanitize, TEST_SANITIZE_SCHEMA]]
const TEST_REMARK_REHYPE_OPTIONS = { handlers: chatSyntaxHandlers }

function renderCachedBlock(content: string, overrides: Partial<BlockProps> = {}) {
  return render(createElement(CachedStaticMarkdownBlock, {
    content,
    shouldParseIncompleteMarkdown: false,
    shouldNormalizeHtmlIndentation: false,
    isIncomplete: false,
    index: 0,
    remarkPlugins: CHAT_REMARK_PLUGINS,
    rehypePlugins: TEST_REHYPE_PLUGINS,
    remarkRehypeOptions: TEST_REMARK_REHYPE_OPTIONS,
    ...overrides,
  }))
}

describe("static-markdown-cache", () => {
  it("matches standard Streamdown output on GFM tables, task lists, links/images, and custom chat syntax with static context", () => {
    const observedModes: string[] = []
    function MentionTag(props: Record<string, unknown>) {
      observedModes.push(useContext(StreamdownContext).mode)
      return createElement("span", { "data-custom-tag": "mention", "data-id": props["data-id"] }, props.children as string)
    }
    const customComponents = {
      img: ({ src, alt }: { src?: string; alt?: string }) => createElement("img", { src, alt }),
      mention: MentionTag,
      spoiler: (props: Record<string, unknown>) => createElement("span", { "data-custom-tag": "spoiler" }, props.children as string),
      channelref: (props: Record<string, unknown>) => createElement("span", { "data-custom-tag": "channelref", "data-ref": props["data-ref"] }, props.children as string),
      serverref: (props: Record<string, unknown>) => createElement("span", { "data-custom-tag": "serverref", "data-ref": props["data-ref"] }, props.children as string),
      localfilelink: (props: Record<string, unknown>) => createElement("span", { "data-custom-tag": "localfilelink", "data-file-path": props["data-file-path"] }, props.children as string),
    } as unknown as Components

    const markdown = [
      "| Left | Center | Right |",
      "| :--- | :---: | ---: |",
      "| a | b | c |",
      "",
      "- [x] Done item",
      "- [ ] Open item",
      "",
      "Visit [Alook](https://alook.ai) and ![alt](https://alook.ai/logo.png)",
      "",
      "Ping @Alice#1234 with ||secret|| in /Demo#1234/general and /Demo#1234 plus [index.ts](file:///Users/dev/src/index.ts#L42)",
    ].join("\n")

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const cached = render(createElement(Streamdown, {
        mode: "streaming",
        parseIncompleteMarkdown: false,
        isAnimating: false,
        animated: false,
        BlockComponent: CachedStaticMarkdownBlock,
        parseMarkdownIntoBlocksFn: (t: string) => [t],
        remarkPlugins: CHAT_REMARK_PLUGINS,
        rehypePlugins: TEST_REHYPE_PLUGINS,
        remarkRehypeOptions: TEST_REMARK_REHYPE_OPTIONS,
        components: customComponents,
      }, markdown))
      const baseline = render(createElement(Streamdown, {
        mode: "static",
        parseIncompleteMarkdown: false,
        remarkPlugins: CHAT_REMARK_PLUGINS,
        rehypePlugins: TEST_REHYPE_PLUGINS,
        remarkRehypeOptions: TEST_REMARK_REHYPE_OPTIONS,
        components: customComponents,
      }, markdown))

      expect(cached.container.innerHTML).toBe(baseline.container.innerHTML)
      expect(observedModes).toContain("static")
      expect(observedModes).not.toContain("streaming")
      expect(consoleErrorSpy).not.toHaveBeenCalled()
      cached.unmount()
      baseline.unmount()
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it("strips dangerous props (including lowercase on*), preserves valid inline styles, keeps raw HTML literal, and clears on account retirement", async () => {
    let compiles = 0
    const injectPlugin = () => (tree: HastRoot) => {
      compiles += 1
      const target: HastElement = {
        type: "element",
        tagName: "div",
        properties: {
          className: ["alpha", "beta"],
          style: "color: red;",
          dangerouslySetInnerHTML: { __html: "<img src=x onerror=alert(1)>" },
          onClick: "alert(1)",
          onclick: "alert(2)",
          onerror: "alert(3)",
          dataTestToken: "ok-42",
        } as unknown as HastElement["properties"],
        children: [{ type: "text", value: "safe-body" }],
      }
      tree.children = [target]
    }

    const view = renderCachedBlock("cache-clear-probe", {
      remarkPlugins: [],
      rehypePlugins: [injectPlugin],
      remarkRehypeOptions: undefined,
    })
    const div = view.container.querySelector("div")!
    expect(div.className).toBe("alpha beta")
    expect(div.style.color).toBe("red")
    expect(div.getAttribute("onclick")).toBeNull()
    expect(div.getAttribute("onerror")).toBeNull()
    expect(div.getAttribute("data-test-token")).toBe("ok-42")
    expect(div.querySelector("img")).toBeNull()
    expect(compiles).toBe(1)
    view.unmount()

    // Warm cache hit reuses compiled HAST.
    const hit = renderCachedBlock("cache-clear-probe", {
      remarkPlugins: [],
      rehypePlugins: [injectPlugin],
      remarkRehypeOptions: undefined,
    })
    expect(compiles).toBe(1)
    hit.unmount()

    // Account retirement clears the module HAST cache so private ASTs are not retained.
    const owner = await createCommunityQueryOwner()
    retireCommunityAccount(owner.registry)
    const afterLogout = renderCachedBlock("cache-clear-probe", {
      remarkPlugins: [],
      rehypePlugins: [injectPlugin],
      remarkRehypeOptions: undefined,
    })
    expect(compiles).toBe(2)
    afterLogout.unmount()

    // Raw user HTML stays literal text.
    const rawHtml = renderCachedBlock("Literal <b>bold</b> and <script>alert(1)</script>")
    expect(rawHtml.container.querySelector("b")).toBeNull()
    expect(rawHtml.container.querySelector("script")).toBeNull()
    expect(rawHtml.container.textContent).toContain("<b>bold</b>")
    rawHtml.unmount()
  })
})
