import { seedRichPreviewMessagesViaApi } from '../telemetry/rich-preview-seed.mjs'
import { runWranglerD1 } from '../route-bench/d1-guard.mjs'
import {
  buildCommonTeardownChunks,
  buildCommonTeardownVerifyTables,
  buildCommunityCoreSeedStatements,
  buildInsertStatements,
  buildTeardownVerifySqlFor,
  buildUserAndSessionSeedStatements,
  executeSqlChunks,
  packSqlChunks,
  pad,
  parseWranglerJsonRows,
  resolveBenchSeedAuth,
  resolveD1TargetGuard,
  sqlLit,
  verifyTeardownZeroRows,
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

const REACTION_EMOJIS = Object.freeze(['👍', '🔥', '👀'])
const THREAD_PARENT_SEQS = Object.freeze([189, 209, 229, 249, 269, 289, 309, 329])

export const SCROLL_TEARDOWN_CHANNEL_DISCOVERY_SQL =
  `SELECT "id" FROM "community_channel" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' ORDER BY ("parent_channel_id" IS NULL) ASC, "id" ASC;`

export const SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL =
  `SELECT "id" FROM "community_message" WHERE "channel_id" = '${SCROLL_BENCH_CHANNEL_ID}' AND NOT ("id" GLOB '${SCROLL_BENCH_MESSAGE_ID_PREFIX}*') ORDER BY "seq" ASC;`

const commonScrollVerifyTables = buildCommonTeardownVerifyTables(SCROLL_GLOB_PATTERN)
export const SCROLL_TEARDOWN_VERIFY_TABLES = Object.freeze([
  ...commonScrollVerifyTables.slice(0, 8),
  { table: 'community_reaction', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  { table: 'community_mention', predicate: `"id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}'` },
  ...commonScrollVerifyTables.slice(8),
])

function buildRichMessageSpec(seq, users) {
  const archetype = (seq - 1) % 10
  const msgId = assertScrollPrefixId(`${SCROLL_BENCH_MESSAGE_ID_PREFIX}${pad(seq, 4)}`, 'messageId')
  const peerIdx = 1 + ((seq - 1) % (users.length - 1))
  let authorId = seq % 4 === 0 ? users[0].id : users[peerIdx].id
  let replyToId = null
  let embeds = null
  let type = 'default'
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
    const langSlot = Math.floor((seq - 1) / 10) % 4
    const lang = langSlot === 0 ? 'html' : langSlot === 1 ? 'typescript' : langSlot === 2 ? 'json' : 'sql'
    if (lang === 'html') {
      content = [
        `Inline HTML card layout sample for sequence ${seq}:`,
        '```html',
        `<article data-scroll-card="${seq}" style="padding:12px;border-radius:8px">`,
        `  <h4>Scroll Frame Telemetry #${seq}</h4>`,
        '  <p>Verifying HTML/rich block height stability and zero blank frames during rapid scroll.</p>',
        '</article>',
        '```',
      ].join('\n')
    } else if (lang === 'typescript') {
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
    if (seq % 20 === 0) {
      type = 'question'
      content = `Interactive decision checkpoint #${seq}: confirm scroll performance gate.`
      embeds = [
        {
          kind: 'decision_card',
          version: 1,
          summary: `Scroll perf checkpoint #${seq}`,
          assignees: [{ userId: users[0].id, handle: `${users[0].name}#${users[0].discriminator}` }],
          questions: [
            {
              id: 'q1',
              header: 'Scroll Gate',
              question: `Keep zero-blanking & <= 8px pagination jump budget for row #${seq}?`,
              multiSelect: false,
              allowOther: false,
              options: [
                { id: 'o1', label: 'Enforce strict budget', description: 'Fail on blank frames or jump > 8px', recommended: true },
                { id: 'o2', label: 'Observe only', description: 'Record metrics without failing' },
              ],
            },
          ],
        },
      ]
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
  }

  return {
    id: msgId,
    seq,
    archetype,
    type,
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

  // 1-2. Users + Sessions (viewer + 3 peer senders)
  statements.push(...buildUserAndSessionSeedStatements(
    accounts.slice(0, topology.users.length),
    nowLit,
    assertScrollPrefixId,
  ))

  // 3-6. Server, memberships, category, primary rich text channel
  const srv = topology.server
  const memberRows = topology.users.map((user, idx) => {
    const memberId = assertScrollPrefixId(`${SCROLL_PREFIX}sm_${pad(idx + 1)}`, 'serverMemberId')
    return `(${sqlLit(memberId)}, ${sqlLit(srv.id)}, ${sqlLit(user.id)}, ${sqlLit(user.role)}, ${sqlLit(srv.createdAt)})`
  })
  const cat = topology.category
  const ch = topology.channel
  statements.push(...buildCommunityCoreSeedStatements({
    servers: [`(${sqlLit(srv.id)}, ${sqlLit(srv.name)}, ${sqlLit(srv.discriminator)}, ${sqlLit(srv.description)}, 0, ${sqlLit(srv.ownerId)}, ${sqlLit(srv.createdAt)}, 'everyone', 'everyone', 'all')`],
    serverMembers: memberRows,
    categories: [`(${sqlLit(cat.id)}, ${sqlLit(cat.serverId)}, ${sqlLit(cat.name)}, ${sqlLit(cat.position)}, ${sqlLit(cat.isPrivate)}, ${sqlLit(cat.creatorId)})`],
    channels: [`(${sqlLit(ch.id)}, ${sqlLit(ch.serverId)}, ${sqlLit(ch.categoryId)}, ${sqlLit(ch.name)}, ${sqlLit(ch.type)}, ${sqlLit(ch.topic)}, ${sqlLit(ch.position)}, NULL, ${sqlLit(ch.creatorId)}, ${sqlLit(ch.messageCount)}, 0, NULL, ${sqlLit(ch.lastMessageAt)}, ${sqlLit(ch.createdAt)}, 'everyone', 'write', NULL)`],
  }))

  // 7. 400 rich text messages FIRST (before side threads so parent_message_id FK exists)
  const messageRows = topology.messages.map(msg =>
    `(${sqlLit(msg.id)}, ${sqlLit(msg.authorId)}, ${sqlLit(msg.content)}, ${sqlLit(msg.type ?? 'default')}, ${sqlLit(msg.replyToId)}, ${sqlLit(msg.embedsJson)}, ${sqlLit(msg.createdAt)}, ${sqlLit(ch.id)}, ${sqlLit(msg.seq)}, NULL)`,
  )
  statements.push(...buildInsertStatements(
    'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
    messageRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "author_id" = excluded."author_id",\n  "content" = excluded."content",\n  "type" = excluded."type",\n  "reply_to_id" = excluded."reply_to_id",\n  "embeds" = excluded."embeds",\n  "created_at" = excluded."created_at",\n  "deleted_at" = NULL;',
  ))

  // 8. 8 mid-history side threads + notify memberships + thread replies
  const threadChannelRows = topology.threads.map(th =>
    `(${sqlLit(th.id)}, ${sqlLit(th.serverId)}, NULL, ${sqlLit(th.name)}, 'thread', '', 0, ${sqlLit(th.parentChannelId)}, ${sqlLit(th.creatorId)}, ${sqlLit(th.messageCount)}, 0, ${sqlLit(th.parentMessageId)}, ${sqlLit(th.lastMessageAt)}, ${sqlLit(th.createdAt)}, 'everyone', 'write', NULL)`,
  )
  const threadNotifyRows = topology.threads.map((th, idx) => {
    const rowId = assertScrollPrefixId(`${SCROLL_PREFIX}cm_th_${pad(idx + 1)}`, 'channelMemberId')
    return `(${sqlLit(rowId)}, ${sqlLit(th.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(th.createdAt)})`
  })
  statements.push(...buildCommunityCoreSeedStatements({
    channels: threadChannelRows,
    channelMembers: threadNotifyRows,
  }))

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

  // 10-11. Channel head watermarks & account read cursors (ALL 4 accounts to seq 400 + side threads)
  const channelHeads = [
    [ch.id, topology.lastMessageSeq],
    ...topology.threads.map(th => [th.id, th.messageCount]),
  ]
  const cursorRows = topology.users.map((user) =>
    `(${sqlLit(user.id)}, ${sqlLit(ch.id)}, 0, 0, ${sqlLit(topology.lastMessageSeq)}, ${sqlLit(topology.lastMessageId)}, ${sqlLit(topology.lastMessageAt)}, 0, 0)`,
  )
  topology.threads.forEach((th) => {
    const lastReply = th.replies[th.replies.length - 1]
    cursorRows.push(
      `(${sqlLit(topology.viewer.id)}, ${sqlLit(th.id)}, 1, 0, ${sqlLit(lastReply.seq)}, ${sqlLit(lastReply.id)}, ${sqlLit(lastReply.createdAt)}, 0, 0)`,
    )
  })
  statements.push(...buildCommunityCoreSeedStatements({
    channelHeads,
    accountCursors: cursorRows,
  }))

  return packSqlChunks(statements)
}

export function buildScrollBenchTeardownChunks({ channelIds = [], extraMessageIds = [] } = {}) {
  return buildCommonTeardownChunks({
    globPattern: SCROLL_GLOB_PATTERN,
    channelIds,
    assertChannelId: assertScrollPrefixId,
    leadingStatements: [
      `DELETE FROM "community_reaction" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
      `DELETE FROM "community_mention" WHERE "id" GLOB '${SCROLL_GLOB_PATTERN}' OR "message_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "channel_id" GLOB '${SCROLL_GLOB_PATTERN}' OR "user_id" GLOB '${SCROLL_GLOB_PATTERN}';`,
      ...buildScrollBenchResetDeleteStatements(extraMessageIds),
    ],
  })
}

export function buildScrollTeardownVerifySql() {
  return buildTeardownVerifySqlFor(SCROLL_TEARDOWN_VERIFY_TABLES)
}

export const SCROLL_BENCH_RICH_PREVIEW_INSERT_AFTER_SEQ = 320

export function buildScrollBenchSplitSeedPlan({
  topology,
  accounts,
  extraMessageIds = [],
  insertAfterSeq = SCROLL_BENCH_RICH_PREVIEW_INSERT_AFTER_SEQ,
  nowIso = new Date().toISOString(),
}) {
  if (!accounts || accounts.length < topology.users.length) {
    throw new Error(`Expected at least ${topology.users.length} scroll-bench accounts, got ${accounts?.length ?? 0}`)
  }

  const nowLit = sqlLit(nowIso)
  const srv = topology.server
  const cat = topology.category
  const ch = topology.channel
  const preStatements = []

  // 0. Batched FTS5-safe cleanup of accumulated live-arrival messages from prior runs.
  preStatements.push(...buildScrollBenchResetDeleteStatements(extraMessageIds))

  // 1-2. Users + Sessions (viewer + 3 peer senders)
  preStatements.push(...buildUserAndSessionSeedStatements(
    accounts.slice(0, topology.users.length),
    nowLit,
    assertScrollPrefixId,
  ))

  // 3-6. Server, memberships, category, primary rich text channel
  const memberRows = topology.users.map((user, idx) => {
    const memberId = assertScrollPrefixId(`${SCROLL_PREFIX}sm_${pad(idx + 1)}`, 'serverMemberId')
    return `(${sqlLit(memberId)}, ${sqlLit(srv.id)}, ${sqlLit(user.id)}, ${sqlLit(user.role)}, ${sqlLit(srv.createdAt)})`
  })
  const preMessages = topology.messages.filter(m => m.seq <= insertAfterSeq)
  const lastPreMsg = preMessages[preMessages.length - 1]
  preStatements.push(...buildCommunityCoreSeedStatements({
    servers: [`(${sqlLit(srv.id)}, ${sqlLit(srv.name)}, ${sqlLit(srv.discriminator)}, ${sqlLit(srv.description)}, 0, ${sqlLit(srv.ownerId)}, ${sqlLit(srv.createdAt)}, 'everyone', 'everyone', 'all')`],
    serverMembers: memberRows,
    categories: [`(${sqlLit(cat.id)}, ${sqlLit(cat.serverId)}, ${sqlLit(cat.name)}, ${sqlLit(cat.position)}, ${sqlLit(cat.isPrivate)}, ${sqlLit(cat.creatorId)})`],
    channels: [`(${sqlLit(ch.id)}, ${sqlLit(ch.serverId)}, ${sqlLit(ch.categoryId)}, ${sqlLit(ch.name)}, ${sqlLit(ch.type)}, ${sqlLit(ch.topic)}, ${sqlLit(ch.position)}, NULL, ${sqlLit(ch.creatorId)}, ${sqlLit(preMessages.length)}, 0, NULL, ${sqlLit(lastPreMsg.createdAt)}, ${sqlLit(ch.createdAt)}, 'everyone', 'write', NULL)`],
  }))

  const preMessageRows = preMessages.map(msg =>
    `(${sqlLit(msg.id)}, ${sqlLit(msg.authorId)}, ${sqlLit(msg.content)}, ${sqlLit(msg.type ?? 'default')}, ${sqlLit(msg.replyToId)}, ${sqlLit(msg.embedsJson)}, ${sqlLit(msg.createdAt)}, ${sqlLit(ch.id)}, ${sqlLit(msg.seq)}, NULL)`,
  )
  preStatements.push(...buildInsertStatements(
    'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
    preMessageRows,
    'ON CONFLICT("id") DO UPDATE SET\n  "author_id" = excluded."author_id",\n  "content" = excluded."content",\n  "type" = excluded."type",\n  "reply_to_id" = excluded."reply_to_id",\n  "embeds" = excluded."embeds",\n  "created_at" = excluded."created_at",\n  "deleted_at" = NULL;',
  ))
  preStatements.push(...buildCommunityCoreSeedStatements({
    channelHeads: [[ch.id, lastPreMsg.seq]],
  }))

  const buildPostRichChunks = ({ apiInsertedCount = 0, postBaseMs = Date.now() + 2000 } = {}) => {
    const startPostSeq = insertAfterSeq + apiInsertedCount + 1
    const postMessages = topology.messages
      .filter(m => m.seq >= startPostSeq)
      .map((msg, idx) => ({
        ...msg,
        createdAt: new Date(postBaseMs + (idx + 1) * 1000).toISOString(),
      }))
    const postStatements = []
    const lastPostMsg = postMessages[postMessages.length - 1] ?? lastPreMsg

    if (postMessages.length > 0) {
      const postMessageRows = postMessages.map(msg =>
        `(${sqlLit(msg.id)}, ${sqlLit(msg.authorId)}, ${sqlLit(msg.content)}, ${sqlLit(msg.type ?? 'default')}, ${sqlLit(msg.replyToId)}, ${sqlLit(msg.embedsJson)}, ${sqlLit(msg.createdAt)}, ${sqlLit(ch.id)}, ${sqlLit(msg.seq)}, NULL)`,
      )
      postStatements.push(...buildInsertStatements(
        'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
        postMessageRows,
        'ON CONFLICT("id") DO UPDATE SET\n  "author_id" = excluded."author_id",\n  "content" = excluded."content",\n  "type" = excluded."type",\n  "reply_to_id" = excluded."reply_to_id",\n  "embeds" = excluded."embeds",\n  "created_at" = excluded."created_at",\n  "deleted_at" = NULL;',
      ))
    }

    // Side threads + replies
    const threadChannelRows = topology.threads.map(th =>
      `(${sqlLit(th.id)}, ${sqlLit(th.serverId)}, NULL, ${sqlLit(th.name)}, 'thread', '', 0, ${sqlLit(th.parentChannelId)}, ${sqlLit(th.creatorId)}, ${sqlLit(th.messageCount)}, 0, ${sqlLit(th.parentMessageId)}, ${sqlLit(th.lastMessageAt)}, ${sqlLit(th.createdAt)}, 'everyone', 'write', NULL)`,
    )
    const threadNotifyRows = topology.threads.map((th, idx) => {
      const rowId = assertScrollPrefixId(`${SCROLL_PREFIX}cm_th_${pad(idx + 1)}`, 'channelMemberId')
      return `(${sqlLit(rowId)}, ${sqlLit(th.id)}, ${sqlLit(topology.viewer.id)}, 'notify', 'spoke', ${sqlLit(th.createdAt)})`
    })
    postStatements.push(...buildCommunityCoreSeedStatements({
      channels: threadChannelRows,
      channelMembers: threadNotifyRows,
    }))

    const threadReplyRows = topology.threads.flatMap(th =>
      th.replies.map(r =>
        `(${sqlLit(r.id)}, ${sqlLit(r.authorId)}, ${sqlLit(r.content)}, 'default', NULL, NULL, ${sqlLit(r.createdAt)}, ${sqlLit(r.channelId)}, ${sqlLit(r.seq)}, NULL)`,
      ),
    )
    postStatements.push(...buildInsertStatements(
      'INSERT INTO "community_message" ("id", "author_id", "content", "type", "reply_to_id", "embeds", "created_at", "channel_id", "seq", "deleted_at") VALUES',
      threadReplyRows,
      'ON CONFLICT("id") DO UPDATE SET "content" = excluded."content", "deleted_at" = NULL;',
    ))

    const existingSqlMessageIds = new Set([...preMessages, ...postMessages].map(m => m.id))
    const reactionRows = topology.reactions
      .filter(rx => existingSqlMessageIds.has(rx.messageId))
      .map(rx => `(${sqlLit(rx.id)}, ${sqlLit(rx.messageId)}, ${sqlLit(rx.userId)}, ${sqlLit(rx.emoji)}, ${sqlLit(rx.createdAt)})`)
    if (reactionRows.length > 0) {
      postStatements.push(...buildInsertStatements(
        'INSERT INTO "community_reaction" ("id", "message_id", "user_id", "emoji", "created_at") VALUES',
        reactionRows,
        'ON CONFLICT("message_id", "user_id", "emoji") DO UPDATE SET "created_at" = excluded."created_at";',
      ))
    }

    const totalCount = preMessages.length + apiInsertedCount + postMessages.length
    postStatements.push(
      `UPDATE "community_channel" SET "message_count" = ${sqlLit(totalCount)}, "last_message_at" = ${sqlLit(lastPostMsg.createdAt)} WHERE "id" = ${sqlLit(ch.id)};`,
    )
    const channelHeads = [
      [ch.id, lastPostMsg.seq],
      ...topology.threads.map(th => [th.id, th.messageCount]),
    ]
    const cursorRows = topology.users.map((user) =>
      `(${sqlLit(user.id)}, ${sqlLit(ch.id)}, 0, 0, ${sqlLit(lastPostMsg.seq)}, ${sqlLit(lastPostMsg.id)}, ${sqlLit(lastPostMsg.createdAt)}, 0, 0)`,
    )
    topology.threads.forEach((th) => {
      const lastReply = th.replies[th.replies.length - 1]
      cursorRows.push(
        `(${sqlLit(topology.viewer.id)}, ${sqlLit(th.id)}, 1, 0, ${sqlLit(lastReply.seq)}, ${sqlLit(lastReply.id)}, ${sqlLit(lastReply.createdAt)}, 0, 0)`,
      )
    })
    postStatements.push(...buildCommunityCoreSeedStatements({
      channelHeads,
      accountCursors: cursorRows,
    }))

    return packSqlChunks(postStatements)
  }

  return {
    insertAfterSeq,
    preRich: packSqlChunks(preStatements),
    buildPostRichChunks,
  }
}

export async function seedScrollBench(rawOptions = {}) {
  const guard = resolveD1TargetGuard(rawOptions)
  const topology = buildScrollBenchTopology()
  const { baseUrlForSigning, authCfg } = resolveBenchSeedAuth(rawOptions, guard)
  const timeoutMs = rawOptions.timeoutMs ?? 120000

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
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    extraMessageIds = parseWranglerJsonRows(queryResult?.stdout)
      .map(row => row?.id)
      .filter(id => typeof id === 'string')
  }

  const shouldSeedApiRich = !rawOptions.dryRun
    && rawOptions.skipApiRichSeed !== true
    && (typeof rawOptions.seedRichAttachmentsFn === 'function' || !rawOptions.executeWrangler)

  let richPreviews = null
  let totalChunks = 0
  let totalStatements = 0
  let maxStatementBytes = 0

  if (shouldSeedApiRich) {
    // Seed SQL 1..320 -> API HTML/GenUI previews at seq 321..322 -> SQL 323..400
    // so live HTML preview <iframe>s land inside the active scroll-up / scroll-down sweep band.
    const splitPlan = buildScrollBenchSplitSeedPlan({ topology, accounts, extraMessageIds })
    await executeSqlChunks(guard, splitPlan.preRich.chunks, {
      tmpPrefix: 'alook-scroll-bench',
      prefix: 'seed-pre',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    const seedRichFn = rawOptions.seedRichAttachmentsFn ?? seedRichPreviewMessagesViaApi
    richPreviews = await seedRichFn({
      baseUrl: baseUrlForSigning,
      account: accounts[0],
      channelId: topology.channel.id,
      noncePrefix: 'lt-scroll-rich',
      timeoutMs: Math.min(timeoutMs, 30000),
    })
    const apiInsertedCount = (richPreviews?.htmlMessageId ? 1 : 0) + (richPreviews?.genUiMessageId ? 1 : 0)
    richPreviews = {
      ...richPreviews,
      htmlMessageSeq: richPreviews?.htmlMessageId ? splitPlan.insertAfterSeq + 1 : null,
      genUiMessageSeq: richPreviews?.genUiMessageId ? splitPlan.insertAfterSeq + 2 : null,
    }
    const postRich = splitPlan.buildPostRichChunks({
      apiInsertedCount,
      postBaseMs: Date.now() + 2000,
    })
    await executeSqlChunks(guard, postRich.chunks, {
      tmpPrefix: 'alook-scroll-bench',
      prefix: 'seed-post',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    totalChunks = splitPlan.preRich.chunks.length + postRich.chunks.length
    totalStatements = splitPlan.preRich.statementCount + postRich.statementCount
    maxStatementBytes = Math.max(splitPlan.preRich.maxStatementBytes, postRich.maxStatementBytes)
  } else {
    const packed = buildScrollBenchSeedChunks({ topology, accounts, extraMessageIds })
    if (!rawOptions.dryRun) {
      await executeSqlChunks(guard, packed.chunks, {
        tmpPrefix: 'alook-scroll-bench',
        prefix: 'seed',
        wranglerBin: rawOptions.wranglerBin,
        timeoutMs,
        executeWrangler: rawOptions.executeWrangler,
      })
    }
    totalChunks = packed.chunks.length
    totalStatements = packed.statementCount
    maxStatementBytes = packed.maxStatementBytes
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
    chunks: totalChunks,
    statements: totalStatements,
    maxStatementBytes,
    counts: topology.summaryCounts,
    richPreviews,
  }
}

export async function teardownScrollBench(rawOptions = {}) {
  const guard = resolveD1TargetGuard(rawOptions)
  const timeoutMs = rawOptions.timeoutMs ?? 120000

  let channelIds = []
  let extraMessageIds = []
  if (!rawOptions.dryRun) {
    const [channelQuery, extraQuery] = await Promise.all([
      runWranglerD1(guard, {
        command: SCROLL_TEARDOWN_CHANNEL_DISCOVERY_SQL,
        json: true,
        wranglerBin: rawOptions.wranglerBin,
        timeoutMs,
        executeWrangler: rawOptions.executeWrangler,
      }),
      runWranglerD1(guard, {
        command: SCROLL_EXTRA_MESSAGES_DISCOVERY_SQL,
        json: true,
        wranglerBin: rawOptions.wranglerBin,
        timeoutMs,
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
    await executeSqlChunks(guard, packed.chunks, {
      tmpPrefix: 'alook-scroll-bench',
      prefix: 'teardown',
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
    verification = await verifyTeardownZeroRows(guard, {
      verifySql,
      tables: SCROLL_TEARDOWN_VERIFY_TABLES,
      label: SCROLL_GLOB_PATTERN,
      wranglerBin: rawOptions.wranglerBin,
      timeoutMs,
      executeWrangler: rawOptions.executeWrangler,
    })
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
