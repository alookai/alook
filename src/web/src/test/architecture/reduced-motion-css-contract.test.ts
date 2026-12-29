import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  type CssDeclaration,
  compareCodePoint,
  findClose as findMatchingDelim,
  listCssFiles,
  parseCssDecls as parseDeclarations,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
} from "./css-scan-utils"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const WEB_ROOT = path.resolve(SRC_ROOT, "..")
const BLOG_SRC_ROOT = path.join(WEB_ROOT, "blog/src")
const CSS_SCAN_ROOTS = [SRC_ROOT, BLOG_SRC_ROOT] as const
const TECHNOSTALGIA_COMMUNITY_CSS_PATH = path.join(SRC_ROOT, "components/brand/technostalgia-community.css")
const GUIDE_MODULE_CSS_PATH = path.join(BLOG_SRC_ROOT, "components/guides/guide.module.css")

// Monotonic ratchet of pre-existing CSS animation rules lacking an effective prefers-reduced-motion
// override (missing or losing cascade specificity/!important/order). Keep sorted by code point; only shrink.
const LEGACY_UNCOVERED_CSS_ANIMATIONS = [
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
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="-3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .deckViewport[data-deck-entering="true"] .deckSlot[data-deck-slot="3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .preview [data-slot="inbox-card-messages"]',
] as const

// Monotonic ratchet of pre-existing CSS transition rules whose same-stylesheet prefers-reduced-motion
// override loses cascade specificity, !important, source order, or media constraints. Keep sorted; only shrink.
const LEGACY_LOSING_REDUCED_MOTION_TRANSITIONS = [
  "src/app/globals.css :: .markdown a.platform-link-badge",
  'src/components/brand/technostalgia.css :: .alook-tn :is(button, a)[data-variant]:not([data-variant="ghost"], [data-variant="link"], [data-variant="outline"], [data-slot="badge"])',
  'src/components/brand/technostalgia.css :: .alook-tn :is(button, a)[data-variant][data-variant="outline"]:not([data-slot="badge"])',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="-1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="-2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="-3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global(.community-user-bar-drawer[data-ending-style]) .deckSlot[data-deck-slot="3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="-1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="-2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="-3"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="1"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="2"]',
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: :global([data-alook-userbar-popover][data-closed]) .deckSlot[data-deck-slot="3"]',
  "src/components/community/shell/quick-switcher-dialog.module.css :: .surface[data-ending-style]",
  "src/components/community/shell/quick-switcher-dialog.module.css :: .surface[data-ending-style][data-swipe-direction]",
  "src/components/home/landing-page.module.css :: .nav nav a",
  'src/components/home/landing-shell-motion.module.css :: .botMenu[data-visible="true"]',
  'src/components/home/landing-shell-motion.module.css :: .inviteSurface[data-open="true"]',
  'src/components/home/landing-shell-motion.module.css :: .messageSlot[data-visible="true"]',
  'src/components/home/landing-shell-motion.module.css :: .sheetSurface[data-open="true"]',
  'src/components/home/landing-shell-motion.module.css :: .stateLayer[data-visible="true"]',
  "src/components/home/landing-use-cases.module.css :: :global(.alook-tn) .section :is(button, a).keycap[data-variant]",
] as const

type Specificity = readonly [number, number, number]
type Combinator = " " | ">" | "+" | "~"
type BaseMotionKind = "animation" | "animation-duration" | "transition" | "transition-duration"
type OverrideKind = BaseMotionKind | "display-none"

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
interface SelectorRuleBase {
  selector: string
  expandedChains: SelectorChain[]
  specificity: Specificity
  important: boolean
  order: number
}
interface ReducedMotionOverride extends SelectorRuleBase {
  kind: OverrideKind
  normalizedValue: string
  constraintSets: Set<string>[]
}
interface AnimatedRuleEntry extends SelectorRuleBase {
  kind: BaseMotionKind
  normalizedValue: string
  hasDisplay: boolean
  hasImportantDisplay: boolean
  mediaConstraints: Set<string>
}
type ReducedRevealEntry = SelectorRuleBase & { property: "display" | "visibility"; constraintSets: Set<string>[] }
type OuterHideEntry = SelectorRuleBase & { property: "display" | "visibility"; mediaConstraints: Set<string> }

function relFromSrc(filePath: string): string {
  return path.relative(WEB_ROOT, filePath).replaceAll("\\", "/")
}

function listAllCssFiles(): string[] {
  return CSS_SCAN_ROOTS.flatMap((root) => listCssFiles(root)).sort(compareCodePoint)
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
      const raw = text
        .slice(i, end)
        .replace(/\s+/g, " ")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")")
        .replace(/\s*,\s*/g, ", ")
        .toLowerCase()
      return { kind: "pseudo-class", name: m[1]!.toLowerCase(), inner, raw, end }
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
  const notReduceRe = /^not\s+(?:(?:all|screen)\s+and\s+)?\(\s*prefers-reduced-motion(?:\s*:\s*reduce)?\s*\)$/i
  return splitTopLevel(body, ",").map((rawClause) => {
    const normalized = rawClause.replace(/\s+/g, " ").trim().toLowerCase()
    if (notReduceRe.test(normalized)) {
      return { reducesMotion: false, noPreferenceMotion: true, extraConstraints: [] }
    }
    if (/^not\s+/i.test(normalized)) {
      return { reducesMotion: false, noPreferenceMotion: false, extraConstraints: [normalized] }
    }
    let reducesMotion = false
    let noPreferenceMotion = false
    const extraConstraints: string[] = []
    for (const part of normalized.split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean)) {
      if (part === "all") continue
      if (notReduceRe.test(part)) {
        noPreferenceMotion = true
        continue
      }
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

const INACTIVE_MOTION_VALUES = new Set(["none", "initial", "unset", "revert"])

const winsCascade = (
  a: { specificity: Specificity; order: number; important: boolean },
  b: { specificity: Specificity; order: number; important: boolean },
): boolean => {
  if (a.important !== b.important) return a.important
  const specDiff = compareSpecificity(a.specificity, b.specificity)
  return specDiff > 0 || (specDiff === 0 && a.order > b.order)
}

function overrideWinsCascade(override: ReducedMotionOverride, target: AnimatedRuleEntry): boolean {
  const mediaMatches = override.constraintSets.some((reqSet) =>
    [...reqSet].every((constraint) => target.mediaConstraints.has(constraint)),
  )
  if (!mediaMatches) return false
  if (override.kind === "display-none") {
    return !target.hasDisplay || winsCascade(override, { ...target, important: target.hasImportantDisplay })
  }
  return winsCascade(override, target)
}

const overrideCompetesWithBase = (ov: OverrideKind, base: BaseMotionKind) =>
  ov === base || (ov === "animation-duration" && base === "animation") || (ov === "transition-duration" && base === "transition")

const overrideNeutralizesBase = (override: ReducedMotionOverride, target: AnimatedRuleEntry) =>
  (override.kind === "display-none" || overrideCompetesWithBase(override.kind, target.kind)) && overrideWinsCascade(override, target)

function classifyReducedOverride(prop: string, val: string): OverrideKind | null {
  if ((prop === "animation" || prop === "animation-name") && (val === "none" || /^alook-reduced-fade-(?:in|out)\b/.test(val))) return "animation"
  if (prop === "animation-duration" && isZeroOrInstantDuration(val)) return "animation-duration"
  if (prop === "transition" || prop === "transition-property") return "transition"
  if (prop === "transition-duration" && isZeroOrInstantDuration(val)) return "transition-duration"
  return prop === "display" && val === "none" ? "display-none" : null
}

function classifyBaseMotion(prop: string, val: string): BaseMotionKind | null {
  if (INACTIVE_MOTION_VALUES.has(val) || isZeroOrInstantDuration(val)) return null
  if (prop === "animation" || prop === "animation-name") return "animation"
  if (prop === "animation-duration") return "animation-duration"
  if (prop === "transition" || prop === "transition-property") return "transition"
  return prop === "transition-duration" ? "transition-duration" : null
}

function outerHideBeatsReveal(hide: OuterHideEntry, reveal: ReducedRevealEntry): boolean {
  const mediaOverlaps = reveal.constraintSets.some(
    (req) => req.size === 0 || hide.mediaConstraints.size === 0 || [...req].every((c) => hide.mediaConstraints.has(c)),
  )
  if (!mediaOverlaps) return false
  if (hide.property === "display" && reveal.property === "visibility") return true
  return hide.property === reveal.property && winsCascade(hide, reveal)
}

function compoundsMayCoexist(a: ParsedCompound, b: ParsedCompound): boolean {
  if (a.hasUnknownToken || b.hasUnknownToken || a.pseudoEl !== b.pseudoEl) return false
  if (a.tag && a.tag !== "*" && b.tag && b.tag !== "*" && a.tag !== b.tag) return false
  if (a.ids.size > 0 && b.ids.size > 0 && [...a.ids].some((id) => !b.ids.has(id))) return false
  for (const [name, aVals] of a.attrs) {
    const bVals = b.attrs.get(name)
    if (!bVals) continue
    const aEq = [...aVals].filter((v) => v.startsWith("="))
    const bEq = [...bVals].filter((v) => v.startsWith("="))
    if (aEq.length > 0 && bEq.length > 0 && aEq.some((v) => !bEq.includes(v))) return false
  }
  const hasNotConflict = (left: ParsedCompound, right: ParsedCompound) =>
    [...left.pseudoClasses].some((pc) => {
      const m = /^:not\((.+)\)$/.exec(pc)
      if (!m) return false
      const inner = m[1]!.trim()
      if (inner.startsWith(".")) return right.classes.has(inner.slice(1))
      if (inner.startsWith(":")) return right.pseudoClasses.has(inner)
      return false
    })
  return !hasNotConflict(a, b) && !hasNotConflict(b, a)
}

function hasSharedAnchor(a: ParsedCompound, b: ParsedCompound): boolean {
  for (const id of a.ids) if (b.ids.has(id)) return true
  for (const cls of a.classes) if (b.classes.has(cls)) return true
  for (const name of a.attrs.keys()) if (b.attrs.has(name)) return true
  return false
}

function mergeCompounds(a: ParsedCompound, b: ParsedCompound): ParsedCompound {
  const attrs = new Map<string, Set<string>>()
  for (const src of [a.attrs, b.attrs]) {
    for (const [k, vals] of src) attrs.set(k, new Set([...(attrs.get(k) ?? []), ...vals]))
  }
  return {
    tag: a.tag && a.tag !== "*" ? a.tag : b.tag,
    ids: new Set([...a.ids, ...b.ids]),
    classes: new Set([...a.classes, ...b.classes]),
    attrs,
    pseudoEl: a.pseudoEl,
    pseudoClasses: new Set([...a.pseudoClasses, ...b.pseudoClasses]),
    hasUnknownToken: false,
  }
}

function hasAnyAnchor(c: ParsedCompound): boolean {
  return c.ids.size > 0 || c.classes.size > 0 || c.attrs.size > 0
}

function chainsOverlapForReveal(rev: SelectorChain, hide: SelectorChain): SelectorChain | null {
  if (chainSubsumes(rev, hide)) return hide
  if (chainSubsumes(hide, rev)) return rev
  const rSub = rev.compounds.at(-1)
  const hSub = hide.compounds.at(-1)
  if (!rSub || !hSub || !compoundsMayCoexist(rSub, hSub)) return null
  const revAnc = rev.compounds.slice(0, -1)
  const hideAnc = hide.compounds.slice(0, -1)
  if (!hasSharedAnchor(rSub, hSub)) {
    if (hasAnyAnchor(rSub) || hasAnyAnchor(hSub)) return null
    const rPrev = revAnc.at(-1)
    const hPrev = hideAnc.at(-1)
    if (!rPrev || !hPrev || !hasSharedAnchor(rPrev, hPrev) || !compoundsMayCoexist(rPrev, hPrev)) return null
  }
  if (rev.combinators.at(-1) === ">" && hide.combinators.at(-1) === ">") {
    const rPrev = revAnc.at(-1)
    const hPrev = hideAnc.at(-1)
    if (!rPrev || !hPrev || !compoundsMayCoexist(rPrev, hPrev)) return null
  }
  const mergedHideAnc = [...hideAnc]
  const extraRevAnc: ParsedCompound[] = []
  for (const rc of revAnc) {
    const idx = mergedHideAnc.findIndex((hc) => hasSharedAnchor(rc, hc) && compoundsMayCoexist(rc, hc))
    if (idx >= 0) mergedHideAnc[idx] = mergeCompounds(rc, mergedHideAnc[idx]!)
    else extraRevAnc.push(rc)
  }
  return {
    compounds: [...extraRevAnc, ...mergedHideAnc, mergeCompounds(rSub, hSub)],
    combinators: [...extraRevAnc.map((): Combinator => " "), ...hide.combinators],
  }
}

function collectUncoveredCssAnimations(fileLabel: string, cssText: string): {
  animatedRuleCount: number
  transitionOverrideCount: number
  missingReduceBlock: boolean
  uncovered: string[]
  uncoveredTransitions: string[]
  losingTransitions: string[]
  overriddenReducedReveals: string[]
} {
  const rules: ParsedCssRule[] = []
  walkCssBody(stripCssComments(cssText), [], [], rules, { value: 0 })

  const overrides: ReducedMotionOverride[] = []
  const motionEntries: AnimatedRuleEntry[] = []
  const reducedReveals: ReducedRevealEntry[] = []
  const outerHides: OuterHideEntry[] = []

  for (const rule of rules) {
    const { isReduced, isNoPreference, guaranteedConstraints, reducedConstraintOptions } = analyzeMediaStack(rule.mediaStack)
    const hasDisplay = rule.declarations.some((d) => d.property === "display")
    const hasImportantDisplay = rule.declarations.some((d) => d.property === "display" && d.important)
    const parsedSelectors = rule.selectors.map((sel) => ({
      selector: sel.replace(/\s+/g, " ").trim(),
      expandedChains: expandFunctionalSelectors(sel).map(parseSelectorChain),
      specificity: computeSelectorSpecificity(sel),
      order: rule.order,
    }))

    for (const decl of rule.declarations) {
      const prop = decl.property
      const val = decl.value.replace(/\s+/g, " ").trim().toLowerCase()
      const push = <E extends object>(list: Array<SelectorRuleBase & E>, extra: E) => {
        for (const base of parsedSelectors) list.push({ ...base, important: decl.important, ...extra })
      }
      if (isReduced) {
        const kind = classifyReducedOverride(prop, val)
        if (kind) push(overrides, { kind, normalizedValue: val, constraintSets: reducedConstraintOptions })
        if ((prop === "display" && val !== "none") || (prop === "visibility" && val === "visible")) {
          push(reducedReveals, { property: prop as "display" | "visibility", constraintSets: reducedConstraintOptions })
        }
      } else if (!isNoPreference) {
        const kind = classifyBaseMotion(prop, val)
        if (kind) {
          push(motionEntries, {
            kind, normalizedValue: val, hasDisplay, hasImportantDisplay, mediaConstraints: guaranteedConstraints,
          })
        }
        const isHide = (prop === "display" && val === "none")
          || (prop === "visibility" && (val === "hidden" || val === "collapse"))
        if (isHide) {
          push(outerHides, { property: prop as "display" | "visibility", mediaConstraints: guaranteedConstraints })
        }
      }
    }
  }

  const findUncoveredByKind = (kind: BaseMotionKind) =>
    motionEntries
      .filter((e) => e.kind === kind)
      .filter((entry) =>
        !entry.expandedChains.every((targetChain) =>
          overrides.some(
            (ov) =>
              overrideNeutralizesBase(ov, entry)
              && ov.expandedChains.some((overrideChain) => chainSubsumes(overrideChain, targetChain)),
          ),
        ),
      )
      .map((entry) => `${fileLabel} :: ${entry.selector}`)

  const uncoveredSet = new Set(findUncoveredByKind("animation"))
  const losingTransitionSet = new Set<string>()
  for (const entry of motionEntries) {
    const loses = overrides.some(
      (ov) =>
        overrideCompetesWithBase(ov.kind, entry.kind)
        && ov.normalizedValue !== entry.normalizedValue
        && !overrideWinsCascade(ov, entry)
        && ov.expandedChains.some((ovChain) =>
          entry.expandedChains.some((baseChain) => {
            const narrower = chainSubsumes(ovChain, baseChain) ? baseChain : chainSubsumes(baseChain, ovChain) ? ovChain : null
            return narrower !== null
              && !overrides.some((other) => overrideNeutralizesBase(other, entry) && other.expandedChains.some((c) => chainSubsumes(c, narrower)))
          }),
        ),
    )
    if (loses) (entry.kind.startsWith("animation") ? uncoveredSet : losingTransitionSet).add(`${fileLabel} :: ${entry.selector}`)
  }

  const uncoveredTransitionSet = new Set(
    findUncoveredByKind("transition").filter((key) => !losingTransitionSet.has(key)),
  )
  const overriddenReducedRevealSet = new Set<string>()
  for (const reveal of reducedReveals) {
    for (const hide of outerHides) {
      if (!outerHideBeatsReveal(hide, reveal)) continue
      const suppressed = reveal.expandedChains.some((revChain) =>
        hide.expandedChains.some((hideChain) => {
          const narrower = chainsOverlapForReveal(revChain, hideChain)
          if (!narrower) return false
          return !reducedReveals.some(
            (other) =>
              other.property === hide.property
              && !outerHideBeatsReveal(hide, other)
              && other.expandedChains.some((c) => chainSubsumes(c, narrower)),
          )
        }),
      )
      if (suppressed) {
        overriddenReducedRevealSet.add(`${fileLabel} :: ${hide.selector} overrides reduced-motion ${reveal.selector}`)
      }
    }
  }

  return {
    animatedRuleCount: motionEntries.filter((e) => e.kind === "animation").length,
    transitionOverrideCount: overrides.filter((ov) => ov.kind.startsWith("transition")).length,
    missingReduceBlock: motionEntries.length > 0 && overrides.length === 0,
    uncovered: [...uncoveredSet],
    uncoveredTransitions: [...uncoveredTransitionSet],
    losingTransitions: [...losingTransitionSet],
    overriddenReducedReveals: [...overriddenReducedRevealSet].sort(compareCodePoint),
  }
}

function expectMonotonicRatchet(allowlist: readonly string[], actual: string[], newMsg: string, staleMsg: string): void {
  expect([...allowlist]).toEqual([...allowlist].sort(compareCodePoint))
  expect(new Set(allowlist).size).toBe(allowlist.length)
  const actualSet = new Set(actual)
  const allowlistSet = new Set<string>(allowlist)
  expect([...actualSet].filter((entry) => !allowlistSet.has(entry)).sort(compareCodePoint), newMsg).toEqual([])
  expect(allowlist.filter((entry) => !actualSet.has(entry)), staleMsg).toEqual([])
}

let cachedAllCssAnalysis: Array<{ rel: string; res: ReturnType<typeof collectUncoveredCssAnimations> }> | null = null
const getAllCssAnalysis = () =>
  (cachedAllCssAnalysis ??= listAllCssFiles().map((filePath) => {
    const rel = relFromSrc(filePath)
    return { rel, res: collectUncoveredCssAnimations(rel, readFileSync(filePath, "utf8")) }
  }))

describe("Reduced-motion CSS static contract", () => {
  it("enforces prefers-reduced-motion coverage across all src/web/src and blog/src CSS with monotonic ratchets", () => {
    const analyzed = getAllCssAnalysis()
    expect(analyzed.length).toBeGreaterThanOrEqual(55)
    expect(analyzed.some((entry) => entry.rel.startsWith("blog/src/"))).toBe(true)

    const totalAnimatedRules = analyzed.reduce((n, e) => n + e.res.animatedRuleCount, 0)
    const totalTransitionOverrides = analyzed.reduce((n, e) => n + e.res.transitionOverrideCount, 0)
    expect(totalAnimatedRules).toBeGreaterThanOrEqual(80)
    expect(totalTransitionOverrides).toBeGreaterThanOrEqual(30)

    expectMonotonicRatchet(LEGACY_UNCOVERED_CSS_ANIMATIONS, analyzed.flatMap((e) => e.res.uncovered),
      "New CSS animation(s) missing an effective @media (prefers-reduced-motion: reduce) neutralization rule",
      "Legacy CSS animation(s) were fixed or removed — shrink LEGACY_UNCOVERED_CSS_ANIMATIONS")
    expectMonotonicRatchet(LEGACY_LOSING_REDUCED_MOTION_TRANSITIONS, analyzed.flatMap((e) => e.res.losingTransitions),
      "Reduced-motion CSS transition override(s) lose cascade specificity, !important, source order, or media constraints",
      "Legacy losing CSS transition override(s) were fixed or removed — shrink LEGACY_LOSING_REDUCED_MOTION_TRANSITIONS")
    expect(
      analyzed.flatMap((e) => e.res.overriddenReducedReveals),
      "Outer display:none / visibility:hidden outside no-preference overrides a reduced-motion reveal rule",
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
      ".earlier", ".host:hover .bot", ".wrap .flex-spinner", ".badge::before", ".card", ".pill", ".a .b",
      ".s + .p > .b", ".item:not(.a)", ".unmatched-id-target", ".inverted-media", ".viewport-only",
      ".or-branch", ".unguarded-util", ".misordered-util",
    ].map((sel) => `synthetic-bad.css :: ${sel}`))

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

  it("catches :where(...) and transition/animation reduced-motion cascade losses (PR #2398 R1 regression)", () => {
    const css = readFileSync(TECHNOSTALGIA_COMMUNITY_CSS_PATH, "utf8")
    const reduceIdx = css.lastIndexOf("@media (prefers-reduced-motion: reduce)")
    const reducedBlock = css.slice(reduceIdx)
    expect(reducedBlock).toContain(".alook-tn :is(")
    const label = "src/components/brand/technostalgia-community.css"
    const r1Targets = [
      `${label} :: .alook-tn [data-slot="switch-thumb"]`,
      `${label} :: .alook-tn [data-shell]`,
      `${label} :: .alook-tn :is([data-slot="radio-group-item"], [data-slot="checkbox"])`,
    ]
    const baseline = collectUncoveredCssAnimations(label, css)
    for (const t of r1Targets) expect(baseline.losingTransitions).not.toContain(t)
    const pr2398R1 = collectUncoveredCssAnimations(label, css.slice(0, reduceIdx) + reducedBlock.replace(".alook-tn :is(", ".alook-tn :where("))
    for (const t of r1Targets) expect(pr2398R1.losingTransitions).toContain(t)

    const bad = collectUncoveredCssAnimations("bad.css", `
      @media (prefers-reduced-motion: reduce) { .early { transition: none; } }
      .early { transition: opacity 150ms ease; } .chip { transition: color 120ms ease; }
      .scope [data-slot="thumb"] { transition: transform 150ms ease; } .btn { transition: transform 150ms ease; }
      .imp { transition: transform 150ms ease !important; } .vp { transition: transform 150ms ease; }
      .dur { transition: transform 200ms ease; } .dur:active { transition-duration: 90ms; }
      .ps .pt { transition-property: transform; }
      .pulse { animation: pulse 1s infinite; } .card .spin { animation: spin 1s infinite; }
      .da { animation: spin 1s infinite; } .da.fast { animation-duration: 300ms; }
      @media (prefers-reduced-motion: reduce) {
        .scope :where([data-slot="thumb"]) { transition: none; }
        :where(.chip), :where(.card .btn), .imp { transition: none; }
        .dur { transition-duration: 0ms; } .pt { transition-property: none; }
        :where(.pulse), .card :where(.spin) { animation: none; } .da { animation-duration: 0.01ms; }
      }
      @media (max-width: 639px) and (prefers-reduced-motion: reduce) { .vp { transition: none; } }
    `)
    expect(bad.losingTransitions).toEqual([
      "bad.css :: .early", "bad.css :: .chip", 'bad.css :: .scope [data-slot="thumb"]', "bad.css :: .btn",
      "bad.css :: .imp", "bad.css :: .vp", "bad.css :: .dur:active", "bad.css :: .ps .pt",
    ])
    expect(bad.uncovered).toEqual(["bad.css :: .pulse", "bad.css :: .card .spin", "bad.css :: .da.fast"])

    const good = collectUncoveredCssAnimations("good.css", `
      .scope [data-slot="thumb"], .scope .btn { transition: transform 150ms ease; }
      .send { transition: width 200ms ease; } .send:enabled { transition: width 260ms ease; } .send:enabled:active { transition-duration: 90ms; }
      .inst { transition: transform 150ms ease, opacity 120ms ease; } .inst[data-instant="true"] { transition: opacity 120ms ease; }
      .pt { transition-property: transform; } .fade { transition: opacity 150ms ease, transform 200ms ease; }
      @media (prefers-reduced-motion: no-preference) { .opt { transition: transform 150ms ease; } }
      @media (prefers-reduced-motion: reduce) {
        .scope :is([data-slot="thumb"], [data-slot="check"]) { transition: none; }
        .btn { transition: none !important; } .send, .send:enabled { transition: none; }
        .inst { transition: opacity 120ms ease; } .pt { transition-property: none; } .fade { transition: opacity 120ms ease-out; }
      }
    `)
    expect(good.losingTransitions).toEqual([])
    expect(good.uncovered).toEqual([])
  })

  it("enforces brand transition parity and reduce blocks across all motion CSS", () => {
    const analyzed = getAllCssAnalysis()
    expect(analyzed.filter((e) => e.res.missingReduceBlock).map((e) => e.rel)).toEqual([])
    expect(
      analyzed
        .filter((e) => e.rel.startsWith("src/components/brand/"))
        .flatMap((e) => e.res.uncoveredTransitions),
    ).toEqual([])

    const analyze = collectUncoveredCssAnimations
    expect(analyze("brand.css", `
      .alook-tn [data-slot="switch"] { transition: background-color 160ms ease-out; }
      .alook-tn [data-slot="switch-thumb"] { transition: transform 150ms ease; }
      @media (prefers-reduced-motion: reduce) { .alook-tn [data-slot="switch-thumb"] { transition: none; } }
    `).uncoveredTransitions).toEqual(['brand.css :: .alook-tn [data-slot="switch"]'])
    expect(analyze("bad.css", ".link { transition: opacity 150ms ease; }").missingReduceBlock).toBe(true)
    expect(
      analyze("opt-in.css", "@media (prefers-reduced-motion: no-preference) { .card { animation: sway 300ms ease; } }")
        .missingReduceBlock,
    ).toBe(false)
    expect(analyze("multiline.css", `
      .scope :is(button, a):not([data-a], [data-b]) { transition-property: opacity, transform; }
      @media (prefers-reduced-motion: reduce) {
        .scope :is(button, a):not(\n [data-a],\n [data-b]\n) { transition: none; }
      }
    `).uncoveredTransitions).toEqual([])
    expect(analyze("good.css", `
      .link { transition: opacity 150ms ease; }
      @media (prefers-reduced-motion: reduce) { .link { transition: none; } }
    `).missingReduceBlock).toBe(false)
  })

  it("catches reverse-cascade outer hide overriding reduced-motion reveals (PR #2960 R1)", () => {
    const guideCss = readFileSync(GUIDE_MODULE_CSS_PATH, "utf8")
    const injectedPr2960R1 = guideCss.replace(
      ".stage [data-demo-frame]:first-child { visibility: visible; opacity: 1; }",
      ".stage [data-demo-frame]:first-child { visibility: visible; opacity: 1; }\n"
        + '[data-demo-status="static"] .stage [data-demo-frame]:not(:first-child) { display: none; }',
    )
    expect(
      collectUncoveredCssAnimations("blog/src/components/guides/guide.module.css", injectedPr2960R1)
        .overriddenReducedReveals,
    ).toEqual([
      'blog/src/components/guides/guide.module.css :: '
        + '[data-demo-status="static"] .stage [data-demo-frame]:not(:first-child) '
        + "overrides reduced-motion .demo .stage [data-demo-frame]",
    ])

    const syntheticBad = collectUncoveredCssAnimations("reverse-bad.css", `
      [data-state="static"] .stage .frame:not(:first-child) { display: none; }
      [data-demo-status="static"] [data-demo-frame]:not(:first-child) { display: none; }
      @media (prefers-reduced-motion: reduce) {
        .stage .frame { display: flex; visibility: visible; }
        .demo [data-demo-frame] { display: flex; }
        .stage .frame-ortho.active { display: flex; }
        .later-panel { visibility: visible; }
      }
      .stage .frame-ortho:not(:first-child) { display: none; }
      .later-panel { visibility: hidden; }
    `)
    expect(syntheticBad.overriddenReducedReveals).toEqual([
      "reverse-bad.css :: .later-panel overrides reduced-motion .later-panel",
      "reverse-bad.css :: .stage .frame-ortho:not(:first-child) overrides reduced-motion .stage .frame-ortho.active",
      'reverse-bad.css :: [data-demo-status="static"] [data-demo-frame]:not(:first-child) '
        + "overrides reduced-motion .demo [data-demo-frame]",
      'reverse-bad.css :: [data-state="static"] .stage .frame:not(:first-child) '
        + "overrides reduced-motion .stage .frame",
    ])

    const syntheticGood = collectUncoveredCssAnimations("reverse-good.css", `
      @media (prefers-reduced-motion: no-preference) {
        [data-state="static"] .stage .frame:not(:first-child) { display: none; }
      }
      @media not (prefers-reduced-motion: reduce) {
        .stage .not-reduce-only { display: none; }
      }
      .page .desktop-only.compact span { display: none; }
      [data-state="static"] .stage .rescued:not(:first-child) { display: none; }
      .panel { visibility: hidden; }
      @media (prefers-reduced-motion: reduce) {
        .stage .frame { display: flex; visibility: visible; }
        .stage .not-reduce-only { display: block; }
        .page .reduced-only span { display: inline; }
        .demo .stage .rescued { display: flex; }
        .demo [data-state="static"] .stage .rescued:not(:first-child) { display: flex; }
        .panel { visibility: visible; }
      }
    `)
    expect(syntheticGood.overriddenReducedReveals).toEqual([])
  })
})
