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

  it("folds interleaved 1-by-1 multi-topic replyTo chains (2 and 3 concurrent topics) independently above each anchor", () => {
    const interleavedThreeTopics: Msg[] = [
      msg({ id: "a1", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Topic A", createdAt: atSec(0) }),
      msg({ id: "b1", seq: 2, authorId: "human-tracy", authorName: "Tracy", content: "Topic B", createdAt: atSec(5) }),
      msg({ id: "c1", seq: 3, authorId: "human-alice", authorName: "Alice", content: "Topic C", createdAt: atSec(8) }),
      msg({ id: "a2", seq: 4, authorId: "bot-alli", replyTo: { id: "a1", authorId: "human-gus", authorName: "Gus", text: "Topic A" }, createdAt: atSec(10) }),
      msg({ id: "b2", seq: 5, authorId: "bot-maya", replyTo: { id: "b1", authorId: "human-tracy", authorName: "Tracy", text: "Topic B" }, createdAt: atSec(15) }),
      msg({ id: "c2", seq: 6, authorId: "bot-cecilia", replyTo: { id: "c1", authorId: "human-alice", authorName: "Alice", text: "Topic C" }, createdAt: atSec(18) }),
      msg({ id: "u1", seq: 7, authorId: "human-tracy", authorName: "Tracy", content: "Standalone unrelated note", createdAt: atSec(19) }),
      msg({ id: "a3", seq: 8, authorId: "bot-claudette", replyTo: { id: "a2", authorId: "bot-alli", authorName: "Alli", text: "a2" }, createdAt: atSec(20) }),
      msg({ id: "b3", seq: 9, authorId: "bot-maya", replyTo: { id: "b2", authorId: "bot-maya", authorName: "Maya", text: "b2" }, createdAt: atSec(25) }),
      msg({ id: "c3", seq: 10, authorId: "bot-cecilia", replyTo: { id: "c2", authorId: "bot-cecilia", authorName: "Cecilia", text: "c2" }, createdAt: atSec(28) }),
      msg({ id: "a4", seq: 11, authorId: "bot-alli", replyTo: { id: "a3", authorId: "bot-claudette", authorName: "Claudette", text: "a3" }, createdAt: atSec(30) }),
      msg({ id: "b4", seq: 12, authorId: "bot-maya", replyTo: { id: "b3", authorId: "bot-maya", authorName: "Maya", text: "b3" }, createdAt: atSec(35) }),
      msg({ id: "c4", seq: 13, authorId: "bot-cecilia", replyTo: { id: "c3", authorId: "bot-cecilia", authorName: "Cecilia", text: "c3" }, createdAt: atSec(38) }),
    ]
    const collapsed = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    const folds = collapsed.filter((item): item is Extract<FlatItem, { kind: "message_chain_fold" }> => item.kind === "message_chain_fold")
    expect(folds.map((f) => ({ groupId: f.groupId, hidden: f.hiddenMessageIds, replyToId: f.replyTo?.id }))).toEqual([
      { groupId: "a2", hidden: ["a2", "a3"], replyToId: "a1" },
      { groupId: "b2", hidden: ["b2", "b3"], replyToId: "b1" },
      { groupId: "c2", hidden: ["c2", "c3"], replyToId: "c1" },
    ])
    // Unrelated standalone human message stays untouched at its chronological slot; each anchor stays at its slot.
    expect(collapsed.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual([
      "a1", "b1", "c1", "u1", "a4", "b4", "c4",
    ])
    assertMonotonicOrder(interleavedThreeTopics, collapsed)

    // Strict single-open accordion: revealMessageId targeting Topic B overrides an already-open Topic A on render 1.
    const revealedB = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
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
    expect(findMessageIndex(revealedB, "b3")).toBeGreaterThan(0)

    // Even if a caller supplies multiple expandedGroups IDs, at most 1 chain fold is expanded.
    const multiPassed = flattenMessageItems(interleavedThreeTopics, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
      expandedGroups: new Set(["a2", "b2", "c2"]),
    })
    expect(multiPassed.filter((i) => i.kind === "message_chain_fold" && i.expanded)).toHaveLength(1)

    // Bot-to-bot fan-out replies to an intermediate bot status message fold cleanly without artificial splits.
    const botFanOut: Msg[] = [
      msg({ id: "fo-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Ship v0.1.112", createdAt: atSec(0) }),
      msg({ id: "fo-1", seq: 2, authorId: "bot-alli", replyTo: { id: "fo-root", authorId: "human-gus", authorName: "Gus", text: "Ship v0.1.112" }, createdAt: atSec(10) }),
      msg({ id: "fo-2", seq: 3, authorId: "bot-claudette", replyTo: { id: "fo-1", authorId: "bot-alli", authorName: "Alli", text: "fo-1" }, createdAt: atSec(20) }),
      msg({ id: "fo-3", seq: 4, authorId: "bot-maya", replyTo: { id: "fo-1", authorId: "bot-alli", authorName: "Alli", text: "fo-1" }, createdAt: atSec(30) }),
      msg({ id: "fo-4", seq: 5, authorId: "bot-alli", replyTo: { id: "fo-3", authorId: "bot-maya", authorName: "Maya", text: "fo-3" }, createdAt: atSec(40) }),
    ]
    const fanOutFolded = flattenMessageItems(botFanOut, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(fanOutFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["fo-root", "fo-4"])
    expect(fanOutFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "fo-1",
      hiddenMessageIds: ["fo-1", "fo-2", "fo-3"],
    })
  })

  it("isolates multi-human and hidden-bot branches under the same root, respects divider/human boundaries, and enforces Hide My Bots", () => {
    // Multi-human branches under the same root (h1 -> root, h2 -> root) with interleaved bot replies
    // MUST fold into two independent segments anchored above b3 (replyTo h1) and c3 (replyTo h2).
    const multiHumanBranches: Msg[] = [
      msg({ id: "mh-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Release checklist", createdAt: atSec(0) }),
      msg({ id: "mh-h1", seq: 2, authorId: "human-tracy", authorName: "Tracy", replyTo: { id: "mh-root", authorId: "human-gus", authorName: "Gus", text: "Release checklist" }, content: "Check desktop export", createdAt: atSec(5) }),
      msg({ id: "mh-h2", seq: 3, authorId: "human-alice", authorName: "Alice", replyTo: { id: "mh-root", authorId: "human-gus", authorName: "Gus", text: "Release checklist" }, content: "Check mobile inbox", createdAt: atSec(8) }),
      msg({ id: "mh-b1", seq: 4, authorId: "bot-alli", replyTo: { id: "mh-h1", authorId: "human-tracy", authorName: "Tracy", text: "Check desktop export" }, createdAt: atSec(12) }),
      msg({ id: "mh-c1", seq: 5, authorId: "bot-maya", replyTo: { id: "mh-h2", authorId: "human-alice", authorName: "Alice", text: "Check mobile inbox" }, createdAt: atSec(15) }),
      msg({ id: "mh-b2", seq: 6, authorId: "bot-claudette", replyTo: { id: "mh-b1", authorId: "bot-alli", authorName: "Alli", text: "mh-b1" }, createdAt: atSec(18) }),
      msg({ id: "mh-c2", seq: 7, authorId: "bot-cecilia", replyTo: { id: "mh-c1", authorId: "bot-maya", authorName: "Maya", text: "mh-c1" }, createdAt: atSec(21) }),
      msg({ id: "mh-b3", seq: 8, authorId: "bot-alli", replyTo: { id: "mh-b2", authorId: "bot-claudette", authorName: "Claudette", text: "mh-b2" }, content: "Desktop export verified", createdAt: atSec(24) }),
      msg({ id: "mh-c3", seq: 9, authorId: "bot-maya", replyTo: { id: "mh-c2", authorId: "bot-cecilia", authorName: "Cecilia", text: "mh-c2" }, content: "Mobile inbox verified", createdAt: atSec(27) }),
    ]
    const mhFolded = flattenMessageItems(multiHumanBranches, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(mhFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "mh-root", "mh-h1", "mh-h2", "mh-b3", "mh-c3",
    ])
    expect(mhFolded.filter((i) => i.kind === "message_chain_fold").map((f) => ({
      groupId: f.groupId,
      hidden: f.hiddenMessageIds,
      replyToId: f.replyTo?.id,
    }))).toEqual([
      { groupId: "mh-b1", hidden: ["mh-b1", "mh-b2"], replyToId: "mh-h1" },
      { groupId: "mh-c1", hidden: ["mh-c1", "mh-c2"], replyToId: "mh-h2" },
    ])

    // Hidden-as-human bot acting as an intermediate branch opener (not in botAuthorIds) stops upward
    // traversal identically to a human — zero Hide My Bots leak and independent branch isolation.
    const hiddenBranchOpener = multiHumanBranches.map((m) =>
      m.id === "mh-h2" ? { ...m, authorId: "bot-hidden", authorName: "HiddenBot" } : m,
    )
    const hbFolded = flattenMessageItems(hiddenBranchOpener, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS, // bot-hidden intentionally excluded under Hide My Bots
    })
    expect(hbFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "mh-root", "mh-h1", "mh-h2", "mh-b3", "mh-c3",
    ])
    expect(hbFolded.filter((i) => i.kind === "message_chain_fold").map((f) => ({
      groupId: f.groupId,
      hidden: f.hiddenMessageIds,
      replyToId: f.replyTo?.id,
    }))).toEqual([
      { groupId: "mh-b1", hidden: ["mh-b1", "mh-b2"], replyToId: "mh-h1" },
      { groupId: "mh-c1", hidden: ["mh-c1", "mh-c2"], replyToId: "mh-h2" },
    ])

    // Direct human reply to root breaks an active bot run on root without pulling earlier steps past the human.
    const humanBreaksRootRun: Msg[] = [
      msg({ id: "hb-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root", createdAt: atSec(0) }),
      msg({ id: "hb-b1", seq: 2, authorId: "bot-alli", replyTo: { id: "hb-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "hb-b2", seq: 3, authorId: "bot-claudette", replyTo: { id: "hb-b1", authorId: "bot-alli", authorName: "Alli", text: "hb-b1" }, createdAt: atSec(20) }),
      msg({ id: "hb-b3", seq: 4, authorId: "bot-alli", replyTo: { id: "hb-b2", authorId: "bot-claudette", authorName: "Claudette", text: "hb-b2" }, createdAt: atSec(30) }),
      msg({ id: "hb-h1", seq: 5, authorId: "human-gus", authorName: "Gus", replyTo: { id: "hb-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, content: "Wait, hold on", createdAt: atSec(40) }),
      msg({ id: "hb-b4", seq: 6, authorId: "bot-alli", replyTo: { id: "hb-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, content: "Post-human follow-up", createdAt: atSec(50) }),
    ]
    const hbRunFolded = flattenMessageItems(humanBreaksRootRun, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(hbRunFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "hb-root", "hb-b3", "hb-h1", "hb-b4",
    ])
    expect(hbRunFolded.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.hiddenMessageIds])).toEqual([
      ["hb-b1", ["hb-b1", "hb-b2"]],
    ])

    // Cross-day boundary (24h+ apart so it crosses a local calendar day in every timezone):
    // Day 1 has 2 steps and Day 2 has 2 steps -> neither pulls across the date divider.
    const crossDay: Msg[] = [
      msg({ id: "cd-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root", createdAt: "2026-12-20T10:00:00.000Z" }),
      msg({ id: "cd-1", seq: 2, authorId: "bot-alli", replyTo: { id: "cd-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, createdAt: "2026-12-20T10:01:00.000Z" }),
      msg({ id: "cd-2", seq: 3, authorId: "bot-claudette", replyTo: { id: "cd-1", authorId: "bot-alli", authorName: "Alli", text: "cd-1" }, createdAt: "2026-12-20T10:02:00.000Z" }),
      msg({ id: "cd-3", seq: 4, authorId: "bot-alli", replyTo: { id: "cd-2", authorId: "bot-claudette", authorName: "Claudette", text: "cd-2" }, createdAt: "2026-12-22T10:01:00.000Z" }),
      msg({ id: "cd-4", seq: 5, authorId: "bot-maya", replyTo: { id: "cd-3", authorId: "bot-alli", authorName: "Alli", text: "cd-3" }, createdAt: "2026-12-22T10:02:00.000Z" }),
    ]
    const crossDayItems = flattenMessageItems(crossDay, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(crossDayItems.some((i) => i.kind === "message_chain_fold")).toBe(false)
    const dayDividers = crossDayItems.map((item, idx) => ({ item, idx })).filter(({ item }) => item.kind === "divider")
    expect(dayDividers).toHaveLength(2)
    for (const { idx } of dayDividers) {
      expect(crossDayItems[idx + 1]?.kind).toBe("message")
    }

    // newDividerBefore boundary: steps before unread divider NEVER pull into post-unread conclusion.
    const crossUnread: Msg[] = [
      msg({ id: "cu-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root", createdAt: atSec(0) }),
      msg({ id: "cu-1", seq: 2, authorId: "bot-alli", replyTo: { id: "cu-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "cu-2", seq: 3, authorId: "bot-claudette", replyTo: { id: "cu-1", authorId: "bot-alli", authorName: "Alli", text: "cu-1" }, createdAt: atSec(20) }),
      msg({ id: "cu-other", seq: 4, authorId: "human-tracy", authorName: "Tracy", content: "Unread starts here", createdAt: atSec(30) }),
      msg({ id: "cu-3", seq: 5, authorId: "bot-alli", replyTo: { id: "cu-2", authorId: "bot-claudette", authorName: "Claudette", text: "cu-2" }, createdAt: atSec(40) }),
    ]
    const crossUnreadItems = flattenMessageItems(crossUnread, "cu-other", false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(crossUnreadItems.some((i) => i.kind === "message_chain_fold")).toBe(false)
    const newDividerIdx = crossUnreadItems.findIndex((i) => i.kind === "divider" && i.newDivider)
    expect(newDividerIdx).toBeGreaterThan(0)
    expect(crossUnreadItems[newDividerIdx + 1]?.kind === "message" && crossUnreadItems[newDividerIdx + 1]?.m.id).toBe("cu-other")

    // Same-chain human reply with interleaved unrelated topic breaks the chain cleanly without reordering.
    const interleavedHumanBreak: Msg[] = [
      msg({ id: "ih-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root", createdAt: atSec(0) }),
      msg({ id: "ih-b1", seq: 2, authorId: "bot-alli", replyTo: { id: "ih-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "ih-other1", seq: 3, authorId: "human-tracy", authorName: "Tracy", content: "Side chat 1", createdAt: atSec(15) }),
      msg({ id: "ih-b2", seq: 4, authorId: "bot-claudette", replyTo: { id: "ih-b1", authorId: "bot-alli", authorName: "Alli", text: "ih-b1" }, createdAt: atSec(20) }),
      msg({ id: "ih-b3", seq: 5, authorId: "bot-alli", replyTo: { id: "ih-b2", authorId: "bot-claudette", authorName: "Claudette", text: "ih-b2" }, createdAt: atSec(30) }),
      msg({ id: "ih-h1", seq: 6, authorId: "human-gus", authorName: "Gus", replyTo: { id: "ih-b3", authorId: "bot-alli", authorName: "Alli", text: "ih-b3" }, content: "Also check mobile", createdAt: atSec(40) }),
      msg({ id: "ih-b4", seq: 7, authorId: "bot-claudette", replyTo: { id: "ih-h1", authorId: "human-gus", authorName: "Gus", text: "Also check mobile" }, createdAt: atSec(50) }),
      msg({ id: "ih-other2", seq: 8, authorId: "human-tracy", authorName: "Tracy", content: "Side chat 2", createdAt: atSec(55) }),
      msg({ id: "ih-b5", seq: 9, authorId: "bot-maya", replyTo: { id: "ih-b4", authorId: "bot-claudette", authorName: "Claudette", text: "ih-b4" }, createdAt: atSec(60) }),
      msg({ id: "ih-b6", seq: 10, authorId: "bot-alli", replyTo: { id: "ih-b5", authorId: "bot-maya", authorName: "Maya", text: "ih-b5" }, createdAt: atSec(70) }),
    ]
    const ihCollapsed = flattenMessageItems(interleavedHumanBreak, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(ihCollapsed.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual([
      "ih-root", "ih-other1", "ih-b3", "ih-h1", "ih-other2", "ih-b6",
    ])
    expect(ihCollapsed.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.hiddenMessageIds])).toEqual([
      ["ih-b1", ["ih-b1", "ih-b2"]],
      ["ih-b4", ["ih-b4", "ih-b5"]],
    ])

    // Hide My Bots: a hidden bot omitted from botAuthorIds acts as a human (never folded/pulled, breaks run).
    const hiddenBotItems = flattenMessageItems(interleavedHumanBreak, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: new Set(["bot-alli"]),
    })
    expect(hiddenBotItems.some((i) => i.kind === "message_chain_fold")).toBe(false)
    expect(hiddenBotItems.filter((i) => i.kind === "message").map((i) => i.m.id)).toContain("ih-b2")

    // Case A pulled step interleaved inside a Case B standalone bot streak folds both cleanly.
    const mixedCaseACaseB: Msg[] = [
      msg({ id: "mx-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Root", createdAt: atSec(0) }),
      msg({ id: "mx-s1", seq: 2, authorId: "bot-maya", content: "Standalone 1", createdAt: atSec(5) }),
      msg({ id: "mx-a1", seq: 3, authorId: "bot-alli", replyTo: { id: "mx-root", authorId: "human-gus", authorName: "Gus", text: "Root" }, createdAt: atSec(10) }),
      msg({ id: "mx-s2", seq: 4, authorId: "bot-maya", content: "Standalone 2", createdAt: atSec(15) }),
      msg({ id: "mx-s3", seq: 5, authorId: "bot-maya", content: "Standalone 3", createdAt: atSec(20) }),
      msg({ id: "mx-a2", seq: 6, authorId: "bot-claudette", replyTo: { id: "mx-a1", authorId: "bot-alli", authorName: "Alli", text: "mx-a1" }, createdAt: atSec(25) }),
      msg({ id: "mx-a3", seq: 7, authorId: "bot-alli", replyTo: { id: "mx-a2", authorId: "bot-claudette", authorName: "Claudette", text: "mx-a2" }, content: "Reply done", createdAt: atSec(30) }),
    ]
    const mixedFolded = flattenMessageItems(mixedCaseACaseB, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(mixedFolded.filter((i) => i.kind === "message_chain_fold").map((f) => [f.groupId, f.hiddenMessageIds])).toEqual([
      ["mx-s1", ["mx-s1", "mx-s2"]],
      ["mx-a1", ["mx-a1", "mx-a2"]],
    ])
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

  it("folds external link embeds and reactions while protecting attachments, Pages, Decision Cards, approvals, threads, botTask/pins, New divider, @everyone, and disabled preference", () => {
    // External link embeds & reactions MUST fold cleanly in both interleaved replyTo chains and standalone streaks.
    const foldableWithEmbedsAndReactions: Msg[] = [
      msg({ id: "er-root", seq: 1, authorId: "human-gus", authorName: "Gus", content: "Check PR links", createdAt: atSec(0) }),
      msg({
        id: "er-1",
        seq: 2,
        authorId: "bot-alli",
        replyTo: { id: "er-root", authorId: "human-gus", authorName: "Gus", text: "Check PR links" },
        embeds: [{ title: "PR #2513", url: "https://github.com/alookai/alook/pull/2513" }],
        createdAt: atSec(10),
      }),
      msg({ id: "er-side", seq: 3, authorId: "human-tracy", authorName: "Tracy", content: "Unrelated topic", createdAt: atSec(15) }),
      msg({
        id: "er-2",
        seq: 4,
        authorId: "bot-claudette",
        replyTo: { id: "er-1", authorId: "bot-alli", authorName: "Alli", text: "er-1" },
        reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["human-gus"] }],
        createdAt: atSec(20),
      }),
      msg({
        id: "er-3",
        seq: 5,
        authorId: "bot-alli",
        replyTo: { id: "er-2", authorId: "bot-claudette", authorName: "Claudette", text: "er-2" },
        content: "PR verified and ready.",
        createdAt: atSec(30),
      }),
    ]
    const erFolded = flattenMessageItems(foldableWithEmbedsAndReactions, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(erFolded.filter((i) => i.kind === "message").map((i) => i.m.id)).toEqual(["er-root", "er-side", "er-3"])
    expect(erFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "er-1",
      count: 2,
      hiddenMessageIds: ["er-1", "er-2"],
    })
    const standaloneEmbedReactionStreak: Msg[] = [
      msg({ id: "sr-1", seq: 1, embeds: [{ title: "Docs", url: "https://alook.ai/docs" }], createdAt: atSec(0) }),
      msg({ id: "sr-2", seq: 2, reactions: [{ emoji: "🔥", count: 2, me: true, userIds: ["human-gus", "human-tracy"] }], createdAt: atSec(10) }),
      msg({ id: "sr-3", seq: 3, content: "Done", createdAt: atSec(20) }),
    ]
    const srFolded = flattenMessageItems(standaloneEmbedReactionStreak, undefined, false, false, false, "human-gus", undefined, undefined, false, undefined, undefined, false, {
      enabled: true,
      botAuthorIds: BOTS,
    })
    expect(srFolded.find((i) => i.kind === "message_chain_fold")).toMatchObject({
      groupId: "sr-1",
      count: 2,
      hiddenMessageIds: ["sr-1", "sr-2"],
    })

    const protectedMiddleVariants: Array<{ label: string; override: Partial<Msg>; unfoldable?: boolean; newDivider?: boolean }> = [
      { label: "pinned or botTask or @you", override: {}, unfoldable: true },
      { label: "decisionCard", override: { decisionCard: { kind: "question", requestId: "req-1", questions: [] } as unknown as Msg["decisionCard"] } },
      { label: "approval", override: { approval: { id: "ap-1" } as unknown as Msg["approval"] } },
      { label: "botTrigger approval card", override: { botTrigger: { requestId: "bt-1", botId: "bot-alli", requesterId: "human-gus", ownerUserId: "human-gus" } as unknown as Msg["botTrigger"] } },
      { label: "pages", override: { pages: [{ id: "pg-1", title: "Spec", kind: "doc", url: "/p/1" }] as unknown as Msg["pages"] } },
      { label: "attachments", override: { attachments: [{ kind: "file", name: "a.txt", url: "/a.txt", size: "1 KB" }] } },
      { label: "forwarded", override: { forwarded: { sourceChannelName: "general", items: [] } as unknown as Msg["forwarded"] } },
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
        variant.unfoldable ? new Set(["m2"]) : undefined,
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
