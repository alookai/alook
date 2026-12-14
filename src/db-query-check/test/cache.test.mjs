import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  collectCheckerFiles,
  computeInputFingerprint,
  computeInventorySourcesHash,
  defineDbQueryCheckConfig,
  discoverSelfTests,
  fingerprintMatchesReport,
  isStrictPassingReport,
  materializeCachedOutput,
  readValidCacheHit,
  readVerifiedInventoryHandoff,
  writeCacheEntry,
  writeInventoryHandoff,
} from '../src/index.mjs'

function writeFixtureFile(root, relPath, content) {
  const target = join(root, relPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function makeTempProject() {
  const root = mkdtempSync(join(tmpdir(), 'db-query-cache-test-'))
  writeFixtureFile(root, 'packages/core/src/db/schema.ts', 'export const users = { id: "id" }\n')
  writeFixtureFile(root, 'packages/core/src/db/queries/user.ts', 'export const findUser = () => "SELECT 1"\n')
  writeFixtureFile(root, 'packages/app/src/lib/auth.ts', 'export const authConfig = { adapter: "kysely" }\n')
  writeFixtureFile(root, 'packages/core/test/helpers/migrated-db.ts', 'export const migrate = () => {}\n')
  writeFixtureFile(root, 'packages/core/test/queries/user.test.ts', 'export const fixture = 1\n')
  writeFixtureFile(root, 'packages/app/migrations/0001_init.sql', 'CREATE TABLE user (id TEXT PRIMARY KEY);\n')
  writeFixtureFile(root, 'tools/db-check/run.mjs', '// runner\n')
  writeFixtureFile(root, 'tools/db-check/nested/analyzer.mjs', '// nested\n')
  writeFixtureFile(root, 'tools/db-check/tests/unit.test.mjs', '// self test\n')
  writeFixtureFile(root, 'tools/ci/scopes.mjs', '// scopes\n')
  const config = defineDbQueryCheckConfig({
    root,
    migrationsDir: 'packages/app/migrations',
    selfTestDirs: ['tools/db-check/tests'],
    cache: {
      checkerDirs: ['tools/db-check'],
      extraCheckerFiles: ['tools/ci/scopes.mjs'],
      schemaAndDbDirs: ['packages/core/src/db'],
      extraSchemaFiles: ['packages/app/src/lib/auth.ts'],
      extraFixtureDirs: ['packages/core/test/helpers'],
      backendTestGlobs: [
        { dir: 'packages/core/test', filter: rel => rel.endsWith('.test.ts') },
        { dir: 'packages/app/src', filter: rel => /\.test\.tsx?$/.test(rel) && !/\.dom\.test\.tsx?$/.test(rel) },
      ],
    },
  })
  return { root, config }
}

const baseDeps = {
  'better-sqlite3': '12.0.0',
  'drizzle-orm': '0.45.0',
  typescript: '5.9.0',
  vitest: '5.1.0',
}

function makePassingReport(fingerprint, overrides = {}) {
  return {
    outcome: 'passed',
    testExitCode: 0,
    captureFiles: 4,
    summary: {
      querySites: 10,
      automaticCoveredSites: 10,
      automaticCoveragePercent: 100,
      observedSites: 10,
      sourcePlannedSites: 0,
      uncoveredSites: 0,
      boundStatements: 10,
      unattributedStatements: 0,
      testInjectedStatements: 0,
      sourcePlanFailures: 0,
      foreignKeys: 0,
      hazards: 0,
    },
    uncovered: [],
    observations: [],
    source: { head: 'abc1234', ...fingerprint },
    ...overrides,
  }
}

test('computeInputFingerprint is deterministic, recursive on checkerDirs, and sensitive to every input class', () => {
  const { root, config } = makeTempProject()
  try {
    const checkerFiles = collectCheckerFiles(root, config.cache)
    assert.ok(checkerFiles.includes('tools/db-check/nested/analyzer.mjs'))
    assert.ok(checkerFiles.includes('tools/ci/scopes.mjs'))
    assert.equal(discoverSelfTests(root, config.selfTestDirs).length, 1)

    const baseArgs = {
      root,
      config,
      queryFiles: ['packages/core/src/db/queries/user.ts'],
      fixtureFiles: ['packages/core/test/queries/user.test.ts'],
      workspaceDependencies: [{ consumer: 'packages/app', dependency: '@fixture/core', target: 'packages/core' }],
      sqliteVersion: '3.50.0',
      dependencyVersions: baseDeps,
    }
    const initial = computeInputFingerprint(baseArgs)
    const repeat = computeInputFingerprint(baseArgs)
    assert.deepEqual(repeat, initial)
    assert.match(initial.inputHash, /^[0-9a-f]{64}$/)

    writeFixtureFile(root, 'packages/app/src/components/button.tsx', 'export const Button = () => null\n')
    writeFixtureFile(root, 'packages/app/src/components/button.dom.test.tsx', 'export const domTest = true\n')
    assert.equal(computeInputFingerprint(baseArgs).inputHash, initial.inputHash)

    assert.notEqual(computeInputFingerprint({ ...baseArgs, sqliteVersion: '3.51.0' }).inputHash, initial.inputHash)
    assert.notEqual(computeInputFingerprint({ ...baseArgs, sqliteCliVersion: '3.45.1' }).inputHash, initial.inputHash)
    assert.notEqual(
      computeInputFingerprint({ ...baseArgs, dependencyVersions: { ...baseDeps, 'drizzle-orm': '0.45.1' } }).inputHash,
      initial.inputHash,
    )

    const mutations = [
      ['packages/core/src/db/schema.ts', 'export const users = { id: "id", email: "email" }\n', 'schemaAndDbSha256'],
      ['packages/app/src/lib/auth.ts', 'export const authConfig = { adapter: "kysely", strict: true }\n', 'schemaAndDbSha256'],
      ['packages/core/src/db/queries/user.ts', 'export const findUser = () => "SELECT 2"\n', 'querySourceSha256'],
      ['packages/core/test/helpers/migrated-db.ts', 'export const migrate = () => true\n', 'testConstructionSourceSha256'],
      ['packages/core/test/queries/user.test.ts', 'export const fixture = 2\n', 'testConstructionSourceSha256'],
      ['packages/app/migrations/0001_init.sql', 'CREATE TABLE user (id TEXT PRIMARY KEY, email TEXT);\n', 'migrationsSha256'],
      ['tools/db-check/nested/analyzer.mjs', '// nested v2\n', 'checkerSha256'],
    ]
    let previous = initial
    for (const [relPath, content, field] of mutations) {
      writeFixtureFile(root, relPath, content)
      const next = computeInputFingerprint(baseArgs)
      assert.notEqual(next[field], previous[field], `${relPath} must change ${field}`)
      assert.notEqual(next.inputHash, previous.inputHash, `${relPath} must change inputHash`)
      previous = next
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readValidCacheHit accepts only strictly passing matching reports and writeCacheEntry refuses failures', () => {
  const { root, config } = makeTempProject()
  const cacheDir = join(root, '.cache')
  try {
    const fingerprint = computeInputFingerprint({
      root,
      config,
      queryFiles: ['packages/core/src/db/queries/user.ts'],
      fixtureFiles: ['packages/core/test/queries/user.test.ts'],
      workspaceDependencies: [],
      sqliteVersion: '3.50.0',
      dependencyVersions: baseDeps,
    })

    const passing = makePassingReport(fingerprint)
    assert.equal(isStrictPassingReport(passing), true)
    assert.equal(fingerprintMatchesReport(passing, fingerprint), true)

    const badVariants = [
      makePassingReport(fingerprint, { outcome: 'failed' }),
      makePassingReport(fingerprint, { testExitCode: 1 }),
      makePassingReport(fingerprint, { uncovered: [{ key: 'u1' }], summary: { ...passing.summary, uncoveredSites: 1 } }),
      makePassingReport(fingerprint, { summary: { ...passing.summary, unattributedStatements: 1 } }),
      makePassingReport(fingerprint, { summary: { ...passing.summary, sourcePlanFailures: 1 } }),
      makePassingReport(fingerprint, { summary: { ...passing.summary, hazards: 1 } }),
      makePassingReport(fingerprint, { summary: { ...passing.summary, correlatedExistsRatchetViolations: 1 } }),
    ]
    for (const bad of badVariants) {
      assert.equal(isStrictPassingReport(bad), false)
      assert.equal(writeCacheEntry(cacheDir, bad, '# bad\n'), false)
    }

    assert.equal(writeCacheEntry(cacheDir, passing, '# Backend DB query scan check\n'), true)
    const hit = readValidCacheHit(cacheDir, fingerprint)
    assert.ok(hit)
    const materialized = materializeCachedOutput(hit, {
      head: 'def5678',
      command: ['node', 'tools/db-check/run.mjs', '--require-complete'],
      workspaceDependencies: [],
      fingerprint,
    })
    assert.equal(materialized.report.source.head, 'def5678')
    assert.deepEqual(materialized.report.cache, {
      hit: true,
      inputHash: fingerprint.inputHash,
      cachedFromHead: 'abc1234',
    })
    assert.match(materialized.markdown, /^> Cache hit: skipped full Vitest execution/)

    assert.equal(readValidCacheHit(cacheDir, { ...fingerprint, sqliteVersion: '3.51.0' }), null)
    assert.equal(readValidCacheHit(cacheDir, { ...fingerprint, inputHash: '0'.repeat(64) }), null)

    rmSync(join(cacheDir, 'report.md'))
    assert.equal(readValidCacheHit(cacheDir, fingerprint), null)
    writeFileSync(join(cacheDir, 'report.md'), '# ok\n')
    writeFileSync(join(cacheDir, 'report.json'), '{not-json')
    assert.equal(readValidCacheHit(cacheDir, fingerprint), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('modifying or deleting a non-raw-SQL backend coverage test or ratchet invalidates the cache', () => {
  const { root, config } = makeTempProject()
  const cacheDir = join(root, '.cache')
  const nonRawSqlTest = 'packages/core/test/queries/attention.test.ts'
  const ratchetRelPath = 'tools/db-check/correlated-exists-ratchet.json'
  writeFixtureFile(root, nonRawSqlTest, 'import { createMigratedDb } from "../helpers/migrated-db"; export const ok = 1\n')
  writeFixtureFile(
    root,
    ratchetRelPath,
    JSON.stringify({ schemaVersion: 1, policy: 'monotonic_correlated_exists_in_scan_ratchet', maxSubqueriesBySite: { 'a:site': 1 } }, null, 2) + '\n',
  )
  try {
    const baseArgs = {
      root,
      config,
      queryFiles: ['packages/core/src/db/queries/user.ts'],
      fixtureFiles: ['packages/core/test/queries/user.test.ts'],
      workspaceDependencies: [],
      sqliteVersion: '3.50.0',
      dependencyVersions: baseDeps,
    }
    const before = computeInputFingerprint(baseArgs)
    const report = makePassingReport(before)
    assert.equal(writeCacheEntry(cacheDir, report, '# pass\n'), true)
    assert.ok(readValidCacheHit(cacheDir, before))

    writeFixtureFile(root, nonRawSqlTest, 'export const ok = 2\n')
    const edited = computeInputFingerprint(baseArgs)
    assert.notEqual(edited.backendTestsSha256, before.backendTestsSha256)
    assert.equal(readValidCacheHit(cacheDir, edited), null)

    rmSync(join(root, nonRawSqlTest))
    const deleted = computeInputFingerprint(baseArgs)
    assert.notEqual(deleted.backendTestsSha256, edited.backendTestsSha256)

    writeFixtureFile(
      root,
      ratchetRelPath,
      JSON.stringify({ schemaVersion: 1, policy: 'monotonic_correlated_exists_in_scan_ratchet', maxSubqueriesBySite: { 'a:site': 2 } }, null, 2) + '\n',
    )
    const mutatedRatchet = computeInputFingerprint(baseArgs)
    assert.notEqual(mutatedRatchet.checkerSha256, deleted.checkerSha256)
    assert.equal(fingerprintMatchesReport(report, mutatedRatchet), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('inventory handoff reuses verified inventory and fails closed on source edits or tampering', () => {
  const { root, config } = makeTempProject()
  const handoffConfig = defineDbQueryCheckConfig({
    ...config,
    inventory: {
      backendRoots: ['packages/core/src', 'packages/app/src'],
      fixtureRoots: ['packages/core/test'],
      resolveTsProject: relPath => relPath.split('/').slice(0, 2).join('/'),
    },
  })
  const handoffPath = join(root, '.cache', 'inventory-handoff.json')
  try {
    const sourcesHash = computeInventorySourcesHash(handoffConfig, { dependencyVersions: baseDeps })
    const inventory = {
      filesScanned: 3,
      sites: [{ key: 's1', file: 'packages/core/src/db/queries/user.ts', line: 1 }],
      fixtureSites: [],
      sourceStatements: [],
      sourceDrizzlePlans: [],
    }
    assert.equal(writeInventoryHandoff(handoffPath, { sourcesHash, inventory }), true)
    assert.deepEqual(readVerifiedInventoryHandoff(handoffPath, sourcesHash), inventory)

    writeFixtureFile(root, 'packages/core/src/db/queries/user.ts', 'export const findUser = () => "SELECT 2"\n')
    const afterEditHash = computeInventorySourcesHash(handoffConfig, { dependencyVersions: baseDeps })
    assert.notEqual(afterEditHash, sourcesHash)
    assert.equal(readVerifiedInventoryHandoff(handoffPath, afterEditHash), null)

    writeFixtureFile(root, 'packages/core/worker-configuration.d.ts', 'interface Env { DB: unknown }\n')
    const afterDtsHash = computeInventorySourcesHash(handoffConfig, { dependencyVersions: baseDeps })
    assert.notEqual(afterDtsHash, afterEditHash)

    writeFixtureFile(root, 'tsconfig.base.json', '{"compilerOptions":{"strict":true}}\n')
    writeFixtureFile(root, 'packages/core/tsconfig.json', '{"extends":"../../tsconfig.base.json"}\n')
    const afterTsconfigHash = computeInventorySourcesHash(handoffConfig, { dependencyVersions: baseDeps })
    assert.notEqual(afterTsconfigHash, afterDtsHash)
    writeFixtureFile(root, 'tsconfig.base.json', '{"compilerOptions":{"strict":false}}\n')
    assert.notEqual(computeInventorySourcesHash(handoffConfig, { dependencyVersions: baseDeps }), afterTsconfigHash)

    const validRaw = JSON.parse(readFileSync(handoffPath, 'utf8'))
    validRaw.inventory.sites = []
    writeFileSync(handoffPath, JSON.stringify(validRaw))
    assert.equal(readVerifiedInventoryHandoff(handoffPath, sourcesHash), null)

    writeFileSync(handoffPath, '{corrupt-json')
    assert.equal(readVerifiedInventoryHandoff(handoffPath, sourcesHash), null)
    writeFileSync(handoffPath, JSON.stringify({ schemaVersion: 99, sourcesHash, inventory }))
    assert.equal(readVerifiedInventoryHandoff(handoffPath, sourcesHash), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
