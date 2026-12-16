import { afterEach, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { useReducedMotion } from "./use-reduced-motion"

afterEach(() => vi.unstubAllGlobals())
it("reads the current preference, follows changes, and releases its own listener", () => {
  const media = { matches: true, addEventListener: vi.fn((_event: string, _listener: () => void) => {}), removeEventListener: vi.fn((_event: string, _listener: () => void) => {}) }
  vi.stubGlobal("matchMedia", vi.fn(() => media))
  const hook = renderHook(() => useReducedMotion())
  expect(hook.result.current).toBe(true)
  const [event, sync] = media.addEventListener.mock.calls[0]
  expect(event).toBe("change")
  act(() => { media.matches = false; sync() })
  expect(hook.result.current).toBe(false)
  hook.unmount()
  expect(media.removeEventListener).toHaveBeenCalledExactlyOnceWith("change", sync)
})

it("shares one matchMedia change listener across concurrent hook instances and cleans up on last unmount", () => {
  const media = {
    matches: false,
    addEventListener: vi.fn((_event: string, _listener: () => void) => {}),
    removeEventListener: vi.fn((_event: string, _listener: () => void) => {}),
  }
  vi.stubGlobal("matchMedia", vi.fn(() => media))
  const first = renderHook(() => useReducedMotion())
  const second = renderHook(() => useReducedMotion())
  expect(media.addEventListener).toHaveBeenCalledTimes(1)
  expect(first.result.current).toBe(false)
  expect(second.result.current).toBe(false)
  const [, sync] = media.addEventListener.mock.calls[0]!
  for (const reduced of [true, false]) {
    media.matches = reduced
    first.rerender()
    expect(first.result.current).toBe(reduced)
    expect(second.result.current).toBe(!reduced)
    act(sync)
    expect(second.result.current).toBe(reduced)
  }
  first.unmount()
  expect(media.removeEventListener).not.toHaveBeenCalled()
  second.unmount()
  expect(media.removeEventListener).toHaveBeenCalledExactlyOnceWith("change", sync)
})
