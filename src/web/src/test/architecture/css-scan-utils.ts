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
