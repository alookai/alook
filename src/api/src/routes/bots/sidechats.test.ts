import {
  AccountAttentionSnapshotSchema,
  CommunityConversationEntryReadSchema,
} from "@alook/shared"
import type { AnalyticsEngineDataPointShape } from "@alook/shared/analytics"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { dispatchCommittedMessage } from "../../services/message-dispatcher"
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
})
