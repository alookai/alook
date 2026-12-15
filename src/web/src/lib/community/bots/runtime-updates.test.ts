import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY, WS_EVENTS } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { handleRuntimeUpdateStatus } from "@/lib/community/ws/presence-machine-events"
import {
  applyRuntimeUpdateStatusEvent,
  canTriggerOneClickRuntimeUpdate,
  clearRuntimeUpdatesForMachine,
  formatInstallMethodLabel,
  formatRuntimeVersion,
  getManualRuntimeUpdateCommand,
  getRuntimeUpdateEntry,
  getRuntimeUpdateStore,
  hasOnlineMachineWithRuntimes,
  isEntryStaleInFlight,
  reconcileRuntimeUpdatesFromMachine,
  RUNTIME_UPDATE_IN_FLIGHT_STALE_MS,
  runtimeUpdateKey,
  selectBatchUpgradableRuntimes,
  selectUpgradableMachineRuntimes,
  type MachineWithOptionalCapabilities,
} from "./runtime-updates"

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

describe("runtime-updates store & reconciliation", () => {
  it("guards monotonic status transitions, ignores stale requestId terminal frames, and holds succeeded until server catches up", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)
    const key = runtimeUpdateKey("m1", "claude")

    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "claude", requestId: "req-1", status: "queued" })
    expect(store.get().get(key)).toEqual({ status: "queued", requestId: "req-1", updatedAt: expect.any(Number) })

    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-1", machineId: "m1", runtimeId: "claude", status: "updating" },
      { queryClient: client },
    )
    expect(store.get().get(key)).toEqual({ status: "updating", requestId: "req-1", updatedAt: expect.any(Number) })

    // Out-of-order queued frame for same requestId must not regress updating.
    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-1", machineId: "m1", runtimeId: "claude", status: "queued" },
      { queryClient: client },
    )
    expect(store.get().get(key)?.status).toBe("updating")

    // Stale failed frame from an older requestId must not clobber active req-1.
    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-old", machineId: "m1", runtimeId: "claude", status: "failed", errorMessage: "stale error" },
      { queryClient: client },
    )
    expect(store.get().get(key)?.status).toBe("updating")

    // Succeeded holds briefly so UI does not flash back to "Update" before community:machine.updated lands.
    handleRuntimeUpdateStatus(
      { type: WS_EVENTS.RUNTIME_UPDATE_STATUS, requestId: "req-1", machineId: "m1", runtimeId: "claude", status: "succeeded", newVersion: "1.0.5" },
      { queryClient: client },
    )
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.5")).toEqual({
      status: "succeeded",
      requestId: "req-1",
      updatedAt: expect.any(Number),
      newVersion: "1.0.5",
    })
    // If a newer latestVersion (1.0.6) ships later, stale succeeded auto-expires.
    expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.6")).toBeUndefined()
  })

  it("clears entries when machine goes offline, runtime catches up to latest, disappears, or becomes unhealthy", () => {
    const client = new QueryClient()
    const store = getRuntimeUpdateStore(client)
    client.setQueryData(communityKeys.runtimeLatestVersions(), {
      versions: { claude: "1.0.5", "codex-cli": "0.15.2", opencode: "1.3.1" },
      fetchedAt: "2026-12-14T10:00:00.000Z",
    })

    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "claude", requestId: "req-1", status: "succeeded", newVersion: "1.0.5" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "codex-cli", requestId: "req-2", status: "queued" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m1", runtimeId: "opencode", requestId: "req-3", status: "updating" })
    applyRuntimeUpdateStatusEvent(client, { machineId: "m2", runtimeId: "claude", requestId: "req-4", status: "updating" })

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

  it("expires stale in-flight entries after >180s so dropped terminal WS frames never wedge Updating…", () => {
    vi.useFakeTimers()
    try {
      const start = new Date("2026-12-15T05:00:00.000Z").getTime()
      vi.setSystemTime(start)
      const client = new QueryClient()
      const store = getRuntimeUpdateStore(client)

      applyRuntimeUpdateStatusEvent(client, {
        machineId: "m1",
        runtimeId: "claude",
        requestId: "req-stuck",
        status: "updating",
      })
      const entry = store.get().get("m1:claude")
      expect(entry?.updatedAt).toBe(start)
      expect(isEntryStaleInFlight(entry, start + RUNTIME_UPDATE_IN_FLIGHT_STALE_MS)).toBe(false)
      expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.5", start + RUNTIME_UPDATE_IN_FLIGHT_STALE_MS)?.status).toBe("updating")

      // Synchronous read-time expiry at > 180_000 ms (before timer fires).
      expect(isEntryStaleInFlight(entry, start + RUNTIME_UPDATE_IN_FLIGHT_STALE_MS + 1)).toBe(true)
      expect(getRuntimeUpdateEntry(store.get(), "m1", "claude", "1.0.5", start + RUNTIME_UPDATE_IN_FLIGHT_STALE_MS + 1)).toBeUndefined()

      // Automatic timer expiry clears the wedged entry even when machine stays online with unchanged version.
      vi.advanceTimersByTime(RUNTIME_UPDATE_IN_FLIGHT_STALE_MS + 1)
      expect(store.get().get("m1:claude")).toBeUndefined()

      // Reconcile also drops stale in-flight entries when machine stays online with old version.
      applyRuntimeUpdateStatusEvent(client, {
        machineId: "m1",
        runtimeId: "codex-cli",
        requestId: "req-stuck-2",
        status: "queued",
      })
      vi.setSystemTime(Date.now() + RUNTIME_UPDATE_IN_FLIGHT_STALE_MS + 5)
      reconcileRuntimeUpdatesFromMachine(client, {
        id: "m1",
        status: "online",
        availableRuntimes: [
          { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
        ],
      })
      expect(store.get().get("m1:codex-cli")).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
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
    expect(getManualRuntimeUpdateCommand("claude", "brew")).toBe("brew upgrade --cask claude-code")
    expect(getManualRuntimeUpdateCommand("codex-cli", "brew")).toBe("brew upgrade codex")
    expect(getManualRuntimeUpdateCommand("opencode", "brew")).toBe("brew upgrade opencode")
    expect(getManualRuntimeUpdateCommand("claude", "npm")).toBe("npm install -g @anthropic-ai/claude-code@latest")
    expect(getManualRuntimeUpdateCommand("codex-cli", "unknown")).toBe("npm install -g @openai/codex@latest")
    expect(getManualRuntimeUpdateCommand("opencode", "npm")).toBe("npm install -g opencode-ai@latest")
    expect(getManualRuntimeUpdateCommand("pi", "npm")).toBe("npm install -g @earendil-works/pi-coding-agent@latest")
    expect(getManualRuntimeUpdateCommand("cursor", "app_managed")).toBeNull()
  })

  it("selects only online, healthy, supported, outdated runtimes and skips in-flight/succeeded entries in batch selection", () => {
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

    const manualBrewOnly = makeMachine({
      id: "m-brew",
      capabilities: [],
      availableRuntimes: [
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
      ],
    })
    const manualPiOnly = makeMachine({
      id: "m-pi",
      availableRuntimes: [
        { id: "pi", version: "2.4.0", status: "healthy", installMethod: "npm", updateCapability: "manual" },
      ],
    })
    const appManagedOnly = makeMachine({
      id: "m-app",
      availableRuntimes: [
        { id: "cursor", version: "0.49.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
      ],
    })
    const unknownManualNoCmd = makeMachine({
      id: "m-grok",
      availableRuntimes: [
        { id: "grok", version: "1.0.0", status: "healthy", installMethod: "unknown", updateCapability: "manual" },
      ],
    })
    const offlineManual = makeMachine({
      id: "m-off-manual",
      status: "offline",
      availableRuntimes: [
        { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
      ],
    })
    expect(hasOnlineMachineWithRuntimes([manualBrewOnly])).toBe(false)
    expect(hasOnlineMachineWithRuntimes([manualPiOnly])).toBe(false)
    expect(hasOnlineMachineWithRuntimes([manualBrewOnly], { includeManual: true })).toBe(true)
    expect(hasOnlineMachineWithRuntimes([manualPiOnly], { includeManual: true })).toBe(true)
    expect(hasOnlineMachineWithRuntimes([appManagedOnly], { includeManual: true })).toBe(false)
    expect(hasOnlineMachineWithRuntimes([unknownManualNoCmd], { includeManual: true })).toBe(false)
    expect(hasOnlineMachineWithRuntimes([offlineManual], { includeManual: true })).toBe(false)
    expect(hasOnlineMachineWithRuntimes([oldDaemon], { includeManual: true })).toBe(false)

    const upgradable = selectUpgradableMachineRuntimes([online, offline, oldDaemon], {
      claude: "1.0.5",
      "codex-cli": "0.15.2",
      opencode: "1.3.1",
      cursor: "0.50.0",
      pi: "2.4.0",
    })
    expect(upgradable).toHaveLength(1)
    expect(upgradable[0]!.runtimes.map((r) => r.runtime.id)).toEqual(["claude", "codex-cli"])

    const now = Date.now()
    const states = new Map([
      ["m1:codex-cli", { status: "updating" as const, requestId: "r1", updatedAt: now }],
      ["m1:claude", { status: "succeeded" as const, requestId: "r2", updatedAt: now, newVersion: "1.0.5" }],
    ])
    expect(selectBatchUpgradableRuntimes(upgradable, states)).toEqual({
      targets: [],
      inFlightCount: 1,
    })
  })
})
