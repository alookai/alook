import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  reportClientError: vi.fn(),
}))

vi.mock("@alook/shared/client-errors/collector", () => ({
  reportClientError: (...args: unknown[]) => mocks.reportClientError(...args),
}))

import {
  DAEMON_UPDATE_TIMEOUT_MS,
  beginMachineUpdates,
  clearMachineUpdates,
  formatMachineUpdateRequestError,
  getMachineUpdateSnapshot,
  handleMachineUpdateStatus,
  reconcileMachineUpdates,
  settleMachineUpdates,
} from "./machine-update-status-events"

describe("machine-update-status-events Web telemetry", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
    mocks.reportClientError.mockReset()
    vi.unstubAllGlobals()
  })

  it("emits zero-PII low-severity daemon_update_outcome on failed and rolled_back WS events without leaking machineId", () => {
    const qc = new QueryClient()
    beginMachineUpdates(qc, [{ id: "cm_secret_machine_1", daemonVersion: "0.1.114" }])

    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_secret_machine_1",
        phase: "rolled_back",
        code: "rollback_ready",
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )

    expect(mocks.reportClientError).toHaveBeenCalledWith(
      "Daemon update outcome",
      expect.objectContaining({
        kind: "daemon_update_outcome",
        boundary: "machine_update",
        code: "rollback_ready",
        noStack: true,
        breadcrumbs: [],
        force: true,
        state: expect.objectContaining({
          updateOutcome: "rolled_back",
          fromVersion: "0.1.114",
          durationMs: expect.any(Number),
        }),
      }),
    )
    const serialized = JSON.stringify(mocks.reportClientError.mock.calls)
    expect(serialized).not.toContain("cm_secret_machine_1")
    expect(serialized).not.toContain("u_alice")
    clearMachineUpdates(qc)
  })

  it("P1-5: clears failed entries after manual upgrade without emitting a false-positive updated event, and enforces CLIENT_ERROR_SEMVER_RE + <= 32 chars", () => {
    const qc = new QueryClient()
    const reqId = beginMachineUpdates(qc, [
      { id: "cm_failed_1", daemonVersion: "0.1.113" },
      { id: "cm_active_1", daemonVersion: "v0.1.113" },
      { id: "cm_active_2", daemonVersion: "0.1.113-rc.1" },
      { id: "cm_active_3", daemonVersion: "100000000000.100000000000.100000000000" },
    ])
    settleMachineUpdates(qc, reqId, ["cm_active_1", "cm_active_2", "cm_active_3"], ["cm_failed_1"])

    reconcileMachineUpdates(
      qc,
      [
        { id: "cm_failed_1", daemonVersion: "0.1.115" },
        { id: "cm_active_1", daemonVersion: "0.1.115" },
        { id: "cm_active_2", daemonVersion: "0.1.115" },
        { id: "cm_active_3", daemonVersion: "0.1.115" },
      ],
      "0.1.115",
    )

    expect(getMachineUpdateSnapshot(qc).size).toBe(0)

    // Only the 3 active entries emit "updated"; the previously failed entry does NOT!
    expect(mocks.reportClientError).toHaveBeenCalledTimes(3)
    // cm_active_1 had non-CLIENT_ERROR_SEMVER_RE fromVersion ("v0.1.113") -> omitted, valid toVersion preserved!
    const firstState = mocks.reportClientError.mock.calls[0]?.[1]?.state as Record<string, unknown>
    expect(firstState.updateOutcome).toBe("updated")
    expect(firstState.fromVersion).toBeUndefined()
    expect(firstState.toVersion).toBe("0.1.115")

    // cm_active_2 had valid prerelease CLIENT_ERROR_SEMVER_RE <= 32 chars -> preserved!
    expect(mocks.reportClientError).toHaveBeenNthCalledWith(
      2,
      "Daemon update outcome",
      expect.objectContaining({
        state: expect.objectContaining({
          updateOutcome: "updated",
          fromVersion: "0.1.113-rc.1",
          toVersion: "0.1.115",
        }),
      }),
    )

    // cm_active_3 had > 32-char numeric semver fromVersion -> omitted, while valid toVersion is kept!
    const thirdState = mocks.reportClientError.mock.calls[2]?.[1]?.state as Record<string, unknown>
    expect(thirdState.fromVersion).toBeUndefined()
    expect(thirdState.toVersion).toBe("0.1.115")

    clearMachineUpdates(qc)
  })

  it("keeps 30s headroom above daemon 180s helper timeout and suppresses duplicate WS failed reporting on the same attempt while keeping post-reload and retry reporting", () => {
    expect(DAEMON_UPDATE_TIMEOUT_MS).toBe(210_000)
    expect(DAEMON_UPDATE_TIMEOUT_MS).toBeGreaterThan(180_000)

    const qc = new QueryClient()
    beginMachineUpdates(qc, [{ id: "cm_slow_win_1", daemonVersion: "0.1.114" }])

    // First failure reports once.
    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_slow_win_1",
        phase: "failed",
        code: "helper_timeout",
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)

    // Duplicate WS failed arrives for the same failed attempt -> updates UI reason text WITHOUT double-reporting!
    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_slow_win_1",
        phase: "failed",
        code: "network_error",
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )
    expect(mocks.reportClientError).toHaveBeenCalledTimes(1)
    expect(getMachineUpdateSnapshot(qc).get("cm_slow_win_1")).toMatchObject({
      phase: "failed",
      reason: "Network error while downloading the update. Check your connection and try again.",
    })

    // Post-reload WS rollback_ready with no tracked entry (current === undefined) MUST still report!
    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_post_reload_2",
        phase: "rolled_back",
        code: "rollback_ready",
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )
    expect(mocks.reportClientError).toHaveBeenCalledTimes(2)
    expect(mocks.reportClientError).toHaveBeenLastCalledWith(
      "Daemon update outcome",
      expect.objectContaining({
        kind: "daemon_update_outcome",
        code: "rollback_ready",
        state: expect.objectContaining({ updateOutcome: "rolled_back" }),
      }),
    )

    // Starting a fresh update attempt clears outcomeReported so a subsequent failure reports cleanly.
    beginMachineUpdates(qc, [{ id: "cm_slow_win_1", daemonVersion: "0.1.114" }])
    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_slow_win_1",
        phase: "failed",
        code: "update_failed",
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )
    expect(mocks.reportClientError).toHaveBeenCalledTimes(3)
    expect(mocks.reportClientError).toHaveBeenLastCalledWith(
      "Daemon update outcome",
      expect.objectContaining({
        kind: "daemon_update_outcome",
        code: "update_failed",
        state: expect.objectContaining({ updateOutcome: "failed" }),
      }),
    )
    for (const code of [
      "minisign_failed",
      "sha256_mismatch",
      "size_mismatch",
      "downgrade_rejected",
      "slot_health_failed",
      "slot_lock_timeout",
    ] as const) {
      beginMachineUpdates(qc, [{ id: `cm_${code}`, daemonVersion: "0.1.114" }])
      handleMachineUpdateStatus(
        { type: "community:machine.update_status", machineId: `cm_${code}`, phase: "failed", code },
        { queryClient: qc, accountId: "u_alice" } as never,
      )
      expect(getMachineUpdateSnapshot(qc).get(`cm_${code}`)?.reason).toBeTruthy()
      expect(mocks.reportClientError).toHaveBeenLastCalledWith(
        "Daemon update outcome",
        expect.objectContaining({ kind: "daemon_update_outcome", code }),
      )
    }
    // P1-6: unknown future status codes fall back cleanly without throwing or leaving UI stuck
    beginMachineUpdates(qc, [{ id: "cm_future_code", daemonVersion: "0.1.114" }])
    handleMachineUpdateStatus(
      {
        type: "community:machine.update_status",
        machineId: "cm_future_code",
        phase: "failed",
        code: "future_unknown_code" as never,
      },
      { queryClient: qc, accountId: "u_alice" } as never,
    )
    expect(getMachineUpdateSnapshot(qc).get("cm_future_code")?.reason).toContain("Update didn’t finish")
    clearMachineUpdates(qc)
  })

  it("localizes every daemon update status code and request error helper across locales", () => {
    const qc = new QueryClient()
    const codes = [
      "permission_denied",
      "not_newer",
      "npm_not_found",
      "network_error",
      "helper_timeout",
      "ownership_mismatch",
      "node_unsupported",
      "rollback_ready",
      "replacement_failed",
      "minisign_failed",
      "sha256_mismatch",
      "size_mismatch",
      "downgrade_rejected",
      "slot_health_failed",
      "slot_lock_timeout",
      "helper_started",
      "update_failed",
    ] as const
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      for (const code of codes) {
        const machineId = `cm_${locale}_${code}`
        beginMachineUpdates(qc, [{ id: machineId, daemonVersion: "0.1.114" }])
        handleMachineUpdateStatus(
          { type: "community:machine.update_status", machineId, phase: "failed", code },
          { queryClient: qc, accountId: "u_alice" } as never,
        )
        expect(getMachineUpdateSnapshot(qc).get(machineId)?.reason?.length).toBeGreaterThan(0)
      }
      expect(formatMachineUpdateRequestError({ name: "TimeoutError" })).toBe(
        m.community_machines_update_err_request_timeout(),
      )
      expect(formatMachineUpdateRequestError(null)).toBe(
        m.community_machines_update_err_not_started(),
      )
      expect(formatMachineUpdateRequestError({ domainCode: "daemon_upgrade_required" })).toBe(
        m.community_machines_err_update_manual(),
      )
      expect(formatMachineUpdateRequestError({ domainCode: "machine_offline" })).toBe(
        m.community_machines_err_offline(),
      )
    }
    clearMachineUpdates(qc)
  })
})
