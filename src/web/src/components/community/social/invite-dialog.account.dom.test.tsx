import React from "react"
import { beforeEach, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import type { Friend } from "@/lib/community/models/people"

const mocks = vi.hoisted(() => ({
  resolveInvite: vi.fn(),
  createDm: vi.fn(),
  acceptDm: vi.fn(),
  addOwnedBot: vi.fn(),
  toast: vi.fn(),
  friends: [] as Friend[],
  friendsObserved: true,
  invites: [] as Array<{ code: string }>,
}))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/hooks/community/use-invitable-friends", () => ({
  useInvitableFriends: () => ({
    friends: mocks.friends,
    totalFriends: mocks.friends.length,
    data: { friends: mocks.friends },
    observed: mocks.friendsObserved,
    isLoading: false,
    isError: false,
    isFetching: false,
    isCurrentRead: () => mocks.friendsObserved,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-friends", () => ({ useFriendsPresence: () => ({ online: [] }) }))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({
    invites: mocks.invites,
    observed: mocks.invites.length > 0,
    isLoading: false,
    isCurrentRead: () => mocks.invites.length > 0,
  }),
}))
vi.mock("@/hooks/community/mutations", async () => {
  const { useMutation } = await import("@tanstack/react-query")
  return {
    useResolveOrCreateInvite: () => useMutation({ mutationFn: mocks.resolveInvite }),
    useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
    useAddOwnedBotToServer: () => ({ mutateAsync: mocks.addOwnedBot }),
  }
})
vi.mock("@/hooks/community/use-dm-message-sender", () => ({ useDmMessageSender: () => ({ accept: mocks.acceptDm }) }))

import { InviteDialog } from "./invite-dialog"

beforeEach(() => {
  vi.clearAllMocks()
  mocks.friends = []
  mocks.friendsObserved = true
  mocks.invites = []
})

it("keeps an invitation dialog open without resolving an invite until its original account confirms", async () => {
  const owner = await createCommunityQueryOwner()
  owner.registry.bindAuthentication(() => undefined, async () => {})
  mocks.resolveInvite.mockResolvedValue({ token: "invite" })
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
  mocks.createDm.mockResolvedValue({ conversation: { id: "dm-hidden" } })
  mocks.acceptDm.mockReturnValue({ accepted: true, committed: Promise.resolve({ ok: true }) })
  mocks.resolveInvite.mockResolvedValue({ token: "inv-token" })
  mocks.invites = [{ code: "inv-token" }]
  mocks.friends = [
    { id: "f1", userId: "peer-active", name: "Active Friend", discriminator: "0001", sub: "Active#0001", avatar: "A", avatarVersion: 0, status: "online" },
    { id: "f2", userId: "peer-hidden", name: "Hidden Friend", discriminator: "0002", sub: "Hidden#0002", avatar: "H", avatarVersion: 0, status: "online" },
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
  expect(mocks.addOwnedBot).not.toHaveBeenCalled()
})

it("adds an owned bot directly without waiting for an invite token or sending a DM", async () => {
  const owner = await createCommunityQueryOwner()
  mocks.resolveInvite.mockRejectedValue(new Error("invite cap reached"))
  mocks.addOwnedBot.mockResolvedValue({
    serverId: "s1",
    online: true,
    alreadyMember: false,
    member: { id: "m1", serverId: "s1", userId: "bot_1", role: "member", joinedAt: "2026-12-02T08:00:00.000Z", userName: "Maia", userImage: null, userAvatarVersion: 0, discriminator: "6751" },
  })
  mocks.friends = [
    { id: "self-bot:bot_1", userId: "bot_1", name: "Maia", discriminator: "6751", avatar: "M", avatarVersion: 0, status: "online", sub: "" },
    { id: "fr_alice", userId: "u_alice", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 0, status: "online", sub: "" },
  ]
  render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Gus" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  const addButton = screen.getByRole("button", { name: "Add" })
  const inviteButton = screen.getByRole("button", { name: "Invite" })
  expect(addButton).toBeEnabled()
  expect(inviteButton).toBeDisabled()

  fireEvent.click(addButton)

  await waitFor(() => expect(mocks.addOwnedBot).toHaveBeenCalledWith(expect.objectContaining({ serverId: "s1", userId: "bot_1" })))
  await waitFor(() => expect(screen.getByRole("button", { name: "Added" })).toBeDisabled())
  expect(mocks.createDm).not.toHaveBeenCalled()
  expect(mocks.acceptDm).not.toHaveBeenCalled()
  expect(mocks.toast).toHaveBeenCalledWith("Maia joined Alook")
})
