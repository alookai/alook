// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import { useContext, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { DesktopPaneContext, DesktopPaneItemContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { ConversationActivityContext } from "@/contexts/view-activity"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { TasksRailTriggerView } from "@/components/community/shell/rail/tasks-rail-trigger"
import { useBotTaskDetail } from "@/hooks/community/use-bot-task-detail"
import { useBotTasks, useChannelBotTasksMap } from "@/hooks/community/use-bot-tasks"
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
  formatTaskBlockerTooltip,
  formatTaskLocationLabel,
  formatTaskPlainText,
  formatTaskPreviewText,
  groupTasksByPriority,
  isTaskBlockedByViewer,
  taskChannelPillMeta,
  type BotTask,
  type BotTaskEvent,
} from "@/lib/community/models/bot-task"
import { EMPTY_ACTIVE_SESSIONS_SNAPSHOT, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { fetchBotTaskDetailPage, scheduleBotTaskDetailNewestRefresh } from "@/lib/community/ws/bot-task-detail-refresh"
import { handleBotRuntimeUpdate, handleBotTaskUpdate } from "@/lib/community/ws/presence-machine-events"
import { handleMessageCreate, handleMessageDelete, handleMessageUpdated } from "@/lib/community/ws/message-events"
import { communityKeys } from "@/lib/query-keys"
import { useUiHandlers } from "@/stores/community"
import { CommunityRuntimeProvider } from "@/stores/community/runtime"
import { BotTasksOverview } from "./bot-tasks-overview"
import { LazyTaskDetailSheet } from "./lazy-task-detail-sheet"
import { MessageTaskPill } from "./message-task-pill"
import { TaskDetailSheet } from "./task-detail-sheet"
import { TaskDetailView } from "./task-detail-view"
import { TaskWaitingOn } from "./task-status-indicator"
import taskStyles from "./message-task-pill.module.css"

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
    autoFocus,
    preserveFocusOnSend,
    replyingTo,
    onCancelReply,
    onAcceptSend,
  }: {
    placeholder?: string
    hideAttach?: boolean
    sendContract?: string
    autoFocus?: boolean
    preserveFocusOnSend?: boolean
    replyingTo?: { authorName: string; text: string }
    onCancelReply?: () => void
    onAcceptSend?: (markdown: string, attachments?: unknown[]) => boolean
  }) => {
    const conversationActive = useContext(ConversationActivityContext)
    return (
      <form
        data-testid="mock-composer"
        data-hide-attach={hideAttach ? "true" : "false"}
        data-send-contract={sendContract ?? ""}
        data-auto-focus={autoFocus ? "true" : "false"}
        data-preserve-focus-on-send={preserveFocusOnSend ? "true" : "false"}
        data-conversation-active={conversationActive ? "true" : "false"}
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
            {onCancelReply && (
              <button type="button" data-testid="mock-cancel-reply" onClick={onCancelReply}>
                Cancel
              </button>
            )}
          </div>
        )}
        <input type="text" aria-label={placeholder ?? "Reply"} placeholder={placeholder} />
        <button type="submit">Send</button>
      </form>
    )
  },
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

function createTaskEnv(staleTime?: number) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, ...(staleTime !== undefined ? { staleTime } : {}) } },
  })
  const registry = createCommunityDbRegistry(client, "owner_1")
  registerCommunityDbRegistry(registry)
  return { client, registry, wrapper: makeWrapper(client, registry) }
}

async function withMockSendBeacon(
  fn: (sendBeacon: ReturnType<typeof vi.fn<(url: string, data?: BodyInit | null) => boolean>>) => Promise<void>,
) {
  const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  const prevSendBeacon = navigator.sendBeacon
  Object.defineProperty(navigator, "sendBeacon", { value: sendBeacon, configurable: true })
  resetAnalyticsFoundationForTests()
  try {
    await fn(sendBeacon)
  } finally {
    resetAnalyticsFoundationForTests()
    Object.defineProperty(navigator, "sendBeacon", { value: prevSendBeacon, configurable: true })
  }
}

async function readBeaconEvents(sendBeacon: ReturnType<typeof vi.fn>) {
  flushAnalyticsEvents()
  expect(sendBeacon).toHaveBeenCalledTimes(1)
  const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as {
    events: Array<Record<string, unknown>>
  }
  return payload.events
}

function makeChatMsg(
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    channelId: "ch1",
    type: "chat" as const,
    seq: 41,
    authorId: "u1",
    authorName: "Gus",
    content,
    createdAt: "2026-12-22T00:59:00.000Z",
    ...overrides,
  }
}

function makeDetailPage(task: BotTask, overrides: Record<string, unknown> = {}) {
  return {
    task,
    sourceMessage: makeChatMsg(task.id, "Root", {
      channelId: task.channelId,
      seq: task.messageSeq ?? 1,
      createdAt: "2026-12-22T00:50:00.000Z",
    }),
    replies: [],
    events: [],
    canReply: true,
    replyChannelId: task.channelId,
    threadChannelId: null,
    hasMoreOlder: false,
    nextBeforeCursor: null,
    ...overrides,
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
    expect(
      formatTaskPreviewText('@Alli#6011 Fix [[> #14560 "bottom shadow clips"]] now', ["Alli"]),
    ).toBe("Fix “bottom shadow clips” now")
    expect(
      formatTaskPreviewText('[[> /team#0042/design#7 "first"]] and [[> "second"]]'),
    ).toBe("“first” and “second”")
    expect(
      formatTaskPreviewText('关于[[> #12 "第一段内容"]]和[[> #13 "第二段！"]]'), // cjk-fixture
    ).toBe("关于“第一段内容”和“第二段！”") // cjk-fixture
    expect(
      formatTaskPreviewText('[[> #1 "outer [[> #2 \\"inner\\"]]"]]'),
    ).toBe('“outer [[> #2 "inner"]]”')
    expect(formatTaskPreviewText('Empty [[> ""]] stays literal')).toBe('Empty [[> ""]] stays literal')
    expect(
      formatTaskPlainText('@Alli#6011 [[> #14560 "Ship **bold** `pill`"]]', ["Alli"]),
    ).toBe("“Ship bold pill”")
    expect(
      formatTaskPreviewText(
        "@Alli#6011 <!-- note --> **Bold** ||secret|| [alook-ui](m1) [alook-html-preview](m2) $$x + y$$ `code`",
        ["Alli"],
      ),
    ).toBe("**Bold** [Spoiler] Math: x + y `code`")
    expect(
      formatTaskPlainText(
        "@Alli#6011 <!-- note --> **Bold** ||secret|| [alook-ui](m1) $$x + y$$ `code`",
        ["Alli"],
      ),
    ).toBe("Bold [Spoiler] Math: x + y code")
    expect(formatTaskBlockerLabel([])).toBe("")
    expect(formatTaskBlockerLabel([{ name: "Gus" }])).toBe("Gus")
    expect(formatTaskBlockerLabel([{ name: "Gus" }, { name: "Jordan" }])).toBe("Gus +1")
    expect(formatTaskBlockerTooltip([])).toBeUndefined()
    expect(formatTaskBlockerTooltip([{ name: "Jordan" }, { name: "Maya" }])).toBe("Waiting on Jordan, Maya")
    expect(formatTaskBlockerTooltip([{ name: "Jordan" }], "Also waiting on")).toBe("Also waiting on Jordan")

    const viewerBlockedSole = makeTask({
      id: "p_you_1",
      status: "blocked",
      blockedBy: [{ id: "viewer_1", name: "Viewer" }],
      updatedAt: "2026-12-22T01:02:00.000Z",
    })
    const viewerBlockedCo = makeTask({
      id: "p_you_2",
      status: "blocked",
      blockedBy: [{ id: "other_1", name: "Jordan" }, { id: "viewer_1", name: "Viewer" }],
      updatedAt: "2026-12-22T01:05:00.000Z",
    })
    const otherBlocked = makeTask({
      id: "p_other",
      status: "blocked",
      blockedBy: [{ id: "other_1", name: "Jordan" }],
      updatedAt: "2026-12-22T01:06:00.000Z",
    })
    const runningTask = makeTask({
      id: "p_run",
      status: "running",
      updatedAt: "2026-12-22T01:07:00.000Z",
    })
    const holdTask = makeTask({
      id: "p_hold",
      status: "hold",
      updatedAt: "2026-12-22T01:04:00.000Z",
    })
    const doneTask = makeTask({
      id: "p_done",
      status: "done",
      blockedBy: [{ id: "viewer_1", name: "Viewer" }],
      updatedAt: "2026-12-22T01:08:00.000Z",
    })
    expect(isTaskBlockedByViewer(viewerBlockedSole, "viewer_1")).toBe(true)
    expect(isTaskBlockedByViewer(viewerBlockedCo, "viewer_1")).toBe(true)
    expect(isTaskBlockedByViewer(otherBlocked, "viewer_1")).toBe(false)
    expect(isTaskBlockedByViewer(runningTask, "viewer_1")).toBe(false)
    expect(isTaskBlockedByViewer(holdTask, "viewer_1")).toBe(false)
    expect(isTaskBlockedByViewer(doneTask, "viewer_1")).toBe(false)
    expect(isTaskBlockedByViewer(viewerBlockedSole, null)).toBe(false)

    const priorityGroups = groupTasksByPriority(
      [runningTask, holdTask, doneTask, viewerBlockedSole, otherBlocked, viewerBlockedCo],
      "viewer_1",
    )
    expect(priorityGroups.map((g) => [g.key, g.tasks.map((t) => t.id)])).toEqual([
      ["blocked_by_you", ["p_you_2", "p_you_1"]],
      ["blocked", ["p_other"]],
      ["running", ["p_run"]],
      ["hold", ["p_hold"]],
    ])
    const noViewerGroups = groupTasksByPriority(
      [runningTask, holdTask, doneTask, viewerBlockedSole, otherBlocked, viewerBlockedCo],
      null,
    )
    expect(noViewerGroups.map((g) => [g.key, g.tasks.map((t) => t.id)])).toEqual([
      ["blocked_by_you", []],
      ["blocked", ["p_other", "p_you_2", "p_you_1"]],
      ["running", ["p_run"]],
      ["hold", ["p_hold"]],
    ])

    // P2: group_dm/dm checked BEFORE generic channelName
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

  it("renders single priority-ordered list (Blocked by you -> Blocked -> Running) without By Bot tabs, trims redundant waiting-on text, and emits click telemetry", async () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    await withMockSendBeacon(async (sendBeacon) => {
      const blockedByMeSole = makeTask({
        id: "m_you_sole",
        status: "blocked",
        title: "@Mira#1003 Fix mobile card swipe",
        latestNote: "Waiting for sign-off",
        blockedBy: [{ id: "owner_1", name: "Owner" }],
        participants: [
          { botId: "b1", botName: "Mira", status: "blocked", latestNote: "Waiting for sign-off", blockedBy: [{ id: "owner_1", name: "Owner" }], updatedAt: "2026-12-22T01:09:00.000Z", createdAt: "2026-12-22T01:00:00.000Z" },
        ],
        updatedAt: "2026-12-22T01:09:00.000Z",
      })
      const blockedByMeCo = makeTask({
        id: "m_you_co",
        status: "blocked",
        title: "Sync desktop release notes",
        latestNote: "Need signing review",
        blockedBy: [{ id: "owner_1", name: "Owner" }, { id: "u_jordan", name: "Jordan" }],
        updatedAt: "2026-12-22T01:08:00.000Z",
      })
      const blockedByOther = makeTask({
        id: "m_other_blk",
        status: "blocked",
        title: "Audit database read budget",
        latestNote: "Waiting on credentials",
        blockedBy: [{ id: "u_jordan", name: "Jordan" }],
        updatedAt: "2026-12-22T01:07:00.000Z",
      })
      const allPriorityTasks = [
        blockedByMeSole,
        blockedByMeCo,
        blockedByOther,
        ...MULTI_BOT_TASKS.slice(1),
      ]
      const view = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={allPriorityTasks} onSelectTask={onSelect} showClose onClose={onClose} />
        </CurrentUserProvider>,
      )

      expect(view.getByLabelText("Close tasks")).toBeTruthy()
      expect(view.queryByTestId("tasks-filter-trigger")).toBeNull()
      expect(view.queryByTestId("overview-groupby-status")).toBeNull()
      expect(view.queryByTestId("overview-groupby-bot")).toBeNull()
      expect(view.container.querySelector('[data-slot="tasks-groupby-tabs"]')).toBeNull()
      expect(view.container.querySelector('[data-slot="overview-bot-group"]')).toBeNull()
      // Done tasks are omitted from Combo Tasks card
      expect(view.queryByTestId("overview-task-row-m3")).toBeNull()

      // Switch Group defaults to Needs you when blocked_by_you > 0
      const needsYouTab = view.getByTestId("overview-tab-needs_you")
      const activeTab = view.getByTestId("overview-tab-active")
      const holdTab = view.getByTestId("overview-tab-hold")
      expect(needsYouTab.getAttribute("aria-selected")).toBe("true")
      expect(needsYouTab.textContent).toContain("Needs you")
      expect(needsYouTab.textContent).toContain("2")
      expect(activeTab.textContent).toContain("Active")
      expect(activeTab.textContent).toContain("7")
      expect(holdTab.textContent).toContain("On hold")
      expect(holdTab.textContent).toContain("0")

      // Sole-viewer blocker hides redundant "Waiting on [You]" and omits bottom actors bar
      const soleRow = view.getByTestId("overview-task-row-m_you_sole")
      expect(soleRow.getAttribute("data-blocked-by-you")).toBe("true")
      expect(soleRow.querySelector('[data-slot="overview-task-waiting-on"]')).toBeNull()
      expect(soleRow.querySelector('[data-slot="overview-task-actors"]')).toBeNull()
      expect(soleRow.querySelectorAll("button")).toHaveLength(0)
      expect(soleRow.textContent).not.toContain("#1003")
      expect(soleRow.textContent).toContain("Fix mobile card swipe")

      // Co-blocked viewer row shows "Also waiting on <co-blocker>" without repeating viewer
      const coRow = view.getByTestId("overview-task-row-m_you_co")
      const coWaiting = coRow.querySelector('[data-slot="overview-task-waiting-on"]') as HTMLElement
      expect(coWaiting).not.toBeNull()
      expect(coWaiting.textContent).toContain("Also waiting on")
      expect(coWaiting.textContent).toContain("Jordan")
      expect(coWaiting.textContent).not.toContain("Owner")
      expect(coWaiting.getAttribute("title")).toBe("Also waiting on Jordan")

      fireEvent.click(soleRow)

      // Switching to Active shows other-blocked first, then running; Show more expands past 5
      fireEvent.click(activeTab)
      expect(activeTab.getAttribute("aria-selected")).toBe("true")
      const otherRow = view.getByTestId("overview-task-row-m_other_blk")
      expect(otherRow.getAttribute("data-blocked-by-you")).toBeNull()
      const otherWaiting = otherRow.querySelector('[data-slot="overview-task-waiting-on"]') as HTMLElement
      expect(otherWaiting.textContent).toContain("Waiting on")
      expect(otherWaiting.textContent).toContain("Jordan")
      expect(otherWaiting.getAttribute("title")).toBe("Waiting on Jordan")

      // Active has 7 items (1 other-blocked + 6 running) -> Show 2 more expands cleanly
      fireEvent.click(view.getByTestId("overview-show-more-active"))
      const oldestRunningRow = view.getByTestId("overview-task-row-r0")
      expect(oldestRunningRow).toBeTruthy()
      // Running task omits lonely bottom actors footer (#10099)
      expect(oldestRunningRow.querySelector('[data-slot="overview-task-actors"]')).toBeNull()

      // Clicking rows across all 3 priority buckets emits click telemetry with target = groupKey & zero PII
      fireEvent.click(otherRow)
      fireEvent.click(oldestRunningRow)
      expect(onSelect).toHaveBeenCalledTimes(3)
      const clickEvents = (await readBeaconEvents(sendBeacon)).filter((e) => e.name === "tasks_overview.open_task")
      expect(clickEvents.map((e) => ({ kind: e.kind, surface: e.surface, target: e.target }))).toEqual([
        { kind: "interaction", surface: "tasks_card", target: "blocked_by_you" },
        { kind: "interaction", surface: "tasks_card", target: "blocked" },
        { kind: "interaction", surface: "tasks_card", target: "running" },
      ])
      for (const ev of clickEvents) {
        expect(JSON.stringify(ev)).not.toContain("m_you_sole")
        expect(JSON.stringify(ev)).not.toContain("owner_1")
      }

      // Clicking a 0-count tab renders a calm empty message
      fireEvent.click(holdTab)
      expect(view.getByText("No tasks on hold.")).toBeTruthy()

      // Opt-out privacy cookie suppresses interaction telemetry cleanly
      fireEvent.click(needsYouTab)
      sendBeacon.mockClear()
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      try {
        fireEvent.click(view.getByTestId("overview-task-row-m_you_sole"))
        flushAnalyticsEvents()
        expect(sendBeacon).not.toHaveBeenCalled()
      } finally {
        document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
      }

      // Only active (running/other-blocked) tasks -> keeps Switch Group visible and stays on Needs you
      const runningOnly = [makeTask({ id: "solo", title: "Solo bot task", latestNote: null, channelType: "group_dm", channelName: "Release Ops", serverId: null })]
      view.rerender(<BotTasksOverview tasks={runningOnly} onSelectTask={onSelect} showClose onClose={onClose} />)
      expect(view.getByTestId("overview-status-tabs")).toBeTruthy()
      expect(view.getByTestId("overview-tab-needs_you").getAttribute("aria-selected")).toBe("true")
      expect(view.getByText("Nothing is waiting on you right now.")).toBeTruthy()
      fireEvent.click(view.getByTestId("overview-tab-active"))
      expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Working…")
      expect(view.getByTestId("overview-task-row-solo").textContent).toContain("Group / Release Ops")

      // Done-only & empty state
      const doneOnlyEmpty = render(<BotTasksOverview tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />)
      expect(doneOnlyEmpty.getByText(/When a bot takes something on/i)).toBeTruthy()
      doneOnlyEmpty.unmount()
      const empty = render(<BotTasksOverview tasks={[]} onSelectTask={onSelect} />)
      expect(empty.getByText(/When a bot takes something on/i)).toBeTruthy()
      empty.unmount()
      view.unmount()
    })
  })

  it(
    "supports 3-tab Switch Group, smart default priority, empty tabs, telemetry, and On hold glyphs",
    async () => {
    await withMockSendBeacon(async (sendBeacon) => {
      const blockedByMe = makeTask({
        id: "h_by_you",
        status: "blocked",
        blockedBy: [{ id: "owner_1", name: "Owner" }],
        updatedAt: "2026-12-24T10:10:00.000Z",
      })
      const running = makeTask({
        id: "h_run",
        status: "running",
        updatedAt: "2026-12-24T10:09:00.000Z",
      })
      const hold1 = makeTask({
        id: "h_hold_1",
        status: "hold",
        title: "Rewrite enterprise invoice export",
        latestNote: "Deferred until Q2",
        holdBy: [{ id: "owner_1", name: "Lin" }],
        updatedAt: "2026-12-24T10:05:00.000Z",
      })
      const hold2 = makeTask({
        id: "h_hold_2",
        status: "hold",
        title: "Seasonal soundpack",
        latestNote: null,
        updatedAt: "2026-12-24T10:01:00.000Z",
      })

      const view = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[blockedByMe, running, hold1, hold2]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )

      // Defaults to Needs you when blocked_by_you > 0
      const needsYouTab = view.getByTestId("overview-tab-needs_you")
      const activeTab = view.getByTestId("overview-tab-active")
      const holdTab = view.getByTestId("overview-tab-hold")
      expect(needsYouTab.getAttribute("aria-selected")).toBe("true")
      expect(view.getByTestId("overview-task-row-h_by_you")).toBeTruthy()
      expect(view.queryByTestId("overview-task-row-h_run")).toBeNull()
      expect(view.queryByTestId("overview-task-row-h_hold_1")).toBeNull()

      // Switching tabs swaps the flat list cleanly and emits switch_tab telemetry
      fireEvent.click(activeTab)
      expect(activeTab.getAttribute("aria-selected")).toBe("true")
      expect(view.getByTestId("overview-task-row-h_run")).toBeTruthy()
      expect(view.queryByTestId("overview-task-row-h_by_you")).toBeNull()

      fireEvent.click(holdTab)
      expect(holdTab.getAttribute("aria-selected")).toBe("true")
      const holdRow1 = view.getByTestId("overview-task-row-h_hold_1")
      expect(holdRow1.querySelector('[data-task-status-glyph="hold"]')).not.toBeNull()
      expect(holdRow1.querySelector('[data-task-status-glyph="running"]')).toBeNull()
      const holdRow1HeldBy = holdRow1.querySelector('[data-slot="overview-task-held-by"]')!
      expect(holdRow1HeldBy.textContent).toContain("Held by")
      expect(holdRow1HeldBy.textContent).toContain("Lin")
      expect(holdRow1HeldBy.getAttribute("title")).toBe("Held by Lin")
      expect(view.getByTestId("overview-task-row-h_hold_2").textContent).toContain("On hold")
      expect(view.getByTestId("overview-task-row-h_hold_2").querySelector('[data-slot="overview-task-held-by"]')).toBeNull()

      const switchEvents = (await readBeaconEvents(sendBeacon)).filter((e) => e.name === "tasks_overview.switch_tab")
      expect(switchEvents.map((e) => ({ kind: e.kind, surface: e.surface, target: e.target }))).toEqual([
        { kind: "feature", surface: "tasks_card", target: "active" },
        { kind: "feature", surface: "tasks_card", target: "hold" },
      ])

      // Opt-out privacy cookie suppresses switch_tab telemetry cleanly
      sendBeacon.mockClear()
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      try {
        fireEvent.click(needsYouTab)
        flushAnalyticsEvents()
        expect(sendBeacon).not.toHaveBeenCalled()
      } finally {
        document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
      }
      view.unmount()

      // Active + Hold (0 blocked_by_you) still defaults to Needs you; clicking Active reveals h_run
      const activeAndHold = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[running, hold1]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )
      expect(activeAndHold.getByTestId("overview-tab-needs_you").getAttribute("aria-selected")).toBe("true")
      expect(activeAndHold.getByText("Nothing is waiting on you right now.")).toBeTruthy()
      fireEvent.click(activeAndHold.getByTestId("overview-tab-active"))
      expect(activeAndHold.getByTestId("overview-tab-active").getAttribute("aria-selected")).toBe("true")
      expect(activeAndHold.getByTestId("overview-task-row-h_run")).toBeTruthy()
      activeAndHold.unmount()

      // Stale selectedTab resets cleanly when openCount hits 0 and tasks later reappear
      const transitionView = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[blockedByMe, running, hold1]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )
      fireEvent.click(transitionView.getByTestId("overview-tab-hold"))
      expect(transitionView.getByTestId("overview-tab-hold").getAttribute("aria-selected")).toBe("true")
      // Clear all open tasks -> whole-card empty state resets selectedTab back to Needs you
      transitionView.rerender(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )
      expect(transitionView.queryByTestId("overview-status-tabs")).toBeNull()
      // Tasks return -> lands on Needs you, not stale Hold
      transitionView.rerender(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[blockedByMe, running]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )
      expect(transitionView.getByTestId("overview-tab-needs_you").getAttribute("aria-selected")).toBe("true")
      expect(transitionView.getByTestId("overview-task-row-h_by_you")).toBeTruthy()
      expect(transitionView.queryByText("No tasks on hold.")).toBeNull()
      transitionView.unmount()

      // Hold-only tasks also default to Needs you without auto-jumping; Hold reveals h_hold_1, Active shows empty
      const holdOnly = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <BotTasksOverview tasks={[hold1, hold2]} onSelectTask={vi.fn()} />
        </CurrentUserProvider>,
      )
      expect(holdOnly.getByTestId("overview-tab-needs_you").getAttribute("aria-selected")).toBe("true")
      expect(holdOnly.getByText("Nothing is waiting on you right now.")).toBeTruthy()
      fireEvent.click(holdOnly.getByTestId("overview-tab-hold"))
      expect(holdOnly.getByTestId("overview-tab-hold").getAttribute("aria-selected")).toBe("true")
      expect(holdOnly.getByTestId("overview-task-row-h_hold_1")).toBeTruthy()
      fireEvent.click(holdOnly.getByTestId("overview-tab-active"))
      expect(holdOnly.getByText("No active tasks right now.")).toBeTruthy()
      holdOnly.unmount()

      // MessageTaskPill renders On hold · Name with Pause glyph and Held by tooltip / aria-label
      const holdPill = render(<MessageTaskPill task={hold1} onOpen={vi.fn()} />)
      const pillBtn = holdPill.getByTestId("message-task-pill-h_hold_1")
      expect(pillBtn.getAttribute("data-task-status")).toBe("hold")
      expect(pillBtn.textContent).toContain("On hold · Lin")
      expect(pillBtn.getAttribute("aria-label")).toContain("held by Lin")
      expect(pillBtn.querySelector('[title="Held by Lin"]')).not.toBeNull()
      expect(pillBtn.querySelector('[data-task-status-glyph="hold"]')).not.toBeNull()
      holdPill.unmount()

      // TaskDetailView renders On hold badge + Held by header + green ✓ for finished past steps & pause for hold
      const holdEvents: BotTaskEvent[] = [
        { id: "ev_h1", botId: "b3", botName: "Alex", kind: "marked", note: "Started", createdAt: "2026-12-24T10:00:00.000Z" },
        { id: "ev_h2", botId: "b3", botName: "Alex", kind: "progress", note: "Drafted", createdAt: "2026-12-24T10:02:00.000Z" },
        { id: "ev_h3", botId: "b3", botName: "Alex", kind: "hold", note: "Deferred until Q2", holdBy: [{ id: "owner_1", name: "Lin" }], createdAt: "2026-12-24T10:05:00.000Z" },
      ]
      const detailView = render(
        <TaskDetailView
          task={hold1}
          sourceMessage={makeChatMsg("h_hold_1", "Pause this", {
            seq: 36,
            authorId: "owner_1",
            authorName: "Owner",
            createdAt: "2026-12-24T09:59:00.000Z",
          })}
          replies={[]}
          events={holdEvents}
          canReply={false}
        />,
      )
      expect(detailView.container.querySelector('[data-slot="task-status-badge"]')?.getAttribute("data-task-status")).toBe("hold")
      const headerHeldBy = detailView.container.querySelector('[data-slot="task-detail-held-by"]')!
      expect(headerHeldBy.textContent).toContain("Held by")
      expect(headerHeldBy.textContent).toContain("Lin")
      expect(detailView.getByTestId("task-event-ev_h1").querySelector('[data-task-status-glyph="done"]')).not.toBeNull()
      expect(detailView.getByTestId("task-event-ev_h2").querySelector('[data-task-status-glyph="done"]')).not.toBeNull()
      expect(detailView.getByTestId("task-event-ev_h3").querySelector('[data-task-status-glyph="hold"]')).not.toBeNull()
      expect(detailView.getByTestId("task-event-ev_h3").textContent).toContain("put on hold")
      expect(detailView.getByTestId("task-event-ev_h3").querySelector('[data-slot="task-event-held-by"]')?.textContent).toContain("held by")
      expect(detailView.getByTestId("task-event-ev_h3").querySelector('[data-slot="task-event-held-by"]')?.textContent).toContain("Lin")
      detailView.unmount()
    })
  })

  it("renders MessageTaskPill and redesigned TaskDetailView (real accepted Composer, replyTo selection/cancel, newest-first Load older & scroll anchor)", () => {
    const { registry, wrapper } = createTaskEnv()
    registry.collections.servers.utils.writeInsert({
      id: "srv1", name: "Alook", icon: null, description: "", ownerId: "owner_1",
      discriminator: "5620", official: false, isOwner: true, position: 0,
    } as never)

    // BotTasksOverview resolves serverName O(1) from community-db servers collection (0 extra HTTP requests)
    const overviewWithServer = render(<BotTasksOverview tasks={MULTI_BOT_TASKS} onSelectTask={vi.fn()} />, { wrapper })
    fireEvent.click(overviewWithServer.getByTestId("overview-tab-active"))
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

    const quotedTask = makeTask({
      id: "m_quote",
      title: '@Alex#1001 Fix [[> #14560 "bottom shadow clips"]] in drawer',
      latestNote: 'Verified [[> /team#0042/design#7 "8px clearance"]] on Light & Dark',
      updatedAt: "2026-12-22T01:15:00.000Z",
    })
    const quotedOverview = render(
      <BotTasksOverview tasks={[quotedTask]} onSelectTask={vi.fn()} />,
      { wrapper },
    )
    fireEvent.click(quotedOverview.getByTestId("overview-tab-active"))
    const quotedRow = quotedOverview.getByTestId("overview-task-row-m_quote")
    expect(quotedRow.textContent).toContain("Fix “bottom shadow clips” in drawer")
    expect(quotedRow.textContent).toContain("Verified “8px clearance” on Light & Dark")
    expect(quotedRow.textContent).not.toContain("[[>")
    expect(quotedRow.getAttribute("title")).toContain("Fix “bottom shadow clips” in drawer")
    expect(quotedRow.getAttribute("title")).not.toContain("[[>")
    quotedOverview.unmount()

    const quotedPill = render(<MessageTaskPill task={quotedTask} onOpen={vi.fn()} />)
    const quotedPillBtn = quotedPill.getByTestId("message-task-pill-m_quote")
    expect(quotedPillBtn.textContent).toContain("Verified “8px clearance” on Light & Dark")
    expect(quotedPillBtn.textContent).not.toContain("[[>")
    expect(quotedPillBtn.getAttribute("aria-label")).not.toContain("[[>")
    quotedPill.unmount()

    const events: BotTaskEvent[] = [
      { id: "e0", botId: "b1", botName: "Alli", kind: "marked", note: "Started", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "e4", botId: "b2", botName: "Sam", kind: "done", note: "Verified 390px", createdAt: "2026-12-22T01:08:00.000Z" },
    ]
    const onJump = vi.fn()
    const onAcceptSend = vi.fn(() => true)
    const onLoadOlder = vi.fn()
    const sourceMsg = makeChatMsg("m1", "Original ask")
    const replyMsg = makeChatMsg("r1", "Go with 85%", { seq: 42, createdAt: "2026-12-22T01:05:00.000Z" })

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
    const r2Msg = makeChatMsg("r2", "Updated spacing", {
      seq: 43,
      authorId: "b1",
      authorName: "Alli",
      createdAt: "2026-12-22T01:06:00.000Z",
    })
    const tempOptimisticMsg = makeChatMsg("temp_12345", "In-flight msg", { seq: undefined, createdAt: "2026-12-22T01:07:00.000Z" })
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
    const forumOpenerMsg = makeChatMsg("f_uni", "Forum post", { channelId: "ch_forum", seq: 10, createdAt: "2026-12-22T00:50:00.000Z" })
    const forumReply1 = makeChatMsg("fr1", "First post comment", {
      channelId: "th_post",
      seq: 1,
      authorId: "b3",
      authorName: "Alex",
      createdAt: "2026-12-22T00:55:00.000Z",
    })
    const forumReply2 = makeChatMsg("fr2", "Second post comment", { channelId: "th_post", seq: 2, createdAt: "2026-12-22T01:00:00.000Z" })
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
    expect(groupView.getByTestId("task-detail-jump").textContent).toContain("Group Chat")
    expect(groupView.queryByTestId("mock-composer")).toBeNull()
  })

  it("splits Live active sessions and Tasks into independent standalone popovers without deck stacking", async () => {
    const onSelect = vi.fn()
    const liveView = render(
      <ActiveSessionsRailCounterView snapshot={LIVE_SNAPSHOT} initialOpen />,
    )
    const livePopover = await waitFor(() => {
      const el = liveView.getByTestId("community-server-rail-active-sessions-popover")
      expect(el.querySelector('[data-slot="active-sessions-live-header"]')).toBeTruthy()
      return el
    })
    const liveHeader = livePopover.querySelector<HTMLElement>('[data-slot="active-sessions-live-header"]')!
    expect(liveHeader.className).not.toContain("border-dashed")
    expect(liveHeader.className).not.toContain("border-b")
    expect(liveHeader.querySelector('[class*="status-online"]')).toBeNull()
    expect(liveHeader.querySelector(".rounded-full")).toBeNull()
    expect(liveHeader.textContent?.trim()).toBe("Live")
    expect(liveHeader.querySelector('[data-slot="active-sessions-live-heading"]')?.className).toContain("font-brand")
    expect(livePopover.querySelector('[data-slot="active-sessions-section-heading"]')).toBeNull()
    expect(livePopover.className).toContain("w-80")
    expect(liveView.queryByTestId("bot-tasks-overview")).toBeNull()
    liveView.unmount()

    const tasksView = render(
      <TasksRailTriggerView tasks={MULTI_BOT_TASKS} viewerUserId="owner_1" initialOpen onSelectTask={onSelect} />,
    )
    await waitFor(() => expect(tasksView.getByTestId("bot-tasks-overview")).toBeTruthy())
    const tasksPopover = tasksView.getByTestId("community-server-rail-tasks-popover")
    expect(tasksPopover.className).toContain("w-80")
    const tasksHeader = tasksView.getByTestId("bot-tasks-overview").querySelector('[data-slot="bot-tasks-overview-header"]') as HTMLElement
    expect(tasksHeader.className).not.toContain("border-dashed")
    expect(tasksHeader.className).not.toContain("border-b")
    expect(tasksHeader.textContent?.trim()).toBe("Tasks")
    expect(tasksHeader.querySelector('[data-slot="bot-tasks-overview-heading"]')?.className).toContain("font-brand")
    expect(tasksView.getByTestId("community-server-rail-tasks").getAttribute("data-tasks-state")).toBe("running")
    tasksView.unmount()

    const doneOnly = render(
      <TasksRailTriggerView tasks={[MULTI_BOT_TASKS[MULTI_BOT_TASKS.length - 1]!]} onSelectTask={onSelect} />,
    )
    expect(doneOnly.queryByTestId("community-server-rail-tasks")).toBeNull()
    doneOnly.unmount()

    const idleLive = render(
      <ActiveSessionsRailCounterView snapshot={EMPTY_ACTIVE_SESSIONS_SNAPSHOT} initialOpen />,
    )
    expect(idleLive.queryByTestId("community-server-rail-active-sessions")).toBeNull()
    idleLive.unmount()
  })

  it("gates useBotTasks on WS hasBotTasks, supports useBotTaskDetail newest-first infinite pagination, and invalidates open forum/thread details on WS events", async () => {
    const { client, registry, wrapper } = createTaskEnv(Infinity)

    client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
      bots: [{ id: "b1", machineId: "m1", runtime: "claude", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, isActive: true }],
    })
    registry.runtime.ws.actions.applyBotRuntimeSnapshot([])
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === "/api/community/bots/tasks") return { tasks: MULTI_BOT_TASKS }
      if (url === "/api/community/bots/tasks/m1") {
        return makeDetailPage(MULTI_BOT_TASKS[0]!, {
          replies: [{ id: "r_new", type: "chat", seq: 43, authorId: "b1", content: "Newest", createdAt: "2026-12-22T01:05:00.000Z" }],
          replyChannelId: "th_post",
          threadChannelId: "th_post",
          hasMoreOlder: true,
          nextBeforeCursor: "2026-12-22T01:05:00.000Z|r_new",
        })
      }
      if (url.startsWith("/api/community/bots/tasks/m1?before=")) {
        return makeDetailPage(MULTI_BOT_TASKS[0]!, {
          replies: [{ id: "r_old", type: "chat", seq: 42, authorId: "u1", content: "Older", createdAt: "2026-12-22T01:01:00.000Z" }],
          events: [{ id: "ev_old", botId: "b1", botName: "Alli", kind: "marked", createdAt: "2026-12-22T01:00:00.000Z" }],
          replyChannelId: "th_post",
          threadChannelId: "th_post",
        })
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
    const { client, registry, wrapper } = createTaskEnv()
    const jumpToSeq = vi.fn()
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ jumpToSeq, navigate, navigatePath })
    client.setQueryData(communityKeys.botTasks(), { tasks: MULTI_BOT_TASKS })

    // Pending sendMessageAsync so we observe the 0ms optimistic outbox row immediately before HTTP finishes!
    let resolveSend!: (val: unknown) => void
    sendMessageAsyncMock.mockImplementation(() => new Promise((r) => { resolveSend = r }))

    apiFetchMock.mockResolvedValue(
      makeDetailPage(MULTI_BOT_TASKS[0]!, { sourceMessage: makeChatMsg("m1", "Original") }),
    )

    const onOpenChange = vi.fn()
    const sheet = render(<TaskDetailSheet messageId="m1" open onOpenChange={onOpenChange} />, { wrapper })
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
    apiFetchMock.mockResolvedValueOnce(
      makeDetailPage(forumTask, {
        sourceMessage: makeChatMsg("f1", "Forum post", { channelId: "ch_forum", seq: 10, createdAt: "2026-12-22T00:50:00.000Z" }),
        replyChannelId: "th_post",
        threadChannelId: "th_post",
      }),
    )
    const forumSheet = render(<TaskDetailSheet messageId="f1" open onOpenChange={onOpenChange} />, { wrapper })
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

  it("keeps task pill CSS free of deck keyframes, folds task-annotated replies, and preserves task cache keys on reveal", () => {
    const dir = dirname(fileURLToPath(import.meta.url))
    const pillCss = readFileSync(resolve(dir, "message-task-pill.module.css"), "utf8")
    expect(pillCss).not.toContain("comboDeck")
    expect(pillCss).not.toContain("@keyframes")

    const msgs = [
      { id: "c0", type: "chat" as const, seq: 1, authorId: "viewer-1", authorName: "Viewer", content: "Root", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "c1", type: "chat" as const, seq: 2, authorId: "b1", authorName: "Helper", content: "Step 1", replyTo: { id: "c0", authorId: "viewer-1", authorName: "Viewer", text: "Root" }, createdAt: "2026-12-22T01:00:05.000Z" },
      { id: "c2", type: "chat" as const, seq: 3, authorId: "b1", authorName: "Helper", content: "Step 2", replyTo: { id: "c1", authorId: "b1", authorName: "Helper", text: "Step 1" }, createdAt: "2026-12-22T01:00:10.000Z" },
      { id: "c3", type: "chat" as const, seq: 4, authorId: "b1", authorName: "Helper", content: "Step 3", replyTo: { id: "c2", authorId: "b1", authorName: "Helper", text: "Step 2" }, createdAt: "2026-12-22T01:00:20.000Z" },
    ]
    const baseFold = { enabled: true, viewerUserId: "viewer-1", expandedGroups: new Set<string>(), revealMessageId: null as string | null }
    const flattenChain = (revealMessageId: string | null, taskIds?: Set<string>) =>
      flattenMessageItems(
        msgs, undefined, false, false, false, "viewer-1", undefined, undefined, false, undefined, undefined, false,
        { ...baseFold, revealMessageId }, taskIds,
      )

    const withTask = flattenChain(null, new Set(["c2"]))
    expect(withTask.find((i) => i.kind === "message_chain_fold")).toMatchObject({ hiddenMessageIds: ["c1", "c2"] })

    // Same expanded reveal context: task-annotated c2 differs from plain c2 solely by hasBotTask / :bt=1.
    const c2Plain = flattenChain("c2").find((i) => i.kind === "message" && i.m.id === "c2")!
    const c2Task = flattenChain("c2", new Set(["c2"])).find((i) => i.kind === "message" && i.m.id === "c2")!
    expect(c2Task.kind === "message" && c2Task.hasBotTask).toBe(true)
    expect(resolveItemCacheKey(c2Task)).toContain(":bt=1")
    expect(resolveItemCacheKey(c2Task)).not.toBe(resolveItemCacheKey(c2Plain))

    // Visible conclusion anchor (c3) also carries hasBotTask / :bt=1 when task-annotated.
    const c3Plain = flattenChain(null).find((i) => i.kind === "message" && i.m.id === "c3")!
    const c3Task = flattenChain(null, new Set(["c3"])).find((i) => i.kind === "message" && i.m.id === "c3")!
    expect(c3Task.kind === "message" && c3Task.hasBotTask).toBe(true)
    expect(resolveItemCacheKey(c3Task)).toContain(":bt=1")
    expect(resolveItemCacheKey(c3Task)).not.toBe(resolveItemCacheKey(c3Plain))
  })

  it("covers TaskDetailView reply selection (incl. forum opener guard), jump-reply, copy, scroll-top auto-load, and progress avatar events", async () => {
    const { wrapper } = createTaskEnv()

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
    const { registry, wrapper } = createTaskEnv()
    const jumpToSeq = vi.fn()
    const navigate = vi.fn()
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ jumpToSeq, navigate, navigatePath })
    registry.runtime.ui.actions.setCurrentChannelId("ch1")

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
    expect(onPreviewSend).toHaveBeenCalledWith(expect.objectContaining({
      content: "Preview local reply",
      targetChannelId: "ch1",
      replyTo: expect.objectContaining({ id: "m1", seq: 41 }),
    }))
    // Empty submit returns false cleanly
    fireEvent.change(previewInput, { target: { value: "   " } })
    fireEvent.submit(previewSheet.getByTestId("mock-composer"))
    expect(onPreviewSend).toHaveBeenCalledTimes(1)
    // Same-channel jump uses jumpToSeq
    fireEvent.click(previewSheet.getByTestId("task-detail-jump"))
    expect(jumpToSeq).toHaveBeenCalledWith(41)
    previewSheet.unmount()

    // 1b. Missing sourceMessage falls back to task.messageSeq on default reply target
    const onFallbackSend = vi.fn(() => true)
    const fallbackSheet = render(
      <TaskDetailSheet
        messageId="m1"
        open
        previewData={{
          task: { ...MULTI_BOT_TASKS[0]!, messageSeq: 77 },
          sourceMessage: null as never,
          replies: [],
          events: [],
          canReply: true,
          replyChannelId: "ch1",
        }}
        previewViewer={{ id: "owner_1", name: "Owner", avatar: "O" }}
        previewMembers={[]}
        onPreviewSend={onFallbackSend}
        onOpenChange={vi.fn()}
      />,
      { wrapper },
    )
    const fallbackInput = fallbackSheet.getByPlaceholderText(/Reply to Alli/i) as HTMLInputElement
    fireEvent.change(fallbackInput, { target: { value: "Fallback task seq reply" } })
    fireEvent.submit(fallbackSheet.getByTestId("mock-composer"))
    expect(onFallbackSend).toHaveBeenCalledWith(expect.objectContaining({
      content: "Fallback task seq reply",
      replyTo: expect.objectContaining({ id: "m1", seq: 77 }),
    }))
    fallbackSheet.unmount()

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
        return makeDetailPage(dmTask, {
          sourceMessage: {
            ...makeChatMsg("dm1", "DM ask", { channelId: "dm_ch", type: "default", seq: 9, createdAt: "2026-12-22T00:50:00.000Z" }),
            attachments: [{
              id: "att_dm1", name: "shot.png", url: "https://cdn.alook.ai/shot.png", thumbnailUrl: null,
              contentType: "image/png", sizeBytes: 1024, width: 320, height: 200,
            }],
          },
        })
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
        return makeDetailPage(missingCatTask, {
          sourceMessage: makeChatMsg("srv_priv_miss", "Private ask", {
            channelId: "ch_new_private",
            seq: 3,
            createdAt: "2026-12-22T00:50:00.000Z",
          }),
        })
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
        return makeDetailPage(serverTask, {
          sourceMessage: makeChatMsg("srv_m1", "Server ask", { channelId: "ch_pub", seq: 5, createdAt: "2026-12-22T00:50:00.000Z" }),
        })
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
    const { client, registry, wrapper } = createTaskEnv()
    const pagePayload = makeDetailPage(MULTI_BOT_TASKS[0]!, {
      sourceMessage: makeChatMsg("m_tel", "Telemetry", { seq: 1, createdAt: "2026-12-22T00:00:00.000Z" }),
    })
    await withMockSendBeacon(async (sendBeacon) => {
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      await fetchBotTaskDetailPage("m_tel", null)

      apiFetchMock.mockResolvedValueOnce(pagePayload)
      await fetchBotTaskDetailPage("m_tel", "2026-12-22T00:00:00.000Z|m_tel")

      // Active observer mounted -> scheduleBotTaskDetailNewestRefresh triggers surface="refresh"
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      const detailHook = renderHook(() => useBotTaskDetail("m_tel"), { wrapper })
      await waitFor(() => expect(detailHook.result.current.data?.sourceMessage?.id).toBe("m_tel"))
      apiFetchMock.mockResolvedValueOnce(pagePayload)
      scheduleBotTaskDetailNewestRefresh(client, "m_tel")
      await new Promise((r) => setTimeout(r, 320))
      detailHook.unmount()

      // Error outcome on rejected fetch
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }))
      await expect(fetchBotTaskDetailPage("m_tel", null)).rejects.toThrow("boom")

      const taskEvents = (await readBeaconEvents(sendBeacon)).filter(
        (ev) => ev.kind === "operation" && ev.name === "task_detail.load",
      )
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
      const hook2 = renderHook(() => useBotTaskDetail("m_retire"), { wrapper })
      await waitFor(() => expect(hook2.result.current.data?.sourceMessage?.id).toBe("m_tel"))
      apiFetchMock.mockClear()
      scheduleBotTaskDetailNewestRefresh(client, "m_retire")
      retireCommunityAccount(registry)
      await new Promise((r) => setTimeout(r, 320))
      expect(apiFetchMock).not.toHaveBeenCalled()
      hook2.unmount()

      // P1-3 & P2-6: handleMessageDelete prunes deleted message out of open detail cache pages (zero resurrection)
      const { client: clientDel, wrapper: wrapperDel } = createTaskEnv()
      clientDel.setQueryData(communityKeys.botTaskDetail("m_del_root"), {
        pages: [
          { ...pagePayload, replies: [makeChatMsg("r_new", "New", { seq: 2, createdAt: "2026-12-22T01:00:00.000Z" })] },
          { ...pagePayload, replies: [makeChatMsg("r_old_deleted", "Old", { seq: 1, createdAt: "2026-12-22T00:30:00.000Z" })] },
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
      const overviewView = render(
        <BotTasksOverview tasks={[blockedWithOwners, MULTI_BOT_TASKS[1]!]} onSelectTask={vi.fn()} />,
        { wrapper: wrapperDel },
      )
      fireEvent.click(overviewView.getByTestId("overview-tab-active"))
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
        { wrapper: wrapperDel },
      )
      expect(detailWithBlocker.container.querySelector('[data-slot="task-detail-waiting-on"]')?.textContent).toContain("Gus +1")
      expect(detailWithBlocker.container.querySelector('[data-slot="task-event-waiting-on"]')?.textContent).toContain("waiting on")
      expect(detailWithBlocker.container.querySelector('[data-slot="task-event-waiting-on"]')?.textContent).toContain("Gus")
      detailWithBlocker.unmount()
    })
  })

  it("R5 P1-1: never cancels in-flight fetchNextPage, preserves sourceMessage/bridge on fixed-pageLimit refresh, and falls back on zero-overlap gap", async () => {
    const { client, registry, wrapper } = createTaskEnv()

    const makeReply = (n: number) =>
      makeChatMsg(`r${n}`, `Reply ${n}`, {
        seq: 10 + n,
        authorId: "b1",
        authorName: "Alli",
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

  it("staggers delayed background refreshes without aborting in-flight loads and avoids multi-page serial refetch on remount", async () => {
    const { client, wrapper } = createTaskEnv()
    const makeReply = (n: number) =>
      makeChatMsg(`r_opt_${n}`, `Reply ${n}`, {
        seq: n,
        createdAt: `2026-12-22T02:0${n}:00.000Z`,
      })
    const page0 = makeDetailPage(MULTI_BOT_TASKS[0]!, {
      sourceMessage: makeChatMsg("m_opt", "Optimize detail"),
      replies: [makeReply(2), makeReply(3)],
      hasMoreOlder: true,
      nextBeforeCursor: "2026-12-22T02:02:00.000Z|r_opt_2",
    })
    const page1 = makeDetailPage(MULTI_BOT_TASKS[0]!, {
      sourceMessage: makeChatMsg("m_opt", "Optimize detail"),
      replies: [makeReply(1)],
      hasMoreOlder: false,
      nextBeforeCursor: null,
    })

    // 1. Custom delayMs staggers background refresh past initial burst without aborting in-flight work
    apiFetchMock.mockResolvedValueOnce(page0)
    const hook = renderHook(() => useBotTaskDetail("m_opt"), { wrapper })
    await waitFor(() => expect(hook.result.current.data?.replies.map((r) => r.id)).toEqual(["r_opt_2", "r_opt_3"]))

    apiFetchMock.mockClear()
    apiFetchMock.mockResolvedValueOnce({ ...page0, replies: [makeReply(2), makeReply(3), makeReply(4)] })
    scheduleBotTaskDetailNewestRefresh(client, "m_opt", { delayMs: 80 })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(apiFetchMock).not.toHaveBeenCalled()
    await waitFor(() => expect(hook.result.current.data?.replies.map((r) => r.id)).toContain("r_opt_4"))

    // 2. Load older page -> unmount -> remount triggers ONLY 1 head-page RTT (never serial ?before= replay)
    apiFetchMock.mockResolvedValueOnce(page1)
    act(() => { hook.result.current.loadOlder() })
    await waitFor(() => expect(hook.result.current.data?.replies.map((r) => r.id)).toContain("r_opt_1"))
    hook.unmount()

    apiFetchMock.mockClear()
    apiFetchMock.mockResolvedValueOnce({ ...page0, replies: [makeReply(2), makeReply(3), makeReply(4), makeReply(5)] })
    const remounted = renderHook(() => useBotTaskDetail("m_opt"), { wrapper })
    await waitFor(() => expect(remounted.result.current.data?.replies.map((r) => r.id)).toContain("r_opt_5"))
    expect(apiFetchMock.mock.calls.map(([url]) => url)).toEqual(["/api/community/bots/tasks/m_opt"])

    // 3. Accelerating an already-armed 500ms timer with delayMs: 0 clears the slow timer and fires immediately
    apiFetchMock.mockClear()
    apiFetchMock.mockResolvedValueOnce({
      ...page0,
      replies: [makeReply(2), makeReply(3), makeReply(4), makeReply(5), makeReply(6)],
    })
    scheduleBotTaskDetailNewestRefresh(client, "m_opt", { delayMs: 500 })
    scheduleBotTaskDetailNewestRefresh(client, "m_opt", { delayMs: 0 })
    await waitFor(() => expect(remounted.result.current.data?.replies.map((r) => r.id)).toContain("r_opt_6"), {
      timeout: 250,
    })
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    remounted.unmount()
  })

  it("R5 P1-2 & P2-6: prevents flicker on WS-before-ack and main-channel replies via liveIds, and enables group_dm side-thread mention roster", async () => {
    const { registry, wrapper } = createTaskEnv()
    const chScope = { kind: "channel" as const, id: "ch1", serverId: "srv1" }

    let resolveSend!: (val: unknown) => void
    sendMessageAsyncMock.mockReset()
    sendMessageAsyncMock.mockImplementation(() => new Promise((r) => { resolveSend = r }))

    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValue(
      makeDetailPage(MULTI_BOT_TASKS[0]!, { sourceMessage: makeChatMsg("m1", "Root") }),
    )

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

  it("truncates long MessageTaskPill blocker labels with full tooltip, keeps TaskWaitingOn tooltip/truncate on header & events, and partitions viewer blockers fail-closed", () => {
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

    const suffixed = render(
      <TaskWaitingOn
        dataSlot="task-waiting-suffix"
        blockers={[{ id: "u_1", name: "Alice" }]}
        prefix="Waiting on"
        suffix="to reply"
      />,
    )
    const waitingNode = suffixed.container.querySelector('[data-slot="task-waiting-suffix"]')!
    expect(waitingNode).toHaveAttribute("title", "Waiting on Alice to reply")
    expect(waitingNode.textContent).toContain("to reply")
    suffixed.unmount()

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

    // Co-blocked task with viewer goes strictly to blocked_by_you (zero duplicate in blocked) and explicit viewerUserId prop overrides context
    const coBlocked = makeTask({
      id: "m_co_block",
      status: "blocked",
      blockedBy: [{ id: "u_2", name: "Jordan" }, { id: "u_1", name: "Alex" }],
    })
    const viewerView = render(<BotTasksOverview tasks={[coBlocked]} viewerUserId="u_1" onSelectTask={vi.fn()} />)
    expect(viewerView.container.querySelectorAll('[data-slot="overview-task-row"]')).toHaveLength(1)
    expect(viewerView.getByTestId("overview-task-row-m_co_block").getAttribute("data-blocked-by-you")).toBe("true")
    expect(viewerView.container.querySelector('[data-slot="overview-task-waiting-on"]')?.textContent).toContain("Also waiting on")
    viewerView.unmount()

    // Without viewerUserId, blocked tasks fail closed into Active while Switch Group stays on Needs you
    const anonView = render(<BotTasksOverview tasks={[coBlocked]} onSelectTask={vi.fn()} />)
    expect(anonView.getByTestId("overview-status-tabs")).toBeTruthy()
    expect(anonView.getByTestId("overview-tab-needs_you").getAttribute("aria-selected")).toBe("true")
    fireEvent.click(anonView.getByTestId("overview-tab-active"))
    const anonRow = anonView.getByTestId("overview-task-row-m_co_block")
    expect(anonRow.getAttribute("data-blocked-by-you")).toBeNull()
    expect(anonRow.querySelector('[data-slot="overview-task-waiting-on"]')?.textContent).toContain("Waiting on")
    anonView.unmount()
  })

  it("renders status icon in left lane (done check for past/stale running steps, never bot avatar) and inline bot avatar before name on every event", () => {
    const task = makeTask({
      id: "m_latest_glyph",
      status: "blocked",
      blockedBy: [{ id: "u_1", name: "Lin" }],
      participants: [
        { botId: "b_mira", botName: "Mira", status: "blocked", latestNote: "Waiting on visual sign-off", blockedBy: [{ id: "u_1", name: "Lin" }], createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:20:00.000Z" },
        { botId: "b_sam", botName: "Sam", status: "done", latestNote: "Verified", createdAt: "2026-12-22T01:02:00.000Z", updatedAt: "2026-12-22T01:15:00.000Z" },
        { botId: "b_alex", botName: "Alex", status: "running", latestNote: "Profiling", createdAt: "2026-12-22T01:04:00.000Z", updatedAt: "2026-12-22T01:18:00.000Z" },
      ],
    })
    const events: BotTaskEvent[] = [
      { id: "ev_m1", botId: "b_mira", botName: "Mira", kind: "marked", note: "Started work", createdAt: "2026-12-22T01:00:00.000Z" },
      { id: "ev_s1", botId: "b_sam", botName: "Sam", kind: "marked", note: "Started checks", createdAt: "2026-12-22T01:02:00.000Z" },
      { id: "ev_a1", botId: "b_alex", botName: "Alex", kind: "marked", note: "Started profiling", createdAt: "2026-12-22T01:04:00.000Z" },
      { id: "ev_m2", botId: "b_mira", botName: "Mira", kind: "progress", note: "Halfway through", createdAt: "2026-12-22T01:10:00.000Z" },
      { id: "ev_m3", botId: "b_mira", botName: "Mira", kind: "resumed", note: "Resumed after rebase", createdAt: "2026-12-22T01:12:00.000Z" },
      { id: "ev_s2", botId: "b_sam", botName: "Sam", kind: "done", note: "Checks green", createdAt: "2026-12-22T01:15:00.000Z" },
      { id: "ev_a2", botId: "b_alex", botName: "Alex", kind: "progress", note: "Still profiling", createdAt: "2026-12-22T01:18:00.000Z" },
      { id: "ev_m4", botId: "b_mira", botName: "Mira", kind: "blocked", note: "Waiting on visual sign-off", blockedBy: [{ id: "u_1", name: "Lin" }], createdAt: "2026-12-22T01:20:00.000Z" },
    ]
    const view = render(<TaskDetailView task={task} events={events} />)

    const glyphFor = (id: string) =>
      view.getByTestId(`task-event-${id}`).querySelector('[data-slot="task-event-status"] [data-task-status-glyph]')
        ?.getAttribute("data-task-status-glyph") ?? null

    // Completed/superseded running/marked/progress/resumed steps render green done check (never spinner, never bot avatar in status slot)
    expect(glyphFor("ev_m1")).toBe("done")
    expect(glyphFor("ev_m2")).toBe("done")
    expect(glyphFor("ev_m3")).toBe("done")
    expect(glyphFor("ev_s1")).toBe("done")
    expect(glyphFor("ev_a1")).toBe("done")

    // Live / terminal events render their exact status glyph
    expect(glyphFor("ev_s2")).toBe("done")
    expect(glyphFor("ev_a2")).toBe("running")
    expect(glyphFor("ev_m4")).toBe("blocked")

    // Every event keeps status slot free of bot avatar AND renders bot avatar inline right before botName
    for (const ev of events) {
      const row = view.getByTestId(`task-event-${ev.id}`)
      const statusSlot = row.querySelector('[data-slot="task-event-status"]')!
      const headerRow = row.querySelector('[data-slot="task-event-header"]')!
      const botAvatar = headerRow.querySelector('[data-slot="task-event-bot-avatar"]')!
      const botNameEl = headerRow.querySelector("span.font-semibold")!
      expect(statusSlot.querySelector('[data-slot="task-event-bot-avatar"]')).toBeNull()
      expect(botAvatar).not.toBeNull()
      expect(botAvatar.compareDocumentPosition(botNameEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const noteEl = row.querySelector('[data-slot="task-event-note"]')!
      expect(noteEl.className).not.toContain("ml-10")
      expect(noteEl.className).not.toContain("bg-muted")
      const timeEl = headerRow.querySelector("time")!
      expect(timeEl.className).not.toContain("font-mono")
      expect(timeEl.className).toContain("tabular-nums")
    }
    view.unmount()

    // Stale latest progress event for a bot whose participant status is already blocked renders done check (never spins)
    const staleTask = makeTask({
      id: "m_stale_running",
      status: "blocked",
      participants: [{ botId: "b_mira", botName: "Mira", status: "blocked", createdAt: "2026-12-22T01:00:00.000Z", updatedAt: "2026-12-22T01:05:00.000Z" }],
    })
    const staleView = render(
      <TaskDetailView
        task={staleTask}
        events={[{ id: "ev_stale", botId: "b_mira", botName: "Mira", kind: "progress", note: "Old progress", createdAt: "2026-12-22T01:05:00.000Z" }]}
      />,
    )
    expect(staleView.getByTestId("task-event-ev_stale").querySelector('[data-task-status-glyph="done"]')).not.toBeNull()
    expect(staleView.getByTestId("task-event-ev_stale").querySelector('[data-task-status-glyph="running"]')).toBeNull()
    staleView.unmount()
  })

  it("trims and filters blank blocker names in formatTaskBlockerLabel and formatTaskBlockerTooltip", () => {
    const blankOnly = [{ id: "u_ws", name: "   " }]
    const blankPair = [
      { id: "u_e1", name: "" },
      { id: "u_e2", name: "  " },
    ]
    const mixedBlockers = [
      { id: "u_e1", name: "" },
      { id: "u_gus", name: " Gus " },
    ]
    expect(formatTaskBlockerLabel(blankOnly)).toBe("")
    expect(formatTaskBlockerTooltip(blankOnly)).toBeUndefined()
    expect(formatTaskBlockerLabel(blankPair)).toBe("")
    expect(formatTaskBlockerTooltip(blankPair)).toBeUndefined()
    expect(formatTaskBlockerLabel(mixedBlockers)).toBe("Gus")
    expect(formatTaskBlockerTooltip(mixedBlockers)).toBe("Waiting on Gus")
  })

  it("renders compact 2-line TaskRow avatars, tooltips, aria-labels, fallback markers, and filtered waiting blockers", () => {
    const mixedRowTask = makeTask({
      id: "r4_mixed_blk",
      status: "blocked",
      title: "Check edge cache invalidation",
      latestNote: null,
      channelName: "ops-alerts",
      serverName: "Studio",
      blockedBy: [
        { id: "u_e1", name: "" },
        { id: "u_gus", name: " Gus " },
      ],
    })
    const fallbackCases = [
      {
        task: makeTask({
          id: "r4_you_no_note",
          status: "blocked",
          title: "Approve **release** checklist",
          latestNote: null,
          channelName: "release-ops",
          serverName: "Studio",
          blockedBy: [{ id: "owner_1", name: "Owner" }],
          participants: [
            {
              botId: "b1",
              botName: "Mira",
              botAvatar: "avatar:beam:Mira",
              status: "blocked",
              updatedAt: "2026-12-24T10:08:00.000Z",
              createdAt: "2026-12-24T10:00:00.000Z",
            },
            {
              botId: "b2",
              botName: "Sam",
              status: "running",
              updatedAt: "2026-12-24T10:08:00.000Z",
              createdAt: "2026-12-24T10:00:00.000Z",
            },
          ],
        }),
        title: "Approve release checklist · Mira +1 · Studio / release-ops",
        aria: "Mira +1, Approve release checklist, Waiting on you, Studio / release-ops",
        snippets: ["Waiting on you", "Studio / release-ops"],
        avatars: 1,
        botAvatars: 2,
        fallbackGlyph: false,
        fallbackStatus: true,
      },
      {
        task: makeTask({
          id: "r4_blk_blank",
          status: "blocked",
          title: "Verify staging webhook secret",
          latestNote: null,
          channelName: "ops-alerts",
          serverName: "Studio",
          blockedBy: [{ id: "u_ws", name: "   " }],
          participants: [],
        }),
        title: "Verify staging webhook secret · Studio / ops-alerts",
        aria: "Verify staging webhook secret, Blocked, Studio / ops-alerts",
        snippets: ["Blocked", "Studio / ops-alerts"],
        avatars: 0,
        botAvatars: 0,
        fallbackGlyph: true,
        fallbackStatus: true,
      },
      {
        task: makeTask({
          id: "r4_run_note",
          status: "running",
          title: "Refresh cache headers",
          latestNote: "Benchmarking **edge** latency",
          channelName: "media-perf",
          serverName: "Studio",
        }),
        title: "Refresh cache headers · Alex · Studio / media-perf · Benchmarking edge latency",
        aria: "Alex, Refresh cache headers, Running, Benchmarking edge latency, Studio / media-perf",
        snippets: ["Benchmarking edge latency", "Studio / media-perf"],
        avatars: 1,
        botAvatars: 1,
        fallbackGlyph: false,
        fallbackStatus: false,
      },
    ]

    const view = render(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview
          tasks={[...fallbackCases.map((c) => c.task), mixedRowTask]}
          onSelectTask={vi.fn()}
        />
      </CurrentUserProvider>,
    )

    for (const c of fallbackCases) {
      const targetTab = c.task.blockedBy?.some((b) => b.id === "owner_1") ? "needs_you" : "active"
      fireEvent.click(view.getByTestId(`overview-tab-${targetTab}`))
      const row = view.getByTestId(`overview-task-row-${c.task.id}`)
      expect(row.getAttribute("title")).toBe(c.title)
      expect(row.getAttribute("aria-label")).toBe(c.aria)
      for (const snippet of c.snippets) {
        expect(row.textContent).toContain(snippet)
      }
      expect(row.querySelector('[data-slot="overview-task-waiting-on"]')).toBeNull()
      const statusFallback = row.querySelector(
        '[data-fallback="true"]:not([data-slot="overview-task-avatar"])',
      )
      expect(Boolean(statusFallback)).toBe(c.fallbackStatus)
      const av = row.querySelector('[data-slot="overview-task-avatar"]')!
      expect(av.querySelectorAll('[data-slot="avatar"]')).toHaveLength(c.avatars)
      expect(Boolean(av.querySelector('[data-task-status-glyph="blocked"]'))).toBe(c.fallbackGlyph)
      const botsSlot = row.querySelector('[data-slot="overview-task-bots"]')
      expect(botsSlot ? botsSlot.querySelectorAll('[data-slot="avatar"]').length : 0).toBe(c.botAvatars)
    }

    const mixedRow = view.getByTestId("overview-task-row-r4_mixed_blk")
    const mixedWaiting = mixedRow.querySelector('[data-slot="overview-task-waiting-on"]')!
    expect(mixedWaiting.textContent).toContain("Waiting on")
    expect(mixedWaiting.textContent).toContain("Gus")
    expect(mixedWaiting.textContent).not.toContain("+1")
    expect(mixedWaiting.getAttribute("title")).toBe("Waiting on Gus")
    expect(mixedWaiting.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1)
    view.unmount()
  })

  it(
    "renders v4 Task card: sender avatar, compact time, channel kicker, progress + actors, and 3+ bot overflow",
    () => {
    const recentIso = new Date(Date.now() - 3 * 60_000).toISOString()
    const multiBotTask = makeTask({
      id: "v4_multi_bot",
      title: "Audit online presence sync across parallel tracks",
      author: { id: "u_gus", name: "Gus", avatar: "/landing/people/lin.webp" },
      status: "blocked",
      latestNote: "Release notes drafted; waiting on signing check",
      blockedBy: [
        { id: "owner_1", name: "Gus" },
        { id: "u_jordan", name: "Jordan", avatar: "avatar:beam:Jordan" },
      ],
      channelName: "release-ops",
      serverName: "Alook",
      updatedAt: recentIso,
      participants: [
        {
          botId: "b1",
          botName: "Claudette",
          botAvatar: "avatar:beam:Claudette",
          status: "blocked",
          latestNote: "Release notes drafted; waiting on signing check",
          updatedAt: recentIso,
          createdAt: recentIso,
        },
        {
          botId: "b2",
          botName: "Maia",
          botAvatar: "avatar:beam:Maia",
          status: "running",
          latestNote: null,
          updatedAt: recentIso,
          createdAt: recentIso,
        },
        {
          botId: "b3",
          botName: "Evan",
          botAvatar: "avatar:beam:Evan",
          status: "running",
          latestNote: null,
          updatedAt: recentIso,
          createdAt: recentIso,
        },
        {
          botId: "b4",
          botName: "Elwira",
          botAvatar: "avatar:beam:Elwira",
          status: "running",
          latestNote: null,
          updatedAt: recentIso,
          createdAt: recentIso,
        },
      ],
    })
    const holdWithNote = makeTask({
      id: "v4_hold_note",
      title: "Rewrite enterprise invoice PDF export",
      author: { id: "u_nina", name: "Nina" },
      status: "hold",
      latestNote: "Drafted VAT pagination spec",
      holdBy: [{ id: "u_gus", name: "Gus" }],
      channelName: "billing",
      serverName: "Alook",
      updatedAt: recentIso,
    })
    const legacyNoAuthor = makeTask({
      id: "v4_legacy_no_author",
      title: "Legacy cached task without author field",
      status: "running",
      latestNote: "Checking metrics",
      channelName: "ops-alerts",
      serverName: "Alook",
      updatedAt: recentIso,
    })

    const view = render(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview
          tasks={[multiBotTask, legacyNoAuthor, holdWithNote]}
          onSelectTask={vi.fn()}
        />
      </CurrentUserProvider>,
    )

    const multiRow = view.getByTestId("overview-task-row-v4_multi_bot")
    // Leading 32px avatar renders the sender cleanly with no corner badge
    const senderSlot = multiRow.querySelector('[data-slot="overview-task-avatar"]')!
    expect(senderSlot.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1)
    expect(senderSlot.querySelector("img")?.getAttribute("src")).toBe("/landing/people/lin.webp")

    // Channel kicker sits before title in DOM order; compact time strips NBSP "ago"
    const locEl = multiRow.querySelector('[data-slot="overview-task-location"]')!
    const titleEl = multiRow.querySelector('[data-slot="overview-task-title"]')!
    expect(
      locEl.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(locEl.textContent).toBe("Alook / release-ops")
    const timeEl = multiRow.querySelector("time")!
    expect(timeEl.textContent).toBe("3m")
    expect(timeEl.textContent).not.toContain("ago")

    // Progress note stays visible even when "Also waiting on" is also rendered in Line 4
    const progressEl = multiRow.querySelector('[data-slot="overview-task-progress"]')!
    expect(progressEl.textContent).toContain("Release notes drafted; waiting on signing check")
    const waitingEl = multiRow.querySelector('[data-slot="overview-task-waiting-on"]')!
    expect(waitingEl.textContent).toContain("Also waiting on")
    expect(waitingEl.textContent).toContain("Jordan")

    // Participating bots cluster sits right after channel in kicker (before title) with max 3 avatars + "+1" overflow
    const botsEl = multiRow.querySelector('[data-slot="overview-task-bots"]')!
    expect(
      locEl.compareDocumentPosition(botsEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      botsEl.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(botsEl.querySelectorAll('[data-slot="avatar"]')).toHaveLength(3)
    expect(multiRow.querySelector('[data-slot="overview-task-bots-extra"]')?.textContent).toBe("+1")
    expect(botsEl.getAttribute("title")).toBe("Claudette, Maia, Evan, Elwira")

    // Accessible aria-label and tooltip include sender, note, waiting actor, bots, and channel
    expect(multiRow.getAttribute("aria-label")).toContain("Gus")
    expect(multiRow.getAttribute("aria-label")).toContain("Release notes drafted; waiting on signing check")
    expect(multiRow.getAttribute("aria-label")).toContain("Also waiting on Jordan")
    expect(multiRow.getAttribute("title")).toContain("Gus")
    expect(multiRow.getAttribute("title")).toContain("Claudette +3")

    // Switch to Active: legacy item falls back to primaryBot avatar and omits bottom actors footer
    fireEvent.click(view.getByTestId("overview-tab-active"))
    const legacyRow = view.getByTestId("overview-task-row-v4_legacy_no_author")
    const legacyAvatar = legacyRow.querySelector('[data-slot="overview-task-avatar"]')!
    expect(legacyAvatar.getAttribute("data-fallback")).toBeNull()
    expect(legacyAvatar.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1)
    expect(legacyRow.querySelector('[data-slot="overview-task-actors"]')).toBeNull()

    // Switch to On hold and verify simultaneous progress note + Held by + sender fallback initial
    fireEvent.click(view.getByTestId("overview-tab-hold"))
    const holdRow = view.getByTestId("overview-task-row-v4_hold_note")
    expect(holdRow.querySelector('[data-slot="overview-task-progress"]')?.textContent).toContain(
      "Drafted VAT pagination spec",
    )
    expect(holdRow.querySelector('[data-slot="overview-task-held-by"]')?.textContent).toContain("Held by")
    expect(holdRow.querySelector('[data-slot="overview-task-held-by"]')?.textContent).toContain("Gus")
    const holdAvatarSlot = holdRow.querySelector('[data-slot="overview-task-avatar"]')!
    expect(holdAvatarSlot.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1)
    expect(holdAvatarSlot.querySelector("svg")).not.toBeNull()
    view.unmount()
  })

  it(
    "renders @handle#NNNN and channel refs via MessageBody in TaskDetailView mark notes safely",
    () => {
      const onOpenProfile = vi.fn()
      const noteWithHandleAndRef =
        "Waiting on @Maya#1001 to review /Studio#1001/design-review#41 before merge"
      const task = makeTask({
        id: "detail_ref_task",
        title: "Fix mark note rich rendering",
        status: "blocked",
        latestNote: noteWithHandleAndRef,
        blockedBy: [{ id: "u_maya", name: "Maya" }],
      })
      const events: BotTaskEvent[] = [
        {
          id: "ev_rich_1",
          botId: "b1",
          botName: "Mira",
          botAvatar: "avatar:beam:Mira",
          kind: "blocked",
          note: noteWithHandleAndRef,
          blockedBy: [{ id: "u_maya", name: "Maya" }],
          createdAt: "2026-12-24T10:05:00.000Z",
        },
        {
          id: "ev_plain_1",
          botId: "b1",
          botName: "Mira",
          botAvatar: "avatar:beam:Mira",
          kind: "progress",
          note: "Simple plain progress update",
          createdAt: "2026-12-24T10:02:00.000Z",
        },
      ]

      const { registry, wrapper } = createTaskEnv()
      registry.collections.servers.utils.writeInsert({
        id: "srv_studio",
        name: "Studio",
        icon: null,
        description: "",
        ownerId: "owner_1",
        discriminator: "1001",
        official: false,
        isOwner: true,
        position: 0,
      } as never)
      registry.collections.channels.utils.writeInsert({
        id: "ch_design",
        serverId: "srv_studio",
        name: "design-review",
        type: "text",
        topic: "",
        position: 0,
        parentChannelId: null,
        parentMessageId: null,
        categoryId: null,
        creatorId: "owner_1",
        createdAt: "2026-12-24T09:00:00.000Z",
        lastMessageAt: "2026-12-24T10:00:00.000Z",
        messageCount: 41,
        archived: false,
        muted: false,
        tags: [],
        pending: false,
      } as never)

      const detail = render(
        <TaskDetailView
          task={task}
          events={events}
          canReply={false}
          onOpenProfile={onOpenProfile}
        />,
        { wrapper },
      )

      const richEvent = detail.getByTestId("task-event-ev_rich_1")
      const noteBox = richEvent.querySelector('[data-slot="task-event-note"]')!
      expect(noteBox).not.toBeNull()

      const mentionPill = noteBox.querySelector<HTMLElement>('[data-slot="mention-pill"]')!
      expect(mentionPill).not.toBeNull()
      expect(mentionPill.textContent).toBe("@Maya")
      expect(mentionPill.getAttribute("data-canonical-text")).toBe("@Maya#1001")
      fireEvent.click(mentionPill)
      expect(onOpenProfile).toHaveBeenCalledWith("Maya", expect.anything(), "1001", undefined, "srv1")

      const refPill = noteBox.querySelector<HTMLElement>(
        '[data-canonical-text="/Studio#1001/design-review#41"]',
      )!
      expect(refPill).not.toBeNull()
      expect(refPill.textContent).toContain("design-review")
      expect(refPill.textContent).toContain("#41")

      // Plain-text mark notes use MessageBody plain mode with compact text-sm styling
      const plainNoteBody = detail
        .getByTestId("task-event-ev_plain_1")
        .querySelector("[data-community-message-body]")!
      expect(plainNoteBody.getAttribute("data-message-body-mode")).toBe("plain")
      expect(plainNoteBody.className).toContain("text-sm")
      expect(plainNoteBody.className).not.toContain("text-base")
      detail.unmount()

      // Registry uiHandlers.openProfile fallback works when onOpenProfile prop is omitted
      const registryOpenProfile = vi.fn()
      registry.runtime.ui.setState((prev) => ({
        ...prev,
        uiHandlers: { ...prev.uiHandlers, openProfile: registryOpenProfile },
      }))
      const detailViaRegistry = render(
        <TaskDetailView task={task} events={events} canReply={false} />,
        { wrapper },
      )
      const regMention = detailViaRegistry
        .getByTestId("task-event-ev_rich_1")
        .querySelector<HTMLElement>('[data-slot="mention-pill"]')!
      fireEvent.click(regMention)
      expect(registryOpenProfile).toHaveBeenCalledWith("Maya", expect.anything(), "1001", undefined, "srv1")
      detailViaRegistry.unmount()

      // R7 B-P1-3: DM / Group DM task (serverId: null) and cross-server task (serverId: "srv_task")
      // always pass task.serverId ?? null even when background currentServerId is another server ("srv_bg").
      registry.runtime.ui.actions.setCurrentServerId("srv_bg")
      for (const scopeCase of [
        { serverId: null as string | null, expectedScope: null as string | null },
        { serverId: "srv_task", expectedScope: "srv_task" },
      ]) {
        const scopedPropSpy = vi.fn()
        const scopedRegSpy = vi.fn()
        registry.runtime.ui.setState((prev) => ({
          ...prev,
          uiHandlers: { ...prev.uiHandlers, openProfile: scopedRegSpy },
        }))
        const scopedTask = makeTask({
          id: `scope_${scopeCase.serverId ?? "dm"}`,
          serverId: scopeCase.serverId,
          channelType: scopeCase.serverId ? "text" : "group_dm",
          title: "Scoped task",
          status: "blocked",
          latestNote: noteWithHandleAndRef,
        })
        const propView = render(
          <TaskDetailView task={scopedTask} events={events} canReply={false} onOpenProfile={scopedPropSpy} />,
          { wrapper },
        )
        fireEvent.click(
          propView.getByTestId("task-event-ev_rich_1").querySelector<HTMLElement>('[data-slot="mention-pill"]')!,
        )
        expect(scopedPropSpy).toHaveBeenCalledWith(
          "Maya", expect.anything(), "1001", undefined, scopeCase.expectedScope,
        )
        propView.unmount()

        const regView = render(
          <TaskDetailView task={scopedTask} events={events} canReply={false} />,
          { wrapper },
        )
        fireEvent.click(
          regView.getByTestId("task-event-ev_rich_1").querySelector<HTMLElement>('[data-slot="mention-pill"]')!,
        )
        expect(scopedRegSpy).toHaveBeenCalledWith(
          "Maya", expect.anything(), "1001", undefined, scopeCase.expectedScope,
        )
        regView.unmount()

        // useUiHandlers().openProfile also forwards the 5th scopeServerId argument intact.
        scopedRegSpy.mockClear()
        function UiHandlerProbe() {
          const handlers = useUiHandlers()
          return (
            <button
              type="button"
              onClick={(e) => handlers.openProfile("Maya", e, "1001", "u_maya", scopeCase.expectedScope)}
            >
              probe
            </button>
          )
        }
        const probeView = render(<UiHandlerProbe />, { wrapper })
        fireEvent.click(probeView.getByText("probe"))
        expect(scopedRegSpy).toHaveBeenCalledWith(
          "Maya", expect.anything(), "1001", "u_maya", scopeCase.expectedScope,
        )
        probeView.unmount()
      }

      // Overview row keeps non-interactive inline preview (never nests <button>/<a> inside row button)
      const overview = render(
        <BotTasksOverview tasks={[task]} onSelectTask={vi.fn()} />,
      )
      fireEvent.click(overview.getByTestId("overview-tab-active"))
      const row = overview.getByTestId("overview-task-row-detail_ref_task")
      expect(row.querySelectorAll("button, a")).toHaveLength(0)
      expect(row.querySelector('[data-slot="overview-task-progress"]')?.textContent).toContain("@Maya")
      overview.unmount()
    },
  )

  it("renders borderless Option B TaskDetailView header with zero font-mono timestamps and omits duplicate h2 when sourceMessage is visible at top", () => {
    const blockedTask = makeTask({
      id: "task-header-chunks",
      title: "Refine card spacing",
      status: "blocked",
      blockedBy: [{ id: "u1", name: "Alex", avatar: "A" }],
      participants: [
        {
          botId: "b1",
          botName: "Planner",
          status: "blocked",
          latestNote: "Waiting",
          createdAt: "2026-12-22T01:00:00.000Z",
          updatedAt: "2026-12-22T01:10:00.000Z",
        },
      ],
    })
    const sourceMsg = makeChatMsg("task-header-chunks", "Refine card spacing")

    // Without sourceMessage -> keeps h2 title for context, zero border-b, zero font-mono
    const view = render(<TaskDetailView task={blockedTask} reserveHeaderClose />)
    const header = view.container.querySelector('[data-slot="task-detail-header"]')!
    const source = header.querySelector('[data-slot="task-detail-source"]')!
    const execution = header.querySelector('[data-slot="task-detail-execution"]')!
    expect(header.className).not.toContain("border-b")
    expect(source).not.toBeNull()
    expect(execution).not.toBeNull()
    expect(source.compareDocumentPosition(execution) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(source.querySelector("h2")).toHaveTextContent("Refine card spacing")
    expect(source.textContent).toContain("design-review")
    expect(source.textContent).toContain("Blocked")
    expect(source.querySelector(".pr-9")).not.toBeNull()

    const headerTime = execution.querySelector("time")!
    expect(headerTime.className).not.toContain("font-mono")
    expect(headerTime.className).toContain("tabular-nums")
    expect(execution.querySelector('[data-slot="task-detail-waiting-on"]')).not.toBeNull()
    expect(execution.querySelector('[data-slot="task-detail-participants"]')).toHaveTextContent("Planner")
    expect(source.querySelector('[data-slot="task-detail-participants"]')).toBeNull()

    // With sourceMessage visible at top (!hasMoreOlder) -> omits duplicate h2 title
    view.rerender(<TaskDetailView task={blockedTask} sourceMessage={sourceMsg} hasMoreOlder={false} />)
    expect(view.container.querySelector('[data-slot="task-detail-header"] h2')).toBeNull()

    // With hasMoreOlder=true (sourceMessage not at top yet) -> preserves h2 title
    view.rerender(<TaskDetailView task={blockedTask} sourceMessage={sourceMsg} hasMoreOlder />)
    expect(view.container.querySelector('[data-slot="task-detail-header"] h2')).toHaveTextContent("Refine card spacing")

    // Hold task with zero participants omits participant container cleanly and keeps Held by + time
    const heldNoParticipants = makeTask({
      id: "task-header-hold",
      title: "Paused release",
      status: "hold",
      holdBy: [{ id: "u2", name: "Sam", avatar: "S" }],
      participants: [],
    })
    view.rerender(<TaskDetailView task={heldNoParticipants} />)
    const updatedExecution = view.container.querySelector('[data-slot="task-detail-execution"]')!
    expect(updatedExecution.querySelector('[data-slot="task-detail-held-by"]')).not.toBeNull()
    expect(updatedExecution.querySelector('[data-slot="task-detail-participants"]')).toBeNull()
    view.unmount()
  })

  it("virtualizes long TaskDetailView timelines, resets on task switch, and handles bottom anchor", () => {
    const { wrapper } = createTaskEnv()
    const onJump = vi.fn()
    const sourceMsg = {
      id: "m_source",
      channelId: "ch1",
      type: "chat" as const,
      seq: 1,
      authorId: "u1",
      authorName: "Gus",
      content: "Original task prompt",
      createdAt: "2026-12-22T00:00:00.000Z",
    }
    const replies = Array.from({ length: 120 }, (_, i) => ({
      id: `r_${i}`,
      channelId: "ch1",
      type: "chat" as const,
      seq: i + 2,
      authorId: i % 2 === 0 ? "b1" : "u1",
      authorName: i % 2 === 0 ? "Alli" : "Gus",
      content: `Update message #${i}`,
      ...(i === 119 ? { replyTo: { id: "m_source", authorName: "Gus", text: "Original task prompt" } } : {}),
      ...(i === 118 ? { attachments: [{ kind: "image" as const, name: "pic.png", url: "/pic.png" }] } : {}),
      createdAt: new Date(Date.UTC(2026, 11, 22, 0, 1 + i)).toISOString(),
    }))
    const events: BotTaskEvent[] = Array.from({ length: 80 }, (_, i) => ({
      id: `ev_${i}`,
      botId: "b1",
      botName: "Alli",
      kind: "progress",
      note: i % 2 === 0 ? `Step ${i}` : null,
      createdAt: new Date(Date.UTC(2026, 11, 22, 0, 1 + i, 30)).toISOString(),
    }))

    // Render TaskDetailSheet starting on short task A, then switch to long 120-reply task B.
    const shortTask = MULTI_BOT_TASKS[1]!
    const longTask = MULTI_BOT_TASKS[0]!
    const shortReply = { ...sourceMsg, id: "short_r_1", seq: 2, content: "Short task reply" }
    const sheetView = render(
      <TaskDetailSheet
        open
        messageId={shortTask.messageId}
        onOpenChange={vi.fn()}
        previewData={{
          task: shortTask,
          sourceMessage: { ...sourceMsg, id: shortTask.messageId, content: "Short task root" },
          replies: [shortReply],
          events: [],
          canReply: false,
        }}
      />,
      { wrapper },
    )
    expect(sheetView.baseElement.querySelector('[data-task-message-id="short_r_1"]')).not.toBeNull()

    sheetView.rerender(
      <TaskDetailSheet
        open
        messageId={longTask.messageId}
        onOpenChange={vi.fn()}
        previewData={{
          task: longTask,
          sourceMessage: sourceMsg,
          replies,
          events,
          canReply: false,
        }}
      />,
    )
    const sheetList = sheetView.baseElement.querySelector('[data-slot="task-timeline-list"]')!
    expect(sheetList.querySelectorAll("[data-index]").length).toBeLessThan(35)
    // Switching from short task A to long task B mounts fresh virtualizer anchored at the newest item.
    expect(sheetView.baseElement.querySelector('[data-task-message-id="r_119"]')).not.toBeNull()
    expect(sheetView.baseElement.querySelector('[data-task-message-id="m_source"]')).toBeNull()
    sheetView.unmount()

    const view = render(
      <TaskDetailView
        task={longTask}
        sourceMessage={sourceMsg}
        replies={replies}
        events={events}
        onJumpToMessage={onJump}
      />,
      { wrapper },
    )
    const list = view.container.querySelector('[data-slot="task-timeline-list"]')
    expect(list).not.toBeNull()
    const renderedRows = list!.querySelectorAll("[data-index]")
    expect(renderedRows.length).toBeGreaterThan(0)
    expect(renderedRows.length).toBeLessThan(35)
    expect(view.container.querySelector('[data-task-message-id="r_119"]')).not.toBeNull()
    expect(view.container.querySelector('[data-task-message-id="m_source"]')).toBeNull()

    // Image load inside timeline viewport re-anchors to bottom when near bottom.
    const img = view.container.querySelector("img")
    if (img) fireEvent.load(img)

    // Clicking reply preview for off-window m_source scrolls via virtualizer, not onJumpToMessage.
    const replyPreviewBtn = view.getByText("Original task prompt", { selector: "span" }).closest("button")!
    fireEvent.click(replyPreviewBtn)
    expect(onJump).not.toHaveBeenCalled()
    view.unmount()
  })

  it("emits tasks_overview.open telemetry on open and cancels if dismissed or unmounted before paint", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    const view = render(
      <TasksRailTriggerView tasks={[MULTI_BOT_TASKS[0]!]} onSelectTask={vi.fn()} />,
    )
    try {
      const trigger = view.getByTestId("community-server-rail-tasks")
      fireEvent.click(trigger)
      await waitFor(() => expect(view.getByTestId("bot-tasks-overview")).toBeTruthy())
      await new Promise((resolve) => setTimeout(resolve, 30))
      flushAnalyticsEvents()
      const events = (
        await Promise.all(
          sendBeacon.mock.calls.map(async ([, body]) => {
            const parsed = JSON.parse(await (body as Blob).text()) as {
              events: Array<Record<string, unknown>>
            }
            return parsed.events
          }),
        )
      ).flat()
      expect(events).toContainEqual(expect.objectContaining({
        kind: "operation",
        name: "tasks_overview.open",
        surface: "tasks_card",
        outcome: "ok",
      }))
      const openEvent = events.find((e) => e.name === "tasks_overview.open")
      expect(["cold", "warm"]).toContain(openEvent?.target)

      // Dismissing via popoverSuppressed before paint cancels the in-flight timer cleanly.
      sendBeacon.mockClear()
      fireEvent.click(trigger)
      view.rerender(
        <TasksRailTriggerView tasks={[MULTI_BOT_TASKS[0]!]} onSelectTask={vi.fn()} popoverSuppressed />,
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      flushAnalyticsEvents()
      const suppressedEvents = (
        await Promise.all(
          sendBeacon.mock.calls.map(async ([, body]) => {
            const parsed = JSON.parse(await (body as Blob).text()) as {
              events: Array<Record<string, unknown>>
            }
            return parsed.events
          }),
        )
      ).flat().filter((e) => e.name === "tasks_overview.open")
      expect(suppressedEvents).toEqual([])
    } finally {
      view.unmount()
      resetAnalyticsFoundationForTests()
    }
  })

  it("starts tasks_overview.open synchronously on desktop hover without duplicating when clicked to pin", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    const view = render(
      <TasksRailTriggerView tasks={[MULTI_BOT_TASKS[0]!]} onSelectTask={vi.fn()} />,
    )
    try {
      const trigger = view.getByTestId("community-server-rail-tasks")
      fireEvent.pointerEnter(trigger, { pointerType: "mouse" })
      await waitFor(() => expect(view.getByTestId("bot-tasks-overview")).toBeTruthy())
      await new Promise((resolve) => setTimeout(resolve, 30))
      flushAnalyticsEvents()
      const hoverEvents = (await readBeaconEvents(sendBeacon)).filter((e) => e.name === "tasks_overview.open")
      expect(hoverEvents).toHaveLength(1)
      expect(hoverEvents[0]).toMatchObject({
        kind: "operation",
        name: "tasks_overview.open",
        surface: "tasks_card",
        outcome: "ok",
      })

      // Clicking to pin an already-hovered popover must not emit a duplicate open event.
      sendBeacon.mockClear()
      fireEvent.click(trigger)
      await new Promise((resolve) => setTimeout(resolve, 30))
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      resetAnalyticsFoundationForTests()
    }
  })

  it("auto-focuses TaskDetailView composer, inherits activity context, and shows read-only notice", async () => {
    const onAcceptSend = vi.fn(() => true)
    const paneItem = { active: true, close: vi.fn(), guard: vi.fn(() => () => {}) }
    const task = makeTask({
      id: "m_focus",
      channelId: "ch_general",
      channelName: "general",
      channelType: "text",
      serverId: "s1",
      messageSeq: 4,
    })
    const sourceMessage = {
      id: "m_focus",
      channelId: "ch_general",
      type: "chat" as const,
      seq: 4,
      authorId: "u1",
      authorName: "Gus",
      content: "Check caret focus in desktop sidepanel",
      createdAt: "2026-12-29T01:00:00.000Z",
    }

    const view = render(
      <ConversationActivityContext value={true}>
        <DesktopPaneItemContext value={paneItem}>
          <TaskDetailView
            task={task}
            sourceMessage={sourceMessage}
            replies={[]}
            events={[]}
            canReply
            replyChannelId="ch_general"
            onAcceptSend={onAcceptSend}
          />
        </DesktopPaneItemContext>
      </ConversationActivityContext>,
    )

    // 1. Auto-focuses and preserves focus on send inside DesktopPaneItemContext
    const composerEl = view.getByTestId("mock-composer")
    expect(composerEl).toHaveAttribute("data-auto-focus", "true")
    expect(composerEl).toHaveAttribute("data-preserve-focus-on-send", "true")
    expect(composerEl).toHaveAttribute("data-conversation-active", "true")

    // 2. Switching sidepanel tab to inactive propagates ConversationActivityContext=false (not hardcoded true)
    view.rerender(
      <ConversationActivityContext value={false}>
        <DesktopPaneItemContext value={{ ...paneItem, active: false }}>
          <TaskDetailView
            task={task}
            sourceMessage={sourceMessage}
            replies={[]}
            events={[]}
            canReply
            replyChannelId="ch_general"
            onAcceptSend={onAcceptSend}
          />
        </DesktopPaneItemContext>
      </ConversationActivityContext>,
    )
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-conversation-active", "false")

    // 3. Switching back to active restores ConversationActivityContext=true with autoFocus enabled
    view.rerender(
      <ConversationActivityContext value={true}>
        <DesktopPaneItemContext value={paneItem}>
          <TaskDetailView
            task={task}
            sourceMessage={sourceMessage}
            replies={[]}
            events={[]}
            canReply
            replyChannelId="ch_general"
            onAcceptSend={onAcceptSend}
          />
        </DesktopPaneItemContext>
      </ConversationActivityContext>,
    )
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-conversation-active", "true")
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-auto-focus", "true")

    // 4. When canReply is false and resolved, shows a quiet borderless notice; omits it while loading
    view.rerender(
      <TaskDetailView
        task={task}
        sourceMessage={sourceMessage}
        replies={[]}
        events={[]}
        canReply={false}
        replyStatusResolved={false}
        onAcceptSend={onAcceptSend}
      />,
    )
    expect(view.container.querySelector('[data-slot="task-detail-reply-disabled"]')).toBeNull()

    view.rerender(
      <TaskDetailView
        task={task}
        sourceMessage={sourceMessage}
        replies={[]}
        events={[]}
        canReply={false}
        replyStatusResolved
        onAcceptSend={onAcceptSend}
      />,
    )
    const disabledNotice = view.container.querySelector<HTMLElement>('[data-slot="task-detail-reply-disabled"]')
    expect(disabledNotice).not.toBeNull()
    expect(disabledNotice?.textContent).toBe("You can't reply in this conversation.")
    expect(disabledNotice?.className).not.toMatch(/border-t|border-b|divide-y/)
    view.unmount()
  })

  it("locks Task Card fixed height, pure centered TabsList size='sm', canonical dot-grid EmptyState, and zero Needs-you tint or dividers", () => {
    const needsYou = makeTask({
      id: "fh_you",
      status: "blocked",
      blockedBy: [{ id: "owner_1", name: "Owner" }],
      latestNote: "Need quick visual check",
    })
    const active = makeTask({ id: "fh_active", status: "running", latestNote: "Building bundle" })
    const view = render(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview tasks={[needsYou, active]} onSelectTask={vi.fn()} />
      </CurrentUserProvider>,
    )

    const root = view.getByTestId("bot-tasks-overview")
    expect(root.className).toContain(taskStyles.overviewFixedHeight)
    expect(root.className.split(/\s+/)).not.toContain("flex-1")
    expect(root.querySelectorAll('hr, [data-slot="separator"]')).toHaveLength(0)

    const tabsList = view.getByTestId("overview-status-tabs")
    expect(tabsList.getAttribute("data-size")).toBe("sm")
    expect(tabsList.closest('[data-slot="tabs-list-scroll"]')).not.toBeNull()
    expect(tabsList.className).not.toMatch(/overviewSwitchList|h-11|h-8/)
    const triggers = [...tabsList.querySelectorAll<HTMLElement>('[role="tab"]')]
    expect(triggers).toHaveLength(3)
    for (const trigger of triggers) {
      expect(trigger.className).toContain("alook-tab-touch")
      expect(trigger.className).not.toMatch(/overviewSwitchTrigger/)
    }

    // Empty tab reuses canonical compact dot-grid EmptyState
    fireEvent.click(view.getByTestId("overview-tab-hold"))
    const tabEmpty = root.querySelector<HTMLElement>('[data-slot="bot-tasks-overview-tab-empty"]')
    const emptyState = tabEmpty?.querySelector<HTMLElement>('[data-slot="empty-state"][data-compact]')
    expect(emptyState).not.toBeNull()
    expect(emptyState?.querySelector('[data-slot="empty-state-icon"]')).not.toBeNull()
    expect(emptyState?.textContent).toContain("No tasks on hold.")

    // Overall empty overview also reuses canonical compact EmptyState inside the fixed-height root
    view.rerender(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview tasks={[]} onSelectTask={vi.fn()} />
      </CurrentUserProvider>,
    )
    const allEmpty = view.getByTestId("bot-tasks-overview").querySelector<HTMLElement>(
      '[data-slot="bot-tasks-overview-empty"] [data-slot="empty-state"][data-compact]',
    )
    expect(allEmpty).not.toBeNull()
    expect(allEmpty?.querySelector('[data-slot="empty-state-icon"]')).not.toBeNull()
    view.unmount()

    // CSS module contract: fixed height, centered tabs wrap, zero stretched overrides or Needs-you focal bg
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), "message-task-pill.module.css")
    const css = readFileSync(cssPath, "utf8")
    expect(css).toContain(".overviewFixedHeight")
    expect(css).toContain("min(26rem, calc(100dvh - 11rem))")
    expect(css).toContain("min(27.5rem, calc(100dvh - 10rem))")
    expect(css).toMatch(/\.overviewSwitchWrap\s*\{[^}]*justify-content:\s*center/)
    expect(css).not.toContain(".overviewSwitchList")
    expect(css).not.toContain(".overviewSwitchTrigger")
    expect(css).not.toContain("--tb-focal-bg")
    expect(css).not.toContain("--tb-focal-hover-bg")
    expect(css).not.toContain("--tb-focal-avatar-ring")
    expect(css).not.toMatch(/\.overviewRow\[data-blocked-by-you="true"\]\s*\{/)
  })

  it("baseline-aligns switch tab counts with labels while keeping the urgent dot centered on the trigger", () => {
    const needsYou = makeTask({
      id: "align_you",
      status: "blocked",
      blockedBy: [{ id: "owner_1", name: "Owner" }],
      latestNote: "Waiting on visual check",
    })
    const active = makeTask({ id: "align_active", status: "running", latestNote: "Building bundle" })
    const hold = makeTask({
      id: "align_hold",
      status: "hold",
      holdBy: [{ id: "owner_1", name: "Owner" }],
      latestNote: "Paused until next sprint",
    })
    const view = render(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview tasks={[needsYou, active, hold]} onSelectTask={vi.fn()} />
      </CurrentUserProvider>,
    )

    const needsTab = view.getByTestId("overview-tab-needs_you")
    const urgentDot = needsTab.querySelector<HTMLElement>(`.${taskStyles.overviewSwitchDot}`)
    expect(urgentDot).not.toBeNull()
    expect(urgentDot?.parentElement).toBe(needsTab)

    for (const tabId of ["overview-tab-needs_you", "overview-tab-active", "overview-tab-hold"]) {
      const trigger = view.getByTestId(tabId)
      const labelGroup = trigger.querySelector<HTMLElement>('[data-slot="overview-switch-label"]')
      expect(labelGroup).not.toBeNull()
      expect(labelGroup?.parentElement).toBe(trigger)
      expect(labelGroup?.className).toContain("inline-flex")
      expect(labelGroup?.className).toContain("items-baseline")
      expect(labelGroup?.className).toContain("gap-1")
      const children = [...(labelGroup?.children ?? [])] as HTMLElement[]
      expect(children).toHaveLength(2)
      expect(children[1]?.className).toContain(taskStyles.overviewSwitchCount)
      expect(labelGroup?.querySelector(`.${taskStyles.overviewSwitchDot}`)).toBeNull()
    }

    // Zero-urgent state omits the dot and marks Needs you count as zero inside the baseline group
    view.rerender(
      <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
        <BotTasksOverview tasks={[active, hold]} onSelectTask={vi.fn()} />
      </CurrentUserProvider>,
    )
    const zeroNeedsTab = view.getByTestId("overview-tab-needs_you")
    expect(zeroNeedsTab.querySelector(`.${taskStyles.overviewSwitchDot}`)).toBeNull()
    const zeroCount = zeroNeedsTab.querySelector<HTMLElement>(
      `[data-slot="overview-switch-label"] > .${taskStyles.overviewSwitchCount}`,
    )
    expect(zeroCount).not.toBeNull()
    expect(zeroCount?.textContent).toBe("0")
    expect(zeroCount?.className).toContain(taskStyles.overviewSwitchCountZero)
    expect(zeroCount?.className).not.toContain(taskStyles.overviewSwitchCountUrgent)
    view.unmount()

    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), "message-task-pill.module.css")
    const css = readFileSync(cssPath, "utf8")
    expect(css).not.toContain(".overviewSwitchLabel")
    const countBlock = css.match(/\.overviewSwitchCount\s*\{([^}]*)\}/)?.[1] ?? ""
    expect(countBlock).toMatch(/font-size:\s*0\.6875rem/)
    expect(countBlock).toMatch(/font-variant-numeric:\s*tabular-nums/)
    expect(countBlock).not.toMatch(/line-height\s*:/)
    expect(countBlock).not.toMatch(/font-family\s*:/)
  })

  it("emits task_detail.load spans across black-box LazyTaskDetailSheet warm, keyboard, retry, abort, and error paths", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { LazyTaskDetailSheet } = await import("./lazy-task-detail-sheet")
    const { startTaskDetailOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    const analytics = captureAnalyticsBeaconEvents()

    const flushDoubleRaf = () =>
      act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })

    try {
      const task1 = makeTask({ id: "msg_span_1", title: "Span breakdown check" })
      apiFetchMock.mockResolvedValueOnce({
        task: task1,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const registry = createCommunityDbRegistry(queryClient, "owner_1")
      registerCommunityDbRegistry(registry)

      const view = render(
        <QueryClientProvider client={queryClient}>
          <CommunityDbProvider registry={registry}>
            <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
              <LazyTaskDetailSheet />
            </CurrentUserProvider>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )

      // 1. Cold initial open via pointerdown + store action through black-box LazyTaskDetailSheet
      startTaskDetailOpen("msg_span_1", { surface: "tasks_card", pointerDown: true })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_span_1") })
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_span_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const coldEvents = await analytics.flushAndRead()
      expect(coldEvents.some((e) => (
        e.name === "task_detail.load" && e.surface === "tasks_card" && e.outcome === "ok"
      ))).toBe(true)
      expect(coldEvents.some((e) => e.name === "ui.span.fetch" && e.surface === "task_detail.load")).toBe(true)
      expect(coldEvents.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "task_detail.load")).toBe(true)
      expect(JSON.stringify(coldEvents)).not.toContain("msg_span_1")

      // 2. P1-1(a): Warm cached reopen through black-box LazyTaskDetailSheet is never dropped by parent effects
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
      apiFetchMock.mockResolvedValueOnce({
        task: task1,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_span_1") })
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_span_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const warmEvents = await analytics.flushAndRead()
      expect(warmEvents.some((e) => (
        e.name === "task_detail.load" && e.target === "warm" && e.outcome === "ok"
      ))).toBe(true)
      expect(warmEvents.some((e) => e.name === "ui.span.render" && e.surface === "task_detail.load")).toBe(true)
      expect(warmEvents.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "task_detail.load")).toBe(true)
      expect(warmEvents.some((e) => e.name === "ui.span.chunk" && e.surface === "task_detail.load")).toBe(false)
      expect(warmEvents.some((e) => e.name === "ui.span.fetch" && e.surface === "task_detail.load")).toBe(false)

      // 3. P1-4(a): Warm chunk + cold data emits fetch/render/paint_gpu with ZERO bogus ui.span.chunk
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
      const taskColdData = makeTask({ id: "msg_warm_chunk_1", title: "Warm chunk cold data" })
      apiFetchMock.mockResolvedValueOnce({
        task: taskColdData,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_warm_chunk_1") })
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_warm_chunk_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const warmChunkColdData = await analytics.flushAndRead()
      expect(warmChunkColdData.some((e) => (
        e.name === "task_detail.load" && e.target === "cold" && e.outcome === "ok"
      ))).toBe(true)
      expect(warmChunkColdData.some((e) => e.name === "ui.span.fetch" && e.surface === "task_detail.load")).toBe(true)
      expect(warmChunkColdData.some((e) => e.name === "ui.span.chunk" && e.surface === "task_detail.load")).toBe(false)

      // 4. P1-1(b): Keyboard/non-pointerdown click on overview row opens with tasks_card surface + spans
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
      const taskKb = makeTask({ id: "msg_kb_1", title: "Keyboard open task" })
      apiFetchMock.mockResolvedValueOnce({
        task: taskKb,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      const triggersView = render(
        <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
          <MessageTaskPill
            task={taskKb}
            onOpen={(t) => registry.runtime.ui.actions.setActiveTaskMessageId(t.messageId)}
          />
          <BotTasksOverview
            tasks={[taskKb]}
            onSelectTask={(t) => registry.runtime.ui.actions.setActiveTaskMessageId(t.messageId)}
          />
        </CurrentUserProvider>,
      )
      fireEvent.click(triggersView.getByTestId("overview-tab-active"))
      fireEvent.click(triggersView.getByTestId("overview-task-row-msg_kb_1"))
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_kb_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const kbEvents = await analytics.flushAndRead()
      expect(kbEvents.some((e) => (
        e.name === "task_detail.load" && e.surface === "tasks_card" && e.outcome === "ok"
      ))).toBe(true)
      expect(kbEvents.some((e) => e.name === "ui.span.render" && e.surface === "task_detail.load")).toBe(true)
      expect(kbEvents.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "task_detail.load")).toBe(true)
      fireEvent.pointerDown(triggersView.getByTestId("message-task-pill-msg_kb_1"))
      fireEvent.click(triggersView.getByTestId("message-task-pill-msg_kb_1"))
      triggersView.unmount()

      // 5. P1-2(a): Rapid Task A -> Task B switch — Task A abort never kills Task B's timer
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
      let rejectTaskA!: (err: unknown) => void
      const taskB = makeTask({ id: "msg_switch_b", title: "Task B" })
      apiFetchMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectTaskA = reject }))
      apiFetchMock.mockResolvedValueOnce({
        task: taskB,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_switch_a") })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_switch_b") })
      rejectTaskA(new DOMException("Aborted", "AbortError"))
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_switch_b")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const switchEvents = await analytics.flushAndRead()
      expect(switchEvents.some((e) => e.name === "task_detail.load" && e.outcome === "ok")).toBe(true)
      expect(switchEvents.some((e) => e.name === "task_detail.load" && e.outcome === "cancelled")).toBe(false)

      // 6. P1-2(c): Terminal 404 failure reports error outcome with http_404 code via TaskDetailSheet
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId(null) })
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("Not found"), { status: 404 }))
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_err_404") })
      await waitFor(() => {
        expect(view.getByText(/unavailable/i)).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const err404Events = await analytics.flushAndRead()
      expect(err404Events.some((e) => (
        e.name === "task_detail.load" && e.outcome === "error" && e.errorCode === "http_404"
      ))).toBe(true)
      view.unmount()

      // 7. P1-2(b): Retry=1 attempt-1 failure followed by attempt-2 success emits outcome: "ok" only
      const retryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } })
      const retryRegistry = createCommunityDbRegistry(retryClient, "owner_1")
      registerCommunityDbRegistry(retryRegistry)
      const taskRetry = makeTask({ id: "msg_retry_ok", title: "Retry ok" })
      apiFetchMock
        .mockRejectedValueOnce(Object.assign(new Error("Temporary 503"), { status: 503 }))
        .mockResolvedValueOnce({
          task: taskRetry,
          sourceMessage: null,
          events: [],
          replies: [],
          canReply: false,
        })
      const retryView = render(
        <QueryClientProvider client={retryClient}>
          <CommunityDbProvider registry={retryRegistry}>
            <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
              <LazyTaskDetailSheet />
            </CurrentUserProvider>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )
      act(() => { retryRegistry.runtime.ui.actions.setActiveTaskMessageId("msg_retry_ok") })
      await waitFor(() => {
        expect(retryView.getByTestId("task-detail-msg_retry_ok")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const retryEvents = await analytics.flushAndRead()
      expect(retryEvents.some((e) => e.name === "task_detail.load" && e.outcome === "ok")).toBe(true)
      expect(retryEvents.some((e) => e.name === "task_detail.load" && e.outcome === "error")).toBe(false)
      retryView.unmount()

      // 8. Standalone fetchBotTaskDetailPage outside open timer still reports errors via measureAnalyticsOperation
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("timeout"), { status: 504 }))
      await expect(fetchBotTaskDetailPage("msg_span_1", null)).rejects.toThrow("timeout")
      const standaloneErrEvents = await analytics.flushAndRead()
      expect(standaloneErrEvents.some((e) => e.name === "task_detail.load" && e.outcome === "error")).toBe(true)
    } finally {
      analytics.restore()
    }
  })

  it("P1-1: preserves task_detail.load spans in Desktop side-pane mode and isolates pane unmounts", async () => {
    type DesktopPaneContent = import("@/contexts/community/desktop-pane-context").DesktopPaneContent
    const { useCallback, useState } = await import("react")
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { peekAnalyticsTimerToken } = await import("@/lib/analytics-foundation")
    const {
      DesktopPaneContext,
      DesktopPaneItemContext,
    } = await import("@/contexts/community/desktop-pane-context")
    const { LazyTaskDetailSheet } = await import("./lazy-task-detail-sheet")
    const { startTaskDetailOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    const analytics = captureAnalyticsBeaconEvents()

    const flushDoubleRaf = () =>
      act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })

    try {
      const taskPane1 = makeTask({ id: "msg_pane_1", title: "Desktop pane task" })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const registry = createCommunityDbRegistry(queryClient, "owner_1")
      registerCommunityDbRegistry(registry)
      let setPaneState!: (next: DesktopPaneContent | null) => void

      function DesktopPaneHost() {
        const [pane, setPane] = useState<DesktopPaneContent | null>(null)
        setPaneState = setPane
        const dismiss = useCallback(() => setPane(null), [])
        const openPane = useCallback((content: DesktopPaneContent) => setPane(content), [])
        return (
          <DesktopPaneContext.Provider value={openPane}>
            <LazyTaskDetailSheet />
            {pane && (
              <DesktopPaneItemContext.Provider value={{ active: true, close: dismiss, guard: () => () => {} }}>
                {typeof pane.body === "function" ? pane.body(dismiss) : pane.body}
              </DesktopPaneItemContext.Provider>
            )}
          </DesktopPaneContext.Provider>
        )
      }

      const view = render(
        <QueryClientProvider client={queryClient}>
          <CommunityDbProvider registry={registry}>
            <CurrentUserProvider initialUser={{ id: "owner_1", email: "owner@example.com" }}>
              <DesktopPaneHost />
            </CurrentUserProvider>
          </CommunityDbProvider>
        </QueryClientProvider>,
      )

      // (a) Cold Desktop side-pane open: useDesktopPaneRequest resets activeTaskMessageId to null before paint
      apiFetchMock.mockResolvedValueOnce({
        task: taskPane1,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      startTaskDetailOpen("msg_pane_1", { surface: "tasks_card", pointerDown: true })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_pane_1") })
      expect(registry.runtime.ui.get().activeTaskMessageId).toBeNull()
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_pane_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const coldPaneEvents = await analytics.flushAndRead()
      expect(coldPaneEvents.some((e) => (
        e.name === "task_detail.load"
        && e.surface === "tasks_card"
        && e.outcome === "ok"
      ))).toBe(true)
      expect(coldPaneEvents.some((e) => e.name === "ui.span.fetch" && e.surface === "task_detail.load")).toBe(true)
      expect(coldPaneEvents.some((e) => e.name === "ui.span.render" && e.surface === "task_detail.load")).toBe(true)
      expect(coldPaneEvents.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "task_detail.load")).toBe(true)

      // (b) Warm Desktop side-pane reopen emits task_detail.load + render/paint_gpu spans
      act(() => { setPaneState(null) })
      apiFetchMock.mockResolvedValueOnce({
        task: taskPane1,
        sourceMessage: null,
        events: [],
        replies: [],
        canReply: false,
      })
      startTaskDetailOpen("msg_pane_1", { surface: "tasks_card", pointerDown: true })
      act(() => { registry.runtime.ui.actions.setActiveTaskMessageId("msg_pane_1") })
      await waitFor(() => {
        expect(view.getByTestId("task-detail-msg_pane_1")).toBeInTheDocument()
      })
      await flushDoubleRaf()
      const warmPaneEvents = await analytics.flushAndRead()
      expect(warmPaneEvents.some((e) => (
        e.name === "task_detail.load"
        && e.surface === "tasks_card"
        && e.target === "warm"
        && e.outcome === "ok"
      ))).toBe(true)
      expect(warmPaneEvents.some((e) => e.name === "ui.span.render" && e.surface === "task_detail.load")).toBe(true)
      expect(warmPaneEvents.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "task_detail.load")).toBe(true)

      // (c) Unmounting Desktop Task Pane A does not cancel an active timer for Task Pane B
      const paneBToken = startTaskDetailOpen("msg_pane_2", { surface: "tasks_card" })
      expect(paneBToken).toBeGreaterThan(0)
      act(() => { setPaneState(null) })
      expect(peekAnalyticsTimerToken("task_detail.load", "msg_pane_2")).toBe(paneBToken)
      view.unmount()
    } finally {
      analytics.restore()
    }
  })

  it("P1-2/P1-3: gates J24 bot.steer_ack on active TaskDetailSheet, excludes 250ms debounce+RTT from render, and cancels on close", async () => {
    vi.useFakeTimers()
    const { captureAnalyticsBeaconEvents, stubFakeRafQueue } = await import("@/test/analytics-test-helpers")
    const { BOT_STEER_ACK_EVENT } = await import("@alook/shared/analytics")
    const { isAnalyticsTimerFetchReady, peekAnalyticsTimerToken } = await import("@/lib/analytics-foundation")
    const raf = stubFakeRafQueue()
    const analytics = captureAnalyticsBeaconEvents()
    try {
      const { client, registry, wrapper } = createTaskEnv()

      // 1. Replying on a done task must NOT start bot.steer_ack
      const doneTask = makeTask({ id: "m_done", status: "done", channelId: "ch1", serverId: "srv1" })
      sendMessageAsyncMock.mockResolvedValueOnce({ message: { id: "m_done_reply" } })
      apiFetchMock.mockResolvedValue(makeDetailPage(doneTask, { sourceMessage: makeChatMsg("m_done", "Finished") }))
      const doneSheet = render(<TaskDetailSheet messageId="m_done" open onOpenChange={vi.fn()} />, { wrapper })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(doneSheet.getByTestId("task-detail-m_done")).toBeTruthy()
      const doneInput = doneSheet.getByTestId("mock-composer").querySelector("input") as HTMLInputElement
      fireEvent.change(doneInput, { target: { value: "Thanks!" } })
      await act(async () => {
        fireEvent.submit(doneSheet.getByTestId("mock-composer"))
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(sendMessageAsyncMock).toHaveBeenCalledTimes(1)
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "m_done")).toBe(0)
      doneSheet.unmount()

      // 2. Active running task: POST resolves at +50ms, bot_task.update arrives at +300ms,
      // 250ms coalesce + 120ms HTTP refresh resolves at +670ms -> fetch >= 670ms, render < 50ms!
      const runTask = makeTask({ id: "m_run", status: "running", channelId: "ch1", serverId: "srv1" })
      sendMessageAsyncMock.mockReset()
      sendMessageAsyncMock.mockImplementationOnce(async (args: { nonce: string }) => {
        registry.runtime.messageStream.actions.dispatch(
          { kind: "channel", id: "ch1", serverId: "srv1" },
          {
            type: "wsMessage",
            message: {
              ...makeChatMsg("m_run_reply", "Please steer left", { authorId: "owner_1" }),
              replyToId: "m_run",
              clientNonce: args.nonce,
              attachments: [],
            },
          },
        )
        return { message: { id: "m_run_reply" } }
      })
      const updatedTask = { ...runTask, latestNote: "Steered cleanly" }
      let deferNextTaskDetail = false
      let resolveRefresh!: (val: unknown) => void
      apiFetchMock.mockReset()
      apiFetchMock.mockImplementation((url: unknown) => {
        if (typeof url === "string" && url.includes("/bots/tasks/m_run")) {
          if (deferNextTaskDetail) {
            deferNextTaskDetail = false
            return new Promise((r) => { resolveRefresh = r })
          }
          return Promise.resolve(makeDetailPage(runTask, { sourceMessage: makeChatMsg("m_run", "Working") }))
        }
        return Promise.resolve({ members: [] })
      })
      const runSheet = render(<TaskDetailSheet messageId="m_run" open onOpenChange={vi.fn()} />, { wrapper })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(runSheet.getByTestId("task-detail-m_run")).toBeTruthy()

      const runInput = runSheet.getByTestId("mock-composer").querySelector("input") as HTMLInputElement
      fireEvent.change(runInput, { target: { value: "Please steer left" } })
      await act(async () => {
        fireEvent.submit(runSheet.getByTestId("mock-composer"))
        await vi.advanceTimersByTimeAsync(50)
      })
      // Let runTaskIntent's own 250ms refresh finish without falsely triggering steer ack
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "m_run")).toBeGreaterThan(0)
      expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "m_run")).toBe(false)

      // Bot WS task update arrives at t=300ms: fetch_ready must stay FALSE during 250ms debounce AND 120ms HTTP RTT!
      deferNextTaskDetail = true
      act(() => {
        handleBotTaskUpdate(
          { type: "community:bot_task.update", botId: "b1", messageId: "m_run", state: "running" } as never,
          { queryClient: client, wsStore: registry.runtime.ws } as never,
        )
      })
      expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "m_run")).toBe(false)
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "m_run")).toBe(false)
      await act(async () => { await vi.advanceTimersByTimeAsync(120) })
      expect(isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, "m_run")).toBe(false)

      // Refresh HTTP resolves at t=670ms -> stamps fetch_ready and commits -> paint!
      await act(async () => {
        resolveRefresh(makeDetailPage(updatedTask, { sourceMessage: makeChatMsg("m_run", "Working") }))
        await vi.advanceTimersByTimeAsync(0)
      })
      raf.flushNext(16)
      raf.flushNext(16)

      const events = await analytics.flushAndRead()
      const op = events.find((e) => e.name === BOT_STEER_ACK_EVENT)
      const fetchSpan = events.find((e) => e.name === "ui.span.fetch" && e.surface === BOT_STEER_ACK_EVENT)
      const renderSpan = events.find((e) => e.name === "ui.span.render" && e.surface === BOT_STEER_ACK_EVENT)
      const paintSpan = events.find((e) => e.name === "ui.span.paint_gpu" && e.surface === BOT_STEER_ACK_EVENT)
      expect(op).toEqual(expect.objectContaining({
        surface: "task_detail",
        target: "task_reply",
        outcome: "ok",
      }))
      expect(fetchSpan?.durationMs).toBeGreaterThanOrEqual(670)
      expect(renderSpan?.durationMs).toBeLessThan(50)
      expect(paintSpan?.durationMs).toBe(32)

      // 3. Closing TaskDetailSheet while a steer ack is pending cancels cleanly with 0 false 10s ack_timeout
      sendMessageAsyncMock.mockResolvedValueOnce({ message: { id: "m_run_reply_2" } })
      fireEvent.change(runInput, { target: { value: "Second steer" } })
      act(() => { fireEvent.submit(runSheet.getByTestId("mock-composer")) })
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "m_run")).toBeGreaterThan(0)
      runSheet.rerender(<TaskDetailSheet messageId="m_run" open={false} onOpenChange={vi.fn()} />)
      expect(peekAnalyticsTimerToken(BOT_STEER_ACK_EVENT, "m_run")).toBe(0)
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
      const afterClose = await analytics.flushAndRead()
      expect(afterClose.filter((e) => e.name === BOT_STEER_ACK_EVENT)).toEqual([])
      runSheet.unmount()
    } finally {
      analytics.restore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
