import { describe, expect, it, vi } from "vitest"
import { isImeConfirming, onEnterSubmit } from "./ime"

describe("IME keydown SSOT (lib/ime)", () => {
  it("detects isComposing, nativeEvent.isComposing, Process key, and legacy keyCode 229", () => {
    expect(isImeConfirming({ isComposing: false, key: "Enter", keyCode: 13 })).toBe(false)
    expect(isImeConfirming({ isComposing: true })).toBe(true)
    expect(isImeConfirming({ nativeEvent: { isComposing: true } })).toBe(true)
    expect(isImeConfirming({ isComposing: false, key: "Process" })).toBe(true)
    expect(isImeConfirming({ isComposing: false, key: "Enter", keyCode: 229 })).toBe(true)
    expect(isImeConfirming({ isComposing: false, nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true)
  })

  it("blocks Enter and Escape callbacks during IME confirmation and fires outside IME", () => {
    const submit = vi.fn()
    const onEscape = vi.fn()
    const handler = onEnterSubmit(submit, { onEscape })

    const imeEnter = { key: "Enter", isComposing: false, keyCode: 229, preventDefault: vi.fn() }
    const imeEsc = { key: "Escape", isComposing: false, keyCode: 229, preventDefault: vi.fn() }
    handler(imeEnter)
    handler(imeEsc)
    expect(submit).not.toHaveBeenCalled()
    expect(onEscape).not.toHaveBeenCalled()
    expect(imeEnter.preventDefault).not.toHaveBeenCalled()
    expect(imeEsc.preventDefault).not.toHaveBeenCalled()

    const realEnter = { key: "Enter", isComposing: false, keyCode: 13, preventDefault: vi.fn() }
    handler(realEnter)
    expect(submit).toHaveBeenCalledOnce()
    expect(realEnter.preventDefault).toHaveBeenCalledOnce()

    const realEsc = { key: "Escape", isComposing: false, keyCode: 27, preventDefault: vi.fn() }
    handler(realEsc)
    expect(onEscape).toHaveBeenCalledOnce()
    expect(realEsc.preventDefault).toHaveBeenCalledOnce()
  })
})
