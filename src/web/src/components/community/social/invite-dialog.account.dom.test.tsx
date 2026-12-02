import React from "react"
import { expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"

const mocks = vi.hoisted(() => ({
  resolveInvite: vi.fn(),
  createDm: vi.fn(),
  acceptDm: vi.fn(),
  friends: [] as Array<{ id: string; userId: string; name: string; sub: string; avatar: string; status: "online" }>,
  invites: [] as Array<{ code: string }>,
}))
vi.mock("@/hooks/community/use-invitable-friends", () => ({
  useInvitableFriends: () => ({
    friends: mocks.friends,
    totalFriends: mocks.friends.length,
    data: { friends: mocks.friends },
    observed: true,
    isLoading: false,
    isError: false,
    isFetching: false,
    isCurrentRead: () => true,
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({ useFriendsPresence: () => ({ online: [] }) }))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({
    invites: mocks.invites,
    observed: mocks.invites.length > 0,
    isLoading: false,
    isCurrentRead: () => true,
  }),
}))
vi.mock("@/hooks/community/mutations", async () => {
  const { useMutation } = await import("@tanstack/react-query")
  return {
    useResolveOrCreateInvite: () => useMutation({ mutationFn: mocks.resolveInvite }),
    useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
  }
})
vi.mock("@/hooks/community/use-dm-message-sender", () => ({ useDmMessageSender: () => ({ accept: mocks.acceptDm }) }))

import { InviteDialog } from "./invite-dialog"

it("keeps an invitation dialog open without resolving an invite until its original account confirms", async () => {
  const owner = await createCommunityQueryOwner()
  owner.registry.bindAuthentication(() => undefined, async () => {})
  mocks.friends = []
  mocks.invites = []
  mocks.resolveInvite.mockReset().mockResolvedValue({ token: "invite" })
  render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Server" />
    </CurrentUserProvider>
  </CommunityTestProvider>)
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(mocks.resolveInvite).not.toHaveBeenCalled()
  await act(async () => { owner.registry.bindAuthentication(() => "viewer", async () => {}); owner.registry.confirmAuthentication() })
  expect(mocks.resolveInvite).toHaveBeenCalledOnce()
  expect(screen.getByRole("dialog")).toBeInTheDocument()
})

it("sends invites directly to an active cached DM with zero POST calls and falls back on hidden DM", async () => {
  const owner = await createCommunityQueryOwner("viewer")
  owner.registry.bindAuthentication(() => "viewer", async () => {})
  owner.registry.confirmAuthentication()
  mocks.createDm.mockReset().mockResolvedValue({ conversation: { id: "dm-hidden" } })
  mocks.acceptDm.mockReset().mockReturnValue({ accepted: true, committed: Promise.resolve({ ok: true }) })
  mocks.resolveInvite.mockReset().mockResolvedValue({ token: "inv-token" })
  mocks.invites = [{ code: "inv-token" }]
  mocks.friends = [
    { id: "f1", userId: "peer-active", name: "Active Friend", sub: "Active#0001", avatar: "A", status: "online" },
    { id: "f2", userId: "peer-hidden", name: "Hidden Friend", sub: "Hidden#0002", avatar: "H", status: "online" },
  ]
  await writeCommunityCollectionRows(
    owner.registry,
    "channels",
    [
      canonicalChannelRow(channelResourceFixture({ id: "dm-active", type: "dm", serverId: null, name: null })),
      canonicalChannelRow(channelResourceFixture({ id: "dm-hidden", type: "dm", serverId: null, name: null })),
    ],
    (row) => row.id,
  )
  await writeCommunityCollectionRows(
    owner.registry,
    "channelMemberships",
    [
      canonicalChannelMembershipRow("dm-active", "viewer", "access", { source: "added" }),
      canonicalChannelMembershipRow("dm-active", "peer-active", "access", { source: "added" }),
      canonicalChannelMembershipRow("dm-hidden", "viewer", "access", { source: "added" }),
      canonicalChannelMembershipRow("dm-hidden", "peer-hidden", "access", { source: "added" }),
    ],
    (row) => row.id,
  )
  owner.client.setQueryData(communityKeys.dms(), { ids: ["dm-active"] })

  render(<CommunityTestProvider client={owner.client} registry={owner.registry} userId="viewer" retainOwner>
    <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@example.test", avatar: "V" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Server" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  const inviteButtons = await waitFor(() => {
    const buttons = screen.getAllByRole("button", { name: "Invite" })
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).not.toBeDisabled()
    expect(buttons[1]).not.toBeDisabled()
    return buttons
  })

  // Active cached DM -> 0 createOrGetDm POST calls.
  fireEvent.click(inviteButtons[0]!)
  await waitFor(() => expect(mocks.acceptDm).toHaveBeenCalledWith(expect.objectContaining({ dmId: "dm-active" })))
  expect(mocks.createDm).not.toHaveBeenCalled()

  // Hidden DM -> falls back to createOrGetDm POST.
  fireEvent.click(inviteButtons[1]!)
  await waitFor(() => expect(mocks.createDm).toHaveBeenCalledWith(expect.objectContaining({ userId: "peer-hidden" })))
  await waitFor(() => expect(mocks.acceptDm).toHaveBeenCalledWith(expect.objectContaining({ dmId: "dm-hidden" })))
})
