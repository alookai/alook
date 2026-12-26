import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  createDesktopWsActivityReporter,
  DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS,
  DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS,
  resolveUserWsClientKind,
} from "./desktop-ws-activity"

const mockMode = vi.hoisted(() => ({
  isDesktop: vi.fn(() => false),
  isMobile: vi.fn(() => false),
  tauriInvoke: vi.fn(async (..._args: unknown[]): Promise<unknown> => {
    throw new Error("tauriInvoke called outside of Tauri context")
  }),
}))
vi.mock("@alook/shared/mode", () => ({
  isDesktop: () => mockMode.isDesktop(),
  isMobile: () => mockMode.isMobile(),
  tauriInvoke: (...args: unknown[]) => mockMode.tauriInvoke(...args),
}))

class MockTarget {
  listeners = new Map<string, Set<() => void>>()
  addEventListener = vi.fn((type: string, listener: () => void) => {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  })
  removeEventListener = vi.fn((type: string, listener: () => void) => {
    this.listeners.get(type)?.delete(listener)
  })
  dispatch(type: string) {
    for (const listener of this.listeners.get(type) ?? []) listener()
  }
  listenerCount(): number {
    let total = 0
    for (const set of this.listeners.values()) total += set.size
    return total
  }
}

describe("desktop-ws-activity", () => {
  let mockWindow: MockTarget

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-05-01T12:00:00Z"))
    mockMode.isDesktop.mockReturnValue(false)
    mockMode.isMobile.mockReturnValue(false)
    mockMode.tauriInvoke.mockReset()
    mockMode.tauriInvoke.mockRejectedValue(new Error("tauriInvoke called outside of Tauri context"))
    mockWindow = new MockTarget()
    vi.stubGlobal("window", mockWindow)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("resolves clientKind for desktop, mobile, and web runtimes", () => {
    expect(resolveUserWsClientKind()).toBe("web")
    mockMode.isDesktop.mockReturnValue(true)
    expect(resolveUserWsClientKind()).toBe("desktop")
    mockMode.isDesktop.mockReturnValue(false)
    mockMode.isMobile.mockReturnValue(true)
    expect(resolveUserWsClientKind()).toBe("mobile")
  })

  it.each(["web", "mobile"] as const)("attaches zero listeners and zero timers for %s clients", (clientKind) => {
    const send = vi.fn()
    const reporter = createDesktopWsActivityReporter({
      clientKind,
      getAuthenticatedSocket: () => ({ send }),
    })

    reporter.onAuthenticated()
    reporter.setBackground(true)
    reporter.setBackground(false)
    vi.advanceTimersByTime(DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS * 2)
    reporter.dispose()

    expect(send).not.toHaveBeenCalled()
    expect(mockWindow.addEventListener).not.toHaveBeenCalled()
  })

  it("reports active on auth.ok, throttles refreshes at 60s without timer churn, and sends inactive after 120s idle", () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
    })

    reporter.onAuthenticated()
    expect(sent).toEqual([{ type: "client.activity", active: true }])
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(DESKTOP_ACTIVITY_REFRESH_THROTTLE_MS - 1_000)
    mockWindow.dispatch("pointerdown")
    mockWindow.dispatch("wheel")
    mockWindow.dispatch("wheel")
    expect(sent).toHaveLength(1)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1_000)
    mockWindow.dispatch("keydown")
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: true },
    ])
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS - 1)
    expect(sent).toHaveLength(2)

    vi.advanceTimersByTime(1)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    mockWindow.dispatch("wheel")
    expect(sent).toHaveLength(4)
    expect(sent[3]).toEqual({ type: "client.activity", active: true })

    reporter.dispose()
    expect(mockWindow.listenerCount()).toBe(0)
  })

  it("does not re-arm active on reconnect after idle timeout, and preserves remaining idle window on mid-window reconnect", () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
    })

    reporter.onAuthenticated()
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    vi.advanceTimersByTime(70_000)
    reporter.onSocketClosed()
    reporter.onAuthenticated()
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: true },
    ])

    vi.advanceTimersByTime(49_999)
    expect(sent).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    vi.advanceTimersByTime(5_000)
    reporter.onSocketClosed()
    reporter.onAuthenticated()
    expect(sent).toHaveLength(3)

    mockWindow.dispatch("pointerdown")
    expect(sent).toHaveLength(4)
    expect(sent[3]).toEqual({ type: "client.activity", active: true })

    reporter.dispose()
  })

  it("reports inactive on setBackground(true) and pagehide, ignores interactions while backgrounded, and resumes on setBackground(false)", () => {
    const sent: Array<{ type: string; active: boolean }> = []
    let socket: { send: (raw: string) => void } | null = {
      send: vi.fn((raw: string) => sent.push(JSON.parse(raw))),
    }
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      initialBackground: true,
      getAuthenticatedSocket: () => socket,
    })

    reporter.onAuthenticated()
    expect(sent).toEqual([])

    reporter.setBackground(false)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    reporter.setBackground(true)
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: false })

    mockWindow.dispatch("pointerdown")
    expect(sent).toHaveLength(2)

    reporter.setBackground(false)
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: true })

    mockWindow.dispatch("pagehide")
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: false })

    reporter.onAuthenticated()
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: true })

    socket = null
    reporter.onSocketClosed()
    vi.advanceTimersByTime(DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS * 2)
    expect(sent).toHaveLength(5)

    reporter.dispose()
  })

  it("keeps desktop active across 5 minutes in background while OS idle stays active and refreshes every 60s", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    const readOsIdleSnapshot = vi.fn(async () => ({ idleSeconds: 5, locked: false }))
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      initialBackground: true,
      getAuthenticatedSocket: () => ws,
      readOsIdleSnapshot,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(sent).toHaveLength(6)
    expect(sent.every((frame) => frame.active)).toBe(true)

    reporter.dispose()
    const callsAfterDispose = readOsIdleSnapshot.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(readOsIdleSnapshot.mock.calls.length).toBe(callsAfterDispose)
  })

  it("immediately sends inactive when OS screen locks even with idleSeconds = 0 and stays inactive on reconnect", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    let snapshot = { idleSeconds: 2, locked: false }
    const readOsIdleSnapshot = vi.fn(async () => snapshot)
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
      readOsIdleSnapshot,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    snapshot = { idleSeconds: 0, locked: true }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    reporter.onSocketClosed()
    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toHaveLength(2)

    snapshot = { idleSeconds: 1, locked: false }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
      { type: "client.activity", active: true },
    ])

    reporter.dispose()
  })

  it("sends inactive when OS idle reaches 120s and does not re-arm active on reconnect while still idle", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    let snapshot = { idleSeconds: 0, locked: false }
    const readOsIdleSnapshot = vi.fn(async () => snapshot)
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
      readOsIdleSnapshot,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    snapshot = { idleSeconds: 120, locked: false }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    snapshot = { idleSeconds: 150, locked: false }
    reporter.onSocketClosed()
    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toHaveLength(2)

    snapshot = { idleSeconds: 3, locked: false }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual({ type: "client.activity", active: true })

    reporter.dispose()
  })

  it("latches unsupported with zero retries when invoke rejects (older desktop) and falls back to DOM activity", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    const readOsIdleSnapshot = vi.fn(async () => {
      throw new Error("command desktop_system_idle_snapshot not found")
    })
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
      readOsIdleSnapshot,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(readOsIdleSnapshot).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    reporter.setBackground(true)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    reporter.setBackground(false)
    expect(sent).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS)
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: false })
    expect(readOsIdleSnapshot).toHaveBeenCalledTimes(1)

    reporter.onSocketClosed()
    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(readOsIdleSnapshot).toHaveBeenCalledTimes(1)

    reporter.dispose()
  })

  it("latches unsupported on Linux null snapshot and falls back seamlessly to DOM activity", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    const readOsIdleSnapshot = vi.fn(async () => ({ idleSeconds: null, locked: false }))
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
      readOsIdleSnapshot,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(readOsIdleSnapshot).toHaveBeenCalledTimes(1)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    reporter.setBackground(true)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: false },
    ])

    reporter.setBackground(false)
    await vi.advanceTimersByTimeAsync(DESKTOP_ACTIVITY_IDLE_TIMEOUT_MS)
    expect(sent.at(-1)).toEqual({ type: "client.activity", active: false })
    expect(readOsIdleSnapshot).toHaveBeenCalledTimes(1)

    reporter.dispose()
  })

  it("uses tauriInvoke desktop_system_idle_snapshot by default and stays active across foreground-to-background switch", async () => {
    const sent: Array<{ type: string; active: boolean }> = []
    const ws = { send: vi.fn((raw: string) => sent.push(JSON.parse(raw))) }
    mockMode.tauriInvoke.mockResolvedValue({ idleSeconds: 4, locked: false })
    const reporter = createDesktopWsActivityReporter({
      clientKind: "desktop",
      getAuthenticatedSocket: () => ws,
    })

    reporter.onAuthenticated()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockMode.tauriInvoke).toHaveBeenCalledWith("desktop_system_idle_snapshot")
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    reporter.setBackground(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([{ type: "client.activity", active: true }])

    await vi.advanceTimersByTimeAsync(60_000)
    expect(sent).toEqual([
      { type: "client.activity", active: true },
      { type: "client.activity", active: true },
    ])

    reporter.dispose()
  })
})
