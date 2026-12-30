import { useState, type ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, mockElementGeometry, render, setupUser } from "@/test/react-dom-harness"
import type {
  ScheduleActor,
  ScheduleBoundMessageState,
  ScheduleEventItem,
  ScheduleOccurrenceItem,
  ScheduleViewMode,
} from "./schedule-types"
import { ScheduleSourceStatusBadge } from "./schedule-status"
import { ScheduleWorkspace } from "./schedule-workspace"

const ANCHOR = new Date(2026, 10, 25)

const ALLI: ScheduleActor = { id: "bot_alli", name: "Alli", handle: "@Alli#6011", kind: "bot" }
const ELWIRA: ScheduleActor = { id: "bot_elwira", name: "Elwira", handle: "@Elwira#8700", kind: "bot" }

function makeFixtureOccurrences(): ScheduleOccurrenceItem[] {
  const start1 = new Date(2026, 10, 25, 9, 30).toISOString()
  const end1 = new Date(2026, 10, 25, 10, 0).toISOString()
  const start2 = new Date(2026, 10, 26, 14, 0).toISOString()
  const end2 = new Date(2026, 10, 26, 14, 45).toISOString()
  return [
    {
      occurrenceKey: `sch_1:${start1}`,
      eventId: "sch_1",
      startAt: start1,
      endAt: end1,
      runStatus: "dispatched",
      event: {
        id: "sch_1",
        title: "Daily standup summary",
        description: "Summarize team progress in the thread.",
        creator: ALLI,
        startAt: start1,
        durationMinutes: 30,
        endAt: end1,
        timeZone: "Asia/Shanghai",
        recurrence: {
          recurring: true,
          label: "Daily",
          rule: { freq: "daily", interval: 1 },
          nextRunAt: start2,
        },
        sourceMessage: {
          messageId: "msg_standup",
          accessible: true,
          channelLabel: "/.dm/Alli#6011#14",
          channelId: "dm_alli",
          serverId: null,
          seq: 14,
          excerpt: "Please send a daily standup digest here.",
        },
        lastExecution: { status: "dispatched", scheduledAt: start1, updatedAt: start1 },
      },
    },
    {
      occurrenceKey: `sch_2:${start2}`,
      eventId: "sch_2",
      startAt: start2,
      endAt: end2,
      runStatus: "blocked_access",
      event: {
        id: "sch_2",
        title: "Archived thread reminder",
        creator: ELWIRA,
        startAt: start2,
        durationMinutes: 45,
        endAt: end2,
        timeZone: "Asia/Shanghai",
        recurrence: { recurring: false, label: "One-time" },
        sourceMessage: {
          messageId: "msg_lost",
          accessible: false,
        },
        lastExecution: {
          status: "blocked_access",
          scheduledAt: start2,
          lastError: "Creator bot lost access to the bound message.",
        },
      },
    },
  ]
}

function makeTaskOccurrence(
  id: string,
  title: string,
  startAt: string,
  creator: ScheduleActor,
  options: {
    endAt?: string | null
    runStatus?: ScheduleOccurrenceItem["runStatus"]
    ackedAt?: string | null
    ackResult?: string | null
    recurring?: boolean
    label?: string
  } = {},
): ScheduleOccurrenceItem {
  const endAt = options.endAt === undefined ? null : options.endAt
  return {
    occurrenceKey: `${id}:${startAt}`,
    eventId: id,
    startAt,
    endAt,
    runStatus: options.runStatus ?? "scheduled",
    ackedAt: options.ackedAt ?? null,
    ackResult: options.ackResult ?? null,
    event: {
      id,
      title,
      creator,
      startAt,
      durationMinutes: 30,
      endAt,
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: options.recurring ?? false, label: options.label ?? "One-time" },
      sourceMessage: { messageId: `msg_${id}`, accessible: true },
    },
  }
}

function makeWorkspaceElement(
  overrides: Partial<ComponentProps<typeof ScheduleWorkspace>> = {},
) {
  return (
    <ScheduleWorkspace
      view="agenda"
      onViewChange={vi.fn()}
      anchorDate={ANCHOR}
      onAnchorDateChange={vi.fn()}
      selectedBotId={null}
      onSelectedBotIdChange={vi.fn()}
      bots={[ALLI, ELWIRA]}
      occurrences={makeFixtureOccurrences()}
      {...overrides}
    />
  )
}

function Harness({
  initialView = "agenda",
  bots = [ALLI, ELWIRA],
  boundMessage,
  onOpenSource,
  onAskBot = vi.fn(),
  onOpenBots = vi.fn(),
}: {
  initialView?: ScheduleViewMode
  bots?: readonly ScheduleActor[]
  boundMessage?: ScheduleBoundMessageState
  onOpenSource?: (source: ScheduleOccurrenceItem["event"]["sourceMessage"]) => void
  onAskBot?: ((botId: string, prompt?: string) => void) | null
  onOpenBots?: () => void
}) {
  const [view, setView] = useState<ScheduleViewMode>(initialView)
  const [anchorDate, setAnchorDate] = useState<Date>(ANCHOR)
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null)
  return (
    <ScheduleWorkspace
      view={view}
      onViewChange={setView}
      anchorDate={anchorDate}
      onAnchorDateChange={setAnchorDate}
      selectedBotId={selectedBotId}
      onSelectedBotIdChange={setSelectedBotId}
      bots={bots}
      occurrences={makeFixtureOccurrences()}
      boundMessage={boundMessage}
      onOpenSource={onOpenSource}
      onAskBot={onAskBot ?? undefined}
      onOpenBots={onOpenBots}
    />
  )
}

describe("ScheduleWorkspace", () => {
  it("switches between Week and Agenda views without offering Month", async () => {
    const user = setupUser()
    const view = render(<Harness initialView="week" />)
    expect(view.getByTestId(tid.scheduleWeekGrid)).toBeInTheDocument()
    expect(view.queryByRole("tab", { name: "Month" })).toBeNull()

    await user.click(view.getByRole("tab", { name: "Agenda" }))
    expect(view.getByTestId(tid.scheduleAgenda)).toBeInTheDocument()
    expect(view.getByText("Daily standup summary")).toBeInTheDocument()
  })

  it("renders read-only task detail with inline bound message and non-navigating ref pill", async () => {
    const user = setupUser()
    const boundMessage: ScheduleBoundMessageState = {
      status: "ready",
      message: {
        id: "msg_standup",
        authorId: "user_gus",
        authorName: "Gus",
        authorAvatar: "G",
        createdAt: new Date(2026, 10, 24, 21, 15).toISOString(),
        content: "Every morning at 9:30, post a concise standup digest here.",
      },
    }
    const onOpenSource = vi.fn()
    const view = render(<Harness initialView="agenda" boundMessage={boundMessage} onOpenSource={onOpenSource} />)

    const agendaRow = view.getByTestId(tid.scheduleEvent("sch_1"))
    expect(agendaRow.querySelector("button")).toBeNull()
    await user.click(agendaRow)

    const sheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toBeInTheDocument()
    expect(view.getByText("Scheduled by")).toBeInTheDocument()
    const creatorPill = sheet.querySelector('span[title="@Alli#6011"]')
    expect(creatorPill).not.toBeNull()
    expect(creatorPill).toHaveTextContent("@Alli")
    expect(sheet).toHaveTextContent("Repeats")
    expect(sheet).toHaveTextContent("Daily")
    expect(sheet).toHaveTextContent("Next run")
    expect(sheet).not.toHaveTextContent("Last run")
    expect(view.queryByRole("button", { name: "Edit event" })).toBeNull()
    expect(view.queryByRole("button", { name: "Delete event" })).toBeNull()
    expect(view.queryByRole("button", { name: "Open original message" })).toBeNull()
    expect(view.getAllByText("Running").length).toBeGreaterThan(0)

    const detailPill = view.getByTestId(tid.scheduleSourceLink)
    expect(detailPill.tagName).toBe("BUTTON")
    expect(detailPill).toHaveTextContent("DM /")
    expect(detailPill).toHaveTextContent("@Alli")
    expect(detailPill).toHaveTextContent("#14")
    await user.click(detailPill)
    expect(onOpenSource).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "dm_alli",
      seq: 14,
      channelLabel: "/.dm/Alli#6011#14",
    }))

    expect(view.getByText("Gus")).toBeInTheDocument()
    expect(view.getByText("Every morning at 9:30, post a concise standup digest here.")).toBeInTheDocument()

    await user.click(view.getByTestId(tid.scheduleEvent("sch_2")))
    const lostSheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(lostSheet).toHaveTextContent("Chat unavailable")
    expect(lostSheet).toHaveTextContent("Elwira lost access to this chat, or it was deleted.")
    expect(view.queryByTestId(tid.scheduleSourceLink)).toBeNull()
  })

  it("renders inline bound message loading shimmer and retryable error fallback", async () => {
    const user = setupUser()
    const onRetry = vi.fn()
    const loadingView = render(
      <Harness
        initialView="agenda"
        boundMessage={{ status: "loading", message: null }}
      />,
    )
    await user.click(loadingView.getByTestId(tid.scheduleEvent("sch_1")))
    expect(loadingView.getByRole("status", { name: "Loading bound message" })).toBeInTheDocument()
    loadingView.unmount()

    const errorView = render(
      <Harness
        initialView="agenda"
        boundMessage={{ status: "error", message: null, onRetry }}
      />,
    )
    await user.click(errorView.getByTestId(tid.scheduleEvent("sch_1")))
    expect(errorView.getByText("Please send a daily standup digest here.")).toBeInTheDocument()
    await user.click(errorView.getByRole("button", { name: "Retry" }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it("renders completed execution state, ack result preview/sheet, no cross-occurrence leakage, and distinct per-bot dots", async () => {
    const user = setupUser()
    const baseOcc = makeFixtureOccurrences()[0]!
    const nextDayStart = new Date(2026, 10, 26, 9, 30).toISOString()
    const nextDayEnd = new Date(2026, 10, 26, 10, 0).toISOString()
    const ackedAt = new Date(2026, 10, 25, 9, 34).toISOString()
    const ackResult = "Posted standup digest: 3 PRs merged, zero blockers."
    const completedOccurrence: ScheduleOccurrenceItem = {
      ...baseOcc,
      runStatus: "completed",
      ackedAt,
      ackResult,
      event: {
        ...baseOcc.event,
        lastExecution: {
          status: "completed",
          scheduledAt: baseOcc.startAt,
          ackedAt,
          ackResult,
          updatedAt: ackedAt,
        },
      },
    }
    const upcomingOccurrence: ScheduleOccurrenceItem = {
      ...baseOcc,
      occurrenceKey: `sch_1:${nextDayStart}`,
      startAt: nextDayStart,
      endAt: nextDayEnd,
      runStatus: "scheduled",
      ackedAt: null,
      ackResult: null,
      event: completedOccurrence.event,
    }
    const elwiraOccurrence = makeFixtureOccurrences()[1]!
    const view = render(
      makeWorkspaceElement({ occurrences: [completedOccurrence, upcomingOccurrence, elwiraOccurrence] }),
    )
    const previews = view.container.querySelectorAll('[data-schedule-ack-result="preview"]')
    expect(previews).toHaveLength(1)
    expect(previews[0]).toHaveTextContent(ackResult)
    const previewParagraph = previews[0]!.querySelector("p")!
    expect(previewParagraph.className).not.toMatch(/\bflex\b/)
    expect(previewParagraph.querySelector("svg")?.getAttribute("class")).toContain("inline-block")

    const dots = Array.from(view.container.querySelectorAll<HTMLElement>("[data-schedule-bot-dot]"))
    const distinctHues = new Set(dots.map((dot) => dot.dataset.scheduleBotHue))
    expect(distinctHues.size).toBeGreaterThanOrEqual(2)

    const sch1Rows = view.getAllByTestId(tid.scheduleEvent("sch_1"))
    expect(sch1Rows[0]).toHaveTextContent("09:30 – 09:34")
    expect(sch1Rows[0]).not.toHaveTextContent("Completed")
    expect(sch1Rows[0]!.querySelector('[data-slot="schedule-agenda-footer"]')).toBeNull()
    expect(sch1Rows[1]).toHaveTextContent("09:30")
    expect(sch1Rows[1]).not.toHaveTextContent("09:30 – 10:00")
    await user.click(sch1Rows[0]!)
    const sheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toHaveTextContent("Completed")
    expect(sheet).toHaveTextContent("09:30 – 09:34")
    const sheetResult = sheet.querySelector('[data-schedule-ack-result="sheet"]')
    expect(sheetResult).toHaveTextContent("Result")
    expect(sheetResult).toHaveTextContent(ackResult)
    expect(sheetResult).toHaveTextContent("09:34")
    expect(sheet).not.toHaveTextContent("Last run")

    await user.click(sch1Rows[1]!)
    const nextSheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(nextSheet).toHaveTextContent("09:30")
    expect(nextSheet).not.toHaveTextContent("09:30 – 10:00")
    expect(nextSheet.querySelector('[data-schedule-ack-result="sheet"]')).toBeNull()
    expect(nextSheet.querySelector('[data-schedule-ack-result="last-run"]')).toBeNull()
    expect(nextSheet).not.toHaveTextContent("Last run")
  })

  it("renders fixed-height Week cards with title, time, and creator for incomplete and short completed runs, and stretches long completed runs", () => {
    const startInc = new Date(2026, 10, 25, 9, 30).toISOString()
    const startShort = new Date(2026, 10, 25, 11, 0).toISOString()
    const ackShort = new Date(2026, 10, 25, 11, 5).toISOString()
    const startLong = new Date(2026, 10, 25, 13, 0).toISOString()
    const ackLong = new Date(2026, 10, 25, 14, 30).toISOString()

    const occurrences: ScheduleOccurrenceItem[] = [
      makeTaskOccurrence("sch_inc", "Morning digest", startInc, ALLI, {
        endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
        runStatus: "dispatched",
      }),
      makeTaskOccurrence("sch_short", "Quick check", startShort, ELWIRA, {
        endAt: new Date(2026, 10, 25, 11, 30).toISOString(),
        runStatus: "completed",
        ackedAt: ackShort,
        ackResult: "Quick check passed.",
      }),
      makeTaskOccurrence("sch_long", "Visual QA sweep", startLong, ALLI, {
        endAt: new Date(2026, 10, 25, 13, 30).toISOString(),
        runStatus: "completed",
        ackedAt: ackLong,
        ackResult: "Completed full visual QA across light and dark modes.",
      }),
    ]

    const view = render(makeWorkspaceElement({ view: "week", occurrences }))

    const grid = view.getByTestId(tid.scheduleWeekGrid)
    const incBtn = grid.querySelector<HTMLButtonElement>(`button[data-testid="${tid.scheduleEvent("sch_inc")}"]`)!
    expect(incBtn.style.height).toBe("58px")
    expect(incBtn).toHaveTextContent("Morning digest")
    expect(incBtn).toHaveTextContent("09:30")
    expect(incBtn).not.toHaveTextContent("09:30 – 10:00")
    expect(incBtn).toHaveTextContent("Alli")

    const shortBtn = grid.querySelector<HTMLButtonElement>(`button[data-testid="${tid.scheduleEvent("sch_short")}"]`)!
    expect(shortBtn.style.height).toBe("58px")
    expect(shortBtn).toHaveTextContent("Quick check")
    expect(shortBtn).toHaveTextContent("11:00 – 11:05")
    expect(shortBtn).toHaveTextContent("Elwira")
    expect(shortBtn.querySelector('[data-schedule-ack-result="block"]')).toBeNull()

    const longBtn = grid.querySelector<HTMLButtonElement>(`button[data-testid="${tid.scheduleEvent("sch_long")}"]`)!
    expect(longBtn.style.height).toBe("88px")
    expect(longBtn).toHaveTextContent("Visual QA sweep")
    expect(longBtn).toHaveTextContent("13:00 – 14:30")
    expect(longBtn).toHaveTextContent("Alli")
    const ackPreview = longBtn.querySelector<HTMLElement>('[data-schedule-ack-result="block"]')!
    expect(ackPreview).toHaveTextContent("Completed full visual QA across light and dark modes.")
    expect(ackPreview).toHaveClass("min-h-0", "leading-snug")
    const creatorRow = Array.from(longBtn.querySelectorAll("span")).find(
      (el) => el.textContent === "Alli",
    )!.parentElement!
    expect(creatorRow).toHaveClass("leading-snug", "shrink-0")
    expect(creatorRow).not.toHaveClass("leading-none")
  })

  it("prompts users to ask a bot to schedule, supports single/multi-bot jump, and guides to My Bots when empty", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const multi = render(<Harness initialView="week" bots={[ALLI, ELWIRA]} onAskBot={onAskBot} />)
    await user.click(multi.getByTestId(tid.scheduleAskBot))
    await user.click(multi.getByRole("button", { name: "Elwira" }))
    expect(onAskBot).toHaveBeenCalledWith("bot_elwira")
    multi.unmount()

    const onAskSingle = vi.fn()
    const single = render(<Harness initialView="week" bots={[ALLI]} onAskBot={onAskSingle} />)
    await user.click(single.getByTestId(tid.scheduleAskBot))
    expect(onAskSingle).toHaveBeenCalledWith("bot_alli")
    single.unmount()

    const onOpenBots = vi.fn()
    const empty = render(<Harness initialView="week" bots={[]} onOpenBots={onOpenBots} />)
    await user.click(empty.getByTestId(tid.scheduleAskBot))
    expect(onOpenBots).toHaveBeenCalledOnce()
  })

  it("keeps the workspace and grid mounted with inline shimmer skeleton while refreshing a new date range", () => {
    const view = render(makeWorkspaceElement({ view: "week", bots: [ALLI], refreshing: true }))

    const page = view.getByTestId(tid.schedulePage)
    expect(page).toHaveAttribute("data-schedule-refreshing", "true")
    expect(view.getByTestId(tid.scheduleWeekGrid)).toBeInTheDocument()
    expect(view.getByRole("progressbar", { name: "Loading schedule range" })).toBeInTheDocument()
    expect(page.querySelector('[data-schedule-inline-skeleton="week"]')).not.toBeNull()

    view.rerender(makeWorkspaceElement({ view: "agenda", bots: [ALLI], refreshing: true }))

    expect(view.getByTestId(tid.scheduleAgenda)).toBeInTheDocument()
    expect(view.getByTestId(tid.schedulePage).querySelector('[data-schedule-inline-skeleton="agenda"]')).not.toBeNull()
  })

  it("supports mobile left/right swipe to switch next/previous day, ignores vertical drag, and suppresses click after swipe", () => {
    vi.useFakeTimers()
    try {
      const view = render(<Harness initialView="week" />)
      const surface = view.getByTestId(tid.scheduleWeekGrid).querySelector<HTMLElement>('[data-schedule-swipe-surface="true"]')!
      expect(surface).not.toBeNull()
      const restoreGeometry = mockElementGeometry(surface, { width: 390, height: 500, clientWidth: 390, clientHeight: 500 })

      const dayStrip = view.getByRole("tablist", { name: "Days of week" })
      const selectedTabDate = () => dayStrip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.textContent ?? ""
      expect(selectedTabDate()).toContain("25")

      const swipe = (target: HTMLElement, x1: number, y1: number, x2: number, y2: number, pointerId = 1) => {
        const base = { pointerId, pointerType: "touch", isPrimary: true }
        fireEvent.pointerDown(target, { ...base, clientX: x1, clientY: y1 })
        fireEvent.pointerMove(target, { ...base, clientX: x2, clientY: y2 })
        fireEvent.pointerUp(target, { ...base, clientX: x2, clientY: y2 })
      }
      const swipeAndSettle = (x1: number, y1: number, x2: number, y2: number) => {
        swipe(surface, x1, y1, x2, y2)
        act(() => { vi.advanceTimersByTime(250) })
      }

      swipeAndSettle(240, 180, 130, 184)
      expect(selectedTabDate()).toContain("26")

      swipeAndSettle(140, 180, 250, 182)
      expect(selectedTabDate()).toContain("25")

      swipeAndSettle(200, 180, 206, 260)
      expect(selectedTabDate()).toContain("25")

      const card = surface.querySelector<HTMLElement>(`[data-testid="${tid.scheduleEvent("sch_1")}"]`)!
      expect(card).not.toBeNull()
      swipe(card, 240, 160, 150, 162, 2)
      fireEvent.click(card)
      expect(view.queryByTestId(tid.scheduleDetailSheet)).toBeNull()
      act(() => { vi.advanceTimersByTime(250) })
      expect(selectedTabDate()).toContain("26")

      restoreGeometry()
    } finally {
      vi.useRealTimers()
    }
  })

  it("renders concrete month/day/year titles in Agenda for dates past Tomorrow", () => {
    const view = render(<Harness initialView="agenda" />)
    const agenda = view.getByTestId(tid.scheduleAgenda)
    const headings = Array.from(agenda.querySelectorAll("h2")).map((node) => node.textContent ?? "")
    expect(headings.length).toBeGreaterThan(0)
    expect(headings.every((title) => title.includes("2026"))).toBe(true)
  })

  it("offers Ask bot to update or cancel in the read-only detail sheet and passes a prefilled prompt", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const view = render(<Harness initialView="agenda" onAskBot={onAskBot} />)

    await user.click(view.getByTestId(tid.scheduleEvent("sch_1")))
    const askBtn = view.getByRole("button", { name: "Ask Alli to update or cancel" })
    await user.click(askBtn)

    expect(onAskBot).toHaveBeenCalledOnce()
    expect(onAskBot.mock.calls[0]?.[0]).toBe("bot_alli")
    expect(onAskBot.mock.calls[0]?.[1]).toContain("Daily standup summary")
  })

  it("cascades staggered overlaps and opens an overflow popover for 3+ simultaneous week tasks", async () => {
    const user = setupUser()
    const start0930 = new Date(2026, 10, 25, 9, 30).toISOString()
    const ack1320 = new Date(2026, 10, 25, 13, 20).toISOString()
    const start1000 = new Date(2026, 10, 25, 10, 0).toISOString()
    const ack1330 = new Date(2026, 10, 25, 13, 30).toISOString()
    const start1500 = new Date(2026, 10, 26, 15, 0).toISOString()
    const daily = { recurring: true, label: "Daily" }

    const occurrences: ScheduleOccurrenceItem[] = [
      makeTaskOccurrence("long_a", "每日早报巡检", start0930, ALLI, { // cjk-fixture
        ...daily,
        runStatus: "completed",
        ackedAt: ack1320,
        ackResult: "2026-12-03 已完成全量检查",
      }),
      makeTaskOccurrence("long_b", "每日代码审计", start1000, ELWIRA, { // cjk-fixture
        ...daily,
        runStatus: "completed",
        ackedAt: ack1330,
        ackResult: "已发汇总到群里",
      }),
      makeTaskOccurrence("dense_1", "站会同步", start1500, ALLI, daily), // cjk-fixture
      makeTaskOccurrence("dense_2", "构建巡检", start1500, ELWIRA, daily), // cjk-fixture
      makeTaskOccurrence("dense_3", "发布门禁", start1500, ALLI, daily), // cjk-fixture
      makeTaskOccurrence("dense_4", "日报归档", start1500, ELWIRA, daily), // cjk-fixture
    ]

    const view = render(makeWorkspaceElement({ view: "week", occurrences }))

    const grid = view.getByTestId(tid.scheduleWeekGrid)
    const longBBtn = grid.querySelector<HTMLButtonElement>(`button[data-testid="${tid.scheduleEvent("long_b")}"]`)!
    expect(longBBtn).toHaveAttribute("data-schedule-cascade-depth", "1")

    const overflowTrigger = grid.querySelector<HTMLButtonElement>("[data-schedule-overflow-trigger]")!
    expect(overflowTrigger).not.toBeNull()
    expect(overflowTrigger).toHaveTextContent("+3")

    await user.click(overflowTrigger)
    const hiddenItem = await view.findByRole("button", { name: /发布门禁/ })
    await user.click(hiddenItem)

    const sheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toBeInTheDocument()
    expect(sheet).toHaveTextContent("发布门禁")
  })

  it("offers Ask bot to re-link chat when the bound source message is inaccessible", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const view = render(<Harness initialView="agenda" onAskBot={onAskBot} />)

    await user.click(view.getByTestId(tid.scheduleEvent("sch_2")))
    const relinkBtn = view.getByRole("button", { name: "Ask Elwira to pick a new chat" })
    await user.click(relinkBtn)

    expect(onAskBot).toHaveBeenCalledOnce()
    expect(onAskBot.mock.calls[0]?.[0]).toBe("bot_elwira")
    expect(onAskBot.mock.calls[0]?.[1]).toContain("Archived thread reminder")
  })

  it("groups schedule/task fields separately from execution status and keeps inline notice icons", async () => {
    const user = setupUser()
    const startAt = new Date(2026, 10, 25, 9, 30).toISOString()
    const ackedAt = new Date(2026, 10, 25, 9, 34).toISOString()
    const occurrence = makeTaskOccurrence("sch_hier", "Daily summary check", startAt, ALLI, {
      endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
      runStatus: "completed",
      ackedAt,
      recurring: true,
      label: "Daily",
    })
    const secondSameDay = makeTaskOccurrence(
      "sch_second",
      "Evening digest",
      new Date(2026, 10, 25, 18, 0).toISOString(),
      ELWIRA,
      { runStatus: "dispatched" },
    )
    secondSameDay.event.sourceMessage = { messageId: "msg_hidden", accessible: false }

    const assertCardHierarchy = (card: Element) => {
      const taskChunk = card.querySelector('[data-slot="schedule-agenda-task"]')!
      const header = taskChunk.querySelector('[data-slot="schedule-agenda-header"]')!
      const source = taskChunk.querySelector('[data-slot="schedule-agenda-source"]')!
      const execution = card.querySelector('[data-slot="schedule-agenda-execution"]')!
      const footer = execution.querySelector('[data-slot="schedule-agenda-footer"]')!
      expect(taskChunk).not.toBeNull()
      expect(header).not.toBeNull()
      expect(source).not.toBeNull()
      expect(execution).not.toBeNull()
      expect(footer).not.toBeNull()
      expect(header).toHaveTextContent("09:30 – 09:34")
      expect(header).toHaveTextContent("Daily")
      expect(header).toHaveTextContent("Alli")
      expect(source).toHaveTextContent("Linked chat")
      expect(footer).toHaveTextContent("Completed")
      expect(footer).not.toHaveTextContent("Daily")
      expect(footer).not.toHaveTextContent("Linked chat")
    }

    const agendaView = render(
      makeWorkspaceElement({ view: "agenda", bots: [ALLI, ELWIRA], occurrences: [occurrence, secondSameDay] }),
    )
    const firstCard = agendaView.getByTestId(tid.scheduleEvent("sch_hier"))
    assertCardHierarchy(firstCard)
    expect(firstCard.className).toContain("gap-2.5")
    expect(firstCard.parentElement?.parentElement?.className).toContain("gap-5")

    const degradedCard = agendaView.getByTestId(tid.scheduleEvent("sch_second"))
    expect(degradedCard.querySelector('[data-slot="schedule-agenda-source"]')).toBeNull()
    expect(degradedCard.querySelector('[data-slot="schedule-agenda-footer"]')).toHaveTextContent("Running")

    const notice = agendaView.getByRole("note", { name: "How schedules are managed" })
    const noticeText = notice.querySelector("p")!
    expect(noticeText.className).not.toMatch(/\bflex\b/)
    expect(noticeText.querySelector("svg")?.getAttribute("class")).toContain("inline-block")

    await user.click(degradedCard)
    const statusBox = agendaView.getByTestId(tid.scheduleDetailSheet).querySelector('[role="status"]')!
    expect(statusBox.className).toContain("flex-col")
    const headingSpan = statusBox.firstElementChild!
    expect(headingSpan.className).not.toMatch(/\bflex\b/)
    expect(headingSpan.querySelector("svg")?.getAttribute("class")).toContain("inline-block")
    expect(headingSpan).toHaveTextContent("Chat unavailable")
    agendaView.unmount()

    const weekView = render(makeWorkspaceElement({ view: "week", bots: [ALLI], occurrences: [occurrence] }))
    const weekMobileHeaders = weekView.container.querySelectorAll('[data-slot="schedule-agenda-header"]')
    expect(weekMobileHeaders.length).toBeGreaterThanOrEqual(1)
    const mobileCard = weekMobileHeaders[0]!.closest('[data-testid^="community-schedule-event-"]')!
    assertCardHierarchy(mobileCard)
    expect(mobileCard.className).toContain("gap-2.5")
    expect(mobileCard.parentElement?.className).toContain("gap-5")
    weekView.unmount()
  })

  it("renders starter schedule catalog on empty desktop week view with inline multi-bot picker and fixes 0-bot agenda copy", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const catalogView = render(makeWorkspaceElement({ view: "week", occurrences: [], onAskBot }))
    expect(catalogView.container.querySelector('[data-slot="schedule-empty-catalog"]')).not.toBeNull()
    await user.click(catalogView.getByRole("button", { name: /Daily summary/i }))
    expect(onAskBot).not.toHaveBeenCalled()
    await user.click(catalogView.getByRole("button", { name: "Elwira" }))
    expect(onAskBot).toHaveBeenCalledWith("bot_elwira", expect.stringContaining("daily summary"))
    await user.click(catalogView.getByRole("button", { name: /Morning project check/i }))
    await user.click(catalogView.getByRole("button", { name: "Elwira" }))
    expect(onAskBot).toHaveBeenLastCalledWith("bot_elwira", expect.stringContaining("open tasks and flag blockers"))
    catalogView.unmount()

    const onOpenBots = vi.fn()
    const zeroBotAgenda = render(
      makeWorkspaceElement({ view: "agenda", bots: [], botsLoading: false, occurrences: [], onOpenBots }),
    )
    expect(zeroBotAgenda.queryByText(/Ask a bot to set up a schedule/i)).toBeNull()
    expect(zeroBotAgenda.getByTestId(tid.scheduleAskBot)).toHaveTextContent("Create a bot")
    await user.click(zeroBotAgenda.getByTestId(tid.scheduleAskBot))
    expect(onOpenBots).toHaveBeenCalledOnce()
    zeroBotAgenda.unmount()

    const loadingBotsAgenda = render(
      makeWorkspaceElement({ view: "agenda", bots: [], botsLoading: true, occurrences: [], onOpenBots }),
    )
    expect(loadingBotsAgenda.queryByRole("button", { name: "Create a bot" })).toBeNull()
    loadingBotsAgenda.unmount()
  })

  it("cancels active week day swipe on direct lostpointercapture while ignoring bubbled child events", () => {
    const view = render(<Harness initialView="week" />)
    const surface = view.container.querySelector<HTMLElement>('[data-schedule-swipe-surface="true"]')!
    expect(surface).not.toBeNull()
    const restoreGeometry = mockElementGeometry(surface, { width: 390, height: 600, clientWidth: 390, clientHeight: 600 })
    try {
      surface.setPointerCapture = vi.fn()
      surface.releasePointerCapture = vi.fn()
      surface.hasPointerCapture = vi.fn(() => false)

      const track = surface.firstElementChild as HTMLElement
      const child = track.firstElementChild as HTMLElement

      fireEvent.pointerDown(surface, { pointerType: "touch", isPrimary: true, pointerId: 3, clientX: 220, clientY: 100 })
      fireEvent.pointerMove(surface, { pointerType: "touch", isPrimary: true, pointerId: 3, clientX: 140, clientY: 100 })
      expect(surface.setPointerCapture).toHaveBeenCalledWith(3)
      expect(track.style.transform).toContain("translate3d(-80px, 0, 0)")

      // Bubbled lostpointercapture from a descendant must NOT cancel the swipe.
      const bubbled = new Event("lostpointercapture", { bubbles: true })
      Object.defineProperty(bubbled, "pointerId", { value: 3 })
      fireEvent(child, bubbled)
      fireEvent.pointerMove(surface, { pointerType: "touch", isPrimary: true, pointerId: 3, clientX: 120, clientY: 100 })
      expect(track.style.transform).toContain("translate3d(-100px, 0, 0)")

      // Direct lostpointercapture cancels and settles the swipe back to 0px.
      const direct = new Event("lostpointercapture", { bubbles: true })
      Object.defineProperty(direct, "pointerId", { value: 3 })
      fireEvent(surface, direct)
      expect(track.style.transform).toBe("translate3d(0px, 0, 0)")
    } finally {
      restoreGeometry()
      view.unmount()
    }
  })

  it("pairs mobile day strip role=tablist tabs with role=tabpanel via aria-controls and aria-labelledby", () => {
    const view = render(<Harness initialView="week" />)
    try {
      const tablist = view.container.querySelector('[role="tablist"][aria-label="Days of week"]')
      expect(tablist).not.toBeNull()
      const tabs = Array.from(tablist!.querySelectorAll<HTMLElement>('[role="tab"]'))
      expect(tabs).toHaveLength(7)
      const selectedTab = tabs.find((tab) => tab.getAttribute("aria-selected") === "true")
      expect(selectedTab).toBeDefined()
      const panelId = selectedTab!.getAttribute("aria-controls")
      expect(panelId).toBeTruthy()
      for (const tab of tabs) {
        expect(tab.id).toBeTruthy()
        expect(tab.getAttribute("aria-controls")).toBe(panelId)
      }
      const panel = view.container.querySelector<HTMLElement>(`#${CSS.escape(panelId!)}[role="tabpanel"]`)
      expect(panel).not.toBeNull()
      expect(panel!.getAttribute("aria-labelledby")).toBe(selectedTab!.id)
    } finally {
      view.unmount()
    }
  })

  it("renders neutral Private chat without warning or pick-new-chat CTA for viewer-hidden healthy chats", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const privateOcc = makeTaskOccurrence(
      "sch_priv_ok",
      "Bot-to-bot ops sync",
      new Date(2026, 10, 25, 10, 30).toISOString(),
      ALLI,
      { runStatus: "dispatched", recurring: true, label: "Daily" },
    )
    privateOcc.event.sourceMessage = {
      messageId: "msg_priv_ok",
      accessible: false,
      status: "inaccessible",
      deliveryStatus: "ready",
    }

    // Agenda view: neutral Private chat pill, zero amber row tint, zero warning badge
    const agendaView = render(
      makeWorkspaceElement({ view: "agenda", bots: [ALLI], occurrences: [privateOcc], onAskBot }),
    )
    const row = agendaView.getByTestId(tid.scheduleEvent("sch_priv_ok"))
    expect(row.className).not.toContain("bg-warning")
    expect(row.querySelector('[data-slot="schedule-private-chat-pill"]')).toHaveTextContent("Private chat")
    expect(row).not.toHaveTextContent("Chat unavailable")
    expect(row).not.toHaveTextContent("paused")

    await user.click(row)
    const sheet = agendaView.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toHaveTextContent("Private chat")
    expect(sheet).toHaveTextContent("You aren’t in this chat. Alli still posts here on schedule.")
    expect(sheet).not.toHaveTextContent("paused")
    const updateBtn = agendaView.getByRole("button", { name: "Ask Alli to update or cancel" })
    expect(agendaView.queryByRole("button", { name: /pick a new chat/i })).toBeNull()
    await user.click(updateBtn)
    expect(onAskBot).toHaveBeenCalledWith("bot_alli", expect.stringContaining("update or cancel"))
    agendaView.unmount()

    // Week grid: calm scheduled block, zero warning alert icon
    const weekView = render(
      makeWorkspaceElement({ view: "week", bots: [ALLI], occurrences: [privateOcc], onAskBot }),
    )
    const weekCards = weekView.getAllByTestId(tid.scheduleEvent("sch_priv_ok"))
    for (const card of weekCards) {
      expect(card.className).not.toContain("eventBlockAttention")
      expect(card.className).not.toContain("bg-warning")
      expect(card.querySelector('[aria-label="Attention needed"]')).toBeNull()
    }
    weekView.unmount()
  })

  it("shows amber warning beside clickable ChannelPill on readable Branch 3/4 and Branch 5 deleted", async () => {
    const user = setupUser()
    const onOpenSource = vi.fn()
    const onAskBot = vi.fn()

    const roOcc = makeTaskOccurrence(
      "sch_ro_readable",
      "Release status broadcast",
      new Date(2026, 10, 25, 15, 0).toISOString(),
      ALLI,
      { runStatus: "blocked_access", recurring: true, label: "Daily" },
    )
    roOcc.event.sourceMessage = {
      messageId: "msg_ro",
      accessible: true,
      status: "accessible",
      deliveryStatus: "cannot_post",
      channelLabel: "/Acme#1024/announcements#8",
      channelId: "ch_ann",
      serverId: "srv_acme",
      seq: 8,
    }

    const lostReadableOcc = makeTaskOccurrence(
      "sch_lost_readable",
      "Ops check",
      new Date(2026, 10, 25, 16, 0).toISOString(),
      ELWIRA,
      { runStatus: "scheduled" },
    )
    lostReadableOcc.event.sourceMessage = {
      messageId: "msg_ops",
      accessible: true,
      status: "accessible",
      deliveryStatus: "lost_access",
      channelLabel: "/Acme#1024/ops#12",
      channelId: "ch_ops",
      serverId: "srv_acme",
      seq: 12,
    }

    const deletedOcc = makeTaskOccurrence(
      "sch_del",
      "Weekly QA checklist",
      new Date(2026, 10, 25, 17, 0).toISOString(),
      ELWIRA,
      { runStatus: "blocked_access" },
    )
    deletedOcc.event.sourceMessage = {
      messageId: "msg_del",
      accessible: false,
      status: "deleted",
      deliveryStatus: "message_deleted",
    }

    const view = render(
      makeWorkspaceElement({
        view: "agenda",
        bots: [ALLI, ELWIRA],
        occurrences: [roOcc, lostReadableOcc, deletedOcc],
        onOpenSource,
        onAskBot,
      }),
    )

    // Branch 4 viewer-readable: shows single deduped "Can’t post" badge + amber warning alongside clickable ChannelPill
    const roRow = view.getByTestId(tid.scheduleEvent("sch_ro_readable"))
    expect(roRow.className).toContain("bg-warning")
    expect(roRow.querySelectorAll('[data-slot="badge"]')).toHaveLength(2)
    await user.click(roRow)
    const sheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toHaveTextContent("Can’t post here")
    expect(sheet).toHaveTextContent("This chat is archived or read-only for Alli.")
    const pill = view.getByTestId(tid.scheduleSourceLink)
    expect(pill).toHaveTextContent("announcements")
    await user.click(pill)
    expect(onOpenSource).toHaveBeenCalledWith(expect.objectContaining({ channelId: "ch_ann", seq: 8 }))

    // Branch 3 viewer-readable: shows amber "Chat unavailable" warning alongside clickable ChannelPill
    await user.click(view.getByTestId(tid.scheduleEvent("sch_lost_readable")))
    expect(view.getByTestId(tid.scheduleDetailSheet)).toHaveTextContent(
      "Elwira lost access to this chat, or it was deleted.",
    )
    expect(view.getByTestId(tid.scheduleSourceLink)).toHaveTextContent("ops")
    expect(view.getByRole("button", { name: "Ask Elwira to pick a new chat" })).toBeInTheDocument()

    // Branch 5 deleted anchor: explicit deleted warning, no link pill, deduped badge
    await user.click(view.getByTestId(tid.scheduleEvent("sch_del")))
    const delSheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(delSheet).toHaveTextContent("Message deleted")
    expect(delSheet).toHaveTextContent("The original message was deleted.")
    expect(view.queryByTestId(tid.scheduleSourceLink)).toBeNull()
    expect(view.getByRole("button", { name: "Ask Elwira to pick a new chat" })).toBeInTheDocument()
    view.unmount()
  })

  it("renders rolling [anchor - 2, anchor + 4] Sunday week and keeps the window fixed on in-window day taps", async () => {
    const user = setupUser()
    const sunday = new Date(2026, 11, 27)
    const onAnchorDateChange = vi.fn()
    const view = render(
      makeWorkspaceElement({
        view: "week",
        anchorDate: sunday,
        onAnchorDateChange,
        occurrences: [
          makeTaskOccurrence("sun_task", "Sunday digest", new Date(2026, 11, 27, 9, 0).toISOString(), ALLI),
        ],
      }),
    )

    const dayStrip = view.getByRole("tablist", { name: "Days of week" })
    const dayNumbers = Array.from(dayStrip.querySelectorAll<HTMLElement>('[role="tab"]')).map((tab) =>
      tab.textContent?.replace(/\D+/g, ""),
    )
    expect(dayNumbers).toEqual(["25", "26", "27", "28", "29", "30", "31"])

    const thursdayTab = dayStrip.querySelectorAll<HTMLElement>('[role="tab"]')[6]!
    await user.click(thursdayTab)
    expect(thursdayTab).toHaveAttribute("aria-selected", "true")
    expect(onAnchorDateChange).not.toHaveBeenCalled()
    view.unmount()
  })

  it("shows Next scheduled and Last scheduled jump cards for outside-range schedules respecting bot filter", async () => {
    const user = setupUser()
    const onAnchorDateChange = vi.fn()
    const nextIso = new Date(2026, 11, 12, 9, 30).toISOString()
    const pastIso = new Date(2026, 10, 10, 14, 0).toISOString()

    const upcomingEvent: ScheduleEventItem = {
      id: "ev_next",
      title: "Release readiness check",
      creator: ALLI,
      startAt: nextIso,
      durationMinutes: 30,
      endAt: null,
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: true, label: "Weekly", nextRunAt: nextIso },
      sourceMessage: { messageId: "msg_next", accessible: true },
    }
    const pastEvent: ScheduleEventItem = {
      id: "ev_past",
      title: "One-time migration reminder",
      creator: ELWIRA,
      startAt: pastIso,
      durationMinutes: 30,
      endAt: null,
      timeZone: "Asia/Shanghai",
      recurrence: { recurring: false, label: "One-time", nextRunAt: null },
      sourceMessage: { messageId: "msg_past", accessible: true },
      lastExecution: { status: "completed", scheduledAt: pastIso },
    }

    const nextView = render(
      makeWorkspaceElement({
        view: "week",
        occurrences: [],
        events: [upcomingEvent, pastEvent],
        onAnchorDateChange,
      }),
    )
    expect(nextView.container.querySelector('[data-slot="schedule-range-jump"]')).toHaveAttribute(
      "data-jump-kind",
      "next",
    )
    expect(nextView.getByText("Next scheduled:")).toBeInTheDocument()
    expect(nextView.getByText("Release readiness check")).toBeInTheDocument()
    await user.click(nextView.getByRole("button", { name: "Jump" }))
    expect(onAnchorDateChange).toHaveBeenCalledTimes(1)
    expect(onAnchorDateChange.mock.calls[0]?.[0]?.getDate()).toBe(12)
    nextView.unmount()

    // Filtering to Elwira only has the past one-time schedule -> Last scheduled jump
    const onJumpPast = vi.fn()
    const pastView = render(
      makeWorkspaceElement({
        view: "agenda",
        selectedBotId: ELWIRA.id,
        occurrences: [],
        events: [upcomingEvent, pastEvent],
        onAnchorDateChange: onJumpPast,
      }),
    )
    expect(pastView.container.querySelector('[data-slot="schedule-range-jump"]')).toHaveAttribute(
      "data-jump-kind",
      "last",
    )
    expect(pastView.getByText("Last scheduled:")).toBeInTheDocument()
    await user.click(pastView.getByRole("button", { name: "Jump" }))
    expect(onJumpPast).toHaveBeenCalledTimes(1)
    expect(onJumpPast.mock.calls[0]?.[0]?.getDate()).toBe(10)
    pastView.unmount()
  })

  it("uses plain compact copy for degraded schedule badges and hides badge on neutral Private chat", () => {
    const lostView = render(
      <ScheduleSourceStatusBadge
        source={{ messageId: "m-lost", accessible: false, deliveryStatus: "lost_access" }}
        compact
      />,
    )
    expect(lostView.getByText("No chat")).toBeInTheDocument()
    lostView.unmount()

    const delView = render(
      <ScheduleSourceStatusBadge
        source={{ messageId: "m-del", accessible: false, status: "deleted", deliveryStatus: "message_deleted" }}
        compact
      />,
    )
    expect(delView.getByText("Deleted")).toBeInTheDocument()
    delView.unmount()

    const privView = render(
      <ScheduleSourceStatusBadge
        source={{ messageId: "m-priv", accessible: false, status: "inaccessible", deliveryStatus: "ready" }}
      />,
    )
    expect(privView.container).toBeEmptyDOMElement()
    privView.unmount()
  })

  it("falls back to lost_access warning when a live bound-message fetch returns unavailable", async () => {
    const user = setupUser()
    const occ = makeTaskOccurrence(
      "sch_gone_live",
      "Daily triage",
      new Date(2026, 10, 25, 11, 0).toISOString(),
      ALLI,
      { runStatus: "scheduled" },
    )
    occ.event.sourceMessage = {
      messageId: "msg_gone_live",
      accessible: true,
      status: "accessible",
      deliveryStatus: "ready",
      channelLabel: "/Acme#1024/engineering#9",
      channelId: "ch_eng",
      serverId: "srv_acme",
      seq: 9,
    }
    const unavailable: ScheduleBoundMessageState = { status: "unavailable", message: null }
    const view = render(
      makeWorkspaceElement({
        view: "agenda",
        bots: [ALLI],
        occurrences: [occ],
        boundMessage: unavailable,
        onAskBot: vi.fn(),
      }),
    )

    await user.click(view.getByTestId(tid.scheduleEvent("sch_gone_live")))
    const sheet = view.getByTestId(tid.scheduleDetailSheet)
    expect(sheet).toHaveTextContent("Chat unavailable")
    expect(sheet).toHaveTextContent("Alli lost access to this chat, or it was deleted.")
    expect(view.queryByTestId(tid.scheduleSourceLink)).toBeNull()
    expect(view.getByRole("button", { name: "Ask Alli to update or cancel" })).toBeInTheDocument()
    view.unmount()
  })

  it("renders single-line degraded week alert icon and Empty message for empty ready bound message", async () => {
    const user = setupUser()
    const start = new Date(2026, 10, 25, 11, 0)
    const end = new Date(2026, 10, 25, 11, 30)
    const shortDegraded = makeTaskOccurrence(
      "sch_short_degraded",
      "Brief blocked check",
      start.toISOString(),
      ALLI,
      { endAt: end.toISOString(), runStatus: "blocked_access" },
    )
    shortDegraded.event.durationMinutes = 30
    const emptyBound: ScheduleBoundMessageState = {
      status: "ready",
      message: {
        id: "msg_empty_bound",
        authorId: "usr_1",
        authorName: "Alice",
        authorAvatar: "A",
        content: "",
        attachments: [],
        createdAt: start.toISOString(),
      },
    }
    const view = render(
      makeWorkspaceElement({
        view: "week",
        bots: [ALLI],
        occurrences: [shortDegraded],
        boundMessage: emptyBound,
      }),
    )

    const blocks = view.getAllByTestId(tid.scheduleEvent("sch_short_degraded"))
    const weekBlock = blocks.find((el) => el.querySelector('[aria-label="Attention needed"]'))
    expect(weekBlock).toBeDefined()
    await user.click(weekBlock!)
    expect(view.getByTestId(tid.scheduleDetailSheet)).toHaveTextContent("Empty message")
    view.unmount()
  })
})
