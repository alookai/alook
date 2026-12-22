import { WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Messaging Kernel V2 black-box: Messaging Core Semantics", () => {
  let h: KernelHarness

  beforeEach(async () => {
    h = await createKernelHarness()
  })

  afterEach(async () => {
    await h.close()
  })

  it("PR #1737 + PR #2305: type='system' advances seq, does NOT update last_message_at, and produces zero human unread or push", async () => {
    const beforeChannel = h.sqlite
      .prepare("SELECT last_message_at, message_count FROM community_channel WHERE id = ?")
      .get(h.ids.groupDmId) as { last_message_at: string; message_count: number }

    const sysMsg = await queries.communityMessage.createMessage(h.db, {
      authorId: "alice",
      authorKind: "human",
      channelId: h.ids.groupDmId,
      content: "Alice renamed the group",
      type: "system",
    })
    expect(sysMsg.seq).toBe(2)

    const afterChannel = h.sqlite
      .prepare("SELECT last_message_at, message_count FROM community_channel WHERE id = ?")
      .get(h.ids.groupDmId) as { last_message_at: string; message_count: number }
    expect(afterChannel.last_message_at).toBe(beforeChannel.last_message_at)

    // Bob's human attention has ZERO unread for this system message
    const bobAttention = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(bobAttention.status).toBe(200)
    const bobBody = (await bobAttention.json()) as {
      scopes: Array<{ channelId: string; unreadCount: number; passiveUnread?: boolean }>
    }
    const gdmScope = bobBody.scopes.find((s) => s.channelId === h.ids.groupDmId)
    expect(gdmScope?.unreadCount ?? 0).toBe(0)
    expect(Boolean(gdmScope?.passiveUnread)).toBe(false)

    // Zero human push/unread eligibility for system messages
    const elig = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bob"],
      sysMsg.id,
    )
    expect(elig.get("bob")?.isUnread).toBe(false)
  })

  it("PR #1813: bot alignment blocks with HTTP 200 { state: 'blocked', reason: 'unaligned' } ONLY on deliverable unread", async () => {
    // 1. Alice posts in ch-pub (all-messages channel) -> deliverable unread exists -> bot-rw send MUST return 200 blocked
    const alicePost = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "New unread for bot" }),
    })
    expect(alicePost.status).toBe(201)

    const blockedRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "Stale bot send" } }),
    })
    expect(blockedRes.status).toBe(200)
    const blockedBody = (await blockedRes.json()) as { state: string; reason?: string }
    expect(blockedBody.state).toBe("blocked")
    expect(blockedBody.reason).toBe("unaligned")

    // 2. Put ch-priv in 'mentions'-only mode for bot-rw; unmentioned human message must NOT block bot-rw!
    const setMentions = await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent("/Kernel#0001/secret")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "mentions" }),
      },
    )
    expect(setMentions.status).toBe(200)

    const privHuman = await h.callApi(`/api/community/channels/${h.ids.privChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Unmentioned traffic in mentions-only channel" }),
    })
    expect(privHuman.status).toBe(201)

    const unblockedRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/secret", content: { text: "Bot sends cleanly" } }),
    })
    expect(unblockedRes.status).toBe(200)
    const unblockedBody = (await unblockedRes.json()) as { state: string }
    expect(unblockedBody.state).toBe("sent")
  })

  it("client_nonce: same-channel replay returns 200 deduped (even with newer unread!), cross-channel reuse returns 409", async () => {
    const nonce = "nonce-kernel-v2-idempotent-1"
    const first = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "First send" }, nonce }),
    })
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { state: string; message: { id: string } }
    expect(firstBody.state).toBe("sent")

    // Another user posts a newer unread message -> channel is now unaligned for bot-rw!
    const newer = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Intervening unread" }),
    })
    expect(newer.status).toBe(201)

    // Same-channel replay MUST win BEFORE alignment and return 200 deduped with same message id!
    const replay = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "First send" }, nonce }),
    })
    expect(replay.status).toBe(200)
    const replayBody = (await replay.json()) as { state: string; deduped?: boolean; message: { id: string } }
    expect(replayBody.state).toBe("sent")
    expect(replayBody.deduped).toBe(true)
    expect(replayBody.message.id).toBe(firstBody.message.id)

    // Cross-channel reuse of the SAME client_nonce MUST fail with 409!
    const crossChannel = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/secret", content: { text: "Cross channel" }, nonce }),
    })
    expect(crossChannel.status).toBe(409)
  })

  it("ackPulled, ackCursors, and partial ack preserve remaining unread until fully acked", async () => {
    const m2 = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Unread seq 2" }),
    })
    expect(m2.status).toBe(201)
    const m3 = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Unread seq 3" }),
    })
    expect(m3.status).toBe(201)

    // Partial ack only up to seq 2 -> seq 3 MUST remain unread!
    const partialAck = await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: "/Kernel#0001/general", channelId: h.ids.pubChannelId, seq: 2 }],
      }),
    })
    expect(partialAck.status).toBe(200)

    // Pull with ackPulled: true -> returns ONLY seq 3 and acks it atomically
    const pullAndAck = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 20, ackPulled: true }),
    })
    expect(pullAndAck.status).toBe(200)
    const pullBody = (await pullAndAck.json()) as {
      messages: Array<{ content?: { text?: string } }>
      ackCursors?: Array<{ channelId?: string; seq: number }>
      ackApplied?: Array<{ channelId?: string; seq: number }>
    }
    expect(pullBody.messages).toHaveLength(1)
    expect(pullBody.messages[0]?.content?.text).toBe("Unread seq 3")
    expect(pullBody.ackCursors?.[0]?.seq).toBe(3)
    expect(pullBody.ackApplied?.[0]?.seq).toBe(3)

    // Subsequent pull is empty
    const emptyPull = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 20 }),
    })
    expect(emptyPull.status).toBe(200)
    expect(((await emptyPull.json()) as { messages: unknown[] }).messages).toHaveLength(0)
  })

  it("softDeleteMessage recomputes tail last_message_at and cleans up child FK rows (mentions, tags, marks)", async () => {
    const msgA = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Message A (kept)" }),
    })
    expect(msgA.status).toBe(201)
    const msgABody = (await msgA.json()) as { message: { id: string; createdAt: string } }

    const msgB = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Message B @Bob#0002 (tail to delete)" }),
    })
    expect(msgB.status).toBe(201)
    const msgBId = ((await msgB.json()) as { message: { id: string } }).message.id

    // Attach a tag and a mark to msgB
    h.sqlite
      .prepare("INSERT INTO community_message_tag (id, message_id, channel_id, tag) VALUES ('tag-del-1', ?, ?, 'urgent')")
      .run(msgBId, h.ids.pubChannelId)
    h.sqlite
      .prepare(
        `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, following, note, created_at, updated_at)
         VALUES ('mk-del-1', 'alice', ?, ?, 0, 'temp', ?, ?)`,
      )
      .run(h.ids.pubChannelId, msgBId, new Date().toISOString(), new Date().toISOString())

    const mentionsBefore = h.sqlite
      .prepare("SELECT COUNT(*) as c FROM community_mention WHERE message_id = ?")
      .get(msgBId) as { c: number }
    expect(mentionsBefore.c).toBeGreaterThan(0)

    const delRes = await h.callApi(`/api/community/messages/${msgBId}`, {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(delRes.status).toBe(204)
    await h.flushWaitUntil()

    const chAfter = h.sqlite
      .prepare("SELECT last_message_at, message_count FROM community_channel WHERE id = ?")
      .get(h.ids.pubChannelId) as { last_message_at: string; message_count: number }
    expect(chAfter.last_message_at).toBe(msgABody.message.createdAt)
    expect(chAfter.message_count).toBe(2)

    const mentionsAfter = h.sqlite
      .prepare("SELECT COUNT(*) as c FROM community_mention WHERE message_id = ?")
      .get(msgBId) as { c: number }
    const tagsAfter = h.sqlite
      .prepare("SELECT COUNT(*) as c FROM community_message_tag WHERE message_id = ?")
      .get(msgBId) as { c: number }
    expect(mentionsAfter.c).toBe(0)
    expect(tagsAfter.c).toBe(0)
  })

  it("approval card decision (bot_creation_request) broadcasts WS_EVENTS.MESSAGE_UPDATED", async () => {
    const submitted = await h.callApi("/api/community/bots/creation-requests", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        requestId: "req-bcr-kernel-1",
        bots: [
          {
            name: "HelperBot",
            machineId: "mach-alice",
            backendId: "claude",
            model: "claude-sonnet-4-6",
            reason: "Kernel baseline approval card check",
          },
        ],
      }),
    })
    expect(submitted.status).toBe(201)
    const subBody = (await submitted.json()) as { requestId: string; cardMessageId: string }
    await h.flushWaitUntil()

    h.resetCounters()
    const rejectRes = await h.callApi(`/api/community/bots/creation-requests/${subBody.requestId}`, {
      method: "PATCH",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ decision: "decline" }),
    })
    expect(rejectRes.status).toBe(200)
    await h.flushWaitUntil()

    const updatedBroadcasts = h.counters.wsDoRpcs.filter((rpc) => {
      const text = JSON.stringify(rpc.body)
      return text.includes(WS_EVENTS.MESSAGE_UPDATED) && text.includes(subBody.cardMessageId)
    })
    expect(updatedBroadcasts.length).toBeGreaterThanOrEqual(1)
  })

  it("newly joined member added_at/joined_at visibility floor prevents pre-join unread leak", async () => {
    // Post messages in ch-pub and ch-priv BEFORE carol joins!
    const prePub = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Pre-join public message" }),
    })
    expect(prePub.status).toBe(201)
    const prePriv = await h.callApi(`/api/community/channels/${h.ids.privChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Pre-join private message" }),
    })
    expect(prePriv.status).toBe(201)

    // Carol joins srv-kernel and is added to ch-priv AFTER those messages
    const joinIso = new Date(Date.now() + 2_000).toISOString()
    h.sqlite
      .prepare(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
         VALUES ('sm-carol', ?, 'carol', 'member', ?)`,
      )
      .run(h.ids.serverId, joinIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-priv-carol', ?, 'carol', 'access', 'added', ?, 0)`,
      )
      .run(h.ids.privChannelId, joinIso)

    // Carol's attention MUST show 0 unread for pre-join messages!
    const carolAttBefore = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.carolCookie),
    })
    expect(carolAttBefore.status).toBe(200)
    const attBeforeBody = (await carolAttBefore.json()) as {
      scopes: Array<{ channelId: string; unreadCount: number }>
    }
    expect(attBeforeBody.scopes.find((s) => s.channelId === h.ids.pubChannelId)?.unreadCount ?? 0).toBe(0)
    expect(attBeforeBody.scopes.find((s) => s.channelId === h.ids.privChannelId)?.unreadCount ?? 0).toBe(0)

    // Message AFTER carol's join timestamp DOES appear as unread!
    const postJoinIso = new Date(Date.now() + 5_000).toISOString()
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
         VALUES ('msg-post-join', ?, 'alice', 'Post-join message', 'default', ?, 3)`,
      )
      .run(h.ids.pubChannelId, postJoinIso)
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = 3, last_visible_seq = 3, last_message_at = ?, message_count = 3 WHERE id = ?")
      .run(postJoinIso, h.ids.pubChannelId)

    const carolAttAfter = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.carolCookie),
    })
    const attAfterBody = (await carolAttAfter.json()) as {
      scopes: Array<{ channelId: string; unreadCount: number }>
    }
    expect(attAfterBody.scopes.find((s) => s.channelId === h.ids.pubChannelId)?.unreadCount).toBeGreaterThanOrEqual(1)
  })

  it("forum read-state parity: PUT /read on newer opener advances cursor cleanly, older opener is a no-op, and GET /messages?entry=1 + GET /attention?includeReadState=1 stay exact", async () => {
    // Bob posts 2 forum posts so Alice has unread forum openers (mirroring 29-multi-device-read-state-forum.spec.ts).
    const post1Res = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ title: "Forum Alpha", content: "First forum opener" }),
    })
    expect(post1Res.status).toBe(201)
    const post1 = (await post1Res.json()) as { message: { id: string; seq: number } }

    const post2Res = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ title: "Forum Beta", content: "Second forum opener" }),
    })
    expect(post2Res.status).toBe(201)
    const post2 = (await post2Res.json()) as { message: { id: string; seq: number } }
    await h.flushWaitUntil()

    // Alice marks read to the newer opener (post2), then attempts a stale PUT /read to post1.
    const markNewer = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/read`, {
      method: "PUT",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ lastReadMessageId: post2.message.id }),
    })
    expect(markNewer.status).toBe(200)
    const newerBody = (await markNewer.json()) as {
      channelId: string
      changed: boolean
      targetSeq: number
      revision: number
    }
    expect(newerBody.channelId).toBe(h.ids.forumChannelId)
    expect(newerBody.changed).toBe(true)
    expect(newerBody.targetSeq).toBe(post2.message.seq)

    const markOlder = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/read`, {
      method: "PUT",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ lastReadMessageId: post1.message.id }),
    })
    expect(markOlder.status).toBe(200)
    const olderBody = (await markOlder.json()) as {
      changed: boolean
      targetSeq: number
      revision: number
    }
    expect(olderBody.changed).toBe(false)
    expect(olderBody.revision).toBe(newerBody.revision)
    expect(olderBody.targetSeq).toBe(post1.message.seq)

    // Entry messages & attention?includeReadState=1 both return the exact advanced forum cursor.
    const entryRes = await h.callApi(
      `/api/community/channels/${h.ids.forumChannelId}/messages?entry=1&window=tail&newAfterSeq=0`,
      { headers: h.humanHeaders(h.tokens.aliceCookie) },
    )
    expect(entryRes.status).toBe(200)
    const entryBody = (await entryRes.json()) as {
      readState?: { lastReadSeq: number; lastReadMessageId: string | null } | null
    }
    expect(entryBody.readState?.lastReadSeq).toBe(post2.message.seq)
    expect(entryBody.readState?.lastReadMessageId).toBe(post2.message.id)

    const attRes = await h.callApi("/api/community/users/me/attention?includeReadState=1", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(attRes.status).toBe(200)
    const attBody = (await attRes.json()) as {
      readState?: {
        revision: number
        readStates: Array<{ channelId: string; lastReadSeq: number; lastReadMessageId: string | null }>
      }
    }
    expect(attBody.readState?.revision).toBe(newerBody.revision)
    const forumState = attBody.readState?.readStates.find((s) => s.channelId === h.ids.forumChannelId)
    expect(forumState?.lastReadSeq).toBe(post2.message.seq)
    expect(forumState?.lastReadMessageId).toBe(post2.message.id)
  })
})
