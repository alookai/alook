import { afterEach, describe, expect, it } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { CONTEXT_CALCULATOR_FAQS } from "@/lib/tools/claude-context-guide"
import ClaudeContextWindowCalculatorPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("ClaudeContextWindowCalculatorPage", () => {
  it("exports exact TDH metadata and clean self-URL canonical", () => {
    expect(metadata.title).toEqual({ absolute: "Claude Code Context Window & Token Calculator — Alook" })
    expect(String(metadata.description).length).toBe(156)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/claude-context-window-calculator")
  })

  it("renders stamp, model switcher, compaction zone, prompt caching, bloat audit + .claudeignore, 6 FAQs, and 3 JSON-LD schemas", async () => {
    const { container } = render(<ClaudeContextWindowCalculatorPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Claude Code context window & token calculator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    const fullText = container.textContent ?? ""
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|Alook Pages|~\$/i)
    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)

    const claudeTotal = screen.getByTestId("ctx-total-tokens").textContent
    expect(screen.getByTestId("context-presets-trigger").querySelectorAll("button")).toHaveLength(4)
    fireEvent.click(screen.getByRole("button", { name: "Codex 200K" }))
    expect(screen.getByTestId("ctx-total-tokens").textContent).not.toBe(claudeTotal)

    fireEvent.click(screen.getByRole("button", { name: "Compaction Risk" }))
    expect(screen.getByTestId("ctx-compaction-badge")).toHaveTextContent("Auto-compaction zone (>=80%)")

    fireEvent.click(screen.getByRole("tab", { name: "Caching" }))
    expect(screen.getByTestId("cache-winner-badge")).toHaveTextContent("Best fit: 1-hour TTL")
    expect(screen.getByTestId("cache-card-5m")).toBeInTheDocument()
    expect(screen.getByTestId("cache-card-1h")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("tab", { name: "Bloat & Ignore" }))
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade F")
    expect(screen.getByTestId("claudeignore-output-path")).toHaveTextContent(".claudeignore")
    expect(screen.getByTestId("claudeignore-output-preview").textContent).toContain("node_modules/")
    fireEvent.click(screen.getByRole("tab", { name: ".cursorignore" }))
    expect(screen.getByTestId("claudeignore-output-path")).toHaveTextContent(".cursorignore")

    for (const faq of CONTEXT_CALCULATOR_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const exploreRow = screen.getByText(/Explore more tools/i).parentElement
    expect(exploreRow?.textContent).not.toContain("·")

    expectToolJsonLd(container, { faqQuestions: CONTEXT_CALCULATOR_FAQS })
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/claude-context-window-calculator?embed=1")
    const { container } = render(<ClaudeContextWindowCalculatorPage />)
    expectEmbedModeHiddenChrome(container, {
      hiddenText: /Try Alook free/i,
      attributionName: /Powered by Alook Context Window Calculator/i,
      attributionHref: "https://alook.ai/tools/claude-context-window-calculator",
    })
  })
})
