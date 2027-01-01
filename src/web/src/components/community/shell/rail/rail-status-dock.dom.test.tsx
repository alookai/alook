import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { PopoverLayerProvider } from "@/components/ui/popover"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { BotTask } from "@/lib/community/models/bot-task"
import {
  EMPTY_ACTIVE_SESSIONS_SNAPSHOT,
  type ActiveSessionsSnapshot,
} from "@/lib/community/rail/active-sessions-model"
import {
  RAIL_DOCK_TID,
  setRailDockPreference,
  syncRailDockPreferenceFromStorage,
} from "@/lib/community/rail/rail-dock-preference"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"

const mockActiveSessions = vi.hoisted(() => ({
  snapshot: {
    total: 3,
    tier: "charged",
    botGroups: [
      {
        botId: "b1",
        name: "Alli",
        avatar: "avatar:beam:Alli",
        isWorking: true,
        modelProvider: "agy",
        modelLabel: "gemini-4-neon",
        tasks: [],
      },
    ],
  } as ActiveSessionsSnapshot,
  enabledCalls: [] as boolean[],
}))

const mockBotTasks = vi.hoisted(() => ({
  tasks: [] as BotTask[],
  enabledCalls: [] as boolean[],
}))

const mockMobile = vi.hoisted(() => ({ isMobile: false, hoverCapable: true }))

vi.mock("@/hooks/community/use-active-sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-active-sessions")>()
  return {
    ...actual,
    useActiveSessions: (opts: { enabled?: boolean }) => {
      mockActiveSessions.enabledCalls.push(Boolean(opts.enabled))
      return opts.enabled ? mockActiveSessions.snapshot : EMPTY_ACTIVE_SESSIONS_SNAPSHOT
    },
  }
})

vi.mock("@/hooks/community/use-bot-tasks", () => ({
  useBotTasks: (opts?: { enabled?: boolean }) => {
    mockBotTasks.enabledCalls.push(Boolean(opts?.enabled))
    return { tasks: opts?.enabled ? mockBotTasks.tasks : [] }
  },
}))

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockMobile.isMobile,
  useBreakpoint: () => (mockMobile.isMobile ? "mobile" : "desktop"),
}))

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mockMobile.hoverCapable,
}))

import { RailLowerMenu, RailLowerMenuView, RailStatusDock, RailStatusDockView } from "./rail-status-dock"
import { ServerRail } from "./server-rail"
import {
  TasksRailGlyph,
  TasksRailTriggerView,
  resolveTasksRailGlyphState,
} from "./tasks-rail-trigger"
import taskStyles from "@/components/community/tasks/message-task-pill.module.css"

function makeTask(overrides: Partial<BotTask> = {}): BotTask {
  return {
    id: overrides.id ?? "t1",
    messageId: overrides.messageId ?? "m1",
    channelId: "ch1",
    channelName: "gus-uiux",
    serverId: "srv1",
    serverName: "Alook",
    messageSeq: 12,
    title: overrides.title ?? "Split rail dock",
    status: overrides.status ?? "running",
    latestNote: overrides.latestNote ?? "Working on layout",
    blockedBy: overrides.blockedBy,
    createdAt: "2026-12-24T08:00:00.000Z",
    updatedAt: "2026-12-24T08:05:00.000Z",
    participants: [
      {
        botId: "b1",
        botName: "Alli",
        status: overrides.status ?? "running",
        createdAt: "2026-12-24T08:00:00.000Z",
        updatedAt: "2026-12-24T08:05:00.000Z",
      },
    ],
  }
}

const LIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 4,
  tier: "charged",
  botGroups: [
    {
      botId: "b1",
      name: "Alli",
      avatar: "avatar:beam:Alli",
      isWorking: true,
      modelProvider: "agy",
      modelLabel: "gemini-4-neon",
      tasks: [],
    },
  ],
}

const BLOCKED_BY_YOU_TASK = makeTask({
  id: "t-you",
  messageId: "m-you",
  status: "blocked",
  blockedBy: [{ id: "viewer-1", name: "Gus" }],
})

const BLOCKED_OTHER_TASK = makeTask({
  id: "t-other",
  messageId: "m-other",
  status: "blocked",
  blockedBy: [{ id: "u-other", name: "Jordan" }],
})

const RUNNING_TASK = makeTask({
  id: "t-run",
  messageId: "m-run",
  status: "running",
})

const DONE_TASK = makeTask({
  id: "t-done",
  messageId: "m-done",
  status: "done",
})

function wrapWithProviders(children: ReactNode, userId = "viewer-1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, userId)
  registerCommunityDbRegistry(registry)
  return {
    registry,
    element: (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <CurrentUserProvider initialUser={{ id: userId, email: "gus@example.com" }}>
            <TooltipProvider>{children}</TooltipProvider>
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>
    ),
  }
}

beforeEach(() => {
  window.localStorage.clear()
  syncRailDockPreferenceFromStorage(null, null)
  resetAnalyticsFoundationForTests()
  mockActiveSessions.enabledCalls = []
  mockBotTasks.enabledCalls = []
  mockBotTasks.tasks = [BLOCKED_BY_YOU_TASK, RUNNING_TASK]
  mockMobile.isMobile = false
  mockMobile.hoverCapable = true
  document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
})

afterEach(() => {
  window.localStorage.clear()
  syncRailDockPreferenceFromStorage(null, null)
  resetAnalyticsFoundationForTests()
  document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
  vi.restoreAllMocks()
})

describe("TasksRailGlyph & TasksRailTriggerView", () => {
  it("renders all 4 clean 7x7 LED matrix states with 49 persistent cells, zero ghost dots, and updated priority", () => {
    const view = render(<TasksRailGlyph state="running" />)
    const svg = view.container.querySelector<SVGSVGElement>('[data-slot="rail-tasks-glyph"]')!
    const initialCells = [...svg.querySelectorAll<SVGGElement>("[data-glyph-cell]")]
    expect(initialCells).toHaveLength(49)
    expect(svg.querySelectorAll("[data-glyph-ghost]")).toHaveLength(0)
    expect(svg.getAttribute("width")).toBe("22")
    expect(svg.getAttribute("height")).toBe("22")
    expect(svg.getAttribute("data-tasks-state")).toBe("running")
    expect(svg.getAttribute("data-transition-seq")).toBeNull()
    expect(svg.querySelector('[data-glyph-morph="true"]')).toBeNull()
    expect(svg.querySelectorAll('[data-glyph-dot="primary"]')).toHaveLength(19)
    expect(svg.querySelectorAll('[data-glyph-halo="running"]')).toHaveLength(28)
    expect(svg.querySelectorAll('[data-glyph-wave="true"]')).toHaveLength(28)
    // Running ticker animates 4 mask sweep rects (not 56 individual <circle> nodes) to bound Blink recalc
    // and omits invisible off-cell circles / unused radialGradient to keep rail recalc blast radius < 25%.
    const sweepBars = [...svg.querySelectorAll<SVGRectElement>("[data-glyph-sweep-bar]")]
    expect(sweepBars.map((bar) => bar.getAttribute("data-glyph-sweep-bar"))).toEqual(["0", "2", "4", "6"])
    expect(svg.querySelector("[data-glyph-cells-layer]")?.getAttribute("mask")).toMatch(/^url\(#.+\)$/)
    expect([...svg.querySelectorAll("defs stop")].map((s) => s.getAttribute("stop-color"))).toEqual([
      "var(--tb-mask-white, white)",
      "var(--tb-mask-white, white)",
      "var(--tb-mask-white, white)",
    ])
    expect(svg.querySelector("defs mask > rect")?.getAttribute("fill")).toBe("var(--tb-mask-white, white)")
    expect(svg.querySelectorAll('[data-glyph-dot="off"]')).toHaveLength(0)
    expect(svg.querySelectorAll('[data-glyph-halo="off"]')).toHaveLength(0)
    expect(svg.querySelector("radialGradient")).toBeNull()
    expect(svg.querySelector('[data-glyph-dot="primary"]')).toHaveAttribute("fill", "var(--status-online)")
    expect(svg.querySelector('[data-glyph-backlight="blocked-by-you"]')).toHaveAttribute("data-active", "false")

    // Wave runs exclusively on rows 0, 2, 4, 6 via 4 sweep bars with negative delays (no dead per-cell --wave-delay)
    const waveDelays = sweepBars.map((bar) => {
      const delay = Number.parseFloat(bar.style.getPropertyValue("--wave-delay"))
      expect(delay).toBeLessThanOrEqual(0)
      expect(delay).toBeGreaterThan(-7.5)
      return delay
    })
    const waveRows = new Set(
      [...svg.querySelectorAll<SVGCircleElement>('[data-glyph-wave="true"]')].map((circle) => {
        const cell = circle.closest<SVGGElement>("[data-glyph-cell]")!
        expect(cell.style.getPropertyValue("--wave-delay")).toBe("")
        return Math.floor(Number(cell.getAttribute("data-glyph-cell")) / 7)
      }),
    )
    expect(Math.min(...waveDelays)).toBeLessThan(-3.8)
    expect([...waveRows].sort()).toEqual([0, 2, 4, 6])

    // Transition running -> blocked-by-you: 49 persistent cells + full-grid 620ms phosphor fill (lit + flash === 49)
    view.rerender(<TasksRailGlyph state="blocked-by-you" />)
    expect(view.container.querySelector('[data-slot="rail-tasks-glyph"]')).toBe(svg)
    expect([...svg.querySelectorAll("[data-glyph-cell]")]).toEqual(initialCells)
    expect(svg.querySelectorAll("[data-glyph-ghost]")).toHaveLength(0)
    expect(svg.getAttribute("data-tasks-state")).toBe("blocked-by-you")
    expect(svg.getAttribute("data-transition-seq")).toBe("1")
    const morph1 = svg.querySelector('[data-glyph-morph="true"]')!
    expect(morph1).not.toBeNull()
    expect(morph1.querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(18)
    expect(morph1.querySelectorAll('circle[data-dot-phase="halo"]')).toHaveLength(18)
    expect(morph1.querySelectorAll('circle[data-dot-phase="flash"]')).toHaveLength(31)
    expect(morph1.querySelector('circle[data-dot-phase="halo"]')?.getAttribute("r")).toBe("1.81")
    expect(svg.querySelectorAll('[data-glyph-dot="primary"]')).toHaveLength(18)
    expect(svg.querySelectorAll('[data-glyph-halo="blocked-by-you"]')).toHaveLength(18)
    expect(svg.querySelector('[data-glyph-backlight="blocked-by-you"]')).toHaveAttribute("data-active", "true")
    expect(svg.querySelector('[data-glyph-dot="primary"]')).toHaveAttribute(
      "fill",
      "var(--tb-urgent-fill, var(--tb-dot-bg))",
    )

    // Transition blocked-by-you -> blocked: all 49 cells participate (27 lit+halo, 22 flash)
    view.rerender(<TasksRailGlyph state="blocked" />)
    expect(view.container.querySelector('[data-slot="rail-tasks-glyph"]')).toBe(svg)
    expect([...svg.querySelectorAll("[data-glyph-cell]")]).toEqual(initialCells)
    expect(svg.querySelectorAll("[data-glyph-ghost]")).toHaveLength(0)
    expect(svg.getAttribute("data-tasks-state")).toBe("blocked")
    expect(svg.getAttribute("data-transition-seq")).toBe("2")
    const morph2 = svg.querySelector('[data-glyph-morph="true"]')!
    expect(morph2.querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(27)
    expect(morph2.querySelectorAll('circle[data-dot-phase="halo"]')).toHaveLength(27)
    expect(morph2.querySelectorAll('circle[data-dot-phase="flash"]')).toHaveLength(22)
    expect(svg.querySelectorAll('[data-glyph-dot="primary"]')).toHaveLength(27)
    expect(svg.querySelectorAll('[data-glyph-halo="blocked-by-you"]')).toHaveLength(0)
    expect(svg.querySelector('[data-glyph-backlight="blocked-by-you"]')).toHaveAttribute("data-active", "false")
    expect(svg.querySelector('[data-glyph-dot="primary"]')).toHaveAttribute("fill", "var(--tb-amber)")

    // Transition blocked -> hold: all 49 cells participate (14 lit+halo, 35 flash)
    view.rerender(<TasksRailGlyph state="hold" />)
    expect(view.container.querySelector('[data-slot="rail-tasks-glyph"]')).toBe(svg)
    expect([...svg.querySelectorAll("[data-glyph-cell]")]).toEqual(initialCells)
    expect(svg.querySelectorAll("[data-glyph-ghost]")).toHaveLength(0)
    expect(svg.getAttribute("data-tasks-state")).toBe("hold")
    expect(svg.getAttribute("data-transition-seq")).toBe("3")
    const morph3 = svg.querySelector('[data-glyph-morph="true"]')!
    expect(morph3.querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(14)
    expect(morph3.querySelectorAll('circle[data-dot-phase="halo"]')).toHaveLength(14)
    expect(morph3.querySelectorAll('circle[data-dot-phase="flash"]')).toHaveLength(35)
    expect(svg.querySelectorAll('[data-glyph-dot="primary"]')).toHaveLength(14)
    expect(svg.querySelectorAll("[data-glyph-halo]")).toHaveLength(0)
    expect(svg.querySelector('[data-glyph-dot="primary"]')).toHaveAttribute("fill", "currentColor")

    // Transition hold -> running: all 49 cells fill solidly (19 lit+halo, 30 flash) before wave settles
    view.rerender(<TasksRailGlyph state="running" />)
    expect(svg.getAttribute("data-tasks-state")).toBe("running")
    expect(svg.getAttribute("data-transition-seq")).toBe("4")
    const morph4 = svg.querySelector('[data-glyph-morph="true"]')!
    expect(morph4.querySelectorAll('circle[data-dot-phase="lit"]')).toHaveLength(19)
    expect(morph4.querySelectorAll('circle[data-dot-phase="halo"]')).toHaveLength(19)
    expect(morph4.querySelectorAll('circle[data-dot-phase="flash"]')).toHaveLength(30)
    view.unmount()

    // CSS contract: reuses DotMatrixNumeral's 620ms tn-dot-halo/tn-dot-flash and disables under reduced motion
    const css = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../brand/technostalgia-community.css"),
      "utf8",
    )
    expect(css).toContain('[data-slot="rail-tasks-glyph"] circle[data-dot-phase="halo"] { animation: tn-dot-halo 620ms ease-in-out both; }')
    expect(css).toMatch(/\[data-slot="rail-tasks-glyph"\] circle:is\(\[data-dot-phase="lit"\], \[data-dot-phase="flash"\]\)\s*\{\s*animation:\s*tn-dot-flash 620ms ease-in-out both;\s*\}/)
    expect(css).not.toMatch(/tn-task-led-morph-(ignite|fade)/)
    expect(css).toContain('[data-slot="rail-tasks-glyph"] [data-glyph-sweep-bar]')
    expect(css).toMatch(
      /\[data-slot="community-server-rail-tasks"\]\[data-tasks-state="hold"\]\s*>\s*\[data-slot="rail-tasks-glyph-frame"\]\s*\{\s*opacity:\s*0\.8;\s*\}/,
    )
    expect(css).toMatch(
      /\[data-slot="community-server-rail-tasks"\]:hover\s*>\s*\[data-slot="rail-tasks-glyph-frame"\]\s*\{[^}]*opacity:\s*1;/,
    )
    expect(css).not.toContain("tn-task-led-wave")
    // Regression: global Tailwind has-aria-expanded:* (`:has([aria-expanded=true])`) on TableRow
    // invalidates the entire ServerRail subtree on every rail popover toggle in Blink.
    const tableSource = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../ui/table.tsx"),
      "utf8",
    )
    expect(tableSource).not.toContain("has-aria-expanded:")
    const reducedBlock = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? ""
    expect(reducedBlock).toContain('[data-slot="rail-tasks-glyph"] [data-glyph-sweep-bar]')
    expect(reducedBlock).toContain('[data-slot="rail-tasks-glyph"] [data-glyph-cells-layer]')
    expect(reducedBlock).toContain('[data-slot="rail-tasks-glyph"] circle[data-dot-phase]')
    expect(reducedBlock).toContain('[data-slot="rail-tasks-glyph"] [data-glyph-morph="true"]')

    const holdTask = makeTask({ id: "t-hold", messageId: "m-hold", status: "hold" })

    // Priority SSOT: blocked-by-you > running > blocked > hold (independent of input order)
    expect(
      resolveTasksRailGlyphState([holdTask, BLOCKED_OTHER_TASK, RUNNING_TASK, BLOCKED_BY_YOU_TASK], "viewer-1"),
    ).toBe("blocked-by-you")
    expect(resolveTasksRailGlyphState([BLOCKED_OTHER_TASK, RUNNING_TASK, holdTask], "viewer-1")).toBe("running")
    expect(resolveTasksRailGlyphState([RUNNING_TASK, BLOCKED_OTHER_TASK, holdTask], "viewer-1")).toBe("running")
    expect(resolveTasksRailGlyphState([holdTask, BLOCKED_OTHER_TASK, DONE_TASK], "viewer-1")).toBe("blocked")
    expect(resolveTasksRailGlyphState([holdTask, DONE_TASK], "viewer-1")).toBe("hold")

    // Blocked-by-you outranks running, blocked-other, and hold
    const byYou = render(
      <TasksRailTriggerView
        tasks={[holdTask, RUNNING_TASK, BLOCKED_OTHER_TASK, BLOCKED_BY_YOU_TASK]}
        viewerUserId="viewer-1"
      />,
    )
    const byYouBtn = byYou.getByTestId(RAIL_DOCK_TID.tasks)
    expect(byYouBtn).toHaveAttribute("data-tasks-state", "blocked-by-you")
    expect(byYouBtn).toHaveAttribute("aria-label", "4 open tasks, waiting on you")
    byYou.unmount()

    // Running outranks blocked-other and hold (regression guard against old blocked > running order)
    const runningOverBlocked = render(
      <TasksRailTriggerView
        tasks={[BLOCKED_OTHER_TASK, RUNNING_TASK, holdTask]}
        viewerUserId="viewer-1"
      />,
    )
    const runOverBlockedBtn = runningOverBlocked.getByTestId(RAIL_DOCK_TID.tasks)
    expect(runOverBlockedBtn).toHaveAttribute("data-tasks-state", "running")
    expect(runOverBlockedBtn).toHaveAttribute("aria-label", "3 open tasks")
    // Trigger button must never toggle inherited text color or descendant group selectors across 49-cell SVG
    expect(runOverBlockedBtn.className).toContain("text-foreground")
    expect(runOverBlockedBtn.className).not.toContain("data-[open=true]:text-foreground")
    expect(runOverBlockedBtn.className).not.toContain("hover:text-foreground")
    expect(runOverBlockedBtn.className).not.toContain("group/tasks")
    const runningSvg = runOverBlockedBtn.querySelector<SVGSVGElement>('[data-slot="rail-tasks-glyph"]')!
    expect(runningSvg.style.contain).toBe("layout style")
    runningOverBlocked.unmount()

    // Blocked (other) outranks hold when nothing is running or blocked-by-you
    const blockedOther = render(
      <TasksRailTriggerView tasks={[holdTask, BLOCKED_OTHER_TASK]} viewerUserId="viewer-1" />,
    )
    const otherBtn = blockedOther.getByTestId(RAIL_DOCK_TID.tasks)
    expect(otherBtn).toHaveAttribute("data-tasks-state", "blocked")
    expect(otherBtn).toHaveAttribute("aria-label", "2 open tasks, blocked")
    blockedOther.unmount()

    // Hold-only renders quiet muted hold glyph with accessible label and button-level CSS opacity emphasis (full hit-box)
    const holdOnly = render(<TasksRailTriggerView tasks={[holdTask, DONE_TASK]} viewerUserId="viewer-1" />)
    const holdBtn = holdOnly.getByTestId(RAIL_DOCK_TID.tasks)
    expect(holdBtn).toHaveAttribute("data-tasks-state", "hold")
    expect(holdBtn).toHaveAttribute("aria-label", "1 task on hold")
    expect(holdBtn.className).not.toContain("data-[open=true]:text-foreground")
    const holdFrame = holdBtn.querySelector<HTMLElement>('[data-slot="rail-tasks-glyph-frame"]')!
    expect(holdFrame.className).not.toContain("hover:opacity-100")
    // Toggling popover open must never write inline styles onto the 49 <g> LED cells
    const firstCell = holdBtn.querySelector<SVGGElement>("[data-glyph-cell='0']")!
    const setPropSpy = vi.spyOn(firstCell.style, "setProperty")
    fireEvent.click(holdBtn)
    expect(setPropSpy).not.toHaveBeenCalled()
    setPropSpy.mockRestore()
    holdOnly.unmount()

    // Empty & done-only render nothing
    const empty = render(<TasksRailTriggerView tasks={[]} />)
    expect(empty.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    empty.unmount()

    const doneOnly = render(<TasksRailTriggerView tasks={[DONE_TASK]} />)
    expect(doneOnly.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    doneOnly.unmount()
  })

  it("opens standalone BotTasksOverview, selects task and closes, and respects popoverSuppressed", async () => {
    const onSelectTask = vi.fn()
    const view = render(
      <TooltipProvider>
        <TasksRailTriggerView
          tasks={[BLOCKED_BY_YOU_TASK]}
          viewerUserId="viewer-1"
          initialOpen
          onSelectTask={onSelectTask}
        />
      </TooltipProvider>,
    )
    const skeleton = view.queryByRole("status", { name: "Bot tasks" })
    if (skeleton) {
      expect(skeleton.className).toContain(taskStyles.overviewFixedHeight)
    }
    await waitFor(() => expect(view.getByTestId("overview-task-row-t-you")).toBeTruthy())
    fireEvent.click(view.getByTestId("overview-task-row-t-you"))
    expect(onSelectTask).toHaveBeenCalledWith(BLOCKED_BY_YOU_TASK)
    await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull())

    // Suppressed state prevents hover/click opening while lower-rail context menu is active
    view.rerender(
      <TooltipProvider>
        <TasksRailTriggerView
          tasks={[BLOCKED_BY_YOU_TASK]}
          viewerUserId="viewer-1"
          popoverSuppressed
          onSelectTask={onSelectTask}
        />
      </TooltipProvider>,
    )
    const trigger = view.getByTestId(RAIL_DOCK_TID.tasks)
    fireEvent.focus(trigger)
    fireEvent.pointerEnter(trigger.parentElement!, { pointerType: "mouse" })
    fireEvent.click(trigger)
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
  })
})

describe("RailStatusDock & RailLowerMenu", () => {
  it("renders frameless triggers across all 4 visibility modes with alert divider hook", () => {
    const both = render(
      <RailStatusDockView snapshot={LIVE_SNAPSHOT} tasks={[BLOCKED_BY_YOU_TASK]} showCombo showTasks viewerUserId="viewer-1" />,
    )
    expect(both.getByTestId(RAIL_DOCK_TID.statusDock)).toBeTruthy()
    expect(both.getByTestId(tid.serverRailActiveSessions)).toBeTruthy()
    expect(both.getByTestId(RAIL_DOCK_TID.tasks)).toBeTruthy()
    expect(both.container.querySelector('[data-slot="separator"]')).toBeNull()
    expect(both.getByTestId(RAIL_DOCK_TID.statusDock)).toHaveClass("pt-2", "first:pt-0")
    expect(both.container.querySelector('[data-slot="community-rail-status-dock-pod"]')).toBeNull()

    // Tasks only
    both.rerender(
      <RailStatusDockView snapshot={LIVE_SNAPSHOT} tasks={[BLOCKED_BY_YOU_TASK]} showCombo={false} showTasks viewerUserId="viewer-1" />,
    )
    expect(both.queryByTestId(tid.serverRailActiveSessions)).toBeNull()
    expect(both.getByTestId(RAIL_DOCK_TID.tasks)).toBeTruthy()

    // Bots only
    both.rerender(
      <RailStatusDockView snapshot={LIVE_SNAPSHOT} tasks={[BLOCKED_BY_YOU_TASK]} showCombo showTasks={false} viewerUserId="viewer-1" />,
    )
    expect(both.getByTestId(tid.serverRailActiveSessions)).toBeTruthy()
    expect(both.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()

    // Neither -> renders null so footer stays :empty
    both.rerender(
      <RailStatusDockView snapshot={LIVE_SNAPSHOT} tasks={[BLOCKED_BY_YOU_TASK]} showCombo={false} showTasks={false} viewerUserId="viewer-1" />,
    )
    expect(both.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()
  })

  it("wires live RailStatusDock + RailLowerMenu inside ServerRail lower section, emits WAE telemetry, respects opt-out, and recovers when both are OFF", async () => {
    const sendBeacon = vi.fn((_url: string, _data?: BodyInit | null) => true)
    const prevSendBeacon = navigator.sendBeacon
    Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true })

    try {
      const { registry, element } = wrapWithProviders(
        <ServerRail
          servers={[{ id: "srv-1", name: "Alook", initial: "A", active: true, unread: false, mentions: 0 }]}
          folders={[]}
          activeServerId="srv-1"
          view="server"
          onHome={vi.fn()}
          onServer={vi.fn()}
          footer={<RailStatusDock />}
          renderLowerSection={(content) => <RailLowerMenu>{content}</RailLowerMenu>}
        />,
      )
      const view = render(element)

      // Server icon stays strictly outside the lower-section menu trigger
      const lowerSection = view.getByTestId(RAIL_DOCK_TID.lowerSection)
      const serverIcon = view.getByTestId(tid.serverIcon("srv-1"))
      expect(lowerSection.contains(serverIcon)).toBe(false)
      expect(lowerSection.contains(view.getByTestId(RAIL_DOCK_TID.statusDock))).toBe(true)
      // P0 flex contract: lower section grows without shrinking so overflowing servers never crush the dock to 0px
      expect(lowerSection.className).toContain("grow")
      expect(lowerSection.className).toContain("shrink-0")
      expect(lowerSection.className).not.toContain("flex-1")
      expect(lowerSection.className).not.toContain("min-h-0")
      // P2-4 44px empty lower recovery strip above UserBar (inline minHeight avoids extra Tailwind CSS)
      const recoveryContainer = lowerSection.querySelector<HTMLElement>(":scope > div")!
      expect(recoveryContainer.style.minHeight).toBe("calc(var(--community-rail-bottom-inset, 0px) + 2.75rem)")

      // Open lower-rail context menu via right-click
      fireEvent.contextMenu(lowerSection)
      const menu = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.dockMenu))
      expect(menu.textContent).toContain("Bottom-left bar")
      expect(menu.textContent).toContain("Tasks")
      expect(menu.textContent).toContain("Bots")
      expect(menu.textContent).not.toMatch(/combo/i)

      const items = [...menu.querySelectorAll<HTMLElement>('[data-slot="context-menu-checkbox-item"]')]
      expect(items.map((el) => el.textContent?.trim())).toEqual(["Tasks", "Bots"])
      expect(items[0]).toHaveAttribute("aria-checked", "true")
      expect(items[1]).toHaveAttribute("aria-checked", "true")

      // While menu is open, clicking trigger is suppressed (no tap-popover misfire)
      fireEvent.click(view.getByTestId(RAIL_DOCK_TID.tasks))
      expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()

      // Toggle Tasks OFF -> hides Tasks and queues WAE feature.use event
      fireEvent.click(items[0]!)
      expect(view.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
      expect(view.getByTestId(tid.serverRailActiveSessions)).toBeTruthy()

      // Toggle Bots OFF -> both OFF, footer becomes :empty
      fireEvent.click(items[1]!)
      expect(view.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()
      const footer = view.container.querySelector<HTMLElement>('[data-slot="community-server-rail-footer"]')!
      expect(footer.childElementCount).toBe(0)

      // Flush analytics and verify zero-PII WAE events
      const { flushAnalyticsEvents } = await import("@/lib/analytics-foundation")
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const firstPayload = JSON.parse(await (sendBeacon.mock.calls[0]![1] as Blob).text()) as {
        events: Array<{ kind: string; name: string; surface: string; target: string }>
      }
      expect(firstPayload.events.map((e) => [e.kind, e.name, e.surface, e.target])).toEqual([
        ["feature", "feature.use", "server_rail", "rail_dock_tasks_hide"],
        ["feature", "feature.use", "server_rail", "rail_dock_bots_hide"],
      ])

      // Close context menu while both are OFF, then genuinely reopen on the empty lower rail
      fireEvent.keyDown(menu, { key: "Escape" })
      await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.dockMenu)).toBeNull())
      expect(view.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()

      fireEvent.contextMenu(lowerSection)
      const reopenedMenu = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.dockMenu))
      const reopenedItems = [...reopenedMenu.querySelectorAll<HTMLElement>('[data-slot="context-menu-checkbox-item"]')]
      expect(reopenedItems[0]).toHaveAttribute("aria-checked", "false")
      expect(reopenedItems[1]).toHaveAttribute("aria-checked", "false")

      // Re-enable Tasks + Bots from the reopened empty-rail menu
      sendBeacon.mockClear()
      fireEvent.click(reopenedItems[0]!)
      fireEvent.click(reopenedItems[1]!)
      expect(view.getByTestId(RAIL_DOCK_TID.tasks)).toBeTruthy()
      expect(view.getByTestId(tid.serverRailActiveSessions)).toBeTruthy()
      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const secondPayload = JSON.parse(await (sendBeacon.mock.calls[0]![1] as Blob).text()) as {
        events: Array<{ kind: string; name: string; surface: string; target: string }>
      }
      expect(secondPayload.events.map((e) => [e.kind, e.name, e.surface, e.target])).toEqual([
        ["feature", "feature.use", "server_rail", "rail_dock_tasks_show"],
        ["feature", "feature.use", "server_rail", "rail_dock_bots_show"],
      ])

      // Opt-out privacy cookie suppresses feature telemetry cleanly
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      sendBeacon.mockClear()
      fireEvent.click(reopenedItems[1]!)
      expect(view.queryByTestId(tid.serverRailActiveSessions)).toBeNull()
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()

      // Clicking a task row inside the live RailStatusDock updates registry activeTaskMessageId
      fireEvent.keyDown(reopenedMenu, { key: "Escape" })
      await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.dockMenu)).toBeNull())
      fireEvent.click(view.getByTestId(RAIL_DOCK_TID.tasks))
      await waitFor(() => expect(view.getByTestId("overview-task-row-t-you")).toBeTruthy())
      fireEvent.click(view.getByTestId("overview-task-row-t-you"))
      expect(registry.runtime.ui.get().activeTaskMessageId).toBe("m-you")
    } finally {
      Object.defineProperty(navigator, "sendBeacon", { value: prevSendBeacon, configurable: true })
    }
  })

  it("uses top/start placement for mobile context menu and skips hidden hook work", async () => {
    mockMobile.isMobile = true
    mockMobile.hoverCapable = false
    setRailDockPreference({ showCombo: false, showTasks: true }, "viewer-mobile")

    const { element } = wrapWithProviders(
      <RailLowerMenuView showCombo={false} showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock />
      </RailLowerMenuView>,
      "viewer-mobile",
    )
    const view = render(element)
    expect(mockActiveSessions.enabledCalls.at(-1)).toBe(false)
    expect(mockBotTasks.enabledCalls.at(-1)).toBe(true)

    fireEvent.contextMenu(view.getByTestId(RAIL_DOCK_TID.lowerSection))
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.dockMenu)).toBeTruthy())
  })

  it("enforces mutual exclusion between pinned Bots and Tasks popovers and unpins open popovers when context menu opens", async () => {
    const { element } = wrapWithProviders(
      <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDockView
          snapshot={LIVE_SNAPSHOT}
          tasks={[BLOCKED_BY_YOU_TASK]}
          showCombo
          showTasks
          viewerUserId="viewer-1"
        />
      </RailLowerMenuView>,
    )
    const view = render(element)
    const botsBtn = view.getByTestId(tid.serverRailActiveSessions)
    const tasksBtn = view.getByTestId(RAIL_DOCK_TID.tasks)
    const lowerSection = view.getByTestId(RAIL_DOCK_TID.lowerSection)

    // Pin Bots -> click Tasks -> Bots immediately closes & unpins, Tasks opens
    fireEvent.click(botsBtn)
    await waitFor(() => expect(view.getByTestId(tid.serverRailActiveSessionsPopover)).toBeTruthy())
    expect(botsBtn).toHaveAttribute("data-pinned", "true")

    fireEvent.click(tasksBtn)
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    expect(tasksBtn).toHaveAttribute("data-pinned", "true")

    // Pin Tasks -> click Bots -> Tasks immediately closes & unpins, Bots opens
    fireEvent.click(botsBtn)
    await waitFor(() => expect(view.getByTestId(tid.serverRailActiveSessionsPopover)).toBeTruthy())
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(botsBtn).toHaveAttribute("data-pinned", "true")

    // Hover Tasks while Bots is pinned -> Bots immediately closes & unpins, Tasks hover-opens
    fireEvent.pointerEnter(tasksBtn.parentElement!, { pointerType: "mouse" })
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    expect(botsBtn).not.toHaveAttribute("data-pinned")

    // Re-pin Bots before testing ContextMenu dismissal
    fireEvent.click(botsBtn)
    await waitFor(() => expect(view.getByTestId(tid.serverRailActiveSessionsPopover)).toBeTruthy())
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(botsBtn).toHaveAttribute("data-pinned", "true")

    // Open lower-rail ContextMenu while Bots is pinned -> closes & unpins Bots -> closing menu keeps Bots closed
    fireEvent.contextMenu(lowerSection)
    const menu = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.dockMenu))
    expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    fireEvent.keyDown(menu, { key: "Escape" })
    await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.dockMenu)).toBeNull())
    expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    expect(botsBtn).not.toHaveAttribute("data-pinned")

    // Same for pinned Tasks -> open ContextMenu -> close menu -> Tasks stays closed
    fireEvent.click(tasksBtn)
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    fireEvent.contextMenu(lowerSection)
    const menu2 = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.dockMenu))
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    fireEvent.keyDown(menu2, { key: "Escape" })
    await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.dockMenu)).toBeNull())
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(tasksBtn).not.toHaveAttribute("data-pinned")
  })

  it("exposes a keyboard-reachable lower-rail customize control to recover when both Tasks and Bots are hidden", async () => {
    setRailDockPreference({ showCombo: false, showTasks: false }, "viewer-kb")
    const { element } = wrapWithProviders(
      <ServerRail
        servers={[{ id: "srv-1", name: "Alook", initial: "A", active: true, unread: false, mentions: 0 }]}
        folders={[]}
        activeServerId="srv-1"
        view="server"
        onHome={vi.fn()}
        onServer={vi.fn()}
        footer={<RailStatusDock />}
        renderLowerSection={(content) => <RailLowerMenu>{content}</RailLowerMenu>}
      />,
      "viewer-kb",
    )
    const view = render(element)

    // Both are hidden and footer remains :empty
    expect(view.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()
    const footer = view.container.querySelector<HTMLElement>('[data-slot="community-server-rail-footer"]')!
    expect(footer.childElementCount).toBe(0)

    // Keyboard-focusable sr-only trigger is reachable and opens the lower-rail menu
    const kbBtn = view.getByTestId(RAIL_DOCK_TID.lowerCustomize)
    expect(kbBtn).toHaveAttribute("aria-label", "Customize bottom-left bar")
    expect(kbBtn).toHaveAttribute("aria-haspopup", "menu")
    fireEvent.click(kbBtn)

    const menu = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.dockMenu))
    const items = [...menu.querySelectorAll<HTMLElement>('[data-slot="context-menu-checkbox-item"]')]
    expect(items[0]).toHaveAttribute("aria-checked", "false")
    fireEvent.click(items[0]!)
    expect(view.getByTestId(RAIL_DOCK_TID.tasks)).toBeTruthy()
  })

  it("supports bidirectional mutual exclusion via external closeSignal and onPopoverOpen", async () => {
    const onPopoverOpen = vi.fn()
    const renderDock = (closeSignal: number) => (
      <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDockView
          snapshot={LIVE_SNAPSHOT}
          tasks={[BLOCKED_BY_YOU_TASK]}
          showCombo
          showTasks
          viewerUserId="viewer-1"
          closeSignal={closeSignal}
          onPopoverOpen={onPopoverOpen}
        />
      </RailLowerMenuView>
    )

    const { element } = wrapWithProviders(renderDock(0))
    const view = render(element)
    const botsBtn = view.getByTestId(tid.serverRailActiveSessions)
    const tasksBtn = view.getByTestId(RAIL_DOCK_TID.tasks)

    // Opening Bots notifies external owner and external closeSignal closes & unpins it
    fireEvent.click(botsBtn)
    await waitFor(() => expect(view.getByTestId(tid.serverRailActiveSessionsPopover)).toBeTruthy())
    expect(onPopoverOpen).toHaveBeenCalledTimes(1)
    expect(botsBtn).toHaveAttribute("data-pinned", "true")

    view.rerender(wrapWithProviders(renderDock(1)).element)
    expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    expect(botsBtn).not.toHaveAttribute("data-pinned")

    // Reopening Tasks still works after closeSignal (not suppressed), notifies owner, and closes on next bump
    fireEvent.click(tasksBtn)
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    expect(onPopoverOpen).toHaveBeenCalledTimes(2)
    expect(tasksBtn).toHaveAttribute("data-pinned", "true")

    view.rerender(wrapWithProviders(renderDock(2)).element)
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(tasksBtn).not.toHaveAttribute("data-pinned")
    view.unmount()

    // Live RailStatusDock forwards closeSignal and onPopoverOpen to RailStatusDockView
    const onLiveOpen = vi.fn()
    const live = render(
      wrapWithProviders(
        <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
          <RailStatusDock closeSignal={0} onPopoverOpen={onLiveOpen} />
        </RailLowerMenuView>,
      ).element,
    )
    fireEvent.click(live.getByTestId(tid.serverRailActiveSessions))
    await waitFor(() => expect(live.getByTestId(tid.serverRailActiveSessionsPopover)).toBeTruthy())
    expect(onLiveOpen).toHaveBeenCalledTimes(1)
    live.rerender(
      wrapWithProviders(
        <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
          <RailStatusDock closeSignal={1} onPopoverOpen={onLiveOpen} />
        </RailLowerMenuView>,
      ).element,
    )
    expect(live.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull()
    live.unmount()
  })

  it("opens and closes RailMeterPopover on Desktop and Mobile list when tasksPanelOpen toggles", async () => {
    const { registry, element } = wrapWithProviders(
      <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock railVisible />
      </RailLowerMenuView>,
    )
    const view = render(element)
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()

    act(() => {
      registry.runtime.ui.actions.openTasksPanel()
    })
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())

    act(() => {
      registry.runtime.ui.actions.closeTasksPanel()
    })
    await waitFor(() => expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull())
    view.unmount()

    // Mobile: railVisible=false on detail defers opening until /c/me list surface becomes visible.
    mockMobile.isMobile = true
    const mobile = wrapWithProviders(
      <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock railVisible={false} />
      </RailLowerMenuView>,
    )
    act(() => {
      mobile.registry.runtime.ui.actions.openTasksPanel()
    })
    const mobileView = render(mobile.element)
    expect(mobileView.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()

    mobileView.rerender(
      <QueryClientProvider client={mobile.registry.queryClient}>
        <CommunityDbProvider registry={mobile.registry}>
          <CurrentUserProvider initialUser={{ id: "viewer-1", email: "gus@example.com" }}>
            <TooltipProvider>
              <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
                <RailStatusDock railVisible />
              </RailLowerMenuView>
            </TooltipProvider>
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mobileView.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    // P1-3: Leaving Mobile /c/me list surface while popover is open closes tasksPanelOpen cleanly.
    mobileView.rerender(
      <QueryClientProvider client={mobile.registry.queryClient}>
        <CommunityDbProvider registry={mobile.registry}>
          <CurrentUserProvider initialUser={{ id: "viewer-1", email: "gus@example.com" }}>
            <TooltipProvider>
              <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
                <RailStatusDock railVisible={false} />
              </RailLowerMenuView>
            </TooltipProvider>
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mobile.registry.runtime.ui.get().tasksPanelOpen).toBe(false))
    expect(mobileView.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    mobileView.unmount()
  })

  it("mounts open when tasksPanelOpen is already true and clears tasksPanelOpen on closeSignal", async () => {
    // P1-1: Mounting RailStatusDock when tasksPanelOpen is already true opens popover immediately.
    const mounted = wrapWithProviders(
      <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock railVisible closeSignal={0} />
      </RailLowerMenuView>,
    )
    act(() => {
      mounted.registry.runtime.ui.actions.openTasksPanel()
    })
    const view = render(mounted.element)
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())

    // P1-2: closeSignal (e.g. clicking Bots counter or bumping closeSignal) resets tasksPanelOpen.
    view.rerender(
      <QueryClientProvider client={mounted.registry.queryClient}>
        <CommunityDbProvider registry={mounted.registry}>
          <CurrentUserProvider initialUser={{ id: "viewer-1", email: "gus@example.com" }}>
            <TooltipProvider>
              <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
                <RailStatusDock railVisible closeSignal={1} />
              </RailLowerMenuView>
            </TooltipProvider>
          </CurrentUserProvider>
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(mounted.registry.runtime.ui.get().tasksPanelOpen).toBe(false))
    expect(view.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()

    // Reopening via openTasksPanel works immediately (never wedged).
    act(() => {
      mounted.registry.runtime.ui.actions.openTasksPanel()
    })
    await waitFor(() => expect(view.getByTestId(RAIL_DOCK_TID.tasksPopover)).toBeTruthy())
    view.unmount()
  })

  it("temporarily mounts TasksRailTrigger & RailMeterPopover when 0 tasks or showTasks=false, then unmounts on dismiss", async () => {
    // Case 1: openTasksCount === 0 (also verifies statusDock mounts from null and unmounts back to null)
    mockBotTasks.tasks = []
    setRailDockPreference({ showCombo: false, showTasks: true }, "viewer-empty-tasks")
    const empty = wrapWithProviders(
      <RailLowerMenuView showCombo={false} showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock railVisible />
      </RailLowerMenuView>,
      "viewer-empty-tasks",
    )
    const emptyView = render(empty.element)
    expect(emptyView.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    expect(emptyView.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()

    act(() => {
      empty.registry.runtime.ui.actions.openTasksPanel()
    })
    const emptyTrigger = await waitFor(() => emptyView.getByTestId(RAIL_DOCK_TID.tasks))
    expect(emptyTrigger).toHaveAttribute("aria-label", "0 open tasks")
    const emptyPopover = await waitFor(() => emptyView.getByTestId(RAIL_DOCK_TID.tasksPopover))
    await waitFor(() => expect(emptyPopover.querySelector('[data-slot="bot-tasks-overview-empty"]')).not.toBeNull())

    fireEvent.click(emptyView.getByTestId(RAIL_DOCK_TID.tasksClose))
    await waitFor(() => expect(empty.registry.runtime.ui.get().tasksPanelOpen).toBe(false))
    expect(emptyView.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(emptyView.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    expect(emptyView.queryByTestId(RAIL_DOCK_TID.statusDock)).toBeNull()
    emptyView.unmount()

    // Case 2: showTasks === false in rail dock preference
    mockBotTasks.tasks = [BLOCKED_BY_YOU_TASK]
    setRailDockPreference({ showCombo: false, showTasks: false }, "viewer-1")
    const hidden = wrapWithProviders(
      <RailLowerMenuView showCombo={false} showTasks={false} onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
        <RailStatusDock railVisible />
      </RailLowerMenuView>,
      "viewer-1",
    )
    const hiddenView = render(hidden.element)
    expect(hiddenView.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    expect(mockBotTasks.enabledCalls.at(-1)).toBe(false)

    act(() => {
      hidden.registry.runtime.ui.actions.openTasksPanel()
    })
    await waitFor(() => expect(hiddenView.getByTestId(RAIL_DOCK_TID.tasks)).toBeTruthy())
    expect(mockBotTasks.enabledCalls.at(-1)).toBe(true)
    await waitFor(() => expect(hiddenView.getByTestId("overview-task-row-t-you")).toBeTruthy())

    fireEvent.click(hiddenView.getByTestId(RAIL_DOCK_TID.tasksClose))
    await waitFor(() => expect(hidden.registry.runtime.ui.get().tasksPanelOpen).toBe(false))
    expect(hiddenView.queryByTestId(RAIL_DOCK_TID.tasksPopover)).toBeNull()
    expect(hiddenView.queryByTestId(RAIL_DOCK_TID.tasks)).toBeNull()
    hiddenView.unmount()
  })

  it("localizes single open task and multiple held tasks aria-labels", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      setRailDockPreference({ showCombo: false, showTasks: true }, "viewer-1")
      mockBotTasks.tasks = [RUNNING_TASK]
      const oneOpen = wrapWithProviders(<RailStatusDock railVisible />, "viewer-1")
      const oneView = render(oneOpen.element)
      expect(oneView.getByTestId(RAIL_DOCK_TID.tasks)).toHaveAttribute(
        "aria-label",
        m.community_shell_rail_tasks_open_one(),
      )
      oneView.unmount()

      mockBotTasks.tasks = [
        { ...RUNNING_TASK, id: "t-hold-1", status: "on_hold" as never },
        { ...RUNNING_TASK, id: "t-hold-2", status: "on_hold" as never },
      ]
      const heldMany = wrapWithProviders(<RailStatusDock railVisible />, "viewer-1")
      const holdView = render(heldMany.element)
      expect(holdView.getByTestId(RAIL_DOCK_TID.tasks)).toHaveAttribute(
        "aria-label",
        m.community_shell_rail_tasks_hold_many({ count: 2 }),
      )
      holdView.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })

  it("layers shell dock popovers at z-45, collapses sessions, and keeps tasks open after modal close", async () => {
    setRailDockPreference({ showCombo: true, showTasks: true }, "viewer-1")
    mockBotTasks.tasks = [BLOCKED_BY_YOU_TASK]
    const wrapped = wrapWithProviders(
      <PopoverLayerProvider value="shell">
        <RailStatusDock railVisible />
      </PopoverLayerProvider>,
      "viewer-1",
    )
    const view = render(wrapped.element)

    // Pin ActiveSessions on desktop -> sits at z-index 45 inside shell layer.
    fireEvent.click(view.getByTestId(tid.serverRailActiveSessions))
    const activePopover = await waitFor(() => view.getByTestId(tid.serverRailActiveSessionsPopover))
    expect((activePopover.parentElement as HTMLElement | null)?.style.zIndex).toBe("45")

    // Opening a modal Dialog collapses the pinned ActiveSessions popover.
    const modal = render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Spotlight modal</DialogTitle>
        </DialogContent>
      </Dialog>,
    )
    await waitFor(() => expect(view.queryByTestId(tid.serverRailActiveSessionsPopover)).toBeNull())

    // Closing the modal and immediately triggering openTasksPanel() (Spotlight CTA) keeps Tasks open at z-index 45.
    act(() => {
      modal.unmount()
      wrapped.registry.runtime.ui.actions.openTasksPanel()
    })
    const tasksPopover = await waitFor(() => view.getByTestId(RAIL_DOCK_TID.tasksPopover))
    expect((tasksPopover.parentElement as HTMLElement | null)?.style.zIndex).toBe("45")
    expect(wrapped.registry.runtime.ui.get().tasksPanelOpen).toBe(true)

    view.unmount()
  })
})
