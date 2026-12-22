import { describe, expect, it } from "vitest"
import { findMessageIndex } from "@/hooks/community/use-conversation-scroll-geometry"
import { estimateFlatItemSize } from "@/components/community/messages/list/message-list-height-cache"
import { resolveItemCacheKey, resolveItemHeightFingerprint } from "./message-list-height-key"
import { computeBelowCount, flattenMessageItems, type FlatItem } from "./message-list-items"
import type { Msg } from "../models/message"

const BOTS = new Set(["bot-alli", "bot-claudette", "bot-maya", "bot-cecilia"])

function msg(overrides: Partial<Msg> & { id: string }): Msg {
  return {
    type: "chat",
    seq: 1,
    authorId: "bot-alli",
    authorName: "Alli",
    content: "step update",
    createdAt: "2026-12-22T10:00:00.000Z",
    ...overrides,
  }
}

function atSec(sec: number): string {
  return new Date(Date.UTC(2026, 11, 22, 10, 0, 0) + sec * 1000).toISOString()
}

function concurrentTopicBursts(): Msg[] {
  return [
    msg({ id: "a1", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Fix export overflow", createdAt: atSec(0) }),
    msg({ id: "b1", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Refresh release screenshots", createdAt: atSec(5) }),
    msg({ id: "a2", seq: 3, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" }, content: "Checked export-sheet", createdAt: atSec(15) }),
    msg({ id: "a3", seq: 4, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "a2", authorId: "bot-alli", authorName: "Alli", text: "Checked export-sheet" }, content: "Switched footer layout", createdAt: atSec(25) }),
    msg({ id: "a4", seq: 5, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "a3", authorId: "bot-claudette", authorName: "Claudette", text: "Switched footer layout" }, content: "Verified dark mode contrast", createdAt: atSec(35) }),
    msg({ id: "a5", seq: 6, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "a4", authorId: "bot-claudette", authorName: "Claudette", text: "Verified dark mode contrast" }, content: "Export overflow fixed", createdAt: atSec(45) }),
    msg({ id: "b2", seq: 7, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b1", authorId: "human-tracy", authorName: "Tracy", text: "Refresh release screenshots" }, content: "Audited release draft", createdAt: atSec(50) }),
    msg({ id: "b3", seq: 8, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b2", authorId: "bot-maya", authorName: "Maya", text: "Audited release draft" }, content: "Captured fresh 390px previews", createdAt: atSec(55) }),
    msg({ id: "b4", seq: 9, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "b3", authorId: "bot-maya", authorName: "Maya", text: "Captured fresh 390px previews" }, content: "Release notes ready", createdAt: atSec(60) }),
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

describe("message chain folding", () => {
  it("folds contiguous concurrent replyTo bursts by canonical rootId while keeping timeline strictly monotonic", () => {
    const messages = concurrentTopicBursts()
    const items = flattenMessageItems(messages, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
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
        { id: "bot-alli", name: "Alli" },
        { id: "bot-claudette", name: "Claudette" },
      ],
      replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Fix export overflow" },
    })
    expect(folds[1]).toMatchObject({
      groupId: "b2",
      count: 2,
      expanded: false,
      hiddenMessageIds: ["b2", "b3"],
      participants: [{ id: "bot-maya", name: "Maya" }],
      replyTo: { id: "b1", authorId: "human-tracy", authorName: "Tracy", text: "Refresh release screenshots" },
    })

    const visibleIds = items.filter((item) => item.kind === "message").map((item) => item.m.id)
    expect(visibleIds).toEqual(["a1", "b1", "a5", "b4"])

    const anchorA = items.find((item) => item.kind === "message" && item.m.id === "a5")
    expect(anchorA?.kind === "message" && anchorA.m.replyTo).toBeUndefined()
    expect(anchorA?.kind === "message" && anchorA.m.grouped).toBe(false)

    // Scroll geometry & below-count integrate hidden folded IDs accurately.
    const a1Index = items.findIndex((item) => item.kind === "message" && item.m.id === "a1")
    const foldAIndex = items.findIndex((item) => item.kind === "message_chain_fold" && item.groupId === "a2")
    expect(findMessageIndex(items, "a3")).toBe(foldAIndex)
    expect(computeBelowCount(items, a1Index)).toBe(8)
  })

  it("never reorders or folds strictly alternating 1-by-1 interleaved topics", () => {
    const interleavedOneByOne: Msg[] = [
      msg({ id: "a1", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Topic A", createdAt: atSec(0) }),
      msg({ id: "b1", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Topic B", createdAt: atSec(5) }),
      msg({ id: "a2", seq: 3, authorId: "bot-alli", replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Topic A" }, createdAt: atSec(10) }),
      msg({ id: "b2", seq: 4, authorId: "bot-maya", replyTo: { id: "b1", authorId: "human-tracy", authorName: "Tracy", text: "Topic B" }, createdAt: atSec(15) }),
      msg({ id: "a3", seq: 5, authorId: "bot-claudette", replyTo: { id: "a2", authorId: "bot-alli", authorName: "Alli", text: "a2" }, createdAt: atSec(20) }),
      msg({ id: "b3", seq: 6, authorId: "bot-maya", replyTo: { id: "b2", authorId: "bot-maya", authorName: "Maya", text: "b2" }, createdAt: atSec(25) }),
      msg({ id: "a4", seq: 7, authorId: "bot-alli", replyTo: { id: "a3", authorId: "bot-claudette", authorName: "Claudette", text: "a3" }, createdAt: atSec(30) }),
      msg({ id: "b4", seq: 8, authorId: "bot-maya", replyTo: { id: "b3", authorId: "bot-maya", authorName: "Maya", text: "b3" }, createdAt: atSec(35) }),
    ]
    const items = flattenMessageItems(interleavedOneByOne, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(items.some((item) => item.kind === "message_chain_fold")).toBe(false)
    expect(items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual([
      "a1", "b1", "a2", "b2", "a3", "b3", "a4", "b4",
    ])
    assertMonotonicOrder(interleavedOneByOne, items)
  })

  it("expands Topic A independently while leaving Topic B collapsed, preserving monotonic timeline order", () => {
    const messages = concurrentTopicBursts()
    const onlyAExpanded = flattenMessageItems(messages, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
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
    const foldsA = onlyAExpanded.filter((item) => item.kind === "message_chain_fold")
    expect(foldsA.map((f) => [f.groupId, f.expanded])).toEqual([
      ["a2", true],
      ["b2", false],
    ])

    const onlyBExpanded = flattenMessageItems(messages, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
      expandedGroups: new Set(["b2"]),
    })
    assertMonotonicOrder(messages, onlyBExpanded)
    expect(onlyBExpanded.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual([
      "a1", "b1", "a5", "b2", "b3", "b4",
    ])
    expect(onlyBExpanded.filter((item) => item.kind === "message_chain_fold").map((f) => f.expanded)).toEqual([false, true])
  })

  it("folds star replies pointing to the same root and uses fallback replyTo when root is outside window or deleted", () => {
    const starMessages: Msg[] = [
      msg({ id: "r1", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root prompt", deletedAt: "2026-12-22T10:05:00.000Z", thread: { id: "t-del", name: "old", messageCount: 1 } }),
      msg({ id: "s1", seq: 2, authorId: "bot-alli", replyTo: { id: "r1", authorId: "human-gus", authorName: "Gus", text: "Root prompt" }, createdAt: atSec(10) }),
      msg({ id: "s2", seq: 3, authorId: "bot-claudette", replyTo: { id: "r1", authorId: "human-gus", authorName: "Gus", text: "Root prompt" }, createdAt: atSec(20) }),
      msg({ id: "s3", seq: 4, authorId: "bot-maya", replyTo: { id: "r1", authorId: "human-gus", authorName: "Gus", text: "Root prompt" }, createdAt: atSec(30) }),
      msg({ id: "s4", seq: 5, authorId: "bot-cecilia", replyTo: { id: "r1", authorId: "human-gus", authorName: "Gus", text: "Root prompt" }, createdAt: atSec(40) }),
      msg({ id: "s5", seq: 6, authorId: "bot-alli", replyTo: { id: "r1", authorId: "human-gus", authorName: "Gus", text: "Root prompt" }, createdAt: atSec(50) }),
    ]
    const items = flattenMessageItems(starMessages, undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    const fold = items.find((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(fold).toMatchObject({
      count: 4,
      hiddenMessageIds: ["s1", "s2", "s3", "s4"],
      replyTo: { id: "r1", deleted: true, text: "Original message was deleted" },
    })
    // Participant avatars are capped at 3 unique bots.
    expect(fold?.participants.map((p) => p.id)).toEqual(["bot-alli", "bot-claudette", "bot-maya"])

    // External root (not in loaded message window, preceded by an earlier same-day message): falls back to suffix[0].replyTo
    const externalRootMsgs: Msg[] = [
      msg({ id: "e0", seq: 9, authorId: "human-tracy", authorName: "Tracy", content: "Morning check-in", createdAt: atSec(0) }),
      msg({ id: "e1", seq: 10, authorId: "bot-alli", replyTo: { id: "ext-root", authorId: "human-gus", authorName: "Gus", text: "Earlier question" }, createdAt: atSec(10) }),
      msg({ id: "e2", seq: 11, authorId: "bot-claudette", replyTo: { id: "e1", authorId: "bot-alli", authorName: "Alli", text: "step 1" }, createdAt: atSec(20) }),
      msg({ id: "e3", seq: 12, authorId: "bot-alli", replyTo: { id: "e2", authorId: "bot-claudette", authorName: "Claudette", text: "step 2" }, createdAt: atSec(30) }),
    ]
    const externalItems = flattenMessageItems(externalRootMsgs, undefined, true, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    const extFold = externalItems.find((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(extFold).toMatchObject({
      count: 2,
      replyTo: { id: "ext-root", authorName: "Gus", text: "Earlier question" },
    })
  })

  it("folds contiguous un-replied Bot streaks (single-bot & multi-bot) and respects 7-minute window and threshold >= 3", () => {
    const messages: Msg[] = [
      // Human 3-message streak -> NEVER folded
      msg({ id: "h1", seq: 1, authorId: "human-gus", authorName: "Gus", createdAt: atSec(0) }),
      msg({ id: "h2", seq: 2, authorId: "human-gus", authorName: "Gus", createdAt: atSec(5) }),
      msg({ id: "h3", seq: 3, authorId: "human-gus", authorName: "Gus", createdAt: atSec(10) }),
      // 2-message Bot streak -> below threshold (< 3), stays visible
      msg({ id: "b-short-1", seq: 4, authorId: "bot-alli", createdAt: atSec(20) }),
      msg({ id: "b-short-2", seq: 5, authorId: "bot-alli", createdAt: atSec(25) }),
      // > 7 min gap starts a new multi-bot 4-message streak -> folds first 3
      msg({ id: "b-run-1", seq: 6, authorId: "bot-alli", createdAt: atSec(600) }),
      msg({ id: "b-run-2", seq: 7, authorId: "bot-claudette", authorName: "Claudette", createdAt: atSec(610) }),
      msg({ id: "b-run-3", seq: 8, authorId: "bot-claudette", authorName: "Claudette", createdAt: atSec(620) }),
      msg({ id: "b-run-4", seq: 9, authorId: "bot-alli", createdAt: atSec(630) }),
    ]

    const collapsed = flattenMessageItems(messages, undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    const fold = collapsed.find((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(fold).toMatchObject({
      groupId: "b-run-1",
      count: 3,
      expanded: false,
      hiddenMessageIds: ["b-run-1", "b-run-2", "b-run-3"],
    })
    expect(fold?.replyTo).toBeUndefined()
    expect(collapsed.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "h1", "h2", "h3", "b-short-1", "b-short-2", "b-run-4",
    ])

    // Expand streak -> emits step-first, step-middle, step-last rails
    const expanded = flattenMessageItems(messages, undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
      expandedGroups: new Set(["b-run-1"]),
    })
    expect(expanded.filter((i) => i.kind === "message" && i.chainRole).map((i) => [i.m.id, i.chainRole])).toEqual([
      ["b-run-1", "step-first"],
      ["b-run-2", "step-middle"],
      ["b-run-3", "step-last"],
    ])

    // Rich anchor inside a single-bot streak splits the run; collapsed conclusion always renders with avatar (`grouped: false`).
    const splitByRichAnchor: Msg[] = [
      msg({ id: "ra-0", seq: 1, authorId: "bot-alli", attachments: [{ kind: "file", name: "spec.pdf", url: "/spec.pdf", size: "4 KB" }], createdAt: atSec(0) }),
      msg({ id: "ra-1", seq: 2, authorId: "bot-alli", createdAt: atSec(10) }),
      msg({ id: "ra-2", seq: 3, authorId: "bot-alli", createdAt: atSec(20) }),
      msg({ id: "ra-3", seq: 4, authorId: "bot-alli", createdAt: atSec(30) }),
    ]
    const splitCollapsed = flattenMessageItems(splitByRichAnchor, undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    const trailingAnchor = splitCollapsed.find((i) => i.kind === "message" && i.m.id === "ra-3")
    expect(trailingAnchor?.kind === "message" && trailingAnchor.m.grouped).toBe(false)

    // ReplyTo chain interrupted by a human reply folds BOTH upper (anchored on the bot message
    // replied to by the human) AND lower (anchored on the final bot reply) independently.
    const humanSplit: Msg[] = [
      msg({ id: "hs-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root request", createdAt: atSec(0) }),
      msg({ id: "hs-b1", seq: 2, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "hs-root", authorId: "human-gus", authorName: "Gus", text: "Root request" }, content: "Upper step 1", createdAt: atSec(10) }),
      msg({ id: "hs-b2", seq: 3, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "hs-b1", authorId: "bot-alli", authorName: "Alli", text: "Upper step 1" }, content: "Upper step 2", createdAt: atSec(20) }),
      msg({ id: "hs-b3", seq: 4, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "hs-b2", authorId: "bot-claudette", authorName: "Claudette", text: "Upper step 2" }, content: "Upper endpoint", createdAt: atSec(30) }),
      msg({ id: "hs-h1", seq: 5, authorId: "human-gus", authorName: "Gus", replyTo: { id: "hs-b3", authorId: "bot-alli", authorName: "Alli", text: "Upper endpoint" }, content: "Good catch, also check mobile", createdAt: atSec(40) }),
      msg({ id: "hs-b4", seq: 6, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "hs-h1", authorId: "human-gus", authorName: "Gus", text: "Good catch, also check mobile" }, content: "Lower step 1", createdAt: atSec(50) }),
      msg({ id: "hs-b5", seq: 7, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "hs-b4", authorId: "bot-claudette", authorName: "Claudette", text: "Lower step 1" }, content: "Lower step 2", createdAt: atSec(60) }),
      msg({ id: "hs-b6", seq: 8, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "hs-b5", authorId: "bot-maya", authorName: "Maya", text: "Lower step 2" }, content: "Final conclusion", createdAt: atSec(70) }),
    ]
    const splitBothCollapsed = flattenMessageItems(humanSplit, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(splitBothCollapsed.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "hs-root", "hs-b3", "hs-h1", "hs-b6",
    ])
    const splitFolds = splitBothCollapsed.filter((i): i is Extract<FlatItem, { kind: "message_chain_fold" }> => i.kind === "message_chain_fold")
    expect(splitFolds.map((f) => ({ groupId: f.groupId, hidden: f.hiddenMessageIds, replyToId: f.replyTo?.id }))).toEqual([
      { groupId: "hs-b1", hidden: ["hs-b1", "hs-b2"], replyToId: "hs-root" },
      { groupId: "hs-b4", hidden: ["hs-b4", "hs-b5"], replyToId: "hs-h1" },
    ])
    // Expanding ONLY upper keeps lower collapsed (independent groupIds).
    const splitUpperExpanded = flattenMessageItems(humanSplit, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
      expandedGroups: new Set(["hs-b1"]),
    })
    expect(splitUpperExpanded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "hs-root", "hs-b1", "hs-b2", "hs-b3", "hs-h1", "hs-b6",
    ])

    // When a human replies directly to the root without quoting B3, B3 still anchors the upper segment.
    const directRootHuman = humanSplit.map((m) =>
      m.id === "hs-h1"
        ? { ...m, replyTo: { id: "hs-root", authorId: "human-gus", authorName: "Gus", text: "Root request" } }
        : m,
    )
    const directRootFolded = flattenMessageItems(directRootHuman, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(directRootFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "hs-root", "hs-b3", "hs-h1", "hs-b6",
    ])

    // Bot-initiated replyTo chain (B1 Bot root -> B2 -> B3 -> B4): BOTH B1 and B4 stay visible; only [B2, B3] fold.
    const botInitiatedChain: Msg[] = [
      msg({ id: "br-1", seq: 1, authorId: "bot-alli", authorName: "Alli", content: "Starting nightly check", createdAt: atSec(0) }),
      msg({ id: "br-2", seq: 2, authorId: "bot-claudette", authorName: "Claudette", replyTo: { id: "br-1", authorId: "bot-alli", authorName: "Alli", text: "Starting nightly check" }, content: "Checked lint", createdAt: atSec(10) }),
      msg({ id: "br-3", seq: 3, authorId: "bot-maya", authorName: "Maya", replyTo: { id: "br-2", authorId: "bot-claudette", authorName: "Claudette", text: "Checked lint" }, content: "Checked mobile", createdAt: atSec(20) }),
      msg({ id: "br-4", seq: 4, authorId: "bot-alli", authorName: "Alli", replyTo: { id: "br-3", authorId: "bot-maya", authorName: "Maya", text: "Checked mobile" }, content: "All checks green", createdAt: atSec(30) }),
    ]
    const botInitiatedFolded = flattenMessageItems(botInitiatedChain, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(botInitiatedFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["br-1", "br-4"])
    const botRootFold = botInitiatedFolded.find((i) => i.kind === "message_chain_fold")
    expect(botRootFold?.kind === "message_chain_fold" && {
      groupId: botRootFold.groupId,
      hidden: botRootFold.hiddenMessageIds,
      replyToId: botRootFold.replyTo?.id,
    }).toEqual({
      groupId: "br-2",
      hidden: ["br-2", "br-3"],
      replyToId: "br-1",
    })
    // P1-2: Channels with > 400 loaded messages keep old replyTo chains folded (no 400-message cliff).
    const longHistory: Msg[] = [
      msg({ id: "old-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Old root", createdAt: atSec(0) }),
      msg({ id: "old-b1", seq: 2, authorId: "bot-alli", replyTo: { id: "old-root", authorId: "human-gus", authorName: "Gus", text: "Old root" }, createdAt: atSec(10) }),
      msg({ id: "old-b2", seq: 3, authorId: "bot-claudette", replyTo: { id: "old-b1", authorId: "bot-alli", authorName: "Alli", text: "old-b1" }, createdAt: atSec(20) }),
      msg({ id: "old-b3", seq: 4, authorId: "bot-alli", replyTo: { id: "old-b2", authorId: "bot-claudette", authorName: "Claudette", text: "old-b2" }, createdAt: atSec(30) }),
      ...Array.from({ length: 420 }, (_, idx) =>
        msg({ id: `tail-${idx}`, seq: idx + 5, authorId: "human-gus", authorName: "Gus", content: `tail ${idx}`, createdAt: atSec(60 + idx * 5) }),
      ),
    ]
    const longFolded = flattenMessageItems(longHistory, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    assertMonotonicOrder(longHistory, longFolded)
    const oldFold = longFolded.find((i) => i.kind === "message_chain_fold")
    expect(oldFold?.kind === "message_chain_fold" && { groupId: oldFold.groupId, hidden: oldFold.hiddenMessageIds }).toEqual({
      groupId: "old-b1",
      hidden: ["old-b1", "old-b2"],
    })
  })

  it("never folds safety-protected messages (pinned, Decision Card, Page, attachment, embed, forwarded, reaction, thread, New divider, @everyone, or disabled preference)", () => {
    const protectedMiddleVariants: Array<{ label: string; override: Partial<Msg>; pinned?: boolean; newDivider?: boolean }> = [
      { label: "pinned", override: {}, pinned: true },
      { label: "decisionCard", override: { decisionCard: { kind: "question", requestId: "req-1", questions: [] } as unknown as Msg["decisionCard"] } },
      { label: "pages", override: { pages: [{ id: "pg-1", title: "Spec", kind: "doc", url: "/p/1" }] as unknown as Msg["pages"] } },
      { label: "attachments", override: { attachments: [{ kind: "file", name: "a.txt", url: "/a.txt", size: "1 KB" }] } },
      { label: "embeds", override: { embeds: [{ title: "Link" }] } },
      { label: "forwarded", override: { forwarded: { sourceChannelName: "general", items: [] } as unknown as Msg["forwarded"] } },
      { label: "reactions", override: { reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["human-gus"] }] } },
      { label: "thread", override: { thread: { id: "th-1", name: "Details", messageCount: 2 } } },
      { label: "everyone mention", override: { mentionType: "everyone" } },
      { label: "newDivider", override: {}, newDivider: true },
      { label: "failed", override: { failed: true } },
      { label: "optimistic", override: { seq: undefined } },
    ]

    for (const variant of protectedMiddleVariants) {
      const chain: Msg[] = [
        msg({ id: "m1", seq: 1, createdAt: atSec(0) }),
        msg({ id: "m2", seq: 2, createdAt: atSec(10), ...variant.override }),
        msg({ id: "m3", seq: 3, createdAt: atSec(20) }),
      ]
      const items = flattenMessageItems(
        chain,
        variant.newDivider ? "m2" : undefined,
        false,
        false,
        false,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        variant.pinned ? new Set(["m2"]) : undefined,
        false,
        { enabled: true, botAuthorIds: BOTS },
      )
      const visibleIds = items.filter((i) => i.kind === "message").map((i) => i.m.id)
      expect(visibleIds, `protected variant: ${variant.label}`).toContain("m2")
      expect(visibleIds, `final conclusion visible for ${variant.label}`).toContain("m3")
    }

    // When disabled (user preference OFF), nothing folds.
    const disabled = flattenMessageItems(concurrentTopicBursts(), undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, {
      enabled: false,
      botAuthorIds: BOTS,
    })
    expect(disabled.some((i) => i.kind === "message_chain_fold")).toBe(false)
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
      participants: [{ id: "bot-alli", name: "Alli" }],
      replyTo: { id: "a1", authorName: "Gus", text: "Root" },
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
})
