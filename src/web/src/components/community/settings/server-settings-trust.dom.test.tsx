import { createElement, useState, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { render, setupUser } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { Member } from "@/lib/community/models/people"

vi.mock("./settings-shell.module.css", () => ({ default: { shell: "settings-shell" } }))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: [{ id: "bot_1", name: "HelperBot", image: null }],
    isPending: false,
    profilesPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({ invites: [], loading: false, isFetching: false, refetch: vi.fn(), data: [], failed: false, refreshFailed: false, observed: true, isCurrentRead: () => true }),
  useServerBans: () => ({ bans: [], loading: false, isFetching: false, refetch: vi.fn(), failed: false, refreshFailed: false, observed: true, isCurrentRead: () => true }),
}))
vi.mock("@/hooks/community/use-notification-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-notification-settings")>()
  return {
    ...actual,
    useBotNotificationSetting: () => ({ data: undefined, isError: false, isLoading: false, confirmed: false }),
    useSetBotNotificationSetting: () => ({ mutate: vi.fn(), isPending: false }),
  }
})

const mockPrefsState = {
  data: {
    serverId: "srv_1",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: true,
    unattendedPrivateChannels: [],
    memberOwnedBotIds: ["bot_1"],
    botPreferences: [{ botId: "bot_1", hideMyBots: true, allowBotInPrivateWithoutOwner: true }],
  },
  isLoading: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}
const mockUpdatePrefsMutate = vi.fn()

vi.mock("@/hooks/community/use-server-preferences", () => ({
  useServerMyPreferences: () => mockPrefsState,
  useUpdateServerMyPreferences: () => ({
    mutate: mockUpdatePrefsMutate,
    isPending: false,
  }),
  useServerPrivacyMutation: () => ({
    updatePrivacy: mockUpdatePrefsMutate,
    isServerPending: () => false,
    pendingServerIds: new Set<string>(),
    getPendingBotIds: () => new Set<string>(),
  }),
}))

import { ServerSettings } from "./server-settings"
import type { SettingsSection } from "./settings-types"
import { CreateChannelDialog } from "./create-channel-dialog"
import { ChannelHeader } from "../channels/channel-header"
import {
  ChannelReadOnlyBanner,
  ChannelReadOnlyWriterNotice,
} from "../channels/channel-read-only"

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(CommunityTestProvider, { client }, children)
  }
  return Wrapper
}

function makeEditor() {
  return {
    name: "Acme",
    desc: "Team space",
    setName: vi.fn(),
    setDesc: vi.fn(),
    dirty: false,
    pending: false,
    cancel: vi.fn(),
    save: vi.fn().mockResolvedValue(true),
  }
}

const MEMBERS: Member[] = [
  { id: "m_owner", userId: "u_owner", name: "Alice Owner", discriminator: "0001", avatar: "A", avatarVersion: 0, status: "online", sub: "", role: "owner", kind: "human" },
  { id: "m_admin", userId: "u_admin", name: "Bob Admin", discriminator: "0002", avatar: "B", avatarVersion: 0, status: "online", sub: "", role: "admin", kind: "human" },
  { id: "m_member", userId: "u_member", name: "Carol Member", discriminator: "0003", avatar: "C", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "human" },
  { id: "m_bot", userId: "u_bot", name: "HelperBot", discriminator: "0004", avatar: "H", avatarVersion: 0, status: "online", sub: "", role: "member", kind: "bot" },
]

describe("ServerSettings Trust, Bot Privacy, and Read-only controls", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPrefsState.data = {
      serverId: "srv_1",
      hideMyBots: true,
      allowBotInPrivateWithoutOwner: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
      botPreferences: [{ botId: "bot_1", hideMyBots: true, allowBotInPrivateWithoutOwner: true }],
    }
  })

  it("exposes Trust tabs (Access, Notifications, Ownership), updates policies, excludes bots from transfer, and confirms ownership transfer", async () => {
    const user = setupUser()
    const onUpdatePolicies = vi.fn()
    const onTransferOwnership = vi.fn()
    const wrapper = makeWrapper()

    const view = render(
      <ServerSettings
        isAdmin
        isOwner
        myRole="owner"
        currentUserId="u_owner"
        invitePolicy="everyone"
        privateChannelCreatePolicy="everyone"
        defaultNotificationLevel="all"
        onUpdatePolicies={onUpdatePolicies}
        onTransferOwnership={onTransferOwnership}
        section="trust"
        setSection={vi.fn()}
        onClose={vi.fn()}
        serverId="srv_1"
        serverName="Acme"
        members={MEMBERS}
        editor={makeEditor()}
        captureSaveFeedback={() => () => {}}
      />,
      { wrapper },
    )

    expect(view.getByTestId(tid.settingsTab("trust"))).toBeInTheDocument()
    expect(view.getByTestId(tid.serverTrustPanel)).toBeInTheDocument()
    expect(view.getByText("Private channels stay private")).toBeInTheDocument()

    // Update invite policy -> admins_only
    const inviteRadios = view.getAllByRole("radio", { name: /Only admins & owner/i })
    await user.click(inviteRadios[0]!)
    expect(onUpdatePolicies).toHaveBeenCalledWith({ invitePolicy: "admins_only" })

    // Switch to Notifications tab and update server default notifications
    await user.click(view.getByTestId(tid.serverTrustTabNotifications))
    expect(
      view.getByText(/With Only @mentions, bots wake up only when @mentioned or replied to\./i),
    ).toBeInTheDocument()
    await user.click(view.getByRole("radio", { name: /Only @mentions/i }))
    expect(onUpdatePolicies).toHaveBeenCalledWith({ defaultNotificationLevel: "mentions" })

    // Switch to Ownership tab: excludes self and bots, allows human transfer with confirmation
    await user.click(view.getByTestId(tid.serverTrustTabOwnership))
    expect(view.getByText("Alice Owner")).toBeInTheDocument()
    expect(view.getByText("Bob Admin")).toBeInTheDocument()
    expect(view.getByText("Carol Member")).toBeInTheDocument()
    expect(view.queryByText("HelperBot")).toBeNull()

    const transferButtons = view.getAllByRole("button", { name: "Transfer" })
    await user.click(transferButtons[0]!)
    expect(view.getByText(/Transfer ownership to Bob Admin/i)).toBeInTheDocument()
    await user.click(view.getByRole("button", { name: "Transfer ownership" }))
    expect(onTransferOwnership).toHaveBeenCalledWith("u_admin", "Bob Admin")
  })

  it("hides transfer picker for non-owner admins and hides Trust tab for non-admins", async () => {
    const user = setupUser()
    const wrapper = makeWrapper()

    const adminView = render(
      <ServerSettings
        isAdmin
        isOwner={false}
        myRole="admin"
        currentUserId="u_admin"
        section="trust"
        setSection={vi.fn()}
        onClose={vi.fn()}
        serverId="srv_1"
        serverName="Acme"
        members={MEMBERS}
        editor={makeEditor()}
        captureSaveFeedback={() => () => {}}
      />,
      { wrapper },
    )
    await user.click(adminView.getByTestId(tid.serverTrustTabOwnership))
    const trustTabList = adminView.getByTestId(tid.serverTrustTabOwnership).closest('[role="tablist"]')!
    expect(trustTabList).not.toHaveClass("min-w-full")
    expect(trustTabList).not.toHaveClass("grid-cols-3")
    expect(trustTabList.closest('[data-slot="tabs-list-scroll"]')).not.toBeNull()
    expect(adminView.getByTestId(tid.serverTrustTabNotifications)).toHaveTextContent("Default alerts")
    for (const tab of trustTabList.querySelectorAll<HTMLElement>('[role="tab"]')) {
      expect(tab).not.toHaveClass("flex-1")
    }
    expect(adminView.queryByRole("button", { name: "Transfer" })).toBeNull()
    expect(adminView.getByText(/Only the server owner can transfer ownership/i)).toBeInTheDocument()
    adminView.unmount()

    const memberView = render(
      <ServerSettings
        isAdmin={false}
        isOwner={false}
        myRole="member"
        currentUserId="u_member"
        section="trust"
        setSection={vi.fn()}
        onClose={vi.fn()}
        serverId="srv_1"
        serverName="Acme"
        members={MEMBERS}
        editor={makeEditor()}
        captureSaveFeedback={() => () => {}}
      />,
      { wrapper },
    )
    expect(memberView.queryByTestId(tid.settingsTab("overview"))).toBeNull()
    expect(memberView.queryByTestId(tid.settingsTab("trust"))).toBeNull()
    expect(memberView.queryByTestId(tid.settingsTab("members"))).toBeNull()
    expect(memberView.queryByTestId(tid.settingsTab("channels"))).toBeNull()
    expect(memberView.queryByTestId(tid.settingsTab("invites"))).toBeNull()
    expect(memberView.queryByTestId(tid.serverTrustPanel)).toBeNull()
    expect(memberView.queryByText("Admin")).toBeNull()
    expect(memberView.getByText("Personal")).toBeInTheDocument()
    expect(memberView.getByTestId(tid.settingsTab("notifications"))).toBeInTheDocument()
    expect(memberView.getByTestId(tid.settingsTab("bot-privacy"))).toBeInTheDocument()
  })

  it("offers Use server default in Server Settings Notifications and toggles Bot privacy directly", async () => {
    const user = setupUser()
    const onSetLevel = vi.fn()
    const wrapper = makeWrapper()

    function MemberServerSettingsHarness() {
      const [section, setSection] = useState<SettingsSection>("notifications")
      return (
        <ServerSettings
          isAdmin={false}
          isOwner={false}
          myRole="member"
          currentUserId="u_member"
          section={section}
          setSection={setSection}
          onClose={vi.fn()}
          serverId="srv_1"
          serverName="Acme"
          defaultNotificationLevel="mentions"
          notificationLevel="All Messages"
          hasServerNotificationOverride
          onSetNotificationLevel={onSetLevel}
          members={MEMBERS}
          editor={makeEditor()}
          captureSaveFeedback={() => () => {}}
        />
      )
    }

    const view = render(<MemberServerSettingsHarness />, { wrapper })

    const defaultRadio = view.getByRole("radio", { name: /Use server default \(Only @mentions\)/i })
    await user.click(defaultRadio)
    expect(onSetLevel).toHaveBeenCalledWith(USE_SERVER_DEFAULT)

    await user.click(view.getByTestId(tid.settingsTab("bot-privacy")))
    const hideSwitch = view.getByTestId(tid.serverHideMyBotsSwitch)
    await user.click(hideSwitch)
    expect(mockUpdatePrefsMutate).toHaveBeenCalledWith({ serverId: "srv_1", hideMyBots: false })

    const privacySwitch = view.getByTestId(tid.serverBotPrivacySwitch)
    await user.click(privacySwitch)

    expect(mockUpdatePrefsMutate).toHaveBeenCalledWith({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
    })

    await user.click(view.getByTestId(tid.serverBotHideSwitch("bot_1")))
    expect(mockUpdatePrefsMutate).toHaveBeenCalledWith({
      serverId: "srv_1",
      botId: "bot_1",
      hideMyBots: false,
    })
    await user.click(view.getByTestId(tid.serverBotPrivateSwitch("bot_1")))
    expect(mockUpdatePrefsMutate).toHaveBeenCalledWith({
      serverId: "srv_1",
      botId: "bot_1",
      allowBotInPrivateWithoutOwner: false,
    })
  })

  it("toggles read-only posting policy inside Edit channel only for admins and renders read-only badge and banner", async () => {
    const user = setupUser()
    const onCreate = vi.fn()
    const onClose = vi.fn()

    const view = render(
      <CreateChannelDialog
        category="General"
        initial={{ name: "announcements", type: "text", postingPolicy: "everyone" }}
        canEditPostingPolicy
        onClose={onClose}
        onCreate={onCreate}
      />,
    )

    const saveBtn = view.getByTestId(tid.createChannelSubmit)
    expect(saveBtn).toBeDisabled()
    await user.click(view.getByTestId(tid.channelReadOnlySwitch))
    expect(saveBtn).not.toBeDisabled()
    await user.click(saveBtn)
    expect(onCreate).toHaveBeenCalledWith({
      name: "announcements",
      type: "text",
      postingPolicy: "admins_only",
      botDefaultPermission: "write",
    })
    view.unmount()

    const nonAdminView = render(
      <CreateChannelDialog
        category="Private"
        initial={{ name: "secret-room", type: "text", postingPolicy: "everyone" }}
        canEditPostingPolicy={false}
        onClose={vi.fn()}
        onCreate={vi.fn()}
      />,
    )
    expect(nonAdminView.queryByTestId(tid.channelReadOnlySwitch)).toBeNull()
    nonAdminView.unmount()

    const createOnSubmit = vi.fn()
    const createView = render(
      <CreateChannelDialog
        category="General"
        canEditPostingPolicy
        onClose={vi.fn()}
        onCreate={createOnSubmit}
      />,
    )
    await user.type(createView.getByLabelText("Channel name"), "release-updates")
    await user.click(createView.getByTestId(tid.createChannelAdvancedToggle))
    await user.click(createView.getByTestId(tid.channelReadOnlySwitch))
    await user.click(createView.getByTestId(tid.createChannelSubmit))
    expect(createOnSubmit).toHaveBeenCalledWith({
      name: "release-updates",
      type: "text",
      postingPolicy: "admins_only",
      botDefaultPermission: "write",
    })
    createView.unmount()

    const onManagePosters = vi.fn()
    const surfaceHints = render(
      <div>
        <ChannelHeader channel="announcements" rightPanel={null} onToggle={vi.fn()} isReadOnly />
        <ChannelReadOnlyBanner />
        <ChannelReadOnlyWriterNotice canManagePosters onManagePosters={onManagePosters} />
      </div>,
    )
    const badge = surfaceHints.getByTestId(tid.channelReadOnlyBadge)
    expect(badge.querySelector(".lucide-pencil-off")).not.toBeNull()
    expect(surfaceHints.getByTestId(tid.channelReadOnlyBanner)).toHaveTextContent(
      /This channel is read-only\. Only admins and allowed posters can post\./i,
    )
    const writerNotice = surfaceHints.getByTestId(tid.channelReadOnlyWriterNotice)
    expect(writerNotice).toHaveClass("justify-end")
    const manageButton = surfaceHints.getByTestId(tid.channelReadOnlyManagePosters)
    expect(manageButton.tagName).toBe("BUTTON")
    expect(manageButton).toHaveTextContent("Read-only")
    expect(manageButton).not.toHaveTextContent("Manage")
    expect(manageButton.querySelector(".lucide-pencil-off")).not.toBeNull()
    await user.click(manageButton)
    expect(onManagePosters).toHaveBeenCalledTimes(1)
    surfaceHints.unmount()

    const nonAdminNotice = render(<ChannelReadOnlyWriterNotice canManagePosters={false} />)
    expect(nonAdminNotice.getByTestId(tid.channelReadOnlyWriterNotice)).toHaveTextContent("Read-only")
    expect(nonAdminNotice.queryByTestId(tid.channelReadOnlyManagePosters)).toBeNull()
    nonAdminNotice.unmount()

    const inlineAdmin = render(<ChannelReadOnlyWriterNotice inline canManagePosters onManagePosters={onManagePosters} />)
    expect(inlineAdmin.getByTestId(tid.channelReadOnlyWriterNotice)).toHaveClass("h-full", "shrink-0")
    const inlineManageButton = inlineAdmin.getByTestId(tid.channelReadOnlyManagePosters)
    expect(inlineManageButton).toHaveClass("h-full", "bg-popover", "hover:bg-muted")
    expect(inlineManageButton).not.toHaveClass("dark:hover:bg-accent")
    inlineAdmin.unmount()
  })
})
