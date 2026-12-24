import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadSqlite, walkMatchingFiles } from '../config.mjs'
import { openMigratedDatabase } from '../analyzer/analyze.mjs'
import { loadCorrelatedExistsRatchet } from '../analyzer/correlated-exists.mjs'
import { evaluateLoopAwaitDbRatchet, loadLoopAwaitDbRatchet, scanLoopAwaitDbFiles } from '../analyzer/loop-await-db.mjs'
import {
  computeInputFingerprint,
  computeInventorySourcesHash,
  isStrictPassingReport,
  materializeCachedOutput,
  readValidCacheHit,
  readVerifiedInventoryHandoff,
  resolveDependencyVersions,
  resolveSqliteCliVersion,
  writeCacheEntry,
  writeInventoryHandoff,
} from './cache.mjs'
import { inventoryQueriesAsync } from './inventory.mjs'
import { buildReport, markdownReport } from './report.mjs'
import { verifyWorkspacePackages } from './workspace.mjs'

export function discoverSelfTests(root, dirs = []) {
  const files = []
  for (const dir of dirs) {
    files.push(...walkMatchingFiles(root, dir, relPath => relPath.endsWith('.test.mjs')).map(relPath => resolve(root, relPath)))
  }
  return [...new Set(files)].sort()
}

function readSqliteVersion(SqliteCtor) {
  const probe = new SqliteCtor(':memory:')
  try {
    return probe.prepare('SELECT sqlite_version() AS version').get().version
  } finally {
    probe.close()
  }
}

function buildChildEnv(config, { capture, inventoryFile, filterEnabled, bench, benchOut, workers }) {
  const kyselyTracer = (config.dependencyTracers ?? []).find(tracer => tracer.kind === 'kysely-better-auth')
  return {
    ...process.env,
    DB_QUERY_CHECK_CAPTURE_DIR: capture,
    DB_QUERY_CHECK_ROOT: config.root,
    DB_QUERY_CHECK_INVENTORY: inventoryFile,
    DB_QUERY_CHECK_BACKEND_ROOTS: JSON.stringify(config.inventory.backendRoots),
    ...(config.sqlite.resolveFrom ? { DB_QUERY_CHECK_SQLITE_RESOLVE_FROM: config.sqlite.resolveFrom } : {}),
    ...(kyselyTracer ? { DB_QUERY_CHECK_AUTH_MANIFEST: kyselyTracer.resolveFromManifest } : {}),
    ...(filterEnabled !== undefined ? { DB_QUERY_CHECK_FILTER: filterEnabled ? '1' : '0' } : {}),
    ...(workers ? { DB_QUERY_CHECK_WORKERS: String(workers) } : {}),
    ...(bench ? { DB_QUERY_CHECK_BENCH: '1', DB_QUERY_CHECK_BENCH_OUT: benchOut } : {}),
  }
}

async function loadOrScanInventory(config, { handoffFile, dependencyVersions, writeHandoff = false }) {
  const sourcesHash = handoffFile
    ? computeInventorySourcesHash(config, { includeFixtures: true, dependencyVersions })
    : null
  if (handoffFile && !writeHandoff) {
    const cached = readVerifiedInventoryHandoff(handoffFile, sourcesHash)
    if (cached) return cached
  }
  const inventory = await inventoryQueriesAsync(config, undefined, { includeFixtures: true })
  if (handoffFile && writeHandoff) {
    writeInventoryHandoff(handoffFile, { sourcesHash, inventory })
  }
  return inventory
}

export async function runDbQueryCheck(config, cliArgs = process.argv.slice(2)) {
  const { root } = config
  if (cliArgs.includes('--help')) {
    console.log(
      `Usage: pnpm check:db-queries [--require-complete] [--print-input-hash] [--bench] [Vitest filters/options]\n` +
      `Runs checker self-tests, backend native SQL capture, migrated SQLite plan checks, hot-path deterministic budgets, and source coverage inventory. ` +
      `Reports: ${config.outputDir}/report.{json,md}. ` +
      `--require-complete also fails on unobserved source sites or unattributed SQL. ` +
      `--print-input-hash prints the exact cache key after verifying workspace dependencies, inventory, and excluded-path guard. ` +
      `--bench runs the hot-path benchmark suite and writes ${config.outputDir}/bench.json.`,
    )
    return 0
  }

  const printInputHash = cliArgs.includes('--print-input-hash')
  const requireComplete = cliArgs.includes('--require-complete')
  const runBench = cliArgs.includes('--bench')
  const filters = cliArgs.filter(value => value !== '--require-complete' && value !== '--print-input-hash' && value !== '--bench')
  const SqliteCtor = loadSqlite({ root, resolveFrom: config.sqlite.resolveFrom })
  const migrationsPath = resolve(root, config.migrationsDir)
  const ratchetPath = config.ratchets.correlatedExistsPath ? resolve(root, config.ratchets.correlatedExistsPath) : null
  const loopAwaitDbRatchetPath = config.ratchets.loopAwaitDbPath ? resolve(root, config.ratchets.loopAwaitDbPath) : null
  const runLoopAwaitDbCheck = enforceTightening => {
    const roots = config.ratchets.loopAwaitDbRoots ?? []
    if (!roots.length && !loopAwaitDbRatchetPath) return undefined
    const { findings } = scanLoopAwaitDbFiles(root, roots)
    const ratchet = loopAwaitDbRatchetPath ? loadLoopAwaitDbRatchet(loopAwaitDbRatchetPath) : null
    return evaluateLoopAwaitDbRatchet(findings, ratchet, {
      enforceTightening,
      ratchetLabel: config.ratchets.loopAwaitDbLabel,
    })
  }
  const env = {
    cacheDir: process.env.DB_QUERY_CHECK_CACHE_DIR?.trim() || '',
    inventoryFile: process.env.DB_QUERY_CHECK_INVENTORY_FILE?.trim() || '',
    forceFull: process.env.DB_QUERY_CHECK_FORCE_FULL === '1',
    disableFilter: process.env.DB_QUERY_CHECK_DISABLE_FILTER === '1',
    workers: process.env.DB_QUERY_CHECK_WORKERS?.trim() || '',
    ...(config.hooks?.resolveEnv ? config.hooks.resolveEnv(process.env) : {}),
  }
  const handoffFile = env.inventoryFile ? resolve(root, env.inventoryFile) : ''

  if (printInputHash) {
    const workspaceDependencies = verifyWorkspacePackages(root)
    const dependencyVersions = resolveDependencyVersions(root, config.cache?.dependencyManifests ?? [])
    const inventory = await loadOrScanInventory(config, { handoffFile, dependencyVersions, writeHandoff: Boolean(handoffFile) })
    const queryFiles = [...new Set(inventory.sites.map(site => site.file))].sort()
    config.hooks?.assertIncludedQueryFiles?.(queryFiles)
    const fixtureFiles = [...new Set(inventory.fixtureSites.map(site => site.file))].sort()
    const fingerprint = computeInputFingerprint({
      root,
      config,
      queryFiles,
      fixtureFiles,
      workspaceDependencies,
      sqliteVersion: readSqliteVersion(SqliteCtor),
      sqliteCliVersion: resolveSqliteCliVersion(),
      dependencyVersions,
    })
    console.log(fingerprint.inputHash)
    return 0
  }

  if (runBench) {
    const workspaceDependencies = verifyWorkspacePackages(root)
    const dependencyVersions = resolveDependencyVersions(root, config.cache?.dependencyManifests ?? [])
    const inventory = await loadOrScanInventory(config, { handoffFile, dependencyVersions })
    const output = resolve(root, config.outputDir)
    const capture = mkdtempSync(join(tmpdir(), 'db-query-check-bench-'))
    mkdirSync(output, { recursive: true })
    const benchOut = join(output, 'bench.json')
    rmSync(benchOut, { force: true })
    let benchDb
    try {
      const inventoryFile = join(capture, 'inventory.data')
      writeFileSync(inventoryFile, JSON.stringify(inventory))
      const child = spawnSync(
        process.execPath,
        [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config.vitestConfigPath, ...config.vitest.benchTests, ...filters],
        {
          cwd: root,
          env: buildChildEnv(config, { capture, inventoryFile, bench: true, benchOut, workers: env.workers }),
          stdio: 'inherit',
        },
      )
      benchDb = openMigratedDatabase(migrationsPath, { Sqlite: SqliteCtor })
      const correlatedExistsRatchet = ratchetPath ? loadCorrelatedExistsRatchet(ratchetPath) : null
      const report = buildReport(benchDb, inventory, capture, child.status ?? 1, {
        analyzerOptions: config.analyzer,
        correlatedExistsRatchet,
        loopAwaitDb: runLoopAwaitDbCheck(false),
        enforceRatchetTightening: false,
        ratchetLabel: config.ratchets.correlatedExistsLabel,
      })
      report.workspaceDependencies = workspaceDependencies
      console.log(JSON.stringify({
        mode: 'bench',
        outcome: report.outcome,
        hazards: report.summary.hazards,
        correlatedExistsRatchetViolations: report.summary.correlatedExistsRatchetViolations,
        loopAwaitDbViolations: report.summary.loopAwaitDbViolations,
        unattributedStatements: report.summary.unattributedStatements,
        benchReport: benchOut,
      }))
      return (child.status ?? 1) !== 0 || report.summary.hazards > 0 || report.summary.correlatedExistsRatchetViolations > 0 || report.summary.loopAwaitDbViolations > 0 || report.summary.unattributedStatements > 0 ? 1 : 0
    } finally {
      benchDb?.close()
      rmSync(capture, { recursive: true, force: true })
    }
  }

  const isCi = Boolean(process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false')
  const output = resolve(root, config.outputDir)
  const capture = mkdtempSync(join(tmpdir(), 'db-query-check-'))
  mkdirSync(output, { recursive: true })
  for (const file of ['report.json', 'report.md', 'failure.json']) rmSync(join(output, file), { force: true })
  let db
  try {
    const workspaceDependencies = verifyWorkspacePackages(root)
    const selfTests = discoverSelfTests(root, config.selfTestDirs)
    if (selfTests.length > 0) {
      const selfTestArgs = ['--test', ...(isCi ? ['--test-reporter=dot'] : []), ...selfTests]
      const checks = spawnSync(process.execPath, selfTestArgs, { cwd: root, stdio: 'inherit' })
      if (checks.error || checks.status !== 0) throw new Error('DB query checker self-tests failed', { cause: checks.error })
    }
    const dependencyVersions = resolveDependencyVersions(root, config.cache?.dependencyManifests ?? [])
    const inventory = await loadOrScanInventory(config, { handoffFile, dependencyVersions })
    const queryFiles = [...new Set(inventory.sites.map(site => site.file))].sort()
    config.hooks?.assertIncludedQueryFiles?.(queryFiles)
    const fixtureFiles = [...new Set(inventory.fixtureSites.map(site => site.file))].sort()
    const fingerprint = computeInputFingerprint({
      root,
      config,
      queryFiles,
      fixtureFiles,
      workspaceDependencies,
      sqliteVersion: readSqliteVersion(SqliteCtor),
      sqliteCliVersion: resolveSqliteCliVersion(),
      dependencyVersions,
    })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    const cacheDir = env.cacheDir ? resolve(root, env.cacheDir) : ''
    const forceFull = Boolean(env.forceFull)
    console.log(`DB source inventory: ${inventory.sites.length} sites across ${inventory.filesScanned} source files (input hash ${fingerprint.inputHash.slice(0, 12)})`)

    const cacheHit = !forceFull && filters.length === 0 ? readValidCacheHit(cacheDir, fingerprint) : null
    if (cacheHit) {
      const loopAwaitDb = runLoopAwaitDbCheck(true)
      const materialized = materializeCachedOutput(cacheHit, {
        head,
        command: [process.execPath, ...process.argv.slice(1)],
        workspaceDependencies,
        fingerprint,
      })
      if (loopAwaitDb) {
        materialized.report.loopAwaitDbRatchet = loopAwaitDb
        materialized.report.summary.loopAwaitDbRatchetedSites = Object.keys(loopAwaitDb.ratchetedSites ?? {}).length
        materialized.report.summary.loopAwaitDbViolations = loopAwaitDb.violations.length
        if (loopAwaitDb.violations.length > 0) {
          materialized.report.outcome = 'failed'
          materialized.markdown = markdownReport(materialized.report)
        }
      }
      writeFileSync(join(output, 'report.json'), JSON.stringify(materialized.report, null, 2) + '\n')
      writeFileSync(join(output, 'report.md'), materialized.markdown)
      console.log(JSON.stringify({ outcome: materialized.report.outcome, cacheHit: true, inputHash: fingerprint.inputHash, ...materialized.report.summary, report: join(output, 'report.md') }))
      return materialized.report.outcome === 'failed' ? 1 : 0
    }

    const inventoryFile = join(capture, 'inventory.data')
    writeFileSync(inventoryFile, JSON.stringify(inventory))
    const hasSilentFlag = filters.some(value => value === '--silent' || value.startsWith('--silent='))
    const hasReporterFlag = filters.some(value => value === '--reporter' || value.startsWith('--reporter='))
    const ciVitestFlags = isCi ? [
      ...(hasSilentFlag ? [] : ['--silent=passed-only']),
      ...(hasReporterFlag ? [] : ['--reporter=minimal']),
    ] : []
    const filterEnabled = filters.length === 0 && !env.disableFilter
    const child = spawnSync(
      process.execPath,
      [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config.vitestConfigPath, ...ciVitestFlags, ...filters],
      {
        cwd: root,
        env: buildChildEnv(config, { capture, inventoryFile, filterEnabled, workers: env.workers }),
        stdio: 'inherit',
      },
    )
    db = openMigratedDatabase(migrationsPath, { Sqlite: SqliteCtor })
    const correlatedExistsRatchet = ratchetPath ? loadCorrelatedExistsRatchet(ratchetPath) : null
    const report = buildReport(db, inventory, capture, child.status ?? 1, {
      analyzerOptions: config.analyzer,
      correlatedExistsRatchet,
      loopAwaitDb: runLoopAwaitDbCheck(requireComplete || filters.length === 0),
      enforceRatchetTightening: requireComplete || filters.length === 0,
      ratchetLabel: config.ratchets.correlatedExistsLabel,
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
    return report.outcome === 'failed' || (requireComplete && (report.uncovered.length || report.summary.unattributedStatements || report.summary.sourcePlanFailures)) ? 1 : 0
  } catch (error) {
    writeFileSync(join(output, 'failure.json'), JSON.stringify({ error: String(error.stack ?? error) }, null, 2))
    console.error(error)
    return 1
  } finally {
    db?.close()
    rmSync(capture, { recursive: true, force: true })
  }
}
