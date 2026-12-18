import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  type CssDeclaration,
  findClose,
  listCssFiles,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  splitWhitespaceTopLevel,
  stripCssComments,
} from "./css-scan-utils"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const CONTAINING_BLOCK_PROPS = new Set([
  "transform", "translate", "scale", "rotate",
  "filter", "backdrop-filter", "-webkit-backdrop-filter", "perspective",
])

const ANIMATION_DIRECTIONS = new Set(["normal", "reverse", "alternate", "alternate-reverse"])
const ANIMATION_KEYWORDS = new Set([
  ...ANIMATION_DIRECTIONS,
  "running", "paused", "ease", "ease-in", "ease-out", "ease-in-out", "linear",
  "step-start", "step-end", "none", "forwards", "backwards", "both", "infinite",
  "auto", "initial", "inherit", "unset", "revert",
])

const EXIT_SELECTOR_RE = /\[data-(?:closed|ending-style)(?:[=\]]|$)|\[data-(?:[a-z-]+-)?state=["']?(?:closed|closing|exiting|out)["']?\]/i
const ZERO_LEN_RE = /^[+-]?(?:0+(?:\.0+)?|\.\s*0+)(?:px|%|rem|em|vw|vh|dvh|svh|lvh|ch|ex|vmin|vmax|cqi|cqb)?$/i
const ZERO_ANG_RE = /^[+-]?(?:0+(?:\.0+)?)(?:deg|rad|grad|turn)?$/i
const UNIT_NUM_RE = /^[+-]?(?:1(?:\.0+)?|100(?:\.0+)?%)$/
const MATRIX3D_DIAGONAL = new Set([0, 5, 10, 15])

interface ParsedKeyframe {
  hasContainingBlockProp: boolean
  hasExplicitStartStop: boolean
  hasExplicitFinalStop: boolean
  startDecls: CssDeclaration[]
  finalDecls: CssDeclaration[]
}

interface ParsedRule { selectors: string[]; declarations: CssDeclaration[] }
interface ParsedAnimationSpec { name: string | null; fillMode: string | null; direction: string; iterations: number | "infinite" }

const isZeroLen = (t: string) => ZERO_LEN_RE.test(t.trim())
const isZeroAng = (t: string) => ZERO_ANG_RE.test(t.trim())
const isUnitNum = (t: string) => UNIT_NUM_RE.test(t.trim())

function parseCssFn(token: string): { name: string; args: string[] } | null {
  const open = token.indexOf("(")
  if (open <= 0 || !token.endsWith(")")) return null
  const inner = token.slice(open + 1, -1).trim()
  return { name: token.slice(0, open).trim().toLowerCase(), args: inner ? splitTopLevel(inner, ",") : [] }
}

function isIdentityTransformToken(token: string): boolean {
  const fn = parseCssFn(token)
  if (!fn) return false
  const { name, args } = fn
  if (/^translate(?:[xyz]|3d)?$/.test(name)) return args.length > 0 && args.every(isZeroLen)
  if (/^scale(?:[xyz]|3d)?$/.test(name)) return args.length > 0 && args.every(isUnitNum)
  if (/^rotate[xyz]?$/.test(name)) return args.length === 1 && isZeroAng(args[0]!)
  if (name === "rotate3d") return args.length === 4 && isZeroAng(args[3]!)
  if (/^skew[xy]?$/.test(name)) return args.length > 0 && args.every(isZeroAng)
  if (name === "matrix" && args.length === 6) {
    return isUnitNum(args[0]!) && isZeroLen(args[1]!) && isZeroLen(args[2]!) && isUnitNum(args[3]!) && isZeroLen(args[4]!) && isZeroLen(args[5]!)
  }
  if (name === "matrix3d" && args.length === 16) {
    return args.every((arg, i) => (MATRIX3D_DIAGONAL.has(i) ? isUnitNum(arg) : isZeroLen(arg)))
  }
  return false
}

function isIdentityFilterToken(token: string): boolean {
  const fn = parseCssFn(token)
  if (!fn || fn.args.length !== 1) return false
  const arg = fn.args[0]!
  if (fn.name === "blur" || fn.name === "grayscale" || fn.name === "sepia" || fn.name === "invert") return isZeroLen(arg)
  if (fn.name === "hue-rotate") return isZeroAng(arg)
  if (fn.name === "brightness" || fn.name === "contrast" || fn.name === "opacity" || fn.name === "saturate") return isUnitNum(arg)
  return false
}

function isIdentityContainingBlockDecl(decl: CssDeclaration): boolean {
  const val = decl.value.trim().toLowerCase()
  if (val === "none") return true
  const tokens = splitWhitespaceTopLevel(val)
  if (tokens.length === 0) return false
  if (decl.property === "transform") return tokens.every(isIdentityTransformToken)
  if (decl.property === "translate") return tokens.every(isZeroLen)
  if (decl.property === "scale") return tokens.every(isUnitNum)
  if (decl.property === "rotate") return isZeroAng(tokens.at(-1)!)
  if (decl.property === "filter" || decl.property === "backdrop-filter" || decl.property === "-webkit-backdrop-filter") {
    return tokens.every(isIdentityFilterToken)
  }
  return false
}

function parseKeyframesBlock(body: string): ParsedKeyframe {
  let hasContainingBlockProp = false
  let hasExplicitStartStop = false
  let hasExplicitFinalStop = false
  const startDecls: CssDeclaration[] = []
  const finalDecls: CssDeclaration[] = []

  for (let i = 0; i < body.length; ) {
    while (i < body.length && /\s/.test(body[i]!)) i += 1
    if (i >= body.length) break
    const brace = scanTopLevel(body, i, (_idx, ch) => (ch === "{" ? -1 : undefined))
    if (brace >= body.length) break
    const stops = splitTopLevel(body.slice(i, brace).trim(), ",").map((s) => s.toLowerCase())
    const close = findClose(body, brace, "{", "}")
    const decls = parseCssDecls(body.slice(brace + 1, close - 1))
    i = close
    if (decls.some((d) => CONTAINING_BLOCK_PROPS.has(d.property))) hasContainingBlockProp = true
    if (stops.some((s) => s === "from" || s === "0%")) { hasExplicitStartStop = true; startDecls.push(...decls) }
    if (stops.some((s) => s === "to" || s === "100%")) { hasExplicitFinalStop = true; finalDecls.push(...decls) }
  }

  return { hasContainingBlockProp, hasExplicitStartStop, hasExplicitFinalStop, startDecls, finalDecls }
}

function parseCss(cssText: string): { keyframes: Map<string, ParsedKeyframe>; rules: ParsedRule[] } {
  const keyframes = new Map<string, ParsedKeyframe>()
  const rules: ParsedRule[] = []

  const walk = (body: string, parentSelectors: string[]): void => {
    let declBuf = ""
    const flush = () => {
      if (declBuf.trim() && parentSelectors.length > 0) {
        const declarations = parseCssDecls(declBuf)
        if (declarations.length > 0) rules.push({ selectors: parentSelectors, declarations })
      }
      declBuf = ""
    }

    for (let i = 0; i < body.length; ) {
      while (i < body.length && /\s/.test(body[i]!)) i += 1
      if (i >= body.length) break
      const end = scanTopLevel(body, i, (_idx, ch) => (ch === "{" || ch === ";" ? -1 : undefined))
      const segment = body.slice(i, end).trim()
      if (end >= body.length || body[end] === ";") {
        if (segment && !segment.startsWith("@")) declBuf += `${segment};`
        i = end + 1
        continue
      }

      const close = findClose(body, end, "{", "}")
      const inner = body.slice(end + 1, close - 1)
      i = close

      const kfMatch = /^@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(segment)
      if (kfMatch) { keyframes.set(kfMatch[1]!.replace(/^["']|["']$/g, ""), parseKeyframesBlock(inner)); continue }
      if (/^@utility\b/i.test(segment)) { walk(inner, parentSelectors.length > 0 ? parentSelectors : [segment]); continue }
      if (segment.startsWith("@")) {
        if (/^@(?:media|supports|layer|container|starting-style|scope)\b/i.test(segment)) walk(inner, parentSelectors)
        continue
      }

      const raw = splitTopLevel(segment, ",")
      const next = parentSelectors.length === 0
        ? raw
        : parentSelectors.flatMap((p) => raw.map((s) => (s.includes("&") ? s.replaceAll("&", p) : `${p} ${s}`)))
      walk(inner, next)
    }
    flush()
  }

  walk(stripCssComments(cssText), [])
  return { keyframes, rules }
}

function parseAnimationShorthandItem(item: string): ParsedAnimationSpec {
  let fillMode: string | null = null
  let direction = "normal"
  let iterations: number | "infinite" = 1
  let name: string | null = null

  for (const token of splitWhitespaceTopLevel(item)) {
    const lower = token.toLowerCase()
    if (lower === "forwards" || lower === "backwards" || lower === "both") { fillMode = lower; continue }
    if (ANIMATION_DIRECTIONS.has(lower)) { direction = lower; continue }
    if (lower === "infinite") { iterations = "infinite"; continue }
    if (ANIMATION_KEYWORDS.has(lower) || token.includes("(")) continue
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)m?s$/i.test(token)) continue
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) { iterations = Number(token); continue }
    name = token.replace(/^["']|["']$/g, "")
  }
  return { name, fillMode, direction, iterations }
}

function extractRuleAnimations(decls: CssDeclaration[]): ParsedAnimationSpec[] {
  let specs: ParsedAnimationSpec[] = []
  let names: string[] | null = null
  let fills: string[] | null = null
  let dirs: string[] | null = null
  let iters: string[] | null = null

  for (const d of decls) {
    if (d.property === "animation") {
      specs = d.value.trim().toLowerCase() === "none" ? [] : splitTopLevel(d.value, ",").map(parseAnimationShorthandItem)
      names = fills = dirs = iters = null
    } else if (d.property === "animation-name") names = splitTopLevel(d.value, ",").map((s) => s.replace(/^["']|["']$/g, ""))
    else if (d.property === "animation-fill-mode") fills = splitTopLevel(d.value, ",").map((s) => s.toLowerCase())
    else if (d.property === "animation-direction") dirs = splitTopLevel(d.value, ",").map((s) => s.toLowerCase())
    else if (d.property === "animation-iteration-count") iters = splitTopLevel(d.value, ",").map((s) => s.toLowerCase())
  }

  const count = Math.max(specs.length, names?.length ?? 0, fills?.length ?? 0)
  return Array.from({ length: count }, (_, idx) => {
    const base = specs[idx] ?? { name: null, fillMode: null, direction: "normal", iterations: 1 }
    const rawName = names ? names[idx % names.length]! : base.name
    const rawIter = iters ? iters[idx % iters.length]! : null
    return {
      name: rawName && rawName.toLowerCase() !== "none" ? rawName : null,
      fillMode: fills ? fills[idx % fills.length]! : base.fillMode,
      direction: dirs ? dirs[idx % dirs.length]! : base.direction,
      iterations: rawIter === null ? base.iterations : rawIter === "infinite" ? "infinite" : Number(rawIter) || 1,
    }
  })
}

function heldEndpoint(spec: ParsedAnimationSpec): "start" | "end" {
  const count = typeof spec.iterations === "number" ? spec.iterations : 1
  if (spec.direction === "reverse") return "start"
  if (spec.direction === "alternate") return count % 2 === 0 ? "start" : "end"
  if (spec.direction === "alternate-reverse") return count % 2 === 1 ? "start" : "end"
  return "end"
}

function keyframeRetainsIdentityContainingBlock(kf: ParsedKeyframe, endpoint: "start" | "end"): boolean {
  if (!kf.hasContainingBlockProp) return false
  const hasExplicit = endpoint === "start" ? kf.hasExplicitStartStop : kf.hasExplicitFinalStop
  if (!hasExplicit) return true
  const decls = endpoint === "start" ? kf.startDecls : kf.finalDecls
  const hidden = decls.some(
    (d) => (d.property === "opacity" && isZeroLen(d.value)) || (d.property === "visibility" && d.value.trim().toLowerCase() === "hidden"),
  )
  if (hidden) return false
  const cbDecls = decls.filter((d) => CONTAINING_BLOCK_PROPS.has(d.property))
  return cbDecls.length === 0 || cbDecls.every(isIdentityContainingBlockDecl)
}

function auditCssForIdentityFillMode(
  cssText: string,
  fileLabel: string,
  globalKeyframes: ReadonlyMap<string, ParsedKeyframe> = new Map(),
): string[] {
  const { keyframes, rules } = parseCss(cssText)
  const violations: string[] = []
  for (const rule of rules) {
    const nonExit = rule.selectors.filter((sel) => !EXIT_SELECTOR_RE.test(sel))
    if (nonExit.length === 0) continue
    for (const anim of extractRuleAnimations(rule.declarations)) {
      if (anim.iterations === "infinite" || !anim.name || (anim.fillMode !== "forwards" && anim.fillMode !== "both")) continue
      const kf = keyframes.get(anim.name) ?? globalKeyframes.get(anim.name)
      if (kf && keyframeRetainsIdentityContainingBlock(kf, heldEndpoint(anim))) {
        violations.push(`${fileLabel} :: ${nonExit.join(", ")} :: ${anim.name} (fill-mode: ${anim.fillMode})`)
      }
    }
  }
  return violations
}

describe("CSS animation fill-mode containing-block static contract", () => {
  it("forbids forwards/both fill-mode on non-exit animations whose held frame has identity transform/filter/backdrop-filter/perspective", () => {
    const globalKeyframes = new Map<string, ParsedKeyframe>()
    const files = listCssFiles(SRC_ROOT).map((filePath) => {
      const text = readFileSync(filePath, "utf8")
      for (const [name, kf] of parseCss(text).keyframes) globalKeyframes.set(name, kf)
      return { label: `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`, text }
    })
    expect(files.flatMap(({ label, text }) => auditCssForIdentityFillMode(text, label, globalKeyframes))).toEqual([])
  })

  it("rejects identity forwards/both inside @scope, @media, @utility, multi-animation lists, matrix3d, and reverse directions", () => {
    const badCss = `
      @keyframes sheet-in { from { transform: translate3d(100%, 0, 0); } to { transform: translate3d(0, 0, 0); } }
      @keyframes blur-in { 0% { opacity: 0; filter: blur(6px); transform: scale(0.95); } 100% { opacity: 1; filter: blur(0px); transform: scale(1); } }
      @keyframes implicit-to-in { from { opacity: 0; transform: translateY(4px); } }
      @keyframes backdrop-in { from { backdrop-filter: blur(8px); } to { backdrop-filter: none; perspective: none; } }
      @keyframes m3d-in { from { transform: translate3d(0, 8px, 0); } to { transform: matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1); } }
      @keyframes rev-in { from { opacity: 1; transform: translate3d(0, 0, 0); } to { opacity: 0; transform: translate3d(0, 12px, 0); } }
      @keyframes fade-only { from { opacity: 0; } to { opacity: 1; } }

      @scope (.prose) { .scopedCard { animation: sheet-in 200ms ease-out both; } }
      @media (min-width: 640px) { .mediaCard { animation: blur-in 200ms ease-out forwards; } }
      @utility stagger-bad { animation: implicit-to-in 180ms ease-out both; }
      .multi { animation: fade-only 150ms ease both, backdrop-in 200ms ease forwards; }
      .m3d { animation: m3d-in 200ms ease both; }
      .rev { animation: rev-in 200ms ease reverse forwards; }
      .altRev { animation-name: rev-in; animation-duration: 200ms; animation-direction: alternate-reverse; animation-fill-mode: both; }
    `
    expect(auditCssForIdentityFillMode(badCss, "fixture.css")).toEqual([
      "fixture.css :: .scopedCard :: sheet-in (fill-mode: both)",
      "fixture.css :: .mediaCard :: blur-in (fill-mode: forwards)",
      "fixture.css :: @utility stagger-bad :: implicit-to-in (fill-mode: both)",
      "fixture.css :: .multi :: backdrop-in (fill-mode: forwards)",
      "fixture.css :: .m3d :: m3d-in (fill-mode: both)",
      "fixture.css :: .rev :: rev-in (fill-mode: forwards)",
      "fixture.css :: .altRev :: rev-in (fill-mode: both)",
    ])
  })

  it("allows backwards fill-mode, exit animations, non-identity matrix3d/transforms, reversed non-identity starts, and opacity-only rules", () => {
    const goodCss = `
      @keyframes sheet-in { from { transform: translate3d(100%, 0, 0); } to { transform: translate3d(0, 0, 0); } }
      @keyframes sheet-out { from { transform: translate3d(0, 0, 0); } to { transform: translate3d(100%, 0, 0); } }
      @keyframes tilted-in { from { opacity: 0; transform: rotate(-3deg) translateY(6px); } to { opacity: 1; transform: rotate(-3deg) translateY(0); } }
      @keyframes shifted-m3d { from { transform: translate3d(0, 0, 0); } to { transform: matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 12, 0, 0, 1); } }
      @keyframes fade-only { from { opacity: 0; } to { opacity: 1; } }
      @keyframes sweep-away { 0% { opacity: 0.9; transform: scale(0.1); } 100% { opacity: 0; transform: scale(1); } }

      .sheet[data-open] { animation: sheet-in 300ms ease-out backwards; }
      .sheet[data-closed] { animation: sheet-out 240ms ease-out both; }
      .label { animation: tilted-in 240ms ease-out forwards; }
      .shifted { animation: shifted-m3d 240ms ease-out forwards; }
      .revNonIdentity { animation: sheet-in 240ms ease-out reverse forwards; }
      .overlay { animation: fade-only 180ms ease-out both; }
      .sweep { animation: sweep-away 320ms ease-out both; }
    `
    expect(auditCssForIdentityFillMode(goodCss, "fixture.css")).toEqual([])
  })
})
