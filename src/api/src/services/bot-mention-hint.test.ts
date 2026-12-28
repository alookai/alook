import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"
import { formatUnreachableMentionHint, resolveBotSendMentionHint } from "./bot-mention-hint"
import { createCommunityMessage } from "./message-create"

describe("bot unreachable-mention hint on message send", () => {
  let h: KernelHarness
  let writeDataPoint: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    h = await createKernelHarness()
    writeDataPoint = vi.fn()
    ;(h.env as unknown as { ANALYTICS?: AnalyticsEngineDataset }).ANALYTICS = {
      writeDataPoint,
    } as unknown as AnalyticsEngineDataset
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

  const postHuman = (cookie: string, channelId: string, body: Record<string, unknown>) =>
    h.callApi(`/api/community/channels/${channelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(cookie),
      body: JSON.stringify(body),
    })

  const mentionHintEvents = () =>
    writeDataPoint.mock.calls
      .map((call) => call[0] as { blobs: string[]; doubles: number[] })
      .filter((dp) => dp.blobs[1] === "message.mention_hint")

  it("warns on private-channel non-member mention with 0 extra lookups and emits WAE", async () => {
    const knownHandlesSpy = vi.spyOn(queries.communityMember, "findActorKnownUsersByHandles")

    const res = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Looping in @BotRO#1002 on this secret update." },
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { state: string; message: { seq: string }; hint?: string }
    expect(json.state).toBe("sent")
    expect(json.message.seq).toBe("#2")
    expect(json.hint).toBe("@BotRO#1002 is not in this channel and cannot see your message.")
    expect(knownHandlesSpy).not.toHaveBeenCalled()

    const events = mentionHintEvents()
    expect(events).toHaveLength(1)
    expect(events[0]!.blobs[0]).toBe("operation")
    expect(events[0]!.blobs[2]).toBe("alice")
    expect(events[0]!.blobs[6]).toBe("bot_send")
    expect(events[0]!.blobs[7]).toBe("channel")
    expect(events[0]!.doubles[1]).toBe(1)

    await h.flushWaitUntil()
  })

  it("checks the parent channel for side threads and forum posts under private channels", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()

    // Seed a side thread under private /Kernel#0001/secret (#1 -> ch-priv-thread).
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-priv-thread', 'srv-kernel', NULL, 'Secret thread', 'thread', '', 0, 'ch-priv', 'alice',
        1, 0, 'msg-priv-1', ?, ?, 'everyone', 'write', 1, 1
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
       VALUES ('msg-priv-th-1', 'ch-priv-thread', 'alice', 'Thread opener', 'default', ?, 1)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `INSERT INTO account_channel_cursor (
        account_id, channel_id, participating, floor_seq, read_seq,
        read_message_id, read_at, has_unread, updated_rev
      ) VALUES ('bot-rw', 'ch-priv-thread', 1, 0, 1, 'msg-priv-th-1', ?, 0, 0)`,
    ).run(oldIso)

    // Seed a private forum + forum post under cat-priv (members: alice, bot-rw).
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-priv-forum', 'srv-kernel', 'cat-priv', 'priv-ideas', 'forum', '', 4, NULL, 'alice',
        1, 0, NULL, ?, ?, 'everyone', 'write', 1, 1
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-pf-alice', 'ch-priv-forum', 'alice', 'access', 'added', ?, 0),
              ('cm-pf-bot-rw', 'ch-priv-forum', 'bot-rw', 'access', 'added', ?, 0)`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
       VALUES ('msg-pf-1', 'ch-priv-forum', 'alice', 'Private post', 'default', ?, 1)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-priv-fpost', 'srv-kernel', NULL, 'Private post', 'thread', '', 0, 'ch-priv-forum', 'alice',
        1, 0, 'msg-pf-1', ?, ?, 'everyone', 'write', 1, 1
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
       VALUES ('msg-pfp-1', 'ch-priv-fpost', 'alice', 'Post body', 'default', ?, 1)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `INSERT INTO account_channel_cursor (
        account_id, channel_id, participating, floor_seq, read_seq,
        read_message_id, read_at, has_unread, updated_rev
      ) VALUES ('bot-rw', 'ch-priv-forum', 0, 0, 1, 'msg-pf-1', ?, 0, 0),
               ('bot-rw', 'ch-priv-fpost', 1, 0, 1, 'msg-pfp-1', ?, 0, 0)`,
    ).run(oldIso, oldIso)

    // 1. Side thread under private channel: parent-channel member Bob (not yet in thread) -> NO hint.
    const sideMemberRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret/#1",
      content: { text: "@Bob#0002 please review this side thread." },
    })
    expect(sideMemberRes.status).toBe(200)
    expect(((await sideMemberRes.json()) as { hint?: string }).hint).toBeUndefined()

    // 2. Side thread under private channel: BotRO (not in parent channel) -> hint!
    const sideMissingRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret/#1",
      content: { text: "@BotRO#1002 please check this thread." },
    })
    expect(sideMissingRes.status).toBe(200)
    expect(((await sideMissingRes.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in the parent channel and cannot see your message.",
    )

    // 3. Forum post under private forum: Bob (not in parent private forum) -> hint!
    const forumPostMissingRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/priv-ideas/#1",
      content: { text: "@Bob#0002 thoughts on this forum post?" },
    })
    expect(forumPostMissingRes.status).toBe(200)
    expect(((await forumPostMissingRes.json()) as { hint?: string }).hint).toBe(
      "@Bob#0002 is not in the parent channel and cannot see your message.",
    )

    // 4. Opening a new forum post in private forum mentioning Bob -> hint!
    const forumOpenRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/priv-ideas",
      content: { text: "New private proposal for @Bob#0002" },
    })
    expect(forumOpenRes.status).toBe(200)
    const forumOpenJson = (await forumOpenRes.json()) as { state: string; threadId?: string; hint?: string }
    expect(forumOpenJson.state).toBe("sent")
    expect(forumOpenJson.threadId).toBeTruthy()
    expect(forumOpenJson.hint).toBe("@Bob#0002 is not in this channel and cannot see your message.")

    await h.flushWaitUntil()
  })

  it("dedupes unreachable mentions, keeps reachable ones, and ignores fake/code/@everyone/stranger", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()
    h.sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
       VALUES ('srv-other', 'Other', '0002', 'Second server', 'carol', ?)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES ('sm-o-carol', 'srv-other', 'carol', 'owner', ?),
              ('sm-o-bot-rw', 'srv-other', 'bot-rw', 'member', ?)`,
    ).run(oldIso, oldIso)

    const res = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: {
        text:
          "Hi @Bob#0002 @BotRW#1001 @botro#1002 @BotRO#1002 @BotCo#1003 "
          + "@Carol#0003 @Nobody#9999 @Outsider#0099 `@BotHidden#1004` @everyone",
      },
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @BotCo#1003, @Carol#0003 are not in this channel and cannot see your message.",
    )

    const msgRow = h.sqlite
      .prepare("SELECT id FROM community_message WHERE channel_id = 'ch-priv' AND seq = 2")
      .get() as { id: string }
    const mentionedUserIds = (
      h.sqlite
        .prepare("SELECT user_id FROM community_mention WHERE message_id = ?")
        .all(msgRow.id) as Array<{ user_id: string }>
    ).map((r) => r.user_id)
    expect(mentionedUserIds).toEqual(["bob"])

    const cleanRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Check @Nobody#9999 @Outsider#0099 `@BotRO#1002` @everyone @here @BotRW#1001" },
    })
    expect(cleanRes.status).toBe(200)
    expect(((await cleanRes.json()) as { hint?: string }).hint).toBeUndefined()

    await h.flushWaitUntil()
  })

  it("enforces perm_none, bot_default_permission=none, and Hide-My-Bots unattended anti-oracle matrix", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()

    // 1. Public channel valid member -> NO hint.
    const pubValid = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "@Bob#0002 hello in general" },
    })
    expect(pubValid.status).toBe(200)
    expect(((await pubValid.json()) as { hint?: string }).hint).toBeUndefined()

    // 2. Public channel perm_none -> hint warns they cannot see the message.
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-pub-pnone', 'ch-pub', 'bot-co', 'perm_none', 'added', ?, 0)`,
    ).run(oldIso)
    const pubDenied = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "@BotCo#1003 check this" },
    })
    expect(pubDenied.status).toBe(200)
    expect(((await pubDenied.json()) as { hint?: string }).hint).toBe(
      "@BotCo#1003 is not in this channel and cannot see your message.",
    )

    // 3. Public channel with bot_default_permission='none': visible bot -> hint; hidden bot -> NO hint.
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-pub-nobots', 'srv-kernel', 'cat-pub', 'humans-only', 'text', '', 5, NULL, 'alice',
        0, 0, NULL, ?, ?, 'everyone', 'none', 0, 0
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-nobots-poster', 'ch-pub-nobots', 'bot-rw', 'poster', 'added', ?, 0)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-kernel' AND user_id = 'bot-hidden'`,
    ).run()
    const pubBotDefault = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/humans-only",
      content: { text: "Check @BotRO#1002 and @BotHidden#1004" },
    })
    expect(pubBotDefault.status).toBe(200)
    expect(((await pubBotDefault.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this channel and cannot see your message.",
    )

    // 4. Private channel unattended matrix:
    //    4a. Foreign hidden bot (bot-hidden, hide_my_bots=1, owner bob leaves) -> SUPPRESSED (anti-oracle!).
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-priv-hidden', 'ch-priv', 'bot-hidden', 'access', 'added', ?, 0)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `DELETE FROM community_channel_member WHERE channel_id = 'ch-priv' AND user_id = 'bob' AND relation = 'access'`,
    ).run()
    const foreignHiddenUnattended = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "@BotHidden#1004 ping in secret" },
    })
    expect(foreignHiddenUnattended.status).toBe(200)
    expect(((await foreignHiddenUnattended.json()) as { hint?: string }).hint).toBeUndefined()

    //    4b. Foreign VISIBLE bot (hide_my_bots=0, owner bob absent) -> hint MUST appear!
    h.sqlite.prepare(
      `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-kernel' AND user_id = 'bot-hidden'`,
    ).run()
    const foreignVisibleUnattended = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "@BotHidden#1004 ping visible unattended" },
    })
    expect(foreignVisibleUnattended.status).toBe(200)
    expect(((await foreignVisibleUnattended.json()) as { hint?: string }).hint).toBe(
      "@BotHidden#1004 is not in this channel and cannot see your message.",
    )

    //    4c. Foreign HIDDEN bot with explicit perm_none -> hint MUST appear (matches human perm_none)!
    h.sqlite.prepare(
      `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-kernel' AND user_id = 'bot-hidden'`,
    ).run()
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-priv-hidden-pnone', 'ch-priv', 'bot-hidden', 'perm_none', 'added', ?, 0)`,
    ).run(oldIso)
    const foreignHiddenPermNone = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "@BotHidden#1004 ping hidden perm_none" },
    })
    expect(foreignHiddenPermNone.status).toBe(200)
    expect(((await foreignHiddenPermNone.json()) as { hint?: string }).hint).toBe(
      "@BotHidden#1004 is not in this channel and cannot see your message.",
    )

    //    4d. Same-owner household HIDDEN bot (bot-ro, owner=alice, hide_my_bots=1) in a private
    //        channel created by bob where alice is NOT a member -> unattended sibling -> hint MUST appear!
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-bob-priv', 'srv-kernel', 'cat-priv', 'bob-vault', 'text', '', 6, NULL, 'bob',
        0, 0, NULL, ?, ?, 'everyone', 'write', 0, 0
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `UPDATE community_server_member
       SET allow_bot_in_private_without_owner = 1
       WHERE server_id = 'srv-kernel' AND user_id = 'bot-rw'`,
    ).run()
    h.sqlite.prepare(
      `UPDATE community_server_member
       SET hide_my_bots = 1, allow_bot_in_private_without_owner = 0
       WHERE server_id = 'srv-kernel' AND user_id = 'bot-ro'`,
    ).run()
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-bp-rw', 'ch-bob-priv', 'bot-rw', 'access', 'added', ?, 0),
              ('cm-bp-ro', 'ch-bob-priv', 'bot-ro', 'access', 'added', ?, 0)`,
    ).run(oldIso, oldIso)
    const ownHouseholdUnattended = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/bob-vault",
      content: { text: "@BotRO#1002 ping own unattended sibling" },
    })
    expect(ownHouseholdUnattended.status).toBe(200)
    expect(((await ownHouseholdUnattended.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this channel and cannot see your message.",
    )

    await h.flushWaitUntil()
  })

  it("handles 1:1 DM (0 D1 lookups for peer/self), DM thread, Group DM, and Group DM thread", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()
    h.sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
       VALUES ('fr-bot-carol', 'bot-rw', 'carol', 'accepted', ?, ?)`,
    ).run(oldIso, oldIso)

    // 1. 1:1 DM (/.dm/Alice#0001): mentioning peer Alice or self BotRW -> NO hint & 0 D1 handle lookups!
    const knownHandlesSpy = vi.spyOn(queries.communityMember, "findActorKnownUsersByHandles")
    const dmPeer = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "@Alice#0001 and @BotRW#1001 checking in" },
    })
    expect(dmPeer.status).toBe(200)
    expect(((await dmPeer.json()) as { hint?: string }).hint).toBeUndefined()
    expect(knownHandlesSpy).not.toHaveBeenCalled()

    // 2. 1:1 DM: mentioning sibling BotRO + friend Carol + stranger Outsider + fake Nobody.
    const dmMissing = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "FYI @BotRO#1002 @Carol#0003 @Outsider#0099 @Nobody#9999" },
    })
    expect(dmMissing.status).toBe(200)
    expect(((await dmMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Carol#0003 are not in this DM and cannot see your message.",
    )

    // 3. End-to-end 1:1 DM thread (/.dm/Alice#0001/#1): peer -> NO hint; non-member -> this DM hint.
    h.sqlite.prepare(
      `INSERT INTO community_channel (
        id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id,
        message_count, archived, parent_message_id, last_message_at, created_at, posting_policy,
        bot_default_permission, last_seq, last_visible_seq
      ) VALUES (
        'ch-dm-abot-th', NULL, NULL, 'Owner DM thread', 'thread', '', 0, 'ch-dm-abot', 'alice',
        1, 0, 'msg-dm-abot-1', ?, ?, 'everyone', 'write', 1, 1
      )`,
    ).run(oldIso, oldIso)
    h.sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
       VALUES ('msg-dm-th-1', 'ch-dm-abot-th', 'alice', 'Thread start', 'default', ?, 1)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `INSERT INTO account_channel_cursor (
        account_id, channel_id, participating, floor_seq, read_seq,
        read_message_id, read_at, has_unread, updated_rev
      ) VALUES ('bot-rw', 'ch-dm-abot-th', 1, 0, 1, 'msg-dm-th-1', ?, 0, 0)`,
    ).run(oldIso)

    knownHandlesSpy.mockClear()
    const dmThreadPeer = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001/#1",
      content: { text: "@Alice#0001 update in our DM thread" },
    })
    expect(dmThreadPeer.status).toBe(200)
    expect(((await dmThreadPeer.json()) as { hint?: string }).hint).toBeUndefined()
    expect(knownHandlesSpy).not.toHaveBeenCalled()

    const dmThreadMissing = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001/#1",
      content: { text: "Looping @BotRO#1002 into our DM thread" },
    })
    expect(dmThreadMissing.status).toBe(200)
    expect(((await dmThreadMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this DM and cannot see your message.",
    )

    // 4. Group DM (/.group/gdm00001) + Group DM thread (/.group/gdm00001/#1).
    const gdmMember = await postBot(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001",
      content: { text: "@Bob#0002 hello squad" },
    })
    expect(gdmMember.status).toBe(200)
    expect(((await gdmMember.json()) as { hint?: string }).hint).toBeUndefined()

    const gdmMissing = await postBot(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001",
      content: { text: "@BotRO#1002 @Outsider#0099 check squad" },
    })
    expect(gdmMissing.status).toBe(200)
    expect(((await gdmMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this group and cannot see your message.",
    )

    const gdmThreadMissing = await postBot(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001/#1",
      content: { text: "@Bob#0002 looping in @Carol#0003" },
    })
    expect(gdmThreadMissing.status).toBe(200)
    expect(((await gdmThreadMissing.json()) as { hint?: string }).hint).toBe(
      "@Carol#0003 is not in this group and cannot see your message.",
    )

    await h.flushWaitUntil()
  })

  it("incurs 0 extra DB queries for humans, 0-mention bots, non-hint bot callers, and deduped replays", async () => {
    const knownHandlesSpy = vi.spyOn(queries.communityMember, "findActorKnownUsersByHandles")

    // 1. Human mentions non-member in private channel & DM -> NO hint, 0 lookup queries.
    const humanPriv = await postHuman(h.tokens.aliceCookie, h.ids.privChannelId, {
      content: "@BotRO#1002 @Carol#0003 secret note",
    })
    expect(humanPriv.status).toBe(201)
    expect(((await humanPriv.json()) as Record<string, unknown>).hint).toBeUndefined()

    const humanDm = await postHuman(h.tokens.aliceCookie, h.ids.dmAbId, {
      content: "@BotRO#1002 dm note",
    })
    expect(humanDm.status).toBe(201)
    expect(((await humanDm.json()) as Record<string, unknown>).hint).toBeUndefined()

    // 2. Non-hint bot caller (e.g. onboarding/automation calling createCommunityMessage directly) -> 0 hint queries.
    const directRes = await createCommunityMessage(
      { db: h.db, env: h.env, executionCtx: h.execCtx },
      {
        authorId: "bot-rw",
        authorKind: "bot",
        target: { kind: "dm", channelId: h.ids.dmAliceBotId, otherUserId: "alice" },
        body: { content: "Welcome @BotRO#1002" },
      },
    )
    expect(directRes.ok).toBe(true)
    expect(knownHandlesSpy).not.toHaveBeenCalled()

    await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 50, ackPulled: true }),
    })

    // 3. Bot sends message with 0 mentions -> NO hint, 0 lookup queries.
    const botPlain = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Plain status update with no mentions." },
    })
    expect(botPlain.status).toBe(200)
    expect(((await botPlain.json()) as { hint?: string }).hint).toBeUndefined()
    expect(knownHandlesSpy).not.toHaveBeenCalled()

    // 4. Idempotent nonce replay (deduped: true) emits 0 duplicate WAE and runs 0 hint queries.
    const nonce = "nonce-hint-dedupe-1"
    const first = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "Ping @BotRO#1002" },
      nonce,
    })
    expect(first.status).toBe(200)
    expect(((await first.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this DM and cannot see your message.",
    )
    expect(mentionHintEvents()).toHaveLength(1)

    knownHandlesSpy.mockClear()
    const replay = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "Ping @BotRO#1002" },
      nonce,
    })
    expect(replay.status).toBe(200)
    const replayJson = (await replay.json()) as { state: string; deduped?: boolean; hint?: string }
    expect(replayJson.state).toBe("sent")
    expect(replayJson.deduped).toBe(true)
    expect(replayJson.hint).toBeUndefined()
    expect(knownHandlesSpy).not.toHaveBeenCalled()
    expect(mentionHintEvents()).toHaveLength(1)

    await h.flushWaitUntil()
  })

  it("attaches hint on bot forward comments and degrades gracefully (still sends) if hint lookup throws", async () => {
    const fwdRes = await h.callApi("/api/community/messages/forward", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        target: "/Kernel#0001/secret",
        messageRefs: ["/Kernel#0001/general#1"],
        comment: "Sharing with @BotRO#1002",
      }),
    })
    expect(fwdRes.status).toBe(200)
    const fwdJson = (await fwdRes.json()) as { state: string; hint?: string }
    expect(fwdJson.state).toBe("sent")
    expect(fwdJson.hint).toBe("@BotRO#1002 is not in this channel and cannot see your message.")

    vi.spyOn(queries.communityMember, "findActorKnownUsersByHandles").mockRejectedValueOnce(new Error("transient D1"))
    const resilientRes = await postBot(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "Hey @BotRO#1002" },
    })
    expect(resilientRes.status).toBe(200)
    const resilientJson = (await resilientRes.json()) as { state: string; hint?: string }
    expect(resilientJson.state).toBe("sent")
    expect(resilientJson.hint).toBeUndefined()

    expect(formatUnreachableMentionHint({ kind: "channel", channelId: "c", serverId: "s" }, [])).toBeUndefined()
    await expect(
      resolveBotSendMentionHint(h.db, {
        authorId: "bot-rw",
        target: { kind: "dm", channelId: "ch-dm-abot", otherUserId: "alice" },
        canonicalRef: "not-a-valid-ref",
        content: "Ping @Alice#0001",
      }),
    ).resolves.toBeUndefined()

    await h.flushWaitUntil()
  })
})
