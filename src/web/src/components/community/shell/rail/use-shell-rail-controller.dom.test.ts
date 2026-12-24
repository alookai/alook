import { canonicalChannelRow } from "@/lib/community-db/schema"
import { createStore } from "@tanstack/store"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { QueryClient } from "@tanstack/react-query"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { communityKeys } from "@/lib/query-keys"
import { serverResourceFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { createElement } from "react"
import { act, render as rtlRender } from "@/test/react-dom-harness"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { finishAnalyticsTimer, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { clearLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { useShellRailController } from "./use-shell-rail-controller"

const canonicalChannelFixture = (fields: Parameters<typeof channelResourceFixture>[0]) => canonicalChannelRow(channelResourceFixture(fields))

const mocks = vi.hoisted(() => ({
  servers: [{ id: "s1", name: "One" }, { id: "s2", name: "Two" }],
  serversQueryOverride: null as null | { isPending?: boolean; isError?: boolean; isFetching?: boolean; refetch?: ReturnType<typeof vi.fn> },
  folders: [] as Array<{ id: string; name: string; position: number; servers: Array<{ id: string }> }>,
  createServer: vi.fn(),
  leaveServer: vi.fn(),
  uploadIcon: vi.fn(),
  consumeVoluntaryLeave: vi.fn(),
  markVoluntaryLeave: vi.fn(),
  markSwitch: vi.fn(),
  toast: vi.fn(),
  toastApiError: vi.fn(),
  lastChannel: { current: null as string | null },
  lastMeLeaf: { current: null as string | null },
  communityDb: { current: null as CommunityDbRegistry | null },
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", () => ({ toastApiError: mocks.toastApiError }))
vi.mock("@/lib/perf/switch-mark", () => ({ markSwitch: mocks.markSwitch }))
vi.mock("@/lib/community/channels/eject-server", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/channels/eject-server")>(),
  consumeVoluntaryLeave: mocks.consumeVoluntaryLeave,
  markVoluntaryLeave: mocks.markVoluntaryLeave,
  pickPostEjectDestination: () => "/c/me",
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useServers: () => ({
    servers: mocks.servers,
    isLoading: false,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    ...mocks.serversQueryOverride,
  }),
}))
vi.mock("@/hooks/community/use-folders", () => ({ useFolders: () => ({ folders: mocks.folders }) }))
vi.mock("@/lib/community-db/projections", async () => ({
  ...await vi.importActual<typeof import("@/lib/community-db/projections")>("@/lib/community-db/projections"),
  useOptionalCommunityDbRegistry: () => mocks.communityDb.current,
}))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateServer: () => ({ mutateAsync: mocks.createServer }),
  useLeaveServer: () => ({ mutate: mocks.leaveServer }),
  useUploadServerIcon: () => ({ mutate: mocks.uploadIcon }),
}))
vi.mock("@/stores/community", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/community")>(),
  useCommunityStore: (selector: (state: { currentServerId: string }) => unknown) =>
    selector({ currentServerId: "s1" }),
}))
vi.mock("@/lib/community/navigation/last-channel", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/navigation/last-channel")>(),
  getLastChannel: () => mocks.lastChannel.current,
}))
vi.mock("@/lib/community/navigation/last-me-location", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community/navigation/last-me-location")>(),
  ME_ROOT: "/c/me",
  getLastMeLeaf: () => mocks.lastMeLeaf.current,
  pickMeLandingLocation: (leaf: string | null) => `/c/me/${leaf ?? "bots"}`,
}))

type Result = ReturnType<typeof useShellRailController>

function Capture({ options, onResult }: {
  options: Parameters<typeof useShellRailController>[0]
  onResult: (result: Result) => void
}) {
  onResult(useShellRailController(options))
  return null
}

async function renderController(overrides: Record<string, unknown> = {}) {
  const pushed: string[] = []
  const replaced: string[] = []
  const prefetched: string[] = []
  const router = {
    push: (href: string) => { pushed.push(href) },
    replace: (href: string) => { replaced.push(href) },
    prefetch: (href: string) => { prefetched.push(href) },
  }
  const navigation = {
    captureIntent: () => () => true,
    publishedHref: "/c/channels/s1",
    navigationPending: false,
    pendingHref: null,
    push: router.push,
    replace: router.replace,
    prefetch: router.prefetch,
    resolveAndPush: vi.fn(),
    cancelPendingNavigation: vi.fn(),
  }
  const cache = new Map<string, unknown>()
  const { client: queryClient, registry } = await createCommunityQueryOwner()
  vi.spyOn(queryClient, "query")
  if (!mocks.communityDb.current) mocks.communityDb.current = registry

  const options = {
    navigation,
    queryClient,
    breakpoint: "desktop",
    view: "server",
    activeServerId: "s1",
    projectedActiveServerId: "s1",
    ...overrides,
  } as never
  let current!: Result
  let renderer!: ReturnType<typeof rtlRender>
  const onResult = (result: Result) => { current = result }
  await act(async () => {
    renderer = rtlRender(createElement(Capture, { options, onResult }), { wrapper: ({ children }) => createElement(CommunityTestProvider, { client: queryClient, registry, retainOwner: true }, children) })
  })
  return {
    get current() { return current },
    renderer,
    options,
    router,
    navigation,
    queryClient,
    cache,
    pushed,
    replaced,
    prefetched,
    async rerender() {
      await act(async () => {
        renderer.rerender(createElement(Capture, { options, onResult }))
      })
    },
  }
}

describe("useShellRailController", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) {
      if (typeof mock === "function" && "mockReset" in mock) mock.mockReset()
    }
    mocks.folders.length = 0
    mocks.lastChannel.current = null
    mocks.lastMeLeaf.current = null
    mocks.communityDb.current = null
    localStorage.clear()
    clearLastWorkThreadId()
  })

  it("commits cold server navigation synchronously without waiting for detail", async () => {
    const hook = await renderController()
    await act(async () => {
      hook.current.railProps.onServerNavigate("s1")
      hook.current.railProps.onServerNavigate("s2")
    })

    expect(hook.pushed).toEqual(["/c/channels/s1", "/c/channels/s2"])
    expect(hook.queryClient.query).not.toHaveBeenCalled()
    expect(mocks.markSwitch).toHaveBeenNthCalledWith(1, "server", "s1")
    expect(mocks.markSwitch).toHaveBeenNthCalledWith(2, "server", "s2")

  })

  it("projects the pending target for every rail entry without changing committed actions", async () => {
    const openSettings = vi.fn()
    const hook = await renderController({
      projectedActiveServerId: "s2",
      onOpenActiveServerSettings: openSettings,
    })

    expect(hook.current.railProps.activeServerId).toBe("s2")
    expect(hook.current.railProps.servers.map((server) => [server.id, server.active]))
      .toEqual([["s1", false], ["s2", true]])

    await act(async () => hook.current.railProps.onOpenSettings("s2"))
    expect(openSettings).not.toHaveBeenCalled()
    expect(hook.pushed).toEqual(["/c/channels/s2?settings=1"])
  })

  it("projects Home visually without changing committed server action scope", async () => {
    const openSettings = vi.fn()
    const hook = await renderController({
      projectedView: "dm",
      projectedActiveServerId: undefined,
      onOpenActiveServerSettings: openSettings,
    })

    expect(hook.current.railProps.view).toBe("dm")
    expect(hook.current.railProps.activeServerId).toBeUndefined()
    expect(hook.current.railProps.servers.every((server) => !server.active)).toBe(true)

    await act(async () => hook.current.railProps.onOpenSettings("s1"))
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(hook.pushed).toEqual([])
  })

  it("does not leave deferred server work that can overwrite a direct channel navigation", async () => {
    const hook = await renderController()
    await act(async () => {
      hook.current.railProps.onServerNavigate("s2")
      hook.current.navigate("s1", "c1")
    })
    expect(hook.pushed).toEqual(["/c/channels/s2", "/c/channels/s1/c1"])
    expect(hook.queryClient.query).not.toHaveBeenCalled()
    expect(mocks.markSwitch).toHaveBeenLastCalledWith("channel", "c1")
  })

  it("keeps active-server overlays on their current leaf without a direct opener", async () => {
    const hook = await renderController()
    hook.navigation.publishedHref = "/c/channels/s1/c1?keep=1#message_1"
    await hook.rerender()
    await act(async () => {
      hook.current.railProps.onOpenSettings("s1")
      hook.current.railProps.onOpenInvitePopover("s1")
    })
    expect(hook.pushed).toEqual([
      "/c/channels/s1/c1?keep=1&settings=1#message_1",
      "/c/channels/s1/c1?keep=1&invite=1#message_1",
    ])
  })

  it("keeps settings and invite actions synchronous and scoped to their target", async () => {
    const openSettings = vi.fn()
    const openInvite = vi.fn()
    const hook = await renderController({
      onOpenActiveServerSettings: openSettings,
      onOpenActiveServerInvite: openInvite,
    })
    await act(async () => {
      hook.current.railProps.onOpenSettings("s1")
    })
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(hook.pushed).toEqual([])
    await act(async () => {
      hook.current.railProps.onOpenInvitePopover("s1")
    })
    expect(openInvite).toHaveBeenCalledTimes(1)
    expect(hook.pushed).toEqual([])
    await act(async () => hook.current.railProps.onOpenSettings("s2"))
    await act(async () => hook.current.railProps.onOpenInvitePopover("s2"))
    expect(hook.pushed).toEqual([
      "/c/channels/s2?settings=1",
      "/c/channels/s2?invite=1",
    ])

    hook.pushed.length = 0
    await act(async () => {
      hook.current.railProps.onOpenSettings(undefined)
      hook.current.railProps.onOpenInvitePopover(undefined)
    })
    expect(hook.pushed).toEqual([])
  })

  it("commits Home immediately after a cold server intent", async () => {
    const hook = await renderController()

    await act(async () => {
      hook.current.railProps.onServerNavigate("s2")
      hook.current.railProps.onHome()
      hook.current.onOpenHref("/c/me/bots")
    })
    expect(hook.pushed).toEqual(["/c/channels/s2", "/c/me/bots", "/c/me/bots"])
    expect(hook.queryClient.query).not.toHaveBeenCalled()
  })

  it("exposes threadsHref and restores remembered thread on desktop while keeping /c/me/threads on mobile", async () => {
    const desktop = await renderController({ projectedView: "threads", projectedActiveServerId: undefined })
    expect(desktop.current.railProps.threadsHref).toBe("/c/me/threads")
    expect(desktop.current.railProps.view).toBe("threads")
    expect(desktop.current.railProps.servers.every((server) => !server.active)).toBe(true)

    await act(async () => {
      desktop.current.railProps.onThreads()
    })
    expect(desktop.pushed).toEqual(["/c/me/threads"])

    desktop.pushed.length = 0
    await act(async () => {
      setLastWorkThreadId("ThreadB")
    })
    expect(desktop.current.railProps.threadsHref).toBe("/c/me/threads/ThreadB")

    await act(async () => {
      desktop.current.railProps.onHome()
      desktop.current.railProps.onThreads()
    })
    expect(desktop.pushed).toEqual(["/c/me/bots", "/c/me/threads/ThreadB"])

    for (const breakpoint of ["mobile", "unknown"] as const) {
      const mobile = await renderController({ breakpoint })
      expect(mobile.current.railProps.threadsHref).toBe("/c/me/threads")
      await act(async () => {
        mobile.current.railProps.onThreads()
      })
      expect(mobile.pushed).toEqual(["/c/me/threads"])
    }

    await act(async () => {
      clearAccountLocalStorage("viewer")
    })
    expect(desktop.current.railProps.threadsHref).toBe("/c/me/threads")
    desktop.pushed.length = 0
    await act(async () => {
      desktop.current.railProps.onThreads()
    })
    expect(desktop.pushed).toEqual(["/c/me/threads"])
  })

  it("restores the remembered server target directly on desktop", async () => {
    const hook = await renderController()
    hook.cache.set("s1", {
      categories: [{ channels: [{ id: "cached", pending: false }] }],
    })
    mocks.lastChannel.current = "cached"

    await act(async () => hook.current.railProps.onServerNavigate("s1"))
    expect(hook.pushed).toEqual(["/c/channels/s1/cached"])
  })

  it("uses canonical channels only when the restored directory window is complete", async () => {
    const servers = new Map([
      ["s1", serverResourceFixture({ id: "s1" })],
      ["s2", serverResourceFixture({ id: "s2" })],
    ])
    const channels = new Map([
      ["pending", { ...canonicalChannelFixture({ id: "pending", serverId: "s1" }), pending: true }],
      ["thread", { ...canonicalChannelFixture({ id: "thread", serverId: "s1", type: "thread", parentChannelId: "canonical", parentMessageId: "opener" }), pending: false }],
      ["canonical", { ...canonicalChannelFixture({ id: "canonical", serverId: "s1" }), pending: false }],
      ["foreign", { ...canonicalChannelFixture({ id: "foreign", serverId: "s2" }), pending: false }],
    ])
    const directoryClient = new QueryClient()
    directoryClient.setQueryData(communityKeys.server("s1"), { schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: "viewer", serverId: "s1", categoryIds: [], channelIds: ["canonical"] })
    mocks.communityDb.current = { queryClient: directoryClient, scopeId: "viewer", accountId: "viewer", runtime: { lifecycle: createStore({ active: true, generation: 0 }) }, collections: {
      categories: { values: () => [][Symbol.iterator]() },
      servers: { get: (id: string) => servers.get(id), values: () => servers.values(), subscribeChanges: () => ({ unsubscribe: vi.fn() }) },
      channels: { get: (id: string) => channels.get(id), values: () => channels.values(), subscribeChanges: () => ({ unsubscribe: vi.fn() }) },
    } } as unknown as CommunityDbRegistry
    const hook = await renderController()

    await act(async () => hook.current.navigate("s1"))
    await act(async () => hook.current.navigate("s2"))

    expect(hook.pushed).toEqual([
      "/c/channels/s1/canonical",
      "/c/channels/s2",
    ])
    expect(hook.prefetched).toEqual([])
  })

  it("uses the same remembered-target resolution without prefetch", async () => {
    const hook = await renderController()
    hook.cache.set("s1", {
      categories: [{ channels: [{ id: "pending", pending: true }, { id: "cached", pending: false }] }],
    })
    mocks.lastChannel.current = "cached"

    await act(async () => hook.current.railProps.onServerNavigate("s1"))
    expect(hook.pushed).toEqual(["/c/channels/s1/cached"])
    expect(hook.prefetched).toEqual([])
    expect(hook.queryClient.query).not.toHaveBeenCalled()

    await act(async () => hook.current.railProps.onServerNavigate("s2"))
    expect(hook.pushed).toContain("/c/channels/s2/cached")
    expect(hook.prefetched).toEqual([])
    expect(hook.current.railProps).not.toHaveProperty("onServerPrefetch")
    expect(hook.current.railProps).not.toHaveProperty("onHomePrefetch")
    expect(hook.queryClient.query).not.toHaveBeenCalled()
  })

  it("uses the breakpoint-canonical Home destination only on activation", async () => {
    mocks.lastMeLeaf.current = "dm-last"
    const desktop = await renderController({ breakpoint: "desktop" })
    await act(async () => {
      desktop.current.railProps.onHome()
    })
    expect(desktop.prefetched).toEqual([])
    expect(desktop.pushed).toEqual(["/c/me/dm-last"])

    for (const breakpoint of ["mobile", "unknown"] as const) {
      const safeRoot = await renderController({ breakpoint })
      await act(async () => {
        safeRoot.current.railProps.onHome()
      })
      expect(safeRoot.prefetched).toEqual([])
      expect(safeRoot.pushed).toEqual(["/c/me"])
    }
  })

  it("keeps callback fields stable without stabilizing the railProps aggregate", async () => {
    const hook = await renderController()
    const firstProps = hook.current.railProps
    const callbacks = {
      onHome: firstProps.onHome,
      onServerNavigate: firstProps.onServerNavigate,
      onCreateServer: firstProps.onCreateServer,
      onLeaveServer: firstProps.onLeaveServer,
    }
    await hook.rerender()
    expect(hook.current.railProps).not.toBe(firstProps)
    expect(hook.current.railProps.onHome).toBe(callbacks.onHome)
    expect(hook.current.railProps.onServerNavigate).toBe(callbacks.onServerNavigate)
    expect(hook.current.railProps.onCreateServer).toBe(callbacks.onCreateServer)
    expect(hook.current.railProps.onLeaveServer).toBe(callbacks.onLeaveServer)
  })

  it("preserves create and leave side-effect ordering", async () => {
    const order: string[] = []
    mocks.createServer.mockImplementation(async () => {
      order.push("create")
      return { server: { id: "new" } }
    })
    mocks.toast.mockImplementation(() => { order.push("toast") })
    const hook = await renderController()
    hook.navigation.push = (href: string) => { order.push(`push:${href}`) }
    await act(async () => hook.current.railProps.onCreateServer("New"))
    expect(order).toEqual(["create", "toast", "push:/c/channels/new"])

    order.length = 0
    mocks.markVoluntaryLeave.mockImplementation(() => { order.push("mark") })
    mocks.leaveServer.mockImplementation((_input, options) => {
      order.push("mutate")
      options.onSuccess()
    })
    hook.navigation.replace = (href: string) => { order.push(`replace:${href}`) }
    await act(async () => hook.current.railProps.onLeaveServer("s1"))
    expect(order).toEqual(["mark", "mutate", "toast", "replace:/c/me"])
  })

  it("preserves optional icon upload and create/leave error reporting", async () => {
    const file = new File(["icon"], "icon.png", { type: "image/png" })
    const order: string[] = []
    mocks.createServer.mockImplementation(async () => {
      order.push("create")
      return { server: { id: "new" } }
    })
    mocks.toast.mockImplementation(() => { order.push("toast") })
    mocks.uploadIcon.mockImplementation(() => { order.push("upload") })
    const hook = await renderController()
    hook.navigation.push = (href: string) => { order.push(`push:${href}`) }

    await act(async () => hook.current.railProps.onCreateServer("New", file))
    expect(order).toEqual(["create", "toast", "upload", "push:/c/channels/new"])
    expect(mocks.uploadIcon).toHaveBeenCalledWith(
      { serverId: "new", file },
      expect.objectContaining({ onError: expect.any(Function) }),
    )
    const iconError = new Error("icon")
    mocks.uploadIcon.mock.calls[0]![1].onError(iconError)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      iconError,
      "Server created, but the icon failed to upload",
      expect.any(Function),
    )

    const createError = new Error("create")
    mocks.createServer.mockRejectedValueOnce(createError)
    await act(async () => hook.current.railProps.onCreateServer("Broken"))
    expect(mocks.toastApiError).toHaveBeenCalledWith(createError, "Failed to create server", expect.any(Function))

    await act(async () => hook.current.railProps.onLeaveServer("s2"))
    const leaveError = new Error("leave")
    mocks.leaveServer.mock.calls.at(-1)![1].onError(leaveError)
    expect(mocks.consumeVoluntaryLeave).toHaveBeenCalledExactlyOnceWith(hook.queryClient, "s2")
    expect(mocks.toastApiError).toHaveBeenCalledWith(leaveError, "Failed to leave server", expect.any(Function))
  })

  it("passes complete memberships to the normalized rail and no legacy mutation callbacks", async () => {
    mocks.folders.push({
      id: "f1",
      name: "Group",
      position: 0,
      servers: [{ id: "s2" }],
    })
    const hook = await renderController()
    expect(hook.current.railProps.servers.map((server) => server.id)).toEqual(["s1", "s2"])
    expect(hook.current.railProps.folders).toEqual(mocks.folders)
    expect(hook.current.railProps).not.toHaveProperty("onReorderRail")
    expect(hook.current.railProps).not.toHaveProperty("onFolderItemsChange")
    expect(hook.current.railProps).not.toHaveProperty("navigationKey")
  })

  it("keeps all railProps callbacks and onOpenMachines referentially stable when navigation updates on same-server switches", async () => {
    const hook = await renderController({ view: "server", activeServerId: "s1", projectedView: "server", projectedActiveServerId: "s1" })
    const initialRailProps = hook.current.railProps
    const initialOnOpenMachines = hook.current.onOpenMachines
    const initialNavigate = hook.current.navigate

    const nextPush = vi.fn()
    ;(hook.options as { navigation: typeof hook.navigation }).navigation = {
      ...hook.navigation,
      publishedHref: "/c/channels/s1/c2",
      push: nextPush,
    }
    await hook.rerender()

    expect(hook.current.railProps.servers).toBe(initialRailProps.servers)
    expect(hook.current.railProps.onHome).toBe(initialRailProps.onHome)
    expect(hook.current.railProps.onThreads).toBe(initialRailProps.onThreads)
    expect(hook.current.railProps.onServerNavigate).toBe(initialRailProps.onServerNavigate)
    expect(hook.current.railProps.onCreateServer).toBe(initialRailProps.onCreateServer)
    expect(hook.current.railProps.onLeaveServer).toBe(initialRailProps.onLeaveServer)
    expect(hook.current.railProps.onOpenSettings).toBe(initialRailProps.onOpenSettings)
    expect(hook.current.railProps.onOpenInvitePopover).toBe(initialRailProps.onOpenInvitePopover)
    expect(hook.current.railProps.onOpenNotifications).toBe(initialRailProps.onOpenNotifications)
    expect(hook.current.onOpenMachines).toBe(initialOnOpenMachines)
    expect(hook.current.navigate).toBe(initialNavigate)

    await act(async () => hook.current.onOpenMachines())
    expect(nextPush).toHaveBeenCalledExactlyOnceWith("/c/me/machines")
  })

  it("keeps serversError mounted with retryingServers during in-flight Retry and forwards onRetryServers to refetch", async () => {
    const prevServers = mocks.servers
    const refetch = vi.fn().mockResolvedValue(undefined)
    mocks.servers = []
    mocks.serversQueryOverride = { isPending: false, isError: true, isFetching: false, refetch }
    try {
      const hook = await renderController({ view: "dm", activeServerId: undefined, projectedView: "dm", projectedActiveServerId: undefined })
      expect(hook.current.railProps.serversError).toBe(true)
      expect(hook.current.railProps.retryingServers).toBe(false)
      hook.current.railProps.onRetryServers()
      expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })

      mocks.serversQueryOverride = { isPending: false, isError: true, isFetching: true, refetch }
      await hook.rerender()
      expect(hook.current.railProps.serversError).toBe(true)
      expect(hook.current.railProps.retryingServers).toBe(true)
    } finally {
      mocks.servers = prevServers
      mocks.serversQueryOverride = null
    }
  })

  it("skips arming nav timer when clicking the already-active server or channel, and arms on real switches", async () => {
    resetAnalyticsFoundationForTests()
    try {
      const hook = await renderController()
      hook.navigation.publishedHref = "/c/channels/s1"
      await hook.rerender()

      await act(async () => {
        hook.current.railProps.onServerNavigate("s1")
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)

      hook.navigation.publishedHref = "/c/channels/s1/c1"
      await hook.rerender()
      await act(async () => {
        hook.current.navigate("s1", "c1")
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)

      await act(async () => {
        hook.current.navigate("s1", "c2")
      })
      expect(finishAnalyticsTimer("nav", { matchId: "c1" })).toBe(false)
      expect(finishAnalyticsTimer("nav")).toBe(false)
      expect(finishAnalyticsTimer("nav", { matchId: "c2" })).toBe(true)

      const mobileHook = await renderController({ breakpoint: "mobile" })
      await act(async () => {
        mobileHook.current.railProps.onServerNavigate("s2")
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)

      // Cold server-root destination (no leaf channel -> matchId is undefined) must not arm a stealable timer
      await act(async () => {
        hook.current.railProps.onServerNavigate("s2")
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)
      await act(async () => {
        hook.current.navigate("s2")
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)

      // Workbench rail switch arms channel.switch (surface: workbench) when landing on a concrete thread
      setLastWorkThreadId("wt_1")
      await act(async () => {
        hook.current.railProps.onThreads()
      })
      expect(finishAnalyticsTimer("nav", { matchId: "wt_1" })).toBe(true)

      hook.navigation.publishedHref = "/c/me/threads/wt_1"
      await hook.rerender()
      await act(async () => {
        hook.current.railProps.onThreads()
      })
      expect(finishAnalyticsTimer("nav", { matchId: "wt_1" })).toBe(false)

      clearLastWorkThreadId()
      hook.navigation.publishedHref = "/c/channels/s1/c1"
      await hook.rerender()
      await act(async () => {
        hook.current.railProps.onThreads()
      })
      expect(finishAnalyticsTimer("nav")).toBe(false)
    } finally {
      resetAnalyticsFoundationForTests()
    }
  })
})
