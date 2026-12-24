import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, relative, resolve, sep } from "node:path"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const MAX_ROOT_AGENTS_BYTES = 8192
const MAX_SUBDIR_AGENTS_BYTES = 6144

const SKIPPED_DIRS = new Set([
  ".git",
  ".next",
  ".turbo",
  ".wrangler",
  "bundled",
  "dist",
  "node_modules",
  "out",
  "plans",
  "target",
])

const PNPM_BUILTINS = new Set([
  "add",
  "audit",
  "bin",
  "config",
  "create",
  "dedupe",
  "deploy",
  "dlx",
  "doctor",
  "env",
  "exec",
  "fetch",
  "help",
  "i",
  "import",
  "init",
  "install",
  "install-test",
  "licenses",
  "link",
  "list",
  "ls",
  "outdated",
  "pack",
  "patch",
  "patch-commit",
  "patch-remove",
  "prune",
  "publish",
  "rebuild",
  "remove",
  "rm",
  "root",
  "run",
  "self-update",
  "server",
  "setup",
  "start",
  "stop",
  "store",
  "unlink",
  "up",
  "update",
  "why",
])

const BACKTICK_PATH_RE =
  /`((?:(?:\.\.\/)*(?:src|scripts|docs|tests|\.github|\.claude|\.impeccable)\/[^\s`]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._/-]*AGENTS\.md|\.\.\/AGENTS\.md|(?:AGENTS|DESIGN|CONTRIBUTING|README)\.md|package\.json|pnpm-workspace\.yaml|codecov\.yml))`/g

const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)#\s]*)(?:#([^)\s]+))?\)/g

const PNPM_INVOCATION_RE =
  /\bpnpm(?:\s+(?:--filter(?:=|\s+)([^\s`"'|;&]+)))?(?:\s+run)?\s+([a-z][a-z0-9:_-]*)/g

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function discoverAgentsFiles(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue
        walk(resolve(dir, entry.name))
      } else if (entry.isFile() && entry.name === "AGENTS.md") {
        found.push(toPosix(relative(root, resolve(dir, entry.name))))
      }
    }
  }
  walk(root)
  return found.sort()
}

function loadWorkspaceScripts(root: string): {
  rootScripts: Set<string>
  workspaceScripts: Map<string, Set<string>>
} {
  const rootPkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>
  }
  const rootScripts = new Set(Object.keys(rootPkg.scripts ?? {}))
  const workspaceScripts = new Map<string, Set<string>>()

  const workspaceYamlPath = resolve(root, "pnpm-workspace.yaml")
  if (existsSync(workspaceYamlPath)) {
    const yaml = readFileSync(workspaceYamlPath, "utf8")
    for (const match of yaml.matchAll(/^\s*-\s*["']?([^"'\s#]+)["']?/gm)) {
      const pkgPath = resolve(root, match[1]!, "package.json")
      if (!existsSync(pkgPath)) continue
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string
        scripts?: Record<string, string>
      }
      if (pkg.name) {
        workspaceScripts.set(pkg.name, new Set(Object.keys(pkg.scripts ?? {})))
      }
    }
  }

  return { rootScripts, workspaceScripts }
}

function isPlaceholderOrExternalPath(candidate: string): boolean {
  return (
    candidate.includes("<") ||
    candidate.includes(">") ||
    candidate.includes("*") ||
    candidate.includes("${") ||
    candidate.startsWith("http://") ||
    candidate.startsWith("https://") ||
    candidate.startsWith("mailto:") ||
    candidate.startsWith("node_modules/") ||
    candidate === "plans/" ||
    candidate.startsWith("plans/")
  )
}

function resolveTargetPath(root: string, docRelPath: string, candidate: string): string | null {
  const cleaned = candidate.replace(/[.,:;!?]+$/, "")
  if (!cleaned || isPlaceholderOrExternalPath(cleaned)) return null
  const fromRoot = resolve(root, cleaned)
  if (existsSync(fromRoot)) return fromRoot
  const docDir = dirname(resolve(root, docRelPath))
  const fromDoc = resolve(docDir, cleaned)
  if (existsSync(fromDoc)) return fromDoc
  return null
}

function pathExists(root: string, docRelPath: string, candidate: string): boolean {
  const cleaned = candidate.replace(/[.,:;!?]+$/, "")
  if (!cleaned || isPlaceholderOrExternalPath(cleaned)) return true
  return resolveTargetPath(root, docRelPath, cleaned) !== null
}

function githubHeadingSlug(rawHeading: string): string {
  const plain = rawHeading
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase()
  return plain
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-")
}

function extractMarkdownHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>()
  const counts = new Map<string, number>()
  let inFence = false
  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/)
    if (!headingMatch) continue
    const base = githubHeadingSlug(headingMatch[1]!)
    if (!base) continue
    const seen = counts.get(base) ?? 0
    counts.set(base, seen + 1)
    slugs.add(seen === 0 ? base : `${base}-${seen}`)
  }
  return slugs
}

function extractInlineAndShellCodeSegments(markdown: string): string[] {
  const segments: string[] = []
  const lines = markdown.replaceAll("\r\n", "\n").split("\n")
  let inFence = false
  let fenceLang = ""
  let fenceLines: string[] = []

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_-]*)/)
    if (fenceMatch) {
      if (!inFence) {
        inFence = true
        fenceLang = (fenceMatch[1] ?? "").toLowerCase()
        fenceLines = []
      } else {
        if (fenceLang === "" || fenceLang === "sh" || fenceLang === "bash" || fenceLang === "zsh") {
          segments.push(fenceLines.join("\n"))
        }
        inFence = false
        fenceLang = ""
        fenceLines = []
      }
      continue
    }
    if (inFence) {
      fenceLines.push(line)
      continue
    }
    for (const inlineMatch of line.matchAll(/`([^`]+)`/g)) {
      segments.push(inlineMatch[1]!)
    }
  }
  return segments
}

function validateAgentsDocs(root: string): {
  scannedFiles: string[]
  byteSizes: Record<string, number>
  violations: string[]
} {
  const scannedFiles = discoverAgentsFiles(root)
  const byteSizes: Record<string, number> = {}
  const violations: string[] = []
  const { rootScripts, workspaceScripts } = loadWorkspaceScripts(root)

  for (const relPath of scannedFiles) {
    const absPath = resolve(root, relPath)
    const rawBuffer = readFileSync(absPath)
    const bytes = rawBuffer.byteLength
    byteSizes[relPath] = bytes

    const limit = relPath === "AGENTS.md" ? MAX_ROOT_AGENTS_BYTES : MAX_SUBDIR_AGENTS_BYTES
    if (bytes > limit) {
      violations.push(
        `${relPath} exceeds byte ratchet: ${bytes} bytes > ${limit} bytes. Slim prose or move rules into CI contracts.`,
      )
    }

    const content = rawBuffer.toString("utf8")
    const checkedPaths = new Set<string>()
    for (const match of content.matchAll(BACKTICK_PATH_RE)) {
      const candidate = match[1]!
      if (checkedPaths.has(candidate)) continue
      checkedPaths.add(candidate)
      if (!pathExists(root, relPath, candidate)) {
        violations.push(`${relPath} references missing path \`${candidate}\``)
      }
    }

    const headingSlugsCache = new Map<string, Set<string>>()
    const getHeadingSlugs = (targetAbsPath: string): Set<string> => {
      let cached = headingSlugsCache.get(targetAbsPath)
      if (!cached) {
        cached = extractMarkdownHeadingSlugs(readFileSync(targetAbsPath, "utf8"))
        headingSlugsCache.set(targetAbsPath, cached)
      }
      return cached
    }

    const checkedLinks = new Set<string>()
    for (const match of content.matchAll(MARKDOWN_LINK_RE)) {
      const target = match[1] ?? ""
      const anchor = match[2]
      const linkKey = `${target}#${anchor ?? ""}`
      if (checkedLinks.has(linkKey)) continue
      checkedLinks.add(linkKey)

      if (target && isPlaceholderOrExternalPath(target)) continue
      if (target && !pathExists(root, relPath, target)) {
        violations.push(`${relPath} contains broken markdown link (${target})`)
        continue
      }
      if (anchor) {
        const resolvedTarget = target ? resolveTargetPath(root, relPath, target) : absPath
        if (resolvedTarget && resolvedTarget.toLowerCase().endsWith(".md")) {
          const decodedAnchor = decodeURIComponent(anchor).toLowerCase()
          if (!getHeadingSlugs(resolvedTarget).has(decodedAnchor)) {
            violations.push(`${relPath} contains broken markdown anchor (${target}#${anchor})`)
          }
        }
      }
    }

    const checkedScripts = new Set<string>()
    for (const segment of extractInlineAndShellCodeSegments(content)) {
      for (const match of segment.matchAll(PNPM_INVOCATION_RE)) {
        const filterPkg = match[1]
        const script = match[2]!
        if (PNPM_BUILTINS.has(script)) continue
        const key = `${filterPkg ?? ""}:${script}`
        if (checkedScripts.has(key)) continue
        checkedScripts.add(key)

        if (filterPkg) {
          const pkgScripts = workspaceScripts.get(filterPkg)
          if (!pkgScripts) {
            violations.push(`${relPath} references unknown pnpm workspace filter "${filterPkg}"`)
          } else if (!pkgScripts.has(script)) {
            violations.push(`${relPath} references missing script "${script}" in workspace "${filterPkg}"`)
          }
        } else if (!rootScripts.has(script)) {
          violations.push(`${relPath} references missing root script "pnpm ${script}"`)
        }
      }
    }
  }

  return { scannedFiles, byteSizes, violations }
}

describe("AGENTS.md anti-rot contract", () => {
  it("enforces byte-size ratchets, referenced path existence, and pnpm script validity across all AGENTS.md files", () => {
    const report = validateAgentsDocs(REPO_ROOT)
    expect(report.scannedFiles).toContain("AGENTS.md")
    expect(report.scannedFiles.length).toBeGreaterThanOrEqual(6)
    expect(report.byteSizes["AGENTS.md"]).toBeLessThanOrEqual(MAX_ROOT_AGENTS_BYTES)
    expect(report.violations).toEqual([])
  })

  it("catches oversized AGENTS.md files, stale paths, broken markdown links, and nonexistent pnpm scripts", () => {
    const fixtureRoot = mkdtempSync(resolve(tmpdir(), "agents-doc-contract-"))
    try {
      mkdirSync(resolve(fixtureRoot, "src/web"), { recursive: true })
      writeFileSync(
        resolve(fixtureRoot, "package.json"),
        JSON.stringify({ name: "fixture", scripts: { check: "echo ok", bump: "echo ok" } }),
      )
      writeFileSync(resolve(fixtureRoot, "pnpm-workspace.yaml"), 'packages:\n  - "src/web"\n')
      writeFileSync(
        resolve(fixtureRoot, "src/web/package.json"),
        JSON.stringify({ name: "@fixture/web", scripts: { build: "echo build" } }),
      )
      writeFileSync(
        resolve(fixtureRoot, "GUIDE.md"),
        ["# Fixture Guide", "## Real Section"].join("\n"),
      )
      writeFileSync(
        resolve(fixtureRoot, "AGENTS.md"),
        [
          "# Fixture",
          "See `src/shared/src/schema.ts`, [Missing](MISSING.md), [Good](GUIDE.md#real-section), and [Stale](GUIDE.md#broken-heading).",
          "Run `pnpm ghost:script` and `pnpm --filter @fixture/web missing:cmd`.",
          "x".repeat(MAX_ROOT_AGENTS_BYTES + 10),
        ].join("\n"),
      )
      writeFileSync(
        resolve(fixtureRoot, "src/web/AGENTS.md"),
        [
          "# Web",
          "Valid: `package.json`, `plans/dev.md`, `src/web/<slug>.mdx`, `node_modules/next/dist/docs/`.",
          "Valid scripts: `pnpm check`, `pnpm --filter @fixture/web build`, `pnpm install`.",
          "Broken: `src/web/does-not-exist.ts`.",
        ].join("\n"),
      )

      const report = validateAgentsDocs(fixtureRoot)
      expect(report.violations).toEqual([
        expect.stringContaining("AGENTS.md exceeds byte ratchet:"),
        "AGENTS.md references missing path `src/shared/src/schema.ts`",
        "AGENTS.md contains broken markdown link (MISSING.md)",
        "AGENTS.md contains broken markdown anchor (GUIDE.md#broken-heading)",
        'AGENTS.md references missing root script "pnpm ghost:script"',
        'AGENTS.md references missing script "missing:cmd" in workspace "@fixture/web"',
        "src/web/AGENTS.md references missing path `src/web/does-not-exist.ts`",
      ])
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true })
    }
  })
})
