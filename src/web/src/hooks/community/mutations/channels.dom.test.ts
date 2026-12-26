import { channelResourceFixture, categoryResourceFixture, serverRailResponseFixture, serverDirectoryFixture } from "@/test/community-resource-fixtures"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider, useServerTreeProjection, useChannelRefDirectoryProjection } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, projectCommunityWsEventToDb, publishCommunityLiveSnapshot } from "@/lib/community-db/sync"
import { handleChannelEvent } from "@/lib/community/ws/structure-tree-events"
import { communityKeys } from "@/lib/query-keys"
import { UNCATEGORIZED_CATEGORY_ID } from "@alook/shared"
import * as commands from "./channels"
import { useChannelTree } from "@/components/community/channels/sidebar/use-channel-tree"
import type { ServerDetail } from "../use-servers"

const api = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => api(...args) }))
let client: QueryClient, registry: CommunityDbRegistry
beforeEach(async () => {
  api.mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  registry = createCommunityDbRegistry(client, "viewer")
  await registry.preload()
})
afterEach(async () => {
  await act(async () => {
    await client.cancelQueries(); await registry.cleanup(); client.clear()
  })
})
function Owner({ children }: PropsWithChildren) { return createElement(QueryClientProvider, { client }, createElement(CommunityDbProvider, { registry }, children)) }
const server = { id: "s1", name: "Studio", discriminator: "0042", description: "", icon: null, ownerId: "viewer" }
const categories: ServerDetail["categories"] = [{ id: "cat_1", name: "General", private: false, channels: [{ id: "c1", name: "general", active: false, unread: false }, { id: "c2", name: "random", active: false, unread: true }] }, { id: "cat_2", name: "Ideas", private: false, channels: [] }]
type StructuralSnapshot = Extract<
  Parameters<typeof publishCommunityLiveSnapshot>[1],
  { proof: { kind: "structural" } }
>["snapshot"]
async function publish(snapshot: StructuralSnapshot) {
  await publishCommunityLiveSnapshot(client, {
    snapshot,
    proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
}
async function seed(cats = categories) {
  await publish({ kind: "servers", data: serverRailResponseFixture({ servers: [server, { ...server, id: "s2", name: "Elsewhere" }] }, "viewer") })
  await publish({
    kind: "server-detail",
    data: serverDirectoryFixture({
      ...server,
      categories: cats
        .filter((category) => category.id !== UNCATEGORIZED_CATEGORY_ID)
        .map(({ private: isPrivate, ...category }) => ({ ...category, private: Boolean(isPrivate) })),
      channels: cats
        .filter((category) => category.id === UNCATEGORIZED_CATEGORY_ID)
        .flatMap((category) => category.channels),
    }),
  })
  await publish({ kind: "server-detail", data: serverDirectoryFixture({ ...server, id: "s2", categories: [{ id: "other-cat", name: "Other", channels: [{ id: "c3", name: "other", active: false, unread: false }] }] }) })
  client.setQueryData(communityKeys.channelRefDirectory(), { serverIds: ["s1", "s2"] })
}
function mount<T>(hook: () => T) { return renderHook(() => { const command = hook(), tree = useServerTreeProjection("s1"), directory = useChannelRefDirectoryProjection(), sidebar = useChannelTree(tree?.categories ?? []); return { command, tree, directory, sidebar } }, { wrapper: Owner }) }
function deferred() {
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  api.mockReturnValueOnce(promise)
  return { resolve, reject }
}
function start<T>(command: { mutateAsync: (args: T) => Promise<unknown> }, args: T) { let pending!: Promise<unknown>; act(() => { pending = command.mutateAsync(args).catch((error) => error) }); return pending }
const rename = { serverId: "s1", channelId: "c1", name: "  General Chat  " }
const create = { serverId: "s1", categoryId: "cat_1", name: "  hi  ", type: "text" as const }
const treeChannels = (tree: ServerDetail | null | undefined) => tree?.categories.flatMap((category) => category.channels) ?? []

describe("canonical channel rename", () => {
  it("cancels both exact queries before optimistically updating tree and directory consumers", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useRenameChannel)
    const cancel = vi.spyOn(client, "cancelQueries"), pending = start(rendered.result.current.command, rename)
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).find((row) => row.id === "c1")?.name).toBe("General Chat"))
    expect(rendered.result.current.directory?.[0]?.channels.find((row) => row.id === "c1")?.name).toBe("General Chat")
    for (const key of [communityKeys.server("s1"), communityKeys.channelRefDirectory()]) expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ queryKey: key, exact: true, predicate: expect.any(Function) }))
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(api.mock.invocationCallOrder[0])
    await act(async () => { held.resolve({ id: "c1", name: "General-Chat" }); await pending })
  })
  it("reconciles both consumers to the PATCH response normalized name", async () => {
    await seed(); api.mockResolvedValueOnce({ id: "c1", name: "General-Chat" })
    const rendered = mount(commands.useRenameChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync(rename) })
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).find((row) => row.id === "c1")?.name).toBe("General-Chat"))
    expect(rendered.result.current.directory?.[0]?.channels.find((row) => row.id === "c1")?.name).toBe("General-Chat")
    expect(client.getQueryData(communityKeys.server("s1"))).toMatchObject({ serverId: "s1" })
    expect(registry.collections.channels.get("c3")?.name).toBe("other")
  })
  it("restores both consumers on failure without optimistic residue", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useRenameChannel), pending = start(rendered.result.current.command, rename)
    await waitFor(() => expect(registry.collections.channels.get("c1")?.name).toBe("General Chat"))
    await act(async () => { held.reject(new Error("duplicate")); expect(await pending).toMatchObject({ message: "duplicate" }) })
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).find((row) => row.id === "c1")?.name).toBe("general"))
    expect(rendered.result.current.directory?.[0]?.channels.find((row) => row.id === "c1")?.name).toBe("general")
  })
  it.each(["success", "error"] as const)("invalidates only original exact tree and directory after %s", async (outcome) => {
    await seed(); if (outcome === "success") api.mockResolvedValueOnce({ id: "c1", name: "renamed" }); else api.mockRejectedValueOnce(new Error("boom"))
    client.setQueryData(communityKeys.server("s2"), "s2")
    const rendered = mount(commands.useRenameChannel), invalidate = vi.spyOn(client, "invalidateQueries")
    await act(async () => { await rendered.result.current.command.mutateAsync(rename).catch(() => {}) })
    for (const key of [communityKeys.server("s1"), communityKeys.channelRefDirectory()]) expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: key, exact: true, predicate: expect.any(Function) }))
    expect(client.getQueryState(communityKeys.server("s2"))?.isInvalidated).toBe(false)
  })
  it("leaves present canonical facts and transports unchanged when the channel is missing", async () => {
    await seed(); api.mockResolvedValueOnce({ id: "missing", name: "renamed" })
    const before = registry.collections.channels.get("c1"), directory = client.getQueryData(communityKeys.channelRefDirectory()), rendered = mount(commands.useRenameChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync({ ...rename, channelId: "missing" }) })
    expect(registry.collections.channels.get("c1")).toBe(before)
    expect(registry.collections.channels.has("missing")).toBe(false)
    expect(client.getQueryData(communityKeys.channelRefDirectory())).toBe(directory)
  })
})

describe("canonical channel move and create", () => {
  it.each(["cat_2", null])("saves categoryId %s and final positions in one request", async (categoryId) => {
    await seed(); api.mockResolvedValueOnce(undefined)
    const rendered = mount(commands.useReorderChannels)
    const args = { serverId: "s1", channelIds: ["c2", "c1"], move: { channelId: "c1", categoryId } }
    await act(async () => { await rendered.result.current.command.mutateAsync(args) })
    expect(api).toHaveBeenCalledExactlyOnceWith("/api/community/servers/s1/channels/reorder", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ channelIds: args.channelIds, move: args.move }) }))
    expect(registry.collections.channels.get("c1")).toMatchObject({ categoryId, position: 1 })
    expect(registry.collections.channels.get("c2")?.position).toBe(0)
    expect(registry.collections.channels.get("c3")?.serverId).toBe("s2")
    for (const key of [communityKeys.server("s1"), communityKeys.channelRefDirectory()]) expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })
  it("rolls back category and ordering in the actual sidebar projection on one failed save", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useReorderChannels)
    const args = { serverId: "s1", channelIds: ["c2", "c1"], move: { channelId: "c1", categoryId: "cat_2" } }
    const pending = start(rendered.result.current.command, args)
    await waitFor(() => expect(rendered.result.current.sidebar.order.cat_2.map((row) => row.id)).toEqual(["c1"]))
    expect(rendered.result.current.sidebar.order.cat_1.map((row) => row.id)).toEqual(["c2"])
    await act(async () => { held.reject(new Error("atomic write failed")); expect(await pending).toMatchObject({ message: "atomic write failed" }) })
    await waitFor(() => expect(rendered.result.current.sidebar.order.cat_1.map((row) => row.id)).toEqual(["c1", "c2"]))
    expect(rendered.result.current.sidebar.order.cat_2).toEqual([])
    expect(registry.collections.channels.get("c1")).toMatchObject({ categoryId: "cat_1", position: 0 })
    expect(registry.collections.channels.get("c2")?.position).toBe(1)
    expect(api).toHaveBeenCalledTimes(1)
  })
  it("inserts a pending channel into the matching category", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useCreateChannel), pending = start(rendered.result.current.command, create)
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).find((row) => row.pending)).toMatchObject({ name: "hi", type: "text" }))
    const row = treeChannels(rendered.result.current.tree).find((row) => row.pending)!
    expect(row.id).toMatch(/^tmp_ch_/)
    await act(async () => { held.resolve({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: "cat_1", name: "hi" }) }); await pending })
  })
  it("physically cancels an in-flight server refetch before the optimistic write", async () => {
    await seed()
    let signal!: AbortSignal
    const read = client.query({ queryKey: communityKeys.server("s1"), staleTime: 0, queryFn: (context) => { signal = context.signal; return new Promise<string>(() => {}) } }).catch((error) => error)
    const held = deferred(), rendered = mount(commands.useCreateChannel), pending = start(rendered.result.current.command, create)
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).some((row) => row.pending)).toBe(true))
    expect(signal.aborted).toBe(true)
    await act(async () => { held.resolve({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: "cat_1", name: "hi" }) }); await pending; await read })
  })
  it("leaves existing categories unchanged when the target category is absent", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useCreateChannel), pending = start(rendered.result.current.command, { ...create, categoryId: "missing" })
    await waitFor(() => expect(api).toHaveBeenCalledOnce())
    expect(treeChannels(rendered.result.current.tree).map((row) => row.id)).toEqual(["c1", "c2"])
    expect(registry.collections.categories.has("missing")).toBe(false)
    await act(async () => { held.reject(new Error("invalid category")); await pending })
    expect(registry.collections.channels.size).toBe(3)
  })
  it("rolls back a pending channel on failure", async () => {
    await seed(); api.mockRejectedValueOnce(new Error("boom"))
    const rendered = mount(commands.useCreateChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync(create).catch(() => {}) })
    await waitFor(() => expect(treeChannels(rendered.result.current.tree).map((row) => row.id)).toEqual(["c1", "c2"]))
    expect(Array.from(registry.collections.channels.values()).some((row) => row.pending)).toBe(false)
  })
  it("swaps the temp id to the real id and clears pending on success", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useCreateChannel), pending = start(rendered.result.current.command, create)
    await waitFor(() => expect(Array.from(registry.collections.channels.values()).some((row) => row.pending)).toBe(true))
    const temp = Array.from(registry.collections.channels.values()).find((row) => row.pending)!.id
    await act(async () => { held.resolve({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: "cat_1", name: "normalized", position: 8 }) }); await pending })
    expect(registry.collections.channels.has(temp)).toBe(false)
    expect(registry.collections.channels.get("ch_real")).toMatchObject({ name: "normalized", pending: false, position: 8 })
  })
  it.each(["success", "failure"] as const)("invalidates the original server tree on create %s", async (outcome) => {
    await seed(); if (outcome === "success") api.mockResolvedValueOnce({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: "cat_1", name: "hi" }) }); else api.mockRejectedValueOnce(new Error("boom"))
    const rendered = mount(commands.useCreateChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync(create).catch(() => {}) })
    expect(client.getQueryState(communityKeys.server("s1"))?.isInvalidated).toBe(true)
  })
  it("POSTs type, serverId, categoryId and original name to the unified create door", async () => {
    await seed(); api.mockResolvedValueOnce({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: "cat_1", name: "hi" }) })
    const rendered = mount(commands.useCreateChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync(create) })
    expect(api).toHaveBeenCalledWith("/api/community/channels", expect.objectContaining({ method: "POST" }))
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual(create)
  })
  it.each(["", UNCATEGORIZED_CATEGORY_ID, null])("creates one derived uncategorized bucket and sends null for categoryId %s", async (categoryId) => {
    await seed(); const held = deferred(), rendered = mount(commands.useCreateChannel), pending = start(rendered.result.current.command, { ...create, categoryId })
    await waitFor(() => expect(rendered.result.current.tree?.categories.find((row) => row.id === UNCATEGORIZED_CATEGORY_ID)?.channels[0]).toMatchObject({ pending: true, name: "hi" }))
    expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({ ...create, categoryId: null })
    await act(async () => { held.resolve({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: null, name: "hi" }) }); await pending })
    expect(rendered.result.current.tree?.categories.filter((row) => row.id === UNCATEGORIZED_CATEGORY_ID)).toHaveLength(1)
  })
  it("reuses the canonical uncategorized projection without a duplicate category", async () => {
    await seed([...categories, { id: UNCATEGORIZED_CATEGORY_ID, name: "", channels: [{ id: "top", name: "Top", active: false, unread: false }] }])
    api.mockResolvedValueOnce({ channel: channelResourceFixture({ id: "ch_real", serverId: "s1", categoryId: null, name: "hi", position: 1 }) })
    const rendered = mount(commands.useCreateChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync({ ...create, categoryId: "" }) })
    await waitFor(() => expect(rendered.result.current.tree?.categories.find((row) => row.id === UNCATEGORIZED_CATEGORY_ID)?.channels.map((row) => row.id)).toEqual(["top", "ch_real"]))
    expect(rendered.result.current.tree?.categories.filter((row) => row.name === "")).toHaveLength(1)
    expect(registry.collections.categories.has(UNCATEGORIZED_CATEGORY_ID)).toBe(false)
  })
})

describe("current create resource admission", () => {
  it.each(["channel", "category"] as const)("rejects incomplete successful %s confirmation without publishing a confirmed row", async kind => {
    await seed()
    api.mockResolvedValueOnce({ [kind]: { id: "partial-real" } })
    let error: unknown
    if (kind === "channel") {
      const rendered = mount(commands.useCreateChannel)
      await act(async () => {
        try {
          await rendered.result.current.command.mutateAsync(create)
        } catch (failure) {
          error = failure
        }
      })
    } else {
      const rendered = mount(commands.useCreateCategory)
      await act(async () => {
        try {
          await rendered.result.current.command.mutateAsync({ serverId: "s1", name: "New Ideas" })
        } catch (failure) {
          error = failure
        }
      })
    }
    expect(error).toBeInstanceOf(Error)
    expect(registry.collections.channels.has("partial-real")).toBe(false)
    expect(registry.collections.categories.has("partial-real")).toBe(false)
  })
})

describe("canonical category commands and channel deletion", () => {
  it("appends a pending category with a tmp_cat_ id", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useCreateCategory), pending = start(rendered.result.current.command, { serverId: "s1", name: "  New Ideas  " })
    await waitFor(() => expect(rendered.result.current.tree?.categories.find((row) => row.pending)).toMatchObject({ name: "New Ideas" }))
    expect(rendered.result.current.tree?.categories.find((row) => row.pending)?.id).toMatch(/^tmp_cat_/)
    await act(async () => { held.resolve({ category: categoryResourceFixture({ id: "cat_real", serverId: "s1", name: "New Ideas" }) }); await pending })
  })
  it("swaps the temp category id to the real id and clears pending", async () => {
    await seed(); api.mockResolvedValueOnce({ category: categoryResourceFixture({ id: "cat_real", serverId: "s1", name: "New Ideas" }) })
    const rendered = mount(commands.useCreateCategory)
    await act(async () => { await rendered.result.current.command.mutateAsync({ serverId: "s1", name: "New Ideas" }) })
    expect(registry.collections.categories.get("cat_real")).toMatchObject({ name: "New Ideas", pending: false })
    expect(Array.from(registry.collections.categories.values()).some((row) => row.id.startsWith("tmp_cat_"))).toBe(false)
  })
  it("rolls back category creation on failure", async () => {
    await seed(); api.mockRejectedValueOnce(new Error("boom"))
    const rendered = mount(commands.useCreateCategory)
    await act(async () => { await rendered.result.current.command.mutateAsync({ serverId: "s1", name: "New Ideas" }).catch(() => {}) })
    await waitFor(() => expect(rendered.result.current.tree?.categories.map((row) => row.id)).toEqual(["cat_1", "cat_2"]))
  })
  it("retires projected unread after a successful DELETE without waiting for self WS", async () => {
    await seed()
    seedCommunityAttentionScope(client, { channelId: "c1", serverId: "s1", seq: 1 })
    api.mockResolvedValueOnce(undefined)
    const rendered = mount(commands.useDeleteChannel)
    await act(async () => { await rendered.result.current.command.mutateAsync({ serverId: "s1", channelId: "c1" }) })
    expect(Boolean(registry.collections.attentionScopes.get("c1")?.ordinaryUnread)).toBe(false)
    expect(Boolean(registry.collections.attentionScopes.get("c1")?.ordinaryUnread)).toBe(false)
    expect(registry.collections.channels.has("c1")).toBe(false)
  })
  it("keeps projected unread when DELETE fails", async () => {
    await seed()
    seedCommunityAttentionScope(client, { channelId: "c1", serverId: "s1", seq: 1 })
    api.mockRejectedValueOnce(new Error("500"))
    const rendered = mount(commands.useDeleteChannel)
    await act(async () => { await expect(rendered.result.current.command.mutateAsync({ serverId: "s1", channelId: "c1" })).rejects.toThrow("500") })
    expect(Boolean(registry.collections.attentionScopes.get("c1")?.ordinaryUnread)).toBe(true)
    expect(Boolean(registry.collections.attentionScopes.get("c1")?.ordinaryUnread)).toBe(true)
    expect(registry.collections.channels.has("c1")).toBe(true)
  })
  it("deletes a DM child chat with serverId=null, revokes reading scope, settles exactly once, and emits zero-PII analytics", async () => {
    const analytics = captureAnalyticsBeaconEvents()
    try {
      await seed()
      await registry.collections.channels.utils.writeInsert([
        {
          id: "ch_dm_1", serverId: null, categoryId: null, name: "Chat 1", type: "thread", topic: "", position: 0,
          parentChannelId: "dm_1", parentMessageId: null, creatorId: "viewer", messageCount: 1, archived: false,
          muted: false, lastMessageAt: "2026-10-01T00:00:00.000Z", createdAt: "2026-10-01T00:00:00.000Z",
          tags: [], pending: false,
        },
      ])
      seedCommunityAttentionScope(client, { channelId: "ch_dm_1", serverId: null, parentChannelId: "dm_1", seq: 2 })
      client.setQueryData(communityKeys.threads("dm_1"), { ids: ["ch_dm_1"] })
      client.setQueryData(communityKeys.dms(), { ids: ["dm_1"] })
      const cancel = vi.spyOn(client, "cancelQueries")
      const invalidate = vi.spyOn(client, "invalidateQueries")
      api.mockResolvedValueOnce(undefined)

      const rendered = mount(commands.useDeleteChannel)
      await act(async () => {
        await rendered.result.current.command.mutateAsync({
          serverId: null, channelId: "ch_dm_1", parentChannelId: "dm_1",
        })
      })
      expect(cancel).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.threads("dm_1"), exact: true }))
      expect(api).toHaveBeenCalledWith("/api/community/channels/ch_dm_1", expect.objectContaining({ method: "DELETE" }))
      expect(registry.collections.channels.has("ch_dm_1")).toBe(false)
      expect(registry.runtime.ws.state.channelAccessScopes.get("ch_dm_1")?.revoked).toBe(true)
      expect(Boolean(registry.collections.attentionScopes.get("ch_dm_1")?.ordinaryUnread)).toBe(false)
      const threadCalls = invalidate.mock.calls.filter(
        ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(communityKeys.threads("dm_1")),
      )
      const dmCalls = invalidate.mock.calls.filter(
        ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(communityKeys.dms()),
      )
      expect(threadCalls).toHaveLength(1)
      expect(dmCalls).toHaveLength(1)

      api.mockResolvedValueOnce(undefined)
      await act(async () => {
        await rendered.result.current.command.mutateAsync({ serverId: "s1", channelId: "c1" })
      })
      const events = await analytics.flushAndRead()
      expect(events.map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "channel.delete", "dm_sidechat", "ok"],
        ["operation", "channel.delete", "server_channel", "ok"],
      ])
    } finally {
      analytics.restore()
    }
  })
  it("rolls back DM child chat deletion on failure, settles once, and handles serverId=null without parentChannelId", async () => {
    await seed()
    await registry.collections.channels.utils.writeInsert([
      {
        id: "ch_dm_2", serverId: null, categoryId: null, name: "Chat 2", type: "thread", topic: "", position: 0,
        parentChannelId: "dm_1", parentMessageId: null, creatorId: "viewer", messageCount: 0, archived: false,
        muted: false, lastMessageAt: null, createdAt: "2026-10-01T00:00:00.000Z", tags: [], pending: false,
      },
    ])
    const invalidate = vi.spyOn(client, "invalidateQueries")
    api.mockRejectedValueOnce(new Error("500"))
    const rendered = mount(commands.useDeleteChannel)
    await act(async () => {
      await expect(rendered.result.current.command.mutateAsync({
        serverId: null, channelId: "ch_dm_2", parentChannelId: "dm_1",
      })).rejects.toThrow("500")
    })
    expect(registry.collections.channels.has("ch_dm_2")).toBe(true)
    expect(registry.runtime.ws.state.channelAccessScopes.get("ch_dm_2")?.revoked).toBeFalsy()
    expect(invalidate.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(communityKeys.threads("dm_1")),
    )).toHaveLength(1)
    expect(invalidate.mock.calls.filter(
      ([arg]) => JSON.stringify(arg?.queryKey) === JSON.stringify(communityKeys.dms()),
    )).toHaveLength(1)

    api.mockResolvedValueOnce(undefined)
    await act(async () => {
      await rendered.result.current.command.mutateAsync({ serverId: null, channelId: "ch_dm_2" })
    })
    expect(registry.collections.channels.has("ch_dm_2")).toBe(false)
  })
  it("removes a category optimistically", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useDeleteCategory), pending = start(rendered.result.current.command, { serverId: "s1", categoryId: "cat_2" })
    await waitFor(() => expect(rendered.result.current.tree?.categories.map((row) => row.id)).toEqual(["cat_1"]))
    await act(async () => { held.resolve(undefined); await pending })
  })
  it("restores the category on a rejected non-empty delete", async () => {
    await seed(); const held = deferred(), rendered = mount(commands.useDeleteCategory), pending = start(rendered.result.current.command, { serverId: "s1", categoryId: "cat_2" })
    await waitFor(() => expect(registry.collections.categories.has("cat_2")).toBe(false))
    await act(async () => { held.reject(new Error("Move or delete its channels first")); await pending })
    await waitFor(() => expect(rendered.result.current.tree?.categories.map((row) => row.id)).toEqual(["cat_1", "cat_2"]))
  })
  it("sends the category name update and publishes it without self WS", async () => {
    await seed(); api.mockResolvedValueOnce(undefined)
    const rendered = mount(commands.useUpdateCategory)
    await act(async () => { await rendered.result.current.command.mutateAsync({ serverId: "s1", categoryId: "cat_1", name: "Renamed" }) })
    expect(api).toHaveBeenCalledWith("/api/community/servers/s1/categories/cat_1", expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }))
    expect(registry.collections.categories.get("cat_1")?.name).toBe("Renamed")
  })

  it("sends defaultNotificationLevel on create and PATCH, and syncs WS CHANNEL_UPDATE into community-db and adminChannels", async () => {
    await seed()
    client.setQueryData(communityKeys.adminChannels("s1"), {
      observed: true,
      channels: [
        {
          id: "c1",
          name: "general",
          type: "text",
          category: { id: "cat_1", name: "General", private: false },
          creator: null,
          createdAt: "2026-10-01T00:00:00.000Z",
          defaultNotificationLevel: null,
        },
      ],
    })

    api.mockResolvedValueOnce({
      channel: channelResourceFixture({
        id: "c_ann",
        serverId: "s1",
        categoryId: "cat_1",
        name: "announcements",
        defaultNotificationLevel: "all",
      }),
    })
    const createMounted = mount(commands.useCreateChannel)
    await act(async () => {
      await createMounted.result.current.command.mutateAsync({
        ...create,
        name: "announcements",
        defaultNotificationLevel: "all",
      })
    })
    expect(api).toHaveBeenCalledWith(
      "/api/community/channels",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "text",
          serverId: "s1",
          categoryId: "cat_1",
          name: "announcements",
          defaultNotificationLevel: "all",
        }),
      }),
    )
    expect(registry.collections.channels.get("c_ann")?.defaultNotificationLevel).toBe("all")

    api.mockResolvedValueOnce({ id: "c1", name: "general", defaultNotificationLevel: "nothing" })
    const renameMounted = mount(commands.useRenameChannel)
    await act(async () => {
      await renameMounted.result.current.command.mutateAsync({
        serverId: "s1",
        channelId: "c1",
        defaultNotificationLevel: "nothing",
      })
    })
    expect(registry.collections.channels.get("c1")?.defaultNotificationLevel).toBe("nothing")
    expect(
      (client.getQueryData(communityKeys.adminChannels("s1")) as { channels: Array<{ id: string; defaultNotificationLevel?: string | null }> })
        .channels[0]?.defaultNotificationLevel,
    ).toBe("nothing")

    const wsEvent = {
      type: "community:channel.update" as const,
      serverId: "s1",
      channelId: "c1",
      changes: { defaultNotificationLevel: "all" as const },
    }
    act(() => {
      projectCommunityWsEventToDb(client, wsEvent)
      handleChannelEvent(wsEvent, {
        queryClient: client,
        projection: { invalidate: vi.fn(), fence: vi.fn() } as unknown as Parameters<typeof handleChannelEvent>[1]["projection"],
      })
    })
    expect(registry.collections.channels.get("c1")?.defaultNotificationLevel).toBe("all")
    expect(
      (client.getQueryData(communityKeys.adminChannels("s1")) as { channels: Array<{ id: string; defaultNotificationLevel?: string | null }> })
        .channels[0]?.defaultNotificationLevel,
    ).toBe("all")
  })
})
