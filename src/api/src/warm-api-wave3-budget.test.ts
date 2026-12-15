import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { prepareNativeD1BatchStatement } from "../../shared/test/helpers/native-batch-prepare"
import { app } from "./app"
import { hashBotWebhookToken } from "./services/bot-webhook-crypto"
import type { ApiEnv } from "./types"

const TEST_SECRET = "wave3-budget-gate-secret-364"
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../web/migrations")

interface Wave3Counters {
  d1Waves: number
  d1Rpcs: number
  d1Queries: number
  maxParallelD1Burst: number
  sqlLog: string[]
}

function createBudgetedD1(sqlite: DatabaseSync) {
  const counters: Wave3Counters = {
    d1Waves: 0,
    d1Rpcs: 0,
    d1Queries: 0,
    maxParallelD1Burst: 0,
    sqlLog: [],
  }
  let inFlight = 0
  let waveOpen = false

  const enterRpc = async <T>(fn: () => T): Promise<T> => {
    if (!waveOpen) {
      counters.d1Waves += 1
      waveOpen = true
    }
    inFlight += 1
    if (inFlight > counters.maxParallelD1Burst) {
      counters.maxParallelD1Burst = inFlight
    }
    counters.d1Rpcs += 1
    await Promise.resolve()
    try {
      return fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  const normalizeBindings = (args: unknown[]): SQLInputValue[] =>
    args.map((v) => (typeof v === "boolean" ? Number(v) : (v as SQLInputValue)))

  const d1 = {
    withSession() {
      return d1
    },
    prepare(sqlText: string) {
      let params: SQLInputValue[] = []
      const execSync = (arrays: boolean, batched: boolean) => {
        counters.d1Queries += 1
        counters.sqlLog.push(sqlText)
        const compiled = batched ? prepareNativeD1BatchStatement(sqlite, stmt, sqlText) : sqlite.prepare(sqlText)
        compiled.setReturnArrays(arrays)
        return compiled.all(...params)
      }
      const stmt = {
        bind(...args: unknown[]) {
          params = normalizeBindings(args)
          return stmt
        },
        all() {
          return enterRpc(() => ({ success: true, results: execSync(false, false), meta: { changes: 0, last_row_id: 0 } }))
        },
        first() {
          return enterRpc(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const compiled = sqlite.prepare(sqlText)
            compiled.setReturnArrays(false)
            return compiled.get(...params) ?? null
          })
        },
        run() {
          return enterRpc(() => {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const r = sqlite.prepare(sqlText).run(...params)
            return { success: true, results: [], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
          })
        },
        raw() {
          return enterRpc(() => execSync(true, false))
        },
        _execBatchSync() {
          const trimmed = sqlText.trimStart().toUpperCase()
          if (
            (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE"))
            && !trimmed.includes("RETURNING")
          ) {
            counters.d1Queries += 1
            counters.sqlLog.push(sqlText)
            const r = sqlite.prepare(sqlText).run(...params)
            return { success: true, results: [], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
          }
          return { success: true, results: execSync(false, true), meta: { changes: 0, last_row_id: 0 } }
        },
      }
      return stmt
    },
    async batch(stmts: Array<{ _execBatchSync: () => unknown }>) {
      return enterRpc(() => stmts.map((s) => s._execBatchSync()))
    },
    async exec(sqlText: string) {
      return enterRpc(() => {
        counters.d1Queries += 1
        counters.sqlLog.push(sqlText)
        sqlite.exec(sqlText)
        return { count: 1, duration: 0 }
      })
    },
  } as unknown as D1Database

  const reset = () => {
    counters.d1Waves = 0
    counters.d1Rpcs = 0
    counters.d1Queries = 0
    counters.maxParallelD1Burst = 0
    counters.sqlLog.length = 0
    inFlight = 0
    waveOpen = false
  }

  return { d1, counters, reset }
}

function createDeferred() {
  let resolveFn!: () => void
  const promise = new Promise<void>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

describe("Issue #364 Wave 3 hard D1-wave, non-blocking TTFB, and O(1) scaling budget gates (alook-api)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let botBearer: string
  let machine1Bearer: string
  let machine10Bearer: string
  let machineCovBearer: string
  let webhookToken: string

  const waitUntilPromises: Promise<unknown>[] = []
  const waitUntilMock = vi.fn((promise: Promise<unknown>) => {
    waitUntilPromises.push(promise)
  })
  const execCtx = {
    waitUntil: waitUntilMock,
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  let slowDoGate: ReturnType<typeof createDeferred> | null = null
  let wsDoCalls: string[] = []
  let wsDoPayloads: Array<{ url: string; body: string }> = []
  let wsDoCompleted = 0

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) =>
    `better-auth.session_token=${encodeURIComponent(token + "." + createHmac("sha256", TEST_SECRET).update(token).digest("base64"))}`

  const humanHeaders = (token = "tok-alice", extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    origin: "http://localhost:3000",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })

  const callApi = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`http://localhost:3000${path}`, init), env, execCtx)

  const defaultWsDoFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === "string" ? init.body : ""
    wsDoCalls.push(url)
    wsDoPayloads.push({ url, body })
    if (slowDoGate) {
      await slowDoGate.promise
    }
    wsDoCompleted += 1
    return new Response(
      JSON.stringify({ delivered: true, attempted: 1, sent: 1, allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }

  beforeAll(async () => {
    sqlite = new DatabaseSync(":memory:")
    sqlite.exec("PRAGMA foreign_keys = ON;")
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
      sqlite.exec(readFileSync(resolve(MIGRATIONS_DIR, file), "utf8"))
    }

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    const insertServer = sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, official, created_at)
       VALUES (?, ?, ?, '', ?, NULL, 0, ?)`,
    )
    const insertServerMember = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const insertCategory = sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const insertChannel = sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?, 'everyone', 'write')`,
    )
    const insertChannelMember = sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, ?, 'added', ?, 1)`,
    )
    const insertMessage = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
       VALUES (?, ?, ?, ?, 'default', NULL, ?, NULL, ?, ?)`,
    )
    const insertSeq = sqlite.prepare(
      `INSERT INTO community_message_seq (channel_id, next_seq) VALUES (?, ?)`,
    )

    insertUser.run("u-alice", "alice", "alice@example.com", oldIso, oldIso, "1001", 0, null)
    insertUser.run("u-bob", "bob", "bob@example.com", oldIso, oldIso, "1002", 0, null)
    insertUser.run("u-outsider", "outsider", "outsider@example.com", oldIso, oldIso, "1003", 0, null)
    insertUser.run("u-sched1", "sched1", "sched1@example.com", oldIso, oldIso, "1004", 0, null)
    insertUser.run("u-sched10", "sched10", "sched10@example.com", oldIso, oldIso, "1005", 0, null)
    insertUser.run("u-resync-cov", "resynccov", "resynccov@example.com", oldIso, oldIso, "1006", 0, null)
    insertUser.run("u-sched-refs", "schedrefs", "schedrefs@example.com", oldIso, oldIso, "1007", 0, null)
    insertUser.run("b-main", "mainbot", "mainbot@bots.local", oldIso, oldIso, "2001", 1, "u-alice")
    insertUser.run("b-peer", "peerbot", "peerbot@bots.local", oldIso, oldIso, "2002", 1, "u-alice")

    insertSession.run("sess-alice", "tok-alice", "u-alice", futureIso, oldIso, oldIso)
    insertSession.run("sess-bob", "tok-bob", "u-bob", futureIso, oldIso, oldIso)
    insertSession.run("sess-outsider", "tok-outsider", "u-outsider", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched1", "tok-sched1", "u-sched1", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched10", "tok-sched10", "u-sched10", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched-refs", "tok-schedrefs", "u-sched-refs", futureIso, oldIso, oldIso)

    insertServer.run("srv-1", "studio", "0042", "u-alice", oldIso)
    insertServerMember.run("sm-alice", "srv-1", "u-alice", "owner", oldIso)
    insertServerMember.run("sm-bob", "srv-1", "u-bob", "member", oldIso)
    insertServerMember.run("sm-main", "srv-1", "b-main", "member", oldIso)
    insertServerMember.run("sm-peer", "srv-1", "b-peer", "member", oldIso)
    insertServerMember.run("sm-sched1", "srv-1", "u-sched1", "member", oldIso)
    insertServerMember.run("sm-sched10", "srv-1", "u-sched10", "member", oldIso)
    insertServerMember.run("sm-sched-refs", "srv-1", "u-sched-refs", "member", oldIso)

    insertCategory.run("cat-pub", "srv-1", "General", 0, 0)
    insertCategory.run("cat-priv", "srv-1", "Secret", 1, 1)

    insertChannel.run("ch-gen", "srv-1", "cat-pub", "general", "text", 0, null, "u-alice", 5, null, nowIso, oldIso)
    insertChannel.run("ch-priv", "srv-1", "cat-priv", "secret", "text", 1, null, "u-alice", 1, null, nowIso, oldIso)
    insertChannel.run("ch-priv-add", "srv-1", "cat-priv", "invite-only", "text", 2, null, "u-alice", 0, null, null, oldIso)

    insertChannelMember.run("cm-priv-alice", "ch-priv", "u-alice", "access", oldIso)
    insertChannelMember.run("cm-priv-add-alice", "ch-priv-add", "u-alice", "access", oldIso)

    insertMessage.run("msg-1", "ch-gen", "u-alice", "Root message 1", null, new Date(nowMs - 5000).toISOString(), 1)
    insertMessage.run("msg-2", "ch-gen", "u-bob", "Reply message 2", "msg-1", new Date(nowMs - 4000).toISOString(), 2)
    insertMessage.run("msg-3", "ch-gen", "u-alice", "Delete target message", null, new Date(nowMs - 3000).toISOString(), 3)
    insertMessage.run("msg-4", "ch-gen", "u-alice", "Latest message 4", null, new Date(nowMs - 2000).toISOString(), 4)
    insertSeq.run("ch-gen", 4)

    insertChannel.run("ch-thread-1", "srv-1", "cat-pub", "thread-1", "thread", 0, "ch-gen", "u-alice", 1, "msg-1", nowIso, oldIso)
    insertMessage.run("msg-t1", "ch-thread-1", "u-alice", "Inside thread", null, nowIso, 1)
    insertSeq.run("ch-thread-1", 1)

    for (let i = 1; i <= 10; i++) {
      const chId = `ch-sched-${i}`
      const msgId = `msg-sched-${i}`
      const isPrivate = i === 10
      insertChannel.run(
        chId,
        "srv-1",
        isPrivate ? "cat-priv" : "cat-pub",
        `sched-ch-${i}`,
        "text",
        10 + i,
        null,
        "u-alice",
        1,
        null,
        nowIso,
        oldIso,
      )
      insertMessage.run(msgId, chId, "u-alice", `Schedule source ${i}`, null, nowIso, 1)
      insertSeq.run(chId, 1)
    }

    const insertScheduleEvent = sqlite.prepare(
      `INSERT INTO community_schedule_event (id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes, time_zone, recurrence_json, occurrence_count, next_run_at_ms, source_message_id, source_channel_id, version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '', ?, 30, 'UTC', NULL, 0, ?, ?, ?, 1, ?, ?)`,
    )
    insertScheduleEvent.run("ev-s1-1", "u-sched1", "u-sched1", "Event 1", nowMs + 60_000, nowMs + 60_000, "msg-sched-1", "ch-sched-1", nowMs, nowMs)
    for (let i = 1; i <= 10; i++) {
      insertScheduleEvent.run(
        `ev-s10-${i}`,
        "u-sched10",
        "u-sched10",
        `Event ${i}`,
        nowMs + i * 60_000,
        nowMs + i * 60_000,
        `msg-sched-${i}`,
        `ch-sched-${i}`,
        nowMs,
        nowMs,
      )
    }

    insertChannel.run("ch-dm-sched-ok", null, null, null, "dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-sched-ok-1", "ch-dm-sched-ok", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-dm-sched-ok-2", "ch-dm-sched-ok", "u-alice", "access", oldIso)
    insertMessage.run("msg-dm-sched-ok", "ch-dm-sched-ok", "u-alice", "DM schedule source", null, nowIso, 1)
    insertSeq.run("ch-dm-sched-ok", 1)

    insertChannel.run("ch-dm-sched-blocked", null, null, null, "dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-sched-blk-1", "ch-dm-sched-blocked", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-dm-sched-blk-2", "ch-dm-sched-blocked", "u-bob", "access", oldIso)
    insertMessage.run("msg-dm-sched-blocked", "ch-dm-sched-blocked", "u-bob", "Blocked DM source", null, nowIso, 1)
    insertSeq.run("ch-dm-sched-blocked", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-sched-blk", "u-bob", "u-sched-refs", "u-bob", oldIso, oldIso, oldIso)

    insertChannel.run("ch-gdm-sched", null, null, "Sched Group", "group_dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-gdm-sched-1", "ch-gdm-sched", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-gdm-sched-2", "ch-gdm-sched", "u-alice", "access", oldIso)
    insertMessage.run("msg-gdm-root", "ch-gdm-sched", "u-alice", "Group root", null, oldIso, 1)
    insertSeq.run("ch-gdm-sched", 1)
    insertChannel.run("ch-gdm-thread", null, null, "Group thread", "thread", 0, "ch-gdm-sched", "u-sched-refs", 1, "msg-gdm-root", nowIso, oldIso)
    insertChannelMember.run("cm-gdm-th-1", "ch-gdm-thread", "u-sched-refs", "participant", oldIso)
    insertMessage.run("msg-gdm-t1", "ch-gdm-thread", "u-alice", "Inside group thread", null, nowIso, 1)
    insertSeq.run("ch-gdm-thread", 1)

    insertScheduleEvent.run("ev-ref-dm-ok", "u-sched-refs", "u-sched-refs", "DM Event", nowMs + 60_000, nowMs + 60_000, "msg-dm-sched-ok", "ch-dm-sched-ok", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-dm-blocked", "u-sched-refs", "u-sched-refs", "Blocked DM Event", nowMs + 120_000, nowMs + 120_000, "msg-dm-sched-blocked", "ch-dm-sched-blocked", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-srv-thread", "u-sched-refs", "u-sched-refs", "Server Thread Event", nowMs + 180_000, nowMs + 180_000, "msg-t1", "ch-thread-1", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-gdm-thread", "u-sched-refs", "u-sched-refs", "Group Thread Event", nowMs + 240_000, nowMs + 240_000, "msg-gdm-t1", "ch-gdm-thread", nowMs, nowMs)

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'host', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-1", "u-alice", "Mac 1", oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'host10', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-10", "u-bob", "Mac 10", oldIso, oldIso)

    const insertBinding = sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
    )
    insertBinding.run("b-main", "mach-1", oldIso)
    sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'note', 1, ?, ?)`,
    ).run("mk-main-1", "b-main", "ch-gen", "msg-1", oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_read_state (id, user_id, channel_id, last_read_seq, last_read_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("rs-main-gen", "b-main", "ch-gen", 4, nowIso)
    for (let i = 1; i <= 10; i++) {
      sqlite.prepare(
        `INSERT INTO community_read_state (id, user_id, channel_id, last_read_seq, last_read_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(`rs-main-sched-${i}`, "b-main", `ch-sched-${i}`, 1, nowIso)
    }

    sqlite.exec(`UPDATE product_plan_entitlement SET value_json = '20' WHERE entitlement_key = 'bots.max'`)

    for (let i = 1; i <= 10; i++) {
      const botId = `b-scale-${i}`
      insertUser.run(botId, `scalebot${i}`, `scalebot${i}@bots.local`, oldIso, oldIso, String(3000 + i), 1, "u-bob")
      insertBinding.run(botId, "mach-10", oldIso)
      insertServerMember.run(`sm-scale-${i}`, "srv-1", botId, "member", oldIso)
      sqlite.prepare(
        `INSERT INTO community_read_state (id, user_id, channel_id, last_read_seq, last_read_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(`rs-scale-${i}-gen`, botId, "ch-gen", 4, nowIso)
      for (let c = 1; c <= 10; c++) {
        sqlite.prepare(
          `INSERT INTO community_read_state (id, user_id, channel_id, last_read_seq, last_read_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(`rs-scale-${i}-sched-${c}`, botId, `ch-sched-${c}`, 1, nowIso)
      }
      if (i % 2 === 1) {
        sqlite.prepare(
          `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)`,
        ).run(`mk-scale-${i}`, botId, "ch-gen", "msg-1", oldIso, oldIso)
      }
    }

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'hostcov', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-cov", "u-resync-cov", "Mac Cov", oldIso, oldIso)

    insertServer.run("srv-cov", "cov", "0099", "u-resync-cov", oldIso)
    insertServerMember.run("sm-cov-owner", "srv-cov", "u-resync-cov", "owner", oldIso)
    insertServerMember.run("sm-cov-alice", "srv-cov", "u-alice", "member", oldIso)
    insertCategory.run("cat-cov-pub", "srv-cov", "CovGeneral", 0, 0)
    insertChannel.run("ch-cov-all", "srv-cov", "cat-cov-pub", "cov-all", "text", 0, null, "u-resync-cov", 1, null, nowIso, oldIso)
    insertChannel.run("ch-cov-mentions", "srv-cov", "cat-cov-pub", "cov-mentions", "text", 1, null, "u-resync-cov", 1, null, nowIso, oldIso)
    insertMessage.run("msg-cov-all", "ch-cov-all", "u-alice", "Unread all-policy msg", null, new Date(nowMs - 1500).toISOString(), 1)
    insertSeq.run("ch-cov-all", 1)
    insertMessage.run("msg-cov-mention", "ch-cov-mentions", "u-alice", "Unread @mention msg", null, new Date(nowMs - 1000).toISOString(), 1)
    insertSeq.run("ch-cov-mentions", 1)

    insertUser.run("b-cov-policy", "covpolicy", "covpolicy@bots.local", oldIso, oldIso, "4001", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-ok", "covdmok", "covdmok@bots.local", oldIso, oldIso, "4002", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-blk-addr", "covdmblka", "covdmblka@bots.local", oldIso, oldIso, "4003", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-blk-req", "covdmblkr", "covdmblkr@bots.local", oldIso, oldIso, "4004", 1, "u-resync-cov")
    insertBinding.run("b-cov-policy", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-ok", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-blk-addr", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-blk-req", "mach-cov", oldIso)

    insertServerMember.run("sm-cov-policy", "srv-cov", "b-cov-policy", "member", oldIso)
    sqlite.prepare(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES (?, ?, NULL, ?, 'mentions')`,
    ).run("ns-cov-mentions", "b-cov-policy", "ch-cov-mentions")
    sqlite.prepare(
      `INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at)
       VALUES (?, ?, ?, 'mention', 0, ?)`,
    ).run("mn-cov-policy", "msg-cov-mention", "b-cov-policy", new Date(nowMs - 1000).toISOString())

    insertChannel.run("ch-dm-cov-ok", null, null, null, "dm", 0, null, "u-alice", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-ok-1", "ch-dm-cov-ok", "b-cov-dm-ok", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-ok-2", "ch-dm-cov-ok", "u-alice", "access", oldIso)
    insertMessage.run("msg-dm-cov-ok", "ch-dm-cov-ok", "u-alice", "Allowed DM unread", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-ok", 1)

    insertChannel.run("ch-dm-cov-blk-addr", null, null, null, "dm", 0, null, "u-bob", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-blka-1", "ch-dm-cov-blk-addr", "b-cov-dm-blk-addr", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-blka-2", "ch-dm-cov-blk-addr", "u-bob", "access", oldIso)
    insertMessage.run("msg-dm-cov-blka", "ch-dm-cov-blk-addr", "u-bob", "Blocked DM unread (addr)", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-blk-addr", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-cov-blk-addr", "u-bob", "b-cov-dm-blk-addr", "u-bob", oldIso, oldIso, oldIso)

    insertChannel.run("ch-dm-cov-blk-req", null, null, null, "dm", 0, null, "u-outsider", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-blkr-1", "ch-dm-cov-blk-req", "b-cov-dm-blk-req", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-blkr-2", "ch-dm-cov-blk-req", "u-outsider", "access", oldIso)
    insertMessage.run("msg-dm-cov-blkr", "ch-dm-cov-blk-req", "u-outsider", "Blocked DM unread (req)", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-blk-req", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-cov-blk-req", "b-cov-dm-blk-req", "u-outsider", "b-cov-dm-blk-req", oldIso, oldIso, oldIso)

    budgeted = createBudgetedD1(sqlite)
    const sharedDb = createDb(budgeted.d1)

    const minted = await queries.communityMachine.mintAgentRunnerKey(sharedDb, {
      userId: "u-alice",
      machineId: "mach-1",
      agentId: "b-main",
    })
    botBearer = minted.runnerKey

    machine1Bearer = "cmk_wave3_machine_1_secret_token_001"
    machine10Bearer = "cmk_wave3_machine_10_secret_token_010"
    machineCovBearer = "cmk_wave3_machine_cov_secret_token_099"
    const [hash1, hash10, hashCov] = await Promise.all([
      queries.communityMachine.hashCredential(machine1Bearer),
      queries.communityMachine.hashCredential(machine10Bearer),
      queries.communityMachine.hashCredential(machineCovBearer),
    ])
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-1", "u-alice", "mach-1", hash1, "do-mach-1", oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-10", "u-bob", "mach-10", hash10, "do-mach-10", oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-cov", "u-resync-cov", "mach-cov", hashCov, "do-mach-cov", oldIso, nowIso)

    webhookToken = "bwh_wave3_test_token_1234567890"
    const webhookHash = await hashBotWebhookToken(webhookToken)
    await queries.communityBotWebhook.createBotWebhook(sharedDb, {
      ownerUserId: "u-alice",
      botUserId: "b-main",
      name: "Wave3 Test Hook",
      provider: "generic",
      tokenHash: webhookHash,
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs,
    })

    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
      WS_DO_WORKER: {
        fetch: vi.fn(defaultWsDoFetch),
      },
    } as unknown as ApiEnv
  })

  afterAll(() => {
    sqlite.close()
  })

  const flushWaitUntil = async () => {
    const pending = waitUntilPromises.splice(0, waitUntilPromises.length)
    await Promise.allSettled(pending)
  }

  beforeEach(() => {
    slowDoGate = null
    wsDoCalls = []
    wsDoPayloads = []
    wsDoCompleted = 0
    waitUntilPromises.length = 0
    waitUntilMock.mockClear()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(defaultWsDoFetch)
    budgeted.reset()
  })

  it("3B: PUT /channels/:id/read returns 200 before slow DO resolves, completes via waitUntil, and obeys wave budget", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/channels/ch-gen/read", {
      method: "PUT",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ lastReadMessageId: "msg-4" }),
    })
    expect(res.status).toBe(200)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: PUT /channels/:id/read preserves 403-before-400 precedence for non-member with invalid JSON", async () => {
    const res = await callApi("/api/community/channels/ch-gen/read", {
      method: "PUT",
      headers: humanHeaders("tok-outsider", { "content-type": "application/json" }),
      body: "{not-json",
    })
    expect(res.status).toBe(403)
  })

  it("3B: POST /servers/:id/categories returns 201 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/servers/srv-1/categories", {
      method: "POST",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ name: "Wave3 Cat" }),
    })
    expect(res.status).toBe(201)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: DELETE /messages/:id returns 204 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/messages/msg-3", {
      method: "DELETE",
      headers: humanHeaders("tok-alice"),
    })
    expect(res.status).toBe(204)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: POST /channels/:id/members returns 201 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/channels/ch-priv-add/members", {
      method: "POST",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ userId: "u-bob" }),
    })
    expect(res.status).toBe(201)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B+3C: POST /webhooks/bot/:token returns 202 queued after durable pending insert before slow DO resolves", async () => {
    let rateLimitDone = false
    const dispatchGate = createDeferred()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      wsDoCalls.push(url)
      if (url.includes("/rate-limit/")) {
        rateLimitDone = true
        return new Response(JSON.stringify({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      await dispatchGate.promise
      wsDoCompleted += 1
      return new Response(JSON.stringify({ delivered: true, attempted: 1, sent: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })

    const res = await callApi(`/api/webhooks/bot/${webhookToken}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alook-delivery": "ext-w3-1" },
      body: JSON.stringify({ event: "deploy", status: "ok" }),
    })
    expect(rateLimitDone).toBe(true)
    expect(res.status).toBe(202)
    const body = (await res.json()) as { ok: boolean; queued: boolean; deliveryId: string }
    expect(body.ok).toBe(true)
    expect(body.queued).toBe(true)
    expect(body.deliveryId).toMatch(/^whd_/)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)

    const beforeRow = sqlite
      .prepare(`SELECT id, status FROM community_bot_private_inbox WHERE id = ?`)
      .get(body.deliveryId) as { id: string; status: string } | undefined
    expect(beforeRow).toEqual({ id: body.deliveryId, status: "pending" })

    const waitUntilCountBeforeRetry = waitUntilMock.mock.calls.length
    const retryRes = await callApi(`/api/webhooks/bot/${webhookToken}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alook-delivery": "ext-w3-1" },
      body: JSON.stringify({ event: "deploy", status: "ok" }),
    })
    expect(retryRes.status).toBe(202)
    expect(await retryRes.json()).toEqual({ ok: true, queued: true, deliveryId: body.deliveryId })
    expect(waitUntilMock.mock.calls.length).toBe(waitUntilCountBeforeRetry)

    dispatchGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
    const afterRow = sqlite
      .prepare(`SELECT id, status FROM community_bot_private_inbox WHERE id = ?`)
      .get(body.deliveryId) as { id: string; status: string } | undefined
    expect(afterRow?.status).toBe("dispatched")
  })

  it("3C: POST /daemon/enroll-agent collapses user + binding into 1 LEFT JOIN", async () => {
    const res = await callApi("/api/community/daemon/enroll-agent", {
      method: "POST",
      headers: { authorization: `Bearer ${machine1Bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ agentId: "b-main" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runnerKey: string }
    expect(body.runnerKey).toMatch(/^crk_/)
    botBearer = body.runnerKey
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C: PUT & DELETE /messages/resolve/properties drop redundant channel reads & post-write getMessageMark", async () => {
    slowDoGate = createDeferred()

    const putRes = await callApi("/api/community/messages/resolve/properties", {
      method: "PUT",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        seq: 2,
        property: { type: "mark", value: true, note: "wave3-check", follow: true },
      }),
    })
    expect(putRes.status).toBe(200)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    const putBody = (await putRes.json()) as { type: string; following: boolean; changed: boolean; updatedAt: string | null }
    expect(putBody.type).toBe("mark")
    expect(putBody.following).toBe(true)
    expect(putBody.changed).toBe(true)
    expect(putBody.updatedAt).toBeTruthy()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(10)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    slowDoGate.resolve()
    slowDoGate = null
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)

    budgeted.reset()
    const delRes = await callApi("/api/community/messages/resolve/properties", {
      method: "DELETE",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        seq: 2,
        property: { type: "mark", value: true },
      }),
    })
    expect(delRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    await flushWaitUntil()
  })

  it("3C: GET /channel-ref reuses batched resolver (2 waves after auth) and preserves 400/403/404 parity", async () => {
    const okRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fgeneral", {
      headers: humanHeaders("tok-alice"),
    })
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as { target: { server: { id: string }; channel: { id: string } } }
    expect(okBody.target.server.id).toBe("srv-1")
    expect(okBody.target.channel.id).toBe("ch-gen")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    const forbiddenRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fsecret", {
      headers: humanHeaders("tok-bob"),
    })
    expect(forbiddenRes.status).toBe(403)

    const missingRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fno-such-channel", {
      headers: humanHeaders("tok-alice"),
    })
    expect(missingRes.status).toBe(404)

    const badRes = await callApi("/api/community/channel-ref?ref=bad-ref", {
      headers: humanHeaders("tok-alice"),
    })
    expect(badRes.status).toBe(400)
  })

  it("3C: GET /messages/:id (human) flattens access + batched context incl. author profile", async () => {
    const res = await callApi("/api/community/messages/msg-1", {
      headers: humanHeaders("tok-alice"),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message: { id: string }; profiles: Array<{ id: string }> }
    expect(body.message.id).toBe("msg-1")
    expect(body.profiles.some((p) => p.id === "u-alice")).toBe(true)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C: GET /messages/resolve (bot) parallelizes access+message and attachments+toAgentMessage with prefetched channel", async () => {
    const res = await callApi("/api/community/messages/resolve?ref=%2Fstudio%230042%2Fgeneral&seq=1", {
      headers: { authorization: `Bearer ${botBearer}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message: { seq: string; channel: string; content: { text: string } } }
    expect(body.message.seq).toBe("#1")
    expect(body.message.channel).toBe("/studio#0042/general")
    expect(body.message.content.text).toBe("Root message 1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C: POST /channels/resolve/messages (bot reply) batches preflight and skips post-write channel re-read", async () => {
    const res = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        content: { text: "Wave 3 bot reply" },
        replyToSeq: 1,
        seenUpToSeq: 4,
        nonce: "w3-bot-reply-nonce-1",
      }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { state: string; message: { channel: string; content: { replyTo?: { seq: string } } } }
    expect(body.state).toBe("sent")
    expect(body.message.channel).toBe("/studio#0042/general")
    expect(body.message.content.replyTo?.seq).toBe("#1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(12)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    await flushWaitUntil()
  })

  it("3C O(1) scaling: GET /schedule/events uses identical O(1) D1 waves & RPCs for N=1 vs N=10 distinct channels", async () => {
    budgeted.reset()
    const res1 = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-sched1"),
    })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as { events: Array<{ sourceMessage: { status: string; ref: string | null } }> }
    expect(body1.events).toHaveLength(1)
    expect(body1.events[0]?.sourceMessage.status).toBe("accessible")
    expect(body1.events[0]?.sourceMessage.ref).toBe("/studio#0042/sched-ch-1#1")
    const waves1 = budgeted.counters.d1Waves
    const rpcs1 = budgeted.counters.d1Rpcs

    budgeted.reset()
    const res10 = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-sched10"),
    })
    expect(res10.status).toBe(200)
    const body10 = (await res10.json()) as { events: Array<{ id: string; sourceMessage: { status: string; ref: string | null } }> }
    expect(body10.events).toHaveLength(10)
    const accessible = body10.events.filter((e) => e.sourceMessage.status === "accessible")
    const inaccessible = body10.events.filter((e) => e.sourceMessage.status === "inaccessible")
    expect(accessible).toHaveLength(9)
    expect(inaccessible).toHaveLength(1)
    expect(inaccessible[0]?.id).toBe("ev-s10-10")
    expect(accessible.some((e) => e.sourceMessage.ref === "/studio#0042/sched-ch-9#1")).toBe(true)

    const waves10 = budgeted.counters.d1Waves
    const rpcs10 = budgeted.counters.d1Rpcs

    expect(waves10).toBe(waves1)
    expect(rpcs10).toBe(rpcs1)
    expect(waves10).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C O(1) scaling: POST /daemon/resync-wakes uses identical O(1) D1 waves for N=1 vs N=10 bots", async () => {
    const latestGenSeq = (sqlite.prepare(`SELECT COALESCE(next_seq, 0) AS s FROM community_message_seq WHERE channel_id = 'ch-gen'`).get() as { s: number }).s
    sqlite.prepare(`UPDATE community_read_state SET last_read_seq = ? WHERE channel_id = 'ch-gen'`).run(latestGenSeq)

    budgeted.reset()
    const res1 = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machine1Bearer}` },
    })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as { attempted: number; markedBotIds: string[] }
    expect(body1.markedBotIds).toEqual(["b-main"])
    const waves1 = budgeted.counters.d1Waves
    const rpcs1 = budgeted.counters.d1Rpcs

    budgeted.reset()
    const res10 = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machine10Bearer}` },
    })
    expect(res10.status).toBe(200)
    const body10 = (await res10.json()) as { attempted: number; markedBotIds: string[] }
    expect(body10.markedBotIds).toHaveLength(5)
    expect(body10.markedBotIds).toEqual(["b-scale-1", "b-scale-3", "b-scale-5", "b-scale-7", "b-scale-9"])
    const waves10 = budgeted.counters.d1Waves
    const rpcs10 = budgeted.counters.d1Rpcs

    expect(waves10).toBe(waves1)
    expect(rpcs10).toBe(rpcs1)
    expect(waves10).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C coverage: POST /daemon/resync-wakes wakes all+mentions & allowed 1:1 DM unread while suppressing blocked 1:1 DMs", async () => {
    budgeted.reset()
    wsDoCalls = []
    wsDoPayloads = []
    const res = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machineCovBearer}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { attempted: number; markedBotIds: string[] }
    expect(body.attempted).toBe(2)
    expect(body.markedBotIds).toEqual([])
    const wakeForwards = wsDoPayloads.filter((p) => p.url.includes("/forward-agent-wake"))
    expect(wakeForwards).toHaveLength(2)
    const wokenBots = wakeForwards
      .map((p) => (JSON.parse(p.body) as { botUserId?: string; agentId?: string }).agentId ?? (JSON.parse(p.body) as { botUserId?: string }).botUserId)
      .sort()
    expect(wokenBots).toEqual(["b-cov-dm-ok", "b-cov-policy"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C coverage: GET /schedule/events resolves DM, blocked-DM, server-thread, group-DM-thread, and extra-server fallback refs", async () => {
    budgeted.reset()
    const res = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-schedrefs"),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      events: Array<{ id: string; sourceMessage: { status: string; ref: string | null } }>
    }
    const byId = new Map(body.events.map((e) => [e.id, e.sourceMessage]))
    expect(byId.get("ev-ref-dm-ok")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/.dm/alice#1001#1" }),
    )
    expect(byId.get("ev-ref-dm-blocked")).toEqual(
      expect.objectContaining({ status: "inaccessible", ref: null }),
    )
    expect(byId.get("ev-ref-srv-thread")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/studio#0042/general/#1#1" }),
    )
    expect(byId.get("ev-ref-gdm-thread")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/.group/ch-gdm-sched/#1#1" }),
    )
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    const db = createDb(budgeted.d1)
    const fallbackRefs = await queries.communityBatchReads.resolveChannelRefsBatch(db, "u-alice", [
      {
        id: "ch-thread-null-srv",
        name: null,
        type: "thread",
        serverId: null,
        parentChannelId: "ch-gen",
        parentMessageId: "msg-1",
      },
    ])
    expect(fallbackRefs.get("ch-thread-null-srv")).toBe("/studio#0042/general/#1")

    const dmPeers = await queries.communityDm.listOtherDmAccessMembers(db, "u-sched-refs", ["ch-dm-sched-ok"])
    expect(dmPeers).toEqual([{ channelId: "ch-dm-sched-ok", userId: "u-alice" }])
  })
})
