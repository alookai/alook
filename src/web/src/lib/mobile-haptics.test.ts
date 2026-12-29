import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const modeMocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  isMobile: vi.fn(() => false),
}))

vi.mock("@alook/shared/mode", () => ({
  isTauri: modeMocks.isTauri,
  isMobile: modeMocks.isMobile,
}))

import {
  triggerMobileHaptic,
  triggerMobileHapticOrVibrate,
} from "./mobile-haptics"

type MockInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

function setMockWindow(invoke?: MockInvoke) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: invoke ? { __TAURI__: { core: { invoke } } } : {},
  })
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
}

describe("mobile-haptics", () => {
  const originalWindow = globalThis.window
  const originalNavigator = globalThis.navigator

  beforeEach(() => {
    modeMocks.isTauri.mockReset().mockReturnValue(false)
    modeMocks.isMobile.mockReset().mockReturnValue(false)
    setMockWindow(vi.fn(async () => undefined))
  })

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: originalNavigator,
    })
  })

  it("is a no-op on plain web, desktop Tauri, SSR, and missing invoke", () => {
    const invoke = vi.fn(async () => undefined)
    setMockWindow(invoke)

    // Plain web
    triggerMobileHaptic("light")
    // Desktop Tauri
    modeMocks.isTauri.mockReturnValue(true)
    triggerMobileHaptic("medium")
    // Non-Tauri mobile web
    modeMocks.isTauri.mockReturnValue(false)
    modeMocks.isMobile.mockReturnValue(true)
    triggerMobileHaptic("selection")
    expect(invoke).not.toHaveBeenCalled()

    // Missing invoke on mobile Tauri
    modeMocks.isTauri.mockReturnValue(true)
    setMockWindow(undefined)
    triggerMobileHaptic("success")

    // SSR (window === undefined)
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    triggerMobileHaptic("error")
  })

  it("invokes trigger_mobile_haptic on mobile Tauri and latches unsupported errors per invoke ref", async () => {
    modeMocks.isTauri.mockReturnValue(true)
    modeMocks.isMobile.mockReturnValue(true)

    const invoke = vi.fn<MockInvoke>(async () => undefined)
    setMockWindow(invoke)

    triggerMobileHaptic("light")
    triggerMobileHaptic("success")
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke).toHaveBeenNthCalledWith(1, "trigger_mobile_haptic", { style: "light" })
    expect(invoke).toHaveBeenNthCalledWith(2, "trigger_mobile_haptic", { style: "success" })

    // N-1 shell returning command not found latches unsupported for this invoke ref.
    const oldShellInvoke = vi
      .fn<MockInvoke>()
      .mockRejectedValueOnce(new Error("Command trigger_mobile_haptic not found"))
    setMockWindow(oldShellInvoke)
    triggerMobileHaptic("warning")
    await flushMicrotasks()
    triggerMobileHaptic("error")
    expect(oldShellInvoke).toHaveBeenCalledTimes(1)

    // A fresh invoke ref retries cleanly.
    const freshInvoke = vi.fn<MockInvoke>(async () => undefined)
    setMockWindow(freshInvoke)
    triggerMobileHaptic("medium")
    expect(freshInvoke).toHaveBeenCalledTimes(1)
  })

  it("handles transient string, non-error, and synchronous errors without latching permanent unsupported", async () => {
    modeMocks.isTauri.mockReturnValue(true)
    modeMocks.isMobile.mockReturnValue(true)

    const invoke = vi.fn<MockInvoke>()
      .mockRejectedValueOnce("temporary_failure")
      .mockRejectedValueOnce({ code: 500 })
      .mockImplementationOnce(() => {
        throw new Error("Command trigger_mobile_haptic not allowed")
      })
    setMockWindow(invoke)

    triggerMobileHaptic("light")
    await flushMicrotasks()
    triggerMobileHaptic("selection")
    await flushMicrotasks()
    // Sync unsupported error latches unsupported.
    triggerMobileHaptic("error")
    triggerMobileHaptic("success")
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it("uses native haptics on mobile Tauri and falls back to navigator.vibrate on mobile web", () => {
    const invoke = vi.fn<MockInvoke>(async () => undefined)
    const vibrate = vi.fn()
    setMockWindow(invoke)
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { vibrate },
    })

    // Non-Tauri mobile web -> navigator.vibrate
    modeMocks.isTauri.mockReturnValue(false)
    modeMocks.isMobile.mockReturnValue(true)
    triggerMobileHapticOrVibrate("light", 10)
    expect(vibrate).toHaveBeenCalledWith(10)
    expect(invoke).not.toHaveBeenCalled()

    // Mobile Tauri -> native haptic, no navigator.vibrate
    modeMocks.isTauri.mockReturnValue(true)
    triggerMobileHapticOrVibrate("medium", 10)
    expect(invoke).toHaveBeenCalledWith("trigger_mobile_haptic", { style: "medium" })
    expect(vibrate).toHaveBeenCalledTimes(1)
  })
})
