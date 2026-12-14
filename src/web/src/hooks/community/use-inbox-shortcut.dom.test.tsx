import { createElement } from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { useInboxShortcut } from "./use-inbox-shortcut"

function ShortcutHarness({
  enabled,
  onToggle,
}: {
  enabled: boolean
  onToggle: () => void
}) {
  useInboxShortcut(enabled, onToggle)
  return null
}

function dispatchInboxKey(
  target: EventTarget,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "i",
    metaKey: true,
    bubbles: true,
    cancelable: true,
    ...init,
  })
  target.dispatchEvent(event)
  return event
}

describe("useInboxShortcut", () => {
  it("toggles on Cmd+I and Ctrl+I from non-editable targets and prevents default", () => {
    const onToggle = vi.fn()
    const view = render(createElement(ShortcutHarness, { enabled: true, onToggle }))
    const button = document.createElement("button")
    document.body.appendChild(button)

    try {
      const cmdEvent = dispatchInboxKey(button, { key: "i", metaKey: true })
      expect(cmdEvent.defaultPrevented).toBe(true)
      expect(onToggle).toHaveBeenCalledTimes(1)

      const ctrlEvent = dispatchInboxKey(window, { key: "I", metaKey: false, ctrlKey: true })
      expect(ctrlEvent.defaultPrevented).toBe(true)
      expect(onToggle).toHaveBeenCalledTimes(2)
    } finally {
      button.remove()
      view.unmount()
    }
  })

  it("ignores events when disabled, already defaultPrevented, repeated, composing, or using extra modifiers", () => {
    const onToggle = vi.fn()
    const view = render(createElement(ShortcutHarness, { enabled: false, onToggle }))

    dispatchInboxKey(window, { key: "i", metaKey: true })
    expect(onToggle).not.toHaveBeenCalled()

    view.rerender(createElement(ShortcutHarness, { enabled: true, onToggle }))

    const preventFirst = (event: KeyboardEvent) => {
      event.preventDefault()
    }
    window.addEventListener("keydown", preventFirst, true)
    try {
      dispatchInboxKey(window, { key: "i", metaKey: true })
    } finally {
      window.removeEventListener("keydown", preventFirst, true)
    }
    expect(onToggle).not.toHaveBeenCalled()

    const repeatEvent = dispatchInboxKey(window, { key: "i", metaKey: true, repeat: true })
    expect(repeatEvent.defaultPrevented).toBe(false)

    const composingEvent = dispatchInboxKey(window, { key: "i", metaKey: true, isComposing: true })
    expect(composingEvent.defaultPrevented).toBe(false)

    const altEvent = dispatchInboxKey(window, { key: "i", metaKey: true, altKey: true })
    expect(altEvent.defaultPrevented).toBe(false)

    const shiftEvent = dispatchInboxKey(window, { key: "i", metaKey: true, shiftKey: true })
    expect(shiftEvent.defaultPrevented).toBe(false)

    const wrongKeyEvent = dispatchInboxKey(window, { key: "k", metaKey: true })
    expect(wrongKeyEvent.defaultPrevented).toBe(false)

    const bareKeyEvent = dispatchInboxKey(window, { key: "i", metaKey: false, ctrlKey: false })
    expect(bareKeyEvent.defaultPrevented).toBe(false)

    expect(onToggle).not.toHaveBeenCalled()
    view.unmount()
  })

  it("ignores form controls, textbox roles, and all contenteditable variants including nested descendants", () => {
    const onToggle = vi.fn()
    const view = render(createElement(ShortcutHarness, { enabled: true, onToggle }))
    const host = document.createElement("div")
    document.body.appendChild(host)

    try {
      const input = document.createElement("input")
      const textarea = document.createElement("textarea")
      const select = document.createElement("select")
      const roleTextbox = document.createElement("div")
      roleTextbox.setAttribute("role", "textbox")

      const bareEditable = document.createElement("div")
      bareEditable.setAttribute("contenteditable", "")

      const trueEditable = document.createElement("div")
      trueEditable.setAttribute("contenteditable", "true")
      const nestedSpan = document.createElement("span")
      const nestedText = document.createTextNode("draft")
      nestedSpan.appendChild(nestedText)
      trueEditable.appendChild(nestedSpan)

      const uppercaseEditable = document.createElement("div")
      uppercaseEditable.setAttribute("contenteditable", "TRUE")

      const plaintextEditable = document.createElement("div")
      plaintextEditable.setAttribute("contenteditable", "plaintext-only")
      const plaintextChild = document.createElement("span")
      plaintextEditable.appendChild(plaintextChild)

      const jsEditable = document.createElement("div")
      Object.defineProperty(jsEditable, "isContentEditable", { configurable: true, value: true })

      for (const el of [
        input,
        textarea,
        select,
        roleTextbox,
        bareEditable,
        trueEditable,
        uppercaseEditable,
        plaintextEditable,
        jsEditable,
      ]) {
        host.appendChild(el)
      }

      for (const target of [
        input,
        textarea,
        select,
        roleTextbox,
        bareEditable,
        trueEditable,
        nestedSpan,
        nestedText,
        uppercaseEditable,
        plaintextEditable,
        plaintextChild,
        jsEditable,
      ]) {
        const event = dispatchInboxKey(target, { key: "i", metaKey: true })
        expect(event.defaultPrevented).toBe(false)
      }
      expect(onToggle).not.toHaveBeenCalled()

      // Explicitly non-editable islands still allow the Inbox shortcut.
      const nonEditable = document.createElement("div")
      nonEditable.setAttribute("contenteditable", "false")
      const nestedNonEditable = document.createElement("span")
      nestedNonEditable.setAttribute("contenteditable", "FALSE")
      trueEditable.appendChild(nestedNonEditable)
      host.appendChild(nonEditable)

      const allowedRoot = dispatchInboxKey(nonEditable, { key: "i", ctrlKey: true, metaKey: false })
      expect(allowedRoot.defaultPrevented).toBe(true)
      const allowedIsland = dispatchInboxKey(nestedNonEditable, { key: "i", metaKey: true })
      expect(allowedIsland.defaultPrevented).toBe(true)
      expect(onToggle).toHaveBeenCalledTimes(2)
    } finally {
      host.remove()
      view.unmount()
    }
  })
})
