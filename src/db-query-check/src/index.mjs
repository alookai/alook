export {
  defineDbQueryCheckConfig,
  loadSqlite,
} from './config.mjs'

export {
  analyzeQuery,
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
  LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
  collectLoopAwaitDbFiles,
  evaluateLoopAwaitDbRatchet,
  loadLoopAwaitDbRatchet,
  scanLoopAwaitDbFiles,
  scanLoopAwaitDbSource,
} from './analyzer/loop-await-db.mjs'

export {
  explainQueryPlan,
  extractTableAliases,
  measureSqlCost,
  replacePositionalPlaceholders,
} from './scaling-probe.mjs'

export { inventoryQueries, inventoryQueriesAsync, sourceFrames } from './harness/inventory.mjs'
export { compileSourceDrizzle } from './harness/source-compile.mjs'
export { sourceHook, instrumentModule, registerQuerySource, querySource } from './harness/source-context.mjs'
export { createCapture, instrumentDatabase, prepareBatchStatement } from './harness/capture.mjs'
export { createKyselyBetterAuthTracer, instrumentKyselyBetterAuthQueries } from './harness/kysely-tracer.mjs'
export { selectFilteredDbTestFiles } from './harness/select-tests.mjs'
export { createVitestConfig } from './harness/vitest-config.mjs'
export { verifyWorkspacePackages } from './harness/workspace.mjs'
export {
  collectBackendTestFiles,
  collectCheckerFiles,
  computeInputFingerprint,
  computeInventorySourcesHash,
  fingerprintMatchesReport,
  isStrictPassingReport,
  materializeCachedOutput,
  readValidCacheHit,
  readVerifiedInventoryHandoff,
  resolveDependencyVersions,
  writeCacheEntry,
  writeInventoryHandoff,
} from './harness/cache.mjs'
export { buildReport, markdownReport } from './harness/report.mjs'
export { discoverSelfTests, runDbQueryCheck } from './harness/runner.mjs'
