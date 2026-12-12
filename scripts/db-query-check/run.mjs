import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync, execFileSync } from 'node:child_process'
import { isDbQueryCheckPath } from '../ci/runners/changed-scopes.mjs'
import { inventoryQueries } from './inventory.mjs'
import { Sqlite, migratedDatabase } from './analyze.mjs'
import { loadCorrelatedExistsRatchet } from './correlated-exists.mjs'
import {
  computeInputFingerprint,
  isStrictPassingReport,
  materializeCachedOutput,
  readValidCacheHit,
  writeCacheEntry,
} from './cache.mjs'
import { buildReport, markdownReport } from './report.mjs'
import { verifyWorkspaceDependencies } from './workspace.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const correlatedExistsRatchetPath = fileURLToPath(new URL('./correlated-exists-ratchet.json', import.meta.url))
const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Usage: pnpm check:db-queries [--require-complete] [--print-input-hash] [--bench] [Vitest filters/options]\nRuns checker self-tests, backend native SQL capture, migrated SQLite plan checks, hot-path deterministic budgets, and source coverage inventory. Reports: .ci/db-query-check/report.{json,md}. --require-complete also fails on unobserved source sites or unattributed SQL. --print-input-hash prints the exact cache key after verifying workspace dependencies, inventory, and excluded-path guard. --bench runs the 50k-row hot-path benchmark suite and writes .ci/db-query-check/bench.json.')
  process.exit(0)
}
const printInputHash = args.includes('--print-input-hash')
const requireComplete = args.includes('--require-complete')
const runBench = args.includes('--bench')
const filters = args.filter(value => value !== '--require-complete' && value !== '--print-input-hash' && value !== '--bench')

function readSqliteVersion() {
  const probe = new Sqlite(':memory:')
  try {
    return probe.prepare('SELECT sqlite_version() AS version').get().version
  } finally {
    probe.close()
  }
}

function readSqliteCliVersion() {
  try {
    return execFileSync('sqlite3', ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim().split(/\s+/)[0] || null
  } catch {
    return null
  }
}

if (printInputHash) {
  const workspaceDependencies = verifyWorkspaceDependencies(root)
  const inventory = inventoryQueries(root, undefined, { includeFixtures: true })
  const queryFiles = [...new Set(inventory.sites.map(site => site.file))].sort()
  const excludedQueryFiles = queryFiles.filter(file => !isDbQueryCheckPath(file))
  if (excludedQueryFiles.length) throw new Error(`Production SQL in directories excluded from automatic DB checks: ${excludedQueryFiles.join(', ')}`)
  const fixtureFiles = [...new Set(inventory.fixtureSites.map(site => site.file))].sort()
  const fingerprint = computeInputFingerprint({
    root,
    queryFiles,
    fixtureFiles,
    workspaceDependencies,
    sqliteVersion: readSqliteVersion(),
    sqliteCliVersion: readSqliteCliVersion(),
  })
  console.log(fingerprint.inputHash)
  process.exit(0)
}

if (runBench) {
  const workspaceDependencies = verifyWorkspaceDependencies(root)
  const inventory = inventoryQueries(root, undefined, { includeFixtures: true })
  const output = resolve(root, '.ci/db-query-check')
  const capture = mkdtempSync(join(tmpdir(), 'alook-db-query-bench-'))
  mkdirSync(output, { recursive: true })
  const benchOut = join(output, 'bench.json')
  rmSync(benchOut, { force: true })
  let benchDb
  try {
    writeFileSync(join(capture, 'inventory.data'), JSON.stringify(inventory))
    const child = spawnSync(
      process.execPath,
      [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'scripts/db-query-check/vitest.config.mjs', 'scripts/db-query-check/hot-path-budgets.test.ts', ...filters],
      {
        cwd: root,
        env: {
          ...process.env,
          ALOOK_DB_QUERY_CAPTURE_DIR: capture,
          ALOOK_DB_QUERY_ROOT: root,
          ALOOK_DB_QUERY_INVENTORY: join(capture, 'inventory.data'),
          ALOOK_DB_QUERY_BENCH: '1',
          ALOOK_DB_QUERY_BENCH_OUT: benchOut,
        },
        stdio: 'inherit',
      },
    )
    benchDb = migratedDatabase(root)
    const correlatedExistsRatchet = loadCorrelatedExistsRatchet(correlatedExistsRatchetPath)
    const report = buildReport(benchDb, inventory, capture, child.status ?? 1, {
      correlatedExistsRatchet,
      enforceRatchetTightening: false,
    })
    report.workspaceDependencies = workspaceDependencies
    console.log(JSON.stringify({
      mode: 'bench',
      outcome: report.outcome,
      hazards: report.summary.hazards,
      correlatedExistsRatchetViolations: report.summary.correlatedExistsRatchetViolations,
      unattributedStatements: report.summary.unattributedStatements,
      benchReport: benchOut,
    }))
    process.exitCode = (child.status ?? 1) !== 0 || report.summary.hazards > 0 || report.summary.correlatedExistsRatchetViolations > 0 || report.summary.unattributedStatements > 0 ? 1 : 0
  } finally {
    benchDb?.close()
    rmSync(capture, { recursive: true, force: true })
  }
  process.exit(process.exitCode ?? 0)
}

const isCi = Boolean(process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false')
const output = resolve(root, '.ci/db-query-check')
const capture = mkdtempSync(join(tmpdir(), 'alook-db-query-check-'))
mkdirSync(output, { recursive: true })
for (const file of ['report.json', 'report.md', 'failure.json']) rmSync(join(output, file), { force: true })
let db
try {
  const workspaceDependencies = verifyWorkspaceDependencies(root)
  const selfTests = readdirSync(new URL('./', import.meta.url)).filter(file => file.endsWith('.test.mjs')).map(file => fileURLToPath(new URL(file, import.meta.url)))
  const selfTestArgs = ['--test', '--test-concurrency=1', ...(isCi ? ['--test-reporter=dot'] : []), ...selfTests]
  const checks = spawnSync(process.execPath, selfTestArgs, { cwd: root, stdio: 'inherit' })
  if (checks.error || checks.status !== 0) throw new Error('DB query checker self-tests failed', { cause: checks.error })
  const inventory = inventoryQueries(root, undefined, { includeFixtures: true })
  const queryFiles = [...new Set(inventory.sites.map(site => site.file))].sort()
  const excludedQueryFiles = queryFiles.filter(file => !isDbQueryCheckPath(file))
  if (excludedQueryFiles.length) throw new Error(`Production SQL in directories excluded from automatic DB checks: ${excludedQueryFiles.join(', ')}`)
  const fixtureFiles = [...new Set(inventory.fixtureSites.map(site => site.file))].sort()
  const fingerprint = computeInputFingerprint({
    root,
    queryFiles,
    fixtureFiles,
    workspaceDependencies,
    sqliteVersion: readSqliteVersion(),
    sqliteCliVersion: readSqliteCliVersion(),
  })
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const cacheDir = process.env.ALOOK_DB_QUERY_CACHE_DIR?.trim() ? resolve(root, process.env.ALOOK_DB_QUERY_CACHE_DIR.trim()) : ''
  const forceFull = process.env.ALOOK_DB_QUERY_FORCE_FULL === '1'
  console.log(`DB source inventory: ${inventory.sites.length} sites across ${inventory.filesScanned} source files (input hash ${fingerprint.inputHash.slice(0, 12)})`)

  const cacheHit = !forceFull && filters.length === 0 ? readValidCacheHit(cacheDir, fingerprint) : null
  if (cacheHit) {
    const materialized = materializeCachedOutput(cacheHit, {
      head,
      command: [process.execPath, ...process.argv.slice(1)],
      workspaceDependencies,
      fingerprint,
    })
    writeFileSync(join(output, 'report.json'), JSON.stringify(materialized.report, null, 2) + '\n')
    writeFileSync(join(output, 'report.md'), materialized.markdown)
    console.log(JSON.stringify({ outcome: materialized.report.outcome, cacheHit: true, inputHash: fingerprint.inputHash, ...materialized.report.summary, report: join(output, 'report.md') }))
    process.exitCode = 0
  } else {
    writeFileSync(join(capture, 'inventory.data'), JSON.stringify(inventory))
    const hasSilentFlag = filters.some(value => value === '--silent' || value.startsWith('--silent='))
    const hasReporterFlag = filters.some(value => value === '--reporter' || value.startsWith('--reporter='))
    const ciVitestFlags = isCi ? [
      ...(hasSilentFlag ? [] : ['--silent=passed-only']),
      ...(hasReporterFlag ? [] : ['--reporter=minimal']),
    ] : []
    const filterWeb = filters.length === 0 && process.env.ALOOK_DB_QUERY_DISABLE_FILTER !== '1' ? '1' : '0'
    const child = spawnSync(process.execPath, [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'scripts/db-query-check/vitest.config.mjs', ...ciVitestFlags, ...filters], { cwd: root, env: { ...process.env, ALOOK_DB_QUERY_CAPTURE_DIR: capture, ALOOK_DB_QUERY_ROOT: root, ALOOK_DB_QUERY_INVENTORY: join(capture, 'inventory.data'), ALOOK_DB_QUERY_FILTER_WEB: filterWeb }, stdio: 'inherit' })
    db = migratedDatabase(root)
    const correlatedExistsRatchet = loadCorrelatedExistsRatchet(correlatedExistsRatchetPath)
    const report = buildReport(db, inventory, capture, child.status ?? 1, {
      correlatedExistsRatchet,
      enforceRatchetTightening: requireComplete || filters.length === 0,
    })
    report.source = { head, ...fingerprint }
    report.cache = { hit: false, inputHash: fingerprint.inputHash, forcedFull: forceFull }
    report.command = [process.execPath, ...process.argv.slice(1)]
    report.workspaceDependencies = workspaceDependencies
    const markdown = markdownReport(report)
    writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(output, 'report.md'), markdown)
    if (cacheDir && filters.length === 0 && isStrictPassingReport(report)) {
      writeCacheEntry(cacheDir, report, markdown)
    }
    console.log(JSON.stringify({ outcome: report.outcome, cacheHit: false, inputHash: fingerprint.inputHash, ...report.summary, report: join(output, 'report.md') }))
    process.exitCode = report.outcome === 'failed' || requireComplete && (report.uncovered.length || report.summary.unattributedStatements || report.summary.sourcePlanFailures) ? 1 : 0
  }
} catch (error) {
  writeFileSync(join(output, 'failure.json'), JSON.stringify({ error: String(error.stack ?? error) }, null, 2))
  console.error(error)
  process.exitCode = 1
} finally {
  db?.close()
  rmSync(capture, { recursive: true, force: true })
}
