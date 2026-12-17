import type { ComponentProps } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { SKILL_MD_FAQS } from "@/lib/tools/skill-md-guide"
import SkillMdGeneratorPage, { metadata } from "./page"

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

describe("SkillMdGeneratorPage", () => {
  it("exports canonical SEO metadata for /tools/skill-md-generator", () => {
    expect(metadata.alternates?.canonical).toBe("https://alook.ai/tools/skill-md-generator")
    expect(String(metadata.description).length).toBeLessThanOrEqual(155)
  })

  it("renders hero stamp, templates, output tabs, Validate & Lint auto-fix, 6 FAQs, and 3-level BreadcrumbList JSON-LD", async () => {
    const { container } = render(<SkillMdGeneratorPage />)

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("SKILL.md generator")
    expect(container.querySelector('[data-slot="tool-local-free-stamp"]')).toHaveTextContent("100% LOCAL & FREE")
    expect(container.querySelector(".uppercase")).toBeNull()

    expect(screen.getByTestId("skill-output-path")).toHaveTextContent(".claude/skills/code-review-gate/SKILL.md")
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("name: code-review-gate")

    for (const tablist of screen.getAllByRole("tablist")) {
      expect(tablist).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
      expect(tablist).not.toHaveClass("flex-wrap")
    }
    const advancedDetails = container.querySelector("details")
    expect(advancedDetails).not.toBeNull()
    expect(advancedDetails?.hasAttribute("open")).toBe(false)
    const comparisonRows = container.querySelectorAll("table tbody tr")
    expect(comparisonRows.length).toBeGreaterThanOrEqual(4)
    for (const row of comparisonRows) {
      expect(row).toHaveClass("flex", "flex-col", "sm:table-row")
      expect(row.querySelectorAll("td > span.sm\\:hidden")).toHaveLength(2)
    }

    expect(screen.getByTestId("skill-templates-trigger").querySelectorAll("button")).toHaveLength(6)
    fireEvent.click(screen.getByRole("button", { name: /Release & Deploy Checklist/i }))
    expect(screen.getByTestId("skill-output-path")).toHaveTextContent(".claude/skills/release-deploy-checklist/SKILL.md")

    fireEvent.click(screen.getByRole("tab", { name: "Tree" }))
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("├── references/")

    fireEvent.click(screen.getByRole("tab", { name: "Install CLI" }))
    expect(screen.getByTestId("skill-output-preview").textContent).toContain("mkdir -p .claude/skills/release-deploy-checklist")

    // Switch to Validate & Lint and test 1-click Auto-Fix
    fireEvent.click(screen.getByRole("tab", { name: "Validate & Lint" }))
    expect(screen.getByTestId("audit-grade")).toHaveTextContent("Grade F")
    fireEvent.click(screen.getByTestId("skill-autofix-btn"))
    await waitFor(() => expect(screen.queryByTestId("skill-autofix-btn")).toBeNull())

    for (const faq of SKILL_MD_FAQS) expect(screen.getByText(faq.question)).toBeInTheDocument()

    const parsed = JSON.parse(container.querySelector('script[type="application/ld+json"]')!.textContent ?? "{}") as {
      "@graph": Array<Record<string, unknown>>
    }
    expect(parsed["@graph"].map((n) => n["@type"])).toEqual(["WebApplication", "BreadcrumbList", "FAQPage"])
    expect((parsed["@graph"][1] as { itemListElement: unknown[] }).itemListElement).toHaveLength(3)
  })

  it("hides site chrome and guide in ?embed=1 mode", () => {
    window.history.replaceState({}, "", "/tools/skill-md-generator?embed=1")
    const { container } = render(<SkillMdGeneratorPage />)
    expect(container.querySelector('[data-embed-mode="true"]')).not.toBeNull()
    expect(screen.queryByTestId("mock-public-header")).toBeNull()
    expect(screen.queryByTestId("mock-landing-footer")).toBeNull()
  })
})
