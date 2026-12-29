import type Sqlite from "better-sqlite3"
import { describe, expect, it } from "vitest"
import { HUMAN_STATUS_PRESETS } from "../../src/community/status-presets"
import { pickMaskedBotStatus } from "../../src/community/actor-egress"
import * as botFollow from "../../src/db/queries/community/bot-follow"
import { filterAndMergeRemovedBotFollows } from "../../src/db/queries/community/channel-permission-cleanup"
import * as inviteQueries from "../../src/db/queries/community/invite"
import * as machineQueries from "../../src/db/queries/community/machine"
import * as markQueries from "../../src/db/queries/community/mark"
import * as memberQueries from "../../src/db/queries/community/member"
import * as membersResolver from "../../src/db/queries/community/members-resolver"
import * as threadQueries from "../../src/db/queries/community/thread"
import * as userProfile from "../../src/db/queries/community/user-profile"
import { createDb } from "../../src/db"
import { createBudgetedD1, createMigratedBudgetSqlite } from "../helpers/budget-d1"
import { createMigratedDb } from "../helpers/migrated-db"

const openMigratedSqlite = () => createMigratedDb()

function seedFixture(sqlite: Sqlite.Database) {
  const now = "2026-12-16T10:00:00.000Z"
  sqlite.exec(`
    INSERT INTO user (id, name, email, emailVerified, image, avatarVersion, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt) VALUES
      ('owner_a', 'Alice', 'alice@example.com', 1, NULL, 0, '${now}', '${now}', '1001', 0, NULL, NULL),
      ('owner_b', 'Bob', 'bob@example.com', 1, NULL, 0, '${now}', '${now}', '1002', 0, NULL, NULL),
      ('admin_u', 'AdminUser', 'admin@example.com', 1, NULL, 0, '${now}', '${now}', '1003', 0, NULL, NULL),
      ('friend_u', 'FriendUser', 'friend@example.com', 1, NULL, 0, '${now}', '${now}', '1004', 0, NULL, NULL),
      ('stranger_u', 'StrangerUser', 'stranger@example.com', 1, NULL, 0, '${now}', '${now}', '1005', 0, NULL, NULL),
      ('bot_a1', 'Stealth', 'bot-stealth@bots.alook.local', 1, '/api/community/bots/bot_a1/avatar', 2, '${now}', '${now}', '6011', 1, 'owner_a', NULL),
      ('bot_a2', 'SiblingBot', 'bot-sibling@bots.alook.local', 1, NULL, 0, '${now}', '${now}', '6012', 1, 'owner_a', NULL),
      ('bot_b1', 'OtherBot', 'bot-other@bots.alook.local', 1, NULL, 0, '${now}', '${now}', '7011', 1, 'owner_b', NULL);

    INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
      ('bot_a1', 'Secret CLI agent description', '⚡', 'Working on it'),
      ('bot_b1', 'Bob secret agent', '💭', 'Thinking');

    INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES
      ('m_a', 'owner_a', 'MacA', 'online', '${now}', '${now}'),
      ('m_b', 'owner_b', 'MacB', 'online', '${now}', '${now}');

    INSERT INTO community_bot_binding (user_id, machine_id, runtime, instruction, is_active, created_at) VALUES
      ('bot_a1', 'm_a', 'claude-code', '', 1, '${now}'),
      ('bot_a2', 'm_a', 'claude-code', '', 1, '${now}'),
      ('bot_b1', 'm_b', 'codex-cli', '', 1, '${now}');

    INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
      ('srv_hidden', 'HiddenSrv', '5620', 'admin_u', '${now}'),
      ('srv_open', 'OpenSrv', '5621', 'admin_u', '${now}');

    -- Notice hide_my_bots is omitted on srv_hidden to assert migration 0162 DEFAULT 1!
    INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
      ('sm_h_admin', 'srv_hidden', 'admin_u', 'owner', '${now}'),
      ('sm_h_oa', 'srv_hidden', 'owner_a', 'member', '${now}'),
      ('sm_h_ob', 'srv_hidden', 'owner_b', 'member', '${now}'),
      ('sm_h_fr', 'srv_hidden', 'friend_u', 'member', '${now}'),
      ('sm_h_st', 'srv_hidden', 'stranger_u', 'member', '${now}'),
      ('sm_h_ba1', 'srv_hidden', 'bot_a1', 'member', '${now}'),
      ('sm_h_ba2', 'srv_hidden', 'bot_a2', 'member', '${now}'),
      ('sm_h_bb1', 'srv_hidden', 'bot_b1', 'member', '${now}');

    INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
      ('sm_o_admin', 'srv_open', 'admin_u', 'owner', 1, '${now}'),
      ('sm_o_oa', 'srv_open', 'owner_a', 'member', 0, '${now}'),
      ('sm_o_st', 'srv_open', 'stranger_u', 'member', 1, '${now}'),
      ('sm_o_ba1', 'srv_open', 'bot_a1', 'member', 0, '${now}'),
      ('sm_o_bb1', 'srv_open', 'bot_b1', 'member', 1, '${now}');

    INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
      ('fr_1', 'friend_u', 'bot_a1', 'accepted', '${now}', '${now}');

    INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
      ('ch_hidden', 'srv_hidden', 'general', 'text', '${now}'),
      ('ch_open', 'srv_open', 'general', 'text', '${now}'),
      ('ch_dm', NULL, NULL, 'dm', '${now}'),
      ('ch_group', NULL, 'squad', 'group_dm', '${now}'),
      ('th_hidden', 'srv_hidden', 'side-thread', 'thread', '${now}');

    INSERT INTO community_channel_member (channel_id, user_id, added_at) VALUES
      ('ch_dm', 'owner_a', '${now}'),
      ('ch_dm', 'bot_a1', '${now}'),
      ('th_hidden', 'owner_a', '${now}'),
      ('th_hidden', 'bot_a1', '${now}');

    INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
      ('msg_h1', 'ch_hidden', 'owner_a', 'hello', 'default', 1, '${now}'),
      ('msg_o1', 'ch_open', 'owner_a', 'hello open', 'default', 1, '${now}');

    INSERT INTO community_message_mark (id, user_id, message_id, channel_id, note, created_at, updated_at) VALUES
      ('mk_1', 'bot_a1', 'msg_h1', 'ch_hidden', NULL, '${now}', '${now}'),
      ('mk_2', 'bot_a2', 'msg_h1', 'ch_hidden', NULL, '${now}', '${now}'),
      ('mk_3', 'bot_b1', 'msg_h1', 'ch_hidden', NULL, '${now}', '${now}'),
      ('mk_4', 'bot_a1', 'msg_o1', 'ch_open', NULL, '${now}', '${now}');

    INSERT INTO community_bot_channel_follow (bot_id, channel_id, server_id, created_at, updated_at) VALUES
      ('bot_a1', 'ch_hidden', 'srv_hidden', '${now}', '${now}'),
      ('bot_b1', 'ch_hidden', 'srv_hidden', '${now}', '${now}'),
      ('bot_a1', 'ch_dm', NULL, '${now}', '${now}');
  `)
}

describe("hide my bots D1 queries & security invariants", () => {
  it("defaults hide_my_bots to 1 on community_server_member and masks uniformly per server", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    const memberRow = await memberQueries.getMember(db, "srv_hidden", "owner_a")
    expect(memberRow?.hideMyBots).toBe(true)

    const candidates = [
      { id: "bot_a1", isBot: true, ownerUserId: "owner_a" },
      { id: "owner_a", isBot: false, ownerUserId: null },
    ]

    // Uniform server hiding: admin, friend, stranger, AND owner all see hidden in server context without revealToOwner.
    for (const viewerId of ["admin_u", "friend_u", "stranger_u", "owner_a"]) {
      const hidden = await userProfile.resolveHiddenBotIdsForViewer(db, viewerId, candidates, {
        serverId: "srv_hidden",
      })
      expect(hidden.has("bot_a1")).toBe(true)
      expect(hidden.has("owner_a")).toBe(false)
    }

    // ProfileCard exception: revealToOwner reveals ONLY to owner_a (never to admin_u or friend_u).
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "owner_a", candidates, {
        serverId: "srv_hidden",
        revealToOwner: true,
      })).has("bot_a1"),
    ).toBe(false)
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "admin_u", candidates, {
        serverId: "srv_hidden",
        revealToOwner: true,
      })).has("bot_a1"),
    ).toBe(true)
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "friend_u", candidates, {
        serverId: "srv_hidden",
        revealToOwner: true,
      })).has("bot_a1"),
    ).toBe(true)

    // In srv_open (owner_a.hide_my_bots = 0), bot_a1 is visible to everyone.
    expect(
      (await userProfile.resolveHiddenBotIdsInServer(db, "srv_open", candidates)).has("bot_a1"),
    ).toBe(false)

    // Global (no serverId): accepted friend sees bot_a1; stranger_u shares srv_open so sees bot_a1;
    // admin_u shares srv_open so sees bot_a1; owner_b only shares srv_hidden so bot_a1 is HIDDEN!
    expect((await userProfile.resolveHiddenBotIdsForViewer(db, "friend_u", candidates)).has("bot_a1")).toBe(false)
    expect((await userProfile.resolveHiddenBotIdsForViewer(db, "stranger_u", candidates)).has("bot_a1")).toBe(false)
    expect((await userProfile.resolveHiddenBotIdsForViewer(db, "owner_b", candidates)).has("bot_a1")).toBe(true)

    // Pre-friendship alwaysHideNonFriends (Friend Search / pending): hides bot_a1 even for stranger_u who shares srv_open!
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "stranger_u", candidates, {
        alwaysHideNonFriends: true,
      })).has("bot_a1"),
    ).toBe(true)
    // Accepted friend and owner still see bot_a1 under alwaysHideNonFriends.
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "friend_u", candidates, {
        alwaysHideNonFriends: true,
      })).has("bot_a1"),
    ).toBe(false)
    expect(
      (await userProfile.resolveHiddenBotIdsForViewer(db, "owner_a", candidates, {
        alwaysHideNonFriends: true,
      })).has("bot_a1"),
    ).toBe(false)

    sqlite.close()
  })

  it("produces deterministic unchanging human status and masks resource profiles (avatar, aboutMe, kind, owner)", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    const preset1 = pickMaskedBotStatus("bot_a1")
    const preset2 = pickMaskedBotStatus("bot_a1")
    expect(preset1).toEqual(preset2)
    expect(HUMAN_STATUS_PRESETS).toContainEqual({
      emoji: preset1.statusEmoji,
      text: preset1.statusText,
    })

    const maskedProfiles = await userProfile.getResourceProfiles(db, ["bot_a1", "owner_a"], {
      kind: "server",
      viewerId: "stranger_u",
      serverId: "srv_hidden",
    })
    const maskedBot = maskedProfiles.find((p) => p.id === "bot_a1")
    expect(maskedBot).toMatchObject({
      id: "bot_a1",
      aboutMe: "",
      avatar: "/api/community/users/bot_a1/avatar?v=2",
      statusEmoji: preset1.statusEmoji,
      statusText: preset1.statusText,
    })
    expect(maskedBot?.kind).toBe("human")
    expect(maskedBot?.ownerUserId).toBeUndefined()

    const unmaskedProfiles = await userProfile.getResourceProfiles(db, ["bot_a1"], {
      kind: "server",
      viewerId: "stranger_u",
      serverId: "srv_open",
    })
    expect(unmaskedProfiles.find((p) => p.id === "bot_a1")).toMatchObject({
      id: "bot_a1",
      kind: "bot",
      ownerUserId: "owner_a",
      aboutMe: "Secret CLI agent description",
      avatar: "/api/community/users/bot_a1/avatar?v=2",
      statusEmoji: "⚡",
      statusText: "Working on it",
    })

    sqlite.close()
  })

  it("resolveHiddenBotChannelKeys gates hidden server channels and owner-only unicast by real channel readability", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    // Private category + private channels (one with owner_a access, one unattended without owner_a,
    // one side-thread of the unattended private channel, one public channel with perm_none on owner_a).
    sqlite.exec(`
      UPDATE community_server_member
        SET allow_bot_in_private_without_owner = 1
        WHERE server_id = 'srv_hidden' AND user_id = 'owner_a';
      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_priv', 'srv_hidden', 'Secret', 1, 1, 'owner_b');
      INSERT INTO community_channel (id, server_id, category_id, name, type, creator_id, created_at) VALUES
        ('ch_priv_with_owner', 'srv_hidden', 'cat_priv', 'priv-ok', 'text', 'owner_b', '2026-12-16T10:00:00.000Z'),
        ('ch_priv_unattended', 'srv_hidden', 'cat_priv', 'priv-secret', 'text', 'owner_b', '2026-12-16T10:00:00.000Z'),
        ('ch_priv_created_by_owner', 'srv_hidden', 'cat_priv', 'priv-mine', 'text', 'owner_a', '2026-12-16T10:00:00.000Z'),
        ('ch_perm_none', 'srv_hidden', NULL, 'no-owner', 'text', 'admin_u', '2026-12-16T10:00:00.000Z');
      INSERT INTO community_channel (id, server_id, category_id, parent_channel_id, name, type, creator_id, created_at) VALUES
        ('th_priv_unattended', 'srv_hidden', 'cat_priv', 'ch_priv_unattended', 'secret-thread', 'thread', 'owner_b', '2026-12-16T10:00:00.000Z'),
        ('th_priv_with_owner', 'srv_hidden', 'cat_priv', 'ch_priv_with_owner', 'ok-thread', 'thread', 'owner_b', '2026-12-16T10:00:00.000Z');
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('cm_po_1', 'ch_priv_with_owner', 'owner_a', 'access', '2026-12-16T10:00:00.000Z'),
        ('cm_po_2', 'ch_priv_with_owner', 'bot_a1', 'access', '2026-12-16T10:00:00.000Z'),
        ('cm_pu_1', 'ch_priv_unattended', 'bot_a1', 'access', '2026-12-16T10:00:00.000Z'),
        ('cm_pc_1', 'ch_priv_created_by_owner', 'bot_a1', 'access', '2026-12-16T10:00:00.000Z'),
        ('cm_pn_1', 'ch_perm_none', 'owner_a', 'perm_none', '2026-12-16T10:00:00.000Z');
    `)

    const hiddenTargets = await userProfile.resolveHiddenBotChannelKeys(db, [
      { botId: "bot_a1", channelId: "ch_hidden" },
      { botId: "bot_a1", channelId: "ch_priv_with_owner" },
      { botId: "bot_a1", channelId: "th_priv_with_owner" },
      { botId: "bot_a1", channelId: "ch_priv_created_by_owner" },
      { botId: "bot_a1", channelId: "ch_priv_unattended" },
      { botId: "bot_a1", channelId: "th_priv_unattended" },
      { botId: "bot_a1", channelId: "ch_perm_none" },
      { botId: "bot_a1", channelId: "ch_open" },
      { botId: "bot_a1", channelId: "ch_dm" },
      { botId: "bot_a1", channelId: "ch_group" },
      { botId: "bot_b1", channelId: "ch_open" }, // owner_b is NOT in srv_open!
    ])

    // Hidden server public/readable private channels -> owner-only unicast target
    expect(hiddenTargets.get("bot_a1\u0000ch_hidden")).toBe("owner_a")
    expect(hiddenTargets.get("bot_a1\u0000ch_priv_with_owner")).toBe("owner_a")
    expect(hiddenTargets.get("bot_a1\u0000th_priv_with_owner")).toBe("owner_a")
    expect(hiddenTargets.get("bot_a1\u0000ch_priv_created_by_owner")).toBe("owner_a")

    // Unattended private channel (and its side-thread), perm_none channel, and non-member owner -> fail-closed null (0 recipients!)
    expect(hiddenTargets.has("bot_a1\u0000ch_priv_unattended")).toBe(true)
    expect(hiddenTargets.get("bot_a1\u0000ch_priv_unattended")).toBeNull()
    expect(hiddenTargets.has("bot_a1\u0000th_priv_unattended")).toBe(true)
    expect(hiddenTargets.get("bot_a1\u0000th_priv_unattended")).toBeNull()
    expect(hiddenTargets.has("bot_a1\u0000ch_perm_none")).toBe(true)
    expect(hiddenTargets.get("bot_a1\u0000ch_perm_none")).toBeNull()
    expect(hiddenTargets.has("bot_b1\u0000ch_open")).toBe(true)
    expect(hiddenTargets.get("bot_b1\u0000ch_open")).toBeNull()

    // Open server (`hide_my_bots = 0`), 1:1 DM, empty group -> visible (not in map)
    expect(hiddenTargets.has("bot_a1\u0000ch_open")).toBe(false)
    expect(hiddenTargets.has("bot_a1\u0000ch_dm")).toBe(false)
    expect(hiddenTargets.has("bot_a1\u0000ch_group")).toBe(false)

    sqlite.close()
  })

  it("H1: does not match synthetic bot emails via q='bot-' in member, scope, or thread searches", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    const serverSearch = await memberQueries.searchMembers(db, "srv_hidden", "bot-", { limit: 20 })
    expect(serverSearch.members.some((m) => m.userId === "bot_a1")).toBe(false)

    const scopeSearch = await membersResolver.resolveScopeMembers(db, "ch_hidden", {
      q: "bot-",
      limit: 20,
    })
    expect(scopeSearch.some((m) => m.userId === "bot_a1")).toBe(false)

    const threadSearch = await threadQueries.listThreadParticipants(db, "th_hidden", { q: "bot-" })
    expect(threadSearch.some((m) => m.userId === "bot_a1")).toBe(false)

    sqlite.close()
  })

  it("M4: listOtherBotMarks hides hidden server bots from other owners' bots but reveals same-owner and open-server bots", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    // bot_a1 (owner_a) sees sibling bot_a2 (same owner), NOT bot_b1 (hidden, owner_b).
    const marksForA1 = await markQueries.listOtherBotMarks(db, "bot_a1", ["msg_h1"])
    expect(marksForA1.get("msg_h1")?.map((m) => m.handle)).toEqual(["@SiblingBot#6012"])

    // bot_b1 (owner_b) sees NEITHER bot_a1 NOR bot_a2 in srv_hidden.
    const marksForB1 = await markQueries.listOtherBotMarks(db, "bot_b1", ["msg_h1"])
    expect(marksForB1.get("msg_h1") ?? []).toEqual([])

    // In srv_open (owner_a.hide_my_bots = 0), bot_b1 sees bot_a1's mark.
    const marksInOpen = await markQueries.listOtherBotMarks(db, "bot_b1", ["msg_o1"])
    expect(marksInOpen.get("msg_o1")?.map((m) => m.handle)).toEqual(["@Stealth#6011"])

    sqlite.close()
  })

  it("returns ONLY viewer-owned bots from following-bots queries across server and DMs, and covers R2 DB query helpers", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    const ownerAServer = await botFollow.listFollowingBotsForServer(db, "srv_hidden", "owner_a")
    expect(ownerAServer.map((r) => ({ channelId: r.channelId, id: r.id }))).toEqual([
      { channelId: "ch_hidden", id: "bot_a1" },
    ])

    const strangerServer = await botFollow.listFollowingBotsForServer(db, "srv_hidden", "stranger_u")
    expect(strangerServer).toEqual([])

    const ownerADms = await botFollow.listFollowingBotsForUserDms(db, "owner_a")
    expect(ownerADms.map((r) => ({ channelId: r.channelId, id: r.id }))).toEqual([
      { channelId: "ch_dm", id: "bot_a1" },
    ])

    // Cover setHideMyBots, listVisibleServerIdsForBot, getVisibleBotCoMemberUserIds,
    // getBotCoMemberAudienceSplit, and findUnattendedPrivateChannelBotIds on real SQLite.
    expect(await memberQueries.listVisibleServerIdsForBot(db, "bot_a1")).toEqual(["srv_open"])
    const visibleCoMembers = await memberQueries.getVisibleBotCoMemberUserIds(db, "bot_a1")
    expect(visibleCoMembers).toContain("stranger_u")
    expect(visibleCoMembers).not.toContain("owner_b")

    const split = await memberQueries.getBotCoMemberAudienceSplit(db, "bot_a1")
    expect(split.visibleCoMembers).toContain("stranger_u")
    expect(split.hiddenOnlyCoMembers).toContain("owner_b")
    expect(split.hiddenOnlyCoMembers).not.toContain("stranger_u")

    const unattended = await memberQueries.findUnattendedPrivateChannelBotIds(db, {
      serverId: "srv_hidden",
      channelId: "ch_hidden",
      channelCreatorId: "owner_b",
      botUserIds: ["bot_a1"],
    })
    expect(unattended.has("bot_a1")).toBe(true)

    // P1-Sec-2 & P1-Perf-2: resolveHiddenBotChannelKeys covers server channels AND Group DM non-friend suppression + owner unicast gating
    sqlite.exec(`
      INSERT INTO community_channel (id, server_id, name, type, creator_id, created_at) VALUES
        ('gdm_mixed', NULL, 'Mixed Squad', 'group_dm', 'owner_a', '2026-12-16T00:00:00Z'),
        ('gdm_thread', NULL, 'Mixed Thread', 'thread', 'owner_a', '2026-12-16T00:00:00Z'),
        ('gdm_no_owner', NULL, 'Stranger Squad', 'group_dm', 'stranger_u', '2026-12-16T00:00:00Z'),
        ('gdm_no_owner_thread', NULL, 'Stranger Thread', 'thread', 'stranger_u', '2026-12-16T00:00:00Z'),
        ('gdm_owner_only', NULL, 'Owner Squad', 'group_dm', 'owner_a', '2026-12-16T00:00:00Z');
      UPDATE community_channel SET parent_channel_id = 'gdm_mixed' WHERE id = 'gdm_thread';
      UPDATE community_channel SET parent_channel_id = 'gdm_no_owner' WHERE id = 'gdm_no_owner_thread';
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('gm1', 'gdm_mixed', 'owner_a', 'access', '2026-12-16T00:00:00Z'),
        ('gm2', 'gdm_mixed', 'bot_a1', 'access', '2026-12-16T00:00:00Z'),
        ('gm3', 'gdm_mixed', 'stranger_u', 'access', '2026-12-16T00:00:00Z'),
        ('gm4', 'gdm_owner_only', 'owner_a', 'access', '2026-12-16T00:00:00Z'),
        ('gm5', 'gdm_owner_only', 'bot_a1', 'access', '2026-12-16T00:00:00Z'),
        ('gm6', 'gdm_no_owner', 'bot_a1', 'access', '2026-12-16T00:00:00Z'),
        ('gm7', 'gdm_no_owner', 'stranger_u', 'access', '2026-12-16T00:00:00Z');
    `)
    const wakeHidden = await userProfile.resolveHiddenBotChannelKeys(db, [
      { botId: "bot_a1", channelId: "ch_hidden" },
      { botId: "bot_a1", channelId: "ch_open" },
      { botId: "bot_a1", channelId: "ch_dm" },
      { botId: "bot_a1", channelId: "gdm_mixed" },
      { botId: "bot_a1", channelId: "gdm_thread" },
      { botId: "bot_a1", channelId: "gdm_no_owner" },
      { botId: "bot_a1", channelId: "gdm_no_owner_thread" },
      { botId: "bot_a1", channelId: "gdm_owner_only" },
    ])
    expect(wakeHidden.get("bot_a1\u0000ch_hidden")).toBe("owner_a")
    expect(wakeHidden.has("bot_a1\u0000ch_open")).toBe(false)
    expect(wakeHidden.has("bot_a1\u0000ch_dm")).toBe(false)
    expect(wakeHidden.get("bot_a1\u0000gdm_mixed")).toBe("owner_a")
    expect(wakeHidden.get("bot_a1\u0000gdm_thread")).toBe("owner_a")
    expect(wakeHidden.has("bot_a1\u0000gdm_no_owner")).toBe(true)
    expect(wakeHidden.get("bot_a1\u0000gdm_no_owner")).toBeNull()
    expect(wakeHidden.has("bot_a1\u0000gdm_no_owner_thread")).toBe(true)
    expect(wakeHidden.get("bot_a1\u0000gdm_no_owner_thread")).toBeNull()
    expect(wakeHidden.has("bot_a1\u0000gdm_owner_only")).toBe(false)

    await memberQueries.setServerBotPreferences(db, { serverId: "srv_hidden", userId: "owner_a", hideMyBots: false })
    expect((await memberQueries.listVisibleServerIdsForBot(db, "bot_a1")).sort()).toEqual([
      "srv_hidden",
      "srv_open",
    ])

    // Batched listVisibleServerIdsForBots returns exact per-bot visible servers and excludes hidden/deleted bots
    sqlite.exec(`UPDATE user SET deletedAt = '2026-12-24T00:00:00Z' WHERE id = 'bot_a2'`)
    const byBot = await memberQueries.listVisibleServerIdsForBots(db, ["bot_a1", "bot_a2", "bot_b1"])
    expect((byBot.get("bot_a1") ?? []).sort()).toEqual(["srv_hidden", "srv_open"])
    expect(byBot.get("bot_a2")).toBeUndefined()
    expect(byBot.get("bot_b1")).toBeUndefined()

    sqlite.close()
  })

  it("enforces per-bot independent hide_my_bots & private-channel prefs, server overwrite sugar, and bot-join default inheritance", async () => {
    const { sqlite, db } = openMigratedSqlite()
    seedFixture(sqlite)

    // Independent per-bot override: unhide + allow private for bot_a1 ONLY; owner_a & bot_a2 stay untouched.
    const botRes = await memberQueries.setServerBotPreferences(db, {
      serverId: "srv_hidden",
      userId: "owner_a",
      botId: "bot_a1",
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: true,
    })
    expect(botRes).toMatchObject({
      hideMyBots: true,
      allowBotInPrivateWithoutOwner: false,
    })
    expect(botRes?.botPreferences.find((b) => b.botId === "bot_a1")).toEqual({
      botId: "bot_a1",
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: true,
      botAccessMode: "read_write",
    })
    expect(botRes?.botPreferences.find((b) => b.botId === "bot_a2")).toEqual({
      botId: "bot_a2",
      hideMyBots: true,
      allowBotInPrivateWithoutOwner: false,
      botAccessMode: "read_write",
    })

    // Owner default row and sibling bot_a2 remain hidden & private-restricted.
    const ownerRow = await memberQueries.getMember(db, "srv_hidden", "owner_a")
    expect(ownerRow?.hideMyBots).toBe(true)
    expect(ownerRow?.allowBotInPrivateWithoutOwner).toBe(false)

    const mixedHidden = await userProfile.resolveHiddenBotIdsInServer(db, "srv_hidden", [
      { id: "bot_a1", isBot: true, ownerUserId: "owner_a" },
      { id: "bot_a2", isBot: true, ownerUserId: "owner_a" },
    ])
    expect(mixedHidden.has("bot_a1")).toBe(false)
    expect(mixedHidden.has("bot_a2")).toBe(true)

    expect(
      (await userProfile.resolveHiddenBotServerIds(db, ["srv_hidden", "srv_open"], {
        id: "bot_a1",
        isBot: true,
        ownerUserId: "owner_a",
      })).size,
    ).toBe(0)
    expect(
      (await userProfile.resolveHiddenBotServerIds(db, ["srv_hidden"], {
        id: "bot_a2",
        isBot: true,
        ownerUserId: "owner_a",
      })).has("srv_hidden"),
    ).toBe(true)

    const splitA1 = await memberQueries.getBotCoMemberAudienceSplit(db, "bot_a1")
    const splitA2 = await memberQueries.getBotCoMemberAudienceSplit(db, "bot_a2")
    expect(splitA1.visibleCoMembers).toContain("stranger_u")
    expect(splitA2.visibleCoMembers).toEqual([])
    expect(splitA2.hiddenOnlyCoMembers).toContain("stranger_u")

    const unattended = await memberQueries.findUnattendedPrivateChannelBotIds(db, {
      serverId: "srv_hidden",
      channelId: "ch_hidden",
      channelCreatorId: "admin_u",
      botUserIds: ["bot_a1", "bot_a2"],
    })
    expect(unattended.has("bot_a1")).toBe(false)
    expect(unattended.has("bot_a2")).toBe(true)

    // Mixed per-bot wake-key gating & presence listing in srv_hidden (bot_a1 visible, bot_a2 hidden).
    const mixedWake = await userProfile.resolveHiddenBotChannelKeys(db, [
      { botId: "bot_a1", channelId: "ch_hidden" },
      { botId: "bot_a2", channelId: "ch_hidden" },
    ])
    expect(mixedWake.has("bot_a1\u0000ch_hidden")).toBe(false)
    expect(mixedWake.get("bot_a2\u0000ch_hidden")).toBe("owner_a")

    const mixedPresence = await machineQueries.listServerBotPresenceAndStatuses(db, "srv_hidden")
    expect(mixedPresence.visibleBotUserIds).toContain("bot_a1")
    expect(mixedPresence.visibleBotUserIds).not.toContain("bot_a2")

    // Empty patch guard returns null.
    expect(
      await memberQueries.setServerBotPreferences(db, {
        serverId: "srv_hidden",
        userId: "owner_a",
        botId: "bot_a1",
      }),
    ).toBeNull()

    // Unauthorized per-bot update (wrong owner or non-member) returns null.
    expect(
      await memberQueries.setServerBotPreferences(db, {
        serverId: "srv_hidden",
        userId: "owner_b",
        botId: "bot_a1",
        hideMyBots: true,
      }),
    ).toBeNull()

    // Atomic single-batch server overwrite sugar updates BOTH flags & returns committed botPreferences.
    const atomicOverwrite = await memberQueries.setServerBotPreferences(db, {
      serverId: "srv_hidden",
      userId: "owner_a",
      hideMyBots: false,
      allowBotInPrivateWithoutOwner: true,
    })
    expect(atomicOverwrite?.hideMyBots).toBe(false)
    expect(atomicOverwrite?.allowBotInPrivateWithoutOwner).toBe(true)
    expect(
      atomicOverwrite?.botPreferences.sort((a, b) => a.botId.localeCompare(b.botId)),
    ).toEqual([
      {
        botId: "bot_a1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_write",
      },
      {
        botId: "bot_a2",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        botAccessMode: "read_write",
      },
    ])

    // P0-1 regression: departed bot stays fail-closed even when owner default has hideMyBots=false!
    sqlite.exec(`DELETE FROM community_server_member WHERE server_id = 'srv_hidden' AND user_id = 'bot_a2';`)
    const departedHidden = await userProfile.resolveHiddenBotIdsInServer(db, "srv_hidden", [
      { id: "bot_a1", isBot: true, ownerUserId: "owner_a" },
      { id: "bot_a2", isBot: true, ownerUserId: "owner_a" },
    ])
    expect(departedHidden.has("bot_a1")).toBe(false)
    expect(departedHidden.has("bot_a2")).toBe(true)
    expect(
      (await userProfile.resolveHiddenBotServerIds(db, ["srv_hidden"], {
        id: "bot_a2",
        isBot: true,
        ownerUserId: "owner_a",
      })).has("srv_hidden"),
    ).toBe(true)

    // Newly added bot (addMember) and invite-joined bot (useInvite on departed bot_a2) inherit owner's server default (hide=false, allow=true).
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, discriminator, isBot, ownerUserId)
      VALUES ('bot_a3', 'FreshBot', 'bot-a3@bots.alook.local', 1, '2026-12-16T10:00:00Z', '2026-12-16T10:00:00Z', '6013', 1, 'owner_a');
    `)
    const addedBot = await memberQueries.addMember(db, { serverId: "srv_hidden", userId: "bot_a3" })
    expect(Boolean(addedBot.hideMyBots)).toBe(false)
    expect(Boolean(addedBot.allowBotInPrivateWithoutOwner)).toBe(true)

    const invite = await inviteQueries.createInvite(db, {
      serverId: "srv_hidden",
      createdBy: "admin_u",
      maxUses: 5,
    })
    const inviteRes = await inviteQueries.useInvite(db, invite.token, "bot_a2", {
      ownerUserId: "owner_a",
    })
    expect(inviteRes).not.toBeNull()
    const invitedBotMember = await memberQueries.getMember(db, "srv_hidden", "bot_a2")
    expect(Boolean(invitedBotMember?.hideMyBots)).toBe(false)
    expect(Boolean(invitedBotMember?.allowBotInPrivateWithoutOwner)).toBe(true)

    sqlite.close()
  })

  it(
    "listServerBotPresenceAndStatuses reveals owner's hidden bot only for valid owner",
    async () => {
      const { sqlite, db } = openMigratedSqlite()
      seedFixture(sqlite)
      const nowIso = "2026-12-28T00:00:00.000Z"
      sqlite.exec(`
        INSERT INTO user (
          id, name, email, emailVerified, createdAt, updatedAt,
          discriminator, isBot, ownerUserId
        ) VALUES
          ('bot_self_owned', 'SelfOwned', 'self@bots.alook.local', 1, '${nowIso}', '${nowIso}',
           '8001', 1, 'bot_self_owned'),
          ('owner_gone', 'GoneOwner', 'gone@example.com', 1, '${nowIso}', '${nowIso}',
           '8002', 0, NULL),
          ('bot_orphan', 'OrphanBot', 'orphan@bots.alook.local', 1, '${nowIso}', '${nowIso}',
           '8003', 1, 'owner_gone');
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_self_owned', 'self', '⚡', 'Working on it'),
          ('bot_orphan', 'orphan', '⚡', 'Working on it');
        INSERT INTO community_machine (
          id, user_id, display_name, status, created_at, updated_at
        ) VALUES
          ('m_gone', 'owner_gone', 'MacGone', 'online', '${nowIso}', '${nowIso}'),
          ('m_self', 'bot_self_owned', 'MacSelf', 'online', '${nowIso}', '${nowIso}');
        INSERT INTO community_bot_binding (
          user_id, machine_id, runtime, instruction, is_active, created_at
        ) VALUES
          ('bot_self_owned', 'm_self', 'claude-code', '', 1, '${nowIso}'),
          ('bot_orphan', 'm_gone', 'claude-code', '', 1, '${nowIso}');
        INSERT INTO community_server_member (
          id, server_id, user_id, role, hide_my_bots, joined_at
        ) VALUES
          ('sm_self', 'srv_hidden', 'bot_self_owned', 'member', 1, '${nowIso}'),
          ('sm_orph', 'srv_hidden', 'bot_orphan', 'member', 1, '${nowIso}');
      `)

      const forUnscoped = await machineQueries.listServerBotPresenceAndStatuses(db, "srv_hidden")
      expect(forUnscoped.visibleBotUserIds).not.toContain("bot_a1")
      expect(forUnscoped.botStatuses).toEqual([])

      const forStranger = await machineQueries.listServerBotPresenceAndStatuses(
        db,
        "srv_hidden",
        "stranger_u",
      )
      expect(forStranger.visibleBotUserIds).not.toContain("bot_a1")
      expect(forStranger.botStatuses).toEqual([])

      const forOwner = await machineQueries.listServerBotPresenceAndStatuses(
        db,
        "srv_hidden",
        "owner_a",
      )
      expect(forOwner.visibleBotUserIds).toContain("bot_a1")
      expect(forOwner.visibleBotUserIds).not.toContain("bot_b1")
      expect(forOwner.botStatuses).toEqual([
        { userId: "bot_a1", statusEmoji: "⚡", statusText: "Working on it" },
      ])

      // P2-2: self-owned and owner-left-server bots stay hidden even when viewerId matches.
      const forSelf = await machineQueries.listServerBotPresenceAndStatuses(
        db,
        "srv_hidden",
        "bot_self_owned",
      )
      expect(forSelf.visibleBotUserIds).not.toContain("bot_self_owned")
      expect(forSelf.botStatuses).toEqual([])

      const forGoneOwner = await machineQueries.listServerBotPresenceAndStatuses(
        db,
        "srv_hidden",
        "owner_gone",
      )
      expect(forGoneOwner.visibleBotUserIds).not.toContain("bot_orphan")
      expect(forGoneOwner.botStatuses).toEqual([])

      sqlite.close()
    },
  )

  it(
    "cleanupTightenedServerBotPreferences clears state on newly unreadable channels",
    async () => {
      const { sqlite, db } = openMigratedSqlite()
      seedFixture(sqlite)
      const nowIso = "2026-12-28T00:00:00.000Z"
      sqlite.exec(`
        INSERT INTO community_category (id, server_id, name, position, private) VALUES
          ('cat_priv', 'srv_hidden', 'Secret', 1, 1);
        INSERT INTO community_channel (
          id, server_id, category_id, name, type, position,
          creator_id, bot_default_permission, created_at
        ) VALUES
          ('ch_none', 'srv_hidden', NULL, 'humans-only', 'text', 1, 'admin_u', 'none', '${nowIso}'),
          ('ch_none_th', 'srv_hidden', NULL, 'thread-1', 'thread', 0, 'admin_u', 'write', '${nowIso}'),
          ('ch_priv_unattended', 'srv_hidden', 'cat_priv', 'secret-room', 'text', 2,
           'admin_u', 'write', '${nowIso}'),
          ('ch_priv_null_creator', 'srv_hidden', 'cat_priv', 'null-creator', 'text', 5,
           NULL, 'write', '${nowIso}'),
          ('ch_priv_with_owner', 'srv_hidden', 'cat_priv', 'owner-room', 'text', 3,
           'admin_u', 'write', '${nowIso}'),
          ('ch_open_read', 'srv_hidden', NULL, 'open-room', 'text', 4,
           'admin_u', 'write', '${nowIso}');
        UPDATE community_channel SET parent_channel_id = 'ch_none' WHERE id = 'ch_none_th';
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_priv_bot', 'ch_priv_unattended', 'bot_a1', 'access', '${nowIso}'),
          ('cm_priv_null_bot', 'ch_priv_null_creator', 'bot_a1', 'access', '${nowIso}'),
          ('cm_priv2_bot', 'ch_priv_with_owner', 'bot_a1', 'access', '${nowIso}'),
          ('cm_priv2_own', 'ch_priv_with_owner', 'owner_a', 'access', '${nowIso}'),
          ('cm_none_th_n', 'ch_none_th', 'bot_a1', 'notify', '${nowIso}');
        INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
          ('msg_none', 'ch_none', 'admin_u', 'hi', 1, '${nowIso}'),
          ('msg_priv', 'ch_priv_unattended', 'admin_u', 'sec', 1, '${nowIso}'),
          ('msg_priv_null', 'ch_priv_null_creator', 'admin_u', 'sec-null', 1, '${nowIso}'),
          ('msg_priv2', 'ch_priv_with_owner', 'admin_u', 'ok', 1, '${nowIso}'),
          ('msg_open', 'ch_open_read', 'admin_u', 'open', 1, '${nowIso}');
        INSERT INTO community_bot_channel_follow (
          bot_id, channel_id, server_id, created_at, updated_at
        ) VALUES
          ('bot_a1', 'ch_none', 'srv_hidden', '${nowIso}', '${nowIso}'),
          ('bot_a1', 'ch_priv_unattended', 'srv_hidden', '${nowIso}', '${nowIso}'),
          ('bot_a1', 'ch_priv_null_creator', 'srv_hidden', '${nowIso}', '${nowIso}'),
          ('bot_a1', 'ch_priv_with_owner', 'srv_hidden', '${nowIso}', '${nowIso}'),
          ('bot_a1', 'ch_open_read', 'srv_hidden', '${nowIso}', '${nowIso}');
        INSERT INTO community_message_mark (
          id, user_id, message_id, channel_id, created_at, updated_at
        ) VALUES
          ('mk_none', 'bot_a1', 'msg_none', 'ch_none', '${nowIso}', '${nowIso}'),
          ('mk_priv', 'bot_a1', 'msg_priv', 'ch_priv_unattended', '${nowIso}', '${nowIso}'),
          ('mk_priv_null', 'bot_a1', 'msg_priv_null', 'ch_priv_null_creator',
           '${nowIso}', '${nowIso}'),
          ('mk_priv2', 'bot_a1', 'msg_priv2', 'ch_priv_with_owner', '${nowIso}', '${nowIso}'),
          ('mk_open', 'bot_a1', 'msg_open', 'ch_open_read', '${nowIso}', '${nowIso}');
        INSERT INTO account_channel_cursor (
          account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev
        ) VALUES
          ('bot_a1', 'ch_none_th', 1, 0, 1, 0, 1);
        INSERT INTO community_channel_pin (channel_id, user_id, pinned_at) VALUES
          ('ch_none_th', 'bot_a1', '${nowIso}');
      `)

      // Tighten hideMyBots 1->0 AND allowBotInPrivateWithoutOwner 1->0 for bot_a1.
      await memberQueries.setServerBotPreferences(db, {
        serverId: "srv_hidden",
        userId: "owner_a",
        botId: "bot_a1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: false,
      })

      const dropped = await memberQueries.cleanupTightenedServerBotPreferences(
        db,
        "srv_hidden",
        ["bot_a1"],
      )
      expect(dropped.removedFollows.map((f) => f.channelId).sort()).toEqual([
        "ch_none",
        "ch_priv_null_creator",
        "ch_priv_unattended",
      ])
      expect(dropped.removedMarks.map((m) => m.messageId).sort()).toEqual([
        "msg_none",
        "msg_priv",
        "msg_priv_null",
      ])

      const remainingFollows = sqlite
        .prepare(
          "SELECT channel_id FROM community_bot_channel_follow"
          + " WHERE bot_id = 'bot_a1' ORDER BY channel_id",
        )
        .all() as Array<{ channel_id: string }>
      expect(remainingFollows.map((r) => r.channel_id)).toEqual([
        "ch_dm",
        "ch_hidden",
        "ch_open_read",
        "ch_priv_with_owner",
      ])

      const remainingNotify = sqlite
        .prepare(
          "SELECT id FROM community_channel_member"
          + " WHERE channel_id = 'ch_none_th' AND user_id = 'bot_a1' AND relation = 'notify'",
        )
        .all()
      expect(remainingNotify).toEqual([])

      const cursor = sqlite
        .prepare(
          "SELECT participating FROM account_channel_cursor"
          + " WHERE account_id = 'bot_a1' AND channel_id = 'ch_none_th'",
        )
        .get() as { participating: number }
      expect(cursor.participating).toBe(0)

      const remainingPins = sqlite
        .prepare("SELECT channel_id FROM community_channel_pin WHERE user_id = 'bot_a1'")
        .all()
      expect(remainingPins).toEqual([])

      sqlite.close()
    },
  )

  it(
    "A-P1-1: cleanupTightenedServerBotPreferences stays O(1) across 60 unrelated private channels",
    async () => {
      const sqlite = createMigratedBudgetSqlite()
      try {
        seedFixture(sqlite as unknown as Sqlite.Database)
        const budgeted = createBudgetedD1(sqlite)
        const db = createDb(budgeted.d1)
        const nowIso = "2026-12-29T00:00:00.000Z"

        sqlite.exec(`
          INSERT INTO community_category (id, server_id, name, position, private) VALUES
            ('cat_p1', 'srv_hidden', 'Private60', 2, 1);
        `)
        const insertChannel = sqlite.prepare(
          `INSERT INTO community_channel (
            id, server_id, category_id, name, type, position,
            creator_id, bot_default_permission, created_at
          ) VALUES (?, 'srv_hidden', 'cat_p1', ?, 'text', ?, ?, 'write', ?)`,
        )
        for (let i = 0; i < 60; i += 1) {
          insertChannel.run(`ch_unrelated_${i}`, `unrelated-${i}`, i + 10, "admin_u", nowIso)
        }
        insertChannel.run("ch_active_1", "active-priv-1", 100, "admin_u", nowIso)
        insertChannel.run("ch_active_null", "active-priv-null", 101, null, nowIso)
        insertChannel.run("ch_active_owner", "active-priv-owner", 102, "admin_u", nowIso)

        sqlite.exec(`
          INSERT INTO community_channel (
            id, server_id, category_id, parent_channel_id, name, type, position,
            creator_id, bot_default_permission, created_at
          ) VALUES
            ('th_active_1', 'srv_hidden', 'cat_p1', 'ch_active_1', 'child-1',
             'thread', 0, 'admin_u', 'write', '${nowIso}'),
            ('th_active_proj', 'srv_hidden', 'cat_p1', 'ch_active_1', 'proj-1',
             'thread', 0, 'admin_u', 'write', '${nowIso}'),
            ('th_active_null', 'srv_hidden', 'cat_p1', 'ch_active_null', 'child-null',
             'thread', 0, 'admin_u', 'write', '${nowIso}'),
            ('th_active_null_proj', 'srv_hidden', 'cat_p1', 'ch_active_null', 'proj-null',
             'thread', 0, 'admin_u', 'write', '${nowIso}');
          INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at) VALUES
            ('msg_a1', 'ch_active_1', 'admin_u', 'hi', 1, '${nowIso}'),
            ('msg_a1_th', 'th_active_1', 'admin_u', 'child hi', 1, '${nowIso}'),
            ('msg_anull', 'ch_active_null', 'admin_u', 'null creator', 1, '${nowIso}'),
            ('msg_aown', 'ch_active_owner', 'admin_u', 'owner present', 1, '${nowIso}');
          UPDATE community_channel SET parent_message_id = 'msg_a1' WHERE id = 'th_active_proj';
          UPDATE community_channel SET parent_message_id = 'msg_anull' WHERE id = 'th_active_null_proj';
          INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
            ('cm_a1_b', 'ch_active_1', 'bot_a1', 'access', '${nowIso}'),
            ('cm_an_b', 'ch_active_null', 'bot_a1', 'access', '${nowIso}'),
            ('cm_ao_b', 'ch_active_owner', 'bot_a1', 'access', '${nowIso}'),
            ('cm_ao_o', 'ch_active_owner', 'owner_a', 'access', '${nowIso}'),
            ('cm_th1_n', 'th_active_1', 'bot_a1', 'notify', '${nowIso}'),
            ('cm_thn_n', 'th_active_null', 'bot_a1', 'notify', '${nowIso}');
          INSERT INTO community_bot_channel_follow (
            bot_id, channel_id, server_id, created_at, updated_at
          ) VALUES
            ('bot_a1', 'ch_active_1', 'srv_hidden', '${nowIso}', '${nowIso}'),
            ('bot_a1', 'ch_active_null', 'srv_hidden', '${nowIso}', '${nowIso}'),
            ('bot_a1', 'ch_active_owner', 'srv_hidden', '${nowIso}', '${nowIso}');
          INSERT INTO community_message_mark (
            id, user_id, message_id, channel_id, following, created_at, updated_at
          ) VALUES
            ('mk_a1', 'bot_a1', 'msg_a1', 'ch_active_1', 1, '${nowIso}', '${nowIso}'),
            ('mk_anull', 'bot_a1', 'msg_anull', 'ch_active_null', 1, '${nowIso}', '${nowIso}'),
            ('mk_aown', 'bot_a1', 'msg_aown', 'ch_active_owner', 1, '${nowIso}', '${nowIso}');
          INSERT INTO community_bot_task_event (
            id, owner_user_id, bot_id, channel_id, message_id, kind, created_at
          ) VALUES
            ('ev_a1', 'owner_a', 'bot_a1', 'th_active_1', 'msg_a1_th', 'marked', '${nowIso}'),
            ('ev_anull', 'owner_a', 'bot_a1', 'ch_active_null', 'msg_anull', 'marked', '${nowIso}'),
            ('ev_aown', 'owner_a', 'bot_a1', 'ch_active_owner', 'msg_aown', 'marked', '${nowIso}');
          INSERT INTO account_channel_cursor (
            account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev
          ) VALUES
            ('bot_a1', 'th_active_1', 1, 0, 1, 0, 1),
            ('bot_a1', 'th_active_null', 1, 0, 1, 0, 1);
          INSERT INTO community_channel_pin (channel_id, user_id, pinned_at) VALUES
            ('th_active_1', 'bot_a1', '${nowIso}'),
            ('th_active_null', 'bot_a1', '${nowIso}');
        `)

        await memberQueries.setServerBotPreferences(db, {
          serverId: "srv_hidden",
          userId: "owner_a",
          botId: "bot_a1",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: false,
        })

        budgeted.reset()
        const dropped = await memberQueries.cleanupTightenedServerBotPreferences(
          db,
          "srv_hidden",
          ["bot_a1"],
        )

        // Strictly O(1): 1 candidate batch + 1 readability query + 1 multi-channel cleanup batch
        // (+ 1 projected-thread visibility check because msg_a1 has a side-thread).
        expect(budgeted.counters.d1Batches).toBe(2)
        expect(budgeted.counters.d1Rpcs).toBeLessThanOrEqual(4)
        expect(dropped.removedFollows.map((f) => f.channelId).sort()).toEqual([
          "ch_active_1",
          "ch_active_null",
        ])
        expect(dropped.removedMarks.map((m) => m.messageId).sort()).toEqual([
          "msg_a1",
          "msg_anull",
        ])

        const leftTasks = sqlite
          .prepare("SELECT id FROM community_bot_task_event WHERE bot_id = 'bot_a1' ORDER BY id")
          .all() as Array<{ id: string }>
        expect(leftTasks.map((r) => r.id)).toEqual(["ev_aown"])

        const leftNotify = sqlite
          .prepare(
            "SELECT channel_id FROM community_channel_member"
            + " WHERE user_id = 'bot_a1' AND relation = 'notify'",
          )
          .all()
        expect(leftNotify).toEqual([])

        const leftCursors = sqlite
          .prepare(
            "SELECT channel_id, participating FROM account_channel_cursor"
            + " WHERE account_id = 'bot_a1' ORDER BY channel_id",
          )
          .all() as Array<{ channel_id: string; participating: number }>
        expect(leftCursors).toEqual([
          { channel_id: "th_active_1", participating: 0 },
          { channel_id: "th_active_null", participating: 0 },
        ])

        const leftPins = sqlite
          .prepare("SELECT channel_id FROM community_channel_pin WHERE user_id = 'bot_a1'")
          .all()
        expect(leftPins).toEqual([])

        const leftFollows = sqlite
          .prepare(
            "SELECT channel_id FROM community_bot_channel_follow"
            + " WHERE bot_id = 'bot_a1' ORDER BY channel_id",
          )
          .all() as Array<{ channel_id: string }>
        expect(leftFollows.map((r) => r.channel_id)).toEqual([
          "ch_active_owner",
          "ch_dm",
          "ch_hidden",
        ])

        // Second run with zero remaining unreadable state: 1 candidate batch + 1 readability check, 0 cleanup!
        budgeted.reset()
        const noop = await memberQueries.cleanupTightenedServerBotPreferences(
          db,
          "srv_hidden",
          ["bot_a1"],
        )
        expect(budgeted.counters.d1Batches).toBe(1)
        expect(budgeted.counters.d1Rpcs).toBe(2)
        expect(noop).toEqual({ removedFollows: [], removedMarks: [] })

        // Bot with zero rows in srv_hidden exits after 1 batch without running readability SQL.
        sqlite.exec("DELETE FROM community_message_mark WHERE user_id = 'bot_a2';")
        budgeted.reset()
        const emptyBot = await memberQueries.cleanupTightenedServerBotPreferences(
          db,
          "srv_hidden",
          ["bot_a2"],
        )
        expect(budgeted.counters.d1Batches).toBe(1)
        expect(budgeted.counters.d1Rpcs).toBe(1)
        expect(emptyBot).toEqual({ removedFollows: [], removedMarks: [] })

        // R2 P1: multi-owner x single-channel projected side-thread filter runs in 1 single D1 query.
        budgeted.reset()
        const mergedMultiOwner = await filterAndMergeRemovedBotFollows(
          db,
          "ch_active_owner",
          [],
          [
            {
              botId: "bot_a1",
              ownerUserId: "owner_a",
              channelId: "th_proj_a",
              parentChannelId: "ch_active_owner",
              serverId: "srv_hidden",
            },
            {
              botId: "bot_b1",
              ownerUserId: "owner_b",
              channelId: "th_proj_b",
              parentChannelId: "ch_active_owner",
              serverId: "srv_hidden",
            },
          ],
        )
        expect(budgeted.counters.d1Rpcs).toBe(1)
        expect(mergedMultiOwner).toEqual([
          { botId: "bot_a1", channelId: "th_proj_a", serverId: "srv_hidden" },
        ])
      } finally {
        sqlite.close()
      }
    },
  )

  it(
    "batches getPublicProfileCardInputs with aliased owner columns and covers listMemberServerIds",
    async () => {
      const { sqlite, db } = openMigratedSqlite()
      seedFixture(sqlite)

      expect((await memberQueries.listMemberServerIds(db, "owner_a")).sort()).toEqual([
        "srv_hidden",
        "srv_open",
      ])

      const ownerView = await userProfile.getPublicProfileCardInputs(db, "bot_a1", "owner_a")
    expect(ownerView.profile).toMatchObject({
      id: "bot_a1",
      name: "Stealth",
      discriminator: "6011",
      aboutMe: "Secret CLI agent description",
      identity: {
        kind: "bot",
        ownerProfile: { id: "owner_a", handle: "Alice#1001" },
        ownedByViewer: true,
      },
    })
    expect(ownerView.viewerServerIds.sort()).toEqual(["srv_hidden", "srv_open"])
    expect(ownerView.targetServerIds.sort()).toEqual(["srv_hidden", "srv_open"])

    const strangerView = await userProfile.getPublicProfileCardInputs(db, "bot_a1", "stranger_u")
    expect(strangerView.profile?.identity).toMatchObject({
      kind: "bot",
      ownerProfile: { id: "owner_a", handle: "Alice#1001" },
      ownedByViewer: false,
    })
    expect(strangerView.viewerServerIds.sort()).toEqual(["srv_hidden", "srv_open"])
    expect(strangerView.targetServerIds.sort()).toEqual(["srv_hidden", "srv_open"])

    const selfView = await userProfile.getPublicProfileCardInputs(db, "owner_a", "owner_a")
    expect(selfView.profile).toMatchObject({
      id: "owner_a",
      name: "Alice",
      identity: { kind: "human" },
    })
    expect(selfView.viewerServerIds.sort()).toEqual(["srv_hidden", "srv_open"])
    expect(selfView.targetServerIds).toEqual(selfView.viewerServerIds)

    const missingView = await userProfile.getPublicProfileCardInputs(db, "u_missing", "owner_a")
    expect(missingView.profile).toBeNull()

    sqlite.close()
  })
})
