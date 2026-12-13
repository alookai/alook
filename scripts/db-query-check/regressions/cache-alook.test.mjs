import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runInThisContext } from 'node:vm'
import {
  collectBackendTestFiles,
  collectCheckerFiles,
  discoverSelfTests,
  instrumentDatabase,
  instrumentKyselyBetterAuthQueries,
  resolveDependencyVersions,
  sourceFrames,
} from '../lib.mjs'
import { alookConfig } from '../config.mjs'

test('resolveDependencyVersions, collectBackendTestFiles, and recursive discovery match the live Alook repository', () => {
  const versions = resolveDependencyVersions(alookConfig.root, alookConfig.cache.dependencyManifests)
  for (const name of [
    '@better-auth/kysely-adapter',
    'better-auth',
    'better-sqlite3',
    'drizzle-orm',
    'kysely',
    'typescript',
    'vitest',
    '@alook/db-query-check:better-sqlite3',
    '@alook/db-query-check:drizzle-orm',
    '@alook/db-query-check:typescript',
    '@alook/db-query-check:vitest',
  ]) {
    assert.match(versions[name], /^\d+\.\d+\.\d+/, `expected semver for ${name}, got ${versions[name]}`)
  }

  const backendTests = collectBackendTestFiles(alookConfig.root, alookConfig.cache)
  assert.ok(backendTests.includes('src/shared/test/queries/community-attention.test.ts'))
  assert.ok(backendTests.includes('src/shared/test/queries/community-forum-counts.test.ts'))
  assert.ok(backendTests.every(file => !/\.dom\.test\.tsx?$/.test(file)))
  assert.ok(backendTests.every(file => !file.startsWith('src/web/src/test/e2e-ui/')))

  const checkerFiles = collectCheckerFiles(alookConfig.root, alookConfig.cache)
  assert.ok(checkerFiles.includes('src/db-query-check/package.json'))
  assert.ok(checkerFiles.includes('src/db-query-check/src/analyzer/analyze.mjs'))
  assert.ok(checkerFiles.includes('src/db-query-check/src/harness/cache.mjs'))
  assert.ok(checkerFiles.includes('scripts/db-query-check/config.mjs'))
  assert.ok(checkerFiles.includes('scripts/db-query-check/lib.mjs'))
  assert.ok(checkerFiles.includes('scripts/db-query-check/budgets/hot-path-budgets.ts'))

  const selfTests = discoverSelfTests(alookConfig.root, alookConfig.selfTestDirs)
  const normalizedSelfTests = selfTests.map(file => file.replaceAll('\\', '/'))
  assert.ok(selfTests.includes(resolve(alookConfig.root, 'src/db-query-check/test/analyze.test.mjs')))
  assert.ok(selfTests.includes(resolve(alookConfig.root, 'scripts/db-query-check/regressions/historical-plans.test.mjs')))
  assert.ok(normalizedSelfTests.some(file => file.endsWith('/src/db-query-check/test/analyze.test.mjs')))
  assert.ok(normalizedSelfTests.some(file => file.endsWith('/scripts/db-query-check/regressions/historical-plans.test.mjs')))
})

test('repository SQL through the Better Auth SQLite dialect keeps its own unknown origin', async t => {
  const root = alookConfig.root
  const webManifest = join(root, 'src/web/package.json')
  const web = createRequire(webManifest)
  const auth = createRequire(web.resolve('better-auth'))
  const adapter = createRequire(auth.resolve('@better-auth/kysely-adapter'))
  const { Kysely } = await import(pathToFileURL(adapter.resolve('kysely')))
  const { NodeSqliteDialect } = await import(pathToFileURL(auth.resolve('@better-auth/kysely-adapter/node-sqlite-dialect')))
  const { DatabaseSync } = web('node:sqlite')
  const native = new DatabaseSync(':memory:')
  native.exec("CREATE TABLE item(id TEXT PRIMARY KEY); INSERT INTO item VALUES ('actual')")
  const db = new Kysely({ dialect: new NodeSqliteDialect({ database: native }) })
  const calls = []
  const restoreCapture = instrumentDatabase(DatabaseSync.prototype, call => calls.push(call), {
    backendRoots: alookConfig.inventory.backendRoots,
  })
  const restoreAuth = await instrumentKyselyBetterAuthQueries(webManifest)
  t.after(async () => { restoreAuth(); restoreCapture(); await db.destroy() })
  const file = 'src/web/src/lib/kysely-probe.ts'
  const query = runInThisContext(
    '(async (db) => await db.selectFrom("item").select("id").where("id", "=", "actual").execute())',
    { filename: join(root, file) },
  )
  assert.deepEqual((await query(db)).map(row => row.id), ['actual'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].dependencySource, undefined)
  assert.deepEqual(calls[0].params, ['actual'])
  assert.equal(sourceFrames(root, calls[0].stack, alookConfig.inventory.backendRoots)[0]?.file, file)
})
