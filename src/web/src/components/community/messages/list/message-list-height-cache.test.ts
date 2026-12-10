import { afterEach, describe, expect, it } from "vitest"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import {
  clearMessageListHeightCache,
  estimateFlatItemSize,
  getCachedItemSize,
  getInitialObservedScrollRect,
  HEIGHT_CACHE_WIDTH_BUCKET_PX,
  MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE,
  MAX_HEIGHT_CACHE_SCOPES,
  normalizeViewportWidthBucket,
  recordMeasuredItemSize,
  recordObservedScrollRect,
  resolveItemCacheKey,
  resolveItemSize,
} from "./message-list-height-cache"

function makeChatItem(
  id: string,
  overrides: Partial<Extract<FlatItem, { kind: "message" }>["m"]> = {},
  itemOverrides: Partial<Omit<Extract<FlatItem, { kind: "message" }>, "kind" | "m">> = {},
): Extract<FlatItem, { kind: "message" }> {
  return {
    kind: "message",
    key: itemOverrides.key ?? `msg:id:${id}`,
    paddingTop: itemOverrides.paddingTop,
    paddingBottom: itemOverrides.paddingBottom,
    m: {
      id,
      type: "chat",
      authorId: "u1",
      authorName: "Alice",
      content: "Hello world",
      grouped: false,
      ...overrides,
    },
  }
}

afterEach(() => {
  clearMessageListHeightCache()
})

describe("message-list-height-cache", () => {
  it("evicts least-recently-used scopes beyond MAX_HEIGHT_CACHE_SCOPES", () => {
    for (let i = 0; i < MAX_HEIGHT_CACHE_SCOPES; i += 1) {
      recordMeasuredItemSize(`scope-${i}`, "msg:1", 80 + i, 640)
    }
    // Touch scope-0 so scope-1 becomes the least-recently-used scope.
    expect(getCachedItemSize("scope-0", "msg:1", 640)).toBe(80)

    recordMeasuredItemSize("scope-overflow", "msg:1", 120, 640)

    expect(getCachedItemSize("scope-0", "msg:1", 640)).toBe(80)
    expect(getCachedItemSize("scope-1", "msg:1", 640)).toBeUndefined()
    expect(getCachedItemSize("scope-overflow", "msg:1", 640)).toBe(120)
  })

  it("evicts least-recently-used entries within a scope beyond MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE", () => {
    for (let i = 0; i < MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE; i += 1) {
      recordMeasuredItemSize("chan-1", `msg:${i}`, 60, 640)
    }
    // Promote msg:0 so msg:1 becomes oldest.
    expect(getCachedItemSize("chan-1", "msg:0", 640)).toBe(60)

    recordMeasuredItemSize("chan-1", "msg:extra", 95, 640)

    expect(getCachedItemSize("chan-1", "msg:0", 640)).toBe(60)
    expect(getCachedItemSize("chan-1", "msg:1", 640)).toBeUndefined()
    expect(getCachedItemSize("chan-1", "msg:extra", 640)).toBe(95)
  })

  it("isolates cached heights per (scopeKey, widthBucket) without wiping other widths", () => {
    expect(HEIGHT_CACHE_WIDTH_BUCKET_PX).toBe(16)
    expect(normalizeViewportWidthBucket(640)).toBe(640)
    expect(normalizeViewportWidthBucket(655)).toBe(640)
    expect(normalizeViewportWidthBucket(656)).toBe(656)

    recordMeasuredItemSize("chan-1", "msg:1", 132.4, 642)
    expect(getCachedItemSize("chan-1", "msg:1", 654)).toBe(133)

    // Crossing the 16px bucket misses the new width bucket while keeping the previous width bucket warm.
    expect(getCachedItemSize("chan-1", "msg:1", 656)).toBeUndefined()
    expect(getCachedItemSize("chan-1", "msg:1", 642)).toBe(133)

    // Split/narrow width measurements coexist with full-width measurements for the same scope.
    recordMeasuredItemSize("chan-1", "msg:1", 180, 512)
    expect(getCachedItemSize("chan-1", "msg:1", 512)).toBe(180)
    expect(getCachedItemSize("chan-1", "msg:1", 642)).toBe(133)

    // Non-positive or non-finite measurements are ignored.
    recordMeasuredItemSize("chan-1", "msg:bad-zero", 0, 656)
    recordMeasuredItemSize("chan-1", "msg:bad-nan", Number.NaN, 656)
    expect(getCachedItemSize("chan-1", "msg:bad-zero", 656)).toBeUndefined()
    expect(getCachedItemSize("chan-1", "msg:bad-nan", 656)).toBeUndefined()
  })

  it("estimates heights across all FlatItem kinds and rich message features", () => {
    expect(estimateFlatItemSize({ kind: "leading", key: "rail:leading", hidden: true })).toBe(0)
    expect(estimateFlatItemSize({ kind: "leading", key: "rail:leading" })).toBeGreaterThan(0)
    expect(estimateFlatItemSize({ kind: "trailing", key: "rail:trailing" })).toBe(56)
    expect(estimateFlatItemSize({ kind: "divider", key: "new:1", messageId: "m1", newDivider: true })).toBe(24)
    expect(estimateFlatItemSize({ kind: "divider", key: "date:1", messageId: "m1", dateLabel: "Today" })).toBe(32)
    expect(estimateFlatItemSize({
      kind: "private_event_fold",
      key: "fold:1",
      groupId: "g1",
      count: 3,
      expanded: false,
      paddingTop: 4,
      paddingBottom: 2,
    })).toBe(26)
    expect(estimateFlatItemSize({
      kind: "bot_error_fold",
      key: "bot-error-fold:e1",
      groupId: "e1",
      count: 4,
      expanded: false,
      memberIds: ["e1", "e2", "e3", "e4", "e5"],
      hiddenMessageIds: ["e1", "e2", "e3", "e4"],
      paddingTop: 8,
      paddingBottom: 2,
    })).toBe(34)
    expect(estimateFlatItemSize({
      kind: "private_event",
      key: "pe:1",
      event: { id: "pe1", eventKind: "system", source: "local", summary: "Joined", createdAt: "2026-01-01T00:00:00Z" },
      paddingTop: 2,
      paddingBottom: 2,
    })).toBe(24)

    const systemMsg = makeChatItem("sys", { type: "system", content: "User joined" })
    const groupedShort = makeChatItem("g1", { grouped: true, content: "Hi" }, { paddingTop: 4, paddingBottom: 4 })
    const ungroupedShort = makeChatItem("u1", { grouped: false, content: "Hi" }, { paddingTop: 8, paddingBottom: 8 })
    expect(estimateFlatItemSize(systemMsg)).toBeGreaterThan(0)
    expect(estimateFlatItemSize(ungroupedShort)).toBeGreaterThan(estimateFlatItemSize(groupedShort))

    const longText = makeChatItem("long", { content: "word ".repeat(120) })
    expect(estimateFlatItemSize(longText, 320)).toBeGreaterThan(estimateFlatItemSize(longText, 900))

    const codeBlock = makeChatItem("code", { content: "Intro\n```ts\nconst a = 1\nconst b = 2\nconst c = 3\n```" })
    expect(estimateFlatItemSize(codeBlock)).toBeGreaterThan(estimateFlatItemSize(ungroupedShort))

    const singleImage = makeChatItem("img1", {
      attachments: [{ kind: "image", name: "a.png", url: "https://example.com/a.png", width: 800, height: 600 }],
    })
    const imageStack = makeChatItem("img2", {
      attachments: [
        { kind: "image", name: "a.png", url: "https://example.com/a.png" },
        { kind: "image", name: "b.png", url: "https://example.com/b.png" },
      ],
    })
    const rich = makeChatItem("rich", {
      replyTo: { id: "r1", authorName: "Bob", text: "Original" },
      attachments: [{ kind: "file", name: "spec.pdf", url: "https://example.com/spec.pdf", size: "1 MB" }],
      embeds: [{ title: "Embed", image: { url: "https://example.com/e.png" } }],
      pages: [{ id: "p1", title: "Page" } as never],
      decisionCard: { question: "Pick one", options: [] } as never,
      botError: { message: "Boom" } as never,
      reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["u1"] }],
      thread: { id: "t1", name: "Thread", messageCount: 2, lastMessageAt: "2026-01-01T00:00:00Z" },
    })

    expect(estimateFlatItemSize(singleImage)).toBeGreaterThan(estimateFlatItemSize(ungroupedShort))
    expect(estimateFlatItemSize(imageStack)).toBeGreaterThan(estimateFlatItemSize(ungroupedShort))
    expect(estimateFlatItemSize(rich)).toBeGreaterThan(estimateFlatItemSize(imageStack))
  })

  it("prefers cached measurements in resolveItemSize and falls back to estimateFlatItemSize on miss", () => {
    const item = makeChatItem("m1", { content: "Short" })
    const estimated = estimateFlatItemSize(item, 640)
    expect(resolveItemSize("chan-resolve", item, 640)).toBe(estimated)

    recordMeasuredItemSize("chan-resolve", item.key, 184, 640)
    expect(resolveItemSize("chan-resolve", item, 640)).toBe(184)
    expect(resolveItemSize("chan-resolve", item, 800)).toBe(estimateFlatItemSize(item, 800))
  })

  it("remembers observed scroll rects per scope with LRU eviction and clears on reset", () => {
    expect(getInitialObservedScrollRect("chan-a")).toBeNull()

    recordObservedScrollRect("chan-a", 0, 600)
    expect(getInitialObservedScrollRect("chan-a")).toBeNull()

    recordObservedScrollRect("chan-a", 912.4, 670.2)
    expect(getInitialObservedScrollRect("chan-a")).toMatchObject({ width: 912, height: 670, exact: true })
    expect(getInitialObservedScrollRect("chan-b")).toMatchObject({ width: 912, height: 670, exact: false })

    // Embedded scopes and scoped-only panes record their own rect without poisoning the global fallback.
    recordObservedScrollRect("chan-a:embedded", 460, 670)
    expect(getInitialObservedScrollRect("chan-a:embedded")).toMatchObject({ width: 460, height: 670, exact: true })
    expect(getInitialObservedScrollRect("chan-b")).toMatchObject({ width: 912, height: 670, exact: false })

    recordObservedScrollRect("thread-1", 460, 670, { updateFallback: false })
    expect(getInitialObservedScrollRect("chan-a")).toMatchObject({ width: 912, height: 670, exact: true })
    expect(getInitialObservedScrollRect("thread-1")).toMatchObject({ width: 460, height: 670, exact: true })
    expect(getInitialObservedScrollRect("chan-b")).toMatchObject({ width: 912, height: 670, exact: false })

    for (let i = 0; i < MAX_HEIGHT_CACHE_SCOPES + 4; i += 1) {
      recordObservedScrollRect(`scope-rect-${i}`, 800 + i, 600)
    }
    expect(getInitialObservedScrollRect("chan-a")).toMatchObject({
      width: 800 + MAX_HEIGHT_CACHE_SCOPES + 3,
      height: 600,
    })

    clearMessageListHeightCache()
    expect(getInitialObservedScrollRect("chan-a")).toBeNull()
  })

  it("invalidates cached heights when fontScale changes and scales text estimates proportionally", () => {
    const longTextItem = makeChatItem("long-scale", {
      content: "A reasonably long message that spans multiple wrapped lines when the user increases their text scale preference.",
    })
    recordMeasuredItemSize("chan-scale", longTextItem.key, 92, 640, 1)
    expect(getCachedItemSize("chan-scale", longTextItem.key, 640, 1)).toBe(92)
    expect(getCachedItemSize("chan-scale", longTextItem.key, 640, 1.125)).toBeUndefined()

    const defaultEstimate = estimateFlatItemSize(longTextItem, 640, 1)
    const largeEstimate = estimateFlatItemSize(longTextItem, 640, 1.25)
    expect(largeEstimate).toBeGreaterThan(defaultEstimate)
  })

  it("isolates rail:leading height cache across hidden, loading, and hero states", () => {
    const hiddenLeading: FlatItem = { kind: "leading", key: "rail:leading", hidden: true, leadingState: "hidden" }
    const loadingLeading: FlatItem = { kind: "leading", key: "rail:leading", leadingState: "loading" }
    const heroLeading: FlatItem = { kind: "leading", key: "rail:leading", leadingState: "hero" }

    recordMeasuredItemSize("chan-leading", "rail:leading:loading", 56, 640)
    recordMeasuredItemSize("chan-leading", "rail:leading", 184, 640)

    expect(resolveItemSize("chan-leading", hiddenLeading, 640)).toBe(0)
    expect(resolveItemSize("chan-leading", loadingLeading, 640)).toBe(56)
    expect(resolveItemSize("chan-leading", heroLeading, 640)).toBe(184)
    expect(estimateFlatItemSize(hiddenLeading, 640)).toBe(0)
    expect(estimateFlatItemSize(loadingLeading, 640)).toBe(64)
    expect(estimateFlatItemSize(heroLeading, 640)).toBe(120)
  })

  it("keys cached message heights by thread presence so newly threaded messages never reuse stale pre-thread heights", () => {
    const plain = makeChatItem("last-1", { content: "Short message" })
    const threaded = makeChatItem("last-1", {
      content: "Short message",
      thread: { id: "th-1", name: "Thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" },
    })

    expect(resolveItemCacheKey(plain)).toBe("msg:id:last-1")
    expect(resolveItemCacheKey(threaded)).toBe("msg:id:last-1:thread")

    recordMeasuredItemSize("chan-thread-key", resolveItemCacheKey(plain)!, 64, 390)
    expect(resolveItemSize("chan-thread-key", plain, 390)).toBe(64)
    // Gaining a thread pill must miss the stale 64px entry and use the taller estimate until measured.
    expect(resolveItemSize("chan-thread-key", threaded, 390)).toBe(estimateFlatItemSize(threaded, 390))
    expect(resolveItemSize("chan-thread-key", threaded, 390)).toBeGreaterThan(64)

    recordMeasuredItemSize("chan-thread-key", resolveItemCacheKey(threaded)!, 96, 390)
    expect(resolveItemSize("chan-thread-key", threaded, 390)).toBe(96)
    expect(resolveItemSize("chan-thread-key", plain, 390)).toBe(64)
  })

  it("isolates :secondary split-parent scroll rects from primary full-width rects and fallback", () => {
    recordObservedScrollRect("chan-split", 1066, 784)
    recordObservedScrollRect("chan-split:secondary", 595, 784)

    expect(getInitialObservedScrollRect("chan-split")).toMatchObject({ width: 1066, height: 784, exact: true })
    expect(getInitialObservedScrollRect("chan-split:secondary")).toMatchObject({ width: 595, height: 784, exact: true })
    expect(getInitialObservedScrollRect("chan-other")).toMatchObject({ width: 1066, height: 784, exact: false })
  })
})
