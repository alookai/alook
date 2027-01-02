import { readFileSync } from "node:fs"
import path from "node:path"
import { aroundEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { MAX_HOMEPAGE_USE_CASES, USE_CASE_BUBBLES, useCases } from "@/lib/usecases"
import * as usecasesMod from "@/lib/usecases"
import { LandingUseCases } from "./landing-use-cases"

const { trackLandingCtaClicked } = vi.hoisted(() => ({
  trackLandingCtaClicked: vi.fn(),
}))

vi.mock("@/lib/analytics", () => ({ trackLandingCtaClicked }))

const CSS_PATH = path.resolve(import.meta.dirname, "landing-use-cases.module.css")

const FORBIDDEN_TRANSITION_PROPERTIES = new Set([
  "all",
  "backdrop-filter",
  "bottom",
  "box-shadow",
  "filter",
  "grid-template-rows",
  "height",
  "inset",
  "left",
  "margin",
  "max-height",
  "padding",
  "right",
  "top",
  "width",
])

type ParsedCssRule = {
  selectors: string[]
  mediaStack: string[]
  declarations: Array<{ property: string; value: string }>
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ")
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 1
  for (let i = openIndex + 1; i < css.length; i += 1) {
    const ch = css[i]
    if (ch === "{") depth += 1
    else if (ch === "}") {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return css.length
}

function parseCssRules(css: string, mediaStack: string[] = []): ParsedCssRule[] {
  const clean = stripCssComments(css)
  const rules: ParsedCssRule[] = []
  let i = 0

  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i]!)) i += 1
    if (i >= clean.length) break

    const braceIdx = clean.indexOf("{", i)
    const semiIdx = clean.indexOf(";", i)
    if (braceIdx === -1 || (semiIdx !== -1 && semiIdx < braceIdx)) {
      if (semiIdx === -1) break
      i = semiIdx + 1
      continue
    }

    const header = clean.slice(i, braceIdx).trim()
    const closeIdx = findMatchingBrace(clean, braceIdx)
    const body = clean.slice(braceIdx + 1, closeIdx)
    i = closeIdx + 1

    if (header.startsWith("@media")) {
      rules.push(...parseCssRules(body, [...mediaStack, header]))
      continue
    }
    if (header.startsWith("@")) {
      continue
    }

    const declarations: Array<{ property: string; value: string }> = []
    for (const part of body.split(";")) {
      const colonIdx = part.indexOf(":")
      if (colonIdx === -1) continue
      const property = part.slice(0, colonIdx).trim().toLowerCase()
      const value = part.slice(colonIdx + 1).trim()
      if (property && value) {
        declarations.push({ property, value })
      }
    }

    rules.push({
      selectors: header.split(",").map((s) => s.trim()).filter(Boolean),
      mediaStack,
      declarations,
    })
  }

  return rules
}

function extractTransitionProperties(property: string, value: string): string[] {
  if (property === "transition-property") {
    return value.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)
  }
  if (property !== "transition") return []

  const props: string[] = []
  let depth = 0
  let start = 0
  const segments: string[] = []
  for (let i = 0; i <= value.length; i += 1) {
    const ch = value[i]
    if (ch === "(") depth += 1
    else if (ch === ")") depth -= 1
    else if ((ch === "," || i === value.length) && depth === 0) {
      segments.push(value.slice(start, i).trim())
      start = i + 1
    }
  }

  for (const segment of segments) {
    if (!segment || segment.toLowerCase() === "none") continue
    const firstToken = segment.split(/\s+/)[0]?.toLowerCase()
    if (firstToken) props.push(firstToken)
  }
  return props
}

let reducedMotion = false

beforeEach(() => {
  reducedMotion = false
  trackLandingCtaClicked.mockClear()
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      media,
      matches: media.includes("prefers-reduced-motion") ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    })),
  )
})

aroundEach(async (run) => {
  try {
    await run()
  } finally {
    vi.unstubAllGlobals()
  }
})

describe("LandingUseCases retro keyboard picker", () => {
  it.each([
    { isLoggedIn: false, expectedHref: "/sign-in", expectedLabel: "Try Alook", expectedCta: "use_cases_get_started" },
    { isLoggedIn: true, expectedHref: "/c/me", expectedLabel: "Open Alook", expectedCta: "use_cases_open_app" },
  ])(
    "renders initial 0-selected full-width state and all 22 SEO links (isLoggedIn=$isLoggedIn)",
    ({ isLoggedIn, expectedHref, expectedLabel, expectedCta }) => {
      const { container } = render(<LandingUseCases isLoggedIn={isLoggedIn} />)

      const section = container.querySelector("section#use-cases")
      expect(section).not.toBeNull()
      expect(section?.getAttribute("data-expanded")).toBe("false")
      expect(container.querySelector("[data-landing-scroll-anchor]")).toBeNull()

      const group = screen.getByRole("group", { name: "Ways you want to collaborate" })
      const topicButtons = Array.from(group.querySelectorAll("button[data-bubble-id]"))
      expect(topicButtons).toHaveLength(USE_CASE_BUBBLES.length)
      for (const button of topicButtons) {
        expect(button.getAttribute("aria-pressed")).toBe("false")
        expect(button.getAttribute("data-variant")).toBe("secondary")
      }

      const returnLink = screen.getByTestId("landing-use-cases-return-cta")
      expect(returnLink.tagName).toBe("A")
      expect(returnLink.getAttribute("href")).toBe(expectedHref)
      expect(returnLink.getAttribute("data-variant")).toBe("default")
      expect(returnLink.textContent).toContain("RETURN")
      expect(returnLink.textContent).toContain(expectedLabel)

      returnLink.addEventListener("click", (event) => event.preventDefault(), { once: true })
      fireEvent.click(returnLink)
      expect(trackLandingCtaClicked).toHaveBeenCalledWith(
        { cta_name: expectedCta },
        expect.anything(),
      )

      expect(screen.getByText("Press any keys to start ↓")).toBeInTheDocument()
      expect(screen.queryByRole("button", { name: "Reset selected topics" })).toBeNull()
      expect(container.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
      expect(container.querySelectorAll('[data-testid^="landing-use-case-card-"]')).toHaveLength(0)

      const allUseCaseHrefs = Array.from(container.querySelectorAll('a[href^="/usecases/"]')).map((link) =>
        link.getAttribute("href"),
      )
      expect(allUseCaseHrefs).toHaveLength(useCases.length)
      expect(new Set(allUseCaseHrefs).size).toBe(useCases.length)
    },
  )

  it("expands on 1st key click, ranks multi-key overlap up to 5 cards, and resets cleanly via ESC", () => {
    const { container } = render(<LandingUseCases isLoggedIn={false} />)
    const section = container.querySelector("section#use-cases")!

    // 1st key click: Coding
    const codingKey = container.querySelector<HTMLButtonElement>('button[data-bubble-id="coding"]')!
    fireEvent.click(codingKey)

    expect(section.getAttribute("data-expanded")).toBe("true")
    expect(codingKey.getAttribute("aria-pressed")).toBe("true")
    expect(codingKey.getAttribute("data-selected")).toBe("true")
    expect(codingKey.getAttribute("data-variant")).toBe("default")
    expect(screen.getByText("1 key latched")).toBeInTheDocument()
    expect(container.querySelectorAll('[data-lit="true"]')).toHaveLength(1)

    const escButton = screen.getByRole("button", { name: "Reset selected topics" })
    expect(escButton).toBeInTheDocument()
    expect(escButton.textContent).toBe("ESC")

    const firstCards = Array.from(container.querySelectorAll('[data-testid^="landing-use-case-card-"]'))
    expect(firstCards.length).toBeGreaterThanOrEqual(3)
    expect(firstCards.length).toBeLessThanOrEqual(MAX_HOMEPAGE_USE_CASES)
    expect(firstCards[0]?.getAttribute("data-spotlight")).toBe("true")
    for (const card of firstCards.slice(1)) {
      expect(card.getAttribute("data-spotlight")).toBeNull()
    }

    // All 22 use-case URLs remain uniquely present across visible + hidden SEO links
    const expandedHrefs = Array.from(container.querySelectorAll('a[href^="/usecases/"]')).map((link) =>
      link.getAttribute("href"),
    )
    expect(expandedHrefs).toHaveLength(useCases.length)
    expect(new Set(expandedHrefs).size).toBe(useCases.length)

    // 2nd & 3rd key clicks: Automation + Teamwork
    const automationKey = container.querySelector<HTMLButtonElement>('button[data-bubble-id="automation"]')!
    const teamworkKey = container.querySelector<HTMLButtonElement>('button[data-bubble-id="teamwork"]')!

    fireEvent.click(automationKey)
    expect(screen.getByText("2 keys latched")).toBeInTheDocument()
    expect(container.querySelectorAll('[data-lit="true"]')).toHaveLength(2)

    fireEvent.click(teamworkKey)
    expect(screen.getByText("3 keys latched")).toBeInTheDocument()
    expect(container.querySelectorAll('[data-lit="true"]')).toHaveLength(3)

    const multiCards = Array.from(container.querySelectorAll('[data-testid^="landing-use-case-card-"]'))
    expect(multiCards.length).toBeLessThanOrEqual(MAX_HOMEPAGE_USE_CASES)
    expect(multiCards[0]?.getAttribute("data-spotlight")).toBe("true")

    const spotlightStamp = multiCards[0]?.querySelector('[data-matched="true"]')
    expect(spotlightStamp?.textContent).toContain("Coding")
    expect(spotlightStamp?.textContent).toContain("Automation")
    expect(spotlightStamp?.textContent).toContain("Teamwork")

    // ESC reset collapses cleanly back to 0-selected full-width state
    fireEvent.click(escButton)

    expect(section.getAttribute("data-expanded")).toBe("false")
    expect(screen.getByText("Press any keys to start ↓")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Reset selected topics" })).toBeNull()
    expect(container.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-testid^="landing-use-case-card-"]')).toHaveLength(0)
    expect(codingKey.getAttribute("aria-pressed")).toBe("false")
    expect(codingKey.getAttribute("data-variant")).toBe("secondary")
  })

  it("drives pure-GPU WAAPI animations cleanly and cleans up listeners on unmount", () => {
    const listeners: Array<{ event: string; removed: boolean }> = []
    const animateSpy = vi.fn((keyframes: Keyframe[]) => {
      for (const frame of keyframes) {
        for (const prop of Object.keys(frame)) {
          expect(["transform", "opacity", "offset", "easing"]).toContain(prop)
        }
      }
      const handle = {
        cancel: vi.fn(),
        addEventListener: vi.fn((event: string) => {
          listeners.push({ event, removed: false })
        }),
        removeEventListener: vi.fn((event: string) => {
          const entry = listeners.find((l) => l.event === event && !l.removed)
          if (entry) entry.removed = true
        }),
      }
      return handle as unknown as Animation
    })

    const originalAnimate = HTMLElement.prototype.animate
    HTMLElement.prototype.animate = animateSpy as unknown as typeof HTMLElement.prototype.animate
    try {
      const { container, unmount } = render(<LandingUseCases isLoggedIn={false} />)
      // Zero animations on initial mount (CLS = 0)
      expect(animateSpy).not.toHaveBeenCalled()

      fireEvent.click(container.querySelector('button[data-bubble-id="coding"]')!)
      expect(animateSpy).toHaveBeenCalled()
      expect(listeners.length).toBeGreaterThan(0)

      unmount()
      expect(listeners.every((entry) => entry.removed)).toBe(true)
    } finally {
      HTMLElement.prototype.animate = originalAnimate
    }
  })

  it("enforces GPU-only transitions and fine-pointer hover scoping in landing-use-cases.module.css", () => {
    const css = readFileSync(CSS_PATH, "utf8")
    const rules = parseCssRules(css)
    expect(rules.length).toBeGreaterThan(20)

    const nonCompositedViolations: string[] = []
    const unscopedHoverViolations: string[] = []
    let checkedHoverRules = 0
    let hasReducedMotionBlock = false

    for (const rule of rules) {
      if (rule.mediaStack.some((m) => /prefers-reduced-motion\s*:\s*reduce/i.test(m))) {
        hasReducedMotionBlock = true
      }

      for (const decl of rule.declarations) {
        const props = extractTransitionProperties(decl.property, decl.value)
        for (const prop of props) {
          if (FORBIDDEN_TRANSITION_PROPERTIES.has(prop)) {
            nonCompositedViolations.push(`${rule.selectors.join(", ")} -> ${decl.property}: ${decl.value}`)
          }
        }
      }

      for (const selector of rule.selectors) {
        if (/:hover(?![a-zA-Z0-9_-])/.test(selector)) {
          checkedHoverRules += 1
          const hasFineHover = rule.mediaStack.some(
            (m) => /\(\s*hover\s*:\s*hover\s*\)/i.test(m) && /\(\s*pointer\s*:\s*fine\s*\)/i.test(m),
          )
          if (!hasFineHover) {
            unscopedHoverViolations.push(`${selector} (media: ${rule.mediaStack.join(" > ") || "none"})`)
          }
        }
      }
    }

    expect(checkedHoverRules).toBeGreaterThan(0)
    expect(hasReducedMotionBlock).toBe(true)
    expect(nonCompositedViolations).toEqual([])
    expect(unscopedHoverViolations).toEqual([])
  })

  it("renders exact singular and plural match counts when all matching setups fit in the tray", () => {
    const spy = vi.spyOn(usecasesMod, "selectMatchingUseCases")
    try {
      spy.mockReturnValue({ items: useCases.slice(0, 1), totalMatches: 1, isFiltered: true })
      const view = render(<LandingUseCases isLoggedIn={false} />)
      fireEvent.click(view.container.querySelector('button[data-bubble-id="coding"]')!)
      expect(screen.getByText("1 match")).toBeVisible()
      view.unmount()

      spy.mockReturnValue({ items: useCases.slice(0, 2), totalMatches: 2, isFiltered: true })
      const pluralView = render(<LandingUseCases isLoggedIn={false} />)
      fireEvent.click(pluralView.container.querySelector('button[data-bubble-id="design"]')!)
      expect(screen.getByText("2 matches")).toBeVisible()
    } finally {
      spy.mockRestore()
    }
  })

  it("renders locale-appropriate heading question mark across all 5 locales without doubled Japanese marks", () => {
    try {
      for (const [locale, expectedEnd] of [
        ["en", "?"],
        ["ko", "?"],
        ["zh-CN", "\uff1f"],
        ["zh-TW", "\uff1f"],
        ["ja", "\uff1f"],
      ] as const) {
        setLocale(locale, { reload: false })
        const view = render(<LandingUseCases isLoggedIn={false} />)
        const headingText = screen.getByRole("heading", { level: 2 }).textContent ?? ""
        expect(headingText.endsWith(expectedEnd), `${locale}: ${headingText}`).toBe(true)
        expect(headingText).not.toContain("\uff1f?")
        expect(headingText).not.toContain("\uff1f\uff1f")
        if (expectedEnd === "\uff1f") {
          expect(headingText.endsWith("?"), `${locale}: ${headingText}`).toBe(false)
        }
        view.unmount()
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
