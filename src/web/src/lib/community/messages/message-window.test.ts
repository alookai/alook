import { messageResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { InfiniteQueryObserver } from "@tanstack/react-query"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { freshMessageWindowQueryKey, MAX_MESSAGE_WINDOW_PAGES, messagePageForReading, messagePageNeighbors, messageWindowIdentity, messageWindowOptions, normalizeLeadingNewestTailParam, pageHasEvictedNewer } from "./message-window"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"

const load = vi.hoisted(() => vi.fn())
vi.mock("../account-cache-lifecycle", async (original) => ({
  ...await original<typeof import("../account-cache-lifecycle")>(),
  apiFetchCommunity: (...args: unknown[]) => load(...args),
}))
beforeEach(() => { load.mockReset() })

describe("native message window identity", () => {
  it("keeps initial mode, anchor and tag distinct under the common invalidation prefix", async () => {
    const { client } = await createCommunityQueryOwner()
    const specs = [
      messageWindowOptions(client, "c1", { mode: "newest" }),
      messageWindowOptions(client, "c1", { mode: "anchor", anchor: "m1" }),
      messageWindowOptions(client, "c1", { mode: "anchor", anchor: "m2" }),
      messageWindowOptions(client, "c1", { mode: "anchor", anchor: "m1" }, "tag"),
      messageWindowOptions(client, "c1", { mode: "since", since: "cursor" }),
    ]
    for (const options of specs) client.setQueryData(options.queryKey, { pages: [], pageParams: [] })
    await client.invalidateQueries({ queryKey: communityKeys.channelMessages("c1"), refetchType: "none" })
    expect(client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages("c1") })).toHaveLength(5)
    for (const options of specs) {
      expect(client.getQueryState(options.queryKey)?.isInvalidated).toBe(true)
      expect(messageWindowIdentity(options.queryKey)?.channelId).toBe("c1")
    }
    expect(messageWindowIdentity([...specs[1].queryKey, "reconcile"])).toBeUndefined()
    expect(messageWindowIdentity([...communityKeys.channelMessages("c1"), "tag", "old"])).toBeUndefined()
    expect(messageWindowIdentity(["foreign", "channel", "c1", "messages"])).toBeUndefined()
    expect(messageWindowIdentity([...communityKeys.channelMessages("c1"), "window", { mode: "anchor", anchor: "m1", tag: null, extra: true }])).toBeUndefined()
  })

  it("uses native bidirectional pages and stores only references while the canonical owner holds bodies", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const row = (id: string, seq: number) => messageResourceFixture({ id, channelId: "c1", seq, createdAt: `2026-10-01T00:00:0${seq}.000Z`, content: `Body ${seq}` })
    load.mockResolvedValueOnce({ profiles: [profileResourceFixture()], messages: [row("m2", 2)], olderCursor: "older", newerCursor: "newer", hasMoreOlder: true, hasMoreNewer: true, latestSeq: 3 })
      .mockResolvedValueOnce({ profiles: [profileResourceFixture()], messages: [row("m1", 1)], hasMoreOlder: false, hasMoreNewer: true, newerCursor: "m2", latestSeq: 3 })
      .mockResolvedValueOnce({ profiles: [profileResourceFixture()], messages: [row("m3", 3)], hasMoreOlder: true, hasMoreNewer: false, olderCursor: "m2", latestSeq: 3 })
    const options = messageWindowOptions(client, "c1", { mode: "anchor", anchor: "m2" }, "tag")
    await client.infiniteQuery({ ...options, select: undefined })
    const initial = client.getQueryData(options.queryKey)!
    const reading = messagePageForReading(initial, "m2")!
    expect(messagePageNeighbors(initial, reading)).toEqual({ older: true, newer: true })
    const observer = new InfiniteQueryObserver(client, { ...options, enabled: false })
    const unsubscribe = observer.subscribe(() => {})
    await observer.fetchNextPage()
    expect(messagePageForReading(client.getQueryData(options.queryKey)!, "m2")).toBe(reading)
    expect(messagePageNeighbors(client.getQueryData(options.queryKey)!, reading)).toEqual({ older: false, newer: true })
    await observer.fetchPreviousPage()
    const data = client.getQueryData(options.queryKey)!
    expect(data.pageParams).toEqual([{ mode: "newer", cursor: "newer" }, { mode: "anchor", anchor: "m2" }, { mode: "older", cursor: "older" }])
    expect(data.pages.map((page) => page.messages)).toEqual([[{ id: "m3", seq: 3 }], [{ id: "m2", seq: 2 }], [{ id: "m1", seq: 1 }]])
    const middle = messagePageForReading(data, "m2")!
    expect(messagePageNeighbors(data, middle)).toEqual({ older: false, newer: false })
    expect(messagePageForReading(data, "m1")).not.toBe(middle)
    expect(messagePageNeighbors(data, messagePageForReading(data, "m1")!)).toEqual({ older: false, newer: false })
    expect(messagePageNeighbors(data, messagePageForReading(data, "m3")!)).toEqual({ older: false, newer: false })
    expect(messagePageForReading(data, "reply-target-only")).toBeUndefined()
    expect(load.mock.calls.map(([url]) => url)).toEqual([
      "/api/community/channels/c1/messages?tag=tag&anchor=m2&includeRefs=1",
      "/api/community/channels/c1/messages?tag=tag&cursor=older&includeRefs=1",
      "/api/community/channels/c1/messages?tag=tag&since=newer&includeRefs=1",
    ])
    expect(registry.collections.messages.get("m2")?.content).toBe("Body 2")
    expect(JSON.stringify(data)).not.toContain("Body")
    unsubscribe()
    observer.destroy()
  })

  it("publishes full reply targets without inserting them into the selected window", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const target = messageResourceFixture({ id: "older", seq: 1, content: "**Full** `file_name.ts`", attachments: [{ id: "file", name: "photo.png", url: "/file", thumbnailUrl: null, contentType: "image/png", sizeBytes: 50, width: 1, height: 1 }] })
    const reply = messageResourceFixture({ id: "reply", seq: 100, replyToId: target.id, replyTo: { id: target.id, authorId: target.authorId, authorName: "Viewer" } })
    load.mockResolvedValueOnce({ profiles: [profileResourceFixture()], messages: [reply], relatedMessages: [target], latestSeq: 100, hasMoreOlder: true, hasMoreNewer: false })
    const options = messageWindowOptions(client, "c1", { mode: "newest" })
    await client.infiniteQuery({ ...options, select: undefined })
    const data = client.getQueryData(options.queryKey)!
    expect(data.pages[0].messages).toEqual([{ id: "reply", seq: 100 }])
    expect(data.pages[0]).not.toHaveProperty("relatedMessages")
    expect(registry.collections.messages.get("older")).toMatchObject({ content: target.content, attachments: target.attachments })
    expect(load).toHaveBeenCalledOnce()
  })

  it("bounds retained pages on deep older pagination and recovers a newer cursor after newest-page eviction", async () => {
    const { client } = await createCommunityQueryOwner()
    const totalPages = MAX_MESSAGE_WINDOW_PAGES + 4
    for (let index = 0; index < totalPages; index += 1) {
      const seq = (totalPages - index) * 10
      const createdAt = `2026-10-01T00:${String(seq).padStart(2, "0")}:00.000Z`
      const row = messageResourceFixture({ id: `m${seq}`, channelId: "c-cap", seq, createdAt, content: `Body ${seq}` })
      load.mockResolvedValueOnce({
        profiles: [profileResourceFixture()],
        messages: [row],
        olderCursor: `${createdAt}|m${seq}`,
        hasMoreOlder: index < totalPages - 1,
        hasMoreNewer: index > 0,
        latestSeq: totalPages * 10,
      })
    }

    const options = messageWindowOptions(client, "c-cap", { mode: "newest" })
    await client.infiniteQuery({ ...options, select: undefined })
    const observer = new InfiniteQueryObserver(client, { ...options, enabled: false })
    const unsubscribe = observer.subscribe(() => {})
    try {
      for (let step = 1; step < totalPages; step += 1) {
        await observer.fetchNextPage()
      }
      const data = client.getQueryData(options.queryKey)!
      expect(data.pages.length).toBeLessThanOrEqual(MAX_MESSAGE_WINDOW_PAGES)
      const previousParam = options.getPreviousPageParam?.(data.pages[0]!, data.pages, data.pageParams[0]!, data.pageParams)
      expect(previousParam).toEqual({ mode: "newer", cursor: data.pages[0]!.newestCursor })
    } finally {
      unsubscribe()
      observer.destroy()
    }
  })

  it("clears evicted-newer state once a leading older page confirms hasMoreNewer is false", async () => {
    const { client } = await createCommunityQueryOwner()
    const options = messageWindowOptions(client, "c-tail", { mode: "newest" })
    const olderParam = { mode: "older" as const, cursor: "2026-10-01T00:05:00.000Z|m5" }

    const unconfirmed = { messages: [{ id: "m4", seq: 4 }], newestCursor: "2026-10-01T00:04:00.000Z|m4", latestSeq: 10 }
    expect(pageHasEvictedNewer(unconfirmed, olderParam)).toBe(true)
    expect(options.getPreviousPageParam?.(unconfirmed, [unconfirmed], olderParam, [olderParam])).toEqual({
      mode: "newer",
      cursor: unconfirmed.newestCursor,
    })
    const unconfirmedData = { pages: [unconfirmed], pageParams: [olderParam] }
    expect(messagePageNeighbors(unconfirmedData, messagePageForReading(unconfirmedData, "m4")!)).toEqual({
      older: false,
      newer: true,
    })

    const caughtUp = { ...unconfirmed, hasMoreNewer: false, latestSeq: 4 }
    expect(pageHasEvictedNewer(caughtUp, olderParam)).toBe(false)
    expect(options.getPreviousPageParam?.(caughtUp, [caughtUp], olderParam, [olderParam])).toBeUndefined()
    const caughtUpData = { pages: [caughtUp], pageParams: [olderParam] }
    expect(messagePageNeighbors(caughtUpData, messagePageForReading(caughtUpData, "m4")!)).toEqual({
      older: false,
      newer: false,
    })

    // Server-serialized older pages emit hasMoreNewer: false with channel latestSeq > maxPageSeq.
    const serializedEvicted = { ...unconfirmed, hasMoreNewer: false, latestSeq: 10 }
    expect(pageHasEvictedNewer(serializedEvicted, olderParam)).toBe(true)
    expect(options.getPreviousPageParam?.(serializedEvicted, [serializedEvicted], olderParam, [olderParam])).toEqual({
      mode: "newer",
      cursor: serializedEvicted.newestCursor,
    })
  })

  it("uses both top and bottom visible pages inside an 8-page window without cascading non-boundary pages", () => {
    expect(MAX_MESSAGE_WINDOW_PAGES).toBe(8)
    const pageParams = [
      { mode: "newer" as const, cursor: "c0" },
      { mode: "newer" as const, cursor: "c1" },
      { mode: "anchor" as const, anchor: "m2" },
      { mode: "older" as const, cursor: "c3" },
      { mode: "older" as const, cursor: "c4" },
    ]
    const pages = [
      { messages: [{ id: "m0", seq: 5 }], hasMoreNewer: true, newerCursor: "n0", latestSeq: 20 },
      { messages: [{ id: "m1", seq: 4 }], hasMoreNewer: true, newerCursor: "n1", latestSeq: 20 },
      { messages: [{ id: "m2", seq: 3 }], latestSeq: 20 },
      { messages: [{ id: "m3", seq: 2 }], hasMoreOlder: true, olderCursor: "o3", latestSeq: 20 },
      { messages: [{ id: "m4", seq: 1 }], hasMoreOlder: true, olderCursor: "o4", latestSeq: 20 },
    ]
    const data = { pages, pageParams }
    const p0 = messagePageForReading(data, "m0")!
    const p1 = messagePageForReading(data, "m1")!
    const p2 = messagePageForReading(data, "m2")!
    const p3 = messagePageForReading(data, "m3")!
    const p4 = messagePageForReading(data, "m4")!

    expect(messagePageNeighbors(data, p2)).toEqual({ older: false, newer: false })
    expect(messagePageNeighbors(data, p3)).toEqual({ older: false, newer: false })
    expect(messagePageNeighbors(data, p4)).toEqual({ older: true, newer: false })
    expect(messagePageNeighbors(data, p1)).toEqual({ older: false, newer: false })
    expect(messagePageNeighbors(data, p0)).toEqual({ older: false, newer: true })
    // Tall message spans p1/p2 at viewport top while bottom visible message reaches newest boundary p0.
    expect(messagePageNeighbors(data, p1, p0)).toEqual({ older: false, newer: true })
    expect(messagePageNeighbors(data, p2, p0)).toEqual({ older: false, newer: true })
  })

  it("normalizes leading older and newer tail params back to newest only when initialMode is newest and at live tail", () => {
    const atTailNewer = {
      pages: [{ messages: [{ id: "m550", seq: 550 }], hasMoreOlder: true, hasMoreNewer: false, latestSeq: 550 }],
      pageParams: [{ mode: "newer" as const, cursor: "c500" }],
    }
    const normalizedNewer = normalizeLeadingNewestTailParam(atTailNewer, "newest")
    expect(normalizedNewer.pageParams).toEqual([{ mode: "newest" }])

    const atTailOlder = {
      pages: [{ messages: [{ id: "m550", seq: 550 }], hasMoreOlder: true, hasMoreNewer: false, latestSeq: 550 }],
      pageParams: [{ mode: "older" as const, cursor: "c551" }],
    }
    expect(normalizeLeadingNewestTailParam(atTailOlder, "newest").pageParams).toEqual([{ mode: "newest" }])

    const partialNewer = {
      pages: [{ messages: [{ id: "m500", seq: 500 }], hasMoreOlder: true, hasMoreNewer: true, newerCursor: "c500", latestSeq: 550 }],
      pageParams: [{ mode: "newer" as const, cursor: "c450" }],
    }
    expect(normalizeLeadingNewestTailParam(partialNewer, "newest")).toBe(partialNewer)
    expect(normalizeLeadingNewestTailParam(atTailNewer, "anchor")).toBe(atTailNewer)

    const freshKey = freshMessageWindowQueryKey(communityKeys.channelMessagesWindow("c1", { mode: "newest" }))
    expect(messageWindowIdentity(freshKey)).toBeUndefined()
  })

  it("merges leading newer pages into an existing newest page when collapsing back to a single newest tail", () => {
    const split = {
      pages: [
        {
          messages: [{ id: "m5", seq: 5 }, { id: "m6", seq: 6 }],
          hasMoreOlder: true,
          olderCursor: "c5",
          hasMoreNewer: false,
          newestCursor: "c6",
          latestSeq: 6,
        },
        {
          messages: [{ id: "m3", seq: 3 }, { id: "m4", seq: 4 }],
          hasMoreOlder: true,
          olderCursor: "c3",
          hasMoreNewer: false,
          newestCursor: "c4",
          latestSeq: 4,
        },
        {
          messages: [{ id: "m1", seq: 1 }, { id: "m2", seq: 2 }],
          hasMoreOlder: false,
          hasMoreNewer: false,
          newestCursor: "c2",
          latestSeq: 4,
        },
      ],
      pageParams: [
        { mode: "newer" as const, cursor: "c4" },
        { mode: "newest" as const },
        { mode: "older" as const, cursor: "c3" },
      ],
    }
    const collapsed = normalizeLeadingNewestTailParam(split, "newest")
    expect(collapsed.pageParams).toEqual([{ mode: "newest" }, { mode: "older", cursor: "c3" }])
    expect(collapsed.pages).toHaveLength(2)
    expect(collapsed.pages[0]).toMatchObject({
      messages: [{ id: "m3", seq: 3 }, { id: "m4", seq: 4 }, { id: "m5", seq: 5 }, { id: "m6", seq: 6 }],
      hasMoreOlder: true,
      olderCursor: "c3",
      hasMoreNewer: false,
      newestCursor: "c6",
      latestSeq: 6,
    })
    expect(collapsed.pages[1]).toBe(split.pages[2])

    // Evicted older page with hasMoreNewer: false and latestSeq > maxPageSeq must never be overwritten to newest.
    const evictedOlder = {
      pages: [{
        messages: [{ id: "m50", seq: 50 }],
        hasMoreOlder: true,
        hasMoreNewer: false,
        newestCursor: "2026-10-01T00:00:50.000Z|m50",
        latestSeq: 120,
      }],
      pageParams: [{ mode: "older" as const, cursor: "2026-10-01T00:00:51.000Z|m51" }],
    }
    expect(normalizeLeadingNewestTailParam(evictedOlder, "newest")).toBe(evictedOlder)

    // Non-newer param ahead of an existing newest param must not collapse.
    const olderBeforeNewest = {
      pages: [
        { messages: [{ id: "m5", seq: 5 }], hasMoreOlder: true, hasMoreNewer: false, latestSeq: 5 },
        { messages: [{ id: "m4", seq: 4 }], hasMoreOlder: false, hasMoreNewer: false, latestSeq: 5 },
      ],
      pageParams: [
        { mode: "older" as const, cursor: "c6" },
        { mode: "newest" as const },
      ],
    }
    expect(normalizeLeadingNewestTailParam(olderBeforeNewest, "newest")).toBe(olderBeforeNewest)
  })

  it("normalizes anchorSeq mode to valid anchor_seq WAE surface instead of dropping telemetry", async () => {
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    const prevWindow = globalThis.window
    const prevNavigator = globalThis.navigator
    vi.stubGlobal("window", { location: { pathname: "/c/channels/s1/c1" }, sessionStorage: null })
    vi.stubGlobal("navigator", { sendBeacon, userAgent: "", platform: "" })
    resetAnalyticsFoundationForTests()
    try {
      const { client } = await createCommunityQueryOwner()
      const row = messageResourceFixture({ id: "m42", channelId: "c1", seq: 42 })
      load.mockResolvedValueOnce({ profiles: [profileResourceFixture()], messages: [row], hasMoreOlder: false, hasMoreNewer: false, latestSeq: 42 })
      await client.infiniteQuery({ ...messageWindowOptions(client, "c1", { mode: "anchorSeq", anchorSeq: 42 }), select: undefined })
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
      expect(payload.events[0]).toMatchObject({ kind: "operation", name: "conversation.load", surface: "anchor_seq", outcome: "ok" })
    } finally {
      resetAnalyticsFoundationForTests()
      vi.stubGlobal("window", prevWindow)
      vi.stubGlobal("navigator", prevNavigator)
    }
  })
})
