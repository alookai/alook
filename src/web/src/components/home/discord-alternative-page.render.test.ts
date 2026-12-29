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
import { DISCORD_ALTERNATIVE_PILLAR } from "./campaign-pillar-content"
import { CampaignPillarSections } from "./campaign-pillar-sections"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import { DISCORD_ALTERNATIVE_FAQS, DISCORD_ALTERNATIVE_HERO, DISCORD_ALTERNATIVE_VALUES } from "./discord-alternative-content"
import { HOME_FAQS, LANDING_HERO } from "./landing-content"

const HOME_FAQ_QUESTIONS = new Set(HOME_FAQS.map((item) => item.question))

describe("DiscordAlternativePage render", () => {
  it.each([false, true])("reuses LandingPage layout with Discord-alternative pillar content (loggedIn=%s)", (isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    withRenderedLandingDocument(
      createElement(DiscordAlternativePage, {
        releasePreview: LANDING_RELEASE_PREVIEW,
        pillarSlot: createElement(CampaignPillarSections, { pillar: DISCORD_ALTERNATIVE_PILLAR }),
      }),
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
        expect(doc.querySelector("#testimonials")).toBeNull()
        expect(doc.querySelector("#product")).toBeNull()

        const valueEl = doc.querySelector("#value")
        const releaseEl = doc.querySelector('[data-testid="landing-release-section"]')
        const pillarEl = doc.querySelector('[data-testid="campaign-pillar-sections"]')
        expect(valueEl).not.toBeNull()
        expect(releaseEl).not.toBeNull()
        expect(pillarEl).not.toBeNull()
        expect(valueEl!.compareDocumentPosition(releaseEl!) & 4).toBe(4)
        expect(releaseEl!.compareDocumentPosition(pillarEl!) & 4).toBe(4)

        expect(pillarEl!.querySelector("#pillar-opener-heading")?.textContent).toBe(
          DISCORD_ALTERNATIVE_PILLAR.opener.heading,
        )
        expect(pillarEl!.querySelector("table")).not.toBeNull()
        expect(pillarEl!.textContent).toContain(DISCORD_ALTERNATIVE_PILLAR.opener.directAnswer)
        expect(pillarEl!.textContent).toContain(DISCORD_ALTERNATIVE_PILLAR.comparison.boundaryNote)
        for (const guide of DISCORD_ALTERNATIVE_PILLAR.relatedGuides.items) {
          expect(pillarEl!.querySelector(`a[href="${guide.href}"]`)).not.toBeNull()
        }

        const valueTitles = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2')).map(h => h.textContent)
        expect(valueTitles).toEqual(DISCORD_ALTERNATIVE_VALUES.map(v => v.title))

        const faqScript = doc.querySelector('#faq script[type="application/ld+json"]')
        expect(faqScript).not.toBeNull()
        const faqSchema = JSON.parse(faqScript!.textContent ?? "{}")
        expect(faqSchema["@type"]).toBe("FAQPage")
        expect(faqSchema.mainEntity).toHaveLength(DISCORD_ALTERNATIVE_FAQS.length)
        expect(faqSchema.mainEntity[0].name).toBe(DISCORD_ALTERNATIVE_FAQS[0].question)
        for (const item of DISCORD_ALTERNATIVE_FAQS) {
          expect(HOME_FAQ_QUESTIONS.has(item.question)).toBe(false)
        }

        const closing = doc.querySelector('[data-testid="landing-closing"]')
        expect(closing?.querySelector("h2")?.textContent).toContain("Keep the channels.")

        for (const heading of doc.querySelectorAll("h1, h2, h3")) {
          const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim()
          expect(text.endsWith("."), `Heading should not end with period: ${text}`).toBe(false)
        }

        const bodyClone = doc.body.cloneNode(true) as HTMLElement
        bodyClone.querySelector('[data-testid="landing-release-section"]')?.remove()
        const bodyText = bodyClone.textContent ?? ""
        expect(bodyText).not.toContain("—")
        expect(bodyText).not.toMatch(/AI agents are optional/i)
        expect(bodyText).not.toMatch(/use Alook just for people/i)
        expect(bodyText).not.toMatch(/\bscrub\b/i)
        expect(bodyText).not.toMatch(/folder sandbox/i)
        expect(bodyText).not.toMatch(/approval cards/i)
        expect(bodyText).toMatch(/hard-block/i)
        expect(doc.querySelector(".uppercase")).toBeNull()
      },
    )
  })
})
