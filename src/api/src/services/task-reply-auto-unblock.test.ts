import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { WS_EVENTS, type HostCommand } from "@alook/shared"
import { queries } from "@alook/shared/db"
import {
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
} from "@alook/shared/owner-auth"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  analyzeQueryPlans,
  createKernelHarness,
  type KernelHarness,
} from "../../test/messaging-kernel-v2/kernel-fixture.harness"
import { DaemonGateway } from "../../../daemon/src/auth/daemon-gateway"
import { OwnerTrustStore, computeOwnerKeyIdSync } from "../../../daemon/src/auth/owner-trust-store"
import { autoUnblockTaskMarksOnHumanReply } from "./task-reply-auto-unblock"

function extractBotTaskUpdates(h: KernelHarness) {
  const out: Array<{ userId: string; event: Record<string, unknown> }> = []
  for (const rpc of h.counters.wsDoRpcs) {
    const body = rpc.body as Record<string, unknown> | null
    if (!body || typeof body !== "object") continue
    const m = /^\/broadcast\/community\/user\/([^/]+)$/.exec(rpc.path)
    if (m && body.type === WS_EVENTS.BOT_TASK_UPDATE) {
      const userId = decodeURIComponent(m[1]!).replace(/^u:/, "")
      out.push({ userId, event: body })
      continue
    }
    if (Array.isArray(body.deliveries)) {
      for (const d of body.deliveries as Array<{ userId: string; event: Record<string, unknown> }>) {
        if (d.event?.type === WS_EVENTS.BOT_TASK_UPDATE) out.push(d)
      }
    }
  }
  return out
}

function extractAgentEvents(h: KernelHarness): Array<{
  machineId: string
  command: Extract<HostCommand, { type: "agent:event" }>
}> {
  const out: Array<{
    machineId: string
    command: Extract<HostCommand, { type: "agent:event" }>
  }> = []
  for (const rpc of h.counters.wsDoRpcs) {
    const match = /^\/community-machine\/by-id\/([^/]+)\/push$/.exec(rpc.path)
    if (!match) continue
    const cmd = rpc.body as HostCommand | null
    if (cmd && cmd.type === "agent:event") {
      out.push({ machineId: decodeURIComponent(match[1]!), command: cmd })
    }
  }
  return out
}

function extractAgentWakes(h: KernelHarness): Array<{
  machineId: string
  command: Extract<HostCommand, { type: "agent:wake" }>
}> {
  const out: Array<{
    machineId: string
    command: Extract<HostCommand, { type: "agent:wake" }>
  }> = []
  for (const rpc of h.counters.wsDoRpcs) {
    const single = /^\/community-machine\/by-id\/([^/]+)\/forward-agent-wake$/.exec(rpc.path)
    if (single) {
      const cmd = rpc.body as HostCommand | null
      if (cmd && cmd.type === "agent:wake") {
        out.push({ machineId: decodeURIComponent(single[1]!), command: cmd })
      }
      continue
    }
    const batch = /^\/community-machine\/by-id\/([^/]+)\/forward-agent-wake-batch$/.exec(rpc.path)
    if (batch) {
      const commands = (rpc.body as { commands?: HostCommand[] } | null)?.commands ?? []
      for (const cmd of commands) {
        if (cmd && cmd.type === "agent:wake") {
          out.push({ machineId: decodeURIComponent(batch[1]!), command: cmd })
        }
      }
    }
  }
  return out
}

describe("Task Detail reply auto-unblock: end-to-end persistence, broadcast, bot-only notice & zero leakage", () => {
  let h: KernelHarness
  let analyticsPoints: Array<{ blobs: string[]; doubles: number[] }>

  beforeEach(async () => {
    h = await createKernelHarness()
    analyticsPoints = []
    h.env.ANALYTICS = {
      writeDataPoint: (point: { blobs: string[]; doubles: number[] }) => {
        analyticsPoints.push(point)
      },
    } as never
  })

  afterEach(() => {
    h.close()
  })

  it(
    "auto-unblocks single-blocker mark on Task Detail reply, emits WS + bot notice + WAE, 0 leak & 0 scans",
    async () => {
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Waiting on your go-ahead",
      following: true,
      blocked: true,
      blockedBy: ["alice"],
      hold: false,
    })

    h.resetCounters()
    analyticsPoints = []

    const res = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Approved, go ahead!",
        replyToId: "msg-pub-root",
        nonce: "n_unblock_single",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(res.status).toBe(201)
    await h.flushWaitUntil()

    // 1. Mark updated to running while preserving note, following=true, hold=false
    const mark = await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")
    expect(mark).toMatchObject({
      blocked: false,
      blockedBy: [],
      following: true,
      hold: false,
      note: "Waiting on your go-ahead",
    })

    // 2. Task event log appended 'resumed'
    const events = h.sqlite
      .prepare("SELECT bot_id, kind, note, blocked_by FROM community_bot_task_event WHERE message_id = ?")
      .all("msg-pub-root") as Array<{ bot_id: string; kind: string; note: string | null; blocked_by: string | null }>
    expect(events).toEqual([
      {
        bot_id: "bot-rw",
        kind: "resumed",
        note: "Waiting on your go-ahead",
        blocked_by: null,
      },
    ])

    // 3. Authoritative Tasks API immediately reports running with no blockedBy
    const tasksRes = await h.callApi("/api/community/bots/tasks", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(tasksRes.status).toBe(200)
    const tasksJson = (await tasksRes.json()) as {
      tasks: Array<{ messageId: string; status: string; blockedBy?: unknown[] }>
    }
    const task = tasksJson.tasks.find((t) => t.messageId === "msg-pub-root")
    expect(task).toBeDefined()
    expect(task?.status).toBe("running")
    expect(task?.blockedBy).toBeUndefined()

    // 4. WS BOT_TASK_UPDATE broadcast emitted only to owner (drives Desktop/Web/Mobile + Live Activity)
    const taskUpdates = extractBotTaskUpdates(h)
    expect(taskUpdates).toHaveLength(1)
    expect(taskUpdates[0]).toMatchObject({
      userId: "alice",
      event: {
        type: WS_EVENTS.BOT_TASK_UPDATE,
        botId: "bot-rw",
        channelId: "ch-pub",
        messageId: "msg-pub-root",
        state: "running",
      },
    })

    // 5. Unified wake: bot-rw is already woken by ch-pub broadcast -> single agent:wake with taskAutoUnblocked, 0 duplicate agent:event!
    const agentWakes = extractAgentWakes(h).filter((w) => w.command.agentId === "bot-rw")
    expect(agentWakes).toHaveLength(1)
    expect(agentWakes[0]!.machineId).toBe("mach-alice")
    expect(agentWakes[0]!.command.unreadNotice.taskAutoUnblocked).toEqual({
      taskSeq: 1,
      remainingBlocked: false,
    })
    expect(extractAgentEvents(h)).toHaveLength(0)

    // 6. Cross-layer zero-leakage contract: human messages, inbox, unread, notifications have ZERO notice rows
    const channelMsgsRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(channelMsgsRes.status).toBe(200)
    const channelMsgs = (await channelMsgsRes.json()) as {
      messages: Array<{ content: string; type: string }>
    }
    expect(channelMsgs.messages.map((m) => m.content)).toEqual(["Welcome to general", "Approved, go ahead!"])
    expect(channelMsgs.messages.every((m) => !m.content.includes("[System notice]"))).toBe(true)

    const aliceInboxRes = await h.callApi("/api/community/inbox", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    const bobInboxRes = await h.callApi("/api/community/inbox", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(await aliceInboxRes.text()).not.toContain("auto-unblocked")
    expect(await bobInboxRes.text()).not.toContain("auto-unblocked")

    const dmMsgCount = h.sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM community_message WHERE content LIKE '%auto-unblocked%'")
      .get() as { cnt: number }
    expect(dmMsgCount.cnt).toBe(0)

    const aliceCursor = h.sqlite
      .prepare("SELECT has_unread FROM account_channel_cursor WHERE channel_id = 'ch-pub' AND account_id = 'alice'")
      .get() as { has_unread: number } | undefined
    expect(aliceCursor?.has_unread ?? 0).toBe(0)

    // 7. WAE telemetry emitted (operation/ok, 0-PII)
    const waePoint = analyticsPoints.find((p) => p.blobs.includes("task.reply_auto_unblock"))
    expect(waePoint).toBeDefined()
    expect(waePoint!.blobs).toContain("operation")
    expect(waePoint!.blobs).toContain("task_detail")
    expect(waePoint!.blobs).toContain("unblocked")
    expect(waePoint!.blobs).toContain("ok")
    expect(waePoint!.blobs.join(" ")).not.toContain("alice")
    expect(waePoint!.blobs.join(" ")).not.toContain("msg-pub-root")
    expect(waePoint!.doubles[1]).toBe(1)

    // 8. Query plan check: 0 business table scans
    const planAudit = analyzeQueryPlans(h.sqlite, h.counters.statements)
    expect(planAudit.businessTableScans).toEqual([])
  })

  it("handles multi-blocker partial unblock and multi-bot task marks while preserving hold marks", async () => {
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Solo blocker bot",
      blocked: true,
      blockedBy: ["alice"],
      hold: false,
    })
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-co",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Dual blocker bot",
      blocked: true,
      blockedBy: ["alice", "bob"],
      hold: false,
    })
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-ro",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Held until Monday",
      following: false,
      hold: true,
      holdBy: ["alice"],
    })

    h.resetCounters()
    analyticsPoints = []

    const res = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "My part is answered",
        replyToId: "msg-pub-root",
        nonce: "n_multi_bot",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(res.status).toBe(201)
    await h.flushWaitUntil()

    // bot-rw cleared to running
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: false,
      blockedBy: [],
      following: true,
      hold: false,
      note: "Solo blocker bot",
    })
    // bot-co keeps blocked: true with remaining blocker bob only
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-co", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["bob"],
      following: true,
      hold: false,
      note: "Dual blocker bot",
    })
    // bot-ro hold: true is strictly untouched
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-ro", "msg-pub-root")).toMatchObject({
      blocked: false,
      hold: true,
      holdBy: ["alice"],
      following: false,
      note: "Held until Monday",
    })

    const updates = extractBotTaskUpdates(h)
    expect(updates).toHaveLength(2)
    expect(updates.find((u) => u.event.botId === "bot-rw")?.event.state).toBe("running")
    expect(updates.find((u) => u.event.botId === "bot-co")?.event.state).toBe("blocked")

    const multiWakes = extractAgentWakes(h)
    expect(multiWakes.find((w) => w.command.agentId === "bot-rw")?.command.unreadNotice.taskAutoUnblocked).toEqual({
      taskSeq: 1,
      remainingBlocked: false,
    })
    expect(multiWakes.find((w) => w.command.agentId === "bot-co")?.command.unreadNotice.taskAutoUnblocked).toEqual({
      taskSeq: 1,
      remainingBlocked: true,
    })
    expect(extractAgentEvents(h)).toHaveLength(0)
    expect(
      multiWakes.find((w) => w.command.agentId === "bot-ro")?.command.unreadNotice.taskAutoUnblocked,
    ).toBeUndefined()

    const waePoint = analyticsPoints.find((p) => p.blobs.includes("task.reply_auto_unblock"))
    expect(waePoint?.blobs).toContain("partial")
    expect(waePoint?.doubles[1]).toBe(2)
  })

  it(
    "supports forum post and side-thread replies bound to parent task message, and visible-bot tasks",
    async () => {
    // 1. Forum post task (mark on msg-fpost-1 in ch-forum, reply in ch-forum-post)
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-forum",
      messageId: "msg-fpost-1",
      note: "Need forum decision",
      blocked: true,
      blockedBy: ["alice"],
    })
    h.resetCounters()
    const forumRes = await h.callApi("/api/community/channels/ch-forum-post/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Forum reply from task detail",
        nonce: "n_forum_unblock",
        unblockTaskMessageId: "msg-fpost-1",
      }),
    })
    expect(forumRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-fpost-1")).toMatchObject({
      blocked: false,
      blockedBy: [],
    })
    expect(extractAgentEvents(h)[0]?.command.prompt).toContain("/Kernel#0001/ideas#1")

    // 2. Side-thread reply (mark on msg-pub-root in ch-pub, reply in ch-side-thread)
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Need thread confirmation",
      blocked: true,
      blockedBy: ["alice"],
    })
    h.resetCounters()
    const threadRes = await h.callApi("/api/community/channels/ch-side-thread/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Side-thread reply",
        nonce: "n_side_thread_unblock",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(threadRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: false,
      blockedBy: [],
    })

    // 3. Visible-bot authored message: broadcasts state 'done' (matching properties.ts) + still delivers bot notice
    h.sqlite
      .prepare(
        "INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq) "
        + "VALUES (?, ?, ?, ?, 'default', ?, ?)",
      )
      .run("msg-bot-authored", "ch-pub", "bot-co", "Peer bot proposal", "2026-12-20T00:00:00.000Z", 99)
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-bot-authored",
      note: "Wait on owner",
      blocked: true,
      blockedBy: ["alice"],
    })
    h.resetCounters()
    const visBotRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Looks good",
        replyToId: "msg-bot-authored",
        nonce: "n_vis_bot_unblock",
        unblockTaskMessageId: "msg-bot-authored",
      }),
    })
    expect(visBotRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-bot-authored")).toMatchObject({
      blocked: false,
      blockedBy: [],
    })
    expect(extractBotTaskUpdates(h)[0]?.event.state).toBe("done")
    expect(
      extractAgentWakes(h).find((w) => w.command.agentId === "bot-rw")?.command.unreadNotice.taskAutoUnblocked,
    ).toEqual({ taskSeq: 99, remainingBlocked: false })
    expect(extractAgentEvents(h)).toHaveLength(0)
  })

  it(
    "enforces strict human Task Detail boundaries: bot/normal replies, IDOR, cross-owner & invalid inputs",
    async () => {
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Waiting on Alice and BotCo",
      blocked: true,
      blockedBy: ["alice", "bot-co"],
    })

    // 1. Negative: ordinary human reply in channel WITHOUT unblockTaskMessageId -> untouched, 0 notices
    h.resetCounters()
    const normalRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Normal channel chat reply",
        replyToId: "msg-pub-root",
        nonce: "n_normal_chat",
      }),
    })
    expect(normalRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["alice", "bot-co"],
    })
    expect(extractBotTaskUpdates(h)).toEqual([])
    expect(extractAgentEvents(h)).toEqual([])

    // 2. Negative: bot-to-bot reply (even with unblockTaskMessageId) -> untouched, 0 notices
    h.resetCounters()
    const botReplyRes = await h.callApi("/api/community/channels/ref/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botCoBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        content: { text: "Bot replying to blocked task" },
        replyToSeq: 1,
        skipAlignment: true,
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect([200, 201]).toContain(botReplyRes.status)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["alice", "bot-co"],
    })
    expect(extractBotTaskUpdates(h)).toEqual([])
    expect(extractAgentEvents(h)).toEqual([])

    // 3. Negative: cross-channel IDOR (Alice replies in ch-priv targeting msg-pub-root in ch-pub) -> no-op
    h.resetCounters()
    const idorRes = await h.callApi("/api/community/channels/ch-priv/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Unrelated channel reply",
        nonce: "n_cross_ch_idor",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(idorRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["alice", "bot-co"],
    })
    expect(extractBotTaskUpdates(h)).toEqual([])
    expect(extractAgentEvents(h)).toEqual([])

    // 4. Negative: non-blocker / cross-owner user (Bob replies in ch-pub targeting Alice's bot mark) -> no-op
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      blocked: true,
      blockedBy: ["bob"],
    })
    h.resetCounters()
    const crossOwnerRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({
        content: "Bob trying to mutate Alice bot mark",
        nonce: "n_cross_owner",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(crossOwnerRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["bob"],
    })
    expect(extractBotTaskUpdates(h)).toEqual([])
    expect(extractAgentEvents(h)).toEqual([])

    // 5. Negative: non-blocker owner (Alice replies when bot-rw is blocked only by Bob) -> no-op
    h.resetCounters()
    const nonBlockerRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Alice is not a blocker here",
        nonce: "n_non_blocker",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(nonBlockerRes.status).toBe(201)
    await h.flushWaitUntil()
    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-pub-root")).toMatchObject({
      blocked: true,
      blockedBy: ["bob"],
    })
    expect(extractBotTaskUpdates(h)).toEqual([])
    expect(extractAgentEvents(h)).toEqual([])

    // 6. Negative: Hide-My-Bots boundary (Bob's hidden bot unblock never broadcasts to Alice)
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-hidden",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      blocked: true,
      blockedBy: ["bob"],
    })
    h.resetCounters()
    const bobHiddenRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({
        content: "Bob unblocks own hidden bot",
        nonce: "n_bob_hidden",
        unblockTaskMessageId: "msg-pub-root",
      }),
    })
    expect(bobHiddenRes.status).toBe(201)
    await h.flushWaitUntil()
    const hiddenUpdates = extractBotTaskUpdates(h)
    expect(hiddenUpdates).toHaveLength(1)
    expect(hiddenUpdates[0]?.userId).toBe("bob")
    expect(hiddenUpdates.some((u) => u.userId === "alice")).toBe(false)

    // 7. Negative: invalid unblockTaskMessageId returns 400
    const badEmptyRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Bad empty id",
        nonce: "n_bad_empty",
        unblockTaskMessageId: "   ",
      }),
    })
    expect(badEmptyRes.status).toBe(400)
    const badTypeRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Bad type id",
        nonce: "n_bad_type",
        unblockTaskMessageId: 123,
      }),
    })
    expect(badTypeRes.status).toBe(400)
  })

  it("is fail-open on unexpected D1 errors and records WAE error telemetry without breaking sends", async () => {
    const spy = vi
      .spyOn(queries.communityBotTask, "getTaskAutoUnblockContext")
      .mockRejectedValueOnce(new Error("simulated D1 outage"))
    try {
      analyticsPoints = []
      const res = await autoUnblockTaskMarksOnHumanReply(
        { db: h.db, env: h.env, executionCtx: h.execCtx },
        { userId: "alice", replyChannelId: "ch-pub", taskMessageId: "msg-pub-root" },
      )
      expect(res).toBeUndefined()
      const errPoint = analyticsPoints.find((p) => p.blobs.includes("task.reply_auto_unblock"))
      expect(errPoint).toBeDefined()
      expect(errPoint!.blobs).toContain("operation")
      expect(errPoint!.blobs).toContain("error")
      expect(errPoint!.blobs).toContain("auto_unblock_failed")
    } finally {
      spy.mockRestore()
    }
  })

  it("handles CAS conflict no-op cleanly without emitting broadcasts or notices", async () => {
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: "msg-pub-root",
      note: "Race check",
      blocked: true,
      blockedBy: ["alice"],
    })
    const casSpy = vi
      .spyOn(queries.communityBotTask, "batchUpdateBotMarksBlockedByCas")
      .mockResolvedValueOnce([null])
    try {
      const noOp = await autoUnblockTaskMarksOnHumanReply(
        { db: h.db, env: h.env, executionCtx: h.execCtx },
        { userId: "alice", replyChannelId: "ch-pub", taskMessageId: "msg-pub-root" },
      )
      expect(noOp).toBeUndefined()
    } finally {
      casSpy.mockRestore()
    }
  })

  it("P0-1: ignores orphan blocked mark for an active owned bot that cannot read the channel (0 mutation/WS/wake)", async () => {
    // bot-co is an active owned bot of alice, NOT a member of ch-priv (only alice, bob, bot-rw have access).
    // Seed an orphan blocked mark directly to simulate channel revocation / historical orphan mark.
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-co",
      channelId: "ch-priv",
      messageId: "msg-priv-1",
      note: "Orphan mark from revoked private channel",
      following: true,
      blocked: true,
      blockedBy: ["alice"],
      hold: false,
    })

    h.resetCounters()
    const res = await h.callApi("/api/community/channels/ch-priv/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Private reply",
        replyToId: "msg-priv-1",
        nonce: "n_p0_orphan_priv",
        unblockTaskMessageId: "msg-priv-1",
      }),
    })
    expect(res.status).toBe(201)
    await h.flushWaitUntil()

    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-co", "msg-priv-1")).toMatchObject({
      blocked: true,
      blockedBy: ["alice"],
    })
    expect(extractBotTaskUpdates(h)).toHaveLength(0)
    expect(extractAgentEvents(h)).toHaveLength(0)
    expect(extractAgentWakes(h).filter((w) => w.command.agentId === "bot-co")).toHaveLength(0)
  })

  it("P1-3: attaches taskAutoUnblocked onto single agent:wake for DM/--ask woken bots and uses next_turn agent:event only for non-woken bots", async () => {
    // 1. DM Task Detail reply to bot-rw -> single agent:wake carrying taskAutoUnblocked, 0 duplicate agent:event!
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-dm-abot",
      messageId: "msg-dm-abot-1",
      note: "Waiting for DM answer",
      blocked: true,
      blockedBy: ["alice"],
      hold: false,
    })

    h.resetCounters()
    const dmRes = await h.callApi("/api/community/channels/ch-dm-abot/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Yes, proceed in DM",
        replyToId: "msg-dm-abot-1",
        nonce: "n_p1_dm_unified",
        unblockTaskMessageId: "msg-dm-abot-1",
      }),
    })
    expect(dmRes.status).toBe(201)
    await h.flushWaitUntil()

    expect(await queries.communityMessageMark.getMessageMark(h.db, "bot-rw", "msg-dm-abot-1")).toMatchObject({
      blocked: false,
      blockedBy: [],
    })
    const dmWakes = extractAgentWakes(h).filter((w) => w.command.agentId === "bot-rw")
    expect(dmWakes).toHaveLength(1)
    expect(dmWakes[0]!.command.unreadNotice.taskAutoUnblocked).toEqual({
      taskSeq: 1,
      remainingBlocked: false,
    })
    expect(extractAgentEvents(h).filter((e) => e.command.agentId === "bot-rw")).toHaveLength(0)

    // 2. Channel --ask / direct-reply to bot-rw's message while bot-co (mentions-only, not woken) also marked it:
    //    bot-rw gets 1 agent:wake with taskAutoUnblocked + 0 agent:event;
    //    bot-co gets 1 non-preemptive agent:event (delivery: "next_turn") accepted by DaemonGateway in pinned mode.
    await queries.communityNotificationSetting.setChannelLevel(h.db, {
      userId: "bot-co",
      channelId: "ch-pub",
      level: "mentions",
      actorKind: "bot",
    })
    const askRes = await h.callApi("/api/community/channels/ref/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        content: { text: "Ready to deploy?" },
        skipAlignment: true,
      }),
    })
    expect(askRes.status).toBe(200)
    const askMsg = h.sqlite
      .prepare("SELECT id, seq FROM community_message WHERE channel_id = 'ch-pub' AND author_id = 'bot-rw' ORDER BY seq DESC LIMIT 1")
      .get() as { id: string; seq: number }

    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-rw",
      channelId: "ch-pub",
      messageId: askMsg.id,
      note: "Awaiting decision",
      blocked: true,
      blockedBy: ["alice"],
    })
    await queries.communityMessageMark.markMessage(h.db, {
      userId: "bot-co",
      channelId: "ch-pub",
      messageId: askMsg.id,
      note: "Co-observer waiting on alice & bob",
      blocked: true,
      blockedBy: ["alice", "bob"],
    })

    h.resetCounters()
    const replyAskRes = await h.callApi("/api/community/channels/ch-pub/messages", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        content: "Ship it now",
        replyToId: askMsg.id,
        nonce: "n_p1_ask_reply",
        unblockTaskMessageId: askMsg.id,
      }),
    })
    expect(replyAskRes.status).toBe(201)
    await h.flushWaitUntil()

    const rwAskWakes = extractAgentWakes(h).filter((w) => w.command.agentId === "bot-rw")
    expect(rwAskWakes).toHaveLength(1)
    expect(rwAskWakes[0]!.command.unreadNotice.taskAutoUnblocked).toEqual({
      taskSeq: askMsg.seq,
      remainingBlocked: false,
    })
    expect(extractAgentEvents(h).filter((e) => e.command.agentId === "bot-rw")).toHaveLength(0)

    const coAskEvents = extractAgentEvents(h).filter((e) => e.command.agentId === "bot-co")
    expect(coAskEvents).toHaveLength(1)
    expect(coAskEvents[0]!.command.delivery).toBe("next_turn")
    expect(coAskEvents[0]!.command.prompt).toContain("[System notice]")
    expect(coAskEvents[0]!.command.prompt).toContain(`/Kernel#0001/general#${askMsg.seq}`)
    expect(coAskEvents[0]!.command.prompt).toContain("still waiting on @Bob#0002 (blocked: true)")

    // Verify DaemonGateway accepts the non-preemptive agent:event under pinned Owner-Auth mode
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-unblock-gw-"))
    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
      const spki = publicKey.export({ format: "der", type: "spki" })
      const rawPub = spki.subarray(spki.length - 32)
      const pubKey = rawPub.toString("base64url")
      const keyId = computeOwnerKeyIdSync(rawPub)
      const nowMs = Date.now()
      const revUnsigned = {
        v: 1 as const,
        ownerUserId: "alice",
        rev: 0,
        revokedKeyIds: [] as string[],
        issuedAt: nowMs - 1_000,
        expiresAt: nowMs + OWNER_REVOCATION_MAX_TTL_MS - 1_000,
        issuerKeyId: keyId,
      }
      const revList = {
        ...revUnsigned,
        issuerSig: crypto
          .sign(null, Buffer.from(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, revUnsigned), "utf8"), privateKey)
          .toString("base64url"),
      }
      const store = new OwnerTrustStore({ daemonDir: tmpDir, machineId: "mach-alice", now: () => nowMs })
      store.bootstrap({
        ownerUserId: "alice",
        ownerHandle: "Alice#0001",
        ownerRootPubKey: pubKey,
        revocationList: revList,
      })
      const gw = new DaemonGateway(store)
      const gated = gw.gateWsCommand(coAskEvents[0]!.command)
      expect(gated.ok).toBe(true)
      if (gated.ok) {
        expect(gated.command.prompt).toContain("[SERVER]")
        expect(gated.command.prompt).toContain(`/Kernel#0001/general#${askMsg.seq}`)
        expect(gated.command.delivery).toBe("next_turn")
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
