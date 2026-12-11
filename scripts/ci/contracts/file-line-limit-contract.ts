import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, relative, resolve } from "node:path"

export const MAX_PRODUCTION_FILE_LINES = 1_000

export const GUARDED_PRODUCTION_ROOTS = [
  "src/web",
  "src/shared",
  "src/daemon",
  "src/desktop",
  "src/ws-do",
  "src/queue-worker",
  "src/email-worker",
  "src/page-host",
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
  ".next",
  ".open-next",
  ".turbo",
  ".wrangler",
  ".render-deps",
  "gen",
  "target",
  "storybook-static",
  "coverage",
  ".git",
])

const INCLUDED_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/
const TEST_FILE_RE = /\.(?:test|spec|harness)\.[^/]+$/
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|test|tests|test-fixtures|test-utils|fixtures)(?:\/|$)/

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function isInGuardedRoot(relPath: string): boolean {
  return GUARDED_PRODUCTION_ROOTS.some(
    (rootPrefix) => relPath === rootPrefix || relPath.startsWith(`${rootPrefix}/`),
  )
}

export function isGuardedProductionSourceFile(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/")
  if (!isInGuardedRoot(normalized)) return false
  const base = basename(normalized)
  if (!INCLUDED_EXT_RE.test(base)) return false
  if (DECLARATION_FILE_RE.test(base)) return false
  if (TEST_FILE_RE.test(normalized)) return false
  if (TEST_DIR_RE.test(normalized)) return false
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
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      collectProductionFiles(root, fullPath, out)
      continue
    }
    if (!entry.isFile()) {
      if (!entry.isSymbolicLink()) continue
      const targetStat = statSync(fullPath, { throwIfNoEntry: false })
      if (!targetStat?.isFile()) continue
    }
    const relPath = relative(root, fullPath).replaceAll("\\", "/")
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

  if (!Number.isInteger(maxLines) || maxLines <= 0) {
    violations.push(`Invalid ratchet maxLines: expected positive integer, received ${String(maxLines)}.`)
  }

  const ratchetKeys = Object.keys(ratchet.maxLinesByFile)
  const sortedRatchetKeys = [...ratchetKeys].sort(compareCodePoint)
  if (JSON.stringify(ratchetKeys) !== JSON.stringify(sortedRatchetKeys)) {
    violations.push("file-line-limit-ratchet.json keys must remain sorted lexicographically.")
  }

  for (const [relPath, actual] of lineCounts.entries()) {
    if (actual <= maxLines) continue
    overLimitFiles[relPath] = actual
    const allowed = ratchet.maxLinesByFile[relPath]
    if (allowed === undefined) {
      violations.push(
        `Production file "${relPath}" has ${actual} lines (limit ${maxLines}). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.`,
      )
    } else if (actual > allowed) {
      violations.push(
        `Ratcheted file "${relPath}" grew beyond its cap: actual=${actual}, allowed=${allowed}. Reduce or split it instead of raising the cap.`,
      )
    }
  }

  for (const [relPath, allowed] of Object.entries(ratchet.maxLinesByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (!Number.isInteger(allowed) || allowed <= maxLines) {
      violations.push(
        `Invalid ratchet cap for "${relPath}": expected integer > ${maxLines}, received ${String(allowed)}.`,
      )
      continue
    }
    const actual = lineCounts.get(relPath)
    if (actual === undefined) {
      violations.push(`Stale ratchet entry "${relPath}": file does not exist in guarded production roots.`)
      continue
    }
    if (actual <= maxLines) {
      violations.push(
        `Stale ratchet entry "${relPath}": file is now ${actual} lines (<= ${maxLines}); remove it from file-line-limit-ratchet.json.`,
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
