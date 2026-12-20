import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { AGENT_RULES_FAQS } from "@/lib/tools/agent-rules-guide"
import AgentRulesConverterPage, { metadata } from "./page"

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
    <a href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))

afterEach(() => {
  window.history.replaceState({}, "", "/")
  vi.restoreAllMocks()
})

describe("AgentRulesConverterPage", () => {
  it("exports exact GSEO TDH metadata (54-char title, 156-char description) and canonical self-URL", () => {
    expect(metadata.title).toEqual({ absolute: "CLAUDE.md & AGENTS.md Linter & Rules Converter — Alook" })
    expect(String((metadata.title as { absolute: string }).absolute).length).toBe(54)
    expect(String(metadata.description)).toBe("Lint and convert CLAUDE.md, AGENTS.md, .cursorrules, Cursor .mdc, and Copilot rules locally. Run 8 checks (0-100 score, conflicts, secrets) with zero login.")
    expect(String(metadata.description).length).toBe(156)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/agent-rules-converter")
  })

  it("renders stamp, breadcrumb, clickable health badge, single-row tablists, progressive-disclosure output controls, 8-check linter, Copy report, 7 FAQs, and 3 JSON-LD schemas", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    const { container } = render(<AgentRulesConverterPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Agent rules converter & linter")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("All tools/Agent Rules Converter")
    expect(container.querySelector(".uppercase")).toBeNull()

    // Anti-self-promotion & copy bans + zero single tilde `~`
    const fullText = container.textContent ?? ""
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|approval cards|Alook Pages|#1\s+Best|~/i)

    // Single-row non-wrapping tablists
    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }

    // Default view: @AGENTS.md Kit bundle controls visible, Cursor .mdc controls hidden
    expect(screen.getByTestId("rules-detected-format")).toHaveTextContent("Detected: .cursorrules")
    expect(screen.getByTestId("rules-bundle-controls")).toBeInTheDocument()
    expect(screen.queryByTestId("rules-mdc-controls")).toBeNull()
    fireEvent.click(screen.getByTestId("rules-bundle-claude-md"))
    expect(screen.getByTestId("rules-output-path")).toHaveTextContent("CLAUDE.md")
    expect(screen.getByTestId("rules-output-preview").textContent).toContain("@AGENTS.md")

    // Switch to Cursor .mdc -> frontmatter controls appear and drive live output
    fireEvent.click(screen.getByRole("tab", { name: "Cursor .mdc" }))
    expect(screen.getByTestId("rules-mdc-controls")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("globs"), { target: { value: "apps/web/**/*.tsx" } })
    expect(screen.getByTestId("rules-output-preview").textContent).toContain('globs: "apps/web/**/*.tsx"')

    // R1 P2-2: pasting a .mdc file syncs description/globs/alwaysApply into Cursor .mdc output
    const pastedMdc = "---\ndescription: \"Pasted API contract\"\nglobs: [\"services/**/*.ts\", \"shared/**/*.ts\"]\nalwaysApply: false\n---\n\n# API\nRun `pnpm test`.\n"
    fireEvent.change(screen.getByLabelText(/CLAUDE\.md, AGENTS\.md/i), { target: { value: pastedMdc } })
    const pastedPreview = screen.getByTestId("rules-output-preview").textContent ?? ""
    expect(pastedPreview).toContain('description: "Pasted API contract"')
    expect(pastedPreview).toContain('globs: ["services/**/*.ts", "shared/**/*.ts"]')
    expect(pastedPreview).toContain("alwaysApply: false")

    // Switch to CLAUDE.md -> pointer mode toggle
    fireEvent.click(screen.getByRole("tab", { name: "CLAUDE.md" }))
    expect(screen.getByTestId("rules-claude-controls")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("rules-claude-pointer"))
    expect(screen.getByTestId("rules-output-preview").textContent).toContain("@AGENTS.md")

    // Load bloated CLAUDE.md -> secret banner appears & Auto-Fix scrubs key
    fireEvent.click(screen.getByTestId("rules-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Bloated CLAUDE\.md/i }))
    expect(screen.getByTestId("rules-detected-format")).toHaveTextContent("Detected: CLAUDE.md")
    expect(screen.getByTestId("rules-secret-banner")).toHaveTextContent(/hardcoded secret/i)
    fireEvent.click(screen.getByTestId("rules-autofix-btn"))
    await waitFor(() => expect(screen.queryByTestId("rules-secret-banner")).toBeNull())

    // Clicking top-right Grade pill switches directly to Lint & Auto-Fix mode showing all 8 checks + Copy report
    const healthBtn = screen.getByTestId("rules-health-badge")
    expect(healthBtn.tagName).toBe("BUTTON")
    expect(healthBtn).toHaveAttribute("aria-label", "Open lint health report")
    fireEvent.click(healthBtn)
    expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li")).toHaveLength(8)

    fireEvent.click(screen.getByTestId("rules-copy-report-btn"))
    await waitFor(() => expect(screen.getByTestId("rules-copy-report-btn")).toHaveTextContent("Copied report"))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("## Agent Rules Lint Report (Grade "))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("**Format:** CLAUDE.md"))

    // 390px code wrapping, viewport-neutral FAQ copy, canonical official spec URLs, & 7 visible FAQs + 3 JSON-LD schemas
    expect(AGENT_RULES_FAQS).toHaveLength(7)
    const faqCopy = AGENT_RULES_FAQS.flatMap((f) => [f.question, f.answer]).join("\n")
    expect(faqCopy).not.toMatch(/\b(left|right)\s+(box|input|pane|tab|card)\b|\btab on the right\b/i)
    expect(faqCopy).toContain("input editor")
    expect(faqCopy).toContain("output tab")
    const linterFaq = AGENT_RULES_FAQS[5]
    expect(`${linterFaq.question}\n${linterFaq.answer}`).not.toMatch(/scrub|—|~/i)
    for (const faq of AGENT_RULES_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const externalHrefs = Array.from(container.querySelectorAll("a[href^='https://']")).map((a) => a.getAttribute("href"))
    expect(externalHrefs).toContain("https://agents.md/")
    expect(externalHrefs).toContain("https://code.claude.com/docs/en/memory")
    expect(externalHrefs).toContain("https://cursor.com/docs/context/rules")
    expect(externalHrefs).toContain("https://docs.github.com/en/copilot/customizing-copilot/adding-repository-custom-instructions-for-github-copilot")
    expect(externalHrefs).not.toContain("https://docs.cursor.com/context/rules")
    expect(externalHrefs).not.toContain("https://docs.anthropic.com/en/docs/claude-code/memory")
    const mdcCode = Array.from(container.querySelectorAll("code")).find((n) => n.textContent === ".cursor/rules/*.mdc")
    expect(mdcCode?.closest("div")).toHaveClass("wrap-anywhere", "[&_code]:wrap-anywhere")

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    const faqEntities = (parsed["@graph"][2] as { mainEntity: Array<{ name: string }> }).mainEntity
    expect(faqEntities.map((q) => q.name)).toEqual(AGENT_RULES_FAQS.map((f) => f.question))
  })

  it("opens directly in Lint & Auto-Fix mode when ?mode=lint is set while keeping canonical self-URL", async () => {
    window.history.replaceState({}, "", "/tools/agent-rules-converter?mode=lint")
    render(<AgentRulesConverterPage />)
    await waitFor(() => expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li")).toHaveLength(8))
    expect(screen.getByTestId("rules-copy-report-btn")).toBeInTheDocument()
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/agent-rules-converter")
    fireEvent.click(screen.getByRole("tab", { name: "Convert & Sync" }))
    expect(screen.getByTestId("rules-output-preview")).toBeInTheDocument()
  })

  it("hides site chrome and guide in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/agent-rules-converter?embed=1")
    const { container } = render(<AgentRulesConverterPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook Agent Rules Converter/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/agent-rules-converter",
    )
  })
})
