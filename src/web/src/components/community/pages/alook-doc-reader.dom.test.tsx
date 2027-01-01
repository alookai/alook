import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { clearMermaidSvgCache } from "@/hooks/community/use-message-block-actions"
import * as streamdownPlugins from "@/lib/streamdown-plugins"

const mocks = vi.hoisted(() => ({
  tauri: false,
  openUrl: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: () => mocks.tauri,
}))

import type { DocNode } from "@alook/shared/doc-markdown-ast"
import { AlookDocReader } from "./alook-doc-reader"

describe("AlookDocReader mailto routing and clipboard feedback", () => {
  const originalTauriInternals = (window as { __TAURI__?: unknown }).__TAURI__
  const originalClipboard = navigator.clipboard
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const originalExecCommand = document.execCommand

  beforeEach(() => {
    mocks.tauri = false
    mocks.openUrl.mockReset().mockResolvedValue(undefined)
    ;(window as { __TAURI__?: unknown }).__TAURI__ = {
      opener: { openUrl: mocks.openUrl },
    }
  })

  afterEach(() => {
    ;(window as { __TAURI__?: unknown }).__TAURI__ = originalTauriInternals
    Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true })
    Object.defineProperty(document, "execCommand", { value: originalExecCommand, configurable: true })
  })

  it("routes mailto links through MessageExternalLink without target=_blank and intercepts under isTauri()", async () => {
    mocks.tauri = true
    const parsedDoc: DocNode = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Contact " },
            { type: "text", text: "Support", marks: [{ type: "link", attrs: { href: "MAILTO:support@example.com" } }] },
            { type: "text", text: " or visit " },
            { type: "text", text: "Docs", marks: [{ type: "link", attrs: { href: "https://example.com/docs" } }] },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Jump to " },
            { type: "text", text: "Overview", marks: [{ type: "link", attrs: { href: "#overview" } }] },
            { type: "text", text: " or " },
            { type: "text", text: "Home", marks: [{ type: "link", attrs: { href: "/c/me" } }] },
          ],
        },
      ],
    }

    render(
      <AlookDocReader
        title="Guide"
        markdown="Guide"
        parsedDoc={parsedDoc}
        fullscreen={false}
      />,
    )

    const mailtoLink = screen.getByRole("link", { name: "Support" })
    expect(mailtoLink.getAttribute("href")).toBe("mailto:support@example.com")
    expect(mailtoLink.getAttribute("target")).toBeNull()

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true })
    mailtoLink.dispatchEvent(clickEvent)
    expect(clickEvent.defaultPrevented).toBe(true)
    await vi.waitFor(() => {
      expect(mocks.openUrl).toHaveBeenCalledExactlyOnceWith("mailto:support@example.com")
    })

    const httpsLink = screen.getByRole("link", { name: "Docs" })
    expect(httpsLink.getAttribute("href")).toBe("https://example.com/docs")
    expect(httpsLink.getAttribute("target")).toBe("_blank")
    expect(httpsLink.getAttribute("rel")).toBe("noopener noreferrer")

    const hashLink = screen.getByRole("link", { name: "Overview" })
    expect(hashLink.getAttribute("href")).toBe("#overview")
    expect(hashLink.getAttribute("target")).toBeNull()

    const internalLink = screen.getByRole("link", { name: "Home" })
    expect(internalLink.getAttribute("href")).toBe("/c/me")
    expect(internalLink.getAttribute("target")).toBeNull()
  })

  it("does not display Copied when code block copy fails", async () => {
    const writeText = vi.fn().mockRejectedValueOnce(new Error("Clipboard denied")).mockResolvedValueOnce(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    })
    const parsedDoc: DocNode = {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: "ts" },
          content: [{ type: "text", text: "const x = 1" }],
        },
      ],
    }

    render(
      <AlookDocReader
        title="Code"
        markdown="const x = 1"
        parsedDoc={parsedDoc}
        fullscreen={false}
      />,
    )

    const copyBtn = screen.getByRole("button", { name: "Copy code" })
    await act(async () => {
      fireEvent.click(copyBtn)
    })

    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledOnce()
    })
    expect(copyBtn.textContent).toContain("Copy")
    expect(copyBtn.textContent).not.toContain("Copied")

    await act(async () => {
      fireEvent.click(copyBtn)
    })
    await vi.waitFor(() => {
      expect(copyBtn.textContent).toContain("Copied")
    })
  })

  it("applies the editorial readerProse containment class to rendered read-mode prose", () => {
    const parsedDoc: DocNode = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hello reader" }] }],
    }
    const { container } = render(
      <AlookDocReader title="Doc" markdown="Hello reader" parsedDoc={parsedDoc} fullscreen={false} />,
    )
    expect(container.querySelector('[class*="readerProse"]')).not.toBeNull()
  })

  it("renders empty document copy when markdown is blank", () => {
    render(<AlookDocReader title="Blank Doc" markdown="   " fullscreen={false} />)
    expect(screen.getByText("Empty document.")).toBeInTheDocument()
  })

  it("localizes tip and warning callout labels across locales", () => {
    const parsedDoc: DocNode = {
      type: "doc",
      content: [
        {
          type: "callout",
          attrs: { variant: "tip" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "Helpful hint" }] }],
        },
        {
          type: "callout",
          attrs: { variant: "warning" },
          content: [{ type: "paragraph", content: [{ type: "text", text: "Be careful" }] }],
        },
      ],
    }
    try {
      setLocale("zh-CN", { reload: false })
      const view = render(
        <AlookDocReader
          title="Callouts"
          markdown="> tip"
          parsedDoc={parsedDoc}
          updatedAt="2026-12-27T04:00:00.000Z"
          fullscreen={false}
        />,
      )
      expect(view.getByText(m.community_pages_doc_callout_tip())).toBeInTheDocument()
      expect(view.getByText(m.tools_audit_warning())).toBeInTheDocument()
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("renders fenced mermaid and uppercase MERMAID blocks lazily while keeping non-mermaid and empty mermaid fences as code blocks", async () => {
    clearMermaidSvgCache()
    const renderMock = vi.fn(async (_id: string, source: string) => ({
      svg: `<svg viewBox="0 0 160 80"><text>${source.includes("Upper") ? "Upper" : "Lower"}</text></svg>`,
    }))
    const getMermaidSpy = vi.spyOn(streamdownPlugins.mermaid, "getMermaid").mockReturnValue({
      initialize: vi.fn(),
      render: renderMock,
    })

    try {
      // Non-mermaid and empty mermaid fences must NOT invoke mermaid renderer
      const nonMermaidDoc: DocNode = {
        type: "doc",
        content: [
          { type: "codeBlock", attrs: { language: "ts" }, content: [{ type: "text", text: "const x = 1" }] },
          { type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: "   " }] },
        ],
      }
      const nonMermaidView = render(
        <AlookDocReader title="Code Only" markdown="code" parsedDoc={nonMermaidDoc} fullscreen={false} />,
      )
      expect(nonMermaidView.container.querySelector('[data-streamdown="mermaid-block"]')).toBeNull()
      expect(getMermaidSpy).not.toHaveBeenCalled()
      nonMermaidView.unmount()

      // Lowercase and uppercase MERMAID fences render lazily with Copy and Fullscreen controls
      const mermaidDoc: DocNode = {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "mermaid" },
            content: [{ type: "text", text: "flowchart LR\n  Lower --> Out" }],
          },
          {
            type: "codeBlock",
            attrs: { language: "MERMAID" },
            content: [{ type: "text", text: "flowchart LR\n  Upper --> Out" }],
          },
        ],
      }
      const mermaidView = render(
        <AlookDocReader title="Architecture" markdown="diagram" parsedDoc={mermaidDoc} fullscreen={false} />,
      )
      await waitFor(() => {
        expect(mermaidView.container.querySelectorAll('[data-streamdown="mermaid"] svg')).toHaveLength(2)
      })
      expect(mermaidView.getAllByRole("button", { name: "Copy diagram text" })).toHaveLength(2)
      expect(mermaidView.getAllByRole("button", { name: "View fullscreen" })).toHaveLength(2)
      mermaidView.unmount()
    } finally {
      getMermaidSpy.mockRestore()
      clearMermaidSvgCache()
    }
  })
})
