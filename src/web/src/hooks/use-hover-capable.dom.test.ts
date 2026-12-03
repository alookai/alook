import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useHoverCapable } from "./use-hover-capable"

describe("useHoverCapable singleton", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("shares one MediaQueryList listener across consumers and detaches when all unmount", () => {
    let matches = true
    const changeListeners = new Set<() => void>()
    const addEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "change") changeListeners.add(listener)
    })
    const removeEventListener = vi.fn((event: string, listener: () => void) => {
      if (event === "change") changeListeners.delete(listener)
    })
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(() => ({
      get matches() { return matches },
      media: "(hover: hover) and (pointer: fine)",
      onchange: null,
      addEventListener,
      removeEventListener,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    }) as unknown as MediaQueryList)

    const h1 = renderHook(() => useHoverCapable())
    const h2 = renderHook(() => useHoverCapable())
    const h3 = renderHook(() => useHoverCapable())

    expect(h1.result.current).toBe(true)
    expect(h2.result.current).toBe(true)
    expect(h3.result.current).toBe(true)
    expect(addEventListener).toHaveBeenCalledTimes(1)
    expect(changeListeners.size).toBe(1)

    act(() => {
      matches = false
      for (const listener of changeListeners) listener()
    })

    expect(h1.result.current).toBe(false)
    expect(h2.result.current).toBe(false)
    expect(h3.result.current).toBe(false)

    h1.unmount()
    h2.unmount()
    expect(removeEventListener).not.toHaveBeenCalled()

    h3.unmount()
    expect(removeEventListener).toHaveBeenCalledTimes(1)
    expect(changeListeners.size).toBe(0)

    // Subsequent mount attaches cleanly again.
    matches = true
    const h4 = renderHook(() => useHoverCapable())
    expect(h4.result.current).toBe(true)
    expect(addEventListener).toHaveBeenCalledTimes(2)
    expect(matchMedia).toHaveBeenCalled()
    h4.unmount()
    expect(removeEventListener).toHaveBeenCalledTimes(2)
  })
})
