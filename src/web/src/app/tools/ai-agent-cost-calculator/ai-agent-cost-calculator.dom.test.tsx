import { afterEach, describe, expect, it, vi } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectResponsiveComparisonRows,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { encodeCostConfigToHash } from "@/lib/tools/ai-agent-cost-calculator"
import { COST_CALCULATOR_FAQS } from "@/lib/tools/ai-agent-cost-guide"
import AiAgentCostCalculatorPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("AiAgentCostCalculatorPage", () => {
  it("exports canonical SEO metadata within strict Title (50-60c) and Meta Description (145-160c) bounds", () => {
    const title = typeof metadata.title === "object" && metadata.title && "absolute" in metadata.title ? String(metadata.title.absolute) : String(metadata.title)
    const description = String(metadata.description)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/ai-agent-cost-calculator")
    expect(title.length).toBeGreaterThanOrEqual(50)
    expect(title.length).toBeLessThanOrEqual(60)
    expect(description.length).toBeGreaterThanOrEqual(145)
    expect(description.length).toBeLessThanOrEqual(160)
  })

  it("renders >= 1,200 SSR words, zero forbidden jargon, responsive tables/tabs, presets, live math, and JSON-LD", async () => {
    const { container } = render(<AiAgentCostCalculatorPage />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("AI agent cost calculator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    const breadcrumb = screen.getByRole("navigation", { name: "Breadcrumb" })
    expect(breadcrumb).toHaveTextContent("All tools/AI Agent Cost Calculator")
    expect(screen.getByRole("link", { name: "All tools" })).toHaveAttribute("href", "/tools")
    expect(container.querySelector(".uppercase")).toBeNull()

    const visibleText = (container.querySelector("main")?.textContent ?? "").replace(/\s+/g, " ").trim()
    const wordCount = visibleText.split(" ").filter(Boolean).length
    expect(wordCount).toBeGreaterThanOrEqual(1200)
    expect(visibleText).not.toMatch(/\bTier\s+[0-2]\b/i)
    expect(visibleText).not.toMatch(/\bdecision cards?\b/i)
    expect(visibleText).not.toMatch(/\bAlook Pages\b/i)
    expect(visibleText).not.toMatch(/\bPaul Graham\b/i)

    // 390px mobile zero-clipping contracts
    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)
    expectResponsiveComparisonRows(container, 5)

    // Default 5-dev startup preset numbers (Annual default -> toggle to Monthly)
    expect(screen.getByRole("button", { name: "5-dev startup" })).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("cloud-total-value")).toHaveTextContent("$10,140/yr")
    expect(screen.getByTestId("alook-total-value")).toHaveTextContent("$7,440/yr")
    expect(screen.getByTestId("cost-annual-savings")).toHaveTextContent("$2,700/yr")
    expect(screen.getByTestId("cost-recommended-badge")).toHaveTextContent("Alook Studio")

    // Switch to Monthly billing view -> hero headline updates live
    fireEvent.click(screen.getByRole("tab", { name: "Monthly" }))
    expect(screen.getByTestId("cost-annual-savings")).toHaveTextContent("$225/mo")
    expect(screen.getByTestId("cloud-total-value")).toHaveTextContent("$845/mo")
    expect(screen.getByTestId("alook-total-value")).toHaveTextContent("$620/mo")

    // Switch preset to 12-dev engineering squad -> auto-recommends Alook House ($40/mo)
    expect(screen.getByTestId("cost-presets-trigger").querySelectorAll("button")).toHaveLength(4)
    fireEvent.click(screen.getByRole("button", { name: "12-dev squad" }))
    expect(screen.getByTestId("cost-recommended-badge")).toHaveTextContent("Alook House")

    // Switch to Markdown Budget view and verify live report
    fireEvent.click(screen.getByRole("tab", { name: "Markdown Budget" }))
    expect(screen.getByTestId("cost-markdown-path")).toHaveTextContent("ai-agent-budget.md")
    expect(screen.getByTestId("cost-markdown-preview").textContent).toContain("Alook House")

    // Links to /pricing and /blog/human-agent-collaboration + closing Usage tracking preview CTA
    expect(container.querySelector('a[href="/pricing"]')).not.toBeNull()
    expect(container.querySelector('a[href="/blog/human-agent-collaboration"]')).not.toBeNull()
    const exploreRow = screen.getByText("Explore more tools & guides:").parentElement
    expect(exploreRow).not.toBeNull()
    expect(exploreRow).toHaveClass("flex-wrap", "items-center", "gap-x-4", "gap-y-2")
    expect(exploreRow?.textContent).not.toContain("·")
    expect(exploreRow?.querySelector('a[href="/tools"]')).not.toBeNull()
    const usageCta = screen.getByTestId("usage-tracking-cta")
    expect(usageCta).toHaveTextContent("track real agent usage automatically")
    expect(usageCta).toHaveTextContent("42.8M")
    expect(usageCta.querySelector('a[href="/download"]')).not.toBeNull()
    expect(usageCta.querySelector('a[href="/pricing"]')).not.toBeNull()

    for (const faq of COST_CALCULATOR_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()

    expectToolJsonLd(container, { breadcrumbLength: 3 })
  })

  it("hydrates shared config from URL hash and hides site chrome & bridge CTA in ?embed=1 mode", () => {
    const hash = encodeCostConfigToHash({
      teammates: 1,
      activeBots: 2,
      machines: 1,
      cliPlans: ["claude-pro"],
      directApiPerDev: 0,
      cloudSeatPrice: 20,
      cloudMarkupPct: 20,
      preferSelfHosted: false,
    })
    window.history.replaceState({}, "", `/tools/ai-agent-cost-calculator?embed=1${hash}`)
    const { container } = render(<AiAgentCostCalculatorPage />)
    expectEmbedModeHiddenChrome(container)
    expect(screen.queryByTestId("cost-share-btn")).toBeNull()
    expect(screen.queryByTestId("usage-tracking-cta")).toBeNull()
    expect(container.querySelector('a[href="/pricing"]')).toBeNull()
    expect(screen.getByTestId("cost-recommended-badge")).toHaveTextContent("Alook Free")
    expect(screen.getByRole("button", { name: "Solo" })).toHaveAttribute("aria-pressed", "true")
  })

  it("does not show a stale default preset selection when hydrated from a custom #cfg= URL hash", () => {
    const customHash = encodeCostConfigToHash({
      teammates: 7,
      activeBots: 9,
      machines: 4,
      cliPlans: ["claude-max"],
      directApiPerDev: 50,
      cloudSeatPrice: 30,
      cloudMarkupPct: 15,
      preferSelfHosted: false,
    })
    window.history.replaceState({}, "", `/tools/ai-agent-cost-calculator${customHash}`)
    render(<AiAgentCostCalculatorPage />)
    for (const btn of screen.getByTestId("cost-presets-trigger").querySelectorAll("button")) {
      expect(btn).toHaveAttribute("aria-pressed", "false")
    }
    expect(screen.getByTestId("cost-recommended-badge")).toHaveTextContent("Alook Studio")
  })

  it("supports custom zero-markup benchmark delta, copy markdown, download, and copy embed", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-cost-md")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    render(<AiAgentCostCalculatorPage />)

    // Zero cloud seat & markup triggers negative/zero savings delta heading
    fireEvent.change(screen.getByLabelText("Cloud seat fee ($/user/mo)"), { target: { value: "0" } })
    fireEvent.change(screen.getByLabelText("Cloud token markup (%)"), { target: { value: "0" } })
    expect(screen.getByTestId("cost-savings-banner")).toHaveTextContent("Comparison delta vs custom benchmark")

    // Copy Markdown & Download .md
    fireEvent.click(screen.getByTestId("cost-copy-md-btn"))
    await waitFor(() => expect(screen.getByTestId("cost-copy-md-btn")).toHaveTextContent("Copied"))
    expect(screen.getByRole("status")).toHaveTextContent("Markdown budget copied")

    fireEvent.click(screen.getByRole("button", { name: /Download \.md/i }))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)

    // Copy embed snippet
    fireEvent.click(screen.getByText(/Embed this free calculator/i))
    fireEvent.click(screen.getByRole("button", { name: /Copy embed/i }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Embed code copied"))
  })
})
