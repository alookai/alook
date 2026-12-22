import { cloneElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { RUNNING_PRESETS, type BotCloneSummary, type OwnedBotRuntimeEntry, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS } from "@/hooks/community/use-active-sessions"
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
  resolveActiveSessionsAscent,
  resolveActiveSessionsComboBand,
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
  navigatePath: vi.fn(),
  setCurrentChannelId: vi.fn(),
  cachedDmIds: new Map<string, string>(),
  createDm: vi.fn(),
  toastApiError: vi.fn(),
  registry: null as {
    accountId: string | null
    runtime: {
      ws: ReturnType<typeof createCommunityWsStore>
      ui: {
        get: () => { uiHandlers: { navigatePath?: (href: string) => void } }
        actions: { setCurrentChannelId: (id: string | null) => void }
      }
    }
  } | null,
  profiles: new Map<string, CommunityProfile>(),
  apiFetchSpy: vi.fn(),
  useRealPopover: false,
  popoverOpen: false,
  popoverModal: undefined as boolean | "trap-focus" | undefined,
  popoverLastTriggerPressCancel: undefined as ReturnType<typeof vi.fn> | undefined,
  popoverOnOpenChange: undefined as ((next: boolean, details?: { reason?: string; cancel?: () => void }) => void) | undefined,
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
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
}))
vi.mock("@/lib/community/channels/dm-cache", () => ({
  findCachedActiveDmId: (_qc: unknown, userId: string) => mocks.cachedDmIds.get(userId) ?? null,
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
vi.mock("@/components/ui/popover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/popover")>()
  return {
    ...actual,
    Popover: (props: ComponentProps<typeof actual.Popover>) => {
      if (mocks.useRealPopover) return <actual.Popover {...props} />
      mocks.popoverOpen = Boolean(props.open)
      mocks.popoverModal = props.modal
      mocks.popoverOnOpenChange = props.onOpenChange as typeof mocks.popoverOnOpenChange
      return props.children
    },
    PopoverTrigger: (props: ComponentProps<typeof actual.PopoverTrigger>) => {
      if (mocks.useRealPopover) return <actual.PopoverTrigger {...props} />
      const triggerRender = props.render as ReactElement<{ onClick?: () => void }> | undefined
      if (triggerRender && isValidElement(triggerRender)) {
        return cloneElement(triggerRender, {
          onClick: () => {
            triggerRender.props.onClick?.()
            const cancel = vi.fn()
            mocks.popoverLastTriggerPressCancel = cancel
            mocks.popoverOnOpenChange?.(!mocks.popoverOpen, { reason: "trigger-press", cancel })
          },
        })
      }
      return null
    },
    PopoverContent: (props: ComponentProps<typeof actual.PopoverContent>) => {
      if (mocks.useRealPopover) return <actual.PopoverContent {...props} />
      const {
        children,
        side: _side,
        sideOffset: _sideOffset,
        align: _align,
        alignOffset: _alignOffset,
        initialFocus: _initialFocus,
        finalFocus: _finalFocus,
        ...rest
      } = props as Record<string, unknown>
      return mocks.popoverOpen ? <div {...rest}>{children as ReactNode}</div> : null
    },
  }
})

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
  it("classifies heat tiers, 9-20 combo bands, continuous 9-20+ ascent, and formats 99+ cap", () => {
    expect(resolveActiveSessionsHeatTier(1)).toBe("warm")
    expect(resolveActiveSessionsHeatTier(3)).toBe("warm")
    expect(resolveActiveSessionsHeatTier(4)).toBe("charged")
    expect(resolveActiveSessionsHeatTier(8)).toBe("charged")
    expect(resolveActiveSessionsHeatTier(9)).toBe("astral")
    expect(resolveActiveSessionsHeatTier(19)).toBe("astral")
    expect(resolveActiveSessionsHeatTier(20)).toBe("liftoff")
    expect(resolveActiveSessionsHeatTier(104)).toBe("liftoff")

    expect(resolveActiveSessionsComboBand(2)).toBe("calm")
    expect(resolveActiveSessionsComboBand(4)).toBe("charged")
    expect(resolveActiveSessionsComboBand(8)).toBe("charged")
    expect(resolveActiveSessionsComboBand(9)).toBe("ignition")
    expect(resolveActiveSessionsComboBand(11)).toBe("ignition")
    expect(resolveActiveSessionsComboBand(12)).toBe("solar")
    expect(resolveActiveSessionsComboBand(14)).toBe("solar")
    expect(resolveActiveSessionsComboBand(15)).toBe("surge")
    expect(resolveActiveSessionsComboBand(17)).toBe("surge")
    expect(resolveActiveSessionsComboBand(18)).toBe("supercharge")
    expect(resolveActiveSessionsComboBand(19)).toBe("supercharge")
    expect(resolveActiveSessionsComboBand(20)).toBe("liftoff")
    expect(resolveActiveSessionsComboBand(104)).toBe("liftoff")

    expect(resolveActiveSessionsAscent(8)).toBe(0)
    expect(resolveActiveSessionsAscent(9)).toBe(0)
    expect(resolveActiveSessionsAscent(15)).toBeCloseTo(6 / 11, 5)
    expect(resolveActiveSessionsAscent(19)).toBeCloseTo(10 / 11, 5)
    expect(resolveActiveSessionsAscent(20)).toBe(1)
    expect(resolveActiveSessionsAscent(104)).toBe(1)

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

  it("counts owned working bots (+1 main bot + working tasks) and running work threads exclusively from botRuntimeById, ignoring STATUS_UPDATE emojis and offline/inactive/non-owned bots", () => {
    const ownedBots = [
      { id: "bot-owned-working", isActive: true },
      { id: "bot-owned-idle-with-task", isActive: true },
      { id: "bot-owned-offline", isActive: true },
      { id: "bot-owned-inactive", isActive: false },
      { id: "bot-owned-status-only", isActive: true },
    ]
    const profiles = new Map<string, CommunityProfile>([
      ["bot-owned-working", { id: "bot-owned-working", name: "Alli", presence: "offline" }],
      ["bot-owned-idle-with-task", { id: "bot-owned-idle-with-task", name: "Claudette", presence: "online" }],
      ["bot-owned-offline", { id: "bot-owned-offline", name: "OfflineBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-owned-inactive", { id: "bot-owned-inactive", name: "PausedBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-owned-status-only", { id: "bot-owned-status-only", name: "StaleReplicaBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
      ["bot-stranger", { id: "bot-stranger", name: "StrangerBot", presence: "online", statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }],
    ])
    const botRuntimeById = new Map<string, OwnedBotRuntimeEntry>([
      ["bot-owned-working", { botId: "bot-owned-working", machineId: "m-1", online: true, state: "working", clones: [makeTask({ id: "t1", purpose: "Task A", status: "working" }), makeTask({ id: "t2", purpose: "Task Idle", status: "idle" })] }],
      ["bot-owned-idle-with-task", { botId: "bot-owned-idle-with-task", machineId: "m-1", online: true, state: "idle", clones: [makeTask({ id: "t3", purpose: "Review PR diff", status: "working" })] }],
      ["bot-owned-offline", { botId: "bot-owned-offline", machineId: "m-1", online: false, state: "offline", clones: [makeTask({ id: "t-stale-offline", purpose: "Leftover clone on offline bot", status: "working" })] }],
      ["bot-owned-inactive", { botId: "bot-owned-inactive", machineId: "m-1", online: true, state: "working", clones: [] }],
      ["bot-owned-status-only", { botId: "bot-owned-status-only", machineId: "m-1", online: true, state: "idle", clones: [] }],
      ["bot-stranger", { botId: "bot-stranger", machineId: "m-2", online: true, state: "working", clones: [makeTask({ id: "t-stranger", purpose: "Should never count", status: "working" })] }],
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
      botRuntimeById,
      workProjects,
      workThreads,
    })

    // RC-3 main-bot +1 preserved: bot-owned-working (1 main + 1 working task = 2; idle t2 excluded from total) + bot-owned-idle-with-task (1) + 2 running work threads = 5
    expect(snap.total).toBe(5)
    expect(snap.tier).toBe("charged")
    expect(snap.botGroups.map((g) => g.botId)).toEqual(["bot-owned-working", "bot-owned-idle-with-task"])
    expect(snap.botGroups[0]?.isWorking).toBe(true)
    expect(snap.botGroups[0]?.tasks.map((t) => t.id)).toEqual(["t1", "t2"])
    expect(snap.botGroups[1]?.isWorking).toBe(false)
    expect(snap.botGroups[1]?.tasks.map((t) => t.id)).toEqual(["t3"])
    expect(snap.workbenchGroups.map((g) => g.projectName)).toEqual(["alook", "Ideas"])
    expect(snap.workbenchGroups[1]?.threads[0]?.title).toBe("Quick scratch script")
  })

  it("excludes idle clones from total and hides at total === 0, while surfacing sorted working + idle clones and idle-clone-only bots when total > 0", () => {
    const idleOnlySnap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-maia", isActive: true, runtime: "claude" }],
      profilesByUserId: new Map([["bot-maia", { id: "bot-maia", name: "Maia", presence: "online" }]]),
      botRuntimeById: new Map([["bot-maia", {
        botId: "bot-maia",
        machineId: "m-1",
        online: true,
        state: "idle",
        clones: [makeTask({ id: "idle-only", purpose: "Standby watcher", status: "idle", workingSince: null })],
      }]]),
      workProjects: [],
      workThreads: [],
    })
    expect(idleOnlySnap.total).toBe(0)
    expect(idleOnlySnap.botGroups).toEqual([])

    const mixedSnap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-maia", isActive: true, runtime: "claude", modelName: "claude-sonnet-4-6" },
        { id: "bot-zoe", isActive: true, runtime: "agy", modelName: "Gemini Neon (High)" },
        { id: "bot-alli", isActive: true, runtime: "claude", modelName: "claude-opus-4-6" },
      ],
      profilesByUserId: new Map([
        ["bot-maia", { id: "bot-maia", name: "Maia", presence: "online" }],
        ["bot-zoe", { id: "bot-zoe", name: "Zoe", presence: "online" }],
        ["bot-alli", { id: "bot-alli", name: "Alli", presence: "online" }],
      ]),
      botRuntimeById: new Map<string, OwnedBotRuntimeEntry>([
        ["bot-maia", {
          botId: "bot-maia",
          machineId: "m-1",
          online: true,
          state: "idle",
          clones: [makeTask({ id: "c-maia-1", purpose: "Draft release notes", status: "idle", createdAt: "2026-12-15T12:05:00.000Z", workingSince: null })],
        }],
        ["bot-zoe", {
          botId: "bot-zoe",
          machineId: "m-1",
          online: true,
          state: "idle",
          clones: [
            makeTask({ id: "c-zoe-2", purpose: "Queued audit B", status: "idle", createdAt: "2026-12-15T12:10:00.000Z", workingSince: null }),
            makeTask({ id: "c-zoe-1", purpose: "Queued audit A", status: "idle", createdAt: "2026-12-15T12:01:00.000Z", workingSince: null }),
          ],
        }],
        ["bot-alli", {
          botId: "bot-alli",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [
            makeTask({ id: "c-idle-late", purpose: "Standby late", status: "idle", createdAt: "2026-12-15T12:20:00.000Z", workingSince: "2026-12-15T11:00:00.000Z" }),
            makeTask({ id: "c-work-b", purpose: "Working B", status: "working", createdAt: "2026-12-15T12:12:00.000Z", workingSince: "2026-12-15T12:15:00.000Z" }),
            makeTask({ id: "c-idle-early", purpose: "Standby early", status: "idle", createdAt: "2026-12-15T12:02:00.000Z", workingSince: null }),
            makeTask({ id: "c-work-a", purpose: "Working A", status: "working", createdAt: "2026-12-15T12:08:00.000Z", workingSince: null }),
          ],
        }],
      ]),
      workProjects: [],
      workThreads: [],
    })

    // Strictly running-only: Alli main (+1) + c-work-a (+1) + c-work-b (+1) = 3 (5 idle clones excluded)
    expect(mixedSnap.total).toBe(3)
    // Active bots first (Alli), then idle-clone-only bots ordered by tasks.length desc (Zoe: 2, Maia: 1)
    expect(mixedSnap.botGroups.map((g) => g.botId)).toEqual(["bot-alli", "bot-zoe", "bot-maia"])
    // Working clones sorted by workingSince ?? createdAt first, then idle clones sorted by createdAt
    expect(mixedSnap.botGroups[0]?.tasks.map((t) => t.id)).toEqual(["c-work-a", "c-work-b", "c-idle-early", "c-idle-late"])
    expect(mixedSnap.botGroups[1]?.tasks.map((t) => t.id)).toEqual(["c-zoe-1", "c-zoe-2"])
  })

  it("excludes offline bots with leftover working clones so total stays 0", () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-offline", isActive: true }],
      profilesByUserId: new Map([["bot-offline", { id: "bot-offline", name: "OfflineBot", presence: "online" }]]),
      botRuntimeById: new Map([["bot-offline", {
        botId: "bot-offline",
        machineId: "m-1",
        online: false,
        state: "offline",
        clones: [makeTask({ id: "t-stale", purpose: "Stale task", status: "working" })],
      }]]),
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
    mocks.useRealPopover = false
    mocks.popoverOpen = false
    mocks.popoverLastTriggerPressCancel = undefined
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

  it("renders 5x7 dot-matrix counter with progressive bottom-up ignition bands (9-20), clean rail interior, and generous spark escalation (0 -> 14)", () => {
    const { getByTestId, rerender } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 2 })} />,
    )

    const trigger = () => getByTestId(tid.serverRailActiveSessions)
    const matrix = () => trigger().querySelector('[data-slot="active-sessions-dot-matrix"]')!
    const valueEl = () => trigger().querySelector('[data-slot="community-server-rail-active-sessions-value"]')!

    expect(matrix()).not.toBeNull()
    expect(trigger().querySelectorAll("circle").length).toBeGreaterThan(8)
    expect(trigger().textContent).toBe("")
    expect(trigger()).toHaveAttribute("aria-label", "2 running")
    expect(trigger()).toHaveAttribute("data-heat-tier", "warm")
    expect(trigger()).toHaveAttribute("data-combo-band", "calm")
    expect(valueEl().className).toContain("text-foreground/75")
    expect(matrix()).not.toHaveAttribute("data-energized")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(0)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 4 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "charged")
    expect(trigger()).toHaveAttribute("data-combo-band", "charged")
    expect(valueEl().className).toContain("text-primary")
    expect(matrix()).not.toHaveAttribute("data-energized")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(1)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 6 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "charged")
    expect(matrix()).toHaveAttribute("data-energized", "true")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(2)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 8 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "charged")
    expect(matrix()).toHaveAttribute("data-energized", "true")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(3)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 9 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "astral")
    expect(trigger()).toHaveAttribute("data-combo-band", "ignition")
    expect(matrix()).not.toHaveAttribute("data-energized")
    expect(matrix()).toHaveAttribute("data-ascent", "0.00")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(4)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 12 })} />)
    expect(trigger()).toHaveAttribute("data-combo-band", "solar")
    expect(matrix()).toHaveAttribute("data-ascent", "0.27")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(6)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 15 })} />)
    expect(trigger()).toHaveAttribute("data-combo-band", "surge")
    expect(matrix()).toHaveAttribute("data-ascent", "0.55")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(8)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 18 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "astral")
    expect(trigger()).toHaveAttribute("data-combo-band", "supercharge")
    expect(matrix()).toHaveAttribute("data-ascent", "0.82")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(11)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 20 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "liftoff")
    expect(trigger()).toHaveAttribute("data-combo-band", "liftoff")
    expect(matrix()).toHaveAttribute("data-ascent", "1.00")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(14)

    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 105 })} />)
    expect(trigger()).toHaveAttribute("data-heat-tier", "liftoff")
    expect(trigger()).toHaveAttribute("aria-label", "99+ running")
    expect(matrix()).toHaveAttribute("data-ascent", "1.00")
    expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(14)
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
    expect(popover).toHaveTextContent("2 tasks")
    expect(popover).toHaveTextContent("Build ServerRail active sessions counter")
    expect(popover).toHaveTextContent("Workbench")
    expect(popover).toHaveTextContent("alook")
    expect(popover).toHaveTextContent("Verify boot API budget guard")
    expect(popover.querySelector('[data-slot="active-sessions-thread-phase"]')).toBeNull()
    expect(popover.textContent?.toLowerCase()).not.toContain("clone")
    expect(popover.textContent?.toLowerCase()).not.toContain("agent")
    expect(popover.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
    expect(popover.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("2 tasks")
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
    vi.useRealTimers()
  })

  it("pins as a non-modal persistent desktop floating panel (cancels hover-click close, ignores outside-press/focus-out/Escape, closes only via × or second trigger click)", async () => {
    const onOpenBot = vi.fn()
    const onOpenThread = vi.fn()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} onOpenThread={onOpenThread} />,
    )

    expect(mocks.popoverModal).toBe(false)
    const trigger = getByTestId(tid.serverRailActiveSessions)
    fireEvent.pointerEnter(trigger.parentElement!)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-alli"))).toBeInTheDocument()
    })
    expect(queryByTestId(tid.serverRailActiveSessionsClose)).toBeNull()

    // Pure hover closes on outside-press
    const hoverCancel = vi.fn()
    act(() => { mocks.popoverOnOpenChange?.(false, { reason: "outside-press", cancel: hoverCancel }) })
    expect(hoverCancel).not.toHaveBeenCalled()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    // Hover then click -> cancels Base UI's close attempt and locks into persistent floating pinned mode
    fireEvent.pointerEnter(trigger.parentElement!)
    fireEvent.click(trigger)
    expect(mocks.popoverLastTriggerPressCancel).toHaveBeenCalledOnce()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")
    expect(getByTestId(tid.serverRailActiveSessionsClose)).toBeInTheDocument()

    // Pointer leave, outside-press, focus-out, and Escape do NOT close pinned desktop floating panel
    vi.useFakeTimers()
    fireEvent.pointerLeave(trigger.parentElement!)
    act(() => { vi.advanceTimersByTime(250) })
    vi.useRealTimers()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    for (const reason of ["outside-press", "focus-out", "escape-key"] as const) {
      const cancel = vi.fn()
      act(() => { mocks.popoverOnOpenChange?.(false, { reason, cancel }) })
      expect(cancel).toHaveBeenCalledOnce()
      expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()
    }

    // Clicking chevron toggles tasks WITHOUT triggering onOpenBot or closing pinned panel
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotTasksToggle("bot-alli")))
    expect(onOpenBot).not.toHaveBeenCalled()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()

    // Clicking Bot row & Workbench Thread row fire callbacks and auto-close the pinned desktop panel
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-alli")))
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-alli")
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsThreadRow("wt-1")))
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("wt-1")
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    // Compact × button closes pinned panel
    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsClose))
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    // Trigger click pins, second trigger click closes
    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")
    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })

  it("preserves external focus across real Base UI hover open/leave and keeps desktop-pinned floating panel open across outside actions until re-clicked or closed", async () => {
    mocks.useRealPopover = true
    const user = setupUser()
    const onOutsideClick = vi.fn()
    const { getByLabelText, getByRole, getByTestId } = render(
      <div>
        <input aria-label="Composer draft" />
        <button type="button" onClick={onOutsideClick}>Outside action</button>
        <ActiveSessionsRailCounterView snapshot={makeSnapshot()} />
      </div>,
    )

    const composer = getByLabelText("Composer draft")
    const outsideButton = getByRole("button", { name: "Outside action" })
    const trigger = getByTestId(tid.serverRailActiveSessions)

    composer.focus()
    expect(document.activeElement).toBe(composer)

    // Hover opens preview card without stealing focus to the first bot collapse toggle
    fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "mouse" })
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsBotTasksToggle("bot-alli"))).toBeInTheDocument()
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(document.activeElement).toBe(composer)

    // Hover leave closes preview card without yanking focus to the rail trigger
    fireEvent.pointerLeave(trigger.parentElement!, { pointerType: "mouse" })
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    }, { timeout: 1000 })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(document.activeElement).toBe(composer)

    // Hover then click locks into persistent non-modal floating pinned mode
    fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "mouse" })
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toBeInTheDocument()
    })
    await user.click(trigger)
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")
      expect(screen.getByTestId(tid.serverRailActiveSessionsClose)).toBeInTheDocument()
    })

    // External interactions remain free (no backdrop, no inert) and do NOT close pinned floating card
    expect(document.querySelector('[data-slot="popover-backdrop"]')).toBeNull()
    expect(document.querySelector("[inert]")).toBeNull()

    await user.click(outsideButton)
    expect(onOutsideClick).toHaveBeenCalledOnce()
    expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")

    await user.click(composer)
    await user.type(composer, "hello")
    expect(document.activeElement).toBe(composer)
    expect(composer).toHaveValue("hello")
    expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")

    await user.keyboard("{Escape}")
    expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toHaveAttribute("data-pinned", "true")

    // Second click on the rail counter closes the pinned floating card
    await user.click(trigger)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })

    // Keyboard Enter on focused trigger still opens and moves focus into the popover
    trigger.focus()
    await user.keyboard("{Enter}")
    const popover = await screen.findByTestId(tid.serverRailActiveSessionsPopover)
    await waitFor(() => {
      expect(popover.contains(document.activeElement)).toBe(true)
    })

    // Explicit × button closes the pinned floating card
    await user.click(screen.getByTestId(tid.serverRailActiveSessionsClose))
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })

    // Hovering after an earlier keyboard open STILL must not steal focus from the composer
    composer.focus()
    expect(document.activeElement).toBe(composer)
    fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "mouse" })
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toBeInTheDocument()
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(document.activeElement).toBe(composer)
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

  it("uses tap-to-open on mobile, ignores hover, and auto-closes on outside-press or row click", () => {
    mocks.isMobile = true
    mocks.hoverCapable = false
    const onOpenBot = vi.fn()
    const onOpenThread = vi.fn()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} onOpenThread={onOpenThread} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    fireEvent.pointerEnter(trigger.parentElement!)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()
    expect(queryByTestId(tid.serverRailActiveSessionsClose)).toBeNull()

    // Mobile auto-closes on outside-press and Escape
    const outsideCancel = vi.fn()
    act(() => { mocks.popoverOnOpenChange?.(false, { reason: "outside-press", cancel: outsideCancel }) })
    expect(outsideCancel).not.toHaveBeenCalled()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.click(trigger)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).not.toBeNull()
    const escapeCancel = vi.fn()
    act(() => { mocks.popoverOnOpenChange?.(false, { reason: "escape-key", cancel: escapeCancel }) })
    expect(escapeCancel).not.toHaveBeenCalled()
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    // Mobile auto-closes on Bot row click
    fireEvent.click(trigger)
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-alli")))
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-alli")
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    // Mobile auto-closes on Thread row click
    fireEvent.click(trigger)
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsThreadRow("wt-1")))
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("wt-1")
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })

  it("swallows mobile outside touch and pointer press-to-click sequences like Inbox while preserving trigger toggle, inner navigation, and subsequent outside taps", async () => {
    mocks.useRealPopover = true
    mocks.isMobile = true
    mocks.hoverCapable = false
    const onOutsideClick = vi.fn()
    const onOpenBot = vi.fn()
    const onOpenThread = vi.fn()
    const { getByRole, getByTestId } = render(
      <div>
        <button type="button" onClick={onOutsideClick}>External channel</button>
        <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} onOpenThread={onOpenThread} />
      </div>,
    )

    const outsideChannel = getByRole("button", { name: "External channel" })
    const trigger = getByTestId(tid.serverRailActiveSessions)

    // 1. Real mobile touch sequence (touchstart -> pointerdown[touch] -> touchend -> pointerup -> click) closes popover and completely swallows click
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toBeInTheDocument()
    })
    const touchStart = new Event("touchstart", { bubbles: true, cancelable: true })
    const touchPointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    Object.defineProperty(touchPointerDown, "pointerType", { value: "touch" })
    const touchEnd = new Event("touchend", { bubbles: true, cancelable: true })
    const touchPointerUp = new Event("pointerup", { bubbles: true, cancelable: true })
    const touchClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outsideChannel.dispatchEvent(touchStart)
      outsideChannel.dispatchEvent(touchPointerDown)
      outsideChannel.dispatchEvent(touchEnd)
      outsideChannel.dispatchEvent(touchPointerUp)
      outsideChannel.dispatchEvent(touchClick)
    })
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })
    expect(touchStart.defaultPrevented).toBe(true)
    expect(touchClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).not.toHaveBeenCalled()

    // Subsequent second tap on external button fires normally after swallower releases
    fireEvent.click(outsideChannel)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    // 2. Pointer-only outside press sequence (pointerdown -> pointerup -> click) also closes popover and swallows click
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toBeInTheDocument()
    })
    const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true })
    const pointerUp = new Event("pointerup", { bubbles: true, cancelable: true })
    const pointerClick = new MouseEvent("click", { bubbles: true, cancelable: true })
    act(() => {
      outsideChannel.dispatchEvent(pointerDown)
      outsideChannel.dispatchEvent(pointerUp)
      outsideChannel.dispatchEvent(pointerClick)
    })
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })
    expect(pointerDown.defaultPrevented).toBe(true)
    expect(pointerClick.defaultPrevented).toBe(true)
    expect(onOutsideClick).toHaveBeenCalledTimes(1)

    fireEvent.click(outsideChannel)
    expect(onOutsideClick).toHaveBeenCalledTimes(2)

    // 3. Tapping the counter trigger itself while open toggles it closed cleanly
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(screen.getByTestId(tid.serverRailActiveSessionsPopover)).toBeInTheDocument()
    })
    fireEvent.click(trigger)
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })

    // 4. Tapping Bot row and Workbench Thread row inside the popover still navigates and closes cleanly
    fireEvent.click(trigger)
    const botRow = await screen.findByTestId(tid.serverRailActiveSessionsBotRow("bot-alli"))
    fireEvent.click(botRow)
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-alli")
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })

    fireEvent.click(trigger)
    const threadRow = await screen.findByTestId(tid.serverRailActiveSessionsThreadRow("wt-1"))
    fireEvent.click(threadRow)
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith("wt-1")
    await waitFor(() => {
      expect(screen.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })
  })

  it("runs directional dot-matrix raster transitions on count changes, anchors unchanged digits, skips 99+ no-op changes, and settles cleanly", () => {
    vi.useFakeTimers()
    const { getByTestId, rerender } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 12 })} />,
    )

    const matrix = () => getByTestId(tid.serverRailActiveSessions).querySelector('[data-slot="active-sessions-dot-matrix"]')!
    expect(matrix()).not.toHaveAttribute("data-transition-direction")
    expect(matrix().querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(0)

    // 12 -> 13: full 5x7 matrix flashes on changed ones digit only; tens digit "1" stays locked in "keep"
    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 13 })} />)
    expect(matrix()).toHaveAttribute("data-transition-direction", "up")
    expect(matrix().querySelectorAll('circle[data-dot-phase="lit"]').length).toBeGreaterThan(0)
    expect(matrix().querySelectorAll('circle[data-dot-phase="halo"]').length).toBe(
      matrix().querySelectorAll('circle[data-dot-phase="lit"]').length,
    )
    expect(matrix().querySelectorAll('circle[data-dot-phase="flash"]').length).toBeGreaterThan(0)
    expect(matrix().querySelectorAll('circle[data-dot-phase="keep"]').length).toBe(10)

    act(() => { vi.advanceTimersByTime(660) })
    expect(matrix()).not.toHaveAttribute("data-transition-direction")
    expect(matrix().querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(0)
    expect(matrix().querySelectorAll('circle[data-dot-phase="flash"]')).toHaveLength(0)
    expect(matrix().querySelectorAll('circle[data-dot-phase="halo"]')).toHaveLength(0)

    // 13 -> 12: downward transition settles cleanly
    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 12 })} />)
    expect(matrix()).toHaveAttribute("data-transition-direction", "down")
    act(() => { vi.advanceTimersByTime(660) })
    expect(matrix()).not.toHaveAttribute("data-transition-direction")

    // 100 -> 101 ("99+" -> "99+"): formatted label unchanged, zero spurious transition
    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 100 })} />)
    act(() => { vi.advanceTimersByTime(660) })
    rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: 101 })} />)
    expect(matrix()).not.toHaveAttribute("data-transition-direction")
  })
})

describe("ActiveSessionsRailCounter live hook & boot-perf isolation", () => {
  beforeEach(() => {
    mocks.hydrated = true
    mocks.isMobile = false
    mocks.hoverCapable = true
    mocks.apiFetchSpy.mockReset()
    mocks.navigatePath.mockReset()
    mocks.setCurrentChannelId.mockReset()
    mocks.cachedDmIds = new Map()
    mocks.createDm.mockReset()
    mocks.toastApiError.mockReset()
    mocks.profiles = new Map()
    mocks.registry = {
      accountId: "u_owner",
      runtime: {
        ws: createCommunityWsStore("u_owner"),
        ui: {
          get: () => ({ uiHandlers: { navigatePath: mocks.navigatePath } }),
          actions: { setCurrentChannelId: mocks.setCurrentChannelId },
        },
      },
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    resetWorkStreamStore()
    vi.restoreAllMocks()
  })

  it("reconciles stale cloud idle workThreads responses without clobbering local-bridge running turns", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 0 } },
    })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [])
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

  it("suppresses partial cold-boot count until bot.runtime_snapshot arrives, reveals exact total with 0 /api/work/threads boot fetches, and preserves count across transient WS disconnect", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [{ id: "bot-owned", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
    })
    mocks.profiles.set("bot-owned", { id: "bot-owned", name: "Alli", presence: "online" })

    // Partial incremental update before initial snapshot must NOT flash a partial count on cold boot
    mocks.registry!.runtime.ws.actions.applyBotRuntimeUpdate([{ botId: "bot-owned", machineId: "m1", online: true, state: "working", clones: [] }])

    const { queryByTestId, getByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter isWorkThreadsRoute={false} /></QueryClientProvider>,
    )
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()

    // Atomic snapshot arrives: +1 main + 1 clone + 1 running work thread = 3 with 0 /api/work/threads fetches
    await act(async () => {
      mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot(
        [{ botId: "bot-owned", machineId: "m1", online: true, state: "working", clones: [makeTask({ id: "c-live", purpose: "Live clone update", status: "working" })] }],
        [{ channelId: "wt-1", title: "Running thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: "2026-12-18T01:00:00.000Z" }],
      )
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "3 running")
    expect(mocks.apiFetchSpy.mock.calls.filter(([path]) => String(path).startsWith("/api/work/threads"))).toHaveLength(0)

    // Live work_thread update updates counter immediately on empty query cache
    await act(async () => {
      mocks.registry!.runtime.ws.actions.upsertActiveWorkThread({ channelId: "wt-2", title: "Second running thread", projectId: null, projectName: null, updatedAt: "2026-12-18T01:01:00.000Z", lastMessageAt: "2026-12-18T01:01:00.000Z" })
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "4 running")
    expect(mocks.apiFetchSpy.mock.calls.filter(([path]) => String(path).startsWith("/api/work/threads"))).toHaveLength(0)

    // Transient WS disconnect preserves last-known count; reconnect snapshot replaces cleanly
    await act(async () => {
      mocks.registry!.runtime.ws.actions.markAccessConnected()
      mocks.registry!.runtime.ws.actions.markAccessDisconnected()
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "4 running")
    await act(async () => {
      mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([{ botId: "bot-owned", machineId: "m1", online: true, state: "working", clones: [] }], [])
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
  })

  it("keeps WS activeWorkThreadsById authoritative across partial cold patchWorkThreadCacheSafe and stale workThreadsQuery.data", async () => {
    const { patchWorkThreadCacheSafe } = await import("@/lib/community/ws/work-events")
    const { createCommunityDbRegistry, registerCommunityDbRegistry } = await import("@/lib/community-db/collections")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const registry = createCommunityDbRegistry(client, "u-owner")
    mocks.registry = registry
    registerCommunityDbRegistry(registry)
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [
      { channelId: "wt-1", title: "Run 1", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
      { channelId: "wt-2", title: "Run 2", projectId: null, projectName: null, updatedAt: "2026-12-18T01:00:01.000Z", lastMessageAt: null },
    ], "2026-12-18T01:00:02.000Z")

    const { getByTestId, queryByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter isWorkThreadsRoute={false} /></QueryClientProvider>,
    )
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "2 running")

    // Scenario A: cold partial patchWorkThreadCacheSafe writes [wt-3] into query cache — must NOT mask wt-1/wt-2 from WS snapshot
    await act(async () => {
      patchWorkThreadCacheSafe(client, makeThread({ channelId: "wt-3", title: "Run 3", status: "running", updatedAt: "2026-12-18T01:00:03.000Z" }))
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "3 running")

    // Scenario B: authoritative <45s snapshot clears runningWorkThreads even while stale workThreadsQuery.data still holds wt-3 running
    await act(async () => {
      mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [], "2026-12-18T01:05:00.000Z")
    })
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
  })

  it("reveals settled fallback count after 1500ms timeout when WS bot.runtime_snapshot is slow or offline", () => {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    client.setQueryData(communityKeys.workThreads(), {
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-fallback", title: "Fallback thread", projectId: "p1", status: "running" })],
    })
    const { queryByTestId, getByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter isWorkThreadsRoute={false} /></QueryClientProvider>,
    )
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    act(() => { vi.advanceTimersByTime(ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS - 100) })
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    act(() => { vi.advanceTimersByTime(100) })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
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

  it("navigates to cached or created Bot DM and Workbench thread when live popover rows are clicked", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [
        { id: "bot-cached", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true },
        { id: "bot-new", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true },
      ],
    })
    mocks.cachedDmIds.set("bot-cached", "dm-cached-1")
    client.setQueryData(communityKeys.workThreads(), {
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-live-1", title: "Jump target thread", projectId: "p1", status: "running" })],
    })
    mocks.profiles.set("bot-cached", { id: "bot-cached", name: "Alli", presence: "online" })
    mocks.profiles.set("bot-new", { id: "bot-new", name: "Claudette", presence: "online" })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
      { botId: "bot-cached", machineId: "m1", online: true, state: "working", clones: [] },
      { botId: "bot-new", machineId: "m1", online: true, state: "working", clones: [] },
    ], [{ channelId: "wt-live-1", title: "Jump target thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null }])
    mocks.createDm.mockResolvedValue({ conversation: { id: "dm-created-2" } })

    const { getByTestId } = render(
      <QueryClientProvider client={client}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )

    fireEvent.click(getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-cached"))).toBeInTheDocument()
    })

    // Cached Bot DM navigates directly without creating and auto-closes popup
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-cached")))
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-cached-1")
    expect(mocks.createDm).not.toHaveBeenCalled()

    // Reopen popover, then click uncached Bot DM
    fireEvent.click(getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-new"))).toBeInTheDocument()
    })
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-new")))
    await waitFor(() => {
      expect(mocks.createDm).toHaveBeenCalledExactlyOnceWith({ userId: "bot-new" })
      expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-created-2")
    })

    // Reopen popover, then click Workbench thread row
    fireEvent.click(getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsThreadRow("wt-live-1"))).toBeInTheDocument()
    })
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsThreadRow("wt-live-1")))
    expect(mocks.setCurrentChannelId).toHaveBeenCalledWith(null)
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/threads/wt-live-1")
  })

  it("resolves line-2 bot, parallel task, and Workbench Agent Runtime icons + compact model names, aligns right-edge toggle/count axis, and unifies DmSidebarBotTasksFolder", async () => {
    const { DmSidebarBotTasksFolder } = await import("@/components/community/channels/dm/dm-sidebar-bot-tasks")
    const observed = {
      agentId: "bot-observed",
      backendId: "agy",
      machineId: "m1",
      runtimeConfigRevision: 3,
      sessionInstanceId: "sess-1",
      model: "Gemini Neon (High)",
      source: "response" as const,
      observedAt: "2026-12-18T01:00:00.000Z",
    }
    const staleObserved = { ...observed, agentId: "bot-stale", backendId: "codex-cli", model: "grok-4", runtimeConfigRevision: 1 }

    const snap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-observed", isActive: true, runtime: "agy", modelName: "claude-opus-4-6", modelObservation: observed, reasoningEffort: "high", machineId: "m1", runtimeConfigRevision: 3 },
        { id: "bot-stale", isActive: true, runtime: "codex-cli", modelName: "gpt-5.4", modelObservation: staleObserved, machineId: "m1", runtimeConfigRevision: 2 },
        { id: "bot-preview", isActive: true, modelName: "   " },
        { id: "bot-unknown", isActive: true, runtime: "unknown-runtime", modelName: null },
      ],
      profilesByUserId: new Map([
        ["bot-observed", { id: "bot-observed", name: "Alli", presence: "online" }],
        ["bot-stale", { id: "bot-stale", name: "Claudette", presence: "online" }],
        ["bot-preview", { id: "bot-preview", name: "PreviewBot", presence: "online", botRuntime: "cursor" }],
        ["bot-unknown", { id: "bot-unknown", name: "MysteryBot", presence: "online" }],
      ]),
      botRuntimeById: new Map<string, OwnedBotRuntimeEntry>([
        ["bot-observed", { botId: "bot-observed", machineId: "m1", online: true, state: "working", clones: [
          makeTask({ id: "task-explicit", purpose: "Task with model name", status: "working", backend: "agy", model: "claude-sonnet-4-6" }),
          makeTask({ id: "task-fallback", purpose: "Task inheriting bot label", status: "working", model: null }),
        ] }],
        ["bot-stale", { botId: "bot-stale", machineId: "m1", online: true, state: "working", clones: [
          makeTask({ id: "task-codex-1", purpose: "Codex sub-task", status: "working", backend: "codex-cli", model: "gpt-5.4" }),
        ] }],
        ["bot-preview", { botId: "bot-preview", machineId: "m1", online: true, state: "working", clones: [] }],
        ["bot-unknown", { botId: "bot-unknown", machineId: "m1", online: true, state: "working", clones: [] }],
      ]),
      workProjects: [makeProject({ id: "p1", name: "alook" })],
      workThreads: [
        makeThread({ channelId: "wt-codex", title: "Thread Codex", projectId: "p1", status: "running", runtime: "codex-cli", model: "gpt-5.4" }),
        makeThread({ channelId: "wt-agy", title: "Thread Agy", projectId: "p1", status: "running", runtime: "agy", model: "Gemini Neon (High)" }),
        makeThread({ channelId: "wt-unknown", title: "Thread Unknown", projectId: "p1", status: "running", runtime: "unknown-runtime", model: null }),
      ],
    })

    const byBotId = new Map(snap.botGroups.map((g) => [g.botId, g]))
    expect(byBotId.get("bot-observed")).toMatchObject({ modelProvider: "agy", modelLabel: "Gemini Neon (High)" })
    expect(byBotId.get("bot-stale")).toMatchObject({ modelProvider: "codex-cli", modelLabel: "gpt-5.4" })
    expect(byBotId.get("bot-preview")).toMatchObject({ modelProvider: "cursor", modelLabel: "Cursor" })
    expect(byBotId.get("bot-unknown")).toMatchObject({ modelProvider: null, modelLabel: "unknown-runtime" })
    expect(snap.workbenchGroups[0]?.threads).toEqual([
      { channelId: "wt-agy", title: "Thread Agy", modelProvider: "agy", modelLabel: "Gemini Neon (High)" },
      { channelId: "wt-codex", title: "Thread Codex", modelProvider: "codex-cli", modelLabel: "gpt-5.4" },
      { channelId: "wt-unknown", title: "Thread Unknown", modelProvider: null, modelLabel: "unknown-runtime" },
    ])

    const onOpenBot = vi.fn()
    const { getByTestId, unmount } = render(<ActiveSessionsRailCounterView snapshot={snap} initialOpen onOpenBot={onOpenBot} />)
    const popover = await waitFor(() => getByTestId(tid.serverRailActiveSessionsPopover))
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-observed"))).toBeInTheDocument()
    })

    // Zero Working badge & zero repetitive Main rows
    expect(popover.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
    expect(popover.querySelector('[data-slot="active-sessions-main-row"]')).toBeNull()

    // Agy bot renders AntigravityLogo + model label + task count on line 2 inside active-sessions-bot-meta
    const agyGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-observed"))
    const agyBotMeta = agyGroup.querySelector('[data-slot="active-sessions-bot-meta"]')
    const agyBotIcon = agyBotMeta?.querySelector('[data-slot="active-sessions-model-icon"]')
    expect(agyBotIcon).toHaveAttribute("data-provider", "agy")
    expect(agyBotIcon?.querySelector('svg[data-provider-logo="antigravity"]')).not.toBeNull()
    expect(agyBotMeta?.querySelector('[data-slot="active-sessions-bot-model"]')).toHaveTextContent("Gemini Neon (High)")
    expect(agyGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("2 tasks")

    // Codex bot with 1 sub-task renders CodexLogo + gpt-5.4 & singular "1 task"
    const codexGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-stale"))
    const codexBotIcon = codexGroup.querySelector('[data-slot="active-sessions-bot-meta"] [data-slot="active-sessions-model-icon"]')
    expect(codexBotIcon).toHaveAttribute("data-provider", "codex-cli")
    expect(codexBotIcon?.querySelector('svg[data-provider-logo="codex"]')).not.toBeNull()
    expect(codexGroup.querySelector('[data-slot="active-sessions-bot-model"]')).toHaveTextContent("gpt-5.4")
    expect(codexGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("1 task")

    // Solo bot with 0 sub-tasks renders line-2 model meta cleanly while omitting task count and collapse toggle
    const previewGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-preview"))
    expect(previewGroup.querySelector('[data-slot="active-sessions-bot-model"]')).toHaveTextContent("Cursor")
    expect(previewGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toBeNull()
    expect(previewGroup.querySelector('[data-slot="dm-bot-tasks-toggle"]')).toBeNull()

    // Unknown runtime omits icon cleanly while preserving fallback runtime label
    const unknownGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-unknown"))
    expect(unknownGroup.querySelector('[data-slot="active-sessions-bot-row"] [data-slot="active-sessions-model-icon"]')).toBeNull()
    expect(unknownGroup.querySelector('[data-slot="active-sessions-bot-model"]')).toHaveTextContent("unknown-runtime")

    // Isolated sibling collapse toggle (non-nested button with mobile 44x44 ::after inset) aligns on right edge & does NOT trigger onOpenBot
    const botRowBtn = getByTestId(tid.serverRailActiveSessionsBotRow("bot-observed"))
    const botToggleBtn = getByTestId(tid.serverRailActiveSessionsBotTasksToggle("bot-observed"))
    expect(botRowBtn).toHaveAttribute("title", "Gemini Neon (High)")
    expect(botRowBtn.contains(botToggleBtn)).toBe(false)
    expect(botToggleBtn.className).toContain("max-sm:after:-inset-2")
    expect(botToggleBtn.className).toContain("sm:size-6")
    fireEvent.click(botToggleBtn)
    expect(onOpenBot).not.toHaveBeenCalled()
    expect(botToggleBtn).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(botToggleBtn)
    expect(botToggleBtn).toHaveAttribute("aria-expanded", "true")

    // Sub-tasks render line-2 [ProviderLogo] <modelLabel> with full raw model tooltip on dm-bot-task-meta
    const explicitTaskRow = getByTestId(tid.serverRailActiveSessionsBotTasksRow("task-explicit"))
    const fallbackTaskRow = getByTestId(tid.serverRailActiveSessionsBotTasksRow("task-fallback"))
    expect(explicitTaskRow.querySelector('[data-slot="dm-bot-task-model-icon"]')).toHaveAttribute("data-provider", "agy")
    expect(explicitTaskRow.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("claude-sonnet-4-6")
    expect(explicitTaskRow.querySelector('[data-slot="dm-bot-task-meta"]')).toHaveAttribute("title", "claude-sonnet-4-6")
    expect(fallbackTaskRow.querySelector('[data-slot="dm-bot-task-model-icon"]')).toHaveAttribute("data-provider", "agy")
    expect(fallbackTaskRow.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("Gemini Neon (High)")
    expect(fallbackTaskRow.querySelector('[data-slot="dm-bot-task-meta"]')).toHaveAttribute("title", "Gemini Neon (High)")

    // Workbench threads render line-2 Agent Runtime logos + compact model labels with full raw title on button
    const codexThreadRow = getByTestId(tid.serverRailActiveSessionsThreadRow("wt-codex"))
    expect(codexThreadRow).toHaveAttribute("title", "gpt-5.4")
    expect(codexThreadRow.querySelector('[data-slot="active-sessions-thread-meta"] [data-slot="active-sessions-model-icon"]')).toHaveAttribute("data-provider", "codex-cli")
    expect(codexThreadRow.querySelector('[data-slot="active-sessions-thread-model"]')).toHaveTextContent("gpt-5.4")
    const agyThreadRow = getByTestId(tid.serverRailActiveSessionsThreadRow("wt-agy"))
    expect(agyThreadRow.querySelector('[data-slot="active-sessions-thread-meta"] [data-slot="active-sessions-model-icon"]')).toHaveAttribute("data-provider", "agy")
    expect(agyThreadRow.querySelector('[data-slot="active-sessions-thread-model"]')).toHaveTextContent("Gemini Neon (High)")
    expect(getByTestId(tid.serverRailActiveSessionsThreadRow("wt-unknown")).querySelector('[data-slot="active-sessions-model-icon"]')).toBeNull()

    const projectCount = popover.querySelector('[data-slot="active-sessions-project-count"]')
    expect(projectCount?.className).toContain("w-7")
    expect(projectCount?.className).toContain("sm:w-6")

    // Clicking the overlay button navigates to Bot DM
    fireEvent.click(botRowBtn)
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-observed")
    unmount()

    // DmSidebarBotTasksFolder uses the same unified line-2 task meta layout
    const dmRender = render(
      <DmSidebarBotTasksFolder
        botId="bot-observed"
        tasks={[makeTask({ id: "dm-task-1", purpose: "Unified DM sidebar task", status: "working", backend: "claude", model: "claude-opus-4-6" })]}
        expanded
        fallbackModelProvider="agy"
        fallbackModelLabel="gemini-4-neon"
      />,
    )
    expect(dmRender.container.querySelector('[data-slot="dm-bot-task-model-icon"]')).toHaveAttribute("data-provider", "claude")
    expect(dmRender.container.querySelector('[data-slot="dm-bot-task-model-label"]')).toHaveTextContent("opus-4-6")
  })

  it("resolves clone backend icons with strict backend precedence, legacy daemon model fallback, and compact formatted labels + raw hover titles", async () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-parent-agy", isActive: true, runtime: "agy", modelName: "Gemini Neon (High)" },
      ],
      profilesByUserId: new Map([
        ["bot-parent-agy", { id: "bot-parent-agy", name: "ParentBot", presence: "online" }],
      ]),
      botRuntimeById: new Map<string, OwnedBotRuntimeEntry>([
        ["bot-parent-agy", {
          botId: "bot-parent-agy",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [
            makeTask({ id: "t-claude-work", purpose: "Claude working clone", status: "working", backend: "claude", model: "claude-sonnet-4-5-20250929" }),
            makeTask({ id: "t-claude-idle", purpose: "Claude idle clone", status: "idle", workingSince: null, backend: "claude", model: "claude-sonnet-4-5-20250929" }),
            makeTask({ id: "t-agy-sonnet", purpose: "Agy clone running sonnet", status: "working", backend: "agy", model: "claude-sonnet-4-5" }),
            makeTask({ id: "t-legacy-claude", purpose: "Legacy daemon clone", status: "working", model: "claude-sonnet-4-5-20250929" }),
            makeTask({ id: "t-claude-no-model", purpose: "Claude clone without model", status: "working", backend: "claude", model: null }),
          ],
        }],
      ]),
      workProjects: [],
      workThreads: [],
    })

    const { getByTestId } = render(<ActiveSessionsRailCounterView snapshot={snap} initialOpen />)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-parent-agy"))).toBeInTheDocument()
    })

    const rowFor = (taskId: string) => getByTestId(tid.serverRailActiveSessionsBotTasksRow(taskId))
    const iconFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-model-icon"]')
    const metaFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-meta"]')
    const labelFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-model-label"]')

    // a) agy parent + claude task (working & idle) -> Claude logo + stripped sonnet-4-5 + raw title
    expect(iconFor("t-claude-work")).toHaveAttribute("data-provider", "claude")
    expect(labelFor("t-claude-work")).toHaveTextContent("sonnet-4-5")
    expect(metaFor("t-claude-work")).toHaveAttribute("title", "claude-sonnet-4-5-20250929")
    expect(iconFor("t-claude-idle")).toHaveAttribute("data-provider", "claude")
    expect(labelFor("t-claude-idle")).toHaveTextContent("sonnet-4-5")
    expect(metaFor("t-claude-idle")).toHaveAttribute("title", "claude-sonnet-4-5-20250929")

    // b) agy parent + agy task running claude-sonnet-4-5 -> agy logo (strict backend precedence)
    expect(iconFor("t-agy-sonnet")).toHaveAttribute("data-provider", "agy")
    expect(labelFor("t-agy-sonnet")).toHaveTextContent("claude-sonnet-4-5")
    expect(metaFor("t-agy-sonnet")).toHaveAttribute("title", "claude-sonnet-4-5")

    // c) legacy task (no backend, claude model) -> Claude logo via model fallback + stripped sonnet-4-5
    expect(iconFor("t-legacy-claude")).toHaveAttribute("data-provider", "claude")
    expect(labelFor("t-legacy-claude")).toHaveTextContent("sonnet-4-5")
    expect(metaFor("t-legacy-claude")).toHaveAttribute("title", "claude-sonnet-4-5-20250929")

    // d) task with backend: "claude" and model: null -> runtimeLabel("claude"), not parent AGY model
    expect(iconFor("t-claude-no-model")).toHaveAttribute("data-provider", "claude")
    expect(labelFor("t-claude-no-model")).toHaveTextContent("Claude")
    expect(metaFor("t-claude-no-model")).toHaveAttribute("title", "Claude")
  })

  it("renders working clones above idle clones with idle dot + dimmed icon, shows idle-clone-only bots cleanly, and keeps counter strictly running-only", async () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-alli", isActive: true, runtime: "claude", modelName: "claude-opus-4-6" },
        { id: "bot-maia", isActive: true, runtime: "claude", modelName: "claude-sonnet-4-6" },
      ],
      profilesByUserId: new Map([
        ["bot-alli", { id: "bot-alli", name: "Alli", presence: "online" }],
        ["bot-maia", { id: "bot-maia", name: "Maia", presence: "online" }],
      ]),
      botRuntimeById: new Map<string, OwnedBotRuntimeEntry>([
        ["bot-alli", {
          botId: "bot-alli",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [
            makeTask({ id: "t-idle", purpose: "Standby watcher", status: "idle", createdAt: "2026-12-15T12:10:00.000Z", workingSince: null, model: "claude-sonnet-4-6" }),
            makeTask({ id: "t-work", purpose: "Active build", status: "working", createdAt: "2026-12-15T12:12:00.000Z", workingSince: "2026-12-15T12:12:00.000Z", model: "claude-opus-4-6" }),
          ],
        }],
        ["bot-maia", {
          botId: "bot-maia",
          machineId: "m-1",
          online: true,
          state: "idle",
          clones: [
            makeTask({ id: "t-maia-idle", purpose: "Draft release notes", status: "idle", createdAt: "2026-12-15T12:05:00.000Z", workingSince: null }),
          ],
        }],
      ]),
      workProjects: [],
      workThreads: [],
    })

    const onOpenBot = vi.fn()
    const { getByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={snap} initialOpen onOpenBot={onOpenBot} />,
    )

    // Strictly running-only: Alli main (1) + t-work (1) = 2 (idle clones excluded)
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "2 running")
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotGroup("bot-maia"))).toBeInTheDocument()
    })

    // Alli renders working spinner row above idle dot row with dimmed icon class on idle row only
    const alliRows = getByTestId(tid.serverRailActiveSessionsBotTasksFolder("bot-alli")).querySelectorAll('[data-slot="dm-bot-tasks-row"]')
    expect([...alliRows].map((el) => el.getAttribute("data-testid"))).toEqual([
      tid.serverRailActiveSessionsBotTasksRow("t-work"),
      tid.serverRailActiveSessionsBotTasksRow("t-idle"),
    ])
    const workRow = getByTestId(tid.serverRailActiveSessionsBotTasksRow("t-work"))
    const idleRow = getByTestId(tid.serverRailActiveSessionsBotTasksRow("t-idle"))
    expect(workRow.querySelector('[data-slot="dm-bot-task-spinner"]')).not.toBeNull()
    expect(idleRow.querySelector('[data-slot="dm-bot-task-idle-dot"]')).not.toBeNull()
    expect(workRow.querySelector('[data-slot="dm-bot-task-meta"]')?.className).not.toContain("metaIdle")
    expect(idleRow.querySelector('[data-slot="dm-bot-task-meta"]')?.className).toContain("metaIdle")

    // Idle-clone-only bot Maia renders 1 task subline, toggle, icon, idle row, and opens Bot DM on row click
    const maiaGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-maia"))
    expect(maiaGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("1 task")
    expect(getByTestId(tid.serverRailActiveSessionsBotTasksRow("t-maia-idle")).querySelector('[data-slot="dm-bot-task-idle-dot"]')).not.toBeNull()
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-maia")))
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-maia")
  })

  it("keeps 0 /api/work/threads cold-boot requests while closed, hydrates Workbench model icons lazily on live open, and skips fetch when already cached", async () => {
    const coldClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    coldClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [
      { channelId: "wt-cold", title: "Cold boot thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
    ])
    mocks.apiFetchSpy.mockResolvedValueOnce({
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-cold", title: "Cold boot thread", projectId: "p1", status: "running", runtime: "codex-app", model: "gpt-5.4" })],
    })

    const cold = render(
      <QueryClientProvider client={coldClient}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )
    expect(cold.getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()

    fireEvent.click(cold.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(mocks.apiFetchSpy).toHaveBeenCalledTimes(1)
      expect(mocks.apiFetchSpy).toHaveBeenCalledWith("/api/work/threads?includeArchived=1", expect.anything())
      expect(
        cold.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-cold")).querySelector('[data-slot="active-sessions-model-icon"]'),
      ).toHaveAttribute("data-provider", "codex-app")
    })
    cold.unmount()

    mocks.apiFetchSpy.mockClear()
    const warmClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    warmClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    warmClient.setQueryData(communityKeys.workThreads(), {
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-warm", title: "Warm cached thread", projectId: "p1", status: "running", runtime: "claude", model: "claude-opus-4-6" })],
    })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [
      { channelId: "wt-warm", title: "Warm cached thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
    ])

    const warm = render(
      <QueryClientProvider client={warmClient}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )
    fireEvent.click(warm.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(
        warm.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-warm")).querySelector('[data-slot="active-sessions-model-icon"]'),
      ).toHaveAttribute("data-provider", "claude")
    })
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()
  })

  it("does not refetch on close/reopen when a running Workbench thread has an unrecognized runtime already cached or when backfill fails within cooldown", async () => {
    const unknownClient = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 0 } } })
    unknownClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [
      { channelId: "wt-custom", title: "Custom runtime thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
    ])
    mocks.apiFetchSpy.mockResolvedValue({
      projects: [makeProject({ id: "p1", name: "alook" })],
      threads: [makeThread({ channelId: "wt-custom", title: "Custom runtime thread", projectId: "p1", status: "running", runtime: "custom-agent", model: null })],
    })

    const unknownView = render(
      <QueryClientProvider client={unknownClient}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )
    fireEvent.click(unknownView.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(mocks.apiFetchSpy).toHaveBeenCalledTimes(1)
      expect(unknownView.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-custom"))).toBeInTheDocument()
    })
    expect(unknownView.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-custom")).querySelector('[data-slot="active-sessions-model-icon"]')).toBeNull()

    // Close and reopen: thread is now in communityKeys.workThreads() cache, so 0 extra fetches even when modelProvider is null
    fireEvent.click(unknownView.getByTestId(tid.serverRailActiveSessionsClose))
    await waitFor(() => {
      expect(unknownView.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })
    fireEvent.click(unknownView.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(unknownView.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-custom"))).toBeInTheDocument()
    })
    expect(mocks.apiFetchSpy).toHaveBeenCalledTimes(1)
    unknownView.unmount()

    // Error cooldown & retry: false — a failed backfill does not retry or storm on subsequent close/reopen
    mocks.apiFetchSpy.mockReset()
    mocks.apiFetchSpy.mockRejectedValue(new Error("503 unavailable"))
    const errorClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } })
    errorClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([], [
      { channelId: "wt-err", title: "Offline backfill thread", projectId: "p1", projectName: "alook", updatedAt: "2026-12-18T01:00:00.000Z", lastMessageAt: null },
    ])

    const errView = render(
      <QueryClientProvider client={errorClient}>
        <ActiveSessionsRailCounter isWorkThreadsRoute={false} />
      </QueryClientProvider>,
    )
    fireEvent.click(errView.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(mocks.apiFetchSpy).toHaveBeenCalledTimes(1)
      expect(errorClient.getQueryState(communityKeys.workThreads())?.status).toBe("error")
    })
    expect(errView.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-err"))).toBeInTheDocument()

    fireEvent.click(errView.getByTestId(tid.serverRailActiveSessionsClose))
    await waitFor(() => {
      expect(errView.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    })
    fireEvent.click(errView.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => {
      expect(errView.getByTestId(tid.serverRailActiveSessionsThreadRow("wt-err"))).toBeInTheDocument()
    })
    expect(mocks.apiFetchSpy).toHaveBeenCalledTimes(1)
  })

  it("omits outer avatar working ring, renders line-2 spinner vs Home status icon alongside online dot, tightens expanded rows, and marks cross-model tasks cleanly in Option B well", async () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-cecilia", isActive: true, runtime: "claude", modelName: "claude-sonnet-4-5" },
        { id: "bot-claudette", isActive: true, runtime: "agy", modelName: "gemini-4-neon" },
        { id: "bot-austina", isActive: true, runtime: "agy", modelName: "gemini-4-neon" },
        { id: "bot-minimal", isActive: true, runtime: null, modelName: null },
      ],
      profilesByUserId: new Map([
        ["bot-cecilia", { id: "bot-cecilia", name: "Cecilia", presence: "online" }],
        ["bot-claudette", { id: "bot-claudette", name: "Claudette", presence: "online" }],
        ["bot-austina", { id: "bot-austina", name: "Austina", presence: "online" }],
        ["bot-minimal", { id: "bot-minimal", name: "Minimal", presence: "online" }],
      ]),
      botRuntimeById: new Map<string, OwnedBotRuntimeEntry>([
        ["bot-cecilia", {
          botId: "bot-cecilia",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [
            makeTask({ id: "t-same-dated", purpose: "Same model with snapshot date", status: "working", backend: "claude", model: "claude-sonnet-4-5-20250929" }),
            makeTask({ id: "t-same-inherited", purpose: "Inherited parent model", status: "idle", workingSince: null, model: null }),
            makeTask({ id: "t-diff-model", purpose: "Different model same provider", status: "working", backend: "claude", model: "claude-opus-4-6" }),
            makeTask({ id: "t-diff-provider", purpose: "Different provider override", status: "working", backend: "codex-cli", model: "gpt-5.4" }),
          ],
        }],
        ["bot-claudette", {
          botId: "bot-claudette",
          machineId: "m-1",
          online: true,
          state: "idle",
          clones: [
            makeTask({ id: "t-claudette-1", purpose: "Working task on idle main bot", status: "working", backend: "agy", model: "gemini-4-neon" }),
          ],
        }],
        ["bot-austina", {
          botId: "bot-austina",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [],
        }],
        ["bot-minimal", {
          botId: "bot-minimal",
          machineId: "m-1",
          online: true,
          state: "working",
          clones: [],
        }],
      ]),
      workProjects: [],
      workThreads: [],
    })

    const { getByTestId } = render(<ActiveSessionsRailCounterView snapshot={snap} initialOpen />)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotGroup("bot-cecilia"))).toBeInTheDocument()
    })

    const popover = getByTestId(tid.serverRailActiveSessionsPopover)
    expect(popover.querySelector('[data-slot="active-sessions-bot-working-ring"]')).toBeNull()

    // Working main bot (Cecilia): clean avatar + online dot, line-2 spinning loader + sr-only Working
    const ceciliaGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-cecilia"))
    const ceciliaAvatar = ceciliaGroup.querySelector('[data-slot="active-sessions-bot-avatar"]')!
    expect(ceciliaAvatar.querySelector('[data-presence="online"]')).not.toBeNull()
    const ceciliaMeta = ceciliaGroup.querySelector('[data-slot="active-sessions-bot-meta"]')!
    const ceciliaStatus = ceciliaMeta.querySelector('[data-slot="active-sessions-bot-status"]')!
    expect(ceciliaStatus).toHaveAttribute("data-status", "working")
    expect(ceciliaStatus).toHaveAttribute("aria-hidden", "true")
    expect(ceciliaStatus.querySelector('[data-slot="dm-bot-task-spinner"]')).not.toBeNull()
    expect(ceciliaStatus.querySelector('[data-slot="active-sessions-bot-idle-icon"]')).toBeNull()
    expect(ceciliaMeta.querySelector(".sr-only")).toHaveTextContent("Working")

    // Idle main bot with working task (Claudette): clean avatar + online dot, line-2 Home icon + sr-only Idle
    const claudetteGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-claudette"))
    const claudetteAvatar = claudetteGroup.querySelector('[data-slot="active-sessions-bot-avatar"]')!
    expect(claudetteAvatar.querySelector('[data-presence="online"]')).not.toBeNull()
    const claudetteMeta = claudetteGroup.querySelector('[data-slot="active-sessions-bot-meta"]')!
    const claudetteStatus = claudetteMeta.querySelector('[data-slot="active-sessions-bot-status"]')!
    expect(claudetteStatus).toHaveAttribute("data-status", "idle")
    expect(claudetteStatus).toHaveAttribute("aria-hidden", "true")
    expect(claudetteStatus.querySelector('[data-slot="active-sessions-bot-idle-icon"]')).not.toBeNull()
    expect(claudetteStatus.querySelector('[data-slot="dm-bot-task-spinner"]')).toBeNull()
    expect(claudetteMeta.querySelector(".sr-only")).toHaveTextContent("Idle")

    // Working solo bot (Austina): online dot, line-2 spinner, py-2 spacing, semibold name
    const austinaGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-austina"))
    expect(austinaGroup.querySelector('[data-slot="active-sessions-bot-avatar"] [data-presence="online"]')).not.toBeNull()
    expect(austinaGroup.querySelector('[data-slot="active-sessions-bot-status"] [data-slot="dm-bot-task-spinner"]')).not.toBeNull()
    const austinaRow = austinaGroup.querySelector('[data-slot="active-sessions-bot-row"]')!
    expect(austinaRow.className).toContain("py-2")
    expect(austinaRow.querySelector(".truncate")?.className).toContain("font-semibold")

    // Working solo bot with no model metadata still shows line-2 working spinner without empty meta wrapper
    const minimalGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-minimal"))
    const minimalMeta = minimalGroup.querySelector('[data-slot="active-sessions-bot-meta"]')!
    expect(minimalMeta.querySelector('[data-slot="active-sessions-bot-status"]')).toHaveAttribute("data-status", "working")
    expect(minimalMeta.querySelector('[data-slot="dm-bot-task-spinner"]')).not.toBeNull()
    expect(minimalMeta.querySelector('[data-slot="active-sessions-model-icon"]')).toBeNull()
    expect(minimalMeta.querySelector('[data-slot="active-sessions-bot-model"]')).toBeNull()
    expect(minimalMeta.querySelector('[data-slot="active-sessions-bot-task-count"]')).toBeNull()

    // Expanded vs collapsed bot row spacing (pt-2 pb-1 when expanded, py-2 when collapsed)
    const ceciliaRow = ceciliaGroup.querySelector('[data-slot="active-sessions-bot-row"]')!
    expect(ceciliaRow.className).toContain("pt-2 pb-1")
    expect(ceciliaGroup.querySelector('[data-slot="dm-bot-tasks-list"]')).not.toBeNull()

    // Cross-model detection: same-model (including snapshot-date-stripped match & inherited) omits data-cross-model;
    // different model label or different provider sets data-cross-model="true"
    const metaFor = (taskId: string) =>
      getByTestId(tid.serverRailActiveSessionsBotTasksRow(taskId)).querySelector('[data-slot="dm-bot-task-meta"]')
    expect(metaFor("t-same-dated")).not.toHaveAttribute("data-cross-model")
    expect(metaFor("t-same-inherited")).not.toHaveAttribute("data-cross-model")
    expect(metaFor("t-diff-model")).toHaveAttribute("data-cross-model", "true")
    expect(metaFor("t-diff-provider")).toHaveAttribute("data-cross-model", "true")

    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotTasksToggle("bot-cecilia")))
    expect(ceciliaRow.className).toContain("py-2")
    expect(ceciliaGroup.querySelector('[data-slot="dm-bot-tasks-list"]')).toBeNull()
  })
})
