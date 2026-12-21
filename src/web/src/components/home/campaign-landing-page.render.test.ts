import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import {
  assertStandardHeroLinks,
  assertSublineWithinWordLimit,
  extractTestimonialHandles,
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
vi.mock("./landing-sky", () => ({ PaperFlurry: () => null }))
vi.mock("@/components/brand/typewriter-visual", () => ({ TypewriterVisual: () => null }))
vi.mock("@/components/theme/theme-toggle", () => ({ ThemeToggle: () => null }))
vi.mock("@/components/brand/animated-alook-logo", () => ({ AnimatedAlookLogo: () => null }))

import { HOME_FAQS } from "./landing-content"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { CAMPAIGN_PILLAR_CONTENT } from "./campaign-pillar-content"
import { CampaignPillarRoute } from "./campaign-pillar-route"

const VARIANTS: readonly CampaignLandingVariant[] = [
  "multiplayer-ai",
  "chatgpt-group-chat",
  "claude-group-chat",
]

const HOME_FAQ_QUESTIONS = new Set(HOME_FAQS.map((item) => item.question))

describe("CampaignPillarRoute & CampaignLandingPage render", () => {
  it.each(
    VARIANTS.flatMap(variant => [
      [variant, false] as const,
      [variant, true] as const,
    ]),
  )("renders %s via RSC pillarSlot + custom FAQs (loggedIn=%s)", (variant, isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    const content = CAMPAIGN_LANDING_PAGES[variant]
    const pillarData = CAMPAIGN_PILLAR_CONTENT[variant]
    withRenderedLandingDocument(
      createElement(CampaignPillarRoute, { variant }),
      `https://alook.ai${content.path}`,
      (doc) => {
        const hero = doc.querySelector('[data-testid="landing-hero"]')
        expect(hero).not.toBeNull()

        const h1Text = (hero!.querySelector("h1")?.textContent ?? "").replace(/\s+/g, " ").trim()
        expect(h1Text).toBe(
          `${content.hero.headlineAccent} ${content.hero.headlineMiddle} ${content.hero.headlineTail}`,
        )

        assertSublineWithinWordLimit(content.hero.subline)
        assertStandardHeroLinks(hero!, isLoggedIn)

        const trustItems = Array.from(hero!.querySelectorAll('ul[aria-label="Key highlights"] li')).map(li => li.textContent?.trim())
        expect(trustItems).toEqual([...content.hero.trustPoints])

        const workspaceHeading = doc.querySelector("#workspace-heading")?.textContent ?? ""
        expect(workspaceHeading).toContain(content.demoHeading.lead)
        expect(workspaceHeading).toContain(content.demoHeading.accent)

        // Homepage boilerplate sections must stay decoupled from root pillar pages
        expect(doc.querySelector("#use-cases")).toBeNull()
        expect(doc.querySelector("#testimonials")).toBeNull()
        expect(doc.querySelector("#product")).toBeNull()
        expect(extractTestimonialHandles(doc)).toEqual([])

        const valueHeadings = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2'))
        expect(valueHeadings.map(h => h.textContent)).toEqual(content.values.map(v => v.title))
        for (const heading of valueHeadings) {
          const accent = heading.querySelector('[data-slot="hand-accent"]')
          expect(accent).not.toBeNull()
          const trailingText = accent?.nextSibling?.textContent?.trim() ?? ""
          expect(trailingText).toBe("")
        }

        // Independent RSC pillar sections rendered below values
        const pillar = doc.querySelector('[data-testid="campaign-pillar-sections"]')
        expect(pillar).not.toBeNull()
        expect(pillar!.querySelector("#pillar-opener-heading")?.textContent).toBe(pillarData.opener.heading)
        expect(pillar!.querySelector("table")).not.toBeNull()
        expect(pillar!.textContent).toContain(pillarData.opener.directAnswer)
        expect(pillar!.textContent).toContain(pillarData.comparison.boundaryNote)
        for (const guide of pillarData.relatedGuides.items) {
          expect(pillar!.querySelector(`a[href="${guide.href}"]`)).not.toBeNull()
        }

        // Route-level WebPage + BreadcrumbList JSON-LD
        const routeScripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).map(
          (el) => JSON.parse(el.textContent ?? "{}") as Record<string, unknown>,
        )
        const graphDoc = routeScripts.find((item) => Array.isArray(item["@graph"])) as
          | { "@graph": Array<Record<string, unknown>> }
          | undefined
        expect(graphDoc?.["@graph"].map((node) => node["@type"])).toEqual(["WebPage", "BreadcrumbList"])

        // Custom FAQ 1:1 parity with FAQPage JSON-LD and 0 overlap with homepage FAQs
        const faqSection = doc.querySelector('[data-testid="landing-faq"]')
        expect(faqSection).not.toBeNull()
        const faqSummaries = Array.from(faqSection!.querySelectorAll("details > summary > span:first-child")).map(
          (el) => el.textContent?.trim() ?? "",
        )
        expect(faqSummaries).toEqual(pillarData.faq.items.map((item) => item.question))
        for (const q of faqSummaries) {
          expect(HOME_FAQ_QUESTIONS.has(q)).toBe(false)
        }

        const faqScript = faqSection!.querySelector('script[type="application/ld+json"]')
        expect(faqScript).not.toBeNull()
        const faqSchema = JSON.parse(faqScript!.textContent ?? "{}") as {
          "@type": string
          mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }>
        }
        expect(faqSchema["@type"]).toBe("FAQPage")
        expect(faqSchema.mainEntity).toEqual(
          pillarData.faq.items.map((item) => ({
            "@type": "Question",
            name: item.question,
            acceptedAnswer: { "@type": "Answer", text: item.answer },
          })),
        )

        const closing = doc.querySelector('[data-testid="landing-closing"]')
        expect(closing?.querySelector("h2")?.textContent).toContain(content.closing.headingLead)
        expect(closing?.querySelector("h2")?.textContent).toContain(content.closing.headingAccent)
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.getAttribute("href")).toBe(isLoggedIn ? "/c/me" : "/sign-in")
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.textContent).toContain(
          isLoggedIn ? content.hero.loggedInCta : content.hero.loggedOutCta,
        )

        // Zero trailing periods on rendered headings
        for (const heading of doc.querySelectorAll("h1, h2, h3")) {
          const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim()
          expect(text.endsWith("."), `Heading should not end with period: ${text}`).toBe(false)
        }

        // Content red-line checks
        const bodyText = doc.body.textContent ?? ""
        expect(bodyText).not.toContain("—")
        expect(bodyText).not.toMatch(/hide personal details/i)
        expect(bodyText).not.toMatch(/\bscrub\b/i)
        expect(bodyText).not.toMatch(/folder sandbox/i)
        expect(bodyText).not.toMatch(/approval cards/i)
        expect(bodyText).toMatch(/hard-block/i)
        expect(doc.querySelector(".uppercase")).toBeNull()
      },
    )
  })

  it("preserves TDH guardrails and /claude-group-chat locked 56-char title", () => {
    expect(CAMPAIGN_LANDING_PAGES["claude-group-chat"].meta.title).toBe(
      "Claude Group Chat for Teams, Clients & AI Agents | Alook",
    )
    expect(CAMPAIGN_LANDING_PAGES["claude-group-chat"].meta.title.length).toBe(56)
    expect(CAMPAIGN_LANDING_PAGES["multiplayer-ai"].meta.title.length).toBeLessThanOrEqual(60)
    expect(CAMPAIGN_LANDING_PAGES["chatgpt-group-chat"].meta.title.length).toBeLessThanOrEqual(60)
    for (const variant of VARIANTS) {
      const descLen = CAMPAIGN_LANDING_PAGES[variant].meta.description.length
      expect(descLen).toBeGreaterThanOrEqual(145)
      expect(descLen).toBeLessThanOrEqual(160)
    }
  })
})
