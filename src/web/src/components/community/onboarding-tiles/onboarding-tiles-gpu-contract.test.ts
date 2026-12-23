import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const DIR = path.dirname(fileURLToPath(import.meta.url))
const CSS_PATH = path.join(DIR, "onboarding-tiles.module.css")
const CONNECT_TILE_PATH = path.join(DIR, "connect-tile.tsx")
const TILE_DEFS_PATH = path.join(DIR, "tile-defs.tsx")

const MASTER_PERIOD_SECONDS = 6

const DISALLOWED_KEYFRAME_PROPS = [
  "height",
  "width",
  "min-height",
  "max-height",
  "padding",
  "margin",
  "inset",
  "top",
  "left",
  "right",
  "bottom",
  "filter",
  "backdrop-filter",
  "box-shadow",
  "stroke-dashoffset",
  "stroke-dasharray",
] as const

function extractKeyframeBlocks(css: string): Array<{ name: string; body: string }> {
  const blocks: Array<{ name: string; body: string }> = []
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g
  let match: RegExpExecArray | null
  while ((match = re.exec(css)) !== null) {
    const name = match[1]!
    let depth = 1
    let idx = re.lastIndex
    const start = idx
    while (idx < css.length && depth > 0) {
      if (css[idx] === "{") depth++
      else if (css[idx] === "}") depth--
      idx++
    }
    blocks.push({ name, body: css.slice(start, idx - 1) })
  }
  return blocks
}

function parseKeyframeStops(body: string): Map<string, string> {
  const stops = new Map<string, string>()
  const re = /([^{}]+)\{([^{}]+)\}/g
  let match: RegExpExecArray | null
  while ((match = re.exec(body)) !== null) {
    const selectors = match[1]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const decls = match[2]!.replace(/\s+/g, " ").trim()
    for (const sel of selectors) {
      stops.set(sel, decls)
    }
  }
  return stops
}

function isFullTurnOrbitPair(start: string, end: string): boolean {
  return (
    (start === "transform: rotate(0deg);" && (end === "transform: rotate(360deg);" || end === "transform: rotate(-360deg);"))
  )
}

describe("onboarding-tiles pure-GPU, seamless-loop & landing-budget CSS contract", () => {
  const rawCss = readFileSync(CSS_PATH, "utf8")
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "")

  it("animates only GPU-composited transform and opacity inside every @keyframes block", () => {
    const keyframes = extractKeyframeBlocks(css)
    expect(keyframes.length).toBeGreaterThanOrEqual(15)

    for (const { name, body } of keyframes) {
      const propMatches = [...body.matchAll(/([a-z-]+)\s*:/gi)].map((m) => m[1]!.toLowerCase())
      expect(propMatches.length, `@keyframes ${name} should declare properties`).toBeGreaterThan(0)
      for (const prop of propMatches) {
        expect(
          prop === "transform" || prop === "opacity",
          `@keyframes ${name} must animate only transform/opacity, found "${prop}"`,
        ).toBe(true)
        expect(DISALLOWED_KEYFRAME_PROPS).not.toContain(prop)
      }
    }
  })

  it("enforces seamless head-to-tail continuity (0% === 100% or full 360deg turn) on every @keyframes", () => {
    const keyframes = extractKeyframeBlocks(css)
    expect(keyframes.length).toBeGreaterThanOrEqual(15)

    for (const { name, body } of keyframes) {
      const stops = parseKeyframeStops(body)
      const start = stops.get("0%")
      const end = stops.get("100%")
      expect(start, `@keyframes ${name} must define a 0% stop`).toBeTruthy()
      expect(end, `@keyframes ${name} must define a 100% stop`).toBeTruthy()
      const seamless = start === end || isFullTurnOrbitPair(start!, end!)
      expect(
        seamless,
        `@keyframes ${name} 0% ("${start}") and 100% ("${end}") must match seamlessly`,
      ).toBe(true)
    }
  })

  it("uses harmonic periods dividing the 6s master loop and never uses forwards/both fill-mode", () => {
    expect(css).not.toMatch(/animation-fill-mode\s*:\s*(?:forwards|both)\b/i)
    const animationLines = css.split("\n").filter((line) => /\banimation\s*:/.test(line) && !/animation\s*:\s*none\b/.test(line))
    expect(animationLines.length).toBeGreaterThanOrEqual(40)

    for (const line of animationLines) {
      expect(line, `Avoid forwards/both fill-mode in "${line.trim()}"`).not.toMatch(/\b(?:forwards|both)\b/i)
      const durMatch = /\banimation\s*:\s*[a-z0-9_-]+\s+([0-9]*\.?[0-9]+)(m?s)\b/i.exec(line)
      expect(durMatch, `Expected explicit animation duration in "${line.trim()}"`).not.toBeNull()
      const seconds = durMatch![2]!.toLowerCase() === "ms" ? Number(durMatch![1]) / 1000 : Number(durMatch![1])
      expect(seconds).toBeGreaterThan(0)
      expect(
        MASTER_PERIOD_SECONDS % seconds,
        `Duration ${seconds}s in "${line.trim()}" must evenly divide ${MASTER_PERIOD_SECONDS}s`,
      ).toBe(0)
    }
  })

  it("scopes every animated rule under .svg and disables all of them under prefers-reduced-motion: reduce", () => {
    const reducedIdx = css.indexOf("@media (prefers-reduced-motion: reduce)")
    expect(reducedIdx).toBeGreaterThan(-1)
    const baseCss = css.slice(0, reducedIdx)
    const reducedCss = css.slice(reducedIdx)

    const ruleRe = /([^{}@]+)\{([^{}]+)\}/g
    let match: RegExpExecArray | null
    let animatedCount = 0
    while ((match = ruleRe.exec(baseCss)) !== null) {
      const selector = match[1]!.trim()
      const body = match[2]!
      if (/\banimation\s*:\s*(?!none\b)/.test(body)) {
        animatedCount += 1
        expect(selector.startsWith(".svg "), `Animated rule "${selector}" must be scoped under .svg`).toBe(true)
      }
    }
    expect(animatedCount).toBeGreaterThanOrEqual(40)
    expect(reducedCss).toMatch(/\.svg\s+\*\s*\{[^}]*animation\s*:\s*none\s*!important/)
    expect(reducedCss).toContain(".svg [data-ot-anim]")
    expect(reducedCss).toContain('.svg [data-ot-rm="hide"]')
  })

  it("never imports onboarding-tiles.module.css from landing-scanned connect-tile.tsx or tile-defs.tsx", () => {
    const connectSrc = readFileSync(CONNECT_TILE_PATH, "utf8")
    const defsSrc = readFileSync(TILE_DEFS_PATH, "utf8")
    expect(connectSrc).not.toContain("onboarding-tiles.module.css")
    expect(defsSrc).not.toContain("onboarding-tiles.module.css")
    expect(defsSrc).not.toMatch(/\bclassName="(?!ot-art)/)
  })
})
