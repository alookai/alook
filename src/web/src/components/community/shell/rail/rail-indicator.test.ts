import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ChannelUnreadIndicator } from "@/components/community/channels/sidebar/channel-unread-indicator"
import { tid } from "@/lib/community/testids"
import { RailIcon } from "./rail-icon"
import { RailIndicator } from "./rail-indicator"

function markup(props: Parameters<typeof RailIndicator>[0]) {
  return renderToStaticMarkup(createElement(RailIndicator, props))
}

function classTokens(html: string): string[] {
  const match = /\bclass="([^"]+)"/.exec(html)
  expect(match?.[1]).toBeTruthy()
  return match![1].trim().split(/\s+/)
}

describe("RailIndicator", () => {
  it.each([
    [{ active: true, unread: true }, "h-8"],
    [{ active: true, unread: false }, "h-8"],
    [{ active: false, unread: true }, "h-2.5"],
    [{ active: false, unread: false }, "h-0"],
  ] as const)("resolves resting height precedence for %o", (props, height) => {
    const html = markup(props)
    expect(html).toContain(height)
    expect(html).toContain("w-1")
    expect(html).toContain("bg-foreground")
    expect(html).toContain("rounded-r-full")
    expect(html).toContain("inset-y-0")
    expect(html).toContain("my-auto")
    expect(html).toContain("transition-opacity")
    expect(html).toContain("duration-150")
    expect(html).toContain("motion-reduce:transition-none")
    expect(html).not.toContain("-translate-y-1/2")
    expect(html).not.toContain("top-1/2")
    expect(html).not.toContain("transition-[height]")
    expect(html).toContain('data-slot="community-server-rail-indicator"')
    if (!props.active) {
      expect(html).toContain("group-hover:h-5")
      expect(html).toContain("group-has-[:focus-visible]:h-5")
    } else {
      expect(html).not.toContain("group-hover:h-5")
    }
  })

  it("exposes the canonical geometry locator", () => {
    expect(markup({ testId: "indicator-id" })).toContain('data-testid="indicator-id"')
  })

  it("retracts a hidden source or expanded-folder bar despite active, unread, hover and focus", () => {
    const html = markup({ active: true, unread: true, hidden: true })
    expect(html).toContain("h-0 opacity-0")
    expect(html).not.toContain("h-8")
    expect(html).not.toContain("group-hover:h-5")
    expect(html).not.toContain("group-has-[:focus-visible]:h-5")
  })

  it("builds the canonical server and folder indicator locators", () => {
    expect(tid.serverRailIndicator("server-id")).toBe("community-server-rail-indicator-server-id")
    expect(tid.serverRailFolderIndicator("folder-id")).toBe("community-server-rail-folder-indicator-folder-id")
  })

  it("keeps Add Server on the shared idle and hover/focus heights", () => {
    const html = renderToStaticMarkup(createElement(RailIcon, {
      label: "+",
      accent: true,
      testId: tid.serverAdd,
    }))

    expect(html).toContain('data-testid="community-server-add"')
    expect(html).toContain("h-0")
    expect(html).toContain("group-hover:h-5")
    expect(html).toContain("group-has-[:focus-visible]:h-5")
    expect(html).not.toContain("h-8")
  })

  it("renders RailIcon as an external link with dashed accent style, indicator, and testId when href is provided", () => {
    const html = renderToStaticMarkup(createElement(RailIcon, {
      label: "D",
      round: true,
      accent: true,
      tooltip: "Download App",
      testId: tid.serverRailDownload,
      href: "/download",
      target: "_blank",
      rel: "noopener noreferrer",
    }))

    expect(html).toContain("<a ")
    expect(html).not.toContain("<button")
    expect(html).toContain('href="/download"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('aria-label="Download App"')
    expect(html).toContain(`data-testid="${tid.serverRailDownload}"`)
    expect(html).toContain('data-slot="community-server-rail-indicator"')
    expect(html).toContain("border-dashed")
    expect(html).toContain("border-foreground/15")
    expect(html).toContain("text-muted-foreground")
    expect(html).not.toContain("bg-secondary")
    expect(html).toContain("rounded-[20px]")
  })

  it("keeps both RailIndicator and ChannelUnreadIndicator on integer centering and GPU-only opacity transitions", () => {
    const samples = [
      markup({ active: true, unread: true }),
      markup({ active: false, unread: true }),
      markup({ active: false, unread: false }),
      markup({ active: true, unread: true, hidden: true }),
      renderToStaticMarkup(createElement(ChannelUnreadIndicator, { visible: true })),
      renderToStaticMarkup(createElement(ChannelUnreadIndicator, { visible: true, dot: true })),
      renderToStaticMarkup(createElement(ChannelUnreadIndicator, { visible: false })),
      renderToStaticMarkup(createElement(ChannelUnreadIndicator, { visible: true, hidden: true })),
    ]

    for (const html of samples) {
      const tokens = classTokens(html)
      expect(tokens).toContain("inset-y-0")
      expect(tokens).toContain("my-auto")
      expect(tokens).toContain("transition-opacity")
      expect(tokens).toContain("duration-150")
      expect(tokens).toContain("motion-reduce:transition-none")
      expect(tokens).not.toContain("-translate-y-1/2")
      expect(tokens).not.toContain("top-1/2")
      expect(tokens).not.toContain("transition-[height]")
      expect(tokens).not.toContain("transition")
    }
  })
})
