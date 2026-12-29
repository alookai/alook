import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerSummary } from "@alook/shared"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { formatLocalTriggerInterval } from "./bot-local-triggers-format"
import { BotLocalTriggersView } from "./bot-local-triggers-view"

const mocks = vi.hoisted(() => ({
  bots: [{ id: "bot-1", name: "Evan", machineId: "mach-1" }] as Array<{
    id: string
    name: string
    machineId: string
  }>,
  botsPending: false,
  botsError: false,
  machines: [{ id: "mach-1", status: "online" }] as Array<{ id: string; status?: string }>,
  machinesPending: false,
  liveState: {
    triggers: undefined as LocalTriggerSummary[] | undefined,
    loading: false,
    pending: false,
    unavailable: undefined as string | undefined,
    error: undefined as string | undefined,
    machineOffline: false,
    reload: vi.fn(),
    setEnabled: vi.fn(),
    runNow: vi.fn(),
    remove: vi.fn(),
  },
  startChat: vi.fn(),
  routerPush: vi.fn(),
  navigatePath: vi.fn(),
  machinesRefetch: vi.fn(),
  botsRefetch: vi.fn(),
  hoverCapable: false,
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (select: (state: unknown) => unknown) =>
    select({ profileViewerId: "viewer-1", profileAccountEpoch: 0 }),
}))

vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({
    cancelPendingNavigation: vi.fn(),
    navigatePath: mocks.navigatePath,
  }),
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
  useMachines: () => ({
    machines: mocks.machines,
    isPending: mocks.machinesPending,
    refetch: mocks.machinesRefetch,
  }),
}))

vi.mock("@/hooks/community/use-bot-local-triggers", () => ({
  useBotLocalTriggers: () => mocks.liveState,
}))

vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({}),
}))

vi.mock("@/hooks/community/use-start-bot-chat", () => ({
  useStartBotChat: () => ({ start: mocks.startChat, pending: false }),
}))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mocks.hoverCapable,
}))

vi.mock("@/components/avatar", () => ({
  AgentAvatar: () => <span />,
}))

function makeTrigger(overrides: Partial<LocalTriggerSummary> = {}): LocalTriggerSummary {
  const now = Date.now()
  return {
    id: "lt_build_1",
    name: "Build watcher",
    description: "Checks local build output.",
    intervalSec: 300,
    timeoutSec: 30,
    enabled: true,
    nextDueAt: new Date(now + 3 * 60_000).toISOString(),
    createdAt: new Date(now - 60 * 60_000).toISOString(),
    updatedAt: new Date(now - 2 * 60_000).toISOString(),
    lastRunAt: new Date(now - 2 * 60_000).toISOString(),
    lastFiredAt: new Date(now - 10 * 60_000).toISOString(),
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
    nextRunAt: new Date(now + 3 * 60_000).toISOString(),
    ...overrides,
  }
}

describe("BotLocalTriggersView", () => {
  beforeEach(() => {
    mocks.bots = [{ id: "bot-1", name: "Evan", machineId: "mach-1" }]
    mocks.botsPending = false
    mocks.botsError = false
    mocks.machines = [{ id: "mach-1", status: "online" }]
    mocks.machinesPending = false
    mocks.liveState = {
      triggers: undefined,
      loading: false,
      pending: false,
      unavailable: undefined,
      error: undefined,
      machineOffline: false,
      reload: vi.fn().mockResolvedValue(true),
      setEnabled: vi.fn().mockResolvedValue(true),
      runNow: vi.fn().mockResolvedValue(true),
      remove: vi.fn().mockResolvedValue(true),
    }
    mocks.startChat.mockReset()
    mocks.routerPush.mockReset()
    mocks.navigatePath.mockReset()
    mocks.machinesRefetch.mockReset()
    mocks.botsRefetch.mockReset()
    mocks.hoverCapable = false
  })

  it("formats local trigger intervals in plain human units", () => {
    expect(formatLocalTriggerInterval(45)).toBe("Every 45 sec")
    expect(formatLocalTriggerInterval(60)).toBe("Every minute")
    expect(formatLocalTriggerInterval(300)).toBe("Every 5 min")
    expect(formatLocalTriggerInterval(3600)).toBe("Every hour")
    expect(formatLocalTriggerInterval(7200)).toBe("Every 2 hr")
    expect(formatLocalTriggerInterval(86_400)).toBe("Every day")
    expect(formatLocalTriggerInterval(259_200)).toBe("Every 3 days")
  })

  it("shows the shared zero-divider Fetching from your computer state while live-fetching", () => {
    mocks.liveState.loading = true
    render(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Fetching from your computer…")).toBeVisible()
    expect(
      screen.getByText("Alook doesn’t store these in the cloud, so loading may take a moment."),
    ).toBeVisible()
  })

  it("renders running, checking, error, and paused triggers and wires switch, run now, delete, and ask bot", async () => {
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
      makeTrigger({
        id: "lt_paused",
        name: "Nightly backup",
        enabled: false,
        running: false,
        lastStatus: "silent",
      }),
    ]

    render(<BotLocalTriggersView embedded />)

    expect(screen.getByText("Build watcher")).toBeVisible()
    expect(screen.getByText("Running")).toBeVisible()
    expect(screen.getByText("Checking now…")).toBeVisible()
    expect(screen.getByText("Paused after errors")).toBeVisible()
    expect(screen.getByText("Could not reach localhost:5432.")).toBeVisible()
    expect(screen.getByText("Paused")).toBeVisible()

    await user.click(screen.getByTestId("local-triggers-ask-bot"))
    expect(mocks.startChat).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1", content: "Help me add a trigger." }),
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

  it("shows starter presets when empty and offline Reconnect machine CTA when offline", async () => {
    const user = setupUser()
    mocks.liveState.triggers = []
    const view = render(<BotLocalTriggersView embedded />)
    expect(screen.getByText("No local triggers yet")).toBeVisible()
    await user.click(screen.getByTestId("local-trigger-preset-watch-folder"))
    expect(mocks.startChat).toHaveBeenCalledWith(
      expect.objectContaining({ botId: "bot-1" }),
    )

    const onReconnect = vi.fn()
    mocks.machines = [{ id: "mach-1", status: "offline" }]
    mocks.liveState.triggers = undefined
    mocks.liveState.machineOffline = true
    mocks.liveState.unavailable = "Machine is offline. Reconnect to view local triggers."
    view.rerender(<BotLocalTriggersView embedded onReconnectMachine={onReconnect} />)
    expect(screen.getByText("Machine is offline. Reconnect to view local triggers.")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Reconnect machine" }))
    expect(onReconnect).toHaveBeenCalledWith("mach-1")
  })

  it("handles no bots, bots loading, bots error, and unknown machine status cleanly", async () => {
    const user = setupUser()
    mocks.botsPending = true
    const view = render(<BotLocalTriggersView embedded />)
    expect(screen.getByLabelText("Loading bots")).toBeVisible()

    mocks.botsPending = false
    mocks.botsError = true
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Could not load your bots.")).toBeVisible()

    mocks.botsError = false
    mocks.bots = []
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Create a bot first")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Open My Bots" }))
    expect(mocks.routerPush).toHaveBeenCalledWith("/c/me/bots")

    mocks.bots = [{ id: "bot-1", name: "Evan", machineId: "mach-1" }]
    mocks.machines = []
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Could not confirm this machine’s status.")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.machinesRefetch).toHaveBeenCalledTimes(1)

    mocks.machinesPending = true
    view.rerender(<BotLocalTriggersView embedded />)
    mocks.machinesPending = false

    mocks.botsPending = true
    view.rerender(<BotLocalTriggersView />)
    expect(screen.getByLabelText("Loading bots")).toBeVisible()

    mocks.botsPending = false
    mocks.botsError = true
    view.rerender(<BotLocalTriggersView />)
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.botsRefetch).toHaveBeenCalledTimes(1)

    mocks.botsError = false
    mocks.hoverCapable = true
    mocks.machines = [{ id: "mach-1", status: "offline" }]
    mocks.liveState.machineOffline = true
    mocks.liveState.unavailable = "Machine is offline."
    mocks.liveState.error = "Sync failed."
    mocks.liveState.triggers = [
      makeTrigger({ id: "lt_due", nextRunAt: new Date(Date.now() - 10_000).toISOString() }),
      makeTrigger({ id: "lt_soon", nextRunAt: new Date(Date.now() + 30_000).toISOString() }),
      makeTrigger({ id: "lt_hours", nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString() }),
      makeTrigger({ id: "lt_days", nextRunAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }),
    ]
    view.rerender(<BotLocalTriggersView embedded />)
    expect(screen.getByText("Sync failed.")).toBeVisible()
    expect(screen.getByText("Due now")).toBeVisible()
    expect(screen.getByText("Next <1m")).toBeVisible()
    expect(screen.getByText("Next in 3h")).toBeVisible()
    expect(screen.getByText("Next in 3d")).toBeVisible()
    await user.click(screen.getByRole("button", { name: "Reconnect machine" }))
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/machines?reconnect=mach-1")
  })
})
