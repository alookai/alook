import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

const REAL_SQLITE_SPECIFIERS = new Set(['better-sqlite3', 'node:sqlite'])
const AUTH_SPECIFIER_RE = /^(?:better-auth(?:\/|$)|@better-auth\/|kysely(?:\/|$))/
const DRIZZLE_SPECIFIER_RE = /^drizzle-orm(?:\/|$)/
const DIRECT_SQLITE_MARKER_RE = /\b(?:better-sqlite3|node:sqlite|DatabaseSync|createMigratedDb|createCommunitySqliteDb|community-sqlite-db|migrated-db|createTestDb|openTestSqlite)\b/
const DIRECT_AUTH_MARKER_RE = /\b(?:better-auth|@better-auth\/|kysely)\b/
const MODULE_SPEC_RE = /(?:(?:import|export)\s+(?:[^'"]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g
const VI_MOCK_RE = /vi\.mock\s*\(\s*['"]([^'"]+)['"]/g
const VI_IMPORT_ACTUAL_RE = /vi\.importActual(?:<[^>]*>)?\s*\(\s*['"]([^'"]+)['"]/g

function isWebNodeTestFile(relPath) {
  return (
    /^src\/web\/src\/.+\.test\.tsx?$/.test(relPath)
    && !/\.dom\.test\.tsx?$/.test(relPath)
    && !relPath.startsWith('src/web/src/test/e2e/')
    && !relPath.startsWith('src/web/src/test/e2e-ui/')
    && !relPath.startsWith('src/web/src/test/architecture/')
    && !relPath.endsWith('.architecture.test.ts')
    && !/^src\/web\/src\/test\/e2e-[^/]+\.test\.ts$/.test(relPath)
  )
}

function walkWebNodeTests(root) {
  const start = resolve(root, 'src/web/src')
  if (!existsSync(start)) return []
  const collected = []
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      const relPath = relative(root, fullPath).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        if (/(?:^|\/)(?:node_modules|dist|\.git)(?:\/|$)/.test(relPath)) continue
        visit(fullPath)
      } else if (isWebNodeTestFile(relPath)) {
        collected.push(relPath)
      }
    }
  }
  visit(start)
  return collected.sort()
}

function resolveLocalModule(root, fromAbsFile, specifier) {
  let base
  if (specifier.startsWith('@/')) {
    base = resolve(root, 'src/web/src', specifier.slice(2))
  } else if (specifier.startsWith('@blog/')) {
    base = resolve(root, 'src/web/blog/src', specifier.slice(6))
  } else if (specifier.startsWith('.')) {
    base = resolve(dirname(fromAbsFile), specifier)
  } else {
    return null
  }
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

function parseFileMetadata(root, absFile, metadataCache) {
  if (metadataCache.has(absFile)) return metadataCache.get(absFile)
  const source = readFileSync(absFile, 'utf8')
  const specifiers = []
  for (const match of source.matchAll(MODULE_SPEC_RE)) {
    specifiers.push(match[1])
  }
  const importActualSpecs = new Set()
  for (const match of source.matchAll(VI_IMPORT_ACTUAL_RE)) {
    importActualSpecs.add(match[1])
    const resolved = resolveLocalModule(root, absFile, match[1])
    if (resolved) importActualSpecs.add(resolved)
  }
  const mockedSpecs = new Set()
  for (const match of source.matchAll(VI_MOCK_RE)) {
    const spec = match[1]
    const resolved = resolveLocalModule(root, absFile, spec)
    if (importActualSpecs.has(spec) || (resolved && importActualSpecs.has(resolved))) continue
    mockedSpecs.add(spec)
    if (resolved) mockedSpecs.add(resolved)
  }
  const meta = {
    relPath: relative(root, absFile).replaceAll('\\', '/'),
    specifiers,
    mockedSpecs,
    hasDirectSqlite: DIRECT_SQLITE_MARKER_RE.test(source),
    hasDirectAuth: DIRECT_AUTH_MARKER_RE.test(source),
  }
  metadataCache.set(absFile, meta)
  return meta
}

export function selectWebDbTestFiles(root, inventory = { sites: [], fixtureSites: [] }) {
  const webRoot = resolve(root, 'src/web')
  const fixtureFiles = new Set((inventory.fixtureSites ?? []).map(site => site.file))
  const compilationOnlyFiles = new Set(
    (inventory.sites ?? []).filter(site => site.compilationOnly).map(site => site.file),
  )
  const allWebTests = walkWebNodeTests(root)
  const metadataCache = new Map()
  const dbTestFiles = []
  const authTestFiles = []

  for (const relTest of allWebTests) {
    const absTest = resolve(root, relTest)
    const testMeta = parseFileMetadata(root, absTest, metadataCache)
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
      const meta = parseFileMetadata(root, current, metadataCache)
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
        const target = resolveLocalModule(root, current, spec)
        if (!target || mocked.has(target) || visited.has(target)) continue
        if (current === absTest && relative(root, target).replaceAll('\\', '/') === 'src/web/src/lib/auth.ts') {
          directAuthEntry = true
        }
        stack.push(target)
      }
    }

    if (needsDb || directAuthEntry) {
      const relToWeb = relative(webRoot, absTest).replaceAll('\\', '/')
      if (reachesAuth) authTestFiles.push(relToWeb)
      else dbTestFiles.push(relToWeb)
    }
  }

  return {
    totalWebTests: allWebTests.length,
    dbTestFiles: dbTestFiles.sort(),
    authTestFiles: authTestFiles.sort(),
    skippedCount: allWebTests.length - dbTestFiles.length - authTestFiles.length,
  }
}
