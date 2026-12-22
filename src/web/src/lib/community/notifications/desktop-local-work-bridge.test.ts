import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WORK_TURN_ID_REGEX, type LocalBridgeWorkFrame } from "@alook/shared"

const runtime = vi.hoisted(() => ({
  tauri: false,
  desktop: false,
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => runtime.tauri,
    isDesktop: () => runtime.desktop,
    tauriInvoke: runtime.tauriInvoke,
  }
})

import {
  getCachedLocalBridgeStatus,
  refreshLocalBridgeStatus,
  resetDesktopLocalBridgeForTest,
} from "./desktop-local-bridge"
import {
  generateLocalWorkId,
  invokeLocalWorkCommand,
  isLocalWorkThread,
  isPickWorkDirectorySupported,
  localWorkAckSync,
  localWorkCancelUnsynced,
  localWorkCheckCwd,
  localWorkRespond,
  localWorkSend,
  localWorkSnapshot,
  localWorkSteer,
  localWorkStop,
  pickWorkDirectory,
  resetDesktopLocalWorkBridgeForTest,
  subscribeLocalWorkEvents,
  subscribePickWorkDirectorySupport,
  type LocalWorkBridgeChannelEvent,
} from "./desktop-local-work-bridge"

class StubTauriChannel<T = unknown> {
  onmessage: (payload: T) => void = () => {}
}

function installTauriChannelStub() {
  const channels: Array<StubTauriChannel<LocalWorkBridgeChannelEvent>> = []
  class TrackedChannel<T = unknown> extends StubTauriChannel<T> {
    constructor() {
      super()
      channels.push(this as unknown as StubTauriChannel<LocalWorkBridgeChannelEvent>)
    }
  }
  vi.stubGlobal("window", {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    __TAURI__: {
      core: { Channel: TrackedChannel },
    },
  })
  return {
    channels,
    emit(channelIndex: number, payload: unknown) {
      channels[channelIndex]?.onmessage(payload as LocalWorkBridgeChannelEvent)
    },
  }
}

describe("desktop-local-work-bridge", () => {
  beforeEach(() => {
    runtime.tauri = false
    runtime.desktop = false
    runtime.tauriInvoke.mockReset()
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetDesktopLocalBridgeForTest()
    resetDesktopLocalWorkBridgeForTest()
  })

  it("evaluates isLocalWorkThread across browser, mobile, machineId, and ownerUserId cases", () => {
    const healthyBridge = { available: true, machineId: "cm_1", ownerUserId: "u_1", protocolVersion: 1 }

    // Pure browser
    expect(isLocalWorkThread(healthyBridge, "cm_1", "u_1")).toBe(false)

    // Tauri mobile
    runtime.tauri = true
    runtime.desktop = false
    expect(isLocalWorkThread(healthyBridge, "cm_1", "u_1")).toBe(false)

    // Tauri desktop
    runtime.desktop = true
    expect(isLocalWorkThread(healthyBridge, "cm_1", "u_1")).toBe(true)
    expect(isLocalWorkThread(healthyBridge, "cm_2", "u_1")).toBe(false)
    expect(isLocalWorkThread(healthyBridge, null, "u_1")).toBe(false)
    expect(isLocalWorkThread(healthyBridge, "cm_1", "u_other")).toBe(false)
    expect(isLocalWorkThread(healthyBridge, "cm_1", null)).toBe(false)
    expect(isLocalWorkThread({ available: false, machineId: "cm_1", ownerUserId: "u_1" }, "cm_1", "u_1")).toBe(false)
    // Fail closed when ownerUserId is missing, null, or empty (cross-account isolation)
    expect(isLocalWorkThread({ available: true, machineId: "cm_1", ownerUserId: null }, "cm_1", "u_1")).toBe(false)
    expect(isLocalWorkThread({ available: true, machineId: "cm_1", ownerUserId: "" }, "cm_1", "u_1")).toBe(false)
    expect(isLocalWorkThread({ available: true, machineId: "cm_1" }, "cm_1", "u_1")).toBe(false)
    expect(isLocalWorkThread({ available: true, machineId: "cm_1" }, "cm_1", null)).toBe(false)
    expect(isLocalWorkThread({ available: true, machineId: "cm_1", ownerUserId: "u_2" }, "cm_1", "u_1")).toBe(false)
  })

  it("generates turnId and steerId values matching WORK_TURN_ID_REGEX", () => {
    const turnId = generateLocalWorkId("wt")
    const steerId = generateLocalWorkId("ws")
    expect(turnId).toMatch(/^wt_/)
    expect(steerId).toMatch(/^ws_/)
    expect(WORK_TURN_ID_REGEX.test(turnId)).toBe(true)
    expect(WORK_TURN_ID_REGEX.test(steerId)).toBe(true)
    expect(turnId).not.toBe(steerId)
  })

  it("returns silent fallback on non-Tauri/mobile without invoking Tauri", async () => {
    expect(await invokeLocalWorkCommand({ path: "/v1/work/send", body: {} })).toEqual({ ok: false, status: 0, body: null })
    expect(await localWorkSnapshot("ch_1", "cm_1")).toBeNull()
    const unsub = subscribeLocalWorkEvents({ onFrame: vi.fn() })
    unsub()
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()
  })

  it("dispatches all typed /v1/work/* commands and validates snapshot responses", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockImplementation(async (_cmd: string, args?: { path?: string; method?: string; body?: unknown }) => {
      if (args?.path?.startsWith("/v1/work/snapshot")) {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            channelId: "ch_1",
            live: {
              channelId: "ch_1",
              turnId: "wt_1234567890",
              runtime: "codex",
              streamSeq: 2,
              blocks: [{ kind: "text", text: "Hello" }],
              startedAt: "2026-12-12T08:00:00.000Z",
            },
            terminal: null,
          },
        }
      }
      return { ok: true, status: 202, body: { ok: true } }
    })

    const sendRes = await localWorkSend({
      machineId: "cm_1",
      channelId: "ch_1",
      turnId: "wt_1234567890",
      prompt: "hi",
      runtime: "codex",
    })
    expect(sendRes).toEqual({ ok: true, status: 202, body: { ok: true } })
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_command", {
      path: "/v1/work/send",
      method: "POST",
      body: expect.objectContaining({ turnId: "wt_1234567890" }),
    })

    await localWorkSteer({ machineId: "cm_1", channelId: "ch_1", turnId: "wt_1234567890", steerId: "ws_1234567890", prompt: "focus" })
    await localWorkRespond({ machineId: "cm_1", channelId: "ch_1", turnId: "wt_1234567890", requestId: "req_1", approved: true })
    await localWorkStop({ machineId: "cm_1", channelId: "ch_1", turnId: "wt_1234567890" })
    await localWorkCheckCwd({ machineId: "cm_1", cwd: "~/repo" })
    await localWorkAckSync({ machineId: "cm_1", channelId: "ch_1", turnId: "wt_1234567890" })
    await localWorkCancelUnsynced({ machineId: "cm_1", channelId: "ch_1", turnId: "wt_1234567890" })

    const snap = await localWorkSnapshot("ch_1", "cm_1")
    expect(snap?.live?.turnId).toBe("wt_1234567890")
    expect(runtime.tauriInvoke).toHaveBeenLastCalledWith("daemon_local_bridge_work_command", {
      path: "/v1/work/snapshot?channelId=ch_1&machineId=cm_1",
      method: "GET",
    })
  })

  it("handles outdated native errors silently and preserves HTTP 409 bridge health vs transport drop", async () => {
    runtime.tauri = true
    runtime.desktop = true
    installTauriChannelStub()

    runtime.tauriInvoke.mockResolvedValueOnce({ available: true, machineId: "cm_1", ownerUserId: "u_1" })
    await refreshLocalBridgeStatus()
    expect(getCachedLocalBridgeStatus().available).toBe(true)

    // HTTP 409 from daemon returns ok:false without marking bridge unavailable
    runtime.tauriInvoke.mockResolvedValueOnce({ ok: false, status: 409, body: { error: "busy" } })
    const busyRes = await localWorkSend({
      machineId: "cm_1",
      channelId: "ch_1",
      turnId: "wt_1234567890",
      prompt: "hi",
      runtime: "codex",
    })
    expect(busyRes).toEqual({ ok: false, status: 409, body: { error: "busy" } })
    expect(getCachedLocalBridgeStatus().available).toBe(true)

    // Single transient transport failure (status 0 or rejected invoke) does NOT mark bridge unavailable
    runtime.tauriInvoke.mockResolvedValueOnce({ ok: false, status: 0, body: null })
    expect(await localWorkStop({ machineId: "cm_1", channelId: "ch_1" })).toEqual({ ok: false, status: 0, body: null })
    expect(getCachedLocalBridgeStatus().available).toBe(true)

    runtime.tauriInvoke.mockRejectedValueOnce(new Error("transient IPC timeout"))
    expect(await localWorkStop({ machineId: "cm_1", channelId: "ch_1" })).toEqual({ ok: false, status: 0, body: null })
    expect(getCachedLocalBridgeStatus().available).toBe(true)

    // Outdated native command disables further work bridge invokes cleanly
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("Command daemon_local_bridge_work_command not found"))
    expect(await localWorkCheckCwd({ machineId: "cm_1", cwd: "~/repo" })).toEqual({ ok: false, status: 0, body: null })
    const callsAfterOutdated = runtime.tauriInvoke.mock.calls.length
    expect(isLocalWorkThread({ available: true, machineId: "cm_1", ownerUserId: "u_1" }, "cm_1", "u_1")).toBe(false)
    expect(await localWorkCheckCwd({ machineId: "cm_1", cwd: "~/repo" })).toEqual({ ok: false, status: 0, body: null })
    expect(runtime.tauriInvoke.mock.calls.length).toBe(callsAfterOutdated)
  })

  it("ref-counts Channel subscribe/unsubscribe, validates frames with LocalBridgeWorkFrameSchema, and passes registrationId on unsubscribe", async () => {
    runtime.tauri = true
    runtime.desktop = true
    const stub = installTauriChannelStub()
    runtime.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_bridge_work_subscribe") return 42
      return undefined
    })

    const framesA: LocalBridgeWorkFrame[] = []
    const framesB: LocalBridgeWorkFrame[] = []
    const states: boolean[] = []

    const unsubA = subscribeLocalWorkEvents({
      onFrame: (f) => framesA.push(f),
      onStateChange: (s) => states.push(s.connected),
    })
    const unsubB = subscribeLocalWorkEvents({
      onFrame: (f) => framesB.push(f),
    })

    await vi.waitFor(() => {
      expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_subscribe", {
        channel: stub.channels[0],
      })
    })
    expect(runtime.tauriInvoke).toHaveBeenCalledTimes(1)
    expect(stub.channels).toHaveLength(1)

    // Valid frame delivered to both subscribers
    stub.emit(0, {
      type: "frame",
      frame: {
        type: "work:stream",
        channelId: "ch_1",
        turnId: "wt_1234567890",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "fast" },
      },
    })
    // Invalid frame silently dropped
    stub.emit(0, { type: "frame", frame: { type: "work:unknown", bad: true } })
    // Bridge state event delivered
    stub.emit(0, { type: "state", connected: true })
    stub.emit(0, { type: "state", connected: "nope" })

    expect(framesA).toHaveLength(1)
    expect(framesB).toHaveLength(1)
    expect(states).toEqual([true])

    // First unsubscribe keeps native Channel subscription alive
    unsubA()
    expect(runtime.tauriInvoke).not.toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", expect.anything())

    // Last unsubscribe detaches channel and invokes unsubscribe with registrationId
    unsubB()
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", { registrationId: 42 })

    // Emitting on detached channel is ignored
    stub.emit(0, {
      type: "frame",
      frame: {
        type: "work:stream",
        channelId: "ch_1",
        turnId: "wt_1234567890",
        streamSeq: 1,
        patch: { op: "text_delta", blockIndex: 0, text: "after-unsub" },
      },
    })
    expect(framesB).toHaveLength(1)
  })

  it("preserves new generation Channel and only unsubscribes stale registrationId across StrictMode rapid remount while subscribe #1 is in flight", async () => {
    runtime.tauri = true
    runtime.desktop = true
    const stub = installTauriChannelStub()

    let resolveSubscribe1!: (id: number) => void
    let subscribeCalls = 0
    runtime.tauriInvoke.mockImplementation((cmd: string) => {
      if (cmd === "daemon_local_bridge_work_subscribe") {
        subscribeCalls += 1
        if (subscribeCalls === 1) {
          return new Promise<number>((resolve) => {
            resolveSubscribe1 = resolve
          })
        }
        return Promise.resolve(2)
      }
      return Promise.resolve(undefined)
    })

    const frames1: LocalBridgeWorkFrame[] = []
    const frames2: LocalBridgeWorkFrame[] = []

    const unsub1 = subscribeLocalWorkEvents({ onFrame: (f) => frames1.push(f) })
    expect(stub.channels).toHaveLength(1)
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_subscribe", {
      channel: stub.channels[0],
    })

    // Unmount #1 and immediately remount #2 before subscribe #1 settles
    unsub1()
    const unsub2 = subscribeLocalWorkEvents({ onFrame: (f) => frames2.push(f) })
    expect(stub.channels).toHaveLength(2)
    await vi.waitFor(() => {
      expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_subscribe", {
        channel: stub.channels[1],
      })
    })

    // Resolve subscribe #1 -> stale registrationId:1 unsubscribed (ignored by Rust), #2's channel & registrationId:2 stay intact
    resolveSubscribe1(1)
    await Promise.resolve()
    await Promise.resolve()

    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", { registrationId: 1 })
    expect(runtime.tauriInvoke).not.toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", { registrationId: 2 })

    // Stale channel #1 messages are ignored, active channel #2 delivers frames
    stub.emit(0, {
      type: "frame",
      frame: {
        type: "work:stream",
        channelId: "ch_1",
        turnId: "wt_remount_1234",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "stale" },
      },
    })
    stub.emit(1, {
      type: "frame",
      frame: {
        type: "work:stream",
        channelId: "ch_1",
        turnId: "wt_remount_1234",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "alive" },
      },
    })
    expect(frames1).toHaveLength(0)
    expect(frames2).toHaveLength(1)
    expect(frames2[0]).toMatchObject({ type: "work:stream", turnId: "wt_remount_1234" })

    unsub2()
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_work_unsubscribe", { registrationId: 2 })
  })

  it("handles pickWorkDirectory on browser/mobile, desktop selection/cancel, and caches outdated native errors", async () => {
    // Non-Tauri browser -> unsupported, never invokes Tauri
    expect(isPickWorkDirectorySupported()).toBe(false)
    expect(await pickWorkDirectory({ defaultPath: "~/work" })).toBeNull()
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()

    // Tauri mobile -> unsupported
    runtime.tauri = true
    runtime.desktop = false
    expect(isPickWorkDirectorySupported()).toBe(false)
    expect(await pickWorkDirectory()).toBeNull()
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()

    // Tauri desktop -> invokes pick_work_directory and trims non-empty path
    runtime.desktop = true
    expect(isPickWorkDirectorySupported()).toBe(true)
    runtime.tauriInvoke.mockResolvedValueOnce("  /Users/dev/alook  ")
    expect(await pickWorkDirectory({ defaultPath: " ~/work ", title: "Select folder" })).toBe("/Users/dev/alook")
    expect(runtime.tauriInvoke).toHaveBeenLastCalledWith("pick_work_directory", {
      defaultPath: "~/work",
      title: "Select folder",
    })

    // Cancel returns null cleanly
    runtime.tauriInvoke.mockResolvedValueOnce(null)
    expect(await pickWorkDirectory()).toBeNull()
    expect(runtime.tauriInvoke).toHaveBeenLastCalledWith("pick_work_directory", {})

    // Transient non-outdated error returns null without disabling support
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("dialog cancelled by os"))
    expect(await pickWorkDirectory()).toBeNull()
    expect(isPickWorkDirectorySupported()).toBe(true)

    // Outdated native command caches pickDirectoryUnsupported and notifies subscribers
    const listener = vi.fn()
    const unsub = subscribePickWorkDirectorySupport(listener)
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("Command pick_work_directory not found"))
    expect(await pickWorkDirectory()).toBeNull()
    expect(isPickWorkDirectorySupported()).toBe(false)
    expect(listener).toHaveBeenCalledTimes(1)

    const callsAfterUnsupported = runtime.tauriInvoke.mock.calls.length
    expect(await pickWorkDirectory()).toBeNull()
    expect(runtime.tauriInvoke.mock.calls.length).toBe(callsAfterUnsupported)
    unsub()
  })
})
