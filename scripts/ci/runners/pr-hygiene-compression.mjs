const MAX_LINE_LENGTH = 120
const MIN_EXEMPT_LITERAL_LENGTH = 40
const MAX_NON_LITERAL_LENGTH = 80
export const GENERATED_OR_NON_SOURCE_PATTERN = new RegExp([
  /\.(?:d\.[cm]?ts|min\.[cm]?js)$/.source,
  /^src\/(?:desktop\/src-tauri\/(?:gen|target)\/|web\/public\/(?:community-shell\/|sw\.js$)|benchmark\/)/.source,
  /(?:^|\/)(?:node_modules|dist|bundled|\.cache|\.next|\.turbo|\.wrangler|\.render-deps)(?:\/|$)/.source,
  /(?:^|\/)(?:storybook-static|coverage|out)(?:\/|$)/.source,
].join("|"))
const REGEX_PREV_PATTERN = new RegExp(`(?:${[
  /(?:^|[([,=!&|?:;{*%^~\n]|(?<!\+)\+|(?<!-)-|=>)/.source,
  /\b(?:return|throw|case|typeof|void|delete|in|of|new|else|await|yield|do|instanceof)\b/.source,
].join("|")})\\s*$`)
const STRING_LITERAL_STICKY = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/y
const REGEX_LITERAL_STICKY = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\n])+\/[a-z]*/iy
const PROP_KEY = String.raw`(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])`
const OBJECT_PROP_PATTERN = new RegExp(`^${PROP_KEY}\\s*:`)
const TS_TYPE_MEMBER_PATTERN = new RegExp(
  `^(?:readonly\\s+)?(?:(?:new\\s+)?(?:${PROP_KEY})?\\??\\s*`
    + `\\((?:[^()]|\\([^()]*\\))*\\)|${PROP_KEY}\\??)\\s*:(?!\\s*=)`,
)
const STATIC_IMPORT_EXPORT_PATTERN = new RegExp([
  /^import\s+(?:type\s+)?(?:["'{*]|[A-Za-z_$][\w$]*\s*(?:,|from\b))/.source,
  /^export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[A-Za-z_$][\w$]*)?)\s+from\b/.source,
].join("|"))
const HTML_ENTITY_END_PATTERN = /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d+|#x[0-9a-fA-F]+)$/
const URL_LITERAL_PATTERN = /https?:\/\//
const SHELL_CLI = "npm|pnpm|yarn|node|git|python3?|bash|sh|pwsh|powershell|wrangler|cargo|docker"
const SHELL_SUBCMD = "ci|install|run|build|exec|test|add|commit|push|fetch|checkout"
const SCRIPT_STMT_PATTERN = new RegExp([
  /^(?:const|let|var|export|local|readonly)\s+(?:[A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])\s*=/.source,
  /^(?:\[void\]\s*)?\$[A-Za-z_][\w$.:]*(?:\[[^[\]]*(?:\[[^[\]]*\][^[\]]*)*\])*\s*(?:[+\-*/%]?=(?!=)|\.[A-Za-z_]\w*\()/
    .source,
  /^(?:[A-Za-z_][\w$.[\]]*\s+[+\-*/%]?=(?!=)\s+|[A-Z][A-Z0-9_]+=(?!\s*$))/.source,
  /^(?:(?:if|else\s+if|elseif|elif|for|foreach|while|until|switch)\s*(?:\(|\[)|(?:try|catch|finally|else|do)\s*\{)/
    .source,
  /^(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(|^exit\s+\d+\b/.source,
  /^(?:return|throw)\s+(?:[-0-9"'`{[$!]|await\b|new\b|true\b|false\b|null\b|undefined\b)/.source,
  /^(?:return|throw)\s+[A-Za-z_$][\w$.]*(?:\s*[+\-*/%]\s*[A-Za-z0-9_$]+|\(|$|;)/.source,
  /^[A-Z][a-z]+-[A-Z][a-z]+\s+(?:-[A-Za-z]|\$|[A-Za-z0-9_]+_[A-Za-z0-9_]+)/.source,
  /^(?:set\s+[-+][a-zA-Z]|(?:cd|mkdir|rm|cp|mv|chmod|chown|echo|printf|curl|wget|kill|unset)\s+\S)/.source,
  `^(?:${SHELL_CLI})\\s+(?:[-/."'$]|(?:${SHELL_SUBCMD})\\b)`,
  /^(?:SELECT\b.+\bFROM\b|INSERT\s+INTO\b|UPDATE\s+\w+\s+SET\b|DELETE\s+FROM\b)/.source,
  /^(?:(?:CREATE|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b|ALTER\s+TABLE\b|PRAGMA\s+\w+)/.source,
  /^(?:BEGIN(?:\s+TRANSACTION)?|COMMIT|ROLLBACK)\s*$/.source,
].join("|"))
const LOWER_SQL_STMT_PATTERN = new RegExp([
  /^select\s+(?:\*|[a-z_]\w*(?:\s*,\s*[a-z_]\w*)*)\s+from\s+[a-z_]\w*\b/.source,
  /^insert\s+into\s+[a-z_]\w*.*\bvalues\s*\(/.source,
  /^update\s+[a-z_]\w*\s+set\s+[a-z_]\w*\s*=|^delete\s+from\s+[a-z_]\w*\s+where\b/.source,
].join("|"), "i")
const FIXTURE_OR_SNAP_PATTERN =
  /(?:^|\/)(?:__snapshots__|fixtures|test-fixtures)(?:\/|$)|\.snap$|(?:^|[/._-])fixtures?\.[cm]?[jt]sx?$/i
const JSX_PROSE_PATTERN = new RegExp(
  "^(?!(?:return|throw|yield|await|case|default|export|const|let|var|if|else|for|while|do|new)\\b)"
    + "(?![^<]*(?:&&|\\|\\|))[A-Za-z][^<=;{(:?>}]*<[A-Za-z][^>]*>[\\s\\S]*<\\/[A-Za-z]",
)
export const EMPTY_LEXICAL_STATE = Object.freeze({ inBlockComment: false, templateStack: Object.freeze([]) })

export function isHorizontalCompressionCheckedFile(filePath, isSkipped) {
  return typeof filePath === "string" && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(filePath) && !isSkipped?.(filePath)
    && !GENERATED_OR_NON_SOURCE_PATTERN.test(filePath) && !FIXTURE_OR_SNAP_PATTERN.test(filePath)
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
  const open = trimmed.endsWith(")") ? findMatchingDelimiter(trimmed, trimmed.length - 1, ")", "(", -1) : -1
  return open !== -1 && /\b(?:if|while|for|with)\s*$/.test(trimmed.slice(0, open))
}

function unescapeLiteralBody(body, quote) {
  return body.replace(quote === '"' ? /\\(["\\])/g : quote === "'" ? /\\(['\\])/g : /\\([`\\])/g, "$1")
}

function maskQuoted(text) {
  let out = ""
  for (let i = 0, quote = ""; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      const winPathQuote = quote === '"' && text[i + 1] === '"' && i > 0
        && /[A-Za-z0-9._:\\/-]/.test(text[i - 1]) && (i + 2 >= text.length || /[\s;,)\]}]/.test(text[i + 2]))
      if (ch === "\\" && !winPathQuote) {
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

function splitTopLevelBy(code, sep, isJsx = false, raw = code) {
  const parts = []
  for (let i = 0, start = 0, depth = 0; i <= code.length; i += 1) {
    const ch = code[i]
    if (ch && "{([".includes(ch)) depth += 1
    else if (ch && "})]".includes(ch)) depth = Math.max(0, depth - 1)
    else if (i === code.length || (ch === sep && depth === 0)) {
      const before = raw.slice(start, i)
      const keepSemi = i < code.length && sep === ";" && (
        ((isJsx || raw !== code) && HTML_ENTITY_END_PATTERN.test(before))
        || (isJsx && /<\/[A-Za-z][\w.-]*>\s*$/.test(before) && /^\s*<[A-Za-z/]/.test(raw.slice(i + 1)))
      )
      if (keepSemi) continue
      if (before.trim()) parts.push(before.trim())
      start = i + 1
    }
  }
  return parts
}

function isCallStatement(seg) {
  const match = /^(?:await\s+)?[A-Za-z_$][\w$.]*\(/.exec(seg)
  const close = match ? findMatchingDelimiter(maskQuoted(seg), match[0].length - 1, "(", ")") : -1
  return close !== -1 && /^(?:$|[.;|&)}\]])/.test(seg.slice(close + 1).trim())
}

function hasMultiScriptStatements(raw, masked) {
  if (!masked.includes(";")) return false
  const parts = splitTopLevelBy(masked, ";", false, raw)
  if (parts.length < 2 || isTypeMemberList(parts)) return false
  let count = 0
  for (const part of parts) {
    const isScript = SCRIPT_STMT_PATTERN.test(part) || LOWER_SQL_STMT_PATTERN.test(part) || isCallStatement(part)
    if (isScript && (count += 1) >= 2) return true
  }
  return false
}

function hasControlFlowBlock(masked) {
  if (/\b(?:do|else|try|finally)\s*\{/.test(masked)) return true
  const re = /\b(?:if|else\s+if|elseif|elif|for|foreach|while|until|switch|catch)\s*\(/g
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    const close = findMatchingDelimiter(masked, m.index + m[0].length - 1, "(", ")")
    if (close !== -1 && /^\s*\{/.test(masked.slice(close + 1))) return true
  }
  return false
}

function hasEmbeddedMultiStatementScript(text) {
  const masked = maskQuoted(text)
  if (hasMultiScriptStatements(text, masked)) return true
  if (!masked.includes("{")) return false
  for (let i = masked.indexOf("{"); i !== -1; i = masked.indexOf("{", i + 1)) {
    const close = findMatchingDelimiter(masked, i, "{", "}")
    if (close === -1) continue
    const bodyMasked = masked.slice(i + 1, close)
    if (hasMultiScriptStatements(text.slice(i + 1, close), bodyMasked)) return true
    if (hasControlFlowBlock(masked.slice(0, i + 1)) && hasControlFlowBlock(bodyMasked)) return true
  }
  return false
}

export function scanLineLexical(text, initialState) {
  let inBlockComment = initialState.inBlockComment
  const stack = [...initialState.templateStack]
  const literals = []
  const templateChunks = []
  const interpolations = []
  let tplStart = -1
  let tplParts = []
  let tplChunkStart = stack.length === 1 && stack[0] === -1 ? 0 : -1
  let interpStart = -1
  let closedMultilineEnd = -1
  let code = ""
  let codeWithoutComments = ""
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
        if (stack.length === 0) {
          const body = tplParts.join("_")
          const staticLen = tplParts.reduce((n, part) => n + part.length, 2)
          if (initialState.templateStack.length === 0 && tplStart !== -1) {
            literals.push({ kind: "template", start: tplStart, staticLen, body, quote: "`" })
          } else {
            if (body) templateChunks.push(body)
            closedMultilineEnd = i + 1
          }
          tplStart = -1
          tplParts = []
          code += '"'
        } else code += " "
      } else if (ch === "$" && text[i + 1] === "{") {
        codeWithoutComments += "${"
        if (stack.length === 1 && tplChunkStart !== -1) {
          flushTpl(i)
          interpStart = i + 2
        }
        stack[stack.length - 1] = 0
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
      if (stack.length === 0) {
        tplStart = i
        tplParts = []
        tplChunkStart = i + 1
      }
      stack.push(-1)
      code += stack.length === 1 ? '"' : " "
      continue
    }
    const tokenRe = ch === "'" || ch === '"' ? STRING_LITERAL_STICKY
      : ch === "/" && isRegexStart(stack.length > 0 ? text.slice(0, i) : code) ? REGEX_LITERAL_STICKY : null
    if (tokenRe) {
      tokenRe.lastIndex = i
      const match = tokenRe.exec(text)
      if (match) {
        codeWithoutComments += match[0]
        if (stack.length === 0) {
          code += '""'
          const isStr = tokenRe === STRING_LITERAL_STICKY
          const body = isStr ? match[0].slice(1, -1) : match[0]
          literals.push({
            kind: isStr ? "string" : "regex", start: i, staticLen: match[0].length, body, quote: isStr ? ch : "/",
          })
        } else code += " "
        i += match[0].length - 1
        continue
      }
      if (tokenRe === STRING_LITERAL_STICKY) break
    }
    if (stack.length > 0) {
      codeWithoutComments += ch
      if (ch === "{") stack[stack.length - 1] += 1
      else if (ch === "}") {
        stack[stack.length - 1] -= 1
        if (stack.length === 1 && stack[0] === -1) {
          if (interpStart !== -1) {
            interpolations.push(text.slice(interpStart, i))
            interpStart = -1
          }
          tplChunkStart = i + 1
        }
      }
      continue
    }
    code += ch
    codeWithoutComments += ch
  }
  if (stack.length === 1 && stack[0] === -1 && tplChunkStart !== -1) flushTpl(text.length)
  if (tplParts.length > 0) templateChunks.push(tplParts.join("_"))
  return {
    code, codeWithoutComments, literals, templateChunks, interpolations, tplStart, closedMultilineEnd,
    nextState: { inBlockComment, templateStack: stack },
  }
}

function bracedBlockAfter(code, fromIndex) {
  const match = /^\s*\{/.exec(code.slice(fromIndex))
  const close = match ? findMatchingDelimiter(code, fromIndex + match[0].length - 1, "{", "}") : -1
  return close === -1 ? null : { close, body: code.slice(fromIndex + match[0].length, close) }
}

function isTypeMemberList(segments) {
  return segments.length > 0 && segments.every((seg) => {
    let plain = seg
    while (/<[^<>]*>/.test(plain)) plain = plain.replace(/<[^<>]*>/g, "")
    return TS_TYPE_MEMBER_PATTERN.test(plain) && !/(?<![=!<>])=(?![=>])/.test(plain)
  })
}

function hasMultiPropObjectLiteral(code) {
  const hasThree = (s) => splitTopLevelBy(s, ",").filter((p) => OBJECT_PROP_PATTERN.test(p)).length >= 3
  if (hasThree(code)) return true
  for (let i = code.indexOf("{"); i !== -1; i = code.indexOf("{", i + 1)) {
    const b = bracedBlockAfter(code, i)
    if (b && !(/(?:^|[;\s])(?:export\s+)?(?:const|let|var)\s*$/.test(code.slice(0, i))
      && /^\s*(?::[^=]+)?=(?![=>])/.test(code.slice(b.close + 1))) && hasThree(b.body)) return true
  }
  return false
}

function hasCallbackMultiStatement(code, isJsx) {
  for (let i = code.indexOf("=>"); i !== -1; i = code.indexOf("=>", i + 2)) {
    const block = bracedBlockAfter(code, i + 2)
    const inner = block ? splitTopLevelBy(block.body, ";", isJsx) : []
    if (inner.length >= 2 && !isTypeMemberList(inner)) return true
  }
  return false
}

function findBlockMultiStatementIssue(code, isJsx) {
  if (hasCallbackMultiStatement(code, isJsx)) {
    return "packs multiple semicolon-separated statements into a single-line callback block"
  }
  const blockHead = /\b(?:(?:async\s+)?function\b[^(]*\(|(?:if|for(?:\s+await)?|while)\s*\(|else\s*\{)/g
  for (let m = blockHead.exec(code); m !== null; m = blockHead.exec(code)) {
    const isElse = /\belse\s*\{$/.test(m[0])
    const closeParen = isElse ? -1 : findMatchingDelimiter(code, m.index + m[0].length - 1, "(", ")")
    if (!isElse && closeParen === -1) continue
    const retSkip = !isElse && /\bfunction\b/.test(m[0])
      ? code.slice(closeParen + 1).match(/^\s*(?::[^{=]+)?/)[0].length : 0
    const block = bracedBlockAfter(code, isElse ? m.index + m[0].length - 1 : closeParen + 1 + retSkip)
    const inner = block ? splitTopLevelBy(block.body, ";", isJsx) : []
    if (inner.length >= 2 && !isTypeMemberList(inner)) {
      const kind = /\b(?:for|while)\b/.test(m[0]) ? " loop" : ""
      return `packs multiple semicolon-separated statements into a single-line${kind} block`
    }
  }
  return null
}

function findInterpolationIssue(expr, isJsx, isLongLine, depth = 0) {
  if (depth > 8) return null
  const scan = scanLineLexical(expr, EMPTY_LEXICAL_STATE)
  const blockIssue = findBlockMultiStatementIssue(scan.code, isJsx)
  if (blockIssue) return blockIssue
  if (isLongLine && hasMultiPropObjectLiteral(scan.code)) {
    return "compresses a multi-property object literal onto a single >120ch line"
  }
  for (const nested of scan.interpolations) {
    const nestedIssue = findInterpolationIssue(nested, isJsx, isLongLine, depth + 1)
    if (nestedIssue) return nestedIssue
  }
  return null
}

function isExemptLiteral(lit, effectiveLen) {
  return lit.staticLen >= MIN_EXEMPT_LITERAL_LENGTH && effectiveLen - lit.staticLen <= MAX_NON_LITERAL_LENGTH
}

function isExemptLongLine(isJsx, effectiveCode, scan, effectiveLen) {
  const { literals, closedMultilineEnd } = scan
  const effectiveTrimmed = effectiveCode.trim()
  if (STATIC_IMPORT_EXPORT_PATTERN.test(effectiveTrimmed)) return true
  if (isJsx && literals.some((lit) => {
    if (lit.kind === "regex" || !isExemptLiteral(lit, effectiveLen)) return false
    const before = effectiveCode.slice(0, lit.start)
    return /(?:^|[\s<])className\s*=\s*(?:\{[^}]*)?$/.test(before)
      || (/(?:^|[\s<])d\s*=\s*$/.test(before) && /^[MmZzLlHhVvCcSsQqTtAa0-9.,\s-]+$/.test(lit.body))
  })) return true
  if (literals.some((lit) => lit.kind !== "regex" && URL_LITERAL_PATTERN.test(lit.body)
    && isExemptLiteral(lit, effectiveLen))) return true
  if (closedMultilineEnd !== -1 && effectiveCode.slice(closedMultilineEnd).trim().length <= MAX_NON_LITERAL_LENGTH) {
    return true
  }
  return isJsx && JSX_PROSE_PATTERN.test(effectiveTrimmed)
}

export function findHorizontalCompressionIssue(filePath, lineContent, options) {
  if (!isHorizontalCompressionCheckedFile(filePath, options?.isSkipped)) return null
  const initialState = options?.lexicalState ?? EMPTY_LEXICAL_STATE
  const scan = options?.lexicalScan ?? scanLineLexical(lineContent, initialState)
  const { code, codeWithoutComments, literals, templateChunks, interpolations, tplStart, nextState } = scan
  const effectiveCode = codeWithoutComments.trimEnd()
  const effectiveLen = effectiveCode.length
  const isJsx = /\.[jt]sx$/.test(filePath)
  if (effectiveLen > MAX_LINE_LENGTH) {
    const candidates = [
      ...literals.filter((lit) => lit.kind !== "regex").map((lit) => unescapeLiteralBody(lit.body, lit.quote)),
      ...templateChunks,
    ]
    if (candidates.some(hasEmbeddedMultiStatementScript)) {
      return "packs multiple semicolon-separated script statements into a >120ch string literal"
    }
  }
  for (const expr of interpolations) {
    const interpIssue = findInterpolationIssue(expr, isJsx, effectiveLen > MAX_LINE_LENGTH)
    if (interpIssue) return interpIssue
  }
  const trimmed = code.trim()
  if (!trimmed) return null
  const countStmts = (s) => splitTopLevelBy(s, ";").length
  const ctrlMatch =
    /^\s*(?:(?:export\s+)?(?:async\s+)?function\b[^(]*\(|(?:(?:else\s+)?if|for(?:\s+await)?|while)\s*\()/.exec(code)
  const closeParen = ctrlMatch ? findMatchingDelimiter(code, ctrlMatch[0].length - 1, "(", ")") : -1
  const retSkip = closeParen !== -1 && /\bfunction\b/.test(ctrlMatch[0])
    ? code.slice(closeParen + 1).match(/^\s*(?::[^{=]+)?/)[0].length : 0
  const blockStart = closeParen !== -1
    ? closeParen + 1 + retSkip
    : /^\s*else\s*\{/.test(code) ? code.indexOf("{") : -1
  const singleBlock = blockStart === -1 ? null : bracedBlockAfter(code, blockStart)
  if (singleBlock && !code.slice(singleBlock.close + 1).trim() && countStmts(singleBlock.body) >= 2) {
    const kind = ctrlMatch && /^\s*(?:for|while)\b/.test(ctrlMatch[0]) ? " loop" : ""
    return `packs multiple semicolon-separated statements into a single-line${kind} block`
  }
  const tryMatch = effectiveLen > 90 ? /^\s*try\s*\{/.exec(code) : null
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
    if (hasHandler && !code.slice(cursor).trim()) return "packs a non-empty try/catch block onto a single >90ch line"
  }
  if (effectiveLen > MAX_LINE_LENGTH
    && /^\s*(?:export\s+)?(?:type|interface)\s+\w+[^{]*\{[^};]*;[^};]*;[^};]*;[^}]*\}\s*$/.test(code)) {
    return "packs a >=4-field type/interface declaration onto a single >120ch line"
  }
  if (initialState.templateStack.length === 0 && nextState.templateStack.length > 0) {
    if (effectiveCode.slice(0, tplStart).trimEnd().length > MAX_LINE_LENGTH
      && !STATIC_IMPORT_EXPORT_PATTERN.test(effectiveCode.trim())) return "exceeds 120 characters on a single line"
    return null
  }
  const topStatements = isJsx && /^<[A-Za-z]/.test(trimmed) && /<\/[A-Za-z]/.test(trimmed)
    ? [] : splitTopLevelBy(trimmed, ";", isJsx)
  if (topStatements.length >= 2 && !isTypeMemberList(topStatements)) {
    return "packs multiple semicolon-separated statements onto a single line"
  }
  if (hasCallbackMultiStatement(code, isJsx)) {
    return "packs multiple semicolon-separated statements into a single-line callback block"
  }
  if (effectiveLen <= MAX_LINE_LENGTH) return null
  if (hasMultiPropObjectLiteral(code)) return "compresses a multi-property object literal onto a single >120ch line"
  if (isExemptLongLine(isJsx, effectiveCode, scan, effectiveLen)) return null
  if (literals.length === 1 && isExemptLiteral(literals[0], effectiveLen)) return null
  return "exceeds 120 characters on a single line"
}
