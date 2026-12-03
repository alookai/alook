import React from "react"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compile, optimize } from "@tailwindcss/node"
import { beforeAll, describe, expect, it } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import fullMessagePlugins from "./message-body-full"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import { MessageBodyView } from "./message-body-view"

const TABLE_SCROLL_SELECTOR =
  '[data-streamdown="table-wrapper"]>div:has([data-streamdown="table"]):not([data-slot="scroll-area-viewport"])'
const TABLE_FULLSCREEN_SCROLL_SELECTOR =
  '[data-streamdown="table-fullscreen"] .flex-1.overflow-auto:not([data-slot="scroll-area-viewport"])'
const CODE_BODY_SCROLL_SELECTOR =
  '[data-streamdown="code-block-body"]:not([data-slot="scroll-area-viewport"])'

describe("Streamdown table & code-block thin scrollbar styling", () => {
  let compiledCss = ""

  beforeAll(async () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const globalsPath = resolve(here, "../../../app/globals.css")
    const source = readFileSync(globalsPath, "utf8")
    const compiler = await compile(source, {
      base: dirname(globalsPath),
      onDependency() {},
    })
    compiledCss = optimize(compiler.build([]), { minify: false }).code
  })

  it("compiles matching thin-scrollbar rules for table-wrapper, table-fullscreen, and code-block-body", () => {
    expect(compiledCss).toContain("--streamdown-scrollbar-thumb")
    expect(compiledCss).toContain('[data-streamdown="table-wrapper"] > div:has([data-streamdown="table"]):not([data-slot="scroll-area-viewport"])')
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
    expect(chatQuoteBlock).toMatch(/font-size:\s*0?\.875rem/)
    expect(chatQuoteBlock).toMatch(/line-height:\s*1\.4/)

    expect(compiledCss).toMatch(/\.markdown-chat\s+blockquote\s*>\s*:first-child\s*\{[^}]*margin-top:\s*0/s)
    expect(compiledCss).toMatch(/\.markdown-chat\s+blockquote\s*>\s*:last-child\s*\{[^}]*margin-bottom:\s*0/s)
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

    // 2. Regular code block matches thin-scrollbar selector; redacted code block uses ScrollArea and is excluded.
    const allCodeBodies = Array.from(
      view!.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]'),
    )
    expect(allCodeBodies).toHaveLength(2)

    const nativeCodeBodies = Array.from(
      view!.container.querySelectorAll<HTMLElement>(CODE_BODY_SCROLL_SELECTOR),
    )
    expect(nativeCodeBodies).toHaveLength(1)

    const scrollAreaCodeBody = allCodeBodies.find(
      (node) => node.getAttribute("data-slot") === "scroll-area-viewport",
    )
    expect(scrollAreaCodeBody).toBeDefined()
    expect(scrollAreaCodeBody).toHaveClass("scrollbar-none")
    expect(scrollAreaCodeBody!.matches(CODE_BODY_SCROLL_SELECTOR)).toBe(false)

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
      fireEvent.click(screen.getByRole("button", { name: /^Close$/ }))
    })
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="table"]')).toBeNull())
  })
})
