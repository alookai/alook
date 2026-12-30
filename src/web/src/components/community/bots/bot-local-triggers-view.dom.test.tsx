import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerSummary } from "@alook/shared"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { formatLocalTriggerInterval, resolveTriggerStatus } from "./bot-local-triggers-format"
import { BotLocalTriggersView } from "./bot-local-triggers-view"

function defaultLiveState() {
  return {
    triggers: undefined as LocalTriggerSummary[] | undefined,
    loading: false,
    pending: false,
    unavailable: undefined as string | undefined,
    error: undefined as string | undefined,
    machineOffline: false,
    reload: vi.fn().mockResolvedValue(true),
    setEnabled: vi.fn().mockResolvedValue(true),
    runNow: vi.fn().mockResolvedValue(true),
    remove: vi.fn().mockResolvedValue(true),
  }
}

const mocks = vi.hoisted(() => ({
  bots: [{ id: "bot-1", name: "Evan", machineId: "mach-1", isActive: true }] as Array<{
    id: string
    name: string
    machineId: string
    isActive?: boolean
  }>,
  botsPending: false,
  botsError: false,
  machines: [{ id: "mach-1", status: "online" }] as Array<{ id: string; status?: string }>,
  machinesPending: false,
  liveState: {} as ReturnType<typeof defaultLiveState>,
  useBotLocalTriggersCalls: [] as Array<[string, string, boolean, boolean | undefined]>,
  startChat: vi.fn(),
  routerPush: vi.fn(),
  navigatePath: vi.fn(),
  machinesRefetch: vi.fn(),
  botsRefetch: vi.fn(),
  hoverCapable: false,
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (s: (v: unknown) => unknown) => s({ profileViewerId: "viewer-1", profileAccountEpoch: 0 }),
}))
vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({ cancelPendingNavigation: vi.fn(), navigatePath: mocks.navigatePath }),
}))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityModuleLocation: () => ({
    router: { push: mocks.routerPush, replace: vi.fn() },
    searchParams: new URLSearchParams(""),
  }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mocks.bots,
    data: mocks.botsError ? undefined : mocks.bots,
    isPending: mocks.botsPending,
    profilesPending: false,
    isError: mocks.botsError,
    error: mocks.botsError ? new Error("boom") : null,
    isFetching: false,
    refetch: mocks.botsRefetch,
  }),
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: mocks.machines, isPending: mocks.machinesPending, refetch: mocks.machinesRefetch }),
}))
vi.mock("@/hooks/community/use-bot-local-triggers", () => ({
  useBotLocalTriggers: (botId: string, machineId: string, online: boolean, botActive?: boolean) => {
    mocks.useBotLocalTriggersCalls.push([botId, machineId, online, botActive])
    return mocks.liveState
  },
}))
vi.mock("@/hooks/community/use-community-view-source", () => ({ useCommunityViewSource: () => ({}) }))
vi.mock("@/hooks/community/use-start-bot-chat", () => ({
  useStartBotChat: () => ({ start: mocks.startChat, pending: false }),
}))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => mocks.hoverCapable }))
vi.mock("@/components/avatar", () => ({ AgentAvatar: () => <span /> }))

function makeTrigger(overrides: Partial<LocalTriggerSummary> = {}): LocalTriggerSummary {
  const iso = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
  return {
    id: "lt_build_1",
    name: "Build watcher",
    description: "Checks local build output.",
    intervalSec: 300,
    timeoutSec: 30,
    enabled: true,
    nextDueAt: iso(3),
    createdAt: iso(-60),
    updatedAt: iso(-2),
    lastRunAt: iso(-2),
    lastFiredAt: iso(-10),
    lastStatus: "fired",
    lastDurationMs: 250,
    lastError: null,
    lastSummary: null,
    runCount: 5,
    fireCount: 2,
    consecutiveFailures: 0,
    skippedOverlaps: 0,
    running: true,
    inFlight: false,
    nextRunAt: iso(3),
    ...overrides,
  }
}

describe("BotLocalTriggersView", () => {
  beforeEach(() => {
    Object.assign(mocks, {
      bots: [{ id: "bot-1", name: "Evan", machineId: "mach-1", isActive: true }],
      botsPending: false,
      botsError: false,
      machines: [{ id: "mach-1", status: "online" }],
      machinesPending: false,
      hoverCapable: false,
      liveState: defaultLiveState(),
    })
    mocks.useBotLocalTriggersCalls.length = 0
    mocks.startChat.mockReset()
    mocks.routerPush.mockReset()
    mocks.navigatePath.mockReset()
    mocks.machinesRefetch.mockReset()
    mocks.botsRefetch.mockReset()
  })

  it("formats intervals and shows Fetching from your computer while loading", () => {
    expect(
      [45, 60, 300, 3600, 7200, 86_400, 259_200].map(formatLocalTriggerInterval),
    ).toEqual(["Every 45 sec", "Every minute", "Every 5 min", "Every hour", "Every 2 hr", "Every day", "Every 3 days"])
    mocks.liveState.loading = true
    render(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Fetching from your machine…")).toBeVisible()
    expect(screen.getByText("Alook doesn't store these in the cloud, so loading may take a moment.")).toBeVisible()
  })

  it("renders trigger states and wires switch, run now, delete, reload, and ask bot", async () => {
    const user = setupUser()
    mocks.liveState.triggers = [
      makeTrigger({ id: "lt_running", name: "Build watcher" }),
      makeTrigger({ id: "lt_flight", name: "Folder watch", inFlight: true, lastFiredAt: null }),
      makeTrigger({
        id: "lt_failed",
        name: "DB health",
        enabled: false,
        running: false,
        lastStatus: "paused_failures",
        lastError: "Could not reach localhost:5432.",
        lastFiredAt: null,
        lastRunAt: null,
      }),
      makeTrigger({ id: "lt_paused", name: "Nightly backup", enabled: false, running: false, lastStatus: "silent" }),
    ]
    render(<BotLocalTriggersView embedded />)

    for (const label of [
      "Build watcher", "Running", "Checking now…", "Paused after errors", "Could not reach localhost:5432.", "Paused",
    ]) {
      expect(screen.getByText(label)).toBeVisible()
    }

    await user.click(screen.getByTestId("local-triggers-ask-bot"))
    expect(mocks.startChat).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1", content: "Help me add a local trigger." }),
    )
    await user.click(screen.getByTestId("local-trigger-lt_running-switch"))
    expect(mocks.liveState.setEnabled).toHaveBeenCalledWith("lt_running", false)
    await user.click(screen.getByTestId("local-trigger-lt_running-menu"))
    await user.click(await screen.findByRole("menuitem", { name: "Run check now" }))
    expect(mocks.liveState.runNow).toHaveBeenCalledWith("lt_running")
    await user.click(screen.getByTestId("local-trigger-lt_running-menu"))
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }))
    await user.click(await screen.findByRole("button", { name: "Delete trigger" }))
    expect(mocks.liveState.remove).toHaveBeenCalledWith("lt_running")
    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(mocks.liveState.reload).toHaveBeenCalledTimes(1)
  })

  it("handles presets, offline CTA, loading/error/empty bots, unknown machine, and next-run units", async () => {
    const user = setupUser()
    mocks.liveState.triggers = []
    const view = render(<BotLocalTriggersView embedded />)
    expect(screen.getByText("No local triggers yet")).toBeVisible()
    expect(screen.getByText("Check a custom tool")).toBeVisible()
    expect(screen.getByText("Checks run on your schedule.")).toBeVisible()
    await user.click(screen.getByTestId("local-trigger-preset-watch-folder"))
    expect(mocks.startChat).toHaveBeenCalledWith(expect.objectContaining({ botId: "bot-1" }))

    const onReconnect = vi.fn()
    mocks.machines = [{ id: "mach-1", status: "offline" }]
    Object.assign(mocks.liveState, {
      triggers: undefined,
      machineOffline: true,
      unavailable: "This computer is offline. Reconnect to view local triggers.",
    })
    view.rerender(<BotLocalTriggersView embedded onReconnectMachine={onReconnect} />)
    await user.click(screen.getByRole("button", { name: "Reconnect machine" }))
    expect(onReconnect).toHaveBeenCalledWith("mach-1")

    mocks.botsPending = true
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByLabelText("Loading bots")).toBeVisible()
    view.rerender(<BotLocalTriggersView />)
    expect(screen.getByLabelText("Loading bots")).toBeVisible()

    mocks.botsPending = false
    mocks.botsError = true
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Couldn't load your bots.")).toBeVisible()
    view.rerender(<BotLocalTriggersView />)
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.botsRefetch).toHaveBeenCalledTimes(1)

    mocks.botsError = false
    mocks.bots = []
    view.rerender(<BotLocalTriggersView embedded />)
    await user.click(screen.getByRole("button", { name: "Open My Bots" }))
    expect(mocks.routerPush).toHaveBeenCalledWith("/c/me/bots")

    mocks.bots = [{ id: "bot-1", name: "Evan", machineId: "mach-1" }]
    mocks.machines = []
    view.rerender(<BotLocalTriggersView embedded />)
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.machinesRefetch).toHaveBeenCalledTimes(1)
    mocks.machinesPending = true
    view.rerender(<BotLocalTriggersView embedded />)
    mocks.machinesPending = false

    mocks.hoverCapable = true
    mocks.machines = [{ id: "mach-1", status: "offline" }]
    Object.assign(mocks.liveState, {
      machineOffline: true,
      unavailable: "This computer is offline.",
      error: "Sync failed.",
      triggers: [
        makeTrigger({ id: "lt_due", nextRunAt: new Date(Date.now() - 10_000).toISOString() }),
        makeTrigger({ id: "lt_soon", nextRunAt: new Date(Date.now() + 30_000).toISOString() }),
        makeTrigger({ id: "lt_hours", nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString() }),
        makeTrigger({ id: "lt_days", nextRunAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }),
      ],
    })
    view.rerender(<BotLocalTriggersView embedded />)
    for (const label of ["Sync failed.", "Due now", "Next <1m", "Next in 3h", "Next in 3d"]) {
      expect(screen.getByText(label)).toBeVisible()
    }
    await user.click(screen.getByRole("button", { name: "Reconnect machine" }))
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/machines?reconnect=mach-1")
  })

  it("suppresses inFlight, Running, and nextRunAt for inactive bots while allowing disable and delete", async () => {
    const user = setupUser()
    const staleInFlight = makeTrigger({
      id: "lt_on",
      name: "Active watcher",
      enabled: true,
      running: true,
      inFlight: true,
      nextRunAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    })
    const staleEnabled = makeTrigger({
      id: "lt_enabled",
      name: "Scheduled watcher",
      enabled: true,
      running: false,
      inFlight: false,
      nextRunAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    })
    const staleFailed = makeTrigger({
      id: "lt_failed",
      name: "Error watcher",
      enabled: true,
      running: true,
      lastStatus: "paused_failures",
      lastError: "Disk full.",
    })
    const offTrigger = makeTrigger({
      id: "lt_off",
      name: "Paused watcher",
      enabled: false,
      running: false,
      nextRunAt: null,
    })

    // Direct resolveTriggerStatus coverage with omitted options and botInactive flag.
    expect(resolveTriggerStatus(staleInFlight).label).toBe("Checking now…")
    expect(resolveTriggerStatus(staleInFlight, { botInactive: true })).toMatchObject({
      label: "Paused",
      dotClass: "bg-muted-foreground/50",
    })
    expect(resolveTriggerStatus(staleEnabled).label).toBe("Running")
    expect(resolveTriggerStatus(staleEnabled, { botInactive: true }).label).toBe("Paused")
    expect(resolveTriggerStatus(staleFailed).label).toBe("Running")
    expect(resolveTriggerStatus(staleFailed, { botInactive: true }).label).toBe("Paused after errors")

    mocks.bots = [{ id: "bot-1", name: "Evan", machineId: "mach-1", isActive: false }]
    mocks.liveState.triggers = [staleInFlight, staleEnabled, staleFailed, offTrigger]
    const { container } = render(<BotLocalTriggersView embedded />)

    expect(mocks.useBotLocalTriggersCalls.at(-1)).toEqual(["bot-1", "mach-1", true, false])
    expect(
      screen.getByText("This bot is turned off. Activate it in My Bots to turn triggers on or run checks."),
    ).toBeVisible()
    expect(screen.queryByText("Checking now…")).toBeNull()
    expect(screen.queryByText("Running")).toBeNull()
    expect(screen.queryByText(/Next /)).toBeNull()
    expect(screen.queryByText("Due now")).toBeNull()
    expect(container.querySelector(".bg-approval-pass")).toBeNull()
    expect(screen.getAllByText("Paused")).toHaveLength(3)
    expect(screen.getByText("Paused after errors")).toBeVisible()

    const offSwitch = screen.getByTestId("local-trigger-lt_off-switch")
    expect(offSwitch).toHaveAttribute("aria-checked", "false")
    expect(offSwitch).toHaveAttribute("aria-disabled", "true")
    await user.click(offSwitch)
    expect(mocks.liveState.setEnabled).not.toHaveBeenCalled()

    const onSwitch = screen.getByTestId("local-trigger-lt_on-switch")
    expect(onSwitch).toHaveAttribute("aria-checked", "true")
    expect(onSwitch).not.toHaveAttribute("aria-disabled", "true")
    await user.click(onSwitch)
    expect(mocks.liveState.setEnabled).toHaveBeenCalledWith("lt_on", false)

    await user.click(screen.getByTestId("local-trigger-lt_on-menu"))
    const runNowItem = await screen.findByRole("menuitem", { name: "Run check now" })
    expect(runNowItem).toHaveAttribute("aria-disabled", "true")
    await user.click(runNowItem)
    expect(mocks.liveState.runNow).not.toHaveBeenCalled()

    await user.click(await screen.findByRole("menuitem", { name: "Delete" }))
    await user.click(await screen.findByRole("button", { name: "Delete trigger" }))
    expect(mocks.liveState.remove).toHaveBeenCalledWith("lt_on")
  })
})
