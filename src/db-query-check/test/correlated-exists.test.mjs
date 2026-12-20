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

function assertSemiJoinRisk(db, sql, params, correlated, extra = {}) {
  const result = analyzeQuery(db, sql, params)
  assert.equal(result.error, undefined)
  assert.equal(result.correlatedExistsRisks.length, 1)
  assert.equal(
    result.correlatedExistsRisks[0].kind,
    correlated ? 'correlated-exists-semijoin-in-scan' : 'uncorrelated-exists-semijoin-in-scan',
  )
  assert.equal(result.correlatedExistsRisks[0].zeroTolerance, !correlated)
  if (extra.table !== undefined) assert.equal(result.correlatedExistsRisks[0].table, extra.table)
  return result
}

const assertCorrelatedSemiJoin = (db, sql, params, extra) => assertSemiJoinRisk(db, sql, params, true, extra)
const assertUncorrelatedSemiJoin = (db, sql, params, extra) => assertSemiJoinRisk(db, sql, params, false, extra)

function assertNoExistsRisk(db, sql, params) {
  const result = analyzeQuery(db, sql, params)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.correlatedExistsRisks, [])
  return result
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

test('detects flattened semi-join EXISTS inside outer scans: zero-tolerance for uncorrelated, ratchetable for correlated, with false-positive guards', t => {
  const db = createSyntheticDb(t)
  db.exec(`
    CREATE TABLE member (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL
    );
    CREATE UNIQUE INDEX uq_member_org_user ON member(org_id, user_id);
    CREATE TABLE profile (
      user_id TEXT PRIMARY KEY,
      label TEXT NOT NULL
    );
    CREATE INDEX idx_flag_entry_actor ON flag(entry_id, actor_id);
    CREATE TABLE item (
      id INTEGER PRIMARY KEY,
      room_id TEXT NOT NULL,
      ref_id INTEGER NOT NULL
    );
    CREATE INDEX idx_item_room ON item(room_id);
    CREATE TABLE target (
      id INTEGER PRIMARY KEY,
      label TEXT NOT NULL
    );
  `)

  // 1. Uncorrelated constant-bound semi-join EXISTS inside outer non-unique scan with LIMIT -> zero-tolerance
  const uncorrSql = `
    SELECT m.user_id, p.label
    FROM member m
    LEFT JOIN profile p ON p.user_id = m.user_id
    WHERE m.org_id = ?
      AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
    LIMIT 1001
  `
  const uncorr = analyzeQuery(db, uncorrSql, ['o1', 'o1', 'u1'])
  assert.equal(uncorr.error, undefined)
  assert.equal(uncorr.correlatedExistsRisks.length, 1)
  assert.equal(uncorr.correlatedExistsRisks[0].kind, 'uncorrelated-exists-semijoin-in-scan')
  assert.equal(uncorr.correlatedExistsRisks[0].zeroTolerance, true)
  assert.equal(uncorr.correlatedExistsRisks[0].table, 'member')
  assert.deepEqual(uncorr.correlatedExistsRisks[0].subqueryTables, ['member'])

  // 1b. Uncorrelated SeekRowid semi-join EXISTS inside outer non-unique scan -> zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT it.id, t2.label
     FROM item it
     LEFT JOIN target t2 ON t2.id = it.ref_id
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id = ?)
     LIMIT 20`,
    ['r1', 42],
  )

  // 2. Correlated semi-join EXISTS inside outer non-unique scan: WITH LIMIT and WITHOUT LIMIT
  const corrWithLimitSql = `
    SELECT e.id
    FROM entry e
    WHERE e.room_id = ?
      AND EXISTS (SELECT 1 FROM flag f WHERE f.entry_id = e.id AND f.actor_id = ?)
    ORDER BY e.seq DESC LIMIT 50
  `
  const corrWithLimit = analyzeQuery(db, corrWithLimitSql, ['r1', 'a1'])
  assert.equal(corrWithLimit.error, undefined)
  assert.equal(corrWithLimit.correlatedExistsRisks.length, 1)
  assert.equal(corrWithLimit.correlatedExistsRisks[0].kind, 'correlated-exists-semijoin-in-scan')
  assert.equal(corrWithLimit.correlatedExistsRisks[0].zeroTolerance, false)
  assert.equal(corrWithLimit.correlatedExistsRisks[0].table, 'entry')
  assert.deepEqual(corrWithLimit.correlatedExistsRisks[0].subqueryTables, ['flag'])

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.entry_id = e.id AND f.actor_id = ?)
     ORDER BY e.seq DESC`,
    ['r1', 'a1'],
  )

  // 2b. Correlated SeekRowid semi-join EXISTS
  assertCorrelatedSemiJoin(
    db,
    `SELECT it.id FROM item it
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id = it.ref_id)
     LIMIT 20`,
    ['r1'],
  )

  // 3. Zero-tolerance vs ratchet enforcement in buildReport
  const tempRoot = mkdtempSync(join(tmpdir(), 'db-query-semijoin-ratchet-'))
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }))
  const uncorrSite = { key: 'packages/core/src/roster.ts:getRoster:select:1', file: 'packages/core/src/roster.ts', line: 10, endLine: 20 }
  const corrSite = { key: 'packages/core/src/feed.ts:getFeed:select:1', file: 'packages/core/src/feed.ts', line: 30, endLine: 40 }
  const inventory = { filesScanned: 2, sites: [uncorrSite, corrSite] }

  const uncorrDir = mkdtempSync(join(tempRoot, 'uncorr-'))
  writeFileSync(join(uncorrDir, 'c.json'), JSON.stringify({
    records: [{
      siteKey: uncorrSite.key,
      composedSiteKeys: [],
      sql: uncorrSql,
      params: ['o1', 'o1', 'u1'],
      frames: [{ file: uncorrSite.file, line: 10 }],
    }],
  }))
  // Even when the site IS present in the ratchet with cap 10, zero-tolerance uncorrelated semi-join MUST fail
  const uncorrReport = buildReport(db, inventory, uncorrDir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: { [uncorrSite.key]: 10 },
    },
    enforceRatchetTightening: false,
  })
  assert.equal(uncorrReport.outcome, 'failed')
  assert.equal(uncorrReport.summary.hazards, 1)
  assert.equal(uncorrReport.summary.correlatedExistsRatchetViolations, 1)
  assert.match(uncorrReport.correlatedExistsRatchet.violations[0], /Zero-tolerance uncorrelated semi-join EXISTS/)
  assert.match(markdownReport(uncorrReport), /packages\/core\/src\/roster\.ts:10/)

  const corrDir = mkdtempSync(join(tempRoot, 'corr-'))
  writeFileSync(join(corrDir, 'c.json'), JSON.stringify({
    records: [{
      siteKey: corrSite.key,
      composedSiteKeys: [],
      sql: corrWithLimitSql,
      params: ['r1', 'a1'],
      frames: [{ file: corrSite.file, line: 30 }],
    }],
  }))
  const corrRatcheted = buildReport(db, { filesScanned: 1, sites: [corrSite] }, corrDir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: { [corrSite.key]: 1 },
    },
    enforceRatchetTightening: false,
  })
  assert.equal(corrRatcheted.outcome, 'passed')
  assert.equal(corrRatcheted.summary.hazards, 0)
  assert.equal(corrRatcheted.summary.correlatedExistsRatchetedSites, 1)

  const corrUnratcheted = buildReport(db, { filesScanned: 1, sites: [corrSite] }, corrDir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: {},
    },
    enforceRatchetTightening: false,
  })
  assert.equal(corrUnratcheted.outcome, 'failed')
  assert.equal(corrUnratcheted.summary.hazards, 1)

  // 4. False-positive guards
  // 4a. Caller-first INNER JOIN (fixed PR #2039 pattern)
  assertNoExistsRisk(
    db,
    `SELECT m.user_id, p.label
     FROM member cm
     INNER JOIN member m ON m.org_id = cm.org_id
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE cm.org_id = ? AND cm.user_id = ?
     LIMIT 1001`,
    ['o1', 'u1'],
  )

  // 4b. Unique outer point lookup + EXISTS
  assertNoExistsRisk(
    db,
    `SELECT e.id FROM entry e
     WHERE e.id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.entry_id = e.id AND f.actor_id = ?)`,
    ['e1', 'a1'],
  )

  // 4c. Regular INNER JOIN (not EXISTS)
  assertNoExistsRisk(
    db,
    `SELECT e.id FROM entry e
     INNER JOIN flag f ON f.entry_id = e.id AND f.actor_id = ?
     WHERE e.room_id = ?
     ORDER BY e.seq DESC LIMIT 50`,
    ['a1', 'r1'],
  )

  // 4d. Shared-index INNER JOIN + EXISTS: only the EXISTS is flagged (no false positive on INNER JOIN)
  const sharedIndexJoinAndExists = analyzeQuery(
    db,
    `SELECT m.user_id, j.role
     FROM member m
     CROSS JOIN member j
     WHERE m.org_id = ?
       AND j.org_id = m.org_id AND j.user_id = m.user_id
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 50`,
    ['o1', 'o1', 'u1'],
  )
  assert.equal(sharedIndexJoinAndExists.error, undefined)
  assert.equal(sharedIndexJoinAndExists.correlatedExistsRisks.length, 1)
  assert.equal(sharedIndexJoinAndExists.correlatedExistsRisks[0].kind, 'uncorrelated-exists-semijoin-in-scan')

  // 4e. Hoisted EXISTS executed once outside the outer scan loop
  assertNoExistsRisk(
    db,
    `SELECT m.user_id FROM member m
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'u1'],
  )

  // 4f. Both subroutine EXISTS (unbounded) and flattened EXISTS in the same query -> 2 distinct hits, zero double-counting
  const dualExists = analyzeQuery(
    db,
    `SELECT e.id, EXISTS(SELECT 1 FROM flag f2 WHERE f2.entry_id = e.id AND f2.actor_id = ?)
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f1 WHERE f1.entry_id = e.id AND f1.actor_id = ?)
     ORDER BY e.seq DESC`,
    ['a2', 'r1', 'a1'],
  )
  assert.equal(dualExists.error, undefined)
  assert.equal(dualExists.correlatedExistsRisks.length, 2)
  assert.deepEqual(
    dualExists.correlatedExistsRisks.map(r => r.kind).sort(),
    ['correlated-exists-in-scan', 'correlated-exists-semijoin-in-scan'],
  )
})

test('blind-review regressions for flattened semi-join EXISTS tainting, DeferredSeek lookahead, uniqueExact nesting, materialized CTEs, correlated range/OR/AggFinal, and WITHOUT ROWID', t => {
  const db = createSyntheticDb(t)
  db.exec(`
    CREATE TABLE member (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE UNIQUE INDEX uq_member_org_user ON member(org_id, user_id);
    CREATE TABLE profile (
      user_id TEXT PRIMARY KEY,
      handle TEXT,
      label TEXT NOT NULL
    );
    CREATE UNIQUE INDEX uq_profile_handle ON profile(handle);
    CREATE INDEX idx_flag_entry_actor ON flag(entry_id, actor_id);
    CREATE TABLE target (
      id INTEGER PRIMARY KEY,
      label TEXT NOT NULL
    );
    CREATE TABLE kv_store (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    ) WITHOUT ROWID;
  `)

  // P1-1: WHERE outer.deleted_at IS NULL must not poison registers and downgrade zero-tolerance uncorrelated EXISTS
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ? AND m.deleted_at IS NULL
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'u1'],
  )

  // P1-2: Uncorrelated EXISTS with index-column predicate before DeferredSeek table-column predicate stays zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id <> ? AND f.kind = ?)
     LIMIT 1001`,
    ['o1', 'a1', 'e0', 'pin'],
  )

  // P1-3: Flattened EXISTS nested inside an inner uniqueExact join (nullable UNIQUE with IsNull guard -> emits Next)
  assertCorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     INNER JOIN profile p ON p.handle = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.entry_id = p.label AND f.actor_id = ?)
     LIMIT 50`,
    ['o1', 'a1'],
  )

  // P1-4a: Flattened EXISTS inside a MATERIALIZED CTE (wrapped in Once)
  assertUncorrelatedSemiJoin(
    db,
    `WITH scoped AS MATERIALIZED (
       SELECT m.user_id, p.label
       FROM member m
       LEFT JOIN profile p ON p.user_id = m.user_id
       WHERE m.org_id = ?
         AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     )
     SELECT user_id FROM scoped LIMIT 50`,
    ['o1', 'o1', 'u1'],
  )

  // P1-4b: Flattened EXISTS inside a LIST SUBQUERY (IN (SELECT ...))
  assertUncorrelatedSemiJoin(
    db,
    `SELECT p.user_id
     FROM profile p
     WHERE p.user_id IN (
       SELECT m.user_id
       FROM member m
       LEFT JOIN profile p2 ON p2.user_id = m.user_id
       WHERE m.org_id = ?
         AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     )`,
    ['o1', 'o1', 'u1'],
  )

  // P1-5a: Correlated upper-bound range seek inside EXISTS (IdxGE carries outer e.seq) -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM entry e2 WHERE e2.room_id = ? AND e2.seq < e.seq)`,
    ['r1', 'r1'],
  )

  // P1-5b: Correlated OR residual predicate inside EXISTS -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND (f.entry_id = e.id OR f.kind = 'global'))`,
    ['r1', 'a1'],
  )

  // P1-5c: Correlated AggFinal CTE column -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `WITH g AS (
       SELECT room_id, COUNT(*) AS cnt FROM entry WHERE room_id = ? GROUP BY room_id, seq
     )
     SELECT g.room_id
     FROM g
     WHERE EXISTS (SELECT 1 FROM target t WHERE t.id = g.cnt)`,
    ['r1'],
  )

  // P2-4: WITHOUT ROWID PRIMARY KEY flattened EXISTS (correlated and uncorrelated)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM kv_store kv WHERE kv.k = e.id)
     LIMIT 20`,
    ['r1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM kv_store kv WHERE kv.k = ?)
     LIMIT 20`,
    ['o1', 'flag'],
  )

  // R2 P1-1: Correlated scalar subquery containing flattened EXISTS referencing outer CTE AggFinal register
  db.exec(`
    CREATE TABLE kv_any (k, v);
    CREATE INDEX idx_kv_any_k ON kv_any(k);
    CREATE TABLE target1 (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    CREATE TABLE target2 (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    CREATE TABLE item (id INTEGER PRIMARY KEY, room_id TEXT NOT NULL, ref_id INTEGER NOT NULL);
    CREATE INDEX idx_item_room ON item(room_id);
  `)
  const corrSubqAggFinal = analyzeQuery(
    db,
    `WITH g AS (
       SELECT room_id, COUNT(*) AS cnt FROM entry WHERE room_id = ? GROUP BY room_id, seq
     )
     SELECT g.room_id, (
       SELECT e.id
       FROM entry e
       LEFT JOIN profile p ON p.user_id = e.id
       WHERE e.room_id = g.room_id
         AND EXISTS (SELECT 1 FROM target t WHERE t.id = g.cnt)
       LIMIT 1
     )
     FROM g`,
    ['r1'],
  )
  assert.equal(corrSubqAggFinal.error, undefined)
  assert.equal(corrSubqAggFinal.correlatedExistsRisks.some(r => r.zeroTolerance), false)

  // R2 P1-2: COALESCE(outer.col, literal) where NotNull jumps directly to probe.addr -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM kv_any kv WHERE kv.k IS COALESCE(e.deleted_at, 'none'))`,
    ['r1'],
  )

  // R2 P1-3A: SQLITE_STOREP2 / arithmetic boolean expression inside flattened EXISTS -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (f.entry_id = e.id) + (f.kind = 'pin') > 0
       )`,
    ['r1', 'a1'],
  )

  // R2 P1-3B: Unique SeekRowid semi-join EXISTS (innerStepAddr === null) with OR outer col -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM target t
         WHERE t.id = ?
           AND (t.label = 'global' OR e.deleted_at IS NOT NULL)
       )
     LIMIT 50`,
    ['r1', 1],
  )

  // R2 P1-4: DELETE with LIST SUBQUERY containing both SeekRowid INNER JOIN (target2) and SeekRowid EXISTS (target1)
  // Must align target1 (correlated), NOT misattribute to target2 (uncorrelated)
  const deleteWithRowidJoinAndExists = assertCorrelatedSemiJoin(
    db,
    `DELETE FROM item
     WHERE id IN (
       SELECT it.id
       FROM item it
       CROSS JOIN target2 t2
       WHERE it.room_id = ?
         AND EXISTS (SELECT 1 FROM target1 t1 WHERE t1.id = it.ref_id)
         AND t2.id = ?
     )`,
    ['r1', 1],
  )
  assert.deepEqual(deleteWithRowidJoinAndExists.correlatedExistsRisks[0].subqueryTables, ['target1'])

  // R3 P0-1: Residual equality and reversed OR (JUMPIFNULL p5=0x50..0x54 must NOT be treated as STOREP2 0x20)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = e.id
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (f.kind = 'global' OR f.entry_id = e.id)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R3 P1-1: INTEGER PRIMARY KEY ROWID range flattened EXISTS (uncorrelated -> zeroTolerance, correlated -> ratcheted)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT it.id, p.label
     FROM item it
     LEFT JOIN profile p ON p.user_id = it.room_id
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id > ?)
     LIMIT 50`,
    ['r1', 10],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT it.id
     FROM item it
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id > it.ref_id)
     LIMIT 50`,
    ['r1'],
  )

  // R3 P1-2: CASE WHEN / IIF branch-merge & control-flow correlation (pre-probe and in-body)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM kv_any kv
         WHERE kv.k = CASE WHEN e.deleted_at IS NULL THEN e.id ELSE 'none' END
       )`,
    ['r1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM kv_any kv
         WHERE kv.k = IIF(e.seq > 5, 'big', 'small')
       )`,
    ['r1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = CASE WHEN e.deleted_at IS NULL THEN 'live' ELSE 'dead' END
       )`,
    ['r1', 'a1'],
  )

  // R3 P1-3: Correlated scalar subquery output feeding flattened EXISTS -> correlated, NOT zero-tolerance
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id = (SELECT t.label FROM target t WHERE t.id = e.seq LIMIT 1)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // Additional R3 edge cases: constant-cond CASE merge, uncorrelated CASE, outer OR before uncorrelated EXISTS,
  // correlated scalar inside EXISTS body, uncorrelated scalar, and inner-only scalar subquery
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM kv_any kv
         WHERE kv.k = CASE WHEN ? = 1 THEN e.id ELSE 'none' END
       )`,
    ['r1', 1],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM kv_any kv
         WHERE kv.k = CASE WHEN ? = 1 THEN 'a' ELSE 'b' END
       )
     LIMIT 50`,
    ['r1', 1],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND (e.seq = 1 OR e.deleted_at IS NULL)
       AND EXISTS (SELECT 1 FROM kv_any kv WHERE kv.k = ?)
     LIMIT 50`,
    ['r1', 'x'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = (SELECT t.label FROM target t WHERE t.id = e.seq LIMIT 1)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id = (SELECT t.label FROM target t WHERE t.id = ? LIMIT 1)
       )
     LIMIT 50`,
    ['r1', 'a1', 1],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = (SELECT t.label FROM target t WHERE t.id = f.entry_id LIMIT 1)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R4 P0-1: Vararg SQLite functions (negative arity in p4 like min(-3), json_extract(-1), strftime(-1))
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id = min(e.id, 'z')
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = json_extract(e.id, '$.k')
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = printf('%s-%s', e.id, 'x')
       )`,
    ['r1', 'a1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND (e.id || COALESCE(e.deleted_at, '')) <> 'x'
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = json_extract(f.entry_id, '$.k')
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R4 P1-1: Flattened semi-join EXISTS with indexed IN (...) (uncorrelated -> zeroTolerance, correlated -> ratcheted)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (
         SELECT 1 FROM member cm
         WHERE cm.org_id = ? AND cm.user_id IN ('u1', 'u2')
       )
     LIMIT 1001`,
    ['o1', 'o1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (
         SELECT 1 FROM member cm
         WHERE cm.org_id = ? AND cm.user_id IN (m.user_id, 'u2')
       )
     LIMIT 1001`,
    ['o1', 'o1'],
  )

  // R4 P1-2: Multi-WHEN uncorrelated CASE reusing outer scratch reg inside ELSE must stay zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND (m.role || COALESCE(m.deleted_at, '')) = 'admin'
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (CASE WHEN f.kind = 'pin' THEN 'yes' WHEN f.entry_id = f.kind THEN 'no' ELSE 'other' END) = 'yes'
       )
     LIMIT 1001`,
    ['o1', 'a1'],
  )

  // R4 P1-3: Inner-only scalar subquery reusing stale outer scratch register must stay zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND (e.id || COALESCE(e.deleted_at, '')) <> 'skip'
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind = (SELECT t.label FROM target t WHERE t.id = CAST(f.entry_id AS INTEGER) + 1 LIMIT 1)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R5 P0-1: MATERIALIZED CTE outer scan and OpenAutoindex joined CTE must NOT be treated as Once constant IN cursors
  assertCorrelatedSemiJoin(
    db,
    `WITH scoped AS MATERIALIZED (
       SELECT e.id, e.room_id FROM entry e WHERE e.room_id = ?
     )
     SELECT s.id
     FROM scoped s
     WHERE EXISTS (
       SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = s.id
     )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `WITH scoped AS MATERIALIZED (
       SELECT e.id, e.room_id FROM entry e WHERE e.room_id = ?
     )
     SELECT e.id
     FROM entry e
     CROSS JOIN scoped s
     WHERE e.room_id = ?
       AND s.id = e.id
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = s.room_id)`,
    ['r1', 'r1', 'a1'],
  )

  // R5 P0-2: Inline correlated IN (SELECT ...) inside flattened EXISTS body (with seek and residual filter) vs inner-only IN
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT t.label FROM target t WHERE t.id = e.seq)
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT t.label FROM target t WHERE t.id > 0 AND t.label = e.id)
       )`,
    ['r1', 'a1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT t.label FROM target t WHERE t.id = f.entry_id)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R5 P1-1: WITHOUT ROWID secondary-index lookup via NotFound must keep uncorrelated EXISTS zero-tolerance
  db.exec(`
    CREATE TABLE wr_perm (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (org_id, user_id)
    ) WITHOUT ROWID;
    CREATE INDEX idx_wr_perm_level ON wr_perm(level);
  `)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM wr_perm wp WHERE wp.level = ? AND wp.role = 'admin')
     LIMIT 50`,
    ['o1', 1],
  )

  // R6 P0-1A & P0-1B: EXISTS with IN (SELECT ...) index-driver must NOT be captured by its own ephemeral IN cursor
  db.exec(`
    CREATE TABLE tag (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      grp TEXT NOT NULL
    );
    CREATE INDEX idx_tag_label ON tag(label);
  `)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (
         SELECT 1 FROM member cm
         WHERE cm.org_id = ?
           AND cm.user_id IN (SELECT t.id FROM tag t WHERE t.label = ?)
       )
     LIMIT 1001`,
    ['o1', 'o1', 'vip'],
    { table: 'member' },
  )

  assertNoExistsRisk(
    db,
    `SELECT p.user_id
     FROM profile p
     WHERE p.user_id = ?
       AND EXISTS (
         SELECT 1 FROM member cm
         WHERE cm.org_id = ?
           AND cm.user_id IN (SELECT t.id FROM tag t WHERE t.label = ?)
       )`,
    ['u1', 'o1', 'vip'],
  )

  // R6 P0-2: Flattened EXISTS inside CORRELATED LIST SUBQUERY (inlined without BeginSubrtn) must be detected
  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND e.id IN (
         SELECT m.user_id
         FROM member m
         LEFT JOIN profile p ON p.user_id = m.user_id
         WHERE m.org_id = e.room_id
           AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
       )`,
    ['r1', 'o1', 'u1'],
  )

  // R6 P0-3: Correlated EXISTS driven by UNION ALL / UNION coroutine CTE must stay correlated (NOT zero-tolerance)
  assertCorrelatedSemiJoin(
    db,
    `WITH u AS (
       SELECT e.id FROM entry e WHERE e.room_id = ?
       UNION ALL
       SELECT 'sentinel'
     )
     SELECT u.id
     FROM u
     WHERE EXISTS (
       SELECT 1 FROM flag f
       WHERE f.actor_id = ?
         AND f.entry_id = u.id
     )`,
    ['r1', 'a1'],
  )

  // R6 P1-1: MATERIALIZED CTE OpenAutoindex sought with a constant key must still taint outer columns
  assertCorrelatedSemiJoin(
    db,
    `WITH scoped AS MATERIALIZED (
       SELECT e.id, e.room_id FROM entry e WHERE e.room_id = ?
     )
     SELECT e.id
     FROM entry e
     CROSS JOIN scoped s
     WHERE e.room_id = ?
       AND s.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = s.id)`,
    ['r1', 'r1', 'r1', 'a1'],
  )

  // R6 P1-2: In-body correlated IN (SELECT ...) with ORDER BY, aggregate MAX, and UNION vs inner-only MAX
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT t.label FROM tag t WHERE t.grp = e.id ORDER BY t.label)
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT MAX(t.label) FROM tag t WHERE t.grp = e.id)
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT t.label FROM tag t WHERE t.grp = e.id
             UNION
             SELECT 'fallback'
           )
       )`,
    ['r1', 'a1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT MAX(t.label) FROM tag t WHERE t.grp = f.entry_id)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R7 P0-1: In-body correlated IN (SELECT ...) over MATERIALIZED CTE / Once-guarded OpenAutoindex
  assertCorrelatedSemiJoin(
    db,
    `WITH allowed AS MATERIALIZED (
       SELECT t.label, t.grp FROM tag t WHERE t.id > '0'
     )
     SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (SELECT a.label FROM allowed a WHERE a.grp = e.id)
       )`,
    ['r1', 'a1'],
  )

  // R7 P0-2: In-body correlated GROUP BY ... HAVING <outer> (backward jump to Return)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT t.grp FROM tag t WHERE t.grp > 'a' GROUP BY t.grp HAVING COUNT(*) > e.seq
           )
       )`,
    ['r1', 'a1'],
  )

  // R7 P1-1: Upper-bound-only WITHOUT ROWID PK (kv.k < ?) and INTEGER PRIMARY KEY (t.id < ?)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM kv_store kv WHERE kv.k < ?)
     LIMIT 50`,
    ['o1', 'm'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id < ?)
     LIMIT 50`,
    ['o1', 10],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT it.id
     FROM item it
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id < it.ref_id)
     LIMIT 50`,
    ['r1'],
  )

  // R7 P1-2: VOpen / VFilter (json_each) inside flattened EXISTS — inner-only stays zero-tolerance, outer stays correlated
  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id IN (SELECT value FROM json_each(f.kind))
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id IN (SELECT value FROM json_each(e.id))
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.entry_id IN (SELECT value FROM json_each(f.kind) WHERE value = e.id)
       )
     LIMIT 50`,
    ['r1', 'a1'],
  )

  // R8 P0-1: In-body correlated IN (SELECT ... LEFT JOIN ...) must NOT break on body-local LEFT JOIN
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT t.label
             FROM tag t
             LEFT JOIN profile p ON p.user_id = t.id
             WHERE t.grp = 'g1' AND COALESCE(p.label, '') = e.id
           )
       )`,
    ['r1', 'a1'],
  )

  // R8 P0-2: Control-dependent branch under outer control (3-way OR and HAVING ... OR ...)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (f.kind = 'x' OR e.seq = 1 OR ? = 1)
       )`,
    ['r1', 'a1', 0],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT MAX(t.label) FROM tag t WHERE t.grp = 'g1'
             HAVING COUNT(*) > e.seq OR COUNT(*) = 10
           )
       )`,
    ['r1', 'a1'],
  )

  // R9 P0-1: IfNullRow from LEFT JOIN projected literal/expression (pre-probe seek key and in-body filter)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     LEFT JOIN (SELECT user_id, 'yes' AS present FROM profile) p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = COALESCE(p.present, 'no'))`,
    ['r1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     LEFT JOIN (SELECT user_id, 'yes' AS present FROM profile) p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (p.present IS NULL OR f.kind = 'x')
       )`,
    ['r1', 'a1'],
  )

  // R9 P1-1: Outer SELECT DISTINCT (temp B-tree, single-col sorted, multi-col sorted) must keep uncorrelated EXISTS zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT DISTINCT m.role
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 50`,
    ['o1', 'o1', 'u1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT DISTINCT m.user_id
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 50`,
    ['o1', 'o1', 'u1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT DISTINCT m.org_id, m.user_id
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 50`,
    ['o1', 'o1', 'u1'],
  )

  // R10 P0-1: Window function (AggValue) in coroutine CTE feeding correlated flattened EXISTS
  assertCorrelatedSemiJoin(
    db,
    `WITH w AS (
       SELECT e.id, ROW_NUMBER() OVER (ORDER BY e.seq) AS rn
       FROM entry e
       WHERE e.room_id = ?
     )
     SELECT w.id
     FROM w
     WHERE EXISTS (SELECT 1 FROM target t WHERE t.id = w.rn)
     LIMIT 50`,
    ['r1'],
  )

  // R10 P0-2: Per-branch literal discriminator in UNION ALL coroutine CTE feeding correlated flattened EXISTS
  assertCorrelatedSemiJoin(
    db,
    `WITH u AS (
       SELECT e.id, 1 AS src FROM entry e WHERE e.room_id = ?
       UNION ALL
       SELECT 'sentinel', 2 AS src
     )
     SELECT u.id
     FROM u
     WHERE EXISTS (SELECT 1 FROM target t WHERE t.id = u.src)
     LIMIT 50`,
    ['r1'],
  )

  // R10 P1-1: Outer SELECT projection with IN (...) after uncorrelated flattened EXISTS must stay zero-tolerance
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label, m.role IN ('admin', 'owner', 'mod') AS is_priv
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM profile p2 WHERE p2.user_id = ? AND p2.label = 'ok')
     LIMIT 1001`,
    ['o1', 'u1'],
  )

  // R10 P1-2: SCAN t EXISTS with residual OR on INTEGER PRIMARY KEY must match table-scan bucket (zero-tolerance)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM target t WHERE t.id < 5 OR t.label = 'ok')
     LIMIT 50`,
    ['o1'],
  )

  // R11 P0-1: In-body correlated IN (SELECT ...) with OpenDup window function must stay correlated
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT t.label FROM (
               SELECT label, ROW_NUMBER() OVER (ORDER BY id) AS rn FROM tag
             ) t WHERE t.rn = e.seq
           )
       )`,
    ['r1', 'a1'],
  )

  // R11 P0-2: In-body correlated IN (... EXCEPT ...), IN (... INTERSECT ...), and IN (WITH RECURSIVE ...)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             SELECT t.label FROM tag t WHERE t.grp > 'a'
             EXCEPT
             SELECT t.label FROM tag t WHERE t.grp = e.id
           )
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND f.kind IN (
             WITH RECURSIVE r(k, d) AS (
               SELECT 'root', 0
               UNION ALL
               SELECT t.label, r.d + 1 FROM r JOIN tag t ON t.grp = e.id WHERE r.d < 2
             )
             SELECT k FROM r
           )
       )`,
    ['r1', 'a1'],
  )

  // R11 P1-1: Outer INTEGER PRIMARY KEY range scan & WITHOUT ROWID PK prefix scan (zero-tolerance) + full-PK guard (0 risks)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT it.id, p.label
     FROM item it
     LEFT JOIN profile p ON p.user_id = it.room_id
     WHERE it.id > ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    [100, 'o1', 'u1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT wp.user_id, p.label
     FROM wr_perm wp
     LEFT JOIN profile p ON p.user_id = wp.user_id
     WHERE wp.org_id = ?
       AND EXISTS (SELECT 1 FROM wr_perm cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'u1'],
  )

  assertNoExistsRisk(
    db,
    `SELECT wp.user_id, p.label
     FROM wr_perm wp
     LEFT JOIN profile p ON p.user_id = wp.user_id
     WHERE wp.org_id = ? AND wp.user_id = ?
       AND EXISTS (SELECT 1 FROM wr_perm cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'u1', 'o1', 'u2'],
  )

  // R12 P1-1: Outer MULTI-INDEX OR scan loop with flattened EXISTS (uncorrelated -> zeroTolerance, correlated -> ratcheted)
  db.exec(`
    CREATE INDEX idx_member_role ON member(role);
    CREATE TABLE profile_org (user_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, label TEXT NOT NULL);
    CREATE INDEX idx_profile_org_org ON profile_org(org_id);
  `)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE (m.org_id = ? OR m.role = 'admin')
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'u1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE (m.org_id = ? OR m.role = 'admin')
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = m.user_id)
     LIMIT 1001`,
    ['o1', 'o2'],
  )

  // R12 P1-2: Flattened EXISTS inside RIGHT JOIN (uncorrelated -> zeroTolerance, correlated -> ratcheted)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM (SELECT user_id, label FROM profile_org WHERE org_id = ?) p
     RIGHT JOIN member m ON m.org_id = ? AND m.user_id = p.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'o1', 'o1', 'u1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM (SELECT user_id, label FROM profile_org WHERE org_id = ?) p
     RIGHT JOIN member m ON m.org_id = ? AND m.user_id = p.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = m.user_id)
     LIMIT 1001`,
    ['o1', 'o1', 'o1', 'o2'],
  )

  // R12 P1-3: Inner MULTI-INDEX OR flattened EXISTS (uncorrelated, branch-correlated, body-correlated) + INNER JOIN guard
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? OR cm.role = 'admin')
     LIMIT 1001`,
    ['o1', 'o2'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? OR cm.role = m.role)
     LIMIT 1001`,
    ['o1', 'o2'],
  )

  assertNoExistsRisk(
    db,
    `SELECT m.user_id, cm.user_id
     FROM member m
     INNER JOIN member cm ON (cm.org_id = ? OR cm.role = 'admin')
     WHERE m.org_id = ?
     LIMIT 1001`,
    ['o2', 'o1'],
  )

  // R13 P0-1 & P1-1: MULTI-INDEX OR with unique SeekRowid/UNIQUE branches and WITHOUT ROWID tables
  db.exec(`
    CREATE TABLE target_u (
      id INTEGER PRIMARY KEY,
      label TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE
    );
    CREATE INDEX idx_target_u_label ON target_u(label);
    CREATE TABLE wr_or (
      k1 TEXT PRIMARY KEY,
      a TEXT NOT NULL,
      b TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX idx_wr_or_a ON wr_or(a);
    CREATE INDEX idx_wr_or_b ON wr_or(b);
    CREATE TABLE rj_a (id TEXT PRIMARY KEY, k TEXT);
    CREATE TABLE rj_b (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, k TEXT UNIQUE);
    CREATE INDEX idx_rj_b_org ON rj_b(org_id);
    CREATE TABLE rj_c (id TEXT PRIMARY KEY, k TEXT);
    CREATE INDEX idx_rj_c_k ON rj_c(k);
  `)
  assertCorrelatedSemiJoin(
    db,
    `SELECT it.id, p.label
     FROM item it
     LEFT JOIN profile p ON p.user_id = it.room_id
     WHERE it.room_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.label = ? OR t.id = it.ref_id)
     LIMIT 1001`,
    ['r1', 'lbl'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.id = ? OR t.code = ?)
     LIMIT 1001`,
    ['o1', 1, 'c1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE m.org_id = ?
       AND EXISTS (SELECT 1 FROM wr_or w WHERE w.a = ? OR w.b = ?)
     LIMIT 1001`,
    ['o1', 'x', 'y'],
  )

  // R13 P1-2: RIGHT JOIN with PK left arm + non-unique right arm must detect uncorrelated EXISTS
  assertUncorrelatedSemiJoin(
    db,
    `SELECT a.id, b.id
     FROM (SELECT id, k FROM rj_a WHERE id = ?) a
     RIGHT JOIN rj_b b ON b.k = a.k
     WHERE b.org_id = ?
       AND EXISTS (SELECT 1 FROM rj_c c WHERE c.k = ?)
     LIMIT 50`,
    ['a1', 'o1', 'k1'],
  )

  // R14 P0 & P1: MULTI-INDEX OR branches with correlated SeekRowid IN (...) and uncorrelated constant IN (...)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.id IN (e.seq, 42) OR t.label = ?)
     ORDER BY e.seq LIMIT 20`,
    ['r1', 'lbl'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.label IN ('l1', 'l2') OR t.id = 42)
     ORDER BY e.seq LIMIT 20`,
    ['r1'],
  )

  // R15 P0-1: Correlated outer-column guard on a MULTI-INDEX OR EXISTS branch (branch 1 and branch 0)
  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.label = ? OR (t.code = ? AND e.seq > 5))
     LIMIT 1001`,
    ['r1', 'lbl', 'c1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM target_u t WHERE (t.label = ? AND e.seq > 5) OR t.code = ?)
     LIMIT 1001`,
    ['r1', 'lbl', 'c1'],
  )

  // R15 P1-1: Outer MULTI-INDEX OR containing nested MULTI-INDEX OR EXISTS or inline UNION coroutine + uncorrelated EXISTS
  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE (m.org_id = ? OR m.role = 'admin')
       AND EXISTS (SELECT 1 FROM target_u t WHERE t.label = ? OR t.code = ?)
     LIMIT 1001`,
    ['o1', 'lbl', 'c1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT m.user_id, p.label
     FROM member m
     LEFT JOIN profile p ON p.user_id = m.user_id
     WHERE (m.org_id = ? OR m.role = 'admin')
       AND m.user_id IN (SELECT t.id FROM tag t WHERE t.grp = m.role UNION SELECT 'u0')
       AND EXISTS (SELECT 1 FROM member cm WHERE cm.org_id = ? AND cm.user_id = ?)
     LIMIT 1001`,
    ['o1', 'o1', 'u1'],
  )

  // R16 P0-1: Correlated NOT IN (...) inside EXISTS body (literal list + correlated subquery) and MULTI-INDEX OR branch guard
  db.exec(`
    CREATE TABLE entry_tags (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, tags TEXT NOT NULL);
    CREATE INDEX idx_entry_tags_room ON entry_tags(room_id);
    CREATE TABLE tag_pk (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
  `)

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (f.kind = 'x' OR e.seq NOT IN (1, 2, 3, 4))
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id
     FROM entry e
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = ?
           AND (f.kind = 'x' OR 'pin' NOT IN (SELECT t.id FROM tag t WHERE t.grp = e.id))
       )`,
    ['r1', 'a1'],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM target_u t
         WHERE (t.label = ? AND e.seq NOT IN (1, 2, 3, 4)) OR t.code = ?
       )
     LIMIT 50`,
    ['r1', 'l1', 'c1'],
  )

  // R16 P1-1: Flattened semi-join EXISTS nested under json_each (VNext) or constant coroutine (Goto -> Yield) inside outer scan
  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, j.value, p.label
     FROM entry_tags e
     JOIN json_each(e.tags) j
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = ?)
     LIMIT 50`,
    ['r1', 'a1', 'e1'],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, v.x, p.label
     FROM entry e
     JOIN (SELECT 1 AS x UNION ALL SELECT 2) v
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (SELECT 1 FROM flag f WHERE f.actor_id = ? AND f.entry_id = ?)
     LIMIT 50`,
    ['r1', 'a1', 'e1'],
  )

  // R16 P1-2: Uncorrelated pre-probe NOT IN (constant list or PK subquery) in CASE / MULTI-INDEX OR stays zeroTolerance: true,
  // while correlated CASE WHEN e.seq NOT IN (SELECT id FROM tag_pk) stays correlated (zeroTolerance: false)
  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = (CASE WHEN ? NOT IN (1, 2, 3, 4) THEN 'a1' ELSE 'a2' END)
       )
     LIMIT 50`,
    ['r1', 99],
  )

  assertUncorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = (CASE WHEN ? NOT IN (SELECT g.id FROM tag_pk g) THEN 'a1' ELSE 'a2' END)
       )
     LIMIT 50`,
    ['r1', 99],
  )

  assertCorrelatedSemiJoin(
    db,
    `SELECT e.id, p.label
     FROM entry e
     LEFT JOIN profile p ON p.user_id = e.id
     WHERE e.room_id = ?
       AND EXISTS (
         SELECT 1 FROM flag f
         WHERE f.actor_id = (CASE WHEN e.seq NOT IN (SELECT g.id FROM tag_pk g) THEN 'a1' ELSE 'a2' END)
       )
     LIMIT 50`,
    ['r1'],
  )
})
