import { QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { writeCommunityCollectionChanges } from "@/lib/community-db/write"
import { canonicalChannelMembershipRow, canonicalChannelRow, serverMembershipKey } from "@/lib/community-db/schema"
import { applyTypingIndicator } from "@/lib/community/messages/typing"
import { communityKeys } from "@/lib/query-keys"
import {
  applyBotVisibilityTransition,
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
      expect(retireSpy).toHaveBeenCalledWith([{ kind: "server-member", serverId: "srv_1", memberId: "m_s1" }])

      // 2. Global hide with warm prevKind="human" detects cached Group DM + srv_2 bot state and retires channel-member.
      retireSpy.mockClear()
      applyBotVisibilityTransition(registry, { userId: "bot_x", nextKind: "human", prevKind: "human" })
      expect(
        (client.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmAddable))?.members[0],
      ).toEqual({ userId: "bot_x", isBot: false, statusEmoji: undefined, statusText: undefined })
      expect(retireSpy).toHaveBeenCalledWith(expect.arrayContaining([
        { kind: "server-member", serverId: "srv_2", memberId: "m_s2" },
        { kind: "channel-member", channelId: "ch_gdm", userId: "bot_x", relation: "access" },
      ]))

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
})
