import staticContractInput0 from "./streamdown-message.css?raw"
import { beforeAll, describe, it, expect, vi } from "vitest"
import React from "react"
import { act, fireEvent, screen } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { resolve } from "node:path"

import { extractTableDataFromElement } from "streamdown"
import fullMessagePlugins from "./message-body-full"
import { isPlainTextMessageBody, needsFullMessageBodyPlugins, MessageBody as RealMessageBody } from "./message-body"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import { MessageBodyView } from "./message-body-view"
import { preloadMarkdownBlockSheets } from "../media/markdown-block-sheets-lazy"

vi.mock("../media/markdown-block-sheets-bundle", async () => ({
  CodeBlockSheet: (await import("../media/code-block-sheet")).CodeBlockSheet,
  TableBlockSheet: (await import("../media/table-block-sheet")).TableBlockSheet,
}))

beforeAll(async () => {
  await preloadMarkdownBlockSheets()
})

function MessageBody(props: Omit<React.ComponentProps<typeof MessageBodyView>, "plugins">) {
  return React.createElement(
    MessageBlockActionsContext,
    { value: true },
    React.createElement(MessageBodyView, { ...props, plugins: fullMessagePlugins }),
  )
}

describe("MessageBody — plain URL rendering", () => {
  it.each([
    ["Contact hello@example.com", "hello@example.com", "mailto:hello@example.com"],
    ["<hello@example.com>", "hello@example.com", "mailto:hello@example.com"],
    ["[Email the team](mailto:hello+team@example.com?subject=Hello&body=Hi%20there)", "Email the team", "mailto:hello+team@example.com?subject=Hello&body=Hi%20there"],
  ])("renders an email badge without rewriting the link: %s", (text, label, href) => {
    const renderer = render(React.createElement(MessageBody, { text }))
    const link = renderer.getByRole("link", { name: `${label} — Email: ${href}` })
    expect(link).toHaveAttribute("href", href)
    expect(link).toHaveAttribute("data-platform-link", "email")
    expect(link).toHaveClass("platform-link-badge")
    expect(link).toHaveTextContent(label)
    expect(link.querySelector("svg.lucide-mail")).toHaveAttribute("aria-hidden", "true")
  })

  it("leaves email addresses inside inline code as code", () => {
    const renderer = render(React.createElement(MessageBody, { text: "`hello@example.com`" }))
    expect(renderer.container.querySelector("a")).toBeNull()
    expect(renderer.container.querySelector("code")).toHaveTextContent("hello@example.com")
  })

  it("renders an unsupported HTTPS URL as a generic clickable link badge", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "Visit https://example.com/story" }),
      )
    })

    const link = renderer!.container.querySelector("a")!
    expect(link).toHaveAttribute("href", "https://example.com/story")
    expect(link).toHaveAttribute("data-platform-link", "generic")
    expect(link).toHaveAttribute("data-message-external-link", "true")
    expect(renderer!.container.querySelectorAll("svg")).toHaveLength(1)
  })

  it("badges supported platform URLs without changing their href", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, {
          text: "Review https://github.com/alookai/alook/pull/598 then https://example.com/story",
        }),
      )
    })

    const links = [...renderer!.container.querySelectorAll("a")]
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute("href", "https://github.com/alookai/alook/pull/598")
    expect(links[0]).toHaveAttribute("data-platform-link", "github")
    expect(links[0]).toHaveAttribute("data-message-external-link", "true")
    expect(links[1]).toHaveAttribute("href", "https://example.com/story")
    expect(links[1]).toHaveAttribute("data-platform-link", "generic")
    expect(links[1]).toHaveAttribute("data-message-external-link", "true")
  })
})

describe("MessageBody — theme contrast", () => {
  it("pins body copy to the semantic foreground token", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "Readable in both themes" }),
      )
    })

    const body = renderer!.container.querySelector<HTMLElement>("div.markdown-chat")!
    expect(body.className).toContain("text-foreground")
  })
})

describe("MessageBody — remote image geometry", () => {
  it("keeps Streamdown's native image wrapper and download control", async () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "![portrait](https://example.com/photo.png)" }),
      )
    })

    expect(renderer!.container.querySelectorAll('[data-streamdown="image-wrapper"]')).toHaveLength(1)
    const image = renderer!.container.querySelector<HTMLImageElement>('[data-streamdown="image"]')!
    Object.defineProperties(image, {
      decode: { configurable: true, value: () => Promise.resolve() },
      naturalWidth: { configurable: true, value: 800 },
      naturalHeight: { configurable: true, value: 450 },
    })
    await act(async () => fireEvent.load(image))
    const downloadButton = renderer!.getByRole("button", { name: "Download image" })
    expect(downloadButton.tagName).toBe("BUTTON")
    expect(downloadButton).not.toHaveAttribute("title")
  })

  it("caps community Markdown images at 300px without distorting their ratio", () => {
    const css = staticContractInput0
    expect(css).toContain('[data-community-message-body] [data-streamdown="image-wrapper"]')
    expect(css).toMatch(/\[data-community-message-body\] \[data-streamdown="image-wrapper"\][^{]*\{[^}]*max-width: 100%;/s)
    expect(css).toMatch(/\[data-community-message-body\] \[data-streamdown="image"\][^{]*\{[^}]*width: 100%;[^}]*height: 100%;[^}]*max-width: 100%;[^}]*max-height: 100%;[^}]*object-fit: contain;/s)
  })
})

// Regression test for the bug MD_LITERAL_TAGS included "spoiler" fixed:
// Streamdown's `literalTagContent` flattens every descendant of a listed
// tag into one text node. `mention`/`channelref` are leaf nodes so that's
// harmless, but a spoiler must preserve nested markdown children — this
// drives the full Streamdown pipeline (not just the mdast layer covered by
// spoiler-syntax.test.ts) to prove the nested `<strong>` survives.
describe("MessageBody — spoiler nested formatting (full Streamdown pipeline)", () => {
  it("keeps a nested <strong> intact after expanding a spoiler that wraps bold text", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "||I think **this** is neat||" }),
      )
    })

    // The spoiler renders as a clickable button (see inline-marks.tsx's
    // `Spoiler`); expand it, then confirm the bold span Streamdown renders
    // for `**this**` (`<span data-streamdown="strong">`) survived as a real
    // child element — not flattened into the button's own text content.
    const button = renderer!.getByRole("button")
    fireEvent.click(button)

    const bold = renderer!.container.querySelectorAll('[data-streamdown="strong"]')
    expect(bold).toHaveLength(1)
    expect(bold[0]).toHaveTextContent("this")
  })

  it("still hides/expands a plain spoiler with no nested formatting (regression)", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "||secret||" }),
      )
    })

    expect(renderer!.getByRole("button")).toHaveTextContent("secret")
  })
})

// Regression for the sanitize allowlist case-mismatch: `MD_ALLOWED_TAGS`
// declared the mention attrs in kebab-case (`data-tag`) while chatSyntaxHandlers
// emits camelCase hast property keys (`dataTag`), so `hast-util-sanitize`
// dropped them. That silently stripped the discriminator from the rendered
// pill (same-name mentions all resolved to the first match on click) and the
// everyone/here flag (lost their styling). These drive the FULL Streamdown +
// sanitize pipeline — the mdast-only unit tests in message-markdown.test.ts
// pass kebab props directly and can't catch this.
describe("MessageBody — mention pill survives sanitize (full pipeline)", () => {
  it("updates the same body through partial supplementary-prefixed input and a genuine mention", () => {
    const onOpenProfile = vi.fn()
    const text = "𠮷@Alice#0001"
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text: "", onOpenProfile })) })
    for (let end = 1; end <= text.length; end++) {
      act(() => { renderer!.rerender(React.createElement(MessageBody, { text: text.slice(0, end), onOpenProfile })) })
      const body = renderer!.container.querySelector("[data-community-message-body]")!
      expect(body.textContent).toBe(text.slice(0, end))
      expect(body.querySelectorAll('[title="@Alice"]')).toHaveLength(0)
    }
    act(() => { renderer!.rerender(React.createElement(MessageBody, { text: "🎉@Alice#0001", onOpenProfile })) })
    fireEvent.click(renderer!.getByRole("button", { name: "@Alice" }))
    expect(onOpenProfile).toHaveBeenCalledWith("Alice", expect.anything(), "0001")
    act(() => { renderer!.rerender(React.createElement(MessageBody, { text, onOpenProfile })) })
    expect(renderer!.container.querySelectorAll('[title="@Alice"]')).toHaveLength(0)
    expect(renderer!.container.querySelector("[data-community-message-body]")!.textContent).toBe(text)
  })

  it.each([
    ["𠮷@Alice#0001", "𠮷@Alice#0001"],
    ["@Alice#0001𠀀", "@Alice#0001𠀀"],
    ["\\@Alice#0001", "@Alice#0001"],
    ["&#64;Alice#0001", "@Alice#0001"],
    ["\\@everyone", "@everyone"],
    ["&commat;everyone", "@everyone"],
    ["`@Alice#0001 @everyone`", "@Alice#0001 @everyone"],
    ["[@Alice#0001 @everyone](https://example.com)", "@Alice#0001 @everyone"],
  ])("keeps protected/literal text through the actual pipeline: %s", (text, visible) => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, { text, onOpenProfile: vi.fn() }))
    })
    const body = renderer!.container.querySelector("[data-community-message-body]")!
    expect(body).toHaveTextContent(visible)
    expect(body.querySelectorAll('[title="@Alice"], [title="@everyone"]')).toHaveLength(0)
  })

  it("renders an HTML-looking member name as one literal pill and opens the tagged profile", () => {
    const onOpenProfile = vi.fn()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "hi @<b>Alice</b>#0042", onOpenProfile }),
      )
    })

    const pill = renderer!.getByRole("button")
    expect(pill).toHaveTextContent("@<b>Alice</b>")
    expect(renderer!.container.querySelectorAll("b")).toHaveLength(0)
    fireEvent.click(pill)
    expect(onOpenProfile).toHaveBeenCalledWith("<b>Alice</b>", expect.anything(), "0042")
  })

  it("renders an event-handler-shaped member name as text without creating an image element", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "@<img src=x onerror=alert(1)>#0042" }),
      )
    })

    const pill = renderer!.getByText("@<img src=x onerror=alert(1)>", { selector: "span" })
    expect(pill).toBeInTheDocument()
    expect(renderer!.container.querySelectorAll("img")).toHaveLength(0)
    expect(renderer!.container.querySelectorAll("script")).toHaveLength(0)
  })

  it("forwards the discriminator from a @Name#dddd handle to onOpenProfile on click", () => {
    const calls: Array<[string, unknown, string | undefined]> = []
    const onOpenProfile = (name: string, _e: React.MouseEvent, discriminator?: string) => {
      calls.push([name, _e, discriminator])
    }
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "hi @Gus#0042", onOpenProfile }),
      )
    })
    const pill = renderer!.getByRole("button")
    expect(pill).toHaveTextContent("@Gus")
    fireEvent.click(pill)
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe("Gus")
    expect(calls[0][2]).toBe("0042")
  })

  it("keeps the @everyone flag so it renders with the distinct primary styling, and is not clickable", () => {
    const onOpenProfile = vi.fn()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "cc @everyone hi", onOpenProfile }),
      )
    })
    // @everyone has no user behind it → rendered as a non-clickable <span>
    // (not a <button>), with the distinct primary tint.
    const pill = renderer!.getByText("@everyone", { selector: "span" })
    expect(pill.className).toContain("text-primary")
    expect(pill).not.toHaveAttribute("role", "button")
  })
})

// The composer serializes multi-line content with single `\n` separators
// (getText's blockSeparator). Standard markdown collapses a single `\n` to a
// space; `remark-breaks` (added to the remark pipeline) turns it into a hard
// line break so typed/pasted newlines survive. These drive the full pipeline.
describe("MessageBody — single newlines render as hard breaks (remark-breaks)", () => {
  it("renders a <br> for a single \\n between two lines", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "line one\nline two" }),
      )
    })
    const brs = renderer!.container.querySelectorAll("br")
    expect(brs.length).toBeGreaterThanOrEqual(1)
  })

  it("still renders a blank line (\\n\\n) as separate paragraphs", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(
        React.createElement(MessageBody, { text: "para one\n\npara two" }),
      )
    })
    const paras = renderer!.container.querySelectorAll("p")
    expect(paras.length).toBe(2)
  })
})


describe("MessageBody — redacted content", () => {
  it("renders builtin, custom and adjacent placeholders without changing surrounding prose", () => {
    const text = "Email:[REDACTED_EMAIL]，key [REDACTED_ENV_KEY] [REDACTED][REDACTED_PHONE]。"
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text })) })
    expect(renderer!.container.querySelectorAll("[data-redacted]")).toHaveLength(4)
    expect(renderer!.container.textContent).toBe(text)
  })

  it("keeps badges inside emphasis, quotes, tables and hidden spoilers", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: "**[REDACTED_SECRET]**\n\n> [REDACTED_ID_CARD]\n\n| Value |\n| --- |\n| [REDACTED_BANK_CARD] |\n\n||[REDACTED_TOKEN]||",
      }))
    })
    for (const selector of ['[data-streamdown="strong"]', "blockquote", "td", "button"]) {
      expect(renderer!.container.querySelector(`${selector} [data-redacted]`), selector).not.toBeNull()
    }
    expect(extractTableDataFromElement(renderer!.container.querySelector("table")!).rows).toEqual([["[REDACTED_BANK_CARD]"]])
    const spoiler = renderer!.container.querySelector("button [data-redacted]")!.parentElement!
    expect(spoiler.className).toContain("[&_[data-redacted]]:invisible")
    act(() => { fireEvent.click(spoiler) })
    expect(spoiler.className).not.toContain("[&_[data-redacted]]:invisible")
  })

  it("prioritizes badges in inline code, fenced code, links and escaped text", async () => {
    const copy = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } })
    const text = "`[REDACTED_SECRET]`\n\n```js\nconst key = '[REDACTED_ENV_KEY]';\n  next();\n```\n\n[[REDACTED_EMAIL]](https://example.com)\n\n\\[REDACTED_PHONE] &#91;REDACTED_TOKEN]"
    let renderer: ReturnType<typeof render>
    try {
      act(() => { renderer = render(React.createElement(MessageBody, { text })) })
      expect(renderer!.container.querySelectorAll("[data-redacted]")).toHaveLength(5)
      expect(renderer!.container.querySelector('code[data-streamdown="inline-code"] [data-redacted]')).not.toBeNull()
      expect(renderer!.container.querySelector("pre code [data-redacted]"), renderer!.container.innerHTML).not.toBeNull()
      expect(renderer!.container.querySelector("a [data-redacted]")).not.toBeNull()
      expect(renderer!.container.querySelector("pre code")!.textContent).toBe("const key = '[REDACTED_ENV_KEY]';\n  next();\n")
      await act(async () => { fireEvent.click(renderer!.container.querySelector('[data-streamdown="code-block-copy-button"]')!) })
      expect(copy).toHaveBeenCalledWith("const key = '[REDACTED_ENV_KEY]';\n  next();\n")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("leaves incomplete and lowercase markers unchanged", () => {
    const text = "[redacted_email] [REDACTED_] [REDACTED_EMAIL"
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text })) })
    expect(renderer!.container.querySelectorAll("[data-redacted]")).toHaveLength(0)
    expect(renderer!.container.textContent).toBe(text)
  })

  it("does not turn user-authored HTML into redaction badges", () => {
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text: "<redacted>ordinary text</redacted>" })) })
    expect(renderer!.container.querySelectorAll("[data-redacted]")).toHaveLength(0)
    expect(renderer!.container.textContent).toContain("ordinary text")
  })
})


describe("MessageBody — specialized redaction rendering", () => {
  it("preserves inline and display double-dollar math with redacted badges", () => {
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text: "inline $$x + [REDACTED_EMAIL]$$\n\n$$\ny + [REDACTED_TOKEN]\n$$" })) })
    expect(renderer!.container.querySelectorAll(".katex")).toHaveLength(2)
    expect(renderer!.container.querySelectorAll(".katex-html [data-redacted]")).toHaveLength(2)
    expect(renderer!.container.querySelector(".katex-display")).not.toBeNull()
  })
})

describe("MessageBody — hardened chat Markdown parser traps (full Streamdown pipeline)", () => {
  it("does not turn 4-space indented lines after a blank line into an indented code block", () => {
    const pasted = "export default {\n  async fetch() {\n\n    const a = 1;\n  }\n}"
    let renderer: ReturnType<typeof render>
    act(() => { renderer = render(React.createElement(MessageBody, { text: pasted })) })
    expect(renderer!.container.querySelector("pre")).toBeNull()
    expect(renderer!.container.querySelector("code")).toBeNull()
    expect(renderer!.container.textContent).toContain("const a = 1;")
  })

  it("keeps single-dollar prices and env vars as literal text while rendering double-dollar math", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: "Price rose from $10 to $20\necho $HOME and $PATH\n\n$$E = mc^2$$",
      }))
    })
    expect(renderer!.container.querySelectorAll(".katex")).toHaveLength(1)
    expect(renderer!.container.textContent).toContain("Price rose from $10 to $20")
    expect(renderer!.container.textContent).toContain("echo $HOME and $PATH")
  })

  it("disables setext underline headings while preserving ATX headings and standalone --- horizontal rules", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: "Plain prose line\n---\n\nAnother prose line\n===\n\n## Real heading\n\nFirst paragraph\n\n---\n\nSecond paragraph",
      }))
    })
    const headings = [...renderer!.container.querySelectorAll("h1, h2")]
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent("Real heading")
    // Both `---` directly below prose (now a thematic break instead of a setext H2)
    // and standalone `---` render as <hr>; `===` stays literal text.
    expect(renderer!.container.querySelectorAll("hr")).toHaveLength(2)
    expect(renderer!.container.textContent).toContain("Plain prose line")
    expect(renderer!.container.textContent).toContain("Another prose line")
    expect(renderer!.container.textContent).toContain("===")
  })

  it("disables single-tilde strikethrough in both full and preview plugins while preserving ~~double-tilde~~", () => {
    let fullView: ReturnType<typeof render>
    act(() => {
      fullView = render(React.createElement(MessageBody, {
        text: "latency ~100ms~200ms range, ~~real strike~~, 界~~界~~。",
      }))
    })
    const fullDels = [...fullView!.container.querySelectorAll("del")]
    expect(fullDels.map((el) => el.textContent)).toEqual(["real strike", "界"])
    expect(fullView!.container.textContent).toContain("latency ~100ms~200ms range")

    let previewView: ReturnType<typeof render>
    act(() => {
      previewView = render(React.createElement(RealMessageBody, {
        text: "latency ~100ms~200ms range, ~~real strike~~",
      }))
    })
    const previewDels = [...previewView!.container.querySelectorAll("del")]
    expect(previewDels.map((el) => el.textContent)).toEqual(["real strike"])
    expect(previewView!.container.textContent).toContain("latency ~100ms~200ms range")
  })

  it("keeps [label]: url lines visible instead of swallowing them as reference definitions", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: "[docs]: https://example.com\nBody text",
      }))
    })
    const body = renderer!.container.querySelector("[data-community-message-body]")!
    expect(body.textContent).toContain("[docs]:")
    expect(body.textContent).toContain("https://example.com")
    expect(body.textContent).toContain("Body text")
  })

  it("does not let raw HTML tags swallow mentions, refs, line breaks, or bold, while keeping literal <b>bold</b> and <https://...> autolinks", () => {
    const onOpenProfile = vi.fn()
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: "<div\nPlain text @Alice#0001 **strong**\nliteral <b>bold</b> and <https://example.com/docs>",
        onOpenProfile,
      }))
    })
    const body = renderer!.container.querySelector("[data-community-message-body]")!
    expect(body.querySelectorAll("b")).toHaveLength(0)
    expect(body.textContent).toContain("<div")
    expect(body.textContent).toContain("literal <b>bold</b>")
    expect(body.querySelectorAll("br").length).toBeGreaterThanOrEqual(2)
    expect(renderer!.getByRole("button", { name: "@Alice" })).toBeInTheDocument()
    expect(body.querySelector('[data-streamdown="strong"]')).toHaveTextContent("strong")
    const autolink = body.querySelector('a[href="https://example.com/docs"]')
    expect(autolink).not.toBeNull()
  })
})

describe("MessageBody — long Markdown and table fullscreen", () => {
  it("renders long wrapped Markdown paragraphs with inline code and multi-line fenced code blocks intact", () => {
    const longParagraph = Array.from(
      { length: 40 },
      (_, index) => `wrapped phrase ${index} with \`inline-${index}\` content`,
    ).join(" ")
    const fencedLines = Array.from(
      { length: 20 },
      (_, index) => `const row${index} = "${"x".repeat(32)}"`,
    ).join("\n")
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, {
        text: `Intro paragraph.\n\n${longParagraph}\n\n\`\`\`ts\n${fencedLines}\n\`\`\``,
      }))
    })
    const body = renderer!.container.querySelector("[data-community-message-body]")!
    expect(body).toHaveTextContent("wrapped phrase 0 with inline-0 content")
    expect(body).toHaveTextContent("wrapped phrase 39 with inline-39 content")
    expect(body.querySelectorAll('code[data-streamdown="inline-code"]')).toHaveLength(40)
    const preCode = body.querySelector("pre code")
    expect(preCode).not.toBeNull()
    expect(preCode!.textContent).toContain("const row0 =")
    expect(preCode!.textContent).toContain("const row19 =")
  })

  it("opens and exits fullscreen for a wide Markdown table while keeping all headers and cells intact", () => {
    const headers = ["Exact baseline location(s)", "Purpose / current context", "Column_2", "Column_3", "Column_4"]
    const wideTable = [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      ...Array.from({ length: 12 }, (_, row) => `| ${headers.map((_, col) => (
        row === 0 && col === 0 ? "FIRST_TABLE" : row === 11 && col === 4 ? "LAST_TABLE" : `${row}-${col}`
      )).join(" | ")} |`),
    ].join("\n")
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, { text: wideTable }))
    })
    const inlineTable = renderer!.container.querySelector('[data-streamdown="table"]')
    expect(inlineTable).not.toBeNull()
    expect(Array.from(inlineTable!.querySelectorAll("thead th")).map((th) => th.textContent)).toEqual(headers)
    expect(renderer!.getByRole("cell", { name: "FIRST_TABLE", exact: true })).toBeInTheDocument()
    expect(renderer!.getByRole("cell", { name: "LAST_TABLE", exact: true })).toBeInTheDocument()

    act(() => {
      fireEvent.click(renderer!.getByRole("button", { name: "View fullscreen", exact: true }))
    })
    const fullscreen = document.querySelector('[data-message-block-fullscreen="table"]')
    expect(fullscreen).not.toBeNull()
    const fullscreenTable = fullscreen!.querySelector('[data-streamdown="table"]')
    expect(fullscreenTable).not.toBeNull()
    expect(fullscreenTable!.textContent).toContain("FIRST_TABLE")
    expect(fullscreenTable!.textContent).toContain("LAST_TABLE")

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Close table preview", exact: true }))
    })
    expect(document.querySelector('[data-message-block-fullscreen="table"]')).toBeNull()
    expect(renderer!.container.querySelector('[data-streamdown="table"]')).not.toBeNull()
  })

  it("tracks vertical and horizontal scroll-fade state on Streamdown tables, fenced code blocks, and redacted code without altering height limits or actions", () => {
    const tableAndCode = [
      "| Col A | Col B | Col C |",
      "| --- | --- | --- |",
      "| r1a | r1b | r1c |",
      "| r2a | r2b | r2c |",
      "",
      "```ts",
      "const longLine = '0123456789'.repeat(20)",
      "```",
      "",
      "```js",
      "const token = '[REDACTED_ENV_KEY]'",
      "```",
    ].join("\n")

    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(MessageBody, { text: tableAndCode }))
    })

    const tableWrapper = renderer!.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')!
    const tableScroll =
      tableWrapper.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
      ?? Array.from(tableWrapper.children).find(
        (child): child is HTMLElement => child instanceof HTMLElement && Boolean(child.querySelector('[data-streamdown="table"]')),
      )!
    const tableActions = Array.from(tableWrapper.children).find(
      (child): child is HTMLElement => child instanceof HTMLElement && !child.querySelector('[data-streamdown="table"]'),
    )!
    const codeBodies = Array.from(
      renderer!.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]'),
    )
    const codeActions = Array.from(
      renderer!.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block-actions"]'),
    )

    expect(tableWrapper).toHaveAttribute("data-expanded", "true")
    expect(tableScroll.style.maxHeight).toBe("")
    expect(codeBodies).toHaveLength(2)
    expect(tableWrapper).not.toHaveAttribute("data-scroll-fade-y")
    expect(tableActions).not.toHaveAttribute("data-scroll-fade-y")
    for (const actions of codeActions) {
      expect(actions).not.toHaveAttribute("data-scroll-fade-y")
      expect(actions).not.toHaveAttribute("data-scroll-fade-x")
    }

    Object.defineProperties(tableScroll, {
      clientHeight: { configurable: true, writable: true, value: 300 },
      scrollHeight: { configurable: true, writable: true, value: 520 },
      scrollTop: { configurable: true, writable: true, value: 0 },
      clientWidth: { configurable: true, writable: true, value: 320 },
      scrollWidth: { configurable: true, writable: true, value: 640 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
    })
    act(() => { fireEvent.scroll(tableScroll) })
    expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "bottom")
    expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "right")

    Object.defineProperties(tableScroll, {
      scrollTop: { configurable: true, writable: true, value: 110 },
      scrollLeft: { configurable: true, writable: true, value: 160 },
    })
    act(() => { fireEvent.scroll(tableScroll) })
    expect(tableScroll).toHaveAttribute("data-scroll-fade-y", "both")
    expect(tableScroll).toHaveAttribute("data-scroll-fade-x", "both")

    for (const codeBody of codeBodies) {
      Object.defineProperties(codeBody, {
        clientHeight: { configurable: true, writable: true, value: 448 },
        scrollHeight: { configurable: true, writable: true, value: 900 },
        scrollTop: { configurable: true, writable: true, value: 452 },
        clientWidth: { configurable: true, writable: true, value: 320 },
        scrollWidth: { configurable: true, writable: true, value: 700 },
        scrollLeft: { configurable: true, writable: true, value: 380 },
      })
      act(() => { fireEvent.scroll(codeBody) })
      expect(codeBody).toHaveAttribute("data-scroll-fade-y", "top")
      expect(codeBody).toHaveAttribute("data-scroll-fade-x", "left")
    }

    const css = staticContractInput0
    expect(css).toMatch(/\[data-streamdown="code-block-body"\][^{]*\{[^}]*max-height: 28rem !important;/s)
    expect(css).toContain('[data-community-message-body] [data-scroll-fade-y]:not([data-scroll-fade-y="none"])[data-scroll-fade-x]:not([data-scroll-fade-x="none"])')
    expect(css).toContain("-webkit-mask-composite: source-in;")
    expect(css).toContain("mask-composite: intersect;")
  })
})

describe("MessageBody — plain-text fast path", () => {
  it("renders plain text and single-newline lines directly without Streamdown", () => {
    expect(isPlainTextMessageBody("好的")).toBe(true)
    expect(isPlainTextMessageBody("Hello, world! (2026-11-24)")).toBe(true)
    expect(isPlainTextMessageBody("line one\nline two")).toBe(true)

    for (const rich of [
      "**bold**",
      "`code`",
      "Visit https://example.com",
      "Visit www.example.com",
      "hi @Alice#0001",
      "/Alook#5620/fix/#372",
      "||secret||",
      "$x^2$",
      "[REDACTED_EMAIL]",
      "[alook-html-preview](a1)",
      "- item",
      "1. item",
      "> quote",
      "para one\n\npara two",
      "&commat;everyone",
      "<b>raw</b>",
    ]) {
      expect(isPlainTextMessageBody(rich), rich).toBe(false)
    }

    const view = render(React.createElement(RealMessageBody, { text: "第一行\n第二行" }))
    const body = view.container.querySelector("[data-community-message-body]")!
    expect(body).toHaveAttribute("data-message-body-mode", "plain")
    expect(body.querySelectorAll("br")).toHaveLength(1)
    expect(body.textContent).toBe("第一行第二行")
  })

  it("gates heavy math/mermaid plugins on actual math or mermaid syntax", () => {
    for (const lightweight of [
      "**bold** and `code`",
      "Total cost is $50 for 2 seats",
      "```ts\nconst x = 1\n```",
      "Visit https://example.com with @Alice#0001 and ||spoiler||",
      "[REDACTED_EMAIL]",
    ]) {
      expect(needsFullMessageBodyPlugins(lightweight), lightweight).toBe(false)
    }

    for (const heavy of [
      "Inline math $x^2 + y^2 = z^2$",
      "Block math:\n$$\n\\int_0^1 x dx\n$$",
      "Escaped \\(a + b\\) or \\[c + d\\]",
      "```mermaid\ngraph TD;\nA-->B;\n```",
      "~~~MERMAID\nsequenceDiagram\n~~~",
    ]) {
      expect(needsFullMessageBodyPlugins(heavy), heavy).toBe(true)
    }
  })

  it("matches Streamdown output across bare-colon plain-text cases while routing URI schemes to rich rendering", () => {
    const plainColonCases = [
      "12:30",
      "key: value",
      ":smile:",
      "lt:abcd1234: payload",
      "C: drive",
      "a:1\nb:2",
    ]
    for (const text of plainColonCases) {
      expect(isPlainTextMessageBody(text), text).toBe(true)
      const plainView = render(React.createElement(RealMessageBody, { text }))
      const richView = render(React.createElement(MessageBody, { text }))
      const plainBody = plainView.container.querySelector("[data-community-message-body]")!
      const richBody = richView.container.querySelector("[data-community-message-body]")!
      expect(plainBody, text).toHaveAttribute("data-message-body-mode", "plain")
      expect((plainBody.textContent ?? "").replace(/\n/g, ""), text).toBe((richBody.textContent ?? "").replace(/\n/g, ""))
      expect(plainBody.querySelectorAll("a"), text).toHaveLength(0)
      expect(richBody.querySelectorAll("a"), text).toHaveLength(0)
      expect(plainBody.querySelectorAll("br").length, text).toBe(richBody.querySelectorAll("br").length)
      plainView.unmount()
      richView.unmount()
    }

    for (const uriText of [
      "https://example.com",
      "http://example.com",
      "mailto:a@b.com",
      "tel:+15551234",
      "file:///tmp/a",
      "xmpp:a@b.com",
    ]) {
      expect(isPlainTextMessageBody(uriText), uriText).toBe(false)
    }
  })
})
