// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { DesktopPaneContext, DesktopPaneItemContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { useBotTaskDetail, useBotTasks, useChannelBotTasksMap } from "@/hooks/community/use-bot-tasks"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { resolveItemCacheKey } from "@/lib/community/messages/message-list-height-key"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import type { BotTask, BotTaskEvent } from "@/lib/community/models/bot-task"
import { EMPTY_ACTIVE_SESSIONS_SNAPSHOT, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { handleBotRuntimeUpdate, handleBotTaskUpdate } from "@/lib/community/ws/presence-machine-events"
import { handleMessageCreate, handleMessageDelete, handleMessageUpdated } from "@/lib/community/ws/message-events"
import { communityKeys } from "@/lib/query-keys"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { BotTasksOverview } from "./bot-tasks-overview"
import { LazyTaskDetailSheet } from "./lazy-task-detail-sheet"
import { MessageTaskPill } from "./message-task-pill"
import { TaskDetailSheet } from "./task-detail-sheet"
import { TaskDetailView } from "./task-detail-view"

const apiFetchMock = vi.hoisted(() => vi.fn())
const toastApiErrorMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    toastApiError: (...args: unknown[]) => toastApiErrorMock(...args),
  }
})
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({ placeholder, hideAttach, onDeferredSubmit }: { placeholder?: string; hideAttach?: boolean; onDeferredSubmit?: (text: string) => void | Promise<void> }) => (
    <form
      data-testid="mock-composer"
      data-hide-attach={hideAttach ? "true" : "false"}
      onSubmit={(e) => {
        e.preventDefault()
        const input = e.currentTarget.querySelector("input") as HTMLInputElement
        void Promise.resolve(onDeferredSubmit?.(input.value))
          .then(() => { input.value = "" })
          .catch(() => { /* preserve draft on send failure */ })
      }}
    >
      <input aria-label={placeholder ?? "Reply"} placeholder={placeholder} />
      <button type="submit">Send</button>
    </form>
  ),
}))
vi.mock("../shell/shell-overlays-bundle", async () => {
  const mod = await import("./task-detail-sheet")
  return { TaskDetailSheet: mod.TaskDetailSheet }
})

function makeTask(overrides: Partial<BotTask> & { id: string }): BotTask {
  const createdAt = overrides.createdAt ?? "2026-12-22T01:00:00.000Z"
  const updatedAt = overrides.updatedAt ?? createdAt
  const status = overrides.status ?? "running"
  return {
    messageId: overrides.id,
    channelId: "ch1",
    channelName: "design-review",
    serverId: "srv1",
    messageSeq: 41,
    title: `Task ${overrides.id}`,
    status,
    latestNote: "Working",
    createdAt,
    updatedAt,
    participants: [{ botId: "b3", botName: "Alex", status, latestNote: "Working", createdAt, updatedAt }],
    ...overrides,
  }
}

const MULTI_BOT_TASKS: BotTask[] = [
  makeTask({
    id: "m1", title: "Tighten mobile header contrast", status: "blocked", latestNote: "Pick 72% or 85% opacity",
    updatedAt: "2026-12-22T01:10:00.000Z",
    participants: [
      { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Pick 72% or 85% opacity", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
      { botId: "b2", botName: "Sam", status: "done", latestNote: "Verified 390px overflow", createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:08:00.000Z" },
      { botId: "b3", botName: "Alex", status: "running", latestNote: "Checking perf", createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z" },
      { botId: "b4", botName: "Nova", status: "running", latestNote: "Audit", createdAt: "2026-12-22T01:04:00.000Z", updatedAt: "2026-12-22T01:09:30.000Z" },
    ],
  }),
  ...Array.from({ length: 6 }, (_, i) => makeTask({
    id: `r${i}`, messageSeq: 50 + i, title: `Running task ${i}`,
    createdAt: "2026-12-22T01:01:00.000Z", updatedAt: `2026-12-22T01:1${i}:00.000Z`,
  })),
  makeTask({
    id: "m3", channelId: "ch2", channelName: null, channelType: "group_dm", serverId: null, messageSeq: 39,
    title: "Simplify empty state", status: "done", latestNote: "Merged",
    createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z",
    participants: [{ botId: "b1", botName: "Alli", status: "done", latestNote: "Merged", createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z" }],
  }),
]

const LIVE_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 2,
  tier: "charged",
  botGroups: [{ botId: "b1", name: "Alli", avatar: null, isWorking: true, tasks: [] }],
  workbenchGroups: [],
}

function makeWrapper(client: QueryClient, registry: ReturnType<typeof createCommunityDbRegistry>) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <CommunityRuntimeProvider value={{ runtime: registry.runtime }}>{children}</CommunityRuntimeProvider>
        </CommunityDbProvider>
      </QueryClientProvider>
    )
  }
}

describe("Bot Tasks 3-state Option B UI, Hooks, Sheet/Pane & GPU CSS contract", () => {
  beforeEach(() => { apiFetchMock.mockReset(); toastApiErrorMock.mockReset() })

  it("renders 3-state groups, >5 Show more, Escape/outside-click filter menu, stale-filter release, unique By bot testids, and empty state", () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const view = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} showClose onClose={onClose} />)

    expect(view.getByLabelText("Close tasks")).toBeTruthy()
    // Done tasks are omitted completely from the Combo Tasks card (Blocked & Running only)
    expect(view.queryByTestId("overview-task-row-m3")).toBeNull()
    expect(view.queryByTestId("overview-group-toggle-done")).toBeNull()
    // Non-interactive ChannelPill inside row button: zero nested <button> elements
    expect(view.getByTestId("overview-task-row-m1").querySelectorAll("button")).toHaveLength(0)

    // Running has 6 items -> capped at 5 with "Show 1 more"
    fireEvent.click(view.getByTestId("overview-show-more-running"))
    expect(view.getByTestId("overview-task-row-r0")).toBeTruthy()

    // Filter menu dismisses on Escape and outside pointerdown (P1-8)
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    expect(view.getByTestId("tasks-filter-menu")).toBeTruthy()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(view.queryByTestId("tasks-filter-menu")).toBeNull()
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.pointerDown(document.body)
    expect(view.queryByTestId("tasks-filter-menu")).toBeNull()

    // Filter -> specific bot, then clear to All bots, then Blocked only
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-bot-filter-b1"))
    expect(view.queryByTestId("overview-task-row-r0")).toBeNull()
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-bot-filter-all"))
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-filter-blocked"))
    expect(view.getByTestId("overview-task-row-m1")).toBeTruthy()
    expect(view.queryByTestId("overview-task-row-r5")).toBeNull()

    // P1-8: when all blocked tasks resolve via WS while Blocked-only is active, auto-releases filter (zero dead-end empty trap!)
    const resolvedTasks = MULTI_BOT_TASKS.map((t) => (t.status === "blocked" ? { ...t, status: "running" as const } : t))
    view.rerender(<BotTasksOverview tasks={resolvedTasks} onSelectTask={onSelect} showClose onClose={onClose} />)
    expect(view.getByTestId("overview-task-row-r5")).toBeTruthy()

    // Restore blocked tasks, switch to By bot -> unique testids per (task, bot), zero Done toggles
    view.rerender(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} showClose onClose={onClose} />)
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-filter-blocked"))
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-groupby-bot"))
    expect(view.getByTestId("bot-tasks-overview").getAttribute("data-group-by")).toBe("bot")
    expect(view.queryByTestId("overview-bot-done-toggle-b1")).toBeNull()
    expect(view.queryByTestId("overview-task-row-m3-b1")).toBeNull()
    fireEvent.click(view.getByTestId("overview-task-row-m1-b1"))
    expect(onSelect).toHaveBeenCalled()

    // P2: switch back to By status, filter to b1, then shrink to a single bot -> activeBotId clears cleanly
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-groupby-status"))
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-filter-blocked"))
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-bot-filter-b1"))
    const singleBotTasks = [makeTask({ id: "solo", title: "Solo bot task", latestNote: null, channelType: "group_dm", channelName: "Release Ops", serverId: null })]
    view.rerender(<BotTasksOverview tasks={singleBotTasks} onSelectTask={onSelect} showClose onClose={onClose} />)
    expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Working…")
    expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Group /")
    expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Release Ops")
    expect(view.getByTestId("tasks-filter-trigger").getAttribute("data-filtered")).toBeNull()

    // Done-only tasks also render the empty state inside Combo Tasks card
    const doneOnlyEmpty = render(<BotTasksOverview tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />)
    expect(doneOnlyEmpty.getByText(/When a bot takes something on/i)).toBeTruthy()
    doneOnlyEmpty.unmount()

    // Empty state
    const empty = render(<BotTasksOverview tasks={[]} onSelectTask={onSelect} />)
    expect(empty.getByText(/When a bot takes something on/i)).toBeTruthy()
  })

  it("renders Option B stacked-avatar MessageTaskPill and TaskDetailView across DM/Group/Work/Channel + hideAttach Composer + all 5 event kinds", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    registry.collections.servers.utils.writeInsert({
      id: "srv1", name: "Alook", icon: null, description: "", ownerId: "owner_1",
      discriminator: "5620", official: false, isOwner: true, position: 0,
    } as never)
    const wrapper = makeWrapper(client, registry)

    // BotTasksOverview resolves serverName O(1) from community-db servers collection (0 extra HTTP requests)
    const overviewWithServer = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={vi.fn()} />, { wrapper })
    expect(overviewWithServer.getByTestId("overview-task-row-m1").textContent).toContain("Alook /")
    expect(overviewWithServer.getByTestId("overview-task-row-m1").textContent).toContain("design-review")
    expect(apiFetchMock).not.toHaveBeenCalled()
    overviewWithServer.unmount()

    const onOpen = vi.fn()
    const pill = render(<MessageTaskPill task={MULTI_BOT_TASKS[0]!} onOpen={onOpen} />)
    expect(pill.getByTestId("message-task-pill-m1").textContent).toContain("Alli +3")
    expect(pill.getByTestId("message-task-pill-m1").textContent).toContain("+1")
    fireEvent.click(pill.getByTestId("message-task-pill-m1"))
    expect(onOpen).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])
    pill.unmount()

    const events: BotTaskEvent[] = [
      { id: "e0", botId: "b1", botName: "Alli", kind: "marked", note: "Started", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "e1", botId: "b1", botName: "Alli", kind: "progress", note: "Update", createdAt: "2026-12-22T01:02:00.000Z" },
      { id: "e2", botId: "b1", botName: "Alli", kind: "blocked", note: "Pick 72% or 85%", createdAt: "2026-12-22T01:04:00.000Z" },
      { id: "e3", botId: "b1", botName: "Alli", kind: "resumed", note: "Continuing", createdAt: "2026-12-22T01:06:00.000Z" },
      { id: "e4", botId: "b2", botName: "Sam", kind: "done", note: "Verified 390px", createdAt: "2026-12-22T01:08:00.000Z" },
    ]
    const onJump = vi.fn()
    const onSend = vi.fn()
    const detail = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={{ id: "m1", type: "chat", seq: 41, authorId: "u1", authorName: "Gus", content: "Original ask", createdAt: "2026-12-22T00:59:00.000Z" }}
        replies={[{ id: "r1", type: "chat", seq: 42, authorId: "u1", authorName: "Gus", content: "Go with 85%", createdAt: "2026-12-22T01:05:00.000Z" }]}
        events={events}
        canReply
        onJumpToMessage={onJump}
        onSendReply={onSend}
      />,
      { wrapper },
    )
    expect(detail.getByTestId("mock-composer").getAttribute("data-hide-attach")).toBe("true")
    expect(detail.getByTestId("task-detail-jump").textContent).toContain("Alook /")
    expect(detail.getByTestId("task-event-e4").textContent).toContain("finished")
    expect(detail.getByTestId("task-event-e4").textContent).not.toContain("marked done")
    fireEvent.click(detail.getByTestId("task-detail-jump"))
    expect(onJump).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])

    // Submit reply via Composer (empty rejected, trimmed accepted)
    const input = detail.getByPlaceholderText(/Reply to Alli/i)
    fireEvent.change(input, { target: { value: "   " } })
    fireEvent.submit(detail.getByTestId("mock-composer"))
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: "  Go with 85%  " } })
    fireEvent.submit(detail.getByTestId("mock-composer"))
    expect(onSend).toHaveBeenCalledWith(MULTI_BOT_TASKS[0], "Go with 85%")
    detail.unmount()

    // Group DM, 1:1 DM, Work thread, and unnamed channel pill labels + canReply=false hides composer
    const groupView = render(<TaskDetailView task={MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!} canReply={false} onSendReply={onSend} />, { wrapper })
    expect(groupView.getByTestId("task-detail-jump").textContent).toContain("Group chat")
    expect(groupView.queryByTestId("mock-composer")).toBeNull()
    groupView.unmount()

    const dmView = render(<TaskDetailView task={{ ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "dm1", channelType: "dm" }} canReply={false} />, { wrapper })
    expect(dmView.getByTestId("task-detail-jump").textContent).toContain("@Alli")
    dmView.unmount()

    const workView = render(<TaskDetailView task={{ ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "wk1", channelType: "work_thread" }} canReply={false} />, { wrapper })
    expect(workView.getByTestId("task-detail-jump").textContent).toContain("Work thread")
    workView.unmount()

    const fallbackView = render(<TaskDetailView task={{ ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "chx", channelType: "text" }} canReply={false} />, { wrapper })
    expect(fallbackView.getByTestId("task-detail-jump").textContent).toContain("channel")
  })

  it("supports Combo 2-card deck swap (click, keyboard, touch), back-card inert/aria-hidden (P1-9), done-only non-stacking (P2-9), and idle trigger", async () => {
    const onSelect = vi.fn()
    const stacked = render(
      <ActiveSessionsRailCounterView snapshot={LIVE_SNAPSHOT} initialOpen tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(stacked.getByTestId("combo-card-deck")).toBeTruthy())
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("live")
    // Live header omits any green status dot and matches Tasks header baseline + gap-2 spacing
    const liveHeader = stacked.getByTestId("combo-card-live").querySelector('[data-slot="combo-card-header"]') as HTMLElement
    const tasksHeader = stacked.getByTestId("combo-card-tasks").querySelector('[data-slot="combo-card-header"]') as HTMLElement
    expect(liveHeader.querySelector('[class*="status-online"]')).toBeNull()
    expect(liveHeader.querySelector(".rounded-full")).toBeNull()
    const liveTitleGroup = liveHeader.querySelector('[data-slot="active-sessions-section-heading"]')?.parentElement as HTMLElement
    const tasksTitleGroup = tasksHeader.querySelector('[data-slot="active-sessions-section-heading"]')?.parentElement as HTMLElement
    expect(liveTitleGroup.className).toContain("items-baseline")
    expect(liveTitleGroup.className).toContain("gap-2")
    expect(liveTitleGroup.className).not.toContain("items-center")
    expect(tasksTitleGroup.className).toContain("items-baseline")
    expect(tasksTitleGroup.className).toContain("gap-2")
    // Back card inner wrapper is aria-hidden + inert (P1-9)
    const tasksBackContent = stacked.getByTestId("combo-card-tasks").firstElementChild as HTMLElement
    expect(tasksBackContent.getAttribute("aria-hidden")).toBe("true")
    expect(tasksBackContent.hasAttribute("inert")).toBe(true)

    fireEvent.click(stacked.getByTestId("combo-deck-peek-tasks"))
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("tasks")
    expect(tasksBackContent.getAttribute("aria-hidden")).toBeNull()
    expect(tasksBackContent.hasAttribute("inert")).toBe(false)

    // Keyboard navigation mirrors InboxUnreadCardDeck (ArrowLeft returns to Live, ArrowRight advances to Tasks)
    fireEvent.keyDown(stacked.getByTestId("combo-card-deck"), { key: "ArrowLeft" })
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("live")

    const deck = stacked.getByTestId("combo-card-deck")
    const viewport = deck.querySelector("[data-slot='combo-card-deck-viewport']") as HTMLElement
    // Left swipe on Live advances to Tasks AND suppresses follow-up click (no accidental tap after drag!)
    fireEvent.pointerDown(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 200, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 102 })
    fireEvent.pointerUp(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 102 })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    const clickAfterDrag = new MouseEvent("click", { bubbles: true, cancelable: true })
    viewport.dispatchEvent(clickAfterDrag)
    expect(clickAfterDrag.defaultPrevented).toBe(true)

    // Multi-touch cancels active drag cleanly
    fireEvent.pointerDown(viewport, { pointerId: 2, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 100 })
    fireEvent.pointerDown(viewport, { pointerId: 3, isPrimary: false, pointerType: "touch", clientX: 160, clientY: 100 })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")

    // Vertical scroll yields immediately (pan-y, zero setPointerCapture, never enters dragging)
    const setPointerCapture = vi.fn()
    const releasePointerCapture = vi.fn()
    viewport.setPointerCapture = setPointerCapture
    viewport.releasePointerCapture = releasePointerCapture
    viewport.hasPointerCapture = () => true
    fireEvent.pointerDown(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    fireEvent.pointerUp(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(viewport.getAttribute("data-deck-phase")).toBe("idle")
    expect(deck.getAttribute("data-front-card")).toBe("tasks")

    // Right swipe on Tasks returns to Live
    fireEvent.pointerDown(viewport, { pointerId: 5, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 5, isPrimary: true, pointerType: "touch", clientX: 210, clientY: 102 })
    fireEvent.pointerUp(viewport, { pointerId: 5, isPrimary: true, pointerType: "touch", clientX: 210, clientY: 102 })
    expect(setPointerCapture).toHaveBeenCalledWith(5)
    expect(deck.getAttribute("data-front-card")).toBe("live")

    // With real non-zero clientWidth: hover peek, animated settle + transitionend, cancel, lostPointerCapture, blur & rapid flush
    Object.defineProperty(viewport, "clientWidth", { value: 340, configurable: true })
    fireEvent.animationEnd(viewport)
    expect(viewport.getAttribute("data-deck-entering")).toBeNull()
    fireEvent.mouseEnter(stacked.getByTestId("combo-deck-peek-tasks"))
    expect(viewport.getAttribute("data-deck-hover")).toBe("next")
    fireEvent.mouseLeave(stacked.getByTestId("combo-deck-peek-tasks"))
    expect(viewport.getAttribute("data-deck-hover")).toBeNull()

    // Drag left past threshold -> settling -> transitionend completes commit synchronously
    fireEvent.pointerDown(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 220, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 110, clientY: 102 })
    expect(viewport.getAttribute("data-deck-phase")).toBe("dragging")
    expect(viewport.getAttribute("data-deck-dir")).toBe("next")
    fireEvent.pointerUp(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 110, clientY: 102 })
    expect(viewport.getAttribute("data-deck-phase")).toBe("settling")
    expect(viewport.getAttribute("data-deck-commit")).toBe("next")
    const incomingSlot = viewport.querySelector('[data-deck-slot="1"]') as HTMLElement
    const trEv = new Event("transitionend", { bubbles: true })
    Object.defineProperty(trEv, "propertyName", { value: "transform" })
    act(() => { incomingSlot.dispatchEvent(trEv) })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    expect(viewport.getAttribute("data-deck-phase")).toBe("idle")

    // Below-threshold drag -> cancel settle; lostPointerCapture & window blur abort cleanly
    fireEvent.pointerDown(viewport, { pointerId: 7, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 7, isPrimary: true, pointerType: "touch", clientX: 140, clientY: 101 })
    fireEvent.pointerUp(viewport, { pointerId: 7, isPrimary: true, pointerType: "touch", clientX: 140, clientY: 101 })
    expect(viewport.getAttribute("data-deck-phase")).toBe("settling")
    fireEvent.keyDown(deck, { key: "ArrowLeft" })
    // Rapid ArrowRight flushes pending settle cleanly
    fireEvent.keyDown(deck, { key: "ArrowRight" })
    fireEvent.pointerDown(viewport, { pointerId: 8, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 8, isPrimary: true, pointerType: "touch", clientX: 180, clientY: 101 })
    fireEvent.lostPointerCapture(viewport, { pointerId: 8 })
    expect(viewport.getAttribute("data-deck-phase")).toBe("settling")
    fireEvent.pointerDown(viewport, { pointerId: 9, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 9, isPrimary: true, pointerType: "touch", clientX: 180, clientY: 101 })
    act(() => { window.dispatchEvent(new Event("blur")) })
    expect(viewport.getAttribute("data-deck-phase")).toBe("idle")
    stacked.unmount()

    // P2-9: when only old done tasks exist alongside running sessions, do NOT stack a 2-card deck
    const doneOnly = render(
      <ActiveSessionsRailCounterView snapshot={LIVE_SNAPSHOT} initialOpen tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(doneOnly.queryByTestId("combo-card-deck")).toBeNull())
    doneOnly.unmount()

    // Idle trigger (running === 0 && openTasks > 0): single Tasks card, zero phantom deck
    const idle = render(
      <ActiveSessionsRailCounterView snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT} initialOpen tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(idle.getByTestId("bot-tasks-overview")).toBeTruthy())
    expect(idle.queryByTestId("combo-card-deck")).toBeNull()
  })

  it("gates useBotTasks on owned active bots + botRuntimeHydrated + WS hasBotTasks (P0-3), preserves stable channel map ref (P2-6), and invalidates exact keys on WS events", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    // Active bot with 0 tasks -> 0 HTTP fetches until WS sends BOT_TASK_UPDATE(state: "sync") (P0-3)
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
    })
    registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [])
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks") return { tasks: MULTI_BOT_TASKS }
      if (url === "/api/community/bots/tasks/m1") return { task: MULTI_BOT_TASKS[0], sourceMessage: null, replies: [], events: [], canReply: true }
      return {
        bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
      }
    })
    const hook = renderHook(() => ({ list: useBotTasks({ enabled: true }), ch1: useChannelBotTasksMap("ch1"), ch2: useChannelBotTasksMap("ch2"), none: useChannelBotTasksMap(null) }), { wrapper })
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(hook.result.current.list.tasks).toEqual([])

    // WS sync wakes useBotTasks once and populates channel maps
    act(() => {
      handleBotTaskUpdate({ type: "community:bot_task.update", botId: "*", channelId: "*", messageId: "*", state: "sync", updatedAt: "2026-12-22T01:00:00.000Z" }, { queryClient: client } as never)
    })
    await waitFor(() => expect(hook.result.current.list.tasks).toHaveLength(MULTI_BOT_TASKS.length))
    const ch1MapBefore = hook.result.current.ch1
    expect(ch1MapBefore?.get("m1")?.id).toBe("m1")
    expect(ch1MapBefore?.has("m3")).toBe(false)
    expect(hook.result.current.ch2?.get("m3")?.id).toBe("m3")
    expect(hook.result.current.none).toBeUndefined()

    // P2-6: updating an unrelated channel (ch2) preserves exact ch1 Map reference; title edit on ch1 updates ch1 Map
    act(() => {
      client.setQueryData(communityKeys.botTasks(), {
        tasks: MULTI_BOT_TASKS.map((t) => (t.channelId === "ch2" ? { ...t, updatedAt: "2026-12-22T02:00:00.000Z" } : t)),
      })
    })
    expect(hook.result.current.ch1).toBe(ch1MapBefore)
    act(() => {
      client.setQueryData(communityKeys.botTasks(), {
        tasks: MULTI_BOT_TASKS.map((t) => (t.id === "m1" ? { ...t, title: "Renamed task title" } : t)),
      })
    })
    expect(hook.result.current.ch1?.get("m1")?.title).toBe("Renamed task title")

    // useBotTaskDetail fetches /api/community/bots/tasks/:messageId
    const detailHook = renderHook(() => useBotTaskDetail("m1"), { wrapper })
    await waitFor(() => expect(detailHook.result.current.data?.task.id).toBe("m1"))

    // P2-5 & P0-4 & P2: WS invalidations pass exact: true, and reply create/edit/delete invalidate open channel botTaskDetail
    const invSpy = vi.spyOn(client, "invalidateQueries")
    handleBotTaskUpdate({ type: "community:bot_task.update", botId: "b1", channelId: "ch1", messageId: "m1", state: "blocked", updatedAt: "2026-12-22T01:10:00.000Z" }, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks(), exact: true }))
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1"), exact: true }))
    invSpy.mockClear()
    handleBotRuntimeUpdate({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["b1"] }, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks(), exact: true }))
    invSpy.mockClear()
    handleMessageDelete({ type: "community:message.delete", channelId: "ch1", messageId: "r_other", seq: 42, deletedAt: "2026-12-22T01:12:00.000Z", lastMessageAt: null }, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1"), exact: true }))
    invSpy.mockClear()
    handleMessageDelete({ type: "community:message.delete", channelId: "ch1", messageId: "m1", seq: 41, deletedAt: "2026-12-22T01:12:30.000Z", lastMessageAt: null }, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks(), exact: true }))
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1"), exact: true }))
    invSpy.mockClear()
    handleMessageUpdated({ type: "community:message.updated", channelId: "ch1", messageId: "r_other" } as never, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1"), exact: true }))
    invSpy.mockClear()
    handleMessageCreate(
      {
        type: "community:message.create",
        channelId: "ch1",
        serverId: "srv1",
        profiles: [{ id: "b1", name: "Alli", discriminator: "6011", avatar: null, avatarVersion: 0, kind: "bot" }],
        message: {
          id: "reply_live",
          channelId: "ch1",
          authorId: "b1",
          content: "Live update",
          type: "chat",
          seq: 45,
          replyToId: "reply_depth_2",
          clientNonce: "nonce_1",
          attachments: [],
          createdAt: "2026-12-22T01:13:00.000Z",
        },
      } as never,
      {
        queryClient: client,
        wsStore: registry.runtime.ws,
        sub: { channelId: "ch1", secondaryChannelId: null, dmConversationId: null },
        viewerUserIdRef: { current: "owner_1" },
        matchesFocus: () => false,
        projection: {} as never,
        contract: 26,
      } as never,
    )
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1"), exact: true }))
  })

  it("renders TaskDetailSheet (jump ?seq=/work, reply + draft preservation, isError over stale cache P1-7) and LazyTaskDetailSheet (scoped pane P1-6)", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const jumpToSeq = vi.fn()
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ jumpToSeq, navigate, navigatePath })
    client.setQueryData(communityKeys.botTasks(), { tasks: MULTI_BOT_TASKS })
    apiFetchMock.mockResolvedValue({
      task: MULTI_BOT_TASKS[0],
      sourceMessage: { id: "m1", type: "chat", seq: 41, authorId: "u1", authorName: "Gus", content: "Original", createdAt: "2026-12-22T00:59:00.000Z" },
      replies: [], events: [], canReply: true,
    })

    const onOpenChange = vi.fn()
    const sheet = render(<TaskDetailSheet messageId="m1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(sheet.getByTestId("task-detail-m1")).toBeTruthy())
    fireEvent.click(sheet.getByTestId("task-detail-jump"))
    expect(navigate).toHaveBeenCalledWith("srv1", "ch1", { seq: 41 })

    act(() => { registry.runtime.ui.actions.setCurrentChannelId("ch1") })
    fireEvent.click(sheet.getByTestId("task-detail-jump"))
    expect(jumpToSeq).toHaveBeenCalledWith(41)
    const input = sheet.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: "Ship it" } })
    fireEvent.submit(sheet.getByTestId("mock-composer"))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels/ch1/messages", expect.objectContaining({ method: "POST" })))
    await waitFor(() => expect(input.value).toBe(""))

    // P0-4 / P1-4: send failure surfaces toastApiError AND preserves draft text intact
    apiFetchMock.mockRejectedValueOnce(new Error("network down"))
    fireEvent.change(input, { target: { value: "Keep this draft" } })
    fireEvent.submit(sheet.getByTestId("mock-composer"))
    await waitFor(() => expect(toastApiErrorMock).toHaveBeenCalledWith(expect.any(Error), "Failed to send reply"))
    expect(input.value).toBe("Keep this draft")
    sheet.unmount()

    // DM & Work thread jumps use canonical routes (?seq=)
    apiFetchMock.mockResolvedValueOnce({ task: MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1], sourceMessage: null, replies: [], events: [], canReply: false })
    const dmSheet = render(<TaskDetailSheet messageId="m3" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(dmSheet.getByTestId("task-detail-m3")).toBeTruthy())
    fireEvent.click(dmSheet.getByTestId("task-detail-jump"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/ch2?seq=39")
    dmSheet.unmount()

    const workTask: BotTask = { ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "w1", messageId: "w1", channelId: "wt_1", channelType: "work", messageSeq: 7 }
    apiFetchMock.mockResolvedValueOnce({ task: workTask, sourceMessage: null, replies: [], events: [], canReply: false })
    const workSheet = render(<TaskDetailSheet messageId="w1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(workSheet.getByTestId("task-detail-w1")).toBeTruthy())
    fireEvent.click(workSheet.getByTestId("task-detail-jump"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/threads/wt_1?seq=7")
    workSheet.unmount()

    // P1-7: detail.isError wins over cached task so deleted/revoked task never stays stuck with a live Composer
    apiFetchMock.mockRejectedValueOnce(new Error("404"))
    const revokedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    revokedClient.setQueryData(communityKeys.botTasks(), { tasks: MULTI_BOT_TASKS })
    const revokedReg = createCommunityDbRegistry(revokedClient, "owner_1")
    registerCommunityDbRegistry(revokedReg)
    const errSheet = render(<TaskDetailSheet messageId="m1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(revokedClient, revokedReg) })
    await waitFor(() => expect(errSheet.getByText(/Task unavailable/i)).toBeTruthy())
    expect(errSheet.queryByTestId("mock-composer")).toBeNull()
    errSheet.unmount()

    // Loading skeleton when uncached & pending
    apiFetchMock.mockImplementationOnce(() => new Promise(() => undefined))
    const loadingSheet = render(<TaskDetailSheet messageId="pending" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    expect(loadingSheet.getByLabelText("Loading task")).toBeTruthy()
    loadingSheet.unmount()

    // LazyTaskDetailSheet inside narrow fallback AND wide DesktopChatPane with access-revocation scope (P1-6)
    apiFetchMock.mockResolvedValue({ task: MULTI_BOT_TASKS[0], sourceMessage: null, replies: [], events: [], canReply: false })
    const narrow = render(<LazyTaskDetailSheet />, { wrapper: makeWrapper(client, registry) })
    act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("m1") })
    await waitFor(() => expect(narrow.getByTestId("task-detail-m1")).toBeTruthy())
    act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
    narrow.unmount()

    const paneHost: { active: DesktopPaneContent | null; rerender?: (ui: ReactNode) => void } = { active: null }
    const openPane = (content: DesktopPaneContent) => {
      paneHost.active = content
      const bodyNode = typeof content.body === "function" ? content.body(() => { paneHost.active = null }) : content.body
      paneHost.rerender?.(
        <DesktopPaneContext value={openPane}>
          <LazyTaskDetailSheet />
          <DesktopPaneItemContext value={{ active: true, close: () => { paneHost.active = null }, guard: () => () => {} }}>
            {bodyNode}
          </DesktopPaneItemContext>
        </DesktopPaneContext>,
      )
      return () => { paneHost.active = null }
    }
    const wide = render(<DesktopPaneContext value={openPane}><LazyTaskDetailSheet /></DesktopPaneContext>, { wrapper: makeWrapper(client, registry) })
    paneHost.rerender = wide.rerender
    await act(async () => { registry.runtime.ui.actions.setActiveTaskMessageId("m1") })
    await waitFor(() => expect(wide.getByTestId("task-detail-m1")).toBeTruthy())
    expect(paneHost.active?.icon).toBe("tasks")
    expect(paneHost.active?.key).toBe("task:m1")
    expect(paneHost.active?.scope).toEqual({ serverId: "srv1", channelId: "ch1" })
    await act(async () => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
  })

  it("keeps Combo deck animations strictly GPU-composited and isolated from public pill CSS (P1-10)", () => {
    const dir = dirname(fileURLToPath(import.meta.url))
    const deckCss = readFileSync(resolve(dir, "combo-deck.module.css"), "utf8")
    const keyframes = deckCss.match(/@keyframes[\s\S]*?\}/g) ?? []
    expect(keyframes.length).toBeGreaterThanOrEqual(1)
    for (const block of keyframes) {
      expect(block).not.toMatch(/\b(width|height|top|left|right|bottom|inset|box-shadow|filter)\s*:/i)
      expect(block).not.toMatch(/var\(--/)
    }
    const transitions = deckCss.match(/transition\s*:[^;]+;/g) ?? []
    expect(transitions.length).toBeGreaterThanOrEqual(2)
    for (const rule of transitions) {
      expect(rule).not.toMatch(/\b(width|height|top|left|right|bottom|inset|box-shadow|filter)\b/i)
    }
    const pillCss = readFileSync(resolve(dir, "message-task-pill.module.css"), "utf8")
    expect(pillCss).not.toContain("comboDeck")
    expect(pillCss).not.toContain("@keyframes")

    // PR #2497 integration: messages with a Task pill are never folded into bot message chains & update height cache key cleanly
    const msgs = [
      { id: "c1", type: "chat" as const, seq: 1, authorId: "b1", authorName: "Alli", content: "Step 1", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "c2", type: "chat" as const, seq: 2, authorId: "b1", authorName: "Alli", content: "Step 2", createdAt: "2026-12-22T01:00:10.000Z" },
      { id: "c3", type: "chat" as const, seq: 3, authorId: "b1", authorName: "Alli", content: "Step 3", createdAt: "2026-12-22T01:00:20.000Z" },
    ]
    const taskSet = new Set(["c2"])
    const foldOpts = { enabled: true, botAuthorIds: new Set(["b1"]), expandedGroups: new Set<string>(), revealMessageId: null }
    const withoutTask = flattenMessageItems(msgs, undefined, false, false, false, undefined, undefined, undefined, false, undefined, undefined, false, foldOpts)
    expect(withoutTask.some((i) => i.kind === "message_chain_fold")).toBe(true)
    const withTask = flattenMessageItems(msgs, undefined, false, false, false, undefined, undefined, undefined, false, undefined, taskSet, false, foldOpts, taskSet)
    expect(withTask.some((i) => i.kind === "message_chain_fold")).toBe(false)
    const c2Plain = flattenMessageItems([msgs[1]!], undefined, false, false, false).find((i) => i.kind === "message")!
    const c2Task = withTask.find((i) => i.kind === "message" && i.m.id === "c2")!
    expect(resolveItemCacheKey(c2Task)).not.toBe(resolveItemCacheKey(c2Plain))
  })
})
