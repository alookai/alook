import { performance } from "node:perf_hooks"
import { queries } from "@alook/shared/db"
import {
  analyzeQueryPlans,
  createKernelHarness,
  type KernelHarness,
  type QueryPlanAudit,
} from "./kernel-fixture.harness"
import {
  createRealD1BenchHarness,
  type RealD1Meta,
  type RealD1QueryHotspot,
  type RealD1SampleMetrics,
} from "./real-d1-bench.harness"

export type KernelBenchPreset = "ci" | "bench"

interface BenchmarkMetricRow {
  id: string
  category: "real-d1-http" | "hot-path" | "scale-stress"
  label: string
  iterations: number
  syncSqlCount: number
  syncBatches: number
  syncD1Waves: number
  bgD1Waves: number
  syncRowsRead: number | null
  bgRowsRead: number | null
  syncRowsWritten: number
  syncDoRpcs: number
  totalSqlCount: number
  totalBatches: number
  totalD1Waves: number
  totalRowsRead: number | null
  totalRowsWritten: number
  totalDoRpcs: number
  payloadBytes: number
  eqpTableScans: number
  eqpTempBTrees: number
  eqpScanTables: string[]
  p50Ms: number
  p95Ms: number
  totalP50Ms?: number
  totalP95Ms?: number
  topQueries?: RealD1QueryHotspot[]
  extra?: Record<string, number | string>
}

interface KernelBenchmarkReport {
  preset: KernelBenchPreset
  generatedAt: string
  realD1Meta: RealD1Meta
  rows: BenchmarkMetricRow[]
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(2))
}

function median(values: readonly number[]): number {
  return percentile([...values].sort((a, b) => a - b), 50)
}

async function measureScenario(
  h: KernelHarness,
  opts: {
    id: string
    category: "hot-path" | "scale-stress"
    label: string
    iterations: number
    beforeEach?: (iter: number) => Promise<void> | void
    run: (iter: number) => Promise<number | void>
    extra?: () => Record<string, number | string> | undefined
  },
): Promise<BenchmarkMetricRow> {
  const times: number[] = []
  const syncSqls: number[] = []
  const syncBatches: number[] = []
  const syncWaves: number[] = []
  const syncRows: number[] = []
  const syncDos: number[] = []
  const totalSqls: number[] = []
  const totalBatches: number[] = []
  const totalWaves: number[] = []
  const totalRows: number[] = []
  const totalDos: number[] = []
  const payloads: number[] = []
  let lastAudit: QueryPlanAudit = { uniqueStatements: 0, businessTableScans: [], tempBTrees: [] }

  for (let i = 0; i < opts.iterations; i += 1) {
    if (opts.beforeEach) await opts.beforeEach(i)
    await h.flushWaitUntil()
    h.resetCounters()

    const t0 = performance.now()
    const bytes = await opts.run(i)
    const elapsed = performance.now() - t0
    times.push(elapsed)
    payloads.push(typeof bytes === "number" ? bytes : 0)

    syncSqls.push(h.counters.d1Queries)
    syncBatches.push(h.counters.d1Batches)
    syncWaves.push(h.counters.d1Waves)
    syncRows.push(h.counters.rowsWritten)
    syncDos.push(h.counters.wsDoRpcs.length)

    await h.flushWaitUntil()

    totalSqls.push(h.counters.d1Queries)
    totalBatches.push(h.counters.d1Batches)
    totalWaves.push(h.counters.d1Waves)
    totalRows.push(h.counters.rowsWritten)
    totalDos.push(h.counters.wsDoRpcs.length)

    if (i === opts.iterations - 1) {
      lastAudit = analyzeQueryPlans(h.sqlite, h.counters.statements)
    }
  }

  const sortedTimes = [...times].sort((a, b) => a - b)
  const medSyncWaves = median(syncWaves)
  const medTotalWaves = median(totalWaves)
  return {
    id: opts.id,
    category: opts.category,
    label: opts.label,
    iterations: opts.iterations,
    syncSqlCount: median(syncSqls),
    syncBatches: median(syncBatches),
    syncD1Waves: medSyncWaves,
    bgD1Waves: Math.max(0, medTotalWaves - medSyncWaves),
    syncRowsRead: null,
    bgRowsRead: null,
    syncRowsWritten: median(syncRows),
    syncDoRpcs: median(syncDos),
    totalSqlCount: median(totalSqls),
    totalBatches: median(totalBatches),
    totalD1Waves: medTotalWaves,
    totalRowsRead: null,
    totalRowsWritten: median(totalRows),
    totalDoRpcs: median(totalDos),
    payloadBytes: median(payloads),
    eqpTableScans: lastAudit.businessTableScans.length,
    eqpTempBTrees: lastAudit.tempBTrees.length,
    eqpScanTables: [...new Set(lastAudit.businessTableScans.map((s) => s.table))],
    p50Ms: percentile(sortedTimes, 50),
    p95Ms: percentile(sortedTimes, 95),
    ...(opts.extra ? { extra: opts.extra() } : {}),
  }
}

async function runHotPathBenchmarks(iterations: number): Promise<BenchmarkMetricRow[]> {
  const h = await createKernelHarness()
  const rows: BenchmarkMetricRow[] = []
  try {
    // 1a. Human send — public server channel
    rows.push(
      await measureScenario(h, {
        id: "human_send_server_channel",
        category: "hot-path",
        label: "POST /channels/:id/messages (Human server channel)",
        iterations,
        run: async (i) => {
          const res = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: `Bench human server ${i}` }),
          })
          if (res.status !== 201) throw new Error(`human_send_server_channel failed: ${res.status}`)
        },
      }),
    )

    // 1b. Human send — 1:1 DM
    rows.push(
      await measureScenario(h, {
        id: "human_send_dm",
        category: "hot-path",
        label: "POST /channels/:id/messages (Human 1:1 DM)",
        iterations,
        run: async (i) => {
          const res = await h.callApi(`/api/community/channels/${h.ids.dmAbId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: `Bench human dm ${i}` }),
          })
          if (res.status !== 201) throw new Error(`human_send_dm failed: ${res.status}`)
        },
      }),
    )

    // 1c. Human send — side thread
    rows.push(
      await measureScenario(h, {
        id: "human_send_side_thread",
        category: "hot-path",
        label: "POST /channels/:id/messages (Human side thread)",
        iterations,
        run: async (i) => {
          const res = await h.callApi(`/api/community/channels/${h.ids.sideThreadId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: `Bench human thread ${i}` }),
          })
          if (res.status !== 201) throw new Error(`human_send_side_thread failed: ${res.status}`)
        },
      }),
    )

    // 1d. Human send — with mentions
    rows.push(
      await measureScenario(h, {
        id: "human_send_with_mentions",
        category: "hot-path",
        label: "POST /channels/:id/messages (Human server + mentions)",
        iterations,
        run: async (i) => {
          const res = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: `Bench mention @Bob#0002 @BotRW#1001 #${i}` }),
          })
          if (res.status !== 201) throw new Error(`human_send_with_mentions failed: ${res.status}`)
        },
      }),
    )

    // 2a. Bot send — server channel with piggyback ackCursors
    rows.push(
      await measureScenario(h, {
        id: "bot_send_server_with_ack",
        category: "hot-path",
        label: "POST /channels/resolve/messages (Bot server + --ack)",
        iterations,
        beforeEach: async () => {
          const r = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: "Prep for bot ack send" }),
          })
          if (r.status !== 201) throw new Error(`prep failed: ${r.status}`)
        },
        run: async (i) => {
          const latest = h.sqlite
            .prepare("SELECT last_seq AS next_seq FROM community_channel WHERE id = ?")
            .get(h.ids.pubChannelId) as { next_seq: number }
          const res = await h.callApi("/api/community/channels/resolve/messages", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({
              channel: "/Kernel#0001/general",
              content: { text: `Bench bot reply ${i}` },
              ackCursors: [
                {
                  channel: "/Kernel#0001/general",
                  channelId: h.ids.pubChannelId,
                  seq: latest.next_seq,
                },
              ],
            }),
          })
          const body = (await res.json()) as { state?: string }
          if (res.status !== 200 || body.state !== "sent") {
            throw new Error(`bot_send_server_with_ack failed: ${res.status} ${JSON.stringify(body)}`)
          }
        },
      }),
    )

    // 2b. Bot send — side thread
    rows.push(
      await measureScenario(h, {
        id: "bot_send_thread",
        category: "hot-path",
        label: "POST /channels/resolve/messages (Bot side thread)",
        iterations,
        beforeEach: async () => {
          const latest = h.sqlite
            .prepare("SELECT last_seq AS next_seq FROM community_channel WHERE id = ?")
            .get(h.ids.sideThreadId) as { next_seq: number }
          await h.callApi("/api/community/users/me/inbox/ack", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({
              cursors: [
                {
                  channel: "/Kernel#0001/general/#1",
                  channelId: h.ids.sideThreadId,
                  seq: latest.next_seq,
                },
              ],
            }),
          })
        },
        run: async (i) => {
          const res = await h.callApi("/api/community/channels/resolve/messages", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({
              channel: "/Kernel#0001/general/#1",
              content: { text: `Bench bot thread ${i}` },
            }),
          })
          const body = (await res.json()) as { state?: string }
          if (res.status !== 200 || body.state !== "sent") {
            throw new Error(`bot_send_thread failed: ${res.status} ${JSON.stringify(body)}`)
          }
        },
      }),
    )

    // 2c. Bot send — 1:1 DM
    rows.push(
      await measureScenario(h, {
        id: "bot_send_dm",
        category: "hot-path",
        label: "POST /channels/resolve/messages (Bot 1:1 DM)",
        iterations,
        run: async (i) => {
          const res = await h.callApi("/api/community/channels/resolve/messages", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({
              channel: "/.dm/Alice#0001",
              content: { text: `Bench bot DM ${i}` },
            }),
          })
          const body = (await res.json()) as { state?: string }
          if (res.status !== 200 || body.state !== "sent") {
            throw new Error(`bot_send_dm failed: ${res.status} ${JSON.stringify(body)}`)
          }
        },
      }),
    )

    // 3a. Bot inbox pull — empty/idle
    await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 200, ackPulled: true }),
    })
    rows.push(
      await measureScenario(h, {
        id: "inbox_pull_empty",
        category: "hot-path",
        label: "POST /users/me/inbox/pull (Empty/idle)",
        iterations,
        run: async () => {
          const res = await h.callApi("/api/community/users/me/inbox/pull", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({ max: 20, ackPulled: true }),
          })
          if (res.status !== 200) throw new Error(`inbox_pull_empty failed: ${res.status}`)
        },
      }),
    )

    // 3b. Bot inbox pull — unread with ackPulled: true
    rows.push(
      await measureScenario(h, {
        id: "inbox_pull_unread_ack",
        category: "hot-path",
        label: "POST /users/me/inbox/pull (Unread + ackPulled: true)",
        iterations,
        beforeEach: async (i) => {
          const r = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
            method: "POST",
            headers: h.humanHeaders(h.tokens.aliceCookie),
            body: JSON.stringify({ content: `Unread for pull bench ${i}` }),
          })
          if (r.status !== 201) throw new Error(`prep pull failed: ${r.status}`)
        },
        run: async () => {
          const res = await h.callApi("/api/community/users/me/inbox/pull", {
            method: "POST",
            headers: h.botHeaders(h.tokens.botRwBearer),
            body: JSON.stringify({ max: 20, ackPulled: true }),
          })
          const body = (await res.json()) as { messages: unknown[] }
          if (res.status !== 200 || body.messages.length === 0) {
            throw new Error(`inbox_pull_unread_ack failed: ${res.status}`)
          }
        },
      }),
    )

    // 4a. Human attention — standard
    rows.push(
      await measureScenario(h, {
        id: "attention_standard",
        category: "hot-path",
        label: "GET /users/me/attention (Standard)",
        iterations,
        run: async () => {
          const res = await h.callApi("/api/community/users/me/attention", {
            headers: h.humanHeaders(h.tokens.bobCookie),
          })
          if (res.status !== 200) throw new Error(`attention_standard failed: ${res.status}`)
        },
      }),
    )

    // 4b. Human attention — incremental sinceReadRevision
    const rsSnap = await queries.communityReadState.getAccountReadStateSnapshot(h.db, "bob")
    rows.push(
      await measureScenario(h, {
        id: "attention_incremental_read_state",
        category: "hot-path",
        label: "GET /users/me/attention (includeReadState + sinceReadRevision)",
        iterations,
        run: async () => {
          const res = await h.callApi(
            `/api/community/users/me/attention?includeReadState=1&sinceReadRevision=${rsSnap.revision}`,
            { headers: h.humanHeaders(h.tokens.bobCookie) },
          )
          if (res.status !== 200) throw new Error(`attention_incremental failed: ${res.status}`)
        },
      }),
    )
  } finally {
    await h.close()
  }
  return rows
}

async function runLargePublicChannelWriteStress(memberCount: number, iterations: number): Promise<BenchmarkMetricRow> {
  const h = await createKernelHarness()
  try {
    const oldIso = new Date(Date.now() - 7_200_000).toISOString()
    const insertUser = h.sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, 0, NULL, NULL)`,
    )
    const insertMember = h.sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots)
       VALUES (?, ?, ?, 'member', ?, 0)`,
    )
    h.sqlite.exec("BEGIN")
    for (let i = 0; i < memberCount; i += 1) {
      const uid = `mass-u-${i}`
      insertUser.run(uid, `User${i}`, `${uid}@scale.test`, oldIso, oldIso, String(i % 10000).padStart(4, "0"))
      insertMember.run(`mass-sm-${i}`, h.ids.serverId, uid, oldIso)
    }
    h.sqlite.exec("COMMIT")

    return await measureScenario(h, {
      id: `scale_public_channel_write_${memberCount}`,
      category: "scale-stress",
      label: `Scale 1: Public channel send (${memberCount.toLocaleString()} members)`,
      iterations,
      run: async (i) => {
        const res = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({ content: `Scale broadcast ${memberCount} #${i}` }),
        })
        if (res.status !== 201) throw new Error(`scale write ${memberCount} failed: ${res.status}`)
      },
      extra: () => ({ memberCount }),
    })
  } finally {
    await h.close()
  }
}

async function runHeavyThreadHistoryStress(threadCount: number, unreadCount: number, iterations: number): Promise<BenchmarkMetricRow[]> {
  const h = await createKernelHarness()
  try {
    const oldIso = new Date(Date.now() - 86_400_000).toISOString()
    const newIso = new Date().toISOString()
    const insertCh = h.sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission, last_seq, last_visible_seq)
       VALUES (?, ?, 'cat-pub', ?, 'thread', '', 0, ?, 'alice', ?, 0, ?, ?, ?, 'everyone', 'write', ?, ?)`,
    )
    const insertMem = h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, 'notify', 'spoke', ?, ?)`,
    )
    const insertMsg = h.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
       VALUES (?, ?, ?, ?, 'default', ?, ?)`,
    )
    const insertCursor = h.sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES (?, ?, 1, 0, 1, ?, ?, ?, 0)`,
    )

    h.sqlite.exec("BEGIN")
    for (let i = 0; i < threadCount; i += 1) {
      const thId = `hist-th-${i}`
      const parentMsgId = `hist-parent-m-${i}`
      const isUnread = i < unreadCount
      const msg1Id = `hist-m1-${i}`
      const headSeq = isUnread ? 2 : 1
      insertMsg.run(parentMsgId, h.ids.pubChannelId, "alice", `Parent anchor ${i}`, oldIso, 2 + i)
      insertCh.run(
        thId,
        h.ids.serverId,
        `Thread ${i}`,
        h.ids.pubChannelId,
        headSeq,
        parentMsgId,
        isUnread ? newIso : oldIso,
        oldIso,
        headSeq,
        headSeq,
      )
      insertMsg.run(msg1Id, thId, "alice", `Old message ${i}`, oldIso, 1)
      if (isUnread) {
        insertMsg.run(`hist-m2-${i}`, thId, "alice", `Unread message ${i}`, newIso, 2)
      }

      insertMem.run(`hcm-bob-${i}`, thId, "bob", oldIso, isUnread ? 1 : 0)
      insertMem.run(`hcm-bot-${i}`, thId, "bot-rw", oldIso, isUnread ? 1 : 0)
      insertCursor.run("bob", thId, msg1Id, oldIso, isUnread ? 1 : 0)
      insertCursor.run("bot-rw", thId, msg1Id, oldIso, isUnread ? 1 : 0)
    }
    const maxPubSeq = 1 + threadCount
    const lastParentMsgId = threadCount > 0 ? `hist-parent-m-${threadCount - 1}` : h.ids.pubRootMessageId
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = ?, last_visible_seq = ?, message_count = ?, last_message_at = ? WHERE id = ?")
      .run(maxPubSeq, maxPubSeq, maxPubSeq, oldIso, h.ids.pubChannelId)
    h.sqlite
      .prepare("UPDATE account_channel_cursor SET read_message_id = ?, read_seq = ?, read_at = ?, has_unread = 0 WHERE channel_id = ? AND account_id IN ('bob', 'bot-rw')")
      .run(lastParentMsgId, maxPubSeq, oldIso, h.ids.pubChannelId)
    h.sqlite.exec("COMMIT")

    const humanRow = await measureScenario(h, {
      id: `scale_heavy_threads_attention_${threadCount}`,
      category: "scale-stress",
      label: `Scale 2a: GET /attention (${threadCount.toLocaleString()} threads, ${unreadCount} unread)`,
      iterations,
      run: async () => {
        const res = await h.callApi("/api/community/users/me/attention", {
          headers: h.humanHeaders(h.tokens.bobCookie),
        })
        if (res.status !== 200) throw new Error(`heavy thread attention failed: ${res.status}`)
        const body = (await res.json()) as { scopes: Array<{ channelId: string; unreadCount: number }> }
        const unreadThreads = body.scopes.filter(
          (s) => s.channelId.startsWith("hist-th-") && s.unreadCount > 0,
        )
        if (unreadThreads.length !== unreadCount) {
          throw new Error(`expected ${unreadCount} unread threads in attention, got ${unreadThreads.length}`)
        }
      },
      extra: () => ({ threadCount, unreadCount }),
    })

    const botRow = await measureScenario(h, {
      id: `scale_heavy_threads_inbox_pull_${threadCount}`,
      category: "scale-stress",
      label: `Scale 2b: POST /inbox/pull (${threadCount.toLocaleString()} threads, ${unreadCount} unread)`,
      iterations,
      run: async () => {
        const res = await h.callApi("/api/community/users/me/inbox/pull", {
          method: "POST",
          headers: h.botHeaders(h.tokens.botRwBearer),
          body: JSON.stringify({ max: 20 }),
        })
        if (res.status !== 200) throw new Error(`heavy thread pull failed: ${res.status}`)
        const body = (await res.json()) as { messages: Array<{ content?: { text?: string } }> }
        const histUnread = body.messages.filter((m) => m.content?.text?.startsWith("Unread message "))
        if (histUnread.length !== unreadCount) {
          throw new Error(`expected ${unreadCount} unread thread messages in pull, got ${histUnread.length}`)
        }
      },
      extra: () => ({ threadCount, unreadCount }),
    })

    return [humanRow, botRow]
  } finally {
    await h.close()
  }
}

async function runConcurrentSendContentionStress(concurrency: number): Promise<BenchmarkMetricRow> {
  // Simulate a 2ms D1 RTT so concurrent HTTP requests genuinely overlap in-flight
  // across auth/precheck/CAS-claim waves (matching real Cloudflare Workers + D1).
  const h = await createKernelHarness({ simulatedRttMs: 2 })
  try {
    await h.flushWaitUntil()
    h.resetCounters()

    const t0 = performance.now()
    const responses = await Promise.all(
      Array.from({ length: concurrency }, (_, i) =>
        h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({ content: `Concurrent burst msg ${i}` }),
        }),
      ),
    )
    const elapsed = performance.now() - t0
    const syncSqlCount = h.counters.d1Queries
    const syncBatches = h.counters.d1Batches
    const syncD1Waves = h.counters.d1Waves
    const syncRowsWritten = h.counters.rowsWritten
    const syncDoRpcs = h.counters.wsDoRpcs.length

    const seqs: number[] = []
    for (const res of responses) {
      if (res.status !== 201) {
        throw new Error(`concurrent send failed with ${res.status}: ${await res.text()}`)
      }
      const body = (await res.json()) as { message: { seq: number } }
      seqs.push(body.message.seq)
    }
    const uniqueSeqs = new Set(seqs)
    if (uniqueSeqs.size !== concurrency) {
      throw new Error(`expected ${concurrency} distinct seqs, got ${uniqueSeqs.size}`)
    }

    const seqClaims = h.counters.statements.filter((s) =>
      s.sql.includes('"community_channel"') && s.sql.includes('"last_seq"') && s.sql.trimStart().toUpperCase().startsWith("UPDATE"),
    ).length
    const failedClaims = h.counters.statements.filter((s) =>
      s.failed === true && s.sql.includes('"community_channel"') && s.sql.includes('"last_seq"'),
    ).length
    const casRetries = Math.max(failedClaims, seqClaims - concurrency)

    await h.flushWaitUntil()
    const audit = analyzeQueryPlans(h.sqlite, h.counters.statements)

    return {
      id: `scale_concurrent_send_${concurrency}`,
      category: "scale-stress",
      label: `Scale 3: ${concurrency} concurrent sends (same channel)`,
      iterations: 1,
      syncSqlCount,
      syncBatches,
      syncD1Waves,
      bgD1Waves: Math.max(0, h.counters.d1Waves - syncD1Waves),
      syncRowsRead: null,
      bgRowsRead: null,
      syncRowsWritten,
      syncDoRpcs,
      totalSqlCount: h.counters.d1Queries,
      totalBatches: h.counters.d1Batches,
      totalD1Waves: h.counters.d1Waves,
      totalRowsRead: null,
      totalRowsWritten: h.counters.rowsWritten,
      totalDoRpcs: h.counters.wsDoRpcs.length,
      payloadBytes: 0,
      eqpTableScans: audit.businessTableScans.length,
      eqpTempBTrees: audit.tempBTrees.length,
      eqpScanTables: [...new Set(audit.businessTableScans.map((s) => s.table))],
      p50Ms: Number(elapsed.toFixed(2)),
      p95Ms: Number(elapsed.toFixed(2)),
      extra: {
        concurrency,
        seqClaimAttempts: seqClaims,
        casRetries,
      },
    }
  } finally {
    await h.close()
  }
}

function foldRealD1Row(
  id: string,
  label: string,
  metricsSample: RealD1SampleMetrics,
  timingSamples: readonly RealD1SampleMetrics[],
): BenchmarkMetricRow {
  const syncTimes = timingSamples.map((s) => s.syncWallMs).sort((a, b) => a - b)
  const totalTimes = timingSamples.map((s) => s.totalWallMs).sort((a, b) => a - b)
  const topMap = new Map<string, RealD1QueryHotspot>()
  for (const q of metricsSample.queryCosts) {
    const key = `${q.phase}:${q.sql}`
    const prev = topMap.get(key)
    if (prev) {
      prev.count += 1
      prev.rowsRead += q.rowsRead
      prev.rowsWritten += q.rowsWritten
    } else {
      topMap.set(key, { phase: q.phase, count: 1, rowsRead: q.rowsRead, rowsWritten: q.rowsWritten, sql: q.sql })
    }
  }
  const topQueries = [...topMap.values()]
    .sort((a, b) => b.rowsRead - a.rowsRead || b.rowsWritten - a.rowsWritten)
    .slice(0, 3)

  return {
    id,
    category: "real-d1-http",
    label,
    iterations: timingSamples.length,
    syncSqlCount: metricsSample.syncSql,
    syncBatches: metricsSample.syncBatches,
    syncD1Waves: metricsSample.syncWaves,
    bgD1Waves: metricsSample.bgWaves,
    syncRowsRead: metricsSample.syncRowsRead,
    bgRowsRead: metricsSample.bgRowsRead,
    syncRowsWritten: metricsSample.syncRowsWritten,
    syncDoRpcs: metricsSample.syncDoRpcs,
    totalSqlCount: metricsSample.totalSql,
    totalBatches: metricsSample.totalBatches,
    totalD1Waves: metricsSample.totalWaves,
    totalRowsRead: metricsSample.totalRowsRead,
    totalRowsWritten: metricsSample.totalRowsWritten,
    totalDoRpcs: metricsSample.totalDoRpcs,
    payloadBytes: metricsSample.payloadBytes,
    eqpTableScans: 0,
    eqpTempBTrees: 0,
    eqpScanTables: [],
    p50Ms: percentile(syncTimes, 50),
    p95Ms: percentile(syncTimes, 95),
    totalP50Ms: percentile(totalTimes, 50),
    totalP95Ms: percentile(totalTimes, 95),
    topQueries,
  }
}

async function runRealD1HttpBenchmarks(
  preset: KernelBenchPreset,
): Promise<{ meta: RealD1Meta; rows: BenchmarkMetricRow[] }> {
  const isBench = preset === "bench"
  const iterations = isBench ? 5 : 2
  const h = await createRealD1BenchHarness()
  try {
    const fixture = await h.seedDataset(
      isBench
        ? {
            busyMessages: 50_000,
            smallChannelMembers: 30,
            largeChannelMembers: 80,
            extraServers: 6,
            channelsPerExtraServer: 4,
            dms: 8,
            threads: 6,
          }
        : {
            busyMessages: 400,
            smallChannelMembers: 12,
            largeChannelMembers: 30,
            extraServers: 2,
            channelsPerExtraServer: 2,
            dms: 3,
            threads: 2,
          },
    )

    const origin = "http://localhost:3000"
    const humanHdrs = h.humanHeaders(fixture.viewerCookie)
    const singleBotHdrs = h.botHeaders(fixture.singleBotBearer)
    const multiBotHdrs = h.botHeaders(fixture.multiBotBearer)
    const noncePrefix = `rd1-${Date.now()}`

    const scenarios: Array<{
      id: string
      label: string
      beforeEach?: () => Promise<void>
      run: (iter: number, captureMetrics: boolean) => Promise<RealD1SampleMetrics>
    }> = [
      {
        id: "real_d1_post_messages_30m",
        label: `POST /channels/:id/messages (${fixture.smallChannelMembers} members, ${fixture.smallOnlineUserIds.length} online)`,
        run: (idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/channels/${fixture.ch30Id}/messages`, {
                method: "POST",
                headers: humanHdrs,
                body: JSON.stringify({ content: `RealD1 30m #${idx}`, clientNonce: `${noncePrefix}-30-${idx}` }),
              }),
            { onlineUserIds: fixture.smallOnlineUserIds, captureMetrics },
          ),
      },
      {
        id: "real_d1_post_messages_80m",
        label: `POST /channels/:id/messages (${fixture.largeChannelMembers} members, ${fixture.largeOnlineUserIds.length} online)`,
        run: (idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/channels/${fixture.chBusyId}/messages`, {
                method: "POST",
                headers: humanHdrs,
                body: JSON.stringify({ content: `RealD1 80m #${idx}`, clientNonce: `${noncePrefix}-80-${idx}` }),
              }),
            { onlineUserIds: fixture.largeOnlineUserIds, captureMetrics },
          ),
      },
      {
        id: "real_d1_get_messages_50k",
        label: `GET /channels/:id/messages?entry=1 (${fixture.busyMessages.toLocaleString()} msgs)`,
        run: (_idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/channels/${fixture.chBusyId}/messages?entry=1&limit=50`, {
                method: "GET",
                headers: humanHdrs,
              }),
            { captureMetrics },
          ),
      },
      {
        id: "real_d1_inbox_pull_single_50k",
        label: `POST /users/me/inbox/pull (single-ch, ${fixture.busyMessages.toLocaleString()} msgs, tail)`,
        beforeEach: () => h.resetBotTail(fixture, fixture.singleBotId, false),
        run: (_idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/users/me/inbox/pull`, {
                method: "POST",
                headers: singleBotHdrs,
                body: JSON.stringify({ max: 50, ackPulled: true }),
              }),
            { captureMetrics },
          ),
      },
      {
        id: "real_d1_inbox_pull_multi_50k",
        label: `POST /users/me/inbox/pull (multi-ch ${fixture.multiChannelCount}ch, ${fixture.busyMessages.toLocaleString()} msgs, tail)`,
        beforeEach: () => h.resetBotTail(fixture, fixture.multiBotId, true),
        run: (_idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/users/me/inbox/pull`, {
                method: "POST",
                headers: multiBotHdrs,
                body: JSON.stringify({ max: 50, ackPulled: true }),
              }),
            { captureMetrics },
          ),
      },
      {
        id: "real_d1_get_attention",
        label: "GET /users/me/attention?includeReadState=1",
        run: (_idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/users/me/attention?includeReadState=1`, {
                method: "GET",
                headers: humanHdrs,
              }),
            { captureMetrics },
          ),
      },
      {
        id: "real_d1_get_recent_channels",
        label: "GET /servers/channels?view=recent&limit=30",
        run: (_idx, captureMetrics) =>
          h.executeSample(
            () =>
              new Request(`${origin}/api/community/servers/channels?view=recent&limit=30`, {
                method: "GET",
                headers: multiBotHdrs,
              }),
            { captureMetrics },
          ),
      },
    ]

    const rows: BenchmarkMetricRow[] = []
    for (const sc of scenarios) {
      if (sc.beforeEach) await sc.beforeEach()
      const warmup = await sc.run(0, false)
      if (warmup.status < 200 || warmup.status >= 300) {
        throw new Error(`Real D1 warmup failed for ${sc.id}: HTTP ${warmup.status}`)
      }
      // Dedicated inline metrics capture pass (exact pre-mutation meta.rows_read/rows_written, zero timing distortion).
      if (sc.beforeEach) await sc.beforeEach()
      const metricsSample = await sc.run(1, true)
      if (metricsSample.status < 200 || metricsSample.status >= 300) {
        throw new Error(`Real D1 metrics pass failed for ${sc.id}: HTTP ${metricsSample.status}`)
      }
      const timed: RealD1SampleMetrics[] = []
      for (let i = 1; i <= iterations; i += 1) {
        if (sc.beforeEach) await sc.beforeEach()
        const sample = await sc.run(i + 1, false)
        if (sample.status < 200 || sample.status >= 300) {
          throw new Error(`Real D1 scenario ${sc.id} failed: HTTP ${sample.status}`)
        }
        timed.push(sample)
      }
      rows.push(foldRealD1Row(sc.id, sc.label, metricsSample, timed))
    }

    return { meta: h.meta, rows }
  } finally {
    await h.close()
  }
}

export async function runKernelBenchmarks(preset: KernelBenchPreset): Promise<KernelBenchmarkReport> {
  const isBench = preset === "bench"
  const hotIterations = isBench ? 9 : 2
  const scaleIterations = isBench ? 3 : 1
  const memberSweep = isBench ? [10_000, 50_000] : [200]
  const threadCount = isBench ? 10_000 : 200
  const concurrency = isBench ? 20 : 8

  const realD1 = await runRealD1HttpBenchmarks(preset)
  const rows: BenchmarkMetricRow[] = [...realD1.rows]
  rows.push(...(await runHotPathBenchmarks(hotIterations)))
  for (const members of memberSweep) {
    rows.push(await runLargePublicChannelWriteStress(members, scaleIterations))
  }
  rows.push(...(await runHeavyThreadHistoryStress(threadCount, 5, scaleIterations)))
  rows.push(await runConcurrentSendContentionStress(concurrency))

  return {
    preset,
    generatedAt: new Date().toISOString(),
    realD1Meta: realD1.meta,
    rows,
  }
}

export function formatKernelBenchmarkMarkdown(report: KernelBenchmarkReport): string {
  const realRows = report.rows.filter((r) => r.category === "real-d1-http")
  const otherRows = report.rows.filter((r) => r.category !== "real-d1-http")
  const fmtOpt = (v: number | null | undefined) => (typeof v === "number" ? v.toLocaleString("en-US") : "n/a")
  const lines: string[] = [
    `# Messaging Kernel V2 — Quantitative Benchmark Scoreboard (${report.preset})`,
    "",
    `Generated: ${report.generatedAt}`,
    `Real D1 Runtime: \`${report.realD1Meta.runtime}\` | Migrations: \`${report.realD1Meta.migrationCount}\` (latest \`${report.realD1Meta.latestMigration}\`) | Live Triggers: \`${report.realD1Meta.triggerCount}\` | ANALYZE/STAT4: \`${report.realD1Meta.hasStatTables ? "PRESENT (INVALID)" : "NONE (verified)"}\``,
    "",
    "## Real Miniflare D1 Full-HTTP Route Scoreboard (Exact `meta.rows_read`, Sync vs `waitUntil`)",
    "",
    "| Route | Sync Waves | Bg Waves | Total Waves | Sync SQL | Total SQL | Sync RowsR | Bg RowsR | Total RowsR | Total RowsW | Payload (B) | DO RPCs | Sync P50/P95 (ms) | Total P50/P95 (ms) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ]
  for (const r of realRows) {
    lines.push(
      `| ${r.label} | ${r.syncD1Waves} | ${r.bgD1Waves} | ${r.totalD1Waves} | ${r.syncSqlCount} | ${r.totalSqlCount} | ${fmtOpt(r.syncRowsRead)} | ${fmtOpt(r.bgRowsRead)} | ${fmtOpt(r.totalRowsRead)} | ${r.totalRowsWritten} | ${r.payloadBytes.toLocaleString("en-US")} | ${r.totalDoRpcs} | ${r.p50Ms} / ${r.p95Ms} | ${r.totalP50Ms ?? r.p50Ms} / ${r.totalP95Ms ?? r.p95Ms} |`,
    )
  }
  lines.push("", "### Top SQL Hotspots by `rows_read` (Real Miniflare D1)", "")
  for (const r of realRows) {
    lines.push(`- **${r.label}**`)
    for (const q of r.topQueries ?? []) {
      lines.push(`  - \`[${q.phase}]\` \`rows_read=${q.rowsRead.toLocaleString("en-US")}\` \`rows_written=${q.rowsWritten}\` (x${q.count}): \`${q.sql}\``)
    }
  }
  lines.push(
    "",
    "## Legacy In-Process SQLite Micro/Scale Matrix (`node:sqlite` — EQP & High-N Stress)",
    "",
    "| Scenario | Sync SQL | Sync Batches | Sync Waves | Sync RowsW | Total SQL | Total Waves | Total DO RPCs | EQP SCAN | EQP Temp B-Tree | P50 (ms) | P95 (ms) | Notes |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
  )
  for (const r of otherRows) {
    const notesParts: string[] = []
    if (r.eqpScanTables.length > 0) notesParts.push(`SCAN: ${r.eqpScanTables.join(",")}`)
    if (r.extra) {
      for (const [k, v] of Object.entries(r.extra)) {
        notesParts.push(`${k}=${v}`)
      }
    }
    lines.push(
      `| ${r.label} | ${r.syncSqlCount} | ${r.syncBatches} | ${r.syncD1Waves} | ${r.syncRowsWritten} | ${r.totalSqlCount} | ${r.totalD1Waves} | ${r.totalDoRpcs} | ${r.eqpTableScans} | ${r.eqpTempBTrees} | ${r.p50Ms} | ${r.p95Ms} | ${notesParts.join("; ") || "—"} |`,
    )
  }
  return lines.join("\n") + "\n"
}
