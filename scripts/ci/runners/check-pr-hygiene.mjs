import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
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

function parseDiffPath(rawHeaderPath) {
  const trimmed = rawHeaderPath.trim()
  if (trimmed === "/dev/null") return null
  let unquoted = trimmed
  if (unquoted.startsWith('"') && unquoted.endsWith('"')) {
    unquoted = unquoted.slice(1, -1).replace(/\\(["\\])/g, "$1")
  }
  if (unquoted.startsWith("b/")) return unquoted.slice(2)
  return unquoted
}

export function validateDiff(diffText, options = {}) {
  const { readFileLine } = options
  const violations = []
  const lines = normalizeNewlines(diffText).split("\n")

  let currentFile = null
  let isBinary = false
  let inHunk = false
  let currentLine = 0
  let prevLineNumber = 0
  let prevLineText = ""

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      currentFile = null
      isBinary = false
      inHunk = false
      currentLine = 0
      prevLineNumber = 0
      prevLineText = ""
      continue
    }

    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      isBinary = true
      inHunk = false
      continue
    }

    if (line.startsWith("+++ ")) {
      currentFile = parseDiffPath(line.slice(4))
      inHunk = false
      continue
    }

    if (line.startsWith("--- ")) {
      continue
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunkMatch) {
      inHunk = true
      currentLine = Number(hunkMatch[1])
      prevLineNumber = 0
      prevLineText = ""
      continue
    }

    if (!inHunk || isBinary || !currentFile) continue

    if (line.startsWith("+")) {
      const content = line.slice(1)
      if (!isSkippedDiffFile(currentFile) && !isAllowlistedCjkPath(currentFile) && CJK_HAN_PATTERN.test(content)) {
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
      prevLineNumber = currentLine
      prevLineText = content
      currentLine += 1
      continue
    }

    if (line.startsWith(" ")) {
      prevLineNumber = currentLine
      prevLineText = line.slice(1)
      currentLine += 1
      continue
    }

    if (line.startsWith("-") || line.startsWith("\\")) {
      continue
    }
  }

  return violations
}

export function validatePrHygiene({ title, body, author, diff = "", readFileLine }) {
  return [
    ...validatePrTitle(title),
    ...validatePrBody(body, { author }),
    ...validateDiff(diff, { readFileLine }),
  ]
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
