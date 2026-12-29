import { describe, it, expect, vi } from "vitest"
import { isImeConfirming, onEnterSubmit } from "./ime"

describe("isImeConfirming", () => {
  it("is true when a React synthetic event's nativeEvent is composing", () => {
    expect(isImeConfirming({ nativeEvent: { isComposing: true } })).toBe(true)
  })

  it("is true when a native KeyboardEvent is composing", () => {
    expect(isImeConfirming({ isComposing: true })).toBe(true)
  })

  it("is true for WebKit/Safari keyCode 229 and Process key even when isComposing is false", () => {
    expect(isImeConfirming({ key: "Enter", isComposing: false, keyCode: 229 })).toBe(true)
    expect(isImeConfirming({ key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true)
    expect(isImeConfirming({ key: "Process", isComposing: false })).toBe(true)
  })

  it("prefers nativeEvent over the top-level flag", () => {
    expect(isImeConfirming({ isComposing: true, nativeEvent: { isComposing: false } })).toBe(false)
  })

  it("is false when nothing is composing", () => {
    expect(isImeConfirming({ nativeEvent: { isComposing: false } })).toBe(false)
    expect(isImeConfirming({ isComposing: false })).toBe(false)
    expect(isImeConfirming({})).toBe(false)
  })
})

describe("onEnterSubmit", () => {
  const key = (over: Record<string, unknown>) => ({
    key: "Enter",
    preventDefault: vi.fn(),
    ...over,
  })

  it("does NOT call fn while confirming an IME candidate", () => {
    const fn = vi.fn()
    onEnterSubmit(fn)(key({ nativeEvent: { isComposing: true } }))
    expect(fn).not.toHaveBeenCalled()
  })

  it("does NOT call fn or onEscape when WebKit reports keyCode 229 or Process key", () => {
    const fn = vi.fn()
    const onEscape = vi.fn()
    onEnterSubmit(fn, { onEscape })(key({ nativeEvent: { isComposing: false, keyCode: 229 } }))
    onEnterSubmit(fn, { onEscape })(key({ key: "Escape", nativeEvent: { isComposing: false, keyCode: 229 } }))
    onEnterSubmit(fn, { onEscape })(key({ key: "Process", nativeEvent: { isComposing: false } }))
    expect(fn).not.toHaveBeenCalled()
    expect(onEscape).not.toHaveBeenCalled()
  })

  it("calls fn on a clean Enter and prevents default", () => {
    const fn = vi.fn()
    const e = key({ nativeEvent: { isComposing: false } })
    onEnterSubmit(fn)(e)
    expect(fn).toHaveBeenCalledOnce()
    expect(e.preventDefault).toHaveBeenCalled()
  })

  it("calls onEscape on Escape and prevents default", () => {
    const fn = vi.fn()
    const onEscape = vi.fn()
    const e = key({ key: "Escape" })
    onEnterSubmit(fn, { onEscape })(e)
    expect(onEscape).toHaveBeenCalledOnce()
    expect(fn).not.toHaveBeenCalled()
    expect(e.preventDefault).toHaveBeenCalled()
  })

  it("Escape without onEscape does NOT prevent default and fires no callback", () => {
    const fn = vi.fn()
    const e = key({ key: "Escape" })
    onEnterSubmit(fn)(e)
    expect(fn).not.toHaveBeenCalled()
    expect(e.preventDefault).not.toHaveBeenCalled()
  })

  it("ignores Shift+Enter by default but honors allowShift", () => {
    const fn = vi.fn()
    onEnterSubmit(fn)(key({ shiftKey: true }))
    expect(fn).not.toHaveBeenCalled()

    const fn2 = vi.fn()
    onEnterSubmit(fn2, { allowShift: true })(key({ shiftKey: true }))
    expect(fn2).toHaveBeenCalledOnce()
  })
})
