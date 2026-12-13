import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { walkMatchingFiles } from '../config.mjs'

const REAL_SQLITE_SPECIFIERS = new Set(['better-sqlite3', 'node:sqlite'])
const AUTH_SPECIFIER_RE = /^(?:better-auth(?:\/|$)|@better-auth\/|kysely(?:\/|$))/
const DRIZZLE_SPECIFIER_RE = /^drizzle-orm(?:\/|$)/
const DEFAULT_SQLITE_MARKERS = ['better-sqlite3', 'node:sqlite', 'DatabaseSync', 'createMigratedDb', 'migrated-db', 'createTestDb', 'openTestSqlite']
const DEFAULT_AUTH_MARKERS = ['better-auth', '@better-auth/', 'kysely']
const MODULE_SPEC_RE = /(?:(?:import|export)\s+(?:[^'"]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g
const VI_MOCK_RE = /vi\.mock\s*\(\s*['"]([^'"]+)['"]/g
const VI_IMPORT_ACTUAL_RE = /vi\.importActual(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildMarkerRegex(markers) {
  const escaped = markers.map(escapeRegExp)
  return new RegExp(`(?:^|[^a-zA-Z0-9_])(?:${escaped.join('|')})(?=$|[^a-zA-Z0-9_])`)
}

function resolveLocalModule(root, fromAbsFile, specifier, aliases) {
  let base = null
  for (const [prefix, targetDir] of Object.entries(aliases)) {
    if (specifier.startsWith(prefix)) {
      base = resolve(root, targetDir, specifier.slice(prefix.length))
      break
    }
  }
  if (!base && specifier.startsWith('.')) {
    base = resolve(dirname(fromAbsFile), specifier)
  }
  if (!base) return null
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.tsx'),
    resolve(base, 'index.mts'),
    resolve(base, 'index.js'),
    resolve(base, 'index.mjs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function parseFileMetadata(root, absFile, aliases, sqliteMarkerRe, authMarkerRe, metadataCache) {
  if (metadataCache.has(absFile)) return metadataCache.get(absFile)
  const source = readFileSync(absFile, 'utf8')
  const specifiers = []
  for (const match of source.matchAll(MODULE_SPEC_RE)) {
    specifiers.push(match[1])
  }
  const importActualSpecs = new Set()
  for (const match of source.matchAll(VI_IMPORT_ACTUAL_RE)) {
    importActualSpecs.add(match[1])
    const resolved = resolveLocalModule(root, absFile, match[1], aliases)
    if (resolved) importActualSpecs.add(resolved)
  }
  const mockedSpecs = new Set()
  for (const match of source.matchAll(VI_MOCK_RE)) {
    const spec = match[1]
    const resolved = resolveLocalModule(root, absFile, spec, aliases)
    if (importActualSpecs.has(spec) || (resolved && importActualSpecs.has(resolved))) continue
    mockedSpecs.add(spec)
    if (resolved) mockedSpecs.add(resolved)
  }
  const meta = {
    relPath: relative(root, absFile).replaceAll('\\', '/'),
    specifiers,
    mockedSpecs,
    hasDirectSqlite: sqliteMarkerRe.test(source),
    hasDirectAuth: authMarkerRe.test(source),
  }
  metadataCache.set(absFile, meta)
  return meta
}

export function selectFilteredDbTestFiles(root, selection, inventory = { sites: [], fixtureSites: [] }) {
  const projectRoot = resolve(root, selection.projectRoot)
  const aliases = selection.aliases ?? {}
  const authEntryFile = selection.authEntryFile ?? null
  const sqliteMarkerRe = buildMarkerRegex([...DEFAULT_SQLITE_MARKERS, ...(selection.extraSqliteMarkers ?? [])])
  const authMarkerRe = buildMarkerRegex([...DEFAULT_AUTH_MARKERS, ...(selection.authMarkers ?? [])])
  const fixtureFiles = new Set((inventory.fixtureSites ?? []).map(site => site.file))
  const compilationOnlyFiles = new Set(
    (inventory.sites ?? []).filter(site => site.compilationOnly).map(site => site.file),
  )
  const allTests = walkMatchingFiles(root, selection.scanDir, selection.includeTestFile)
  const metadataCache = new Map()
  const dbTestFiles = []
  const authTestFiles = []

  for (const relTest of allTests) {
    const absTest = resolve(root, relTest)
    const testMeta = parseFileMetadata(root, absTest, aliases, sqliteMarkerRe, authMarkerRe, metadataCache)
    const mocked = testMeta.mockedSpecs
    const visited = new Set()
    const stack = [absTest]
    let needsDb = fixtureFiles.has(relTest) || testMeta.hasDirectSqlite
    let reachesAuth = testMeta.hasDirectAuth
    let directAuthEntry = testMeta.hasDirectAuth

    while (stack.length > 0) {
      const current = stack.pop()
      if (visited.has(current)) continue
      visited.add(current)
      const meta = parseFileMetadata(root, current, aliases, sqliteMarkerRe, authMarkerRe, metadataCache)
      if (fixtureFiles.has(meta.relPath) || compilationOnlyFiles.has(meta.relPath) || meta.hasDirectSqlite) {
        needsDb = true
      }
      if (meta.hasDirectAuth) {
        reachesAuth = true
      }
      for (const spec of meta.specifiers) {
        if (mocked.has(spec)) continue
        if (REAL_SQLITE_SPECIFIERS.has(spec)) {
          needsDb = true
          continue
        }
        if (AUTH_SPECIFIER_RE.test(spec)) {
          reachesAuth = true
          if (current === absTest) directAuthEntry = true
          continue
        }
        if (current === absTest && DRIZZLE_SPECIFIER_RE.test(spec)) {
          needsDb = true
          continue
        }
        const target = resolveLocalModule(root, current, spec, aliases)
        if (!target || mocked.has(target) || visited.has(target)) continue
        if (authEntryFile && current === absTest && relative(root, target).replaceAll('\\', '/') === authEntryFile) {
          directAuthEntry = true
        }
        stack.push(target)
      }
    }

    if (needsDb || directAuthEntry) {
      const relToProject = relative(projectRoot, absTest).replaceAll('\\', '/')
      if (reachesAuth) authTestFiles.push(relToProject)
      else dbTestFiles.push(relToProject)
    }
  }

  return {
    totalTests: allTests.length,
    dbTestFiles: dbTestFiles.sort(),
    authTestFiles: authTestFiles.sort(),
    skippedCount: allTests.length - dbTestFiles.length - authTestFiles.length,
  }
}
