import staticContractInput0 from "../../../next.config.ts?raw"
import staticContractInput1 from "../../app/c/community-shell.tsx?raw"
import staticContractInput2 from "../community/shell/shell-frame.tsx?raw"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: mocks.apiFetch,
}))

import {
  MACHINE_UPDATE_REQUEST_TIMEOUT_MS,
  daemonUpdateStorageKey,
  eligibleDaemonUpdateMachines,
  requestMachineUpdate,
} from "./daemon-update-notice"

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

describe("daemon-update-notice helpers", () => {
  beforeEach(() => {
    mocks.apiFetch.mockReset()
    mocks.apiFetch.mockResolvedValue({ dispatched: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses the release daemon package as the Web build target", () => {
    expect(staticContractInput0).toContain('path.resolve(__dirname, "../daemon/package.json")')
    expect(staticContractInput0).toContain("NEXT_PUBLIC_LATEST_DAEMON_VERSION: daemonPkg.version")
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

  it("scopes the legacy storage key by userId", () => {
    expect(daemonUpdateStorageKey("user-1")).toBe("alook:daemon-update-check:user-1")
  })

  it("keeps daemon updates in the Community shell after legacy notice retirement", () => {
    expect(staticContractInput1).not.toContain("DaemonUpdateNotice")
    expect(staticContractInput2).toContain("useShellDaemonUpdateController")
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
})
