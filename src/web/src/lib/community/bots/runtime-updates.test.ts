import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY, WS_EVENTS } from "@alook/shared"
import {
  applyRuntimeUpdateStatusEvent,
  canTriggerOneClickRuntimeUpdate,
  clearInFlightRuntimeUpdatesForMachine,
  clearRuntimeUpdateEntry,
  clearSucceededRuntimeUpdates,
  countUpgradableRuntimes,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getRuntimeUpdateEntry,
  getRuntimeUpdateStore,
  hasOnlineMachineWithRuntimes,
  isRuntimeUpdateEntryExpired,
  reconcileRuntimeUpdatesFromMachine,
  selectBatchUpgradableRuntimes,
  selectUpgradableMachineRuntimes,
  type MachineWithOptionalCapabilities,
} from "./runtime-updates"
import { handleRuntimeUpdateStatus } from "@/lib/community/ws/presence-machine-events"

function makeMachine(
  overrides: Partial<MachineWithOptionalCapabilities> & { id: string },
): MachineWithOptionalCapabilities {
  return {
    hostname: `${overrides.id}.local`,
    displayName: overrides.displayName ?? overrides.id,
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.1.95",
    status: "online",
    lastSeenAt: "2026-12-14T10:00:00.000Z",
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-14T10:00:00.000Z",
    ...overrides,
  }
}

describe("runtime-update-store & WS status dispatch", () => {
  it("tracks queued -> updating -> succeeded transitions via handleRuntimeUpdateStatus", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "claude",
      requestId: "req-1",
      status: "queued",
      previousVersion: "1.0.2",
    })
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toEqual({
      status: "queued",
      requestId: "req-1",
      previousVersion: "1.0.2",
      newVersion: undefined,
      errorCode: undefined,
      errorMessage: undefined,
    })

    handleRuntimeUpdateStatus(
      {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-1",
        machineId: "m1",
        runtimeId: "claude",
        status: "updating",
      },
      { queryClient: client },
    )
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toEqual({
      status: "updating",
      requestId: "req-1",
      previousVersion: "1.0.2",
      newVersion: undefined,
      errorCode: undefined,
      errorMessage: undefined,
    })

    // Out-of-order queued frame for the same request must not regress updating.
    handleRuntimeUpdateStatus(
      {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-1",
        machineId: "m1",
        runtimeId: "claude",
        status: "queued",
      },
      { queryClient: client },
    )
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")?.status).toBe("updating")

    handleRuntimeUpdateStatus(
      {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-1",
        machineId: "m1",
        runtimeId: "claude",
        status: "succeeded",
        newVersion: "1.0.5",
      },
      { queryClient: client },
    )
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toEqual({
      status: "succeeded",
      requestId: "req-1",
      previousVersion: "1.0.2",
      newVersion: "1.0.5",
      errorCode: undefined,
      errorMessage: undefined,
    })

    clearRuntimeUpdateEntry(client, "m1", "claude")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toBeUndefined()
  })

  it("ignores stale terminal events from an older requestId when a retry is active", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-2",
      status: "queued",
      previousVersion: "1.1.0",
    })

    applyRuntimeUpdateStatusEvent(client, {
      type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
      requestId: "req-1",
      machineId: "m1",
      runtimeId: "opencode",
      status: "failed",
      errorCode: "TIMEOUT",
      errorMessage: "Timed out",
    })

    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")).toEqual({
      status: "queued",
      requestId: "req-2",
      previousVersion: "1.1.0",
      newVersion: undefined,
      errorCode: undefined,
      errorMessage: undefined,
    })

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-2",
      status: "failed",
      errorCode: "EXIT_NONZERO",
      errorMessage: "npm exited with code 1",
    })
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")?.status).toBe("failed")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")?.errorMessage).toBe(
      "npm exited with code 1",
    )

    // A new requestId arriving directly at "updating" (missed "queued") clears stale version fields.
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-2",
      status: "succeeded",
      newVersion: "1.2.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-3",
      status: "updating",
      previousVersion: "1.2.0",
    })
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")).toEqual({
      status: "updating",
      requestId: "req-3",
      previousVersion: "1.2.0",
      newVersion: undefined,
      errorCode: undefined,
      errorMessage: undefined,
    })
  })

  it("treats a succeeded entry as expired when a newer latestVersion arrives and clears succeeded entries cleanly", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "claude",
      requestId: "req-1",
      status: "succeeded",
      previousVersion: "1.0.2",
      newVersion: "1.0.5",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "codex-cli",
      requestId: "req-2",
      status: "updating",
      previousVersion: "0.14.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-3",
      status: "failed",
      previousVersion: "1.1.0",
      errorMessage: "network error",
    })

    expect(isRuntimeUpdateEntryExpired(store.get().get("m1:claude"), "1.0.5")).toBe(false)
    expect(isRuntimeUpdateEntryExpired(store.get().get("m1:claude"), "1.0.6")).toBe(true)
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.5")?.status).toBe("succeeded")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.6")).toBeUndefined()

    const machines = [
      makeMachine({
        id: "m1",
        displayName: "Work MacBook",
        status: "online",
        availableRuntimes: [
          { id: "claude", version: "1.0.5", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        ],
      }),
    ]
    const upgradable = selectUpgradableMachineRuntimes(machines, { claude: "1.0.6" })
    const batch = selectBatchUpgradableRuntimes(upgradable, store.get())
    expect(batch.inFlightCount).toBe(0)
    expect(batch.targets).toEqual([
      { machineId: "m1", runtimeId: "claude", previousVersion: "1.0.5" },
    ])

    clearSucceededRuntimeUpdates(client)
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toBeUndefined()
    expect(getRuntimeUpdateEntry(store.get(), "m1", "codex-cli")?.status).toBe("updating")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")?.status).toBe("failed")
  })

  it("clears only in-flight queued/updating entries for an offline machine", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "claude",
      requestId: "req-1",
      status: "updating",
      previousVersion: "1.0.2",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "codex-cli",
      requestId: "req-2",
      status: "queued",
      previousVersion: "0.14.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "pi",
      requestId: "req-3",
      status: "succeeded",
      previousVersion: "2.3.0",
      newVersion: "2.4.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-4",
      status: "failed",
      previousVersion: "1.1.0",
      errorMessage: "boom",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m2",
      runtimeId: "claude",
      requestId: "req-5",
      status: "updating",
      previousVersion: "1.0.2",
    })

    clearInFlightRuntimeUpdatesForMachine(client, "m1")

    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toBeUndefined()
    expect(getRuntimeUpdateEntry(store.get(), "m1", "codex-cli")).toBeUndefined()
    expect(getRuntimeUpdateEntry(store.get(), "m1", "pi")?.status).toBe("succeeded")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")?.status).toBe("failed")
    expect(getRuntimeUpdateEntry(store.get(), "m2", "claude")?.status).toBe("updating")
  })

  it("reconciles in-flight updates when machine snapshots advance versions, drop runtimes, or go offline", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)

    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "claude",
      requestId: "req-claude",
      status: "updating",
      previousVersion: "1.0.2",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "codex-cli",
      requestId: "req-codex",
      status: "updating",
      previousVersion: "0.14.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "opencode",
      requestId: "req-opencode",
      status: "queued",
      previousVersion: "1.1.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m1",
      runtimeId: "pi",
      requestId: "req-pi",
      status: "updating",
      previousVersion: "2.3.0",
    })

    reconcileRuntimeUpdatesFromMachine(client, {
      id: "m1",
      status: "online",
      availableRuntimes: [
        { id: "claude", version: "1.0.5", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "pi", version: "2.3.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
      ],
    })

    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")).toEqual({
      status: "succeeded",
      requestId: "req-claude",
      previousVersion: "1.0.2",
      newVersion: "1.0.5",
      errorCode: undefined,
      errorMessage: undefined,
    })
    expect(getRuntimeUpdateEntry(store.get(), "m1", "codex-cli")?.status).toBe("updating")
    expect(getRuntimeUpdateEntry(store.get(), "m1", "opencode")).toBeUndefined()
    expect(getRuntimeUpdateEntry(store.get(), "m1", "pi")).toBeUndefined()

    reconcileRuntimeUpdatesFromMachine(client, {
      id: "m1",
      status: "offline",
      availableRuntimes: [
        { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
      ],
    })

    expect(getRuntimeUpdateEntry(store.get(), "m1", "codex-cli")).toBeUndefined()
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude")?.status).toBe("succeeded")
  })
})

describe("runtime-updates selectors", () => {
  it("enables latest-version check only when an online machine has a supported auto-updatable runtime", () => {
    expect(hasOnlineMachineWithRuntimes([])).toBe(false)
    expect(
      hasOnlineMachineWithRuntimes([
        makeMachine({
          id: "m1",
          status: "offline",
          availableRuntimes: [{ id: "claude", status: "healthy", updateCapability: "supported" }],
        }),
      ]),
    ).toBe(false)
    expect(hasOnlineMachineWithRuntimes([makeMachine({ id: "m1", status: "online", availableRuntimes: [] })])).toBe(false)
    expect(
      hasOnlineMachineWithRuntimes([
        makeMachine({
          id: "m1",
          status: "online",
          availableRuntimes: [
            { id: "opencode", status: "healthy", updateCapability: "manual" },
            { id: "cursor", status: "healthy", updateCapability: "app_managed" },
          ],
        }),
      ]),
    ).toBe(false)
    expect(
      hasOnlineMachineWithRuntimes([
        makeMachine({
          id: "m1",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy", updateCapability: "supported" }],
        }),
      ]),
    ).toBe(true)
  })

  it("gates one-click updates on online status, supported capability, and optional machine capabilities", () => {
    const supported = { id: "claude", version: "1.0.2", status: "healthy" as const, installMethod: "npm" as const, updateCapability: "supported" as const }
    expect(canTriggerOneClickRuntimeUpdate(supported, { machineOnline: true })).toBe(true)
    expect(canTriggerOneClickRuntimeUpdate(supported, { machineOnline: false })).toBe(false)
    expect(canTriggerOneClickRuntimeUpdate(supported, { machineOnline: true, capabilities: [RUNTIME_UPDATE_CAPABILITY] })).toBe(true)
    expect(canTriggerOneClickRuntimeUpdate(supported, { machineOnline: true, capabilities: ["other-cap"] })).toBe(false)
    expect(canTriggerOneClickRuntimeUpdate({ ...supported, updateCapability: "manual" }, { machineOnline: true })).toBe(false)
    expect(canTriggerOneClickRuntimeUpdate({ ...supported, updateCapability: "app_managed" }, { machineOnline: true })).toBe(false)
  })

  it("selects strictly supported healthy upgradable CLIs on online machines and skips manual/app_managed", () => {
    const machines = [
      makeMachine({
        id: "m_offline",
        displayName: "Offline Box",
        status: "offline",
        availableRuntimes: [
          { id: "claude", version: "1.0.0", status: "healthy", updateCapability: "supported" },
        ],
      }),
      makeMachine({
        id: "m_online",
        displayName: "Work MacBook",
        status: "online",
        availableRuntimes: [
          { id: "claude", version: "1.0.2", status: "healthy", installMethod: "npm", updateCapability: "supported" },
          { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
          { id: "cursor", version: "0.48.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
          { id: "pi", version: "2.4.0", status: "healthy", installMethod: "pnpm", updateCapability: "supported" },
          { id: "codex-cli", version: "0.10.0", status: "unhealthy", updateCapability: "supported" },
        ],
      }),
    ]
    const latest = {
      claude: "1.0.5",
      opencode: "1.3.1",
      cursor: "0.50.0",
      pi: "2.4.0",
      "codex-cli": "0.15.2",
    }

    const result = selectUpgradableMachineRuntimes(machines, latest)
    expect(result).toHaveLength(1)
    expect(result[0]?.machine.id).toBe("m_online")
    expect(countUpgradableRuntimes(result)).toBe(1)
    expect(result[0]?.runtimes.map((item) => item.runtime.id)).toEqual(["claude"])
  })

  it("selectBatchUpgradableRuntimes returns only eligible supported idle/failed targets and counts in-flight items", () => {
    const client = new QueryClient()
    const machines = [
      makeMachine({
        id: "m1",
        displayName: "Work MacBook",
        status: "online",
        availableRuntimes: [
          { id: "claude", version: "1.0.2", status: "healthy", installMethod: "npm", updateCapability: "supported" },
          { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
          { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
          { id: "pi", version: "2.3.0", status: "healthy", installMethod: "pnpm", updateCapability: "supported" },
          { id: "cursor", version: "0.48.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
        ],
      }),
      makeMachine({
        id: "m2",
        displayName: "Studio Linux",
        status: "online",
        availableRuntimes: [
          { id: "opencode", version: "1.1.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        ],
      }),
    ]
    const latest = {
      claude: "1.0.5",
      "codex-cli": "0.15.2",
      opencode: "1.3.1",
      pi: "2.4.0",
      cursor: "0.50.0",
    }

    // codex-cli is already updating; pi already succeeded; Studio Linux opencode failed (eligible for retry).
    applyRuntimeUpdateStatusEvent(client, {
      type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
      requestId: "req-codex",
      machineId: "m1",
      runtimeId: "codex-cli",
      status: "updating",
    })
    applyRuntimeUpdateStatusEvent(client, {
      type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
      requestId: "req-pi",
      machineId: "m1",
      runtimeId: "pi",
      status: "succeeded",
      newVersion: "2.4.0",
    })
    applyRuntimeUpdateStatusEvent(client, {
      machineId: "m2",
      runtimeId: "opencode",
      requestId: null,
      status: "failed",
      errorMessage: "transient network error",
    })

    const upgradable = selectUpgradableMachineRuntimes(machines, latest)
    const batch = selectBatchUpgradableRuntimes(upgradable, getRuntimeUpdateStore(client).get())
    expect(batch.inFlightCount).toBe(1)
    expect(batch.targets).toEqual([
      { machineId: "m2", runtimeId: "opencode", previousVersion: "1.1.0" },
      { machineId: "m1", runtimeId: "claude", previousVersion: "1.0.2" },
    ])
  })

  it("formats runtime versions and install method labels cleanly", () => {
    expect(formatRuntimeVersion("1.0.2")).toBe("v1.0.2")
    expect(formatRuntimeVersion("v1.0.2")).toBe("v1.0.2")
    expect(formatRuntimeVersion("V1.0.2-beta.1")).toBe("v1.0.2-beta.1")
    expect(formatRuntimeVersion("1.0.2 (Claude Code)")).toBe("v1.0.2")
    expect(formatRuntimeVersion("")).toBeNull()
    expect(formatRuntimeVersion(null)).toBeNull()

    expect(formatInstallMethodLabel("npm")).toBe("Installed via npm")
    expect(formatInstallMethodLabel("pnpm")).toBe("Installed via pnpm")
    expect(formatInstallMethodLabel("brew")).toBe("Installed via Homebrew")
    expect(formatInstallMethodLabel("native")).toBe("Installed natively")
    expect(formatInstallMethodLabel("app_managed")).toBe("Managed by its desktop app")
    expect(formatInstallMethodLabel("unknown")).toBeNull()
    expect(formatInstallMethodLabel(undefined)).toBeNull()
  })
})
