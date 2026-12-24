import { fileURLToPath } from 'node:url'
import { createKyselyBetterAuthTracer, defineDbQueryCheckConfig } from './lib.mjs'
import { isDbQueryCheckPath } from '../ci/runners/changed-scopes.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))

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

export const alookConfig = defineDbQueryCheckConfig({
  root,
  migrationsDir: 'src/web/migrations',
  outputDir: '.ci/db-query-check',
  vitestConfigPath: 'scripts/db-query-check/vitest.config.mjs',
  selfTestDirs: [
    'src/db-query-check/test',
    'scripts/db-query-check/regressions',
  ],
  sqlite: {
    resolveFrom: 'src/shared/package.json',
    expectedVersion: '3.53.2',
  },
  inventory: {
    backendRoots: [
      'src/shared/src',
      'src/web/src',
      'src/web/auth',
      'src/api/src',
      'src/ws-do/src',
      'src/email-worker/src',
      'src/queue-worker/src',
    ],
    fixtureRoots: ['src/shared/test'],
    resolveTsProject: relPath => (relPath.startsWith('src/web/auth/') ? 'src/web/auth' : relPath.split('/').slice(0, 2).join('/')),
    workerTypePaths: {
      generated: 'src/web/cloudflare-env.d.ts',
      workersTypes: 'src/shared/node_modules/@cloudflare/workers-types/index.ts',
    },
    drizzleDbTypeFiles: ['src/shared/src/db/index.ts'],
    drizzleSchemaDir: 'src/shared/src/db',
  },
  vitest: {
    integrationTests: [
      'scripts/db-query-check/native-queries.test.ts',
      'scripts/db-query-check/budgets/hot-path-budgets.test.ts',
    ],
    benchTests: ['scripts/db-query-check/budgets/hot-path-budgets.test.ts'],
  },
  testSelection: {
    projectRoot: 'src/web',
    scanDir: 'src/web/src',
    aliases: {
      '@/': 'src/web/src',
      '@blog/': 'src/web/blog/src',
    },
    includeTestFile: isWebNodeTestFile,
    extraSqliteMarkers: ['createCommunitySqliteDb', 'community-sqlite-db'],
    authEntryFile: 'src/api/src/services/better-auth.ts',
  },
  dependencyTracers: [
    createKyselyBetterAuthTracer({ resolveFromManifest: 'src/api/package.json' }),
  ],
  cache: {
    checkerDirs: [
      'src/db-query-check/src',
      'scripts/db-query-check',
    ],
    extraCheckerFiles: [
      'src/db-query-check/package.json',
      'scripts/ci/runners/changed-scopes.mjs',
      'scripts/ci/runners/scope-manifest-validation.mjs',
      'scripts/workspace-packages.mjs',
      'scripts/ci/vitest-isolate-cleanup.mjs',
      'vitest.shared.mts',
      'src/shared/vitest.config.mts',
      'src/web/vitest.shared.mts',
      'src/web/vitest.config.mts',
      'src/web/auth/vitest.config.mts',
      'src/api/vitest.config.mts',
      'src/ws-do/vitest.config.mts',
      'src/email-worker/vitest.config.mts',
      'src/queue-worker/vitest.config.mts',
    ],
    schemaAndDbDirs: ['src/shared/src/db'],
    extraSchemaFiles: ['src/api/src/services/better-auth.ts'],
    extraFixtureDirs: ['src/shared/test/helpers'],
    extraFixtureFiles: ['src/web/src/test/community-sqlite-db.ts'],
    backendTestGlobs: [
      { dir: 'src/shared/test', filter: rel => rel.endsWith('.test.ts') },
      { dir: 'src/shared/src', filter: rel => rel.endsWith('.test.ts') },
      { dir: 'src/web/src', filter: isWebNodeTestFile },
      { dir: 'src/web/auth', filter: rel => rel.endsWith('.test.ts') && !rel.startsWith('src/web/auth/test-runtime/') },
      { dir: 'src/api/src', filter: rel => rel.endsWith('.test.ts') },
      { dir: 'src/ws-do/src', filter: rel => rel.endsWith('.test.ts') && !rel.startsWith('src/ws-do/src/test-integration/') },
      { dir: 'src/email-worker/src', filter: rel => rel.endsWith('.test.ts') },
      { dir: 'src/queue-worker/src', filter: rel => rel.endsWith('.test.ts') },
    ],
    dependencyManifests: [
      { from: 'package.json', packages: ['typescript', 'vitest'] },
      { from: 'src/shared/package.json', packages: ['better-sqlite3', 'drizzle-orm'] },
      { from: 'src/db-query-check/package.json', keyPrefix: '@alook/db-query-check', packages: ['better-sqlite3', 'drizzle-orm', 'typescript', 'vitest'] },
      { from: 'src/web/package.json', chain: ['better-auth', '@better-auth/kysely-adapter', 'kysely'] },
      { from: 'src/api/package.json', keyPrefix: '@alook/api', chain: ['better-auth', '@better-auth/kysely-adapter', 'kysely'] },
    ],
  },
  ratchets: {
    correlatedExistsPath: 'scripts/db-query-check/correlated-exists-ratchet.json',
    correlatedExistsLabel: 'correlated-exists-ratchet.json',
    loopAwaitDbPath: 'scripts/db-query-check/loop-await-db-ratchet.json',
    loopAwaitDbLabel: 'loop-await-db-ratchet.json',
    loopAwaitDbRoots: [
      'src/shared/src/db/queries',
      'src/shared/src/community',
      'src/api/src',
      'src/ws-do/src',
      'src/queue-worker/src',
      'src/email-worker/src',
    ],
  },
  analyzer: {
    tenantRootTables: ['user'],
    expectedSqliteVersion: '3.53.2',
  },
  hooks: {
    assertIncludedQueryFiles(queryFiles) {
      const excluded = queryFiles.filter(file => !isDbQueryCheckPath(file))
      if (excluded.length) {
        throw new Error(`Production SQL in directories excluded from automatic DB checks: ${excluded.join(', ')}`)
      }
    },
    resolveEnv(env) {
      return {
        cacheDir: env.ALOOK_DB_QUERY_CACHE_DIR?.trim() || env.DB_QUERY_CHECK_CACHE_DIR?.trim() || '',
        forceFull: env.ALOOK_DB_QUERY_FORCE_FULL === '1' || env.DB_QUERY_CHECK_FORCE_FULL === '1',
        disableFilter: env.ALOOK_DB_QUERY_DISABLE_FILTER === '1' || env.DB_QUERY_CHECK_DISABLE_FILTER === '1',
        workers: env.ALOOK_DB_QUERY_WORKERS?.trim() || env.DB_QUERY_CHECK_WORKERS?.trim() || '',
      }
    },
  },
})
