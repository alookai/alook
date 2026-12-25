import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { communityAttachment, communityChannel, communityMention, communityServer, communityServerMember } from "../../../shared/src/db/community-schema"
import { communityBotBinding, communityMachine } from "../../../shared/src/db/community-machine-schema"
import { user } from "../../../shared/src/db/schema"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import { createCommunityMessage, postChannelSystemMessage } from "./message-create"
import { postGroupDmSystemMessage } from "./group-dm"
import { buildLocalMachineWakeCommands, type ApiDispatchDeps } from "./message-dispatcher"

describe("bot third-party DM owner system events", () => {
  let database: ReturnType<typeof createMigratedDb>
  let pendingWork: Promise<unknown>[]
  let wsPosts: Array<{ url: string; body: unknown }>
  let queueTasks: unknown[]

  function makeDeps(): ApiDispatchDeps {
    return {
      db: database.db,
      env: {
        WS_DO_WORKER: {
          fetch: async (input: string, init?: RequestInit) => {
            const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
            wsPosts.push({ url: input, body: parsed })
            if (input.includes("deliver-message-batch")) {
              return Response.json({ ok: true, results: [] })
            }
            return Response.json({ attempted: 1 })
          },
        },
        ALOOK_QUEUE: {
          sendBatch: async (batch: Iterable<{ body: unknown }>) => {
            for (const entry of batch) queueTasks.push(entry.body)
          },
        },
      } as unknown as ApiDispatchDeps["env"],
      executionCtx: {
        waitUntil: (promise: Promise<unknown>) => {
          pendingWork.push(promise)
        },
      },
    }
  }

  function listMessages(channelId: string) {
    return database.sqlite
      .prepare(
        "SELECT id, seq, type, author_id AS authorId, content FROM community_message WHERE channel_id = ? ORDER BY seq ASC",
      )
      .all(channelId) as Array<{
      id: string
      seq: number
      type: string
      authorId: string
      content: string
    }>
  }

  function listReadStates(userId: string) {
    return database.sqlite
      .prepare(
        "SELECT channel_id AS channelId, read_seq AS lastReadSeq FROM account_channel_cursor WHERE account_id = ? AND read_message_id IS NOT NULL",
      )
      .all(userId) as Array<{ channelId: string; lastReadSeq: number }>
  }

  async function flushWaitUntil(): Promise<void> {
    while (pendingWork.length > 0) {
      const batch = pendingWork.splice(0, pendingWork.length)
      await Promise.all(batch)
    }
  }

  beforeEach(async () => {
    database = createMigratedDb()
    pendingWork = []
    wsPosts = []
    queueTasks = []

    await database.db
      .insert(user)
      .values([
        {
          id: "u_owner",
          name: "Gus",
          discriminator: "1813",
          email: "gus@example.test",
          isBot: false,
        },
        {
          id: "u_alice",
          name: "Alice",
          discriminator: "1234",
          email: "alice@example.test",
          isBot: false,
        },
        {
          id: "u_bot_a",
          name: "Alli",
          discriminator: "6011",
          email: "alli@bot.test",
          isBot: true,
          ownerUserId: "u_owner",
        },
        {
          id: "u_bot_b",
          name: "Evan You",
          discriminator: "6524",
          email: "evan@bot.test",
          isBot: true,
          ownerUserId: "u_owner",
        },
      ])
      .run()

    await database.db
      .insert(communityMachine)
      .values({
        id: "mach_1",
        userId: "u_owner",
        status: "online",
      })
      .run()

    await database.db
      .insert(communityBotBinding)
      .values([
        {
          userId: "u_bot_a",
          machineId: "mach_1",
          runtime: "claude",
          isActive: true,
        },
        {
          userId: "u_bot_b",
          machineId: "mach_1",
          runtime: "claude",
          isActive: true,
        },
      ])
      .run()
  })

  afterEach(() => {
    database.sqlite.close()
    vi.restoreAllMocks()
  })

  it("mirrors received and sent third-party 1:1 DMs into owner↔bot DM (creating owner DM if absent) and handles attachments", async () => {
    const deps = makeDeps()
    const aliceBotDm = await queries.communityDm.createOrGetDM(database.db, {
      userId1: "u_alice",
      userId2: "u_bot_a",
    })

    // Ensure Owner <-> Bot A DM does not exist beforehand.
    expect(await queries.communityDm.getDMBetween(database.db, "u_owner", "u_bot_a")).toBeNull()

    // 1. Human Alice -> Owner's Bot A
    const recvRes = await createCommunityMessage(deps, {
      authorId: "u_alice",
      authorKind: "human",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_bot_a" },
      body: { content: "Hey, is v0.1.101 ready today?" },
      source: "web",
      clientNonce: "nonce-recv-1",
    })
    expect(recvRes.ok).toBe(true)
    await flushWaitUntil()

    const ownerDm = await queries.communityDm.getDMBetween(database.db, "u_owner", "u_bot_a")
    expect(ownerDm).not.toBeNull()

    // 2. Deduped replay with same nonce must NOT emit a duplicate mirror event.
    const replayRes = await createCommunityMessage(deps, {
      authorId: "u_alice",
      authorKind: "human",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_bot_a" },
      body: { content: "Hey, is v0.1.101 ready today?" },
      source: "web",
      clientNonce: "nonce-recv-1",
    })
    expect(replayRes.ok).toBe(true)
    if (replayRes.ok) expect(replayRes.deduped).toBe(true)
    await flushWaitUntil()

    // 3. Owner's Bot A -> Human Alice (explicit resolvedDmPeerIsBot: false MUST still mirror to owner↔bot DM!)
    const sendRes = await createCommunityMessage(deps, {
      authorId: "u_bot_a",
      authorKind: "bot",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_alice" },
      resolvedDmPeerIsBot: false,
      body: { content: "Almost ready, ETA 30 mins." },
      source: "cli",
    })
    expect(sendRes.ok).toBe(true)
    await flushWaitUntil()

    // 4. Attachment-only third-party DM
    await database.db
      .insert(communityAttachment)
      .values({
        id: "att_1",
        uploaderId: "u_alice",
        filename: "release-checklist.png",
        r2Key: "uploads/release-checklist.png",
        contentType: "image/png",
        size: 1234,
      })
      .run()
    const attRes = await createCommunityMessage(deps, {
      authorId: "u_alice",
      authorKind: "human",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_bot_a" },
      body: { content: "" },
      attachmentIds: ["att_1"],
      source: "web",
    })
    expect(attRes.ok).toBe(true)
    await flushWaitUntil()

    const ownerDmRows = listMessages(ownerDm!.id)
    expect(ownerDmRows.map((r) => ({ type: r.type, authorId: r.authorId, content: r.content }))).toEqual([
      {
        type: "system",
        authorId: "u_bot_a",
        content: "Received DM from @Alice#1234: Hey, is v0.1.101 ready today?",
      },
      {
        type: "system",
        authorId: "u_bot_a",
        content: "Sent DM to @Alice#1234: Almost ready, ETA 30 mins.",
      },
      {
        type: "system",
        authorId: "u_bot_a",
        content: "Received DM from @Alice#1234: Photo: release-checklist.png",
      },
    ])
  })

  it("mirrors same-owner bot-to-bot DM to BOTH owner↔bot DMs and never mirrors owner↔bot or type=system messages", async () => {
    const deps = makeDeps()
    const botToBotDm = await queries.communityDm.createOrGetDM(database.db, {
      userId1: "u_bot_a",
      userId2: "u_bot_b",
    })

    const res = await createCommunityMessage(deps, {
      authorId: "u_bot_a",
      authorKind: "bot",
      target: { kind: "dm", channelId: botToBotDm.id, otherUserId: "u_bot_b" },
      body: { content: "Need a quick UI check on the DM log row." },
      source: "cli",
    })
    expect(res.ok).toBe(true)
    await flushWaitUntil()

    const ownerDmA = await queries.communityDm.getDMBetween(database.db, "u_owner", "u_bot_a")
    const ownerDmB = await queries.communityDm.getDMBetween(database.db, "u_owner", "u_bot_b")
    expect(ownerDmA).not.toBeNull()
    expect(ownerDmB).not.toBeNull()

    const rowsA = listMessages(ownerDmA!.id)
    const rowsB = listMessages(ownerDmB!.id)

    expect(rowsA.map((r) => r.content)).toEqual([
      "Sent DM to @Evan You#6524: Need a quick UI check on the DM log row.",
    ])
    expect(rowsB.map((r) => r.content)).toEqual([
      "Received DM from @Alli#6011: Need a quick UI check on the DM log row.",
    ])

    // Owner <-> Bot A in both directions must NOT emit system events.
    await createCommunityMessage(deps, {
      authorId: "u_owner",
      authorKind: "human",
      target: { kind: "dm", channelId: ownerDmA!.id, otherUserId: "u_bot_a" },
      body: { content: "Thanks Alli!" },
      source: "web",
    })
    await createCommunityMessage(deps, {
      authorId: "u_bot_a",
      authorKind: "bot",
      target: { kind: "dm", channelId: ownerDmA!.id, otherUserId: "u_owner" },
      body: { content: "You got it!" },
      source: "cli",
    })
    // Direct type="system" message in third-party DM must NOT recurse or mirror.
    await createCommunityMessage(deps, {
      authorId: "u_bot_a",
      authorKind: "bot",
      target: { kind: "dm", channelId: botToBotDm.id, otherUserId: "u_bot_b" },
      type: "system",
      body: { content: "Internal system note" },
      source: "web",
      skipAuthorWatermark: true,
    })
    await flushWaitUntil()

    const rowsAAfter = listMessages(ownerDmA!.id)
    expect(rowsAAfter.filter((r) => r.type === "system")).toHaveLength(1)
  })

  it("enforces zero bot wake, zero bot inbox/history visibility, zero owner unread bump, and preserves bot read watermark", async () => {
    const deps = makeDeps()
    const ownerDm = await queries.communityDm.createOrGetDM(database.db, {
      userId1: "u_owner",
      userId2: "u_bot_a",
    })
    const aliceBotDm = await queries.communityDm.createOrGetDM(database.db, {
      userId1: "u_alice",
      userId2: "u_bot_a",
    })

    // Seed an existing unread owner message at seq 1 in Owner <-> Bot A DM and mark owner read through seq 1.
    const ownerMsg = await createCommunityMessage(deps, {
      authorId: "u_owner",
      authorKind: "human",
      target: { kind: "dm", channelId: ownerDm.id, otherUserId: "u_bot_a" },
      body: { content: "Real message from owner" },
      source: "web",
    })
    expect(ownerMsg.ok).toBe(true)
    await flushWaitUntil()

    // Reset tracking spies after setup.
    wsPosts = []
    queueTasks = []

    // Third-party DM from Alice to Bot A triggers mirrored system event at seq 2 in ownerDm.
    const thirdPartyRes = await createCommunityMessage(deps, {
      authorId: "u_alice",
      authorKind: "human",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_bot_a" },
      body: { content: "Ping from Alice" },
      source: "web",
    })
    expect(thirdPartyRes.ok).toBe(true)
    await flushWaitUntil()

    const ownerDmRows = listMessages(ownerDm.id)
    const sysRow = ownerDmRows.find((r) => r.type === "system")
    expect(sysRow).toBeDefined()
    expect(sysRow!.seq).toBe(2)

    // 1. WS batch for the mirrored system event delivers MESSAGE_CREATE ONLY to owner, with 0 unread/mention fanout and 0 bot wake.
    const sysBrowserBatch = wsPosts.find(
      (post) =>
        typeof post.body === "object"
        && post.body !== null
        && (post.body as { messageId?: string }).messageId === sysRow!.id,
    )
    expect(sysBrowserBatch).toBeDefined()
    const batchBody = sysBrowserBatch!.body as {
      contentUserIds: string[]
      unreadPlainUserIds: string[]
      unreadMentionUserIds: string[]
      mentionUserIds: string[]
      messageEvent: { type: string; message: { type: string } }
    }
    expect(batchBody.messageEvent.type).toBe(WS_EVENTS.MESSAGE_CREATE)
    expect(batchBody.messageEvent.message.type).toBe("system")
    expect(batchBody.contentUserIds).toEqual(["u_owner"])
    expect(batchBody.unreadPlainUserIds).toEqual([])
    expect(batchBody.unreadMentionUserIds).toEqual([])
    expect(batchBody.mentionUserIds).toEqual([])

    const sysWakes = wsPosts.filter(
      (post) =>
        post.url.includes("forward-agent-wake")
        && JSON.stringify(post.body).includes(ownerDm.id),
    )
    expect(sysWakes).toEqual([])
    expect(queueTasks).toEqual([])

    // 2. Cold fallback & localContext buildLocalMachineWakeCommands skip system/thread_created while waking real chat.
    const localWakes = await buildLocalMachineWakeCommands(database.db, sysRow!.id, "mach_1")
    expect(localWakes).toEqual([])
    const sysDbRow = await queries.communityMessage.getMessage(database.db, sysRow!.id)
    const ownerDmRow = await queries.communityChannel.getChannel(database.db, ownerDm.id)
    for (const nonChatType of ["system", "thread_created"] as const) {
      const prefetchedWakes = await buildLocalMachineWakeCommands(database.db, sysRow!.id, "mach_1", {
        candidateBotIds: ["u_bot_a"],
        message: { ...sysDbRow!, type: nonChatType },
        channel: ownerDmRow!,
        attentionIds: [],
        dmOtherUserId: "u_bot_a",
      })
      expect(prefetchedWakes).toEqual([])
    }
    const threadCreatedRes = await createCommunityMessage(deps, {
      authorId: "u_owner",
      authorKind: "human",
      target: { kind: "dm", channelId: ownerDm.id, otherUserId: "u_bot_a" },
      type: "thread_created",
      body: { content: "Started a new chat" },
      source: "web",
      skipAuthorWatermark: true,
    })
    expect(threadCreatedRes.ok).toBe(true)
    await flushWaitUntil()
    expect(
      await buildLocalMachineWakeCommands(
        database.db,
        threadCreatedRes.ok ? threadCreatedRes.row.id : "",
        "mach_1",
      ),
    ).toEqual([])
    const realColdWakes = await buildLocalMachineWakeCommands(
      database.db,
      ownerMsg.ok ? ownerMsg.row.id : "",
      "mach_1",
    )
    expect(realColdWakes.length).toBeGreaterThanOrEqual(1)

    // 3. Bot inbox pull & deliverable unread check skip type="system" (only seq 1 owner chat is visible).
    const botUnread = await queries.communityAgentInbox.listUnreadMessagesForAgent(
      database.db,
      "u_bot_a",
      { max: 50 },
    )
    const ownerDmUnread = botUnread.filter((m) => m.channelId === ownerDm.id)
    expect(ownerDmUnread.map((m) => m.seq)).toEqual([1])

    expect(
      await queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
        database.db,
        "u_bot_a",
        ownerDm.id,
        1,
      ),
    ).toBe(false)

    // 4. Bot channel history (listMessagesBySeq) excludes type="system" rows completely.
    const botHistory = await queries.communityAgentInbox.listMessagesBySeq(
      database.db,
      { channelId: ownerDm.id },
      { limit: 50 },
    )
    expect(botHistory.items.map((m) => m.seq)).toEqual([1])

    // 5. Bot read watermark was NOT advanced past seq 1 by the bot-authored system event.
    const botReadState = listReadStates("u_bot_a")
    expect(botReadState.find((r) => r.channelId === ownerDm.id)).toBeUndefined()

    // 6. Owner unread DMs are NOT triggered by the mirrored type="system" event.
    const ownerUnreadDms = await queries.communityInbox.listEligibleUnreadDms(
      database.db,
      "u_owner",
      { includePassive: true },
    )
    expect(ownerUnreadDms.some((row) => row.channelId === ownerDm.id)).toBe(false)
  })

  it("keeps bot DM system events out of owner and third-party Inbox attention projections, eligibility, and mentions while preserving real DMs and @mentions", async () => {
    const deps = makeDeps()
    const aliceBotDm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_alice", userId2: "u_bot_a" })

    await createCommunityMessage(deps, {
      authorId: "u_alice", authorKind: "human", source: "web",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_bot_a" },
      body: { content: "Hi Alli, quick question for @Gus#1813" },
    })
    await createCommunityMessage(deps, {
      authorId: "u_bot_a", authorKind: "bot", source: "cli",
      target: { kind: "dm", channelId: aliceBotDm.id, otherUserId: "u_alice" },
      body: { content: "Replying to Alice directly" },
    })
    await flushWaitUntil()

    const ownerDm = (await queries.communityDm.getDMBetween(database.db, "u_owner", "u_bot_a"))!
    const sysRows = listMessages(ownerDm.id).filter((r) => r.type === "system")
    expect(sysRows).toHaveLength(2)

    const ownerOnlySys = await queries.communityAttention.getAccountAttentionProjection(database.db, "u_owner")
    expect(ownerOnlySys.scopes).toEqual([])
    expect(ownerOnlySys.items).toEqual([])
    expect(ownerOnlySys.included.dms).toEqual([])

    const aliceProjection = await queries.communityAttention.getAccountAttentionProjection(database.db, "u_alice")
    expect(aliceProjection.scopes.map((s) => s.channelId)).toEqual([aliceBotDm.id])
    expect(aliceProjection.scopes[0]?.unreadCount).toBe(1)

    const sysEligibility = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      database.db, ["u_owner"], sysRows[0]!.id,
    )
    expect(sysEligibility.get("u_owner")?.isUnread).toBe(false)

    const realDm = await createCommunityMessage(deps, {
      authorId: "u_bot_a", authorKind: "bot", source: "cli",
      target: { kind: "dm", channelId: ownerDm.id, otherUserId: "u_owner" },
      body: { content: "Hey Gus, real status update" },
    })
    expect(realDm.ok).toBe(true)
    await flushWaitUntil()

    const ownerWithReal = await queries.communityAttention.getAccountAttentionProjection(database.db, "u_owner")
    expect(ownerWithReal.scopes).toHaveLength(1)
    expect(ownerWithReal.scopes[0]).toMatchObject({
      channelId: ownerDm.id, ordinaryUnread: true, unreadCount: 1,
      lastUnreadSeq: realDm.ok ? realDm.row.seq : -1,
    })

    await database.db.insert(communityServer).values({ id: "srv_1", name: "Home", discriminator: "0001", ownerId: "u_owner" }).run()
    await database.db.insert(communityServerMember).values([
      { id: "sm_owner", serverId: "srv_1", userId: "u_owner", role: "owner", joinedAt: "2020-01-01T00:00:00.000Z" },
      { id: "sm_alice", serverId: "srv_1", userId: "u_alice", role: "member", joinedAt: "2020-01-01T00:00:00.000Z" },
    ]).run()
    await database.db.insert(communityChannel).values({ id: "ch_general", serverId: "srv_1", name: "general", type: "text" }).run()

    await postChannelSystemMessage(deps, {
      channelId: "ch_general", serverId: "srv_1", authorId: "u_alice",
      content: "Received DM from @Gus#1813",
    })
    const chSysRow = listMessages("ch_general").find((r) => r.type === "system")!
    expect(await queries.communityMention.listMessageAttentionTargets(database.db, chSysRow.id)).toEqual([])

    await database.db.insert(communityMention).values({
      id: "hist_sys_mention", messageId: chSysRow.id, channelId: "ch_general",
      messageSeq: chSysRow.seq, userId: "u_owner", kind: "mention", read: 0, createdAt: "2026-12-18T00:00:00.000Z",
    }).run()

    const realMentionRes = await createCommunityMessage(deps, {
      authorId: "u_alice", authorKind: "human", source: "web",
      target: { kind: "channel", channelId: "ch_general", serverId: "srv_1" },
      body: { content: "Real ping for @Gus#1813" },
    })
    expect(realMentionRes.ok).toBe(true)
    await flushWaitUntil()

    const ownerWithMentions = await queries.communityAttention.getAccountAttentionProjection(database.db, "u_owner")
    expect(ownerWithMentions.items.filter((i) => i.kind === "mention").map((i) => i.messageId)).toEqual([
      realMentionRes.ok ? realMentionRes.row.id : "",
    ])
    expect(ownerWithMentions.scopes.find((s) => s.channelId === "ch_general")?.attentionCount).toBe(1)
  })

  it("does not overwrite lastMessageAt or bump DM/group/channel ordering on bot DM, group, or channel system events", async () => {
    const deps = makeDeps()
    const t0 = "2026-01-01T00:00:00.000Z"
    const t1 = "2026-01-02T00:00:00.000Z"
    const t2 = "2026-01-03T00:00:00.000Z"

    const ownerBotADm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_owner", userId2: "u_bot_a" })
    const ownerBotBDm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_owner", userId2: "u_bot_b" })
    const ownerAliceDm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_owner", userId2: "u_alice" })
    database.sqlite.prepare("UPDATE community_channel SET last_message_at = ?, created_at = ?, message_count = 1 WHERE id = ?").run(t1, t0, ownerBotADm.id)
    database.sqlite.prepare("UPDATE community_channel SET last_message_at = NULL, created_at = ?, message_count = 0 WHERE id = ?").run(t0, ownerBotBDm.id)
    database.sqlite.prepare("UPDATE community_channel SET last_message_at = ?, created_at = ?, message_count = 1 WHERE id = ?").run(t2, t0, ownerAliceDm.id)

    const aliceBotADm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_alice", userId2: "u_bot_a" })
    const aliceBotBDm = await queries.communityDm.createOrGetDM(database.db, { userId1: "u_alice", userId2: "u_bot_b" })

    await createCommunityMessage(deps, {
      authorId: "u_alice", authorKind: "human", source: "web",
      target: { kind: "dm", channelId: aliceBotADm.id, otherUserId: "u_bot_a" },
      body: { content: "Hi Bot A" },
    })
    await createCommunityMessage(deps, {
      authorId: "u_alice", authorKind: "human", source: "web",
      target: { kind: "dm", channelId: aliceBotBDm.id, otherUserId: "u_bot_b" },
      body: { content: "Hi Bot B" },
    })
    await flushWaitUntil()

    const readChan = (id: string) =>
      database.sqlite.prepare("SELECT message_count AS messageCount, last_message_at AS lastMessageAt FROM community_channel WHERE id = ?").get(id) as {
        messageCount: number
        lastMessageAt: string | null
      }

    expect(readChan(ownerBotADm.id)).toEqual({ messageCount: 2, lastMessageAt: t1 })
    expect(readChan(ownerBotBDm.id)).toEqual({ messageCount: 1, lastMessageAt: null })
    expect((await queries.communityDm.listDMs(database.db, "u_owner")).map((d) => d.id)).toEqual([
      ownerAliceDm.id,
      ownerBotADm.id,
      ownerBotBDm.id,
    ])

    const groupDm = await queries.communityGroupDm.createGroupDM(database.db, {
      creatorId: "u_owner", memberIds: ["u_alice"], name: "Crew",
    })
    database.sqlite.prepare("UPDATE community_channel SET last_message_at = ?, created_at = ?, message_count = 1 WHERE id = ?").run(t1, t0, groupDm.id)
    await postGroupDmSystemMessage(deps, { channelId: groupDm.id, authorId: "u_owner", content: "Renamed the group" })
    expect(readChan(groupDm.id)).toEqual({ messageCount: 2, lastMessageAt: t1 })

    await database.db.insert(communityServer).values({ id: "srv_ord", name: "Order", discriminator: "0001", ownerId: "u_owner" }).run()
    await database.db.insert(communityServerMember).values([
      { id: "sm_o", serverId: "srv_ord", userId: "u_owner", role: "owner", joinedAt: t0 },
    ]).run()
    await database.db.insert(communityChannel).values({
      id: "ch_ord", serverId: "srv_ord", name: "general", type: "text", messageCount: 1, lastMessageAt: t1, createdAt: t0,
    }).run()
    await postChannelSystemMessage(deps, { channelId: "ch_ord", serverId: "srv_ord", authorId: "u_owner", content: "Pinned a message" })
    expect(readChan("ch_ord")).toEqual({ messageCount: 2, lastMessageAt: t1 })

    const realMsg = await createCommunityMessage(deps, {
      authorId: "u_bot_a", authorKind: "bot", source: "cli",
      target: { kind: "dm", channelId: ownerBotADm.id, otherUserId: "u_owner" },
      body: { content: "Direct status for owner" },
    })
    expect(realMsg.ok).toBe(true)
    await flushWaitUntil()
    expect(readChan(ownerBotADm.id)).toEqual({
      messageCount: 3,
      lastMessageAt: realMsg.ok ? realMsg.row.createdAt : "",
    })
    expect((await queries.communityDm.listDMs(database.db, "u_owner")).map((d) => d.id)).toEqual([
      ownerBotADm.id,
      ownerAliceDm.id,
      ownerBotBDm.id,
    ])
  })
})
