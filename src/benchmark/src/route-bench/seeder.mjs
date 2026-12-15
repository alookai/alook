import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import {
  MAX_ROWS_PER_INSERT,
  MAX_SQL_CHUNK_FILE_BYTES,
  MAX_SQL_STATEMENT_BYTES,
  SCALE_GLOB_PATTERN,
  assertScalePrefixId,
} from './constants.mjs'
import { buildRouteBenchAccounts, resolveRouteBenchAuthConfig } from './auth.mjs'
import { assertSafeD1Target, runWranglerD1 } from './d1-guard.mjs'
import { buildScaleTopology } from './topology.mjs'

const DELETE_CHANNELS_PER_STATEMENT = 5

export const TEARDOWN_CHANNEL_DISCOVERY_SQL =
  `SELECT "id" FROM "community_channel" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' ORDER BY ("parent_channel_id" IS NULL) ASC, "id" ASC;`

export const TEARDOWN_VERIFY_TABLES = Object.freeze([
  { table: 'user', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'session', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "userId" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_server', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_server_member', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_category', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_channel', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_channel_member', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_friendship', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "requester_id" GLOB '${SCALE_GLOB_PATTERN}' OR "addressee_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_message', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}' OR "author_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_message_seq', predicate: `"channel_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_read_state', predicate: `"id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_read_state_revision', predicate: `"user_id" GLOB '${SCALE_GLOB_PATTERN}'` },
  { table: 'community_forum_post_count', predicate: `"server_id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}'` },
])

function sqlLit(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid SQL numeric value: ${value}`)
    return String(value)
  }
  return `'${String(value).replaceAll("'", "''")}'`
}

function pad(n, width = 4) {
  return String(n).padStart(width, '0')
}

export function assertBoundedSqlStatement(sql, maxBytes = MAX_SQL_STATEMENT_BYTES) {
  const bytes = Buffer.byteLength(sql, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`Generated SQL statement exceeds ${maxBytes} bytes (${bytes} bytes)`)
  }
  return bytes
}

function buildInsertStatements(prefixSql, rows, suffixSql, { maxRows = MAX_ROWS_PER_INSERT, maxBytes = MAX_SQL_STATEMENT_BYTES } = {}) {
  const statements = []
  let batch = []
  let currentBytes = Buffer.byteLength(prefixSql, 'utf8') + Buffer.byteLength(suffixSql, 'utf8') + 8

  const flush = () => {
    if (batch.length === 0) return
    const stmt = `${prefixSql}\n  ${batch.join(',\n  ')}\n${suffixSql}`
    assertBoundedSqlStatement(stmt, maxBytes)
    statements.push(stmt)
    batch = []
    currentBytes = Buffer.byteLength(prefixSql, 'utf8') + Buffer.byteLength(suffixSql, 'utf8') + 8
  }

  for (const rowSql of rows) {
    const rowBytes = Buffer.byteLength(rowSql, 'utf8') + 4
    if (batch.length > 0 && (batch.length >= maxRows || currentBytes + rowBytes > maxBytes)) {
      flush()
    }
    batch.push(rowSql)
    currentBytes += rowBytes
  }
  flush()
  return statements
}

export function packSqlChunks(statements, maxChunkBytes = MAX_SQL_CHUNK_FILE_BYTES) {
  const chunks = []
  let current = []
  let currentBytes = 0
  let maxStatementBytes = 0

  for (const stmt of statements) {
    const stmtBytes = assertBoundedSqlStatement(stmt)
    if (stmtBytes > maxStatementBytes) maxStatementBytes = stmtBytes
    const added = stmtBytes + 2
    if (current.length > 0 && currentBytes + added > maxChunkBytes) {
      chunks.push(`${current.join('\n\n')}\n`)
      current = []
      currentBytes = 0
    }
    current.push(stmt)
    currentBytes += added
  }
  if (current.length > 0) {
    chunks.push(`${current.join('\n\n')}\n`)
  }

  return { chunks, statementCount: statements.length, maxStatementBytes }
}

function messageContentFor(kind, channelId, seq) {
  const mod = seq % 5
  if (mod === 0) return `[${kind}] #${seq} in ${channelId}: **route-switch benchmark** verifying \`virtualized\` list layout and fast hydration.`
  if (mod === 1) return `[${kind}] #${seq}: follow-up status update with *inline emphasis* and \`seq_${seq}\` marker.`
  if (mod === 2) return `[${kind}] #${seq}:\n- Item A for ${channelId}\n- Item B checking scroll anchoring at seq ${seq}`
  if (mod === 3) return `> Quoted benchmark note #${seq}\n\nConfirming deterministic high-cardinality message row rendering.`
  return `[${kind}] #${seq}: quick benchmark message for route switching (${channelId}).`
}

export function buildRouteBenchSeedChunks({
  topology,
  accounts,
  nowIso = new Date().toISOString(),
}) {
  if (!accounts || accounts.length < topology.users.length) {
    throw new Error(`Expected at least ${topology.users.length} route-bench accounts, got ${accounts?.length ?? 0}`)
  }

  const statements = []
  const nowLit = sqlLit(nowIso)

  // 1. Users
  const userRows = accounts.slice(0, topology.users.length).map(acc => {
    assertScalePrefixId(acc.userId, 'userId')
    return `(${sqlLit(acc.userId)}, ${sqlLit(acc.name)}, ${sqlLit(acc.email)}, 1, 0, ${nowLit}, ${nowLit}, 0, ${sqlLit(acc.discriminator)})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "avatarVersion", "createdAt", "updatedAt", "isBot", "discriminator") VALUES',
    userRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "email" = excluded."email",\n  "emailVerified" = 1,\n  "updatedAt" = excluded."updatedAt",\n  "deletedAt" = NULL,\n  "discriminator" = excluded."discriminator";',
  ))

  // 2. Sessions (viewer + peers so any seeded account can authenticate cleanly if needed)
  const sessionRows = accounts.slice(0, topology.users.length).map(acc => {
    assertScalePrefixId(acc.sessionId, 'sessionId')
    return `(${sqlLit(acc.sessionId)}, ${sqlLit(acc.userId)}, ${sqlLit(acc.token)}, ${sqlLit(acc.expiresAt)}, ${nowLit}, ${nowLit})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt") VALUES',
    sessionRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "userId" = excluded."userId",\n  "token" = excluded."token",\n  "expiresAt" = excluded."expiresAt",\n  "updatedAt" = excluded."updatedAt";',
  ))

  // 3. Servers
  const serverRows = topology.servers.map(srv =>
    `(${sqlLit(srv.id)}, ${sqlLit(srv.name)}, ${sqlLit(srv.discriminator)}, ${sqlLit(srv.description)}, 0, ${sqlLit(srv.ownerId)}, ${sqlLit(srv.createdAt)}, 'everyone', 'everyone', 'all')`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_server" ("id", "name", "discriminator", "description", "official", "owner_id", "created_at", "invite_policy", "private_channel_create_policy", "default_notification_level") VALUES',
    serverRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "description" = excluded."description";',
  ))

  // 4. Server memberships (viewer as owner on every server)
  const serverMemberRows = topology.servers.map((srv, idx) => {
    const memberId = assertScalePrefixId(`lt_scale_sm_${pad(idx + 1)}`, 'serverMemberId')
    return `(${sqlLit(memberId)}, ${sqlLit(srv.id)}, ${sqlLit(topology.viewer.id)}, 'owner', ${sqlLit(srv.createdAt)})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_server_member" ("id", "server_id", "user_id", "role", "joined_at") VALUES',
    serverMemberRows,
    'ON CONFLICT("server_id", "user_id") DO UPDATE SET "role" = excluded."role";',
  ))

  // 5. Categories
  const categoryRows = topology.categories.map(cat =>
    `(${sqlLit(cat.id)}, ${sqlLit(cat.serverId)}, ${sqlLit(cat.name)}, ${sqlLit(cat.position)}, ${sqlLit(cat.isPrivate)}, ${sqlLit(cat.creatorId)})`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_category" ("id", "server_id", "name", "position", "private", "creator_id") VALUES',
    categoryRows,
    'ON CONFLICT("server_id", "name") DO UPDATE SET "position" = excluded."position";',
  ))

  // 6. Top-level server channels (text + forum) and DM channels (migration 0160 compatible)
  const topChannelRows = topology.topChannels.map(ch =>
    `(${sqlLit(ch.id)}, ${sqlLit(ch.serverId)}, ${sqlLit(ch.categoryId)}, ${sqlLit(ch.name)}, ${sqlLit(ch.type)}, ${sqlLit(ch.topic)}, ${sqlLit(ch.position)}, NULL, ${sqlLit(ch.creatorId)}, ${sqlLit(ch.messageCount)}, 0, NULL, ${sqlLit(ch.lastMessageAt)}, ${sqlLit(ch.createdAt)}, 'everyone', 'write', NULL)`,
  )
  const dmChannelRows = topology.dms.map(dm =>
    `(${sqlLit(dm.id)}, NULL, NULL, NULL, 'dm', '', 0, NULL, ${sqlLit(topology.viewer.id)}, ${sqlLit(dm.messageCount)}, 0, NULL, ${sqlLit(dm.lastMessageAt)}, ${sqlLit(dm.createdAt)}, 'everyone', 'write', NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
    [...topChannelRows, ...dmChannelRows],
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
  ))

  // 7. DM access members + accepted friendships (required for interactive DM composer)
  const dmMemberRows = []
  topology.dms.forEach((dm, idx) => {
    const selfRowId = assertScalePrefixId(`lt_scale_cm_dm_a_${pad(idx + 1)}`, 'channelMemberId')
    const peerRowId = assertScalePrefixId(`lt_scale_cm_dm_b_${pad(idx + 1)}`, 'channelMemberId')
    dmMemberRows.push(`(${sqlLit(selfRowId)}, ${sqlLit(dm.id)}, ${sqlLit(topology.viewer.id)}, 'access', 'added', ${sqlLit(dm.createdAt)}, 0)`)
    dmMemberRows.push(`(${sqlLit(peerRowId)}, ${sqlLit(dm.id)}, ${sqlLit(dm.peerUserId)}, 'access', 'added', ${sqlLit(dm.createdAt)}, 0)`)
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel_member" ("id", "channel_id", "user_id", "relation", "source", "added_at", "has_unread") VALUES',
    dmMemberRows,
    'ON CONFLICT("channel_id", "user_id", "relation") DO UPDATE SET "has_unread" = excluded."has_unread";',
  ))

  const friendshipRows = topology.friendships.map(fr =>
    `(${sqlLit(fr.id)}, ${sqlLit(fr.requesterId)}, ${sqlLit(fr.addresseeId)}, 'accepted', ${sqlLit(fr.createdAt)}, ${sqlLit(fr.updatedAt)}, ${sqlLit(fr.resolvedAt)})`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_friendship" ("id", "requester_id", "addressee_id", "status", "created_at", "updated_at", "resolved_at") VALUES',
    friendshipRows,
    'ON CONFLICT("id") DO UPDATE SET "status" = \'accepted\', "updated_at" = excluded."updated_at", "resolved_at" = excluded."resolved_at";',
  ))

  // 8. Forum opener messages (belong to parent forum channel) + forum message_seq
  const forumOpenerRows = topology.forumPosts.map(post =>
    `(${sqlLit(post.openerMessageId)}, ${sqlLit(post.creatorId)}, ${sqlLit(post.openerContent)}, 'default', ${sqlLit(post.createdAt)}, ${sqlLit(post.parentChannelId)}, ${sqlLit(post.openerSeq)})`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message" ("id", "author_id", "content", "type", "created_at", "channel_id", "seq") VALUES',
    forumOpenerRows,
    'ON CONFLICT("id") DO UPDATE SET "content" = excluded."content";',
  ))

  const forumMaxSeq = new Map()
  for (const post of topology.forumPosts) {
    const prev = forumMaxSeq.get(post.parentChannelId) ?? 0
    if (post.openerSeq > prev) forumMaxSeq.set(post.parentChannelId, post.openerSeq)
  }
  const forumSeqRows = [...forumMaxSeq.entries()].map(([channelId, nextSeq]) =>
    `(${sqlLit(channelId)}, ${sqlLit(nextSeq)})`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message_seq" ("channel_id", "next_seq") VALUES',
    forumSeqRows,
    'ON CONFLICT("channel_id") DO UPDATE SET "next_seq" = excluded."next_seq";',
  ))

  // 9. Forum post thread channels + notify membership (triggers maintain community_forum_post_count)
  const forumPostChannelRows = topology.forumPosts.map(post =>
    `(${sqlLit(post.id)}, ${sqlLit(post.serverId)}, NULL, ${sqlLit(post.name)}, 'thread', '', 0, ${sqlLit(post.parentChannelId)}, ${sqlLit(post.creatorId)}, ${sqlLit(post.messageCount)}, 0, ${sqlLit(post.openerMessageId)}, ${sqlLit(post.lastMessageAt)}, ${sqlLit(post.createdAt)}, 'everyone', 'write', NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
    forumPostChannelRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
  ))

  const forumNotifyRows = topology.forumPosts.map((post, idx) => {
    const rowId = assertScalePrefixId(`lt_scale_cm_fp_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(post.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(post.createdAt)}, 0)`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel_member" ("id", "channel_id", "user_id", "relation", "source", "added_at", "has_unread") VALUES',
    forumNotifyRows,
    'ON CONFLICT("channel_id", "user_id", "relation") DO UPDATE SET "has_unread" = excluded."has_unread";',
  ))

  // 10. Text channel messages FIRST (so side-thread parent_message_id FK exists before thread insert)
  const textPlans = topology.messagePlans.filter(plan => plan.kind === 'text')
  const nonTextPlans = topology.messagePlans.filter(plan => plan.kind !== 'text')
  const seqRows = []
  const readStateRows = []
  let readStateOrdinal = 1

  const emitMessagePlans = (plans) => {
    const batchRows = []
    const flushBatch = () => {
      if (batchRows.length === 0) return
      statements.push(...buildInsertStatements(
        'INSERT INTO "community_message" ("id", "author_id", "content", "type", "created_at", "channel_id", "seq") VALUES',
        batchRows,
        'ON CONFLICT("id") DO UPDATE SET "content" = excluded."content";',
      ))
      batchRows.length = 0
    }

    for (const plan of plans) {
      let lastMessageId = null
      let lastMessageAt = null
      for (let seq = 1; seq <= plan.count; seq++) {
        const msgId = assertScalePrefixId(`${plan.idPrefix}${pad(seq, 4)}`, 'messageId')
        const createdAt = new Date(plan.startMs + seq * 10).toISOString()
        const authorId = seq % 3 === 0 ? plan.peerAuthorId : plan.authorId
        const content = messageContentFor(plan.kind, plan.channelId, seq)
        batchRows.push(
          `(${sqlLit(msgId)}, ${sqlLit(authorId)}, ${sqlLit(content)}, 'default', ${sqlLit(createdAt)}, ${sqlLit(plan.channelId)}, ${sqlLit(seq)})`,
        )
        if (batchRows.length >= 250) flushBatch()
        lastMessageId = msgId
        lastMessageAt = createdAt
      }
      seqRows.push(`(${sqlLit(plan.channelId)}, ${sqlLit(plan.count)})`)
      if (lastMessageId && lastMessageAt) {
        const rsId = assertScalePrefixId(`lt_scale_rs_${pad(readStateOrdinal++, 5)}`, 'readStateId')
        readStateRows.push(
          `(${sqlLit(rsId)}, ${sqlLit(topology.viewer.id)}, ${sqlLit(plan.channelId)}, ${sqlLit(lastMessageAt)}, ${sqlLit(lastMessageId)}, ${sqlLit(plan.count)})`,
        )
      }
    }
    flushBatch()
  }

  emitMessagePlans(textPlans)

  // 11. Side thread channels (on tail messages of anchor text channel) + notify memberships
  const textThreadChannelRows = topology.textThreads.map(th =>
    `(${sqlLit(th.id)}, ${sqlLit(th.serverId)}, NULL, ${sqlLit(th.name)}, 'thread', '', 0, ${sqlLit(th.parentChannelId)}, ${sqlLit(th.creatorId)}, ${sqlLit(th.messageCount)}, 0, ${sqlLit(th.parentMessageId)}, ${sqlLit(th.lastMessageAt)}, ${sqlLit(th.createdAt)}, 'everyone', 'write', NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
    textThreadChannelRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
  ))

  const threadNotifyRows = topology.textThreads.map((th, idx) => {
    const rowId = assertScalePrefixId(`lt_scale_cm_th_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(th.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(th.createdAt)}, 0)`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel_member" ("id", "channel_id", "user_id", "relation", "source", "added_at", "has_unread") VALUES',
    threadNotifyRows,
    'ON CONFLICT("channel_id", "user_id", "relation") DO UPDATE SET "has_unread" = excluded."has_unread";',
  ))

  // 12. Forum post replies, side-thread replies, and DM messages
  emitMessagePlans(nonTextPlans)

  // 13. Message sequence watermarks & read states (triggers stamp read_state_revision + notify unread)
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message_seq" ("channel_id", "next_seq") VALUES',
    seqRows,
    'ON CONFLICT("channel_id") DO UPDATE SET "next_seq" = excluded."next_seq";',
  ))

  statements.push(...buildInsertStatements(
    'INSERT INTO "community_read_state" ("id", "user_id", "channel_id", "last_read_at", "last_read_message_id", "last_read_seq") VALUES',
    readStateRows,
    'ON CONFLICT("user_id", "channel_id") DO UPDATE SET\n  "last_read_at" = excluded."last_read_at",\n  "last_read_message_id" = excluded."last_read_message_id",\n  "last_read_seq" = excluded."last_read_seq";',
  ))

  return packSqlChunks(statements)
}

export function buildRouteBenchTeardownChunks({ channelIds = [] } = {}) {
  const statements = []
  const validatedChannelIds = [...new Set(channelIds)].map(id => assertScalePrefixId(id, 'channelId'))

  // 1. Delete messages in small channel batches so FTS5 delete trigger stays within D1 CPU limits.
  for (let i = 0; i < validatedChannelIds.length; i += DELETE_CHANNELS_PER_STATEMENT) {
    const slice = validatedChannelIds.slice(i, i + DELETE_CHANNELS_PER_STATEMENT)
    const inList = slice.map(id => sqlLit(id)).join(', ')
    statements.push(
      `DELETE FROM "community_message" WHERE "channel_id" IN (${inList}) AND ("id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}');`,
    )
  }

  // Final sweep for any remaining messages owned by/in lt_scale_* scopes (strictly GLOB).
  statements.push(
    `DELETE FROM "community_message" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}' OR "author_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )

  // 2. Dependent channel/user metadata tables (strictly GLOB 'lt_scale_*').
  statements.push(
    `DELETE FROM "community_read_state" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_channel_member" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "channel_id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_message_seq" WHERE "channel_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )

  // 3. Channels: child threads first, then top-level server channels + DM channels (server_id IS NULL).
  statements.push(
    `DELETE FROM "community_channel" WHERE "parent_channel_id" IS NOT NULL AND ("id" GLOB '${SCALE_GLOB_PATTERN}' OR "parent_channel_id" GLOB '${SCALE_GLOB_PATTERN}');`,
  )
  statements.push(
    `DELETE FROM "community_channel" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )

  // 4. Categories, server members, and servers BEFORE user delete (community_server.owner_id ON DELETE RESTRICT).
  statements.push(
    `DELETE FROM "community_category" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_server_member" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "server_id" GLOB '${SCALE_GLOB_PATTERN}' OR "user_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_server" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "owner_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )

  // 5. Friendships, read-state revisions, sessions, and users.
  statements.push(
    `DELETE FROM "community_friendship" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "requester_id" GLOB '${SCALE_GLOB_PATTERN}' OR "addressee_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_read_state_revision" WHERE "user_id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "session" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}' OR "userId" GLOB '${SCALE_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "user" WHERE "id" GLOB '${SCALE_GLOB_PATTERN}';`,
  )

  return packSqlChunks(statements)
}

export function buildTeardownVerifySql() {
  const columns = TEARDOWN_VERIFY_TABLES.map(({ table, predicate }) =>
    `(SELECT COUNT(*) FROM "${table}" WHERE ${predicate}) AS "${table}"`,
  )
  return `SELECT ${columns.join(', ')};`
}

export function parseWranglerJsonRows(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) return []
  const parsed = JSON.parse(trimmed)
  if (Array.isArray(parsed)) {
    const first = parsed[0]
    if (Array.isArray(first?.results)) return first.results
    return parsed
  }
  if (Array.isArray(parsed?.results)) return parsed.results
  return []
}

async function executeChunks(guard, chunks, { prefix, wranglerBin, timeoutMs, executeWrangler }) {
  const tmpDir = await mkdtemp(join(os.tmpdir(), `alook-route-bench-${prefix}-`))
  try {
    for (let idx = 0; idx < chunks.length; idx++) {
      const sqlFile = join(tmpDir, `${prefix}-${String(idx + 1).padStart(4, '0')}.sql`)
      await writeFile(sqlFile, chunks[idx], { mode: 0o600 })
      await runWranglerD1(guard, {
        sqlFile,
        wranglerBin,
        timeoutMs,
        executeWrangler,
      })
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
}

export async function seedRouteBench(rawOptions = {}) {
  const guard = assertSafeD1Target({
    target: rawOptions.target,
    d1DatabaseName: rawOptions.d1DatabaseName,
    d1DatabaseId: rawOptions.d1DatabaseId,
    persistTo: rawOptions.persistTo,
    remote: rawOptions.remote,
    wranglerConfig: rawOptions.wranglerConfig,
    repoRoot: rawOptions.repoRoot,
  })
  const scale = rawOptions.scale ?? 'full'
  const topology = buildScaleTopology(scale)
  const baseUrlForSigning = guard.target === 'staging'
    ? 'https://staging.alook.ai'
    : (rawOptions.baseUrl ?? 'http://localhost:3000')
  const authCfg = rawOptions.dryRun && !rawOptions.sessionSeed && !process.env.LOADTEST_SESSION_SEED
    ? { sessionSeed: 'dry-run-placeholder-seed', betterAuthSecret: 'dry-run-placeholder-secret' }
    : resolveRouteBenchAuthConfig(rawOptions, process.env, { target: guard.target, baseUrl: baseUrlForSigning })

  const accounts = buildRouteBenchAccounts({
    baseUrl: baseUrlForSigning,
    count: topology.users.length,
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
  })

  const packed = buildRouteBenchSeedChunks({ topology, accounts })
  if (!rawOptions.dryRun) {
    await executeChunks(guard, packed.chunks, {
      prefix: `seed-${scale}`,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
  }

  return {
    action: 'seed-route-bench',
    dryRun: Boolean(rawOptions.dryRun),
    target: guard.target,
    databaseName: guard.databaseName,
    databaseId: guard.databaseId,
    persistTo: guard.persistTo,
    scale: topology.scale,
    chunks: packed.chunks.length,
    statements: packed.statementCount,
    maxStatementBytes: packed.maxStatementBytes,
    counts: topology.summaryCounts,
    hotTargets: topology.hotTargets,
  }
}

export async function teardownRouteBench(rawOptions = {}) {
  const guard = assertSafeD1Target({
    target: rawOptions.target,
    d1DatabaseName: rawOptions.d1DatabaseName,
    d1DatabaseId: rawOptions.d1DatabaseId,
    persistTo: rawOptions.persistTo,
    remote: rawOptions.remote,
    wranglerConfig: rawOptions.wranglerConfig,
    repoRoot: rawOptions.repoRoot,
  })

  let channelIds = []
  if (!rawOptions.dryRun) {
    const queryResult = await runWranglerD1(guard, {
      command: TEARDOWN_CHANNEL_DISCOVERY_SQL,
      json: true,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
    const rows = parseWranglerJsonRows(queryResult?.stdout)
    channelIds = rows.map(row => row?.id).filter(id => typeof id === 'string')
  }

  const packed = buildRouteBenchTeardownChunks({ channelIds })
  const verifySql = buildTeardownVerifySql()
  let verification = null

  if (!rawOptions.dryRun) {
    await executeChunks(guard, packed.chunks, {
      prefix: 'teardown',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
    const verifyResult = await runWranglerD1(guard, {
      command: verifySql,
      json: true,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
    const verifyRows = parseWranglerJsonRows(verifyResult?.stdout)
    const countsRow = verifyRows[0] ?? {}
    const remainingByTable = {}
    let totalRemaining = 0
    for (const { table } of TEARDOWN_VERIFY_TABLES) {
      const count = Number(countsRow[table] ?? 0)
      remainingByTable[table] = count
      totalRemaining += count
    }
    verification = { remainingByTable, totalRemaining }
    if (totalRemaining > 0) {
      throw new Error(`Teardown verification failed: ${totalRemaining} lt_scale_* rows remain (${JSON.stringify(remainingByTable)})`)
    }
  }

  return {
    action: 'teardown-route-bench',
    dryRun: Boolean(rawOptions.dryRun),
    target: guard.target,
    databaseName: guard.databaseName,
    databaseId: guard.databaseId,
    persistTo: guard.persistTo,
    discoveredChannels: channelIds.length,
    chunks: packed.chunks.length,
    statements: packed.statementCount,
    maxStatementBytes: packed.maxStatementBytes,
    verification,
  }
}
