import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))

const WORKER_RUNTIME_ROOTS = [
  "src/api/src",
  "src/web/src",
  "src/ws-do/src",
  "src/queue-worker/src",
  "src/email-worker/src",
  "src/page-host/src",
  "src/release-host/src",
  "src/shared/src",
] as const

const WORKER_RUNTIME_EXTRA_FILES = ["src/web/custom-worker.ts"] as const

// Narrow explicit allowlist: authenticated GitHub OAuth grant revocation during account deletion.
const ALLOWED_GITHUB_API_FILES = new Set([
  "src/api/src/services/account-deletion-providers.ts",
])

const SOURCE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/
const TEST_OR_TYPE_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|\.d\.ts)$/
const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "bundled",
  ".cache",
  ".next",
  ".wrangler",
  "coverage",
  "__tests__",
  "__fixtures__",
  "test-fixtures",
])
const GITHUB_API_HOST_RE = /\bapi\.github\.com\b/i

interface GitHubApiEgressViolation {
  readonly file: string
  readonly line: number
  readonly snippet: string
}

function normalizeRelPath(root: string, filePath: string): string {
  return relative(root, filePath).replaceAll("\\", "/")
}

function collectRuntimeSourceFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) {
          walk(fullPath)
        }
        continue
      }
      if (!entry.isFile()) {
        continue
      }
      if (!SOURCE_FILE_EXT_RE.test(entry.name) || TEST_OR_TYPE_FILE_RE.test(entry.name)) {
        continue
      }
      files.push(fullPath)
    }
  }

  for (const relDir of WORKER_RUNTIME_ROOTS) {
    const absDir = resolve(root, relDir)
    if (existsSync(absDir)) {
      walk(absDir)
    }
  }
  for (const relFile of WORKER_RUNTIME_EXTRA_FILES) {
    const absFile = resolve(root, relFile)
    if (existsSync(absFile)) {
      files.push(absFile)
    }
  }
  return files.sort()
}

function scanWorkerGitHubApiReferences(
  root: string,
  allowlist: ReadonlySet<string> = ALLOWED_GITHUB_API_FILES,
): {
  readonly scannedCount: number
  readonly violations: GitHubApiEgressViolation[]
  readonly matchedAllowlist: Set<string>
} {
  const files = collectRuntimeSourceFiles(root)
  const violations: GitHubApiEgressViolation[] = []
  const matchedAllowlist = new Set<string>()

  for (const filePath of files) {
    const relPath = normalizeRelPath(root, filePath)
    const content = readFileSync(filePath, "utf8")
    if (!GITHUB_API_HOST_RE.test(content)) {
      continue
    }
    if (allowlist.has(relPath)) {
      matchedAllowlist.add(relPath)
      continue
    }
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (GITHUB_API_HOST_RE.test(lines[i])) {
        violations.push({
          file: relPath,
          line: i + 1,
          snippet: lines[i].trim().slice(0, 140),
        })
      }
    }
  }

  return { scannedCount: files.length, violations, matchedAllowlist }
}

describe("Cloudflare Worker runtime api.github.com egress contract", () => {
  it("bans unauthenticated api.github.com references across all Cloudflare Worker runtime packages", () => {
    const report = scanWorkerGitHubApiReferences(REPO_ROOT)

    expect(report.scannedCount).toBeGreaterThan(0)
    expect(report.violations).toEqual([])
    for (const allowedFile of ALLOWED_GITHUB_API_FILES) {
      expect(report.matchedAllowlist.has(allowedFile), `stale allowlist entry: ${allowedFile}`).toBe(true)
    }
  })

  it("flags unallowlisted api.github.com references while ignoring test files and allowlisted OAuth grant revocation", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "alook-gh-api-contract-"))
    try {
      mkdirSync(resolve(tempRoot, "src/release-host/src"), { recursive: true })
      mkdirSync(resolve(tempRoot, "src/api/src/services"), { recursive: true })
      writeFileSync(
        resolve(tempRoot, "src/release-host/src/channels.ts"),
        'const url = "https://api.github.com/repos/alookai/alook/releases"\n',
      )
      writeFileSync(
        resolve(tempRoot, "src/release-host/src/channels.test.ts"),
        'const mockUrl = "https://api.github.com/repos/alookai/alook/releases"\n',
      )
      writeFileSync(
        resolve(tempRoot, "src/api/src/services/account-deletion-providers.ts"),
        'const revokeUrl = "https://api.github.com/applications/id/grant"\n',
      )

      const report = scanWorkerGitHubApiReferences(tempRoot)
      expect(report.violations).toEqual([
        {
          file: "src/release-host/src/channels.ts",
          line: 1,
          snippet: 'const url = "https://api.github.com/repos/alookai/alook/releases"',
        },
      ])
      expect(report.matchedAllowlist.has("src/api/src/services/account-deletion-providers.ts")).toBe(true)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
