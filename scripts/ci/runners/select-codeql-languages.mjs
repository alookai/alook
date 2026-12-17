import { spawnSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

export const ALL_LANGUAGES = Object.freeze([
  "actions",
  "c-cpp",
  "javascript-typescript",
  "python",
  "rust",
])

export const ALL_LANGUAGES_SET = new Set(ALL_LANGUAGES)
export const ALL_LANGUAGES_JSON = JSON.stringify(ALL_LANGUAGES)
export const GITHUB_PR_FILES_CAP = 3000

const ALL_LANGUAGE_PATHS = new Set([
  ".github/workflows/codeql.yml",
  "scripts/ci/runners/select-codeql-languages.mjs",
  "scripts/ci/runners/repository-git.mjs",
])

const ALL_LANGUAGE_PREFIXES = [".github/codeql/", ".github/actions/"]

// Include JSON/YAML/HTML/SVG because the CodeQL JS/TS extractor indexes those
// files directly (for example manifest.json, project.yml, and workflow YAML).
const JS_TS_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".html",
  ".htm",
  ".vue",
  ".json",
  ".jsonc",
  ".yml",
  ".yaml",
  ".svg",
])

const JS_TS_BASENAMES = new Set([".npmrc", ".nvmrc", ".node-version"])

const C_CPP_EXTENSIONS = new Set([
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".cxx",
  ".hh",
  ".hpp",
  ".hxx",
  ".m",
  ".mm",
])

const PYTHON_EXTENSIONS = new Set([".py", ".pyi"])
const PYTHON_BASENAMES = new Set([
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "pipfile",
  "pipfile.lock",
])

const SAFE_IGNORED_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".pdf",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".mov",
  ".webm",
  ".wav",
  ".mp3",
  ".css",
  ".scss",
  ".less",
])

const GIT_DIFF_WARNING_PATTERN = /renameLimit|inexact rename|warning:/i
const REQUIREMENTS_TXT_PATTERN = /^requirements.*\.txt$/i
const MAX_GIT_DIFF_BUFFER_BYTES = 64 * 1024 * 1024

export function serializeLanguages(languages) {
  if (!Array.isArray(languages)) {
    throw new TypeError("languages must be an array")
  }
  const unique = new Set()
  for (const language of languages) {
    if (typeof language !== "string" || !ALL_LANGUAGES_SET.has(language)) {
      throw new Error(`Unsupported CodeQL language: ${String(language)}`)
    }
    unique.add(language)
  }
  return JSON.stringify([...unique].sort())
}

export function isValidLanguagesJson(raw) {
  if (typeof raw !== "string") return false
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return false
    return serializeLanguages(parsed) === raw
  } catch {
    return false
  }
}

export function buildCanonicalSubsetMap() {
  const map = {}
  const total = 1 << ALL_LANGUAGES.length
  for (let mask = 1; mask < total; mask += 1) {
    const subset = []
    for (let bit = 0; bit < ALL_LANGUAGES.length; bit += 1) {
      if ((mask & (1 << bit)) !== 0) subset.push(ALL_LANGUAGES[bit])
    }
    map[JSON.stringify(subset)] = subset
  }
  return map
}

function splitPath(filePath) {
  const normalized = filePath.startsWith("./") ? filePath.slice(2) : filePath
  const slashIndex = normalized.lastIndexOf("/")
  const basename = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized
  const dotIndex = basename.lastIndexOf(".")
  const extension = dotIndex > 0 ? basename.slice(dotIndex).toLowerCase() : ""
  return { normalized, basename, lowerBasename: basename.toLowerCase(), extension }
}

export function classifyPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.includes("\0")) {
    return "all"
  }
  const { normalized, lowerBasename, extension } = splitPath(rawPath)
  if (normalized.length === 0 || normalized.includes("\\")) {
    return "all"
  }

  if (
    ALL_LANGUAGE_PATHS.has(normalized) ||
    ALL_LANGUAGE_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return "all"
  }

  const matched = new Set()

  if (
    normalized.startsWith(".github/workflows/") ||
    lowerBasename === "action.yml" ||
    lowerBasename === "action.yaml"
  ) {
    matched.add("actions")
  }

  if (
    JS_TS_EXTENSIONS.has(extension) ||
    JS_TS_BASENAMES.has(lowerBasename) ||
    lowerBasename.startsWith(".oxlintrc") ||
    lowerBasename.startsWith("eslint.config.")
  ) {
    matched.add("javascript-typescript")
  }

  if (
    extension === ".rs" ||
    lowerBasename === "cargo.toml" ||
    lowerBasename === "cargo.lock" ||
    lowerBasename.startsWith("rust-toolchain") ||
    normalized === ".cargo/config.toml" ||
    normalized.endsWith("/.cargo/config.toml") ||
    normalized === ".cargo/config" ||
    normalized.endsWith("/.cargo/config") ||
    (normalized.startsWith("src/desktop/src-tauri/") && extension === ".json")
  ) {
    matched.add("rust")
  }

  if (C_CPP_EXTENSIONS.has(extension) || lowerBasename === "build.rs") {
    matched.add("c-cpp")
  }

  if (
    PYTHON_EXTENSIONS.has(extension) ||
    PYTHON_BASENAMES.has(lowerBasename) ||
    REQUIREMENTS_TXT_PATTERN.test(lowerBasename)
  ) {
    matched.add("python")
  }

  if (matched.size > 0) {
    return ALL_LANGUAGES.filter((language) => matched.has(language))
  }

  if (SAFE_IGNORED_EXTENSIONS.has(extension)) {
    return []
  }

  return "all"
}

function parseExpectedChangedFiles(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return { provided: false, valid: true, value: undefined }
  }
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) {
    return { provided: true, valid: false, value: undefined }
  }
  const parsed = Number(trimmed)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { provided: true, valid: false, value: undefined }
  }
  return { provided: true, valid: true, value: parsed }
}

export function selectLanguagesForPaths(paths, options = {}) {
  if (!Array.isArray(paths)) {
    return { languages: [...ALL_LANGUAGES], reason: "invalid-paths" }
  }

  const expected = parseExpectedChangedFiles(options.expectedChangedFiles)
  if (!expected.valid) {
    return { languages: [...ALL_LANGUAGES], reason: "invalid-expected-count" }
  }
  if (expected.provided) {
    if (expected.value >= GITHUB_PR_FILES_CAP) {
      return { languages: [...ALL_LANGUAGES], reason: "pr-file-count-at-cap" }
    }
    if (expected.value > 0 && paths.length === 0) {
      return { languages: [...ALL_LANGUAGES], reason: "empty-diff-with-expected-files" }
    }
    // With --no-renames, a single rename produces 2 paths, so paths.length < expected
    // strictly signals a missing or truncated diff entry.
    if (paths.length < expected.value) {
      return { languages: [...ALL_LANGUAGES], reason: "truncated-file-list" }
    }
  }

  const selected = new Set()
  for (const filePath of paths) {
    if (typeof filePath !== "string" || filePath.length === 0) {
      return { languages: [...ALL_LANGUAGES], reason: "invalid-path-entry" }
    }
    const classification = classifyPath(filePath)
    if (classification === "all") {
      return { languages: [...ALL_LANGUAGES], reason: "fallback-path", triggerPath: filePath }
    }
    for (const language of classification) {
      selected.add(language)
    }
  }

  return {
    languages: ALL_LANGUAGES.filter((language) => selected.has(language)),
    reason: "matched",
  }
}

export function readChangedPathsFromGit(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const run = options.spawnSyncFn ?? spawnSync
  const env = options.env ?? isolatedRepositoryGitEnvironment()
  let base = options.base
  let head = options.head

  if (!base && !head) {
    const parentCheck = run("git", ["rev-parse", "--verify", "--quiet", "HEAD^2"], {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (parentCheck.error || parentCheck.status !== 0) {
      return {
        ok: false,
        reason: "missing-merge-parent",
        detail: parentCheck.error?.message || (parentCheck.stderr ?? "").trim(),
      }
    }
    base = "HEAD^1"
    head = "HEAD"
  } else if (!base || !head) {
    return { ok: false, reason: "incomplete-diff-range" }
  }

  const diff = run("git", ["diff", "--no-renames", "--name-only", "-z", base, head], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: MAX_GIT_DIFF_BUFFER_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  })

  if (diff.error || diff.status !== 0) {
    return {
      ok: false,
      reason: "git-diff-failed",
      detail: diff.error?.message || (diff.stderr ?? "").trim(),
    }
  }

  if (GIT_DIFF_WARNING_PATTERN.test(diff.stderr ?? "")) {
    return {
      ok: false,
      reason: "git-diff-warning",
      detail: (diff.stderr ?? "").trim(),
    }
  }

  const stdout = diff.stdout ?? ""
  if (stdout.length === 0) {
    return { ok: true, paths: [] }
  }

  if (!stdout.endsWith("\0")) {
    return { ok: false, reason: "unterminated-git-diff" }
  }

  const paths = stdout.slice(0, -1).split("\0")
  if (paths.some((entry) => entry.length === 0)) {
    return { ok: false, reason: "empty-git-diff-entry" }
  }

  return { ok: true, paths }
}

export function resolveCodeqlLanguages(options = {}) {
  const eventName = options.eventName ?? process.env.GITHUB_EVENT_NAME ?? ""
  if (eventName !== "pull_request") {
    return { languages: [...ALL_LANGUAGES], reason: "non-pull-request" }
  }

  const gitResult = readChangedPathsFromGit({
    cwd: options.cwd,
    base: options.base,
    head: options.head,
    spawnSyncFn: options.spawnSyncFn,
    env: options.env,
  })
  if (!gitResult.ok) {
    return {
      languages: [...ALL_LANGUAGES],
      reason: gitResult.reason,
      detail: gitResult.detail,
    }
  }

  return selectLanguagesForPaths(gitResult.paths, {
    expectedChangedFiles: options.expectedChangedFiles,
  })
}

export function runCli(env = process.env, options = {}) {
  let serialized = ALL_LANGUAGES_JSON
  let outcome = { languages: [...ALL_LANGUAGES], reason: "error-fallback" }

  try {
    outcome = resolveCodeqlLanguages({
      eventName: env.GITHUB_EVENT_NAME ?? "",
      cwd: options.cwd ?? process.cwd(),
      base: env.CODEQL_DIFF_BASE || undefined,
      head: env.CODEQL_DIFF_HEAD || undefined,
      expectedChangedFiles: env.PR_CHANGED_FILES,
      spawnSyncFn: options.spawnSyncFn,
    })
    const candidate = serializeLanguages(outcome.languages)
    if (!isValidLanguagesJson(candidate)) {
      throw new Error(`Invalid serialized CodeQL languages: ${candidate}`)
    }
    serialized = candidate
  } catch (error) {
    serialized = ALL_LANGUAGES_JSON
    outcome = {
      languages: [...ALL_LANGUAGES],
      reason: "error-fallback",
      detail: error instanceof Error ? error.message : String(error),
    }
  }

  if (outcome.reason !== "matched" && outcome.reason !== "non-pull-request") {
    const suffix = outcome.triggerPath
      ? ` (${outcome.triggerPath})`
      : outcome.detail
        ? ` (${outcome.detail})`
        : ""
    process.stderr.write(
      `CodeQL language planner fell back to all languages: ${outcome.reason}${suffix}\n`
    )
  }

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `languages=${serialized}\n`, "utf8")
  }

  process.stdout.write(`${serialized}\n`)
  return 0
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  process.exit(runCli())
}
