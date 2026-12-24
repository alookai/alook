import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
  evaluateLoopAwaitDbRatchet,
  scanLoopAwaitDbSource,
} from '../src/analyzer/loop-await-db.mjs'

test('scanLoopAwaitDbSource flags awaited DB calls inside loops and allows batched/non-loop DB calls', () => {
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
      await Promise.all(items.map(async (x) => await queries.foo.bar(db, x)))
      items.forEach(async (x) => { await db.delete(t) })
      await Promise.all(items.flatMap(async (x) => [await withD1Retry(() => db.select().from(t))]))
    }
    `,
    'pkg/bad.ts',
  )
  assert.equal(bad.length, 7)
  assert.deepEqual(
    bad.map(item => item.site),
    Array(7).fill('pkg/bad.ts#badSync'),
  )

  const good = scanLoopAwaitDbSource(
    `
    export async function goodSync(db, items) {
      const statements = []
      for (const x of items) {
        statements.push(db.insert(t).values(x))
      }
      await db.batch(statements)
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
