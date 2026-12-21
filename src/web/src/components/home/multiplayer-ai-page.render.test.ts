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

import { MultiplayerAiPage } from "./multiplayer-ai-page"
import {
  MULTIPLAYER_AI_HERO,
  MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES,
  MULTIPLAYER_AI_VALUES,
} from "./multiplayer-ai-content"

describe("MultiplayerAiPage render", () => {
  it.each([false, true])("reuses LandingPage layout with Multiplayer AI content (loggedIn=%s)", (isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    withRenderedLandingDocument(
      createElement(MultiplayerAiPage),
      "https://alook.ai/multiplayer-ai",
      (doc) => {
        const hero = doc.querySelector('[data-testid="landing-hero"]')
        expect(hero).not.toBeNull()
        const h1Text = hero!.querySelector("h1")?.textContent ?? ""
        expect(h1Text).toContain("Multiplayer AI")
        expect(h1Text).toContain("group chat for")
        expect(h1Text).toContain("people & agents")

        assertSublineWithinWordLimit(MULTIPLAYER_AI_HERO.subline)
        assertStandardHeroLinks(hero!, isLoggedIn)

        const trustItems = Array.from(hero!.querySelectorAll('ul[aria-label="Key highlights"] li')).map(li => li.textContent?.trim())
        expect(trustItems).toEqual([
          "Free to start",
          "Keep your own AI",
          "Invite anyone and their AI",
        ])

        expect(doc.querySelector("#workspace-heading")?.textContent).toContain("One shared room.")
        expect(doc.querySelector("#workspace-heading")?.textContent).toContain("Humans and AI together")
        expect(doc.querySelector("#use-cases")).toBeNull()

        const valueTitles = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2')).map(h => h.textContent)
        expect(valueTitles).toEqual(MULTIPLAYER_AI_VALUES.map(v => v.title))

        expect(extractTestimonialHandles(doc).slice(0, 5)).toEqual([...MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES])

        const closing = doc.querySelector('[data-testid="landing-closing"]')
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.getAttribute("href")).toBe(isLoggedIn ? "/c/me" : "/sign-in")
        expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.textContent).toContain(isLoggedIn ? "Open Alook" : "Start free")

        const bodyText = doc.body.textContent ?? ""
        expect(bodyText).not.toMatch(/folder sandbox/i)
        expect(bodyText).not.toMatch(/\b3 bots\b/i)
      },
    )
  })
})
