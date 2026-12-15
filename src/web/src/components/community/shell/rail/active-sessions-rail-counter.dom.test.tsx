import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { RUNNING_PRESETS, type BotCloneSummary, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import type { CommunityProfile } from "@/lib/community/models/people"
import { createCommunityWsStore } from "@/stores/community/ws-store"
import { resetWorkStreamStore, startOptimisticWorkLiveTurn } from "@/stores/community/work-stream"
import {
  buildActiveSessionsSnapshot,
  formatActiveSessionsCount,
  isCountableWorkThread,
  resolveActiveSessionsHeatTier,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import {
  ActiveSessionsRailCounter,
  ActiveSessionsRailCounterView,
} from "./active-sessions-rail-counter"

const mocks = vi.hoisted(() => ({
  hydrated: true,
  isMobile: false,
  hoverCapable: true,
  registry: null as { accountId: string; runtime: { ws: ReturnType<typeof createCommunityWsStore> } } | null,
  profiles: new Map<string, CommunityProfile>(),
  apiFetchSpy: vi.fn(),
  popoverOpen: false,
  popoverOnOpenChange: undefined as ((next: boolean, details?: { reason?: string }) => void) | undefined,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobile,
}))
vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mocks.hoverCapable,
}))
vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => mocks.registry,
  useCanonicalProfilesByUserId: (userIds: readonly string[], enabled = true) => {
    if (!enabled) return new Map<string, CommunityProfile>()
    const next = new Map<string, CommunityProfile>()
    for (const id of userIds) {
      const profile = mocks.profiles.get(id)
      if (profile) next.set(id, profile)
    }
    return next
  },
}))
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetchSpy(...args),
}))
vi.mock("@/lib/community/bots/bots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/bots/bots")>()
  return {
    ...actual,
    botsOptions: () => ({
      queryKey: communityKeys.bots(),
      queryFn: async () => ({ bots: [] }) as BotsResourceResponse,
    }),
  }
})
vi.mock("@/components/ui/popover", () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean
    onOpenChange?: (next: boolean, details?: { reason?: string }) => void
    children: ReactNode
  }) => {
    mocks.popoverOpen = Boolean(open)
    mocks.popoverOnOpenChange = onOpenChange
    return children
  },
  PopoverTrigger: ({ render: triggerRender }: { render?: ReactElement<{ onClick?: () => void }> }) => {
    if (triggerRender && isValidElement(triggerRender)) {
      return cloneElement(triggerRender, {
        onClick: () => {
          triggerRender.props.onClick?.()
          mocks.popoverOnOpenChange?.(!mocks.popoverOpen, { reason: "trigger-press" })
        },
      })
    }
    return null
  },
  PopoverContent: ({
    children,
    side: _side,
    sideOffset: _sideOffset,
    align: _align,
    alignOffset: _alignOffset,
    ...props
  }: { children: ReactNode; side?: string; sideOffset?: number; align?: string; alignOffset?: number } & Record<string, unknown>) =>
    mocks.popoverOpen ? <div {...props}>{children}</div> : null,
}))

function makeProject(overrides: Partial<WorkProjectSummary> & { id: string; name: string }): WorkProjectSummary {
  return {
    machineId: "mach-1",
    cwd: `/workspace/${overrides.name}`,
    gitBranch: "main",
    defaultRuntime: "claude",
    defaultModel: null,
    defaultEffort: null,
    createdAt: "2026-12-14T08:00:00.000Z",
    updatedAt: "2026-12-14T09:00:00.000Z",
    ...overrides,
  }
}

function makeThread(
  overrides: Partial<WorkThreadSummary> & { channelId: string; title: string },
): WorkThreadSummary {
  return {
    projectId: null,
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "main",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    effort: "medium",
    status: "running",
    activeTurnId: "turn-1",
    lastError: null,
    archivedAt: null,
    lastMessageAt: "2026-12-15T12:40:00.000Z",
    createdAt: "2026-12-15T12:00:00.000Z",
    updatedAt: "2026-12-15T12:40:00.000Z",
    ...overrides,
  }
}

function makeTask(overrides: Partial<BotCloneSummary> & { id: string; purpose: string }): BotCloneSummary {
  return {
    status: "working",
    createdAt: "2026-12-15T12:30:00.000Z",
    workingSince: "2026-12-15T12:35:00.000Z",
    model: null,
    ...overrides,
  }
}

function makeSnapshot(overrides: Partial<ActiveSessionsSnapshot> = {}): ActiveSessionsSnapshot {
  const total = overrides.total ?? 4
  return {
    total,
    tier: overrides.tier ?? resolveActiveSessionsHeatTier(total),
    botGroups: overrides.botGroups ?? [
      {
        botId: "bot-alli",
        name: "Alli",
        avatar: null,
        isWorking: true,
        statusEmoji: RUNNING_PRESETS[0].emoji,
        statusText: RUNNING_PRESETS[0].text,
        tasks: [
          makeTask({ id: "task-1", purpose: "Build ServerRail active sessions counter" }),
          makeTask({ id: "task-2", purpose: "Audit dark mode popover rim contrast" }),
        ],
      },
    ],
    workbenchGroups: overrides.workbenchGroups ?? [
      {
        projectKey: "proj-alook",
        projectName: "alook",
        threads: [
          {
            channelId: "wt-1",
            title: "Verify boot API budget guard",
          },
        ],
      },
    ],
  }
}

describe("active-sessions-model", () => {
  it("classifies heat tiers and formats 99+ cap", () => {
    expect(resolveActiveSessionsHeatTier(1)).toBe("warm")
    expect(resolveActiveSessionsHeatTier(2)).toBe("warm")
    expect(resolveActiveSessionsHeatTier(3)).toBe("charged")
    expect(resolveActiveSessionsHeatTier(5)).toBe("charged")
    expect(resolveActiveSessionsHeatTier(6)).toBe("overdrive")
    expect(resolveActiveSessionsHeatTier(104)).toBe("overdrive")

    expect(formatActiveSessionsCount(1)).toBe("1")
    expect(formatActiveSessionsCount(99)).toBe("99")
    expect(formatActiveSessionsCount(100)).toBe("99+")
  })

  it("isolates countable workbench threads via isCountableWorkThread", () => {
    expect(isCountableWorkThread({ status: "running", archivedAt: null })).toBe(true)
    expect(isCountableWorkThread({ status: "waiting_input", archivedAt: null })).toBe(false)
    expect(isCountableWorkThread({ status: "idle", archivedAt: null })).toBe(false)
    expect(isCountableWorkThread({ status: "failed", archivedAt: null })).toBe(false)
    expect(isCountableWorkThread({ status: "running", archivedAt: "2026-12-15T00:00:00.000Z" })).toBe(false)
  })

  it("counts owned working bots, working tasks, and running work threads while excluding non-owned, offline (even with stale clones), inactive, and idle entries", () => {
    const ownedBots = [
      { id: "bot-owned-working", isActive: true },
      { id: "bot-owned-idle-with-task", isActive: true },
      { id: "bot-owned-offline", isActive: true },
      { id: "bot-owned-inactive", isActive: false },
    ]
    const profiles = new Map<string, CommunityProfile>([
      ["bot-owned-working", { id: "bot-owned-working", name: "Alli", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-owned-idle-with-task", { id: "bot-owned-idle-with-task", name: "Claudette", presence: "online" }],
      ["bot-owned-offline", { id: "bot-owned-offline", name: "OfflineBot", presence: "offline", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-owned-inactive", { id: "bot-owned-inactive", name: "PausedBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-stranger", { id: "bot-stranger", name: "StrangerBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
    ])
    const botClones = new Map<string, readonly BotCloneSummary[]>([
      ["bot-owned-working", [
        makeTask({ id: "t1", purpose: "Task A", status: "working" }),
        makeTask({ id: "t2", purpose: "Task Idle", status: "idle" }),
      ]],
      ["bot-owned-idle-with-task", [
        makeTask({ id: "t3", purpose: "Review PR diff", status: "working" }),
      ]],
      ["bot-owned-offline", [
        makeTask({ id: "t-stale-offline", purpose: "Leftover clone on offline bot", status: "working" }),
      ]],
      ["bot-stranger", [
        makeTask({ id: "t-stranger", purpose: "Should never count", status: "working" }),
      ]],
    ])
    const workProjects = [makeProject({ id: "p-alook", name: "alook" })]
    const workThreads = [
      makeThread({ channelId: "wt-run-1", title: "Rail counter", projectId: "p-alook", status: "running" }),
      makeThread({ channelId: "wt-run-scratch", title: "Quick scratch script", projectId: null, status: "running", sessionPhase: "compacting" }),
      makeThread({ channelId: "wt-wait", title: "Needs approval", projectId: "p-alook", status: "waiting_input" }),
      makeThread({ channelId: "wt-idle", title: "Done thread", projectId: "p-alook", status: "idle" }),
      makeThread({ channelId: "wt-arch", title: "Archived running", projectId: "p-alook", status: "running", archivedAt: "2026-12-15T10:00:00.000Z" }),
    ]

    const snap = buildActiveSessionsSnapshot({
      ownedBots,
      profilesByUserId: profiles,
      botClonesById: botClones,
      workProjects,
      workThreads,
    })

    expect(snap.total).toBe(5)
    expect(snap.tier).toBe("charged")
    expect(snap.botGroups.map((g) => g.botId)).toEqual(["bot-owned-working", "bot-owned-idle-with-task"])
    expect(snap.botGroups[0]?.isWorking).toBe(true)
    expect(snap.botGroups[0]?.tasks.map((t) => t.id)).toEqual(["t1"])
    expect(snap.botGroups[1]?.isWorking).toBe(false)
    expect(snap.botGroups[1]?.tasks.map((t) => t.id)).toEqual(["t3"])
    expect(snap.workbenchGroups.map((g) => g.projectName)).toEqual(["alook", "Ideas"])
    expect(snap.workbenchGroups[1]?.threads[0]?.title).toBe("Quick scratch script")
  })

  it("excludes offline bots with leftover working clones so total stays 0", () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-offline", isActive: true }],
      profilesByUserId: new Map([["bot-offline", { id: "bot-offline", name: "OfflineBot", presence: "offline" }]]),
      botClonesById: new Map([["bot-offline", [makeTask({ id: "t-stale", purpose: "Stale task", status: "working" })]]]),
      workProjects: [],
      workThreads: [],
    })
    expect(snap.total).toBe(0)
    expect(snap.botGroups).toEqual([])
  })
})

describe("ActiveSessionsRailCounterView", () => {
  beforeEach(async () => {
    mocks.hydrated = true
    mocks.isMobile = false
    mocks.hoverCapable = true
    mocks.popoverOpen = false
    mocks.popoverOnOpenChange = undefined
    await import("./active-sessions-popover-content")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("returns null when total is 0", () => {
    const { queryByTestId } = render(
      <ActiveSessionsRailCounterView
        snapshot={makeSnapshot({ total: 0, botGroups: [], workbenchGroups: [] })}
      />,
    )
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
  })

  it("renders a pure matte 5x7 dot-matrix counter with 3 heat tiers (incl. default theme semantic colors) and zero text labels", () => {
    const warmSnap = makeSnapshot({ total: 2, tier: "warm" })
    const { getByTestId, rerender } = render(
      <ActiveSessionsRailCounterView snapshot={warmSnap} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    const valueEl = trigger.querySelector('[data-slot="community-server-rail-active-sessions-value"]')!
    expect(trigger.querySelector('[data-slot="active-sessions-dot-matrix"]')).not.toBeNull()
    expect(trigger.querySelectorAll("circle").length).toBeGreaterThan(8)
    expect(trigger.textContent).toBe("")
    expect(trigger).toHaveAttribute("aria-label", "2 running")
    expect(trigger).toHaveAttribute("data-heat-tier", "warm")
    expect(valueEl.className).toContain("text-foreground/75")

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 4, tier: "charged" })} />)
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("data-heat-tier", "charged")
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "4 running")
    expect(getByTestId(tid.serverRailActiveSessions).querySelector('[data-slot="community-server-rail-active-sessions-value"]')?.className).toContain("text-warning")

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 105, tier: "overdrive" })} />)
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("data-heat-tier", "overdrive")
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "99+ running")
    expect(getByTestId(tid.serverRailActiveSessions).querySelector('[data-slot="community-server-rail-active-sessions-value"]')?.className).toContain("text-destructive")
  })

  it("opens on desktop hover, mirrors DM & Workbench collapsible groups without a header, omits clone wording, and has zero links", async () => {
    const snap = makeSnapshot()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={snap} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.pointerEnter(trigger.parentElement!)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsPopover)).toHaveTextContent("Bots")
    })

    const popover = getByTestId(tid.serverRailActiveSessionsPopover)
    expect(popover.querySelector('[data-slot="active-sessions-popover-header"]')).toBeNull()
    expect(popover.querySelectorAll('[data-slot="active-sessions-section-count"]')).toHaveLength(0)
    expect(popover).toHaveTextContent("Alli")
    expect(popover).toHaveTextContent("Build ServerRail active sessions counter")
    expect(popover).toHaveTextContent("Workbench")
    expect(popover).toHaveTextContent("alook")
    expect(popover).toHaveTextContent("Verify boot API budget guard")
    expect(popover).toHaveTextContent("now")
    expect(popover.textContent?.toLowerCase()).not.toContain("clone")
    expect(popover.textContent?.toLowerCase()).not.toContain("agent")
    expect(popover.querySelector('[data-slot="bot-working-badge"]')).not.toBeNull()
    expect(popover.querySelector('[data-slot="dm-bot-tasks-folder"]')).not.toBeNull()
    expect(popover.querySelector('[data-slot="work-running-bars"]')).not.toBeNull()
    expect(popover.querySelectorAll("a")).toHaveLength(0)

    // Collapse & re-expand Bot parallel tasks folder with isolated id / aria-controls / data-testid
    const botToggle = getByTestId(tid.serverRailActiveSessionsBotTasksToggle("bot-alli"))
    const expectedFolderId = tid.serverRailActiveSessionsBotTasksFolder("bot-alli")
    expect(expectedFolderId).not.toBe(tid.dmBotTasksFolder("bot-alli"))
    expect(queryByTestId(tid.dmBotTasksToggle("bot-alli"))).toBeNull()
    expect(queryByTestId(tid.dmBotTasksFolder("bot-alli"))).toBeNull()
    expect(queryByTestId(tid.dmBotTasksRow("task-1"))).toBeNull()
    expect(getByTestId(tid.serverRailActiveSessionsBotTasksRow("task-1"))).toHaveTextContent("Build ServerRail active sessions counter")
    const botFolder = getByTestId(expectedFolderId)
    expect(botFolder).toHaveAttribute("id", expectedFolderId)
    expect(botToggle).toHaveAttribute("aria-expanded", "true")
    expect(botToggle).toHaveAttribute("aria-controls", expectedFolderId)
    fireEvent.click(botToggle)
    expect(botToggle).toHaveAttribute("aria-expanded", "false")
    expect(botToggle).not.toHaveAttribute("aria-controls")
    expect(popover.querySelector('[data-slot="dm-bot-tasks-folder"]')).toBeNull()
    fireEvent.click(botToggle)
    expect(botToggle).toHaveAttribute("aria-expanded", "true")
    expect(botToggle).toHaveAttribute("aria-controls", expectedFolderId)
    expect(popover.querySelector('[data-slot="dm-bot-tasks-folder"]')).not.toBeNull()

    // Collapse & re-expand Workbench project group (collapsed shows running bars + count)
    const projectToggle = popover.querySelector('[data-slot="active-sessions-project-toggle"]')!
    expect(projectToggle).toHaveAttribute("aria-expanded", "true")
    expect(popover.querySelector('[data-slot="active-sessions-project-collapsed-running"]')).toBeNull()
    fireEvent.click(projectToggle)
    expect(projectToggle).toHaveAttribute("aria-expanded", "false")
    expect(queryByTestId(tid.serverRailActiveSessionsThreadRow("wt-1"))).toBeNull()
    expect(popover.querySelector('[data-slot="active-sessions-project-collapsed-running"]')).toHaveTextContent("1")
    fireEvent.click(projectToggle)
    expect(projectToggle).toHaveAttribute("aria-expanded", "true")
    expect(queryByTestId(tid.serverRailActiveSessionsThreadRow("wt-1"))).not.toBeNull()

    vi.useFakeTimers()
    fireEvent.pointerLeave(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(60) })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.pointerEnter(popover)
    act(() => { vi.advanceTimersByTime(200) })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.pointerLeave(popover)
    act(() => { vi.advanceTimersByTime(125) })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })

  it("pins seamlessly when clicking trigger while hovered open, stays open on leave, and closes cleanly on second click or Escape", () => {
    vi.useFakeTimers()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    fireEvent.pointerEnter(trigger.parentElement!)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.pointerLeave(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(250) })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()
    act(() => { mocks.popoverOnOpenChange?.(false, { reason: "escape-key" }) })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })

  it("ignores touch pointerenter on hover-capable devices so touch taps never trigger hover state", () => {
    mocks.isMobile = false
    mocks.hoverCapable = true
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "touch" })
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()
  })

  it("uses tap-to-open on mobile and ignores hover events", () => {
    mocks.isMobile = true
    mocks.hoverCapable = false
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    fireEvent.pointerEnter(trigger.parentElement!)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })
})

describe("ActiveSessionsRailCounter live hook & boot-perf isolation", () => {
  beforeEach(() => {
    mocks.hydrated = true
    mocks.isMobile = false
    mocks.hoverCapable = true
    mocks.apiFetchSpy.mockReset()
    mocks.profiles = new Map()
    mocks.registry = {
      accountId: "u_owner",
      runtime: { ws: createCommunityWsStore("u_owner") },
    }
  })

  afterEach(() => {
    resetWorkStreamStore()
    vi.restoreAllMocks()
  })

  it("reconciles stale cloud idle workThreads responses without clobbering local-bridge running turns", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    startOptimisticWorkLiveTurn("wt-local", "turn-local", {
      sessionPhase: "running",
      localPendingSync: true,
    })
    mocks.apiFetchSpy.mockResolvedValue({
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [
        makeThread({
          channelId: "wt-local",
          title: "Local bridge turn",
          projectId: "p1",
          status: "idle",
          activeTurnId: null,
        }),
      ],
    })

    const { getByTestId } = render(
      <QueryClientProvider client={client}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={true} />
      </QueryClientProvider>,
    )

    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
    })
    const cached = client.getQueryData<{ threads: WorkThreadSummary[] }>(communityKeys.workThreads())
    expect(cached?.threads[0]?.status).toBe("running")
    expect(cached?.threads[0]?.activeTurnId).toBe("turn-local")
  })

  it("does not eagerly fetch /api/work/threads during /c/channels/* boot, then hydrates after user interaction", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [
        {
          id: "bot-owned",
          machineId: "m1",
          runtime: "claude",
          modelName: null,
          reasoningEffort: null,
          runtimeConfigRevision: 0,
          isActive: true,
        },
      ],
    })
    mocks.profiles.set("bot-owned", {
      id: "bot-owned",
      name: "Alli",
      presence: "online",
      statusEmoji: RUNNING_PRESETS[0].emoji,
      statusText: RUNNING_PRESETS[0].text,
    })
    mocks.profiles.set("bot-other", {
      id: "bot-other",
      name: "Stranger",
      presence: "online",
      statusEmoji: RUNNING_PRESETS[0].emoji,
      statusText: RUNNING_PRESETS[0].text,
    })

    mocks.apiFetchSpy.mockResolvedValue({
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-1", title: "Running thread", projectId: "p1", status: "running" })],
    })

    const { getByTestId } = render(
      <QueryClientProvider client={client}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )

    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()

    await act(async () => {
      mocks.registry!.runtime.ws.actions.setBotClones("bot-owned", [
        makeTask({ id: "c-live", purpose: "Live clone update", status: "working" }),
      ])
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "2 running")

    await act(async () => {
      window.dispatchEvent(new Event("pointermove"))
    })

    await waitFor(() => {
      expect(mocks.apiFetchSpy).toHaveBeenCalledWith(
        "/api/work/threads?includeArchived=1",
        expect.objectContaining({ signal: expect.anything() }),
      )
      expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "3 running")
    })
  })

  it("stays hidden in preview navigation mode", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [
        {
          id: "bot-owned",
          machineId: "m1",
          runtime: "claude",
          modelName: null,
          reasoningEffort: null,
          runtimeConfigRevision: 0,
          isActive: true,
        },
      ],
    })
    mocks.profiles.set("bot-owned", {
      id: "bot-owned",
      name: "Alli",
      presence: "online",
      statusEmoji: RUNNING_PRESETS[0].emoji,
      statusText: RUNNING_PRESETS[0].text,
    })

    const { queryByTestId } = render(
      <QueryClientProvider client={client}>
        <CommunityPreviewNavigation value={true}>
          <ActiveSessionsRailCounter />
        </CommunityPreviewNavigation>
      </QueryClientProvider>,
    )

    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
  })
})
