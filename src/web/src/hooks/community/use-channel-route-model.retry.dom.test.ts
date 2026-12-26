import { channelResourceFixture, messageResourceFixture, messageProfilesFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import { dispatchCommunityWsEvent } from "@/lib/community/ws/registry"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { conversationEntryFromChannel, forumConversationEntryFixture } from "@/test/conversation-entry-fixtures"
import { createElement, useEffect } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityStore } from "@/stores/community"
import { useCommunityWsStore } from "@/stores/community/ws"
import { runAuthoritativeServerEject } from "@/lib/community/channels/eject-server"

const mocks = vi.hoisted(() => ({ pathname: "/c/channels/server-1/post-1", apiFetch: vi.fn(), replace: vi.fn(), toast: vi.fn(),
  server: { server: { id: "server-1", categories: [{ channels: [{ id: "parent-1", name: "parent", type: "text" }] }] } as { id: string; categories: { channels: { id: string; name: string; type: string }[] }[] } | null,
    isError: false, isFetching: false, refetch: vi.fn(() => Promise.resolve()) },
}))
vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.apiFetch, toastApiError: mocks.toast }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: mocks.replace }), usePathname: () => mocks.pathname }))
vi.mock("./use-servers", () => ({
  useServer: () => mocks.server,
}))
vi.mock("./use-community-ws", () => ({ communityWsSubscribe: vi.fn(), communityWsUnsubscribe: vi.fn() }))
vi.mock("./use-forum-sidebar-threads", async (importOriginal) => ({
  ...await importOriginal<typeof import("./use-forum-sidebar-threads")>(),
  removeForumSidebarUnreadChild: vi.fn(),
  invalidateForumSidebarBaseExact: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@/lib/community/navigation/last-channel", () => ({ getLastChannel: () => null, clearLastChannel: vi.fn() }))
vi.mock("@/lib/community/navigation/last-community-route", () => ({
  consumeCommunityColdEntryFailure: () => false, COMMUNITY_COLD_ENTRY_FALLBACK: "/c/me/bots",
}))

import { useChannelRouteModel } from "./use-channel-route-model"
import { channelMetadataOptions } from "@/lib/community/channels/channel-metadata"
import { retireCommunityChannelReading } from "@/lib/community-db/sync"
import { reconcileCommunityWsReconnect } from "@/lib/community/ws/reconnect"

let current!: ReturnType<typeof useChannelRouteModel>
let renderer: ReturnType<typeof render> | undefined
let client: QueryClient

type HarnessProps = { channelId?: string; accountId?: string; onFrame?: (model: typeof current) => void }
function Harness({ channelId = "post-1", accountId = "viewer-1", onFrame }: HarnessProps) {
  const model = useChannelRouteModel("server-1", "server-1", channelId, accountId)
  useEffect(() => { current = model; onFrame?.(model) }, [model, onFrame])
  return null
}
function tree(props: HarnessProps = {}) {
  return createElement(QueryClientProvider, { client, userId: "viewer-1" }, createElement(Harness, props))
}
async function mount() {
  renderer = render(tree())
}
async function until(predicate: () => boolean) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(predicate()).toBe(true)
  }, { timeout: 2000, interval: 5 })
}
function deferred() {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
function payload(id = "post-1") {
  return {
    ...conversationEntryFromChannel({
      id,
      serverId: "server-1",
      name: "post",
      type: "thread",
      parentChannelId: "parent-1",
      parentMessageId: "opener-1",
      creatorId: "viewer-1",
      archived: false,
      lastMessageAt: "2026-08-09T00:00:00.000Z",
      createdAt: "2026-08-08T00:00:00.000Z",
    }, "viewer-1"),
    parent: channelResourceFixture({ id: "parent-1", serverId: "server-1", type: "text" }),
  }
}

beforeEach(async () => {
  window.history.replaceState(null, "", "/c/channels/server-1/post-1")
  mocks.apiFetch.mockReset()
  Object.assign(mocks.server, { server: { id: "server-1", categories: [{ channels: [{ id: "parent-1", name: "parent", type: "text" }] }] }, isError: false, isFetching: false })
  mocks.server.refetch.mockReset().mockResolvedValue(undefined)
  mocks.pathname = "/c/channels/server-1/post-1"
  mocks.replace.mockClear()
  mocks.toast.mockClear()
  client = (await createCommunityQueryOwner("viewer-1", { defaultOptions: { queries: { retry: 1, retryDelay: 0, gcTime: Infinity } } })).client
})
afterEach(async () => {
  await act(async () => { renderer?.unmount() })
  renderer = undefined
  client.clear()
})

describe("unresolved metadata terminal error and retry", () => {
  it.each([200, 403, 404, 502])("keeps revoked route pending until current protected %s and preserves its exit/Retry branch", async (status) => {
    mocks.apiFetch.mockResolvedValue(payload())
    await client.query(channelMetadataOptions(client, "server-1", "post-1"))
    const owner = getCommunityDbRegistry(client)!
    retireCommunityChannelReading(owner, "post-1", { reason: "read-denied", serverId: "server-1" })
    const request = deferred()
    mocks.apiFetch.mockReset().mockReturnValue(request.promise)
    await mount()
    await until(() => mocks.apiFetch.mock.calls.length === 1)
    expect(current.routeLifecycle).toBe("pending")
    expect(current.routeHydrated).toBe(false)
    expect(current.currentChannelMeta).toBeNull()
    expect(current.metadataError).toBe(false)
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(owner.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(true)
    await act(async () => {
      if (status === 200) request.resolve(payload())
      else request.reject(new ApiError("unavailable", status))
    })
    if (status === 200) {
      await until(() => current.routeHydrated)
      expect(current.routeLifecycle).toBe("ready")
      expect(mocks.replace).not.toHaveBeenCalled()
    } else if (status === 403 || status === 404) {
      await until(() => mocks.replace.mock.calls.length === 1)
      expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/channels/server-1")
      expect(current.metadataError).toBe(false)
      expect(current.routeHydrated).toBe(false)
    } else {
      await until(() => current.metadataError)
      expect(mocks.replace).not.toHaveBeenCalled()
      expect(current.routeHydrated).toBe(false)
      expect(owner.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(true)
      const retry = deferred()
      mocks.apiFetch.mockReturnValueOnce(retry.promise)
      let pending!: Promise<unknown>
      await act(async () => { pending = current.retryMetadata(); void current.retryMetadata() })
      await until(() => current.retryingMetadata)
      expect(current.retryingMetadata).toBe(true)
      expect(current.metadataError).toBe(true)
      await act(async () => { retry.resolve(payload()); await pending })
      await until(() => current.routeHydrated)
      expect(current.metadataError).toBe(false)
      expect(mocks.replace).not.toHaveBeenCalled()
    }
  })

  it("keeps a qualified target ready while the independent server directory fails", async () => {
    mocks.apiFetch.mockResolvedValue(payload())
    Object.assign(mocks.server, { server: null, isError: true, isFetching: false })
    await mount()
    await until(() => current.routeHydrated)
    expect(current.routeLifecycle).toBe("ready")
    expect(current.currentChannelMeta?.parentChannelId).toBe("parent-1")
    expect(mocks.server.refetch).not.toHaveBeenCalled()
    expect(current.serverError).toBe(true)
    expect(current.retryingServer).toBe(false)
    await act(async () => { current.retryServer() })
    expect(mocks.server.refetch).toHaveBeenCalledExactlyOnceWith({ cancelRefetch: false })
  })

  it("waits for the original automatic retries before showing a persistent error", async () => {
    const first = deferred()
    const second = deferred()
    mocks.apiFetch.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    await mount()
    expect(current.routeLifecycle).toBe("pending")
    expect(current.metadataError).toBe(false)
    await current.retryMetadata()
    await until(() => mocks.apiFetch.mock.calls.length === 1)

    await act(async () => { first.reject(new ApiError("unavailable", 500)) })
    await until(() => mocks.apiFetch.mock.calls.length === 2)
    expect(current.metadataError).toBe(false)
    await act(async () => { second.reject(new ApiError("unavailable", 500)) })
    await until(() => current.metadataError)
    expect(current.routeLifecycle).toBe("terminal-error")
    expect(current.retryingMetadata).toBe(false)
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(getCommunityDbRegistry(client)!.collections.channels.get("post-1") ?? null).toBeNull()
  })

  it("deduplicates manual retry, keeps its error frame in flight, and recovers through the same query", async () => {
    mocks.apiFetch.mockRejectedValue(new ApiError("unavailable", 500))
    await mount()
    await until(() => current.metadataError)
    const retry = deferred()
    mocks.apiFetch.mockReturnValueOnce(retry.promise)
    let request!: Promise<unknown>
    await act(async () => {
      request = current.retryMetadata()
      void current.retryMetadata()
    })
    await until(() => mocks.apiFetch.mock.calls.length === 3)
    expect(current.retryingMetadata).toBe(true)
    expect(current.metadataError).toBe(true)
    expect(client.getQueryState(channelMetadataOptions(client, "server-1", "post-1").queryKey)?.status).toBe("pending")
    void current.retryMetadata()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
    await act(async () => { retry.reject(new ApiError("unavailable", 500)); await request })
    await until(() => current.metadataError && !current.retryingMetadata)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(4)

    mocks.apiFetch.mockResolvedValueOnce(payload())
    await act(async () => { await current.retryMetadata() })
    await until(() => current.routeLifecycle === "ready")
    expect(current.metadataError).toBe(false)
    expect(current.currentChannelMeta?.id).toBe("post-1")
    expect(mocks.apiFetch.mock.calls.every(([url]) => url === "/api/community/channels/post-1/messages?entry=1&window=tail&includeRefs=1")).toBe(true)
    expect(client.getQueryCache().findAll({ queryKey: channelMetadataOptions(client, "server-1", "post-1").queryKey, exact: true })).toHaveLength(1)
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it.each([401, 403, 404])("exits on the first authoritative %s instead of retrying or offering metadata Retry", async (status) => {
    mocks.apiFetch.mockRejectedValue(new ApiError("denied", status))
    await mount()
    await until(() => current.routeLifecycle === "terminal-error")
    expect(current.metadataError).toBe(false)
    await current.retryMetadata()
    expect(mocks.apiFetch).toHaveBeenCalledOnce()
    if (status === 401) expect(mocks.replace).not.toHaveBeenCalled()
    else expect(mocks.replace).toHaveBeenCalledWith("/c/channels/server-1")
  })

  it("does not let a late missing-metadata response overwrite newer navigation", async () => {
    const request = deferred()
    mocks.apiFetch.mockReturnValueOnce(request.promise)
    await mount()
    await until(() => mocks.apiFetch.mock.calls.length === 1)

    mocks.pathname = "/c/channels/server-1/next-1"
    act(() => getCommunityDbRegistry(client)!.runtime.ui.actions.setCurrentChannelId(null))
    await act(async () => request.reject(new ApiError("missing", 404)))
    await until(() => current.routeLifecycle === "terminal-error")

    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("does not exit a new browser URL before the previous pathname hook catches up", async () => {
    const request = deferred()
    mocks.apiFetch.mockReturnValueOnce(request.promise)
    await mount()
    await until(() => mocks.apiFetch.mock.calls.length === 1)
    window.history.pushState(null, "", "/c/channels/server-1/next-1")
    await act(async () => request.reject(new ApiError("missing", 404)))
    await until(() => current.routeLifecycle === "terminal-error")
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("does not overwrite a server eject with the denied channel's server root", async () => {
    const owner = getCommunityDbRegistry(client)!
    owner.runtime.ws.actions.revokeServerAccess("server-1")
    client.getQueryCache().build(client, {
      queryKey: channelMetadataOptions(client, "server-1", "post-1").queryKey,
    }).setState({ error: new ApiError("denied", 403), status: "error", fetchStatus: "idle" })
    expect(runAuthoritativeServerEject({
      serverId: "server-1", servers: [], isSuccess: true, isFetching: false,
      consumeVoluntaryLeave: () => false, clearLastChannel: vi.fn(),
      toast: mocks.toast, replace: mocks.replace,
    })).toBe(true)
    await mount()
    await until(() => current.routeLifecycle === "terminal-error")

    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me")
    expect(owner.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(true)
    expect(current.metadataError).toBe(false)
  })

  it.each([0, 500])("keeps a verified thread ready through disconnect, failed %s revalidation, and recovery", async (status) => {
    mocks.apiFetch.mockResolvedValue(payload())
    await mount()
    await until(() => current.routeHydrated)
    await act(async () => { getCommunityDbRegistry(client)!.runtime.ws.actions.markAccessDisconnected() })
    mocks.apiFetch.mockRejectedValue(new ApiError("offline", status))
    await act(async () => {
      getCommunityDbRegistry(client)!.runtime.ws.actions.markAccessConnected()
      await reconcileCommunityWsReconnect(client, 60_000)
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(client.getQueryState(channelMetadataOptions(client, "server-1", "post-1").queryKey)?.status).toBe("error")
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/channels/post-1/messages?entry=1&window=tail&includeRefs=1", expect.anything())
    expect(current.routeLifecycle).toBe("ready")
    expect(current.currentChannelMeta?.id).toBe("post-1")
    expect(current.metadataError).toBe(false)
    mocks.apiFetch.mockResolvedValue(payload())
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000) })
    expect(current.routeLifecycle).toBe("ready")
    expect(client.getQueryState(channelMetadataOptions(client, "server-1", "post-1").queryKey)?.status).toBe("success")
  })

  it.each([401, 403, 404])("does not retain a trusted route after authoritative %s", async (status) => {
    mocks.apiFetch.mockResolvedValue(payload())
    await mount()
    await until(() => current.routeHydrated)
    await act(async () => { getCommunityDbRegistry(client)!.runtime.ws.actions.markAccessDisconnected() })
    mocks.apiFetch.mockRejectedValue(new ApiError("denied", status))
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000) })
    await until(() => current.routeLifecycle === "terminal-error")
    expect(current.metadataError).toBe(false)
    if (status !== 401) {
      expect(getCommunityDbRegistry(client)!.runtime.ui.get().currentChannelId).toBeNull()
      expect(mocks.replace).toHaveBeenCalledWith("/c/channels/server-1")
    }
  })

  it("does not redirect a new URL after the old target is authoritatively revoked", async () => {
    mocks.apiFetch.mockResolvedValue(payload())
    await mount()
    await until(() => current.routeHydrated)
    mocks.pathname = "/c/channels/server-1/parent-1"
    mocks.apiFetch.mockRejectedValue(new ApiError("denied", 403))
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000) })
    await until(() => current.routeLifecycle === "terminal-error")
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("rejects obsolete cache fields and keeps a valid local archive tag pending without purging or revoking access", async () => {
    const owner = getCommunityDbRegistry(client)!
    const legacy = { ...payload().channel, archived: true, tags: ["archived"], muted: false, unread: false, pending: false }
    await expect(async () => writeCommunityCollectionRows(owner, "channels", [legacy], row => row.id)).rejects.toThrow()
    expect(owner.collections.channels.size).toBe(0)
    await writeCommunityCollectionRows(owner, "channels", [{ ...payload().channel, tags: ["archived"], muted: false, pending: false }], row => row.id)
    await writeCommunityCollectionRows(owner, "messages", [messageResourceFixture({ id: "reply-1", channelId: "post-1", content: "kept" })], row => row.id)
    const held = deferred()
    mocks.apiFetch.mockReturnValue(held.promise)
    await mount()
    await until(() => mocks.apiFetch.mock.calls.length > 0)
    expect(current.routeLifecycle).toBe("pending")
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(owner.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(false)
    expect(owner.collections.messages.get("reply-1")?.content).toBe("kept")
    await act(async () => held.resolve(payload()))
    await until(() => current.routeHydrated)
    expect(owner.collections.channels.get("post-1")?.archived).toBe(false)
    expect(owner.collections.channels.get("post-1")?.tags).toEqual(["archived"])
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(owner.collections.messages.get("reply-1")?.content).toBe("kept")
  })

  it("does not retain a trusted route after an archived metadata response", async () => {
    mocks.apiFetch.mockResolvedValue(payload())
    await mount()
    await until(() => current.routeHydrated)
    mocks.apiFetch.mockRejectedValue(new ApiError("channel is archived", 403))
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000) })
    await until(() => !current.routeHydrated)
    expect(current.routeLifecycle).not.toBe("ready")
    expect(mocks.replace).toHaveBeenCalledOnce()
    expect(getCommunityDbRegistry(client)!.runtime.ws.actions.isChannelAccessRevoked("post-1", "server-1")).toBe(true)
  })

  it("requires fresh metadata after reauthorization and can exit again on a later denial", async () => {
    const metadataPath = "/api/community/channels/post-1/messages?entry=1&window=tail&includeRefs=1"
    const metadataCalls = () => mocks.apiFetch.mock.calls.filter(([path]) => path === metadataPath).length
    let readMetadata: () => Promise<unknown> = async () => payload()
    mocks.apiFetch.mockImplementation((path: string) => path === metadataPath ? readMetadata() : Promise.resolve({ id: "viewer-1", name: "Viewer", discriminator: "0001", avatar: "V", avatarVersion: 0 }))
    await mount()
    await until(() => current.routeHydrated)
    readMetadata = async () => { throw new ApiError("denied", 403) }
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000, { viewerUserId: "viewer-1" }) })
    await until(() => current.routeLifecycle === "terminal-error")
    const deniedCalls = metadataCalls()
    const profileCalls = mocks.apiFetch.mock.calls.filter(([path]) => path === "/api/community/users/viewer-1/profile").length
    expect(mocks.replace).toHaveBeenCalledTimes(1)
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000, { viewerUserId: "viewer-1" }) })
    expect(metadataCalls()).toBe(deniedCalls)
    expect(mocks.apiFetch.mock.calls.filter(([path]) => path === "/api/community/users/viewer-1/profile").length).toBeGreaterThan(profileCalls)
    const fresh = deferred()
    readMetadata = () => fresh.promise
    expect(getCommunityDbRegistry(client)!.runtime.ui.get().currentChannelId).toBeNull()
    await act(async () => {
      const runtime = getCommunityDbRegistry(client)!.runtime
      runtime.ui.actions.setCurrentChannelId("post-1")
      runtime.ws.actions.rememberChannelAccess("server-1", "post-1", "parent-1")
    })
    await until(() => metadataCalls() > deniedCalls)
    expect(current.routeLifecycle).not.toBe("ready")
    await act(async () => { fresh.resolve(payload()) })
    await until(() => current.routeLifecycle === "ready")
    readMetadata = async () => { throw new ApiError("denied again", 403) }
    await act(async () => { await reconcileCommunityWsReconnect(client, 60_000, { viewerUserId: "viewer-1" }) })
    await until(() => current.routeLifecycle === "terminal-error")
    expect(mocks.replace).toHaveBeenCalledTimes(2)
  })

  it("does not let an old route retry completion clear the new route retry", async () => {
    mocks.apiFetch.mockRejectedValue(new ApiError("offline", 0))
    await mount()
    await until(() => current.metadataError)
    const oldRetry = deferred()
    mocks.apiFetch.mockReturnValueOnce(oldRetry.promise)
    let oldRequest!: Promise<unknown>
    await act(async () => { oldRequest = current.retryMetadata() })
    renderer!.rerender(tree({ channelId: "post-2" }))
    await until(() => current.metadataError)
    expect(current.retryingMetadata).toBe(false)
    const newRetry = deferred()
    mocks.apiFetch.mockReturnValueOnce(newRetry.promise)
    let newRequest!: Promise<unknown>
    await act(async () => { newRequest = current.retryMetadata() })
    await until(() => current.retryingMetadata)
    await act(async () => { oldRetry.resolve(payload()); await oldRequest })
    expect(current.retryingMetadata).toBe(true)
    expect(current.metadataError).toBe(true)
    expect(getCommunityDbRegistry(client)!.collections.channels.get("post-1") ?? null).toBeNull()
    await act(async () => { newRetry.resolve(payload("post-2")); await newRequest })
    await until(() => current.routeHydrated)
    expect(current.currentChannelMeta?.id).toBe("post-2")
    expect(current.retryingMetadata).toBe(false)
  })

  it.each(["account", "epoch"])("does not let an old retry qualify the new %s scope", async change => {
    mocks.apiFetch.mockRejectedValue(new ApiError("unavailable", 500))
    await mount()
    await until(() => current.metadataError)
    const old = deferred()
    mocks.apiFetch.mockReturnValue(old.promise)
    let request!: Promise<unknown>
    await act(async () => { request = current.retryMetadata() })
    await until(() => current.retryingMetadata)
    const fresh = deferred()
    mocks.apiFetch.mockReturnValue(fresh.promise)
    await act(async () => {
      const runtime = getCommunityDbRegistry(client)!.runtime
      if (change === "account") runtime.ws.actions.activateProfileAccount("viewer-2")
      else runtime.ws.setState(state => ({ ...state, accessEpoch: state.accessEpoch + 1 }))
    })
    await until(() => !current.metadataError)
    await act(async () => { old.resolve(payload()); await request })
    expect(current.routeHydrated).toBe(false)
    expect(current.metadataError).toBe(false)
    if (change === "epoch") {
      await act(async () => fresh.resolve(payload()))
      await until(() => current.routeHydrated)
    }
  })
})

function forumPost(archived: boolean, canSend = true) {
  const base = payload()
  const parent = { ...base.parent, type: "forum" as const }
  const reply = messageResourceFixture({ id: "reply-1", channelId: "post-1", content: "Archive history" })
  const opener = messageResourceFixture({ id: "opener-1", channelId: parent.id,
    thread: { id: base.channelId, name: "post", messageCount: 1, tags: archived ? ["archived"] : [] } })
  return { ...base, channel: { ...base.channel, archived }, parent, opener, access: { ...base.access, canSend },
    profiles: messageProfilesFixture([opener, reply]), messages: [reply], page: { ...base.page, latestSeq: 1 } }
}

describe("verified archived forum route", () => {
  it.each([true, false])("waits for server verification before displaying cached history with canSend=%s", async canSend => {
    const owner = getCommunityDbRegistry(client)!
    const entry = forumPost(true, canSend)
    await writeCommunityCollectionRows(owner, "channels", [canonicalChannelRow(entry.parent), canonicalChannelRow({ ...entry.channel, tags: ["archived"] })], row => row.id)
    const request = deferred()
    mocks.apiFetch.mockReturnValue(request.promise)
    await mount()
    await until(() => mocks.apiFetch.mock.calls.length > 0)
    expect(current.routeLifecycle).toBe("pending")
    expect(mocks.replace).not.toHaveBeenCalled()
    await act(async () => request.resolve(entry))
    await until(() => current.windowReady && current.routeHydrated)
    expect(current.archivedPostCanSend).toBe(canSend)
    expect(current.isForumPostChild).toBe(true)
    expect(owner.collections.messages.get("reply-1")?.content).toBe("Archive history")
    expect(owner.collections.channels.get("post-1")?.archived).toBe(true)
    expect(mocks.replace).not.toHaveBeenCalled()
    await act(async () => retireCommunityChannelReading(owner, "parent-1", { reason: "read-denied", serverId: "server-1" }))
    await until(() => !current.routeHydrated)
    expect(current.windowReady).toBe(false)
    expect(mocks.replace).toHaveBeenCalledOnce()
  })

  it.each(["write", "read", "none", "admins_only"] as const)("rechecks an inactive archived post on immediate reopen after a change to %s", async permission => {
    const owner = getCommunityDbRegistry(client)!
    const original = forumPost(true, permission !== "write")
    const parent = { ...forumConversationEntryFixture("parent-1", "server-1", true), viewerId: "viewer-1" }
    const held = deferred()
    let changed = false
    let requests = 0
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (url.includes("/parent-1/messages?")) {
        if (changed && permission === "none") throw new ApiError("denied", 404)
        return parent
      }
      if (!url.includes("/post-1/messages?")) throw new Error(url)
      requests++
      return changed ? held.promise : original
    })
    const navigate = (channelId: string, onFrame?: (model: typeof current) => void) => {
      mocks.pathname = "/c/channels/server-1/" + channelId
      window.history.replaceState(null, "", mocks.pathname)
      renderer!.rerender(tree({ channelId, onFrame }))
    }
    const other = communityKeys.conversationEntry("other-post")
    const ordinary = communityKeys.conversationEntry("ordinary")
    const taggedForum = communityKeys.conversationEntry("parent-1", { serverId: "server-1", tag: "bug" })
    await writeCommunityCollectionRows(owner, "channels", [
      canonicalChannelRow({ ...original.channel, id: "ordinary", archived: false, parentMessageId: "ordinary-opener" }),
      canonicalChannelRow({ ...original.parent, id: "other-forum" }),
      canonicalChannelRow({ ...original.channel, id: "other-post", parentChannelId: "other-forum" }),
    ], row => row.id)
    client.setQueryData(other, { channelId: "other-post" })
    client.setQueryData(ordinary, { channelId: "ordinary" })
    client.setQueryData(taggedForum, { channelId: "parent-1", tag: "bug" })
    await mount()
    for (let i = 0; i < 2; i++) {
      if (i) navigate("post-1")
      await until(() => current.routeHydrated && current.windowReady && current.archivedPostCanSend === original.access.canSend)
      navigate("parent-1")
      await until(() => current.isForum && current.routeHydrated)
    }
    const postKeys = communityKeys.conversationEntries("post-1")
    expect(client.getQueryCache().findAll({ queryKey: postKeys, type: "inactive" }).some(query => query.state.data)).toBe(true)
    const before = requests
    changed = true
    await act(async () => dispatchCommunityWsEvent(permission === "admins_only" ? {
      type: "community:channel.update", serverId: "server-1", channelId: "parent-1", changes: { postingPolicy: permission },
    } : {
      type: "community:channel.permission.change", serverId: "server-1", channelId: "parent-1", userId: "viewer-1", permission,
    }, {
      queryClient: client, communityStore: owner.runtime.ui, wsStore: owner.runtime.ws, sub: {}, deliveryMode: "single",
      viewerUserIdRef: { current: "viewer-1" }, matchesFocus: () => true,
    }))
    expect(client.getQueryState(other)).toMatchObject({ isInvalidated: false, data: { channelId: "other-post" } })
    expect(client.getQueryState(ordinary)).toBeUndefined()
    expect(client.getQueryState(taggedForum)).toBeUndefined()
    expect(requests).toBe(before)
    const frames: Array<typeof current> = []
    navigate("post-1", model => frames.push(model))
    await until(() => frames.length > 0 && requests > before)
    expect(frames.some(frame => frame.routeHydrated || frame.archivedPostCanSend)).toBe(false)
    if (permission === "none") {
      await act(async () => held.reject(new ApiError("denied", 404)))
      await until(() => current.routeLifecycle === "terminal-error")
      expect(frames.some(frame => frame.routeHydrated || frame.archivedPostCanSend)).toBe(false)
      expect(current.windowReady).toBe(false)
    } else {
      const fresh = forumPost(true, permission === "write")
      await act(async () => held.resolve(permission === "admins_only"
        ? { ...fresh, parent: { ...fresh.parent, postingPolicy: permission } } : fresh))
      await until(() => current.routeHydrated && current.windowReady && current.archivedPostCanSend === (permission === "write"))
      expect(mocks.replace).not.toHaveBeenCalled()
    }
  })

  it("refreshes a focused archived post when the viewer changes from read to write and then loses access", async () => {
    const owner = getCommunityDbRegistry(client)!
    const context = {
      queryClient: client, communityStore: owner.runtime.ui, wsStore: owner.runtime.ws, sub: {}, deliveryMode: "single" as const,
      viewerUserIdRef: { current: "viewer-1" }, matchesFocus: () => true,
    }
    const change = (permission: "write" | "none") => dispatchCommunityWsEvent({
      type: "community:channel.permission.change", serverId: "server-1", channelId: "parent-1", userId: "viewer-1", permission,
    }, context)
    let canSend = false
    mocks.apiFetch.mockImplementation(async (url: string) => url.includes("/parent-1/messages?")
      ? { ...forumConversationEntryFixture("parent-1", "server-1", true), viewerId: "viewer-1" }
      : forumPost(true, canSend))
    await mount()
    await until(() => current.routeHydrated && current.archivedPostCanSend === false)
    canSend = true
    await act(async () => change("write"))
    await until(() => current.routeHydrated && current.archivedPostCanSend === true)
    mocks.apiFetch.mockRejectedValue(new ApiError("not found", 404))
    await act(async () => change("none"))
    await until(() => !current.routeHydrated)
    expect(current.windowReady).toBe(false)
    expect(mocks.replace).toHaveBeenCalledOnce()

    // Restoring access (none -> read/write) invalidates server, sidebar, forum post counts, and ref directory, and lifts revoked scopes.
    client.setQueryData(communityKeys.server("server-1"), { id: "server-1" })
    client.setQueryData(communityKeys.forumSidebarThreads("server-1"), { threads: [] })
    client.setQueryData(communityKeys.forumPostCounts("server-1"), { counts: {} })
    client.setQueryData(communityKeys.channelRefDirectory(), { servers: [] })
    expect(owner.runtime.ws.actions.isChannelAccessRevoked("parent-1", "server-1")).toBe(true)
    mocks.apiFetch.mockImplementation(async (url: string) => url.includes("/parent-1/messages?")
      ? { ...forumConversationEntryFixture("parent-1", "server-1", true), viewerId: "viewer-1" }
      : forumPost(true, true))
    await act(async () => change("write"))
    await vi.waitFor(() => {
      expect(owner.runtime.ws.actions.isChannelAccessRevoked("parent-1", "server-1")).toBe(false)
      expect(client.getQueryState(communityKeys.server("server-1"))?.isInvalidated).toBe(true)
      expect(client.getQueryState(communityKeys.forumSidebarThreads("server-1"))?.isInvalidated).toBe(true)
      expect(client.getQueryState(communityKeys.forumPostCounts("server-1"))?.isInvalidated).toBe(true)
      expect(client.getQueryState(communityKeys.channelRefDirectory())?.isInvalidated).toBe(true)
    })
  })

  it("rechecks a focused post on synchronized archive and keeps the forum reply accessible", async () => {
    const owner = getCommunityDbRegistry(client)!
    mocks.apiFetch.mockResolvedValue(forumPost(false))
    await mount()
    await until(() => current.routeHydrated && current.windowReady)
    const held = deferred()
    mocks.apiFetch.mockImplementation((url: string) => url.includes("/post-1/messages?") ? held.promise : Promise.reject(new ApiError("offline", 503)))
    await act(async () => dispatchCommunityWsEvent({
      type: "community:channel.child_update", parentChannelId: "parent-1", channelId: "post-1",
      changes: { archived: true, tags: ["archived"] },
    }, {
      queryClient: client, communityStore: owner.runtime.ui, wsStore: owner.runtime.ws, sub: {}, deliveryMode: "single",
      viewerUserIdRef: { current: "viewer-1" }, matchesFocus: () => true,
    }))
    await until(() => current.routeLifecycle === "pending")
    expect(mocks.replace).not.toHaveBeenCalled()
    await act(async () => held.resolve(forumPost(true)))
    await until(() => current.routeHydrated && current.windowReady)
    expect(current.archivedPostCanSend).toBe(true)
    expect(owner.collections.channels.get("post-1")?.archived).toBe(true)
    expect(owner.runtime.ui.get().currentChannelId).toBe("post-1")
    expect(mocks.replace).not.toHaveBeenCalled()
  })
})
