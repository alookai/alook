import { afterEach, describe, expect, it } from "vitest"
import {
  expectClosedAdvancedDetails,
  expectEmbedModeHiddenChrome,
  expectSingleRowTablists,
  expectToolJsonLd,
  resetToolDomTestState,
} from "@/test/tool-dom-test-helpers"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { SIMULATOR_SAMPLES } from "@/lib/tools/claude-guardrails-builder"
import { GUARDRAILS_FAQS } from "@/lib/tools/claude-guardrails-guide"
import ClaudeCodeGuardrailsBuilderPage, { metadata } from "./page"

afterEach(resetToolDomTestState)

describe("ClaudeCodeGuardrailsBuilderPage", () => {
  it("exports exact TDH metadata and clean self-URL canonical", () => {
    expect(metadata.title).toEqual({ absolute: "Claude Code Hooks & Permissions Builder (JSON) — Alook" })
    expect(String(metadata.description).length).toBe(156)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/claude-code-guardrails-builder")
  })

  it("renders stamp, simulator, hooks validator, subagent templates, 6 FAQs, 3 JSON-LD schemas, and zero banned copy", async () => {
    const { container } = render(<ClaudeCodeGuardrailsBuilderPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Claude Code guardrails & hooks builder")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    const fullText = container.textContent ?? ""
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|Alook Pages|human approval cards|~\$/i)
    expectSingleRowTablists()
    expectClosedAdvancedDetails(container)

    const simBox = screen.getByTestId("command-simulator-box")
    for (const cmd of SIMULATOR_SAMPLES) {
      const sampleBtn = screen.getByRole("button", { name: cmd })
      expect(sampleBtn).toHaveClass("inline-flex", "min-h-6", "items-center", "px-1.5", "py-0.5")
      expect(sampleBtn.parentElement).toHaveClass("gap-y-1.5")
    }
    for (const removeBtn of simBox.closest("section")?.querySelectorAll('button[aria-label^="Remove "]') ?? []) {
      expect(removeBtn).toHaveClass("size-6")
      expect(removeBtn).not.toHaveClass("size-5")
    }

    const simInput = screen.getByLabelText(/Live command simulator/i)
    for (const [cmd, expected] of [
      ["rm -rf ./dist", "Blocked"],
      ["git push --force origin main", "Blocked"],
      ["cat .env.production", "Blocked"],
      ["npm test", "Allowed"],
    ] as const) {
      fireEvent.change(simInput, { target: { value: cmd } })
      expect(screen.getByTestId("sim-decision-badge")).toHaveTextContent(expected)
    }

    expect(screen.getByTestId("guardrails-presets-trigger").querySelectorAll("button")).toHaveLength(4)
    fireEvent.click(screen.getByRole("button", { name: "Read-Only Review" }))
    expect(screen.getByRole("button", { name: "Read-Only Review" })).toHaveAttribute("aria-pressed", "true")

    fireEvent.click(screen.getByRole("tab", { name: "Hooks" }))
    expect(() => JSON.parse(screen.getByTestId("guardrails-output-preview").textContent ?? "")).not.toThrow()
    fireEvent.click(screen.getByRole("tab", { name: "Paste & validate JSON" }))
    expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li").length).toBeGreaterThanOrEqual(4)

    fireEvent.click(screen.getByRole("tab", { name: "Subagents" }))
    fireEvent.click(screen.getByRole("button", { name: "security-auditor" }))
    expect(screen.getByTestId("subagent-output-path")).toHaveTextContent(".claude/agents/security-auditor.md")
    expect(screen.getByTestId("subagent-output-preview").textContent).toContain("name: security-auditor")

    for (const faq of GUARDRAILS_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const exploreRow = screen.getByText(/Explore more tools/i).parentElement
    expect(exploreRow?.textContent).not.toContain("·")

    expectToolJsonLd(container, { faqQuestions: GUARDRAILS_FAQS })
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/claude-code-guardrails-builder?embed=1")
    const { container } = render(<ClaudeCodeGuardrailsBuilderPage />)
    expectEmbedModeHiddenChrome(container, {
      hiddenText: /Explore Alook/i,
      attributionName: /Powered by Alook Guardrails Builder/i,
      attributionHref: "https://alook.ai/tools/claude-code-guardrails-builder",
    })
  })

  it("supports scope switching, preset reset, rule removal, JSON validation controls, and subagent editing", async () => {
    render(<ClaudeCodeGuardrailsBuilderPage />)

    // Switch output scope tab & reset after choosing another preset
    fireEvent.click(screen.getByRole("button", { name: "Read-Only Review" }))
    fireEvent.click(screen.getByRole("tab", { name: "User global" }))
    expect(screen.getByTestId("guardrails-output-path")).toHaveTextContent("~/.claude/settings.json")
    fireEvent.click(screen.getByRole("button", { name: /Reset/i }))
    expect(screen.getByTestId("guardrails-output-path")).toHaveTextContent(".claude/settings.json")

    // Remove a deny rule inside Advanced disclosure
    const removeButtons = screen.getAllByRole("button", { name: /^Remove /i })
    const initialCount = removeButtons.length
    fireEvent.click(removeButtons[0])
    expect(screen.getAllByRole("button", { name: /^Remove /i })).toHaveLength(initialCount - 1)

    // Hooks -> Paste & validate JSON: select example, use builder JSON, edit & clear
    fireEvent.click(screen.getByRole("tab", { name: "Hooks" }))
    fireEvent.click(screen.getByRole("tab", { name: "Paste & validate JSON" }))
    fireEvent.click(screen.getByTestId("guardrails-validate-examples"))
    const items = await screen.findAllByRole("menuitem")
    fireEvent.click(items[items.length - 1])
    fireEvent.click(screen.getByRole("button", { name: "Use builder JSON" }))
    const jsonInput = screen.getByLabelText("Existing Claude Code settings.json") as HTMLTextAreaElement
    expect(jsonInput.value).toContain("permissions")
    fireEvent.change(jsonInput, { target: { value: '{"permissions": {}}' } })
    expect(jsonInput.value).toBe('{"permissions": {}}')
    fireEvent.click(screen.getByRole("button", { name: /^Clear$/i }))
    expect(jsonInput.value).toBe("")

    // Subagents: pick model and edit instructions + frontmatter fields
    fireEvent.click(screen.getByRole("tab", { name: "Subagents" }))
    fireEvent.click(screen.getByRole("button", { name: "opus" }))
    fireEvent.change(screen.getByLabelText("Role instructions (one bullet per line)"), {
      target: { value: "- Check SQL migrations" },
    })
    fireEvent.change(screen.getByLabelText("name (kebab-case)"), { target: { value: "db-reviewer" } })
    fireEvent.change(screen.getByLabelText("description"), { target: { value: "Reviews DB changes" } })
    fireEvent.change(screen.getByLabelText("tools (comma-separated allow-list)"), {
      target: { value: "Read, Grep" },
    })
    const subagentPreview = screen.getByTestId("subagent-output-preview").textContent ?? ""
    expect(subagentPreview).toContain("model: opus")
    expect(subagentPreview).toContain("name: db-reviewer")
    expect(subagentPreview).toContain("Reviews DB changes")
    expect(subagentPreview).toContain("Check SQL migrations")
  })
})
