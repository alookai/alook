import {
  isValidInlineQuoteSourceRef,
  MAX_INLINE_QUOTE_REF_CHARS,
  unescapeInlineQuoteText,
} from "./inline-quote-syntax"

export const AUTOLINK_START_RE = /^(?:https?:\/\/|www\.)/i
export const POTENTIAL_ANGLE_AUTOLINK_RE = /<[^><\s]+[:@]/
export const GFM_TABLE_DELIMITER_LINE_RE =
  /(?:^|\n)[ \t]*(?:>[ \t]*)*(?:\|[ \t]*:?-+:?[ \t]*(?:\||$|\r|\n)|:?-+:?[ \t]*\|)/

const MAX_MULTILINE_INLINE_QUOTE_CHARS = 2048

export function matchInlineQuote(
  line: string,
  pos: number,
  allowMultiline = false,
  lastClosePos = -1,
): { value: string; end: number } | null {
  if (!line.startsWith("[[> ", pos)) return null
  if (allowMultiline && lastClosePos !== -1 && pos >= lastClosePos) return null
  const n = line.length
  let i = pos + 4
  if (i >= n) return null
  const first = line.charCodeAt(i)
  if (first === 47 || first === 35) {
    const refStart = i
    while (i < n) {
      const c = line.charCodeAt(i)
      if (c === 32) break
      if (c === 34 || c === 10 || c === 13 || i - refStart >= MAX_INLINE_QUOTE_REF_CHARS) return null
      i += 1
    }
    if (i >= n || line.charCodeAt(i) !== 32) return null
    if (!isValidInlineQuoteSourceRef(line.slice(refStart, i))) return null
    i += 1
  }
  if (i >= n || line.charCodeAt(i) !== 34) return null
  i += 1
  const bodyStart = i
  const scanLimit = allowMultiline ? Math.min(n, bodyStart + MAX_MULTILINE_INLINE_QUOTE_CHARS) : n
  let hasNonWhitespace = false
  let hasEscape = false
  let hasNewline = false
  while (i < scanLimit) {
    const c = line.charCodeAt(i)
    if (c === 10 || c === 13) {
      if (!allowMultiline) return null
      hasNewline = true
      i += 1
      continue
    }
    if (c === 92) {
      if (i + 1 >= scanLimit) return null
      const next = line.charCodeAt(i + 1)
      if (next === 10 || next === 13) return null
      hasNonWhitespace = true
      hasEscape = true
      i += 2
      continue
    }
    if (c === 34) {
      if (!hasNonWhitespace || i + 2 >= n || line.charCodeAt(i + 1) !== 93 || line.charCodeAt(i + 2) !== 93) {
        return null
      }
      const rawBody = line.slice(bodyStart, i)
      const unescaped = hasEscape ? unescapeInlineQuoteText(rawBody) : rawBody
      return {
        value: hasNewline ? unescaped.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim() : unescaped,
        end: i + 3,
      }
    }
    if (c > 32 && !/\s/.test(line[i]!)) hasNonWhitespace = true
    i += 1
  }
  return null
}

export function replaceInlineQuotesForPreview(text: string): string {
  if (!text.includes("[[> ")) return text
  const n = text.length
  const lastClosePos = text.lastIndexOf('"]]')
  if (lastClosePos === -1) return text
  const backticks = createBacktickScanState()
  let out = ""
  let plainStart = 0
  let i = 0
  while (i < n) {
    const c = text.charCodeAt(i)
    if (c === 92 && i + 1 < n) {
      i += 2
      continue
    }
    if (c === 96) {
      let run = 0
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run, backticks)
      i = closeEnd !== -1 ? closeEnd : i + run
      continue
    }
    if (c === 91 && text.startsWith("[[> ", i)) {
      const quote = matchInlineQuote(text, i, true, lastClosePos)
      if (quote) {
        if (i > plainStart) out += text.slice(plainStart, i)
        out += `“${quote.value}”`
        i = quote.end
        plainStart = i
        continue
      }
    }
    i += 1
  }
  if (plainStart === 0) return text
  if (plainStart < n) out += text.slice(plainStart)
  return out
}

export function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9
}

export function skipLeadingIndent(content: string, start: number, limit = content.length): number {
  let p = start
  while (p < limit && isHorizontalSpace(content.charCodeAt(p))) p += 1
  return p
}

export function getCodeFenceOpenerAt(
  text: string,
  indent: number,
  lineEnd: number,
): { charCode: number; len: number } | null {
  if (indent >= lineEnd) return null
  const ch = text.charCodeAt(indent)
  if (ch !== 96 && ch !== 126) return null
  let len = 0
  while (indent + len < lineEnd && text.charCodeAt(indent + len) === ch) len += 1
  if (len < 3) return null
  if (ch === 96) {
    const extraBacktick = text.indexOf("`", indent + len)
    if (extraBacktick !== -1 && extraBacktick < lineEnd) return null
  }
  return { charCode: ch, len }
}

export function getCodeFenceOpener(line: string, indent: number): { charCode: number; len: number } | null {
  return getCodeFenceOpenerAt(line, indent, line.length)
}

export function findCodeFenceEnd(text: string, lineStart: number, fenceChar: number, fenceLen: number): number {
  const n = text.length
  let pos = text.indexOf("\n", lineStart)
  if (pos === -1) return n
  pos += 1
  while (pos < n) {
    const nextNl = text.indexOf("\n", pos)
    const lineEnd = nextNl === -1 ? n : nextNl
    const indent = skipLeadingIndent(text, pos, lineEnd)
    if (indent - pos <= 3 && indent < lineEnd && text.charCodeAt(indent) === fenceChar) {
      let run = 0
      while (indent + run < lineEnd && text.charCodeAt(indent + run) === fenceChar) run += 1
      if (run >= fenceLen) {
        let rest = indent + run
        while (rest < lineEnd && isHorizontalSpace(text.charCodeAt(rest))) rest += 1
        if (rest === lineEnd || (rest === lineEnd - 1 && text.charCodeAt(rest) === 13)) {
          return nextNl === -1 ? n : nextNl + 1
        }
      }
    }
    if (nextNl === -1) return n
    pos = nextNl + 1
  }
  return n
}

export function collectTopLevelFencedCodeBlock(
  lines: readonly string[],
  startIdx: number,
  fenceChar: number,
  fenceLen: number,
  bodyLines?: string[],
): number {
  let idx = startIdx
  while (idx < lines.length) {
    const cur = lines[idx]!
    const p = skipLeadingIndent(cur, 0, cur.length)
    let run = 0
    while (p + run < cur.length && cur.charCodeAt(p + run) === fenceChar) run += 1
    if (run >= fenceLen && skipLeadingIndent(cur, p + run, cur.length) === cur.length) {
      return idx + 1
    }
    bodyLines?.push(cur)
    idx += 1
  }
  return idx
}

export interface BacktickScanState {
  indexedFrom: number
  runsByLen: Map<number, number[]> | null
  cursors: Map<number, number> | null
}

export function createBacktickScanState(): BacktickScanState {
  return { indexedFrom: -1, runsByLen: null, cursors: null }
}

function indexBacktickRuns(line: string, from: number, state: BacktickScanState): void {
  const runsByLen = new Map<number, number[]>()
  let pos = line.indexOf("`", from)
  while (pos !== -1) {
    let run = 1
    while (pos + run < line.length && line.charCodeAt(pos + run) === 96) run += 1
    let ends = runsByLen.get(run)
    if (!ends) {
      ends = []
      runsByLen.set(run, ends)
    }
    ends.push(pos + run)
    pos = line.indexOf("`", pos + run)
  }
  state.indexedFrom = from
  state.runsByLen = runsByLen
  state.cursors = new Map()
}

function lookupIndexedBacktickClose(
  state: BacktickScanState,
  searchStart: number,
  targetRun: number,
): number {
  const ends = state.runsByLen!.get(targetRun)
  if (!ends) return -1
  let cursor = state.cursors!.get(targetRun) ?? 0
  if (cursor > 0 && ends[cursor - 1]! - targetRun >= searchStart) cursor = 0
  while (cursor < ends.length && ends[cursor]! - targetRun < searchStart) cursor += 1
  state.cursors!.set(targetRun, cursor)
  return cursor < ends.length ? ends[cursor]! : -1
}

export function findMatchingBacktickClose(
  line: string,
  searchStart: number,
  targetRun: number,
  state?: BacktickScanState,
): number {
  if (state?.runsByLen && searchStart >= state.indexedFrom) {
    return lookupIndexedBacktickClose(state, searchStart, targetRun)
  }
  let j = line.indexOf("`", searchStart)
  let hops = 0
  while (j !== -1) {
    let run = 1
    while (j + run < line.length && line.charCodeAt(j + run) === 96) run += 1
    if (run === targetRun) return j + run
    j += run
    hops += 1
    if (state && hops >= 8) {
      indexBacktickRuns(line, searchStart, state)
      return lookupIndexedBacktickClose(state, j, targetRun)
    }
    j = line.indexOf("`", j)
  }
  if (state) {
    if (hops === 0) {
      state.indexedFrom = searchStart
      state.runsByLen = new Map()
      state.cursors = new Map()
    } else {
      indexBacktickRuns(line, searchStart, state)
    }
  }
  return -1
}

const SIMPLE_LINK_RE = /\[([^[\]`\\<@$*~_|&]+)\]\(([^\s\x00-\x1f\x7f()<>\\"']+)\)/y
const SIMPLE_IMAGE_RE = /!\[([^[\]`\\<@$*~_|&]*)\]\(([^\s\x00-\x1f\x7f()<>\\"']+)\)/y
const LITERAL_BRACKET_RE = /\[[^[\]`\\<@$^|*_~:;&]+\](?!\()/y

export function matchSimpleLink(line: string, bracketPos: number): { label: string; end: number } | null {
  SIMPLE_LINK_RE.lastIndex = bracketPos
  const match = SIMPLE_LINK_RE.exec(line)
  return match ? { label: match[1]!, end: SIMPLE_LINK_RE.lastIndex } : null
}

export function matchSimpleImage(line: string, bangPos: number): { alt: string; end: number } | null {
  SIMPLE_IMAGE_RE.lastIndex = bangPos
  const match = SIMPLE_IMAGE_RE.exec(line)
  return match ? { alt: match[1]!, end: SIMPLE_IMAGE_RE.lastIndex } : null
}

export function skipLiteralBracket(line: string, bracketPos: number): number {
  LITERAL_BRACKET_RE.lastIndex = bracketPos
  return LITERAL_BRACKET_RE.test(line) ? LITERAL_BRACKET_RE.lastIndex : -1
}

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/

export function splitLfLinesFailClosed(content: string): string[] | null {
  if ((content.length > 0 && content.charCodeAt(0) === 0xfeff) || CONTROL_CHAR_RE.test(content)) return null
  if (!content.includes("\r")) return content.split("\n")
  if (/\r(?!\n)/.test(content)) return null
  return content.split(/\r\n|\n/)
}
