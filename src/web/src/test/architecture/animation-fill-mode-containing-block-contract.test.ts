import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  type CssDeclaration,
  findClose,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
} from "./css-scan-utils"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const CONTAINING_BLOCK_PROPS = new Set([
  "transform",
  "translate",
  "scale",
  "rotate",
  "filter",
  "backdrop-filter",
  "-webkit-backdrop-filter",
  "perspective",
])

const ANIMATION_KEYWORDS = new Set([
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "running",
  "paused",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "linear",
  "step-start",
  "step-end",
  "none",
  "forwards",
  "backwards",
  "both",
  "infinite",
  "auto",
  "initial",
  "inherit",
  "unset",
  "revert",
])

const EXIT_SELECTOR_RE = /\[data-(?:closed|ending-style)(?:[=\]]|$)|\[data-(?:[a-z-]+-)?state=["']?(?:closed|closing|exiting|out)["']?\]/i

interface ParsedKeyframe {
  name: string
  hasContainingBlockProp: boolean
  hasExplicitFinalStop: boolean
  finalDecls: CssDeclaration[]
}

interface ParsedRule {
  selectors: string[]
  declarations: CssDeclaration[]
}

interface ParsedAnimationSpec {
  name: string | null
  fillMode: string | null
  infinite: boolean
}

const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function listCssFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listCssFiles(full))
    else if (entry.name.endsWith(".css")) out.push(full)
  }
  return out.sort(compareCodePoint)
}

function splitWhitespaceTopLevel(value: string): string[] {
  const tokens: string[] = []
  let start = 0
  scanTopLevel(value, 0, (i, ch) => {
    if (!/\s/.test(ch)) return
    const part = value.slice(start, i).trim()
    if (part) tokens.push(part)
    start = i + 1
  })
  const tail = value.slice(start).trim()
  if (tail) tokens.push(tail)
  return tokens
}

function isZeroLength(token: string): boolean {
  return /^[+-]?(?:0+(?:\.0+)?|\.\s*0+)(?:px|%|rem|em|vw|vh|dvh|svh|lvh|ch|ex|vmin|vmax|cqi|cqb)?$/i.test(token.trim())
}

function isZeroAngle(token: string): boolean {
  return /^[+-]?(?:0+(?:\.0+)?)(?:deg|rad|grad|turn)?$/i.test(token.trim())
}

function isUnitNumberOrPercent(token: string): boolean {
  const t = token.trim()
  return /^[+-]?1(?:\.0+)?$/.test(t) || /^[+-]?100(?:\.0+)?%$/.test(t)
}

function parseCssFunction(token: string): { name: string; args: string[] } | null {
  const openIdx = token.indexOf("(")
  if (openIdx <= 0 || !token.endsWith(")")) return null
  const name = token.slice(0, openIdx).trim().toLowerCase()
  const inner = token.slice(openIdx + 1, -1).trim()
  return { name, args: inner ? splitTopLevel(inner, ",") : [] }
}

function isIdentityTransformToken(token: string): boolean {
  const fn = parseCssFunction(token)
  if (!fn) return false
  const { name, args } = fn
  if (name === "translate" || name === "translatex" || name === "translatey" || name === "translatez" || name === "translate3d") {
    return args.length > 0 && args.every(isZeroLength)
  }
  if (name === "scale" || name === "scalex" || name === "scaley" || name === "scalez" || name === "scale3d") {
    return args.length > 0 && args.every(isUnitNumberOrPercent)
  }
  if (name === "rotate" || name === "rotatex" || name === "rotatey" || name === "rotatez") {
    return args.length === 1 && isZeroAngle(args[0]!)
  }
  if (name === "rotate3d") {
    return args.length === 4 && isZeroAngle(args[3]!)
  }
  if (name === "skew" || name === "skewx" || name === "skewy") {
    return args.length > 0 && args.every(isZeroAngle)
  }
  if (name === "matrix" && args.length === 6) {
    return isUnitNumberOrPercent(args[0]!)
      && isZeroLength(args[1]!)
      && isZeroLength(args[2]!)
      && isUnitNumberOrPercent(args[3]!)
      && isZeroLength(args[4]!)
      && isZeroLength(args[5]!)
  }
  return false
}

function isIdentityFilterToken(token: string): boolean {
  const fn = parseCssFunction(token)
  if (!fn) return false
  const { name, args } = fn
  if (args.length !== 1) return false
  if (name === "blur") return isZeroLength(args[0]!)
  if (name === "hue-rotate") return isZeroAngle(args[0]!)
  if (name === "grayscale" || name === "sepia" || name === "invert") return isZeroLength(args[0]!)
  if (name === "brightness" || name === "contrast" || name === "opacity" || name === "saturate") {
    return isUnitNumberOrPercent(args[0]!)
  }
  return false
}

function isIdentityContainingBlockDecl(decl: CssDeclaration): boolean {
  const val = decl.value.trim().toLowerCase()
  if (val === "none") return true
  const tokens = splitWhitespaceTopLevel(val)
  if (tokens.length === 0) return false
  switch (decl.property) {
    case "transform":
      return tokens.every(isIdentityTransformToken)
    case "translate":
      return tokens.every(isZeroLength)
    case "scale":
      return tokens.every(isUnitNumberOrPercent)
    case "rotate":
      return isZeroAngle(tokens.at(-1)!)
    case "filter":
    case "backdrop-filter":
    case "-webkit-backdrop-filter":
      return tokens.every(isIdentityFilterToken)
    case "perspective":
      return false
    default:
      return false
  }
}

function parseKeyframesBlock(name: string, body: string): ParsedKeyframe {
  let hasContainingBlockProp = false
  let hasExplicitFinalStop = false
  const finalDecls: CssDeclaration[] = []

  let i = 0
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) i += 1
    if (i >= body.length) break
    const braceIdx = scanTopLevel(body, i, (_idx, ch) => (ch === "{" ? -1 : undefined))
    if (braceIdx >= body.length) break
    const stopHeader = body.slice(i, braceIdx).trim()
    const closeIdx = findClose(body, braceIdx, "{", "}")
    const decls = parseCssDecls(body.slice(braceIdx + 1, closeIdx - 1))
    i = closeIdx

    if (decls.some((d) => CONTAINING_BLOCK_PROPS.has(d.property))) {
      hasContainingBlockProp = true
    }
    const stops = splitTopLevel(stopHeader, ",").map((s) => s.toLowerCase())
    if (stops.some((s) => s === "to" || s === "100%")) {
      hasExplicitFinalStop = true
      finalDecls.push(...decls)
    }
  }

  return { name, hasContainingBlockProp, hasExplicitFinalStop, finalDecls }
}

function parseCss(cssText: string): { keyframes: Map<string, ParsedKeyframe>; rules: ParsedRule[] } {
  const stripped = stripCssComments(cssText)
  const keyframes = new Map<string, ParsedKeyframe>()
  const rules: ParsedRule[] = []

  function walk(body: string, parentSelectors: string[]): void {
    let i = 0
    let declBuf = ""
    const flush = () => {
      if (!declBuf.trim() || parentSelectors.length === 0) {
        declBuf = ""
        return
      }
      const declarations = parseCssDecls(declBuf)
      declBuf = ""
      if (declarations.length > 0) rules.push({ selectors: parentSelectors, declarations })
    }

    while (i < body.length) {
      while (i < body.length && /\s/.test(body[i]!)) i += 1
      if (i >= body.length) break
      const endIdx = scanTopLevel(body, i, (_idx, ch) => (ch === "{" || ch === ";" ? -1 : undefined))
      const segment = body.slice(i, endIdx).trim()
      if (endIdx >= body.length || body[endIdx] === ";") {
        if (segment && !segment.startsWith("@")) declBuf += `${segment};`
        i = endIdx + 1
        continue
      }

      const closeIdx = findClose(body, endIdx, "{", "}")
      const inner = body.slice(endIdx + 1, closeIdx - 1)
      i = closeIdx

      const kfMatch = /^@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(segment)
      if (kfMatch) {
        const kfName = kfMatch[1]!.replace(/^["']|["']$/g, "")
        keyframes.set(kfName, parseKeyframesBlock(kfName, inner))
        continue
      }
      if (segment.startsWith("@")) {
        if (/^@(?:media|supports|layer|container|starting-style)\b/i.test(segment)) {
          walk(inner, parentSelectors)
        }
        continue
      }

      const rawSelectors = splitTopLevel(segment, ",")
      const nextSelectors = parentSelectors.length === 0
        ? rawSelectors
        : parentSelectors.flatMap((parent) =>
            rawSelectors.map((sel) => (sel.includes("&") ? sel.replaceAll("&", parent) : `${parent} ${sel}`)),
          )
      walk(inner, nextSelectors)
    }
    flush()
  }

  walk(stripped, [])
  return { keyframes, rules }
}

function parseAnimationShorthandItem(item: string): ParsedAnimationSpec {
  const tokens = splitWhitespaceTopLevel(item)
  let fillMode: string | null = null
  let infinite = false
  let name: string | null = null

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === "forwards" || lower === "backwards" || lower === "both" || lower === "none") {
      if (lower !== "none") fillMode = lower
      continue
    }
    if (lower === "infinite") {
      infinite = true
      continue
    }
    if (ANIMATION_KEYWORDS.has(lower)) continue
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:m?s)?$/i.test(token)) continue
    if (token.includes("(")) continue
    name = token.replace(/^["']|["']$/g, "")
  }

  return { name, fillMode, infinite }
}

function extractRuleAnimations(decls: CssDeclaration[]): ParsedAnimationSpec[] {
  let specs: ParsedAnimationSpec[] = []
  let overrideNames: string[] | null = null
  let overrideFillModes: string[] | null = null
  let overrideIterations: string[] | null = null

  for (const decl of decls) {
    if (decl.property === "animation") {
      if (decl.value.trim().toLowerCase() === "none") {
        specs = []
      } else {
        specs = splitTopLevel(decl.value, ",").map(parseAnimationShorthandItem)
      }
      overrideNames = null
      overrideFillModes = null
      overrideIterations = null
    } else if (decl.property === "animation-name") {
      overrideNames = splitTopLevel(decl.value, ",").map((s) => s.replace(/^["']|["']$/g, ""))
    } else if (decl.property === "animation-fill-mode") {
      overrideFillModes = splitTopLevel(decl.value, ",").map((s) => s.toLowerCase())
    } else if (decl.property === "animation-iteration-count") {
      overrideIterations = splitTopLevel(decl.value, ",").map((s) => s.toLowerCase())
    }
  }

  const count = Math.max(
    specs.length,
    overrideNames?.length ?? 0,
    overrideFillModes?.length ?? 0,
  )
  if (count === 0) return []

  const merged: ParsedAnimationSpec[] = []
  for (let idx = 0; idx < count; idx += 1) {
    const base = specs[idx] ?? { name: null, fillMode: null, infinite: false }
    const name = overrideNames ? overrideNames[idx % overrideNames.length]! : base.name
    const fillMode = overrideFillModes ? overrideFillModes[idx % overrideFillModes.length]! : base.fillMode
    const iter = overrideIterations ? overrideIterations[idx % overrideIterations.length]! : null
    merged.push({
      name: name && name.toLowerCase() !== "none" ? name : null,
      fillMode,
      infinite: iter !== null ? iter === "infinite" : base.infinite,
    })
  }
  return merged
}

function keyframeRetainsIdentityContainingBlock(kf: ParsedKeyframe): boolean {
  if (!kf.hasContainingBlockProp) return false
  if (!kf.hasExplicitFinalStop) return true

  const isHiddenFinal = kf.finalDecls.some(
    (d) =>
      (d.property === "opacity" && isZeroLength(d.value))
      || (d.property === "visibility" && d.value.trim().toLowerCase() === "hidden"),
  )
  if (isHiddenFinal) return false

  const finalContainingDecls = kf.finalDecls.filter((d) => CONTAINING_BLOCK_PROPS.has(d.property))
  if (finalContainingDecls.length === 0) return true
  return finalContainingDecls.every(isIdentityContainingBlockDecl)
}

function auditCssForIdentityFillMode(
  cssText: string,
  fileLabel: string,
  globalKeyframes: ReadonlyMap<string, ParsedKeyframe> = new Map(),
): string[] {
  const { keyframes, rules } = parseCss(cssText)
  const violations: string[] = []

  for (const rule of rules) {
    const nonExitSelectors = rule.selectors.filter((sel) => !EXIT_SELECTOR_RE.test(sel))
    if (nonExitSelectors.length === 0) continue

    for (const anim of extractRuleAnimations(rule.declarations)) {
      if (anim.infinite || !anim.name) continue
      if (anim.fillMode !== "forwards" && anim.fillMode !== "both") continue
      const kf = keyframes.get(anim.name) ?? globalKeyframes.get(anim.name)
      if (!kf) continue
      if (keyframeRetainsIdentityContainingBlock(kf)) {
        violations.push(`${fileLabel} :: ${nonExitSelectors.join(", ")} :: ${anim.name} (fill-mode: ${anim.fillMode})`)
      }
    }
  }
  return violations
}

describe("CSS animation fill-mode containing-block static contract", () => {
  it("forbids forwards/both fill-mode on non-exit animations whose final frame has identity transform/filter/backdrop-filter/perspective", () => {
    const cssFiles = listCssFiles(SRC_ROOT)
    const globalKeyframes = new Map<string, ParsedKeyframe>()
    const contents = cssFiles.map((filePath) => {
      const text = readFileSync(filePath, "utf8")
      const { keyframes } = parseCss(text)
      for (const [name, kf] of keyframes) globalKeyframes.set(name, kf)
      return {
        label: `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`,
        text,
      }
    })

    const violations: string[] = []
    for (const { label, text } of contents) {
      violations.push(...auditCssForIdentityFillMode(text, label, globalKeyframes))
    }
    expect(violations).toEqual([])
  })

  it("rejects non-exit forwards/both rules with explicit or implicit identity final frames in negative fixtures", () => {
    const badCss = `
      @keyframes sheet-in {
        from { transform: translate3d(100%, 0, 0); }
        to { transform: translate3d(0, 0, 0); }
      }
      @keyframes blur-in {
        0% { opacity: 0; filter: blur(6px); transform: scale(0.95); }
        100% { opacity: 1; filter: blur(0px); transform: scale(1); }
      }
      @keyframes implicit-to-in {
        from { opacity: 0; transform: translateY(4px); }
      }
      @keyframes backdrop-in {
        from { backdrop-filter: blur(8px); }
        to { backdrop-filter: none; perspective: none; }
      }
      .sheet[data-open] { animation: sheet-in 300ms ease-out both; }
      .card { animation: blur-in 200ms ease-out forwards; }
      .panel { animation: implicit-to-in 180ms ease-out both; }
      .glass { animation-name: backdrop-in; animation-duration: 200ms; animation-fill-mode: forwards; }
    `
    expect(auditCssForIdentityFillMode(badCss, "fixture.css")).toEqual([
      "fixture.css :: .sheet[data-open] :: sheet-in (fill-mode: both)",
      "fixture.css :: .card :: blur-in (fill-mode: forwards)",
      "fixture.css :: .panel :: implicit-to-in (fill-mode: both)",
      "fixture.css :: .glass :: backdrop-in (fill-mode: forwards)",
    ])
  })

  it("allows backwards fill-mode, exit animations, non-identity held final frames, and opacity-only animations", () => {
    const goodCss = `
      @keyframes sheet-in {
        from { transform: translate3d(100%, 0, 0); }
        to { transform: translate3d(0, 0, 0); }
      }
      @keyframes sheet-out {
        from { transform: translate3d(0, 0, 0); }
        to { transform: translate3d(100%, 0, 0); }
      }
      @keyframes tilted-label-in {
        from { opacity: 0; transform: rotate(-3deg) translateY(6px); }
        to { opacity: 1; transform: rotate(-3deg) translateY(0); }
      }
      @keyframes fade-only {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      @keyframes sweep-away {
        0% { opacity: 0.9; transform: scale(0.1); }
        100% { opacity: 0; transform: scale(1); }
      }
      .sheet[data-open] { animation: sheet-in 300ms ease-out backwards; }
      .sheet[data-closed] { animation: sheet-out 240ms ease-out both; }
      .label { animation: tilted-label-in 240ms ease-out forwards; }
      .overlay { animation: fade-only 180ms ease-out both; }
      .sweep { animation: sweep-away 320ms ease-out both; }
    `
    expect(auditCssForIdentityFillMode(goodCss, "fixture.css")).toEqual([])
  })
})
