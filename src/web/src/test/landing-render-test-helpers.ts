import { createRequire } from "node:module"
import type { ReactElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect } from "vitest"

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string, options?: { url?: string }) => { window: { document: Document; close(): void } }
}

export function withRenderedLandingDocument(
  element: ReactElement,
  url: string,
  run: (doc: Document) => void,
) {
  const dom = new JSDOM(renderToStaticMarkup(element), { url })
  try {
    run(dom.window.document)
  } finally {
    dom.window.close()
  }
}

export function assertSublineWithinWordLimit(subline: string, maxWords = 20) {
  const words = subline
    .replace(/—/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  expect(words.length).toBeLessThanOrEqual(maxWords)
}

export function assertStandardHeroLinks(
  hero: Element,
  isLoggedIn: boolean,
  overrides?: { downloadHref?: string; webHref?: string; webLabel?: string },
) {
  const downloadCta = hero.querySelector('a[data-testid="hero-download-cta"]')
  expect(downloadCta?.getAttribute("href")).toBe(overrides?.downloadHref ?? "/download")
  expect(downloadCta?.textContent).toContain("Download Desktop")

  const webCta = hero.querySelector('a[data-testid="hero-web-cta"]')
  expect(webCta?.getAttribute("href")).toBe(isLoggedIn ? "/c/me" : (overrides?.webHref ?? "/sign-in"))
  expect(webCta?.textContent).toContain(isLoggedIn ? "Open Web App" : (overrides?.webLabel ?? "Use Web"))

  const openSourceLink = hero.querySelector('a[data-testid="hero-open-source-link"]')
  expect(openSourceLink?.getAttribute("href")).toBe("https://github.com/alookai/alook")
  expect(openSourceLink?.getAttribute("target")).toBe("_blank")
  expect(openSourceLink?.getAttribute("rel")).toBe("noopener noreferrer")
  expect(openSourceLink?.textContent).toContain("100% Open Source")

  const workspaceLinks = Array.from(hero.querySelectorAll('a[href="#workspace"]'))
  expect(workspaceLinks.every((link) => link.getAttribute("aria-label") === "Explore what\u2019s below")).toBe(true)
  expect(hero.textContent).not.toContain("See how it works")
}

export function extractTestimonialHandles(doc: Document): string[] {
  return Array.from(doc.querySelectorAll("#testimonials li:not([data-loop-copy]) a")).map(
    (link) => link.getAttribute("href")?.match(/x\.com\/([^/]+)\//)?.[1] ?? "",
  )
}
