import { fullResourceBundleFixture, serverResourceFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { useLayoutEffect } from "react"
import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { communityKeys } from "@/lib/query-keys"
import { channelSchema } from "@/lib/community-db/schema"
import {
  commitCommunityChannelRoute,
  recentCommunityRoutesKey,
  recordRecentCommunityRoute,
} from "@/lib/community/navigation/last-community-route"
import { clearNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import { channelRefDirectoryQueryFn, useChannelRefDirectory, useCrossServerChannelRefCandidates } from "./use-channel-ref-directory"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: api }))
const directory = [{ id: "srv", name: "Studio", discriminator: "0001", channels: [{ id: "ch", name: "general", type: "text" as const }] }]
function directoryResponse(rows = directory) {
  return { directory: rows, resources: fullResourceBundleFixture("viewer",
    rows.map(server => serverResourceFixture({ id: server.id, name: server.name, discriminator: server.discriminator })),
    rows.flatMap(server => server.channels.map(channel => channelResourceFixture({ ...channel, serverId: server.id }))),
  ) }
}
const clients: QueryClient[] = []
function client() { const qc = new QueryClient({ defaultOptions: { queries: { retry: 2 } } }); clients.push(qc); return qc }
function wrapper(qc: QueryClient) { return function Owner({ children }: PropsWithChildren) { return createElement(CommunityTestProvider, { client: qc }, children) } }
function mount(qc = client(), enabled = true) { return renderHook(({ active }: { active: boolean }) => useChannelRefDirectory(active), { initialProps: { active: enabled }, wrapper: wrapper(qc) }) }
function deferred() { let resolve!: (value: ReturnType<typeof directoryResponse>) => void; const promise = new Promise<ReturnType<typeof directoryResponse>>((done) => { resolve = done }); return { promise, resolve } }
function seed(qc: QueryClient, channels = true) {
  qc.setQueryData(communityKeys.communityDbCollection("viewer", "servers"), [serverResourceFixture({ id: "srv", name: "Studio", discriminator: "0001", ownerId: "viewer" })])
  qc.setQueryData(communityKeys.communityDbCollection("viewer", "channels"), channels ? [channelSchema.parse({ ...channelResourceFixture({ id: "ch", serverId: "srv", name: "general" }), muted: false, tags: [], pending: false })] : [])
}
beforeEach(() => {
  api.mockReset()
  clearNavigationMemory(recentCommunityRoutesKey("viewer"))
  clearNavigationMemory(recentCommunityRoutesKey("account-a"))
  clearNavigationMemory(recentCommunityRoutesKey("account-b"))
})
beforeEach(() => () => { act(() => { clients.splice(0).forEach((qc) => qc.clear()) }) })
describe("native canonical channel directory", () => {
  it("keeps the request lease fetcher callable for a later invalidation", async () => {
    const held = deferred()
    api.mockReturnValueOnce(held.promise).mockResolvedValue(directoryResponse())
    const qc = client(), view = mount(qc)
    await waitFor(() => expect(api).toHaveBeenCalledOnce())
    const query = qc.getQueryCache().find({ queryKey: communityKeys.channelRefDirectory(), exact: true })!
    expect(query.observers.every(observer => typeof observer.options.queryFn === "function")).toBe(true)
    await act(async () => held.resolve(directoryResponse()))
    await waitFor(() => expect(view.result.current.isResolved).toBe(true))
    await act(async () => { await qc.invalidateQueries({ queryKey: communityKeys.channelRefDirectory(), exact: true }) })
    expect(api).toHaveBeenCalledTimes(2)
    expect(view.result.current.isError).toBe(false)
    view.unmount()
  })
  it("uses the qualified lightweight API helper", async () => {
    api.mockResolvedValue(directoryResponse()); const options = { authenticationAccount: "viewer" }
    await expect(channelRefDirectoryQueryFn(options)).resolves.toEqual(directoryResponse())
    expect(api).toHaveBeenCalledWith("/api/community/users/me/channel-directory", options)
  })
  it("stays dormant until enabled then publishes DB rows and transport IDs", async () => {
    const held = deferred(); api.mockReturnValue(held.promise); const qc = client(), view = mount(qc, false)
    expect(api).not.toHaveBeenCalled(); expect(view.result.current).toMatchObject({ directory: [], isResolved: false, isLoading: false })
    view.rerender({ active: true }); await waitFor(() => expect(api).toHaveBeenCalledOnce())
    expect(view.result.current.isLoading).toBe(true)
    await act(async () => held.resolve(directoryResponse())); await waitFor(() => expect(view.result.current.directory).toEqual(directory))
    expect(qc.getQueryData(communityKeys.channelRefDirectory())).toEqual(["srv"])
  })
  it("treats a successful empty response as resolved", async () => {
    api.mockResolvedValue(directoryResponse([])); const view = mount()
    await waitFor(() => expect(view.result.current).toMatchObject({ directory: [], isResolved: true, isLoading: false, isError: false }))
  })
  it("does not retry ordinary failure and refetches once on demand", async () => {
    api.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(directoryResponse()); const view = mount()
    await waitFor(() => expect(view.result.current.isError).toBe(true)); expect(api).toHaveBeenCalledOnce()
    await act(async () => { await view.result.current.refetch() }); await waitFor(() => expect(view.result.current.directory).toEqual(directory)); expect(api).toHaveBeenCalledTimes(2)
  })
  it("reads warm canonical facts and native transport IDs without another fetch", async () => {
    const qc = client(); seed(qc); qc.setQueryData(communityKeys.channelRefDirectory(), ["srv"]); const view = mount(qc, false)
    await waitFor(() => expect(view.result.current.directory).toEqual(directory)); view.rerender({ active: true }); expect(api).not.toHaveBeenCalled()
  })
  it("keeps the native account read alive after popup unmount and releases its observer after settlement", async () => {
    const held = deferred(); api.mockReturnValue(held.promise); const qc = client()
    let result!: ReturnType<typeof useChannelRefDirectory>
    function Popup() { const value = useChannelRefDirectory(); useLayoutEffect(() => { result = value }); return null }
    const tree = (show: boolean) => createElement(CommunityTestProvider, { client: qc }, show ? createElement(Popup) : null)
    const view = render(tree(true)); await waitFor(() => expect(api).toHaveBeenCalledOnce())
    const signal = api.mock.calls[0][1].signal as AbortSignal
    view.rerender(tree(false)); expect(signal.aborted).toBe(false)
    expect(qc.getQueryCache().find({ queryKey: communityKeys.channelRefDirectory() })!.getObserversCount()).toBe(1)
    await act(async () => held.resolve(directoryResponse())); await waitFor(() => expect(qc.getQueryData(communityKeys.channelRefDirectory())).toEqual(["srv"]))
    expect(qc.getQueryCache().find({ queryKey: communityKeys.channelRefDirectory() })!.getObserversCount()).toBe(0)
    view.rerender(tree(true)); await waitFor(() => expect(result.directory).toEqual(directory)); expect(api).toHaveBeenCalledOnce()
  })
  it("resolves from canonical channels while the transport is dormant", async () => {
    const qc = client(); seed(qc); const view = mount(qc, false)
    await waitFor(() => expect(view.result.current).toMatchObject({ directory, isResolved: true, isLoading: false })); expect(api).not.toHaveBeenCalled()
  })
  it("keeps a server without channels unresolved while HTTP is held", async () => {
    api.mockReturnValue(new Promise(() => {})); const qc = client(); seed(qc, false); const view = mount(qc)
    await waitFor(() => expect(api).toHaveBeenCalledOnce()); expect(view.result.current).toMatchObject({ directory: [], isResolved: false, isLoading: true })
  })
  it("keeps an invalidated empty success pending during its native refresh", async () => {
    api.mockReturnValue(new Promise(() => {})); const qc = client(); qc.setQueryData(communityKeys.channelRefDirectory(), [])
    await qc.invalidateQueries({ queryKey: communityKeys.channelRefDirectory(), refetchType: "none" }); const view = mount(qc)
    await waitFor(() => expect(api).toHaveBeenCalledOnce()); expect(view.result.current).toMatchObject({ directory: [], isResolved: false, isLoading: true })
  })
  it("preserves canonical rows through ordinary background failure", async () => {
    const qc = client(); seed(qc); qc.setQueryData(communityKeys.channelRefDirectory(), ["srv"]); api.mockRejectedValue(new Error("background failed")); const view = mount(qc)
    await waitFor(() => expect(view.result.current.directory).toEqual(directory)); await act(async () => { await view.result.current.refetch() })
    expect(view.result.current).toMatchObject({ directory, isResolved: true, isError: false }); expect(api).toHaveBeenCalledOnce()
  })
  it("does not import a manually written old transport DTO into canonical facts", async () => {
    const qc = client(); qc.setQueryData(communityKeys.channelRefDirectory(), directory); const view = mount(qc, false)
    await act(async () => { await Promise.resolve() }); expect(view.result.current.directory).toEqual([]); expect(api).not.toHaveBeenCalled()
  })
  it("cancels the native warm request when the actual original owner leaves", async () => {
    const held = deferred(); api.mockReturnValue(held.promise); const qc = client(), view = mount(qc)
    await waitFor(() => expect(api).toHaveBeenCalledOnce()); const signal = api.mock.calls[0][1].signal as AbortSignal
    view.unmount(); qc.clear(); expect(signal.aborted).toBe(true)
    await act(async () => held.resolve(directoryResponse())); expect(qc.getQueryData(communityKeys.channelRefDirectory())).toBeUndefined()
  })
  it("transitions cross-server channel-ref candidates from error to loading during in-flight retry and then ready", async () => {
    const held = deferred()
    api.mockRejectedValueOnce(new Error("unavailable")).mockReturnValueOnce(held.promise)
    const qc = client()
    const view = renderHook(() => useCrossServerChannelRefCandidates(), {
      wrapper: ({ children }) => createElement(CommunityTestProvider, { client: qc }, children),
    })
    act(() => { view.result.current.onChannelRefIntent() })
    await waitFor(() => expect(view.result.current.channelRefCandidateSource).toMatchObject({ loading: false, failed: true }))
    act(() => { view.result.current.channelRefCandidateSource.retry?.() })
    await waitFor(() => expect(view.result.current.channelRefCandidateSource).toMatchObject({ loading: true, failed: false }))
    await act(async () => held.resolve(directoryResponse()))
    await waitFor(() => expect(view.result.current.channelRefCandidateSource).toMatchObject({ loading: false, failed: false }))
    expect(view.result.current.channelRefCandidates).toHaveLength(1)
    view.unmount()
  })

  it("orders cross-server DM / candidates by recent visits and updates reactively without extra fetches", async () => {
    const qc = client()
    const makeChannel = (
      id: string,
      serverId: string,
      name: string,
      position: number,
      extra?: { type?: "text" | "forum" | "thread"; parentChannelId?: string },
    ) => channelSchema.parse({
      ...channelResourceFixture({ id, serverId, name, position, ...extra }),
      muted: false,
      tags: [],
      pending: false,
    })
    qc.setQueryData(communityKeys.communityDbCollection("viewer", "servers"), [
      serverResourceFixture({ id: "s1", name: "Alpha", discriminator: "1001", ownerId: "viewer" }),
      serverResourceFixture({ id: "s2", name: "Beta", discriminator: "2002", ownerId: "viewer" }),
    ])
    qc.setQueryData(communityKeys.communityDbCollection("viewer", "channels"), [
      makeChannel("c1", "s1", "general", 0),
      makeChannel("c2", "s1", "design", 1),
      makeChannel("c3", "s2", "ops", 0),
      makeChannel("c4", "s2", "releases", 1),
    ])

    recordRecentCommunityRoute("viewer", "/c/me/dm_1")
    recordRecentCommunityRoute("viewer", "/c/channels/s2/c4")
    recordRecentCommunityRoute("viewer", "/c/me/bots")

    const view = renderHook(() => useCrossServerChannelRefCandidates(), {
      wrapper: ({ children }) => createElement(CommunityTestProvider, { client: qc }, children),
    })

    await waitFor(() => expect(view.result.current.channelRefCandidates.map((c) => c.id)).toEqual([
      "c4",
      "c3",
      "c1",
      "c2",
    ]))
    expect(api).not.toHaveBeenCalled()

    act(() => {
      commitCommunityChannelRoute("viewer", "s1", "c2")
    })
    await waitFor(() => expect(view.result.current.channelRefCandidates.map((c) => c.id)).toEqual([
      "c2",
      "c4",
      "c1",
      "c3",
    ]))
    expect(api).not.toHaveBeenCalled()
    view.unmount()
  })

  it("credits the parent channel when a user recently visited a child thread or forum post", async () => {
    const qc = client()
    const makeChannel = (
      id: string,
      serverId: string,
      name: string,
      extra?: { type?: "text" | "forum" | "thread"; parentChannelId?: string },
    ) => channelSchema.parse({
      ...channelResourceFixture({ id, serverId, name, position: 0, ...extra }),
      muted: false,
      tags: [],
      pending: false,
    })
    qc.setQueryData(communityKeys.communityDbCollection("viewer", "servers"), [
      serverResourceFixture({ id: "s1", name: "Alpha", discriminator: "1001", ownerId: "viewer" }),
      serverResourceFixture({ id: "s2", name: "Beta", discriminator: "2002", ownerId: "viewer" }),
    ])
    qc.setQueryData(communityKeys.communityDbCollection("viewer", "channels"), [
      makeChannel("c1", "s1", "general"),
      makeChannel("c2", "s2", "forum-ideas", { type: "forum" }),
      makeChannel("t1", "s2", "post-1", { type: "thread", parentChannelId: "c2" }),
    ])

    recordRecentCommunityRoute("viewer", "/c/channels/s1/c1")
    recordRecentCommunityRoute("viewer", "/c/channels/s2/t1")

    const view = renderHook(() => useCrossServerChannelRefCandidates(), {
      wrapper: ({ children }) => createElement(CommunityTestProvider, { client: qc }, children),
    })

    await waitFor(() => expect(view.result.current.channelRefCandidates.map((c) => c.id)).toEqual([
      "c2",
      "c1",
    ]))
    view.unmount()
  })

  it("isolates recent-visit ordering per account and handles SSR without a registry", async () => {
    const qcA = client()
    const qcB = client()
    const seedAccount = (qc: QueryClient, accountId: string) => {
      qc.setQueryData(communityKeys.communityDbCollection(accountId, "servers"), [
        serverResourceFixture({ id: "s1", name: "Alpha", discriminator: "1001", ownerId: accountId }),
        serverResourceFixture({ id: "s2", name: "Beta", discriminator: "2002", ownerId: accountId }),
      ])
      qc.setQueryData(communityKeys.communityDbCollection(accountId, "channels"), [
        channelSchema.parse({
          ...channelResourceFixture({ id: "c1", serverId: "s1", name: "general", position: 0 }),
          muted: false,
          tags: [],
          pending: false,
        }),
        channelSchema.parse({
          ...channelResourceFixture({ id: "c2", serverId: "s2", name: "ops", position: 0 }),
          muted: false,
          tags: [],
          pending: false,
        }),
      ])
    }
    seedAccount(qcA, "account-a")
    seedAccount(qcB, "account-b")
    recordRecentCommunityRoute("account-a", "/c/channels/s2/c2")

    const viewA = renderHook(() => useCrossServerChannelRefCandidates(), {
      wrapper: ({ children }) => createElement(
        CommunityTestProvider,
        { client: qcA, userId: "account-a" },
        children,
      ),
    })
    const viewB = renderHook(() => useCrossServerChannelRefCandidates(), {
      wrapper: ({ children }) => createElement(
        CommunityTestProvider,
        { client: qcB, userId: "account-b" },
        children,
      ),
    })

    await waitFor(() => expect(viewA.result.current.channelRefCandidates.map((c) => c.id)).toEqual(["c2", "c1"]))
    await waitFor(() => expect(viewB.result.current.channelRefCandidates.map((c) => c.id)).toEqual(["c1", "c2"]))
    viewA.unmount()
    viewB.unmount()

    const ssrClient = client()
    function SsrProbe() {
      const { channelRefCandidates } = useCrossServerChannelRefCandidates()
      return createElement("span", null, String(channelRefCandidates.length))
    }
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: ssrClient }, createElement(SsrProbe)),
    )
    expect(html).toBe("<span>0</span>")
  })
})
