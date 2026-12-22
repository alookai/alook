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

export function assertStandardHeroLinks(hero: Element, isLoggedIn: boolean) {
  const heroLinks = Array.from(hero.querySelectorAll("a"))
  expect(
    heroLinks.some(
      (link) =>
        link.getAttribute("data-testid") === "hero-download-cta"
        && link.getAttribute("href") === "/download",
    ),
  ).toBe(true)
  expect(
    heroLinks.some(
      (link) =>
        link.getAttribute("data-testid") === "hero-web-cta"
        && link.getAttribute("href") === (isLoggedIn ? "/c/me" : "/sign-in"),
    ),
  ).toBe(true)
  expect(
    heroLinks.some(
      (link) =>
        link.getAttribute("data-testid") === "hero-open-source-link"
        && link.getAttribute("href") === "https://github.com/alookai/alook",
    ),
  ).toBe(true)
}

export function extractTestimonialHandles(doc: Document): string[] {
  return Array.from(doc.querySelectorAll("#testimonials li:not([data-loop-copy]) a")).map(
    (link) => link.getAttribute("href")?.match(/x\.com\/([^/]+)\//)?.[1] ?? "",
  )
}
