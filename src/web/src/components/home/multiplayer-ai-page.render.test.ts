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

import { MultiplayerAiPage } from "./multiplayer-ai-page"
import {
  MULTIPLAYER_AI_HERO,
  MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES,
  MULTIPLAYER_AI_VALUES,
} from "./multiplayer-ai-content"

describe("MultiplayerAiPage render", () => {
  it.each([false, true])("reuses LandingPage layout with Multiplayer AI content (loggedIn=%s)", (isLoggedIn) => {
    sessionState.isLoggedIn = isLoggedIn
    const dom = new JSDOM(renderToStaticMarkup(createElement(MultiplayerAiPage)), {
      url: "https://alook.ai/multiplayer-ai",
    })
    try {
      const doc = dom.window.document
      const hero = doc.querySelector('[data-testid="landing-hero"]')
      expect(hero).not.toBeNull()
      const h1Text = hero!.querySelector("h1")?.textContent ?? ""
      expect(h1Text).toContain("Multiplayer AI")
      expect(h1Text).toContain("group chat for")
      expect(h1Text).toContain("people & agents")

      const sublineWords = MULTIPLAYER_AI_HERO.subline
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
      expect(trustItems).toEqual([
        "Free to start",
        "Keep your own AI",
        "Invite anyone and their AI",
      ])

      expect(doc.querySelector("#workspace-heading")?.textContent).toContain("One shared room.")
      expect(doc.querySelector("#workspace-heading")?.textContent).toContain("Humans and AI together.")
      expect(doc.querySelector("#use-cases")).toBeNull()

      const valueTitles = Array.from(doc.querySelectorAll('[data-testid^="landing-value-"] h2')).map(h => h.textContent)
      expect(valueTitles).toEqual(MULTIPLAYER_AI_VALUES.map(v => v.title))

      const testimonialHandles = Array.from(
        doc.querySelectorAll('#testimonials li:not([data-loop-copy]) a'),
      ).map(link => {
        const match = link.getAttribute("href")?.match(/x\.com\/([^/]+)\//)
        return match?.[1] ?? ""
      })
      expect(testimonialHandles.slice(0, 5)).toEqual([...MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES])

      const closing = doc.querySelector('[data-testid="landing-closing"]')
      expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.getAttribute("href")).toBe(isLoggedIn ? "/c/me" : "/sign-in")
      expect(closing?.querySelector('[data-testid="landing-closing-open"]')?.textContent).toContain(isLoggedIn ? "Open Alook" : "Start free")

      const bodyText = doc.body.textContent ?? ""
      expect(bodyText).not.toMatch(/folder sandbox/i)
      expect(bodyText).not.toMatch(/\b3 bots\b/i)
    } finally {
      dom.window.close()
    }
  })
})
