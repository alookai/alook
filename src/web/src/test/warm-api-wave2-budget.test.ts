import { createHmac } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, COMMUNITY_INBOX_CONTEXT_HEADER, FORUM_SIDEBAR_ACTIVE_WITHIN } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { prepareNativeD1BatchStatement } from "../../../shared/test/helpers/native-batch-prepare"

const mocks = vi.hoisted(() => ({
  env: null as Env | null,
  auth: null as ReturnType<typeof import("@/lib/auth").createAuth> | null,
  waitUntil: vi.fn(),
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({
    env: mocks.env!,
    ctx: { waitUntil: mocks.waitUntil },
  })),
}))

vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>()
  return {
    ...actual,
    getAuth: (env: Env) => mocks.auth ?? actual.getAuth(env),
  }
})

import { createAuth } from "@/lib/auth"
import { POST as postInboxPull } from "@/app/api/community/users/me/inbox/pull/route"
import { GET as getChannelMessages } from "@/app/api/community/channels/[id]/messages/route"
import { GET as getAttention } from "@/app/api/community/users/me/attention/route"
import { GET as getServerChannels } from "@/app/api/community/servers/[id]/channels/route"
import { GET as getChannelPermissions } from "@/app/api/community/channels/[id]/permissions/route"
import { GET as getChannelTags } from "@/app/api/community/channels/[id]/messages/tags/route"
import { GET as getChannelPins } from "@/app/api/community/channels/[id]/pins/route"
import { GET as getUserMarks } from "@/app/api/community/users/me/marks/route"
import { GET as getChannelMembers } from "@/app/api/community/channels/[id]/members/route"
import { GET as getBots } from "@/app/api/community/bots/route"
import { GET as getMachines } from "@/app/api/community/machines/route"
import { GET as getServers } from "@/app/api/community/servers/route"
import { GET as getForumCounts } from "@/app/api/community/servers/[id]/forum-counts/route"
import { GET as getUserDms } from "@/app/api/community/users/me/dms/route"
import { GET as getChannelThreads } from "@/app/api/community/channels/[id]/threads/route"

const TEST_SECRET = "wave2-budget-gate-secret-364"
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../migrations")

interface Wave2Counters {
  d1Waves: number
  d1Rpcs: number
  d1Queries: number
  maxParallelD1Burst: number
  sqlLog: string[]
}

function createBudgetedD1(sqlite: DatabaseSync) {
  const counters: Wave2Counters = {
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

  const enterAuthOp = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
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
      counters.d1Queries += 1
      counters.sqlLog.push(label)
      return await fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  return { d1, counters, reset, enterAuthOp }
}

async function createBudgetedAuth(
  sqlite: DatabaseSync,
  env: Env,
  budgeted: ReturnType<typeof createBudgetedD1>,
) {
  const auth = createAuth({ ...env, DB: sqlite } as unknown as Env)
  const ctx = await auth.$context
  const adapter = ctx.adapter as unknown as Record<string, ((arg: Record<string, unknown>) => Promise<unknown>) | undefined>
  for (const op of ["findOne", "findMany", "create", "update", "delete", "deleteMany"] as const) {
    const orig = adapter[op]?.bind(adapter)
    if (!orig) continue
    adapter[op] = (arg: Record<string, unknown>) => {
      const model = typeof arg?.model === "string" ? arg.model : "unknown"
      return budgeted.enterAuthOp(`better-auth:${op}:${model}`, () => orig(arg))
    }
  }
  return { auth, ctx }
}

describe("Issue #364 Wave 2 hard D1-wave / RPC / burst budget gates", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: Env
  let sessionCookieName: string
  let runnerKeyBearer: string
  let emptyBotBearer: string

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) =>
    `${sessionCookieName}=${encodeURIComponent(token + "." + createHmac("sha256", TEST_SECRET).update(token).digest("base64"))}`

  const humanHeaders = (token = "tok-alice", extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    [COMMUNITY_CONTRACT_HEADER]: BUSINESS_SCHEMA_VERSION,
    ...extra,
  })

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

    sqlite.exec("BEGIN")
    insertUser.run("alice", "Alice", "alice@w2.test", oldIso, oldIso, "0001", 0, null)
    insertUser.run("bob", "Bob", "bob@w2.test", oldIso, oldIso, "0002", 0, null)
    insertUser.run("carol", "Carol", "carol@w2.test", oldIso, oldIso, "0003", 0, null)
    insertUser.run("blocked-peer", "Blocked", "blocked@w2.test", oldIso, oldIso, "0004", 0, null)
    insertUser.run("outsider", "Outsider", "outsider@w2.test", oldIso, oldIso, "0005", 0, null)
    insertUser.run("bot-1", "BotOne", "bot-1@bot.alook.internal", oldIso, oldIso, "1001", 1, "alice")
    insertUser.run("bot-empty", "BotEmpty", "bot-empty@bot.alook.internal", oldIso, oldIso, "1002", 1, "alice")

    insertSession.run("s-alice", "tok-alice", "alice", futureIso, oldIso, oldIso)
    insertSession.run("s-outsider", "tok-outsider", "outsider", futureIso, oldIso, oldIso)

    // Machines + bot bindings + quota
    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, available_runtimes, last_seen_at, created_at, updated_at)
       VALUES ('m-1', 'alice', 'Mac', 'mac.local', 'darwin', 'arm64', 'online', '[{"id":"claude","status":"healthy"}]', ?, ?, ?)`,
    ).run(nowIso, oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot-1', 'm-1', 'claude', 1, ?), ('bot-empty', 'm-1', 'claude', 1, ?)`,
    ).run(oldIso, oldIso)

    // Server + categories + channels (text + forum + threads)
    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv-1', 'Wave2 Server', '0001', '', 'alice', ?)`,
    ).run(oldIso)
    sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES ('sm-a', 'srv-1', 'alice', 'owner', ?),
              ('sm-b', 'srv-1', 'bob', 'member', ?),
              ('sm-c', 'srv-1', 'carol', 'member', ?),
              ('sm-bot', 'srv-1', 'bot-1', 'member', ?)`,
    ).run(oldIso, oldIso, oldIso, oldIso)

    sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES ('cat-pub', 'srv-1', 'Public', 0, 0)`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
       VALUES ('ch-text', 'srv-1', 'cat-pub', 'general', 'text', '', 0, NULL, 'alice', 25, 0, NULL, ?, ?),
              ('ch-forum', 'srv-1', 'cat-pub', 'ideas', 'forum', '', 1, NULL, 'alice', 3, 0, NULL, ?, ?)`,
    ).run(nowIso, oldIso, nowIso, oldIso)

    // Seed 25 messages in ch-text (with replies, reactions, attachment, pin, mark, mention, thread)
    const insertMsg = sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
    for (let i = 1; i <= 25; i++) {
      const author = i % 2 === 0 ? "bob" : "alice"
      const ts = new Date(nowMs - (30 - i) * 1000).toISOString()
      const replyTo = i > 5 && i % 5 === 0 ? `msg-${i - 1}` : null
      insertMsg.run(`msg-${i}`, author, `Hello message ${i}`, "ch-text", "default", replyTo, null, i, ts)
    }
    sqlite.prepare(`INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('ch-text', 25)`).run()

    // Attachment + reactions + pin + mark + mention
    sqlite.prepare(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, created_at)
       VALUES ('att-1', 'bob', 'uploads/att-1.png', 'pic.png', 'image/png', 1024, ?)`,
    ).run(nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position)
       VALUES ('msg-24', 'att-1', 0)`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at)
       VALUES ('rx-1', 'msg-24', 'alice', '👍', ?), ('rx-2', 'msg-24', 'bob', '👍', ?)`,
    ).run(nowIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_pin (id, channel_id, message_id, pinned_by, created_at)
       VALUES ('pin-1', 'ch-text', 'msg-24', 'alice', ?)`,
    ).run(nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, following, note, created_at, updated_at)
       VALUES ('mk-a1', 'alice', 'ch-text', 'msg-24', 1, 'follow up', ?, ?),
              ('mk-b1', 'bot-1', 'ch-text', 'msg-24', 1, 'bot note', ?, ?)`,
    ).run(nowIso, nowIso, nowIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_mention (id, user_id, message_id, kind, read, created_at)
       VALUES ('men-1', 'alice', 'msg-24', 'mention', 0, ?)`,
    ).run(nowIso)

    // Forum openers + threads + tags + thread pin
    insertMsg.run("fmsg-1", "bob", "Forum post 1", "ch-forum", "default", null, null, 1, new Date(nowMs - 20_000).toISOString())
    insertMsg.run("fmsg-2", "bob", "Forum post 2", "ch-forum", "default", null, null, 2, new Date(nowMs - 10_000).toISOString())
    sqlite.prepare(`INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('ch-forum', 2)`).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
       VALUES ('th-1', 'srv-1', NULL, 'Forum post 1', 'thread', '', 0, 'ch-forum', 'bob', 1, 0, 'fmsg-1', ?, ?),
              ('th-2', 'srv-1', NULL, 'Forum post 2', 'thread', '', 0, 'ch-forum', 'bob', 1, 0, 'fmsg-2', ?, ?)`,
    ).run(nowIso, new Date(nowMs - 20_000).toISOString(), nowIso, new Date(nowMs - 10_000).toISOString())
    insertMsg.run("tmsg-1", "bob", "Reply in thread 1", "th-1", "default", null, null, 1, nowIso)
    sqlite.prepare(`INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('th-1', 1)`).run()
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-th1-a', 'th-1', 'alice', 'notify', 'spoke', ?, 1),
              ('cm-th1-bot', 'th-1', 'bot-1', 'notify', 'spoke', ?, 1)`,
    ).run(oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_message_tag (id, message_id, channel_id, tag)
       VALUES ('tag-1', 'fmsg-1', 'ch-forum', 'bug'), ('tag-2', 'fmsg-2', 'ch-forum', 'feature')`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_channel_pin (user_id, channel_id, pinned_at)
       VALUES ('alice', 'th-1', ?)`,
    ).run(nowIso)

    // 1:1 DM (unblocked + unread) + 1:1 DM (blocked + unread -> must show unread:false!) + Group DM (unread)
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, last_message_at, created_at)
       VALUES ('dm-ab', NULL, NULL, NULL, 'dm', '', 0, NULL, NULL, 1, 0, ?, ?),
              ('dm-blocked', NULL, NULL, NULL, 'dm', '', 0, NULL, NULL, 1, 0, ?, ?),
              ('gdm-1', NULL, NULL, 'Squad', 'group_dm', '', 0, NULL, 'alice', 1, 0, ?, ?)`,
    ).run(nowIso, oldIso, nowIso, oldIso, nowIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('dm1', 'dm-ab', 'alice', 'access', 'added', ?, 1),
              ('dm2', 'dm-ab', 'bob', 'access', 'added', ?, 1),
              ('dmb1', 'dm-blocked', 'alice', 'access', 'added', ?, 1),
              ('dmb2', 'dm-blocked', 'blocked-peer', 'access', 'added', ?, 1),
              ('g1', 'gdm-1', 'alice', 'access', 'added', ?, 1),
              ('g2', 'gdm-1', 'bob', 'access', 'added', ?, 1),
              ('g3', 'gdm-1', 'carol', 'access', 'added', ?, 1)`,
    ).run(oldIso, oldIso, oldIso, oldIso, oldIso, oldIso, oldIso)
    insertMsg.run("dm-msg-1", "bob", "Hey Alice in DM", "dm-ab", "default", null, null, 1, nowIso)
    insertMsg.run("dm-blk-msg", "blocked-peer", "Blocked DM msg", "dm-blocked", "default", null, null, 1, nowIso)
    insertMsg.run("gdm-msg-1", "bob", "Hey group", "gdm-1", "default", null, null, 1, nowIso)
    sqlite.prepare(
      `INSERT INTO community_message_seq (channel_id, next_seq)
       VALUES ('dm-ab', 1), ('dm-blocked', 1), ('gdm-1', 1)`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES ('fr-blk', 'alice', 'blocked-peer', 'blocked', ?, ?),
              ('fr-req', 'carol', 'alice', 'pending', ?, ?)`,
    ).run(oldIso, oldIso, nowIso, nowIso)

    // Bot DM with unread message
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, last_message_at, created_at)
       VALUES ('dm-bot', NULL, NULL, NULL, 'dm', '', 0, NULL, NULL, 1, 0, ?, ?)`,
    ).run(nowIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('dmb-a', 'dm-bot', 'alice', 'access', 'added', ?, 1),
              ('dmb-b', 'dm-bot', 'bot-1', 'access', 'added', ?, 1)`,
    ).run(oldIso, oldIso)
    insertMsg.run("dm-bot-msg", "alice", "Ping bot", "dm-bot", "default", null, null, 1, nowIso)
    sqlite.prepare(`INSERT INTO community_message_seq (channel_id, next_seq) VALUES ('dm-bot', 1)`).run()

    sqlite.exec("COMMIT")

    budgeted = createBudgetedD1(sqlite)
    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    } as unknown as Env
    mocks.env = env

    const { auth, ctx: authCtx } = await createBudgetedAuth(sqlite, env, budgeted)
    mocks.auth = auth
    sessionCookieName = authCtx.authCookies.sessionToken.name

    const db = createDb(budgeted.d1)
    const issued1 = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: "alice",
      machineId: "m-1",
      agentId: "bot-1",
    })
    runnerKeyBearer = issued1.runnerKey
    const issuedEmpty = await queries.communityMachine.mintAgentRunnerKey(db, {
      userId: "alice",
      machineId: "m-1",
      agentId: "bot-empty",
    })
    emptyBotBearer = issuedEmpty.runnerKey
  })

  beforeEach(() => {
    budgeted.reset()
  })

  afterAll(() => {
    sqlite.close()
  })

  it("2B-1: POST /api/community/users/me/inbox/pull keeps waves<=6, burst<=6, and exact unread payload", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${runnerKeyBearer}` },
      body: JSON.stringify({ max: 20 }),
    })
    const res = await postInboxPull(req)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { messages: Array<{ channel: string }>; markedCount: number }
    expect(body.messages.length).toBeGreaterThan(0)
    expect(body.markedCount).toBe(1)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(13)
  })

  it("2B-2: GET /api/community/channels/[id]/messages batches enrichment into <=4 waves and burst<=2", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/channels/ch-text/messages?limit=25", {
      headers: humanHeaders(),
    })
    const res = await getChannelMessages(req, { params: Promise.resolve({ id: "ch-text" }) })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { messages: unknown[]; profiles: unknown[]; page: { latestSeq: number } }
    expect(body.messages).toHaveLength(25)
    expect(body.profiles.length).toBeGreaterThanOrEqual(2)
    expect(body.page.latestSeq).toBe(25)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
  })

  it("2B-3: GET /api/community/users/me/attention keeps burst<=6 and avoids redundant channel re-reads", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
    const res = await getAttention(req)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { scopes: unknown[]; items: unknown[]; resources: { channels: unknown[] } }
    expect(body.scopes.length).toBeGreaterThan(0)
    expect(body.items.length).toBeGreaterThan(0)
    expect(body.resources.channels.length).toBeGreaterThan(0)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(10)
  })

  it("2B-3b: GET /api/community/users/me/attention includes unread + waiting_input work_threads with 0 extra D1 waves", async () => {
    const reqBefore = new NextRequest("http://localhost:3000/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
    const resBefore = await getAttention(reqBefore)
    expect(resBefore.status).toBe(200)
    const wavesBaseline = budgeted.counters.d1Waves

    // Seed an unread completed work_thread and a waiting_input work_thread for alice using her existing machine m-1
    const db = createDb(budgeted.d1)
    const wtDone = await queries.communityWorkThread.createWorkThread(db, "alice", {
      machineId: "m-1",
      runtime: "claude",
      title: "Wave budget done",
    })
    await queries.communityWorkThread.startWorkTurn(db, {
      channelId: wtDone.channelId,
      ownerUserId: "alice",
      turnId: "t-w2-1",
    })
    await queries.communityWorkThread.completeWorkTurn(db, {
      channelId: wtDone.channelId,
      machineId: "m-1",
      turnId: "t-w2-1",
      status: "completed",
      finalText: "Finished cleanly",
      blocks: [{ kind: "text", text: "Finished cleanly" }],
    })
    const wtWait = await queries.communityWorkThread.createWorkThread(db, "alice", {
      machineId: "m-1",
      runtime: "claude",
      title: "Wave budget waiting",
    })
    await queries.communityWorkThread.startWorkTurn(db, {
      channelId: wtWait.channelId,
      ownerUserId: "alice",
      turnId: "t-w2-2",
    })
    await queries.communityWorkThread.setWorkThreadWaitingInput(db, {
      channelId: wtWait.channelId,
      machineId: "m-1",
      turnId: "t-w2-2",
      waiting: true,
    })

    budgeted.reset()
    const reqAfter = new NextRequest("http://localhost:3000/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
    const resAfter = await getAttention(reqAfter)
    expect(resAfter.status).toBe(200)
    const body = (await resAfter.json()) as {
      scopes: Array<{ channelId: string; kind?: string; needsInput?: boolean }>
      included: { workThreads?: Array<{ channelId: string; status: string; unreadCount: number }> }
      resources: { channels: Array<{ id: string; type: string }> }
    }
    expect(body.included.workThreads).toEqual(expect.arrayContaining([
      expect.objectContaining({ channelId: wtDone.channelId, status: "idle", unreadCount: 1 }),
      expect.objectContaining({ channelId: wtWait.channelId, status: "waiting_input", unreadCount: 0 }),
    ]))
    expect(body.resources.channels.some((c) => c.id === wtDone.channelId && c.type === "work_thread")).toBe(true)
    expect(body.resources.channels.some((c) => c.id === wtWait.channelId && c.type === "work_thread")).toBe(true)
    expect(budgeted.counters.d1Waves).toBe(wavesBaseline)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("2B-4: GET /api/community/servers/[id]/channels (tree + sidebar) keeps burst<=4 and batches bundle", async () => {
    const treeReq = new NextRequest("http://localhost:3000/api/community/servers/srv-1/channels", {
      headers: humanHeaders(),
    })
    const treeRes = await getServerChannels(treeReq, { params: Promise.resolve({ id: "srv-1" }) })
    expect(treeRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(3)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    budgeted.reset()
    const sidebarReq = new NextRequest(
      `http://localhost:3000/api/community/servers/srv-1/channels?type=thread&parentType=forum,text&participating=true&activeWithin=${FORUM_SIDEBAR_ACTIVE_WITHIN}&limitPerParent=5&include=parentMessage`,
      { headers: humanHeaders() },
    )
    const sidebarRes = await getServerChannels(sidebarReq, { params: Promise.resolve({ id: "srv-1" }) })
    expect(sidebarRes.status).toBe(200)
    const sidebarBody = (await sidebarRes.json()) as { channels: Array<{ id: string }>; resources: { channels: unknown[] } }
    expect(sidebarBody.channels.some((c) => c.id === "th-1")).toBe(true)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(9)
  })

  it("2C-gate: GET /channels/[id]/permissions & /messages/tags resolve access in 1 SQL query", async () => {
    const permReq = new NextRequest("http://localhost:3000/api/community/channels/ch-text/permissions", {
      headers: humanHeaders(),
    })
    const permRes = await getChannelPermissions(permReq, { params: Promise.resolve({ id: "ch-text" }) })
    expect(permRes.status).toBe(200)
    // Wave 1: auth (1 query), Wave 2: unified 1-SQL resolveChannelAccessContext, Wave 3: list overrides (1 query)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    budgeted.reset()
    const tagReq = new NextRequest("http://localhost:3000/api/community/channels/ch-forum/messages/tags", {
      headers: humanHeaders(),
    })
    const tagRes = await getChannelTags(tagReq, { params: Promise.resolve({ id: "ch-forum" }) })
    expect(tagRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(4)
  })

  it("2C-pins: GET /channels/[id]/pins prefetches channel + messages into 1 batch RPC (0 pins & with pins)", async () => {
    const withPinsReq = new NextRequest("http://localhost:3000/api/community/channels/ch-text/pins", {
      headers: humanHeaders(),
    })
    const withPinsRes = await getChannelPins(withPinsReq, { params: Promise.resolve({ id: "ch-text" }) })
    expect(withPinsRes.status).toBe(200)
    const withPinsBody = (await withPinsRes.json()) as { pins: Array<{ id: string }>; resources: { messages: unknown[] } }
    expect(withPinsBody.pins).toEqual([{ id: "msg-24" }])
    expect(withPinsBody.resources.messages).toHaveLength(1)
    // Wave 1: auth, Wave 2: requireChannelMember, Wave 3: listPins, Wave 4: 1 batchReadResourceBundle RPC!
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    budgeted.reset()
    const emptyPinsReq = new NextRequest("http://localhost:3000/api/community/channels/ch-forum/pins", {
      headers: humanHeaders(),
    })
    const emptyPinsRes = await getChannelPins(emptyPinsReq, { params: Promise.resolve({ id: "ch-forum" }) })
    expect(emptyPinsRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    // Blocked DM MUST NOT bypass dmPeerReadableSql via prefetchedChannels.
    budgeted.reset()
    const blockedDmPinsReq = new NextRequest("http://localhost:3000/api/community/channels/dm-blocked/pins", {
      headers: humanHeaders(),
    })
    await expect(
      getChannelPins(blockedDmPinsReq, { params: Promise.resolve({ id: "dm-blocked" }) }),
    ).rejects.toThrow("Attention access changed")
  })

  it("2C-marks: GET /users/me/marks (human + bot + empty bot) eliminates redundant hydration waves", async () => {
    const humanReq = new NextRequest("http://localhost:3000/api/community/users/me/marks", {
      headers: humanHeaders(),
    })
    const humanRes = await getUserMarks(humanReq)
    expect(humanRes.status).toBe(200)
    const humanBody = (await humanRes.json()) as { marked: Array<{ server: string }> }
    expect(humanBody.marked).toHaveLength(1)
    expect(humanBody.marked[0]?.server).toBe("Wave2 Server")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)

    budgeted.reset()
    const botReq = new NextRequest("http://localhost:3000/api/community/users/me/marks", {
      headers: { authorization: `Bearer ${runnerKeyBearer}` },
    })
    const botRes = await getUserMarks(botReq)
    expect(botRes.status).toBe(200)
    const botBody = (await botRes.json()) as { marked: unknown[] }
    expect(botBody.marked).toHaveLength(1)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    budgeted.reset()
    const emptyBotReq = new NextRequest("http://localhost:3000/api/community/users/me/marks", {
      headers: { authorization: `Bearer ${emptyBotBearer}` },
    })
    const emptyBotRes = await getUserMarks(emptyBotReq)
    expect(emptyBotRes.status).toBe(200)
    expect((await emptyBotRes.json()) as { marked: unknown[] }).toEqual({ marked: [] })
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
  })

  it("2C-members: GET /channels/[id]/members skips duplicate access check and duplicate user lookup", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/channels/ch-text/members?relation=access", {
      headers: humanHeaders(),
    })
    const res = await getChannelMembers(req, { params: Promise.resolve({ id: "ch-text" }) })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { members: unknown[]; profiles: unknown[] }
    expect(body.members.length).toBeGreaterThanOrEqual(4)
    expect(body.profiles.length).toBeGreaterThanOrEqual(4)
    // Wave 1: auth, Wave 2: resolveMessageTarget (1 query), Waves 3-5: resolveScopeMembers, Wave 6: getMembersByUserIds (0 duplicate getUsersByIds!)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBe(1)
  })

  it("2C-bots & machines: eliminate duplicate bot count query and serial quota wave", async () => {
    const botsReq = new NextRequest("http://localhost:3000/api/community/bots", {
      headers: humanHeaders(),
    })
    const botsRes = await getBots(botsReq)
    expect(botsRes.status).toBe(200)
    const botsBody = (await botsRes.json()) as { bots: unknown[]; ownedCount: number; activeCount: number }
    expect(botsBody.bots).toHaveLength(2)
    expect(botsBody.ownedCount).toBe(2)
    expect(botsBody.activeCount).toBe(2)
    // Wave 1: auth (1 query), Wave 2: [listBotsForOwner, resolveBotsMaxForUser] (2 queries) -> 3 total!
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(3)
    expect(budgeted.counters.maxParallelD1Burst).toBe(2)

    budgeted.reset()
    const machinesReq = new NextRequest("http://localhost:3000/api/community/machines", {
      headers: humanHeaders(),
    })
    const machinesRes = await getMachines(machinesReq)
    expect(machinesRes.status).toBe(200)
    const machinesBody = (await machinesRes.json()) as { machines: unknown[] }
    expect(machinesBody.machines).toHaveLength(1)
    // Wave 1: auth (1), Wave 2: [listMachinesForUser, resolveMachinesMaxForUser, listMachineBackendQuotasForUser]
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(4)
    expect(budgeted.counters.maxParallelD1Burst).toBe(3)
  })

  it("2C-servers: GET /servers parallelizes Wave 1 (servers+rail, visible channels, mention sources)", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/servers", {
      headers: humanHeaders(),
    })
    const res = await getServers(req)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { servers: Array<{ id: string; unread: boolean }> }
    expect(body.servers).toHaveLength(1)
    expect(body.servers[0]?.id).toBe("srv-1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(4)
  })

  it("2C-forum-counts: GET /servers/[id]/forum-counts uses 1 caller-first query (member 200 & non-member 403)", async () => {
    const okReq = new NextRequest("http://localhost:3000/api/community/servers/srv-1/forum-counts", {
      headers: humanHeaders(),
    })
    const okRes = await getForumCounts(okReq, { params: Promise.resolve({ id: "srv-1" }) })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ serverId: "srv-1", counts: { "ch-forum": 2 } })
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)

    budgeted.reset()
    const deniedReq = new NextRequest("http://localhost:3000/api/community/servers/srv-1/forum-counts", {
      headers: humanHeaders("tok-outsider"),
    })
    const deniedRes = await getForumCounts(deniedReq, { params: Promise.resolve({ id: "srv-1" }) })
    expect(deniedRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
  })

  it("2C-dms: GET /users/me/dms deduplicates settings + group IDs, keeps burst<=5, and preserves blocked-DM unread=false", async () => {
    const req = new NextRequest("http://localhost:3000/api/community/users/me/dms", {
      headers: humanHeaders(),
    })
    const res = await getUserDms(req)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { conversations: Array<{ id: string; unread: boolean }> }
    const dmNormal = body.conversations.find((c) => c.id === "dm-ab")
    const dmBlocked = body.conversations.find((c) => c.id === "dm-blocked")
    const gdm = body.conversations.find((c) => c.id === "gdm-1")
    expect(dmNormal?.unread).toBe(true)
    expect(dmBlocked?.unread).toBe(false)
    expect(gdm?.unread).toBe(true)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(9)
  })

  it("2C-threads: GET /channels/[id]/threads parallelizes pins+threads and forum archive+tag filters", async () => {
    const tagReq = new NextRequest(
      "http://localhost:3000/api/community/channels/ch-forum/threads?tag=bug&include=parentMessage,tags",
      { headers: humanHeaders() },
    )
    const tagRes = await getChannelThreads(tagReq, { params: Promise.resolve({ id: "ch-forum" }) })
    expect(tagRes.status).toBe(200)
    const tagBody = (await tagRes.json()) as { threads: Array<{ id: string }> }
    expect(tagBody.threads.map((t) => t.id)).toEqual(["th-1"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(7)

    budgeted.reset()
    const createdReq = new NextRequest(
      "http://localhost:3000/api/community/channels/ch-forum/threads?order=createdAt&limit=10&include=parentMessage,tags",
      { headers: humanHeaders() },
    )
    const createdRes = await getChannelThreads(createdReq, { params: Promise.resolve({ id: "ch-forum" }) })
    expect(createdRes.status).toBe(200)
    const createdBody = (await createdRes.json()) as { threads: Array<{ id: string }> }
    expect(createdBody.threads.map((t) => t.id)).toEqual(["th-1", "th-2"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
  })
})
