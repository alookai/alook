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
import {
  buildServerBotPrivacyItems,
  ServerBotPrivacyView,
  toServerPrivacyUpdateInput,
  trackBotVisibilityToggle,
} from "./server-bot-privacy-panel"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import * as overlayLoadModule from "@/lib/overlay-load"

function seedProfile(
  registry: Awaited<ReturnType<typeof createCommunityQueryOwner>>["registry"],
  id: string,
  overrides: Parameters<typeof profileResourceFixture>[0],
) {
  act(() => {
    writeCommunityProfilePatches([
      communityUserProfilePatch(id, profileResourceFixture({ id, ...overrides })),
    ], registry)
  })
}

function seedServerMemberWindow(
  client: Awaited<ReturnType<typeof createCommunityQueryOwner>>["client"],
  serverId: string,
  members: Array<Record<string, unknown>>,
  liveRevision = 1,
) {
  client.setQueryData(communityKeys.members(serverId), {
    pages: [{ members, hasMore: false, limit: 50, liveRevision }],
    pageParams: [undefined],
  })
}

function emitHumanProfileUpdate(
  client: Awaited<ReturnType<typeof createCommunityQueryOwner>>["client"],
  userId: string,
  name: string,
  discriminator = "6011",
  aboutMe = "",
) {
  act(() => {
    projectCommunityWsEventToDb(client, {
      type: "community:profile.update",
      userId,
      name,
      discriminator,
      aboutMe,
      bannerColor: null,
      kind: "human",
      ownerUserId: null,
    })
  })
}

function renderServerMembersProbe(
  client: Awaited<ReturnType<typeof createCommunityQueryOwner>>["client"],
  registry: Awaited<ReturnType<typeof createCommunityQueryOwner>>["registry"],
  serverId: string,
) {
  const state: { members: Array<{ userId: string; statusEmoji?: string | null; statusText?: string | null }> } = {
    members: [],
  }
  function Probe() {
    const { members } = useServerMembers(serverId)
    state.members = members
    return null
  }
  render(createElement(CommunityTestProvider, { client, registry }, createElement(Probe)))
  return state
}

describe("ServerBotPrivacyView & Hide My Bots Web security invariants", () => {
  it("renders Hide my bots ON by default and invokes onToggle on switch click", () => {
    const onToggle = vi.fn()
    render(
      createElement(ServerBotPrivacyView, {
        hideMyBots: true,
        allowWithoutOwner: false,
        disabled: false,
        onToggle,
      }),
    )

    const switches = screen.getAllByRole("switch")
    const hideSwitch = switches.find((el) => el.getAttribute("aria-label")?.toLowerCase().includes("hide"))
      ?? switches[0]!
    expect(hideSwitch.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(hideSwitch)
    expect(onToggle).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledWith({ key: "hideMyBots", checked: false })
  })

  it("links mixed-state pills via aria-describedby and disables server switches while a per-bot update is pending", () => {
    render(
      createElement(ServerBotPrivacyView, {
        hideMyBots: true,
        allowWithoutOwner: false,
        bots: [
          { id: "bot_a", name: "Alpha", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
          { id: "bot_b", name: "Beta", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
        ],
        pendingBotIds: new Set(["bot_a"]),
        onToggle: vi.fn(),
      }),
    )

    const hideSwitch = screen.getByTestId(tid.serverHideMyBotsSwitch)
    const privateSwitch = screen.getByTestId(tid.serverBotPrivacySwitch)
    expect(hideSwitch).toHaveAttribute("aria-disabled", "true")
    expect(privateSwitch).toHaveAttribute("aria-disabled", "true")
    const hideDescId = hideSwitch.getAttribute("aria-describedby")
    const privateDescId = privateSwitch.getAttribute("aria-describedby")
    expect(hideDescId).toBeTruthy()
    expect(privateDescId).toBeTruthy()
    expect(document.getElementById(hideDescId!)).toHaveTextContent("1 of 2 hidden")
    expect(document.getElementById(privateDescId!)).toHaveTextContent("1 of 2 allowed")
  })

  it(
    "renders Read-only switch, compact per-bot checkboxes, payloads, preloadable ? gallery, and overlayLoad dismiss",
    async () => {
      const onToggle = vi.fn()
      const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
      const overlaySpy = vi.spyOn(overlayLoadModule, "overlayLoad")
      const view = render(
        createElement(ServerBotPrivacyView, {
          hideMyBots: true,
          allowWithoutOwner: false,
          botAccessMode: "read_write",
          helpSurface: "server_settings",
          bots: [
            {
              id: "bot_mira",
              name: "Mira",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_write",
            },
            {
              id: "bot_sam",
              name: "Sam",
              hideMyBots: false,
              allowBotInPrivateWithoutOwner: true,
              botAccessMode: "read_only",
            },
            {
              id: "bot_nori",
              name: "Nori",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_write",
            },
          ],
          onToggle,
        }),
      )

      // Mixed badge linked via aria-describedby for Read-only server switch
      const roServer = screen.getByTestId(tid.serverReadOnlyBotsSwitch)
      expect(roServer).toHaveAttribute("aria-checked", "false")
      expect(document.getElementById(roServer.getAttribute("aria-describedby")!)).toHaveTextContent(
        "1 of 3 read-only",
      )
      expect(screen.getAllByRole("switch")).toHaveLength(3)
      expect(screen.getByRole("heading", { name: "Enable for all", level: 3 })).toBeVisible()
      expect(screen.getAllByText("Private channels")).toHaveLength(4)

      fireEvent.click(roServer)
      expect(onToggle).toHaveBeenLastCalledWith({ key: "readOnly", checked: true })

      // Per-bot compact circular radio-style checkboxes (role="checkbox") + P1-2 touch/focus invariants
      const samRo = screen.getByTestId(tid.serverBotReadOnlySwitch("bot_sam"))
      const miraRo = screen.getByTestId(tid.serverBotReadOnlySwitch("bot_mira"))
      expect(samRo).toHaveAttribute("role", "checkbox")
      expect(samRo).toHaveAttribute("aria-checked", "true")
      expect(miraRo).toHaveAttribute("aria-checked", "false")
      for (const control of [samRo, miraRo]) {
        expect(control.className).toContain("min-h-11")
        expect(control.className).toContain("@md:min-h-0")
        expect(control.className).toContain("focus-visible:ring-offset-2")
        expect(control.className).toContain("focus-visible:ring-offset-background")
      }
      expect(view.container.querySelector("hr")).toBeNull()
      for (const el of view.container.querySelectorAll("[class]")) {
        expect(el.getAttribute("class") ?? "").not.toMatch(/\b(?:border-t|border-b|divide-y)\b/)
      }

      fireEvent.click(samRo)
      expect(onToggle).toHaveBeenLastCalledWith({ botId: "bot_sam", key: "readOnly", checked: false })
      fireEvent.click(miraRo)
      expect(onToggle).toHaveBeenLastCalledWith({ botId: "bot_mira", key: "readOnly", checked: true })

      // Payload & telemetry mapping helpers
      expect(toServerPrivacyUpdateInput("srv_1", { key: "hideMyBots", checked: false })).toEqual({
        serverId: "srv_1",
        hideMyBots: false,
      })
      expect(
        toServerPrivacyUpdateInput("srv_1", {
          key: "allowBotInPrivateWithoutOwner",
          checked: true,
          botId: "bot_1",
        }),
      ).toEqual({
        serverId: "srv_1",
        botId: "bot_1",
        allowBotInPrivateWithoutOwner: true,
      })
      expect(toServerPrivacyUpdateInput("srv_1", { key: "readOnly", checked: true })).toEqual({
        serverId: "srv_1",
        botAccessMode: "read_only",
      })
      expect(
        toServerPrivacyUpdateInput("srv_1", { key: "readOnly", checked: false, botId: "bot_1" }),
      ).toEqual({
        serverId: "srv_1",
        botId: "bot_1",
        botAccessMode: "read_write",
      })

      trackBotVisibilityToggle("server_settings", { key: "readOnly", checked: true })
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "privacy.visibility_toggle",
        surface: "server_settings",
        target: "read_only",
        value: 1,
      })
      trackBotVisibilityToggle("privacy_visibility", {
        key: "readOnly",
        checked: false,
        botId: "bot_1",
      })
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "privacy.visibility_toggle",
        surface: "privacy_visibility",
        target: "bot_read_only",
        value: 0,
      })

      // buildServerBotPrivacyItems falls back to "read_write" when backend omits botAccessMode
      expect(
        buildServerBotPrivacyItems(
          [{ botId: "bot_1", hideMyBots: true, allowBotInPrivateWithoutOwner: false }],
          [{ id: "bot_1", name: "Alpha" }],
        ),
      ).toEqual([
        {
          id: "bot_1",
          name: "Alpha",
          image: undefined,
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          botAccessMode: "read_write",
        },
      ])

      // Hover & focus preload BotPrivacyHelpGallery without opening it
      const helpBtn = screen.getByTestId(tid.serverBotPrivacyHelp)
      fireEvent.mouseEnter(helpBtn)
      fireEvent.focus(helpBtn)
      expect(screen.queryByTestId(tid.botPrivacyHelpGallery)).toBeNull()

      // Shared ? help button opens lazy BotPrivacyHelpGallery and emits privacy.help_open
      fireEvent.click(helpBtn)
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "privacy.help_open",
        surface: "server_settings",
        target: "bot_privacy_help",
      })
      expect(await screen.findByTestId(tid.botPrivacyHelpGallery)).toBeVisible()

      // overlayLoad dismiss callback closes the help gallery cleanly
      const activeOverlayCall = overlaySpy.mock.calls.findLast(([, active]) => active === true)
      expect(activeOverlayCall).toBeDefined()
      act(() => { activeOverlayCall![0]() })
      await waitFor(() => {
        expect(screen.queryByTestId(tid.botPrivacyHelpGallery)).toBeNull()
      })

      overlaySpy.mockRestore()
      trackSpy.mockRestore()
      view.unmount()
    },
  )

  it("M6: clears stale bot identity fields (ownerUserId, ownerHandle, ownedByViewer, aboutMe) when a human profile update arrives", async () => {
    const { registry } = await createCommunityQueryOwner("u_me")
    seedProfile(registry, "bot_1", {
      name: "Stealth",
      discriminator: "6011",
      kind: "bot",
      ownerUserId: "owner_u",
      aboutMe: "Secret bot bio",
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
    expect(updated).toMatchObject({
      kind: "human",
      ownerUserId: null,
      ownerHandle: null,
      ownedByViewer: false,
      aboutMe: "",
    })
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
    for (const secret of ["Secret CLI bio", "claude-code", "Thinking...", "Alice"]) {
      expect(cardText).not.toContain(secret)
    }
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
    seedProfile(registry, "bot_1", {
      name: "Stealth",
      discriminator: "6011",
      kind: "bot",
      ownerUserId: "owner_u",
      aboutMe: "Bot bio",
      statusEmoji: "⚡",
      statusText: "Thinking...",
    })
    const serverMembersKey = communityKeys.members("srv_1")
    const channelMembersKey = communityKeys.channelMembers("ch_priv", "access")
    const memberEntry = { id: "mem_1", userId: "bot_1", isBot: true, statusEmoji: "⚡", statusText: "Thinking..." }
    seedServerMemberWindow(client, "srv_1", [memberEntry])
    client.setQueryData(channelMembersKey, {
      serverId: "srv_1",
      relation: "access",
      creatorIds: [],
      members: [memberEntry],
    })
    act(() => {
      runtime.ws.actions.setBotActivity("bot_1", "⚡", "Thinking...")
    })
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    emitHumanProfileUpdate(client, "bot_1", "Stealth")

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
    seedProfile(registry, "bot_1", {
      name: "Stealth",
      discriminator: "6011",
      kind: "bot",
      ownerUserId: "owner_u",
      aboutMe: "Owner bot bio",
      statusEmoji: "⚡",
      statusText: "Working",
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

    expect(registry.collections.profiles.get("bot_1")).toMatchObject({
      kind: "bot",
      ownerUserId: "owner_u",
      aboutMe: "Owner bot bio",
      statusEmoji: "⚡",
      statusText: "Working",
    })
  })

  it("P1-Perf-4: routine human PROFILE_UPDATE does NOT trigger member-list HTTP invalidation storm", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    seedProfile(registry, "human_1", { name: "Alice", discriminator: "1234", kind: "human", aboutMe: "Old bio" })
    seedServerMemberWindow(client, "srv_1", [{ id: "mem_h1", userId: "human_1", isBot: false }])
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    emitHumanProfileUpdate(client, "human_1", "Alice", "1234", "Updated bio")

    const memberInvalidations = invalidateSpy.mock.calls.filter(([arg]) => {
      const key = (arg as { queryKey?: unknown[] } | undefined)?.queryKey
      return Array.isArray(key) && key[3] === "members"
    })
    expect(memberInvalidations).toHaveLength(0)
  })

  it("P1-Sec-4: MEMBER_JOIN fallback masks warm-cached global bot statusText with deterministic human preset", async () => {
    const { client, registry } = await createCommunityQueryOwner("u_viewer")
    const masked = pickMaskedBotStatus("bot_join_1")
    seedProfile(registry, "bot_join_1", {
      name: "StealthJoin",
      discriminator: "6011",
      kind: "bot",
      ownerUserId: "owner_u",
      aboutMe: "Secret bot",
      statusEmoji: "⚡",
      statusText: "Thinking...",
    })
    await publishCommunityMembersSnapshot(client, "srv_hidden", [{
      id: "mem_join_1",
      userId: "bot_join_1",
      role: "member",
    }], { token: captureCommunityLiveSnapshotToken(client) })
    // Simulate MEMBER_JOIN window entry where identity omits statusEmoji/statusText (undefined).
    seedServerMemberWindow(client, "srv_hidden", [{ id: "mem_join_1", userId: "bot_join_1" }], 2)

    const observed = renderServerMembersProbe(client, registry, "srv_hidden")
    const joined = observed.members.find((m) => m.userId === "bot_join_1")
    expect(joined).toBeDefined()
    expect(joined?.statusText).not.toContain("Thinking")
    expect(joined?.statusEmoji).toBe(masked.statusEmoji)
    expect(joined?.statusText).toBe(masked.statusText)
  })

  it("R2-P1-1: preserves ownedByViewer global bot profile and botActivityById when a human PROFILE_UPDATE arrives", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner_u")
    seedProfile(registry, "bot_mine", {
      name: "MyBot",
      discriminator: "6011",
      kind: "bot",
      ownerUserId: "owner_u",
      ownedByViewer: true,
      aboutMe: "My own agent",
      statusEmoji: "⚡",
      statusText: "Thinking...",
    })
    registry.runtime.ws.actions.setBotActivity("bot_mine", "⚡", "Working on it")
    seedServerMemberWindow(client, "srv_hidden", [{ id: "m1", userId: "bot_mine", isBot: true }])
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    emitHumanProfileUpdate(client, "bot_mine", "MyBot")

    // Global owned bot profile & activity MUST NOT be clobbered!
    expect(registry.collections.profiles.get("bot_mine")).toMatchObject({
      kind: "bot",
      ownedByViewer: true,
      ownerUserId: "owner_u",
      aboutMe: "My own agent",
    })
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
    seedProfile(registry, "human_live", {
      name: "Alice",
      discriminator: "1234",
      kind: "human",
      statusEmoji: "☕",
      statusText: "Coffee break",
    })
    await publishCommunityMembersSnapshot(client, "srv_hidden", [{
      id: "m_human_live",
      userId: "human_live",
      role: "member",
    }], { token: captureCommunityLiveSnapshotToken(client) })
    // Initial member window snapshot captured older statusEmoji/statusText on identity
    seedServerMemberWindow(client, "srv_hidden", [
      { id: "m_human_live", userId: "human_live", isBot: false, statusEmoji: "☕", statusText: "Coffee break" },
    ])

    const observed = renderServerMembersProbe(client, registry, "srv_hidden")
    expect(observed.members.find((m) => m.userId === "human_live")?.statusText).toBe("Coffee break")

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
      const live = observed.members.find((m) => m.userId === "human_live")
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
      const cleared = observed.members.find((m) => m.userId === "human_live")
      expect(cleared?.statusEmoji).toBeNull()
      expect(cleared?.statusText).toBe("")
    })
  })

  it("renders loading skeletons and retry action when owned bots are loading or fail to load", () => {
    const onRetryBots = vi.fn()
    const view = render(
      <ServerBotPrivacyView
        hideMyBots={false}
        allowWithoutOwner={false}
        ownedBotCount={2}
        bots={[]}
        botsLoading
        onToggle={vi.fn()}
      />,
    )
    expect(screen.getByRole("status", { name: "Loading bots" })).toBeInTheDocument()

    view.rerender(
      <ServerBotPrivacyView
        hideMyBots={false}
        allowWithoutOwner={false}
        ownedBotCount={1}
        bots={[]}
        botsError
        onRetryBots={onRetryBots}
        onToggle={vi.fn()}
      />,
    )
    expect(
      screen.getByText("1 of your bots is in this server — couldn't load its details."),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(onRetryBots).toHaveBeenCalledOnce()

    view.rerender(
      <ServerBotPrivacyView
        hideMyBots={false}
        allowWithoutOwner={false}
        ownedBotCount={2}
        bots={[]}
        botsError
        onRetryBots={onRetryBots}
        onToggle={vi.fn()}
      />,
    )
    expect(
      screen.getByText("2 of your bots are in this server — couldn't load their details."),
    ).toBeInTheDocument()
  })
})
