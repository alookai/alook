import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { SESSION_VIEWER_FAQS } from "@/lib/tools/session-viewer-guide"
import ClaudeCodeSessionViewerPage, { metadata } from "./page"

vi.mock("@/components/home/public-site-header", () => ({
  PublicSiteHeader: ({ currentPath }: { currentPath: string }) => (
    <header data-testid="mock-public-header" data-path={currentPath} />
  ),
}))
vi.mock("@/components/home/landing-footer", () => ({
  LandingFooter: () => <footer data-testid="mock-landing-footer" />,
}))
vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  window.history.replaceState({}, "", "/")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("ClaudeCodeSessionViewerPage", () => {
  it("exports canonical SEO metadata for /tools/claude-code-session-viewer", () => {
    expect(metadata.title).toEqual({
      absolute: "Claude Code Session Viewer & Secret Redactor (JSONL) — Alook",
    })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/claude-code-session-viewer")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero stamp, preloaded redacted sample 1 timeline, 6 FAQs, and 3-level BreadcrumbList JSON-LD", () => {
    const { container } = render(<ClaudeCodeSessionViewerPage />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Claude Code session viewer")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)

    const stamp = container.querySelector('[data-slot="tool-local-free-stamp"]')
    expect(stamp).not.toBeNull()
    expect(stamp).toHaveTextContent("100% LOCAL & FREE")
    expect(stamp).toHaveTextContent("IN BROWSER · ZERO UPLOAD")
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("stat-turns")).toHaveTextContent("3")
    expect(screen.getByTestId("stat-tools")).toHaveTextContent("3")
    expect(screen.getByTestId("stat-redacted")).toHaveTextContent("8 secrets redacted")

    const turnRedactedSum = screen
      .getAllByTestId("session-turn")
      .reduce((sum, node) => {
        const badge = [...node.querySelectorAll('[data-slot="badge"]')].find((el) =>
          /^\d+ redacted$/.test(el.textContent?.trim() ?? ""),
        )
        return sum + (badge ? Number.parseInt(badge.textContent ?? "0", 10) : 0)
      }, 0)
    expect(turnRedactedSum).toBe(8)

    const pills = container.querySelectorAll('[data-slot="redacted-pill"]')
    expect(pills.length).toBeGreaterThanOrEqual(3)
    expect(screen.getByTestId("session-timeline").textContent).not.toContain("sk-ant-api03")

    const inspectBridge = screen.getByTestId("session-inspect-bridge")
    expect(inspectBridge.querySelector('a[href="/download"]')).toHaveTextContent("Connect your local agents free on Alook")
    expect(screen.getByTestId("session-quick-export-btn")).toHaveTextContent("Export PR / Handoff")

    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    const comparisonRows = container.querySelectorAll("table tbody tr")
    expect(comparisonRows.length).toBeGreaterThanOrEqual(3)
    for (const row of comparisonRows) {
      expect(row).toHaveClass("flex", "flex-col", "sm:table-row")
      expect(row.querySelectorAll("td > span.sm\\:hidden")).toHaveLength(2)
    }

    for (const faq of SESSION_VIEWER_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
    }

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((node) => node["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3)
  })

  it("toggles redaction rules, applies custom terms, filters turns, and switches samples via dropdown", async () => {
    render(<ClaudeCodeSessionViewerPage />)

    const secretsBefore = Number(screen.getByTestId("redaction-count-secrets").textContent)
    expect(secretsBefore).toBeGreaterThanOrEqual(3)

    fireEvent.click(screen.getByRole("checkbox", { name: "API keys & tokens" }))
    expect(screen.getByTestId("redaction-count-secrets")).toHaveTextContent("0")
    expect(screen.getByTestId("session-timeline").textContent).toContain("sk-ant-api03")

    fireEvent.click(screen.getByRole("checkbox", { name: "API keys & tokens" }))
    expect(Number(screen.getByTestId("redaction-count-secrets").textContent)).toBe(secretsBefore)

    fireEvent.change(screen.getByLabelText("Custom terms (comma-separated)"), {
      target: { value: "Stripe, HMAC" },
    })
    expect(Number(screen.getByTestId("redaction-count-custom").textContent)).toBeGreaterThanOrEqual(2)

    fireEvent.click(screen.getByRole("button", { name: "Prompts" }))
    expect(screen.getAllByTestId("session-turn")).toHaveLength(1)

    fireEvent.click(screen.getByRole("button", { name: "All" }))
    expect(screen.getAllByTestId("session-turn")).toHaveLength(3)

    fireEvent.click(screen.getByTestId("session-samples-trigger"))
    const items = await screen.findAllByRole("menuitem")
    expect(items).toHaveLength(4)
    fireEvent.click(screen.getByRole("menuitem", { name: /Clean feature PR session/i }))
    expect(screen.getByTestId("stat-redacted")).toHaveTextContent("0 secrets redacted")
  })

  it("switches to Export for Team sub-tabs, copies/downloads redacted artifacts, and shows embed snippet", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-session")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<ClaudeCodeSessionViewerPage />)

    fireEvent.click(screen.getByTestId("session-quick-export-btn"))
    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    expect(screen.getByTestId("export-redacted-badge").textContent).toContain("8 items scrubbed")
    expect(screen.getByTestId("session-export-preview").textContent).toContain("# AI Coding Session Transcript (Redacted)")
    expect(screen.getByTestId("session-export-preview").textContent).not.toContain("sk-ant-api03")

    fireEvent.click(screen.getByRole("tab", { name: "HTML" }))
    expect(screen.getByTestId("session-export-preview").textContent).toContain("<!doctype html>")

    fireEvent.click(screen.getByRole("tab", { name: "Handoff" }))
    expect(screen.getByTestId("session-export-preview").textContent).toContain("# Session Handoff Context (Redacted)")

    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/i })).toBeInTheDocument())

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Download$/i }))
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-session")
    } finally {
      vi.useRealTimers()
    }

    const snippet = screen.getByTestId("session-viewer-embed-snippet").textContent ?? ""
    expect(snippet).toContain('allow="clipboard-write"')
    expect(snippet).toContain("https://alook.ai/tools/claude-code-session-viewer?embed=1")
  })

  it("hides site chrome and guide in ?embed=1 mode and displays attribution footer", () => {
    window.history.replaceState({}, "", "/tools/claude-code-session-viewer?embed=1")
    const { container } = render(<ClaudeCodeSessionViewerPage />)

    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toBeNull()
    expect(screen.queryByTestId("session-inspect-bridge")).toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook Session Viewer/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/claude-code-session-viewer",
    )
  })
})
