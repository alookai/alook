import type Sqlite from "better-sqlite3"
import { measureSqlCost } from "../lib.mjs"
import { createMigratedDb } from "../../../src/shared/test/helpers/migrated-db"
import { getAccountAttentionProjection } from "../../../src/shared/src/db/queries/community/attention"
import { discoverVisibleTopLevelChannelsForUser } from "../../../src/shared/src/community/kernel"
import {
  listEligibleUnreadChannels,
  listEligibleUnreadDms,
  listEligibleUnreadGroupDms,
} from "../../../src/shared/src/db/queries/community/inbox"
import {
  buildHomeUnreadQuery,
  buildParticipatingUnreadCandidateThreadsQuery,
  mapHomeUnreadRows,
  partitionHomeChannelsByLevel,
  runUnreadBuckets,
} from "../../../src/shared/src/db/queries/community/inbox-unread-helpers"
import { loadUserNotificationSettingLookup } from "../../../src/shared/src/db/queries/community/notification-eligibility"

export const PASSIVE_SCALING_SMALL_N = 20
export const PASSIVE_SCALING_LARGE_N = 200

interface CapturedQuery {
  readonly sql: string
  readonly params: unknown[]
}

export interface SqlCostSummary {
  readonly sqlCount: number
  readonly messageRowsRead: number
  readonly mentionRowsRead: number
  readonly vmSteps: number
  readonly fullscanSteps: number
  readonly perQueryMessageRowsRead: number[]
  readonly perQueryMentionRowsRead: number[]
  readonly perQueryVmSteps: number[]
  readonly planParityErrors: string[]
  readonly tableScanErrors: string[]
}

export interface AttentionPassiveScalingSample {
  readonly n: number
  readonly mutedProjection: SqlCostSummary
  readonly mentionsProjection: SqlCostSummary
  readonly mentionsPassiveProbes: SqlCostSummary
  readonly mentionsPassiveDelta: {
    readonly sqlCount: number
    readonly messageRowsRead: number
    readonly mentionRowsRead: number
    readonly vmSteps: number
    readonly fullscanSteps: number
    readonly planParityErrors: string[]
    readonly tableScanErrors: string[]
  }
}

interface AttentionPassiveScalingResult {
  readonly small: AttentionPassiveScalingSample
  readonly large: AttentionPassiveScalingSample
  readonly failures: string[]
  readonly indexSummary: string
  readonly totalMs: number
}

const MUTED_SCOPE_IDS = ["ch_muted_rs", "ch_muted_no_rs", "dm_muted", "grp_muted", "grp_th_muted"] as const
const MAX_MUTED_PROJECTION_MESSAGE_ROWS = MUTED_SCOPE_IDS.length + 1
const MENTIONS_SCOPE_IDS = ["ch_mentions", "dm_mentions", "grp_mentions", "grp_th_mentions"] as const

export function measureCapturedSqlCost(
  sqlite: Sqlite.Database,
  queries: readonly CapturedQuery[],
): SqlCostSummary {
  const cost = measureSqlCost(sqlite, queries, {
    tables: ["community_message", "community_mention"],
    planParityTables: ["community_message"],
  })
  return {
    sqlCount: cost.sqlCount,
    messageRowsRead: cost.rowsReadByTable.community_message ?? 0,
    mentionRowsRead: cost.rowsReadByTable.community_mention ?? 0,
    vmSteps: cost.vmSteps,
    fullscanSteps: cost.fullscanSteps,
    perQueryMessageRowsRead: cost.perQueryRowsReadByTable.community_message ?? [],
    perQueryMentionRowsRead: cost.perQueryRowsReadByTable.community_mention ?? [],
    perQueryVmSteps: cost.perQueryVmSteps,
    planParityErrors: cost.planParityErrors,
    tableScanErrors: cost.tableScanErrors,
  }
}

export function createPassiveUnreadScalingFixture(n: number, level: "nothing" | "mentions") {
  const captured: CapturedQuery[] = []
  let capturing = false
  const { sqlite, db } = createMigratedDb({
    logQuery(sql, params) {
      if (capturing) captured.push({ sql, params })
    },
  })
  const startIso = "2026-12-01T00:00:00.000Z"
  const lastIso = "2026-12-07T00:00:00.000Z"
  sqlite.transaction(() => {
    const insUser = sqlite.prepare(
      "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
    )
    insUser.run("viewer", "viewer@scaling.local", "Viewer", "0001", startIso, startIso)
    insUser.run("author", "author@scaling.local", "Author", "0002", startIso, startIso)
    sqlite
      .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('srv_1', 'Scaling Srv', '0001', 'viewer', ?)")
      .run(startIso)
    sqlite
      .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_v', 'srv_1', 'viewer', 'owner', ?)")
      .run(startIso)
    sqlite
      .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_a', 'srv_1', 'author', 'member', ?)")
      .run(startIso)

    const insCh = sqlite.prepare(
      "INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, parent_message_id, archived, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    )
    const insMem = sqlite.prepare(
      "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, ?, 'added', ?)",
    )
    const insNotif = sqlite.prepare(
      "INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES (?, 'viewer', NULL, ?, ?)",
    )
    const insMsg = sqlite.prepare(
      "INSERT INTO community_message (id, author_id, content, channel_id, seq, created_at) VALUES (?, 'author', ?, ?, ?, ?)",
    )
    const updSeq = sqlite.prepare("UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?")
    const insCursor = sqlite.prepare(
      "INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES ('viewer', ?, ?, 0, ?, ?, ?, ?, 0)",
    )
    const insMention = sqlite.prepare(
      "INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at) VALUES (?, ?, ?, 'mention', 0, ?)",
    )

    const seedUnreadBacklog = (channelId: string, withReadState: boolean, participating = false) => {
      insMsg.run(`${channelId}_m0`, "baseline message", channelId, 1, "2026-12-01T01:00:00.000Z")
      if (withReadState || participating) {
        insCursor.run(
          channelId,
          participating ? 1 : 0,
          withReadState ? 1 : 0,
          withReadState ? `${channelId}_m0` : null,
          withReadState ? "2026-12-01T01:00:00.000Z" : null,
          participating ? 1 : 0,
        )
      }
      for (let i = 1; i <= n; i++) {
        const hh = String(Math.floor(i / 3600)).padStart(2, "0")
        const mm = String(Math.floor((i % 3600) / 60)).padStart(2, "0")
        const ss = String(i % 60).padStart(2, "0")
        insMsg.run(`${channelId}_m${i}`, `unread ${i}`, channelId, i + 1, `2026-12-02T${hh}:${mm}:${ss}.000Z`)
      }
      updSeq.run(n + 1, n + 1, channelId)
    }

    if (level === "nothing") {
      insCh.run("ch_muted_rs", "srv_1", "muted-rs", "text", 0, null, null, startIso, lastIso)
      insNotif.run("ns_ch_muted_rs", "ch_muted_rs", "nothing")
      seedUnreadBacklog("ch_muted_rs", true, false)
      insMention.run("mnt_unrelated_muted", "ch_muted_rs_m0", "author", startIso)

      insCh.run("ch_muted_no_rs", "srv_1", "muted-no-rs", "text", 1, null, null, startIso, lastIso)
      insNotif.run("ns_ch_muted_no_rs", "ch_muted_no_rs", "nothing")
      seedUnreadBacklog("ch_muted_no_rs", false, false)

      insCh.run("dm_muted", null, null, "dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_dm_v", "dm_muted", "viewer", "access", startIso)
      insMem.run("cm_dm_a", "dm_muted", "author", "access", startIso)
      insNotif.run("ns_dm_muted", "dm_muted", "nothing")
      seedUnreadBacklog("dm_muted", true, true)

      insCh.run("grp_muted", null, "Muted Group", "group_dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_grp_v", "grp_muted", "viewer", "access", startIso)
      insMem.run("cm_grp_a", "grp_muted", "author", "access", startIso)
      insNotif.run("ns_grp_muted", "grp_muted", "nothing")
      seedUnreadBacklog("grp_muted", true, true)

      insCh.run("grp_th_muted", null, "Muted Thread", "thread", 0, "grp_muted", "grp_muted_m0", startIso, lastIso)
      insNotif.run("ns_grp_th_muted", "grp_th_muted", "nothing")
      seedUnreadBacklog("grp_th_muted", true, true)
      insMem.run("cm_grp_th_v", "grp_th_muted", "viewer", "notify", startIso)
    } else {
      insCh.run("ch_mentions", "srv_1", "mentions-only", "text", 0, null, null, startIso, lastIso)
      insNotif.run("ns_ch_mentions", "ch_mentions", "mentions")
      seedUnreadBacklog("ch_mentions", true, false)
      insMention.run("mnt_unrelated_mentions", "ch_mentions_m0", "author", startIso)

      insCh.run("dm_mentions", null, null, "dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_dm_v", "dm_mentions", "viewer", "access", startIso)
      insMem.run("cm_dm_a", "dm_mentions", "author", "access", startIso)
      insNotif.run("ns_dm_mentions", "dm_mentions", "mentions")
      seedUnreadBacklog("dm_mentions", true, true)

      insCh.run("grp_mentions", null, "Mentions Group", "group_dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_grp_v", "grp_mentions", "viewer", "access", startIso)
      insMem.run("cm_grp_a", "grp_mentions", "author", "access", startIso)
      insNotif.run("ns_grp_mentions", "grp_mentions", "mentions")
      seedUnreadBacklog("grp_mentions", true, true)

      insCh.run("grp_th_mentions", null, "Mentions Thread", "thread", 0, "grp_mentions", "grp_mentions_m0", startIso, lastIso)
      insNotif.run("ns_grp_th_mentions", "grp_th_mentions", "mentions")
      seedUnreadBacklog("grp_th_mentions", true, true)
      insMem.run("cm_grp_th_v", "grp_th_mentions", "viewer", "notify", startIso)
    }
  })()

  const captureQueries = async <T>(fn: () => Promise<T>): Promise<{ result: T; queries: CapturedQuery[] }> => {
    captured.length = 0
    capturing = true
    try {
      const result = await fn()
      return { result, queries: [...captured] }
    } finally {
      capturing = false
    }
  }

  return { sqlite, db, captureQueries }
}

function assertPassiveScopes(
  label: string,
  scopes: ReadonlyArray<{
    channelId: string
    ordinaryUnread: boolean
    passiveUnread?: boolean
    unreadCount?: number
    attentionCount: number
    lastUnreadSeq: number
  }>,
  expectedIds: readonly string[],
  expectedLastUnreadSeq: number,
  failures: string[],
): void {
  const byId = new Map(scopes.map((scope) => [scope.channelId, scope]))
  for (const id of expectedIds) {
    const scope = byId.get(id)
    if (!scope) {
      failures.push(`${label}: missing passive scope ${id}`)
      continue
    }
    if (scope.ordinaryUnread !== false || scope.passiveUnread !== true) {
      failures.push(`${label}: scope ${id} expected ordinaryUnread=false & passiveUnread=true, got ordinary=${scope.ordinaryUnread} passive=${scope.passiveUnread}`)
    }
    if (scope.unreadCount !== undefined || scope.attentionCount !== 0) {
      failures.push(`${label}: scope ${id} expected unreadCount=undefined & attentionCount=0, got unreadCount=${scope.unreadCount} attentionCount=${scope.attentionCount}`)
    }
    if (scope.lastUnreadSeq !== expectedLastUnreadSeq) {
      failures.push(`${label}: scope ${id} expected lastUnreadSeq=${expectedLastUnreadSeq}, got ${scope.lastUnreadSeq}`)
    }
  }
}

export function evaluateAttentionPassiveScaling(
  small: AttentionPassiveScalingSample,
  large: AttentionPassiveScalingSample,
): string[] {
  const failures: string[] = []
  const expectedMentionsScopes = MENTIONS_SCOPE_IDS.length

  for (const [label, summary] of [
    [`muted(N=${small.n})`, small.mutedProjection],
    [`muted(N=${large.n})`, large.mutedProjection],
    [`mentions(N=${small.n})`, small.mentionsProjection],
    [`mentions(N=${large.n})`, large.mentionsProjection],
    [`mentions_passive_probes(N=${small.n})`, small.mentionsPassiveProbes],
    [`mentions_passive_probes(N=${large.n})`, large.mentionsPassiveProbes],
    [`mentions_passive_delta(N=${small.n})`, small.mentionsPassiveDelta],
    [`mentions_passive_delta(N=${large.n})`, large.mentionsPassiveDelta],
  ] as const) {
    for (const err of summary.planParityErrors) {
      failures.push(`${label}: ${err}`)
    }
    for (const err of summary.tableScanErrors) {
      failures.push(`${label}: ${err}`)
    }
  }

  if (small.mutedProjection.sqlCount > 24 || large.mutedProjection.sqlCount > 24) {
    failures.push(`muted attention projection SQL count exceeded 24: N=${small.n} -> ${small.mutedProjection.sqlCount}, N=${large.n} -> ${large.mutedProjection.sqlCount}`)
  }
  if (large.mutedProjection.sqlCount !== small.mutedProjection.sqlCount) {
    failures.push(`muted attention projection SQL count grew with backlog: N=${small.n} -> ${small.mutedProjection.sqlCount}, N=${large.n} -> ${large.mutedProjection.sqlCount}`)
  }
  if (small.mutedProjection.messageRowsRead > MAX_MUTED_PROJECTION_MESSAGE_ROWS || large.mutedProjection.messageRowsRead > MAX_MUTED_PROJECTION_MESSAGE_ROWS) {
    failures.push(`muted attention projection read > ${MAX_MUTED_PROJECTION_MESSAGE_ROWS} community_message rows (O(1) = 1/channel + 1 thread opener): N=${small.n} -> ${small.mutedProjection.messageRowsRead}, N=${large.n} -> ${large.mutedProjection.messageRowsRead}`)
  }
  if (large.mutedProjection.messageRowsRead !== small.mutedProjection.messageRowsRead) {
    failures.push(`muted attention projection community_message row reads grew with backlog: N=${small.n} -> ${small.mutedProjection.messageRowsRead}, N=${large.n} -> ${large.mutedProjection.messageRowsRead}`)
  }
  if (small.mutedProjection.mentionRowsRead > 0 || large.mutedProjection.mentionRowsRead > 0) {
    failures.push(`muted attention projection read community_mention rows unexpectedly: N=${small.n} -> ${small.mutedProjection.mentionRowsRead}, N=${large.n} -> ${large.mutedProjection.mentionRowsRead}`)
  }
  const vmDelta = large.mutedProjection.vmSteps - small.mutedProjection.vmSteps
  const vmBudget = Math.max(Math.ceil(small.mutedProjection.vmSteps * 1.15), small.mutedProjection.vmSteps + 200)
  if (large.mutedProjection.vmSteps > vmBudget) {
    failures.push(`muted attention projection SQLite VM steps scaled super-constantly: N=${small.n} -> ${small.mutedProjection.vmSteps}, N=${large.n} -> ${large.mutedProjection.vmSteps} (delta=${vmDelta}, budget<=${vmBudget})`)
  }
  if (large.mutedProjection.fullscanSteps > small.mutedProjection.fullscanSteps) {
    failures.push(`muted attention projection SQLite fullscan steps grew with backlog: N=${small.n} -> ${small.mutedProjection.fullscanSteps}, N=${large.n} -> ${large.mutedProjection.fullscanSteps}`)
  }

  if (small.mentionsProjection.sqlCount > 28 || large.mentionsProjection.sqlCount > 28) {
    failures.push(`mentions attention projection SQL count exceeded 28: N=${small.n} -> ${small.mentionsProjection.sqlCount}, N=${large.n} -> ${large.mentionsProjection.sqlCount}`)
  }
  if (large.mentionsProjection.sqlCount !== small.mentionsProjection.sqlCount) {
    failures.push(`mentions attention projection SQL count grew with backlog: N=${small.n} -> ${small.mentionsProjection.sqlCount}, N=${large.n} -> ${large.mentionsProjection.sqlCount}`)
  }
  if (small.mentionsPassiveProbes.sqlCount !== expectedMentionsScopes || large.mentionsPassiveProbes.sqlCount !== expectedMentionsScopes) {
    failures.push(`mentions attention projection expected ${expectedMentionsScopes} dedicated O(1) passive_msg probe queries (one per surface), got N=${small.n} -> ${small.mentionsPassiveProbes.sqlCount}, N=${large.n} -> ${large.mentionsPassiveProbes.sqlCount}`)
  }
  if (small.mentionsPassiveProbes.messageRowsRead > expectedMentionsScopes || large.mentionsPassiveProbes.messageRowsRead > expectedMentionsScopes) {
    failures.push(`mentions passive probes read > ${expectedMentionsScopes} community_message rows: N=${small.n} -> ${small.mentionsPassiveProbes.messageRowsRead}, N=${large.n} -> ${large.mentionsPassiveProbes.messageRowsRead}`)
  }
  if (large.mentionsPassiveProbes.messageRowsRead !== small.mentionsPassiveProbes.messageRowsRead) {
    failures.push(`mentions passive probes community_message row reads grew with backlog: N=${small.n} -> ${small.mentionsPassiveProbes.messageRowsRead}, N=${large.n} -> ${large.mentionsPassiveProbes.messageRowsRead}`)
  }
  if (small.mentionsPassiveProbes.mentionRowsRead > 0 || large.mentionsPassiveProbes.mentionRowsRead > 0) {
    failures.push(`mentions passive probes read community_mention rows unexpectedly: N=${small.n} -> ${small.mentionsPassiveProbes.mentionRowsRead}, N=${large.n} -> ${large.mentionsPassiveProbes.mentionRowsRead}`)
  }
  const probeVmBudget = Math.max(Math.ceil(small.mentionsPassiveProbes.vmSteps * 1.2), small.mentionsPassiveProbes.vmSteps + 100)
  if (large.mentionsPassiveProbes.vmSteps > probeVmBudget) {
    failures.push(`mentions passive probes SQLite VM steps scaled super-constantly: N=${small.n} -> ${small.mentionsPassiveProbes.vmSteps}, N=${large.n} -> ${large.mentionsPassiveProbes.vmSteps} (budget<=${probeVmBudget})`)
  }
  if (large.mentionsPassiveProbes.fullscanSteps > small.mentionsPassiveProbes.fullscanSteps) {
    failures.push(`mentions passive probes SQLite fullscan steps grew with backlog: N=${small.n} -> ${small.mentionsPassiveProbes.fullscanSteps}, N=${large.n} -> ${large.mentionsPassiveProbes.fullscanSteps}`)
  }

  if (small.mentionsPassiveDelta.sqlCount !== expectedMentionsScopes || large.mentionsPassiveDelta.sqlCount !== expectedMentionsScopes) {
    failures.push(`mentions includePassive delta expected ${expectedMentionsScopes} passive probe SQLs (one per surface), got N=${small.n} -> +${small.mentionsPassiveDelta.sqlCount}, N=${large.n} -> +${large.mentionsPassiveDelta.sqlCount}`)
  }
  if (small.mentionsPassiveDelta.messageRowsRead > expectedMentionsScopes || large.mentionsPassiveDelta.messageRowsRead > expectedMentionsScopes) {
    failures.push(`mentions includePassive delta read > ${expectedMentionsScopes} extra community_message rows: N=${small.n} -> +${small.mentionsPassiveDelta.messageRowsRead}, N=${large.n} -> +${large.mentionsPassiveDelta.messageRowsRead}`)
  }
  if (large.mentionsPassiveDelta.messageRowsRead > small.mentionsPassiveDelta.messageRowsRead + 2) {
    failures.push(`mentions includePassive delta community_message row reads grew with backlog: N=${small.n} -> +${small.mentionsPassiveDelta.messageRowsRead}, N=${large.n} -> +${large.mentionsPassiveDelta.messageRowsRead}`)
  }
  if (small.mentionsPassiveDelta.mentionRowsRead > 0 || large.mentionsPassiveDelta.mentionRowsRead > 0) {
    failures.push(`mentions includePassive delta read extra community_mention rows: N=${small.n} -> +${small.mentionsPassiveDelta.mentionRowsRead}, N=${large.n} -> +${large.mentionsPassiveDelta.mentionRowsRead}`)
  }
  const deltaVmBudget = Math.max(Math.ceil(small.mentionsPassiveDelta.vmSteps * 1.25), small.mentionsPassiveDelta.vmSteps + 150)
  if (large.mentionsPassiveDelta.vmSteps > deltaVmBudget) {
    failures.push(`mentions includePassive delta SQLite VM steps scaled super-constantly: N=${small.n} -> +${small.mentionsPassiveDelta.vmSteps}, N=${large.n} -> +${large.mentionsPassiveDelta.vmSteps} (budget<=${deltaVmBudget})`)
  }
  if (large.mentionsPassiveDelta.fullscanSteps > small.mentionsPassiveDelta.fullscanSteps) {
    failures.push(`mentions includePassive delta SQLite fullscan steps grew with backlog: N=${small.n} -> +${small.mentionsPassiveDelta.fullscanSteps}, N=${large.n} -> +${large.mentionsPassiveDelta.fullscanSteps}`)
  }

  return failures
}

async function sampleAtBacklog(n: number, failures: string[]): Promise<AttentionPassiveScalingSample> {
  let mutedProjection: SqlCostSummary
  {
    const fixture = createPassiveUnreadScalingFixture(n, "nothing")
    try {
      const { result, queries } = await fixture.captureQueries(() => getAccountAttentionProjection(fixture.db, "viewer", 50))
      assertPassiveScopes(`muted(N=${n})`, result.scopes, MUTED_SCOPE_IDS, n + 1, failures)
      mutedProjection = measureCapturedSqlCost(fixture.sqlite, queries)
    } finally {
      fixture.sqlite.close()
    }
  }

  let mentionsProjection: SqlCostSummary
  let mentionsPassiveProbes: SqlCostSummary
  let mentionsPassiveDelta: AttentionPassiveScalingSample["mentionsPassiveDelta"]
  {
    const fixture = createPassiveUnreadScalingFixture(n, "mentions")
    try {
      const { result, queries } = await fixture.captureQueries(() => getAccountAttentionProjection(fixture.db, "viewer", 50))
      assertPassiveScopes(`mentions(N=${n})`, result.scopes, MENTIONS_SCOPE_IDS, n + 1, failures)
      mentionsProjection = measureCapturedSqlCost(fixture.sqlite, queries)

      const passiveOnlyQueries = queries.filter((entry) => /\bpassive_msg\b/i.test(entry.sql))
      mentionsPassiveProbes = measureCapturedSqlCost(fixture.sqlite, passiveOnlyQueries)

      const visibleTopLevelChannels = await discoverVisibleTopLevelChannelsForUser(fixture.db, "viewer")
      const settings = await loadUserNotificationSettingLookup(fixture.db, "viewer", { includeServerDefaults: true })
      const runUnreadSurfaces = async (includePassive: boolean) => {
        const res = await fixture.captureQueries(async () => {
          const groupThreads = await buildParticipatingUnreadCandidateThreadsQuery(
            fixture.db,
            "viewer",
            ["grp_mentions"],
            { unarchivedOnly: true },
          )
          await Promise.all([
            listEligibleUnreadChannels(fixture.db, "viewer", [], { settings, visibleTopLevelChannels, includePassive }),
            listEligibleUnreadDms(fixture.db, "viewer", { settings, dmChannelIds: ["dm_mentions"], includePassive }),
            listEligibleUnreadGroupDms(fixture.db, "viewer", { settings, groupDmChannelIds: ["grp_mentions"], includePassive }),
            groupThreads.length > 0
              ? runUnreadBuckets(
                  fixture.db,
                  partitionHomeChannelsByLevel(
                    groupThreads.map((t) => t.id),
                    settings,
                    includePassive,
                    new Map(groupThreads.map((t) => [t.id, t.parentChannelId])),
                  ),
                  (ids, mode) => buildHomeUnreadQuery(fixture.db, "viewer", ids, mode),
                  mapHomeUnreadRows,
                )
              : Promise.resolve([]),
          ])
        })
        return measureCapturedSqlCost(fixture.sqlite, res.queries)
      }

      const passiveOn = await runUnreadSurfaces(true)
      const passiveOff = await runUnreadSurfaces(false)
      mentionsPassiveDelta = {
        sqlCount: passiveOn.sqlCount - passiveOff.sqlCount,
        messageRowsRead: passiveOn.messageRowsRead - passiveOff.messageRowsRead,
        mentionRowsRead: passiveOn.mentionRowsRead - passiveOff.mentionRowsRead,
        vmSteps: passiveOn.vmSteps - passiveOff.vmSteps,
        fullscanSteps: passiveOn.fullscanSteps - passiveOff.fullscanSteps,
        planParityErrors: [
          ...passiveOn.planParityErrors.map((err) => `includePassive=true ${err}`),
          ...passiveOff.planParityErrors.map((err) => `includePassive=false ${err}`),
        ],
        tableScanErrors: [
          ...passiveOn.tableScanErrors.map((err) => `includePassive=true ${err}`),
          ...passiveOff.tableScanErrors.map((err) => `includePassive=false ${err}`),
        ],
      }
    } finally {
      fixture.sqlite.close()
    }
  }

  return {
    n,
    mutedProjection,
    mentionsProjection,
    mentionsPassiveProbes,
    mentionsPassiveDelta,
  }
}

export async function runAttentionPassiveScalingBudget(): Promise<AttentionPassiveScalingResult> {
  const t0 = performance.now()
  const failures: string[] = []
  const small = await sampleAtBacklog(PASSIVE_SCALING_SMALL_N, failures)
  const large = await sampleAtBacklog(PASSIVE_SCALING_LARGE_N, failures)
  failures.push(...evaluateAttentionPassiveScaling(small, large))
  const totalMs = performance.now() - t0
  const indexSummary =
    `O(1) passive N=${small.n}->${large.n} (msg rows muted ${small.mutedProjection.messageRowsRead}->${large.mutedProjection.messageRowsRead}, mentionsDelta +${small.mentionsPassiveDelta.messageRowsRead}->+${large.mentionsPassiveDelta.messageRowsRead}, vm muted ${small.mutedProjection.vmSteps}->${large.mutedProjection.vmSteps} mentionsDelta +${small.mentionsPassiveDelta.vmSteps}->+${large.mentionsPassiveDelta.vmSteps})`
  return { small, large, failures, indexSummary, totalMs }
}
