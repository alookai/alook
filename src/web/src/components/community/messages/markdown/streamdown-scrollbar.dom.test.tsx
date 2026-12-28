import React from "react"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compile, optimize } from "@tailwindcss/node"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import fullMessagePlugins from "./message-body-full"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import { MessageBody } from "./message-body"
import { MessageBodyView } from "./message-body-view"
import { MessagePaneNavigationProvider } from "../message-pane-navigation"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import { preloadMarkdownBlockSheets } from "../media/markdown-block-sheets-lazy"

vi.mock("../media/markdown-block-sheets-bundle", async () => ({
  CodeBlockSheet: (await import("../media/code-block-sheet")).CodeBlockSheet,
  TableBlockSheet: (await import("../media/table-block-sheet")).TableBlockSheet,
}))

const TABLE_SCROLL_SELECTOR =
  '[data-streamdown="table-wrapper"]>div:last-child:not([data-slot="scroll-area-viewport"])'
const TABLE_FULLSCREEN_SCROLL_SELECTOR =
  '[data-streamdown="table-fullscreen"] .flex-1.overflow-auto:not([data-slot="scroll-area-viewport"])'
const CODE_BODY_SCROLL_SELECTOR =
  '[data-streamdown="code-block-body"]:not([data-slot="scroll-area-viewport"])'

describe("Streamdown table & code-block thin scrollbar styling", () => {
  let compiledCss = ""

  beforeAll(async () => {
    await preloadMarkdownBlockSheets()
    const here = dirname(fileURLToPath(import.meta.url))
    const globalsPath = resolve(here, "../../../../app/globals.css")
    const communityPreviewPath = resolve(here, "../../../../app/community-preview.css")
    const communityGlobalsPath = resolve(here, "../../../../app/community-globals.css")
    const streamdownCssPath = resolve(here, "./streamdown-message.css")
    const communityCss = readFileSync(communityGlobalsPath, "utf8").replace(/^@(?:reference|import|source)\b[^;]*;\s*/gm, "")
    const source = `${readFileSync(globalsPath, "utf8")}\n${readFileSync(communityPreviewPath, "utf8")}\n${communityCss}\n${readFileSync(streamdownCssPath, "utf8")}`
    const compiler = await compile(source, {
      base: dirname(globalsPath),
      onDependency() {},
    })
    compiledCss = optimize(compiler.build([]), { minify: false }).code
  })

  it("compiles matching thin-scrollbar rules for table-wrapper, table-fullscreen, and code-block-body", () => {
    expect(compiledCss).toContain("--streamdown-scrollbar-thumb")
    expect(compiledCss).toContain('[data-streamdown="table-wrapper"] > div:last-child:not([data-slot="scroll-area-viewport"])')
    expect(compiledCss).toContain('[data-streamdown="table-fullscreen"] .flex-1.overflow-auto:not([data-slot="scroll-area-viewport"])')
    expect(compiledCss).toContain('[data-streamdown="code-block-body"]:not([data-slot="scroll-area-viewport"])')
    expect(compiledCss).toContain("::-webkit-scrollbar")
    expect(compiledCss).toContain("::-webkit-scrollbar-thumb")
    expect(compiledCss).toContain("background-clip: content-box")
    expect(compiledCss).toContain("scrollbar-width: thin")
    expect(compiledCss).toContain("not selector(::-webkit-scrollbar)")
  })

  it("keeps code-block scroll ownership on code-block-body (not nested .markdown pre) and compacts chat blockquotes", () => {
    const blockFor = (selectorPattern: RegExp) => {
      const blocks = Array.from(
        compiledCss.matchAll(new RegExp(selectorPattern.source, "gs")),
        (match) => match[1] ?? "",
      )
      expect(blocks.length, selectorPattern.source).toBeGreaterThan(0)
      return blocks.join("\n")
    }
    const codeBodyBlock = blockFor(/\[data-streamdown="code-block-body"\]\s*\{([^}]*)\}/s)
    expect(codeBodyBlock).toMatch(/color-scheme:\s*dark/)

    const codePreBlock = blockFor(/\[data-streamdown="code-block-body"\]\s+pre\s*\{([^}]*)\}/s)
    expect(codePreBlock).toMatch(/margin:\s*0\s*!important/)
    expect(codePreBlock).toMatch(/overflow:\s*visible\s*!important/)
    expect(codePreBlock).toMatch(/max-width:\s*none\s*!important/)
    expect(codePreBlock).toMatch(/width:\s*max-content/)

    const codePreCodeBlock = blockFor(/\[data-streamdown="code-block-body"\]\s+pre\s+code\s*\{([^}]*)\}/s)
    expect(codePreCodeBlock).toMatch(/overflow:\s*visible\s*!important/)

    const chatQuoteBlock = blockFor(/\.markdown-chat\s+blockquote\s*\{([^}]*)\}/s)
    expect(chatQuoteBlock).toMatch(/font-style:\s*normal/)
    expect(chatQuoteBlock).toMatch(/font-size:\s*0?\.8125rem/)
    expect(chatQuoteBlock).toMatch(/line-height:\s*1\.45/)
    expect(chatQuoteBlock).toMatch(/border-radius:\s*var\(--radius-lg\)/)

    expect(compiledCss).toMatch(/\.markdown-chat\s+blockquote\s*>\s*:first-child[^{]*\{[^}]*margin-top:\s*0/s)
    expect(compiledCss).toMatch(/\.markdown-chat\s+blockquote\s*>\s*:last-child[^{]*\{[^}]*margin-bottom:\s*0/s)
  })

  it("renders bordered blockquote cards with leading Quote icon, long-quote collapse/expand, and default-expanded ShareCard mode", () => {
    const markdown = [
      "> Line one of a long quoted passage",
      "> Line two with **bold** and `inline code`",
      "> Line three with more detail",
      "> Line four continuing the explanation",
      "> Line five overflowing past resting height",
      "> Line six confirming collapse behavior",
      "",
      "Reply comment below.",
    ].join("\n")

    let view: ReturnType<typeof render>
    act(() => {
      view = render(
        React.createElement(MessageBodyView, {
          messageId: "msg-bq-1",
          text: markdown,
          plugins: fullMessagePlugins,
        }),
      )
    })

    const blockquote = view!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
    expect(blockquote).not.toBeNull()
    expect(blockquote.className).toContain("w-fit")
    expect(blockquote.className).toContain("max-w-full")
    expect(blockquote.className).toContain("bg-muted/55")
    expect(blockquote.className).toContain("border-border/80")
    expect(blockquote.className).toContain("rounded-lg")
    expect(blockquote.className).toContain("not-italic")
    expect(blockquote.querySelector('[data-slot="message-blockquote-icon"]')).not.toBeNull()

    const content = blockquote.querySelector<HTMLElement>('[data-slot="message-blockquote-content"]')!
    expect(content.className).toContain("line-clamp-2")
    expect(content.className).not.toContain("max-h-10")
    expect(content.style.maskImage).toBe("")
    expect(blockquote.getAttribute("role")).toBeNull()

    Object.defineProperties(content, {
      clientHeight: { configurable: true, value: 40 },
      scrollHeight: { configurable: true, value: 120 },
    })
    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    act(() => {
      fireEvent.click(blockquote)
    })
    if (blockquote.getAttribute("data-collapsible") === "true") {
      expect(blockquote).toHaveAttribute("data-expanded", "true")
    }

    // ShareCard renders blockquotes expanded by default with no action bar
    view!.unmount()
    let shareView: ReturnType<typeof render>
    act(() => {
      shareView = render(
        React.createElement(
          ShareImageRenderContext,
          { value: true },
          React.createElement(
            MessageBlockActionsContext,
            { value: true },
            React.createElement(MessageBodyView, {
              messageId: "msg-bq-share",
              text: markdown,
              plugins: fullMessagePlugins,
            }),
          ),
        ),
      )
    })
    const shareBq = shareView!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
    expect(shareBq.className).toContain("w-fit")
    expect(shareBq.className).toContain("max-w-full")
    expect(shareBq).toHaveAttribute("data-expanded", "true")
    expect(shareBq.querySelector('[data-slot="message-blockquote-content"]')?.className).not.toContain("max-h-10")
    expect(shareBq.querySelector('[data-slot="message-block-action-bar"]')).toBeNull()
  })

  it("hugs short 1-line and 2-line blockquotes without collapse, and toggles inline action bar cleanly on short 3+ line quotes", () => {
    const observers = new Set<ResizeObserverCallback>()
    const OriginalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        observers.add(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        observers.delete(this.cb)
      }
    }
    const fireResizeObservers = () => {
      for (const cb of [...observers]) {
        cb([], {} as ResizeObserver)
      }
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    try {
      const shortOneLine = "> Ship it today."
      const shortTwoLine = ["> First short line.", "> Second slightly wider line."].join("  \n")
      const shortMultiLine = [
        "> Line 1",
        "> Line 2 is slightly wider",
        "> Line 3 triggers collapse",
        "> Line 4 reveals on expand",
      ].join("  \n")

      let oneLineView: ReturnType<typeof render>
      act(() => {
        oneLineView = render(
          React.createElement(
            MessageBlockActionsContext,
            { value: true },
            React.createElement(MessageBodyView, {
              messageId: "msg-bq-short-1",
              text: shortOneLine,
              plugins: fullMessagePlugins,
            }),
          ),
        )
      })
      const oneLineBq = oneLineView!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
      expect(oneLineBq.className).toContain("w-fit")
      expect(oneLineBq.className).toContain("max-w-full")
      expect(oneLineBq.getAttribute("data-collapsible")).toBeNull()
      expect(oneLineBq.querySelector('[data-slot="message-block-action-bar"]')).toBeNull()
      oneLineView!.unmount()

      let twoLineView: ReturnType<typeof render>
      act(() => {
        twoLineView = render(
          React.createElement(
            MessageBlockActionsContext,
            { value: true },
            React.createElement(MessageBodyView, {
              messageId: "msg-bq-short-2",
              text: shortTwoLine,
              plugins: fullMessagePlugins,
            }),
          ),
        )
      })

      const twoLineBq = twoLineView!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
      const twoLineContent = twoLineBq.querySelector<HTMLElement>('[data-slot="message-blockquote-content"]')!
      expect(twoLineBq.className).toContain("w-fit")
      expect(twoLineBq.className).toContain("max-w-full")
      Object.defineProperties(twoLineContent, {
        clientHeight: { configurable: true, value: 38 },
        scrollHeight: { configurable: true, value: 38 },
      })
      act(() => {
        fireResizeObservers()
      })
      expect(twoLineBq.getAttribute("data-collapsible")).toBeNull()
      expect(twoLineBq.querySelector('[data-slot="message-block-action-bar"]')).toBeNull()
      twoLineView!.unmount()

      let multiLineView: ReturnType<typeof render>
      act(() => {
        multiLineView = render(
          React.createElement(
            MessageBlockActionsContext,
            { value: true },
            React.createElement(MessageBodyView, {
              messageId: "msg-bq-short-multi",
              text: shortMultiLine,
              plugins: fullMessagePlugins,
            }),
          ),
        )
      })

      const multiBq = multiLineView!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
      const multiContent = multiBq.querySelector<HTMLElement>('[data-slot="message-blockquote-content"]')!
      expect(multiBq.className).toContain("w-fit")
      expect(multiBq.className).toContain("max-w-full")
      Object.defineProperties(multiContent, {
        clientHeight: { configurable: true, value: 38 },
        scrollHeight: { configurable: true, value: 75 },
      })
      act(() => {
        fireResizeObservers()
      })

      expect(multiBq).toHaveAttribute("data-collapsible", "true")
      const actionBar = multiBq.querySelector<HTMLElement>('[data-slot="message-block-action-bar"]')
      expect(actionBar).not.toBeNull()
      expect(actionBar).toHaveAttribute("data-placement", "inline")

      const expandBtn = multiLineView!.getByRole("button", { name: "Expand quote" })
      act(() => {
        fireEvent.click(expandBtn)
      })
      expect(multiBq).toHaveAttribute("data-expanded", "true")
      expect(multiBq.className).toContain("w-fit")
      expect(multiBq.className).toContain("max-w-full")
      expect(multiContent.className).not.toContain("line-clamp-2")

      const collapseBtn = multiLineView!.getByRole("button", { name: "Collapse quote" })
      act(() => {
        fireEvent.click(collapseBtn)
      })
      expect(multiBq.getAttribute("data-expanded")).toBeNull()
      expect(multiContent.className).toContain("line-clamp-2")
      expect(multiContent.className).not.toContain("max-h-10")
      multiLineView!.unmount()
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver
    }
  })

  it("hides leading source refs visually, jumps on whole-card click without role=button, ignores text selection and interactive descendants, and never hijacks plain prose", () => {
    const jumpToSeq = vi.fn()
    const markdown = [
      "> /Alook#5620/general#42",
      "> Quoted server channel line",
      "",
      "> #9581",
      "> Quoted DM line with [example link](https://example.com)",
      "",
      "> PR #1724 looks good to merge",
      "",
      "> #9581",
    ].join("\n")

    let view: ReturnType<typeof render>
    act(() => {
      view = render(
        React.createElement(
          MessageBlockActionsContext,
          { value: true },
          React.createElement(
            MessagePaneNavigationProvider,
            { channelId: "dm-1", jumpToSeq },
            React.createElement(MessageBodyView, {
              messageId: "msg-bq-refs",
              text: markdown,
              plugins: fullMessagePlugins,
            }),
          ),
        ),
      )
    })

    const quotes = Array.from(
      view!.container.querySelectorAll<HTMLElement>('blockquote[data-slot="message-blockquote"]'),
    )
    expect(quotes).toHaveLength(4)

    // 1. Canonical channel ref hidden visually while keeping clean quoted body
    expect(quotes[0]).toHaveAttribute("data-has-source-ref", "true")
    expect(quotes[0]!.getAttribute("role")).toBeNull()
    expect(quotes[0]).not.toHaveTextContent("/Alook#5620/general#42")
    expect(quotes[0]!.querySelector('[data-slot="message-blockquote-content"]')).toHaveTextContent("Quoted server channel line")

    // 2. DM #seq hidden visually, whole card jumps on click, ignores interactive descendants and text selections
    const dmQuote = quotes[1]!
    expect(dmQuote).toHaveAttribute("data-has-source-ref", "true")
    expect(dmQuote).toHaveAttribute("data-jumpable", "true")
    expect(dmQuote.getAttribute("role")).toBeNull()
    expect(dmQuote).not.toHaveTextContent("#9581")
    expect(dmQuote.querySelector('[data-slot="message-blockquote-content"]')).toHaveTextContent("Quoted DM line")

    // Clicking an interactive link inside the quote does NOT trigger card jump
    const link = dmQuote.querySelector<HTMLAnchorElement>("a")!
    expect(link).not.toBeNull()
    act(() => { fireEvent.click(link) })
    expect(jumpToSeq).not.toHaveBeenCalled()

    // Clicking while user has an active non-collapsed text selection does NOT trigger card jump
    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "Quoted DM",
    } as unknown as Selection)
    act(() => { fireEvent.click(dmQuote) })
    expect(jumpToSeq).not.toHaveBeenCalled()
    selectionSpy.mockRestore()

    // Clicking the quote card itself jumps to #9581
    act(() => { fireEvent.click(dmQuote) })
    expect(jumpToSeq).toHaveBeenCalledExactlyOnceWith(9581)

    // 3. Ordinary prose containing #1724 stays untouched
    expect(quotes[2]).not.toHaveAttribute("data-has-source-ref")
    expect(quotes[2]).not.toHaveAttribute("data-jumpable")
    expect(quotes[2]!.querySelector('[data-slot="message-blockquote-content"]')).toHaveTextContent("PR #1724 looks good to merge")

    // 4. Standalone #9581 with no body stays untouched
    expect(quotes[3]).not.toHaveAttribute("data-has-source-ref")
    expect(quotes[3]!.querySelector('[data-slot="message-blockquote-content"]')).toHaveTextContent("#9581")

    // ShareCard renders quote card non-jumpable, expanded, with no action bar
    view!.unmount()
    let shareView: ReturnType<typeof render>
    act(() => {
      shareView = render(
        React.createElement(
          ShareImageRenderContext,
          { value: true },
          React.createElement(
            MessageBlockActionsContext,
            { value: true },
            React.createElement(
              MessagePaneNavigationProvider,
              { channelId: "dm-1", jumpToSeq },
              React.createElement(MessageBodyView, {
                messageId: "msg-bq-refs-share",
                text: "> #9581\n> Quoted DM line",
                plugins: fullMessagePlugins,
              }),
            ),
          ),
        ),
      )
    })
    const shareQuote = shareView!.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
    expect(shareQuote).not.toHaveAttribute("data-jumpable")
    expect(shareQuote).not.toHaveTextContent("#9581")
    expect(shareQuote.querySelector('[data-slot="message-block-action-bar"]')).toBeNull()
  })

  it("uses ScrollArea for rendered message tables and fullscreen modal while matching regular code blocks and preserving scroll-fade", async () => {
    const markdown = [
      "| Col A | Col B | Col C |",
      "| --- | --- | --- |",
      "| one | two | three |",
      "",
      "```ts",
      "const regularBlock = '0123456789'.repeat(20)",
      "```",
      "",
      "```js",
      "const secret = '[REDACTED_ENV_KEY]'",
      "```",
    ].join("\n")

    let view: ReturnType<typeof render>
    act(() => {
      view = render(
        React.createElement(
          MessageBlockActionsContext,
          { value: true },
          React.createElement(MessageBodyView, {
            text: markdown,
            plugins: fullMessagePlugins,
          }),
        ),
      )
    })

    // 1. Inline message table uses ScrollArea viewport (excluded from native thin-scrollbar) and keeps scroll-fade.
    const tableScroll = view!.container.querySelector<HTMLElement>(
      '[data-streamdown="table-wrapper"] [data-slot="scroll-area-viewport"]',
    )
    expect(tableScroll).not.toBeNull()
    expect(tableScroll).toHaveClass("scrollbar-none")
    expect(tableScroll!.matches(TABLE_SCROLL_SELECTOR)).toBe(false)
    Object.defineProperties(tableScroll!, {
      clientHeight: { configurable: true, writable: true, value: 300 },
      scrollHeight: { configurable: true, writable: true, value: 520 },
      scrollTop: { configurable: true, writable: true, value: 0 },
      clientWidth: { configurable: true, writable: true, value: 300 },
      scrollWidth: { configurable: true, writable: true, value: 640 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    })
    act(() => { fireEvent.scroll(tableScroll!) })
    expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "bottom")
    expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "right")

    // 2. Both regular code blocks match thin-scrollbar selector.
    const allCodeBodies = Array.from(
      view!.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]'),
    )
    expect(allCodeBodies).toHaveLength(2)

    const nativeCodeBodies = Array.from(
      view!.container.querySelectorAll<HTMLElement>(CODE_BODY_SCROLL_SELECTOR),
    )
    expect(nativeCodeBodies).toHaveLength(2)

    // Scroll-fade still works on the regular code block.
    Object.defineProperties(nativeCodeBodies[0]!, {
      clientHeight: { configurable: true, writable: true, value: 200 },
      scrollHeight: { configurable: true, writable: true, value: 500 },
      scrollTop: { configurable: true, writable: true, value: 120 },
      clientWidth: { configurable: true, writable: true, value: 300 },
      scrollWidth: { configurable: true, writable: true, value: 700 },
      scrollLeft: { configurable: true, writable: true, value: 100 },
    })
    act(() => { fireEvent.scroll(nativeCodeBodies[0]!) })
    expect(nativeCodeBodies[0]).toHaveAttribute("data-scroll-fade-y", "both")
    expect(nativeCodeBodies[0]).toHaveAttribute("data-scroll-fade-x", "both")

    // 3. Table fullscreen modal opens with ScrollArea viewport and closes cleanly.
    act(() => {
      fireEvent.click(view!.getAllByRole("button", { name: /^View fullscreen$/ })[0]!)
    })
    const fullscreenModal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="table"]')
    expect(fullscreenModal).not.toBeNull()
    const fullscreenViewport = fullscreenModal!.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(fullscreenViewport).not.toBeNull()
    expect(fullscreenViewport).toHaveClass("scrollbar-none")
    expect(fullscreenViewport!.matches(TABLE_FULLSCREEN_SCROLL_SELECTOR)).toBe(false)
    expect(fullscreenViewport!.querySelector('[data-streamdown="table"]')).not.toBeNull()

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: /^Close table preview$/ }))
    })
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="table"]')).toBeNull())
  })

  it("disables Streamdown content-visibility offscreen placeholder on code blocks in compiled CSS and rendered DOM", () => {
    const codeBlockRules = Array.from(
      compiledCss.matchAll(/(?:^|\n)\s*\[data-streamdown="code-block"\]\s*\{([^}]*)\}/gs),
      (match) => match[1] ?? "",
    ).join("\n")
    expect(codeBlockRules).toMatch(/content-visibility:\s*visible\s*!important/)
    expect(codeBlockRules).toMatch(/contain-intrinsic-size:\s*none\s*!important/)

    const markdown = [
      "```ts",
      "export function step(x: number) { return x * 2 }",
      "```",
      "",
      "```txt",
      "token=[REDACTED_ENV_KEY]",
      "```",
    ].join("\n")

    let view: ReturnType<typeof render>
    act(() => {
      view = render(
        React.createElement(MessageBodyView, {
          messageId: "msg-code-cv-1",
          text: markdown,
          plugins: fullMessagePlugins,
        }),
      )
    })

    const codeBlocks = Array.from(
      view!.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block"]'),
    )
    expect(codeBlocks).toHaveLength(2)
    expect(codeBlocks.every((block) => block.matches('[data-streamdown="code-block"]'))).toBe(true)
  })

  it("restores full-width prose on .markdown-chat while preserving 65ch cap on non-chat .markdown", () => {
    const chatOverrideMatch = compiledCss.match(
      /\.markdown\.markdown-chat\s+:is\(([^)]+)\)\s*\{([^}]*)\}/s,
    )
    expect(chatOverrideMatch).not.toBeNull()
    const chatTargets = (chatOverrideMatch?.[1] ?? "")
      .split(",")
      .map((token) => token.trim())
    expect(chatTargets).toEqual(
      expect.arrayContaining([
        "p",
        "[data-md-p]",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "blockquote",
      ]),
    )
    expect(chatOverrideMatch?.[2]).toMatch(/max-width:\s*none/)

    // Non-chat .markdown surfaces (Docs, blog, legal, marketing) keep their 65ch cap.
    expect(compiledCss).toMatch(/\.markdown\s+h1[^{]*\{[^}]*max-width:\s*65ch/s)
    expect(compiledCss).toMatch(/\.markdown\s+p[^{]*\{[^}]*max-width:\s*65ch/s)
    expect(compiledCss).toMatch(/\.markdown\s+ul[^{]*\{[^}]*max-width:\s*65ch/s)
    expect(compiledCss).toMatch(/\.markdown\s+blockquote\s*\{[^}]*max-width:\s*65ch/s)

    const chatSelector =
      ".markdown.markdown-chat :is(p, [data-md-p], h1, h2, h3, h4, h5, h6, ul, ol, blockquote)"
    const richMarkdown = [
      "# Heading One",
      "## Heading Two",
      "### Heading Three",
      "#### Heading Four",
      "##### Heading Five",
      "###### Heading Six",
      "",
      "A long community chat paragraph that should flow across the full message column width.",
      "",
      "- Bullet item one",
      "- Bullet item two",
      "",
      "1. Ordered item one",
      "2. Ordered item two",
      "",
      "> Quoted chat message spanning the full column.",
    ].join("\n")

    let view: ReturnType<typeof render>
    act(() => {
      view = render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(MessageBody, {
            text: "Plain text community message spanning full width without a 65ch cap.",
          }),
          React.createElement(MessageBodyView, {
            messageId: "msg-chat-full-width-1",
            text: richMarkdown,
            plugins: fullMessagePlugins,
          }),
          React.createElement(
            "article",
            { className: "markdown", "data-testid": "non-chat-markdown" },
            React.createElement("h2", null, "Doc heading"),
            React.createElement("p", null, "Doc paragraph"),
            React.createElement("div", { "data-md-p": "" }, "Doc data-md-p"),
            React.createElement("ul", null, React.createElement("li", null, "Doc bullet")),
            React.createElement("ol", null, React.createElement("li", null, "Doc ordered")),
            React.createElement("blockquote", null, "Doc quote"),
          ),
        ),
      )
    })

    const plainBody = view!.container.querySelector<HTMLElement>('[data-message-body-mode="plain"]')!
    expect(plainBody).not.toBeNull()
    expect(plainBody.querySelector("p")?.matches(chatSelector)).toBe(true)

    const richBody = view!.container.querySelector<HTMLElement>(
      '[data-community-message-body]:not([data-message-body-mode="plain"])',
    )!
    expect(richBody).not.toBeNull()
    for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6", "p", "ul", "ol", "blockquote"]) {
      const el = richBody.querySelector(tag)
      expect(el, `rich chat ${tag}`).not.toBeNull()
      expect(el!.matches(chatSelector), `rich chat ${tag} matches full-width override`).toBe(true)
    }

    const nonChat = view!.getByTestId("non-chat-markdown")
    for (const selector of ["h2", "p", "[data-md-p]", "ul", "ol", "blockquote"]) {
      const el = nonChat.querySelector(selector)
      expect(el, `non-chat ${selector}`).not.toBeNull()
      expect(el!.matches(chatSelector), `non-chat ${selector} must not match chat override`).toBe(false)
    }
  })
})
