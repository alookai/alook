import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  buildDecisionCardEmbed,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  DECISION_CARD_MESSAGE_TYPE,
  LOCAL_MACHINE_ID_HEADER,
  WS_EVENTS,
} from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { app } from "./app"
import { hashBotWebhookToken } from "./services/bot-webhook-crypto"
import { buildLocalMachineWakeCommands, scheduleDeferredBroadcast } from "./services/message-dispatcher"
import { requireMessageSurfaceAccess } from "./services/permissions"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "./types"

const TEST_SECRET = "wave3-budget-gate-secret-364"
type Obj = Record<string, unknown>

function createDeferred() {
  let resolveFn!: () => void
  const promise = new Promise<void>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

type BotSendBody = {
  state: string
  deduped?: boolean
  ackApplied?: Array<{ channel: string; seq: number }>
  message: {
    id: string
    seq: string
    channel: string
    sender: string
    content: { replyTo?: { seq: string; sender: string } }
  }
  localWakes?: Array<{ type: string; agentId: string; unreadNotice?: { channel?: string } }>
}
type ScheduleEventItem = { id: string; sourceMessage: { status: string; ref: string | null } }
type ResyncWakesBody = { attempted: number; markedBotIds: string[] }
type ForumCreateBody = {
  message: { id: string; seq: number; content: string }
  threadId: string
  deduped?: boolean
  thread?: {
    id: string
    parentChannelId: string
    parentMessageId: string
    messageCount: number
    lastMessageAt: string | null
  }
  initialReply?: {
    message: { id: string; channelId: string; seq: number; content: string; createdAt: string }
    profiles: Array<{ id: string }>
    deduped: boolean
  }
  localWakes?: Array<{ agentId: string; unreadNotice: { channel: string; channelId?: string; latestSeq: number } }>
}
type MsgListBody = {
  messages: Array<{
    id: string
    replyToId: string | null
    embeds?: Array<{ kind?: string; viewerDismissed?: boolean; respondedUserIds?: string[] }>
  }>
  profiles: Array<{ id: string; kind: string; ownerUserId?: string | null }>
  refs?: { resolvedRefs: Array<{ ref: string; status: string; channelId?: string }> }
  selection?: { reason: string; anchorMessageId: string | null }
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
  let queueBatches: unknown[][] = []

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const humanHeaders = (token = "tok-alice", extra?: Record<string, string>) => ({
    cookie: signBetterAuthSessionCookie(token, TEST_SECRET),
    origin: "http://localhost:3000",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })
  const apiPath = (path: string) => (path.startsWith("/api/") ? path : `/api/community${path}`)
  const callApi = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`http://localhost:3000${apiPath(path)}`, init), env, execCtx)
  const sendJson = (path: string, body: unknown, headers: Record<string, string>, method = "POST") =>
    callApi(path, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) })
  const humanJson = (
    path: string,
    body: unknown,
    token = "tok-alice",
    extra?: Record<string, string>,
    method = "POST",
  ) => sendJson(path, body, humanHeaders(token, extra), method)
  const botJson = (path: string, body: unknown, extra?: Record<string, string>, method = "POST") =>
    sendJson(path, body, { authorization: `Bearer ${botBearer}`, ...extra }, method)
  const humanGet = (path: string, token = "tok-alice") => callApi(path, { headers: humanHeaders(token) })
  const humanDel = (path: string, token = "tok-alice") =>
    callApi(path, { method: "DELETE", headers: humanHeaders(token) })
  const botGet = (path: string) => callApi(path, { headers: { authorization: `Bearer ${botBearer}` } })
  const machinePost = (path: string, bearer: string) =>
    callApi(path, { method: "POST", headers: { authorization: `Bearer ${bearer}` } })
  const postChannelMsg = (channelId: string, payload: Obj, token = "tok-alice", extra?: Record<string, string>) =>
    humanJson(`/channels/${channelId}/messages`, payload, token, extra)
  const postBotMsg = (payload: Obj, extra?: Record<string, string>) =>
    botJson("/channels/resolve/messages", payload, extra)
  const sendBotText = (
    channel: string,
    text: string,
    opts?: {
      seq?: number
      nonce?: string
      replyToSeq?: number
      ackCursors?: Array<{ channel: string; seq: number }>
      extra?: Record<string, string>
    },
  ) =>
    postBotMsg(
      {
        channel,
        content: { text },
        ...(opts?.seq !== undefined ? { seenUpToSeq: opts.seq } : {}),
        ...(opts?.nonce ? { nonce: opts.nonce } : {}),
        ...(opts?.replyToSeq !== undefined ? { replyToSeq: opts.replyToSeq } : {}),
        ...(opts?.ackCursors ? { ackCursors: opts.ackCursors } : {}),
      },
      opts?.extra,
    )
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
  const resolveInputUrl = (input: RequestInfo | URL) =>
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
  const expectStatus = async (resPromise: Response | Promise<Response>, status: number) => {
    const res = await resPromise
    expect(res.status).toBe(status)
    return res
  }
  const expectJson = async <T>(resPromise: Response | Promise<Response>, status = 200): Promise<T> =>
    (await (await expectStatus(resPromise, status)).json()) as T
  const measureJson = async <T>(run: () => Response | Promise<Response>, status = 200) => {
    budgeted.reset()
    const body = await expectJson<T>(run(), status)
    return { body, waves: budgeted.counters.d1Waves, rpcs: budgeted.counters.d1Rpcs }
  }
  const expectRateLimited = (res: Response, retryAfter: number) => {
    expect(res.status).toBe(429)
    expect(res.headers.get("Retry-After")).toBe(String(retryAfter))
  }
  const mockRateLimitFetch = (onRateLimit: (url: string) => Promise<Response> | Response) => {
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = resolveInputUrl(input)
        return url.includes("/rate-limit/check") ? onRateLimit(url) : defaultWsDoFetch(input, init)
      },
    )
  }
  const mockBroadcastGateFetch = (getGate: () => ReturnType<typeof createDeferred>, onRateLimit?: () => void) => {
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = resolveInputUrl(input)
      wsDoCalls.push(url)
      if (url.includes("/rate-limit/")) {
        onRateLimit?.()
        return jsonResponse({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })
      }
      await getGate().promise
      wsDoCompleted += 1
      return jsonResponse({ delivered: true, attempted: 1, sent: 1 })
    })
  }
  const execSql = (sql: string, ...params: SQLInputValue[]) => sqlite.prepare(sql).run(...params)
  const countRows = (sql: string, param: string) => (sqlite.prepare(sql).get(param) as { c: number }).c
  const getLatestSeq = (channelId: string) =>
    (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = ?`)
      .get(channelId) as { s: number }).s
  const setChannelSeq = (channelId: string, seq: number) =>
    execSql(`UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?`, seq, seq, channelId)
  const delWhere = (table: string, col: string, ...vals: SQLInputValue[]) =>
    execSql(`DELETE FROM ${table} WHERE ${col} IN (${vals.map(() => "?").join(", ")})`, ...vals)
  const setHideMyBots = (userIds: [string, string], val: 0 | 1) =>
    execSql(
      `UPDATE community_server_member SET hide_my_bots = ? WHERE server_id = 'srv-1' AND user_id IN (?, ?)`,
      val, userIds[0], userIds[1],
    )
  const insertVerb = (ignore?: boolean) => (ignore ? "INSERT OR IGNORE" : "INSERT")
  const seedChan = (
    id: string,
    serverId: string | null,
    categoryId: string | null,
    name: string | null,
    type = "text",
    opts?: {
      pos?: number; parent?: string | null; creator?: string; count?: number; parentMsg?: string | null
      lastAt?: string | null; createdAt?: string; botPerm?: string; ignore?: boolean; seq?: number
    },
  ) => {
    execSql(
      `${insertVerb(opts?.ignore)} INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission
      ) VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?, 'everyone', ?)`,
      id, serverId, categoryId, name, type, opts?.pos ?? 0, opts?.parent ?? null,
      opts?.creator ?? "u-alice", opts?.count ?? 0, opts?.parentMsg ?? null,
      opts?.lastAt ?? null, opts?.createdAt ?? oldIso, opts?.botPerm ?? "write",
    )
    if (opts?.seq !== undefined) setChannelSeq(id, opts.seq)
  }
  const seedChannelMember = (
    id: string,
    channelId: string,
    userId: string,
    relation = "access",
    opts?: { source?: string; addedAt?: string; hasUnread?: number; ignore?: boolean },
  ) =>
    execSql(
      `${insertVerb(opts?.ignore)} INTO community_channel_member
        (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, channelId, userId, relation, opts?.source ?? "added", opts?.addedAt ?? oldIso, opts?.hasUnread ?? 1,
    )
  const seedMsg = (
    id: string,
    channelId: string,
    authorId: string,
    content: string,
    seq: number,
    opts?: { replyToId?: string | null; createdAt?: string; nonce?: string | null; ignore?: boolean },
  ) =>
    execSql(
      `${insertVerb(opts?.ignore)} INTO community_message
        (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq, client_nonce)
       VALUES (?, ?, ?, ?, 'default', NULL, ?, NULL, ?, ?, ?)`,
      id, channelId, authorId, content, opts?.replyToId ?? null,
      opts?.createdAt ?? nowIso, seq, opts?.nonce ?? null,
    )
  const seedDm = (
    chId: string,
    members: [string, string],
    msg?: { id: string; content: string; author?: string },
    opts?: { creator?: string; setSeq?: boolean; hasUnread?: number; ignore?: boolean },
  ) => {
    seedChan(chId, null, null, null, "dm", {
      creator: opts?.creator ?? members[0],
      count: msg ? 1 : 0,
      lastAt: msg ? nowIso : null,
      ignore: opts?.ignore,
      ...(opts?.setSeq ? { seq: msg ? 1 : 0 } : {}),
    })
    const mOpts = { hasUnread: opts?.hasUnread, ignore: opts?.ignore }
    seedChannelMember(`cm-${chId}-1`, chId, members[0], "access", mOpts)
    seedChannelMember(`cm-${chId}-2`, chId, members[1], "access", mOpts)
    if (msg) seedMsg(msg.id, chId, msg.author ?? members[1], msg.content, 1, { ignore: opts?.ignore })
  }
  const seedFriendship = (
    id: string,
    reqId: string,
    addrId: string,
    status: "blocked" | "accepted",
    blockerId: string | null = status === "blocked" ? reqId : null,
    ignore = false,
  ) =>
    execSql(
      `${insertVerb(ignore)} INTO community_friendship
        (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      id, reqId, addrId, status, blockerId, oldIso, oldIso, oldIso,
    )
  const seedBotBinding = (userId: string, machineId = "mach-1", ignore = false) =>
    execSql(
      `${insertVerb(ignore)} INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
      userId, machineId, oldIso,
    )
  const expectD1Budget = (opts: { maxWaves?: number; maxRpcs?: number; minBatches?: number; maxBurst?: number }) => {
    if (opts.minBatches !== undefined) expect(budgeted.counters.d1Batches).toBeGreaterThanOrEqual(opts.minBatches)
    if (opts.maxWaves !== undefined) expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(opts.maxWaves)
    if (opts.maxRpcs !== undefined) expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(opts.maxRpcs)
    if (opts.maxBurst !== undefined) expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(opts.maxBurst)
  }
  const isStandaloneSelectFrom = (sql: string, table: string) =>
    new RegExp(`^select\\s+[\\w\\s,".\\*()]+\\s+from\\s+"${table}"`, "i").test(sql.trim())
  const expectNoStandaloneSelect = (sqlLog: string[], ...tables: string[]) => {
    for (const table of tables) expect(sqlLog.some((s) => isStandaloneSelectFrom(s, table))).toBe(false)
  }
  const expectNoMessageInsert = () => {
    const hasInsert = budgeted.counters.sqlLog.some((s) => s.toUpperCase().includes('INSERT INTO "COMMUNITY_MESSAGE"'))
    expect(hasInsert).toBe(false)
  }
  const resetObservations = () => {
    budgeted.reset()
    wsDoCalls = []
    wsDoPayloads = []
    wsDoCompleted = 0
    waitUntilPromises.length = 0
  }
  const flushWaitUntil = async () => {
    await Promise.allSettled(waitUntilPromises.splice(0, waitUntilPromises.length))
  }
  const withSlowDoGate = async (fn: () => Promise<void>, cleanup?: () => void) => {
    slowDoGate = createDeferred()
    try {
      await fn()
    } finally {
      slowDoGate?.resolve()
      slowDoGate = null
      await flushWaitUntil()
      cleanup?.()
    }
  }
  const withDeferredDo = async (fn: () => Promise<void>, cleanup?: () => void, checkWaitUntil = true) => {
    await withSlowDoGate(async () => {
      await fn()
      expect(wsDoCompleted).toBe(0)
      if (checkWaitUntil) expect(waitUntilMock).toHaveBeenCalled()
    }, cleanup)
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  }
  const expectDeferredStatus = (
    request: () => Response | Promise<Response>,
    expectedStatus: number,
    onBeforeFlush?: () => void,
  ) =>
    withDeferredDo(async () => {
      await expectStatus(request(), expectedStatus)
      onBeforeFlush?.()
    })
  const upsertCursor = (
    accountId: string,
    channelId: string,
    readSeq: number,
    opts?: {
      participating?: number
      readMessageId?: string | null
      readAt?: string
      hasUnread?: number
      updatedRev?: number
    },
  ) =>
    execSql(
      `INSERT OR REPLACE INTO account_channel_cursor
        (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      accountId, channelId, opts?.participating ?? 0, readSeq,
      opts?.readMessageId ?? null, opts?.readAt ?? oldIso, opts?.hasUnread ?? 0, opts?.updatedRev ?? 0,
    )
  const extractDeliveryRecipients = () =>
    wsDoPayloads
      .filter((p) => p.url.includes("/broadcast/community/message-delivery"))
      .map(
        (p) =>
          JSON.parse(p.body) as {
            contentUserIds?: string[]
            mentionUserIds?: string[]
            unreadMentionUserIds?: string[]
          },
      )
      .flatMap((p) => [...(p.contentUserIds ?? []), ...(p.mentionUserIds ?? []), ...(p.unreadMentionUserIds ?? [])])

  const defaultWsDoFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = resolveInputUrl(input)
    const body = typeof init?.body === "string" ? init.body : ""
    wsDoCalls.push(url)
    wsDoPayloads.push({ url, body })
    if (slowDoGate) await slowDoGate.promise
    wsDoCompleted += 1
    if (url.includes("/broadcast/community/message-delivery")) return jsonResponse({ failedUserIds: [] })
    return jsonResponse({
      delivered: true,
      attempted: 1,
      sent: 1,
      allowed: true,
      remaining: 99,
      resetAt: Date.now() + 60_000,
    })
  }

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()

    const seedUser = (id: string, name: string, disc: string, ownerId: string | null = null) =>
      execSql(
        `INSERT INTO user (
          id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
        ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
        id, name, ownerId ? `${name}@bots.local` : `${name}@example.com`,
        oldIso, oldIso, disc, ownerId ? 1 : 0, ownerId,
      )
    const seedServerMember = (id: string, srv: string, uid: string, role = "member") =>
      execSql(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)`,
        id, srv, uid, role, oldIso,
      )
    const seedServer = (id: string, name: string, disc: string, owner: string) =>
      execSql(
        `INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, created_at)
         VALUES (?, ?, ?, '', ?, NULL, ?)`,
        id, name, disc, owner, oldIso,
      )
    const seedCategory = (id: string, srv: string, name: string, pos: number, priv: number) =>
      execSql(
        `INSERT INTO community_category (id, server_id, name, position, private) VALUES (?, ?, ?, ?, ?)`,
        id, srv, name, pos, priv,
      )
    const seedMark = (id: string, uid: string, note: string) =>
      execSql(
        `INSERT INTO community_message_mark
          (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
         VALUES (?, ?, 'ch-gen', 'msg-1', ?, 1, ?, ?)`,
        id, uid, note, oldIso, oldIso,
      )
    const seedEvent = (id: string, owner: string, title: string, at: number, msgId: string, chId: string) =>
      execSql(
        `INSERT INTO community_schedule_event (
          id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
          time_zone, recurrence_json, occurrence_count, next_run_at_ms, source_message_id,
          source_channel_id, version, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, '', ?, 30, 'UTC', NULL, 0, ?, ?, ?, 1, ?, ?)`,
        id, owner, owner, title, at, at, msgId, chId, nowMs, nowMs,
      )

    for (const [id, name, disc, ownerId] of [
      ["u-alice", "alice", "1001", null],
      ["u-bob", "bob", "1002", null],
      ["u-outsider", "outsider", "1003", null],
      ["u-sched1", "sched1", "1004", null],
      ["u-sched10", "sched10", "1005", null],
      ["u-resync-cov", "resynccov", "1006", null],
      ["u-sched-refs", "schedrefs", "1007", null],
      ["b-main", "mainbot", "2001", "u-alice"],
      ["b-peer", "peerbot", "2002", "u-alice"],
    ] as const) {
      seedUser(id, name, disc, ownerId)
    }
    for (const [id, token, userId] of [
      ["sess-alice", "tok-alice", "u-alice"],
      ["sess-bob", "tok-bob", "u-bob"],
      ["sess-outsider", "tok-outsider", "u-outsider"],
      ["sess-sched1", "tok-sched1", "u-sched1"],
      ["sess-sched10", "tok-sched10", "u-sched10"],
      ["sess-sched-refs", "tok-schedrefs", "u-sched-refs"],
    ] as const) {
      execSql(
        `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
        id, token, userId, futureIso, oldIso, oldIso,
      )
    }

    seedServer("srv-1", "studio", "0042", "u-alice")
    for (const [id, userId, role] of [
      ["sm-alice", "u-alice", "owner"],
      ["sm-bob", "u-bob", "member"],
      ["sm-main", "b-main", "member"],
      ["sm-peer", "b-peer", "member"],
      ["sm-sched1", "u-sched1", "member"],
      ["sm-sched10", "u-sched10", "member"],
      ["sm-sched-refs", "u-sched-refs", "member"],
    ] as const) {
      seedServerMember(id, "srv-1", userId, role)
    }

    seedCategory("cat-pub", "srv-1", "General", 0, 0)
    seedCategory("cat-priv", "srv-1", "Secret", 1, 1)

    seedChan("ch-gen", "srv-1", "cat-pub", "general", "text", { count: 5, lastAt: nowIso, seq: 4 })
    seedChan("ch-priv", "srv-1", "cat-priv", "secret", "text", { pos: 1, count: 1, lastAt: nowIso })
    seedChan("ch-priv-add", "srv-1", "cat-priv", "invite-only", "text", { pos: 2 })
    seedChannelMember("cm-priv-alice", "ch-priv", "u-alice")
    seedChannelMember("cm-priv-add-alice", "ch-priv-add", "u-alice")

    for (const [id, authorId, content, replyToId, ageMs, seq] of [
      ["msg-1", "u-alice", "Root message 1", null, 5000, 1],
      ["msg-2", "u-bob", "Reply message 2", "msg-1", 4000, 2],
      ["msg-3", "u-alice", "Delete target message", null, 3000, 3],
      ["msg-4", "u-alice", "Latest message 4", null, 2000, 4],
    ] as const) {
      seedMsg(id, "ch-gen", authorId, content, seq, { replyToId, createdAt: new Date(nowMs - ageMs).toISOString() })
    }

    seedChan("ch-thread-1", "srv-1", "cat-pub", "thread-1", "thread", {
      parent: "ch-gen", count: 1, parentMsg: "msg-1", lastAt: nowIso, seq: 1,
    })
    seedMsg("msg-t1", "ch-thread-1", "u-alice", "Inside thread", 1)

    for (let i = 1; i <= 10; i++) {
      const chId = `ch-sched-${i}`
      seedChan(chId, "srv-1", i === 10 ? "cat-priv" : "cat-pub", `sched-ch-${i}`, "text", {
        pos: 10 + i, count: 1, lastAt: nowIso, seq: 1,
      })
      seedMsg(`msg-sched-${i}`, chId, "u-alice", `Schedule source ${i}`, 1)
    }

    seedEvent("ev-s1-1", "u-sched1", "Event 1", nowMs + 60_000, "msg-sched-1", "ch-sched-1")
    for (let i = 1; i <= 10; i++) {
      seedEvent(`ev-s10-${i}`, "u-sched10", `Event ${i}`, nowMs + i * 60_000, `msg-sched-${i}`, `ch-sched-${i}`)
    }

    seedDm(
      "ch-dm-sched-ok",
      ["u-sched-refs", "u-alice"],
      { id: "msg-dm-sched-ok", content: "DM schedule source" },
      { setSeq: true },
    )
    seedDm(
      "ch-dm-sched-blocked",
      ["u-sched-refs", "u-bob"],
      { id: "msg-dm-sched-blocked", content: "Blocked DM source" },
      { setSeq: true },
    )
    seedFriendship("fr-sched-blk", "u-bob", "u-sched-refs", "blocked")

    seedChan("ch-gdm-sched", null, null, "Sched Group", "group_dm", {
      creator: "u-sched-refs", count: 1, lastAt: nowIso, seq: 1,
    })
    seedChannelMember("cm-gdm-sched-1", "ch-gdm-sched", "u-sched-refs")
    seedChannelMember("cm-gdm-sched-2", "ch-gdm-sched", "u-alice")
    seedMsg("msg-gdm-root", "ch-gdm-sched", "u-alice", "Group root", 1, { createdAt: oldIso })
    seedChan("ch-gdm-thread", null, null, "Group thread", "thread", {
      parent: "ch-gdm-sched", creator: "u-sched-refs", count: 1, parentMsg: "msg-gdm-root", lastAt: nowIso, seq: 1,
    })
    seedChannelMember("cm-gdm-th-1", "ch-gdm-thread", "u-sched-refs", "participant")
    seedMsg("msg-gdm-t1", "ch-gdm-thread", "u-alice", "Inside group thread", 1)

    for (const [id, title, offsetMs, msgId, chId] of [
      ["ev-ref-dm-ok", "DM Event", 60_000, "msg-dm-sched-ok", "ch-dm-sched-ok"],
      ["ev-ref-dm-blocked", "Blocked DM Event", 120_000, "msg-dm-sched-blocked", "ch-dm-sched-blocked"],
      ["ev-ref-srv-thread", "Server Thread Event", 180_000, "msg-t1", "ch-thread-1"],
      ["ev-ref-gdm-thread", "Group Thread Event", 240_000, "msg-gdm-t1", "ch-gdm-thread"],
    ] as const) {
      seedEvent(id, "u-sched-refs", title, nowMs + offsetMs, msgId, chId)
    }

    for (const [id, uid, label, host] of [
      ["mach-1", "u-alice", "Mac 1", "host"],
      ["mach-10", "u-bob", "Mac 10", "host10"],
      ["mach-cov", "u-resync-cov", "Mac Cov", "hostcov"],
    ] as const) {
      execSql(
        `INSERT INTO community_machine (
          id, user_id, display_name, hostname, platform, arch, os_release,
          daemon_version, available_runtimes, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
        id, uid, label, host, oldIso, oldIso,
      )
    }

    const seedBotCursors = (botId: string) => {
      upsertCursor(botId, "ch-gen", 4, { readMessageId: "msg-4", readAt: nowIso })
      for (let c = 1; c <= 10; c++) {
        upsertCursor(botId, `ch-sched-${c}`, 1, { readMessageId: `msg-sched-${c}`, readAt: nowIso })
      }
    }
    seedBotBinding("b-main", "mach-1")
    seedMark("mk-main-1", "b-main", "note")
    seedBotCursors("b-main")

    sqlite.exec(`UPDATE product_plan_entitlement SET value_json = '20' WHERE entitlement_key = 'bots.max'`)

    for (let i = 1; i <= 10; i++) {
      const botId = `b-scale-${i}`
      seedUser(botId, `scalebot${i}`, String(3000 + i), "u-bob")
      seedBotBinding(botId, "mach-10")
      seedServerMember(`sm-scale-${i}`, "srv-1", botId)
      seedBotCursors(botId)
      if (i % 2 === 1) seedMark(`mk-scale-${i}`, botId, "pending")
    }

    seedServer("srv-cov", "cov", "0099", "u-resync-cov")
    seedServerMember("sm-cov-owner", "srv-cov", "u-resync-cov", "owner")
    seedServerMember("sm-cov-alice", "srv-cov", "u-alice")
    seedCategory("cat-cov-pub", "srv-cov", "CovGeneral", 0, 0)
    seedChan("ch-cov-all", "srv-cov", "cat-cov-pub", "cov-all", "text", { count: 1, lastAt: nowIso })
    seedChan("ch-cov-mentions", "srv-cov", "cat-cov-pub", "cov-mentions", "text", { pos: 1, count: 1, lastAt: nowIso })
    seedMsg("msg-cov-all", "ch-cov-all", "u-alice", "Unread all-policy msg", 1, {
      createdAt: new Date(nowMs - 1500).toISOString(),
    })
    seedMsg("msg-cov-mention", "ch-cov-mentions", "u-alice", "Unread @mention msg", 1, {
      createdAt: new Date(nowMs - 1000).toISOString(),
    })

    for (const [id, name, disc] of [
      ["b-cov-policy", "covpolicy", "4001"],
      ["b-cov-dm-ok", "covdmok", "4002"],
      ["b-cov-dm-blk-addr", "covdmblka", "4003"],
      ["b-cov-dm-blk-req", "covdmblkr", "4004"],
    ] as const) {
      seedUser(id, name, disc, "u-resync-cov")
      seedBotBinding(id, "mach-cov")
    }

    seedServerMember("sm-cov-policy", "srv-cov", "b-cov-policy")
    execSql(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES (?, ?, NULL, ?, 'mentions')`,
      "ns-cov-mentions", "b-cov-policy", "ch-cov-mentions",
    )
    execSql(
      `INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at)
       VALUES (?, ?, ?, 'mention', 0, ?)`,
      "mn-cov-policy", "msg-cov-mention", "b-cov-policy", new Date(nowMs - 1000).toISOString(),
    )

    seedDm(
      "ch-dm-cov-ok",
      ["b-cov-dm-ok", "u-alice"],
      { id: "msg-dm-cov-ok", content: "Allowed DM unread" },
      { creator: "u-alice" },
    )
    seedDm(
      "ch-dm-cov-blk-addr",
      ["b-cov-dm-blk-addr", "u-bob"],
      { id: "msg-dm-cov-blka", content: "Blocked DM unread (addr)" },
      { creator: "u-bob" },
    )
    seedFriendship("fr-cov-blk-addr", "u-bob", "b-cov-dm-blk-addr", "blocked")
    seedDm(
      "ch-dm-cov-blk-req",
      ["b-cov-dm-blk-req", "u-outsider"],
      { id: "msg-dm-cov-blkr", content: "Blocked DM unread (req)" },
      { creator: "u-outsider" },
    )
    seedFriendship("fr-cov-blk-req", "b-cov-dm-blk-req", "u-outsider", "blocked")

    budgeted = createBudgetedD1(sqlite)
    const sharedDb = createDb(budgeted.d1)
    botBearer = (await queries.communityMachine.mintAgentRunnerKey(sharedDb, {
      userId: "u-alice",
      machineId: "mach-1",
      agentId: "b-main",
    })).runnerKey

    machine1Bearer = "cmk_wave3_machine_1_secret_token_001"
    machine10Bearer = "cmk_wave3_machine_10_secret_token_010"
    machineCovBearer = "cmk_wave3_machine_cov_secret_token_099"
    const hashes = await Promise.all([
      queries.communityMachine.hashCredential(machine1Bearer),
      queries.communityMachine.hashCredential(machine10Bearer),
      queries.communityMachine.hashCredential(machineCovBearer),
    ])
    for (const [id, userId, machineId, hash, doName] of [
      ["cmkid-1", "u-alice", "mach-1", hashes[0]!, "do-mach-1"],
      ["cmkid-10", "u-bob", "mach-10", hashes[1]!, "do-mach-10"],
      ["cmkid-cov", "u-resync-cov", "mach-cov", hashes[2]!, "do-mach-cov"],
    ] as const) {
      execSql(
        `INSERT INTO community_machine_credential
          (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id, userId, machineId, hash, doName, oldIso, nowIso,
      )
    }

    webhookToken = "bwh_wave3_test_token_1234567890"
    await queries.communityBotWebhook.createBotWebhook(sharedDb, {
      ownerUserId: "u-alice",
      botUserId: "b-main",
      name: "Wave3 Test Hook",
      provider: "generic",
      tokenHash: await hashBotWebhookToken(webhookToken),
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
      WS_DO_WORKER: { fetch: vi.fn(defaultWsDoFetch) },
      TASK_QUEUE: {
        sendBatch: vi.fn(async (batch: Array<{ body: unknown }>) => {
          if (slowDoGate) await slowDoGate.promise
          queueBatches.push(batch.map((item) => item.body))
        }),
      },
    } as unknown as ApiEnv
  })

  afterAll(() => sqlite.close())

  beforeEach(() => {
    slowDoGate = null
    queueBatches = []
    resetObservations()
    waitUntilMock.mockClear()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(defaultWsDoFetch)
  })

  it("3B: PUT /channels/:id/read returns 200 before slow DO resolves, completes via waitUntil, and obeys wave budget", async () => {
    await expectDeferredStatus(
      () => humanJson("/channels/ch-gen/read", { lastReadMessageId: "msg-4" }, "tok-alice", undefined, "PUT"),
      200,
      () => expectD1Budget({ maxWaves: 4, maxBurst: 6 }),
    )
  })

  it("3B: PUT /channels/:id/read preserves 403-before-400 precedence for non-member with invalid JSON", async () => {
    await expectStatus(
      callApi("/channels/ch-gen/read", {
        method: "PUT",
        headers: humanHeaders("tok-outsider", { "content-type": "application/json" }),
        body: "{not-json",
      }),
      403,
    )
  })

  it("3B: POST /servers/:id/categories returns 201 before slow DO resolves and completes via waitUntil", async () => {
    const dispatchGate = createDeferred()
    mockBroadcastGateFetch(() => dispatchGate)
    await expectStatus(humanJson("/servers/srv-1/categories", { name: "Wave3 Cat" }), 201)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    dispatchGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: DELETE /messages/:id returns 204 before slow DO resolves and completes via waitUntil", async () => {
    await expectDeferredStatus(() => humanDel("/messages/msg-3"), 204)
  })

  it("3B: POST /channels/:id/members returns 201 before slow DO resolves and completes via waitUntil", async () => {
    await expectDeferredStatus(() => humanJson("/channels/ch-priv-add/members", { userId: "u-bob" }), 201)
  })

  it("3B+3C: POST /webhooks/bot/:token returns 202 queued after durable pending insert before slow DO resolves", async () => {
    let rateLimitDone = false
    const dispatchGate = createDeferred()
    mockBroadcastGateFetch(() => dispatchGate, () => {
      rateLimitDone = true
    })
    const postWebhook = () =>
      sendJson(
        `/api/webhooks/bot/${webhookToken}`,
        { event: "deploy", status: "ok" },
        { "x-alook-delivery": "ext-w3-1" },
      )
    const getInboxRow = (id: string) =>
      sqlite.prepare(`SELECT id, status FROM community_bot_private_inbox WHERE id = ?`)
        .get(id) as { id: string; status: string } | undefined

    const body = await expectJson<{ ok: boolean; queued: boolean; deliveryId: string }>(postWebhook(), 202)
    expect(rateLimitDone).toBe(true)
    expect(body.ok).toBe(true)
    expect(body.queued).toBe(true)
    expect(body.deliveryId).toMatch(/^whd_/)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    expectD1Budget({ maxWaves: 5 })
    expect(getInboxRow(body.deliveryId)).toEqual({ id: body.deliveryId, status: "pending" })

    const waitUntilCountBeforeRetry = waitUntilMock.mock.calls.length
    expect(await expectJson(postWebhook(), 202)).toEqual({ ok: true, queued: true, deliveryId: body.deliveryId })
    expect(waitUntilMock.mock.calls.length).toBe(waitUntilCountBeforeRetry)

    dispatchGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
    expect(getInboxRow(body.deliveryId)?.status).toBe("dispatched")
  })

  it("3C: POST /daemon/enroll-agent collapses user + binding into 1 LEFT JOIN", async () => {
    const body = await expectJson<{ runnerKey: string }>(
      sendJson("/daemon/enroll-agent", { agentId: "b-main" }, { authorization: `Bearer ${machine1Bearer}` }),
    )
    expect(body.runnerKey).toMatch(/^crk_/)
    botBearer = body.runnerKey
    expectD1Budget({ maxWaves: 6, maxBurst: 6 })
  })

  const mutateMark = (extra: Obj = {}, method: "PUT" | "DELETE" = "PUT") =>
    botJson(
      "/messages/resolve/properties",
      { channel: "/studio#0042/general", seq: 2, property: { type: "mark", value: true, ...extra } },
      undefined,
      method,
    )
  const countTaskEvents = (messageId: string) =>
    countRows("SELECT COUNT(*) AS c FROM community_bot_task_event WHERE message_id = ?", messageId)
  const countChannelFollows = (channelId: string) =>
    countRows("SELECT COUNT(*) AS c FROM community_bot_channel_follow WHERE channel_id = ?", channelId)

  it("3C: PUT & DELETE /messages/resolve/properties drop redundant channel reads & post-write getMessageMark", async () => {
    await withDeferredDo(async () => {
      const putBody = await expectJson<{
        type: string
        following: boolean
        changed: boolean
        updatedAt: string | null
      }>(mutateMark({ note: "wave3-check", follow: true }))
      expect(putBody).toMatchObject({ type: "mark", following: true, changed: true })
      expect(putBody.updatedAt).toBeTruthy()
      expectD1Budget({ maxWaves: 8, minBatches: 1, maxBurst: 6 })
    })

    const taskCountBeforeRepeat = countTaskEvents("msg-2")
    expect(taskCountBeforeRepeat).toBeGreaterThanOrEqual(1)
    budgeted.reset()
    const repeatBody = await expectJson<{ changed: boolean }>(mutateMark({ note: "wave3-check", follow: true }))
    expect(repeatBody.changed).toBe(false)
    expectD1Budget({ maxWaves: 5 })
    expect(countTaskEvents("msg-2")).toBe(taskCountBeforeRepeat)
    await flushWaitUntil()

    budgeted.reset()
    await expectStatus(mutateMark({}, "DELETE"), 200)
    expectD1Budget({ maxWaves: 6, minBatches: 1, maxBurst: 6 })
    await flushWaitUntil()
  })

  it("3C: concurrent identical PUT /messages/resolve/properties writes 0 duplicate task events", async () => {
    await expectStatus(mutateMark({ note: "seed-concurrent" }), 200)
    await flushWaitUntil()
    const taskCountBefore = countTaskEvents("msg-2")
    const dupChanged = await Promise.all([
      expectJson<{ changed: boolean }>(mutateMark({ note: "concurrent-note" })),
      expectJson<{ changed: boolean }>(mutateMark({ note: "concurrent-note" })),
    ])
    expect(dupChanged.map((d) => d.changed).filter(Boolean)).toHaveLength(1)
    expect(countTaskEvents("msg-2")).toBe(taskCountBefore + 1)
    await flushWaitUntil()
    await expectStatus(mutateMark({}, "DELETE"), 200)
    await flushWaitUntil()
  })

  it("3C: concurrent hold/clear + note-only PUT leaves 0 phantom channel follow rows", async () => {
    await expectStatus(mutateMark({ note: "before-race" }), 200)
    await flushWaitUntil()
    const origGetId = queries.communityMessage.getMessageIdentityByChannelAndSeq
    const spyRace = vi
      .spyOn(queries.communityMessage, "getMessageIdentityByChannelAndSeq")
      .mockImplementationOnce(async (...args) => {
        const identity = await origGetId(...args)
        execSql(
          `UPDATE community_message_mark SET following = 0, hold = 1
           WHERE user_id = 'b-main' AND channel_id = 'ch-gen'`,
        )
        execSql("DELETE FROM community_bot_channel_follow WHERE bot_id = 'b-main' AND channel_id = 'ch-gen'")
        return identity
      })
    try {
      const raceBody = await expectJson<{ following: boolean; follow: { state: string } }>(
        mutateMark({ note: "race-after-hold" }),
      )
      expect(spyRace).toHaveBeenCalledTimes(1)
      expect(raceBody.following).toBe(false)
      expect(raceBody.follow.state).toBe("unfollowed")
      expect(countChannelFollows("ch-gen")).toBe(0)
      await flushWaitUntil()
    } finally {
      spyRace.mockRestore()
      execSql("UPDATE community_message_mark SET following = 1, hold = 0 WHERE id = 'mk-main-1'")
      await mutateMark({}, "DELETE")
      await flushWaitUntil()
    }
  })

  it("3C: GET /channel-ref reuses batched resolver (2 waves after auth) and preserves 400/403/404 parity", async () => {
    const okBody = await expectJson<{ target: { server: { id: string }; channel: { id: string } } }>(
      humanGet("/channel-ref?ref=%2Fstudio%230042%2Fgeneral"),
    )
    expect(okBody.target.server.id).toBe("srv-1")
    expect(okBody.target.channel.id).toBe("ch-gen")
    expectD1Budget({ maxWaves: 3, maxBurst: 6 })

    const expectRefStatus = (ref: string, status: number, token = "tok-alice") =>
      expectStatus(humanGet(`/channel-ref?ref=${encodeURIComponent(ref)}`, token), status)
    await expectRefStatus("/studio#0042/secret", 404, "tok-bob")

    for (const probeRef of [
      "/studio#0042/secret",
      "/studio#0042/secret/#5",
      "/studio#0042/secret/#7",
      "/studio#0042/secret/#99",
      "/studio#0042/no-such-channel",
    ]) {
      const notifRes = await humanGet(`/users/me/notifications?ref=${encodeURIComponent(probeRef)}`, "tok-bob")
      expect(notifRes.status, probeRef).toBe(404)
    }

    await expectRefStatus("/studio#0042/no-such-channel", 404)
    await expectRefStatus("bad-ref", 400)
  })

  it("3C: GET /messages/:id (human) flattens access + batched context incl. author profile", async () => {
    const body = await expectJson<{ message: { id: string }; profiles: Array<{ id: string }> }>(
      humanGet("/messages/msg-1"),
    )
    expect(body.message.id).toBe("msg-1")
    expect(body.profiles.some((p) => p.id === "u-alice")).toBe(true)
    expectD1Budget({ maxWaves: 4, maxBurst: 6 })
  })

  it("3C: GET /messages/resolve (bot) parallelizes access+message and attachments+toAgentMessage with prefetched channel", async () => {
    const body = await expectJson<{ message: { seq: string; channel: string; content: { text: string } } }>(
      botGet("/messages/resolve?ref=%2Fstudio%230042%2Fgeneral&seq=1"),
    )
    expect(body.message.seq).toBe("#1")
    expect(body.message.channel).toBe("/studio#0042/general")
    expect(body.message.content.text).toBe("Root message 1")
    expectD1Budget({ maxWaves: 5, maxBurst: 6 })
  })

  it("3C: POST /channels/resolve/messages (bot reply) batches preflight, skips post-write re-reads, and defers fanout to waitUntil", async () => {
    execSql(
      `INSERT INTO community_push_device (
        id, user_id, installation_id, platform, provider_environment,
        provider_token_encrypted, provider_token_hash, last_seen_at, created_at, updated_at
      ) VALUES ('cpd-alice-1', 'u-alice', 'inst-alice-1', 'ios', 'production', 'enc-tok', ?, ?, ?, ?)`,
      "a".repeat(64), oldIso, oldIso, oldIso,
    )
    const replyOpts = {
      replyToSeq: 1,
      seq: 4,
      nonce: "w3-bot-reply-nonce-1",
    }
    await withDeferredDo(async () => {
      const body = await expectJson<BotSendBody>(
        sendBotText("/studio#0042/general", "Wave 3 bot reply", {
          ...replyOpts,
          ackCursors: [{ channel: "/studio#0042/general", seq: 4 }],
        }),
      )
      expect(queueBatches).toHaveLength(0)
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/studio#0042/general")
      expect(body.message.sender).toBe("@mainbot#2001")
      expect(body.message.content.replyTo).toEqual({ seq: "#1", sender: "@alice#1001" })
      expect(body.ackApplied).toEqual([expect.objectContaining({ channel: "/studio#0042/general", seq: 4 })])
      expectD1Budget({ minBatches: 2, maxWaves: 9, maxRpcs: 11, maxBurst: 6 })
      expect(budgeted.counters.sqlLog.filter((s) => isStandaloneSelectFrom(s, "community_server"))).toHaveLength(1)
      expectNoStandaloneSelect(budgeted.counters.sqlLog, "community_mention", "community_category")
    }, () => delWhere("community_push_device", "id", "cpd-alice-1"))
    expect(wsDoCalls.some((u) => u.includes("/broadcast/community/message-delivery"))).toBe(true)
    expect(queueBatches.flat().some((task) => (task as { kind?: string }).kind === "mobile-push")).toBe(true)

    const replayBody = await expectJson<BotSendBody>(sendBotText("/studio#0042/general", "Wave 3 bot reply", replyOpts))
    expect(replayBody.state).toBe("sent")
    expect(replayBody.deduped).toBe(true)
  })

  it("3C: POST /channels/resolve/messages with localMachineId + mention returns localWakes synchronously and defers WS/wake fanout", async () => {
    seedBotBinding("b-peer", "mach-1", true)
    const latestSeq = getLatestSeq("ch-gen")
    await withDeferredDo(async () => {
      const body = await expectJson<BotSendBody>(
        sendBotText("/studio#0042/general", "Hey @peerbot#2002 please check", {
          seq: latestSeq,
          nonce: "w3-bot-local-wake-1",
          extra: { [LOCAL_MACHINE_ID_HEADER]: "mach-1" },
        }),
      )
      expect(body.state).toBe("sent")
      expect(body.localWakes?.some((w) => w.type === "agent:wake" && w.agentId === "b-peer")).toBe(true)
      expectD1Budget({ minBatches: 2, maxWaves: 8 })
      expectNoStandaloneSelect(budgeted.counters.sqlLog, "community_mention", "community_category")
      expect(budgeted.counters.sqlLog.filter((s) => isStandaloneSelectFrom(s, "community_server"))).toHaveLength(1)
    }, () => delWhere("community_bot_binding", "user_id", "b-peer"), false)
  })

  it("3C: POST /channels/resolve/messages thread reply defers auto-join CHANNEL_MEMBERSHIP_CHANGE & dispatch fanout to waitUntil and preserves private-category visibility", async () => {
    await withDeferredDo(async () => {
      const body = await expectJson<BotSendBody>(
        sendBotText("/studio#0042/general/#1", "Wave 3 thread reply", { seq: 1, nonce: "w3-bot-thread-1" }),
      )
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/studio#0042/general/#1")
      expectD1Budget({ minBatches: 1, maxWaves: 4 })
    })
    const membershipEvents = wsDoPayloads
      .filter((p) => p.body.includes(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE))
      .map((p) => JSON.parse(p.body) as { message?: Obj; event?: Obj })
    expect(membershipEvents.length).toBeGreaterThanOrEqual(1)
    expect(
      membershipEvents.some((payload) => {
        const evt = (payload.message ?? payload.event ?? payload) as Obj
        return (
          evt.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE
          && evt.relation === "notify"
          && evt.present === true
          && evt.serverId === "srv-1"
          && evt.channelId === "ch-thread-1"
          && evt.userId === "b-main"
        )
      }),
    ).toBe(true)

    seedChannelMember("cm-priv-bmain", "ch-priv", "b-main", "access", { hasUnread: 0, ignore: true })
    seedMsg("msg-priv-1", "ch-priv", "u-alice", "Secret opener", 1, { createdAt: oldIso, ignore: true })
    setChannelSeq("ch-priv", 1)
    seedChan("ch-priv-thread", "srv-1", "cat-priv", "priv-thread", "thread", {
      parent: "ch-priv", count: 1, parentMsg: "msg-priv-1", lastAt: oldIso, ignore: true, seq: 1,
    })
    seedMsg("msg-priv-t1", "ch-priv-thread", "u-alice", "Inside secret thread", 1, { createdAt: oldIso, ignore: true })

    try {
      resetObservations()
      await expectStatus(
        sendBotText("/studio#0042/secret", "Private ping @alice#1001 and @bob#1002", {
          seq: 1,
          nonce: "w3-priv-channel-vis-1",
        }),
        200,
      )
      const privSyncSql = [...budgeted.counters.sqlLog]
      await flushWaitUntil()

      expectNoStandaloneSelect(privSyncSql, "community_category")
      const privMentions = sqlite
        .prepare(
          `SELECT m.user_id FROM community_mention m
           INNER JOIN community_message msg ON msg.id = m.message_id
           WHERE msg.client_nonce = 'w3-priv-channel-vis-1'`,
        )
        .all() as Array<{ user_id: string }>
      expect(privMentions.map((r) => r.user_id)).toEqual(["u-alice"])

      const expectPrivateRecipients = () => {
        const recipients = extractDeliveryRecipients()
        expect(recipients).toContain("u-alice")
        expect(recipients).not.toContain("u-bob")
      }
      expectPrivateRecipients()

      wsDoPayloads = []
      waitUntilPromises.length = 0
      await expectStatus(
        sendBotText("/studio#0042/secret/#1", "Secret thread reply @alice#1001 @bob#1002", {
          seq: 1,
          nonce: "w3-priv-thread-vis-1",
        }),
        200,
      )
      await flushWaitUntil()

      expectPrivateRecipients()
      expect(
        wsDoPayloads.some(
          (p) => p.body.includes(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE) && p.body.includes("ch-priv-thread"),
        ),
      ).toBe(true)

      const gdmThreadAccess = await requireMessageSurfaceAccess(createDb(budgeted.d1), "ch-gdm-thread", "u-alice")
      expect(gdmThreadAccess.ok).toBe(true)
      if (gdmThreadAccess.ok && gdmThreadAccess.value.surface === "channel") {
        expect(gdmThreadAccess.value.isPrivate).toBe(true)
      } else {
        throw new Error("expected channel surface for group DM side thread")
      }
    } finally {
      delWhere("community_channel", "id", "ch-priv-thread")
      delWhere("community_message", "id", "msg-priv-1")
      delWhere("community_message", "client_nonce", "w3-priv-channel-vis-1")
      delWhere("community_channel_member", "id", "cm-priv-bmain")
    }
  })

  it("3C: DM send does not leak sender canonicalRef into recipient wakes", async () => {
    seedFriendship("fr-bots-dm", "b-main", "b-peer", "accepted", null, true)
    seedBotBinding("b-peer", "mach-1", true)
    seedDm("ch-dm-bots", ["b-main", "b-peer"], undefined, { hasUnread: 0, ignore: true, setSeq: true })
    const listDmIds = () =>
      (sqlite.prepare(`SELECT id FROM community_channel WHERE type = 'dm'`).all() as Array<{ id: string }>)
        .map((r) => r.id)
    const existingDmIds = new Set(listDmIds())
    try {
      const body = await expectJson<BotSendBody>(
        sendBotText("/.dm/peerbot#2002", "Direct ping to peerbot", {
          seq: 0,
          nonce: "w3-dm-ref-perspective-1",
          extra: { [LOCAL_MACHINE_ID_HEADER]: "mach-1" },
        }),
      )
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/.dm/peerbot#2002")
      const peerWake = body.localWakes?.find((w) => w.type === "agent:wake" && w.agentId === "b-peer")
      expect(peerWake?.unreadNotice?.channel).toBe("/.dm/mainbot#2001")
      await flushWaitUntil()
    } finally {
      const extraDmIds = listDmIds().filter((id) => !existingDmIds.has(id))
      delWhere("community_channel", "id", "ch-dm-bots", ...extraDmIds)
      delWhere("community_bot_binding", "user_id", "b-peer")
      delWhere("community_friendship", "id", "fr-bots-dm")
    }
  })

  it("3C: POST /channels/:id/messages gives 429 priority on early exits and short-circuits heavy reads when already rate-limited", async () => {
    seedMsg("msg-rl-replay", "ch-gen", "u-alice", "Already sent", 99, {
      createdAt: oldIso,
      nonce: "w3-rl-replay-nonce",
      ignore: true,
    })

    let retryAfter = 19
    mockRateLimitFetch(() => jsonResponse({ allowed: false, retryAfterSec: retryAfter }))

    try {
      const earlyExitCases: Array<[string, Obj, string?]> = [
        ["ch-nonexistent", { content: "Hello" }],
        ["ch-priv", { content: "Hello" }, "tok-bob"],
        ["ch-gen", { content: "Already sent", nonce: "w3-rl-replay-nonce" }],
        ["ch-gen", { content: "Answer", replyToId: "msg-missing", preserveReadState: true }],
        ["ch-gen", { content: "   " }],
      ]
      for (const [channelId, payload, token] of earlyExitCases) {
        expectRateLimited(await postChannelMsg(channelId, payload, token), 19)
      }

      // 6) Short-circuit Wave 1 (@everyone listMemberUserIds) + Wave 2 filters when rate limit already rejected
      retryAfter = 23
      budgeted.reset()
      const listMembersSpy = vi.spyOn(queries.communityMember, "listMemberUserIds")
      const filterVisibleSpy = vi.spyOn(queries.communityChannel, "filterChannelVisibleUserIds")
      try {
        const everyoneRes = await postChannelMsg("ch-gen", {
          content: "@everyone @bob#1002",
          mentionType: "everyone",
          replyToId: "msg-1",
          nonce: "w3-rl-shortcircuit-wave1",
        })
        expectRateLimited(everyoneRes, 23)
        expect(listMembersSpy).not.toHaveBeenCalled()
        expect(filterVisibleSpy).not.toHaveBeenCalled()
        expectNoMessageInsert()
      } finally {
        listMembersSpy.mockRestore()
        filterVisibleSpy.mockRestore()
      }

      // 7) Short-circuit Wave 2 filters when rate limit rejects during Wave 1
      retryAfter = 29
      budgeted.reset()
      const rateGate = createDeferred()
      const wave1Started = createDeferred()
      const wave1Resume = createDeferred()
      const origFindByHandles = queries.communityMember.findServerMembersByHandles
      const findHandlesSpy = vi
        .spyOn(queries.communityMember, "findServerMembersByHandles")
        .mockImplementation(async (...args) => {
          wave1Started.resolve()
          await wave1Resume.promise
          return origFindByHandles(...args)
        })
      const filterVisibleSpy2 = vi.spyOn(queries.communityChannel, "filterChannelVisibleUserIds")
      mockRateLimitFetch(async () => {
        await rateGate.promise
        return jsonResponse({ allowed: false, retryAfterSec: 29 })
      })
      try {
        const wave2Promise = postChannelMsg("ch-gen", {
          content: "Wave 2 skip @bob#1002",
          replyToId: "msg-1",
          nonce: "w3-rl-shortcircuit-wave2",
        })
        await wave1Started.promise
        rateGate.resolve()
        await new Promise((resolve) => setTimeout(resolve, 10))
        wave1Resume.resolve()
        expectRateLimited(await wave2Promise, 29)
        expect(findHandlesSpy).toHaveBeenCalledTimes(1)
        expect(filterVisibleSpy2).not.toHaveBeenCalled()
        expectNoMessageInsert()
      } finally {
        rateGate.resolve()
        wave1Resume.resolve()
        findHandlesSpy.mockRestore()
        filterVisibleSpy2.mockRestore()
      }
    } finally {
      delWhere("community_message", "id", "msg-rl-replay")
    }
  })

  it("3C: POST /channels/:id/messages overlaps /rate-limit/check with read-only prechecks and enforces 429 before any D1 write", async () => {
    const rateCalled = createDeferred()
    const rateGate = createDeferred()
    let rateAllowed = false
    let rateCallCount = 0
    mockRateLimitFetch(async (url) => {
      wsDoCalls.push(url)
      wsDoPayloads.push({ url, body: "" })
      rateCallCount += 1
      rateCalled.resolve()
      await rateGate.promise
      return jsonResponse(
        rateAllowed
          ? { allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }
          : { allowed: false, retryAfterSec: 17 },
      )
    })

    const countGenMessages = () =>
      countRows("SELECT COUNT(*) AS c FROM community_message WHERE channel_id = ?", "ch-gen")
    const countBefore = countGenMessages()

    try {
      const limitedPromise = postChannelMsg("ch-gen", {
        content: "Rate-limited reply to @bob#1002",
        replyToId: "msg-1",
        nonce: "w3-human-rl-429",
      })

      await rateCalled.promise
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(rateCallCount).toBe(1)
      expect(budgeted.counters.d1Queries).toBeGreaterThanOrEqual(5)
      expectNoMessageInsert()

      rateGate.resolve()
      expectRateLimited(await limitedPromise, 17)
      expect(countGenMessages()).toBe(countBefore)
    } finally {
      rateGate.resolve()
    }

    resetObservations()
    waitUntilMock.mockClear()
    rateAllowed = true
    await withDeferredDo(async () => {
      await expectStatus(
        postChannelMsg("ch-gen", {
          content: "Wave 3 human reply @bob#1002",
          replyToId: "msg-1",
          nonce: "w3-human-ok-201",
        }),
        201,
      )
      expectD1Budget({ maxWaves: 10, maxBurst: 6 })
      expectNoStandaloneSelect(budgeted.counters.sqlLog, "community_mention", "community_category")
    })
  })

  it("3C O(1) scaling: GET /schedule/events uses identical O(1) D1 waves & RPCs for N=1 vs N=10 distinct channels", async () => {
    const r1 = await measureJson<{ events: ScheduleEventItem[] }>(() => humanGet("/schedule/events", "tok-sched1"))
    expect(r1.body.events).toHaveLength(1)
    expect(r1.body.events[0]?.sourceMessage.status).toBe("accessible")
    expect(r1.body.events[0]?.sourceMessage.ref).toBe("/studio#0042/sched-ch-1#1")

    const r10 = await measureJson<{ events: ScheduleEventItem[] }>(() => humanGet("/schedule/events", "tok-sched10"))
    expect(r10.body.events).toHaveLength(10)
    const accessible = r10.body.events.filter((e) => e.sourceMessage.status === "accessible")
    const inaccessible = r10.body.events.filter((e) => e.sourceMessage.status === "inaccessible")
    expect(accessible).toHaveLength(9)
    expect(inaccessible).toHaveLength(1)
    expect(inaccessible[0]?.id).toBe("ev-s10-10")
    expect(accessible.some((e) => e.sourceMessage.ref === "/studio#0042/sched-ch-9#1")).toBe(true)
    expect(r10.waves).toBe(r1.waves)
    expect(r10.rpcs).toBe(r1.rpcs)
    expectD1Budget({ maxWaves: 5, maxBurst: 6 })
  })

  it("3C O(1) scaling: POST /daemon/resync-wakes uses identical O(1) D1 waves for N=1 vs N=10 bots", async () => {
    execSql(`UPDATE account_channel_cursor SET read_seq = ? WHERE channel_id = 'ch-gen'`, getLatestSeq("ch-gen"))

    const r1 = await measureJson<ResyncWakesBody>(() => machinePost("/daemon/resync-wakes", machine1Bearer))
    expect(r1.body.markedBotIds).toEqual(["b-main"])

    const r10 = await measureJson<ResyncWakesBody>(() => machinePost("/daemon/resync-wakes", machine10Bearer))
    expect(r10.body.markedBotIds).toHaveLength(5)
    expect(r10.body.markedBotIds).toEqual(["b-scale-1", "b-scale-3", "b-scale-5", "b-scale-7", "b-scale-9"])
    expect(r10.waves).toBe(r1.waves)
    expect(r10.rpcs).toBe(r1.rpcs)
    expectD1Budget({ maxWaves: 7, maxBurst: 6 })
  })

  it("3C coverage: POST /daemon/resync-wakes wakes all+mentions & allowed 1:1 DM unread while suppressing blocked 1:1 DMs", async () => {
    resetObservations()
    const body = await expectJson<ResyncWakesBody>(machinePost("/daemon/resync-wakes", machineCovBearer))
    expect(body.attempted).toBe(2)
    expect(body.markedBotIds).toEqual([])
    const wakeForwards = wsDoPayloads.filter((p) => p.url.includes("/forward-agent-wake"))
    expect(wakeForwards).toHaveLength(1)
    expect(wakeForwards[0]!.url).toContain("/forward-agent-wake-batch")
    const wokenBots = wakeForwards
      .flatMap((p) => {
        const parsed = JSON.parse(p.body) as {
          commands?: Array<{ botUserId?: string; agentId?: string }>
          botUserId?: string
          agentId?: string
        }
        const items = Array.isArray(parsed.commands) ? parsed.commands : [parsed]
        return items.map((item) => item.agentId ?? item.botUserId ?? "")
      })
      .sort()
    expect(wokenBots).toEqual(["b-cov-dm-ok", "b-cov-policy"])
    expectD1Budget({ maxBurst: 6 })
  })

  it("Layer 5 P1 & A-P0-2: POST /daemon/resync-wakes prioritizes older unread 1:1 DM and reply over newer ambient chatter, and filters archived unreads without suppressing markedBotIds", async () => {
    const bearer = "cmk_wave3_resync_p1_secret_token_777"
    const credHash = await queries.communityMachine.hashCredential(bearer)
    const olderIso = new Date(nowMs - 60_000).toISOString()
    const newerIso = new Date(nowMs + 5_000).toISOString()

    const insertUser = (id: string, name: string, disc: string, ownerId: string | null = null) =>
      execSql(
        `INSERT INTO user (
          id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt
        ) VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
        id, name, ownerId ? `${name}@bots.local` : `${name}@example.com`,
        oldIso, oldIso, disc, ownerId ? 1 : 0, ownerId,
      )
    const insertMember = (id: string, srv: string, uid: string, role = "member") =>
      execSql(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, ?, ?)`,
        id, srv, uid, role, oldIso,
      )

    insertUser("u-resync-p1", "resyncp1", "5100")
    execSql(
      `INSERT INTO community_machine (
        id, user_id, display_name, hostname, platform, arch, os_release,
        daemon_version, available_runtimes, status, created_at, updated_at
      ) VALUES ('mach-p1', 'u-resync-p1', 'Mac P1', 'hostp1', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
      oldIso, oldIso,
    )
    execSql(
      `INSERT INTO community_machine_credential
        (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES ('cmkid-p1', 'u-resync-p1', 'mach-p1', ?, 'do-mach-p1', ?, ?)`,
      credHash, oldIso, nowIso,
    )
    execSql(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, created_at)
       VALUES ('srv-p1', 'p1srv', '0199', '', 'u-resync-p1', NULL, ?)`,
      oldIso,
    )
    insertMember("sm-p1-owner", "srv-p1", "u-resync-p1", "owner")
    insertMember("sm-p1-alice", "srv-p1", "u-alice")
    execSql(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat-p1', 'srv-p1', 'P1Cat', 0, 0)`,
    )
    seedChan("ch-p1-all", "srv-p1", "cat-p1", "p1-all", "text", { count: 1, lastAt: newerIso, seq: 1 })
    seedChan("ch-p1-reply", "srv-p1", "cat-p1", "p1-reply", "text", { pos: 1, count: 1, lastAt: olderIso, seq: 1 })
    seedChan("ch-p1-arch", "srv-p1", "cat-p1", "p1-arch", "text", { pos: 2, count: 1, lastAt: newerIso, seq: 1 })
    execSql(`UPDATE community_channel SET archived = 1 WHERE id = 'ch-p1-arch'`)

    seedMsg("msg-p1-all", "ch-p1-all", "u-alice", "Newer ambient chatter", 1, { createdAt: newerIso })
    seedMsg("msg-p1-reply", "ch-p1-reply", "u-alice", "Older direct reply", 1, { createdAt: olderIso })
    seedMsg("msg-p1-arch", "ch-p1-arch", "u-alice", "Archived unread noise", 1, { createdAt: newerIso })
    seedChan("th-p1-under-arch", "srv-p1", null, "p1-child-of-arch", "thread", {
      parent: "ch-p1-arch", parentMsg: "msg-p1-arch", count: 1, lastAt: newerIso, seq: 1,
    })
    seedMsg("msg-p1-child-arch", "th-p1-under-arch", "u-alice", "@p1arch#5103 orphan", 1, { createdAt: newerIso })

    for (const [id, name, disc] of [
      ["b-p1-dm", "p1dm", "5101"],
      ["b-p1-reply", "p1reply", "5102"],
      ["b-p1-arch", "p1arch", "5103"],
    ] as const) {
      insertUser(id, name, disc, "u-resync-p1")
      seedBotBinding(id, "mach-p1")
      insertMember(`sm-p1-${id}`, "srv-p1", id)
    }

    // b-p1-dm: older unread 1:1 DM + newer ambient all-channel msg (also unread) -> DM must win with direct: true!
    seedChan("ch-dm-p1", null, null, null, "dm", { creator: "u-alice", count: 1, lastAt: olderIso, seq: 1 })
    seedChannelMember("cm-dm-p1-1", "ch-dm-p1", "b-p1-dm", "access")
    seedChannelMember("cm-dm-p1-2", "ch-dm-p1", "u-alice", "access")
    seedMsg("msg-dm-p1", "ch-dm-p1", "u-alice", "Older owner DM", 1, { createdAt: olderIso })

    // b-p1-reply: older unread kind='reply' mention + newer ambient all-channel msg + newer mention in child thread
    // under archived parent -> active reply MUST win with direct: true (child of archived parent MUST be ignored)!
    execSql(
      `INSERT INTO community_mention (id, message_id, channel_id, message_seq, user_id, kind, read, created_at)
       VALUES ('mn-p1-reply', 'msg-p1-reply', 'ch-p1-reply', 1, 'b-p1-reply', 'reply', 0, ?),
              ('mn-p1-reply-arch', 'msg-p1-child-arch', 'th-p1-under-arch', 1, 'b-p1-reply', 'mention', 0, ?)`,
      olderIso, newerIso,
    )
    upsertCursor("b-p1-reply", "th-p1-under-arch", 0, { participating: 1, hasUnread: 1 })

    // b-p1-arch: caught up on active channels, unread ONLY in archived channel + child thread under archived parent!
    upsertCursor("b-p1-arch", "ch-p1-all", 1, { readMessageId: "msg-p1-all", readAt: newerIso })
    upsertCursor("b-p1-arch", "ch-p1-reply", 1, { readMessageId: "msg-p1-reply", readAt: newerIso })
    upsertCursor("b-p1-arch", "th-p1-under-arch", 0, { participating: 1, hasUnread: 1 })
    execSql(
      `INSERT INTO community_mention (id, message_id, channel_id, message_seq, user_id, kind, read, created_at)
       VALUES ('mn-p1-child-arch', 'msg-p1-child-arch', 'th-p1-under-arch', 1, 'b-p1-arch', 'mention', 0, ?)`,
      newerIso,
    )
    execSql(
      `INSERT INTO community_message_mark
        (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
       VALUES ('mk-p1-arch', 'b-p1-arch', 'ch-p1-all', 'msg-p1-all', 'pending', 1, ?, ?)`,
      nowIso, nowIso,
    )

    resetObservations()
    const body = await expectJson<ResyncWakesBody>(machinePost("/daemon/resync-wakes", bearer))
    expect(body.attempted).toBe(2)
    expect(body.markedBotIds).toEqual(["b-p1-arch"])

    const wakes = wsDoPayloads
      .filter((p) => p.url.includes("/forward-agent-wake"))
      .flatMap((p) => {
        const parsed = JSON.parse(p.body) as {
          commands?: Array<{ agentId?: string; unreadNotice?: { channel?: string; direct?: boolean } }>
        }
        return parsed.commands ?? []
      })
    const byBot = new Map(wakes.map((w) => [w.agentId, w.unreadNotice]))
    expect(byBot.get("b-p1-dm")).toMatchObject({ channel: "/.dm/alice#1001", direct: true })
    expect(byBot.get("b-p1-reply")).toMatchObject({ channel: "/p1srv#0199/p1-reply", direct: true })
    expect(byBot.has("b-p1-arch")).toBe(false)
    expectD1Budget({ maxBurst: 6 })
  })

  it("3C coverage: GET /schedule/events resolves DM, blocked-DM, server-thread, group-DM-thread, and extra-server fallback refs", async () => {
    budgeted.reset()
    const body = await expectJson<{ events: ScheduleEventItem[] }>(humanGet("/schedule/events", "tok-schedrefs"))
    const byId = new Map(body.events.map((e) => [e.id, e.sourceMessage]))
    const expectSrc = (id: string, status: string, ref: string | null) =>
      expect(byId.get(id)).toEqual(expect.objectContaining({ status, ref }))
    expectSrc("ev-ref-dm-ok", "accessible", "/.dm/alice#1001#1")
    expectSrc("ev-ref-dm-blocked", "inaccessible", null)
    expectSrc("ev-ref-srv-thread", "accessible", "/studio#0042/general/#1#1")
    expectSrc("ev-ref-gdm-thread", "accessible", "/.group/ch-gdm-sched/#1#1")
    expectD1Budget({ maxWaves: 6, maxBurst: 6 })

    const db = createDb(budgeted.d1)
    const fallbackRefs = await queries.communityBatchReads.resolveChannelRefsBatch(db, "u-alice", [{
      id: "ch-thread-null-srv",
      name: null,
      type: "thread",
      serverId: null,
      parentChannelId: "ch-gen",
      parentMessageId: "msg-1",
    }])
    expect(fallbackRefs.get("ch-thread-null-srv")).toBe("/studio#0042/general/#1")

    const dmPeers = await queries.communityDm.listOtherDmAccessMembers(db, "u-sched-refs", ["ch-dm-sched-ok"])
    expect(dmPeers).toEqual([{ channelId: "ch-dm-sched-ok", userId: "u-alice" }])
  })

  it("WAE Wave 2: Desktop human send with localMachineId scopes localWakes via SSOT (0-bot fast path, private/override/unattended exclusions) and defers broadcast", async () => {
    let broadcastGate = createDeferred()
    mockBroadcastGateFetch(() => broadcastGate)
    const localHeaders = { [LOCAL_MACHINE_ID_HEADER]: "mach-1" }
    const syncCursors = (channelId: string, mainOpts?: Parameters<typeof upsertCursor>[3]) => {
      const seq = getLatestSeq(channelId)
      upsertCursor("b-main", channelId, seq, mainOpts)
      upsertCursor("b-peer", channelId, seq)
    }
    const sendDesktopAndCheck = async (
      channelId: string,
      content: string,
      nonce: string,
      maxRpcs: number,
      maxWaves: number,
    ) => {
      budgeted.reset()
      wsDoCompleted = 0
      const res = await postChannelMsg(channelId, { content, nonce }, "tok-alice", localHeaders)
      const { d1Rpcs: syncRpcs, d1Waves: syncWaves } = budgeted.counters
      expect(res.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      const body = (await res.json()) as { localWakes?: Array<{ agentId: string }> }
      expect(syncRpcs).toBeLessThanOrEqual(maxRpcs)
      expect(syncWaves).toBeLessThanOrEqual(maxWaves)
      return body
    }

    // 1) 0-local-bot fast path
    execSql(`UPDATE community_bot_binding SET is_active = 0 WHERE machine_id = 'mach-1'`)
    try {
      const emptyBody = await sendDesktopAndCheck("ch-gen", "Desktop 0 local bots", "w2-desktop-empty-1", 7, 5)
      expect(emptyBody.localWakes).toBeUndefined()
    } finally {
      execSql(`UPDATE community_bot_binding SET is_active = 1 WHERE machine_id = 'mach-1'`)
    }

    // 2) Co-located local bots: notification override ('nothing') & private non-member / unattended exclusion
    seedBotBinding("b-peer", "mach-1", true)
    execSql(
      `INSERT OR REPLACE INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES ('ns-w2-mute-bpeer', 'b-peer', NULL, 'ch-gen', 'nothing')`,
    )
    syncCursors("ch-gen")
    try {
      const wakeBody = await sendDesktopAndCheck("ch-gen", "Desktop send with local bots", "w2-desktop-local-1", 8, 6)
      const wokenIds = (wakeBody.localWakes ?? []).map((w) => w.agentId)
      expect(wokenIds).toContain("b-main")
      expect(wokenIds).not.toContain("b-peer")

      // 3) Private channel
      seedChannelMember("cm-w2-priv-bmain", "ch-priv", "b-main", "access", { hasUnread: 0, ignore: true })
      syncCursors("ch-priv")
      const privBody = await sendDesktopAndCheck("ch-priv", "Private desktop ping", "w2-desktop-priv-1", 8, 6)
      expect((privBody.localWakes ?? []).map((w) => w.agentId)).toEqual(["b-main"])

      // 4) Side thread
      broadcastGate.resolve()
      await flushWaitUntil()
      broadcastGate = createDeferred()
      seedChannelMember("cm-w2-th-bmain", "ch-thread-1", "b-main", "notify", {
        source: "spoke",
        hasUnread: 0,
        ignore: true,
      })
      syncCursors("ch-thread-1", { participating: 1 })
      const threadBody = await sendDesktopAndCheck("ch-thread-1", "Thread desktop ping", "w2-desktop-thread-1", 16, 10)
      expect((threadBody.localWakes ?? []).map((w) => w.agentId)).toEqual(["b-main"])
    } finally {
      broadcastGate.resolve()
      await flushWaitUntil()
      delWhere("community_notification_setting", "id", "ns-w2-mute-bpeer")
      delWhere("community_channel_member", "id", "cm-w2-priv-bmain", "cm-w2-th-bmain")
      delWhere("community_bot_binding", "user_id", "b-peer")
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("WAE Wave 2: handleBotSend preserves idempotent nonce replay even when hasUnread === true while skipping preflight on aligned non-reply sends", async () => {
    const startSeq = getLatestSeq("ch-gen")
    upsertCursor("b-main", "ch-gen", startSeq)
    const sendAligned = () =>
      sendBotText("/studio#0042/general", "Aligned bot message without preflight", {
        seq: startSeq,
        nonce: "w2-bot-replay-unread-nonce",
      })

    const { body: firstBody, waves: firstSyncWaves, rpcs: firstSyncRpcs } = await measureJson<BotSendBody>(sendAligned)
    expect(firstBody.state).toBe("sent")
    expect(firstSyncRpcs).toBeLessThanOrEqual(5)
    expect(firstSyncWaves).toBeLessThanOrEqual(5)
    await flushWaitUntil()

    await expectStatus(
      postChannelMsg("ch-gen", { content: "Newer human message creating unread", nonce: "w2-human-unread-1" }),
      201,
    )
    await flushWaitUntil()

    const retryBody = await expectJson<BotSendBody>(sendAligned())
    expect(retryBody.state).toBe("sent")
    expect(retryBody.deduped).toBe(true)
    expect(retryBody.message?.seq).toBe(firstBody.message.seq)
  })

  it("WAE Wave 2: conversation.load & entry=1 collapse reply-target profiles (preserving Hide My Bots), thread refs, and read_pointer anchor (including missing fallback)", async () => {
    const baseMs = Date.now() + 60_000
    const seedReplyPair = (
      chId: string,
      rootId: string,
      rootAuthor: string,
      rootContent: string,
      replyId: string,
      replyContent: string,
    ) => {
      const seq = getLatestSeq(chId) + 1
      seedMsg(rootId, chId, rootAuthor, rootContent, seq, { createdAt: new Date(baseMs).toISOString() })
      seedMsg(replyId, chId, "u-alice", replyContent, seq + 1, {
        replyToId: rootId,
        createdAt: new Date(baseMs + 1000).toISOString(),
      })
      setChannelSeq(chId, seq + 1)
      return seq + 1
    }

    setHideMyBots(["u-bob", "b-scale-1"], 1)
    const replySeq = seedReplyPair(
      "ch-gen",
      "msg-w2-hidden-bot",
      "b-scale-1",
      "Old hidden bot message",
      "msg-w2-reply-ref",
      "See /studio#0042/general/#1",
    )
    const threadRefSpy = vi.spyOn(queries.communityBatchRefReads, "batchResolveThreadChannelsByRootSeqs")
    const loadMsgs = (channelId: string, qs: string) =>
      expectJson<MsgListBody>(humanGet(`/channels/${channelId}/messages?${qs}`))
    try {
      // 1) conversation.load (limit=1 so msg-w2-hidden-bot is ONLY a reply target, not in page items!)
      budgeted.reset()
      const loadBody = await loadMsgs("ch-gen", "limit=1&includeRefs=1")
      expect(loadBody.messages.map((m) => m.id)).toEqual(["msg-w2-reply-ref"])
      const replyAuthorProfile = loadBody.profiles.find((p) => p.id === "b-scale-1")
      expect(replyAuthorProfile).toBeDefined()
      expect(replyAuthorProfile?.kind).toBe("human")
      expect(loadBody.refs?.resolvedRefs).toContainEqual(
        expect.objectContaining({ ref: "/studio#0042/general/#1", status: "ready", channelId: "ch-thread-1" }),
      )
      expect(threadRefSpy).not.toHaveBeenCalled()
      expect(budgeted.counters.d1Rpcs).toBe(5)
      expect(budgeted.counters.d1Batches).toBe(2)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)

      // 1a) POST /messages replying to a hidden bot collapses reply media + reply author profile
      const replyProfilesSpy = vi.spyOn(queries.communityUserProfile, "getResourceProfiles")
      budgeted.reset()
      try {
        const replySendBody = await expectJson<{
          message: { id: string; replyToId: string | null }
          relatedMessages: Array<{ id: string }>
          profiles: Array<{ id: string; kind: string }>
        }>(
          postChannelMsg("ch-gen", {
            content: "Reply to hidden bot",
            replyToId: "msg-w2-hidden-bot",
            nonce: "nonce-w2-reply-collapse",
          }),
          201,
        )
        expect(replySendBody.message.replyToId).toBe("msg-w2-hidden-bot")
        expect(replySendBody.relatedMessages.map((m) => m.id)).toEqual(["msg-w2-hidden-bot"])
        expect(replySendBody.profiles.find((p) => p.id === "b-scale-1")?.kind).toBe("human")
        expect(replyProfilesSpy).not.toHaveBeenCalled()
        expectD1Budget({ maxWaves: 8 })
        delWhere("community_message", "id", replySendBody.message.id)
      } finally {
        replyProfilesSpy.mockRestore()
      }

      // 1b) Visible server bot (hide_my_bots = 0) appearing ONLY as a reply target MUST remain kind === "bot" (P1-1)
      setHideMyBots(["u-bob", "b-scale-1"], 0)
      const visibleBotBody = await loadMsgs("ch-gen", "limit=1")
      expect(visibleBotBody.profiles.find((p) => p.id === "b-scale-1")).toMatchObject({
        id: "b-scale-1",
        kind: "bot",
        ownerUserId: "u-bob",
      })
      setHideMyBots(["u-bob", "b-scale-1"], 1)

      // 1c) Non-server channel (serverId == null, group_dm) reply target folds reply author profile cleanly
      seedReplyPair("ch-gdm-sched", "msg-w2-gdm-root", "b-main", "Group root", "msg-w2-gdm-reply", "Group reply")
      expect((await loadMsgs("ch-gdm-sched", "limit=1")).profiles.some((p) => p.id === "b-main")).toBe(true)
      delWhere("community_message", "id", "msg-w2-gdm-root", "msg-w2-gdm-reply")

      // 2) entry=1 read_pointer mode with valid readMessageId -> skips getMessageInScope & overlaps refs
      upsertCursor("u-alice", "ch-gen", replySeq, { readMessageId: "msg-w2-reply-ref", updatedRev: 1 })
      budgeted.reset()
      const entryValidBody = await loadMsgs("ch-gen", "entry=1&includeRefs=1&limit=10")
      expect(entryValidBody.selection).toEqual({ reason: "read_pointer", anchorMessageId: "msg-w2-reply-ref" })
      expect(entryValidBody.refs?.resolvedRefs).toContainEqual(
        expect.objectContaining({ ref: "/studio#0042/general/#1", status: "ready" }),
      )
      expect(threadRefSpy).not.toHaveBeenCalled()
      expectD1Budget({ maxWaves: 5 })

      // 3) entry=1 read_pointer mode with deleted/missing readMessageId -> falls back gracefully
      execSql(
        `UPDATE account_channel_cursor SET read_message_id = 'msg-does-not-exist'
         WHERE account_id = 'u-alice' AND channel_id = 'ch-gen'`,
      )
      budgeted.reset()
      const entryMissingBody = await loadMsgs("ch-gen", "entry=1&limit=10")
      expect(entryMissingBody.selection).toEqual({ reason: "read_pointer_missing", anchorMessageId: null })
      expect(entryMissingBody.messages.some((m) => m.id === "msg-w2-reply-ref")).toBe(true)
    } finally {
      threadRefSpy.mockRestore()
      delWhere("community_message", "id", "msg-w2-hidden-bot", "msg-w2-reply-ref")
      setHideMyBots(["u-bob", "b-scale-1"], 0)
    }
  })

  it("WAE Wave 2: scheduleDeferredBroadcast runs directly when executionCtx is undefined, and buildLocalMachineWakeCommands handles system/dm/group_dm fast paths", async () => {
    let directRan = false
    await scheduleDeferredBroadcast(undefined, "msg-no-ctx", async () => {
      directRan = true
    })
    expect(directRan).toBe(true)

    const db = createDb(budgeted.d1)
    const baseMsg = {
      id: "msg-fast-1",
      channelId: "ch-gdm-sched",
      authorId: "u-alice",
      content: "hello",
      type: "system",
      mentionType: null,
      replyToId: null,
      embeds: undefined,
      createdAt: nowIso,
      deletedAt: null,
      seq: 1,
      clientNonce: null,
      authorName: "Alice",
      authorImage: null,
      authorAvatarVersion: 0,
      authorOwnerUserId: null,
      authorEmail: "alice@example.com",
    }
    const baseChannel = {
      id: "ch-gdm-sched",
      serverId: null,
      categoryId: null,
      name: "Sched Group",
      type: "group_dm",
      topic: "",
      position: 0,
      parentChannelId: null,
      creatorId: "u-alice",
      messageCount: 1,
      archived: false,
      parentMessageId: null,
      lastMessageAt: nowIso,
      createdAt: oldIso,
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: "all",
      lastSeq: 1,
      lastVisibleSeq: 1,
      defaultThreadAutoArchiveMinutes: null,
      isSystem: false,
    }
    const runWakes = (
      msgId: string,
      msgOverrides?: Partial<typeof baseMsg>,
      chanOverrides?: Partial<typeof baseChannel>,
      dmOtherUserId?: string,
    ) =>
      buildLocalMachineWakeCommands(db, msgId, "mach-1", {
        candidateBotIds: ["b-main"],
        message: { ...baseMsg, ...msgOverrides },
        channel: { ...baseChannel, ...chanOverrides },
        ...(dmOtherUserId ? { dmOtherUserId } : {}),
        attentionIds: [],
      })

    expect(await runWakes("msg-fast-1")).toEqual([])
    expect(
      await runWakes("msg-fast-1", { type: "default", channelId: "ch-dm-1" }, { id: "ch-dm-1", type: "dm" }, "u-bob"),
    ).toEqual([])

    seedChannelMember("cm-gdm-bmain", "ch-gdm-sched", "b-main", "access", { hasUnread: 0, ignore: true })
    upsertCursor("b-main", "ch-gdm-sched", 0, { hasUnread: 1 })
    try {
      const gdmWakes = await runWakes("msg-gdm-root", {
        id: "msg-gdm-root",
        type: "default",
        channelId: "ch-gdm-sched",
        seq: 1,
      })
      expect(gdmWakes).toHaveLength(1)
      expect(JSON.stringify(gdmWakes[0])).toContain("/.group/ch-gdm-sched")
    } finally {
      delWhere("community_channel_member", "id", "cm-gdm-bmain")
    }
  })

  it("WAE Wave 3: forum single-RTT create returns thread + initialReply with 0 getThreadChannelByParentMessage read-backs, idempotent replay, and partial-failure fallback", async () => {
    seedChan("ch-forum-w3", "srv-1", null, "ideas", "forum", { pos: 9 })

    const threadLookupSpy = vi.spyOn(queries.communityChannel, "getThreadChannelByParentMessage")
    const createdThreadIds: string[] = []
    const forumPayload = (content: string, replyContent: string, prefix: string, replyExtra?: Obj) => ({
      content,
      nonce: `${prefix}:opener`,
      initialReply: { content: replyContent, nonce: `${prefix}:reply`, ...replyExtra },
    })
    const postForum = (payload: Obj, extra?: Record<string, string>) =>
      postChannelMsg("ch-forum-w3", payload, "tok-alice", extra)
    const expectPartialThreadFallback = async (payload: Obj) => {
      const body = await expectJson<ForumCreateBody>(postForum(payload), 201)
      createdThreadIds.push(body.threadId)
      expect(body.thread).toMatchObject({ id: body.threadId, parentChannelId: "ch-forum-w3", messageCount: 0 })
      expect(body.initialReply).toBeUndefined()
      await flushWaitUntil()
    }
    try {
      const launchPayload = forumPayload("Launch checklist", "First post body", "w3-forum-1")
      const { body, waves: createSyncWaves, rpcs: createSyncRpcs } = await measureJson<ForumCreateBody>(
        () => postForum(launchPayload),
        201,
      )
      createdThreadIds.push(body.threadId)
      expect(body.thread).toMatchObject({
        id: body.threadId,
        parentChannelId: "ch-forum-w3",
        parentMessageId: body.message.id,
        messageCount: 1,
      })
      expect(body.initialReply?.message).toMatchObject({ channelId: body.threadId, seq: 1, content: "First post body" })
      expect(body.initialReply?.deduped).toBe(false)
      expect(body.initialReply?.profiles.some((p) => p.id === "u-alice")).toBe(true)
      expect(body.thread?.lastMessageAt).toBe(body.initialReply?.message.createdAt)
      expect(threadLookupSpy).not.toHaveBeenCalled()
      expect(createSyncWaves).toBeLessThanOrEqual(7)
      expect(createSyncRpcs).toBeLessThanOrEqual(10)
      await flushWaitUntil()

      const newerActivityAt = "2099-01-01T00:00:00.000Z"
      execSql(`UPDATE community_channel SET last_message_at = ? WHERE id = ?`, newerActivityAt, body.threadId)
      const replayBody = await expectJson<ForumCreateBody>(postForum(launchPayload))
      expect(replayBody.deduped).toBe(true)
      expect(replayBody.threadId).toBe(body.threadId)
      expect(replayBody.thread?.lastMessageAt).toBe(newerActivityAt)
      expect(replayBody.initialReply?.deduped).toBe(true)
      expect(replayBody.initialReply?.message.id).toBe(body.initialReply?.message.id)

      await expectPartialThreadFallback(
        forumPayload("Partial post", "Bad attachment", "w3-forum-partial", { attachments: ["att-does-not-exist"] }),
      )
      await expectStatus(
        postForum(forumPayload("Bad reply nonce", "body", "w3-forum-bad", { nonce: "srv:reserved" })),
        400,
      )

      const noticeChannelSpy = vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel")
      try {
        const wakeBody = await expectJson<ForumCreateBody>(
          postForum(
            forumPayload("Review request", "Please check this @mainbot#2001", "w3-forum-wake"),
            { [LOCAL_MACHINE_ID_HEADER]: "mach-1" },
          ),
          201,
        )
        createdThreadIds.push(wakeBody.threadId)
        expect(wakeBody.initialReply).toBeDefined()
        expect("localWakes" in (wakeBody.initialReply ?? {})).toBe(false)
        const replyWake = (wakeBody.localWakes ?? []).find(
          (w) => w.agentId === "b-main" && w.unreadNotice.channelId === wakeBody.threadId,
        )
        expect(replyWake).toBeDefined()
        expect(replyWake?.unreadNotice.channel).toBe(`/studio#0042/ideas/#${wakeBody.message.seq}`)
        expect(replyWake?.unreadNotice.latestSeq).toBe(1)
        expect(noticeChannelSpy.mock.calls.filter((call) => call[1]?.channelId === wakeBody.threadId)).toHaveLength(0)
        await flushWaitUntil()
      } finally {
        noticeChannelSpy.mockRestore()
      }

      const origCreateMessage = queries.communityMessage.createMessage
      let createMessageCallCount = 0
      const createMsgSpy = vi.spyOn(queries.communityMessage, "createMessage").mockImplementation((...args) => {
        createMessageCallCount += 1
        if (createMessageCallCount === 2) return Promise.reject(new Error("simulated D1 timeout during initialReply"))
        return origCreateMessage(...args)
      })
      const broadcastCallsBefore = wsDoCompleted
      try {
        await expectPartialThreadFallback(
          forumPayload("Opener survives reply throw", "Will throw on insert", "w3-forum-throw"),
        )
        expect(wsDoCompleted).toBeGreaterThan(broadcastCallsBefore)
      } finally {
        createMsgSpy.mockRestore()
      }
    } finally {
      threadLookupSpy.mockRestore()
      for (const tid of createdThreadIds) {
        for (const tbl of ["community_message", "community_channel_member", "account_channel_cursor"]) {
          delWhere(tbl, "channel_id", tid)
        }
        delWhere("community_channel", "id", tid)
      }
      delWhere("community_message", "channel_id", "ch-forum-w3")
      delWhere("community_channel", "id", "ch-forum-w3")
    }
  })

  it("WAE Wave 3: bot POST /channels/resolve/attachments?target=... collapses target authz to single resolveMessageTarget wave while preserving 403/404", async () => {
    const prevBucket = env.COMMUNITY_MEDIA
    const storedObjects = new Map<string, { size: number; sha256: Uint8Array }>()
    env.COMMUNITY_MEDIA = {
      put: vi.fn(async (key: string, body: unknown, opts?: { sha256?: string }) => {
        const size = body instanceof Blob ? body.size : body instanceof Uint8Array ? body.byteLength : 0
        const sha256 = Buffer.from(opts?.sha256 ?? "", "hex")
        storedObjects.set(key, { size, sha256 })
        return { key, size, checksums: { sha256 } }
      }),
      head: vi.fn(async (key: string) => {
        const item = storedObjects.get(key)
        return item ? { key, size: item.size, checksums: { sha256: item.sha256 } } : null
      }),
    } as unknown as R2Bucket
    const uploadAttachment = (target: string, content: string, filename: string) => {
      const form = new FormData()
      form.append("file", new File([content], filename, { type: "text/plain" }))
      return callApi(`/channels/resolve/attachments?target=${encodeURIComponent(target)}`, {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}` },
        body: form,
      })
    }

    try {
      budgeted.reset()
      const body = await expectJson<{ id: string; filename: string }>(
        uploadAttachment("/studio#0042/general", "hello attachment", "note.txt"),
      )
      expect(body.id).toBeTruthy()
      expect(body.filename).toBe("note.txt")
      expectD1Budget({ maxWaves: 4, maxRpcs: 4 })
      delWhere("community_attachment", "id", body.id)

      await expectStatus(uploadAttachment("/studio#0042/secret", "nope", "nope.txt"), 404)

      setHideMyBots(["u-alice", "b-main"], 0)
      seedChan("ch-readonly-bot", "srv-1", "cat-pub", "announcements-ro", "text", { pos: 99, botPerm: "read" })
      try {
        expect(await expectJson(uploadAttachment("/studio#0042/announcements-ro", "nope", "ro.txt"), 403)).toEqual({
          error: "This channel is read-only",
        })
      } finally {
        delWhere("community_channel", "id", "ch-readonly-bot")
        setHideMyBots(["u-alice", "b-main"], 1)
      }
    } finally {
      env.COMMUNITY_MEDIA = prevBucket
    }
  })

  it("2026-12-25 audit: schedule POST/PATCH defer alarm sync, entry=1 prefetches anchors & null read_pointer (0-scan valid rp), and replied Decision Card tracks answered_at", async () => {
    await withSlowDoGate(async () => {
      budgeted.reset()
      const created = await expectJson<{ event: { id: string; title: string } }>(
        botJson("/schedule/events", {
          title: "Daily Audit Check",
          startAt: new Date(nowMs + 3_600_000).toISOString(),
          timeZone: "UTC",
          sourceMessageRef: "/studio#0042/general#1",
        }),
        201,
      )
      expect(created.event.title).toBe("Daily Audit Check")
      expectD1Budget({ maxWaves: 7 })
      expect(wsDoCalls.some((u) => u.includes("/owner-schedule/") && u.includes("/sync-alarm"))).toBe(true)

      budgeted.reset()
      await expectStatus(
        botJson(`/schedule/events/${created.event.id}`, { title: "Daily Audit Updated" }, undefined, "PATCH"),
        200,
      )
      expectD1Budget({ maxWaves: 5 })

      await expectStatus(
        callApi(`/schedule/events/${created.event.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${botBearer}` },
        }),
        204,
      )
    })

    const expectEntryBudget = async (qs: string) => {
      budgeted.reset()
      await expectStatus(humanGet(`/channels/ch-gen/messages?${qs}`), 200)
      expectD1Budget({ maxWaves: 4 })
    }

    execSql(`DELETE FROM account_channel_cursor WHERE account_id = 'u-alice' AND channel_id = 'ch-gen'`)
    await expectEntryBudget("entry=1")

    upsertCursor("u-alice", "ch-gen", 1, { readMessageId: "msg-1", hasUnread: 0 })
    const capturedTailSql: Array<{ sql: string; params: SQLInputValue[] }> = []
    const origPrepare = sqlite.prepare.bind(sqlite)
    sqlite.prepare = ((sqlText: string) => {
      const stmt = origPrepare(sqlText)
      const origAll = stmt.all.bind(stmt)
      stmt.all = ((...params: SQLInputValue[]) => {
        if (sqlText.includes("CASE WHEN NOT EXISTS (SELECT 1 FROM entry_rp_anchor)")) {
          capturedTailSql.push({ sql: sqlText, params })
        }
        return origAll(...params)
      }) as typeof stmt.all
      return stmt
    }) as typeof sqlite.prepare
    try {
      await expectEntryBudget("entry=1")
    } finally {
      sqlite.prepare = origPrepare
    }
    expect(capturedTailSql.length).toBeGreaterThanOrEqual(1)
    const tailBytecode = sqlite
      .prepare(`EXPLAIN ${capturedTailSql[0]!.sql}`)
      .all(...capturedTailSql[0]!.params) as Array<{ opcode: string }>
    const isNullIdx = tailBytecode.findIndex((op) => op.opcode === "IsNull")
    const seekLeIdx = tailBytecode.findIndex((op) => op.opcode === "SeekLE")
    expect(isNullIdx).toBeGreaterThanOrEqual(0)
    expect(seekLeIdx).toBeGreaterThan(isNullIdx)

    await expectEntryBudget("entry=1&anchorSeq=1")

    const qEmbed = JSON.stringify([buildDecisionCardEmbed(
      {
        summary: "Ship PR?",
        questions: [{
          id: "q1",
          question: "Approve?",
          multiSelect: false,
          allowOther: false,
          options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
        }],
      },
      [{ userId: "u-alice", handle: "Alice#1001" }],
    )])
    const qCreated = await queries.communityMessage.createMessage(createDb(budgeted.d1), {
      authorId: "u-bob",
      authorKind: "human",
      channelId: "ch-gen",
      content: "Ship PR? @Alice#1001",
      type: DECISION_CARD_MESSAGE_TYPE,
      embeds: qEmbed,
      questionAssigneeUserIds: ["u-alice"],
    })
    const getQuestionTodo = (messageId: string) =>
      sqlite
        .prepare(
          `SELECT dismissed_at, answered_at FROM community_question_todo
           WHERE user_id = 'u-alice' AND message_id = ?`,
        )
        .get(messageId) as { dismissed_at: string | null; answered_at: string | null }
    const replyBody = await expectJson<{ message: { id: string } }>(
      postChannelMsg("ch-gen", { content: "Approved!", replyToId: qCreated.id, nonce: "nonce-audit-20261225-q-reply" }),
      201,
    )
    const todoAfter = getQuestionTodo(qCreated.id)
    expect(todoAfter.dismissed_at).toBeNull()
    expect(todoAfter.answered_at).not.toBeNull()

    const msgListBody = await expectJson<MsgListBody>(
      humanGet(`/channels/ch-gen/messages?anchor=${encodeURIComponent(qCreated.id)}`),
    )
    const card = msgListBody.messages.find((m) => m.id === qCreated.id)?.embeds?.find((e) => e.kind === "decision_card")
    expect(card?.respondedUserIds).toContain("u-alice")
    expect(card?.viewerDismissed).toBe(false)

    await expectStatus(humanDel(`/messages/${replyBody.message.id}`), 204)
    expect(getQuestionTodo(qCreated.id)).toEqual({ dismissed_at: null, answered_at: null })
    await flushWaitUntil()
  })

  it("Group DM side-thread multi-bot send reuses shared channelRef (0 per-bot D1 lookups) and batches cold localWakes", async () => {
    const now = "2026-12-26T04:00:00.000Z"
    const groupId = "gdmw3001"
    const openerId = "msg-group-dm-opener-w3"
    const threadId = "ch-group-dm-thread-w3"
    const botIds = Array.from({ length: 8 }, (_, i) => `b-scale-${i + 1}`)

    seedChan(groupId, null, null, "Group Chat", "group_dm", {
      creator: "u-bob", count: 1, lastAt: now, createdAt: now, seq: 1,
    })
    seedMsg(openerId, groupId, "u-bob", "Kickoff thread", 1, { createdAt: now })
    seedChan(threadId, null, null, "Side Thread", "thread", {
      parent: groupId, creator: "u-bob", parentMsg: openerId, lastAt: now, createdAt: now, seq: 0,
    })

    const memberOpts = { addedAt: now, hasUnread: 0, ignore: true }
    for (const uid of ["u-bob", "b-main", ...botIds]) {
      seedChannelMember(`cm-acc-${groupId}-${uid}`, groupId, uid, "access", memberOpts)
      seedChannelMember(`cm-not-${threadId}-${uid}`, threadId, uid, "notify", memberOpts)
      upsertCursor(uid, threadId, 0, { participating: 1, updatedRev: 1 })
    }

    const singleSpy = vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel")
    const batchSpy = vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannelsBatch")
    const threadSingleCalls = () => singleSpy.mock.calls.filter((call) => call[1]?.channelId === threadId)
    const expectGroupThreadWakes = (wakes?: Array<{ unreadNotice: { channel: string } }>) => {
      expect(wakes?.length).toBe(8)
      expect(wakes?.every((wake) => wake.unreadNotice.channel === `/.group/${groupId}/#1`)).toBe(true)
    }
    try {
      const mentions = botIds.map((_, i) => `@scalebot${i + 1}#${3001 + i}`).join(" ")
      await expectStatus(
        sendBotText(`/.group/${groupId}/#1`, `Ref ping ${mentions}`, { nonce: "nonce-group-dm-thread-ref-w3" }),
        200,
      )
      await flushWaitUntil()
      expect(threadSingleCalls()).toHaveLength(0)
      expect(batchSpy).toHaveBeenCalledTimes(0)

      const sendBody = await expectJson<{
        message: { id: string; seq: number }
        localWakes?: Array<{ unreadNotice: { channel: string } }>
      }>(
        postChannelMsg(
          threadId,
          { content: `Ping ${mentions} in group thread`, nonce: "nonce-group-dm-thread-w3" },
          "tok-bob",
          { [LOCAL_MACHINE_ID_HEADER]: "mach-10" },
        ),
        201,
      )
      expectGroupThreadWakes(sendBody.localWakes)
      await flushWaitUntil()
      expect(threadSingleCalls()).toHaveLength(0)
      expect(batchSpy).toHaveBeenCalledTimes(2)

      singleSpy.mockClear()
      batchSpy.mockClear()
      expectGroupThreadWakes(await buildLocalMachineWakeCommands(createDb(budgeted.d1), sendBody.message.id, "mach-10"))
      expect(threadSingleCalls()).toHaveLength(0)
      expect(batchSpy).toHaveBeenCalledTimes(1)

      batchSpy.mockRejectedValueOnce(new Error("simulated batch ref lookup failure"))
      expect(await buildLocalMachineWakeCommands(createDb(budgeted.d1), sendBody.message.id, "mach-10")).toEqual([])
    } finally {
      singleSpy.mockRestore()
      batchSpy.mockRestore()
      const tables = ["community_mention", "community_message", "account_channel_cursor", "community_channel_member"]
      for (const tbl of tables) delWhere(tbl, "channel_id", groupId, threadId)
      delWhere("community_channel", "id", threadId, groupId)
    }
  })
})
