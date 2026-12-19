import nextConfigSource from "../../../../../next.config.ts?raw"
import communityShellSource from "../../../../app/c/community-shell.tsx?raw"
import shellFrameSource from "../shell-frame.tsx?raw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MACHINE_UPDATE_REQUEST_TIMEOUT_MS } from "@/lib/community/ws/machine-update-status-events"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
}))

import {
  daemonUpdateCollapseStorageKey,
  daemonUpdateRequestMachineIds,
  dispatchMachineUpdateRequests,
  eligibleDaemonUpdateMachines,
  requestMachineUpdate,
} from "./use-shell-daemon-update-controller"
import type { UserBarUpdateState } from "./user-bar-extension-state"

function update(
  values: Partial<UserBarUpdateState> = {},
): UserBarUpdateState {
  return {
    phase: "expanded",
    targetMachineIds: ["accepted", "failed", "pending"],
    acceptedMachineIds: [],
    failedMachineIds: [],
    pendingMachineIds: [],
    ...values,
  }
}

function machine(
  daemonVersion: string,
  overrides: { id?: string; status?: "online" | "offline" } = {},
) {
  return {
    id: overrides.id ?? `machine-${daemonVersion}`,
    status: overrides.status ?? "online",
    daemonVersion,
  }
}

describe("Community daemon update controller helpers", () => {
  beforeEach(() => {
    mocks.apiFetch.mockReset()
    mocks.apiFetch.mockResolvedValue({ dispatched: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses the release daemon package as the Web build target and keeps updates in ShellFrame", () => {
    expect(nextConfigSource).toContain('path.resolve(__dirname, "../daemon/package.json")')
    expect(nextConfigSource).toContain("NEXT_PUBLIC_LATEST_DAEMON_VERSION: daemonPkg.version")
    expect(communityShellSource).not.toContain("DaemonUpdateNotice")
    expect(shellFrameSource).toContain("useShellDaemonUpdateController")
  })

  it("selects only online, remotely updateable daemon releases below the target", () => {
    expect(eligibleDaemonUpdateMachines([
      machine("0.1.26"),
      machine("0.1.27"),
      machine("0.1.28"),
      machine("0.1.26", { id: "offline", status: "offline" }),
      machine("0.1.6", { id: "manual-update-only" }),
      machine(""),
      machine("dev"),
    ], "0.1.27")).toEqual([machine("0.1.26")])
    expect(eligibleDaemonUpdateMachines([machine("0.1.26")], "latest")).toEqual([])
  })

  it("applies a 15s timeout AbortSignal and composes caller cancellation in requestMachineUpdate", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout")
    await requestMachineUpdate("machine-1")

    expect(timeoutSpy).toHaveBeenCalledWith(MACHINE_UPDATE_REQUEST_TIMEOUT_MS)
    expect(MACHINE_UPDATE_REQUEST_TIMEOUT_MS).toBe(15_000)
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/machine-1/update",
      expect.objectContaining({
        method: "POST",
        signal: expect.any(AbortSignal),
      }),
    )

    const controller = new AbortController()
    await requestMachineUpdate("machine-2", { signal: controller.signal })
    const secondCallSignal = mocks.apiFetch.mock.calls[1]?.[1]?.signal as AbortSignal
    expect(secondCallSignal.aborted).toBe(false)
    controller.abort("cancelled")
    expect(secondCallSignal.aborted).toBe(true)
  })

  it("scopes the collapsed preference by viewer and target daemon version", () => {
    expect(daemonUpdateCollapseStorageKey("user-1", "0.1.35")).toBe(
      "alook:daemon-update-collapsed:user-1:0.1.35",
    )
  })

  it("dispatches every initial target except accepted or pending Machines", () => {
    expect(daemonUpdateRequestMachineIds(update({
      acceptedMachineIds: ["accepted"],
      pendingMachineIds: ["pending"],
    }), ["accepted", "failed", "pending"])).toEqual(["failed"])
  })

  it("retries only failed Machines that remain eligible", () => {
    expect(daemonUpdateRequestMachineIds(update({
      phase: "retry",
      acceptedMachineIds: ["accepted"],
      failedMachineIds: ["failed", "completed"],
    }), ["accepted", "failed"])).toEqual(["failed"])
  })

  it("preserves accepted and failed request outcomes without short-circuiting", async () => {
    const requestUpdate = vi.fn(async (machineId: string) => {
      if (machineId === "failed") throw new Error("offline race")
    })
    await expect(dispatchMachineUpdateRequests(
      ["accepted", "failed", "accepted-2"],
      requestUpdate,
    )).resolves.toEqual({
      acceptedMachineIds: ["accepted", "accepted-2"],
      failedMachineIds: ["failed"],
    })
    expect(requestUpdate.mock.calls).toEqual([
      ["accepted"],
      ["failed"],
      ["accepted-2"],
    ])
  })
})
