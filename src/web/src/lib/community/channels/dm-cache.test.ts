import { describe, expect, it, vi } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import { truncateChannelTitle } from "@alook/shared"
import {
  closeDesktopSlotTab,
  dmSummaryFromInbox,
  exitDeletedBotChatTarget,
  findCachedActiveDmId,
  resolveBotClonePurpose,
  resolveSidechatDisplayTitle,
} from "./dm-cache"

it("projects a provisional Inbox peer without claiming canonical presence", () => {
  expect(dmSummaryFromInbox({
    channelId: "dm-new",
    otherUserId: "peer",
    otherUserName: "New peer",
    otherUserDiscriminator: "2222",
    otherUserAvatar: "N",
    otherUserAvatarVersion: 0,
    lastMessageAt: "2026-08-24T05:00:00.000Z",
  })).toEqual({
    id: "dm-new",
    userId: "peer",
    name: "New peer",
    discriminator: "2222",
    avatar: "N",
    avatarVersion: 0,
    status: "offline",
    preview: "",
    activityAt: "2026-08-24T05:00:00.000Z",
    unread: false,
  })
})

async function seedDm(
  owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>,
  entries: Array<{ dmId: string; peerUserId: string; active?: boolean }>,
  viewerId = "viewer",
) {
  await writeCommunityCollectionRows(
    owner.registry,
    "channels",
    entries.map(({ dmId }) => canonicalChannelRow(channelResourceFixture({ id: dmId, type: "dm", serverId: null, name: null }))),
    (row) => row.id,
  )
  await writeCommunityCollectionRows(
    owner.registry,
    "channelMemberships",
    entries.flatMap(({ dmId, peerUserId }) => [
      canonicalChannelMembershipRow(dmId, viewerId, "access", { source: "added" }),
      canonicalChannelMembershipRow(dmId, peerUserId, "access", { source: "added" }),
    ]),
    (row) => row.id,
  )
  owner.client.setQueryData(communityKeys.dms(), {
    ids: entries.filter((entry) => entry.active !== false).map((entry) => entry.dmId),
  })
}

describe("findCachedActiveDmId", () => {
  it("returns the active cached DM channel ID for a matching peer", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await seedDm(owner, [
      { dmId: "dm-bot", peerUserId: "bot-1" },
      { dmId: "dm-friend", peerUserId: "friend-1" },
    ])

    expect(findCachedActiveDmId(owner.client, "bot-1")).toBe("dm-bot")
    expect(findCachedActiveDmId(owner.client, "friend-1")).toBe("dm-friend")
    expect(findCachedActiveDmId(owner.client, "unknown")).toBeNull()
  })

  it("misses when communityKeys.dms() is unloaded or invalidated", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await writeCommunityCollectionRows(
      owner.registry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "dm-1", type: "dm", serverId: null, name: null }))],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm-1", "viewer", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-1", "peer-1", "access", { source: "added" }),
      ],
      (row) => row.id,
    )

    expect(findCachedActiveDmId(owner.client, "peer-1")).toBeNull()

    owner.client.setQueryData(communityKeys.dms(), { ids: ["dm-1"] })
    expect(findCachedActiveDmId(owner.client, "peer-1")).toBe("dm-1")

    await owner.client.invalidateQueries({ queryKey: communityKeys.dms(), refetchType: "none" })
    expect(findCachedActiveDmId(owner.client, "peer-1")).toBeNull()
  })

  it("misses for hidden DMs that exist in community-db but are absent from active communityKeys.dms().ids", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await seedDm(owner, [
      { dmId: "dm-visible", peerUserId: "peer-visible", active: true },
      { dmId: "dm-hidden", peerUserId: "peer-hidden", active: false },
    ])

    expect(findCachedActiveDmId(owner.client, "peer-visible")).toBe("dm-visible")
    expect(findCachedActiveDmId(owner.client, "peer-hidden")).toBeNull()
  })

  it("misses for blocked peers, revoked channel access, self-DM, or retired registry", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await seedDm(owner, [
      { dmId: "dm-blocked", peerUserId: "peer-blocked" },
      { dmId: "dm-revoked", peerUserId: "peer-revoked" },
      { dmId: "dm-active", peerUserId: "peer-active" },
    ])
    await writeCommunityCollectionRows(
      owner.registry,
      "friendships",
      [{ id: "blocked:peer-blocked", userId: "peer-blocked", kind: "blocked" }],
      (row) => row.id,
    )
    owner.registry.runtime.ws.actions.revokeChannelAccess(null, "dm-revoked", "blocked")

    expect(findCachedActiveDmId(owner.client, "peer-blocked")).toBeNull()
    expect(findCachedActiveDmId(owner.client, "peer-revoked")).toBeNull()
    expect(findCachedActiveDmId(owner.client, "viewer")).toBeNull()
    expect(findCachedActiveDmId(owner.client, "peer-active")).toBe("dm-active")

    owner.registry.cleanup()
    expect(findCachedActiveDmId(owner.client, "peer-active")).toBeNull()
  })
})

describe("closeDesktopSlotTab and exitDeletedBotChatTarget", () => {
  it("handles valid, malformed, and missing slot/actions inputs safely", () => {
    const closeTab = vi.fn()
    const closeActiveTab = vi.fn()

    expect(closeDesktopSlotTab('["u1","tab-1"]', { closeTab, closeActiveTab })).toBe(true)
    expect(closeTab).toHaveBeenCalledExactlyOnceWith("tab-1", { force: true })
    expect(closeActiveTab).not.toHaveBeenCalled()

    expect(closeDesktopSlotTab("{bad-json", { closeTab, closeActiveTab })).toBe(true)
    expect(closeActiveTab).toHaveBeenCalledExactlyOnceWith({ force: true })

    expect(closeDesktopSlotTab(null, null)).toBe(false)
    expect(closeDesktopSlotTab('["u1","tab-1"]', null)).toBe(false)
  })

  it("skips navigation when tab is no longer owned or liveActiveDmId moved, and falls back when tabActions is absent", () => {
    const onFallbackNavigate = vi.fn()
    const closeTab = vi.fn()
    const closeActiveTab = vi.fn()

    exitDeletedBotChatTarget({
      channelId: "chat-1",
      focusedDesktop: true,
      startingPath: null,
      startingSlot: '["u1","tab-1"]',
      tabActions: { closeTab, closeActiveTab, ownsTab: () => false },
      onFallbackNavigate,
    })
    expect(closeTab).not.toHaveBeenCalled()
    expect(onFallbackNavigate).not.toHaveBeenCalled()

    exitDeletedBotChatTarget({
      channelId: "chat-1",
      focusedDesktop: false,
      startingPath: null,
      startingSlot: null,
      tabActions: null,
      liveActiveDmId: "dm-parent",
      onFallbackNavigate,
    })
    expect(onFallbackNavigate).not.toHaveBeenCalled()

    exitDeletedBotChatTarget({
      channelId: "chat-1",
      focusedDesktop: true,
      startingPath: null,
      startingSlot: '["u1","tab-1"]',
      tabActions: null,
      onFallbackNavigate,
    })
    expect(onFallbackNavigate).toHaveBeenCalledOnce()
  })
})

describe("resolveSidechatDisplayTitle and resolveBotClonePurpose", () => {
  const fullPurpose =
    "Fix clones owner DM thread 100-char title truncation BEFORE and AFTER screenshots so long tasks stay readable"

  it("restores full live clone purpose for legacy 100-char, 99-char surrogate, and ellipsis-truncated prefixes", () => {
    expect(resolveSidechatDisplayTitle(fullPurpose.slice(0, 100), fullPurpose)).toBe(fullPurpose)
    expect(resolveSidechatDisplayTitle(fullPurpose.slice(0, 99), fullPurpose)).toBe(fullPurpose)
    expect(resolveSidechatDisplayTitle(truncateChannelTitle(fullPurpose, 100), fullPurpose)).toBe(fullPurpose)
    const unbroken = "x".repeat(120)
    expect(resolveSidechatDisplayTitle(truncateChannelTitle(unbroken, 100), unbroken)).toBe(unbroken)
    expect(
      resolveBotClonePurpose({ id: "ch_side_1", purpose: fullPurpose }, fullPurpose.slice(0, 100)),
    ).toBe(fullPurpose)
  })

  it("handles consecutive whitespace at the truncation boundary without misclassifying shorter renames", () => {
    const multiSpacePurpose = `${"a".repeat(70)}      ${"b".repeat(40)}`
    const truncated = truncateChannelTitle(multiSpacePurpose, 100)
    expect(truncated).toBe(`${"a".repeat(70)}…`)
    expect(resolveSidechatDisplayTitle(truncated, multiSpacePurpose)).toBe(multiSpacePurpose)

    const longSpaceRunPurpose = `${"a".repeat(60)}${" ".repeat(40)}tail`
    expect(resolveSidechatDisplayTitle(truncateChannelTitle(longSpaceRunPurpose, 100), longSpaceRunPurpose)).toBe(
      longSpaceRunPurpose,
    )

    // Spaces ending before the 75% word-boundary threshold (index 73 < 74) are not ellipsis truncations
    const shortSpacePurpose = `${"a".repeat(70)}    ${"b".repeat(40)}`
    expect(resolveSidechatDisplayTitle(`${"a".repeat(70)}…`, shortSpacePurpose)).toBe(`${"a".repeat(70)}…`)
  })

  it("preserves manual user renames and handles empty or shorter clone purposes", () => {
    expect(resolveSidechatDisplayTitle("Renamed topic", fullPurpose)).toBe("Renamed topic")
    expect(resolveSidechatDisplayTitle("Fix clones", fullPurpose)).toBe("Fix clones")
    expect(resolveSidechatDisplayTitle("Fix…", fullPurpose)).toBe("Fix…")
    expect(resolveSidechatDisplayTitle("x".repeat(100), fullPurpose)).toBe("x".repeat(100))
    expect(resolveSidechatDisplayTitle("Manual", null)).toBe("Manual")
    expect(resolveSidechatDisplayTitle("", fullPurpose)).toBe("")
    expect(resolveSidechatDisplayTitle(fullPurpose, "Shorter")).toBe(fullPurpose)
    expect(
      resolveBotClonePurpose({ id: "ch_side_1", purpose: fullPurpose }, "Manually Renamed"),
    ).toBe("Manually Renamed")
  })
})
