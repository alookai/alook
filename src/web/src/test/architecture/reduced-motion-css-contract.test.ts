import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const TECHNOSTALGIA_COMMUNITY_CSS_PATH = path.join(SRC_ROOT, "components/brand/technostalgia-community.css")

// Monotonic ratchet of pre-existing CSS animation rules lacking an effective prefers-reduced-motion
// override (missing or losing cascade specificity/!important/order). Keep sorted by code point; only shrink.
const LEGACY_UNCOVERED_CSS_ANIMATIONS = [
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(2n+4)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(3n+1)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(4n+2)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(7n)",
  "src/app/globals.css :: [data-alook-popup-motion]:not([data-alook-userbar-popover]):not([data-alook-profile-card-popover])[data-closed]",
  "src/app/globals.css :: [data-alook-popup-motion]:not([data-alook-userbar-popover]):not([data-alook-profile-card-popover])[data-open]",
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="bottom"][data-closed]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="bottom"][data-open]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="left"][data-closed]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="left"][data-open]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="right"][data-closed]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="right"][data-open]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="top"][data-closed]',
  'src/app/globals.css :: [data-slot="sheet-content"][data-side="top"][data-open]',
  "src/app/pricing/pricing.module.css :: .studioPlan:focus-within .ticketBot",
  "src/app/pricing/pricing.module.css :: .studioPlan:hover .ticketBot",
  "src/components/brand/shipmas.module.css :: .snowFlake",
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .preview [data-slot="inbox-card-messages"]',
] as const

type Specificity = readonly [number, number, number]
type Combinator = " " | ">" | "+" | "~"

interface CssDeclaration { property: string; value: string; important: boolean }
interface ParsedCssRule { selectors: string[]; mediaStack: string[]; declarations: CssDeclaration[]; order: number }
interface ParsedCompound {
  tag: string | null
  ids: Set<string>
  classes: Set<string>
  attrs: Map<string, Set<string>>
  pseudoEl: string | null
  pseudoClasses: Set<string>
  hasUnknownToken: boolean
}
interface SelectorChain { compounds: ParsedCompound[]; combinators: Combinator[] }
interface ParsedMediaClause { reducesMotion: boolean; noPreferenceMotion: boolean; extraConstraints: string[] }
interface ReducedMotionOverride {
  expandedChains: SelectorChain[]
  specificity: Specificity
  important: boolean
  order: number
  kind: "animation" | "display-none"
  constraintSets: Set<string>[]
}
interface AnimatedRuleEntry {
  selector: string
  expandedChains: SelectorChain[]
  specificity: Specificity
  important: boolean
  order: number
  hasDisplay: boolean
  hasImportantDisplay: boolean
  mediaConstraints: Set<string>
}

const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function listCssFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...listCssFiles(fullPath))
    else if (entry.name.endsWith(".css")) results.push(fullPath)
  }
  return results.sort(compareCodePoint)
}

function relFromSrc(filePath: string): string {
  return `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\" && i + 1 < text.length) { i += 2; continue }
    i += 1
    if (ch === quote) break
  }
  return i
}

function findMatchingDelim(text: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 1
  let i = openIndex + 1
  while (i < text.length && depth > 0) {
    const ch = text[i]
    if (ch === '"' || ch === "'") { i = skipQuoted(text, i); continue }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) depth -= 1
    i += 1
  }
  return i
}

// Unified balanced scanner invoking `onTopLevel` only when outside quotes, (), and [].
// Returning a next index >= i jumps the cursor; returning -1 stops early.
function scanTopLevel(input: string, start: number, onTopLevel: (index: number, ch: string) => number | void): number {
  let parenDepth = 0
  let bracketDepth = 0
  let i = start
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '"' || ch === "'") { i = skipQuoted(input, i); continue }
    if (ch === "(") { parenDepth += 1; i += 1; continue }
    if (ch === ")" && parenDepth > 0) { parenDepth -= 1; i += 1; continue }
    if (ch === "[") { bracketDepth += 1; i += 1; continue }
    if (ch === "]" && bracketDepth > 0) { bracketDepth -= 1; i += 1; continue }
    if (parenDepth === 0 && bracketDepth === 0) {
      const action = onTopLevel(i, ch)
      if (action === -1) return i
      if (typeof action === "number") { i = action; continue }
    }
    i += 1
  }
  return i
}

function stripCssComments(css: string): string {
  let out = ""
  for (let i = 0; i < css.length; ) {
    const ch = css[i]!
    if (ch === '"' || ch === "'") {
      const next = skipQuoted(css, i)
      out += css.slice(i, next)
      i = next
      continue
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2)
      out += " "
      i = end === -1 ? css.length : end + 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const out: string[] = []
  let start = 0
  scanTopLevel(input, 0, (i, ch) => {
    if (ch !== delimiter) return
    const part = input.slice(start, i).trim()
    if (part) out.push(part)
    start = i + 1
  })
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function parseDeclarations(declBlock: string): CssDeclaration[] {
  const out: CssDeclaration[] = []
  for (const item of splitTopLevel(declBlock, ";")) {
    const idx = item.indexOf(":")
    if (idx === -1) continue
    const property = item.slice(0, idx).trim().toLowerCase()
    const rawValue = item.slice(idx + 1).trim()
    const important = /\s*!important\s*$/i.test(rawValue)
    const value = rawValue.replace(/\s*!important\s*$/i, "").trim()
    if (property) out.push({ property, value, important })
  }
  return out
}

function walkCssBody(
  body: string,
  mediaStack: string[],
  parentSelectors: string[],
  out: ParsedCssRule[],
  counter: { value: number },
): void {
  let i = 0
  let declBuf = ""
  const flushDecls = () => {
    if (!declBuf.trim() || parentSelectors.length === 0) { declBuf = ""; return }
    const declarations = parseDeclarations(declBuf)
    declBuf = ""
    if (declarations.length > 0) {
      counter.value += 1
      out.push({ selectors: parentSelectors, mediaStack, declarations, order: counter.value })
    }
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

    flushDecls()
    const blockEnd = findMatchingDelim(body, endIdx, "{", "}")
    const blockBody = body.slice(endIdx + 1, blockEnd - 1)
    i = blockEnd
    if (!segment) continue

    if (segment.startsWith("@")) {
      const utilityMatch = /^@utility\s+([a-zA-Z0-9_-]+)/i.exec(segment)
      if (utilityMatch) {
        walkCssBody(blockBody, mediaStack, [`.${utilityMatch[1]!}`], out, counter)
      } else if (/^@media\b/i.test(segment)) {
        walkCssBody(blockBody, [...mediaStack, segment], parentSelectors, out, counter)
      } else if (!/^@(?:(?:-webkit-)?keyframes|font-face|property)\b/i.test(segment)) {
        walkCssBody(blockBody, mediaStack, parentSelectors, out, counter)
      }
      continue
    }

    const selectors = splitTopLevel(segment, ",")
    const effective = parentSelectors.length === 0
      ? selectors
      : parentSelectors.flatMap((ps) => selectors.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`)))
    walkCssBody(blockBody, mediaStack, effective, out, counter)
  }
  flushDecls()
}

type SelectorToken =
  | { kind: "id" | "class" | "tag" | "pseudo-el"; text: string; end: number }
  | { kind: "attr"; inside: string; end: number }
  | { kind: "pseudo-class"; name: string; inner: string | null; raw: string; end: number }
  | { kind: "unknown"; end: number }

function readSelectorToken(text: string, i: number): SelectorToken {
  const ch = text[i]!
  if (ch === "#" || ch === ".") {
    const m = /^[#.]([a-zA-Z0-9_-]+)/.exec(text.slice(i))
    if (m) return { kind: ch === "#" ? "id" : "class", text: m[1]!, end: i + m[0].length }
  } else if (ch === "[") {
    const end = findMatchingDelim(text, i, "[", "]")
    return { kind: "attr", inside: text.slice(i + 1, end - 1).trim(), end }
  } else if (ch === ":" && text[i + 1] === ":") {
    const m = /^::[a-zA-Z0-9_-]+/.exec(text.slice(i))
    if (m) {
      let end = i + m[0].length
      if (text[end] === "(") end = findMatchingDelim(text, end, "(", ")")
      return { kind: "pseudo-el", text: m[0].toLowerCase(), end }
    }
  } else if (ch === ":") {
    const m = /^:([a-zA-Z0-9_-]+)/.exec(text.slice(i))
    if (m) {
      let end = i + m[0].length
      let inner: string | null = null
      if (text[end] === "(") {
        const closeEnd = findMatchingDelim(text, end, "(", ")")
        inner = text.slice(end + 1, closeEnd - 1)
        end = closeEnd
      }
      return { kind: "pseudo-class", name: m[1]!.toLowerCase(), inner, raw: text.slice(i, end).replace(/\s+/g, " ").toLowerCase(), end }
    }
  } else if (/[a-zA-Z*]/.test(ch)) {
    const m = /^[a-zA-Z*][a-zA-Z0-9-]*/.exec(text.slice(i))
    if (m) return { kind: "tag", text: m[0].toLowerCase(), end: i + m[0].length }
  }
  return { kind: "unknown", end: i + 1 }
}

const compareSpecificity = (a: Specificity, b: Specificity) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]

function maxSpecificity(list: Specificity[]): Specificity {
  return list.reduce<Specificity>((best, item) => (compareSpecificity(item, best) > 0 ? item : best), [0, 0, 0])
}

function computeSelectorSpecificity(selector: string): Specificity {
  let a = 0
  let b = 0
  let c = 0
  for (let i = 0; i < selector.length; ) {
    const ch = selector[i]!
    if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~") { i += 1; continue }
    const tok = readSelectorToken(selector, i)
    i = tok.end
    if (tok.kind === "id") a += 1
    else if (tok.kind === "class" || tok.kind === "attr") b += 1
    else if (tok.kind === "pseudo-el" || (tok.kind === "tag" && tok.text !== "*")) c += 1
    else if (tok.kind === "pseudo-class") {
      if (tok.inner !== null && tok.name === "where") continue
      if (tok.inner !== null && (tok.name === "is" || tok.name === "not" || tok.name === "has" || tok.name === "global")) {
        const [sa, sb, sc] = maxSpecificity(splitTopLevel(tok.inner, ",").map(computeSelectorSpecificity))
        a += sa; b += sb; c += sc
      } else {
        b += 1
        const ofIdx = tok.inner ? tok.inner.toLowerCase().indexOf(" of ") : -1
        if (tok.inner && (tok.name === "nth-child" || tok.name === "nth-last-child") && ofIdx !== -1) {
          const [sa, sb, sc] = maxSpecificity(splitTopLevel(tok.inner.slice(ofIdx + 4), ",").map(computeSelectorSpecificity))
          a += sa; b += sb; c += sc
        }
      }
    }
  }
  return [a, b, c]
}

// Expand :is()/:where()/:global() only at top level (parenDepth === 0 && bracketDepth === 0)
// so nested negations like :not(:is(.a, .b)) are never split against De Morgan's law.
function expandFunctionalSelectors(selector: string): string[] {
  let matchStart = -1
  let openParen = -1
  scanTopLevel(selector, 0, (i, ch) => {
    if (ch !== ":") return
    const m = /^:(?:is|where|global)\(/.exec(selector.slice(i))
    if (m) { matchStart = i; openParen = i + m[0].length - 1; return -1 }
  })
  if (matchStart === -1) return [selector.trim()]
  const closeEnd = findMatchingDelim(selector, openParen, "(", ")")
  const inner = selector.slice(openParen + 1, closeEnd - 1)
  return splitTopLevel(inner, ",").flatMap((alt) =>
    expandFunctionalSelectors(`${selector.slice(0, matchStart)}${alt.trim()}${selector.slice(closeEnd)}`),
  )
}

function parseCompound(compound: string): ParsedCompound {
  const ids = new Set<string>()
  const classes = new Set<string>()
  const attrs = new Map<string, Set<string>>()
  const pseudoClasses = new Set<string>()
  let tag: string | null = null
  let pseudoEl: string | null = null
  let hasUnknownToken = false

  for (let i = 0; i < compound.length; ) {
    const tok = readSelectorToken(compound, i)
    if (tok.kind === "tag" && i === 0) tag = tok.text
    else if (tok.kind === "id") ids.add(tok.text)
    else if (tok.kind === "class") classes.add(tok.text)
    else if (tok.kind === "pseudo-el") pseudoEl = tok.text
    else if (tok.kind === "pseudo-class") pseudoClasses.add(tok.raw)
    else if (tok.kind === "attr") {
      const m = /^([a-zA-Z0-9_-]+)(?:\s*([~|^$*]?=)\s*(.*))?$/.exec(tok.inside)
      if (m) {
        const name = m[1]!.toLowerCase()
        const val = m[3] ? m[3].trim().replace(/^["']|["']$/g, "") : null
        if (!attrs.has(name)) attrs.set(name, new Set())
        if (val !== null) attrs.get(name)!.add(`${m[2] ?? ""}${val}`)
      } else {
        hasUnknownToken = true
      }
    } else {
      hasUnknownToken = true
    }
    i = tok.end
  }
  return { tag, ids, classes, attrs, pseudoEl, pseudoClasses, hasUnknownToken }
}

function parseSelectorChain(selector: string): SelectorChain {
  const compounds: ParsedCompound[] = []
  const combinators: Combinator[] = []
  let start = 0
  scanTopLevel(selector, 0, (i, ch) => {
    if (!/\s/.test(ch) && ch !== ">" && ch !== "+" && ch !== "~") return
    const part = selector.slice(start, i).trim()
    if (part) compounds.push(parseCompound(part))
    let comb: Combinator = " "
    let j = i
    while (j < selector.length) {
      const c = selector[j]!
      if (c === ">" || c === "+" || c === "~") comb = c
      else if (!/\s/.test(c)) break
      j += 1
    }
    if (compounds.length > 0 && j < selector.length) combinators.push(comb)
    start = j
    return j
  })
  const tail = selector.slice(start).trim()
  if (tail) compounds.push(parseCompound(tail))
  return { compounds, combinators }
}

function compoundSubsumes(reducer: ParsedCompound, target: ParsedCompound): boolean {
  if (reducer.hasUnknownToken || reducer.pseudoEl !== target.pseudoEl) return false
  if (reducer.tag && reducer.tag !== "*" && reducer.tag !== target.tag) return false
  for (const id of reducer.ids) if (!target.ids.has(id)) return false
  for (const cls of reducer.classes) if (!target.classes.has(cls)) return false
  for (const [name, vals] of reducer.attrs) {
    const targetVals = target.attrs.get(name)
    if (!targetVals) return false
    for (const val of vals) if (!targetVals.has(val)) return false
  }
  for (const pc of reducer.pseudoClasses) if (!target.pseudoClasses.has(pc)) return false
  return true
}

function chainSubsumes(reducer: SelectorChain, target: SelectorChain): boolean {
  const rLen = reducer.compounds.length
  const tLen = target.compounds.length
  if (rLen === 0 || tLen === 0 || rLen > tLen) return false
  if (!compoundSubsumes(reducer.compounds[rLen - 1]!, target.compounds[tLen - 1]!)) return false

  const matchFrom = (ri: number, nextTi: number): boolean => {
    if (ri < 0) return true
    const reqComb = reducer.combinators[ri]!
    const rComp = reducer.compounds[ri]!
    if (reqComb === ">" || reqComb === "+") {
      const ti = nextTi - 1
      return ti >= 0 && target.combinators[ti] === reqComb && compoundSubsumes(rComp, target.compounds[ti]!) && matchFrom(ri - 1, ti)
    }
    if (reqComb === "~") {
      for (let ti = nextTi - 1; ti >= 0; ti -= 1) {
        const step = target.combinators[ti]!
        if (step !== "+" && step !== "~") break
        if (compoundSubsumes(rComp, target.compounds[ti]!) && matchFrom(ri - 1, ti)) return true
      }
      return false
    }
    // T[ti] is an ancestor of T[nextTi] iff the combinator immediately right of T[ti] steps upward (" " or ">").
    for (let ti = nextTi - 1; ti >= 0; ti -= 1) {
      const step = target.combinators[ti]!
      if ((step === " " || step === ">") && compoundSubsumes(rComp, target.compounds[ti]!) && matchFrom(ri - 1, ti)) {
        return true
      }
    }
    return false
  }
  return matchFrom(rLen - 2, tLen - 1)
}

function parseMediaQueryList(header: string): ParsedMediaClause[] {
  const body = header.replace(/^@media\b/i, "").trim()
  return splitTopLevel(body, ",").map((rawClause) => {
    const normalized = rawClause.replace(/\s+/g, " ").trim().toLowerCase()
    if (/^not\s+/i.test(normalized)) {
      return { reducesMotion: false, noPreferenceMotion: false, extraConstraints: [normalized] }
    }
    let reducesMotion = false
    let noPreferenceMotion = false
    const extraConstraints: string[] = []
    for (const part of normalized.split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean)) {
      if (part === "all") continue
      if (/\bnot\s*\(/.test(part) && /prefers-reduced-motion/.test(part)) { extraConstraints.push(part); continue }
      if (/^\(\s*prefers-reduced-motion\s*(?::\s*reduce\s*)?\)$/.test(part)) { reducesMotion = true; continue }
      if (/^\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)$/.test(part)) { noPreferenceMotion = true; continue }
      extraConstraints.push(part)
    }
    return { reducesMotion, noPreferenceMotion, extraConstraints }
  })
}

function analyzeMediaStack(mediaStack: string[]): {
  isReduced: boolean
  isNoPreference: boolean
  guaranteedConstraints: Set<string>
  reducedConstraintOptions: Set<string>[]
} {
  let isReduced = false
  let isNoPreference = false
  const guaranteedConstraints = new Set<string>()
  let reducedConstraintOptions: Set<string>[] = [new Set()]

  for (const header of mediaStack) {
    const clauses = parseMediaQueryList(header)
    if (clauses.length === 0) continue

    const reducedClauses = clauses.filter((c) => c.reducesMotion)
    if (reducedClauses.length > 0) {
      isReduced = true
      reducedConstraintOptions = reducedConstraintOptions.flatMap((prev) =>
        reducedClauses.map((c) => new Set([...prev, ...c.extraConstraints])),
      )
      continue
    }
    if (clauses.every((c) => c.noPreferenceMotion)) { isNoPreference = true; continue }

    const [first, ...rest] = clauses.map((c) => new Set(c.extraConstraints))
    for (const item of first!) {
      if (rest.every((s) => s.has(item))) guaranteedConstraints.add(item)
    }
    reducedConstraintOptions = reducedConstraintOptions.flatMap((prev) =>
      clauses.map((c) => new Set([...prev, ...c.extraConstraints])),
    )
  }
  return { isReduced, isNoPreference, guaranteedConstraints, reducedConstraintOptions }
}

function isZeroOrInstantDuration(value: string): boolean {
  const match = /^([0-9]*\.?[0-9]+)(m?s)$/i.exec(value.trim())
  if (!match) return false
  return (match[2]!.toLowerCase() === "s" ? Number(match[1]) * 1000 : Number(match[1])) <= 1
}

function overrideWinsCascade(override: ReducedMotionOverride, target: AnimatedRuleEntry): boolean {
  const mediaMatches = override.constraintSets.some((reqSet) =>
    [...reqSet].every((constraint) => target.mediaConstraints.has(constraint)),
  )
  if (!mediaMatches) return false

  if (override.kind === "display-none") {
    if (!target.hasDisplay) return true
    if (override.important !== target.hasImportantDisplay) return override.important
    const specDiff = compareSpecificity(override.specificity, target.specificity)
    return specDiff > 0 || (specDiff === 0 && override.order > target.order)
  }

  if (override.important !== target.important) return override.important
  const specDiff = compareSpecificity(override.specificity, target.specificity)
  return specDiff > 0 || (specDiff === 0 && override.order > target.order)
}

function collectUncoveredCssAnimations(fileLabel: string, cssText: string): {
  animatedRuleCount: number
  uncovered: string[]
} {
  const rules: ParsedCssRule[] = []
  walkCssBody(stripCssComments(cssText), [], [], rules, { value: 0 })

  const overrides: ReducedMotionOverride[] = []
  const animatedEntries: AnimatedRuleEntry[] = []

  for (const rule of rules) {
    const { isReduced, isNoPreference, guaranteedConstraints, reducedConstraintOptions } = analyzeMediaStack(rule.mediaStack)
    const hasDisplay = rule.declarations.some((d) => d.property === "display")
    const hasImportantDisplay = rule.declarations.some((d) => d.property === "display" && d.important)

    for (const decl of rule.declarations) {
      const normalized = decl.value.trim().toLowerCase()
      if (isReduced) {
        const kind =
          ((decl.property === "animation" || decl.property === "animation-name")
            && (normalized === "none" || /^alook-reduced-fade-(?:in|out)\b/.test(normalized)))
          || (decl.property === "animation-duration" && isZeroOrInstantDuration(normalized))
            ? "animation"
            : decl.property === "display" && normalized === "none"
              ? "display-none"
              : null
        if (kind) {
          for (const sel of rule.selectors) {
            overrides.push({
              expandedChains: expandFunctionalSelectors(sel).map(parseSelectorChain),
              specificity: computeSelectorSpecificity(sel),
              important: decl.important,
              order: rule.order,
              kind,
              constraintSets: reducedConstraintOptions,
            })
          }
        }
      } else if (!isNoPreference && (decl.property === "animation" || decl.property === "animation-name")) {
        if (normalized !== "none" && normalized !== "initial" && normalized !== "unset" && normalized !== "revert") {
          for (const sel of rule.selectors) {
            animatedEntries.push({
              selector: sel.replace(/\s+/g, " ").trim(),
              expandedChains: expandFunctionalSelectors(sel).map(parseSelectorChain),
              specificity: computeSelectorSpecificity(sel),
              important: decl.important,
              order: rule.order,
              hasDisplay,
              hasImportantDisplay,
              mediaConstraints: guaranteedConstraints,
            })
          }
        }
      }
    }
  }

  const uncovered = animatedEntries
    .filter((entry) =>
      !entry.expandedChains.every((targetChain) =>
        overrides.some(
          (ov) =>
            overrideWinsCascade(ov, entry)
            && ov.expandedChains.some((overrideChain) => chainSubsumes(overrideChain, targetChain)),
        ),
      ),
    )
    .map((entry) => `${fileLabel} :: ${entry.selector}`)

  return { animatedRuleCount: animatedEntries.length, uncovered }
}

describe("Reduced-motion CSS static contract", () => {
  it("enforces prefers-reduced-motion coverage across all src/web/src CSS animations with a monotonic legacy ratchet", () => {
    const sortedAllowlist = [...LEGACY_UNCOVERED_CSS_ANIMATIONS].sort(compareCodePoint)
    expect([...LEGACY_UNCOVERED_CSS_ANIMATIONS]).toEqual(sortedAllowlist)
    expect(new Set(LEGACY_UNCOVERED_CSS_ANIMATIONS).size).toBe(LEGACY_UNCOVERED_CSS_ANIMATIONS.length)

    const cssFiles = listCssFiles(SRC_ROOT)
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)

    let totalAnimatedRules = 0
    const actualUncovered: string[] = []
    for (const filePath of cssFiles) {
      const { animatedRuleCount, uncovered } = collectUncoveredCssAnimations(
        relFromSrc(filePath),
        readFileSync(filePath, "utf8"),
      )
      totalAnimatedRules += animatedRuleCount
      actualUncovered.push(...uncovered)
    }
    expect(totalAnimatedRules).toBeGreaterThanOrEqual(80)

    const actualSet = new Set(actualUncovered)
    const allowlistSet = new Set<string>(LEGACY_UNCOVERED_CSS_ANIMATIONS)
    const newViolations = [...actualSet].filter((entry) => !allowlistSet.has(entry)).sort(compareCodePoint)
    const staleAllowlistEntries = LEGACY_UNCOVERED_CSS_ANIMATIONS.filter((entry) => !actualSet.has(entry))

    expect(
      newViolations,
      "New CSS animation(s) missing an effective @media (prefers-reduced-motion: reduce) neutralization rule",
    ).toEqual([])
    expect(
      staleAllowlistEntries,
      "Legacy CSS animation(s) were fixed or removed — shrink LEGACY_UNCOVERED_CSS_ANIMATIONS",
    ).toEqual([])
  })

  it("catches cascade specificity/order, display:none vs display, #id, combinators, nested :not(:is()), @utility, and @media OR/negation", () => {
    const originalCss = readFileSync(TECHNOSTALGIA_COMMUNITY_CSS_PATH, "utf8")
    const reduceIdx = originalCss.lastIndexOf("@media (prefers-reduced-motion: reduce)")
    expect(reduceIdx).toBeGreaterThan(-1)
    const targetRe = /\[data-slot="active-sessions-dot-matrix"\]\[data-energized="true"\],?\s*/
    expect(targetRe.test(originalCss.slice(reduceIdx))).toBe(true)

    const regressed = collectUncoveredCssAnimations(
      "src/components/brand/technostalgia-community.css",
      originalCss.slice(0, reduceIdx) + originalCss.slice(reduceIdx).replace(targetRe, ""),
    )
    expect(regressed.uncovered).toEqual([
      'src/components/brand/technostalgia-community.css :: [data-slot="active-sessions-dot-matrix"][data-energized="true"]',
    ])

    const syntheticBad = collectUncoveredCssAnimations(
      "synthetic-bad.css",
      `
        @media (prefers-reduced-motion: reduce) { .earlier { animation: none; } }
        .earlier { animation: spin 1s infinite; }
        .host:hover .bot { animation: peek 400ms ease-out; }
        .wrap .flex-spinner { display: flex; animation: spin 1s infinite; }
        .badge::before { animation: pulse 1.2s infinite; }
        .card { animation: drift 3s ease-in-out infinite; }
        .pill { animation-name: bounce; }
        .a .b { animation: slide 200ms ease-out; }
        .s + .p > .b { animation: hop 200ms ease-out; }
        .item:not(.a) { animation: glow 1s infinite; }
        .unmatched-id-target { animation: glow 1s infinite; }
        .inverted-media { animation: wiggle 1s infinite; }
        .viewport-only { animation: bob 2s infinite; }
        @media (min-width: 768px), (hover: hover) { .or-branch { animation: sway 1s infinite; } }
        @utility unguarded-util { animation: pop 180ms ease-out; }
        @utility misordered-util { @media (prefers-reduced-motion: reduce) { animation: none; } animation: pop 180ms ease-out; }
        @media (prefers-reduced-motion: reduce) {
          .bot { animation: none; }
          .flex-spinner { display: none; }
          .badge { animation: none; }
          .card:hover { animation: none; }
          .pill:not(.active) { animation: none; }
          .a > .b { animation: none; }
          .s .b { animation: none; }
          .item:not(:is(.a, .b)) { animation: none; }
          #only-decor { animation: none; }
        }
        @media not (prefers-reduced-motion: reduce) { .inverted-media { animation: none; } }
        @media (max-width: 639px) and (prefers-reduced-motion: reduce) { .viewport-only { animation: none; } }
        @media (min-width: 768px) and (prefers-reduced-motion: reduce) { .or-branch { animation: none; } }
      `,
    )
    expect(syntheticBad.uncovered).toEqual([
      "synthetic-bad.css :: .earlier",
      "synthetic-bad.css :: .host:hover .bot",
      "synthetic-bad.css :: .wrap .flex-spinner",
      "synthetic-bad.css :: .badge::before",
      "synthetic-bad.css :: .card",
      "synthetic-bad.css :: .pill",
      "synthetic-bad.css :: .a .b",
      "synthetic-bad.css :: .s + .p > .b",
      "synthetic-bad.css :: .item:not(.a)",
      "synthetic-bad.css :: .unmatched-id-target",
      "synthetic-bad.css :: .inverted-media",
      "synthetic-bad.css :: .viewport-only",
      "synthetic-bad.css :: .or-branch",
      "synthetic-bad.css :: .unguarded-util",
      "synthetic-bad.css :: .misordered-util",
    ])

    const syntheticGood = collectUncoveredCssAnimations(
      "synthetic-good.css",
      `
        .host:hover .bot { animation: peek 400ms ease-out; }
        [data-slot="dot"] circle[data-phase="halo"] { animation: halo 600ms both; }
        .spark { animation: rise 2s infinite; }
        .wrap .flex-spinner { display: flex; animation: spin 1s infinite; }
        .fast-cancel { animation: bounce 500ms ease-out; }
        .parent > .child { animation: slide 200ms ease-out; }
        .g > .s + .p > .b { animation: hop 200ms ease-out; }
        @media (min-width: 768px) and (hover: hover), (min-width: 768px) and (pointer: fine) {
          .shared-media { animation: sway 1s infinite; }
        }
        @utility guarded-util { animation: pop 180ms ease-out; @media (prefers-reduced-motion: reduce) { animation: none; } }
        @media (prefers-reduced-motion: no-preference) { .opt-in { animation: sway 300ms ease-in-out; } }
        @media (prefers-reduced-motion: reduce) {
          .bot { animation: none !important; }
          [data-slot="dot"] circle[data-phase] { animation: none !important; }
          .spark { display: none; }
          .flex-spinner { display: none !important; }
          .fast-cancel { animation-duration: 0.01ms; }
          .parent .child { animation: none; }
          .g .b { animation: none !important; }
        }
        @media (min-width: 768px) and (prefers-reduced-motion: reduce) { .shared-media { animation: none; } }
      `,
    )
    expect(syntheticGood.uncovered).toEqual([])
  })
})
