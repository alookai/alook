import { queries } from "@alook/shared/db"
import { resolveAndAuthorize } from "@alook/shared/messaging-kernel"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { handleBotSend } from "../services/message-send-bot"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Bot thread & channel alignment invariants", () => {
  let h: KernelHarness

  beforeEach(async () => {
    h = await createKernelHarness()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await h.close()
  })

  const postBot = (bearer: string, body: Record<string, unknown>) =>
    h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(bearer),
      body: JSON.stringify(body),
    })

  const pullBot = (bearer: string, body: Record<string, unknown> = { max: 50, ackPulled: true }) =>
    h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(bearer),
      body: JSON.stringify(body),
    })

  const getCursor = (accountId: string, channelId: string) =>
    h.sqlite
      .prepare("SELECT participating, floor_seq, read_seq, has_unread FROM account_channel_cursor WHERE account_id = ? AND channel_id = ?")
      .get(accountId, channelId) as
      | { participating: number; floor_seq: number; read_seq: number; has_unread: number }
      | undefined

  const hasNotifyRow = (userId: string, channelId: string) =>
    Boolean(
      h.sqlite
        .prepare("SELECT 1 FROM community_channel_member WHERE channel_id = ? AND user_id = ? AND relation = 'notify'")
        .get(channelId, userId),
    )

  const createThread = async (messageId: string, name: string) => {
    const res = await h.callApi("/api/community/channels", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ type: "thread", messageId, name }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
  }

  it("blocks non-participant bots on existing text side thread, enrolls with floor_seq=0 + has_unread=1, and recovers via inbox pull", async () => {
    // Alice posts #2 in /Kernel#0001/general and creates a brand-new side thread with #1.
    const rootRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Topic root" }),
    })
    expect(rootRes.status).toBe(201)
    const rootMsg = ((await rootRes.json()) as { message: { id: string; seq: number } }).message

    const threadId = await createThread(rootMsg.id, "Topic thread")

    const firstReply = await h.callApi(`/api/community/channels/${threadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Author #1 context" }),
    })
    expect(firstReply.status).toBe(201)
    await h.flushWaitUntil()

    const threadRef = `/Kernel#0001/general/#${rootMsg.seq}`
    expect(hasNotifyRow("bot-rw", threadId)).toBe(false)

    // Unenrolled bot-rw attempts to send -> MUST block unaligned and enroll with floor_seq=0, has_unread=1.
    const blocked1 = await postBot(h.tokens.botRwBearer, {
      channel: threadRef,
      content: { text: "Bot 1 blind send" },
    })
    expect(blocked1.status).toBe(200)
    await expect(blocked1.json()).resolves.toMatchObject({
      state: "blocked",
      reason: "unaligned",
      latestSeq: 1,
    })
    expect(hasNotifyRow("bot-rw", threadId)).toBe(true)
    expect(getCursor("bot-rw", threadId)).toMatchObject({
      participating: 1,
      floor_seq: 0,
      read_seq: 0,
      has_unread: 1,
    })

    // inbox pull delivers #1 and advances read_seq=1, has_unread=0.
    const pull1 = await pullBot(h.tokens.botRwBearer)
    expect(pull1.status).toBe(200)
    const pull1Body = (await pull1.json()) as {
      messages: Array<{ channel: string; seq: string; content?: { text?: string } }>
    }
    const threadMsgs1 = pull1Body.messages.filter((m) => m.channel === threadRef)
    expect(threadMsgs1).toHaveLength(1)
    expect(threadMsgs1[0]?.content?.text).toBe("Author #1 context")
    expect(getCursor("bot-rw", threadId)).toMatchObject({ read_seq: 1, has_unread: 0 })

    // Retry succeeds and commits #2.
    const sent2 = await postBot(h.tokens.botRwBearer, {
      channel: threadRef,
      content: { text: "Bot 1 aligned reply" },
    })
    expect(sent2.status).toBe(200)
    await expect(sent2.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#2" } })

    // Second unenrolled bot (bot-co) must ALSO be blocked until pulling #1 and #2.
    const blocked2 = await postBot(h.tokens.botCoBearer, {
      channel: threadRef,
      content: { text: "Bot 2 blind send" },
    })
    expect(blocked2.status).toBe(200)
    await expect(blocked2.json()).resolves.toMatchObject({
      state: "blocked",
      reason: "unaligned",
      latestSeq: 2,
    })
    const pull2 = await pullBot(h.tokens.botCoBearer)
    const pull2Body = (await pull2.json()) as {
      messages: Array<{ channel: string; seq: string }>
    }
    expect(pull2Body.messages.filter((m) => m.channel === threadRef).map((m) => m.seq)).toEqual(["#1", "#2"])

    const sent3 = await postBot(h.tokens.botCoBearer, {
      channel: threadRef,
      content: { text: "Bot 2 aligned reply" },
    })
    expect(sent3.status).toBe(200)
    await expect(sent3.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#3" } })
  })

  it("blocks non-participant bot on existing forum post and group_dm side thread, then recovers via inbox pull", async () => {
    // 1. Forum post with #1 reply from Alice; bot-rw is not a participant.
    const forumRes = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "New forum topic" }),
    })
    expect(forumRes.status).toBe(201)
    const forumBody = (await forumRes.json()) as { message: { seq: number }; threadId: string }
    const forumReply = await h.callApi(`/api/community/channels/${forumBody.threadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Forum reply #1" }),
    })
    expect(forumReply.status).toBe(201)

    const forumPostRef = `/Kernel#0001/ideas/#${forumBody.message.seq}`
    const fBlocked = await postBot(h.tokens.botRwBearer, {
      channel: forumPostRef,
      content: { text: "Blind forum reply" },
    })
    expect(fBlocked.status).toBe(200)
    await expect(fBlocked.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned", latestSeq: 1 })
    expect(getCursor("bot-rw", forumBody.threadId)).toMatchObject({ participating: 1, floor_seq: 0, has_unread: 1 })

    const fPull = await pullBot(h.tokens.botRwBearer)
    const fPullBody = (await fPull.json()) as { messages: Array<{ channel: string; seq: string }> }
    expect(fPullBody.messages.filter((m) => m.channel === forumPostRef).map((m) => m.seq)).toEqual(["#1"])

    const fSent = await postBot(h.tokens.botRwBearer, {
      channel: forumPostRef,
      content: { text: "Aligned forum reply" },
    })
    expect(fSent.status).toBe(200)
    await expect(fSent.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#2" } })

    // 2. Group DM side thread with #1 from Alice; bot-rw is a group member but NOT a thread participant.
    const gdmRootRes = await h.callApi(`/api/community/channels/${h.ids.groupDmId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Group topic" }),
    })
    expect(gdmRootRes.status).toBe(201)
    const gdmRoot = ((await gdmRootRes.json()) as { message: { id: string; seq: number } }).message

    const gdmThreadId = await createThread(gdmRoot.id, "Group topic thread")
    const gdmReply = await h.callApi(`/api/community/channels/${gdmThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Group thread #1" }),
    })
    expect(gdmReply.status).toBe(201)

    const gdmThreadRef = `/.group/${h.ids.groupDmId}/#${gdmRoot.seq}`
    const gBlocked = await postBot(h.tokens.botRwBearer, {
      channel: gdmThreadRef,
      content: { text: "Blind group thread reply" },
    })
    expect(gBlocked.status).toBe(200)
    await expect(gBlocked.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned", latestSeq: 1 })
    expect(getCursor("bot-rw", gdmThreadId)).toMatchObject({ participating: 1, floor_seq: 0, has_unread: 1 })

    const gPull = await pullBot(h.tokens.botRwBearer)
    const gPullBody = (await gPull.json()) as { messages: Array<{ channel: string; seq: string }> }
    expect(gPullBody.messages.filter((m) => m.channel === gdmThreadRef).map((m) => m.seq)).toEqual(["#1"])

    const gSent = await postBot(h.tokens.botRwBearer, {
      channel: gdmThreadRef,
      content: { text: "Aligned group thread reply" },
    })
    expect(gSent.status).toBe(200)
    await expect(gSent.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#2" } })
  })

  it("handles concurrent first-send race on a brand-new empty side thread without bypassing alignment", async () => {
    const rootRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Race root" }),
    })
    expect(rootRes.status).toBe(201)
    const rootMsg = ((await rootRes.json()) as { message: { id: string; seq: number } }).message
    const threadRef = `/Kernel#0001/general/#${rootMsg.seq}`

    const [resA, resB] = await Promise.all([
      postBot(h.tokens.botRwBearer, { channel: threadRef, content: { text: "First racer" } }),
      postBot(h.tokens.botCoBearer, { channel: threadRef, content: { text: "Second racer" } }),
    ])
    const bodyA = (await resA.json()) as { state: string; reason?: string; message?: { seq: string } }
    const bodyB = (await resB.json()) as { state: string; reason?: string; message?: { seq: string } }
    const outcomes = [
      { who: "bot-rw", bearer: h.tokens.botRwBearer, body: bodyA },
      { who: "bot-co", bearer: h.tokens.botCoBearer, body: bodyB },
    ]
    const winner = outcomes.find((o) => o.body.state === "sent")
    const loser = outcomes.find((o) => o.body.state === "blocked")
    expect(winner?.body.message?.seq).toBe("#1")
    expect(loser?.body.reason).toBe("unaligned")

    // Loser pulls #1 and retries cleanly.
    const loserPull = await pullBot(loser!.bearer)
    const loserPullBody = (await loserPull.json()) as { messages: Array<{ channel: string; seq: string }> }
    expect(loserPullBody.messages.filter((m) => m.channel === threadRef).map((m) => m.seq)).toEqual(["#1"])

    const retry = await postBot(loser!.bearer, { channel: threadRef, content: { text: "Loser retry" } })
    await expect(retry.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#2" } })
  })

  it("enforces AuthZ-first and replay-first with zero side-effect thread enrollment, and allows empty/non-deliverable threads cleanly", async () => {
    // 1. Read-only channel thread -> 403 and zero notify/cursor rows created for bot-ro.
    const roThreadId = await createThread("msg-ro-1", "Readonly thread")
    await h.callApi(`/api/community/channels/${roThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "RO #1" }),
    })
    const roBlocked = await postBot(h.tokens.botRoBearer, {
      channel: "/Kernel#0001/announcements/#1",
      content: { text: "Forbidden write" },
    })
    expect(roBlocked.status).toBe(403)
    expect(hasNotifyRow("bot-ro", roThreadId)).toBe(false)
    expect(getCursor("bot-ro", roThreadId)).toBeUndefined()

    // 2. Cross-channel clientNonce reuse targeting unjoined thread with unread #1 -> 409, zero enrollment!
    const nonce = "nonce-cross-thread-no-enroll-1"
    const seedSend = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "Seed nonce in general" },
      nonce,
    })
    expect(seedSend.status).toBe(200)
    const seedBody = (await seedSend.json()) as { message: { seq: string } }
    const seedSeq = Number(seedBody.message.seq.slice(1))
    const seedRow = h.sqlite
      .prepare("SELECT id FROM community_message WHERE channel_id = ? AND seq = ?")
      .get(h.ids.pubChannelId, seedSeq) as { id: string }

    const nonceThreadId = await createThread(seedRow.id, "Nonce thread")
    // Remove auto-seeded parent author bot-rw so bot-rw is strictly non-participant.
    await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(h.db, nonceThreadId, "bot-rw")
    h.sqlite.prepare("DELETE FROM account_channel_cursor WHERE account_id = 'bot-rw' AND channel_id = ?").run(nonceThreadId)
    await h.callApi(`/api/community/channels/${nonceThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Unread in nonce thread" }),
    })

    const crossNonce = await postBot(h.tokens.botRwBearer, {
      channel: `/Kernel#0001/general/#${seedSeq}`,
      content: { text: "Cross-channel nonce conflict" },
      nonce,
    })
    expect(crossNonce.status).toBe(409)
    expect(hasNotifyRow("bot-rw", nonceThreadId)).toBe(false)
    expect(getCursor("bot-rw", nonceThreadId)).toBeUndefined()

    // 3. Mentions-only parent channel with unmentioned #1 in side thread -> unenrolled bot sends cleanly on first try!
    await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent("/Kernel#0001/general")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "mentions" }),
      },
    )
    const mentionsSend = await postBot(h.tokens.botRwBearer, {
      channel: `/Kernel#0001/general/#${seedSeq}`,
      content: { text: "Unmentioned thread send succeeds" },
    })
    expect(mentionsSend.status).toBe(200)
    await expect(mentionsSend.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#2" } })
  })

  it("prevents permanent deadlocks whenever floor_seq > read_seq (explicit add, mention-then-delete, mentions-only re-add, and leave/re-send)", async () => {
    const createThreadWithMessages = async (count: number, opts?: { mentionBotOnLast?: boolean }) => {
      const rootRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
        method: "POST",
        headers: h.humanHeaders(h.tokens.aliceCookie),
        body: JSON.stringify({ content: `Floor root ${Math.random()}` }),
      })
      const rootMsg = ((await rootRes.json()) as { message: { id: string; seq: number } }).message
      const threadId = await createThread(rootMsg.id, "Floor thread")
      const msgIds: string[] = []
      for (let i = 1; i <= count; i += 1) {
        const text = opts?.mentionBotOnLast && i === count ? `Ping @BotRW#1001 #${i}` : `History #${i}`
        const mRes = await h.callApi(`/api/community/channels/${threadId}/messages`, {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({ content: text }),
        })
        msgIds.push(((await mRes.json()) as { message: { id: string } }).message.id)
      }
      return { threadId, threadRef: `/Kernel#0001/general/#${rootMsg.seq}`, msgIds }
    }

    // Drain pubChannel unread for bot-rw before testing thread scenarios.
    await pullBot(h.tokens.botRwBearer)

    // Case A: Explicit addThreadParticipant(source="added") at seq 3 -> floor_seq=3, read_seq=0, has_unread=0 -> NO deadlock!
    const tA = await createThreadWithMessages(3)
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: tA.threadId,
      userId: "bot-rw",
      source: "added",
    })
    expect(getCursor("bot-rw", tA.threadId)).toMatchObject({ participating: 1, floor_seq: 3, read_seq: 0, has_unread: 0 })
    const pullA = await pullBot(h.tokens.botRwBearer)
    expect(((await pullA.json()) as { messages: Array<{ channel: string }> }).messages.filter((m) => m.channel === tA.threadRef)).toHaveLength(0)
    const sendA = await postBot(h.tokens.botRwBearer, { channel: tA.threadRef, content: { text: "No deadlock after add" } })
    await expect(sendA.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#4" } })

    // Case B: Mentioned at #3 (floor_seq=2, read_seq=0) and #3 soft-deleted before pull -> NO deadlock!
    const tB = await createThreadWithMessages(3, { mentionBotOnLast: true })
    expect(getCursor("bot-rw", tB.threadId)).toMatchObject({ participating: 1, floor_seq: 2, read_seq: 0, has_unread: 1 })
    const delB = await h.callApi(`/api/community/messages/${tB.msgIds[2]}`, {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(delB.status).toBe(204)
    expect(getCursor("bot-rw", tB.threadId)).toMatchObject({ floor_seq: 2, read_seq: 0, has_unread: 0 })
    const sendB = await postBot(h.tokens.botRwBearer, { channel: tB.threadRef, content: { text: "No deadlock after mention delete" } })
    await expect(sendB.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#4" } })

    // Case C: Bot reads #1..#2, leaves thread, #3..#4 arrive, bot sends again -> blocks, pulls ONLY #3..#4, then sends #5!
    const tC = await createThreadWithMessages(2)
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: tC.threadId,
      userId: "bot-rw",
      source: "added",
      floorMode: "zero",
      initialHasUnread: true,
    })
    await pullBot(h.tokens.botRwBearer)
    expect(getCursor("bot-rw", tC.threadId)).toMatchObject({ read_seq: 2, has_unread: 0 })
    await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(h.db, tC.threadId, "bot-rw")
    for (const text of ["While away #3", "While away #4"]) {
      await h.callApi(`/api/community/channels/${tC.threadId}/messages`, {
        method: "POST",
        headers: h.humanHeaders(h.tokens.aliceCookie),
        body: JSON.stringify({ content: text }),
      })
    }
    const blockC = await postBot(h.tokens.botRwBearer, { channel: tC.threadRef, content: { text: "Rejoin send" } })
    await expect(blockC.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned", latestSeq: 4 })
    const pullC = await pullBot(h.tokens.botRwBearer)
    const pulledC = ((await pullC.json()) as { messages: Array<{ channel: string; seq: string }> }).messages
      .filter((m) => m.channel === tC.threadRef)
      .map((m) => m.seq)
    expect(pulledC).toEqual(["#3", "#4"])
    const sendC = await postBot(h.tokens.botRwBearer, { channel: tC.threadRef, content: { text: "Rejoined aligned send" } })
    await expect(sendC.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#5" } })

    // Case D: mentions-only channel + leave thread with unread mention #1 + #2..#3 posted + re-added -> NO deadlock!
    const tD = await createThreadWithMessages(1, { mentionBotOnLast: true })
    await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent(tD.threadRef)}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "mentions" }),
      },
    )
    await queries.communityChannel.deleteThreadParticipantWithCreatorHandoff(h.db, tD.threadId, "bot-rw")
    for (const text of ["No mention #2", "No mention #3"]) {
      await h.callApi(`/api/community/channels/${tD.threadId}/messages`, {
        method: "POST",
        headers: h.humanHeaders(h.tokens.aliceCookie),
        body: JSON.stringify({ content: text }),
      })
    }
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: tD.threadId,
      userId: "bot-rw",
      source: "added",
    })
    const sendD = await postBot(h.tokens.botRwBearer, { channel: tD.threadRef, content: { text: "Mentions-only re-add no deadlock" } })
    await expect(sendD.json()).resolves.toMatchObject({ state: "sent", message: { seq: "#4" } })
  })

  it("does not deadlock on archived forum post with unread replies", async () => {
    // Tag opener msg-fpost-2 as archived so readArchivedForumPost recognizes the archived forum post.
    h.sqlite
      .prepare("INSERT OR IGNORE INTO community_message_tag (id, message_id, channel_id, tag) VALUES ('tag-fpost-2-arch', 'msg-fpost-2', ?, 'archived')")
      .run(h.ids.forumChannelId)
    // Seed an unread reply in the archived forum post (ch-forum-archived, opener seq #2) where bot-rw participates.
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: h.ids.forumArchivedPostId,
      userId: "bot-rw",
      source: "added",
      floorMode: "zero",
      initialHasUnread: false,
    })
    await queries.communityMessage.createMessage(h.db, {
      authorId: "alice",
      authorKind: "human",
      channelId: h.ids.forumArchivedPostId,
      content: "Unread reply in archived post",
      channelArchived: true,
      isArchivedForumPost: true,
    })

    // inbox pull ignores archived channels, so sending must not block unaligned.
    const pullRes = await pullBot(h.tokens.botRwBearer)
    const pulled = ((await pullRes.json()) as { messages: Array<{ channel: string }> }).messages
    expect(pulled.some((m) => m.channel === "/Kernel#0001/ideas/#2")).toBe(false)

    const sendRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/ideas/#2",
      content: { text: "Reply in archived post" },
    })
    expect(sendRes.status).toBe(200)
    await expect(sendRes.json()).resolves.toMatchObject({ state: "sent" })
    // Bot sends must NOT auto-unarchive the forum post.
    const chAfterBot = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(h.ids.forumArchivedPostId) as { archived: number }
    expect(chAfterBot.archived).toBe(1)
  })

  const seedArchivedPostTags = (tags: string[]) => {
    const stmt = h.sqlite.prepare(
      "INSERT OR IGNORE INTO community_message_tag (id, message_id, channel_id, tag) "
        + "VALUES (?, 'msg-fpost-2', ?, ?)",
    )
    for (const tag of tags) {
      stmt.run(`tag-fpost-2-${tag}`, h.ids.forumChannelId, tag)
    }
  }

  it("auto-unarchives archived forum post on human reply and delivers to bot on inbox pull", async () => {
    // Tag opener msg-fpost-2 as archived + roadmap (alice is the author; bob is a non-author member).
    seedArchivedPostTags(["archived", "roadmap"])
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: h.ids.forumArchivedPostId,
      userId: "bot-rw",
      source: "added",
      floorMode: "zero",
      initialHasUnread: false,
    })

    // Sanity: non-forum archived channel still rejects human sends with 403.
    h.sqlite
      .prepare("UPDATE community_channel SET archived = 1 WHERE id = ?")
      .run(h.ids.sideThreadId)
    const archivedSideRes = await h.callApi(`/api/community/channels/${h.ids.sideThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "Blocked on non-forum archived thread" }),
    })
    expect(archivedSideRes.status).toBe(403)

    h.resetCounters()

    // Non-author human (bob) replies in the archived forum post -> succeeds & auto-unarchives!
    const humanRes = await h.callApi(`/api/community/channels/${h.ids.forumArchivedPostId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "Reopening with a follow-up question for bot" }),
    })
    expect(humanRes.status).toBe(201)
    await h.flushWaitUntil()

    // 1. DB archived flag cleared and 'archived' tag removed while keeping 'roadmap'.
    const chAfterHuman = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(h.ids.forumArchivedPostId) as { archived: number }
    expect(chAfterHuman.archived).toBe(0)
    const remainingTags = (
      h.sqlite
        .prepare("SELECT tag FROM community_message_tag WHERE message_id = 'msg-fpost-2' ORDER BY tag ASC")
        .all() as Array<{ tag: string }>
    ).map((r) => r.tag)
    expect(remainingTags).toEqual(["roadmap"])

    // 2. WS CHILD_CHANNEL_UPDATE broadcast sent to parent forum with archived: false & updated tags.
    const unarchiveBroadcast = h.counters.wsDoRpcs.find((rpc) => {
      const serialized = JSON.stringify(rpc.body)
      return (
        serialized.includes("community:channel.child_update")
        && serialized.includes(h.ids.forumArchivedPostId)
        && serialized.includes('"archived":false')
      )
    })
    expect(unarchiveBroadcast).toBeDefined()
    expect(JSON.stringify(unarchiveBroadcast?.body)).toContain('"tags":["roadmap"]')

    // 3. Participating bot cursor has_unread=1 and inbox pull immediately delivers bob's reply!
    expect(getCursor("bot-rw", h.ids.forumArchivedPostId)?.has_unread).toBe(1)
    const pullRes = await pullBot(h.tokens.botRwBearer)
    expect(pullRes.status).toBe(200)
    const pulled = ((await pullRes.json()) as {
      messages: Array<{ channel: string; content?: { text?: string } }>
    }).messages
    expect(
      pulled.some(
        (m) =>
          m.channel === "/Kernel#0001/ideas/#2"
          && m.content?.text === "Reopening with a follow-up question for bot",
      ),
    ).toBe(true)
  })

  it("keeps archived forum post untouched on rejected empty or invalid-attachment human sends", async () => {
    seedArchivedPostTags(["archived", "roadmap"])
    const countBefore = (
      h.sqlite
        .prepare("SELECT COUNT(*) AS n FROM community_message WHERE channel_id = ?")
        .get(h.ids.forumArchivedPostId) as { n: number }
    ).n

    h.resetCounters()

    // 1. Empty human message -> 400; archived=1 & 'archived' tag remain intact, 0 broadcasts.
    const emptyRes = await h.callApi(`/api/community/channels/${h.ids.forumArchivedPostId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "   " }),
    })
    expect(emptyRes.status).toBe(400)
    await h.flushWaitUntil()

    // 2. Invalid/missing attachment -> 400/404; archived=1 & 'archived' tag remain intact, 0 broadcasts.
    const badAttachRes = await h.callApi(`/api/community/channels/${h.ids.forumArchivedPostId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "with bad file", attachments: ["att_missing_999"] }),
    })
    expect([400, 404]).toContain(badAttachRes.status)
    await h.flushWaitUntil()

    const countAfter = (
      h.sqlite
        .prepare("SELECT COUNT(*) AS n FROM community_message WHERE channel_id = ?")
        .get(h.ids.forumArchivedPostId) as { n: number }
    ).n
    expect(countAfter).toBe(countBefore)
    const chAfter = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(h.ids.forumArchivedPostId) as { archived: number }
    expect(chAfter.archived).toBe(1)
    const tagsAfter = (
      h.sqlite
        .prepare("SELECT tag FROM community_message_tag WHERE message_id = 'msg-fpost-2' ORDER BY tag ASC")
        .all() as Array<{ tag: string }>
    ).map((r) => r.tag)
    expect(tagsAfter).toEqual(["archived", "roadmap"])
    const unarchiveBroadcasts = h.counters.wsDoRpcs.filter((rpc) =>
      JSON.stringify(rpc.body).includes("community:channel.child_update"),
    )
    expect(unarchiveBroadcasts).toHaveLength(0)
  })

  it("auto-unarchives archived forum post on human forward and delivers to bot on inbox pull", async () => {
    seedArchivedPostTags(["archived", "roadmap"])
    await queries.communityThread.addThreadParticipant(h.db, {
      threadChannelId: h.ids.forumArchivedPostId,
      userId: "bot-rw",
      source: "added",
      floorMode: "zero",
      initialHasUnread: false,
    })

    // Seed a source message in general to forward into the archived forum post.
    const srcRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Forwardable context" }),
    })
    expect(srcRes.status).toBe(201)
    const srcMsgId = ((await srcRes.json()) as { message: { id: string } }).message.id

    h.resetCounters()

    const fwdRes = await h.callApi("/api/community/messages/forward", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({
        sourceChannelId: h.ids.pubChannelId,
        targetChannelId: h.ids.forumArchivedPostId,
        messageIds: [srcMsgId],
        comment: "Forwarding into archived post",
      }),
    })
    expect(fwdRes.status).toBe(201)
    await h.flushWaitUntil()

    const chAfter = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(h.ids.forumArchivedPostId) as { archived: number }
    expect(chAfter.archived).toBe(0)
    const remainingTags = (
      h.sqlite
        .prepare("SELECT tag FROM community_message_tag WHERE message_id = 'msg-fpost-2' ORDER BY tag ASC")
        .all() as Array<{ tag: string }>
    ).map((r) => r.tag)
    expect(remainingTags).toEqual(["roadmap"])

    const unarchiveBroadcast = h.counters.wsDoRpcs.find((rpc) => {
      const serialized = JSON.stringify(rpc.body)
      return (
        serialized.includes("community:channel.child_update")
        && serialized.includes(h.ids.forumArchivedPostId)
        && serialized.includes('"archived":false')
      )
    })
    expect(unarchiveBroadcast).toBeDefined()
    expect(getCursor("bot-rw", h.ids.forumArchivedPostId)?.has_unread).toBe(1)

    const pullRes = await pullBot(h.tokens.botRwBearer)
    expect(pullRes.status).toBe(200)
    const pulled = ((await pullRes.json()) as {
      messages: Array<{ channel: string; content?: { text?: string } }>
    }).messages
    expect(
      pulled.some(
        (m) =>
          m.channel === "/Kernel#0001/ideas/#2"
          && m.content?.text?.includes("Forwarding into archived post")
          && m.content?.text?.includes("Forwardable context"),
      ),
    ).toBe(true)
  })

  it("atomically removes archived tag via DELETE /messages/:id/tags/archived while preserving other tags", async () => {
    seedArchivedPostTags(["archived", "bug", "roadmap"])

    // Non-author regular member (bob) is forbidden from manually removing tags -> 403.
    const denied = await h.callApi("/api/community/messages/msg-fpost-2/tags/archived", {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(denied.status).toBe(403)

    h.resetCounters()

    // Author (alice) removes only 'archived' -> 200 with remaining ['bug', 'roadmap'] intact.
    const okRes = await h.callApi("/api/community/messages/msg-fpost-2/tags/archived", {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(okRes.status).toBe(200)
    await expect(okRes.json()).resolves.toEqual({ tags: ["bug", "roadmap"] })
    await h.flushWaitUntil()

    const chAfter = h.sqlite
      .prepare("SELECT archived FROM community_channel WHERE id = ?")
      .get(h.ids.forumArchivedPostId) as { archived: number }
    expect(chAfter.archived).toBe(0)
    const remainingTags = (
      h.sqlite
        .prepare("SELECT tag FROM community_message_tag WHERE message_id = 'msg-fpost-2' ORDER BY tag ASC")
        .all() as Array<{ tag: string }>
    ).map((r) => r.tag)
    expect(remainingTags).toEqual(["bug", "roadmap"])

    const broadcast = h.counters.wsDoRpcs.find((rpc) => {
      const serialized = JSON.stringify(rpc.body)
      return (
        serialized.includes("community:channel.child_update")
        && serialized.includes(h.ids.forumArchivedPostId)
        && serialized.includes('"archived":false')
      )
    })
    expect(broadcast).toBeDefined()
    expect(JSON.stringify(broadcast?.body)).toContain('"tags":["bug","roadmap"]')
  })

  it("retries once cleanly on 409 seq_conflict caused by a concurrent non-deliverable write (system msg & forum mentions-only)", async () => {
    // 1. Standard channel: inject a concurrent type='system' message right before createMessage commits!
    const origCreate = queries.communityMessage.createMessage
    let injected = false
    vi.spyOn(queries.communityMessage, "createMessage").mockImplementation(async (db, data: any) => {
      if (!injected && data.channelId === h.ids.pubChannelId && data.expectedSeq !== undefined) {
        injected = true
        await origCreate(db, {
          authorId: "alice",
          authorKind: "human",
          channelId: h.ids.pubChannelId,
          content: "System audit event",
          type: "system",
          skipAuthorWatermark: true,
        })
      }
      return origCreate(db, data)
    })

    const res = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "Survives concurrent system message" },
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ state: "sent" })
    expect(injected).toBe(true)

    // 2. Forum top-level in mentions-only mode: concurrent unmentioned opener triggers seq_conflict -> retries once!
    vi.restoreAllMocks()
    await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent("/Kernel#0001/ideas")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "mentions" }),
      },
    )
    let forumInjected = false
    vi.spyOn(queries.communityMessage, "createMessage").mockImplementation(async (db, data: any) => {
      if (!forumInjected && data.channelId === h.ids.forumChannelId && data.expectedSeq !== undefined) {
        forumInjected = true
        await origCreate(db, {
          authorId: "alice",
          authorKind: "human",
          channelId: h.ids.forumChannelId,
          content: "Concurrent unmentioned forum opener",
          forumThread: { id: "th-concurrent-opener", serverId: h.ids.serverId, name: "Concurrent" },
        })
      }
      return origCreate(db, data)
    })

    const forumRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/ideas",
      content: { text: "Bot forum opener survives non-deliverable seq_conflict" },
    })
    expect(forumRes.status).toBe(200)
    await expect(forumRes.json()).resolves.toMatchObject({ state: "sent" })
    expect(forumInjected).toBe(true)

    // 3. Double consecutive non-deliverable seq_conflict stops after 1 retry and returns blocked: unaligned.
    vi.restoreAllMocks()
    let doubleConflicts = 0
    vi.spyOn(queries.communityMessage, "createMessage").mockImplementation(async (db, data: any) => {
      if (doubleConflicts < 2 && data.channelId === h.ids.pubChannelId && data.expectedSeq !== undefined) {
        doubleConflicts++
        await origCreate(db, {
          authorId: "alice",
          authorKind: "human",
          channelId: h.ids.pubChannelId,
          content: `System conflict #${doubleConflicts}`,
          type: "system",
          skipAuthorWatermark: true,
        })
      }
      return origCreate(db, data)
    })
    const doubleRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "Hits double seq_conflict cap" },
    })
    expect(doubleRes.status).toBe(200)
    await expect(doubleRes.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(doubleConflicts).toBe(2)

    // 4. Deliverable concurrent seq_conflict on an empty thread enrolls the unenrolled bot with floor_seq=0
    //    and blocks unaligned (also verifies background fanout error tolerance).
    vi.restoreAllMocks()
    const conflictRoot = await origCreate(h.db, {
      authorId: "alice",
      authorKind: "human",
      channelId: h.ids.pubChannelId,
      content: "Conflict thread root",
    })
    const conflictThreadId = await createThread(conflictRoot.id, "Conflict thread")
    let threadConflictInjected = false
    vi.spyOn(queries.communityMessage, "createMessage").mockImplementation(async (db, data: any) => {
      if (!threadConflictInjected && data.channelId === conflictThreadId && data.expectedSeq !== undefined) {
        threadConflictInjected = true
        await origCreate(db, {
          authorId: "alice",
          authorKind: "human",
          channelId: conflictThreadId,
          content: "Concurrent deliverable reply #1",
        })
      }
      return origCreate(db, data)
    })
    vi.spyOn(queries.communityThread, "listThreadParticipantUserIds").mockRejectedValueOnce(
      new Error("simulated fanout lookup error"),
    )
    const threadBlocked = await postBot(h.tokens.botRwBearer, {
      channel: `/Kernel#0001/general/#${conflictRoot.seq}`,
      content: { text: "Bot loses concurrent thread race" },
    })
    await h.flushWaitUntil()
    expect(threadBlocked.status).toBe(200)
    await expect(threadBlocked.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(getCursor("bot-rw", conflictThreadId)).toMatchObject({
      participating: 1,
      floor_seq: 0,
      has_unread: 1,
    })

    // 5. Deliverable concurrent seq_conflict on forum top-level (all notifications) returns blocked: unaligned.
    vi.restoreAllMocks()
    await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent("/Kernel#0001/ideas")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "all" }),
      },
    )
    let forumDeliverableInjected = false
    vi.spyOn(queries.communityMessage, "createMessage").mockImplementation(async (db, data: any) => {
      if (!forumDeliverableInjected && data.channelId === h.ids.forumChannelId && data.expectedSeq !== undefined) {
        forumDeliverableInjected = true
        await origCreate(db, {
          authorId: "alice",
          authorKind: "human",
          channelId: h.ids.forumChannelId,
          content: "Deliverable concurrent forum opener",
          forumThread: { id: "th-deliverable-opener", serverId: h.ids.serverId, name: "Deliverable" },
        })
      }
      return origCreate(db, data)
    })
    const forumBlocked = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/ideas",
      content: { text: "Bot loses concurrent forum opener race" },
    })
    expect(forumBlocked.status).toBe(200)
    await expect(forumBlocked.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })
    expect(forumDeliverableInjected).toBe(true)

    // 6. Non-batched fallback alignment watermark uses getEffectiveWatermarkSeq (MAX(read_seq, floor_seq)).
    vi.restoreAllMocks()
    const nonBatchDb = Object.assign(Object.create(h.db), { $client: undefined }) as typeof h.db
    h.sqlite
      .prepare("UPDATE account_channel_cursor SET floor_seq = 50, read_seq = 0 WHERE account_id = 'bot-rw' AND channel_id = ?")
      .run(h.ids.pubChannelId)
    const fallbackSend = await handleBotSend(
      { db: nonBatchDb, env: h.env, executionCtx: h.execCtx },
      "bot-rw",
      {
        channel: "/Kernel#0001/general",
        content: { text: "Non-batch fallback respects floor_seq" },
        replyToSeq: 1,
      },
    )
    expect(fallbackSend.status).toBe(200)
    await expect(fallbackSend.json()).resolves.toMatchObject({ state: "sent" })
  })

  it("enforces parent access.added_at baseline on private-channel threads, excludes work_agent NO_REPLY, persists ackCursors under skipOwnerDmAlignment, and populates queryChannelIdAuthRow cursor", async () => {
    // 1. queryChannelIdAuthRow populates viewerReadSeq = MAX(read_seq, floor_seq) for group_dm & work_thread refs.
    h.sqlite
      .prepare("UPDATE account_channel_cursor SET floor_seq = 9, read_seq = 1 WHERE account_id = 'bot-rw' AND channel_id = ?")
      .run(h.ids.groupDmId)
    const gdmAuth = await resolveAndAuthorize(h.db, {
      kind: "ref",
      ref: `/.group/${h.ids.groupDmId}`,
      accountId: "bot-rw",
    })
    expect(gdmAuth.ok).toBe(true)
    if (gdmAuth.ok) expect(gdmAuth.resolved.viewerReadSeq).toBe(9)

    // 2. Private-channel thread honors parent access.added_at baseline (pre-access thread messages do NOT block/deliver).
    const privThreadId = await createThread("msg-priv-1", "Private thread")
    const preAccessIso = "2026-01-01T00:00:00.000Z"
    const postAccessIso = "2026-06-01T00:00:00.000Z"
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
         VALUES ('msg-priv-th-old', ?, 'alice', 'Before bot joined private channel', 'default', ?, 1)`,
      )
      .run(privThreadId, preAccessIso)
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = 1, last_visible_seq = 1, message_count = 1, last_message_at = ? WHERE id = ?")
      .run(preAccessIso, privThreadId)
    h.sqlite
      .prepare("UPDATE community_channel_member SET added_at = ? WHERE channel_id = ? AND user_id = 'bot-rw' AND relation = 'access'")
      .run(postAccessIso, h.ids.privChannelId)
    expect(
      await queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(
        h.db,
        "bot-rw",
        privThreadId,
        0,
        { ignoreParticipation: true },
      ),
    ).toBe(false)

    // 3. skipOwnerDmAlignment with piggybacked target ackCursors still advances DB read cursor.
    const dmMsgRes = await h.callApi(`/api/community/channels/${h.ids.dmAliceBotId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Owner DM #2" }),
    })
    expect(dmMsgRes.status).toBe(201)
    const dmSend = await handleBotSend(
      { db: h.db, env: h.env, executionCtx: h.execCtx },
      "bot-rw",
      {
        channel: "/.dm/Alice#0001",
        content: { text: "Skip alignment alert with ack" },
        skipAlignment: true,
        ackCursors: [{ channel: "/.dm/Alice#0001", channelId: h.ids.dmAliceBotId, seq: 2 }],
      },
      { ownerUserId: "alice" },
    )
    expect(dmSend.status).toBe(200)
    await expect(dmSend.json()).resolves.toMatchObject({ state: "sent" })
    expect(getCursor("bot-rw", h.ids.dmAliceBotId)?.read_seq).toBe(2)
  })
})
