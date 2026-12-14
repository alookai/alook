import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"
import { render, screen, within } from "@/test/react-dom-harness"
import { COMPARE_PAGES, getComparisonPage } from "@/lib/compare"
import { CompareDetailView } from "./compare-detail-view"
import { CompareHubView } from "./compare-hub-view"

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}))
vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: vi.fn(),
  trackGithubOutboundClicked: vi.fn(),
}))

describe("Compare marketing pages", () => {
  it("renders every comparison entry on /compare with JSON-LD", () => {
    const { container } = render(<CompareHubView />)
    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent(/Alook vs other agent workspaces/i)
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("Alook")
    expect(container.textContent).not.toMatch(/no credit card needed/i)
    const hubSublineWords = (container.querySelector("section p:nth-of-type(2)")?.textContent ?? "").trim().split(/\s+/).filter(Boolean)
    expect(hubSublineWords.length).toBeLessThanOrEqual(20)
    for (const item of COMPARE_PAGES) {
      const link = container.querySelector(`a[href="/compare/${item.slug}"]`)
      expect(link).not.toBeNull()
      expect(link).toHaveClass("stagger-enter")
    }
    for (const href of ["/discord-alternative", "/multiplayer-ai", "/chatgpt-group-chat", "/claude-group-chat"]) {
      expect(container.querySelector(`nav[aria-label="Related Alook solutions"] a[href="${href}"]`)).not.toBeNull()
    }
    const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schema).toContain('"CollectionPage"')
    expect(schema).toContain('"ItemList"')
    expect(schema).toContain('"BreadcrumbList"')
  })

  it("renders honest two-sided verdict, comparison table, runtime links, and FAQ on /compare/[slug]", () => {
    const page = getComparisonPage("alook-vs-myclaw")!
    const { container } = render(<CompareDetailView page={page} />)

    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading).toHaveTextContent("Alook vs MyClaw")
    expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("Alook")
    expect(screen.getByText("Choose Alook when")).toBeVisible()
    expect(screen.getByText("Choose MyClaw when")).toBeVisible()

    const table = screen.getByRole("table")
    expect(within(table).getAllByRole("row")).toHaveLength(page.rows.length + 1)
    const bodyRows = within(table).getAllByRole("row").slice(1)
    for (const row of bodyRows) {
      const cells = within(row).getAllByRole("cell")
      expect(cells[1]).toHaveAttribute("data-label", "Alook")
      expect(cells[2]).toHaveAttribute("data-label", page.competitorName)
    }

    for (const slug of page.featuredAgentSlugs) {
      expect(container.querySelector(`a[href="/agents/${slug}"]`)).not.toBeNull()
    }

    const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schema).toContain('"WebPage"')
    expect(schema).toContain('"FAQPage"')
    expect(schema).toContain('"BreadcrumbList"')
  })

  it("renders zero raw Markdown backticks and keeps plain-English copy on core comparison pages", () => {
    const plainEnglishSlugs = new Set(["alook-vs-myclaw", "alook-vs-openclaw", "alook-vs-grok-bot", "alook-vs-buzz"])
    for (const page of COMPARE_PAGES) {
      const { container, unmount } = render(<CompareDetailView page={page} />)
      const text = container.textContent ?? ""
      expect(text).not.toContain("`")
      expect(container.querySelector('h1 [data-slot="hand-accent"]')?.textContent).toBe("Alook")
      expect(page.heroDescription.trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(20)
      if (plainEnglishSlugs.has(page.slug)) {
        expect(page.verdictHeading.toLowerCase()).not.toContain("runtime")
        for (const row of page.rows) {
          expect(row.factor.toLowerCase()).not.toContain("runtime")
          expect(row.alook.toLowerCase()).not.toContain("daemon")
        }
      }
      unmount()
    }
  })
})
