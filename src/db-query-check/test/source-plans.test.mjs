import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildReport,
  defineDbQueryCheckConfig,
  inventoryQueries,
  loadSqlite,
} from '../src/index.mjs'

const Sqlite = loadSqlite()
const pkgNodeModules = fileURLToPath(new URL('../node_modules', import.meta.url))

function writeFile(root, relPath, content) {
  const target = join(root, relPath)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function makeSyntheticWorkspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'db-source-plan-ws-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  symlinkSync(pkgNodeModules, join(root, 'node_modules'), 'junction')
  writeFile(root, 'types/@cloudflare/workers-types/index.d.ts', `
    export interface D1PreparedStatement { bind(...values: unknown[]): D1PreparedStatement; all(): unknown; }
    export interface D1Database { prepare(sql: string): D1PreparedStatement; }
    export interface D1DatabaseSession { prepare(sql: string): D1PreparedStatement; }
    export interface R2Bucket { get(key: string): unknown; }
    declare global {
      interface D1PreparedStatement { bind(...values: unknown[]): D1PreparedStatement; all(): unknown; }
      interface D1Database { prepare(sql: string): D1PreparedStatement; }
      interface D1DatabaseSession { prepare(sql: string): D1PreparedStatement; }
    }
  `)
  const tsconfig = JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: false,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts', '../../types/**/*.d.ts'],
  })
  writeFile(root, 'packages/worker/tsconfig.json', tsconfig)
  writeFile(root, 'packages/core/tsconfig.json', tsconfig)
  writeFile(root, 'packages/core/src/db/schema.ts', `
    import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
    export const user = sqliteTable('user', { id: text('id').primaryKey(), name: text('name') })
  `)
  writeFile(root, 'packages/core/src/db/index.ts', `
    import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'
    export type Database = BaseSQLiteDatabase<'async', unknown>
  `)
  const config = defineDbQueryCheckConfig({
    root,
    inventory: {
      backendRoots: ['packages/core/src', 'packages/worker/src'],
      fixtureRoots: ['packages/core/test'],
      resolveTsProject: relPath => relPath.split('/').slice(0, 2).join('/'),
      workerTypePaths: {
        workersTypes: 'types/@cloudflare/workers-types/index.d.ts',
      },
      drizzleDbTypeFiles: ['packages/core/src/db/index.ts'],
      drizzleSchemaDir: 'packages/core/src/db',
    },
  })
  return { root, config }
}

test('new fixed D1 reads enter source plans and production-only edits alter their findings', t => {
  const { config } = makeSyntheticWorkspace(t)
  const file = 'packages/worker/src/source-plan-probe.ts'
  const fixture = "const QUERY = 'SELECT id FROM item WHERE id = ?'; export function read(db: D1Database) { return db.prepare(QUERY).bind('fixture-id') }"
  const omitted = "export function deferred(db: D1Database, id: string) { return db.prepare('SELECT id FROM item WHERE id = ?').bind(id) }"
  const directory = mkdtempSync(join(tmpdir(), 'db-source-plan-test-'))
  const db = new Sqlite(':memory:')
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  db.exec('CREATE TABLE item(id TEXT PRIMARY KEY, other TEXT)')
  const analyze = source => buildReport(db, inventoryQueries(config, { [file]: source }), directory, 0)

  assert.equal(analyze(omitted).sourcePlans.length, 0)
  const before = analyze(fixture + '\n' + omitted)
  assert.equal(before.sourcePlans.length, 1)
  assert.equal(before.sourcePlans[0].scans.length, 0)
  assert.equal(before.summary.sourcePlannedSites, 1)
  assert.equal(before.summary.observedSites, 0)
  assert.equal(before.uncovered.length, 1)

  const unsafe = fixture.replace(' WHERE id = ?', '').replace(".bind('fixture-id')", '')
  const after = analyze(unsafe + '\n' + omitted)
  assert.deepEqual(after.sourcePlans[0].sites, before.sourcePlans[0].sites)
  assert.deepEqual(after.sourcePlans[0].scans.map(scan => scan.table), ['item'])
  assert.equal(after.summary.hazards, 1)
  assert.equal(JSON.stringify(before).includes('fixture-id'), false)

  writeFileSync(join(directory, 'native.json'), JSON.stringify({ records: [{
    siteKey: before.sourcePlans[0].sites[0],
    frames: [before.sourcePlans[0].source],
    sql: 'SELECT id FROM item WHERE id = ?',
    params: ['fixture-id'],
  }] }))
  const combined = analyze(fixture + '\n' + omitted)
  assert.equal(combined.summary.observedSites, 1)
  assert.equal(combined.summary.sourcePlannedSites, 1)
  assert.equal(combined.summary.automaticCoveredSites, 1)
  assert.equal(combined.summary.automaticCoveragePercent, 50)
})

test('unsupported Drizzle calls stay visible without evaluating arbitrary functions', t => {
  const { config } = makeSyntheticWorkspace(t)
  const file = 'packages/core/src/db/queries/source-plan-probe.ts'
  const source = `
    import { eq } from 'drizzle-orm'
    import { user } from '../schema'
    import type { Database } from '../index'
    function sideEffect() { throw new Error('would run arbitrary code') }
    export async function eligible(db: Database, id: string) { return await db.select({ id: user.id }).from(user).where(eq(user.id, id)) }
    export async function direct(db: Database, id: string) {
      if (id) return db.select({ id: user.id }).from(user).where(eq(user.id, id))
    }
    export async function nested(db: Database, id: string) {
      return function syncHelper() {
        return db.select({ id: user.id }).from(user).where(eq(user.id, id))
      }
    }
    export async function* generator(db: Database, id: string) {
      return db.select({ id: user.id }).from(user).where(eq(user.id, id))
    }
    export async function unsupported(db: Database) { return await db.select({ id: user.id }).from(user).where(eq(user.id, sideEffect())) }
    export function composable(db: Database, id: string) { return db.select({ id: user.id }).from(user).where(eq(user.id, id)) }
    export async function mutableProjection(db: Database, id: string) {
      const projection = { value: user.id };
      projection.value = user.name;
      return db.select(projection).from(user).where(eq(user.id, id));
    }
  `
  const inventory = inventoryQueries(config, { [file]: source })
  assert.equal(inventory.sites.length, 7)
  assert.deepEqual(inventory.sourceDrizzlePlans.map(plan => plan.siteKey), [
    `${file}:eligible:select:1`,
    `${file}:direct:select:1`,
  ])
})
