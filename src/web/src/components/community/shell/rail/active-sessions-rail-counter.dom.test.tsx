import { cloneElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createStore, useSelector } from "@tanstack/react-store"
import { RUNNING_PRESETS, type BotCloneSummary, type OwnedBotRuntimeEntry } from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS } from "@/hooks/community/use-active-sessions"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import type { CommunityProfile } from "@/lib/community/models/people"
import { createCommunityWsStore } from "@/stores/community/ws-store"
import {
  buildActiveSessionsSnapshot,
  formatActiveSessionsCount,
  resolveActiveSessionsAscent,
  resolveActiveSessionsComboBand,
  resolveActiveSessionsHeatTier,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import { CommunityPreviewNavigation } from "../community-preview-navigation"
import {
  ActiveSessionsRailCounter,
  ActiveSessionsRailCounterView,
  RailMeterPopover,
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
  popoverAnchor: undefined as { getBoundingClientRect: () => DOMRect } | undefined,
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
  useChannelsByIds: (channelIds: readonly string[], enabled = true) => {
    const all = useSelector(channelsStore, (s) => s)
    if (!enabled || channelIds.length === 0) return new Map<string, { id: string; name?: string | null }>()
    const next = new Map<string, { id: string; name?: string | null }>()
    for (const id of channelIds) {
      const ch = all.get(id)
      if (ch) next.set(id, ch)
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
vi.mock("@/lib/community/channels/dm-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/channels/dm-cache")>()
  return {
    ...actual,
    findCachedActiveDmId: (_qc: unknown, userId: string) => mocks.cachedDmIds.get(userId) ?? null,
  }
})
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
        anchor,
        disableAnchorTracking: _disableAnchorTracking,
        side: _side,
        sideOffset: _sideOffset,
        align: _align,
        alignOffset: _alignOffset,
        collisionPadding: _collisionPadding,
        collisionAvoidance: _collisionAvoidance,
        positionMethod: _positionMethod,
        initialFocus: _initialFocus,
        finalFocus: _finalFocus,
        ...rest
      } = props as Record<string, unknown>
      mocks.popoverAnchor = anchor as typeof mocks.popoverAnchor
      return mocks.popoverOpen ? <div {...rest}>{children as ReactNode}</div> : null
    },
  }
})

const channelsStore = createStore(new Map<string, { id: string; name?: string | null }>())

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
  const total = overrides.total ?? 3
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
  }
}

function makeBotEntry(
  botId: string,
  state: OwnedBotRuntimeEntry["state"] = "working",
  clones: BotCloneSummary[] = [],
  online = state !== "offline",
): [string, OwnedBotRuntimeEntry] {
  return [botId, { botId, machineId: "m-1", online, state, clones }]
}

function makeProfile(id: string, name: string, extra?: Partial<CommunityProfile>): [string, CommunityProfile] {
  return [id, { id, name, presence: "online", ...extra }]
}

function makeBotClient(bots: Array<{ id: string }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
    bots: bots.map(({ id }) => ({
      id,
      machineId: "m1",
      runtime: "claude",
      modelName: null,
      reasoningEffort: null,
      runtimeConfigRevision: 0,
      isActive: true,
    })),
  })
  return client
}

describe("active-sessions-model", () => {
  it("classifies heat tiers, 9-20 combo bands, continuous 9-20+ ascent, and formats 99+ cap", () => {
    for (const [n, tier] of [
      [1, "warm"],
      [3, "warm"],
      [4, "charged"],
      [8, "charged"],
      [9, "astral"],
      [19, "astral"],
      [20, "liftoff"],
      [104, "liftoff"],
    ] as const) {
      expect(resolveActiveSessionsHeatTier(n)).toBe(tier)
    }
    for (const [n, band] of [
      [2, "calm"], [4, "charged"], [8, "charged"], [9, "ignition"], [11, "ignition"],
      [12, "solar"], [14, "solar"], [15, "surge"], [17, "surge"],
      [18, "supercharge"], [19, "supercharge"], [20, "liftoff"], [104, "liftoff"],
    ] as const) {
      expect(resolveActiveSessionsComboBand(n)).toBe(band)
    }
    for (const [n, ascent] of [[8, 0], [9, 0], [15, 6 / 11], [19, 10 / 11], [20, 1], [104, 1]] as const) {
      expect(resolveActiveSessionsAscent(n)).toBeCloseTo(ascent, 5)
    }
    for (const [n, formatted] of [[1, "1"], [99, "99"], [100, "99+"]] as const) {
      expect(formatActiveSessionsCount(n)).toBe(formatted)
    }
  })

  it("counts owned working bots (+1 main bot + working tasks) exclusively from botRuntimeById, ignoring STATUS_UPDATE emojis and offline/inactive/non-owned bots", () => {
    const runningStatus = { statusEmoji: RUNNING_PRESETS[0].emoji, statusText: RUNNING_PRESETS[0].text }
    const ownedBots = [
      { id: "bot-owned-working", isActive: true },
      { id: "bot-owned-idle-with-task", isActive: true },
      { id: "bot-owned-offline", isActive: true },
      { id: "bot-owned-inactive", isActive: false },
      { id: "bot-owned-status-only", isActive: true },
    ]
    const profiles = new Map<string, CommunityProfile>([
      makeProfile("bot-owned-working", "Alli", { presence: "offline" }),
      makeProfile("bot-owned-idle-with-task", "Claudette"),
      makeProfile("bot-owned-offline", "OfflineBot", runningStatus),
      makeProfile("bot-owned-inactive", "PausedBot", runningStatus),
      makeProfile("bot-owned-status-only", "StaleReplicaBot", runningStatus),
      makeProfile("bot-stranger", "StrangerBot", runningStatus),
    ])
    const botRuntimeById = new Map<string, OwnedBotRuntimeEntry>([
      makeBotEntry("bot-owned-working", "working", [
        makeTask({ id: "t1", purpose: "Task A", status: "working" }),
        makeTask({ id: "t2", purpose: "Task Idle", status: "idle" }),
      ]),
      makeBotEntry("bot-owned-idle-with-task", "idle", [makeTask({ id: "t3", purpose: "Review PR diff", status: "working" })]),
      makeBotEntry("bot-owned-offline", "offline", [
        makeTask({ id: "t-stale-offline", purpose: "Leftover clone on offline bot", status: "working" }),
      ]),
      makeBotEntry("bot-owned-inactive", "working"),
      makeBotEntry("bot-owned-status-only", "idle"),
      ["bot-stranger", { botId: "bot-stranger", machineId: "m-2", online: true, state: "working", clones: [makeTask({ id: "t-stranger", purpose: "Should never count", status: "working" })] }],
    ])

    const snap = buildActiveSessionsSnapshot({ ownedBots, profilesByUserId: profiles, botRuntimeById })

    // Strictly running-only: bot-owned-working (1 main + 1 working task = 2; idle t2 excluded) + bot-owned-idle-with-task (1) = 3
    expect(snap.total).toBe(3)
    expect(snap.tier).toBe("warm")
    expect(snap.botGroups.map((g) => g.botId)).toEqual(["bot-owned-working", "bot-owned-idle-with-task"])
    expect(snap.botGroups[0]?.isWorking).toBe(true)
    expect(snap.botGroups[0]?.tasks.map((t) => t.id)).toEqual(["t1"])
    expect(snap.botGroups[1]?.isWorking).toBe(false)
    expect(snap.botGroups[1]?.tasks.map((t) => t.id)).toEqual(["t3"])
  })

  it("excludes idle clones and idle-clone-only bots from both total and botGroups so Combo count always matches Live rows", () => {
    const idleOnlySnap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-maia", isActive: true, runtime: "claude" }],
      profilesByUserId: new Map([makeProfile("bot-maia", "Maia")]),
      botRuntimeById: new Map([makeBotEntry("bot-maia", "idle", [
        makeTask({ id: "idle-only", purpose: "Standby watcher", status: "idle", workingSince: null }),
      ])]),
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
        makeProfile("bot-maia", "Maia"),
        makeProfile("bot-zoe", "Zoe"),
        makeProfile("bot-alli", "Alli"),
      ]),
      botRuntimeById: new Map([
        makeBotEntry("bot-maia", "idle", [
          makeTask({
            id: "c-maia-1",
            purpose: "Draft release notes",
            status: "idle",
            createdAt: "2026-12-15T12:05:00.000Z",
            workingSince: null,
          }),
        ]),
        makeBotEntry("bot-zoe", "idle", [
          makeTask({
            id: "c-zoe-2",
            purpose: "Queued audit B",
            status: "idle",
            createdAt: "2026-12-15T12:10:00.000Z",
            workingSince: null,
          }),
          makeTask({
            id: "c-zoe-1",
            purpose: "Queued audit A",
            status: "idle",
            createdAt: "2026-12-15T12:01:00.000Z",
            workingSince: null,
          }),
        ]),
        makeBotEntry("bot-alli", "working", [
          makeTask({
            id: "c-idle-late",
            purpose: "Standby late",
            status: "idle",
            createdAt: "2026-12-15T12:20:00.000Z",
            workingSince: "2026-12-15T11:00:00.000Z",
          }),
          makeTask({
            id: "c-work-b",
            purpose: "Working B",
            status: "working",
            createdAt: "2026-12-15T12:12:00.000Z",
            workingSince: "2026-12-15T12:15:00.000Z",
          }),
          makeTask({
            id: "c-idle-early",
            purpose: "Standby early",
            status: "idle",
            createdAt: "2026-12-15T12:02:00.000Z",
            workingSince: null,
          }),
          makeTask({
            id: "c-work-a",
            purpose: "Working A",
            status: "working",
            createdAt: "2026-12-15T12:08:00.000Z",
            workingSince: null,
          }),
        ]),
      ]),
    })

    // Strictly running-only: Alli main (+1) + c-work-a (+1) + c-work-b (+1) = 3; idle bots & idle clones excluded
    expect(mixedSnap.total).toBe(3)
    expect(mixedSnap.botGroups.map((g) => g.botId)).toEqual(["bot-alli"])
    expect(mixedSnap.botGroups[0]?.tasks.map((t) => t.id)).toEqual(["c-work-a", "c-work-b"])
    const liveRowCount = mixedSnap.botGroups.reduce((sum, g) => sum + Number(g.isWorking) + g.tasks.length, 0)
    expect(liveRowCount).toBe(mixedSnap.total)
  })

  it("excludes offline bots with leftover working clones so total stays 0", () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-offline", isActive: true }],
      profilesByUserId: new Map([makeProfile("bot-offline", "OfflineBot")]),
      botRuntimeById: new Map([makeBotEntry("bot-offline", "offline", [
        makeTask({ id: "t-stale", purpose: "Stale task", status: "working" }),
      ])]),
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
        snapshot={makeSnapshot({ total: 0, botGroups: [] })}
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
    expect(valueEl().className).toContain("text-foreground/75")

    const stages: Array<{
      total: number
      tier?: string
      band?: string
      energized?: boolean
      ascent?: string
      sparks: number
      label?: string
      valueClass?: string
    }> = [
      { total: 2, tier: "warm", band: "calm", energized: false, sparks: 0 },
      { total: 4, tier: "charged", band: "charged", energized: false, sparks: 1, valueClass: "text-primary" },
      { total: 6, tier: "charged", energized: true, sparks: 2 },
      { total: 8, tier: "charged", energized: true, sparks: 3 },
      { total: 9, tier: "astral", band: "ignition", energized: false, ascent: "0.00", sparks: 4 },
      { total: 12, band: "solar", ascent: "0.27", sparks: 6 },
      { total: 15, band: "surge", ascent: "0.55", sparks: 8 },
      { total: 18, tier: "astral", band: "supercharge", ascent: "0.82", sparks: 11 },
      { total: 20, tier: "liftoff", band: "liftoff", ascent: "1.00", sparks: 14 },
      { total: 105, tier: "liftoff", ascent: "1.00", sparks: 14, label: "99+ running" },
    ]
    for (const s of stages) {
      rerender(<ActiveSessionsRailCounterView snapshot={makeSnapshot({ total: s.total })} />)
      if (s.tier) expect(trigger()).toHaveAttribute("data-heat-tier", s.tier)
      if (s.band) expect(trigger()).toHaveAttribute("data-combo-band", s.band)
      if (s.label) expect(trigger()).toHaveAttribute("aria-label", s.label)
      if (s.valueClass) expect(valueEl().className).toContain(s.valueClass)
      if (s.energized === true) expect(matrix()).toHaveAttribute("data-energized", "true")
      if (s.energized === false) expect(matrix()).not.toHaveAttribute("data-energized")
      if (s.ascent) expect(matrix()).toHaveAttribute("data-ascent", s.ascent)
      expect(matrix().querySelectorAll("circle[data-dot-spark]")).toHaveLength(s.sparks)
    }
  })

  it("opens on desktop hover, renders collapsible Bot task groups without a header, omits clone wording, and has zero links", async () => {
    const snap = makeSnapshot()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={snap} />,
    )

    const trigger = getByTestId(tid.serverRailActiveSessions)
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()

    fireEvent.pointerEnter(trigger.parentElement!)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsPopover)).toHaveTextContent("Alli")
    })

    const popover = getByTestId(tid.serverRailActiveSessionsPopover)
    expect(popover.querySelector('[data-slot="active-sessions-popover-header"]')).toBeNull()
    expect(popover.querySelector('[data-slot="active-sessions-section-heading"]')).toBeNull()
    expect(popover.querySelectorAll('[data-slot="active-sessions-section-count"]')).toHaveLength(0)
    const liveHeader = popover.querySelector<HTMLElement>('[data-slot="active-sessions-live-header"]')!
    expect(liveHeader.className).not.toContain("border-dashed")
    expect(liveHeader.className).not.toContain("border-b")
    expect(liveHeader.textContent?.trim()).toBe("Live")
    expect(liveHeader.querySelector('[data-slot="active-sessions-live-heading"]')?.className).toContain("font-brand")
    expect(popover.className).toContain("w-80")
    expect(popover).toHaveTextContent("Alli")
    expect(popover).toHaveTextContent("2 tasks")
    expect(popover).toHaveTextContent("Build ServerRail active sessions counter")
    expect(popover).not.toHaveTextContent("Workbench")
    expect(popover.textContent?.toLowerCase()).not.toContain("clone")
    expect(popover.textContent?.toLowerCase()).not.toContain("agent")
    expect(popover.querySelector('[data-slot="bot-working-badge"]')).toBeNull()
    expect(popover.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("2 tasks")
    expect(popover.querySelector('[data-slot="dm-bot-tasks-folder"]')).not.toBeNull()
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
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} />,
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

    // Clicking Bot row fires callback and auto-closes the pinned desktop panel
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-alli")))
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-alli")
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
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} />,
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
  })

  it("swallows mobile outside touch and pointer press-to-click sequences like Inbox while preserving trigger toggle, inner navigation, and subsequent outside taps", async () => {
    mocks.useRealPopover = true
    mocks.isMobile = true
    mocks.hoverCapable = false
    const onOutsideClick = vi.fn()
    const onOpenBot = vi.fn()
    const { getByRole, getByTestId } = render(
      <div>
        <button type="button" onClick={onOutsideClick}>External channel</button>
        <ActiveSessionsRailCounterView snapshot={makeSnapshot()} onOpenBot={onOpenBot} />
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

    // 4. Tapping Bot row inside the popover still navigates and closes cleanly
    fireEvent.click(trigger)
    const botRow = await screen.findByTestId(tid.serverRailActiveSessionsBotRow("bot-alli"))
    fireEvent.click(botRow)
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-alli")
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
    channelsStore.setState(() => new Map())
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
    vi.restoreAllMocks()
  })

  it("suppresses partial cold-boot count until bot.runtime_snapshot arrives, reveals exact total with 0 /api/work/threads boot fetches, and preserves count across transient WS disconnect", async () => {
    const client = makeBotClient([{ id: "bot-owned" }])
    mocks.profiles.set("bot-owned", { id: "bot-owned", name: "Alli", presence: "online" })

    // Partial incremental update before initial snapshot must NOT flash a partial count on cold boot
    mocks.registry!.runtime.ws.actions.applyBotRuntimeUpdate([makeBotEntry("bot-owned", "working")[1]])

    const { queryByTestId, getByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter /></QueryClientProvider>,
    )
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()

    // Atomic snapshot arrives: +1 main + 1 clone = 2 with 0 extra fetches
    await act(async () => {
      mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
        makeBotEntry("bot-owned", "working", [makeTask({ id: "c-live", purpose: "Live clone update", status: "working" })])[1],
      ])
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "2 running")
    expect(mocks.apiFetchSpy).not.toHaveBeenCalled()

    // Transient WS disconnect preserves last-known count; reconnect snapshot replaces cleanly
    await act(async () => {
      mocks.registry!.runtime.ws.actions.markAccessConnected()
      mocks.registry!.runtime.ws.actions.markAccessDisconnected()
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "2 running")
    await act(async () => {
      mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([makeBotEntry("bot-owned", "working")[1]])
    })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
  })

  it("reveals settled fallback count after 1500ms timeout when WS bot.runtime_snapshot is slow or offline", () => {
    vi.useFakeTimers()
    const client = makeBotClient([{ id: "bot-fallback" }])
    mocks.profiles.set("bot-fallback", { id: "bot-fallback", name: "Alli", presence: "online" })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeUpdate([makeBotEntry("bot-fallback", "working")[1]])
    const { queryByTestId, getByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter /></QueryClientProvider>,
    )
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    act(() => { vi.advanceTimersByTime(ACTIVE_SESSIONS_HYDRATION_FALLBACK_MS - 100) })
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    act(() => { vi.advanceTimersByTime(100) })
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "1 running")
  })

  it("stays hidden in preview navigation mode", () => {
    const client = makeBotClient([{ id: "bot-owned" }])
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

  it("navigates to cached or created Bot DM when live popover rows are clicked", async () => {
    const client = makeBotClient([{ id: "bot-cached" }, { id: "bot-new" }])
    mocks.cachedDmIds.set("bot-cached", "dm-cached-1")
    mocks.profiles.set("bot-cached", { id: "bot-cached", name: "Alli", presence: "online" })
    mocks.profiles.set("bot-new", { id: "bot-new", name: "Claudette", presence: "online" })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
      makeBotEntry("bot-cached", "working")[1],
      makeBotEntry("bot-new", "working")[1],
    ])
    mocks.createDm.mockResolvedValue({ conversation: { id: "dm-created-2" } })

    const { getByTestId } = render(
      <QueryClientProvider client={client}>
        <ActiveSessionsRailCounter />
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
  })

  it("resolves line-2 bot and parallel task runtime icons + compact model names, aligns right-edge toggle axis, and unifies DmSidebarBotTasksFolder", async () => {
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
    })

    const byBotId = new Map(snap.botGroups.map((g) => [g.botId, g]))
    expect(byBotId.get("bot-observed")).toMatchObject({ modelProvider: "agy", modelLabel: "Gemini Neon (High)" })
    expect(byBotId.get("bot-stale")).toMatchObject({ modelProvider: "codex-cli", modelLabel: "gpt-5.4" })
    expect(byBotId.get("bot-preview")).toMatchObject({ modelProvider: "cursor", modelLabel: "Cursor" })
    expect(byBotId.get("bot-unknown")).toMatchObject({ modelProvider: null, modelLabel: "unknown-runtime" })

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
    expect(botToggleBtn.className).toContain("alook-icon-touch")
    expect(botToggleBtn.className).not.toContain("max-sm:after:-inset-2")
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
    })

    const { getByTestId, queryByTestId } = render(<ActiveSessionsRailCounterView snapshot={snap} initialOpen />)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotRow("bot-parent-agy"))).toBeInTheDocument()
    })

    const rowFor = (taskId: string) => getByTestId(tid.serverRailActiveSessionsBotTasksRow(taskId))
    const iconFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-model-icon"]')
    const metaFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-meta"]')
    const labelFor = (taskId: string) => rowFor(taskId).querySelector('[data-slot="dm-bot-task-model-label"]')

    // a) agy parent + claude working task -> Claude logo + stripped sonnet-4-5 + raw title; idle clone excluded from Live
    expect(iconFor("t-claude-work")).toHaveAttribute("data-provider", "claude")
    expect(labelFor("t-claude-work")).toHaveTextContent("sonnet-4-5")
    expect(metaFor("t-claude-work")).toHaveAttribute("title", "claude-sonnet-4-5-20250929")
    expect(queryByTestId(tid.serverRailActiveSessionsBotTasksRow("t-claude-idle"))).toBeNull()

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

  it("omits idle clones and idle-clone-only bots from Live popover while keeping idle-main + working-clone bots visible", async () => {
    const snap = buildActiveSessionsSnapshot({
      ownedBots: [
        { id: "bot-alli", isActive: true, runtime: "claude", modelName: "claude-opus-4-6" },
        { id: "bot-claudette", isActive: true, runtime: "agy", modelName: "gemini-4-neon" },
        { id: "bot-maia", isActive: true, runtime: "claude", modelName: "claude-sonnet-4-6" },
      ],
      profilesByUserId: new Map([
        ["bot-alli", { id: "bot-alli", name: "Alli", presence: "online" }],
        ["bot-claudette", { id: "bot-claudette", name: "Claudette", presence: "online" }],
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
        ["bot-claudette", {
          botId: "bot-claudette",
          machineId: "m-1",
          online: true,
          state: "idle",
          clones: [
            makeTask({ id: "t-claudette-work", purpose: "Review PR", status: "working", createdAt: "2026-12-15T12:06:00.000Z" }),
            makeTask({
              id: "t-claudette-idle",
              purpose: "Old sidechat",
              status: "idle",
              createdAt: "2026-12-15T12:01:00.000Z",
              workingSince: null,
            }),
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
    })

    const onOpenBot = vi.fn()
    const { getByTestId, queryByTestId } = render(
      <ActiveSessionsRailCounterView snapshot={snap} initialOpen onOpenBot={onOpenBot} />,
    )

    // Strictly running-only: Alli main (1) + t-work (1) + Claudette t-claudette-work (1) = 3
    expect(getByTestId(tid.serverRailActiveSessions)).toHaveAttribute("aria-label", "3 running")
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotGroup("bot-alli"))).toBeInTheDocument()
    })

    // Alli shows only its 1 working task; idle t-idle is excluded from Live
    const alliGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-alli"))
    expect(alliGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("1 task")
    const alliRows = getByTestId(tid.serverRailActiveSessionsBotTasksFolder("bot-alli")).querySelectorAll('[data-slot="dm-bot-tasks-row"]')
    expect([...alliRows].map((el) => el.getAttribute("data-testid"))).toEqual([
      tid.serverRailActiveSessionsBotTasksRow("t-work"),
    ])
    expect(queryByTestId(tid.serverRailActiveSessionsBotTasksRow("t-idle"))).toBeNull()

    // Idle main bot with a working clone (Claudette) shows Home icon + 1 working task only; idle-only bot Maia is omitted
    const claudetteGroup = getByTestId(tid.serverRailActiveSessionsBotGroup("bot-claudette"))
    expect(claudetteGroup.querySelector('[data-slot="active-sessions-bot-idle-icon"]')).not.toBeNull()
    expect(claudetteGroup.querySelector('[data-slot="active-sessions-bot-task-count"]')).toHaveTextContent("1 task")
    expect(queryByTestId(tid.serverRailActiveSessionsBotTasksRow("t-claudette-idle"))).toBeNull()
    expect(queryByTestId(tid.serverRailActiveSessionsBotGroup("bot-maia"))).toBeNull()
    fireEvent.click(getByTestId(tid.serverRailActiveSessionsBotRow("bot-claudette")))
    expect(onOpenBot).toHaveBeenCalledExactlyOnceWith("bot-claudette")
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
        makeProfile("bot-cecilia", "Cecilia"),
        makeProfile("bot-claudette", "Claudette"),
        makeProfile("bot-austina", "Austina"),
        makeProfile("bot-minimal", "Minimal"),
      ]),
      botRuntimeById: new Map([
        makeBotEntry("bot-cecilia", "working", [
          makeTask({
            id: "t-same-dated",
            purpose: "Same model with snapshot date",
            status: "working",
            backend: "claude",
            model: "claude-sonnet-4-5-20250929",
          }),
          makeTask({
            id: "t-same-inherited",
            purpose: "Inherited parent model",
            status: "working",
            model: null,
          }),
          makeTask({
            id: "t-diff-model",
            purpose: "Different model same provider",
            status: "working",
            backend: "claude",
            model: "claude-opus-4-6",
          }),
          makeTask({
            id: "t-diff-provider",
            purpose: "Different provider override",
            status: "working",
            backend: "codex-cli",
            model: "gpt-5.4",
          }),
        ]),
        makeBotEntry("bot-claudette", "idle", [
          makeTask({
            id: "t-claudette-1",
            purpose: "Working task on idle main bot",
            status: "working",
            backend: "agy",
            model: "gemini-4-neon",
          }),
        ]),
        makeBotEntry("bot-austina", "working"),
        makeBotEntry("bot-minimal", "working"),
      ]),
    })

    const { getByTestId } = render(<ActiveSessionsRailCounterView snapshot={snap} initialOpen />)
    await waitFor(() => {
      expect(getByTestId(tid.serverRailActiveSessionsBotGroup("bot-cecilia"))).toBeInTheDocument()
    })

    const popover = getByTestId(tid.serverRailActiveSessionsPopover)
    expect(popover.querySelector('[data-slot="active-sessions-bot-working-ring"]')).toBeNull()

    const assertBotStatus = (botId: string, expected: "working" | "idle") => {
      const group = getByTestId(tid.serverRailActiveSessionsBotGroup(botId))
      expect(group.querySelector('[data-slot="active-sessions-bot-avatar"] [data-presence="online"]')).not.toBeNull()
      const meta = group.querySelector('[data-slot="active-sessions-bot-meta"]')!
      const status = meta.querySelector('[data-slot="active-sessions-bot-status"]')!
      expect(status).toHaveAttribute("data-status", expected)
      expect(status).toHaveAttribute("aria-hidden", "true")
      expect(Boolean(status.querySelector('[data-slot="dm-bot-task-spinner"]'))).toBe(expected === "working")
      expect(Boolean(status.querySelector('[data-slot="active-sessions-bot-idle-icon"]'))).toBe(expected === "idle")
      expect(meta.querySelector(".sr-only")).toHaveTextContent(expected === "working" ? "Working" : "Idle")
      return { group, meta }
    }

    const { group: ceciliaGroup } = assertBotStatus("bot-cecilia", "working")
    assertBotStatus("bot-claudette", "idle")

    // Working solo bot (Austina): online dot, line-2 spinner, py-1.5 spacing, semibold name
    const { group: austinaGroup } = assertBotStatus("bot-austina", "working")
    const austinaRow = austinaGroup.querySelector('[data-slot="active-sessions-bot-row"]')!
    expect(austinaRow.className).toContain("py-1.5")
    expect(austinaRow.querySelector(".truncate")?.className).toContain("font-semibold")

    // Working solo bot with no model metadata still shows line-2 working spinner without empty meta wrapper
    const { meta: minimalMeta } = assertBotStatus("bot-minimal", "working")
    expect(minimalMeta.querySelector('[data-slot="active-sessions-model-icon"]')).toBeNull()
    expect(minimalMeta.querySelector('[data-slot="active-sessions-bot-model"]')).toBeNull()
    expect(minimalMeta.querySelector('[data-slot="active-sessions-bot-task-count"]')).toBeNull()

    // Expanded vs collapsed bot row spacing (pt-1.5 pb-1 when expanded, py-1.5 when collapsed)
    const ceciliaRow = ceciliaGroup.querySelector('[data-slot="active-sessions-bot-row"]')!
    expect(ceciliaRow.className).toContain("pt-1.5 pb-1")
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
    expect(ceciliaRow.className).toContain("py-1.5")
    expect(ceciliaGroup.querySelector('[data-slot="dm-bot-tasks-list"]')).toBeNull()
  })

  it("navigates directly to /c/me/<id> on navigable live sidechat click and keeps offline c_<16hex> rows non-clickable", async () => {
    const client = makeBotClient([{ id: "bot-nav" }])
    mocks.profiles.set("bot-nav", { id: "bot-nav", name: "Alli", presence: "online" })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
      makeBotEntry("bot-nav", "working", [
        makeTask({ id: "ch-sidechat-42", purpose: "Navigable sidechat", status: "working" }),
        makeTask({ id: "c_0123456789abcdef", purpose: "Offline task", status: "working" }),
      ])[1],
    ])
    const { getByTestId, queryByTestId } = render(<QueryClientProvider client={client}><ActiveSessionsRailCounter /></QueryClientProvider>)
    fireEvent.click(getByTestId(tid.serverRailActiveSessions))
    const navRow = await screen.findByTestId(tid.serverRailActiveSessionsBotTasksRow("ch-sidechat-42"))
    expect(navRow.tagName).toBe("BUTTON")
    expect(getByTestId(tid.serverRailActiveSessionsBotTasksRow("c_0123456789abcdef")).tagName).toBe("DIV")
    fireEvent.click(navRow)
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/ch-sidechat-42")
    expect(queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
  })

  it("overrides stale New chat clone purpose with canonical channel name, updates live on channel rename, and keeps synthetic c_<16hex> purpose raw", async () => {
    const syntheticId = "c_abcdef0123456789"
    const unitSnap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-title" }],
      profilesByUserId: new Map([["bot-title", { id: "bot-title", name: "Claudette", presence: "online" }]]),
      botRuntimeById: new Map([
        makeBotEntry("bot-title", "working", [
          makeTask({ id: "ch-titled-1", purpose: "New chat", status: "working" }),
          makeTask({ id: "ch-default-2", purpose: "sidechat", status: "working" }),
          makeTask({ id: syntheticId, purpose: "New chat", status: "working" }),
        ]),
      ]),
      channelsById: new Map([
        ["ch-titled-1", { name: "Audit WS sidechat titles" }],
        ["ch-default-2", { name: "New chat" }],
        [syntheticId, { name: "Should not override synthetic" }],
      ]),
    })
    expect(unitSnap.botGroups[0]?.tasks.map((t) => [t.id, t.purpose])).toEqual([
      ["c_abcdef0123456789", "New chat"],
      ["ch-default-2", "New chat"],
      ["ch-titled-1", "Audit WS sidechat titles"],
    ])

    const client = makeBotClient([{ id: "bot-live-title" }])
    mocks.profiles.set("bot-live-title", { id: "bot-live-title", name: "Claudette", presence: "online" })
    channelsStore.setState(() => new Map([["ch-live-1", { id: "ch-live-1", name: "Initial Real Title" }]]))
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
      makeBotEntry("bot-live-title", "working", [
        makeTask({ id: "ch-live-1", purpose: "New chat", status: "working" }),
        makeTask({ id: syntheticId, purpose: "Local synthetic work", status: "working" }),
      ])[1],
    ])
    const { getByTestId } = render(<QueryClientProvider client={client}><ActiveSessionsRailCounter /></QueryClientProvider>)
    fireEvent.click(getByTestId(tid.serverRailActiveSessions))
    const boundRow = await screen.findByTestId(tid.serverRailActiveSessionsBotTasksRow("ch-live-1"))
    expect(boundRow).toHaveTextContent("Initial Real Title")
    expect(boundRow).not.toHaveTextContent("New chat")
    expect(getByTestId(tid.serverRailActiveSessionsBotTasksRow(syntheticId))).toHaveTextContent("Local synthetic work")

    act(() => {
      channelsStore.setState(() => new Map([["ch-live-1", { id: "ch-live-1", name: "Renamed Live Title" }]]))
    })
    expect(getByTestId(tid.serverRailActiveSessionsBotTasksRow("ch-live-1"))).toHaveTextContent("Renamed Live Title")
  })

  it("filters revoked sidechats from Combo snapshot and live badge count while keeping synthetic clones intact", async () => {
    const syntheticId = "c_0123456789abcdef"
    const scopes = new Map([
      ["ch-deleted-sidechat", { revoked: true }],
      [syntheticId, { revoked: true }],
    ])
    const unitSnap = buildActiveSessionsSnapshot({
      ownedBots: [{ id: "bot-filter" }],
      profilesByUserId: new Map([["bot-filter", { id: "bot-filter", name: "Claudette", presence: "online" }]]),
      botRuntimeById: new Map([
        makeBotEntry("bot-filter", "idle", [
          makeTask({ id: "ch-deleted-sidechat", purpose: "Deleted sidechat", status: "working" }),
          makeTask({ id: "ch-live-sidechat", purpose: "Live sidechat", status: "working" }),
          makeTask({ id: syntheticId, purpose: "Synthetic task", status: "working" }),
        ]),
      ]),
      channelAccessScopes: scopes,
    })
    expect(unitSnap.total).toBe(2)
    expect(unitSnap.botGroups[0]?.tasks.map((t) => t.id)).toEqual([syntheticId, "ch-live-sidechat"])

    const client = makeBotClient([{ id: "bot-live-revoke" }])
    mocks.profiles.set("bot-live-revoke", { id: "bot-live-revoke", name: "Claudette", presence: "online" })
    mocks.registry!.runtime.ws.actions.applyBotRuntimeSnapshot([
      makeBotEntry("bot-live-revoke", "idle", [
        makeTask({ id: "ch-to-delete", purpose: "Delete me", status: "working" }),
      ])[1],
    ])
    const { queryByTestId, getByTestId } = render(
      <QueryClientProvider client={client}><ActiveSessionsRailCounter /></QueryClientProvider>,
    )
    expect(getByTestId(tid.serverRailActiveSessions)).toBeInTheDocument()

    act(() => {
      mocks.registry!.runtime.ws.actions.revokeChannelAccess(null, "ch-to-delete")
    })
    expect(queryByTestId(tid.serverRailActiveSessions)).toBeNull()
  })

  it("P1-4: clears stale desktop anchor rect on hover-leave/close and refreshes on externalOpen and pinned resize", () => {
    vi.useFakeTimers()
    const addResizeSpy = vi.spyOn(window, "addEventListener")
    const removeResizeSpy = vi.spyOn(window, "removeEventListener")
    const countResize = (spy: typeof addResizeSpy) =>
      spy.mock.calls.filter(([type]) => String(type) === "resize").length
    let currentTop = 600
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(12, currentTop, 44, 44),
    )

    const renderMeter = (props?: { closeSignal?: number; externalOpen?: boolean }) => (
      <RailMeterPopover
        total={2}
        closeSignal={props?.closeSignal}
        externalOpen={props?.externalOpen}
        onPreload={() => {}}
        popoverTestId="rail-anchor-popover"
        popoverSlot="rail-anchor-popover"
        desktopWidthClass="w-80"
        renderTrigger={() => <button type="button" data-testid="rail-anchor-trigger">2</button>}
        renderBody={() => <div>body</div>}
      />
    )
    const { getByTestId, rerender, unmount } = render(renderMeter())
    try {
      // Closed initially: 0 idle resize listeners attached
      expect(countResize(addResizeSpy)).toBe(0)

      // 1. Hover enter -> open -> hover leave closes popover and clears cached rect
      const trigger = getByTestId("rail-anchor-trigger")
      fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "mouse" })
      expect(mocks.popoverOpen).toBe(true)
      expect(mocks.popoverAnchor?.getBoundingClientRect().top).toBe(600)
      fireEvent.pointerLeave(trigger.parentElement!, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(150) })
      expect(mocks.popoverOpen).toBe(false)
      expect(countResize(removeResizeSpy)).toBe(countResize(addResizeSpy))

      // 2. Trigger rect moves while closed -> keyboard reopen refreshes rect (never stale 600)
      currentTop = 420
      act(() => { mocks.popoverOnOpenChange?.(true, { reason: "trigger-press" }) })
      expect(mocks.popoverOpen).toBe(true)
      expect(mocks.popoverAnchor?.getBoundingClientRect().top).toBe(420)

      // 3. Pinned desktop popover open -> window resize refreshes rect AND updates anchor identity
      const anchorBeforeResize = mocks.popoverAnchor
      currentTop = 260
      act(() => { window.dispatchEvent(new Event("resize")) })
      expect(mocks.popoverAnchor).not.toBe(anchorBeforeResize)
      expect(mocks.popoverAnchor?.getBoundingClientRect().top).toBe(260)

      // 4. Close via closeSignal, move trigger, reopen via externalOpen -> reads fresh rect
      rerender(renderMeter({ closeSignal: 1, externalOpen: false }))
      expect(mocks.popoverOpen).toBe(false)
      currentTop = 180
      rerender(renderMeter({ closeSignal: 1, externalOpen: true }))
      expect(mocks.popoverOpen).toBe(true)
      expect(mocks.popoverAnchor?.getBoundingClientRect().top).toBe(180)
    } finally {
      unmount()
      rectSpy.mockRestore()
      addResizeSpy.mockRestore()
      removeResizeSpy.mockRestore()
    }
  })
})
