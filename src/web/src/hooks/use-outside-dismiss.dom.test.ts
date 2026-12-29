import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@/test/react-dom-harness"
import { useOutsideDismiss } from "./use-outside-dismiss"

describe("useOutsideDismiss", () => {
  it("ignores Escape during IME composition (keyCode 229) and dismisses on normal Escape", () => {
    const onDismiss = vi.fn()
    let exempt = false
    const { unmount } = renderHook(() =>
      useOutsideDismiss(true, onDismiss, () => false, { escape: true, escapeExempt: () => exempt }),
    )
    try {
      const imeEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      Object.defineProperty(imeEsc, "keyCode", { value: 229 })
      document.dispatchEvent(imeEsc)
      expect(onDismiss).not.toHaveBeenCalled()

      exempt = true
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      expect(onDismiss).not.toHaveBeenCalled()

      exempt = false
      const realEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      document.dispatchEvent(realEsc)
      expect(realEsc.defaultPrevented).toBe(true)
      expect(onDismiss).toHaveBeenCalledWith("escape")
    } finally {
      unmount()
    }
  })
})
