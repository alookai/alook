import { renderHook, act } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { useScheduleSettleTimer } from "./use-schedule-settle-timer"

describe("useScheduleSettleTimer", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("replaces pending timers and cancels on clear or unmount", () => {
    vi.useFakeTimers()
    const first = vi.fn()
    const second = vi.fn()
    const third = vi.fn()

    const { result, unmount } = renderHook(() => useScheduleSettleTimer())

    act(() => {
      result.current.schedule(first, 100)
      result.current.schedule(second, 100)
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.schedule(third, 100)
      result.current.clear()
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(third).not.toHaveBeenCalled()

    act(() => {
      result.current.schedule(third, 100)
    })
    unmount()
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(third).not.toHaveBeenCalled()
  })
})
