import {
  AccountAttentionSnapshotSchema,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityConversationEntryReadSchema,
  WS_EVENTS,
} from "@alook/shared"
import type { AnalyticsEngineDataPointShape } from "@alook/shared/analytics"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createBotSidechatOpenerAndThread } from "../../services/create-channels"
import { dispatchCommittedMessage } from "../../services/message-dispatcher"
import { handleHumanSend } from "../../services/message-send"
import {
  createKernelHarness,
  type KernelHarness,
} from "../../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Bot Sidechats, DM Child Threads, Inbox Isolation & Targeted Approval Cards", () => {
  let h: KernelHarness
  let analyticsPoints: AnalyticsEngineDataPointShape[]

  beforeEach(async () => {
    h = await createKernelHarness()
    analyticsPoints = []
    h.env.ANALYTICS = {
      writeDataPoint: (point: AnalyticsEngineDataPointShape) => {
        analyticsPoints.push(point)
      },
    }
  })

  afterEach(async () => {
    await h.close()
  })

  const createSidechat = (body: Record<string, unknown>) =>
    h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify(body),
    })

  it("enforces strict owner-only 403 on POST /bots/:botId/sidechats for non-owners, bots, and non-bots", async () => {
    const bobRes = await h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ title: "Hijack" }),
    })
    expect(bobRes.status).toBe(403)

    const botRes = await h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ title: "Self" }),
    })
    expect(botRes.status).toBe(403)

    const humanTargetRes = await h.callApi("/api/community/bots/bob/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ title: "Not a bot" }),
    })
    expect(humanTargetRes.status).toBe(403)
  })

  it("creates owner-origin & idempotent bot-origin sidechats, pushes sidechat.attach, preserves main DM unread, and emits WAE analytics", async () => {
    const beforeDm = h.sqlite
      .prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = ?")
      .get(h.ids.dmAliceBotId) as { last_seq: number; last_visible_seq: number }

    // 1. Owner creates owner-origin sidechat while machine is online (default harness returns { sent: 1 })
    const createRes = await createSidechat({ title: "Deploy Audit" })
    expect(createRes.status).toBe(201)
    const created = (await createRes.json()) as {
      channelId: string
      channelRef: string
      parentChannelId: string
      parentMessageId: string
      openerSeq: number
      name: string
      cloneId: string | null
      machineOnline: boolean
    }
    expect(created.parentChannelId).toBe(h.ids.dmAliceBotId)
    expect(created.openerSeq).toBe(beforeDm.last_seq + 1)
    expect(created.channelRef).toBe(`/.dm/BotRW#1001/#${created.openerSeq}`)
    expect(created.name).toBe("Deploy Audit")
    expect(created.cloneId).toBeNull()
    expect(created.machineOnline).toBe(true)

    // System opener MUST NOT advance last_visible_seq (zero ghost unread badge on main DM)
    const afterDm = h.sqlite
      .prepare("SELECT last_seq, last_visible_seq FROM community_channel WHERE id = ?")
      .get(h.ids.dmAliceBotId) as { last_seq: number; last_visible_seq: number }
    expect(afterDm.last_seq).toBe(beforeDm.last_seq + 1)
    expect(afterDm.last_visible_seq).toBe(beforeDm.last_visible_seq)

    // WS-DO push received sidechat.attach with bot-perspective ref (/.dm/Alice#0001/#N)
    const pushRpc = h.counters.wsDoRpcs.find(
      (rpc) =>
        rpc.path === "/community-machine/by-id/mach-alice/push"
        && (rpc.body as { type?: string })?.type === "sidechat.attach",
    )
    expect(pushRpc?.body).toEqual({
      type: "sidechat.attach",
      botId: "bot-rw",
      channelId: created.channelId,
      channelRef: `/.dm/Alice#0001/#${created.openerSeq}`,
      title: "Deploy Audit",
      origin: "owner",
    })

    // WAE analytics emitted without PII or raw title
    const openEvent = analyticsPoints.find((p) => p.blobs[1] === "sidechat.open")
    expect(openEvent).toBeDefined()
    expect(openEvent!.blobs[0]).toBe("operation")
    expect(openEvent!.blobs[6]).toBe("sidechat")
    expect(openEvent!.blobs[7]).toBe("create")
    expect(openEvent!.blobs[8]).toBe("ok")
    expect(JSON.stringify(openEvent)).not.toContain("Deploy Audit")

    // 2. Bot-origin sidechat with cloneId is idempotent and handles offline machine gracefully
    h.setWsDoHandler((path) => {
      if (path === "/rate-limit/check") return Response.json({ allowed: true })
      if (path.includes("/broadcast/community/message-delivery")) return Response.json({ failedUserIds: [] })
      if (path.endsWith("/push")) return Response.json({ sent: 0 })
      return Response.json({ ok: true, sent: 1, attempted: 1 })
    })
    const firstBind = await createSidechat({ cloneId: "c_0123456789abcdef", title: "Background Task" })
    expect(firstBind.status).toBe(201)
    const bound1 = (await firstBind.json()) as typeof created
    expect(bound1.cloneId).toBe("c_0123456789abcdef")
    expect(bound1.machineOnline).toBe(false)

    const secondBind = await createSidechat({ cloneId: "c_0123456789abcdef", title: "Ignored Duplicate Title" })
    expect(secondBind.status).toBe(200)
    const bound2 = (await secondBind.json()) as typeof created
    expect(bound2.channelId).toBe(bound1.channelId)
    expect(bound2.parentMessageId).toBe(bound1.parentMessageId)
    expect(bound2.openerSeq).toBe(bound1.openerSeq)

    const bindAnalytics = analyticsPoints.filter(
      (p) => p.blobs[1] === "sidechat.open" && p.blobs[7] === "bind" && p.blobs[8] === "ok",
    )
    expect(bindAnalytics.length).toBe(2)

    // 3. GET /channels/:dmChannelId/threads lists persisted DM child threads for owner only
    const threadsRes = await h.callApi(`/api/community/channels/${h.ids.dmAliceBotId}/threads`, {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(threadsRes.status).toBe(200)
    const threadsBody = (await threadsRes.json()) as { threads: Array<{ id: string; name: string }> }
    const listedIds = threadsBody.threads.map((t) => t.id)
    expect(listedIds).toContain(created.channelId)
    expect(listedIds).toContain(bound1.channelId)

    const bobThreadsRes = await h.callApi(`/api/community/channels/${h.ids.dmAliceBotId}/threads`, {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect([403, 404]).toContain(bobThreadsRes.status)
  })

  it("supports ref resolution, messaging, rename, entry read, and strict third-party ACL on DM child threads", async () => {
    const createRes = await createSidechat({ title: "Perf Investigation" })
    expect(createRes.status).toBe(201)
    const sc = (await createRes.json()) as { channelId: string; openerSeq: number }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`

    // Owner sends message into sidechat -> triggers agent:wake with exact channelId & bot-relative channel ref
    h.resetCounters()
    const ownerPost = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Check the D1 query plan" }),
    })
    expect(ownerPost.status).toBe(201)
    await h.flushWaitUntil()

    const noticeRef = await queries.communityAgentInbox.resolveUnreadNoticeChannel(
      h.db,
      { channelId: sc.channelId },
      "bot-rw",
    )
    expect(noticeRef).toBe(botSidechatRef)

    const wakeRpc = h.counters.wsDoRpcs.find((rpc) => rpc.path.includes("forward-agent-wake"))
    expect(wakeRpc).toBeDefined()
    const wakeCmd = Array.isArray((wakeRpc!.body as { commands?: unknown[] })?.commands)
      ? (wakeRpc!.body as { commands: Array<{ type: string; unreadNotice: { channelId: string; channel: string } }> }).commands[0]
      : (wakeRpc!.body as { type: string; unreadNotice: { channelId: string; channel: string } })
    expect(wakeCmd?.type).toBe("agent:wake")
    expect(wakeCmd?.unreadNotice.channelId).toBe(sc.channelId)
    expect(wakeCmd?.unreadNotice.channel).toBe(botSidechatRef)

    // Owner reads /messages?entry=1 on DM child thread -> validates against CommunityConversationEntryReadSchema
    const entryRes = await h.callApi(`/api/community/channels/${sc.channelId}/messages?entry=1`, {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(entryRes.status).toBe(200)
    const entryJson = await entryRes.json()
    expect(CommunityConversationEntryReadSchema.safeParse(entryJson).success).toBe(true)

    // Owner renames sidechat
    const ownerRename = await h.callApi(`/api/community/channels/${sc.channelId}`, {
      method: "PATCH",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ name: "Perf Deep Dive" }),
    })
    expect(ownerRename.status).toBe(200)
    expect(((await ownerRename.json()) as { name: string }).name).toBe("Perf Deep Dive")

    // Bot pulls sidechat targeted inbox so it's aligned, then sends & renames via /.dm/Alice#0001/#N
    const pullRes = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: sc.channelId, ackPulled: true }),
    })
    expect(pullRes.status).toBe(200)

    const botSend = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: botSidechatRef, content: { text: "On it!" } }),
    })
    expect(botSend.status).toBe(200)
    expect(((await botSend.json()) as { state: string }).state).toBe("sent")

    const botRename = await h.callApi(
      `/api/community/channels/resolve?ref=${encodeURIComponent(botSidechatRef)}`,
      {
        method: "PATCH",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ name: "Perf Root Cause" }),
      },
    )
    expect(botRename.status).toBe(200)
    expect(((await botRename.json()) as { name: string }).name).toBe("Perf Root Cause")

    // Third party (bob & outsider) MUST be denied read, send, and rename on DM child thread
    for (const cookie of [h.tokens.bobCookie, h.tokens.outsiderCookie]) {
      const readDenied = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
        headers: h.humanHeaders(cookie),
      })
      expect([403, 404]).toContain(readDenied.status)

      const sendDenied = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
        method: "POST",
        headers: h.humanHeaders(cookie),
        body: JSON.stringify({ content: "Intruder" }),
      })
      expect([403, 404]).toContain(sendDenied.status)

      const renameDenied = await h.callApi(`/api/community/channels/${sc.channelId}`, {
        method: "PATCH",
        headers: h.humanHeaders(cookie),
        body: JSON.stringify({ name: "Pwned" }),
      })
      expect([403, 404]).toContain(renameDenied.status)
    }
  })

  it("isolates main bot inbox/pull from DM child threads while targeted channelId pulls & acks only that sidechat, and projects attention cleanly", async () => {
    // Ack existing unread for bot-rw so baseline is clean
    await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ ackPulled: true }),
    })

    const createRes = await createSidechat({ title: "Isolated Thread" })
    const sc = (await createRes.json()) as { channelId: string; openerSeq: number }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`

    // Owner posts in BOTH main DM and sidechat
    expect(
      (
        await h.callApi(`/api/community/channels/${h.ids.dmAliceBotId}/messages`, {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({ content: "Main DM ping" }),
        })
      ).status,
    ).toBe(201)
    expect(
      (
        await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({ content: "Sidechat ping" }),
        })
      ).status,
    ).toBe(201)

    // 1. Default inbox/pull (main bot, no channelId) MUST pull main DM and EXCLUDE sidechat!
    const mainPull = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ ackPulled: true }),
    })
    expect(mainPull.status).toBe(200)
    const mainBody = (await mainPull.json()) as {
      messages: Array<{ channel: string; content: { text?: string } }>
    }
    expect(mainBody.messages.some((m) => m.content.text === "Main DM ping")).toBe(true)
    expect(mainBody.messages.some((m) => m.content.text === "Sidechat ping")).toBe(false)
    expect(mainBody.messages.some((m) => m.channel === botSidechatRef)).toBe(false)

    // 2. Targeted inbox/pull with channelId pulls ONLY sidechat and advances ONLY sidechat cursor
    const sidechatPull = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: sc.channelId, ackPulled: true }),
    })
    expect(sidechatPull.status).toBe(200)
    const scBody = (await sidechatPull.json()) as {
      messages: Array<{ channel: string; content: { text?: string } }>
      ackCursors?: Array<{ channelId?: string; channel: string; seq: number }>
    }
    expect(scBody.messages).toHaveLength(1)
    expect(scBody.messages[0]!.channel).toBe(botSidechatRef)
    expect(scBody.messages[0]!.content.text).toBe("Sidechat ping")
    expect(scBody.ackCursors).toEqual([
      { channel: botSidechatRef, channelId: sc.channelId, seq: 1 },
    ])

    // Second targeted pull is empty (cursor advanced)
    const sidechatPull2 = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: sc.channelId, ackPulled: true }),
    })
    expect(((await sidechatPull2.json()) as { messages: unknown[] }).messages).toHaveLength(0)

    // Unauthorized channelId on targeted pull fails closed
    const foreignPull = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: h.ids.dmAbId }),
    })
    expect([403, 404]).toContain(foreignPull.status)

    // 3. Bot replies in sidechat AND posts an unassigned --ask Decision Card -> Owner's attention snapshot includes both cleanly!
    const botReply = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: botSidechatRef, content: { text: "Sidechat reply for Alice" } }),
    })
    expect(botReply.status).toBe(200)

    const botAsk = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: botSidechatRef,
        content: { text: "" },
        question: {
          summary: "Ship sidechat fix today?",
          questions: [{ question: "Proceed with release?", options: [{ label: "Ship", recommended: true }, { label: "Wait" }] }],
        },
      }),
    })
    expect(botAsk.status).toBe(200)

    const attRes = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(attRes.status).toBe(200)
    const attJson = await attRes.json()
    const parsedAtt = AccountAttentionSnapshotSchema.safeParse(attJson)
    expect(parsedAtt.success).toBe(true)
    if (parsedAtt.success) {
      expect(parsedAtt.data.scopes.some((s) => s.channelId === sc.channelId && s.parentChannelId === h.ids.dmAliceBotId)).toBe(true)
      expect(parsedAtt.data.included.channels.some((c) => c.id === sc.channelId && c.parentChannelId === h.ids.dmAliceBotId)).toBe(true)
      // Unassigned Decision Card in DM sidechat MUST surface in owner's Inbox To-Do items
      expect(parsedAtt.data.items.some((item) => item.kind === "question" && item.scopeId === sc.channelId)).toBe(true)
      // Top-level dms list MUST NOT contain the child thread itself
      expect(parsedAtt.data.included.dms.some((d) => d.id === sc.channelId)).toBe(false)
    }

    // 4. POST /users/me/inbox/dms/read-all MUST clear unread DM sidechat badges too
    const readAllRes = await h.callApi("/api/community/users/me/inbox/dms/read-all", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(readAllRes.status).toBe(200)

    const attAfterReadAll = AccountAttentionSnapshotSchema.parse(
      await (
        await h.callApi("/api/community/users/me/attention", {
          headers: h.humanHeaders(h.tokens.aliceCookie),
        })
      ).json(),
    )
    expect(attAfterReadAll.scopes.some((s) => s.channelId === sc.channelId && s.ordinaryUnread)).toBe(false)
  })

  it("resolves group_dm side-thread channel ref strictly once across multiple candidate bots (zero N+1)", async () => {
    const nowIso = new Date().toISOString()
    // Ensure both bot-rw and bot-ro are access + notify members of group_dm and its side thread
    for (const botId of ["bot-rw", "bot-ro"]) {
      h.sqlite
        .prepare(
          `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
           VALUES (?, ?, ?, 'access', 'explicit', ?, 0)`,
        )
        .run(`mem-gdm-${botId}`, h.ids.groupDmId, botId, nowIso)
      h.sqlite
        .prepare(
          `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
           VALUES (?, ?, ?, 'notify', 'added', ?, 0)`,
        )
        .run(`mem-gdmt-${botId}`, h.ids.groupDmThreadId, botId, nowIso)
    }

    // Create a message in the group_dm side thread and dispatch WITHOUT committed.channelRef (coldest path)
    const msgId = "msg-gdm-thread-n1-check"
    const seqRow = h.sqlite
      .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM community_message WHERE channel_id = ?")
      .get(h.ids.groupDmThreadId) as { maxSeq: number }
    const nextSeq = seqRow.maxSeq + 1
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, author_role, content, type, seq, created_at)
         VALUES (?, ?, 'alice', 'user', 'Group thread ping for both bots', 'default', ?, ?)`,
      )
      .run(msgId, h.ids.groupDmThreadId, nextSeq, nowIso)
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?")
      .run(nextSeq, nextSeq, h.ids.groupDmThreadId)

    h.resetCounters()
    const resolveSpy = vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel")
    try {
      await dispatchCommittedMessage({ db: h.db, env: h.env, executionCtx: h.execCtx }, msgId)
      await h.flushWaitUntil()

      expect(resolveSpy).toHaveBeenCalledTimes(1)
      const wokenBots = h.counters.wsDoRpcs
        .filter((rpc) => rpc.path.includes("forward-agent-wake"))
        .flatMap((rpc) => {
          const body = rpc.body as { commands?: Array<{ agentId: string; unreadNotice: { channel: string } }>; agentId?: string; unreadNotice?: { channel: string } }
          return Array.isArray(body.commands) ? body.commands : body.agentId ? [body as { agentId: string; unreadNotice: { channel: string } }] : []
        })
      const wokenIds = new Set(wokenBots.map((c) => c.agentId))
      expect(wokenIds.has("bot-rw")).toBe(true)
      expect(wokenIds.has("bot-ro")).toBe(true)
      for (const cmd of wokenBots) {
        expect(cmd.unreadNotice.channel).toMatch(new RegExp(`^/\\.group/${h.ids.groupDmId}/#\\d+$`))
      }
    } finally {
      resolveSpy.mockRestore()
    }
  })

  it("delivers approval cards (creation-requests & setup-requests) to valid DM sidechat targetChannelId and rejects foreign/archived/main-DM targets with 403", async () => {
    const createRes = await createSidechat({ title: "Provisioning" })
    const sc = (await createRes.json()) as { channelId: string; openerSeq: number }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`

    // 1. Valid targetChannelId on POST /bots/creation-requests
    const creationOk = await h.callApi("/api/community/bots/creation-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-bot-sc-1",
        targetChannelId: sc.channelId,
        bots: [
          {
            name: "SideBot",
            machineId: "mach-alice",
            backendId: "claude",
            reason: "Helper for provisioning",
          },
        ],
      }),
    })
    expect(creationOk.status).toBe(201)
    const creationBody = (await creationOk.json()) as { dmRef: string; cardMessageId: string }
    expect(creationBody.dmRef).toBe(botSidechatRef)

    // Verify card message landed in sc.channelId and is hydrated on read
    const msgsRes = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(msgsRes.status).toBe(200)
    const msgsBody = (await msgsRes.json()) as {
      messages: Array<{ id: string; botCreation?: { requestId: string } }>
    }
    expect(msgsBody.messages.find((m) => m.id === creationBody.cardMessageId)?.botCreation?.requestId).toBe("req-bot-sc-1")

    // 2. Valid targetChannelId on POST /servers/setup-requests
    const setupOk = await h.callApi("/api/community/servers/setup-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-srv-sc-1",
        targetChannelId: sc.channelId,
        name: "OpsSpace",
        reason: "Dedicated ops space",
      }),
    })
    expect(setupOk.status).toBe(201)
    expect(((await setupOk.json()) as { dmRef: string }).dmRef).toBe(botSidechatRef)

    // 3. Foreign channel, main DM, and non-existent targetChannelId -> strict 403
    for (const badTargetId of [h.ids.pubChannelId, h.ids.dmAliceBotId, h.ids.dmAbId, "nonexistent-ch"]) {
      const badCreate = await h.callApi("/api/community/bots/creation-requests", {
        method: "POST",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({
          requestId: `req-bad-create-${badTargetId}`,
          targetChannelId: badTargetId,
          bots: [{ name: "BadBot", machineId: "mach-alice", backendId: "claude", reason: "nope" }],
        }),
      })
      expect(badCreate.status).toBe(403)

      const badSetup = await h.callApi("/api/community/servers/setup-requests", {
        method: "POST",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({
          requestId: `req-bad-setup-${badTargetId}`,
          targetChannelId: badTargetId,
          name: "BadSpace",
          reason: "nope",
        }),
      })
      expect(badSetup.status).toBe(403)
    }

    // 4. Archived sidechat targetChannelId -> strict 403
    h.sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run(sc.channelId)
    const archivedCreate = await h.callApi("/api/community/bots/creation-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-archived-create",
        targetChannelId: sc.channelId,
        bots: [{ name: "ArchBot", machineId: "mach-alice", backendId: "claude", reason: "archived" }],
      }),
    })
    expect(archivedCreate.status).toBe(403)
  })

  it("rejects DELETE on DM sidechats with 400 and preserves sidechat intact (P1-9)", async () => {
    const sc = (await (await createSidechat({ title: "Archive Only" })).json()) as {
      channelId: string
    }
    const delRes = await h.callApi(`/api/community/channels/${sc.channelId}`, {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(delRes.status).toBe(400)
    const body = (await delRes.json()) as { error: unknown }
    expect(JSON.stringify(body.error)).toMatch(/archive/i)

    const readRes = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(readRes.status).toBe(200)
  })

  it("commits opener+thread atomically with srv:sidechat nonce, guards soft-deleted opener, restores archived replay participants+WS, and rejects blocked DM (P1-10 & P2-5)", async () => {
    h.resetCounters()
    const createRes = await createSidechat({ title: "Atomic Clone", cloneId: "cl_atomic" })
    expect(createRes.status).toBe(201)
    const sc = (await createRes.json()) as {
      channelId: string
      parentMessageId: string
      parentChannelId: string
    }
    await h.flushWaitUntil()

    const openerNonce = h.sqlite
      .prepare("SELECT client_nonce FROM community_message WHERE id = ?")
      .get(sc.parentMessageId) as { client_nonce: string | null }
    expect(openerNonce.client_nonce).toBe("srv:sidechat:bot-rw:cl_atomic")

    // CHILD_CHANNEL_CREATE must fire before MESSAGE_CREATE on the DM
    type BroadcastEventShape = {
      type?: string
      channelId?: string
      changes?: { archived?: boolean }
      event?: { type?: string; channelId?: string; changes?: { archived?: boolean } }
    }
    const extractBroadcastEvents = (): Array<{
      type?: string
      channelId?: string
      changes?: { archived?: boolean }
    }> =>
      h.counters.wsDoRpcs
        .filter((rpc) => rpc.path.includes("broadcast"))
        .flatMap((rpc) => {
          const body = rpc.body as {
            message?: BroadcastEventShape
            deliveries?: Array<{ message?: BroadcastEventShape }>
          }
          const unwrap = (m?: BroadcastEventShape) => m?.event ?? m
          if (body.message) {
            const ev = unwrap(body.message)
            return ev ? [ev] : []
          }
          return (body.deliveries ?? [])
            .map((d) => unwrap(d.message))
            .filter((ev): ev is NonNullable<typeof ev> => Boolean(ev))
        })
    const dmBroadcastTypes = extractBroadcastEvents().map((e) => e?.type)
    const childIdx = dmBroadcastTypes.indexOf(WS_EVENTS.CHILD_CHANNEL_CREATE)
    const msgIdx = dmBroadcastTypes.indexOf(WS_EVENTS.MESSAGE_CREATE)
    expect(childIdx).toBeGreaterThanOrEqual(0)
    if (msgIdx >= 0) expect(childIdx).toBeLessThan(msgIdx)

    // Archive sidechat and drop its notify rows + cursors, then replay with same cloneId
    h.sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run(sc.channelId)
    h.sqlite
      .prepare("DELETE FROM community_channel_member WHERE channel_id = ? AND relation = 'notify'")
      .run(sc.channelId)
    h.sqlite
      .prepare("DELETE FROM account_channel_cursor WHERE channel_id = ?")
      .run(sc.channelId)

    h.resetCounters()
    const replayRes = await createSidechat({ title: "Atomic Clone", cloneId: "cl_atomic" })
    expect(replayRes.status).toBe(200)
    const replayBody = (await replayRes.json()) as { channelId: string }
    expect(replayBody.channelId).toBe(sc.channelId)
    await h.flushWaitUntil()

    const unarchived = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(sc.channelId) as { archived: number }
    expect(unarchived.archived).toBe(0)
    const restoredMembers = h.sqlite
      .prepare(
        "SELECT user_id FROM community_channel_member WHERE channel_id = ? AND relation = 'notify' ORDER BY user_id",
      )
      .all(sc.channelId) as Array<{ user_id: string }>
    expect(restoredMembers.map((r) => r.user_id)).toEqual(["alice", "bot-rw"])
    const updateBroadcasts = extractBroadcastEvents().filter(
      (e) => e?.type === WS_EVENTS.CHILD_CHANNEL_UPDATE,
    )
    expect(updateBroadcasts.some((e) => e?.channelId === sc.channelId && e?.changes?.archived === false)).toBe(true)

    // Soft-deleting opener must not brick subsequent sidechat creation for the same cloneId
    h.sqlite
      .prepare("UPDATE community_message SET deleted_at = ? WHERE id = ?")
      .run(new Date().toISOString(), sc.parentMessageId)
    const recreatedRes = await createSidechat({ title: "Fresh Clone", cloneId: "cl_atomic" })
    expect(recreatedRes.status).toBe(201)
    const recreated = (await recreatedRes.json()) as { channelId: string; parentMessageId: string }
    expect(recreated.channelId).not.toBe(sc.channelId)
    expect(recreated.parentMessageId).not.toBe(sc.parentMessageId)

    // Blocked owner-bot DM returns 403
    h.sqlite
      .prepare(
        `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
         VALUES ('blk-owner-bot', 'alice', 'bot-rw', 'blocked', ?, ?)`,
      )
      .run(new Date().toISOString(), new Date().toISOString())
    const blockedRes = await createSidechat({ title: "Blocked" })
    expect(blockedRes.status).toBe(403)
    expect(JSON.stringify(((await blockedRes.json()) as { error: unknown }).error)).toMatch(/blocked/i)
  })

  it("enforces SQL readability predicates for blocked/deleted peers and non-owner-bot DM threads across attachments, pages, notifications, and channelReadableSql (P1-11)", async () => {
    const sc = (await (await createSidechat({ title: "SQL Guard" })).json()) as {
      channelId: string
    }
    const nowIso = new Date().toISOString()

    // Seed attachment + message + page (owned by bob, linked in DM sidechat so Alice reads via readableLinks)
    h.sqlite
      .prepare(
        `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, created_at)
         VALUES ('att-sc-1', 'bot-rw', 'k/sc1', 'report.txt', 'text/plain', 12, ?),
                ('att-page-sc-1', 'bob', 'k/psc1', 'page.zip', 'application/zip', 42, ?)`,
      )
      .run(nowIso, nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at)
         VALUES ('msg-sc-att', ?, 'bot-rw', 'See attachment', 'default', 1, ?)`,
      )
      .run(sc.channelId, nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message_attachment (message_id, attachment_id, position)
         VALUES ('msg-sc-att', 'att-sc-1', 0)`,
      )
      .run()
    h.sqlite
      .prepare(
        `INSERT INTO community_page (id, artifact_id, archive_attachment_id, owner_user_id, type, title, created_at)
         VALUES ('page-sc-1', 'art-sc-1', 'att-page-sc-1', 'bob', 'html', 'Sidechat Doc', ?)`,
      )
      .run(nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message_page (message_id, page_id)
         VALUES ('msg-sc-att', 'page-sc-1')`,
      )
      .run()
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id = ?")
      .run(sc.channelId)

    // Baseline: Alice can read attachment, page, channelReadableSql, and notification eligibility
    expect(
      (await queries.communityAttachment.getReadableAttachmentById(h.db, "att-sc-1", "alice"))?.id,
    ).toBe("att-sc-1")
    expect((await queries.communityPage.getReadableResource(h.db, "page-sc-1", "alice"))?.id).toBe(
      "page-sc-1",
    )
    const baselineNotif = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["alice"],
      "msg-sc-att",
    )
    expect(baselineNotif.get("alice")?.isReadable).toBe(true)

    // 1. Block peer -> all SQL-gated paths deny Alice
    h.sqlite
      .prepare(
        `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
         VALUES ('blk-sc-sql', 'alice', 'bot-rw', 'blocked', ?, ?)`,
      )
      .run(nowIso, nowIso)
    expect(await queries.communityAttachment.getReadableAttachmentById(h.db, "att-sc-1", "alice")).toBeNull()
    expect(await queries.communityPage.getReadableResource(h.db, "page-sc-1", "alice")).toBeNull()
    const blockedNotif = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["alice"],
      "msg-sc-att",
    )
    expect(blockedNotif.get("alice")?.isReadable).toBe(false)
    expect(
      await queries.communityChannel.listReadableChannelsForUser(h.db, "alice", [sc.channelId]),
    ).toEqual([])

    // 2. Unblock, then soft-delete bot peer -> resolveAndAuthorize & all SQL-gated paths deny Alice
    h.sqlite.prepare("DELETE FROM community_friendship WHERE id = 'blk-sc-sql'").run()
    h.sqlite.prepare('UPDATE "user" SET "deletedAt" = ? WHERE id = ?').run(nowIso, "bot-rw")
    expect(
      (await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
        headers: h.humanHeaders(h.tokens.aliceCookie),
      })).status,
    ).toBe(404)
    expect(await queries.communityAttachment.getReadableAttachmentById(h.db, "att-sc-1", "alice")).toBeNull()
    expect(await queries.communityPage.getReadableResource(h.db, "page-sc-1", "alice")).toBeNull()
    const deletedNotif = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["alice"],
      "msg-sc-att",
    )
    expect(deletedNotif.get("alice")?.isReadable).toBe(false)
    expect(
      await queries.communityChannel.listReadableChannelsForUser(h.db, "alice", [sc.channelId]),
    ).toEqual([])
    h.sqlite.prepare('UPDATE "user" SET "deletedAt" = NULL WHERE id = ?').run("bot-rw")

    // 3. Forged thread under a human-human DM (not an owner-bot pair) -> all SQL-gated paths deny both humans
    h.sqlite
      .prepare(
        `INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, creator_id, archived, created_at)
         VALUES ('forged-human-dm-thread', NULL, 'Forged', 'thread', ?, 'alice', 0, ?)`,
      )
      .run(h.ids.dmAbId, nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, created_at)
         VALUES ('att-forged-1', 'bob', 'k/f1', 'secret.txt', 'text/plain', 5, ?)`,
      )
      .run(nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at)
         VALUES ('msg-forged-1', 'forged-human-dm-thread', 'bob', 'forged', 'default', 1, ?)`,
      )
      .run(nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message_attachment (message_id, attachment_id, position)
         VALUES ('msg-forged-1', 'att-forged-1', 0)`,
      )
      .run()
    expect(
      await queries.communityAttachment.getReadableAttachmentById(h.db, "att-forged-1", "alice"),
    ).toBeNull()
    expect(
      await queries.communityChannel.listReadableChannelsForUser(h.db, "alice", [
        "forged-human-dm-thread",
      ]),
    ).toEqual([])
    const forgedNotif = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["alice", "bob"],
      "msg-forged-1",
    )
    expect(forgedNotif.get("alice")?.isReadable).toBe(false)
    expect(forgedNotif.get("bob")?.isReadable).toBe(false)
  })

  it("emits bot-perspective DM ref in localWakes for ref-based human sends to DM sidechats (P1-12)", async () => {
    const sc = (await (await createSidechat({ title: "Local Wake Ref" })).json()) as {
      channelId: string
      channelRef: string
      openerSeq: number
    }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`
    expect(sc.channelRef).toBe(`/.dm/BotRW#1001/#${sc.openerSeq}`)

    // 1. HTTP send by channelId with X-Alook-Local-Machine-Id
    const sendRes = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      method: "POST",
      headers: {
        ...h.humanHeaders(h.tokens.aliceCookie),
        "X-Alook-Local-Machine-Id": "mach-alice",
      },
      body: JSON.stringify({
        content: "Ping from owner via channelId with local wake",
      }),
    })
    expect(sendRes.status).toBe(201)
    const sendBody = (await sendRes.json()) as {
      localWakes?: Array<{ agentId: string; unreadNotice: { channel: string } }>
    }
    const botWake = sendBody.localWakes?.find((w) => w.agentId === "bot-rw")
    expect(botWake).toBeDefined()
    expect(botWake!.unreadNotice.channel).toBe(botSidechatRef)
    expect(botWake!.unreadNotice.channel).not.toBe(sc.channelRef)

    // 2. Ref-based handleHumanSend with owner-perspective DM ref + localMachineId
    const refSendRes = await handleHumanSend(
      { db: h.db, env: h.env, executionCtx: h.execCtx },
      "alice",
      { ref: sc.channelRef },
      { content: "Ping from owner via DM ref with local wake" },
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
      { localMachineId: "mach-alice" },
    )
    expect(refSendRes.status).toBe(201)
    const refSendBody = (await refSendRes.json()) as {
      localWakes?: Array<{ agentId: string; unreadNotice: { channel: string } }>
    }
    const refBotWake = refSendBody.localWakes?.find((w) => w.agentId === "bot-rw")
    expect(refBotWake).toBeDefined()
    expect(refBotWake!.unreadNotice.channel).toBe(botSidechatRef)
    expect(refBotWake!.unreadNotice.channel).not.toBe(sc.channelRef)
  })

  it("exposes hasSidechats on GET /users/me/dms only for owned-bot DMs with active sidechats (P1-13)", async () => {
    const fetchDms = async () => {
      const res = await h.callApi("/api/community/users/me/dms", {
        headers: h.humanHeaders(h.tokens.aliceCookie),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as {
        conversations: Array<{ id: string; hasSidechats?: boolean }>
      }
    }

    const before = await fetchDms()
    expect(before.conversations.find((c) => c.id === h.ids.dmAliceBotId)?.hasSidechats).toBeUndefined()
    expect(before.conversations.find((c) => c.id === h.ids.dmAbId)?.hasSidechats).toBeUndefined()

    const sc = (await (await createSidechat({ title: "Active Sidebar" })).json()) as {
      channelId: string
    }
    const withActive = await fetchDms()
    expect(withActive.conversations.find((c) => c.id === h.ids.dmAliceBotId)?.hasSidechats).toBe(true)
    expect(withActive.conversations.find((c) => c.id === h.ids.dmAbId)?.hasSidechats).toBeUndefined()

    h.sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run(sc.channelId)
    const afterArchive = await fetchDms()
    expect(afterArchive.conversations.find((c) => c.id === h.ids.dmAliceBotId)?.hasSidechats).toBeUndefined()
  })

  it("handles P2-5 polish: skips mentions in DM sidechats, skips listChildChannels on human DMs, preserves sidechat dmRef on idempotent approval retries, and respects archived parent on inbox pull", async () => {
    const sc = (await (await createSidechat({ title: "P2 Polish" })).json()) as {
      channelId: string
      openerSeq: number
    }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`

    // 1. DM sidechat skips community_mention insert
    const msgRes = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Hello @BotRW#0001 in sidechat" }),
    })
    expect(msgRes.status).toBe(201)
    const msgBody = (await msgRes.json()) as { message: { id: string } }
    const mentionCount = h.sqlite
      .prepare("SELECT count(*) AS n FROM community_mention WHERE message_id = ?")
      .get(msgBody.message.id) as { n: number }
    expect(mentionCount.n).toBe(0)

    // 2. Human DM GET /channels/:dmId/threads skips listChildChannels
    const listChildSpy = vi.spyOn(queries.communityChannel, "listChildChannels")
    try {
      const threadsRes = await h.callApi(`/api/community/channels/${h.ids.dmAbId}/threads`, {
        headers: h.humanHeaders(h.tokens.aliceCookie),
      })
      expect(threadsRes.status).toBe(200)
      const threadsBody = (await threadsRes.json()) as { threads: unknown[] }
      expect(threadsBody.threads).toEqual([])
      expect(listChildSpy).not.toHaveBeenCalled()
    } finally {
      listChildSpy.mockRestore()
    }

    // 3. Idempotent retry without targetChannelId preserves stored sidechat dmRef
    const firstCreate = await h.callApi("/api/community/bots/creation-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-retry-sidechat",
        targetChannelId: `  ${sc.channelId}  `,
        bots: [{ name: "RetryBot", machineId: "mach-alice", backendId: "claude", reason: "retry test" }],
      }),
    })
    expect(firstCreate.status).toBe(201)
    expect(((await firstCreate.json()) as { dmRef: string }).dmRef).toBe(botSidechatRef)

    const retryCreate = await h.callApi("/api/community/bots/creation-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-retry-sidechat",
        bots: [{ name: "RetryBot", machineId: "mach-alice", backendId: "claude", reason: "retry test" }],
      }),
    })
    expect(retryCreate.status).toBe(200)
    expect(((await retryCreate.json()) as { dmRef: string }).dmRef).toBe(botSidechatRef)

    const firstSetup = await h.callApi("/api/community/servers/setup-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-setup-retry-sc",
        targetChannelId: `  ${sc.channelId}  `,
        name: "RetrySpace",
        reason: "retry setup",
      }),
    })
    expect(firstSetup.status).toBe(201)
    expect(((await firstSetup.json()) as { dmRef: string }).dmRef).toBe(botSidechatRef)

    const retrySetup = await h.callApi("/api/community/servers/setup-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-setup-retry-sc",
        name: "RetrySpace",
        reason: "retry setup",
      }),
    })
    expect(retrySetup.status).toBe(200)
    expect(((await retrySetup.json()) as { dmRef: string }).dmRef).toBe(botSidechatRef)

    // 4. POST /users/me/inbox/pull with channelId skips when parentChannel is archived
    h.sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run(h.ids.dmAliceBotId)
    const pullRes = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: sc.channelId }),
    })
    expect(pullRes.status).toBe(200)
    const pullBody = (await pullRes.json()) as { messages: unknown[] }
    expect(pullBody.messages).toEqual([])
    h.sqlite.prepare("UPDATE community_channel SET archived = 0 WHERE id = ?").run(h.ids.dmAliceBotId)
  })

  it("validates POST /bots/:botId/sidechats error cases: invalid JSON, invalid payload, oversized body, blocked bot, and concurrent opener race recovery", async () => {
    // 1. Invalid JSON body -> 400
    const badJson = await h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: "{not-json",
    })
    expect(badJson.status).toBe(400)

    // 2. Oversized body (>8 KiB) -> 413
    const tooLarge = await h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ title: "a".repeat(10_000) }),
    })
    expect(tooLarge.status).toBe(413)

    // 3. Invalid Zod payload (non-string title) -> 400
    const badPayload = await h.callApi("/api/community/bots/bot-rw/sidechats", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ title: 12345 }),
    })
    expect(badPayload.status).toBe(400)

    // 4. Blocked owner<->bot pair -> 403 blocked
    h.sqlite
      .prepare(
        "INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, ?, 'blocked', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')",
      )
      .run("fr-block-sc", "alice", "bot-rw")
    const blockedRes = await createSidechat({ title: "Blocked" })
    expect(blockedRes.status).toBe(403)
    await expect(blockedRes.json()).resolves.toMatchObject({ error: { code: "blocked" } })
    h.sqlite.prepare("DELETE FROM community_friendship WHERE id = 'fr-block-sc'").run()

    // 5. Concurrent race dedup paths inside createBotSidechatOpenerAndThread:
    //    (a) active thread dedup, (b) archived thread restore, (c) missing thread -> 409, (d) deleted opener -> 409
    const dispatchDeps = { db: h.db, env: h.env, executionCtx: h.execCtx }
    const fanoutDeps = { db: h.db, env: h.env, executionCtx: h.execCtx }
    const nonce = "srv:sidechat:bot-rw:c_race_dedup_1"
    const first = await createBotSidechatOpenerAndThread(dispatchDeps, fanoutDeps, {
      ownerId: "alice",
      botId: "bot-rw",
      ownerBotDmId: h.ids.dmAliceBotId,
      title: "Race Task",
      cloneId: "c_race_dedup_1",
      origin: "bot",
      clientNonce: nonce,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.created).toBe(true)

    // (a) Active dedup replay
    const replayActive = await createBotSidechatOpenerAndThread(dispatchDeps, fanoutDeps, {
      ownerId: "alice",
      botId: "bot-rw",
      ownerBotDmId: h.ids.dmAliceBotId,
      title: "Race Task",
      cloneId: "c_race_dedup_1",
      origin: "bot",
      clientNonce: nonce,
    })
    expect(replayActive.ok).toBe(true)
    if (replayActive.ok) {
      expect(replayActive.created).toBe(false)
      expect(replayActive.thread.id).toBe(first.thread.id)
    }

    // (b) Archived dedup replay restores thread to archived: 0
    h.sqlite.prepare("UPDATE community_channel SET archived = 1 WHERE id = ?").run(first.thread.id)
    const replayArchived = await createBotSidechatOpenerAndThread(dispatchDeps, fanoutDeps, {
      ownerId: "alice",
      botId: "bot-rw",
      ownerBotDmId: h.ids.dmAliceBotId,
      title: "Race Task",
      cloneId: "c_race_dedup_1",
      origin: "bot",
      clientNonce: nonce,
    })
    expect(replayArchived.ok).toBe(true)
    if (replayArchived.ok) {
      expect(replayArchived.created).toBe(false)
      expect(replayArchived.thread.archived).toBe(0)
    }

    // (c) Missing thread row for existing opener -> 409
    h.sqlite.prepare("DELETE FROM community_channel WHERE id = ?").run(first.thread.id)
    const missingThread = await createBotSidechatOpenerAndThread(dispatchDeps, fanoutDeps, {
      ownerId: "alice",
      botId: "bot-rw",
      ownerBotDmId: h.ids.dmAliceBotId,
      title: "Race Task",
      cloneId: "c_race_dedup_1",
      origin: "bot",
      clientNonce: nonce,
    })
    expect(missingThread).toEqual({
      ok: false,
      status: 409,
      error: "sidechat thread missing for opener",
    })

    // (d) Soft-deleted opener -> 409
    h.sqlite
      .prepare("UPDATE community_message SET deleted_at = '2026-12-20T01:00:00.000Z' WHERE id = ?")
      .run(first.openerId)
    const deletedOpener = await createBotSidechatOpenerAndThread(dispatchDeps, fanoutDeps, {
      ownerId: "alice",
      botId: "bot-rw",
      ownerBotDmId: h.ids.dmAliceBotId,
      title: "Race Task",
      cloneId: "c_race_dedup_1",
      origin: "bot",
      clientNonce: nonce,
    })
    expect(deletedOpener).toEqual({
      ok: false,
      status: 409,
      error: "sidechat opener was deleted",
    })
  })

  it("handles unassigned decision cards in DM sidechats, targeted inbox pull pre-ack/mentions/auth errors, DM child channel listing, and missing DM thread refs", async () => {
    const sc = (await (await createSidechat({ title: "Decision & Pull" })).json()) as {
      channelId: string
      openerSeq: number
    }
    const botSidechatRef = `/.dm/Alice#0001/#${sc.openerSeq}`

    // 1. Bot posts unassigned decision_card in DM sidechat -> auto-assigns owner & appears in owner's attention items
    const askRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: botSidechatRef,
        content: { text: "" },
        question: {
          summary: "Deploy R5?",
          questions: [{ question: "Proceed with R5?", options: [{ label: "Ship it" }, { label: "Hold" }] }],
        },
      }),
    })
    expect(askRes.status).toBe(200)
    const attentionRes = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(attentionRes.status).toBe(200)
    const attentionBody = (await attentionRes.json()) as {
      items: Array<{ kind: string; scopeId?: string }>
    }
    expect(
      attentionBody.items.some((item) => item.kind === "question" && item.scopeId === sc.channelId),
    ).toBe(true)

    // 1b. Decision cards in 1:1 DM, server channel with explicit mention, and unassigned server channel
    const dmAskRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/.dm/Alice#0001",
        content: { text: "" },
        question: {
          summary: "DM question?",
          questions: [{ question: "Confirm?", options: [{ label: "Yes" }, { label: "No" }] }],
        },
      }),
    })
    expect(dmAskRes.status).toBe(200)

    const srvMentionAskRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        content: { text: "" },
        question: {
          summary: "Server mention question?",
          mentions: ["@Alice#0001"],
          questions: [{ question: "Confirm?", options: [{ label: "Yes" }, { label: "No" }] }],
        },
      }),
    })
    expect(srvMentionAskRes.status).toBe(200)

    const srvUnassignedAskRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        content: { text: "" },
        question: {
          summary: "Server unassigned question?",
          questions: [{ question: "Confirm?", options: [{ label: "Yes" }, { label: "No" }] }],
        },
      }),
    })
    expect(srvUnassignedAskRes.status).toBe(200)

    // 2. Targeted POST /users/me/inbox/pull error, pre-ack cursor, and mentions-only notification level
    const badPull = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channelId: "nonexistent-channel-id" }),
    })
    expect(badPull.status).toBe(404)

    // Alice posts a message in sidechat so bot has an unread message to pre-ack and pull
    const ownerMsg = await h.callApi(`/api/community/channels/${sc.channelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Check this sidechat message" }),
    })
    expect(ownerMsg.status).toBe(201)
    const ownerMsgBody = (await ownerMsg.json()) as { message: { seq: number } }

    // Set channel notification level for bot-rw on sidechat to 'mentions'
    await queries.communityNotificationSetting.setChannelLevel(h.db, {
      userId: "bot-rw",
      channelId: sc.channelId,
      level: "mentions",
      actorKind: "bot",
    })
    const pullMentions = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channelId: sc.channelId,
        ack: [{ channel: botSidechatRef, upToSeq: ownerMsgBody.message.seq }],
      }),
    })
    expect(pullMentions.status).toBe(200)
    const pullMentionsBody = (await pullMentions.json()) as { messages: unknown[] }
    expect(pullMentionsBody.messages).toEqual([])

    // 3. List child threads under DM parent ref (covers list-channels.ts DM thread resolution)
    const listChildRes = await h.callApi(
      `/api/community/servers/resolve/channels?channel=${encodeURIComponent("/.dm/Alice#0001")}`,
      { headers: h.botHeaders(h.tokens.botRwBearer) },
    )
    expect(listChildRes.status).toBe(200)
    const listChildBody = (await listChildRes.json()) as {
      channels: Array<{ ref: string; type: string }>
    }
    expect(listChildBody.channels.some((c) => c.ref === botSidechatRef && c.type === "thread")).toBe(true)

    // 4. Sending to a non-existent DM sidechat thread ref -> 404 (covers resolve-ref.ts DM_SERVER miss)
    const missingRefRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/.dm/Alice#0001/#99999", content: { text: "ghost" } }),
    })
    expect(missingRefRes.status).toBe(404)
  })
})
