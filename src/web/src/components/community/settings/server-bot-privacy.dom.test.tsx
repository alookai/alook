import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { ProfileCard } from "@/components/community/social/profile-card"
import { MemberList } from "@/components/community/members/member-list"
import { captureCommunityLiveSnapshotToken, ingestResourceProfiles } from "@/lib/community-db/sync-internal"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync-ws-project"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { profileResourceFixture } from "@/test/community-resource-fixtures"
import { pickMaskedBotStatus } from "@alook/shared"
import { useServerMembers } from "@/hooks/community/use-server-members"
import { publishCommunityMembersSnapshot } from "@/lib/community-db/sync"
import { ServerBotPrivacyView } from "./server-bot-privacy-panel"

describe("ServerBotPrivacyView & Hide My Bots Web security invariants", () => {
  it("renders Hide my bots ON by default and invokes onToggleHideMyBots on switch click", () => {
    const onToggleHideMyBots = vi.fn()
    const onToggle = vi.fn()
    render(
      createElement(ServerBotPrivacyView, {
        hideMyBots: true,
        allowWithoutOwner: false,
        unattendedChannelCount: 0,
        disabled: false,
        onToggleHideMyBots,
        onToggleAllowWithoutOwner: onToggle,
      }),
    )

    const switches = screen.getAllByRole("switch")
    const hideSwitch = switches.find((el) => el.getAttribute("aria-label")?.toLowerCase().includes("hide"))
      ?? switches[0]!
    expect(hideSwitch.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(hideSwitch)
    expect(onToggleHideMyBots).toHaveBeenCalledTimes(1)
    expect(onToggleHideMyBots.mock.calls[0]?.[0]).toBe(false)
  })

  it("M6: clears stale bot identity fields (ownerUserId, ownerHandle, ownedByViewer, aboutMe) when a human profile update arrives", async () => {
    const { registry } = await createCommunityQueryOwner("u_me")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_1", profileResourceFixture({
          id: "bot_1",
          name: "Stealth",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          aboutMe: "Secret bot bio",
        })),
      ], registry)
    })
    expect(registry.collections.profiles.get("bot_1")).toMatchObject({
      kind: "bot",
      ownerUserId: "owner_u",
    })

    // Owner toggles hide_my_bots ON -> server pushes masked PROFILE_UPDATE with kind: "human", aboutMe: ""
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_1", {
          name: "Stealth",
          discriminator: "6011",
          kind: "human",
          aboutMe: "",
          statusEmoji: "🦥",
          statusText: "Chillin'",
        }),
      ], registry)
    })
    const updated = registry.collections.profiles.get("bot_1")
    expect(updated?.kind).toBe("human")
    expect(updated?.ownerUserId).toBeNull()
    expect(updated?.ownerHandle).toBeNull()
    expect(updated?.ownedByViewer).toBe(false)
    expect(updated?.aboutMe).toBe("")
  })

  it("P0-2 & P0-4: scoped ProfileCard and MemberList in hidden server never leak warm-cached global bot badge, bio, runtime, or botActivityById", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner("u_viewer")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_1", {
          name: "Stealth",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          ownerHandle: "Alice#1001",
          botRuntime: "claude-code",
          aboutMe: "Secret CLI bio",
          statusEmoji: "⚡",
          statusText: "Thinking...",
        }),
      ], registry)
      runtime.ws.actions.setPresence("bot_1", "online")
      runtime.ws.actions.setBotActivity("bot_1", "⚡", "Thinking...")
    })

    // Scoped ProfileCard in hidden Server B (data.scoped = true, identity.kind = "human")
    const cardView = render(
      createElement(
        CommunityTestProvider,
        { client, registry, userId: "u_viewer", retainOwner: true },
        createElement(ProfileCard, {
          data: {
            userId: "bot_1",
            name: "Stealth",
            discriminator: "6011",
            avatar: "/api/community/users/bot_1/avatar",
            presence: "online",
            about: "",
            scoped: true,
            identity: { kind: "human" },
          },
          x: 100,
          y: 100,
          bp: "desktop",
          onClose: () => {},
          embedded: true,
          initialStatusEmoji: "☕",
          initialStatusText: "Coffee break",
        }),
      ),
    )
    const cardText = cardView.container.textContent ?? ""
    expect(cardText).toContain("Stealth")
    expect(cardText).toContain("Coffee break")
    expect(cardText).not.toContain("Secret CLI bio")
    expect(cardText).not.toContain("claude-code")
    expect(cardText).not.toContain("Thinking...")
    expect(cardText).not.toContain("Alice")
    expect(cardText).not.toMatch(/\bBot\b/)
    cardView.unmount()

    // MemberList with server-scoped hidden member row (isBot: false, scoped human preset status)
    const listView = render(
      createElement(
        CommunityTestProvider,
        { client, registry, userId: "u_viewer", retainOwner: true },
        createElement(MemberList, {
          members: [
            {
              id: "mem_bot_1",
              userId: "bot_1",
              name: "Stealth",
              discriminator: "6011",
              avatar: "/api/community/users/bot_1/avatar",
              avatarVersion: 1,
              status: "online",
              sub: "☕ Coffee break",
              role: "member",
              kind: "human",
              statusEmoji: "☕",
              statusText: "Coffee break",
            },
          ],
          onOpenProfile: () => {},
        }),
      ),
    )
    const listText = listView.container.textContent ?? ""
    expect(listText).toContain("Stealth")
    expect(listText).toContain("Coffee break")
    expect(listText).not.toContain("Thinking...")
    expect(listText).not.toMatch(/\bBot\b/)
    listView.unmount()
  })

  it("P1-5: live hide_my_bots 0 -> 1 PROFILE_UPDATE clears botActivityById and flips cached server/channel member windows to human immediately", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner("u_viewer")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_1", profileResourceFixture({
          id: "bot_1",
          name: "Stealth",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          aboutMe: "Bot bio",
          statusEmoji: "⚡",
          statusText: "Thinking...",
        })),
      ], registry)
    })
    const serverMembersKey = communityKeys.members("srv_1")
    const channelMembersKey = communityKeys.channelMembers("ch_priv", "access")
    client.setQueryData(serverMembersKey, {
      pages: [{
        members: [{ id: "mem_1", userId: "bot_1", isBot: true, statusEmoji: "⚡", statusText: "Thinking..." }],
        hasMore: false,
        limit: 50,
        liveRevision: 1,
      }],
      pageParams: [undefined],
    })
    client.setQueryData(channelMembersKey, {
      serverId: "srv_1",
      relation: "access",
      creatorIds: [],
      members: [{ id: "mem_1", userId: "bot_1", isBot: true, statusEmoji: "⚡", statusText: "Thinking..." }],
    })
    act(() => {
      runtime.ws.actions.setBotActivity("bot_1", "⚡", "Thinking...")
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:profile.update",
        userId: "bot_1",
        name: "Stealth",
        discriminator: "6011",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
    })

    expect(runtime.ws.get().botActivityById.get("bot_1")).toBeNull()
    const nextServerMembers = client.getQueryData<{ pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }> }>(serverMembersKey)
    expect(nextServerMembers?.pages[0]?.members[0]?.isBot).toBe(false)
    const nextChannelMembers = client.getQueryData<{ members: Array<{ userId: string; isBot?: boolean }> }>(channelMembersKey)
    expect(nextChannelMembers?.members[0]?.isBot).toBe(false)
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["community", "profile", "bot_1"] }),
      expect.anything(),
    )
  })

  it("P1-9: owner cold-load in hidden Server B preserves global Home/DM bot profile uncorrupted", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner_u")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_1", profileResourceFixture({
          id: "bot_1",
          name: "Stealth",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          aboutMe: "Owner bot bio",
          statusEmoji: "⚡",
          statusText: "Working",
        })),
      ], registry)
    })

    // Server-scoped resource profiles from hidden Server B arrive with kind: "human" & masked status.
    const token = captureCommunityLiveSnapshotToken(client)
    act(() => {
      ingestResourceProfiles(
        registry,
        [
          profileResourceFixture({
            id: "bot_1",
            name: "Stealth",
            discriminator: "6011",
            kind: "human",
            aboutMe: "",
            statusEmoji: "☕",
            statusText: "Coffee break",
          }),
        ],
        { token } as Parameters<typeof ingestResourceProfiles>[2],
      )
    })

    const preserved = registry.collections.profiles.get("bot_1")
    expect(preserved?.kind).toBe("bot")
    expect(preserved?.ownerUserId).toBe("owner_u")
    expect(preserved?.aboutMe).toBe("Owner bot bio")
    expect(preserved?.statusEmoji).toBe("⚡")
    expect(preserved?.statusText).toBe("Working")
  })

  it("P1-Perf-4: routine human PROFILE_UPDATE does NOT trigger member-list HTTP invalidation storm", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("human_1", profileResourceFixture({
          id: "human_1",
          name: "Alice",
          discriminator: "1234",
          kind: "human",
          aboutMe: "Old bio",
        })),
      ], registry)
    })
    const serverMembersKey = communityKeys.members("srv_1")
    client.setQueryData(serverMembersKey, {
      pages: [{
        members: [{ id: "mem_h1", userId: "human_1", isBot: false }],
        hasMore: false,
        limit: 50,
        liveRevision: 1,
      }],
      pageParams: [undefined],
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:profile.update",
        userId: "human_1",
        name: "Alice",
        discriminator: "1234",
        aboutMe: "Updated bio",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      })
    })

    const memberInvalidations = invalidateSpy.mock.calls.filter(([arg]) => {
      const key = (arg as { queryKey?: unknown[] } | undefined)?.queryKey
      return Array.isArray(key) && key[3] === "members"
    })
    expect(memberInvalidations).toHaveLength(0)
  })

  it("P1-Sec-4: MEMBER_JOIN fallback masks warm-cached global bot statusText with deterministic human preset", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    const masked = pickMaskedBotStatus("bot_join_1")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_join_1", profileResourceFixture({
          id: "bot_join_1",
          name: "StealthJoin",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          aboutMe: "Secret bot",
          statusEmoji: "⚡",
          statusText: "Thinking...",
        })),
      ], registry)
    })
    await publishCommunityMembersSnapshot(client, "srv_hidden", [{
      id: "mem_join_1",
      userId: "bot_join_1",
      role: "member",
    }], { token: captureCommunityLiveSnapshotToken(client) })
    // Simulate MEMBER_JOIN window entry where identity omits statusEmoji/statusText (undefined).
    client.setQueryData(communityKeys.members("srv_hidden"), {
      pages: [{
        members: [{ id: "mem_join_1", userId: "bot_join_1" }],
        hasMore: false,
        limit: 50,
        liveRevision: 2,
      }],
      pageParams: [undefined],
    })

    let observedMembers: Array<{ userId: string; statusEmoji?: string | null; statusText?: string | null }> = []
    function Probe() {
      const { members } = useServerMembers("srv_hidden")
      observedMembers = members
      return null
    }
    render(createElement(CommunityTestProvider, { client, registry }, createElement(Probe)))
    const joined = observedMembers.find((m) => m.userId === "bot_join_1")
    expect(joined).toBeDefined()
    expect(joined?.statusText).not.toContain("Thinking")
    expect(joined?.statusEmoji).toBe(masked.statusEmoji)
    expect(joined?.statusText).toBe(masked.statusText)
  })

  it("R2-P1-1: preserves ownedByViewer global bot profile and botActivityById when a human PROFILE_UPDATE arrives", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner_u")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("bot_mine", profileResourceFixture({
          id: "bot_mine",
          name: "MyBot",
          discriminator: "6011",
          kind: "bot",
          ownerUserId: "owner_u",
          ownedByViewer: true,
          aboutMe: "My own agent",
          statusEmoji: "⚡",
          statusText: "Thinking...",
        })),
      ], registry)
    })
    registry.runtime.ws.actions.setBotActivity("bot_mine", "⚡", "Working on it")
    client.setQueryData(communityKeys.members("srv_hidden"), {
      pages: [{ members: [{ id: "m1", userId: "bot_mine", isBot: true }], hasMore: false, limit: 50, liveRevision: 1 }],
      pageParams: [undefined],
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    projectCommunityWsEventToDb(client, {
      type: "community:profile.update",
      userId: "bot_mine",
      name: "MyBot",
      discriminator: "6011",
      aboutMe: "",
      bannerColor: null,
      kind: "human",
      ownerUserId: null,
    })

    // Global owned bot profile & activity MUST NOT be clobbered!
    const stored = registry.collections.profiles.get("bot_mine")
    expect(stored?.kind).toBe("bot")
    expect(stored?.ownedByViewer).toBe(true)
    expect(stored?.ownerUserId).toBe("owner_u")
    expect(stored?.aboutMe).toBe("My own agent")
    expect(registry.runtime.ws.get().botActivityById.get("bot_mine")?.statusText).toBe("Working on it")
    // Server member window IS still masked & invalidated!
    const cached = client.getQueryData<{ pages: Array<{ members: Array<{ userId: string; isBot?: boolean }> }> }>(
      communityKeys.members("srv_hidden"),
    )
    expect(cached?.pages[0]?.members[0]?.isBot).toBe(false)
    expect(invalidateSpy).toHaveBeenCalled()
  })

  it("Cecilia R4 P1-2: real human members in useServerMembers update live status from collections.profiles instead of freezing on identity.statusEmoji", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer_u")
    act(() => {
      writeCommunityProfilePatches([
        communityUserProfilePatch("human_live", profileResourceFixture({
          id: "human_live",
          name: "Alice",
          discriminator: "1234",
          kind: "human",
          statusEmoji: "☕",
          statusText: "Coffee break",
        })),
      ], registry)
    })
    await publishCommunityMembersSnapshot(client, "srv_hidden", [{
      id: "m_human_live",
      userId: "human_live",
      role: "member",
    }], { token: captureCommunityLiveSnapshotToken(client) })
    // Initial member window snapshot captured older statusEmoji/statusText on identity
    client.setQueryData(communityKeys.members("srv_hidden"), {
      pages: [{
        members: [{ id: "m_human_live", userId: "human_live", isBot: false, statusEmoji: "☕", statusText: "Coffee break" }],
        hasMore: false,
        limit: 50,
        liveRevision: 1,
      }],
      pageParams: [undefined],
    })

    let observedMembers: Array<{ userId: string; statusEmoji?: string | null; statusText?: string | null }> = []
    function Probe() {
      const { members } = useServerMembers("srv_hidden")
      observedMembers = members
      return null
    }
    render(createElement(CommunityTestProvider, { client, registry }, createElement(Probe)))
    expect(observedMembers.find((m) => m.userId === "human_live")?.statusText).toBe("Coffee break")

    // Live STATUS_UPDATE mutates collections.profiles -> real human MUST reflect live status!
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:status.update",
        userId: "human_live",
        statusEmoji: "🚀",
        statusText: "Shipping R5",
      })
    })
    await waitFor(() => {
      const live = observedMembers.find((m) => m.userId === "human_live")
      expect(live?.statusEmoji).toBe("🚀")
      expect(live?.statusText).toBe("Shipping R5")
    })

    // Claudette R5 P1: clearing human status to null/"" MUST clear rendered status (NOT revert to stale identity.statusEmoji)!
    act(() => {
      projectCommunityWsEventToDb(client, {
        type: "community:status.update",
        userId: "human_live",
        statusEmoji: null,
        statusText: null,
      })
    })
    await waitFor(() => {
      const cleared = observedMembers.find((m) => m.userId === "human_live")
      expect(cleared?.statusEmoji).toBeNull()
      expect(cleared?.statusText).toBe("")
    })
  })
})
