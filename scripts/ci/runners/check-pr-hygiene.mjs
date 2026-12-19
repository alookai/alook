import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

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
  "dev", "developer", "example", "foo", "guest", "internal", "jane", "john",
  "jordan", "maya", "me", "nobody", "owner", "person", "placeholder", "private",
  "project", "root", "runner", "secret", "test", "testuser", "ubuntu", "user",
  "username", "workspace", "you",
])

export const LOCAL_HOME_PATH_PATTERN =
  /(?:^|file:\/\/|[^A-Za-z0-9_./-])((?:\/Users\/|\/home\/|[A-Za-z]:(?:\\+|\/)[Uu]sers(?:\\+|\/))([^/\\\s"'`<>|)\]},;:]+)(?:\/|\\+))/g

export const EXEMPTION_JSON_FILE_PATTERN =
  /^scripts\/(?:ci\/fixtures|db-query-check)\/.*(?:ratchet|allowlist|exempt|mirror|dynamic-bind-sites|deprecated-columns).*\.json$/

export const EXEMPTION_CODE_FILE_PATTERN =
  /^(?:scripts\/ci\/contracts\/.*\.[cm]?[jt]s|scripts\/ci\/runners\/check-pr-hygiene\.mjs|src\/web\/eslint\.config\.mjs|src\/web\/src\/lib\/community\/account-local-storage\.ts|.*(?:allowlist|exempt).*\.[cm]?[jt]s)$/

const JS_TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const RUST_INTEGRATION_TEST_PATTERN = /(?:^|\/)tests\/.*\.rs$/
const JS_TEST_CASE_PATTERN =
  /^\s*(?:it|test)(?:\.(?:only|skip|todo|each|concurrent|sequential|fails|for))?\s*\(/
const RUST_TEST_CASE_PATTERN = /^\s*#\[(?:[A-Za-z0-9_]+::)?test(?:\s*\([^)]*\))?\]/
const PROD_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]

const EXEMPTION_CONST_DECL_PATTERN =
  /^(?:export\s+)?const\s+([A-Z0-9_]*(?:ALLOWLIST|EXEMPT|RATCHET)[A-Z0-9_]*)\s*(?::[^=]+)?=\s*(?:new\s+Set\s*\(\s*\[|\[|\{)/
const TOP_LEVEL_CONST_DECL_PATTERN = /^(?:export\s+)?const\s+[A-Z][A-Z0-9_]*\b/
const TOP_LEVEL_BLOCK_END_PATTERN =
  /^(?:\}\s*\)|\]\s*\)|\}|\])(?:\s+(?:as\s+const|satisfies)\b.*)?\s*;?\s*$/
const JSON_NUMERIC_ENTRY_PATTERN = /^\s*"([^"]+)"\s*:\s*(\d+)\s*,?\s*$/
const JSON_KEY_ENTRY_PATTERN = /^\s*"([^"]+)"\s*:/
const JSON_STRING_ITEM_PATTERN = /^\s*"[^"]+"\s*,?\s*$/
const JSON_METADATA_KEYS = new Set(["schemaVersion", "policy", "maxLines", "guardedRoots"])
const CODE_NON_ENTRY_LINE_PATTERN = /^\s*(?:$|\/\/|\/\*|\*|(?:(?:\}\s*\)|\]\s*\)|\}|\])\s*,?;?\s*$))/

const LOCKFILE_PATTERN = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|Podfile\.lock|[^/]+\.lock)$/i

const BINARY_EXTENSION_PATTERN =
  /\.(?:png|jpe?g|gif|webp|ico|icns|pdf|woff2?|ttf|otf|mp4|mov|webm|zip|gz|tgz|wasm|exe|dmg)$/i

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
    const username = match[2]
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

  return meaningfulLines.some((line) => !/^(?:\.{2,}|…+|tbd|todo|n\/a)$/i.test(line))
}

export function validatePrBody(body, options = {}) {
  const violations = []
  const normalized = normalizeNewlines(body)

  if (!isBodyTemplateExemptAuthor(options?.author)) {
    const sections = extractSections(normalized)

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

function getCorrespondingProdCandidateGroups(testFilePath) {
  const match = testFilePath.match(/^(?:(.*)\/)?([^/]+)\.(?:test|spec)\.[cm]?[jt]sx?$/)
  if (!match) return []
  const dir = match[1] ?? ""
  const parts = match[2].split(".")
  const dirs = [dir]
  if (dir.endsWith("/__tests__")) {
    dirs.push(dir.slice(0, -"/__tests__".length))
  } else if (dir === "__tests__") {
    dirs.push("")
  }
  if (/^src\/[^/]+\/test(?:\/|$)/.test(dir)) {
    dirs.push(dir.replace(/^(src\/[^/]+)\/test/, "$1/src"))
  }

  const groups = []
  for (let len = parts.length; len >= 1; len -= 1) {
    const stem = parts.slice(0, len).join(".")
    const group = []
    for (const candidateDir of dirs) {
      for (const ext of PROD_SOURCE_EXTENSIONS) {
        group.push(candidateDir ? `${candidateDir}/${stem}${ext}` : `${stem}${ext}`)
      }
    }
    groups.push(group)
  }
  return groups
}

function isCorrespondingProdDeleted(testFilePath, deletedFiles, fileExists) {
  for (const group of getCorrespondingProdCandidateGroups(testFilePath)) {
    if (!group.some((candidate) => deletedFiles.has(candidate))) continue
    if (typeof fileExists === "function" && group.some((candidate) => fileExists(candidate))) {
      continue
    }
    return true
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
    if (ln < lineNumber && (TOP_LEVEL_BLOCK_END_PATTERN.test(candidate) || TOP_LEVEL_CONST_DECL_PATTERN.test(candidate))) {
      return false
    }
  }
  return false
}

function isCountedCodeExemptionLine(content) {
  if (CODE_NON_ENTRY_LINE_PATTERN.test(content)) return false
  if (EXEMPTION_CONST_DECL_PATTERN.test(content)) {
    // Only count the declaration line itself when it contains inline elements (not just an opening `[` or `{`).
    return !/(?:\[|\{)\s*$/.test(content)
  }
  return true
}

function recordJsonExemptionLine(stat, content, isAdd) {
  const numericMatch = content.match(JSON_NUMERIC_ENTRY_PATTERN)
  if (numericMatch) {
    const [, key, rawValue] = numericMatch
    if (JSON_METADATA_KEYS.has(key)) return
    const target = isAdd ? stat.addedCaps : stat.removedCaps
    target.set(key, Number(rawValue))
    return
  }

  const keyMatch = content.match(JSON_KEY_ENTRY_PATTERN)
  if (keyMatch) {
    if (JSON_METADATA_KEYS.has(keyMatch[1])) return
    if (isAdd) stat.addedEntries += 1
    else stat.removedEntries += 1
    return
  }

  if (JSON_STRING_ITEM_PATTERN.test(content)) {
    if (isAdd) stat.addedEntries += 1
    else stat.removedEntries += 1
  }
}

const CODE_CLOSING_SUFFIX_PATTERN = /(?:\]\s*\)|\}|\])\s*;?\s*$/

function getOrCreate(map, key, create) {
  if (!map.has(key)) map.set(key, create())
  return map.get(key)
}

function isTestCaseLine(filePath, content) {
  if (JS_TEST_FILE_PATTERN.test(filePath)) return JS_TEST_CASE_PATTERN.test(content)
  if (filePath.endsWith(".rs")) return RUST_TEST_CASE_PATTERN.test(content)
  return false
}

function nextDiffExemptionBlockState(content, current) {
  if (EXEMPTION_CONST_DECL_PATTERN.test(content) && !CODE_CLOSING_SUFFIX_PATTERN.test(content)) return true
  if (TOP_LEVEL_BLOCK_END_PATTERN.test(content)) return false
  return current
}

export function analyzeDiff(diffText, options = {}) {
  const { readFileLine, fileExists } = options
  const violations = []
  const deletedFiles = new Set()
  const testStats = new Map()
  const jsonExemptionStats = new Map()
  const codeExemptionStats = new Map()
  const lines = normalizeNewlines(diffText).split("\n")

  let oldFile = null
  let currentFile = null
  let isBinary = false
  let inHunk = false
  let currentLine = 0
  let prevLineNumber = 0
  let prevLineText = ""
  let inDiffExemptionBlock = false

  const getTestStat = (file, deleted) =>
    getOrCreate(testStats, file, () => ({ deleted, removedTests: 0, addedTests: 0 }))
  const getJsonExemptionStat = (file) =>
    getOrCreate(jsonExemptionStats, file, () => ({
      addedCaps: new Map(),
      removedCaps: new Map(),
      addedEntries: 0,
      removedEntries: 0,
    }))
  const getCodeExemptionStat = (file) =>
    getOrCreate(codeExemptionStats, file, () => ({ addedEntries: 0, removedEntries: 0 }))

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      oldFile = null
      currentFile = null
      isBinary = false
      inHunk = false
      currentLine = 0
      prevLineNumber = 0
      prevLineText = ""
      inDiffExemptionBlock = false
      continue
    }

    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      isBinary = true
      inHunk = false
      continue
    }

    if (line.startsWith("--- ")) {
      oldFile = parseDiffPath(line.slice(4), "a/")
      continue
    }

    if (line.startsWith("+++ ")) {
      currentFile = parseDiffPath(line.slice(4), "b/")
      inHunk = false
      inDiffExemptionBlock = false
      if (currentFile === null && oldFile) {
        deletedFiles.add(oldFile)
        if (JS_TEST_FILE_PATTERN.test(oldFile) || RUST_INTEGRATION_TEST_PATTERN.test(oldFile)) {
          getTestStat(oldFile, true)
        }
      }
      continue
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

    if (isAdd && currentFile) {
      const content = line.slice(1)
      if (!isSkippedDiffFile(currentFile)) {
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
      }

      if (isTestCaseLine(currentFile, content)) {
        getTestStat(currentFile, false).addedTests += 1
      }

      if (EXEMPTION_JSON_FILE_PATTERN.test(currentFile)) {
        recordJsonExemptionLine(getJsonExemptionStat(currentFile), content, true)
      } else if (EXEMPTION_CODE_FILE_PATTERN.test(currentFile)) {
        const inside = isInsideCodeExemptionBlock(currentFile, currentLine, content, readFileLine, inDiffExemptionBlock)
        if (inside && isCountedCodeExemptionLine(content)) {
          getCodeExemptionStat(currentFile).addedEntries += 1
        }
        inDiffExemptionBlock = nextDiffExemptionBlockState(content, inDiffExemptionBlock)
      }

      prevLineNumber = currentLine
      prevLineText = content
      currentLine += 1
      continue
    }

    if (isRemove && trackedFile) {
      const content = line.slice(1)
      if (isTestCaseLine(trackedFile, content)) {
        getTestStat(trackedFile, currentFile === null).removedTests += 1
      }

      if (currentFile) {
        if (EXEMPTION_JSON_FILE_PATTERN.test(currentFile)) {
          recordJsonExemptionLine(getJsonExemptionStat(currentFile), content, false)
        } else if (EXEMPTION_CODE_FILE_PATTERN.test(currentFile)) {
          const probeLine = Math.max(1, currentLine)
          const inside = isInsideCodeExemptionBlock(currentFile, probeLine, content, readFileLine, inDiffExemptionBlock)
          if (inside && isCountedCodeExemptionLine(content)) {
            getCodeExemptionStat(currentFile).removedEntries += 1
          }
        }
      }
      continue
    }

    if (isContext && currentFile) {
      const content = line.slice(1)
      if (EXEMPTION_CODE_FILE_PATTERN.test(currentFile)) {
        inDiffExemptionBlock = nextDiffExemptionBlockState(content, inDiffExemptionBlock)
      }
      prevLineNumber = currentLine
      prevLineText = content
      currentLine += 1
      continue
    }
  }

  const removedTests = []
  for (const [file, stat] of testStats) {
    const isJsTest = JS_TEST_FILE_PATTERN.test(file)
    if (stat.deleted) {
      if ((isJsTest && !isCorrespondingProdDeleted(file, deletedFiles, fileExists)) || RUST_INTEGRATION_TEST_PATTERN.test(file)) {
        removedTests.push({ file, kind: "deleted-file", removed: stat.removedTests, added: 0 })
      }
    } else if (stat.removedTests > stat.addedTests) {
      if (!isJsTest || !isCorrespondingProdDeleted(file, deletedFiles, fileExists)) {
        removedTests.push({ file, kind: "removed-cases", removed: stat.removedTests, added: stat.addedTests })
      }
    }
  }

  const exemptionGrowth = []
  for (const [file, stat] of jsonExemptionStats) {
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
  for (const [file, stat] of codeExemptionStats) {
    const netAdded = stat.addedEntries - stat.removedEntries
    if (netAdded > 0) {
      exemptionGrowth.push({ file, netAdded, raisedCaps: [] })
    }
  }

  return { violations, removedTests, exemptionGrowth }
}

export function validateDiff(diffText, options = {}) {
  return analyzeDiff(diffText, options).violations
}

function requireDiffSection(sections, heading, rule, message, violations) {
  const sectionLines = sections.get(heading)
  if (!sectionLines || !hasSubstantiveContent(sectionLines)) {
    violations.push({ rule, field: "body", snippet: heading, message })
  }
}

export function validatePrHygiene({ title, body, author, diff = "", readFileLine, fileExists }) {
  const violations = [
    ...validatePrTitle(title),
    ...validatePrBody(body, { author }),
  ]

  const diffAnalysis = analyzeDiff(diff, { readFileLine, fileExists })
  violations.push(...diffAnalysis.violations)

  if (diffAnalysis.removedTests.length > 0 || diffAnalysis.exemptionGrowth.length > 0) {
    const sections = extractSections(normalizeNewlines(body))

    if (diffAnalysis.removedTests.length > 0) {
      const summary = diffAnalysis.removedTests
        .map((item) =>
          item.kind === "deleted-file"
            ? `${item.file} (deleted)`
            : `${item.file} (-${item.removed}/+${item.added} cases)`,
        )
        .join(", ")
      requireDiffSection(
        sections,
        "## Removed Tests",
        "removed-tests",
        `PR removes tests while production code still exists (${summary}). Add a non-placeholder "## Removed Tests" section listing the replacement guard or justification for each removed test/file.`,
        violations,
      )
    }

    if (diffAnalysis.exemptionGrowth.length > 0) {
      const summary = diffAnalysis.exemptionGrowth
        .map((item) => {
          const parts = []
          if (item.netAdded > 0) parts.push(`+${item.netAdded} entries`)
          if (item.raisedCaps.length > 0) parts.push(`raised caps: ${item.raisedCaps.join("; ")}`)
          return `${item.file} (${parts.join(", ")})`
        })
        .join(", ")
      requireDiffSection(
        sections,
        "## Exemptions",
        "exemption-growth",
        `PR expands contract/ratchet exemptions (${summary}). Add a non-placeholder "## Exemptions" section explaining why each new or expanded exemption is necessary.`,
        violations,
      )
    }
  }

  return violations
}

export function formatHygieneReport(violations) {
  if (violations.length === 0) {
    return "PR hygiene check passed: title, template body, internal-ref redaction, and incremental diff English policy are compliant.\n"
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
  const baseArgs = ["diff", "--unified=0", "--no-color", "--no-ext-diff"]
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

  let eventPr = null
  if (eventPath) {
    const parsed = JSON.parse(readFileSync(eventPath, "utf8"))
    eventPr = parsed.pull_request ?? null
  }

  const title = options.title ?? eventPr?.title ?? ""
  const body =
    options.bodyFile !== undefined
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
      if (base && head) {
        diff = readGitDiff(base, head, options.cwd)
      }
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

  if (summaryPath) {
    appendFileSync(summaryPath, `## PR Hygiene\n\n${report}\n`, "utf8")
  }

  if (violations.length > 0) {
    process.stderr.write(report)
    return 1
  }

  process.stdout.write(report)
  return 0
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  process.exit(runCli())
}
