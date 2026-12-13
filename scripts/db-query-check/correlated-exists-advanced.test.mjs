import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { analyzeQuery, migratedDatabase } from './analyze.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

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
