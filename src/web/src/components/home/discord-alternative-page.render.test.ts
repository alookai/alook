import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import {
  assertStandardHeroLinks,
  assertSublineWithinWordLimit,
  withRenderedLandingDocument,
} from "@/test/landing-render-test-helpers"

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

import { DiscordAlternativePage } from "./discord-alternative-page"
import { LANDING_RELEASE_ENTRIES } from "@/lib/changelog-summary"
import { DISCORD_ALTERNATIVE_FAQS, DISCORD_ALTERNATIVE_HERO, DISCORD_ALTERNATIVE_VALUES } from "./discord-alternative-content"
import { LANDING_HERO } from "./landing-content"

describe("DiscordAlternativePage render", () => {
  it.each([false, true])("reuses LandingPage layout with Discord-alternative content (loggedIn=%s)", (isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    withRenderedLandingDocument(
      createElement(DiscordAlternativePage, { releaseEntries: LANDING_RELEASE_ENTRIES }),
      "https://alook.ai/discord-alternative",
      (doc) => {
        const hero = doc.querySelector('[data-testid="landing-hero"]')
        expect(hero).not.toBeNull()
        expect(hero!.querySelector("h1")?.textContent).toContain("Discord alternative")
        assertSublineWithinWordLimit(DISCORD_ALTERNATIVE_HERO.subline)
        for (const point of LANDING_HERO.trustPoints) {
          expect(hero!.textContent).toContain(point)
        }

        assertStandardHeroLinks(hero!, isLoggedIn)
        const trustItems = Array.from(hero!.querySelectorAll('ul[aria-label="Key highlights"] li')).map(
          (li) => li.textContent?.trim(),
        )
        expect(trustItems).toEqual([...LANDING_HERO.trustPoints, "100% Open Source↗"])

        expect(doc.querySelector("#workspace-heading")?.textContent).toContain("Feels like Discord")
        expect(doc.querySelector("#use-cases")).toBeNull()

        const valueEl = doc.querySelector("#value")
        const testimonialsEl = doc.querySelector("#testimonials")
        const releaseEl = doc.querySelector('[data-testid="landing-release-section"]')
        const productEl = doc.querySelector("#product")
        expect(valueEl).not.toBeNull()
        expect(testimonialsEl).not.toBeNull()
        expect(releaseEl).not.toBeNull()
        expect(productEl).not.toBeNull()
        expect(valueEl!.compareDocumentPosition(testimonialsEl!) & 4).toBe(4)
        expect(testimonialsEl!.compareDocumentPosition(releaseEl!) & 4).toBe(4)
        expect(releaseEl!.compareDocumentPosition(productEl!) & 4).toBe(4)

        const valueTitles = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2')).map(h => h.textContent)
        expect(valueTitles).toEqual(DISCORD_ALTERNATIVE_VALUES.map(v => v.title))

        const faqScript = doc.querySelector('#faq script[type="application/ld+json"]')
        expect(faqScript).not.toBeNull()
        const faqSchema = JSON.parse(faqScript!.textContent ?? "{}")
        expect(faqSchema["@type"]).toBe("FAQPage")
        expect(faqSchema.mainEntity).toHaveLength(DISCORD_ALTERNATIVE_FAQS.length)
        expect(faqSchema.mainEntity[0].name).toBe(DISCORD_ALTERNATIVE_FAQS[0].question)

        const closing = doc.querySelector('[data-testid="landing-closing"]')
        expect(closing?.querySelector("h2")?.textContent).toContain("Keep the channels.")

        const bodyText = doc.body.textContent ?? ""
        expect(bodyText).not.toMatch(/AI agents are optional/i)
        expect(bodyText).not.toMatch(/use Alook just for people/i)
      },
    )
  })
})
