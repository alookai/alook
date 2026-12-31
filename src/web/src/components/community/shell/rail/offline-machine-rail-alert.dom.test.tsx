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
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { OfflineMachineRailAlert } from "./offline-machine-rail-alert"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  registry: { accountId: "u_owner" } as { accountId: string } | null,
  botsFetchSpy: vi.fn(),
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
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  const payload: MachinesResponse = { machines, complete: true, observed: true }
  client.setQueryData(communityKeys.machines(), payload)
  if (bots !== undefined) {
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots })
  }
  return render(
    <QueryClientProvider client={client}>
      {ui}
    </QueryClientProvider>,
  )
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
    expect(trigger).toHaveAttribute("aria-label", "1 offline machine (bots offline)")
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
  })

  it("uses plural aria-label when multiple offline machines have active bots", () => {
    const { getByTestId } = renderWithState(
      [
        makeMachine({ id: "m1", displayName: "Work Mac", status: "offline" }),
        makeMachine({ id: "m2", displayName: "Home Mac", status: "offline" }),
      ],
      [
        makeBot({ id: "b1", machineId: "m1", isActive: true }),
        makeBot({ id: "b2", machineId: "m2", isActive: true }),
      ],
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} />,
    )
    expect(getByTestId(tid.serverRailOfflineMachines)).toHaveAttribute(
      "aria-label",
      "2 offline machines (bots offline)",
    )
  })

  it("invokes onPopoverOpen only when opening the popover", () => {
    const onPopoverOpen = vi.fn()
    const { getByTestId } = renderWithState(
      [makeMachine({ id: "m1", displayName: "Work MacBook", status: "offline" })],
      [makeBot({ id: "b1", machineId: "m1", isActive: true })],
      <OfflineMachineRailAlert onOpenMachines={vi.fn()} onPopoverOpen={onPopoverOpen} />,
    )

    const trigger = getByTestId(tid.serverRailOfflineMachines)
    fireEvent.click(trigger)
    expect(onPopoverOpen).toHaveBeenCalledTimes(1)

    fireEvent.click(trigger)
    expect(onPopoverOpen).toHaveBeenCalledTimes(1)
  })

  it("renders localized not-connected-yet copy when an offline machine has never been seen", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      const { getByTestId, getByText } = renderWithState(
        [makeMachine({ id: "m-new", displayName: "Fresh Mac", status: "offline", lastSeenAt: null })],
        [makeBot({ id: "b1", machineId: "m-new", isActive: true })],
        <OfflineMachineRailAlert onOpenMachines={vi.fn()} />,
      )
      fireEvent.click(getByTestId(tid.serverRailOfflineMachines))
      expect(getByText(m.community_shell_rail_not_connected_yet())).toBeInTheDocument()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
