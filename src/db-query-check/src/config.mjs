import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { relative, resolve } from 'node:path'

export const DEFAULT_EXPECTED_SQLITE_VERSION = '3.53.2'
export const DEFAULT_SCHEMA_FILE_PATTERN = /\/(?:[^/]+-)?schema\.ts$/
export const DEFAULT_SKIPPED_DIR_PATTERN = /(?:^|\/)(?:node_modules|dist|\.git)(?:\/|$)/

export function walkMatchingFiles(root, relativeDirectory, filter = () => true) {
  const start = resolve(root, relativeDirectory)
  if (!existsSync(start)) return []
  const collected = []
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      const relPath = relative(root, fullPath).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        if (DEFAULT_SKIPPED_DIR_PATTERN.test(relPath)) continue
        visit(fullPath)
      } else if (filter(relPath, entry.name)) {
        collected.push(relPath)
      }
    }
  }
  visit(start)
  return collected.sort()
}

export function resolvePackageRequire(root, resolveFrom) {
  if (resolveFrom) {
    return createRequire(resolve(root, resolveFrom))
  }
  return createRequire(import.meta.url)
}

export function loadSqlite(options = {}) {
  const require = resolvePackageRequire(options.root ?? process.cwd(), options.resolveFrom)
  return require('better-sqlite3')
}

export function defineDbQueryCheckConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('defineDbQueryCheckConfig requires a configuration object')
  }
  if (!config.root || typeof config.root !== 'string') {
    throw new Error('db-query-check config requires a root directory path')
  }
  const root = resolve(config.root)
  const sqlite = {
    resolveFrom: config.sqlite?.resolveFrom ?? null,
    expectedVersion: config.sqlite?.expectedVersion ?? DEFAULT_EXPECTED_SQLITE_VERSION,
  }
  const inventory = {
    backendRoots: config.inventory?.backendRoots ?? [],
    fixtureRoots: config.inventory?.fixtureRoots ?? [],
    resolveTsProject: config.inventory?.resolveTsProject ?? (relPath => relPath.split('/').slice(0, 2).join('/')),
    workerTypePaths: config.inventory?.workerTypePaths ?? {},
    drizzleDbTypeFiles: config.inventory?.drizzleDbTypeFiles ?? [],
    drizzleSchemaDir: config.inventory?.drizzleSchemaDir ?? null,
    drizzleSchemaFilePattern: config.inventory?.drizzleSchemaFilePattern ?? DEFAULT_SCHEMA_FILE_PATTERN,
  }
  const analyzer = {
    tenantRootTables: config.analyzer?.tenantRootTables ?? ['user'],
    expectedSqliteVersion: config.analyzer?.expectedSqliteVersion ?? sqlite.expectedVersion,
    isLowCardinalityColumn: config.analyzer?.isLowCardinalityColumn,
    isOrderedStreamColumn: config.analyzer?.isOrderedStreamColumn,
    maxCorrelatedExistsStreamLimit: config.analyzer?.maxCorrelatedExistsStreamLimit ?? 200,
  }
  const cache = {
    checkerDirs: config.cache?.checkerDirs ?? [],
    extraCheckerFiles: config.cache?.extraCheckerFiles ?? [],
    schemaAndDbDirs: config.cache?.schemaAndDbDirs ?? [],
    extraSchemaFiles: config.cache?.extraSchemaFiles ?? [],
    extraFixtureDirs: config.cache?.extraFixtureDirs ?? [],
    extraFixtureFiles: config.cache?.extraFixtureFiles ?? [],
    backendTestGlobs: config.cache?.backendTestGlobs ?? [],
    dependencyManifests: config.cache?.dependencyManifests ?? [],
  }
  return {
    root,
    migrationsDir: config.migrationsDir ?? 'migrations',
    outputDir: config.outputDir ?? '.ci/db-query-check',
    vitestConfigPath: config.vitestConfigPath ?? 'vitest.config.mjs',
    selfTestDirs: config.selfTestDirs ?? [],
    sqlite,
    inventory,
    vitest: {
      projects: config.vitest?.projects ?? [],
      filteredProject: config.vitest?.filteredProject ?? null,
      integrationTests: config.vitest?.integrationTests ?? [],
      benchTests: config.vitest?.benchTests ?? [],
    },
    testSelection: config.testSelection ?? null,
    dependencyTracers: config.dependencyTracers ?? [],
    cache,
    ratchets: {
      correlatedExistsPath: config.ratchets?.correlatedExistsPath ?? null,
      correlatedExistsLabel: config.ratchets?.correlatedExistsLabel ?? 'correlated-exists-ratchet.json',
      loopAwaitDbPath: config.ratchets?.loopAwaitDbPath ?? null,
      loopAwaitDbLabel: config.ratchets?.loopAwaitDbLabel ?? 'loop-await-db-ratchet.json',
      loopAwaitDbRoots: config.ratchets?.loopAwaitDbRoots ?? [],
    },
    analyzer,
    hooks: {
      assertIncludedQueryFiles: config.hooks?.assertIncludedQueryFiles,
      resolveEnv: config.hooks?.resolveEnv,
    },
  }
}
