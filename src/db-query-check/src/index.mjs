export {
  DEFAULT_EXPECTED_SQLITE_VERSION,
  defineDbQueryCheckConfig,
  loadSqlite,
  walkMatchingFiles,
} from './config.mjs'

export {
  analyzeQuery,
  bindShape,
  foreignKeyQueries,
  normalizedSql,
  openMigratedDatabase,
} from './analyzer/analyze.mjs'

export {
  CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
  evaluateCorrelatedExistsRatchet,
  loadCorrelatedExistsRatchet,
} from './analyzer/correlated-exists.mjs'

export {
  explainQueryPlan,
  extractTableAliases,
  measureSqlCost,
  replacePositionalPlaceholders,
} from './scaling-probe.mjs'

export { inventoryQueries, productionFile, sourceFrames } from './harness/inventory.mjs'
export { compileSourceDrizzle } from './harness/source-compile.mjs'
export { sourceHook, instrumentModule, registerQuerySource, querySource } from './harness/source-context.mjs'
export { batchSourceHook, createCapture, instrumentDatabase, prepareBatchStatement } from './harness/capture.mjs'
export { createKyselyBetterAuthTracer, instrumentKyselyBetterAuthQueries } from './harness/kysely-tracer.mjs'
export { selectFilteredDbTestFiles } from './harness/select-tests.mjs'
export { createVitestConfig } from './harness/vitest-config.mjs'
export { verifyWorkspacePackages } from './harness/workspace.mjs'
export {
  CACHE_SCHEMA_VERSION,
  collectBackendTestFiles,
  collectCheckerFiles,
  computeInputFingerprint,
  fingerprintMatchesReport,
  isStrictPassingReport,
  materializeCachedOutput,
  readValidCacheHit,
  resolveDependencyVersions,
  resolveSqliteCliVersion,
  writeCacheEntry,
} from './harness/cache.mjs'
export { buildReport, markdownReport } from './harness/report.mjs'
export { discoverSelfTests, runDbQueryCheck } from './harness/runner.mjs'
