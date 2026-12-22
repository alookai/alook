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
import { EMPTY_ACTIVE_SESSIONS_SNAPSHOT, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { handleBotRuntimeUpdate, handleBotTaskUpdate } from "@/lib/community/ws/presence-machine-events"
import { handleMessageDelete } from "@/lib/community/ws/message-events"
import { communityKeys } from "@/lib/query-keys"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { BotTasksOverview } from "./bot-tasks-overview"
import { LazyTaskDetailSheet } from "./lazy-task-detail-sheet"
import { MessageTaskPillStack } from "./message-task-pill"
import { TaskDetailSheet } from "./task-detail-sheet"
import { TaskDetailView } from "./task-detail-view"
import type { BotTask, BotTaskEvent } from "./task-types"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return { ...actual, apiFetch: (...args: unknown[]) => apiFetchMock(...args) }
})
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({ placeholder, onAcceptSend }: { placeholder?: string; onAcceptSend: (text: string) => boolean }) => (
    <form
      data-testid="mock-composer"
      onSubmit={(e) => {
        e.preventDefault()
        const input = e.currentTarget.querySelector("input") as HTMLInputElement
        if (onAcceptSend(input.value)) input.value = ""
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

const MULTI_BOT_TASKS: BotTask[] = [
  {
    id: "m1", messageId: "m1", channelId: "ch1", channelName: "design-review", serverId: "srv1", messageSeq: 41,
    title: "Tighten mobile header contrast", status: "blocked", latestNote: "Pick 72% or 85% opacity",
    createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z",
    participants: [
      { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Pick 72% or 85% opacity", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
      { botId: "b2", botName: "Sam", status: "done", latestNote: "Verified 390px overflow", createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:08:00.000Z" },
      { botId: "b3", botName: "Alex", status: "running", latestNote: "Checking perf", createdAt: "2026-12-22T01:03:00.000Z", updatedAt: "2026-12-22T01:09:00.000Z" },
      { botId: "b4", botName: "Nova", status: "running", latestNote: "Audit", createdAt: "2026-12-22T01:04:00.000Z", updatedAt: "2026-12-22T01:09:30.000Z" },
    ],
  },
  ...Array.from({ length: 6 }, (_, i): BotTask => ({
    id: `r${i}`, messageId: `r${i}`, channelId: "ch1", channelName: "design-review", serverId: "srv1", messageSeq: 50 + i,
    title: `Running task ${i}`, status: "running", latestNote: "Working",
    createdAt: "2026-12-22T01:01:00.000Z", updatedAt: `2026-12-22T01:1${i}:00.000Z`,
    participants: [{ botId: "b3", botName: "Alex", status: "running", latestNote: "Working", createdAt: "2026-12-22T01:01:00.000Z", updatedAt: `2026-12-22T01:1${i}:00.000Z` }],
  })),
  {
    id: "m3", messageId: "m3", channelId: "ch2", channelName: null, channelType: "group_dm", serverId: null, messageSeq: 39,
    title: "Simplify empty state", status: "done", latestNote: "Merged",
    createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z",
    participants: [{ botId: "b1", botName: "Alli", status: "done", latestNote: "Merged", createdAt: "2026-12-22T00:10:00.000Z", updatedAt: "2026-12-22T00:30:00.000Z" }],
  },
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
  beforeEach(() => { apiFetchMock.mockReset() })

  it("renders 3-state groups, >5 Show more, Bot filter, By bot + Done toggle, empty state, and clean labels", () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const view = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} showClose onClose={onClose} />)

    expect(view.getByLabelText("Close tasks")).toBeTruthy()
    expect(view.queryByTestId("overview-task-row-m3")).toBeNull()
    fireEvent.click(view.getByTestId("overview-group-toggle-done"))
    expect(view.getByTestId("overview-task-row-m3")).toBeTruthy()

    // Running has 6 items -> capped at 5 with "Show 1 more"
    fireEvent.click(view.getByTestId("overview-show-more-running"))
    expect(view.getByTestId("overview-task-row-r0")).toBeTruthy()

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

    // Switch to By bot & toggle bot Done section
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-filter-blocked"))
    fireEvent.click(view.getByTestId("tasks-filter-trigger"))
    fireEvent.click(view.getByTestId("overview-groupby-bot"))
    expect(view.getByTestId("bot-tasks-overview").getAttribute("data-group-by")).toBe("bot")
    fireEvent.click(view.getByTestId("overview-bot-done-toggle-b1"))
    fireEvent.click(view.getAllByTestId("overview-task-row-m1")[0]!)
    expect(onSelect).toHaveBeenCalled()

    // Empty state
    const empty = render(<BotTasksOverview tasks={[]} onSelectTask={onSelect} />)
    expect(empty.getByText(/When a bot takes something on/i)).toBeTruthy()
  })

  it("renders Option B stacked-avatar MessageTaskPillStack and TaskDetailView across DM/Group/Channel + Composer + all 5 event kinds", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    const onOpen = vi.fn()
    const stack = render(<MessageTaskPillStack tasks={[MULTI_BOT_TASKS[0]!, MULTI_BOT_TASKS[1]!]} activeTaskId="m1" onOpenTask={onOpen} />)
    expect(stack.getByTestId("message-task-pill-m1").textContent).toContain("Alli +3")
    expect(stack.getByTestId("message-task-pill-m1").textContent).toContain("+1")
    expect(stack.getByTestId("message-task-pill-r0").textContent).toContain("Alex")
    fireEvent.click(stack.getByTestId("message-task-pill-m1"))
    expect(onOpen).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])
    expect(render(<MessageTaskPillStack tasks={[]} />).container.firstChild).toBeNull()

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

    // Group DM & 1:1 DM pill labels + canReply=false hides composer
    const groupView = render(<TaskDetailView task={MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!} canReply={false} onSendReply={onSend} />, { wrapper })
    expect(groupView.getByTestId("task-detail-jump").textContent).toContain("Group chat")
    expect(groupView.queryByTestId("mock-composer")).toBeNull()
    groupView.unmount()
    const dmTask: BotTask = { ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "dm1", channelType: "dm" }
    const dmView = render(<TaskDetailView task={dmTask} canReply={false} />, { wrapper })
    expect(dmView.getByTestId("task-detail-jump").textContent).toContain("@Alli")
  })

  it("supports Combo 2-card deck swap (click & keyboard) and calm idle static trigger when running === 0", async () => {
    const onSelect = vi.fn()
    const stacked = render(
      <ActiveSessionsRailCounterView snapshot={LIVE_SNAPSHOT} initialOpen tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(stacked.getByTestId("combo-card-deck")).toBeTruthy())
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("live")
    fireEvent.click(stacked.getByTestId("combo-deck-peek-tasks"))
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("tasks")
    fireEvent.keyDown(stacked.getByTestId("combo-card-deck"), { key: "ArrowRight" })
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("live")
    // Touch swipe on viewport: horizontal swipe flips deck, small drag settles, vertical scroll ignores
    const deck = stacked.getByTestId("combo-card-deck")
    const viewport = deck.querySelector("[data-slot='combo-card-deck-viewport']") as HTMLElement
    fireEvent.pointerDown(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 200, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 102 })
    fireEvent.pointerUp(viewport, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 102 })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    fireEvent.pointerDown(viewport, { pointerId: 2, isPrimary: true, pointerType: "touch", clientX: 120, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 2, isPrimary: true, pointerType: "touch", clientX: 140, clientY: 100 })
    fireEvent.pointerCancel(viewport, { pointerId: 2, isPrimary: true, pointerType: "touch", clientX: 140, clientY: 100 })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    fireEvent.pointerDown(viewport, { pointerId: 3, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 3, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    fireEvent.pointerUp(viewport, { pointerId: 3, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    stacked.unmount()

    // Idle trigger (running === 0 && openTasks > 0): single Tasks card, zero phantom deck
    const idle = render(
      <ActiveSessionsRailCounterView snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT} initialOpen tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(idle.getByTestId("bot-tasks-overview")).toBeTruthy())
    expect(idle.queryByTestId("combo-card-deck")).toBeNull()
  })

  it("gates useBotTasks on owned active bots + botRuntimeHydrated, serves O(1) channel map, and invalidates on WS updates", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    // 0 active bots -> 0 fetches even after botRuntimeHydrated
    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), { bots: [] })
    registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [])
    const noBots = renderHook(() => useBotTasks({ enabled: true }), { wrapper })
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(noBots.result.current.tasks).toEqual([])
    noBots.unmount()

    // Active bot -> fetches once & populates useChannelBotTasksMap strictly by channelId
    const client2 = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const registry2 = createCommunityDbRegistry(client2, "owner_1")
    registerCommunityDbRegistry(registry2)
    registry2.runtime.ws.actions.applyBotRuntimeSnapshot([], [])
    client2.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks") return { tasks: MULTI_BOT_TASKS }
      if (url === "/api/community/bots/tasks/m1") return { task: MULTI_BOT_TASKS[0], sourceMessage: null, replies: [], events: [], canReply: true }
      return {
        bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
      }
    })
    const wrapper2 = makeWrapper(client2, registry2)
    const withBots = renderHook(() => ({ list: useBotTasks({ enabled: true }), ch1: useChannelBotTasksMap("ch1"), ch2: useChannelBotTasksMap("ch2"), none: useChannelBotTasksMap(null) }), { wrapper: wrapper2 })
    await waitFor(() => expect(withBots.result.current.list.tasks).toHaveLength(MULTI_BOT_TASKS.length))
    expect(withBots.result.current.ch1?.has("m1")).toBe(true)
    expect(withBots.result.current.ch1?.has("m3")).toBe(false)
    expect(withBots.result.current.ch2?.has("m3")).toBe(true)
    expect(withBots.result.current.none).toBeUndefined()

    // useBotTaskDetail fetches /api/community/bots/tasks/:messageId
    const detailHook = renderHook(() => useBotTaskDetail("m1"), { wrapper: wrapper2 })
    await waitFor(() => expect(detailHook.result.current.data?.task.id).toBe("m1"))

    // WS invalidations on BOT_TASK_UPDATE and BOT_RUNTIME_UPDATE(removedBotIds)
    const invSpy = vi.spyOn(client2, "invalidateQueries")
    handleBotTaskUpdate({ type: "community:bot_task.update", botId: "b1", channelId: "ch1", messageId: "m1", state: "blocked", updatedAt: "2026-12-22T01:10:00.000Z" }, { queryClient: client2 } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks() }))
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1") }))
    invSpy.mockClear()
    handleBotRuntimeUpdate({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["b1"] }, { queryClient: client2 } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks() }))
    invSpy.mockClear()
    handleMessageDelete({ type: "community:message.delete", channelId: "ch1", messageId: "m1", seq: 41, deletedAt: "2026-12-22T01:12:00.000Z", lastMessageAt: null }, { queryClient: client2 } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks() }))
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m1") }))
  })

  it("renders TaskDetailSheet (jump ?seq= + reply POST + error/skeleton) and LazyTaskDetailSheet (wide pane & narrow sheet)", async () => {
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
    const sheet = render(
      <TaskDetailSheet messageId="m1" open onOpenChange={onOpenChange} />,
      { wrapper: makeWrapper(client, registry) },
    )
    await waitFor(() => expect(sheet.getByTestId("task-detail-m1")).toBeTruthy())
    fireEvent.click(sheet.getByTestId("task-detail-jump"))
    expect(navigate).toHaveBeenCalledWith("srv1", "ch1", { seq: 41 })

    // Same-channel jump uses jumpToSeq; Composer send posts reply to /channels/:id/messages
    act(() => { registry.runtime.ui.actions.setCurrentChannelId("ch1") })
    fireEvent.click(sheet.getByTestId("task-detail-jump"))
    expect(jumpToSeq).toHaveBeenCalledWith(41)
    const input = sheet.getByPlaceholderText(/Reply to Alli/i)
    fireEvent.change(input, { target: { value: "Ship it" } })
    fireEvent.submit(sheet.getByTestId("mock-composer"))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels/ch1/messages", expect.objectContaining({ method: "POST" })))
    sheet.unmount()

    // DM jump uses canonical ?seq=
    apiFetchMock.mockResolvedValueOnce({ task: MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1], sourceMessage: null, replies: [], events: [], canReply: false })
    const dmSheet = render(<TaskDetailSheet messageId="m3" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(dmSheet.getByTestId("task-detail-m3")).toBeTruthy())
    fireEvent.click(dmSheet.getByTestId("task-detail-jump"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/ch2?seq=39")
    dmSheet.unmount()

    // Error state when uncached task fetch fails
    apiFetchMock.mockRejectedValueOnce(new Error("404"))
    const errSheet = render(<TaskDetailSheet messageId="missing" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(errSheet.getByText(/Task unavailable/i)).toBeTruthy())
    errSheet.unmount()

    // Loading skeleton when uncached & pending
    apiFetchMock.mockImplementationOnce(() => new Promise(() => undefined))
    const loadingSheet = render(<TaskDetailSheet messageId="pending" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    expect(loadingSheet.getByLabelText("Loading task")).toBeTruthy()
    loadingSheet.unmount()

    // LazyTaskDetailSheet inside narrow fallback (no DesktopChatPane) AND wide DesktopChatPane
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
    await act(async () => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
  })

  it("keeps Combo deck animations strictly GPU-composited (transform + opacity only)", () => {
    const css = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "tasks.module.css"), "utf8")
    const keyframes = css.match(/@keyframes[\s\S]*?\n\}/g) ?? []
    expect(keyframes.length).toBeGreaterThanOrEqual(4)
    for (const block of keyframes) {
      expect(block).not.toMatch(/\b(width|height|top|left|right|bottom|inset|box-shadow|filter)\s*:/i)
      expect(block).not.toMatch(/var\(--/)
    }
  })
})
