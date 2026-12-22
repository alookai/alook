import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import {
  CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
  analyzeQuery,
  buildReport,
  evaluateCorrelatedExistsRatchet,
  loadCorrelatedExistsRatchet,
  markdownReport,
  openMigratedDatabase,
} from '../lib.mjs'
import { alookConfig } from '../config.mjs'

const repoRoot = alookConfig.root
const repoRatchetPath = resolve(alookConfig.root, alookConfig.ratchets.correlatedExistsPath)
const migratedDatabase = root => openMigratedDatabase(resolve(root, alookConfig.migrationsDir), {
  root,
  sqliteResolveFrom: alookConfig.sqlite.resolveFrom,
})

const R1_GROUPED_MENTIONS_PASSIVE_SQL = `
  SELECT c.id,
    COALESCE(MAX(CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) THEN m.created_at ELSE NULL END), MAX(m.created_at)),
    MAX(m.seq),
    COALESCE(SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) THEN 1 ELSE 0 END), 0)
  FROM community_channel c
  LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
  CROSS JOIN community_message m
  WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
    AND m.channel_id = c.id AND m.deleted_at IS NULL AND m.author_id <> ?
    AND m.seq > COALESCE(rs.read_seq, 0)
  GROUP BY c.id
`
const R1_GROUPED_PARAMS = ['u1', 'u1', 'u1', '["c1"]', 'u1']

const R1_RANGE_NO_LIMIT_SQL = `
  SELECT m.id, CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) THEN 1 ELSE 0 END
  FROM community_message m
  WHERE m.channel_id = ? AND m.seq > ?
`
const R1_RANGE_PARAMS = ['u1', 'c1', 0]

const SAFE_PK_EXISTS_SQL = `
  SELECT m.id, EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id)
  FROM community_message m
  WHERE m.id = ?
`
const SAFE_PK_PARAMS = ['u1', 'm1']

test('PR #2005 R1 regression: flags correlated EXISTS inside grouped and non-grouped unbounded range/aggregate/table scans', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // 1. PR #2005 R1 grouped mentions-passive (2 correlated EXISTS projections inside GROUP BY over seq > ?)
  const grouped = analyzeQuery(db, R1_GROUPED_MENTIONS_PASSIVE_SQL, R1_GROUPED_PARAMS)
  assert.equal(grouped.error, undefined)
  assert.deepEqual(grouped.scans, [])
  assert.deepEqual(grouped.unscopedSearches, [])
  assert.equal(grouped.correlatedExistsRisks.length, 2)
  assert.equal(grouped.correlatedExistsRisks.every(r =>
    r.kind === 'correlated-exists-in-scan'
    && r.table === 'community_message'
    && r.accessKind === 'range-aggregate-scan'
    && r.subqueryTables.includes('community_mention'),
  ), true)

  // 2. Non-grouped range scan without LIMIT, with LIMIT -1, with large LIMIT 500, and with BETWEEN
  const rangeNoLimit = analyzeQuery(db, R1_RANGE_NO_LIMIT_SQL, R1_RANGE_PARAMS)
  assert.equal(rangeNoLimit.error, undefined)
  assert.equal(rangeNoLimit.correlatedExistsRisks.length, 1)
  assert.equal(rangeNoLimit.correlatedExistsRisks[0].accessKind, 'range-scan')

  const rangeNegLimit = analyzeQuery(db, `${R1_RANGE_NO_LIMIT_SQL} LIMIT -1`, R1_RANGE_PARAMS)
  assert.equal(rangeNegLimit.correlatedExistsRisks.length, 1)

  const rangeLargeLimit = analyzeQuery(db, `${R1_RANGE_NO_LIMIT_SQL} LIMIT ?`, [...R1_RANGE_PARAMS, 500])
  assert.equal(rangeLargeLimit.correlatedExistsRisks.length, 1)

  const rangeBetween = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id)
     FROM community_message m WHERE m.channel_id = ? AND m.seq BETWEEN ? AND ?`,
    ['u1', 'c1', 10, 500],
  )
  assert.equal(rangeBetween.correlatedExistsRisks.length, 1)
  assert.equal(rangeBetween.correlatedExistsRisks[0].accessKind, 'range-scan')

  // 3. GROUP BY with outer LIMIT 1 still aggregates all unread rows before LIMIT applies
  const groupedLimit1 = analyzeQuery(
    db,
    `SELECT m.channel_id, SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) THEN 1 ELSE 0 END)
     FROM community_message m WHERE m.channel_id = ? AND m.seq > ? GROUP BY m.channel_id LIMIT 1`,
    ['u1', 'c1', 0],
  )
  assert.equal(groupedLimit1.correlatedExistsRisks.length, 1)
  assert.equal(groupedLimit1.correlatedExistsRisks[0].accessKind, 'range-aggregate-scan')

  // 4. USE TEMP B-TREE FOR GROUP BY (both pre-sorter WHERE EXISTS and post-sorter SELECT SUM CASE EXISTS)
  const tempGroupPostSorter = analyzeQuery(
    db,
    `SELECT m.channel_id, COUNT(*),
       SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND cm.kind = ?) THEN 1 ELSE 0 END)
     FROM community_channel c
     LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
     LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
     CROSS JOIN community_message m
     WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND m.author_id <> ?
       AND (
         (rs.read_message_id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.read_seq, 0))
         OR (rs.read_message_id IS NULL AND m.channel_id = c.id AND m.created_at > COALESCE(sm.joined_at, ?))
       )
     GROUP BY m.channel_id`,
    ['u1', 'mention', 'u1', 'u1', '["c1"]', 'u1', ''],
  )
  assert.equal(tempGroupPostSorter.correlatedExistsRisks.length, 1)
  assert.equal(tempGroupPostSorter.correlatedExistsRisks[0].accessKind, 'range-aggregate-scan')

  const tempGroupPreSorter = analyzeQuery(
    db,
    `SELECT c.server_id, c.id, COUNT(*), MAX(m.seq)
     FROM community_mention cm
     INNER JOIN community_message m ON m.id = cm.message_id
     INNER JOIN community_channel c ON c.id = m.channel_id
     WHERE cm.user_id = ? AND cm.read = 0 AND cm.kind = ?
       AND (CASE WHEN c.type = ? THEN EXISTS (SELECT 1 FROM community_channel_member mem WHERE mem.channel_id = c.id AND mem.user_id = ? AND mem.relation = ?) ELSE 1 END)
     GROUP BY c.server_id, c.id`,
    ['u1', 'mention', 'dm', 'u1', 'access'],
  )
  assert.equal(tempGroupPreSorter.correlatedExistsRisks.length, 1)
  assert.equal(tempGroupPreSorter.correlatedExistsRisks[0].accessKind, 'aggregate-scan')

  // 5. Ungrouped aggregate scan and full table SCAN
  const ungroupedAgg = analyzeQuery(
    db,
    `SELECT SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) THEN 1 ELSE 0 END)
     FROM community_message m WHERE m.channel_id = ?`,
    ['u1', 'c1'],
  )
  assert.equal(ungroupedAgg.correlatedExistsRisks.length, 1)
  assert.equal(ungroupedAgg.correlatedExistsRisks[0].accessKind, 'aggregate-scan')

  const fullTableScan = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id) FROM community_message m`,
    ['u1'],
  )
  assert.equal(fullTableScan.correlatedExistsRisks.length, 1)
  assert.equal(fullTableScan.correlatedExistsRisks[0].accessKind, 'table-scan')

  // 6. P1-1 regression: WHERE ... NOT EXISTS(...) LIMIT 1 and WHERE ... (a OR EXISTS(...)) LIMIT 20
  //    skip DecrJumpZero when the correlated EXISTS filters out rows, so LIMIT does NOT bound probes.
  const whereNotExistsLimit1 = analyzeQuery(
    db,
    `SELECT m.id
     FROM community_message m
     WHERE m.channel_id = ? AND m.seq > ?
       AND NOT EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     LIMIT 1`,
    ['c1', 0, 'u1'],
  )
  assert.equal(whereNotExistsLimit1.error, undefined)
  assert.equal(whereNotExistsLimit1.correlatedExistsRisks.length, 1)
  assert.equal(whereNotExistsLimit1.correlatedExistsRisks[0].accessKind, 'range-scan')

  const whereOrExistsLimit20 = analyzeQuery(
    db,
    `SELECT m.id
     FROM community_message m
     WHERE m.channel_id = ? AND m.seq > ?
       AND (m.author_id = ? OR EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id))
     LIMIT 20`,
    ['c1', 0, 'a1', 'u1'],
  )
  assert.equal(whereOrExistsLimit20.error, undefined)
  assert.equal(whereOrExistsLimit20.correlatedExistsRisks.length, 1)
  assert.equal(whereOrExistsLimit20.correlatedExistsRisks[0].accessKind, 'range-scan')

  // 7. P1-2 regression: non-unique equality partition scan without GROUP BY (unbounded and LIMIT 500)
  const partitionUnbounded = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.channel_id = ? AND m.deleted_at IS NULL`,
    ['u1', 'c1'],
  )
  assert.equal(partitionUnbounded.error, undefined)
  assert.equal(partitionUnbounded.correlatedExistsRisks.length, 1)
  assert.equal(partitionUnbounded.correlatedExistsRisks[0].accessKind, 'partition-scan')

  const partitionLargeLimit = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.channel_id = ? AND m.deleted_at IS NULL
     ORDER BY m.seq DESC LIMIT 500`,
    ['u1', 'c1'],
  )
  assert.equal(partitionLargeLimit.error, undefined)
  assert.equal(partitionLargeLimit.correlatedExistsRisks.length, 1)
  assert.equal(partitionLargeLimit.correlatedExistsRisks[0].accessKind, 'partition-scan')

  // 8. P2-1 regression: materialized CTE fed by unbounded scan executes correlated EXISTS over ephemeral rows
  const materializedCte = analyzeQuery(
    db,
    `WITH unread AS MATERIALIZED (
       SELECT id FROM community_message WHERE channel_id = ? AND seq > ?
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM unread u`,
    ['c1', 0, 'u1'],
  )
  assert.equal(materializedCte.error, undefined)
  assert.equal(materializedCte.correlatedExistsRisks.length, 1)
  assert.equal(materializedCte.correlatedExistsRisks[0].accessKind, 'materialized-scan')
  assert.equal(materializedCte.correlatedExistsRisks[0].table, 'community_message')

  // 9. Post-CI P1-1 regression: filtered extremum (MAX/MIN) with NOT EXISTS or (a OR EXISTS) can walk O(N) rows
  const maxWhereNotExists = analyzeQuery(
    db,
    `SELECT MAX(m.seq)
     FROM community_message m
     WHERE m.channel_id = ?
       AND NOT EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)`,
    ['c1', 'u1'],
  )
  assert.equal(maxWhereNotExists.error, undefined)
  assert.equal(maxWhereNotExists.correlatedExistsRisks.length, 1)
  assert.equal(maxWhereNotExists.correlatedExistsRisks[0].table, 'community_message')

  const maxWhereOrExists = analyzeQuery(
    db,
    `SELECT MAX(m.seq)
     FROM community_message m
     WHERE m.channel_id = ?
       AND (m.author_id = ? OR EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id))`,
    ['c1', 'a1', 'u1'],
  )
  assert.equal(maxWhereOrExists.error, undefined)
  assert.equal(maxWhereOrExists.correlatedExistsRisks.length, 1)
  assert.equal(maxWhereOrExists.correlatedExistsRisks[0].table, 'community_message')

  // 10. Post-CI P1-2 regression: non-materialized coroutine CTEs and derived subqueries (DISTINCT / ORDER BY / GROUP BY / nested)
  const cteDistinctCoro = analyzeQuery(
    db,
    `WITH distinct_msgs AS (
       SELECT DISTINCT m.id, m.channel_id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM distinct_msgs d`,
    ['c1', 'u1'],
  )
  assert.equal(cteDistinctCoro.error, undefined)
  assert.equal(cteDistinctCoro.correlatedExistsRisks.length, 1)
  assert.equal(cteDistinctCoro.correlatedExistsRisks[0].table, 'community_message')

  const derivedOrderByCoro = analyzeQuery(
    db,
    `SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM (
       SELECT m.id, m.created_at FROM community_message m WHERE m.channel_id = ? ORDER BY m.created_at DESC
     ) d`,
    ['u1', 'c1'],
  )
  assert.equal(derivedOrderByCoro.error, undefined)
  assert.equal(derivedOrderByCoro.correlatedExistsRisks.length, 1)
  assert.equal(derivedOrderByCoro.correlatedExistsRisks[0].table, 'community_message')

  const derivedSorterOrderByCoro = analyzeQuery(
    db,
    `SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM (
       SELECT m.id, m.content FROM community_message m WHERE m.channel_id = ? ORDER BY m.content
     ) d`,
    ['u1', 'c1'],
  )
  assert.equal(derivedSorterOrderByCoro.error, undefined)
  assert.equal(derivedSorterOrderByCoro.correlatedExistsRisks.length, 1)
  assert.equal(derivedSorterOrderByCoro.correlatedExistsRisks[0].table, 'community_message')

  const cteGroupByCoro = analyzeQuery(
    db,
    `WITH grouped AS (
       SELECT m.author_id, MAX(m.id) AS last_id FROM community_message m WHERE m.channel_id = ? GROUP BY m.author_id
     )
     SELECT g.author_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = g.last_id)
     FROM grouped g`,
    ['c1', 'u1'],
  )
  assert.equal(cteGroupByCoro.error, undefined)
  assert.equal(cteGroupByCoro.correlatedExistsRisks.length, 1)
  assert.equal(cteGroupByCoro.correlatedExistsRisks[0].table, 'community_message')

  const nestedCteCoro = analyzeQuery(
    db,
    `WITH a AS (
       SELECT DISTINCT m.id, m.channel_id FROM community_message m WHERE m.channel_id = ?
     ), b AS (
       SELECT DISTINCT a.id FROM a
     )
     SELECT b.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = b.id)
     FROM b`,
    ['c1', 'u1'],
  )
  assert.equal(nestedCteCoro.error, undefined)
  assert.equal(nestedCteCoro.correlatedExistsRisks.length, 1)
  assert.equal(nestedCteCoro.correlatedExistsRisks[0].table, 'community_message')

  const coroConsumerNotExistsLimit10 = analyzeQuery(
    db,
    `WITH distinct_msgs AS (
       SELECT DISTINCT m.id, m.channel_id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT d.id
     FROM distinct_msgs d
     WHERE NOT EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     LIMIT 10`,
    ['c1', 'u1'],
  )
  assert.equal(coroConsumerNotExistsLimit10.error, undefined)
  assert.equal(coroConsumerNotExistsLimit10.correlatedExistsRisks.length, 1)

  // 11. Post-CI P2-1 regression: aggregate-less GROUP BY (index-ordered & sorter) and GROUP BY ... HAVING EXISTS
  const aggLessGroupByIndex = analyzeQuery(
    db,
    `SELECT m.channel_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.channel_id = ?
     GROUP BY m.seq`,
    ['u1', 'c1'],
  )
  assert.equal(aggLessGroupByIndex.error, undefined)
  assert.equal(aggLessGroupByIndex.correlatedExistsRisks.length, 1)
  assert.equal(aggLessGroupByIndex.correlatedExistsRisks[0].table, 'community_message')

  const aggLessGroupBySorter = analyzeQuery(
    db,
    `SELECT m.author_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.channel_id = ?
     GROUP BY m.author_id`,
    ['u1', 'c1'],
  )
  assert.equal(aggLessGroupBySorter.error, undefined)
  assert.equal(aggLessGroupBySorter.correlatedExistsRisks.length, 1)
  assert.equal(aggLessGroupBySorter.correlatedExistsRisks[0].table, 'community_message')

  const groupByHavingSorter = analyzeQuery(
    db,
    `SELECT m.author_id, COUNT(*)
     FROM community_message m
     WHERE m.channel_id = ?
     GROUP BY m.author_id
     HAVING EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)`,
    ['c1', 'u1'],
  )
  assert.equal(groupByHavingSorter.error, undefined)
  assert.equal(groupByHavingSorter.correlatedExistsRisks.length, 1)
  assert.equal(groupByHavingSorter.correlatedExistsRisks[0].table, 'community_message')

  const groupByHavingIndex = analyzeQuery(
    db,
    `SELECT m.seq, COUNT(*)
     FROM community_message m
     WHERE m.channel_id = ?
     GROUP BY m.seq
     HAVING EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)`,
    ['c1', 'u1'],
  )
  assert.equal(groupByHavingIndex.error, undefined)
  assert.equal(groupByHavingIndex.correlatedExistsRisks.length, 1)
  assert.equal(groupByHavingIndex.correlatedExistsRisks[0].table, 'community_message')

  const groupByHavingLimit10 = analyzeQuery(
    db,
    `SELECT m.author_id, COUNT(*)
     FROM community_message m
     WHERE m.channel_id = ?
     GROUP BY m.author_id
     HAVING EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     LIMIT 10`,
    ['c1', 'u1'],
  )
  assert.equal(groupByHavingLimit10.error, undefined)
  assert.equal(groupByHavingLimit10.correlatedExistsRisks.length, 1)

  // 12. Blind-review P1-1 regression: OpenDup (multi-ref materialized CTE) & OpenAutoindex (auto-indexed CTE join)
  const openDupMaterializedCte = analyzeQuery(
    db,
    `WITH cte AS MATERIALIZED (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT id, 0 AS flag FROM cte WHERE id = ?
     UNION ALL
     SELECT id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = cte.id) FROM cte`,
    ['c1', 'm1', 'u1'],
  )
  assert.equal(openDupMaterializedCte.error, undefined)
  assert.equal(openDupMaterializedCte.correlatedExistsRisks.length, 1)
  assert.equal(openDupMaterializedCte.correlatedExistsRisks[0].table, 'community_message')

  const openAutoindexCte = analyzeQuery(
    db,
    `WITH cte AS MATERIALIZED (
       SELECT m.id, m.author_id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT u.id, cte.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = cte.id)
     FROM user u
     JOIN cte ON cte.author_id = u.id
     WHERE u.id IN ('u1', 'u2')`,
    ['c1', 'u1'],
  )
  assert.equal(openAutoindexCte.error, undefined)
  assert.equal(openAutoindexCte.correlatedExistsRisks.length, 1)
  assert.equal(openAutoindexCte.correlatedExistsRisks[0].table, 'community_message')

  // 13. Blind-review P1-2 regression: compound merge coroutines (UNION / UNION ALL ORDER BY / INTERSECT / EXCEPT) & WITH RECURSIVE
  const unionMergeCoro = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(unionMergeCoro.error, undefined)
  assert.equal(unionMergeCoro.correlatedExistsRisks.length, 1)
  assert.equal(unionMergeCoro.correlatedExistsRisks[0].table, 'community_message')

  const unionAllOrderByMergeCoro = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION ALL
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       ORDER BY 1
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(unionAllOrderByMergeCoro.error, undefined)
  assert.equal(unionAllOrderByMergeCoro.correlatedExistsRisks.length, 1)
  assert.equal(unionAllOrderByMergeCoro.correlatedExistsRisks[0].table, 'community_message')

  const intersectMergeCoro = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       INTERSECT
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(intersectMergeCoro.error, undefined)
  assert.equal(intersectMergeCoro.correlatedExistsRisks.length, 1)
  assert.equal(intersectMergeCoro.correlatedExistsRisks[0].table, 'community_message')

  const exceptMergeCoro = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       EXCEPT
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(exceptMergeCoro.error, undefined)
  assert.equal(exceptMergeCoro.correlatedExistsRisks.length, 1)
  assert.equal(exceptMergeCoro.correlatedExistsRisks[0].table, 'community_message')

  const recursiveCteCoro = analyzeQuery(
    db,
    `WITH RECURSIVE r(id, depth) AS (
       SELECT m.id, 0 FROM community_message m WHERE m.channel_id = ?
       UNION ALL
       SELECT r.id, r.depth + 1 FROM r WHERE r.depth < 1
     )
     SELECT r.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = r.id)
     FROM r`,
    ['c1', 'u1'],
  )
  assert.equal(recursiveCteCoro.error, undefined)
  assert.equal(recursiveCteCoro.correlatedExistsRisks.length, 1)
  assert.equal(recursiveCteCoro.correlatedExistsRisks[0].table, 'community_message')

  // 14. Blind-review P1-3 regression: nullable UNIQUE index with IS ? (null) or IS NULL can match O(N) rows
  const nullableUniqueIsParam = analyzeQuery(
    db,
    `SELECT b.user_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = b.user_id)
     FROM user_billing b
     WHERE b.subscription_id IS ?`,
    [null],
  )
  assert.equal(nullableUniqueIsParam.error, undefined)
  assert.equal(nullableUniqueIsParam.correlatedExistsRisks.length, 1)
  assert.equal(nullableUniqueIsParam.correlatedExistsRisks[0].table, 'user_billing')

  const nullableUniqueIsNull = analyzeQuery(
    db,
    `SELECT b.user_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = b.user_id)
     FROM user_billing b
     WHERE b.subscription_id IS NULL`,
    [],
  )
  assert.equal(nullableUniqueIsNull.error, undefined)
  assert.equal(nullableUniqueIsNull.correlatedExistsRisks.length, 1)
  assert.equal(nullableUniqueIsNull.correlatedExistsRisks[0].table, 'user_billing')

  // 15. Blind-review P2-1 regression: correlated EXISTS containing GROUP BY uses Gosub abort-flag DecrJumpZero
  const existsWithGroupBy = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id GROUP BY cm.kind)
     FROM community_message m
     WHERE m.channel_id = ? AND m.seq > ?`,
    ['u1', 'c1', 0],
  )
  assert.equal(existsWithGroupBy.error, undefined)
  assert.equal(existsWithGroupBy.correlatedExistsRisks.length, 1)
  assert.equal(existsWithGroupBy.correlatedExistsRisks[0].table, 'community_message')

  // 16. Blind-review R2 P1-1 regression: forward jumps bypassing String8 literal or Variable+IsNull guard on nullable UNIQUE
  const bypassedCaseLiteralIs = analyzeQuery(
    db,
    `SELECT b.user_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = b.user_id)
     FROM user_billing b
     WHERE b.subscription_id IS (CASE WHEN ? = 1 THEN NULL ELSE 'sub_1' END)`,
    [1],
  )
  assert.equal(bypassedCaseLiteralIs.error, undefined)
  assert.equal(bypassedCaseLiteralIs.correlatedExistsRisks.length, 1)
  assert.equal(bypassedCaseLiteralIs.correlatedExistsRisks[0].table, 'user_billing')

  const bypassedOrIsNull = analyzeQuery(
    db,
    `SELECT u.id, b.user_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = b.user_id)
     FROM user u
     JOIN user_billing b ON b.subscription_id IS :p1
     WHERE u.id = :p2 AND (u.name = 'x' OR COALESCE(:p1, :p1) IS NOT NULL)`,
    [{ p1: null, p2: 'u1' }],
  )
  assert.equal(bypassedOrIsNull.error, undefined)
  assert.equal(bypassedOrIsNull.correlatedExistsRisks.length, 1)
  assert.equal(bypassedOrIsNull.correlatedExistsRisks[0].table, 'user_billing')

  // 17. Blind-review R2 P1-2 regression: materialized merge compound CTEs (UNION self-join & MATERIALIZED UNION)
  const unionSelfJoin = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT a.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = a.id)
     FROM u a
     JOIN u b ON b.id = a.id`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(unionSelfJoin.error, undefined)
  assert.equal(unionSelfJoin.correlatedExistsRisks.length, 1)
  assert.equal(unionSelfJoin.correlatedExistsRisks[0].table, 'community_message')

  const materializedUnionCte = analyzeQuery(
    db,
    `WITH u AS MATERIALIZED (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(materializedUnionCte.error, undefined)
  assert.equal(materializedUnionCte.correlatedExistsRisks.length, 1)
  assert.equal(materializedUnionCte.correlatedExistsRisks[0].table, 'community_message')
})

test('safe queries with PK/unique lookups, small streaming LIMIT, non-correlated EXISTS, and WHERE semi-join do not false-positive', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // 1. Single-row PK point lookup
  const pkLookup = analyzeQuery(db, SAFE_PK_EXISTS_SQL, SAFE_PK_PARAMS)
  assert.equal(pkLookup.error, undefined)
  assert.deepEqual(pkLookup.correlatedExistsRisks, [])

  // 2. Composite unique-index point lookup
  const uniqueLookup = analyzeQuery(
    db,
    `SELECT rs.account_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = rs.account_id AND cm.message_id = rs.read_message_id)
     FROM account_channel_cursor rs WHERE rs.account_id = ? AND rs.channel_id = ?`,
    ['u1', 'c1'],
  )
  assert.equal(uniqueLookup.error, undefined)
  assert.deepEqual(uniqueLookup.correlatedExistsRisks, [])

  // 3. json_each -> PK point-lookup batch (resolveNotificationEligibilityForUsers pattern)
  const batchPkLookup = analyzeQuery(
    db,
    `SELECT u.id, EXISTS(SELECT 1 FROM community_mention WHERE user_id = u.id AND message_id = m.id)
     FROM user u
     INNER JOIN community_message m ON m.id = ?
     INNER JOIN community_channel c ON c.id = m.channel_id
     LEFT JOIN account_channel_cursor rs ON rs.account_id = u.id AND rs.channel_id = m.channel_id
     WHERE u.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
    ['m1', '["u1","u2"]'],
  )
  assert.equal(batchPkLookup.error, undefined)
  assert.deepEqual(batchPkLookup.correlatedExistsRisks, [])

  // 4. Range scan bounded by small positive streaming LIMIT (LIMIT 1 and LIMIT 20)
  const limit1 = analyzeQuery(db, `${R1_RANGE_NO_LIMIT_SQL} LIMIT 1`, R1_RANGE_PARAMS)
  assert.equal(limit1.error, undefined)
  assert.deepEqual(limit1.correlatedExistsRisks, [])

  const limit20 = analyzeQuery(db, `${R1_RANGE_NO_LIMIT_SQL} LIMIT ?`, [...R1_RANGE_PARAMS, 20])
  assert.equal(limit20.error, undefined)
  assert.deepEqual(limit20.correlatedExistsRisks, [])

  // 4b. Non-unique partition equality scan bounded by small streaming LIMIT 20 (no bypassing WHERE filter after EXISTS)
  const partitionLimit20 = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.channel_id = ? AND m.deleted_at IS NULL
     ORDER BY m.seq DESC LIMIT 20`,
    ['u1', 'c1'],
  )
  assert.equal(partitionLimit20.error, undefined)
  assert.deepEqual(partitionLimit20.correlatedExistsRisks, [])

  // 4c. Materialized CTE whose feeder itself is bounded by small streaming LIMIT 10
  const boundedMaterializedCte = analyzeQuery(
    db,
    `WITH top_unread AS MATERIALIZED (
       SELECT id FROM community_message WHERE channel_id = ? AND seq > ? ORDER BY seq DESC LIMIT 10
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM top_unread u`,
    ['c1', 0, 'u1'],
  )
  assert.equal(boundedMaterializedCte.error, undefined)
  assert.deepEqual(boundedMaterializedCte.correlatedExistsRisks, [])

  // 5. Non-correlated EXISTS (Once-guarded) inside an unbounded range scan
  const nonCorrelated = analyzeQuery(
    db,
    `SELECT m.id, CASE WHEN EXISTS(SELECT 1 FROM community_mention WHERE user_id = ?) THEN 1 ELSE 0 END
     FROM community_message m WHERE m.channel_id = ? AND m.seq > ?`,
    ['u1', 'c1', 0],
  )
  assert.equal(nonCorrelated.error, undefined)
  assert.deepEqual(nonCorrelated.correlatedExistsRisks, [])

  // 6. Regular INNER JOIN on community_mention (not EXISTS) does not false-positive
  const regularInnerJoin = analyzeQuery(
    db,
    `SELECT m.id
     FROM community_message m
     INNER JOIN community_mention cm ON cm.message_id = m.id AND cm.user_id = ?
     WHERE m.channel_id = ?
     ORDER BY m.seq DESC LIMIT 50`,
    ['u1', 'c1'],
  )
  assert.equal(regularInnerJoin.error, undefined)
  assert.deepEqual(regularInnerJoin.correlatedExistsRisks, [])

  // 7. Safe extremum queries (plain MAX(seq) and MAX(seq) with post-AggFinal SELECT EXISTS)
  const safeMax = analyzeQuery(
    db,
    `SELECT MAX(seq) FROM community_message WHERE channel_id = ?`,
    ['c1'],
  )
  assert.equal(safeMax.error, undefined)
  assert.deepEqual(safeMax.correlatedExistsRisks, [])

  const safeMaxWithSelectExists = analyzeQuery(
    db,
    `SELECT MAX(m.seq), EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m WHERE m.channel_id = ?`,
    ['u1', 'c1'],
  )
  assert.equal(safeMaxWithSelectExists.error, undefined)
  assert.deepEqual(safeMaxWithSelectExists.correlatedExistsRisks, [])

  // 8. Safe bounded coroutine CTEs / derived subqueries (producer LIMIT 10 or consumer LIMIT 10)
  const coroDistinctProducerLimit10 = analyzeQuery(
    db,
    `WITH distinct_msgs AS (
       SELECT DISTINCT m.id, m.channel_id FROM community_message m WHERE m.channel_id = ? LIMIT 10
     )
     SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM distinct_msgs d`,
    ['c1', 'u1'],
  )
  assert.equal(coroDistinctProducerLimit10.error, undefined)
  assert.deepEqual(coroDistinctProducerLimit10.correlatedExistsRisks, [])

  const coroDistinctConsumerLimit10 = analyzeQuery(
    db,
    `WITH distinct_msgs AS (
       SELECT DISTINCT m.id, m.channel_id FROM community_message m WHERE m.channel_id = ?
     )
     SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM distinct_msgs d
     LIMIT 10`,
    ['c1', 'u1'],
  )
  assert.equal(coroDistinctConsumerLimit10.error, undefined)
  assert.deepEqual(coroDistinctConsumerLimit10.correlatedExistsRisks, [])

  const coroOrderByProducerLimit10 = analyzeQuery(
    db,
    `SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM (
       SELECT m.id, m.created_at FROM community_message m WHERE m.channel_id = ? ORDER BY m.created_at DESC LIMIT 10
     ) d`,
    ['u1', 'c1'],
  )
  assert.equal(coroOrderByProducerLimit10.error, undefined)
  assert.deepEqual(coroOrderByProducerLimit10.correlatedExistsRisks, [])

  const coroTopNOrderByLimit10 = analyzeQuery(
    db,
    `SELECT d.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = d.id)
     FROM (
       SELECT m.id, m.content FROM community_message m WHERE m.channel_id = ? ORDER BY m.content LIMIT 10
     ) d`,
    ['u1', 'c1'],
  )
  assert.equal(coroTopNOrderByLimit10.error, undefined)
  assert.deepEqual(coroTopNOrderByLimit10.correlatedExistsRisks, [])

  const coroGroupByLimit10 = analyzeQuery(
    db,
    `WITH grouped AS (
       SELECT m.author_id, MAX(m.id) AS last_id FROM community_message m WHERE m.channel_id = ? GROUP BY m.author_id LIMIT 10
     )
     SELECT g.author_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = g.last_id)
     FROM grouped g`,
    ['c1', 'u1'],
  )
  assert.equal(coroGroupByLimit10.error, undefined)
  assert.deepEqual(coroGroupByLimit10.correlatedExistsRisks, [])

  // 9. Safe ungrouped HAVING EXISTS (executes once after AggFinal, outside scan loop)
  const safeUngroupedHaving = analyzeQuery(
    db,
    `SELECT COUNT(*)
     FROM community_message m
     WHERE m.channel_id = ?
     HAVING EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)`,
    ['c1', 'u1'],
  )
  assert.equal(safeUngroupedHaving.error, undefined)
  assert.deepEqual(safeUngroupedHaving.correlatedExistsRisks, [])

  // 10. Safe nullable UNIQUE equality (= ?, guarded by IsNull) stays single-row unique-exact
  const safeNullableUniqueEq = analyzeQuery(
    db,
    `SELECT b.user_id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = b.user_id)
     FROM user_billing b
     WHERE b.subscription_id = ?`,
    ['sub_1'],
  )
  assert.equal(safeNullableUniqueEq.error, undefined)
  assert.deepEqual(safeNullableUniqueEq.correlatedExistsRisks, [])

  // 10b. Safe outer-guarded Variable reload inside subquery on PK/unique index (no false unscoped SEARCH)
  const safeOuterGuardedParamReload = analyzeQuery(
    db,
    `SELECT f.bot_id, f.channel_id
     FROM community_bot_channel_follow f
     WHERE f.bot_id = ?
       AND EXISTS(SELECT 1 FROM user u WHERE u.id = f.bot_id AND +u."isBot" = 1)`,
    ['bot_1'],
  )
  assert.equal(safeOuterGuardedParamReload.error, undefined)
  assert.deepEqual(safeOuterGuardedParamReload.unscopedSearches, [])
  assert.deepEqual(safeOuterGuardedParamReload.correlatedExistsRisks, [])

  // 11. Safe bounded UNION merge coroutine (producer LIMIT 10)
  const safeUnionProducerLimit10 = analyzeQuery(
    db,
    `WITH u AS (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       LIMIT 10
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(safeUnionProducerLimit10.error, undefined)
  assert.deepEqual(safeUnionProducerLimit10.correlatedExistsRisks, [])

  // 12. Safe bounded MATERIALIZED UNION CTE (producer LIMIT 10)
  const safeMaterializedUnionLimit10 = analyzeQuery(
    db,
    `WITH u AS MATERIALIZED (
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       UNION
       SELECT m.id FROM community_message m WHERE m.channel_id = ?
       LIMIT 10
     )
     SELECT u.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = u.id)
     FROM u`,
    ['c1', 'c2', 'u1'],
  )
  assert.equal(safeMaterializedUnionLimit10.error, undefined)
  assert.deepEqual(safeMaterializedUnionLimit10.correlatedExistsRisks, [])
})

test('correlated-EXISTS ratchet allows exact baseline entries, rejects new or grown entries, and enforces monotonic shrinking', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  const makeCapture = (records) => {
    const dir = mkdtempSync(join(tmpdir(), 'alook-corr-exists-ratchet-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'capture.json'), JSON.stringify({ records }))
    return dir
  }

  const legacySite = { key: 'src/shared/src/db/queries/legacy.ts:legacyAgg:select:1', file: 'src/shared/src/db/queries/legacy.ts', line: 10, resolution: 'database-type' }
  const newSite = { key: 'src/shared/src/db/queries/new.ts:newPassive:select:1', file: 'src/shared/src/db/queries/new.ts', line: 20, resolution: 'database-type' }
  const inventory = { filesScanned: 2, sites: [legacySite, newSite], fixtureSites: [] }

  const legacyRecord = {
    siteKey: legacySite.key,
    composedSiteKeys: [],
    sql: R1_GROUPED_MENTIONS_PASSIVE_SQL,
    params: R1_GROUPED_PARAMS,
    frames: [{ file: legacySite.file, line: legacySite.line }],
  }
  const safeNewRecord = {
    siteKey: newSite.key,
    composedSiteKeys: [],
    sql: SAFE_PK_EXISTS_SQL,
    params: SAFE_PK_PARAMS,
    frames: [{ file: newSite.file, line: newSite.line }],
  }
  const badNewRecord = {
    siteKey: newSite.key,
    composedSiteKeys: [],
    sql: R1_RANGE_NO_LIMIT_SQL,
    params: R1_RANGE_PARAMS,
    frames: [{ file: newSite.file, line: newSite.line }],
  }

  const exactRatchet = {
    schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
    policy: 'monotonic_correlated_exists_in_scan_ratchet',
    maxSubqueriesBySite: {
      [legacySite.key]: 2,
    },
  }

  // 1. Exact baseline match passes with 0 hazards and 0 violations
  const passDir = makeCapture([legacyRecord, safeNewRecord])
  const passReport = buildReport(db, inventory, passDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: true,
  })
  assert.equal(passReport.outcome, 'passed')
  assert.equal(passReport.summary.hazards, 0)
  assert.equal(passReport.summary.correlatedExistsRatchetedSites, 1)
  assert.equal(passReport.summary.correlatedExistsRatchetViolations, 0)

  // 2. New unratcheted site with correlated EXISTS fails immediately
  const newHitDir = makeCapture([legacyRecord, badNewRecord])
  const newHitReport = buildReport(db, inventory, newHitDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: false,
  })
  assert.equal(newHitReport.outcome, 'failed')
  assert.equal(newHitReport.summary.hazards, 1)
  assert.equal(newHitReport.summary.correlatedExistsRatchetViolations, 1)
  assert.match(newHitReport.correlatedExistsRatchet.violations[0], /Unratcheted correlated EXISTS/)
  assert.match(markdownReport(newHitReport), /## Correlated-EXISTS ratchet violations/)

  // 3. Existing ratcheted site growing beyond cap fails immediately
  const tighterCapRatchet = {
    ...exactRatchet,
    maxSubqueriesBySite: { [legacySite.key]: 1 },
  }
  const grownReport = buildReport(db, inventory, passDir, 0, {
    correlatedExistsRatchet: tighterCapRatchet,
    enforceRatchetTightening: false,
  })
  assert.equal(grownReport.outcome, 'failed')
  assert.equal(grownReport.summary.hazards, 1)
  assert.match(grownReport.correlatedExistsRatchet.violations[0], /grew beyond its correlated EXISTS cap: actual=2, allowed=1/)

  // 4. Fixing or shrinking a ratcheted site enforces monotonic ratchet tightening on complete runs
  const shrunkRecord = {
    ...legacyRecord,
    sql: R1_RANGE_NO_LIMIT_SQL,
    params: R1_RANGE_PARAMS,
  }
  const shrunkDir = makeCapture([shrunkRecord, safeNewRecord])
  const shrunkComplete = buildReport(db, inventory, shrunkDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: true,
  })
  assert.equal(shrunkComplete.outcome, 'failed')
  assert.match(shrunkComplete.correlatedExistsRatchet.violations[0], /can be tightened: actual=1, allowed=2/)

  const fixedDir = makeCapture([{ ...legacyRecord, sql: SAFE_PK_EXISTS_SQL, params: SAFE_PK_PARAMS }, safeNewRecord])
  const fixedComplete = buildReport(db, inventory, fixedDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: true,
  })
  assert.equal(fixedComplete.outcome, 'failed')
  assert.match(fixedComplete.correlatedExistsRatchet.violations[0], /Stale correlated-exists ratchet entry.*0 correlated EXISTS/)

  // Filtered partial run (enforceRatchetTightening: false) does not falsely fail on unexecuted ratcheted sites
  const partialDir = makeCapture([safeNewRecord])
  const partialReport = buildReport(db, inventory, partialDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: false,
  })
  assert.equal(partialReport.summary.hazards, 0)
  assert.equal(partialReport.summary.correlatedExistsRatchetViolations, 0)

  // 5. Unattributed correlated EXISTS always fails
  const unattributedDir = makeCapture([
    legacyRecord,
    {
      siteKey: 'unmapped',
      composedSiteKeys: [],
      sql: R1_RANGE_NO_LIMIT_SQL,
      params: R1_RANGE_PARAMS,
      frames: [{ file: 'src/web/src/unknown.ts', line: 42 }],
    },
  ])
  const unattributedReport = buildReport(db, inventory, unattributedDir, 0, {
    correlatedExistsRatchet: exactRatchet,
    enforceRatchetTightening: false,
  })
  assert.equal(unattributedReport.outcome, 'failed')
  assert.equal(unattributedReport.summary.hazards, 1)
  assert.match(unattributedReport.correlatedExistsRatchet.violations[0], /Unattributed correlated EXISTS/)
})

test('evaluateCorrelatedExistsRatchet validates schemaVersion, key sorting, cap integrity, stale inventory entries, and repo ratchet file', () => {
  const badRatchet = {
    schemaVersion: 2,
    policy: 'test',
    maxSubqueriesBySite: {
      'z:site': 1,
      'a:site': 0,
    },
  }
  const res = evaluateCorrelatedExistsRatchet([], badRatchet, {
    inventorySiteKeys: new Set(['a:site']),
    enforceTightening: true,
  })
  assert.equal(res.violations.some(v => /Invalid correlated-exists ratchet schemaVersion/.test(v)), true)
  assert.equal(res.violations.some(v => /must remain sorted lexicographically/.test(v)), true)
  assert.equal(res.violations.some(v => /Invalid correlated-exists ratchet cap for "a:site"/.test(v)), true)
  assert.equal(res.violations.some(v => /Stale correlated-exists ratchet entry "z:site": site no longer exists/.test(v)), true)

  // P2-2 regression: missing, null, or array maxSubqueriesBySite fails structural validation
  for (const invalidMap of [undefined, null, [], 'bad']) {
    const invalidRes = evaluateCorrelatedExistsRatchet([], {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'test',
      maxSubqueriesBySite: invalidMap,
    })
    assert.equal(
      invalidRes.violations.some(v => /Invalid correlated-exists ratchet maxSubqueriesBySite: expected a non-null plain object/.test(v)),
      true,
      `expected structural violation for maxSubqueriesBySite=${JSON.stringify(invalidMap)}`,
    )
  }

  // Repo ratchet file itself is structurally valid and lexicographically sorted
  const repoRatchet = loadCorrelatedExistsRatchet(repoRatchetPath)
  assert.equal(repoRatchet.schemaVersion, CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION)
  const keys = Object.keys(repoRatchet.maxSubqueriesBySite)
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
  assert.equal(keys.every(k => Number.isInteger(repoRatchet.maxSubqueriesBySite[k]) && repoRatchet.maxSubqueriesBySite[k] >= 1), true)
})

test('PR #2008 R2 P1: flags unbounded IN (SELECT ... UNION/INTERSECT/EXCEPT ...) and allows bounded LIMIT 10', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  for (const op of ['UNION', 'INTERSECT', 'EXCEPT']) {
    const unbounded = analyzeQuery(
      db,
      `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
       FROM community_message m
       WHERE m.id IN (
         SELECT id FROM community_message WHERE channel_id = ?
         ${op}
         SELECT id FROM community_message WHERE channel_id = ?
       )`,
      ['u1', 'c1', 'c2'],
    )
    assert.equal(unbounded.error, undefined)
    assert.equal(unbounded.correlatedExistsRisks.length, 1, `unbounded IN (${op}) must flag`)
    assert.equal(unbounded.correlatedExistsRisks[0].accessKind, 'materialized-scan')
    assert.equal(unbounded.correlatedExistsRisks[0].table, 'community_message')

    const bounded = analyzeQuery(
      db,
      `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
       FROM community_message m
       WHERE m.id IN (
         SELECT id FROM community_message WHERE channel_id = ?
         ${op}
         SELECT id FROM community_message WHERE channel_id = ?
         LIMIT 10
       )`,
      ['u1', 'c1', 'c2'],
    )
    assert.equal(bounded.error, undefined)
    assert.deepEqual(bounded.correlatedExistsRisks, [], `bounded IN (${op} LIMIT 10) must pass`)
  }

  const overCap = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.id IN (
       SELECT id FROM community_message WHERE channel_id = ?
       UNION
       SELECT id FROM community_message WHERE channel_id = ?
       LIMIT 500
     )`,
    ['u1', 'c1', 'c2'],
  )
  assert.equal(overCap.error, undefined)
  assert.equal(overCap.correlatedExistsRisks.length, 1)

  const withOffset = analyzeQuery(
    db,
    `SELECT m.id, EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)
     FROM community_message m
     WHERE m.id IN (
       SELECT id FROM community_message WHERE channel_id = ?
       UNION
       SELECT id FROM community_message WHERE channel_id = ?
       LIMIT 10 OFFSET 5
     )`,
    ['u1', 'c1', 'c2'],
  )
  assert.equal(withOffset.error, undefined)
  assert.equal(withOffset.correlatedExistsRisks.length, 1)
})

test('PR #2008 R2 P2-1: IsTrue in projection does not break LIMIT 10 proof while WHERE IS TRUE filter still flags', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  for (const predicate of ['IS TRUE', 'IS FALSE', 'IS NOT TRUE']) {
    const projected = analyzeQuery(
      db,
      `SELECT m.id, (EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)) ${predicate}
       FROM community_message m
       WHERE m.channel_id = ? AND m.seq > ?
       LIMIT 10`,
      ['u1', 'c1', 0],
    )
    assert.equal(projected.error, undefined)
    assert.deepEqual(projected.correlatedExistsRisks, [], `projected (EXISTS(...)) ${predicate} with LIMIT 10 must pass`)
  }

  const filtered = analyzeQuery(
    db,
    `SELECT m.id
     FROM community_message m
     WHERE m.channel_id = ? AND m.seq > ?
       AND (EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id)) IS TRUE
     LIMIT 10`,
    ['c1', 0, 'u1'],
  )
  assert.equal(filtered.error, undefined)
  assert.equal(filtered.correlatedExistsRisks.length, 1)
  assert.equal(filtered.correlatedExistsRisks[0].accessKind, 'range-scan')
})

test('PR #2039 regression: flags flattened semi-join EXISTS inside outer scan loops (zero-tolerance uncorrelated & ratcheted correlated)', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // Case 1: exact pre-fix PR #2039 members-resolver.ts getServerPresenceRoster SQL
  // Uncorrelated EXISTS inside outer non-unique scan over community_server_member bypasses LIMIT 1001 for non-members
  const preFixPr2039Sql = `
    SELECT m.user_id, u."isBot", u."deletedAt", b.is_active, mc.status
    FROM community_server_member m
    LEFT JOIN user u ON u.id = m.user_id
    LEFT JOIN community_bot_binding b ON b.user_id = m.user_id
    LEFT JOIN community_machine mc ON mc.id = b.machine_id
    WHERE m.server_id = ?
      AND EXISTS (SELECT 1 FROM community_server_member cm WHERE cm.server_id = ? AND cm.user_id = ?)
    LIMIT 1001
  `
  const preFixPr2039 = analyzeQuery(db, preFixPr2039Sql, ['s1', 's1', 'u1'])
  assert.equal(preFixPr2039.error, undefined)
  assert.equal(preFixPr2039.correlatedExistsRisks.length, 1)
  assert.equal(preFixPr2039.correlatedExistsRisks[0].kind, 'uncorrelated-exists-semijoin-in-scan')
  assert.equal(preFixPr2039.correlatedExistsRisks[0].zeroTolerance, true)
  assert.equal(preFixPr2039.correlatedExistsRisks[0].table, 'community_server_member')
  assert.deepEqual(preFixPr2039.correlatedExistsRisks[0].subqueryTables, ['community_server_member'])

  // Negative control: exact post-fix PR #2039 caller-first INNER JOIN SQL passes cleanly
  const postFixPr2039 = analyzeQuery(
    db,
    `SELECT m.user_id, u."isBot", u."deletedAt", b.is_active, mc.status
     FROM community_server_member caller_membership
     INNER JOIN community_server_member m ON m.server_id = caller_membership.server_id
     LEFT JOIN user u ON u.id = m.user_id
     LEFT JOIN community_bot_binding b ON b.user_id = m.user_id
     LEFT JOIN community_machine mc ON mc.id = b.machine_id
     WHERE caller_membership.server_id = ? AND caller_membership.user_id = ?
     LIMIT 1001`,
    ['s1', 'u1'],
  )
  assert.equal(postFixPr2039.error, undefined)
  assert.deepEqual(postFixPr2039.correlatedExistsRisks, [])

  // Case 2a: correlated flattened semi-join EXISTS WITH LIMIT 50
  const corrSemiJoinLimit50Sql = `
    SELECT m.id
    FROM community_message m
    WHERE m.channel_id = ?
      AND EXISTS (SELECT 1 FROM community_mention cm WHERE cm.message_id = m.id AND cm.user_id = ?)
    ORDER BY m.seq DESC LIMIT 50
  `
  const corrSemiJoinLimit50 = analyzeQuery(db, corrSemiJoinLimit50Sql, ['c1', 'u1'])
  assert.equal(corrSemiJoinLimit50.error, undefined)
  assert.equal(corrSemiJoinLimit50.correlatedExistsRisks.length, 1)
  assert.equal(corrSemiJoinLimit50.correlatedExistsRisks[0].kind, 'correlated-exists-semijoin-in-scan')
  assert.equal(corrSemiJoinLimit50.correlatedExistsRisks[0].zeroTolerance, false)
  assert.equal(corrSemiJoinLimit50.correlatedExistsRisks[0].table, 'community_message')
  assert.deepEqual(corrSemiJoinLimit50.correlatedExistsRisks[0].subqueryTables, ['community_mention'])

  // Case 2b: correlated flattened semi-join EXISTS WITHOUT LIMIT
  const corrSemiJoinNoLimit = analyzeQuery(
    db,
    `SELECT m.id
     FROM community_message m
     WHERE m.channel_id = ?
       AND EXISTS (SELECT 1 FROM community_mention cm WHERE cm.message_id = m.id AND cm.user_id = ?)
     ORDER BY m.seq DESC`,
    ['c1', 'u1'],
  )
  assert.equal(corrSemiJoinNoLimit.error, undefined)
  assert.equal(corrSemiJoinNoLimit.correlatedExistsRisks.length, 1)
  assert.equal(corrSemiJoinNoLimit.correlatedExistsRisks[0].kind, 'correlated-exists-semijoin-in-scan')
  assert.equal(corrSemiJoinNoLimit.correlatedExistsRisks[0].zeroTolerance, false)

  // Case 2c: correlated flattened semi-join EXISTS inside GROUP BY range-aggregate-scan
  const groupedSemiJoin = analyzeQuery(
    db,
    `SELECT c.id, MAX(m.seq), COUNT(*)
     FROM community_channel c
     LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
     CROSS JOIN community_message m
     WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND m.channel_id = c.id AND m.seq > COALESCE(rs.read_seq, 0)
       AND EXISTS(SELECT 1 FROM community_mention WHERE user_id = ? AND message_id = m.id)
     GROUP BY c.id`,
    ['u1', '["c1"]', 'u1'],
  )
  assert.equal(groupedSemiJoin.error, undefined)
  assert.equal(groupedSemiJoin.correlatedExistsRisks.length, 1)
  assert.equal(groupedSemiJoin.correlatedExistsRisks[0].kind, 'correlated-exists-semijoin-in-scan')
  assert.equal(groupedSemiJoin.correlatedExistsRisks[0].zeroTolerance, false)

  // Zero-tolerance verification through buildReport: PR #2039 query cannot be ratcheted away
  const site = { key: 'src/shared/src/db/queries/community/members-resolver.ts:getServerPresenceRoster:select:1', file: 'src/shared/src/db/queries/community/members-resolver.ts', line: 373, resolution: 'database-type' }
  const dir = mkdtempSync(join(tmpdir(), 'alook-pr2039-semijoin-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({
    records: [{
      siteKey: site.key,
      composedSiteKeys: [],
      sql: preFixPr2039Sql,
      params: ['s1', 's1', 'u1'],
      frames: [{ file: site.file, line: site.line }],
    }],
  }))
  const report = buildReport(db, { filesScanned: 1, sites: [site], fixtureSites: [] }, dir, 0, {
    correlatedExistsRatchet: {
      schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
      policy: 'monotonic_correlated_exists_in_scan_ratchet',
      maxSubqueriesBySite: { [site.key]: 5 },
    },
    enforceRatchetTightening: false,
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.hazards, 1)
  assert.match(report.correlatedExistsRatchet.violations[0], /Zero-tolerance uncorrelated semi-join EXISTS/)
})
