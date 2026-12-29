import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LocalTriggerSummary } from "@alook/shared"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { formatLocalTriggerInterval } from "./bot-local-triggers-format"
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
  bots: [{ id: "bot-1", name: "Evan", machineId: "mach-1" }] as Array<{ id: string; name: string; machineId: string }>,
  botsPending: false,
  botsError: false,
  machines: [{ id: "mach-1", status: "online" }] as Array<{ id: string; status?: string }>,
  machinesPending: false,
  liveState: {} as ReturnType<typeof defaultLiveState>,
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
vi.mock("@/hooks/community/use-bot-local-triggers", () => ({ useBotLocalTriggers: () => mocks.liveState }))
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
      bots: [{ id: "bot-1", name: "Evan", machineId: "mach-1" }],
      botsPending: false,
      botsError: false,
      machines: [{ id: "mach-1", status: "online" }],
      machinesPending: false,
      hoverCapable: false,
      liveState: defaultLiveState(),
    })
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
    expect(screen.getByText("Fetching from your computer…")).toBeVisible()
    expect(screen.getByText("Alook doesn’t store these in the cloud, so loading may take a moment.")).toBeVisible()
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

  it("handles presets, offline CTA, loading/error/empty bots, unknown machine, and next-run units", async () => {
    const user = setupUser()
    mocks.liveState.triggers = []
    const view = render(<BotLocalTriggersView embedded />)
    expect(screen.getByText("No local triggers yet")).toBeVisible()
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
    expect(screen.getByText("Could not load your bots.")).toBeVisible()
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
})
