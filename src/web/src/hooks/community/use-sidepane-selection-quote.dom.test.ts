import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { registerSlotComposer } from "@/lib/community/messages/slot-composer"
import { useSidepaneSelectionQuote } from "./use-sidepane-selection-quote"

function selectNodeText(textNode: Text, start: number, end: number) {
  const range = document.createRange()
  range.setStart(textNode, start)
  range.setEnd(textNode, end)
  const rect = { top: 120, left: 100, right: 260, bottom: 140, width: 160, height: 20 }
  range.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, toJSON: () => rect })
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

describe("useSidepaneSelectionQuote IME and selection guards", () => {
  afterEach(() => {
    window.getSelection()?.removeAllRanges()
    vi.restoreAllMocks()
    document.body.innerHTML = ""
  })

  it("ignores IME-composing Escape in capture phase and short-circuits collapsed selections", () => {
    const container = document.createElement("div")
    const body = document.createElement("div")
    body.setAttribute("data-sidepane-quote-body", "markdown")
    body.textContent = "Sidepane quotable content"
    container.appendChild(body)
    document.body.appendChild(container)

    const unregister = registerSlotComposer("slot-ime", {
      channelId: "ch-1",
      insertQuote: vi.fn(() => true),
    })

    const containerRef = { current: container }
    const quoteSource = {
      messageId: "m-1",
      channelId: "ch-1",
      messageSeq: 1,
      sourceRef: "/Alook#5620/general#1",
      authorName: "Alli",
    }

    const { result, unmount } = renderHook(() =>
      useSidepaneSelectionQuote({
        containerRef,
        active: true,
        slotId: "slot-ime",
        quoteSource,
        hoverCapable: true,
      }),
    )

    try {
      const textNode = body.firstChild as Text
      act(() => {
        selectNodeText(textNode, 0, 17)
        document.dispatchEvent(new Event("selectionchange"))
      })
      expect(result.current.selectionQuote).not.toBeNull()

      const bubbleSpy = vi.fn()
      document.addEventListener("keydown", bubbleSpy)

      // IME-composing Escape (isComposing, keyCode 229, Process) must not dismiss or swallow Escape.
      const composingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      Object.defineProperty(composingEsc, "isComposing", { value: true })
      act(() => { document.dispatchEvent(composingEsc) })
      expect(composingEsc.defaultPrevented).toBe(false)
      expect(result.current.selectionQuote).not.toBeNull()

      const keyCode229Esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      Object.defineProperty(keyCode229Esc, "keyCode", { value: 229 })
      act(() => { document.dispatchEvent(keyCode229Esc) })
      expect(keyCode229Esc.defaultPrevented).toBe(false)
      expect(result.current.selectionQuote).not.toBeNull()

      const processKey = new KeyboardEvent("keydown", { key: "Process", bubbles: true, cancelable: true })
      act(() => { document.dispatchEvent(processKey) })
      expect(processKey.defaultPrevented).toBe(false)
      expect(result.current.selectionQuote).not.toBeNull()
      expect(bubbleSpy).toHaveBeenCalledTimes(3)

      // Real non-composing Escape dismisses the pill and stops propagation before parent pane closes.
      const realEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      act(() => { document.dispatchEvent(realEsc) })
      expect(realEsc.defaultPrevented).toBe(true)
      expect(bubbleSpy).toHaveBeenCalledTimes(3)
      expect(result.current.selectionQuote).toBeNull()
      document.removeEventListener("keydown", bubbleSpy)

      // Collapsed caret selectionchange short-circuits before container.contains DOM walk.
      const containsSpy = vi.spyOn(container, "contains")
      act(() => {
        selectNodeText(textNode, 3, 3)
        document.dispatchEvent(new Event("selectionchange"))
      })
      expect(containsSpy).not.toHaveBeenCalled()
    } finally {
      unmount()
      unregister()
    }
  })
})
