import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { INVITE_ERROR_MAP } from "@/lib/community/social/social-error-map"
import { setLocale } from "#paraglide/runtime"
import { act, render, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { ServerSidebarSlot } from "./server-sidebar-slot"

type SidebarCapturedProps = {
  onBlockedCreate: () => void
  onCreateChannel: (categoryId: string, name: string, type: "text") => Promise<string | null>
  onCreateCategory: (name: string) => void
  onRenameChannel: (channelId: string, name: string) => void
  onDeleteChannel: (channelId: string) => void
  onDeleteCategory: (categoryId: string) => void
  onUpdateCategory: (categoryId: string, opts: { name?: string }) => void
  onReorderCategories: (categoryIds: string[]) => void
  onReorderChannels: (channelIds: string[]) => void
  onTogglePinThread: (thread: { id: string; parentChannelId: string; pinnedAt: string | null }) => void
  onOpenSettings: () => void
}

type SettingsCapturedProps = {
  onSetNotificationLevel: (level: "all") => void
  onUpdateTheme: (theme: string | null) => void
  onUpdatePolicies: (patch: { invitePolicy?: "admins" }) => void
  onTransferOwnership: (targetUserId: string, targetName: string) => void
  onKickMember: (memberId: string) => void
  onBanMember: (memberId: string, userId: string, reason?: string) => void
  onUnbanMember: (userId: string) => void
  onSetRole: (memberId: string, role: "admin") => void
  onRevokeInvite: (code: string) => void
  onCopyInvite: (code: string) => void
  onDeleteServer: () => Promise<void>
  onOpenProfile: (name: string, e: React.MouseEvent, discriminator?: string, userId?: string) => void
}

type DeleteServerHookOpts = {
  onSuccess?: (res: { serverId: string; isUiCurrent?: () => boolean }, vars: { needsNavigation?: boolean }) => void
  onError?: (err: unknown, vars: { isUiCurrent?: () => boolean }) => void
}

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastApiError: vi.fn(),
  copyTextToClipboard: vi.fn(),
  sidebarProps: null as SidebarCapturedProps | null,
  settingsProps: null as SettingsCapturedProps | null,
  deleteServerOpts: null as DeleteServerHookOpts | null,
  createChannelMutateAsync: vi.fn(),
  createCategoryMutate: vi.fn(),
  renameChannelMutate: vi.fn(),
  deleteChannelMutate: vi.fn(),
  deleteCategoryMutate: vi.fn(),
  updateCategoryMutate: vi.fn(),
  reorderCategoriesMutate: vi.fn(),
  reorderChannelsMutate: vi.fn(),
  pinThreadMutate: vi.fn(),
  setServerNotifMutate: vi.fn(),
  updateServerMutate: vi.fn(),
  transferOwnershipMutate: vi.fn(),
  kickMemberMutate: vi.fn(),
  banMemberMutate: vi.fn(),
  unbanMemberMutate: vi.fn(),
  setMemberRoleMutate: vi.fn(),
  revokeInviteMutate: vi.fn(),
  deleteServerMutate: vi.fn(),
  uploadServerIconMutate: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", async (orig) => ({
  ...await orig<typeof import("@/lib/api/client")>(),
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: mocks.copyTextToClipboard }))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop", useIsMobile: () => false }))
vi.mock("@/hooks/community/use-community-application-location", () => ({
  useCommunityApplicationLocation: () => ({
    pathname: "/c/channels/srv1",
    searchParams: new URLSearchParams("settings=overview"),
  }),
}))
vi.mock("@/lib/community/navigation/navigation", () => ({
  useCommunityHistoryRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/hooks/community/focused-tab-subscriptions", () => ({
  useServerRoutePresenceAndEject: () => ({
    serverQuery: {
      server: {
        id: "srv1",
        name: "Test Server",
        description: "",
        icon: null,
        ownerId: "viewer",
        categories: [],
      },
      data: {
        id: "srv1",
        name: "Test Server",
        description: "",
        icon: null,
        ownerId: "viewer",
        categories: [],
      },
      isError: false,
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    },
    serversList: { servers: [] },
    ownerDeleteRouteProtected: false,
    ownerDeleteRouteToken: "tok" as never,
    cancelPendingNavigation: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useServer: () => ({
    server: {
      id: "srv1",
      name: "Test Server",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useViewerServerRole: () => "owner",
  serverProjectedQueryFn: () => async () => null,
}))
vi.mock("@/hooks/community/use-server-members", () => ({
  useServerMembers: () => ({
    members: [],
    loading: false,
    displayReady: true,
    failed: false,
    refreshFailed: false,
    error: null,
    refreshing: false,
    refresh: vi.fn(),
    loadingMore: false,
    hasMore: false,
    total: 0,
    loadMore: vi.fn(),
    searchMembers: vi.fn(),
    observed: true,
    isCurrentRead: () => true,
  }),
}))
vi.mock("@/hooks/community/use-forum-sidebar-threads", () => ({
  resolveForumSidebarRouteCandidate: () => null,
  useForumSidebarThreads: () => ({
    threads: [],
    sidebar: { status: "ready" },
    projectionReady: true,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-notification-settings", () => ({
  resolveServerNotificationDisplayLevel: () => "All Messages",
  useNotificationSettings: () => ({ server: {}, channel: {} }),
}))
vi.mock("@/hooks/community/mutations", async (orig) => ({
  ...await orig<typeof import("@/hooks/community/mutations")>(),
  useCreateChannel: () => ({ mutateAsync: mocks.createChannelMutateAsync, isPending: false }),
  useRenameChannel: () => ({ mutate: mocks.renameChannelMutate, isPending: false }),
  useDeleteChannel: () => ({ mutate: mocks.deleteChannelMutate, isPending: false }),
  useCreateCategory: () => ({ mutate: mocks.createCategoryMutate, isPending: false }),
  useUpdateCategory: () => ({ mutate: mocks.updateCategoryMutate, isPending: false }),
  useDeleteCategory: () => ({ mutate: mocks.deleteCategoryMutate, isPending: false }),
  useReorderCategories: () => ({ mutate: mocks.reorderCategoriesMutate, isPending: false }),
  useReorderChannels: () => ({ mutate: mocks.reorderChannelsMutate, isPending: false }),
  useDeleteServer: (opts: DeleteServerHookOpts) => {
    mocks.deleteServerOpts = opts
    return { mutate: mocks.deleteServerMutate, isPending: false }
  },
  useUpdateServer: () => ({ mutate: mocks.updateServerMutate, mutateAsync: vi.fn(), isPending: false }),
  useTransferServerOwnership: () => ({ mutate: mocks.transferOwnershipMutate, isPending: false }),
  useUploadServerIcon: () => ({ mutate: mocks.uploadServerIconMutate, isPending: false }),
  useSetServerNotifLevel: () => ({ mutate: mocks.setServerNotifMutate, isPending: false }),
  useSetMemberRole: () => ({ mutate: mocks.setMemberRoleMutate, isPending: false }),
  useKickMember: () => ({ mutate: mocks.kickMemberMutate, isPending: false }),
  useBanMember: () => ({ mutate: mocks.banMemberMutate, isPending: false }),
  useUnbanMember: () => ({ mutate: mocks.unbanMemberMutate, isPending: false }),
  useRevokeInvite: () => ({ mutate: mocks.revokeInviteMutate, isPending: false }),
  usePinThread: () => ({ mutate: mocks.pinThreadMutate, isPending: false }),
}))
vi.mock("@/components/community/channels/sidebar/channel-sidebar-tree-owner", () => ({
  ChannelSidebarRevealBoundary: (props: SidebarCapturedProps) => {
    mocks.sidebarProps = props
    return <div data-testid="mock-sidebar" />
  },
}))
vi.mock("../settings/server-settings-lazy", () => ({
  LazyServerSettings: (props: SettingsCapturedProps) => {
    mocks.settingsProps = props
    return <div data-testid="mock-settings" />
  },
}))
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  DialogContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

describe("ServerSidebarSlot localized mutation toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.sidebarProps = null
    mocks.settingsProps = null
    mocks.deleteServerOpts = null
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("emits localized sidebar and server settings success/error toasts", async () => {
    setLocale("zh-CN", { reload: false })
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const frame = { ...normalizeCommunityHref("/c/channels/srv1"), revision: 0 }
    const navigation = {
      push: vi.fn(),
      replace: vi.fn(),
      cancelPendingNavigation: vi.fn(),
      captureIntent: () => () => true,
      navigationPending: false,
      pendingHref: null,
    }

    const view = render(
      <CommunityTestProvider client={client} registry={registry} userId="viewer" retainOwner>
        <CurrentUserProvider
          initialUser={{ id: "viewer", name: "Viewer", avatar: "V", email: "viewer@example.test" }}
        >
          <CommunityRouteContext
            value={{
              breakpoint: "desktop",
              frame,
              navigation,
              ownerDeleteRouteScope: { serverId: "srv1", token: "tok" },
            } as never}
          >
            <ServerSidebarSlot serverId="srv1" href="/c/channels/srv1" routeCommitted />
          </CommunityRouteContext>
        </CurrentUserProvider>
      </CommunityTestProvider>,
    )

    const sp = mocks.sidebarProps!
    expect(sp).not.toBeNull()
    const boom = new Error("boom")

    sp.onBlockedCreate()
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_admin_only_channels())

    mocks.createChannelMutateAsync.mockRejectedValueOnce(boom)
    expect(await sp.onCreateChannel("cat1", "general", "text")).toBeNull()
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_channel_create_failed())

    const triggerErr = (fn: ReturnType<typeof vi.fn>) => {
      const opts = fn.mock.calls.at(-1)?.[1] as { onError?: (e: unknown) => void }
      opts?.onError?.(boom)
    }
    const triggerBoth = (fn: ReturnType<typeof vi.fn>) => {
      const opts = fn.mock.calls.at(-1)?.[1] as { onSuccess?: () => void; onError?: (e: unknown) => void }
      opts?.onSuccess?.()
      opts?.onError?.(boom)
    }

    sp.onCreateCategory("Cat")
    triggerErr(mocks.createCategoryMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_category_create_failed())

    sp.onRenameChannel("ch1", "new-name")
    triggerErr(mocks.renameChannelMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_channel_update_failed())

    sp.onDeleteChannel("ch1")
    triggerErr(mocks.deleteChannelMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_channel_delete_failed())

    sp.onDeleteCategory("cat1")
    triggerErr(mocks.deleteCategoryMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_category_delete_failed())

    sp.onUpdateCategory("cat1", { name: "Renamed" })
    triggerErr(mocks.updateCategoryMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_category_update_failed())

    sp.onReorderCategories(["cat1"])
    triggerErr(mocks.reorderCategoriesMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_category_order_failed())

    sp.onReorderChannels(["ch1"])
    triggerErr(mocks.reorderChannelsMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_channel_order_failed())

    sp.onTogglePinThread({ id: "th1", parentChannelId: "f1", pinnedAt: null })
    triggerErr(mocks.pinThreadMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_pin_thread_failed(),
      expect.objectContaining({
        map: expect.objectContaining({ thread_pin_limit_reached: expect.any(Function) }),
      }),
    )
    const pinMap = (
      mocks.toastApiError.mock.calls.at(-1)?.[2] as {
        map: Record<string, (p?: Record<string, number>) => string>
      }
    ).map
    expect(pinMap.thread_pin_limit_reached!({ limit: 5 })).toBe(
      m.community_shell_err_thread_pin_limit({ limit: 5 }),
    )

    sp.onTogglePinThread({ id: "th1", parentChannelId: "f1", pinnedAt: "2026-01-01T00:00:00Z" })
    triggerErr(mocks.pinThreadMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_unpin_thread_failed(),
      expect.objectContaining({
        map: expect.objectContaining({ thread_pin_limit_reached: expect.any(Function) }),
      }),
    )

    // Open server settings host
    act(() => { sp.onOpenSettings() })
    await waitFor(() => expect(mocks.settingsProps).not.toBeNull())
    const st = mocks.settingsProps!

    st.onSetNotificationLevel("all")
    triggerErr(mocks.setServerNotifMutate)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_sidebar_notif_update_failed())

    st.onUpdateTheme("ocean")
    triggerBoth(mocks.updateServerMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_theme_updated())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_theme_update_failed(),
      expect.any(Function),
    )

    st.onUpdateTheme(null)
    triggerBoth(mocks.updateServerMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_theme_reset())

    st.onUpdatePolicies({ invitePolicy: "admins" })
    triggerBoth(mocks.updateServerMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_trust_updated())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_trust_update_failed(),
      expect.any(Function),
    )

    st.onTransferOwnership("u2", "Bob")
    triggerBoth(mocks.transferOwnershipMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_ownership_transferred({ name: "Bob" }))
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_ownership_transfer_failed(),
      expect.any(Function),
    )

    st.onKickMember("m1")
    triggerBoth(mocks.kickMemberMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_member_removed())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_remove_member_failed(),
      expect.any(Function),
    )

    st.onBanMember("m1", "u2", "spam")
    triggerBoth(mocks.banMemberMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_member_banned())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_ban_member_failed(),
      expect.any(Function),
    )

    st.onUnbanMember("u2")
    triggerBoth(mocks.unbanMemberMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_user_unbanned())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_unban_failed(),
      expect.any(Function),
    )

    st.onSetRole("m1", "admin")
    triggerBoth(mocks.setMemberRoleMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_role_updated())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_role_update_failed(),
      expect.any(Function),
    )

    st.onRevokeInvite("abc")
    triggerBoth(mocks.revokeInviteMutate)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_invite_disabled())
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_invite_disable_failed(),
      { assertActive: expect.any(Function), map: INVITE_ERROR_MAP },
    )

    mocks.copyTextToClipboard.mockResolvedValueOnce(undefined)
    st.onCopyInvite("abc")
    await Promise.resolve()
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_invite_copied())

    mocks.copyTextToClipboard.mockRejectedValueOnce(boom)
    st.onCopyInvite("abc")
    await Promise.resolve()
    await Promise.resolve()
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_sidebar_invite_copy_failed(),
      expect.any(Function),
    )

    // Delete server error + success callbacks + profile/close handlers
    st.onOpenProfile("Bob", {} as React.MouseEvent, "1234", "u2")
    let current = true
    mocks.deleteServerOpts?.onError?.(boom, { isUiCurrent: () => current })
    const deleteGuard = mocks.toastApiError.mock.calls.at(-1)?.[2] as (() => void) | undefined
    current = false
    expect(() => deleteGuard?.()).toThrow("Retired delete navigation")

    mocks.deleteServerOpts?.onSuccess?.({ serverId: "srv1", isUiCurrent: () => true }, { needsNavigation: true })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_sidebar_server_deleted()))
    await act(async () => { await st.onDeleteServer() })
    await new Promise((r) => setTimeout(r, 20))

    view.unmount()
  })
})
