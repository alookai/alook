import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { decodeCommunityReadResponse } from "@/lib/community/read-response"
import { COMMUNITY_CONTRACT_HEADER, BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { fullResourceBundleFixture, serverResourceFixture, messageResourceFixture, channelResourceFixture } from "@/test/community-resource-fixtures"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { createElement, useLayoutEffect, type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetOwnerStubForTest, setAccountProtectionEnabled } from "@/lib/owner-auth/egress-stub"
import { skipToken, useQuery, type InfiniteData } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { conversationEntryOptions } from "@/lib/community/navigation/conversation-entry"
import { getMessageStreamState } from "@/test/community-query-owner"
import { useCanonicalChannelsById, useCanonicalMessagesById, useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { captureCommunityLiveSnapshotToken, projectCommunityWsEventToDb, publishCommunityForumSidebar, publishCommunityForumFeed, publishCommunityForumTags, getCanonicalCommunityChannelMemberships, removeCanonicalCommunityChannelMembership } from "@/lib/community-db/sync"
import { mapForumFeedPages } from "../use-forum-feed"
import { useForumTags } from "../use-channel-panels"
import { normalizeThreadResources, forumFeedWindow, forumFeedMatchesTags, type ForumFeedPage, type ForumFeedTransportPage } from "@/lib/community/channels/forum-feed-window"
import { getForumSidebarBase } from "../use-forum-sidebar-threads"
import { applyForumPostUnitClientEffects } from "@/lib/community/ws/channel-scope-projection"
import { useCreateForumThread, useUpdatePostTags, useDeleteForumThread } from "./forum"

const mocks = vi.hoisted(() => ({ api: vi.fn(), clearLastChannel: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.api, toastApiError: vi.fn() }))
vi.mock("@/lib/community/navigation/last-channel", () => ({ clearLastChannel: mocks.clearLastChannel, getLastChannel: () => null }))
beforeEach(() => {
  mocks.api.mockReset()
  mocks.clearLastChannel.mockReset()
  resetOwnerStubForTest()
  setAccountProtectionEnabled("viewer", false)
})
afterEach(() => {
  resetOwnerStubForTest()
})

function deferred() {
  let resolve!: (value?: unknown) => void, reject!: (error: Error) => void
  const promise = new Promise<unknown>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function wire(ids: string[]): ForumFeedTransportPage {
  const at = new Date().toISOString()
  const channel = channelResourceFixture({ id: "forum_1", serverId: "server_1", type: "forum", name: "Forum" })
  return { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: channel.id, channel,
    threads: ids.map((id, index) => channelResourceFixture({ id, serverId: channel.serverId, type: "thread", parentChannelId: channel.id, name: id, creatorId: `author_${id}`, messageCount: 1, parentMessageId: `opener_${id}`, createdAt: new Date(Date.now() - index * 1000).toISOString(), lastMessageAt: at })),
    included: {
      messages: ids.flatMap((id, index) => [messageResourceFixture({ id: `opener_${id}`, channelId: channel.id, seq: index + 1, content: id, authorId: `author_${id}`, authorName: id, authorAvatar: null, authorAvatarVersion: 0 }),
        messageResourceFixture({ id: `first_${id}`, channelId: id, content: `body ${id}`, authorId: `author_${id}` })]),
      tags: ids.map((id) => ({ messageId: `opener_${id}`, tag: "bug" })),
      members: ids.map(id => ({ channelId: id, userId: "viewer", relation: "notify", source: "spoke", isCreator: false, role: "owner", memberId: "member-server_1" })),
      profiles: [{ id: "viewer", name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 }, ...ids.map(id => ({ id: `author_${id}`, name: id, discriminator: "0002", avatar: null, avatarVersion: 0 }))],
      participantCounts: ids.map(id => ({ channelId: id, count: 1 })),
    }, page: { hasMore: false, nextCursor: null },
  }
}

const tagInput = { serverId: "server_1", forumChannelId: "forum_1", threadId: "p2", openerMessageId: "opener_p2", previousTags: ["bug"], tags: ["bug", "archived"] }
const deleteInput = { serverId: "server_1", forumChannelId: "forum_1", threadId: "p2", openerMessageId: "opener_p2" }
async function setup(ids = ["before", "p2", "after"], observeCatalog = false) {
  const owner = await createCommunityQueryOwner(), navigate = vi.fn()
  const frames: Array<{ pending: boolean; all: string[]; archived: string[] }> = []
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, children)
  const view = renderHook(() => {
    const create = useCreateForumThread(), tags = useUpdatePostTags(), remove = useDeleteForumThread()
    const catalog = useForumTags("forum_1", observeCatalog)
    const channels = useCanonicalChannelsById(), messages = useCanonicalMessagesById(), profiles = useCanonicalProfilesByUserId()
    const all = useQuery<InfiniteData<ForumFeedPage>>({ queryKey: communityKeys.forumFeed("forum_1", null), queryFn: skipToken, enabled: false }).data
    const bug = useQuery<InfiniteData<ForumFeedPage>>({ queryKey: communityKeys.forumFeed("forum_1", "bug"), queryFn: skipToken, enabled: false }).data
    const archived = useQuery<InfiniteData<ForumFeedPage>>({ queryKey: communityKeys.forumFeed("forum_1", "archived"), queryFn: skipToken, enabled: false }).data
    const windows = new Map<string | null, InfiniteData<ForumFeedPage> | undefined>([[null, all], ["bug", bug], ["archived", archived]])
    const posts = (filter: string | null) => mapForumFeedPages(windows.get(filter)?.pages ?? [], messages ?? new Map(), channels, profiles, filter)
    const result = { create, tags, remove, catalog, channels, messages, all: posts(null), bug: posts("bug"), archived: posts("archived") }
    useLayoutEffect(() => { frames.push({ pending: tags.isPending, all: result.all.map(({ id }) => id), archived: result.archived.map(({ id }) => id) }) })
    return result
  }, { wrapper })
  async function seed(rows: string[], append = false) {
    const page = wire(rows), token = captureCommunityLiveSnapshotToken(owner.client)
    await publishCommunityForumSidebar(owner.client, {
      serverId: "server_1",
      resources: fullResourceBundleFixture(
        "viewer",
        [serverResourceFixture({ id: "server_1" })],
        [page.channel, ...page.threads],
        page.included.messages,
        page.included.profiles,
      ),
      channels: page.threads.map((row) => ({
        ...row,
        name: row.name!,
        unread: false,
        participating: true,
        activityAt: row.lastMessageAt ?? row.createdAt,
        parentChannelId: "forum_1",
        type: "thread" as const,
        archived: false,
      })),
      openers: page.included.messages.filter((message) => message.channelId === "forum_1"),
      proof: { token, signal: undefined },
    })
    await publishCommunityForumFeed(owner.client, "forum_1", normalizeThreadResources("forum_1", page), { token: captureCommunityLiveSnapshotToken(owner.client), signal: undefined })
    for (const filter of [null, "bug", "archived"]) owner.client.setQueryData<InfiniteData<ForumFeedPage>>(communityKeys.forumFeed("forum_1", filter), (current) => ({ pages: append && current ? [{ ...current.pages[0], threads: [...current.pages[0].threads, ...forumFeedWindow(normalizeThreadResources("forum_1", page)).threads] }] : [forumFeedWindow(normalizeThreadResources("forum_1", page))], pageParams: [null] }))
  }
  await act(async () => {
    projectCommunityWsEventToDb(owner.client, {
      type: "community:channel.create",
      serverId: "server_1",
      channel: {
        ...channelResourceFixture({
          id: "forum_1",
          serverId: "server_1",
          name: "Forum",
          type: "forum",
          createdAt: new Date().toISOString(),
        }),
        type: "forum" as const,
      },
    })
    await seed(ids)
    owner.client.setQueryData(communityKeys.channelMessages("forum_1"), { pages: [{ messages: ids.map((id) => ({ id: `opener_${id}` })) }], pageParams: [null] })
    owner.client.setQueryData([...communityKeys.channelMessages("forum_1"), "tag", "bug"], { pages: [], pageParams: [null] })
    if (!observeCatalog) owner.client.setQueryData(communityKeys.forumTags("forum_1"), { tags: ["bug"] })
    owner.client.setQueryData(communityKeys.forumSidebarThreads("server_1"), { serverNow: new Date().toISOString(), serverClockOffsetMs: 0, threads: [] })
  })
  await waitFor(() => expect(view.result.current.all).toHaveLength(ids.length))
  const memberships = () => getCanonicalCommunityChannelMemberships(owner.client).filter((row) => row.channelId === "p2").map((row) => row.relation).sort()
  return { ...owner, view, seed, memberships, navigate, frames }
}
type View = Awaited<ReturnType<typeof setup>>
async function begin(view: View, command: "tags" | "remove", input = command === "tags" ? tagInput : deleteInput) {
  const held = deferred(); mocks.api.mockReturnValueOnce(held.promise)
  let request!: Promise<unknown>
  await act(() => { request = command === "tags" ? view.view.result.current.tags.mutateAsync(input as typeof tagInput).catch((error) => error) : view.view.result.current.remove.mutateAsync(input).catch((error) => error) })
  await waitFor(() => expect(mocks.api.mock.calls.some(([, options]) => options?.method === (command === "tags" ? "PUT" : "DELETE"))).toBe(true))
  return { held, request }
}

function mockForumCreation(nonce: string, title: string, content: string, held?: ReturnType<typeof deferred>) {
  const opener = messageResourceFixture({ id: "created-opener", channelId: "forum_1", seq: 40, content: title, authorId: "viewer", authorName: "Viewer", authorAvatarVersion: 0, clientNonce: `${nonce}:opener` })
  const child = channelResourceFixture({ id: "p_new", serverId: "server_1", type: "thread", parentChannelId: "forum_1", parentMessageId: opener.id, name: title })
  const reply = messageResourceFixture({ id: "created-reply", channelId: child.id, content, clientNonce: `${nonce}:reply` })
  const response = new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
  const posted = decodeCommunityReadResponse("/api/community/channels/forum_1/messages", "POST", response, { profiles: messageProfilesFixture([opener]), contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "forum_1", message: opener, deduped: false, threadId: child.id })
  const metadata = decodeCommunityReadResponse(`/api/community/channels/${child.id}`, "GET", response, { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: child.id, channel: child, access: { channelId: child.id, canRead: true, canSend: true, canCreateDiscussion: false } })
  const replied = decodeCommunityReadResponse(`/api/community/channels/${child.id}/messages`, "POST", response, { profiles: messageProfilesFixture([reply]), contractVersion: BUSINESS_SCHEMA_VERSION, channelId: child.id, message: reply, deduped: false })
  mocks.api.mockResolvedValueOnce(posted).mockResolvedValueOnce(metadata).mockReturnValueOnce(held?.promise ?? Promise.resolve(replied))
  return { opener, child, replied }
}

describe("Native forum creation", () => {
  it("POSTs opener and reply with exact nonce suffixes and falls back to legacy 3-RTT when server omits inline thread/initialReply", async () => {
    const view = await setup()
    mockForumCreation("command_1", "hi", "body")
    await act(async () => { await view.view.result.current.create.mutateAsync({ nonce: "command_1", channelId: "forum_1", name: "hi", content: "body" }) })
    expect(mocks.api).toHaveBeenCalledTimes(3)
    expect(mocks.api.mock.calls[1][0]).toBe("/api/community/channels/p_new")
    expect(mocks.api.mock.calls[0][0]).toBe("/api/community/channels/forum_1/messages")
    expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({
      content: "hi",
      nonce: "command_1:opener",
      initialReply: { content: "body", nonce: "command_1:reply" },
    })
    expect(mocks.api.mock.calls[2][0]).toBe("/api/community/channels/p_new/messages")
    expect(JSON.parse(mocks.api.mock.calls[2][1].body)).toEqual({ content: "body", nonce: "command_1:reply" })
  })
  it("completes in 1 HTTP RTT and seeds opener, child, reply, and conversationEntry when server returns inline thread + initialReply", async () => {
    const view = await setup()
    const opener = messageResourceFixture({ id: "created-opener-1rtt", channelId: "forum_1", seq: 41, content: "Fast title", authorId: "viewer", authorName: "Viewer", authorAvatarVersion: 0, clientNonce: "fast_1:opener" })
    const child = channelResourceFixture({ id: "p_fast", serverId: "server_1", type: "thread", parentChannelId: "forum_1", parentMessageId: opener.id, name: "Fast title", messageCount: 1, lastMessageAt: "2026-10-09T01:00:00.000Z" })
    const reply = messageResourceFixture({ id: "created-reply-1rtt", channelId: child.id, seq: 1, content: "Fast body", authorId: "viewer", authorName: "Viewer", authorAvatarVersion: 0, clientNonce: "fast_1:reply", createdAt: "2026-10-09T01:00:00.000Z" })
    const response = new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
    const posted = decodeCommunityReadResponse("/api/community/channels/forum_1/messages", "POST", response, {
      profiles: messageProfilesFixture([opener]),
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "forum_1",
      message: opener,
      deduped: false,
      threadId: child.id,
      thread: child,
      initialReply: {
        message: reply,
        profiles: messageProfilesFixture([reply]),
        deduped: false,
      },
    })
    mocks.api.mockResolvedValueOnce(posted)
    await act(async () => {
      const result = await view.view.result.current.create.mutateAsync({ nonce: "fast_1", channelId: "forum_1", name: "Fast title", content: "Fast body" })
      expect(result.threadId).toBe("p_fast")
    })
    expect(mocks.api).toHaveBeenCalledTimes(1)
    expect(mocks.api.mock.calls[0][0]).toBe("/api/community/channels/forum_1/messages")
    expect(view.registry.collections.channels.get("p_fast")).toMatchObject({ id: "p_fast", parentChannelId: "forum_1", parentMessageId: opener.id, messageCount: 1 })
    expect(view.registry.collections.messages.get(reply.id)).toMatchObject({ channelId: "p_fast", content: "Fast body", seq: 1 })
    expect(view.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("p_fast") })).toHaveLength(1)
    expect(view.client.getQueryData(conversationEntryOptions(view.client, { channelId: "p_fast", serverId: "server_1", newAfterSeq: 1 }).queryKey)).toBeDefined()
    expect(view.client.getQueryData(conversationEntryOptions(view.client, { channelId: "p_fast", serverId: "server_1", newAfterSeq: null }).queryKey)).toBeDefined()
  })
  it("skips seeding conversationEntry on deduped forum creation replay so concurrent replies are never hidden", async () => {
    const view = await setup()
    const opener = messageResourceFixture({ id: "created-opener-dedup", channelId: "forum_1", seq: 42, content: "Retry title", authorId: "viewer", authorName: "Viewer", authorAvatarVersion: 0, clientNonce: "dedup_1:opener" })
    const child = channelResourceFixture({ id: "p_dedup", serverId: "server_1", type: "thread", parentChannelId: "forum_1", parentMessageId: opener.id, name: "Retry title", messageCount: 1, lastMessageAt: "2026-10-09T01:00:00.000Z" })
    const reply = messageResourceFixture({ id: "created-reply-dedup", channelId: child.id, seq: 1, content: "Retry body", authorId: "viewer", authorName: "Viewer", authorAvatarVersion: 0, clientNonce: "dedup_1:reply", createdAt: "2026-10-09T01:00:00.000Z" })
    const response = new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
    const posted = decodeCommunityReadResponse("/api/community/channels/forum_1/messages", "POST", response, {
      profiles: messageProfilesFixture([opener]),
      contractVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "forum_1",
      message: opener,
      deduped: true,
      threadId: child.id,
      thread: child,
      initialReply: {
        message: reply,
        profiles: messageProfilesFixture([reply]),
        deduped: true,
      },
    })
    mocks.api.mockResolvedValueOnce(posted)
    await act(async () => {
      await view.view.result.current.create.mutateAsync({ nonce: "dedup_1", channelId: "forum_1", name: "Retry title", content: "Retry body" })
    })
    expect(view.client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("p_dedup") })).toHaveLength(0)
  })
  it("publishes the actual returned opener and linked child before the reply settles", async () => {
    const view = await setup(), held = deferred()
    const { opener, replied } = mockForumCreation("create_1", "New post", "Body", held)
    let request!: Promise<unknown>
    await act(() => { request = view.view.result.current.create.mutateAsync({ nonce: "create_1", channelId: "forum_1", name: "New post", content: "Body" }) })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3))
    expect(view.registry.collections.messages.get(opener.id)).toMatchObject({ channelId: "forum_1", content: "New post", clientNonce: "create_1:opener", seq: 40 })
    expect(view.registry.collections.channels.get("p_new")).toMatchObject({ serverId: "server_1", parentChannelId: "forum_1", parentMessageId: opener.id, name: "New post", type: "thread" })
    await act(async () => { held.resolve(replied); await request })
    expect(view.registry.collections.messages.get("opener_p2")).toBeDefined()
  })
  it("reserves attachment IDs for both messages and broadcasts mentionType on the opener", async () => {
    const view = await setup(), attachments = [{ id: "att_1", filename: "abc.png", contentType: "image/png", size: 100, width: 10, height: 10 }]
    mockForumCreation("command_1", "heads up", "Heads up @everyone")
    await act(async () => { await view.view.result.current.create.mutateAsync({ nonce: "command_1", channelId: "forum_1", name: "heads up", content: "Heads up @everyone", attachments, mentionType: "everyone" }) })
    expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({
      content: "heads up",
      attachments: ["att_1"],
      mentionType: "everyone",
      nonce: "command_1:opener",
      initialReply: { content: "Heads up @everyone", attachments: ["att_1"], nonce: "command_1:reply" },
    })
    expect(JSON.parse(mocks.api.mock.calls[2][1].body).attachments).toEqual(["att_1"])
  })
  it("invalidates the original composed forum list on success", async () => {
    const view = await setup()
    mockForumCreation("command_1", "n", "c")
    await act(async () => { await view.view.result.current.create.mutateAsync({ nonce: "command_1", channelId: "forum_1", name: "n", content: "c" }) })
    expect(view.client.getQueryState(communityKeys.channelMessages("forum_1"))?.isInvalidated).toBe(true)
    expect(view.client.getQueryState(communityKeys.forumFeed("forum_1", null))?.isInvalidated).toBe(true)
  })
  it("records first_human_message activation with thread surface when creating a forum post", async () => {
    const analytics = await import("@/lib/product-analytics")
    const capture = vi.spyOn(analytics, "captureFirstHumanMessage").mockImplementation(() => {})
    try {
      const view = await setup()
      mockForumCreation("command_fhm", "First forum post", "Hello forum")
      await act(async () => { await view.view.result.current.create.mutateAsync({ nonce: "command_fhm", channelId: "forum_1", name: "First forum post", content: "Hello forum" }) })
      expect(capture).toHaveBeenCalledExactlyOnceWith("viewer", "thread", expect.any(Function))
      const guard = capture.mock.calls[0]![2]!
      expect(() => guard()).not.toThrow()
      await view.registry.cleanup()
      expect(() => guard()).toThrow()
    } finally {
      capture.mockRestore()
    }
  })
  it("probes cold-boot protection before choosing 2-step signed vs 1-step forum creation", async () => {
    const viewProtected = await setup()
    resetOwnerStubForTest()
    mocks.api.mockResolvedValueOnce({
      inventory: { rootKeyId: "rk_forum_1", revocationRev: 1, trustedDevices: [] },
      revocationList: null,
    })
    mockForumCreation("cold_prot", "Protected post", "Protected body")
    const attachments = [{
      id: "att_1",
      filename: "note.txt",
      contentType: "text/plain",
      size: 5,
      url: "https://example.test/att_1",
    }]
    await act(async () => {
      await viewProtected.view.result.current.create.mutateAsync({
        nonce: "cold_prot",
        channelId: "forum_1",
        name: "Protected post",
        content: "Protected body",
        attachments,
      })
    })
    expect(mocks.api.mock.calls[0]?.[0]).toBe("/api/community/owner-security/inventory")
    expect(mocks.api.mock.calls[1]?.[0]).toBe("/api/community/channels/forum_1/messages")
    const protOpenerBody = JSON.parse(String(mocks.api.mock.calls[1]?.[1]?.body))
    expect(protOpenerBody).toEqual({ content: "Protected post", nonce: "cold_prot:opener" })
    expect(mocks.api.mock.calls[3]?.[0]).toBe("/api/community/channels/p_new/messages")
    expect(JSON.parse(String(mocks.api.mock.calls[3]?.[1]?.body))).toEqual({
      content: "Protected body",
      attachments: ["att_1"],
      nonce: "cold_prot:reply",
    })
    await viewProtected.registry.cleanup()

    mocks.api.mockReset()
    const viewUnprotected = await setup()
    resetOwnerStubForTest()
    const opener = messageResourceFixture({
      id: "created-opener-cold-unprot",
      channelId: "forum_1",
      seq: 43,
      content: "Fast cold post",
      authorId: "viewer",
      authorName: "Viewer",
      authorAvatarVersion: 0,
      clientNonce: "cold_unprot:opener",
    })
    const child = channelResourceFixture({
      id: "p_cold_fast",
      serverId: "server_1",
      type: "thread",
      parentChannelId: "forum_1",
      parentMessageId: opener.id,
      name: "Fast cold post",
      messageCount: 1,
      lastMessageAt: "2026-10-09T01:00:00.000Z",
    })
    const reply = messageResourceFixture({
      id: "created-reply-cold-unprot",
      channelId: child.id,
      seq: 1,
      content: "Fast cold body",
      authorId: "viewer",
      authorName: "Viewer",
      authorAvatarVersion: 0,
      clientNonce: "cold_unprot:reply",
      createdAt: "2026-10-09T01:00:00.000Z",
    })
    const hdr = new Response(null, {
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })
    const posted = decodeCommunityReadResponse(
      "/api/community/channels/forum_1/messages",
      "POST",
      hdr,
      {
        profiles: messageProfilesFixture([opener]),
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "forum_1",
        message: opener,
        deduped: false,
        threadId: child.id,
        thread: child,
        initialReply: {
          message: reply,
          profiles: messageProfilesFixture([reply]),
          deduped: false,
        },
      },
    )
    mocks.api
      .mockResolvedValueOnce({
        inventory: { rootKeyId: null, revocationRev: 0, trustedDevices: [] },
        revocationList: null,
      })
      .mockResolvedValueOnce(posted)
    await act(async () => {
      const res = await viewUnprotected.view.result.current.create.mutateAsync({
        nonce: "cold_unprot",
        channelId: "forum_1",
        name: "Fast cold post",
        content: "Fast cold body",
      })
      expect(res.threadId).toBe("p_cold_fast")
    })
    expect(mocks.api).toHaveBeenCalledTimes(2)
    expect(mocks.api.mock.calls[0]?.[0]).toBe("/api/community/owner-security/inventory")
    expect(JSON.parse(String(mocks.api.mock.calls[1]?.[1]?.body))).toEqual({
      content: "Fast cold post",
      nonce: "cold_unprot:opener",
      initialReply: { content: "Fast cold body", nonce: "cold_unprot:reply" },
    })
    await viewUnprotected.registry.cleanup()
  })
})

describe("Native forum tag transactions", () => {
  it.each(["refetch", "initial"] as const)("refreshes the catalog when an older %s read spans an archive ACK", async (kind) => {
    const stale = deferred()
    let reads = 0, oldSignal: AbortSignal | undefined
    mocks.api.mockImplementation((path, options) => {
      if (path === "/api/community/channels/forum_1/messages/tags") {
        reads += 1
        if (reads === (kind === "initial" ? 1 : 2)) {
          oldSignal = options?.signal
          return stale.promise
        }
        return Promise.resolve({ tags: kind === "refetch" && reads === 1 ? ["bug"] : ["archived", "bug"] })
      }
      if (options?.method === "PUT") return Promise.resolve({ tags: ["bug", "archived"] })
      throw new Error(`Unexpected request: ${path}`)
    })
    const view = await setup(undefined, true)
    let oldRead: Promise<void> | undefined
    if (kind === "refetch") {
      await waitFor(() => expect(view.view.result.current.catalog.data?.tags).toEqual(["bug"]))
      await act(() => { oldRead = view.client.refetchQueries({ queryKey: communityKeys.forumTags("forum_1"), exact: true }) })
      await waitFor(() => expect(reads).toBe(2))
    } else {
      await waitFor(() => expect(reads).toBe(1))
      expect(view.view.result.current.catalog.data).toBeUndefined()
    }
    await act(async () => { await view.view.result.current.tags.mutateAsync(tagInput) })
    await act(async () => { stale.resolve({ tags: ["bug"] }); await oldRead })
    await waitFor(() => expect(view.view.result.current.catalog.data?.tags).toEqual(["archived", "bug"]))
    expect(oldSignal?.aborted).toBe(true)
    expect(view.view.result.current.all.map(({ id }) => id)).not.toContain("p2")
  })

  it("does not cancel or invalidate a replacement catalog read after an older command ACK", async () => {
    mocks.api.mockResolvedValue({ tags: ["bug"] })
    const view = await setup(undefined, true)
    await waitFor(() => expect(view.view.result.current.catalog.data?.tags).toEqual(["bug"]))
    const pending = await begin(view, "tags"), key = communityKeys.forumTags("forum_1"), held = deferred()
    let replacementSignal: AbortSignal | undefined, replacementRead!: Promise<{ tags: string[] }>
    await act(() => {
      view.client.removeQueries({ queryKey: key, exact: true })
      replacementRead = view.client.query({ queryKey: key, queryFn: ({ signal }) => {
        replacementSignal = signal
        return held.promise as Promise<{ tags: string[] }>
      } })
    })
    const replacement = view.client.getQueryCache().find({ queryKey: key, exact: true })
    await act(async () => { pending.held.resolve({ tags: ["bug", "archived"] }); await pending.request })
    expect(replacementSignal?.aborted).toBe(false)
    expect(replacement?.state.isInvalidated).toBe(false)
    await act(async () => { held.resolve({ tags: ["replacement"] }); await replacementRead })
    expect(view.client.getQueryCache().find({ queryKey: key, exact: true })).toBe(replacement)
    expect(view.client.getQueryData(key)).toEqual({ tags: ["replacement"] })
  })

  it("does not refresh a catalog after its command view retires", async () => {
    mocks.api.mockResolvedValue({ tags: ["bug"] })
    const view = await setup(undefined, true)
    await waitFor(() => expect(view.view.result.current.catalog.data?.tags).toEqual(["bug"]))
    const key = communityKeys.forumTags("forum_1"), successful = view.client.getQueryData(key)
    const updatedAt = view.client.getQueryState(key)!.dataUpdatedAt
    const tags = [...view.registry.collections.channels.get("p2")!.tags!]
    expect(successful).toEqual({ tags: ["bug"], observed: true })
    const pending = await begin(view, "tags")
    await act(() => view.view.unmount())
    await act(async () => { pending.held.resolve({ tags: ["bug", "archived", "late"] }); await pending.request })
    expect(mocks.api.mock.calls.filter(([path]) => path.endsWith("/messages/tags"))).toHaveLength(1)
    expect(view.client.getQueryData(key)).toBe(successful)
    expect(view.client.getQueryData(key)).toEqual({ tags: ["bug"], observed: true })
    expect(view.client.getQueryState(key)!.dataUpdatedAt).toBe(updatedAt)
    expect(view.registry.collections.channels.get("p2")?.tags).toEqual(tags)
  })

  it("does not publish an old opener ACK onto a reused child identity", async () => {
    const view = await setup(["p2"]), { held, request } = await begin(view, "tags", { ...tagInput, openerMessageId: "retired_opener" })
    expect(view.registry.collections.channels.get("p2")).toMatchObject({ parentMessageId: "opener_p2", tags: ["bug"] })
    await act(async () => { held.resolve({ tags: ["bug", "archived"] }); await request })
    await waitFor(() => expect(view.registry.collections.channels.get("p2")).toMatchObject({ parentMessageId: "opener_p2", tags: ["bug"], archived: false }))
    expect(view.memberships()).toContain("notify")
  })
  it("PUTs normalized tags and invalidates every original message/feed variant and tag list", async () => {
    const view = await setup(); mocks.api.mockResolvedValueOnce({ tags: ["bug", "p0"] })
    await act(async () => { await view.view.result.current.tags.mutateAsync({ ...tagInput, tags: [" Bug ", "P0", "bug"] }) })
    expect(mocks.api).toHaveBeenCalledWith("/api/community/messages/opener_p2/tags", expect.objectContaining({ method: "PUT", body: JSON.stringify({ tags: ["bug", "p0"] }), authenticationAccount: "viewer", signal: expect.any(AbortSignal) }))
    for (const key of [communityKeys.channelMessages("forum_1"), [...communityKeys.channelMessages("forum_1"), "tag", "bug"], communityKeys.forumFeed("forum_1", null), communityKeys.forumFeed("forum_1", "bug"), communityKeys.forumTags("forum_1")]) expect(view.client.getQueryState(key)?.isInvalidated).toBe(true)
  })
  it("uses atomic DELETE /messages/:id/tags/:tag for removeTag and preserves unhydrated server tags", async () => {
    const view = await setup(["p2"])
    await act(() => {
      publishCommunityForumTags(view.client, "p2", ["archived"], {
        token: captureCommunityLiveSnapshotToken(view.client),
        signal: undefined,
      })
    })
    mocks.api.mockResolvedValueOnce({ tags: ["bug", "roadmap"] })
    let result!: unknown
    await act(async () => {
      result = await view.view.result.current.tags.mutateAsync({
        ...tagInput,
        previousTags: [],
        removeTag: "archived",
      })
    })
    expect(mocks.api).toHaveBeenCalledWith(
      "/api/community/messages/opener_p2/tags/archived",
      expect.objectContaining({ method: "DELETE", authenticationAccount: "viewer" }),
    )
    expect(result).toEqual({ tags: ["bug", "roadmap"] })
    expect(view.registry.collections.channels.get("p2")).toMatchObject({
      tags: ["bug", "roadmap"],
      archived: false,
    })
  })
  it("hides the exact canonical post before archive PUT settles and retains siblings", async () => {
    const view = await setup(), { held, request } = await begin(view, "tags")
    await waitFor(() => expect(view.view.result.current.all.map(({ id }) => id)).toEqual(["before", "after"]))
    expect(view.view.result.current.archived.map(({ id }) => id)).toEqual(["p2"])
    await act(async () => { held.resolve({ tags: ["bug", "archived"] }); await request })
    expect(view.view.result.current.all.map(({ id }) => id)).toEqual(["before", "after"])
  })
  it("restores only the failed canonical slice while preserving updated and inserted siblings", async () => {
    const view = await setup(), { held, request } = await begin(view, "tags")
    await act(() => {
      publishCommunityForumTags(view.client, "before", ["updated"], { token: captureCommunityLiveSnapshotToken(view.client), signal: undefined })
      view.seed(["concurrent"], true)
    })
    await act(async () => { held.reject(new Error("403")); await request })
    await waitFor(() => expect(new Set(view.view.result.current.all.map(({ id }) => id))).toEqual(new Set(["before", "p2", "after", "concurrent"])))
    expect(view.view.result.current.channels.get("before")?.tags).toEqual(["updated"])
    expect(view.view.result.current.channels.get("p2")?.tags).toEqual(["bug"])
  })
  it("keeps a newer confirmed archive through older failure and a concurrent unarchive rollback", async () => {
    const view = await setup(["p2"]), { held, request } = await begin(view, "tags"), newer = deferred()
    await act(() => publishCommunityForumTags(view.client, "p2", ["bug", "archived"], { token: captureCommunityLiveSnapshotToken(view.client), signal: undefined }))
    mocks.api.mockReturnValueOnce(newer.promise)
    let newerRequest!: Promise<unknown>
    await act(() => { newerRequest = view.view.result.current.tags.mutateAsync({ ...tagInput, previousTags: ["bug", "archived"], tags: ["bug"] }).catch((error) => error) })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2))
    await act(async () => { held.reject(new Error("older failed")); await request })
    await waitFor(() => { expect(mocks.api).toHaveBeenCalledTimes(2); expect(view.view.result.current.archived).toEqual([]); expect(view.view.result.current.all.map(({ id }) => id)).toEqual(["p2"]) })
    await act(async () => { newer.reject(new Error("newer failed")); await newerRequest })
    await waitFor(() => { expect(view.view.result.current.archived.map(({ id }) => id)).toEqual(["p2"]); expect(view.view.result.current.all).toEqual([]) })
  })
  it("preserves notify membership after archive success while hiding from sidebar via archived flag", async () => {
    const view = await setup(); mocks.api.mockResolvedValueOnce({ tags: ["bug", "archived"] })
    await act(async () => { await view.view.result.current.tags.mutateAsync(tagInput) })
    expect(getForumSidebarBase(view.client, "server_1").threads.map(({ id }) => id).sort()).toEqual(["after", "before"])
    expect(view.memberships()).toEqual(["access", "notify"])
    expect(view.registry.collections.channels.get("p2")?.archived).toBe(true)
  })
  it("restores a participant post on unarchive without fabricating notify for a non-participant", async () => {
    const view = await setup()
    await act(() => { publishCommunityForumTags(view.client, "p2", ["bug", "archived"], { token: captureCommunityLiveSnapshotToken(view.client), signal: undefined }) })
    expect(getForumSidebarBase(view.client, "server_1").threads.map(({ id }) => id).sort()).toEqual(["after", "before"])
    mocks.api.mockResolvedValueOnce({ tags: ["bug"] })
    await act(async () => { await view.view.result.current.tags.mutateAsync({ ...tagInput, previousTags: ["bug", "archived"], tags: ["bug"] }) })
    expect(getForumSidebarBase(view.client, "server_1").threads.map(({ id }) => id).sort()).toEqual(["after", "before", "p2"])
    expect(view.memberships()).toEqual(["access", "notify"])

    // Non-participant (no notify row) unarchiving must NOT fabricate notify or add to sidebar.
    await act(() => {
      publishCommunityForumTags(view.client, "p2", ["bug", "archived"], { token: captureCommunityLiveSnapshotToken(view.client), signal: undefined })
      removeCanonicalCommunityChannelMembership(view.client, "p2", "notify")
    })
    mocks.api.mockResolvedValueOnce({ tags: ["bug"] })
    await act(async () => { await view.view.result.current.tags.mutateAsync({ ...tagInput, previousTags: ["bug", "archived"], tags: ["bug"] }) })
    expect(getForumSidebarBase(view.client, "server_1").threads.map(({ id }) => id).sort()).toEqual(["after", "before"])
    expect(view.memberships()).toEqual(["access"])
  })
  it("uses normalized returned tags and leaves sidebar neutral without an authoritative transition", async () => {
    const view = await setup(), before = getForumSidebarBase(view.client, "server_1"), memberships = view.memberships()
    mocks.api.mockResolvedValueOnce({ tags: [" BUG "] })
    let result!: unknown
    await act(async () => { result = await view.view.result.current.tags.mutateAsync({ ...tagInput, tags: ["archived"] }) })
    expect(result).toEqual({ tags: ["bug"] })
    expect(getForumSidebarBase(view.client, "server_1")).toEqual(before)
    expect(view.memberships()).toEqual(memberships)
    expect(view.client.getQueryState(communityKeys.forumSidebarThreads("server_1"))?.isInvalidated).toBe(false)
  })
  it("leaves original message windows, tag list and sidebar intact when PUT fails", async () => {
    const view = await setup(), keys = [communityKeys.channelMessages("forum_1"), communityKeys.forumFeed("forum_1", null), communityKeys.forumTags("forum_1"), communityKeys.forumSidebarThreads("server_1")]
    const before = keys.map((key) => view.client.getQueryData(key)), sidebar = getForumSidebarBase(view.client, "server_1")
    mocks.api.mockRejectedValueOnce(new Error("500"))
    await act(async () => { await view.view.result.current.tags.mutateAsync({ ...tagInput, tags: [] }).catch(() => undefined) })
    keys.forEach((key, index) => { expect(view.client.getQueryData(key)).toEqual(before[index]); expect(view.client.getQueryState(key)?.isInvalidated).toBe(false) })
    expect(getForumSidebarBase(view.client, "server_1")).toEqual(sidebar)
  })
})

describe("Native forum post deletion", () => {
  it("clears local stream, unread and active route once without requiring a self WS frame", async () => {
    const view = await setup()
    const disk = vi.spyOn(view.registry, "retireReadingDisk").mockResolvedValue(undefined)
    await act(() => {
      seedCommunityAttentionScope(view.client, { channelId: "p2", serverId: "server_1", seq: 1 })
      view.runtime.ui.actions.setCurrentServerId("server_1"); view.runtime.ui.actions.setCurrentChannelId("p2")
      view.runtime.ui.actions.registerUiHandlers({ replacePath: view.navigate })
      const message = messageResourceFixture({
        id: "opener_p2",
        channelId: "forum_1",
        seq: 1,
        type: "chat",
        authorId: "u1",
        authorName: "Alice",
        content: "Post",
      })
      view.runtime.messageStream.actions.dispatch(
        { kind: "channel", id: "forum_1", serverId: "server_1" },
        { type: "wsMessage", message },
      )
      view.runtime.messageStream.actions.dispatch(
        { kind: "channel", id: "p2", serverId: "server_1" },
        { type: "wsMessage", message: { ...message, id: "reply_1", channelId: "p2" } },
      )
    })
    const { held, request } = await begin(view, "remove")
    await act(async () => { held.resolve(); await request })
    expect(view.runtime.messageStream.get().entries.has("channel:p2")).toBe(false)
    expect(getMessageStreamState(view.client, { kind: "channel", id: "forum_1", serverId: "server_1" }).liveIds.includes("opener_p2")).toBe(false)
    expect(view.runtime.ui.get()).toMatchObject({ currentChannelId: "forum_1" })
    expect(view.registry.collections.channels.has("p2")).toBe(false)
    expect(mocks.clearLastChannel).toHaveBeenCalledOnce()
    expect(view.navigate).toHaveBeenCalledOnce()
    expect(view.navigate).toHaveBeenCalledWith("/c/channels/server_1/forum_1")
    expect(Boolean(view.registry.collections.attentionScopes.get("p2")?.ordinaryUnread)).toBe(false)
    expect(Boolean(view.registry.collections.attentionScopes.get("p2")?.ordinaryUnread)).toBe(false)
    await act(() => applyForumPostUnitClientEffects(view.client, { serverId: "server_1", forumChannelId: "forum_1", childChannelId: "p2", openerMessageId: "opener_p2" }))
    expect(mocks.clearLastChannel).toHaveBeenCalledOnce(); expect(view.navigate).toHaveBeenCalledOnce()
    expect(disk).toHaveBeenCalledOnce()
    expect(disk).toHaveBeenCalledWith(new Set(["p2"]), true)
  })
  it("optimistically hides both canonical post identities and DELETEs the exact opener", async () => {
    const view = await setup(), { held, request } = await begin(view, "remove")
    await waitFor(() => { expect(view.view.result.current.all.map(({ id }) => id)).toEqual(["before", "after"]); expect(view.view.result.current.messages?.has("opener_p2")).toBe(false) })
    await act(async () => { held.resolve(); await request })
    expect(mocks.api).toHaveBeenCalledWith("/api/community/messages/opener_p2", expect.objectContaining({ method: "DELETE", authenticationAccount: "viewer", signal: expect.any(AbortSignal) }))
    expect(view.view.result.current.channels.has("p2")).toBe(false)
    expect(getForumSidebarBase(view.client, "server_1").threads.some(({ id }) => id === "p2")).toBe(false)
    expect(view.client.getQueryState(communityKeys.channelMessages("forum_1"))?.isInvalidated).toBe(true)
    expect(view.client.getQueryState(communityKeys.forumFeed("forum_1", null))?.isInvalidated).toBe(true)
  })
  it("restores canonical post/sidebar and exact original ID windows on DELETE failure", async () => {
    const view = await setup()
    seedCommunityAttentionScope(view.client, { channelId: "p2", serverId: "server_1", seq: 1 })
    const keys = [communityKeys.channelMessages("forum_1"), communityKeys.forumFeed("forum_1", null), communityKeys.forumSidebarThreads("server_1")], before = keys.map((key) => view.client.getQueryData(key)), sidebar = getForumSidebarBase(view.client, "server_1")
    const { held, request } = await begin(view, "remove")
    await waitFor(() => expect(view.view.result.current.channels.has("p2")).toBe(false))
    await act(async () => { held.reject(new Error("500")); await request })
    await waitFor(() => expect(view.view.result.current.all.map(({ id }) => id)).toEqual(["before", "p2", "after"]))
    keys.forEach((key, index) => expect(view.client.getQueryData(key)).toEqual(before[index]))
    expect(getForumSidebarBase(view.client, "server_1")).toEqual(sidebar)
    expect(Boolean(view.registry.collections.attentionScopes.get("p2")?.ordinaryUnread)).toBe(true)
    expect(Boolean(view.registry.collections.attentionScopes.get("p2")?.ordinaryUnread)).toBe(true)
  })
})

describe("Native forum partition and transaction controls", () => {
  const ids = (view: View, filter: "all" | "bug" | "archived" = "all") => view.view.result.current[filter].map(({ id }) => id)
  async function window(view: View, filter: string | null, pages: string[][], pageParams: (string | null)[] = pages.map((_, index) => index ? `cursor_${index}` : null)) {
    await act(() => view.client.setQueryData(communityKeys.forumFeed("forum_1", filter), { pages: pages.map((rows) => forumFeedWindow(normalizeThreadResources("forum_1", wire(rows)))), pageParams }))
  }
  async function wsTags(view: View, tags: string[], id = "p2") {
    const event = {
      type: "community:channel.update",
      serverId: "server_1",
      channelId: id,
      changes: { tags },
    } as unknown as Parameters<typeof projectCommunityWsEventToDb>[1]
    await act(() => projectCommunityWsEventToDb(view.client, event))
  }
  async function second(view: View, input = { ...tagInput, tags: ["help"] }) {
    const held = deferred(), count = mocks.api.mock.calls.length
    mocks.api.mockReturnValueOnce(held.promise)
    let request!: Promise<unknown>
    await act(() => { request = view.view.result.current.tags.mutateAsync(input).catch((error) => error) })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(count + 1))
    return { held, request }
  }
  it("matches the authoritative All, ordinary, and Archived partitions", () => {
    for (const [filter, tags, matches] of [[null, ["bug"], true], ["bug", ["bug"], true], ["help", ["bug"], false], [null, ["bug", "archived"], false], ["bug", ["bug", "archived"], false], ["archived", ["bug", "archived"], true]] as const) {
      expect(forumFeedMatchesTags(filter, tags)).toBe(matches)
    }
  })
  it("removes Archive and Unarchive source rows without inserting a destination rank", async () => {
    const view = await setup(["p2"])
    await window(view, "archived", [[]])
    const first = await begin(view, "tags")
    await waitFor(() => expect(ids(view)).toEqual([]))
    expect(ids(view, "archived")).toEqual([])
    await act(async () => { first.held.resolve({ tags: ["bug", "archived"] }); await first.request })
    await window(view, null, [[]]); await window(view, "archived", [["p2"]])
    await waitFor(() => expect(ids(view, "archived")).toEqual(["p2"]))
    const next = await second(view, { ...tagInput, previousTags: ["bug", "archived"], tags: ["bug"] })
    await waitFor(() => expect(ids(view, "archived")).toEqual([]))
    await act(async () => { next.held.resolve({ tags: ["bug"] }); await next.request })
    expect(ids(view)).toEqual([])
  })
  it("patches authoritative tags on an already warm destination row", async () => {
    const view = await setup(["p2"]), pending = await begin(view, "tags")
    await waitFor(() => expect(ids(view, "archived")).toEqual(["p2"]))
    await act(async () => { pending.held.resolve({ tags: ["archived", "p0"] }); await pending.request })
    expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["archived", "p0"])
    expect(ids(view, "archived")).toEqual(["p2"])
  })
  it("merges only the rolled-back canonical slice and preserves concurrent siblings", async () => {
    const view = await setup(), pending = await begin(view, "tags")
    await act(() => view.seed(["concurrent"], true))
    await wsTags(view, ["help"], "before")
    await act(async () => { pending.held.reject(new Error("denied")); await pending.request })
    await waitFor(() => expect(ids(view)).toEqual(["concurrent", "before", "p2", "after"]))
    expect(view.registry.collections.channels.get("before")?.tags).toEqual(["help"])
  })
  it("prevents an older command from rolling back a newer exact intent", async () => {
    const view = await setup(["p2"]), first = await begin(view, "tags"), next = await second(view)
    await waitFor(() => expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["help"]))
    await act(async () => { first.held.reject(new Error("old failure")); await first.request })
    expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["help"])
    await act(async () => { next.held.resolve({ tags: ["help"] }); await next.request })
    expect(ids(view)).toEqual(["p2"])
  })
  it("carries the original canonical rollback through a repeated programmatic intent", async () => {
    const view = await setup(["p2"]), first = await begin(view, "tags"), next = await second(view)
    await act(async () => { first.held.reject(new Error("old failure")); await first.request })
    await act(async () => { next.held.reject(new Error("new failure")); await next.request })
    await waitFor(() => expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["bug"]))
    expect(ids(view, "bug")).toEqual(["p2"])
  })
  it("retains an authoritative non-archive response in its moved cursor page", async () => {
    const view = await setup(), pending = await begin(view, "tags")
    await window(view, null, [["before"], ["p2", "after"]], [null, "moved_cursor"])
    await act(async () => { pending.held.resolve({ tags: ["bug"] }); await pending.request })
    await waitFor(() => expect(ids(view)).toEqual(["before", "p2", "after"]))
    expect(view.client.getQueryData<InfiniteData<ForumFeedPage>>(communityKeys.forumFeed("forum_1", null))?.pageParams).toEqual([null, "moved_cursor"])
  })
  it("leaves non-partition cache data intact and never restores a replaced cursor window", async () => {
    const view = await setup(["p2"]), other = { value: "outside partition" }
    view.client.setQueryData(communityKeys.forumFeeds("forum_1"), other)
    const pending = await begin(view, "tags")
    await window(view, null, [[]], ["replacement_cursor"])
    await act(async () => { pending.held.reject(new Error("denied")); await pending.request })
    await waitFor(() => expect(ids(view)).toEqual([]))
    expect(view.client.getQueryData(communityKeys.forumFeeds("forum_1"))).toBe(other)
    expect(view.client.getQueryData<InfiniteData<ForumFeedPage>>(communityKeys.forumFeed("forum_1", null))?.pageParams).toEqual(["replacement_cursor"])
  })
  it("ignores an older success while a newer exact command is active", async () => {
    const view = await setup(["p2"]), first = await begin(view, "tags"), next = await second(view, { ...tagInput, tags: ["bug"] })
    await act(async () => { first.held.resolve({ tags: ["bug", "archived"] }); await first.request })
    expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["bug"])
    expect(ids(view, "archived")).toEqual([])
    await act(async () => { next.held.resolve({ tags: ["bug"] }); await next.request })
    expect(ids(view)).toEqual(["p2"])
  })
  it("settles different posts independently", async () => {
    const view = await setup(["p2", "other"]), first = await begin(view, "tags")
    const next = await second(view, { ...tagInput, threadId: "other", openerMessageId: "opener_other" })
    await waitFor(() => expect(ids(view)).toEqual([]))
    await act(async () => { first.held.reject(new Error("first denied")); await first.request })
    expect(ids(view)).toEqual(["p2"])
    await act(async () => { next.held.resolve({ tags: ["bug", "archived"] }); await next.request })
    expect(ids(view)).toEqual(["p2"])
  })
  it("requires the canonical opener and never hides a reused child identity", async () => {
    const view = await setup(["p2"]), pending = await begin(view, "tags", { ...tagInput, openerMessageId: "retired_opener" })
    expect(ids(view)).toEqual(["p2"])
    await act(async () => { pending.held.resolve({ tags: ["archived"] }); await pending.request })
    expect(ids(view)).toEqual(["p2"])
    expect(view.registry.collections.channels.get("p2")?.parentMessageId).toBe("opener_p2")
  })
  it("projects WS membership only through the canonical opener identity", async () => {
    const view = await setup(["p2"])
    const invalid = forumFeedWindow(normalizeThreadResources("forum_1", wire(["p2"])))
    invalid.threads[0].openerMessageId = "retired_opener"
    await act(() => view.client.setQueryData(communityKeys.forumFeed("forum_1", "bug"), { pages: [invalid], pageParams: [null] }))
    await waitFor(() => expect(ids(view, "bug")).toEqual([]))
    await wsTags(view, ["archived"])
    await waitFor(() => expect(ids(view)).toEqual([]))
    expect(ids(view, "archived")).toEqual(["p2"])
  })
  it("does not manufacture opener evidence for a malformed transport window", async () => {
    const view = await setup(["p2"]), invalid = forumFeedWindow(normalizeThreadResources("forum_1", wire(["p2"])))
    invalid.threads[0].openerMessageId = null
    await act(() => view.client.setQueryData(communityKeys.forumFeed("forum_1", null), { pages: [invalid], pageParams: ["invalid_cursor"] }))
    await waitFor(() => expect(ids(view)).toEqual([]))
    await wsTags(view, ["archived"])
    expect(view.client.getQueryData<InfiniteData<ForumFeedPage>>(communityKeys.forumFeed("forum_1", null))?.pages[0].threads[0].openerMessageId).toBeNull()
  })
  it("keeps a local optimistic intent dominant over an intervening WS frame", async () => {
    const view = await setup(["p2"]), pending = await begin(view, "tags")
    await wsTags(view, ["help"])
    expect(ids(view)).toEqual([])
    await act(async () => { pending.held.reject(new Error("denied")); await pending.request })
    await waitFor(() => expect(view.registry.collections.channels.get("p2")?.tags).toEqual(["help"]))
    expect(ids(view)).toEqual(["p2"])
  })
  it("removes a WS Unarchive from Archived without inventing an All rank", async () => {
    const view = await setup(["p2"])
    await wsTags(view, ["bug", "archived"]); await window(view, null, [[]])
    await waitFor(() => expect(ids(view, "archived")).toEqual(["p2"]))
    await wsTags(view, ["bug"])
    await waitFor(() => expect(ids(view, "archived")).toEqual([]))
    expect(ids(view)).toEqual([])
  })
  it("keeps every success notification frame removed through native transaction settlement", async () => {
    const view = await setup(["p2"]), pending = await begin(view, "tags")
    await waitFor(() => expect(ids(view)).toEqual([]))
    const removed = view.frames.findIndex((frame) => frame.pending && frame.all.length === 0)
    await act(async () => { pending.held.resolve({ tags: ["bug", "archived"] }); await pending.request })
    await waitFor(() => expect(view.view.result.current.tags.isPending).toBe(false))
    expect(removed).toBeGreaterThanOrEqual(0)
    expect(view.frames.slice(removed).every((frame) => !frame.all.includes("p2"))).toBe(true)
  })
  it("publishes rollback membership with the native terminal failure frame", async () => {
    const view = await setup(["p2"]), pending = await begin(view, "tags")
    await waitFor(() => expect(ids(view)).toEqual([]))
    const index = view.frames.length
    await act(async () => { pending.held.reject(new Error("denied")); await pending.request })
    await waitFor(() => expect(view.view.result.current.tags.isPending).toBe(false))
    const terminal = view.frames.slice(index).filter((frame) => !frame.pending)
    expect(terminal.length).toBeGreaterThan(0)
    expect(terminal.every((frame) => frame.all.includes("p2"))).toBe(true)
  })
})
