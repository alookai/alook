import { afterEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import {
  hasOpenInboxChildOverlay,
  installInboxOutsideDismissGuard,
  isInboxOutsideDismissExempt,
} from "./use-inbox-outside-dismiss"

describe("use-inbox-outside-dismiss", () => {
  const created: Element[] = []
  const track = <T extends Element>(el: T): T => {
    document.body.appendChild(el)
    created.push(el)
    return el
  }

  afterEach(() => {
    vi.useRealTimers()
    while (created.length > 0) created.pop()?.remove()
  })

  it("exempts Inbox content, interactive User Bar buttons, portaled overlays, and non-Element targets", () => {
    expect(isInboxOutsideDismissExempt(null)).toBe(true)
    expect(isInboxOutsideDismissExempt(window)).toBe(true)

    const extension = track(document.createElement("div"))
    extension.dataset.testid = tid.userBarExtension
    const inboxButton = document.createElement("button")
    extension.appendChild(inboxButton)
    expect(isInboxOutsideDismissExempt(inboxButton)).toBe(true)

    const userBar = track(document.createElement("div"))
    userBar.dataset.testid = tid.userBar
    const userBarButton = document.createElement("button")
    const userBarBlank = document.createElement("div")
    userBar.appendChild(userBarButton)
    userBar.appendChild(userBarBlank)
    expect(isInboxOutsideDismissExempt(userBarButton)).toBe(true)
    expect(isInboxOutsideDismissExempt(userBarBlank)).toBe(false)

    const menu = track(document.createElement("div"))
    menu.setAttribute("data-slot", "dropdown-menu-content")
    const menuItem = document.createElement("button")
    menu.appendChild(menuItem)
    expect(isInboxOutsideDismissExempt(menuItem)).toBe(true)

    const reactionPopover = track(document.createElement("div"))
    reactionPopover.setAttribute("data-slot", "popover-content")
    const emojiButton = document.createElement("button")
    reactionPopover.appendChild(emojiButton)
    expect(isInboxOutsideDismissExempt(emojiButton)).toBe(true)

    const userBarPopover = track(document.createElement("div"))
    userBarPopover.setAttribute("data-slot", "popover-content")
    userBarPopover.setAttribute("data-alook-userbar-popover", "")
    expect(isInboxOutsideDismissExempt(userBarPopover)).toBe(false)

    const toast = track(document.createElement("div"))
    toast.setAttribute("data-sonner-toast", "")
    expect(isInboxOutsideDismissExempt(toast)).toBe(true)

    const touchMenu = track(document.createElement("div"))
    touchMenu.setAttribute("data-message-touch-menu", "")
    const touchMenuItem = document.createElement("button")
    touchMenu.appendChild(touchMenuItem)
    expect(isInboxOutsideDismissExempt(touchMenuItem)).toBe(true)

    const sheet = track(document.createElement("div"))
    sheet.setAttribute("data-slot", "sheet-content")
    const sheetButton = document.createElement("button")
    sheet.appendChild(sheetButton)
    expect(isInboxOutsideDismissExempt(sheetButton)).toBe(true)

    for (const overlaySlot of ["dialog-overlay", "alert-dialog-overlay", "sheet-overlay", "popover-backdrop"]) {
      const overlay = track(document.createElement("div"))
      overlay.setAttribute("data-slot", overlaySlot)
      expect(isInboxOutsideDismissExempt(overlay)).toBe(true)
    }

    const viewport = track(document.createElement("div"))
    viewport.className = "app-safe-overlay-viewport"
    expect(isInboxOutsideDismissExempt(viewport)).toBe(true)

    const channelLink = track(document.createElement("a"))
    channelLink.href = "#channel"
    expect(isInboxOutsideDismissExempt(channelLink)).toBe(false)
  })

  it("dismisses Inbox on outside pointerdown and swallows the paired mousedown and click even after guard cleanup", () => {
    const outsideButton = track(document.createElement("button"))
    const outsideMouseDown = vi.fn()
    const outsideClick = vi.fn()
    outsideButton.addEventListener("mousedown", outsideMouseDown)
    outsideButton.addEventListener("click", outsideClick)

    let cleanup: (() => void) | null = null
    const onDismiss = vi.fn(() => {
      cleanup?.()
      cleanup = null
    })
    cleanup = installInboxOutsideDismissGuard(document, onDismiss)

    const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(pointerDown)
    expect(pointerDown.defaultPrevented).toBe(true)
    expect(onDismiss).toHaveBeenCalledOnce()

    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)
    expect(outsideMouseDown).not.toHaveBeenCalled()

    const click = new MouseEvent("click", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    expect(outsideClick).not.toHaveBeenCalled()

    // Subsequent clicks after dismissal behave normally.
    const nextClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(nextClick)
    expect(nextClick.defaultPrevented).toBe(false)
    expect(outsideClick).toHaveBeenCalledOnce()
  })

  it("swallows slow presses (>400ms) and full touchstart->pointerdown->touchend->click sequences, while releasing after release fallback or a new press", () => {
    vi.useFakeTimers()
    const outsideButton = track(document.createElement("button"))
    const outsideClick = vi.fn()
    const outsideTouchEnd = vi.fn()
    outsideButton.addEventListener("click", outsideClick)
    outsideButton.addEventListener("touchend", outsideTouchEnd)

    // Case 1: slow press (> 500ms hold) still swallows pointerup + click when released.
    let cleanup = installInboxOutsideDismissGuard(document, () => cleanup())
    outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
    vi.advanceTimersByTime(650)
    outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }))
    const slowClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(slowClick)
    expect(slowClick.defaultPrevented).toBe(true)
    expect(outsideClick).not.toHaveBeenCalled()

    // Case 2: full mobile touch sequence (touchstart -> paired touch pointerdown -> touchend -> click) is swallowed end-to-end.
    cleanup = installInboxOutsideDismissGuard(document, () => cleanup())
    const touchStart = new Event("touchstart", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(touchStart)
    expect(touchStart.defaultPrevented).toBe(true)
    const pairedTouchPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    Object.defineProperty(pairedTouchPointerDown, "pointerType", { value: "touch" })
    outsideButton.dispatchEvent(pairedTouchPointerDown)
    expect(pairedTouchPointerDown.defaultPrevented).toBe(true)
    const touchEnd = new Event("touchend", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(touchEnd)
    expect(touchEnd.defaultPrevented).toBe(true)
    expect(outsideTouchEnd).not.toHaveBeenCalled()
    vi.advanceTimersByTime(320) // iOS synthetic click delay after touchend
    const delayedTapClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(delayedTapClick)
    expect(delayedTapClick.defaultPrevented).toBe(true)
    expect(outsideClick).not.toHaveBeenCalled()

    // Case 2b: Chromium touch order (pointerdown[touch] -> paired touchstart -> pointerup -> touchend -> click) is also swallowed end-to-end.
    cleanup = installInboxOutsideDismissGuard(document, () => cleanup())
    const chromiumTouchPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    Object.defineProperty(chromiumTouchPointerDown, "pointerType", { value: "touch" })
    outsideButton.dispatchEvent(chromiumTouchPointerDown)
    expect(chromiumTouchPointerDown.defaultPrevented).toBe(true)
    const pairedTouchStart = new Event("touchstart", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(pairedTouchStart)
    expect(pairedTouchStart.defaultPrevented).toBe(true)
    outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true }))
    const chromiumTapClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(chromiumTapClick)
    expect(chromiumTapClick.defaultPrevented).toBe(true)
    expect(outsideClick).not.toHaveBeenCalled()

    // Case 3: drag cancels click, then user immediately presses again -> second press works immediately.
    cleanup = installInboxOutsideDismissGuard(document, () => cleanup())
    outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
    const secondPress = new Event("pointerdown", { bubbles: true, cancelable: true })
    outsideButton.dispatchEvent(secondPress)
    expect(secondPress.defaultPrevented).toBe(false)
    outsideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(outsideClick).toHaveBeenCalledTimes(1)

    // Case 4: fallback timer releases swallower after pointerup if no click arrives.
    cleanup = installInboxOutsideDismissGuard(document, () => cleanup())
    outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
    vi.advanceTimersByTime(500)
    outsideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(outsideClick).toHaveBeenCalledTimes(2)
  })

  it("also dismisses and swallows direct outside clicks without a preceding pointerdown", () => {
    const outsideButton = track(document.createElement("button"))
    const outsideClick = vi.fn()
    outsideButton.addEventListener("click", outsideClick)

    const onDismiss = vi.fn()
    const cleanup = installInboxOutsideDismissGuard(document, onDismiss)
    try {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true })
      outsideButton.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(onDismiss).toHaveBeenCalledOnce()
      expect(outsideClick).not.toHaveBeenCalled()
    } finally {
      cleanup()
    }
  })

  it("ignores exempt clicks inside Inbox, User Bar buttons, and portaled menus", () => {
    const extension = track(document.createElement("div"))
    extension.dataset.testid = tid.userBarExtension
    const insideButton = document.createElement("button")
    const insideClick = vi.fn()
    insideButton.addEventListener("click", insideClick)
    extension.appendChild(insideButton)

    const onDismiss = vi.fn()
    const cleanup = installInboxOutsideDismissGuard(document, onDismiss)
    try {
      insideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
      insideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
      expect(onDismiss).not.toHaveBeenCalled()
      expect(insideClick).toHaveBeenCalledOnce()
    } finally {
      cleanup()
    }
  })

  it("detects open Inbox child overlays while ignoring the UserBar popover, Inbox descendants, and closed/hidden overlays", () => {
    expect(hasOpenInboxChildOverlay(document)).toBe(false)

    const userBarPopover = track(document.createElement("div"))
    userBarPopover.setAttribute("data-slot", "popover-content")
    userBarPopover.setAttribute("data-alook-userbar-popover", "")
    expect(hasOpenInboxChildOverlay(document)).toBe(false)

    const inboxShell = track(document.createElement("div"))
    inboxShell.setAttribute("data-testid", tid.userBarExtension)
    const nested = document.createElement("div")
    nested.setAttribute("data-slot", "popover-content")
    inboxShell.appendChild(nested)
    expect(hasOpenInboxChildOverlay(document)).toBe(false)

    const closingLightbox = track(document.createElement("div"))
    closingLightbox.setAttribute("data-slot", "dialog-content")
    closingLightbox.setAttribute("data-closed", "")
    expect(hasOpenInboxChildOverlay(document)).toBe(false)

    const hiddenSheet = track(document.createElement("div"))
    hiddenSheet.setAttribute("data-slot", "sheet-content")
    hiddenSheet.setAttribute("hidden", "")
    expect(hasOpenInboxChildOverlay(document)).toBe(false)

    const lightbox = track(document.createElement("div"))
    lightbox.setAttribute("data-slot", "dialog-content")
    expect(hasOpenInboxChildOverlay(document)).toBe(true)
    lightbox.remove()

    const mentionPopup = track(document.createElement("div"))
    mentionPopup.setAttribute("data-slot", "composer-suggestion-popup")
    expect(hasOpenInboxChildOverlay(document)).toBe(true)
    expect(isInboxOutsideDismissExempt(mentionPopup)).toBe(true)
    mentionPopup.remove()

    const selectionQuote = track(document.createElement("div"))
    selectionQuote.setAttribute("data-slot", "message-selection-quote-overlay")
    expect(hasOpenInboxChildOverlay(document)).toBe(true)
    expect(isInboxOutsideDismissExempt(selectionQuote)).toBe(true)
  })

  it("dismisses nested guards strictly LIFO so one outside press closes only the top guard and swallows its paired click", () => {
    const outsideButton = track(document.createElement("button"))
    const outsideClick = vi.fn()
    outsideButton.addEventListener("click", outsideClick)

    let outerCleanup: (() => void) | null = null
    let innerCleanup: (() => void) | null = null
    const onOuterDismiss = vi.fn(() => {
      outerCleanup?.()
      outerCleanup = null
    })
    const onInnerDismiss = vi.fn(() => {
      innerCleanup?.()
      innerCleanup = null
    })

    outerCleanup = installInboxOutsideDismissGuard(document, onOuterDismiss, () => false)
    innerCleanup = installInboxOutsideDismissGuard(document, onInnerDismiss, () => false)

    // First outside press closes ONLY inner guard; paired click must not close outer guard or hit outsideButton.
    outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new Event("pointerup", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(onInnerDismiss).toHaveBeenCalledOnce()
    expect(onOuterDismiss).not.toHaveBeenCalled()
    expect(outsideClick).not.toHaveBeenCalled()

    // Second outside press closes outer guard and swallows its paired click.
    outsideButton.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }))
    outsideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(onOuterDismiss).toHaveBeenCalledOnce()
    expect(outsideClick).not.toHaveBeenCalled()

    // Third click reaches outsideButton normally.
    outsideButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
    expect(outsideClick).toHaveBeenCalledOnce()
  })
})
