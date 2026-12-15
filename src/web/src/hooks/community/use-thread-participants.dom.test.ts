import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { readForumSidebarWindowResult } from "@/lib/community/forum-sidebar-window"
import { serverDirectoryFixture, channelResourceFixture, messageResourceFixture, serverResourceFixture, fullResourceBundleFixture } from "@/test/community-resource-fixtures"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, ingestServerDetail, patchCanonicalCommunityChannel, publishCommunityForumSidebar } from "@/lib/community-db/sync"
import { getForumSidebarBase } from "./use-forum-sidebar-threads"
import { useAddThreadParticipant, useLeaveSidebarThread, useRemoveThreadParticipant } from "./use-thread-participants"

const apiFetchMock = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetchMock(...args) }))
let client: QueryClient, registry: CommunityDbRegistry
beforeEach(async () => {
  apiFetchMock.mockReset().mockResolvedValue(undefined)
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  registry = createCommunityDbRegistry(client, "viewer_1")
  await registry.preload()
})
afterEach(async () => {
  await act(async () => {
    await client.cancelQueries(); await registry.cleanup(); client.clear()
  })
})
function Owner({ children }: PropsWithChildren) {
  return createElement(QueryClientProvider, { client }, createElement(CommunityDbProvider, { registry }, children))
}
async function seedSidebar(parentType: "forum" | "text" = "forum") {
  ingestServerDetail(registry, serverDirectoryFixture({ id: "server_1", name: "Server", discriminator: "0001", description: "", icon: null, ownerId: "viewer_1", categories: [{ id: "category", name: "Channels", channels: [{ id: "forum_1", name: "Forum", type: parentType, active: false, unread: false }] }] }))
  const key = communityKeys.forumSidebarThreads("server_1")
  const now = new Date().toISOString()
  const parent = channelResourceFixture({ id: "forum_1", serverId: "server_1", type: parentType })
  const child = channelResourceFixture({ id: "post_1", serverId: "server_1", type: "thread", name: "Post", parentChannelId: parent.id, parentMessageId: "opener_1", lastMessageAt: now })
  const opener = messageResourceFixture({ id: "opener_1", channelId: parent.id, authorId: "viewer_1", content: "Post" })
  await publishCommunityForumSidebar(client, {
    serverId: "server_1", resources: fullResourceBundleFixture("viewer_1", [serverResourceFixture({ id: "server_1", ownerId: "viewer_1" })], [parent, child], [opener]),
    channels: [{ ...child, activityAt: now, unread: false, participating: true }], openers: [opener],
    proof: { token: captureCommunityLiveSnapshotToken(client) },
  })
  const window = readForumSidebarWindowResult({ serverNow: now, serverClockOffsetMs: 0, window: {
    version: BUSINESS_SCHEMA_VERSION, accountId: "viewer_1", serverId: "server_1", parents: [parent.id], base: [{ id: child.id, parentChannelId: parent.id, parentMessageId: opener.id }], retained: null,
  } })
  if (!window) throw new Error("Invalid current sidebar fixture window")
  client.setQueryData(key, window)
  return key
}
async function command<T>(run: () => Promise<T>) {
  let value!: T
  await act(async () => { value = await run() })
  return value
}
describe("useRemoveThreadParticipant", () => {
  it.each(["forum", "text"] as const)("removes the %s child from every sidebar view when the viewer leaves", async (parentType) => {
    await seedSidebar(parentType)

    seedCommunityAttentionScope(client, { channelId: "post_1", serverId: "server_1", seq: 7 })
    const rendered = renderHook(() => useRemoveThreadParticipant("post_1", "server_1", "viewer_1"), { wrapper: Owner })
    await command(() => rendered.result.current.mutateAsync("viewer_1"))
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels/post_1/participants/viewer_1", expect.objectContaining({ method: "DELETE", signal: expect.any(AbortSignal), assertActive: expect.any(Function) }))
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(0)
    expect(registry.collections.channelMemberships.get("post_1:viewer_1:access")).toBeDefined()
    expect(registry.collections.channelMemberships.get("post_1:viewer_1:notify")).toBeUndefined()
    expect(Boolean(registry.collections.attentionScopes.get("post_1")?.ordinaryUnread)).toBe(false)
  })

  it("does not retire viewer unread scope when participant removal fails", async () => {
    await seedSidebar()

    seedCommunityAttentionScope(client, { channelId: "post_1", serverId: "server_1", seq: 7 })
    apiFetchMock.mockRejectedValueOnce(new Error("failed"))
    const rendered = renderHook(() => useRemoveThreadParticipant("post_1", "server_1", "viewer_1"), { wrapper: Owner })
    await act(async () => { await expect(rendered.result.current.mutateAsync("viewer_1")).rejects.toThrow("failed") })
    expect(Boolean(registry.collections.attentionScopes.get("post_1")?.ordinaryUnread)).toBe(true)
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(1)
    expect(registry.collections.channelMemberships.get("post_1:viewer_1:notify")).toBeDefined()
  })

  it("keeps the viewer's sidebar row when the creator removes someone else", async () => {
    await seedSidebar()

    seedCommunityAttentionScope(client, { channelId: "post_1", serverId: "server_1", seq: 7 })
    const rendered = renderHook(() => useRemoveThreadParticipant("post_1", "server_1", "viewer_1"), { wrapper: Owner })
    await command(() => rendered.result.current.mutateAsync("other_1"))
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(1)
    expect(Boolean(registry.collections.attentionScopes.get("post_1")?.ordinaryUnread)).toBe(true)
  })

  it("does not revalidate the viewer's forum access when adding someone else", async () => {
    const key = await seedSidebar()
    const rendered = renderHook(() => useAddThreadParticipant("post_1", "server_1", "viewer_1"), { wrapper: Owner })
    await command(() => rendered.result.current.mutateAsync("other_1"))
    expect(client.getQueryState(key)?.isInvalidated).toBe(false)
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(1)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(registry.collections.channelMemberships.get("post_1:other_1:notify")).toBeDefined()
  })

  it("contains a failed retained-authority fetch after the viewer is re-added", async () => {
    apiFetchMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"))
    const rendered = renderHook(() => useAddThreadParticipant("post_1", "server_1", "viewer_1"), { wrapper: Owner })
    await act(async () => { await expect(rendered.result.current.mutateAsync("viewer_1")).rejects.toThrow("offline") })
    expect(apiFetchMock).toHaveBeenCalledWith(expect.stringContaining("/api/community/servers/server_1/channels?"), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(client.getQueryState(communityKeys.forumSidebarRetained("server_1", "post_1"))?.status).toBe("error")
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(0)
  })

  it("does not touch forum sidebar resources for an ordinary text thread", async () => {
    const baseKey = await seedSidebar(), retainedKey = communityKeys.forumSidebarRetained("server_1", "forum_post")
    client.setQueryData(retainedKey, { id: "forum_post" })
    const before = [baseKey, retainedKey].map((key) => client.getQueryData(key))
    const rendered = renderHook(() => ({ add: useAddThreadParticipant("text_thread", undefined, "viewer_1"), remove: useRemoveThreadParticipant("text_thread", "server_1", "viewer_1", false) }), { wrapper: Owner })
    await command(() => rendered.result.current.add.mutateAsync("viewer_1"))
    await command(() => rendered.result.current.remove.mutateAsync("viewer_1"))
    for (const [index, key] of [baseKey, retainedKey].entries()) expect(client.getQueryData(key)).toBe(before[index])
    expect(client.getQueryState(baseKey)?.isInvalidated).toBe(false)
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(1)
  })
})

describe("useLeaveSidebarThread", () => {
  it.each(["forum", "text"] as const)("removes a pinned + participating %s child immediately and clears pinnedAt on confirm", async (parentType) => {
    await seedSidebar(parentType)
    patchCanonicalCommunityChannel(client, "post_1", (row) => ({
      ...row,
      pinnedAt: "2026-10-02T00:00:00.000Z",
    }), ["pinnedAt"])
    seedCommunityAttentionScope(client, { channelId: "post_1", serverId: "server_1", seq: 7 })

    const rendered = renderHook(() => useLeaveSidebarThread(), { wrapper: Owner })
    await command(() => rendered.result.current.mutateAsync({ channelId: "post_1", serverId: "server_1", userId: "viewer_1" }))

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/post_1/participants/viewer_1",
      expect.objectContaining({ method: "DELETE", signal: expect.any(AbortSignal), assertActive: expect.any(Function) }),
    )
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(0)
    expect(registry.collections.channelMemberships.get("post_1:viewer_1:notify")).toBeUndefined()
    expect(registry.collections.channels.get("post_1")?.pinnedAt ?? null).toBeNull()
    expect(Boolean(registry.collections.attentionScopes.get("post_1")?.ordinaryUnread)).toBe(false)
  })

  it("rolls back both notify membership and pinnedAt when sidebar leave fails", async () => {
    await seedSidebar("forum")
    patchCanonicalCommunityChannel(client, "post_1", (row) => ({
      ...row,
      pinnedAt: "2026-10-02T00:00:00.000Z",
    }), ["pinnedAt"])
    apiFetchMock.mockRejectedValueOnce(new Error("leave failed"))

    const rendered = renderHook(() => useLeaveSidebarThread(), { wrapper: Owner })
    await act(async () => {
      await expect(
        rendered.result.current.mutateAsync({ channelId: "post_1", serverId: "server_1", userId: "viewer_1" }),
      ).rejects.toThrow("leave failed")
    })

    expect(registry.collections.channelMemberships.get("post_1:viewer_1:notify")).toBeDefined()
    expect(registry.collections.channels.get("post_1")?.pinnedAt).toBe("2026-10-02T00:00:00.000Z")
    expect(getForumSidebarBase(client, "server_1").threads).toHaveLength(1)
  })
})
