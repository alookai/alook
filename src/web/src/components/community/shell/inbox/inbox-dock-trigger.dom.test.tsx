import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { useInboxShortcut } from "@/hooks/community/use-inbox-shortcut"
import inboxDockTriggerCssRaw from "./inbox-dock-trigger.module.css?raw"
import { InboxDockTrigger } from "./inbox-dock-trigger"
import { selectInboxPinnedDms } from "./use-shell-inbox-controller"

function ShortcutHarness({ onToggle }: { onToggle: () => void }) {
  useInboxShortcut(true, onToggle)
  return (
    <div>
      <input data-testid="plain-input" />
      <div data-testid="editable" contentEditable="true" suppressContentEditableWarning />
    </div>
  )
}

describe("InboxDockTrigger", () => {
  it("renders one wide Inbox pill with icon and label and no shortcut hint", () => {
    const view = render(
      <InboxDockTrigger breakpoint="desktop" hasUnread={false} unreadCount={0} todoCount={0} />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    expect(trigger).toHaveAttribute("data-slot", "community-inbox-action")
    expect(trigger).toHaveAttribute("data-inbox-dock-state", "idle")
    expect(trigger).toHaveAttribute("aria-label", "Inbox")
    expect(view.getAllByRole("button")).toHaveLength(1)
    expect(trigger.querySelector('[data-slot="inbox-action-icon"] svg')).not.toBeNull()
    const label = trigger.querySelector('[data-slot="inbox-action-label"]')
    expect(label).toHaveTextContent("Inbox")
    expect(label).toHaveClass("inline-grid", "leading-normal", "whitespace-nowrap")
    expect(label?.firstElementChild).toHaveClass("min-w-0", "overflow-hidden")
    expect(trigger.querySelector("kbd")).toBeNull()
    expect(trigger.querySelector('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-unread", "false")
    expect(trigger.querySelector('[data-slot="inbox-unread-circle"]')).toHaveClass("leading-normal")
  })

  it("retains the previous non-zero count while animating the badge out on open or clear", () => {
    const view = render(
      <InboxDockTrigger breakpoint="desktop" hasUnread unreadCount={5} todoCount={0} open={false} />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    expect(trigger.querySelector('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-unread", "true")
    expect(trigger.querySelector('[data-slot="inbox-unread-circle"]')).toHaveTextContent("5")

    view.rerender(<InboxDockTrigger breakpoint="desktop" hasUnread={false} unreadCount={0} todoCount={0} open={false} />)
    expect(trigger.querySelector('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-unread", "false")
    expect(trigger.querySelector('[data-slot="inbox-unread-circle"]')).toHaveTextContent("5")
  })

  it("renders the solid unread pill with icon, Inbox label, and count badge", () => {
    const onOpenChange = vi.fn()
    const view = render(
      <InboxDockTrigger
        breakpoint="desktop"
        hasUnread
        unreadCount={7}
        todoCount={0}
        onOpenChange={onOpenChange}
      />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    expect(trigger).toHaveAttribute("data-slot", "community-inbox-action")
    expect(trigger).toHaveAttribute("data-inbox-dock-state", "unread")
    expect(trigger).toHaveAttribute("aria-label", "Inbox, 7 unread")
    expect(trigger.querySelector('[data-slot="inbox-action-surface"]')).toHaveAttribute("data-variant", "unread")
    expect(trigger.querySelector('[data-slot="inbox-action-icon"] svg')).not.toBeNull()
    expect(trigger.querySelector('[data-slot="inbox-action-label"]')).toHaveTextContent("Inbox")
    expect(view.container.querySelector('[data-slot="inbox-unread-circle"]')).toHaveTextContent("7")
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it("caps >99 unread counts at 99+ inside the unread pill with no question badge", () => {
    const view = render(
      <InboxDockTrigger
        breakpoint="desktop"
        hasUnread
        unreadCount={128}
        todoCount={1}
      />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    expect(trigger).toHaveAttribute("data-slot", "community-inbox-action")
    expect(trigger).toHaveAttribute("data-inbox-dock-state", "questions")
    expect(trigger).toHaveAttribute("aria-label", "Inbox, 1 question, 99+ unread")
    expect(view.container.querySelector('[data-slot="inbox-unread-circle"]')?.textContent).toBe("99+")
    expect(trigger.textContent).not.toContain("?")
  })

  it("uses questions as the fallback count and retains the trigger when opening is cancelled", () => {
    const onOpenChange = vi.fn()
    const view = render(<InboxDockTrigger breakpoint="mobile" hasUnread={false} todoCount={3} />)
    const trigger = view.getByRole("button", { name: "Open Inbox, 3 questions" })
    expect(trigger.querySelector('[data-slot="inbox-unread-circle"]')).toHaveTextContent("3")
    expect(trigger).toHaveAccessibleDescription("3 questions waiting for your response")
    view.rerender(<InboxDockTrigger breakpoint="mobile" hasUnread unreadCount={7} unreadCountPartial todoCount={3} opening onOpenChange={onOpenChange} />)
    expect(view.getByRole("button", { name: "Close Inbox, 3 questions, 7+ unread" })).toBe(trigger)
    expect(trigger).toHaveAttribute("aria-busy", "true")
    expect(trigger.querySelector('[data-slot="inbox-unread-ellipsis"]')).not.toBeNull()
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("renders open state and toggles closed on click", () => {
    const onOpenChange = vi.fn()
    const onRequestFocus = vi.fn()
    const view = render(
      <InboxDockTrigger
        breakpoint="desktop"
        hasUnread
        unreadCount={4}
        todoCount={2}
        open
        onRequestFocus={onRequestFocus}
        onOpenChange={onOpenChange}
      />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    expect(trigger).toHaveAttribute("data-slot", "community-inbox-action")
    expect(trigger).toHaveAttribute("data-inbox-dock-state", "open")
    expect(trigger).toHaveAttribute("data-inbox-open", "true")
    expect(trigger).toHaveAttribute("aria-expanded", "true")
    expect(view.container.querySelector('[data-slot="inbox-unread-indicator"]')).toHaveAttribute("data-unread", "false")
    fireEvent.click(trigger)
    expect(onRequestFocus).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("locks trigger and surface sizing in px CSS without conflicting rem utility classes", () => {
    const view = render(
      <InboxDockTrigger breakpoint="desktop" hasUnread unreadCount={2} todoCount={0} />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    const surface = trigger.querySelector<HTMLElement>('[data-slot="inbox-action-surface"]')!
    const remSizeToken = /^(?:sm:)?(?:h|min-w)-/

    expect(trigger.className.split(/\s+/).filter((token) => remSizeToken.test(token))).toEqual([])
    expect(surface.className.split(/\s+/).filter((token) => remSizeToken.test(token))).toEqual([])
    expect(inboxDockTriggerCssRaw).toMatch(/\.trigger\s*\{[^}]*height:\s*44px;[^}]*min-width:\s*44px;/)
    expect(inboxDockTriggerCssRaw).toMatch(/\.surface\s*\{[^}]*height:\s*36px;[^}]*min-width:\s*36px;/)
    expect(inboxDockTriggerCssRaw).toMatch(
      /@media\s*\(min-width:\s*640px\)\s*\{[\s\S]*?\.trigger\s*\{[^}]*height:\s*34px;[^}]*min-width:\s*34px;[\s\S]*?\.surface\s*\{[^}]*height:\s*34px;[^}]*min-width:\s*34px;/,
    )
  })
})

describe("useInboxShortcut", () => {
  it("toggles Inbox on Cmd+I / Ctrl+I and ignores editable inputs", () => {
    const onToggle = vi.fn()
    const view = render(<ShortcutHarness onToggle={onToggle} />)

    fireEvent.keyDown(window, { key: "i", metaKey: true })
    expect(onToggle).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: "I", ctrlKey: true })
    expect(onToggle).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(window, { key: "i", metaKey: true, shiftKey: true })
    expect(onToggle).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(view.getByTestId("plain-input"), { key: "i", metaKey: true })
    expect(onToggle).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(view.getByTestId("editable"), { key: "i", metaKey: true })
    expect(onToggle).toHaveBeenCalledTimes(2)
  })
})

describe("selectInboxPinnedDms", () => {
  it("orders pinned DMs newest-pinned first, attaches unread counts, and suppresses blocked 1:1 peers", () => {
    const items = selectInboxPinnedDms(
      [
        {
          id: "dm-unpinned",
          userId: "u-unpinned",
          name: "Unpinned",
          discriminator: "0001",
          avatar: "U",
          avatarVersion: 0,
          status: "online",
          preview: "ignored",
          pinnedAt: null,
          unread: true,
        },
        {
          id: "dm-older",
          userId: "u-older",
          name: "Liam",
          discriminator: "2048",
          avatar: "L",
          avatarVersion: 0,
          status: "online",
          preview: "Latest review notes",
          activityAt: "2026-12-14T11:50:00.000Z",
          pinnedAt: "2026-12-14T08:00:00.000Z",
          unread: true,
        },
        {
          id: "dm-newer",
          userId: "u-newer",
          name: "Aria",
          discriminator: "1024",
          avatar: "A",
          avatarVersion: 0,
          status: "online",
          preview: "Pinned tab ready",
          activityAt: "2026-12-14T12:00:00.000Z",
          pinnedAt: "2026-12-14T10:00:00.000Z",
          unread: true,
        },
        {
          id: "dm-blocked",
          userId: "u-blocked",
          name: "Blocked",
          discriminator: "9999",
          avatar: "B",
          avatarVersion: 0,
          status: "online",
          preview: "Hidden status",
          pinnedAt: "2026-12-14T07:00:00.000Z",
          unread: true,
        },
      ],
      [
        {
          channelId: "dm-newer",
          otherUserId: "u-newer",
          otherUserName: "Aria",
          otherUserDiscriminator: "1024",
          otherUserAvatar: "A",
          otherUserAvatarVersion: 0,
          unreadCount: 3,
          lastMessageAt: "2026-12-14T12:00:00.000Z",
        },
      ],
      new Set(["u-blocked"]),
    )

    expect(items.map((item) => item.channelId)).toEqual(["dm-newer", "dm-older", "dm-blocked"])
    expect(items[0]).toMatchObject({
      channelId: "dm-newer",
      unread: true,
      unreadCount: 3,
      preview: "Pinned tab ready",
      presence: "online",
    })
    expect(items[1]).toMatchObject({
      channelId: "dm-older",
      unread: true,
      unreadCount: undefined,
    })
    expect(items[2]).toMatchObject({
      channelId: "dm-blocked",
      unread: false,
      unreadCount: undefined,
      presence: undefined,
    })
  })

  it("prefetches the lazy Inbox chunk on pointer enter, pointer down, touch start, and focus", () => {
    const onPrefetch = vi.fn()
    const onOpenPointerDown = vi.fn()
    const view = render(
      <InboxDockTrigger
        breakpoint="desktop"
        hasUnread={false}
        onPrefetch={onPrefetch}
        onOpenPointerDown={onOpenPointerDown}
      />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)
    fireEvent.pointerEnter(trigger)
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
    fireEvent.touchStart(trigger)
    fireEvent.focus(trigger)
    expect(onPrefetch).toHaveBeenCalledTimes(4)
    expect(onOpenPointerDown).toHaveBeenCalledTimes(1)
  })

  it("opens on desktop primary pointerDown without click double-toggle, preserving keyboard/mobile", async () => {
    const onOpenChange = vi.fn()
    const onRequestFocus = vi.fn()
    const view = render(
      <InboxDockTrigger
        breakpoint="desktop"
        hasUnread
        unreadCount={3}
        onRequestFocus={onRequestFocus}
        onOpenChange={onOpenChange}
      />,
    )
    const trigger = view.getByTestId(tid.inboxTrigger)

    // Primary mouse pointerdown opens immediately; trailing click is suppressed (no double-toggle)
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    expect(onRequestFocus).toHaveBeenCalledTimes(1)

    fireEvent.click(trigger, { detail: 1 })
    expect(onOpenChange).toHaveBeenCalledTimes(1)

    // Keyboard activation (click with detail: 0 without prior pointerDown) works cleanly
    fireEvent.click(trigger, { detail: 0 })
    expect(onOpenChange).toHaveBeenCalledTimes(2)

    // Secondary button, modifier key, and touch pointerDown do not toggle early
    fireEvent.pointerDown(trigger, { button: 2, pointerType: "mouse" })
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse", ctrlKey: true })
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" })
    expect(onOpenChange).toHaveBeenCalledTimes(2)

    // Delayed click across macrotasks after pointerup (WKWebView heavy frame) stays suppressed
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      expect(onOpenChange).toHaveBeenCalledTimes(3)
      fireEvent.pointerUp(window)
      vi.advanceTimersByTime(50)
      fireEvent.click(trigger, { detail: 1 })
      expect(onOpenChange).toHaveBeenCalledTimes(3)

      // Drag-away pointerup without click clears suppression after fallback window
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      expect(onOpenChange).toHaveBeenCalledTimes(4)
      fireEvent.pointerUp(window)
      vi.advanceTimersByTime(300)

      // pointercancel immediately clears suppression so subsequent click works
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      expect(onOpenChange).toHaveBeenCalledTimes(5)
      fireEvent.pointerCancel(window)
      fireEvent.click(trigger, { detail: 1 })
      expect(onOpenChange).toHaveBeenCalledTimes(6)
    } finally {
      vi.useRealTimers()
    }

    // Mobile breakpoint defers to click rather than pointerDown
    view.rerender(
      <InboxDockTrigger
        breakpoint="mobile"
        hasUnread
        unreadCount={3}
        onOpenChange={onOpenChange}
      />,
    )
    fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
    expect(onOpenChange).toHaveBeenCalledTimes(6)
    fireEvent.click(trigger)
    expect(onOpenChange).toHaveBeenCalledTimes(7)
  })

  it("cleans up window pointer listeners and fallback timer on unmount mid-press", () => {
    const addSpy = vi.spyOn(window, "addEventListener")
    const removeSpy = vi.spyOn(window, "removeEventListener")
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout")
    try {
      const view = render(
        <InboxDockTrigger
          breakpoint="desktop"
          hasUnread
          unreadCount={2}
          onOpenChange={vi.fn()}
        />,
      )
      fireEvent.pointerDown(view.getByTestId(tid.inboxTrigger), { button: 0, pointerType: "mouse" })
      const addedPointerUp = addSpy.mock.calls.filter(([type]) => String(type) === "pointerup").length
      const addedPointerCancel = addSpy.mock.calls.filter(([type]) => String(type) === "pointercancel").length
      expect(addedPointerUp).toBeGreaterThanOrEqual(1)
      expect(addedPointerCancel).toBeGreaterThanOrEqual(1)

      view.unmount()
      expect(removeSpy.mock.calls.filter(([type]) => String(type) === "pointerup").length).toBeGreaterThanOrEqual(
        addedPointerUp,
      )
      expect(removeSpy.mock.calls.filter(([type]) => String(type) === "pointercancel").length).toBeGreaterThanOrEqual(
        addedPointerCancel,
      )

      // Unmount after pointerup clears the pending fallback timeout
      const view2 = render(
        <InboxDockTrigger
          breakpoint="desktop"
          hasUnread
          unreadCount={2}
          onOpenChange={vi.fn()}
        />,
      )
      fireEvent.pointerDown(view2.getByTestId(tid.inboxTrigger), { button: 0, pointerType: "mouse" })
      fireEvent.pointerUp(window)
      clearTimeoutSpy.mockClear()
      view2.unmount()
      expect(clearTimeoutSpy).toHaveBeenCalled()
    } finally {
      addSpy.mockRestore()
      removeSpy.mockRestore()
      clearTimeoutSpy.mockRestore()
    }
  })

  it("resets suppression on disabled transition (desktop -> mobile) and on touch/modifier pointerDown", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const removeSpy = vi.spyOn(window, "removeEventListener")
    try {
      const onOpenChange = vi.fn()
      const view = render(
        <InboxDockTrigger
          breakpoint="desktop"
          hasUnread
          unreadCount={2}
          onOpenChange={onOpenChange}
        />,
      )
      const trigger = view.getByTestId(tid.inboxTrigger)

      // Switching desktop -> mobile mid-press cleans listeners and never swallows the next mobile click
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      expect(onOpenChange).toHaveBeenCalledTimes(1)
      removeSpy.mockClear()
      view.rerender(
        <InboxDockTrigger
          breakpoint="mobile"
          hasUnread
          unreadCount={2}
          onOpenChange={onOpenChange}
        />,
      )
      expect(removeSpy.mock.calls.some(([type]) => String(type) === "pointerup")).toBe(true)
      fireEvent.click(trigger, { detail: 1 })
      expect(onOpenChange).toHaveBeenCalledTimes(2)

      // Switch back to desktop: touch or modifier press inside 250ms window clears suppression
      view.rerender(
        <InboxDockTrigger
          breakpoint="desktop"
          hasUnread
          unreadCount={2}
          onOpenChange={onOpenChange}
        />,
      )
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      fireEvent.pointerUp(window)
      expect(onOpenChange).toHaveBeenCalledTimes(3)

      // Touch press within 250ms window clears suppression so its click fires cleanly
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "touch" })
      fireEvent.click(trigger, { detail: 1 })
      expect(onOpenChange).toHaveBeenCalledTimes(4)

      // Modifier press within 250ms window clears suppression so its click fires cleanly
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse" })
      fireEvent.pointerUp(window)
      expect(onOpenChange).toHaveBeenCalledTimes(5)
      fireEvent.pointerDown(trigger, { button: 0, pointerType: "mouse", ctrlKey: true })
      fireEvent.click(trigger, { detail: 1 })
      expect(onOpenChange).toHaveBeenCalledTimes(6)
      view.unmount()
    } finally {
      removeSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})
