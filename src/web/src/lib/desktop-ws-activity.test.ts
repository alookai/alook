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
}))
vi.mock("@alook/shared/mode", () => ({
  isDesktop: () => mockMode.isDesktop(),
  isMobile: () => mockMode.isMobile(),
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
})
