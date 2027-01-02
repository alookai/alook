import { beforeAll, expect, it, vi } from "vitest"
import { fireEvent, render, setupUser, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { tid } from "@/lib/community/testids"
import { ChannelSidebar } from "./channel-sidebar"
import { useChannelTree } from "./use-channel-tree"

vi.mock("../../shell/shell-overlays-bundle", async () => ({
  CreateChannelDialog: (await import("../../settings/create-channel-dialog")).CreateChannelDialog,
  CreateCategoryDialog: (await import("../../settings/create-category-dialog")).CreateCategoryDialog,
  CategorySettingsDialog: (await import("../../settings/category-settings-dialog")).CategorySettingsDialog,
  InviteDialog: (await import("../../social/invite-dialog")).InviteDialog,
  ChannelAddMembersDialog: (await import("../../members/channel-add-members-dialog")).ChannelAddMembersDialog,
}))
beforeAll(async () => {
  await import("../../shell/shell-overlays-bundle")
})

it("preserves disabled header nodes, retires an open menu and restores only qualified actions", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const settings = vi.fn()
  const invite = vi.fn()
  function Sidebar({ ready, manager = true }: { ready: boolean; manager?: boolean }) {
    const tree = useChannelTree([])
    return <ChannelSidebar tree={tree} serverName="Target server" serverId="target" activeChannel="" setActiveChannel={vi.fn()}
      isAdmin={ready && manager} onOpenSettings={ready && manager ? settings : undefined}
      onInvitePopoverOpenChange={ready ? invite : undefined} />
  }
  const node = (ready: boolean, manager = true) => <CommunityTestProvider client={client} registry={registry}>
    <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
      <Sidebar ready={ready} manager={manager} />
    </CurrentUserProvider>
  </CommunityTestProvider>
  const view = render(node(false))
  const title = view.getByRole("button", { name: "Target server" })
  const inviteButton = view.getByRole("button", { name: "Invite to server" })
  const arrow = title.querySelector("svg")
  expect(arrow).not.toBeNull()
  const assertDisabled = () => {
    expect(view.getByRole("button", { name: "Target server" })).toBe(title)
    expect(view.getByRole("button", { name: "Invite to server" })).toBe(inviteButton)
    expect(title.querySelector("svg")).toBe(arrow)
    expect(title).toBeDisabled()
    expect(inviteButton).toBeDisabled()
    fireEvent.click(title)
    fireEvent.keyDown(title, { key: "Enter" })
    fireEvent.click(inviteButton)
    expect(view.queryByRole("menu")).toBeNull()
    expect(settings).not.toHaveBeenCalled()
    expect(invite).not.toHaveBeenCalled()
  }
  assertDisabled()
  view.rerender(node(true))
  expect(view.getByRole("button", { name: "Target server" })).toBe(title)
  expect(view.getByRole("button", { name: "Invite to server" })).toBe(inviteButton)
  expect(title).toBeEnabled()
  expect(inviteButton).toBeEnabled()
  const user = setupUser()
  await user.click(title)
  expect(await view.findByRole("menuitem", { name: "Overview" })).toBeVisible()
  expect(await view.findByRole("menuitem", { name: "Create channel" })).toBeVisible()
  expect(await view.findByRole("menuitem", { name: "Create category" })).toBeVisible()
  view.rerender(node(false))
  assertDisabled()
  view.rerender(node(true))
  expect(view.queryByRole("menu")).toBeNull()
  await user.click(title)
  await user.click(await view.findByRole("menuitem", { name: "Overview" }))
  expect(settings).toHaveBeenCalledExactlyOnceWith("overview")
  await user.click(inviteButton)
  expect(invite).toHaveBeenCalledExactlyOnceWith(true)
  view.rerender(node(true, false))
  expect(view.getByRole("button", { name: "Target server" })).toBe(title)
  expect(title).toBeDisabled()
  expect(inviteButton).toBeEnabled()
  expect(view.queryByRole("menu")).toBeNull()
})

it("lets ordinary members open Notification Settings, Bot privacy, and Leave server from the server header menu", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const openSettings = vi.fn()
  const openNotifications = vi.fn()
  const leaveServer = vi.fn()
  function MemberSidebar() {
    const tree = useChannelTree([])
    return (
      <ChannelSidebar
        tree={tree}
        serverName="Member server"
        serverId="srv_member"
        activeChannel=""
        setActiveChannel={vi.fn()}
        isAdmin={false}
        onOpenSettings={openSettings}
        onOpenNotifications={openNotifications}
        onLeaveServer={leaveServer}
      />
    )
  }
  const view = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
        <MemberSidebar />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  const user = setupUser()
  const title = view.getByRole("button", { name: "Member server" })
  expect(title).toBeEnabled()
  await user.click(title)
  expect(await view.findByRole("menuitem", { name: "Notification Settings" })).toBeVisible()
  expect(await view.findByRole("menuitem", { name: "Bot privacy" })).toBeVisible()
  expect(await view.findByRole("menuitem", { name: "Leave server" })).toBeVisible()
  expect(view.queryByRole("menuitem", { name: "Overview" })).toBeNull()
  expect(view.queryByRole("menuitem", { name: "Trust" })).toBeNull()
  expect(view.queryByRole("menuitem", { name: "Create channel" })).toBeNull()

  await user.click(view.getByRole("menuitem", { name: "Notification Settings" }))
  expect(openNotifications).toHaveBeenCalledTimes(1)

  await user.click(title)
  await user.click(await view.findByRole("menuitem", { name: "Bot privacy" }))
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("bot-privacy")

  await user.click(title)
  await user.click(await view.findByRole("menuitem", { name: "Leave server" }))
  expect(view.getByText("Leave Member server?")).toBeInTheDocument()
  await user.click(view.getByRole("button", { name: "Leave server" }))
  expect(leaveServer).toHaveBeenCalledTimes(1)
})

it("renders role-gated empty server state and empty category interior Add channel action", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const onCreateChannel = vi.fn().mockResolvedValue("ch_new")
  function EmptySidebar({ isAdmin, withCategory }: { isAdmin: boolean; withCategory: boolean }) {
    const tree = useChannelTree(
      withCategory
        ? [{ id: "cat_1", name: "Engineering", private: false, channels: [] }]
        : [],
    )
    return (
      <ChannelSidebar
        tree={tree}
        serverName="New server"
        serverId="srv_empty"
        activeChannel=""
        setActiveChannel={vi.fn()}
        isAdmin={isAdmin}
        onCreateChannel={onCreateChannel}
      />
    )
  }

  const nonAdminEmpty = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
        <EmptySidebar isAdmin={false} withCategory={false} />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  expect(nonAdminEmpty.getByText("No channels yet")).toBeVisible()
  expect(nonAdminEmpty.queryByRole("button", { name: "Create channel" })).toBeNull()
  nonAdminEmpty.unmount()

  const adminEmpty = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
        <EmptySidebar isAdmin withCategory={false} />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  const createBtn = adminEmpty.getByRole("button", { name: "Create channel" })
  expect(createBtn).toBeVisible()
  expect(createBtn).toHaveClass("h-8", "alook-btn-touch")
  expect(createBtn).not.toHaveClass("min-h-11")
  expect(createBtn.closest('[data-slot="empty-state-action"]')).toHaveClass("sm:hidden")
  adminEmpty.unmount()

  const adminEmptyCategory = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
        <EmptySidebar isAdmin withCategory />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  expect(adminEmptyCategory.getByRole("button", { name: "Add channel" })).toBeVisible()
  adminEmptyCategory.unmount()

  const memberEmptyCategory = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}>
        <EmptySidebar isAdmin={false} withCategory />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  expect(memberEmptyCategory.getByText("No channels")).toBeVisible()
  expect(memberEmptyCategory.queryByRole("button", { name: "Add channel" })).toBeNull()
  memberEmptyCategory.unmount()
})

it("renders Partner and Official badges in the channel sidebar server header", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  function BadgedSidebar({
    badge,
    official,
  }: {
    badge?: "official" | "partner" | null
    official?: boolean
  }) {
    const tree = useChannelTree([])
    return (
      <ChannelSidebar
        tree={tree}
        serverName="Partner HQ"
        serverId="srv_partner"
        badge={badge}
        official={official}
        activeChannel=""
        setActiveChannel={vi.fn()}
        isAdmin={false}
      />
    )
  }

  const partnerView = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider
        initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}
      >
        <BadgedSidebar badge="partner" />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  const partnerBadge = partnerView.getByRole("img", { name: "Partner server" })
  expect(partnerBadge).toHaveAttribute("src", "/partner-server-badge-flat.svg")
  partnerView.unmount()

  const officialView = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider
        initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}
      >
        <BadgedSidebar badge="official" official />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  const officialBadge = officialView.getByRole("img", { name: "Official server" })
  expect(officialBadge).toHaveAttribute("src", "/official-server-badge-flat.svg")
  officialView.unmount()
})

it("loads Zhi Mang Xing for CJK category headers on an English server without any ServerIcon", async () => {
  document.getElementById("alook-brand-cjk-font")?.remove()
  const { client, registry } = await createCommunityQueryOwner()
  function Sidebar({ serverName, categoryName }: { serverName: string; categoryName: string }) {
    const tree = useChannelTree([
      {
        id: "cat-1",
        name: categoryName,
        private: false,
        channels: [],
      },
    ])
    return (
      <ChannelSidebar
        tree={tree}
        serverName={serverName}
        serverId="srv-cjk"
        activeChannel="ch-1"
        setActiveChannel={vi.fn()}
      />
    )
  }
  const wrap = (serverName: string, categoryName: string) => (
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider
        initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}
      >
        <Sidebar serverName={serverName} categoryName={categoryName} />
      </CurrentUserProvider>
    </CommunityTestProvider>
  )

  const latinView = render(wrap("Alook", "Engineering"))
  expect(document.getElementById("alook-brand-cjk-font")).toBeNull()
  latinView.unmount()

  const cjkCategoryView = render(wrap("Alook", "\u5f00\u53d1\u7ec4"))
  expect(document.getElementById("alook-brand-cjk-font")).not.toBeNull()
  cjkCategoryView.unmount()
  document.getElementById("alook-brand-cjk-font")?.remove()
})

it("routes admin header menu, sidebar context menu, and channel member management actions", async () => {
  const { client, registry } = await createCommunityQueryOwner()
  const openSettings = vi.fn()
  const createChannel = vi.fn().mockResolvedValue("ch_created")
  const createCategory = vi.fn().mockResolvedValue("cat_created")

  function AdminSidebar() {
    const tree = useChannelTree([
      {
        id: "cat_priv",
        name: "Private",
        private: true,
        channels: [
          { id: "ch_priv", name: "private-room", type: "text", active: true, unread: false },
        ],
      },
    ])
    return (
      <ChannelSidebar
        tree={tree}
        serverName="Admin server"
        serverId="srv_admin"
        activeChannel="ch_priv"
        setActiveChannel={vi.fn()}
        isAdmin
        onOpenSettings={openSettings}
        onCreateChannel={createChannel}
        onCreateCategory={createCategory}
      />
    )
  }

  const view = render(
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider
        initialUser={{ id: "viewer", email: "viewer@example.test", name: "Viewer", avatar: "V" }}
      >
        <AdminSidebar />
      </CurrentUserProvider>
    </CommunityTestProvider>,
  )
  const user = setupUser()
  const headerButton = view.getByRole("button", { name: "Admin server" })

  for (const [label, tab] of [
    ["Trust", "trust"],
    ["Members", "members"],
    ["Invites", "invites"],
  ] as const) {
    await user.click(headerButton)
    await user.click(await view.findByRole("menuitem", { name: label }))
    expect(openSettings).toHaveBeenCalledWith(tab)
  }

  await user.click(headerButton)
  await user.click(await view.findByRole("menuitem", { name: "Create channel" }))
  expect(await view.findByRole("dialog")).toBeVisible()
  await user.keyboard("{Escape}")
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())

  await user.click(headerButton)
  await user.click(await view.findByRole("menuitem", { name: "Create category" }))
  expect(await view.findByRole("dialog")).toBeVisible()
  await user.keyboard("{Escape}")
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())

  const sidebarScroll = view.getByTestId(tid.channelSidebarScroll)
  fireEvent.contextMenu(sidebarScroll)
  await user.click(await view.findByRole("menuitem", { name: "Create channel" }))
  expect(await view.findByRole("dialog")).toBeVisible()
  await user.keyboard("{Escape}")
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())

  fireEvent.contextMenu(sidebarScroll)
  await user.click(await view.findByRole("menuitem", { name: "Create category" }))
  expect(await view.findByRole("dialog")).toBeVisible()
  await user.keyboard("{Escape}")
  await waitFor(() => expect(view.queryByRole("dialog")).toBeNull())

  const privateChannelLink = view.getByTestId(tid.channelRow("ch_priv"))
  fireEvent.contextMenu(privateChannelLink)
  await user.click(await view.findByRole("menuitem", { name: "Manage members" }))
  expect(await view.findByRole("dialog")).toBeVisible()
  view.unmount()
})
