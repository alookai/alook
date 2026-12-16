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

const FENCED_CODE_RE = /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)/g
const INLINE_CODE_RE = /(`+)[\s\S]*?\1/g
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]"']+/gi

const CHANNEL_REF_PRECHECK_RE = /#\d{4}|\/\.(?:dm|group|work)\//

export function extractChannelRefsFromText(content: string): string[] {
  if (!content.includes("/") || !CHANNEL_REF_PRECHECK_RE.test(content)) return []
  let stripped = content
  if (stripped.includes("`") || stripped.includes("~")) {
    stripped = stripped.replace(FENCED_CODE_RE, "\n").replace(INLINE_CODE_RE, " ")
  }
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
