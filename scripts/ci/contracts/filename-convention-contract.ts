import { existsSync, readdirSync } from "node:fs"
import { basename, relative, resolve } from "node:path"

export interface FilenameConventionAllowlist {
  schemaVersion: number
  policy: string
  allowedNonKebabFiles: Record<string, string>
}

export interface FilenameConventionReport {
  scannedFileCount: number
  nonKebabFiles: string[]
  misplacedLibHooks: string[]
  misplacedTestHarnesses: string[]
  violations: string[]
}

export const GUARDED_ROOTS = [
  "src/web",
  "src/api",
  "src/shared",
  "src/sdk",
  "src/db-query-check",
  "src/ui-perf-check",
  "src/daemon",
  "src/ws-do",
  "src/queue-worker",
  "src/email-worker",
  "src/page-host",
  "src/release-host",
  "src/app",
  "src/storybook",
  "scripts",
] as const

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "out",
  ".turbo",
  ".wrangler",
  ".render-deps",
  "gen",
  "target",
  "storybook-static",
  "coverage",
  ".git",
])

const INCLUDED_EXT_RE = /\.(?:js|mjs|cjs|ts|tsx|mts|cts)$/
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/
const KEBAB_SEGMENT_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const LIB_HOOK_BASENAME_RE = /^use-.*\.(?:ts|tsx)$/
const LIB_HOOK_TEST_EXCLUSION_RE = /(^|\/)(__tests__|test-fixtures)\/|\.(?:test|spec)\.[^/]+$/
const TEST_HARNESS_PATH_RE = /test-harness/i
const HARNESS_EXT_RE = /\.harness\.tsx?$/i

function isInGuardedRoot(relPath: string): boolean {
  return GUARDED_ROOTS.some((rootPrefix) => relPath === rootPrefix || relPath.startsWith(`${rootPrefix}/`))
}

function isIncludedSourceFile(relPath: string): boolean {
  const base = basename(relPath)
  if (!INCLUDED_EXT_RE.test(base)) return false
  if (DECLARATION_FILE_RE.test(base)) return false
  return true
}

export function isKebabCaseFilename(filePath: string): boolean {
  const base = basename(filePath)
  const segments = base.split(".").slice(0, -1)
  if (segments.length === 0) return false
  return segments.every((segment) => KEBAB_SEGMENT_RE.test(segment))
}

function collectGuardedFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      collectGuardedFiles(root, resolve(directory, entry.name), out)
      continue
    }
    if (!entry.isFile()) continue
    const fullPath = resolve(directory, entry.name)
    const relPath = relative(root, fullPath).replaceAll("\\", "/")
    if (!isIncludedSourceFile(relPath)) continue
    out.push(relPath)
  }
  return out
}

export function scanGuardedFiles(root: string, filesOverride?: readonly string[]): string[] {
  if (filesOverride) {
    return filesOverride
      .map((file) => file.replaceAll("\\", "/"))
      .filter((relPath) => isInGuardedRoot(relPath) && isIncludedSourceFile(relPath))
      .sort()
  }

  const collected: string[] = []
  for (const guardedRoot of GUARDED_ROOTS) {
    collectGuardedFiles(root, resolve(root, guardedRoot), collected)
  }
  return collected.sort()
}

export function validateFilenameConventions(
  root: string,
  allowlist: FilenameConventionAllowlist,
  options?: {
    filesOverride?: readonly string[]
  },
): FilenameConventionReport {
  const scannedFiles = scanGuardedFiles(root, options?.filesOverride)
  const scannedSet = new Set(scannedFiles)
  const violations: string[] = []
  const nonKebabFiles: string[] = []
  const misplacedLibHooks: string[] = []
  const misplacedTestHarnesses: string[] = []

  for (const relPath of scannedFiles) {
    const base = basename(relPath)

    if (!isKebabCaseFilename(relPath)) {
      nonKebabFiles.push(relPath)
      if (!Object.prototype.hasOwnProperty.call(allowlist.allowedNonKebabFiles, relPath)) {
        violations.push(`Non-kebab JS/TS filename "${relPath}" must use kebab-case`)
      }
    }

    if (
      relPath.startsWith("src/web/src/lib/")
      && !LIB_HOOK_TEST_EXCLUSION_RE.test(relPath)
      && LIB_HOOK_BASENAME_RE.test(base)
    ) {
      misplacedLibHooks.push(relPath)
      violations.push(
        `React hook "${relPath}" must live under src/web/src/hooks/** or src/web/src/hooks/community/** instead of src/web/src/lib/**`,
      )
    }

    if (
      (relPath.startsWith("src/web/src/hooks/") || relPath.startsWith("src/web/src/components/"))
      && (TEST_HARNESS_PATH_RE.test(relPath) || HARNESS_EXT_RE.test(base))
    ) {
      misplacedTestHarnesses.push(relPath)
      violations.push(
        `Test harness "${relPath}" must live under src/web/src/test/** instead of src/web/src/hooks/** or src/web/src/components/**`,
      )
    }
  }

  for (const [relPath, reason] of Object.entries(allowlist.allowedNonKebabFiles).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (!reason || reason.trim().length === 0) {
      violations.push(`Allowlisted non-kebab file "${relPath}" must include a non-empty reason`)
    }
    if (!scannedSet.has(relPath)) {
      violations.push(`Stale allowlist entry "${relPath}": file does not exist in guarded roots`)
      continue
    }
    if (!options?.filesOverride && !existsSync(resolve(root, relPath))) {
      violations.push(`Stale allowlist entry "${relPath}": file is missing on disk`)
      continue
    }
    if (isKebabCaseFilename(relPath)) {
      violations.push(`Stale allowlist entry "${relPath}": filename already complies with kebab-case`)
    }
  }

  return {
    scannedFileCount: scannedFiles.length,
    nonKebabFiles,
    misplacedLibHooks,
    misplacedTestHarnesses,
    violations,
  }
}
