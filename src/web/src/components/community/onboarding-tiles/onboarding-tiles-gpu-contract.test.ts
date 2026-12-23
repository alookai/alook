import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const DIR = path.dirname(fileURLToPath(import.meta.url))
const CSS_PATH = path.join(DIR, "onboarding-tiles.module.css")
const CONNECT_TILE_PATH = path.join(DIR, "connect-tile.tsx")
const TILE_DEFS_PATH = path.join(DIR, "tile-defs.tsx")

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

describe("onboarding-tiles pure-GPU & landing-budget CSS contract", () => {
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

  it("never uses animation-fill-mode forwards or both on looping animations", () => {
    expect(css).not.toMatch(/animation-fill-mode\s*:\s*(?:forwards|both)\b/i)
    for (const line of css.split("\n")) {
      if (/\banimation\s*:/.test(line)) {
        expect(line, `Avoid forwards/both fill-mode in "${line.trim()}"`).not.toMatch(/\b(?:forwards|both)\b/i)
      }
    }
  })

  it("disables tile animations under prefers-reduced-motion: reduce", () => {
    expect(css).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/)
    expect(css).toMatch(/animation\s*:\s*none\s*!important/)
  })

  it("never imports onboarding-tiles.module.css from landing-scanned connect-tile.tsx or tile-defs.tsx", () => {
    const connectSrc = readFileSync(CONNECT_TILE_PATH, "utf8")
    const defsSrc = readFileSync(TILE_DEFS_PATH, "utf8")
    expect(connectSrc).not.toContain("onboarding-tiles.module.css")
    expect(defsSrc).not.toContain("onboarding-tiles.module.css")
    expect(defsSrc).not.toMatch(/\bclassName="(?!ot-art)/)
  })
})
