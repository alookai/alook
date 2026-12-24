// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import type { ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { DesktopPaneContext, DesktopPaneItemContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { useBotTaskDetail, useBotTasks, useChannelBotTasksMap } from "@/hooks/community/use-bot-tasks"
import { createCommunityDbRegistry, registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { resolveItemCacheKey } from "@/lib/community/messages/message-list-height-key"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import {
  buildTaskDetailTimeline,
  formatTaskBlockerLabel,
  formatTaskLocationLabel,
  formatTaskPlainText,
  formatTaskPreviewText,
  groupTasksByBot,
  taskChannelPillMeta,
  type BotTask,
  type BotTaskEvent,
} from "@/lib/community/models/bot-task"
import { EMPTY_ACTIVE_SESSIONS_SNAPSHOT, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { fetchBotTaskDetailPage, scheduleBotTaskDetailNewestRefresh } from "@/lib/community/ws/bot-task-detail-refresh"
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
const sendMessageAsyncMock = vi.hoisted(() => vi.fn())
const uploadFileAsyncMock = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    toastApiError: (...args: unknown[]) => toastApiErrorMock(...args),
  }
})
vi.mock("@/hooks/community/mutations/messages", () => ({
  useSendMessage: () => ({ mutateAsync: sendMessageAsyncMock }),
}))
vi.mock("@/hooks/community/mutations/uploads", () => ({
  useUploadFile: () => ({ mutateAsync: uploadFileAsyncMock }),
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({
    placeholder,
    hideAttach,
    sendContract,
    replyingTo,
    onCancelReply,
    onAcceptSend,
  }: {
    placeholder?: string
    hideAttach?: boolean
    sendContract?: string
    replyingTo?: { authorName: string; text: string }
    onCancelReply?: () => void
    onAcceptSend?: (markdown: string, attachments?: unknown[]) => boolean
  }) => (
    <form
      data-testid="mock-composer"
      data-hide-attach={hideAttach ? "true" : "false"}
      data-send-contract={sendContract ?? ""}
      onSubmit={(e) => {
        e.preventDefault()
        const input = e.currentTarget.querySelector("input[type='text']") as HTMLInputElement
        const ok = onAcceptSend?.(input.value)
        if (ok) input.value = ""
      }}
    >
      {replyingTo && (
        <div data-testid="mock-reply-banner">
          Replying to {replyingTo.authorName} · {replyingTo.text}
          {onCancelReply && <button type="button" data-testid="mock-cancel-reply" onClick={onCancelReply}>Cancel</button>}
        </div>
      )}
      <input type="text" aria-label={placeholder ?? "Reply"} placeholder={placeholder} />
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
    id: "m1",
    title: "@Alli#6011 @Sam#6012 Tighten **`mobile`** header [spec](https://alook.ai)",
    status: "blocked",
    latestNote: "Pick 72% or 85% opacity for @gus#1813",
    updatedAt: "2026-12-22T01:10:00.000Z",
    participants: [
      { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Pick 72% or 85% opacity for @gus#1813", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:10:00.000Z" },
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
          <CommunityRuntimeProvider value={{ runtime: registry.runtime }}>
            <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@alook.ai" }}>
              {children}
            </CurrentUserProvider>
          </CommunityRuntimeProvider>
        </CommunityDbProvider>
      </QueryClientProvider>
    )
  }
}

describe("Bot Tasks redesigned UI, pagination, forum routing, outbox isolation & GPU CSS contract", () => {
  beforeEach(() => {
    apiFetchMock.mockReset()
    toastApiErrorMock.mockReset()
    sendMessageAsyncMock.mockReset()
    uploadFileAsyncMock.mockReset()
  })

  it("cleans task preview text, resolves channel locations/pills accurately, and sorts timeline deterministically", () => {
    expect(formatTaskPreviewText("@Alli#6011 @Cecilia#7971 Fix **`Tasks`** [doc](https://a.b)", ["Alli", "Cecilia"]))
      .toBe("Fix **`Tasks`** doc")
    expect(formatTaskPreviewText("@gus#1813 @Elwira#8700 Sync `v0.1.112`", ["Elwira"]))
      .toBe("@gus Sync `v0.1.112`")
    expect(formatTaskPreviewText("hello@genztech.blog upgrade to monthly @Cecilia#7971", ["Cecilia"]))
      .toBe("hello@genztech.blog upgrade to monthly @Cecilia")
    expect(formatTaskPreviewText("@Alli#6011", ["Alli"])).toBe("@Alli")
    expect(formatTaskPreviewText("# Heading\n> quote")).toBe("Heading > quote")
    expect(formatTaskPlainText("Fix `task_detail.load` and _italic_ **bold**", ["Alli"])).toBe("Fix task_detail.load and italic bold")
    expect(formatTaskBlockerLabel([])).toBe("")
    expect(formatTaskBlockerLabel([{ name: "Gus" }])).toBe("Gus")
    expect(formatTaskBlockerLabel([{ name: "Gus" }, { name: "Jordan" }])).toBe("Gus +1")
    const botGrouped = groupTasksByBot([
      {
        ...MULTI_BOT_TASKS[0]!,
        blockedBy: [{ id: "u1", name: "Gus" }],
        participants: [
          { ...MULTI_BOT_TASKS[0]!.participants[0]!, blockedBy: [{ id: "u1", name: "Gus" }] },
          { botId: "b2", botName: "Sam", status: "running", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:02:00.000Z" },
        ],
      },
    ])
    expect(botGrouped.find((g) => g.botId === "b1")?.activeTasks[0]?.blockedBy).toEqual([{ id: "u1", name: "Gus" }])
    expect(botGrouped.find((g) => g.botId === "b2")?.activeTasks[0]?.blockedBy).toBeUndefined()

    // P2: work_thread/group_dm/dm checked BEFORE generic channelName
    expect(taskChannelPillMeta({ channelName: "Custom Work", channelType: "work_thread", participants: [] }))
      .toEqual({ showIcon: false, serverPrefix: "Workbench", label: "Custom Work" })
    expect(taskChannelPillMeta({ channelName: "Release Ops", channelType: "group_dm", participants: [] }))
      .toEqual({ showIcon: true, icon: "group", serverPrefix: "Group", label: "Release Ops" })
    expect(taskChannelPillMeta({ channelName: "Maya", channelType: "dm", participants: [] }))
      .toEqual({ showIcon: false, serverPrefix: "DM", label: "Maya" })
    expect(formatTaskLocationLabel({ channelName: "gus-board", channelType: "text", participants: [] }, "Alook"))
      .toBe("Alook / gus-board")
    expect(formatTaskLocationLabel({ channelName: null, channelType: "dm", participants: [{ botId: "b1", botName: "Alli", status: "running", updatedAt: "", createdAt: "" }] }))
      .toBe("DM · @Alli")

    // P1-1: deterministic strict binary tie-break ordering (source first, then createdAt ASC, id ASC)
    const timeline = buildTaskDetailTimeline(
      { id: "src", type: "chat", seq: 1, authorId: "u1", content: "root", createdAt: "2026-12-22T01:05:00.000Z" },
      [
        { id: "r_b", type: "chat", seq: 3, authorId: "u1", content: "b", createdAt: "2026-12-22T01:02:00.000Z" },
        { id: "r_a", type: "chat", seq: 2, authorId: "u1", content: "a", createdAt: "2026-12-22T01:02:00.000Z" },
      ],
      [{ id: "e1", botId: "b1", botName: "Alli", kind: "marked", createdAt: "2026-12-22T01:02:00.000Z" }],
    )
    expect(timeline.map((i) => i.id)).toEqual(["msg:src", "ev:e1", "msg:r_a", "msg:r_b"])
  })

  it("renders redesigned Status|Bot Tabs header (zero filter menu), omits Running sub-header when 0 blocked, cleans titles across Status & Bot views, and handles empty state", () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const view = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} showClose onClose={onClose} />)

    expect(view.getByLabelText("Close tasks")).toBeTruthy()
    expect(view.queryByTestId("tasks-filter-trigger")).toBeNull()
    expect(view.getByTestId("overview-groupby-status")).toBeTruthy()
    expect(view.getByTestId("overview-groupby-bot")).toBeTruthy()
    // Done tasks are omitted from Combo Tasks card
    expect(view.queryByTestId("overview-task-row-m3")).toBeNull()
    // Zero nested buttons inside task row
    expect(view.getByTestId("overview-task-row-m1").querySelectorAll("button")).toHaveLength(0)
    // Title & note stripped of #NNNN and leading participant mentions
    expect(view.getByTestId("overview-task-row-m1").textContent).not.toContain("#6011")
    expect(view.getByTestId("overview-task-row-m1").textContent).not.toContain("#1813")
    expect(view.getByTestId("overview-task-row-m1").textContent).toContain("Tighten mobile header spec")

    // Running has 6 items -> Show 1 more expands cleanly
    fireEvent.click(view.getByTestId("overview-show-more-running"))
    expect(view.getByTestId("overview-task-row-r0")).toBeTruthy()

    // Switch to Bot tab -> unique testids per (task, bot) and ALL participating bot mentions stripped from title
    fireEvent.click(view.getByTestId("overview-groupby-bot"))
    expect(view.getByTestId("bot-tasks-overview").getAttribute("data-group-by")).toBe("bot")
    expect(view.getByTestId("overview-task-row-m1-b1").textContent).toContain("Tighten mobile header spec")
    expect(view.getByTestId("overview-task-row-m1-b1").textContent).not.toContain("@Sam")
    fireEvent.click(view.getByTestId("overview-task-row-m1-b1"))
    expect(onSelect).toHaveBeenCalled()

    // Switch back to Status tab with 0 blocked tasks -> omits redundant "Running" sub-header ("Say it once")
    fireEvent.click(view.getByTestId("overview-groupby-status"))
    const runningOnly = [makeTask({ id: "solo", title: "Solo bot task", latestNote: null, channelType: "group_dm", channelName: "Release Ops", serverId: null })]
    view.rerender(<BotTasksOverview tasks={runningOnly} onSelectTask={onSelect} showClose onClose={onClose} />)
    expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Working…")
    expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Group / Release Ops")
    expect(view.queryByText("Running")).toBeNull()

    // Done-only & empty state
    const doneOnlyEmpty = render(<BotTasksOverview tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />)
    expect(doneOnlyEmpty.getByText(/When a bot takes something on/i)).toBeTruthy()
    doneOnlyEmpty.unmount()
    const empty = render(<BotTasksOverview tasks={[]} onSelectTask={onSelect} />)
    expect(empty.getByText(/When a bot takes something on/i)).toBeTruthy()
  })

  it("renders MessageTaskPill and redesigned TaskDetailView (real accepted Composer, replyTo selection/cancel, newest-first Load older & scroll anchor)", () => {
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
    expect(overviewWithServer.getByTestId("overview-task-row-m1").textContent).toContain("Alook / design-review")
    expect(apiFetchMock).not.toHaveBeenCalled()
    overviewWithServer.unmount()

    const onOpen = vi.fn()
    const pill = render(<MessageTaskPill task={MULTI_BOT_TASKS[0]!} onOpen={onOpen} />)
    expect(pill.getByTestId("message-task-pill-m1").textContent).toContain("Alli +3")
    expect(pill.getByTestId("message-task-pill-m1").textContent).not.toContain("#1813")
    fireEvent.click(pill.getByTestId("message-task-pill-m1"))
    expect(onOpen).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])
    pill.unmount()

    const events: BotTaskEvent[] = [
      { id: "e0", botId: "b1", botName: "Alli", kind: "marked", note: "Started", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "e4", botId: "b2", botName: "Sam", kind: "done", note: "Verified 390px", createdAt: "2026-12-22T01:08:00.000Z" },
    ]
    const onJump = vi.fn()
    const onAcceptSend = vi.fn(() => true)
    const onLoadOlder = vi.fn()
    const sourceMsg = { id: "m1", channelId: "ch1", type: "chat" as const, seq: 41, authorId: "u1", authorName: "Gus", content: "Original ask", createdAt: "2026-12-22T00:59:00.000Z" }
    const replyMsg = { id: "r1", channelId: "ch1", type: "chat" as const, seq: 42, authorId: "u1", authorName: "Gus", content: "Go with 85%", createdAt: "2026-12-22T01:05:00.000Z" }

    // While hasMoreOlder=true, sourceMessage is NOT shown at top yet; Load older button is shown
    const detail = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyMsg]}
        events={events}
        canReply
        hasMoreOlder
        onLoadOlder={onLoadOlder}
        onJumpToMessage={onJump}
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    expect(detail.getByTestId("mock-composer").getAttribute("data-hide-attach")).toBe("false")
    expect(detail.getByTestId("mock-composer").getAttribute("data-send-contract")).toBe("accepted")
    expect(detail.queryByText("Original ask")).toBeNull()
    fireEvent.click(detail.getByTestId("task-load-older"))
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // Once hasMoreOlder=false after Load older triggered captureAnchor(), sourceMessage prepends with scroll-anchor height compensation
    const scrollViewport = detail.getByLabelText("Task conversation and progress")
    Object.defineProperty(scrollViewport, "scrollHeight", { value: 400, configurable: true })
    Object.defineProperty(scrollViewport, "clientHeight", { value: 300, configurable: true })
    scrollViewport.scrollTop = 20
    fireEvent.scroll(scrollViewport)
    fireEvent.click(detail.getByTestId("task-load-older"))
    Object.defineProperty(scrollViewport, "scrollHeight", { value: 650, configurable: true })
    detail.rerender(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyMsg]}
        events={events}
        canReply
        hasMoreOlder={false}
        onLoadOlder={onLoadOlder}
        onJumpToMessage={onJump}
        onAcceptSend={onAcceptSend}
      />,
    )
    expect(detail.getByText("Original ask")).toBeTruthy()
    expect(scrollViewport.scrollTop).toBe(270) // prevScrollTop (20) + delta (650 - 400)
    expect(detail.queryByTestId("task-load-older")).toBeNull()
    expect(detail.getByTestId("task-detail-jump").textContent).toContain("Alook /")
    fireEvent.click(detail.getByTestId("task-detail-jump"))
    expect(onJump).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])

    // Default send replies to latest confirmed reply (r1) in task.channelId (ensures continuity in the reply chain)
    const input = detail.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: "Go with 85%" } })
    fireEvent.submit(detail.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "Go with 85%",
      replyTo: expect.objectContaining({ id: "r1" }),
      targetChannelId: "ch1",
    }))
    expect(input.value).toBe("")
    detail.unmount()

    // Unified default replyTo rules across ALL channel types (text + Forum Post):
    // (a) Non-forum with [r1, r2, temp_optimistic] -> defaults to r2 (newest confirmed, skips temp_optimistic)
    onAcceptSend.mockClear()
    const r2Msg = { id: "r2", channelId: "ch1", type: "chat" as const, seq: 43, authorId: "b1", authorName: "Alli", content: "Updated spacing", createdAt: "2026-12-22T01:06:00.000Z" }
    const tempOptimisticMsg = { id: "temp_12345", channelId: "ch1", type: "chat" as const, authorId: "u1", authorName: "Gus", content: "In-flight msg", createdAt: "2026-12-22T01:07:00.000Z" }
    const multiReplyView = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyMsg, r2Msg, tempOptimisticMsg]}
        canReply
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    const multiInput = multiReplyView.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(multiInput, { target: { value: "Follow-up on latest" } })
    fireEvent.submit(multiReplyView.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "Follow-up on latest",
      replyTo: expect.objectContaining({ id: "r2" }),
      targetChannelId: "ch1",
    }))
    multiReplyView.unmount()

    // (b) Non-forum with 0 replies -> falls back to sourceMessage.id (m1)
    onAcceptSend.mockClear()
    const noReplyView = render(
      <TaskDetailView task={MULTI_BOT_TASKS[0]!} sourceMessage={sourceMsg} replies={[]} canReply onAcceptSend={onAcceptSend} />,
      { wrapper },
    )
    const noReplyInput = noReplyView.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(noReplyInput, { target: { value: "First reply" } })
    fireEvent.submit(noReplyView.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "First reply",
      replyTo: expect.objectContaining({ id: "m1" }),
      targetChannelId: "ch1",
    }))
    noReplyView.unmount()

    // (c) Explicit initialReplyTarget on r1 -> sends with r1.id; cancel resets to latest confirmed reply
    onAcceptSend.mockClear()
    const withReply = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyMsg, r2Msg]}
        canReply
        initialReplyTarget={{ id: "r1", authorName: "Gus", text: "Go with 85%" }}
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    expect(withReply.getByTestId("mock-reply-banner").textContent).toContain("Replying to Gus")
    const explicitInput = withReply.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(explicitInput, { target: { value: "Targeting r1" } })
    fireEvent.submit(withReply.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "Targeting r1",
      replyTo: expect.objectContaining({ id: "r1" }),
    }))
    withReply.unmount()

    // (d) Forum Post with existing replies [fr1, fr2] in threadChannelId -> defaults to fr2.id in threadChannelId
    onAcceptSend.mockClear()
    const forumTaskUnified = makeTask({ id: "f_uni", channelId: "ch_forum", channelName: "roadmap", channelType: "forum", serverId: "srv1", messageSeq: 10 })
    const forumOpenerMsg = { id: "f_uni", channelId: "ch_forum", type: "chat" as const, seq: 10, authorId: "u1", authorName: "Gus", content: "Forum post", createdAt: "2026-12-22T00:50:00.000Z" }
    const forumReply1 = { id: "fr1", channelId: "th_post", type: "chat" as const, seq: 1, authorId: "b3", authorName: "Alex", content: "First post comment", createdAt: "2026-12-22T00:55:00.000Z" }
    const forumReply2 = { id: "fr2", channelId: "th_post", type: "chat" as const, seq: 2, authorId: "u1", authorName: "Gus", content: "Second post comment", createdAt: "2026-12-22T01:00:00.000Z" }
    const forumWithReplies = render(
      <TaskDetailView
        task={forumTaskUnified}
        sourceMessage={forumOpenerMsg}
        replies={[forumReply1, forumReply2]}
        canReply
        replyChannelId="th_post"
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    const forumWithRepliesInput = forumWithReplies.getByPlaceholderText(/Reply to Alex/i) as HTMLInputElement
    fireEvent.change(forumWithRepliesInput, { target: { value: "Continuing forum thread" } })
    fireEvent.submit(forumWithReplies.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "Continuing forum thread",
      replyTo: expect.objectContaining({ id: "fr2" }),
      targetChannelId: "th_post",
    }))
    forumWithReplies.unmount()

    // (e) Brand-new empty Forum Post (0 replies in threadChannelId) -> sends to threadChannelId with replyTo: null (never cross-channel opener)
    onAcceptSend.mockClear()
    const emptyForumView = render(
      <TaskDetailView
        task={forumTaskUnified}
        sourceMessage={forumOpenerMsg}
        replies={[]}
        canReply
        replyChannelId="th_post"
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    const emptyForumInput = emptyForumView.getByPlaceholderText(/Reply to Alex/i) as HTMLInputElement
    fireEvent.change(emptyForumInput, { target: { value: "First comment in forum post" } })
    fireEvent.submit(emptyForumView.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenLastCalledWith(expect.objectContaining({
      content: "First comment in forum post",
      replyTo: null,
      targetChannelId: "th_post",
    }))
    emptyForumView.unmount()

    // Cancel explicit reply banner resets cleanly
    const withCancel = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyMsg]}
        canReply
        initialReplyTarget={{ id: "r1", authorName: "Gus", text: "Go with 85%" }}
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    fireEvent.click(withCancel.getByTestId("mock-cancel-reply"))
    expect(withCancel.queryByTestId("mock-reply-banner")).toBeNull()
    withCancel.unmount()

    // Group DM / DM / Work thread pill labels + canReply=false hides composer
    const groupView = render(<TaskDetailView task={MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!} canReply={false} onAcceptSend={onAcceptSend} />, { wrapper })
    expect(groupView.getByTestId("task-detail-jump").textContent).toContain("Group chat")
    expect(groupView.queryByTestId("mock-composer")).toBeNull()
  })

  it("supports Combo 2-card deck swap (click, keyboard, touch), back-card inert/aria-hidden, done-only non-stacking, and idle trigger", async () => {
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
    const tasksBackContent = stacked.getByTestId("combo-card-tasks").firstElementChild as HTMLElement
    expect(tasksBackContent.getAttribute("aria-hidden")).toBe("true")
    expect(tasksBackContent.hasAttribute("inert")).toBe(true)

    fireEvent.click(stacked.getByTestId("combo-deck-peek-tasks"))
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("tasks")
    fireEvent.keyDown(stacked.getByTestId("combo-card-deck"), { key: "ArrowLeft" })
    expect(stacked.getByTestId("combo-card-deck").getAttribute("data-front-card")).toBe("live")

    const deck = stacked.getByTestId("combo-card-deck")
    const viewport = deck.querySelector("[data-slot='combo-card-deck-viewport']") as HTMLElement
    const setPointerCapture = vi.fn()
    viewport.setPointerCapture = setPointerCapture
    viewport.releasePointerCapture = vi.fn()
    viewport.hasPointerCapture = () => true

    // Vertical scroll yields immediately (pan-y, zero setPointerCapture)
    fireEvent.pointerDown(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 100, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    fireEvent.pointerUp(viewport, { pointerId: 4, isPrimary: true, pointerType: "touch", clientX: 102, clientY: 140 })
    expect(setPointerCapture).not.toHaveBeenCalled()
    expect(viewport.getAttribute("data-deck-phase")).toBe("idle")

    // Drag left past threshold -> settling -> transitionend completes commit without unused data-deck-dir
    Object.defineProperty(viewport, "clientWidth", { value: 340, configurable: true })
    fireEvent.pointerDown(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 220, clientY: 100 })
    fireEvent.pointerMove(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 110, clientY: 102 })
    expect(viewport.getAttribute("data-deck-phase")).toBe("dragging")
    expect(viewport.getAttribute("data-deck-dir")).toBeNull()
    fireEvent.pointerUp(viewport, { pointerId: 6, isPrimary: true, pointerType: "touch", clientX: 110, clientY: 102 })
    const incomingSlot = viewport.querySelector('[data-deck-slot="1"]') as HTMLElement
    const trEv = new Event("transitionend", { bubbles: true })
    Object.defineProperty(trEv, "propertyName", { value: "transform" })
    act(() => { incomingSlot.dispatchEvent(trEv) })
    expect(deck.getAttribute("data-front-card")).toBe("tasks")
    stacked.unmount()

    const doneOnly = render(
      <ActiveSessionsRailCounterView snapshot={LIVE_SNAPSHOT} initialOpen tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(doneOnly.queryByTestId("combo-card-deck")).toBeNull())
    doneOnly.unmount()

    const idle = render(
      <ActiveSessionsRailCounterView snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT} initialOpen tasks={MULTI_BOT_TASKS} onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(idle.getByTestId("bot-tasks-overview")).toBeTruthy())
    expect(idle.queryByTestId("combo-card-deck")).toBeNull()
  })

  it("gates useBotTasks on WS hasBotTasks, supports useBotTaskDetail newest-first infinite pagination, and invalidates open forum/thread details on WS events", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
    })
    registry.runtime.ws.actions.applyBotRuntimeSnapshot([], [])
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks") return { tasks: MULTI_BOT_TASKS }
      if (url === "/api/community/bots/tasks/m1") {
        return {
          task: MULTI_BOT_TASKS[0],
          sourceMessage: { id: "m1", type: "chat", seq: 41, authorId: "u1", content: "Root", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [{ id: "r_new", type: "chat", seq: 43, authorId: "b1", content: "Newest", createdAt: "2026-12-22T01:05:00.000Z" }],
          events: [],
          canReply: true,
          replyChannelId: "th_post",
          threadChannelId: "th_post",
          hasMoreOlder: true,
          nextBeforeCursor: "2026-12-22T01:05:00.000Z|r_new",
        }
      }
      if (url.startsWith("/api/community/bots/tasks/m1?before=")) {
        return {
          task: MULTI_BOT_TASKS[0],
          sourceMessage: { id: "m1", type: "chat", seq: 41, authorId: "u1", content: "Root", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [{ id: "r_old", type: "chat", seq: 42, authorId: "u1", content: "Older", createdAt: "2026-12-22T01:01:00.000Z" }],
          events: [{ id: "ev_old", botId: "b1", botName: "Alli", kind: "marked", createdAt: "2026-12-22T01:00:00.000Z" }],
          canReply: true,
          replyChannelId: "th_post",
          threadChannelId: "th_post",
          hasMoreOlder: false,
          nextBeforeCursor: null,
        }
      }
      return { bots: [] }
    })

    const hook = renderHook(() => ({ list: useBotTasks({ enabled: true }), ch1: useChannelBotTasksMap("ch1") }), { wrapper })
    expect(apiFetchMock).not.toHaveBeenCalled()
    act(() => {
      handleBotTaskUpdate({ type: "community:bot_task.update", botId: "*", channelId: "*", messageId: "*", state: "sync", updatedAt: "2026-12-22T01:00:00.000Z" }, { queryClient: client } as never)
    })
    await waitFor(() => expect(hook.result.current.list.tasks).toHaveLength(MULTI_BOT_TASKS.length))

    // useBotTaskDetail loads page 1 (newest), then loadOlder fetches page 2 and merges oldest -> newest without duplicates
    const detailHook = renderHook(() => useBotTaskDetail("m1"), { wrapper })
    await waitFor(() => expect(detailHook.result.current.data?.replies.map((r) => r.id)).toEqual(["r_new"]))
    expect(detailHook.result.current.hasMoreOlder).toBe(true)
    act(() => { detailHook.result.current.loadOlder() })
    await waitFor(() => expect(detailHook.result.current.data?.replies.map((r) => r.id)).toEqual(["r_old", "r_new"]))
    expect(detailHook.result.current.hasMoreOlder).toBe(false)

    // Coalesced (250ms) WS refresh on pages.length === 2: burst of 4 WS events triggers ONE single-RTT page-0 refresh,
    // preserving bridge item r_new, pages[1] (r_old), sourceMessage, and hasMoreOlder=false!
    const invSpy = vi.spyOn(client, "invalidateQueries")
    apiFetchMock.mockClear()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks/m1") {
        return {
          task: MULTI_BOT_TASKS[0],
          sourceMessage: { id: "m1", type: "default", seq: 41, authorId: "u1", content: "Root", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [
            { id: "r_new", type: "default", seq: 43, authorId: "b1", content: "Newest", createdAt: "2026-12-22T01:05:00.000Z" },
            {
              id: "reply_thread_live", type: "default", seq: 44, authorId: "b1", content: "Forum thread reply",
              embeds: [{
                kind: "bot_memory_updated", version: 1, botId: "b1", eventId: "ev_mem_1", occurredAt: "2026-12-22T01:13:00.000Z",
                memoryChanged: true, addedLines: 1, removedLines: 0,
                sections: [{ section: "Facts", changes: [{ op: "added", text: "Verified pagination" }] }],
              }],
              createdAt: "2026-12-22T01:13:00.000Z",
            },
          ],
          events: [],
          canReply: true,
          replyChannelId: "th_post",
          threadChannelId: "th_post",
          hasMoreOlder: true,
          nextBeforeCursor: "2026-12-22T01:05:00.000Z|r_new",
        }
      }
      return { tasks: MULTI_BOT_TASKS }
    })

    act(() => {
      handleBotTaskUpdate({ type: "community:bot_task.update", botId: "b1", channelId: "ch1", messageId: "m1", state: "blocked", updatedAt: "2026-12-22T01:10:00.000Z" }, { queryClient: client } as never)
      handleMessageCreate(
        {
          type: "community:message.create",
          channelId: "th_post",
          serverId: "srv1",
          profiles: [{ id: "b1", name: "Alli", discriminator: "6011", avatar: null, avatarVersion: 0, kind: "bot" }],
          message: {
            id: "reply_thread_live",
            channelId: "th_post",
            authorId: "b1",
            content: "Forum thread reply",
            type: "chat",
            seq: 44,
            replyToId: null,
            clientNonce: "n_live",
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
      handleMessageDelete({ type: "community:message.delete", channelId: "th_post", messageId: "r_x", seq: 43, deletedAt: "2026-12-22T01:14:00.000Z", lastMessageAt: null }, { queryClient: client } as never)
      handleMessageUpdated({ type: "community:message.updated", channelId: "th_post", messageId: "r_old" } as never, { queryClient: client } as never)
    })
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks(), exact: true }))
    // Wait for single coalesced 250ms single-RTT page-0 refresh -> older page r_old + r_new + reply_thread_live are ALL preserved,
    // hasMoreOlder stays false, and DB type "default" -> "chat" + embed projected!
    await waitFor(() => expect(detailHook.result.current.data?.replies.map((r) => r.id)).toEqual(["r_old", "r_new", "reply_thread_live"]))
    expect(detailHook.result.current.hasMoreOlder).toBe(false)
    expect(detailHook.result.current.data?.sourceMessage.type).toBe("chat")
    expect(detailHook.result.current.data?.replies[2]!.type).toBe("chat")
    expect(detailHook.result.current.data?.replies[2]!.botMemoryUpdate).toBeDefined()
    const detailCalls = apiFetchMock.mock.calls.filter(([u]) => typeof u === "string" && u.startsWith("/api/community/bots/tasks/m1"))
    expect(detailCalls.map(([u]) => u)).toEqual(["/api/community/bots/tasks/m1"])

    invSpy.mockClear()
    handleBotRuntimeUpdate({ type: "community:bot.runtime_update", bots: [], removedBotIds: ["b1"] }, { queryClient: client } as never)
    expect(invSpy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: communityKeys.botTasks(), exact: true }))

    // Unmounting/closing cancels any future WS refreshes (0 HTTP fetches when closed!)
    detailHook.unmount()
    apiFetchMock.mockClear()
    handleBotTaskUpdate({ type: "community:bot_task.update", botId: "b1", channelId: "ch1", messageId: "m1", state: "running", updatedAt: "2026-12-22T01:15:00.000Z" }, { queryClient: client } as never)
    await new Promise((r) => setTimeout(r, 320))
    expect(apiFetchMock.mock.calls.filter(([u]) => typeof u === "string" && u.startsWith("/api/community/bots/tasks/m1"))).toHaveLength(0)
  })

  it("renders TaskDetailSheet with 0ms optimistic send, strict same-channel outbox isolation, Forum Post thread routing, and LazyTaskDetailSheet clean title", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const jumpToSeq = vi.fn()
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ jumpToSeq, navigate, navigatePath })
    client.setQueryData(communityKeys.botTasks(), { tasks: MULTI_BOT_TASKS })

    // Pending sendMessageAsync so we observe the 0ms optimistic outbox row immediately before HTTP finishes!
    let resolveSend!: (val: unknown) => void
    sendMessageAsyncMock.mockImplementation(() => new Promise((r) => { resolveSend = r }))

    apiFetchMock.mockResolvedValue({
      task: MULTI_BOT_TASKS[0],
      sourceMessage: { id: "m1", channelId: "ch1", type: "chat", seq: 41, authorId: "u1", authorName: "Gus", content: "Original", createdAt: "2026-12-22T00:59:00.000Z" },
      replies: [],
      events: [],
      canReply: true,
      replyChannelId: "ch1",
      threadChannelId: null,
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })

    const onOpenChange = vi.fn()
    const sheet = render(<TaskDetailSheet messageId="m1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(sheet.getByTestId("task-detail-m1")).toBeTruthy())

    // Invariant #3: unrelated message in the SAME channel (ch1) with no replyTo MUST NOT bleed into TaskDetailSheet!
    act(() => {
      acceptMessageIntent(registry.runtime, { kind: "channel", id: "ch1", serverId: "srv1" }, {
        content: "Unrelated ch1 message",
        author: { id: "owner_1", name: "Owner", avatar: "O" },
      })
    })
    expect(sheet.queryByText("Unrelated ch1 message")).toBeNull()

    // Send inside TaskDetailSheet -> appears at 0ms optimistically while HTTP is still in-flight!
    const input = sheet.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: "Optimistic ship it" } })
    fireEvent.submit(sheet.getByTestId("mock-composer"))
    expect(input.value).toBe("")
    expect(sheet.getByText("Optimistic ship it")).toBeTruthy()
    await waitFor(() => expect(sendMessageAsyncMock).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "ch1",
      content: "Optimistic ship it",
      replyToId: "m1",
    })))
    resolveSend({ message: { id: "m_confirmed" } })
    sheet.unmount()

    // Invariant #2 (Bug #3): Forum Post task routes sends to replyChannelId (th_post) with replyToId=undefined AND jumps straight to th_post!
    sendMessageAsyncMock.mockReset()
    sendMessageAsyncMock.mockResolvedValue({ message: { id: "m_forum_reply" } })
    const forumTask = makeTask({ id: "f1", channelId: "ch_forum", channelName: "roadmap", channelType: "forum", serverId: "srv1", messageSeq: 10 })
    apiFetchMock.mockResolvedValueOnce({
      task: forumTask,
      sourceMessage: { id: "f1", channelId: "ch_forum", type: "chat", seq: 10, authorId: "u1", authorName: "Gus", content: "Forum post", createdAt: "2026-12-22T00:50:00.000Z" },
      replies: [],
      events: [],
      canReply: true,
      replyChannelId: "th_post",
      threadChannelId: "th_post",
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })
    const forumSheet = render(<TaskDetailSheet messageId="f1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(forumSheet.getByTestId("task-detail-f1")).toBeTruthy())
    const forumInput = forumSheet.getByPlaceholderText(/Reply to Alex/i) as HTMLInputElement
    fireEvent.change(forumInput, { target: { value: "Reply inside forum post" } })
    fireEvent.submit(forumSheet.getByTestId("mock-composer"))
    await waitFor(() => expect(sendMessageAsyncMock).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "th_post",
      forumParentChannelId: "ch_forum",
      content: "Reply inside forum post",
      replyToId: undefined,
    })))
    fireEvent.click(forumSheet.getByTestId("task-detail-jump"))
    expect(navigate.mock.calls[0]?.slice(0, 2)).toEqual(["srv1", "th_post"])
    forumSheet.unmount()

    // work_thread jump uses canonical /c/me/threads/:id?seq=
    const workTask: BotTask = { ...MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!, id: "w1", messageId: "w1", channelId: "wt_1", channelType: "work_thread", messageSeq: 7 }
    apiFetchMock.mockResolvedValueOnce({ task: workTask, sourceMessage: null, replies: [], events: [], canReply: false })
    const workSheet = render(<TaskDetailSheet messageId="w1" open onOpenChange={onOpenChange} />, { wrapper: makeWrapper(client, registry) })
    await waitFor(() => expect(workSheet.getByTestId("task-detail-w1")).toBeTruthy())
    fireEvent.click(workSheet.getByTestId("task-detail-jump"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/threads/wt_1?seq=7")
    workSheet.unmount()

    // LazyTaskDetailSheet cleans title for DesktopChatPane tab (zero raw #NNNN/markdown)
    apiFetchMock.mockResolvedValue({ task: MULTI_BOT_TASKS[0], sourceMessage: null, replies: [], events: [], canReply: false })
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
    expect(paneHost.active?.title).toBe("Tighten mobile header spec")
    expect(paneHost.active?.title).not.toContain("#6011")
    await act(async () => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
  })

  it("keeps Combo deck animations strictly GPU-composited, overflow-visible on mobile (no swipe clip), and isolated from public pill CSS", () => {
    const dir = dirname(fileURLToPath(import.meta.url))
    const deckCss = readFileSync(resolve(dir, "combo-deck.module.css"), "utf8")
    expect(deckCss).not.toMatch(/overflow-x:\s*clip/)
    expect(deckCss).toMatch(/\.comboDeckStage[\s\S]*?overflow:\s*visible;/)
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

    const msgs = [
      { id: "c0", type: "chat" as const, seq: 1, authorId: "viewer-1", authorName: "Viewer", content: "Root", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "c1", type: "chat" as const, seq: 2, authorId: "b1", authorName: "Helper", content: "Step 1", replyTo: { id: "c0", authorId: "viewer-1", authorName: "Viewer", text: "Root" }, createdAt: "2026-12-22T01:00:05.000Z" },
      { id: "c2", type: "chat" as const, seq: 3, authorId: "b1", authorName: "Helper", content: "Step 2", replyTo: { id: "c1", authorId: "b1", authorName: "Helper", text: "Step 1" }, createdAt: "2026-12-22T01:00:10.000Z" },
      { id: "c3", type: "chat" as const, seq: 4, authorId: "b1", authorName: "Helper", content: "Step 3", replyTo: { id: "c2", authorId: "b1", authorName: "Helper", text: "Step 2" }, createdAt: "2026-12-22T01:00:20.000Z" },
    ]
    const taskSet = new Set(["c2"])
    const foldOpts = { enabled: true, viewerUserId: "viewer-1", expandedGroups: new Set<string>(), revealMessageId: null }
    const withoutTask = flattenMessageItems(msgs, undefined, false, false, false, "viewer-1", undefined, undefined, false, undefined, undefined, false, foldOpts)
    expect(withoutTask.some((i) => i.kind === "message_chain_fold")).toBe(true)
    const withTask = flattenMessageItems(msgs, undefined, false, false, false, "viewer-1", undefined, undefined, false, undefined, taskSet, false, foldOpts, taskSet)
    expect(withTask.some((i) => i.kind === "message_chain_fold")).toBe(false)
    const c2Plain = flattenMessageItems([msgs[2]!], undefined, false, false, false).find((i) => i.kind === "message")!
    const c2Task = withTask.find((i) => i.kind === "message" && i.m.id === "c2")!
    expect(resolveItemCacheKey(c2Task)).not.toBe(resolveItemCacheKey(c2Plain))
  })

  it("covers TaskDetailView reply selection (incl. forum opener guard), jump-reply, copy, scroll-top auto-load, and progress avatar events", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

    const onJump = vi.fn()
    const onAcceptSend = vi.fn(() => true)
    const onLoadOlder = vi.fn()
    const sourceMsg = { id: "m1", channelId: "ch1", type: "chat" as const, seq: 41, authorId: "u1", authorName: "Gus", content: "Original ask", createdAt: "2026-12-22T00:59:00.000Z" }
    const replyInDom = {
      id: "r1", channelId: "ch1", type: "chat" as const, seq: 42, authorId: "u2", authorName: "Maya", content: "Reply to root",
      replyTo: { id: "m1", authorName: "Gus", text: "Original ask" },
      createdAt: "2026-12-22T01:02:00.000Z",
    }
    const replyMissingTarget = {
      id: "r2", channelId: "ch1", type: "chat" as const, seq: 43, authorId: "b1", authorName: "Alli", content: "Reply to older",
      replyTo: { id: "m_older_unloaded", authorName: "Gus", text: "Earlier" },
      createdAt: "2026-12-22T01:03:00.000Z",
    }
    const progressEvent: BotTaskEvent = {
      id: "ev_prog", botId: "b1", botName: "Alli", kind: "progress", note: "Finished **CSS** check", createdAt: "2026-12-22T01:04:00.000Z",
    }

    const view = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyInDom, replyMissingTarget]}
        events={[progressEvent]}
        canReply
        hasMoreOlder={false}
        onLoadOlder={onLoadOlder}
        onJumpToMessage={onJump}
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    expect(view.getByTestId("task-event-ev_prog").textContent).toContain("Finished CSS check")

    // Hovering a reply message mounts its action toolbar; clicking Reply opens reply banner targeting r1
    const replyRow = view.container.querySelector('[data-task-message-id="r1"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.pointerEnter(replyRow, { pointerType: "mouse" })
    fireEvent.click(view.getByRole("button", { name: "Reply" }))
    expect(view.getByTestId("mock-reply-banner").textContent).toContain("Maya")

    // Context menu -> Copy Text exercises copyMessageText
    const sourceInner = view.container.querySelector('[data-task-message-id="m1"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.contextMenu(sourceInner, { button: 2, clientX: 120, clientY: 160 })
    await waitFor(() => expect(view.getByRole("menuitem", { name: "Copy Text" })).toBeTruthy())
    fireEvent.click(view.getByRole("menuitem", { name: "Copy Text" }))
    expect(writeText).toHaveBeenCalledWith("Original ask")

    // Hovering source message and clicking reply preview jumps via scrollIntoView, or falls back to onJumpToMessage when unloaded
    const sourceRow = view.container.querySelector('[data-task-message-id="m1"]') as HTMLElement
    const scrollIntoView = vi.fn()
    sourceRow.scrollIntoView = scrollIntoView
    fireEvent.click(view.getByText("Original ask", { selector: "span" }).closest("button")!)
    expect(scrollIntoView).toHaveBeenCalled()
    fireEvent.click(view.getByText("Earlier", { selector: "span" }).closest("button")!)
    expect(onJump).toHaveBeenCalledWith(MULTI_BOT_TASKS[0])

    // Auto-load older when scrolling near top (scrollTop <= 48)
    view.rerender(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyInDom]}
        events={[progressEvent]}
        canReply
        hasMoreOlder
        isLoadingOlder={false}
        onLoadOlder={onLoadOlder}
        onJumpToMessage={onJump}
        onAcceptSend={onAcceptSend}
      />,
    )
    const scroller = view.getByLabelText("Task conversation and progress")
    Object.defineProperty(scroller, "scrollHeight", { value: 500, configurable: true })
    Object.defineProperty(scroller, "clientHeight", { value: 300, configurable: true })
    scroller.scrollTop = 10
    fireEvent.scroll(scroller)
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    view.unmount()

    // P1-3: Forum opener (cross-channel ch_forum vs replyChannelId th_post) hides Reply button cleanly
    const forumTask = makeTask({ id: "f1", channelId: "ch_forum", channelName: "roadmap", channelType: "forum", serverId: "srv1", messageSeq: 10 })
    const forumOpener = { id: "f1", channelId: "ch_forum", type: "chat" as const, seq: 10, authorId: "u1", authorName: "Gus", content: "Forum opener", createdAt: "2026-12-22T00:50:00.000Z" }
    const forumView = render(
      <TaskDetailView
        task={forumTask}
        sourceMessage={forumOpener}
        replies={[]}
        canReply
        replyChannelId="th_post"
        threadChannelId="th_post"
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    const forumRow = forumView.container.querySelector('[data-task-message-id="f1"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.pointerEnter(forumRow, { pointerType: "mouse" })
    expect(forumView.queryByRole("button", { name: "Reply" })).toBeNull()
    forumView.unmount()

    // P1-3: Text-channel task with child side thread allows clicking Reply on side-thread message and routes send to th_side
    onAcceptSend.mockClear()
    const sideMsg = {
      id: "r_side", channelId: "th_side", type: "chat" as const, seq: 1, authorId: "b1", authorName: "Alli",
      content: "Side thread update", createdAt: "2026-12-22T01:05:00.000Z",
    }
    const sideView = render(
      <TaskDetailView
        task={MULTI_BOT_TASKS[0]!}
        sourceMessage={sourceMsg}
        replies={[replyInDom, sideMsg]}
        canReply
        replyChannelId="ch1"
        threadChannelId="th_side"
        onAcceptSend={onAcceptSend}
      />,
      { wrapper },
    )
    const sideRow = sideView.container.querySelector('[data-task-message-id="r_side"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.pointerEnter(sideRow, { pointerType: "mouse" })
    fireEvent.click(sideView.getByRole("button", { name: "Reply" }))
    expect(sideView.getByTestId("mock-reply-banner").textContent).toContain("Alli")
    const sideInput = sideView.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(sideInput, { target: { value: "Reply inside side thread" } })
    fireEvent.submit(sideView.getByTestId("mock-composer"))
    expect(onAcceptSend).toHaveBeenCalledWith(expect.objectContaining({
      content: "Reply inside side thread",
      targetChannelId: "th_side",
      replyTo: expect.objectContaining({ id: "r_side", channelId: "th_side" }),
    }))
    sideView.unmount()
  })

  it("covers TaskDetailSheet error/skeleton/preview states, wire attachment normalization, failed outbox retry+dismiss, jumps, and fail-closed mention rosters (P0-3)", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const jumpToSeq = vi.fn()
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ jumpToSeq, navigate, navigatePath })
    registry.runtime.ui.actions.setCurrentChannelId("ch1")
    const wrapper = makeWrapper(client, registry)

    // 1. Preview mode delegates to optional onPreviewSend callback (production bundle stays slim)
    const onPreviewSend = vi.fn(() => true)
    const previewSheet = render(
      <TaskDetailSheet
        messageId="m1"
        open
        previewData={{
          task: MULTI_BOT_TASKS[0]!,
          sourceMessage: { id: "m1", channelId: "ch1", type: "chat", seq: 41, authorId: "u1", authorName: "Gus", content: "Preview root", createdAt: "2026-12-22T00:59:00.000Z" },
          replies: [],
          events: [],
          canReply: true,
          replyChannelId: "ch1",
        }}
        previewViewer={{ id: "owner_1", name: "Owner", avatar: "O" }}
        previewMembers={[]}
        onPreviewSend={onPreviewSend}
        onOpenChange={vi.fn()}
      />,
      { wrapper },
    )
    const previewInput = previewSheet.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(previewInput, { target: { value: "Preview local reply" } })
    fireEvent.submit(previewSheet.getByTestId("mock-composer"))
    expect(onPreviewSend).toHaveBeenCalledWith(expect.objectContaining({ content: "Preview local reply", targetChannelId: "ch1" }))
    // Empty submit returns false cleanly
    fireEvent.change(previewInput, { target: { value: "   " } })
    fireEvent.submit(previewSheet.getByTestId("mock-composer"))
    expect(onPreviewSend).toHaveBeenCalledTimes(1)
    // Same-channel jump uses jumpToSeq
    fireEvent.click(previewSheet.getByTestId("task-detail-jump"))
    expect(jumpToSeq).toHaveBeenCalledWith(41)
    previewSheet.unmount()

    // 2. Loading skeleton while detail fetch is pending and task is not cached
    let rejectDetail!: (err: Error) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((_, rej) => { rejectDetail = rej }))
    const loadingSheet = render(<TaskDetailSheet messageId="m_uncached" open onOpenChange={vi.fn()} />, { wrapper })
    expect(loadingSheet.getByLabelText("Loading task")).toBeTruthy()
    // 3. Error fallback when detail fetch rejects
    act(() => { rejectDetail(new Error("404")) })
    await waitFor(() => expect(loadingSheet.getByText(/Task unavailable or no longer accessible/i)).toBeTruthy())
    loadingSheet.unmount()

    // 4. Live sheet: wire attachments normalized, group_dm mention roster, failed send -> retry -> confirm bridge & dismiss
    const dmTask = makeTask({
      id: "dm1", channelId: "dm_ch", channelName: "Ops Group", channelType: "group_dm", serverId: null, messageSeq: 9,
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks/dm1") {
        return {
          task: dmTask,
          sourceMessage: {
            id: "dm1", channelId: "dm_ch", type: "default", seq: 9, authorId: "u1", authorName: "Gus", content: "DM ask",
            attachments: [{
              id: "att_dm1", name: "shot.png", url: "https://cdn.alook.ai/shot.png", thumbnailUrl: null,
              contentType: "image/png", sizeBytes: 1024, width: 320, height: 200,
            }],
            createdAt: "2026-12-22T00:50:00.000Z",
          },
          replies: [],
          events: [],
          canReply: true,
          replyChannelId: "dm_ch",
          threadChannelId: null,
          hasMoreOlder: false,
          nextBeforeCursor: null,
        }
      }
      if (url.includes("/members")) return { members: [{ id: "u2", userId: "u2", name: "Maya", discriminator: "1001", avatar: null, avatarVersion: 0, status: "online", role: "member", kind: "human" }] }
      return {}
    })
    const dmScope = { kind: "dm" as const, id: "dm_ch" }
    sendMessageAsyncMock.mockImplementationOnce(async ({ nonce }: { nonce: string }) => {
      registry.runtime.messageStream.actions.dispatch(dmScope, { type: "postFail", nonce })
      throw new Error("network failed")
    })
    const dmSheet = render(<TaskDetailSheet messageId="dm1" open onOpenChange={vi.fn()} />, { wrapper })
    await waitFor(() => expect(dmSheet.getByTestId("task-detail-dm1")).toBeTruthy())

    // Jump DM task uses dmHref
    fireEvent.click(dmSheet.getByTestId("task-detail-jump"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/dm_ch?seq=9")

    // Send fails -> outbox transitions to failed -> click Retry
    const dmInput = dmSheet.getByPlaceholderText(/Reply to Alex/i) as HTMLInputElement
    fireEvent.change(dmInput, { target: { value: "Will fail first" } })
    fireEvent.submit(dmSheet.getByTestId("mock-composer"))
    await waitFor(() => expect(dmSheet.getByRole("button", { name: /retry/i })).toBeTruthy())

    // Retry succeeds: write canonical row and clear outbox -> bridges confirmed canonical message cleanly
    sendMessageAsyncMock.mockImplementationOnce(async ({ nonce }: { nonce: string }) => {
      const bridgedRow = {
        id: "m_bridged", channelId: "dm_ch", authorId: "owner_1", content: "Will fail first",
        type: "chat", seq: 10, replyToId: "dm1", clientNonce: nonce, attachments: [], createdAt: "2026-12-22T01:20:00.000Z",
      } as never
      registry.collections.messages.utils.writeInsert(bridgedRow)
      registry.runtime.messageStream.actions.dispatch(dmScope, { type: "postAck", nonce, message: bridgedRow })
      return { message: { id: "m_bridged" } }
    })
    fireEvent.click(dmSheet.getByRole("button", { name: /retry/i }))
    await waitFor(() => expect(sendMessageAsyncMock).toHaveBeenCalledTimes(2))

    // Send another failing message and click Dismiss
    sendMessageAsyncMock.mockImplementationOnce(async ({ nonce }: { nonce: string }) => {
      registry.runtime.messageStream.actions.dispatch(dmScope, { type: "postFail", nonce })
      throw new Error("still offline")
    })
    fireEvent.change(dmInput, { target: { value: "Will dismiss" } })
    fireEvent.submit(dmSheet.getByTestId("mock-composer"))
    await waitFor(() => expect(dmSheet.getByRole("button", { name: /Dismiss/i })).toBeTruthy())
    fireEvent.click(dmSheet.getByRole("button", { name: /Dismiss/i }))
    await waitFor(() => expect(dmSheet.queryByText("Will dismiss")).toBeNull())
    dmSheet.unmount()

    // 5. P0-3 Fail-closed mention roster: category cache miss MUST NOT fetch /servers/:id/members!
    apiFetchMock.mockReset()
    registry.runtime.ui.actions.setCurrentChannelId("other_ch")
    const missingCatTask = makeTask({ id: "srv_priv_miss", channelId: "ch_new_private", channelName: "secret-ops", channelType: "text", serverId: "srv_priv", messageSeq: 3 })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks/srv_priv_miss") {
        return {
          task: missingCatTask,
          sourceMessage: { id: "srv_priv_miss", channelId: "ch_new_private", type: "chat", seq: 3, authorId: "u1", authorName: "Gus", content: "Private ask", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [], events: [], canReply: true, replyChannelId: "ch_new_private", threadChannelId: null, hasMoreOlder: false, nextBeforeCursor: null,
        }
      }
      if (url === "/api/community/servers/srv_priv") {
        // Server categories do NOT include ch_new_private yet (cache miss) -> MUST fail closed!
        return { id: "srv_priv", name: "PrivSrv", categories: [{ id: "cat1", name: "Public", private: false, channels: [{ id: "ch_other", name: "general", type: "text" }] }] }
      }
      return {}
    })
    const privMissSheet = render(<TaskDetailSheet messageId="srv_priv_miss" open onOpenChange={vi.fn()} />, { wrapper })
    await waitFor(() => expect(privMissSheet.getByTestId("task-detail-srv_priv_miss")).toBeTruthy())
    await waitFor(() => expect(apiFetchMock.mock.calls.some(([u]) => typeof u === "string" && u.includes("/servers/srv_priv/categories"))).toBe(true))
    expect(apiFetchMock.mock.calls.some(([u]) => typeof u === "string" && u.includes("/servers/srv_priv/members"))).toBe(false)
    privMissSheet.unmount()

    // 6. Server channel mention roster (public category hit) + server jump (different channel)
    const serverTask = makeTask({ id: "srv_m1", channelId: "ch_pub", channelName: "general", channelType: "text", serverId: "srv_pub", messageSeq: 5 })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks/srv_m1") {
        return {
          task: serverTask,
          sourceMessage: { id: "srv_m1", channelId: "ch_pub", type: "chat", seq: 5, authorId: "u1", authorName: "Gus", content: "Server ask", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [], events: [], canReply: true, replyChannelId: "ch_pub", threadChannelId: null, hasMoreOlder: false, nextBeforeCursor: null,
        }
      }
      if (url === "/api/community/servers/srv_pub") {
        return { id: "srv_pub", name: "PublicSrv", categories: [{ id: "cat1", name: "Text", private: false, channels: [{ id: "ch_pub", name: "general", type: "text" }] }] }
      }
      if (url.includes("/servers/srv_pub/members")) {
        return { members: [{ id: "u3", userId: "u3", name: "Sam", discriminator: "1002", avatar: null, avatarVersion: 0, status: "online", role: "member", kind: "human" }], hasMore: false, nextCursor: null }
      }
      return {}
    })
    const srvSheet = render(<TaskDetailSheet messageId="srv_m1" open onOpenChange={vi.fn()} />, { wrapper })
    await waitFor(() => expect(srvSheet.getByTestId("task-detail-srv_m1")).toBeTruthy())
    fireEvent.click(srvSheet.getByTestId("task-detail-jump"))
    expect(navigate).toHaveBeenCalledWith("srv_pub", "ch_pub", { seq: 5 })
  })

  it("emits alook_analytics task_detail.load operation telemetry for initial, older, refresh, and error outcomes", async () => {
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    const prevSendBeacon = navigator.sendBeacon
    Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true })
    resetAnalyticsFoundationForTests()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)

    const pagePayload = {
      task: MULTI_BOT_TASKS[0],
      sourceMessage: { id: "m_tel", channelId: "ch1", type: "chat", seq: 1, authorId: "u1", authorName: "Gus", content: "Telemetry", createdAt: "2026-12-22T00:00:00.000Z" },
      replies: [],
      events: [],
      canReply: true,
      replyChannelId: "ch1",
      threadChannelId: null,
      hasMoreOlder: false,
      nextBeforeCursor: null,
    }
    try {
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      await fetchBotTaskDetailPage("m_tel", null)

      apiFetchMock.mockResolvedValueOnce(pagePayload)
      await fetchBotTaskDetailPage("m_tel", "2026-12-22T00:00:00.000Z|m_tel")

      // Active observer mounted -> scheduleBotTaskDetailNewestRefresh triggers surface="refresh"
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      const detailHook = renderHook(() => useBotTaskDetail("m_tel"), { wrapper: makeWrapper(client, registry) })
      await waitFor(() => expect(detailHook.result.current.data?.sourceMessage?.id).toBe("m_tel"))
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      scheduleBotTaskDetailNewestRefresh(client, "m_tel")
      await new Promise((r) => setTimeout(r, 320))
      detailHook.unmount()

      // Error outcome on rejected fetch
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }))
      await expect(fetchBotTaskDetailPage("m_tel", null)).rejects.toThrow("boom")

      flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
      const taskEvents = payload.events.filter((ev) => ev.kind === "operation" && ev.name === "task_detail.load")
      expect(taskEvents.map((ev) => [ev.surface, ev.outcome])).toEqual([
        ["initial", "ok"],
        ["older", "ok"],
        ["initial", "ok"],
        ["refresh", "ok"],
        ["initial", "error"],
      ])

      // P1-2: retireCommunityAccount cancels pending bot task detail refresh timers (0 fetches after account switch)
      apiFetchMock.mockClear()
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      const hook2 = renderHook(() => useBotTaskDetail("m_retire"), { wrapper: makeWrapper(client, registry) })
      await waitFor(() => expect(hook2.result.current.data?.sourceMessage?.id).toBe("m_tel"))
      apiFetchMock.mockClear()
      scheduleBotTaskDetailNewestRefresh(client, "m_retire")
      retireCommunityAccount(registry)
      await new Promise((r) => setTimeout(r, 320))
      expect(apiFetchMock).not.toHaveBeenCalled()
      hook2.unmount()

      // P1-3 & P2-6: handleMessageDelete prunes deleted message out of open detail cache pages (zero resurrection)
      const clientDel = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const registryDel = createCommunityDbRegistry(clientDel, "owner_1")
      registerCommunityDbRegistry(registryDel)
      clientDel.setQueryData(communityKeys.botTaskDetail("m_del_root"), {
        pages: [
          { ...pagePayload, replies: [{ id: "r_new", channelId: "ch1", type: "chat", seq: 2, authorId: "u1", authorName: "Gus", content: "New", createdAt: "2026-12-22T01:00:00.000Z" }] },
          { ...pagePayload, replies: [{ id: "r_old_deleted", channelId: "ch1", type: "chat", seq: 1, authorId: "u1", authorName: "Gus", content: "Old", createdAt: "2026-12-22T00:30:00.000Z" }] },
        ],
        pageParams: [null, "2026-12-22T01:00:00.000Z|r_new"],
      })
      handleMessageDelete({ type: "community:message.delete", channelId: "ch1", messageId: "r_old_deleted", seq: 1, deletedAt: "2026-12-22T01:05:00.000Z", lastMessageAt: null }, { queryClient: clientDel } as never)
      const afterDel = clientDel.getQueryData<{ pages: Array<{ replies: Array<{ id: string }> }> }>(communityKeys.botTaskDetail("m_del_root"))
      expect(afterDel?.pages[0]?.replies.map((r) => r.id)).toEqual(["r_new"])
      expect(afterDel?.pages[1]?.replies).toEqual([])

      // #9110: UI surfaces render blockedBy ("Waiting on Gus" / "Gus +1") across BotTasksOverview, TaskDetailView, and MessageTaskPill
      const blockedWithOwners: BotTask = {
        ...MULTI_BOT_TASKS[0]!,
        blockedBy: [{ id: "u_gus", name: "Gus" }, { id: "u_jordan", name: "Jordan" }],
        participants: [{ ...MULTI_BOT_TASKS[0]!.participants[0]!, blockedBy: [{ id: "u_gus", name: "Gus" }, { id: "u_jordan", name: "Jordan" }] }],
      }
      const overviewView = render(<BotTasksOverview tasks={[blockedWithOwners, MULTI_BOT_TASKS[1]!]} onSelectTask={vi.fn()} />, { wrapper: makeWrapper(clientDel, registryDel) })
      expect(overviewView.container.querySelector('[data-slot="overview-task-waiting-on"]')?.textContent).toContain("Waiting on")
      expect(overviewView.container.querySelector('[data-slot="overview-task-waiting-on"]')?.textContent).toContain("Gus +1")
      overviewView.unmount()

      const pillView = render(<MessageTaskPill task={blockedWithOwners} onOpen={vi.fn()} />)
      expect(pillView.getByTestId(`message-task-pill-${blockedWithOwners.id}`).textContent).toContain("Blocked · Gus +1")
      expect(pillView.getByTestId(`message-task-pill-${blockedWithOwners.id}`).getAttribute("aria-label")).toContain("waiting on Gus +1")
      pillView.unmount()

      const detailWithBlocker = render(
        <TaskDetailView
          task={blockedWithOwners}
          events={[{ id: "ev_blk", botId: "b1", botName: "Alli", kind: "blocked", note: "Need choice", blockedBy: [{ id: "u_gus", name: "Gus" }], createdAt: "2026-12-22T01:05:00.000Z" }]}
        />,
        { wrapper: makeWrapper(clientDel, registryDel) },
      )
      expect(detailWithBlocker.container.querySelector('[data-slot="task-detail-waiting-on"]')?.textContent).toContain("Gus +1")
      expect(detailWithBlocker.container.querySelector('[data-slot="task-event-waiting-on"]')?.textContent).toContain("waiting on")
      expect(detailWithBlocker.container.querySelector('[data-slot="task-event-waiting-on"]')?.textContent).toContain("Gus")
      detailWithBlocker.unmount()
    } finally {
      resetAnalyticsFoundationForTests()
      Object.defineProperty(navigator, "sendBeacon", { value: prevSendBeacon, configurable: true })
    }
  })

  it("R5 P1-1: never cancels in-flight fetchNextPage, preserves sourceMessage/bridge on fixed-pageLimit refresh, and falls back on zero-overlap gap", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)

    const makeReply = (n: number) => ({
      id: `r${n}`,
      channelId: "ch1",
      type: "chat" as const,
      seq: 10 + n,
      authorId: "b1",
      authorName: "Alli",
      content: `Reply ${n}`,
      createdAt: `2026-12-22T01:0${n}:00.000Z`,
    })
    const serverTimeline = [makeReply(1), makeReply(2), makeReply(3), makeReply(4), makeReply(5)]
    const PAGE_LIMIT = 3
    let holdOlderFetch: (() => void) | null = null
    let olderAborted = false

    const serveFixedPage = (beforeRaw: string | null) => {
      const eligible = beforeRaw
        ? serverTimeline.filter((m) => {
            const [ts, id] = beforeRaw.split("|")
            return m.createdAt < ts! || (m.createdAt === ts && m.id < id!)
          })
        : serverTimeline
      const slice = eligible.slice(-PAGE_LIMIT)
      const hasMoreOlder = eligible.length > PAGE_LIMIT
      const oldest = slice[0]
      return {
        task: MULTI_BOT_TASKS[0],
        sourceMessage: {
          id: "m_fixed",
          channelId: "ch1",
          type: "chat",
          seq: 1,
          authorId: "u1",
          authorName: "Gus",
          content: "Pinned root source message",
          createdAt: "2026-12-22T00:50:00.000Z",
        },
        replies: slice,
        events: [],
        canReply: true,
        replyChannelId: "ch1",
        threadChannelId: null,
        hasMoreOlder,
        nextBeforeCursor: hasMoreOlder && oldest ? `${oldest.createdAt}|${oldest.id}` : null,
      }
    }

    apiFetchMock.mockImplementation(async (url: string, opts?: { signal?: AbortSignal }) => {
      if (!url.startsWith("/api/community/bots/tasks/m_fixed")) return {}
      const match = url.match(/\?before=(.+)$/)
      const before = match ? decodeURIComponent(match[1]!) : null
      if (before && holdOlderFetch === null) {
        await new Promise<void>((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            olderAborted = true
            reject(new DOMException("Aborted", "AbortError"))
          })
          holdOlderFetch = resolve
        })
      }
      return serveFixedPage(before)
    })

    // 1. Load page 0 ([r3, r4, r5], hasMoreOlder=true)
    const hookA = renderHook(() => useBotTaskDetail("m_fixed"), { wrapper })
    await waitFor(() => expect(hookA.result.current.data?.replies.map((r) => r.id)).toEqual(["r3", "r4", "r5"]))
    expect(hookA.result.current.hasMoreOlder).toBe(true)

    // 2. Start fetchNextPage (held in-flight) and trigger WS refresh during it -> MUST NOT abort fetchNextPage!
    act(() => { hookA.result.current.loadOlder() })
    await waitFor(() => expect(holdOlderFetch).not.toBeNull())
    serverTimeline.push(makeReply(6))
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await new Promise((r) => setTimeout(r, 310))
    expect(olderAborted).toBe(false)

    // Release fetchNextPage -> pages[1] ([r1, r2], hasMoreOlder=false) lands, then deferred page-0 refresh splices r6
    // while keeping bridge r3, pages[1] (r1, r2), sourceMessage, and hasMoreOlder=false!
    act(() => { holdOlderFetch?.() })
    await waitFor(() =>
      expect(hookA.result.current.data?.replies.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "r6"]),
    )
    expect(hookA.result.current.hasMoreOlder).toBe(false)
    expect(hookA.result.current.data?.sourceMessage.id).toBe("m_fixed")

    // 3. With pages.length === 2 & hasMoreOlder === false, another WS reply (r7) takes ONLY 1 RTT (page 0)
    // and keeps sourceMessage + r1..r7 + hasMoreOlder === false!
    apiFetchMock.mockClear()
    serverTimeline.push(makeReply(7))
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await waitFor(() =>
      expect(hookA.result.current.data?.replies.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4", "r5", "r6", "r7"]),
    )
    expect(hookA.result.current.hasMoreOlder).toBe(false)
    expect(hookA.result.current.data?.sourceMessage.id).toBe("m_fixed")
    expect(apiFetchMock.mock.calls.map(([u]) => u)).toEqual(["/api/community/bots/tasks/m_fixed"])

    // 4. P2-5: Dual-mounted observer unmount MUST NOT cancel active refresh timer when another observer remains!
    const hookB = renderHook(() => useBotTaskDetail("m_fixed"), { wrapper })
    await waitFor(() => expect(hookB.result.current.data?.replies.length).toBe(7))
    apiFetchMock.mockClear()
    serverTimeline.push(makeReply(8))
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    hookB.unmount()
    await waitFor(() => expect(hookA.result.current.data?.replies.map((r) => r.id)).toContain("r8"))

    // 5. Second WS event during an in-flight single-RTT refresh queues a follow-up refresh cleanly (slot.pending),
    // and cancelling an in-flight refresh via retireCommunityAccount aborts it with zero stale write!
    let releaseRefresh1!: () => void
    let refresh1Aborted = false
    apiFetchMock.mockImplementationOnce(async (url: string, opts?: { signal?: AbortSignal }) => {
      if (!url.startsWith("/api/community/bots/tasks/m_fixed")) return {}
      await new Promise<void>((resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          refresh1Aborted = true
          reject(new DOMException("Aborted", "AbortError"))
        })
        releaseRefresh1 = resolve
      })
      return {
        ...serveFixedPage(null),
        nextBeforeCursor: null,
        events: [{ id: "ev_live_1", botId: "b1", botName: "Alli", kind: "progress", note: "Step", createdAt: "2026-12-22T01:08:30.000Z" }],
      }
    })
    serverTimeline.push({ ...makeReply(8), id: "r8b", createdAt: "2026-12-22T01:08:10.000Z" })
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await waitFor(() => expect(releaseRefresh1).toBeDefined())
    // Trigger second WS event while first refresh is in-flight -> sets slot.pending = true
    serverTimeline.push({ ...makeReply(8), id: "r8c", createdAt: "2026-12-22T01:08:20.000Z" })
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    act(() => { releaseRefresh1() })
    await waitFor(() => expect(hookA.result.current.data?.replies.map((r) => r.id)).toContain("r8c"))
    expect(refresh1Aborted).toBe(false)

    // 6. Huge zero-overlap gap (more than PAGE_LIMIT brand-new items) falls back cleanly to invalidateQueries
    const invSpy = vi.spyOn(client, "invalidateQueries")
    serverTimeline.push(
      { ...makeReply(9), id: "r9", createdAt: "2026-12-22T01:09:00.000Z" },
      { ...makeReply(9), id: "r10", createdAt: "2026-12-22T01:10:00.000Z" },
      { ...makeReply(9), id: "r11", createdAt: "2026-12-22T01:11:00.000Z" },
      { ...makeReply(9), id: "r12", createdAt: "2026-12-22T01:12:00.000Z" },
    )
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await waitFor(() => expect(invSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: communityKeys.botTaskDetail("m_fixed"), exact: true }),
      expect.objectContaining({ cancelRefetch: false }),
    ))

    // 7. When freshPage0 shrinks to hasMoreOlder=false on a multi-page cache, collapses cleanly to 1 page
    await waitFor(() => expect(hookA.result.current.data?.replies.map((r) => r.id)).toContain("r12"))
    apiFetchMock.mockResolvedValueOnce({
      ...serveFixedPage(null),
      replies: [makeReply(1)],
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await waitFor(() => expect(hookA.result.current.data?.replies.map((r) => r.id)).toEqual(["r1"]))
    expect(hookA.result.current.hasMoreOlder).toBe(false)

    // 8. Account retirement aborts an in-flight page-0 refresh cleanly
    let startedAbortable = false
    let abortedInFlight = false
    client.setQueryData(communityKeys.botTaskDetail("m_fixed"), {
      pages: [serveFixedPage(null), serveFixedPage("2026-12-22T01:03:00.000Z|r3")],
      pageParams: [null, "2026-12-22T01:03:00.000Z|r3"],
    })
    apiFetchMock.mockImplementationOnce((_url: string, opts?: { signal?: AbortSignal }) => {
      startedAbortable = true
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener("abort", () => {
          abortedInFlight = true
          reject(new DOMException("Aborted", "AbortError"))
        })
      })
    })
    scheduleBotTaskDetailNewestRefresh(client, "m_fixed")
    await waitFor(() => expect(startedAbortable).toBe(true))
    retireCommunityAccount(registry)
    expect(abortedInFlight).toBe(true)
    hookA.unmount()
  })

  it("R5 P1-2 & P2-6: prevents flicker on WS-before-ack and main-channel replies via liveIds, and enables group_dm side-thread mention roster", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "owner_1")
    registerCommunityDbRegistry(registry)
    const wrapper = makeWrapper(client, registry)
    const chScope = { kind: "channel" as const, id: "ch1", serverId: "srv1" }

    let resolveSend!: (val: unknown) => void
    sendMessageAsyncMock.mockReset()
    sendMessageAsyncMock.mockImplementation(() => new Promise((r) => { resolveSend = r }))

    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValue({
      task: MULTI_BOT_TASKS[0],
      sourceMessage: { id: "m1", channelId: "ch1", type: "chat", seq: 41, authorId: "u1", authorName: "Gus", content: "Root", createdAt: "2026-12-22T00:59:00.000Z" },
      replies: [],
      events: [],
      canReply: true,
      replyChannelId: "ch1",
      threadChannelId: null,
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })

    const sheet = render(<TaskDetailSheet messageId="m1" open onOpenChange={vi.fn()} />, { wrapper })
    await waitFor(() => expect(sheet.getByTestId("task-detail-m1")).toBeTruthy())

    // Race A: Send from TaskDetailSheet, then WS community:message.create arrives BEFORE HTTP POST ack clears outboxByNonce
    const input = sheet.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(input, { target: { value: "Race A seamless reply" } })
    fireEvent.submit(sheet.getByTestId("mock-composer"))
    expect(sheet.getByText("Race A seamless reply")).toBeTruthy()
    await waitFor(() => expect(sendMessageAsyncMock).toHaveBeenCalledTimes(1))
    const sentNonce = (sendMessageAsyncMock.mock.calls[0]?.[0] as { nonce: string }).nonce

    act(() => {
      const wsCanonical = {
        id: "m_race_a",
        channelId: "ch1",
        authorId: "owner_1",
        authorName: "Owner",
        content: "Race A seamless reply",
        type: "chat",
        seq: 42,
        replyToId: "m1",
        clientNonce: sentNonce,
        attachments: [],
        createdAt: "2026-12-22T01:10:00.000Z",
      } as never
      registry.collections.messages.utils.writeInsert(wsCanonical)
      registry.runtime.messageStream.actions.dispatch(chScope, { type: "wsMessage", message: wsCanonical })
    })
    // Outbox is now empty, HTTP POST still unresolved, 250ms refresh hasn't fired — MUST remain visible via liveIds (0 flicker, 0 dupes)!
    expect(sheet.getAllByText("Race A seamless reply")).toHaveLength(1)
    act(() => { resolveSend({ message: { id: "m_race_a" } }) })
    await waitFor(() => expect(sheet.getAllByText("Race A seamless reply")).toHaveLength(1))

    // Race B: Reply sent in main channel composer (outbox cleared into liveIds before 250ms refresh) stays visible,
    // while unrelated liveIds message in same channel stays strictly isolated!
    act(() => {
      const mainChannelReply = {
        id: "m_race_b",
        channelId: "ch1",
        authorId: "owner_1",
        authorName: "Owner",
        content: "Race B main composer reply",
        type: "chat",
        seq: 43,
        replyToId: "m1",
        clientNonce: "n_main_b",
        attachments: [],
        createdAt: "2026-12-22T01:11:00.000Z",
      } as never
      const unrelatedLive = {
        id: "m_unrelated_live",
        channelId: "ch1",
        authorId: "u2",
        authorName: "Maya",
        content: "Unrelated ch1 live chatter",
        type: "chat",
        seq: 44,
        replyToId: null,
        clientNonce: "srv:m_unrelated_live",
        attachments: [],
        createdAt: "2026-12-22T01:12:00.000Z",
      } as never
      registry.collections.messages.utils.writeInsert(mainChannelReply)
      registry.collections.messages.utils.writeInsert(unrelatedLive)
      registry.runtime.messageStream.actions.dispatch(chScope, { type: "wsMessage", message: mainChannelReply })
      registry.runtime.messageStream.actions.dispatch(chScope, { type: "wsMessage", message: unrelatedLive })
    })
    expect(sheet.getByText("Race B main composer reply")).toBeTruthy()
    expect(sheet.queryByText("Unrelated ch1 live chatter")).toBeNull()
    sheet.unmount()

    // P2-6: group_dm side thread (!serverId && channelType === "thread" && parentChannelId) resolves parent group_dm roster
    apiFetchMock.mockReset()
    const groupThreadTask = makeTask({
      id: "g_th_1",
      channelId: "th_group_1",
      parentChannelId: "gdm_parent",
      channelName: "Release thread",
      channelType: "thread",
      serverId: null,
      messageSeq: 2,
    })
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks/g_th_1") {
        return {
          task: groupThreadTask,
          sourceMessage: { id: "g_th_1", channelId: "th_group_1", type: "chat", seq: 2, authorId: "u1", authorName: "Gus", content: "Group thread ask", createdAt: "2026-12-22T00:50:00.000Z" },
          replies: [],
          events: [],
          canReply: true,
          replyChannelId: "th_group_1",
          threadChannelId: null,
          hasMoreOlder: false,
          nextBeforeCursor: null,
        }
      }
      if (url.includes("/channels/gdm_parent/members")) {
        return { members: [{ id: "u2", userId: "u2", name: "Maya", discriminator: "1001", avatar: null, avatarVersion: 0, status: "online", role: "member", kind: "human" }] }
      }
      return {}
    })
    const groupSheet = render(<TaskDetailSheet messageId="g_th_1" open onOpenChange={vi.fn()} />, { wrapper })
    await waitFor(() => expect(groupSheet.getByTestId("task-detail-g_th_1")).toBeTruthy())
    await waitFor(() =>
      expect(apiFetchMock.mock.calls.some(([u]) => typeof u === "string" && u.includes("/channels/gdm_parent/members"))).toBe(true),
    )
    groupSheet.unmount()
  })

  it("hides Reply on messages inside an archived side thread while keeping Reply on messages in the unarchived parent channel", () => {
    const onAcceptSend = vi.fn(() => true)
    const view = render(
      <TaskDetailView
        task={makeTask({ id: "m_arch", channelId: "ch_parent", channelName: "design-review", channelType: "text", serverId: "s1", messageSeq: 12 })}
        sourceMessage={{ id: "m_arch", channelId: "ch_parent", type: "chat", seq: 12, authorId: "u1", authorName: "Gus", content: "Parent message", createdAt: "2026-12-22T01:00:00.000Z" }}
        replies={[
          { id: "r_parent", channelId: "ch_parent", type: "chat", seq: 13, authorId: "b1", authorName: "Alli", content: "Parent reply", createdAt: "2026-12-22T01:02:00.000Z" },
          { id: "r_archived_th", channelId: "th_archived", type: "chat", seq: 1, authorId: "b1", authorName: "Alli", content: "Archived side-thread reply", createdAt: "2026-12-22T01:03:00.000Z" },
        ]}
        events={[]}
        canReply
        replyChannelId="ch_parent"
        threadChannelId="th_archived"
        threadArchived
        onAcceptSend={onAcceptSend}
      />,
    )
    const archivedThreadRow = view.container.querySelector('[data-task-message-id="r_archived_th"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.pointerEnter(archivedThreadRow, { pointerType: "mouse" })
    expect(view.queryByRole("button", { name: "Reply" })).toBeNull()

    const parentRow = view.container.querySelector('[data-task-message-id="r_parent"] [data-page-swipe-reply-row]') as HTMLElement
    fireEvent.pointerEnter(parentRow, { pointerType: "mouse" })
    expect(view.queryByRole("button", { name: "Reply" })).not.toBeNull()
    view.unmount()
  })

  it("truncates long MessageTaskPill blocker labels with full tooltip (P1-3, P2-6), keeps TaskWaitingOn tooltip/truncate on header & events (P2-4), and isolates multi-bot blockers in groupTasksByBot (P2-5)", () => {
    const blockers = [
      { id: "u_1", name: "Alexandria Montgomery-Smythe" },
      { id: "u_2", name: "Jordan" },
      { id: "u_3", name: "Maya" },
    ]
    const longTask = makeTask({
      id: "m_long_block",
      status: "blocked",
      blockedBy: blockers,
      latestNote: "Waiting on design approval",
      participants: [
        { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Waiting on design approval", blockedBy: blockers, updatedAt: "2026-12-22T01:05:00.000Z", createdAt: "2026-12-22T01:00:00.000Z" },
      ],
    })
    const pill = render(<MessageTaskPill task={longTask} />)
    const blockedChip = pill.container.querySelector('[data-slot="message-task-blocked-pill"]') as HTMLElement
    expect(blockedChip).not.toBeNull()
    expect(blockedChip.getAttribute("title")).toBe("Waiting on Alexandria Montgomery-Smythe, Jordan, Maya")
    const truncatedLabel = blockedChip.querySelector("span.truncate") as HTMLElement
    expect(truncatedLabel).not.toBeNull()
    expect(truncatedLabel.textContent).toBe("Blocked · Alexandria Montgomery-Smythe +2")
    pill.unmount()

    const detail = render(
      <TaskDetailView
        task={longTask}
        sourceMessage={{ id: "m_long_block", channelId: "ch1", type: "chat", seq: 5, authorId: "u_1", authorName: "Alex", content: "Review", createdAt: "2026-12-22T01:00:00.000Z" }}
        events={[{ id: "ev_b", botId: "b1", botName: "Alli", kind: "blocked", note: "Need decision", blockedBy: blockers, createdAt: "2026-12-22T01:05:00.000Z" }]}
      />,
    )
    const headerWaiting = detail.container.querySelector('[data-slot="task-detail-waiting-on"]') as HTMLElement
    const eventWaiting = detail.container.querySelector('[data-slot="task-event-waiting-on"]') as HTMLElement
    expect(headerWaiting.getAttribute("title")).toBe("Waiting on Alexandria Montgomery-Smythe, Jordan, Maya")
    expect(eventWaiting.getAttribute("title")).toBe("Waiting on Alexandria Montgomery-Smythe, Jordan, Maya")
    expect(eventWaiting.querySelector("span.truncate")?.textContent).toBe("Alexandria Montgomery-Smythe +2")
    detail.unmount()

    // P2-5: multi-bot task never misattributes Bot B's aggregate task.blockedBy onto Bot A when Bot A has no own blockedBy
    const multiBotTask = makeTask({
      id: "m_multi_block",
      status: "blocked",
      blockedBy: [{ id: "u_2", name: "Jordan" }],
      participants: [
        { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Legacy block without blockedBy", updatedAt: "2026-12-22T01:04:00.000Z", createdAt: "2026-12-22T01:00:00.000Z" },
        { botId: "b2", botName: "Sam", status: "blocked", latestNote: "Waiting on Jordan", blockedBy: [{ id: "u_2", name: "Jordan" }], updatedAt: "2026-12-22T01:05:00.000Z", createdAt: "2026-12-22T01:01:00.000Z" },
      ],
    })
    const groupedMulti = groupTasksByBot([multiBotTask])
    expect(groupedMulti.find((g) => g.botId === "b1")?.activeTasks[0]?.blockedBy).toBeUndefined()
    expect(groupedMulti.find((g) => g.botId === "b2")?.activeTasks[0]?.blockedBy).toEqual([{ id: "u_2", name: "Jordan" }])

    // Single-bot legacy task still falls back to aggregate task.blockedBy
    const singleBotLegacy = makeTask({
      id: "m_single_legacy",
      status: "blocked",
      blockedBy: [{ id: "u_2", name: "Jordan" }],
      participants: [
        { botId: "b1", botName: "Alli", status: "blocked", latestNote: "Waiting", updatedAt: "2026-12-22T01:05:00.000Z", createdAt: "2026-12-22T01:00:00.000Z" },
      ],
    })
    const groupedSingle = groupTasksByBot([singleBotLegacy])
    expect(groupedSingle[0]?.activeTasks[0]?.blockedBy).toEqual([{ id: "u_2", name: "Jordan" }])
  })

  it("tightens parent-channel WS refresh filter so unrelated parent messages trigger 0 refreshes while reply chains, threads, and matching updates/deletes refresh", async () => {
    vi.useFakeTimers()
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const registry = createCommunityDbRegistry(client, "owner_1")
      registerCommunityDbRegistry(registry)
      const wrapper = makeWrapper(client, registry)

      const makeDetailResponse = (overrides?: Record<string, unknown>) => ({
        task: makeTask({ id: "m_root", channelId: "ch_parent", messageSeq: 10 }),
        sourceMessage: {
          id: "m_root",
          channelId: "ch_parent",
          type: "chat",
          seq: 10,
          authorId: "owner_1",
          authorName: "Owner",
          content: "Root ask",
          replyToId: "m_source_quoted",
          createdAt: "2026-12-22T01:00:00.000Z",
        },
        replies: [
          {
            id: "r_1",
            channelId: "ch_parent",
            type: "chat",
            seq: 11,
            authorId: "b1",
            authorName: "Alli",
            content: "First reply",
            replyToId: "m_root",
            createdAt: "2026-12-22T01:01:00.000Z",
          },
          {
            id: "r_2",
            channelId: "ch_parent",
            type: "chat",
            seq: 12,
            authorId: "owner_1",
            authorName: "Owner",
            content: "Quoting context",
            replyToId: "r_1",
            replyTo: { id: "m_reply_quoted", authorName: "Owner", text: "Quoted" },
            createdAt: "2026-12-22T01:02:00.000Z",
          },
        ],
        events: [],
        canReply: true,
        replyChannelId: "ch_parent",
        threadChannelId: "th_side",
        hasMoreOlder: false,
        nextBeforeCursor: null,
        ...overrides,
      })

      let nextResponse = makeDetailResponse()
      apiFetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith("/api/community/bots/tasks/m_root")) return nextResponse
        return {}
      })

      const hook = renderHook(() => useBotTaskDetail("m_root"), { wrapper })
      await vi.waitFor(() => expect(hook.result.current.data?.sourceMessage.id).toBe("m_root"))
      apiFetchMock.mockClear()

      const makeWsCtx = () => ({
        queryClient: client,
        wsStore: { actions: { hasSeenMessage: () => false, markSeenMessage: () => {} } },
        sub: { channelId: "ch_parent", secondaryChannelId: null, dmConversationId: null },
        viewerUserIdRef: { current: "owner_1" },
        matchesFocus: () => false,
        projection: {} as never,
        contract: BUSINESS_SCHEMA_VERSION,
      })

      let nextSeq = 20
      const emitCreate = (channelId: string, id: string, replyToId: string | null = null) => {
        nextSeq += 1
        handleMessageCreate(
          {
            type: "community:message.create",
            channelId,
            serverId: "srv1",
            profiles: [{ id: "u2", name: "Maya", discriminator: "1002", avatar: null, avatarVersion: 0, kind: "human" }],
            message: {
              id,
              channelId,
              authorId: "u2",
              content: `Msg ${id}`,
              type: "chat",
              seq: nextSeq,
              replyToId,
              clientNonce: null,
              attachments: [],
              createdAt: "2026-12-22T01:10:00.000Z",
            },
          } as never,
          makeWsCtx() as never,
        )
      }

      const flushRefresh = async () => {
        await vi.advanceTimersByTimeAsync(300)
        await vi.runAllTicks()
        for (let i = 0; i < 6; i += 1) await Promise.resolve()
      }

      // 1. Plain non-reply message in parent channel -> 0 refreshes
      emitCreate("ch_parent", "m_plain_noise", null)
      await flushRefresh()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // 2. Reply to unrelated message in parent channel (when !hasMoreOlder) -> 0 refreshes
      emitCreate("ch_parent", "m_unrelated_reply", "m_some_other_thread")
      await flushRefresh()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // 3. Direct reply to task root -> refreshes
      emitCreate("ch_parent", "m_direct_reply", "m_root")
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // 4. Nested reply to an existing loaded reply in detail.replies -> refreshes
      emitCreate("ch_parent", "m_nested_reply", "r_2")
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // 5. In-flight descendant reply whose parent is in collections.messages -> refreshes
      await registry.collections.messages.utils.writeInsert({
        id: "r_inflight",
        channelId: "ch_parent",
        authorId: "u2",
        authorName: "Maya",
        content: "In-flight",
        type: "chat",
        seq: 21,
        replyToId: "r_2",
        clientNonce: "srv:r_inflight",
        attachments: [],
        createdAt: "2026-12-22T01:11:00.000Z",
      } as never)
      emitCreate("ch_parent", "m_descendant_reply", "r_inflight")
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // 6. Reply to unknown message in parent channel when oldest page has hasMoreOlder: true -> refreshes
      nextResponse = makeDetailResponse({ hasMoreOlder: true, nextBeforeCursor: "2026-12-22T01:01:00.000Z|r_1" })
      client.setQueryData(communityKeys.botTaskDetail("m_root"), {
        pages: [nextResponse],
        pageParams: [null],
      })
      emitCreate("ch_parent", "m_reply_to_unpaged_older", "r_unpaged_older")
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // Reset to !hasMoreOlder
      nextResponse = makeDetailResponse({ hasMoreOlder: false, nextBeforeCursor: null })
      client.setQueryData(communityKeys.botTaskDetail("m_root"), {
        pages: [nextResponse],
        pageParams: [null],
      })

      // 7. Child thread (threadChannelId) message -> always refreshes even without replyToId
      emitCreate("th_side", "m_in_side_thread", null)
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // 8. Forum post replyChannelId (distinct from task.channelId) -> refreshes without replyToId
      nextResponse = makeDetailResponse({ replyChannelId: "th_forum_post", threadChannelId: null })
      client.setQueryData(communityKeys.botTaskDetail("m_root"), {
        pages: [nextResponse],
        pageParams: [null],
      })
      emitCreate("th_forum_post", "m_in_forum_post", null)
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // 9. Newly created side thread (parentMessageId === task.messageId, before detail.threadChannelId is populated) -> refreshes
      await registry.collections.channels.utils.writeInsert({
        id: "th_brand_new",
        serverId: "srv1",
        categoryId: null,
        name: "Brand new thread",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "ch_parent",
        parentMessageId: "m_root",
        creatorId: "owner_1",
        messageCount: 0,
        archived: false,
        muted: false,
        tags: [],
        pending: false,
        lastMessageAt: null,
        createdAt: "2026-12-22T01:12:00.000Z",
      } as never)
      emitCreate("th_brand_new", "m_first_in_new_thread", null)
      await flushRefresh()
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      apiFetchMock.mockClear()

      // Reset to normal text task detail
      nextResponse = makeDetailResponse()
      client.setQueryData(communityKeys.botTaskDetail("m_root"), {
        pages: [nextResponse],
        pageParams: [null],
      })

      // 10. Unrelated message.updated in parent channel -> 0 refreshes
      handleMessageUpdated(
        { type: "community:message.updated", channelId: "ch_parent", messageId: "m_unrelated_edit" } as never,
        makeWsCtx() as never,
      )
      await flushRefresh()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // 11. Matching message.updated (task root, loaded reply, sourceMessage.replyToId, reply quote target) -> refreshes
      for (const targetId of ["m_root", "r_1", "m_source_quoted", "m_reply_quoted"]) {
        handleMessageUpdated(
          { type: "community:message.updated", channelId: "ch_parent", messageId: targetId } as never,
          makeWsCtx() as never,
        )
        await flushRefresh()
        expect(apiFetchMock, `message.updated for ${targetId}`).toHaveBeenCalledTimes(1)
        apiFetchMock.mockClear()
      }

      // 12. Unrelated message.delete in parent channel -> 0 refreshes
      handleMessageDelete(
        { type: "community:message.delete", channelId: "ch_parent", messageId: "m_unrelated_del", seq: 99, deletedAt: "2026-12-22T01:20:00.000Z", lastMessageAt: null } as never,
        makeWsCtx() as never,
      )
      await flushRefresh()
      expect(apiFetchMock).not.toHaveBeenCalled()

      // 13. Matching message.delete on loaded reply (pruned first, STILL refreshes!) and task root and quote target -> refreshes
      for (const targetId of ["r_1", "m_source_quoted", "m_root"]) {
        client.setQueryData(communityKeys.botTaskDetail("m_root"), {
          pages: [makeDetailResponse()],
          pageParams: [null],
        })
        handleMessageDelete(
          { type: "community:message.delete", channelId: "ch_parent", messageId: targetId, seq: 11, deletedAt: "2026-12-22T01:21:00.000Z", lastMessageAt: null } as never,
          makeWsCtx() as never,
        )
        await flushRefresh()
        expect(apiFetchMock, `message.delete for ${targetId}`).toHaveBeenCalledTimes(1)
        apiFetchMock.mockClear()
      }

      hook.unmount()
    } finally {
      vi.useRealTimers()
    }
  })
})
