import { describe, expect, it } from "vitest"
import type { CanonicalMessage } from "../messages/message-stream"
import { mergeTimelinePages } from "./conversation-timeline"

function canonical(overrides: Partial<CanonicalMessage> & { id: string; seq: number }): CanonicalMessage {
  return {
    channelId: "ch_alpha",
    type: "chat",
    authorId: "u_alice",
    authorName: "Alice",
    authorAvatar: null,
    authorAvatarVersion: null,
    content: `message ${overrides.seq}`,
    createdAt: `2026-01-01T10:${String(overrides.seq).padStart(2, "0")}:00.000Z`,
    updatedAt: null,
    deletedAt: null,
    editedAt: null,
    pinned: false,
    replyToId: null,
    clientNonce: null,
    reactions: [],
    attachments: [],
    embeds: [],
    mentions: [],
    ...overrides,
  } as CanonicalMessage
}

describe("mergeTimelinePages", () => {
  it("merges out-of-order pages deterministically by seq and deduplicates by id", () => {
    const merged = mergeTimelinePages([
      { messages: [canonical({ id: "m3", seq: 3 }), canonical({ id: "m2", seq: 2 })] },
      { messages: [canonical({ id: "m1", seq: 1 }), canonical({ id: "m2", seq: 2 })] },
    ])
    expect(merged.map((message) => message.id)).toEqual(["m1", "m2", "m3"])
  })

  it("falls back to createdAt and id ordering when seq is absent", () => {
    const merged = mergeTimelinePages([
      {
        messages: [
          { id: "m_b", createdAt: "2026-01-01T10:01:00.000Z" },
          { id: "m_a", createdAt: "2026-01-01T10:01:00.000Z" },
        ],
      },
      {
        messages: [
          { id: "m_0", createdAt: "2026-01-01T10:00:00.000Z" },
        ],
      },
    ])
    expect(merged.map((message) => message.id)).toEqual(["m_0", "m_a", "m_b"])
  })
})
