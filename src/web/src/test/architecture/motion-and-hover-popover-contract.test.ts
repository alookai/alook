import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const TECHNOSTALGIA_COMMUNITY_CSS_PATH = path.join(SRC_ROOT, "components/brand/technostalgia-community.css")
const ACTIVE_SESSIONS_COUNTER_PATH = path.join(SRC_ROOT, "components/community/shell/rail/active-sessions-rail-counter.tsx")

const POPOVER_MODULES = new Set(["@/components/ui/popover", "@base-ui/react/popover"])
const HOVER_EVENT_ATTRS = new Set(["onPointerEnter", "onMouseEnter"])

// Monotonic ratchet of pre-existing CSS animation rules lacking an effective prefers-reduced-motion
// override (either missing or losing cascade specificity/!important/order). Keep sorted; only shrink.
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

interface CssDeclaration {
  property: string
  value: string
  important: boolean
}

interface ParsedCssRule {
  selectors: string[]
  mediaStack: string[]
  declarations: CssDeclaration[]
  order: number
}

interface ParsedCompound {
  tag: string | null
  ids: Set<string>
  classes: Set<string>
  attrs: Map<string, Set<string>>
  pseudoEl: string | null
  pseudoClasses: Set<string>
  hasUnknownToken: boolean
}

interface SelectorChain {
  compounds: ParsedCompound[]
  combinators: Combinator[]
}

interface ParsedMediaClause {
  reducesMotion: boolean
  noPreferenceMotion: boolean
  extraConstraints: string[]
}

interface ReducedMotionOverride {
  expandedChains: SelectorChain[]
  specificity: Specificity
  important: boolean
  order: number
  kind: "animation" | "display-none"
  extraConstraints: Set<string>
}

interface AnimatedRuleEntry {
  selector: string
  expandedChains: SelectorChain[]
  specificity: Specificity
  important: boolean
  order: number
  hasImportantDisplay: boolean
  mediaConstraints: Set<string>
}

interface HoverPopoverCheckResult {
  inspectedHoverPopovers: string[]
  violations: string[]
}

function listFilesByExtension(dir: string, predicate: (fileName: string) => boolean): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listFilesByExtension(fullPath, predicate))
      continue
    }
    if (predicate(entry.name)) results.push(fullPath)
  }
  return results.sort()
}

function relFromSrc(filePath: string): string {
  return `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\" && i + 1 < text.length) {
      i += 2
      continue
    }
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
    if (ch === '"' || ch === "'") {
      i = skipQuoted(text, i)
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) depth -= 1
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

function splitTopLevel(input: string, isBreak: (ch: string) => boolean): string[] {
  const out: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(input, i)
      continue
    }
    if (ch === "(") parenDepth += 1
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1
    else if (ch === "[") bracketDepth += 1
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1
    else if (parenDepth === 0 && bracketDepth === 0 && isBreak(ch)) {
      const part = input.slice(start, i).trim()
      if (part) out.push(part)
      start = i + 1
    }
    i += 1
  }
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function scanStatementEnd(source: string, start: number): number {
  let parenDepth = 0
  let i = start
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i)
      continue
    }
    if (ch === "(") parenDepth += 1
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1
    else if ((ch === "{" || ch === ";") && parenDepth === 0) break
    i += 1
  }
  return i
}

function parseDeclarations(declBlock: string): CssDeclaration[] {
  const out: CssDeclaration[] = []
  for (const item of splitTopLevel(declBlock, (ch) => ch === ";")) {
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
    if (!declBuf.trim() || parentSelectors.length === 0) {
      declBuf = ""
      return
    }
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

    const endIdx = scanStatementEnd(body, i)
    const segment = body.slice(i, endIdx).trim()
    if (endIdx >= body.length) {
      if (segment && !segment.startsWith("@")) declBuf += `${segment};`
      break
    }
    if (body[endIdx] === ";") {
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

    const selectors = splitTopLevel(segment, (ch) => ch === ",")
    const effectiveSelectors = parentSelectors.length === 0
      ? selectors
      : parentSelectors.flatMap((ps) =>
          selectors.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`)),
        )
    walkCssBody(blockBody, mediaStack, effectiveSelectors, out, counter)
  }

  flushDecls()
}

function walkCssRules(css: string): ParsedCssRule[] {
  const out: ParsedCssRule[] = []
  walkCssBody(css, [], [], out, { value: 0 })
  return out
}

function compareSpecificity(a: Specificity, b: Specificity): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function maxSpecificity(list: Specificity[]): Specificity {
  let best: Specificity = [0, 0, 0]
  for (const item of list) {
    if (compareSpecificity(item, best) > 0) best = item
  }
  return best
}

function computeSelectorSpecificity(selector: string): Specificity {
  let a = 0
  let b = 0
  let c = 0

  for (let i = 0; i < selector.length; ) {
    const ch = selector[i]!
    if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~" || ch === "*") {
      i += 1
      continue
    }
    if (ch === "#") {
      const m = /^#[a-zA-Z0-9_-]+/.exec(selector.slice(i))
      if (m) {
        a += 1
        i += m[0].length
        continue
      }
    } else if (ch === ".") {
      const m = /^\.[a-zA-Z0-9_-]+/.exec(selector.slice(i))
      if (m) {
        b += 1
        i += m[0].length
        continue
      }
    } else if (ch === "[") {
      b += 1
      i = findMatchingDelim(selector, i, "[", "]")
      continue
    } else if (ch === ":" && selector[i + 1] === ":") {
      const m = /^::[a-zA-Z0-9_-]+/.exec(selector.slice(i))
      if (m) {
        c += 1
        i += m[0].length
        if (selector[i] === "(") i = findMatchingDelim(selector, i, "(", ")")
        continue
      }
    } else if (ch === ":") {
      const m = /^:([a-zA-Z0-9_-]+)/.exec(selector.slice(i))
      if (m) {
        const name = m[1]!.toLowerCase()
        i += m[0].length
        if (selector[i] === "(") {
          const closeEnd = findMatchingDelim(selector, i, "(", ")")
          const inner = selector.slice(i + 1, closeEnd - 1)
          i = closeEnd
          if (name === "where") {
            continue
          }
          if (name === "is" || name === "not" || name === "has" || name === "global") {
            const sub = maxSpecificity(splitTopLevel(inner, (x) => x === ",").map(computeSelectorSpecificity))
            a += sub[0]
            b += sub[1]
            c += sub[2]
            continue
          }
          b += 1
          const ofIdx = inner.toLowerCase().indexOf(" of ")
          if ((name === "nth-child" || name === "nth-last-child") && ofIdx !== -1) {
            const sub = maxSpecificity(
              splitTopLevel(inner.slice(ofIdx + 4), (x) => x === ",").map(computeSelectorSpecificity),
            )
            a += sub[0]
            b += sub[1]
            c += sub[2]
          }
          continue
        }
        b += 1
        continue
      }
    } else if (/[a-zA-Z]/.test(ch)) {
      const m = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(selector.slice(i))
      if (m) {
        c += 1
        i += m[0].length
        continue
      }
    }
    i += 1
  }

  return [a, b, c]
}

function expandFunctionalSelectors(selector: string): string[] {
  const match = /:(?:is|where|global)\(/.exec(selector)
  if (!match) return [selector.trim()]
  const openParen = match.index + match[0].length - 1
  const closeEnd = findMatchingDelim(selector, openParen, "(", ")")
  const inner = selector.slice(openParen + 1, closeEnd - 1)
  const prefix = selector.slice(0, match.index)
  const suffix = selector.slice(closeEnd)
  return splitTopLevel(inner, (ch) => ch === ",").flatMap((alt) =>
    expandFunctionalSelectors(`${prefix}${alt.trim()}${suffix}`),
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
  let i = 0

  const tagMatch = /^[a-zA-Z*][a-zA-Z0-9-]*/.exec(compound)
  if (tagMatch) {
    tag = tagMatch[0].toLowerCase()
    i = tagMatch[0].length
  }

  while (i < compound.length) {
    const ch = compound[i]!
    if (ch === "#") {
      const idMatch = /^#([a-zA-Z0-9_-]+)/.exec(compound.slice(i))
      if (idMatch) {
        ids.add(idMatch[1]!)
        i += idMatch[0].length
        continue
      }
      hasUnknownToken = true
      i += 1
      continue
    }
    if (ch === ".") {
      const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(compound.slice(i))
      if (clsMatch) {
        classes.add(clsMatch[1]!)
        i += clsMatch[0].length
        continue
      }
      hasUnknownToken = true
      i += 1
      continue
    }
    if (ch === "[") {
      const closeEnd = findMatchingDelim(compound, i, "[", "]")
      const inside = compound.slice(i + 1, closeEnd - 1).trim()
      const attrMatch = /^([a-zA-Z0-9_-]+)(?:\s*([~|^$*]?=)\s*(.*))?$/.exec(inside)
      if (attrMatch) {
        const name = attrMatch[1]!.toLowerCase()
        const val = attrMatch[3] ? attrMatch[3].trim().replace(/^["']|["']$/g, "") : null
        if (!attrs.has(name)) attrs.set(name, new Set())
        if (val !== null) attrs.get(name)!.add(`${attrMatch[2] ?? ""}${val}`)
      } else {
        hasUnknownToken = true
      }
      i = closeEnd
      continue
    }
    if (ch === ":" && compound[i + 1] === ":") {
      const peMatch = /^::[a-zA-Z0-9_-]+/.exec(compound.slice(i))
      if (peMatch) {
        pseudoEl = peMatch[0].toLowerCase()
        i += peMatch[0].length
        if (compound[i] === "(") i = findMatchingDelim(compound, i, "(", ")")
        continue
      }
      hasUnknownToken = true
      i += 2
      continue
    }
    if (ch === ":") {
      const start = i
      const pcMatch = /^:[a-zA-Z0-9_-]+/.exec(compound.slice(i))
      if (pcMatch) {
        i += pcMatch[0].length
        if (compound[i] === "(") i = findMatchingDelim(compound, i, "(", ")")
        pseudoClasses.add(compound.slice(start, i).replace(/\s+/g, " ").toLowerCase())
        continue
      }
      hasUnknownToken = true
      i += 1
      continue
    }
    hasUnknownToken = true
    i += 1
  }

  return { tag, ids, classes, attrs, pseudoEl, pseudoClasses, hasUnknownToken }
}

function parseSelectorChain(selector: string): SelectorChain {
  const compounds: ParsedCompound[] = []
  const combinators: Combinator[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let i = 0

  while (i < selector.length) {
    const ch = selector[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(selector, i)
      continue
    }
    if (ch === "(") {
      parenDepth += 1
      i += 1
      continue
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1
      i += 1
      continue
    }
    if (ch === "[") {
      bracketDepth += 1
      i += 1
      continue
    }
    if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1
      i += 1
      continue
    }

    if (parenDepth === 0 && bracketDepth === 0 && (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")) {
      const part = selector.slice(start, i).trim()
      if (part) compounds.push(parseCompound(part))

      let comb: Combinator = " "
      while (i < selector.length) {
        const c = selector[i]!
        if (c === ">" || c === "+" || c === "~") comb = c
        else if (!/\s/.test(c)) break
        i += 1
      }
      if (compounds.length > 0 && i < selector.length) combinators.push(comb)
      start = i
      continue
    }
    i += 1
  }

  const tail = selector.slice(start).trim()
  if (tail) compounds.push(parseCompound(tail))
  return { compounds, combinators }
}

function compoundSubsumes(reducer: ParsedCompound, target: ParsedCompound): boolean {
  if (reducer.hasUnknownToken) return false
  if (reducer.pseudoEl !== target.pseudoEl) return false
  if (reducer.tag && reducer.tag !== "*" && reducer.tag !== target.tag) return false
  for (const id of reducer.ids) {
    if (!target.ids.has(id)) return false
  }
  for (const cls of reducer.classes) {
    if (!target.classes.has(cls)) return false
  }
  for (const [name, vals] of reducer.attrs) {
    const targetVals = target.attrs.get(name)
    if (!targetVals) return false
    for (const val of vals) {
      if (!targetVals.has(val)) return false
    }
  }
  for (const pc of reducer.pseudoClasses) {
    if (!target.pseudoClasses.has(pc)) return false
  }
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
      return ti >= 0
        && target.combinators[ti] === reqComb
        && compoundSubsumes(rComp, target.compounds[ti]!)
        && matchFrom(ri - 1, ti)
    }

    if (reqComb === "~") {
      for (let ti = nextTi - 1; ti >= 0; ti -= 1) {
        const step = target.combinators[ti]!
        if (step !== "+" && step !== "~") break
        if (compoundSubsumes(rComp, target.compounds[ti]!) && matchFrom(ri - 1, ti)) return true
      }
      return false
    }

    let crossedHierarchy = false
    for (let ti = nextTi - 1; ti >= 0; ti -= 1) {
      const step = target.combinators[ti]!
      if (step === " " || step === ">") crossedHierarchy = true
      if (crossedHierarchy && compoundSubsumes(rComp, target.compounds[ti]!) && matchFrom(ri - 1, ti)) {
        return true
      }
    }
    return false
  }

  return matchFrom(rLen - 2, tLen - 1)
}

function parseMediaQueryList(header: string): ParsedMediaClause[] {
  const body = header.replace(/^@media\b/i, "").trim()
  return splitTopLevel(body, (ch) => ch === ",").map((rawClause) => {
    const normalized = rawClause.replace(/\s+/g, " ").trim().toLowerCase()
    const topNegated = /^not\s+/i.test(normalized)
    if (topNegated) {
      return { reducesMotion: false, noPreferenceMotion: false, extraConstraints: [normalized] }
    }

    const parts = normalized.split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean)

    let reducesMotion = false
    let noPreferenceMotion = false
    const extraConstraints: string[] = []

    for (const part of parts) {
      if (part === "all") continue
      if (/\bnot\s*\(/.test(part) && /prefers-reduced-motion/.test(part)) {
        extraConstraints.push(part)
        continue
      }
      if (/^\(\s*prefers-reduced-motion\s*(?::\s*reduce\s*)?\)$/.test(part)) {
        reducesMotion = true
        continue
      }
      if (/^\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)$/.test(part)) {
        noPreferenceMotion = true
        continue
      }
      extraConstraints.push(part)
    }

    return { reducesMotion, noPreferenceMotion, extraConstraints }
  })
}

function analyzeMediaStack(mediaStack: string[]): {
  isReduced: boolean
  isNoPreference: boolean
  extraConstraints: Set<string>
} {
  let isReduced = false
  let isNoPreference = false
  const extraConstraints = new Set<string>()

  for (const header of mediaStack) {
    const clauses = parseMediaQueryList(header)
    if (clauses.length === 0) continue

    const reducedClauses = clauses.filter((c) => c.reducesMotion)
    if (reducedClauses.length > 0) {
      isReduced = true
      const simplest = reducedClauses.reduce((a, b) =>
        a.extraConstraints.length <= b.extraConstraints.length ? a : b,
      )
      for (const c of simplest.extraConstraints) extraConstraints.add(c)
      continue
    }

    if (clauses.every((c) => c.noPreferenceMotion)) {
      isNoPreference = true
      continue
    }

    for (const c of clauses) {
      for (const constraint of c.extraConstraints) extraConstraints.add(constraint)
    }
  }

  return { isReduced, isNoPreference, extraConstraints }
}

function isZeroOrInstantDuration(value: string): boolean {
  const match = /^([0-9]*\.?[0-9]+)(m?s)$/i.exec(value.trim())
  if (!match) return false
  const amount = Number(match[1])
  const unit = match[2]!.toLowerCase()
  const ms = unit === "s" ? amount * 1000 : amount
  return ms <= 1
}

function overrideWinsCascade(override: ReducedMotionOverride, target: AnimatedRuleEntry): boolean {
  for (const constraint of override.extraConstraints) {
    if (!target.mediaConstraints.has(constraint)) return false
  }

  if (override.kind === "display-none") {
    if (!target.hasImportantDisplay) return true
    if (!override.important) return false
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
  const rules = walkCssRules(stripCssComments(cssText))
  const overrides: ReducedMotionOverride[] = []
  const animatedEntries: AnimatedRuleEntry[] = []

  for (const rule of rules) {
    const { isReduced, isNoPreference, extraConstraints } = analyzeMediaStack(rule.mediaStack)
    const hasImportantDisplay = rule.declarations.some((d) => d.property === "display" && d.important)

    for (const decl of rule.declarations) {
      const normalized = decl.value.trim().toLowerCase()
      if (isReduced) {
        let kind: "animation" | "display-none" | null = null
        if (
          (decl.property === "animation" || decl.property === "animation-name")
          && (normalized === "none" || /^alook-reduced-fade-(?:in|out)\b/.test(normalized))
        ) {
          kind = "animation"
        } else if (decl.property === "animation-duration" && isZeroOrInstantDuration(normalized)) {
          kind = "animation"
        } else if (decl.property === "display" && normalized === "none") {
          kind = "display-none"
        }

        if (kind) {
          for (const sel of rule.selectors) {
            overrides.push({
              expandedChains: expandFunctionalSelectors(sel).map(parseSelectorChain),
              specificity: computeSelectorSpecificity(sel),
              important: decl.important,
              order: rule.order,
              kind,
              extraConstraints,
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
              hasImportantDisplay,
              mediaConstraints: extraConstraints,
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

function getJsxAttribute(attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) return prop
  }
  return undefined
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression
    } else if (
      ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression
    } else {
      return current
    }
  }
}

function isTruthyJsxBooleanAttr(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr) return false
  if (!attr.initializer) return true
  if (ts.isJsxExpression(attr.initializer)) {
    if (!attr.initializer.expression) return false
    const inner = unwrapExpression(attr.initializer.expression)
    if (
      inner.kind === ts.SyntaxKind.FalseKeyword
      || inner.kind === ts.SyntaxKind.NullKeyword
      || (ts.isIdentifier(inner) && inner.text === "undefined")
    ) {
      return false
    }
    return true
  }
  return true
}

function isAlwaysTrueFunctionBody(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) {
    return unwrapExpression(body).kind === ts.SyntaxKind.TrueKeyword
  }
  if (body.statements.length === 1) {
    const only = body.statements[0]!
    if (ts.isReturnStatement(only) && only.expression) {
      return unwrapExpression(only.expression).kind === ts.SyntaxKind.TrueKeyword
    }
  }
  return false
}

function isSafeHoverInitialFocusExpr(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  if (inner.kind === ts.SyntaxKind.FalseKeyword) return true
  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
    return !isAlwaysTrueFunctionBody(inner.body)
  }
  if (ts.isConditionalExpression(inner)) {
    return isSafeHoverInitialFocusExpr(inner.whenTrue) && isSafeHoverInitialFocusExpr(inner.whenFalse)
  }
  return false
}

function isSafeHoverInitialFocusAttr(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr?.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) {
    return false
  }
  return isSafeHoverInitialFocusExpr(attr.initializer.expression)
}

function getJsxTagChain(tagName: ts.JsxTagNameExpression): string[] | null {
  if (ts.isIdentifier(tagName)) return [tagName.text]
  if (ts.isPropertyAccessExpression(tagName)) {
    const left = getJsxTagChain(tagName.expression as ts.JsxTagNameExpression)
    return left ? [...left, tagName.name.text] : null
  }
  return null
}

function isFunctionBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
  )
}

function collectHoverPopoverFocusViolations(fileLabel: string, sourceText: string): HoverPopoverCheckResult {
  const kind = fileLabel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, kind)

  const rootTags = new Set<string>()
  const triggerTags = new Set<string>()
  const popupTags = new Set<string>()
  const primitiveNamespaces = new Set<string>()
  const moduleNamespaces = new Set<string>()
  const uiNamespaces = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!POPOVER_MODULES.has(stmt.moduleSpecifier.text)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings) continue

    if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        const imported = spec.propertyName?.text ?? spec.name.text
        const local = spec.name.text
        if (stmt.moduleSpecifier.text === "@base-ui/react/popover" && imported === "Popover") {
          primitiveNamespaces.add(local)
        } else if (imported === "Popover") rootTags.add(local)
        else if (imported === "PopoverTrigger") triggerTags.add(local)
        else if (imported === "PopoverContent" || imported === "PopoverPopup") popupTags.add(local)
      }
    } else if (ts.isNamespaceImport(bindings)) {
      if (stmt.moduleSpecifier.text === "@base-ui/react/popover") {
        moduleNamespaces.add(bindings.name.text)
      } else {
        uiNamespaces.add(bindings.name.text)
      }
    }
  }

  if (rootTags.size === 0 && primitiveNamespaces.size === 0 && moduleNamespaces.size === 0 && uiNamespaces.size === 0) {
    return { inspectedHoverPopovers: [], violations: [] }
  }

  const uiExportByRole: Record<string, Set<string>> = {
    Root: new Set(["Popover"]),
    Trigger: new Set(["PopoverTrigger"]),
    Popup: new Set(["PopoverContent", "PopoverPopup"]),
  }

  const matchesTag = (tag: ts.JsxTagNameExpression, names: Set<string>, primitiveMember: string): boolean => {
    const chain = getJsxTagChain(tag)
    if (!chain) return false
    if (chain.length === 1) return names.has(chain[0]!)
    if (chain.length === 2) {
      return (primitiveNamespaces.has(chain[0]!) && chain[1] === primitiveMember)
        || (uiNamespaces.has(chain[0]!) && Boolean(uiExportByRole[primitiveMember]?.has(chain[1]!)))
    }
    if (chain.length === 3) {
      return moduleNamespaces.has(chain[0]!) && chain[1] === "Popover" && chain[2] === primitiveMember
    }
    return false
  }

  const hasHoverAttr = (attributes: ts.JsxAttributes): boolean =>
    attributes.properties.some(
      (prop) => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && HOVER_EVENT_ATTRS.has(prop.name.text),
    )

  const inspectedHoverPopovers: string[] = []
  const violations: string[] = []

  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && matchesTag(node.openingElement.tagName, rootTags, "Root")) {
      const isControlled = Boolean(getJsxAttribute(node.openingElement.attributes, "open"))
      let hasManualHover = hasHoverAttr(node.openingElement.attributes)
      let hasOpenOnHover = false
      const popups: Array<{ tag: string; line: number; initialFocusAttr: ts.JsxAttribute | undefined }> = []

      if (isControlled && !hasManualHover) {
        let cursor: ts.Node | undefined = node.parent
        while (cursor && !isFunctionBoundary(cursor)) {
          if (ts.isJsxElement(cursor)) {
            if (matchesTag(cursor.openingElement.tagName, rootTags, "Root")) break
            if (hasHoverAttr(cursor.openingElement.attributes)) {
              hasManualHover = true
              break
            }
          }
          cursor = cursor.parent
        }
      }

      const inspectTagElement = (tag: ts.JsxTagNameExpression, attributes: ts.JsxAttributes, insidePopupBody: boolean): boolean => {
        if (matchesTag(tag, popupTags, "Popup")) {
          if (hasHoverAttr(attributes)) hasManualHover = true
          popups.push({
            tag: tag.getText(sf),
            line: sf.getLineAndCharacterOfPosition(tag.getStart(sf)).line + 1,
            initialFocusAttr: getJsxAttribute(attributes, "initialFocus"),
          })
          return true
        }
        if (!insidePopupBody) {
          if (
            matchesTag(tag, triggerTags, "Trigger")
            && isTruthyJsxBooleanAttr(getJsxAttribute(attributes, "openOnHover"))
          ) {
            hasOpenOnHover = true
          }
          if (hasHoverAttr(attributes)) hasManualHover = true
          ts.forEachChild(attributes, (child) => walkSubtree(child, false))
        }
        return false
      }

      const walkSubtree = (sub: ts.Node, insidePopupBody: boolean) => {
        if (sub !== node && ts.isJsxElement(sub) && matchesTag(sub.openingElement.tagName, rootTags, "Root")) return
        if (ts.isJsxElement(sub)) {
          const isPopup = inspectTagElement(sub.openingElement.tagName, sub.openingElement.attributes, insidePopupBody)
          for (const child of sub.children) walkSubtree(child, insidePopupBody || isPopup)
          return
        }
        if (ts.isJsxSelfClosingElement(sub)) {
          inspectTagElement(sub.tagName, sub.attributes, insidePopupBody)
          return
        }
        ts.forEachChild(sub, (child) => walkSubtree(child, insidePopupBody))
      }

      walkSubtree(node, false)

      // Uncontrolled <Popover> + <PopoverTrigger openOnHover /> relies on Base UI's REASONS.triggerHover
      // to disable FloatingFocusManager on hover; manual hover or controlled openOnHover bypasses it.
      if ((hasManualHover || (isControlled && hasOpenOnHover)) && popups.length > 0) {
        inspectedHoverPopovers.push(fileLabel)
        for (const popup of popups) {
          if (!isSafeHoverInitialFocusAttr(popup.initialFocusAttr)) {
            violations.push(
              `${fileLabel}:${popup.line} <${popup.tag}> in hover-triggered <Popover> must pass explicit initialFocus={false} or a safe openType predicate to prevent hover focus hijacking`,
            )
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { inspectedHoverPopovers, violations }
}

describe("Reduced-motion CSS & hover-triggered Popover focus contracts", () => {
  it("enforces prefers-reduced-motion coverage across all src/web/src CSS animations with a monotonic legacy ratchet", () => {
    const sortedAllowlist = [...LEGACY_UNCOVERED_CSS_ANIMATIONS].sort((a, b) => a.localeCompare(b))
    expect([...LEGACY_UNCOVERED_CSS_ANIMATIONS]).toEqual(sortedAllowlist)
    expect(new Set(LEGACY_UNCOVERED_CSS_ANIMATIONS).size).toBe(LEGACY_UNCOVERED_CSS_ANIMATIONS.length)

    const cssFiles = listFilesByExtension(SRC_ROOT, (name) => name.endsWith(".css"))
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
    const newViolations = [...actualSet].filter((entry) => !allowlistSet.has(entry)).sort()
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

  it("catches cascade specificity/order misses, #id non-wildcards, combinators, @utility, and inverted @media queries", () => {
    const originalCss = readFileSync(TECHNOSTALGIA_COMMUNITY_CSS_PATH, "utf8")
    const reduceIdx = originalCss.lastIndexOf("@media (prefers-reduced-motion: reduce)")
    expect(reduceIdx).toBeGreaterThan(-1)
    const targetRe = /\[data-slot="active-sessions-dot-matrix"\]\[data-energized="true"\],?\s*/
    const beforeReduce = originalCss.slice(0, reduceIdx)
    const afterReduce = originalCss.slice(reduceIdx)
    expect(targetRe.test(afterReduce)).toBe(true)

    const regressed = collectUncoveredCssAnimations(
      "src/components/brand/technostalgia-community.css",
      beforeReduce + afterReduce.replace(targetRe, ""),
    )
    expect(regressed.uncovered).toEqual([
      'src/components/brand/technostalgia-community.css :: [data-slot="active-sessions-dot-matrix"][data-energized="true"]',
    ])

    const cascadeAndSyntaxBad = collectUncoveredCssAnimations(
      "synthetic-bad.css",
      `
        @media (prefers-reduced-motion: reduce) {
          .earlier { animation: none; }
        }
        .earlier { animation: spin 1s infinite; }
        .host:hover .bot { animation: peek 400ms ease-out; }
        .badge::before { animation: pulse 1.2s infinite; }
        .card { animation: drift 3s ease-in-out infinite; }
        .pill { animation-name: bounce; }
        .a .b { animation: slide 200ms ease-out; }
        .unmatched-id-target { animation: glow 1s infinite; }
        .inverted-media { animation: wiggle 1s infinite; }
        .viewport-only { animation: bob 2s infinite; }
        @utility unguarded-util {
          animation: pop 180ms ease-out;
        }
        @utility misordered-util {
          @media (prefers-reduced-motion: reduce) {
            animation: none;
          }
          animation: pop 180ms ease-out;
        }
        @media (prefers-reduced-motion: reduce) {
          .bot { animation: none; }
          .badge { animation: none; }
          .card:hover { animation: none; }
          .pill:not(.active) { animation: none; }
          .a > .b { animation: none; }
          #only-decor { animation: none; }
        }
        @media not (prefers-reduced-motion: reduce) {
          .inverted-media { animation: none; }
        }
        @media (max-width: 639px) and (prefers-reduced-motion: reduce) {
          .viewport-only { animation: none; }
        }
      `,
    )
    expect(cascadeAndSyntaxBad.uncovered).toEqual([
      "synthetic-bad.css :: .earlier",
      "synthetic-bad.css :: .host:hover .bot",
      "synthetic-bad.css :: .badge::before",
      "synthetic-bad.css :: .card",
      "synthetic-bad.css :: .pill",
      "synthetic-bad.css :: .a .b",
      "synthetic-bad.css :: .unmatched-id-target",
      "synthetic-bad.css :: .inverted-media",
      "synthetic-bad.css :: .viewport-only",
      "synthetic-bad.css :: .unguarded-util",
      "synthetic-bad.css :: .misordered-util",
    ])

    const syntheticGood = collectUncoveredCssAnimations(
      "synthetic-good.css",
      `
        .host:hover .bot { animation: peek 400ms ease-out; }
        [data-slot="dot"] circle[data-phase="halo"] { animation: halo 600ms both; }
        .spark { animation: rise 2s infinite; }
        .fast-cancel { animation: bounce 500ms ease-out; }
        .parent > .child { animation: slide 200ms ease-out; }
        @utility guarded-util {
          animation: pop 180ms ease-out;
          @media (prefers-reduced-motion: reduce) {
            animation: none;
          }
        }
        @media (prefers-reduced-motion: no-preference) {
          .opt-in { animation: sway 300ms ease-in-out; }
        }
        @media (prefers-reduced-motion: reduce) {
          .bot { animation: none !important; }
          [data-slot="dot"] circle[data-phase] { animation: none !important; }
          .spark { display: none; }
          .fast-cancel { animation-duration: 0.01ms; }
          .parent .child { animation: none; }
        }
      `,
    )
    expect(syntheticGood.uncovered).toEqual([])
  })

  it("requires every hover-triggered <Popover> popup across src/web/src to explicitly declare safe initialFocus", () => {
    const sourceFiles = listFilesByExtension(
      SRC_ROOT,
      (name) => /\.(?:ts|tsx)$/.test(name) && !/\.(?:test|spec|stories)\.(?:ts|tsx)$/.test(name),
    )
    const inspectedHoverPopovers: string[] = []
    const violations: string[] = []

    for (const filePath of sourceFiles) {
      const rel = relFromSrc(filePath)
      if (rel === "src/components/ui/popover.tsx") continue
      const text = readFileSync(filePath, "utf8")
      if (!/popover/i.test(text)) continue

      const result = collectHoverPopoverFocusViolations(rel, text)
      inspectedHoverPopovers.push(...result.inspectedHoverPopovers)
      violations.push(...result.violations)
    }

    expect(inspectedHoverPopovers).toContain(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
    )
    expect(violations).toEqual([])
  })

  it("catches unsafe initialFocus expressions, multi-level hover wrappers, namespace imports, and avoids openOnHover={false} false positives", () => {
    const originalTsx = readFileSync(ACTIVE_SESSIONS_COUNTER_PATH, "utf8")
    const initialFocusRe = /\binitialFocus=\{[^\n]+\}\s*\n?/
    expect(initialFocusRe.test(originalTsx)).toBe(true)

    const regressed = collectHoverPopoverFocusViolations(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
      originalTsx.replace(initialFocusRe, ""),
    )
    expect(regressed.violations).toHaveLength(1)
    expect(regressed.violations[0]).toContain("active-sessions-rail-counter.tsx")
    expect(regressed.violations[0]).toContain("<PopoverContent>")

    const syntheticBad = collectHoverPopoverFocusViolations(
      "synthetic-bad.tsx",
      `
        import * as p from "@base-ui/react/popover"
        import { Popover, PopoverContent, PopoverPopup, PopoverTrigger } from "@/components/ui/popover"
        export function ManualMouseHover({ someRef }: { someRef: React.RefObject<HTMLDivElement | null> }) {
          return (
            <>
              <Popover open={true}>
                <PopoverTrigger render={<button onMouseEnter={() => {}} />} />
                <PopoverContent initialFocus={undefined}>Undefined fallback</PopoverContent>
              </Popover>
              <Popover open={true}>
                <PopoverTrigger render={<button onMouseEnter={() => {}} />} />
                <PopoverContent initialFocus={(true as const)}>Paren true</PopoverContent>
              </Popover>
              <Popover open={true}>
                <PopoverTrigger render={<button onMouseEnter={() => {}} />} />
                <PopoverContent initialFocus={someRef}>Ref steals focus</PopoverContent>
              </Popover>
            </>
          )
        }
        export function MultiLevelWrapperAndNamespace() {
          return (
            <div onPointerEnter={() => {}}>
              <span>
                <p.Popover.Root open={true}>
                  <p.Popover.Trigger />
                  <p.Popover.Popup initialFocus={() => true}>Always true fn</p.Popover.Popup>
                </p.Popover.Root>
              </span>
            </div>
          )
        }
        export function ControlledOpenOnHover() {
          return (
            <Popover open={true}>
              <PopoverTrigger openOnHover />
              <PopoverPopup initialFocus={() => { return true }}>Block true fn</PopoverPopup>
            </Popover>
          )
        }
      `,
    )
    expect(syntheticBad.violations).toHaveLength(5)

    const syntheticGood = collectHoverPopoverFocusViolations(
      "synthetic-good.tsx",
      `
        import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
        export function NativeUncontrolledHover() {
          return (
            <Popover>
              <PopoverTrigger openOnHover delay={150} />
              <PopoverContent>Base UI disables FloatingFocusManager on trigger-hover</PopoverContent>
            </Popover>
          )
        }
        export function ControlledOpenOnHoverExplicitFalse() {
          return (
            <Popover open={true}>
              <PopoverTrigger openOnHover={false} />
              <PopoverContent>Not hover-triggered</PopoverContent>
            </Popover>
          )
        }
        export function ClickPopoverWithInnerRowHover() {
          return (
            <Popover>
              <PopoverTrigger />
              <PopoverContent>
                <div onPointerEnter={() => {}}>Row preview</div>
              </PopoverContent>
            </Popover>
          )
        }
      `,
    )
    expect(syntheticGood.violations).toEqual([])
  })
})
