import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { CODEX_FAQS } from "@/lib/tools/codex-config-guide"
import CodexConfigGeneratorPage, { metadata } from "./page"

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

describe("CodexConfigGeneratorPage", () => {
  it("exports exact TDH metadata and clean self-URL canonical", () => {
    expect(metadata.title).toEqual({ absolute: "Codex CLI config.toml Generator & Validator — Alook" })
    expect(String(metadata.description).length).toBe(157)
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/codex-config-generator")
  })

  it("renders stamp, single-row tablists, guided steps, Project Repo stripping, Validate & Auto-Fix, Precedence & -c, 6 FAQs, and 3 JSON-LD schemas", () => {
    const { container } = render(<CodexConfigGeneratorPage />)

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Codex CLI config.toml generator & validator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    const fullText = container.textContent ?? ""
    expect(fullText).toContain("OpenAI Codex CLI")
    expect(fullText).toContain("sandbox_mode")
    expect(fullText).not.toMatch(/Tier\s*[012]|Paul Graham|decision cards|Alook Pages|~\$/i)

    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }

    const advancedDetails = container.querySelector("details")
    expect(advancedDetails).not.toBeNull()
    expect(advancedDetails?.hasAttribute("open")).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: /OpenRouter \/ Gateway/i }))
    expect(screen.getByTestId("codex-output-preview").textContent).toContain("[model_providers.openrouter]")
    expect(screen.getByTestId("codex-output-preview").textContent).toContain('wire_api = "responses"')

    fireEvent.click(screen.getByRole("tab", { name: "Project Repo" }))
    expect(screen.getByTestId("codex-output-path")).toHaveTextContent(".codex/config.toml")
    expect(screen.getByTestId("codex-project-guard-note")).toHaveTextContent("Auto-stripped: model_provider, [model_providers.*]")
    expect(screen.getByTestId("codex-output-preview").textContent).not.toContain("model_provider")

    fireEvent.click(screen.getByRole("tab", { name: "Validate & Fix" }))
    expect(screen.getByTestId("audit-diagnostics").querySelectorAll("li").length).toBeGreaterThanOrEqual(6)
    fireEvent.click(screen.getByTestId("codex-autofix-btn"))
    expect(screen.getByTestId("codex-split-profile-card")).toHaveTextContent("$CODEX_HOME/review.config.toml")

    fireEvent.click(screen.getByRole("tab", { name: "Precedence & -c" }))
    expect(screen.getByTestId("codex-precedence-list").querySelectorAll("li")).toHaveLength(7)
    fireEvent.change(screen.getByLabelText(/Optional --profile/i), { target: { value: "ci-check" } })
    expect(screen.getByTestId("codex-cli-preview").textContent).toContain("--profile ci-check")
    expect(screen.getByTestId("codex-cli-preview").textContent).toContain("-c sandbox_mode=")

    for (const faq of CODEX_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()
    const exploreRow = screen.getByText(/Explore more tools/i).parentElement
    expect(exploreRow?.textContent).not.toContain("·")

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    const faqEntities = (parsed["@graph"][2] as { mainEntity: Array<{ name: string }> }).mainEntity
    expect(faqEntities.map((q) => q.name)).toEqual(CODEX_FAQS.map((f) => f.question))
  })

  it("hides site chrome and CTA in ?embed=1 mode while showing attribution link", () => {
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const { container } = render(<CodexConfigGeneratorPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
    expect(screen.queryByText(/Connect Codex on Alook/i)).toBeNull()
    expect(screen.getByRole("link", { name: /Powered by Alook Codex Config Generator/i })).toHaveAttribute(
      "href",
      "https://alook.ai/tools/codex-config-generator",
    )
  })
})
