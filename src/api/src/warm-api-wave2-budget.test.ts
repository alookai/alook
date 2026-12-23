import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  buildDecisionCardEmbed,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONVERSATION_ANCHOR_MISSING,
  COMMUNITY_INBOX_CONTEXT_HEADER,
  CommunityForumSidebarEnvelopeSchema,
  DECISION_CARD_MESSAGE_TYPE,
  FORUM_SIDEBAR_ACTIVE_WITHIN,
} from "@alook/shared"
import { advanceCursor } from "@alook/shared/messaging-kernel"
import { createDb, queries } from "@alook/shared/db"
import { app } from "./app"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "./types"

const TEST_SECRET = "wave2-budget-gate-secret-364"

describe("Issue #364 Wave 2 hard D1-wave / RPC / burst budget gates (alook-api)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let runnerKeyBearer: string
  let emptyBotBearer: string

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) => signBetterAuthSessionCookie(token, TEST_SECRET)

  const humanHeaders = (token = "tok-alice", extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })

  const waitUntilPromises: Promise<unknown>[] = []
  const execCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise)
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const flushWaitUntil = async () => {
    const pending = waitUntilPromises.splice(0, waitUntilPromises.length)
    await Promise.allSettled(pending)
  }

  const callApi = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`http://localhost:3000${path}`, init), env, execCtx)

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()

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

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, available_runtimes, last_seen_at, created_at, updated_at)
       VALUES ('m-1', 'alice', 'Mac', 'mac.local', 'darwin', 'arm64', 'online', '[{"id":"claude","status":"healthy"}]', ?, ?, ?)`,
    ).run(nowIso, oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('bot-1', 'm-1', 'claude', 1, ?), ('bot-empty', 'm-1', 'claude', 1, ?)`,
    ).run(oldIso, oldIso)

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
    sqlite.prepare(`UPDATE community_channel SET last_seq = 25, last_visible_seq = 25 WHERE id = 'ch-text'`).run()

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

    insertMsg.run("fmsg-1", "bob", "Forum post 1", "ch-forum", "default", null, null, 1, new Date(nowMs - 20_000).toISOString())
    insertMsg.run("fmsg-2", "bob", "Forum post 2", "ch-forum", "default", null, null, 2, new Date(nowMs - 10_000).toISOString())
    sqlite.prepare(`UPDATE community_channel SET last_seq = 2, last_visible_seq = 2 WHERE id = 'ch-forum'`).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, last_seq, last_visible_seq)
       VALUES ('th-1', 'srv-1', NULL, 'Forum post 1', 'thread', '', 0, 'ch-forum', 'bob', 1, 0, 'fmsg-1', ?, ?, 1, 1),
              ('th-2', 'srv-1', NULL, 'Forum post 2', 'thread', '', 0, 'ch-forum', 'bob', 1, 0, 'fmsg-2', ?, ?, 0, 0)`,
    ).run(nowIso, new Date(nowMs - 20_000).toISOString(), nowIso, new Date(nowMs - 10_000).toISOString())
    insertMsg.run("tmsg-1", "bob", "Reply in thread 1", "th-1", "default", null, null, 1, nowIso)
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev)
       VALUES ('alice', 'th-1', 1, 0, 0, 1, 0),
              ('bot-1', 'th-1', 1, 0, 0, 1, 0)`,
    ).run()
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
      `UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id IN ('dm-ab', 'dm-blocked', 'gdm-1')`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES ('fr-blk', 'alice', 'blocked-peer', 'blocked', ?, ?),
              ('fr-req', 'carol', 'alice', 'pending', ?, ?)`,
    ).run(oldIso, oldIso, nowIso, nowIso)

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
    sqlite.prepare(`UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id = 'dm-bot'`).run()

    sqlite.exec("COMMIT")

    budgeted = createBudgetedD1(sqlite)
    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
      WS_DO_WORKER: {
        fetch: vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
          if (url.includes("/broadcast/community/message-delivery")) {
            return new Response(JSON.stringify({ failedUserIds: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response(
            JSON.stringify({
              delivered: true,
              attempted: 1,
              sent: 1,
              allowed: true,
              remaining: 99,
              resetAt: Date.now() + 60_000,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }),
      },
      TASK_QUEUE: {
        sendBatch: vi.fn(async () => undefined),
      },
    } as unknown as ApiEnv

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

  beforeEach(async () => {
    await flushWaitUntil()
    budgeted.reset()
  })

  afterAll(async () => {
    await flushWaitUntil()
    sqlite.close()
  })

  it("2B-1: POST /api/community/users/me/inbox/pull keeps waves<=6, burst<=6, and exact unread payload", async () => {
    const res = await callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${runnerKeyBearer}` },
      body: JSON.stringify({ max: 20 }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { messages: Array<{ channel: string }>; markedCount: number }
    expect(body.messages.length).toBeGreaterThan(0)
    expect(body.markedCount).toBe(1)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(13)
  })

  it("2B-2: GET /api/community/channels/:id/messages batches enrichment into <=4 waves and burst<=2", async () => {
    const res = await callApi("/api/community/channels/ch-text/messages?limit=25", {
      headers: humanHeaders(),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { messages: unknown[]; profiles: unknown[]; page: { latestSeq: number } }
    expect(body.messages).toHaveLength(25)
    expect(body.profiles.length).toBeGreaterThanOrEqual(2)
    expect(body.page.latestSeq).toBe(25)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
  })

  it("2B-3: GET /api/community/users/me/attention keeps burst<=6, trims hydration waves, and omits readState by default", async () => {
    const res = await callApi("/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      scopes: unknown[]
      items: unknown[]
      resources: { channels: unknown[] }
    }
    expect(body.scopes.length).toBeGreaterThan(0)
    expect(body.items.length).toBeGreaterThan(0)
    expect(body.resources.channels.length).toBeGreaterThan(0)
    expect(Object.hasOwn(body, "readState")).toBe(false)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(8)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(17)
  })

  it("2B-3c: GET /api/community/users/me/attention?includeReadState=1 piggybacks full, delta, and fallback readState cleanly", async () => {
    const db = createDb(budgeted.d1)
    const msg1 = { id: "msg-1", channelId: "ch-text", createdAt: new Date(nowMs - 29_000).toISOString(), seq: 1 }
    const msg2 = { id: "msg-2", channelId: "ch-text", createdAt: new Date(nowMs - 28_000).toISOString(), seq: 2 }
    try {
      const r1 = await advanceCursor(db, "alice", "ch-text", msg1.seq, {
        actorKind: "human",
        expectedMessageId: msg1.id,
      })
      expect(r1.changed).toBe(true)

      budgeted.reset()
      const legacyRes = await callApi("/api/community/users/me/attention?limit=50", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
      })
      expect(legacyRes.status).toBe(200)
      const legacyWaves = budgeted.counters.d1Waves
      const legacyRpcs = budgeted.counters.d1Rpcs

      budgeted.reset()
      const standaloneRes = await callApi("/api/community/users/me/read-state", {
        headers: humanHeaders(),
      })
      expect(standaloneRes.status).toBe(200)
      const standaloneBody = await standaloneRes.json()

      budgeted.reset()
      const fullRes = await callApi("/api/community/users/me/attention?limit=50&includeReadState=1", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
      })
      expect(fullRes.status).toBe(200)
      const fullBody = (await fullRes.json()) as {
        readState?: { revision: number; readStates: Array<{ channelId: string; lastReadSeq: number }>; mode?: string }
      }
      expect(fullBody.readState).toEqual(standaloneBody)
      expect(budgeted.counters.d1Waves).toBe(legacyWaves)
      expect(budgeted.counters.d1Rpcs).toBe(legacyRpcs)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

      // Advance read state to verify delta mode returns only changed rows with 0 extra waves/RPCs.
      const r2 = await advanceCursor(db, "alice", "ch-text", msg2.seq, {
        actorKind: "human",
        expectedMessageId: msg2.id,
      })
      expect(r2.revision).toBeGreaterThan(r1.revision)
      sqlite.prepare(
        `UPDATE account_channel_cursor SET updated_rev = ? WHERE account_id = 'alice' AND channel_id = 'ch-text'`,
      ).run(r2.revision)

      budgeted.reset()
      const deltaRes = await callApi(
        `/api/community/users/me/attention?limit=50&includeReadState=1&sinceReadRevision=${r1.revision}`,
        { headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }) },
      )
      expect(deltaRes.status).toBe(200)
      const deltaBody = (await deltaRes.json()) as {
        readState?: { revision: number; mode?: string; readStates: Array<{ channelId: string; lastReadSeq: number }> }
      }
      expect(deltaBody.readState).toEqual({
        revision: r2.revision,
        mode: "delta",
        readStates: [expect.objectContaining({ channelId: "ch-text", lastReadSeq: 2 })],
      })
      expect(budgeted.counters.d1Waves).toBe(legacyWaves)
      expect(budgeted.counters.d1Rpcs).toBe(legacyRpcs)

      // Future sinceReadRevision (> revision) falls back to mode="full".
      budgeted.reset()
      const futureRes = await callApi(
        `/api/community/users/me/attention?limit=50&includeReadState=1&sinceReadRevision=${r2.revision + 99}`,
        { headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }) },
      )
      expect(futureRes.status).toBe(200)
      const futureBody = (await futureRes.json()) as {
        readState?: { revision: number; mode?: string; readStates: Array<{ channelId: string; lastReadSeq: number }> }
      }
      expect(futureBody.readState?.mode).toBe("full")
      expect(futureBody.readState?.revision).toBe(r2.revision)
      expect(futureBody.readState?.readStates).toEqual([
        expect.objectContaining({ channelId: "ch-text", lastReadSeq: 2 }),
      ])

      // Stale sinceReadRevision (< fullSyncRevision) falls back to mode="full".
      sqlite.prepare(
        `UPDATE community_read_state_revision SET full_sync_revision = ? WHERE user_id = 'alice'`,
      ).run(r2.revision)
      budgeted.reset()
      const staleRes = await callApi(
        `/api/community/users/me/attention?limit=50&includeReadState=1&sinceReadRevision=${r1.revision}`,
        { headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }) },
      )
      expect(staleRes.status).toBe(200)
      const staleBody = (await staleRes.json()) as {
        readState?: { revision: number; mode?: string; readStates: Array<{ channelId: string; lastReadSeq: number }> }
      }
      expect(staleBody.readState?.mode).toBe("full")
      expect(staleBody.readState?.revision).toBe(r2.revision)
      expect(staleBody.readState?.readStates).toHaveLength(1)
    } finally {
      sqlite.prepare(`DELETE FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id = 'ch-text'`).run()
      sqlite.prepare(`DELETE FROM community_read_state_revision WHERE user_id = 'alice'`).run()
    }
  })

  it("2B-3d: GET /api/community/users/me/attention keeps pending Decision Cards in already-READ channels/DMs returning 200", async () => {
    const qEmbed = JSON.stringify([buildDecisionCardEmbed(
      {
        summary: "Ship minimal backend?",
        questions: [{
          id: "q1",
          question: "Ship now?",
          multiSelect: false,
          allowOther: false,
          options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }],
        }],
      },
      [{ userId: "alice", handle: "Alice#0001" }],
    )])
    try {
      sqlite.prepare(
        `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
         VALUES ('q-ch-1', 'bob', 'Channel decision', 'ch-text', ?, NULL, NULL, ?, 26, ?),
                ('q-dm-1', 'bob', 'DM decision', 'dm-ab', ?, NULL, NULL, ?, 2, ?)`,
      ).run(DECISION_CARD_MESSAGE_TYPE, qEmbed, nowIso, DECISION_CARD_MESSAGE_TYPE, qEmbed, nowIso)
      sqlite.prepare(`UPDATE community_channel SET last_seq = 26, last_visible_seq = 26 WHERE id = 'ch-text'`).run()
      sqlite.prepare(`UPDATE community_channel SET last_seq = 2, last_visible_seq = 2 WHERE id = 'dm-ab'`).run()
      sqlite.prepare(
        `INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at)
         VALUES ('alice', 'q-ch-1', 'ch-text', ?), ('alice', 'q-dm-1', 'dm-ab', ?)`,
      ).run(nowIso, nowIso)
      // Mark BOTH ch-text and dm-ab fully READ through the question messages.
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES ('alice', 'ch-text', 0, 0, 26, 'q-ch-1', ?, 0, 0),
                ('alice', 'dm-ab', 1, 0, 2, 'q-dm-1', ?, 0, 0)`,
      ).run(nowIso, nowIso)

      budgeted.reset()
      const res = await callApi("/api/community/users/me/attention?limit=50&includeReadState=1", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        items: Array<{ id: string; kind: string; scopeId: string | null; messageId: string | null }>
        resources: { messages: Array<{ id: string; type: string; embeds?: unknown[] }> }
      }
      expect(body.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "question:q-ch-1", kind: "question", scopeId: "ch-text", messageId: "q-ch-1" }),
        expect.objectContaining({ id: "question:q-dm-1", kind: "question", scopeId: "dm-ab", messageId: "q-dm-1" }),
      ]))
      expect(body.resources.messages.find((m) => m.id === "q-ch-1")?.type).toBe("question")
      expect(body.resources.messages.find((m) => m.id === "q-dm-1")?.type).toBe("question")
    } finally {
      sqlite.prepare(`DELETE FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id IN ('ch-text', 'dm-ab')`).run()
      sqlite.prepare(`DELETE FROM community_question_todo WHERE message_id IN ('q-ch-1', 'q-dm-1')`).run()
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('q-ch-1', 'q-dm-1')`).run()
      sqlite.prepare(`UPDATE community_channel SET last_seq = 25, last_visible_seq = 25 WHERE id = 'ch-text'`).run()
      sqlite.prepare(`UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id = 'dm-ab'`).run()
    }
  })

  it("2B-3e: GET /api/community/users/me/attention threads preloadedViewerServerIds for 1-batch bot masking with exact visibility parity", async () => {
    try {
      sqlite.prepare(
        `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
         VALUES ('bot-vis', 'VisBot', 'bot-vis@bot.alook.internal', 1, NULL, ?, ?, '2001', 1, 'bob', NULL),
                ('bot-hid', 'HidBot', 'bot-hid@bot.alook.internal', 1, NULL, ?, ?, '2002', 1, 'carol', NULL)`,
      ).run(oldIso, oldIso, oldIso, oldIso)
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-1' AND user_id = 'bob'`,
      ).run()
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-1' AND user_id = 'carol'`,
      ).run()
      sqlite.prepare(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
         VALUES ('sm-bv', 'srv-1', 'bot-vis', 'member', ?), ('sm-bh', 'srv-1', 'bot-hid', 'member', ?)`,
      ).run(oldIso, oldIso)
      sqlite.prepare(
        `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
         VALUES ('msg-bv', 'bot-vis', 'Hello from visible bot', 'ch-text', 'default', NULL, NULL, NULL, 26, ?),
                ('msg-bh', 'bot-hid', 'Hello from hidden bot', 'ch-text', 'default', NULL, NULL, NULL, 27, ?)`,
      ).run(nowIso, nowIso)
      sqlite.prepare(`UPDATE community_channel SET last_seq = 27, last_visible_seq = 27 WHERE id = 'ch-text'`).run()
      sqlite.prepare(
        `INSERT INTO community_mention (id, user_id, message_id, kind, read, created_at)
         VALUES ('men-bv', 'alice', 'msg-bv', 'mention', 0, ?), ('men-bh', 'alice', 'msg-bh', 'mention', 0, ?)`,
      ).run(nowIso, nowIso)

      budgeted.reset()
      const res = await callApi("/api/community/users/me/attention?limit=50", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        resources: { profiles: Array<{ id: string; kind: string }> }
      }
      expect(body.resources.profiles.find((p) => p.id === "bot-vis")?.kind).toBe("bot")
      expect(body.resources.profiles.find((p) => p.id === "bot-hid")?.kind).toBe("human")
      // 1-batch bot masking skips redundant viewer-server SELECT and adds only +1 wave vs non-bot baseline.
      expect(budgeted.counters.sqlLog.some((sqlText) =>
        /select "server_id" from "community_server_member" where "community_server_member"\."user_id" = \?/i.test(sqlText),
      )).toBe(false)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(9)
      expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(18)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    } finally {
      sqlite.prepare(`DELETE FROM community_mention WHERE id IN ('men-bv', 'men-bh')`).run()
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('msg-bv', 'msg-bh')`).run()
      sqlite.prepare(`UPDATE community_channel SET last_seq = 25, last_visible_seq = 25 WHERE id = 'ch-text'`).run()
      sqlite.prepare(`DELETE FROM community_server_member WHERE id IN ('sm-bv', 'sm-bh')`).run()
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-1' AND user_id IN ('bob', 'carol')`,
      ).run()
      sqlite.prepare(`DELETE FROM user WHERE id IN ('bot-vis', 'bot-hid')`).run()
    }
  })

  it("2B-3b: GET /api/community/users/me/attention includes unread + waiting_input work_threads with 0 extra D1 waves", async () => {
    const resBefore = await callApi("/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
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
    const resAfter = await callApi("/api/community/users/me/attention?limit=50", {
      headers: humanHeaders("tok-alice", { [COMMUNITY_INBOX_CONTEXT_HEADER]: "1" }),
    })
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

  it("2B-4: GET /api/community/servers/:id/channels (tree + sidebar) collapses waves<=4, rpcs<=4, burst<=1", async () => {
    const treeRes = await callApi("/api/community/servers/srv-1/channels", {
      headers: humanHeaders(),
    })
    expect(treeRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(2)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(2)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // Non-member receives 403 before 400 invalid sidebar query params.
    budgeted.reset()
    const deniedRes = await callApi("/api/community/servers/srv-1/channels?type=thread&invalid=1", {
      headers: humanHeaders("tok-outsider"),
    })
    expect(deniedRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(2)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(2)

    budgeted.reset()
    const sidebarRes = await callApi(
      `/api/community/servers/srv-1/channels?type=thread&parentType=forum,text&participating=true&activeWithin=${FORUM_SIDEBAR_ACTIVE_WITHIN}&limitPerParent=5&include=parentMessage`,
      { headers: humanHeaders() },
    )
    expect(sidebarRes.status).toBe(200)
    const sidebarBody = (await sidebarRes.json()) as {
      channels: Array<{ id: string; unread: boolean; pinnedAt?: string | null }>
      resources: { channels: Array<{ id: string; postingPolicy?: string; botDefaultPermission?: string; pinnedAt?: string | null }> }
    }
    const th1 = sidebarBody.channels.find((c) => c.id === "th-1")
    expect(th1).toBeDefined()
    expect(th1?.unread).toBe(true)
    const th1Resource = sidebarBody.resources.channels.find((c) => c.id === "th-1")
    expect(th1Resource?.postingPolicy).toBeDefined()
    expect(th1Resource?.botDefaultPermission).toBeDefined()
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
  })

  it("2C-gate: GET /channels/:id/permissions & /messages/tags resolve access in 1 SQL query", async () => {
    const permRes = await callApi("/api/community/channels/ch-text/permissions", {
      headers: humanHeaders(),
    })
    expect(permRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    budgeted.reset()
    const tagRes = await callApi("/api/community/channels/ch-forum/messages/tags", {
      headers: humanHeaders(),
    })
    expect(tagRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(4)
  })

  it("2C-pins: GET /channels/:id/pins prefetches channel + messages into 1 batch RPC (0 pins & with pins)", async () => {
    const withPinsRes = await callApi("/api/community/channels/ch-text/pins", {
      headers: humanHeaders(),
    })
    expect(withPinsRes.status).toBe(200)
    const withPinsBody = (await withPinsRes.json()) as { pins: Array<{ id: string }>; resources: { messages: unknown[] } }
    expect(withPinsBody.pins).toEqual([{ id: "msg-24" }])
    expect(withPinsBody.resources.messages).toHaveLength(1)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    budgeted.reset()
    const emptyPinsRes = await callApi("/api/community/channels/ch-forum/pins", {
      headers: humanHeaders(),
    })
    expect(emptyPinsRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

    // Blocked DM MUST return clean 403 without throwing unhandled 500.
    budgeted.reset()
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const blockedDmPinsRes = await callApi("/api/community/channels/dm-blocked/pins", {
        headers: humanHeaders(),
      })
      expect(blockedDmPinsRes.status).toBe(403)
      const logged = errSpy.mock.calls.flat().map((arg: unknown) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join("\n")
      expect(logged).not.toContain("Attention access changed")
    } finally {
      errSpy.mockRestore()
    }
  })

  it("2C-marks: GET /users/me/marks (human + bot + empty bot) eliminates redundant hydration waves", async () => {
    const humanRes = await callApi("/api/community/users/me/marks", {
      headers: humanHeaders(),
    })
    expect(humanRes.status).toBe(200)
    const humanBody = (await humanRes.json()) as { marked: Array<{ server: string }> }
    expect(humanBody.marked).toHaveLength(1)
    expect(humanBody.marked[0]?.server).toBe("Wave2 Server")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)

    budgeted.reset()
    const botRes = await callApi("/api/community/users/me/marks", {
      headers: { authorization: `Bearer ${runnerKeyBearer}` },
    })
    expect(botRes.status).toBe(200)
    const botBody = (await botRes.json()) as { marked: unknown[] }
    expect(botBody.marked).toHaveLength(1)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    budgeted.reset()
    const emptyBotRes = await callApi("/api/community/users/me/marks", {
      headers: { authorization: `Bearer ${emptyBotBearer}` },
    })
    expect(emptyBotRes.status).toBe(200)
    expect((await emptyBotRes.json()) as { marked: unknown[] }).toEqual({ marked: [] })
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
  })

  it("2C-members: GET /channels/:id/members skips duplicate access check and duplicate user lookup", async () => {
    const res = await callApi("/api/community/channels/ch-text/members?relation=access", {
      headers: humanHeaders(),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { members: unknown[]; profiles: unknown[] }
    expect(body.members.length).toBeGreaterThanOrEqual(4)
    expect(body.profiles.length).toBeGreaterThanOrEqual(4)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.d1Queries).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBe(1)
  })

  it("2C-bots & machines: eliminate duplicate bot count query and serial quota wave", async () => {
    const botsRes = await callApi("/api/community/bots", {
      headers: humanHeaders(),
    })
    expect(botsRes.status).toBe(200)
    const botsBody = (await botsRes.json()) as { bots: unknown[]; ownedCount: number; activeCount: number }
    expect(botsBody.bots).toHaveLength(2)
    expect(botsBody.ownedCount).toBe(2)
    expect(botsBody.activeCount).toBe(2)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(3)
    expect(budgeted.counters.maxParallelD1Burst).toBe(2)

    budgeted.reset()
    const machinesRes = await callApi("/api/community/machines", {
      headers: humanHeaders(),
    })
    expect(machinesRes.status).toBe(200)
    const machinesBody = (await machinesRes.json()) as { machines: unknown[] }
    expect(machinesBody.machines).toHaveLength(1)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(4)
    expect(budgeted.counters.maxParallelD1Burst).toBe(3)
  })

  it("2C-servers: GET /servers parallelizes Wave 1 (servers+rail, visible channels, mention sources)", async () => {
    const res = await callApi("/api/community/servers", {
      headers: humanHeaders(),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { servers: Array<{ id: string; unread: boolean }> }
    expect(body.servers).toHaveLength(1)
    expect(body.servers[0]?.id).toBe("srv-1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(4)
  })

  it("2C-forum-counts: GET /servers/:id/forum-counts uses 1 caller-first query (member 200 & non-member 403)", async () => {
    const okRes = await callApi("/api/community/servers/srv-1/forum-counts", {
      headers: humanHeaders(),
    })
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ serverId: "srv-1", counts: { "ch-forum": 2 } })
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)

    budgeted.reset()
    const deniedRes = await callApi("/api/community/servers/srv-1/forum-counts", {
      headers: humanHeaders("tok-outsider"),
    })
    expect(deniedRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    expect(budgeted.counters.d1Queries).toBe(2)
  })

  it("2C-dms: GET /users/me/dms deduplicates settings + group IDs, keeps burst<=5, and preserves blocked-DM unread=false", async () => {
    const res = await callApi("/api/community/users/me/dms", {
      headers: humanHeaders(),
    })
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

  it("2C-threads: GET /channels/:id/threads parallelizes pins+threads and forum archive+tag filters", async () => {
    const tagRes = await callApi("/api/community/channels/ch-forum/threads?tag=bug&include=parentMessage,tags", {
      headers: humanHeaders(),
    })
    expect(tagRes.status).toBe(200)
    const tagBody = (await tagRes.json()) as { threads: Array<{ id: string }> }
    expect(tagBody.threads.map((t) => t.id)).toEqual(["th-1"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(7)

    budgeted.reset()
    const createdRes = await callApi(
      "/api/community/channels/ch-forum/threads?order=createdAt&limit=10&include=parentMessage,tags",
      { headers: humanHeaders() },
    )
    expect(createdRes.status).toBe(200)
    const createdBody = (await createdRes.json()) as { threads: Array<{ id: string }> }
    expect(createdBody.threads.map((t) => t.id)).toEqual(["th-1", "th-2"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(3)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
  })

  it("conversation-entry: GET /channels/:id/messages?entry=1 collapses text/post/dm/group_dm/work_thread to <=4 waves & <=4 RPCs with full parity", async () => {
    // 1. Server text channel (window=tail, unread newBoundary.target)
    const textRes = await callApi(
      "/api/community/channels/ch-text/messages?entry=1&window=tail&includeRefs=1",
      { headers: humanHeaders() },
    )
    expect(textRes.status).toBe(200)
    const textBody = (await textRes.json()) as {
      messages: unknown[]
      profiles: Array<{ id: string }>
      access: { canRead: boolean; canSend: boolean }
      newBoundary: { afterSeq: number; target: { id: string; seq: number } | null }
      selection: { reason: string }
    }
    expect(textBody.messages.length).toBeGreaterThan(0)
    expect(textBody.profiles.some((p) => p.id === "bob")).toBe(true)
    expect(textBody.access.canRead).toBe(true)
    expect(textBody.access.canSend).toBe(true)
    expect(textBody.selection.reason).toBe("tail")
    expect(textBody.newBoundary.target?.seq).toBeGreaterThan(0)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // 2. Forum post / thread (window=tail, opener + parent + threadPin + unread)
    budgeted.reset()
    const postRes = await callApi(
      "/api/community/channels/th-1/messages?entry=1&window=tail&includeRefs=1",
      { headers: humanHeaders() },
    )
    expect(postRes.status).toBe(200)
    const postBody = (await postRes.json()) as {
      channel: { id: string; pinnedAt?: string | null }
      parent?: { id: string }
      opener?: { id: string }
      access: { canSend: boolean }
      newBoundary: { target: { id: string } | null }
    }
    expect(postBody.channel.pinnedAt).toBeTruthy()
    expect(postBody.parent?.id).toBe("ch-forum")
    expect(postBody.opener?.id).toBe("fmsg-1")
    expect(postBody.access.canSend).toBe(true)
    expect(postBody.newBoundary.target?.id).toBe("tmsg-1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // 3. DM (non-friend read -> 200 OK with canSend:false; blocked DM -> 403)
    budgeted.reset()
    const dmRes = await callApi(
      "/api/community/channels/dm-ab/messages?entry=1&window=tail&includeRefs=1",
      { headers: humanHeaders() },
    )
    expect(dmRes.status).toBe(200)
    const dmBody = (await dmRes.json()) as {
      peer: { id: string; kind: string } | null
      access: { canSend: boolean }
      newBoundary: { target: { id: string } | null }
    }
    expect(dmBody.peer?.id).toBe("bob")
    expect(dmBody.access.canSend).toBe(false)
    expect(dmBody.newBoundary.target?.id).toBe("dm-msg-1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    budgeted.reset()
    const blockedDmRes = await callApi(
      "/api/community/channels/dm-blocked/messages?entry=1&window=tail",
      { headers: humanHeaders() },
    )
    expect(blockedDmRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(2)

    // 4. Group DM (window=tail)
    budgeted.reset()
    const gdmRes = await callApi(
      "/api/community/channels/gdm-1/messages?entry=1&window=tail&includeRefs=1",
      { headers: humanHeaders() },
    )
    expect(gdmRes.status).toBe(200)
    const gdmBody = (await gdmRes.json()) as { access: { canSend: boolean }; newBoundary: { target: { id: string } | null } }
    expect(gdmBody.access.canSend).toBe(true)
    expect(gdmBody.newBoundary.target?.id).toBe("gdm-msg-1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // 5. Explicit anchor / anchorSeq (hit & 404 CONVERSATION_ANCHOR_MISSING) & 400 newAfterSeq overflow
    budgeted.reset()
    const anchorRes = await callApi(
      "/api/community/channels/ch-text/messages?entry=1&anchorSeq=10",
      { headers: humanHeaders() },
    )
    expect(anchorRes.status).toBe(200)
    const anchorBody = (await anchorRes.json()) as { selection: { reason: string; anchorMessageId: string | null } }
    expect(anchorBody.selection.reason).toBe("explicit_anchor")
    expect(anchorBody.selection.anchorMessageId).toBeTruthy()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    budgeted.reset()
    const missingAnchorRes = await callApi(
      "/api/community/channels/ch-text/messages?entry=1&anchor=no-such-msg",
      { headers: humanHeaders() },
    )
    expect(missingAnchorRes.status).toBe(404)
    const missingAnchorBody = (await missingAnchorRes.json()) as {
      error?: { details?: string[] }
    }
    expect(missingAnchorBody.error?.details).toContain(COMMUNITY_CONVERSATION_ANCHOR_MISSING)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)

    // Default read_pointer mode (read_pointer_missing fallback -> tail)
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('alice', 'ch-text', 0, 0, 1, 'deleted-anchor-id', ?, 0, 0)`,
    ).run(new Date().toISOString())
    budgeted.reset()
    const readPtrFallbackRes = await callApi(
      "/api/community/channels/ch-text/messages?entry=1",
      { headers: humanHeaders() },
    )
    expect(readPtrFallbackRes.status).toBe(200)
    const readPtrFallbackBody = (await readPtrFallbackRes.json()) as {
      selection: { reason: string; anchorMessageId: string | null }
      newBoundary: { afterSeq: number; target: { seq: number } | null }
    }
    expect(readPtrFallbackBody.selection).toEqual({
      reason: "read_pointer_missing",
      anchorMessageId: null,
    })
    expect(readPtrFallbackBody.newBoundary.target?.seq).toBeGreaterThan(1)
    sqlite.prepare(`DELETE FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id = 'ch-text'`).run()

    budgeted.reset()
    const overflowNewRes = await callApi(
      "/api/community/channels/ch-text/messages?entry=1&window=tail&newAfterSeq=999999",
      { headers: humanHeaders() },
    )
    expect(overflowNewRes.status).toBe(400)

    // 6. Work thread (owner 200 <=4 waves/RPCs; foreign user 404 <=2 waves)
    const db = createDb(budgeted.d1)
    const wt = await queries.communityWorkThread.createWorkThread(db, "alice", {
      machineId: "m-1",
      runtime: "claude",
      title: "Entry work thread",
    })
    await queries.communityWorkThread.startWorkTurn(db, {
      channelId: wt.channelId,
      ownerUserId: "alice",
      turnId: "turn-entry-1",
    })
    await queries.communityWorkThread.completeWorkTurn(db, {
      channelId: wt.channelId,
      machineId: "m-1",
      turnId: "turn-entry-1",
      status: "completed",
      finalText: "All checks green",
      blocks: [{ kind: "text", text: "All checks green" }],
    })

    budgeted.reset()
    const wtOwnerRes = await callApi(
      `/api/community/channels/${wt.channelId}/messages?entry=1&window=tail`,
      { headers: humanHeaders() },
    )
    expect(wtOwnerRes.status).toBe(200)
    const wtOwnerBody = (await wtOwnerRes.json()) as {
      channel: { type: string }
      access: { canSend: boolean }
      newBoundary: { target: { id: string } | null }
    }
    expect(wtOwnerBody.channel.type).toBe("work_thread")
    expect(wtOwnerBody.access.canSend).toBe(true)
    expect(wtOwnerBody.newBoundary.target).toBeTruthy()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    budgeted.reset()
    const wtForeignRes = await callApi(
      `/api/community/channels/${wt.channelId}/messages?entry=1&window=tail`,
      { headers: humanHeaders("tok-outsider") },
    )
    expect(wtForeignRes.status).toBe(404)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(2)
  })

  it("forum-entry: GET /channels/:id/messages?entry=1 on forum collapses to <=5 waves & <=5 RPCs across pinned, tag, archive, and off-page reply author delta", async () => {
    // 1. Standard forum entry (pinned th-1 + ordinary th-2 + parentMessage/firstMessage/tags/participants/profiles)
    const forumRes = await callApi(
      "/api/community/channels/ch-forum/messages?entry=1&window=tail&includeRefs=1",
      { headers: humanHeaders() },
    )
    expect(forumRes.status).toBe(200)
    const forumBody = (await forumRes.json()) as {
      access: { canSend: boolean }
      forumFeed?: {
        threads: Array<{ id: string; pinnedAt?: string | null }>
        included: {
          messages: Array<{ id: string }>
          tags: Array<{ messageId: string; tag: string }>
          profiles: Array<{ id: string }>
        }
      }
    }
    expect(forumBody.access.canSend).toBe(true)
    expect(forumBody.forumFeed?.threads.map((t) => t.id)).toEqual(["th-1", "th-2"])
    expect(forumBody.forumFeed?.threads[0]?.pinnedAt).toBeTruthy()
    expect(forumBody.forumFeed?.included.messages.map((m) => m.id).sort()).toEqual([
      "fmsg-1",
      "fmsg-2",
      "tmsg-1",
    ])
    expect(forumBody.forumFeed?.included.tags.map((t) => t.tag).sort()).toEqual(["bug", "feature"])
    expect(forumBody.forumFeed?.included.profiles.some((p) => p.id === "bob")).toBe(true)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // 2. Tag-filtered forum entry
    budgeted.reset()
    const tagRes = await callApi(
      "/api/community/channels/ch-forum/messages?entry=1&window=tail&tag=bug",
      { headers: humanHeaders() },
    )
    expect(tagRes.status).toBe(200)
    const tagBody = (await tagRes.json()) as { forumFeed?: { threads: Array<{ id: string }> } }
    expect(tagBody.forumFeed?.threads.map((t) => t.id)).toEqual(["th-1"])
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

    // 3. Archived tag + off-page replyTo author delta (carol is NOT in th-1 participants or root authors)
    const earlierIso = new Date(nowMs - 30_000).toISOString()
    sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
       VALUES ('fmsg-arch', 'bob', 'Archived post', 'ch-forum', 'default', NULL, NULL, NULL, 3, ?),
              ('tmsg-offpage', 'carol', 'Off-page replied message', 'th-2', 'default', NULL, NULL, NULL, 1, ?),
              ('tmsg-reply-offpage', 'bob', 'Replying to off-page carol', 'th-2', 'default', NULL, 'tmsg-offpage', NULL, 2, ?)`,
    ).run(earlierIso, earlierIso, nowIso)
    sqlite.prepare(
      `UPDATE community_message SET deleted_at = ? WHERE id = 'tmsg-offpage'`,
    ).run(null)
    // Make tmsg-reply-offpage the first non-deleted message in th-2 while tmsg-offpage is soft-deleted? Wait:
    // keep tmsg-offpage live with seq=2 and tmsg-reply-offpage seq=1 so firstMessage (MIN seq=1) replies to seq=2 (off-page carol!).
    sqlite.prepare(`UPDATE community_message SET seq = 99 WHERE id = 'tmsg-offpage'`).run()
    sqlite.prepare(`UPDATE community_message SET seq = 1 WHERE id = 'tmsg-reply-offpage'`).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
       VALUES ('th-arch', 'srv-1', NULL, 'Archived Post', 'thread', '', 0, 'ch-forum', 'bob', 0, 0, 'fmsg-arch', ?, ?)`,
    ).run(earlierIso, earlierIso)
    sqlite.prepare(
      `INSERT INTO community_message_tag (id, message_id, channel_id, tag)
       VALUES ('tag-arch-forum', 'fmsg-arch', 'ch-forum', '__archived__')`,
    ).run()

    try {
      budgeted.reset()
      const archivedRes = await callApi(
        "/api/community/channels/ch-forum/messages?entry=1&window=tail&tag=__archived__",
        { headers: humanHeaders() },
      )
      expect(archivedRes.status).toBe(200)
      const archivedBody = (await archivedRes.json()) as { forumFeed?: { threads: Array<{ id: string }> } }
      expect(archivedBody.forumFeed?.threads.map((t) => t.id)).toEqual(["th-arch"])
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
      expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)

      budgeted.reset()
      const offPageRes = await callApi(
        "/api/community/channels/ch-forum/messages?entry=1&window=tail",
        { headers: humanHeaders() },
      )
      expect(offPageRes.status).toBe(200)
      const offPageBody = (await offPageRes.json()) as {
        forumFeed?: {
          included: {
            messages: Array<{ id: string }>
            profiles: Array<{ id: string }>
          }
        }
      }
      expect(offPageBody.forumFeed?.included.messages.some((m) => m.id === "tmsg-offpage")).toBe(true)
      expect(offPageBody.forumFeed?.included.profiles.some((p) => p.id === "carol")).toBe(true)
    } finally {
      sqlite.prepare(`DELETE FROM community_message_tag WHERE id = 'tag-arch-forum'`).run()
      sqlite.prepare(`DELETE FROM community_channel WHERE id = 'th-arch'`).run()
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('fmsg-arch', 'tmsg-offpage', 'tmsg-reply-offpage')`).run()
    }
  })

  it("include-refs: GET /channels/:id/messages?entry=1&includeRefs=1 adds 0 RPCs without refs, +1 RPC for channel/group refs, +2 RPCs for thread refs with full ACL parity", async () => {
    // Seed an isolated server + channels + group DM + soft-deleted root thread for ref resolution.
    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv-ref', 'RefHub', '4242', '', 'bob', ?)`,
    ).run(oldIso)
    sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES ('sm-ref-b', 'srv-ref', 'bob', 'owner', ?),
              ('sm-ref-a', 'srv-ref', 'alice', 'member', ?)`,
    ).run(oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private, creator_id)
       VALUES ('cat-ref-priv', 'srv-ref', 'Secret', 0, 1, 'bob')`,
    ).run()
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
       VALUES ('ch-ref-host', 'srv-ref', NULL, 'host', 'text', '', 0, NULL, 'bob', 1, 0, NULL, ?, ?),
              ('ch-ref-pub', 'srv-ref', NULL, 'lobby', 'text', '', 1, NULL, 'bob', 1, 0, NULL, ?, ?),
              ('ch-ref-priv', 'srv-ref', 'cat-ref-priv', 'vault', 'text', '', 2, NULL, 'bob', 0, 0, NULL, ?, ?),
              ('ch-ref-none', 'srv-ref', NULL, 'blocked', 'text', '', 3, NULL, 'bob', 0, 0, NULL, ?, ?),
              ('grp12345', NULL, NULL, NULL, 'group_dm', '', 0, NULL, 'alice', 1, 0, NULL, ?, ?)`,
    ).run(nowIso, oldIso, nowIso, oldIso, nowIso, oldIso, nowIso, oldIso, nowIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-ref-pn1', 'ch-ref-none', 'alice', 'poster', 'added', ?, 0),
              ('cm-ref-pn2', 'ch-ref-none', 'alice', 'perm_none', 'added', ?, 0),
              ('cm-ref-g1', 'grp12345', 'alice', 'access', 'added', ?, 0),
              ('cm-ref-g2', 'grp12345', 'bob', 'access', 'added', ?, 0)`,
    ).run(oldIso, oldIso, oldIso, nowIso)
    // Soft-deleted root message in ch-ref-pub with an existing child thread (must still resolve!)
    sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at, deleted_at)
       VALUES ('ref-root-del', 'bob', 'Soft deleted root', 'ch-ref-pub', 'default', NULL, NULL, NULL, 1, ?, ?),
              ('ref-priv-root', 'bob', 'Private root', 'ch-ref-priv', 'default', NULL, NULL, NULL, 1, ?, NULL),
              ('ref-grp-root', 'bob', 'Group root', 'grp12345', 'default', NULL, NULL, NULL, 1, ?, NULL)`,
    ).run(oldIso, nowIso, oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
       VALUES ('th-ref-del', 'srv-ref', NULL, 'Thread On Deleted Root', 'thread', '', 0, 'ch-ref-pub', 'bob', 0, 0, 'ref-root-del', ?, ?),
              ('th-ref-priv', 'srv-ref', 'cat-ref-priv', 'Secret Vault Thread', 'thread', '', 0, 'ch-ref-priv', 'bob', 0, 0, 'ref-priv-root', ?, ?),
              ('th-gdm-1', NULL, NULL, 'Group Side Thread', 'thread', '', 0, 'grp12345', 'bob', 0, 0, 'ref-grp-root', ?, ?)`,
    ).run(nowIso, oldIso, nowIso, oldIso, nowIso, oldIso)
    // Message containing only DM/work refs (rejected synchronously -> 0 extra queries!)
    sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
       VALUES ('ref-host-m1', 'bob', 'Check /.dm/bob#0002 and /.work/wt-1', 'ch-ref-host', 'default', NULL, NULL, NULL, 1, ?)`,
    ).run(nowIso)

    try {
      // 1. DM/work-only refs -> 0 extra queries (<=4 waves, <=4 RPCs)
      budgeted.reset()
      const ignoredRefsRes = await callApi(
        "/api/community/channels/ch-ref-host/messages?entry=1&window=tail&includeRefs=1",
        { headers: humanHeaders() },
      )
      expect(ignoredRefsRes.status).toBe(200)
      const ignoredBody = (await ignoredRefsRes.json()) as { refs?: { resolvedRefs: unknown[] } }
      expect(ignoredBody.refs?.resolvedRefs).toEqual([])
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
      expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(1)

      // 2. Top-level channel + unnamed group refs (public ready, private forbidden, perm_none missing, unknown server missing, group ready) -> +1 wave / +1 RPC (<=5)
      sqlite.prepare(
        `UPDATE community_message
         SET content = 'See /refhub#4242/lobby /RefHub#4242/vault /RefHub#4242/blocked /NoSuch#9999/ch /.group/grp12345'
         WHERE id = 'ref-host-m1'`,
      ).run()
      budgeted.reset()
      const chanRefsRes = await callApi(
        "/api/community/channels/ch-ref-host/messages?entry=1&window=tail&includeRefs=1",
        { headers: humanHeaders() },
      )
      expect(chanRefsRes.status).toBe(200)
      const chanRefsBody = (await chanRefsRes.json()) as {
        refs?: {
          resolvedRefs: Array<{ ref: string; status: string; serverId?: string | null; channelId?: string }>
          servers: Array<{ id: string }>
          channels: Array<{ id: string; name?: string | null }>
        }
      }
      const byRef = new Map(chanRefsBody.refs?.resolvedRefs.map((r) => [r.ref, r]))
      expect(byRef.get("/refhub#4242/lobby")).toMatchObject({ status: "ready", serverId: "srv-ref", channelId: "ch-ref-pub" })
      expect(byRef.get("/refhub#4242/vault")).toMatchObject({ status: "missing" })
      expect(byRef.get("/refhub#4242/blocked")).toMatchObject({ status: "missing" })
      expect(byRef.get("/nosuch#9999/ch")).toMatchObject({ status: "missing" })
      expect(byRef.get("/.group/grp12345")).toMatchObject({ status: "ready", serverId: null, channelId: "grp12345" })
      expect(chanRefsBody.refs?.channels.find((c) => c.id === "grp12345")?.name).toBe("Alice, Bob")
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
      expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)

      // 3. Thread refs (soft-deleted root thread + group DM thread + forbidden private-parent thread) -> folded into single ref wave (<=5 RPCs)
      sqlite.prepare(
        `UPDATE community_message
         SET content = 'Threads /RefHub#4242/lobby/#1 /RefHub#4242/vault/#1 and /.group/grp12345/#1'
         WHERE id = 'ref-host-m1'`,
      ).run()
      budgeted.reset()
      const threadRefsRes = await callApi(
        "/api/community/channels/ch-ref-host/messages?entry=1&window=tail&includeRefs=1",
        { headers: humanHeaders() },
      )
      expect(threadRefsRes.status).toBe(200)
      const threadRefsBody = (await threadRefsRes.json()) as {
        refs?: {
          resolvedRefs: Array<{ ref: string; status: string; serverId?: string | null; channelId?: string }>
          channels: Array<{ id: string }>
        }
      }
      const threadByRef = new Map(threadRefsBody.refs?.resolvedRefs.map((r) => [r.ref, r]))
      expect(threadByRef.get("/refhub#4242/lobby/#1")).toMatchObject({
        status: "ready",
        serverId: "srv-ref",
        channelId: "th-ref-del",
      })
      expect(threadByRef.get("/refhub#4242/vault/#1")).toMatchObject({ status: "missing" })
      expect(threadByRef.get("/.group/grp12345/#1")).toMatchObject({
        status: "ready",
        serverId: null,
        channelId: "th-gdm-1",
      })
      expect(threadRefsBody.refs?.channels.some((c) => c.id === "th-ref-del")).toBe(true)
      expect(threadRefsBody.refs?.channels.some((c) => c.id === "th-ref-priv")).toBe(false)
      expect(threadRefsBody.refs?.channels.some((c) => c.id === "th-gdm-1")).toBe(true)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
      expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(5)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(2)
    } finally {
      sqlite.prepare(`DELETE FROM community_channel WHERE id IN ('th-ref-del', 'th-ref-priv', 'th-gdm-1')`).run()
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('ref-host-m1', 'ref-root-del', 'ref-priv-root', 'ref-grp-root')`).run()
      sqlite.prepare(`DELETE FROM community_channel_member WHERE id IN ('cm-ref-pn1', 'cm-ref-pn2', 'cm-ref-g1', 'cm-ref-g2')`).run()
      sqlite.prepare(`DELETE FROM community_channel WHERE id IN ('ch-ref-host', 'ch-ref-pub', 'ch-ref-priv', 'ch-ref-none', 'grp12345')`).run()
      sqlite.prepare(`DELETE FROM community_category WHERE id = 'cat-ref-priv'`).run()
      sqlite.prepare(`DELETE FROM community_server_member WHERE id IN ('sm-ref-b', 'sm-ref-a')`).run()
      sqlite.prepare(`DELETE FROM community_server WHERE id = 'srv-ref'`).run()
    }
  })

  it("forum-sidebar TOCTOU: reconciles lost notify membership and deleted opener between Wave 3 and Wave 4 without 500 ZodError", async () => {
    const sidebarPath = `/api/community/servers/srv-1/channels?type=thread&parentType=forum,text&participating=true&activeWithin=${FORUM_SIDEBAR_ACTIVE_WITHIN}&limitPerParent=5&include=parentMessage&retainId=th-2`
    const originalHydration = queries.communityBatchSidebarReads.batchReadSidebarHydration
    const fmsg2Iso = new Date(nowMs - 10_000).toISOString()

    // Seed alice's notify membership on unpinned th-2 so Wave 3 actually selects th-2 before each TOCTOU mutation.
    sqlite
      .prepare(
        `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-th2-a', 'th-2', 'alice', 'notify', 'spoke', ?, 0)`,
      )
      .run(oldIso)

    try {
      // 1. Cross-wave TOCTOU: viewer loses 'notify' membership on unpinned retained thread th-2 between Wave 3 and Wave 4
      const lostNotifySpy = vi
        .spyOn(queries.communityBatchSidebarReads, "batchReadSidebarHydration")
        .mockImplementationOnce(async (db, input) => {
          expect(input.threadIds).toContain("th-2")
          const deleted = sqlite
            .prepare(`DELETE FROM community_channel_member WHERE channel_id = 'th-2' AND user_id = 'alice' AND relation = 'notify'`)
            .run()
          expect(deleted.changes).toBe(1)
          return originalHydration(db, input)
        })
      try {
        const res = await callApi(sidebarPath, { headers: humanHeaders() })
        expect(res.status).toBe(200)
        const parsed = CommunityForumSidebarEnvelopeSchema.parse(await res.json())
        expect(parsed.channels.map((c) => c.id)).toEqual(["th-1"])
        expect(parsed.canonicalChannels.map((c) => c.id)).toEqual(["th-1"])
        expect(parsed.retainedChannel).toBeNull()
        expect(parsed.retainedDisposition).toBe("genuine-negative")
        expect(parsed.resources.channels.some((c) => c.id === "th-2")).toBe(false)
        expect(parsed.resources.memberships.some((m) => m.channelId === "th-2")).toBe(false)
      } finally {
        lostNotifySpy.mockRestore()
        sqlite
          .prepare(
            `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
             VALUES ('cm-th2-a', 'th-2', 'alice', 'notify', 'spoke', ?, 0)`,
          )
          .run(oldIso)
      }

      // 2. Cross-wave TOCTOU: opener message fmsg-2 is deleted between Wave 3 and Wave 4
      const deletedOpenerSpy = vi
        .spyOn(queries.communityBatchSidebarReads, "batchReadSidebarHydration")
        .mockImplementationOnce(async (db, input) => {
          expect(input.threadIds).toContain("th-2")
          const deleted = sqlite.prepare(`DELETE FROM community_message WHERE id = 'fmsg-2'`).run()
          expect(deleted.changes).toBe(1)
          return originalHydration(db, input)
        })
      try {
        const res = await callApi(sidebarPath, { headers: humanHeaders() })
        expect(res.status).toBe(200)
        const parsed = CommunityForumSidebarEnvelopeSchema.parse(await res.json())
        expect(parsed.channels.map((c) => c.id)).toEqual(["th-1"])
        expect(parsed.canonicalChannels.map((c) => c.id)).toEqual(["th-1"])
        expect(parsed.retainedChannel).toBeNull()
        expect(parsed.retainedDisposition).toBe("genuine-negative")
        expect(parsed.resources.channels.some((c) => c.id === "th-2")).toBe(false)
        expect(parsed.resources.memberships.some((m) => m.channelId === "th-2")).toBe(false)
        expect(parsed.resources.messages.some((m) => m.id === "fmsg-2")).toBe(false)
      } finally {
        deletedOpenerSpy.mockRestore()
      }
    } finally {
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, created_at)
           VALUES ('fmsg-2', 'bob', 'Forum post 2', 'ch-forum', 'default', NULL, NULL, NULL, 2, ?)`,
        )
        .run(fmsg2Iso)
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at)
           VALUES ('th-2', 'srv-1', NULL, 'Forum post 2', 'thread', '', 0, 'ch-forum', 'bob', 1, 0, 'fmsg-2', ?, ?)`,
        )
        .run(nowIso, fmsg2Iso)
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO community_message_tag (id, message_id, channel_id, tag)
           VALUES ('tag-2', 'fmsg-2', 'ch-forum', 'feature')`,
        )
        .run()
      sqlite.prepare(`DELETE FROM community_channel_member WHERE id = 'cm-th2-a'`).run()
    }
  })

  it("bot-preflight cross-channel clientNonce reuse returns 409 both on fast non-reply path and via batchBotSendPreflight on reply", async () => {
    const preflightSpy = vi.spyOn(queries.communityBatchReads, "batchBotSendPreflight")
    sqlite
      .prepare(
        `INSERT INTO community_message (id, author_id, content, channel_id, type, mention_type, reply_to_id, embeds, seq, client_nonce, created_at)
         VALUES ('msg-bot-nonce', 'bot-1', 'first', 'th-1', 'default', NULL, NULL, NULL, 2, 'bot-batch-cross-nonce', ?)`,
      )
      .run(nowIso)
    try {
      const nonReplyRes = await callApi("/api/community/channels/ch-text/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerKeyBearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          channel: "/Wave2 Server#0001/general",
          content: { text: "reused nonce" },
          nonce: "bot-batch-cross-nonce",
        }),
      })
      expect(preflightSpy).not.toHaveBeenCalled()
      expect(nonReplyRes.status).toBe(409)
      expect(await nonReplyRes.json()).toEqual({ error: "clientNonce already used in another channel" })

      const replyRes = await callApi("/api/community/channels/ch-text/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerKeyBearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          channel: "/Wave2 Server#0001/general",
          content: { text: "reused nonce reply" },
          replyToSeq: 1,
          nonce: "bot-batch-cross-nonce",
        }),
      })
      expect(preflightSpy).toHaveBeenCalledOnce()
      expect(replyRes.status).toBe(409)
      expect(await replyRes.json()).toEqual({ error: "clientNonce already used in another channel" })
    } finally {
      preflightSpy.mockRestore()
      sqlite.prepare(`DELETE FROM community_message WHERE id = 'msg-bot-nonce'`).run()
    }
  })

  it("core-journey-19: POST /api/community/channels/:id/messages (human send) obeys tight D1-wave / RPC / burst budget", async () => {
    let createdMessageId: string | null = null
    try {
      budgeted.reset()
      const res = await callApi("/api/community/channels/ch-text/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        }),
        body: JSON.stringify({
          content: "Core journey #19 human message send",
          nonce: "core-journey-19-nonce",
        }),
      })
      const syncWaves = budgeted.counters.d1Waves
      const syncRpcs = budgeted.counters.d1Rpcs
      const syncBurst = budgeted.counters.maxParallelD1Burst
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        channelId: string
        deduped: boolean
        message: { id: string; seq: number; content: string; authorId: string }
        profiles: Array<{ id: string }>
      }
      createdMessageId = body.message.id
      expect(body.channelId).toBe("ch-text")
      expect(body.deduped).toBe(false)
      expect(body.message.id).toBeTruthy()
      expect(body.message.seq).toBe(26)
      expect(body.message.content).toBe("Core journey #19 human message send")
      expect(body.message.authorId).toBe("alice")
      expect(body.profiles.some((p) => p.id === "alice")).toBe(true)
      expect(syncWaves).toBeLessThanOrEqual(6)
      expect(syncRpcs).toBeLessThanOrEqual(10)
      expect(syncBurst).toBeLessThanOrEqual(3)
    } finally {
      await flushWaitUntil()
      if (createdMessageId) {
        sqlite.prepare(`DELETE FROM community_message WHERE id = ?`).run(createdMessageId)
      }
      sqlite.prepare(`UPDATE community_channel SET last_seq = 25, last_visible_seq = 25, message_count = 25, last_message_at = ? WHERE id = 'ch-text'`).run(nowIso)
      sqlite.prepare(`UPDATE community_mention SET read = 0 WHERE id = 'men-1'`).run()
      sqlite.prepare(`DELETE FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id = 'ch-text'`).run()
    }
  })

  it("core-journey-12: PUT /api/community/channels/:id/read obeys tight D1-wave / RPC / burst budget", async () => {
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES ('alice', 'ch-text', 0, 0, 20, 'msg-20', ?, 0, 0)`,
      )
      .run(oldIso)
    try {
      budgeted.reset()
      const res = await callApi("/api/community/channels/ch-text/read", {
        method: "PUT",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        }),
        body: JSON.stringify({ lastReadMessageId: "msg-25" }),
      })
      const syncWaves = budgeted.counters.d1Waves
      const syncRpcs = budgeted.counters.d1Rpcs
      const syncBurst = budgeted.counters.maxParallelD1Burst
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        channelId: string
        changed: boolean
        targetSeq: number
        revision: number
      }
      expect(body.channelId).toBe("ch-text")
      expect(body.changed).toBe(true)
      expect(body.targetSeq).toBe(25)
      expect(body.revision).toBeGreaterThan(0)
      expect(syncWaves).toBeLessThanOrEqual(3)
      expect(syncRpcs).toBeLessThanOrEqual(4)
      expect(syncBurst).toBeLessThanOrEqual(2)
    } finally {
      await flushWaitUntil()
      sqlite.prepare(`UPDATE community_mention SET read = 0 WHERE id = 'men-1'`).run()
      sqlite.prepare(`DELETE FROM account_channel_cursor WHERE account_id = 'alice' AND channel_id = 'ch-text'`).run()
    }
  })

  it("core-journey-24: GET /api/work/threads obeys tight D1-wave / RPC / burst budget on seeded projects and threads", async () => {
    sqlite
      .prepare(
        `INSERT INTO work_project (id, owner_user_id, machine_id, name, cwd, git_branch, default_runtime, default_model, default_effort, created_at, updated_at)
         VALUES ('wp-floor-1', 'alice', 'm-1', 'alook', '/repo/alook', 'main', 'claude', 'claude-sonnet-4-6', 'medium', ?, ?)`,
      )
      .run(oldIso, nowIso)
    sqlite
      .prepare(
        `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, last_message_at, created_at)
         VALUES ('wt-floor-active', NULL, NULL, 'Workbench active task', 'work_thread', '', 0, NULL, 'alice', 2, 0, ?, ?),
                ('wt-floor-archived', NULL, NULL, 'Workbench archived task', 'work_thread', '', 0, NULL, 'alice', 1, 0, ?, ?)`,
      )
      .run(nowIso, oldIso, oldIso, oldIso)
    sqlite
      .prepare(
        `INSERT INTO work_thread_meta (channel_id, owner_user_id, project_id, machine_id, cwd, git_branch, runtime, model, effort, status, archived_at, meta_message_ids_json, created_at, updated_at)
         VALUES ('wt-floor-active', 'alice', 'wp-floor-1', 'm-1', '/repo/alook', 'main', 'claude', 'claude-sonnet-4-6', 'medium', 'idle', NULL, '[]', ?, ?),
                ('wt-floor-archived', 'alice', 'wp-floor-1', 'm-1', '/repo/alook', 'main', 'claude', 'claude-sonnet-4-6', 'medium', 'idle', ?, '[]', ?, ?)`,
      )
      .run(oldIso, nowIso, nowIso, oldIso, oldIso)
    try {
      budgeted.reset()
      const res = await callApi("/api/work/threads", {
        headers: humanHeaders("tok-alice"),
      })
      const syncWaves = budgeted.counters.d1Waves
      const syncRpcs = budgeted.counters.d1Rpcs
      const syncBurst = budgeted.counters.maxParallelD1Burst
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        projects: Array<{ id: string; name: string }>
        threads: Array<{ channelId: string; projectId: string | null }>
      }
      expect(body.projects.some((p) => p.id === "wp-floor-1" && p.name === "alook")).toBe(true)
      expect(body.threads.some((t) => t.channelId === "wt-floor-active" && t.projectId === "wp-floor-1")).toBe(true)
      expect(body.threads.some((t) => t.channelId === "wt-floor-archived")).toBe(false)
      expect(syncWaves).toBeLessThanOrEqual(2)
      expect(syncRpcs).toBeLessThanOrEqual(3)
      expect(syncBurst).toBeLessThanOrEqual(2)
    } finally {
      sqlite.prepare(`DELETE FROM work_thread_meta WHERE channel_id IN ('wt-floor-active', 'wt-floor-archived')`).run()
      sqlite.prepare(`DELETE FROM community_channel WHERE id IN ('wt-floor-active', 'wt-floor-archived')`).run()
      sqlite.prepare(`DELETE FROM work_project WHERE id = 'wp-floor-1'`).run()
    }
  })

  it("core-journey-28: GET /api/community/schedule/events obeys tight D1-wave / RPC / burst budget on seeded events and runs", async () => {
    const start1Ms = nowMs + 3_600_000
    const start2Ms = nowMs + 7_200_000
    const fromIso = new Date(nowMs - 86_400_000).toISOString()
    const toIso = new Date(nowMs + 7 * 86_400_000).toISOString()
    sqlite
      .prepare(
        `INSERT INTO community_schedule_event (id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes, time_zone, recurrence_json, occurrence_count, next_run_at_ms, source_message_id, source_channel_id, version, created_at_ms, updated_at_ms)
         VALUES ('sch-floor-1', 'alice', 'bot-1', 'Daily standup check', 'Check infra status', ?, 30, 'UTC', '{"frequency":"daily","interval":1}', 1, ?, 'msg-24', 'ch-text', 1, ?, ?),
                ('sch-floor-2', 'alice', 'bot-1', 'Thread triage sync', 'Review thread replies', ?, 15, 'UTC', NULL, 1, ?, 'tmsg-1', 'th-1', 1, ?, ?)`,
      )
      .run(start1Ms, start1Ms, nowMs, nowMs, start2Ms, start2Ms, nowMs, nowMs)
    sqlite
      .prepare(
        `INSERT INTO community_schedule_run (id, owner_user_id, event_id, event_version, bot_user_id, scheduled_at_ms, source_message_id, source_channel_id, title_snapshot, description_snapshot, status, last_error, acked_at_ms, ack_result, created_at_ms, updated_at_ms)
         VALUES ('srun-floor-1', 'alice', 'sch-floor-1', 1, 'bot-1', ?, 'msg-24', 'ch-text', 'Daily standup check', 'Check infra status', 'completed', NULL, ?, 'ok', ?, ?),
                ('srun-floor-2', 'alice', 'sch-floor-2', 1, 'bot-1', ?, 'tmsg-1', 'th-1', 'Thread triage sync', 'Review thread replies', 'dispatched', NULL, NULL, NULL, ?, ?)`,
      )
      .run(start1Ms, nowMs, nowMs, nowMs, start2Ms, nowMs, nowMs)
    try {
      budgeted.reset()
      const res = await callApi(
        `/api/community/schedule/events?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`,
        { headers: humanHeaders("tok-alice") },
      )
      const syncWaves = budgeted.counters.d1Waves
      const syncRpcs = budgeted.counters.d1Rpcs
      const syncBurst = budgeted.counters.maxParallelD1Burst
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        events: Array<{
          id: string
          sourceMessage: { status: string; ref: string | null }
          lastExecution: { status: string } | null
        }>
        occurrences: Array<{ eventId: string }>
        creators: Array<{ id: string }>
      }
      expect(body.events).toHaveLength(2)
      const byId = new Map(body.events.map((e) => [e.id, e]))
      expect(byId.get("sch-floor-1")).toMatchObject({
        sourceMessage: { status: "accessible", ref: "/Wave2 Server#0001/general#24" },
        lastExecution: { status: "completed" },
      })
      expect(byId.get("sch-floor-2")).toMatchObject({
        sourceMessage: { status: "accessible", ref: "/Wave2 Server#0001/ideas/#1#1" },
        lastExecution: { status: "dispatched" },
      })
      expect(body.occurrences.length).toBeGreaterThanOrEqual(2)
      expect(body.creators.some((c) => c.id === "bot-1")).toBe(true)
      expect(syncWaves).toBeLessThanOrEqual(6)
      expect(syncRpcs).toBeLessThanOrEqual(7)
      expect(syncBurst).toBeLessThanOrEqual(2)
    } finally {
      sqlite.prepare(`DELETE FROM community_schedule_run WHERE id IN ('srun-floor-1', 'srun-floor-2')`).run()
      sqlite.prepare(`DELETE FROM community_schedule_event WHERE id IN ('sch-floor-1', 'sch-floor-2')`).run()
    }
  })
})
