import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { analyzeQuery, openMigratedDatabase } from '../lib.mjs'
import { alookConfig } from '../config.mjs'

function openAlookDb(t) {
  const db = openMigratedDatabase(resolve(alookConfig.root, alookConfig.migrationsDir), {
    root: alookConfig.root,
    sqliteResolveFrom: alookConfig.sqlite.resolveFrom,
  })
  t.after(() => db.close())
  return db
}

test('historical regression: detects origin/main unread partition scans and correlated mention scans, passes fixed plans', t => {
  const db = openAlookDb(t)

  const oldAgentUnread = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.read_seq, 0)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND m.author_id <> ?
      AND m.seq > COALESCE(rs.read_seq, 0)
      AND m.created_at > COALESCE(cm.added_at, sm.joined_at, '')
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const oldAgentRes = analyzeQuery(db, oldAgentUnread, ['b1', 'b1', 'b1', '["c1"]', 'b1', 50])
  assert.equal(oldAgentRes.error, undefined)
  assert.equal(oldAgentRes.unscopedSearches.some(r => r.table === 'community_message' && r.index === 'idx_message_channel_seq' && r.unboundedColumn === 'seq'), true)

  const fixedAgentUnread = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.read_seq, 0)
    FROM community_channel c
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND m.author_id <> ?
      AND (
        (rs.read_message_id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.read_seq, 0) AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
        OR
        (rs.read_message_id IS NULL AND m.channel_id = c.id AND +m.seq > 0 AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
      )
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const fixedAgentRes = analyzeQuery(db, fixedAgentUnread, ['b1', 'b1', 'b1', '["c1"]', 'b1', 50])
  assert.equal(fixedAgentRes.error, undefined)
  assert.deepEqual(fixedAgentRes.scans, [])
  assert.deepEqual(fixedAgentRes.unscopedSearches, [])

  const oldAttention = `
    SELECT c.id,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm INDEXED BY idx_mention_user_read WHERE cm.user_id = ? AND cm.message_id = m.id AND cm.read = 0) THEN 1 ELSE 0 END),
      MAX(CASE WHEN EXISTS(SELECT 1 FROM community_mention cm INDEXED BY idx_mention_user_read WHERE cm.user_id = ? AND cm.message_id = m.id AND cm.read = 0) THEN m.seq ELSE NULL END)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    INNER JOIN community_server s ON s.id = c.server_id
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND c.archived = 0
      AND m.author_id <> ?
      AND ((rs.read_message_id IS NOT NULL AND m.seq > COALESCE(rs.read_seq, 0)) OR (rs.read_message_id IS NULL AND m.created_at > sm.joined_at))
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
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND c.archived = 0
      AND m.author_id <> ?
      AND (
        (rs.read_message_id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.read_seq, 0))
        OR
        (rs.read_message_id IS NULL AND m.channel_id = c.id AND m.created_at > sm.joined_at)
      )
    GROUP BY c.id
  `
  const fixedAttentionRes = analyzeQuery(db, fixedAttention, ['u1', 'u1', 'u1', 'u1', '["c1"]', 'u1'])
  assert.equal(fixedAttentionRes.error, undefined)
  assert.deepEqual(fixedAttentionRes.scans, [])
  assert.deepEqual(fixedAttentionRes.unscopedSearches, [])
  assert.equal(fixedAttentionRes.correlatedExistsRisks.length, 2)

  const oldDmUnread = `
    SELECT c.id, COUNT(*)
    FROM community_channel c
    INNER JOIN community_message m ON m.channel_id = c.id
    INNER JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.relation = 'access' AND cm.user_id <> ?
    INNER JOIN user u ON u.id = cm.user_id
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND u.deletedAt IS NULL AND m.author_id <> ? AND m.seq > COALESCE(rs.read_seq, 0)
    GROUP BY c.id, u.id
  `
  const oldDmRes = analyzeQuery(db, oldDmUnread, ['u1', 'u1', '["dm1"]', 'u1'])
  assert.equal(oldDmRes.unscopedSearches.some(r => r.table === 'community_message' && r.unboundedColumn === 'seq'), true)

  const fixedDmUnread = `
    SELECT c.id, COUNT(*)
    FROM community_channel c
    INNER JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.relation = 'access' AND cm.user_id <> ?
    INNER JOIN user u ON u.id = cm.user_id
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND u.deletedAt IS NULL AND m.channel_id = c.id AND m.author_id <> ? AND m.seq > COALESCE(rs.read_seq, 0)
    GROUP BY c.id, u.id
  `
  const fixedDmRes = analyzeQuery(db, fixedDmUnread, ['u1', 'u1', '["dm1"]', 'u1'])
  assert.deepEqual(fixedDmRes.scans, [])
  assert.deepEqual(fixedDmRes.unscopedSearches, [])
})

test('dropped cursor range bounds and full-partition GROUP BY MAX/MIN are flagged while bounded forms pass', t => {
  const db = openAlookDb(t)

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

  const coalesceCorrelated = `
    SELECT m.id FROM community_message m
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = ?
    WHERE m.id = ? AND NOT EXISTS (
      SELECT 1 FROM community_message om
      WHERE om.channel_id = ? AND om.seq > COALESCE(rs.read_seq, 0)
    )
  `
  assert.deepEqual(analyzeQuery(db, coalesceCorrelated, ['u1', 'c1', 'm1', 'c1']).unscopedSearches, [])
})

test('historical regression (Batch 2): detects OFFSET, post-seek PK, Cartesian join, open-ended upper bound, STAT4 partial-index bind-peek, DISTINCT/GROUP BY ordered-stream scans, and top-N TEMP B-TREE while passing fixed plans', t => {
  const db = openAlookDb(t)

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

  const badMentionMark = `
    UPDATE community_mention SET read = 1 WHERE id IN (
      SELECT cm.id FROM community_mention cm INDEXED BY idx_mention_user_read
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

  const equivalentFallback = `SELECT id FROM community_message WHERE channel_id = ? AND seq = ? LIMIT 1`
  assert.deepEqual(analyzeQuery(db, equivalentFallback, ['c1', 5]).unscopedSearches, [])

  const badForumInbox = `
    WITH forum_ids(value) AS (SELECT CAST(value AS TEXT) FROM json_each(?))
    SELECT m.id, m.created_at
    FROM forum_ids
    CROSS JOIN community_channel c
    CROSS JOIN community_message m
    INNER JOIN community_channel child ON child.parent_channel_id = c.id AND child.parent_message_id = m.id
    INNER JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    WHERE c.id = forum_ids.value AND m.channel_id = c.id
      AND c.parent_channel_id IS NULL AND c.type = 'forum' AND c.archived = 0 AND child.archived = 0
      AND ((rs.read_message_id IS NOT NULL AND m.seq > COALESCE(rs.read_seq, 0))
        OR (rs.read_message_id IS NULL AND m.created_at > sm.joined_at))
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
    LEFT JOIN account_channel_cursor rs ON rs.channel_id = c.id AND rs.account_id = ?
    CROSS JOIN community_message m
    CROSS JOIN community_channel child
    WHERE c.id = forum_ids.value
      AND child.parent_channel_id = c.id AND child.parent_message_id = m.id
      AND c.parent_channel_id IS NULL AND c.type = 'forum' AND c.archived = 0 AND child.archived = 0
      AND ((rs.read_message_id IS NOT NULL AND m.channel_id = c.id AND m.seq > COALESCE(rs.read_seq, 0))
        OR (rs.read_message_id IS NULL AND m.channel_id = c.id AND m.created_at > sm.joined_at))
    ORDER BY m.created_at DESC, m.seq DESC, m.id DESC
    LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, goodForumInbox, ['["f1"]', 'u1', 'u1', 20]).unscopedSearches, [])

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

  const joinedPlanLookup = `
    SELECT p.id, e.value_json
    FROM product_plan p
    INNER JOIN product_plan_entitlement e ON e.plan_id = p.id AND e.entitlement_key = ?
    WHERE p.is_default = ? AND p.is_active = ?
    LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, joinedPlanLookup, ['bots.max', 1, 1, 1]).unscopedSearches, [])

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

test('historical regression: detects duplicate same-direction seq range predicates in listMessagesBySeq, passes collapsed bound', t => {
  const db = openAlookDb(t)

  const preFixAfter = `
    SELECT id, author_id, content, created_at, channel_id, seq, reply_to_id, type, embeds
    FROM community_message
    WHERE ((channel_id = ? AND deleted_at IS NULL) AND seq > ? AND seq > ?)
    ORDER BY seq ASC
    LIMIT ?
  `
  const badRes = analyzeQuery(db, preFixAfter, ['c1', 0, 49950, 51])
  assert.equal(badRes.error, undefined)
  assert.equal(
    badRes.unscopedSearches.some(r => r.table === 'community_message' && r.index === 'idx_message_channel_seq' && r.unboundedColumn === 'seq' && /redundant post-seek range filter/.test(r.reason)),
    true,
  )

  const fixedAfter = `
    SELECT id, author_id, content, created_at, channel_id, seq, reply_to_id, type, embeds
    FROM community_message
    WHERE ((channel_id = ? AND deleted_at IS NULL) AND seq > ?)
    ORDER BY seq ASC
    LIMIT ?
  `
  const goodRes = analyzeQuery(db, fixedAfter, ['c1', 49950, 51])
  assert.equal(goodRes.error, undefined)
  assert.deepEqual(goodRes.scans, [])
  assert.deepEqual(goodRes.unscopedSearches, [])

  const boundedBefore = `
    SELECT id, author_id, content, created_at, channel_id, seq, reply_to_id, type, embeds
    FROM community_message
    WHERE ((channel_id = ? AND deleted_at IS NULL) AND seq > ? AND seq < ?)
    ORDER BY seq DESC
    LIMIT ?
  `
  assert.deepEqual(analyzeQuery(db, boundedBefore, ['c1', 0, 49950, 51]).unscopedSearches, [])
})

test('historical regression (2026-12-16): detects mentionsOnly community_message range scan + EXISTS(community_mention), passes idx_mention_user_channel_seq plan', t => {
  const db = openAlookDb(t)

  const preFixAgentMentions = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.read_seq, 0) AS last_read_seq
    FROM community_channel c
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND m.author_id <> ?
      AND (
        (rs.read_message_id IS NOT NULL AND m.channel_id = c.id AND m.deleted_at IS NULL AND m.seq > COALESCE(rs.read_seq, 0) AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
        OR
        (rs.read_message_id IS NULL AND m.channel_id = c.id AND m.deleted_at IS NULL AND +m.seq > 0 AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
      )
      AND EXISTS (SELECT 1 FROM community_mention men WHERE men.user_id = ? AND men.message_id = m.id)
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const badAgentRes = analyzeQuery(db, preFixAgentMentions, ['b1', 'b1', 'b1', '["c1"]', 'b1', 'b1', 50])
  assert.equal(badAgentRes.error, undefined)
  assert.equal(
    badAgentRes.unscopedSearches.some(r => r.table === 'community_message' && /idx_mention_user_channel_seq/.test(r.reason)),
    true,
  )

  const fixedAgentMentions = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, COALESCE(rs.read_seq, 0) AS last_read_seq
    FROM community_channel c
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = 'access'
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    CROSS JOIN community_mention men
    CROSS JOIN community_message m
    WHERE c.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
      AND men.user_id = ? AND men.channel_id = c.id AND men.message_seq > COALESCE(rs.read_seq, 0)
      AND m.id = men.message_id AND m.channel_id = c.id AND m.deleted_at IS NULL AND m.author_id <> ?
      AND m.created_at > COALESCE(cm.added_at, sm.joined_at, '')
    GROUP BY m.id
    ORDER BY m.channel_id ASC, m.seq ASC LIMIT ?
  `
  const goodAgentRes = analyzeQuery(db, fixedAgentMentions, ['b1', 'b1', 'b1', '["c1"]', 'b1', 'b1', 50])
  assert.equal(goodAgentRes.error, undefined)
  assert.deepEqual(goodAgentRes.scans, [])
  assert.deepEqual(goodAgentRes.unscopedSearches, [])
  assert.equal(goodAgentRes.plan.some(row => row.detail.includes('idx_mention_user_channel_seq')), true)
})

test('historical regression (2026-12-23 v0.1.114): detects OR-collapsed single-channel cursor unread scan and inverted json_each mention update, passes fixed plans', t => {
  const db = openAlookDb(t)

  const preFixSingleChannelUnread = `
    SELECT m.id, m.author_id, m.content, m.created_at, m.channel_id, m.seq, m.reply_to_id, m.type, m.embeds, u.name, u.discriminator
    FROM community_channel c
    LEFT JOIN account_channel_cursor rs ON rs.account_id = ? AND rs.channel_id = c.id
    LEFT JOIN community_channel_member cm ON cm.channel_id = c.id AND cm.user_id = ? AND cm.relation = ?
    LEFT JOIN community_server_member sm ON sm.server_id = c.server_id AND sm.user_id = ?
    CROSS JOIN community_message m
    INNER JOIN user u ON u.id = m.author_id
    WHERE c.id = ? AND m.author_id <> ?
      AND (
        ((rs.read_message_id IS NOT NULL OR COALESCE(rs.floor_seq, 0) > 0)
          AND m.channel_id = c.id AND m.deleted_at IS NULL AND COALESCE(m.type, 'default') != 'system'
          AND m.seq > MAX(COALESCE(rs.read_seq, 0), COALESCE(rs.floor_seq, 0))
          AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
        OR
        (rs.read_message_id IS NULL AND COALESCE(rs.floor_seq, 0) = 0
          AND m.channel_id = c.id AND m.deleted_at IS NULL AND COALESCE(m.type, 'default') != 'system'
          AND +m.seq > 0
          AND m.created_at > COALESCE(cm.added_at, sm.joined_at, ''))
      )
    LIMIT ?
  `
  const badUnread = analyzeQuery(db, preFixSingleChannelUnread, ['b1', 'b1', 'access', 'b1', 'ch1', 'b1', 50])
  assert.equal(badUnread.error, undefined)
  assert.equal(badUnread.unscopedSearches.some(r => r.index === 'idx_message_channel_created' && r.unboundedColumn === 'seq'), true)

  const fixedSingleChannelUnread = preFixSingleChannelUnread.replace(
    `AND m.created_at > COALESCE(cm.added_at, sm.joined_at, '')`,
    `AND +m.created_at > COALESCE(cm.added_at, sm.joined_at, '')`,
  )
  const goodUnread = analyzeQuery(db, fixedSingleChannelUnread, ['b1', 'b1', 'access', 'b1', 'ch1', 'b1', 50])
  assert.equal(goodUnread.error, undefined)
  assert.deepEqual(goodUnread.scans, [])
  assert.deepEqual(goodUnread.unscopedSearches, [])
  assert.equal(goodUnread.plan.some(row => row.detail.includes('idx_message_channel_seq')), true)

  const preFixMentionUpdate = `
    UPDATE community_mention SET read = ? WHERE id IN (
      SELECT community_mention.id
      FROM json_each(?) AS mention_target
      INNER JOIN community_mention
        ON community_mention.user_id = ? AND community_mention.read = ?
        AND community_mention.channel_id = CAST(json_extract(mention_target.value, '$[0]') AS TEXT)
        AND community_mention.message_seq <= CAST(json_extract(mention_target.value, '$[1]') AS INTEGER)
    )
  `
  const badMention = analyzeQuery(db, preFixMentionUpdate, [1, '[["ch1",100]]', 'u1', 0])
  assert.equal(badMention.error, undefined)
  assert.equal(badMention.unscopedSearches.some(r => r.table === 'community_mention' && /CROSS JOIN/.test(r.reason)), true)

  const fixedMentionUpdate = `
    UPDATE community_mention SET read = ? WHERE id IN (
      SELECT community_mention.id
      FROM json_each(?) AS mention_target
      CROSS JOIN community_mention
      WHERE community_mention.user_id = ? AND community_mention.read = 0
        AND community_mention.channel_id = CAST(json_extract(mention_target.value, '$[0]') AS TEXT)
        AND community_mention.message_seq <= CAST(json_extract(mention_target.value, '$[1]') AS INTEGER)
    )
  `
  const goodMention = analyzeQuery(db, fixedMentionUpdate, [1, '[["ch1",100]]', 'u1'])
  assert.equal(goodMention.error, undefined)
  assert.deepEqual(goodMention.scans, [])
  assert.deepEqual(goodMention.unscopedSearches, [])
  assert.equal(goodMention.plan.some(row => row.detail.includes('idx_mention_user_channel_unread_seq')), true)
})

test('historical regression (2026-12-24 v0.1.114): detects bound-param partial-index misses on community_mention and community_bot_task_event, passes literal fixes', t => {
  const db = openAlookDb(t)

  const preFixCursorMentionClear = `
    UPDATE community_mention SET read = ?
    WHERE EXISTS (
      SELECT 1 FROM community_message
      WHERE community_message.channel_id = ? AND community_message.seq = ? AND community_message.id = ?
    )
      AND community_mention.user_id = ?
      AND community_mention.channel_id = ?
      AND community_mention.read = ?
      AND community_mention.message_seq <= ?
    RETURNING id
  `
  const badCursorMention = analyzeQuery(db, preFixCursorMentionClear, [1, 'ch1', 100, 'm100', 'u1', 'ch1', 0, 100])
  assert.equal(badCursorMention.error, undefined)
  assert.equal(
    badCursorMention.unscopedSearches.some(r => r.table === 'community_mention' && /idx_mention_user_channel_unread_seq/.test(r.reason)),
    true,
  )

  const fixedCursorMentionClear = preFixCursorMentionClear.replace(
    'AND community_mention.read = ?',
    'AND community_mention.read = 0',
  )
  const goodCursorMention = analyzeQuery(db, fixedCursorMentionClear, [1, 'ch1', 100, 'm100', 'u1', 'ch1', 100])
  assert.equal(goodCursorMention.error, undefined)
  assert.deepEqual(goodCursorMention.scans, [])
  assert.deepEqual(goodCursorMention.unscopedSearches, [])
  assert.equal(goodCursorMention.plan.some(row => row.detail.includes('idx_mention_user_channel_unread_seq')), true)

  const preFixBotTaskDone = `
    SELECT community_bot_task_event.bot_id, community_bot_task_event.message_id, community_bot_task_event.note, community_bot_task_event.created_at
    FROM json_each(?) AS active_msg
    CROSS JOIN community_bot_task_event
    WHERE community_bot_task_event.message_id = CAST(active_msg.value AS TEXT)
      AND community_bot_task_event.kind = ?
  `
  const badBotTaskDone = analyzeQuery(db, preFixBotTaskDone, ['["m1"]', 'done'])
  assert.equal(badBotTaskDone.error, undefined)
  assert.equal(
    badBotTaskDone.unscopedSearches.some(r => r.table === 'community_bot_task_event' && /idx_bot_task_event_done_message_created/.test(r.reason)),
    true,
  )

  const fixedBotTaskDone = preFixBotTaskDone.replace(
    'AND community_bot_task_event.kind = ?',
    "AND community_bot_task_event.kind = 'done'",
  )
  const goodBotTaskDone = analyzeQuery(db, fixedBotTaskDone, ['["m1"]'])
  assert.equal(goodBotTaskDone.error, undefined)
  assert.deepEqual(goodBotTaskDone.scans, [])
  assert.deepEqual(goodBotTaskDone.unscopedSearches, [])
  assert.equal(goodBotTaskDone.plan.some(row => row.detail.includes('idx_bot_task_event_done_message_created')), true)
})
