import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createKernelHarness,
  type KernelHarness,
} from "../../test/messaging-kernel-v2/kernel-fixture.harness"
import { formatUnreachableMentionHint, resolveBotSendMentionHint } from "./bot-mention-hint"
import { createCommunityMessage } from "./message-create"

describe("bot unreachable-mention hint on message send (zero extra D1)", () => {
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

  const postBotAndCount = async (bearer: string, body: Record<string, unknown>) => {
    await h.flushWaitUntil()
    h.resetCounters()
    const res = await postBot(bearer, body)
    await h.flushWaitUntil()
    return { res, d1Queries: h.counters.d1Queries }
  }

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

  it("warns on private-channel non-member mention with 0 extra D1 queries and emits durationMs WAE", async () => {
    // Baseline: reachable private-channel member mention -> NO hint.
    const { res: reachableRes, d1Queries: reachableQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Looping in @Bob#0002 on this secret update." },
    })
    expect(reachableRes.status).toBe(200)
    expect(((await reachableRes.json()) as { hint?: string }).hint).toBeUndefined()

    // Non-member mention -> hint + WAE with durationMs >= 0 and <= reachable D1 query count.
    const { res, d1Queries: nonMemberQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Looping in @BotRO#1002 on this secret update." },
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { state: string; message: { seq: string }; hint?: string }
    expect(json.state).toBe("sent")
    expect(json.message.seq).toBe("#3")
    expect(json.hint).toBe("@BotRO#1002 is not in this channel and cannot see your message.")
    expect(nonMemberQueries).toBeLessThanOrEqual(reachableQueries)

    // Nonexistent handle -> identical uniform hint & identical D1 query count to non-member!
    const { res: fakeRes, d1Queries: fakeQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Looping in @Nobody#9999 on this secret update." },
    })
    expect(fakeRes.status).toBe(200)
    expect(((await fakeRes.json()) as { hint?: string }).hint).toBe(
      "@Nobody#9999 is not in this channel and cannot see your message.",
    )
    expect(fakeQueries).toBe(nonMemberQueries)

    const events = mentionHintEvents()
    expect(events).toHaveLength(2)
    for (const ev of events) {
      expect(ev.blobs[0]).toBe("operation")
      expect(ev.blobs[2]).toBe("alice")
      expect(ev.blobs[6]).toBe("bot_send")
      expect(ev.blobs[7]).toBe("channel")
      expect(Number.isFinite(ev.doubles[0])).toBe(true)
      expect(ev.doubles[0]).toBeGreaterThanOrEqual(0)
      expect(ev.doubles[1]).toBe(1)
    }

    await h.flushWaitUntil()
  })

  it("checks the parent channel for side threads and forum posts with 0 extra D1 queries", async () => {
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

    // 1. Side thread under private channel: parent-channel member Bob -> NO hint.
    const { res: sideMemberRes, d1Queries: sideMemberQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret/#1",
      content: { text: "@Bob#0002 please review this side thread." },
    })
    expect(sideMemberRes.status).toBe(200)
    expect(((await sideMemberRes.json()) as { hint?: string }).hint).toBeUndefined()

    // 2. Side thread under private channel: BotRO (not in parent channel) & @Nobody#9999 -> hint, 0 extra D1!
    const { res: sideMissingRes, d1Queries: sideMissingQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret/#1",
      content: { text: "@BotRO#1002 and @Nobody#9999 please check this thread." },
    })
    expect(sideMissingRes.status).toBe(200)
    expect(((await sideMissingRes.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Nobody#9999 are not in the parent channel and cannot see your message.",
    )
    expect(sideMissingQueries).toBeLessThanOrEqual(sideMemberQueries)

    // 3. Forum post under private forum: Bob (not in parent private forum) -> hint!
    const forumPostMissingRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/priv-ideas/#1",
      content: { text: "@Bob#0002 thoughts on this forum post?" },
    })
    expect(forumPostMissingRes.status).toBe(200)
    expect(((await forumPostMissingRes.json()) as { hint?: string }).hint).toBe(
      "@Bob#0002 is not in the parent channel and cannot see your message.",
    )

    // 4. Opening a new forum post in private forum mentioning Bob -> hint + WAE durationMs!
    const forumOpenRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/priv-ideas",
      content: { text: "New private proposal for @Bob#0002" },
    })
    expect(forumOpenRes.status).toBe(200)
    const forumOpenJson = (await forumOpenRes.json()) as {
      state: string
      threadId?: string
      hint?: string
    }
    expect(forumOpenJson.state).toBe("sent")
    expect(forumOpenJson.threadId).toBeTruthy()
    expect(forumOpenJson.hint).toBe("@Bob#0002 is not in this channel and cannot see your message.")

    const forumEvent = mentionHintEvents().find((ev) => ev.blobs[7] === "forum")
    expect(forumEvent).toBeDefined()
    expect(Number.isFinite(forumEvent!.doubles[0])).toBe(true)
    expect(forumEvent!.doubles[0]).toBeGreaterThanOrEqual(0)
    expect(forumEvent!.doubles[1]).toBe(1)

    await h.flushWaitUntil()
  })

  it("dedupes preserving caller casing, flags nonexistent uniformly, and skips code/self/@everyone", async () => {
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
          + "@Carol#0003 @nobody#9999 @Nobody#9999 @Outsider#0099 `@BotHidden#1004` @everyone",
      },
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { hint?: string }).hint).toBe(
      "@botro#1002, @BotCo#1003, @Carol#0003, @nobody#9999, @Outsider#0099 "
      + "are not in this channel and cannot see your message.",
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
      content: { text: "Check `@BotRO#1002` @everyone @here @BotRW#1001" },
    })
    expect(cleanRes.status).toBe(200)
    expect(((await cleanRes.json()) as { hint?: string }).hint).toBeUndefined()

    await h.flushWaitUntil()
  })

  it("returns uniform non-oracle hint with 0 extra D1 across perm_none, bot defaults, and hidden bots", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()

    // 1. Public channel valid member -> NO hint.
    const pubValid = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/general",
      content: { text: "@Bob#0002 hello in general" },
    })
    expect(pubValid.status).toBe(200)
    expect(((await pubValid.json()) as { hint?: string }).hint).toBeUndefined()

    // 2. Public channel perm_none -> uniform hint.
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

    // 3. Public channel with bot_default_permission='none': hidden bot is treated as human (reachable),
    //    while visible bot and nonexistent receive the identical uniform hint.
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
      content: { text: "Check @BotRO#1002, @BotHidden#1004, and @Nobody#9999" },
    })
    expect(pubBotDefault.status).toBe(200)
    expect(((await pubBotDefault.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Nobody#9999 are not in this channel and cannot see your message.",
    )

    // 4. Private channel unattended matrix (0 extra D1 queries via single-query SQL projection):
    //    4a. Foreign hidden bot (bot-hidden, hide_my_bots=1, owner bob leaves) -> SUPPRESSED (anti-oracle!).
    h.sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-priv-hidden', 'ch-priv', 'bot-hidden', 'access', 'added', ?, 0)`,
    ).run(oldIso)
    h.sqlite.prepare(
      `DELETE FROM community_channel_member WHERE channel_id = 'ch-priv' AND user_id = 'bob' AND relation = 'access'`,
    ).run()

    const { res: reachablePrivateRes, d1Queries: reachablePrivateQueries } = await postBotAndCount(
      h.tokens.botRwBearer,
      {
        channel: "/Kernel#0001/secret",
        content: { text: "@Alice#0001 ping in secret" },
      },
    )
    expect(reachablePrivateRes.status).toBe(200)
    expect(((await reachablePrivateRes.json()) as { hint?: string }).hint).toBeUndefined()

    const { res: foreignHiddenUnattended, d1Queries: foreignHiddenQueries } = await postBotAndCount(
      h.tokens.botRwBearer,
      {
        channel: "/Kernel#0001/secret",
        content: { text: "@BotHidden#1004 ping in secret" },
      },
    )
    expect(foreignHiddenUnattended.status).toBe(200)
    expect(((await foreignHiddenUnattended.json()) as { hint?: string }).hint).toBeUndefined()
    expect(foreignHiddenQueries).toBeLessThanOrEqual(reachablePrivateQueries)

    // Lowercase mention of the same foreign hidden member is also silently suppressed (no casing/existence oracle).
    const { res: foreignHiddenLower, d1Queries: foreignHiddenLowerQueries } = await postBotAndCount(
      h.tokens.botRwBearer,
      {
        channel: "/Kernel#0001/secret",
        content: { text: "@bothidden#1004 ping lowercase in secret" },
      },
    )
    expect(foreignHiddenLower.status).toBe(200)
    expect(((await foreignHiddenLower.json()) as { hint?: string }).hint).toBeUndefined()
    expect(foreignHiddenLowerQueries).toBeLessThanOrEqual(reachablePrivateQueries)

    //    4b. Foreign VISIBLE bot (hide_my_bots=0, owner bob absent) -> hint MUST appear!
    h.sqlite.prepare(
      `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-kernel' AND user_id = 'bot-hidden'`,
    ).run()
    const { res: foreignVisibleUnattended, d1Queries: foreignVisibleQueries } = await postBotAndCount(
      h.tokens.botRwBearer,
      {
        channel: "/Kernel#0001/secret",
        content: { text: "@BotHidden#1004 ping visible unattended" },
      },
    )
    expect(foreignVisibleUnattended.status).toBe(200)
    expect(((await foreignVisibleUnattended.json()) as { hint?: string }).hint).toBe(
      "@BotHidden#1004 is not in this channel and cannot see your message.",
    )
    expect(foreignVisibleQueries).toBeLessThanOrEqual(reachablePrivateQueries)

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

    //    4e. Foreign hidden bot NOT in channel (no access row in ch-bob-priv) -> uniform caller-casing
    //        hint identical to non-member & nonexistent handle, with identical D1 query count.
    const { res: hiddenNonMemberRes, d1Queries: hiddenNonMemberQueries } = await postBotAndCount(
      h.tokens.botRwBearer,
      {
        channel: "/Kernel#0001/bob-vault",
        content: { text: "@bothidden#1004 ping outside vault" },
      },
    )
    expect(hiddenNonMemberRes.status).toBe(200)
    expect(((await hiddenNonMemberRes.json()) as { hint?: string }).hint).toBe(
      "@bothidden#1004 is not in this channel and cannot see your message.",
    )

    const { res: nonexistentRes, d1Queries: nonexistentQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/bob-vault",
      content: { text: "@nobody#9999 ping outside vault" },
    })
    expect(nonexistentRes.status).toBe(200)
    expect(((await nonexistentRes.json()) as { hint?: string }).hint).toBe(
      "@nobody#9999 is not in this channel and cannot see your message.",
    )
    expect(nonexistentQueries).toBe(hiddenNonMemberQueries)

    await h.flushWaitUntil()
  })

  it("handles 1:1 DM, DM side thread, Group DM, and Group DM thread with 0 extra D1", async () => {
    const oldIso = new Date(Date.now() - 120_000).toISOString()

    // 1. 1:1 DM (/.dm/Alice#0001): plain vs peer/self vs non-member/nonexistent ALL incur IDENTICAL D1 query count!
    const { res: dmPlain, d1Queries: dmBaselineQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "Plain DM message" },
    })
    expect(dmPlain.status).toBe(200)
    expect(((await dmPlain.json()) as { hint?: string }).hint).toBeUndefined()

    const { res: dmPeer, d1Queries: dmPeerQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "@Alice#0001 and @BotRW#1001 checking in" },
    })
    expect(dmPeer.status).toBe(200)
    expect(((await dmPeer.json()) as { hint?: string }).hint).toBeUndefined()
    expect(dmPeerQueries).toBe(dmBaselineQueries)

    const { res: dmMissing, d1Queries: dmMissingQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001",
      content: { text: "FYI @BotRO#1002 @Carol#0003 @Outsider#0099 @Nobody#9999" },
    })
    expect(dmMissing.status).toBe(200)
    expect(((await dmMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Carol#0003, @Outsider#0099, @Nobody#9999 are not in this DM and cannot see your message.",
    )
    expect(dmMissingQueries).toBe(dmBaselineQueries)

    // 2. End-to-end 1:1 DM side thread (/.dm/Alice#0001/#1): peer & self -> NO hint; others -> this DM hint.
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

    const { res: dmThreadPeer, d1Queries: dmThreadPeerQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001/#1",
      content: { text: "@Alice#0001 and @BotRW#1001 update in our DM thread" },
    })
    expect(dmThreadPeer.status).toBe(200)
    expect(((await dmThreadPeer.json()) as { hint?: string }).hint).toBeUndefined()

    const { res: dmThreadMissing, d1Queries: dmThreadMissingQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.dm/Alice#0001/#1",
      content: { text: "Looping @BotRO#1002 and @Nobody#9999 into our DM thread" },
    })
    expect(dmThreadMissing.status).toBe(200)
    expect(((await dmThreadMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Nobody#9999 are not in this DM and cannot see your message.",
    )
    expect(dmThreadMissingQueries).toBeLessThanOrEqual(dmThreadPeerQueries)

    // 3. Group DM (/.group/gdm00001) + Group DM thread (/.group/gdm00001/#1).
    const { res: gdmMember, d1Queries: gdmMemberQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001",
      content: { text: "@Bob#0002 hello squad" },
    })
    expect(gdmMember.status).toBe(200)
    expect(((await gdmMember.json()) as { hint?: string }).hint).toBeUndefined()

    const { res: gdmMissing, d1Queries: gdmMissingQueries } = await postBotAndCount(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001",
      content: { text: "@BotRO#1002 @Outsider#0099 @Nobody#9999 check squad" },
    })
    expect(gdmMissing.status).toBe(200)
    expect(((await gdmMissing.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002, @Outsider#0099, @Nobody#9999 are not in this group and cannot see your message.",
    )
    expect(gdmMissingQueries).toBeLessThanOrEqual(gdmMemberQueries)

    const gdmThreadMissing = await postBot(h.tokens.botRwBearer, {
      channel: "/.group/gdm00001/#1",
      content: { text: "@Bob#0002 looping in @Carol#0003 and @Nobody#9999" },
    })
    expect(gdmThreadMissing.status).toBe(200)
    expect(((await gdmThreadMissing.json()) as { hint?: string }).hint).toBe(
      "@Carol#0003, @Nobody#9999 are not in this group and cannot see your message.",
    )

    await h.flushWaitUntil()
  })

  it("incurs 0 hint work or WAE for humans, 0-mention bots, non-hint bot callers, and deduped replays", async () => {
    // 1. Human mentions non-member in private channel & DM -> NO hint, 0 WAE.
    const humanPriv = await postHuman(h.tokens.aliceCookie, h.ids.privChannelId, {
      content: "@BotRO#1002 @Nobody#9999 secret note",
    })
    expect(humanPriv.status).toBe(201)
    expect(((await humanPriv.json()) as Record<string, unknown>).hint).toBeUndefined()

    const humanDm = await postHuman(h.tokens.aliceCookie, h.ids.dmAbId, {
      content: "@BotRO#1002 dm note",
    })
    expect(humanDm.status).toBe(201)
    expect(((await humanDm.json()) as Record<string, unknown>).hint).toBeUndefined()

    // 2. Non-hint bot caller (e.g. onboarding/automation calling createCommunityMessage directly).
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
    expect(mentionHintEvents()).toHaveLength(0)

    await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 50, ackPulled: true }),
    })

    // 3. Bot sends message with 0 mentions -> NO hint, 0 WAE.
    const botPlain = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Plain status update with no mentions." },
    })
    expect(botPlain.status).toBe(200)
    expect(((await botPlain.json()) as { hint?: string }).hint).toBeUndefined()
    expect(mentionHintEvents()).toHaveLength(0)

    // 4. Idempotent nonce replay (deduped: true) emits 0 duplicate WAE.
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
    expect(mentionHintEvents()).toHaveLength(1)

    await h.flushWaitUntil()
  })

  it("handles forward comments, WAE durationMs, 50-handle cap, and graceful degradation on throw", async () => {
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
    const fwdEvent = mentionHintEvents().at(-1)
    expect(fwdEvent).toBeDefined()
    expect(Number.isFinite(fwdEvent!.doubles[0])).toBe(true)
    expect(fwdEvent!.doubles[0]).toBeGreaterThanOrEqual(0)
    expect(fwdEvent!.doubles[1]).toBe(1)

    // Verify durationMs reflects real I/O-bounded Date.now() elapsed time across mention resolution.
    let fakeNow = 1_700_000_000_000
    const origFindByHandles = queries.communityMember.findServerMembersByHandles
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow)
    vi.spyOn(queries.communityMember, "findServerMembersByHandles").mockImplementationOnce(
      async (...args) => {
        fakeNow += 17
        return origFindByHandles(...args)
      },
    )
    const timedRes = await postBot(h.tokens.botRwBearer, {
      channel: "/Kernel#0001/secret",
      content: { text: "Timing check for @BotRO#1002" },
    })
    expect(timedRes.status).toBe(200)
    expect(((await timedRes.json()) as { hint?: string }).hint).toBe(
      "@BotRO#1002 is not in this channel and cannot see your message.",
    )
    const timedEvent = mentionHintEvents().at(-1)
    expect(timedEvent?.doubles[0]).toBe(17)
    vi.restoreAllMocks()

    // Graceful degradation: unexpected throw inside hint/telemetry never breaks message delivery.
    const origAnalyticsDescriptor = Object.getOwnPropertyDescriptor(h.env, "ANALYTICS")
    let analyticsThrew = false
    Object.defineProperty(h.env, "ANALYTICS", {
      configurable: true,
      get() {
        if (!analyticsThrew) {
          analyticsThrew = true
          throw new Error("analytics unavailable")
        }
        return { writeDataPoint } as unknown as AnalyticsEngineDataset
      },
    })
    try {
      const resilientRes = await postBot(h.tokens.botRwBearer, {
        channel: "/.dm/Alice#0001",
        content: { text: "Hey @BotRO#1002" },
      })
      expect(resilientRes.status).toBe(200)
      const resilientJson = (await resilientRes.json()) as { state: string; hint?: string }
      expect(resilientJson.state).toBe("sent")
      expect(resilientJson.hint).toBeUndefined()
    } finally {
      if (origAnalyticsDescriptor) {
        Object.defineProperty(h.env, "ANALYTICS", origAnalyticsDescriptor)
      }
    }

    // Direct unit boundary checks: empty handles, bad DM ref, DM thread without canonicalRef, max 50 cap.
    expect(
      formatUnreachableMentionHint({ kind: "channel", channelId: "c", serverId: "s" }, []),
    ).toBeUndefined()

    expect(
      resolveBotSendMentionHint({
        authorId: "bot-rw",
        authorHandle: { name: "BotRW", discriminator: "1001" },
        target: { kind: "dm", channelId: "ch-dm-abot", otherUserId: "alice" },
        canonicalRef: "not-a-valid-ref",
        content: "Ping @Alice#0001",
      }),
    ).toBeUndefined()

    expect(
      resolveBotSendMentionHint({
        authorId: "bot-rw",
        authorHandle: { name: "BotRW", discriminator: "1001" },
        target: { kind: "dm", channelId: "ch-dm-abot", otherUserId: "alice" },
        canonicalRef: "/Kernel#0001/general",
        content: "Ping @Alice#0001",
      }),
    ).toBeUndefined()

    expect(
      resolveBotSendMentionHint({
        authorId: "bot-rw",
        target: { kind: "dm", channelId: "ch-dm-abot", otherUserId: "alice" },
        canonicalRef: "/.dm/Alice#0001",
        content: "Ping @BotRW#1001 and @BotRO#1002",
      }),
    ).toBeUndefined()

    expect(
      resolveBotSendMentionHint({
        authorId: "bot-rw",
        target: {
          kind: "thread",
          channelId: "ch-dm-abot-th",
          parentChannelId: "ch-dm-abot",
          serverId: null,
          dmOtherUserId: "alice",
        },
        content: "Ping @Alice#0001 and @BotRO#1002",
        mentionResolution: {
          mentionedHandles: [
            { name: "Alice", discriminator: "0001" },
            { name: "BotRO", discriminator: "1002" },
          ],
          matchedMembers: [{ userId: "alice", userName: "Alice", discriminator: "0001" }],
          mentionTargets: new Set<string>(),
        },
      }),
    ).toEqual({
      hint: "@BotRO#1002 is not in this DM and cannot see your message.",
      count: 1,
    })

    const manyHandles = Array.from({ length: 60 }, (_, i) => ({
      name: `Ghost${i}`,
      discriminator: String(1000 + i),
    }))
    const capped = resolveBotSendMentionHint({
      authorId: "bot-rw",
      target: { kind: "channel", channelId: "ch-priv", serverId: "srv-kernel" },
      content: manyHandles.map((x) => `@${x.name}#${x.discriminator}`).join(" "),
      mentionResolution: {
        mentionedHandles: manyHandles,
        matchedMembers: [],
        mentionTargets: new Set<string>(),
      },
    })
    expect(capped?.count).toBe(50)

    await h.flushWaitUntil()
  })
})
