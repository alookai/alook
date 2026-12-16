import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import {
  MAX_ROWS_PER_INSERT,
  MAX_SQL_STATEMENT_BYTES,
} from '../route-bench/constants.mjs'
import { resolveRouteBenchAuthConfig } from '../route-bench/auth.mjs'
import { assertSafeD1Target, runWranglerD1 } from '../route-bench/d1-guard.mjs'
import {
  assertBoundedSqlStatement,
  packSqlChunks,
  parseWranglerJsonRows,
} from '../route-bench/seeder.mjs'
import {
  SCROLL_BENCH_ACCOUNT_COUNT,
  SCROLL_BENCH_CATEGORY_ID,
  SCROLL_BENCH_CHANNEL_ID,
  SCROLL_BENCH_EMBED_IMAGES,
  SCROLL_BENCH_EMBED_THUMBNAIL_URL,
  SCROLL_BENCH_MESSAGE_COUNT,
  SCROLL_BENCH_MESSAGE_ID_PREFIX,
  SCROLL_BENCH_RESET_DELETE_BATCH_SIZE,
  SCROLL_BENCH_SERVER_ID,
  SCROLL_BENCH_THREAD_COUNT,
  SCROLL_BENCH_THREAD_REPLIES,
  SCROLL_GLOB_PATTERN,
  SCROLL_PREFIX,
  assertScrollPrefixId,
  buildScrollBenchAccounts,
  scrollBenchAccountEmail,
  scrollBenchAccountName,
  scrollBenchDiscriminator,
  scrollBenchSessionId,
  scrollBenchUserId,
} from './constants.mjs'

const DELETE_CHANNELS_PER_STATEMENT = 5
const REACTION_EMOJIS = Object.freeze(['👍', '🔥', '👀'])
const THREAD_PARENT_SEQS = Object.freeze([189, 209, 229, 249, 269, 289, 309, 329])

export const SCROLL_TEARDOWN_CHANNEL_DISCOVERY_SQL =
  `SELECT "id" FROM "community_channel" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' ORDER BY ("parent_channel_id" IS NULL) ASC, "id" ASC;`

export const SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL =
  `SELECT "id" FROM "community_message" WHERE "channel_id" = '${SCROLL_BENCH_CHANNEL_ID}' AND NOT ("id" GLOB '${SCROLL_BENCH_MESSAGE_ID_PREFIX}*') ORDER BY "seq" ASC;`

export const SCROLL_TEARDOWN_VERIFY_TABLES = Object.freeze([
  { table: 'user', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'session', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "userId" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_server', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_server_member', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_category', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_channel', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_channel_member', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_friendship', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "requester_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "addressee_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_reaction', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_mention', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_message', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "author_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_message_seq', predicate: `"channel_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_read_state', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_read_state_revision', predicate: `"user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_forum_post_count', predicate: `"server_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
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

function buildRichMessageSpec(seq, users) {
  const archetype = (seq - 1) % 10
  const msgId = assertScrollPrefixId(`${SCROLL_BENCH_MESSAGE_ID_PREFIX}${pad(seq, 4)}`, 'messageId')
  const peerIdx = 1 + ((seq - 1) % (users.length - 1))
  let authorId = seq % 4 === 0 ? users[0].id : users[peerIdx].id
  let replyToId = null
  let embeds = null
  let content = ''

  if (archetype === 0) {
    content = `Plain status note number ${seq} checking fast text row layout without markdown punctuation`
  } else if (archetype === 1) {
    content = [
      `### History Note ${seq}: **Scroll Virtualizer** & *Typography*`,
      '',
      `Checking multi-paragraph markdown with \`inline_code_${seq}\` and structured checklists:`,
      `- Primary viewport stability pass for item ${seq}`,
      `  - Nested sub-item measuring wrapped line height and padding`,
      `1. Confirm anchor compensation stays steady while detached`,
      `2. Verify rolling indicator remains crisp during rapid wheel input`,
    ].join('\n')
  } else if (archetype === 2) {
    const lang = seq % 3 === 0 ? 'sql' : seq % 2 === 0 ? 'json' : 'typescript'
    if (lang === 'typescript') {
      content = [
        `Code review snippet for sequence ${seq}:`,
        '```typescript',
        `export function computeWindowBounds_${seq}(scrollTop: number, clientHeight: number) {`,
        '  const lookaheadPx = Math.ceil(clientHeight * 2.25)',
        '  const minSafeTop = lookaheadPx + 600',
        '  const clampedTop = Math.max(minSafeTop, scrollTop)',
        '  const visibleEnd = clampedTop + clientHeight',
        '  return {',
        '    minSafeTop,',
        '    clampedTop,',
        '    visibleEnd,',
        `    sampleIndex: ${seq},`,
        '  }',
        '}',
        '```',
      ].join('\n')
    } else if (lang === 'sql') {
      content = [
        `Indexed query shape for sequence ${seq}:`,
        '```sql',
        'SELECT "id", "seq", "author_id", "created_at"',
        'FROM "community_message"',
        `WHERE "channel_id" = '${SCROLL_BENCH_CHANNEL_ID}'`,
        `  AND "seq" BETWEEN ${Math.max(1, seq - 49)} AND ${seq}`,
        'ORDER BY "seq" ASC',
        'LIMIT 50;',
        '```',
      ].join('\n')
    } else {
      content = [
        `Telemetry payload sample ${seq}:`,
        '```json',
        JSON.stringify({
          seq,
          channel: 'rich-scroll-history',
          viewport: { width: 1440, height: 900 },
          metrics: { frameBudgetMs: 16.67, overscan: 8, loadedPages: 5 },
          tags: ['markdown', 'virtualized', 'compositor'],
        }, null, 2),
        '```',
      ].join('\n')
    }
  } else if (archetype === 3) {
    content = [
      `> Callout summary for sequence ${seq}: compare row recycling, style recalc, and paint cadence across heterogeneous content blocks.`,
      '',
      '| Stage | Window | Budget | Status |',
      '| --- | --- | ---: | --- |',
      `| Preload | 5 pages | 250 rows | Ready (${seq}) |`,
      '| Scroll Up | Detached | 16.67 ms | Active |',
      '| Hold | Stationary | +3 arrivals | Verified |',
      '| Scroll Down | Detached | 16.67 ms | Active |',
      '| Return | Present | Tail <= 40px | Cleared |',
    ].join('\n')
  } else if (archetype === 4) {
    const img = SCROLL_BENCH_EMBED_IMAGES[Math.floor(seq / 10) % SCROLL_BENCH_EMBED_IMAGES.length]
    content = `Shared visual architecture card for milestone ${seq} with same-origin WebP preview.`
    embeds = [
      {
        title: `Workspace Snapshot #${seq}`,
        provider: 'Alook Staging Fixture',
        desc: 'Deterministic rich embed card exercising lazy async image decode, border radius, and metadata fields during scrolling.',
        color: '#3b82f6',
        image: { url: img.url, width: img.width, height: img.height },
        fields: [
          { name: 'Sequence', value: `#${seq}`, inline: true },
          { name: 'Layout', value: 'Rich Embed + WebP', inline: true },
          { name: 'Asset', value: img.url, inline: false },
        ],
        footer: { text: `Scroll benchmark fixture row ${seq}` },
      },
    ]
  } else if (archetype === 5) {
    const targetSeq = Math.max(1, seq - 3)
    replyToId = assertScrollPrefixId(`${SCROLL_BENCH_MESSAGE_ID_PREFIX}${pad(targetSeq, 4)}`, 'replyToId')
    content = `Replying directly to row #${targetSeq}: confirming quoted reply preview height and anchor stability at sequence ${seq}.`
  } else if (archetype === 6) {
    // Grouped follow-up by the same author as seq - 1 (archetype 5) with tight timestamp gap.
    const prevPeerIdx = 1 + ((Math.max(1, seq - 1) - 1) % (users.length - 1))
    authorId = (seq - 1) % 4 === 0 ? users[0].id : users[prevPeerIdx].id
    content = `Compact grouped follow-up message ${seq} from the same speaker to exercise grouped row spacing.`
  } else if (archetype === 7) {
    content = `Reaction-tagged update #${seq}: verifying emoji reaction chip rows and hover toolbar spacing under continuous scroll.`
  } else if (archetype === 8) {
    content = [
      `Thread-eligible engineering log #${seq}:`,
      '- Checked virtualizer overscan window and ResizeObserver batches',
      '- Recorded scroll indicator transitions across detached history sweeps',
    ].join('\n')
  } else {
    content = [
      `> Mixed digest #${seq} with \`compact_thumbnail\` embed and inline formatting.`,
      '',
      `Confirming consistent text wrapping and thumbnail rasterization at seq \`${seq}\`.`,
    ].join('\n')
    embeds = [
      {
        title: `Digest Card #${seq}`,
        provider: 'Staging Notes',
        desc: 'Compact card with thumbnail for varied row aspect ratios.',
        color: '#10b981',
        thumbnail: { url: SCROLL_BENCH_EMBED_THUMBNAIL_URL },
        footer: { text: `Digest #${seq}` },
      },
    ]
  }

  return {
    id: msgId,
    seq,
    archetype,
    authorId,
    content,
    replyToId,
    embedsJson: embeds ? JSON.stringify(embeds) : null,
  }
}

export function buildScrollBenchTopology({ baseTimestampIso = '2026-06-15T00:00:00.000Z' } = {}) {
  const baseMs = Date.parse(baseTimestampIso)
  if (!Number.isFinite(baseMs)) {
    throw new Error(`Invalid baseTimestampIso: ${baseTimestampIso}`)
  }

  const users = Array.from({ length: SCROLL_BENCH_ACCOUNT_COUNT }, (_, idx) => ({
    index: idx,
    id: assertScrollPrefixId(scrollBenchUserId(idx), 'userId'),
    sessionId: assertScrollPrefixId(scrollBenchSessionId(idx), 'sessionId'),
    name: scrollBenchAccountName(idx),
    email: scrollBenchAccountEmail(idx),
    discriminator: scrollBenchDiscriminator(idx),
    role: idx === 0 ? 'owner' : 'member',
  }))

  const serverCreatedAt = new Date(baseMs).toISOString()
  const messages = []
  const reactions = []
  let currentMsgMs = baseMs + 3_600_000

  for (let seq = 1; seq <= SCROLL_BENCH_MESSAGE_COUNT; seq++) {
    const spec = buildRichMessageSpec(seq, users)
    // Keep archetype 6 within 30s of archetype 5 so it genuinely groups; spread other rows by 8 min.
    currentMsgMs += spec.archetype === 6 ? 30_000 : 8 * 60_000
    const createdAt = new Date(currentMsgMs).toISOString()
    messages.push({ ...spec, createdAt })

    if (spec.archetype === 7) {
      for (let r = 0; r < REACTION_EMOJIS.length; r++) {
        const reactor = users[r % users.length]
        reactions.push({
          id: assertScrollPrefixId(`${SCROLL_PREFIX}rx_${pad(seq, 4)}_${r + 1}`, 'reactionId'),
          messageId: spec.id,
          userId: reactor.id,
          emoji: REACTION_EMOJIS[r],
          createdAt: new Date(currentMsgMs + (r + 1) * 1000).toISOString(),
        })
      }
    }
  }

  const lastMessage = messages[messages.length - 1]
  const threads = THREAD_PARENT_SEQS.slice(0, SCROLL_BENCH_THREAD_COUNT).map((parentSeq, idx) => {
    const parentMsg = messages[parentSeq - 1]
    if (!parentMsg) throw new Error(`Missing parent message for thread seq ${parentSeq}`)
    const threadId = assertScrollPrefixId(`${SCROLL_PREFIX}th_${pad(idx + 1)}`, 'threadId')
    const threadStartMs = Date.parse(parentMsg.createdAt) + 60_000
    const replies = Array.from({ length: SCROLL_BENCH_THREAD_REPLIES }, (_, rIdx) => {
      const replySeq = rIdx + 1
      const replyCreatedAt = new Date(threadStartMs + replySeq * 15_000).toISOString()
      return {
        id: assertScrollPrefixId(`${SCROLL_PREFIX}msg_th_${pad(idx + 1)}_${pad(replySeq, 4)}`, 'threadReplyId'),
        channelId: threadId,
        seq: replySeq,
        authorId: users[(idx + replySeq) % users.length].id,
        content: `Side thread #${idx + 1} reply ${replySeq} on parent seq ${parentSeq}.`,
        createdAt: replyCreatedAt,
      }
    })
    return {
      id: threadId,
      serverId: SCROLL_BENCH_SERVER_ID,
      parentChannelId: SCROLL_BENCH_CHANNEL_ID,
      parentMessageId: parentMsg.id,
      parentSeq,
      name: `Rich History Thread #${idx + 1}`,
      creatorId: users[0].id,
      messageCount: replies.length,
      createdAt: new Date(threadStartMs).toISOString(),
      lastMessageAt: replies[replies.length - 1].createdAt,
      replies,
    }
  })

  return {
    prefix: SCROLL_PREFIX,
    viewer: users[0],
    peers: users.slice(1),
    users,
    server: {
      id: SCROLL_BENCH_SERVER_ID,
      name: 'lt-scroll-rich-srv',
      discriminator: '8000',
      description: 'Isolated rich history-scroll benchmark server',
      ownerId: users[0].id,
      createdAt: serverCreatedAt,
    },
    category: {
      id: SCROLL_BENCH_CATEGORY_ID,
      serverId: SCROLL_BENCH_SERVER_ID,
      name: 'Public',
      position: 0,
      isPrivate: 0,
      creatorId: users[0].id,
    },
    channel: {
      id: SCROLL_BENCH_CHANNEL_ID,
      serverId: SCROLL_BENCH_SERVER_ID,
      categoryId: SCROLL_BENCH_CATEGORY_ID,
      name: 'rich-scroll-history',
      type: 'text',
      topic: 'Long rich history channel for scroll and rolling counter benchmarking',
      position: 0,
      creatorId: users[0].id,
      messageCount: messages.length,
      createdAt: serverCreatedAt,
      lastMessageAt: lastMessage.createdAt,
    },
    messages,
    reactions,
    threads,
    lastMessageId: lastMessage.id,
    lastMessageSeq: lastMessage.seq,
    lastMessageAt: lastMessage.createdAt,
    summaryCounts: {
      users: users.length,
      servers: 1,
      channels: 1,
      threads: threads.length,
      richMessages: messages.length,
      threadReplies: threads.reduce((sum, th) => sum + th.replies.length, 0),
      reactions: reactions.length,
    },
  }
}

export function buildScrollBenchResetDeleteStatements(extraMessageIds = [], batchSize = SCROLL_BENCH_RESET_DELETE_BATCH_SIZE) {
  const safeBatch = Math.max(1, Math.min(SCROLL_BENCH_RESET_DELETE_BATCH_SIZE, Number(batchSize) || SCROLL_BENCH_RESET_DELETE_BATCH_SIZE))
  const uniqueIds = [...new Set(extraMessageIds.filter(id => typeof id === 'string' && id.length > 0 && !id.startsWith(SCROLL_BENCH_MESSAGE_ID_PREFIX)))]
  const statements = []
  for (let i = 0; i < uniqueIds.length; i += safeBatch) {
    const slice = uniqueIds.slice(i, i + safeBatch)
    const inList = slice.map(id => sqlLit(id)).join(', ')
    statements.push(
      `DELETE FROM "community_message" WHERE "channel_id" = ${sqlLit(SCROLL_BENCH_CHANNEL_ID)} AND "id" IN (${inList});`,
    )
  }
  return statements
}

export function buildScrollBenchSeedChunks({
  topology,
  accounts,
  extraMessageIds = [],
  nowIso = new Date().toISOString(),
}) {
  if (!accounts || accounts.length < topology.users.length) {
    throw new Error(`Expected at least ${topology.users.length} scroll-bench accounts, got ${accounts?.length ?? 0}`)
  }

  const statements = []
  const nowLit = sqlLit(nowIso)

  // 0. Batched FTS5-safe cleanup of accumulated live-arrival messages from prior runs.
  statements.push(...buildScrollBenchResetDeleteStatements(extraMessageIds))

  // 1. Users
  const userRows = accounts.slice(0, topology.users.length).map(acc => {
    assertScrollPrefixId(acc.userId, 'userId')
    return `(${sqlLit(acc.userId)}, ${sqlLit(acc.name)}, ${sqlLit(acc.email)}, 1, 0, ${nowLit}, ${nowLit}, 0, ${sqlLit(acc.discriminator)})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "avatarVersion", "createdAt", "updatedAt", "isBot", "discriminator") VALUES',
    userRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "email" = excluded."email",\n  "emailVerified" = 1,\n  "updatedAt" = excluded."updatedAt",\n  "deletedAt" = NULL,\n  "discriminator" = excluded."discriminator";',
  ))

  // 2. Sessions (viewer + 3 peer senders)
  const sessionRows = accounts.slice(0, topology.users.length).map(acc => {
    assertScrollPrefixId(acc.sessionId, 'sessionId')
    return `(${sqlLit(acc.sessionId)}, ${sqlLit(acc.userId)}, ${sqlLit(acc.token)}, ${sqlLit(acc.expiresAt)}, ${nowLit}, ${nowLit})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt") VALUES',
    sessionRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "userId" = excluded."userId",\n  "token" = excluded."token",\n  "expiresAt" = excluded."expiresAt",\n  "updatedAt" = excluded."updatedAt";',
  ))

  // 3. Server
  const srv = topology.server
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_server" ("id", "name", "discriminator", "description", "official", "owner_id", "created_at", "invite_policy", "private_channel_create_policy", "default_notification_level") VALUES',
    [`(${sqlLit(srv.id)}, ${sqlLit(srv.name)}, ${sqlLit(srv.discriminator)}, ${sqlLit(srv.description)}, 0, ${sqlLit(srv.ownerId)}, ${sqlLit(srv.createdAt)}, 'everyone', 'everyone', 'all')`],
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "description" = excluded."description";',
  ))

  // 4. Server memberships (ALL 4 accounts: viewer as owner, 3 peer senders as member)
  const memberRows = topology.users.map((user, idx) => {
    const memberId = assertScrollPrefixId(`${SCROLL_PREFIX}sm_${pad(idx + 1)}`, 'serverMemberId')
    return `(${sqlLit(memberId)}, ${sqlLit(srv.id)}, ${sqlLit(user.id)}, ${sqlLit(user.role)}, ${sqlLit(srv.createdAt)})`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_server_member" ("id", "server_id", "user_id", "role", "joined_at") VALUES',
    memberRows,
    'ON CONFLICT("server_id", "user_id") DO UPDATE SET "role" = excluded."role";',
  ))

  // 5. Category
  const cat = topology.category
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_category" ("id", "server_id", "name", "position", "private", "creator_id") VALUES',
    [`(${sqlLit(cat.id)}, ${sqlLit(cat.serverId)}, ${sqlLit(cat.name)}, ${sqlLit(cat.position)}, ${sqlLit(cat.isPrivate)}, ${sqlLit(cat.creatorId)})`],
    'ON CONFLICT("server_id", "name") DO UPDATE SET "position" = excluded."position";',
  ))

  // 6. Primary rich text channel (explicitly reset message_count and last_message_at to seq 400)
  const ch = topology.channel
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
    [`(${sqlLit(ch.id)}, ${sqlLit(ch.serverId)}, ${sqlLit(ch.categoryId)}, ${sqlLit(ch.name)}, ${sqlLit(ch.type)}, ${sqlLit(ch.topic)}, ${sqlLit(ch.position)}, NULL, ${sqlLit(ch.creatorId)}, ${sqlLit(ch.messageCount)}, 0, NULL, ${sqlLit(ch.lastMessageAt)}, ${sqlLit(ch.createdAt)}, 'everyone', 'write', NULL)`],
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
  ))

  // 7. 400 rich text messages FIRST (before side threads so parent_message_id FK exists)
  const messageRows = topology.messages.map(msg =>
    `(${sqlLit(msg.id)}, ${sqlLit(msg.authorId)}, ${sqlLit(msg.content)}, 'default', ${sqlLit(msg.replyToId)}, ${sqlLit(msg.embedsJson)}, ${sqlLit(msg.createdAt)}, ${sqlLit(ch.id)}, ${sqlLit(msg.seq)}, NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
    messageRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "author_id" = excluded."author_id",\n  "content" = excluded."content",\n  "reply_to_id" = excluded."reply_to_id",\n  "embeds" = excluded."embeds",\n  "created_at" = excluded."created_at",\n  "deleted_at" = NULL;',
  ))

  // 8. 8 mid-history side threads + notify memberships + thread replies
  const threadChannelRows = topology.threads.map(th =>
    `(${sqlLit(th.id)}, ${sqlLit(th.serverId)}, NULL, ${sqlLit(th.name)}, 'thread', '', 0, ${sqlLit(th.parentChannelId)}, ${sqlLit(th.creatorId)}, ${sqlLit(th.messageCount)}, 0, ${sqlLit(th.parentMessageId)}, ${sqlLit(th.lastMessageAt)}, ${sqlLit(th.createdAt)}, 'everyone', 'write', NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel" ("id", "server_id", "category_id", "name", "type", "topic", "position", "parent_channel_id", "creator_id", "message_count", "archived", "parent_message_id", "last_message_at", "created_at", "posting_policy", "bot_default_permission", "default_notification_level") VALUES',
    threadChannelRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "name" = excluded."name",\n  "message_count" = excluded."message_count",\n  "last_message_at" = excluded."last_message_at";',
  ))

  const threadNotifyRows = topology.threads.map((th, idx) => {
    const rowId = assertScrollPrefixId(`${SCROLL_PREFIX}cm_th_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(th.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(th.createdAt)}, 0)`
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_channel_member" ("id", "channel_id", "user_id", "relation", "source", "added_at", "has_unread") VALUES',
    threadNotifyRows,
    'ON CONFLICT("channel_id", "user_id", "relation") DO UPDATE SET "has_unread" = excluded."has_unread";',
  ))

  const threadReplyRows = topology.threads.flatMap(th =>
    th.replies.map(r =>
      `(${sqlLit(r.id)}, ${sqlLit(r.authorId)}, ${sqlLit(r.content)}, 'default', NULL, NULL, ${sqlLit(r.createdAt)}, ${sqlLit(r.channelId)}, ${sqlLit(r.seq)}, NULL)`,
    ),
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
    threadReplyRows,
    'ON CONFLICT("id") DO UPDATE SET "content" = excluded."content", "deleted_at" = NULL;',
  ))

  // 9. Reactions on archetype-7 rows
  const reactionRows = topology.reactions.map(rx =>
    `(${sqlLit(rx.id)}, ${sqlLit(rx.messageId)}, ${sqlLit(rx.userId)}, ${sqlLit(rx.emoji)}, ${sqlLit(rx.createdAt)})`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_reaction" ("id", "message_id", "user_id", "emoji", "created_at") VALUES',
    reactionRows,
    'ON CONFLICT("message_id", "user_id", "emoji") DO UPDATE SET "created_at" = excluded."created_at";',
  ))

  // 10. Sequence watermarks (primary channel reset to 400 + side threads)
  const seqRows = [
    `(${sqlLit(ch.id)}, ${sqlLit(topology.lastMessageSeq)})`,
    ...topology.threads.map(th => `(${sqlLit(th.id)}, ${sqlLit(th.messageCount)})`),
  ]
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message_seq" ("channel_id", "next_seq") VALUES',
    seqRows,
    'ON CONFLICT("channel_id") DO UPDATE SET "next_seq" = excluded."next_seq";',
  ))

  // 11. Read states reset for ALL 4 accounts (viewer + 3 peer senders) to seq 400
  const readStateRows = topology.users.map((user, idx) => {
    const rsId = assertScrollPrefixId(`${SCROLL_PREFIX}rs_ch_${pad(idx + 1)}`, 'readStateId')
    return `(${sqlLit(rsId)}, ${sqlLit(user.id)}, ${sqlLit(ch.id)}, ${sqlLit(topology.lastMessageAt)}, ${sqlLit(topology.lastMessageId)}, ${sqlLit(topology.lastMessageSeq)})`
  })
  topology.threads.forEach((th, idx) => {
    const lastReply = th.replies[th.replies.length - 1]
    const rsId = assertScrollPrefixId(`${SCROLL_PREFIX}rs_th_${pad(idx + 1)}`, 'readStateId')
    readStateRows.push(
      `(${sqlLit(rsId)}, ${sqlLit(topology.viewer.id)}, ${sqlLit(th.id)}, ${sqlLit(lastReply.createdAt)}, ${sqlLit(lastReply.id)}, ${sqlLit(lastReply.seq)})`,
    )
  })
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_read_state" ("id", "user_id", "channel_id", "last_read_at", "last_read_message_id", "last_read_seq") VALUES',
    readStateRows,
    'ON CONFLICT("user_id", "channel_id") DO UPDATE SET\n  "last_read_at" = excluded."last_read_at",\n  "last_read_message_id" = excluded."last_read_message_id",\n  "last_read_seq" = excluded."last_read_seq";',
  ))

  return packSqlChunks(statements)
}

export function buildScrollBenchTeardownChunks({ channelIds = [], extraMessageIds = [] } = {}) {
  const statements = []
  const validatedChannelIds = [...new Set(channelIds)].map(id => assertScrollPrefixId(id, 'channelId'))

  // 1. Reactions and mentions referencing lt_scroll_* messages/channels/users
  statements.push(
    `DELETE FROM "community_reaction" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_mention" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  // 2. Delete live-arrival extra messages in FTS5-safe <=200 batches first
  statements.push(...buildScrollBenchResetDeleteStatements(extraMessageIds))

  // 3. Delete seeded messages in small channel batches for D1 FTS5 safety
  for (let i = 0; i < validatedChannelIds.length; i += DELETE_CHANNELS_PER_STATEMENT) {
    const slice = validatedChannelIds.slice(i, i + DELETE_CHANNELS_PER_STATEMENT)
    const inList = slice.map(id => sqlLit(id)).join(', ')
    statements.push(
      `DELETE FROM "community_message" WHERE "channel_id" IN (${inList}) AND ("id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}');`,
    )
  }
  statements.push(
    `DELETE FROM "community_message" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "author_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  // 4. Dependent channel/user metadata tables
  statements.push(
    `DELETE FROM "community_read_state" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_channel_member" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_message_seq" WHERE "channel_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  // 5. Channels: child threads first, then top-level channel
  statements.push(
    `DELETE FROM "community_channel" WHERE "parent_channel_id" IS NOT NULL AND ("id" GLOB '${SCROLL_GLOB_PATTERN}' OR "parent_channel_id" GLOB '${SCROLL_GLOB_PATTERN}');`,
  )
  statements.push(
    `DELETE FROM "community_channel" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  // 6. Category, server members, server BEFORE user delete (owner_id ON DELETE RESTRICT)
  statements.push(
    `DELETE FROM "community_category" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_server_member" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "server_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_server" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "owner_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  // 7. Friendships, read-state revisions, sessions, users
  statements.push(
    `DELETE FROM "community_friendship" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "requester_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "addressee_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "community_read_state_revision" WHERE "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "session" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "userId" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )
  statements.push(
    `DELETE FROM "user" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}';`,
  )

  return packSqlChunks(statements)
}

export function buildScrollTeardownVerifySql() {
  const columns = SCROLL_TEARDOWN_VERIFY_TABLES.map(({ table, predicate }) =>
    `(SELECT COUNT(*) FROM "${table}" WHERE ${predicate}) AS "${table}"`,
  )
  return `SELECT ${columns.join(', ')};`
}

async function executeChunks(guard, chunks, { prefix, wranglerBin, timeoutMs, executeWrangler }) {
  const tmpDir = await mkdtemp(join(os.tmpdir(), `alook-scroll-bench-${prefix}-`))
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

export async function seedScrollBench(rawOptions = {}) {
  const guard = assertSafeD1Target({
    target: rawOptions.target,
    d1DatabaseName: rawOptions.d1DatabaseName,
    d1DatabaseId: rawOptions.d1DatabaseId,
    persistTo: rawOptions.persistTo,
    remote: rawOptions.remote,
    wranglerConfig: rawOptions.wranglerConfig,
    repoRoot: rawOptions.repoRoot,
  })
  const topology = buildScrollBenchTopology()
  const baseUrlForSigning = guard.target === 'staging'
    ? 'https://staging.alook.ai'
    : (rawOptions.baseUrl ?? 'http://localhost:3000')
  const authCfg = rawOptions.dryRun && !rawOptions.sessionSeed && !process.env.LOADTEST_SESSION_SEED
    ? { sessionSeed: 'dry-run-placeholder-seed', betterAuthSecret: 'dry-run-placeholder-secret' }
    : resolveRouteBenchAuthConfig(rawOptions, process.env, { target: guard.target, baseUrl: baseUrlForSigning })

  const accounts = buildScrollBenchAccounts({
    baseUrl: baseUrlForSigning,
    count: topology.users.length,
    sessionSeed: authCfg.sessionSeed,
    betterAuthSecret: authCfg.betterAuthSecret,
  })

  let extraMessageIds = []
  if (!rawOptions.dryRun) {
    const queryResult = await runWranglerD1(guard, {
      command: SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL,
      json: true,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
    extraMessageIds = parseWranglerJsonRows(queryResult?.stdout)
      .map(row => row?.id)
      .filter(id => typeof id === 'string')
  }

  const packed = buildScrollBenchSeedChunks({ topology, accounts, extraMessageIds })
  if (!rawOptions.dryRun) {
    await executeChunks(guard, packed.chunks, {
      prefix: 'seed',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs: rawOptions.timeoutMs ?? 120000,
      executeWrangler: rawOptions.executeWrangler,
    })
  }

  return {
    action: 'seed-scroll-bench',
    dryRun: Boolean(rawOptions.dryRun),
    target: guard.target,
    databaseName: guard.databaseName,
    databaseId: guard.databaseId,
    persistTo: guard.persistTo,
    serverId: topology.server.id,
    channelId: topology.channel.id,
    purgedExtraMessages: extraMessageIds.length,
    chunks: packed.chunks.length,
    statements: packed.statementCount,
    maxStatementBytes: packed.maxStatementBytes,
    counts: topology.summaryCounts,
  }
}

export async function teardownScrollBench(rawOptions = {}) {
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
  let extraMessageIds = []
  if (!rawOptions.dryRun) {
    const [channelQuery, extraQuery] = await Promise.all([
      runWranglerD1(guard, {
        command: SCROLL_TEARDOWN_CHANNEL_DISCOVERY_SQL,
        json: true,
        wranglerBin: rawOptions.wranglerBin,
        timeoutMs: rawOptions.timeoutMs ?? 120000,
        executeWrangler: rawOptions.executeWrangler,
      }),
      runWranglerD1(guard, {
        command: SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL,
        json: true,
        wranglerBin: rawOptions.wranglerBin,
        timeoutMs: rawOptions.timeoutMs ?? 120000,
        executeWrangler: rawOptions.executeWrangler,
      }),
    ])
    channelIds = parseWranglerJsonRows(channelQuery?.stdout)
      .map(row => row?.id)
      .filter(id => typeof id === 'string')
    extraMessageIds = parseWranglerJsonRows(extraQuery?.stdout)
      .map(row => row?.id)
      .filter(id => typeof id === 'string')
  }

  const packed = buildScrollBenchTeardownChunks({ channelIds, extraMessageIds })
  const verifySql = buildScrollTeardownVerifySql()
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
    const countsRow = parseWranglerJsonRows(verifyResult?.stdout)[0] ?? {}
    const remainingByTable = {}
    let totalRemaining = 0
    for (const { table } of SCROLL_TEARDOWN_VERIFY_TABLES) {
      const count = Number(countsRow[table] ?? 0)
      remainingByTable[table] = count
      totalRemaining += count
    }
    verification = { remainingByTable, totalRemaining }
    if (totalRemaining > 0) {
      throw new Error(`Teardown verification failed: ${totalRemaining} ${SCROLL_GLOB_PATTERN} rows remain (${JSON.stringify(remainingByTable)})`)
    }
  }

  return {
    action: 'teardown-scroll-bench',
    dryRun: Boolean(rawOptions.dryRun),
    target: guard.target,
    databaseName: guard.databaseName,
    databaseId: guard.databaseId,
    persistTo: guard.persistTo,
    discoveredChannels: channelIds.length,
    discoveredExtraMessages: extraMessageIds.length,
    chunks: packed.chunks.length,
    statements: packed.statementCount,
    maxStatementBytes: packed.maxStatementBytes,
    verification,
  }
}
