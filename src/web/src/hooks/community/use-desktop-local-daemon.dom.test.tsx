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
  isLocalMachineReconnecting,
  resetDesktopLocalDaemonForTest,
  suppressLocalAutoRestart,
  type LocalDaemonMachine,
} from "@/lib/community/desktop-local-daemon"
import type { MachineSummary } from "@/hooks/community/use-machines"

const mocks = vi.hoisted(() => ({
  isTauri: { current: true },
  isDesktop: { current: true },
  tauriInvoke: vi.fn(),
  apiFetch: vi.fn(),
  refreshLocalBridgeStatus: vi.fn(),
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
  refreshLocalBridgeStatus: () => mocks.refreshLocalBridgeStatus(),
}))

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
    mocks.isTauri.current = true
    mocks.isDesktop.current = true
    mocks.complete.current = true
    mocks.observed.current = true
    mocks.machines.current = [makeMachine()]
    mocks.refreshLocalBridgeStatus.mockResolvedValue({ available: true, machineId: "cm_local00001" })
  })

  afterEach(() => {
    vi.useRealTimers()
    resetDesktopLocalDaemonForTest()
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

    // Older Desktop binary missing daemon_local_machines degrades cleanly to not_local.
    resetDesktopLocalDaemonForTest()
    mocks.tauriInvoke.mockRejectedValueOnce(new Error("command daemon_local_machines not found"))
    outcomes.length = 0
    fireEvent.click(view.getByTestId("trigger-reconnect"))
    await waitFor(() => {
      expect(outcomes).toEqual([{ status: "not_local" }])
    })
    expect(mocks.toastError).not.toHaveBeenCalled()
  })
})
