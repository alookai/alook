import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { QuotaLimit } from "@alook/shared"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import type { MachineBackendQuota, MachineObservations, MachineSummary, MachinesResponse } from "@/lib/community/bots/machines"
import {
  collectLowQuotaReminders,
  gentleReminderDismissStorageKey,
  readDismissedGentleReminders,
  writeDismissedGentleReminders,
} from "@/lib/community/rail/gentle-reminders"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { GentleRemindersRailAlert } from "./gentle-reminders-rail-alert"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  registry: { accountId: "u_owner" } as { accountId: string } | null,
  popoverOpenChange: undefined as ((open: boolean) => void) | undefined,
  popoverOpen: false,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => mocks.registry,
}))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: triggerRender, children }: { render?: ReactNode; children?: ReactNode }) => triggerRender ?? children ?? null,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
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
  PopoverContent: ({ children, side: _s, sideOffset: _so, align: _a, alignOffset: _ao, initialFocus: _if, finalFocus: _ff, ...props }: { children: ReactNode } & Record<string, unknown>) =>
    mocks.popoverOpen ? <div {...props}>{children}</div> : null,
}))

const NOW_ISO = "2026-12-18T12:00:00.000Z"
const NOW_MS = Date.parse(NOW_ISO)

function makeLimit(overrides: {
  limitId?: string
  productId?: string
  productName?: string
  model?: QuotaLimit["bucket"]["model"]
  windowName?: string
  durationSeconds?: number
  usedPercent: number
  resetsAt?: string
}): QuotaLimit {
  return {
    bucket: {
      limitId: overrides.limitId ?? "five-hour",
      product: { kind: "reported", id: overrides.productId ?? "claude", displayName: overrides.productName ?? "Claude" },
      model: overrides.model ?? { kind: "not_applicable" },
      window: { kind: "rolling", durationSeconds: overrides.durationSeconds ?? 18_000, displayName: overrides.windowName ?? "Five Hour Limit Remaining" },
    },
    usedPercent: overrides.usedPercent,
    ...(overrides.resetsAt !== undefined ? { resetsAt: overrides.resetsAt } : {}),
  }
}

function makeQuotaEntry(machineId: string, backendId: string, limits: QuotaLimit[]): MachineBackendQuota {
  return {
    scope: { kind: "machine_backend", machineId, agentBackendId: backendId },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: {
      status: "available",
      observedAt: "2026-12-18T11:58:00.000Z",
      planName: backendId === "claude" ? "Max" : "Pro",
      limits,
    },
  }
}

function makeMachine(id: string, displayName: string, quota?: MachineBackendQuota[]): MachineSummary {
  return {
    id,
    hostname: `${id}.local`,
    displayName,
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0",
    daemonVersion: "0.1.102",
    status: "online",
    lastSeenAt: NOW_ISO,
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: NOW_ISO,
    ...(quota ? { quota } : {}),
  }
}

function renderWithMachines(machines: MachineSummary[], quotas: MachineObservations["quotas"], ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const payload: MachinesResponse = { machines, complete: true, observed: true }
  client.setQueryData(communityKeys.machines(), payload)
  client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], { quotas })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

describe("collectLowQuotaReminders", () => {
  it("selects only primary pool limits strictly below 5%, ignoring secondary sub-quotas, >= 5%, expired resets, and legacy codex duplicates", () => {
    const futureReset = "2026-12-18T14:00:00.000Z"
    const pastReset = "2026-12-18T11:00:00.000Z"

    const m1 = makeMachine("m1", "Mac Studio", [
      // Triggers at 4.9% primary; ignores 1% Opus secondary and expired 0% limit
      makeQuotaEntry("m1", "claude", [
        makeLimit({ limitId: "five-hour", usedPercent: 95.1, resetsAt: futureReset }),
        makeLimit({ limitId: "opus", model: { kind: "reported", id: "claude-opus-4-6" }, usedPercent: 99, resetsAt: futureReset }),
        makeLimit({ limitId: "expired", usedPercent: 100, resetsAt: pastReset }),
      ]),
      // Triggers at 1.5% primary codex; ignores 1% codex-spark secondary
      makeQuotaEntry("m1", "codex-cli", [
        makeLimit({ limitId: "weekly", productId: "codex", productName: "Codex", durationSeconds: 604_800, windowName: "Weekly Limit Remaining", usedPercent: 98.5, resetsAt: futureReset }),
        makeLimit({ limitId: "spark", productId: "codex-spark", productName: "Codex Spark", usedPercent: 99, resetsAt: futureReset }),
      ]),
      // Legacy codex duplicate must be deduplicated because codex-cli is present
      makeQuotaEntry("m1", "codex", [
        makeLimit({ limitId: "legacy", productId: "codex", productName: "Codex", usedPercent: 99, resetsAt: futureReset }),
      ]),
      // Exactly 5.0% remaining must NOT trigger
      makeQuotaEntry("m1", "agy", [
        makeLimit({ limitId: "gemini-5h", productId: "antigravity", productName: "Antigravity", usedPercent: 95, resetsAt: futureReset }),
      ]),
    ])

    const reminders = collectLowQuotaReminders([m1], NOW_MS)
    expect(reminders.map((r) => ({ id: r.id, remaining: r.remainingPercent }))).toEqual([
      { id: "cli_quota_low:m1:codex-cli", remaining: 1.5 },
      { id: "cli_quota_low:m1:claude", remaining: 4.9 },
    ])
  })
})

describe("dismissal storage", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("persists per-account dismissals and auto-prunes expired reset windows", () => {
    const key = gentleReminderDismissStorageKey("acc_1")
    writeDismissedGentleReminders("acc_1", { expired: NOW_MS - 1000, active: NOW_MS + 60_000 }, NOW_MS)
    expect(Object.keys(JSON.parse(window.localStorage.getItem(key) ?? "{}"))).toEqual(["active"])
    expect(readDismissedGentleReminders("acc_1", NOW_MS + 120_000)).toEqual({})
    expect(window.localStorage.getItem(key)).toBeNull()
  })
})

describe("GentleRemindersRailAlert", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_MS)
    window.localStorage.clear()
    mocks.hydrated = true
    mocks.registry = { accountId: "u_owner" }
    mocks.popoverOpen = false
    mocks.popoverOpenChange = undefined
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("stays hidden when no CLI primary quota is below 5% or in preview mode", () => {
    const healthy = makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 95, resetsAt: "2026-12-18T14:00:00.000Z" })])
    const { queryByTestId, unmount } = renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [healthy] }],
      <GentleRemindersRailAlert onNavigate={vi.fn()} />,
    )
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()
    unmount()

    const low = makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 97, resetsAt: "2026-12-18T14:00:00.000Z" })])
    const preview = renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [low] }],
      <CommunityPreviewNavigation value={true}>
        <GentleRemindersRailAlert onNavigate={vi.fn()} />
      </CommunityPreviewNavigation>,
    )
    expect(preview.queryByTestId(tid.serverRailGentleReminders)).toBeNull()
  })

  it("renders frameless icon with red dot, opens real MachineQuotaCard popover, supports per-item dismiss, and closes on View usage", () => {
    const onNavigate = vi.fn()
    const futureReset = "2026-12-18T14:00:00.000Z"
    const claude = makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 97, resetsAt: futureReset })])
    const codex = makeQuotaEntry("m1", "codex-cli", [
      makeLimit({ limitId: "weekly", productId: "codex", productName: "Codex", durationSeconds: 604_800, windowName: "Weekly Limit Remaining", usedPercent: 98.5, resetsAt: futureReset }),
    ])

    const { getByTestId, queryByTestId, container } = renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [claude, codex] }],
      <GentleRemindersRailAlert onNavigate={onNavigate} />,
    )

    const trigger = getByTestId(tid.serverRailGentleReminders)
    expect(trigger.className).toContain("bg-transparent")
    expect(trigger.querySelector(".bg-destructive")).not.toBeNull()
    expect(queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull()

    // Click opens popover with real MachineQuotaCard elements
    act(() => { fireEvent.click(trigger) })
    const popover = getByTestId(tid.serverRailGentleRemindersPopover)
    expect(popover.querySelectorAll("[data-quota-backend]")).toHaveLength(2)
    expect(popover.querySelectorAll("[data-quota-ring]")).toHaveLength(2)

    // Clicking View usage closes popover and navigates to /c/me/bots
    act(() => { fireEvent.click(getByTestId(tid.serverRailGentleRemindersAction)) })
    expect(onNavigate).toHaveBeenCalledWith("/c/me/bots")
    expect(queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull()

    // Reopen and dismiss both items -> last dismiss closes popover, hides trigger, persists to account localStorage
    act(() => { fireEvent.click(getByTestId(tid.serverRailGentleReminders)) })
    act(() => { fireEvent.click(getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m1:codex-cli"))) })
    expect(container.querySelectorAll("[data-quota-backend]")).toHaveLength(1)

    act(() => { fireEvent.click(getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m1:claude"))) })
    expect(queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull()
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    const stored = JSON.parse(window.localStorage.getItem(gentleReminderDismissStorageKey("u_owner")) ?? "{}")
    expect(Object.keys(stored)).toHaveLength(2)
  })
})
