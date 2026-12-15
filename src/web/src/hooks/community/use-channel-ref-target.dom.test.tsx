import { createElement, type PropsWithChildren } from "react"
import { QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { canonicalChannelRow, canonicalServerRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionChanges, writeCommunityCollectionRows } from "@/lib/community-db/write"
import { channelResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { QueryClient } from "@tanstack/react-query"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { useChannelRefTarget } from "./use-channel-ref-target"
import { runCommunityWsProjectionTransaction } from "@/lib/community/ws/projection-transaction"
import { invalidateChannelRefTargets } from "@/lib/community/ws/invalidation-projections"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: (...args: unknown[]) => load(...args) }))
afterEach(() => load.mockReset())
const target = { server: { id: "server", name: "Studio" }, channel: { id: "child", name: "Thread", parentChannelId: "parent" } }
async function setup() {
  const owner = await createCommunityQueryOwner()
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, createElement(CommunityDbProvider, { registry: owner.registry }, children))
  return { ...owner, wrapper }
}

it("shares a canonical target across message seqs without another request when it becomes known", async () => {
  const owner = await setup()
  load.mockResolvedValue({ target })
  const view = renderHook(() => [useChannelRefTarget("/studio#0042/general#1"), useChannelRefTarget("/studio#0042/general#2")], { wrapper: owner.wrapper })
  await waitFor(() => expect(view.result.current.map(row => row.state)).toEqual(["ready", "ready"]))
  expect(view.result.current.map(row => row.messageSeq)).toEqual([1, 2])
  expect(load).toHaveBeenCalledTimes(1)
})

it("keeps known targets qualified through unrelated channel and server changes", async () => {
  const owner = await setup()
  load.mockResolvedValue({ target })
  const view = renderHook(() => useChannelRefTarget("/studio#0042/general#1"), { wrapper: owner.wrapper })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  await act(async () => {
    for (let i = 0; i < 200; i++) owner.runtime.ws.actions.beginChannelMembershipChange("other", `unrelated-${i}`)
    owner.runtime.ws.actions.revokeServerAccess("other")
    runCommunityWsProjectionTransaction(owner.client, projection => invalidateChannelRefTargets(projection, { serverId: "other", channelId: "unrelated-0" }))
  })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  expect(view.result.current.currentTarget()).toEqual(target)
  expect(load).toHaveBeenCalledTimes(1)
})

it("blocks parent revocation immediately and requalifies after the existing owner restores access", async () => {
  const owner = await setup()
  load.mockResolvedValue({ target })
  const view = renderHook(() => useChannelRefTarget("/studio#0042/general#1"), { wrapper: owner.wrapper })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  const previousClick = view.result.current.currentTarget
  await act(async () => {
    owner.runtime.ws.actions.revokeChannelAccess("server", "parent")
    expect(previousClick()).toBeNull()
  })
  await waitFor(() => expect(view.result.current.state).toBe("forbidden"))
  await act(async () => { owner.runtime.ws.actions.rememberChannelAccess("server", "child", "parent") })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  expect(load.mock.calls.length).toBeGreaterThan(1)
})

it("restarts an unknown target conservatively and rejects the older response", async () => {
  const owner = await setup()
  let release!: (data: { target: typeof target }) => void
  const held = new Promise<{ target: typeof target }>(resolve => { release = resolve })
  load.mockReturnValueOnce(held).mockResolvedValue({ target })
  const view = renderHook(() => useChannelRefTarget("/studio#0042/general#1"), { wrapper: owner.wrapper })
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
  await act(async () => { owner.runtime.ws.actions.beginChannelMembershipChange("other", "unknown-dependency") })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  expect(load).toHaveBeenCalledTimes(2)
  await act(async () => { release({ target: { ...target, channel: { ...target.channel, id: "late" } } }); await Promise.resolve() })
  expect(view.result.current.target).toEqual(target)
  expect(view.result.current.currentTarget()).toEqual(target)
})


it("contains cancellation failure, rejects the old target click and recovers through the original Query retry", async () => {
  const owner = await setup()
  load.mockResolvedValue({ target })
  const view = renderHook(() => useChannelRefTarget("/studio#0042/general#1"), { wrapper: owner.wrapper })
  await waitFor(() => expect(view.result.current.state).toBe("ready"))
  const previousClick = view.result.current.currentTarget
  const failure = new Error("native reference cancellation failed")
  const cancel = vi.spyOn(owner.client, "cancelQueries").mockRejectedValueOnce(failure)
  const invalidate = vi.spyOn(owner.client, "invalidateQueries")
  try {
    await act(async () => { owner.runtime.ws.actions.beginChannelMembershipChange("server", "child") })
    await waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    await expect(cancel.mock.results[0]!.value).rejects.toBe(failure)
    expect(invalidate).not.toHaveBeenCalled()
    expect(previousClick()).toBeNull()
    expect(view.result.current.target).toBeNull()
    expect(view.result.current.state).toBe("loading")
    expect(load).toHaveBeenCalledOnce()
    const queryKey = cancel.mock.calls[0]![0]!.queryKey!
    expect(queryKey).toBeDefined()
    const original = owner.client.getQueryCache().find({ queryKey, exact: true })
    expect(original).toBeDefined()
    await act(async () => { await view.result.current.retry() })
    await waitFor(() => expect(view.result.current.state).toBe("ready"))
    expect(view.result.current.currentTarget()).toEqual(target)
    expect(owner.client.getQueryCache().find({ queryKey, exact: true })).toBe(original)
    expect(load).toHaveBeenCalledTimes(2)
  } finally { cancel.mockRestore(); invalidate.mockRestore() }
})

it("shares 1 ChannelRefDbHub subscription across pills and wakes 0 pills on lastMessageAt-only updates", async () => {
  const owner = await setup()
  load.mockResolvedValue({ target })
  const chSubSpy = vi.spyOn(owner.registry.collections.channels, "subscribeChanges")
  let renders = 0
  const view = renderHook(() => {
    renders += 1
    return [
      useChannelRefTarget("/studio#0042/general#1"),
      useChannelRefTarget("/studio#0042/general#2"),
      useChannelRefTarget("/studio#0042/general#3"),
    ]
  }, { wrapper: owner.wrapper })
  try {
    await waitFor(() => expect(view.result.current.every((r) => r.state === "ready")).toBe(true))
    expect(chSubSpy).toHaveBeenCalledTimes(1)

    const rendersBefore = renders
    // Non-structural channel update (lastMessageAt / messageCount only) must NOT wake pills
    await act(async () => {
      const chKey = ["community", "db", owner.registry.scopeId, "channels"] as const
      const prev = owner.client.getQueryData<Array<Record<string, unknown>>>(chKey) ?? []
      if (prev.length > 0) {
        owner.client.setQueryData(chKey, prev.map((ch) => ({ ...ch, lastMessageAt: "2026-12-15T00:00:00.000Z" })))
      }
      await Promise.resolve()
    })
    expect(renders).toBe(rendersBefore)
  } finally {
    view.unmount()
    chSubSpy.mockRestore()
  }
})

it("prunes same-length add+delete ghosts and clears sig map on QueryCache removed event", async () => {
  const owner = await setup()
  const srvKey = ["community", "db", owner.registry.scopeId, "servers"] as const
  const chKey = ["community", "db", owner.registry.scopeId, "channels"] as const
  owner.client.setQueryData(srvKey, [{ id: "srv-1", name: "Studio", discriminator: "0042" }])
  const chA = { id: "ch-a", serverId: "srv-1", name: "alpha", type: "text", parentChannelId: null }
  const chB = { id: "ch-b", serverId: "srv-1", name: "beta", type: "text", parentChannelId: null }
  const chC = { id: "ch-c", serverId: "srv-1", name: "gamma", type: "text", parentChannelId: null }
  owner.client.setQueryData(chKey, [chA, chB])

  // Prevent network fallback from resolving ch-b when absent from community-db
  load.mockRejectedValue(new Error("offline"))
  const view = renderHook(() => useChannelRefTarget("/studio#0042/beta"), { wrapper: owner.wrapper })
  try {
    await waitFor(() => expect(view.result.current.target?.channel.id).toBe("ch-b"))

    // 1. Same-length add+delete ([chA, chB] -> [chA, chC]): ch-b removed & must NOT remain a ghost
    await act(async () => {
      owner.client.setQueryData(chKey, [chA, chC])
      await Promise.resolve()
    })
    await waitFor(() => expect(view.result.current.target).toBeNull())

    // Re-adding ch-b in another same-length swap ([chA, chC] -> [chA, chB]) MUST trigger notification (fails if ch-b was left as ghost!)
    await act(async () => {
      owner.client.setQueryData(chKey, [chA, chB])
      await Promise.resolve()
    })
    await waitFor(() => expect(view.result.current.target?.channel.id).toBe("ch-b"))

    // 2. QueryCache removed event must clear sig map and notify subscribers (exercised on pre-ready warm QueryCache)
    const warmClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const warmRegistry = createCommunityDbRegistry(warmClient, "viewer-p1-3-warm")
    const warmWrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: warmClient }, createElement(CommunityDbProvider, { registry: warmRegistry }, children))
    const warmSrvKey = ["community", "db", warmRegistry.scopeId, "servers"] as const
    const warmChKey = ["community", "db", warmRegistry.scopeId, "channels"] as const
    warmClient.setQueryData(warmSrvKey, [{ id: "srv-1", name: "Studio", discriminator: "0042" }])
    warmClient.setQueryData(warmChKey, [chA, chB])

    const warmView = renderHook(() => useChannelRefTarget("/studio#0042/beta"), { wrapper: warmWrapper })
    try {
      await waitFor(() => expect(warmView.result.current.target?.channel.id).toBe("ch-b"))
      await act(async () => {
        warmClient.removeQueries({ queryKey: warmChKey, exact: true })
        await Promise.resolve()
      })
      await waitFor(() => expect(warmView.result.current.target).toBeNull())

      // Re-populating identical [chA, chB] after removal MUST notify again (fails if sig map wasn't cleared on removed!)
      await act(async () => {
        warmClient.setQueryData(warmChKey, [chA, chB])
        await Promise.resolve()
      })
      await waitFor(() => expect(warmView.result.current.target?.channel.id).toBe("ch-b"))
    } finally {
      warmView.unmount()
      await warmRegistry.cleanup()
      warmClient.clear()
    }
  } finally {
    view.unmount()
  }
})

it("propagates real writeBatch rename/swap/delete on ready collections while ignoring lastMessageAt-only writes", async () => {
  const owner = await setup()
  load.mockRejectedValue(new Error("offline"))

  const srv = canonicalServerRow(serverResourceFixture({ id: "srv-live", name: "Studio", discriminator: "0042" }))
  const makeCh = (id: string, name: string, lastMessageAt = "2026-12-15T00:00:00.000Z") =>
    canonicalChannelRow(channelResourceFixture({ id, serverId: "srv-live", name, type: "text", lastMessageAt }))

  const chA = makeCh("ch-a", "alpha")
  const chB = makeCh("ch-b", "beta")
  const chC = makeCh("ch-c", "gamma")

  await act(async () => {
    await writeCommunityCollectionRows(owner.registry, "servers", [srv], (r) => r.id)
    await writeCommunityCollectionRows(owner.registry, "channels", [chA, chB], (r) => r.id)
  })

  let renders = 0
  const view = renderHook(() => {
    renders += 1
    return {
      beta: useChannelRefTarget("/studio#0042/beta"),
      renamed: useChannelRefTarget("/studio#0042/beta-renamed"),
    }
  }, { wrapper: owner.wrapper })

  try {
    await waitFor(() => {
      expect(view.result.current.beta.target?.channel.id).toBe("ch-b")
      expect(view.result.current.renamed.target).toBeNull()
      expect(view.result.current.renamed.state).toBe("error")
    })

    // 1. Non-structural lastMessageAt-only writeBatch must NOT wake pills; direct ready QueryCache echo performs 0 getQueryData scans
    const rendersBeforeTick = renders
    await act(async () => {
      await writeCommunityCollectionChanges(owner.registry, "channels", [
        makeCh("ch-b", "beta", "2026-12-15T01:23:45.000Z"),
      ])
    })
    expect(renders).toBe(rendersBeforeTick)
    const getQueryDataSpy = vi.spyOn(owner.client, "getQueryData")
    await act(async () => {
      owner.client.setQueryData(["community", "db", owner.registry.scopeId, "channels"], [
        chA,
        makeCh("ch-b", "beta", "2026-12-15T01:23:46.000Z"),
      ])
      await Promise.resolve()
    })
    expect(renders).toBe(rendersBeforeTick)
    expect(getQueryDataSpy).not.toHaveBeenCalled()
    getQueryDataSpy.mockRestore()

    // 2. Real writeBatch rename on ready collection must propagate (previously swallowed when query & collection shared 1 map!)
    await act(async () => {
      await writeCommunityCollectionChanges(owner.registry, "channels", [
        makeCh("ch-b", "beta-renamed"),
      ])
    })
    await waitFor(() => {
      expect(view.result.current.beta.target).toBeNull()
      expect(view.result.current.renamed.target?.channel.id).toBe("ch-b")
    })

    // 3. Same-length swap via writeCommunityCollectionRows ([chA, chB-renamed] -> [chA, chC] -> [chA, chB])
    await act(async () => {
      await writeCommunityCollectionRows(owner.registry, "channels", [chA, chC], (r) => r.id)
    })
    await waitFor(() => expect(view.result.current.renamed.target).toBeNull())

    await act(async () => {
      await writeCommunityCollectionRows(owner.registry, "channels", [chA, chB], (r) => r.id)
    })
    await waitFor(() => expect(view.result.current.beta.target?.channel.id).toBe("ch-b"))

    // 4. Real writeBatch delete on ready collection must clear target
    await act(async () => {
      await writeCommunityCollectionChanges(owner.registry, "channels", [], ["ch-b"])
    })
    await waitFor(() => expect(view.result.current.beta.target).toBeNull())

    // 5. QueryCache setQueryData(..., undefined) must clear queryChannelSigById so re-populating identical rows notifies
    const warmClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const warmRegistry = createCommunityDbRegistry(warmClient, "viewer-r2-undef")
    const warmWrapper = ({ children }: PropsWithChildren) =>
      createElement(QueryClientProvider, { client: warmClient }, createElement(CommunityDbProvider, { registry: warmRegistry }, children))
    const warmSrvKey = ["community", "db", warmRegistry.scopeId, "servers"] as const
    const warmChKey = ["community", "db", warmRegistry.scopeId, "channels"] as const
    warmClient.setQueryData(warmSrvKey, [srv])
    warmClient.setQueryData(warmChKey, [chA, chB])
    const undefView = renderHook(() => useChannelRefTarget("/studio#0042/beta"), { wrapper: warmWrapper })
    try {
      await waitFor(() => expect(undefView.result.current.target?.channel.id).toBe("ch-b"))
      await act(async () => {
        await warmClient.resetQueries({ queryKey: warmChKey, exact: true })
        await Promise.resolve()
      })
      await waitFor(() => expect(undefView.result.current.target).toBeNull())
      await act(async () => {
        warmClient.setQueryData(warmChKey, [chA, chB])
        await Promise.resolve()
      })
      await waitFor(() => expect(undefView.result.current.target?.channel.id).toBe("ch-b"))
    } finally {
      undefView.unmount()
      await warmRegistry.cleanup()
      warmClient.clear()
    }
  } finally {
    view.unmount()
  }
})
