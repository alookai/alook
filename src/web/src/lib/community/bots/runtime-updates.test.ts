import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY, WS_EVENTS } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { handleRuntimeUpdateStatus } from "@/lib/community/ws/presence-machine-events"
import {
  applyRuntimeUpdateStatusEvent,
  canTriggerOneClickRuntimeUpdate,
  clearRuntimeUpdatesForMachine,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getRuntimeUpdateStore,
  hasOnlineMachineWithRuntimes,
  reconcileRuntimeUpdatesFromMachine,
  runtimeUpdateKey,
  selectBatchUpgradableRuntimes,
  selectUpgradableMachineRuntimes,
  type MachineWithOptionalCapabilities,
} from "./runtime-updates"

function makeMachine(overrides: Partial<MachineWithOptionalCapabilities> & { id: string }): MachineWithOptionalCapabilities {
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

describe("runtime-updates store & reconciliation", () => {
  it("tracks queued -> updating -> failed and clears on succeeded so server state stays single source of truth", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)
    const key = runtimeUpdateKey("m1", "claude")

    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "claude", status: "queued" })
    expect(store.get().get(key)).toEqual({ status: "queued" })

    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-1", machineId: "m1", runtimeId: "claude", status: "updating" },
      { queryClient: client },
    )
    expect(store.get().get(key)).toEqual({ status: "updating" })

    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-1", machineId: "m1", runtimeId: "claude", status: "failed", errorMessage: "npm exit 1" },
      { queryClient: client },
    )
    expect(store.get().get(key)).toEqual({ status: "failed", errorMessage: "npm exit 1" })

    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-2", machineId: "m1", runtimeId: "claude", status: "succeeded", newVersion: "1.0.5" },
      { queryClient: client },
    )
    expect(store.get().get(key)).toBeUndefined()
  })

  it("clears entries when machine goes offline, runtime catches up to latest, disappears, or becomes unhealthy", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)
    client.setQueryData(communityKeys.runtimeLatestVersions(), {
      versions: { claude: "1.0.5", "codex-cli": "0.15.2", opencode: "1.3.1" },
      fetchedAt: "2026-12-14T10:00:00.000Z",
    })

    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "claude", status: "updating" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "codex-cli", status: "queued" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "opencode", status: "updating" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m2", runtimeId: "claude", status: "updating" })

    reconcileRuntimeUpdatesFromMachine(client, {
      id: "m1",
      status: "online",
      availableRuntimes: [
        { id: "claude", version: "1.0.5", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
      ],
    })
    expect(store.get().get("m1:claude")).toBeUndefined()
    expect(store.get().get("m1:opencode")).toBeUndefined()
    expect(store.get().get("m1:codex-cli")?.status).toBe("queued")
    expect(store.get().get("m2:claude")?.status).toBe("updating")

    reconcileRuntimeUpdatesFromMachine(client, { id: "m1", status: "offline", availableRuntimes: [] })
    expect(store.get().get("m1:codex-cli")).toBeUndefined()
    expect(store.get().get("m2:claude")?.status).toBe("updating")

    clearRuntimeUpdatesForMachine(client, "m2")
    expect(store.get().size).toBe(0)
  })
})

describe("runtime-updates selectors & formatters", () => {
  it("formats versions and install method labels cleanly", () => {
    expect(formatRuntimeVersion("1.0.5")).toBe("v1.0.5")
    expect(formatRuntimeVersion("v2.1.0-beta.1")).toBe("v2.1.0-beta.1")
    expect(formatRuntimeVersion(null)).toBeNull()
    expect(formatInstallMethodLabel("npm")).toBe("Installed via npm")
    expect(formatInstallMethodLabel("brew")).toBe("Installed via Homebrew")
    expect(formatInstallMethodLabel("unknown")).toBeNull()
  })

  it("selects only online, healthy, supported, outdated runtimes and skips in-flight entries in batch selection", () => {
    const online = makeMachine({
      id: "m1",
      displayName: "Work MacBook",
      capabilities: [RUNTIME_UPDATE_CAPABILITY],
      availableRuntimes: [
        { id: "claude", version: "1.0.2", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
        { id: "cursor", version: "0.48.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
        { id: "pi", version: "2.4.0", status: "healthy", installMethod: "pnpm", updateCapability: "supported" },
      ],
    })
    const offline = makeMachine({
      id: "m2",
      status: "offline",
      availableRuntimes: [{ id: "claude", version: "1.0.0", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
    })
    const oldDaemon = makeMachine({
      id: "m3",
      capabilities: [],
      availableRuntimes: [{ id: "claude", version: "1.0.0", status: "healthy", installMethod: "npm", updateCapability: "supported" }],
    })

    expect(canTriggerOneClickRuntimeUpdate(online.availableRuntimes![0]!, { machineOnline: true, capabilities: [RUNTIME_UPDATE_CAPABILITY] })).toBe(true)
    expect(canTriggerOneClickRuntimeUpdate(online.availableRuntimes![0]!, { machineOnline: true, capabilities: [] })).toBe(false)
    expect(hasOnlineMachineWithRuntimes([offline, oldDaemon])).toBe(false)
    expect(hasOnlineMachineWithRuntimes([offline, online])).toBe(true)

    const upgradable = selectUpgradableMachineRuntimes([online, offline, oldDaemon], {
      claude: "1.0.5",
      "codex-cli": "0.15.2",
      opencode: "1.3.1",
      cursor: "0.50.0",
      pi: "2.4.0",
    })
    expect(upgradable).toHaveLength(1)
    expect(upgradable[0]!.runtimes.map((r) => r.runtime.id)).toEqual(["claude", "codex-cli"])

    const states = new Map([["m1:codex-cli", { status: "updating" as const }]])
    expect(selectBatchUpgradableRuntimes(upgradable, states)).toEqual({
      targets: [{ machineId: "m1", runtimeId: "claude" }],
      inFlightCount: 1,
    })
  })
})
