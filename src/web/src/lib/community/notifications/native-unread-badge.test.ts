import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const sharedMocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => false),
  isMobile: vi.fn(() => false),
  tauriInvoke: vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => undefined),
}))

vi.mock("@alook/shared", () => ({
  isDesktop: sharedMocks.isDesktop,
  isMobile: sharedMocks.isMobile,
  tauriInvoke: sharedMocks.tauriInvoke,
}))

import {
  clearNativeUnreadBadge,
  normalizeNativeUnreadBadge,
  syncNativeUnreadBadge,
} from "./native-unread-badge"

type MockWindow = {
  __TAURI__?: {
    core?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
    }
  }
}

function setMockWindow(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  const win: MockWindow = invoke ? { __TAURI__: { core: { invoke } } } : {}
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value: win,
  })
}

describe("native-unread-badge", () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    sharedMocks.isDesktop.mockReset().mockReturnValue(false)
    sharedMocks.isMobile.mockReset().mockReturnValue(false)
    sharedMocks.tauriInvoke.mockReset().mockResolvedValue(undefined)
    setMockWindow(vi.fn(async () => undefined))
  })

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
  })

  it("normalizes non-finite, negative, fractional, and positive counts", () => {
    expect(normalizeNativeUnreadBadge({ count: Number.NaN, hasUnread: false })).toEqual({
      count: 0,
      hasUnread: false,
    })
    expect(normalizeNativeUnreadBadge({ count: -3, hasUnread: true })).toEqual({
      count: 0,
      hasUnread: true,
    })
    expect(normalizeNativeUnreadBadge({ count: 4.9, hasUnread: false })).toEqual({
      count: 4,
      hasUnread: true,
    })
  })

  it("is a no-op on plain web clients", async () => {
    await syncNativeUnreadBadge({ count: 3, hasUnread: true })
    await clearNativeUnreadBadge()
    expect(sharedMocks.tauriInvoke).not.toHaveBeenCalled()
  })

  it("dedupes identical payloads per invoke ref and forces clear on logout", async () => {
    sharedMocks.isDesktop.mockReturnValue(true)

    await syncNativeUnreadBadge({ count: 2, hasUnread: true })
    await syncNativeUnreadBadge({ count: 2, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)
    expect(sharedMocks.tauriInvoke).toHaveBeenLastCalledWith("set_unread_badge", {
      count: 2,
      hasUnread: true,
    })

    await syncNativeUnreadBadge({ count: 0, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(2)
    expect(sharedMocks.tauriInvoke).toHaveBeenLastCalledWith("set_unread_badge", {
      count: 0,
      hasUnread: true,
    })

    await clearNativeUnreadBadge()
    await clearNativeUnreadBadge()
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(4)
    expect(sharedMocks.tauriInvoke).toHaveBeenLastCalledWith("set_unread_badge", {
      count: 0,
      hasUnread: false,
    })
  })

  it("latches unsupported errors per invoke ref for N-1 shell compatibility", async () => {
    sharedMocks.isMobile.mockReturnValue(true)
    sharedMocks.tauriInvoke.mockRejectedValueOnce(new Error("Command set_unread_badge not found"))

    await syncNativeUnreadBadge({ count: 1, hasUnread: true })
    await syncNativeUnreadBadge({ count: 2, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)

    // A new invoke reference (e.g. fresh runtime) retries cleanly.
    setMockWindow(vi.fn(async () => undefined))
    sharedMocks.tauriInvoke.mockResolvedValueOnce(undefined)
    await syncNativeUnreadBadge({ count: 2, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(2)
  })

  it("rolls back dedupe key on transient errors so retries succeed", async () => {
    sharedMocks.isDesktop.mockReturnValue(true)
    sharedMocks.tauriInvoke.mockRejectedValueOnce("temporary_ipc_error")

    await syncNativeUnreadBadge({ count: 5, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)

    sharedMocks.tauriInvoke.mockResolvedValueOnce(undefined)
    await syncNativeUnreadBadge({ count: 5, hasUnread: true })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(2)
  })

  it("falls back cleanly when window.__TAURI__.core.invoke is absent", async () => {
    sharedMocks.isDesktop.mockReturnValue(true)
    setMockWindow(undefined)

    await syncNativeUnreadBadge({ count: 1, hasUnread: true })
    await clearNativeUnreadBadge()
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(2)
  })

  it("serializes in-flight updates strictly in order (3 -> 0) even when prior key was 0", async () => {
    sharedMocks.isDesktop.mockReturnValue(true)
    await syncNativeUnreadBadge({ count: 0, hasUnread: false })
    expect(sharedMocks.tauriInvoke).toHaveBeenCalledTimes(1)

    const applied: Array<{ count: number; hasUnread: boolean }> = []
    let releaseFirst!: () => void
    sharedMocks.tauriInvoke
      .mockImplementationOnce((_cmd, args) => new Promise((resolve) => {
        applied.push(args as { count: number; hasUnread: boolean })
        releaseFirst = () => resolve(undefined)
      }))
      .mockImplementationOnce(async (_cmd, args) => {
        applied.push(args as { count: number; hasUnread: boolean })
      })

    const first = syncNativeUnreadBadge({ count: 3, hasUnread: true })
    const second = syncNativeUnreadBadge({ count: 0, hasUnread: false })

    // Second invoke must wait until the in-flight 3 finishes.
    expect(applied).toEqual([{ count: 3, hasUnread: true }])

    releaseFirst()
    await Promise.all([first, second])

    expect(applied).toEqual([
      { count: 3, hasUnread: true },
      { count: 0, hasUnread: false },
    ])
  })

  it("coalesces intermediate bursts while in-flight and preserves force on logout", async () => {
    sharedMocks.isMobile.mockReturnValue(true)
    const applied: Array<{ count: number; hasUnread: boolean }> = []
    let releaseFirst!: () => void
    sharedMocks.tauriInvoke
      .mockImplementationOnce((_cmd, args) => new Promise((resolve) => {
        applied.push(args as { count: number; hasUnread: boolean })
        releaseFirst = () => resolve(undefined)
      }))
      .mockImplementationOnce(async (_cmd, args) => {
        applied.push(args as { count: number; hasUnread: boolean })
      })

    const p3 = syncNativeUnreadBadge({ count: 3, hasUnread: true })
    const p5 = syncNativeUnreadBadge({ count: 5, hasUnread: true })
    const p7 = syncNativeUnreadBadge({ count: 7, hasUnread: true })
    const pClear = clearNativeUnreadBadge()
    // Non-forced trailing 0 must not strip force=true queued by clearNativeUnreadBadge().
    const pZero = syncNativeUnreadBadge({ count: 0, hasUnread: false })

    expect(applied).toEqual([{ count: 3, hasUnread: true }])

    releaseFirst()
    await Promise.all([p3, p5, p7, pClear, pZero])

    expect(applied).toEqual([
      { count: 3, hasUnread: true },
      { count: 0, hasUnread: false },
    ])
  })

  it("continues draining queued updates after a transient error without stalling", async () => {
    sharedMocks.isDesktop.mockReturnValue(true)
    let rejectFirst!: (err: unknown) => void
    const applied: Array<{ count: number; hasUnread: boolean }> = []
    sharedMocks.tauriInvoke
      .mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectFirst = reject
      }))
      .mockImplementationOnce(async (_cmd, args) => {
        applied.push(args as { count: number; hasUnread: boolean })
      })

    const first = syncNativeUnreadBadge({ count: 4, hasUnread: true })
    const second = syncNativeUnreadBadge({ count: 0, hasUnread: false })

    rejectFirst(new Error("transient_timeout"))
    await Promise.all([first, second])

    expect(applied).toEqual([{ count: 0, hasUnread: false }])
  })
})
