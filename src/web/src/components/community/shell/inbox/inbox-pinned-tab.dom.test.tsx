import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import type { InboxPinnedDm } from "@/lib/community/models/inbox"
import { tid } from "@/lib/community/testids"
import { InboxPinnedTab } from "./inbox-pinned-tab"

const pinnedDmFixture: InboxPinnedDm = {
  channelId: "dm-pinned-1",
  kind: "dm",
  name: "Mika",
  userId: "user-mika",
  discriminator: "0042",
  avatar: "M",
  preview: "See you at standup",
  activityAt: "2026-12-14T08:00:00.000Z",
  pinnedAt: "2026-12-14T07:00:00.000Z",
  unread: true,
  unreadCount: 3,
}

describe("InboxPinnedTab", () => {
  it("renders a calm loading skeleton instead of empty copy while pinned DMs load on a cold route", () => {
    const view = render(createElement(InboxPinnedTab, {
      pinnedDms: [],
      loading: true,
    }))

    expect(view.getByRole("status", { name: "Loading pinned chats" })).toBeInTheDocument()
    expect(view.queryByText("No pinned chats")).toBeNull()
    expect(view.queryByRole("alert")).toBeNull()
    view.unmount()
  })

  it("renders an error alert with retry and retrying disabled state when loading fails", () => {
    const onRetry = vi.fn()
    const view = render(createElement(InboxPinnedTab, {
      pinnedDms: [],
      error: true,
      onRetry,
    }))

    expect(view.queryByText("No pinned chats")).toBeNull()
    expect(view.getByRole("alert")).toHaveTextContent("Couldn't load pinned chats")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()

    view.rerender(createElement(InboxPinnedTab, {
      pinnedDms: [],
      error: true,
      retrying: true,
      onRetry,
    }))
    expect(view.getByRole("button", { name: "Retrying…" })).toBeDisabled()

    view.rerender(createElement(InboxPinnedTab, {
      pinnedDms: [],
      error: false,
      loading: false,
      onRetry,
    }))
    expect(view.getByText("No pinned chats")).toBeInTheDocument()
    view.unmount()
  })

  it("renders cached pinned rows even while refetching or errored, and wires open and unpin actions", () => {
    const onOpenPinnedDm = vi.fn()
    const onUnpinDm = vi.fn()
    const view = render(createElement(InboxPinnedTab, {
      pinnedDms: [pinnedDmFixture],
      loading: true,
      error: true,
      onOpenPinnedDm,
      onUnpinDm,
    }))

    expect(view.queryByRole("status", { name: "Loading pinned chats" })).toBeNull()
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.queryByText("No pinned chats")).toBeNull()

    const row = view.getByTestId(tid.inboxPinnedRow(pinnedDmFixture.channelId))
    expect(row).toHaveTextContent("Mika")
    expect(row).toHaveTextContent("#0042")
    expect(row).toHaveTextContent("See you at standup")
    expect(row.querySelector('[data-slot="inbox-pinned-unread-count"]')).toHaveTextContent("3")
    expect(row.querySelector('[data-slot="inbox-pinned-time"]')).not.toBeNull()

    fireEvent.click(view.getByTestId(tid.inboxPinnedUnpin(pinnedDmFixture.channelId)))
    expect(onUnpinDm).toHaveBeenCalledWith(pinnedDmFixture.channelId)
    expect(onOpenPinnedDm).not.toHaveBeenCalled()

    fireEvent.click(row.querySelector("a, button")!)
    expect(onOpenPinnedDm).toHaveBeenCalledWith(pinnedDmFixture)
    view.unmount()
  })
})
