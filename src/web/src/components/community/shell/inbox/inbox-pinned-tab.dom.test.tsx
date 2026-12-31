import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import type { InboxPinnedDm } from "@/lib/community/models/inbox"
import type { CommunityProfile } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { InboxFriendRequestsSection, InboxPinnedTab } from "./inbox-pinned-tab"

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

  it("renders pending-identity skeletons and reject action states in InboxFriendRequestsSection", () => {
    const onReject = vi.fn()
    const view = render(createElement(InboxFriendRequestsSection, {
      friendRequests: [
        {
          row: {
            id: "fr-skel",
            userId: "u-skel",
            name: "",
            avatar: "",
            avatarVersion: null,
            createdAt: "2026-12-30T00:00:00.000Z",
            pendingIdentity: true,
          },
        },
        {
          row: {
            id: "fr-idle",
            userId: "u-idle",
            name: "Kai",
            avatar: "K",
            avatarVersion: null,
            createdAt: "2026-12-30T00:00:00.000Z",
          },
        },
        {
          row: {
            id: "fr-rejecting",
            userId: "u-rej",
            name: "Lin",
            avatar: "L",
            avatarVersion: null,
            createdAt: "2026-12-30T00:00:00.000Z",
          },
          status: "pending",
          action: "reject",
        },
      ],
      profilesByUserId: new Map<string, CommunityProfile>([
        ["u-idle", { id: "u-idle", name: "Kai", avatar: "K", discriminator: "0001", kind: "human" }],
        ["u-rej", { id: "u-rej", name: "Lin", avatar: "L", discriminator: "0002", kind: "human" }],
      ]),
      onRejectFriendRequest: onReject,
    }))

    expect(view.getByTestId(tid.inboxFriendRequest("fr-skel"))).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.inboxFriendRequestReject("fr-idle")))
    expect(onReject).toHaveBeenCalledOnce()
    expect(view.getByTestId(tid.inboxFriendRequestReject("fr-rejecting"))).toBeDisabled()
    view.unmount()
  })

  it("renders localized multi-chat header and group DM fallback previews", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const groupWithCount: InboxPinnedDm = {
        ...pinnedDmFixture,
        channelId: "g-1",
        kind: "group_dm",
        name: "Design",
        preview: "",
        memberCount: 4,
      }
      const groupWithoutCount: InboxPinnedDm = {
        ...pinnedDmFixture,
        channelId: "g-2",
        kind: "group_dm",
        name: "Ops",
        preview: "",
        memberCount: undefined,
      }
      const view = render(createElement(InboxPinnedTab, {
        pinnedDms: [groupWithCount, groupWithoutCount],
      }))
      expect(view.getByText(m.community_shell_inbox_pinned_chat_many({ count: 2 }))).toBeInTheDocument()
      expect(view.getByText(m.community_shell_quick_switcher_group_members({ count: 4 }))).toBeInTheDocument()
      expect(view.getByText(m.community_shell_inbox_group_chat())).toBeInTheDocument()
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
