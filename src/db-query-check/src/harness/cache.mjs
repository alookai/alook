import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { walkMatchingFiles } from '../config.mjs'
import { productionFile } from './inventory.mjs'

export const CACHE_SCHEMA_VERSION = 'v1'

export function resolveSqliteCliVersion() {
  try {
    return execFileSync('sqlite3', ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim().split(/\s+/)[0] || null
  } catch {
    return null
  }
}

export function hashFiles(root, files) {
  const hash = createHash('sha256')
  for (const file of [...new Set(files)].sort()) {
    hash.update(file).update('\0').update(readFileSync(resolve(root, file)))
  }
  return hash.digest('hex')
}

function readPackageVersionFromEntry(entryPath, expectedName) {
  let current = dirname(entryPath)
  while (true) {
    const candidate = join(current, 'package.json')
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, 'utf8'))
      if (manifest.name === expectedName && typeof manifest.version === 'string') {
        return manifest.version
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(`Unable to locate package.json for ${expectedName} from ${entryPath}`)
    }
    current = parent
  }
}

function resolveVersionFrom(fromManifest, packageName) {
  const require = createRequire(fromManifest)
  try {
    const manifestPath = require.resolve(`${packageName}/package.json`)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (manifest.name === packageName && typeof manifest.version === 'string') return manifest.version
  } catch {
    // Fall through to entry resolution when package exports hide ./package.json.
  }
  return readPackageVersionFromEntry(require.resolve(packageName), packageName)
}

export function resolveDependencyVersions(root, dependencyManifests = []) {
  const versions = {}
  for (const spec of dependencyManifests) {
    const fromManifest = resolve(root, spec.from)
    const keyFor = packageName => (spec.keyPrefix ? `${spec.keyPrefix}:${packageName}` : packageName)
    if (Array.isArray(spec.packages)) {
      for (const packageName of spec.packages) {
        versions[keyFor(packageName)] = resolveVersionFrom(fromManifest, packageName)
      }
    }
    if (Array.isArray(spec.chain) && spec.chain.length > 0) {
      let currentRequire = createRequire(fromManifest)
      for (const packageName of spec.chain) {
        const entry = currentRequire.resolve(packageName)
        versions[keyFor(packageName)] = readPackageVersionFromEntry(entry, packageName)
        currentRequire = createRequire(entry)
      }
    }
  }
  return Object.fromEntries(Object.keys(versions).sort().map(key => [key, versions[key]]))
}

export function collectSchemaAndDbFiles(root, cacheConfig = {}) {
  const files = []
  for (const dir of cacheConfig.schemaAndDbDirs ?? []) {
    files.push(...walkMatchingFiles(root, dir, relPath => /\.[cm]?[jt]sx?$/.test(relPath) && productionFile(relPath)))
  }
  for (const file of cacheConfig.extraSchemaFiles ?? []) {
    if (existsSync(resolve(root, file))) files.push(file)
  }
  return [...new Set(files)].sort()
}

export function collectExtraFixtureFiles(root, cacheConfig = {}) {
  const files = []
  for (const dir of cacheConfig.extraFixtureDirs ?? []) {
    files.push(...walkMatchingFiles(root, dir, relPath => /\.[cm]?[jt]sx?$/.test(relPath) && !/\.d\.[cm]?[jt]s$/.test(relPath)))
  }
  for (const file of cacheConfig.extraFixtureFiles ?? []) {
    if (existsSync(resolve(root, file))) files.push(file)
  }
  return [...new Set(files)].sort()
}

export function collectBackendTestFiles(root, cacheConfig = {}) {
  const files = []
  for (const entry of cacheConfig.backendTestGlobs ?? []) {
    files.push(...walkMatchingFiles(root, entry.dir, entry.filter))
  }
  return [...new Set(files)].sort()
}

export function collectMigrationFiles(root, migrationsDir) {
  if (!migrationsDir) return []
  const directory = resolve(root, migrationsDir)
  if (!existsSync(directory)) return []
  const prefix = migrationsDir.replace(/\\/g, '/').replace(/\/$/, '')
  return readdirSync(directory)
    .filter(file => file.endsWith('.sql'))
    .sort()
    .map(file => `${prefix}/${file}`)
}

export function collectCheckerFiles(root, cacheConfig = {}) {
  const localFiles = []
  for (const dir of cacheConfig.checkerDirs ?? []) {
    localFiles.push(...walkMatchingFiles(root, dir, relPath => /\.(?:mjs|json|ts)$/.test(relPath)))
  }
  const extras = (cacheConfig.extraCheckerFiles ?? []).filter(file => existsSync(resolve(root, file)))
  return [...new Set([...localFiles, ...extras])].sort()
}

export function computeInputFingerprint({
  root,
  config,
  queryFiles,
  fixtureFiles,
  workspaceDependencies = [],
  sqliteVersion,
  sqliteCliVersion = null,
  dependencyVersions = resolveDependencyVersions(root, config?.cache?.dependencyManifests ?? []),
}) {
  const cacheConfig = config?.cache ?? {}
  const migrationsDir = config?.migrationsDir ?? 'migrations'
  const querySourceSha256 = hashFiles(root, queryFiles)
  const schemaAndDbSha256 = hashFiles(root, collectSchemaAndDbFiles(root, cacheConfig))
  const testConstructionSourceSha256 = hashFiles(root, [...fixtureFiles, ...collectExtraFixtureFiles(root, cacheConfig)])
  const backendTestsSha256 = hashFiles(root, collectBackendTestFiles(root, cacheConfig))
  const migrationsSha256 = hashFiles(root, collectMigrationFiles(root, migrationsDir))
  const checkerSha256 = hashFiles(root, collectCheckerFiles(root, cacheConfig))
  const sortedWorkspaceLinks = [...workspaceDependencies].sort((left, right) =>
    `${left.consumer}\0${left.dependency}\0${left.target}`.localeCompare(
      `${right.consumer}\0${right.dependency}\0${right.target}`,
    ),
  )
  const sortedDependencies = Object.fromEntries(
    Object.keys(dependencyVersions)
      .sort()
      .map(key => [key, dependencyVersions[key]]),
  )
  const dependencyVersionsSha256 = createHash('sha256')
    .update(JSON.stringify({ packages: sortedDependencies, workspaceDependencies: sortedWorkspaceLinks }))
    .digest('hex')

  const components = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    querySourceSha256,
    schemaAndDbSha256,
    testConstructionSourceSha256,
    backendTestsSha256,
    migrationsSha256,
    checkerSha256,
    sqliteVersion,
    sqliteCliVersion,
    dependencyVersionsSha256,
  }
  const inputHash = createHash('sha256').update(JSON.stringify(components)).digest('hex')
  return { ...components, inputHash }
}

export function isStrictPassingReport(report) {
  return Boolean(
    report
    && typeof report === 'object'
    && report.outcome === 'passed'
    && report.testExitCode === 0
    && Array.isArray(report.uncovered)
    && report.uncovered.length === 0
    && report.summary
    && typeof report.summary === 'object'
    && report.summary.uncoveredSites === 0
    && report.summary.unattributedStatements === 0
    && report.summary.sourcePlanFailures === 0
    && report.summary.hazards === 0
    && (report.summary.correlatedExistsRatchetViolations ?? 0) === 0,
  )
}

export function fingerprintMatchesReport(report, fingerprint) {
  const source = report?.source
  if (!source || typeof source !== 'object') return false
  return (
    source.schemaVersion === fingerprint.schemaVersion
    && source.inputHash === fingerprint.inputHash
    && source.querySourceSha256 === fingerprint.querySourceSha256
    && source.schemaAndDbSha256 === fingerprint.schemaAndDbSha256
    && source.testConstructionSourceSha256 === fingerprint.testConstructionSourceSha256
    && source.backendTestsSha256 === fingerprint.backendTestsSha256
    && source.migrationsSha256 === fingerprint.migrationsSha256
    && source.checkerSha256 === fingerprint.checkerSha256
    && source.sqliteVersion === fingerprint.sqliteVersion
    && (source.sqliteCliVersion ?? null) === (fingerprint.sqliteCliVersion ?? null)
    && source.dependencyVersionsSha256 === fingerprint.dependencyVersionsSha256
  )
}

export function readValidCacheHit(cacheDir, fingerprint) {
  if (!cacheDir) return null
  const jsonPath = join(cacheDir, 'report.json')
  const mdPath = join(cacheDir, 'report.md')
  if (!existsSync(jsonPath) || !existsSync(mdPath)) return null
  let report
  try {
    report = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch {
    return null
  }
  if (!isStrictPassingReport(report) || !fingerprintMatchesReport(report, fingerprint)) {
    return null
  }
  return { report, markdown: readFileSync(mdPath, 'utf8') }
}

export function writeCacheEntry(cacheDir, report, markdown) {
  if (!cacheDir || !isStrictPassingReport(report)) return false
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(cacheDir, 'report.md'), markdown)
  return true
}

export function materializeCachedOutput(hit, { head, command, workspaceDependencies, fingerprint }) {
  const cachedFromHead = hit.report.source?.head ?? null
  const report = {
    ...hit.report,
    source: { ...hit.report.source, head },
    command,
    workspaceDependencies,
    cache: {
      hit: true,
      inputHash: fingerprint.inputHash,
      cachedFromHead,
    },
  }
  const banner = `> Cache hit: skipped full Vitest execution (input hash \`${fingerprint.inputHash}\`, cached from \`${cachedFromHead ?? 'unknown'}\`; workspace dependencies, checker self-tests, source inventory, and excluded-path guard were verified live).\n\n`
  const markdown = hit.markdown.startsWith('> Cache hit:') ? hit.markdown : `${banner}${hit.markdown}`
  return { report, markdown }
}
