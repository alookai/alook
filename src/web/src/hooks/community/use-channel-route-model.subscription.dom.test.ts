import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { getCommunityRuntime } from "@/stores/community/runtime"
import React from "react"
import { type QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, waitFor, render as renderDom } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  useRealMetadata: false,
  load: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  replace: vi.fn(),
  clearLastChannel: vi.fn(),
  consumeColdEntryFailure: vi.fn((..._args: unknown[]) => false),
  lastChannel: null as string | null,
  server: undefined as undefined | Record<string, unknown>,
  metaQuery: {
    data: undefined as undefined | Record<string, unknown>,
    error: null as unknown,
    canRead: false, windowReady: false, isArchived: false,
    isError: false,
  },
  dbChannel: undefined as undefined | Record<string, unknown>,
  dbParent: undefined as undefined | Record<string, unknown>,
  communityDb: { current: {} as Record<string, unknown> | null },
  purgeCommunityChannel: vi.fn(),
}))

let queryClient: QueryClient
function NativeOwner({ children }: { children: React.ReactNode }) { return React.createElement(CommunityTestProvider, { client: queryClient }, children) }
function render(node: React.ReactNode) { return renderDom(node, { wrapper: NativeOwner }) }

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => "/c/channels/server-1/post-1",
}))
vi.mock("./use-servers", () => ({
  useServer: () => ({ server: mocks.server }),
}))
vi.mock("./use-channel-metadata", async original => {
  const actual = await original<typeof import("./use-channel-metadata")>()
  return { ...actual, useChannelMetadata: (...args: Parameters<typeof actual.useChannelMetadata>) => mocks.useRealMetadata ? actual.useChannelMetadata(...args) : ({ ...mocks.metaQuery, canonical: mocks.dbChannel, denied: mocks.metaQuery.isArchived, status: mocks.metaQuery.isError ? "retryable-error" : mocks.metaQuery.canRead ? "readable" : "pending", retrying: false, retry: async () => {} }) }
})
vi.mock("./use-community-ws", () => ({
  communityWsSubscribe: (...args: unknown[]) => mocks.subscribe(...args),
  communityWsUnsubscribe: (...args: unknown[]) => mocks.unsubscribe(...args),
}))
vi.mock("@/lib/api/client", () => ({ toastApiError: vi.fn(), apiFetch: (...args: unknown[]) => mocks.load(...args) }))
vi.mock("@/lib/community/navigation/last-channel", () => ({
  getLastChannel: () => mocks.lastChannel,
  clearLastChannel: (...args: unknown[]) => mocks.clearLastChannel(...args),
}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({
  COMMUNITY_COLD_ENTRY_FALLBACK: "/c/me/bots",
  consumeCommunityColdEntryFailure: (...args: unknown[]) => mocks.consumeColdEntryFailure(...args),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useRouteChannelProjection: (id: string | null) => id === mocks.dbParent?.id ? mocks.dbParent : undefined,
}))
vi.mock("@/lib/community-db/sync", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/sync")>(),
  purgeCommunityChannel: (...args: unknown[]) => mocks.purgeCommunityChannel(...args),
  patchCanonicalCommunityChannel: vi.fn(() => true),
  removeCanonicalCommunityChannel: vi.fn(),
}))

import { buildChannelRouteModel, useChannelRouteModel } from "./use-channel-route-model"
import { ConversationActivityContext } from "@/contexts/view-activity"

function Harness({ channelId = "post-1" }: { channelId?: string }) {
  const result = useChannelRouteModel("server-1", "server-1", channelId, "viewer")
  return React.createElement("span", {
    "data-lifecycle": result.routeLifecycle,
    "data-window-ready": String(result.windowReady),
    "data-skeleton-subtype": result.skeletonSubtype,
    "data-layout-hint": JSON.stringify(result.layoutHint),
    "data-parent-channel": result.currentChannelMeta?.parentChannelId ?? "",
    "data-creator-id": result.currentChannelMeta?.creatorId ?? "",
    "data-activity-at": result.currentChannelMeta?.activityAt ?? "",
  })
}

function lifecycle(renderer: ReturnType<typeof render>) {
  return renderer.container.querySelector("span")?.getAttribute("data-lifecycle")
}

beforeEach(async () => {
  mocks.useRealMetadata = false
  mocks.load.mockReset()
  window.history.replaceState(null, "", "/c/channels/server-1/post-1")
  const owner = await createCommunityQueryOwner()
  queryClient = owner.client
  mocks.subscribe.mockReset()
  mocks.unsubscribe.mockReset()
  mocks.replace.mockClear()
  mocks.clearLastChannel.mockClear()
  mocks.consumeColdEntryFailure.mockReset()
  mocks.consumeColdEntryFailure.mockReturnValue(false)
  mocks.communityDb.current = owner.registry as unknown as Record<string, unknown>
  mocks.purgeCommunityChannel.mockClear()
  mocks.lastChannel = null
  mocks.server = {
    id: "server-1",
    categories: [{
      id: "cat-1",
      channels: [{ id: "forum-1", name: "Forum", type: "forum" }],
    }],
  }
  mocks.metaQuery = { data: undefined, error: null, canRead: false, windowReady: false, isArchived: false, isError: false }
  mocks.dbChannel = undefined
  mocks.dbParent = undefined
})


describe("useChannelRouteModel subscription ownership", () => {
  it("mounts a permitted metadata surface while its window is pending and preserves window error exits", () => {
    mocks.dbChannel = { id: "post-1", serverId: "server-1", type: "text", name: "Target", archived: false }
    mocks.metaQuery = { data: mocks.dbChannel, error: null, canRead: true, windowReady: false, isArchived: false, isError: false }
    const renderer = render(React.createElement(Harness))
    expect(lifecycle(renderer)).toBe("ready")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-window-ready", "false")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-skeleton-subtype", "text")
    mocks.metaQuery.windowReady = true
    renderer.rerender(React.createElement(Harness))
    expect(lifecycle(renderer)).toBe("ready")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-window-ready", "true")
    mocks.metaQuery.windowReady = false
    mocks.metaQuery.error = new Error("entry window unavailable")
    mocks.metaQuery.isError = true
    renderer.rerender(React.createElement(Harness))
    expect(lifecycle(renderer)).toBe("terminal-error")
    renderer.unmount()
  })

  it("releases primary focus in the background and restores it on foreground return", () => {
    const node = (active: boolean) => React.createElement(ConversationActivityContext, { value: active }, React.createElement(Harness))
    const renderer = render(node(true))
    expect(mocks.subscribe).toHaveBeenCalledOnce()
    renderer.rerender(node(false))
    expect(getCommunityRuntime(queryClient).ui.get().currentChannelId).toBeNull()
    expect(mocks.unsubscribe).toHaveBeenCalledOnce()
    renderer.rerender(node(true))
    expect(mocks.subscribe).toHaveBeenCalledTimes(2)
    expect(getCommunityRuntime(queryClient).ui.get().currentChannelId).toBe("post-1")
  })

  it("never subscribes or redirects an inactive denied parent", () => {
    mocks.metaQuery.isArchived = true
    render(React.createElement(ConversationActivityContext, { value: false }, React.createElement(Harness)))
    expect(mocks.subscribe).not.toHaveBeenCalled()
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(getCommunityRuntime(queryClient).ui.get().currentChannelId).toBeNull()
  })
  it("updates the primary child without clearing a real parent owner, then clears all on host exit", () => {
    const runtime = getCommunityRuntime(queryClient)
    mocks.subscribe.mockImplementation((owner, target) => owner.ui.actions.subscribe(target))
    mocks.unsubscribe.mockImplementation((owner) => owner.ui.actions.unsubscribe())
    const parentOwner = Symbol("parent")
    runtime.ui.actions.claimSecondaryChannel(parentOwner, "forum-1")
    const renderer = render(React.createElement(Harness))
    expect(runtime.ui.get().subscription).toEqual({ channelId: "post-1", secondaryChannelId: "forum-1" })
    renderer.rerender(React.createElement(Harness, { channelId: "post-2" }))
    expect(runtime.ui.get().currentChannelId).toBe("post-2")
    expect(runtime.ui.get().subscription).toEqual({ channelId: "post-2", secondaryChannelId: "forum-1" })
    expect(runtime.ui.get().secondaryChannelOwner).toBe(parentOwner)
    expect(mocks.unsubscribe).not.toHaveBeenCalled()
    renderer.unmount()
    expect(runtime.ui.get().currentChannelId).toBeNull()
    expect(runtime.ui.get().subscription).toEqual({})
    expect(runtime.ui.get().secondaryChannelOwner).toBeNull()
    expect(mocks.unsubscribe).toHaveBeenCalledOnce()
  })
  it("moves a top-level channel from pending to ready when server categories hydrate", () => {
    mocks.server = undefined
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(Harness, { channelId: "forum-1" }))
    })
    expect(lifecycle(renderer!)).toBe("pending")

    mocks.server = {
      id: "server-1",
      categories: [{
        id: "cat-1",
        channels: [{ id: "forum-1", name: "Forum", type: "forum" }],
      }],
    }
    act(() => {
      renderer!.rerender(React.createElement(Harness, { channelId: "forum-1" }))
    })

    expect(lifecycle(renderer!)).toBe("pending")
    mocks.metaQuery.canRead = true
    mocks.metaQuery.windowReady = true
    act(() => renderer!.rerender(React.createElement(Harness, { channelId: "forum-1" })))
    expect(lifecycle(renderer!)).toBe("ready")
    act(() => renderer!.unmount())
  })

  it("reports the live top-level text subtype after access is ready", () => {
    mocks.server = {
      id: "server-1",
      categories: [{
        id: "cat-1",
        channels: [{ id: "text-1", name: "Chat", type: "text" }],
      }],
    }

    mocks.metaQuery.canRead = true
    mocks.metaQuery.windowReady = true
    const renderer = render(React.createElement(Harness, { channelId: "text-1" }))

    const node = renderer.container.querySelector("span")
    expect(node?.getAttribute("data-lifecycle")).toBe("ready")
    expect(node?.getAttribute("data-skeleton-subtype")).toBe("text")
    act(() => renderer.unmount())
  })

  it.each(["forum", "text", "thread"] as const)(
    "uses the canonical %s subtype while the route is pending",
    (type) => {
      mocks.server = undefined
      mocks.dbChannel = { id: "post-1", serverId: "server-1", type }

      const renderer = render(React.createElement(Harness))

      expect(renderer.container.querySelector("span")?.getAttribute("data-skeleton-subtype"))
        .toBe(type)
      act(() => renderer.unmount())
    },
  )

  it("uses only structural child and parent facts before either live resource is readable", () => {
    mocks.server = undefined
    mocks.dbChannel = { id: "post-1", serverId: "server-1", type: "thread", parentChannelId: "forum-1" }
    mocks.dbParent = { id: "forum-1", serverId: "server-1", type: "forum" }
    const renderer = render(React.createElement(Harness))
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-layout-hint", JSON.stringify({
      subtype: "thread", parentChannelId: "forum-1", parentSubtype: "forum",
    }))
    expect(lifecycle(renderer)).toBe("pending")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-parent-channel", "")
    expect(mocks.subscribe).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
    mocks.dbChannel = undefined
    mocks.dbParent = undefined
    renderer.rerender(React.createElement(Harness))
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-layout-hint", JSON.stringify({
      subtype: "unknown", parentChannelId: null, parentSubtype: "unknown",
    }))
    expect(mocks.subscribe).toHaveBeenCalledOnce()
    renderer.unmount()
  })

  it.each([
    { id: "post-old", serverId: "server-1", type: "thread" },
    { id: "post-1", serverId: "server-old", type: "thread" },
    { id: "post-1", serverId: "server-1", type: "thread", pending: true },
  ])("rejects a canonical hint outside the settled route identity: %j", (row) => {
    mocks.server = undefined
    mocks.dbChannel = { ...row, parentChannelId: "forum-1" }
    const renderer = render(React.createElement(Harness))
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-skeleton-subtype", "unknown")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-layout-hint", JSON.stringify({
      subtype: "unknown", parentChannelId: null, parentSubtype: "unknown",
    }))
    renderer.unmount()
  })

  it.each([
    undefined,
    { id: "forum-1", serverId: "server-old", type: "forum" },
    { id: "forum-1", serverId: "server-1", type: "forum", pending: true },
    { id: "forum-1", serverId: "server-1", type: "thread" },
  ])("keeps an unresolved parent neutral: %j", (parent) => {
    mocks.server = undefined
    mocks.dbChannel = { id: "post-1", serverId: "server-1", type: "thread", parentChannelId: "forum-1" }
    mocks.dbParent = parent
    const renderer = render(React.createElement(Harness))
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-layout-hint", JSON.stringify({
      subtype: "thread", parentChannelId: "forum-1", parentSubtype: "unknown",
    }))
    renderer.unmount()
  })

  it("keeps a restored structural thread pending until its Channel resource is qualified", () => {
    mocks.dbChannel = {
      id: "post-1",
      serverId: "server-1",
      name: "Post",
      type: "thread",
      parentChannelId: "forum-1",
      parentMessageId: "opener-1",
      creatorId: undefined,
      archived: false,
      lastMessageAt: undefined,
    }

    const renderer = render(React.createElement(Harness))

    expect(renderer.container.querySelector("span")).toHaveAttribute("data-lifecycle", "pending")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-parent-channel", "")
    mocks.metaQuery = { data: { ...mocks.dbChannel, creatorId: null, lastMessageAt: null, createdAt: "", archived: false },
      error: null, canRead: true, windowReady: true, isArchived: false, isError: false }
    act(() => renderer.rerender(React.createElement(Harness)))
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-lifecycle", "ready")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-creator-id", "")
    expect(renderer.container.querySelector("span")).toHaveAttribute("data-activity-at", "")
    act(() => renderer.unmount())
  })

  it("does not hydrate a verified child with the previous child's store metadata", () => {
    const model = buildChannelRouteModel(
      {
        id: "server-1",
        categories: [{
          id: "cat-1",
          channels: [{ id: "forum-1", name: "Forum", type: "forum" }],
        }],
      } as never,
      {
        id: "post-old",
        parentChannelId: "forum-1",
        parentMessageId: "opener-old",
      } as never,
      "post-1",
      { channelId: "post-1", settled: true },
    )

    expect(model.currentChannelMeta).toBeNull()
    expect(model.routeHydrated).toBe(false)
  })

  it("does not unsubscribe/resubscribe when metadata becomes verified", () => {
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(Harness))
    })
    expect(mocks.subscribe).toHaveBeenCalledTimes(1)
    expect(mocks.unsubscribe).not.toHaveBeenCalled()
    expect(lifecycle(renderer!)).toBe("pending")

    mocks.metaQuery = {
      data: {
        id: "post-1",
        serverId: "server-1",
        name: "Post",
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: "opener-1",
        creatorId: "user-1",
        archived: false,
        activityAt: "2026-08-09T00:00:00.000Z",
        verifiedEpoch: 0,
      },
      error: null,
      canRead: true, windowReady: true, isArchived: false,
      isError: false,
    }
    act(() => {
      renderer!.rerender(React.createElement(Harness))
    })

    expect(mocks.subscribe).toHaveBeenCalledTimes(1)
    expect(mocks.unsubscribe).not.toHaveBeenCalled()
    expect(renderer!.container.querySelector("span")).toHaveAttribute("data-parent-channel", "forum-1")
    expect(lifecycle(renderer!)).toBe("ready")

    act(() => renderer!.unmount())
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("does not republish equivalent verified metadata with a new object reference", () => {
    const meta = {
      id: "post-1",
      serverId: "server-1",
      name: "Post",
      type: "thread",
      parentChannelId: "forum-1",
      parentMessageId: "opener-1",
      creatorId: "user-1",
      archived: false,
      activityAt: "2026-08-09T00:00:00.000Z",
      verifiedEpoch: 0,
    }
    mocks.metaQuery = { data: meta, error: null, canRead: true, windowReady: true, isArchived: false, isError: false }
    const storeListener = vi.fn()
    const subscription = getCommunityRuntime(queryClient).ui.subscribe(storeListener)
    const renderer = render(React.createElement(Harness))
    const writesAfterFirstPublish = storeListener.mock.calls.length

    mocks.metaQuery = {
      data: { ...meta },
      error: null,
      canRead: true, windowReady: true, isArchived: false,
      isError: false,
    }
    act(() => renderer.rerender(React.createElement(Harness)))

    expect(storeListener).toHaveBeenCalledTimes(writesAfterFirstPublish)
    subscription.unsubscribe()
    act(() => renderer.unmount())
  })

  it("exposes terminal-error only after the child metadata query errors", () => {
    mocks.metaQuery = {
      data: undefined,
      error: new Error("metadata unavailable"),
      canRead: false, windowReady: false, isArchived: false,
      isError: true,
    }
    let renderer: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(Harness))
    })
    expect(lifecycle(renderer!)).toBe("terminal-error")
    act(() => renderer!.unmount())
  })

  it("falls back after the common read owner archives a child without retiring it a second time", () => {
    mocks.lastChannel = "post-1"
    mocks.metaQuery = {
      data: {
        id: "post-1",
        serverId: "server-1",
        name: "Post",
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: "opener-1",
        creatorId: "user-1",
        archived: true,
        activityAt: "2026-08-09T00:00:00.000Z",
        verifiedEpoch: 0,
      },
      error: null,
      canRead: false, windowReady: false, isArchived: true,
      isError: false,
    }
    let renderer: ReturnType<typeof render>

    act(() => {
      renderer = render(React.createElement(Harness))
    })

    expect(mocks.clearLastChannel).not.toHaveBeenCalled()
    expect(mocks.replace).toHaveBeenCalledWith("/c/channels/server-1")
    expect(mocks.purgeCommunityChannel).not.toHaveBeenCalled()
    expect(mocks.subscribe).toHaveBeenCalledTimes(1)
    expect(mocks.unsubscribe).not.toHaveBeenCalled()

    act(() => renderer!.unmount())
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("falls back once to Machines when the archived child was a cold-entry restore", () => {
    mocks.consumeColdEntryFailure.mockReturnValue(true)
    mocks.metaQuery = {
      data: {
        id: "post-1",
        serverId: "server-1",
        name: "Post",
        type: "thread",
        parentChannelId: "forum-1",
        parentMessageId: "opener-1",
        creatorId: "user-1",
        archived: true,
        activityAt: "2026-08-09T00:00:00.000Z",
        verifiedEpoch: 0,
      },
      error: null,
      canRead: false, windowReady: false, isArchived: true,
      isError: false,
    }

    let renderer!: ReturnType<typeof render>
    act(() => {
      renderer = render(React.createElement(Harness))
    })

    expect(mocks.consumeColdEntryFailure).toHaveBeenCalledWith(
      "viewer",
      "/c/channels/server-1/post-1",
    )
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots")
    act(() => renderer.unmount())
  })
})


it("retains the actual message deadline exit after a qualified route loses its native body, then releases on revoke", async () => {
  const { conversationEntryFixture, seedConversationEntry } = await import("@/test/conversation-entry-fixtures")
  const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")
  const { useMessages } = await import("./use-messages")
  const value = conversationEntryFixture()
  value.channelId = "post-1"
  value.channel = { ...value.channel, id: "post-1", serverId: "server-1" }
  value.messages = value.messages.map(message => ({ ...message, channelId: "post-1" }))
  value.access.channelId = value.readState.channelId = value.surfaceReceipt.channelId = "post-1"
  await seedConversationEntry(queryClient, value)
  mocks.useRealMetadata = true
  mocks.load.mockResolvedValue(value)
  const registry = getCommunityDbRegistry(queryClient)!
  let feed!: ReturnType<typeof useMessages>, mounts = 0, releases = 0
  function Body() {
    const current = useMessages("post-1", { serverId: "server-1" })
    React.useLayoutEffect(() => { feed = current }, [current])
    React.useEffect(() => { mounts++; return () => { releases++ } }, [])
    return React.createElement("span", { "data-testid": "owned-body" }, current.positionDataState)
  }
  function Route() {
    const model = useChannelRouteModel("server-1", "server-1", "post-1", "viewer")
    return model.routeLifecycle === "ready" ? React.createElement(Body) : React.createElement("span", { "data-testid": "route-pending" }, model.routeLifecycle)
  }
  const view = render(React.createElement(Route))
  await waitFor(() => expect(view.getByTestId("owned-body").textContent).toBe("ready"))
  vi.useFakeTimers()
  try {
    await act(async () => { await registry.collections.messages.utils.writeDelete("m1") })
    expect(view.getByTestId("owned-body").textContent).toBe("pending")
    await act(async () => vi.advanceTimersByTimeAsync(14999))
    expect(view.getByTestId("owned-body").textContent).toBe("pending")
    await act(async () => vi.advanceTimersByTimeAsync(1))
    expect(view.getByTestId("owned-body").textContent).toBe("error")
    expect(feed.initialLoadError).toBeTruthy()
    expect(feed.readSnapshot?.lastReadMessageId).toBe("m1")
    expect(mounts).toBe(1)
    expect(releases).toBe(0)
    expect(mocks.load).not.toHaveBeenCalled()
    await act(async () => registry.runtime.ws.actions.revokeChannelAccess("server-1", "post-1"))
    expect(view.queryByTestId("owned-body")).toBeNull()
    expect(releases).toBe(1)
  } finally { view.unmount(); vi.useRealTimers() }
})


it("mounts the qualified native child surface while its entry window is held and keeps actions pending", async () => {
  const { conversationEntryFixture } = await import("@/test/conversation-entry-fixtures")
  const { channelResourceFixture, fullResourceBundleFixture, serverResourceFixture } = await import("@/test/community-resource-fixtures")
  const { publishCommunityResourceBundle, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
  const { useMessages } = await import("./use-messages")
  const parent = channelResourceFixture({ id: "forum-1", serverId: "server-1", type: "forum" })
  const child = channelResourceFixture({ id: "post-1", serverId: "server-1", type: "thread", parentChannelId: parent.id, parentMessageId: "opener-1" })
  const value = conversationEntryFixture()
  value.channelId = child.id
  value.channel = child
  value.messages = value.messages.map(message => ({ ...message, channelId: child.id }))
  value.access.channelId = value.readState.channelId = value.surfaceReceipt.channelId = child.id
  value.surfaceReceipt.surfaceKind = "thread"
  value.parent = parent
  await publishCommunityResourceBundle(queryClient, fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "server-1", ownerId: "viewer" })], [parent, child]), { token: captureCommunityLiveSnapshotToken(queryClient) })
  mocks.dbParent = parent
  mocks.useRealMetadata = true
  let release!: (entry: typeof value) => void
  mocks.load.mockReturnValue(new Promise(resolve => { release = resolve }))
  let feed!: ReturnType<typeof useMessages>, ready: boolean | undefined, mounts = 0
  function Surface() {
    const current = useMessages(child.id, { serverId: "server-1" })
    React.useLayoutEffect(() => { feed = current }, [current])
    React.useEffect(() => { mounts++ }, [])
    return React.createElement("span", { "data-testid": "native-child-surface" }, current.positionDataState)
  }
  function Route() {
    const model = useChannelRouteModel("server-1", "server-1", child.id, "viewer")
    React.useLayoutEffect(() => { ready = model.windowReady }, [model])
    return model.routeHydrated && model.routeLifecycle === "ready" ? React.createElement(Surface) : React.createElement("span", null, model.routeLifecycle)
  }
  const view = render(React.createElement(Route))
  try {
    await waitFor(() => expect(view.getByTestId("native-child-surface").textContent).toBe("pending"))
    expect(ready).toBe(false)
    expect(feed.navigationBlocked).toBe(true)
    expect(feed.messages).toEqual([])
    expect(feed.fetchOlder()).toEqual({ accepted: false })
    expect(feed.fetchNewer()).toEqual({ accepted: false })
    expect(feed.jumpToPresent()).toEqual({ accepted: false })
    expect(mocks.load).toHaveBeenCalledOnce()
    await act(async () => { release(value) })
    await waitFor(() => expect(view.getByTestId("native-child-surface").textContent).toBe("ready"))
    expect(ready).toBe(true)
    expect(feed.navigationBlocked).toBe(false)
    expect(mounts).toBe(1)
    expect(mocks.load).toHaveBeenCalledOnce()
  } finally { view.unmount() }
})


it.each(["older", "newer", "jump"] as const)("rejects %s admission from a retained window after its native message readiness is lost", async action => {
  const { conversationEntryFixture, seedConversationEntry } = await import("@/test/conversation-entry-fixtures")
  const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")
  const { useMessages } = await import("./use-messages")
  const value = conversationEntryFixture()
  value.channelId = "post-1"
  value.channel = { ...value.channel, id: "post-1", serverId: "server-1" }
  value.messages = value.messages.map(message => ({ ...message, channelId: "post-1" }))
  value.access.channelId = value.readState.channelId = value.surfaceReceipt.channelId = "post-1"
  const latest = { ...value.messages[0], id: "m2", seq: 2 }
  await seedConversationEntry(queryClient, { ...value, messages: [latest], page: { ...value.page, latestSeq: 2 },
    newBoundary: { afterSeq: 1, target: { id: "m2", channelId: "post-1", seq: 2, authorId: latest.authorId } } })
  value.page.latestSeq = 2
  value.selection = { reason: "explicit_anchor", anchorMessageId: "m1" }
  value.page.newerCursor = "newer"
  value.page.hasMoreNewer = true
  await seedConversationEntry(queryClient, value, { channelId: "post-1", serverId: "server-1", anchorMessageId: "m1" })
  mocks.useRealMetadata = true
  mocks.load.mockResolvedValue({ messages: value.messages, profiles: value.profiles, ...value.page })
  const registry = getCommunityDbRegistry(queryClient)!
  let feed!: ReturnType<typeof useMessages>
  function Surface() {
    const current = useMessages("post-1", { serverId: "server-1", anchorMessageId: "m1" })
    React.useLayoutEffect(() => { feed = current }, [current])
    return React.createElement("span", { "data-testid": "retained-action-window" }, current.positionDataState)
  }
  function Route() {
    const model = useChannelRouteModel("server-1", "server-1", "post-1", "viewer")
    return model.routeLifecycle === "ready" ? React.createElement(Surface) : null
  }
  const view = render(React.createElement(Route))
  try {
    await waitFor(() => expect(view.getByTestId("retained-action-window").textContent).toBe("ready"))
    expect(feed.hasMoreOlder).toBe(true)
    expect(feed.hasMoreNewer).toBe(true)
    const earlier = action === "older" ? feed.fetchOlder : action === "newer" ? feed.fetchNewer : feed.jumpToPresent
    const snapshot = feed.readSnapshot
    await act(async () => { await registry.collections.messages.utils.writeDelete("m1") })
    expect(feed.navigationBlocked).toBe(true)
    expect(view.getByTestId("retained-action-window").textContent).toBe("pending")
    let admitted!: ReturnType<typeof earlier>
    act(() => { admitted = earlier() })
    expect(admitted).toEqual({ accepted: false })
    expect(mocks.load).not.toHaveBeenCalled()
    expect(feed.readSnapshot).toEqual(snapshot)
    const { publishCommunityMessages, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    await act(async () => { await publishCommunityMessages(queryClient, { channelId: "post-1", messages: value.messages, profiles: value.profiles, proof: { token: captureCommunityLiveSnapshotToken(queryClient, "post-1") } }) })
    await waitFor(() => expect(feed.navigationBlocked).toBe(false))
    act(() => { admitted = earlier() })
    expect(admitted.accepted).toBe(true)
    if (admitted.accepted) {
      const pending = admitted.completed
      let completed!: Awaited<typeof pending>
      await act(async () => { completed = await pending })
      expect(completed.status).toBe("success")
    }
    expect(feed.readSnapshot).toEqual(snapshot)
    expect(mocks.load).toHaveBeenCalledOnce()
  } finally { view.unmount(); await queryClient.cancelQueries() }
})


it("keeps already accepted paging under its original owner when native readiness is lost in flight", async () => {
  const { conversationEntryFixture, seedConversationEntry } = await import("@/test/conversation-entry-fixtures")
  const { getCommunityDbRegistry } = await import("@/lib/community-db/collections")
  const { useMessages } = await import("./use-messages")
  const value = conversationEntryFixture()
  value.channelId = "post-1"
  value.channel = { ...value.channel, id: "post-1", serverId: "server-1" }
  value.messages = value.messages.map(message => ({ ...message, channelId: "post-1" }))
  value.access.channelId = value.readState.channelId = value.surfaceReceipt.channelId = "post-1"
  await seedConversationEntry(queryClient, value)
  mocks.useRealMetadata = true
  const page = { messages: value.messages, profiles: value.profiles, ...value.page, hasMoreOlder: false, olderCursor: null }
  let release!: (result: typeof page) => void
  mocks.load.mockReturnValue(new Promise(resolve => { release = resolve }))
  const registry = getCommunityDbRegistry(queryClient)!
  let feed!: ReturnType<typeof useMessages>
  function Surface() {
    const current = useMessages("post-1", { serverId: "server-1" })
    React.useLayoutEffect(() => { feed = current }, [current])
    return React.createElement("span", { "data-testid": "accepted-page-window" }, current.positionDataState)
  }
  function Route() {
    const model = useChannelRouteModel("server-1", "server-1", "post-1", "viewer")
    return model.routeLifecycle === "ready" ? React.createElement(Surface) : null
  }
  const view = render(React.createElement(Route))
  try {
    await waitFor(() => expect(view.getByTestId("accepted-page-window").textContent).toBe("ready"))
    const snapshot = feed.readSnapshot
    let accepted!: ReturnType<typeof feed.fetchOlder>
    act(() => { accepted = feed.fetchOlder() })
    expect(accepted.accepted).toBe(true)
    if (!accepted.accepted) throw new Error("Complete window did not accept paging")
    await waitFor(() => expect(mocks.load).toHaveBeenCalledOnce())
    await act(async () => { await registry.collections.messages.utils.writeDelete("m1") })
    expect(feed.navigationBlocked).toBe(true)
    expect(feed.jumpToPresent()).toEqual({ accepted: false })
    const pending = accepted.completed
    let completion!: Awaited<typeof pending>
    await act(async () => { release(page); completion = await pending })
    expect(completion.status).toBe("success")
    await waitFor(() => expect(view.getByTestId("accepted-page-window").textContent).toBe("ready"))
    expect(feed.navigationBlocked).toBe(false)
    expect(feed.readSnapshot).toEqual(snapshot)
    expect(mocks.load).toHaveBeenCalledOnce()
  } finally { view.unmount(); await queryClient.cancelQueries() }
})
