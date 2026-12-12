import { createElement, type PropsWithChildren } from "react"
import { renderToString } from "react-dom/server"
import { hydrateRoot } from "react-dom/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { forumConversationEntryFixture, seedConversationEntry } from "@/test/conversation-entry-fixtures"
import { useForumFeed } from "./use-forum-feed"
import { useUpdatePostTags } from "./mutations/forum"
import type { ForumFeedTransportPage } from "@/lib/community/channels/forum-feed-window"
import { communityKeys } from "@/lib/query-keys"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: api, toastApiError: vi.fn() }))

function entryFor(tag: string | null) {
  const entry = forumConversationEntryFixture("forum", "server")
  const id = tag ?? "all"
  entry.forumFeed!.threads[0] = { ...entry.forumFeed!.threads[0], id: `post-${id}`, archived: tag === "archived", parentMessageId: `opener-${id}` }
  entry.forumFeed!.included.messages[0] = { ...entry.forumFeed!.included.messages[0], id: `opener-${id}`, content: `${id} body` }
  entry.forumFeed!.included.tags = tag ? [{ messageId: `opener-${id}`, tag }] : []
  return entry
}

beforeEach(() => {
  localStorage.clear()
  api.mockReset().mockImplementation(async (path: string) => {
    if (path.endsWith("/messages/tags")) return { tags: ["archived", "bug"] }
    if (path.includes("/messages?entry=1")) return entryFor(new URL(path, "https://local").searchParams.get("tag"))
    throw new Error(`Unexpected request: ${path}`)
  })
})

describe("Forum initial selection authority", () => {
  it("keeps a selection while a restored observation is stale or fails, then accepts a current catalog", async () => {
    const owner = await createCommunityQueryOwner()
    localStorage.setItem("alook:forum-tag:forum", "bug")
    const key = communityKeys.forumTags("forum")
    owner.client.setQueryData(key, { tags: ["cached-only"], observed: false })
    const refreshError = new Error("offline")
    let reject!: (error: Error) => void
    api.mockImplementation((path: string) => path.endsWith("/messages/tags")
      ? new Promise((_resolve, fail) => { reject = fail })
      : Promise.resolve(entryFor(new URL(path, "https://local").searchParams.get("tag"))))
    const wrapper = ({ children }: PropsWithChildren) => <CommunityTestProvider {...owner}>{children}</CommunityTestProvider>
    const view = renderHook(() => useForumFeed("server", "forum"), { wrapper })
    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual(["post-bug"]))
    expect(view.result.current.availableTags).toEqual(["cached-only"])
    expect(view.result.current.tag).toBe("bug")
    await act(async () => { reject(refreshError) })
    await waitFor(() => expect(owner.client.getQueryState(key)?.error).toBe(refreshError))
    expect(view.result.current).toMatchObject({ tag: "bug", tagsKnown: true, tagsError: false, availableTags: ["cached-only"] })
    expect(localStorage.getItem("alook:forum-tag:forum")).toBe("bug")
    api.mockImplementation(async (path: string) => path.endsWith("/messages/tags") ? { tags: ["other"] } : entryFor(new URL(path, "https://local").searchParams.get("tag")))
    await act(async () => { await owner.client.invalidateQueries({ queryKey: key, exact: true }) })
    await waitFor(() => expect(view.result.current.tag).toBe("All"))
    expect(localStorage.getItem("alook:forum-tag:forum")).toBeNull()
    view.unmount()
  })

  it("waits for the current account before the first tag read and retries a confirmed failure", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, entryFor(null))
    owner.registry.bindAuthentication(() => undefined, async () => {})
    const path = "/api/community/channels/forum/messages/tags"
    const key = communityKeys.forumTags("forum")
    const tagRequests = () => api.mock.calls.filter(([url]) => url === path)
    let fail!: (error: Error) => void
    const firstRead = new Promise<never>((_resolve, reject) => { fail = reject })
    api.mockImplementation((url: string) => url === path
      ? firstRead
      : Promise.resolve(entryFor(new URL(url, "https://local").searchParams.get("tag"))))
    const wrapper = ({ children }: PropsWithChildren) => <CommunityTestProvider {...owner}>{children}</CommunityTestProvider>
    const view = renderHook(() => useForumFeed("server", "forum"), { wrapper })

    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual(["post-all"]))
    expect(owner.client.getQueryState(key)).toMatchObject({ status: "pending", fetchStatus: "idle", fetchFailureCount: 0 })
    expect(tagRequests()).toHaveLength(0)
    expect(view.result.current).toMatchObject({ tagsKnown: false, tagsError: false })

    act(() => {
      owner.registry.bindAuthentication(() => "viewer", async () => {})
      owner.registry.confirmAuthentication()
    })
    await waitFor(() => expect(tagRequests()).toHaveLength(1))
    expect(view.result.current).toMatchObject({ tagsKnown: false, tagsError: false })
    await act(async () => { fail(new Error("tag directory unavailable")) })
    await waitFor(() => expect(view.result.current).toMatchObject({ tagsKnown: false, tagsError: true }))

    api.mockImplementation(async (url: string) => url === path
      ? { tags: [] }
      : entryFor(new URL(url, "https://local").searchParams.get("tag")))
    await act(async () => { await view.result.current.retryTags() })
    await waitFor(() => expect(view.result.current).toMatchObject({ tagsKnown: true, tagsError: false, availableTags: [] }))
    expect(tagRequests()).toHaveLength(2)
    expect(view.result.current.posts.map(post => post.id)).toEqual(["post-all"])
    view.unmount()
  })

  it.each([
    { routeTag: "bug", stored: "archived", expected: "bug", requestTag: "bug" },
    { routeTag: "", stored: "archived", expected: "All", requestTag: null },
    { routeTag: null, stored: "archived", expected: "archived", requestTag: "archived" },
    { routeTag: null, stored: null, expected: "All", requestTag: null },
  ])("resolves URL=$routeTag and storage=$stored as $expected before requesting its entry", async ({ routeTag, stored, expected, requestTag }) => {
    const owner = await createCommunityQueryOwner()
    if (stored) localStorage.setItem("alook:forum-tag:forum", stored)
    const wrapper = ({ children }: PropsWithChildren) => <CommunityTestProvider {...owner}>{children}</CommunityTestProvider>
    const view = renderHook(() => useForumFeed("server", "forum", { routeTag }), { wrapper })
    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual([`post-${requestTag ?? "all"}`]))
    expect(view.result.current.tag).toBe(expected)
    const entries = api.mock.calls.map(([path]) => path as string).filter(path => path.includes("/messages?entry=1"))
    expect(entries).toHaveLength(1)
    expect(new URL(entries[0], "https://local").searchParams.get("tag")).toBe(requestTag)
    view.unmount()
  })

  it("restores the URL category after selecting another category and navigating back", async () => {
    const owner = await createCommunityQueryOwner()
    const onSelectTag = vi.fn()
    const wrapper = ({ children }: PropsWithChildren) => <CommunityTestProvider {...owner}>{children}</CommunityTestProvider>
    const view = renderHook(({ routeTag }) => useForumFeed("server", "forum", { routeTag, onSelectTag }), {
      wrapper, initialProps: { routeTag: "bug" },
    })
    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual(["post-bug"]))
    act(() => view.result.current.selectTag("archived"))
    expect(onSelectTag).toHaveBeenCalledWith("archived")
    view.rerender({ routeTag: "archived" })
    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual(["post-archived"]))
    view.rerender({ routeTag: "bug" })
    expect(view.result.current.tag).toBe("bug")
    await waitFor(() => expect(view.result.current.posts.map(post => post.id)).toEqual(["post-bug"]))
    expect(localStorage.getItem("alook:forum-tag:forum")).toBe("archived")
    view.unmount()
  })

  it("keeps the active and archived windows separate on warm filter switches", async () => {
    const owner = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => <CommunityTestProvider {...owner}>{children}</CommunityTestProvider>
    const view = renderHook(() => useForumFeed("server", "forum"), { wrapper })
    const ids = () => view.result.current.posts.map(post => post.id)
    await waitFor(() => expect(ids()).toEqual(["post-all"]))
    for (const tag of ["archived", "All", "archived"]) {
      act(() => view.result.current.selectTag(tag))
      const expected = tag === "All" ? "post-all" : "post-archived"
      expect(ids()).not.toContain(tag === "All" ? "post-archived" : "post-all")
      await waitFor(() => expect(ids()).toEqual([expected]))
      expect(view.result.current.tag).toBe(tag)
    }
    view.unmount()
  })

  it("hydrates an unknown stored selection without first displaying a qualified All window", async () => {
    const owner = await createCommunityQueryOwner()
    await seedConversationEntry(owner.client, entryFor(null))
    localStorage.setItem("alook:forum-tag:forum", "archived")
    const displayed: string[] = []
    function Probe() {
      const feed = useForumFeed("server", "forum")
      if (feed.posts.length) displayed.push(...feed.posts.map(post => post.id))
      return <span>{feed.selectionReady ? feed.posts.map(post => post.id).join("|") : "selection pending"}</span>
    }
    const tree = createElement(CommunityTestProvider, { ...owner }, createElement(Probe))
    const container = document.createElement("div")
    container.innerHTML = renderToString(tree)
    expect(container.textContent).toBe("selection pending")
    expect(displayed).toEqual([])
    document.body.appendChild(container)
    let root!: ReturnType<typeof hydrateRoot>
    try {
      await act(async () => { root = hydrateRoot(container, tree) })
      await waitFor(() => expect(container.textContent).toBe("post-archived"))
      expect(displayed.length).toBeGreaterThan(0)
      expect(displayed.every(id => id === "post-archived")).toBe(true)
    } finally { act(() => root.unmount()); container.remove() }
  })
})

async function setupPendingTagCommand(selected = "archived") {
  const owner = await createCommunityQueryOwner()
  let backendTags = ["bug", selected]
  let resolve!: (value: { tags: string[] }) => void, reject!: (error: Error) => void
  const held = new Promise<{ tags: string[] }>((done, fail) => { resolve = done; reject = fail })
  const page = (): ForumFeedTransportPage => {
    const feed = forumConversationEntryFixture("forum_1", "server_1", false).forumFeed!
    feed.threads[0] = { ...feed.threads[0], id: "post", name: "Post", archived: backendTags.includes("archived"), parentMessageId: "opener" }
    feed.included.messages[0] = { ...feed.included.messages[0], id: "opener", channelId: "forum_1", content: "Post" }
    feed.included.tags = backendTags.map((tag) => ({ messageId: "opener", tag }))
    return feed
  }
  api.mockImplementation((path: string, options?: { method?: string }) => {
    if (path.includes("/messages?entry=1")) {
      const filter = new URL(path, "https://local").searchParams.get("tag")
      const empty = filter === "archived" ? !backendTags.includes("archived") : backendTags.includes("archived") || !!filter && !backendTags.includes(filter)
      const entry = forumConversationEntryFixture("forum_1", "server_1", empty)
      if (!empty && entry.forumFeed) {
        entry.forumFeed.threads[0] = { ...entry.forumFeed.threads[0], id: "post", archived: backendTags.includes("archived"), parentMessageId: "opener" }
        entry.forumFeed.included.messages[0] = { ...entry.forumFeed.included.messages[0], id: "opener" }
        entry.forumFeed.included.tags = backendTags.map(tag => ({ messageId: "opener", tag }))
      }
      return Promise.resolve(entry)
    }
    if (options?.method === "PUT") return held
    if (path.endsWith("/messages/tags")) return Promise.resolve({ tags: [...backendTags] })
    if (path.includes("/threads?")) return Promise.resolve(page())
    throw new Error(`Unexpected request: ${path}`)
  })
  localStorage.setItem("alook:forum-tag:forum_1", selected)
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, children)
  const view = renderHook(() => ({ feed: useForumFeed("server_1", "forum_1"), command: useUpdatePostTags() }), { wrapper })
  await waitFor(() => expect(view.result.current.feed.posts.map(({ id }) => id)).toEqual(["post"]))
  const refreshCatalog = () => owner.client.refetchQueries({ queryKey: communityKeys.forumTags("forum_1"), exact: true })
  const setTags = (tags: string[]) => { backendTags = tags }
  const begin = async (forumChannelId = "forum_1") => {
    let request!: Promise<unknown>
    act(() => { request = view.result.current.command.mutateAsync({ serverId: "server_1", forumChannelId, threadId: "post", openerMessageId: "opener", previousTags: ["bug", selected], tags: ["bug"] }).catch((error) => error) })
    await waitFor(() => expect(api.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(true))
    return { request }
  }
  return { ...owner, view, refreshCatalog, setTags, resolve, reject, begin }
}

describe("Forum selection during native tag commands", () => {
  it.each(["success", "rollback"] as const)("keeps Archived selected while its last post is pending, then handles %s", async (outcome) => {
    const h = await setupPendingTagCommand()
    const { request } = await h.begin()
    await waitFor(() => expect(h.view.result.current.command.isPending).toBe(true))
    await waitFor(() => expect(h.view.result.current.feed.posts).toEqual([]))
    h.setTags(["bug"])
    await act(async () => { await h.refreshCatalog() })
    await waitFor(() => expect(h.view.result.current.feed.availableTags).toEqual(["bug"]))
    expect(h.view.result.current.feed.tag).toBe("archived")
    expect(h.view.result.current.feed.posts).toEqual([])
    expect(api.mock.calls.filter(([path]) => path.includes("/threads?")).every(([path]) => new URL(path, "https://local").searchParams.get("tag") === "archived")).toBe(true)
    if (outcome === "success") {
      await act(async () => { h.resolve({ tags: ["bug"] }); await request })
      await waitFor(() => expect(h.view.result.current.feed.tag).toBe("All"))
      await waitFor(() => expect(h.view.result.current.feed.posts.map(({ id }) => id)).toEqual(["post"]))
      expect(localStorage.getItem("alook:forum-tag:forum_1")).toBeNull()
    } else {
      h.setTags(["bug", "archived"])
      await act(async () => { await h.refreshCatalog(); h.reject(new Error("403")); await request })
      await waitFor(() => expect(h.view.result.current.command.isPending).toBe(false))
      expect(h.view.result.current.feed.tag).toBe("archived")
      await waitFor(() => expect(h.view.result.current.feed.posts.map(({ id }) => id)).toEqual(["post"]))
    }
  })

  it("still recovers a missing ordinary tag while another forum's command is pending", async () => {
    const h = await setupPendingTagCommand("removed")
    const { request } = await h.begin("forum_2")
    await waitFor(() => expect(h.view.result.current.command.isPending).toBe(true))
    h.setTags(["bug"])
    await act(async () => { await h.refreshCatalog() })
    await waitFor(() => expect(h.view.result.current.feed.tag).toBe("All"))
    await act(async () => { h.resolve({ tags: ["bug"] }); await request })
  })
})
