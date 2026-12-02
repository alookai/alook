import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { friendBucketScenarioFixture, profileResourceFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import { friendsQueryFn } from "@/hooks/community/use-friends"
import MeFriendsPage from "./friends-route"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityModuleLocation: () => ({ router: { push: vi.fn(), replace: vi.fn() }, searchParams: new URLSearchParams() }),
}))
vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))

describe("Friends route cached display and first-read errors", () => {
  it.each(["rows", "known-empty", "unread"])("renders %s truthfully and keeps Retry on the unread failure", async mode => {
    const { client, registry } = await createCommunityQueryOwner()
    if (mode === "rows") {
      await writeCommunityCollectionRows(registry, "profiles", [profileResourceFixture({ id: "peer", name: "Cached peer" })], row => row.id)
      await writeCommunityCollectionRows(registry, "friendships", [{ id: "friend", userId: "peer", kind: "accepted" }], row => row.id)
    } else if (mode === "known-empty") client.setQueryData(communityKeys.friends(), { ids: [] })
    apiFetchMock.mockRejectedValue(new Error("Refresh unavailable"))
    const view = render(<CommunityTestProvider client={client} registry={registry} retainOwner><MeFriendsPage /></CommunityTestProvider>)
    await act(async () => { await client.query({ queryKey: communityKeys.friends(), queryFn: friendsQueryFn, staleTime: 0 }).catch(() => undefined) })
    await waitFor(() => expect(client.getQueryState(communityKeys.friends())?.status).toBe("error"))
    if (mode === "rows") {
      await waitFor(() => expect(view.getByText("Cached peer")).toBeVisible())
      expect(view.queryByText("Couldn't load friends")).toBeNull()
    } else if (mode === "known-empty") {
      await waitFor(() => expect(view.getByText("No friends yet. Add someone from the New tab.")).toBeVisible())
      expect(view.queryByText("Couldn't load friends")).toBeNull()
    } else {
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load friends")
      expect(view.queryByText("No friends yet. Add someone from the New tab.")).toBeNull()
      apiFetchMock.mockImplementation(async (url: string) => friendBucketScenarioFixture(url.endsWith("/accepted") ? "friends" : url.endsWith("/pending") ? "pending" : "blocked", []))
      fireEvent.click(view.getByRole("button", { name: "Retry" }))
      await waitFor(() => expect(view.getByText("No friends yet. Add someone from the New tab.")).toBeVisible())
      expect(client.getQueryState(communityKeys.friends())?.status).toBe("success")
    }
  })

  it("navigates immediately with 0 POST on cached active DM, falls back on hidden DM, and ignores stale miss resolution", async () => {
    apiFetchMock.mockReset()
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const navigatePath = vi.fn()
    const cancelPendingNavigation = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath, cancelPendingNavigation })

    await writeCommunityCollectionRows(
      registry,
      "profiles",
      [
        profileResourceFixture({ id: "peer-active", name: "Active Peer" }),
        profileResourceFixture({ id: "peer-hidden", name: "Hidden Peer" }),
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "friendships",
      [
        { id: "f-active", userId: "peer-active", kind: "accepted" },
        { id: "f-hidden", userId: "peer-hidden", kind: "accepted" },
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "channels",
      [
        canonicalChannelRow(channelResourceFixture({ id: "dm-active", type: "dm", serverId: null, name: null })),
        canonicalChannelRow(channelResourceFixture({ id: "dm-hidden", type: "dm", serverId: null, name: null })),
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm-active", "viewer", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-active", "peer-active", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-hidden", "viewer", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-hidden", "peer-hidden", "access", { source: "added" }),
      ],
      (row) => row.id,
    )
    client.setQueryData(communityKeys.friends(), { ids: ["f-active", "f-hidden"] })
    client.setQueryData(communityKeys.dms(), { ids: ["dm-active"] })

    const view = render(<CommunityTestProvider client={client} registry={registry} userId="viewer" retainOwner><MeFriendsPage /></CommunityTestProvider>)
    const activeButton = await waitFor(() => view.getByRole("button", { name: /^Active Peer/ }))
    const hiddenButton = view.getByRole("button", { name: /^Hidden Peer/ })

    // Clicking active peer hits cache -> 0 POST, instant navigation.
    fireEvent.click(activeButton)
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/dm-active")

    navigatePath.mockClear()
    // Clicking hidden peer falls back to POST /api/community/channels.
    let resolveHidden!: (value: { conversation: { id: string } }) => void
    apiFetchMock.mockReturnValueOnce(new Promise((done) => { resolveHidden = done }))
    fireEvent.click(hiddenButton)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ type: "dm", userId: "peer-hidden" }) }),
    ))

    // Newer click on active peer supersedes the pending POST for hidden peer.
    fireEvent.click(activeButton)
    expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/dm-active")

    await act(async () => { resolveHidden({ conversation: { id: "dm-hidden" } }) })
    expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/dm-active")
    view.unmount()
  })
})
