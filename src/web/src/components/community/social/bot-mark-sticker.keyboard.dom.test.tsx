import React from "react"
import { describe, expect, it, vi } from "vitest"
import { act, setupUser } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { BotMarkStickerView } from "./bot-mark-sticker"

describe("Bot log keyboard navigation", () => {
  it("expands a long mark note via keyboard and preserves the footer Stop control", async () => {
    const user = setupUser()
    const onStop = vi.fn()
    const longNote = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6"
    const renderer = renderCommunity(
      <BotMarkStickerView
        active
        showStop
        stopPending={false}
        onStop={onStop}
        marks={[{
          id: "m_1",
          server: "Alook",
          serverId: "s_1",
          channel: "gus-uiux",
          channelId: "c_1",
          note: longNote,
          noteUpdatedAt: "2026-10-21T07:00:00.000Z",
          m: {
            id: "msg_1",
            type: "chat",
            authorId: "u_1",
            authorName: "Gus",
            authorAvatar: "G",
            content: "Redesign Bot log",
            createdAt: "2026-10-21T06:55:00.000Z",
          },
        }]}
        isLoading={false}
        isError={false}
      />,
    )
    const toggle = renderer.getByRole("button", { name: "Show more" })
    const stop = renderer.getByRole("button", { name: "Stop bot" })
    const header = renderer.container.querySelector("header")
    act(() => toggle.focus())
    await user.keyboard("{Enter}")
    expect(renderer.getByRole("button", { name: "Show less" })).toHaveFocus()
    expect(renderer.container.querySelector("header")).toBe(header)
    act(() => stop.focus())
    await user.keyboard("{Enter}")
    expect(onStop).toHaveBeenCalledOnce()
  })
})
