import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { SIMULATOR_SAMPLES } from "@/lib/tools/claude-guardrails-builder"
import { GUARDRAILS_FAQS } from "@/lib/tools/claude-guardrails-guide"
import ClaudeCodeGuardrailsBuilderPage, { metadata } from "./page"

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
    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    const advancedDetails = container.querySelector("details")
    expect(advancedDetails).not.toBeNull()
    expect(advancedDetails?.hasAttribute("open")).toBe(false)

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

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    const faqEntities = (parsed["@graph"][2] as { mainEntity: Array<{ name: string }> }).mainEntity
    expect(faqEntities.map((q) => q.name)).toEqual(GUARDRAILS_FAQS.map((f) => f.question))
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/claude-code-guardrails-builder?embed=1")
    const { container } = render(<ClaudeCodeGuardrailsBuilderPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.queryByText(/Explore Alook/i)).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook Guardrails Builder/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/claude-code-guardrails-builder",
    )
  })
})
