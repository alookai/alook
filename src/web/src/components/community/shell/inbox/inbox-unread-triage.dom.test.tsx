import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkThreadSummary } from "@alook/shared"
import type { MachineSummary } from "@/lib/community/bots/machines"
import type { InboxTodo, UnreadDm, UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import type { DM } from "@/lib/community/models/people"
import { bindAccountLocalStorageOwner, clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { tid } from "@/lib/community/testids"
import { rememberWorkRuntimeDefaults } from "../../work/work-draft-store"
import { InboxPopover } from "./community-inbox-popover"
import { unreadEntryChannelId, type UnreadRowEntry } from "./inbox-unread-deck-entries"
import {
  buildInboxTriagePrompt,
  INBOX_TRIAGE_MIN_UNREAD_CARDS,
  INBOX_TRIAGE_THREAD_TITLE,
  inboxTriageMutedKey,
  isInboxTriageMuted,
  muteInboxTriage,
  pickOnlineWorkMachine,
  useInboxTriageMuted,
  type InboxTriagePromptContext,
} from "./inbox-unread-triage"
import { launchInboxTriageWorkThread, resolveInboxTriageWorkOptions } from "./inbox-unread-triage-launch"
import { useInboxTriageController } from "@/hooks/community/use-inbox-triage-controller"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  getCommunityDbRegistry: vi.fn(),
  useMachines: vi.fn(),
  sendWorkTurnLocalFirst: vi.fn(),
  captureWorkbenchFirstHumanMessage: vi.fn(),
  acceptMessageIntent: vi.fn(),
  startOptimisticWorkLiveTurn: vi.fn(),
  rollbackWorkChannelOptimisticSend: vi.fn(),
  settleWorkOptimisticLiveTurn: vi.fn(),
  setLastWorkThreadId: vi.fn(),
  startConversationNavigationWarmup: vi.fn(),
  clearThreadOpenerReadHandoff: vi.fn(),
  enqueueWorkThreadPromptRestore: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return { ...actual, apiFetch: mocks.apiFetch, toastApiError: mocks.toastApiError }
})
vi.mock("@/lib/community-db/collections", () => ({ getCommunityDbRegistry: mocks.getCommunityDbRegistry }))
vi.mock("@/hooks/community/use-machines", () => ({ useMachines: mocks.useMachines }))
vi.mock("@/hooks/community/use-work-local-win", () => ({ sendWorkTurnLocalFirst: mocks.sendWorkTurnLocalFirst }))
vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-work-threads")>()
  return { ...actual, captureWorkbenchFirstHumanMessage: mocks.captureWorkbenchFirstHumanMessage }
})
vi.mock("@/lib/community/messages/message-send-intent", () => ({ acceptMessageIntent: mocks.acceptMessageIntent }))
vi.mock("@/stores/community/work-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community/work-stream")>()
  return { ...actual, startOptimisticWorkLiveTurn: mocks.startOptimisticWorkLiveTurn }
})
vi.mock("@/stores/community/work-prompt-restore", () => ({
  enqueueWorkThreadPromptRestore: mocks.enqueueWorkThreadPromptRestore,
}))
vi.mock("../../work/use-work-thread-send", () => ({
  rollbackWorkChannelOptimisticSend: mocks.rollbackWorkChannelOptimisticSend,
  settleWorkOptimisticLiveTurn: mocks.settleWorkOptimisticLiveTurn,
}))
vi.mock("@/lib/community/navigation/last-work-thread", () => ({ setLastWorkThreadId: mocks.setLastWorkThreadId }))
vi.mock("@/lib/community/navigation/conversation-navigation-warmup", () => ({
  startConversationNavigationWarmup: mocks.startConversationNavigationWarmup,
}))
vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  clearThreadOpenerReadHandoff: mocks.clearThreadOpenerReadHandoff,
}))

const TS = "2026-12-18T09:00:00.000Z"

function makeMachine(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: "mach-1", displayName: "MacBook Pro", hostname: "mbp.local", platform: "darwin", arch: "arm64",
    osRelease: "15.0", daemonVersion: "0.1.103", status: "online", lastSeenAt: TS, createdAt: TS, updatedAt: TS,
    availableRuntimes: [{ id: "codex-app", status: "healthy" }], ...overrides,
  }
}

function makeUnreadServer(count: number): UnreadServer[] {
  return [{
    serverId: "srv-1",
    serverName: "Alook",
    channels: Array.from({ length: count }, (_, i) => ({
      channelId: `ch-${i + 1}`, channelName: `channel-${i + 1}`, type: "text" as const,
      lastMessageAt: `2026-12-18T09:${String(59 - i).padStart(2, "0")}:00.000Z`,
      lastUnreadSeq: 10 + i, unreadCount: 2, mentionCount: 0, hasDirectUnread: true, children: [],
    })),
  }]
}

function makeTodo(overrides: Partial<InboxTodo> = {}): InboxTodo {
  return {
    id: "todo-1", messageId: "msg-todo-1", channelId: "ch-design", serverId: "srv-1", server: "Alook", channel: "design-review", createdAt: TS,
    m: {
      id: "msg-todo-1", type: "chat", seq: 5, authorId: "bot-1", authorName: "Alli", createdAt: TS, content: "Pick one",
      decisionCard: { kind: "decision_card", version: 1, assignees: [], questions: [{ id: "q1", question: "Pick?", multiSelect: false, allowOther: false, options: [{ id: "o1", label: "Yes" }] }] },
    },
    ...overrides,
  }
}

function makeWorkThread(overrides: Partial<WorkThreadSummary> = {}): WorkThreadSummary {
  return {
    channelId: "ch-wt-created", title: INBOX_TRIAGE_THREAD_TITLE, projectId: null, machineId: "mach-1", cwd: null, gitBranch: null,
    runtime: "codex-app", model: null, effort: null, status: "idle", activeTurnId: null, pinnedAt: null, archivedAt: null,
    lastError: null, lastMessageAt: null, createdAt: TS, updatedAt: TS, ...overrides,
  }
}

function makeRegistry(viewerId = "user-a") {
  return {
    runtime: { id: "rt" },
    collections: {
      servers: new Map([["srv-1", { name: "Alook", discriminator: "5620" }]]),
      channels: new Map(),
      profiles: new Map([[viewerId, { name: "Maya", discriminator: "1813", avatar: "M" }]]),
      readStates: new Map([["ch-1", { lastReadSeq: 8 }]]),
    },
  }
}

function makeControllerOptions(overrides: Partial<Parameters<typeof useInboxTriageController>[0]> = {}) {
  return {
    queryClient: new QueryClient(), viewerId: "user-a", inboxOpen: true,
    closeInbox: vi.fn(), cancelPendingNavigation: vi.fn(), invalidateReplyJump: vi.fn(),
    pushInboxHref: vi.fn((_href: string, prepare?: () => void) => { prepare?.() }),
    unreadFeed: makeUnreadServer(8), unreadDms: [] as UnreadDm[], unreadWorkThreads: [] as UnreadWorkThread[],
    todos: [] as InboxTodo[], dms: [] as DM[], ...overrides,
  }
}

function inboxNode(props: Partial<Parameters<typeof InboxPopover>[0]> = {}) {
  return (
    <InboxPopover
      surface="extension" activeTab="unreads" onActiveTabChange={vi.fn()} unreads={makeUnreadServer(12)}
      unreadDms={[]} mentions={[]} marked={[]} todos={[]} hasProjectedUnreads hasProjectedMentions={false}
      onOpenChannel={vi.fn()} onOpenDm={vi.fn()} {...props}
    />
  )
}

const renderInbox = (props: Partial<Parameters<typeof InboxPopover>[0]> = {}) => render(inboxNode(props))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  mocks.getCommunityDbRegistry.mockReturnValue(null)
  mocks.useMachines.mockReturnValue({ machines: [], isLoading: false, isError: false, refetch: vi.fn() })
})

afterEach(() => {
  cleanup()
})

describe("inbox-unread-triage pure logic", () => {
  it("picks an online machine preferring healthy runtimes over unhealthy or empty ones", () => {
    expect(pickOnlineWorkMachine([])).toBeNull()
    expect(pickOnlineWorkMachine([makeMachine({ status: "offline" })])).toBeNull()

    const unhealthy = makeMachine({ id: "m-sick", availableRuntimes: [{ id: "claude", status: "unhealthy" }] })
    const healthy = makeMachine({ id: "m-ok", availableRuntimes: [{ id: "codex-app", status: "healthy" }] })
    const empty = makeMachine({ id: "m-empty", availableRuntimes: [] })

    expect(pickOnlineWorkMachine([unhealthy, healthy])?.id).toBe("m-ok")
    expect(pickOnlineWorkMachine([empty, unhealthy])?.id).toBe("m-sick")
    expect(pickOnlineWorkMachine([empty])?.id).toBe("m-empty")
  })

  it("persists account-scoped mute in localStorage and clears it on account switch", () => {
    bindAccountLocalStorageOwner("user-a")
    expect(isInboxTriageMuted("")).toBe(true)
    expect(isInboxTriageMuted("user-a")).toBe(false)

    const { result } = renderHook(() => useInboxTriageMuted("user-a"))
    expect(result.current).toBe(false)

    act(() => { muteInboxTriage("") })
    expect(result.current).toBe(false)

    act(() => { muteInboxTriage("user-a") })
    expect(result.current).toBe(true)
    expect(localStorage.getItem(inboxTriageMutedKey("user-a"))).toBe("1")
    expect(isInboxTriageMuted("user-b")).toBe(false)

    act(() => { clearAccountLocalStorage("user-a") })
    expect(result.current).toBe(false)
    expect(localStorage.getItem(inboxTriageMutedKey("user-a"))).toBeNull()
  })

  it("extracts channel ids across all UnreadDeckEntry kinds", () => {
    const [srv] = makeUnreadServer(1)
    const ch = srv!.channels[0]!
    expect(unreadEntryChannelId({ kind: "triage", key: "__inbox_triage__", unreadCount: 8 })).toBeNull()
    expect(unreadEntryChannelId({
      kind: "work_thread",
      key: "wt:wt-1",
      workThread: { channelId: "wt-1", title: "T", status: "idle", needsInput: false, lastMessageAt: TS, lastUnreadSeq: 1, unreadCount: 1 },
    })).toBe("wt-1")
    expect(unreadEntryChannelId({
      kind: "dm",
      key: "dm:dm-1",
      dm: { channelId: "dm-1", otherUserId: "u-1", otherUserName: "A", otherUserDiscriminator: "1001", otherUserAvatar: "", otherUserAvatarVersion: 0, unreadCount: 1, lastUnreadSeq: 1, lastMessageAt: TS },
    })).toBe("dm-1")
    expect(unreadEntryChannelId({ kind: "channel", key: "ch:ch-1", server: srv!, channel: ch })).toBe("ch-1")
    expect(unreadEntryChannelId({
      kind: "child",
      key: "child:th-1",
      server: srv!,
      channel: ch,
      child: { channelId: "th-1", channelName: "Thread", type: "thread", lastMessageAt: TS, lastUnreadSeq: 1, unreadCount: 1, mentionCount: 0, parentChannelId: "ch-1" },
    })).toBe("th-1")
    expect(unreadEntryChannelId({ kind: "todo", key: "todo-1", todo: makeTodo({ channelId: "ch-todo" }) })).toBe("ch-todo")
  })

  it("builds canonical plain-text refs across all 5 kinds, guards child todos missing openerSeq, and caps at 30", () => {
    expect(buildInboxTriagePrompt([])).toContain("Sort out my unread Alook conversations.")

    const server: UnreadServer = {
      serverId: "srv-1",
      serverName: "Alook",
      channels: [
        {
          channelId: "ch-design",
          channelName: "design-review",
          type: "text",
          lastMessageAt: "2026-12-18T09:12:00.000Z",
          lastUnreadSeq: 43,
          unreadCount: 3,
          mentionCount: 1,
          hasDirectUnread: true,
          children: [
            { channelId: "th-copy", channelName: "Copy review", type: "thread", lastMessageAt: TS, lastUnreadSeq: 9, unreadCount: 2, mentionCount: 0, parentChannelId: "ch-design", openerSeq: 9 },
            { channelId: "th-no-seq", channelName: "No opener seq", type: "thread", lastMessageAt: TS, lastUnreadSeq: 4, unreadCount: 1, mentionCount: 0, parentChannelId: "ch-design" },
          ],
        },
        { channelId: "ch-fixes", channelName: "fixes", type: "forum", lastMessageAt: TS, lastUnreadSeq: 10, unreadCount: 1, mentionCount: 0, hasDirectUnread: true, children: [] },
      ],
    }

    const entries: UnreadRowEntry[] = [
      { kind: "work_thread", key: "wt:wt-1", workThread: { channelId: "wt-1", title: "Refactor Rail", status: "waiting_input", needsInput: true, lastMessageAt: TS, lastUnreadSeq: 4, unreadCount: 1 } },
      { kind: "todo", key: "todo-ch", todo: makeTodo({ id: "todo-ch", channelId: "ch-design" }) },
      { kind: "todo", key: "todo-th", todo: makeTodo({ id: "todo-th", channelId: "th-copy", parentChannelId: "ch-design", channel: "Copy review", m: { ...makeTodo().m, seq: 11 } }) },
      { kind: "todo", key: "todo-th-noseq", todo: makeTodo({ id: "todo-th-noseq", channelId: "th-no-seq", parentChannelId: "ch-design", channel: "No opener seq", m: { ...makeTodo().m, seq: 7 } }) },
      { kind: "todo", key: "todo-th-noparent", todo: makeTodo({ id: "todo-th-noparent", channelId: "th-orphan", parentChannelId: "ch-missing", channel: "Orphan thread", m: { ...makeTodo().m, seq: 8 } }) },
      { kind: "todo", key: "todo-dm", todo: makeTodo({ id: "todo-dm", channelId: "dm-aria", serverId: null, server: "", channel: "Aria", m: { ...makeTodo().m, seq: 3, authorId: "u-aria" } }) },
      { kind: "todo", key: "todo-grp", todo: makeTodo({ id: "todo-grp", channelId: "grp-1", serverId: null, server: "", channel: "Launch Crew", m: { ...makeTodo().m, seq: 6 } }) },
      { kind: "todo", key: "todo-grp-th-noseq", todo: makeTodo({ id: "todo-grp-th-noseq", channelId: "grp-th-noseq", parentChannelId: "grp-1", serverId: null, server: "", channel: "Hotfix", m: { ...makeTodo().m, seq: 14 } }) },
      { kind: "todo", key: "todo-grp-th", todo: makeTodo({ id: "todo-grp-th", channelId: "grp-th-1", parentChannelId: "grp-1", serverId: null, server: "", channel: "Spec", m: { ...makeTodo().m, seq: 12 } }) },
      { kind: "dm", key: "dm:dm-aria", dm: { channelId: "dm-aria", otherUserId: "u-aria", otherUserName: "Aria", otherUserDiscriminator: "1024", otherUserAvatar: "", otherUserAvatarVersion: 0, unreadCount: 3, lastUnreadSeq: 12, lastMessageAt: TS } },
      { kind: "dm", key: "dm:grp-1", dm: { channelId: "grp-1", kind: "group_dm", otherUserId: "grp-1", otherUserName: "Launch Crew", otherUserDiscriminator: "", otherUserAvatar: "", otherUserAvatarVersion: 0, unreadCount: 4, lastUnreadSeq: 22, lastMessageAt: TS } },
      { kind: "dm", key: "dm:grp-th-1", dm: { channelId: "grp-th-1", kind: "group_dm_thread", parentChannelId: "grp-1", threadName: "Release", otherUserId: "grp-1", otherUserName: "Launch Crew", otherUserDiscriminator: "", otherUserAvatar: "", otherUserAvatarVersion: 0, unreadCount: 2, lastUnreadSeq: 6, lastMessageAt: TS } },
      { kind: "channel", key: "ch:ch-design", server, channel: server.channels[0]! },
      { kind: "channel", key: "ch:ch-fixes", server, channel: server.channels[1]! },
      { kind: "child", key: "child:th-copy", server, channel: server.channels[0]!, child: server.channels[0]!.children[0]! },
      { kind: "child", key: "child:th-no-seq", server, channel: server.channels[0]!, child: server.channels[0]!.children[1]! },
    ]

    const context: InboxTriagePromptContext = {
      servers: new Map([["srv-1", { name: "Alook", discriminator: "5620" }]]),
      channels: new Map([
        ["ch-design", { type: "text", name: "design-review" }],
        ["th-copy", { type: "thread", name: "Copy review", parentChannelId: "ch-design", openerSeq: 9 }],
        ["th-no-seq", { type: "thread", name: "No opener seq", parentChannelId: "ch-design" }],
        ["grp-th-1", { type: "thread", name: "Release", parentChannelId: "grp-1", openerSeq: 4 }],
        ["grp-th-noseq", { type: "thread", name: "Hotfix", parentChannelId: "grp-1" }],
      ]),
      profiles: new Map([["u-aria", { name: "Aria", discriminator: "1024" }]]),
      readStates: new Map([["ch-design", { lastReadSeq: 40 }], ["dm-aria", { lastReadSeq: 9 }]]),
      dms: new Map([
        ["dm-aria", { kind: "dm", name: "Aria", userId: "u-aria", discriminator: "1024" }],
        ["grp-1", { kind: "group_dm", name: "Launch Crew" }],
      ]),
    }

    const prompt = buildInboxTriagePrompt(entries, context)
    expect(prompt).not.toContain("`")
    expect(prompt).toContain("- /.work/wt-1 (\"Refactor Rail\", needs input, 1 unread)")
    expect(prompt).toContain("- /Alook#5620/design-review#5 (decision card)")
    expect(prompt).toContain("- /Alook#5620/design-review/#9#11 (decision card)")
    expect(prompt).toContain("- /Alook#5620/design-review — No opener seq (decision card)")
    expect(prompt).not.toContain("No opener seq#7")
    expect(prompt).toContain("- Alook / Orphan thread (decision card)")
    expect(prompt).not.toContain("Orphan thread#8")
    expect(prompt).toContain("- /.dm/Aria#1024#3 (decision card)")
    expect(prompt).toContain("- /.group/grp-1#6 (decision card)")
    expect(prompt).toContain("- /.group/grp-1 (decision card)")
    expect(prompt).not.toContain("/.group/grp-1#14")
    expect(prompt).toContain("- /.group/grp-1/#4#12 (decision card)")
    expect(prompt).toContain("- /.dm/Aria#1024 (3 unread, after #9)")
    expect(prompt).toContain("- /.group/grp-1 (\"Launch Crew\", 4 unread)")
    expect(prompt).toContain("- /.group/grp-1/#4 (\"Launch Crew · Release\", 2 unread)")
    expect(prompt).toContain("- /Alook#5620/design-review (3 unread, after #40)")
    expect(prompt).toContain("- /Alook#5620/fixes (1 unread)")
    expect(prompt).toContain("- /Alook#5620/design-review/#9 (\"Copy review\", 2 unread)")
    expect(prompt).toContain("- /Alook#5620/design-review — No opener seq (1 unread)")

    const [bigServer] = makeUnreadServer(35)
    const cappedPrompt = buildInboxTriagePrompt(
      bigServer!.channels.map((channel) => ({ kind: "channel", key: `ch:${channel.channelId}`, server: bigServer!, channel })),
    )
    expect(cappedPrompt).toContain("- Alook / channel-30 (2 unread)")
    expect(cappedPrompt).not.toContain("channel-31")
    expect(cappedPrompt).toContain("- ...and 5 more")
  })

  it("resolves work runtime options respecting bot majority, explicit-model fallback, and saved defaults", () => {
    bindAccountLocalStorageOwner("user-rt")
    const machine = makeMachine({
      availableRuntimes: [
        { id: "claude", status: "healthy" },
        { id: "codex-app", status: "healthy" },
        { id: "opencode", status: "healthy", reasoning: { updateMode: "live_next_turn", defaultModelId: "openai/gpt-5", models: [{ id: "openai/gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] }] } },
      ],
    })

    expect(resolveInboxTriageWorkOptions({
      machine,
      bots: [{ runtime: "codex-app", isActive: true }, { runtime: "codex-app", isActive: true }, { runtime: "claude", isActive: true }],
    })).toEqual({ runtime: "codex-app", model: null, effort: null })

    expect(resolveInboxTriageWorkOptions({
      machine: makeMachine({
        availableRuntimes: [
          { id: "opencode", status: "healthy", reasoning: { updateMode: "live_next_turn", models: [{ id: "anthropic/claude-sonnet", displayName: "Sonnet", supportedReasoningEfforts: [] }] } },
        ],
      }),
    })).toEqual({ runtime: "opencode", model: "anthropic/claude-sonnet", effort: null })

    rememberWorkRuntimeDefaults(null, { runtime: "claude", model: "claude-sonnet-4-6", effort: "high" })
    expect(resolveInboxTriageWorkOptions({
      machine,
      bots: [{ runtime: "codex", isActive: true }],
    })).toEqual({ runtime: "claude", model: "claude-sonnet-4-6", effort: "high" })
  })
})

describe("InboxPopover unread triage card", () => {
  it("enforces threshold 7 vs 8, keeps unread counts accurate, labels peeking triage card, and gives mobile mute 44px target", () => {
    const onAccept = vi.fn()
    const onDismiss = vi.fn()
    const onMute = vi.fn()

    const under = renderInbox({
      unreads: makeUnreadServer(INBOX_TRIAGE_MIN_UNREAD_CARDS - 1),
      triage: { available: true, onAccept, onDismiss, onMute },
    })
    expect(under.queryByTestId(tid.inboxTriageCard)).toBeNull()
    under.unmount()

    const { getByTestId } = renderInbox({
      triage: { available: true, onAccept, onDismiss, onMute },
    })
    expect(getByTestId(tid.inboxTabList).textContent).toContain("12")
    expect(getByTestId(tid.inboxTriageCard).textContent).toContain("You have 12 unreads")
    expect(getByTestId(tid.inboxDeckDots).getAttribute("aria-label")).toBe("Inbox triage suggestion, 12 unread cards")
    expect(getByTestId(tid.inboxDeckDots).textContent).toBe("")
    expect(getByTestId(tid.inboxTriageMute).className).toContain("after:-inset-y-1.5")

    fireEvent.click(getByTestId(tid.inboxTriageAccept))
    fireEvent.click(getByTestId(tid.inboxTriageDismiss))
    fireEvent.click(getByTestId(tid.inboxTriageMute))
    expect(onAccept).toHaveBeenCalledTimes(1)
    expect(onDismiss).toHaveBeenCalledTimes(1)
    expect(onMute).toHaveBeenCalledTimes(1)

    expect(document.body.textContent).toContain("and 10 more")
    fireEvent.click(getByTestId(tid.inboxDeckNext))
    expect(getByTestId(tid.inboxDeckDots).textContent).toBe("1/12")
    expect(getByTestId(tid.inboxDeckPrev).getAttribute("aria-label")).toBe("Inbox triage suggestion")
    expect(document.body.textContent).toContain("and 9 more")
  })

  it("auto-promotes triage card on cold-boot machines arrival unless user already navigated", () => {
    const readyTriage = { available: true, onAccept: vi.fn(), onDismiss: vi.fn(), onMute: vi.fn() }
    const { rerender, getByTestId } = renderInbox({ triage: { available: false } })
    expect(getByTestId(tid.inboxDeckDots).textContent).toBe("1/12")

    rerender(inboxNode({ triage: readyTriage }))
    expect(getByTestId(tid.inboxTriageCard).closest("[data-deck-slot]")?.getAttribute("data-deck-slot")).toBe("0")

    cleanup()
    const manual = renderInbox({ triage: { available: false } })
    fireEvent.click(manual.getByTestId(tid.inboxDeckNext))
    expect(manual.getByTestId(tid.inboxDeckDots).textContent).toBe("2/12")

    manual.rerender(inboxNode({ triage: readyTriage }))
    expect(manual.getByTestId(tid.inboxDeckDots).textContent).toBe("2/12")
  })

  it("renders loading and error states on the triage card", () => {
    const { getByTestId, getByRole } = renderInbox({
      unreads: makeUnreadServer(8),
      triage: { available: true, pending: true, error: "Your machine is offline", onAccept: vi.fn(), onDismiss: vi.fn(), onMute: vi.fn() },
    })
    const accept = getByTestId(tid.inboxTriageAccept) as HTMLButtonElement
    expect(accept.disabled).toBe(true)
    expect(accept.textContent).toContain("Starting")
    expect((getByTestId(tid.inboxTriageDismiss) as HTMLButtonElement).disabled).toBe(true)
    expect((getByTestId(tid.inboxTriageMute) as HTMLButtonElement).disabled).toBe(true)
    expect(getByRole("alert").textContent).toContain("Your machine is offline")
  })
})

describe("useInboxTriageController and launchInboxTriageWorkThread", () => {
  it("keeps onAccept stable across unread updates, handles offline/dismiss/mute", () => {
    bindAccountLocalStorageOwner("user-a")
    mocks.useMachines.mockReturnValue({ machines: [], isLoading: false, isError: false, refetch: vi.fn() })
    const opts = makeControllerOptions()

    const { result, rerender } = renderHook(
      (props: Parameters<typeof useInboxTriageController>[0]) => useInboxTriageController(props),
      { initialProps: opts },
    )
    expect(result.current.available).toBe(false)

    act(() => { result.current.onAccept?.() })
    expect(result.current.error).toContain("offline")
    expect(mocks.toastError).toHaveBeenCalledTimes(1)

    const online = makeMachine()
    mocks.useMachines.mockReturnValue({ machines: [online], isLoading: false, isError: false, refetch: vi.fn() })
    const firstOnAccept = result.current.onAccept
    rerender({ ...opts, unreadFeed: makeUnreadServer(9) })
    expect(result.current.available).toBe(true)
    expect(result.current.onAccept).toBe(firstOnAccept)

    act(() => { result.current.onDismiss?.() })
    expect(result.current.available).toBe(false)
    expect(localStorage.getItem(inboxTriageMutedKey("user-a"))).toBeNull()

    rerender({ ...opts, viewerId: "user-b" })
    expect(result.current.available).toBe(true)
    act(() => { result.current.onMute?.() })
    expect(result.current.available).toBe(false)
    expect(localStorage.getItem(inboxTriageMutedKey("user-b"))).toBe("1")
  })

  it("creates an Ideas thread, sends canonical refs, guards double-click, and restores prompt on post-navigation send failure", async () => {
    bindAccountLocalStorageOwner("user-a")
    const machine = makeMachine()
    mocks.useMachines.mockReturnValue({ machines: [machine], isLoading: false, isError: false, refetch: vi.fn() })
    mocks.getCommunityDbRegistry.mockReturnValue(makeRegistry("user-a"))

    const createdThread = makeWorkThread()
    const sendGate = deferred<{ localDispatched: boolean; thread: WorkThreadSummary }>()
    mocks.apiFetch.mockImplementation((url: string) => {
      if (url === "/api/work/threads") return Promise.resolve({ thread: createdThread })
      return Promise.resolve({ bots: [] })
    })
    mocks.sendWorkTurnLocalFirst.mockReturnValue(sendGate.promise)

    const opts = makeControllerOptions()
    const { result } = renderHook(() => useInboxTriageController(opts))

    act(() => {
      result.current.onAccept?.()
      result.current.onAccept?.()
    })
    expect(result.current.pending).toBe(true)

    await waitFor(() => expect(opts.pushInboxHref).toHaveBeenCalledWith("/c/me/threads/ch-wt-created", expect.any(Function)))
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/work/threads",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          projectId: null,
          machineId: "mach-1",
          cwd: null,
          title: INBOX_TRIAGE_THREAD_TITLE,
          runtime: "codex-app",
          model: null,
          effort: null,
        }),
      }),
    )
    expect(opts.closeInbox).toHaveBeenCalledTimes(1)
    expect(mocks.startConversationNavigationWarmup).toHaveBeenCalledTimes(1)
    expect(mocks.setLastWorkThreadId).toHaveBeenCalledWith("ch-wt-created")
    expect(mocks.acceptMessageIntent).toHaveBeenCalledTimes(1)
    expect(mocks.startOptimisticWorkLiveTurn).toHaveBeenCalledTimes(1)
    expect(mocks.sendWorkTurnLocalFirst).toHaveBeenCalledWith(
      opts.queryClient,
      expect.objectContaining({
        channelId: "ch-wt-created",
        ownerHandle: "Maya#1813",
        content: expect.stringContaining("/Alook#5620/channel-1 (2 unread, after #8)"),
      }),
      "user-a",
    )

    await act(async () => {
      sendGate.resolve({ localDispatched: false, thread: createdThread })
      await sendGate.promise
    })
    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(mocks.settleWorkOptimisticLiveTurn).toHaveBeenCalledTimes(1)
    expect(mocks.captureWorkbenchFirstHumanMessage).toHaveBeenCalledWith(opts.queryClient, "user-a")
    expect(result.current.available).toBe(false)

    // Pre-navigation POST failure surfaces inline error
    mocks.apiFetch.mockRejectedValueOnce(new Error("Daemon unavailable"))
    const failOpts = makeControllerOptions({ viewerId: "user-b" })
    const failHook = renderHook(() => useInboxTriageController(failOpts))
    act(() => { failHook.result.current.onAccept?.() })
    await waitFor(() => expect(failHook.result.current.pending).toBe(false))
    expect(failHook.result.current.error).toContain("Daemon unavailable")
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Couldn't start inbox triage")

    // Post-navigation Turn 1 failure rolls back optimistic send AND restores prompt in composer
    mocks.apiFetch.mockResolvedValue({ thread: makeWorkThread({ channelId: "ch-wt-rollback" }) })
    mocks.sendWorkTurnLocalFirst.mockRejectedValueOnce(new Error("Turn failed"))
    const rbOpts = makeControllerOptions({ viewerId: "user-c" })
    const rbHook = renderHook(() => useInboxTriageController(rbOpts))
    act(() => { rbHook.result.current.onAccept?.() })
    await waitFor(() => expect(mocks.rollbackWorkChannelOptimisticSend).toHaveBeenCalledTimes(1))
    expect(mocks.enqueueWorkThreadPromptRestore).toHaveBeenCalledWith(
      "ch-wt-rollback",
      { text: expect.stringContaining("/Alook#5620/channel-1") },
    )
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Failed to send inbox triage prompt")
  })

  it("aborts cleanly on account switch or unmount mid-flight without cross-account leaks", async () => {
    bindAccountLocalStorageOwner("user-a")
    const machine = makeMachine()
    mocks.useMachines.mockReturnValue({ machines: [machine], isLoading: false, isError: false, refetch: vi.fn() })
    mocks.getCommunityDbRegistry.mockReturnValue(makeRegistry("user-a"))

    // Race A: viewer switches mid-bots fetch -> aborts BEFORE POST /api/work/threads
    const botsGate = deferred<{ bots: [] }>()
    const optsA = makeControllerOptions({ viewerId: "user-a" })
    vi.spyOn(optsA.queryClient, "query").mockReturnValue(botsGate.promise as never)

    const hookA = renderHook(
      (props: Parameters<typeof useInboxTriageController>[0]) => useInboxTriageController(props),
      { initialProps: optsA },
    )
    act(() => { hookA.result.current.onAccept?.() })
    expect(hookA.result.current.pending).toBe(true)

    hookA.rerender({ ...optsA, viewerId: "user-b" })
    expect(hookA.result.current.pending).toBe(false)

    await act(async () => {
      botsGate.resolve({ bots: [] })
      await botsGate.promise
    })
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(optsA.pushInboxHref).not.toHaveBeenCalled()

    // Race B: viewer switches OR component unmounts mid-POST -> aborts BEFORE cache write, navigation, or Turn 1 send
    for (const mode of ["switch", "unmount"] as const) {
      const postGate = deferred<{ thread: WorkThreadSummary }>()
      mocks.apiFetch.mockReturnValueOnce(postGate.promise)
      const optsB = makeControllerOptions({ viewerId: "user-a" })
      optsB.queryClient.setQueryData(["community", "bots"], { bots: [] })
      const hookB = renderHook(
        (props: Parameters<typeof useInboxTriageController>[0]) => useInboxTriageController(props),
        { initialProps: optsB },
      )
      act(() => { hookB.result.current.onAccept?.() })
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalled())

      if (mode === "switch") {
        hookB.rerender({ ...optsB, viewerId: "user-b" })
        expect(hookB.result.current.pending).toBe(false)
      } else {
        hookB.unmount()
      }

      await act(async () => {
        postGate.resolve({ thread: makeWorkThread({ channelId: `ch-stale-${mode}` }) })
        await postGate.promise
      })
      expect(mocks.setLastWorkThreadId).not.toHaveBeenCalled()
      expect(optsB.pushInboxHref).not.toHaveBeenCalled()
      expect(mocks.sendWorkTurnLocalFirst).not.toHaveBeenCalled()
    }

    // Race C: stale during Turn 1 send failure -> rolls back optimistic state but skips prompt restore / toast
    let stale = false
    const qc = new QueryClient()
    qc.setQueryData(["community", "bots"], { bots: [] })
    mocks.apiFetch.mockResolvedValueOnce({ thread: makeWorkThread({ channelId: "ch-stale-send" }) })
    mocks.sendWorkTurnLocalFirst.mockImplementationOnce(async () => {
      stale = true
      throw new Error("network lost")
    })
    const res = await launchInboxTriageWorkThread({
      queryClient: qc,
      viewerId: "user-a",
      machine,
      unreadEntries: [],
      onNavigateToThread: vi.fn(),
      isStale: () => stale,
    })
    expect(res).toBeNull()
    expect(mocks.rollbackWorkChannelOptimisticSend).toHaveBeenCalledTimes(1)
    expect(mocks.enqueueWorkThreadPromptRestore).not.toHaveBeenCalled()
  })
})
