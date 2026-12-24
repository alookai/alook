import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeQuery,
  foreignKeyQueries,
  loadSqlite,
  normalizedSql,
} from '../src/index.mjs'

const Sqlite = loadSqlite()

function fixture(t) {
  const db = new Sqlite(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`CREATE TABLE owner (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE item (id TEXT PRIMARY KEY, owner_id TEXT REFERENCES owner(id), name TEXT); CREATE INDEX item_owner ON item(owner_id);`)
  t.after(() => db.close())
  return db
}

test('WHERE and LIMIT do not hide full table or covering index scans', t => {
  const db = fixture(t)
  assert.equal(analyzeQuery(db, 'SELECT * FROM item WHERE name = ? LIMIT 1', ['match']).scans[0].table, 'item')
  const indexed = analyzeQuery(db, 'SELECT owner_id FROM item ORDER BY owner_id LIMIT 1')
  assert.equal(indexed.scans[0].access, 'index')
  assert.equal(indexed.scans[0].index, 'item_owner')
  assert.deepEqual(analyzeQuery(db, 'SELECT * FROM item WHERE owner_id = ?', ['one']).scans, [])
  assert.deepEqual(analyzeQuery(db, 'SELECT * FROM item WHERE owner_id > ? ORDER BY owner_id LIMIT 50', ['one']).scans, [])
  assert.equal(analyzeQuery(db, 'SELECT count(*) FROM item').scans[0].table, 'item')
})

test('physical cursor roots resolve nested aliases without confusing JSON and ephemeral scans', t => {
  const db = fixture(t)
  const sql = `WITH scoped AS MATERIALIZED (SELECT * FROM item WHERE owner_id = ?) SELECT * FROM scoped AS item WHERE EXISTS (SELECT 1 FROM owner AS item WHERE item.name = ?)`
  const result = analyzeQuery(db, sql, ['one', 'target'])
  assert.deepEqual([...new Set(result.scans.map(scan => scan.table))], ['owner'])
  assert.deepEqual(analyzeQuery(db, 'SELECT * FROM item AS x WHERE x.id IN (SELECT value FROM json_each(?))', ['["one"]']).scans, [])
  assert.deepEqual(analyzeQuery(db, 'WITH chosen(id) AS (VALUES (?),(?)) SELECT * FROM chosen', ['a', 'b']).scans, [])
})

test('implicit FK parent delete reveals an unindexed child scan', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE orphan_lookup (id TEXT PRIMARY KEY, owner_id TEXT REFERENCES owner(id))')
  const result = analyzeQuery(db, 'DELETE FROM owner WHERE id = ?', ['one'])
  assert.equal(result.scans.some(scan => scan.table === 'orphan_lookup'), true)
  const probes = foreignKeyQueries(db)
  assert.equal(probes.length, 2)
  assert.equal(probes.filter(probe => analyzeQuery(db, probe.sql, probe.params).scans.length).length, 1)
  db.exec('CREATE INDEX orphan_owner ON orphan_lookup(owner_id)')
  assert.deepEqual(analyzeQuery(db, 'DELETE FROM owner WHERE id = ?', ['one']).scans, [])
})

test('invalid SQL and missing binds remain errors; report SQL removes literal values', t => {
  const db = fixture(t)
  assert.match(analyzeQuery(db, 'SELECT * FROM not_a_table').error, /no such table/)
  assert.match(analyzeQuery(db, 'SELECT * FROM item WHERE id = ?').error, /few parameter/)
  assert.equal(normalizedSql("select * from item where name = 'private''value' limit 7"), 'select * from item where name = ? limit ?')
})

test('constant-false guards do not read the table despite SCAN in the high-level plan', t => {
  const db = fixture(t)
  for (const predicate of ['1=0', '0', '2 < 1']) {
    const result = analyzeQuery(db, `SELECT * FROM item WHERE ${predicate}`)
    assert.equal(result.plan.some(row => row.detail.includes('SCAN')), true)
    assert.deepEqual(result.scans, [])
    assert.match(result.noAccessProof, /constant guard/)
  }
  assert.equal(analyzeQuery(db, 'SELECT * FROM item WHERE 1=1').scans.length, 1)
})

test('unqualified deletion using SQLite Clear is a business table operation', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE unrelated(id TEXT PRIMARY KEY)')
  assert.equal(analyzeQuery(db, 'DELETE FROM unrelated').scans.some(scan => scan.opcode === 'Clear' && scan.table === 'unrelated'), true)
})

test('a constant-false delete skips row collection and consumes an empty row set', t => {
  const db = fixture(t)
  db.exec("INSERT INTO owner VALUES ('owner','Owner'); INSERT INTO item VALUES ('item','owner','Item')")
  const unreachable = 'DELETE FROM item WHERE 1=0'
  const bytecode = db.prepare(`EXPLAIN ${unreachable}`).all()
  assert.equal(bytecode.some(row => row.opcode === 'RowSetRead'), true)
  const guarded = analyzeQuery(db, unreachable)
  assert.equal(guarded.plan.some(row => row.detail.includes('SCAN item')), true)
  assert.deepEqual(guarded.scans, [])
  assert.match(guarded.noAccessProof, /constant guard/)
  assert.equal(db.prepare(unreachable).run().changes, 0)

  const reachable = analyzeQuery(db, 'DELETE FROM item WHERE 1=1')
  assert.equal(reachable.noAccessProof, undefined)
  assert.equal(reachable.scans.some(scan => scan.table === 'item'), true)

  const parameterGuard = analyzeQuery(db, 'DELETE FROM item WHERE ? = ?', [1, 0])
  assert.equal(parameterGuard.noAccessProof, undefined)
  assert.equal(parameterGuard.scans.some(scan => scan.table === 'item'), true)

  const collectsRows = 'DELETE FROM item WHERE name = ?'
  const rowSetBytecode = db.prepare(`EXPLAIN ${collectsRows}`).all('Item')
  assert.equal(rowSetBytecode.some(row => row.opcode === 'RowSetAdd'), true)
  const collected = analyzeQuery(db, collectsRows, ['Item'])
  assert.equal(collected.noAccessProof, undefined)
  assert.equal(collected.scans.some(scan => scan.table === 'item'), true)
  assert.equal(db.prepare(collectsRows).run('Item').changes, 1)

  db.exec('CREATE TRIGGER owner_removed AFTER DELETE ON owner BEGIN INSERT INTO item(id) VALUES (OLD.id); END')
  const separate = analyzeQuery(db, 'DELETE FROM owner WHERE name = ?', ['Owner'])
  assert.equal(separate.noAccessProof, undefined)
  assert.equal(separate.scans.some(scan => scan.table === 'owner'), true)
})

test('FK parent insert skips zero-counter blocks; pending deferred work and parent deletes stay hazardous', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE delayed_child(owner_id TEXT REFERENCES owner(id) DEFERRABLE INITIALLY DEFERRED)')
  const standalone = analyzeQuery(db, 'INSERT INTO owner(id) VALUES (?)', ['parent'], { inTransaction: false })
  assert.deepEqual(standalone.scans, [])
  assert.equal(standalone.skippedForeignKeyBlocks.length > 0, true)
  db.exec("BEGIN; INSERT INTO delayed_child VALUES ('parent')")
  const pending = analyzeQuery(db, 'INSERT INTO owner(id) VALUES (?)', ['parent'], { inTransaction: true })
  assert.equal(pending.scans.some(scan => scan.table === 'delayed_child'), true)
  db.prepare('INSERT INTO owner(id) VALUES (?)').run('parent')
  db.exec('COMMIT')
  assert.equal(analyzeQuery(db, 'DELETE FROM owner WHERE id=?', ['parent']).scans.some(scan => scan.table === 'delayed_child'), true)
})

test('PRAGMA-deferred immediate constraints prevent a false zero-counter proof', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE immediate_child(owner_id TEXT REFERENCES owner(id)); PRAGMA defer_foreign_keys=ON; BEGIN')
  db.prepare('INSERT INTO immediate_child VALUES (?)').run('future')
  const query = analyzeQuery(db, 'INSERT INTO owner(id) VALUES (?)', ['future'])
  assert.equal(query.scans.some(scan => scan.table === 'immediate_child'), true)
  db.prepare('INSERT INTO owner(id) VALUES (?)').run('future')
  db.exec('COMMIT')
})

test('a filtered anti-join with a limit can still scan the entire outer table', t => {
  const db = fixture(t)
  const result = analyzeQuery(db, 'SELECT id FROM item WHERE NOT EXISTS (SELECT 1 FROM owner WHERE owner.id = item.owner_id) LIMIT 10')
  assert.equal(result.scans.some(scan => scan.table === 'item'), true)
  assert.equal(result.error, undefined)
})

test('one-sided index and integer-primary-key ranges are bounded despite Rewind/Last starts', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE expiry(id INTEGER PRIMARY KEY, expires INTEGER NOT NULL); CREATE INDEX expiry_at ON expiry(expires)')
  for (const sql of ['SELECT * FROM expiry WHERE expires < ?', 'SELECT * FROM expiry WHERE expires > ? ORDER BY expires DESC', 'SELECT * FROM expiry WHERE id < ?', 'SELECT * FROM expiry WHERE id > ? ORDER BY id DESC']) {
    const result = analyzeQuery(db, sql, [100])
    assert.deepEqual(result.scans, [], sql)
    assert.equal(result.plan.some(row => row.detail.startsWith('SEARCH')), true)
  }
  assert.equal(analyzeQuery(db, 'SELECT expires FROM expiry ORDER BY expires LIMIT 1').scans.length > 0, true)
})

test('SEARCH by a boolean prefix does not prove user scope; primary-key and name ranges do; custom tenantRootTables work', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, name TEXT); CREATE INDEX user_kind ON user(isBot); CREATE INDEX user_name ON user(name); CREATE TABLE scoped(id TEXT PRIMARY KEY, user_id TEXT REFERENCES user(id), status TEXT); CREATE INDEX scoped_status ON scoped(status)')
  const broad = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_kind WHERE isBot=? AND id IN (SELECT value FROM json_each(?))', [0, '["selected"]'])
  assert.equal(broad.plan.some(row => row.detail.startsWith('SEARCH')), true)
  assert.equal(broad.unscopedSearches[0].table, 'user')
  assert.equal(analyzeQuery(db, 'SELECT * FROM scoped WHERE status=?', ['open']).unscopedSearches.length, 1)
  assert.deepEqual(analyzeQuery(db, 'SELECT id FROM user WHERE id=? AND isBot=0', ['selected']).unscopedSearches, [])
  assert.deepEqual(analyzeQuery(db, 'SELECT id FROM user WHERE name>=? AND name<?', ['ali', 'alj']).unscopedSearches, [])

  db.exec('CREATE TABLE tenant(id TEXT PRIMARY KEY, status TEXT); CREATE INDEX tenant_status ON tenant(status)')
  assert.deepEqual(analyzeQuery(db, 'SELECT * FROM tenant WHERE status=?', ['active']).unscopedSearches, [])
  assert.equal(
    analyzeQuery(db, 'SELECT * FROM tenant WHERE status=?', ['active'], undefined, { tenantRootTables: ['tenant'] }).unscopedSearches.length,
    1,
  )
})

test('an equality seek using only a flag and a literal NULL can traverse all live users', t => {
  const db = fixture(t)
  db.exec(`
    CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, retired_at TEXT);
    CREATE INDEX user_active ON user(isBot, retired_at, id);
    CREATE INDEX user_retired ON user(retired_at);
  `)
  const broad = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL AND substr(id, 1, 1)=? LIMIT ?', [1, 'a', 5])
  assert.equal(broad.error, undefined)
  assert.deepEqual(broad.unscopedSearches.map(({ index, columns }) => ({ index, columns })), [
    { index: 'user_active', columns: ['isBot', 'retired_at'] },
  ])
  const reverse = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL ORDER BY id DESC', [1])
  assert.equal(reverse.unscopedSearches.length, 1)
  const bounded = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL LIMIT ?', [1, 5])
  assert.deepEqual(bounded.unscopedSearches, [])
  assert.equal(bounded.boundedSearches[0].maxRows, 5)

  const timestamp = analyzeQuery(db, `SELECT id, NULL,
    (SELECT count(*) FROM user INDEXED BY user_retired WHERE retired_at IS NULL)
    FROM user INDEXED BY user_active WHERE isBot=? AND retired_at=?`, [1, '2026-01-01'])
  assert.equal(timestamp.error, undefined)
  assert.deepEqual(timestamp.unscopedSearches.map(({ index }) => index), ['user_retired'])
  const scoped = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL AND id=?', [1, 'one'])
  assert.deepEqual(scoped.unscopedSearches, [])
  const range = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL AND id>?', [1, 'one'])
  assert.deepEqual(range.unscopedSearches, [])
})

test('a literal NULL seek is attributed to its own cursor when two aliases use the same index', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, retired_at TEXT); CREATE INDEX user_active ON user(isBot, retired_at, id)')
  const sql = `SELECT id, (SELECT count(*) FROM user AS live_users INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL)
    FROM user AS dated_users INDEXED BY user_active WHERE isBot=? AND retired_at=?`
  const args = [1, 1, '2026-01-01']
  const result = analyzeQuery(db, sql, args)
  assert.equal(result.error, undefined)
  assert.equal(result.plan.filter(row => row.detail.includes('USING COVERING INDEX user_active (isBot=? AND retired_at=?)')).length, 2)
  assert.equal(result.unscopedSearches.length, 1)
  const [{ cursor, address, opcode }] = result.unscopedSearches
  const instructions = db.prepare(`EXPLAIN ${sql}`).all(...args)
  const seek = instructions.findIndex(row => row.addr === address && row.p1 === cursor && row.opcode === opcode)
  assert.ok(seek >= 2)
  assert.equal(opcode, 'SeekGE')
  assert.equal(instructions[seek - 2].opcode, 'Null')
  assert.equal(instructions[seek - 2].p2, instructions[seek].p3 + 1)
})

test('a scalar seek can return after the first visit even though it has no inner ResultRow', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, retired_at TEXT); CREATE INDEX user_active ON user(isBot, retired_at, id)')
  const from = 'FROM user INDEXED BY user_active WHERE isBot=? AND retired_at IS NULL'
  const limited = analyzeQuery(db, `SELECT (SELECT id ${from} LIMIT ?)`, [1, 1])
  assert.equal(limited.error, undefined)
  assert.deepEqual(limited.unscopedSearches, [])
  assert.equal(limited.boundedSearches[0].maxRows, 1)
  const exists = analyzeQuery(db, `SELECT EXISTS (SELECT 1 ${from})`, [1])
  assert.deepEqual(exists.unscopedSearches, [])
  assert.equal(exists.boundedSearches[0].maxRows, 1)
  const residual = analyzeQuery(db, `SELECT (SELECT id ${from} AND substr(id, 1, 1)=? LIMIT ?)`, [1, 'z', 1])
  assert.equal(residual.unscopedSearches.length, 1)
  const offset = analyzeQuery(db, `SELECT (SELECT id ${from} ORDER BY id DESC LIMIT ? OFFSET ?)`, [1, 1, 10])
  assert.equal(offset.unscopedSearches.length, 1)
})

test('a scalar seek proves only its own bound when another iterator uses the same index', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, retired_at TEXT); CREATE INDEX user_active ON user(isBot, retired_at, id)')
  const from = 'FROM user INDEXED BY user_active WHERE isBot=? AND retired_at'
  const bothLimited = analyzeQuery(db, `SELECT id, (SELECT id ${from} IS NULL LIMIT ?) ${from}=? LIMIT ?`, [1, 1, 1, '2026-01-01', 1])
  assert.equal(bothLimited.error, undefined)
  assert.deepEqual(bothLimited.unscopedSearches, [])
  assert.equal(bothLimited.boundedSearches[0].maxRows, 1)

  const bothNull = analyzeQuery(db, `SELECT id, (SELECT id ${from} IS NULL LIMIT ?) ${from} IS NULL AND substr(id, 1, 1)=? LIMIT ?`, [1, 1, 1, 'z', 1])
  assert.equal(bothNull.error, undefined)
  assert.equal(bothNull.unscopedSearches.length, 1)
  assert.equal(bothNull.boundedSearches.length, 1)
  assert.notEqual(bothNull.unscopedSearches[0].cursor, bothNull.boundedSearches[0].cursor)
})

test('a limited index stream is bounded only when no residual filter can skip output', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER); CREATE INDEX user_kind ON user(isBot)')
  const stream = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_kind WHERE isBot=? LIMIT ?', [0, 100])
  assert.deepEqual(stream.unscopedSearches, [])
  assert.equal(stream.boundedSearches[0].maxRows, 100)
  const residual = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_kind WHERE isBot=? AND id IN (SELECT value FROM json_each(?)) LIMIT ?', [0, '["one"]', 100])
  assert.equal(residual.unscopedSearches.length, 1)
  assert.equal(analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_kind WHERE isBot=? LIMIT ?', [0, -1]).unscopedSearches.length, 1)
})

test('persisted virtual-table access is explicitly unverified while JSON input remains distinct', t => {
  const db = fixture(t)
  db.exec('CREATE VIRTUAL TABLE documents USING fts5(title)')
  assert.match(analyzeQuery(db, 'SELECT * FROM documents WHERE documents MATCH ?', ['query']).error, /Persisted virtual table documents/)
  assert.equal(analyzeQuery(db, 'SELECT value FROM json_each(?)', ['["input"]']).error, undefined)
})

test('planner traps and seek risks detect OFFSET, partial-index STAT4 bind-peeking, post-seek PK, and dropped range bounds on synthetic schemas', t => {
  const db = fixture(t)
  db.exec(`
    CREATE TABLE user(id TEXT PRIMARY KEY);
    CREATE TABLE event(id TEXT PRIMARY KEY, owner_id TEXT REFERENCES user(id), agent_id TEXT, status TEXT, created_at TEXT, seq INTEGER, body TEXT);
    CREATE INDEX idx_event_owner_created ON event(owner_id, created_at);
    CREATE INDEX idx_event_owner_seq ON event(owner_id, seq);
    CREATE INDEX idx_event_pending ON event(owner_id, agent_id) WHERE status = 'pending';
  `)

  const badOffset = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? ORDER BY created_at DESC LIMIT 10 OFFSET 50', ['u1'])
  assert.equal(badOffset.unscopedSearches.some(r => r.opcode === 'OffsetLimit'), true)

  const badPartial = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND agent_id = ? AND status = ? LIMIT 1', ['u1', 'a1', 'pending'])
  assert.equal(badPartial.unscopedSearches.some(r => /STAT4 bind-peeking/.test(r.reason)), true)
  const goodPartial = analyzeQuery(db, "SELECT id FROM event WHERE owner_id = ? AND agent_id = ? AND status = 'pending' LIMIT 1", ['u1', 'a1'])
  assert.deepEqual(goodPartial.unscopedSearches, [])

  const badPk = analyzeQuery(db, 'SELECT id, owner_id, body FROM event INDEXED BY idx_event_owner_created WHERE id IN (?, ?, ?) AND owner_id IN (?)', ['e1', 'e2', 'e3', 'u1'])
  assert.equal(badPk.unscopedSearches.some(r => /filters primary key id post-seek/.test(r.reason)), true)
  const goodPk = analyzeQuery(db, 'SELECT id, owner_id, body FROM event WHERE id IN (?, ?, ?) AND +owner_id IN (?)', ['e1', 'e2', 'e3', 'u1'])
  assert.deepEqual(goodPk.unscopedSearches, [])

  const badCursor = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT 20', ['u1', '2026-01-01', '2026-01-01', 'e1'])
  assert.equal(badCursor.unscopedSearches.some(r => r.unboundedColumn === 'created_at'), true)
  const goodCursor = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND created_at >= ? AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT 20', ['u1', '2026-01-01', '2026-01-01', '2026-01-01', 'e1'])
  assert.deepEqual(goodCursor.unscopedSearches, [])

  const badDoubleGt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND seq > ? ORDER BY seq ASC LIMIT ?', ['u1', 0, 5000, 50])
  assert.equal(badDoubleGt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)), true)
  const badGeGt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq >= ? AND seq > ? ORDER BY seq ASC LIMIT ?', ['u1', 0, 5000, 50])
  assert.equal(badGeGt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq' && r.unboundedColumn === 'seq'), true)
  const badDoubleLt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq < ? AND seq < ? ORDER BY seq DESC LIMIT ?', ['u1', 10000, 5000, 50])
  assert.equal(badDoubleLt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq' && r.unboundedColumn === 'seq'), true)
  const badDescDoubleGt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > 0 AND seq > ? ORDER BY seq DESC LIMIT 50', ['u1', 5000])
  assert.equal(badDescDoubleGt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)), true)
  const badAscDoubleLt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq < 100 AND seq < ? ORDER BY seq ASC LIMIT 50', ['u1', 50])
  assert.equal(badAscDoubleLt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)), true)
  const goodSingleGt = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?', ['u1', 5000, 50])
  assert.deepEqual(goodSingleGt.unscopedSearches, [])
  const goodTwoSided = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?', ['u1', 0, 5000, 50])
  assert.deepEqual(goodTwoSided.unscopedSearches, [])
  const goodReorderedKeyset = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND created_at >= ? AND ((created_at = ? AND id > ?) OR created_at > ?) ORDER BY created_at ASC, id ASC LIMIT 20', ['u1', '2026-01-01', '2026-01-01', 'e1', '2026-01-01'])
  assert.deepEqual(goodReorderedKeyset.unscopedSearches, [])
  const goodOrShortCircuitA = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND (seq > ? OR status = ?) ORDER BY seq ASC LIMIT 20', ['u1', 0, 5000, 'ok'])
  assert.deepEqual(goodOrShortCircuitA.unscopedSearches, [])
  const goodOrShortCircuitB = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND (status = ? OR seq > ?) ORDER BY seq ASC LIMIT 20', ['u1', 0, 'ok', 5000])
  assert.deepEqual(goodOrShortCircuitB.unscopedSearches, [])
  const goodOppositeDir = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND +seq < ? ORDER BY seq ASC LIMIT 20', ['u1', 0, 5000])
  assert.deepEqual(goodOppositeDir.unscopedSearches, [])
  const goodCastText = analyzeQuery(db, 'SELECT id FROM event WHERE owner_id = ? AND seq > ? AND CAST(seq AS TEXT) > ? ORDER BY seq ASC LIMIT 20', ['u1', 0, '50'])
  assert.deepEqual(goodCastText.unscopedSearches, [])
  const goodStoreP2 = analyzeQuery(db, 'SELECT id, (seq > ?) AS flag FROM event WHERE owner_id = ? AND seq > ? ORDER BY seq ASC LIMIT 20', [5000, 'u1', 0])
  assert.deepEqual(goodStoreP2.unscopedSearches, [])

  db.exec(`
    CREATE TABLE owner_cap(owner_id TEXT PRIMARY KEY, max_seq INTEGER);
    CREATE TABLE capped_event(id TEXT PRIMARY KEY, owner_id TEXT, seq INTEGER, cap_seq INTEGER);
    CREATE INDEX idx_capped_owner_seq ON capped_event(owner_id, seq);
    CREATE INDEX idx_event_owner_seq_desc ON event(owner_id, seq DESC);
  `)
  const goodColToCol = analyzeQuery(db, 'SELECT id FROM capped_event WHERE owner_id = ? AND seq > ? AND seq < cap_seq ORDER BY seq ASC LIMIT 20', ['u1', 0])
  assert.deepEqual(goodColToCol.unscopedSearches, [])
  const goodJoinedCol = analyzeQuery(db, 'SELECT e.id FROM owner_cap o INNER JOIN capped_event e ON e.owner_id = o.owner_id WHERE o.owner_id = ? AND e.seq > ? AND o.max_seq > e.seq ORDER BY e.seq ASC LIMIT 20', ['u1', 0])
  assert.deepEqual(goodJoinedCol.unscopedSearches, [])
  const goodCoalesceCol = analyzeQuery(db, 'SELECT id FROM capped_event WHERE owner_id = ? AND seq > ? AND COALESCE(cap_seq, seq) > ? ORDER BY seq ASC LIMIT 20', ['u1', 0, 500])
  assert.deepEqual(goodCoalesceCol.unscopedSearches, [])
  const goodCoalesceBound = analyzeQuery(db, 'SELECT id FROM capped_event WHERE owner_id = ? AND seq > ? AND seq > COALESCE(cap_seq, 0) ORDER BY seq ASC LIMIT 20', ['u1', 0])
  assert.deepEqual(goodCoalesceBound.unscopedSearches, [])
  const goodCaseBound = analyzeQuery(db, 'SELECT id FROM capped_event WHERE owner_id = ? AND seq > ? AND seq > CASE WHEN cap_seq > 0 THEN cap_seq ELSE 10 END ORDER BY seq ASC LIMIT 20', ['u1', 0])
  assert.deepEqual(goodCaseBound.unscopedSearches, [])
  const badDescIdxDoubleLt = analyzeQuery(db, 'SELECT id FROM event INDEXED BY idx_event_owner_seq_desc WHERE owner_id = ? AND seq < ? AND seq < ? ORDER BY seq DESC LIMIT 50', ['u1', 10000, 5000])
  assert.equal(badDescIdxDoubleLt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq_desc' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)), true)
  const badDescIdxDoubleGt = analyzeQuery(db, 'SELECT id FROM event INDEXED BY idx_event_owner_seq_desc WHERE owner_id = ? AND seq > ? AND seq > ? ORDER BY seq ASC LIMIT 50', ['u1', 0, 5000])
  assert.equal(badDescIdxDoubleGt.unscopedSearches.some(r => r.index === 'idx_event_owner_seq_desc' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)), true)
})

test('rangeScanCorrelatedExistsRisks rejects parent range scan + EXISTS(child) when child has a composite driving index, and accepts child-driven & scalar-count shapes', t => {
  const db = fixture(t)
  db.exec(`
    CREATE TABLE user(id TEXT PRIMARY KEY);
    CREATE TABLE room(id TEXT PRIMARY KEY, workspace_id TEXT, archived INTEGER DEFAULT 0);
    CREATE TABLE read_cursor(id TEXT PRIMARY KEY, user_id TEXT REFERENCES user(id), room_id TEXT REFERENCES room(id), last_read_seq INTEGER);
    CREATE INDEX idx_read_cursor_user_room ON read_cursor(user_id, room_id);
    CREATE TABLE post(id TEXT PRIMARY KEY, room_id TEXT REFERENCES room(id), author_id TEXT REFERENCES user(id), seq INTEGER NOT NULL, created_at TEXT NOT NULL, deleted_at TEXT);
    CREATE INDEX idx_post_room_seq ON post(room_id, seq);
    CREATE INDEX idx_post_room_created ON post(room_id, created_at);
    CREATE TABLE notification(id TEXT PRIMARY KEY, post_id TEXT REFERENCES post(id), user_id TEXT REFERENCES user(id), kind TEXT NOT NULL, read INTEGER DEFAULT 0, room_id TEXT, post_seq INTEGER);
    CREATE UNIQUE INDEX uq_notification_post_user_kind ON notification(post_id, user_id, kind);
    CREATE INDEX idx_notification_user_room_seq ON notification(user_id, room_id, post_seq, post_id);
  `)

  const preFixSeqScan = analyzeQuery(
    db,
    `SELECT p.id FROM room rm
     LEFT JOIN read_cursor rc ON rc.user_id = ? AND rc.room_id = rm.id
     CROSS JOIN post p
     WHERE rm.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND p.room_id = rm.id AND p.deleted_at IS NULL AND p.author_id <> ?
       AND p.seq > COALESCE(rc.last_read_seq, 0)
       AND EXISTS (SELECT 1 FROM notification n WHERE n.user_id = ? AND n.post_id = p.id)
     ORDER BY p.room_id ASC, p.seq ASC LIMIT ?`,
    ['u1', '["r1"]', 'u1', 'u1', 50],
  )
  assert.equal(preFixSeqScan.unscopedSearches.some(r => r.table === 'post' && /idx_notification_user_room_seq/.test(r.reason)), true)

  const preFixCreatedScan = analyzeQuery(
    db,
    `SELECT p.id FROM room rm
     CROSS JOIN post p
     WHERE rm.id = ? AND p.room_id = rm.id AND p.created_at > ?
       AND EXISTS (SELECT 1 FROM notification n WHERE n.user_id = ? AND n.post_id = p.id)
     LIMIT 1`,
    ['r1', '2026-01-01T00:00:00Z', 'u1'],
  )
  assert.equal(preFixCreatedScan.unscopedSearches.some(r => r.index === 'idx_post_room_created' && /idx_notification_user_room_seq/.test(r.reason)), true)

  const fixedChildDriven = analyzeQuery(
    db,
    `SELECT p.id FROM room rm
     LEFT JOIN read_cursor rc ON rc.user_id = ? AND rc.room_id = rm.id
     CROSS JOIN notification n
     CROSS JOIN post p
     WHERE rm.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND n.user_id = ? AND n.room_id = rm.id AND n.post_seq > COALESCE(rc.last_read_seq, 0)
       AND p.id = n.post_id AND p.room_id = rm.id AND p.deleted_at IS NULL AND p.author_id <> ?
     GROUP BY p.id
     ORDER BY p.room_id ASC, p.seq ASC LIMIT ?`,
    ['u1', '["r1"]', 'u1', 'u1', 50],
  )
  assert.deepEqual(fixedChildDriven.unscopedSearches, [])

  const allLevelScalarCount = analyzeQuery(
    db,
    `SELECT rm.id,
            COUNT(*) AS unread_count,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM notification n WHERE n.user_id = ? AND n.post_id = p.id AND +n.read = 0) THEN 1 ELSE 0 END) AS notify_count
     FROM room rm
     LEFT JOIN read_cursor rc ON rc.user_id = ? AND rc.room_id = rm.id
     CROSS JOIN post p
     WHERE rm.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
       AND p.room_id = rm.id AND p.deleted_at IS NULL AND p.author_id <> ?
       AND p.seq > COALESCE(rc.last_read_seq, 0)
     GROUP BY rm.id`,
    ['u1', 'u1', '["r1"]', 'u1'],
  )
  assert.deepEqual(allLevelScalarCount.unscopedSearches, [])
})

test('flags inverted uncorrelated json_each joins and OR-collapsed multi-stream seeks while passing CROSS JOIN, correlated json_each, and MULTI-INDEX OR', t => {
  const db = new Sqlite(':memory:')
  db.pragma('foreign_keys = ON')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE user (id TEXT PRIMARY KEY);
    CREATE TABLE room (id TEXT PRIMARY KEY, joined_at TEXT NOT NULL DEFAULT '');
    CREATE TABLE read_cursor (
      user_id TEXT NOT NULL REFERENCES user(id),
      room_id TEXT NOT NULL REFERENCES room(id),
      read_post_id TEXT,
      floor_seq INTEGER NOT NULL DEFAULT 0,
      read_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, room_id)
    );
    CREATE TABLE post (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES room(id),
      author_id TEXT NOT NULL REFERENCES user(id),
      seq INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      tags_json TEXT
    );
    CREATE INDEX idx_post_room_seq ON post (room_id, seq);
    CREATE INDEX idx_post_room_created ON post (room_id, created_at);
    CREATE TABLE alert (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES user(id),
      room_id TEXT NOT NULL REFERENCES room(id),
      post_seq INTEGER,
      read INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_alert_user_read ON alert (user_id, read);
    CREATE INDEX idx_alert_user_room_unread_seq ON alert (user_id, room_id, post_seq, id) WHERE read = 0;
  `)

  const invertedJsonEach = analyzeQuery(
    db,
    `UPDATE alert SET read = ? WHERE id IN (
      SELECT alert.id FROM json_each(?) AS target
      INNER JOIN alert ON alert.user_id = ? AND alert.read = ?
        AND alert.room_id = CAST(json_extract(target.value, '$[0]') AS TEXT)
        AND alert.post_seq <= CAST(json_extract(target.value, '$[1]') AS INTEGER)
    )`,
    [1, '[["r1",100]]', 'u1', 0],
  )
  assert.equal(invertedJsonEach.unscopedSearches.some(r => r.table === 'alert' && /CROSS JOIN/.test(r.reason)), true)

  const fixedJsonEach = analyzeQuery(
    db,
    `UPDATE alert SET read = ? WHERE id IN (
      SELECT alert.id FROM json_each(?) AS target
      CROSS JOIN alert
      WHERE alert.user_id = ? AND alert.read = 0
        AND alert.room_id = CAST(json_extract(target.value, '$[0]') AS TEXT)
        AND alert.post_seq <= CAST(json_extract(target.value, '$[1]') AS INTEGER)
    )`,
    [1, '[["r1",100]]', 'u1'],
  )
  assert.deepEqual(fixedJsonEach.unscopedSearches, [])

  const correlatedJsonEach = analyzeQuery(
    db,
    `SELECT p.id, t.value FROM post p CROSS JOIN json_each(p.tags_json) AS t WHERE p.room_id = ? AND p.seq > ?`,
    ['r1', 10],
  )
  assert.deepEqual(correlatedJsonEach.unscopedSearches, [])

  const collapsedOrStream = analyzeQuery(
    db,
    `SELECT p.id FROM room rm
     LEFT JOIN read_cursor rc ON rc.user_id = ? AND rc.room_id = rm.id
     CROSS JOIN post p
     INNER JOIN user u ON u.id = p.author_id
     WHERE rm.id = ? AND p.author_id <> ? AND (
       ((rc.read_post_id IS NOT NULL OR COALESCE(rc.floor_seq, 0) > 0)
         AND p.room_id = rm.id AND p.seq > MAX(COALESCE(rc.read_seq, 0), COALESCE(rc.floor_seq, 0))
         AND p.created_at > rm.joined_at)
       OR
       (rc.read_post_id IS NULL AND COALESCE(rc.floor_seq, 0) = 0
         AND p.room_id = rm.id AND +p.seq > 0 AND p.created_at > rm.joined_at)
     ) LIMIT ?`,
    ['u1', 'r1', 'u1', 50],
  )
  assert.equal(collapsedOrStream.unscopedSearches.some(r => r.index === 'idx_post_room_created' && r.unboundedColumn === 'seq'), true)

  const fixedMultiIndexOr = analyzeQuery(
    db,
    `SELECT p.id FROM room rm
     LEFT JOIN read_cursor rc ON rc.user_id = ? AND rc.room_id = rm.id
     CROSS JOIN post p
     INNER JOIN user u ON u.id = p.author_id
     WHERE rm.id = ? AND p.author_id <> ? AND (
       ((rc.read_post_id IS NOT NULL OR COALESCE(rc.floor_seq, 0) > 0)
         AND p.room_id = rm.id AND p.seq > MAX(COALESCE(rc.read_seq, 0), COALESCE(rc.floor_seq, 0))
         AND +p.created_at > rm.joined_at)
       OR
       (rc.read_post_id IS NULL AND COALESCE(rc.floor_seq, 0) = 0
         AND p.room_id = rm.id AND +p.seq > 0 AND p.created_at > rm.joined_at)
     ) LIMIT ?`,
    ['u1', 'r1', 'u1', 50],
  )
  assert.deepEqual(fixedMultiIndexOr.unscopedSearches, [])

  db.exec(`
    CREATE INDEX idx_alert_user_room_seq ON alert (user_id, room_id, post_seq);
    CREATE TABLE task_evt (
      id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL REFERENCES post(id),
      kind TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_task_evt_post_created ON task_evt (post_id, created_at DESC, id DESC);
    CREATE INDEX idx_task_evt_done_post_created ON task_evt (post_id, created_at DESC, id DESC) WHERE kind = 'done';
  `)

  const missedNumPartial = analyzeQuery(
    db,
    `UPDATE alert SET read = ? WHERE user_id = ? AND room_id = ? AND read = ? AND post_seq <= ?`,
    [1, 'u1', 'r1', 0, 100],
  )
  assert.equal(
    missedNumPartial.unscopedSearches.some(r => r.table === 'alert' && /idx_alert_user_room_unread_seq/.test(r.reason)),
    true,
  )

  const fixedNumPartial = analyzeQuery(
    db,
    `UPDATE alert SET read = ? WHERE user_id = ? AND room_id = ? AND read = 0 AND post_seq <= ?`,
    [1, 'u1', 'r1', 100],
  )
  assert.deepEqual(fixedNumPartial.unscopedSearches, [])

  const missedStrPartial = analyzeQuery(
    db,
    `SELECT id FROM task_evt WHERE post_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    ['p1', 'done', 50],
  )
  assert.equal(
    missedStrPartial.unscopedSearches.some(r => r.table === 'task_evt' && /idx_task_evt_done_post_created/.test(r.reason)),
    true,
  )

  const fixedStrPartial = analyzeQuery(
    db,
    `SELECT id FROM task_evt WHERE post_id = ? AND kind = 'done' ORDER BY created_at DESC, id DESC LIMIT ?`,
    ['p1', 50],
  )
  assert.deepEqual(fixedStrPartial.unscopedSearches, [])

  const unrelatedKindParam = analyzeQuery(
    db,
    `SELECT id FROM task_evt WHERE post_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    ['p1', 'progress', 50],
  )
  assert.deepEqual(unrelatedKindParam.unscopedSearches, [])

  // P2-2: parenthesized / compound partial predicates, SQL comments, and UPDATE SET subqueries
  db.exec(`
    CREATE TABLE job_item (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX idx_job_owner_created ON job_item (owner_id, created_at DESC);
    CREATE INDEX idx_job_done_active ON job_item (owner_id, created_at DESC) WHERE (kind = 'done') AND archived = 0;
  `)

  const missedCompoundWithComments = analyzeQuery(
    db,
    `SELECT id FROM job_item /* kind = ? */ -- archived = ?
     WHERE owner_id = ? AND kind = ? AND archived = ? ORDER BY created_at DESC LIMIT ?`,
    ['u1', 'done', 0, 20],
  )
  assert.equal(
    missedCompoundWithComments.unscopedSearches.some(r => r.table === 'job_item' && /idx_job_done_active/.test(r.reason)),
    true,
  )

  const fixedCompound = analyzeQuery(
    db,
    `SELECT id FROM job_item WHERE owner_id = ? AND kind = 'done' AND archived = 0 ORDER BY created_at DESC LIMIT ?`,
    ['u1', 20],
  )
  assert.deepEqual(fixedCompound.unscopedSearches, [])

  const updateWithSetSubquery = analyzeQuery(
    db,
    `UPDATE alert SET read = (SELECT 1 FROM room WHERE id = ?) WHERE user_id = ? AND room_id = ? AND read = ? AND post_seq <= ?`,
    ['r1', 'u1', 'r1', 0, 100],
  )
  assert.equal(
    updateWithSetSubquery.unscopedSearches.some(r => r.table === 'alert' && /idx_alert_user_room_unread_seq/.test(r.reason)),
    true,
  )
})
