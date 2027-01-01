import { describe, expect, it } from "vitest"
import { MESSAGE_PREVIEW_LENGTH } from "@alook/shared"
import { toOptimisticReplyPreview, toReplyTarget } from "./reply-preview"

describe("toOptimisticReplyPreview", () => {
  it("gives channel and DM optimistic sends the same bounded preview shape", () => {
    const reply = { id: "m1", authorName: "Alice", text: "x".repeat(MESSAGE_PREVIEW_LENGTH + 1) }
    expect(toOptimisticReplyPreview(reply)).toEqual({
      id: "m1",
      authorName: "Alice",
      text: `${"x".repeat(MESSAGE_PREVIEW_LENGTH - 1)}…`,
    })
  })

  it("uses the shared surrogate-safe boundary", () => {
    const reply = {
      id: "m1",
      authorName: "Alice",
      text: `${"x".repeat(MESSAGE_PREVIEW_LENGTH - 2)}😀tail`,
    }
    expect(toOptimisticReplyPreview(reply).text).toBe(`${"x".repeat(MESSAGE_PREVIEW_LENGTH - 2)}…`)
  })
})

describe("toReplyTarget", () => {
  it("preserves seq and authorId from full messages and inherits authorName from base reply intent", () => {
    expect(toReplyTarget({
      id: "m_1",
      seq: 42,
      authorId: "u_alice",
      authorName: "Alice",
      content: "hello",
    })).toEqual({
      id: "m_1",
      seq: 42,
      authorId: "u_alice",
      authorName: "Alice",
      text: "hello",
    })

    expect(toReplyTarget(
      { id: "m_1", seq: 42, authorId: "u_alice", content: "updated" },
      { id: "m_1", authorName: "Alice", text: "stale" },
    )).toEqual({
      id: "m_1",
      seq: 42,
      authorId: "u_alice",
      authorName: "Alice",
      text: "updated",
    })
  })
})
