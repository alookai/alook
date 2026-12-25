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
import type { ApiEnv } from "../types"

const SECRET = "dm-sidechat-api-test-secret"

describe("DM sidechat pure-reuse API routes", () => {
  let sqlite: DatabaseSync
  let env: ApiEnv
  let botKey: string
  let inactiveBotKey: string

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
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId) VALUES
        ('owner_u', 'Alice', 'alice@side.test', 1, '${nowIso}', '${nowIso}', '1001', 0, NULL),
        ('other_u', 'Bob', 'bob@side.test', 1, '${nowIso}', '${nowIso}', '1002', 0, NULL),
        ('bot_1', 'Cecilia', 'bot1@side.test', 1, '${nowIso}', '${nowIso}', '7971', 1, 'owner_u'),
        ('bot_off', 'Sleepy', 'bot2@side.test', 1, '${nowIso}', '${nowIso}', '7972', 1, 'owner_u'),
        ('bot_other', 'OtherBot', 'bot3@side.test', 1, '${nowIso}', '${nowIso}', '7973', 1, 'other_u');
      INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt) VALUES
        ('s1', 'tok-owner', 'owner_u', '${futureIso}', '${nowIso}', '${nowIso}'),
        ('s2', 'tok-other', 'other_u', '${futureIso}', '${nowIso}', '${nowIso}');
      INSERT INTO community_machine (id, user_id, display_name, status, available_runtimes, last_seen_at, created_at, updated_at) VALUES
        ('m_owner', 'owner_u', 'Mac', 'online',
         '[{"id":"claude-code","label":"Claude","available":true,"models":[]}]', '${nowIso}', '${nowIso}', '${nowIso}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('bot_1', 'm_owner', 'claude-code', 1, '${nowIso}'),
        ('bot_off', 'm_owner', 'claude-code', 0, '${nowIso}'),
        ('bot_other', 'm_owner', 'claude-code', 1, '${nowIso}');
      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_1', 'owner_u', 'bot_1', 'accepted', '${nowIso}', '${nowIso}'),
        ('fr_2', 'owner_u', 'other_u', 'accepted', '${nowIso}', '${nowIso}'),
        ('fr_3', 'owner_u', 'bot_off', 'accepted', '${nowIso}', '${nowIso}'),
        ('fr_4', 'owner_u', 'bot_other', 'accepted', '${nowIso}', '${nowIso}');
      INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
        ('dm_bot', NULL, NULL, 'dm', '${nowIso}'),
        ('dm_human', NULL, NULL, 'dm', '${nowIso}');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm1', 'dm_bot', 'owner_u', 'access', '${nowIso}'), ('cm2', 'dm_bot', 'bot_1', 'access', '${nowIso}'),
        ('cm3', 'dm_human', 'owner_u', 'access', '${nowIso}'), ('cm4', 'dm_human', 'other_u', 'access', '${nowIso}');
    `)
    const d1Wrap = createBudgetedD1(sqlite)
    const wsFetch = async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname.includes("rate-limit")) return Response.json({ allowed: true, remaining: 100, retryAfterSec: 0 })
      return Response.json({ ok: true, delivered: 1, failedUserIds: [], online: [], offline: [] })
    }
    env = {
      DB: d1Wrap.d1, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: "http://localhost:3000",
      WS_DO_WORKER: { fetch: wsFetch }, WS_SERVER: { idFromName: () => "do", get: () => ({ fetch: wsFetch }) },
    } as unknown as ApiEnv
    const db = createDb(d1Wrap.d1)
    const mint = (agentId: string) =>
      queries.communityMachine.mintAgentRunnerKey(db, { userId: "owner_u", machineId: "m_owner", agentId })
    botKey = (await mint("bot_1")).runnerKey
    inactiveBotKey = (await mint("bot_off")).runnerKey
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
  ])("POST /api/community/channels matrix: %s", async (_label, who, payload, status, expectedRef) => {
    const headers = who === "owner" ? humanHeaders("tok-owner") : botHeaders(who === "inactiveBot" ? inactiveBotKey : botKey)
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
    const botDmItem = await getJson<{ access: { canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_bot", humanHeaders("tok-owner"),
    )
    const humanDmItem = await getJson<{ access: { canCreateDiscussion: boolean } }>(
      "/api/community/channels/dm_human", humanHeaders("tok-owner"),
    )
    expect(botDmItem.access.canCreateDiscussion).toBe(true)
    expect(humanDmItem.access.canCreateDiscussion).toBe(false)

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

    // 3. Inbox pull isolation: excludeChannelIds vs channelId + fail-closed foreign id
    const sendHuman = (chId: string, content: string) => api(`/api/community/channels/${chId}/messages`, {
      method: "POST", headers: humanHeaders("tok-owner"), body: JSON.stringify({ content }),
    })
    await sendHuman(th1, "clone msg")
    await sendHuman(th2, "main msg")

    const mainPull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(), body: JSON.stringify({ excludeChannelIds: [th1], ackPulled: true }),
    })).json()) as { messages: Array<{ content: { text: string } }> }
    expect(mainPull.messages.map((m) => m.content.text)).toEqual(["main msg"])

    const clonePull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(), body: JSON.stringify({ channelId: th1, ackPulled: true }),
    })).json()) as { messages: Array<{ channel: string; seq: string; content: { text: string } }> }
    expect(clonePull.messages).toHaveLength(1)
    expect(clonePull.messages[0]!.content.text).toBe("clone msg")
    expect(clonePull.messages[0]!.channel).toBe("/.dm/Alice#1001/#1")

    const foreignPull = (await (await api("/api/community/users/me/inbox/pull", {
      method: "POST", headers: botHeaders(), body: JSON.stringify({ channelId: "dm_human" }),
    })).json()) as { messages: unknown[] }
    expect(foreignPull.messages).toEqual([])

    // 4. Unassigned --ask decision card in DM child thread defaults assignee to owner
    const askRes = await api("/api/community/channels/resolve/messages", {
      method: "POST", headers: botHeaders(),
      body: JSON.stringify({
        channel: "/.dm/Alice#1001/#1",
        content: { text: "" },
        question: { summary: "Need choice", questions: [{ question: "Pick one?", options: [{ label: "A" }, { label: "B" }] }] },
      }),
    })
    expect(askRes.status).toBe(200)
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
  })
})
