import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
  analyzeQuery,
  buildReport,
  evaluateCorrelatedExistsRatchet,
  loadSqlite,
  markdownReport,
} from '../src/index.mjs'

const Sqlite = loadSqlite()

function createSyntheticDb(t) {
  const db = new Sqlite(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE room (id TEXT PRIMARY KEY);
    CREATE TABLE entry (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES room(id),
      seq INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE INDEX idx_entry_room_seq ON entry(room_id, seq);
    CREATE TABLE flag (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      entry_id TEXT NOT NULL REFERENCES entry(id),
      kind TEXT NOT NULL
    );
    CREATE UNIQUE INDEX uq_flag_actor_entry ON flag(actor_id, entry_id);
  `)
  t.after(() => db.close())
  return db
}

test('flags correlated EXISTS inside range, aggregate, CTE, UNION/INTERSECT/EXCEPT, and IsTrue filters while passing bounded and PK lookups', t => {
  const db = createSyntheticDb(t)

  const rangeNoLimit = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.room_id = ? AND e.seq > ?`,
    ['a1', 'r1', 0],
  )
  assert.equal(rangeNoLimit.error, undefined)
  assert.equal(rangeNoLimit.correlatedExistsRisks.length, 1)
  assert.equal(rangeNoLimit.correlatedExistsRisks[0].accessKind, 'range-scan')

  const grouped = analyzeQuery(
    db,
    `SELECT e.room_id,
       SUM(CASE WHEN EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id) THEN 1 ELSE 0 END),
       MAX(CASE WHEN EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id) THEN e.seq ELSE NULL END)
     FROM entry e WHERE e.room_id = ? AND e.seq > ? GROUP BY e.room_id`,
    ['a1', 'a1', 'r1', 0],
  )
  assert.equal(grouped.correlatedExistsRisks.length, 2)
  assert.equal(grouped.correlatedExistsRisks.every(r => r.accessKind === 'range-aggregate-scan'), true)

  const pkSafe = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.id = ?`,
    ['a1', 'e1'],
  )
  assert.deepEqual(pkSafe.correlatedExistsRisks, [])

  const boundedLimit = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.room_id = ? AND e.seq > ? LIMIT 20`,
    ['a1', 'r1', 0],
  )
  assert.deepEqual(boundedLimit.correlatedExistsRisks, [])

  const overCap = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.room_id = ? AND e.seq > ? LIMIT 500`,
    ['a1', 'r1', 0],
  )
  assert.equal(overCap.correlatedExistsRisks.length, 1)

  const customCapFlags = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.room_id = ? AND e.seq > ? LIMIT 10`,
    ['a1', 'r1', 0],
    undefined,
    { maxCorrelatedExistsStreamLimit: 5 },
  )
  assert.equal(customCapFlags.correlatedExistsRisks.length, 1)

  const customCapAllows = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
     FROM entry e WHERE e.room_id = ? AND e.seq > ? LIMIT 5`,
    ['a1', 'r1', 0],
    undefined,
    { maxCorrelatedExistsStreamLimit: 5 },
  )
  assert.deepEqual(customCapAllows.correlatedExistsRisks, [])

  for (const op of ['UNION', 'INTERSECT', 'EXCEPT']) {
    const unboundedCompound = analyzeQuery(
      db,
      `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
       FROM entry e
       WHERE e.id IN (
         SELECT id FROM entry WHERE room_id = ?
         ${op}
         SELECT id FROM entry WHERE room_id = ?
       )`,
      ['a1', 'r1', 'r2'],
    )
    assert.equal(unboundedCompound.correlatedExistsRisks.length, 1, `unbounded ${op} must flag`)

    const boundedCompound = analyzeQuery(
      db,
      `SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)
       FROM entry e
       WHERE e.id IN (
         SELECT id FROM entry WHERE room_id = ?
         ${op}
         SELECT id FROM entry WHERE room_id = ?
         LIMIT 10
       )`,
      ['a1', 'r1', 'r2'],
    )
    assert.deepEqual(boundedCompound.correlatedExistsRisks, [], `bounded ${op} LIMIT 10 must pass`)
  }

  const projectedIsTrue = analyzeQuery(
    db,
    `SELECT e.id, (EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)) IS TRUE
     FROM entry e WHERE e.room_id = ? AND e.seq > ? LIMIT 10`,
    ['a1', 'r1', 0],
  )
  assert.deepEqual(projectedIsTrue.correlatedExistsRisks, [])

  const whereIsTrue = analyzeQuery(
    db,
    `SELECT e.id FROM entry e
     WHERE e.room_id = ? AND e.seq > ?
       AND (EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id)) IS TRUE
     LIMIT 10`,
    ['r1', 0, 'a1'],
  )
  assert.equal(whereIsTrue.correlatedExistsRisks.length, 1)
})

test('evaluateCorrelatedExistsRatchet enforces caps, tightening, structural validation, and custom ratchetLabel', t => {
  const db = createSyntheticDb(t)
  const tempRoot = mkdtempSync(join(tmpdir(), 'db-query-ratchet-test-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))

  const badRatchet = {
    schemaVersion: 2,
    policy: 'test',
    maxSubqueriesBySite: { 'z:site': 1, 'a:site': 0 },
  }
  const res = evaluateCorrelatedExistsRatchet([], badRatchet, {
    inventorySiteKeys: new Set(['a:site']),
    enforceTightening: true,
    ratchetLabel: 'custom-ratchet.json',
  })
  assert.equal(res.violations.some(v => /Invalid correlated-exists ratchet schemaVersion/.test(v)), true)
  assert.equal(res.violations.some(v => /custom-ratchet\.json maxSubqueriesBySite keys must remain sorted/.test(v)), true)
  assert.equal(res.violations.some(v => /Invalid correlated-exists ratchet cap for "a:site"/.test(v)), true)
  assert.equal(res.violations.some(v => /remove it from custom-ratchet\.json/.test(v)), true)

  for (const invalidMap of [undefined, null, [], 'bad']) {
    const invalidRes = evaluateCorrelatedExistsRatchet([], {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: invalidMap,
    })
    assert.equal(
      invalidRes.violations.some(v => /Invalid correlated-exists ratchet maxSubqueriesBySite/.test(v)),
      true,
    )
  }

  const legacySite = { key: 'packages/core/src/legacy.ts:q:select:1', file: 'packages/core/src/legacy.ts', line: 10, endLine: 20 }
  const inventory = { filesScanned: 1, sites: [legacySite] }
  const captureDir = mkdtempSync(join(tempRoot, 'cap-'))
  writeFileSync(join(captureDir, 'c.json'), JSON.stringify({
    records: [{
      siteKey: legacySite.key,
      composedSiteKeys: [],
      sql: 'SELECT e.id, EXISTS(SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = e.id) FROM entry e WHERE e.room_id = ? AND e.seq > ?',
      params: ['a1', 'r1', 0],
      frames: [{ file: legacySite.file, line: 10 }],
    }],
  }))

  const ratcheted = buildReport(db, inventory, captureDir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: { [legacySite.key]: 1 },
    },
    enforceRatchetTightening: true,
  })
  assert.equal(ratcheted.outcome, 'passed')
  assert.equal(ratcheted.summary.correlatedExistsRatchetedSites, 1)
  assert.equal(ratcheted.summary.correlatedExistsRatchetViolations, 0)
  assert.match(markdownReport(ratcheted), /correlated-EXISTS ratcheted sites: 1/)

  const unratcheted = buildReport(db, inventory, captureDir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: {},
    },
    enforceRatchetTightening: true,
    ratchetLabel: 'my-ratchet.json',
  })
  assert.equal(unratcheted.outcome, 'failed')
  assert.equal(unratcheted.summary.hazards, 1)
  assert.match(unratcheted.correlatedExistsRatchet.violations[0], /my-ratchet\.json/)
})
