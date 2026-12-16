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

import { DiscordAlternativePage } from "./discord-alternative-page"
import { DISCORD_ALTERNATIVE_FAQS, DISCORD_ALTERNATIVE_HERO, DISCORD_ALTERNATIVE_VALUES } from "./discord-alternative-content"
import { LANDING_HERO } from "./landing-content"

describe("DiscordAlternativePage render", () => {
  it.each([false, true])("reuses LandingPage layout with Discord-alternative content (loggedIn=%s)", (isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    const dom = new JSDOM(renderToStaticMarkup(createElement(DiscordAlternativePage)), {
      url: "https://alook.ai/discord-alternative",
    })
    try {
      const doc = dom.window.document
      const hero = doc.querySelector('[data-testid="landing-hero"]')
      expect(hero).not.toBeNull()
      expect(hero!.querySelector("h1")?.textContent).toContain("Discord alternative")
      expect(DISCORD_ALTERNATIVE_HERO.subline.trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(20)
      for (const point of LANDING_HERO.trustPoints) {
        expect(hero!.textContent).toContain(point)
      }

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

      expect(doc.querySelector("#workspace-heading")?.textContent).toContain("Feels like Discord")
      expect(doc.querySelector("#use-cases")).toBeNull()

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
    } finally {
      dom.window.close()
    }
  })
})
