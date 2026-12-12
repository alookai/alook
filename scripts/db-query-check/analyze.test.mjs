import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { Sqlite, analyzeQuery, foreignKeyQueries, migratedDatabase, normalizedSql } from './analyze.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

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

test('SEARCH by a boolean prefix does not prove user scope; primary-key and name ranges do', t => {
  const db = fixture(t)
  db.exec('CREATE TABLE user(id TEXT PRIMARY KEY, isBot INTEGER, name TEXT); CREATE INDEX user_kind ON user(isBot); CREATE INDEX user_name ON user(name); CREATE TABLE scoped(id TEXT PRIMARY KEY, user_id TEXT REFERENCES user(id), status TEXT); CREATE INDEX scoped_status ON scoped(status)')
  const broad = analyzeQuery(db, 'SELECT id FROM user INDEXED BY user_kind WHERE isBot=? AND id IN (SELECT value FROM json_each(?))', [0, '["selected"]'])
  assert.equal(broad.plan.some(row => row.detail.startsWith('SEARCH')), true)
  assert.equal(broad.unscopedSearches[0].table, 'user')
  assert.equal(analyzeQuery(db, 'SELECT * FROM scoped WHERE status=?', ['open']).unscopedSearches.length, 1)
  assert.deepEqual(analyzeQuery(db, 'SELECT id FROM user WHERE id=? AND isBot=0', ['selected']).unscopedSearches, [])
  assert.deepEqual(analyzeQuery(db, 'SELECT id FROM user WHERE name>=? AND name<?', ['ali', 'alj']).unscopedSearches, [])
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
  assert.deepEqual(broad.unscopedSearches.map(({index, columns}) => ({index, columns})), [
    {index: 'user_active', columns: ['isBot', 'retired_at']},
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
  assert.deepEqual(timestamp.unscopedSearches.map(({index}) => index), ['user_retired'])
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

test('historical regression: detects origin/main unread partition scans and correlated mention scans, passes fixed plans', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // 1. origin/main listUnreadMessagesForAgent (INNER JOIN community_message before LEFT JOIN community_read_state)
  const oldAgentUnread = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.last_read_seq, 0)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    LEFT JOIN community_read_state rs ON rs.user_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND m.author_id <> ?
      AND m.seq > COALESCE(rs.last_read_seq, 0)
      AND m.created_at > COALESCE(cm.added_at, sm.joined_at, '')
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const oldAgentRes = analyzeQuery(db, oldAgentUnread, ['b1', 'b1', 'b1', '["c1"]', 'b1', 50])
  assert.equal(oldAgentRes.error, undefined)
  assert.equal(oldAgentRes.unscopedSearches.some(r => r.table === 'community_message' && r.index === 'idx_message_channel_seq' && r.unboundedColumn === 'seq'), true)

  const fixedAgentUnread = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.last_read_seq, 0)
    FROM community_channel c
    LEFT JOIN community_read_state rs ON rs.user_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND m.author_id <> ?
      AND (
        (rs.id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.last_read_seq, 0) AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
        OR
        (rs.id IS NULL AND m.channel_id = c.id AND +m.seq > 0 AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
      )
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const fixedAgentRes = analyzeQuery(db, fixedAgentUnread, ['b1', 'b1', 'b1', '["c1"]', 'b1', 50])
  assert.equal(fixedAgentRes.error, undefined)
  assert.deepEqual(fixedAgentRes.scans, [])
  assert.deepEqual(fixedAgentRes.unscopedSearches, [])

  // 2. origin/main listEligibleUnreadChannels (partition scan + 2 correlated idx_mention_user_read scans)
  const oldAttention = `
    SELECT c.id,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND cm.read = 0) THEN 1 ELSE 0 END),
      MAX(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND cm.read = 0) THEN m.seq ELSE NULL END)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    INNER JOIN community_server s ON s.id = c.server_id
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND c.archived = 0
      AND m.author_id <> ?
      AND ((rs.id IS NOT NULL AND m.seq > COALESCE(rs.last_read_seq, 0)) OR (rs.id IS NULL AND m.created_at > sm.joined_at))
    GROUP BY c.id
  `
  const oldAttentionRes = analyzeQuery(db, oldAttention, ['u1', 'u1', 'u1', 'u1', '["c1"]', 'u1'])
  assert.equal(oldAttentionRes.error, undefined)
  assert.equal(oldAttentionRes.unscopedSearches.some(r => r.table === 'community_message' && r.unboundedColumn === 'seq'), true)
  assert.equal(oldAttentionRes.unscopedSearches.filter(r => r.table === 'community_mention' && /^idx_mention_user_read/.test(r.index ?? '')).length, 2)

  const fixedAttention = `
    SELECT c.id,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND +cm.read = 0) THEN 1 ELSE 0 END),
      MAX(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm WHERE cm.user_id = ? AND cm.message_id = m.id AND +cm.read = 0) THEN m.seq ELSE NULL END)
    FROM community_channel c
    INNER JOIN community_server s ON s.id = c.server_id
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND c.archived = 0
      AND m.author_id <> ?
      AND (
        (rs.id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.last_read_seq, 0))
        OR
        (rs.id IS NULL AND m.channel_id = c.id AND m.created_at > sm.joined_at)
      )
    GROUP BY c.id
  `
  const fixedAttentionRes = analyzeQuery(db, fixedAttention, ['u1', 'u1', 'u1', 'u1', '["c1"]', 'u1'])
  assert.equal(fixedAttentionRes.error, undefined)
  assert.deepEqual(fixedAttentionRes.scans, [])
  assert.deepEqual(fixedAttentionRes.unscopedSearches, [])
  assert.equal(fixedAttentionRes.correlatedExistsRisks.length, 2)

  // 3. origin/main listEligibleUnreadDms
  const oldDmUnread = `
    SELECT c.id, COUNT(*)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    INNER JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.relation = 'access' AND cm.user_id <> ?
    INNER JOIN user u ON u.id = cm.user_id
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND u.deletedAt IS NULL AND m.author_id <> ? AND m.seq > COALESCE(rs.last_read_seq, 0)
    GROUP BY c.id, u.id
  `
  const oldDmRes = analyzeQuery(db, oldDmUnread, ['u1', 'u1', '["dm1"]', 'u1'])
  assert.equal(oldDmRes.unscopedSearches.some(r => r.table === 'community_message' && r.unboundedColumn === 'seq'), true)

  const fixedDmUnread = `
    SELECT c.id, COUNT(*)
    FROM community_channel c
    INNER JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.relation = 'access' AND cm.user_id <> ?
    INNER JOIN user u ON u.id = cm.user_id
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND u.deletedAt IS NULL AND m.channel_id = c.id AND m.author_id <> ? AND m.seq > COALESCE(rs.last_read_seq, 0)
    GROUP BY c.id, u.id
  `
  const fixedDmRes = analyzeQuery(db, fixedDmUnread, ['u1', 'u1', '["dm1"]', 'u1'])
  assert.deepEqual(fixedDmRes.scans, [])
  assert.deepEqual(fixedDmRes.unscopedSearches, [])
})

test('dropped cursor range bounds and full-partition GROUP BY MAX/MIN are flagged while bounded forms pass', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // Dropped cursor range bound on (channel_id, created_at)
  const badCursor = `
    SELECT id FROM community_message
    WHERE channel_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
    ORDER BY created_at ASC, id ASC LIMIT ?
  `
  const badCursorRes = analyzeQuery(db, badCursor, ['c1', '2026-12-01', '2026-12-01', 'm1', 51])
  assert.equal(badCursorRes.unscopedSearches.some(r => r.index === 'idx_message_channel_created' && r.unboundedColumn === 'created_at'), true)

  const goodCursor = `
    SELECT id FROM community_message
    WHERE channel_id = ? AND created_at >= ? AND (created_at > ? OR (created_at = ? AND id > ?))
    ORDER BY created_at ASC, id ASC LIMIT ?
  `
  const goodCursorRes = analyzeQuery(db, goodCursor, ['c1', '2026-12-01', '2026-12-01', '2026-12-01', 'm1', 51])
  assert.deepEqual(goodCursorRes.unscopedSearches, [])

  // Full-partition GROUP BY MAX vs O(1) correlated scalar MAX & early-exit scalar MAX
  const badGroupMax = `
    SELECT channel_id, MAX(created_at) FROM community_message WHERE channel_id IN (?, ?) GROUP BY channel_id
  `
  assert.equal(analyzeQuery(db, badGroupMax, ['c1', 'c2']).unscopedSearches.some(r => r.unboundedColumn === 'created_at'), true)

  const goodScalarMax = `
    SELECT CAST(t.value AS TEXT) AS cid,
      (SELECT MAX(m.created_at) FROM community_message m WHERE m.channel_id = CAST(t.value AS TEXT))
    FROM json_each(?) AS t
  `
  assert.deepEqual(analyzeQuery(db, goodScalarMax, ['["c1","c2"]']).unscopedSearches, [])

  const goodEarlyExitMax = `SELECT MAX(created_at) FROM community_message WHERE channel_id = ? AND id != ?`
  assert.deepEqual(analyzeQuery(db, goodEarlyExitMax, ['c1', 'm1']).unscopedSearches, [])

  // Correlated subquery using COALESCE(outer.col, 0) preserves outer seek correlation
  const coalesceCorrelated = `
    SELECT m.id FROM community_message m
    LEFT JOIN community_read_state rs ON rs.user_id = ? AND rs.channel_id = ?
    WHERE m.id = ? AND NOT EXISTS (
      SELECT 1 FROM community_message om
      WHERE om.channel_id = ? AND om.seq > COALESCE(rs.last_read_seq, 0)
    )
  `
  assert.deepEqual(analyzeQuery(db, coalesceCorrelated, ['u1', 'c1', 'm1', 'c1']).unscopedSearches, [])
})

test('historical regression (Batch 2): detects OFFSET, post-seek PK, Cartesian join, open-ended upper bound, STAT4 partial-index bind-peek, DISTINCT/GROUP BY ordered-stream scans, and top-N TEMP B-TREE while passing fixed plans', t => {
  const db = migratedDatabase(repoRoot)
  t.after(() => db.close())

  // 1. P0-1: OFFSET pruning vs bounded cutoff probe + keyset range delete
  const badOffset = `
    DELETE FROM community_bot_activity_event
    WHERE bot_id = ? AND id IN (
      SELECT id FROM community_bot_activity_event
      WHERE bot_id = ? ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 500
    )
  `
  assert.equal(
    analyzeQuery(db, badOffset, ['b1', 'b1']).unscopedSearches.some(r => r.opcode === 'OffsetLimit'),
    true,
  )
  const goodCutoffProbe = `
    SELECT created_at, id FROM community_bot_activity_event
    WHERE bot_id = ? ORDER BY created_at DESC, id DESC LIMIT 501
  `
  assert.deepEqual(analyzeQuery(db, goodCutoffProbe, ['b1']).unscopedSearches, [])
  const goodCutoffDelete = `
    DELETE FROM community_bot_activity_event
    WHERE bot_id = ? AND (created_at, id) <= (?, ?)
  `
  assert.deepEqual(analyzeQuery(db, goodCutoffDelete, ['b1', '2026-01-01', 'e1']).unscopedSearches, [])

  // 2. P0-2: post-seek PK filter on secondary index vs unary `+` forcing PK lookup
  const badPostSeekPk = `
    SELECT id, channel_id, content FROM community_message
    WHERE id IN (?, ?, ?) AND channel_id IN (?)
  `
  assert.equal(
    analyzeQuery(db, badPostSeekPk, ['m1', 'm2', 'm3', 'c1']).unscopedSearches.some(r => /filters primary key id post-seek/.test(r.reason)),
    true,
  )
  const goodPkLookup = `
    SELECT id, channel_id, content FROM community_message
    WHERE id IN (?, ?, ?) AND +channel_id IN (?)
  `
  assert.deepEqual(analyzeQuery(db, goodPkLookup, ['m1', 'm2', 'm3', 'c1']).unscopedSearches, [])

  // 3. P0-3: Cartesian nested-loop join + open-ended upper-bound seq<=? vs CROSS JOIN mention->message
  const badMentionMark = `
    UPDATE community_mention SET read = 1 WHERE id IN (
      SELECT cm.id FROM community_mention cm
      INNER JOIN community_message m ON m.id = cm.message_id
      WHERE cm.user_id = ? AND cm.read = 0 AND m.channel_id = ? AND m.seq <= ?
    )
  `
  const badMentionRes = analyzeQuery(db, badMentionMark, ['u1', 'c1', 42])
  assert.equal(badMentionRes.unscopedSearches.some(r => /open-ended upper-bound range on seq/.test(r.reason)), true)
  assert.equal(badMentionRes.unscopedSearches.some(r => /Cartesian product/.test(r.reason)), true)

  const goodMentionMark = `
    UPDATE community_mention SET read = 1 WHERE id IN (
      SELECT cm.id FROM community_mention cm
      CROSS JOIN community_message m
      WHERE cm.user_id = ? AND cm.read = 0 AND m.id = cm.message_id AND m.channel_id = ? AND m.seq <= ?
    )
  `
  assert.deepEqual(analyzeQuery(db, goodMentionMark, ['u1', 'c1', 42]).unscopedSearches, [])

  // 4. P1-5 + STAT4 parity: parameterized partial-index predicate vs SQL literal predicate
  const badPartialParam = `
    SELECT id FROM community_diagnostic_report
    WHERE owner_user_id = ? AND agent_id = ? AND status = ? LIMIT ?
  `
  assert.equal(
    analyzeQuery(db, badPartialParam, ['u1', 'a1', 'pending', 1]).unscopedSearches.some(r => /STAT4 bind-peeking/.test(r.reason)),
    true,
  )
  const goodPartialLiteral = `
    SELECT id FROM community_diagnostic_report
    WHERE owner_user_id = ? AND agent_id = ? AND status = 'pending' LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, goodPartialLiteral, ['u1', 'a1', 1]).unscopedSearches, [])

  // Equivalent non-partial fallback (uq_community_message_channel_seq -> idx_message_channel_seq) must NOT false-positive
  const equivalentFallback = `SELECT id FROM community_message WHERE channel_id = ? AND seq = ? LIMIT 1`
  assert.deepEqual(analyzeQuery(db, equivalentFallback, ['c1', 5]).unscopedSearches, [])

  // 5. P1-6: unbounded prefix seek feeding top-N USE TEMP B-TREE FOR ORDER BY + LIMIT vs bounded MULTI-INDEX OR
  const badForumInbox = `
    WITH forum_ids(value) AS (SELECT CAST(value AS TEXT) FROM json_each(?))
    SELECT m.id, m.created_at
    FROM forum_ids
    CROSS JOIN community_channel c
    CROSS JOIN community_message m
    INNER JOIN community_channel child ON child.parent_channel_id = c.id AND child.parent_message_id = m.id
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    WHERE c.id = forum_ids.value AND m.channel_id = c.id
      AND c.parent_channel_id IS NULL AND c.type = 'forum' AND c.archived = 0 AND child.archived = 0
      AND ((rs.id IS NOT NULL AND m.seq > COALESCE(rs.last_read_seq, 0))
        OR (rs.id IS NULL AND m.created_at > sm.joined_at))
    ORDER BY m.created_at DESC, m.seq DESC, m.id DESC
    LIMIT ?
  `
  assert.equal(
    analyzeQuery(db, badForumInbox, ['["f1"]', 'u1', 'u1', 20]).unscopedSearches.some(r => /USE TEMP B-TREE FOR ORDER BY with LIMIT/.test(r.reason)),
    true,
  )
  const goodForumInbox = `
    WITH forum_ids(value) AS (SELECT CAST(value AS TEXT) FROM json_each(?))
    SELECT m.id, m.created_at
    FROM forum_ids
    CROSS JOIN community_channel c
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN community_read_state rs ON rs.channel_id = c.id AND rs.user_id = ?
    CROSS JOIN community_message m
    CROSS JOIN community_channel child
    WHERE c.id = forum_ids.value
      AND child.parent_channel_id = c.id AND child.parent_message_id = m.id
      AND c.parent_channel_id IS NULL AND c.type = 'forum' AND c.archived = 0 AND child.archived = 0
      AND ((rs.id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.last_read_seq, 0))
        OR (rs.id IS NULL AND m.channel_id = c.id AND m.created_at > sm.joined_at))
    ORDER BY m.created_at DESC, m.seq DESC, m.id DESC
    LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, goodForumInbox, ['["f1"]', 'u1', 'u1', 20]).unscopedSearches, [])

  // 6. P2-7a: ordered-stream prefix seek feeding USE TEMP B-TREE FOR DISTINCT vs covering index scan
  const badDistinctTags = `
    SELECT DISTINCT t.tag
    FROM community_message_tag t
    INNER JOIN community_message m ON m.id = t.message_id
    WHERE m.channel_id = ?
    ORDER BY t.tag ASC
  `
  assert.equal(
    analyzeQuery(db, badDistinctTags, ['c1']).unscopedSearches.some(r => /USE TEMP B-TREE FOR DISTINCT\/GROUP BY/.test(r.reason)),
    true,
  )
  const goodDistinctTags = `
    SELECT DISTINCT tag FROM community_message_tag WHERE channel_id = ? ORDER BY tag ASC
  `
  assert.deepEqual(analyzeQuery(db, goodDistinctTags, ['c1']).unscopedSearches, [])

  // 7. Negative controls: joined-table equality check is not post-seek PK; EXISTS semi-join is not Cartesian
  const joinedPlanLookup = `
    SELECT p.id, e.value_json
    FROM product_plan p
    INNER JOIN product_plan_entitlement e ON e.plan_id = p.id AND e.entitlement_key = ?
    WHERE p.is_default = ? AND p.is_active = ?
    LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, joinedPlanLookup, ['bots.max', 1, 1, 1]).unscopedSearches, [])

  // 8. IN (...) + literal IS NULL planner trap: single-element IN (?) looks safe locally
  //    but degrades to literal-NULL index idx_channel_parent once IN has multiple server IDs.
  const badChannelServerIn = `
    SELECT c.id
    FROM community_channel c
    LEFT JOIN community_category cat ON cat.id = c.category_id
    WHERE c.server_id IN (?) AND c.parent_channel_id IS NULL
  `
  assert.equal(
    analyzeQuery(db, badChannelServerIn, ['srv_1']).unscopedSearches.some(r => /multi-element IN \(\.\.\.\) with IS NULL/.test(r.reason)),
    true,
  )
  const goodChannelServerJsonEach = `
    SELECT c.id
    FROM (SELECT CAST(value AS TEXT) AS sid FROM json_each(?)) s
    CROSS JOIN community_channel c
    LEFT JOIN community_category cat ON cat.id = c.category_id
    WHERE c.server_id = s.sid AND c.parent_channel_id IS NULL
  `
  assert.deepEqual(
    analyzeQuery(db, goodChannelServerJsonEach, ['["srv_1","srv_2","srv_3","srv_4"]']).unscopedSearches,
    [],
  )
})
