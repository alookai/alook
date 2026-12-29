import { QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import {
  canonicalChannelMembershipRow,
  canonicalChannelRow,
  canonicalServerRow,
  serverMembershipKey,
} from "@/lib/community-db/schema"
import { restoreCommunityCollections } from "@/lib/community-db/sync"
import { auxiliaryWindowScopeKey } from "@/lib/community/auxiliary-window-contract"
import { displayWindowComplete, readDisplayWindow } from "@/lib/community/navigation/display-window-persistence"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { applyTypingIndicator } from "@/lib/community/messages/typing"
import { communityKeys } from "@/lib/query-keys"
import { reconcileNonServerFriendBotVisibility } from "@/lib/community-db/sync-retire"
import {
  applyBotVisibilityTransition,
  hasVisibleBotServerCache,
  pruneBotMarksQueries,
  pruneBotTasksForRemovedBots,
  pruneSidebarFollowingBots,
  retireBotCaches,
} from "./bot-cache-lifecycle"

describe("bot-cache-lifecycle SSOT", () => {
  it(
    "retires bot, server, and channel caches fail-closed while preserving unrelated scopes and catching disk errors",
    async () => {
    const owner = await createCommunityQueryOwner("u_owner")
    const { client, registry } = owner
    const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)

    // Empty scopes is a no-op.
    await retireBotCaches(registry, [])
    expect(retireSpy).not.toHaveBeenCalled()

    // Seed bot directories, marks, wake triggers, and admin channels.
    const marksKey = communityKeys.botMarks("bot_1")
    const wakeKey = communityKeys.botWakeTriggers("bot_1")
    const notifSrvKey = communityKeys.botNotificationSetting("bot_1", "server", "srv_1")
    const notifChKey = communityKeys.botNotificationSetting("bot_1", "channel", "ch_1")
    const notifOtherKey = communityKeys.botNotificationSetting("bot_1", "channel", "ch_keep")
    const memKey = communityKeys.botMemberships("bot_1")
    const adminKey = communityKeys.adminChannels("srv_1")
    client.setQueryData(marksKey, {
      marked: [
        { id: "mk_ch", serverId: "srv_1", channelId: "ch_1", m: { id: "m_1" } },
        { id: "mk_parent", serverId: "srv_1", channelId: "th_1", parentChannelId: "ch_1", m: { id: "m_2" } },
        { id: "mk_srv", serverId: "srv_1", channelId: "ch_other", m: { id: "m_3" } },
        { id: "mk_keep", serverId: "srv_2", channelId: "ch_keep", m: { id: "m_4" } },
      ],
    })
    client.setQueryData(wakeKey, { triggers: [] })
    client.setQueryData(notifSrvKey, { level: "all", serverId: "srv_1" })
    client.setQueryData(notifChKey, { level: "mentions", serverId: "srv_1" })
    client.setQueryData(notifOtherKey, { level: "all", serverId: "srv_2" })
    client.setQueryData(memKey, {
      servers: [{ id: "srv_1", channels: [{ channelId: "ch_1" }] }],
    })
    client.setQueryData(adminKey, { channels: [{ id: "ch_1" }] })

    // Prune a single soft-deleted message from bot marks.
    pruneBotMarksQueries(client, (mark) => mark.m?.id === "m_1")
    expect(
      (client.getQueryData<{ marked: Array<{ id: string }> }>(marksKey)?.marked ?? []).map((m) => m.id),
    ).toEqual(["mk_parent", "mk_srv", "mk_keep"])

    // Channel deletion retires matching channel notification, admin-channels, memberships, and parentChannelId marks.
    await retireBotCaches(registry, { kind: "channel", channelId: "ch_1" })
    expect(client.getQueryState(notifChKey)?.status).toBe("error")
    expect(client.getQueryState(adminKey)?.status).toBe("error")
    expect(client.getQueryState(memKey)?.status).toBe("error")
    expect(
      (client.getQueryData<{ marked: Array<{ id: string }> }>(marksKey)?.marked ?? []).map((m) => m.id),
    ).toEqual(["mk_srv", "mk_keep"])
    expect(client.getQueryData(notifOtherKey)).toEqual({ level: "all", serverId: "srv_2" })

    // Server deletion prunes server marks, retires server notification scope,
    // and cancels unrelated in-flight memberships fetches.
    const inflightMemKey = communityKeys.botMemberships("bot_other")
    void client
      .query({ queryKey: inflightMemKey, queryFn: () => new Promise(() => undefined) })
      .catch(() => undefined)
    const inflightMemQuery = client.getQueryCache().find({ queryKey: inflightMemKey, exact: true })!
    const cancelSpy = vi.spyOn(inflightMemQuery, "cancel")
    await retireBotCaches(registry, { kind: "server", serverId: "srv_1" })
    expect(cancelSpy).toHaveBeenCalledWith({ revert: true })
    expect(client.getQueryState(notifSrvKey)?.status).toBe("error")
    expect(
      (client.getQueryData<{ marked: Array<{ id: string }> }>(marksKey)?.marked ?? []).map((m) => m.id),
    ).toEqual(["mk_keep"])

    // Bot deletion retires wake-triggers + marks + remaining notifications, and catches disk errors safely.
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => undefined)
    retireSpy.mockRejectedValueOnce(new Error("idb unavailable"))
    const kept = client.getQueryCache().find({ queryKey: wakeKey, exact: true })
    await retireBotCaches(registry, [{ kind: "bot", id: "bot_1" }], kept)
    expect(client.getQueryData(wakeKey)).toBeUndefined()
    expect(client.getQueryState(wakeKey)?.status).not.toBe("error")
    expect(client.getQueryState(marksKey)?.status).toBe("error")
    expect(consoleSpy).toHaveBeenCalled()
    consoleSpy.mockRestore()

    // Inactive registry returns cleanly without retiring disk.
    retireSpy.mockClear()
    owner.runtime.lifecycle.setState((s) => ({ ...s, active: false }))
    await retireBotCaches(registry, [{ kind: "bot", id: "bot_1" }])
    expect(retireSpy).not.toHaveBeenCalled()
    client.clear()
  })

  it(
    "applies Hide My Bots transitions across server-scoped, Group DM, warm-human, own-bot, and unmask paths",
    async () => {
    const owner = await createCommunityQueryOwner("u_viewer")
    const { client, registry } = owner
    const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)

    await writeCommunityCollectionChanges(registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "ch_s1", serverId: "srv_1", name: "general", type: "text" })),
      canonicalChannelRow(channelResourceFixture({ id: "ch_gdm", serverId: null, name: "group", type: "group_dm" })),
    ])
    await writeCommunityCollectionChanges(registry, "serverMemberships", [
      {
        id: serverMembershipKey("srv_1", "bot_x"),
        serverId: "srv_1", userId: "bot_x", memberId: "m_s1", role: "member", viewer: false,
      },
      {
        id: serverMembershipKey("srv_2", "bot_x"),
        serverId: "srv_2", userId: "bot_x", memberId: "m_s2", role: "member", viewer: false,
      },
    ])
    await writeCommunityCollectionChanges(registry, "channelMemberships", [
      canonicalChannelMembershipRow("ch_gdm", "bot_x", "access", { source: "explicit" }),
    ])

    // Ordinary human profile update without any cached bot state is a zero-work no-op.
    applyBotVisibilityTransition(registry, { userId: "human_1", nextKind: "human", prevKind: "human" })
    expect(retireSpy).not.toHaveBeenCalled()

    // Seed cross-server + Group DM caches + active bot cards + typing indicators.
    const s1Members = communityKeys.members("srv_1")
    const s2Members = communityKeys.members("srv_2")
    const gdmAddable = communityKeys.channelAddableMembers("ch_gdm")
    const s1Card = communityKeys.profile("bot_x", "srv_1")
    const s2Card = communityKeys.profile("bot_x", "srv_2")
    const s1Bans = communityKeys.bans("srv_1")
    client.setQueryData(s1Members, {
      pages: [{
        members: [{ userId: "bot_x", isBot: true, statusEmoji: "⚡", addRestrictedReason: "owner_not_in_channel" }],
      }],
    })
    client.setQueryData(s2Members, {
      pages: [{ members: [{ userId: "bot_x", isBot: true, statusEmoji: "⚡" }] }],
    })
    client.setQueryData(gdmAddable, {
      serverId: null,
      members: [{ userId: "bot_x", isBot: true, addRestrictedReason: "owner_not_in_channel" }],
    })
    const cardFixture = {
      id: "bot_x", name: "BotX", discriminator: "1234", image: null, avatarVersion: 0,
      aboutMe: "secret bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      mutualServers: 1, kind: "bot" as const, ownedByViewer: false,
    }
    client.setQueryData(s1Card, cardFixture)
    client.setQueryData(s2Card, cardFixture)
    client.setQueryData(s1Bans, { bans: [] })
    applyTypingIndicator(client, "ch:ch_s1", "bot_x", "BotX")
    const cardObs = new QueryObserver(client, { queryKey: s1Card, staleTime: Infinity, enabled: true })
    const unsubCard = cardObs.subscribe(() => undefined)

    try {
      // 1. Server-scoped hide only scrubs srv_1 and leaves srv_2 + Group DM untouched.
      applyBotVisibilityTransition(registry, { userId: "bot_x", nextKind: "human", serverId: "srv_1" })
      const s1First = (
        client.getQueryData<{ pages: Array<{ members: Array<Record<string, unknown>> }> }>(s1Members)
      )?.pages[0]?.members[0]
      expect(s1First).toMatchObject({ userId: "bot_x", isBot: false })
      expect("addRestrictedReason" in (s1First ?? {})).toBe(false)
      expect(client.getQueryData(s1Card)).toMatchObject({ kind: "human", aboutMe: "", statusEmoji: null })
      expect(client.getQueryData(s2Card)).toMatchObject({ kind: "bot", aboutMe: "secret bio" })
      expect(owner.runtime.ui.get().typingByScope.get("ch:ch_s1")?.has("bot_x")).toBeFalsy()
      expect(retireSpy).toHaveBeenCalledWith([
        { kind: "server-member", serverId: "srv_1", memberId: "m_s1" },
        { kind: "user-visibility", id: "bot_x" },
      ])

      // 2. Global hide with warm prevKind="human" detects cached Group DM + srv_2 bot state and retires channel-member.
      retireSpy.mockClear()
      applyBotVisibilityTransition(registry, { userId: "bot_x", nextKind: "human", prevKind: "human" })
      expect(
        (client.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmAddable))?.members[0],
      ).toEqual({ userId: "bot_x", isBot: false, statusEmoji: undefined, statusText: undefined })
      expect(retireSpy).toHaveBeenCalledWith(expect.arrayContaining([
        { kind: "server-member", serverId: "srv_2", memberId: "m_s2" },
        { kind: "channel-member", channelId: "ch_gdm", userId: "bot_x", relation: "access" },
        { kind: "user-visibility", id: "bot_x" },
      ]))

      // 2b. R5-P0-2: Cold member list (user absent from serverMemberships) still emits user-visibility retirement
      // so persisted IDB channel-permissions windows referencing the hidden bot are invalidated.
      retireSpy.mockClear()
      applyBotVisibilityTransition(registry, { userId: "bot_cold_idb", nextKind: "human", serverId: "srv_1" })
      expect(retireSpy).toHaveBeenCalledWith([{ kind: "user-visibility", id: "bot_cold_idb" }])

      // 2c. R5-R2 P1-B: Global hide on cold profile (prevKind === undefined, cold memory cache) still emits
      // user-visibility disk retirement, while warm prevKind === "human" with loaded channel-permissions scrubs
      // noAccessUserIds/readOnlyUserIds and retires IDB.
      retireSpy.mockClear()
      applyBotVisibilityTransition(registry, { userId: "bot_cold_global", nextKind: "human", prevKind: undefined })
      expect(retireSpy).toHaveBeenCalledWith([{ kind: "user-visibility", id: "bot_cold_global" }])

      const warmPermKey = communityKeys.channelPermissions("ch_s1")
      client.setQueryData(warmPermKey, {
        channelId: "ch_s1",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: ["bot_warm_perm"],
      })
      const warmPermObs = new QueryObserver(client, { queryKey: warmPermKey, staleTime: Infinity, enabled: true })
      const unsubWarmPerm = warmPermObs.subscribe(() => undefined)
      try {
        retireSpy.mockClear()
        applyBotVisibilityTransition(registry, { userId: "bot_warm_perm", nextKind: "human", prevKind: "human" })
        expect(client.getQueryData(warmPermKey)).toMatchObject({ noAccessUserIds: [] })
        expect(retireSpy).toHaveBeenCalledWith([{ kind: "user-visibility", id: "bot_warm_perm" }])
      } finally {
        unsubWarmPerm()
      }

      // 3. Unmask (nextKind: "bot") invalidates masked human cards and member lists without scrubbing.
      const invSpy = vi.spyOn(client, "invalidateQueries")
      applyBotVisibilityTransition(registry, { userId: "bot_x", nextKind: "bot", prevKind: "human" })
      expect(invSpy).toHaveBeenCalledWith(
        { queryKey: communityKeys.profile("bot_x") },
        { cancelRefetch: false },
      )
    } finally {
      unsubCard()
      client.clear()
    }
  })

  it("prunes sidebar following-bots by server, DM, channel, and bot ID, and prunes removed-bot tasks", async () => {
    const owner = await createCommunityQueryOwner("u_viewer")
    const { client } = owner
    const srvKey = communityKeys.serverFollowingBots("srv_1")
    const dmKey = communityKeys.dmFollowingBots()
    client.setQueryData(srvKey, {
      channels: {
        ch_1: [{ id: "b_1" }, { id: "b_2" }],
        ch_2: [{ id: "b_1" }],
      },
    })
    client.setQueryData(dmKey, { channels: { dm_1: [{ id: "b_1" }] } })

    pruneSidebarFollowingBots(client, { botId: "b_1", serverId: "srv_1", channelIds: ["ch_1"] })
    expect(client.getQueryData(srvKey)).toEqual({ channels: { ch_1: [{ id: "b_2" }], ch_2: [{ id: "b_1" }] } })

    pruneSidebarFollowingBots(client, { channelIds: ["ch_2"] })
    expect(client.getQueryData(srvKey)).toEqual({ channels: { ch_1: [{ id: "b_2" }] } })

    pruneSidebarFollowingBots(client, { botId: "b_1", serverId: null })
    expect(client.getQueryData(dmKey)).toEqual({ channels: {} })

    client.setQueryData(communityKeys.botTasks(), {
      tasks: [
        { messageId: "m_1", participants: [{ botId: "b_1" }, { botId: "b_2" }] },
        { messageId: "m_2", participants: [{ botId: "b_1" }] },
      ],
    })
    expect(pruneBotTasksForRemovedBots(client, ["b_1"])).toBe(true)
    expect(client.getQueryData<{ tasks: Array<{ messageId: string; participants: Array<{ botId: string }> }> }>(
      communityKeys.botTasks(),
    )?.tasks).toEqual([{ messageId: "m_1", participants: [{ botId: "b_2" }] }])
    client.clear()
  })

  it(
    "R4-P0-1 & R4-P1-2: cold Hide My Bots scrubs surfaces without breaking humans or explicit overrides",
    async () => {
      const owner = await createCommunityQueryOwner("u_viewer")
      const { client, registry } = owner
      await writeCommunityCollectionChanges(registry, "channels", [
        canonicalChannelRow(channelResourceFixture({ id: "ch_active", serverId: "srv_1", name: "a", type: "text" })),
        canonicalChannelRow(channelResourceFixture({ id: "ch_inactive", serverId: "srv_1", name: "b", type: "text" })),
      ])

      const activePermKey = communityKeys.channelPermissions("ch_active")
      const activePermReadOnlyKey = communityKeys.channelPermissions("ch_readonly_only")
      const activeAdminsOnlyKey = communityKeys.channelPermissions("ch_admins_only")
      const activeNoAccessKey = communityKeys.channelPermissions("ch_no_access_only")
      const inactivePermKey = communityKeys.channelPermissions("ch_inactive")
      const activeBanKey = communityKeys.bans("srv_1")
      const activePostersKey = communityKeys.channelPosters("ch_active")

      // Explicit override on bot_cold (must flip kind -> "human" while KEEPING bot_cold in readOnlyUserIds!)
      // and explicit human override on u_human_ovr.
      client.setQueryData(activePermKey, {
        channelId: "ch_active",
        postingPolicy: "everyone",
        botDefaultPermission: "read",
        overrides: [
          { userId: "bot_cold", permission: "read", kind: "bot" },
          { userId: "u_human_ovr", permission: "read", kind: "human" },
        ],
        readOnlyUserIds: ["bot_cold", "u_human_ovr"],
        noAccessUserIds: [],
      })
      // Implicit botDefaultPermission: "read" (no override) -> must strip bot_cold from readOnlyUserIds.
      client.setQueryData(activePermReadOnlyKey, {
        channelId: "ch_readonly_only",
        postingPolicy: "everyone",
        botDefaultPermission: "read",
        overrides: [],
        readOnlyUserIds: ["bot_cold", "bot_other"],
        noAccessUserIds: [],
      })
      // Implicit botDefaultPermission: "none" (no override) -> must strip bot_cold from noAccessUserIds.
      client.setQueryData(activeNoAccessKey, {
        channelId: "ch_no_access_only",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: ["bot_cold", "bot_other"],
      })
      // admins_only channel with normal human u_human_ro -> MUST NOT trigger hasBotState or strip readOnlyUserIds.
      client.setQueryData(activeAdminsOnlyKey, {
        channelId: "ch_admins_only",
        postingPolicy: "admins_only",
        botDefaultPermission: "read",
        overrides: [],
        readOnlyUserIds: ["u_human_ro"],
        noAccessUserIds: [],
      })
      client.setQueryData(inactivePermKey, {
        channelId: "ch_inactive",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: ["bot_cold"],
      })
      client.setQueryData(activeBanKey, {
        serverId: "srv_1",
        bans: [{ userId: "bot_cold", isBot: true }, { userId: "human_ban", isBot: false }],
      })
      client.setQueryData(activePostersKey, {
        posters: [
          { userId: "bot_cold", isBot: true, kind: "bot" },
          { userId: "human_poster", isBot: false, kind: "human" },
        ],
      })

      const unsubs = [
        activePermKey,
        activePermReadOnlyKey,
        activeNoAccessKey,
        activeAdminsOnlyKey,
        activeBanKey,
        activePostersKey,
      ].map((queryKey) =>
        new QueryObserver(client, { queryKey, staleTime: Infinity, enabled: true }).subscribe(() => undefined),
      )
      const invSpy = vi.spyOn(client, "invalidateQueries")

      try {
        // R4-P1-2: Normal humans in bans, admins_only channels, or explicit perm_read overrides
        // stay a zero-work early-return and NEVER get stripped from readOnlyUserIds.
        applyBotVisibilityTransition(registry, { userId: "human_ban", nextKind: "human", prevKind: "human" })
        applyBotVisibilityTransition(registry, { userId: "u_human_ro", nextKind: "human", prevKind: "human" })
        applyBotVisibilityTransition(registry, { userId: "u_human_ovr", nextKind: "human", prevKind: "human" })
        expect(invSpy).not.toHaveBeenCalled()
        expect(client.getQueryState(inactivePermKey)).toBeDefined()
        expect(client.getQueryData(activeAdminsOnlyKey)).toMatchObject({ readOnlyUserIds: ["u_human_ro"] })
        expect(client.getQueryData(activePermKey)).toMatchObject({ readOnlyUserIds: ["bot_cold", "u_human_ovr"] })

        // Cold profile (absent from collections.profiles) referencing bot_cold ONLY in permissions/bans/posters
        // MUST NOT early-return: active surfaces are synchronously scrubbed & invalidated, inactive ones removed.
        applyBotVisibilityTransition(registry, { userId: "bot_cold", nextKind: "human" })

        // Explicit override preserves bot_cold in readOnlyUserIds while masking override.kind -> "human".
        expect(client.getQueryData(activePermKey)).toMatchObject({
          overrides: [
            { userId: "bot_cold", permission: "read", kind: "human" },
            { userId: "u_human_ovr", permission: "read", kind: "human" },
          ],
          readOnlyUserIds: ["bot_cold", "u_human_ovr"],
        })
        // Implicit botDefaultPermission channels strip bot_cold cleanly.
        expect(client.getQueryData(activePermReadOnlyKey)).toMatchObject({ readOnlyUserIds: ["bot_other"] })
        expect(client.getQueryData(activeNoAccessKey)).toMatchObject({ noAccessUserIds: ["bot_other"] })
        expect(client.getQueryData(activeBanKey)).toMatchObject({
          bans: [{ userId: "bot_cold", isBot: false }, { userId: "human_ban", isBot: false }],
        })
        expect(client.getQueryData(activePostersKey)).toMatchObject({
          posters: [
            { userId: "bot_cold", isBot: false, kind: "human" },
            { userId: "human_poster", isBot: false, kind: "human" },
          ],
        })
        expect(client.getQueryState(inactivePermKey)).toBeUndefined()
        expect(invSpy).toHaveBeenCalledWith(
          { queryKey: activePermKey, exact: true, refetchType: "active" },
          { cancelRefetch: true },
        )
        expect(invSpy).toHaveBeenCalledWith(
          { queryKey: activeBanKey, exact: true, refetchType: "active" },
          { cancelRefetch: true },
        )
        expect(invSpy).toHaveBeenCalledWith(
          { queryKey: activePostersKey, exact: true, refetchType: "active" },
          { cancelRefetch: true },
        )
      } finally {
        invSpy.mockRestore()
        for (const unsub of unsubs) unsub()
        client.clear()
      }
    },
  )

  it(
    "R4-P1-4: channel and server retirement prunes botTasks, removes deleted task details, and refreshes thread-only",
    async () => {
      const owner = await createCommunityQueryOwner("u_owner")
      const { client, registry } = owner
      vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)
      await writeCommunityCollectionChanges(registry, "channels", [
        canonicalChannelRow(channelResourceFixture({ id: "ch_del", serverId: "srv_1", name: "del", type: "text" })),
        canonicalChannelRow(channelResourceFixture({
          id: "th_child", serverId: "srv_1", name: "child", type: "thread", parentChannelId: "ch_del",
        })),
        canonicalChannelRow(channelResourceFixture({ id: "ch_srv1", serverId: "srv_1", name: "other", type: "text" })),
        canonicalChannelRow(channelResourceFixture({ id: "ch_keep", serverId: "srv_2", name: "keep", type: "text" })),
      ])

      client.setQueryData(communityKeys.botTasks(), {
        tasks: [
          { id: "t1", messageId: "m_ch", channelId: "ch_del", serverId: "srv_1", participants: [] },
          { id: "t2", messageId: "m_th", channelId: "th_child", serverId: "srv_1", participants: [] },
          { id: "t3", messageId: "m_srv", channelId: "ch_srv1", serverId: "srv_1", participants: [] },
          { id: "t4", messageId: "m_keep", channelId: "ch_keep", serverId: "srv_2", participants: [] },
        ],
      })
      client.setQueryData(communityKeys.botTaskDetail("m_ch"), {
        pages: [{ task: { messageId: "m_ch", channelId: "ch_del", serverId: "srv_1" } }],
        pageParams: [null],
      })
      client.setQueryData(communityKeys.botTaskDetail("m_th"), {
        pages: [{ task: { messageId: "m_th", channelId: "th_child", serverId: "srv_1" } }],
        pageParams: [null],
      })
      client.setQueryData(communityKeys.botTaskDetail("m_srv"), {
        pages: [{ task: { messageId: "m_srv", channelId: "ch_srv1", serverId: "srv_1" } }],
        pageParams: [null],
      })
      const keepDetailKey = communityKeys.botTaskDetail("m_keep")
      client.setQueryData(keepDetailKey, {
        pages: [{
          task: { messageId: "m_keep", channelId: "ch_keep", serverId: "srv_2" },
          threadChannelId: "th_attached",
          replyChannelId: "th_attached",
        }],
        pageParams: [null],
      })

      // 1. Channel deletion removes ch_del and its child thread tasks & open detail caches.
      await retireBotCaches(registry, { kind: "channel", channelId: "ch_del" })
      expect(
        client.getQueryData<{ tasks: Array<{ messageId: string }> }>(communityKeys.botTasks())?.tasks.map(
          (t) => t.messageId,
        ),
      ).toEqual(["m_srv", "m_keep"])
      expect(client.getQueryState(communityKeys.botTaskDetail("m_ch"))).toBeUndefined()
      expect(client.getQueryState(communityKeys.botTaskDetail("m_th"))).toBeUndefined()
      expect(client.getQueryState(keepDetailKey)).toBeDefined()

      // 2. Deleting only the attached reply thread keeps m_keep's detail query and invalidates it.
      const invSpy = vi.spyOn(client, "invalidateQueries")
      await retireBotCaches(registry, { kind: "channel", channelId: "th_attached" })
      expect(client.getQueryState(keepDetailKey)).toBeDefined()
      expect(invSpy).toHaveBeenCalledWith(
        { queryKey: keepDetailKey, exact: true, refetchType: "active" },
        { cancelRefetch: true },
      )
      invSpy.mockRestore()

      // 3. Server deletion removes srv_1 tasks and detail while preserving srv_2.
      await retireBotCaches(registry, { kind: "server", serverId: "srv_1" })
      expect(
        client.getQueryData<{ tasks: Array<{ messageId: string }> }>(communityKeys.botTasks())?.tasks.map(
          (t) => t.messageId,
        ),
      ).toEqual(["m_keep"])
      expect(client.getQueryState(communityKeys.botTaskDetail("m_srv"))).toBeUndefined()
      expect(client.getQueryState(keepDetailKey)).toBeDefined()
      client.clear()
    },
  )

  describe("#541 Item 3: Web Hide My Bots cross-surface & IDB cold-recovery invariant matrix", () => {
    it("isolates server-scoped hide from non-server surfaces, then global hide scrubs all 4 surfaces", async () => {
      const owner = await createCommunityQueryOwner("u_viewer")
      const { client, registry } = owner
      const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)
      const mkCard = (id: string, name: string, extra: Record<string, unknown>) => ({
        id, name, discriminator: "1111", image: null, avatarVersion: 0, bannerColor: null,
        statusEmoji: "⚡", statusText: "Working", mutualServers: 1, kind: "bot", ...extra,
      })
      const mkAddable = (serverId: string | null) => ({
        serverId,
        members: [
          { userId: "b_hidden", isBot: true, addRestrictedReason: "owner_not_in_channel" },
          { userId: "b_unfriended", isBot: true, addRestrictedReason: "owner_not_in_channel" },
        ],
      })
      const expectAddableMasked = (key: readonly unknown[], expectedBot: boolean) => {
        const rows = client.getQueryData<{ members: Array<Record<string, unknown>> }>(key)?.members ?? []
        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) {
          expect(row.isBot).toBe(expectedBot)
          expect("addRestrictedReason" in row).toBe(expectedBot)
        }
      }
      try {
        await writeCommunityCollectionChanges(registry, "channels", [
          canonicalChannelRow(channelResourceFixture({ id: "ch_s1", serverId: "srv_1", name: "gen", type: "text" })),
          canonicalChannelRow(channelResourceFixture({ id: "ch_gdm", serverId: null, name: "crew", type: "group_dm" })),
          canonicalChannelRow(channelResourceFixture({
            id: "th_gdm_cold", serverId: null, name: "side", type: "thread", parentChannelId: "gdm_missing",
          })),
          canonicalChannelRow(channelResourceFixture({ id: "dm_unfriended", serverId: null, name: null, type: "dm" })),
        ])
        const membersKey = communityKeys.members("srv_1")
        const s1Addable = communityKeys.channelAddableMembers("ch_s1")
        const nonServerAddables = ["ch_gdm", "th_gdm_cold", "dm_unfriended"].map((id) =>
          communityKeys.channelAddableMembers(id),
        )
        const permsKey = communityKeys.channelPermissions("ch_s1")
        const postersKey = communityKeys.channelPosters("ch_s1")
        const bansKey = communityKeys.bans("srv_1")
        const hiddenSrvCard = communityKeys.profile("b_hidden", "srv_1")
        const hiddenDmCard = communityKeys.profile("b_hidden", null)
        const ownSrvCard = communityKeys.profile("b_own", "srv_1")
        const ownDmCard = communityKeys.profile("b_own", null)

        client.setQueryData(membersKey, {
          pages: [{
            members: [
              { userId: "b_hidden", isBot: true, statusEmoji: "⚡", addRestrictedReason: "owner_not_in_channel" },
              { userId: "b_own", isBot: true, statusEmoji: "⚡" },
              { userId: "u_human", isBot: false, statusEmoji: "🏖️", statusText: "Vacation" },
              { userId: "b_unfriended", isBot: true, statusEmoji: "⚡", addRestrictedReason: "owner_not_in_channel" },
            ],
          }],
        })
        client.setQueryData(s1Addable, mkAddable("srv_1"))
        for (const key of nonServerAddables) client.setQueryData(key, mkAddable(null))
        client.setQueryData(permsKey, {
          channelId: "ch_s1", postingPolicy: "everyone", botDefaultPermission: "none",
          overrides: [
            { userId: "b_hidden", permission: "read", kind: "bot" },
            { userId: "u_human", permission: "read", kind: "human" },
          ],
          readOnlyUserIds: [], noAccessUserIds: ["b_unfriended"],
        })
        client.setQueryData(postersKey, {
          posters: [
            { userId: "b_hidden", isBot: true, kind: "bot" },
            { userId: "u_human", isBot: false, kind: "human" },
          ],
        })
        client.setQueryData(bansKey, {
          bans: [{ userId: "b_hidden", isBot: true }, { userId: "u_human", isBot: false }],
        })
        const hiddenCard = mkCard("b_hidden", "Hidden", {
          aboutMe: "secret", ownedByViewer: false, runtime: "claude",
          ownerProfile: { id: "u_alice", handle: "Alice#0001" },
        })
        const ownCard = mkCard("b_own", "Own", {
          aboutMe: "own bio", ownedByViewer: true, runtime: "codex",
          ownerProfile: { id: "u_viewer", handle: "Viewer#0001" },
        })
        for (const k of [hiddenSrvCard, hiddenDmCard]) client.setQueryData(k, hiddenCard)
        for (const k of [ownSrvCard, ownDmCard]) client.setQueryData(k, ownCard)
        for (const chId of ["ch_s1", "ch_gdm", "th_gdm_cold", "dm_unfriended"]) {
          applyTypingIndicator(client, `ch:${chId}`, "b_hidden", "Hidden")
        }

        const unsubs = [hiddenSrvCard, hiddenDmCard, permsKey, postersKey, bansKey].map((k) =>
          new QueryObserver(client, { queryKey: k, staleTime: Infinity, enabled: true }).subscribe(() => undefined),
        )
        try {
          // Phase 1: server-scoped hide (srv_1) scrubs ONLY srv_1 surfaces; non-server surfaces stay untouched.
          for (const userId of ["b_hidden", "b_unfriended"]) {
            applyBotVisibilityTransition(registry, { userId, nextKind: "human", prevKind: "bot", serverId: "srv_1" })
          }
          applyBotVisibilityTransition(registry, {
            userId: "b_own", nextKind: "human", prevKind: "bot", serverId: "srv_1", preserveOwnGlobalBot: true,
          })
          applyBotVisibilityTransition(registry, { userId: "u_human", nextKind: "human", prevKind: "human" })

          const memberRows =
            client.getQueryData<{ pages: Array<{ members: Array<Record<string, unknown>> }> }>(membersKey)
              ?.pages[0]?.members ?? []
          const byUid = new Map(memberRows.map((m) => [String(m.userId), m]))
          for (const uid of ["b_hidden", "b_unfriended", "b_own"]) {
            expect(byUid.get(uid)).toEqual({ userId: uid, isBot: false, statusEmoji: undefined, statusText: undefined })
          }
          expect(byUid.get("u_human")).toEqual({
            userId: "u_human", isBot: false, statusEmoji: "🏖️", statusText: "Vacation",
          })
          const srvCard = client.getQueryData<Record<string, unknown>>(hiddenSrvCard)
          expect(srvCard).toMatchObject({ kind: "human", aboutMe: "", statusEmoji: null, statusText: null })
          expect(srvCard?.runtime).toBeUndefined()
          expect(srvCard?.ownerProfile).toBeUndefined()
          expect(client.getQueryData(ownSrvCard)).toMatchObject({
            kind: "bot", aboutMe: "own bio", ownedByViewer: true, runtime: "codex",
          })
          expectAddableMasked(s1Addable, false)
          expect(client.getQueryData(permsKey)).toMatchObject({
            overrides: [
              { userId: "b_hidden", permission: "read", kind: "human" },
              { userId: "u_human", permission: "read", kind: "human" },
            ],
            noAccessUserIds: [],
          })
          expect(client.getQueryData(postersKey)).toMatchObject({
            posters: [
              { userId: "b_hidden", isBot: false, kind: "human" },
              { userId: "u_human", isBot: false, kind: "human" },
            ],
          })
          expect(client.getQueryData(bansKey)).toMatchObject({
            bans: [{ userId: "b_hidden", isBot: false }, { userId: "u_human", isBot: false }],
          })
          expect(owner.runtime.ui.get().typingByScope.get("ch:ch_s1")?.has("b_hidden")).toBeFalsy()
          for (const id of ["b_hidden", "b_unfriended"]) {
            expect(retireSpy).toHaveBeenCalledWith(expect.arrayContaining([{ kind: "user-visibility", id }]))
          }
          expect(client.getQueryData(hiddenDmCard)).toMatchObject({ kind: "bot", aboutMe: "secret" })
          for (const key of nonServerAddables) expectAddableMasked(key, true)
          expect(owner.runtime.ui.get().typingByScope.get("ch:ch_gdm")?.has("b_hidden")).toBe(true)

          // Phase 2: global hide (serverId: undefined) scrubs all non-server surfaces while preserving ownDmCard.
          for (const userId of ["b_hidden", "b_unfriended"]) {
            applyBotVisibilityTransition(registry, { userId, nextKind: "human", prevKind: "bot" })
          }
          applyBotVisibilityTransition(registry, {
            userId: "b_own", nextKind: "human", prevKind: "bot", preserveOwnGlobalBot: true,
          })
          const dmCard = client.getQueryData<Record<string, unknown>>(hiddenDmCard)
          expect(dmCard).toMatchObject({ kind: "human", aboutMe: "", statusEmoji: null, statusText: null })
          expect(dmCard?.runtime).toBeUndefined()
          expect(dmCard?.ownerProfile).toBeUndefined()
          expect(client.getQueryData(ownDmCard)).toMatchObject({
            kind: "bot", aboutMe: "own bio", ownedByViewer: true, runtime: "codex",
          })
          for (const key of nonServerAddables) expectAddableMasked(key, false)
          for (const chId of ["ch_gdm", "th_gdm_cold", "dm_unfriended"]) {
            expect(owner.runtime.ui.get().typingByScope.get(`ch:${chId}`)?.has("b_hidden")).toBeFalsy()
          }
        } finally {
          for (const unsub of unsubs) unsub()
        }
      } finally {
        client.clear()
      }
    })

    it("IDB cold-recovery JSON round-trip: blocks stale Working, keeps human pending, retires perms", async () => {
      const owner = await createCommunityQueryOwner("u_viewer")
      const { client, registry, runtime } = owner
      try {
        // 1. Masked human round-trip blocks stale disk Working; human pending survives, bot/cold Working clears.
        writeCommunityProfilePatches([{
          id: "b_disk",
          identityAbout: { name: "DiskBot", discriminator: "5555", kind: "human" },
          avatar: { avatar: null, avatarVersion: 2 },
        }], registry)
        expect(JSON.parse(JSON.stringify(registry.collections.profiles.get("b_disk")))).toMatchObject({
          statusEmoji: null, statusText: null, ownerUserId: null, botRuntime: null,
        })
        await restoreCommunityCollections(registry, {
          profiles: {
            rows: [{
              id: "b_disk", name: "DiskBot", discriminator: "5555", avatar: null, avatarVersion: 1,
              kind: "bot", ownerUserId: "u_bob", ownerHandle: "Bob#0002", ownedByViewer: false,
              botRuntime: "claude", aboutMe: "secret disk bio", statusEmoji: "⚡", statusText: "Working",
            }],
            updatedAt: Date.now() - 10_000,
          },
        })
        expect(registry.collections.profiles.get("b_disk")).toMatchObject({
          kind: "human", ownerUserId: null, ownerHandle: null, ownedByViewer: false,
          botRuntime: null, aboutMe: "", statusEmoji: null, statusText: null,
        })

        writeCommunityProfilePatches([
          { id: "u_pending_human", status: { statusEmoji: "🏖️", statusText: "Vacation" } },
          { id: "b_cold_work", status: { statusEmoji: "⚡", statusText: "Working" } },
          {
            id: "b_pending_work",
            identityAbout: { name: "PendingWork", discriminator: "0002", kind: "bot", ownerUserId: "u_bob" },
            avatar: { avatar: null, avatarVersion: 0 },
            status: { statusEmoji: "⚡", statusText: "Working" },
          },
        ], registry)
        writeCommunityProfilePatches([
          {
            id: "u_pending_human",
            identityAbout: { name: "PendingHuman", discriminator: "0001", kind: "human" },
            avatar: { avatar: null, avatarVersion: 0 },
          },
          {
            id: "b_cold_work",
            identityAbout: { name: "ColdWork", discriminator: "0003", kind: "human" },
            avatar: { avatar: null, avatarVersion: 0 },
          },
          { id: "b_pending_work", identityAbout: { kind: "human" } },
        ], registry)
        expect(registry.collections.profiles.get("u_pending_human")).toMatchObject({
          kind: "human", statusEmoji: "🏖️", statusText: "Vacation",
        })
        expect(registry.collections.profiles.get("b_cold_work")).toMatchObject({
          kind: "human", statusEmoji: null, statusText: null,
        })
        expect(registry.collections.profiles.get("b_pending_work")).toMatchObject({
          kind: "human", ownerUserId: null, statusEmoji: null, statusText: null,
        })

        // 2. Cold global hide retires persisted channel-permissions for both noAccessUserIds and readOnlyUserIds.
        const retiredScopes: Array<Record<string, unknown>> = []
        vi.spyOn(registry, "retireAuxiliaryDisk").mockImplementation(async (scopes) => {
          retiredScopes.push(...(scopes as Array<Record<string, unknown>>))
        })
        for (const userId of ["b_disk", "b_disk_ro"]) {
          applyBotVisibilityTransition(registry, { userId, nextKind: "human", prevKind: undefined })
          expect(retiredScopes).toContainEqual({ kind: "user-visibility", id: userId })
        }
        const win = readDisplayWindow(communityKeys.channelPermissions("ch_perm"), JSON.parse(JSON.stringify({
          channelId: "ch_perm", postingPolicy: "everyone", botDefaultPermission: "none",
          overrides: [], readOnlyUserIds: ["b_disk_ro"], noAccessUserIds: ["b_disk"],
        })))!
        const rows: Parameters<typeof displayWindowComplete>[1] = {
          servers: [canonicalServerRow(serverResourceFixture({ id: "srv_1", ownerId: "u_viewer" }))],
          channels: [canonicalChannelRow(channelResourceFixture({
            id: "ch_perm", serverId: "srv_1", name: "p", type: "text",
          }))],
          serverMemberships: [{
            id: serverMembershipKey("srv_1", "u_viewer"),
            serverId: "srv_1", userId: "u_viewer", memberId: "m_v", role: "owner", viewer: true,
          }],
          channelMemberships: [canonicalChannelMembershipRow("ch_perm", "u_viewer", "access", { source: "explicit" })],
        }
        expect(displayWindowComplete(win, rows, "u_viewer", "community")).toBe(true)
        for (const id of ["b_disk", "b_disk_ro"]) {
          expect(displayWindowComplete(
            win, rows, "u_viewer", "community",
            new Set([auxiliaryWindowScopeKey({ kind: "user-visibility", id })]),
          )).toBe(false)
        }

        // 3. P1-2: cold offline & runtime idle/offline reject stale seedBotActivity without setBotActivity.
        const snap = runtime.ws.actions.beginPresenceSnapshot()
        runtime.ws.actions.setPresence("b_disk", "offline")
        runtime.ws.actions.seedBotActivity(snap, [{ userId: "b_disk", statusEmoji: "⚡", statusText: "Working" }])
        expect(runtime.ws.get().botActivityById.get("b_disk")).toBeNull()

        const rtSnap = runtime.ws.actions.beginPresenceSnapshot()
        runtime.ws.actions.applyBotRuntimeUpdate([
          { botId: "b_rt_idle", machineId: "m_1", online: true, state: "idle", clones: [] },
          { botId: "b_rt_off", machineId: "m_1", online: false, state: "offline", clones: [] },
        ])
        runtime.ws.actions.seedBotActivity(rtSnap, [
          { userId: "b_rt_idle", statusEmoji: "⚡", statusText: "Working" },
          { userId: "b_rt_off", statusEmoji: "⚡", statusText: "Working" },
        ])
        expect(runtime.ws.get().botActivityById.get("b_rt_idle")).toBeNull()
        expect(runtime.ws.get().botActivityById.get("b_rt_off")).toBeNull()
      } finally {
        client.clear()
      }
    })
  })

  it(
    "R6 B-P0-2, B-P1-3 & B-P1-4: reconciles friend Group DM visibility, unhide bans/perms/posters, and server cache",
    async () => {
      const owner = await createCommunityQueryOwner("u_viewer")
      const { client, registry } = owner
      const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)
      await writeCommunityCollectionChanges(registry, "channels", [
        canonicalChannelRow(channelResourceFixture({ id: "ch_s1", serverId: "srv_1", name: "a", type: "text" })),
        canonicalChannelRow(channelResourceFixture({ id: "ch_s2", serverId: "srv_2", name: "b", type: "text" })),
        canonicalChannelRow(channelResourceFixture({ id: "ch_gdm", serverId: null, name: "g", type: "group_dm" })),
      ])
      await writeCommunityCollectionChanges(registry, "channelMemberships", [
        canonicalChannelMembershipRow("ch_gdm", "bot_x", "access", { source: "explicit" }),
      ])
      await writeCommunityCollectionChanges(registry, "serverMemberships", [
        {
          id: serverMembershipKey("srv_2", "bot_x"),
          serverId: "srv_2", userId: "bot_x", memberId: "m_s2", role: "member", viewer: false,
        },
      ])

      const gdmMembersKey = communityKeys.channelMembers("ch_gdm")
      const gdmAddableKey = communityKeys.channelAddableMembers("ch_gdm")
      const srvMembersKey = communityKeys.channelMembers("ch_s1")
      const unscopedProfileKey = communityKeys.profile("bot_x")
      client.setQueryData(gdmMembersKey, {
        serverId: null,
        members: [{
          userId: "bot_x", isBot: true, statusEmoji: "⚡", statusText: "Working",
          addRestrictedReason: "owner_not_in_channel",
        }],
      })
      client.setQueryData(gdmAddableKey, {
        serverId: null,
        members: [{ userId: "bot_x", isBot: true, addRestrictedReason: "owner_not_in_channel" }],
      })
      client.setQueryData(srvMembersKey, {
        serverId: "srv_1",
        members: [{ userId: "bot_x", isBot: true, statusEmoji: "⚡", statusText: "Working" }],
      })
      client.setQueryData(unscopedProfileKey, { id: "bot_x", kind: "bot" })

      // B-P0-2 hide: scrubs serverId===null members + addable-members, retires disk, removes inactive unscoped profile,
      // and leaves server channel members untouched.
      const invSpy = vi.spyOn(client, "invalidateQueries")
      reconcileNonServerFriendBotVisibility(registry, "bot_x", "hide")
      expect(
        (client.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmMembersKey))?.members[0],
      ).toEqual({ userId: "bot_x", isBot: false, statusEmoji: undefined, statusText: undefined })
      expect(
        (client.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmAddableKey))?.members[0],
      ).toEqual({ userId: "bot_x", isBot: false, statusEmoji: undefined, statusText: undefined })
      expect(
        (client.getQueryData<{ members: Array<Record<string, unknown>> }>(srvMembersKey))?.members[0],
      ).toMatchObject({ userId: "bot_x", isBot: true, statusEmoji: "⚡" })
      expect(client.getQueryState(unscopedProfileKey)).toBeUndefined()
      expect(retireSpy).toHaveBeenCalledWith([
        { kind: "user-visibility", id: "bot_x" },
        { kind: "channel-member", channelId: "ch_gdm", userId: "bot_x", relation: "access" },
      ])

      // B-P0-2 restore: invalidates serverId===null channel members & profile without cancelling refetches.
      invSpy.mockClear()
      reconcileNonServerFriendBotVisibility(registry, "bot_x", "restore")
      expect(invSpy).toHaveBeenCalledWith({ queryKey: gdmMembersKey, exact: true }, { cancelRefetch: false })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: unscopedProfileKey }, { cancelRefetch: false })

      // B-P0-2 own bot guard: never scrubs viewer-owned bot on hide.
      await writeCommunityCollectionChanges(registry, "profiles", [{
        id: "bot_own", name: "Own", discriminator: "0001", avatar: null, avatarVersion: 0,
        aboutMe: "", bannerColor: null, statusEmoji: null, statusText: null, kind: "bot", ownerUserId: "u_viewer",
      }])
      retireSpy.mockClear()
      reconcileNonServerFriendBotVisibility(registry, "bot_own", "hide")
      expect(retireSpy).not.toHaveBeenCalled()

      // B-P1-3 helper: checks remaining servers with cached isBot: true.
      expect(hasVisibleBotServerCache(registry, "bot_x")).toBe(false)
      client.setQueryData(communityKeys.members("srv_2"), {
        pages: [{ members: [{ userId: "bot_x", isBot: true }] }],
      })
      expect(hasVisibleBotServerCache(registry, "bot_x")).toBe(true)

      // B-P1-4 unhide (hide_my_bots 1 -> 0): invalidates bans, channelPermissions, channelPosters in srv_1 only.
      const s1Bans = communityKeys.bans("srv_1")
      const s2Bans = communityKeys.bans("srv_2")
      const s1Perms = communityKeys.channelPermissions("ch_s1")
      const s2Perms = communityKeys.channelPermissions("ch_s2")
      const s1Posters = communityKeys.channelPosters("ch_s1")
      client.setQueryData(s1Bans, { bans: [] })
      client.setQueryData(s2Bans, { bans: [] })
      client.setQueryData(s1Perms, { channelId: "ch_s1", overrides: [] })
      client.setQueryData(s2Perms, { channelId: "ch_s2", overrides: [] })
      client.setQueryData(s1Posters, { posters: [] })
      invSpy.mockClear()
      applyBotVisibilityTransition(registry, {
        userId: "bot_x", nextKind: "bot", prevKind: "human", serverId: "srv_1",
      })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: s1Bans, exact: true }, { cancelRefetch: false })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: s1Perms, exact: true }, { cancelRefetch: false })
      expect(invSpy).toHaveBeenCalledWith({ queryKey: s1Posters, exact: true }, { cancelRefetch: false })
      expect(invSpy).not.toHaveBeenCalledWith({ queryKey: s2Bans, exact: true }, expect.anything())
      expect(invSpy).not.toHaveBeenCalledWith({ queryKey: s2Perms, exact: true }, expect.anything())
      invSpy.mockRestore()
      client.clear()
    },
  )

  it(
    "R6-R2 P1-4: reconcileNonServerFriendBotVisibility downgrades non-shared bot & preserves shared-server bot/humans",
    async () => {
      const owner = await createCommunityQueryOwner("u_viewer")
      const { client, registry } = owner
      const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)
      await writeCommunityCollectionChanges(registry, "channels", [
        canonicalChannelRow(channelResourceFixture({ id: "ch_gdm", serverId: null, name: "g", type: "group_dm" })),
      ])
      await writeCommunityCollectionChanges(registry, "profiles", [
        {
          id: "bot_unshared", name: "UnsharedBot", discriminator: "0001", avatar: null, avatarVersion: 0,
          aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
          kind: "bot", ownerUserId: "u_bob",
        },
        {
          id: "bot_shared", name: "SharedBot", discriminator: "0002", avatar: null, avatarVersion: 0,
          aboutMe: "shared bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
          kind: "bot", ownerUserId: "u_bob",
        },
        {
          id: "u_human", name: "Alice", discriminator: "0003", avatar: null, avatarVersion: 0,
          aboutMe: "human bio", bannerColor: null, statusEmoji: "☕", statusText: "Coffee",
          kind: "human", ownerUserId: null,
        },
      ])
      await writeCommunityCollectionChanges(registry, "serverMemberships", [{
        id: serverMembershipKey("srv_2", "bot_shared"),
        serverId: "srv_2", userId: "bot_shared", memberId: "m_s2", role: "member", viewer: false,
      }])
      client.setQueryData(communityKeys.members("srv_2"), {
        pages: [{ members: [{ userId: "bot_shared", isBot: true }] }],
      })
      const gdmMembersKey = communityKeys.channelMembers("ch_gdm")
      client.setQueryData(gdmMembersKey, {
        serverId: null,
        members: [{ userId: "u_human", isBot: false, statusEmoji: "☕", statusText: "Coffee" }],
      })
      registry.runtime.ws.actions.setBotActivity("bot_unshared", "⚡", "Working")
      registry.runtime.ws.actions.setBotActivity("bot_shared", "⚡", "Working")

      const unsharedCardKey = communityKeys.profile("bot_unshared")
      const sharedCardKey = communityKeys.profile("bot_shared")
      const mkCard = (id: string) => ({
        id, name: id, discriminator: "0001", image: null, avatarVersion: 0,
        aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
        mutualServers: 0, kind: "bot" as const, ownedByViewer: false,
      })
      client.setQueryData(unsharedCardKey, mkCard("bot_unshared"))
      client.setQueryData(sharedCardKey, mkCard("bot_shared"))
      const obsUnshared = new QueryObserver(client, { queryKey: unsharedCardKey, staleTime: Infinity, enabled: true })
      const obsShared = new QueryObserver(client, { queryKey: sharedCardKey, staleTime: Infinity, enabled: true })
      const unsub1 = obsUnshared.subscribe(() => undefined)
      const unsub2 = obsShared.subscribe(() => undefined)
      try {
        // 1. Non-shared bot downgraded globally + activity cleared + active card synchronously masked.
        reconcileNonServerFriendBotVisibility(registry, "bot_unshared", "hide")
        expect(registry.collections.profiles.get("bot_unshared")).toMatchObject({
          kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
        })
        expect(registry.runtime.ws.get().botActivityById.get("bot_unshared")).toBeNull()
        expect(client.getQueryData(unsharedCardKey)).toMatchObject({
          kind: "human", aboutMe: "", statusEmoji: null, statusText: null,
        })

        // 2. Shared-server visible bot keeps global profile kind="bot" + botActivityById intact.
        reconcileNonServerFriendBotVisibility(registry, "bot_shared", "hide")
        expect(registry.collections.profiles.get("bot_shared")?.kind).toBe("bot")
        expect(registry.runtime.ws.get().botActivityById.get("bot_shared")).toEqual({
          statusEmoji: "⚡", statusText: "Working",
        })
        expect(client.getQueryData(sharedCardKey)).toMatchObject({ kind: "bot" })

        // 3. Human friend keeps Group DM custom status and canonical profile untouched.
        reconcileNonServerFriendBotVisibility(registry, "u_human", "hide")
        expect(registry.collections.profiles.get("u_human")).toMatchObject({
          kind: "human", aboutMe: "human bio", statusEmoji: "☕", statusText: "Coffee",
        })
        expect(
          (client.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmMembersKey))?.members[0],
        ).toEqual({ userId: "u_human", isBot: false, statusEmoji: "☕", statusText: "Coffee" })
      } finally {
        unsub1()
        unsub2()
        retireSpy.mockRestore()
        client.clear()
      }
    },
  )
})
