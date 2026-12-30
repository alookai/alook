import redCharacter from "../../../public/download/character-red.svg?raw"
import purpleCharacter from "../../../public/download/character-purple.svg?raw"
import tealCharacter from "../../../public/download/character-teal.svg?raw"
import blueCharacter from "../../../public/download/character-blue.svg?raw"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { DownloadPageView } from "./download-page"
import { DOWNLOAD_TARGETS, IOS_TESTFLIGHT_URL, LINUX_ARM64_TARGET_IDS } from "@/lib/download-platforms"
import { PublicSiteHeader } from "../home/public-site-header"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html?: string, options?: { url?: string }) => {
    window: { document: Document; close(): void }
  }
}

function expectStoreDestinations(document: Document) {
  const group = document.querySelector('[role="group"][aria-label="Store availability"]')
  expect(group).not.toBeNull()
  const links = Array.from(group!.querySelectorAll<HTMLAnchorElement>("a[href]"))
  expect(links.map(link => link.getAttribute("href"))).toEqual([
    "https://apps.apple.com/app/alook-ai/id6808140039",
    "https://play.google.com/store/apps/details?id=ai.alook.android",
  ])
  expect(links.map(link => link.tabIndex)).toEqual([0, 0])
  expect(links.map(link => link.getAttribute("aria-disabled"))).not.toContain("true")
}

describe("complete server-rendered download page", () => {
  it("provides every actual installer before JavaScript and uses real Alook preview modules", () => {
    const installers = DOWNLOAD_TARGETS.map(target => ({ id: target.id, version: "1.0.0", bytes: 1000, url: `https://github.com/alookai/alook/releases/download/v1.0.0/${target.id}` }))
    const html = renderToStaticMarkup(createElement(DownloadPageView, { catalog: { installers, unavailable: false } }))
    for (const item of installers) expect(html).toContain(`href="${item.url}"`)
    expect(html.match(/<h1\b/g)).toHaveLength(1)
    const { window } = new JSDOM(html)
    try {
      const document = window.document
      const heading = document.querySelector("h1")!
      expect(heading.textContent?.replace(/\s+/g, " ").trim()).toBe("Download Alook for desktop & mobile")
      expect(heading.querySelector('[data-slot="hand-accent"]')?.textContent).toBe("Alook")
      for (const accent of document.querySelectorAll('h2 [data-slot="hand-accent"]')) {
        expect(accent.textContent).not.toMatch(/\.$/)
      }
      const introWords = (document.querySelector("section p:nth-of-type(2)")?.textContent ?? "").trim().split(/\s+/).filter(Boolean)
      expect(introWords.length).toBeLessThanOrEqual(20)
      const devices = document.querySelector('[role="group"][aria-label="Alook on desktop and mobile"]')!
      expect(devices.querySelectorAll('img[src^="/download/character-"]')).toHaveLength(4)
      expect(document.querySelectorAll('img[src^="/download/character-"]')).toHaveLength(4)
      expect(devices.querySelector('[aria-label="The same Alook room updating on desktop and mobile"]')).not.toBeNull()
      expectStoreDestinations(document)
    } finally {
      window.close()
    }

    expect(html).toContain('/landing/posters/machine.webp')
    expect(html).toContain('/landing/posters/mobile.webp')
    expect(html).toContain('/download/character-purple.svg')
    expect(html).toContain('/download/character-teal.svg')
    expect(html).toContain('/download/character-red.svg')
    expect(html).toContain('/download/character-blue.svg')
    expect(html).not.toContain('/download/character-orange.svg')
    expect(html).not.toContain("Find your chip")
    expect(html.replaceAll('%2F', '/')).toContain('/download/testflight.png')
    expect(html).toContain('iPhone &amp; iPad')
    expect(html).toContain('Public beta')
    expect(html).toContain('href="https://alook.ai/c/invite/nC7ax53lwm"')
    const mobile = html.slice(html.indexOf('id="mobile"'), html.indexOf('aria-labelledby="browser-heading"'))
    expect(mobile).toContain(`href="${IOS_TESTFLIGHT_URL}"`)
    expect(mobile.indexOf(IOS_TESTFLIGHT_URL)).toBeLessThan(mobile.indexOf('id="android"'))
    expect(mobile).not.toContain('href="/c/me"')
    expect(mobile).not.toContain("while Google Play")
    expect(html).toContain('id="macos" open=""')
    expect(html).toContain('id="windows" open=""')
    expect(html).toContain('id="linux" open=""')
    expect(html).toContain("<span>x64 · ARM64</span>")
    expect(html).toContain('href="/c/me"')
    expect(html).toContain('href="https://github.com/alookai/alook/releases"')
  })

  it("hides Linux ARM64 rows and keeps x64 summary badge before an ARM64 release is published", () => {
    const preArm64Installers = DOWNLOAD_TARGETS
      .filter(target => !LINUX_ARM64_TARGET_IDS.has(target.id))
      .map(target => ({ id: target.id, version: "1.0.0", bytes: 1000, url: `https://github.com/alookai/alook/releases/download/v1.0.0/${target.id}` }))
    const html = renderToStaticMarkup(createElement(DownloadPageView, { catalog: { installers: preArm64Installers, unavailable: false } }))
    expect(html).toContain("<span>x64</span>")
    expect(html).not.toContain("<span>x64 · ARM64</span>")
    expect(html).not.toContain("ARM64")
    expect(html).not.toContain("Not available right now")
  })

  it("keeps browsing/release fallbacks and store links when the catalog cannot load", () => {
    const html = renderToStaticMarkup(createElement(DownloadPageView, { catalog: { installers: [], unavailable: true } }))
    expect(html).toContain("We couldn&#x27;t load the download list.")
    expect(html.match(/Not available right now/g)).toHaveLength(8)
    const { window } = new JSDOM(html)
    try {
      expectStoreDestinations(window.document)
    } finally {
      window.close()
    }
    expect(html).not.toContain("/releases/download/")
    expect(html).toContain('href="/c/me"')
  })

  // Subpages now share the home page's bar (QA #14): no separate "Back to home"
  // link; the logo goes home and Get started leads to sign-in.
  it.each(["/contact", "/download"])("shares the home page's marketing bar and real navigation: %s", currentPath => {
    const html = renderToStaticMarkup(createElement(PublicSiteHeader, { currentPath }))
    expect(html).toContain('aria-label="Alook home"')
    expect(html).toContain('aria-label="Site navigation"')
    expect(html).toContain('href="/download"')
    expect(html).toContain('href="/contact"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('class="marketing-nav')
    expect(html).toContain('href="/sign-in"')
  })
})

it.each(["red", "purple", "teal", "blue"])("paints the real %s logo expression in the download asset", color => {
  const svg = { red: redCharacter, purple: purpleCharacter, teal: tealCharacter, blue: blueCharacter }[color]
  expect(svg).toMatch(/data-part="expression"\s+opacity="1"/)
  expect(svg).not.toMatch(/opacity="0"/)
})
