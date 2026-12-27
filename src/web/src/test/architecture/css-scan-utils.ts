import { readdirSync } from "node:fs"
import path from "node:path"

const CSS_COMMENT_OR_STRING_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)/g
const CSS_STRING_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g

export interface CssDeclaration {
  property: string
  value: string
  rawValue: string
  important: boolean
}

export const stripCssComments = (css: string): string =>
  css.replace(CSS_COMMENT_OR_STRING_RE, (m) => (m.startsWith("/*") ? " " : m))

export const stripQuotedStrings = (value: string): string =>
  value.replace(CSS_STRING_RE, " ")

export function skipQuoted(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i += 1) {
    if (s[i] === "\\") i += 1
    else if (s[i] === s[start]) return i + 1
  }
  return s.length
}

export function findClose(s: string, start: number, open: string, close: string): number {
  let depth = 1
  for (let i = start + 1; i < s.length; i += 1) {
    if (s[i] === '"' || s[i] === "'") i = skipQuoted(s, i) - 1
    else if (s[i] === open) depth += 1
    else if (s[i] === close && --depth === 0) return i + 1
  }
  return s.length
}

// Balanced scanner invoking `onTop` outside quotes, (), and [].
// Return `true` or `-1` to stop early; return a non-negative index to jump cursor.
export function scanTopLevel(
  s: string,
  start: number,
  onTop: (i: number, ch: string) => number | boolean | void,
): number {
  for (let i = start; i < s.length; ) {
    const ch = s[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(s, i)
      continue
    }
    if (ch === "(" || ch === "[") {
      i = findClose(s, i, ch, ch === "(" ? ")" : "]")
      continue
    }
    const action = onTop(i, ch)
    if (action === true || action === -1) return i
    i = typeof action === "number" ? action : i + 1
  }
  return s.length
}

export function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = []
  let start = 0
  scanTopLevel(input, 0, (i, ch) => {
    if (ch !== sep) return
    const part = input.slice(start, i).trim()
    if (part) out.push(part)
    start = i + 1
  })
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

export function parseCssDecls(block: string): CssDeclaration[] {
  const out: CssDeclaration[] = []
  for (const item of splitTopLevel(block, ";")) {
    const idx = item.indexOf(":")
    if (idx === -1) continue
    const rawProp = item.slice(0, idx).trim()
    const rawValue = item.slice(idx + 1).trim()
    const important = /\s*!important\s*$/i.test(rawValue)
    const value = rawValue.replace(/\s*!important\s*$/i, "").trim()
    if (rawProp) out.push({ property: rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase(), value, rawValue, important })
  }
  return out
}

export const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export function listCssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name)
      return entry.isDirectory() ? listCssFiles(full) : entry.name.endsWith(".css") ? [full] : []
    })
    .sort(compareCodePoint)
}

export function splitWhitespaceTopLevel(value: string): string[] {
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

export function splitCombinatorParts(selector: string): string[] {
  const parts: string[] = []
  let start = 0
  scanTopLevel(selector, 0, (idx, ch) => {
    if (!/[\s>+~]/.test(ch)) return
    const part = selector.slice(start, idx).trim()
    if (part) parts.push(part)
    start = idx + 1
  })
  const tail = selector.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

export interface UnlayeredPropertyRule {
  selector: string
  order: number
}

function expandNestedSelectors(parents: string[], nestedList: string[]): string[] {
  const out: string[] = []
  for (const parent of parents) {
    for (const rawNested of nestedList) {
      const nested = rawNested.trim()
      if (!nested) continue
      if (!parent) out.push(nested)
      else if (nested.includes("&")) out.push(nested.replaceAll("&", parent))
      else out.push(`${parent} ${nested}`)
    }
  }
  return out
}

export function collectUnlayeredPropertyRules(
  css: string,
  property: string,
  inLayer = false,
  state = { order: 0 },
  out: UnlayeredPropertyRule[] = [],
  parentSelectors: string[] = [""],
): UnlayeredPropertyRule[] {
  const targetProp = property.toLowerCase()
  let i = 0
  let ownDecls = ""
  const emitOwnDecls = (): void => {
    if (inLayer || !ownDecls.trim()) return
    const resolvedParents = parentSelectors.filter(Boolean)
    if (resolvedParents.length === 0) return
    if (parseCssDecls(ownDecls).some((d) => d.property === targetProp)) {
      state.order += 1
      for (const sel of resolvedParents) out.push({ selector: sel, order: state.order })
    }
    ownDecls = ""
  }

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1
    if (i >= css.length) break
    const start = i
    const end = scanTopLevel(css, i, (_idx, ch) => ch === "{" || ch === ";")
    const header = css.slice(start, end).trim()
    if (end >= css.length || css[end] === ";") {
      if (header && !header.startsWith("@")) ownDecls += `${header};`
      i = end + 1
      continue
    }
    emitOwnDecls()
    const close = findClose(css, end, "{", "}")
    const body = css.slice(end + 1, close - 1)
    i = close

    if (header.startsWith("@")) {
      const isLayer = /^@layer\b/i.test(header)
      if (/^@(?:media|supports|layer|container|scope|starting-style)\b/i.test(header)) {
        collectUnlayeredPropertyRules(body, targetProp, inLayer || isLayer, state, out, parentSelectors)
      }
      continue
    }

    const expanded = expandNestedSelectors(parentSelectors, splitTopLevel(header, ","))
    collectUnlayeredPropertyRules(body, targetProp, inLayer, state, out, expanded)
  }
  emitOwnDecls()
  return out
}

export function stripNotPseudos(compound: string): string {
  let out = ""
  for (let i = 0; i < compound.length; ) {
    if (compound.startsWith(":not(", i)) {
      i = findClose(compound, i + 4, "(", ")")
      continue
    }
    out += compound[i]!
    i += 1
  }
  return out
}

export function hasPseudoElement(compound: string): boolean {
  for (let i = 0; i < compound.length; ) {
    if (compound[i] === "[") {
      i = findClose(compound, i, "[", "]")
      continue
    }
    if (compound[i] === ":" && compound[i + 1] === ":") return true
    i += 1
  }
  return false
}

export function extractLocalClassesFromCompound(
  compound: string,
  out = new Set<string>(),
): Set<string> {
  for (let i = 0; i < compound.length; ) {
    const ch = compound[i]!
    if (ch === "[") {
      i = findClose(compound, i, "[", "]")
      continue
    }
    if (ch === ":") {
      const fnMatch = /^:([a-zA-Z-]+)\(/.exec(compound.slice(i))
      if (fnMatch) {
        const openIdx = i + fnMatch[1]!.length + 1
        const closeIdx = findClose(compound, openIdx, "(", ")")
        const fnName = fnMatch[1]!.toLowerCase()
        if (fnName === "is" || fnName === "where") {
          for (const inner of splitTopLevel(compound.slice(openIdx + 1, closeIdx - 1), ",")) {
            const innerSubject = splitCombinatorParts(inner).at(-1)
            if (innerSubject) extractLocalClassesFromCompound(innerSubject, out)
          }
        }
        i = closeIdx
        continue
      }
    }
    if (ch === ".") {
      const clsMatch = /^\.([a-zA-Z_][a-zA-Z0-9_-]*)/.exec(compound.slice(i))
      if (clsMatch) {
        out.add(clsMatch[1]!)
        i += clsMatch[0].length
        continue
      }
    }
    i += 1
  }
  return out
}
