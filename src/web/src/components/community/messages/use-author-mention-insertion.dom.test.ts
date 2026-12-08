import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@/test/react-dom-harness"
import { useAuthorMentionInsertion } from "./use-author-mention-insertion"
import type { ComposerHandle } from "./composer/composer"

describe("author mention insertion", () => {

  it("resolves non-viewer roster authors, excludes viewer self-mention, and inserts the exact structured mention", () => {
    const rendered = renderHook(() => useAuthorMentionInsertion({
      members: [
        {
          id: "member_1",
          userId: "alice_1",
          name: "Alice Smith",
          discriminator: "0042",
        },
        {
          id: "member_viewer",
          userId: "viewer_1",
          name: "Viewer",
          discriminator: "1111",
        },
      ],
      viewerUserId: "viewer_1",
    }))

    expect(rendered.result.current.resolveAuthorMentionText("alice_1"))
      .toBe("@Alice Smith#0042")
    expect(rendered.result.current.resolveAuthorMentionText("viewer_1"))
      .toBeNull()
    expect(rendered.result.current.resolveAuthorMentionText("missing")).toBeNull()

    const insertMentionAtCaret = vi.fn()
    rendered.result.current.composerRef.current = {
      insertMentionAtCaret,
    } as unknown as ComposerHandle
    rendered.result.current.insertMentionText("@Viewer#1111")
    expect(insertMentionAtCaret).not.toHaveBeenCalled()

    rendered.result.current.insertMentionText("@Alice Smith#0042")

    expect(insertMentionAtCaret).toHaveBeenCalledOnce()
    expect(insertMentionAtCaret).toHaveBeenCalledWith({
      id: "alice_1",
      label: "Alice Smith#0042",
    })
  })

  it("resolves canonical fallback profiles when roster is empty and still excludes viewer self-mention", () => {
    const rendered = renderHook(() => useAuthorMentionInsertion({
      members: [],
      viewerUserId: "viewer_1",
      resolveFallbackProfile: (authorId) => {
        if (authorId === "bob_1") return { name: "Bob Jones", discriminator: "0099" }
        if (authorId === "viewer_1") return { name: "Viewer", discriminator: "1111" }
        return null
      },
    }))

    expect(rendered.result.current.resolveAuthorMentionText("bob_1")).toBe("@Bob Jones#0099")
    expect(rendered.result.current.resolveAuthorMentionText("viewer_1")).toBeNull()
    expect(rendered.result.current.resolveAuthorMentionText("unknown")).toBeNull()

    const insertMentionAtCaret = vi.fn()
    rendered.result.current.composerRef.current = {
      insertMentionAtCaret,
    } as unknown as ComposerHandle

    rendered.result.current.insertMentionText("@Bob Jones#0099")
    expect(insertMentionAtCaret).toHaveBeenCalledOnce()
    expect(insertMentionAtCaret).toHaveBeenCalledWith({
      id: "bob_1",
      label: "Bob Jones#0099",
    })
  })
})
