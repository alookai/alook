import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { seedRichPreviewMessagesViaApi } from '../telemetry/rich-preview-seed.mjs'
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

export function buildCommonTeardownVerifyTables(globPattern) {
  return [
    { table: 'user', predicate: `"id" GLOB '${globPattern}'` },
    { table: 'session', predicate: `"id" GLOB '${globPattern}' OR "userId" GLOB '${globPattern}'` },
    { table: 'community_server', predicate: `"id" GLOB '${globPattern}'` },
    { table: 'community_server_member', predicate: `"id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}' OR "user_id" GLOB '${globPattern}'` },
    { table: 'community_category', predicate: `"id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}'` },
    { table: 'community_channel', predicate: `"id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}'` },
    { table: 'community_channel_member', predicate: `"id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "user_id" GLOB '${globPattern}'` },
    { table: 'community_friendship', predicate: `"id" GLOB '${globPattern}' OR "requester_id" GLOB '${globPattern}' OR "addressee_id" GLOB '${globPattern}'` },
    { table: 'community_message_attachment', predicate: `"message_id" IN (SELECT "id" FROM "community_message" WHERE "id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "author_id" GLOB '${globPattern}')` },
    { table: 'community_attachment', predicate: `"uploader_id" GLOB '${globPattern}'` },
    { table: 'community_message', predicate: `"id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "author_id" GLOB '${globPattern}'` },
    { table: 'account_channel_cursor', predicate: `"account_id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}'` },
    { table: 'community_read_state_revision', predicate: `"user_id" GLOB '${globPattern}'` },
    { table: 'community_forum_post_count', predicate: `"server_id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}'` },
  ]
}

export const TEARDOWN_VERIFY_TABLES = Object.freeze(buildCommonTeardownVerifyTables(SCALE_GLOB_PATTERN))

export function sqlLit(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid SQL numeric value: ${value}`)
    return String(value)
  }
  return `'${String(value).replaceAll("'", "''")}'`
}

export function pad(n, width = 4) {
  return String(n).padStart(width, '0')
}

export function assertBoundedSqlStatement(sql, maxBytes = MAX_SQL_STATEMENT_BYTES) {
  const bytes = Buffer.byteLength(sql, 'utf8')
  if (bytes > maxBytes) {
    throw new Error(`Generated SQL statement exceeds ${maxBytes} bytes (${bytes} bytes)`)
  }
  return bytes
}

export function buildInsertStatements(prefixSql, rows, suffixSql, { maxRows = MAX_ROWS_PER_INSERT, maxBytes = MAX_SQL_STATEMENT_BYTES } = {}) {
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

function buildRouteBenchMessageSpec(kind, channelId, seq, viewer) {
  const mod = seq % 7
  if (mod === 0) {
    return {
      type: 'default',
      content: `[${kind}] #${seq} in ${channelId}: **route-switch benchmark** verifying \`virtualized\` list layout and fast hydration.`,
      embedsJson: null,
    }
  }
  if (mod === 1) {
    return {
      type: 'default',
      content: [
        `Code snapshot #${seq} for \`${channelId}\`:`,
        '```typescript',
        `export function hydrateRoute_${seq}(id: string, unread: number) {`,
        '  return { id, unread, ready: true }',
        '}',
        '```',
      ].join('\n'),
      embedsJson: null,
    }
  }
  if (mod === 2) {
    return {
      type: 'default',
      content: [
        `[${kind}] #${seq} inline HTML & layout notes:`,
        '```html',
        `<section data-bench-card="${seq}"><h3>Route ${channelId}</h3><p>Hydration check #${seq}</p></section>`,
        '```',
      ].join('\n'),
      embedsJson: null,
    }
  }
  if (mod === 3) {
    return {
      type: 'default',
      content: [
        `> Quoted benchmark note #${seq}`,
        '',
        '| Metric | Target | Status |',
        '| --- | ---: | --- |',
        `| Switch #${seq} | < 150ms | Active |`,
      ].join('\n'),
      embedsJson: null,
    }
  }
  if (mod === 4) {
    return {
      type: 'default',
      content: `[${kind}] #${seq}: rich preview card for ${channelId}.`,
      embedsJson: JSON.stringify([
        {
          title: `Route Preview Card #${seq}`,
          provider: 'Alook Route Bench',
          desc: 'Deterministic rich embed card exercising image decode and card layout on route switches.',
          color: '#3b82f6',
          thumbnail: { url: '/landing/posters/profile.webp' },
          fields: [
            { name: 'Surface', value: kind, inline: true },
            { name: 'Seq', value: `#${seq}`, inline: true },
          ],
          footer: { text: `Fixture ${channelId}` },
        },
      ]),
    }
  }
  if (mod === 5 && (seq - 5) % 35 === 7 && viewer) {
    return {
      type: 'question',
      content: `Decision check #${seq}: confirm route benchmark gate.`,
      embedsJson: JSON.stringify([
        {
          kind: 'decision_card',
          version: 1,
          summary: `Route gate checkpoint #${seq}`,
          assignees: [{ userId: viewer.id, handle: `${viewer.name}#${viewer.discriminator}` }],
          questions: [
            {
              id: 'q1',
              header: 'Rollout',
              question: `Proceed with route perf gate #${seq}?`,
              multiSelect: false,
              allowOther: false,
              options: [
                { id: 'o1', label: 'Enforce budget', description: 'Fail CI on regression', recommended: true },
                { id: 'o2', label: 'Report only', description: 'Collect metrics without failing' },
              ],
            },
          ],
        },
      ]),
    }
  }
  return {
    type: 'default',
    content: `[${kind}] #${seq}: follow-up status update with *inline emphasis* and \`seq_${seq}\` marker.`,
    embedsJson: null,
  }
}

export function buildUserAndSessionSeedStatements(accounts, nowLit, assertPrefixId) {
  const userRows = accounts.map(acc => {
    assertPrefixId(acc.userId, 'userId')
    return `(${sqlLit(acc.userId)}, ${sqlLit(acc.name)}, ${sqlLit(acc.email)}, 1, 0, ${nowLit}, ${nowLit}, 0, ${sqlLit(acc.discriminator)})`
  })
  const sessionRows = accounts.map(acc => {
    assertPrefixId(acc.sessionId, 'sessionId')
    return `(${sqlLit(acc.sessionId)}, ${sqlLit(acc.userId)}, ${sqlLit(acc.token)}, ${sqlLit(acc.expiresAt)}, ${nowLit}, ${nowLit})`
  })
  return [
    ...buildInsertStatements(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "avatarVersion", "createdAt", "updatedAt", "isBot", "discriminator") VALUES',
      userRows,
      'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "email" = excluded."email",\n  "emailVerified" = 1,\n  "updatedAt" = excluded."updatedAt",\n  "deletedAt" = NULL,\n  "discriminator" = excluded."discriminator";',
    ),
    ...buildInsertStatements(
      'INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt") VALUES',
      sessionRows,
      'ON CONFLICT("id") DO UPDATE SET\n  "userId" = excluded."userId",\n  "token" = excluded."token",\n  "expiresAt" = excluded."expiresAt",\n  "updatedAt" = excluded."updatedAt";',
    ),
  ]
}

export function buildCommunityCoreSeedStatements({
  servers = [],
  serverMembers = [],
  categories = [],
  channels = [],
  channelMembers = [],
  channelHeads = [],
  accountCursors = [],
}) {
  const out = []
  if (servers.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "community_server" ("id", "name", "discriminator", "description", "official", "owner_id", "created_at", "invite_policy", "private_channel_create_policy", "default_notification_level") VALUES',
      servers,
      'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "description" = excluded."description";',
    ))
  }
  if (serverMembers.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "community_server_member" ("id", "server_id", "user_id", "role", "joined_at") VALUES',
      serverMembers,
      'ON CONFLICT("server_id", "user_id") DO UPDATE SET "role" = excluded."role";',
    ))
  }
  if (categories.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "community_category" ("id", "server_id", "name", "position", "private", "creator_id") VALUES',
      categories,
      'ON CONFLICT("server_id", "name") DO UPDATE SET "position" = excluded."position";',
    ))
  }
  if (channels.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
      channels,
      'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
    ))
  }
  if (channelMembers.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "community_channel_member" ("id", "channel_id", "user_id", "relation", "source", "added_at") VALUES',
      channelMembers,
      'ON CONFLICT("channel_id", "user_id", "relation") DO NOTHING;',
    ))
  }
  for (const [channelId, lastSeq] of channelHeads) {
    out.push(
      `UPDATE "community_channel" SET "last_seq" = ${sqlLit(lastSeq)}, "last_visible_seq" = ${sqlLit(lastSeq)} WHERE "id" = ${sqlLit(channelId)};`,
    )
  }
  if (accountCursors.length > 0) {
    out.push(...buildInsertStatements(
      'INSERT INTO "account_channel_cursor" ("account_id", "channel_id", "participating", "floor_seq", "read_seq", "read_message_id", "read_at", "has_unread", "updated_rev") VALUES',
      accountCursors,
      'ON CONFLICT("account_id", "channel_id") DO UPDATE SET\n  "participating" = excluded."participating",\n  "read_at" = excluded."read_at",\n  "read_message_id" = excluded."read_message_id",\n  "read_seq" = excluded."read_seq",\n  "has_unread" = excluded."has_unread";',
    ))
  }
  return out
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

  // 1-2. Users + Sessions
  statements.push(...buildUserAndSessionSeedStatements(
    accounts.slice(0, topology.users.length),
    nowLit,
    assertScalePrefixId,
  ))

  // 3-6. Servers, memberships, categories, and top-level/DM channels
  const serverRows = topology.servers.map(srv =>
    `(${sqlLit(srv.id)}, ${sqlLit(srv.name)}, ${sqlLit(srv.discriminator)}, ${sqlLit(srv.description)}, 0, ${sqlLit(srv.ownerId)}, ${sqlLit(srv.createdAt)}, 'everyone', 'everyone', 'all')`,
  )
  const serverMemberRows = topology.servers.map((srv, idx) => {
    const memberId = assertScalePrefixId(`lt_scale_sm_${pad(idx + 1)}`, 'serverMemberId')
    return `(${sqlLit(memberId)}, ${sqlLit(srv.id)}, ${sqlLit(topology.viewer.id)}, 'owner', ${sqlLit(srv.createdAt)})`
  })
  const categoryRows = topology.categories.map(cat =>
    `(${sqlLit(cat.id)}, ${sqlLit(cat.serverId)}, ${sqlLit(cat.name)}, ${sqlLit(cat.position)}, ${sqlLit(cat.isPrivate)}, ${sqlLit(cat.creatorId)})`,
  )
  const topChannelRows = topology.topChannels.map(ch =>
    `(${sqlLit(ch.id)}, ${sqlLit(ch.serverId)}, ${sqlLit(ch.categoryId)}, ${sqlLit(ch.name)}, ${sqlLit(ch.type)}, ${sqlLit(ch.topic)}, ${sqlLit(ch.position)}, NULL, ${sqlLit(ch.creatorId)}, ${sqlLit(ch.messageCount)}, 0, NULL, ${sqlLit(ch.lastMessageAt)}, ${sqlLit(ch.createdAt)}, 'everyone', 'write', NULL)`,
  )
  const dmChannelRows = topology.dms.map(dm =>
    `(${sqlLit(dm.id)}, NULL, NULL, NULL, 'dm', '', 0, NULL, ${sqlLit(topology.viewer.id)}, ${sqlLit(dm.messageCount)}, 0, NULL, ${sqlLit(dm.lastMessageAt)}, ${sqlLit(dm.createdAt)}, 'everyone', 'write', NULL)`,
  )

  // 7. DM access members + accepted friendships (required for interactive DM composer)
  const dmMemberRows = []
  topology.dms.forEach((dm, idx) => {
    const selfRowId = assertScalePrefixId(`lt_scale_cm_dm_a_${pad(idx + 1)}`, 'channelMemberId')
    const peerRowId = assertScalePrefixId(`lt_scale_cm_dm_b_${pad(idx + 1)}`, 'channelMemberId')
    dmMemberRows.push(`(${sqlLit(selfRowId)}, ${sqlLit(dm.id)}, ${sqlLit(topology.viewer.id)}, 'access', 'added', ${sqlLit(dm.createdAt)})`)
    dmMemberRows.push(`(${sqlLit(peerRowId)}, ${sqlLit(dm.id)}, ${sqlLit(dm.peerUserId)}, 'access', 'added', ${sqlLit(dm.createdAt)})`)
  })
  statements.push(...buildCommunityCoreSeedStatements({
    servers: serverRows,
    serverMembers: serverMemberRows,
    categories: categoryRows,
    channels: [...topChannelRows, ...dmChannelRows],
    channelMembers: dmMemberRows,
  }))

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
  const forumHeadUpdates = [...forumMaxSeq.entries()]

  // 9. Forum post thread channels + notify membership (triggers maintain community_forum_post_count)
  const forumPostChannelRows = topology.forumPosts.map(post =>
    `(${sqlLit(post.id)}, ${sqlLit(post.serverId)}, NULL, ${sqlLit(post.name)}, 'thread', '', 0, ${sqlLit(post.parentChannelId)}, ${sqlLit(post.creatorId)}, ${sqlLit(post.messageCount)}, 0, ${sqlLit(post.openerMessageId)}, ${sqlLit(post.lastMessageAt)}, ${sqlLit(post.createdAt)}, 'everyone', 'write', NULL)`,
  )
  const forumNotifyRows = topology.forumPosts.map((post, idx) => {
    const rowId = assertScalePrefixId(`lt_scale_cm_fp_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(post.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(post.createdAt)})`
  })
  statements.push(...buildCommunityCoreSeedStatements({
    channels: forumPostChannelRows,
    channelMembers: forumNotifyRows,
    channelHeads: forumHeadUpdates,
  }))

  // 10. Text channel messages FIRST (so side-thread parent_message_id FK exists before thread insert)
  const textPlans = topology.messagePlans.filter(plan => plan.kind === 'text')
  const nonTextPlans = topology.messagePlans.filter(plan => plan.kind !== 'text')
  const channelHeads = []
  const cursorRows = []

  const anchorChannelId = topology.hotTargets?.anchor?.channelId ?? null

  const emitMessagePlans = (plans) => {
    const batchRows = []
    const flushBatch = () => {
      if (batchRows.length === 0) return
      statements.push(...buildInsertStatements(
        'INSERT INTO "community_message" ("id", "author_id", "content", "type", "embeds", "created_at", "channel_id", "seq") VALUES',
        batchRows,
        'ON CONFLICT("id") DO UPDATE SET "content" = excluded."content", "type" = excluded."type", "embeds" = excluded."embeds";',
      ))
      batchRows.length = 0
    }

    plans.forEach((plan, planIdx) => {
      // Leave realistic unread offsets on a deterministic subset of non-anchor hot channels/DMs/threads
      // so unread dividers, badges, and jump-to-unread hydration are exercised on real route switches.
      const unreadOffset = (
        plan.channelId !== anchorChannelId
        && plan.count >= 20
        && planIdx % 2 === 1
      )
        ? Math.min(plan.count - 5, 5 + (planIdx % 10))
        : 0
      const targetReadSeq = Math.max(1, plan.count - unreadOffset)
      let readMessageId = null
      let readMessageAt = null

      for (let seq = 1; seq <= plan.count; seq++) {
        const msgId = assertScalePrefixId(`${plan.idPrefix}${pad(seq, 4)}`, 'messageId')
        const createdAt = new Date(plan.startMs + seq * 10).toISOString()
        const authorId = seq % 3 === 0 ? plan.peerAuthorId : plan.authorId
        const spec = buildRouteBenchMessageSpec(plan.kind, plan.channelId, seq, topology.viewer)
        batchRows.push(
          `(${sqlLit(msgId)}, ${sqlLit(authorId)}, ${sqlLit(spec.content)}, ${sqlLit(spec.type)}, ${sqlLit(spec.embedsJson)}, ${sqlLit(createdAt)}, ${sqlLit(plan.channelId)}, ${sqlLit(seq)})`,
        )
        if (batchRows.length >= 200) flushBatch()
        if (seq === targetReadSeq) {
          readMessageId = msgId
          readMessageAt = createdAt
        }
      }
      channelHeads.push([plan.channelId, plan.count])
      if (readMessageId && readMessageAt) {
        const participating = plan.kind === 'text' ? 0 : 1
        const hasUnread = targetReadSeq < plan.count ? 1 : 0
        cursorRows.push(
          `(${sqlLit(topology.viewer.id)}, ${sqlLit(plan.channelId)}, ${participating}, 0, ${sqlLit(targetReadSeq)}, ${sqlLit(readMessageId)}, ${sqlLit(readMessageAt)}, ${hasUnread}, 0)`,
        )
      }
    })
    flushBatch()
  }

  emitMessagePlans(textPlans)

  // 11. Side thread channels (on tail messages of anchor text channel) + notify memberships
  const textThreadChannelRows = topology.textThreads.map(th =>
    `(${sqlLit(th.id)}, ${sqlLit(th.serverId)}, NULL, ${sqlLit(th.name)}, 'thread', '', 0, ${sqlLit(th.parentChannelId)}, ${sqlLit(th.creatorId)}, ${sqlLit(th.messageCount)}, 0, ${sqlLit(th.parentMessageId)}, ${sqlLit(th.lastMessageAt)}, ${sqlLit(th.createdAt)}, 'everyone', 'write', NULL)`,
  )
  const threadNotifyRows = topology.textThreads.map((th, idx) => {
    const rowId = assertScalePrefixId(`lt_scale_cm_th_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(th.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(th.createdAt)})`
  })
  statements.push(...buildCommunityCoreSeedStatements({
    channels: textThreadChannelRows,
    channelMembers: threadNotifyRows,
  }))

  // 12. Forum post replies, side-thread replies, and DM messages
  emitMessagePlans(nonTextPlans)

  // 13. Channel head watermarks & account read cursors
  statements.push(...buildCommunityCoreSeedStatements({
    channelHeads,
    accountCursors: cursorRows,
  }))

  return packSqlChunks(statements)
}

export function buildCommonTeardownChunks({
  globPattern,
  channelIds = [],
  assertChannelId,
  leadingStatements = [],
}) {
  const statements = [...leadingStatements]
  const validatedChannelIds = [...new Set(channelIds)].map(id => assertChannelId(id, 'channelId'))

  for (let i = 0; i < validatedChannelIds.length; i += DELETE_CHANNELS_PER_STATEMENT) {
    const slice = validatedChannelIds.slice(i, i + DELETE_CHANNELS_PER_STATEMENT)
    const inList = slice.map(id => sqlLit(id)).join(', ')
    statements.push(
      `DELETE FROM "community_message" WHERE "channel_id" IN (${inList}) AND ("id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}');`,
    )
  }

  statements.push(
    `DELETE FROM "community_message_attachment" WHERE "message_id" IN (SELECT "id" FROM "community_message" WHERE "id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "author_id" GLOB '${globPattern}');`,
    `DELETE FROM "community_message" WHERE "id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "author_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_attachment" WHERE "uploader_id" GLOB '${globPattern}';`,
    `DELETE FROM "account_channel_cursor" WHERE "account_id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_channel_member" WHERE "id" GLOB '${globPattern}' OR "channel_id" GLOB '${globPattern}' OR "user_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_channel" WHERE "parent_channel_id" IS NOT NULL AND ("id" GLOB '${globPattern}' OR "parent_channel_id" GLOB '${globPattern}');`,
    `DELETE FROM "community_channel" WHERE "id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_category" WHERE "id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_server_member" WHERE "id" GLOB '${globPattern}' OR "server_id" GLOB '${globPattern}' OR "user_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_server" WHERE "id" GLOB '${globPattern}' OR "owner_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_friendship" WHERE "id" GLOB '${globPattern}' OR "requester_id" GLOB '${globPattern}' OR "addressee_id" GLOB '${globPattern}';`,
    `DELETE FROM "community_read_state_revision" WHERE "user_id" GLOB '${globPattern}';`,
    `DELETE FROM "session" WHERE "id" GLOB '${globPattern}' OR "userId" GLOB '${globPattern}';`,
    `DELETE FROM "user" WHERE "id" GLOB '${globPattern}';`,
  )

  return packSqlChunks(statements)
}

export function buildRouteBenchTeardownChunks({ channelIds = [] } = {}) {
  return buildCommonTeardownChunks({
    globPattern: SCALE_GLOB_PATTERN,
    channelIds,
    assertChannelId: assertScalePrefixId,
  })
}

export function buildTeardownVerifySqlFor(tables) {
  const columns = tables.map(({ table, predicate }) =>
    `(SELECT COUNT(*) FROM "${table}" WHERE ${predicate}) AS "${table}"`,
  )
  return `SELECT ${columns.join(', ')};`
}

export function buildTeardownVerifySql() {
  return buildTeardownVerifySqlFor(TEARDOWN_VERIFY_TABLES)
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

export function resolveD1TargetGuard(rawOptions) {
  return assertSafeD1Target({
    target: rawOptions.target,
    d1DatabaseName: rawOptions.d1DatabaseName,
    d1DatabaseId: rawOptions.d1DatabaseId,
    persistTo: rawOptions.persistTo,
    remote: rawOptions.remote,
    wranglerConfig: rawOptions.wranglerConfig,
    repoRoot: rawOptions.repoRoot,
  })
}

export function resolveBenchSeedAuth(rawOptions, guard) {
  const baseUrlForSigning = guard.target === 'staging'
    ? 'https://staging.alook.ai'
    : (rawOptions.baseUrl ?? 'http://localhost:3000')
  const authCfg = rawOptions.dryRun && !rawOptions.sessionSeed && !process.env.LOADTEST_SESSION_SEED
    ? { sessionSeed: 'dry-run-placeholder-seed', betterAuthSecret: 'dry-run-placeholder-secret' }
    : resolveRouteBenchAuthConfig(rawOptions, process.env, { target: guard.target, baseUrl: baseUrlForSigning })
  return { baseUrlForSigning, authCfg }
}

export async function executeSqlChunks(guard, chunks, { tmpPrefix = 'alook-route-bench', prefix, wranglerBin, timeoutMs, executeWrangler }) {
  const tmpDir = await mkdtemp(join(os.tmpdir(), `${tmpPrefix}-${prefix}-`))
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

export async function verifyTeardownZeroRows(guard, { verifySql, tables, label, wranglerBin, timeoutMs, executeWrangler }) {
  const verifyResult = await runWranglerD1(guard, {
    command: verifySql,
    json: true,
    wranglerBin,
    timeoutMs,
    executeWrangler,
  })
  const countsRow = parseWranglerJsonRows(verifyResult?.stdout)[0] ?? {}
  const remainingByTable = {}
  let totalRemaining = 0
  for (const { table } of tables) {
    const count = Number(countsRow[table] ?? 0)
    remainingByTable[table] = count
    totalRemaining += count
  }
  if (totalRemaining > 0) {
    throw new Error(`Teardown verification failed: ${totalRemaining} ${label} rows remain (${JSON.stringify(remainingByTable)})`)
  }
  return { remainingByTable, totalRemaining }
}

export async function seedRouteBench(rawOptions = {}) {
  const guard = resolveD1TargetGuard(rawOptions)
  const scale = rawOptions.scale ?? 'full'
  const topology = buildScaleTopology(scale)
  const { baseUrlForSigning, authCfg } = resolveBenchSeedAuth(rawOptions, guard)

  const accounts = buildRouteBenchAccounts({
    baseUrl: baseUrlForSigning,
    count: topology.users.length,
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
  })

  const packed = buildRouteBenchSeedChunks({ topology, accounts })
  const richPreviews = []
  if (!rawOptions.dryRun) {
    await executeSqlChunks(guard, packed.chunks, {
      tmpPrefix: 'alook-route-bench',
      prefix: `seed-${scale}`,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
    const shouldSeedApiRich = rawOptions.skipApiRichSeed !== true
      && (typeof rawOptions.seedRichAttachmentsFn === 'function' || !rawOptions.executeWrangler)
    if (shouldSeedApiRich) {
      const seedRichFn = rawOptions.seedRichAttachmentsFn ?? seedRichPreviewMessagesViaApi
      const hotTextTargets = (topology.hotTargets?.text ?? []).slice(0, 2)
      for (const target of hotTextTargets) {
        richPreviews.push(await seedRichFn({
          baseUrl: baseUrlForSigning,
          account: accounts[0],
          channelId: target.channelId,
          noncePrefix: `lt-scale-rich-${scale}`,
          timeoutMs: 30000,
        }))
      }
    }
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
    richPreviews,
  }
}

export async function teardownRouteBench(rawOptions = {}) {
  const guard = resolveD1TargetGuard(rawOptions)
  const timeoutMs = rawOptions.timeoutMs ?? 120000

  let channelIds = []
  if (!rawOptions.dryRun) {
    const queryResult = await runWranglerD1(guard, {
      command: TEARDOWN_CHANNEL_DISCOVERY_SQL,
      json: true,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    channelIds = parseWranglerJsonRows(queryResult?.stdout)
      .map(row => row?.id)
      .filter(id => typeof id === 'string')
  }

  const packed = buildRouteBenchTeardownChunks({ channelIds })
  const verifySql = buildTeardownVerifySql()
  let verification = null

  if (!rawOptions.dryRun) {
    await executeSqlChunks(guard, packed.chunks, {
      tmpPrefix: 'alook-route-bench',
      prefix: 'teardown',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    verification = await verifyTeardownZeroRows(guard, {
      verifySql,
      tables: TEARDOWN_VERIFY_TABLES,
      label: 'lt_scale_*',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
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
