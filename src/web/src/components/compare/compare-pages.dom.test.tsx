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
    const coworkCard = container.querySelector('a[href="/compare/alook-vs-claude-cowork"]')
    expect(coworkCard).toHaveTextContent("Desktop & Cloud Agent")
    expect(coworkCard).not.toHaveTextContent("Local & Open-Source")
    expect(getComparisonPage("alook-vs-claude-cowork")?.category).toBe("Desktop & Cloud Agent")
    const duetCard = container.querySelector('a[href="/compare/alook-vs-claude-duet"]')
    expect(duetCard).toHaveTextContent("Desktop & Cloud Agent")
    expect(getComparisonPage("alook-vs-claude-duet")?.category).toBe("Desktop & Cloud Agent")
    const dotsCard = container.querySelector('a[href="/compare/alook-vs-chatgpt-dots"]')
    expect(dotsCard).toHaveTextContent("Desktop & Cloud Agent")
    expect(getComparisonPage("alook-vs-chatgpt-dots")?.category).toBe("Desktop & Cloud Agent")
    for (const href of ["/discord-alternative", "/multiplayer-ai", "/chatgpt-group-chat", "/claude-group-chat"]) {
      expect(container.querySelector(`nav[aria-label="Related Alook solutions"] a[href="${href}"]`)).not.toBeNull()
    }
    expect(container.querySelector('img[src*="/landing/posters/server"]')).toBeNull()
    expect(container.querySelector('[data-testid="embedded-mock-shell"]')).not.toBeNull()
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
      expect(text).not.toMatch(/\bTier\s+[0-2]\b/i)
      expect(text).not.toMatch(/\b(?:strip|strips|stripped|scrub|scrubs|scrubbing)\b[^.]*\b(?:password|key|email|pii|secret|personal)/i)
      expect(text).not.toMatch(/\blocal PII (?:scrubbing|redaction)\b/i)
      expect(container.querySelector('img[src*="/landing/posters/server"]')).toBeNull()
      expect(container.querySelector('[data-testid="embedded-mock-shell"]')).not.toBeNull()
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

  it("points Buzz and Paperclip FAQ guide references to the links under the comparison table above", () => {
    for (const [slug, expectedHref] of [
      ["alook-vs-buzz", "/blog/alook-vs-buzz"],
      ["alook-vs-paperclip", "/blog/paperclip-alternatives"],
    ] as const) {
      const page = getComparisonPage(slug)!
      const { container, unmount } = render(<CompareDetailView page={page} />)
      expect(container.querySelector(`a[href="${expectedHref}"]`)).not.toBeNull()
      const faqText = page.faqs.map((faq) => faq.answer).join("\n")
      expect(faqText).toContain("linked under the comparison table above")
      expect(faqText).not.toContain("linked in the related guides above")
      const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
      expect(schema).toContain("linked under the comparison table above")
      unmount()
    }

    for (const page of COMPARE_PAGES) {
      for (const faq of page.faqs) {
        expect(faq.answer).not.toContain("linked in the related guides above")
      }
    }
  })

  it("renders every comparison page with a 150-160 char metaDescription in WebPage JSON-LD and substantial rendered copy", () => {
    for (const page of COMPARE_PAGES) {
      expect(page.metaDescription, `${page.slug} missing metaDescription`).toBeDefined()
      expect(page.metaDescription!.length, `${page.slug} metaDescription length`).toBeGreaterThanOrEqual(150)
      expect(page.metaDescription!.length, `${page.slug} metaDescription length`).toBeLessThanOrEqual(160)

      const { container, unmount } = render(<CompareDetailView page={page} />)
      const schema = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
      expect(schema).toContain(page.metaDescription!)

      const visibleClone = container.cloneNode(true) as HTMLElement
      for (const script of visibleClone.querySelectorAll("script, style")) script.remove()
      const wordCount = (visibleClone.textContent ?? "").trim().split(/\s+/).filter(Boolean).length
      const minWords =
        page.slug === "alook-vs-paperclip"
        || page.slug === "alook-vs-openclaw"
        || page.slug === "alook-vs-hermes-agent"
        || page.slug === "alook-vs-opencode"
        || page.slug === "alook-vs-claude-cowork"
        || page.slug === "alook-vs-claude-duet"
        || page.slug === "alook-vs-chatgpt-dots"
          ? 1300
          : 1200
      expect(wordCount, `${page.slug} rendered word count`).toBeGreaterThanOrEqual(minWords)
      unmount()
    }

    const metaMuse = getComparisonPage("alook-vs-meta-muse")!
    const { container, unmount: unmountMetaMuse } = render(<CompareDetailView page={metaMuse} />)
    expect(container.querySelector('a[href="/blog/meta-muse-alternatives"]')).not.toBeNull()
    unmountMetaMuse()

    const hermes = getComparisonPage("alook-vs-hermes-agent")!
    const { container: hermesContainer } = render(<CompareDetailView page={hermes} />)
    expect(hermesContainer.querySelector('a[href="/blog/hermes-agent-alternatives"]')).not.toBeNull()
  })

  it("links comparison pages to their blog alternatives guides in the sources bar", () => {
    for (const [slug, expectedHref] of [
      ["alook-vs-grok-bot", "/blog/grok-bot-alternatives"],
      ["alook-vs-openclaw", "/blog/openclaw-alternatives"],
      ["alook-vs-opencode", "/blog/opencode-alternatives"],
      ["alook-vs-claude-cowork", "/blog/claude-cowork-alternatives"],
      ["alook-vs-claude-duet", "/blog/claude-duet-alternatives"],
      ["alook-vs-chatgpt-dots", "/blog/chatgpt-dots-alternatives"],
    ] as const) {
      const page = getComparisonPage(slug)!
      const { container, unmount } = render(<CompareDetailView page={page} />)
      expect(container.querySelector(`a[href="${expectedHref}"]`)).not.toBeNull()
      unmount()
    }
  })
})
