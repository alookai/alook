import React, { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { tid } from "@/lib/community/testids"
import { resolveChannelInheritedNotification } from "@/lib/community/channels/default-notification-options"
import { ChannelHeader } from "./channel-header"

function renderHeader(overrides: Record<string, unknown> = {}) {
  return render(createElement(ChannelHeader, {
    channel: "general",
    rightPanel: null,
    onToggle: vi.fn(),
    tools: { members: false, threads: false, pinned: false },
    ...overrides,
  }))
}

function renderRenameHeader(onRename?: (name: string) => void | Promise<void>) {
  return render(React.createElement(ChannelHeader, {
    channel: "Original title",
    kind: "thread",
    rightPanel: null,
    onToggle: () => {},
    tools: { threads: false, pinned: false, members: false },
    onRename,
  }))
}

describe("ChannelHeader — overflow Leave action", () => {
  it("exposes Leave only when provided", async () => {
    const user = setupUser()
    const publicForum = render(React.createElement(ChannelHeader, {
      channel: "ideas", kind: "forum", rightPanel: null, onToggle: vi.fn(),
      tools: { threads: false, pinned: false },
    }))
    expect(screen.queryByRole("button", { name: "More channel options" })).toBeNull()
    publicForum.unmount()

    const privateForum = render(React.createElement(ChannelHeader, {
      channel: "secret-forum", kind: "forum", rightPanel: null, onToggle: vi.fn(),
      tools: { threads: false, pinned: false }, onLeave: vi.fn(),
    }))
    await user.click(screen.getByRole("button", { name: "More channel options" }))
    const leaveItem = await screen.findByRole("menuitem", { name: "Leave" })
    expect(leaveItem).toHaveAttribute("data-variant", "destructive")
    expect(document.querySelector('[data-slot="dropdown-menu-separator"]')).toBeNull()
    privateForum.unmount()
  })

  it("confirms Leave with unit-specific copy, blocks duplicate submits, and retains retry on failure", async () => {
    const user = setupUser()
    let resolveLeave!: () => void
    let rejectLeave!: (err: unknown) => void
    const onLeave = vi.fn(() => new Promise<void>((resolve, reject) => {
      resolveLeave = resolve
      rejectLeave = reject
    }))
    const view = render(React.createElement(ChannelHeader, {
      channel: "design-review", kind: "thread", rightPanel: null, onToggle: vi.fn(),
      tools: { threads: false }, onLeave,
    }))
    expect(screen.queryByRole("alertdialog")).toBeNull()

    await user.click(screen.getByRole("button", { name: "More options" }))
    const leaveItem = await screen.findByRole("menuitem", { name: "Leave" })
    expect(document.querySelector('[data-slot="dropdown-menu-separator"]')).not.toBeNull()
    await user.click(leaveItem)

    expect(await screen.findByText('Leave "design-review"?')).toBeVisible()
    expect(screen.getByText("You'll stop receiving notifications for new replies.")).toBeVisible()
    const confirmBtn = screen.getByRole("button", { name: "Leave" })
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onLeave).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Leaving…" })).toBeDisabled()

    await act(async () => { rejectLeave(new Error("leave failed")) })
    await waitFor(() => expect(screen.getByRole("button", { name: "Leave" })).toBeEnabled())

    fireEvent.click(screen.getByRole("button", { name: "Leave" }))
    expect(onLeave).toHaveBeenCalledTimes(2)
    await act(async () => { resolveLeave() })
    await waitFor(() => expect(screen.queryByText('Leave "design-review"?')).toBeNull())
    view.unmount()
  })

  it.each(["text", "forum"] as const)("keeps the opened %s intent without granting an old callback authority", async kind => {
    const user = setupUser(), oldLeave = vi.fn(), currentLeave = vi.fn(() => Promise.resolve())
    const props = { channel: "secret", kind, rightPanel: null, onToggle: vi.fn(),
      tools: kind === "forum" ? { threads: false, pinned: false } : undefined }
    const view = render(React.createElement(ChannelHeader, { ...props, onLeave: oldLeave }))
    await user.click(screen.getByRole("button", { name: "More channel options" }))
    await user.click(await screen.findByRole("menuitem", { name: "Leave" }))
    view.rerender(React.createElement(ChannelHeader, props))
    expect(screen.getByText("Leave /secret?")).toBeVisible()
    const confirm = screen.getByRole("button", { name: "Leave" })
    expect(confirm).toBeDisabled()
    fireEvent.click(confirm)
    expect(oldLeave).not.toHaveBeenCalled()
    view.rerender(React.createElement(ChannelHeader, { ...props, onLeave: currentLeave }))
    await user.click(screen.getByRole("button", { name: "Leave" }))
    await waitFor(() => expect(screen.queryByText("Leave /secret?")).toBeNull())
    expect(currentLeave).toHaveBeenCalledOnce()
    expect(oldLeave).not.toHaveBeenCalled()
  })

  it("allows cancellation while qualification is absent and does not reopen on requalification", async () => {
    const user = setupUser(), onLeave = vi.fn()
    const props = { channel: "secret", kind: "forum" as const, rightPanel: null, onToggle: vi.fn(), tools: { threads: false, pinned: false } }
    const view = render(React.createElement(ChannelHeader, { ...props, onLeave }))
    await user.click(screen.getByRole("button", { name: "More channel options" }))
    await user.click(await screen.findByRole("menuitem", { name: "Leave" }))
    view.rerender(React.createElement(ChannelHeader, props))
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    view.rerender(React.createElement(ChannelHeader, { ...props, onLeave }))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(onLeave).not.toHaveBeenCalled()
  })

  it.each(["channel", "activity"] as const)("retires the opened intent across %s changes without reopening it on return", async boundary => {
    const user = setupUser(), onLeave = vi.fn()
    const node = (channel: string, active: boolean) => React.createElement(ConversationActivityContext, { value: active },
      React.createElement(ChannelHeader, { channel, kind: "forum", rightPanel: null, onToggle: vi.fn(), tools: { threads: false, pinned: false }, onLeave }))
    const view = render(node("secret", true))
    await user.click(screen.getByRole("button", { name: "More channel options" }))
    await user.click(await screen.findByRole("menuitem", { name: "Leave" }))
    view.rerender(node(boundary === "channel" ? "other" : "secret", boundary !== "activity"))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    view.rerender(node("secret", true))
    expect(screen.queryByRole("alertdialog")).toBeNull()
    expect(onLeave).not.toHaveBeenCalled()
  })

  it("shows Leave from cached showLeave on a private forum with confirmation disabled until live onLeave resolves", async () => {
    const user = setupUser()
    const onLeave = vi.fn(() => Promise.resolve())
    const baseProps = {
      channel: "secret-forum",
      kind: "forum" as const,
      rightPanel: null,
      onToggle: vi.fn(),
      tools: { threads: false, pinned: false },
      showLeave: true,
    }
    const view = render(React.createElement(ChannelHeader, baseProps))

    await user.click(screen.getByRole("button", { name: "More channel options" }))
    const leaveItem = await screen.findByRole("menuitem", { name: "Leave" })
    expect(leaveItem).toHaveAttribute("data-variant", "destructive")
    expect(document.querySelector('[data-slot="dropdown-menu-separator"]')).toBeNull()
    await user.click(leaveItem)

    expect(await screen.findByText("Leave /secret-forum?")).toBeVisible()
    expect(screen.getByRole("button", { name: "Leave" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled()

    view.rerender(React.createElement(ChannelHeader, { ...baseProps, onLeave }))
    const confirmBtn = screen.getByRole("button", { name: "Leave" })
    expect(confirmBtn).toBeEnabled()
    await user.click(confirmBtn)
    await waitFor(() => expect(screen.queryByText("Leave /secret-forum?")).toBeNull())
    expect(onLeave).toHaveBeenCalledOnce()
    view.unmount()
  })
})

describe("ChannelHeader hierarchy navigation", () => {
  it.each([
    ["thread", "Post"], ["text", "channel"], ["forum", "Forum title"],
  ] as const)("replaces only the unresolved %s title and accepts the real name %s", (kind, channel) => {
    const back = vi.fn()
    const node = (titleState: "ready" | "pending" | "unavailable") => createElement(ChannelHeader, {
      channel, kind, titleState, rightPanel: null, onToggle: vi.fn(), mobileBack: back,
      tools: { members: false, threads: false, pinned: false },
    })
    const view = render(node("pending"))
    const header = screen.getByRole("banner")
    const identity = header.querySelector('[data-slot="message-header-identity"]')
    const actions = header.querySelector('[data-slot="message-header-actions"]')
    const button = screen.getByRole("button", { name: "Back" })
    expect(screen.getByTestId(tid.messageHeaderTitleLoading)).toHaveClass("h-4", "w-32")
    expect(screen.queryByTitle(channel)).toBeNull()
    view.rerender(node("ready"))
    expect(screen.queryByTestId(tid.messageHeaderTitleLoading)).toBeNull()
    expect(screen.getByTitle(channel)).toHaveTextContent(channel)
    expect(screen.getByRole("banner")).toBe(header)
    expect(header.querySelector('[data-slot="message-header-identity"]')).toBe(identity)
    expect(header.querySelector('[data-slot="message-header-actions"]')).toBe(actions)
    expect(screen.getByRole("button", { name: "Back" })).toBe(button)
    fireEvent.click(button)
    expect(back).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("keeps an unavailable title static and retries only its resource while Back remains usable", () => {
    const back = vi.fn(), retry = vi.fn()
    const node = (retryingTitle = false) => createElement(ChannelHeader, {
      channel: "Post", titleState: "unavailable", retryingTitle, onRetryTitle: retry,
      rightPanel: null, onToggle: vi.fn(), mobileBack: back,
      tools: { members: false, threads: false, pinned: false },
    } as const)
    const view = render(node())
    const title = screen.getByRole("img", { name: "Title unavailable" })
    expect(title).toHaveAttribute("data-title-state", "unavailable")
    expect(title).not.toHaveClass("animate-pulse")
    expect(screen.queryByTitle("Post")).toBeNull()
    const button = screen.getByRole("button", { name: "Retry title" })
    fireEvent.click(button)
    expect(retry).toHaveBeenCalledOnce()
    view.rerender(node(true))
    expect(screen.getByRole("button", { name: "Retry title" })).toBe(button)
    expect(button).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(back).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("uses one mobile-only 44px Back control for a top-level channel", () => {
    const onNavigate = vi.fn()
    renderHeader({
      mobileBack: onNavigate,
    })

    const back = screen.getByRole("button", { name: "Back" })
    expect(back).toHaveClass("size-11", "sm:hidden")
    fireEvent.click(back)
    expect(onNavigate).toHaveBeenCalledOnce()
  })

  it("uses the same mobile Back control for a direct child parent", () => {
    const onNavigateParent = vi.fn()
    renderHeader({
      mobileBack: onNavigateParent,
      channel: "Thread title",
      kind: "thread",
      onRename: vi.fn(),
    })

    const back = screen.getByRole("button", { name: "Back" })
    expect(back).toHaveClass("size-11", "sm:hidden")
    expect(screen.getByRole("button", { name: "Rename" })).toHaveClass("hidden", "sm:inline-flex")
    fireEvent.click(back)
    expect(onNavigateParent).toHaveBeenCalledOnce()
  })

  it("shows only the current child identity and keeps parent navigation in Back", () => {
    const onNavigateParent = vi.fn()
    const rendered = renderHeader({
      mobileBack: onNavigateParent,
      kind: "thread",
      channel: "Thread title",
    })

    const current = screen.getByTitle("Thread title")
    expect(current.tagName).toBe("SPAN")
    expect(current).toHaveClass("min-w-0")
    expect(rendered.container.querySelector(".lucide-hash")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(onNavigateParent).toHaveBeenCalledOnce()
  })

  it("renders bottom-right Lock/PencilOff corner badges on the 24px icon box with Lock precedence when both apply", () => {
    const publicView = renderHeader({ channel: "general" })
    expect(publicView.container.querySelector('[data-slot="channel-header-private"]')).toBeNull()
    expect(publicView.container.querySelector('[data-slot="channel-header-read-only"]')).toBeNull()
    expect(publicView.container.querySelector('[data-slot="separator"]')).toBeNull()
    expect(publicView.container.querySelector('[data-slot="message-header-actions"]')).toHaveClass("gap-0.5")
    publicView.unmount()

    const privateView = renderHeader({ channel: "secret-ops", isPrivate: true })
    const privateIconBox = privateView.container.querySelector('[data-channel-header-icon]')
    const privateBadge = privateIconBox?.querySelector('[data-slot="channel-header-private"]')
    expect(privateIconBox).toHaveAttribute("aria-label", "Private channel")
    expect(privateBadge).not.toBeNull()
    expect(privateBadge?.querySelector(".lucide-lock")).not.toBeNull()
    expect(privateBadge?.querySelector(".lucide-pencil-off")).toBeNull()
    privateView.unmount()

    const readOnlyView = renderHeader({ channel: "announcements", isReadOnly: true })
    const readOnlyIconBox = readOnlyView.container.querySelector('[data-channel-header-icon]')
    const readOnlyBadge = readOnlyIconBox?.querySelector('[data-slot="channel-header-read-only"]')
    expect(readOnlyIconBox).toHaveAttribute("aria-label", "Read-only channel")
    expect(readOnlyBadge).toHaveAttribute("data-testid", tid.channelReadOnlyBadge)
    expect(readOnlyBadge?.querySelector(".lucide-pencil-off")).not.toBeNull()
    expect(readOnlyBadge?.querySelector(".lucide-lock")).toBeNull()
    readOnlyView.unmount()

    const bothView = renderHeader({ channel: "board-notices", isPrivate: true, isReadOnly: true })
    const bothIconBox = bothView.container.querySelector('[data-channel-header-icon]')
    const bothBadge = bothIconBox?.querySelector('[data-slot="channel-header-private"]')
    expect(bothIconBox).toHaveAttribute("aria-label", "Private · Read-only channel")
    expect(bothBadge).toHaveAttribute("data-testid", tid.channelReadOnlyBadge)
    expect(bothBadge?.querySelector(".lucide-lock")).not.toBeNull()
    expect(bothBadge?.querySelector(".lucide-pencil-off")).toBeNull()
    bothView.unmount()
  })

  it("keeps transient typing presence out of the header footprint", () => {
    const renderer = renderHeader()
    expect(renderer.queryByTestId(tid.typingIndicator)).not.toBeInTheDocument()
    expect(renderer.getByRole("banner")).toHaveClass("h-12", "shrink-0")
  })

  it.each([
    ["text", "general"],
    ["forum", "ideas"],
    ["thread", "post-title"],
  ] as const)("keeps Back enabled and the current %s label non-interactive", (kind, channel) => {
    const mobileBack = vi.fn()
    const rendered = renderHeader({ kind, channel, mobileBack })
    const back = screen.getByRole("button", { name: "Back" })
    expect(back).toBeEnabled()
    const label = screen.getByTitle(channel)
    expect(label.tagName).toBe("SPAN")
    expect(label.closest("a, button")).toBeNull()
    fireEvent.click(label)
    expect(mobileBack).not.toHaveBeenCalled()
    fireEvent.click(back)
    expect(mobileBack).toHaveBeenCalledOnce()
    rendered.unmount()
  })

  it("renders inline markdown with truncation-safe inline DOM in forum post and side thread headers while leaving regular channels plain", () => {
    const title = "Evaluate migrating `/api/*` from **OpenNext** (*alook-web*) ~~legacy~~"
    for (const variant of [
      { label: "forum post detail", props: { kind: "thread", channel: title } },
      { label: "side thread full", props: { kind: "thread", channel: title, onRename: vi.fn() } },
    ] as const) {
      const view = renderHeader(variant.props)
      const label = screen.getByTitle(title)
      expect(label.tagName).toBe("SPAN")
      expect(label).toHaveClass("min-w-0", "truncate", "py-0.5", "-my-0.5")
      expect(label.querySelector('code[data-slot="inline-markdown-code"]')).toHaveTextContent("/api/*")
      expect(label.querySelector("strong")).toHaveTextContent("OpenNext")
      expect(label.querySelector("em")).toHaveTextContent("alook-web")
      expect(label.querySelector("del")).toHaveTextContent("legacy")
      expect(Array.from(label.querySelectorAll("*"), (el) => el.tagName)).toEqual(["CODE", "STRONG", "EM", "DEL"])
      view.unmount()
    }
    for (const kind of ["text", "forum"] as const) {
      const channelView = renderHeader({ kind, channel: title })
      const channelLabel = screen.getByTitle(title)
      expect(channelLabel.querySelector("code, strong, em, del")).toBeNull()
      expect(channelLabel).toHaveTextContent(title)
      channelView.unmount()
    }
  })
})

describe("ChannelHeader — ordinary thread rename dialog", () => {
  it("shows Rename only when an ordinary thread provides the action", () => {
    const view = renderRenameHeader()
    expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument()
    view.unmount()
    renderRenameHeader(vi.fn())
    expect(screen.getByRole("button", { name: "Rename" })).toBeInTheDocument()
  })

  it("disables Save until the trimmed thread name differs from the current label", () => {
    const onRename = vi.fn()
    const renderer = renderRenameHeader(onRename)
    fireEvent.click(screen.getByRole("button", { name: "Rename" }))

    const input = screen.getByRole("textbox", { name: "Thread name" })
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()

    fireEvent.change(input, { target: { value: "  Original title  " } })
    expect(save).toBeDisabled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onRename).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: "Updated title" } })
    expect(save).toBeEnabled()

    fireEvent.change(input, { target: { value: "Original title" } })
    expect(save).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.queryByRole("textbox", { name: "Thread name" })).toBeNull()
    renderer.unmount()
  })

  it("wires the desktop back button tooltip and callback", () => {
    const onBack = vi.fn()
    const view = render(React.createElement(ChannelHeader, {
      channel: "general",
      kind: "text",
      rightPanel: null,
      onToggle: vi.fn(),
      onBack,
    }))
    const back = view.getByRole("button", { name: "Back" })
    fireEvent.click(back)
    expect(onBack).toHaveBeenCalledOnce()
    view.unmount()
  })

  it("prevents duplicate saves and keeps a failed thread-name draft open", async () => {
    let rejectRename!: (reason?: unknown) => void
    let resolveRename!: () => void
    const onRename = vi.fn(() => new Promise<void>((resolve, reject) => {
      resolveRename = resolve
      rejectRename = reject
    }))
    const renderer = renderRenameHeader(onRename)
    fireEvent.click(screen.getByRole("button", { name: "Rename" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Thread name" }), {
      target: { value: "New title" },
    })

    const save = screen.getByRole("button", { name: "Save" })
    fireEvent.click(save)
    fireEvent.click(save)
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Thread name" }), { key: "Enter" })
    expect(onRename).toHaveBeenCalledOnce()
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()

    await act(async () => { rejectRename(new Error("save failed")) })
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled())
    expect(screen.getByRole("textbox", { name: "Thread name" })).toHaveValue("New title")

    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(onRename).toHaveBeenCalledTimes(2)
    await act(async () => { resolveRename() })

    renderer.unmount()
  })
})

describe("ChannelHeader — notification bell state and mentions copy", () => {
  it("distinguishes Mentions only on the header bell and clarifies replies in the dropdown", async () => {
    const view = render(React.createElement(ChannelHeader, {
      channel: "general",
      kind: "text",
      rightPanel: null,
      onToggle: vi.fn(),
      notifLevel: "Only @mentions",
      onSetNotifLevel: vi.fn(),
    }))

    const trigger = screen.getByRole("button", { name: "Channel notifications" })
    expect(trigger).toHaveAttribute("data-notif-state", "mentions")
    expect(trigger.querySelector('[data-notif-indicator="mentions"]')).not.toBeNull()

    fireEvent.click(trigger)
    const mentionsItem = await screen.findByRole("menuitemradio", { name: /Mentions only/ })
    expect(mentionsItem).toHaveAttribute("aria-checked", "true")
    expect(mentionsItem).toHaveTextContent("Notify on @mentions and replies")

    view.rerender(React.createElement(ChannelHeader, {
      channel: "general",
      kind: "text",
      rightPanel: null,
      onToggle: vi.fn(),
      notifLevel: "Use Server Default",
      inheritedNotifLevel: "Only @mentions",
      onSetNotifLevel: vi.fn(),
    }))
    expect(screen.getByRole("button", { name: "Channel notifications" })).toHaveAttribute("data-notif-state", "mentions")
    expect(screen.getByRole("button", { name: "Channel notifications" }).querySelector('[data-notif-indicator="mentions"]')).not.toBeNull()

    view.rerender(React.createElement(ChannelHeader, {
      channel: "general",
      kind: "text",
      rightPanel: null,
      onToggle: vi.fn(),
      notifLevel: "All Messages",
      onSetNotifLevel: vi.fn(),
    }))
    expect(screen.getByRole("button", { name: "Channel notifications" })).toHaveAttribute("data-notif-state", "all")
    expect(screen.getByRole("button", { name: "Channel notifications" }).querySelector('[data-notif-indicator="mentions"]')).toBeNull()

    view.rerender(React.createElement(ChannelHeader, {
      channel: "general",
      kind: "text",
      rightPanel: null,
      onToggle: vi.fn(),
      notifLevel: "Nothing",
      onSetNotifLevel: vi.fn(),
    }))
    expect(screen.getByRole("button", { name: "Channel notifications" })).toHaveAttribute("data-notif-state", "muted")
    view.unmount()
  })

  it("renders Use default subtitle from shared SSOT for channel default, parent default, server override, and server default", async () => {
    const cases = [
      {
        label: "channel default",
        input: { channelDefaultLevel: "all" as const, serverDefaultLevel: "mentions" as const },
        expectedHint: "Channel default (All)",
        expectedState: "all",
      },
      {
        label: "parent channel default",
        input: { parentDefaultLevel: "all" as const, serverDefaultLevel: "mentions" as const },
        expectedHint: "Parent channel default (All)",
        expectedState: "all",
      },
      {
        label: "server override",
        input: { userServerLevel: "Nothing", channelDefaultLevel: "all" as const, serverDefaultLevel: "mentions" as const },
        expectedHint: "Server setting (Nothing)",
        expectedState: "muted",
      },
      {
        label: "server default",
        input: { channelDefaultLevel: null, serverDefaultLevel: "mentions" as const },
        expectedHint: "Server default (Mentions)",
        expectedState: "mentions",
      },
    ]

    for (const testCase of cases) {
      const inherited = resolveChannelInheritedNotification(testCase.input)
      const view = render(React.createElement(ChannelHeader, {
        channel: "announcements",
        kind: "text",
        rightPanel: null,
        onToggle: vi.fn(),
        notifLevel: "Use Server Default",
        inheritedNotifLevel: inherited.level,
        defaultNotifHint: inherited.defaultHint,
        onSetNotifLevel: vi.fn(),
      }))

      const trigger = screen.getByRole("button", { name: "Channel notifications" })
      expect(trigger).toHaveAttribute("data-notif-state", testCase.expectedState)
      fireEvent.click(trigger)
      const useDefaultItem = await screen.findByRole("menuitemradio", { name: /Use default/ })
      expect(useDefaultItem).toHaveAttribute("aria-checked", "true")
      expect(useDefaultItem).toHaveTextContent(testCase.expectedHint)
      view.unmount()
    }
  })
})

describe("ChannelHeader — overflow Delete action & secondaryTopic ellipsis", () => {
  it("exposes Delete chat in overflow menu, keeps mobile-only divider, blocks duplicate submits, and retries after error", async () => {
    const user = setupUser()
    let resolveDelete!: () => void
    let rejectDelete!: (err: unknown) => void
    const onDelete = vi.fn(() => new Promise<void>((resolve, reject) => {
      resolveDelete = resolve
      rejectDelete = reject
    }))
    const view = render(React.createElement(ChannelHeader, {
      channel: "Evan You",
      kind: "thread",
      rightPanel: null,
      onToggle: vi.fn(),
      mobileBack: vi.fn(),
      tools: { threads: false, pinned: false, members: false },
      onRename: vi.fn(),
      renameTitle: "Rename chat",
      onDelete,
      deleteLabel: "Delete chat",
      deleteTitle: "Delete chat?",
      deleteDescription: "This permanently deletes this chat and its messages. This action cannot be undone.",
      deleteTestId: tid.dmBotSidechatHeaderDelete,
    }))

    const trigger = screen.getByRole("button", { name: "More options" })
    expect(trigger).not.toHaveClass("sm:hidden")
    await user.click(trigger)
    const deleteItem = await screen.findByTestId(tid.dmBotSidechatHeaderDelete)
    const separator = document.querySelector('[data-slot="dropdown-menu-separator"]')
    expect(separator).not.toBeNull()
    expect(separator).toHaveClass("sm:hidden")
    expect(deleteItem).toHaveAttribute("data-variant", "destructive")
    expect(deleteItem).toHaveTextContent("Delete chat")

    await user.click(deleteItem)
    expect(await screen.findByText("Delete chat?")).toBeVisible()
    const confirmBtn = screen.getByRole("button", { name: "Delete chat" })
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Deleting…" })).toBeDisabled()

    await act(async () => { rejectDelete(new Error("delete failed")) })
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete chat" })).toBeEnabled())

    fireEvent.click(screen.getByRole("button", { name: "Delete chat" }))
    expect(onDelete).toHaveBeenCalledTimes(2)
    await act(async () => { resolveDelete() })
    await waitFor(() => expect(screen.queryByText("Delete chat?")).toBeNull())
    view.unmount()
  })

  it("uses fallback delete dialog copy when custom labels are omitted", async () => {
    const user = setupUser()
    const onDelete = vi.fn().mockResolvedValue(undefined)
    const view = renderHeader({ channel: "Scratch", onDelete })
    await user.click(screen.getByRole("button", { name: "More channel options" }))
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }))
    expect(await screen.findByText("Delete Scratch?")).toBeVisible()
    expect(
      screen.getByText("This permanently deletes this chat and its messages. This action cannot be undone."),
    ).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(screen.queryByText("Delete Scratch?")).toBeNull())
    expect(onDelete).toHaveBeenCalledOnce()
    view.unmount()
  })

  it.each([
    { interactive: true, tag: "BUTTON" },
    { interactive: false, tag: "SPAN" },
  ])("uses flex min-w-0 outer TopicTag with inner min-w-0 truncate span (interactive=$interactive)", ({ interactive, tag }) => {
    const longTopic = "Fix mobile homepage hero fullscreen height and spacing across iOS Safari viewports"
    const view = renderHeader({
      channel: "Evan You",
      kind: "thread",
      secondaryTopic: { value: longTopic, placeholder: "Untitled" },
      ...(interactive ? { onRename: vi.fn() } : {}),
    })
    const topicEl = view.container.querySelector('[data-slot="channel-header-topic"]')!
    expect(topicEl.tagName).toBe(tag)
    expect(topicEl).toHaveClass("flex", "min-w-0", "max-w-full", "items-center")
    expect(topicEl).not.toHaveClass("truncate")
    if (interactive) expect(topicEl).toHaveClass("max-sm:after:-inset-y-2.5")
    const innerSpan = topicEl.querySelector("span")!
    expect(innerSpan).toHaveClass("min-w-0", "truncate")
    expect(innerSpan).toHaveTextContent(longTopic)
    view.unmount()
  })

  it("scopes leave dialog title for group chats", async () => {
    const user = setupUser()
    const groupView = renderHeader({
      channel: "Launch Crew",
      conversationKind: "group",
      onLeave: vi.fn(),
    })
    await user.click(screen.getByRole("button", { name: "More options" }))
    await user.click(await screen.findByRole("menuitem", { name: "Leave" }))
    expect(await screen.findByText("Leave Launch Crew?")).toBeVisible()
    groupView.unmount()
  })

  it("allows sidechat topic rename up to 500 chars while keeping group DM rename capped at 64 chars", async () => {
    const user = setupUser()
    const onRenameTopic = vi.fn()
    const longTopic = "Fix clones DM thread title ".repeat(6).trim()
    const topicView = renderHeader({
      channel: "Evan You",
      kind: "thread",
      secondaryTopic: { value: longTopic, placeholder: "Untitled" },
      allowFreeformRename: true,
      renameValue: longTopic,
      renameTitle: "Rename chat",
      onRename: onRenameTopic,
    })
    const topicBtn = topicView.container.querySelector('[data-slot="channel-header-topic"]')!
    expect(topicBtn).toHaveAttribute("title", longTopic)
    await user.click(topicBtn)
    const input = screen.getByTestId(tid.groupDmRenameInput)
    expect(input).toHaveAttribute("maxlength", "500")
    await user.type(input, " updated")
    await user.click(screen.getByTestId(tid.groupDmRenameSubmit))
    await waitFor(() => expect(onRenameTopic).toHaveBeenCalledWith(`${longTopic} updated`))
    topicView.unmount()

    const groupView = renderHeader({
      channel: "Launch Crew",
      allowFreeformRename: true,
      onRename: vi.fn(),
    })
    await user.click(screen.getByTestId(tid.groupDmHeaderRename))
    expect(screen.getByTestId(tid.groupDmRenameInput)).toHaveAttribute("maxlength", "64")
    groupView.unmount()
  })

  it("localizes edit topic tooltip when a secondary topic value is present", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const topicView = renderHeader({
        channel: "Evan You",
        kind: "thread",
        secondaryTopic: { value: "", placeholder: "" },
        allowFreeformRename: true,
        renameValue: "",
        onRename: vi.fn(),
      })
      const topicBtn = topicView.container.querySelector('[data-slot="channel-header-topic"]')!
      expect(topicBtn).toHaveAttribute("aria-label", m.community_channels_header_edit_topic())
      topicView.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
