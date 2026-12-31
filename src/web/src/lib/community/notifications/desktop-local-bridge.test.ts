import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  LOCAL_MACHINE_ID_HEADER,
} from "@alook/shared"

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

import { apiFetch } from "@/lib/api/client"
import {
  ensureLocalBridgeStatus,
  getCachedLocalBridgeStatus,
  getLastLocalBridgeRefreshError,
  getLocalBridgeHeader,
  getSyncedDesktopAccountSnapshot,
  isLocalBridgeOutdated,
  isLocalBridgeReprobeUnsupported,
  markLocalBridgeUnavailable,
  pushLocalWakesBestEffort,
  refreshLocalBridgeStatus,
  reprobeLocalBridgeRuntimes,
  resetDesktopLocalBridgeForTest,
  subscribeLocalBridgeStatus,
  syncDesktopActiveAccount,
} from "./desktop-local-bridge"

const postedBody = (localWakes?: unknown[]) => ({
  contractVersion: BUSINESS_SCHEMA_VERSION,
  channelId: "ch_1",
  deduped: false,
  profiles: [{ id: "u1", name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
  message: {
    id: "m1",
    channelId: "ch_1",
    seq: 5,
    authorId: "u1",
    authorName: "Alice",
    authorAvatar: null,
    authorAvatarVersion: 0,
    createdAt: "2026-12-03T00:00:00.000Z",
    type: "chat",
    content: "hello",
    replyToId: null,
    clientNonce: "n1",
    attachments: [],
  },
  ...(localWakes ? { localWakes } : {}),
})

const sampleWake = {
  type: "agent:wake",
  agentId: "bot_1",
  launchId: "launch_1",
  config: { runtime: "codex" },
  unreadNotice: { kind: "unread_notice", channel: "/srv#1/general", latestSeq: 5, channelId: "ch_1" },
}

describe("desktop-local-bridge", () => {
  beforeEach(() => {
    runtime.tauri = false
    runtime.desktop = false
    runtime.tauriInvoke.mockReset()
    resetDesktopLocalBridgeForTest()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetDesktopLocalBridgeForTest()
  })

  it("Pure Web (W1): sends no local machine header and never invokes Tauri", async () => {
    expect(getLocalBridgeHeader()).toEqual({})
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    await pushLocalWakesBestEffort("cm_1", [sampleWake])
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(postedBody()), {
        status: 201,
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      }),
    )

    await apiFetch("/api/community/channels/ch_1/messages", {
      method: "POST",
      body: JSON.stringify({ content: "hello", nonce: "n1" }),
    })

    const sentHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
    expect(sentHeaders.get(LOCAL_MACHINE_ID_HEADER)).toBeNull()
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()
  })

  it("Desktop: attaches header when healthy, pushes localWakes on 201, and swallows bridge errors", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_bridge_status") {
        return { available: true, machineId: "cm_desktop_1" }
      }
      if (cmd === "daemon_local_bridge_push_wakes") {
        return { delivered: true, accepted: 1, suppressed: 0, rejected: 0 }
      }
      throw new Error(`unexpected command ${cmd}`)
    })

    expect(await refreshLocalBridgeStatus()).toEqual({ available: true, machineId: "cm_desktop_1" })
    expect(getLocalBridgeHeader()).toEqual({ [LOCAL_MACHINE_ID_HEADER]: "cm_desktop_1" })

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(postedBody([sampleWake])), {
        status: 201,
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      }),
    )

    const result = await apiFetch<{ message: { id: string } }>("/api/community/channels/ch_1/messages", {
      method: "POST",
      body: JSON.stringify({ content: "hello", nonce: "n1" }),
    })
    expect(result.message.id).toBe("m1")

    const sentHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers)
    expect(sentHeaders.get(LOCAL_MACHINE_ID_HEADER)).toBe("cm_desktop_1")

    await vi.waitFor(() => {
      expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_push_wakes", {
        machineId: "cm_desktop_1",
        frames: [sampleWake],
      })
    })
  })

  it("Desktop: swallows outdated binary errors without failing send and stops further probes", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_bridge_status") {
        return { available: true, machineId: "cm_desktop_old" }
      }
      if (cmd === "daemon_local_bridge_push_wakes") {
        throw new Error("Command daemon_local_bridge_push_wakes not found")
      }
      return undefined
    })

    await refreshLocalBridgeStatus()
    await expect(pushLocalWakesBestEffort("cm_desktop_old", [sampleWake])).resolves.toBeUndefined()

    // Outdated binary flag disables subsequent headers/probes cleanly.
    expect(getLocalBridgeHeader()).toEqual({})
    const callsAfterDisable = runtime.tauriInvoke.mock.calls.length
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(runtime.tauriInvoke.mock.calls.length).toBe(callsAfterDisable)
  })

  it("Desktop: caches ownerUserId and protocolVersion, notifies subscribers, and resets cleanly when marked unavailable", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: true,
      protocolVersion: 1,
      machineId: "cm_desktop_2",
      ownerUserId: "u_owner_1",
    })

    const listener = vi.fn()
    const unsubscribe = subscribeLocalBridgeStatus(listener)

    const status = await ensureLocalBridgeStatus()
    expect(status).toEqual({
      available: true,
      protocolVersion: 1,
      machineId: "cm_desktop_2",
      ownerUserId: "u_owner_1",
    })
    expect(getCachedLocalBridgeStatus()).toBe(status)
    expect(listener).toHaveBeenCalledTimes(1)

    // Subsequent ensureLocalBridgeStatus uses fresh cache without re-invoking Tauri
    expect(await ensureLocalBridgeStatus()).toBe(status)
    expect(runtime.tauriInvoke).toHaveBeenCalledTimes(1)

    markLocalBridgeUnavailable()
    expect(getCachedLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it("Desktop: caches Bridge v1 installSource and syncs active account transitions cleanly", async () => {
    runtime.tauri = true
    runtime.desktop = true
    runtime.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_bridge_status") {
        return {
          available: true,
          protocolVersion: 1,
          machineId: "cm_managed_1",
          ownerUserId: "u_alice",
          installSource: "managed-slot",
        }
      }
      if (cmd === "desktop_set_active_account") return 2
      throw new Error(`unexpected ${cmd}`)
    })

    const status = await refreshLocalBridgeStatus()
    expect(status).toEqual({
      available: true,
      protocolVersion: 1,
      machineId: "cm_managed_1",
      ownerUserId: "u_alice",
      installSource: "managed-slot",
    })

    await syncDesktopActiveAccount("u_bob")
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("desktop_set_active_account", { userId: "u_bob" })
    expect(getCachedLocalBridgeStatus()).toEqual({ available: false, machineId: null })
  })

  it("Desktop: serializes sync/clear/switch transitions, caches generation only after resolve, and retries on failure", async () => {
    runtime.tauri = true
    runtime.desktop = true

    // Failed invoke must NOT cache the account and must propagate for retry.
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("transient IPC failure"))
    await expect(syncDesktopActiveAccount("u_alice")).rejects.toThrow("transient IPC failure")
    expect(getSyncedDesktopAccountSnapshot()).toBeNull()

    runtime.tauriInvoke.mockResolvedValueOnce(1)
    await syncDesktopActiveAccount("u_alice")
    expect(runtime.tauriInvoke).toHaveBeenCalledTimes(2)
    expect(getSyncedDesktopAccountSnapshot()).toEqual({ userId: "u_alice", authGeneration: 1 })

    // Repeat call for same already-synced account is deduplicated.
    await syncDesktopActiveAccount("u_alice")
    expect(runtime.tauriInvoke).toHaveBeenCalledTimes(2)

    // Serialized clear -> switch ordering: u_bob must NOT invoke Tauri until slow clear(null) finishes.
    const order: string[] = []
    let resolveClear!: (value: number) => void
    runtime.tauriInvoke
      .mockImplementationOnce((_cmd: string, args: { userId: string | null }) => {
        order.push(`start:${String(args.userId)}`)
        return new Promise<number>((resolve) => {
          resolveClear = (gen) => {
            order.push(`done:${String(args.userId)}`)
            resolve(gen)
          }
        })
      })
      .mockImplementationOnce(async (_cmd: string, args: { userId: string | null }) => {
        order.push(`start:${String(args.userId)}`)
        order.push(`done:${String(args.userId)}`)
        return 3
      })

    const clearPromise = syncDesktopActiveAccount(null)
    const bobPromise = syncDesktopActiveAccount("u_bob")
    await Promise.resolve()
    await Promise.resolve()
    // Only clear(null) has started; u_bob is strictly queued behind it.
    expect(order).toEqual(["start:null"])

    resolveClear(2)
    await Promise.all([clearPromise, bobPromise])
    expect(order).toEqual(["start:null", "done:null", "start:u_bob", "done:u_bob"])
    expect(getSyncedDesktopAccountSnapshot()).toEqual({ userId: "u_bob", authGeneration: 3 })
  })

  it("reprobeLocalBridgeRuntimes skips non-Desktop/empty IDs, returns ok counts, and isolates unsupported from outdatedBinary", async () => {
    // Non-Desktop browser never invokes Tauri.
    expect(await reprobeLocalBridgeRuntimes("cm_web_1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()

    runtime.tauri = true
    runtime.desktop = true

    // Blank machineId fails closed without invoking Tauri.
    expect(await reprobeLocalBridgeRuntimes("   ")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    expect(runtime.tauriInvoke).not.toHaveBeenCalled()

    // Happy path.
    runtime.tauriInvoke.mockResolvedValueOnce({
      ok: true,
      healthyCount: 2,
      changed: true,
      unsupported: false,
    })
    expect(await reprobeLocalBridgeRuntimes("cm_win_1")).toEqual({
      ok: true,
      healthyCount: 2,
      changed: true,
      unsupported: false,
    })
    expect(runtime.tauriInvoke).toHaveBeenCalledWith("daemon_local_bridge_reprobe_runtimes", {
      machineId: "cm_win_1",
    })

    // Non-outdated transient error does not latch reprobeUnsupported.
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("ipc timeout"))
    expect(await reprobeLocalBridgeRuntimes("cm_win_1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    expect(isLocalBridgeReprobeUnsupported()).toBe(false)

    // Non-ok response returns unavailable cleanly.
    runtime.tauriInvoke.mockResolvedValueOnce({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    expect(await reprobeLocalBridgeRuntimes("cm_win_1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    expect(isLocalBridgeReprobeUnsupported()).toBe(false)

    // Outdated native command error latches ONLY reprobeUnsupported, NEVER global outdatedBinary.
    runtime.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_bridge_status") {
        return { available: true, machineId: "cm_win_1" }
      }
      if (cmd === "daemon_local_bridge_reprobe_runtimes") {
        throw new Error("Command daemon_local_bridge_reprobe_runtimes not found")
      }
      return undefined
    })

    expect(await reprobeLocalBridgeRuntimes("cm_win_1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: true,
    })
    expect(isLocalBridgeReprobeUnsupported()).toBe(true)

    // Repeat reprobe skips Tauri, while status & header remain fully functional!
    const invokesBefore = runtime.tauriInvoke.mock.calls.length
    expect(await reprobeLocalBridgeRuntimes("cm_win_1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: true,
    })
    expect(runtime.tauriInvoke.mock.calls.length).toBe(invokesBefore)
    expect(await refreshLocalBridgeStatus()).toEqual({ available: true, machineId: "cm_win_1" })
    expect(getLocalBridgeHeader()).toEqual({ [LOCAL_MACHINE_ID_HEADER]: "cm_win_1" })

    // N-1 daemon HTTP 404 ({ unsupported: true }) also latches reprobeUnsupported cleanly.
    resetDesktopLocalBridgeForTest()
    runtime.tauriInvoke.mockResolvedValueOnce({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: true,
    })
    expect(await reprobeLocalBridgeRuntimes("cm_win_n1")).toEqual({
      ok: false,
      healthyCount: 0,
      changed: false,
      unsupported: true,
    })
    expect(isLocalBridgeReprobeUnsupported()).toBe(true)
  })

  it(
    "Desktop: tracks lastRefreshError and isLocalBridgeOutdated without mutating LocalBridgeStatus",
    async () => {
    expect(getLastLocalBridgeRefreshError()).toBeNull()
    expect(isLocalBridgeOutdated()).toBe(false)

    runtime.tauri = true
    runtime.desktop = true

    // Non-outdated IPC throw records ipc_error while keeping LocalBridgeStatus exact.
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("ipc transport failed"))
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(getLastLocalBridgeRefreshError()).toBe("ipc_error")
    expect(isLocalBridgeOutdated()).toBe(false)

    // Account switch (via markLocalBridgeUnavailable) clears stale ipc_error.
    runtime.tauriInvoke.mockResolvedValueOnce(5)
    await syncDesktopActiveAccount("u_bob")
    expect(getLastLocalBridgeRefreshError()).toBeNull()

    // Another IPC throw followed by a clean unavailable response clears ipc_error.
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("ipc timeout"))
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(getLastLocalBridgeRefreshError()).toBe("ipc_error")

    runtime.tauriInvoke.mockResolvedValueOnce({ available: false, machineId: null })
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(getLastLocalBridgeRefreshError()).toBeNull()

    // Outdated native command error latches isLocalBridgeOutdated and clears lastRefreshError.
    runtime.tauriInvoke.mockRejectedValueOnce(new Error("Command daemon_local_bridge_status not found"))
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })
    expect(isLocalBridgeOutdated()).toBe(true)
    expect(getLastLocalBridgeRefreshError()).toBeNull()
  })

  it(
    "Desktop: allowlist-parses unavailableReason with N-1 omission parity and clears on reset",
    async () => {
    runtime.tauri = true
    runtime.desktop = true

    const validReasons = [
      "no_active_account",
      "no_data_dir",
      "pipe_not_found",
      "socket_not_found",
      "account_changed",
      "ipc_error",
    ] as const

    for (const reason of validReasons) {
      runtime.tauriInvoke.mockResolvedValueOnce({
        available: false,
        machineId: null,
        unavailableReason: reason,
      })
      const status = await refreshLocalBridgeStatus()
      expect(status).toEqual({
        available: false,
        machineId: null,
        unavailableReason: reason,
      })
      expect(getCachedLocalBridgeStatus()).toEqual(status)
    }

    // Unknown or path-containing raw values are dropped to N-1 exact unavailable shape.
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: false,
      machineId: null,
      unavailableReason: "/tmp/unexpected-reason",
    })
    expect(await refreshLocalBridgeStatus()).toEqual({ available: false, machineId: null })

    // Healthy status ignores any stray unavailableReason.
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: true,
      machineId: "cm_healthy_1",
      ownerUserId: "u_alice",
      unavailableReason: "socket_not_found",
    })
    expect(await refreshLocalBridgeStatus()).toEqual({
      available: true,
      machineId: "cm_healthy_1",
      ownerUserId: "u_alice",
    })

    // Account switch clears any cached unavailableReason.
    runtime.tauriInvoke.mockResolvedValueOnce({
      available: false,
      machineId: null,
      unavailableReason: "pipe_not_found",
    })
    expect(await refreshLocalBridgeStatus()).toEqual({
      available: false,
      machineId: null,
      unavailableReason: "pipe_not_found",
    })
    runtime.tauriInvoke.mockResolvedValueOnce(7)
    await syncDesktopActiveAccount("u_carol")
    expect(getCachedLocalBridgeStatus()).toEqual({ available: false, machineId: null })
  })
})
