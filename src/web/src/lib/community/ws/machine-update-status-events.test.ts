import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  reportClientError: vi.fn(),
}))

vi.mock("@alook/shared/client-errors/collector", () => ({
  reportClientError: (...args: unknown[]) => mocks.reportClientError(...args),
}))

import {
  beginMachineUpdates,
  clearMachineUpdates,
  getMachineUpdateSnapshot,
  handleMachineUpdateStatus,
  reconcileMachineUpdates,
  settleMachineUpdates,
} from "./machine-update-status-events"

describe("machine-update-status-events Web telemetry", () => {
  afterEach(() => {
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
})
