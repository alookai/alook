// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fireEvent, render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { BotTasksOverview, MessageTaskPill, TaskDetailView, type BotTask, type BotTaskEvent } from "./index"

const MULTI_BOT_TASKS: BotTask[] = [
  {
    id: "m1", messageId: "m1", channelId: "ch1", channelName: "design-review", serverId: "srv1", messageSeq: 41,
    title: "Tighten mobile header contrast", status: "blocked", latestNote: "Pick 72% or 85% opacity",
    createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
    participants: [
      { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Pick 72% or 85% opacity", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
      { botId: "b2", botName: "Sam", status: "done", latestNote: "Verified 390px overflow", createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:08:00.000Z" },
    ],
  },
  {
    id: "m2", messageId: "m2", channelId: "ch1", channelName: "design-review", serverId: "srv1", messageSeq: 42,
    title: "Run bundle size check", status: "running", latestNote: "Checking chunks",
    createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:11:00.000Z",
    participants: [
      { botId: "b3", botName: "Alex", status: "running", latestNote: "Checking chunks", createdAt: "2026-12-22T01:01:00.000Z", updatedAt: "2026-12-22T01:11:00.000Z" },
    ],
  },
  {
    id: "m3", messageId: "m3", channelId: "ch1", channelName: "design-review", serverId: "srv1", messageSeq: 39,
    title: "Simplify empty state", status: "done", latestNote: "Merged",
    createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z",
    participants: [
      { botId: "b1", botName: "Alli", status: "done", latestNote: "Merged", createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z" },
    ],
  },
]

describe("Bot Tasks 3-state Option B UI & GPU CSS contract", () => {
  it("renders 3-state Blocked/Running/Done groups with Done collapsed, Blocked-only filter, By bot view, and clean labels", () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const view = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} showClose onClose={onClose} />)

    expect(view.getByLabelText("Close tasks")).toBeTruthy()
    expect(view.getByTestId("overview-task-row-m1")).toBeTruthy()
    expect(view.getByTestId("overview-task-row-m2")).toBeTruthy()
    // Done collapsed by default
    expect(view.queryByTestId("overview-task-row-m3")).toBeNull()
    fireEvent.click(view.getByTestId("overview-group-toggle-done"))
    expect(view.getByTestId("overview-task-row-m3")).toBeTruthy()

    // Filter -> Blocked only
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-filter-blocked"))
    expect(view.getByTestId("overview-task-row-m1")).toBeTruthy()
    expect(view.queryByTestId("overview-task-row-m2")).toBeNull()

    // Switch to By bot
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-groupby-bot"))
    expect(view.getByTestId("bot-tasks-overview").getAttribute("data-group-by")).toBe("bot")
  })

  it("renders Option B stacked-avatar MessageTaskPill and native TaskDetailView with 'finished' copy", () => {
    const onOpen = vi.fn()
    const pill = render(<MessageTaskPill task={MULTI_BOT_TASKS[0]!} onOpen={onOpen} />)
    expect(pill.getByTestId("message-task-pill-m1").textContent).toContain("Alli +1")
    expect(pill.getByTestId("message-task-pill-m1").textContent).toContain("Blocked")
    fireEvent.click(pill.getByTestId("message-task-pill-m1"))
    expect(onOpen).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])

    const events: BotTaskEvent[] = [
      { id: "e1", botId: "b2", botName: "Sam", kind: "done", note: "Verified 390px overflow", createdAt: "2026-12-22T01:08:00.000Z" },
      { id: "e2", botId: "b1", botName: "Alli", kind: "blocked", note: "Pick 72% or 85% opacity", createdAt: "2026-12-22T01:10:00.000Z" },
    ]
    const onJump = vi.fn()
    const detail = render(
      <TaskDetailView task={MULTI_BOT_TASKS[0]!} events={events} onJumpToMessage={onJump} />,
    )
    expect(detail.getByTestId("task-event-e1").textContent).toContain("finished")
    expect(detail.getByTestId("task-event-e1").textContent).not.toContain("marked done")
    fireEvent.click(detail.getByTestId("task-detail-jump"))
    expect(onJump).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])
  })

  it("keeps Combo deck animations strictly GPU-composited (transform + opacity only)", () => {
    const css = readFileSync(resolve(process.cwd(), "src/components/community/tasks/tasks.module.css"), "utf8")
    const keyframes = css.match(/@keyframes[\s\S]*?\n\}/g) ?? []
    expect(keyframes.length).toBeGreaterThanOrEqual(4)
    for (const block of keyframes) {
      expect(block).not.toMatch(/\b(width|height|top|left|right|bottom|inset|box-shadow|filter)\s*:/i)
      expect(block).not.toMatch(/var\(--/)
    }
  })
})
