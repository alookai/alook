import React from "react"
import { describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { ForwardedMessageCard } from "./forwarded-message-card"

describe("ForwardedMessageCard", () => {
  it("renders a single public channel forward with clickable source badge and attachment chips", () => {
    const onOpenSourceRef = vi.fn()
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      sourceRef: "/acme#1234/general#42",
      items: [
        {
          authorId: "u-alice",
          authorName: "Alice",
          content: "Release notes are ready.",
          createdAt: "2026-12-09T12:00:00.000Z",
          attachments: [
            { id: "a1", filename: "notes.md", contentType: "text/markdown", size: 512 },
          ],
        },
      ],
    }

    const view = render(
      <ForwardedMessageCard card={card} onOpenSourceRef={onOpenSourceRef} />,
    )

    expect(view.getByTestId(tid.forwardMessageCard)).toBeTruthy()
    expect(view.getByText("Forwarded")).toBeTruthy()
    expect(view.getByText("Alice")).toBeTruthy()
    expect(view.getByText("Release notes are ready.")).toBeTruthy()
    expect(view.getByText("notes.md")).toBeTruthy()

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/general#42")
  })

  it("renders a private DM multi-message bundle with collapsible overflow", () => {
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "dm",
      items: [
        { authorName: "Alice", content: "First line", createdAt: "2026-12-09T12:00:00.000Z" },
        { authorName: "Bob", content: "Second line", createdAt: "2026-12-09T12:01:00.000Z" },
        { authorName: "Claire", content: "Third line", createdAt: "2026-12-09T12:02:00.000Z" },
        { authorName: "Devon", content: "Fourth line", createdAt: "2026-12-09T12:03:00.000Z" },
      ],
    }

    const view = render(<ForwardedMessageCard card={card} />)

    expect(view.getByText("Forwarded · 4 messages")).toBeTruthy()
    expect(view.getByText("Direct Message")).toBeTruthy()
    expect(view.queryByText("Fourth line")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: /Show 2 more messages/i }))
    expect(view.getByText("Fourth line")).toBeTruthy()

    fireEvent.click(view.getByRole("button", { name: /Show fewer/i }))
    expect(view.queryByText("Fourth line")).toBeNull()
  })
})
