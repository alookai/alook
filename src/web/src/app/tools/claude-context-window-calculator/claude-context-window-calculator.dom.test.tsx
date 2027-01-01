import { afterEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  DEFAULT_CONTEXT_CONFIG,
  encodeContextConfigToHash,
} from "@/lib/tools/claude-context-calculator"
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

  it("supports preset reset, text inputs, summary copy/export, and 5m/none caching winners", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const createObjectURL = vi.fn(() => "blob:mock-context-md")
    const revokeObjectURL = vi.fn()
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})

    const { unmount } = render(<ClaudeContextWindowCalculatorPage />)

    // Switch preset then Reset, and edit workspace + CLAUDE.md textareas
    fireEvent.click(screen.getByRole("button", { name: "Lean Repo" }))
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    fireEvent.change(screen.getByLabelText("Prompt, code files, or PR diff"), {
      target: { value: "export const demo = 1\n" },
    })
    fireEvent.change(screen.getByLabelText("CLAUDE.md / AGENTS.md / MEMORY.md"), {
      target: { value: "# Rules\nAlways test.\n" },
    })

    // Copy summary & Export .md
    fireEvent.click(screen.getByTestId("context-copy-btn"))
    await waitFor(() => expect(screen.getByTestId("context-copy-btn")).toHaveTextContent("Copied"))
    fireEvent.click(screen.getByRole("button", { name: /Export \.md/i }))
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(clickSpy).toHaveBeenCalledTimes(1)
    unmount()

    // 5-min TTL winner via #cfg= hash (many turns, zero >5m pauses)
    const hash5m = encodeContextConfigToHash({ ...DEFAULT_CONTEXT_CONFIG, cacheTurns: 10, longPauses: 0 })
    window.history.replaceState({}, "", `/tools/claude-context-window-calculator${hash5m}`)
    const view5m = render(<ClaudeContextWindowCalculatorPage />)
    fireEvent.click(screen.getByRole("tab", { name: "Caching" }))
    expect(screen.getByTestId("cache-winner-badge")).toHaveTextContent("Best fit: 5-min TTL")
    view5m.unmount()

    // No cache winner via #cfg= hash (single turn)
    const hashNone = encodeContextConfigToHash({ ...DEFAULT_CONTEXT_CONFIG, cacheTurns: 1, longPauses: 0 })
    window.history.replaceState({}, "", `/tools/claude-context-window-calculator${hashNone}`)
    render(<ClaudeContextWindowCalculatorPage />)
    fireEvent.click(screen.getByRole("tab", { name: "Caching" }))
    expect(screen.getByTestId("cache-winner-badge")).toHaveTextContent("Best fit: No cache")
  })

  it("localizes context waterfall segment labels and tooltips under zh-CN without English leakage", () => {
    setLocale("zh-CN", { reload: false })
    try {
      const { container } = render(<ClaudeContextWindowCalculatorPage />)
      const waterfallPanel = screen.getByTestId("context-waterfall-summary").parentElement!
      const legendText = waterfallPanel.textContent ?? ""
      const expectedLabels = [
        m.tools_context_seg_label_system_baseline(),
        m.tools_context_seg_label_instructions(),
        m.tools_context_seg_label_mcp_schemas(),
        m.tools_context_seg_label_pasted_content(),
      ]
      for (const expected of expectedLabels) {
        expect(legendText).toContain(expected)
      }
      const progressBar = waterfallPanel.querySelector('[role="progressbar"]')
      const titles = [...(progressBar?.querySelectorAll("[title]") ?? [])].map(
        (el) => el.getAttribute("title") ?? "",
      )
      expect(titles).toHaveLength(4)
      for (const expected of expectedLabels) {
        expect(titles.some((title) => title.includes(expected))).toBe(true)
      }
      for (const leaked of [
        "System baseline",
        "CLAUDE.md & skills",
        "MCP tool schemas",
        "Pasted prompt & code",
      ]) {
        expect(legendText).not.toContain(leaked)
        expect(titles.some((title) => title.includes(leaked))).toBe(false)
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
