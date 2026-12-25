import type { DatabaseSync } from "node:sqlite"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  CommunityChannelResourceSchema,
} from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../shared/test/helpers/budget-d1"
import { app } from "../app"
import { createDmThreadForOwnerBot } from "../services/create-channels"
import { handleHumanSend } from "../services/message-send"
import type { ApiEnv } from "../types"

const SECRET = "dm-sidechat-api-test-secret"

describe("DM sidechat pure-reuse API routes", () => {
  let sqlite: DatabaseSync
  let env: ApiEnv
  let botKey: string
  let inactiveBotKey: string
  let deletedOwnerBotKey: string
  const wakeCommands: Array<{ type: string; agentId?: string; unreadNotice?: { channel?: string; channelId?: string } }> = []

  const nowIso = new Date().toISOString()
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString()
  const humanHeaders = (token: string) => ({
    cookie: signBetterAuthSessionCookie(token, SECRET),
    origin: "http://localhost:3000",
    "content-type": "application/json",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  })
  const botHeaders = (key = botKey) => ({
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  })
  const api = async (path: string, init?: RequestInit) => {
    const bg: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => bg.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext
    const res = await app.fetch(new Request(`http://localhost:3000${path}`, init), env, ctx)
    if (bg.length) await Promise.allSettled(bg)
    return res
  }

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt) VALUES
        ('owner_u', 'Alice', 'alice@side.test', 1, '${nowIso}', '${nowIso}', '1001', 0, NULL, NULL),
        ('other_u', 'Bob', 'bob@side.test', 1, '${nowIso}', '${nowIso}', '1002', 0, NULL, NULL),
        ('del_owner', 'Ghost', 'ghost@side.test', 1, '${nowIso}', '${nowIso}', '1009', 0, NULL, '${nowIso}'),
        ('bot_1', 'Cecilia', 'bot1@side.test', 1, '${nowIso}', '${nowIso}', '7971', 1, 'owner_u', NULL),
        ('bot_off', 'Sleepy', 'bot2@side.test', 1, '${nowIso}', '${nowIso}', '7972', 1, 'owner_u', NULL),
        ('bot_other', 'OtherBot', 'bot3@side.test', 1, '${nowIso}', '${nowIso}', '7973', 1, 'other_u', NULL),
        ('bot_del', 'OrphanBot', 'bot4@side.test', 1, '${nowIso}', '${nowIso}', '7974', 1, 'del_owner', NULL);
      INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES
        ('s1', 'tok-owner', 'owner_u', '${futureIso}', '${nowIso}', '${nowIso}'),
        ('s2', 'tok-other', 'other_u', '${futureIso}', '${nowIso}', '${nowIso}');
      INSERT INTO community_machine (id, user_id, display_name, status, available_runtimes, last_seen_at, created_at, updated_at) VALUES
        ('m_owner', 'owner_u', 'Mac', 'online',
         '[{"id":"claude-code","label":"Claude","available":true,"models":[]}]', '${nowIso}', '${nowIso}', '${nowIso}'),
        ('m_del', 'del_owner', 'GhostMac', 'online', '[]', '${nowIso}', '${nowIso}', '${nowIso}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('bot_1', 'm_owner', 'claude-code', 1, '${nowIso}'),
        ('bot_off', 'm_owner', 'claude-code', 0, '${nowIso}'),
        ('bot_other', 'm_owner', 'claude-code', 1, '${nowIso}'),
        ('bot_del', 'm_del', 'claude-code', 1, '${nowIso}');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_1', 'owner_u', 'bot_1', 'accepted', '${nowIso}', '${nowIso}'),
        ('fr_2', 'owner_u', 'other_u', 'accepted', '${nowIso}', '${nowIso}'),
        ('fr_4', 'owner_u', 'bot_other', 'accepted', '${nowIso}', '${nowIso}');
      INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
        ('dm_bot', NULL, NULL, 'dm', '${nowIso}'),
        ('dm_bot_off', NULL, NULL, 'dm', '${nowIso}'),
        ('dm_human', NULL, NULL, 'dm', '${nowIso}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm1', 'dm_bot', 'owner_u', 'access', '${nowIso}'), ('cm2', 'dm_bot', 'bot_1', 'access', '${nowIso}'),
        ('cm5', 'dm_bot_off', 'owner_u', 'access', '${nowIso}'), ('cm6', 'dm_bot_off', 'bot_off', 'access', '${nowIso}'),
        ('cm3', 'dm_human', 'owner_u', 'access', '${nowIso}'), ('cm4', 'dm_human', 'other_u', 'access', '${nowIso}');
    `)
    const d1Wrap = createBudgetedD1(sqlite)
    const wsFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init)
      const url = new URL(req.url)
      if (url.pathname.includes("rate-limit")) return Response.json({ allowed: true, remaining: 100, retryAfterSec: 0 })
      const text = await req.clone().text().catch(() => "")
      if (text) {
        const parsed = JSON.parse(text) as {
          type?: string
          agentId?: string
          unreadNotice?: { channel?: string; channelId?: string }
          commands?: typeof wakeCommands
        }
        if (parsed.type === "agent:wake") wakeCommands.push(parsed as (typeof wakeCommands)[number])
        if (Array.isArray(parsed.commands)) {
          for (const cmd of parsed.commands) if (cmd.type === "agent:wake") wakeCommands.push(cmd)
        }
      }
      return Response.json({ ok: true, attempted: 1, delivered: 1, failedUserIds: [], online: [], offline: [] })
    }
    env = {
      DB: d1Wrap.d1, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "http://localhost:3000",
      WS_DO_WORKER: { fetch: wsFetch }, WS_SERVER: { idFromName: () => "do", get: () => ({ fetch: wsFetch }) },
    } as unknown as ApiEnv
    const db = createDb(d1Wrap.d1)
    const mint = (agentId: string, userId = "owner_u", machineId = "m_owner") =>
      queries.communityMachine.mintAgentRunnerKey(db, { userId, machineId, agentId })
    botKey = (await mint("bot_1")).runnerKey
    inactiveBotKey = (await mint("bot_off")).runnerKey
    deletedOwnerBotKey = (await mint("bot_del", "del_owner", "m_del")).runnerKey
  })

  afterAll(() => sqlite.close())

  it.each([
    ["human + parentChannelId", "owner", { type: "thread", parentChannelId: "dm_bot", name: "Plan A" }, 201, "/.dm/Cecilia#7971/#1"],
    ["human + botId default name", "owner", { type: "thread", botId: "bot_1" }, 201, "/.dm/Cecilia#7971/#2"],
    ["bot + botId (no parentChannelId)", "bot", { type: "thread", botId: "bot_1", name: "Clone 1" }, 201, "/.dm/Alice#1001/#3"],
    ["bot + parentChannelId", "bot", { type: "thread", parentChannelId: "dm_bot", name: "Clone 2" }, 201, "/.dm/Alice#1001/#4"],
    ["empty name -> 400", "owner", { type: "thread", parentChannelId: "dm_bot", name: "  " }, 400, null],
    ["missing parent & botId -> 400", "owner", { type: "thread", parentChannelId: "", botId: "" }, 400, null],
    ["human<->human DM -> 403", "owner", { type: "thread", parentChannelId: "dm_human", name: "No" }, 403, null],
    ["non-owned bot -> 403", "owner", { type: "thread", botId: "bot_other", name: "No" }, 403, null],
    ["inactive bot -> 403", "owner", { type: "thread", botId: "bot_off", name: "No" }, 403, null],
    ["bot passing other botId -> 403", "bot", { type: "thread", botId: "bot_other", name: "No" }, 403, null],
    ["bot passing wrong parent -> 403", "bot", { type: "thread", parentChannelId: "dm_human", name: "No" }, 403, null],
    ["inactive bot actor -> 401", "inactiveBot", { type: "thread", botId: "bot_off", name: "No" }, 401, null],
    ["bot non-DM-thread create -> 403", "bot", { type: "text", serverId: "s1", name: "nope" }, 403, null],
    ["human JSON null body -> 400", "owner", null, 400, null],
    ["bot JSON primitive body -> 403", "bot", 123, 403, null],
    ["bot with soft-deleted owner -> 401", "deletedOwnerBot", { type: "thread", botId: "bot_del", name: "Ghost" }, 401, null],
  ])("POST /api/community/channels matrix: %s", async (_label, who, payload, status, expectedRef) => {
    const headers =
      who === "owner"
        ? humanHeaders("tok-owner")
        : botHeaders(who === "inactiveBot" ? inactiveBotKey : who === "deletedOwnerBot" ? deletedOwnerBotKey : botKey)
    const res = await api("/api/community/channels", { method: "POST", headers, body: JSON.stringify(payload) })
    expect(res.status).toBe(status)
    if (status === 201) {
      const json = (await res.json()) as Record<string, unknown>
      expect(CommunityChannelResourceSchema.parse(json).parentChannelId).toBe("dm_bot")
      expect(json.ref).toBe(expectedRef)
    }
  })

  it("supports listing, hasSidechats, entry, rename, delete-403, inbox isolation, --ask, and approval routing", async () => {
    // 1. DMs hasSidechats + GET /:id canCreateDiscussion + ?entry=1 + GET /:id/threads
    const dmsRes = await api("/api/community/users/me/dms", { headers: humanHeaders("tok-owner") })
    const dmsJson = (await dmsRes.json()) as { conversations: Array<{ id: string; hasSidechats?: boolean }> }
    expect(dmsJson.conversations.find((d) => d.id === "dm_bot")?.hasSidechats).toBe(true)
    expect(dmsJson.conversations.find((d) => d.id === "dm_human")?.hasSidechats).toBeUndefined()

    const getJson = async <T>(path: string, headers: Record<string, string>) =>
      (await (await api(path, { headers })).json()) as T
    const botDmItem = await getJson<{ access: { canSend: boolean; canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_bot", humanHeaders("tok-owner"),
    )
    const inactiveBotDmItem = await getJson<{ access: { canSend: boolean; canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_bot_off", humanHeaders("tok-owner"),
    )
    const humanDmItem = await getJson<{ access: { canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_human", humanHeaders("tok-owner"),
    )
    expect(botDmItem.access.canCreateDiscussion).toBe(true)
    expect(inactiveBotDmItem.access).toMatchObject({ canSend: true, canCreateDiscussion: false })
    expect(humanDmItem.access.canCreateDiscussion).toBe(false)

    // P2: conversation-entry aligns canCreateDiscussion (active vs inactive owned bot) + 0 funnel rows.
    const dmEntry = await getJson<{ access: { canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_bot?entry=1", humanHeaders("tok-owner"),
    )
    const dmOffEntry = await getJson<{ access: { canSend: boolean; canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_bot_off?entry=1", humanHeaders("tok-owner"),
    )
    expect(dmEntry.access.canCreateDiscussion).toBe(true)
    expect(dmOffEntry.access).toMatchObject({ canSend: true, canCreateDiscussion: false })
    const funnelCount = (sqlite.prepare("SELECT COUNT(*) AS c FROM community_funnel_analytics_event").get() as { c: number }).c
    expect(funnelCount).toBe(0)
    // Soft-deleted owner bot fails closed at service layer too (403) and creates 0 DM rows.
    const delOwnerRes = await createDmThreadForOwnerBot(
      { db: createDb(env.DB), env },
      { kind: "bot", userId: "bot_del", ownerUserId: "del_owner", machineId: "m_del", isActive: true },
      { botId: "bot_del", name: "Ghost" },
    )
    expect(delOwnerRes).toMatchObject({ ok: false, status: 403 })
    const ghostDm = sqlite.prepare("SELECT COUNT(*) AS c FROM community_channel_member WHERE user_id = 'bot_del'").get() as { c: number }
    expect(ghostDm.c).toBe(0)

    const botThreads = await getJson<{ threads: Array<{ id: string; name: string }> }>(
      "/api/community/channels/dm_bot/threads", humanHeaders("tok-owner"),
    )
    const humanThreads = await getJson<{ threads: unknown[] }>(
      "/api/community/channels/dm_human/threads", humanHeaders("tok-owner"),
    )
    expect(botThreads.threads.length).toBe(4)
    expect(humanThreads.threads).toEqual([])
    const th1 = botThreads.threads.find((t) => t.name === "Plan A")!.id
    const th2 = botThreads.threads.find((t) => t.name === "New chat")!.id

    const entryRes = await api(`/api/community/channels/${th1}?entry=1`, { headers: humanHeaders("tok-owner") })
    expect(entryRes.status).toBe(200)

    // 2. CLI thread listing, recent listing, bot rename by canonical ref, and DELETE 403
    const dmRefParam = encodeURIComponent("/.dm/Alice#1001")
    const cliChild = await getJson<{ channels: Array<{ ref: string }> }>(
      `/api/community/servers/resolve/channels?channel=${dmRefParam}`, botHeaders(),
    )
    expect(cliChild.channels.some((c) => c.ref === "/.dm/Alice#1001/#1")).toBe(true)
    const cliRecent = await getJson<{ channels: Array<{ ref: string }> }>(
      "/api/community/servers/channels?view=recent", botHeaders(),
    )
    expect(cliRecent.channels.some((c) => c.ref === "/.dm/Alice#1001/#1")).toBe(true)

    const renameRes = await api(`/api/community/channels/resolve?ref=${encodeURIComponent("/.dm/Alice#1001/#1")}`, {
      method: "PATCH", headers: botHeaders(), body: JSON.stringify({ name: "Renamed Sidechat" }),
    })
    expect(renameRes.status).toBe(200)
    const delRes = await api(`/api/community/channels/${th1}`, { method: "DELETE", headers: humanHeaders("tok-owner") })
    expect(delRes.status).toBe(403)

    // 3. P0 #1 (Web-send & canonical-ref wakes emit recipient-perspective ref) + P0 #5 & P1 #1 (excludeDmChildThreads & scoped ackCursors)
    const sendHuman = (chId: string, content: string) => api(`/api/community/channels/${chId}/messages`, {
      method: "POST", headers: humanHeaders("tok-owner"), body: JSON.stringify({ content }),
    })
    wakeCommands.length = 0
    await sendHuman(th1, "clone msg")
    expect(wakeCommands.some((w) => w.agentId === "bot_1" && w.unreadNotice?.channel === "/.dm/Alice#1001/#1")).toBe(true)

    wakeCommands.length = 0
    const refBg: Promise<unknown>[] = []
    const refSendRes = await handleHumanSend(
      {
        db: createDb(env.DB),
        env,
        executionCtx: {
          waitUntil: (p: Promise<unknown>) => refBg.push(p),
          passThroughOnException: () => {},
        } as unknown as ExecutionContext,
      },
      "owner_u",
      { ref: "/.dm/Cecilia#7971/#2" },
      { content: "main msg" },
      BUSINESS_SCHEMA_VERSION,
    )
    if (refBg.length) await Promise.allSettled(refBg)
    expect(refSendRes.status).toBe(201)
    expect(wakeCommands.some((w) => w.agentId === "bot_1" && w.unreadNotice?.channel === "/.dm/Alice#1001/#2")).toBe(true)
    expect(wakeCommands.some((w) => w.unreadNotice?.channel === "/.dm/Cecilia#7971/#2")).toBe(false)

    await sendHuman("dm_bot", "top dm msg")
    const mainPull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        excludeDmChildThreads: true,
        ackPulled: true,
        ackCursors: [
          { channel: "/.dm/Alice#1001/#1", channelId: th1, seq: 1 },
          { channel: "/.dm/Alice#1001/#2", seq: 1 },
        ],
      }),
    })).json()) as { messages: Array<{ content: { text: string } }>; ackFailed?: Array<{ code: string }> }
    expect(mainPull.messages.map((m) => m.content.text)).toEqual(["top dm msg"])
    expect(mainPull.ackFailed?.map((f) => f.code)).toEqual(["forbidden", "forbidden"])

    const clonePull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        channelId: th1,
        ackPulled: true,
        ackCursors: [{ channel: "/.dm/Alice#1001", channelId: "dm_bot", seq: 5 }],
      }),
    })).json()) as {
      messages: Array<{ channel: string; seq: string; content: { text: string } }>
      ackFailed?: Array<{ code: string }>
    }
    expect(clonePull.messages).toHaveLength(1)
    expect(clonePull.messages[0]!.content.text).toBe("clone msg")
    expect(clonePull.messages[0]!.channel).toBe("/.dm/Alice#1001/#1")
    expect(clonePull.ackFailed?.[0]?.code).toBe("forbidden")

    const foreignPull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(), body: JSON.stringify({ channelId: "dm_human" }),
    })).json()) as { messages: unknown[] }
    expect(foreignPull.messages).toEqual([])

    // P0 #2: reject { type: "thread", messageId } on human<->human DM and bot createThreadIfMissing on /.dm/<peer>/#<seq>.
    const dmHumanMsg = (await (await sendHuman("dm_human", "hi bob")).json()) as { message: { id: string } }
    const dmThreadByMsg = await api("/api/community/channels", {
      method: "POST", headers: humanHeaders("tok-owner"),
      body: JSON.stringify({ type: "thread", messageId: dmHumanMsg.message.id, name: "Forbidden" }),
    })
    expect(dmThreadByMsg.status).toBe(400)
    const botAutoThread = await api("/api/community/channels/resolve/messages", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({ channel: "/.dm/Alice#1001/#5", content: { text: "sneaky" } }),
    })
    expect(botAutoThread.status).toBe(404)

    // 4. Unassigned & explicitly-mentioned --ask decision cards in DM child thread (covers both branches in message-create.ts)
    const askRes = await api("/api/community/channels/resolve/messages", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        channel: "/.dm/Alice#1001/#1",
        content: { text: "" },
        question: { summary: "Need choice", questions: [{ question: "Pick one?", options: [{ label: "A" }, { label: "B" }] }] },
      }),
    })
    expect(askRes.status).toBe(200)
    const askMentionRes = await api("/api/community/channels/resolve/messages", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        channel: "/.dm/Alice#1001/#1",
        content: { text: "" },
        question: {
          summary: "Explicit",
          mentions: ["@Alice#1001"],
          questions: [{ question: "Pick?", options: [{ label: "X" }, { label: "Y" }] }],
        },
      }),
    })
    expect(askMentionRes.status).toBe(200)
    const attnRes = await api("/api/community/users/me/attention", { headers: humanHeaders("tok-owner") })
    expect(attnRes.status).toBe(200)
    expect(((await attnRes.json()) as { scopes: Array<{ channelId: string }> }).scopes.some((s) => s.channelId === th1)).toBe(true)

    // 5. Approval cards (bot creation + server setup) routed to targetChannelId + hydrated in window + 403 invalid target
    const bcRes = await api("/api/community/bots/creation-requests", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        requestId: "bc_req_1", targetChannelId: th1,
        bots: [{ name: "SubBot", machineId: "m_owner", backendId: "claude-code", reason: "help" }],
      }),
    })
    expect(bcRes.status).toBe(201)
    expect(((await bcRes.json()) as { dmRef: string }).dmRef).toBe("/.dm/Alice#1001/#1")
    const bcBad = await api("/api/community/bots/creation-requests", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        requestId: "bc_req_2", targetChannelId: "dm_human",
        bots: [{ name: "SubBot2", machineId: "m_owner", backendId: "claude-code", reason: "bad" }],
      }),
    })
    expect(bcBad.status).toBe(403)

    const ssRes = await api("/api/community/servers/setup-requests", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({ requestId: "ss_req_1", name: "SideLab", reason: "lab", targetChannelId: th1 }),
    })
    expect(ssRes.status).toBe(201)
    expect(((await ssRes.json()) as { dmRef: string }).dmRef).toBe("/.dm/Alice#1001/#1")
    const ssBad = await api("/api/community/servers/setup-requests", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({ requestId: "ss_req_2", name: "BadLab", reason: "bad", targetChannelId: "dm_human" }),
    })
    expect(ssBad.status).toBe(403)

    const win = (await (await api(`/api/community/channels/${th1}/messages`, { headers: humanHeaders("tok-owner") })).json()) as {
      messages: Array<{ type: string; embeds?: unknown[] }>
    }
    expect(win.messages.some((m) => m.type === "question")).toBe(true)
    expect(win.messages.length).toBeGreaterThanOrEqual(4)

    // P0 #4: blocked friendship rejects DM sidechat creation with 403.
    sqlite.exec("UPDATE community_friendship SET status = 'blocked' WHERE id = 'fr_1'")
    const blockedCreate = await api("/api/community/channels", {
      method: "POST", headers: humanHeaders("tok-owner"),
      body: JSON.stringify({ type: "thread", parentChannelId: "dm_bot", name: "Blocked" }),
    })
    expect(blockedCreate.status).toBe(403)
  })
})
