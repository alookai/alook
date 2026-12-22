import { createHmac } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, WS_EVENTS } from "@alook/shared"
import { advanceCursor } from "@alook/shared/messaging-kernel"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { communityAttachment, communityChannelMember, communityMessageAttachment } from "../../../../shared/src/db/community-schema"
import { communityBotBinding, communityMachine } from "../../../../shared/src/db/community-machine-schema"
import { session, user } from "../../../../shared/src/db/schema"
import { createMigratedDb } from "../../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../../types"

let database: ReturnType<typeof createMigratedDb>

const mocks = vi.hoisted(() => ({
  dispatchWorkCommand: vi.fn(),
  broadcastToUserSafe: vi.fn(),
  fanOutToUsers: vi.fn(),
  broadcastDeliveriesSafe: vi.fn(),
  dispatchCommittedMessage: vi.fn(),
  resolveBotAuth: vi.fn(),
  resolveWorkThreadMachineAuth: vi.fn(),
  r2Delete: vi.fn(),
}))

vi.mock("../../services/db", () => ({
  getDb: () => database.db,
  getPrimaryDb: () => database.db,
  withD1Retry: async <T>(op: () => Promise<T>) => op(),
}))
vi.mock("../../services/bot-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/bot-auth")>()
  return {
    ...actual,
    resolveWorkThreadMachineActor: async (_db: unknown, token: string, workThreadId: string) =>
      mocks.resolveWorkThreadMachineAuth(token, workThreadId),
    resolveBotActor: async (_db: unknown, token: string) => mocks.resolveBotAuth(token),
  }
})
vi.mock("../../services/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/rate-limit")>()
  return {
    ...actual,
    checkRateLimit: async () => ({ allowed: true }),
  }
})
vi.mock("../../services/work-thread", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/work-thread")>()
  return {
    ...actual,
    dispatchWorkCommand: mocks.dispatchWorkCommand,
    scheduleWorkSessionClose: (
      env: unknown,
      _ctx: unknown,
      machineId: string | null | undefined,
      channelId: string,
      opts?: { cleanupScratch?: boolean },
    ) => {
      if (!machineId) return
      void mocks.dispatchWorkCommand(env, machineId, {
        type: "work:session_close",
        channelId,
        ...(opts?.cleanupScratch ? { cleanupScratch: true } : {}),
      })
    },
  }
})
vi.mock("../../services/fanout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/fanout")>()
  return {
    ...actual,
    broadcastToUserSafe: mocks.broadcastToUserSafe,
    fanOutToUsers: mocks.fanOutToUsers,
    broadcastDeliveriesSafe: mocks.broadcastDeliveriesSafe,
  }
})
vi.mock("../../services/message-dispatcher", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/message-dispatcher")>()
  return {
    ...actual,
    dispatchCommittedMessage: mocks.dispatchCommittedMessage,
  }
})

import { app } from "../../app"
import { handleBotSend } from "../../services/message-send-bot"
import { resolveTargetForMember } from "../../services/resolve-ref"

const SECRET = "work-channel-agent-test-secret"

function makeCookie(token = "tok_wca"): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function makeEnv(): ApiEnv {
  return {
    DB: {} as D1Database,
    BETTER_AUTH_SECRET: SECRET,
    COMMUNITY_MEDIA: {
      delete: mocks.r2Delete,
      head: vi.fn().mockResolvedValue(null),
      put: vi.fn(async (_key: string, value: File | Uint8Array | ArrayBuffer, opts?: { sha256?: string }) => ({
        size: value instanceof Blob ? value.size : value.byteLength,
        checksums: {
          sha256: opts?.sha256 ? Buffer.from(opts.sha256, "hex") : undefined,
        },
      })),
    } as unknown as R2Bucket,
    WS_DO_WORKER: { fetch: vi.fn() } as unknown as Fetcher,
    WS_INTERNAL_SECRET: "ws-secret",
  } as unknown as ApiEnv
}

describe("Phase 2 Work Thread channel-ization & owner-proxy flows (real SQLite)", () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    database = createMigratedDb()
    const { db } = database
    await db.insert(user).values([
      { id: "owner_1", name: "Gus", discriminator: "1813", email: "owner@example.test", isBot: false },
      { id: "stranger_1", name: "Stranger", discriminator: "9999", email: "stranger@example.test", isBot: false },
      { id: "bot_own", name: "Claudette", discriminator: "4567", email: "claudette@example.test", isBot: true, ownerUserId: "owner_1" },
      { id: "bot_other", name: "Foreign", discriminator: "8888", email: "foreign@example.test", isBot: true, ownerUserId: "stranger_1" },
    ]).run()
    await db.insert(session).values({
      id: "sess_wca",
      token: "tok_wca",
      userId: "owner_1",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }).run()
    await db.insert(communityMachine).values({
      id: "mach_1",
      userId: "owner_1",
      displayName: "Mac",
      status: "online",
    }).run()
    await db.insert(communityBotBinding).values([
      { userId: "bot_own", machineId: "mach_1", runtime: "claude", isActive: true },
      { userId: "bot_other", machineId: "mach_1", runtime: "claude", isActive: true },
    ]).run()
    mocks.dispatchWorkCommand.mockResolvedValue({ ok: true, data: { sent: 1, unsupported: 0 } })
    mocks.broadcastToUserSafe.mockResolvedValue(undefined)
    mocks.fanOutToUsers.mockResolvedValue(undefined)
    mocks.broadcastDeliveriesSafe.mockResolvedValue(undefined)
    mocks.dispatchCommittedMessage.mockResolvedValue(undefined)
    mocks.r2Delete.mockResolvedValue(undefined)
  })

  afterEach(() => {
    database.sqlite.close()
  })

  it("resolves /.work/<8-char-id> with defense-in-depth (owner + enrolled active owner bot only)", async () => {
    const { db } = database
    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      runtime: "claude",
      title: "Secret Workbench",
    })
    expect(thread.channelId).toMatch(/^[0-9a-z]{8}$/)
    await db.insert(communityChannelMember).values([
      { id: "mem_own", channelId: thread.channelId, userId: "bot_own", relation: "access", source: "added" },
      { id: "mem_other", channelId: thread.channelId, userId: "bot_other", relation: "access", source: "added" },
    ]).run()

    const ref = `/.work/${thread.channelId}`
    expect(await resolveTargetForMember(db, "owner_1", ref)).toEqual({ kind: "channel", channelId: thread.channelId, canonicalRef: ref })
    expect(await resolveTargetForMember(db, "bot_own", ref)).toEqual({ kind: "channel", channelId: thread.channelId, canonicalRef: ref })
    expect(await resolveTargetForMember(db, "bot_other", ref)).toMatchObject({ error: 404 })
    expect(await resolveTargetForMember(db, "stranger_1", ref)).toMatchObject({ error: 404 })
  })

  it("grants work_thread_machine read-only owner-proxy access on GET routes and fails closed 403 on external mutations", async () => {
    const { db } = database
    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      runtime: "claude",
    })
    const { server: srv } = await queries.communityServer.createServer(db, {
      name: "Alook",
      ownerId: "owner_1",
    })
    const ch = await queries.communityChannel.createChannel(db, {
      serverId: srv.id,
      name: "dev",
      type: "text",
      creatorId: "owner_1",
    })
    await queries.communityMessage.createMessage(db, {
      channelId: ch.id,
      authorId: "owner_1",
      authorKind: "human",
      content: "Owner channel note",
    })

    mocks.resolveWorkThreadMachineAuth.mockResolvedValue({
      kind: "work_thread_machine",
      actor: {
        kind: "work_thread_machine",
        userId: "owner_1",
        ownerUserId: "owner_1",
        machineId: "mach_1",
        workThreadId: thread.channelId,
      },
    })

    const headers = {
      Authorization: "Bearer cmk_test_work_token",
      "X-Work-Thread-Id": thread.channelId,
    }
    const env = makeEnv()

    const serversRes = await app.request("https://alook.ai/api/community/servers", { method: "GET", headers }, env)
    expect(serversRes.status).toBe(200)
    const serversJson = (await serversRes.json()) as { servers: Array<{ id: string }> }
    expect(serversJson.servers.some((s) => s.id === srv.id)).toBe(true)

    const ref = encodeURIComponent(`/${srv.name}#${srv.discriminator}/dev`)
    const historyRes = await app.request(
      `https://alook.ai/api/community/channels/resolve/messages?ref=${ref}`,
      { method: "GET", headers },
      env,
    )
    expect(historyRes.status).toBe(200)
    const historyJson = (await historyRes.json()) as { items: Array<{ content: { text: string } }> }
    expect(historyJson.items[0]?.content.text).toBe("Owner channel note")

    const friendsRes = await app.request("https://alook.ai/api/community/friends/accepted", { method: "GET", headers }, env)
    expect(friendsRes.status).toBe(200)

    // GET /api/community/bots exposes bot description (bio) for $ALOOK_CLI platform bot --list
    database.sqlite.prepare(
      "INSERT OR REPLACE INTO community_user_profile (user_id, about_me) VALUES (?, ?)",
    ).run("bot_own", "Backend & D1 reviewer")
    const botsListRes = await app.request("https://alook.ai/api/community/bots", { method: "GET", headers }, env)
    expect(botsListRes.status).toBe(200)
    const botsListJson = (await botsListRes.json()) as { bots: Array<{ id: string; description?: string }> }
    expect(botsListJson.bots.find((b) => b.id === "bot_own")?.description).toBe("Backend & D1 reviewer")

    // Non-allowlisted mutations and sensitive routes remain fail-closed 403
    const selfMsgRes = await app.request(
      `https://alook.ai/api/community/channels/${thread.channelId}/messages`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: `/.work/${thread.channelId}`, content: { text: "nope" } }),
      },
      env,
    )
    expect(selfMsgRes.status).toBe(403)
    await expect(selfMsgRes.json()).resolves.toMatchObject({ code: "work_thread_send_forbidden" })

    const createSrvRes = await app.request(
      "https://alook.ai/api/community/servers",
      { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Bad" }) },
      env,
    )
    expect(createSrvRes.status).toBe(403)

    const friendReqRes = await app.request(
      "https://alook.ai/api/community/friends/request",
      { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ username: "other#9999" }) },
      env,
    )
    expect(friendReqRes.status).toBe(403)

    // Defense-in-depth on POST /channels/:id/attachments: reject cross-channel path or target query (403), allow own workThreadId & resolve
    const makeForm = () => {
      const form = new FormData()
      form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }))
      return form
    }
    const crossChannelUpload = await app.request(
      `https://alook.ai/api/community/channels/${ch.id}/attachments`,
      { method: "POST", headers, body: makeForm() },
      env,
    )
    expect(crossChannelUpload.status).toBe(403)

    const crossTargetQueryUpload = await app.request(
      `https://alook.ai/api/community/channels/resolve/attachments?target=${ref}`,
      { method: "POST", headers, body: makeForm() },
      env,
    )
    expect(crossTargetQueryUpload.status).toBe(403)

    const ownThreadUpload = await app.request(
      `https://alook.ai/api/community/channels/${thread.channelId}/attachments`,
      { method: "POST", headers, body: makeForm() },
      env,
    )
    expect(ownThreadUpload.status).toBe(200)

    const resolveThreadUpload = await app.request(
      "https://alook.ai/api/community/channels/resolve/attachments",
      { method: "POST", headers, body: makeForm() },
      env,
    )
    expect(resolveThreadUpload.status).toBe(200)
  })

  it("handles unified owner @ownerBot send (simultaneous Thread Agent + bot mention), bot send auto-wake/steer with 3-hop anti-loop, and full delete cascade", async () => {
    const { db } = database
    const env = makeEnv()
    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      runtime: "claude",
    })

    // 1. Owner @Claudette#4567 dispatches simultaneously to Thread Agent AND enrolls/mentions bot_own (zero botOnly special-casing)
    const ownerMentionRes = await app.request(
      `https://alook.ai/api/work/threads/${thread.channelId}/send`,
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: "@Claudette#4567 please check the staging logs" }),
      },
      env,
    )
    expect(ownerMentionRes.status).toBe(201)
    const ownerMentionJson = (await ownerMentionRes.json()) as { turnId: string; message: { id: string } }
    expect(ownerMentionJson.turnId).toBeTruthy()
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      env,
      "mach_1",
      expect.objectContaining({
        type: "work:send",
        channelId: thread.channelId,
        prompt: "@Claudette#4567 please check the staging logs",
        sender: { role: "owner", handle: "Gus#1813", displayName: "Gus" },
      }),
    )
    expect(await queries.communityChannel.isChannelMember(db, thread.channelId, "bot_own", "access")).toBe(true)
    const leadingMentions = database.sqlite
      .prepare("SELECT user_id FROM community_mention WHERE message_id = ?")
      .all(ownerMentionJson.message.id)
    expect(leadingMentions).toEqual([{ user_id: "bot_own" }])

    // Thread Agent completes silently (empty reply) while owner talks to bot -> thread returns to idle cleanly
    await queries.communityWorkThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach_1",
      turnId: ownerMentionJson.turnId,
      status: "completed",
      blocks: [],
      finalText: "",
    })
    mocks.dispatchWorkCommand.mockClear()

    // 2. Enrolled owner bot posts reply to /.work/<id> -> auto-wakes Thread Agent with role='bot' sender
    const deps = { db, env, executionCtx: { waitUntil: (p: Promise<unknown>) => { void p } } }
    const botReply1 = await handleBotSend(
      deps,
      "bot_own",
      {
        channel: `/.work/${thread.channelId}`,
        content: { text: "Staging logs look clean." },
      },
      { requireAlignment: false },
    )
    expect(botReply1.status).toBe(200)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      env,
      "mach_1",
      expect.objectContaining({
        type: "work:send",
        channelId: thread.channelId,
        prompt: "Staging logs look clean.",
        sender: { role: "bot", handle: "Claudette#4567", displayName: "Claudette" },
        ownerHandle: "Gus#1813",
      }),
    )

    // 2b. While Thread Agent is actively running, another bot reply steers the active turn via work:steer
    // with the [Bot @handle — NOT the owner] prefix and does NOT start a second work:send turn!
    const activeTurnId = (mocks.dispatchWorkCommand.mock.calls[0]![2] as { turnId: string }).turnId
    mocks.dispatchWorkCommand.mockClear()
    const botSteerReply = await handleBotSend(
      deps,
      "bot_own",
      {
        channel: `/.work/${thread.channelId}`,
        content: { text: "Extra context: p95 latency dropped 20%." },
      },
      { requireAlignment: false },
    )
    expect(botSteerReply.status).toBe(200)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledTimes(1)
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      env,
      "mach_1",
      expect.objectContaining({
        type: "work:steer",
        channelId: thread.channelId,
        turnId: activeTurnId,
        prompt: "[Bot @Claudette#4567 — NOT the owner]\nExtra context: p95 latency dropped 20%.",
      }),
    )

    // 2c. When Thread Agent is waiting_input (approval/question), bot replies do NOT steer or start a new turn.
    database.sqlite.prepare("UPDATE work_thread_meta SET status = ? WHERE channel_id = ?").run("waiting_input", thread.channelId)
    mocks.dispatchWorkCommand.mockClear()
    const botWhileWaiting = await handleBotSend(
      deps,
      "bot_own",
      {
        channel: `/.work/${thread.channelId}`,
        content: { text: "Holding while owner approves." },
      },
      { requireAlignment: false },
    )
    expect(botWhileWaiting.status).toBe(200)
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()
    database.sqlite.prepare("UPDATE work_thread_meta SET status = ? WHERE channel_id = ?").run("running", thread.channelId)

    // Non-owner bot cannot post to /.work/<id>
    const foreignReply = await handleBotSend(
      deps,
      "bot_other",
      { channel: `/.work/${thread.channelId}`, content: { text: "intrude" } },
      { requireAlignment: false },
    )
    expect([403, 404]).toContain(foreignReply.status)

    // 3. Simulate 3 consecutive bot-triggered work turns -> 4th bot message persists WITHOUT auto-waking Thread Agent
    const workEmbed = JSON.stringify([{ kind: "work_turn", turnId: "t_hop", runtime: "claude", status: "completed", blocks: [] }])
    // Mark thread idle first
    await queries.communityWorkThread.completeWorkTurn(db, {
      channelId: thread.channelId,
      machineId: "mach_1",
      turnId: activeTurnId,
      status: "completed",
      blocks: [],
      finalText: "Turn 1",
    })
    await queries.communityMessage.createMessage(db, { channelId: thread.channelId, authorId: "owner_1", authorKind: "human", content: "Turn 2", embeds: workEmbed })
    await queries.communityMessage.createMessage(db, { channelId: thread.channelId, authorId: "owner_1", authorKind: "human", content: "Turn 3", embeds: workEmbed })
    mocks.dispatchWorkCommand.mockClear()

    const botReplyHop4 = await handleBotSend(
      deps,
      "bot_own",
      { channel: `/.work/${thread.channelId}`, content: { text: "Fourth hop should not auto-wake" } },
      { requireAlignment: false },
    )
    expect(botReplyHop4.status).toBe(200)
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()

    // 4. Mid-sentence @Claudette#4567 in owner prompt ALSO notifies bot_own simultaneously with Thread Agent
    const ownerSendRes = await app.request(
      `https://alook.ai/api/work/threads/${thread.channelId}/send`,
      {
        method: "POST",
        headers: {
          Cookie: makeCookie(),
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ content: "Please summarize @Claudette#4567's logs and deploy" }),
      },
      env,
    )
    expect(ownerSendRes.status).toBe(201)
    const ownerSendJson = (await ownerSendRes.json()) as { message: { id: string; seq: number } }
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
      env,
      "mach_1",
      expect.objectContaining({
        type: "work:send",
        sender: { role: "owner", handle: "Gus#1813", displayName: "Gus" },
        ownerHandle: "Gus#1813",
      }),
    )
    const midSentenceMentions = database.sqlite
      .prepare("SELECT user_id FROM community_mention WHERE message_id = ?")
      .all(ownerSendJson.message.id)
    expect(midSentenceMentions).toEqual([{ user_id: "bot_own" }])

    // 4b. Enrolled bot starts at default 'mentions' on /.work/<id>, can switch to 'all' (receiving non-mention messages)
    // and back to 'mentions', can list /.work threads via ?server=.work, and can set native emoji & mark properties.
    mocks.resolveBotAuth.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_own", ownerUserId: "owner_1", machineId: "mach_1", isActive: true },
    })
    const botHeaders = {
      Authorization: "Bearer crk_bot_own_token",
      "Content-Type": "application/json",
    }
    const workRefEncoded = encodeURIComponent(`/.work/${thread.channelId}`)

    // Default on enroll is 'mentions'
    const botNotifGetDefault = await app.request(
      `https://alook.ai/api/community/users/me/notifications?ref=${workRefEncoded}`,
      { method: "GET", headers: botHeaders },
      env,
    )
    expect(botNotifGetDefault.status).toBe(200)
    await expect(botNotifGetDefault.json()).resolves.toMatchObject({ override: "mentions", effective: "mentions" })
    expect(await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, thread.channelId, "owner_1")).toEqual([])

    // Bot switches /.work/<id> to 'all' -> new non-mention messages are delivered in inboxPull and bot appears in listWorkThreadAllNotifyBotIds
    const botNotifAll = await app.request(
      `https://alook.ai/api/community/users/me/notifications/channel/resolve?ref=${workRefEncoded}`,
      { method: "PUT", headers: botHeaders, body: JSON.stringify({ level: "all" }) },
      env,
    )
    expect(botNotifAll.status).toBe(200)
    await expect(botNotifAll.json()).resolves.toMatchObject({ override: "all", effective: "all" })
    expect(await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, thread.channelId, "owner_1")).toEqual(["bot_own"])
    const msgWhileAll = await queries.communityMessage.createMessage(db, {
      channelId: thread.channelId,
      authorId: "owner_1",
      authorKind: "human",
      content: "Progress update without mentioning any bot",
    })
    const inboxAllRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: botHeaders, body: JSON.stringify({ limit: 20 }) },
      env,
    )
    expect(inboxAllRes.status).toBe(200)
    const inboxAll = (await inboxAllRes.json()) as { messages: Array<{ channel: string; seq: string }> }
    expect(inboxAll.messages).toContainEqual(expect.objectContaining({ channel: `/.work/${thread.channelId}`, seq: `#${msgWhileAll.seq}` }))

    // Bot switches back to 'mentions' -> new non-mention messages are no longer delivered
    const botNotifMentions = await app.request(
      `https://alook.ai/api/community/users/me/notifications/channel/resolve?ref=${workRefEncoded}`,
      { method: "PUT", headers: botHeaders, body: JSON.stringify({ level: "mentions" }) },
      env,
    )
    expect(botNotifMentions.status).toBe(200)
    await expect(botNotifMentions.json()).resolves.toMatchObject({ override: "mentions", effective: "mentions" })
    expect(await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, thread.channelId, "owner_1")).toEqual([])
    const msgWhileMentions = await queries.communityMessage.createMessage(db, {
      channelId: thread.channelId,
      authorId: "owner_1",
      authorKind: "human",
      content: "Quiet owner note after switching back to mentions",
    })
    const inboxMentionsRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers: botHeaders, body: JSON.stringify({ limit: 20 }) },
      env,
    )
    expect(inboxMentionsRes.status).toBe(200)
    const inboxMentions = (await inboxMentionsRes.json()) as { messages: Array<{ channel: string; seq: string }> }
    expect(inboxMentions.messages.some((m) => m.channel === `/.work/${thread.channelId}` && m.seq === `#${msgWhileMentions.seq}`)).toBe(false)

    // channel list --server .work: enrolled bot sees enrolled thread, non-enrolled bot sees [], work_thread_machine sees owner's threads
    const botWorkList = await app.request(
      "https://alook.ai/api/community/servers/resolve/channels?server=.work",
      { method: "GET", headers: botHeaders },
      env,
    )
    expect(botWorkList.status).toBe(200)
    await expect(botWorkList.json()).resolves.toMatchObject({
      groups: [{
        category: null,
        channels: [expect.objectContaining({ ref: `/.work/${thread.channelId}`, type: "work_thread", visibility: "private" })],
      }],
    })

    mocks.resolveBotAuth.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_other", ownerUserId: "other_1", machineId: "mach_1", isActive: true },
    })
    const foreignWorkList = await app.request(
      "https://alook.ai/api/community/servers/resolve/channels?server=.work",
      { method: "GET", headers: botHeaders },
      env,
    )
    expect(foreignWorkList.status).toBe(200)
    await expect(foreignWorkList.json()).resolves.toEqual({ groups: [] })

    // work_thread_machine sees owner's work threads via ?server=.work and remains 403 on notification writes
    mocks.resolveBotAuth.mockResolvedValue(null)
    const wtHeaders = { Authorization: "Bearer cmk_valid_machine", "X-Work-Thread-Id": thread.channelId }
    const wtWorkList = await app.request(
      "https://alook.ai/api/community/servers/resolve/channels?server=.work",
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(wtWorkList.status).toBe(200)
    await expect(wtWorkList.json()).resolves.toMatchObject({
      groups: [{
        category: null,
        channels: [expect.objectContaining({ ref: `/.work/${thread.channelId}`, type: "work_thread" })],
      }],
    })
    const wtNotifPut = await app.request(
      `https://alook.ai/api/community/users/me/notifications/channel/resolve?ref=${workRefEncoded}`,
      { method: "PUT", headers: { ...wtHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ level: "all" }) },
      env,
    )
    expect(wtNotifPut.status).toBe(403)

    // Restore bot_own auth for emoji & mark checks
    mocks.resolveBotAuth.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_own", ownerUserId: "owner_1", machineId: "mach_1", isActive: true },
    })

    const botEmojiPut = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "PUT",
        headers: botHeaders,
        body: JSON.stringify({
          channel: `/.work/${thread.channelId}`,
          seq: ownerSendJson.message.seq,
          property: { type: "emoji", value: "👍" },
        }),
      },
      env,
    )
    expect(botEmojiPut.status).toBe(200)
    const botMarkPut = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "PUT",
        headers: botHeaders,
        body: JSON.stringify({
          channel: `/.work/${thread.channelId}`,
          seq: ownerSendJson.message.seq,
          property: { type: "mark", value: true, note: "reviewing", follow: true },
        }),
      },
      env,
    )
    expect(botMarkPut.status).toBe(200)

    // 5. Attach an exclusive file and DELETE /api/work/threads/:id -> R2 cleanupKeys + CHANNEL_DELETE to [owner, bot_own] + cleanupScratch: true
    await db.insert(communityAttachment).values({
      id: "att_del_1",
      uploaderId: "owner_1",
      r2Key: "r2/work-del.png",
      thumbnailR2Key: null,
      filename: "work-del.png",
      contentType: "image/png",
      size: 42,
    }).run()
    await db.insert(communityMessageAttachment).values({
      messageId: ownerSendJson.message.id,
      attachmentId: "att_del_1",
      position: 0,
    }).run()
    mocks.dispatchWorkCommand.mockClear()
    mocks.fanOutToUsers.mockClear()

    const pendingWaitUntil: Promise<unknown>[] = []
    const delRes = await app.request(
      `https://alook.ai/api/work/threads/${thread.channelId}`,
      { method: "DELETE", headers: { Cookie: makeCookie() } },
      env,
      { waitUntil: (p: Promise<unknown>) => { pendingWaitUntil.push(p) }, passThroughOnException: () => {} } as unknown as ExecutionContext,
    )
    expect(delRes.status).toBe(204)
    await Promise.all(pendingWaitUntil)

    expect(mocks.r2Delete).toHaveBeenCalledWith(["r2/work-del.png"])
    expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(env, "mach_1", {
      type: "work:session_close",
      channelId: thread.channelId,
      cleanupScratch: true,
    })
    expect(mocks.fanOutToUsers).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining(["owner_1", "bot_own"]),
      expect.objectContaining({ type: WS_EVENTS.CHANNEL_DELETE, channelId: thread.channelId }),
    )
  })

  it("enforces R1 security/reliability regressions (P1-1 sensitive GET 403, P1-2 clear alignment, P1-4 race steer, P1-5 atomic enroll, P1-6 direct-ID revocation)", async () => {
    const { db } = database
    const env = makeEnv()
    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      runtime: "claude",
      title: "R1 Regression Thread",
    })
    await db.insert(user).values([
      { id: "bot_second", name: "Maia", discriminator: "6751", email: "maia@example.test", isBot: true, ownerUserId: "owner_1" },
    ]).run()
    await db.insert(communityBotBinding).values([
      { userId: "bot_second", machineId: "mach_1", runtime: "claude", isActive: true },
    ]).run()

    // P1-1: work_thread_machine gets 403 on sensitive owner-only GET endpoints
    const wtHeaders = { Authorization: "Bearer cmk_valid_machine", "X-Work-Thread-Id": thread.channelId }
    const wtWebhooks = await app.request(
      "https://alook.ai/api/community/bots/bot_own/webhooks",
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(wtWebhooks.status).toBe(403)
    const wtImQr = await app.request(
      "https://alook.ai/api/community/bots/bot_own/webhooks/wh_1/im-qr",
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(wtImQr.status).toBe(403)
    const wtNotifs = await app.request(
      "https://alook.ai/api/community/users/me/notifications",
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(wtNotifs.status).toBe(403)

    // Enroll bot_own via owner mention
    const msg1 = await queries.communityMessage.createMessage(db, {
      channelId: thread.channelId,
      authorId: "owner_1",
      authorKind: "human",
      content: "@Claudette#4567 join",
    })
    await queries.communityWorkThread.enrollAndExtractOwnerBotMentions(db, {
      channelId: thread.channelId,
      ownerUserId: "owner_1",
      content: msg1!.content,
      messageId: msg1!.id,
      messageCreatedAt: msg1!.createdAt,
      authorId: "owner_1",
    })

    // P1-5: Failed message send (invalid attachment 400) does NOT enroll mentioned bot_second
    const deps = { db, env, executionCtx: { waitUntil: (p: Promise<unknown>) => { void p } } }
    const failedBotSend = await handleBotSend(
      deps,
      "bot_own",
      {
        channel: `/.work/${thread.channelId}`,
        content: { text: "Looping in @Maia#6751 with bad file" },
        attachments: ["nonexistent_att_id"],
      },
      { requireAlignment: false },
    )
    expect(failedBotSend.status).toBe(403)
    await expect(failedBotSend.json()).resolves.toMatchObject({
      code: "ATTACHMENT_FORWARD_FORBIDDEN",
      hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
    })
    expect(await queries.communityChannel.isChannelMember(db, thread.channelId, "bot_second", "access")).toBe(false)

    // P1-2: Clearing notification override on /.work/<id> keeps default = "mentions" so non-mention owner msg does NOT cause 409 deadlock
    mocks.resolveBotAuth.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_own", ownerUserId: "owner_1", machineId: "mach_1", isActive: true },
    })
    const botHeaders = { Authorization: "Bearer crk_valid_bot", "Content-Type": "application/json" }
    const workRefEncoded = encodeURIComponent(`/.work/${thread.channelId}`)
    const clearNotif = await app.request(
      `https://alook.ai/api/community/users/me/notifications/channel/resolve?ref=${workRefEncoded}`,
      { method: "DELETE", headers: botHeaders },
      env,
    )
    expect(clearNotif.status).toBe(200)
    await expect(clearNotif.json()).resolves.toMatchObject({ override: null, effective: "mentions" })

    // Advance bot_own read state past msg1, then owner sends a non-mention message
    await advanceCursor(db, "bot_own", thread.channelId, msg1!.seq, { actorKind: "bot" })
    await queries.communityMessage.createMessage(db, {
      channelId: thread.channelId,
      authorId: "owner_1",
      authorKind: "human",
      content: "Owner side note without mention",
    })
    const alignedSend = await handleBotSend(
      deps,
      "bot_own",
      { channel: `/.work/${thread.channelId}`, content: { text: "Reply stays aligned after clear" } },
      { requireAlignment: true },
    )
    expect(alignedSend.status).toBe(200)
    const alignedBody = (await alignedSend.json()) as { state?: string; seq?: number }
    expect(alignedBody.state).not.toBe("blocked")

    // P1-4: Concurrent startWorkTurn returning null while thread is running falls back to work:steer on fresh activeTurnId
    const runningTurnId = (mocks.dispatchWorkCommand.mock.calls.at(-1)?.[2] as { turnId: string } | undefined)?.turnId
    expect(runningTurnId).toBeTruthy()
    mocks.dispatchWorkCommand.mockClear()
    const origGet = queries.communityWorkThread.getWorkThreadByChannelId
    const origStart = queries.communityWorkThread.startWorkTurn
    let getCalls = 0
    const getSpy = vi.spyOn(queries.communityWorkThread, "getWorkThreadByChannelId").mockImplementation(async (...args) => {
      const actual = await origGet(...args)
      getCalls += 1
      if (getCalls === 1 && actual) {
        return { ...actual, status: "idle", activeTurnId: null }
      }
      return actual
    })
    const startSpy = vi.spyOn(queries.communityWorkThread, "startWorkTurn").mockResolvedValueOnce(null)
    try {
      const raceReply = await handleBotSend(
        deps,
        "bot_own",
        { channel: `/.work/${thread.channelId}`, content: { text: "Concurrent bot fallback steer" } },
        { requireAlignment: false },
      )
      expect(raceReply.status).toBe(200)
      expect(mocks.dispatchWorkCommand).toHaveBeenCalledWith(
        env,
        "mach_1",
        expect.objectContaining({
          type: "work:steer",
          channelId: thread.channelId,
          turnId: runningTurnId,
          prompt: "[Bot @Claudette#4567 — NOT the owner]\nConcurrent bot fallback steer",
        }),
      )
    } finally {
      getSpy.mockRestore()
      startSpy.mockRestore()
      void origStart
    }

    // P1-6: Revoked/inactive owner bot gets 404 on direct-ID GET /channels/:id/messages/seq/:seq (without ?ref=)
    database.sqlite.prepare("UPDATE community_bot_binding SET is_active = 0 WHERE user_id = ?").run("bot_own")
    const directSeqRes = await app.request(
      `https://alook.ai/api/community/channels/${thread.channelId}/messages/seq/${msg1!.seq}`,
      { method: "GET", headers: { Authorization: "Bearer crk_valid_bot" } },
      env,
    )
    expect(directSeqRes.status).toBe(404)
  })

  it("supports owner-identity inbox pull/ack, message send (blocking self-send), properties, side-thread rename, and emits live system events in actor.workThreadId", async () => {
    const db = database.db
    const env = makeEnv()

    const { server: srv } = await queries.communityServer.createServer(db, { name: "Org", ownerId: "owner_1" })
    const ch = await queries.communityChannel.createChannel(db, {
      serverId: srv.id,
      name: "general",
      type: "text",
      creatorId: "owner_1",
    })
    await queries.communityMember.addMember(db, { serverId: srv.id, userId: "bot_own", role: "member" })
    // Ensure owner_1's server join baseline strictly precedes the upcoming message even within the same ms
    database.sqlite
      .prepare("UPDATE community_server_member SET joined_at = '2020-01-01T00:00:00.000Z' WHERE server_id = ?")
      .run(srv.id)

    // Ensure bot_own posts an unread message mentioning owner_1 in /Org#<disc>/general
    const unreadMsg = await queries.communityMessage.createMessage(db, {
      channelId: ch.id,
      authorId: "bot_own",
      authorKind: "bot",
      content: "Hey @gus#1813 please review the deploy plan",
    })
    expect(unreadMsg).not.toBeNull()
    database.sqlite
      .prepare(
        "INSERT INTO community_mention (id, message_id, channel_id, user_id, kind, message_seq, read, created_at) VALUES (?, ?, ?, ?, 'mention', ?, 0, ?)",
      )
      .run("mnt_owner_1", unreadMsg!.id, ch.id, "owner_1", unreadMsg!.seq, unreadMsg!.createdAt)

    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      title: "Owner Inbox Triage",
      runtime: "claude",
    })
    mocks.resolveWorkThreadMachineAuth.mockResolvedValue({
      kind: "work_thread_machine",
      actor: {
        kind: "work_thread_machine",
        userId: "owner_1",
        ownerUserId: "owner_1",
        machineId: "mach_1",
        workThreadId: thread.channelId,
      },
    })
    const headers = {
      Authorization: "Bearer cmk_test_work_token",
      "X-Work-Thread-Id": thread.channelId,
      "Content-Type": "application/json",
    }
    const channelRef = `/${srv.name}#${srv.discriminator}/general`
    const unreadMsgRef = `${channelRef}#${unreadMsg!.seq}`

    // 1. Read-only inbox snapshot + inbox pull: returns owner's unread WITHOUT clearing red dots
    const snapRes = await app.request("https://alook.ai/api/community/users/me/inbox/snapshot", { method: "GET", headers }, env)
    expect(snapRes.status).toBe(200)
    const snapJson = (await snapRes.json()) as { rows: Array<{ channel: string; pendingCount: number }>; pendingMessages: number }
    expect(snapJson.pendingMessages).toBeGreaterThanOrEqual(1)
    expect(snapJson.rows.some((r) => r.channel === channelRef)).toBe(true)

    const pullRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/pull",
      { method: "POST", headers, body: JSON.stringify({ max: 20, ackPulled: true }) },
      env,
    )
    expect(pullRes.status).toBe(200)
    const pullJson = (await pullRes.json()) as {
      messages: Array<{ channel: string; seq: string; content: { text: string } }>
      ackCursors?: Array<{ channel: string; channelId: string; seq: number }>
      ackApplied?: unknown[]
    }
    expect(pullJson.messages.some((m) => m.channel === channelRef && m.seq === `#${unreadMsg!.seq}`)).toBe(true)
    expect(pullJson.ackApplied).toEqual([])
    expect(pullJson.ackCursors?.some((c) => c.channelId === ch.id && c.seq === unreadMsg!.seq)).toBe(true)

    // Verify owner's read cursor & mention were NOT cleared by plain inbox pull
    const rsAfterPull = await queries.communityReadState.getReadState(db, { userId: "owner_1", channelId: ch.id })
    expect(rsAfterPull?.lastReadSeq ?? 0).toBeLessThan(unreadMsg!.seq)
    const unreadMentionBeforeAck = database.sqlite
      .prepare("SELECT read FROM community_mention WHERE user_id = ? AND message_id = ?")
      .get("owner_1", unreadMsg!.id) as { read: number } | undefined
    expect(unreadMentionBeforeAck?.read).toBe(0)

    // 2. Send a message to /Org#<disc>/general as pure owner even while owner has unread (no 409 alignment block)
    mocks.dispatchWorkCommand.mockClear()
    const sendRes = await app.request(
      "https://alook.ai/api/community/channels/resolve/messages",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ channel: channelRef, content: { text: "Looks good, ship it!" } }),
      },
      env,
    )
    expect(sendRes.status).toBe(200)
    const sendJson = (await sendRes.json()) as { state: string; message: { channel: string; seq: string; sender: string } }
    expect(sendJson.state).toBe("sent")
    expect(sendJson.message.channel).toBe(channelRef)
    expect(sendJson.message.sender).toBe("@Gus#1813")
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()

    // P1-2: Sending WITHOUT --ack must preserve owner unread cursor & unread @mention in target channel
    const rsAfterSendNoAck = await queries.communityReadState.getReadState(db, { userId: "owner_1", channelId: ch.id })
    expect(rsAfterSendNoAck?.lastReadSeq ?? 0).toBeLessThan(unreadMsg!.seq)
    const unreadMentionAfterSendNoAck = database.sqlite
      .prepare("SELECT read FROM community_mention WHERE user_id = ? AND message_id = ?")
      .get("owner_1", unreadMsg!.id) as { read: number } | undefined
    expect(unreadMentionAfterSendNoAck?.read).toBe(0)

    // 3. Self AND cross-work-thread sends are rejected 403 (both by ref and by direct path id)
    const otherThread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: thread.machineId,
      cwd: "/repo/other",
      runtime: "claude",
      title: "Other Work Thread",
    })
    for (const [url, body] of [
      ["https://alook.ai/api/community/channels/resolve/messages", { channel: `/.work/${thread.channelId}`, content: { text: "self" } }],
      [`https://alook.ai/api/community/channels/${thread.channelId}/messages`, { channel: `/.work/${thread.channelId}`, content: { text: "self" } }],
      ["https://alook.ai/api/community/channels/resolve/messages", { channel: `/.work/${otherThread.channelId}`, content: { text: "other-wt" } }],
      [`https://alook.ai/api/community/channels/${otherThread.channelId}/messages`, { channel: `/.work/${otherThread.channelId}`, content: { text: "other-wt" } }],
      [`https://alook.ai/api/community/channels/${otherThread.channelId}/messages`, { content: { text: "direct-other-wt" } }],
    ] as const) {
      const res = await app.request(url, { method: "POST", headers, body: JSON.stringify(body) }, env)
      expect(res.status, url).toBe(403)
      await expect(res.json(), url).resolves.toMatchObject({ code: "work_thread_send_forbidden" })
    }

    // 4. Explicit ack advances owner read cursor, clears unread mention, and logs a work-thread system event
    const ackRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/ack",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ cursors: [{ channel: channelRef, channelId: ch.id, seq: unreadMsg!.seq }] }),
      },
      env,
    )
    expect(ackRes.status).toBe(200)
    const ackJson = (await ackRes.json()) as { ok: boolean; applied: Array<{ channel: string; seq: number }> }
    expect(ackJson.ok).toBe(true)
    expect(ackJson.applied).toHaveLength(1)
    const rsAfterAck = await queries.communityReadState.getReadState(db, { userId: "owner_1", channelId: ch.id })
    expect(rsAfterAck?.lastReadSeq ?? 0).toBeGreaterThanOrEqual(unreadMsg!.seq)
    const mentionAfterAck = database.sqlite
      .prepare("SELECT read FROM community_mention WHERE user_id = ? AND message_id = ?")
      .get("owner_1", unreadMsg!.id) as { read: number } | undefined
    expect(mentionAfterAck?.read).toBe(1)

    // Repeat ack for same seq is a no-op and must NOT emit a duplicate system event
    const ackRepeatRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/ack",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ cursors: [{ channel: channelRef, channelId: ch.id, seq: unreadMsg!.seq }] }),
      },
      env,
    )
    expect(ackRepeatRes.status).toBe(200)

    // 5. Emoji succeeds as owner and logs system event; mark writes are forbidden (403) while GET /me/marks stays readable
    const emojiRes = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties?type=emoji",
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ channel: channelRef, seq: unreadMsg!.seq, property: { type: "emoji", value: "👍" } }),
      },
      env,
    )
    expect(emojiRes.status).toBe(200)
    await expect(emojiRes.json()).resolves.toMatchObject({ type: "emoji", value: "👍", changed: true })

    for (const method of ["PUT", "DELETE"] as const) {
      const markDenied = await app.request(
        "https://alook.ai/api/community/messages/resolve/properties?type=mark",
        {
          method,
          headers,
          body: JSON.stringify({ channel: channelRef, seq: unreadMsg!.seq, property: { type: "mark", value: true } }),
        },
        env,
      )
      expect(markDenied.status, `${method} mark`).toBe(403)
    }
    const markRow = database.sqlite
      .prepare("SELECT id FROM community_message_mark WHERE user_id = ? AND message_id = ?")
      .get("owner_1", unreadMsg!.id)
    expect(markRow).toBeUndefined()
    const readMarksRes = await app.request("https://alook.ai/api/community/users/me/marks", { method: "GET", headers }, env)
    expect(readMarksRes.status).toBe(200)

    // 6. Side-thread rename via PATCH /channels/resolve?ref=... succeeds and emits system event
    const sideThread = await queries.communityChannel.createChannel(db, {
      serverId: srv.id,
      parentChannelId: ch.id,
      parentMessageId: unreadMsg!.id,
      name: "Initial",
      type: "thread",
      creatorId: "owner_1",
    })
    expect(sideThread).not.toBeNull()
    const threadRef = `${channelRef}/#${unreadMsg!.seq}`
    const renameRes = await app.request(
      `https://alook.ai/api/community/channels/resolve?ref=${encodeURIComponent(threadRef)}`,
      { method: "PATCH", headers, body: JSON.stringify({ name: "Deploy review" }) },
      env,
    )
    expect(renameRes.status).toBe(200)

    // 7. Verify all server-emitted type="system" events landed in actor.workThreadId with clickable refs & 0 self-wake
    const wtMessages = database.sqlite
      .prepare("SELECT type, author_id, content FROM community_message WHERE channel_id = ? ORDER BY seq ASC")
      .all(thread.channelId) as Array<{ type: string; author_id: string; content: string }>
    const systemContents = wtMessages.filter((m) => m.type === "system").map((m) => m.content)
    expect(systemContents).toEqual(
      expect.arrayContaining([
        `Sent message to ${channelRef}${sendJson.message.seq}`,
        `Marked ${unreadMsgRef} read`,
        `Added 👍 to ${unreadMsgRef}`,
        `Renamed ${threadRef} to "Deploy review"`,
      ]),
    )
    expect(systemContents.filter((c) => c === `Marked ${unreadMsgRef} read`)).toHaveLength(1)
    expect(systemContents).not.toContain(`Marked ${unreadMsgRef}`)
    expect(wtMessages.every((m) => m.type === "system" && m.author_id === "owner_1")).toBe(true)
    expect(mocks.dispatchWorkCommand).not.toHaveBeenCalled()
  })

  it("enforces schedule write 403s (keeping GET read-only), 30+ channel O(1)-bind owner ack sync, and hides type=system from participating bots", async () => {
    const db = database.db
    const env = makeEnv()

    const { server: srv } = await queries.communityServer.createServer(db, { name: "Scale", ownerId: "owner_1" })
    await queries.communityMember.addMember(db, { serverId: srv.id, userId: "bot_own", role: "member" })
    database.sqlite
      .prepare("UPDATE community_server_member SET joined_at = '2020-01-01T00:00:00.000Z' WHERE server_id = ?")
      .run(srv.id)

    const thread = await queries.communityWorkThread.createWorkThread(db, "owner_1", {
      machineId: "mach_1",
      title: "Scale & Isolation",
      runtime: "claude",
    })
    mocks.resolveWorkThreadMachineAuth.mockResolvedValue({
      kind: "work_thread_machine",
      actor: {
        kind: "work_thread_machine",
        userId: "owner_1",
        ownerUserId: "owner_1",
        machineId: "mach_1",
        workThreadId: thread.channelId,
      },
    })
    mocks.resolveBotAuth.mockResolvedValue({
      kind: "bot",
      actor: { botUserId: "bot_own", ownerUserId: "owner_1", machineId: "mach_1", isActive: true },
    })
    const wtHeaders = {
      Authorization: "Bearer cmk_test_work_token",
      "X-Work-Thread-Id": thread.channelId,
      "Content-Type": "application/json",
    }

    // 1. P1-1: Ack 30 channels with unread messages + mentions in ONE shot (proves O(1) binds < D1 100-bind limit)
    const ackCursors: Array<{ channel: string; channelId: string; seq: number }> = []
    for (let i = 1; i <= 30; i += 1) {
      const ch = await queries.communityChannel.createChannel(db, {
        serverId: srv.id,
        name: `ch-${i}`,
        type: "text",
        creatorId: "owner_1",
      })
      const msg = await queries.communityMessage.createMessage(db, {
        channelId: ch.id,
        authorId: "bot_own",
        authorKind: "bot",
        content: `Ping #${i} @Gus#1813`,
      })
      database.sqlite
        .prepare(
          "INSERT INTO community_mention (id, message_id, channel_id, user_id, kind, message_seq, read, created_at) VALUES (?, ?, ?, ?, 'mention', ?, 0, ?)",
        )
        .run(`mnt_scale_${i}`, msg!.id, ch.id, "owner_1", msg!.seq, msg!.createdAt)
      ackCursors.push({ channel: `/${srv.name}#${srv.discriminator}/ch-${i}`, channelId: ch.id, seq: msg!.seq })
    }

    mocks.broadcastToUserSafe.mockClear()
    const batchAckRes = await app.request(
      "https://alook.ai/api/community/users/me/inbox/ack",
      { method: "POST", headers: wtHeaders, body: JSON.stringify({ cursors: ackCursors }) },
      env,
    )
    expect(batchAckRes.status).toBe(200)
    const batchAckJson = (await batchAckRes.json()) as { ok: boolean; applied: unknown[]; failed: unknown[] }
    expect(batchAckJson.ok).toBe(true)
    expect(batchAckJson.applied).toHaveLength(30)
    expect(batchAckJson.failed).toEqual([])
    const remainingUnreadMentions = database.sqlite
      .prepare("SELECT COUNT(*) AS n FROM community_mention WHERE user_id = ? AND read = 0")
      .get("owner_1") as { n: number }
    expect(remainingUnreadMentions.n).toBe(0)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledTimes(1)
    expect(mocks.broadcastToUserSafe).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      expect.objectContaining({ type: WS_EVENTS.READ_STATE_ADVANCED, inboxChanged: true }),
    )

    // 2. P0-2: ALL schedule writes (POST/PATCH/DELETE) are rejected 403 for work_thread_machine; GET stays read-only 200
    const firstCh = ackCursors[0]!
    const botCreated = await queries.communitySchedule.createScheduleEvent(db, {
      ownerUserId: "owner_1",
      createdByUserId: "bot_own",
      title: "Weekly Deploy Check",
      description: "Check prod",
      startAtMs: Date.parse("2027-01-01T10:00:00Z"),
      durationMinutes: 30,
      timeZone: "UTC",
      recurrence: null,
      sourceMessageId: (database.sqlite
        .prepare("SELECT id FROM community_message WHERE channel_id = ? AND seq = 1")
        .get(firstCh.channelId) as { id: string }).id,
      sourceChannelId: firstCh.channelId,
    })
    expect(botCreated.ok).toBe(true)
    const eventId = botCreated.ok ? botCreated.event.id : ""

    const listScheduleRes = await app.request(
      "https://alook.ai/api/community/schedule/events",
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(listScheduleRes.status).toBe(200)
    const getScheduleRes = await app.request(
      `https://alook.ai/api/community/schedule/events/${eventId}`,
      { method: "GET", headers: wtHeaders },
      env,
    )
    expect(getScheduleRes.status).toBe(200)

    const createDenied = await app.request(
      "https://alook.ai/api/community/schedule/events",
      {
        method: "POST",
        headers: wtHeaders,
        body: JSON.stringify({
          title: "Dead Event",
          startAt: "2027-01-01T10:00:00Z",
          timeZone: "UTC",
          sourceMessageRef: `${firstCh.channel}#${firstCh.seq}`,
        }),
      },
      env,
    )
    expect(createDenied.status).toBe(403)
    const patchDenied = await app.request(
      `https://alook.ai/api/community/schedule/events/${eventId}`,
      { method: "PATCH", headers: wtHeaders, body: JSON.stringify({ title: "Nope" }) },
      env,
    )
    expect(patchDenied.status).toBe(403)
    const delDenied = await app.request(
      `https://alook.ai/api/community/schedule/events/${eventId}`,
      { method: "DELETE", headers: wtHeaders },
      env,
    )
    expect(delDenied.status).toBe(403)

    // 3. P1-4: Participating bot with notificationLevel="all" in the Work Thread ignores owner type="system" receipts
    await db.insert(communityChannelMember).values({
      id: "cm_wt_bot_all",
      channelId: thread.channelId,
      userId: "bot_own",
      relation: "access",
      source: "mention",
      addedAt: "2020-01-01T00:00:00.000Z",
      hasUnread: 0,
    })
    database.sqlite
      .prepare(
        "INSERT INTO community_notification_setting (id, user_id, channel_id, level) VALUES (?, ?, ?, 'all')",
      )
      .run("ns_wt_bot_all", "bot_own", thread.channelId)

    const botUnread = await queries.communityAgentInbox.listUnreadMessagesForAgent(db, "bot_own", { max: 50 })
    expect(botUnread.some((m) => m.channelId === thread.channelId)).toBe(false)
    const botHasDeliverable = await queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
      db,
      "bot_own",
      thread.channelId,
      0,
    )
    expect(botHasDeliverable).toBe(false)

    // Bot can send into the Work Thread without hitting 409 unaligned from owner system receipts
    const botSendRes = await app.request(
      "https://alook.ai/api/community/channels/resolve/messages",
      {
        method: "POST",
        headers: { Authorization: "Bearer crk_valid_bot", "Content-Type": "application/json" },
        body: JSON.stringify({ channel: `/.work/${thread.channelId}`, content: { text: "Bot reply ok" } }),
      },
      env,
    )
    expect(botSendRes.status).toBe(200)
    await expect(botSendRes.json()).resolves.toMatchObject({ state: "sent" })
  })
})
