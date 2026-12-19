import { createElement, useReducer } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { act, render as rtlRender } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { businessSchemaLifecycle, discoverDocumentUpdate } from "@/lib/business-schema-lifecycle"
import { handleMachineUpdateStatus } from "@/lib/community/ws/machine-update-status-events"
import {
  DAEMON_UPDATE_UPDATING_TIMEOUT_MS,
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

function machine(
  id: string,
  daemonVersion = "0.1.34",
): MachineSummary {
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

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
const render: typeof rtlRender = (node, options) => rtlRender(node, { ...options, wrapper: ({ children }) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "user-1", retainOwner: true }, children) })

type Controller = ReturnType<typeof useShellDaemonUpdateController>
type Snapshot = { state: UserBarExtensionState; controller: Controller }

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })
}

function Capture({
  initialState,
  version,
  hasDocumentUpdate,
  requestUpdate,
  onResult,
}: {
  initialState: UserBarExtensionState
  version?: string
  hasDocumentUpdate?: boolean
  requestUpdate?: (machineId: string) => Promise<unknown>
  onResult: (snapshot: Snapshot) => void
}) {
  const [state, dispatch] = useReducer(userBarExtensionReducer, initialState)
  const controller = useShellDaemonUpdateController({
    userId: "user-1",
    extensionState: state,
    dispatch,
    latestDaemonVersion: version,
    hasDocumentUpdate,
    requestUpdate,
  })
  onResult({ state, controller })
  return null
}

async function renderController({
  initialState = initialUserBarExtensionState,
  version = latestVersion,
  hasDocumentUpdate = false,
  requestUpdate = vi.fn(async () => {}),
}: {
  initialState?: UserBarExtensionState
  version?: string
  hasDocumentUpdate?: boolean
  requestUpdate?: (machineId: string) => Promise<unknown>
} = {}) {
  let current!: Snapshot
  let renderer!: ReturnType<typeof rtlRender>
  const element = () => createElement(Capture, {
    initialState,
    version,
    hasDocumentUpdate,
    requestUpdate,
    onResult: (snapshot) => { current = snapshot },
  })
  await act(async () => {
    renderer = render(element())
  })
  return {
    get current() { return current },
    rerender: async (nextVersion?: string, nextHasDocumentUpdate?: boolean) => {
      if (nextVersion !== undefined) version = nextVersion
      if (nextHasDocumentUpdate !== undefined) hasDocumentUpdate = nextHasDocumentUpdate
      await act(async () => renderer.rerender(element()))
    },
    unmount: () => renderer.unmount(),
  }
}

function activeUpdate(values: Partial<NonNullable<UserBarExtensionState["update"]>> = {}): UserBarExtensionState {
  return {
    active: "update",
    update: {
      phase: "expanded",
      targetMachineIds: ["machine-1"],
      acceptedMachineIds: [],
      failedMachineIds: [],
      pendingMachineIds: [],
      ...values,
    },
  }
}

describe("useShellDaemonUpdateController", () => {
  beforeEach(async () => {
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    owner = await createCommunityQueryOwner("user-1")
    window.localStorage.clear()
    mocks.warn.mockReset()
    mocks.machines = { machines: [], isSuccess: true }
  })

  afterEach(() => {
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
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

    await vi.waitFor(() => expect(current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
    }))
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
    await vi.waitFor(() => expect(current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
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
    await vi.waitFor(() => expect(current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
    }))

    for (const payload of [
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop", latestDaemonVersion: "0.1.102" },
      { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "stale-pop", latestDaemonVersion: "not-a-semver" },
    ]) {
      vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(payload)))
      await act(async () => { await discoverDocumentUpdate() })
      expect(current.state).toMatchObject({
        active: "update",
        update: { phase: "expanded", targetMachineIds: ["machine-1"] },
      })
    }
    renderer.unmount()
  })

  it("restores, opens, collapses, and clears the version-scoped preference from live Machines", async () => {
    const key = daemonUpdateCollapseStorageKey("user-1", latestVersion)
    window.localStorage.setItem(key, "1")
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const hook = await renderController()

    expect(hook.current.state).toMatchObject({
      active: "none",
      update: { phase: "collapsedBadge", targetMachineIds: ["machine-1"] },
    })
    await act(async () => hook.current.controller.open())
    expect(hook.current.state).toMatchObject({ active: "update", update: { phase: "expanded" } })
    expect(window.localStorage.getItem(key)).toBeNull()

    await act(async () => hook.current.controller.collapse())
    expect(hook.current.state).toMatchObject({ active: "none", update: { phase: "collapsedBadge" } })
    expect(window.localStorage.getItem(key)).toBe("1")

    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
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

  it("keeps accepted requests updating and retries only failed eligible Machines", async () => {
    mocks.machines = {
      machines: [machine("machine-1"), machine("machine-2")],
      isSuccess: true,
    }
    let failSecond = true
    const requestUpdate = vi.fn(async (machineId: string) => {
      if (machineId === "machine-2" && failSecond) {
        failSecond = false
        throw new Error("offline race")
      }
    })
    const hook = await renderController({
      initialState: activeUpdate({ targetMachineIds: ["machine-1", "machine-2"] }),
      requestUpdate,
    })

    await act(async () => hook.current.controller.request())
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-1"],
      failedMachineIds: ["machine-2"],
      pendingMachineIds: [],
    })
    expect(mocks.warn).toHaveBeenCalledWith("daemon update request failed", {
      machineId: "machine-2",
    })

    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([
      ["machine-1"],
      ["machine-2"],
      ["machine-2"],
    ])
    expect(hook.current.state.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1", "machine-2"],
      failedMachineIds: [],
      pendingMachineIds: [],
    })
  })

  it("retires a late batch on authentication replacement while protecting in-flight updates across version bumps", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let resolveAuth!: () => void
    const heldAuth = new Promise<void>((done) => { resolveAuth = done })
    const authHook = await renderController({ initialState: activeUpdate(), requestUpdate: () => heldAuth })
    let authRequest!: Promise<void>
    act(() => { authRequest = authHook.current.controller.request() })
    act(() => owner.registry.authenticationView.setState((state) => ({ active: false, generation: state.generation + 1 })))
    await act(async () => { resolveAuth(); await authRequest })
    expect(authHook.current.state.update?.acceptedMachineIds ?? []).toEqual([])
    authHook.unmount()

    // Version bump during an active in-flight update preserves pending/accepted state and timers.
    vi.useFakeTimers()
    let resolveBump!: () => void
    const heldBump = new Promise<void>((done) => { resolveBump = done })
    const bumpHook = await renderController({ initialState: activeUpdate(), requestUpdate: () => heldBump })
    let bumpRequest!: Promise<void>
    act(() => { bumpRequest = bumpHook.current.controller.request() })
    expect(bumpHook.current.state.update?.pendingMachineIds).toEqual(["machine-1"])
    await bumpHook.rerender("0.1.36")
    expect(bumpHook.current.state.update?.pendingMachineIds).toEqual(["machine-1"])
    await act(async () => { resolveBump(); await bumpRequest })
    expect(bumpHook.current.state.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
      pendingMachineIds: [],
    })
    expect(vi.getTimerCount()).toBe(1)
    bumpHook.unmount()
  })

  it("retires an ineligible target from its original pending batch even if it becomes eligible again", async () => {
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    let resolve!: () => void
    const held = new Promise<void>((done) => { resolve = done })
    const requestUpdate = vi.fn((_machineId: string) => held)
    const hook = await renderController({
      initialState: activeUpdate({ targetMachineIds: ["machine-1", "machine-2"] }),
      requestUpdate,
    })
    let request!: Promise<void>
    act(() => { request = hook.current.controller.request() })
    expect(hook.current.state.update?.pendingMachineIds).toEqual(["machine-1", "machine-2"])

    mocks.machines = { machines: [machine("machine-2")], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state.update?.pendingMachineIds).toEqual(["machine-2"])
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    await hook.rerender()
    await act(async () => { resolve(); await request })

    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"]])
    expect(hook.current.state.update?.acceptedMachineIds).toEqual(["machine-2"])
    expect(hook.current.state.update?.failedMachineIds).toEqual([])
    expect(hook.current.state.update?.pendingMachineIds).toEqual([])
    expect(hook.current.state.update?.targetMachineIds).toEqual(["machine-1", "machine-2"])
    expect(mocks.warn).not.toHaveBeenCalled()
    hook.unmount()
  })

  it("settles its same-account batch across unrelated community permission changes", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    let resolve!: () => void
    const held = new Promise<void>((done) => { resolve = done })
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate: () => held })
    let request!: Promise<void>
    act(() => { request = hook.current.controller.request() })
    act(() => owner.registry.runtime.ws.setState((state) => ({ ...state, accessEpoch: state.accessEpoch + 1 })))
    await act(async () => { resolve(); await request })
    expect(hook.current.state.update?.acceptedMachineIds).toEqual(["machine-1"])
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
    const pending = await renderController({
      initialState: activeUpdate({ pendingMachineIds: ["machine-1"] }),
      requestUpdate,
    })
    await act(async () => pending.current.controller.request())
    expect(requestUpdate).not.toHaveBeenCalled()
    pending.unmount()

    const accepted = await renderController({
      initialState: activeUpdate({ acceptedMachineIds: ["machine-1"] }),
      requestUpdate,
    })
    await act(async () => accepted.current.controller.request())
    expect(requestUpdate).not.toHaveBeenCalled()
  })

  it("keeps state transitions functional when local storage is unavailable", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => {
      throw new Error("storage disabled")
    })
    const hook = await renderController()
    expect(hook.current.state).toMatchObject({ active: "update", update: { phase: "expanded" } })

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

  it("transitions updating into retry at 180s even if wall clock steps backward, and clears on late completion", async () => {
    vi.useFakeTimers()
    expect(DAEMON_UPDATE_UPDATING_TIMEOUT_MS).toBe(180_000)
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate })

    await act(async () => hook.current.controller.request())
    expect(hook.current.state.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    vi.setSystemTime(Date.now() - 60_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_UPDATING_TIMEOUT_MS - 1) })
    expect(hook.current.state.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: { "machine-1": "Update didn’t finish." },
    })

    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(2)

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_UPDATING_TIMEOUT_MS + 1_000) })
    expect(hook.current.state.update).toMatchObject({ phase: "retry", acceptedMachineIds: [], failedMachineIds: ["machine-1"] })
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
    hook.unmount()
  })

  it("isolates staggered multi-machine timeouts and ignores duplicate requests without clobbering timers", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate })

    await act(async () => hook.current.controller.request())
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"]])

    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    mocks.machines = { machines: [machine("machine-1"), machine("machine-2")], isSuccess: true }
    await hook.rerender()
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"]])

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_UPDATING_TIMEOUT_MS - 20_000) })
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-2"],
      failedMachineIds: ["machine-1"],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    await act(async () => hook.current.controller.request())
    expect(requestUpdate.mock.calls).toEqual([["machine-1"], ["machine-2"], ["machine-1"]])
    expect(hook.current.state.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-2", "machine-1"],
      failedMachineIds: [],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: ["machine-1"],
      failedMachineIds: ["machine-2"],
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_UPDATING_TIMEOUT_MS) })
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-2", "machine-1"],
    })
    expect(vi.getTimerCount()).toBe(0)
    hook.unmount()
  })

  it("survives a transient offline restart window without dropping updating state and clears once upgraded", async () => {
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate: vi.fn(async () => {}) })

    await act(async () => hook.current.controller.request())
    expect(hook.current.state.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    // Daemon restarts and briefly appears offline while still reporting old version.
    mocks.machines = {
      machines: [{ ...machine("machine-1", "0.1.34"), status: "offline" }],
      isSuccess: true,
    }
    await hook.rerender()
    expect(hook.current.state.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
      targetMachineIds: ["machine-1"],
    })

    // Daemon comes back online with the new version -> update clears cleanly.
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender()
    expect(hook.current.state).toEqual(initialUserBarExtensionState)
    hook.unmount()
  })

  it("immediately exits updating into retry with human-readable reason on community:machine.update_status failure or rollback", async () => {
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate: vi.fn(async () => {}) })

    await act(async () => hook.current.controller.request())
    expect(hook.current.state.update).toMatchObject({ phase: "updating", acceptedMachineIds: ["machine-1"] })

    // Simulate transient offline gap during failed replacement + rollback reconnect.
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

    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: {
        "machine-1": "Update failed to start and rolled back to the previous version.",
      },
    })
    hook.unmount()
  })

  it("shares the live npm latest-daemon-version query with 0 fetches when up-to-date and suppresses updates ahead of npm", async () => {
    vi.stubEnv("NEXT_PUBLIC_LATEST_DAEMON_VERSION", "0.1.105")
    const fetchSpy = vi.fn(async () => jsonResponse({ version: "0.1.104", package: "@alook/daemon" }))
    vi.stubGlobal("fetch", fetchSpy)

    // Case 1: All machines already up to date -> 0 fetches (preserves ui-perf).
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

    // Case 2: Machine is on 0.1.104, Web bundle says 0.1.105, npm fetch is pending -> never flashes update banner!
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

    // Live npm settles at 0.1.104 -> stays cleared without ever flashing an unpublished version.
    await act(async () => { resolveNpm(jsonResponse({ version: "0.1.104", package: "@alook/daemon" })) })
    await vi.waitFor(() => expect(current.state).toEqual(initialUserBarExtensionState))

    // Case 3: New release bumps candidateLatestVersion (0.1.105 -> 0.1.106) -> immediately refetches npm instead of pinning stale 0.1.104.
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
    await vi.waitFor(() => expect(current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
    }))
    expect(nextFetch.mock.calls.some(([url]) => String(url).includes("/api/daemon/latest-version"))).toBe(true)
    renderer.unmount()

    // Case 4: Live npm query errors -> fails open and shows candidate version prompt.
    owner.client.removeQueries({ queryKey: ["community", "latest-daemon-version"] })
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down") }))
    await act(async () => {
      renderer = render(createElement(Capture, {
        initialState: initialUserBarExtensionState,
        onResult: (snapshot) => { current = snapshot },
      }))
    })
    await vi.waitFor(() => expect(current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
    }))
    renderer.unmount()
  })

  it("opens, collapses, and preserves active update popover across machine eligibility clearing when hasDocumentUpdate is true", async () => {
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const hook = await renderController({ hasDocumentUpdate: true })
    expect(hook.current.state).toMatchObject({
      active: "update",
      update: { phase: "expanded", targetMachineIds: ["machine-1"] },
    })

    // Machine upgrades -> machine update clears, but popover stays open for the App update!
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await hook.rerender(latestVersion, true)
    expect(hook.current.state).toEqual({ active: "update", update: null })

    // Collapse and re-open while only hasDocumentUpdate is active.
    await act(async () => hook.current.controller.collapse())
    expect(hook.current.state).toEqual({ active: "none", update: null })
    await act(async () => hook.current.controller.open())
    expect(hook.current.state).toEqual({ active: "update", update: null })
    hook.unmount()
  })

  it("preserves an offline machine in retry with its failure reason after 180s timeout instead of clearing", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    const requestUpdate = vi.fn(async () => {})
    const hook = await renderController({ initialState: activeUpdate(), requestUpdate })

    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(1)

    // Machine goes offline during update and stays offline until timeout expires.
    mocks.machines = { machines: [{ ...machine("machine-1", "0.1.34"), status: "offline" }], isSuccess: true }
    await hook.rerender()
    await act(async () => { await vi.advanceTimersByTimeAsync(DAEMON_UPDATE_UPDATING_TIMEOUT_MS) })

    // Must remain visible in retry with its failure reason (never flash away into update.clear).
    expect(hook.current.state.update).toMatchObject({
      phase: "retry",
      targetMachineIds: ["machine-1"],
      acceptedMachineIds: [],
      failedMachineIds: ["machine-1"],
      failureReasons: { "machine-1": "Update didn’t finish." },
    })

    // Clicking Retry while failed machine is still offline does not dispatch doomed requests.
    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(1)

    // Once machine reconnects online (still old version), Retry dispatches cleanly.
    mocks.machines = { machines: [machine("machine-1", "0.1.34")], isSuccess: true }
    await hook.rerender()
    await act(async () => hook.current.controller.request())
    expect(requestUpdate).toHaveBeenCalledTimes(2)
    hook.unmount()
  })

  it("cancels updating timers cleanly on early upgrade, idle version change, and unmount while keeping active updates on version bump", async () => {
    vi.useFakeTimers()
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const early = await renderController({
      initialState: activeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] }),
    })
    expect(vi.getTimerCount()).toBe(1)
    mocks.machines = { machines: [machine("machine-1", latestVersion)], isSuccess: true }
    await early.rerender()
    expect(early.current.state).toEqual(initialUserBarExtensionState)
    expect(vi.getTimerCount()).toBe(0)
    early.unmount()

    // Active in-flight update retains its timer across a version bump.
    mocks.machines = { machines: [machine("machine-1")], isSuccess: true }
    const bumping = await renderController({
      initialState: activeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] }),
    })
    expect(vi.getTimerCount()).toBe(1)
    await bumping.rerender("0.1.36")
    expect(bumping.current.state.update).toMatchObject({
      phase: "updating",
      acceptedMachineIds: ["machine-1"],
    })
    expect(vi.getTimerCount()).toBe(1)
    bumping.unmount()
    expect(vi.getTimerCount()).toBe(0)

    const unmounted = await renderController({
      initialState: activeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] }),
    })
    expect(vi.getTimerCount()).toBe(1)
    unmounted.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
