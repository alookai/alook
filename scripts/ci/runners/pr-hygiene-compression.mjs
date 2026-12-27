const MAX_LINE_LENGTH = 120
const MIN_EXEMPT_LITERAL_LENGTH = 40
const MAX_NON_LITERAL_LENGTH = 80

export const GENERATED_OR_NON_SOURCE_PATTERN = new RegExp(
  [
    /\.(?:d\.[cm]?ts|min\.[cm]?js)$/.source,
    /^src\/desktop\/src-tauri\/(?:gen|target)\//.source,
    /^src\/web\/public\/(?:community-shell\/|sw\.js$)/.source,
    /^src\/benchmark\//.source,
    /(?:^|\/)(?:node_modules|dist|bundled|\.cache|\.next|\.turbo|\.wrangler)(?:\/|$)/.source,
    /(?:^|\/)(?:\.render-deps|storybook-static|coverage|out)(?:\/|$)/.source,
  ].join("|"),
)
const REGEX_PREV_PATTERN = new RegExp(
  `(?:${[
    /(?:^|[([,=!&|?:;{*%^~\n]|(?<!\+)\+|(?<!-)-|=>)/.source,
    /\b(?:return|throw|case|typeof|void|delete|in|of|new|else|await|yield|do|instanceof)\b/.source,
  ].join("|")})\\s*$`,
)
const STRING_LITERAL_STICKY = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/y
const REGEX_LITERAL_STICKY = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\n])+\/[a-z]*/iy
const PROP_KEY = String.raw`(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])`
const OBJECT_PROP_PATTERN = new RegExp(`^${PROP_KEY}\\s*:`)
const TS_TYPE_MEMBER_PATTERN = new RegExp(
  `^(?:readonly\\s+)?(?:(?:new\\s+)?(?:${PROP_KEY})?\\??\\s*`
    + `\\((?:[^()]|\\([^()]*\\))*\\)|${PROP_KEY}\\??)\\s*:(?!\\s*=)`,
)
const LONG_LINE_EXEMPT_PATTERN = new RegExp(
  [
    /^(?:import\b|export\s+(?:type\s+)?(?:\{.*\}|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s+from\b)/.source,
    /\bclassName\s*=/.source,
    /\bd\s*=\s*["'][MmZzLlHhVvCcSsQqTtAa0-9.,\s-]+["']/.source,
  ].join("|"),
)
const HTML_ENTITY_END_PATTERN = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d+|#x[0-9a-fA-F]+)$/
const URL_LITERAL_PATTERN = /https?:\/\//
const PS_CMDLET_VERBS = [
  "Get", "Set", "Add", "Remove", "New", "Start", "Stop", "Invoke", "Write", "Read",
  "Test", "Select", "Where", "ForEach", "Out", "ConvertFrom", "ConvertTo",
  "Import", "Export", "Join", "Split", "Copy", "Move", "Clear",
].join("|")
const SHELL_CMDS = [
  "cd", "mkdir", "rm", "cp", "mv", "chmod", "chown", "echo", "printf", "curl", "wget",
  "npm", "pnpm", "yarn", "node", "git", "python3?", "bash", "sh", "pwsh", "powershell",
  "wrangler", "cargo", "docker", "kill", "unset", "xargs",
].join("|")
const SCRIPT_STATEMENT_PATTERN = new RegExp(
  [
    /^(?:const|let|var|export|local|readonly)\s+[A-Za-z_$][\w$]*\b/.source,
    /^\$[A-Za-z_][\w$.:[\]]*\s*(?:[+\-*/%]?=(?!=))/.source,
    /^[A-Za-z_][\w$.[\]]*\s+[+\-*/%]?=(?!=)\s+/.source,
    /^[A-Z][A-Z0-9_]+=(?!\s*$)/.source,
    `\\b(?:${PS_CMDLET_VERBS})-[A-Z][A-Za-z]+\\b`,
    /^\[void\]\s*\$/.source,
    /^(?:if|else\s+if|elseif|elif|for|foreach|while|until|switch)\s*(?:\(|\[)/.source,
    /^(?:try|catch|finally|else)\s*\{/.source,
    /^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/.source,
    /^(?:return|throw)\s+(?:[-0-9"'`{[$!]|await\b|new\b|true\b|false\b|null\b|undefined\b|[A-Za-z_$][\w$.]*(?:\(|$|;))/
      .source,
    /^exit\s+\d+\b/.source,
    /^(?:await\s+)?\$?[A-Za-z_][\w$.]*\(/.source,
    /^set\s+[-+][a-zA-Z]/.source,
    `^(?:${SHELL_CMDS})\\s+\\S`,
  ].join("|"),
)
const SQL_STATEMENT_PATTERN = new RegExp(
  [
    /^(?:SELECT\b.+\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b)/.source,
    /^(?:CREATE|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b/.source,
    /^(?:ALTER\s+TABLE\b|PRAGMA\s+\w+|(?:BEGIN(?:\s+TRANSACTION)?|COMMIT|ROLLBACK)\s*$)/.source,
  ].join("|"),
  "i",
)

export const EMPTY_LEXICAL_STATE = Object.freeze({
  inBlockComment: false,
  templateStack: Object.freeze([]),
})

export function isHorizontalCompressionCheckedFile(filePath, isSkipped) {
  return (
    typeof filePath === "string"
    && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(filePath)
    && !isSkipped?.(filePath)
    && !GENERATED_OR_NON_SOURCE_PATTERN.test(filePath)
    && !/(?:^|\/)(?:__snapshots__|fixtures|test-fixtures)(?:\/|$)|\.snap$|(?:^|[/._-])fixtures?\.[cm]?[jt]sx?$/i.test(
      filePath,
    )
  )
}

function findMatchingDelimiter(code, start, open, close, step = 1) {
  for (let i = start, depth = 0; i >= 0 && i < code.length; i += step) {
    if (code[i] === open) depth += 1
    else if (code[i] === close && (depth -= 1) === 0) return i
  }
  return -1
}

function isRegexStart(codeBefore) {
  const trimmed = codeBefore.trimEnd()
  if (REGEX_PREV_PATTERN.test(trimmed)) return true
  const open = trimmed.endsWith(")")
    ? findMatchingDelimiter(trimmed, trimmed.length - 1, ")", "(", -1)
    : -1
  return open !== -1 && /\b(?:if|while|for|with)\s*$/.test(trimmed.slice(0, open))
}

function unescapeLiteralBody(body, quote) {
  if (quote === '"') return body.replace(/\\(["\\])/g, "$1")
  if (quote === "'") return body.replace(/\\(['\\])/g, "$1")
  return body.replace(/\\([`\\])/g, "$1")
}

function splitScriptStatements(text) {
  const parts = []
  let start = 0
  let depth = 0
  let quote = ""
  for (let i = 0; i <= text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === "\\") i += 1
      else if (ch === quote) quote = ""
      continue
    }
    if (ch === '"' || (ch === "'" && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])))) {
      quote = ch
      continue
    }
    if (ch && "{([".includes(ch)) depth += 1
    else if (ch && "})]".includes(ch)) depth = Math.max(0, depth - 1)
    else if (i === text.length || (ch === ";" && depth === 0)) {
      const segment = text.slice(start, i)
      if (i < text.length && HTML_ENTITY_END_PATTERN.test(segment)) continue
      if (segment.trim()) parts.push(segment.trim())
      start = i + 1
    }
  }
  return parts
}

function hasEmbeddedMultiStatementScript(text) {
  if (!text.includes(";")) return false
  const segments = splitScriptStatements(text)
  if (segments.length < 2) return false
  let scriptCount = 0
  for (const seg of segments) {
    if (SCRIPT_STATEMENT_PATTERN.test(seg) || SQL_STATEMENT_PATTERN.test(seg)) {
      scriptCount += 1
      if (scriptCount >= 2) return true
    }
  }
  return false
}

export function scanLineLexical(text, initialState) {
  let inBlockComment = initialState.inBlockComment
  const stack = [...initialState.templateStack]
  const literals = []
  const templateChunks = []
  let templateStart = -1
  let templateChunkStart = stack[stack.length - 1] === -1 ? 0 : -1
  let trailingCommentStart = -1
  let code = ""
  let codeLen = 0
  for (let i = 0; i < text.length; i += 1) {
    if (inBlockComment) {
      const end = text.indexOf("*/", i)
      if (end === -1) break
      inBlockComment = false
      code += " "
      i = end + 1
      continue
    }
    const ch = text[i]
    if (stack[stack.length - 1] === -1) {
      if (ch === "\\") i += 1
      else if (ch === "`") {
        stack.pop()
        if (stack.length === 0) {
          if (initialState.templateStack.length === 0 && templateStart !== -1) {
            literals.push({
              kind: "template",
              raw: text.slice(templateStart, i + 1),
              body: text.slice(templateStart + 1, i),
              quote: "`",
            })
          } else if (templateChunkStart !== -1) {
            templateChunks.push(text.slice(templateChunkStart, i))
          }
          templateStart = -1
          templateChunkStart = -1
          code += '"'
        } else {
          code += " "
        }
      } else if (ch === "$" && text[i + 1] === "{") {
        stack[stack.length - 1] = 0
        i += 1
      }
      continue
    }
    if (ch === "/" && text[i + 1] === "/") {
      if (stack.length === 0) trailingCommentStart = i
      break
    }
    if (ch === "/" && text[i + 1] === "*") {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === "`") {
      if (stack.length === 0) {
        templateStart = i
        templateChunkStart = i + 1
      }
      stack.push(-1)
      code += stack.length === 1 ? '"' : " "
      continue
    }
    const tokenRe =
      ch === "'" || ch === '"'
        ? STRING_LITERAL_STICKY
        : ch === "/" && isRegexStart(stack.length > 0 ? text.slice(0, i) : code)
          ? REGEX_LITERAL_STICKY
          : null
    if (tokenRe) {
      tokenRe.lastIndex = i
      const match = tokenRe.exec(text)
      if (match) {
        if (stack.length === 0) {
          code += '""'
          literals.push(
            tokenRe === STRING_LITERAL_STICKY
              ? { kind: "string", raw: match[0], body: match[0].slice(1, -1), quote: ch }
              : { kind: "regex", raw: match[0], body: match[0], quote: "/" },
          )
        } else {
          code += " "
        }
        i += match[0].length - 1
        continue
      }
      if (tokenRe === STRING_LITERAL_STICKY) break
    }
    if (stack.length > 0) {
      if (ch === "{") stack[stack.length - 1] += 1
      else if (ch === "}") {
        stack[stack.length - 1] -= 1
        if (stack.length === 1 && stack[0] === -1 && templateChunkStart === -1) {
          templateChunkStart = i + 1
        }
      }
      continue
    }
    code += ch
    codeLen += 1
  }
  if (stack.length > 0 && templateChunkStart !== -1) {
    templateChunks.push(text.slice(templateChunkStart))
  }
  return {
    code,
    codeLen,
    literals,
    templateChunks,
    templateStart,
    trailingCommentStart,
    nextState: { inBlockComment, templateStack: stack },
  }
}

function bracedBlockAfter(code, fromIndex) {
  const match = /^\s*\{/.exec(code.slice(fromIndex))
  const close = match
    ? findMatchingDelimiter(code, fromIndex + match[0].length - 1, "{", "}")
    : -1
  return close === -1 ? null : { close, body: code.slice(fromIndex + match[0].length, close) }
}

function splitTopLevelBy(code, sep, isJsx = false) {
  const parts = []
  for (let i = 0, start = 0, depth = 0; i <= code.length; i += 1) {
    const ch = code[i]
    if (ch && "{([".includes(ch)) depth += 1
    else if (ch && "})]".includes(ch)) depth = Math.max(0, depth - 1)
    else if (i === code.length || (ch === sep && depth === 0)) {
      const before = code.slice(start, i)
      if (
        i < code.length
        && isJsx
        && sep === ";"
        && (HTML_ENTITY_END_PATTERN.test(before)
          || (/<\/[A-Za-z][\w.-]*>\s*$/.test(before) && /^\s*<[A-Za-z/]/.test(code.slice(i + 1))))
      ) {
        continue
      }
      if (before.trim()) parts.push(before.trim())
      start = i + 1
    }
  }
  return parts
}

function isTypeMemberList(segments) {
  return (
    segments.length > 0
    && segments.every((seg) => {
      let plain = seg
      while (/<[^<>]*>/.test(plain)) plain = plain.replace(/<[^<>]*>/g, "")
      return TS_TYPE_MEMBER_PATTERN.test(plain) && !/(?<![=!<>])=(?![=>])/.test(plain)
    })
  )
}

function hasMultiPropObjectLiteral(code) {
  const hasThree = (s) =>
    splitTopLevelBy(s, ",").filter((p) => OBJECT_PROP_PATTERN.test(p)).length >= 3
  if (hasThree(code)) return true
  for (let i = code.indexOf("{"); i !== -1; i = code.indexOf("{", i + 1)) {
    const b = bracedBlockAfter(code, i)
    if (
      b
      && !(
        /(?:^|[;\s])(?:export\s+)?(?:const|let|var)\s*$/.test(code.slice(0, i))
        && /^\s*(?::[^=]+)?=(?![=>])/.test(code.slice(b.close + 1))
      )
      && hasThree(b.body)
    ) {
      return true
    }
  }
  return false
}

function isExemptLongUrlLine(literals, effectiveLen) {
  return literals.some(
    (lit) =>
      lit.kind !== "regex"
      && URL_LITERAL_PATTERN.test(lit.body)
      && lit.raw.length >= MIN_EXEMPT_LITERAL_LENGTH
      && effectiveLen - lit.raw.length <= MAX_NON_LITERAL_LENGTH,
  )
}

function isExemptSingleLiteralLine(literals, effectiveLen) {
  if (literals.length !== 1) return false
  const lit = literals[0]
  return (
    lit.raw.length >= MIN_EXEMPT_LITERAL_LENGTH
    && effectiveLen - lit.raw.length <= MAX_NON_LITERAL_LENGTH
  )
}

export function findHorizontalCompressionIssue(filePath, lineContent, options) {
  if (!isHorizontalCompressionCheckedFile(filePath, options?.isSkipped)) return null
  const initialState = options?.lexicalState ?? EMPTY_LEXICAL_STATE
  const { code, literals, templateChunks, templateStart, trailingCommentStart, nextState } =
    scanLineLexical(lineContent, initialState)
  if (lineContent.length > MAX_LINE_LENGTH) {
    const scriptCandidates = [
      ...literals
        .filter((lit) => lit.kind !== "regex")
        .map((lit) => unescapeLiteralBody(lit.body, lit.quote)),
      ...templateChunks,
    ]
    if (scriptCandidates.some(hasEmbeddedMultiStatementScript)) {
      return "packs multiple semicolon-separated script statements into a >120ch string literal"
    }
  }
  const trimmed = code.trim()
  if (!trimmed) return null
  const isJsx = /\.[jt]sx$/.test(filePath)
  const countStmts = (s) => splitTopLevelBy(s, ";").length
  const ctrlMatch =
    /^\s*(?:(?:export\s+)?(?:async\s+)?function\b[^(]*\(|(?:(?:else\s+)?if|for(?:\s+await)?|while)\s*\()/
      .exec(code)
  const closeParen = ctrlMatch
    ? findMatchingDelimiter(code, ctrlMatch[0].length - 1, "(", ")")
    : -1
  const retSkip =
    closeParen !== -1 && /\bfunction\b/.test(ctrlMatch[0])
      ? code.slice(closeParen + 1).match(/^\s*(?::[^{=]+)?/)[0].length
      : 0
  const blockStart =
    closeParen !== -1
      ? closeParen + 1 + retSkip
      : /^\s*else\s*\{/.test(code)
        ? code.indexOf("{")
        : -1
  const singleBlock = blockStart === -1 ? null : bracedBlockAfter(code, blockStart)
  if (singleBlock && !code.slice(singleBlock.close + 1).trim() && countStmts(singleBlock.body) >= 2) {
    const kind = ctrlMatch && /^\s*(?:for|while)\b/.test(ctrlMatch[0]) ? " loop" : ""
    return `packs multiple semicolon-separated statements into a single-line${kind} block`
  }
  const tryMatch = lineContent.length > 90 ? /^\s*try\s*\{/.exec(code) : null
  const tryBlock = tryMatch ? bracedBlockAfter(code, tryMatch[0].length - 1) : null
  if (tryBlock && countStmts(tryBlock.body) > 0) {
    let cursor = tryBlock.close + 1
    let hasHandler = false
    for (const pat of [/^\s*catch(?:\s*\([^)]*\))?\s*\{/, /^\s*finally\s*\{/]) {
      const m = pat.exec(code.slice(cursor))
      const b = m ? bracedBlockAfter(code, cursor + m[0].length - 1) : null
      if (!b) continue
      hasHandler ||= countStmts(b.body) > 0
      cursor = b.close + 1
    }
    if (hasHandler && !code.slice(cursor).trim()) {
      return "packs a non-empty try/catch block onto a single >90ch line"
    }
  }
  if (
    lineContent.length > MAX_LINE_LENGTH
    && /^\s*(?:export\s+)?(?:type|interface)\s+\w+[^{]*\{[^}]*;[^}]*;[^}]*;[^}]*\}\s*$/.test(code)
  ) {
    return "packs a >=4-field type/interface declaration onto a single >120ch line"
  }
  if (initialState.templateStack.length === 0 && nextState.templateStack.length > 0) {
    const prefixLen = lineContent.slice(0, templateStart).trimEnd().length
    if (prefixLen > MAX_LINE_LENGTH && !LONG_LINE_EXEMPT_PATTERN.test(lineContent.trim())) {
      return "exceeds 120 characters on a single line"
    }
    return null
  }
  const topStatements =
    isJsx && /^<[A-Za-z]/.test(trimmed) && /<\/[A-Za-z]/.test(trimmed)
      ? []
      : splitTopLevelBy(trimmed, ";", isJsx)
  if (topStatements.length >= 2 && !isTypeMemberList(topStatements)) {
    return "packs multiple semicolon-separated statements onto a single line"
  }
  for (let i = code.indexOf("=>"); i !== -1; i = code.indexOf("=>", i + 2)) {
    const block = bracedBlockAfter(code, i + 2)
    const inner = block ? splitTopLevelBy(block.body, ";", isJsx) : []
    if (inner.length >= 2 && !isTypeMemberList(inner)) {
      return "packs multiple semicolon-separated statements into a single-line callback block"
    }
  }
  const effectiveLen =
    trailingCommentStart === -1
      ? lineContent.length
      : lineContent.slice(0, trailingCommentStart).trimEnd().length
  if (effectiveLen <= MAX_LINE_LENGTH) return null
  if (LONG_LINE_EXEMPT_PATTERN.test(lineContent.trim())) return null
  if (isExemptLongUrlLine(literals, effectiveLen)) return null
  if (hasMultiPropObjectLiteral(code)) {
    return "compresses a multi-property object literal onto a single >120ch line"
  }
  if (isExemptSingleLiteralLine(literals, effectiveLen)) return null
  return "exceeds 120 characters on a single line"
}
