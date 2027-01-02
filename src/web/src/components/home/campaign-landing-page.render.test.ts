import { readFileSync } from "node:fs"
import { resolve } from "node:path"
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
  "ai-team-chat",
  "slack-alternative",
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
        assertStandardHeroLinks(hero!, isLoggedIn, {
          downloadHref: content.hero.desktopDownloadRef
            ? `/download?ref=${content.hero.desktopDownloadRef}`
            : undefined,
          webHref: content.hero.webCtaHref,
          webLabel: content.hero.webCtaLabel,
        })
        if (content.hero.desktopBenefitNote) {
          expect(hero!.querySelector('[data-testid="hero-desktop-benefit-note"]')?.textContent?.trim()).toBe(
            content.hero.desktopBenefitNote,
          )
        }
        if (content.hero.expectationNote) {
          expect(hero!.textContent).toContain(content.hero.expectationNote)
          const noteEl = Array.from(hero!.querySelectorAll("p")).find(
            (el) => el.textContent?.trim() === content.hero.expectationNote,
          )
          expect(noteEl?.className).toContain("mx-auto")
          expect(noteEl?.className).toContain("lg:mx-0")
        }
        const ctaRow = hero!.querySelector(".hero-cta-row")
        expect(ctaRow?.getAttribute("data-wrap-cta")).toBe(
          !isLoggedIn && content.hero.wrapCtaRow ? "true" : null,
        )

        const trustItems = Array.from(hero!.querySelectorAll('ul[aria-label="Key highlights"] li')).map(li => li.textContent?.trim())
        expect(trustItems).toEqual([...content.hero.trustPoints, "100% Open Source↗"])

        const workspaceHeading = doc.querySelector("#workspace-heading")?.textContent ?? ""
        expect(workspaceHeading).toContain(content.demoHeading.lead)
        expect(workspaceHeading).toContain(content.demoHeading.accent)

        // Homepage boilerplate sections must stay decoupled from root pillar pages
        expect(doc.querySelector("#use-cases")).toBeNull()
        expect(doc.querySelector("#testimonials")).toBeNull()
        expect(doc.querySelector("#product")).toBeNull()
        expect(extractTestimonialHandles(doc)).toEqual([])
        // Dynamic 30-day release heatmap stays synced across all landing pages in #value -> release -> pillar order
        const valueEl = doc.querySelector("#value")
        const releaseEl = doc.querySelector('[data-testid="landing-release-section"]')
        const pillarEl = doc.querySelector('[data-testid="campaign-pillar-sections"]')
        expect(valueEl).not.toBeNull()
        expect(releaseEl).not.toBeNull()
        expect(pillarEl).not.toBeNull()
        expect(valueEl!.compareDocumentPosition(releaseEl!) & 4).toBe(4)
        expect(releaseEl!.compareDocumentPosition(pillarEl!) & 4).toBe(4)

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
        const openerEl = pillar!.querySelector("#pillar-opener-heading")
        const setupEl = pillar!.querySelector("#pillar-setup-heading")
        const comparisonEl = pillar!.querySelector("#pillar-comparison-heading")
        const workflowsEl = pillar!.querySelector("#pillar-workflows-heading")
        expect(openerEl?.textContent).toBe(pillarData.opener.heading)
        if (pillarData.setupSteps) {
          expect(setupEl).not.toBeNull()
          if (pillarData.setupStepsFirst) {
            expect(openerEl!.compareDocumentPosition(setupEl!) & 4).toBe(4)
            expect(setupEl!.compareDocumentPosition(comparisonEl!) & 4).toBe(4)
          } else {
            expect(workflowsEl!.compareDocumentPosition(setupEl!) & 4).toBe(4)
          }
        }
        expect(pillar!.querySelector("table")).not.toBeNull()
        expect(pillar!.textContent).toContain(pillarData.opener.directAnswer)
        expect(pillar!.textContent).toContain(pillarData.comparison.boundaryNote)
        for (const guide of pillarData.relatedGuides.items) {
          expect(pillar!.querySelector(`a[href="${guide.href}"]`)).not.toBeNull()
        }
        if (variant === "chatgpt-group-chat") {
          expect(pillar!.querySelector('a[href="/ai-team-chat"]')).not.toBeNull()
          expect(pillar!.querySelector('a[href*="/tools/"]')).toBeNull()
        }

        // Route-level WebPage + BreadcrumbList JSON-LD
        const routeScripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]')).map(
          (el) => JSON.parse(el.textContent ?? "{}") as Record<string, unknown>,
        )
        const graphDoc = routeScripts.find((item) => Array.isArray(item["@graph"])) as
          | { "@graph": Array<Record<string, unknown>> }
          | undefined
        expect(graphDoc?.["@graph"].map((node) => node["@type"])).toEqual(["WebPage", "BreadcrumbList"])
        expect(graphDoc?.["@graph"][0]).toMatchObject({
          "@type": "WebPage",
          dateModified: pillarData.lastModified,
          isPartOf: { "@id": "https://alook.ai/#website" },
          about: { "@id": "https://alook.ai/#software" },
        })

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
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.getAttribute("href")).toBe(
          isLoggedIn ? "/c/me" : (content.hero.webCtaHref ?? "/sign-in"),
        )
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.textContent).toContain(
          isLoggedIn ? content.hero.loggedInCta : (content.hero.webCtaLabel ?? content.hero.loggedOutCta),
        )

        // Zero trailing periods on rendered headings
        for (const heading of doc.querySelectorAll("h1, h2, h3")) {
          const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim()
          expect(text.endsWith("."), `Heading should not end with period: ${text}`).toBe(false)
        }

        // Content red-line checks (exclude dynamic changelog summaries so release notes never flake campaign copy checks)
        const campaignBodyClone = doc.body.cloneNode(true) as HTMLElement
        campaignBodyClone.querySelector('[data-testid="landing-release-section"]')?.remove()
        const bodyText = campaignBodyClone.textContent ?? ""
        expect(bodyText).not.toContain("—")
        expect(bodyText).not.toMatch(/hide personal details/i)
        expect(bodyText).not.toMatch(/\bscrub\b/i)
        expect(bodyText).not.toMatch(/folder sandbox/i)
        expect(bodyText).not.toMatch(/approval cards/i)
        expect(bodyText).not.toMatch(/decision cards/i)
        expect(bodyText).not.toMatch(/alook pages/i)
        expect(bodyText).not.toMatch(/paul graham/i)
        expect(bodyText).not.toMatch(/no need to switch/i)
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
    expect(CAMPAIGN_LANDING_PAGES["ai-team-chat"].meta.title.length).toBeLessThanOrEqual(60)
    expect(CAMPAIGN_LANDING_PAGES["slack-alternative"].meta.title.length).toBeLessThanOrEqual(60)
    for (const variant of VARIANTS) {
      const descLen = CAMPAIGN_LANDING_PAGES[variant].meta.description.length
      expect(descLen).toBeGreaterThanOrEqual(145)
      expect(descLen).toBeLessThanOrEqual(160)
    }
  })

  it("enforces WCAG AA >= 4.5:1 light-mode contrast via --landing-accent-dim on pillar small text", () => {
    const parseHex = (hex: string): [number, number, number] => {
      const n = Number.parseInt(hex.replace("#", ""), 16)
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    }
    const luminance = (hex: string) => {
      const [r, g, b] = parseHex(hex).map((c) => {
        const s = c / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const contrast = (fg: string, bg: string) => {
      const l1 = luminance(fg)
      const l2 = luminance(bg)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    const css = readFileSync(resolve(__dirname, "../brand/technostalgia.css"), "utf8")
    const lightBlock = css.match(/\.alook-tn\s+\.landing\[class\]\s*\{([\s\S]*?)\}/)?.[1] ?? ""
    const accentDimHex = lightBlock.match(/--landing-accent-dim:\s*(#[0-9a-fA-F]{6})/)?.[1]
    expect(accentDimHex).toBeDefined()
    expect(contrast(accentDimHex!, "#ffffff")).toBeGreaterThanOrEqual(4.5)
    expect(contrast(accentDimHex!, "#fffdf8")).toBeGreaterThanOrEqual(4.5)

    for (const variant of VARIANTS) {
      const content = CAMPAIGN_LANDING_PAGES[variant]
      withRenderedLandingDocument(
        createElement(CampaignPillarRoute, { variant }),
        `https://alook.ai${content.path}`,
        (doc) => {
          const guideCards = Array.from(doc.querySelectorAll('section[aria-labelledby="pillar-related-heading"] a'))
          expect(guideCards.length).toBeGreaterThan(0)
          for (const card of guideCards) {
            const titleClasses = (card.querySelector("h3")?.getAttribute("class") ?? "").split(/\s+/)
            expect(titleClasses).toContain("group-hover:text-(--landing-accent-dim)")
            expect(titleClasses).toContain("dark:group-hover:text-(--landing-accent)")
            expect(titleClasses).not.toContain("group-hover:text-(--landing-accent)")

            const cta = Array.from(card.querySelectorAll("span")).find((el) => el.textContent?.trim() === "Read guide")
            const ctaClasses = (cta?.getAttribute("class") ?? "").split(/\s+/)
            expect(ctaClasses).toContain("text-(--landing-accent-dim)")
            expect(ctaClasses).toContain("dark:text-(--landing-accent)")
            expect(ctaClasses).not.toContain("text-(--landing-accent)")
          }

          const stepLabels = Array.from(doc.querySelectorAll('section[aria-labelledby="pillar-setup-heading"] span.font-mono'))
          expect(stepLabels.length).toBeGreaterThan(0)
          for (const label of stepLabels) {
            const classes = (label.getAttribute("class") ?? "").split(/\s+/)
            expect(classes).toContain("text-(--landing-accent-dim)")
            expect(classes).toContain("dark:text-(--landing-accent)")
            expect(classes).not.toContain("text-(--landing-accent)")
          }
        },
      )
    }
  })
})
