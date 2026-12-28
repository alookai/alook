import { describe, expect, it } from "vitest"
import {
  communityKeys,
  isBotNotificationSettingKey,
  isBotScopedKey,
  isBotTaskDetailKey,
  isBotTasksKey,
  isChannelScopedKey,
  isCommunityServerDetailQueryKey,
  isCommunityServerIdSegment,
  isProfileCardKey,
  isServerScopedKey,
  isSidebarFollowingBotsKey,
} from "./query-keys"

/**
 * These tests exist so that segment order and prefix nesting of the query-key
 * factory cannot silently drift. If someone reorders `[..., "channel", id,
 * "messages"]` to `[..., id, "channel", "messages"]`, TanStack Query's
 * invalidateQueries-by-prefix behaviour breaks — every consumer that
 * invalidates `communityKeys.server(id)` expecting members/presence to
 * refresh underneath would quietly stop working.
 */

describe("communityKeys", () => {
  it("keeps DM navigation resources in the canonical Channel query family", () => {
    expect(communityKeys.dmMessages("target")).toEqual(communityKeys.channelMessages("target"))
  })

  it("roots every key under ['community']", () => {
    expect(communityKeys.all).toEqual(["community"])

    // Sample enough branches to catch a mis-rooted key.
    expect(communityKeys.servers()[0]).toBe("community")
    expect(communityKeys.channelRefDirectory()).toEqual([
      "community",
      "servers",
      "channel-ref-directory",
    ])
    expect(communityKeys.inbox()[0]).toBe("community")
    expect(communityKeys.friends()[0]).toBe("community")
    expect(communityKeys.machines()[0]).toBe("community")
    expect(communityKeys.channelMessages("c1")[0]).toBe("community")
    expect(communityKeys.message("m1")[0]).toBe("community")
    expect(communityKeys.messageContext("channel", "c1", 7)[0]).toBe("community")
  })

  it("nests server-scoped keys under communityKeys.server(id)", () => {
    const server = communityKeys.server("s1")
    expect(server).toEqual(["community", "servers", "s1"])

    expect(communityKeys.members("s1")).toEqual([...server, "members"])
    expect(communityKeys.presence("s1")).toEqual([...server, "presence"])
    expect(communityKeys.invites("s1")).toEqual([...server, "invites"])
    expect(communityKeys.serverFollowingBots("s1")).toEqual([...server, "following-bots"])
    const sidebar = [...server, "forum-sidebar-base"]
    expect(communityKeys.forumSidebarThreads("s1")).toEqual(sidebar)
    expect(communityKeys.forumSidebarRetained("s1", "post_1")).toEqual([
      ...server, "forum-sidebar-retained", "post_1",
    ])
    expect(communityKeys.forumSidebarRetained("s1", "post_1").slice(0, -2))
      .toEqual(server)
  })

  it("recognizes only real server-detail keys and server-id segments", () => {
    expect(isCommunityServerIdSegment("server-1")).toBe(true)
    expect(isCommunityServerIdSegment("__real_nanoid")).toBe(true)
    expect(isCommunityServerDetailQueryKey(communityKeys.server("server-1"))).toBe(true)
    expect(isCommunityServerDetailQueryKey(communityKeys.server("__real_nanoid"))).toBe(true)

    for (const queryKey of [
      communityKeys.channelRefDirectory(),
      communityKeys.server("__none__"),
      communityKeys.server("__pending__"),
      communityKeys.server(""),
      communityKeys.members("server-1"),
      communityKeys.servers(),
    ]) {
      expect(isCommunityServerDetailQueryKey(queryKey)).toBe(false)
    }
  })

  it("nests channel-scoped keys under a stable channel prefix", () => {
    const messagesRoot = communityKeys.channelMessages("c1")
    expect(messagesRoot).toEqual(["community", "channel", "c1", "messages"])

    expect(communityKeys.pins("c1")).toEqual([
      "community",
      "channel",
      "c1",
      "pins",
    ])
    expect(communityKeys.threads("c1")).toEqual([
      "community",
      "channel",
      "c1",
      "threads",
    ])
    expect(communityKeys.forumTags("c1")).toEqual([
      "community",
      "channel",
      "c1",
      "forum-tags",
    ])
  })

  it("nests DM-scoped keys under a stable DM prefix", () => {
    const dmRoot = communityKeys.dmMessages("d1")
    expect(dmRoot).toEqual(["community", "channel", "d1", "messages"])

  })

  it("nests inbox feeds under a shared inbox() prefix", () => {
    const inbox = communityKeys.inbox()
    expect(inbox).toEqual(["community", "inbox"])
    expect(communityKeys.inboxMarked()).toEqual([...inbox, "marked"])
  })

  it("keys top-level social/machine feeds directly under all", () => {
    expect(communityKeys.friends()).toEqual(["community", "friends"])
    expect(communityKeys.dms()).toEqual(["community", "dms"])
    expect(communityKeys.folders()).toEqual(["community", "folders"])
    expect(communityKeys.machines()).toEqual(["community", "machines"])
    expect(communityKeys.notificationSettings()).toEqual([
      "community",
      "notification-settings",
    ])
    expect(communityKeys.profile("u1")).toEqual([
      "community",
      "profile",
      "u1",
    ])
    expect(communityKeys.botAuditPreview("b1")).toEqual([
      "community",
      "bot",
      "b1",
      "audit-preview",
    ])
    expect(communityKeys.botAuditPreview("b1")).not.toEqual(
      communityKeys.botAuditLog("b1"),
    )
    expect(communityKeys.botMarks("b1")).toEqual([
      "community",
      "bot",
      "b1",
      "marks",
    ])
    expect(communityKeys.message("m1")).toEqual([
      "community",
      "message",
      "m1",
    ])
    expect(communityKeys.messageContext("dm", "d1", 7)).toEqual([
      "community",
      "channel",
      "d1",
      "message-context",
      "seq",
      7,
    ])
    expect(communityKeys.messageContexts("dm", "d1")).toEqual([
      "community",
      "channel",
      "d1",
      "message-context",
    ])
    expect(communityKeys.reactionDetails("m1")).toEqual([
      ...communityKeys.reactionDetailsAll(),
      "m1",
    ])
  })

  it("keeps report polling specific to one report and outside the bots-list cache", () => {
    expect(communityKeys.bugReport("dbr_1")).toEqual([
      "community",
      "bug-report",
      "dbr_1",
    ])
    expect(communityKeys.bugReport("dbr_1")).not.toEqual(communityKeys.bots())
    expect(communityKeys.bugReport("dbr_1").slice(0, 2)).not.toEqual(communityKeys.bots())
    expect(communityKeys.bugReport("dbr_1")).not.toEqual(communityKeys.bugReport("dbr_2"))
  })

  it("returns a distinct new tuple each call (no shared mutable arrays)", () => {
    const a = communityKeys.channelMessages("c1")
    const b = communityKeys.channelMessages("c1")
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
  })

  it("returns readonly-typed tuples the compiler can narrow", () => {
    const key = communityKeys.channelMessages("c1")
    // The literal-tuple type should be preserved (not widened to `string[]`).
    // If someone drops `as const`, this narrows to `string` and this test
    // is a signal — but the real guard is the compiler, so we just assert
    // a concrete value here.
    const head: "community" = key[0]
    expect(head).toBe("community")
  })
})


it("keeps message URL resolution separate from the canonical message query", () => {
  expect(communityKeys.messageRoute("message_1")).toEqual(["community","message-route","message_1"])
  expect(communityKeys.messageRoute("message_1")).not.toEqual(communityKeys.message("message_1"))

})

it("never treats exact ref query families as server identities", () => {
  expect(isCommunityServerIdSegment(communityKeys.channelRefTargets()[2])).toBe(false)
  expect(isCommunityServerDetailQueryKey(communityKeys.channelRefTargets())).toBe(false)
})

it("classifies server, channel, bot, following-bots, task, and profile query keys fail-closed", () => {
  expect(isSidebarFollowingBotsKey(communityKeys.serverFollowingBots("srv_1"))).toBe(true)
  expect(isSidebarFollowingBotsKey(communityKeys.dmFollowingBots())).toBe(true)
  expect(isSidebarFollowingBotsKey(communityKeys.serverFollowingBots("__none__"))).toBe(false)
  expect(isSidebarFollowingBotsKey(["community", "server", "srv_1", "following-bots"])).toBe(false)

  expect(isServerScopedKey(communityKeys.members("srv_1"), "members")).toBe(true)
  expect(isServerScopedKey(communityKeys.members("srv_1"), "members", { serverId: "srv_2" })).toBe(false)
  expect(isServerScopedKey([...communityKeys.members("srv_1"), "search", "q"], "members")).toBe(false)
  expect(
    isServerScopedKey([...communityKeys.members("srv_1"), "search", "q"], "members", { allowExtra: true }),
  ).toBe(true)
  expect(isServerScopedKey(communityKeys.adminChannels("__none__"), "admin-channels")).toBe(false)

  expect(isChannelScopedKey(communityKeys.channelAddableMembers("ch_1"), "addable-members")).toBe(true)
  expect(isChannelScopedKey(communityKeys.channelMembers("ch_1", "access"), "members")).toBe(false)
  expect(isChannelScopedKey(communityKeys.channelMembers("ch_1", "access"), "members", true)).toBe(true)
  expect(isChannelScopedKey(["community", "channel", "__none__", "members"], "members")).toBe(false)

  expect(isBotScopedKey(communityKeys.botMarks("bot_1"), "marks")).toBe(true)
  expect(isBotScopedKey(communityKeys.botWakeTriggers("bot_1"), "wake-triggers")).toBe(true)
  expect(isBotScopedKey(["community", "bot", "__none__", "marks"], "marks")).toBe(false)
  expect(isBotNotificationSettingKey(communityKeys.botNotificationSetting("bot_1", "server", "srv_1"))).toBe(true)
  expect(isBotNotificationSettingKey(communityKeys.botNotificationSetting("bot_1", "channel", "ch_1"))).toBe(true)
  expect(isBotNotificationSettingKey(["community", "bot", "bot_1", "notification-settings", "dm", "x"])).toBe(false)

  expect(isBotTasksKey(communityKeys.botTasks())).toBe(true)
  expect(isBotTasksKey(communityKeys.botTaskDetail("msg_1"))).toBe(false)
  expect(isBotTaskDetailKey(communityKeys.botTaskDetail("msg_1"))).toBe(true)
  expect(isBotTaskDetailKey(communityKeys.botTasks())).toBe(false)

  expect(isProfileCardKey(communityKeys.profile("u_1"))).toBe(true)
  expect(isProfileCardKey(communityKeys.profile("u_1", "srv_1"), "u_1")).toBe(true)
  expect(isProfileCardKey(communityKeys.profile("u_1", "srv_1"), "u_2")).toBe(false)
  expect(isProfileCardKey(["community", "profile", "u_1", "srv_1", "extra"])).toBe(false)
})
