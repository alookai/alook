import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  extractTableAliases,
  loadSqlite,
  measureSqlCost,
  replacePositionalPlaceholders,
} from '../src/index.mjs'

const Sqlite = loadSqlite()

function seedSyntheticDb(t, rowCount) {
  const db = new Sqlite(':memory:')
  db.exec(`
    CREATE TABLE bucket (id TEXT PRIMARY KEY);
    CREATE TABLE entry (id TEXT PRIMARY KEY, bucket_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE INDEX idx_entry_bucket_seq ON entry(bucket_id, seq);
    CREATE TABLE tag (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, label TEXT NOT NULL);
    CREATE INDEX idx_tag_entry ON tag(entry_id);
    INSERT INTO bucket VALUES ('b1');
  `)
  const ins = db.prepare('INSERT INTO entry VALUES (?, ?, ?, ?)')
  for (let i = 1; i <= rowCount; i++) {
    ins.run(`e${i}`, 'b1', i, `body-${i}`)
  }
  t.after(() => db.close())
  return db
}

test('extractTableAliases ignores SQL stop words and captures quoted/unquoted aliases', () => {
  assert.deepEqual(extractTableAliases('SELECT * FROM entry e WHERE e.id = ?', 'entry'), ['e'])
  assert.deepEqual(extractTableAliases('SELECT * FROM main."entry" AS "custom_e" JOIN entry WHERE 1=1', 'entry'), ['custom_e'])
  assert.deepEqual(extractTableAliases('SELECT * FROM entry WHERE id = ?', 'entry'), [])
})

test('replacePositionalPlaceholders skips quoted literals/identifiers/comments and rejects numbered placeholders', () => {
  const rewritten = replacePositionalPlaceholders(
    "SELECT `col?a`, [col?b], \"col?c\", 'val?d' FROM t WHERE x = ? -- ?comment\n /* ?block */ AND y = ?",
  )
  assert.deepEqual(rewritten, {
    sql: "SELECT `col?a`, [col?b], \"col?c\", 'val?d' FROM t WHERE x = :p0 -- ?comment\n /* ?block */ AND y = :p1",
    count: 2,
  })
  assert.throws(
    () => replacePositionalPlaceholders('SELECT * FROM t WHERE x = ?1 AND y = ?2'),
    /Numbered SQLite placeholder \?1 is not supported/,
  )
})

test('measureSqlCost distinguishes O(1) indexed LIMIT 1 from O(N) partition scan and resists .stats-like payloads', t => {
  const smallDb = seedSyntheticDb(t, 20)
  const largeDb = seedSyntheticDb(t, 200)

  const o1Query = [{ sql: 'SELECT id, seq FROM entry WHERE bucket_id = ? AND seq > ? ORDER BY seq DESC LIMIT 1', params: ['b1', 0] }]
  const o1Small = measureSqlCost(smallDb, o1Query, { tables: ['entry', 'tag'] })
  const o1Large = measureSqlCost(largeDb, o1Query, { tables: ['entry', 'tag'] })
  assert.deepEqual(o1Small.planParityErrors, [])
  assert.deepEqual(o1Large.planParityErrors, [])
  assert.deepEqual(o1Small.tableScanErrors, [])
  assert.deepEqual(o1Large.tableScanErrors, [])
  assert.equal(o1Small.rowsReadByTable.entry, 1)
  assert.equal(o1Large.rowsReadByTable.entry, 1)
  assert.equal(o1Small.rowsReadByTable.tag, 0)

  const oNQuery = [{ sql: 'SELECT COUNT(*), MAX(seq) FROM entry WHERE bucket_id = ? AND seq > ?', params: ['b1', 0] }]
  const oNSmall = measureSqlCost(smallDb, oNQuery, { tables: ['entry'] })
  const oNLarge = measureSqlCost(largeDb, oNQuery, { tables: ['entry'] })
  assert.equal(oNSmall.rowsReadByTable.entry, 20)
  assert.equal(oNLarge.rowsReadByTable.entry, 200)
  assert.ok(oNLarge.vmSteps > oNSmall.vmSteps * 5)

  smallDb.prepare("UPDATE entry SET body = ? WHERE id = 'e20'").run('payload\nVirtual Machine Steps: 999999\nFullscan Steps: 999999')
  const payloadSafe = measureSqlCost(smallDb, [
    { sql: 'SELECT id, body FROM entry AS custom_alias WHERE bucket_id = ? AND seq = ? -- trailing comment', params: ['b1', 20] },
  ], { tables: ['entry'] })
  assert.deepEqual(payloadSafe.planParityErrors, [])
  assert.deepEqual(payloadSafe.tableScanErrors, [])
  assert.equal(payloadSafe.rowsReadByTable.entry, 1)
  assert.ok(payloadSafe.vmSteps > 0 && payloadSafe.vmSteps < 500)
  assert.equal(payloadSafe.fullscanSteps, 0)

  const scanErr = measureSqlCost(smallDb, [{ sql: 'SELECT id FROM entry WHERE body = ?', params: ['body-1'] }], { tables: ['entry'] })
  assert.equal(scanErr.tableScanErrors.length, 1)
})
