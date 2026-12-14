import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import type { MachineSummary, MachinesResponse } from "@/lib/community/bots/machines"
import {
  nextOfflineAlertDelayMs,
  OFFLINE_MACHINE_ALERT_GRACE_MS,
  selectOfflineMachinesWithActiveBots,
} from "@/hooks/community/use-offline-machines-with-active-bots"
import { WS_EVENTS } from "@alook/shared"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import {
  applyRuntimeUpdateStatusEvent,
  getRuntimeUpdateEntry,
  getRuntimeUpdateStore,
} from "@/lib/community/bots/runtime-updates"
import { OfflineMachineRailAlert } from "./offline-machine-rail-alert"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  registry: { accountId: "u_owner" } as { accountId: string } | null,
  botsFetchSpy: vi.fn(),
  latestVersionsFetchSpy: vi.fn(),
  popoverOpenChange: undefined as ((open: boolean) => void) | undefined,
  popoverOpen: false,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => mocks.registry,
}))
vi.mock("@/lib/community/bots/bots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/bots/bots")>()
  return {
    ...actual,
    botsOptions: () => ({
      queryKey: communityKeys.bots(),
      queryFn: async () => {
        mocks.botsFetchSpy()
        return { bots: [] } as BotsResourceResponse
      },
    }),
  }
})
vi.mock("@/lib/community/bots/runtime-updates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/bots/runtime-updates")>()
  return {
    ...actual,
    latestRuntimeVersionsOptions: () => ({
      queryKey: communityKeys.runtimeLatestVersions(),
      queryFn: async () => {
        mocks.latestVersionsFetchSpy()
        return { versions: {}, fetchedAt: "2026-12-14T10:00:00.000Z" }
      },
      staleTime: 20 * 60_000,
      refetchOnWindowFocus: false,
      retry: 1,
    }),
  }
})
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: triggerRender, children }: { render?: ReactNode; children?: ReactNode }) => triggerRender ?? children ?? null,
  TooltipContent: () => null,
}))
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children: ReactNode }) => {
    mocks.popoverOpen = Boolean(open)
    mocks.popoverOpenChange = onOpenChange
    return children
  },
  PopoverTrigger: ({ render: triggerRender }: { render?: ReactElement<{ onClick?: () => void }> }) => {
    if (triggerRender && isValidElement(triggerRender)) {
      return cloneElement(triggerRender, {
        onClick: () => {
          triggerRender.props.onClick?.()
          mocks.popoverOpenChange?.(!mocks.popoverOpen)
        },
      })
    }
    return null
  },
  PopoverContent: ({ children, side: _side, sideOffset: _sideOffset, align: _align, ...props }: { children: ReactNode; side?: string; sideOffset?: number; align?: string } & Record<string, unknown>) =>
    mocks.popoverOpen ? <div {...props}>{children}</div> : null,
}))

function makeMachine(overrides: Partial<MachineSummary> & { id: string }): MachineSummary {
  return {
    hostname: `${overrides.id}.local`,
    displayName: overrides.displayName ?? overrides.id,
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0",
    daemonVersion: "0.1.84",
    status: "offline",
    lastSeenAt: "2026-12-07T07:00:00.000Z",
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-07T07:00:00.000Z",
    ...overrides,
  }
}

function makeBot(overrides: { id: string; machineId: string; isActive?: boolean }) {
  return {
    runtime: "codex-cli",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    isActive: true,
    ...overrides,
  }
}

function renderWithState(
  machines: MachineSummary[],
  bots: ReturnType<typeof makeBot>[] | undefined,
  ui: ReactNode,
  latestVersions?: Record<string, string | null>,
  setupClient?: (client: QueryClient) => void,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  const payload: MachinesResponse = { machines, complete: true, observed: true }
  client.setQueryData(communityKeys.machines(), payload)
  if (bots !== undefined) {
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots })
  }
  if (latestVersions !== undefined) {
    client.setQueryData(communityKeys.runtimeLatestVersions(), {
      versions: latestVersions,
      fetchedAt: "2026-12-14T10:00:00.000Z",
    })
  }
  setupClient?.(client)
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        {ui}
      </QueryClientProvider>,
    ),
  }
}

describe("selectOfflineMachinesWithActiveBots", () => {
  it("selects only offline machines with at least one active bot past the 3-minute grace window, sorted by most recent lastSeenAt", () => {
    const nowMs = Date.parse("2026-12-07T07:30:00.000Z")
    const machines = [
      makeMachine({ id: "m_online", displayName: "Online Mac", status: "online", lastSeenAt: "2026-12-07T07:30:00.000Z" }),
      makeMachine({ id: "m_idle_offline", displayName: "Spare Laptop", status: "offline", lastSeenAt: "2026-12-07T07:20:00.000Z" }),
      makeMachine({ id: "m_inactive_bot", displayName: "Paused Host", status: "offline", lastSeenAt: "2026-12-07T07:25:00.000Z" }),
      makeMachine({ id: "m_flap", displayName: "Flapping Host", status: "offline", lastSeenAt: "2026-12-07T07:28:30.000Z" }),
      makeMachine({ id: "m_older", displayName: "Older Studio", status: "offline", lastSeenAt: "2026-12-07T06:00:00.000Z" }),
      makeMachine({ id: "m_recent", displayName: "Work MacBook", status: "offline", lastSeenAt: "2026-12-07T07:10:00.000Z" }),
      makeMachine({ id: "m_never", displayName: "Fresh Host", status: "offline", lastSeenAt: null, createdAt: "2026-12-07T07:00:00.000Z" }),
    ]
    const bots = [
      makeBot({ id: "b_online", machineId: "m_online", isActive: true }),
      makeBot({ id: "b_inactive", machineId: "m_inactive_bot", isActive: false }),
      makeBot({ id: "b_flap", machineId: "m_flap", isActive: true }),
      makeBot({ id: "b_older", machineId: "m_older", isActive: true }),
      makeBot({ id: "b_recent_1", machineId: "m_recent", isActive: true }),
      makeBot({ id: "b_recent_2", machineId: "m_recent", isActive: true }),
      makeBot({ id: "b_never", machineId: "m_never", isActive: true }),
    ]

    const result = selectOfflineMachinesWithActiveBots(machines, bots, nowMs, OFFLINE_MACHINE_ALERT_GRACE_MS)
    expect(result.map((entry) => entry.machine.id)).toEqual(["m_recent", "m_older", "m_never"])
    expect(result[0]?.activeBotCount).toBe(2)
    expect(nextOfflineAlertDelayMs(machines, bots, nowMs, OFFLINE_MACHINE_ALERT_GRACE_MS)).toBe(90_000)
  })
})

describe("OfflineMachineRailAlert", () => {
  beforeEach(() => {
    mocks.hydrated = true
    mocks.registry = { accountId: "u_owner" }
    mocks.botsFetchSpy.mockReset()
    mocks.latestVersionsFetchSpy.mockReset()
    mocks.popoverOpen = false
    mocks.popoverOpenChange = undefined
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("stays hidden and does not fetch bots when all machines are online", () => {
    const { queryByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Work MacBook", status: "online" })],
      undefined,
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} />,
    )

    expect(queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
    expect(mocks.botsFetchSpy).not.toHaveBeenCalled()
  })

  it("stays hidden when an offline machine has no active bots", () => {
    const { queryByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Spare Laptop", status: "offline" })],
      [makeBot({ id: "b1", machineId: "m1", isActive: false })],
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} />,
    )

    expect(queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
  })

  it("renders bottom-left alert, opens popover with machine and offline bot count, and navigates to Machines", () => {
    const onOpenMachines = vi.fn()
    const { getByTestId, queryByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Work MacBook", status: "offline", lastSeenAt: "2026-12-07T07:00:00.000Z" })],
      [
        makeBot({ id: "b1", machineId: "m1", isActive: true }),
        makeBot({ id: "b2", machineId: "m1", isActive: true }),
      ],
      <OfflineMachineRailAlert onOpenMachines={onOpenMachines} />,
    )

    const trigger = getByTestId(tid.serverRailOfflineMachines)
    expect(trigger).toHaveAttribute("aria-label", "1 offline machine with active bots")
    expect(queryByTestId(tid.serverRailOfflineMachinesPopover)).toBeNull()

    fireEvent.click(trigger)
    const popover = getByTestId(tid.serverRailOfflineMachinesPopover)
    expect(popover).toHaveTextContent("Offline machines")
    expect(popover).toHaveTextContent("1 offline")
    expect(popover).toHaveTextContent("Work MacBook")
    expect(popover).toHaveTextContent("2 bots offline")
    expect(popover.querySelector("a")).toBeNull()

    fireEvent.click(getByTestId(tid.serverRailOfflineMachinesOpen))
    expect(onOpenMachines).toHaveBeenCalledTimes(1)
    expect(queryByTestId(tid.serverRailOfflineMachinesPopover)).toBeNull()
  })

  it("suppresses offline machines below the 3-minute grace window and reveals them automatically once 3 minutes elapse", () => {
    vi.useFakeTimers()
    const baseNow = Date.parse("2026-12-07T07:30:00.000Z")
    vi.setSystemTime(baseNow)

    const { queryByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Work MacBook", status: "offline", lastSeenAt: new Date(baseNow - 170_000).toISOString() })],
      [makeBot({ id: "b1", machineId: "m1", isActive: true })],
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} />,
    )

    expect(queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
    act(() => {
      vi.advanceTimersByTime(10_100)
    })
    expect(queryByTestId(tid.serverRailOfflineMachines)).not.toBeNull()
    vi.useRealTimers()
  })

  it("stays hidden in preview navigation mode", () => {
    const { queryByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Work MacBook", status: "offline" })],
      [makeBot({ id: "b1", machineId: "m1", isActive: true })],
      <CommunityPreviewNavigation value={true}>
        <OfflineMachineRailAlert onOpenMachines={vi.fn()} />
      </CommunityPreviewNavigation>,
    )

    expect(queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
    expect(queryByTestId(tid.serverRailRuntimeUpdates)).toBeNull()
    expect(mocks.latestVersionsFetchSpy).not.toHaveBeenCalled()
  })

  it("renders calm CLI update rail alert strictly for supported CLIs, excluding manual/app_managed", () => {
    const onOpenMachines = vi.fn()
    const onTriggerRuntimeUpdate = vi.fn()

    const { getByTestId, queryByTestId } = renderWithState(
      [
        makeMachine({
          id: "m_online",
          displayName: "Work MacBook",
          status: "online",
          availableRuntimes: [
            {
              id: "claude",
              version: "1.0.2",
              status: "healthy",
              installMethod: "npm",
              updateCapability: "supported",
            },
            {
              id: "opencode",
              version: "1.2.0",
              status: "healthy",
              installMethod: "brew",
              updateCapability: "manual",
            },
            {
              id: "cursor",
              version: "0.48.0",
              status: "healthy",
              installMethod: "app_managed",
              updateCapability: "app_managed",
            },
          ],
        }),
      ],
      [],
      <OfflineMachineRailAlert
        onOpenMachines={onOpenMachines}
        onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
      />,
      { claude: "1.0.5", opencode: "1.3.1", cursor: "0.50.0" },
    )

    expect(queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
    const trigger = getByTestId(tid.serverRailRuntimeUpdates)
    expect(trigger).toHaveAttribute("aria-label", "1 CLI update available")

    fireEvent.click(trigger)
    const popover = getByTestId(tid.serverRailRuntimeUpdatesPopover)
    expect(popover).toHaveTextContent("CLI updates available")
    expect(popover).toHaveTextContent("1 update")
    expect(popover).toHaveTextContent("Work MacBook")
    expect(popover).toHaveTextContent("Claude")
    expect(popover).toHaveTextContent("v1.0.2")
    expect(popover).toHaveTextContent("v1.0.5")
    expect(popover).not.toHaveTextContent("OpenCode")
    expect(popover).not.toHaveTextContent("Cursor")
    expect(popover).not.toHaveTextContent("Copy")
    expect(queryByTestId(tid.serverRailRuntimeUpdateRow("m_online", "opencode"))).toBeNull()

    const claudeRow = getByTestId(tid.serverRailRuntimeUpdateRow("m_online", "claude"))
    const updateButton = claudeRow.querySelector("button")
    expect(updateButton).not.toBeNull()
    expect(updateButton).toHaveTextContent("Update")
    fireEvent.click(updateButton!)
    expect(onTriggerRuntimeUpdate).toHaveBeenCalledWith({
      machineId: "m_online",
      runtimeId: "claude",
      previousVersion: "1.0.2",
    })

    const headerJumpBtn = getByTestId(tid.serverRailOfflineMachinesOpen)
    expect(headerJumpBtn).toHaveAttribute("aria-label", "Open Machines")
    fireEvent.click(headerJumpBtn)
    expect(onOpenMachines).toHaveBeenCalledTimes(1)
  })

  it("keeps offline alert priority when both offline machines and online CLI updates exist, showing both sections in one popover", () => {
    const { getByTestId, queryByTestId } = renderWithState(
      [
        makeMachine({
          id: "m_offline",
          displayName: "Render Mini",
          status: "offline",
          lastSeenAt: "2026-12-07T07:00:00.000Z",
        }),
        makeMachine({
          id: "m_online",
          displayName: "Work MacBook",
          status: "online",
          availableRuntimes: [
            {
              id: "claude",
              version: "1.0.2",
              status: "healthy",
              installMethod: "npm",
              updateCapability: "supported",
            },
          ],
        }),
      ],
      [makeBot({ id: "b1", machineId: "m_offline", isActive: true })],
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} onTriggerRuntimeUpdate={vi.fn()} />,
      { claude: "1.0.5" },
    )

    // Single slot keeps offline priority trigger and never stacks a second rail icon.
    expect(queryByTestId(tid.serverRailRuntimeUpdates)).toBeNull()
    const trigger = getByTestId(tid.serverRailOfflineMachines)
    fireEvent.click(trigger)

    const popover = getByTestId(tid.serverRailOfflineMachinesPopover)
    expect(popover).toHaveTextContent("Offline machines")
    expect(popover).toHaveTextContent("Render Mini")
    expect(getByTestId(tid.serverRailRuntimeUpdatesSection)).toHaveTextContent("CLI updates available")
    expect(popover).toHaveTextContent("Work MacBook")
    expect(popover).toHaveTextContent("Claude")
  })

  it("dispatches Update all across eligible supported CLIs via Promise.allSettled and stays hidden when only manual/app_managed CLIs are outdated", async () => {
    const dispatched: Array<{ machineId: string; runtimeId: string }> = []
    const onTriggerRuntimeUpdate = vi.fn(async (input: { machineId: string; runtimeId: string }) => {
      dispatched.push({ machineId: input.machineId, runtimeId: input.runtimeId })
      if (input.runtimeId === "opencode") {
        throw new Error("partial failure")
      }
    })

    const { getByTestId, client, unmount } = renderWithState(
      [
        makeMachine({
          id: "m_work",
          displayName: "Work MacBook",
          status: "online",
          availableRuntimes: [
            { id: "claude", version: "1.0.2", status: "healthy", installMethod: "npm", updateCapability: "supported" },
            { id: "codex-cli", version: "0.14.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
            { id: "pi", version: "2.3.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
            { id: "cursor", version: "0.48.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
          ],
        }),
        makeMachine({
          id: "m_studio",
          displayName: "Studio Linux",
          status: "online",
          availableRuntimes: [
            { id: "opencode", version: "1.1.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
          ],
        }),
      ],
      [],
      <OfflineMachineRailAlert
        onOpenMachines={vi.fn()}
        onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
      />,
      { claude: "1.0.5", "codex-cli": "0.15.2", opencode: "1.3.1", pi: "2.4.0", cursor: "0.50.0" },
      (qc) => {
        applyRuntimeUpdateStatusEvent(qc, {
          type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
          requestId: "req-codex",
          machineId: "m_work",
          runtimeId: "codex-cli",
          status: "updating",
        })
      },
    )

    const trigger = getByTestId(tid.serverRailRuntimeUpdates)
    expect(trigger).toHaveAttribute("aria-label", "3 CLI updates available")
    fireEvent.click(trigger)
    const updateAllBtn = getByTestId(tid.serverRailRuntimeUpdatesAll)
    expect(updateAllBtn).toHaveTextContent("Update all (2)")
    expect(updateAllBtn).not.toBeDisabled()

    fireEvent.click(updateAllBtn)
    await vi.waitFor(() => expect(onTriggerRuntimeUpdate).toHaveBeenCalledTimes(2))
    expect(dispatched).toEqual([
      { machineId: "m_studio", runtimeId: "opencode" },
      { machineId: "m_work", runtimeId: "claude" },
    ])

    // Once all supported runtimes are in-flight, Update all switches to disabled Updating…
    act(() => {
      applyRuntimeUpdateStatusEvent(client, {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-claude",
        machineId: "m_work",
        runtimeId: "claude",
        status: "queued",
      })
      applyRuntimeUpdateStatusEvent(client, {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-opencode",
        machineId: "m_studio",
        runtimeId: "opencode",
        status: "updating",
      })
    })
    expect(getByTestId(tid.serverRailRuntimeUpdatesAll)).toHaveTextContent("Updating…")
    expect(getByTestId(tid.serverRailRuntimeUpdatesAll)).toBeDisabled()

    unmount()
    mocks.popoverOpen = false

    // Manual-only and app_managed outdated runtimes stay completely hidden from the rail alert.
    const manualOnlyView = renderWithState(
      [
        makeMachine({
          id: "m_manual",
          displayName: "Manual Host",
          status: "online",
          availableRuntimes: [
            { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
            { id: "cursor", version: "0.48.0", status: "healthy", installMethod: "app_managed", updateCapability: "app_managed" },
          ],
        }),
      ],
      [],
      <OfflineMachineRailAlert
        onOpenMachines={vi.fn()}
        onTriggerRuntimeUpdate={vi.fn()}
      />,
      { opencode: "1.3.1", cursor: "0.50.0" },
    )
    expect(manualOnlyView.queryByTestId(tid.serverRailRuntimeUpdates)).toBeNull()
    expect(manualOnlyView.queryByTestId(tid.serverRailOfflineMachines)).toBeNull()
  })

  it("re-enables Update and Update all when 1.0.6 ships after 1.0.2 -> 1.0.5 succeeded, and clears succeeded entries on close", async () => {
    const onTriggerRuntimeUpdate = vi.fn()
    const { getByTestId, client } = renderWithState(
      [
        makeMachine({
          id: "m_online",
          displayName: "Work MacBook",
          status: "online",
          availableRuntimes: [
            {
              id: "claude",
              version: "1.0.5",
              status: "healthy",
              installMethod: "npm",
              updateCapability: "supported",
            },
            {
              id: "codex-cli",
              version: "0.14.0",
              status: "healthy",
              installMethod: "npm",
              updateCapability: "supported",
            },
          ],
        }),
      ],
      [],
      <OfflineMachineRailAlert
        onOpenMachines={vi.fn()}
        onTriggerRuntimeUpdate={onTriggerRuntimeUpdate}
      />,
      { claude: "1.0.6", "codex-cli": "0.15.2" },
      (qc) => {
        applyRuntimeUpdateStatusEvent(qc, {
          type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
          requestId: "req-prev",
          machineId: "m_online",
          runtimeId: "claude",
          status: "succeeded",
          previousVersion: "1.0.2",
          newVersion: "1.0.5",
        })
        applyRuntimeUpdateStatusEvent(qc, {
          type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
          requestId: "req-codex",
          machineId: "m_online",
          runtimeId: "codex-cli",
          status: "updating",
          previousVersion: "0.14.0",
        })
      },
    )

    const trigger = getByTestId(tid.serverRailRuntimeUpdates)
    expect(trigger).toHaveAttribute("aria-label", "2 CLI updates available")
    fireEvent.click(trigger)

    const claudeRow = getByTestId(tid.serverRailRuntimeUpdateRow("m_online", "claude"))
    expect(claudeRow).not.toHaveTextContent("Updated to v1.0.5")
    expect(claudeRow).toHaveTextContent("v1.0.5")
    expect(claudeRow).toHaveTextContent("v1.0.6")
    const claudeBtn = claudeRow.querySelector("button")
    expect(claudeBtn).toHaveTextContent("Update")

    const updateAllBtn = getByTestId(tid.serverRailRuntimeUpdatesAll)
    expect(updateAllBtn).toHaveTextContent("Update all")
    expect(updateAllBtn).not.toBeDisabled()
    fireEvent.click(updateAllBtn)
    await vi.waitFor(() =>
      expect(onTriggerRuntimeUpdate).toHaveBeenCalledWith({
        machineId: "m_online",
        runtimeId: "claude",
        previousVersion: "1.0.5",
      }),
    )

    // Seed a non-expired succeeded entry (e.g. completed while popover was open) and close the popover.
    act(() => {
      applyRuntimeUpdateStatusEvent(client, {
        type: WS_EVENTS.RUNTIME_UPDATE_STATUS,
        requestId: "req-done",
        machineId: "m_online",
        runtimeId: "pi",
        status: "succeeded",
        previousVersion: "2.3.0",
        newVersion: "2.4.0",
      })
    })
    expect(getRuntimeUpdateEntry(getRuntimeUpdateStore(client).get(), "m_online", "pi")?.status).toBe("succeeded")

    // Closing the rail popover clears succeeded entries while preserving in-flight updates.
    fireEvent.click(trigger)
    expect(getRuntimeUpdateEntry(getRuntimeUpdateStore(client).get(), "m_online", "pi")).toBeUndefined()
    expect(getRuntimeUpdateEntry(getRuntimeUpdateStore(client).get(), "m_online", "claude")).toBeUndefined()
    expect(getRuntimeUpdateEntry(getRuntimeUpdateStore(client).get(), "m_online", "codex-cli")?.status).toBe("updating")
  })
})
