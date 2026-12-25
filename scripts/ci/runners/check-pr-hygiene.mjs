import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

export const STEP_0_REUSE_NET_PROD_LOC_THRESHOLD = 500
export const STEP_0_REUSE_NEW_PROD_FILE_LINES_THRESHOLD = 200

export const PR_TITLE_PATTERN =
  /^(feat|fix|docs|style|refactor|perf|test|chore|ci|build|revert)\([a-z0-9,._/-]+\): [^\s].+/

export const CJK_HAN_PATTERN = /\p{Script=Han}/u

export const INTERNAL_REF_PATTERN =
  /(?:\/[A-Za-z0-9._-]+#\d{4,}\/|\/\.dm\/|\/\.group\/|@[A-Za-z0-9._-]+#\d{4,})/

export const CJK_FIXTURE_MARKER_PATTERN =
  /\/\/\s*cjk-fixture\b|\/\*\s*cjk-fixture\s*\*\/|<!--\s*cjk-fixture\s*-->/

export const REQUIRED_PR_SECTIONS = [
  "# Why we need this PR?",
  "## What changed",
  "## Checklist",
  "## Impact Areas",
]

export const BODY_TEMPLATE_EXEMPT_AUTHORS = new Set(["dependabot[bot]"])

export const ALLOWLISTED_CJK_PATH_RULES = [
  {
    name: "cjk-i18n-locale-paths",
    pattern: /(?:^|[/._-])(?:cjk|i18n|locales?|translations?)(?:$|[/._-])/i,
  },
  {
    name: "daemon-pii-cjk-rules",
    pattern: /^src\/daemon\/src\/pii\//,
  },
]

export const ALLOWLISTED_HOME_PATH_USERNAMES = new Set([
  "ada", "alex", "alice", "alook", "bar", "bob", "charlie", "demo", "deploy",
  "dev", "developer", "example", "fixture", "foo", "guest", "internal", "jane",
  "john", "jordan", "maya", "me", "nobody", "owner", "person", "placeholder",
  "private", "project", "root", "runner", "secret", "test", "testuser", "ubuntu",
  "user", "username", "workspace", "you",
])

export const LOCAL_HOME_PATH_PATTERN =
  /(?:^|file:\/\/(?:localhost)?\/?|[^A-Za-z0-9_./-])((?:\/Users\/|[A-Za-z]:(?:\\+|\/)[Uu][Ss][Ee][Rr][Ss](?:\\+|\/))([^/\\\s"'`<>|)\]},;:]+)(?:\/|\\+|(?=$|[\s"'`<>|)\]},;:]))|\/home\/([^/\\\s"'`<>|)\]},;:]+)\/)/g

export const EXEMPTION_JSON_FILE_PATTERN =
  /^scripts\/(?:ci\/fixtures|db-query-check)\/.*(?:ratchet|allowlist|exempt|mirror|dynamic-bind-sites|deprecated-columns).*\.json$/

export const EXEMPTION_CODE_FILE_PATTERN =
  /^(?:scripts\/ci\/contracts\/.*\.[cm]?[jt]s|scripts\/ci\/runners\/check-pr-hygiene\.mjs|src\/web\/eslint\.config\.mjs|src\/web\/src\/lib\/community\/account-local-storage\.ts|src\/web\/src\/test\/architecture\/.*\.test\.ts|src\/.*\.architecture\.test\.ts|.*(?:allowlist|exempt).*\.[cm]?[jt]s)$/

const JS_TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const RUST_STANDALONE_TEST_FILE_PATTERN = /(?:^|\/)(?:tests\/.*|.*_tests?|tests)\.rs$/
const JS_TEST_CALL_PATTERN =
  /^\s*(?:it|test)((?:\.(?:only|skip|todo|fixme|skipIf|runIf|each|for|concurrent|sequential|fails|extend|scoped))*)\s*(?:<[^>\n]+>\s*)?(?:\(|`)/
const JS_DISABLED_TEST_MODIFIER_PATTERN = /\.(?:skip|todo|only|fixme|skipIf)\b/
const RUST_TEST_CASE_PATTERN = /^\s*#\[(?:[A-Za-z0-9_]+::)*test(?:\s*\([^)]*\))?\]/
const PROD_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const PROD_CODE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|rs|swift|kt)$/
const NON_SOURCE_FILE_PATTERN = /\.(?:d\.[cm]?ts|min\.[cm]?js)$/
const GENERATED_PREFIX_PATTERN =
  /^(?:src\/desktop\/src-tauri\/(?:gen|target)\/|src\/web\/public\/(?:community-shell\/|sw\.js$)|src\/benchmark\/)/
const GENERATED_DIR_PATTERN =
  /(?:^|\/)(?:node_modules|dist|bundled|\.cache|\.next|\.turbo|\.wrangler|\.render-deps|storybook-static|coverage|out)(?:\/|$)/
const NON_PROD_TEST_FILE_PATTERN = /\.(?:test|spec|harness|stories)\.[cm]?[jt]sx?$/
const NON_PROD_TEST_DIR_PATTERN =
  /(?:^|\/)(?:__tests__|test-fixtures|test-utils|fixtures)(?:\/|$)|^(?:tests\/|src\/(?:[^/]+|daemon\/agent-driver|web\/blog|web\/auth)\/(?:src\/)?tests?\/)/

const EXEMPTION_CONST_DECL_PATTERN =
  /^(?:export\s+)?const\s+([A-Z0-9_]*(?:ALLOWLIST|EXEMPT|RATCHET)[A-Z0-9_]*)\s*(?::[^=]+)?=\s*(?:new\s+Set(?:\s*<[^>\n]+>)?\s*\(\s*\[|\[|\{)/
const TOP_LEVEL_STOP_PATTERN =
  /^(?:export\s+)?(?:const|let|var|async\s+function|function|class|type|interface)\s+|^(?:describe|it|test)(?:\.[A-Za-z]+)?\s*\(/
const TOP_LEVEL_BLOCK_END_PATTERN =
  /^(?:\}\s*\)|\]\s*\)|\}|\])(?:\.[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)|\s+(?:as\s+const|satisfies)\b.*)*\s*;?\s*$/
const JSON_NUMERIC_ENTRY_PATTERN = /^\s*"([^"]+)"\s*:\s*(\d+)\s*,?\s*$/
const JSON_KEY_ENTRY_PATTERN = /^\s*"([^"]+)"\s*:(.*)$/
const JSON_STRING_ITEM_PATTERN = /^\s*"[^"]+"\s*,?\s*$/
const JSON_METADATA_KEYS = new Set(["schemaVersion", "policy", "maxLines", "guardedRoots"])
const CODE_NON_ENTRY_LINE_PATTERN =
  /^\s*(?:$|\/\/|\/\*|\*|[{\[]\s*$|(?:(?:\}\s*\)|\]\s*\)|\}|\])(?:\.[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)|\s+(?:as\s+const|satisfies)\b.*)*\s*,?;?\s*$))/
const CODE_CLOSING_SUFFIX_PATTERN = /(?:\]\s*\)|\}|\])(?:\.[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)|\s+(?:as\s+const|satisfies)\b.*)*\s*;?\s*$/

const LOCKFILE_PATTERN = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|Podfile\.lock|[^/]+\.lock)$/i

const BINARY_EXTENSION_PATTERN =
  /\.(?:png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|mp4|mov|webm|zip|gz|tgz|wasm|exe|dmg)$/i
const JS_TS_CODE_EXTENSION_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/
const FIXTURE_OR_SNAPSHOT_PATH_PATTERN =
  /(?:^|\/)(?:__snapshots__|fixtures|test-fixtures)(?:\/|$)|\.snap$|(?:^|[/._-])fixtures?\.[cm]?[jt]sx?$/i
const SINGLE_LINE_LOOP_PREFIX_PATTERN = /^\s*(?:for(?:\s+await)?|while)\s*\(/
const SINGLE_LINE_TRY_PREFIX_PATTERN = /^\s*try\s*\{/
const SINGLE_LINE_CATCH_PREFIX_PATTERN = /^\s*catch(?:\s*\([^)]*\))?\s*\{/
const SINGLE_LINE_PACKED_TYPE_PATTERN = /^\s*(?:export\s+)?(?:type|interface)\s+\w+[^{]*\{[^}]*;[^}]*;[^}]*;[^}]*\}\s*$/
const REGEX_PREV_PATTERN = /(?:^|[([,=!&|?:;{}\n]|(?:\b(?:return|throw|case|typeof|void|delete|in|of|new)))\s*$/
const HTML_ENTITY_BEFORE_SEMI_PATTERN =
  /&(?:apos|quot|amp|lt|gt|nbsp|mdash|ndash|hellip|middot|bull|copy|reg|trade|times|rarr|larr|uarr|darr|#\d+|#x[0-9a-fA-F]+)$/
const TS_TYPE_MEMBER_PATTERN =
  /^(?:readonly\s+)?(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])\??\s*:(?!\s*=)|^(?:new\s+)?(?:<[^>]*>)?\([^)]*\)\s*:/
const OBJECT_PROP_PATTERN = /^(?:[A-Za-z_$][\w$]*|"[^"]*"|'[^']*'|\[[^\]]+\])\s*:/
const EXEMPT_LONG_LINE_PATTERN = new RegExp([
  /^(?:import\b|export\s+(?:type\s+)?\{.*\}\s+from\b|export\s+\*\s+from\b|<[A-Za-z])/.source,
  /\bclassName\s*=|https?:\/\/|\bd\s*=\s*["'][MmZzLlHhVvCcSsQqTtAa0-9.,\s-]+["']/.source,
].join("|"))
const NON_CODE_TOKEN_PATTERN = new RegExp([
  /\/\/.*$|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/.source,
  /`(?:\\.|[^`\\$]|\$(?!\{)|\$\{(?:[^}'"`]|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")*\})*`/.source,
  /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+\/[a-z]*/.source,
].join("|"), "g")

function maskNonCode(text) {
  let code = ""
  let codeLen = 0
  let cursor = 0
  NON_CODE_TOKEN_PATTERN.lastIndex = 0
  for (let match; (match = NON_CODE_TOKEN_PATTERN.exec(text)) !== null; ) {
    const start = match.index
    const tok = match[0]
    if (tok.startsWith("/") && tok[1] !== "/" && tok[1] !== "*" && !REGEX_PREV_PATTERN.test(text.slice(0, start))) {
      NON_CODE_TOKEN_PATTERN.lastIndex = start + 1
      continue
    }
    code += text.slice(cursor, start)
    codeLen += start - cursor
    if (tok.startsWith("//")) return { code, codeLen, unmatchedTick: code.includes("`") }
    code += tok.startsWith("/*") ? " ".repeat(tok.length) : `"${" ".repeat(Math.max(0, tok.length - 2))}"`
    cursor = start + tok.length
  }
  const full = code + text.slice(cursor)
  return { code: full, codeLen: codeLen + text.length - cursor, unmatchedTick: full.includes("`") }
}

function findMatchingDelimiter(code, openIndex, openChar, closeChar) {
  let depth = 0
  for (let i = openIndex; i < code.length; i += 1) {
    if (code[i] === openChar) depth += 1
    else if (code[i] === closeChar && (depth -= 1) === 0) return i
  }
  return -1
}

function bracedBlockAfter(code, fromIndex) {
  const rest = code.slice(fromIndex)
  if (!/^\s*\{/.test(rest)) return null
  const open = fromIndex + rest.indexOf("{")
  const close = findMatchingDelimiter(code, open, "{", "}")
  return close === -1 ? null : { close, body: code.slice(open + 1, close) }
}

function splitTopLevelBy(code, sep, skipHtmlEntities = false) {
  const parts = []
  let start = 0
  let depth = 0
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if ("{([".includes(ch)) depth += 1
    else if ("})]".includes(ch)) depth = Math.max(0, depth - 1)
    else if (ch === sep && depth === 0) {
      if (skipHtmlEntities && sep === ";" && HTML_ENTITY_BEFORE_SEMI_PATTERN.test(code.slice(start, i))) continue
      const seg = code.slice(start, i).trim()
      if (seg) parts.push(seg)
      start = i + 1
    }
  }
  const tail = code.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

const isTypeMemberList = (segments) =>
  segments.length > 0 && segments.every((s) => TS_TYPE_MEMBER_PATTERN.test(s) && !/(?<![=!<>])=(?![=>])/.test(s))

function hasMultiPropObjectLiteral(code) {
  const hasThreeProps = (s) => splitTopLevelBy(s, ",").filter((p) => OBJECT_PROP_PATTERN.test(p)).length >= 3
  if (hasThreeProps(code)) return true
  for (let i = code.indexOf("{"); i !== -1; i = code.indexOf("{", i + 1)) {
    const block = bracedBlockAfter(code, i)
    if (block && hasThreeProps(block.body)) return true
  }
  return false
}

export function findHorizontalCompressionIssue(filePath, lineContent) {
  if (
    typeof filePath !== "string" || !JS_TS_CODE_EXTENSION_PATTERN.test(filePath) || isSkippedDiffFile(filePath)
    || NON_SOURCE_FILE_PATTERN.test(filePath) || GENERATED_PREFIX_PATTERN.test(filePath)
    || GENERATED_DIR_PATTERN.test(filePath) || FIXTURE_OR_SNAPSHOT_PATH_PATTERN.test(filePath)
  ) return null
  const trimmed = lineContent.trim()
  if (!trimmed || /^(?:\/\/|\/\*|\*)/.test(trimmed)) return null
  const isJsx = /\.[jt]sx$/.test(filePath)
  const { code, codeLen, unmatchedTick } = maskNonCode(lineContent)
  const loopMatch = SINGLE_LINE_LOOP_PREFIX_PATTERN.exec(code)
  if (loopMatch) {
    const closeParen = findMatchingDelimiter(code, loopMatch[0].length - 1, "(", ")")
    const block = closeParen === -1 ? null : bracedBlockAfter(code, closeParen + 1)
    if (block && code.slice(block.close + 1).trim() === "" && splitTopLevelBy(block.body, ";").length >= 2) {
      return "packs multiple semicolon-separated statements into a single-line loop block"
    }
  }
  const tryMatch = lineContent.length > 90 ? SINGLE_LINE_TRY_PREFIX_PATTERN.exec(code) : null
  if (tryMatch) {
    const tryBlock = bracedBlockAfter(code, tryMatch[0].length - 1)
    const catchMatch = tryBlock ? SINGLE_LINE_CATCH_PREFIX_PATTERN.exec(code.slice(tryBlock.close + 1)) : null
    const catchBlock = catchMatch ? bracedBlockAfter(code, tryBlock.close + catchMatch[0].length) : null
    if (catchBlock && code.slice(catchBlock.close + 1).trim() === ""
      && splitTopLevelBy(tryBlock.body, ";").length > 0 && splitTopLevelBy(catchBlock.body, ";").length > 0) {
      return "packs a non-empty try/catch block onto a single >90ch line"
    }
  }
  if (lineContent.length > 140 && SINGLE_LINE_PACKED_TYPE_PATTERN.test(code)) {
    return "packs a >=4-field type/interface declaration onto a single >140ch line"
  }
  if (unmatchedTick) return null
  const topStatements = splitTopLevelBy(code.trim(), ";", isJsx)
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
  if (lineContent.length > 140 && codeLen > 90 && !EXEMPT_LONG_LINE_PATTERN.test(trimmed) && hasMultiPropObjectLiteral(code)) {
    return "compresses a multi-property object literal onto a single >140ch line"
  }
  return null
}

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n")
}

function truncateSnippet(text, maxLength = 120) {
  const trimmed = text.trim()
  if (trimmed.length <= maxLength) return trimmed
  return `${trimmed.slice(0, maxLength - 3)}...`
}

export function isSkippedDiffFile(filePath) {
  return LOCKFILE_PATTERN.test(filePath) || BINARY_EXTENSION_PATTERN.test(filePath)
}

export function isNonGeneratedProductionCodeFile(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0 || isSkippedDiffFile(filePath)) return false
  return PROD_CODE_FILE_PATTERN.test(filePath)
    && !NON_SOURCE_FILE_PATTERN.test(filePath)
    && !GENERATED_PREFIX_PATTERN.test(filePath)
    && !GENERATED_DIR_PATTERN.test(filePath)
    && !NON_PROD_TEST_FILE_PATTERN.test(filePath)
    && !NON_PROD_TEST_DIR_PATTERN.test(filePath)
    && !RUST_STANDALONE_TEST_FILE_PATTERN.test(filePath)
}

export function isAllowlistedCjkPath(filePath) {
  return ALLOWLISTED_CJK_PATH_RULES.some((rule) => rule.pattern.test(filePath))
}

export function hasCjkFixtureMarker(line) {
  return typeof line === "string" && CJK_FIXTURE_MARKER_PATTERN.test(line)
}

export function isBodyTemplateExemptAuthor(author) {
  return typeof author === "string" && BODY_TEMPLATE_EXEMPT_AUTHORS.has(author)
}

export function findLocalHomePathMatches(text) {
  if (typeof text !== "string" || text.length === 0) return []
  const matches = []
  LOCAL_HOME_PATH_PATTERN.lastIndex = 0
  let match
  while ((match = LOCAL_HOME_PATH_PATTERN.exec(text)) !== null) {
    const snippet = match[1]
    const username = match[2] ?? match[3]
    if (!username || /^[<${%*.\[]/.test(username)) continue
    if (ALLOWLISTED_HOME_PATH_USERNAMES.has(username.toLowerCase())) continue
    matches.push({ snippet, username })
  }
  return matches
}

export function validatePrTitle(title) {
  const violations = []
  const raw = typeof title === "string" ? title : ""
  const trimmed = raw.trim()

  if (!trimmed || raw !== trimmed || !PR_TITLE_PATTERN.test(trimmed)) {
    violations.push({
      rule: "pr-title-format",
      field: "title",
      snippet: truncateSnippet(raw),
      message:
        'PR title must follow ".github/.git_commit_template.txt": `type(scope): description` (e.g. `fix(web): resolve focus jump`).',
    })
  }

  if (CJK_HAN_PATTERN.test(raw)) {
    violations.push({
      rule: "pr-title-english",
      field: "title",
      snippet: truncateSnippet(raw),
      message: "PR title must be written in English and must not contain CJK/Han characters.",
    })
  }

  const internalMatch = raw.match(INTERNAL_REF_PATTERN)
  if (internalMatch) {
    violations.push({
      rule: "pr-title-internal-ref",
      field: "title",
      snippet: internalMatch[0],
      message: `PR title must not contain internal workspace refs or handles (found "${internalMatch[0]}").`,
    })
  }

  return violations
}

function extractSections(body) {
  const lines = normalizeNewlines(body).split("\n")
  const headings = new Map()
  let inFence = false
  let activeHeading = null

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      if (activeHeading !== null) {
        headings.get(activeHeading).push(line)
      }
      continue
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6}\s+.+?)\s*$/)
      if (headingMatch) {
        const headingText = headingMatch[1]
        activeHeading = headingText
        if (!headings.has(headingText)) {
          headings.set(headingText, [])
        }
        continue
      }
    }

    if (activeHeading !== null) {
      headings.get(activeHeading).push(line)
    }
  }

  return headings
}

function hasSubstantiveContent(lines) {
  let withoutComments = lines.join("\n")
  let previous
  do {
    previous = withoutComments
    withoutComments = withoutComments.replace(/<!--[\s\S]*?-->/g, "")
  } while (withoutComments !== previous)
  const meaningfulLines = withoutComments
    .split("\n")
    .map((line) => line.trim().replace(/^[-*+>]\s*/, "").trim())
    .filter((line) => line.length > 0)

  if (meaningfulLines.length === 0) return false

  return meaningfulLines.some((line) => !/^(?:\.{2,}|…+|-{2,}|tbd|todo|none|nil|n\/a)\.?$/i.test(line))
}

export function validatePrBody(body, options = {}) {
  const violations = []
  const normalized = normalizeNewlines(body)

  if (!isBodyTemplateExemptAuthor(options?.author)) {
    const sections = options?.sections ?? extractSections(normalized)

    for (const heading of REQUIRED_PR_SECTIONS) {
      if (!sections.has(heading)) {
        violations.push({
          rule: "pr-body-section-missing",
          field: "body",
          snippet: heading,
          message: `PR description is missing required template section "${heading}" from .github/PULL_REQUEST_TEMPLATE.md.`,
        })
      }
    }

    const whatChangedLines = sections.get("## What changed")
    if (whatChangedLines && !hasSubstantiveContent(whatChangedLines)) {
      violations.push({
        rule: "pr-body-what-changed-placeholder",
        field: "body",
        snippet: "## What changed",
        message: 'PR description section "## What changed" must describe the change instead of leaving placeholder text.',
      })
    }

    const impactAreaLines = sections.get("## Impact Areas")
    if (impactAreaLines) {
      const hasCheckedImpactArea = impactAreaLines.some((line) => /^\s*-\s*\[[xX]\]\s+\S/.test(line))
      if (!hasCheckedImpactArea) {
        violations.push({
          rule: "pr-body-impact-areas-unchecked",
          field: "body",
          snippet: "## Impact Areas",
          message: 'PR description must check at least one checkbox (`- [x]`) under "## Impact Areas".',
        })
      }
    }
  }

  if (CJK_HAN_PATTERN.test(normalized)) {
    const offendingLine = normalized.split("\n").find((line) => CJK_HAN_PATTERN.test(line)) ?? ""
    violations.push({
      rule: "pr-body-english",
      field: "body",
      snippet: truncateSnippet(offendingLine),
      message: "PR description must be written in English and must not contain CJK/Han characters.",
    })
  }

  const internalMatch = normalized.match(INTERNAL_REF_PATTERN)
  if (internalMatch) {
    violations.push({
      rule: "pr-body-internal-ref",
      field: "body",
      snippet: internalMatch[0],
      message: `PR description must not contain internal workspace refs or handles (found "${internalMatch[0]}").`,
    })
  }

  return violations
}

function parseDiffPath(rawHeaderPath, prefix) {
  const trimmed = rawHeaderPath.trim()
  if (trimmed === "/dev/null") return null
  let unquoted = trimmed
  if (unquoted.startsWith('"') && unquoted.endsWith('"')) {
    unquoted = unquoted.slice(1, -1).replace(/\\(["\\])/g, "$1")
  }
  if (prefix && unquoted.startsWith(prefix)) return unquoted.slice(prefix.length)
  return unquoted
}

function isCorrespondingProdDeleted(testFilePath, deletedFiles, fileExists) {
  const match = testFilePath.match(/^(?:(.*)\/)?([^/]+)\.(?:test|spec)\.[cm]?[jt]sx?$/)
  if (!match) return false
  const dir = match[1] ?? ""
  const parts = match[2].split(".")
  const dirs = [dir]
  if (dir.endsWith("/__tests__")) dirs.push(dir.slice(0, -"/__tests__".length))
  else if (dir === "__tests__") dirs.push("")
  if (/^src\/[^/]+\/test(?:\/|$)/.test(dir)) dirs.push(dir.replace(/^(src\/[^/]+)\/test/, "$1/src"))

  for (let len = parts.length; len >= 1; len -= 1) {
    const stem = parts.slice(0, len).join(".")
    let anyDeleted = false
    let anyExists = false
    for (const candidateDir of dirs) {
      for (const ext of PROD_SOURCE_EXTENSIONS) {
        const candidate = candidateDir ? `${candidateDir}/${stem}${ext}` : `${stem}${ext}`
        if (deletedFiles.has(candidate)) anyDeleted = true
        if (typeof fileExists === "function" && fileExists(candidate)) anyExists = true
      }
    }
    if (anyExists) return false
    if (anyDeleted) return true
  }
  return false
}

function isInsideCodeExemptionBlock(filePath, lineNumber, lineContent, readFileLine, inDiffBlock) {
  if (EXEMPTION_CONST_DECL_PATTERN.test(lineContent)) return true
  if (inDiffBlock) return true
  if (typeof readFileLine !== "function" || lineNumber < 1) return false

  const minLine = Math.max(1, lineNumber - 250)
  for (let ln = lineNumber; ln >= minLine; ln -= 1) {
    const candidate = readFileLine(filePath, ln)
    if (EXEMPTION_CONST_DECL_PATTERN.test(candidate)) return true
    if (TOP_LEVEL_BLOCK_END_PATTERN.test(candidate)) return false
    if (ln < lineNumber && TOP_LEVEL_STOP_PATTERN.test(candidate)) return false
  }
  return false
}

function countCodeExemptionTokens(content) {
  if (CODE_NON_ENTRY_LINE_PATTERN.test(content)) return 0
  let body = content
  const declMatch = body.match(EXEMPTION_CONST_DECL_PATTERN)
  if (declMatch) {
    body = body.slice(declMatch[0].length)
    if (CODE_NON_ENTRY_LINE_PATTERN.test(body)) return 0
  }
  const tokens = body.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*/g)
  const stringCount = tokens ? tokens.filter((tok) => !tok.startsWith("//")).length : 0
  return stringCount > 0 ? stringCount : 1
}

function recordJsonExemptionLine(stat, content, isAdd) {
  const numericMatch = content.match(JSON_NUMERIC_ENTRY_PATTERN)
  if (numericMatch) {
    const [, key, rawValue] = numericMatch
    if (JSON_METADATA_KEYS.has(key)) return
    ;(isAdd ? stat.addedCaps : stat.removedCaps).set(key, Number(rawValue))
    return
  }

  const keyMatch = content.match(JSON_KEY_ENTRY_PATTERN)
  if (keyMatch) {
    const [, key, rawRest] = keyMatch
    if (JSON_METADATA_KEYS.has(key)) return
    const rest = rawRest.trim()
    const count = rest.startsWith("[") ? (rest.match(/"(?:\\.|[^"\\])*"/g) ?? []).length : 1
    if (isAdd) stat.addedEntries += count
    else stat.removedEntries += count
    return
  }

  if (JSON_STRING_ITEM_PATTERN.test(content)) {
    if (isAdd) stat.addedEntries += 1
    else stat.removedEntries += 1
  }
}

function classifyTestCaseLine(filePath, content) {
  if (JS_TEST_FILE_PATTERN.test(filePath)) {
    const match = content.match(JS_TEST_CALL_PATTERN)
    if (!match) return null
    return JS_DISABLED_TEST_MODIFIER_PATTERN.test(match[1]) ? "disabled" : "active"
  }
  if (filePath.endsWith(".rs") && RUST_TEST_CASE_PATTERN.test(content)) return "active"
  return null
}

export function analyzeDiff(diffText, options = {}) {
  const { readFileLine, fileExists } = options
  const violations = []
  const deletedFiles = new Set()
  const testStats = new Map()
  const exemptionStats = new Map()
  const prodFileStats = new Map()
  const lines = normalizeNewlines(diffText).split("\n")

  let oldFile = null
  let currentFile = null
  let isNewFile = false
  let isBinary = false
  let inHunk = false
  let currentLine = 0
  let prevLineNumber = 0
  let prevLineText = ""
  let inDiffExemptionBlock = false

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      oldFile = null
      currentFile = null
      isNewFile = false
      isBinary = false
      inHunk = false
      currentLine = 0
      prevLineNumber = 0
      prevLineText = ""
      inDiffExemptionBlock = false
      continue
    }

    if (!inHunk) {
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        isBinary = true
        continue
      }
      if (line.startsWith("--- ")) {
        oldFile = parseDiffPath(line.slice(4), "a/")
        continue
      }
      if (line.startsWith("+++ ")) {
        currentFile = parseDiffPath(line.slice(4), "b/")
        isNewFile = oldFile === null && currentFile !== null
        inDiffExemptionBlock = false
        if (currentFile === null && oldFile) {
          deletedFiles.add(oldFile)
          if (JS_TEST_FILE_PATTERN.test(oldFile) || RUST_STANDALONE_TEST_FILE_PATTERN.test(oldFile)) {
            if (!testStats.has(oldFile)) {
              testStats.set(oldFile, { deleted: true, removedTests: 0, addedTests: 0, removedActive: 0, addedActive: 0 })
            }
          }
        }
        continue
      }
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunkMatch) {
      inHunk = true
      currentLine = Number(hunkMatch[1])
      prevLineNumber = 0
      prevLineText = ""
      inDiffExemptionBlock = false
      continue
    }

    if (!inHunk || isBinary) continue

    const trackedFile = currentFile ?? oldFile
    const isAdd = line.startsWith("+")
    const isRemove = line.startsWith("-")
    const isContext = line.startsWith(" ")
    if (!isAdd && !isRemove && !isContext) continue

    const content = line.slice(1)
    if (isAdd && currentFile && !isSkippedDiffFile(currentFile)) {
      if (!isAllowlistedCjkPath(currentFile) && CJK_HAN_PATTERN.test(content)) {
        const optedInSameLine = hasCjkFixtureMarker(content)
        const optedInPrevHunkLine = prevLineNumber === currentLine - 1 && hasCjkFixtureMarker(prevLineText)
        const optedInPrevFileLine =
          !optedInSameLine
          && !optedInPrevHunkLine
          && prevLineNumber !== currentLine - 1
          && currentLine > 1
          && typeof readFileLine === "function"
          && hasCjkFixtureMarker(readFileLine(currentFile, currentLine - 1))

        if (!optedInSameLine && !optedInPrevHunkLine && !optedInPrevFileLine) {
          violations.push({
            rule: "diff-english",
            file: currentFile,
            line: currentLine,
            snippet: truncateSnippet(content),
            message: `${currentFile}:${currentLine} adds CJK/Han characters ("${truncateSnippet(content, 80)}"). Rewrite in English, or mark genuine CJK boundary fixtures with \`// cjk-fixture\` on the same or immediately preceding line.`,
          })
        }
      }

      for (const homeMatch of findLocalHomePathMatches(content)) {
        violations.push({
          rule: "diff-local-home-path",
          file: currentFile,
          line: currentLine,
          snippet: homeMatch.snippet,
          message: `${currentFile}:${currentLine} adds a personal local home path ("${homeMatch.snippet}"). Replace "${homeMatch.username}" with a neutral placeholder (e.g. "alice", "dev", "user") or a relative/temp path.`,
        })
      }

      const compressionIssue = findHorizontalCompressionIssue(currentFile, content)
      if (compressionIssue) {
        violations.push({
          rule: "diff-horizontal-compression",
          file: currentFile,
          line: currentLine,
          snippet: truncateSnippet(content),
          message: `${currentFile}:${currentLine} ${compressionIssue} ("${truncateSnippet(content, 80)}"). Expand to readable multi-line formatting instead of compressing lines horizontally.`,
        })
      }
    }

    if ((isAdd || isRemove) && trackedFile && isNonGeneratedProductionCodeFile(trackedFile)) {
      const stat = prodFileStats.get(trackedFile) ?? { isNew: isAdd && isNewFile, addedLines: 0, removedLines: 0 }
      if (isAdd) stat.addedLines += 1
      else stat.removedLines += 1
      prodFileStats.set(trackedFile, stat)
    }

    if ((isAdd || isRemove) && trackedFile) {
      const testKind = classifyTestCaseLine(trackedFile, content)
      if (testKind !== null) {
        const stat = testStats.get(trackedFile) ?? {
          deleted: currentFile === null, removedTests: 0, addedTests: 0, removedActive: 0, addedActive: 0,
        }
        if (isAdd) {
          stat.addedTests += 1
          if (testKind === "active") stat.addedActive += 1
        } else {
          stat.removedTests += 1
          if (testKind === "active") stat.removedActive += 1
        }
        testStats.set(trackedFile, stat)
      }

      if (currentFile) {
        if (EXEMPTION_JSON_FILE_PATTERN.test(currentFile)) {
          const stat = exemptionStats.get(currentFile) ?? {
            addedCaps: new Map(), removedCaps: new Map(), addedEntries: 0, removedEntries: 0,
          }
          recordJsonExemptionLine(stat, content, isAdd)
          exemptionStats.set(currentFile, stat)
        } else if (EXEMPTION_CODE_FILE_PATTERN.test(currentFile)) {
          const probeLine = isAdd ? currentLine : Math.max(1, currentLine)
          if (isInsideCodeExemptionBlock(currentFile, probeLine, content, readFileLine, inDiffExemptionBlock)) {
            const tokenCount = countCodeExemptionTokens(content)
            if (tokenCount > 0) {
              const stat = exemptionStats.get(currentFile) ?? {
                addedCaps: new Map(), removedCaps: new Map(), addedEntries: 0, removedEntries: 0,
              }
              if (isAdd) stat.addedEntries += tokenCount
              else stat.removedEntries += tokenCount
              exemptionStats.set(currentFile, stat)
            }
          }
        }
      }
    }

    if ((isAdd || isContext) && currentFile) {
      if (EXEMPTION_CODE_FILE_PATTERN.test(currentFile)) {
        if (EXEMPTION_CONST_DECL_PATTERN.test(content) && !CODE_CLOSING_SUFFIX_PATTERN.test(content)) {
          inDiffExemptionBlock = true
        } else if (TOP_LEVEL_BLOCK_END_PATTERN.test(content)) {
          inDiffExemptionBlock = false
        }
      }
      prevLineNumber = currentLine
      prevLineText = content
      currentLine += 1
    }
  }

  const removedTests = []
  for (const [file, stat] of testStats) {
    const isJsTest = JS_TEST_FILE_PATTERN.test(file)
    if (stat.deleted) {
      if ((isJsTest && !isCorrespondingProdDeleted(file, deletedFiles, fileExists)) || RUST_STANDALONE_TEST_FILE_PATTERN.test(file)) {
        removedTests.push({ file, kind: "deleted-file", removed: stat.removedTests, added: 0 })
      }
    } else if (stat.removedActive > stat.addedActive || stat.removedTests > stat.addedTests) {
      if (!isJsTest || !isCorrespondingProdDeleted(file, deletedFiles, fileExists)) {
        const useActive = stat.removedActive > stat.addedActive
        removedTests.push({
          file,
          kind: "removed-cases",
          removed: useActive ? stat.removedActive : stat.removedTests,
          added: useActive ? stat.addedActive : stat.addedTests,
        })
      }
    }
  }

  const exemptionGrowth = []
  for (const [file, stat] of exemptionStats) {
    const raisedCaps = []
    for (const [key, addedValue] of stat.addedCaps) {
      const removedValue = stat.removedCaps.get(key)
      if (removedValue !== undefined && addedValue > removedValue) {
        raisedCaps.push(`${key} (${removedValue} -> ${addedValue})`)
      }
    }
    const netAdded = (stat.addedCaps.size + stat.addedEntries) - (stat.removedCaps.size + stat.removedEntries)
    if (raisedCaps.length > 0 || netAdded > 0) {
      exemptionGrowth.push({ file, netAdded: Math.max(0, netAdded), raisedCaps })
    }
  }

  let addedLines = 0
  let removedLines = 0
  const largeNewFiles = []
  for (const [file, stat] of prodFileStats) {
    addedLines += stat.addedLines
    removedLines += stat.removedLines
    if (stat.isNew && stat.addedLines > STEP_0_REUSE_NEW_PROD_FILE_LINES_THRESHOLD) {
      largeNewFiles.push({ file, addedLines: stat.addedLines })
    }
  }
  return {
    violations,
    removedTests,
    exemptionGrowth,
    prodStats: { addedLines, removedLines, netLoc: addedLines - removedLines, largeNewFiles },
  }
}

export function validateDiff(diffText, options = {}) {
  return analyzeDiff(diffText, options).violations
}

export function validatePrHygiene({ title, body, author, diff = "", readFileLine, fileExists }) {
  const sections = extractSections(normalizeNewlines(body))
  const diffAnalysis = analyzeDiff(diff, { readFileLine, fileExists })
  const violations = [
    ...validatePrTitle(title),
    ...validatePrBody(body, { author, sections }),
    ...diffAnalysis.violations,
  ]

  if (diffAnalysis.removedTests.length > 0) {
    const sectionLines = sections.get("## Removed Tests")
    if (!sectionLines || !hasSubstantiveContent(sectionLines)) {
      const summary = diffAnalysis.removedTests
        .map((item) =>
          item.kind === "deleted-file"
            ? `${item.file} (deleted)`
            : `${item.file} (-${item.removed}/+${item.added} cases)`,
        )
        .join(", ")
      violations.push({
        rule: "removed-tests",
        field: "body",
        snippet: "## Removed Tests",
        message: `PR removes tests while production code still exists (${summary}). Add a non-placeholder "## Removed Tests" section listing the replacement guard or justification for each removed test/file.`,
      })
    }
  }

  if (diffAnalysis.exemptionGrowth.length > 0) {
    const sectionLines = sections.get("## Exemptions")
    if (!sectionLines || !hasSubstantiveContent(sectionLines)) {
      const summary = diffAnalysis.exemptionGrowth
        .map((item) => {
          const parts = []
          if (item.netAdded > 0) parts.push(`+${item.netAdded} entries`)
          if (item.raisedCaps.length > 0) parts.push(`raised caps: ${item.raisedCaps.join("; ")}`)
          return `${item.file} (${parts.join(", ")})`
        })
        .join(", ")
      violations.push({
        rule: "exemption-growth",
        field: "body",
        snippet: "## Exemptions",
        message: `PR expands contract/ratchet exemptions (${summary}). Add a non-placeholder "## Exemptions" section explaining why each new or expanded exemption is necessary.`,
      })
    }
  }

  const { netLoc, largeNewFiles } = diffAnalysis.prodStats
  const step0Reasons = [
    ...(netLoc > STEP_0_REUSE_NET_PROD_LOC_THRESHOLD
      ? [`net production LOC +${netLoc} > ${STEP_0_REUSE_NET_PROD_LOC_THRESHOLD}`]
      : []),
    ...(largeNewFiles.length > 0
      ? [
          `new production file(s) > ${STEP_0_REUSE_NEW_PROD_FILE_LINES_THRESHOLD} lines: `
            + largeNewFiles.map((f) => `${f.file} (${f.addedLines} lines)`).join(", "),
        ]
      : []),
  ]
  if (step0Reasons.length > 0 && !hasSubstantiveContent(sections.get("## Step-0 Reuse") ?? [])) {
    violations.push({
      rule: "step-0-reuse",
      field: "body",
      snippet: "## Step-0 Reuse",
      message:
        `PR exceeds reuse review threshold (${step0Reasons.join("; ")}). `
        + 'Add a non-placeholder "## Step-0 Reuse" section documenting existing modules or helpers evaluated for reuse.',
    })
  }

  return violations
}

export function formatHygieneReport(violations) {
  if (violations.length === 0) {
    return (
      "PR hygiene check passed: title, template body, internal-ref redaction, English diff, "
      + "local-home-path, step-0-reuse, removed-tests, and exemption-growth policies are compliant.\n"
    )
  }

  const lines = [
    `PR hygiene check failed with ${violations.length} violation${violations.length === 1 ? "" : "s"}:`,
    "",
  ]
  for (const violation of violations) {
    const location = violation.file ? `${violation.file}:${violation.line}` : violation.field
    lines.push(`- [${violation.rule}] (${location}): ${violation.message}`)
  }
  lines.push("")
  return `${lines.join("\n")}\n`
}

function createDiskLineReader(cwd) {
  const cache = new Map()
  return (filePath, lineNumber) => {
    if (lineNumber < 1) return ""
    if (!cache.has(filePath)) {
      try {
        const text = readFileSync(resolve(cwd, filePath), "utf8")
        cache.set(filePath, normalizeNewlines(text).split("\n"))
      } catch {
        cache.set(filePath, null)
      }
    }
    const lines = cache.get(filePath)
    if (!lines || lineNumber > lines.length) return ""
    return lines[lineNumber - 1] ?? ""
  }
}

export function readGitDiff(base, head, cwd = process.cwd()) {
  const baseArgs = ["-c", "core.quotepath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff"]
  const env = isolatedRepositoryGitEnvironment()
  try {
    return execFileSync("git", [...baseArgs, `${base}...${head}`], {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch {
    return execFileSync("git", [...baseArgs, `${base}..${head}`], {
      cwd,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })
  }
}

function parseCliArgs(argv) {
  const options = {
    eventPath: undefined,
    title: undefined,
    body: undefined,
    bodyFile: undefined,
    author: undefined,
    base: undefined,
    head: undefined,
    diffFile: undefined,
    skipDiff: false,
    summary: undefined,
    cwd: process.cwd(),
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      index += 1
      return argv[index]
    }

    if (arg === "--event-path") options.eventPath = next()
    else if (arg === "--title") options.title = next()
    else if (arg === "--body") options.body = next()
    else if (arg === "--body-file") options.bodyFile = next()
    else if (arg === "--author") options.author = next()
    else if (arg === "--base") options.base = next()
    else if (arg === "--head") options.head = next()
    else if (arg === "--diff-file") options.diffFile = next()
    else if (arg === "--skip-diff") options.skipDiff = true
    else if (arg === "--summary") options.summary = next()
    else if (arg === "--cwd") options.cwd = next()
    else throw new Error(`Unknown option: ${arg}`)
  }

  return options
}

export function runCli(argv = process.argv.slice(2), env = process.env) {
  const options = parseCliArgs(argv)
  const eventPath = options.eventPath ?? env.GITHUB_EVENT_PATH
  const summaryPath = options.summary ?? env.GITHUB_STEP_SUMMARY
  const eventPr = eventPath ? (JSON.parse(readFileSync(eventPath, "utf8")).pull_request ?? null) : null
  const title = options.title ?? eventPr?.title ?? ""
  const body = options.bodyFile !== undefined
    ? readFileSync(options.bodyFile, "utf8")
    : options.body ?? eventPr?.body ?? ""
  const author = options.author ?? eventPr?.user?.login ?? ""
  let diff = ""
  if (!options.skipDiff) {
    if (options.diffFile !== undefined) {
      diff = readFileSync(options.diffFile, "utf8")
    } else {
      const base = options.base ?? eventPr?.base?.sha
      const head = options.head ?? eventPr?.head?.sha
      if (base && head) diff = readGitDiff(base, head, options.cwd)
    }
  }
  const violations = validatePrHygiene({
    title,
    body,
    author,
    diff,
    readFileLine: createDiskLineReader(options.cwd),
    fileExists: (filePath) => existsSync(resolve(options.cwd, filePath)),
  })
  const report = formatHygieneReport(violations)
  if (summaryPath) appendFileSync(summaryPath, `## PR Hygiene\n\n${report}\n`, "utf8")
  if (violations.length > 0) {
    process.stderr.write(report)
    return 1
  }
  process.stdout.write(report)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(runCli())
}
