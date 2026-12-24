import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
  evaluateLoopAwaitDbRatchet,
  scanLoopAwaitDbFiles,
  scanLoopAwaitDbSource,
} from '../src/analyzer/loop-await-db.mjs'
import { computeInputFingerprint } from '../src/harness/cache.mjs'

test('scanLoopAwaitDbSource flags loop/iterator DB calls, exempts chunk() & batch builders, and names route scopes', () => {
  const bad = scanLoopAwaitDbSource(
    `
    export async function badSync(db, env, items) {
      for (const x of items) {
        await queries.foo.bar(db, x)
      }
      while (items.length > 0) {
        await withD1Retry(() => db.select().from(t))
      }
      for (let i = 0; i < items.length; i++) {
        await env.DB.prepare('SELECT 1').run()
      }
      do {
        await primaryDb.update(t).set({ a: 1 })
      } while (false)
      for (const x of items) {
        await runBatch(db, [db.select().from(t)])
      }
      await Promise.all(items.map(async (x) => await queries.foo.bar(db, x)))
      await Promise.all(items.map((x) => queries.foo.bar(db, x)))
      await Promise.all(items.map(async (x) => queries.foo.bar(db, x)))
      await Promise.all(items.map((x) => db.select().from(t)))
      items.forEach(async (x) => { await db.delete(t) })
      await Promise.all(items.flatMap(async (x) => [await runAtomicBatch(db, [db.insert(t)])]))
    }
    export const routes = app.post('/items/:id', async (c) => {
      for (const x of items) {
        await queries.foo.bar(db, x)
      }
    })
    `,
    'pkg/bad.ts',
  )
  assert.equal(bad.length, 12)
  assert.deepEqual(bad.slice(0, 11).map(item => item.site), Array(11).fill('pkg/bad.ts#badSync'))
  assert.equal(bad[11].site, 'pkg/bad.ts#POST /items/:id')

  const good = scanLoopAwaitDbSource(
    `
    export async function goodSync(db, items) {
      const statements = []
      for (const x of items) {
        statements.push(db.insert(t).values(x))
      }
      await db.batch(statements)
      await runBatch(db, items.map((x) => db.insert(t).values(x)))
      await runAtomicBatch(db, items.map((x) => db.update(t).set({ a: x })))
      for (const part of chunk(items, 50)) {
        await db.select().from(t)
      }
      await Promise.all(chunk(items, 50).map((part) => db.select().from(t)))
      await queries.foo.listBatch(db, items)
      const handlers = []
      for (const x of items) {
        handlers.push(async () => { await queries.foo.bar(db, x) })
      }
      return handlers
    }
    `,
    'pkg/good.ts',
  )
  assert.deepEqual(good, [])
})

test('evaluateLoopAwaitDbRatchet enforces monotonic downward-only caps and rejects new or stale sites', () => {
  const findings = scanLoopAwaitDbSource(
    `
    export async function worker(db, items) {
      for (const x of items) {
        await queries.foo.bar(db, x)
      }
    }
    `,
    'pkg/worker.ts',
  )
  const exactRatchet = {
    schemaVersion: LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
    maxHitsBySite: { 'pkg/worker.ts#worker': 1 },
  }
  assert.deepEqual(evaluateLoopAwaitDbRatchet(findings, exactRatchet, { enforceTightening: true }).violations, [])

  const newSiteViolations = evaluateLoopAwaitDbRatchet(findings, {
    schemaVersion: LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
    maxHitsBySite: {},
  }).violations
  assert.equal(newSiteViolations.length, 1)
  assert.match(newSiteViolations[0], /Unratcheted loop-await-db N\+1 risk/)

  const staleAndOverCapped = evaluateLoopAwaitDbRatchet(
    findings,
    {
      schemaVersion: LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
      maxHitsBySite: {
        'pkg/retired.ts#gone': 1,
        'pkg/worker.ts#worker': 2,
      },
    },
    { enforceTightening: true },
  ).violations
  assert.equal(staleAndOverCapped.length, 2)
  assert.ok(staleAndOverCapped.some(v => /Stale loop-await-db ratchet entry/.test(v)))
  assert.ok(staleAndOverCapped.some(v => /Over-capped loop-await-db ratchet entry/.test(v)))
})

test('editing a non-DB backend file preserves querySourceSha256 while loop-await-db still flags new regressions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-await-db-cache-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'pkg'), { recursive: true })
  writeFileSync(join(dir, 'pkg/db-query.ts'), 'export const q = (db) => db.select().from(t)\n')
  writeFileSync(join(dir, 'pkg/service.ts'), 'export async function svc(db, items) { return items }\n')

  const config = {
    migrationsDir: 'migrations',
    cache: {},
    ratchets: { loopAwaitDbRoots: ['pkg'] },
  }
  const fpBefore = computeInputFingerprint({
    root: dir,
    config,
    queryFiles: ['pkg/db-query.ts'],
    fixtureFiles: [],
    sqliteVersion: '3.53.2',
  })

  writeFileSync(
    join(dir, 'pkg/service.ts'),
    'export async function svc(db, items) { for (const x of items) { await queries.a.b(db, x) } }\n',
  )
  const fpAfter = computeInputFingerprint({
    root: dir,
    config,
    queryFiles: ['pkg/db-query.ts'],
    fixtureFiles: [],
    sqliteVersion: '3.53.2',
  })

  assert.equal(fpAfter.querySourceSha256, fpBefore.querySourceSha256)
  assert.equal(fpAfter.inputHash, fpBefore.inputHash)

  const { findings } = scanLoopAwaitDbFiles(dir, ['pkg'])
  const evalRes = evaluateLoopAwaitDbRatchet(findings, {
    schemaVersion: LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
    maxHitsBySite: {},
  })
  assert.equal(evalRes.violations.length, 1)
  assert.match(evalRes.violations[0], /pkg\/service\.ts#svc/)
})
