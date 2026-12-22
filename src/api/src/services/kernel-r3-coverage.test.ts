import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { queries } from "@alook/shared/db"
import { BUSINESS_SCHEMA_VERSION, WS_EVENTS } from "@alook/shared"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"
import {
  readArchivedForumPost,
  resolveMessageTarget,
  resolveTargetForMember,
} from "./resolve-ref"
import { dispatchCommittedMessage } from "./message-dispatcher"
import { buildBrowserBatch } from "./message-dispatcher-core"
import { createCommunityMessage } from "./message-create"

describe("Messaging Kernel R3 targeted service coverage (resolve-ref, message-dispatcher, message-create)", () => {
  let h: KernelHarness

  beforeAll(async () => {
    h = await createKernelHarness()
  })

  beforeEach(async () => {
    await h.flushWaitUntil()
    h.resetCounters()
    vi.restoreAllMocks()
  })

  afterAll(async () => {
    await h.close()
  })

  it("covers resolve-ref parse errors, DM create/guard, thread create, archived forum post, and DM communicate guard", async () => {
    // parseAndValidateChannelRef error branches
    expect(await resolveTargetForMember(h.db, "alice", "not-a-valid-ref")).toMatchObject({ error: 400 })
    expect(await resolveTargetForMember(h.db, "alice", "/Kernel#0001/general#1")).toMatchObject({ error: 400 })
    expect(await resolveTargetForMember(h.db, "alice", "/.dm/Bob#0002/#1")).toMatchObject({ error: 404 })
    expect(await resolveTargetForMember(h.db, "alice", "/.work/wt-1/#1")).toMatchObject({ error: 404 })
    expect(await resolveTargetForMember(h.db, "alice", "/.group/bad")).toMatchObject({ error: 400 })

    // resolveTargetForMember DM branches: invalid handle, missing user, existing DM, createDmIfMissing=false/true
    expect(await resolveTargetForMember(h.db, "alice", "/.dm/no-tag")).toMatchObject({ error: 400 })
    expect(await resolveTargetForMember(h.db, "alice", "/.dm/Nobody#9999")).toMatchObject({ error: 404 })

    const existingDm = await resolveTargetForMember(h.db, "alice", "/.dm/Bob#0002")
    expect(existingDm).toMatchObject({ kind: "dm", channelId: h.ids.dmAbId, otherUserId: "bob" })

    // Missing DM with Carol (non-friend initially)
    expect(await resolveTargetForMember(h.db, "alice", "/.dm/Carol#0003", { createDmIfMissing: false })).toMatchObject({
      error: 404,
      message: "dm not found",
    })
    expect(
      await resolveTargetForMember(h.db, "alice", "/.dm/Carol#0003", { createDmIfMissing: true, callerKind: "human" }),
    ).toMatchObject({ error: 403 })

    // Resolve missing group / work refs
    expect(await resolveTargetForMember(h.db, "alice", "/.group/abcd1234")).toMatchObject({
      error: 404,
      message: "group not found",
    })
    expect(await resolveTargetForMember(h.db, "alice", "/.work/nonexistent-wt")).toMatchObject({
      error: 404,
      message: "work thread not found",
    })

    // resolveMessageTarget invalid ref & createDmIfMissing guard failure
    expect(await resolveMessageTarget(h.db, "alice", { ref: "bad-ref" }, "human", "read")).toMatchObject({
      ok: false,
      status: 400,
    })
    expect(
      await resolveMessageTarget(
        h.db,
        "alice",
        { ref: "/.dm/Carol#0003", createDmIfMissing: true },
        "human",
        "communicate",
      ),
    ).toMatchObject({ ok: false, status: 403 })

    // Make Alice & Carol friends, then create DM via resolveMessageTarget(createDmIfMissing: true)
    h.sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
         VALUES ('fr-alice-carol', 'alice', 'carol', 'accepted', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run()
    const createdDmTarget = await resolveMessageTarget(
      h.db,
      "alice",
      { ref: "/.dm/Carol#0003", createDmIfMissing: true },
      "human",
      "communicate",
    )
    expect(createdDmTarget.ok).toBe(true)
    if (createdDmTarget.ok) {
      expect(createdDmTarget.value.isDm).toBe(true)
      expect(createdDmTarget.value.canonicalRef).toBe("/.dm/Carol#0003")
    }

    // Revoke friendship -> DM intent: "communicate" rejects with 403
    h.sqlite.prepare("DELETE FROM community_friendship WHERE id = 'fr-alice-carol'").run()
    const nonFriendComm = await resolveMessageTarget(
      h.db,
      "alice",
      { ref: "/.dm/Carol#0003" },
      "human",
      "communicate",
    )
    expect(nonFriendComm).toMatchObject({ ok: false, status: 403, error: "must be friends to send messages" })

    // resolveTargetForMember & resolveMessageTarget createThreadIfMissing success + error propagation
    const msgRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Root for lazy thread" }),
    })
    expect(msgRes.status).toBe(201)
    const msgBody = (await msgRes.json()) as { message: { seq: number } }
    const fanoutDeps = { db: h.db, env: h.env }
    const createdThread = await resolveMessageTarget(
      h.db,
      "alice",
      { ref: `/Kernel#0001/general/#${msgBody.message.seq}`, createThreadIfMissing: true, fanoutDeps },
      "human",
      "communicate",
    )
    expect(createdThread.ok).toBe(true)

    // Read-only bot cannot auto-create a thread on read-only announcements channel -> propagates 403 error
    const botRoCreateThread = await resolveTargetForMember(
      h.db,
      "bot-ro",
      "/Kernel#0001/announcements/#1",
      { createThreadIfMissing: true, fanoutDeps },
    )
    expect(botRoCreateThread).toMatchObject({ error: 403 })

    // readArchivedForumPost returns undefined when post is not archived
    const forumPostRes = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Active forum post", title: "Active Post" }),
    })
    expect(forumPostRes.status).toBe(201)
    const forumPost = (await forumPostRes.json()) as {
      message: { id: string }
      thread?: { id: string }
    }
    const nonArchived = await readArchivedForumPost(h.db, "alice", {
      type: "thread",
      serverId: h.ids.serverId,
      parentChannelId: h.ids.forumChannelId,
      parentMessageId: forumPost.message.id,
    })
    expect(nonArchived).toBeUndefined()
  })

  it("covers message-dispatcher DM wake channel-ref fallback (success + catch) and buildBrowserBatch large-channel mention", async () => {
    // Seed a DM between alice and bot-rw (owned by alice) so bot-rw is a wake candidate
    const dmId = "dm-alice-bot-rw-cov"
    h.sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel (id, server_id, name, type, last_seq, last_visible_seq, created_at)
         VALUES (?, NULL, NULL, 'dm', 1, 1, '2026-01-01T00:00:00.000Z')`,
      )
      .run(dmId)
    h.sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
         VALUES ('cm-dm-a-cov', ?, 'alice', 'access', 'added', '2026-01-01T00:00:00.000Z'),
                ('cm-dm-b-cov', ?, 'bot-rw', 'access', 'added', '2026-01-01T00:00:00.000Z')`,
      )
      .run(dmId, dmId)
    h.sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_message (id, channel_id, author_id, content, seq, created_at)
         VALUES ('msg-dm-cov-1', ?, 'alice', 'Wake bot in DM', 1, '2026-01-01T00:01:00.000Z')`,
      )
      .run(dmId)

    // Path 1: authorResourceProfile absent -> calls resolveUnreadNoticeChannel and succeeds
    const resolveRefSpy = vi
      .spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel")
      .mockResolvedValueOnce("/.dm/Alice#0001")
    await dispatchCommittedMessage(
      { db: h.db, env: h.env },
      "msg-dm-cov-1",
      { joinedParticipantUserIds: [] },
    )
    expect(resolveRefSpy).toHaveBeenCalled()
    expect(h.counters.wsDoRpcs.some((r) => r.path.includes("wake"))).toBe(true)

    // Path 2: resolveUnreadNoticeChannel throws -> catches and enqueues fallback bot-wake task
    h.resetCounters()
    vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel").mockRejectedValueOnce(
      new Error("simulated D1 timeout"),
    )
    await dispatchCommittedMessage(
      { db: h.db, env: h.env },
      "msg-dm-cov-1",
      { joinedParticipantUserIds: [] },
    )
    const fallbackTasks = h.counters.queueBatches
      .flat()
      .map((item) => (item as { body?: { kind?: string; botUserId?: string } }).body)
      .filter((body) => body?.kind === "bot-wake")
    expect(fallbackTasks.some((t) => t?.botUserId === "bot-rw")).toBe(true)

    // [P2-1] Dedicated unit test on buildBrowserBatch for large public server online @mention outside room
    const batch = buildBrowserBatch(
      {
        message: {
          id: "m-large-1",
          channelId: h.ids.pubChannelId,
          authorId: "alice",
          content: "Ping @Carol",
          seq: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "chat",
          replyToId: null,
          clientNonce: null,
          embeds: null,
          mentions: null,
          authorRole: "member",
          deletedAt: null,
          editedAt: null,
          mentionIdsJson: null,
        } as never,
        channel: {
          id: h.ids.pubChannelId,
          serverId: h.ids.serverId,
          parentChannelId: null,
          parentMessageId: null,
          type: "text",
          archived: false,
          messageCount: 5,
          lastMessageAt: "2026-01-01T00:00:00.000Z",
          creatorId: "alice",
        } as never,
        contentUserIds: ["alice", "bob", "carol", "perm-none-user"],
        joinedParticipantUserIds: [],
        largePublicBrowserUserIds: new Set(["alice", "bob", "carol"]),
      } as never,
      {
        browserExcludedBotUserIds: new Set<string>(),
        readableContentUserIds: new Set(["alice", "bob", "carol"]),
        unreadPlainUserIds: ["bob"],
        unreadMentionUserIds: ["carol"],
        unreadPassiveUserIds: [],
        mentionUserIds: ["carol"],
        wakeCandidates: [],
        pushCandidateUserIds: [],
      } as never,
      {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: h.ids.pubChannelId,
        serverId: h.ids.serverId,
        profiles: [],
        message: {
          id: "m-large-1",
          channelId: h.ids.pubChannelId,
          authorId: "alice",
          authorName: "Alice",
          authorAvatar: null,
          authorAvatarVersion: 0,
          content: "Ping @Carol",
          seq: 5,
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "chat",
          replyToId: null,
          clientNonce: null,
          attachments: [],
        },
      },
      BUSINESS_SCHEMA_VERSION,
    )
    expect(batch.contentUserIds).toEqual(["alice", "bob", "carol"])
    expect(batch.contentUserIds).not.toContain("perm-none-user")
    expect(batch.unreadMentionUserIds).toContain("carol")
  })

  it("covers message-create error catches (thread auto-join fanout, read-back fallback, and bot DM mirror errors)", async () => {
    const waitUntilPromises: Promise<unknown>[] = []
    const executionCtx = {
      waitUntil: (p: Promise<unknown>) => {
        waitUntilPromises.push(p)
      },
    } as never

    // 1. bot_thread_auto_join_fanout_failed catch when listThreadParticipantUserIds throws
    const rootRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Root for bot auto-join catch" }),
    })
    const rootMsg = (await rootRes.json()) as { message: { id: string } }
    const thRes = await h.callApi("/api/community/channels", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ type: "thread", messageId: rootMsg.message.id, name: "Catch Thread" }),
    })
    const th = (await thRes.json()) as { id: string }

    vi.spyOn(queries.communityThread, "listThreadParticipantUserIds").mockRejectedValueOnce(
      new Error("simulated fanout failure"),
    )
    const botThreadPost = await createCommunityMessage(
      { db: h.db, env: h.env, executionCtx },
      {
        target: { kind: "thread", channelId: th.id, parentChannelId: h.ids.pubChannelId, serverId: h.ids.serverId },
        authorId: "bot-rw",
        authorKind: "bot",
        body: { content: "Bot auto-join reply" },
        deferBroadcast: true,
      },
    )
    expect(botThreadPost.ok).toBe(true)
    if (botThreadPost.ok && botThreadPost.broadcast) {
      await botThreadPost.broadcast()
    }

    // 2. Bot DM mirror error catch in BOTH deferBroadcast: true and deferBroadcast: false paths
    const dmId = "dm-alice-bot-rw-cov"
    const spyUsers = vi
      .spyOn(queries.user, "getUsersByIdsInternal")
      .mockRejectedValue(new Error("users lookup failed"))
    const deferredDm = await createCommunityMessage(
      { db: h.db, env: h.env, executionCtx },
      {
        target: { kind: "dm", channelId: dmId, otherUserId: "alice" },
        authorId: "bot-rw",
        authorKind: "bot",
        body: { content: "Bot DM deferred" },
        deferBroadcast: true,
      },
    )
    expect(deferredDm.ok).toBe(true)
    if (deferredDm.ok && deferredDm.broadcast) {
      await deferredDm.broadcast()
    }

    const immediateDm = await createCommunityMessage(
      { db: h.db, env: h.env, executionCtx },
      {
        target: { kind: "dm", channelId: dmId, otherUserId: "alice" },
        authorId: "bot-rw",
        authorKind: "bot",
        body: { content: "Bot DM immediate" },
        deferBroadcast: false,
      },
    )
    expect(immediateDm.ok).toBe(true)
    await Promise.allSettled(waitUntilPromises)
    spyUsers.mockRestore()
  })
})
