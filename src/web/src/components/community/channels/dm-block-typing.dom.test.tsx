import {
  capturedOnMessage,
  capturedQueryClient,
  canonicalRegistry,
  cleanupCommunityWsHarness,
  getCapturedRuntime,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
} from "@/hooks/community/community-ws/test-harness"
import React, { type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import {
  currentCommunityEventFixture,
  profileResourceFixture,
  resourceBundleFixture,
} from "@/test/community-resource-fixtures"
import { communityUserProfilePatch, writeCommunityProfilePatches } from "@/lib/community/profile-seed"
import { canonicalChannelMembershipRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { applyTypingIndicator } from "@/lib/community/typing"
import { tid } from "@/lib/community/testids"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { useFriends } from "@/hooks/community/use-friends"
import { useCommunityStore } from "@/stores/community"
import { reconcileCommunityWsReconnect } from "@/hooks/community/community-ws/reconnect"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

function OpenDmTypingBlockHarness() {
  const { blocked } = useFriends({ enabled: false })
  const typingUsers = useCommunityStore((state) => state.typingByScope.get("dm:dm_1"))
  const dmBlocked = blocked.some((item) => item.userId === "peer")
  const typingNames = typingUsers ? [...typingUsers.values()].filter(Boolean) : []
  return (
    <div>
      {typingNames.length > 0 ? (
        <div data-testid="dm-typing-indicator">{typingNames.join(", ")} is typing</div>
      ) : null}
      {dmBlocked ? (
        <div data-testid={tid.dmBlockedNotice}>You blocked Peer.</div>
      ) : (
        <div data-testid="dm-composer-active">Composer</div>
      )}
    </div>
  )
}

function wrapper() {
  return function DmBlockTestProvider({ children }: PropsWithChildren) {
    return (
      <CommunityTestProvider client={capturedQueryClient} registry={canonicalRegistry!} retainOwner>
        <CurrentUserProvider initialUser={{ id: "u_me", email: "me@example.test" }}>
          {children}
        </CurrentUserProvider>
      </CommunityTestProvider>
    )
  }
}

describe("open DM peer block with active typing indicator and reconnect", () => {
  it("clears the typing indicator, swaps Composer to blocked notice, and keeps blocked notice after reconnect", async () => {
    await writeCommunityProfilePatches(
      [
        communityUserProfilePatch("u_me", profileResourceFixture({ id: "u_me", name: "Viewer", discriminator: "0001" })),
        communityUserProfilePatch("peer", profileResourceFixture({ id: "peer", name: "Peer", discriminator: "0002" })),
      ],
      canonicalRegistry!,
    )
    await writeCommunityCollectionRows(
      canonicalRegistry!,
      "channels",
      [{
        id: "dm_1",
        serverId: null,
        categoryId: null,
        parentChannelId: null,
        parentMessageId: null,
        type: "dm",
        name: null,
        topic: "",
        position: 0,
        creatorId: null,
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
      canonicalRegistry!,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm_1", "u_me", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm_1", "peer", "access", { source: "explicit" }),
      ],
      (row) => row.id,
    )

    const api = getCommunityApiFetchMock()
    api.mockImplementation((async (rawPath: unknown) => {
      const path = String(rawPath)
      if (path === "/api/community/friends/accepted") {
        return { contractVersion: BUSINESS_SCHEMA_VERSION, friends: [], resources: resourceBundleFixture({ viewerId: "u_me" }) }
      }
      if (path === "/api/community/friends/pending") {
        return { contractVersion: BUSINESS_SCHEMA_VERSION, pending: [], resources: resourceBundleFixture({ viewerId: "u_me" }) }
      }
      if (path === "/api/community/friends/blocked") {
        return {
          contractVersion: BUSINESS_SCHEMA_VERSION,
          blocked: [{ userId: "peer" }],
          resources: resourceBundleFixture({
            viewerId: "u_me",
            profiles: [profileResourceFixture({ id: "peer", name: "Peer", discriminator: "0002" })],
          }),
        }
      }
      if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
      if (path === "/api/community/users/me/attention") {
        return {
          scopes: [],
          items: [],
          limit: 50,
          truncated: false,
          included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          resources: resourceBundleFixture({ viewerId: "u_me" }),
        }
      }
      if (path === "/api/community/users/u_me/profile") {
        return { id: "u_me", name: "Viewer", discriminator: "0001", aboutMe: "", bannerColor: null, avatar: null, avatarVersion: 0, statusEmoji: null, statusText: "" }
      }
      return {}
    }) as never)

    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    await mountHook({ viewerUserId: "u_me" })

    const view = render(<OpenDmTypingBlockHarness />, { wrapper: wrapper() })

    // Peer's typing indicator is active in the open DM and Composer is visible.
    act(() => {
      applyTypingIndicator(capturedQueryClient, "dm:dm_1", "peer", "Peer")
    })
    expect(view.getByTestId("dm-typing-indicator").textContent).toContain("Peer is typing")
    expect(view.getByTestId("dm-composer-active")).toBeDefined()
    expect(view.queryByTestId(tid.dmBlockedNotice)).toBeNull()

    // Viewer blocks peer -> community:friend.block arrives.
    await act(async () => {
      await capturedOnMessage!(currentCommunityEventFixture({
        type: "community:friend.block",
        userId: "peer",
        blockedByViewer: true,
      }))
    })

    await waitFor(() => {
      expect(getCapturedRuntime().ui.get().typingByScope.get("dm:dm_1")).toBeUndefined()
      expect(view.queryByTestId("dm-typing-indicator")).toBeNull()
      expect(view.queryByTestId("dm-composer-active")).toBeNull()
      expect(view.getByTestId(tid.dmBlockedNotice).textContent).toContain("You blocked Peer.")
    })

    // After WS reconnect reconciliation, the same tab still shows the blocked notice (and no typing/composer).
    await act(async () => {
      await reconcileCommunityWsReconnect(capturedQueryClient, 1_000, { viewerUserId: "u_me" })
    })
    await waitFor(() => {
      expect(view.queryByTestId("dm-typing-indicator")).toBeNull()
      expect(view.queryByTestId("dm-composer-active")).toBeNull()
      expect(view.getByTestId(tid.dmBlockedNotice).textContent).toContain("You blocked Peer.")
    })
  })
})
