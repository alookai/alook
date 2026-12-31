import "../preview/styles.css"
import "../../web/src/app/globals.css"

import type { ReactNode } from "react"
import { flushSync } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { page } from "vitest/browser"
import dmSansUrl from "../../web/src/app/fonts/dm-sans-latin.woff2?url"
import caveatUrl from "../../web/src/app/fonts/caveat-latin.woff2?url"
import { injectBrandCjkFontStylesheet } from "@/lib/brand-cjk-font"
import { ACTIVE_LOCALES, type SupportedLocale } from "@/lib/i18n/locale"
import { localeDicts } from "virtual:alook-locale-dicts"

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/sign-in",
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
}))

import SignInPageClient from "@/app/(auth)/sign-in/sign-in-client"
import { LandingPageShell } from "@/components/home/landing-page"

type AuditedLocale = SupportedLocale

type LocaleDictMap = Record<string, { rev: string; d: ReadonlyArray<string | 0> }>
const globalLocale = globalThis as typeof globalThis & {
  __ALOOK_LOCALE__?: string
  __ALOOK_LOCALE_DICTS__?: LocaleDictMap
}

let activeRoot: Root | null = null
let activeHost: HTMLDivElement | null = null
let fontStyleEl: HTMLStyleElement | null = null

beforeAll(async () => {
  globalLocale.__ALOOK_LOCALE_DICTS__ = {
    ...(globalLocale.__ALOOK_LOCALE_DICTS__ ?? {}),
    ...(localeDicts as LocaleDictMap),
  }
  fontStyleEl = document.createElement("style")
  fontStyleEl.textContent = [
    "@font-face {",
    '  font-family: "Audit DM Sans";',
    `  src: url("${dmSansUrl}") format("woff2");`,
    "  font-weight: 400 900; font-style: normal;",
    "}",
    "@font-face {",
    '  font-family: "Audit Caveat";',
    `  src: url("${caveatUrl}") format("woff2");`,
    "  font-weight: 400 700; font-style: normal;",
    "}",
    ':root { --font-dm-sans: "Audit DM Sans"; --font-caveat: "Audit Caveat"; }',
  ].join("\n")
  document.head.appendChild(fontStyleEl)
  await document.fonts.ready
})

afterAll(() => {
  fontStyleEl?.remove()
  fontStyleEl = null
})

function unmountActive() {
  if (activeRoot) {
    flushSync(() => {
      activeRoot?.unmount()
    })
    activeRoot = null
  }
  activeHost?.remove()
  activeHost = null
}

async function waitTwoFrames() {
  await document.fonts.ready
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

async function mountAtViewport(
  node: ReactNode,
  viewport: { width: number; height: number },
  locale: AuditedLocale,
): Promise<HTMLDivElement> {
  unmountActive()
  globalLocale.__ALOOK_LOCALE__ = locale
  document.documentElement.lang = locale
  if (locale === "zh-CN" || locale === "zh-TW") injectBrandCjkFontStylesheet()
  await page.viewport(viewport.width, viewport.height)
  document.body.style.margin = "0"
  const host = document.createElement("div")
  host.style.width = "100%"
  document.body.appendChild(host)
  const root = createRoot(host)
  flushSync(() => {
    root.render(node)
  })
  activeHost = host
  activeRoot = root
  await waitTwoFrames()
  return host
}

function measureHeadlineGeometry(h1: HTMLElement): {
  maxRight: number
  minLeft: number
  visualLineCount: number
} {
  const walker = document.createTreeWalker(h1, NodeFilter.SHOW_TEXT)
  const rects: DOMRect[] = []
  let current = walker.nextNode()
  while (current) {
    if ((current.textContent ?? "").trim().length > 0) {
      const range = document.createRange()
      range.selectNodeContents(current)
      for (const rect of Array.from(range.getClientRects())) {
        if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect)
      }
    }
    current = walker.nextNode()
  }
  const badge = h1.querySelector<HTMLElement>('[data-testid="landing-hero-backend"]')
  if (badge) {
    const badgeRect = badge.getBoundingClientRect()
    if (badgeRect.width > 0 && badgeRect.height > 0) rects.push(badgeRect)
  }
  const maxRight = rects.reduce((acc, r) => Math.max(acc, r.right), 0)
  const minLeft = rects.reduce((acc, r) => Math.min(acc, r.left), Number.POSITIVE_INFINITY)
  const lineCenters: number[] = []
  for (const rect of rects) {
    const centerY = (rect.top + rect.bottom) / 2
    if (!lineCenters.some((existing) => Math.abs(existing - centerY) < 16)) {
      lineCenters.push(centerY)
    }
  }
  return { maxRight, minLeft, visualLineCount: lineCenters.length }
}

function HeroProductionHarness() {
  return (
    <LandingPageShell
      isLoggedIn={false}
      showUseCases={false}
      showTestimonialsAndGallery={false}
    />
  )
}

afterEach(async () => {
  unmountActive()
  globalLocale.__ALOOK_LOCALE__ = "en"
  document.documentElement.lang = "en"
  await page.viewport(390, 844)
})

describe("Hero and /sign-in i18n collision and overflow layout gate (real Chromium)", () => {
  it.each(ACTIVE_LOCALES)(
    "keeps desktop (1280x800) Hero headline collision-free against artwork in %s",
    async (locale) => {
      const host = await mountAtViewport(
        <HeroProductionHarness />,
        { width: 1280, height: 800 },
        locale,
      )
      const hero = host.querySelector<HTMLElement>('[data-testid="landing-hero"]')!
      const h1 = hero.querySelector<HTMLElement>("h1")!
      const artwork = hero.querySelector<HTMLElement>(".hero-artwork")!
      expect(h1).not.toBeNull()
      expect(artwork).not.toBeNull()
      const headlineText = (h1.textContent ?? "").trim()
      const isPseudoLocale = headlineText.startsWith("[")
      if (!isPseudoLocale && locale !== "en") {
        expect(headlineText, `${locale} must render translated copy rather than en fallback`).toMatch(
          /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u,
        )
      }

      // Verify default rotating badge ("Claude Code") and widest badge ("GitHub Copilot").
      for (const badgeLabel of ["Claude Code", "GitHub Copilot"]) {
        const badgeLabelEl = h1.querySelector<HTMLElement>(
          '[data-testid="landing-hero-backend"] [data-backend-current] > span:last-child',
        )
        expect(badgeLabelEl).not.toBeNull()
        badgeLabelEl!.textContent = badgeLabel
        await waitTwoFrames()
        const geom = measureHeadlineGeometry(h1)
        const artworkRect = artwork.getBoundingClientRect()
        expect(geom.maxRight, `${locale} ${badgeLabel} headline vs artwork`).toBeLessThanOrEqual(
          artworkRect.left + 1,
        )
        expect(geom.minLeft).toBeGreaterThanOrEqual(-1)
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
        if (!isPseudoLocale) {
          expect(geom.visualLineCount, `${locale} ${badgeLabel} stays 2-line`).toBeLessThanOrEqual(
            2,
          )
        }
      }
    },
  )

  it.each(ACTIVE_LOCALES)(
    "keeps mobile (390x844) Hero headline inside viewport with zero overflow in %s",
    async (locale) => {
      const host = await mountAtViewport(
        <HeroProductionHarness />,
        { width: 390, height: 844 },
        locale,
      )
      const h1 = host.querySelector<HTMLElement>('[data-testid="landing-hero"] h1')!
      const geom = measureHeadlineGeometry(h1)
      expect(geom.minLeft).toBeGreaterThanOrEqual(-1)
      expect(geom.maxRight).toBeLessThanOrEqual(window.innerWidth + 1)
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1)
    },
  )

  it.each(ACTIVE_LOCALES)(
    "keeps /sign-in overflow-free on desktop (1280x800) and mobile (390x844) in %s",
    async (locale) => {
      for (const viewport of [
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
      ]) {
        const host = await mountAtViewport(
          <SignInPageClient isProd={false} appleEnabled />,
          viewport,
          locale,
        )
        const heading = await vi.waitFor(() => {
          const el = host.querySelector<HTMLElement>("h1, h2")
          expect(el).not.toBeNull()
          return el!
        }, { timeout: 10_000 })
        await waitTwoFrames()
        const headingText = (heading.textContent ?? "").trim()
        if (!headingText.startsWith("[") && locale !== "en") {
          expect(headingText, `${locale} /sign-in must render translated copy rather than en fallback`).toMatch(
            /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u,
          )
        }
        const headingRect = heading.getBoundingClientRect()
        expect(headingRect.left).toBeGreaterThanOrEqual(-1)
        expect(headingRect.right).toBeLessThanOrEqual(viewport.width + 1)
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(viewport.width + 1)
      }
    },
  )
})
