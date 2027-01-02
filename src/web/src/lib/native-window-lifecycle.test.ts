import { afterEach, describe, expect, it, vi } from "vitest"
import { listenNativeWindowLifecycle } from "./native-window-lifecycle"

type FakeChannel = { onmessage: (payload?: unknown) => void }

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function installMobileTauri(invoke: ReturnType<typeof vi.fn>) {
  const channels: FakeChannel[] = []
  class Channel implements FakeChannel {
    onmessage: (payload?: unknown) => void = () => undefined
    constructor() { channels.push(this) }
  }
  vi.stubGlobal("window", {
    __TAURI__: { core: { Channel, invoke } },
    __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
  })
  return { channels, invoke }
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe("native window lifecycle", () => {
  it("stays silent on Web without invoking commands, and subscribes on Desktop Tauri too", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const invoke = vi.fn(async (command: string) => (
      command === "window_lifecycle_listen" ? { registrationId: 11, suspended: false } : undefined
    ))
    const handlers = { resumed: vi.fn(), suspended: vi.fn() }

    vi.stubGlobal("window", {})
    listenNativeWindowLifecycle(handlers)()
    expect(invoke).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()

    const channels: FakeChannel[] = []
    class Channel implements FakeChannel {
      onmessage: (payload?: unknown) => void = () => undefined
      constructor() { channels.push(this) }
    }
    vi.stubGlobal("window", {
      __TAURI__: { core: { Channel, invoke } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "desktop" },
    })
    const dispose = listenNativeWindowLifecycle(handlers)
    await flush()
    expect(invoke).toHaveBeenCalledWith("window_lifecycle_listen", { channel: channels[0] })
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("resumed")
    expect(handlers.suspended).toHaveBeenCalledOnce()
    expect(handlers.resumed).toHaveBeenCalledOnce()
    dispose()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 11 })
    expect(warn).not.toHaveBeenCalled()
  })

  it("returns a usable cleanup when the native Channel bridge is unavailable or throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const handlers = { resumed: vi.fn(), suspended: vi.fn() }
    vi.stubGlobal("window", {
      __TAURI__: { core: { get Channel() { throw new Error("bridge unavailable") } } },
      __ALOOK_NATIVE_RUNTIME__: { formFactor: "mobile" },
    })
    const dispose = listenNativeWindowLifecycle(handlers)
    expect(() => { dispose(); dispose() }).not.toThrow()
    expect(warn).toHaveBeenCalledExactlyOnceWith("[ws] native lifecycle bridge unavailable")
    expect(handlers.resumed).not.toHaveBeenCalled()
    expect(handlers.suspended).not.toHaveBeenCalled()
  })

  it("delivers initial suspended snapshot immediately and shares one channel across concurrent subscribers", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "window_lifecycle_listen") return { registrationId: 7, suspended: true }
      return undefined
    })
    const { channels } = installMobileTauri(invoke)
    const first = { resumed: vi.fn(), suspended: vi.fn() }
    const second = { resumed: vi.fn(), suspended: vi.fn() }

    const disposeFirst = listenNativeWindowLifecycle(first)
    await flush()
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(invoke).toHaveBeenCalledWith("window_lifecycle_listen", { channel: channels[0] })
    expect(first.suspended).toHaveBeenCalledOnce()

    // Second subscriber joins while already suspended: receives snapshot immediately without re-listening.
    const disposeSecond = listenNativeWindowLifecycle(second)
    expect(invoke).toHaveBeenCalledTimes(1)
    expect(second.suspended).toHaveBeenCalledOnce()

    channels[0]!.onmessage("resumed")
    expect(first.resumed).toHaveBeenCalledOnce()
    expect(second.resumed).toHaveBeenCalledOnce()

    // Disposing first keeps channel alive for second.
    disposeFirst()
    expect(invoke).toHaveBeenCalledTimes(1)
    channels[0]!.onmessage("suspended")
    expect(first.suspended).toHaveBeenCalledOnce()
    expect(second.suspended).toHaveBeenCalledTimes(2)

    // Disposing last unregisters the Rust listener once.
    disposeSecond()
    disposeSecond()
    expect(invoke).toHaveBeenCalledTimes(2)
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 7 })
  })

  it("buffers early events while connecting and delivers only the latest state once registered", async () => {
    let resolveListen!: (value: { registrationId: number; suspended: boolean }) => void
    const invoke = vi.fn((command: string) => {
      if (command === "window_lifecycle_listen") {
        return new Promise<{ registrationId: number; suspended: boolean }>((resolve) => {
          resolveListen = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const { channels } = installMobileTauri(invoke)
    const handlers = { resumed: vi.fn(), suspended: vi.fn() }

    const dispose = listenNativeWindowLifecycle(handlers)
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("resumed")
    expect(handlers.suspended).not.toHaveBeenCalled()
    expect(handlers.resumed).not.toHaveBeenCalled()

    resolveListen({ registrationId: 3, suspended: true })
    await flush()
    expect(handlers.resumed).toHaveBeenCalledOnce()
    expect(handlers.suspended).not.toHaveBeenCalled()

    channels[0]!.onmessage("suspended")
    expect(handlers.suspended).toHaveBeenCalledOnce()
    dispose()
    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 3 })
  })

  it("releases a late registration immediately if disposed before listen resolves", async () => {
    let resolveListen!: (value: { registrationId: number; suspended: boolean }) => void
    const invoke = vi.fn((command: string) => {
      if (command === "window_lifecycle_listen") {
        return new Promise<{ registrationId: number; suspended: boolean }>((resolve) => {
          resolveListen = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const { channels } = installMobileTauri(invoke)
    const handlers = { resumed: vi.fn(), suspended: vi.fn() }

    const dispose = listenNativeWindowLifecycle(handlers)
    dispose()
    resolveListen({ registrationId: 9, suspended: true })
    await flush()

    expect(invoke).toHaveBeenLastCalledWith("window_lifecycle_unlisten", { registrationId: 9 })
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("resumed")
    expect(handlers.suspended).not.toHaveBeenCalled()
    expect(handlers.resumed).not.toHaveBeenCalled()
  })

  it("isolates throwing callbacks and failed unlisten without breaking siblings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const invoke = vi.fn(async (command: string) => {
      if (command === "window_lifecycle_listen") return { registrationId: 4, suspended: false }
      throw new Error("cleanup failed")
    })
    const { channels } = installMobileTauri(invoke)
    const throwing = { resumed: vi.fn(() => { throw new Error("boom") }), suspended: vi.fn() }
    const healthy = { resumed: vi.fn(), suspended: vi.fn() }

    const disposeThrowing = listenNativeWindowLifecycle(throwing)
    const disposeHealthy = listenNativeWindowLifecycle(healthy)
    await flush()

    expect(() => channels[0]!.onmessage("resumed")).not.toThrow()
    expect(throwing.resumed).toHaveBeenCalledOnce()
    expect(healthy.resumed).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith("[ws] native lifecycle callback failed", { event: "resumed" })

    disposeThrowing()
    disposeHealthy()
    await flush()
    expect(warn).toHaveBeenCalledWith("[ws] native lifecycle cleanup failed")
  })

  it("retires cleanly on failed native listen registration without unhandled rejections", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const invoke = vi.fn().mockRejectedValue(new Error("untrusted_caller"))
    const { channels } = installMobileTauri(invoke)
    const handlers = { resumed: vi.fn(), suspended: vi.fn() }

    const dispose = listenNativeWindowLifecycle(handlers)
    await flush()

    channels[0]!.onmessage("suspended")
    dispose()
    expect(warn).toHaveBeenCalledExactlyOnceWith("[ws] native lifecycle listener unavailable")
    expect(handlers.suspended).not.toHaveBeenCalled()
    expect(handlers.resumed).not.toHaveBeenCalled()
  })

  it("delivers stateless network_changed impulses without mutating suspended state or pending transitions", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    let resolveListen!: (value: { registrationId: number; suspended: boolean }) => void
    const invoke = vi.fn((command: string) => {
      if (command === "window_lifecycle_listen") {
        return new Promise<{ registrationId: number; suspended: boolean }>((resolve) => {
          resolveListen = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const { channels } = installMobileTauri(invoke)
    const withNet = { resumed: vi.fn(), suspended: vi.fn(), networkChanged: vi.fn() }
    const withoutNet = { resumed: vi.fn(), suspended: vi.fn() }
    const throwingNet = {
      resumed: vi.fn(),
      suspended: vi.fn(),
      networkChanged: vi.fn(() => { throw new Error("net boom") }),
    }

    const disposeFirst = listenNativeWindowLifecycle(withNet)
    const disposeSecond = listenNativeWindowLifecycle(withoutNet)
    const disposeThird = listenNativeWindowLifecycle(throwingNet)

    // While connecting, network_changed must NOT overwrite a queued suspended transition.
    channels[0]!.onmessage("suspended")
    channels[0]!.onmessage("network_changed")
    resolveListen({ registrationId: 12, suspended: false })
    await flush()
    expect(withNet.suspended).toHaveBeenCalledOnce()
    expect(withNet.networkChanged).not.toHaveBeenCalled()

    // While connected, network_changed fires only networkChanged callbacks, isolates errors,
    // and leaves hub.suspended intact for later subscribers.
    channels[0]!.onmessage("network_changed")
    expect(withNet.networkChanged).toHaveBeenCalledOnce()
    expect(throwingNet.networkChanged).toHaveBeenCalledOnce()
    expect(withNet.resumed).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith("[ws] native lifecycle callback failed", { event: "network_changed" })

    const lateJoiner = { resumed: vi.fn(), suspended: vi.fn(), networkChanged: vi.fn() }
    const disposeLate = listenNativeWindowLifecycle(lateJoiner)
    expect(lateJoiner.suspended).toHaveBeenCalledOnce()
    expect(lateJoiner.networkChanged).not.toHaveBeenCalled()

    disposeFirst()
    disposeSecond()
    disposeThird()
    disposeLate()
  })

  it("queues network_changed arriving while connecting and delivers after resumed once active", async () => {
    let resolveListen!: (value: { registrationId: number; suspended: boolean }) => void
    const invoke = vi.fn((command: string) => {
      if (command === "window_lifecycle_listen") {
        return new Promise<{ registrationId: number; suspended: boolean }>((resolve) => {
          resolveListen = resolve
        })
      }
      return Promise.resolve(undefined)
    })
    const { channels } = installMobileTauri(invoke)
    const order: string[] = []
    const dispose = listenNativeWindowLifecycle({
      resumed: () => order.push("resumed"),
      suspended: () => order.push("suspended"),
      networkChanged: () => order.push("network_changed"),
    })

    channels[0]!.onmessage("resumed")
    channels[0]!.onmessage("network_changed")
    expect(order).toEqual([])

    resolveListen({ registrationId: 19, suspended: true })
    await flush()
    expect(order).toEqual(["resumed", "network_changed"])

    dispose()
  })
})
