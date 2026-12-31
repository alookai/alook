
import resolvedRawInput0 from "../community/machines/pair-machine-sheet.tsx?raw"
import staticContractInput0 from "./landing-page.tsx?raw"
import staticContractInput1 from "./hero-section.tsx?raw"
import staticContractInput2 from "./landing-page.module.css?raw"
import staticContractInput3 from "./landing-shell-motion.tsx?raw"
import staticContractInput4 from "../community/channels/dm/dm-header.tsx?raw"
import staticContractInput5 from "./homepage-faq.tsx?raw"
import staticContractInput6 from "./landing-testimonials.tsx?raw"
import staticContractInput8 from "../../app/(home)/page.tsx?raw"
import staticContractInput10 from "../../app/layout.tsx?raw"
import staticContractInput11 from "../../lib/seo/site-metadata.ts?raw"
import staticContractInput12 from "../../app/(auth)/layout.tsx?raw"
import staticContractInput13 from "../../app/(auth)/sign-in/sign-in-gallery.tsx?raw"
import staticContractInput17 from "../../app/_og/render-og-image.tsx?raw"
import staticContractInput18 from "../layout/public-layout.tsx?raw"
import staticContractInput31 from "../../../public/manifest.json?raw"
import staticContractInput32 from "../../../../desktop/src-tauri/tauri.conf.json?raw"
import staticContractInput33 from "../../../../desktop/src-tauri/Cargo.toml?raw"
import staticContractInput34 from "../../../../../assets/social-preview/github-card.html?raw"
import staticContractInput35 from "../../../../../assets/social-preview/readme-banner.html?raw"
import staticContractInput36 from "../../../../../assets/social-preview/twitter-banner.html?raw"
import * as m from "#paraglide/messages"
import { describe, expect, it } from "vitest"
import { BRAND_DESCRIPTION, BRAND_SLOGAN, BRAND_TITLE } from "@/lib/brand-copy"
import {
  LANDING_META_DESCRIPTION,
  LANDING_META_TITLE,
  LANDING_AGENT,
  LANDING_CONTINUITY,
  LANDING_GALLERY,
  LANDING_HERO,
  LANDING_MACHINE_INTRO,
  LANDING_PROVIDERS,
  LANDING_SECTION_ORDER,
} from "./landing-content"
import { DEMO_MESSAGES } from "./landing-interactive-shell-data"


describe("landing content contract", () => {
  it("uses plain product language in the hero", () => {
    const hero = LANDING_HERO.headline

    expect(hero).toBe("Multi-Agent Collaboration for Team and Friends")
    expect(LANDING_HERO).toMatchObject({
      headlineAccent: "New Discord",
      headlineTemplate: "\u0001 for humans\nand \u0002",
      subline: "One shared place for human\u2011to\u2011human, human\u2011to\u2011agent, and agent\u2011to\u2011agent collaboration.",
      loggedOutCta: "Get started",
      loggedInCta: "Open Alook",
      downloadCta: "Download Desktop",
      webCtaLoggedOut: "Use Web",
      webCtaLoggedIn: "Open Web App",
      openSourceLink: "100% Open Source",
    })
  })

  it("puts social product proof before machine and provider ownership", () => {
    expect(LANDING_SECTION_ORDER).toEqual([
      "hero",
      "workspace",
      "use-cases",
      "testimonials",
      "value",
      "features",
      "faq",
      "closing",
    ])
    expect(LANDING_GALLERY.map((story) => story.scene)).toEqual([
      "server",
      "spaces",
      "provider",
      "machine",
      "automation",
      "schedules",
      "chat-apps",
    ])
    expect(LANDING_GALLERY.every((story) => !("description" in story))).toBe(true)
    expect(LANDING_MACHINE_INTRO).toContain("computer stays online")
    expect(LANDING_MACHINE_INTRO).not.toContain("always-on")
  })

  it("uses Download Desktop as primary CTA and keeps the tracked GitHub link in the hero trust strip", () => {
    const landingPageSource = staticContractInput0

    expect(landingPageSource).toContain('primaryCtaMode = "download"')
    expect(landingPageSource).toContain("showOpenSourceTrustLink = true")
    expect(landingPageSource).not.toContain('secondaryCta={{ href: "#product"')
    expect(landingPageSource).toMatch(
      /<GithubOutboundLink[\s\S]*?surface="landing"[\s\S]*?target="_blank"[\s\S]*?rel="noopener noreferrer"[\s\S]*?<\/GithubOutboundLink>/,
    )
  })

  it("frames continuity as one agent remembering and acting across rooms", () => {
    expect(LANDING_AGENT).toMatchObject({ name: "Alli", handle: "Alli#8145" })
    expect(LANDING_CONTINUITY).toMatchObject({
      kicker: "Keep the context",
      headline: "Pick up where you left off",
    })
    expect(LANDING_CONTINUITY.description).toBe(
      "Your agent uses earlier conversations and saved notes to check with teammates and bring back an update.",
    )
  })

  it("keeps provider examples compact", () => {
    expect(LANDING_PROVIDERS).toEqual([
      { id: "claude", label: "Claude Code" },
      { id: "codex", label: "Codex" },
      { id: "grok", label: "Grok Build" },
      { id: "cursor", label: "Cursor" },
      { id: "opencode", label: "OpenCode" },
      { id: "pi", label: "Pi" },
      { id: "antigravity", label: "Antigravity" },
      { id: "qoder", label: "Qoder" },
      { id: "copilot", label: "GitHub Copilot" },
    ])
  })

  it("disables closing decoration for reduced motion", () => {
    expect(staticContractInput2).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.closingCompanion\s*\{[\s\S]*?animation: none;/)
  })

  it("excludes .closingSection (draggable cross-section collage) from content-visibility: auto", () => {
    const cvRules = [...staticContractInput2.matchAll(/([^{}]+)\{[^}]*content-visibility\s*:\s*auto[^}]*\}/g)]
    expect(cvRules.length).toBeGreaterThan(0)
    for (const [, rawSelector] of cvRules) {
      const notStart = rawSelector.indexOf(":not(")
      expect(notStart).toBeGreaterThan(-1)
      let depth = 0
      let notEnd = -1
      for (let i = notStart + 4; i < rawSelector.length; i++) {
        if (rawSelector[i] === "(") depth++
        else if (rawSelector[i] === ")" && --depth === 0) { notEnd = i; break }
      }
      const excluded = rawSelector.slice(notStart + 5, notEnd)
      expect(excluded).toContain(".closingSection")
      expect(excluded).toContain(":global(#value)")
      expect(excluded).toContain(":global(#product)")
    }
    expect(staticContractInput2).not.toMatch(/\.closingSection\s*\{[^}]*(?:content-visibility\s*:\s*auto|contain\s*:\s*[^;]*paint)/)
  })

  it("aligns homepage footer background to var(--landing-bg) with a radial fade from .closingSection", () => {
    const homepageFooterRules = [...staticContractInput2.matchAll(/main\.page\s*>\s*\.footer\s*\{([^}]*)\}/g)]
    expect(homepageFooterRules.length).toBeGreaterThanOrEqual(2)
    for (const [, body] of homepageFooterRules) {
      expect(body).toMatch(/background\s*:\s*var\(--landing-bg\)\s*;/)
      expect(body).not.toContain("var(--landing-section-bg)")
    }
    const closingBgRules = [...staticContractInput2.matchAll(/\.closingSection\s*\{([^}]*background\s*:[^}]*)\}/g)]
    expect(closingBgRules).toHaveLength(1)
    expect(closingBgRules[0][1]).toMatch(/radial-gradient\([^;]*var\(--landing-bg\)[^;]*\)\s*center\s+calc\(100%\s*\+\s*1px\)[^;]*,\s*var\(--landing-section-bg\)\s*;/)
  })

  it("keeps product-demo labels out of the homepage heading tree", () => {
    const shellSource = staticContractInput3
    const dmHeaderSource = staticContractInput4
    const pairMachineSource = resolvedRawInput0

    expect(shellSource).not.toMatch(/<h[1-6]\b/)
    expect(shellSource).toContain(
      "npx --yes @alook/daemon@latest daemon start",
    )
    expect(shellSource).not.toContain("npm exec --yes --package=@alook/daemon@latest -- alook-daemon")
    expect(shellSource).not.toContain("--server-url https://alook.ai")
    expect(shellSource).not.toContain("--ws-url wss://alook.ai")
    expect(shellSource).toContain('headingAs="div"')
    expect(dmHeaderSource).toContain('titleAs: Title = "h1"')
    expect(pairMachineSource).toContain('headingAs = "h3"')
  })

  it("keeps one H1 and includes the testimonials in the shorter homepage outline", () => {
    const landingPageSource = staticContractInput0
    const heroSource = staticContractInput1
    const faqSource = staticContractInput5
    const testimonialsSource = staticContractInput6

    expect(heroSource.match(/<h1\b/g)).toHaveLength(1)
    expect(landingPageSource.match(/<h2\b/g)).toHaveLength(1)
    expect(faqSource.match(/<h2\b/g)).toHaveLength(1)
    expect(testimonialsSource.match(/<h2\b/g)).toHaveLength(1)
    expect(landingPageSource.indexOf("<LandingTestimonials />")).toBeLessThan(landingPageSource.indexOf("<HomepageFaq />"))
    expect(faqSource).toContain("<summary>")
  })

  it("keeps the public root route and cross-platform brand metadata aligned", () => {
    const rootRoute = staticContractInput8
    expect(rootRoute).toContain("<SessionLandingPage releasePreview={LANDING_RELEASE_PREVIEW} />")
    expect(staticContractInput0).not.toContain("LANDING_RELEASE_ENTRIES")
    expect(staticContractInput0).not.toContain("LANDING_RELEASE_PREVIEW")
    expect(rootRoute).not.toContain("getSession")
    expect(rootRoute).toContain('path: "/"')
    expect(BRAND_SLOGAN).toBe("Multi-Agent Collaboration for Team and Friends")
    expect(BRAND_TITLE).toBe("Alook | Multi-Agent Collaboration for Team and Friends")
    expect(BRAND_DESCRIPTION).toContain("agents you already use")
    expect(BRAND_DESCRIPTION).toContain("shared rooms")
    expect(LANDING_HERO.subline).toBe(
      "One shared place for human\u2011to\u2011human, human\u2011to\u2011agent, and agent\u2011to\u2011agent collaboration.",
    )
    expect(LANDING_META_TITLE).toBe("Alook | Multi-Agent Collaboration for Team and Friends")
    expect(LANDING_META_DESCRIPTION).toBe("Bring Claude Code and Codex agents into shared chats with Alook. Coordinate multi-agent workflows, share context, and review work with your team.")
    expect(rootRoute).toContain("LANDING_META_TITLE")
    expect(rootRoute).toContain("LANDING_META_DESCRIPTION")
    expect(staticContractInput10).toContain("siteMetadata")
    expect(staticContractInput11).toContain("BRAND_TITLE")
    expect(staticContractInput11).toContain("BRAND_DESCRIPTION")
    expect(staticContractInput11).toContain("BRAND_SLOGAN")
    expect(staticContractInput11).toContain('url: "/favicon.ico", type: "image/x-icon"')
    expect(staticContractInput11).toContain('url: "/apple-touch-icon.png", sizes: "180x180"')
    expect(staticContractInput12).toContain("description: BRAND_SLOGAN")
    expect(staticContractInput13).toContain("m.auth_gallery_machine_label()")
    expect(staticContractInput13).toContain("m.auth_gallery_machine_description()")
    expect(m.auth_gallery_machine_label()).toBe("Bring your own agents")
    expect(m.auth_gallery_machine_description()).toBe(
      "Use your own computer and existing agent subscriptions.",
    )
    expect(staticContractInput17).toContain("BRAND_SLOGAN")
    expect(staticContractInput18).toContain("BRAND_SLOGAN")
    const manifest = JSON.parse(staticContractInput31)
    const tauri = JSON.parse(staticContractInput32)
    expect(manifest.name).toBe("Alook | Multi-Agent Collaboration for Team and Friends")
    expect(manifest.description).toContain("people you trust")
    expect(tauri.bundle.shortDescription).toBe("Multi-Agent Collaboration for Team and Friends")
    expect(tauri.bundle.longDescription).toContain("shared rooms")
    expect(staticContractInput33).toContain('description = "Alook | Multi-Agent Collaboration for Team and Friends"')
    for (const preview of [staticContractInput34, staticContractInput35, staticContractInput36]) {
      expect(preview).toContain('<div class="title">Multi-Agent Collaboration</div>')
      expect(preview).toContain('<div class="tagline">for Team and Friends</div>')
      expect(preview).not.toContain("Your Personal Company")
    }
    expect(staticContractInput35).toContain("width: 1280px")
    expect(staticContractInput36).toContain("width: 1500px")
  })

  it("describes local privacy filters accurately in the interactive workspace demo", () => {
    const demoText = Object.values(DEMO_MESSAGES).flat().map((msg) => msg.content).join("\n")
    expect(demoText).toContain("local privacy filters block secrets locally")
    expect(demoText).not.toMatch(/local (?:privacy|PII) filters?\s+scrub/i)
  })

  it("keeps EN accent-first and zh-CN modifier-first hero headline templates aligned", () => {
    expect(m.home_hero_headline_template({ accent: "A", agent: "B" }, { locale: "en" }))
      .toBe("A for humans\nand B")
    expect(m.home_hero_headline_template({ accent: "A", agent: "B" }, { locale: "zh-CN" }))
      .toBe("\u7ed9\u4eba\u7c7b\u548c B \u51c6\u5907\u7684\nA")
    expect(m.home_hero_headline_accent({}, { locale: "en" })).toBe("New Discord")
    expect(m.home_hero_headline_accent({}, { locale: "zh-CN" })).toBe("\u65b0 Discord")
  })
})
