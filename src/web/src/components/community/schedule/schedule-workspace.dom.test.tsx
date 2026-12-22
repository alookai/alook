import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, mockElementGeometry, render, setupUser } from "@/test/react-dom-harness"
import type {
  ScheduleActor,
  ScheduleBoundMessageState,
  ScheduleOccurrenceItem,
  ScheduleViewMode,
} from "./schedule-types"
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
  onAskBot?: (botId: string, prompt?: string) => void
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
      onAskBot={onAskBot}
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
    expect(view.getByText("Original message is unavailable")).toBeInTheDocument()
    expect(view.getAllByText("Can't post").length).toBeGreaterThan(0)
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
      <ScheduleWorkspace
        view="agenda"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI, ELWIRA]}
        occurrences={[completedOccurrence, upcomingOccurrence, elwiraOccurrence]}
      />,
    )
    expect(view.getByText("Completed")).toBeInTheDocument()
    const previews = view.container.querySelectorAll('[data-schedule-ack-result="preview"]')
    expect(previews).toHaveLength(1)
    expect(previews[0]).toHaveTextContent(ackResult)

    const dots = Array.from(view.container.querySelectorAll<HTMLElement>("[data-schedule-bot-dot]"))
    const distinctHues = new Set(dots.map((dot) => dot.dataset.scheduleBotHue))
    expect(distinctHues.size).toBeGreaterThanOrEqual(2)

    const sch1Rows = view.getAllByTestId(tid.scheduleEvent("sch_1"))
    expect(sch1Rows[0]).toHaveTextContent("09:30 – 09:34")
    expect(sch1Rows[1]).toHaveTextContent("09:30")
    expect(sch1Rows[1]).not.toHaveTextContent("09:30 – 10:00")
    await user.click(sch1Rows[0]!)
    const sheet = view.getByTestId(tid.scheduleDetailSheet)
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
      {
        occurrenceKey: `sch_inc:${startInc}`,
        eventId: "sch_inc",
        startAt: startInc,
        endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
        runStatus: "dispatched",
        event: {
          id: "sch_inc",
          title: "Morning digest",
          creator: ALLI,
          startAt: startInc,
          durationMinutes: 30,
          endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
          timeZone: "Asia/Shanghai",
          recurrence: { recurring: false, label: "One-time" },
          sourceMessage: { messageId: "m1", accessible: true },
        },
      },
      {
        occurrenceKey: `sch_short:${startShort}`,
        eventId: "sch_short",
        startAt: startShort,
        endAt: new Date(2026, 10, 25, 11, 30).toISOString(),
        runStatus: "completed",
        ackedAt: ackShort,
        ackResult: "Quick check passed.",
        event: {
          id: "sch_short",
          title: "Quick check",
          creator: ELWIRA,
          startAt: startShort,
          durationMinutes: 30,
          endAt: new Date(2026, 10, 25, 11, 30).toISOString(),
          timeZone: "Asia/Shanghai",
          recurrence: { recurring: false, label: "One-time" },
          sourceMessage: { messageId: "m2", accessible: true },
        },
      },
      {
        occurrenceKey: `sch_long:${startLong}`,
        eventId: "sch_long",
        startAt: startLong,
        endAt: new Date(2026, 10, 25, 13, 30).toISOString(),
        runStatus: "completed",
        ackedAt: ackLong,
        ackResult: "Completed full visual QA across light and dark modes.",
        event: {
          id: "sch_long",
          title: "Visual QA sweep",
          creator: ALLI,
          startAt: startLong,
          durationMinutes: 30,
          endAt: new Date(2026, 10, 25, 13, 30).toISOString(),
          timeZone: "Asia/Shanghai",
          recurrence: { recurring: false, label: "One-time" },
          sourceMessage: { messageId: "m3", accessible: true },
        },
      },
    ]

    const view = render(
      <ScheduleWorkspace
        view="week"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI, ELWIRA]}
        occurrences={occurrences}
      />,
    )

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
    expect(longBtn.querySelector('[data-schedule-ack-result="block"]')).toHaveTextContent(
      "Completed full visual QA across light and dark modes.",
    )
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
    const view = render(
      <ScheduleWorkspace
        view="week"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI]}
        occurrences={makeFixtureOccurrences()}
        refreshing
      />,
    )

    const page = view.getByTestId(tid.schedulePage)
    expect(page).toHaveAttribute("data-schedule-refreshing", "true")
    expect(view.getByTestId(tid.scheduleWeekGrid)).toBeInTheDocument()
    expect(view.getByRole("progressbar", { name: "Loading schedule range" })).toBeInTheDocument()
    expect(page.querySelector('[data-schedule-inline-skeleton="week"]')).not.toBeNull()

    view.rerender(
      <ScheduleWorkspace
        view="agenda"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI]}
        occurrences={makeFixtureOccurrences()}
        refreshing
      />,
    )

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
      const selectedTabDate = () => {
        const selected = dayStrip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        return selected?.textContent ?? ""
      }
      expect(selectedTabDate()).toContain("25")

      const pointer = (type: "pointerDown" | "pointerMove" | "pointerUp", clientX: number, clientY: number) => {
        fireEvent[type](surface, {
          pointerId: 1,
          pointerType: "touch",
          isPrimary: true,
          clientX,
          clientY,
        })
      }

      pointer("pointerDown", 240, 180)
      pointer("pointerMove", 130, 184)
      pointer("pointerUp", 130, 184)
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(selectedTabDate()).toContain("26")

      pointer("pointerDown", 140, 180)
      pointer("pointerMove", 250, 182)
      pointer("pointerUp", 250, 182)
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(selectedTabDate()).toContain("25")

      pointer("pointerDown", 200, 180)
      pointer("pointerMove", 206, 260)
      pointer("pointerUp", 206, 260)
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(selectedTabDate()).toContain("25")

      const card = surface.querySelector<HTMLElement>(`[data-testid="${tid.scheduleEvent("sch_1")}"]`)!
      expect(card).not.toBeNull()
      fireEvent.pointerDown(card, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 240, clientY: 160 })
      fireEvent.pointerMove(card, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 150, clientY: 162 })
      fireEvent.pointerUp(card, { pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 150, clientY: 162 })
      fireEvent.click(card)
      expect(view.queryByTestId(tid.scheduleDetailSheet)).toBeNull()
      act(() => {
        vi.advanceTimersByTime(250)
      })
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
    const makeTask = (
      id: string,
      title: string,
      startAt: string,
      creator: ScheduleActor,
      extra?: { runStatus?: "scheduled" | "completed"; ackedAt?: string; ackResult?: string },
    ): ScheduleOccurrenceItem => ({
      occurrenceKey: `${id}:${startAt}`,
      eventId: id,
      startAt,
      endAt: null,
      runStatus: extra?.runStatus ?? "scheduled",
      ackedAt: extra?.ackedAt ?? null,
      ackResult: extra?.ackResult ?? null,
      event: {
        id,
        title,
        creator,
        startAt,
        durationMinutes: 30,
        endAt: null,
        timeZone: "Asia/Shanghai",
        recurrence: { recurring: true, label: "Daily" },
        sourceMessage: { messageId: `msg_${id}`, accessible: true },
      },
    })

    const occurrences: ScheduleOccurrenceItem[] = [
      makeTask("long_a", "每日早报巡检", start0930, ALLI, {
        runStatus: "completed",
        ackedAt: ack1320,
        ackResult: "2026-12-03 已完成全量检查",
      }),
      makeTask("long_b", "每日代码审计", start1000, ELWIRA, {
        runStatus: "completed",
        ackedAt: ack1330,
        ackResult: "已发汇总到群里",
      }),
      makeTask("dense_1", "站会同步", start1500, ALLI),
      makeTask("dense_2", "构建巡检", start1500, ELWIRA),
      makeTask("dense_3", "发布门禁", start1500, ALLI),
      makeTask("dense_4", "日报归档", start1500, ELWIRA),
    ]

    const view = render(
      <ScheduleWorkspace
        view="week"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI, ELWIRA]}
        occurrences={occurrences}
      />,
    )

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
    const relinkBtn = view.getByRole("button", { name: "Ask Elwira to re-link chat" })
    await user.click(relinkBtn)

    expect(onAskBot).toHaveBeenCalledOnce()
    expect(onAskBot.mock.calls[0]?.[0]).toBe("bot_elwira")
    expect(onAskBot.mock.calls[0]?.[1]).toContain("Archived thread reminder")
  })

  it("places time and bot identity in the top header and source msgref plus cadence/status in the bottom footer for Agenda and mobile Week cards", () => {
    const startAt = new Date(2026, 10, 25, 9, 30).toISOString()
    const ackedAt = new Date(2026, 10, 25, 9, 34).toISOString()
    const occurrence: ScheduleOccurrenceItem = {
      occurrenceKey: `sch_hier:${startAt}`,
      eventId: "sch_hier",
      startAt,
      endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
      runStatus: "completed",
      ackedAt,
      event: {
        id: "sch_hier",
        title: "Daily summary check",
        creator: ALLI,
        startAt,
        durationMinutes: 30,
        endAt: new Date(2026, 10, 25, 10, 0).toISOString(),
        timeZone: "Asia/Shanghai",
        recurrence: { recurring: true, label: "Daily" },
        sourceMessage: {
          messageId: "m_hier",
          accessible: true,
        },
      },
    }

    const assertCardHierarchy = (card: Element) => {
      const header = card.querySelector('[data-slot="schedule-agenda-header"]')!
      const footer = card.querySelector('[data-slot="schedule-agenda-footer"]')!
      expect(header).not.toBeNull()
      expect(footer).not.toBeNull()
      expect(header).toHaveTextContent("09:30 – 09:34")
      expect(header).toHaveTextContent("Alli")
      expect(footer).toHaveTextContent("Daily")
      expect(footer).toHaveTextContent("Completed")
      expect(footer).toHaveTextContent("Linked chat")
    }

    const agendaView = render(
      <ScheduleWorkspace
        view="agenda"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI]}
        occurrences={[occurrence]}
      />,
    )
    assertCardHierarchy(agendaView.getByTestId(tid.scheduleEvent("sch_hier")))
    agendaView.unmount()

    const weekView = render(
      <ScheduleWorkspace
        view="week"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI]}
        occurrences={[occurrence]}
      />,
    )
    const weekMobileCards = weekView.container.querySelectorAll(`[data-slot="schedule-agenda-header"]`)
    expect(weekMobileCards.length).toBeGreaterThanOrEqual(1)
    assertCardHierarchy(weekMobileCards[0]!.parentElement!)
  })

  it("renders starter schedule catalog on empty desktop week view with inline multi-bot picker and fixes 0-bot agenda copy", async () => {
    const user = setupUser()
    const onAskBot = vi.fn()
    const catalogView = render(
      <ScheduleWorkspace
        view="week"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[ALLI, ELWIRA]}
        occurrences={[]}
        onAskBot={onAskBot}
      />,
    )
    expect(catalogView.container.querySelector('[data-slot="schedule-empty-catalog"]')).not.toBeNull()
    await user.click(catalogView.getByRole("button", { name: /Daily standup digest/i }))
    expect(onAskBot).not.toHaveBeenCalled()
    await user.click(catalogView.getByRole("button", { name: "Elwira" }))
    expect(onAskBot).toHaveBeenCalledWith("bot_elwira", expect.stringContaining("standup digest"))
    catalogView.unmount()

    const onOpenBots = vi.fn()
    const zeroBotAgenda = render(
      <ScheduleWorkspace
        view="agenda"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[]}
        botsLoading={false}
        occurrences={[]}
        onOpenBots={onOpenBots}
      />,
    )
    expect(zeroBotAgenda.queryByText(/Ask a bot to set up a schedule/i)).toBeNull()
    expect(zeroBotAgenda.getByTestId(tid.scheduleAskBot)).toHaveTextContent("Create a bot")
    await user.click(zeroBotAgenda.getByTestId(tid.scheduleAskBot))
    expect(onOpenBots).toHaveBeenCalledOnce()
    zeroBotAgenda.unmount()

    const loadingBotsAgenda = render(
      <ScheduleWorkspace
        view="agenda"
        onViewChange={vi.fn()}
        anchorDate={ANCHOR}
        onAnchorDateChange={vi.fn()}
        selectedBotId={null}
        onSelectedBotIdChange={vi.fn()}
        bots={[]}
        botsLoading
        occurrences={[]}
        onOpenBots={onOpenBots}
      />,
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
})
