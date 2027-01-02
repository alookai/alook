import type { ComponentProps } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@/test/react-dom-harness"
import { getAllSolutionCards } from "@/lib/solutions"
import { dispatchSolutionsClick } from "./solutions-click-tracker"
import { SolutionsHubView } from "./solutions-hub-view"

const analyticsMocks = vi.hoisted(() => ({
  trackSolutionCardClicked: vi.fn(),
  trackLandingCtaClicked: vi.fn(),
  trackGithubOutboundClicked: vi.fn(),
}))

vi.mock("next/link", () => ({
  default: ({ href, children, prefetch: _prefetch, ...props }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-next-link="true" href={typeof href === "string" ? href : String(href)} {...props}>{children}</a>
  ),
}))
vi.mock("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}))
vi.mock("@/lib/analytics", () => analyticsMocks)

describe("SolutionsHubView", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("renders all 6 solution cards, compact explore strip, closing CTA, and JSON-LD without dividers or screenshots", () => {
    const { container } = render(<SolutionsHubView />)

    const h1 = screen.getByRole("heading", { level: 1 })
    expect(h1).toHaveTextContent("Shared rooms for every workflow")
    expect(h1.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("workflow")

    const cards = getAllSolutionCards()
    expect(cards).toHaveLength(6)
    for (const item of cards) {
      const link = container.querySelector(`main a[data-solution-slug="${item.slug}"][href="${item.href}"]`)
      expect(link).not.toBeNull()
      expect(link).toHaveTextContent(item.title)
      expect(link).toHaveTextContent(item.tag)
      const summaryWords = item.summary.trim().split(/\s+/).filter(Boolean)
      expect(summaryWords.length).toBeLessThanOrEqual(14)
    }

    const exploreNav = screen.getByRole("navigation", { name: "Explore related Alook sections" })
    expect(exploreNav.querySelector('a[href="/compare"]')?.getAttribute("data-next-link")).toBe("true")
    expect(exploreNav.querySelector('a[href="/agents"]')?.getAttribute("data-next-link")).toBe("true")
    expect(exploreNav.querySelector('a[href="/usecases"]')?.getAttribute("data-next-link")).toBeNull()

    expect(container.querySelectorAll("main hr")).toHaveLength(0)
    expect(container.querySelectorAll("main img")).toHaveLength(0)

    const schemaRaw = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schemaRaw).toContain('"CollectionPage"')
    expect(schemaRaw).toContain('"ItemList"')
    expect(schemaRaw).toContain('"BreadcrumbList"')
    expect(schemaRaw).not.toContain('"FAQPage"')
    for (const item of cards) {
      expect(schemaRaw).toContain(`https://alook.ai${item.href}`)
    }
  })

  it("localizes Wave 1 solution links & JSON-LD and uses hard anchors for EN-only explore links on non-English routes", () => {
    const { container } = render(<SolutionsHubView locale="ja" />)
    const cards = getAllSolutionCards()
    for (const item of cards) {
      const link = container.querySelector(`main a[data-solution-slug="${item.slug}"][href="/ja${item.href}"]`)
      expect(link).not.toBeNull()
      expect(link?.getAttribute("data-next-link")).toBe("true")
    }
    const exploreNav = screen.getByRole("navigation", { name: "Explore related Alook sections" })
    expect(exploreNav.querySelector('a[href="/compare"]')?.getAttribute("data-next-link")).toBeNull()
    expect(exploreNav.querySelector('a[href="/agents"]')?.getAttribute("data-next-link")).toBeNull()
    expect(exploreNav.querySelector('a[href="/usecases"]')?.getAttribute("data-next-link")).toBeNull()
    expect(container.querySelector('main a[href="/ja/download"]')?.getAttribute("data-next-link")).toBe("true")

    const schemaRaw = container.querySelector('script[type="application/ld+json"]')?.textContent ?? ""
    expect(schemaRaw).toContain('"inLanguage":"ja"')
    expect(schemaRaw).toContain('"url":"https://alook.ai/ja/solutions"')
    expect(schemaRaw).toContain('"item":"https://alook.ai/ja"')
    expect(schemaRaw).toContain('"url":"https://alook.ai/ja/multiplayer-ai"')
  })

  it("tracks trusted solution card clicks and closing CTA clicks while ignoring untrusted or untracked clicks", () => {
    const { container } = render(<SolutionsHubView />)
    const cardLink = container.querySelector('main a[data-solution-slug="slack-alternative"]') as HTMLAnchorElement
    const ctaLink = container.querySelector('main a[data-solutions-cta="closing_get_started"]') as HTMLAnchorElement
    const compareLink = container.querySelector('main a[href="/compare"]') as HTMLAnchorElement

    const untrusted = new MouseEvent("click", { bubbles: true, cancelable: true })
    untrusted.preventDefault()
    cardLink.dispatchEvent(untrusted)
    expect(analyticsMocks.trackSolutionCardClicked).not.toHaveBeenCalled()
    expect(dispatchSolutionsClick(false, cardLink)).toBe(false)
    expect(dispatchSolutionsClick(true, null)).toBe(false)
    expect(dispatchSolutionsClick(true, compareLink)).toBe(false)

    expect(dispatchSolutionsClick(true, cardLink)).toBe(true)
    expect(analyticsMocks.trackSolutionCardClicked).toHaveBeenCalledWith("slack-alternative")

    expect(dispatchSolutionsClick(true, ctaLink, { button: 0 })).toBe(true)
    expect(analyticsMocks.trackLandingCtaClicked).toHaveBeenLastCalledWith(
      { cta_name: "closing_get_started" },
      "/sign-in",
    )

    for (const modifiers of [
      { metaKey: true, button: 0 },
      { ctrlKey: true, button: 0 },
      { shiftKey: true, button: 0 },
      { button: 1 },
      { defaultPrevented: true, button: 0 },
    ]) {
      expect(dispatchSolutionsClick(true, ctaLink, modifiers)).toBe(true)
      expect(analyticsMocks.trackLandingCtaClicked).toHaveBeenLastCalledWith(
        { cta_name: "closing_get_started" },
        undefined,
      )
    }
  })
})
