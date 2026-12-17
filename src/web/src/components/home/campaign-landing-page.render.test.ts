import { JSDOM } from "jsdom"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

const sessionState = vi.hoisted(() => ({ isLoggedIn: false }))
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: sessionState.isLoggedIn ? { user: { id: "u1" } } : null }),
}))
vi.mock("./landing-page.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))
vi.mock("./marketing-nav", () => ({ MarketingNav: () => null }))
vi.mock("./landing-reach-motion", () => ({ LandingReachMotion: () => null }))
vi.mock("./landing-shell-motion", async () => {
  const { createElement } = await import("react")
  return {
    LandingShellMotion: () => createElement("div", { "data-testid": "landing-identity-motion" }),
  }
})
vi.mock("./landing-sky", () => ({ PaperFlurry: () => null }))
vi.mock("@/components/brand/typewriter-visual", () => ({ TypewriterVisual: () => null }))
vi.mock("@/components/theme/theme-toggle", () => ({ ThemeToggle: () => null }))
vi.mock("@/components/brand/animated-alook-logo", () => ({ AnimatedAlookLogo: () => null }))

import { CampaignLandingPage } from "./campaign-landing-page"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"

const VARIANTS: readonly CampaignLandingVariant[] = [
  "multiplayer-ai",
  "chatgpt-group-chat",
  "claude-group-chat",
]

describe("CampaignLandingPage render", () => {
  it.each(
    VARIANTS.flatMap(variant => [
      [variant, false] as const,
      [variant, true] as const,
    ]),
  )("renders %s via shared LandingPageShell (loggedIn=%s)", (variant, isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    const content = CAMPAIGN_LANDING_PAGES[variant]
    const dom = new JSDOM(
      renderToStaticMarkup(createElement(CampaignLandingPage, { variant })),
      { url: `https://alook.ai${content.path}` },
    )
    try {
      const doc = dom.window.document
      const hero = doc.querySelector('[data-testid="landing-hero"]')
      expect(hero).not.toBeNull()

      const h1Text = (hero!.querySelector("h1")?.textContent ?? "").replace(/\s+/g, " ").trim()
      expect(h1Text).toBe(
        `${content.hero.headlineAccent} ${content.hero.headlineMiddle} ${content.hero.headlineTail}`,
      )

      const sublineWords = content.hero.subline
        .replace(/—/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      expect(sublineWords.length).toBeLessThanOrEqual(20)

      const heroLinks = Array.from(hero!.querySelectorAll("a"))
      expect(heroLinks.some(link => link.getAttribute("href") === (isLoggedIn ? "/c/me" : "/sign-in"))).toBe(true)
      expect(heroLinks.some(link => link.getAttribute("href") === "#workspace" && link.textContent?.includes("See how it works"))).toBe(true)
      expect(heroLinks.some((link) => {
        const href = link.getAttribute("href")
        if (!href) return false
        try {
          const host = new URL(href, "https://alook.ai").hostname
          return host === "github.com" || host.endsWith(".github.com")
        } catch {
          return false
        }
      })).toBe(false)

      const trustItems = Array.from(hero!.querySelectorAll('ul[aria-label="Key highlights"] li')).map(li => li.textContent?.trim())
      expect(trustItems).toEqual([...content.hero.trustPoints])

      const workspaceHeading = doc.querySelector("#workspace-heading")?.textContent ?? ""
      expect(workspaceHeading).toContain(content.demoHeading.lead)
      expect(workspaceHeading).toContain(content.demoHeading.accent)
      expect(doc.querySelector("#use-cases")).toBeNull()

      const valueHeadings = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2'))
      expect(valueHeadings.map(h => h.textContent)).toEqual(content.values.map(v => v.title))
      for (const heading of valueHeadings) {
        const accent = heading.querySelector('[data-slot="hand-accent"]')
        expect(accent).not.toBeNull()
        const trailingText = accent?.nextSibling?.textContent?.trim() ?? ""
        expect(trailingText).toBe("")
      }

      const testimonialHandles = Array.from(
        doc.querySelectorAll("#testimonials li:not([data-loop-copy]) a"),
      ).map(link => link.getAttribute("href")?.match(/x\.com\/([^/]+)\//)?.[1] ?? "")
      expect(testimonialHandles.slice(0, 5)).toEqual([...content.priorityTestimonialHandles])

      const closing = doc.querySelector('[data-testid="landing-closing"]')
      expect(closing?.querySelector("h2")?.textContent).toContain(content.closing.headingLead)
      expect(closing?.querySelector("h2")?.textContent).toContain(content.closing.headingAccent)
      expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.getAttribute("href")).toBe(isLoggedIn ? "/c/me" : "/sign-in")
      expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.textContent).toContain(
        isLoggedIn ? content.hero.loggedInCta : content.hero.loggedOutCta,
      )

      const bodyText = doc.body.textContent ?? ""
      expect(bodyText).not.toMatch(/folder sandbox/i)
      expect(bodyText).not.toMatch(/\b3 bots\b/i)
      expect(bodyText).toContain("You control who joins each room, and privacy filters hide personal details")
      expect(bodyText).not.toMatch(/approval cards/i)
      expect(doc.querySelector(".uppercase")).toBeNull()
    } finally {
      dom.window.close()
    }
  })
})
