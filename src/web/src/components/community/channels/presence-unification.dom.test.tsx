import React, { type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { profileResourceFixture } from "@/test/community-resource-fixtures"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { canonicalChannelMembershipRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { COMMUNITY_RESOURCE_CONTRACT_VERSION } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { tid } from "@/lib/community/testids"
import { friendsPresenceQueryFn } from "@/hooks/community/use-friends"
import { usePresence } from "@/hooks/community/use-server-panels"
import { DmHeader } from "./dm/dm-header"
import { FollowingBotsTray } from "./channel-following-bots"
import { useGroupDmView } from "./dm/use-group-dm-view"
import { MemberList } from "../members/member-list"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  toastApiError: vi.fn(),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
  vi.stubGlobal("ResizeObserver", class {
    private cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(target: Element) {
      this.cb([{ target, borderBoxSize: [{ inlineSize: 380, blockSize: 720 }], contentRect: { width: 380, height: 720 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
    }
    unobserve() {}
    disconnect() {}
  })
})

function providerFor(owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>) {
  return function PresenceTestProvider({ children }: PropsWithChildren) {
    return (
      <CommunityTestProvider client={owner.client} registry={owner.registry} retainOwner>
        {children}
      </CommunityTestProvider>
    )
  }
}

describe("presence unification across DM, group_dm, Following Bots, and server switch", () => {
  it("shows a connected idle bot online in DM header and group_dm Members while Following Bots stays Idle", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await writeCommunityProfilePatches(
      [
        communityUserProfilePatch("viewer", profileResourceFixture({ id: "viewer", name: "Viewer", discriminator: "0001" })),
        communityUserProfilePatch("bot_idle", profileResourceFixture({ id: "bot_idle", name: "IdleBot", discriminator: "0002", kind: "bot" })),
        communityUserProfilePatch("peer_off", profileResourceFixture({ id: "peer_off", name: "OfflinePeer", discriminator: "0003" })),
      ],
      owner.registry,
    )
    await writeCommunityCollectionRows(
      owner.registry,
      "channels",
      [{
        id: "gdm_1",
        serverId: null,
        categoryId: null,
        parentChannelId: null,
        parentMessageId: null,
        type: "group_dm",
        name: "Idle Check Group",
        topic: "",
        position: 0,
        creatorId: "viewer",
        archived: false,
        muted: false,
        tags: [],
        pending: false,
        messageCount: 0,
        lastMessageAt: null,
        createdAt: "2026-12-07T00:00:00.000Z",
      }],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("gdm_1", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("gdm_1", "bot_idle", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("gdm_1", "peer_off", "access", { source: "explicit" }),
      ],
      (row) => row.id,
    )

    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/friends/presence") {
        return { online: ["bot_idle"], offline: ["peer_off"], truncated: false, limit: 1000 }
      }
      if (path === "/api/community/channels/gdm_1/presence") {
        return { online: ["bot_idle"], offline: ["peer_off", "viewer"], truncated: false, limit: 1000 }
      }
      if (path.startsWith("/api/community/channels/gdm_1/members")) {
        return {
          contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
          channelId: "gdm_1",
          relation: "access",
          members: [
            { channelId: "gdm_1", userId: "viewer", memberId: null, role: null, source: "explicit", isCreator: true, relation: "access" },
            { channelId: "gdm_1", userId: "bot_idle", memberId: null, role: null, source: "explicit", isCreator: false, relation: "access" },
            { channelId: "gdm_1", userId: "peer_off", memberId: null, role: null, source: "explicit", isCreator: false, relation: "access" },
          ],
          profiles: [
            profileResourceFixture({ id: "viewer", name: "Viewer", discriminator: "0001" }),
            profileResourceFixture({ id: "bot_idle", name: "IdleBot", discriminator: "0002", kind: "bot" }),
            profileResourceFixture({ id: "peer_off", name: "OfflinePeer", discriminator: "0003" }),
          ],
        }
      }
      throw new Error(`Unexpected fetch: ${path}`)
    })

    // 1. Non-friend DM peer presence seeds bot_idle online via /api/community/friends/presence.
    await owner.client.query({
      queryKey: communityKeys.friendsPresence(),
      queryFn: friendsPresenceQueryFn,
    })

    function ConnectedIdleBotDmHeader() {
      const botProfile = useCanonicalCommunityProfile("bot_idle")
      return (
        <DmHeader
          dm={{
            id: "dm_bot",
            userId: "bot_idle",
            name: botProfile?.name ?? "IdleBot",
            discriminator: botProfile?.discriminator ?? "0002",
            avatar: botProfile?.avatar ?? "I",
            avatarVersion: botProfile?.avatarVersion ?? 0,
            status: botProfile?.presence ?? "offline",
            preview: "",
          }}
        />
      )
    }

    function GroupDmMembersHarness() {
      const group = useGroupDmView({
        dmId: "gdm_1",
        isGroupDm: true,
        readDenied: false,
        currentUserId: "viewer",
        routeChannelName: "Idle Check Group",
        routeChannelCreatorId: "viewer",
      })
      return (
        <MemberList
          scopeId="group-dm:gdm_1"
          members={group.panelMembers}
          loading={group.membersLoading}
          known={group.membersKnown}
        />
      )
    }

    const view = render(
      <>
        <ConnectedIdleBotDmHeader />
        <GroupDmMembersHarness />
        <FollowingBotsTray
          id="tray-idle"
          open
          bots={[{
            id: "bot_idle",
            name: "IdleBot",
            discriminator: "0002",
            avatar: "I",
            running: false,
            lastActivityAt: "2026-12-07T09:00:00.000Z",
          }]}
          runningCount={0}
          showCount
          loading={false}
          error={false}
          onFilterChange={() => {}}
          onClose={() => {}}
        />
      </>,
      { wrapper: providerFor(owner) },
    )

    // 2. group_dm seeds via /api/community/channels/gdm_1/presence and renders online dot for bot_idle + viewer.
    await waitFor(() => {
      expect(apiFetchMock.mock.calls.some(([path]) => path === "/api/community/channels/gdm_1/presence")).toBe(true)
      expect(owner.runtime.ws.get().presenceByUserId.get("bot_idle")).toBe("online")
      expect(owner.runtime.ws.get().presenceByUserId.get("viewer")).toBe("online")
      expect(owner.runtime.ws.get().presenceByUserId.get("peer_off")).toBe("offline")
    })

    const dmHeader = view.getByTestId(tid.dmHeader)
    expect(dmHeader.querySelector('[data-presence="online"]')).not.toBeNull()

    await waitFor(() => {
      const botRow = view.getByTestId(tid.memberRow("bot_idle"))
      expect(botRow.querySelector('[data-presence="online"]')).not.toBeNull()
      const viewerRow = view.getByTestId(tid.memberRow("viewer"))
      expect(viewerRow.querySelector('[data-presence="online"]')).not.toBeNull()
      const offlineRow = view.getByTestId(tid.memberRow("peer_off"))
      expect(offlineRow.querySelector('[data-presence="offline"]')).not.toBeNull()
    })

    // 3. Following Bots tray keeps the connected idle bot in Idle (not Running).
    const tray = view.getByTestId(tid.followingBotsTray)
    expect(tray.textContent).toContain("Running 0")
    expect(tray.textContent).toContain("Idle 1")
    expect(tray.textContent).toContain("IdleBot")
  })

  it("reconciles offline users when returning to a server after switching away", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    let srvACallCount = 0
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/servers/srv_a/presence") {
        srvACallCount++
        return srvACallCount === 1
          ? { online: ["peer_1"], offline: [], truncated: false, limit: 1000 }
          : { online: [], offline: ["peer_1"], truncated: false, limit: 1000 }
      }
      if (path === "/api/community/servers/srv_b/presence") {
        return { online: [], offline: [], truncated: false, limit: 1000 }
      }
      throw new Error(`Unexpected fetch: ${path}`)
    })

    const rendered = renderHook(
      ({ serverId }: { serverId: string | null }) => usePresence(serverId),
      { initialProps: { serverId: "srv_a" as string | null }, wrapper: providerFor(owner) },
    )

    await waitFor(() => expect(owner.runtime.ws.get().presenceByUserId.get("peer_1")).toBe("online"))

    act(() => { rendered.rerender({ serverId: "srv_b" }) })
    await waitFor(() => expect(apiFetchMock.mock.calls.some(([path]) => path === "/api/community/servers/srv_b/presence")).toBe(true))

    act(() => { rendered.rerender({ serverId: "srv_a" }) })
    await waitFor(() => {
      expect(srvACallCount).toBe(2)
      expect(owner.runtime.ws.get().presenceByUserId.get("peer_1")).toBe("offline")
    })
  })
})
