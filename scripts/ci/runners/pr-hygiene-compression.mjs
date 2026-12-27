const MAX_LINE_LENGTH = 120
const MIN_EXEMPT_LITERAL_LENGTH = 40
const MAX_NON_LITERAL_LENGTH = 80
const MSG_LEN = "exceeds 120 characters on a single line"
const MSG_OBJ = "compresses a multi-property object literal onto a single >120ch line"
const MSG_SCRIPT = "packs multiple semicolon-separated script statements into a >120ch string literal"
const union = (parts, flags) => new RegExp(parts.map((p) => (typeof p === "string" ? p : p.source)).join("|"), flags)
export const GENERATED_OR_NON_SOURCE_PATTERN = union([
  /\.(?:d\.[cm]?ts|min\.[cm]?js)$/,
  /^src\/(?:desktop\/src-tauri\/(?:gen|target)\/|web\/public\/(?:community-shell\/|sw\.js$)|benchmark\/)/,
  /(?:^|\/)(?:node_modules|dist|bundled|\.cache|\.next|\.turbo|\.wrangler|\.render-deps)(?:\/|$)/,
  /(?:^|\/)(?:storybook-static|coverage|out)(?:\/|$)/,
])
const REGEX_PREV_PATTERN = new RegExp(`(?:${union([
  /(?:^|[([,=!&|?:;{*%^~\n]|(?<!\+)\+|(?<!-)-|=>)/,
  /\b(?:return|throw|case|typeof|void|delete|in|of|new|else|await|yield|do|instanceof)\b/,
]).source})$`)
const STRING_LITERAL_STICKY = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/y
const PROP_KEY = String.raw`(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])`
const OBJECT_PROP_PATTERN = new RegExp(`^${PROP_KEY}\\s*:`)
const TS_TYPE_MEMBER_PATTERN = new RegExp(
  `^(?:readonly\\s+)?(?:(?:new\\s+)?(?:${PROP_KEY})?\\??\\s*`
    + `\\((?:[^()]|\\([^()]*\\))*\\)|${PROP_KEY}\\??)\\s*:(?!\\s*=)`,
)
const STATIC_IMPORT_EXPORT_PATTERN = union([
  /^import\s+(?:type\s+)?(?:["'{*]|[A-Za-z_$][\w$]*\s*(?:,|from\b))/,
  /^export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s+from\b/,
])
const HTML_ENTITY_END_PATTERN = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d{1,10}|#x[0-9a-fA-F]{1,8})$/
const SCRIPT_STMT_PATTERN = union([
  /^(?:const|let|var|export|local|readonly)\s+(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])\s*=/,
  /^(?:\[void\]\s*)?\$[A-Za-z_][\w$.:]*(?:\[[^[\]]*(?:\[[^[\]]*\][^[\]]*)*\])*\s*(?:[+\-*/%]?=(?!=)|\.[A-Za-z_]\w*\()/,
  /^(?:[A-Za-z_][\w$.[\]]*\s+[+\-*/%]?=(?!=)\s+|[A-Z][A-Z0-9_]+=(?!\s*$))/,
  /^(?:(?:if|else\s+if|elseif|elif|for|foreach|while|until|switch)\s*(?:\(|\[)|(?:try|catch|finally|else|do)\s*\{)/,
  /^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(|^exit\s+\d+\b/,
  /^(?:return|throw)\s+(?:[-0-9"'`{[$!]|await\b|new\b|true\b|false\b|null\b|undefined\b)/,
  /^(?:return|throw)\s+[A-Za-z_$][\w$.]*(?:\s*[+\-*/%]\s*[A-Za-z0-9_$]+|\(|$|;)/,
  /^[A-Z][a-z]+-[A-Z][a-z]+\s+(?:-[A-Za-z]|\$|[A-Za-z0-9_]+_[A-Za-z0-9_]+)/,
  /^(?:set\s+[-+][a-zA-Z]|(?:cd|mkdir|rm|cp|mv|chmod|chown|echo|printf|curl|wget|kill|unset)\s+\S)/,
  /^(?:npm|pnpm|yarn|node|git|python3?|bash|sh|pwsh|powershell|wrangler|cargo|docker)\s+/.source
    + /(?:[-/."'$]|(?:ci|install|run|build|exec|test|add|commit|push|fetch|checkout)\b)/.source,
  /^(?:SELECT\b[^{;]+\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b)/,
  /^(?:(?:CREATE|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b|ALTER\s+TABLE\b|PRAGMA\s+\w+)/,
  /^(?:BEGIN(?:\s+TRANSACTION)?|COMMIT|ROLLBACK)\s*$/,
])
const LOWER_SQL_STMT_PATTERN = union([
  /^select\s+(?:\*|[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s+from\s+[a-z_]\w*\b/,
  /^insert\s+into\s+[a-z_]\w*(?:\s*\([^()]*\))?\s+values\s*\(/,
  /^update\s+[a-z_]\w*\s+set\s+[a-z_]\w*\s*=|^delete\s+from\s+[a-z_]\w*\s+where\b/,
], "i")
const CF_PAREN_HEAD_PATTERN = /\b(?:if|elseif|elif|for(?:\s+await)?|foreach|while|until|switch|catch)$/
const CF_BARE_HEAD_PATTERN = /\b(?:do|else|try|catch|finally)$/
const FUNC_HEAD_PATTERN =
  /\bfunction(?:\s*\*(?:\s*[A-Za-z_$][\w$]*)?|\s+[A-Za-z_$][\w$]*)?(?:\s*<(?:[^<>]|<[^<>]*>)*>)?$/
const FIXTURE_OR_SNAP_PATTERN =
  /(?:^|\/)(?:__snapshots__|fixtures|test-fixtures)(?:\/|$)|\.snap$|(?:^|[/._-])fixtures?\.[cm]?[jt]sx?$/i
const JSX_PROSE_PATTERN = new RegExp(
  "^(?!(?:return|throw|yield|await|case|default|export|const|let|var|if|else|for|while|do|new)\\b)"
    + "(?![^<]*(?:&&|\\|\\|))[A-Za-z][^<=;{(:?>}]*<[A-Za-z][^>]*>[\\s\\S]*<\\/[A-Za-z]",
)
const WALK_STOP = Symbol("stop")
export const EMPTY_LEXICAL_STATE = Object.freeze({ inBlockComment: false, templateStack: Object.freeze([]) })

export function isHorizontalCompressionCheckedFile(filePath, isSkipped) {
  return typeof filePath === "string" && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(filePath) && !isSkipped?.(filePath)
    && !GENERATED_OR_NON_SOURCE_PATTERN.test(filePath) && !FIXTURE_OR_SNAP_PATTERN.test(filePath)
}

function buildDelimiterMaps(text) {
  const match = new Int32Array(text.length).fill(-1)
  const [parens, braces] = [[], []]
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const stack = ch === "(" || ch === ")" ? parens : ch === "{" || ch === "}" ? braces : null
    if (!stack) continue
    if (ch === "(" || ch === "{") stack.push(i)
    else if (stack.length > 0) match[match[i] = stack.pop()] = i
  }
  return match
}

function prevNonSpace(text, i) {
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  return i
}

function isRegexStart(source, endIndex, lastParen) {
  const last = prevNonSpace(source, endIndex - 1)
  if (REGEX_PREV_PATTERN.test(source.slice(Math.max(0, last - 23), last + 1))) return true
  const open = last >= 0 && source[last] === ")" && last === lastParen[1] ? lastParen[0] : -1
  return open !== -1 && /\b(?:if|while|for|with)\s*$/.test(source.slice(Math.max(0, open - 20), open))
}

function scanRegexLiteralEnd(text, start, state) {
  if (state.noMoreRegex) return -1
  if (state.lastSlash === -2) [state.lastSlash, state.lastBracket] = [text.lastIndexOf("/"), text.lastIndexOf("]")]
  if (start >= state.lastSlash) {
    state.noMoreRegex = true
    return -1
  }
  let inClass = false
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "\\") i += 1
    else if (inClass) inClass = ch !== "]"
    else if (ch === "[") {
      if (i < state.failedBracketEnd || i >= state.lastBracket || state.lastBracket >= state.lastSlash) {
        state.failedBracketEnd = Math.max(state.failedBracketEnd, state.lastBracket)
        return -1
      }
      inClass = true
    } else if (ch === "/") {
      let end = i + 1
      while (end < text.length && /[a-z]/i.test(text[end])) end += 1
      return end
    }
  }
  if (inClass) state.failedBracketEnd = text.length
  else state.noMoreRegex = true
  return -1
}

function maskQuoted(text) {
  let out = ""
  for (let i = 0, quote = ""; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      const winPath = quote === '"' && text[i + 1] === '"' && i > 0
        && /[A-Za-z0-9._:\\/-]/.test(text[i - 1]) && (i + 2 >= text.length || /[\s;,)\]}]/.test(text[i + 2]))
      if (ch === "\\" && i + 1 < text.length && !winPath) {
        out += "  "
        i += 1
      } else {
        out += " "
        if (ch === quote) quote = ""
      }
    } else if (ch === '"' || (ch === "'" && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])))) {
      quote = ch
      out += " "
    } else out += ch
  }
  return out
}

function isTypeMemberList(segments) {
  return segments.length > 0 && segments.every((seg) => {
    let plain = seg
    if (seg.includes("<") && seg.includes(">")) {
      const chunks = [""]
      for (const ch of seg) {
        if (ch === "<") chunks.push("<")
        else if (ch === ">" && chunks.length > 1) chunks.pop()
        else chunks[chunks.length - 1] += ch
      }
      plain = chunks.join("")
    }
    return TS_TYPE_MEMBER_PATTERN.test(plain) && !/(?<![=!<>])=(?![=>])/.test(plain)
  })
}

function hasMultiScriptParts(text, match, spans) {
  if (spans.length < 2) return false
  let count = 0
  for (const [start, end] of spans) {
    const seg = text.slice(start, Math.min(end, start + 256))
    let isScript = SCRIPT_STMT_PATTERN.test(seg) || LOWER_SQL_STMT_PATTERN.test(seg)
    if (!isScript) {
      const head = /^(?:await\s+)?[A-Za-z_$][\w$.]*\(/.exec(seg.slice(0, 128))
      const close = head ? match[start + head[0].length - 1] : -1
      let pos = close !== -1 && close < end ? close + 1 : -1
      while (pos !== -1 && pos < end && /\s/.test(text[pos])) pos += 1
      isScript = pos !== -1 && (pos >= end || ".;|&)}]".includes(text[pos]))
    }
    if (isScript && (count += 1) >= 2) return !isTypeMemberList(spans.map(([s, e]) => text.slice(s, e)))
  }
  return false
}

function braceHeaderKind(text, open, match, forScript = false) {
  const prev = prevNonSpace(text, open - 1)
  if (prev < 0) return null
  if (!forScript && text[prev] === ">" && text[prev - 1] === "=") return "callback"
  if (CF_BARE_HEAD_PATTERN.test(text.slice(Math.max(0, prev - 12), prev + 1))) return "block"
  let pClose = text[prev] === ")" ? prev : -1
  if (!forScript && pClose === -1) {
    let p = prev
    const minP = Math.max(0, prev - 96)
    while (p >= minP && !":={};)".includes(text[p])) p -= 1
    const before = p >= minP && text[p] === ":" ? prevNonSpace(text, p - 1) : -1
    if (before >= 0 && text[before] === ")") pClose = before
  }
  const headEnd = pClose !== -1 && match[pClose] !== -1 ? prevNonSpace(text, match[pClose] - 1) : -1
  if (headEnd < 0) return null
  const head = text.slice(Math.max(0, headEnd - 64), headEnd + 1)
  if (forScript) return CF_PAREN_HEAD_PATTERN.test(head) ? "block" : null
  if (pClose === prev && /\b(?:for(?:\s+await)?|while)$/.test(head)) return "loop"
  return (pClose === prev && /\b(?:if|switch|catch)$/.test(head)) || FUNC_HEAD_PATTERN.test(head) ? "block" : null
}

function walkBraceFrames(text, masked, sep, match, onOpen, onClose, isJsx = false) {
  const frames = [{ spans: [], partStart: 0, innerDepth: 0, meta: false }]
  const pushSpan = (frame, end) => {
    let start = frame.partStart
    while (start < end && /\s/.test(text[start])) start += 1
    while (end > start && /\s/.test(text[end - 1])) end -= 1
    if (start < end) frame.spans.push([start, end])
  }
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]
    const frame = frames[frames.length - 1]
    if (ch === "{" && match[i] !== -1) {
      const meta = onOpen(i, match[i])
      if (meta === WALK_STOP) return true
      frames.push({ spans: [], partStart: i + 1, innerDepth: 0, meta })
    } else if (ch === "}" && match[i] !== -1) {
      const closed = frames.pop()
      if (closed.spans.length > 0) pushSpan(closed, i)
      if (onClose(closed.spans, closed.meta)) return true
    } else if (ch === "(" || ch === "[" || ch === "{") frame.innerDepth += 1
    else if (ch === ")" || ch === "]" || ch === "}") frame.innerDepth = Math.max(0, frame.innerDepth - 1)
    else if (ch === sep && frame.innerDepth === 0) {
      if (sep === ";" && (HTML_ENTITY_END_PATTERN.test(text.slice(Math.max(frame.partStart, i - 36), i))
        || (isJsx && /<\/[A-Za-z][\w.-]*>\s*$/.test(text.slice(Math.max(frame.partStart, i - 40), i))
          && /^\s*<[A-Za-z/]/.test(text.slice(i + 1, i + 32))))) continue
      pushSpan(frame, i)
      frame.partStart = i + 1
    }
  }
  if (frames[0].spans.length > 0) pushSpan(frames[0], text.length)
  return onClose(frames[0].spans, frames[0].meta)
}

function hasEmbeddedMultiStatementScript(text) {
  const masked = maskQuoted(text)
  if (!masked.includes(";") && !masked.includes("{")) return false
  const match = buildDelimiterMaps(masked)
  let cfDepth = 0
  return walkBraceFrames(text, masked, ";", match, (open) => {
    const isCf = braceHeaderKind(masked, open, match, true) !== null
    if (isCf && cfDepth > 0) return WALK_STOP
    if (isCf) cfDepth += 1
    return isCf
  }, (spans, isCf) => {
    if (isCf) cfDepth -= 1
    return hasMultiScriptParts(text, match, spans)
  })
}

export function scanLineLexical(text, initialState) {
  let inBlockComment = initialState.inBlockComment
  const stack = [...initialState.templateStack]
  const startsInInterp = stack[stack.length - 1] >= 0
  const [literals, templateChunks, interpolations, parenStacks] = [[], [], [], [[]]]
  let lastParen = [-1, -1]
  const regexState = { lastSlash: -2, lastBracket: -1, failedBracketEnd: -1, noMoreRegex: false }
  let [tplStart, tplParts, tplChunkStart] = [-1, [], stack.length === 1 && stack[0] === -1 ? 0 : -1]
  let [interpStart, interpDepth] = startsInInterp && !inBlockComment ? [0, stack.length] : [-1, -1]
  let [closedMultilineEnd, code, codeWithoutComments] = [-1, "", ""]
  const flushTpl = (end) => {
    if (stack.length !== 1 || tplChunkStart === -1) return
    tplParts.push(text.slice(tplChunkStart, end))
    tplChunkStart = -1
  }
  for (let i = 0; i < text.length; i += 1) {
    if (inBlockComment) {
      const end = text.indexOf("*/", i)
      if (end === -1) break
      inBlockComment = false
      code += " "
      codeWithoutComments += " ".repeat(end + 2 - i)
      i = end + 1
      if (interpStart === -1 && stack[stack.length - 1] >= 0) [interpStart, interpDepth] = [end + 2, stack.length]
      continue
    }
    const ch = text[i]
    if (stack[stack.length - 1] === -1) {
      if (ch === "\\") {
        codeWithoutComments += text.slice(i, i + 2)
        i += 1
      } else if (ch === "`") {
        codeWithoutComments += ch
        flushTpl(i)
        stack.pop()
        if (parenStacks.length > 1) parenStacks.pop()
        else parenStacks[0] = []
        lastParen = [-1, -1]
        if (stack.length === 0) {
          const body = tplParts.join("_")
          const staticLen = tplParts.reduce((n, part) => n + part.length, 2)
          if (tplStart !== -1) literals.push({ kind: "template", start: tplStart, staticLen, body, quote: "`" })
          else {
            if (body) templateChunks.push(body)
            closedMultilineEnd = i + 1
          }
          ;[tplStart, tplParts] = [-1, []]
          code += '"'
        } else code += " "
      } else if (ch === "$" && text[i + 1] === "{") {
        codeWithoutComments += "${"
        if (stack.length === 1) flushTpl(i)
        stack[stack.length - 1] = 0
        if (interpStart === -1) [interpStart, interpDepth] = [i + 2, stack.length]
        i += 1
      } else codeWithoutComments += ch
      continue
    }
    if (ch === "/" && text[i + 1] === "/") break
    if (ch === "/" && text[i + 1] === "*") {
      inBlockComment = true
      codeWithoutComments += "  "
      i += 1
      continue
    }
    if (ch === "`") {
      codeWithoutComments += ch
      if (stack.length === 0) [tplStart, tplParts, tplChunkStart] = [i, [], i + 1]
      stack.push(-1)
      parenStacks.push([])
      lastParen = [-1, -1]
      code += stack.length === 1 ? '"' : " "
      continue
    }
    let raw = null
    if (ch === "'" || ch === '"') {
      STRING_LITERAL_STICKY.lastIndex = i
      raw = STRING_LITERAL_STICKY.exec(text)?.[0] ?? null
      if (!raw) break
    } else if (ch === "/"
      && isRegexStart(stack.length > 0 ? text : code, stack.length > 0 ? i : code.length, lastParen)) {
      const end = scanRegexLiteralEnd(text, i, regexState)
      if (end !== -1) raw = text.slice(i, end)
    }
    if (raw) {
      codeWithoutComments += raw
      if (stack.length === 0) {
        code += '""'
        const body = ch === "/" ? raw : raw.slice(1, -1)
        literals.push({ kind: ch === "/" ? "regex" : "string", start: i, staticLen: raw.length, body, quote: ch })
      } else code += " "
      i += raw.length - 1
      continue
    }
    const pos = stack.length > 0 ? i : code.length
    const pStack = parenStacks[parenStacks.length - 1]
    if (ch === "(") pStack.push(pos)
    else if (ch === ")") lastParen = [pStack.length > 0 ? pStack.pop() : -1, pos]
    if (stack.length > 0) {
      codeWithoutComments += ch
      if (ch === "{") stack[stack.length - 1] += 1
      else if (ch === "}" && (stack[stack.length - 1] -= 1) === -1) {
        if (interpStart !== -1 && stack.length === interpDepth) {
          interpolations.push(text.slice(interpStart, i))
          ;[interpStart, interpDepth] = [-1, -1]
        }
        if (stack.length === 1) tplChunkStart = i + 1
      }
      continue
    }
    code += ch
    codeWithoutComments += ch
  }
  if (stack.length === 1 && stack[0] === -1 && tplChunkStart !== -1) flushTpl(text.length)
  if (tplParts.length > 0) templateChunks.push(tplParts.join("_"))
  if (interpStart !== -1) interpolations.push(text.slice(interpStart))
  return {
    code, codeWithoutComments, literals, templateChunks, interpolations, tplStart, closedMultilineEnd, startsInInterp,
    nextState: { inBlockComment, templateStack: stack },
  }
}

function hasMultiPropObjectLiteral(code, match) {
  if (!code.includes(":")) return false
  return walkBraceFrames(code, code, ",", match, (open, close) => (
    /(?:^|[;\s])(?:export\s+)?(?:const|let|var)\s*$/.test(code.slice(Math.max(0, open - 32), open))
      && /^\s*(?::[^=]+)?=(?![=>])/.test(code.slice(close + 1, close + 129))
  ), (spans, skip) => !skip && spans.filter(([s, e]) => OBJECT_PROP_PATTERN.test(
    code.slice(s, Math.min(e, s + 80)),
  )).length >= 3)
}

function findSemiCompressionIssue(code, isJsx, match, checkRoot = false, ignoreBareQuote = false) {
  if (!code.includes(";") || (!checkRoot && !code.includes("{"))) return null
  let issue = null
  walkBraceFrames(code, code, ";", match, (open) => braceHeaderKind(code, open, match), (spans, kind) => {
    const items = !kind && ignoreBareQuote ? spans.filter(([s, e]) => e - s !== 1 || code[s] !== '"') : spans
    if ((!kind && !checkRoot) || items.length < 2 || isTypeMemberList(items.map(([s, e]) => code.slice(s, e)))) {
      return false
    }
    const label = kind === "callback" ? " callback" : kind === "loop" ? " loop" : ""
    issue = kind ? `packs multiple semicolon-separated statements into a single-line${label} block`
      : "packs multiple semicolon-separated statements onto a single line"
    return true
  }, isJsx)
  return issue
}

function hasScriptLiteral(scan) {
  const unescape = (body, q) => body.replace(q === '"' ? /\\(["\\])/g : q === "'" ? /\\(['\\])/g : /\\([`\\])/g, "$1")
  return scan.literals.some((lit) => lit.kind !== "regex"
    && hasEmbeddedMultiStatementScript(unescape(lit.body, lit.quote)))
    || scan.templateChunks.some(hasEmbeddedMultiStatementScript)
}

function findInterpolationIssue(expr, isJsx, isLongLine, depth = 0) {
  if (depth > 8) return "packs deeply nested template interpolations onto a single line"
  const scan = scanLineLexical(expr, EMPTY_LEXICAL_STATE)
  if (isLongLine && hasScriptLiteral(scan)) return MSG_SCRIPT
  let codeMap = null
  const getMap = () => (codeMap ??= buildDelimiterMaps(scan.code))
  const blockIssue = findSemiCompressionIssue(scan.code, isJsx, scan.code.includes("{") ? getMap() : null)
  if (blockIssue) return blockIssue
  if (isLongLine && scan.code.includes(":") && hasMultiPropObjectLiteral(scan.code, getMap())) return MSG_OBJ
  for (const nested of scan.interpolations) {
    const nestedIssue = findInterpolationIssue(nested, isJsx, isLongLine, depth + 1)
    if (nestedIssue) return nestedIssue
  }
  return null
}

function isExemptLongLine(isJsx, effectiveCode, scan, effectiveLen) {
  const { literals, closedMultilineEnd } = scan
  const okLit = (l) => l.staticLen >= MIN_EXEMPT_LITERAL_LENGTH
    && effectiveLen - l.staticLen <= MAX_NON_LITERAL_LENGTH
  const trimmed = effectiveCode.trim()
  if (STATIC_IMPORT_EXPORT_PATTERN.test(trimmed)) return true
  if (literals.some((l) => {
    if (l.kind === "regex" || !okLit(l)) return false
    if (/https?:\/\//.test(l.body)) return true
    const pre = isJsx ? effectiveCode.slice(0, l.start) : ""
    return isJsx && (/(?:^|[\s<])className\s*=\s*(?:\{[^}]*)?$/.test(pre)
      || (/(?:^|[\s<])d\s*=\s*$/.test(pre) && /^[MmZzLlHhVvCcSsQqTtAa0-9.,\s-]+$/.test(l.body)))
  })) return true
  return (closedMultilineEnd !== -1 && effectiveCode.slice(closedMultilineEnd).trim().length <= MAX_NON_LITERAL_LENGTH)
    || (isJsx && JSX_PROSE_PATTERN.test(trimmed)) || (literals.length === 1 && okLit(literals[0]))
}

export function findHorizontalCompressionIssue(filePath, lineContent, options) {
  if (!isHorizontalCompressionCheckedFile(filePath, options?.isSkipped)) return null
  const initialState = options?.lexicalState ?? EMPTY_LEXICAL_STATE
  const scan = options?.lexicalScan ?? scanLineLexical(lineContent, initialState)
  const { code, codeWithoutComments, interpolations, tplStart, startsInInterp, nextState } = scan
  const effectiveCode = codeWithoutComments.trimEnd()
  const effectiveLen = effectiveCode.length
  const isJsx = /\.[jt]sx$/.test(filePath)
  if (effectiveLen > MAX_LINE_LENGTH && hasScriptLiteral(scan)) return MSG_SCRIPT
  for (let idx = 0; idx < interpolations.length; idx += 1) {
    const expr = interpolations[idx]
    if (idx === 0 && startsInInterp) {
      const standalone = findHorizontalCompressionIssue(filePath, expr, { isSkipped: options?.isSkipped })
      if (standalone) return standalone
      if (expr.length > MAX_LINE_LENGTH || effectiveLen <= MAX_LINE_LENGTH) continue
    }
    const interpIssue = findInterpolationIssue(expr, isJsx, effectiveLen > MAX_LINE_LENGTH)
    if (interpIssue) return interpIssue
  }
  const trimmed = code.trim()
  if (!trimmed) return null
  let codeMap = null
  const getMap = () => (codeMap ??= buildDelimiterMaps(code))
  const tryMatch = effectiveLen > 90 ? /^\s*try\s*\{/.exec(code) : null
  const tryClose = tryMatch ? getMap()[tryMatch[0].length - 1] : -1
  if (tryClose !== -1 && /[^;\s]/.test(code.slice(tryMatch[0].length, tryClose))) {
    let cursor = tryClose + 1
    let hasHandler = false
    for (const pat of [/^\s*catch(?:\s*\([^()]*\))?\s*\{/, /^\s*finally\s*\{/]) {
      const m = pat.exec(code.slice(cursor))
      const close = m ? getMap()[cursor + m[0].length - 1] : -1
      if (close === -1) continue
      hasHandler ||= /[^;\s]/.test(code.slice(cursor + m[0].length, close))
      cursor = close + 1
    }
    if (hasHandler && !code.slice(cursor).trim()) return "packs a non-empty try/catch block onto a single >90ch line"
  }
  const opensTpl = initialState.templateStack.length === 0 && nextState.templateStack.length > 0
  const skipRoot = isJsx && /^<[A-Za-z]/.test(trimmed) && /<\/[A-Za-z]/.test(trimmed)
  const semiIssue = findSemiCompressionIssue(code, isJsx, code.includes(";") ? getMap() : null, !skipRoot, opensTpl)
  if (semiIssue) return semiIssue
  if (effectiveLen > MAX_LINE_LENGTH
    && /^\s*(?:export\s+)?(?:type|interface)\s+\w+[^{]*\{[^};]*;[^};]*;[^};]*;[^}]*\}\s*$/.test(code)) {
    return "packs a >=4-field type/interface declaration onto a single >120ch line"
  }
  if (opensTpl) {
    return effectiveCode.slice(0, tplStart).trimEnd().length > MAX_LINE_LENGTH
      && !STATIC_IMPORT_EXPORT_PATTERN.test(effectiveCode.trim()) ? MSG_LEN : null
  }
  if (effectiveLen <= MAX_LINE_LENGTH) return null
  if (code.includes(":") && hasMultiPropObjectLiteral(code, getMap())) return MSG_OBJ
  return isExemptLongLine(isJsx, effectiveCode, scan, effectiveLen) ? null : MSG_LEN
}
