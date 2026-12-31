import { afterEach, describe, expect, it, vi } from "vitest"
import type { FlatItem, MessageChainFoldAttachment } from "@/lib/community/messages/message-list-items"
import {
  isFlatItemLayoutEquivalent,
  summarizeFoldedAttachments,
} from "@/lib/community/messages/message-list-height-key"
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
  resolveItemHeightFingerprint,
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
    expect(estimateFlatItemSize({ kind: "leading", key: "rail:leading" })).toBe(174)
    expect(estimateFlatItemSize({ kind: "trailing", key: "rail:trailing" })).toBe(56)
    expect(estimateFlatItemSize({ kind: "divider", key: "new:1", messageId: "m1", newDivider: true })).toBe(24)
    expect(estimateFlatItemSize({ kind: "divider", key: "date:1", messageId: "m1", dateLabel: "Today" })).toBe(34)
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
      thread: { id: "t1", name: "Thread", messageCount: 2, lastReplyAt: "2026-01-01T00:00:00Z" },
    })

    expect(estimateFlatItemSize(singleImage)).toBeGreaterThan(estimateFlatItemSize(ungroupedShort))
    expect(estimateFlatItemSize(imageStack)).toBeGreaterThan(estimateFlatItemSize(ungroupedShort))
    expect(estimateFlatItemSize(rich)).toBeGreaterThan(estimateFlatItemSize(imageStack))
  })

  it("prefers cached measurements in resolveItemSize and falls back to estimateFlatItemSize on miss", () => {
    const item = makeChatItem("m1", { content: "Short" })
    const estimated = estimateFlatItemSize(item, 640)
    expect(resolveItemSize("chan-resolve", item, 640)).toBe(estimated)

    recordMeasuredItemSize("chan-resolve", resolveItemCacheKey(item)!, 184, 640)
    expect(resolveItemSize("chan-resolve", item, 640)).toBe(184)
    expect(resolveItemSize("chan-resolve", item, 800)).toBe(estimateFlatItemSize(item, 800))
    // An un-fingerprinted bare key write must never satisfy a structural resolveItemSize lookup.
    clearMessageListHeightCache()
    recordMeasuredItemSize("chan-resolve", item.key, 184, 640)
    expect(resolveItemSize("chan-resolve", item, 640)).toBe(estimated)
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

  it("caches window.innerWidth until resize/orientationchange and rebinds cleanly across window swaps", () => {
    clearMessageListHeightCache()
    const makeFakeWindow = (initialWidth: number) => {
      let width = initialWidth
      let reads = 0
      const listeners = new Map<string, Set<() => void>>()
      const win = {
        get innerWidth() {
          reads += 1
          return width
        },
        setWidth(next: number) { width = next },
        getReads: () => reads,
        addEventListener(event: string, listener: () => void) {
          let set = listeners.get(event)
          if (!set) {
            set = new Set()
            listeners.set(event, set)
          }
          set.add(listener)
        },
        removeEventListener(event: string, listener: () => void) {
          listeners.get(event)?.delete(listener)
        },
        fire(event: string) {
          for (const listener of listeners.get(event) ?? []) listener()
        },
        listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
      }
      return win
    }
    const winA = makeFakeWindow(390)
    vi.stubGlobal("window", winA)
    try {
      recordObservedScrollRect("chan-mobile", 390, 740)
      expect(winA.getReads()).toBe(1)
      expect(getInitialObservedScrollRect("chan-mobile")).toMatchObject({ width: 390, height: 740, exact: true })
      expect(getInitialObservedScrollRect("chan-mobile")).toMatchObject({ width: 390, height: 740, exact: true })
      expect(winA.getReads()).toBe(1)

      winA.setWidth(1280)
      winA.fire("resize")
      expect(getInitialObservedScrollRect("chan-mobile")).toBeNull()
      expect(winA.getReads()).toBe(2)

      recordObservedScrollRect("chan-rot", 1280, 740)
      winA.setWidth(844)
      winA.fire("orientationchange")
      expect(getInitialObservedScrollRect("chan-rot")).toBeNull()
      expect(winA.getReads()).toBe(3)

      // Swapping global window unbinds winA and binds winB cleanly.
      const winB = makeFakeWindow(1024)
      vi.stubGlobal("window", winB)
      recordObservedScrollRect("chan-b", 1024, 700)
      expect(winA.listenerCount("resize")).toBe(0)
      expect(winA.listenerCount("orientationchange")).toBe(0)
      expect(winB.listenerCount("resize")).toBe(1)
      expect(winB.listenerCount("orientationchange")).toBe(1)

      clearMessageListHeightCache()
      expect(winB.listenerCount("resize")).toBe(0)
      expect(winB.listenerCount("orientationchange")).toBe(0)
    } finally {
      vi.unstubAllGlobals()
      clearMessageListHeightCache()
    }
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
    expect(estimateFlatItemSize(heroLeading, 640)).toBe(174)
  })

  it("invalidates stale cached heights across all structural mutations and replaces slots in place without LRU bloat", () => {
    const scope = "chan-structural"
    const base = makeChatItem("mut-1", { content: "Short message" })
    const baseKey = resolveItemCacheKey(base)!
    recordMeasuredItemSize(scope, baseKey, 64, 390)
    expect(resolveItemSize(scope, base, 390)).toBe(64)

    const variants: Array<{ label: string; item: FlatItem }> = [
      {
        label: "thread added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          thread: { id: "th-1", name: "Thread", messageCount: 1, lastReplyAt: "2026-01-01T00:00:00Z" },
        }),
      },
      {
        label: "reactions added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["u1"] }],
        }),
      },
      {
        label: "more distinct reaction pills",
        item: makeChatItem("mut-1", {
          content: "Short message",
          reactions: [
            { emoji: "👍", count: 1, me: true, userIds: ["u1"] },
            { emoji: "🔥", count: 1, me: false, userIds: ["u2"] },
          ],
        }),
      },
      {
        label: "same-length content edit",
        item: makeChatItem("mut-1", { content: "Edited msg!!!" }),
      },
      {
        label: "multiline content edit",
        item: makeChatItem("mut-1", { content: "Line 1\nLine 2\nLine 3" }),
      },
      {
        label: "soft-delete tombstone with thread",
        item: makeChatItem("mut-1", {
          content: "Short message",
          deletedAt: "2026-01-02T00:00:00Z",
          thread: { id: "th-1", name: "Thread", messageCount: 2, lastReplyAt: "2026-01-01T00:00:00Z" },
        }),
      },
      {
        label: "grouped toggle",
        item: makeChatItem("mut-1", { content: "Short message", grouped: true }),
      },
      {
        label: "replyTo added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          replyTo: { id: "r1", authorId: "u2", authorName: "Bob", text: "Parent" },
        }),
      },
      {
        label: "image attachment added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          attachments: [{ kind: "image", name: "a.png", url: "https://example.com/a.png", width: 800, height: 600 }],
        }),
      },
      {
        label: "inline html preview attachment",
        item: makeChatItem("mut-1", {
          content: "Preview:\n[alook-html-preview](att-html-1)",
          attachments: [{ kind: "file", id: "att-html-1", name: "demo.html", contentType: "text/html", url: "https://example.com/demo.html", size: "4 KB", sizeBytes: 4096 }],
        }),
      },
      {
        label: "embed unfurled",
        item: makeChatItem("mut-1", {
          content: "Short message",
          embeds: [{ title: "Docs", desc: "Overview", image: { url: "https://example.com/e.png" } }],
        }),
      },
      {
        label: "page added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          pages: [{ id: "p1", title: "Spec" } as never],
        }),
      },
      {
        label: "forwarded card added",
        item: makeChatItem("mut-1", {
          content: "Short message",
          forwarded: {
            kind: "forwarded_message",
            sourceKind: "channel",
            sourceLabel: "#general",
            items: [{ authorName: "Bob", content: "Original note", createdAt: "2026-01-01T00:00:00Z" }],
          },
        }),
      },
      {
        label: "failed send bar shown",
        item: makeChatItem("mut-1", { content: "Short message", failed: true }),
      },
      {
        label: "decision card pending",
        item: makeChatItem("mut-1", {
          type: "question",
          decisionCard: {
            kind: "decision_card",
            version: 1,
            assignees: [],
            questions: [{ id: "q1", question: "Ship?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
          },
        }),
      },
      {
        label: "decision card answered",
        item: makeChatItem("mut-1", {
          type: "question",
          decisionCard: {
            kind: "decision_card",
            version: 1,
            assignees: [],
            questions: [{ id: "q1", question: "Ship?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
            respondedUserIds: ["u1"],
          },
        }),
      },
      {
        label: "decision card dismissed",
        item: makeChatItem("mut-1", {
          type: "question",
          decisionCard: {
            kind: "decision_card",
            version: 1,
            assignees: [],
            questions: [{ id: "q1", question: "Ship?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
            viewerDismissed: true,
          },
        }),
      },
      {
        label: "approval approved",
        item: makeChatItem("mut-1", {
          approval: {
            friendshipId: "f1",
            status: "approved",
            waitingOn: null,
            otherProfile: { id: "u2", name: "Bob", discriminator: "0001", avatarVersion: 0, image: null },
            botProfile: { id: "b1", name: "Bot", discriminator: "0002", avatarVersion: 0, image: null },
          },
        }),
      },
      {
        label: "botCreation multi-bot",
        item: makeChatItem("mut-1", {
          botCreation: {
            requestId: "req-1",
            status: "approved",
            requesterId: "u1",
            ownerUserId: "u1",
            createdAt: "2026-01-01T00:00:00Z",
            resolvedAt: "2026-01-01T00:01:00Z",
            bots: [{ itemId: "i1" } as never, { itemId: "i2" } as never],
          },
        }),
      },
      {
        label: "serverSetup approved",
        item: makeChatItem("mut-1", {
          serverSetup: {
            requestId: "ss-1",
            status: "approved",
            requesterId: "u1",
            ownerUserId: "u1",
            createdAt: "2026-01-01T00:00:00Z",
            resolvedAt: "2026-01-01T00:01:00Z",
            name: "Team",
            description: "Desc",
            reason: "Reason",
            members: [{ userId: "u1" } as never],
            createdServer: { id: "s1", name: "Team", discriminator: "0001", handle: "Team#0001", defaultChannelId: "c1", channels: [] },
          },
        }),
      },
      {
        label: "botTrigger approved",
        item: makeChatItem("mut-1", {
          botTrigger: {
            requestId: "bt-1",
            status: "approved",
            requesterId: "u1",
            ownerUserId: "u1",
            createdAt: "2026-01-01T00:00:00Z",
            resolvedAt: "2026-01-01T00:01:00Z",
            action: "create",
            provider: "github",
            category: "webhook",
            transport: "cloud_webhook",
            targetTriggerId: null,
            targetName: "CI",
            reason: "Alerts",
            result: {
              triggerId: "t1",
              name: "CI",
              provider: "github",
              category: "webhook",
              transport: "cloud_webhook",
            },
          },
        }),
      },
      {
        label: "botError present",
        item: makeChatItem("mut-1", {
          botError: {
            kind: "bot_error",
            version: 1,
            botId: "b1",
            eventId: null,
            scope: "runtime",
            code: "timeout",
            message: "Timed out",
            model: null,
            occurredAt: "2026-01-01T00:00:00Z",
          },
        }),
      },
    ]

    let previousFp = resolveItemHeightFingerprint(base)
    for (let i = 0; i < variants.length; i += 1) {
      const { label, item } = variants[i]!
      const nextKey = resolveItemCacheKey(item)!
      const nextFp = resolveItemHeightFingerprint(item)
      expect(nextFp, label).not.toBe(previousFp)
      // Must miss the previously cached measurement and fall back to estimateFlatItemSize.
      expect(getCachedItemSize(scope, nextKey, 390), label).toBeUndefined()
      expect(resolveItemSize(scope, item, 390), label).toBe(estimateFlatItemSize(item, 390))

      const measuredHeight = 100 + i * 7
      recordMeasuredItemSize(scope, nextKey, measuredHeight, 390)
      expect(resolveItemSize(scope, item, 390), label).toBe(measuredHeight)
      // Bare logical key lookup still returns the latest measured size for this slot.
      expect(getCachedItemSize(scope, "msg:id:mut-1", 390), label).toBe(measuredHeight)
      // Previous structural variant was overwritten in place rather than retained alongside.
      expect(getCachedItemSize(scope, baseKey, 390), label).toBeUndefined()
      previousFp = nextFp
    }

    // Empty reactions array produces the same fingerprint as omitted reactions (both render 0px).
    const emptyReactions = makeChatItem("mut-1", { content: "Short message", reactions: [] })
    expect(resolveItemHeightFingerprint(emptyReactions)).toBe(resolveItemHeightFingerprint(base))
  })

  it("adjusts cached measured heights by exact vertical padding delta without discarding tall body measurements", () => {
    const scope = "chan-padding-delta"
    const tallBeforePeer = makeChatItem("tall-1", { content: "Tall body", grouped: true }, { paddingTop: 4, paddingBottom: 8 })
    const tallAfterPeer = makeChatItem("tall-1", { content: "Tall body", grouped: true }, { paddingTop: 4, paddingBottom: 4 })

    recordMeasuredItemSize(scope, resolveItemCacheKey(tallBeforePeer)!, 2913, 883)
    expect(resolveItemSize(scope, tallBeforePeer, 883)).toBe(2913)
    // Losing 4px of paddingBottom when a grouped peer arrives must adjust 2913 -> 2909 exactly instead of falling back to a rough estimate.
    expect(resolveItemSize(scope, tallAfterPeer, 883)).toBe(2909)
    expect(resolveItemCacheKey(tallBeforePeer)).not.toBe(resolveItemCacheKey(tallAfterPeer))
  })

  it("invalidates divider and fold items on structural state transitions", () => {
    const scope = "chan-non-msg"
    const newOnly: FlatItem = { kind: "divider", key: "new:1", messageId: "m1", newDivider: true }
    const newWithDate: FlatItem = { kind: "divider", key: "new:1", messageId: "m1", newDivider: true, dateLabel: "Today" }
    recordMeasuredItemSize(scope, resolveItemCacheKey(newOnly)!, 24, 640)
    expect(resolveItemSize(scope, newOnly, 640)).toBe(24)
    expect(getCachedItemSize(scope, resolveItemCacheKey(newWithDate)!, 640)).toBeUndefined()

    const collapsedPrivateFold: FlatItem = { kind: "private_event_fold", key: "fold:1", groupId: "g1", count: 3, expanded: false }
    const expandedPrivateFold: FlatItem = { kind: "private_event_fold", key: "fold:1", groupId: "g1", count: 3, expanded: true }
    recordMeasuredItemSize(scope, resolveItemCacheKey(collapsedPrivateFold)!, 28, 640)
    expect(getCachedItemSize(scope, resolveItemCacheKey(expandedPrivateFold)!, 640)).toBeUndefined()

    const collapsedBotFold: FlatItem = {
      kind: "bot_error_fold",
      key: "bot-fold:1",
      groupId: "e1",
      count: 2,
      expanded: false,
      memberIds: ["e1", "e2"],
      hiddenMessageIds: ["e1"],
    }
    const expandedBotFold: FlatItem = { ...collapsedBotFold, expanded: true, count: 4 }
    recordMeasuredItemSize(scope, resolveItemCacheKey(collapsedBotFold)!, 34, 640)
    expect(getCachedItemSize(scope, resolveItemCacheKey(expandedBotFold)!, 640)).toBeUndefined()
  })

  it("does not leak LRU entries when a single message mutates repeatedly in place", () => {
    const scope = "chan-lru-no-leak"
    // Fill exactly MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE distinct slots.
    const anchor = makeChatItem("anchor-0", { content: "First slot" })
    recordMeasuredItemSize(scope, resolveItemCacheKey(anchor)!, 72, 640)
    for (let i = 1; i < MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE; i += 1) {
      const item = makeChatItem(`slot-${i}`, { content: `Message ${i}` })
      recordMeasuredItemSize(scope, resolveItemCacheKey(item)!, 60, 640)
    }

    // Mutate the last message 50 times in place (edits + reactions + thread).
    const targetId = `slot-${MAX_HEIGHT_CACHE_ENTRIES_PER_SCOPE - 1}`
    for (let rev = 0; rev < 50; rev += 1) {
      const mutated = makeChatItem(targetId, {
        content: `Updated revision ${rev}`,
        reactions: rev % 2 === 0 ? [{ emoji: "👍", count: 1, me: true, userIds: ["u1"] }] : undefined,
      })
      recordMeasuredItemSize(scope, resolveItemCacheKey(mutated)!, 80 + rev, 640)
    }

    // Because mutations overwrite the same slot in place, anchor-0 must NOT have been evicted.
    expect(resolveItemSize(scope, anchor, 640)).toBe(72)
  })

  it("estimates deleted tombstones, question decision cards, structured cards, forwarded cards, HTML previews, and failed bars accurately", () => {
    const plain = makeChatItem("est-plain", { content: "Short" })
    const plainEstimate = estimateFlatItemSize(plain, 640)

    const deletedWithThread = makeChatItem("est-del", {
      content: "A very long deleted message\n".repeat(20),
      attachments: [{ kind: "image", name: "a.png", url: "https://example.com/a.png", width: 800, height: 600 }],
      deletedAt: "2026-01-02T00:00:00Z",
      thread: { id: "th-del", name: "Thread", messageCount: 2, lastReplyAt: "2026-01-02T00:00:00Z" },
    })
    const deletedEstimate = estimateFlatItemSize(deletedWithThread, 640)
    // Tombstone ignores old content/images and estimates compact notice + thread pill.
    expect(deletedEstimate).toBeLessThan(120)
    expect(deletedEstimate).toBeGreaterThan(50)

    const questionCard = makeChatItem("est-question", {
      type: "question",
      content: "Fallback summary",
      decisionCard: {
        kind: "decision_card",
        version: 1,
        assignees: [],
        questions: [{ id: "q1", question: "Proceed?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
      },
    })
    const dismissedQuestionCard = makeChatItem("est-question-dismissed", {
      type: "question",
      content: "Fallback summary",
      decisionCard: {
        kind: "decision_card",
        version: 1,
        assignees: [],
        questions: [{ id: "q1", question: "Proceed?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }, { id: "o2", label: "No" }] }],
        viewerDismissed: true,
      },
    })
    expect(estimateFlatItemSize(questionCard, 640)).toBeGreaterThanOrEqual(180)
    expect(estimateFlatItemSize(questionCard, 640)).toBeGreaterThan(estimateFlatItemSize(dismissedQuestionCard, 640))

    const serverSetupMsg = makeChatItem("est-ss", {
      serverSetup: {
        requestId: "ss-1",
        status: "pending",
        requesterId: "u1",
        ownerUserId: "u1",
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: null,
        name: "Ops",
        description: "",
        reason: "New project",
        members: [{ userId: "u1" } as never],
      },
    })
    const botTriggerMsg = makeChatItem("est-bt", {
      botTrigger: {
        requestId: "bt-1",
        status: "pending",
        requesterId: "u1",
        ownerUserId: "u1",
        createdAt: "2026-01-01T00:00:00Z",
        resolvedAt: null,
        action: "create",
        provider: "github",
        category: "webhook",
        transport: "cloud_webhook",
        targetTriggerId: null,
        targetName: "CI",
        reason: "Alerts",
      },
    })
    const forwardedMsg = makeChatItem("est-fw", {
      content: "",
      forwarded: {
        kind: "forwarded_message",
        sourceKind: "channel",
        sourceLabel: "#general",
        items: [
          { authorName: "Alice", content: "First", createdAt: "2026-01-01T00:00:00Z" },
          { authorName: "Bob", content: "Second", createdAt: "2026-01-01T00:01:00Z" },
          { authorName: "Carol", content: "Third", createdAt: "2026-01-01T00:02:00Z" },
        ],
      },
    })
    const htmlPreviewMsg = makeChatItem("est-html", {
      content: "Check this chart:\n[alook-html-preview](att-html-1)",
      attachments: [
        { kind: "file", id: "att-html-1", name: "chart.html", contentType: "text/html", url: "https://example.com/chart.html", size: "4 KB", sizeBytes: 4096 },
      ],
    })
    const plainFileMsg = makeChatItem("est-file", {
      content: "Check this chart:",
      attachments: [
        { kind: "file", id: "att-html-1", name: "chart.html", contentType: "text/html", url: "https://example.com/chart.html", size: "4 KB", sizeBytes: 4096 },
      ],
    })
    const failedMsg = makeChatItem("est-failed", { content: "Short", failed: true })

    expect(estimateFlatItemSize(serverSetupMsg, 640)).toBeGreaterThan(plainEstimate + 80)
    expect(estimateFlatItemSize(botTriggerMsg, 640)).toBeGreaterThan(plainEstimate + 80)
    expect(estimateFlatItemSize(forwardedMsg, 640)).toBeGreaterThan(plainEstimate + 60)
    expect(estimateFlatItemSize(htmlPreviewMsg, 640)).toBeGreaterThan(estimateFlatItemSize(plainFileMsg, 640) + 200)
    expect(estimateFlatItemSize(failedMsg, 640)).toBeGreaterThan(plainEstimate)
  })

  it("isolates :secondary split-parent scroll rects from primary full-width rects and fallback", () => {
    recordObservedScrollRect("chan-split", 1066, 784)
    recordObservedScrollRect("chan-split:secondary", 595, 784)

    expect(getInitialObservedScrollRect("chan-split")).toMatchObject({ width: 1066, height: 784, exact: true })
    expect(getInitialObservedScrollRect("chan-split:secondary")).toMatchObject({ width: 595, height: 784, exact: true })
    expect(getInitialObservedScrollRect("chan-other")).toMatchObject({ width: 1066, height: 784, exact: false })
  })

  it("estimates markdown lists, blockquotes, and horizontally scrolling code blocks accurately", () => {
    const plain = makeChatItem("md-plain", { content: "Short intro" }, { paddingTop: 8, paddingBottom: 8 })
    const bulletList = makeChatItem("md-list", {
      content: "Summary:\n- First item\n- Second item\n- Third item",
    }, { paddingTop: 8, paddingBottom: 8 })
    const codeBlock = makeChatItem("md-code", {
      content: "Code:\n```ts\nexport function step(x: number) {\n  return x * 2\n}\n```",
    }, { paddingTop: 8, paddingBottom: 8 })
    const blockquote = makeChatItem("md-quote", {
      content: "> Quoted note with details.\n\nFollow-up paragraph.",
    }, { paddingTop: 8, paddingBottom: 8 })

    expect(estimateFlatItemSize(plain, 1066, 1)).toBe(68)
    expect(estimateFlatItemSize(bulletList, 1066, 1)).toBeGreaterThanOrEqual(180)
    expect(estimateFlatItemSize(codeBlock, 1066, 1)).toBe(estimateFlatItemSize(codeBlock, 390, 1))
    expect(estimateFlatItemSize(codeBlock, 1066, 1)).toBeGreaterThanOrEqual(185)
    expect(estimateFlatItemSize(blockquote, 1066, 1)).toBeGreaterThanOrEqual(105)
  })

  it("estimates structured card height for emailSendApproval messages (P1-4)", () => {
    const emailCard = makeChatItem("em-card-1", {
      content: "Approve email",
      emailSendApproval: {
        kind: "email_send_approval",
        botId: "bot-1",
        approvalId: "emap_1",
        triggerId: "wh-gm-1",
        accountEmail: "owner@gmail.com",
        digest: "a".repeat(64),
        expiresAt: "2026-12-22T12:00:00.000Z",
        status: "pending",
        summary: {
          to: ["alice@example.com"],
          cc: [],
          bcc: [],
          subject: "Launch update",
          attachmentCount: 0,
          attachments: [],
          snippet: "Ready to ship.",
          bodyTruncated: false,
          bodyCharLength: 14,
        },
      },
    })
    const botTriggerCard = makeChatItem("bt-card-1", {
      content: "Trigger request",
      botTrigger: {
        requestId: "req-1",
        status: "pending",
        requesterId: "bot-1",
        ownerUserId: "owner-1",
        createdAt: "2026-12-22T10:00:00.000Z",
        resolvedAt: null,
        action: "create",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        targetTriggerId: null,
        targetName: "Work Gmail",
        reason: "Need Gmail access",
        result: null,
      },
    })
    expect(estimateFlatItemSize(emailCard, 640, 1)).toBe(estimateFlatItemSize(botTriggerCard, 640, 1))
    expect(estimateFlatItemSize(emailCard, 640, 1)).toBeGreaterThanOrEqual(180)
  })

  it("matches mobile (56px) vs desktop (54px) message_chain_fold base height when replyTo is present", () => {
    const foldWithReply: FlatItem = {
      kind: "message_chain_fold",
      key: "message-chain-fold:m1",
      groupId: "m1",
      count: 3,
      expanded: false,
      memberIds: ["m1", "m2", "m3"],
      hiddenMessageIds: ["m1", "m2", "m3"],
      participants: [{ id: "bot-1", name: "Bot" }],
      replyTo: { id: "root", authorName: "Gus", text: "Hello" },
      paddingTop: 8,
      paddingBottom: 4,
    }
    const foldWithoutReply: FlatItem = { ...foldWithReply, replyTo: undefined }
    expect(estimateFlatItemSize(foldWithReply, 390, 1)).toBe(56 + 12)
    expect(estimateFlatItemSize(foldWithReply, 640, 1)).toBe(54 + 12)
    expect(estimateFlatItemSize(foldWithReply, 0, 1)).toBe(54 + 12)
    expect(estimateFlatItemSize(foldWithoutReply, 390, 1)).toBe(28 + 12)
    expect(estimateFlatItemSize(foldWithoutReply, 640, 1)).toBe(28 + 12)
  })

  it("summarizes, fingerprints, compares, and estimates folded attachment shelves deterministically", () => {
    const soloImg: MessageChainFoldAttachment = {
      messageId: "m1",
      index: 0,
      attachment: { kind: "image", id: "i1", name: "wide.webp", url: "/wide.webp", width: 1120, height: 660 },
    }
    const unknownDimsImg: MessageChainFoldAttachment = {
      messageId: "m1",
      index: 0,
      attachment: { kind: "image", id: "i0", name: "nodim.webp", url: "/nodim.webp" },
    }
    const secondImg: MessageChainFoldAttachment = {
      messageId: "m2",
      index: 0,
      attachment: { kind: "image", id: "i2", name: "mob.webp", url: "/mob.webp", width: 390, height: 788 },
    }
    const makeFile = (n: number): MessageChainFoldAttachment => ({
      messageId: `m${n}`,
      index: n,
      attachment: { kind: "file", id: `f${n}`, name: `doc-${n}.md`, url: `/doc-${n}.md`, size: "10 KB" },
    })

    expect(summarizeFoldedAttachments(undefined)).toEqual({
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 0,
    })
    expect(summarizeFoldedAttachments([soloImg, secondImg, makeFile(1)])).toEqual({
      imageCount: 2,
      firstImageWidth: 1120,
      firstImageHeight: 660,
      fileCount: 1,
    })

    const baseFold: Extract<FlatItem, { kind: "message_chain_fold" }> = {
      kind: "message_chain_fold",
      key: "message-chain-fold:m1",
      groupId: "m1",
      count: 2,
      expanded: false,
      memberIds: ["m1", "m2"],
      hiddenMessageIds: ["m1", "m2"],
      participants: [{ id: "bot-1", name: "Bot" }],
      replyTo: { id: "root", authorName: "Gus", text: "Hello" },
      paddingTop: 8,
      paddingBottom: 8,
    }
    const foldSolo = { ...baseFold, foldedAttachments: [soloImg] }
    const foldUnknownSolo = { ...baseFold, foldedAttachments: [unknownDimsImg] }
    const foldStack = { ...baseFold, foldedAttachments: [soloImg, secondImg] }
    const foldTwoFiles = { ...baseFold, foldedAttachments: [makeFile(1), makeFile(2)] }
    const foldFourFiles = {
      ...baseFold,
      foldedAttachments: [makeFile(1), makeFile(2), makeFile(3), makeFile(4)],
    }
    const foldMixed = { ...baseFold, foldedAttachments: [soloImg, secondImg, makeFile(1)] }
    const foldExpanded = { ...foldMixed, expanded: true, paddingBottom: 4 }

    expect(resolveItemHeightFingerprint(foldSolo)).toBe("mcf:0:1:1:a=1:1120x660:0")
    expect(resolveItemHeightFingerprint(foldUnknownSolo)).toBe("mcf:0:1:1:a=1:0x0:0")
    expect(resolveItemHeightFingerprint(foldStack)).toBe("mcf:0:1:1:a=2:0")
    expect(resolveItemHeightFingerprint(foldTwoFiles)).toBe("mcf:0:1:1:a=0:2")
    expect(resolveItemHeightFingerprint(foldFourFiles)).toBe("mcf:0:1:1:a=0:3+")
    expect(resolveItemHeightFingerprint(foldMixed)).toBe("mcf:0:1:1:a=2:1")
    expect(resolveItemHeightFingerprint(foldExpanded)).toBe("mcf:1:1:1")

    const foldOneFile = { ...baseFold, foldedAttachments: [makeFile(1)] }
    const foldImgAndFile = { ...baseFold, foldedAttachments: [soloImg, makeFile(1)] }

    expect(isFlatItemLayoutEquivalent(foldSolo, { ...foldSolo })).toBe(true)
    expect(isFlatItemLayoutEquivalent(foldSolo, foldStack)).toBe(false)
    // Same-length shape transitions must invalidate layout equivalence.
    expect(isFlatItemLayoutEquivalent(foldOneFile, foldSolo)).toBe(false)
    expect(isFlatItemLayoutEquivalent(foldUnknownSolo, foldSolo)).toBe(false)
    expect(isFlatItemLayoutEquivalent(foldImgAndFile, foldStack)).toBe(false)
    expect(isFlatItemLayoutEquivalent(foldImgAndFile, foldTwoFiles)).toBe(false)

    // Desktop (640px) vs mobile (390px) deterministic heights.
    expect(estimateFlatItemSize(foldSolo, 640, 1)).toBe(54 + 6 + 140 + 16)
    expect(estimateFlatItemSize(foldSolo, 390, 1)).toBe(56 + 8 + 120 + 16)
    expect(estimateFlatItemSize({ ...foldSolo, replyTo: undefined }, 390, 1)).toBe(28 + 6 + 120 + 16)
    expect(estimateFlatItemSize(foldUnknownSolo, 640, 1)).toBe(54 + 6 + 140 + 16)
    expect(estimateFlatItemSize(foldStack, 640, 1)).toBe(54 + 6 + 162 + 16)
    expect(estimateFlatItemSize(foldStack, 390, 1)).toBe(56 + 8 + 144 + 16)
    expect(estimateFlatItemSize(foldTwoFiles, 640, 1)).toBe(54 + 6 + 56 * 2 + 6 + 16)
    expect(estimateFlatItemSize(foldFourFiles, 640, 1)).toBe(54 + 6 + 56 * 3 + 12 + 28 + 16)
    expect(estimateFlatItemSize(foldMixed, 640, 1)).toBe(54 + 6 + 162 + 6 + 56 + 16)
    expect(estimateFlatItemSize(foldExpanded, 640, 1)).toBe(54 + 12)
  })

  it("scales divider estimates and narrow-mobile memory-update private_event estimates accurately", () => {
    const divider: FlatItem = { kind: "divider", key: "date:1", messageId: "m1", dateLabel: "Today" }
    expect(estimateFlatItemSize(divider, 390, 1.25)).toBe(Math.round(34 * 1.25))
    const newOnly: FlatItem = { kind: "divider", key: "new:1", messageId: "m1", newDivider: true }
    expect(estimateFlatItemSize(newOnly, 390, 1.25)).toBe(Math.round(24 * 1.25))
    const memPrivate: FlatItem = {
      kind: "private_event",
      key: "pe:mem-1",
      event: {
        id: "mem-1",
        eventKind: "system",
        source: "Bot",
        summary: "Updated memory",
        createdAt: "2026-01-01T00:00:00.000Z",
        memoryUpdate: {
          kind: "bot_memory_updated",
          version: 1,
          botId: "b1",
          eventId: "e1",
          occurredAt: "2026-01-01T00:00:00.000Z",
          memoryChanged: true,
          addedLines: 1,
          removedLines: 0,
          piiFiltered: false,
          truncated: false,
          sections: [],
          experiences: [],
        },
      },
      paddingTop: 2,
      paddingBottom: 4,
    }
    expect(estimateFlatItemSize(memPrivate, 390, 1)).toBe(30)
    expect(estimateFlatItemSize(memPrivate, 800, 1)).toBe(26)
  })
})
