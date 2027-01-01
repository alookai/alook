import { createElement, useReducer } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as clientErrorsCollector from "@alook/shared/client-errors/collector"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { act, render as rtlRender } from "@/test/react-dom-harness"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import type { MachineSummary } from "@/hooks/community/use-machines"
import {
  discoverDocumentUpdate,
  resetBusinessSchemaLifecycleForTests,
} from "@/lib/business-schema-lifecycle"
import {
  beginMachineUpdates,
  clearMachineUpdates,
  DAEMON_UPDATE_TIMEOUT_MS,
  handleMachineUpdateStatus,
  LATEST_DAEMON_VERSION_QUERY_KEY,
  settleMachineUpdates,
} from "@/lib/community/ws/machine-update-status-events"
import {
  daemonUpdateCollapseStorageKey,
  useShellDaemonUpdateController,
} from "./use-shell-daemon-update-controller"
import {
  initialUserBarExtensionState,
  userBarExtensionReducer,
  type UserBarExtensionState,
} from "./user-bar-extension-state"

const mocks = vi.hoisted(() => ({
  machines: {
    machines: [] as MachineSummary[],
    isSuccess: true,
    data: undefined as { complete?: boolean; observed?: boolean } | undefined,
  } as {
    machines: MachineSummary[]
    isSuccess: boolean
    data?: { complete?: boolean; observed?: boolean }
  },
  warn: vi.fn(),
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => mocks.machines,
}))
vi.mock("@/lib/logger", () => ({
  log: { warn: mocks.warn },
}))

const latestVersion = "0.1.35"

function machine(id: string, daemonVersion = "0.1.34"): MachineSummary {
  return {
    id,
    hostname: `${id}.local`,
    displayName: id,
    platform: "darwin",
    arch: "arm64",
    osRelease: "26.0",
    daemonVersion,
    lastSeenAt: null,
    status: "online",
    availableRuntimes: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
const render = (
  node: Parameters<typeof rtlRender>[0],
  options?: Parameters<typeof rtlRender>[1],
) => rtlRender(node, {
  ...options,
  wrapper: ({ children }) => createElement(
    CommunityTestProvider,
    { client: owner.client, registry: owner.registry, userId: "user-1", retainOwner: true },
    children,
  ),
})

type Controller = ReturnType<typeof useShellDaemonUpdateController>
type Snapshot = { state: UserBarExtensionState; controller: Controller }

function Capture({
  initialState,
  version,
  requestUpdate,
  onResult,
}: {
  initialState: UserBarExtensionState
  version?: string
  requestUpdate?: (machineId: string) => Promise<unknown>
  onResult: (snapshot: Snapshot) => void
}) {
  const [state, dispatch] = useReducer(userBarExtensionReducer, initialState)
  const controller = useShellDaemonUpdateController({
    userId: "user-1",
    extensionState: state,
    dispatch,
    latestDaemonVersion: version,
    requestUpdate,
  })
  onResult({ state, controller })
  return null
}

async function renderController({
  initialState = initialUserBarExtensionState,
  version = latestVersion,
  requestUpdate = vi.fn(async () => {}),
}: {
  initialState?: UserBarExtensionState
  version?: string
  requestUpdate?: (machineId: string) => Promise<unknown>
} = {}) {
  let current!: Snapshot
  let renderer!: ReturnType<typeof rtlRender>
  const element = () => createElement(Capture, {
    initialState,
    version,
    requestUpdate,
    onResult: (snapshot) => { current = snapshot },
  })
  await act(async () => {
    renderer = render(element())
  })
  return {
    get current() { return current },
    rerender: async (nextVersion?: string) => {
      if (nextVersion !== undefined) version = nextVersion
      await act(async () => renderer.rerender(element()))
    },
    unmount: () => renderer.unmount(),
  }
}

function activeUpdateState(targetMachineIds: readonly string[] = ["machine-1"]): UserBarExtensionState {
  return { active: "update", updateTargetMachineIds: targetMachineIds }
}

describe("useShellDaemonUpdateController", () => {
  beforeEach(async () => {
    resetBusinessSchemaLifecycleForTests()
    owner = await createCommunityQueryOwner("user-1")
    window.localStorage.clear()
    mocks.warn.mockReset()
    mocks.machines = { machines: [], isSuccess: true, data: undefined }
  })

  afterEach(() => {
    clearMachineUpdates(owner.client)
    resetBusinessSchemaLifecycleForTests()
    window.history.replaceState(null, "", "/")
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    window.localStorage.clear()
  })

  it("uses the configured production dependencies when optional overrides are omitted", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", latestVersion)
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ version: latestVersion, package: "@alook/daemon" })))
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let current!: Snapshot
    let renderer!: ReturnType<typeof rtlRender>

    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })

    await vi.waitFor(() => expect(current.controller.update).toMatchObject({
      phase: "available",
      targetMachineIds: ["machine-1"],
    }))
    expect(current.state.active).toBe("update")
    renderer.unmount()
  })

  it("immediately detects a newer latestDaemonVersion from /version.json on a stale bundle without reloading", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", "0.1.103")
    window.history.replaceState(null, "", "/c/me")
    mocks.machines = { machines: [machine("machine-1", "0.1.103")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    let current!: Snapshot
    let renderer!: ReturnType<typeof rtlRender>

    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        requestUpdate,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    expect(current.state).toEqual(initialUserBarExtensionState)

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "new-release-build",
      latestDaemonVersion: "0.1.105",
    })))

    await act(async () => { await discoverDocumentUpdate() })
    await vi.waitFor(() => expect(current.controller.update).toMatchObject({
      phase: "available",
      targetMachineIds: ["machine-1"],
    }))
    await act(async () => current.controller.request())
    expect(requestUpdate).toHaveBeenCalledExactlyOnceWith("machine-1")
    renderer.unmount()
  })

  it("never downgrades below bundled NEXT_PUBLIC_LATEST_DAEMON_VERSION when /version.json omits, reverts, or corrupts latestDaemonVersion", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", "0.1.105")
    window.history.replaceState(null, "", "/c/me")
    mocks.machines = { machines: [machine("machine-1", "0.1.104")], isSuccess: true }
    let current!: Snapshot
    let renderer!: ReturnType<typeof rtlRender>

    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    await vi.waitFor(() => expect(current.controller.update).toMatchObject({
      phase: "available",
      targetMachineIds: ["machine-1"],
    }))

    for (const payload of [
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop", latestDaemonVersion: "0.1.102" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop", latestDaemonVersion: "not-a-semver" },
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)))
      await act(async () => { await discoverDocumentUpdate() })
      expect(current.controller.update).toMatchObject({
        phase: "available",
        targetMachineIds: ["machine-1"],
      })
    }
    renderer.unmount()
  })

  it("restores, opens, collapses, and clears the version-scoped preference from live Machines", async () => {
    const key = daemonUpdateCollapseStorageKey("user-1", latestVersion)
    window.localStorage.setItem(key, "1")
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const hook = await renderController()

    expect(hook.current.state).toEqual({ active: "none", updateTargetMachineIds: ["machine-1"] })
    expect(hook.current.controller.update).toMatchObject({ phase: "available", targetMachineIds: ["machine-1"] })
    await act(async () => hook.current.controller.open())
    expect(hook.current.state.active).toBe("update")
    expect(window.localStorage.getItem(key)).toBeNull()

    await act(async () => hook.current.controller.collapse())
    expect(hook.current.state.active).toBe("none")
    expect(window.localStorage.getItem(key)).toBe("1")

    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
    expect(hook.current.controller.update).toBeNull()
    expect(window.localStorage.getItem(key)).toBeNull()
  })

  it("waits for a successful Machine snapshot and a valid target version", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: false }
    const loading = await renderController()
    expect(loading.current.state).toEqual(initialUserBarExtensionState)
    loading.unmount()

    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const missing = await renderController({ version: "" })
    expect(missing.current.controller.eligibleMachines).toEqual([])
    expect(missing.current.state).toEqual(initialUserBarExtensionState)
    missing.unmount()

    const malformed = await renderController({ version: "next" })
    expect(malformed.current.state).toEqual(initialUserBarExtensionState)
  })

  it("keeps accepted requests updating, retries only failed eligible Machines, and surfaces TimeoutError copy", async () => {
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    let failSecond = true
    const requestUpdate = vi.fn(async (machineId: string) => {
      if (machineId === "machine-2" && failSecond) {
        failSecond = false
        throw new DOMException("signal timed out", "TimeoutError")
      }
    })
    const hook = await renderController({
      initialState: activeUpdateState(["machine-1", "machine-2"]),
      requestUpdate,
    })

    await act(async () => hook.current.controller.request())
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-1"],
      failedMachineIds: ["machine-2"],
      pendingMachineIds: [],
      failureReasons: {
        "machine-2": "Couldn’t confirm the update started. Check the machine before retrying.",
      },
    })
    expect(mocks.warn).toHaveBeenCalledWith("daemon update request failed", { machineId: "machine-2" })

    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"], ["machine-2"]])
    expect(hook.current.controller.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1", "machine-2"],
      failedMachineIds: [],
      pendingMachineIds: [],
    })
  })

  it("never overwrites a WS failure that arrives before the update POST resolves (P1-6)", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let resolvePost!: () => void
    const requestUpdate = vi.fn(() => new Promise<void>((resolve) => { resolvePost = resolve }))
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate })

    let pendingRequest!: Promise<void>
    act(() => { pendingRequest = hook.current.controller.request() })
    expect(hook.current.controller.update).toMatchObject({ phase: "updating", pendingMachineIds: ["machine-1"] })

    // WS failure arrives BEFORE HTTP 200 settles!
    act(() => {
      handleMachineUpdateStatus({
        type: "community:machine.update_status",
        machineId: "machine-1",
        phase: "failed",
        code: "permission_denied",
      }, { queryClient: owner.client })
    })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      failedMachineIds: ["machine-1"],
      failureReasons: {
        "machine-1": "Permission denied — check folder permissions or update manually on this machine.",
      },
    })

    // Late HTTP 200 MUST NOT flip failed back to accepted/updating.
    await act(async () => { resolvePost(); await pendingRequest })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      pendingMachineIds: [],
      failureReasons: {
        "machine-1": "Permission denied — check folder permissions or update manually on this machine.",
      },
    })
    hook.unmount()
  })

  it("retires a late batch on authentication replacement and resets idle state on version bump", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let resolveAuth!: () => void
    const heldAuth = new Promise<void>((done) => { resolveAuth = done })
    const authHook = await renderController({ initialState: activeUpdateState(), requestUpdate: () => heldAuth })
    let authRequest!: Promise<void>
    act(() => { authRequest = authHook.current.controller.request() })
    act(() => owner.registry.authenticationView.setState((state) => ({ active: false, generation: state.generation + 1 })))
    await act(async () => { resolveAuth(); await authRequest })
    expect(authHook.current.controller.update?.acceptedMachineIds ?? []).toEqual([])
    authHook.unmount()

    // Idle (non-in-flight) version bump clears collapsed state and re-syncs cleanly for the new release.
    window.localStorage.setItem(daemonUpdateCollapseStorageKey("user-1", latestVersion), "1")
    const idleHook = await renderController()
    expect(idleHook.current.state.active).toBe("none")
    await idleHook.rerender("0.1.36")
    expect(idleHook.current.state).toEqual({ active: "update", updateTargetMachineIds: ["machine-1"] })
    idleHook.unmount()
  })

  it("protects an in-flight update across a version bump and clears once daemon advances past baselineVersion (P2-4)", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    let resolveBump!: () => void
    const heldBump = new Promise<void>((done) => { resolveBump = done })
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate: () => heldBump })

    let bumpRequest!: Promise<void>
    act(() => { bumpRequest = hook.current.controller.request() })
    expect(hook.current.controller.update?.pendingMachineIds).toEqual(["machine-1"])
    await hook.rerender("0.1.36")
    expect(hook.current.controller.update?.pendingMachineIds).toEqual(["machine-1"])

    await act(async () => { resolveBump(); await bumpRequest })
    expect(hook.current.controller.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
      pendingMachineIds: [],
    })
    expect(vi.getTimerCount()).toBe(1)

    // Machine upgrades from 0.1.34 -> 0.1.35 (still below bumped 0.1.36) -> clears accepted state & timer!
    mocks.machines = { machines: [machine("machine-1", "0.1.35")], isSuccess: true }
    await hook.rerender("0.1.36")
    expect(hook.current.controller.update).toMatchObject({
      phase: "available",
      acceptedMachineIds: [],
      targetMachineIds: ["machine-1"],
    })
    expect(vi.getTimerCount()).toBe(0)
    hook.unmount()
  })

  it("retires an ineligible target from its original pending batch even if it becomes eligible again", async () => {
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    let resolve!: () => void
    const held = new Promise<void>((done) => { resolve = done })
    const requestUpdate = vi.fn((_machineId: string) => held)
    const hook = await renderController({
      initialState: activeUpdateState(["machine-1", "machine-2"]),
      requestUpdate,
    })
    let request!: Promise<void>
    act(() => { request = hook.current.controller.request() })
    expect(hook.current.controller.update?.pendingMachineIds).toEqual(["machine-1", "machine-2"])

    mocks.machines = { machines: [machine("machine-2")], isSuccess: true }
    await hook.rerender()
    expect(hook.current.controller.update?.pendingMachineIds).toEqual(["machine-2"])
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    await hook.rerender()
    await act(async () => { resolve(); await request })

    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"]])
    expect(hook.current.controller.update).toMatchObject({
      acceptedMachineIds: ["machine-2"],
      failedMachineIds: [],
      pendingMachineIds: [],
      targetMachineIds: ["machine-1", "machine-2"],
    })
    expect(mocks.warn).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("does not retire or wipe an in-flight update during an incomplete or unobserved machines snapshot (P1-R3-1)", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true, data: { complete: true, observed: true } }
    let resolve!: () => void
    const held = new Promise<void>((done) => { resolve = done })
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate: () => held })

    let request!: Promise<void>
    act(() => { request = hook.current.controller.request() })
    expect(hook.current.controller.update?.pendingMachineIds).toEqual(["machine-1"])

    // Incomplete and unobserved empty snapshots must NOT retire the pending update.
    mocks.machines = { machines: [], isSuccess: true, data: { complete: false, observed: true } }
    await hook.rerender()
    mocks.machines = { machines: [], isSuccess: true, data: { complete: true, observed: false } }
    await hook.rerender()

    // Qualified snapshot returns and POST resolves -> transitions cleanly to accepted/updating.
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true, data: { complete: true, observed: true } }
    await hook.rerender()
    await act(async () => { resolve(); await request })
    expect(hook.current.controller.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
      pendingMachineIds: [],
    })
    hook.unmount()
  })

  it("settles its same-account batch across unrelated community permission changes", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let resolve!: () => void
    const held = new Promise<void>((done) => { resolve = done })
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate: () => held })
    let request!: Promise<void>
    act(() => { request = hook.current.controller.request() })
    act(() => owner.registry.runtime.ws.setState((state) => ({ ...state, accessEpoch: state.accessEpoch + 1 })))
    await act(async () => { resolve(); await request })
    expect(hook.current.controller.update?.acceptedMachineIds).toEqual(["machine-1"])
  })

  it("does not dispatch without update state, with pending requests, or with no requestable target", async () => {
    const requestUpdate = vi.fn(async () => {})
    mocks.machines = { machines: [], isSuccess: false }
    const absent = await renderController({ requestUpdate })
    await act(async () => {
      absent.current.controller.collapse()
      absent.current.controller.open()
      await absent.current.controller.request()
    })
    expect(requestUpdate).not.toHaveBeenCalled()
    absent.unmount()

    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const pendingReq = beginMachineUpdates(owner.client, [{ id: "machine-1", daemonVersion: "0.1.34" }])
    const pending = await renderController({ initialState: activeUpdateState(), requestUpdate })
    await act(async () => pending.current.controller.request())
    expect(requestUpdate).not.toHaveBeenCalled()
    pending.unmount()

    settleMachineUpdates(owner.client, pendingReq, ["machine-1"], [])
    const accepted = await renderController({ initialState: activeUpdateState(), requestUpdate })
    await act(async () => accepted.current.controller.request())
    expect(requestUpdate).not.toHaveBeenCalled()
  })

  it("keeps state transitions functional when local storage is unavailable", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new Error("storage disabled")
    })
    const hook = await renderController()
    expect(hook.current.state.active).toBe("update")

    vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("storage disabled")
    })
    await act(async () => hook.current.controller.collapse())
    expect(hook.current.state.active).toBe("none")

    vi.spyOn(Storage.prototype, "removeItem").mockImplementationOnce(() => {
      throw new Error("storage disabled")
    })
    await act(async () => hook.current.controller.open())
    expect(hook.current.state.active).toBe("update")
  })

  it("transitions updating into retry at 210s even if wall clock steps backward, and clears on late completion", async () => {
    vi.useFakeTimers()
    expect(DAEMON_UPDATE_TIMEOUT_MS).toBe(210_000)
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate })

    await act(async () => hook.current.controller.request())
    expect(hook.current.controller.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    vi.setSystemTime(Date.now() - 60_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_TIMEOUT_MS - 1) })
    expect(hook.current.controller.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: { "machine-1": "Update didn’t finish." },
    })

    // A late WS failed event arriving after client timeout updates the UI reason without double-reporting daemon_update_outcome.
    const reportSpy = vi.spyOn(clientErrorsCollector, "reportClientError").mockImplementation(() => true)
    await act(async () => {
      handleMachineUpdateStatus(
        {
          type: "community:machine.update_status",
          machineId: "machine-1",
          phase: "failed",
          code: "network_error",
        },
        { queryClient: owner.client, accountId: "user-1" } as never,
      )
    })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      failedMachineIds: ["machine-1"],
      failureReasons: {
        "machine-1": "Network error while downloading the update. Check your connection and try again.",
      },
    })
    expect(reportSpy).not.toHaveBeenCalled()
    reportSpy.mockRestore()

    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(2)

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_TIMEOUT_MS + 1_000) })
    expect(hook.current.controller.update).toMatchObject({ phase: "retry", acceptedMachineIds: [], failedMachineIds: ["machine-1"] })
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
    hook.unmount()
  })

  it("isolates staggered multi-machine timeouts and ignores duplicate requests without clobbering timers", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate })

    await act(async () => hook.current.controller.request())
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"]])

    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    await hook.rerender()
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"]])

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_TIMEOUT_MS - 20_000) })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-2"],
      failedMachineIds: ["machine-1"],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"], ["machine-1"]])
    expect(hook.current.controller.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1", "machine-2"],
      failedMachineIds: [],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-1"],
      failedMachineIds: ["machine-2"],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_TIMEOUT_MS) })
    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1", "machine-2"],
    })
    expect(vi.getTimerCount()).toBe(0)
    hook.unmount()
  })

  it("survives a transient offline restart window without dropping updating state and clears once upgraded", async () => {
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate: vi.fn(async () => {}) })

    await act(async () => hook.current.controller.request())
    expect(hook.current.controller.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    mocks.machines = { machines: [{ ...machine("machine-1", "0.1.34"), status: "offline" }], isSuccess: true }
    await hook.rerender()
    expect(hook.current.controller.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
      targetMachineIds: ["machine-1"],
    })

    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
    hook.unmount()
  })

  it("immediately exits updating into retry with human-readable reason on community:machine.update_status failure or rollback", async () => {
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate: vi.fn(async () => {}) })

    await act(async () => hook.current.controller.request())
    mocks.machines = { machines: [{ ...machine("machine-1", "0.1.34"), status: "offline" }], isSuccess: true }
    await hook.rerender()
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    await hook.rerender()

    act(() => {
      handleMachineUpdateStatus({
        type: "community:machine.update_status",
        machineId: "machine-1",
        phase: "rolled_back",
        code: "rollback_ready",
      }, { queryClient: owner.client })
    })

    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: {
        "machine-1": "Update failed to start and rolled back to the previous version.",
      },
    })
    hook.unmount()
  })

  it("issues 0 npm fetches when all machines are already up-to-date and suppresses updates while npm lags", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", "0.1.105")
    const fetchSpy = vi.fn(async () => jsonResponse({ version: "0.1.104", package: "@alook/daemon" }))
    vi.stubGlobal("fetch", fetchSpy)

    mocks.machines = { machines: [machine("machine-1", "0.1.105")], isSuccess: true }
    let current!: Snapshot
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(current.state).toEqual(initialUserBarExtensionState)
    renderer.unmount()

    // Pending npm fetch suppresses unpublished banner; settling at 0.1.104 keeps it suppressed.
    let resolveNpm!: (res: Response) => void
    const deferredFetch = vi.fn(() => new Promise<Response>((resolve) => { resolveNpm = resolve }))
    vi.stubGlobal("fetch", deferredFetch)
    mocks.machines = { machines: [machine("machine-1", "0.1.104")], isSuccess: true }
    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    expect(deferredFetch).toHaveBeenCalledTimes(1)
    expect(current.state).toEqual(initialUserBarExtensionState)

    await act(async () => { resolveNpm(jsonResponse({ version: "0.1.104", package: "@alook/daemon" })) })
    await vi.waitFor(() => expect(current.state).toEqual(initialUserBarExtensionState))

    // Candidate bump (0.1.105 -> 0.1.106) invalidates the shared cache key and refetches immediately.
    const nextFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/version.json")) {
        return jsonResponse({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "b-106", latestDaemonVersion: "0.1.106" })
      }
      return jsonResponse({ version: "0.1.106", package: "@alook/daemon" })
    })
    vi.stubGlobal("fetch", nextFetch)
    window.history.replaceState(null, "", "/c/me")
    await act(async () => { await discoverDocumentUpdate() })
    await vi.waitFor(() => expect(current.controller.update).toMatchObject({
      phase: "available",
      targetMachineIds: ["machine-1"],
    }))
    expect(nextFetch.mock.calls.some(([url]) => String(url).includes("/api/daemon/latest-version"))).toBe(true)
    renderer.unmount()
  })

  it("fails open to candidate version when the live npm latest-daemon-version query errors", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", "0.1.105")
    owner.client.removeQueries({ queryKey: LATEST_DAEMON_VERSION_QUERY_KEY })
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down") }))
    mocks.machines = { machines: [machine("machine-1", "0.1.104")], isSuccess: true }
    let current!: Snapshot
    let renderer!: ReturnType<typeof rtlRender>
    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    await vi.waitFor(() => expect(current.controller.update).toMatchObject({
      phase: "available",
      targetMachineIds: ["machine-1"],
    }))
    renderer.unmount()
  })

  it("preserves an offline machine in retry with its failure reason after 210s timeout instead of clearing", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate })

    await act(async () => hook.current.controller.request())
    mocks.machines = { machines: [{ ...machine("machine-1", "0.1.34"), status: "offline" }], isSuccess: true }
    await hook.rerender()
    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_TIMEOUT_MS) })

    expect(hook.current.controller.update).toMatchObject({
      phase: "retry",
      targetMachineIds: ["machine-1"],
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: { "machine-1": "Update didn’t finish." },
    })

    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(1)

    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    await hook.rerender()
    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(2)
    hook.unmount()
  })

  it("pauses JS timers cleanly on last unmount and cancels them immediately on upgrade", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const req = beginMachineUpdates(owner.client, [{ id: "machine-1", daemonVersion: "0.1.34" }])
    settleMachineUpdates(owner.client, req, ["machine-1"], [])

    const early = await renderController({ initialState: activeUpdateState() })
    expect(vi.getTimerCount()).toBe(1)
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await early.rerender()
    expect(early.current.state).toEqual(initialUserBarExtensionState)
    expect(vi.getTimerCount()).toBe(0)
    early.unmount()

    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const req2 = beginMachineUpdates(owner.client, [{ id: "machine-1", daemonVersion: "0.1.34" }])
    settleMachineUpdates(owner.client, req2, ["machine-1"], [])
    const unmounted = await renderController({ initialState: activeUpdateState() })
    expect(vi.getTimerCount()).toBe(1)
    unmounted.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("handles account retirement before origin.begin() in request() without unhandled rejection", async () => {
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdateState(), requestUpdate })

    act(() => {
      owner.registry.runtime.lifecycle.setState((state) => ({ ...state, active: false }))
    })
    await expect(act(async () => hook.current.controller.request())).resolves.toBeUndefined()
    expect(requestUpdate).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("collapses an open daemon update in memory without writing localStorage when a modal opens", async () => {
    const key = daemonUpdateCollapseStorageKey("user-1", latestVersion)
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const hook = await renderController()
    expect(hook.current.state).toEqual({ active: "update", updateTargetMachineIds: ["machine-1"] })
    expect(window.localStorage.getItem(key)).toBeNull()

    const modal = rtlRender(createElement(
      Dialog,
      { open: true },
      createElement(DialogContent, null, createElement(DialogTitle, null, "Feature spotlight")),
    ))
    await vi.waitFor(() => {
      expect(hook.current.state).toEqual({ active: "none", updateTargetMachineIds: ["machine-1"] })
    })
    expect(window.localStorage.getItem(key)).toBeNull()

    // Closing the modal keeps the daemon update collapsed in memory without popping back open.
    modal.unmount()
    await act(async () => {})
    expect(hook.current.state).toEqual({ active: "none", updateTargetMachineIds: ["machine-1"] })
    expect(window.localStorage.getItem(key)).toBeNull()
    hook.unmount()
  })

  it("suppresses update.sync auto-open without writing localStorage while a modal is already open", async () => {
    const key = daemonUpdateCollapseStorageKey("user-1", latestVersion)
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const modal = rtlRender(createElement(
      Dialog,
      { open: true },
      createElement(DialogContent, null, createElement(DialogTitle, null, "Already open modal")),
    ))
    const hook = await renderController()
    expect(hook.current.state).toEqual({ active: "none", updateTargetMachineIds: ["machine-1"] })
    expect(hook.current.controller.update).toMatchObject({ phase: "available", targetMachineIds: ["machine-1"] })
    expect(window.localStorage.getItem(key)).toBeNull()

    modal.unmount()
    await act(async () => {})
    expect(hook.current.state).toEqual({ active: "none", updateTargetMachineIds: ["machine-1"] })
    expect(window.localStorage.getItem(key)).toBeNull()
    hook.unmount()
  })
})
