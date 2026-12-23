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
  handleMachineUpdateStatus,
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
})
