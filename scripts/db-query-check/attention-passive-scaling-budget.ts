import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type Sqlite from "better-sqlite3"
import { createMigratedDb } from "../../src/shared/test/helpers/migrated-db"
import { getAccountAttentionProjection } from "../../src/shared/src/db/queries/community/attention"
import { listVisibleTopLevelChannelsForUser } from "../../src/shared/src/db/queries/community/channel"
import {
  listEligibleUnreadChannels,
  listEligibleUnreadDms,
  listEligibleUnreadGroupDms,
  listEligibleUnreadGroupDmThreads,
} from "../../src/shared/src/db/queries/community/inbox"
import { loadUserNotificationSettingLookup } from "../../src/shared/src/db/queries/community/notification-eligibility"

export const PASSIVE_SCALING_SMALL_N = 20
export const PASSIVE_SCALING_LARGE_N = 200

export interface CapturedQuery {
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

export interface AttentionPassiveScalingResult {
  readonly small: AttentionPassiveScalingSample
  readonly large: AttentionPassiveScalingSample
  readonly failures: string[]
  readonly indexSummary: string
  readonly totalMs: number
}

const MUTED_SCOPE_IDS = ["ch_muted_rs", "ch_muted_no_rs", "dm_muted", "grp_muted", "grp_th_muted"] as const
// 1 passive LIMIT 1 row per muted scope + 1 thread opener lookup for grp_th_muted.
const MAX_MUTED_PROJECTION_MESSAGE_ROWS = MUTED_SCOPE_IDS.length + 1
const MENTIONS_SCOPE_IDS = ["ch_mentions", "dm_mentions", "grp_mentions", "grp_th_mentions"] as const
const SQLITE_CLI_TIMEOUT_MS = 30_000

const SQL_ALIAS_STOP_WORDS = new Set([
  "as", "where", "on", "inner", "left", "right", "full", "outer", "cross", "natural",
  "join", "group", "order", "limit", "offset", "having", "union", "except", "intersect",
  "set", "using", "and", "or", "values", "select", "from", "when", "then", "else", "end",
])

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function extractTableAliases(sql: string, tableName: string): string[] {
  const aliases = new Set<string>()
  const escaped = escapeRegExp(tableName)
  const pattern = new RegExp(
    `\\b(?:from|join)\\s+(?:(?:"main"|main)\\.)?(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})(?:\\s+as)?\\s+(?:"([^"]+)"|\`([^\`]+)\`|\\[([^\\]]+)\\]|([a-zA-Z_][a-zA-Z0-9_]*))`,
    "gi",
  )
  for (const match of sql.matchAll(pattern)) {
    const candidate = match[1] ?? match[2] ?? match[3] ?? match[4]
    if (!candidate) continue
    if (SQL_ALIAS_STOP_WORDS.has(candidate.toLowerCase())) continue
    aliases.add(candidate)
  }
  return [...aliases]
}

function normalizePlanDetail(detail: string, tableName: string, aliases: readonly string[]): string {
  const names = [tableName, ...aliases].map(escapeRegExp)
  const nameAlternation = names.join("|")
  return detail.replace(
    new RegExp(`\\b(SEARCH|SCAN)\\s+(?:main\\.)?(?:${nameAlternation})\\b`, "g"),
    `$1 ${tableName}`,
  )
}

function explainPlan(sqlite: Sqlite.Database, query: CapturedQuery): string[] {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>
  return rows.map((row) => row.detail)
}

export function replacePositionalPlaceholders(sql: string): { sql: string; count: number } {
  let out = ""
  let count = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]!
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch
      out += ch
      i++
      while (i < sql.length) {
        const next = sql[i]!
        out += next
        i++
        if (next === quote) {
          if (sql[i] === quote) {
            out += sql[i]!
            i++
          } else {
            break
          }
        }
      }
      continue
    }
    if (ch === "[") {
      out += ch
      i++
      while (i < sql.length) {
        const next = sql[i]!
        out += next
        i++
        if (next === "]") break
      }
      continue
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") {
        out += sql[i]!
        i++
      }
      continue
    }
    if (ch === "/" && sql[i + 1] === "*") {
      out += "/*"
      i += 2
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        out += sql[i]!
        i++
      }
      if (i < sql.length) {
        out += "*/"
        i += 2
      }
      continue
    }
    if (ch === "?") {
      const next = sql[i + 1]
      if (next !== undefined && next >= "0" && next <= "9") {
        let digits = ""
        let j = i + 1
        while (j < sql.length && sql[j]! >= "0" && sql[j]! <= "9") {
          digits += sql[j]!
          j++
        }
        throw new Error(`Numbered SQLite placeholder ?${digits} is not supported by positional parameter binding`)
      }
      out += `:p${count}`
      count++
      i++
      continue
    }
    out += ch
    i++
  }
  return { sql: out, count }
}

function sqliteParamExpr(value: unknown): string {
  if (value === null || value === undefined) return "NULL"
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL"
  if (typeof value === "boolean") return value ? "1" : "0"
  if (typeof value === "bigint") return value.toString()
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `X'${Buffer.from(value).toString("hex")}'`
  }
  const hex = Buffer.from(String(value), "utf8").toString("hex")
  return `CAST(X'${hex}' AS TEXT)`
}

function measureVmStepsViaSqliteCli(
  sqliteBuffer: Buffer,
  queries: readonly CapturedQuery[],
): { vmSteps: number[]; fullscanSteps: number[] } {
  if (queries.length === 0) return { vmSteps: [], fullscanSteps: [] }
  const dir = mkdtempSync(join(tmpdir(), "alook-hot-path-vm-"))
  const dbPath = join(dir, "snapshot.sqlite")
  try {
    writeFileSync(dbPath, sqliteBuffer)
    // `.mode json` escapes embedded newlines in TEXT cells on a single `[...]` line so
    // no row payload can ever start a line with `Virtual Machine Steps:` or `Fullscan Steps:`.
    const lines: string[] = [".bail on", ".mode json", ".parameter init"]
    for (const query of queries) {
      const rewritten = replacePositionalPlaceholders(query.sql)
      if (rewritten.count !== query.params.length) {
        throw new Error(`Placeholder count mismatch (${rewritten.count} vs ${query.params.length}) for SQL: ${query.sql}`)
      }
      lines.push(".stats off")
      lines.push("DELETE FROM temp.sqlite_parameters;")
      for (let i = 0; i < query.params.length; i++) {
        lines.push(`INSERT INTO temp.sqlite_parameters(key, value) VALUES (':p${i}', ${sqliteParamExpr(query.params[i])});`)
      }
      lines.push(".stats on")
      // Place `;` on its own line so a trailing `-- comment` in SQL cannot swallow it.
      lines.push(`${rewritten.sql.trim().replace(/;+\s*$/, "")}\n;`)
    }
    let stdout: string
    try {
      stdout = execFileSync("sqlite3", [dbPath], {
        input: lines.join("\n") + "\n",
        encoding: "utf8",
        timeout: SQLITE_CLI_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024,
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === "ENOENT") {
        throw new Error("sqlite3 CLI is required to measure SQLite VM steps for attention passive scaling budgets")
      }
      throw error
    }
    const vmSteps = [...stdout.matchAll(/^Virtual Machine Steps:\s+(\d+)$/gm)].map((match) => Number(match[1]))
    const fullscanSteps = [...stdout.matchAll(/^Fullscan Steps:\s+(\d+)$/gm)].map((match) => Number(match[1]))
    if (vmSteps.length !== queries.length || fullscanSteps.length !== queries.length) {
      throw new Error(
        `sqlite3 .stats count mismatch: expected ${queries.length}, got vmSteps=${vmSteps.length}, fullscanSteps=${fullscanSteps.length}`,
      )
    }
    return { vmSteps, fullscanSteps }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Measures real `community_message` and `community_mention` row reads on the pinned
 * `better-sqlite3` engine (via rowid-bound TEMP VIEWs with dynamic alias plan-parity
 * verification) plus exact SQLite VM steps via `sqlite3` CLI `.stats on` with bound
 * `temp.sqlite_parameters`.
 */
export function measureCapturedSqlCost(
  sqlite: Sqlite.Database,
  queries: readonly CapturedQuery[],
): SqlCostSummary {
  const snapshot = sqlite.serialize()
  const SqliteCtor = sqlite.constructor as unknown as new (buf: Buffer) => Sqlite.Database
  const perQueryMessageRowsRead: number[] = []
  const perQueryMentionRowsRead: number[] = []
  const planParityErrors: string[] = []
  const tableScanErrors: string[] = []

  // Pass 1: community_message row reads + strict EXPLAIN QUERY PLAN parity + zero full-table scan check
  const msgClone = new SqliteCtor(snapshot)
  try {
    let msgCount = 0
    msgClone.function("_alook_count_msg_row", { deterministic: false }, (_rowid: unknown) => {
      msgCount++
      return 1
    })
    msgClone.exec(
      'CREATE TEMP VIEW "community_message" AS SELECT * FROM main."community_message" WHERE _alook_count_msg_row(rowid) = 1',
    )
    for (let idx = 0; idx < queries.length; idx++) {
      const query = queries[idx]!
      const msgAliases = extractTableAliases(query.sql, "community_message")
      const mentionAliases = extractTableAliases(query.sql, "community_mention")
      const origRawPlan = explainPlan(sqlite, query)
      const origPlan = origRawPlan.map((line) => normalizePlanDetail(line, "community_message", msgAliases))
      const viewPlan = explainPlan(msgClone, query).map((line) => normalizePlanDetail(line, "community_message", msgAliases))
      if (JSON.stringify(origPlan) !== JSON.stringify(viewPlan)) {
        planParityErrors.push(`Q${idx} plan drifted under community_message row-read view: orig=${origPlan.join(" | ")} vs view=${viewPlan.join(" | ")}`)
      }
      for (const rawLine of origRawPlan) {
        const normalizedMsg = normalizePlanDetail(rawLine, "community_message", msgAliases)
        const normalizedMention = normalizePlanDetail(rawLine, "community_mention", mentionAliases)
        if (/^SCAN\s+community_message\b/.test(normalizedMsg) || /^SCAN\s+community_mention\b/.test(normalizedMention)) {
          tableScanErrors.push(`Q${idx} performed full table/index SCAN on message/mention table: ${rawLine}`)
        }
      }
      msgCount = 0
      const stmt = msgClone.prepare(query.sql)
      if (stmt.reader) {
        stmt.all(...query.params)
      }
      perQueryMessageRowsRead.push(msgCount)
    }
  } finally {
    msgClone.close()
  }

  // Pass 2: community_mention row reads on pinned better-sqlite3 (independent clone so
  // semi-join EXISTS de-flattening never perturbs Pass 1's strict plan-parity check)
  const mentionClone = new SqliteCtor(snapshot)
  try {
    let mentionCount = 0
    mentionClone.function("_alook_count_mention_row", { deterministic: false }, (_rowid: unknown) => {
      mentionCount++
      return 1
    })
    mentionClone.exec(
      'CREATE TEMP VIEW "community_mention" AS SELECT * FROM main."community_mention" WHERE _alook_count_mention_row(rowid) = 1',
    )
    for (const query of queries) {
      mentionCount = 0
      const stmt = mentionClone.prepare(query.sql)
      if (stmt.reader) {
        stmt.all(...query.params)
      }
      perQueryMentionRowsRead.push(mentionCount)
    }
  } finally {
    mentionClone.close()
  }

  const cliStats = measureVmStepsViaSqliteCli(snapshot, queries)
  return {
    sqlCount: queries.length,
    messageRowsRead: perQueryMessageRowsRead.reduce((sum, count) => sum + count, 0),
    mentionRowsRead: perQueryMentionRowsRead.reduce((sum, count) => sum + count, 0),
    vmSteps: cliStats.vmSteps.reduce((sum, count) => sum + count, 0),
    fullscanSteps: cliStats.fullscanSteps.reduce((sum, count) => sum + count, 0),
    perQueryMessageRowsRead,
    perQueryMentionRowsRead,
    perQueryVmSteps: cliStats.vmSteps,
    planParityErrors,
    tableScanErrors,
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
    const insSeq = sqlite.prepare("INSERT INTO community_message_seq (channel_id, next_seq) VALUES (?, ?)")
    const insRead = sqlite.prepare(
      "INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_message_id, last_read_seq) VALUES (?, 'viewer', ?, ?, ?, ?)",
    )
    const insMention = sqlite.prepare(
      "INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at) VALUES (?, ?, ?, 'mention', 0, ?)",
    )

    const seedUnreadBacklog = (channelId: string, withReadState: boolean) => {
      insMsg.run(`${channelId}_m0`, "baseline message", channelId, 1, "2026-12-01T01:00:00.000Z")
      if (withReadState) {
        insRead.run(`rs_${channelId}`, channelId, "2026-12-01T01:00:00.000Z", `${channelId}_m0`, 1)
      }
      for (let i = 1; i <= n; i++) {
        const hh = String(Math.floor(i / 3600)).padStart(2, "0")
        const mm = String(Math.floor((i % 3600) / 60)).padStart(2, "0")
        const ss = String(i % 60).padStart(2, "0")
        insMsg.run(`${channelId}_m${i}`, `unread ${i}`, channelId, i + 1, `2026-12-02T${hh}:${mm}:${ss}.000Z`)
      }
      insSeq.run(channelId, n + 1)
    }

    if (level === "nothing") {
      insCh.run("ch_muted_rs", "srv_1", "muted-rs", "text", 0, null, null, startIso, lastIso)
      insNotif.run("ns_ch_muted_rs", "ch_muted_rs", "nothing")
      seedUnreadBacklog("ch_muted_rs", true)
      insMention.run("mnt_unrelated_muted", "ch_muted_rs_m0", "author", startIso)

      insCh.run("ch_muted_no_rs", "srv_1", "muted-no-rs", "text", 1, null, null, startIso, lastIso)
      insNotif.run("ns_ch_muted_no_rs", "ch_muted_no_rs", "nothing")
      seedUnreadBacklog("ch_muted_no_rs", false)

      insCh.run("dm_muted", null, null, "dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_dm_v", "dm_muted", "viewer", "access", startIso)
      insMem.run("cm_dm_a", "dm_muted", "author", "access", startIso)
      insNotif.run("ns_dm_muted", "dm_muted", "nothing")
      seedUnreadBacklog("dm_muted", true)

      insCh.run("grp_muted", null, "Muted Group", "group_dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_grp_v", "grp_muted", "viewer", "access", startIso)
      insMem.run("cm_grp_a", "grp_muted", "author", "access", startIso)
      insNotif.run("ns_grp_muted", "grp_muted", "nothing")
      seedUnreadBacklog("grp_muted", true)

      insCh.run("grp_th_muted", null, "Muted Thread", "thread", 0, "grp_muted", "grp_muted_m0", startIso, lastIso)
      insNotif.run("ns_grp_th_muted", "grp_th_muted", "nothing")
      seedUnreadBacklog("grp_th_muted", true)
      insMem.run("cm_grp_th_v", "grp_th_muted", "viewer", "notify", startIso)
    } else {
      insCh.run("ch_mentions", "srv_1", "mentions-only", "text", 0, null, null, startIso, lastIso)
      insNotif.run("ns_ch_mentions", "ch_mentions", "mentions")
      seedUnreadBacklog("ch_mentions", true)
      insMention.run("mnt_unrelated_mentions", "ch_mentions_m0", "author", startIso)

      insCh.run("dm_mentions", null, null, "dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_dm_v", "dm_mentions", "viewer", "access", startIso)
      insMem.run("cm_dm_a", "dm_mentions", "author", "access", startIso)
      insNotif.run("ns_dm_mentions", "dm_mentions", "mentions")
      seedUnreadBacklog("dm_mentions", true)

      insCh.run("grp_mentions", null, "Mentions Group", "group_dm", 0, null, null, startIso, lastIso)
      insMem.run("cm_grp_v", "grp_mentions", "viewer", "access", startIso)
      insMem.run("cm_grp_a", "grp_mentions", "author", "access", startIso)
      insNotif.run("ns_grp_mentions", "grp_mentions", "mentions")
      seedUnreadBacklog("grp_mentions", true)

      insCh.run("grp_th_mentions", null, "Mentions Thread", "thread", 0, "grp_mentions", "grp_mentions_m0", startIso, lastIso)
      insNotif.run("ns_grp_th_mentions", "grp_th_mentions", "mentions")
      seedUnreadBacklog("grp_th_mentions", true)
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

  // 1. Muted (level='nothing') end-to-end getAccountAttentionProjection must be O(1) across N=20 -> N=200.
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

  // 2. Mentions-only passive probes inside getAccountAttentionProjection must cover all 4 surfaces in O(1).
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

  // 3. Mentions-only includePassive: true minus includePassive: false overhead delta must cover all 4 surfaces in O(1).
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

      const visibleTopLevelChannels = await listVisibleTopLevelChannelsForUser(fixture.db, "viewer")
      const settings = await loadUserNotificationSettingLookup(fixture.db, "viewer", { includeServerDefaults: true })
      const runUnreadSurfaces = async (includePassive: boolean) => {
        const res = await fixture.captureQueries(() =>
          Promise.all([
            listEligibleUnreadChannels(fixture.db, "viewer", [], { settings, visibleTopLevelChannels, includePassive }),
            listEligibleUnreadDms(fixture.db, "viewer", { settings, dmChannelIds: ["dm_mentions"], includePassive }),
            listEligibleUnreadGroupDms(fixture.db, "viewer", { settings, groupDmChannelIds: ["grp_mentions"], includePassive }),
            listEligibleUnreadGroupDmThreads(fixture.db, "viewer", { settings, groupDmChannelIds: ["grp_mentions"], includePassive }),
          ]),
        )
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
