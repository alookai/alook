import { QueryClient } from "@tanstack/react-query"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { SELF_BOT_FRIENDSHIP_PREFIX } from "@alook/shared"
import { render, fireEvent, screen } from "@testing-library/react"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { installMatchMediaMock } from "@/test/react-dom-harness"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { DmFollowingBotsProvider } from "../channel-following-bots"
import { CreateGroupDmDialog, GroupDmInviteDialog } from "./create-group-dm-dialog"
import { DmSidebar } from "./dm-sidebar"
import { ChannelHeader } from "../channel-header"
import { ChannelPill } from "../../messages/markdown/inline-marks"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"
import type { DM, GroupDmMemberPreview } from "@/lib/community/models/people"

const mockGroupDmState = vi.hoisted(() => ({
  friends: [] as Array<{ id: string; userId: string; name: string; discriminator: string; avatar: string; status: "online" | "offline" }>,
  friendsLoading: false,
  friendsError: false,
  friendsFetching: false,
  refetchFriends: vi.fn(),
  bots: [] as Array<{ id: string; name: string; image: string | null; isActive?: boolean; presence?: "online" | "offline" }>,
  createMutateAsync: vi.fn(),
  createPending: false,
  toastError: vi.fn(),
}))

vi.mock("sonner", () => ({
  toast: { error: mockGroupDmState.toastError, success: vi.fn() },
}))

vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({
    friends: mockGroupDmState.friends,
    isLoading: mockGroupDmState.friendsLoading,
    isError: mockGroupDmState.friendsError,
    isFetching: mockGroupDmState.friendsFetching,
    refetch: mockGroupDmState.refetchFriends,
  }),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mockGroupDmState.bots,
  }),
}))

vi.mock("@/hooks/community/use-group-dm-mutations", () => ({
  useCreateGroupDm: () => ({
    isPending: mockGroupDmState.createPending,
    mutateAsync: mockGroupDmState.createMutateAsync,
  }),
  useInviteGroupDmMembers: () => ({
    mutateAsync: vi.fn(),
  }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-db/projections")>()
  return {
    ...actual,
    useCanonicalProfilesByUserId: () => new Map(),
  }
})

beforeAll(() => {
  installMatchMediaMock(false)
})

const previews: GroupDmMemberPreview[] = [
  { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0, kind: "human" },
  { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0, kind: "human" },
  { id: "u3", name: "Alli", avatar: "L", avatarVersion: 0, kind: "bot" },
]

describe("Group DM UI primitives", () => {
  it("renders a 2x2 collage avatar with tightened corner radii across sizes and fallback icon for empty", () => {
    const { container, rerender } = render(<GroupDmAvatar members={previews} size={32} />)
    const collage32 = container.querySelector('[data-slot="group-dm-avatar"]')
    expect(collage32).not.toBeNull()
    expect(collage32).toHaveClass(
      "rounded-md",
      "bg-foreground/8",
      "ring-1",
      "ring-inset",
      "ring-foreground/10",
    )
    expect(collage32).not.toHaveClass("bg-muted/75")
    expect(collage32).not.toHaveClass("ring-border/60")
    expect(collage32?.querySelectorAll('[data-slot="avatar"]').length).toBe(3)

    rerender(<GroupDmAvatar members={previews} size={24} />)
    expect(container.querySelector('[data-slot="group-dm-avatar"]')).toHaveClass("rounded-sm")

    rerender(<GroupDmAvatar members={previews} size={56} />)
    expect(container.querySelector('[data-slot="group-dm-avatar"]')).toHaveClass("rounded-lg")

    rerender(<GroupDmAvatar members={[]} size={32} />)
    const emptyAvatar = container.querySelector('[data-slot="group-dm-avatar"]')
    expect(emptyAvatar).toHaveClass(
      "bg-foreground/8",
      "ring-1",
      "ring-inset",
      "ring-foreground/10",
    )
    expect(emptyAvatar).not.toHaveClass("ring-border/60")
    expect(emptyAvatar?.querySelector("svg")).not.toBeNull()
  })

  it("renders group rows with collage avatar, member count badge, and create button in DmSidebar", () => {
    const onCreateGroupDm = vi.fn()
    const onNewFriend = vi.fn()
    const onNewBot = vi.fn()
    const dms: DM[] = [
      {
        id: "k7m3p9x2",
        userId: "",
        kind: "group_dm",
        name: "Launch Crew",
        discriminator: "",
        avatar: "L",
        avatarVersion: 0,
        creatorId: "u1",
        memberCount: 3,
        memberPreviews: previews,
        status: "offline",
        preview: "Ready to test",
        unread: true,
        lastUnreadSeq: 4,
      },
    ]
    const view = render(
      <DmSidebar
        dms={dms}
        activeDm={null}
        onPickDm={vi.fn()}
        onCreateGroupDm={onCreateGroupDm}
        onNewFriend={onNewFriend}
        onNewBot={onNewBot}
        onShowFriends={vi.fn()}
      />,
    )
    const contactsHeader = view.container.querySelector<HTMLElement>('[data-slot="dm-sidebar-contacts-header"]')
    expect(contactsHeader).not.toBeNull()
    expect(contactsHeader).toHaveTextContent("Contacts")
    expect(contactsHeader).toHaveClass("px-2", "gap-2")
    const createButton = view.getByTestId(tid.groupDmCreateOpen)
    expect(createButton).toHaveAttribute("data-variant", "secondary")
    expect(createButton).toHaveAccessibleName("New contact")
    fireEvent.click(createButton)
    expect(view.getByTestId(tid.dmSidebarContactsMenu)).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.contactsMenuNewFriend))
    expect(onNewFriend).toHaveBeenCalledTimes(1)
    fireEvent.click(createButton)
    fireEvent.click(view.getByTestId(tid.contactsMenuNewBot))
    expect(onNewBot).toHaveBeenCalledTimes(1)
    fireEvent.click(createButton)
    fireEvent.click(view.getByTestId(tid.contactsMenuNewGroup))
    expect(onCreateGroupDm).toHaveBeenCalledTimes(1)
    const row = view.getByTestId(tid.dmRow("k7m3p9x2"))
    expect(row).toHaveTextContent("Launch Crew")
    expect(row).not.toHaveTextContent("3")
    expect(row.querySelector('[data-slot="badge"]')).toBeNull()
    expect(row.querySelector('[data-slot="group-dm-avatar"]')).not.toBeNull()
  })

  it("aligns single-icon DM sidebar trailing status slots to the Contacts button column while right-aligning group clusters", () => {
    const dms: DM[] = [
      {
        id: "k7m3p9x2",
        userId: "",
        kind: "group_dm",
        name: "Launch Crew",
        discriminator: "",
        avatar: "L",
        avatarVersion: 0,
        creatorId: "u1",
        memberCount: 3,
        memberPreviews: previews,
        status: "offline",
        preview: "Group active",
      },
      {
        id: "dm-working",
        userId: "u2",
        kind: "dm",
        name: "Cecilia",
        discriminator: "7971",
        avatar: "C",
        avatarVersion: 0,
        status: "online",
        preview: "Working",
      },
      {
        id: "dm-unread",
        userId: "u3",
        kind: "dm",
        name: "Alli",
        discriminator: "4402",
        avatar: "A",
        avatarVersion: 0,
        status: "online",
        preview: "Unread",
        unread: true,
        lastUnreadSeq: 5,
      },
      {
        id: "dm-blocked",
        userId: "u4",
        kind: "dm",
        name: "Owen",
        discriminator: "2048",
        avatar: "O",
        avatarVersion: 0,
        status: "offline",
        preview: "Blocked",
      },
    ]
    const view = render(
      <DmFollowingBotsProvider
        enabled={false}
        previewChannels={{
          k7m3p9x2: [
            { id: "u2", name: "Alli", discriminator: "4402", avatar: null, running: true, lastActivityAt: "2026-12-05T10:00:00.000Z" },
          ],
          "dm-working": [
            { id: "u2", name: "Cecilia", discriminator: "7971", avatar: null, running: true, lastActivityAt: "2026-12-05T10:00:00.000Z" },
          ],
        }}
      >
        <DmSidebar
          dms={dms}
          activeDm="k7m3p9x2"
          blockedUserIds={new Set(["u4"])}
          friendRequestCount={3}
          onPickDm={vi.fn()}
          onCreateGroupDm={vi.fn()}
          onShowFriends={vi.fn()}
        />
      </DmFollowingBotsProvider>,
    )

    const createButton = view.getByTestId(tid.groupDmCreateOpen)
    expect(createButton).toHaveClass("size-7", "sm:size-6")

    const badgeSlot = view.container.querySelector<HTMLElement>('[data-slot="dm-sidebar-shortcut-badge-slot"]')
    expect(badgeSlot).not.toBeNull()
    expect(badgeSlot).toHaveClass("min-w-7", "sm:min-w-6")

    const working = view.getByTestId(tid.channelRowFollowingBots("dm-working"))
    expect(working.querySelector('[data-slot="following-bots-working"]')).not.toBeNull()
    expect(working.querySelector('[data-slot="following-bots-avatars"]')).toBeNull()

    const groupCluster = view.getByTestId(tid.channelRowFollowingBots("k7m3p9x2"))
    expect(groupCluster).toHaveClass("ml-auto")
    expect(groupCluster.querySelector('[data-slot="following-bots-avatars"]')).not.toBeNull()
    expect(groupCluster.querySelector('[data-slot="following-bots-working"]')).not.toBeNull()

    const unreadSlot = view.getByTestId(tid.dmRow("dm-unread")).querySelector<HTMLElement>('[data-slot="dm-sidebar-unread-indicator"]')
    expect(unreadSlot).not.toBeNull()
    expect(unreadSlot?.closest('[data-slot="dm-sidebar-trailing"]')).not.toBeNull()

    const blockedSlot = view.getByTestId(tid.dmRow("dm-blocked")).querySelector<HTMLElement>('[data-slot="dm-sidebar-blocked-indicator"]')
    expect(blockedSlot).not.toBeNull()
    expect(blockedSlot?.closest('[data-slot="dm-sidebar-trailing"]')).not.toBeNull()
  })

  it("reuses ChannelHeader for group chats with collage icon, count badge, and freeform rename", () => {
    const onRename = vi.fn()
    const view = render(
      <ChannelHeader
        channel="Launch Crew"
        leadingIcon={<GroupDmAvatar members={previews} size={24} />}
        badge={<span data-testid={tid.groupDmHeaderCount}>3 / 32</span>}
        rightPanel={null}
        onToggle={vi.fn()}
        tools={{ threads: false, pinned: false, members: true }}
        allowFreeformRename
        renameTitle="Rename Group"
        onRename={onRename}
        onLeave={vi.fn()}
        onDissolve={vi.fn()}
        noServerDefaultNotif
      />,
    )
    expect(view.getByTestId(tid.groupDmHeaderTitle)).toHaveTextContent("Launch Crew")
    expect(view.getByTestId(tid.groupDmHeaderCount)).toHaveTextContent("3 / 32")
    expect(view.getByTestId(tid.groupDmHeaderRename)).toBeInTheDocument()
  })

  it("exposes mobile-only Rename Group inside the overflow menu when mobileBack hides inline rename", async () => {
    const onRename = vi.fn().mockResolvedValue(undefined)
    const view = render(
      <ChannelHeader
        channel="Launch Crew"
        leadingIcon={<GroupDmAvatar members={previews} size={24} />}
        rightPanel={null}
        onToggle={vi.fn()}
        mobileBack={vi.fn()}
        tools={{ threads: false, pinned: false, members: true }}
        allowFreeformRename
        renameTitle="Rename Group"
        onRename={onRename}
        onLeave={vi.fn()}
        noServerDefaultNotif
      />,
    )
    expect(view.getByTestId(tid.groupDmHeaderRename)).toHaveClass("hidden", "sm:inline-flex")
    fireEvent.click(view.getByRole("button", { name: "More channel options" }))
    const renameItem = await view.findByRole("menuitem", { name: "Rename Group" })
    expect(renameItem).toHaveClass("sm:hidden")
    fireEvent.click(renameItem)
    const input = await view.findByRole("textbox", { name: "Group name" })
    fireEvent.change(input, { target: { value: "Release Crew" } })
    fireEvent.click(view.getByRole("button", { name: "Save" }))
    expect(onRename).toHaveBeenCalledExactlyOnceWith("Release Crew")
  })

  it("renders a group icon in ChannelPill for /.group/<id> refs", () => {
    const { container } = render(<ChannelPill state="ready" icon="group">Launch Crew</ChannelPill>)
    expect(container.querySelector('[data-pill-icon="group"]')).not.toBeNull()
    expect(container).toHaveTextContent("Launch Crew")
  })

  it("uses canonical Checkbox, Badge, and PeoplePickerBody states in CreateGroupDmDialog", () => {
    mockGroupDmState.friends = [
      { id: "rel-bob", userId: "u2", name: "Bob", discriminator: "1234", avatar: "B", status: "online" },
      { id: "selfbot:u3", userId: "u3", name: "Alli", discriminator: "6011", avatar: "A", status: "online" },
    ]
    mockGroupDmState.friendsLoading = false
    mockGroupDmState.friendsError = false
    mockGroupDmState.friendsFetching = false
    mockGroupDmState.bots = []

    const { rerender } = render(<CreateGroupDmDialog open onOpenChange={vi.fn()} />)

    const counter = screen.getByTestId(tid.groupDmCreateCounter)
    expect(counter).toHaveAttribute("data-slot", "badge")
    expect(counter).toHaveTextContent("1 / 32")

    const bobRow = screen.getByTestId(tid.groupDmCreateCandidate("u2"))
    const bobCheckbox = bobRow.querySelector('[data-slot="checkbox"]')
    expect(bobCheckbox).not.toBeNull()
    expect(bobCheckbox).toHaveAttribute("role", "checkbox")
    expect(bobCheckbox).toHaveAttribute("aria-checked", "false")

    fireEvent.click(bobRow)
    expect(bobCheckbox).toHaveAttribute("aria-checked", "true")
    expect(counter).toHaveTextContent("2 / 32")

    const chipButton = screen.getByRole("button", { name: "Bob" })
    expect(chipButton).toHaveAttribute("data-slot", "badge")
    fireEvent.click(chipButton)
    expect(bobCheckbox).toHaveAttribute("aria-checked", "false")
    expect(counter).toHaveTextContent("1 / 32")

    mockGroupDmState.friends = []
    mockGroupDmState.friendsError = true
    mockGroupDmState.refetchFriends.mockClear()
    rerender(<CreateGroupDmDialog open onOpenChange={vi.fn()} />)
    expect(screen.getByText("Couldn't load friends.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(mockGroupDmState.refetchFriends).toHaveBeenCalledTimes(1)
  })

  it("excludes inactive own bots even when friendsQuery includes synthetic self-bot entries", () => {
    mockGroupDmState.friends = [
      { id: "rel-bob", userId: "u2", name: "Bob", discriminator: "1234", avatar: "B", status: "online" },
      {
        id: `${SELF_BOT_FRIENDSHIP_PREFIX}bot-active`,
        userId: "bot-active",
        name: "Active Bot",
        discriminator: "3001",
        avatar: "A",
        status: "online",
      },
      {
        id: `${SELF_BOT_FRIENDSHIP_PREFIX}bot-inactive`,
        userId: "bot-inactive",
        name: "Inactive Bot",
        discriminator: "3002",
        avatar: "I",
        status: "offline",
      },
    ]
    mockGroupDmState.friendsLoading = false
    mockGroupDmState.friendsError = false
    mockGroupDmState.friendsFetching = false
    mockGroupDmState.bots = [
      { id: "bot-active", name: "Active Bot", image: null, isActive: true, presence: "online" },
      { id: "bot-extra", name: "Extra Bot", image: null, isActive: true, presence: "offline" },
      { id: "bot-inactive", name: "Inactive Bot", image: null, isActive: false, presence: "offline" },
    ]

    const createView = render(<CreateGroupDmDialog open onOpenChange={vi.fn()} />)
    expect(screen.getByTestId(tid.groupDmCreateCandidate("u2"))).toBeInTheDocument()
    expect(screen.getByTestId(tid.groupDmCreateCandidate("bot-active"))).toBeInTheDocument()
    expect(screen.getByTestId(tid.groupDmCreateCandidate("bot-extra"))).toBeInTheDocument()
    expect(screen.queryByTestId(tid.groupDmCreateCandidate("bot-inactive"))).toBeNull()
    expect(screen.queryByText("Inactive Bot")).toBeNull()
    createView.unmount()

    render(
      <CommunityTestProvider client={new QueryClient()}>
        <GroupDmInviteDialog
          channelId="grp-1"
          groupName="Launch Crew"
          open
          onOpenChange={vi.fn()}
          existingMemberIds={new Set(["bot-extra"])}
          currentMemberCount={2}
        />
      </CommunityTestProvider>,
    )
    expect(screen.getByText("Bob")).toBeInTheDocument()
    expect(screen.getByText("Active Bot")).toBeInTheDocument()
    expect(screen.queryByText("Extra Bot")).toBeNull()
    expect(screen.queryByText("Inactive Bot")).toBeNull()
  })

  it("exposes menuitemcheckbox and menuitemradio semantics in ChannelHeader menus", async () => {
    const onToggle = vi.fn()
    const onSetNotifLevel = vi.fn()
    const view = render(
      <ChannelHeader
        channel="general"
        rightPanel="pinned"
        onToggle={onToggle}
        tools={{ threads: true, pinned: true, members: true }}
        notifLevel="All Messages"
        onSetNotifLevel={onSetNotifLevel}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "More channel options" }))
    const pinnedItem = await view.findByRole("menuitemcheckbox", { name: "Pinned messages" })
    expect(pinnedItem).toHaveAttribute("aria-checked", "true")
    const threadsItem = view.getByRole("menuitemcheckbox", { name: "Threads" })
    expect(threadsItem).toHaveAttribute("aria-checked", "false")
    fireEvent.click(threadsItem)
    expect(onToggle).toHaveBeenCalledWith("threads")
    expect(view.queryByRole("menuitemcheckbox", { name: "Threads" })).toBeNull()

    fireEvent.click(view.getByRole("button", { name: "Channel notifications" }))
    const mentionsItem = await view.findByRole("menuitemradio", { name: /Mentions only/ })
    expect(mentionsItem).toHaveAttribute("aria-checked", "false")
    fireEvent.click(mentionsItem)
    expect(onSetNotifLevel).toHaveBeenCalledWith("Only @mentions")
    expect(view.queryByRole("menuitemradio", { name: /Mentions only/ })).toBeNull()
  })

  it("toasts localized domain error messages when creating a group DM fails", async () => {
    mockGroupDmState.friends = [
      { id: "rel-bob", userId: "u2", name: "Bob", discriminator: "1234", avatar: "B", status: "online" },
    ]
    mockGroupDmState.bots = []
    mockGroupDmState.friendsLoading = false
    mockGroupDmState.friendsError = false
    mockGroupDmState.friendsFetching = false

    const cases: Array<[string, Record<string, number> | undefined, RegExp]> = [
      ["group_dm_invitee_not_allowed", undefined, /accepted friends or your own bots/i],
      ["group_dm_member_limit_reached", { max: 10 }, /10/],
      ["group_dm_name_too_long", { max: 64 }, /64/],
    ]
    for (const [domainCode, params, expected] of cases) {
      mockGroupDmState.toastError.mockClear()
      mockGroupDmState.createMutateAsync.mockRejectedValueOnce(
        new ApiError("raw", 400, undefined, undefined, { domainCode, params }),
      )
      const view = render(<CreateGroupDmDialog open onOpenChange={vi.fn()} />)
      fireEvent.click(screen.getByTestId(tid.groupDmCreateCandidate("u2")))
      fireEvent.click(screen.getByTestId(tid.groupDmCreateSubmit))
      await vi.waitFor(() => {
        expect(mockGroupDmState.toastError).toHaveBeenCalledWith(expect.stringMatching(expected))
      })
      view.unmount()
    }
  })
})
