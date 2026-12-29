import { describe, expect, it } from "vitest"
import type { Msg } from "@/lib/community/models/message"
import {
  MAX_TIMELINE_PREVIEW_HEIGHT_PX,
  MAX_TIMELINE_RECENT_REPLIES,
  MAX_TIMELINE_SCAN_MESSAGES,
  MIN_TIMELINE_PREVIEW_HEIGHT_PX,
  buildMessageTimeline,
  computeTimelineMaxTicks,
  computeTimelinePreviewMaxHeight,
  formatTimelineEarlierCount,
  formatTimelineMessagePreview,
  formatTimelineReplyCount,
  resolveSampledActiveAnchorId,
  sampleTimelineAnchors,
  selectTimelineTailReplies,
  type TimelineAnchor,
} from "./message-timeline"

function makeMsg(id: string, overrides: Partial<Msg> = {}): Msg {
  return {
    id,
    type: "chat",
    seq: Number(id.replace(/\D/g, "")) || 1,
    authorId: "u-peer",
    authorName: "Peer",
    content: `Message ${id}`,
    createdAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  }
}

describe("buildMessageTimeline", () => {
  it("returns empty model for empty messages", () => {
    const model = buildMessageTimeline([], { viewerUserId: "u-me" })
    expect(model.anchors).toEqual([])
    expect(model.rootByMessageId.size).toBe(0)
    expect(model.indexById.size).toBe(0)
  })

  it("recovers multi-hop quote chains onto one root anchor with deduped participants", () => {
    const messages: Msg[] = [
      makeMsg("m1", { authorId: "u-a", authorName: "Maya", content: "Root topic" }),
      makeMsg("m2", { authorId: "u-b", authorName: "Alex", replyTo: { id: "m1", authorId: "u-a", authorName: "Maya", text: "Root topic" } }),
      makeMsg("m3", { authorId: "u-c", authorName: "Sam", replyTo: { id: "m2", authorId: "u-b", authorName: "Alex", text: "Message m2" } }),
      makeMsg("m4", { authorId: "u-b", authorName: "Alex", replyTo: { id: "m3", authorId: "u-c", authorName: "Sam", text: "Message m3" } }),
      makeMsg("m5", { authorId: "u-d", authorName: "Jordan", content: "Standalone peer message" }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors).toHaveLength(1)
    const root = model.anchors[0]!
    expect(root.id).toBe("m1")
    expect(root.rootMessage?.id).toBe("m1")
    expect(root.replyCount).toBe(3)
    expect(root.inlineReplyCount).toBe(3)
    expect(root.recentReplies.map((m) => m.id)).toEqual(["m2", "m3", "m4"])
    expect(formatTimelineReplyCount(root.replyCount)).toBe("3 replies")
    expect(root.secondaryMessage?.id).toBe("m4")
    expect(root.participants.map((p) => p.id)).toEqual(["u-b", "u-c"])
    expect(model.rootByMessageId.get("m1")).toBe("m1")
    expect(model.rootByMessageId.get("m2")).toBe("m1")
    expect(model.rootByMessageId.get("m3")).toBe("m1")
    expect(model.rootByMessageId.get("m4")).toBe("m1")
    expect(model.rootByMessageId.has("m5")).toBe(false)
    expect(model.indexById.get("m5")).toBe(4)
  })

  it("anchors standalone threads and merges nested threads into their quote root with unified total count", () => {
    const messages: Msg[] = [
      makeMsg("m1", { authorId: "u-a", authorName: "Maya" }),
      makeMsg("m2", {
        authorId: "u-b",
        authorName: "Alex",
        replyTo: { id: "m1", authorId: "u-a", authorName: "Maya", text: "Message m1" },
        thread: {
          id: "th-nested",
          name: "Nested thread",
          messageCount: 4,
          participants: [
            { id: "u-b", name: "Alex", avatar: null, avatarVersion: 0 },
            { id: "u-c", name: "Sam", avatar: null, avatarVersion: 0 },
          ],
        },
      }),
      makeMsg("m3", {
        authorId: "u-d",
        authorName: "Jordan",
        thread: {
          id: "th-standalone",
          name: "Scroll budget",
          messageCount: 1,
          participants: [{ id: "u-e", name: "Priya", avatar: null, avatarVersion: 0 }],
        },
      }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors.map((a) => a.id)).toEqual(["m1", "m3"])

    const merged = model.anchors[0]!
    expect(merged.replyCount).toBe(5)
    expect(merged.inlineReplyCount).toBe(1)
    expect(merged.recentReplies.map((m) => m.id)).toEqual(["m2"])
    expect(formatTimelineReplyCount(merged.replyCount)).toBe("5 replies")
    expect(merged.participants.map((p) => p.id)).toEqual(["u-b", "u-c"])
    expect(model.rootByMessageId.get("m2")).toBe("m1")

    const standaloneThread = model.anchors[1]!
    expect(standaloneThread.replyCount).toBe(1)
    expect(standaloneThread.inlineReplyCount).toBe(0)
    expect(standaloneThread.recentReplies).toEqual([])
    expect(formatTimelineReplyCount(standaloneThread.replyCount)).toBe("1 reply")
    expect(standaloneThread.threadName).toBe("Scroll budget")
    expect(standaloneThread.participants.map((p) => p.id)).toEqual(["u-e"])
  })

  it("always anchors viewer standalone root messages without creating duplicate ticks for viewer replies", () => {
    const messages: Msg[] = [
      makeMsg("m1", { authorId: "u-me", authorName: "Viewer", content: "My standalone note" }),
      makeMsg("m2", { authorId: "u-peer", authorName: "Peer", content: "Peer standalone noise" }),
      makeMsg("m3", { authorId: "u-peer", authorName: "Peer", content: "Peer question" }),
      makeMsg("m4", { authorId: "u-me", authorName: "Viewer", replyTo: { id: "m3", authorId: "u-peer", authorName: "Peer", text: "Peer question" } }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors.map((a) => a.id)).toEqual(["m1", "m3"])
    expect(model.anchors[0]!.replyCount).toBe(0)
    expect(formatTimelineReplyCount(model.anchors[0]!.replyCount)).toBeUndefined()
    expect(model.anchors[0]!.participants).toEqual([])
    expect(model.anchors[1]!.replyCount).toBe(1)
    expect(model.rootByMessageId.get("m4")).toBe("m3")
  })

  it("includes 1-hop unloaded hydrated roots and skips deleted unloaded roots", () => {
    const messages: Msg[] = [
      makeMsg("m10", {
        authorId: "u-b",
        authorName: "Alex",
        replyTo: { id: "m0", authorId: "u-a", authorName: "Maya", text: "Earlier loaded root" },
      }),
      makeMsg("m11", {
        authorId: "u-c",
        authorName: "Sam",
        replyTo: { id: "m-deleted", authorName: "Deleted", text: "", deleted: true },
      }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors).toHaveLength(1)
    expect(model.anchors[0]!.id).toBe("m0")
    expect(model.anchors[0]!.rootMessage).toBeUndefined()
    expect(model.anchors[0]!.externalText).toBe("Earlier loaded root")
    expect(model.anchors[0]!.externalAuthorId).toBe("u-a")
  })

  it("excludes soft-deleted rows from anchors and reply counts", () => {
    const messages: Msg[] = [
      makeMsg("m1", { authorId: "u-me", authorName: "Viewer", deletedAt: "2026-12-21T10:01:00.000Z" }),
      makeMsg("m2", { authorId: "u-a", authorName: "Maya", content: "Live root" }),
      makeMsg("m3", {
        authorId: "u-b",
        authorName: "Alex",
        content: "Live reply",
        replyTo: { id: "m2", authorId: "u-a", authorName: "Maya", text: "Live root" },
      }),
      makeMsg("m4", {
        authorId: "u-c",
        authorName: "Sam",
        content: "Deleted reply",
        deletedAt: "2026-12-21T10:03:00.000Z",
        replyTo: { id: "m2", authorId: "u-a", authorName: "Maya", text: "Live root" },
      }),
      makeMsg("m7", { authorId: "u-a", authorName: "Maya", content: "Soft-deleted root", deletedAt: "2026-12-21T10:04:00.000Z" }),
      makeMsg("m8", {
        authorId: "u-b",
        authorName: "Alex",
        content: "Live reply to deleted root",
        replyTo: { id: "m7", authorId: "u-a", authorName: "Maya", text: "Soft-deleted root" },
      }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors.map((a) => a.id)).toEqual(["m2", "m7"])
    expect(model.anchors[0]!.replyCount).toBe(1)
    expect(model.anchors[0]!.secondaryMessage?.id).toBe("m3")
    expect(model.anchors[1]!.replyCount).toBe(1)
    expect(model.anchors[1]!.rootMessage?.deletedAt).toBeDefined()
  })

  it("guards against reply cycles and ignores failed, system, and bot-muted rows", () => {
    const messages: Msg[] = [
      makeMsg("c1", { replyTo: { id: "c2", authorId: "u-peer", authorName: "Peer", text: "" } }),
      makeMsg("c2", { replyTo: { id: "c1", authorId: "u-peer", authorName: "Peer", text: "" } }),
      makeMsg("self", { authorId: "u-me", replyTo: { id: "self", authorId: "u-me", authorName: "Me", text: "" } }),
      makeMsg("failed", { authorId: "u-me", failed: true }),
      makeMsg("sys", { authorId: "u-me", type: "system" }),
      makeMsg("mem", {
        authorId: "u-me",
        botMemoryUpdate: { summary: "Updated" } as unknown as Msg["botMemoryUpdate"],
      }),
    ]

    const model = buildMessageTimeline(messages, { viewerUserId: "u-me" })
    expect(model.anchors.map((a) => a.id)).toEqual(["c1", "self"])
  })

  it("caps scanning to MAX_TIMELINE_SCAN_MESSAGES, preserves message-array indexById, and resolves 400-deep chains in O(N)", () => {
    const chain400: Msg[] = Array.from({ length: 400 }, (_, i) =>
      makeMsg(`m${i}`, {
        seq: i + 1,
        authorId: `u${i % 6}`,
        authorName: `User ${i % 6}`,
        ...(i > 0 ? { replyTo: { id: `m${i - 1}`, authorId: `u${(i - 1) % 6}`, authorName: `User ${(i - 1) % 6}`, text: "parent" } } : {}),
      }),
    )
    const deep = buildMessageTimeline(chain400, { viewerUserId: "u0" })
    expect(deep.anchors).toHaveLength(1)
    expect(deep.anchors[0]!.id).toBe("m0")
    expect(deep.anchors[0]!.replyCount).toBe(399)
    expect(deep.anchors[0]!.inlineReplyCount).toBe(399)
    expect(deep.anchors[0]!.recentReplies.map((m) => m.id)).toEqual(["m394", "m395", "m396", "m397", "m398", "m399"])
    expect(deep.anchors[0]!.recentReplies).toHaveLength(MAX_TIMELINE_RECENT_REPLIES)
    expect(deep.anchors[0]!.participants).toHaveLength(4)
    expect(deep.rootByMessageId.size).toBe(400)

    const longWindow: Msg[] = Array.from({ length: MAX_TIMELINE_SCAN_MESSAGES + 120 }, (_, i) =>
      makeMsg(`w${i}`, { seq: i + 1, authorId: "u-me", authorName: "Viewer" }),
    )
    const capped = buildMessageTimeline(longWindow, { viewerUserId: "u-me" })
    expect(capped.anchors).toHaveLength(MAX_TIMELINE_SCAN_MESSAGES)
    expect(capped.anchors[0]!.id).toBe("w120")
    expect(capped.anchors[0]!.orderIndex).toBe(120)
    expect(capped.indexById.get("w120")).toBe(120)
    expect(capped.indexById.has("w0")).toBe(false)
    expect(capped.anchors.at(-1)!.id).toBe(`w${MAX_TIMELINE_SCAN_MESSAGES + 119}`)
  })

  it("promotes messages present in botTasksByMessageId into timeline anchors and bubbles mid-chain tasks to rootId with blocked > running > done precedence", () => {
    const messages: Msg[] = [
      makeMsg("m1", { authorId: "u-peer", authorName: "Peer", content: "Normal peer message" }),
      makeMsg("m2", { authorId: "u-peer", authorName: "Peer", content: "Bot task on peer message" }),
      makeMsg("m3", { authorId: "u-me", authorName: "Viewer", content: "Viewer ask with running task" }),
      makeMsg("m4", { authorId: "u-peer", authorName: "Peer", content: "Mid-chain blocked task", replyTo: { id: "m3", authorId: "u-me", authorName: "Viewer", text: "Viewer ask" } }),
      makeMsg("m5", { authorId: "u-peer", authorName: "Peer", content: "Later done task in same chain", replyTo: { id: "m4", authorId: "u-peer", authorName: "Peer", text: "Mid-chain" } }),
    ]
    const botTasksByMessageId = new Map([
      ["m2", {
        id: "m2", messageId: "m2", channelId: "ch1", title: "Peer task", status: "running" as const,
        latestNote: "In progress", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z", participants: [],
      }],
      ["m3", {
        id: "m3", messageId: "m3", channelId: "ch1", title: "Root running task", status: "running" as const,
        latestNote: "Running", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:06:00.000Z", participants: [],
      }],
      ["m4", {
        id: "m4", messageId: "m4", channelId: "ch1", title: "Mid-chain blocker", status: "blocked" as const,
        latestNote: "Need decision", createdAt: "2026-12-22T01:07:00.000Z", updatedAt: "2026-12-22T01:07:00.000Z", participants: [],
      }],
      ["m5", {
        id: "m5", messageId: "m5", channelId: "ch1", title: "Done subtask", status: "done" as const,
        latestNote: "Finished", createdAt: "2026-12-22T01:08:00.000Z", updatedAt: "2026-12-22T01:08:00.000Z", participants: [],
      }],
    ])
    const model = buildMessageTimeline(messages, { viewerUserId: "u-me", botTasksByMessageId })
    expect(model.anchors.map((a) => [a.id, a.botTask?.id, a.botTask?.status])).toEqual([
      ["m2", "m2", "running"],
      ["m3", "m4", "blocked"],
    ])
  })
})

describe("computeTimelineMaxTicks & sampleTimelineAnchors", () => {
  it("clamps tick budget between 3 and 20", () => {
    expect(computeTimelineMaxTicks(0)).toBe(3)
    expect(computeTimelineMaxTicks(40)).toBe(3)
    expect(computeTimelineMaxTicks(220)).toBe(14)
    expect(computeTimelineMaxTicks(1200)).toBe(20)
  })

  it("samples scroll-invariantly, pins endpoints + priority tasks (blocked > running > done), and maps activeId onto nearest sampled tick", () => {
    const mkTask = (id: string, status: "blocked" | "running" | "done") => ({
      id,
      messageId: id,
      channelId: "ch1",
      title: `Task ${id}`,
      status,
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:05:00.000Z",
      participants: [],
    })
    const anchors: TimelineAnchor[] = Array.from({ length: 40 }, (_, i) => ({
      id: `a${i}`,
      orderIndex: i,
      author: "Maya",
      replyCount: 1,
      inlineReplyCount: 1,
      participants: [],
      recentReplies: [],
      ...(i === 7 ? { botTask: mkTask("a7", "blocked") } : {}),
      ...(i === 19 ? { botTask: mkTask("a19", "running") } : {}),
      ...(i === 31 ? { botTask: mkTask("a31", "done") } : {}),
    }))

    const sampled = sampleTimelineAnchors(anchors, 140)
    expect(sampled).toHaveLength(computeTimelineMaxTicks(140))
    const ids = sampled.map((a) => a.id)
    expect(ids[0]).toBe("a0")
    expect(ids.at(-1)).toBe("a39")
    expect(ids).toContain("a7")
    expect(ids).toContain("a19")
    expect(ids).toContain("a31")
    expect(sampled.map((a) => a.orderIndex)).toEqual([...sampled.map((a) => a.orderIndex)].sort((a, b) => a - b))

    // Excess tasks prioritize blocked > running > done, newest-first within the same status.
    const denseTasks: TimelineAnchor[] = Array.from({ length: 12 }, (_, i) => ({
      id: `t${i}`,
      orderIndex: i,
      author: "Maya",
      replyCount: 1,
      inlineReplyCount: 1,
      participants: [],
      recentReplies: [],
      ...(i > 0 && i < 11
        ? { botTask: mkTask(`t${i}`, i === 3 || i === 8 ? "blocked" : i === 5 ? "running" : "done") }
        : {}),
    }))
    const tightSample = sampleTimelineAnchors(denseTasks, 70) // maxTicks = 4: [t0, t11] + 2 highest-priority tasks
    expect(tightSample.map((a) => a.id)).toEqual(["t0", "t3", "t8", "t11"])

    // resolveSampledActiveAnchorId keeps exact matches and snaps unsampled scroll positions to preceding sampled tick.
    expect(resolveSampledActiveAnchorId(anchors, [], "a7")).toBeNull()
    expect(resolveSampledActiveAnchorId(anchors, sampled, null)).toBe("a39")
    expect(resolveSampledActiveAnchorId(anchors, sampled, "missing")).toBe("a39")
    expect(resolveSampledActiveAnchorId(anchors, sampled, "a7")).toBe("a7")
    expect(resolveSampledActiveAnchorId(anchors, sampled, "a8")).toBe("a7")
  })
})

describe("selectTimelineTailReplies & preview formatting", () => {
  it("clamps max preview height, formats earlier counts, and formats rich/attachment/deleted/external previews", () => {
    expect(computeTimelinePreviewMaxHeight(0)).toBe(MAX_TIMELINE_PREVIEW_HEIGHT_PX)
    expect(computeTimelinePreviewMaxHeight(Number.NaN)).toBe(MAX_TIMELINE_PREVIEW_HEIGHT_PX)
    expect(computeTimelinePreviewMaxHeight(120)).toBe(MIN_TIMELINE_PREVIEW_HEIGHT_PX)
    expect(computeTimelinePreviewMaxHeight(320)).toBe(296)
    expect(computeTimelinePreviewMaxHeight(900)).toBe(MAX_TIMELINE_PREVIEW_HEIGHT_PX)

    expect(formatTimelineEarlierCount(0)).toBeUndefined()
    expect(formatTimelineEarlierCount(1)).toBe("1 earlier reply")
    expect(formatTimelineEarlierCount(5)).toBe("5 earlier replies")

    expect(formatTimelineMessagePreview(makeMsg("d1", { deletedAt: "2026-12-21T10:05:00.000Z" }))).toEqual({
      text: "Original message deleted",
      deleted: true,
    })
    expect(formatTimelineMessagePreview(undefined, "  External quoted text  ")).toEqual({
      text: "External quoted text",
    })
    expect(formatTimelineMessagePreview(undefined, "")).toEqual({
      text: "Referenced message",
    })
    expect(
      formatTimelineMessagePreview(
        makeMsg("att1", {
          content: "",
          attachments: [
            {
              id: "a1",
              kind: "file",
              name: "a.pdf",
              contentType: "application/pdf",
              size: "10 B",
              sizeBytes: 10,
              url: "https://x.test/a",
            },
          ],
        }),
      ),
    ).toEqual({ text: "Attachment: a.pdf" })
    expect(formatTimelineMessagePreview(makeMsg("empty", { content: "   " }))).toEqual({
      text: "Referenced message",
    })
    const sixSyntaxPreview = formatTimelineMessagePreview(
      makeMsg("six", {
        content: [
          '[[> #7 "quoted"]]',
          "||secret|| <!-- hidden --> [alook-html-preview](missing) [alook-ui](missing)",
          "Ping @Alice#1234 $$x + y$$",
        ].join("\n"),
      }),
    )
    expect(sixSyntaxPreview.text).toBe("“quoted”\n[Spoiler]\nPing @Alice Math: x + y")
    expect(sixSyntaxPreview.text).not.toContain("secret")
    expect(sixSyntaxPreview.text).not.toContain("hidden")
    expect(sixSyntaxPreview.text).not.toContain("alook-")
    expect(
      formatTimelineMessagePreview(
        makeMsg("page_only", {
          content: "",
          pages: [{ kind: "alook_page", id: "p1", type: "docs", title: "Design Doc" }],
        }),
      ),
    ).toEqual({ text: "Design Doc" })
  })

  it("shows all replies on short chains with 0 hidden, separates inline vs thread counts, and hides oldest middle replies first under max height", () => {
    const shortMessages: Msg[] = [
      makeMsg("s0", { authorId: "u-a", authorName: "Maya", content: "Short root" }),
      makeMsg("s1", {
        authorId: "u-b",
        authorName: "Alex",
        content: "Reply 1",
        replyTo: { id: "s0", authorId: "u-a", authorName: "Maya", text: "Short root" },
        thread: { id: "th-mix", name: "Side thread", messageCount: 4, participants: [] },
      }),
      makeMsg("s2", {
        authorId: "u-c",
        authorName: "Sam",
        content: "Reply 2",
        replyTo: { id: "s1", authorId: "u-b", authorName: "Alex", text: "Reply 1" },
      }),
    ]
    const shortAnchor = buildMessageTimeline(shortMessages, { viewerUserId: "u-me" }).anchors[0]!
    expect(shortAnchor.replyCount).toBe(6)
    expect(shortAnchor.inlineReplyCount).toBe(2)

    const shortLayout = selectTimelineTailReplies(shortAnchor, 420)
    expect(shortLayout.visibleReplies.map((r) => r.message.id)).toEqual(["s1", "s2"])
    expect(shortLayout.hiddenInlineCount).toBe(0)
    expect(shortLayout.estimatedHeightPx).toBeLessThanOrEqual(420)

    // 9-reply chain with 2-line replies trims older middle replies first under 420px cap
    const longMessages: Msg[] = [
      makeMsg("l0", {
        authorId: "u-a",
        authorName: "Maya",
        content: "Upgrade timeline hover popover to show opening message plus latest replies while hiding older middle replies.",
      }),
      ...Array.from({ length: 9 }, (_, i) =>
        makeMsg(`l${i + 1}`, {
          seq: i + 2,
          authorId: `u-${i % 4}`,
          authorName: `User${i % 4}`,
          content: `Reply #${i + 1}: verifying deterministic max-height budget hides older middle messages first cleanly.`,
          replyTo: { id: i === 0 ? "l0" : `l${i}`, authorId: "u-a", authorName: "Maya", text: "parent" },
        }),
      ),
    ]
    const longAnchor = buildMessageTimeline(longMessages, { viewerUserId: "u-me" }).anchors[0]!
    expect(longAnchor.inlineReplyCount).toBe(9)
    expect(longAnchor.recentReplies.map((m) => m.id)).toEqual(["l4", "l5", "l6", "l7", "l8", "l9"])

    const longLayout = selectTimelineTailReplies(longAnchor, 420)
    expect(longLayout.visibleReplies.length).toBeGreaterThanOrEqual(3)
    expect(longLayout.visibleReplies.length).toBeLessThan(6)
    expect(longLayout.visibleReplies.at(-1)!.message.id).toBe("l9")
    expect(longLayout.hiddenInlineCount).toBe(9 - longLayout.visibleReplies.length)
    expect(longLayout.estimatedHeightPx).toBeLessThanOrEqual(420)

    // Tighter viewport budget hides even more older replies while always keeping the newest reply
    const tightLayout = selectTimelineTailReplies(longAnchor, 240)
    expect(tightLayout.visibleReplies.length).toBeLessThan(longLayout.visibleReplies.length)
    expect(tightLayout.visibleReplies.at(-1)!.message.id).toBe("l9")
    expect(tightLayout.hiddenInlineCount).toBe(9 - tightLayout.visibleReplies.length)
  })

  it("weights CJK/multiline replies accurately and preserves tasks on root, visible replies, hidden middle replies, and standalone anchors", () => {
    const mkTask = (id: string, status: "blocked" | "running") => ({
      id,
      messageId: id,
      channelId: "ch1",
      title: `Task ${id}`,
      status,
      latestNote: "Status update",
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-22T01:05:00.000Z",
      participants: [],
    })

    const cjkMsgs: Msg[] = [
      // cjk-fixture: CJK characters weigh 2 units each so wrapping triggers sooner than ASCII
      makeMsg("c0", { authorId: "u-a", authorName: "Maya", content: "开头消息内容测试第一行\n第二行\n第三行" }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeMsg(`c${i + 1}`, {
          seq: i + 2,
          authorId: "u-b",
          authorName: "Alex",
          // cjk-fixture: wide CJK reply verifying double-width budget trimming
          content: `第${i + 1}条回复内容非常长用于验证中文双宽折行估算高度预算是否正确触发隐藏旧消息`,
          replyTo: { id: i === 0 ? "c0" : `c${i}`, authorId: "u-a", authorName: "Maya", text: "root" },
        }),
      ),
    ]
    const hiddenTask = mkTask("c1", "blocked")
    const latestTask = mkTask("c6", "running")
    const taskMap = new Map([
      ["c1", hiddenTask],
      ["c6", latestTask],
    ])
    const cjkAnchor = buildMessageTimeline(cjkMsgs, { botTasksByMessageId: taskMap }).anchors[0]!
    expect(cjkAnchor.botTask?.id).toBe("c1")

    const layout = selectTimelineTailReplies(cjkAnchor, 340, taskMap)
    expect(layout.hiddenInlineCount).toBeGreaterThan(0)
    expect(layout.visibleReplies.at(-1)!.message.id).toBe("c6")
    expect(layout.visibleReplies.at(-1)!.task?.id).toBe("c6")
    // Highest-priority task lives on hidden reply c1 -> surfaced as fallbackTask so it is never lost
    expect(layout.fallbackTask?.id).toBe("c1")
    expect(layout.rootTask).toBeUndefined()

    // Standalone root with task on root vs fallback without taskMap
    const soloAnchor = buildMessageTimeline(
      [makeMsg("solo", { authorId: "u-me", authorName: "Viewer", content: "Marked standalone" })],
      { viewerUserId: "u-me", botTasksByMessageId: new Map([["solo", mkTask("solo", "blocked")]]) },
    ).anchors[0]!
    const withMap = selectTimelineTailReplies(soloAnchor, 420, new Map([["solo", mkTask("solo", "blocked")]]))
    expect(withMap.rootTask?.id).toBe("solo")
    expect(withMap.fallbackTask).toBeUndefined()
    const withoutMap = selectTimelineTailReplies(soloAnchor, 420)
    expect(withoutMap.rootTask).toBeUndefined()
    expect(withoutMap.fallbackTask?.id).toBe("solo")
  })
})
