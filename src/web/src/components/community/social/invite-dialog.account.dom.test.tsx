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
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import type { Friend } from "@/lib/community/models/people"
import { ApiError } from "@/lib/errors"

const mocks = vi.hoisted(() => ({
  resolveInvite: vi.fn(),
  createDm: vi.fn(),
  acceptDm: vi.fn(),
  addOwnedBot: vi.fn(),
  toast: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  friends: [] as Friend[],
  friendsObserved: true,
  friendsData: { friends: [] as Friend[] } as { friends: Friend[] } | undefined,
  friendsIsError: false,
  friendsError: null as unknown,
  invites: [] as Array<{
    code: string
    uses?: number
    maxUses?: number | null
    expiresAt?: string | null
    creatorId?: string | null
  }>,
  invitesIsError: false,
  invitesError: null as unknown,
  invitesRefetch: vi.fn(),
}))
vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))
vi.mock("sonner", () => ({
  toast: Object.assign(mocks.toast, { success: mocks.toastSuccess, error: mocks.toastError }),
}))
vi.mock("@/hooks/community/use-invitable-friends", () => ({
  useInvitableFriends: () => ({
    friends: mocks.friends,
    totalFriends: mocks.friends.length,
    data: mocks.friendsData,
    observed: mocks.friendsObserved,
    isLoading: false,
    isError: mocks.friendsIsError,
    error: mocks.friendsError,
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
    isError: mocks.invitesIsError,
    error: mocks.invitesError,
    isFetching: false,
    refetch: mocks.invitesRefetch,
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
  mocks.friendsData = { friends: [] }
  mocks.friendsIsError = false
  mocks.friendsError = null
  mocks.invites = []
  mocks.invitesIsError = false
  mocks.invitesError = null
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
  expect(mocks.toast).not.toHaveBeenCalled()
})

it("shows classified error + Try again without Ref on initial invite error and recovers on retry", async () => {
  const owner = await createCommunityQueryOwner()
  const err503 = new ApiError(
    "Something went wrong.",
    503,
    undefined,
    "/api/community/servers/:id/invites",
    { kind: "server", code: "server_error", retryable: true, isJson: false, traceId: "req-503-inv" },
  )
  mocks.resolveInvite.mockRejectedValueOnce(err503).mockResolvedValueOnce({ token: "inv-ok" })

  const view = render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong."),
  )
  expect(screen.queryByText(/Ref:/)).toBeNull()
  expect(screen.queryByText("Loading link…")).not.toBeInTheDocument()
  expect(mocks.toastError).not.toHaveBeenCalled()

  mocks.invites = [{ code: "inv-ok" }]
  fireEvent.click(screen.getByRole("button", { name: "Try again" }))
  await waitFor(() => expect(mocks.resolveInvite).toHaveBeenCalledTimes(2))
  view.rerender(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)
  await waitFor(() => expect(screen.getByDisplayValue(/\/c\/invite\/inv-ok$/)).toBeInTheDocument())
})

it("shows classified error + Try again when invitesQuery errors with no active invite", async () => {
  const owner = await createCommunityQueryOwner()
  mocks.resolveInvite.mockResolvedValue({ token: "inv-1" })
  mocks.invitesIsError = true
  mocks.invitesError = new ApiError(
    "Something went wrong.",
    503,
    undefined,
    "/api/community/servers/:id/invites",
    { kind: "server", code: "server_error", retryable: true, isJson: false, traceId: "req-list-503" },
  )
  mocks.friendsData = undefined
  mocks.friendsIsError = true
  mocks.friendsError = new ApiError(
    "Couldn't connect. Try another network.",
    403,
    undefined,
    "/api/community/friends",
    { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
  )

  render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong."),
  )
  expect(screen.queryByText(/Ref:/)).toBeNull()
  expect(screen.queryByText("Loading link…")).not.toBeInTheDocument()
  expect(screen.getByText("Couldn't connect. Try another network.")).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "Try again" }))
  expect(mocks.invitesRefetch).toHaveBeenCalledOnce()
})

it("uses toastApiError on send/add failures and shows classified error on custom link failure", async () => {
  const owner = await createCommunityQueryOwner()
  mocks.invites = [{ code: "inv-existing" }]
  const customErr = new ApiError(
    "Something went wrong.",
    502,
    undefined,
    "/api/community/servers/:id/invites",
    { kind: "server", code: "server_error", retryable: true, isJson: false, traceId: "req-custom-502" },
  )
  const permErr = new ApiError(
    "You don't have permission.",
    403,
    undefined,
    "/api/community/servers/:id/invites",
    { kind: "permission", code: "not_allowed", retryable: false, isJson: true },
  )
  mocks.resolveInvite
    .mockResolvedValueOnce({ token: "inv-existing" })
    .mockRejectedValueOnce(customErr)
    .mockRejectedValueOnce(permErr)
  mocks.addOwnedBot.mockRejectedValueOnce(new Error("raw internal db failure"))
  mocks.friends = [
    {
      id: "self-bot:bot_1",
      userId: "bot_1",
      name: "Maia",
      discriminator: "6751",
      avatar: "M",
      avatarVersion: 0,
      status: "online",
      sub: "",
    },
  ]

  render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  await waitFor(() => expect(screen.getByRole("button", { name: "Add" })).toBeEnabled())
  fireEvent.click(screen.getByRole("button", { name: "Add" }))
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't add bot"))
  expect(mocks.toast).not.toHaveBeenCalledWith("raw internal db failure")

  fireEvent.click(screen.getByRole("button", { name: "New link options" }))
  fireEvent.click(screen.getByRole("button", { name: "Create new link" }))
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong."),
  )
  expect(screen.queryByText(/Ref:/)).toBeNull()

  fireEvent.click(screen.getByRole("button", { name: "Create new link" }))
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission."),
  )
  expect(screen.queryByText(/Ref:/)).toBeNull()

  // Closing and reopening New link options clears the stale custom-link error
  fireEvent.click(screen.getByRole("button", { name: "New link options" }))
  fireEvent.click(screen.getByRole("button", { name: "New link options" }))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
})

it("shows inline Copied on Copy without toast and uses toast.error / toast.success", async () => {
  const owner = await createCommunityQueryOwner()
  mocks.toast.mockClear()
  mocks.toastSuccess.mockClear()
  mocks.toastError.mockClear()
  mocks.invites = [{ code: "inv-copy-1" }]
  mocks.resolveInvite
    .mockResolvedValueOnce({ token: "inv-copy-1" })
    .mockResolvedValueOnce({ token: "inv-copy-2" })
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"))
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

  render(<CommunityTestProvider client={owner.client} registry={owner.registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
      <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Alook" />
    </CurrentUserProvider>
  </CommunityTestProvider>)

  const copyBtn = await screen.findByRole("button", { name: "Copy" })
  fireEvent.click(copyBtn)
  await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument())
  expect(mocks.toast).not.toHaveBeenCalled()
  expect(mocks.toastSuccess).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "Copied" }))
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't copy — copy manually"))

  fireEvent.click(screen.getByRole("button", { name: "New link options" }))
  fireEvent.click(screen.getByRole("button", { name: "Create new link" }))
  await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("New invite link created"))
})

it("switches to Badge tab with defaults, live preview, Markdown/HTML copy, and WAE tracking", async () => {
  const owner = await createCommunityQueryOwner()
  mocks.invites = [{ code: "nC7ax53lwm", uses: 0, maxUses: null, expiresAt: null }]
  mocks.resolveInvite.mockResolvedValue({ token: "nC7ax53lwm" })
  const writeText = vi.fn().mockResolvedValue(undefined)
  const prevClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

  try {
    const view = render(
      <CommunityTestProvider client={owner.client} registry={owner.registry}>
        <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
          <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Preview studio" />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const badgeTab = await screen.findByRole("tab", { name: "Badge" })
    fireEvent.click(badgeTab)

    const preview = await screen.findByRole("img", { name: "Preview studio: Join" })
    expect(preview.getAttribute("src")).toMatch(/^data:image\/svg\+xml;charset=utf-8,/)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "invite_dialog.switch_mode",
      surface: "invite_dialog",
      target: "badge",
    })

    const leftInput = screen.getByLabelText("Left") as HTMLInputElement
    const rightInput = screen.getByLabelText("Right") as HTMLInputElement
    expect(leftInput.value).toBe("Preview studio")
    expect(rightInput.value).toBe("Join")
    expect(screen.queryByText(/use a permanent link/)).not.toBeInTheDocument()

    // Customize Left & Right and verify live SVG preview + Markdown/HTML clipboard copy
    fireEvent.change(leftInput, { target: { value: "A & B [Dev]" } })
    fireEvent.change(rightInput, { target: { value: "Chat" } })
    expect(screen.getByRole("img", { name: "A & B [Dev]: Chat" })).toBeInTheDocument()

    const origin = window.location.origin
    fireEvent.click(screen.getByRole("button", { name: "Copy Markdown" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText).toHaveBeenLastCalledWith(
      `[![A & B \\[Dev\\]: Chat](${origin}/badge/A%20%26%20B%20%5BDev%5D/Chat)](${origin}/c/invite/nC7ax53lwm)`,
    )
    await waitFor(() => expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument())
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "invite_dialog.copy_badge",
      surface: "invite_dialog",
      target: "markdown",
    })

    fireEvent.click(screen.getByRole("button", { name: "Copy HTML" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
    expect(writeText).toHaveBeenLastCalledWith(
      `<a href="${origin}/c/invite/nC7ax53lwm">`
        + `<img src="${origin}/badge/A%20%26%20B%20%5BDev%5D/Chat" alt="A &amp; B [Dev]: Chat" /></a>`,
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "invite_dialog.copy_badge",
      surface: "invite_dialog",
      target: "html",
    })

    // Clearing both inputs falls back cleanly to serverName + "Join"
    fireEvent.change(leftInput, { target: { value: "   " } })
    fireEvent.change(rightInput, { target: { value: "" } })
    expect(screen.getByRole("img", { name: "Preview studio: Join" })).toBeInTheDocument()

    // Switching back to Link tab and switching servers resets mode & default labels
    fireEvent.click(screen.getByRole("tab", { name: "Link" }))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "invite_dialog.switch_mode",
      surface: "invite_dialog",
      target: "link",
    })

    mocks.invites = [{ code: "srv2tok", uses: 0, maxUses: null, expiresAt: null }]
    mocks.resolveInvite.mockResolvedValue({ token: "srv2tok" })
    view.rerender(
      <CommunityTestProvider client={owner.client} registry={owner.registry}>
        <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
          <InviteDialog open onOpenChange={() => {}} serverId="s2" serverName="Design Lab" />
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )
    fireEvent.click(await screen.findByRole("tab", { name: "Badge" }))
    expect((await screen.findByLabelText("Left") as HTMLInputElement).value).toBe("Design Lab")
    expect((screen.getByLabelText("Right") as HTMLInputElement).value).toBe("Join")

    // Verify every tracked WAE event passes full parseAnalyticsEvent validation
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalled()
    for (const [evt] of mocks.trackAnalyticsEvent.mock.calls) {
      expect(parseAnalyticsEvent(evt)).not.toBeNull()
    }
  } finally {
    if (prevClipboard) Object.defineProperty(navigator, "clipboard", prevClipboard)
    else Reflect.deleteProperty(navigator, "clipboard")
  }
})

it("shows expiring/limited badge guardrail and surfaces Use permanent errors without leaking state", async () => {
  const owner = await createCommunityQueryOwner()
  const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
  const permErr = new ApiError(
    "You don't have permission.",
    403,
    undefined,
    "/api/community/servers/:id/invites",
    { kind: "permission", code: "not_allowed", retryable: false, isJson: true, traceId: "req-perm-403" },
  )
  mocks.invites = [
    { code: "exp-1", uses: 0, maxUses: 10, expiresAt: futureExpiry, creatorId: "viewer" },
    { code: "other-perm", uses: 0, maxUses: null, expiresAt: null, creatorId: "other-admin" },
  ]
  mocks.resolveInvite
    .mockResolvedValueOnce({ token: "exp-1" })
    .mockRejectedValueOnce(permErr)
    .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    .mockRejectedValueOnce(permErr)
    .mockResolvedValueOnce({ token: "perm-1" })

  const view = render(
    <CommunityTestProvider client={owner.client} registry={owner.registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
        <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Studio" />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )

  fireEvent.click(await screen.findByRole("tab", { name: "Badge" }))
  expect(await screen.findByText("This link expires — use a permanent link.")).toBeInTheDocument()

  // First attempt fails (does not reuse other-admin's permanent invite) -> toast + visible Badge alert
  fireEvent.click(screen.getByRole("button", { name: "Use permanent" }))
  await waitFor(() => expect(mocks.resolveInvite).toHaveBeenCalledTimes(2))
  expect(mocks.resolveInvite).toHaveBeenLastCalledWith(
    expect.objectContaining({ forceNew: true }),
    expect.any(Object),
  )
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("You don't have permission."))
  expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission.")
  expect(screen.queryByText(/Ref:/)).toBeNull()
  expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalledWith(
    expect.objectContaining({ name: "invite_dialog.use_permanent" }),
  )

  // Opening New link options clears the Badge error and never leaks it into custom options
  fireEvent.click(screen.getByRole("button", { name: "New link options" }))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "New link options" }))

  // Aborted request stays silent without toast or alert
  mocks.toastError.mockClear()
  fireEvent.click(screen.getByRole("button", { name: "Use permanent" }))
  await waitFor(() => expect(mocks.resolveInvite).toHaveBeenCalledTimes(3))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  expect(mocks.toastError).not.toHaveBeenCalled()

  // Switching tabs clears a visible Badge error cleanly
  fireEvent.click(screen.getByRole("button", { name: "Use permanent" }))
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission."))
  fireEvent.click(screen.getByRole("tab", { name: "Link" }))
  fireEvent.click(screen.getByRole("tab", { name: "Badge" }))
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()

  // Retry succeeds -> switches to newly created permanent invite and hides guardrail
  mocks.invites = [
    { code: "perm-1", uses: 0, maxUses: null, expiresAt: null, creatorId: "viewer" },
    { code: "exp-1", uses: 0, maxUses: 10, expiresAt: futureExpiry, creatorId: "viewer" },
  ]
  fireEvent.click(screen.getByRole("button", { name: "Use permanent" }))
  await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Switched to a permanent link"))
  expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
    kind: "interaction",
    name: "invite_dialog.use_permanent",
    surface: "invite_dialog",
  })

  view.rerender(
    <CommunityTestProvider client={owner.client} registry={owner.registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
        <InviteDialog open onOpenChange={() => {}} serverId="s1" serverName="Studio" />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  await waitFor(() => expect(screen.queryByText(/use a permanent link/)).not.toBeInTheDocument())

  // Limited-uses-only invite shows the limited hint variant
  mocks.invites = [{ code: "lim-1", uses: 2, maxUses: 5, expiresAt: null, creatorId: "viewer" }]
  mocks.resolveInvite.mockResolvedValue({ token: "lim-1" })
  view.rerender(
    <CommunityTestProvider client={owner.client} registry={owner.registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
        <InviteDialog open onOpenChange={() => {}} serverId="s3" serverName="Studio" />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  fireEvent.click(await screen.findByRole("tab", { name: "Badge" }))
  expect(await screen.findByText("Limited uses — use a permanent link.")).toBeInTheDocument()

  for (const [evt] of mocks.trackAnalyticsEvent.mock.calls) {
    expect(parseAnalyticsEvent(evt)).not.toBeNull()
  }
})

it("reuses an existing viewer-owned permanent invite on Use permanent with zero network calls", async () => {
  const owner = await createCommunityQueryOwner()
  const futureExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
  mocks.invites = [
    { code: "exp-only", uses: 0, maxUses: null, expiresAt: futureExpiry, creatorId: "viewer" },
    { code: "perm-reused", uses: 4, maxUses: null, expiresAt: null, creatorId: "viewer" },
  ]
  mocks.resolveInvite.mockResolvedValue({ token: "exp-only" })

  render(
    <CommunityTestProvider client={owner.client} registry={owner.registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer" }}>
        <InviteDialog open onOpenChange={() => {}} serverId="s4" serverName="Studio" />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )

  fireEvent.click(await screen.findByRole("tab", { name: "Badge" }))
  expect(await screen.findByText("This link expires — use a permanent link.")).toBeInTheDocument()
  expect(mocks.resolveInvite).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByRole("button", { name: "Use permanent" }))
  await waitFor(() => expect(screen.queryByText(/use a permanent link/)).not.toBeInTheDocument())
  expect(mocks.resolveInvite).toHaveBeenCalledTimes(1)
  expect(mocks.toastSuccess).toHaveBeenCalledWith("Switched to a permanent link")
  expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
    kind: "interaction",
    name: "invite_dialog.use_permanent",
    surface: "invite_dialog",
  })

  // Link tab immediately reflects the reused permanent invite code
  fireEvent.click(screen.getByRole("tab", { name: "Link" }))
  expect(screen.getByDisplayValue(/\/c\/invite\/perm-reused$/)).toBeInTheDocument()

  for (const [evt] of mocks.trackAnalyticsEvent.mock.calls) {
    expect(parseAnalyticsEvent(evt)).not.toBeNull()
  }
})
