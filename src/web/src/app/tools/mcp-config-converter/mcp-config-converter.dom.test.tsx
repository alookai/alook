import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { MCP_CONVERTER_FAQS, MCP_FORMAT_ROWS } from "@/lib/tools/mcp-config-guide"
import McpConfigConverterPage, { metadata } from "./page"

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

describe("McpConfigConverterPage", () => {
  it("exports canonical SEO metadata with locked Title for /tools/mcp-config-converter", () => {
    expect(metadata.title).toEqual({ absolute: "MCP Config Converter: Claude Code, Codex & Cursor — Alook" })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/mcp-config-converter")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero stamp, breadcrumb back to /tools, 6 output format tabs, preset picker, Audit & Sanitize 1-click fix, and 6 FAQs", async () => {
    const { container } = render(<McpConfigConverterPage />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("MCP config converter")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" })
    expect(breadcrumb).toHaveTextContent("All tools/MCP Converter")
    expect(screen.getByRole("link", { name: "All tools" })).toHaveAttribute("href", "/tools")
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("mcp-detected-format")).toHaveTextContent("Detected: claude-code")
    expect(screen.getByTestId("mcp-output-path")).toHaveTextContent("~/.codex/config.toml")
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("[mcp_servers.github]")

    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    const comparisonTable = container.querySelector("table")
    expect(comparisonTable).toHaveClass("sm:table-fixed")
    const comparisonRows = container.querySelectorAll("table tbody tr")
    expect(comparisonRows.length).toBeGreaterThanOrEqual(4)
    for (const row of comparisonRows) {
      expect(row).toHaveClass("flex", "flex-col", "sm:table-row")
      expect(row.querySelectorAll("td > span.sm\\:hidden")).toHaveLength(2)
      expect(row.querySelectorAll("td")[1]).toHaveClass("sm:wrap-break-word")
    }

    // Alook local privacy filter hard-block accuracy + viewport-neutral guide/FAQ copy
    const guideText = container.textContent ?? ""
    expect(guideText).toContain("block messages containing tokens, passwords, or emails before they leave your computer")
    expect(guideText).not.toMatch(/local (?:privacy|PII) filters?\s+scrub/i)
    const guideCopy = [...MCP_FORMAT_ROWS.flat(), ...MCP_CONVERTER_FAQS.flatMap((f) => [f.question, f.answer])].join("\n")
    expect(guideCopy).not.toMatch(/\b(left|right)\s+(box|input|pane|tab|card)\b|\btab on the right\b/i)
    expect(guideCopy).toContain("input editor")
    expect(guideCopy).toContain("output tab")

    fireEvent.click(screen.getByRole("tab", { name: "OpenCode" }))
    expect(screen.getByTestId("mcp-output-path")).toHaveTextContent("opencode.json")
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain('"type": "local"')

    fireEvent.click(screen.getByRole("tab", { name: "CLI" }))
    expect(screen.getByTestId("mcp-cli-controls")).toBeInTheDocument()
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("claude mcp add")
    fireEvent.click(screen.getByTestId("mcp-cli-scope-project"))
    expect(screen.getByTestId("mcp-output-path")).toHaveTextContent("claude mcp add --scope project")
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("--scope project")
    fireEvent.click(screen.getByTestId("mcp-cli-mode-add-json"))
    expect(screen.getByTestId("mcp-output-path")).toHaveTextContent("claude mcp add-json --scope project")
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("claude mcp add-json")
    fireEvent.click(screen.getByTestId("mcp-cli-windows-toggle"))
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain('"command":"cmd"')

    // Reverse-parse Claude Code CLI snippet example -> Codex TOML
    fireEvent.click(screen.getByTestId("mcp-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Claude Code CLI snippet/i }))
    expect(screen.getByTestId("mcp-detected-format")).toHaveTextContent("Detected: cli")
    fireEvent.click(screen.getByRole("tab", { name: "Codex TOML" }))
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("[mcp_servers.linear]")
    expect(screen.queryByTestId("mcp-cli-controls")).toBeNull()
    fireEvent.click(screen.getByRole("tab", { name: "CLI" }))

    fireEvent.click(screen.getByTestId("mcp-presets-trigger"))
    const presetItems = await screen.findAllByRole("menuitem")
    expect(presetItems).toHaveLength(12)
    fireEvent.click(screen.getByRole("menuitem", { name: /Sentry/i }))
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("sentry")

    // Load risky config -> inline Secret Shield Banner appears in Convert mode and sanitizes in 1 click
    fireEvent.click(screen.getByTestId("mcp-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Risky config/i }))
    expect(screen.getByTestId("mcp-secret-banner")).toHaveTextContent(/hardcoded secret/i)
    expect(screen.getByTestId("mcp-sanitize-btn")).toHaveTextContent("Replace with ${ENV_VAR}")
    fireEvent.click(screen.getByTestId("mcp-sanitize-btn"))
    await waitFor(() => expect(screen.queryByTestId("mcp-secret-banner")).toBeNull())
    expect(screen.getByTestId("mcp-output-preview").textContent).not.toContain("ghp_")

    // Also verify Audit & Sanitize tab renders cleanly
    fireEvent.click(screen.getByRole("tab", { name: "Audit & Sanitize" }))
    expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li").length).toBeGreaterThanOrEqual(3)

    for (const faq of MCP_CONVERTER_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3)
  })

  it("hides site chrome and guide in ?embed=1 mode", () => {
    window.history.replaceState({}, "", "/tools/mcp-config-converter?embed=1")
    const { container } = render(<McpConfigConverterPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
  })
})
