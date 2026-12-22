import {
  buildDecisionCardEmbed,
  DECISION_CARD_MESSAGE_TYPE,
  resolveEffectiveNotificationLevelWithSource,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Messaging Kernel V2 black-box: 7-Tier Notification Precedence & Policy Parity", () => {
  let h: KernelHarness

  beforeEach(async () => {
    h = await createKernelHarness()
  })

  afterEach(async () => {
    await h.close()
  })

  it("enforces exact 7-tier notification precedence: user_channel > user_parent > user_server > channel_default > parent_default > server_default > cap_default", () => {
    expect(resolveEffectiveNotificationLevelWithSource({})).toEqual({ level: "all", source: "default" })
    expect(resolveEffectiveNotificationLevelWithSource({ serverDefaultLevel: "nothing" })).toEqual({
      level: "nothing",
      source: "server_default",
    })
    expect(
      resolveEffectiveNotificationLevelWithSource({
        serverDefaultLevel: "nothing",
        parentDefaultLevel: "mentions",
      }),
    ).toEqual({ level: "mentions", source: "parent_default" })
    expect(
      resolveEffectiveNotificationLevelWithSource({
        serverDefaultLevel: "nothing",
        parentDefaultLevel: "mentions",
        channelDefaultLevel: "all",
      }),
    ).toEqual({ level: "all", source: "channel_default" })
    expect(
      resolveEffectiveNotificationLevelWithSource({
        serverDefaultLevel: "all",
        parentDefaultLevel: "all",
        channelDefaultLevel: "all",
        userServerLevel: "nothing",
      }),
    ).toEqual({ level: "nothing", source: "user_server" })
    expect(
      resolveEffectiveNotificationLevelWithSource({
        serverDefaultLevel: "all",
        parentDefaultLevel: "all",
        channelDefaultLevel: "all",
        userServerLevel: "nothing",
        userParentLevel: "mentions",
      }),
    ).toEqual({ level: "mentions", source: "user_parent" })
    expect(
      resolveEffectiveNotificationLevelWithSource({
        serverDefaultLevel: "all",
        parentDefaultLevel: "all",
        channelDefaultLevel: "all",
        userServerLevel: "nothing",
        userParentLevel: "mentions",
        userChannelLevel: "all",
      }),
    ).toEqual({ level: "all", source: "user_channel" })
  })

  it("enforces user_server > channel_default in real D1 wake eligibility and human attention", async () => {
    // channel_default = 'all', user_server = 'nothing' for bob -> user_server MUST win over channel_default!
    h.sqlite
      .prepare("UPDATE community_channel SET default_notification_level = 'all' WHERE id = ?")
      .run(h.ids.pubChannelId)

    const setServerRes = await h.callApi(`/api/community/users/me/notifications/server/${h.ids.serverId}`, {
      method: "PUT",
      headers: h.humanHeaders(h.tokens.bobCookie),
      body: JSON.stringify({ level: "nothing" }),
    })
    expect(setServerRes.status).toBe(200)

    const setBotServerRes = await h.callApi(
      `/api/community/users/me/notifications/server/resolve?server=${encodeURIComponent("Kernel#0001")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "nothing" }),
      },
    )
    expect(setBotServerRes.status).toBe(200)

    const post = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Unmentioned message under channel_default=all vs user_server=nothing" }),
    })
    expect(post.status).toBe(201)
    const msgId = ((await post.json()) as { message: { id: string } }).message.id

    // Bot & Human with user_server='nothing' MUST NOT be allowed despite channel_default='all'
    const elig = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bot-rw", "bob"],
      msgId,
    )
    const botState = elig.get("bot-rw")
    expect(botState?.currentLevel).toBe("nothing")
    expect(
      queries.communityNotificationSetting.policyAllows(botState!.currentLevel, botState!.hasAttention),
    ).toBe(false)

    // Human with user_server='nothing' gets passiveUnread (no active unreadCount / no push)
    const attentionRes = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(attentionRes.status).toBe(200)
    const attention = (await attentionRes.json()) as {
      scopes: Array<{ channelId: string; unreadCount: number; passiveUnread?: boolean }>
    }
    const pubScope = attention.scopes.find((s) => s.channelId === h.ids.pubChannelId)
    expect(pubScope).toBeDefined()
    expect(pubScope?.unreadCount ?? 0).toBe(0)
    expect(pubScope?.passiveUnread).toBe(true)

    const bobState = elig.get("bob")
    expect(bobState?.currentLevel).toBe("nothing")
    expect(
      queries.communityNotificationSetting.policyAllows(bobState!.currentLevel, bobState!.hasAttention),
    ).toBe(false)
  })

  it("PR #1929: bot following a channel does NOT escalate 'mentions' policy to 'all'", async () => {
    // Put ch-pub into mentions-only mode for bot-rw AND mark+follow a message in ch-pub
    const setLevel = await h.callApi(
      `/api/community/users/me/notifications/channel/resolve?ref=${encodeURIComponent("/Kernel#0001/general")}`,
      {
        method: "PUT",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ level: "mentions" }),
      },
    )
    expect(setLevel.status).toBe(200)

    const markRes = await h.callApi("/api/community/messages/resolve/properties", {
      method: "PUT",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        seq: 1,
        property: { type: "mark", value: true, follow: true },
      }),
    })
    expect(markRes.status).toBe(200)

    // Unmentioned message must NOT wake or deliver to bot-rw despite following=1
    const unmentionedPost = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Chatter without mention while bot follows" }),
    })
    expect(unmentionedPost.status).toBe(201)
    const unmentionedId = ((await unmentionedPost.json()) as { message: { id: string } }).message.id

    const eligUnmentioned = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bot-rw"],
      unmentionedId,
    )
    expect(eligUnmentioned.get("bot-rw")?.currentLevel).toBe("mentions")
    expect(
      queries.communityNotificationSetting.policyAllows(
        eligUnmentioned.get("bot-rw")!.currentLevel,
        eligUnmentioned.get("bot-rw")!.hasAttention,
      ),
    ).toBe(false)

    const pullBefore = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 20 }),
    })
    expect(pullBefore.status).toBe(200)
    const pullBeforeBody = (await pullBefore.json()) as { messages: Array<{ id?: string; content?: { text?: string } }> }
    expect(pullBeforeBody.messages.some((m) => m.content?.text?.includes("Chatter without mention"))).toBe(false)

    // Explicit @BotRW#1001 mention DOES wake & deliver to bot-rw
    const mentionedPost = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Hey @BotRW#1001 check this" }),
    })
    expect(mentionedPost.status).toBe(201)
    const mentionedId = ((await mentionedPost.json()) as { message: { id: string } }).message.id

    const eligMentioned = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bot-rw"],
      mentionedId,
    )
    expect(eligMentioned.get("bot-rw")?.hasAttention).toBe(true)
    expect(
      queries.communityNotificationSetting.policyAllows(
        eligMentioned.get("bot-rw")!.currentLevel,
        eligMentioned.get("bot-rw")!.hasAttention,
      ),
    ).toBe(true)

    const pullAfter = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 20 }),
    })
    expect(pullAfter.status).toBe(200)
    const pullAfterBody = (await pullAfter.json()) as { messages: Array<{ content?: { text?: string } }> }
    expect(pullAfterBody.messages.some((m) => m.content?.text?.includes("Hey @BotRW#1001"))).toBe(true)
  })

  it("archived forum posts are suppressed from human attention", async () => {
    const nowIso = new Date().toISOString()
    h.sqlite
      .prepare(
        `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-arch-bob', ?, 'bob', 'notify', 'spoke', ?, 1)`,
      )
      .run(h.ids.forumArchivedPostId, nowIso)
    h.sqlite
      .prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
         VALUES ('msg-arch-2', ?, 'alice', 'Late archived message', 'default', ?, 2)`,
      )
      .run(h.ids.forumArchivedPostId, nowIso)
    h.sqlite
      .prepare("UPDATE community_channel SET last_seq = 2, last_visible_seq = 2, message_count = 2, last_message_at = ? WHERE id = ?")
      .run(nowIso, h.ids.forumArchivedPostId)

    const bobAttention = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(bobAttention.status).toBe(200)
    const bobBody = (await bobAttention.json()) as { scopes: Array<{ channelId: string }> }
    expect(bobBody.scopes.some((s) => s.channelId === h.ids.forumArchivedPostId)).toBe(false)
  })

  it("hideMyBots & unattendedPrivate: bob's hidden bot is masked from alice and denied access on unattended private channel", async () => {
    // bob has hide_my_bots = 1 on srv-kernel -> alice sees bot-hidden uniformly masked (isBot omitted, while visible bot-rw exposes isBot=true)
    const membersRes = await h.callApi(`/api/community/servers/${h.ids.serverId}/members`, {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(membersRes.status).toBe(200)
    const membersBody = (await membersRes.json()) as { members: Array<{ userId: string; isBot?: boolean }> }
    const hiddenMember = membersBody.members.find((m) => m.userId === "bot-hidden")
    const visibleBot = membersBody.members.find((m) => m.userId === "bot-rw")
    expect(hiddenMember).toBeDefined()
    expect(hiddenMember?.isBot).toBeUndefined()
    expect(visibleBot?.isBot).toBe(true)

    // Remove bob (owner of bot-hidden) from ch-priv, while giving bot-hidden direct access -> unattendedPrivate must block readability & wake!
    h.sqlite
      .prepare("DELETE FROM community_channel_member WHERE channel_id = ? AND user_id = 'bob'")
      .run(h.ids.privChannelId)
    h.sqlite
      .prepare(
        `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-priv-bot-hidden', ?, 'bot-hidden', 'access', 'added', ?, 0)`,
      )
      .run(h.ids.privChannelId, new Date(Date.now() - 60_000).toISOString())

    const privPost = await h.callApi(`/api/community/channels/${h.ids.privChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Private note mentioning @BotHidden#1004" }),
    })
    expect(privPost.status).toBe(201)
    const privMsgId = ((await privPost.json()) as { message: { id: string } }).message.id
    const elig = await queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      h.db,
      ["bot-hidden"],
      privMsgId,
    )
    expect(elig.get("bot-hidden")?.isReadable).toBe(false)
  })

  it("community_question_todo persists past mark-all-read and clears only on direct reply or explicit dismiss", async () => {
    const decisionEmbed = buildDecisionCardEmbed(
      {
        summary: "Approve release?",
        questions: [{ id: "q1", question: "Ship now?", options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
      },
      [{ userId: "bob", handle: "Bob#0002" }],
    )
    const created = await queries.communityMessage.createMessage(h.db, {
      authorId: "alice",
      authorKind: "human",
      channelId: h.ids.pubChannelId,
      content: "Approve release? @Bob#0002",
      type: DECISION_CARD_MESSAGE_TYPE,
      embeds: JSON.stringify([decisionEmbed]),
      mentions: [{ userId: "bob", kind: "mention" }],
      questionAssigneeUserIds: ["bob"],
    })

    // Bob marks ALL server channels & DMs read
    const readAll = await h.callApi("/api/community/users/me/inbox/unreads/read-all", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(readAll.status).toBe(200)
    const readAllDms = await h.callApi("/api/community/users/me/inbox/dms/read-all", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(readAllDms.status).toBe(200)

    // Todo MUST still persist in Bob's attention!
    const attAfterReadAll = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(attAfterReadAll.status).toBe(200)
    const attBody1 = (await attAfterReadAll.json()) as {
      items: Array<{ kind: string; messageId: string }>
    }
    expect(attBody1.items.some((i) => i.kind === "question" && i.messageId === created.id)).toBe(true)

    // Dismissing the todo clears it
    const dismissRes = await h.callApi(`/api/community/users/me/inbox/todos/${created.id}`, {
      method: "DELETE",
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    expect(dismissRes.status).toBe(200)

    const attAfterDismiss = await h.callApi("/api/community/users/me/attention", {
      headers: h.humanHeaders(h.tokens.bobCookie),
    })
    const attBody2 = (await attAfterDismiss.json()) as {
      items: Array<{ kind: string; messageId: string }>
    }
    expect(attBody2.items.some((i) => i.kind === "question" && i.messageId === created.id)).toBe(false)
  })
})
