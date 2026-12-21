import { describe, expect, it } from "vitest"
import type { Msg } from "@/lib/community/models/message"
import {
  MAX_TIMELINE_SCAN_MESSAGES,
  buildMessageTimeline,
  computeTimelineMaxTicks,
  sampleTimelineAnchors,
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
    expect(root.inWindow).toBe(true)
    expect(root.replyCount).toBe(3)
    expect(root.summaryLabel).toBe("3 replies")
    expect(root.secondaryMessage?.id).toBe("m4")
    expect(root.participants.map((p) => p.id)).toEqual(["u-b", "u-c"])
    expect(model.rootByMessageId.get("m1")).toBe("m1")
    expect(model.rootByMessageId.get("m2")).toBe("m1")
    expect(model.rootByMessageId.get("m3")).toBe("m1")
    expect(model.rootByMessageId.get("m4")).toBe("m1")
    expect(model.rootByMessageId.has("m5")).toBe(false)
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
    expect(merged.summaryLabel).toBe("5 replies")
    expect(merged.participants.map((p) => p.id)).toEqual(["u-b", "u-c"])
    expect(model.rootByMessageId.get("m2")).toBe("m1")

    const standaloneThread = model.anchors[1]!
    expect(standaloneThread.replyCount).toBe(1)
    expect(standaloneThread.summaryLabel).toBe("1 reply")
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
    expect(model.anchors[0]!.summaryLabel).toBeUndefined()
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
    expect(model.anchors[0]!.inWindow).toBe(false)
    expect(model.anchors[0]!.externalText).toBe("Earlier loaded root")
    expect(model.anchors[0]!.externalAuthorId).toBe("u-a")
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

  it("caps scanning to MAX_TIMELINE_SCAN_MESSAGES and resolves 400-deep chains in O(N)", () => {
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
    expect(capped.anchors.at(-1)!.id).toBe(`w${MAX_TIMELINE_SCAN_MESSAGES + 119}`)
  })
})

describe("computeTimelineMaxTicks & sampleTimelineAnchors", () => {
  it("clamps tick budget between 3 and 20", () => {
    expect(computeTimelineMaxTicks(0)).toBe(3)
    expect(computeTimelineMaxTicks(40)).toBe(3)
    expect(computeTimelineMaxTicks(220)).toBe(14)
    expect(computeTimelineMaxTicks(1200)).toBe(20)
  })

  it("pins first, last, active, and hovered anchors within maxTicks in chronological order", () => {
    const anchors = Array.from({ length: 40 }, (_, i) => ({
      id: `a${i}`,
      inWindow: true,
      orderIndex: i,
      author: "Maya",
      replyCount: 1,
      participants: [],
    }))

    const sampled = sampleTimelineAnchors(anchors, 140, "a7", "a31")
    expect(sampled).toHaveLength(computeTimelineMaxTicks(140))
    const ids = sampled.map((a) => a.id)
    expect(ids[0]).toBe("a0")
    expect(ids.at(-1)).toBe("a39")
    expect(ids).toContain("a7")
    expect(ids).toContain("a31")
    expect(sampled.map((a) => a.orderIndex)).toEqual([...sampled.map((a) => a.orderIndex)].sort((a, b) => a - b))
  })
})
