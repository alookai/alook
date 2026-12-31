import {
  createBacktickScanState,
  findCodeFenceEnd,
  findMatchingBacktickClose,
  getCodeFenceOpenerAt,
  skipLeadingIndent,
} from "./markdown-code-scan"

export const REF_TERM = "\\p{Ps}\\p{Pe}\\p{Pi}\\p{Pf}\\p{Po}\\u2013\\u2014\\u2015"
// `/` and `#` belong to `\p{Po}` but are ref grammar delimiters, so they must not terminate a match.
const REF_TRAIL_TERM = `(?!/|#)[${REF_TERM}]`
// Allow brackets, quotes, CJK punctuation, and dashes before `/server#NNNN` while excluding URL/path/escape prefixes.
const SERVER_REF_LEAD = `(?<=^|\\s|(?![/:.\\\\#?&%@*!])[${REF_TERM}])`
const REF_SEG = `[^\\s/#${REF_TERM}]+`
const HANDLE_SEG = `${REF_SEG}#\\d{4,}`
const GROUP_SEG = "[0-9a-z]{8}"

export const CHANNEL_REF_RE = new RegExp(`(?<!/(?:[^\\s${REF_TERM}]|\\.)*)(?:(?:/${HANDLE_SEG}/${REF_SEG}|/\\.dm/${HANDLE_SEG}|/\\.group/${GROUP_SEG})(?:#\\d+|/#\\d+(?:#\\d+)?)?|/\\.work/${GROUP_SEG}(?:#\\d+)?)(?=\\s|$|${REF_TRAIL_TERM})`, "gu")

export const SERVER_REF_RE = new RegExp(`${SERVER_REF_LEAD}/${HANDLE_SEG}(?=\\s|$|${REF_TRAIL_TERM})`, "gu")

const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]"']+/gi

const CHANNEL_REF_PRECHECK_RE = /#\d{4}|\/\.(?:dm|group|work)\//

function stripCodeForChannelRefs(text: string): string {
  const hasBacktick = text.includes("`")
  const hasFenceCandidate = text.includes("```") || text.includes("~~~")
  if (!hasBacktick && !hasFenceCandidate) return text
  const n = text.length
  const backticks = hasBacktick ? createBacktickScanState() : undefined
  let out = ""
  let plainStart = 0
  let i = 0
  let atLineStart = true
  while (i < n) {
    if (atLineStart && hasFenceCandidate) {
      const nextNl = text.indexOf("\n", i)
      const lineEnd = nextNl === -1 ? n : nextNl
      const indent = skipLeadingIndent(text, i, lineEnd)
      if (nextNl !== -1 && indent - i <= 3) {
        const fence = getCodeFenceOpenerAt(text, indent, lineEnd)
        if (fence) {
          if (i > plainStart) out += text.slice(plainStart, i)
          out += "\n"
          i = findCodeFenceEnd(text, i, fence.charCode, fence.len)
          plainStart = i
          atLineStart = true
          continue
        }
      }
      atLineStart = false
    }
    if (!hasBacktick) {
      const nextNl = text.indexOf("\n", i)
      if (nextNl === -1) break
      i = nextNl + 1
      atLineStart = true
      continue
    }
    const c = text.charCodeAt(i)
    if (c === 10) {
      atLineStart = true
      i += 1
      continue
    }
    if (c === 96) {
      let run = 1
      while (i + run < n && text.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(text, i + run, run, backticks)
      if (closeEnd !== -1) {
        if (i > plainStart) out += text.slice(plainStart, i)
        out += " "
        i = closeEnd
        plainStart = i
      } else {
        i += run
      }
      continue
    }
    const nextBacktick = text.indexOf("`", i + 1)
    if (hasFenceCandidate) {
      const nextNl = text.indexOf("\n", i + 1)
      if (nextNl !== -1 && (nextBacktick === -1 || nextNl < nextBacktick)) {
        i = nextNl + 1
        atLineStart = true
        continue
      }
    }
    if (nextBacktick === -1) break
    i = nextBacktick
  }
  if (plainStart === 0) return text
  if (plainStart < n) out += text.slice(plainStart)
  return out
}

export function extractChannelRefsFromText(content: string): string[] {
  if (!content.includes("/") || !CHANNEL_REF_PRECHECK_RE.test(content)) return []
  let stripped = stripCodeForChannelRefs(content)
  if (stripped.includes("://")) {
    stripped = stripped.replace(URL_RE, " ")
  }
  const matches: string[] = []
  CHANNEL_REF_RE.lastIndex = 0
  try {
    let match: RegExpExecArray | null
    while ((match = CHANNEL_REF_RE.exec(stripped)) !== null) {
      matches.push(match[0])
    }
  } finally {
    CHANNEL_REF_RE.lastIndex = 0
  }
  return matches
}
