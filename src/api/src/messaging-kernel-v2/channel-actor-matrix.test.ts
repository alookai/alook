import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { queries } from "@alook/shared/db"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Messaging Kernel V2 black-box: All Channel Types × Actors matrix", () => {
  let h: KernelHarness

  beforeAll(async () => {
    h = await createKernelHarness()
  })

  beforeEach(async () => {
    await h.flushWaitUntil()
    h.resetCounters()
  })

  afterAll(async () => {
    await h.close()
  })

  it("public server text channel: Human & Bot write/read, Outsider rejected", async () => {
    const humanPost = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "public human msg" }),
    })
    expect(humanPost.status).toBe(201)
    const humanBody = (await humanPost.json()) as { message: { id: string; seq: number } }
    expect(humanBody.message.seq).toBe(2)

    // Ack seq 2 for bot-rw so alignment passes cleanly
    await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: "/Kernel#0001/general", channelId: h.ids.pubChannelId, seq: 2 }],
      }),
    })

    const botPost = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "public bot msg" } }),
    })
    expect(botPost.status).toBe(200)
    const botBody = (await botPost.json()) as { state: string; message: { id: string } }
    expect(botBody.state).toBe("sent")

    const outsiderRead = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      headers: h.humanHeaders(h.tokens.outsiderCookie),
    })
    expect([403, 404]).toContain(outsiderRead.status)

    const outsiderPost = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.outsiderCookie),
      body: JSON.stringify({ content: "intruder" }),
    })
    expect([403, 404]).toContain(outsiderPost.status)
  })

  it("private server text channel: added Human/Bot succeed, uninvited Bot & Outsider denied", async () => {
    const humanPost = await h.callApi(`/api/community/channels/${h.ids.privChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "private human msg" }),
    })
    expect(humanPost.status).toBe(201)

    await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: "/Kernel#0001/secret", channelId: h.ids.privChannelId, seq: 2 }],
      }),
    })

    const botPost = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/secret", content: { text: "private bot msg" } }),
    })
    expect(botPost.status).toBe(200)
    expect(((await botPost.json()) as { state: string }).state).toBe("sent")

    const uninvitedBotPost = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRoBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/secret", content: { text: "nope" } }),
    })
    expect([403, 404]).toContain(uninvitedBotPost.status)

    const outsiderRead = await h.callApi(`/api/community/channels/${h.ids.privChannelId}/messages`, {
      headers: h.humanHeaders(h.tokens.outsiderCookie),
    })
    expect([403, 404]).toContain(outsiderRead.status)
  })

  it("read-only bot channel (!canWrite): Human writes, Bot reads (200) but cannot write (403), notification policy remains decoupled from write perm, and perm_none blocks read", async () => {
    const botRead = await h.callApi(
      `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/Kernel#0001/announcements")}&limit=10`,
      { headers: { authorization: `Bearer ${h.tokens.botRoBearer}` } },
    )
    expect(botRead.status).toBe(200)

    const botWrite = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRoBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/announcements", content: { text: "blocked write" } }),
    })
    expect(botWrite.status).toBe(403)

    // On origin/main (see community-channel-permissions.test.ts:544), read-only channel permission
    // is explicitly decoupled from notification level: bot-ro keeps its configured level ('all'),
    // while an explicit 'none' permission override marks bot-co unreadable.
    await queries.communityChannel.setChannelPermissionOverride(h.db, {
      channelId: h.ids.roChannelId,
      userId: "bot-co",
      permission: "none",
      addedBy: "alice",
      targetIsBot: true,
    })

    const unmentioned = await h.callApi(`/api/community/channels/${h.ids.roChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Broadcast without mention" }),
    })
    expect(unmentioned.status).toBe(201)
    const unmentionedId = ((await unmentioned.json()) as { message: { id: string } }).message.id
    const elig = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bot-ro", "bot-co"],
      unmentionedId,
    )
    expect(elig.get("bot-ro")).toMatchObject({ isReadable: true, currentLevel: "all" })
    expect(elig.get("bot-co")?.isReadable).toBe(false)
  })

  it("forum + forum post + side thread: Human & Bot create forum posts and reply in threads", async () => {
    const humanForumPost = await h.callApi(`/api/community/channels/${h.ids.forumChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "New forum topic from human" }),
    })
    expect(humanForumPost.status).toBe(201)
    const forumBody = (await humanForumPost.json()) as { threadId?: string; message: { seq: number } }
    expect(forumBody.threadId).toBeTruthy()

    const botForumReply = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: `/Kernel#0001/ideas/#${forumBody.message.seq}`,
        content: { text: "Bot reply inside new forum post" },
      }),
    })
    expect(botForumReply.status).toBe(200)
    expect(((await botForumReply.json()) as { state: string }).state).toBe("sent")

    const humanSideReply = await h.callApi(`/api/community/channels/${h.ids.sideThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Human side thread reply" }),
    })
    expect(humanSideReply.status).toBe(201)

    await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: "/Kernel#0001/general/#1", channelId: h.ids.sideThreadId, seq: 2 }],
      }),
    })

    const botSideReply = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general/#1",
        content: { text: "Bot side thread reply" },
      }),
    })
    expect(botSideReply.status).toBe(200)
    expect(((await botSideReply.json()) as { state: string }).state).toBe("sent")
  })

  it("1:1 DM, group DM, and group DM side thread: participants write/read, outsider blocked", async () => {
    const dmRes = await h.callApi(`/api/community/channels/${h.ids.dmAbId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "Hey Alice in 1:1 DM" }),
    })
    expect(dmRes.status).toBe(201)

    const botDmRes = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/.dm/Alice#0001", content: { text: "Bot DM reply" } }),
    })
    expect(botDmRes.status).toBe(200)
    expect(((await botDmRes.json()) as { state: string }).state).toBe("sent")

    const gdmHuman = await h.callApi(`/api/community/channels/${h.ids.groupDmId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "Group DM message from Bob" }),
    })
    expect(gdmHuman.status).toBe(201)

    await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: `/.group/${h.ids.groupDmId}`, channelId: h.ids.groupDmId, seq: 2 }],
      }),
    })

    const gdmBot = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: `/.group/${h.ids.groupDmId}`, content: { text: "Group DM reply from bot" } }),
    })
    expect(gdmBot.status).toBe(200)
    expect(((await gdmBot.json()) as { state: string }).state).toBe("sent")

    const gdmThreadHuman = await h.callApi(`/api/community/channels/${h.ids.groupDmThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Group DM side-thread message" }),
    })
    expect(gdmThreadHuman.status).toBe(201)

    await h.callApi("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        cursors: [{ channel: `/.group/${h.ids.groupDmId}/#1`, channelId: h.ids.groupDmThreadId, seq: 2 }],
      }),
    })

    const gdmThreadBot = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: `/.group/${h.ids.groupDmId}/#1`,
        content: { text: "Group DM side-thread bot reply" },
      }),
    })
    expect(gdmThreadBot.status).toBe(200)
    expect(((await gdmThreadBot.json()) as { state: string }).state).toBe("sent")

    const outsiderGdm = await h.callApi(`/api/community/channels/${h.ids.groupDmId}/messages`, {
      headers: h.humanHeaders(h.tokens.outsiderCookie),
    })
    expect([403, 404]).toContain(outsiderGdm.status)
  })

  it("WorkThread: human direct /messages rejected (400), work_thread_machine self-send rejected (403) while owner-proxy server send succeeds (200)", async () => {
    const humanDirect = await h.callApi(`/api/community/channels/${h.ids.workThreadId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "should use /api/work/threads/:id/send" }),
    })
    expect(humanDirect.status).toBe(400)

    const selfMachineSend = await h.callApi(`/api/community/channels/${h.ids.workThreadId}/messages`, {
      method: "POST",
      headers: h.workMachineHeaders(h.ids.workThreadId),
      body: JSON.stringify({ channel: `/.work/${h.ids.workThreadId}`, content: { text: "loop" } }),
    })
    expect(selfMachineSend.status).toBe(403)
    const selfErr = (await selfMachineSend.json()) as { code?: string }
    expect(selfErr.code).toBe("work_thread_send_forbidden")

    const proxyServerSend = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.workMachineHeaders(h.ids.workThreadId),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "Owner-proxy work message" } }),
    })
    expect(proxyServerSend.status).toBe(200)
    const proxyBody = (await proxyServerSend.json()) as { state: string }
    expect(proxyBody.state).toBe("sent")
  })

  it("large public server channel (>50 members): delivers to online readable humans with exact active/passive UNREAD_BUMP, blocks perm_none (online & push), and keeps offline push intact", async () => {
    const oldIso = new Date(Date.now() - 3_600_000).toISOString()
    const insertUser = h.sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, 0, NULL, NULL)`,
    )
    const insertSm = h.sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES (?, ?, ?, 'member', ?)`,
    )
    const insertCm = h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, ?, ?, 'admin', ?)`,
    )
    const insertPush = h.sqlite.prepare(
      `INSERT INTO community_push_device (id, user_id, installation_id, platform, provider_environment, provider_token_encrypted, provider_token_hash, last_seen_at, disabled_at, created_at, updated_at)
       VALUES (?, ?, ?, 'ios', 'production', 'enc', ?, ?, NULL, ?, ?)`,
    )

    // Seed 65 extra server members to cross the >50 large-public-channel threshold.
    insertSm.run("sm-carol", h.ids.serverId, "carol", oldIso)
    const specialUsers = ["u-mentions-online", "u-perm-none-online", "u-perm-none-push", "u-offline-push"]
    for (const [idx, uid] of specialUsers.entries()) {
      insertUser.run(uid, `Spec${idx}`, `${uid}@test.local`, oldIso, oldIso, String(3000 + idx))
      insertSm.run(`sm-${uid}`, h.ids.serverId, uid, oldIso)
    }
    for (let i = 0; i < 61; i += 1) {
      const uid = `u-bulk-${i}`
      insertUser.run(uid, `Bulk${i}`, `${uid}@test.local`, oldIso, oldIso, String(4000 + i))
      insertSm.run(`sm-${uid}`, h.ids.serverId, uid, oldIso)
    }

    // Channel policies:
    // - bob: default 'all' (online) -> active UNREAD_BUMP + MESSAGE_CREATE
    // - carol: explicit 'nothing' (online) -> passive UNREAD_BUMP + MESSAGE_CREATE
    // - u-mentions-online: explicit 'mentions' (online) -> passive UNREAD_BUMP + MESSAGE_CREATE
    // - u-perm-none-online: perm_none (online!) -> ZERO MESSAGE_CREATE, ZERO UNREAD_BUMP
    // - u-perm-none-push: perm_none (offline + push device!) -> ZERO WS, ZERO push
    // - u-offline-push: default 'all' (offline + push device) -> ZERO WS, YES push in TASK_QUEUE
    h.sqlite.prepare(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES ('ns-carol-mute', 'carol', NULL, ?, 'nothing'),
              ('ns-mentions-only', 'u-mentions-online', NULL, ?, 'mentions')`,
    ).run(h.ids.pubChannelId, h.ids.pubChannelId)
    insertCm.run("cm-pn-online", h.ids.pubChannelId, "u-perm-none-online", "perm_none", oldIso)
    insertCm.run("cm-pn-push", h.ids.pubChannelId, "u-perm-none-push", "perm_none", oldIso)
    insertPush.run("cpd-pn", "u-perm-none-push", "inst-pn", "a".repeat(64), oldIso, oldIso, oldIso)
    insertPush.run("cpd-off", "u-offline-push", "inst-off", "b".repeat(64), oldIso, oldIso, oldIso)

    h.setOnlineServerUsers(["alice", "bob", "carol", "u-mentions-online", "u-perm-none-online", "outsider"])
    h.resetCounters()

    const sendRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Hello large public channel!" }),
    })
    expect(sendRes.status).toBe(201)
    await h.flushWaitUntil()

    const presenceRpcs = h.counters.wsDoRpcs.filter((r) => r.path === "/presence/server")
    expect(presenceRpcs).toHaveLength(1)

    const deliveryRpcs = h.counters.wsDoRpcs.filter((r) => r.path.includes("/broadcast/community/message-delivery"))
    expect(deliveryRpcs).toHaveLength(1)
    const deliveryBody = deliveryRpcs[0]!.body as {
      contentUserIds: string[]
      unreadPlainUserIds: string[]
      unreadMentionUserIds: string[]
      unreadPassiveUserIds?: string[]
      mentionUserIds: string[]
    }

    // 1. Online readable humans receive MESSAGE_CREATE; offline & perm_none do NOT.
    expect(deliveryBody.contentUserIds).toEqual(
      expect.arrayContaining(["alice", "bob", "carol", "u-mentions-online"]),
    )
    expect(deliveryBody.contentUserIds).not.toContain("u-perm-none-online")
    expect(deliveryBody.contentUserIds).not.toContain("u-perm-none-push")
    expect(deliveryBody.contentUserIds).not.toContain("outsider")
    expect(deliveryBody.contentUserIds).not.toContain("u-offline-push")
    expect(deliveryBody.contentUserIds).not.toContain("u-bulk-0")

    // 2. Exact active vs passive UNREAD_BUMP policy.
    expect(deliveryBody.unreadPlainUserIds).toContain("bob")
    expect(deliveryBody.unreadPlainUserIds).not.toContain("carol")
    expect(deliveryBody.unreadPlainUserIds).not.toContain("u-mentions-online")
    expect(deliveryBody.unreadPlainUserIds).not.toContain("u-perm-none-online")
    expect(deliveryBody.unreadPlainUserIds).not.toContain("u-perm-none-push")
    expect(deliveryBody.unreadPassiveUserIds ?? []).toEqual(
      expect.arrayContaining(["carol", "u-mentions-online"]),
    )
    expect(deliveryBody.unreadPassiveUserIds ?? []).not.toContain("bob")
    expect(deliveryBody.unreadPassiveUserIds ?? []).not.toContain("u-perm-none-online")

    // 3. Offline readable push user receives mobile push task; perm_none push user receives ZERO push.
    const pushUserIds = h.counters.queueBatches
      .flat()
      .map((item) => (item as { body?: { kind?: string; userId?: string } }).body)
      .filter((body) => body?.kind === "mobile-push")
      .map((body) => body!.userId)
    expect(pushUserIds).toContain("u-offline-push")
    expect(pushUserIds).not.toContain("u-perm-none-push")
    expect(pushUserIds).not.toContain("u-perm-none-online")

    // [P1-2] Regression: @mentioned member NOT in room:server:<id> still receives real-time MESSAGE_CREATE + UNREAD_BUMP
    h.setOnlineServerUsers(["alice", "bob"])
    h.resetCounters()
    const mentionRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Paging @Spec0#3000 in large channel" }),
    })
    expect(mentionRes.status).toBe(201)
    await h.flushWaitUntil()
    const mentionDelivery = h.counters.wsDoRpcs.find((r) => r.path.includes("/broadcast/community/message-delivery"))
    const mentionBody = mentionDelivery?.body as { contentUserIds: string[]; unreadMentionUserIds: string[] }
    expect(mentionBody.contentUserIds).toContain("u-mentions-online")
    expect(mentionBody.unreadMentionUserIds).toContain("u-mentions-online")

    // [P0-2] Black-box API regression: read-all does NOT subscribe user to unjoined public threads
    const unjoinedThreadRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Root for unjoined thread" }),
    })
    expect(unjoinedThreadRes.status).toBe(201)
    const rootMsg = (await unjoinedThreadRes.json()) as { message: { id: string } }
    const threadCreateRes = await h.callApi("/api/community/channels", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ type: "thread", messageId: rootMsg.message.id, name: "Unjoined Thread" }),
    })
    expect(threadCreateRes.status).toBe(201)
    const unjoinedThread = (await threadCreateRes.json()) as { id: string }
    await h.callApi(`/api/community/channels/${unjoinedThread.id}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Inside unjoined thread" }),
    })
    const readAllRes = await h.callApi("/api/community/users/me/inbox/unreads/read-all", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(readAllRes.status).toBe(200)
    const bobUnjoinedRow = h.sqlite
      .prepare("SELECT participating FROM account_channel_cursor WHERE account_id = 'bob' AND channel_id = ?")
      .get(unjoinedThread.id) as { participating: number } | undefined
    expect(bobUnjoinedRow?.participating ?? 0).toBe(0)
  })

  it("enforces group_dm side-thread PATCH canManage strictly to the human group_dm creator", async () => {
    // Bob creates a side thread inside Alice's group_dm (h.ids.groupDmId, owned by Alice)
    const rootRes = await h.callApi(`/api/community/channels/${h.ids.groupDmId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ content: "Group DM opener for PATCH test" }),
    })
    expect(rootRes.status).toBe(201)
    const rootMsg = (await rootRes.json()) as { message: { id: string } }
    const sideThreadRes = await h.callApi("/api/community/channels", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ type: "thread", messageId: rootMsg.message.id, name: "Bob Side Thread" }),
    })
    expect(sideThreadRes.status).toBe(201)
    const sideThread = (await sideThreadRes.json()) as { id: string }

    // Non-owner member (even thread creator Bob) gets 403
    const bobPatch = await h.callApi(`/api/community/channels/${sideThread.id}`, {
      method: "PATCH",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ name: "Hijacked" }),
    })
    expect(bobPatch.status).toBe(403)

    // Bot gets 403
    const botPatch = await h.callApi(`/api/community/channels/${sideThread.id}`, {
      method: "PATCH",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ name: "Bot Rename" }),
    })
    expect(botPatch.status).toBe(403)

    // Group DM human owner Alice gets 200
    const alicePatch = await h.callApi(`/api/community/channels/${sideThread.id}`, {
      method: "PATCH",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ name: "Owner Renamed" }),
    })
    expect(alicePatch.status).toBe(200)
  })
})
