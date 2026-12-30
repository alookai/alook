import type { ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CommunityMachineQuotaUpdated, QuotaLimit } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import type { MachineBackendQuota, MachineObservations, MachineSummary, MachinesResponse } from "@/lib/community/bots/machines"
import {
  collectLowQuotaReminders,
  gentleReminderDismissStorageKey,
  readDismissedGentleReminders,
  writeDismissedGentleReminders,
} from "@/lib/community/rail/gentle-reminders"
import { handleMachineQuotaUpdated } from "@/lib/community/ws/presence-machine-events"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import { GentleRemindersRailAlert } from "./gentle-reminders-rail-alert"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  registry: { accountId: "u_owner" } as { accountId: string } | null,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => mocks.registry,
}))
vi.mock("../shell-overlays-bundle", async () => ({
  MachineQuotaCard: (await import("@/components/community/bots/bot-quota-summary")).MachineQuotaCard,
}))
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render: triggerRender, children }: { render?: ReactNode; children?: ReactNode }) => triggerRender ?? children ?? null,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
}))

const NOW_ISO = "2026-12-18T12:00:00.000Z"
const NOW_MS = Date.parse(NOW_ISO)
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function makeLimit(overrides: {
  limitId?: string
  product?: QuotaLimit["bucket"]["product"]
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
      product: overrides.product ?? { kind: "reported", id: overrides.productId ?? "claude", displayName: overrides.productName ?? "Claude" },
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

function makeMachine(
  id: string,
  displayName: string,
  quota?: MachineBackendQuota[],
  status: MachineSummary["status"] = "online",
): MachineSummary {
  return {
    id,
    hostname: `${id}.local`,
    displayName,
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.0",
    daemonVersion: "0.1.102",
    status,
    lastSeenAt: NOW_ISO,
    availableRuntimes: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: NOW_ISO,
    ...(quota ? { quota } : {}),
  }
}

function createSeededClient(machines: MachineSummary[], quotas: MachineObservations["quotas"]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const payload: MachinesResponse = { machines, complete: true, observed: true }
  client.setQueryData(communityKeys.machines(), payload)
  client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], { quotas })
  return client
}

function renderWithMachines(machines: MachineSummary[], quotas: MachineObservations["quotas"], ui: ReactNode) {
  const client = createSeededClient(machines, quotas)
  return { client, ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>) }
}

function dispatchOutsidePointerClick(target: Element) {
  const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
  const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
  const pointerUp = new Event("pointerup", { bubbles: true, cancelable: true })
  const mouseUp = new MouseEvent("mouseup", { bubbles: true, cancelable: true })
  const click = new MouseEvent("click", { bubbles: true, cancelable: true })
  act(() => {
    target.dispatchEvent(pointerDown)
    target.dispatchEvent(mouseDown)
    target.dispatchEvent(pointerUp)
    target.dispatchEvent(mouseUp)
    target.dispatchEvent(click)
  })
  return { pointerDown, click }
}

describe("collectLowQuotaReminders", () => {
  it("selects only primary pool limits strictly below 5% (including 0%), ignores secondary sub-quotas, >= 5%, expired resets, and legacy codex duplicates", () => {
    const futureReset = "2026-12-18T14:00:00.000Z"
    const pastReset = "2026-12-18T11:00:00.000Z"

    const m1 = makeMachine("m1", "Mac Studio", [
      // Triggers at 4.9% primary; ignores 1% Opus secondary and expired 0% limit
      makeQuotaEntry("m1", "claude", [
        makeLimit({ limitId: "five-hour", usedPercent: 95.1, resetsAt: futureReset }),
        makeLimit({ limitId: "opus", model: { kind: "reported", id: "claude-opus-4-6" }, usedPercent: 99, resetsAt: futureReset }),
        makeLimit({ limitId: "expired", usedPercent: 100, resetsAt: pastReset }),
      ]),
      // Triggers at 0% (usedPercent: 100) primary codex; ignores 1% codex-spark secondary
      makeQuotaEntry("m1", "codex-cli", [
        makeLimit({ limitId: "weekly", productId: "codex", productName: "Codex", durationSeconds: 604_800, windowName: "Weekly Limit Remaining", usedPercent: 100, resetsAt: futureReset }),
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
      { id: "cli_quota_low:m1:codex-cli", remaining: 0 },
      { id: "cli_quota_low:m1:claude", remaining: 4.9 },
    ])
  })

  it("handles offline machine policy, unknown products, and multi-machine tie-break ordering", () => {
    const resetSoon = "2026-12-18T13:00:00.000Z"
    const resetLater = "2026-12-18T16:00:00.000Z"

    const offlineWithReset = makeMachine(
      "m_off_ok",
      "Offline Mini",
      [makeQuotaEntry("m_off_ok", "claude", [makeLimit({ usedPercent: 97, resetsAt: resetLater })])],
      "offline",
    )
    const offlineWithoutReset = makeMachine(
      "m_off_stale",
      "Offline Stale",
      [makeQuotaEntry("m_off_stale", "claude", [makeLimit({ usedPercent: 99 })])],
      "offline",
    )
    const unknownProduct = makeMachine("m_a", "Studio A", [
      makeQuotaEntry("m_a", "custom-cli", [
        makeLimit({
          limitId: "main",
          product: { kind: "unknown", displayName: "Unknown Provider" },
          usedPercent: 97,
          resetsAt: resetSoon,
        }),
      ]),
    ])
    const samePctSameReset = makeMachine("m_b", "Studio B", [
      makeQuotaEntry("m_b", "claude", [makeLimit({ usedPercent: 97, resetsAt: resetSoon })]),
    ])

    const reminders = collectLowQuotaReminders([offlineWithReset, offlineWithoutReset, samePctSameReset, unknownProduct], NOW_MS)
    expect(reminders.map((r) => r.id)).toEqual([
      "cli_quota_low:m_a:custom-cli",
      "cli_quota_low:m_b:claude",
      "cli_quota_low:m_off_ok:claude",
    ])
  })
})

describe("dismissal storage", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("reads purely without writing during read, prunes expired entries on write, and survives malformed JSON / SecurityError", () => {
    const key = gentleReminderDismissStorageKey("acc_1")
    writeDismissedGentleReminders("acc_1", { expired: NOW_MS - 1000, active: NOW_MS + 60_000 }, NOW_MS)
    expect(Object.keys(JSON.parse(window.localStorage.getItem(key) ?? "{}"))).toEqual(["active"])

    // readDismissedGentleReminders is pure: filters expired in memory without mutating localStorage
    expect(readDismissedGentleReminders("acc_1", NOW_MS + 120_000)).toEqual({})
    expect(window.localStorage.getItem(key)).not.toBeNull()

    writeDismissedGentleReminders("acc_1", { active: NOW_MS + 60_000 }, NOW_MS + 120_000)
    expect(window.localStorage.getItem(key)).toBeNull()

    // Malformed JSON and non-object JSON fall back cleanly
    window.localStorage.setItem(key, "{not valid json")
    expect(readDismissedGentleReminders("acc_1", NOW_MS)).toEqual({})
    window.localStorage.setItem(key, "[]")
    expect(readDismissedGentleReminders("acc_1", NOW_MS)).toEqual({})

    // SecurityError from restricted storage never throws
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError") })
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError") })
    expect(readDismissedGentleReminders("acc_1", NOW_MS)).toEqual({})
    expect(() => writeDismissedGentleReminders("acc_1", { a: NOW_MS + 10_000 }, NOW_MS)).not.toThrow()
  })
})

describe("GentleRemindersRailAlert", () => {
  beforeEach(() => {
    window.localStorage.clear()
    mocks.hydrated = true
    mocks.registry = { accountId: "u_owner" }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("stays hidden when no CLI primary quota is below 5% or in preview mode", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_MS)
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

  it("renders frameless icon with red dot, opens real Popover + MachineQuotaCard (showing triggering 5h headline), supports outside-click & Escape focus restore, dismiss, and View usage", async () => {
    const onNavigate = vi.fn()
    const onOutsideClick = vi.fn()
    const futureReset = new Date(Date.now() + 2 * HOUR_MS).toISOString()
    // Dual-window provider: 5h = 2% left (triggers), weekly = 60% left -> card headline must show 2% left!
    const claude = makeQuotaEntry("m1", "claude", [
      makeLimit({ limitId: "five-hour", usedPercent: 98, resetsAt: futureReset }),
      makeLimit({ limitId: "weekly", durationSeconds: 604_800, windowName: "Weekly Limit Remaining", usedPercent: 40, resetsAt: new Date(Date.now() + 3 * DAY_MS).toISOString() }),
    ])
    const codex = makeQuotaEntry("m2", "codex-cli", [
      makeLimit({ limitId: "weekly", productId: "codex", productName: "Codex", durationSeconds: 604_800, windowName: "Weekly Limit Remaining", usedPercent: 98.5, resetsAt: futureReset }),
    ])

    renderWithMachines(
      [makeMachine("m1", "Mac Studio"), makeMachine("m2", "Linux Box")],
      [
        { machineId: "m1", quota: [claude] },
        { machineId: "m2", quota: [codex] },
      ],
      <div>
        <button type="button" onClick={onOutsideClick}>Outside target</button>
        <GentleRemindersRailAlert onNavigate={onNavigate} />
      </div>,
    )

    const trigger = screen.getByTestId(tid.serverRailGentleReminders)
    expect(trigger.className).toContain("bg-transparent")
    expect(trigger.querySelector(".bg-destructive")).not.toBeNull()
    expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull()

    // Click opens real Popover with real MachineQuotaCard elements
    fireEvent.click(trigger)
    const popover = await screen.findByTestId(tid.serverRailGentleRemindersPopover)
    await waitFor(() => {
      expect(popover.querySelectorAll("[data-quota-backend]")).toHaveLength(2)
    })
    expect(popover.querySelector("hr, [data-slot='separator']")).toBeNull()
    expect(popover.innerHTML).not.toMatch(/\b(?:border-t|border-b|divide-y)\b/)
    expect(popover.querySelector('[data-slot="scroll-area-viewport"]')?.className).toContain("scroll-fade-y")
    const macRow = screen.getByTestId(tid.serverRailGentleReminderRow("cli_quota_low:m1:claude"))
    const macLabel = screen.getByText("Mac Studio").parentElement!
    expect(macLabel).toHaveClass("font-medium", "text-foreground")
    expect(macLabel.querySelector("svg")).not.toBeNull()
    expect(macRow.contains(macLabel)).toBe(true)
    expect(popover.querySelectorAll("[data-quota-ring]")).toHaveLength(3)
    // Dual-window Claude card shows 2% left headline (not 60% weekly!)
    const claudeCard = popover.querySelector('[data-quota-backend="claude"]')
    expect(claudeCard?.textContent).toContain("2% left")

    // Outside click closes real Popover and swallows underlying click
    const outside = screen.getByRole("button", { name: "Outside target" })
    const seq = dispatchOutsidePointerClick(outside)
    await waitFor(() => expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull())
    expect(seq.pointerDown.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Reopen and press Escape -> closes popover and restores focus to trigger
    trigger.focus()
    fireEvent.click(trigger)
    await screen.findByTestId(tid.serverRailGentleRemindersPopover)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await waitFor(() => expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))

    // Reopen and click View usage -> closes popover and navigates to /c/me/bots
    fireEvent.click(trigger)
    await screen.findByTestId(tid.serverRailGentleRemindersPopover)
    fireEvent.click(screen.getByTestId(tid.serverRailGentleRemindersAction))
    expect(onNavigate).toHaveBeenCalledWith("/c/me/bots")
    await waitFor(() => expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull())

    // Reopen and dismiss both items -> last dismiss closes popover, hides trigger, persists to account localStorage
    fireEvent.click(trigger)
    await screen.findByTestId(tid.serverRailGentleRemindersPopover)
    fireEvent.click(screen.getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m2:codex-cli")))
    expect(screen.getByTestId(tid.serverRailGentleRemindersPopover).querySelectorAll("[data-quota-backend]")).toHaveLength(1)

    fireEvent.click(screen.getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m1:claude")))
    await waitFor(() => expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull())
    expect(screen.queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    const stored = JSON.parse(window.localStorage.getItem(gentleReminderDismissStorageKey("u_owner")) ?? "{}")
    expect(Object.keys(stored)).toHaveLength(2)
  })

  it("auto-expires active reminders past resetsAt, reappears on a new reset cycle, handles >24h chunked timers, no-resetsAt 24h TTL, and late-arriving expired resets", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_MS)

    // 1. Active reminder disappears past resetsAt, and dismissed reminder reappears on a new cycle
    const cycle1Reset = new Date(NOW_MS + 2 * HOUR_MS).toISOString()
    const cycle2Reset = new Date(NOW_MS + 7 * HOUR_MS).toISOString()
    const { client, queryByTestId } = renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 98, resetsAt: cycle1Reset })])] }],
      <GentleRemindersRailAlert onNavigate={vi.fn()} />,
    )
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()

    act(() => { vi.advanceTimersByTime(2 * HOUR_MS + 100) })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    // New cycle arrives -> reminder reappears; dismiss it -> stays hidden; new cycle 3 arrives -> reappears
    const cycle3Reset = new Date(NOW_MS + 12 * HOUR_MS).toISOString()
    act(() => {
      client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], {
        quotas: [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 97, resetsAt: cycle2Reset })])] }],
      })
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()
    act(() => {
      fireEvent.click(queryByTestId(tid.serverRailGentleReminders)!)
      vi.advanceTimersByTime(0)
    })
    act(() => {
      fireEvent.click(screen.getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m1:claude")))
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    act(() => {
      client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], {
        quotas: [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 98, resetsAt: cycle3Reset })])] }],
      })
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()

    // 2. Weekly reset > 24h (3 days) re-arms chunked 24h timers and expires cleanly on day 3
    const weeklyReset = new Date(Date.now() + 3 * DAY_MS).toISOString()
    act(() => {
      client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], {
        quotas: [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ limitId: "weekly", durationSeconds: 604_800, windowName: "Weekly Limit", usedPercent: 99, resetsAt: weeklyReset })])] }],
      })
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()
    act(() => { vi.advanceTimersByTime(2 * DAY_MS) })
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()
    act(() => { vi.advanceTimersByTime(DAY_MS + 100) })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    // 3. Late-arriving already-expired resetsAt after long mount does NOT stick
    act(() => { vi.advanceTimersByTime(5 * HOUR_MS) })
    const alreadyExpiredReset = new Date(Date.now() - 60_000).toISOString()
    act(() => {
      client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], {
        quotas: [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 99, resetsAt: alreadyExpiredReset })])] }],
      })
      vi.advanceTimersByTime(0)
    })
    act(() => { vi.advanceTimersByTime(0) })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    // 4. Dismissing a reminder without resetsAt applies a 24h TTL (not permanent silence)
    act(() => {
      client.setQueryData<MachineObservations>([...communityKeys.machines(), "observations"], {
        quotas: [{ machineId: "m1", quota: [makeQuotaEntry("m1", "claude", [makeLimit({ usedPercent: 98 })])] }],
      })
      vi.advanceTimersByTime(0)
    })
    const trigger = queryByTestId(tid.serverRailGentleReminders)!
    expect(trigger).not.toBeNull()
    act(() => {
      fireEvent.click(trigger)
      vi.advanceTimersByTime(0)
    })
    const dismissBtn = screen.getByTestId(tid.serverRailGentleReminderDismiss("cli_quota_low:m1:claude"))
    act(() => {
      fireEvent.click(dismissBtn)
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    const stored = JSON.parse(window.localStorage.getItem(gentleReminderDismissStorageKey("u_owner")) ?? "{}") as Record<string, number>
    const exp = Object.values(stored)[0]
    expect(exp).toBe(Date.now() + DAY_MS)
  })

  it("reacts live to WS machine.quota_updated with 0 HTTP fetches and clears when machine is removed", () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW_MS)
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    const { client, queryByTestId } = renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [] }],
      <GentleRemindersRailAlert onNavigate={vi.fn()} />,
    )
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()

    const quotaEvent: CommunityMachineQuotaUpdated = {
      type: "community:machine.quota_updated",
      machineId: "m1",
      observedAt: NOW_ISO,
      quota: {
        agentBackendId: "claude",
        observation: {
          status: "available",
          sourceEpoch: "A".repeat(22),
          planName: "Max",
          freshForSeconds: 300,
          limits: [makeLimit({ usedPercent: 98, resetsAt: new Date(NOW_MS + 2 * HOUR_MS).toISOString() })],
        },
      },
    }

    act(() => {
      handleMachineQuotaUpdated(quotaEvent, { queryClient: client } as never)
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).not.toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    // Removing machine from cache clears the alert immediately
    act(() => {
      client.setQueryData<MachinesResponse>(communityKeys.machines(), { machines: [], complete: true, observed: true })
      vi.advanceTimersByTime(0)
    })
    expect(queryByTestId(tid.serverRailGentleReminders)).toBeNull()
  })

  it("invokes onPopoverOpen only when opening the popover", async () => {
    const onPopoverOpen = vi.fn()
    const futureReset = new Date(Date.now() + 2 * HOUR_MS).toISOString()
    const claude = makeQuotaEntry("m1", "claude", [
      makeLimit({ limitId: "five-hour", usedPercent: 98, resetsAt: futureReset }),
    ])

    renderWithMachines(
      [makeMachine("m1", "Mac Studio")],
      [{ machineId: "m1", quota: [claude] }],
      <GentleRemindersRailAlert onNavigate={vi.fn()} onPopoverOpen={onPopoverOpen} />,
    )

    const trigger = screen.getByTestId(tid.serverRailGentleReminders)
    fireEvent.click(trigger)
    await screen.findByTestId(tid.serverRailGentleRemindersPopover)
    expect(onPopoverOpen).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await waitFor(() => expect(screen.queryByTestId(tid.serverRailGentleRemindersPopover)).toBeNull())
    expect(onPopoverOpen).toHaveBeenCalledTimes(1)
  })
})
