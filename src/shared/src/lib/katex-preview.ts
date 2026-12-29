import { skipLeadingIndent } from "./chat-markdown-scan"

const MAX_KATEX_UNWRAP_LENGTH = 2048
const MAX_KATEX_UNWRAP_DEPTH = 32

const KATEX_SKIP_ONLY_COLOR_MACROS = new Set(["color"])
const KATEX_ONE_COLOR_BODY_MACROS = new Set(["textcolor", "colorbox"])
const KATEX_TWO_COLOR_BODY_MACROS = new Set(["fcolorbox"])

const KATEX_TEXT_MACROS = new Set([
  "text",
  "textbf",
  "textit",
  "textrm",
  "textsf",
  "texttt",
  "textup",
  "textnormal",
  "textmd",
  "textsc",
  "textsl",
  "textcircled",
  "emph",
])

const KATEX_MATH_STYLE_MACROS = new Set([
  "mathrm",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
  "mathnormal",
  "mathcal",
  "mathbb",
  "mathfrak",
  "mathscr",
  "mathord",
  "mathllap",
  "mathrlap",
  "mathclap",
])

const KATEX_SIZE_MACROS = new Set([
  "tiny",
  "scriptsize",
  "footnotesize",
  "small",
  "normalsize",
  "large",
  "Large",
  "LARGE",
  "huge",
  "Huge",
])

const KATEX_SYMBOL_MACROS: Record<string, string> = {
  lt: "<",
  gt: ">",
  textless: "<",
  textgreater: ">",
  textbar: "|",
  textbackslash: "\\",
  textunderscore: "_",
  textbraceleft: "{",
  textbraceright: "}",
  quad: " ",
  qquad: " ",
}

const KATEX_ESCAPED_CHARS: Record<string, string> = {
  "&": "&",
  "%": "%",
  "_": "_",
  "#": "#",
  "{": "{",
  "}": "}",
  "$": "$",
  " ": " ",
  ",": " ",
  ";": " ",
  ":": " ",
  "!": "",
}

const MATH_MODE_DISALLOWED_CHARS = new Set(["+", "-", "=", "*", "/", "<", ">", "|", "&"])
const ALWAYS_DISALLOWED_CHARS = new Set(["^", "_", "$"])

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function skipOptionalBracketArg(input: string, pos: number, end: number): number | null {
  const start = skipLeadingIndent(input, pos, end)
  if (start >= end || input[start] !== "[") return pos
  let i = start + 1
  while (i < end) {
    const ch = input[i]
    if (ch === "\\") {
      if (i + 1 >= end) return null
      i += 2
      continue
    }
    if (ch === "{" || ch === "}" || ch === "[") return null
    if (ch === "]") return i + 1
    i += 1
  }
  return null
}

function skipBalancedGroup(input: string, pos: number, end: number, depth: number): number | null {
  let i = skipLeadingIndent(input, pos, end)
  if (i >= end || input[i] !== "{") return null
  let level = 0
  while (i < end) {
    const ch = input[i]
    if (ch === "\\") {
      if (i + 1 >= end) return null
      i += 2
      continue
    }
    if (ch === "{") {
      level += 1
      if (depth + level > MAX_KATEX_UNWRAP_DEPTH) return null
    } else if (ch === "}") {
      level -= 1
      if (level === 0) return i + 1
    }
    i += 1
  }
  return null
}

type KatexUnwrapState = {
  out: string[]
  hasStylingMacro: boolean
}

function unwrapKatexSegment(
  input: string,
  start: number,
  end: number,
  stopAtCloseBrace: boolean,
  depth: number,
  inTextMode: boolean,
  state: KatexUnwrapState,
): number | null {
  if (depth > MAX_KATEX_UNWRAP_DEPTH) return null
  let i = start
  while (i < end) {
    const ch = input[i]!
    if (ch === "{") {
      const next = unwrapKatexSegment(input, i + 1, end, true, depth + 1, inTextMode, state)
      if (next === null) return null
      i = next
      continue
    }
    if (ch === "}") {
      return stopAtCloseBrace ? i + 1 : null
    }
    if (ch === "\\") {
      if (i + 1 >= end) return null
      const nextChar = input[i + 1]!
      if (!isAsciiLetter(nextChar.charCodeAt(0))) {
        const mapped = KATEX_ESCAPED_CHARS[nextChar]
        if (mapped === undefined) return null
        if (mapped) state.out.push(mapped)
        i += 2
        continue
      }
      let nameEnd = i + 2
      while (nameEnd < end && isAsciiLetter(input.charCodeAt(nameEnd))) nameEnd += 1
      const macro = input.slice(i + 1, nameEnd)
      i = nameEnd

      if (KATEX_SKIP_ONLY_COLOR_MACROS.has(macro)) {
        const afterOpt = skipOptionalBracketArg(input, i, end)
        if (afterOpt === null) return null
        const afterColor = skipBalancedGroup(input, afterOpt, end, depth)
        if (afterColor === null) return null
        state.hasStylingMacro = true
        i = skipLeadingIndent(input, afterColor, end)
        continue
      }
      if (KATEX_ONE_COLOR_BODY_MACROS.has(macro) || KATEX_TWO_COLOR_BODY_MACROS.has(macro)) {
        let cursor = skipOptionalBracketArg(input, i, end)
        if (cursor === null) return null
        const colorArgs = KATEX_TWO_COLOR_BODY_MACROS.has(macro) ? 2 : 1
        for (let arg = 0; arg < colorArgs; arg += 1) {
          cursor = skipBalancedGroup(input, cursor, end, depth)
          if (cursor === null) return null
        }
        cursor = skipLeadingIndent(input, cursor, end)
        if (cursor >= end || input[cursor] !== "{") return null
        state.hasStylingMacro = true
        const afterBody = unwrapKatexSegment(input, cursor + 1, end, true, depth + 1, inTextMode, state)
        if (afterBody === null) return null
        i = afterBody
        continue
      }
      if (KATEX_TEXT_MACROS.has(macro) || KATEX_MATH_STYLE_MACROS.has(macro)) {
        const cursor = skipLeadingIndent(input, i, end)
        if (cursor >= end || input[cursor] !== "{") return null
        state.hasStylingMacro = true
        const nextTextMode = inTextMode || KATEX_TEXT_MACROS.has(macro)
        const afterBody = unwrapKatexSegment(input, cursor + 1, end, true, depth + 1, nextTextMode, state)
        if (afterBody === null) return null
        i = afterBody
        continue
      }
      if (KATEX_SIZE_MACROS.has(macro)) {
        state.hasStylingMacro = true
        i = skipLeadingIndent(input, i, end)
        continue
      }
      const symbol = KATEX_SYMBOL_MACROS[macro]
      if (symbol !== undefined) {
        state.out.push(symbol)
        i = skipLeadingIndent(input, i, end)
        continue
      }
      return null
    }
    if (ch === "~") {
      state.out.push(" ")
      i += 1
      continue
    }
    if (ALWAYS_DISALLOWED_CHARS.has(ch)) return null
    if (!inTextMode && MATH_MODE_DISALLOWED_CHARS.has(ch)) return null
    state.out.push(ch)
    i += 1
  }
  return stopAtCloseBrace ? null : i
}

/** Unwraps pure KaTeX styled-text macros (e.g. `\textcolor`, `\textbf`, `\text`) into plain readable text. */
export function unwrapKatexStyledText(raw: string): string | null {
  if (!raw || raw.length > MAX_KATEX_UNWRAP_LENGTH) return null
  if (!raw.includes("\\")) return null
  const state: KatexUnwrapState = { out: [], hasStylingMacro: false }
  const end = unwrapKatexSegment(raw, 0, raw.length, false, 0, false, state)
  if (end === null || !state.hasStylingMacro) return null
  const text = state.out.join("").replace(/\s+/gu, " ").trim()
  return text || null
}

export function formatMathPreviewText(raw: string): string {
  return unwrapKatexStyledText(raw) ?? `Math: ${raw}`
}
