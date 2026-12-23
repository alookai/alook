import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, relative, resolve } from "node:path"

export const MAX_PRODUCTION_FILE_LINES = 1_000

export const GUARDED_PRODUCTION_ROOTS = [
  "src/web",
  "src/api",
  "src/shared",
  "src/db-query-check",
  "src/ui-perf-check",
  "src/daemon",
  "src/desktop",
  "src/ws-do",
  "src/queue-worker",
  "src/email-worker",
  "src/page-host",
  "src/release-host",
  "src/app",
  "src/storybook",
  "scripts",
] as const

export interface FileLineLimitRatchet {
  schemaVersion: number
  policy: string
  maxLines: number
  maxLinesByFile: Record<string, number>
}

export interface FileLineLimitReport {
  scannedFileCount: number
  overLimitFiles: Record<string, number>
  violations: string[]
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "bundled",
  ".cache",
  ".next",
  "out",
  ".turbo",
  ".wrangler",
  ".render-deps",
  "storybook-static",
  "coverage",
  ".git",
])

const SKIPPED_PATH_PREFIXES = [
  "src/desktop/src-tauri/gen/",
  "src/desktop/src-tauri/target/",
  "src/web/public/community-shell/",
  "src/web/public/sw.js",
] as const

const INCLUDED_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/
const TEST_FILE_RE = /\.(?:test|spec|harness)\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/
const ALWAYS_TEST_DIR_RE = /(?:^|\/)(?:__tests__|test-fixtures|test-utils|fixtures)(?:\/|$)/
const PACKAGE_TEST_ROOT_RE = /^(?:tests\/|src\/[^/]+\/(?:src\/)?tests?\/)/

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isInGuardedRoot(relPath: string): boolean {
  return GUARDED_PRODUCTION_ROOTS.some(
    (rootPrefix) => relPath === rootPrefix || relPath.startsWith(`${rootPrefix}/`),
  )
}

function isSkippedPath(relPath: string): boolean {
  if (SKIPPED_PATH_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(prefix))) {
    return true
  }
  const segments = relPath.split("/")
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SKIPPED_DIRS.has(segments[i]!)) return true
  }
  return false
}

export function isGuardedProductionSourceFile(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/")
  if (!isInGuardedRoot(normalized)) return false
  if (isSkippedPath(normalized)) return false
  const base = basename(normalized)
  if (!INCLUDED_EXT_RE.test(base)) return false
  if (DECLARATION_FILE_RE.test(base)) return false
  if (TEST_FILE_RE.test(normalized)) return false
  if (ALWAYS_TEST_DIR_RE.test(normalized)) return false
  if (PACKAGE_TEST_ROOT_RE.test(normalized)) return false
  return true
}

export function countSourceLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.replace(/\r\n?/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length
}

function collectProductionFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = resolve(directory, entry.name)
    const relPath = relative(root, fullPath).replaceAll("\\", "/")
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      if (SKIPPED_PATH_PREFIXES.some((prefix) => `${relPath}/`.startsWith(prefix))) continue
      collectProductionFiles(root, fullPath, out)
      continue
    }
    if (!entry.isFile()) {
      if (!entry.isSymbolicLink()) continue
      const targetStat = statSync(fullPath, { throwIfNoEntry: false })
      if (!targetStat?.isFile()) continue
    }
    if (!isGuardedProductionSourceFile(relPath)) continue
    out.push(relPath)
  }
  return out
}

export function scanProductionFileLineCounts(
  root: string,
  lineCountsOverride?: Readonly<Record<string, number>>,
): Map<string, number> {
  const counts = new Map<string, number>()
  if (lineCountsOverride) {
    for (const [rawPath, lines] of Object.entries(lineCountsOverride).sort(([a], [b]) => compareCodePoint(a, b))) {
      const relPath = rawPath.replaceAll("\\", "/")
      if (!isGuardedProductionSourceFile(relPath)) continue
      counts.set(relPath, lines)
    }
    return counts
  }

  const files: string[] = []
  for (const guardedRoot of GUARDED_PRODUCTION_ROOTS) {
    collectProductionFiles(root, resolve(root, guardedRoot), files)
  }
  files.sort(compareCodePoint)
  for (const relPath of files) {
    counts.set(relPath, countSourceLines(readFileSync(resolve(root, relPath), "utf8")))
  }
  return counts
}

export function validateFileLineLimits(
  root: string,
  ratchet: FileLineLimitRatchet,
  options?: {
    lineCountsOverride?: Readonly<Record<string, number>>
  },
): FileLineLimitReport {
  const maxLines = ratchet.maxLines
  const lineCounts = scanProductionFileLineCounts(root, options?.lineCountsOverride)
  const overLimitFiles: Record<string, number> = {}
  const violations: string[] = []

  if (!Number.isInteger(maxLines) || maxLines !== MAX_PRODUCTION_FILE_LINES) {
    violations.push(
      `Invalid ratchet maxLines: expected ${MAX_PRODUCTION_FILE_LINES}, received ${String(maxLines)}.`,
    )
  }

  const effectiveLimit =
    Number.isInteger(maxLines) && maxLines > 0 ? maxLines : MAX_PRODUCTION_FILE_LINES

  const ratchetKeys = Object.keys(ratchet.maxLinesByFile)
  const sortedRatchetKeys = [...ratchetKeys].sort(compareCodePoint)
  if (JSON.stringify(ratchetKeys) !== JSON.stringify(sortedRatchetKeys)) {
    violations.push("file-line-limit-ratchet.json keys must remain sorted lexicographically.")
  }

  for (const [relPath, actual] of lineCounts.entries()) {
    if (actual <= effectiveLimit) continue
    overLimitFiles[relPath] = actual
    const allowed = ratchet.maxLinesByFile[relPath]
    if (allowed === undefined) {
      violations.push(
        `Production file "${relPath}" has ${actual} lines (limit ${effectiveLimit}). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.`,
      )
    } else if (actual > allowed) {
      violations.push(
        `Ratcheted file "${relPath}" grew beyond its cap: actual=${actual}, allowed=${allowed}. Reduce or split it instead of raising the cap.`,
      )
    }
  }

  for (const [relPath, allowed] of Object.entries(ratchet.maxLinesByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (!Number.isInteger(allowed) || allowed <= effectiveLimit) {
      violations.push(
        `Invalid ratchet cap for "${relPath}": expected integer > ${effectiveLimit}, received ${String(allowed)}.`,
      )
      continue
    }
    const actual = lineCounts.get(relPath)
    if (actual === undefined) {
      violations.push(`Stale ratchet entry "${relPath}": file does not exist in guarded production roots.`)
      continue
    }
    if (actual <= effectiveLimit) {
      violations.push(
        `Stale ratchet entry "${relPath}": file is now ${actual} lines (<= ${effectiveLimit}); remove it from file-line-limit-ratchet.json.`,
      )
      continue
    }
    if (actual < allowed) {
      violations.push(
        `Ratchet cap for "${relPath}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in file-line-limit-ratchet.json.`,
      )
    }
  }

  return {
    scannedFileCount: lineCounts.size,
    overLimitFiles,
    violations,
  }
}
