import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { CHANGELOG_ENTRIES } from "@/lib/changelog"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import { useCases } from "@/lib/usecases"
import { LandingPage } from "./landing-page"
import { DiscordAlternativePage } from "./discord-alternative-page"
import LandingProfileContent from "./landing-profile-content"
import { PaperFlurry } from "./landing-sky"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: { document: Document; Node: typeof Node; close(): void }
  }
}

vi.mock("./landing-page.module.css", () => ({
  default: new Proxy({}, { get: (_target, key) => String(key) }),
}))
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}))
vi.mock("./hero-section", async () => {
  const { createElement } = await import("react")
  return {
    HeroSection: ({ headline }: { headline?: React.ReactNode }) =>
      createElement("h1", { "data-testid": "mock-hero-h1" }, headline),
  }
})
vi.mock("./homepage-faq", () => ({ HomepageFaq: () => null, LandingFaqSection: () => null }))
vi.mock("./landing-reach-motion", () => ({ LandingReachMotion: () => null }))
vi.mock("./marketing-nav", () => ({ MarketingNav: () => null }))
vi.mock("./landing-shell-motion", async () => {
  const { createElement } = await import("react")
  return {
    LandingShellMotion: () => createElement("div", { "data-testid": "landing-identity-motion" }),
  }
})

describe("landing identity profile preview", () => {
  it("renders the actual Maya preview identity, bio, and status", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(LandingProfileContent)), { url: "https://alook.invalid/" })
    try {
      const card = dom.window.document.querySelector(`[data-testid="${tid.profileCard}"]`)
      expect(card).not.toBeNull()
      const bio = card!.querySelector("p")
      expect(bio?.textContent).toBe(LANDING_PROFILE_ABOUT)
      expect(bio?.previousElementSibling?.textContent).toBe("Maya")
      expect(card!.querySelector(`[data-testid="${tid.statusPill}"]`)?.textContent).toBe("Free for dinner")
    } finally {
      dom.window.close()
    }
  })

  it("renders logo, slogan, and social links before second-row navigation", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(LandingPage, { isLoggedIn: false })), { url: "https://alook.invalid/" })
    try {
      const footer = dom.window.document.querySelector("footer")
      expect(footer).not.toBeNull()
      const brand = footer!.querySelector('a[aria-label="Alook home"]')
      expect(dom.window.document.querySelector('[data-alook-language-trigger]')).not.toBeNull()
      const slogan = Array.from(footer!.querySelectorAll("p")).find(element => element.textContent === "Multi-Agent Collaboration for Team and Friends")
      const social = footer!.querySelector('[aria-label="Alook social links"]')
      const navigation = footer!.querySelector('nav[aria-label="Footer navigation"]')
      expect(brand?.textContent).toBe("Alook")
      expect(brand?.querySelector('img[src="/alook.svg"]')?.getAttribute("alt")).toBe("")
      expect(brand?.getAttribute("href")).toBe("/")
      expect(slogan).toBeDefined()
      expect(social).not.toBeNull()
      expect(navigation).not.toBeNull()
      const links = Array.from(social!.querySelectorAll("a"))
      expect(links).toHaveLength(3)
      expect(links.map(link => ({ name: link.getAttribute("aria-label"), href: link.getAttribute("href") })).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")))
        .toEqual([
          { name: "Discord", href: "https://discord.com/invite/24PHyEHU3M" },
          { name: "Follow us on X", href: "https://x.com/alook_ai" },
          { name: "GitHub", href: "https://github.com/alookai/alook" },
        ])
      expect(Array.from(navigation!.querySelectorAll('[role="group"] > p'), heading => heading.textContent?.trim()))
        .toEqual(["Product", "Solutions", "Resources", "Company"])
      expect(Array.from(navigation!.querySelectorAll("a"), link => ({ name: link.textContent?.trim(), href: link.getAttribute("href") })))
        .toEqual([
          { name: "Download", href: "/download" },
          { name: "Pricing", href: "/pricing" },
          { name: "Agents", href: "/agents" },
          { name: "Security", href: "/security" },
          { name: "Changelog", href: "/changelog" },
          { name: "Multiplayer AI", href: "/multiplayer-ai" },
          { name: "AI Team Chat", href: "/ai-team-chat" },
          { name: "ChatGPT Group Chat", href: "/chatgpt-group-chat" },
          { name: "Claude Group Chat", href: "/claude-group-chat" },
          { name: "Discord Alternative", href: "/discord-alternative" },
          { name: "Slack Alternative", href: "/slack-alternative" },
          { name: "Use Cases", href: "/usecases" },
          { name: "Tutorials", href: "/tutorials" },
          { name: "Blog", href: "/blog" },
          { name: "Compare", href: "/compare" },
          { name: "Free Tools", href: "/tools" },
          { name: "Contact", href: "/contact" },
          { name: "Privacy Policy", href: "/privacy" },
          { name: "Terms of Service", href: "/terms" },
          { name: "Data Processing Addendum", href: "/dpa" },
          { name: "System Status", href: "https://status.alook.ai" },
        ])
      const statusLink = navigation!.querySelector('a[href="https://status.alook.ai"]')
      expect(statusLink?.getAttribute("target")).toBe("_blank")
      expect(statusLink?.getAttribute("rel")).toBe("noopener noreferrer")
      const ordered = [brand!, slogan!, social!, navigation!]
      for (let index = 1; index < ordered.length; index++) {
        expect(ordered[index - 1].compareDocumentPosition(ordered[index]) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      }
    } finally {
      dom.window.close()
    }
  })
})

const LANDING_PROFILE_ABOUT =
  "I keep the same account, identity, and relationships across every room."

describe("landing feature navigation", () => {
  it.each([false, true])("renders feature labels and the correct CTA route for signed-in=%s", (isLoggedIn) => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(LandingPage, { isLoggedIn })), { url: "https://alook.invalid/" })
    try {
      const features = dom.window.document.querySelector('section[aria-label="Explore Alook features"]')
      expect(features).not.toBeNull()
      expect(features!.querySelector("h2")?.textContent).toBe("Built to be agent\u2011native")
      const tabs = features!.querySelector('[role="tablist"][aria-label="Features"]')
      expect(tabs).not.toBeNull()
      expect(Array.from(tabs!.querySelectorAll('[role="tab"]'), tab => tab.textContent).sort())
        .toEqual(["Agent identity", "Automation", "Collaboration", "Free and local", "Memory", "Remote control", "Schedules", "Slack & Telegram"])
      const selected = tabs!.querySelectorAll('[role="tab"][aria-selected="true"]')
      expect(selected).toHaveLength(1)
      expect(selected[0].textContent).toBe("Collaboration")
      const panels = features!.querySelectorAll('[role="tabpanel"]')
      expect(panels).toHaveLength(1)
      const panel = panels[0]
      expect(panel.getAttribute("aria-labelledby")).toBe(selected[0].id)
      expect(panel.querySelector("h3")?.textContent).toBe("Chat with shared agents")
      const links = panel.querySelectorAll("a")
      expect(links).toHaveLength(1)
      expect(links[0].textContent).toBe("Share your agent")
      expect(links[0].getAttribute("href")).toBe(isLoggedIn ? "/c/me" : "/sign-in")
      expect(panel.querySelector(`[data-testid="${tid.profileCard}"]`)).toBeNull()
    } finally {
      dom.window.close()
    }
  })
})

describe("standalone interactive second screen", () => {
  it("reserves the loading workspace before the initial product scene", () => {
    const dom = new JSDOM(
      renderToStaticMarkup(createElement(LandingPage, { isLoggedIn: false, releasePreview: LANDING_RELEASE_PREVIEW })),
      { url: "https://alook.invalid/" },
    )
    try {
      const document = dom.window.document
      expect(Array.from(document.querySelectorAll("main > section[id]"), section => section.id))
        .toEqual(["workspace", "use-cases", "testimonials", "value", "product"])
      const workspace = document.querySelector('section[aria-label="Explore Alook"]')
      expect(workspace).not.toBeNull()
      expect(workspace!.querySelector('[data-testid="landing-release-section"]')).toBeNull()
      expect(workspace!.querySelector("iframe")).toBeNull()
      const testimonialsSection = document.querySelector("#testimonials")
      const releaseSection = document.querySelector('section[data-testid="landing-release-section"]')
      const valueSection = document.querySelector("#value")
      expect(testimonialsSection).not.toBeNull()
      expect(releaseSection).not.toBeNull()
      expect(valueSection).not.toBeNull()
      expect(testimonialsSection!.compareDocumentPosition(releaseSection!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      expect(releaseSection!.compareDocumentPosition(valueSection!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
      const recentFive = CHANGELOG_ENTRIES.slice(0, 5)
      const featured = releaseSection!.querySelector('a[data-testid="landing-release-featured"]')
      expect(featured).not.toBeNull()
      expect(featured?.getAttribute("href")).toBe("/download")
      expect(featured?.getAttribute("data-variant")).toBe("outline")
      expect(featured?.textContent).toContain("Try latest")
      expect(featured?.closest("li")).toBe(releaseSection!.querySelector("li"))
      const releaseCta = releaseSection!.querySelector('a[data-testid="landing-release-cta"]')
      expect(releaseCta).not.toBeNull()
      expect(releaseCta?.getAttribute("href")).toBe("/sign-in")
      expect(releaseCta?.getAttribute("data-variant")).toBe("default")
      expect(releaseCta?.getAttribute("data-size")).toBe("lg")
      expect(releaseCta?.textContent).toContain("Ship with Alook")
      expect(releaseSection!.textContent).toContain("We use Alook to ship Alook — and we ship a lot.")
      expect(releaseSection!.querySelectorAll("a a")).toHaveLength(0)
      expect(releaseSection!.textContent?.split(recentFive[0].version).length).toBe(2)
      for (const entry of recentFive) {
        const card = releaseSection!.querySelector(`a[data-testid="landing-release-card-${entry.version}"]`)
        expect(card).not.toBeNull()
        expect(card?.getAttribute("href")).toBe(`/changelog#${entry.version}`)
        expect(card?.textContent).toContain(entry.version)
        if (entry.highlights.length > 1) {
          expect(card?.textContent).toContain(`+${entry.highlights.length - 1} more`)
        } else {
          expect(card?.textContent).not.toContain("+0 more")
        }
        expect(card?.textContent).not.toMatch(/\([^)]*$/)
      }
      const exploreMore = releaseSection!.querySelector('a[data-testid="landing-release-explore-more"]')
      expect(exploreMore).not.toBeNull()
      expect(exploreMore?.getAttribute("href")).toBe("/changelog")
      expect(exploreMore?.textContent).toContain("Explore more")
      const loading = workspace!.querySelector('[role="status"][aria-label="Loading Alook workspace"]')
      expect(loading).not.toBeNull()
      expect(loading?.parentElement?.getAttribute("aria-busy")).toBe("true")
      const product = document.querySelector('section[aria-label="Explore Alook features"] [role="tabpanel"]')
      expect(product).not.toBeNull()
      const poster = product!.querySelector('img[src="/landing/posters/server.webp"]')
      expect(poster).not.toBeNull()
      expect(poster?.getAttribute("alt")?.trim()).toBeTruthy()
      const homeH1 = (document.querySelector('[data-testid="mock-hero-h1"]')?.textContent ?? "").replace(/\s+/g, " ").trim()
      expect(homeH1).toMatch(/^New Discord for humans and /)
      expect(homeH1).not.toContain("humansand")
      const discordDom = new JSDOM(
        renderToStaticMarkup(createElement(DiscordAlternativePage, { releasePreview: LANDING_RELEASE_PREVIEW })),
        { url: "https://alook.invalid/discord-alternative" },
      )
      try {
        const discordH1 = (discordDom.window.document.querySelector('[data-testid="mock-hero-h1"]')?.textContent ?? "").replace(/\s+/g, " ").trim()
        expect(discordH1).toMatch(/^Discord alternative for people & /)
        expect(discordH1).not.toContain("alternativefor")
        expect(discordDom.window.document.querySelector('[data-testid="landing-release-section"]')).not.toBeNull()
        expect(discordDom.window.document.querySelector('[data-testid="landing-release-explore-more"]')).not.toBeNull()
      } finally {
        discordDom.window.close()
      }
      const useCasesSection = document.querySelector("#use-cases")
      expect(useCasesSection).not.toBeNull()
      const useCaseHrefs = Array.from(useCasesSection!.querySelectorAll("a"), link => link.getAttribute("href"))
      expect(useCaseHrefs).toContain("/usecases")
      expect(useCaseHrefs.filter(href => href?.startsWith("/usecases/"))).toHaveLength(useCases.length)
      const scrollAnchors = Array.from(document.querySelectorAll("[data-landing-scroll-anchor]"))
      expect(scrollAnchors.map(node => node.id)).toEqual(["workspace-heading"])
      expect(document.querySelectorAll("[data-landing-scroll-unit]")).toHaveLength(0)
    } finally {
      dom.window.close()
    }
  })

  it("reserves true mobile typewriter height, keeps CTAs inline, hides mobile flurry, and omits scroll cue", () => {
    const landingCss = readFileSync(fileURLToPath(new URL("./landing-page.module.css", import.meta.url)), "utf8")
    const skyCss = readFileSync(fileURLToPath(new URL("./landing-sky.module.css", import.meta.url)), "utf8")
    const heroSource = readFileSync(fileURLToPath(new URL("./hero-section.tsx", import.meta.url)), "utf8")
    const desktopHeroIdx = landingCss.indexOf(".page :global(.hero-section) {\n  height: 100svh;\n  min-height: 100svh;")
    const mobileHeroIdx = landingCss.indexOf(
      ".page :global(.hero-section) {\n    height: auto;\n    min-height: 100vh;\n    min-height: 100svh;",
    )
    expect(desktopHeroIdx).toBeGreaterThan(-1)
    expect(mobileHeroIdx).toBeGreaterThan(desktopHeroIdx)
    expect(landingCss).toContain("flex: 1 1 auto;\n    min-height: 100vh;\n    min-height: 100svh;")
    expect(landingCss).toContain("height: calc(var(--hero-tw-scale) * 430px + var(--hero-tw-gap));")
    expect(landingCss).toContain("scale: var(--hero-tw-scale);")
    expect(landingCss).not.toContain("translateY(-12%)")
    expect(landingCss).not.toContain("calc(100svh - 120px)")
    expect(landingCss).toContain("height: auto !important;\n    flex: 1 1 auto;\n    justify-content: center;\n    container-type: normal;")
    expect(skyCss).toMatch(/@media \(max-width: 639px\)\s*\{\s*\.flurry\s*\{\s*display:\s*none;\s*\}\s*\}/)
    expect(heroSource).not.toContain("HeroScrollCue")
    expect(heroSource).not.toContain("hero-section-scrollable")
    expect(heroSource).toContain("hero-cta-row flex items-center justify-center")
  })

  it("renders PaperFlurry with decorative photo and generated avatars without community-avatar", () => {
    const dom = new JSDOM(renderToStaticMarkup(createElement(PaperFlurry)), { url: "https://alook.invalid/" })
    try {
      const flurry = dom.window.document.querySelector('[aria-hidden="true"]')
      expect(flurry).not.toBeNull()
      const photoImgs = Array.from(flurry!.querySelectorAll("img"))
      expect(photoImgs).toHaveLength(3)
      for (const img of photoImgs) {
        expect(img.getAttribute("alt")).toBe("")
        expect(img.getAttribute("aria-hidden")).toBe("true")
        expect(Number(img.getAttribute("width"))).toBeGreaterThanOrEqual(16)
        expect(img.getAttribute("width")).toBe(img.getAttribute("height"))
      }
      const generatedSvgs = Array.from(flurry!.querySelectorAll("span[aria-hidden='true'] svg"))
      expect(generatedSvgs).toHaveLength(3)
    } finally {
      dom.window.close()
    }
  })

  it("renders 2-line zh-CN hero headline with hand accent on line 1 and rotating backend badge on line 2", async () => {
    vi.resetModules()
    const runtime = await import("#paraglide/runtime")
    runtime.setLocale("zh-CN", { reload: false })
    try {
      const { LandingPage: ZhLandingPage } = await import("./landing-page")
      const dom = new JSDOM(
        renderToStaticMarkup(createElement(ZhLandingPage, { isLoggedIn: false })),
        { url: "https://alook.invalid/" },
      )
      try {
        const h1 = dom.window.document.querySelector('[data-testid="mock-hero-h1"]')
        expect(h1).not.toBeNull()
        const accent = h1!.querySelector('[data-slot="hand-accent"]')
        expect(accent?.textContent).toBe("\u65b0 Discord")
        expect(h1!.querySelector("br")).not.toBeNull()
        const normalized = (h1!.textContent ?? "").replace(/\s+/g, " ").trim()
        expect(normalized).toMatch(/^\u65b0 Discord \u7ed9\u4f60 \u548c /)
      } finally {
        dom.window.close()
      }
    } finally {
      runtime.setLocale("en", { reload: false })
      vi.resetModules()
    }
  })
})
