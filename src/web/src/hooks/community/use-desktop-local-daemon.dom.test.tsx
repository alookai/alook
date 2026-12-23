import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { useCommunityMutationOrigin } from "@/hooks/community/community-origin"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  AUTO_RESTART_COOLDOWN_MS,
  useDesktopLocalDaemonAutoRestart,
  useDesktopLocalReconnect,
  useLocalDaemonState,
  type LocalReconnectOutcome,
} from "@/hooks/community/use-desktop-local-daemon"
import {
  isLocalAutoRestartSuppressed,
  isLocalMachineReconnecting,
  resetDesktopLocalDaemonForTest,
  suppressLocalAutoRestart,
  type LocalDaemonMachine,
} from "@/lib/community/desktop-local-daemon"
import { isOutdatedNativeError } from "@/lib/community/native-error"
import type { MachineSummary } from "@/hooks/community/use-machines"

const mocks = vi.hoisted(() => ({
  isTauri: { current: true },
  isDesktop: { current: true },
  onlineAccount: { current: true },
  tauriInvoke: vi.fn(),
  apiFetch: vi.fn(),
  refreshLocalBridgeStatus: vi.fn(),
  syncDesktopActiveAccount: vi.fn(),
  syncedAccount: {
    current: { userId: "u_alice", authGeneration: 7 } as { userId: string | null; authGeneration: number } | null,
  },
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  machines: { current: [] as MachineSummary[] },
  complete: { current: true },
  observed: { current: true },
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@alook/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri.current,
    isDesktop: () => mocks.isDesktop.current,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }
})

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri.current,
    isDesktop: () => mocks.isDesktop.current,
    tauriInvoke: (...args: unknown[]) => mocks.tauriInvoke(...args),
  }
})

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))

vi.mock("@/lib/community/notifications/desktop-local-bridge", () => ({
  getSyncedDesktopAccountSnapshot: () => mocks.syncedAccount.current,
  refreshLocalBridgeStatus: () => mocks.refreshLocalBridgeStatus(),
  syncDesktopActiveAccount: (...args: unknown[]) => mocks.syncDesktopActiveAccount(...args),
}))

vi.mock("@/hooks/community/community-origin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/community-origin")>()
  return {
    ...actual,
    useCommunityOnlineAccount: () => mocks.onlineAccount.current,
  }
})

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: mocks.machines.current,
    data: {
      machines: mocks.machines.current,
      complete: mocks.complete.current,
      observed: mocks.observed.current,
    },
    isSuccess: true,
    isPending: false,
    isError: false,
    isFetching: false,
    capacityPending: false,
    refetch: vi.fn(),
  }),
}))

function makeMachine(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: "cm_local00001",
    hostname: "MacBook-Pro.local",
    displayName: "MacBook-Pro.local",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.1.105",
    status: "offline",
    lastSeenAt: "2026-12-19T12:00:00.000Z",
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T12:00:00.000Z",
    availableRuntimes: [],
    ...overrides,
  }
}

function makeLocalRecord(overrides: Partial<LocalDaemonMachine> = {}): LocalDaemonMachine {
  return {
    machineId: "cm_local00001",
    ownerUserId: "u_alice",
    running: false,
    busy: false,
    hasLaunchRecord: true,
    ...overrides,
  }
}

function AutoRestartHarness({ accountId = "u_alice" }: { accountId?: string }) {
  useDesktopLocalDaemonAutoRestart({ accountId })
  const state = useLocalDaemonState()
  return (
    <div
      data-testid="auto-restart-state"
      data-reconnecting={[...state.reconnectingMachineIds].join(",")}
      data-local-ids={state.localMachines.map((m) => m.machineId).join(",")}
    />
  )
}

function ReconnectHarness({
  accountId = "u_alice",
  machineId,
  onOutcome,
}: {
  accountId?: string
  machineId: string
  onOutcome: (outcome: LocalReconnectOutcome) => void
}) {
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource("test-local-reconnect", true)
  const { reconnectIfLocal } = useDesktopLocalReconnect({ accountId, origin, source })
  const state = useLocalDaemonState()
  return (
    <button
      type="button"
      data-testid="trigger-reconnect"
      data-reconnecting={state.reconnectingMachineIds.has(machineId) ? "true" : "false"}
      onClick={() => {
        void reconnectIfLocal(machineId).then(onOutcome)
      }}
    >
      Reconnect
    </button>
  )
}

describe("Desktop local daemon auto-restart & zero-terminal local reconnect", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.isTauri.current = true
    mocks.isDesktop.current = true
    mocks.complete.current = true
    mocks.observed.current = true
    mocks.machines.current = [makeMachine()]
    mocks.syncedAccount.current = { userId: "u_alice", authGeneration: 7 }
    mocks.syncDesktopActiveAccount.mockImplementation(async (userId: string | null) => {
      mocks.syncedAccount.current = {
        userId,
        authGeneration: (mocks.syncedAccount.current?.authGeneration ?? 0) + 1,
      }
    })
    mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: true, machineId: "cm_local00001" })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
  })

  it("auto-restarts an offline local machine with no running daemon and clears reconnecting once online", async () => {
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return [makeLocalRecord()]
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_start_local") {
        return { success: true, alreadyRunning: false, message: "Daemon started" }
      }
      throw new Error(`unexpected command ${cmd}`)
    })

    const view = renderCommunity(<AutoRestartHarness />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
    expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(1)
    expect(isLocalMachineReconnecting("cm_local00001")).toBe(true)

    mocks.machines.current = [makeMachine({ status: "online" })]
    view.rerender(<AutoRestartHarness />)
    await waitFor(() => {
      expect(isLocalMachineReconnecting("cm_local00001")).toBe(false)
    })
  })

  it("skips auto-restart when daemon is running, busy, remote, another owner, or explicitly disconnected", async () => {
    mocks.machines.current = [
      makeMachine({ id: "cm_running01" }),
      makeMachine({ id: "cm_busy00002" }),
      makeMachine({ id: "cm_remote003" }),
      makeMachine({ id: "cm_otheru004" }),
      makeMachine({ id: "cm_stopped05" }),
    ]
    suppressLocalAutoRestart("cm_stopped05")

    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") {
        return [
          makeLocalRecord({ machineId: "cm_running01", running: true }),
          makeLocalRecord({ machineId: "cm_busy00002", busy: true }),
          makeLocalRecord({ machineId: "cm_otheru004", ownerUserId: "u_bob" }),
          makeLocalRecord({ machineId: "cm_stopped05" }),
        ]
      }
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      throw new Error(`should not spawn daemon: ${cmd}`)
    })

    const view = renderCommunity(<AutoRestartHarness accountId="u_alice" />)
    await waitFor(() => {
      expect(view.getByTestId("auto-restart-state")).toHaveAttribute(
        "data-local-ids",
        "cm_running01,cm_busy00002,cm_otheru004,cm_stopped05",
      )
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())
  })

  it("caps auto-restart to 2 attempts with 30s cooldown per offline episode", async () => {
    let nowMs = 100_000
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs)

    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return [makeLocalRecord()]
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_start_local") {
        return { success: false, alreadyRunning: false, message: "network down" }
      }
      throw new Error(`unexpected ${cmd}`)
    })

    renderCommunity(<AutoRestartHarness />)
    await waitFor(() => {
      expect(
        mocks.tauriInvoke.mock.calls.filter(([cmd]) => cmd === "daemon_start_local"),
      ).toHaveLength(1)
    })

    // Focus before cooldown expires does not retry.
    nowMs += 5_000
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(
      mocks.tauriInvoke.mock.calls.filter(([cmd]) => cmd === "daemon_start_local"),
    ).toHaveLength(1)

    // Focus after cooldown triggers attempt #2.
    nowMs += AUTO_RESTART_COOLDOWN_MS + 1_000
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(
        mocks.tauriInvoke.mock.calls.filter(([cmd]) => cmd === "daemon_start_local"),
      ).toHaveLength(2)
    })

    // Further focus after cooldown must NOT exceed max 2 attempts.
    nowMs += AUTO_RESTART_COOLDOWN_MS + 5_000
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(
      mocks.tauriInvoke.mock.calls.filter(([cmd]) => cmd === "daemon_start_local"),
    ).toHaveLength(2)
    nowSpy.mockRestore()
  })

  it("auto-connects this local computer on Reconnect without opening manual setup, and falls back for remote/outdated/failure", async () => {
    mocks.apiFetch.mockResolvedValue({
      tokenId: "cmt_0123456789abcdef0123456789abcdef",
      expiresAt: "2026-12-19T12:15:00.000Z",
    })
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return [makeLocalRecord()]
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_pair") {
        return { success: true, message: "Daemon paired and started" }
      }
      throw new Error(`unexpected ${cmd}`)
    })

    const outcomes: LocalReconnectOutcome[] = []
    const view = renderCommunity(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )

    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "started" }])
    })
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/cm_local00001/reconnect",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
      machineKey: "cmt_0123456789abcdef0123456789abcdef",
      machineId: "cm_local00001",
      expectedOwnerUserId: "u_alice",
      authGeneration: expect.any(Number),
    })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Reconnecting machine…")

    // Remote machine returns not_local so UI opens PairMachineSheet.
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_remote9999"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })

    // MACHINE_LIMIT_REACHED surfaces limit_reached.
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.apiFetch.mockRejectedValueOnce(new Error("MACHINE_LIMIT_REACHED"))
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "limit_reached" }])
    })

    // Older Desktop binary (real Tauri 2.12.2 ACL error) degrades cleanly to not_local.
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    const tauri212Error = "daemon_local_machines not allowed. Command not found"
    expect(isOutdatedNativeError(tauri212Error)).toBe(true)
    mocks.tauriInvoke.mockRejectedValueOnce(new Error(tauri212Error))
    outcomes.length = 0
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("keeps Disconnect suppression across online refetch and remount, clearing only on offline->online recovery", async () => {
    mocks.machines.current = [makeMachine({ status: "online" })]
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return [makeLocalRecord()]
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_start_local") {
        return { success: true, alreadyRunning: false, message: "Daemon started" }
      }
      throw new Error(`unexpected ${cmd}`)
    })

    const view = renderCommunity(<AutoRestartHarness />)
    // User clicks Disconnect while machine is still online.
    suppressLocalAutoRestart("cm_local00001")
    expect(isLocalAutoRestartSuppressed("cm_local00001")).toBe(true)

    // Refetch returns still-online before WS flips offline -> must NOT clear suppression.
    mocks.machines.current = [makeMachine({ status: "online", updatedAt: "2026-12-19T12:01:00.000Z" })]
    view.rerender(<AutoRestartHarness />)
    expect(isLocalAutoRestartSuppressed("cm_local00001")).toBe(true)

    // WS flips machine offline -> 0 auto-start.
    mocks.machines.current = [makeMachine({ status: "offline" })]
    view.rerender(<AutoRestartHarness />)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

    // Persists across Desktop reload/remount while still offline.
    view.unmount()
    const reloaded = renderCommunity(<AutoRestartHarness />)
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

    // Real offline -> online recovery clears suppression so a later offline episode auto-restarts.
    mocks.machines.current = [makeMachine({ status: "online" })]
    reloaded.rerender(<AutoRestartHarness />)
    await waitFor(() => {
      expect(isLocalAutoRestartSuppressed("cm_local00001")).toBe(false)
    })

    mocks.machines.current = [makeMachine({ status: "offline" })]
    reloaded.rerender(<AutoRestartHarness />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_start_local", {
        machineId: "cm_local00001",
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
  })

  it("prevents auto-restart from racing manual Reconnect and maps in-progress errors cleanly without blocking remote machines", async () => {
    let releaseLocalList: ((value: LocalDaemonMachine[]) => void) | null = null
    let listCalls = 0
    mocks.apiFetch.mockResolvedValue({
      tokenId: "cmt_0123456789abcdef0123456789abcdef",
      expiresAt: "2026-12-19T12:15:00.000Z",
    })
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") {
        listCalls += 1
        if (listCalls === 1) {
          return await new Promise<LocalDaemonMachine[]>((resolve) => {
            releaseLocalList = resolve
          })
        }
        return [makeLocalRecord()]
      }
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_pair") {
        return { success: true, message: "Daemon paired and started" }
      }
      throw new Error(`unexpected ${cmd}`)
    })

    const outcomes: LocalReconnectOutcome[] = []
    mocks.machines.current = [makeMachine({ status: "online" })]
    const view = renderCommunity(
      <>
        <AutoRestartHarness />
        <ReconnectHarness
          machineId="cm_local00001"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )

    // Flip offline and immediately trigger manual Reconnect while local discovery is pending.
    mocks.machines.current = [makeMachine({ status: "offline" })]
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    view.rerender(
      <>
        <AutoRestartHarness />
        <ReconnectHarness
          machineId="cm_local00001"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      releaseLocalList?.([makeLocalRecord()])
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "started" }])
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_start_local", expect.anything())

    // Remote machine still returns not_local even while local machine is reconnecting.
    outcomes.length = 0
    view.rerender(
      <>
        <AutoRestartHarness />
        <ReconnectHarness
          machineId="cm_remote9999"
          onOutcome={(outcome) => outcomes.push(outcome)}
        />
      </>,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })

    // Native "already in progress" rejection maps cleanly to already_in_progress with no error toast.
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = true
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return [makeLocalRecord()]
      if (cmd === "daemon_runtime_capability") {
        return { available: true, reason: null, nodeVersion: "v22.14.0" }
      }
      if (cmd === "daemon_pair") {
        throw new Error("A daemon pairing request is already in progress.")
      }
      throw new Error(`unexpected ${cmd}`)
    })
    outcomes.length = 0
    view.rerender(
      <ReconnectHarness
        machineId="cm_local00001"
        onOutcome={(outcome) => outcomes.push(outcome)}
      />,
    )
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "already_in_progress" }])
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("syncs active account to Rust and executes silent headless cmt_ auto-pair only when online and cleanly eligible", async () => {
    mocks.machines.current = []
    mocks.onlineAccount.current = true
    const pairToken = `cmt_${"c".repeat(32)}`

    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return []
      if (cmd === "daemon_auto_pair_eligibility") {
        return {
          eligible: true,
          pairGuardBlocked: false,
          hasOwnedLocalMachine: false,
          manualStopSuppressed: false,
        }
      }
      if (cmd === "daemon_pair") {
        return { success: true, message: "This computer is connected." }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderCommunity(<AutoRestartHarness accountId="u_alice" />)
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_alice",
        authGeneration: expect.any(Number),
      })
    })
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith("u_alice")
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/pair",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()

    view.unmount()
    expect(mocks.syncDesktopActiveAccount).toHaveBeenCalledWith(null)

    // When offline / unauthenticated, auto-pair must NEVER fire.
    vi.clearAllMocks()
    resetDesktopLocalDaemonForTest()
    mocks.onlineAccount.current = false
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return []
      throw new Error(`unexpected ${cmd}`)
    })
    const offlineView = renderCommunity(<AutoRestartHarness accountId="u_bob" />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())
    offlineView.unmount()
  })

  it("awaits slow syncDesktopActiveAccount before requesting eligibility and does not poison autoPairAttemptedRef on transient null eligibility", async () => {
    mocks.machines.current = []
    mocks.onlineAccount.current = true
    const pairToken = `cmt_${"f".repeat(32)}`

    let resolveSync: (() => void) | null = null
    const events: string[] = []
    mocks.syncDesktopActiveAccount.mockImplementation((userId: string | null) => {
      events.push(`sync:start:${String(userId)}`)
      if (userId === "u_slow") {
        return new Promise<void>((resolve) => {
          resolveSync = () => {
            mocks.syncedAccount.current = { userId: "u_slow", authGeneration: 19 }
            events.push("sync:done:u_slow")
            resolve()
          }
        })
      }
      mocks.syncedAccount.current = { userId, authGeneration: 20 }
      return Promise.resolve()
    })

    let eligibilityCalls = 0
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return []
      if (cmd === "daemon_auto_pair_eligibility") {
        eligibilityCalls += 1
        events.push(`eligibility:${eligibilityCalls}`)
        if (eligibilityCalls === 1) {
          // Simulate a transient IPC failure / null eligibility on first attempt.
          throw new Error("temporary bridge startup failure")
        }
        return {
          eligible: true,
          pairGuardBlocked: false,
          hasOwnedLocalMachine: false,
          manualStopSuppressed: false,
        }
      }
      if (cmd === "daemon_pair") {
        events.push("pair")
        return { success: true, message: "This computer is connected." }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderCommunity(<AutoRestartHarness accountId="u_slow" />)

    // Flush microtasks while syncDesktopActiveAccount is still pending:
    // eligibility MUST NOT be requested yet!
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_auto_pair_eligibility")
    expect(events).toEqual(["sync:start:u_slow"])

    // Release slow account sync: first eligibility call runs strictly after sync finishes and returns null (rejected).
    await act(async () => {
      resolveSync?.()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(eligibilityCalls).toBe(1)
    })
    expect(events.indexOf("sync:done:u_slow")).toBeLessThan(events.indexOf("eligibility:1"))
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // Trigger a wake event: because the transient null eligibility did NOT poison autoPairAttemptedRef,
    // the retry fetches valid eligibility and completes auto-pair cleanly.
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_slow",
        authGeneration: 19,
      })
    })
    expect(eligibilityCalls).toBe(2)
    expect(events).toEqual([
      "sync:start:u_slow",
      "sync:done:u_slow",
      "eligibility:1",
      "eligibility:2",
      "pair",
    ])
    view.unmount()
  })

  it("defers auto-pair without minting a token or poisoning autoPairAttemptedRef while pairInProgress is true", async () => {
    mocks.machines.current = []
    mocks.onlineAccount.current = true
    const pairToken = `cmt_${"d".repeat(32)}`

    let eligibilityCalls = 0
    mocks.tauriInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") return []
      if (cmd === "daemon_auto_pair_eligibility") {
        eligibilityCalls += 1
        if (eligibilityCalls === 1) {
          return {
            eligible: false,
            pairGuardBlocked: false,
            pairInProgress: true,
            hasOwnedLocalMachine: false,
            manualStopSuppressed: false,
          }
        }
        return {
          eligible: true,
          pairGuardBlocked: false,
          pairInProgress: false,
          hasOwnedLocalMachine: false,
          manualStopSuppressed: false,
        }
      }
      if (cmd === "daemon_pair") {
        return { success: true, message: "This computer is connected." }
      }
      throw new Error(`unexpected ${cmd}`)
    })
    mocks.apiFetch.mockResolvedValueOnce({
      tokenId: pairToken,
      expiresAt: "2026-12-23T01:00:00Z",
    })

    const view = renderCommunity(<AutoRestartHarness accountId="u_busy" />)
    await waitFor(() => {
      expect(eligibilityCalls).toBe(1)
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).not.toHaveBeenCalledWith("daemon_pair", expect.anything())

    // Once the in-flight pair finishes, a subsequent wake can auto-pair cleanly.
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("daemon_pair", {
        machineKey: pairToken,
        machineId: null,
        expectedOwnerUserId: "u_busy",
        authGeneration: expect.any(Number),
      })
    })
    expect(eligibilityCalls).toBe(2)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    view.unmount()
  })
})
