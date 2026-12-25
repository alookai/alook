export const GENERATED_OR_NON_SOURCE_PATTERN = new RegExp([
  /\.(?:d\.[cm]?ts|min\.[cm]?js)$/.source,
  /^(?:src\/desktop\/src-tauri\/(?:gen|target)\/|src\/web\/public\/(?:community-shell\/|sw\.js$)|src\/benchmark\/)/.source,
  /(?:^|\/)(?:node_modules|dist|bundled|\.cache|\.next|\.turbo|\.wrangler|\.render-deps|storybook-static|coverage|out)(?:\/|$)/.source,
].join("|"))
const REGEX_PREV_PATTERN =
  /(?:^|[([,=!&|?:;{*%^~\n]|(?<!\+)\+|(?<!-)-|=>|\b(?:return|throw|case|typeof|void|delete|in|of|new|else|await|yield|do|instanceof))\s*$/
const STRING_LITERAL_STICKY = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/y
const REGEX_LITERAL_STICKY = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[\n])+\/[a-z]*/iy
const PROP_KEY = String.raw`(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])`
const OBJECT_PROP_PATTERN = new RegExp(`^${PROP_KEY}\\s*:`)
const TS_TYPE_MEMBER_PATTERN = new RegExp(
  `^(?:readonly\\s+)?(?:(?:new\\s+)?(?:${PROP_KEY})?\\??\\s*\\((?:[^()]|\\([^()]*\\))*\\)|${PROP_KEY}\\??)\\s*:(?!\\s*=)`)
const LONG_LINE_EXEMPT_PATTERN = new RegExp(
  /^(?:import\b|export\s+(?:type\s+)?\{.*\}\s+from\b|export\s+\*\s+from\b|<[A-Za-z])/.source
    + "|" + /\bclassName\s*=|\bd\s*=\s*["'][MmZzLlHhVvCcSsQqTtAa0-9.,\s-]+["']/.source)
export const EMPTY_LEXICAL_STATE = Object.freeze({ inBlockComment: false, templateStack: Object.freeze([]) })

export function isHorizontalCompressionCheckedFile(filePath, isSkipped) {
  return typeof filePath === "string" && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(filePath) && !isSkipped?.(filePath)
    && !GENERATED_OR_NON_SOURCE_PATTERN.test(filePath)
    && !/(?:^|\/)(?:__snapshots__|fixtures|test-fixtures)(?:\/|$)|\.snap$|(?:^|[/._-])fixtures?\.[cm]?[jt]sx?$/i.test(filePath)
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

export function scanLineLexical(text, initialState) {
  let inBlockComment = initialState.inBlockComment
  const stack = [...initialState.templateStack]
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
        code += stack.length === 0 ? '"' : " "
      } else if (ch === "$" && text[i + 1] === "{") {
        stack[stack.length - 1] = 0
        i += 1
      }
      continue
    }
    if (ch === "/" && text[i + 1] === "/") break
    if (ch === "/" && text[i + 1] === "*") {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === "`") {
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
        code += stack.length === 0 ? '""' : " "
        i += match[0].length - 1
        continue
      }
      if (tokenRe === STRING_LITERAL_STICKY) break
    }
    if (stack.length > 0) {
      if (ch === "{") stack[stack.length - 1] += 1
      else if (ch === "}") stack[stack.length - 1] -= 1
      continue
    }
    code += ch
    codeLen += 1
  }
  return { code, codeLen, nextState: { inBlockComment, templateStack: stack } }
}

function bracedBlockAfter(code, fromIndex) {
  const match = /^\s*\{/.exec(code.slice(fromIndex))
  const close = match ? findMatchingDelimiter(code, fromIndex + match[0].length - 1, "{", "}") : -1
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
      if (i < code.length && isJsx && sep === ";" && (
        /&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d+|#x[0-9a-fA-F]+)$/.test(before)
        || (/<\/[A-Za-z][\w.-]*>\s*$/.test(before) && /^\s*<[A-Za-z/]/.test(code.slice(i + 1)))
      )) continue
      if (before.trim()) parts.push(before.trim())
      start = i + 1
    }
  }
  return parts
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

export function findHorizontalCompressionIssue(filePath, lineContent, options) {
  if (!isHorizontalCompressionCheckedFile(filePath, options?.isSkipped)) return null
  const initialState = options?.lexicalState ?? EMPTY_LEXICAL_STATE
  const { code, codeLen, nextState } = scanLineLexical(lineContent, initialState)
  const trimmed = code.trim()
  if (!trimmed) return null
  const isJsx = /\.[jt]sx$/.test(filePath)
  const countStmts = (s) => splitTopLevelBy(s, ";").length
  const ctrlMatch =
    /^\s*(?:(?:export\s+)?(?:async\s+)?function\b[^(]*\(|(?:(?:else\s+)?if|for(?:\s+await)?|while)\s*\()/.exec(code)
  const closeParen = ctrlMatch ? findMatchingDelimiter(code, ctrlMatch[0].length - 1, "(", ")") : -1
  const retSkip = closeParen !== -1 && /\bfunction\b/.test(ctrlMatch[0])
    ? code.slice(closeParen + 1).match(/^\s*(?::[^{=]+)?/)[0].length : 0
  const blockStart = closeParen !== -1 ? closeParen + 1 + retSkip : (/^\s*else\s*\{/.test(code) ? code.indexOf("{") : -1)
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
    if (hasHandler && !code.slice(cursor).trim()) return "packs a non-empty try/catch block onto a single >90ch line"
  }
  if (lineContent.length > 140
    && /^\s*(?:export\s+)?(?:type|interface)\s+\w+[^{]*\{[^}]*;[^}]*;[^}]*;[^}]*\}\s*$/.test(code))
    return "packs a >=4-field type/interface declaration onto a single >140ch line"
  if (initialState.templateStack.length === 0 && nextState.templateStack.length > 0) return null
  const topStatements = isJsx && /^<[A-Za-z]/.test(trimmed) && /<\/[A-Za-z]/.test(trimmed) ? [] : splitTopLevelBy(trimmed, ";", isJsx)
  if (topStatements.length >= 2 && !isTypeMemberList(topStatements))
    return "packs multiple semicolon-separated statements onto a single line"
  for (let i = code.indexOf("=>"); i !== -1; i = code.indexOf("=>", i + 2)) {
    const block = bracedBlockAfter(code, i + 2)
    const inner = block ? splitTopLevelBy(block.body, ";", isJsx) : []
    if (inner.length >= 2 && !isTypeMemberList(inner))
      return "packs multiple semicolon-separated statements into a single-line callback block"
  }
  if (lineContent.length > 140 && codeLen > 90 && !LONG_LINE_EXEMPT_PATTERN.test(lineContent.trim())
    && hasMultiPropObjectLiteral(code))
    return "compresses a multi-property object literal onto a single >140ch line"
  return null
}
