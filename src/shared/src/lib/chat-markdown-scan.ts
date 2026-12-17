export const AUTOLINK_START_RE = /^(?:https?:\/\/|www\.)/i

export function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9
}

export function skipLeadingIndent(content: string, start: number, limit = content.length): number {
  let p = start
  while (p < limit && isHorizontalSpace(content.charCodeAt(p))) p += 1
  return p
}

export function getCodeFenceOpener(line: string, indent: number): { charCode: number; len: number } | null {
  if (indent >= line.length) return null
  const ch = line.charCodeAt(indent)
  if (ch !== 96 && ch !== 126) return null
  let len = 0
  while (indent + len < line.length && line.charCodeAt(indent + len) === ch) len += 1
  if (len < 3 || (ch === 96 && line.indexOf("`", indent + len) !== -1)) return null
  return { charCode: ch, len }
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

export function findMatchingBacktickClose(line: string, searchStart: number, targetRun: number): number {
  let j = searchStart
  while (j < line.length) {
    if (line.charCodeAt(j) === 96) {
      let run = 0
      while (j + run < line.length && line.charCodeAt(j + run) === 96) run += 1
      if (run === targetRun) return j + run
      j += run
      continue
    }
    j += 1
  }
  return -1
}

const SIMPLE_LINK_RE = /\[([^[\]`\\<@$*~_|&]+)\]\(([^\s\x00-\x1f\x7f()<>\\"']+)\)/y
const LITERAL_BRACKET_RE = /\[[^[\]`\\<@$^|*_~:;&]+\](?!\()/y

export function matchSimpleLink(line: string, bracketPos: number): { label: string; end: number } | null {
  SIMPLE_LINK_RE.lastIndex = bracketPos
  const match = SIMPLE_LINK_RE.exec(line)
  return match ? { label: match[1]!, end: SIMPLE_LINK_RE.lastIndex } : null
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
