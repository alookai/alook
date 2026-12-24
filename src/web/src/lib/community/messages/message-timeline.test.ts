import { describe, expect, it } from "vitest"
import type { Msg } from "@/lib/community/models/message"
import {
  MAX_TIMELINE_SCAN_MESSAGES,
  buildMessageTimeline,
  computeTimelineMaxTicks,
  formatTimelineReplyCount,
  resolveSampledActiveAnchorId,
  sampleTimelineAnchors,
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
    expect(formatTimelineReplyCount(merged.replyCount)).toBe("5 replies")
    expect(merged.participants.map((p) => p.id)).toEqual(["u-b", "u-c"])
    expect(model.rootByMessageId.get("m2")).toBe("m1")

    const standaloneThread = model.anchors[1]!
    expect(standaloneThread.replyCount).toBe(1)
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

  it("excludes soft-deleted rows, work-turn rows, and work-agent approval cards from anchors and reply counts", () => {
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
      makeMsg("m5", {
        authorId: "u-me",
        authorName: "Viewer",
        workTurn: { status: "done", blocks: [] } as unknown as Msg["workTurn"],
      }),
      makeMsg("m6", {
        authorId: "u-me",
        authorName: "Viewer",
        botTrigger: {
          requestId: "req-1",
          requesterId: "u-me",
          ownerUserId: "u-me",
          status: "pending",
        } as unknown as Msg["botTrigger"],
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
      makeMsg("mem", { authorId: "u-me", botMemoryUpdate: { summary: "Updated" } as Msg["botMemoryUpdate"] }),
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
      participants: [],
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
      participants: [],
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
