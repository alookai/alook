import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"

export interface ExportedTypeMirrorEntry {
  files: string[]
  reason: string
}

export interface ExportedTypeMirrorsManifest {
  schemaVersion: number
  policy: string
  allowedMirrors: Record<string, ExportedTypeMirrorEntry>
}

export interface SyntheticSourceFile {
  file: string
  source: string
}

export interface PackageManifestInfo {
  root: string
  name: string
  dependencyNames: Set<string>
}

export interface ExportedTypeUniquenessReport {
  scannedFileCount: number
  duplicates: Record<string, string[]>
  violations: string[]
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".open-next",
  "out",
  ".turbo",
  ".wrangler",
  ".render-deps",
  "gen",
  "target",
])

const EXCLUDED_RELATIVE_PATH_RE = /(^|\/)(__tests__|__mocks__|test|tests|test-runtime|test-fixtures|test-utils|testing|app-store-capture|readme-capture)\/|\.(test|spec|stories)\.(ts|tsx|mts)$|(^|\/)test-harness\.ts$/

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX
  return ts.ScriptKind.TS
}

function collectProductionSourceFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      collectProductionSourceFiles(root, resolve(directory, entry.name), out)
      continue
    }
    if (!entry.isFile()) continue
    if (!/\.(ts|tsx|mts)$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue
    const fullPath = resolve(directory, entry.name)
    const relPath = relative(root, fullPath).replaceAll("\\", "/")
    if (!relPath.startsWith("src/")) continue
    if (EXCLUDED_RELATIVE_PATH_RE.test(relPath)) continue
    out.push(fullPath)
  }
  return out
}

export function extractExportedTypeDeclarations(filePath: string, source: string): string[] {
  if (!/\bexport\b/.test(source) || !/\b(?:interface|type|enum)\b/.test(source)) return []
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, scriptKindFor(filePath))
  const seen = new Set<string>()
  for (const stmt of sf.statements) {
    if (
      !ts.isInterfaceDeclaration(stmt)
      && !ts.isTypeAliasDeclaration(stmt)
      && !ts.isEnumDeclaration(stmt)
    ) {
      continue
    }
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined
    if (!mods?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword)) continue
    seen.add(stmt.name.text)
  }
  return [...seen].sort()
}

function findNearestPackageManifest(
  root: string,
  relFile: string,
  cache: Map<string, PackageManifestInfo | null>,
): PackageManifestInfo | null {
  let current = dirname(resolve(root, relFile))
  const normalizedRoot = resolve(root)
  while (current.startsWith(normalizedRoot)) {
    const cached = cache.get(current)
    if (cached !== undefined) return cached
    const pkgPath = resolve(current, "package.json")
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        peerDependencies?: Record<string, string>
      }
      const info: PackageManifestInfo = {
        root: relative(normalizedRoot, current).replaceAll("\\", "/") || ".",
        name: parsed.name ?? relative(normalizedRoot, current).replaceAll("\\", "/"),
        dependencyNames: new Set([
          ...Object.keys(parsed.dependencies ?? {}),
          ...Object.keys(parsed.devDependencies ?? {}),
          ...Object.keys(parsed.peerDependencies ?? {}),
        ]),
      }
      cache.set(current, info)
      return info
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

export function scanExportedTypeDeclarations(
  root: string,
  filesOverride?: readonly SyntheticSourceFile[],
): { scannedFileCount: number; declarationsByType: Map<string, string[]> } {
  const declarationsByType = new Map<string, string[]>()
  const entries = filesOverride
    ? filesOverride.map((entry) => ({
        relPath: entry.file.replaceAll("\\", "/"),
        source: entry.source,
      }))
    : collectProductionSourceFiles(root, resolve(root, "src"))
        .sort()
        .map((fullPath) => ({
          relPath: relative(root, fullPath).replaceAll("\\", "/"),
          source: readFileSync(fullPath, "utf8"),
        }))

  for (const { relPath, source } of entries) {
    for (const typeName of extractExportedTypeDeclarations(relPath, source)) {
      const list = declarationsByType.get(typeName) ?? []
      list.push(relPath)
      declarationsByType.set(typeName, list)
    }
  }

  for (const list of declarationsByType.values()) {
    list.sort()
  }

  return { scannedFileCount: entries.length, declarationsByType }
}

export function validateExportedTypeUniqueness(
  root: string,
  manifest: ExportedTypeMirrorsManifest,
  options?: {
    filesOverride?: readonly SyntheticSourceFile[]
    packageResolver?: (relFile: string) => PackageManifestInfo | null
  },
): ExportedTypeUniquenessReport {
  const { scannedFileCount, declarationsByType } = scanExportedTypeDeclarations(root, options?.filesOverride)
  const violations: string[] = []
  const duplicates: Record<string, string[]> = {}

  for (const [typeName, files] of [...declarationsByType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (files.length <= 1) continue
    duplicates[typeName] = files
    const allowed = manifest.allowedMirrors[typeName]
    if (!allowed) {
      violations.push(`Unallowlisted duplicate exported type "${typeName}" declared in: ${files.join(", ")}`)
      continue
    }
    const expectedFiles = [...allowed.files].sort()
    if (
      files.length !== expectedFiles.length
      || files.some((file, index) => file !== expectedFiles[index])
    ) {
      violations.push(
        `Allowlisted mirror "${typeName}" file list mismatch: expected [${expectedFiles.join(", ")}], actual [${files.join(", ")}]`,
      )
    }
  }

  const pkgCache = new Map<string, PackageManifestInfo | null>()
  const resolvePkg = options?.packageResolver
    ?? ((relFile: string) => findNearestPackageManifest(root, relFile, pkgCache))

  for (const [typeName, entry] of Object.entries(manifest.allowedMirrors).sort(([a], [b]) => a.localeCompare(b))) {
    if (!entry.reason || entry.reason.trim().length === 0) {
      violations.push(`Allowlisted mirror "${typeName}" must include a non-empty reason`)
    }
    if (entry.files.length < 2) {
      violations.push(`Allowlisted mirror "${typeName}" must list at least 2 files`)
    }
    const sortedFiles = [...entry.files].sort()
    if (entry.files.some((file, index) => file !== sortedFiles[index])) {
      violations.push(`Allowlisted mirror "${typeName}" files must be sorted lexicographically`)
    }
    const actualFiles = declarationsByType.get(typeName)
    if (!actualFiles || actualFiles.length < 2) {
      violations.push(
        `Stale allowlist entry "${typeName}": currently declared in ${actualFiles?.length ?? 0} file(s)`,
      )
    }

    const packages = entry.files.map((relFile) => {
      if (!options?.filesOverride && !existsSync(resolve(root, relFile))) {
        violations.push(`Allowlisted mirror "${typeName}" references missing file "${relFile}"`)
      }
      const pkg = resolvePkg(relFile)
      if (!pkg) {
        violations.push(`Allowlisted mirror "${typeName}" file "${relFile}" has no owning package.json`)
      }
      return { relFile, pkg }
    })

    for (let i = 0; i < packages.length; i += 1) {
      for (let j = i + 1; j < packages.length; j += 1) {
        const left = packages[i]?.pkg
        const right = packages[j]?.pkg
        if (!left || !right) continue
        if (left.root === right.root) {
          violations.push(
            `Allowlisted mirror "${typeName}" must span distinct packages, not intra-package "${left.root}"`,
          )
          continue
        }
        if (left.dependencyNames.has(right.name) || right.dependencyNames.has(left.name)) {
          violations.push(
            `Allowlisted mirror "${typeName}" connects dependent packages "${left.name}" and "${right.name}" — import instead of mirroring`,
          )
        }
      }
    }
  }

  return { scannedFileCount, duplicates, violations }
}
