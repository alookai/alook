import { afterEach, describe, expect, it } from "vitest"
import {
  expectEmbedModeHiddenChrome,
  expectResponsiveComparisonRows,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { MCP_CONVERTER_FAQS } from "@/lib/tools/mcp-config-guide"
import McpConfigConverterPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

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

    expectSingleRowTablists()
    expectResponsiveComparisonRows(container, 4, {
      checkTableFixed: true,
      checkSecondColBreak: true,
    })

    // Alook local privacy filter hard-block accuracy + viewport-neutral rendered guide/FAQ copy
    const guideText = container.textContent ?? ""
    expect(guideText).toContain("block messages containing tokens, passwords, or emails before they leave your computer")
    expect(guideText).not.toMatch(/local (?:privacy|PII) filters?\s+scrub/i)
    expect(guideText).not.toMatch(/\b(?:left|right)\s+(?:box|input|pane|tab|card)\b|\b(?:on the|snippets)\s+(?:left|right)\b/i)
    expect(guideText).toContain("input editor")
    expect(guideText).toContain("output tab")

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

    expectToolJsonLd(container, { breadcrumbLength: 3 })
  })

  it("hides site chrome and guide in ?embed=1 mode", () => {
    window.history.replaceState({}, "", "/tools/mcp-config-converter?embed=1")
    const { container } = render(<McpConfigConverterPage />)
    expectEmbedModeHiddenChrome(container)
  })

  it("handles syntax error preset hint, clearing to auto-detect, and Audit tab secret sanitization", async () => {
    render(<McpConfigConverterPage />)

    // Invalid JSON shows parse-error output comment and blocks preset addition with alert hint
    const input = screen.getByLabelText(/JSON \(\.mcp\.json/i) as HTMLTextAreaElement
    fireEvent.change(input, { target: { value: "{invalid json" } })
    expect(screen.getByTestId("mcp-output-preview").textContent).toContain("// Fix input error")

    fireEvent.click(screen.getByTestId("mcp-presets-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Sentry/i }))
    expect(screen.getByRole("alert")).toHaveTextContent(/Fix the syntax error above/i)

    // Clear resets textarea & detected format to Auto-detect; Audit tab has no sanitize CTA when clean
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(input.value).toBe("")
    expect(screen.getByTestId("mcp-detected-format")).toHaveTextContent("Auto-detect")
    fireEvent.click(screen.getByRole("tab", { name: "Audit & Sanitize" }))
    expect(screen.queryByTestId("mcp-sanitize-btn")).toBeNull()

    // Load risky config and sanitize from the Audit & Sanitize tab
    fireEvent.click(screen.getByTestId("mcp-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Risky config/i }))
    fireEvent.click(screen.getByTestId("mcp-sanitize-btn"))
    await waitFor(() => expect(screen.getByText("Secrets sanitized")).toBeInTheDocument())
  })
})
