import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useCountdownSeconds } from "./use-countdown-seconds"

describe("useCountdownSeconds", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("decrements every second until clearing to null and cancels pending timers on unmount", () => {
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => {
      const [remaining, setRemaining] = useState<number | null>(2)
      useCountdownSeconds(remaining, setRemaining)
      return { remaining, setRemaining }
    })

    expect(result.current.remaining).toBe(2)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current.remaining).toBe(1)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current.remaining).toBeNull()

    act(() => {
      result.current.setRemaining(5)
    })
    expect(result.current.remaining).toBe(5)

    unmount()
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(result.current.remaining).toBe(5)
  })
})
