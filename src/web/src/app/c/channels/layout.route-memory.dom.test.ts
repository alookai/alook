import type { OwnerServerDeleteRouteToken } from "@/stores/community/server-eject-store"
import { serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { createElement, useLayoutEffect } from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, waitFor } from "@/test/react-dom-harness"
import { render as renderDom } from "@/test/react-dom-harness"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { ingestServers } from "@/lib/community-db/sync"
import { registerOwnerServerDeleteRoute,  } from "@/lib/community/channels/eject-server"

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  search: { current: "" },
  captureIntent: vi.fn<() => () => boolean>(() => () => true),
  serverSnapshot: { current: null as null | {
    categories: Array<{ channels: Array<{ id: string; pending?: boolean }> }>
  } },
  navigatePath: vi.fn(),
  cancelPendingNavigation: vi.fn(),
  setCurrentServerId: vi.fn(),
  toast: vi.fn(),
  toastApiError: vi.fn(),
  runEject: vi.fn(),
  deleteServer: vi.fn(),
  canManageServer: { current: false },
  openSettingsAction: { current: null as null | (() => void) },
  deleteServerAction: { current: null as null | (() => Promise<void>) },
  claimNavigation: vi.fn(),
  registerRoute: vi.fn(),
  routeProtected: { current: false },
  routeToken: {} as OwnerServerDeleteRouteToken,
  clearLastChannel: vi.fn(),
  communityServerId: vi.fn(),
  useServer: vi.fn(),
  servers: { current: [] as Array<{ id: string }> },
  serverDetails: new Map<string, {
    categories: Array<{ channels: Array<{ id: string; pending?: boolean }> }>
  }>(),
  lastChannels: new Map<string, string>(),
  serverListSuccess: { current: true },
  serverListFetching: { current: false },
  serverListLiveAuthoritative: { current: true },
  serverAccessRevoked: { current: false },
  queryClient: null as unknown as QueryClient,
  navigationPending: { current: false },
  pendingHref: { current: null as string | null },
  channelRoute: vi.fn(),
}))

vi.mock("@tanstack/react-query", async (importOriginal) => ({ ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => mocks.queryClient,
}))

vi.mock("next/navigation", () => ({
  useParams: () => ({ serverId: "another-slot-server", channelId: "missing-channel" }),
  useSelectedLayoutSegments: () => ["missing-server", "missing-channel"],
  usePathname: () => "/c/channels/missing-server/missing-channel",
  useRouter: () => ({ replace: mocks.replace, prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search.current),
}))
vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", () => ({ toastApiError: mocks.toastApiError }))
vi.mock("@/lib/perf/switch-mark", () => ({ markSwitch: vi.fn() }))
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => children,
  DialogContent: ({ children }: { children: React.ReactNode }) => children,
  DialogDescription: ({ children }: { children: React.ReactNode }) => children,
  DialogHeader: ({ children }: { children: React.ReactNode }) => children,
  DialogTitle: ({ children }: { children: React.ReactNode }) => children,
  DialogFooter: ({ children }: { children: React.ReactNode }) => children,
}))
vi.mock("@/components/community/channels/sidebar/use-channel-tree", () => ({
  useChannelTree: () => [],
}))
vi.mock("@/components/community/shell/shell-frame", () => ({
  ShellFrame: ({ children, extraDialogs, ownerDeleteRouteScope }: {
    children: React.ReactNode
    extraDialogs?: React.ReactNode
    ownerDeleteRouteScope?: {
      serverId: string
      token: OwnerServerDeleteRouteToken
    }
  }) => {
    useLayoutEffect(() => {
      if (!ownerDeleteRouteScope) return
      registerOwnerServerDeleteRoute(
        mocks.queryClient,
        ownerDeleteRouteScope.serverId,
        ownerDeleteRouteScope.token,
      )
    }, [ownerDeleteRouteScope])
    return createElement("shell-frame", null, children, extraDialogs)
  },
}))
vi.mock("@/lib/community/navigation/community-route", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/navigation/community-route")>(),
  channelHref: (serverId: string, channelId: string) => `/c/channels/${serverId}/${channelId}`,
  communityServerId: (pathname: string) => mocks.communityServerId(pathname),
  serverRootHref: (serverId: string) => `/c/channels/${serverId}`,
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/components/community/channels/sidebar/channel-sidebar", () => ({
  ChannelSidebar: ({ onOpenSettings }: { onOpenSettings?: () => void }) => {
    mocks.openSettingsAction.current = onOpenSettings ?? null
    return null
  },
  ChannelSidebarSkeleton: () => null,
}))
vi.mock("@/components/community/channels/channel-route", () => ({ ChannelRoute: (props: unknown) => { mocks.channelRoute(props); return null } }))
vi.mock("@/components/community/shell/community-pending-frame", () => ({
  CommunityPendingFrame: ({ href }: { href: string }) => createElement("div", {
    "data-testid": "owner-delete-pending-frame",
    "data-href": href,
  }),
}))
vi.mock("@/components/community/settings/server-settings", () => ({
  ServerSettings: ({ onDeleteServer }: { onDeleteServer: () => Promise<void> }) => {
    mocks.deleteServerAction.current = onDeleteServer
    return null
  },
  SettingsNotifications: () => null,
}))
vi.mock("@/components/community/image-crop-dialog", () => ({ ImageCropDialog: () => null }))
vi.mock("@/components/community/shell/shell-overlays-bundle", async () => ({
  ServerSettings: (await import("@/components/community/settings/server-settings")).ServerSettings,
  ImageCropDialog: (await import("@/components/community/image-crop-dialog")).ImageCropDialog,
}))
beforeAll(async () => {
  await import("@/components/community/shell/shell-overlays-bundle")
})
vi.mock("@/lib/community/media/image-crop", () => ({ validateIconSourceFile: () => ({ ok: true }) }))
vi.mock("@alook/shared", async (importOriginal) => ({ ...await importOriginal<typeof import("@alook/shared")>(),
  canManageServer: () => mocks.canManageServer.current,
  isForum: () => false,
  notifLevelDisplay: (value: string) => value,
 }))
vi.mock("@/lib/community/social/profile-read", () => ({ readCommunityProfile: vi.fn() }))
vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>();
  const state = {
    setCurrentServerId: mocks.setCurrentServerId,
    uiHandlers: {
      cancelPendingNavigation: mocks.cancelPendingNavigation,
      navigatePath: mocks.navigatePath,
    },
  }
  return {
    ...actual,
    useCommunityStore: { getState: () => state },
    useCurrentChannelId: () => null,
  }
})
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer-1" }),
  useOptionalCurrentUserId: () => "viewer-1",
}))
vi.mock("@/hooks/community/use-servers", () => ({
  serverProjectedQueryFn: () => vi.fn(),
  useViewerServerRole: () => undefined,
  useServer: (serverId: string | null) => {
    mocks.useServer(serverId)
    const server = serverId ? mocks.serverSnapshot.current ?? undefined : undefined
    return { server, data: mocks.canManageServer.current ? server : undefined }
  },
  useServers: () => ({
    servers: mocks.servers.current,
    isSuccess: mocks.serverListSuccess.current,
    isFetching: mocks.serverListFetching.current,
    isLiveAuthoritative: mocks.serverListLiveAuthoritative.current,
  }),
}))
vi.mock("@/hooks/community/use-server-members", () => ({
  useServerMembers: () => ({
    members: [], loading: false, loadingMore: false, hasMore: false, total: 0,
    loadMore: vi.fn(), searchMembers: vi.fn(),
  }),
}))
vi.mock("@/lib/community/channels/eject-server", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community/channels/eject-server")>(),
  claimOwnerServerDeleteNavigation: (...args: unknown[]) => mocks.claimNavigation(...args),
  consumeVoluntaryLeave: vi.fn(),
  createOwnerServerDeleteRouteToken: () => mocks.routeToken,
  isOwnerServerDeleteCommittedRoute: () => true,
  isOwnerServerDeleteRouteProtected: () => mocks.routeProtected.current,
  pickPostEjectDestination: (
    servers: Array<{ id: string }>,
    deletedServerId: string,
    destination: (serverId: string) => string,
  ) => {
    const survivor = servers.find((server) => server.id !== deletedServerId)
    return survivor ? destination(survivor.id) : "/c/me"
  },
  registerOwnerServerDeleteRoute: (...args: unknown[]) => mocks.registerRoute(...args),
  runAuthoritativeServerEject: (args: Record<string, unknown>) => mocks.runEject(args),
 }))
vi.mock("@/lib/community/navigation/last-channel", () => ({
  clearLastChannel: (...args: unknown[]) => mocks.clearLastChannel(...args),
  getLastChannel: (serverId: string) => mocks.lastChannels.get(serverId) ?? null,
  pickServerLandingHref: (serverId: string, channelIds: string[], last: string | null) => {
    const channelId = last ?? channelIds[0]
    return channelId
      ? `/c/channels/${serverId}/${channelId}`
      : `/c/channels/${serverId}`
  },
}))
vi.mock("@/hooks/community/use-server-panels", () => ({ usePresence: vi.fn() }))
vi.mock("@/hooks/community/use-forum-sidebar-threads", () => ({
  resolveForumSidebarRouteCandidate: () => null,
  useForumSidebarThreads: () => ({ threads: [], parentUnread: {}, projectionReady: true, sidebar: { server: mocks.serverSnapshot.current, status: "ready" } }),
}))
vi.mock("@/stores/community/ws", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community/ws")>(),
  useCommunityWsStore: (selector: (state: {
    profilesByUserId: Map<string, unknown>
    revokedServerIds: Set<string>
  }) => unknown) => selector({
    profilesByUserId: new Map(),
    revokedServerIds: mocks.serverAccessRevoked.current
      ? new Set(["missing-server"])
      : new Set(),
  }),
}))
vi.mock("@/hooks/community/use-notification-settings", () => ({
  resolveServerNotificationDisplayLevel: () => "default",
  useNotificationSettings: () => ({ server: {}, channel: {} }),
}))
vi.mock("@/hooks/community/mutations", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/channels/eject-server")>("@/lib/community/channels/eject-server")
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn() })
  return {
    useCreateChannel: mutation,
    useLeaveServer: mutation,
    useRenameChannel: mutation,
    useDeleteChannel: mutation,
    useCreateCategory: mutation,
    useUpdateCategory: mutation,
    useDeleteCategory: mutation,
    useReorderCategories: mutation,
    useReorderChannels: mutation,
    usePinThread: mutation,
    useBanMember: mutation,
    useUnbanMember: mutation,
    useDeleteServer: (callbacks: {
      routeToken: OwnerServerDeleteRouteToken
      onSuccess: (
        args: { serverId: string },
        result: { needsNavigation: boolean },
      ) => void
      onError: (error: Error, args: { serverId: string }) => void
    }) => ({
      mutate: (args: { serverId: string }) => {
        actual.beginOwnerServerDelete(mocks.queryClient, args.serverId, callbacks.routeToken)
        mocks.routeProtected.current = true
        mocks.deleteServer(args, {
          onSuccess: (needsNavigation = true) => {
            actual.commitOwnerServerDelete(mocks.queryClient, args.serverId, callbacks.routeToken)
            callbacks.onSuccess(args, { needsNavigation })
          },
          onError: (error: Error) => {
            actual.cancelOwnerServerDelete(mocks.queryClient, args.serverId, callbacks.routeToken)
            mocks.routeProtected.current = false
            callbacks.onError(error, args)
          },
        })
      },
    }),
    useUpdateServer: mutation,
    useTransferServerOwnership: mutation,
    useUploadServerIcon: mutation,
    useSetServerNotifLevel: mutation,
    useSetMemberRole: mutation,
    useKickMember: mutation,
    useRevokeInvite: mutation,
  }
})

import { CommunityServerModuleHost as ServerContent } from "@/test/community-module-host"
import { ServerSidebarSlot } from "@/components/community/shell/server-sidebar-slot"
import { CommunityRouteContext } from "@/components/community/shell/community-route-context"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"

function ServerLayout({ children }: { children?: React.ReactNode }) {
  const scope = { serverId: "missing-server", token: mocks.routeToken }
  useLayoutEffect(() => {
    registerOwnerServerDeleteRoute(mocks.queryClient, scope.serverId, scope.token)
  }, [scope.serverId, scope.token])
  return createElement(CommunityRouteContext, { value: {
    breakpoint: "desktop",
    frame: { ...normalizeCommunityHref("/c/channels/missing-server/missing-channel"), revision: 0 },
    navigation: { captureIntent: mocks.captureIntent,
      navigationPending: mocks.navigationPending.current,
      pendingHref: mocks.pendingHref.current } as never,
    ownerDeleteRouteScope: scope,
  } }, createElement(ServerSidebarSlot, { serverId: scope.serverId }), createElement(ServerContent, null, children))
}

function render(node: React.ReactNode) {
  ingestServers(getCommunityDbRegistry(mocks.queryClient)!, serverRailResponseFixture({ servers: mocks.servers.current.map(({ id }) => ({ id, name: id, unread: false, mentions: 0 })) }, getCommunityDbRegistry(mocks.queryClient)!.accountId))
  return renderDom(node, { wrapper: ({ children }) => createElement(CommunityTestProvider, { client: mocks.queryClient, userId: "viewer-1", retainOwner: true }, children) })
}

describe("ServerLayout deletion routing", () => {
  beforeEach(async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer-1")
    mocks.queryClient = client
    mocks.navigationPending.current = false
    mocks.pendingHref.current = null
    mocks.channelRoute.mockClear()
    const actual = await vi.importActual<typeof import("@/lib/community/channels/eject-server")>("@/lib/community/channels/eject-server")
    mocks.routeToken = actual.createOwnerServerDeleteRouteToken(client)
    registry.runtime.ui.actions.registerUiHandlers({ cancelPendingNavigation: mocks.cancelPendingNavigation, navigatePath: mocks.navigatePath })
    vi.spyOn(client, "getQueryData")
    vi.spyOn(client, "query")
    window.history.replaceState({}, "", "/c/channels/missing-server/missing-channel")
    mocks.replace.mockClear()
    mocks.search.current = ""
    mocks.serverSnapshot.current = null
    mocks.captureIntent.mockReset()
    mocks.captureIntent.mockImplementation(() => () => true)
    mocks.navigatePath.mockClear()
    mocks.cancelPendingNavigation.mockClear()
    mocks.setCurrentServerId.mockClear()
    mocks.toast.mockClear()
    mocks.toastApiError.mockClear()
    mocks.runEject.mockReset()
    mocks.deleteServer.mockReset()
    mocks.claimNavigation.mockReset()
    mocks.claimNavigation.mockReturnValue(true)
    mocks.registerRoute.mockReset()
    mocks.registerRoute.mockReturnValue("ordinary")
    mocks.routeProtected.current = false
    mocks.clearLastChannel.mockClear()
    mocks.communityServerId.mockReset()
    mocks.communityServerId.mockImplementation((pathname: string) => (
      pathname.match(/^\/c\/channels\/([^/?#]+)/)?.[1] ?? null
    ))
    mocks.canManageServer.current = true
    mocks.openSettingsAction.current = null
    mocks.deleteServerAction.current = null
    mocks.serverSnapshot.current = { categories: [] }
    mocks.useServer.mockClear()
    mocks.servers.current = []
    mocks.serverDetails.clear()
    mocks.lastChannels.clear()
    mocks.serverListSuccess.current = true
    mocks.serverListFetching.current = false
    mocks.serverListLiveAuthoritative.current = true
    mocks.serverAccessRevoked.current = false
    vi.mocked(mocks.queryClient.getQueryData).mockImplementation((key: readonly unknown[]) => {
      if (key.length === 2 && key[1] === "servers") {
        return { servers: mocks.servers.current }
      }
      return mocks.serverDetails.get(String(key.at(-1)))
    })
    vi.mocked(mocks.queryClient.query).mockReset()
    vi.mocked(mocks.queryClient.query).mockImplementation(({ queryKey }: { queryKey: readonly unknown[] }) => (
      Promise.resolve(mocks.serverDetails.get(String(queryKey.at(-1))))
    ))
    mocks.runEject.mockReturnValue(false)
  })

  it("keeps the original delete navigation qualified while its protected route still has a modal marker", async () => {
    mocks.search.current = "settings=1"
    mocks.serverSnapshot.current = { categories: [] }
    const view = render(createElement(ServerLayout))
    expect(mocks.cancelPendingNavigation).toHaveBeenCalled()
    expect(mocks.replace).toHaveBeenCalledWith("/c/channels/missing-server/missing-channel")
    mocks.replace.mockClear()
    mocks.cancelPendingNavigation.mockClear()
    mocks.captureIntent.mockImplementation(() => {
      const cancellations = mocks.cancelPendingNavigation.mock.calls.length
      return () => mocks.cancelPendingNavigation.mock.calls.length === cancellations
    })

    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => { await mocks.deleteServerAction.current!() })
    expect(getCommunityDbRegistry(mocks.queryClient)!.runtime.serverEject.get()
      .transactions.get("missing-server")?.request).toBe("pending")
    expect(mocks.cancelPendingNavigation).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()

    await act(async () => {
      mocks.deleteServer.mock.calls[0]![1].onSuccess()
    })
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    view.unmount()
  })

  it("keeps an owner-delete transaction above a same-server pending conversation target", async () => {
    mocks.navigationPending.current = true
    mocks.pendingHref.current = "/c/channels/missing-server/other-channel?msg=other&threadView=full"
    const actual = await vi.importActual<typeof import("@/lib/community/channels/eject-server")>("@/lib/community/channels/eject-server")
    actual.beginOwnerServerDelete(mocks.queryClient, "missing-server", mocks.routeToken)
    const renderer = render(createElement(ServerLayout))
    expect(renderer.getByTestId("owner-delete-pending-frame")).toHaveAttribute("data-href", mocks.pendingHref.current)
    expect(mocks.channelRoute).not.toHaveBeenCalled()
    renderer.unmount()
  })

  it("checks the current pathname before running the generic eject", () => {
    expect(window.location.href).toContain("://")

    render(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.communityServerId).toHaveBeenCalledWith(window.location.pathname)
    expect(mocks.communityServerId).not.toHaveBeenCalledWith(window.location.href)
    expect(mocks.runEject).toHaveBeenCalledOnce()
  })

  it("passes the authenticated leaf and target-specific revoke facts to generic eject", () => {
    mocks.serverListSuccess.current = false
    mocks.serverListFetching.current = true
    mocks.serverListLiveAuthoritative.current = false
    mocks.serverAccessRevoked.current = true
    mocks.runEject.mockImplementation((args: {
      replace: (destination: string) => void
    }) => {
      args.replace("/c/me/machines")
      return true
    })

    render(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.runEject).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "missing-server",
      accountId: "viewer-1",
      routeHref: "/c/channels/missing-server/missing-channel",
      isSuccess: true,
      isFetching: false,
    }))
    expect(mocks.cancelPendingNavigation).toHaveBeenCalledTimes(1)
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/machines")
    expect(mocks.registerRoute).toHaveBeenCalledWith(mocks.queryClient, "missing-server", mocks.routeToken)
  })

  it("keeps restored absence non-authoritative until the current client settles a live list", () => {
    mocks.serverListLiveAuthoritative.current = false
    const rendered = render(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      isSuccess: false,
      isFetching: false,
    }))
    expect(mocks.replace).not.toHaveBeenCalled()

    mocks.serverListLiveAuthoritative.current = true
    rendered.rerender(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      isSuccess: true,
      isFetching: false,
    }))
  })

  it("keeps a failed list non-authoritative even after this client had a live snapshot", () => {
    mocks.serverListSuccess.current = false
    mocks.serverListLiveAuthoritative.current = true

    render(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      isSuccess: false,
      isFetching: false,
    }))
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("suppresses optimistic/list eject and replaces directly to the survivor Channel leaf", async () => {
    mocks.servers.current = [
      { id: "missing-server" },
      { id: "surviving-server" },
    ]
    mocks.serverDetails.set("surviving-server", {
      categories: [{ channels: [
        { id: "channel-default" },
        { id: "channel-remembered" },
      ] }],
    })
    mocks.lastChannels.set("surviving-server", "channel-remembered")
    mocks.runEject.mockImplementation((args: {
      ownerDeleteRouteProtected?: boolean
      servers: Array<{ id: string }>
    }) => !args.ownerDeleteRouteProtected
      && !args.servers.some((server) => server.id === "missing-server"))
    const rendered = render(createElement(ServerLayout, null, createElement("div")))

    act(() => { mocks.openSettingsAction.current?.() })
    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => mocks.deleteServerAction.current?.())
    const callbacks = mocks.deleteServer.mock.calls[0]![1] as {
      onSuccess: (needsNavigation?: boolean) => void
    }
    mocks.servers.current = [{ id: "surviving-server" }]
    rendered.rerender(createElement(ServerLayout, null, createElement("div")))
    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      ownerDeleteRouteProtected: true,
    }))
    expect(mocks.useServer).toHaveBeenLastCalledWith(null)
    expect(rendered.getByTestId("owner-delete-pending-frame")).toBeInTheDocument()
    expect(mocks.replace).not.toHaveBeenCalled()

    await act(async () => callbacks.onSuccess())
    expect(mocks.claimNavigation).toHaveBeenCalledExactlyOnceWith(
      mocks.queryClient,
      "missing-server",
      mocks.routeToken,
      "/c/channels/surviving-server/channel-remembered",
    )
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      "/c/channels/surviving-server/channel-remembered",
    )
    expect(mocks.navigatePath).not.toHaveBeenCalled()
    expect(mocks.setCurrentServerId).not.toHaveBeenCalledWith(null)
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("Server deleted")
  })

  it("replaces directly to /c/me when no Server survives", async () => {
    mocks.servers.current = [{ id: "missing-server" }]
    render(createElement(ServerLayout, null, createElement("div")))

    act(() => { mocks.openSettingsAction.current?.() })
    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => mocks.deleteServerAction.current?.())
    const callbacks = mocks.deleteServer.mock.calls[0]![1] as {
      onSuccess: (needsNavigation?: boolean) => void
    }
    mocks.servers.current = []
    await act(async () => callbacks.onSuccess())

    expect(mocks.claimNavigation).toHaveBeenCalledExactlyOnceWith(
      mocks.queryClient,
      "missing-server",
      mocks.routeToken,
      "/c/me",
    )
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    expect(mocks.navigatePath).not.toHaveBeenCalled()
  })

  it("keeps an already committed safe route without resolving or navigating", async () => {
    mocks.servers.current = [
      { id: "missing-server" },
      { id: "surviving-server" },
    ]
    render(createElement(ServerLayout, null, createElement("div")))

    act(() => { mocks.openSettingsAction.current?.() })
    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => mocks.deleteServerAction.current?.())
    const callbacks = mocks.deleteServer.mock.calls[0]![1] as {
      onSuccess: (needsNavigation?: boolean) => void
    }
    await act(async () => callbacks.onSuccess(false))

    expect(mocks.claimNavigation).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("Server deleted")
    expect(mocks.clearLastChannel).toHaveBeenCalledWith("missing-server")
  })

  it("drops a resolved target when the transaction claim loses to a safe commit", async () => {
    mocks.servers.current = [
      { id: "missing-server" },
      { id: "surviving-server" },
    ]
    mocks.serverDetails.set("surviving-server", {
      categories: [{ channels: [{ id: "channel-default" }] }],
    })
    mocks.claimNavigation.mockReturnValue(false)
    render(createElement(ServerLayout, null, createElement("div")))

    act(() => { mocks.openSettingsAction.current?.() })
    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => mocks.deleteServerAction.current?.())
    const callbacks = mocks.deleteServer.mock.calls[0]![1] as {
      onSuccess: (needsNavigation?: boolean) => void
    }
    await act(async () => callbacks.onSuccess())

    expect(mocks.claimNavigation).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("treats a deleted-Server route first committed after terminal cleanup as ordinary", () => {
    mocks.routeProtected.current = true
    mocks.registerRoute.mockImplementation(() => {
      mocks.routeProtected.current = false
      return "ordinary"
    })
    mocks.servers.current = [{ id: "surviving-server" }]
    mocks.runEject.mockImplementation((args: {
      ownerDeleteRouteProtected?: boolean
      replace: (destination: string) => void
    }) => {
      if (args.ownerDeleteRouteProtected) return false
      args.replace("/c/channels/surviving-server")
      return true
    })

    render(createElement(ServerLayout, null, createElement("div")))

    expect(mocks.registerRoute).toHaveBeenCalledWith(mocks.queryClient, "missing-server", mocks.routeToken)
    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      ownerDeleteRouteProtected: false,
    }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      "/c/channels/surviving-server",
    )
  })

  it("clears a failed delete without navigation and restores ordinary eject eligibility", async () => {
    mocks.servers.current = [
      { id: "missing-server" },
      { id: "surviving-server" },
    ]
    mocks.runEject.mockImplementation((args: {
      ownerDeleteRouteProtected?: boolean
      servers: Array<{ id: string }>
      replace: (destination: string) => void
    }) => {
      if (args.ownerDeleteRouteProtected
        || args.servers.some((server) => server.id === "missing-server")) return false
      args.replace("/c/channels/surviving-server")
      return true
    })
    const rendered = render(createElement(ServerLayout, null, createElement("div")))

    act(() => { mocks.openSettingsAction.current?.() })
    await waitFor(() => expect(mocks.deleteServerAction.current).toBeTypeOf("function"))
    await act(async () => mocks.deleteServerAction.current?.())
    const callbacks = mocks.deleteServer.mock.calls[0]![1] as {
      onError: (error: Error) => void
    }
    mocks.servers.current = [{ id: "surviving-server" }]
    rendered.rerender(createElement(ServerLayout, null, createElement("div")))
    expect(mocks.replace).not.toHaveBeenCalled()

    const error = new Error("delete failed")
    mocks.servers.current = [
      { id: "missing-server" },
      { id: "surviving-server" },
    ]
    await act(async () => callbacks.onError(error))
    rendered.rerender(createElement(ServerLayout, null, createElement("div")))
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(mocks.toastApiError).toHaveBeenCalledWith(error, "Failed to delete server", expect.any(Function))
    expect(mocks.useServer).toHaveBeenLastCalledWith("missing-server")

    mocks.servers.current = [{ id: "surviving-server" }]
    rendered.rerender(createElement(ServerLayout, null, createElement("div")))
    expect(mocks.runEject).toHaveBeenLastCalledWith(expect.objectContaining({
      ownerDeleteRouteProtected: false,
    }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      "/c/channels/surviving-server",
    )
  })
})
