import "fake-indexeddb/auto"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { onlineManager } from "@tanstack/react-query"
import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, renderHook, waitFor, within } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture, fullResourceBundleFixture, messageReadPageFixture, messageResourceFixture, resourceBundleFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { captureCommunityLiveSnapshotToken, ingestAttentionSnapshot, ingestMessages, publishCommunityResourceBundle } from "@/lib/community-db/sync"
import { appendContiguousTailMessageToWindow } from "@/lib/community/messages/message-reconcile"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { messageWindowOptions } from "@/lib/community/messages/message-window"
import { communityKeys } from "@/lib/query-keys"
import { InboxUnreadMessages } from "@/components/community/shell/inbox/inbox-unread-messages"
import { InboxDeckCardScrollPreview } from "@/components/community/shell/inbox/inbox-unread-indicator"
import { InboxUnreadsSkeleton } from "@/components/community/shell/inbox/inbox-deck-placeholders"
import { ApiError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import { useInboxChannelMessages, useMarkInboxChannelRead } from "./use-inbox-channel-messages"
import { flushPendingReadIntents, getLocalReadingPosition, registerReadSurface, releaseReadSurface, submitReadIntent } from "./read-coordinator"

const mocks = vi.hoisted(() => ({ api: vi.fn(), reconcile: vi.fn() }))
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => mocks.api(...args) }))
vi.mock("@/lib/community/ws/read-state-reconciliation", () => ({ reconcileAccountReadState: (...args: unknown[]) => mocks.reconcile(...args) }))
beforeEach(() => { mocks.api.mockReset(); mocks.reconcile.mockReset().mockResolvedValue(undefined) })

async function setup() {
  const account = `inbox-card-${crypto.randomUUID()}`
  const owner = await createCommunityQueryOwner(account)
  const channels = [
    channelResourceFixture({ id: "parent", creatorId: account }),
    channelResourceFixture({ id: "child", type: "thread", parentChannelId: "parent", parentMessageId: "opener", creatorId: account }),
    channelResourceFixture({ id: "sibling", creatorId: account }),
    channelResourceFixture({ id: "dm", type: "dm", serverId: null, creatorId: account }),
  ]
  await publishCommunityResourceBundle(owner.client,
    fullResourceBundleFixture(account, [serverResourceFixture({ ownerId: account })], channels),
    { token: captureCommunityLiveSnapshotToken(owner.client) })
  await writeCommunityCollectionRows(owner.registry, "readStates", channels.map(channel => ({ channelId: channel.id, lastReadMessageId: `${channel.id}-2`, lastReadAt: "2026-10-01T00:00:02.000Z", lastReadSeq: 2, observedRevision: 0 })), row => row.channelId)
  await writeCommunityCollectionRows(owner.registry, "readStateClock", [{ id: "account", revision: 0 }], row => row.id)
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, children)
  return { ...owner, account, wrapper }
}

const row = (seq: number) => messageResourceFixture({ id: `m${seq}`, channelId: "parent", seq, authorId: "peer", createdAt: `2026-10-01T00:00:${String(seq).padStart(2, "0")}.000Z`, content: `Body ${seq}` })

const advancePreviewTime = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

async function waitForPreviewFailure(client: Awaited<ReturnType<typeof setup>>["client"], count: number) {
  await act(async () => {
    await vi.waitFor(() => expect(client.getQueryState(communityKeys.channelMessages("parent"))).toMatchObject({
      status: "error", fetchStatus: "idle", errorUpdateCount: count,
    }))
  })
  await advancePreviewTime(1)
  return client.getQueryState(communityKeys.channelMessages("parent"))!.errorUpdatedAt
}

describe("read-only Inbox channel messages", () => {
  it("projects only the unread interval and never advances any read state", async () => {
    const owner = await setup()
    mocks.api.mockResolvedValue(messageReadPageFixture({ messages: [row(1), row(3), row(4), row(6)], hasMore: false }))
    const view = renderHook(() => useInboxChannelMessages("parent", 5), { wrapper: owner.wrapper })
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(["m3", "m4"]))
    expect(mocks.api).toHaveBeenCalledOnce()
    expect(mocks.api.mock.calls[0]![0]).toBe("/api/community/channels/parent/messages?includeRefs=1")
    expect(mocks.api.mock.calls[0]![1]?.method).toBeUndefined()
    expect(mocks.reconcile).not.toHaveBeenCalled()
    for (const channelId of ["parent", "child", "sibling", "dm"]) expect(owner.registry.collections.readStates.get(channelId)?.lastReadSeq).toBe(2)
    view.unmount()
    expect(mocks.api).toHaveBeenCalledOnce()
  })

  it.each([
    { boundary: "at history start", messages: [row(1), row(3), row(5)], hasMore: false, cursor: undefined },
    { boundary: "above older read history", messages: [row(3), row(5)], hasMore: true, cursor: `${row(3).createdAt}|m3` },
  ])("renders a complete shared conversation cache with zero requests $boundary", async ({ messages, hasMore, cursor }) => {
    const owner = await setup()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages, hasMore, cursor }))
    await owner.client.infiniteQuery(messageWindowOptions(owner.client, "parent", { mode: "newest" }))
    mocks.api.mockClear()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [row(1), row(2)], hasMore: false }))
    const view = renderHook(() => useInboxChannelMessages("parent", 5), { wrapper: owner.wrapper })
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(["m3", "m5"]))
    await waitFor(() => expect(view.result.current.loading).toBe(false))
    expect(mocks.api).not.toHaveBeenCalled()
    expect(owner.client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages("parent") }).map(query => query.queryKey))
      .toEqual([communityKeys.channelMessages("parent")])
    const edited = { ...owner.registry.collections.messages.get("m3")!, content: "Updated canonical body" }
    await act(async () => { await writeCommunityCollectionRows(owner.registry, "messages", [edited], message => message.id) })
    await waitFor(() => expect(view.result.current.messages[0]?.content).toBe("Updated canonical body"))
    expect(mocks.api).not.toHaveBeenCalled()
  })

  it("automatically fills only missing older shared pages and reuses them on reopen", async () => {
    const owner = await setup()
    const latestCursor = `${row(6).createdAt}|m6`
    const earlierCursor = `${row(4).createdAt}|m4`
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [row(6), row(7)], hasMore: true, cursor: latestCursor }))
    await owner.client.infiniteQuery(messageWindowOptions(owner.client, "parent", { mode: "newest" }))
    mocks.api.mockClear()
    let release!: (value: unknown) => void
    const held = new Promise(resolve => { release = resolve })
    mocks.api.mockReturnValueOnce(held)
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [row(2), row(3)], hasMore: true, cursor: `${row(2).createdAt}|m2` }))
    const view = renderHook(() => useInboxChannelMessages("parent", 7), { wrapper: owner.wrapper })
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(["m6", "m7"]))
    expect(view.result.current.loading).toBe(true)
    await act(async () => { release(messageReadPageFixture({ messages: [row(4), row(5)], hasMore: true, cursor: earlierCursor })); await held })
    const complete = ["m3", "m4", "m5", "m6", "m7"]
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(complete))
    expect(view.result.current.loading).toBe(false)
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([
      `/api/community/channels/parent/messages?cursor=${encodeURIComponent(latestCursor)}&includeRefs=1`,
      `/api/community/channels/parent/messages?cursor=${encodeURIComponent(earlierCursor)}&includeRefs=1`,
    ])
    expect(mocks.api.mock.calls.every(([, options]) => !options?.method)).toBe(true)
    expect(mocks.reconcile).not.toHaveBeenCalled()
    expect(owner.registry.collections.readStates.get("parent")?.lastReadSeq).toBe(2)
    view.unmount()
    const reopened = renderHook(() => useInboxChannelMessages("parent", 7), { wrapper: owner.wrapper })
    await waitFor(() => expect(reopened.result.current.messages.map(message => message.id)).toEqual(complete))
    expect(mocks.api).toHaveBeenCalledTimes(2)
  })

  it("fills a stale shared tail using its newest cursor", async () => {
    const owner = await setup()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [row(2), row(3), row(4)], hasMore: false }))
    await owner.client.infiniteQuery(messageWindowOptions(owner.client, "parent", { mode: "newest" }))
    mocks.api.mockClear()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [row(6)], hasMoreNewer: false }))
    const view = renderHook(() => useInboxChannelMessages("parent", 6), { wrapper: owner.wrapper })
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(["m3", "m4", "m6"]))
    expect(view.result.current.loading).toBe(false)
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([
      `/api/community/channels/parent/messages?since=${encodeURIComponent(`${row(4).createdAt}|m4`)}&includeRefs=1`,
    ])
    expect(owner.registry.collections.readStates.get("parent")?.lastReadSeq).toBe(2)

    // Leading newer page must collapse back into a single newest page so live WS tail appends keep working.
    const key = communityKeys.channelMessagesWindow("parent", { mode: "newest" })
    const windowData = owner.client.getQueryData<{ pageParams: unknown[]; pages: Array<{ messages: Array<{ id: string }> }> }>(key)
    expect(windowData?.pageParams).toEqual([{ mode: "newest" }])
    const liveMsg = row(7)
    ingestMessages(owner.registry, "parent", [liveMsg])
    expect(appendContiguousTailMessageToWindow(owner.client, "parent", liveMsg)).toBe(true)
    expect(owner.client.getQueryData<{ pages: Array<{ messages: Array<{ id: string }> }> }>(key)?.pages[0]?.messages.map(m => m.id)).toContain("m7")
  })

  it("retries the failed older cursor in the background and keeps cached messages", async () => {
    const owner = await setup()
    const cursor = `${row(4).createdAt}|m4`
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [row(4), row(5)], hasMore: true, cursor }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [row(3)], hasMore: false }))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const view = renderHook(() => useInboxChannelMessages("parent", 5), { wrapper: owner.wrapper })
      await waitForPreviewFailure(owner.client, 1)
      expect(view.result.current.messages.map(message => message.id)).toEqual(["m4", "m5"])
      await advancePreviewTime(5_000)
      await act(async () => { await vi.waitFor(() => expect(owner.registry.collections.messages.has("m3")).toBe(true)) })
      await advancePreviewTime(1)
      expect(view.result.current.messages.map(message => message.id)).toEqual(["m3", "m4", "m5"])
      const earlier = `/api/community/channels/parent/messages?cursor=${encodeURIComponent(cursor)}&includeRefs=1`
      expect(mocks.api.mock.calls.map(([path]) => path)).toEqual(["/api/community/channels/parent/messages?includeRefs=1", earlier, earlier])
      expect(mocks.reconcile).not.toHaveBeenCalled()
      expect(owner.registry.collections.readStates.get("parent")?.lastReadSeq).toBe(2)
    } finally { vi.useRealTimers() }
  })

  it.each(["during expansion", "before expansion"])("silently recovers a first read failure %s", async stage => {
    const owner = await setup()
    mocks.api.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [row(3)], hasMore: false }))
    if (stage === "before expansion") {
      await expect(owner.client.infiniteQuery(messageWindowOptions(owner.client, "parent", { mode: "newest" }))).rejects.toThrow("offline")
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const view = render(createElement(InboxUnreadMessages, { channelId: "parent", throughSeq: 3, mentions: [] }), { wrapper: owner.wrapper })
      await waitForPreviewFailure(owner.client, 1)
      expect(mocks.api).toHaveBeenCalledOnce()
      expect(view.queryByRole("alert")).toBeNull()
      expect(view.queryByRole("button", { name: "Retry" })).toBeNull()
      expect(view.queryByText("No unread messages")).toBeNull()
      await advancePreviewTime(5_000)
      await act(async () => { await vi.waitFor(() => expect(owner.registry.collections.messages.has("m3")).toBe(true)) })
      await advancePreviewTime(1)
      expect(view.getByText("Body 3")).toBeVisible()
      expect(mocks.api.mock.calls.map(([path]) => path)).toEqual(["/api/community/channels/parent/messages?includeRefs=1", "/api/community/channels/parent/messages?includeRefs=1"])
      expect(mocks.reconcile).not.toHaveBeenCalled()
      expect(owner.registry.collections.readStates.get("parent")?.lastReadSeq).toBe(2)
    } finally { vi.useRealTimers() }
  })

  it("backs off and stops when an expanded preview repeatedly fails", async () => {
    const owner = await setup()
    mocks.api.mockRejectedValue(new Error("offline"))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const view = renderHook(({ throughSeq }) => useInboxChannelMessages("parent", throughSeq), {
        wrapper: owner.wrapper, initialProps: { throughSeq: 3 },
      })
      const firstFailureAt = await waitForPreviewFailure(owner.client, 1)
      await advancePreviewTime(2_000)
      view.rerender({ throughSeq: 4 })
      await advancePreviewTime(firstFailureAt + 4_999 - Date.now())
      expect(mocks.api).toHaveBeenCalledOnce()
      await advancePreviewTime(1)
      const secondFailureAt = await waitForPreviewFailure(owner.client, 2)
      await advancePreviewTime(secondFailureAt + 14_999 - Date.now())
      expect(mocks.api).toHaveBeenCalledTimes(2)
      await advancePreviewTime(1)
      await waitForPreviewFailure(owner.client, 3)
      await advancePreviewTime(60_000)
      expect(mocks.api).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers() }
  })

  it("renders an error alert with Retry after silent preview retries are exhausted and recovers on click", async () => {
    const owner = await setup()
    mocks.api
      .mockRejectedValueOnce(new Error("offline-1"))
      .mockRejectedValueOnce(new Error("offline-2"))
      .mockRejectedValueOnce(new Error("offline-3"))
      .mockResolvedValueOnce(messageReadPageFixture({ messages: [row(3)], hasMore: false }))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const view = render(createElement(InboxUnreadMessages, { channelId: "parent", throughSeq: 3, mentions: [] }), { wrapper: owner.wrapper })
      const firstFailureAt = await waitForPreviewFailure(owner.client, 1)
      expect(view.queryByRole("alert")).toBeNull()
      await advancePreviewTime(firstFailureAt + 5_000 - Date.now())
      const secondFailureAt = await waitForPreviewFailure(owner.client, 2)
      expect(view.queryByRole("alert")).toBeNull()
      await advancePreviewTime(secondFailureAt + 15_000 - Date.now())
      await waitForPreviewFailure(owner.client, 3)
      await advancePreviewTime(1)
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load unread messages")
      const retryButton = view.getByRole("button", { name: "Retry" })
      await act(async () => {
        retryButton.click()
        await Promise.resolve()
      })
      await act(async () => { await vi.waitFor(() => expect(owner.registry.collections.messages.has("m3")).toBe(true)) })
      expect(view.getByText("Body 3")).toBeVisible()
      expect(view.queryByRole("alert")).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it("does not refetch a 403 preview error when onlineManager reconnects", async () => {
    const owner = await setup()
    mocks.api.mockRejectedValue(new ApiError("forbidden", 403))
    const view = renderHook(() => useInboxChannelMessages("parent", 3), { wrapper: owner.wrapper })
    await waitFor(() => expect(owner.client.getQueryState(communityKeys.channelMessages("parent"))?.errorUpdateCount).toBe(1))
    expect(mocks.api).toHaveBeenCalledTimes(1)
    await act(async () => {
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      await Promise.resolve()
    })
    expect(mocks.api).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it.each(["after collapse", "after access changes", "on an access error"])("does not retry a failed preview %s", async reason => {
    const owner = await setup()
    mocks.api.mockRejectedValue(reason === "on an access error" ? new ApiError("denied", 403) : new Error("offline"))
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    try {
      const view = renderHook(() => useInboxChannelMessages("parent", 3), { wrapper: owner.wrapper })
      await waitForPreviewFailure(owner.client, 1)
      if (reason === "after collapse") view.unmount()
      if (reason === "after access changes") act(() => owner.runtime.ws.actions.revokeChannelAccess("s1", "parent"))
      await advancePreviewTime(60_000)
      expect(mocks.api).toHaveBeenCalledOnce()
    } finally { vi.useRealTimers() }
  })
  it.each(["access", "account"])("withdraws a loaded preview immediately when its %s owner changes", async change => {
    const owner = await setup()
    mocks.api.mockResolvedValue(messageReadPageFixture({ messages: [row(3)], hasMore: false }))
    const view = renderHook(() => useInboxChannelMessages("parent", 3), { wrapper: owner.wrapper })
    await waitFor(() => expect(view.result.current.messages.map(message => message.id)).toEqual(["m3"]))
    act(() => {
      if (change === "access") owner.runtime.ws.actions.revokeChannelAccess("s1", "parent")
      else owner.runtime.ws.actions.activateProfileAccount("other")
    })
    await waitFor(() => expect(view.result.current.messages).toEqual([]))
    expect(view.result.current.accessAllowed).toBe(false)
    expect(mocks.api).toHaveBeenCalledOnce()
  })

  it.each(["access", "account"])("rejects a held preview after its %s owner changes", async change => {
    const owner = await setup()
    let release!: (value: unknown) => void
    const held = new Promise(resolve => { release = resolve })
    mocks.api.mockReturnValueOnce(held)
    const view = renderHook(() => useInboxChannelMessages("parent", 3), { wrapper: owner.wrapper })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
    act(() => {
      if (change === "access") owner.runtime.ws.actions.revokeChannelAccess("s1", "parent")
      else owner.runtime.ws.actions.activateProfileAccount("other")
    })
    await act(async () => { release(messageReadPageFixture({ messages: [row(3)], hasMore: false })); await held })
    await waitFor(() => expect(owner.client.getQueryState(communityKeys.channelMessages("parent"))?.fetchStatus).not.toBe("fetching"))
    expect(view.result.current.messages).toEqual([])
    expect(owner.registry.collections.messages.get("m3")).toBeUndefined()
    expect(mocks.reconcile).not.toHaveBeenCalled()
  })

  it("reuses ForumPostSkeleton inside ForumPostListItem for initial forum channel loading only", async () => {
    const owner = await setup()
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "forum", type: "forum", name: "Fixes", creatorId: owner.account })),
    ], channel => channel.id)
    await writeCommunityCollectionRows(owner.registry, "readStates", [
      { channelId: "forum", lastReadMessageId: "forum-2", lastReadAt: "2026-10-01T00:00:02.000Z", lastReadSeq: 2, observedRevision: 0 },
    ], state => state.channelId)
    mocks.api.mockReturnValue(new Promise(() => {}))

    const forumView = render(
      createElement(InboxUnreadMessages, { channelId: "forum", throughSeq: 3, mentions: [] }),
      { wrapper: owner.wrapper },
    )
    try {
      const status = forumView.getByRole("status", { name: "Loading unread messages" })
      expect(status).toHaveClass("-mx-1", "pb-1")
      const listItem = status.querySelector('[data-slot="community-forum-list-item"]')
      expect(listItem).not.toBeNull()
      const card = listItem?.querySelector(':scope > [data-slot="community-forum-list-card"]')
      expect(card).not.toBeNull()
      expect(card).toHaveClass("py-[6.6px]")
      expect(card?.querySelector('[data-slot="community-forum-post-skeleton"]')).not.toBeNull()

      forumView.rerender(createElement(InboxUnreadMessages, { channelId: "forum", throughSeq: 3, mentions: [], continuation: true }))
      expect(forumView.container.querySelector('[data-slot="community-forum-post-skeleton"]')).toBeNull()
    } finally {
      forumView.unmount()
    }

    const textView = render(
      createElement(InboxUnreadMessages, { channelId: "parent", throughSeq: 3, mentions: [] }),
      { wrapper: owner.wrapper },
    )
    try {
      expect(textView.getByRole("status", { name: "Loading unread messages" })).toBeInTheDocument()
      expect(textView.container.querySelector('[data-slot="community-forum-post-skeleton"]')).toBeNull()
    } finally {
      textView.unmount()
    }
  })

  it("aligns DM, channel, initial deck, and rear preview message skeletons to shared geometry", async () => {
    const owner = await setup()
    mocks.api.mockReturnValue(new Promise(() => {}))

    const snapshotRows = (root: Element, barSelector: string) =>
      Array.from(root.querySelectorAll<HTMLElement>("[data-row-index]")).map((row) => {
        const avatar = row.firstElementChild as HTMLElement | null
        const linesColumn = row.children[1] as HTMLElement | undefined
        const bars = Array.from(linesColumn?.querySelectorAll<HTMLElement>(barSelector) ?? [])
        return {
          rowIndex: row.getAttribute("data-row-index"),
          rowGap: row.className.includes("gap-2"),
          opacity: row.style.opacity,
          avatarCircular: Boolean(
            avatar?.className.includes("size-8") && avatar.className.includes("rounded-full"),
          ),
          barCount: bars.length,
          barWidths: bars.map((bar) => bar.style.width),
          allPillBars: bars.every((bar) => bar.className.includes("h-3") && bar.className.includes("rounded-full")),
        }
      })

    const rearView = render(
      createElement(
        InboxDeckCardScrollPreview,
        { isActive: false, isPreviewOnly: true, contentClassName: "px-3.5 py-1.5" },
        null,
      ),
    )
    const dmView = render(
      createElement(InboxUnreadMessages, {
        channelId: "dm",
        channelType: "dm",
        throughSeq: 3,
        mentions: [],
        continuation: true,
      }),
      { wrapper: owner.wrapper },
    )
    const channelView = render(
      createElement(InboxUnreadMessages, {
        channelId: "parent",
        channelType: "text",
        throughSeq: 3,
        mentions: [],
        continuation: false,
      }),
      { wrapper: owner.wrapper },
    )
    const deckSkeletonView = render(createElement(InboxUnreadsSkeleton))

    try {
      const rearPreview = rearView.container.querySelector('[data-slot="inbox-card-preview"]')!
      expect(rearPreview.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)
      const rearRows = snapshotRows(rearPreview, "span")
      expect(rearRows).toHaveLength(5)
      const expectedTopThree = rearRows.slice(0, 3)

      const dmStatus = within(dmView.container).getByRole("status", { name: "Loading unread messages" })
      const channelStatus = within(channelView.container).getByRole("status", { name: "Loading unread messages" })

      expect(dmStatus.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(11)
      expect(channelStatus.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(11)
      expect(snapshotRows(dmStatus, '[data-slot="skeleton"]')).toEqual(expectedTopThree)
      expect(snapshotRows(channelStatus, '[data-slot="skeleton"]')).toEqual(expectedTopThree)
      expect(snapshotRows(deckSkeletonView.container, '[data-slot="skeleton"]')).toEqual(expectedTopThree)
      expect(expectedTopThree.every((row) => row.rowGap && row.avatarCircular && row.allPillBars)).toBe(true)
    } finally {
      rearView.unmount()
      dmView.unmount()
      channelView.unmount()
      deckSkeletonView.unmount()
    }
  })

  it("renders forum post participant avatars and overflow count in Inbox Unreads", async () => {
    const owner = await setup()
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "forum", type: "forum", name: "Fixes", creatorId: owner.account })),
      canonicalChannelRow({
        ...channelResourceFixture({
          id: "post-1",
          type: "thread",
          name: "Forum Post With Members",
          parentChannelId: "forum",
          parentMessageId: "post-opener",
          messageCount: 6,
          creatorId: "usr_alice",
        }),
        tags: ["bug"],
        participantCount: 7,
      }),
    ], channel => channel.id)
    await writeCommunityCollectionRows(owner.registry, "readStates", [
      { channelId: "forum", lastReadMessageId: "forum-2", lastReadAt: "2026-10-01T00:00:02.000Z", lastReadSeq: 2, observedRevision: 0 },
    ], state => state.channelId)
    const opener = messageResourceFixture({
      id: "post-opener",
      channelId: "forum",
      seq: 3,
      authorId: "usr_alice",
      authorName: "Alice",
      content: "Forum Post With Members",
      thread: {
        id: "post-1",
        name: "Forum Post With Members",
        messageCount: 6,
        lastReplyAt: "2026-10-01T00:00:05.000Z",
        tags: ["bug"],
        firstMessageId: null,
        participants: [
          { id: "usr_alice", name: "Alice", avatar: null, avatarVersion: 1 },
          { id: "usr_bob", name: "Bob", avatar: "https://cdn.example.com/bob.png", avatarVersion: 2 },
          { id: "usr_cara", name: "Cara", avatar: null, avatarVersion: 1 },
          { id: "usr_eric", name: "Eric", avatar: null, avatarVersion: 1 },
          { id: "usr_faye", name: "Faye", avatar: null, avatarVersion: 1 },
        ],
        participantCount: 7,
      },
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [opener], hasMore: false }))

    const onOpenPost = vi.fn()
    const view = render(
      createElement(InboxUnreadMessages, {
        channelId: "forum",
        throughSeq: 3,
        mentions: [],
        openForumPosts: new Map([["post-opener", onOpenPost]]),
      }),
      { wrapper: owner.wrapper },
    )
    try {
      await waitFor(() => expect(view.getByTestId(tid.forumThreadCard("post-1"))).toBeVisible())
      const avatars = view.getByTestId(tid.forumThreadAvatars("post-1"))
      expect(avatars).toBeVisible()
      expect(avatars.querySelectorAll('[data-slot="avatar"]')).toHaveLength(4)
      expect(avatars.querySelector('img[src="https://cdn.example.com/bob.png"]')).not.toBeNull()
      expect(avatars).toHaveTextContent("+2")
    } finally {
      view.unmount()
    }
  })

  it("renders active and archived forum openers as ForumPostItem with Archived indicator and never degrades forum channels to chat previews", async () => {
    const owner = await setup()
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "forum", serverId: "s1", type: "forum", name: "fixes" })),
      canonicalChannelRow({
        ...channelResourceFixture({
          id: "post-active",
          serverId: "s1",
          type: "thread",
          name: "Active Forum Post",
          parentChannelId: "forum",
          parentMessageId: "opener-active",
          messageCount: 4,
          archived: false,
          lastMessageAt: "2026-10-01T00:00:05.000Z",
        }),
        tags: ["inbox"],
        participantCount: 2,
      }),
      canonicalChannelRow({
        ...channelResourceFixture({
          id: "post-archived",
          serverId: "s1",
          type: "thread",
          name: "Archived Forum Post",
          parentChannelId: "forum",
          parentMessageId: "opener-archived",
          messageCount: 2,
          archived: true,
          lastMessageAt: "2026-10-01T00:00:06.000Z",
        }),
        tags: ["bug", "archived"],
        participantCount: 1,
      }),
    ], channel => channel.id)
    await writeCommunityCollectionRows(owner.registry, "readStates", [
      { channelId: "forum", lastReadMessageId: "forum-1", lastReadAt: "2026-10-01T00:00:01.000Z", lastReadSeq: 1, observedRevision: 0 },
    ], state => state.channelId)

    const activeOpener = messageResourceFixture({
      id: "opener-active",
      channelId: "forum",
      seq: 2,
      authorId: "usr_alice",
      authorName: "Alice",
      content: "Active Forum Post",
      thread: {
        id: "post-active",
        name: "Active Forum Post",
        messageCount: 4,
        lastReplyAt: "2026-10-01T00:00:05.000Z",
        tags: ["inbox"],
        firstMessageId: null,
        participants: [{ id: "usr_alice", name: "Alice", avatar: null, avatarVersion: 1 }],
        participantCount: 2,
      },
    })
    const archivedOpener = messageResourceFixture({
      id: "opener-archived",
      channelId: "forum",
      seq: 3,
      authorId: "usr_alice",
      authorName: "Alice",
      content: "Archived Forum Post",
      thread: {
        id: "post-archived",
        name: "Archived Forum Post",
        messageCount: 2,
        lastReplyAt: "2026-10-01T00:00:06.000Z",
        tags: ["bug", "archived"],
        firstMessageId: null,
        participants: [{ id: "usr_alice", name: "Alice", avatar: null, avatarVersion: 1 }],
        participantCount: 1,
      },
    })
    const unhydratedChannelOpener = messageResourceFixture({
      id: "opener-thread-only",
      channelId: "forum",
      seq: 4,
      authorId: "usr_alice",
      authorName: "Alice",
      content: "Archived Without Channel Row",
      thread: {
        id: "post-unhydrated",
        name: "Archived Without Channel Row",
        messageCount: 1,
        lastReplyAt: "2026-10-01T00:00:07.000Z",
        tags: ["archived"],
        firstMessageId: null,
        participants: [{ id: "usr_alice", name: "Alice", avatar: null, avatarVersion: 1 }],
        participantCount: 1,
      },
    })
    const pendingOpener = messageResourceFixture({
      id: "opener-pending",
      channelId: "forum",
      seq: 5,
      authorId: "usr_alice",
      authorName: "Alice",
      content: "Pending Hydration Opener",
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({
      messages: [activeOpener, archivedOpener, unhydratedChannelOpener, pendingOpener],
      hasMore: false,
    }))

    const onOpenActive = vi.fn()
    const onOpenArchived = vi.fn()
    const onOpenForumPost = vi.fn()
    const view = render(
      createElement(InboxUnreadMessages, {
        channelId: "forum",
        channelType: "forum",
        throughSeq: 5,
        mentions: [],
        openForumPosts: new Map([
          ["opener-active", onOpenActive],
          ["opener-archived", onOpenArchived],
        ]),
        onOpenForumPost,
      }),
      { wrapper: owner.wrapper },
    )
    try {
      await waitFor(() => expect(view.getByTestId(tid.forumThreadCard("post-active"))).toBeVisible())
      expect(view.queryByTestId(tid.forumPostArchivedBadge("post-active"))).toBeNull()

      const archivedCard = view.getByTestId(tid.forumThreadCard("post-archived"))
      expect(archivedCard).toBeVisible()
      expect(archivedCard).toHaveAttribute("data-archived", "true")
      expect(view.getByTestId(tid.forumPostArchivedBadge("post-archived"))).toHaveTextContent("Archived")
      archivedCard.click()
      expect(onOpenArchived).toHaveBeenCalledTimes(1)

      const unhydratedCard = view.getByTestId(tid.forumThreadCard("post-unhydrated"))
      expect(unhydratedCard).toBeVisible()
      expect(view.getByTestId(tid.forumPostArchivedBadge("post-unhydrated"))).toHaveTextContent("Archived")
      unhydratedCard.click()
      expect(onOpenForumPost).toHaveBeenCalledWith(expect.objectContaining({
        channelId: "post-unhydrated",
        openerMessageId: "opener-thread-only",
        openerSeq: 4,
      }))

      // Opener without thread metadata stays a forum post skeleton — never a plain chat preview.
      expect(view.getByTestId(tid.forumThreadCard("opener-pending"))).toHaveAttribute("data-slot", "community-forum-post-skeleton")
      expect(view.container.querySelector('[data-slot="inbox-message-preview"]')).toBeNull()

      // Separators stay outside the interactive ForumPostListItem hover/click card.
      const listItems = [...view.container.querySelectorAll('[data-slot="community-forum-list-item"]')]
      expect(listItems).toHaveLength(4)
      expect(listItems[0]!.querySelector('[data-slot="separator"]')).toBeNull()
      for (const item of listItems.slice(1)) {
        const sep = item.querySelector('[data-slot="separator"]')
        const card = item.querySelector('[data-slot="community-forum-list-card"]')
        expect(sep).not.toBeNull()
        expect(card?.contains(sep!)).toBe(false)
      }
    } finally {
      view.unmount()
    }
  })

})

describe("exact Inbox channel check", () => {
  it("clears before target lookup and rolls a failed write back over a newer snapshot", async () => {
    const owner = await setup()
    const scope = {
      scopeId: "parent", channelId: "parent", serverId: "s1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 23, unreadCount: 2, attentionCount: 0,
    }
    const sibling = { ...scope, scopeId: "sibling", channelId: "sibling" }
    await writeCommunityCollectionRows(owner.registry, "attentionScopes", [scope, sibling], row => row.scopeId)
    let resolveTarget!: (value: { id: string }) => void
    const target = new Promise<{ id: string }>(resolve => { resolveTarget = resolve })
    mocks.api.mockReturnValueOnce(target).mockRejectedValueOnce(new Error("Read unavailable"))
    const dismiss = vi.fn()
    const view = renderHook(() => useMarkInboxChannelRead(dismiss), { wrapper: owner.wrapper })
    let result!: Promise<unknown>
    act(() => {
      result = view.result.current.mutateAsync({ channelId: "parent", throughSeq: 23 }).catch(error => error)
    })
    try {
      await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
      expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, { kind: "server", serverId: "s1", channelId: "parent" })
      expect(owner.registry.collections.attentionScopes.get("parent")).toBeUndefined()
      expect(owner.registry.collections.attentionScopes.get("sibling")).toMatchObject(sibling)
      expect(view.result.current.actions.get("parent")).toEqual({ throughSeq: 23, status: "pending" })
      const newer = { ...scope, lastUnreadSeq: 24, unreadCount: 3 }
      await act(async () => {
        ingestAttentionSnapshot(owner.registry, {
          resources: resourceBundleFixture({ viewerId: owner.account }),
          included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
          scopes: [newer, sibling], items: [], limit: 100, truncated: false,
        })
      })
      expect(owner.registry.collections.attentionScopes.get("parent")?.lastUnreadSeq).toBe(24)
      await act(async () => {
        resolveTarget({ id: "captured-23" })
        expect(await result).toMatchObject({ message: "Read unavailable" })
      })
      expect(owner.registry.collections.attentionScopes.get("parent")).toMatchObject(newer)
      await waitFor(() => expect(view.result.current.actions.get("parent")).toEqual({ throughSeq: 23, status: "error" }))
      expect(mocks.reconcile).not.toHaveBeenCalled()
      expect(dismiss).toHaveBeenCalledTimes(1)
    } finally {
      resolveTarget({ id: "captured-23" })
      await result
    }
  })

  it.each(["parent", "child", "dm", "dm-thread"])("reads only %s at the captured boundary and dismisses optimistically before HTTP resolves", async channelId => {
    const owner = await setup()
    if (channelId === "dm-thread") {
      await writeCommunityCollectionRows(owner.registry, "channels", [
        canonicalChannelRow(channelResourceFixture({
          id: "dm-thread", type: "thread", serverId: null, parentChannelId: "dm", parentMessageId: "dm-opener", creatorId: owner.account,
        })),
      ], row => row.id)
    }
    const dismiss = vi.fn()
    const expectedTarget = channelId === "dm" || channelId === "dm-thread"
      ? { kind: "dm" as const, channelId }
      : { kind: "server" as const, serverId: "s1", channelId }
    let resolveTarget!: (value: { id: string }) => void
    mocks.reconcile.mockImplementationOnce(async () => { expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, expectedTarget) })
    mocks.api.mockImplementation((path: string, options?: { method?: string }) => {
      if (path === `/api/community/channels/${channelId}/messages/seq/23`) {
        return new Promise<{ id: string }>(resolve => { resolveTarget = resolve })
      }
      if (path === `/api/community/channels/${channelId}/read` && options?.method === "PUT") {
        return Promise.resolve({ changed: true, targetSeq: 23, revision: 4 })
      }
      throw new Error(`Unexpected request ${path}`)
    })
    const view = renderHook(() => useMarkInboxChannelRead(dismiss), { wrapper: owner.wrapper })
    let pending!: Promise<unknown>
    act(() => { pending = view.result.current.mutateAsync({ channelId, throughSeq: 23 }) })
    await waitFor(() => expect(resolveTarget).toBeTypeOf("function"))
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, expectedTarget)
    await act(async () => {
      resolveTarget({ id: "captured-23" })
      await pending
    })
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual([`/api/community/channels/${channelId}/messages/seq/23`, `/api/community/channels/${channelId}/read`])
    expect(mocks.api.mock.calls[1]![1]).toMatchObject({ method: "PUT", body: JSON.stringify({ lastReadMessageId: "captured-23" }), authenticationAccount: owner.account })
    expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(owner.client, { targetRevision: 4 })
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, expectedTarget)
  })

  it("keeps conversation notifications when a newer unread already exists or arrives during the write", async () => {
    const owner = await setup()
    const dismiss = vi.fn()
    await writeCommunityCollectionRows(owner.registry, "attentionScopes", [{
      scopeId: "parent", channelId: "parent", serverId: "s1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 24, unreadCount: 1, attentionCount: 0,
    }], row => row.scopeId)
    mocks.api.mockResolvedValueOnce({ id: "captured-23" })
      .mockResolvedValueOnce({ changed: true, targetSeq: 23, revision: 4 })
    const view = renderHook(() => useMarkInboxChannelRead(dismiss), { wrapper: owner.wrapper })
    await act(async () => {
      await expect(view.result.current.mutateAsync({ channelId: "parent", throughSeq: 23 }))
        .resolves.toMatchObject({ targetSeq: 23 })
    })
    expect(dismiss).not.toHaveBeenCalled()

    await writeCommunityCollectionRows(owner.registry, "attentionScopes", [{
      scopeId: "sibling", channelId: "sibling", serverId: "s1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 23, unreadCount: 1, attentionCount: 0,
    }], row => row.scopeId)
    mocks.api.mockResolvedValueOnce({ id: "captured-23" })
      .mockResolvedValueOnce({ changed: true, targetSeq: 23, revision: 5 })
    mocks.reconcile.mockImplementationOnce(() => writeCommunityCollectionRows(owner.registry, "attentionScopes", [{
      scopeId: "sibling", channelId: "sibling", serverId: "s1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 24, unreadCount: 1, attentionCount: 0,
    }], row => row.scopeId))
    await act(async () => {
      await expect(view.result.current.mutateAsync({ channelId: "sibling", throughSeq: 23 }))
        .resolves.toMatchObject({ targetSeq: 23 })
    })
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, { kind: "server", serverId: "s1", channelId: "sibling" })
  })

  it.each([
    { receiptChannel: "child", targetSeq: 23, error: null },
    { receiptChannel: "sibling", targetSeq: 23, error: {
      name: "CommunityResourceError", status: 200, cause: { message: "Community read resource scope mismatch" },
    } },
    { receiptChannel: "child", targetSeq: 24, error: { message: "Unread receipt mismatch" } },
  ])("uses the real client for $receiptChannel sequence $targetSeq", async ({ receiptChannel, targetSeq, error }) => {
    const owner = await setup()
    const { apiFetch } = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
    mocks.api.mockImplementation(apiFetch)
    const headers = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "captured-23" }, { headers }))
      .mockResolvedValueOnce(Response.json({
        contractVersion: BUSINESS_SCHEMA_VERSION, channelId: receiptChannel, changed: true, targetSeq, revision: 4,
      }, { headers }))
    try {
      const view = renderHook(() => useMarkInboxChannelRead(), { wrapper: owner.wrapper })
      await act(async () => {
        const result = view.result.current.mutateAsync({ channelId: "child", throughSeq: 23 })
        if (error) await expect(result).rejects.toMatchObject(error)
        else await expect(result).resolves.toEqual({ changed: true, targetSeq: 23, revision: 4 })
      })
      expect(fetch.mock.calls.map(([url]) => new URL(String(url), window.location.origin).pathname)).toEqual([
        "/api/community/channels/child/messages/seq/23", "/api/community/channels/child/read",
      ])
      expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "PUT", body: JSON.stringify({ lastReadMessageId: "captured-23" }) })
      if (error) expect(mocks.reconcile).not.toHaveBeenCalled()
      else expect(mocks.reconcile).toHaveBeenCalledExactlyOnceWith(owner.client, { targetRevision: 4 })
    } finally {
      fetch.mockRestore()
    }
  })

  it("waits for the same channel's timeline transport and sends the captured boundary", async () => {
    const owner = await setup()
    const lease = registerReadSurface(owner.client, owner.account, { kind: "timeline", channelId: "parent" })
    let finishTimeline!: (receipt: { changed: boolean; targetSeq: number; revision: number }) => void
    const held = new Promise<{ changed: boolean; targetSeq: number; revision: number }>(resolve => { finishTimeline = resolve })
    const timelineReceipt = { changed: true, targetSeq: 24, revision: 4 }
    const sentIds: string[] = []
    mocks.api.mockImplementation((path: string, options?: RequestInit) => {
      if (path === "/api/community/channels/parent/messages/seq/23") return Promise.resolve({ id: "captured-23" })
      if (path !== "/api/community/channels/parent/read" || options?.method !== "PUT") throw new Error(`Unexpected request ${path}`)
      const id = JSON.parse(String(options.body)).lastReadMessageId as string
      sentIds.push(id)
      if (id === "timeline-24") return held
      if (id === "captured-23") return Promise.resolve({ changed: false, targetSeq: 23, revision: 4 })
      throw new Error(`Unexpected read id ${id}`)
    })
    try {
      expect(submitReadIntent(lease, { kind: "timeline", channelId: "parent", messageId: "timeline-24", seq: 24 })).toBe(true)
      const timeline = flushPendingReadIntents(owner.client)
      await waitFor(() => expect(sentIds).toEqual(["timeline-24"]))
      const view = renderHook(() => useMarkInboxChannelRead(), { wrapper: owner.wrapper })
      let inbox!: Promise<unknown>
      act(() => { inbox = view.result.current.mutateAsync({ channelId: "parent", throughSeq: 23 }) })
      await waitFor(() => expect(owner.client.getMutationCache().getAll().some(mutation =>
        Array.isArray(mutation.options.mutationKey) && mutation.options.mutationKey[0] === "community" && mutation.options.mutationKey[1] === "read-command" && mutation.state.isPaused)).toBe(true))
      expect(sentIds).toEqual(["timeline-24"])
      await act(async () => {
        finishTimeline(timelineReceipt)
        await expect(timeline).resolves.toMatchObject({ consumed: true })
        await expect(inbox).resolves.toEqual({ changed: false, targetSeq: 23, revision: 4 })
      })
      expect(sentIds).toEqual(["timeline-24", "captured-23"])
      expect(getLocalReadingPosition(owner.client, "parent")).toMatchObject({ messageId: "timeline-24", seq: 24 })
    } finally {
      finishTimeline(timelineReceipt)
      releaseReadSurface(lease)
    }
  })

  it.each(["access", "account"])("rejects a delayed target after the original %s changes", async change => {
    const owner = await setup()
    let release!: (value: { id: string }) => void
    const held = new Promise<{ id: string }>(resolve => { release = resolve })
    mocks.api.mockReturnValueOnce(held)
    const dismiss = vi.fn()
    const view = renderHook(() => useMarkInboxChannelRead(dismiss), { wrapper: owner.wrapper })
    let pending!: Promise<unknown>
    act(() => { pending = view.result.current.mutateAsync({ channelId: "child", throughSeq: 23 }).catch(error => error) })
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce())
    act(() => {
      if (change === "access") owner.runtime.ws.actions.revokeChannelAccess("s1", "child")
      else owner.runtime.ws.actions.activateProfileAccount("other")
    })
    let error!: unknown
    await act(async () => { release({ id: "captured-23" }); error = await pending })
    expect(error).toMatchObject({ name: "AbortError" })
    expect(mocks.api).toHaveBeenCalledOnce()
    expect(mocks.reconcile).not.toHaveBeenCalled()
    expect(dismiss).toHaveBeenCalledExactlyOnceWith(owner.account, { kind: "server", serverId: "s1", channelId: "child" })
  })

  it.each(["access", "account"])("blocks optimistic dismissal when %s changes before registry ready resolves", async change => {
    const owner = await setup()
    let releaseReady!: () => void
    const deferredReady = new Promise<void>(resolve => { releaseReady = resolve })
    const originalReady = owner.registry.ready
    Object.defineProperty(owner.registry, "ready", { configurable: true, value: deferredReady })
    const dismiss = vi.fn()
    try {
      const view = renderHook(() => useMarkInboxChannelRead(dismiss), { wrapper: owner.wrapper })
      let pending!: Promise<unknown>
      act(() => { pending = view.result.current.mutateAsync({ channelId: "child", throughSeq: 23 }).catch(error => error) })
      act(() => {
        if (change === "access") owner.runtime.ws.actions.revokeChannelAccess("s1", "child")
        else owner.runtime.ws.actions.activateProfileAccount("other")
        releaseReady()
      })
      const error = await pending
      expect(error).toMatchObject({ name: "AbortError" })
      expect(dismiss).not.toHaveBeenCalled()
      expect(mocks.api).not.toHaveBeenCalled()
      expect(mocks.reconcile).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(owner.registry, "ready", { configurable: true, value: originalReady })
    }
  })

  it("caps unread previews at 30 messages and exposes an earlier-unread banner without unbounded paging", async () => {
    const owner = await setup()
    const makeRows = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, index) => {
      const seq = start + index
      const minute = Math.floor(seq / 60)
      const second = seq % 60
      return messageResourceFixture({
        id: `m${seq}`,
        channelId: "parent",
        seq,
        authorId: "peer",
        createdAt: `2026-10-01T00:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`,
        content: `Unread ${seq}`,
      })
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({
      messages: makeRows(61, 100),
      hasMore: true,
      cursor: "cursor-61",
    }))

    const view = render(
      createElement(InboxUnreadMessages, { channelId: "parent", throughSeq: 100, mentions: [] }),
      { wrapper: owner.wrapper },
    )
    await waitFor(() => {
      expect(view.container.querySelector('[data-slot="inbox-earlier-unread-banner"]')).not.toBeNull()
    })
    expect(mocks.api).toHaveBeenCalledTimes(1)
    expect(view.getByText("Open this chat for earlier unread messages")).toBeVisible()
    expect(view.getByText("Unread 71")).toBeVisible()
    await waitFor(() => {
      expect(view.getByText("Unread 100")).toBeVisible()
    })
    expect(view.queryByText("Unread 70")).toBeNull()
  })

  it("renders only @mention messages in seq order on mentionsOnly cards without calling useInboxChannelMessages or showing earlier-unread banner/skeleton", async () => {
    const owner = await setup()
    const m120 = {
      id: "m120",
      seq: 120,
      type: "chat" as const,
      authorId: "u_alice",
      authorName: "Alice",
      content: "Second ping @viewer",
      createdAt: "2026-10-01T00:02:00.000Z",
      replyTo: { id: "m119", authorName: "Bob", text: "Original context" },
      reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["u_alice"] }],
    }
    const m80 = {
      id: "m80",
      seq: 80,
      type: "chat" as const,
      authorId: "u_bob",
      authorName: "Bob",
      content: "First ping @viewer",
      createdAt: "2026-10-01T00:01:20.000Z",
    }
    mocks.api.mockImplementation(() => {
      throw new Error("mentionsOnly card must never fetch channel history")
    })

    const view = render(
      createElement(InboxUnreadMessages, {
        channelId: "parent",
        throughSeq: 150,
        mentionsOnly: true,
        mentions: [
          { id: "men-120", kind: "mention", server: "Workspace", serverId: "s1", channel: "alerts", channelId: "parent", m: m120 },
          { id: "men-80", kind: "mention", server: "Workspace", serverId: "s1", channel: "alerts", channelId: "parent", m: m80 },
        ],
      }),
      { wrapper: owner.wrapper },
    )
    try {
      expect(mocks.api).not.toHaveBeenCalled()
      expect(view.queryByRole("status", { name: "Loading unread messages" })).toBeNull()
      expect(view.container.querySelector('[data-slot="inbox-earlier-unread-banner"]')).toBeNull()
      expect(view.queryByText("This conversation is unavailable")).toBeNull()
      const renderedRows = [...view.container.querySelectorAll("[data-inbox-message-key]")]
      expect(renderedRows.map((node) => node.textContent)).toEqual([
        expect.stringContaining("First ping @viewer"),
        expect.stringContaining("Second ping @viewer"),
      ])
      expect(view.getByText("Original context")).toBeVisible()
    } finally {
      view.unmount()
    }
  })

  it("renders hydrated Decision Card todos and forum post openers on mentionsOnly cards without fetching channel history", async () => {
    const owner = await setup()
    await writeCommunityCollectionRows(owner.registry, "channels", [
      canonicalChannelRow(channelResourceFixture({ id: "ch_forum", type: "forum", name: "ideas", creatorId: owner.account })),
      canonicalChannelRow(channelResourceFixture({ id: "post_1", type: "thread", name: "Launch plan", parentChannelId: "ch_forum", parentMessageId: "m_opener", creatorId: owner.account })),
    ], (c) => c.id)
    mocks.api.mockImplementation(() => {
      throw new Error("mentionsOnly forum/todo card must never fetch channel history")
    })

    const forumOpener = {
      id: "m_opener",
      seq: 12,
      type: "chat" as const,
      authorId: "u_alice",
      authorName: "Alice",
      content: "Launch plan @viewer",
      createdAt: "2026-10-01T00:00:12.000Z",
      thread: { id: "post_1", name: "Launch plan", messageCount: 2, participantCount: 1 },
    }
    const todoMsg = {
      id: "m_todo",
      seq: 20,
      type: "question" as const,
      authorId: "u_alice",
      authorName: "Alice",
      content: "Pick option @viewer",
      createdAt: "2026-10-01T00:00:20.000Z",
      decisionCard: {
        kind: "decision_card" as const,
        version: 1 as const,
        assignees: [],
        summary: "Approve release?",
        questions: [
          {
            id: "q1",
            question: "Ship?",
            multiSelect: false,
            allowOther: false,
            options: [{ id: "yes", label: "Yes" }],
          },
        ],
        respondedUserIds: [],
      },
    }
    const openPost = vi.fn()
    const selectTodo = vi.fn()
    const forumView = render(
      createElement(InboxUnreadMessages, {
        channelId: "ch_forum",
        channelType: "forum",
        throughSeq: 12,
        mentionsOnly: true,
        mentions: [{ id: "men-forum", kind: "mention", server: "Workspace", serverId: "s1", channel: "ideas", channelId: "ch_forum", m: forumOpener }],
        openForumPosts: new Map([["m_opener", openPost]]),
      }),
      { wrapper: owner.wrapper },
    )
    try {
      expect(mocks.api).not.toHaveBeenCalled()
      expect(forumView.getByText(/Launch plan/)).toBeVisible()
    } finally {
      forumView.unmount()
    }

    const todoView = render(
      createElement(InboxUnreadMessages, {
        channelId: "parent",
        throughSeq: 20,
        mentionsOnly: true,
        mentions: [{ id: "men-todo", kind: "mention", server: "Workspace", serverId: "s1", channel: "parent", channelId: "parent", m: todoMsg }],
        activeTodosByMessageId: new Map([["m_todo", {
          id: "todo-20",
          messageId: "m_todo",
          channelId: "parent",
          serverId: "s1",
          server: "Workspace",
          channel: "parent",
          createdAt: todoMsg.createdAt,
          m: todoMsg,
        }]]),
        onSelectTodo: selectTodo,
      }),
      { wrapper: owner.wrapper },
    )
    try {
      expect(mocks.api).not.toHaveBeenCalled()
      expect(todoView.getByText("Approve release?")).toBeVisible()
    } finally {
      todoView.unmount()
    }
  })

  it("advances read cursor cleanly when marking a mentions-only card read through latest unread seq", async () => {
    const owner = await setup()
    await writeCommunityCollectionRows(owner.registry, "attentionScopes", [{
      scopeId: "parent",
      channelId: "parent",
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: false,
      passiveUnread: true,
      lastUnreadSeq: 52,
      lastAttentionSeq: 40,
      attentionCount: 2,
    }], (s) => s.scopeId)
    mocks.api.mockImplementation((path: string, init?: { method?: string; body?: string }) => {
      if (path === "/api/community/channels/parent/messages/seq/52") return Promise.resolve({ id: "m52" })
      if (path === "/api/community/channels/parent/read" && init?.method === "PUT") {
        expect(JSON.parse(init.body ?? "{}")).toEqual({ lastReadMessageId: "m52" })
        return Promise.resolve({ changed: true, targetSeq: 52, revision: 2 })
      }
      throw new Error(`unexpected apiFetch: ${path}`)
    })

    const hook = renderHook(() => useMarkInboxChannelRead(), { wrapper: owner.wrapper })
    await act(async () => {
      await hook.result.current.mutateAsync({ channelId: "parent", throughSeq: 52 })
    })
    expect(mocks.reconcile).toHaveBeenCalledWith(owner.client, { targetRevision: 2 })
    expect(owner.registry.collections.attentionScopes.get("parent")).toBeUndefined()
  })

  it("filters bot DM and general type=system events out of Inbox unread cards without burning the preview truncation budget", async () => {
    const owner = await setup()
    const dmSystemEvents = Array.from({ length: 35 }, (_, index) => {
      const seq = 3 + index
      return messageResourceFixture({
        id: `dm-sys-${seq}`, channelId: "dm", seq, type: "system", authorId: "bot-peer",
        ...(index === 0 ? { systemKind: "thread" as const } : {}),
        createdAt: `2026-10-01T00:01:${String(index).padStart(2, "0")}.000Z`,
        content: index === 0 ? "Started a thread: Release notes"
          : index % 2 === 0 ? `Sent DM to @Alice#1234: Outbound ping ${seq}`
            : `Received DM from @Alice#1234: Inbound ping ${seq}`,
      })
    })
    const realBotReply = messageResourceFixture({
      id: "dm-chat-38", channelId: "dm", seq: 38, type: "chat", authorId: "bot-peer",
      createdAt: "2026-10-01T00:02:00.000Z", content: "Real update for owner",
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [...dmSystemEvents, realBotReply], hasMore: false }))

    const view = render(
      createElement(InboxUnreadMessages, { channelId: "dm", channelType: "dm", throughSeq: 38, mentions: [], continuation: true }),
      { wrapper: owner.wrapper },
    )
    try {
      await waitFor(() => expect(view.getByText("Real update for owner")).toBeVisible())
      expect(view.container.querySelector('[data-slot="inbox-earlier-unread-banner"]')).toBeNull()
      expect(view.queryByText(/Sent DM to @Alice#1234|Received DM from @Alice#1234|Started a thread/)).toBeNull()
      expect(view.container.querySelectorAll("[data-inbox-message-key]")).toHaveLength(1)
    } finally {
      view.unmount()
    }
  })

  it("never renders type=system messages on mentionsOnly Inbox cards", async () => {
    const owner = await setup()
    const systemMsg = { id: "sys-mention", seq: 40, type: "system" as const, authorId: "bot-peer", authorName: "Alli", content: "Received DM from @Alice#1234: Should never show in inbox", createdAt: "2026-10-01T00:03:00.000Z" }
    const realMention = { id: "real-mention", seq: 41, type: "chat" as const, authorId: "u_alice", authorName: "Alice", content: "Legitimate @viewer mention", createdAt: "2026-10-01T00:03:05.000Z" }
    const view = render(
      createElement(InboxUnreadMessages, {
        channelId: "parent", throughSeq: 41, mentionsOnly: true,
        mentions: [
          { id: "men-sys", kind: "mention", server: "Workspace", serverId: "s1", channel: "general", channelId: "parent", m: systemMsg },
          { id: "men-real", kind: "mention", server: "Workspace", serverId: "s1", channel: "general", channelId: "parent", m: realMention },
        ],
      }),
      { wrapper: owner.wrapper },
    )
    try {
      expect(view.getByText("Legitimate @viewer mention")).toBeVisible()
      expect(view.queryByText(/Should never show in inbox/)).toBeNull()
    } finally {
      view.unmount()
    }
  })

  it("auto-expands Updated memory only in DM unread cards whose unread messages are exclusively bot_memory_updated", async () => {
    const makeMemoryEmbed = (eventId: string) => ({
      kind: "bot_memory_updated" as const,
      version: 1 as const,
      botId: "bot-peer",
      eventId,
      occurredAt: "2026-10-01T00:04:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      sections: [{
        section: "Rules",
        changes: [{ op: "added" as const, text: "- Clamp memory diff entries to two lines with ellipsis." }],
      }],
    })

    // 1. DM card with explicit channelType="dm" and memory-only unreads -> auto-expanded, manually collapsible.
    const ownerExplicit = await setup()
    const memOnlyMsg = messageResourceFixture({
      id: "dm-mem-3", channelId: "dm", seq: 3, type: "chat", authorId: "bot-peer",
      createdAt: "2026-10-01T00:04:00.000Z", content: "Updated memory",
      embeds: [makeMemoryEmbed("ev-dm-3")],
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [memOnlyMsg], hasMore: false }))
    const explicitView = render(
      createElement(InboxUnreadMessages, { channelId: "dm", channelType: "dm", throughSeq: 3, mentions: [], continuation: true }),
      { wrapper: ownerExplicit.wrapper },
    )
    try {
      await waitFor(() => {
        const row = explicitView.container.querySelector('[data-private-system-event="memory"]')
        expect(row?.getAttribute("data-memory-update-expanded")).toBe("true")
      })
      expect(explicitView.container.querySelector('[data-slot="memory-update-editorial-rail"]')).not.toBeNull()
      const trigger = explicitView.container.querySelector('button[data-slot="memory-update-trigger"]') as HTMLButtonElement
      fireEvent.click(trigger)
      expect(explicitView.container.querySelector('[data-private-system-event="memory"]')?.getAttribute("data-memory-update-expanded")).toBeNull()
    } finally {
      explicitView.unmount()
    }

    // 2. DM card with omitted channelType falls back to channels.get(channelId)?.type === "dm" -> auto-expanded.
    const ownerFallback = await setup()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [memOnlyMsg], hasMore: false }))
    const fallbackView = render(
      createElement(InboxUnreadMessages, { channelId: "dm", throughSeq: 3, mentions: [], continuation: true }),
      { wrapper: ownerFallback.wrapper },
    )
    try {
      await waitFor(() => {
        const row = fallbackView.container.querySelector('[data-private-system-event="memory"]')
        expect(row?.getAttribute("data-memory-update-expanded")).toBe("true")
      })
    } finally {
      fallbackView.unmount()
    }

    // 3. DM card with memory update + regular chat message -> stays collapsed by default.
    const ownerMixed = await setup()
    const chatReply = messageResourceFixture({
      id: "dm-chat-4", channelId: "dm", seq: 4, type: "chat", authorId: "bot-peer",
      createdAt: "2026-10-01T00:04:05.000Z", content: "Also pushed the visual preview.",
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [memOnlyMsg, chatReply], hasMore: false }))
    const mixedView = render(
      createElement(InboxUnreadMessages, { channelId: "dm", channelType: "dm", throughSeq: 4, mentions: [], continuation: true }),
      { wrapper: ownerMixed.wrapper },
    )
    try {
      await waitFor(() => expect(mixedView.getByText("Also pushed the visual preview.")).toBeVisible())
      const row = mixedView.container.querySelector('[data-private-system-event="memory"]')
      expect(row).not.toBeNull()
      expect(row?.getAttribute("data-memory-update-expanded")).toBeNull()
      expect(mixedView.container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()
    } finally {
      mixedView.unmount()
    }

    // 4. Non-DM channel (text or group_dm) with only memory update -> stays collapsed by default.
    const ownerChannel = await setup()
    const chMemMsg = messageResourceFixture({
      id: "parent-mem-3", channelId: "parent", seq: 3, type: "chat", authorId: "bot-peer",
      createdAt: "2026-10-01T00:04:00.000Z", content: "Updated memory",
      embeds: [makeMemoryEmbed("ev-parent-3")],
    })
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [chMemMsg], hasMore: false }))
    const channelView = render(
      createElement(InboxUnreadMessages, { channelId: "parent", channelType: "text", throughSeq: 3, mentions: [] }),
      { wrapper: ownerChannel.wrapper },
    )
    try {
      await waitFor(() => expect(channelView.container.querySelector('[data-private-system-event="memory"]')).not.toBeNull())
      expect(channelView.container.querySelector('[data-private-system-event="memory"]')?.getAttribute("data-memory-update-expanded")).toBeNull()
      expect(channelView.container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()
    } finally {
      channelView.unmount()
    }

    const ownerGroup = await setup()
    mocks.api.mockResolvedValueOnce(messageReadPageFixture({ messages: [chMemMsg], hasMore: false }))
    const groupView = render(
      createElement(InboxUnreadMessages, { channelId: "parent", channelType: "group_dm", throughSeq: 3, mentions: [] }),
      { wrapper: ownerGroup.wrapper },
    )
    try {
      await waitFor(() => expect(groupView.container.querySelector('[data-private-system-event="memory"]')).not.toBeNull())
      expect(groupView.container.querySelector('[data-private-system-event="memory"]')?.getAttribute("data-memory-update-expanded")).toBeNull()
    } finally {
      groupView.unmount()
    }

    // 5. Loading-state guard: a Bot DM with a memory mention must NOT flash expanded while query.messages is still loading,
    //    and stays collapsed once a regular chat message finishes loading.
    const ownerLoading = await setup()
    let resolvePage!: (page: ReturnType<typeof messageReadPageFixture>) => void
    mocks.api.mockReturnValueOnce(new Promise((resolve) => { resolvePage = resolve }))
    const memoryMention = {
      id: "dm-mem-3", seq: 3, type: "chat" as const, authorId: "bot-peer", authorName: "Alli",
      createdAt: "2026-10-01T00:04:00.000Z", content: "Updated memory",
      botMemoryUpdate: makeMemoryEmbed("ev-dm-loading"),
    }
    const loadingView = render(
      createElement(InboxUnreadMessages, {
        channelId: "dm", channelType: "dm", throughSeq: 4, continuation: true,
        mentions: [{ id: "men-dm-3", server: "", channel: "Alli", channelId: "dm", m: memoryMention }],
      }),
      { wrapper: ownerLoading.wrapper },
    )
    try {
      const rowDuringLoad = loadingView.container.querySelector('[data-private-system-event="memory"]')
      expect(rowDuringLoad).not.toBeNull()
      expect(rowDuringLoad?.getAttribute("data-memory-update-expanded")).toBeNull()
      expect(loadingView.container.querySelector('[data-slot="memory-update-editorial-rail"]')).toBeNull()

      await act(async () => {
        resolvePage(messageReadPageFixture({ messages: [memOnlyMsg, chatReply], hasMore: false }))
      })
      await waitFor(() => expect(loadingView.getByText("Also pushed the visual preview.")).toBeVisible())
      expect(loadingView.container.querySelector('[data-private-system-event="memory"]')?.getAttribute("data-memory-update-expanded")).toBeNull()
    } finally {
      loadingView.unmount()
    }

    // 6. mentionsOnly=true on a Bot DM with memory-only mentions skips query loading and auto-expands immediately.
    const ownerMentionsOnly = await setup()
    const mentionsOnlyView = render(
      createElement(InboxUnreadMessages, {
        channelId: "dm", channelType: "dm", throughSeq: 3, mentionsOnly: true, continuation: true,
        mentions: [{ id: "men-dm-only", server: "", channel: "Alli", channelId: "dm", m: memoryMention }],
      }),
      { wrapper: ownerMentionsOnly.wrapper },
    )
    try {
      expect(mentionsOnlyView.container.querySelector('[data-private-system-event="memory"]')?.getAttribute("data-memory-update-expanded")).toBe("true")
    } finally {
      mentionsOnlyView.unmount()
    }
  })
})
