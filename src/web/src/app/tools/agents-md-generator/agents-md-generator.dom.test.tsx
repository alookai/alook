import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { DEFAULT_GENERATOR_CONFIG, encodeConfigToHash } from "@/lib/tools/agents-md-generator"
import { AGENTS_MD_GENERATOR_FAQS } from "@/lib/tools/agents-md-guide"
import AgentsMdGeneratorPage, { metadata } from "./page"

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

describe("AgentsMdGeneratorPage v2", () => {
  it("exports canonical SEO metadata for /tools/agents-md-generator", () => {
    expect(metadata.title).toEqual({
      absolute: "Free AGENTS.md & CLAUDE.md Generator for AI Coding Teams",
    })
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/agents-md-generator")
    expect(metadata.openGraph).toMatchObject({
      siteName: "Alook",
      url: "https://alook.ai/tools/agents-md-generator",
      type: "website",
    })
  })

  it("renders concise hero, multi-tool bundle tabs, SSR guide, and 3-level BreadcrumbList + FAQPage JSON-LD", () => {
    const { container } = render(<AgentsMdGeneratorPage />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("AGENTS.md & CLAUDE.md generator")
    expect(heading.querySelectorAll('[data-slot="hand-accent"]')).toHaveLength(1)
    const stamp = container.querySelector('[data-slot="tool-local-free-stamp"]')
    expect(stamp).not.toBeNull()
    expect(stamp).toHaveTextContent("100% LOCAL & FREE")
    expect(stamp).toHaveTextContent("IN BROWSER · ZERO UPLOAD")

    const sublineWords = (container.querySelector("header.hero p:nth-of-type(2)")?.textContent ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    expect(sublineWords.length).toBeLessThanOrEqual(20)
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("active-output-path")).toHaveTextContent("AGENTS.md")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — my-nextjs-app")

    const tablists = screen.getAllByRole("tablist")
    expect(tablists).toHaveLength(3)
    for (const tablist of tablists) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    const advancedDetails = container.querySelector("details")
    expect(advancedDetails).not.toBeNull()
    expect(advancedDetails?.hasAttribute("open")).toBe(false)
    const advancedSummary = advancedDetails?.querySelector('summary[data-slot="tool-summary"]')
    expect(advancedSummary?.querySelector(".flex-col")).not.toBeNull()
    expect(advancedSummary?.querySelector(".truncate")).toBeNull()
    expect(advancedSummary?.querySelector(".wrap-break-word")).not.toBeNull()

    const comparisonRows = container.querySelectorAll("table tbody tr")
    expect(comparisonRows.length).toBeGreaterThanOrEqual(4)
    for (const row of comparisonRows) {
      expect(row).toHaveClass("flex", "flex-col", "sm:table-row")
      expect(row.querySelectorAll("td > span.sm\\:hidden")).toHaveLength(2)
    }

    // Alook local privacy filter uses accurate hard-block wording (zero local-filter scrub regression)
    const pageText = container.textContent ?? ""
    expect(pageText).toContain("block messages containing passwords, API keys, or emails before they leave your computer")
    expect(pageText).not.toMatch(/local (?:privacy|PII) filters?\s+scrub/i)

    // Switch between multi-tool output tabs
    fireEvent.click(screen.getByRole("tab", { name: "Cursor" }))
    expect(screen.getByTestId("active-output-path")).toHaveTextContent(".cursor/rules/project.mdc")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("alwaysApply: true")

    fireEvent.click(screen.getByRole("tab", { name: "CLI" }))
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("mkdir -p .cursor/rules .github")

    for (const faq of AGENTS_MD_GENERATOR_FAQS) {
      expect(screen.getByText(faq.question)).toBeInTheDocument()
    }

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((node) => node["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3)
  })

  it("keeps top switcher clean, applies templates from the config dropdown, and resets cleanly", async () => {
    render(<AgentsMdGeneratorPage />)

    // Floating starter preset buttons are no longer in the top mode switcher row
    expect(screen.queryByRole("button", { name: "Next.js + Claude & Codex" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Python API Solo" })).toBeNull()

    fireEvent.click(screen.getByTestId("generator-templates-trigger"))
    const rustItem = await screen.findByRole("menuitem", { name: /Rust Workspace \/ CLI/i })
    expect(screen.getAllByRole("menuitem")).toHaveLength(8)
    fireEvent.click(rustItem)

    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — sync-engine")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("cargo test --workspace")

    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — my-nextjs-app")
  })

  it("switches to Audit Existing tab and loads samples from the expandable dropdown", async () => {
    render(<AgentsMdGeneratorPage />)
    expect(screen.queryByLabelText("Public GitHub repo")).toBeNull()
    expect(screen.getByTestId("generator-templates-trigger")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("tab", { name: "Audit Existing" }))
    expect(screen.queryByRole("button", { name: "Try risky sample" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Try clean sample" })).toBeNull()
    expect(Number(screen.getByTestId("audit-score").textContent)).toBeLessThan(50)
    expect(screen.getByTestId("audit-diagnostics").textContent).toContain("Secret & PII leak check")

    fireEvent.click(screen.getByTestId("audit-examples-trigger"))
    const bloatedItem = await screen.findByRole("menuitem", { name: /Bloated 180-line manual/i })
    expect(screen.getAllByRole("menuitem")).toHaveLength(5)
    fireEvent.click(bloatedItem)
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade C")

    fireEvent.click(screen.getByTestId("audit-examples-trigger"))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Multi-agent gold standard/i }))
    expect(screen.getByTestId("audit-score")).toHaveTextContent("100")
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade A")
  })

  it("restores config from #cfg= hash and copies/downloads cleanly", async () => {
    const hash = encodeConfigToHash({
      ...DEFAULT_GENERATOR_CONFIG,
      projectName: "shared-from-url",
      gotchas: "Never bypass typecheck",
    })
    window.history.replaceState({}, "", `/tools/agents-md-generator${hash}`)

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-agents-md")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<AgentsMdGeneratorPage />)
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("# AGENTS.md — shared-from-url")
    expect(screen.getByTestId("agents-md-preview").textContent).toContain("Never bypass typecheck")

    fireEvent.click(screen.getByRole("button", { name: /^Copy$/i }))
    await waitFor(() => expect(screen.getByRole("button", { name: /Copied/i })).toBeInTheDocument())

    vi.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Download$/i }))
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1000)
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-agents-md")
    } finally {
      vi.useRealTimers()
    }
  })

  it("hides site chrome and guide in ?embed=1 mode and displays attribution footer", () => {
    window.history.replaceState({}, "", "/tools/agents-md-generator?embed=1")
    const { container } = render(<AgentsMdGeneratorPage />)

    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook AGENTS\.md Generator/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/agents-md-generator",
    )
  })
})
