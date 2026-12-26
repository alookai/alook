import { describe, expect, it, vi } from "vitest"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { fireEvent, render } from "@/test/react-dom-harness"
import { MessageReplyPreview } from "./message-reply-preview"

describe("shared message reply preview", () => {
  it("keeps the quote button through loading and resolution and renders non-interactively once deleted or without onJump", () => {
    const jump = vi.fn()
    const reply = { id: "target", authorName: "Peer", text: "stale text must not appear", loading: true }
    const view = render(<MessageReplyPreview reply={reply} authorName="Peer" onJump={jump} />)
    const button = view.getByRole("button", { name: "Show original message" })
    const reserved = getComputedStyle(button).height
    expect(Number.parseFloat(reserved)).toBeGreaterThan(0)
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(view.getByRole("status", { name: "Loading quoted message" })).toBeVisible()
    expect(view.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2)
    expect(view.queryByText(reply.text)).toBeNull()
    fireEvent.click(button)
    expect(jump).toHaveBeenCalledTimes(1)

    view.rerender(<MessageReplyPreview reply={{ ...reply, loading: false, text: "Actual referenced content" }} authorName="Peer" onJump={jump} />)
    expect(view.getByRole("button", { name: "Show original message: @Peer Actual referenced content" })).toBe(button)
    expect(getComputedStyle(button).height).toBe(reserved)
    expect(view.queryByRole("status")).toBeNull()
    expect(view.container.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(view.getByText("Actual referenced content")).toBeVisible()
    fireEvent.click(button)
    expect(jump).toHaveBeenCalledTimes(2)

    view.rerender(<MessageReplyPreview reply={{ ...reply, deleted: true }} authorName="Peer" onJump={jump} />)
    expect(view.queryByRole("button")).toBeNull()
    const deletedRow = view.getByText("Original message was deleted").parentElement as HTMLElement
    expect(getComputedStyle(deletedRow).height).toBe(reserved)
    expect(view.getByText("Original message was deleted")).toBeVisible()
    expect(view.queryByRole("status")).toBeNull()
    expect(deletedRow).not.toHaveAttribute("aria-busy")
    fireEvent.click(deletedRow)
    expect(jump).toHaveBeenCalledTimes(2)

    view.rerender(<MessageReplyPreview reply={{ ...reply, loading: false, text: "Unwired quote" }} authorName="Peer" />)
    expect(view.queryByRole("button")).toBeNull()
    expect(view.getByText("Unwired quote")).toBeVisible()
  })

  it.each(["Loading message…", "Loading message..."])("renders legitimate same-label reply text %s without a skeleton", text => {
    const view = render(<MessageReplyPreview reply={{ id: "target", authorName: "Peer", text }} authorName="Peer" />)
    expect(view.getByText(text)).toBeVisible()
    expect(view.queryByRole("status")).toBeNull()
    expect(view.container.querySelector('[data-slot="skeleton"]')).toBeNull()
  })

  it("does not reserve a quote when the relation is absent", () => {
    const view = render(<MessageReplyPreview reply={undefined} authorName="Peer" />)
    expect(view.container).toBeEmptyDOMElement()
  })

  it("reserves the 1.25rem skeleton row when presentCanonicalMessage emits a replyToId-only placeholder", () => {
    const jump = vi.fn()
    const target = messageResourceFixture({ id: "target", channelId: "c1", authorId: "u2", authorName: "Peer", content: "Original body" })
    const related = messageResourceFixture({ id: "m2", channelId: "c1", replyToId: target.id })
    const loadingMsg = presentCanonicalMessage(related)
    const view = render(<MessageReplyPreview reply={loadingMsg.replyTo} authorName={loadingMsg.replyTo?.authorName ?? ""} onJump={jump} />)
    const button = view.getByRole("button", { name: "Show original message" })
    expect(getComputedStyle(button).height).toBe("1.25rem")
    expect(button).toHaveAttribute("aria-busy", "true")
    expect(view.getByRole("status", { name: "Loading quoted message" })).toBeVisible()
    expect(view.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2)

    const resolvedMsg = presentCanonicalMessage(related, target)
    view.rerender(<MessageReplyPreview reply={resolvedMsg.replyTo} authorName={resolvedMsg.replyTo?.authorName ?? ""} onJump={jump} />)
    expect(view.getByRole("button", { name: "Show original message: @Peer Original body" })).toBe(button)
    expect(getComputedStyle(button).height).toBe("1.25rem")
    expect(view.queryByRole("status")).toBeNull()
    expect(view.getByText("@Peer")).toBeVisible()
    expect(view.getByText("Original body")).toBeVisible()
  })

  it("removes the avatar gutter when hideAvatar is true and matches 32px compact avatars", () => {
    const jump = vi.fn()
    const reply = { id: "target", authorName: "Peer", text: "Quoted DM message" }
    const view = render(<MessageReplyPreview reply={reply} authorName="Peer" onJump={jump} hideAvatar avatarSize={32} />)
    expect((view.container.firstElementChild as HTMLElement).className).toContain("grid-cols-[minmax(0,1fr)]")
    expect((view.container.firstElementChild as HTMLElement).className).not.toContain("40px")
    expect(view.getByRole("button", { name: "Show original message: @Peer Quoted DM message" }).className).toContain("col-start-1")

    view.rerender(<MessageReplyPreview reply={reply} authorName="Peer" onJump={jump} avatarSize={32} />)
    expect((view.container.firstElementChild as HTMLElement).className).toContain("grid-cols-[32px_minmax(0,1fr)]")
    expect(view.getByRole("button", { name: "Show original message: @Peer Quoted DM message" }).className).toContain("col-start-2")
  })
})
