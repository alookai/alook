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

export function extractChannelRefsFromText(content: string): string[] {
  if (!content.includes("/")) return []
  const stripped = content
    .replace(FENCED_CODE_RE, "\n")
    .replace(INLINE_CODE_RE, " ")
    .replace(URL_RE, " ")
  const matches: string[] = []
  const regex = new RegExp(CHANNEL_REF_RE.source, CHANNEL_REF_RE.flags)
  let match: RegExpExecArray | null
  while ((match = regex.exec(stripped)) !== null) {
    matches.push(match[0])
  }
  return matches
}
