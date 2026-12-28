import { describe, expect, it } from "vitest"
import { findMessageIndex } from "@/hooks/community/use-conversation-scroll-geometry"
import { estimateFlatItemSize } from "@/components/community/messages/list/message-list-height-cache"
import { resolveItemCacheKey, resolveItemHeightFingerprint } from "./message-list-height-key"
import { computeBelowCount, flattenMessageItems, type FlatItem } from "./message-list-items"
import type { Msg } from "../models/message"

const VIEWER_ID = "viewer-1"

function msg(overrides: Partial<Msg> & { id: string }): Msg {
  return {
    type: "chat",
    seq: 1,
    authorId: "member-a",
    authorName: "Alex",
    content: "step update",
    createdAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  }
}

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function foldItems(
  messages: readonly Msg[],
  opts: {
    newDividerBefore?: string
    expandedGroups?: ReadonlySet<string>
    pinnedOrTaskIds?: ReadonlySet<string>
    unfoldableIds?: ReadonlySet<string>
  } = {},
): FlatItem[] {
  return flattenMessageItems(
    [...messages], opts.newDividerBefore, false, false, false, VIEWER_ID, undefined, undefined, false, undefined,
    opts.pinnedOrTaskIds, false,
    { enabled: true, viewerUserId: VIEWER_ID, expandedGroups: opts.expandedGroups, unfoldableIds: opts.unfoldableIds },
    opts.pinnedOrTaskIds,
  )
}

function concurrentTopicBursts(): Msg[] {
  return [
    msg({ id: "a1", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Fix export overflow", createdAt: atSec(0) }),
    msg({ id: "b1", seq: 2, authorId: "member-d", authorName: "Taylor", content: "Refresh release screenshots", createdAt: atSec(5) }),
    msg({ id: "a2", seq: 3, authorId: "member-a", authorName: "Alex", replyTo: { id: "a1", authorId: VIEWER_ID, authorName: "Viewer", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) }),
    msg({ id: "a3", seq: 4, authorId: "member-b", authorName: "Sam", replyTo: { id: "a2", authorId: "member-a", authorName: "Alex", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) }),
    msg({ id: "a4", seq: 5, authorId: "member-b", authorName: "Sam", replyTo: { id: "a3", authorId: "member-b", authorName: "Sam", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) }),
    msg({ id: "a5", seq: 6, authorId: "member-a", authorName: "Alex", replyTo: { id: "a4", authorId: "member-b", authorName: "Sam", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) }),
    msg({ id: "b2", seq: 7, authorId: "member-c", authorName: "Maya", replyTo: { id: "b1", authorId: "member-d", authorName: "Taylor", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) }),
    msg({ id: "b3", seq: 8, authorId: "member-d", authorName: "Taylor", replyTo: { id: "b2", authorId: "member-c", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) }),
    msg({ id: "b4", seq: 9, authorId: "member-c", authorName: "Maya", replyTo: { id: "b3", authorId: "member-d", authorName: "Taylor", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) }),
  ]
}

function assertMonotonicOrder(messages: readonly Msg[], items: readonly FlatItem[]): void {
  const indexById = new Map(messages.map((m, idx) => [m.id, idx]))
  let prevIndex = -1
  for (const item of items) {
    if (item.kind !== "message") continue
    const idx = indexById.get(item.m.id)
    expect(idx).toBeDefined()
    expect(idx!).toBeGreaterThan(prevIndex)
    prevIndex = idx!
  }
}

describe("viewer-centric message chain folding", () => {
  it("folds viewer-initiated and other-initiated replyTo bursts keeping both opening and ending while staying monotonic", () => {
    const messages = concurrentTopicBursts()
    const items = flattenMessageItems(messages, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    assertMonotonicOrder(messages, items)

    const folds = items.filter((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(folds).toHaveLength(2)
    expect(folds[0]).toMatchObject({
      groupId: "a2",
      count: 3,
      expanded: false,
      hiddenMessageIds: ["a2", "a3", "a4"],
      participants: [
        { id: "member-a", name: "Alex" },
        { id: "member-b", name: "Sam" },
      ],
      replyTo: { id: "a1", authorId: VIEWER_ID, authorName: "Viewer", text: "Fix export overflow" },
    })
    expect(folds[1]).toMatchObject({
      groupId: "b2",
      count: 2,
      expanded: false,
      hiddenMessageIds: ["b2", "b3"],
      participants: [
        { id: "member-c", name: "Maya" },
        { id: "member-d", name: "Taylor" },
      ],
      replyTo: { id: "b1", authorId: "member-d", authorName: "Taylor", text: "Refresh release screenshots" },
    })

    const visibleIds = items.filter((item) => item.kind === "message").map((item) => item.m.id)
    expect(visibleIds).toEqual(["a1", "b1", "a5", "b4"])

    const anchorA = items.find((item) => item.kind === "message" && item.m.id === "a5")
    expect(anchorA?.kind === "message" && anchorA.m.replyTo).toBeUndefined()
    expect(anchorA?.kind === "message" && anchorA.m.grouped).toBe(false)

    const a1Index = items.findIndex((item) => item.kind === "message" && item.m.id === "a1")
    const foldAIndex = items.findIndex((item) => item.kind === "message_chain_fold" && item.groupId === "a2")
    expect(findMessageIndex(items, "a3")).toBe(foldAIndex)
    expect(computeBelowCount(items, a1Index)).toBe(8)
  })

  it("never folds plain non-replyTo messages regardless of author count or timing", () => {
    const plainMessages: Msg[] = [
      msg({ id: "p1", seq: 1, authorId: "member-a", authorName: "Alex", content: "Plain 1", createdAt: atSec(0) }),
      msg({ id: "p2", seq: 2, authorId: "member-a", authorName: "Alex", content: "Plain 2", createdAt: atSec(5) }),
      msg({ id: "p3", seq: 3, authorId: "member-b", authorName: "Sam", content: "Plain 3", createdAt: atSec(10) }),
      msg({ id: "p4", seq: 4, authorId: "member-c", authorName: "Maya", content: "Plain 4", createdAt: atSec(15) }),
      msg({ id: "p5", seq: 5, authorId: "member-a", authorName: "Alex", content: "Plain 5", createdAt: atSec(20) }),
    ]
    const items = flattenMessageItems(plainMessages, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(items.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(items.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["p1", "p2", "p3", "p4", "p5"])
  })

  it("folds interleaved multi-topic replyTo chains independently and enforces strict single-open accordion", () => {
    const interleavedThreeTopics: Msg[] = [
      msg({ id: "a1", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Topic A", createdAt: atSec(0) }),
      msg({ id: "b1", seq: 2, authorId: "member-d", authorName: "Taylor", content: "Topic B", createdAt: atSec(5) }),
      msg({ id: "c1", seq: 3, authorId: "member-e", authorName: "Jordan", content: "Topic C", createdAt: atSec(8) }),
      msg({ id: "a2", seq: 4, authorId: "member-a", replyTo: { id: "a1", authorId: VIEWER_ID, authorName: "Viewer", text: "Topic A" }, createdAt: atSec(10) }),
      msg({ id: "b2", seq: 5, authorId: "member-c", replyTo: { id: "b1", authorId: "member-d", authorName: "Taylor", text: "Topic B" }, createdAt: atSec(15) }),
      msg({ id: "c2", seq: 6, authorId: "member-b", replyTo: { id: "c1", authorId: "member-e", authorName: "Jordan", text: "Topic C" }, createdAt: atSec(18) }),
      msg({ id: "u1", seq: 7, authorId: "member-d", authorName: "Taylor", content: "Standalone unrelated note", createdAt: atSec(19) }),
      msg({ id: "a3", seq: 8, authorId: "member-b", replyTo: { id: "a2", authorId: "member-a", authorName: "Alex", text: "a2" }, createdAt: atSec(20) }),
      msg({ id: "b3", seq: 9, authorId: "member-d", replyTo: { id: "b2", authorId: "member-c", authorName: "Maya", text: "b2" }, createdAt: atSec(25) }),
      msg({ id: "c3", seq: 10, authorId: "member-e", replyTo: { id: "c2", authorId: "member-b", authorName: "Sam", text: "c2" }, createdAt: atSec(28) }),
      msg({ id: "a4", seq: 11, authorId: "member-a", replyTo: { id: "a3", authorId: "member-b", authorName: "Sam", text: "a3" }, createdAt: atSec(30) }),
      msg({ id: "b4", seq: 12, authorId: "member-c", replyTo: { id: "b3", authorId: "member-d", authorName: "Taylor", text: "b3" }, createdAt: atSec(35) }),
      msg({ id: "c4", seq: 13, authorId: "member-b", replyTo: { id: "c3", authorId: "member-e", authorName: "Jordan", text: "c3" }, createdAt: atSec(38) }),
    ]
    const collapsed = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    const folds = collapsed.filter((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(folds.map((f) => ({ groupId: f.groupId, hidden: f.hiddenMessageIds, replyToId: f.replyTo?.id }))).toEqual([
      { groupId: "a2", hidden: ["a2", "a3"], replyToId: "a1" },
      { groupId: "b2", hidden: ["b2", "b3"], replyToId: "b1" },
      { groupId: "c2", hidden: ["c2", "c3"], replyToId: "c1" },
    ])
    expect(collapsed.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual([
      "a1", "b1", "c1", "u1", "a4", "b4", "c4",
    ])
    assertMonotonicOrder(interleavedThreeTopics, collapsed)

    const revealedB = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
      expandedGroups: new Set(["a2"]),
      revealMessageId: "b3",
    })
    expect(revealedB.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", false],
      ["b2", true],
      ["c2", false],
    ])
    expect(revealedB.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "a1", "b1", "c1", "u1", "a4", "b2", "b3", "b4", "c4",
    ])

    const multiPassed = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
      expandedGroups: new Set(["a2", "b2", "c2"]),
    })
    expect(multiPassed.filter((i) => i.kind === "message_chain_fold" && i.expanded)).toHaveLength(1)

    // Fan-out replies among non-viewer speakers under one root stay folded together.
    const fanOut: Msg[] = [
      msg({ id: "fo-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Ship release", createdAt: atSec(0) }),
      msg({ id: "fo-1", seq: 2, authorId: "member-a", replyTo: { id: "fo-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Ship release" }, createdAt: atSec(10) }),
      msg({ id: "fo-2", seq: 3, authorId: "member-b", replyTo: { id: "fo-1", authorId: "member-a", authorName: "Alex", text: "fo-1" }, createdAt: atSec(20) }),
      msg({ id: "fo-3", seq: 4, authorId: "member-c", replyTo: { id: "fo-1", authorId: "member-a", authorName: "Alex", text: "fo-1" }, createdAt: atSec(30) }),
      msg({ id: "fo-4", seq: 5, authorId: "member-a", replyTo: { id: "fo-3", authorId: "member-c", authorName: "Maya", text: "fo-3" }, createdAt: atSec(40) }),
    ]
    const fanOutFolded = flattenMessageItems(fanOut, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(fanOutFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["fo-root", "fo-4"])
    expect(fanOutFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "fo-1",
      hiddenMessageIds: ["fo-1", "fo-2", "fo-3"],
    })
  })

  it("splits only on the viewer's own replies and preserves day/unread boundaries while treating all other speakers uniformly", () => {
    // Non-viewer replies under the same root merge into one chain; only viewer replies break/split it.
    const viewerMidChainSplit: Msg[] = [
      msg({ id: "sp-root", seq: 1, authorId: "member-d", authorName: "Taylor", content: "Opening question", createdAt: atSec(0) }),
      msg({ id: "sp-1", seq: 2, authorId: "member-a", replyTo: { id: "sp-root", authorId: "member-d", authorName: "Taylor", text: "Opening question" }, createdAt: atSec(10) }),
      msg({ id: "sp-2", seq: 3, authorId: "member-b", replyTo: { id: "sp-1", authorId: "member-a", authorName: "Alex", text: "sp-1" }, createdAt: atSec(20) }),
      msg({ id: "sp-3", seq: 4, authorId: "member-d", authorName: "Taylor", replyTo: { id: "sp-2", authorId: "member-b", authorName: "Sam", text: "sp-2" }, content: "Replied-to endpoint", createdAt: atSec(30) }),
      msg({ id: "sp-v1", seq: 5, authorId: VIEWER_ID, authorName: "Viewer", replyTo: { id: "sp-3", authorId: "member-d", authorName: "Taylor", text: "Replied-to endpoint" }, content: "Also check mobile", createdAt: atSec(40) }),
      msg({ id: "sp-4", seq: 6, authorId: "member-b", replyTo: { id: "sp-v1", authorId: VIEWER_ID, authorName: "Viewer", text: "Also check mobile" }, createdAt: atSec(50) }),
      msg({ id: "sp-5", seq: 7, authorId: "member-d", authorName: "Taylor", replyTo: { id: "sp-4", authorId: "member-b", authorName: "Sam", text: "sp-4" }, createdAt: atSec(60) }),
      msg({ id: "sp-6", seq: 8, authorId: "member-a", replyTo: { id: "sp-5", authorId: "member-d", authorName: "Taylor", text: "sp-5" }, content: "Final conclusion", createdAt: atSec(70) }),
    ]
    const splitCollapsed = flattenMessageItems(viewerMidChainSplit, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(splitCollapsed.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "sp-root", "sp-3", "sp-v1", "sp-6",
    ])
    expect(splitCollapsed.filter((i) => i.kind === "message_chain_fold").map((f) => ({
      groupId: f.groupId,
      hidden: f.hiddenMessageIds,
      replyToId: f.replyTo?.id,
    }))).toEqual([
      { groupId: "sp-1", hidden: ["sp-1", "sp-2"], replyToId: "sp-root" },
      { groupId: "sp-4", hidden: ["sp-4", "sp-5"], replyToId: "sp-v1" },
    ])

    // Viewing the exact same conversation as member-d breaks on member-d's messages instead of viewer-1!
    const fromOtherViewer = flattenMessageItems(viewerMidChainSplit, undefined, false, false, false, "member-d", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: "member-d",
    })
    expect(fromOtherViewer.filter((i) => i.kind === "message").map((i) => i.m.id)).toContain("sp-root")
    expect(fromOtherViewer.filter((i) => i.kind === "message").map((i) => i.m.id)).toContain("sp-3")
    expect(fromOtherViewer.filter((i) => i.kind === "message").map((i) => i.m.id)).toContain("sp-5")

    // Direct viewer reply to root breaks an active run on root without pulling earlier steps past the viewer.
    const viewerBreaksRootRun: Msg[] = [
      msg({ id: "vb-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
      msg({ id: "vb-1", seq: 2, authorId: "member-a", replyTo: { id: "vb-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "vb-2", seq: 3, authorId: "member-b", replyTo: { id: "vb-1", authorId: "member-a", authorName: "Alex", text: "vb-1" }, createdAt: atSec(20) }),
      msg({ id: "vb-3", seq: 4, authorId: "member-a", replyTo: { id: "vb-2", authorId: "member-b", authorName: "Sam", text: "vb-2" }, createdAt: atSec(30) }),
      msg({ id: "vb-v1", seq: 5, authorId: VIEWER_ID, authorName: "Viewer", replyTo: { id: "vb-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }, content: "Hold on", createdAt: atSec(40) }),
      msg({ id: "vb-4", seq: 6, authorId: "member-a", replyTo: { id: "vb-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }, content: "Post-viewer follow-up", createdAt: atSec(50) }),
    ]
    const vbFolded = flattenMessageItems(viewerBreaksRootRun, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(vbFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "vb-root", "vb-3", "vb-v1", "vb-4",
    ])
    expect(vbFolded.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.hiddenMessageIds])).toEqual([
      ["vb-1", ["vb-1", "vb-2"]],
    ])

    // Cross-day boundary: Day 1 has 2 replies and Day 2 has 2 replies -> neither pulls across the date divider.
    const crossDay: Msg[] = [
      msg({ id: "cd-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: "2026-12-20T10:00:00.000Z" }),
      msg({ id: "cd-1", seq: 2, authorId: "member-a", replyTo: { id: "cd-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }, createdAt: "2026-12-20T10:01:00.000Z" }),
      msg({ id: "cd-2", seq: 3, authorId: "member-b", replyTo: { id: "cd-1", authorId: "member-a", authorName: "Alex", text: "cd-1" }, createdAt: "2026-12-20T10:02:00.000Z" }),
      msg({ id: "cd-3", seq: 4, authorId: "member-a", replyTo: { id: "cd-2", authorId: "member-b", authorName: "Sam", text: "cd-2" }, createdAt: "2026-12-22T10:01:00.000Z" }),
      msg({ id: "cd-4", seq: 5, authorId: "member-c", replyTo: { id: "cd-3", authorId: "member-a", authorName: "Alex", text: "cd-3" }, createdAt: "2026-12-22T10:02:00.000Z" }),
    ]
    const crossDayItems = flattenMessageItems(crossDay, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(crossDayItems.some((i) => i.kind === "message_chain_fold")).toBe(false)

    // Cross-day boundary with newDividerBefore: Day 2 unread STILL stays partitioned by date divider.
    expect(foldItems(crossDay, { newDividerBefore: "cd-3" }).some((i) => i.kind === "message_chain_fold")).toBe(false)

    // Same-day newDividerBefore does NOT split a reply chain; fold pill and latest reply land below New.
    const cuRootReply = { id: "cu-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }
    const crossUnread: Msg[] = [
      msg({ id: "cu-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
      msg({ id: "cu-1", seq: 2, authorId: "member-a", replyTo: cuRootReply, createdAt: atSec(10) }),
      msg({
        id: "cu-2", seq: 3, authorId: "member-b",
        replyTo: { id: "cu-1", authorId: "member-a", authorName: "Alex", text: "cu-1" }, createdAt: atSec(20),
      }),
      msg({ id: "cu-other", seq: 4, authorId: "member-d", authorName: "Taylor", content: "Unread starts", createdAt: atSec(30) }),
      msg({
        id: "cu-3", seq: 5, authorId: "member-a",
        replyTo: { id: "cu-2", authorId: "member-b", authorName: "Sam", text: "cu-2" }, createdAt: atSec(40),
      }),
    ]
    const crossUnreadItems = foldItems(crossUnread, { newDividerBefore: "cu-other" })
    assertMonotonicOrder(crossUnread, crossUnreadItems)
    const cuDividerIdx = crossUnreadItems.findIndex((i) => i.kind === "divider" && i.newDivider)
    const cuFoldIdx = crossUnreadItems.findIndex((i) => i.kind === "message_chain_fold")
    const cuLastIdx = crossUnreadItems.findIndex((i) => i.kind === "message" && i.m.id === "cu-3")
    expect(cuDividerIdx).toBeGreaterThan(-1)
    expect(cuFoldIdx).toBeGreaterThan(cuDividerIdx)
    expect(cuLastIdx).toBe(cuFoldIdx + 1)
    expect(crossUnreadItems[cuFoldIdx]).toMatchObject({ groupId: "cu-1", count: 2, hiddenMessageIds: ["cu-1", "cu-2"] })

    // Expanding a cross-unread fold renders folded steps inline with cu-3 below New (cu-other stays above).
    const crossUnreadExpanded = foldItems(crossUnread, {
      newDividerBefore: "cu-other",
      expandedGroups: new Set(["cu-1"]),
    })
    expect(crossUnreadExpanded.find((i) => i.kind === "message_chain_fold")).toMatchObject({ groupId: "cu-1", expanded: true })
    expect(crossUnreadExpanded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "cu-root", "cu-other", "cu-1", "cu-2", "cu-3",
    ])

    // Case C: when folding empties read messages between DateDivider and NewDivider, merge them into one divider.
    const mdRootReply = { id: "md-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Earlier day root" }
    const mergedDividerChain: Msg[] = [
      msg({
        id: "md-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer",
        content: "Earlier day root", createdAt: "2026-12-21T10:00:00.000Z",
      }),
      msg({ id: "md-1", seq: 2, authorId: "member-a", replyTo: mdRootReply, createdAt: "2026-12-22T10:00:10.000Z" }),
      msg({ id: "md-2", seq: 3, authorId: "member-a", replyTo: mdRootReply, createdAt: "2026-12-22T10:00:20.000Z" }),
      msg({ id: "md-3", seq: 4, authorId: "member-a", replyTo: mdRootReply, createdAt: "2026-12-22T10:00:30.000Z" }),
    ]
    const mergedDividerItems = foldItems(mergedDividerChain, { newDividerBefore: "md-2" })
    const day2Dividers = mergedDividerItems.filter((i) => i.kind === "divider" && i.messageId !== "md-root")
    expect(day2Dividers).toHaveLength(1)
    expect(day2Dividers[0]).toMatchObject({ kind: "divider", key: "new:msg:id:md-2", newDivider: true })
    expect(day2Dividers[0]?.kind === "divider" && Boolean(day2Dividers[0].dateLabel)).toBe(true)
    expect(resolveItemHeightFingerprint(day2Dividers[0]!)).toBe("div:1:1")

    // First unread message inside the reply chain (newDividerBefore === first reply) folds cleanly under New.
    const unreadRootReply = { id: "uc-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }
    const unreadStartsInChain: Msg[] = [
      msg({ id: "uc-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
      msg({ id: "uc-1", seq: 2, authorId: "member-a", replyTo: unreadRootReply, createdAt: atSec(10) }),
      msg({ id: "uc-2", seq: 3, authorId: "member-a", replyTo: unreadRootReply, createdAt: atSec(20) }),
      msg({ id: "uc-3", seq: 4, authorId: "member-a", replyTo: unreadRootReply, createdAt: atSec(30) }),
    ]
    const ucItems = foldItems(unreadStartsInChain, { newDividerBefore: "uc-1" })
    assertMonotonicOrder(unreadStartsInChain, ucItems)
    const ucDividerIdx = ucItems.findIndex((i) => i.kind === "divider" && i.newDivider)
    const ucFoldIdx = ucItems.findIndex((i) => i.kind === "message_chain_fold")
    expect(ucDividerIdx).toBeGreaterThan(-1)
    expect(ucFoldIdx).toBe(ucDividerIdx + 1)
    expect(ucItems[ucFoldIdx]).toMatchObject({ groupId: "uc-1", count: 2, hiddenMessageIds: ["uc-1", "uc-2"] })

    // Other-initiated chain with only 2 replies (below >= 2 hidden steps threshold) stays unfolded.
    const shortOtherChain: Msg[] = [
      msg({ id: "sh-0", seq: 1, authorId: "member-a", content: "Opener", createdAt: atSec(0) }),
      msg({ id: "sh-1", seq: 2, authorId: "member-b", replyTo: { id: "sh-0", authorId: "member-a", authorName: "Alex", text: "Opener" }, createdAt: atSec(10) }),
      msg({ id: "sh-2", seq: 3, authorId: "member-a", replyTo: { id: "sh-1", authorId: "member-b", authorName: "Sam", text: "sh-1" }, createdAt: atSec(20) }),
    ]
    const shortFolded = flattenMessageItems(shortOtherChain, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(shortFolded.some((i) => i.kind === "message_chain_fold")).toBe(false)
  })

  it("expands a chain with same-author grouping and step roles while keeping sibling folds collapsed", () => {
    const messages = concurrentTopicBursts()
    const onlyAExpanded = flattenMessageItems(messages, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
      expandedGroups: new Set(["a3"]),
    })
    assertMonotonicOrder(messages, onlyAExpanded)

    const visibleA = onlyAExpanded.filter((item) => item.kind === "message")
    expect(visibleA.map((item) => item.m.id)).toEqual(["a1", "b1", "a2", "a3", "a4", "a5", "b4"])
    expect(visibleA.filter((item) => item.chainRole).map((item) => [item.m.id, item.chainRole, item.m.grouped])).toEqual([
      ["a2", "step-first", false],
      ["a3", "step-middle", false],
      ["a4", "step-last", true],
    ])
    expect(onlyAExpanded.filter((item) => item.kind === "message_chain_fold").map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])

    // Same-author conclusion groups with the last expanded step when within the 7-minute window.
    const sameAuthorEnd: Msg[] = [
      msg({ id: "sa-0", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
      msg({ id: "sa-1", seq: 2, authorId: "member-a", replyTo: { id: "sa-0", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "sa-2", seq: 3, authorId: "member-a", replyTo: { id: "sa-1", authorId: "member-a", authorName: "Alex", text: "sa-1" }, createdAt: atSec(20) }),
      msg({ id: "sa-3", seq: 4, authorId: "member-a", replyTo: { id: "sa-2", authorId: "member-a", authorName: "Alex", text: "sa-2" }, createdAt: atSec(30) }),
    ]
    const saExpanded = flattenMessageItems(sameAuthorEnd, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
      expandedGroups: new Set(["sa-1"]),
    })
    const saAnchor = saExpanded.find((i) => i.kind === "message" && i.m.id === "sa-3")
    expect(saAnchor?.kind === "message" && saAnchor.m.grouped).toBe(true)
  })

  it("folds star replies, caps participants at 3 with Member fallback, handles deleted/external roots, and scales past 400 messages", () => {
    const starMessages: Msg[] = [
      msg({ id: "r1", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root prompt", deletedAt: "2026-12-22T10:05:00.000Z", thread: { id: "t-del", name: "old", messageCount: 1 } }),
      msg({ id: "s1", seq: 2, authorId: "member-a", authorName: undefined, replyTo: { id: "r1", authorId: VIEWER_ID, authorName: "Viewer", text: "Root prompt" }, createdAt: atSec(10) }),
      msg({ id: "s2", seq: 3, authorId: "member-b", authorName: "Sam", replyTo: { id: "r1", authorId: VIEWER_ID, authorName: "Viewer", text: "Root prompt" }, createdAt: atSec(20) }),
      msg({ id: "s3", seq: 4, authorId: "member-c", authorName: "Maya", replyTo: { id: "r1", authorId: VIEWER_ID, authorName: "Viewer", text: "Root prompt" }, createdAt: atSec(30) }),
      msg({ id: "s4", seq: 5, authorId: "member-d", authorName: "Taylor", replyTo: { id: "r1", authorId: VIEWER_ID, authorName: "Viewer", text: "Root prompt" }, createdAt: atSec(40) }),
      msg({ id: "s5", seq: 6, authorId: "member-a", authorName: "Alex", replyTo: { id: "r1", authorId: VIEWER_ID, authorName: "Viewer", text: "Root prompt" }, createdAt: atSec(50) }),
    ]
    const items = flattenMessageItems(starMessages, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    const fold = items.find((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(fold).toMatchObject({
      count: 4,
      hiddenMessageIds: ["s1", "s2", "s3", "s4"],
      replyTo: { id: "r1", deleted: true, text: "Original message was deleted" },
    })
    expect(fold?.participants).toEqual([
      { id: "member-a", name: "Member", avatar: null },
      { id: "member-b", name: "Sam", avatar: null },
      { id: "member-c", name: "Maya", avatar: null },
    ])

    // External root not in loaded message window falls back to firstStep.replyTo (live and deleted variants).
    const externalRootMsgs: Msg[] = [
      msg({ id: "e0", seq: 9, authorId: "member-d", authorName: "Taylor", content: "Morning check-in", createdAt: atSec(0) }),
      msg({ id: "e1", seq: 10, authorId: "member-a", replyTo: { id: "ext-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Earlier question" }, createdAt: atSec(10) }),
      msg({ id: "e2", seq: 11, authorId: "member-b", replyTo: { id: "e1", authorId: "member-a", authorName: "Alex", text: "step 1" }, createdAt: atSec(20) }),
      msg({ id: "e3", seq: 12, authorId: "member-a", replyTo: { id: "e2", authorId: "member-b", authorName: "Sam", text: "step 2" }, createdAt: atSec(30) }),
    ]
    const externalItems = flattenMessageItems(externalRootMsgs, undefined, true, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(externalItems.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      count: 2,
      replyTo: { id: "ext-root", authorName: "Viewer", text: "Earlier question" },
    })

    const externalDeletedRootMsgs = externalRootMsgs.map((m) =>
      m.id === "e1" ? { ...m, replyTo: { id: "ext-del", authorName: "Deleted user", text: "", deleted: true } } : m,
    )
    const externalDelItems = flattenMessageItems(externalDeletedRootMsgs, undefined, true, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(externalDelItems.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      replyTo: { id: "ext-del", deleted: true, text: "Original message was deleted" },
    })

    // Channels with > 400 loaded messages keep old replyTo chains folded (O(N), no cap cliff).
    const longHistory: Msg[] = [
      msg({ id: "old-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Old root", createdAt: atSec(0) }),
      msg({ id: "old-1", seq: 2, authorId: "member-a", replyTo: { id: "old-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Old root" }, createdAt: atSec(10) }),
      msg({ id: "old-2", seq: 3, authorId: "member-b", replyTo: { id: "old-1", authorId: "member-a", authorName: "Alex", text: "old-1" }, createdAt: atSec(20) }),
      msg({ id: "old-3", seq: 4, authorId: "member-a", replyTo: { id: "old-2", authorId: "member-b", authorName: "Sam", text: "old-2" }, createdAt: atSec(30) }),
      ...Array.from({ length: 420 }, (_, idx) =>
        msg({ id: `tail-${idx}`, seq: idx + 5, authorId: VIEWER_ID, authorName: "Viewer", content: `tail ${idx}`, createdAt: atSec(60 + idx * 5) }),
      ),
    ]
    const longFolded = flattenMessageItems(longHistory, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    assertMonotonicOrder(longHistory, longFolded)
    expect(longFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "old-1",
      hiddenMessageIds: ["old-1", "old-2"],
    })
  })

  it("folds embeds and reactions while protecting unfoldable items and failing closed when disabled or viewerUserId is missing", () => {
    const foldableWithEmbedsAndReactions: Msg[] = [
      msg({ id: "er-root", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Check PR links", createdAt: atSec(0) }),
      msg({
        id: "er-1",
        seq: 2,
        authorId: "member-a",
        replyTo: { id: "er-root", authorId: VIEWER_ID, authorName: "Viewer", text: "Check PR links" },
        embeds: [{ title: "PR link", url: "https://example.com/pr/1" }],
        createdAt: atSec(10),
      }),
      msg({ id: "er-side", seq: 3, authorId: "member-d", authorName: "Taylor", content: "Unrelated topic", createdAt: atSec(15) }),
      msg({
        id: "er-2",
        seq: 4,
        authorId: "member-b",
        replyTo: { id: "er-1", authorId: "member-a", authorName: "Alex", text: "er-1" },
        reactions: [{ emoji: "👍", count: 1, me: false, userIds: [VIEWER_ID] }],
        createdAt: atSec(20),
      }),
      msg({
        id: "er-3",
        seq: 5,
        authorId: "member-a",
        replyTo: { id: "er-2", authorId: "member-b", authorName: "Sam", text: "er-2" },
        content: "PR verified and ready.",
        createdAt: atSec(30),
      }),
    ]
    const erFolded = flattenMessageItems(foldableWithEmbedsAndReactions, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: VIEWER_ID,
    })
    expect(erFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["er-root", "er-side", "er-3"])
    expect(erFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "er-1",
      count: 2,
      hiddenMessageIds: ["er-1", "er-2"],
    })

    const foldableRichMiddleVariants: Array<{
      label: string
      override: Partial<Msg>
      pinnedOrTaskId?: string
      newDivider?: boolean
    }> = [
      { label: "attachments", override: { attachments: [{ kind: "file", name: "report.md", url: "/report.md", size: "1 KB" }] } },
      { label: "image attachments", override: { attachments: [{ kind: "image", name: "shot.png", url: "/shot.png" }] } },
      { label: "pages", override: { pages: [{ id: "pg-1", title: "Spec", kind: "doc", url: "/p/1" }] as unknown as Msg["pages"] } },
      { label: "thread", override: { thread: { id: "th-1", name: "Details", messageCount: 2 } } },
      { label: "pinned or botTask", override: {}, pinnedOrTaskId: "m2" },
      { label: "newDivider", override: {}, newDivider: true },
    ]

    const rootReply = { id: "m0", authorId: VIEWER_ID, authorName: "Viewer", text: "Root" }
    for (const variant of foldableRichMiddleVariants) {
      const chain: Msg[] = [
        msg({ id: "m0", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
        msg({ id: "m1", seq: 2, authorId: "member-a", replyTo: rootReply, createdAt: atSec(10) }),
        msg({ id: "m2", seq: 3, authorId: "member-b", replyTo: rootReply, createdAt: atSec(20), ...variant.override }),
        msg({ id: "m3", seq: 4, authorId: "member-a", replyTo: rootReply, createdAt: atSec(30) }),
      ]
      const items = foldItems(chain, {
        newDividerBefore: variant.newDivider ? "m2" : undefined,
        pinnedOrTaskIds: variant.pinnedOrTaskId ? new Set([variant.pinnedOrTaskId]) : undefined,
      })
      expect(items.find((i) => i.kind === "message_chain_fold"), `foldable variant: ${variant.label}`).toMatchObject({
        groupId: "m1",
        count: 2,
        hiddenMessageIds: ["m1", "m2"],
      })
      const visibleIds = items.filter((i) => i.kind === "message").map((i) => i.m.id)
      expect(visibleIds, `visible ids for ${variant.label}`).toEqual(["m0", "m3"])
    }

    const protectedMiddleVariants: Array<{ label: string; override: Partial<Msg>; unfoldable?: boolean }> = [
      { label: "inbox @you unfoldableIds", override: {}, unfoldable: true },
      { label: "decisionCard", override: { decisionCard: { kind: "question", requestId: "req-1", questions: [] } as unknown as Msg["decisionCard"] } },
      { label: "approval", override: { approval: { id: "ap-1" } as unknown as Msg["approval"] } },
      { label: "botTrigger approval card", override: { botTrigger: { requestId: "bt-1", botId: "member-a", requesterId: VIEWER_ID, ownerUserId: VIEWER_ID } as unknown as Msg["botTrigger"] } },
      { label: "forwarded", override: { forwarded: { sourceChannelName: "general", items: [] } as unknown as Msg["forwarded"] } },
      { label: "everyone mention", override: { mentionType: "everyone" } },
      { label: "failed", override: { failed: true } },
      { label: "optimistic", override: { seq: undefined } },
    ]

    for (const variant of protectedMiddleVariants) {
      const chain: Msg[] = [
        msg({ id: "m0", seq: 1, authorId: VIEWER_ID, authorName: "Viewer", content: "Root", createdAt: atSec(0) }),
        msg({ id: "m1", seq: 2, authorId: "member-a", replyTo: rootReply, createdAt: atSec(10) }),
        msg({
          id: "m2", seq: 3, authorId: "member-b",
          replyTo: { id: "m1", authorId: "member-a", authorName: "Alex", text: "m1" },
          createdAt: atSec(20), ...variant.override,
        }),
        msg({
          id: "m3", seq: 4, authorId: "member-a",
          replyTo: { id: "m2", authorId: "member-b", authorName: "Sam", text: "m2" }, createdAt: atSec(30),
        }),
      ]
      const items = foldItems(chain, { unfoldableIds: variant.unfoldable ? new Set(["m2"]) : undefined })
      const visibleIds = items.filter((i) => i.kind === "message").map((i) => i.m.id)
      expect(visibleIds, `protected variant: ${variant.label}`).toContain("m2")
      expect(visibleIds, `final conclusion visible for ${variant.label}`).toContain("m3")
    }

    // Fail-closed when disabled or missing viewerUserId.
    const disabled = flattenMessageItems(concurrentTopicBursts(), undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, false, {
      enabled: false,
      viewerUserId: VIEWER_ID,
    })
    expect(disabled.some((i) => i.kind === "message_chain_fold")).toBe(false)

    const missingViewer = flattenMessageItems(concurrentTopicBursts(), undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      viewerUserId: null,
    })
    expect(missingViewer.some((i) => i.kind === "message_chain_fold")).toBe(false)
  })

  it("produces distinct height keys and accurate height estimates for fold items with and without replyTo", () => {
    const withReply: FlatItem = {
      kind: "message_chain_fold",
      key: "message-chain-fold:a2",
      groupId: "a2",
      count: 3,
      expanded: false,
      memberIds: ["a2", "a3", "a4"],
      hiddenMessageIds: ["a2", "a3", "a4"],
      participants: [{ id: "member-a", name: "Alex" }],
      replyTo: { id: "a1", authorName: "Viewer", text: "Root" },
      paddingTop: 8,
      paddingBottom: 4,
    }
    const withoutReply: FlatItem = { ...withReply, replyTo: undefined }
    const expanded: FlatItem = { ...withReply, expanded: true }

    expect(resolveItemHeightFingerprint(withReply)).toBe("mcf:0:3:1:1")
    expect(resolveItemHeightFingerprint(withoutReply)).toBe("mcf:0:3:1:0")
    expect(resolveItemHeightFingerprint(expanded)).toBe("mcf:1:3:1:1")
    expect(resolveItemCacheKey(withReply)).not.toBe(resolveItemCacheKey(withoutReply))
    expect(estimateFlatItemSize(withReply, 640, 1)).toBe(66)
    expect(estimateFlatItemSize(withoutReply, 640, 1)).toBe(40)
  })

  it("collects folded images and non-image files chronologically while skipping stickers and embedded previews", () => {
    const rootReply = { id: "fa-0", authorId: VIEWER_ID, authorName: "Viewer", text: "Share QA artifacts" }
    const chain: Msg[] = [
      msg({
        id: "fa-0",
        seq: 1,
        authorId: VIEWER_ID,
        authorName: "Viewer",
        content: "Share QA artifacts",
        createdAt: atSec(0),
      }),
      msg({
        id: "fa-1",
        seq: 2,
        authorId: "member-a",
        replyTo: rootReply,
        content: "Here is the preview [alook-html-preview](html-1) and [alook-ui](ui-1)",
        attachments: [
          { kind: "image", id: "img-1", name: "first.png", url: "/first.png", width: 1200, height: 800 },
          { kind: "image", id: "stk-1", name: "wave.webp", url: "/wave.webp", displayMode: "sticker" },
          {
            kind: "file", id: "html-1", name: "preview.html",
            url: "/preview.html", size: "4 KB", contentType: "text/html",
          },
          {
            kind: "file", id: "ui-1", name: "card.jsx",
            url: "/card.jsx", size: "2 KB", contentType: "text/javascript",
          },
          {
            kind: "file", id: "doc-1", name: "checklist.md",
            url: "/checklist.md", size: "12 KB", contentType: "text/markdown",
          },
        ],
        createdAt: atSec(10),
      }),
      msg({
        id: "fa-2",
        seq: 3,
        authorId: "member-b",
        replyTo: { id: "fa-1", authorId: "member-a", authorName: "Alex", text: "step 1" },
        content: "Adding second capture and PDF.",
        attachments: [
          { kind: "image", id: "img-2", name: "second.png", url: "/second.png", width: 800, height: 600 },
          {
            kind: "file", id: "doc-2", name: "spec.pdf",
            url: "/spec.pdf", size: "1.4 MB", contentType: "application/pdf",
          },
        ],
        createdAt: atSec(20),
      }),
      msg({
        id: "fa-3",
        seq: 4,
        authorId: "member-a",
        replyTo: { id: "fa-2", authorId: "member-b", authorName: "Sam", text: "step 2" },
        content: "All artifacts attached.",
        createdAt: atSec(30),
      }),
    ]

    const collapsed = foldItems(chain)
    const fold = collapsed.find((i) => i.kind === "message_chain_fold")
    expect(fold).toMatchObject({
      kind: "message_chain_fold",
      expanded: false,
      paddingBottom: 8,
    })
    if (fold?.kind !== "message_chain_fold") throw new Error("expected fold item")
    expect(fold.foldedAttachments?.map((entry) => ({
      messageId: entry.messageId,
      index: entry.index,
      name: entry.attachment.name,
      kind: entry.attachment.kind,
    }))).toEqual([
      { messageId: "fa-1", index: 0, name: "first.png", kind: "image" },
      { messageId: "fa-1", index: 4, name: "checklist.md", kind: "file" },
      { messageId: "fa-2", index: 0, name: "second.png", kind: "image" },
      { messageId: "fa-2", index: 1, name: "spec.pdf", kind: "file" },
    ])

    // Expanding reverts paddingBottom to 4px and restores original messages with their attachments intact.
    const expanded = foldItems(chain, { expandedGroups: new Set(["fa-1"]) })
    const expandedFold = expanded.find((i) => i.kind === "message_chain_fold")
    expect(expandedFold).toMatchObject({ expanded: true, paddingBottom: 4 })
    const restoredIds = expanded.filter((i) => i.kind === "message").map((i) => i.m.id)
    expect(restoredIds).toEqual(["fa-0", "fa-1", "fa-2", "fa-3"])

    // Folded chain with only stickers or no attachments omits foldedAttachments and keeps paddingBottom=4.
    const stickerOnlyChain: Msg[] = [
      chain[0]!,
      msg({
        id: "st-1",
        seq: 2,
        authorId: "member-a",
        replyTo: rootReply,
        attachments: [{ kind: "image", id: "stk-only", name: "hi.webp", url: "/hi.webp", displayMode: "sticker" }],
        createdAt: atSec(10),
      }),
      msg({
        id: "st-2",
        seq: 3,
        authorId: "member-b",
        replyTo: { id: "st-1", authorId: "member-a", authorName: "Alex", text: "st-1" },
        createdAt: atSec(20),
      }),
      msg({
        id: "st-3",
        seq: 4,
        authorId: "member-a",
        replyTo: { id: "st-2", authorId: "member-b", authorName: "Sam", text: "st-2" },
        createdAt: atSec(30),
      }),
    ]
    const stickerFold = foldItems(stickerOnlyChain).find((i) => i.kind === "message_chain_fold")
    expect(stickerFold).toMatchObject({ paddingBottom: 4 })
    if (stickerFold?.kind !== "message_chain_fold") throw new Error("expected sticker fold item")
    expect(stickerFold.foldedAttachments).toBeUndefined()
  })
})
