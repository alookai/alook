import { afterEach, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useBreakpoint } from "./use-mobile"

afterEach(() => vi.unstubAllGlobals())

it("delivers both breakpoint changes to a second subscriber after an early snapshot read", () => {
  const media = {
    matches: false,
    addEventListener: vi.fn((_event: string, _listener: () => void) => {}),
    removeEventListener: vi.fn((_event: string, _listener: () => void) => {}),
  }
  vi.stubGlobal("matchMedia", vi.fn(() => media))
  const first = renderHook(() => useBreakpoint())
  const second = renderHook(() => useBreakpoint())
  expect(media.addEventListener).toHaveBeenCalledTimes(1)
  const [, sync] = media.addEventListener.mock.calls[0]!
  for (const mobile of [true, false]) {
    media.matches = mobile
    first.rerender()
    expect(first.result.current).toBe(mobile ? "mobile" : "desktop")
    expect(second.result.current).toBe(mobile ? "desktop" : "mobile")
    act(sync)
    expect(second.result.current).toBe(first.result.current)
  }
  first.unmount()
  expect(media.removeEventListener).not.toHaveBeenCalled()
  second.unmount()
  expect(media.removeEventListener).toHaveBeenCalledExactlyOnceWith("change", sync)
})
