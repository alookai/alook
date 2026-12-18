import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildDecisionCardEmbed, DecisionCardInputSchema, type WorkThreadSummary } from "@alook/shared"
import { act, fireEvent, render, renderHook, waitFor } from "@/test/react-dom-harness"
import { bindAccountLocalStorageOwner, clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { resetNavigationMemoryCache } from "@/lib/community/navigation/navigation-memory"
import type { MachineSummary } from "@/lib/community/bots/machines"
import type { InboxTodo, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import { tid } from "@/lib/community/testids"
import { communityKeys } from "@/lib/query-keys"
import { rememberWorkRuntimeDefaults } from "../../work/work-draft-store"
import { InboxPopover } from "./community-inbox-popover"
import { buildInboxUnreadEntries, groupInboxTodos, unreadEntryChannelId, type UnreadRowEntry } from "./inbox-unread-deck-entries"
import {
  buildInboxTriagePrompt,
  INBOX_TRIAGE_MAX_PROMPT_ENTRIES,
  INBOX_TRIAGE_MIN_UNREAD_CARDS,
  INBOX_TRIAGE_THREAD_TITLE,
  inboxTriageMutedKey,
  isInboxTriageMuted,
  muteInboxTriage,
  pickOnlineWorkMachine,
  useInboxTriageMuted,
} from "./inbox-unread-triage"
import { launchInboxTriageWorkThread, resolveInboxTriageWorkOptions } from "./inbox-unread-triage-launch"
import { useInboxTriageController } from "./use-inbox-triage-controller"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  sendWorkTurnLocalFirst: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
  machines: [] as MachineSummary[],
  registry: null as null | {
    runtime: { messageStream: { actions: { dispatch: ReturnType<typeof vi.fn> } } }
    collections: {
      servers: Map<string, { name: string; discriminator?: string }>
      channels: Map<string, { type?: string; name?: string; parentChannelId?: string | null; openerSeq?: number }>
      profiles: Map<string, { name?: string; discriminator?: string; avatar?: string }>
      readStates: Map<string, { lastReadSeq?: number }>
    }
  },
  acceptMessageIntent: vi.fn(),
  startOptimisticWorkLiveTurn: vi.fn(),
  settleWorkOptimisticLiveTurn: vi.fn(),
  rollbackWorkChannelOptimisticSend: vi.fn(),
  captureWorkbenchFirstHumanMessage: vi.fn(),
  startConversationNavigationWarmup: vi.fn(),
}))

vi.mock("next/link", async () => ({ default: (await import("@/test/community-link-mock")).CommunityLinkMock }))

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: (...args: unknown[]) => mocks.toastError(...args) }),
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/client")>()),
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: mocks.machines }),
}))

vi.mock("@/hooks/community/use-work-local-win", () => ({
  sendWorkTurnLocalFirst: (...args: unknown[]) => mocks.sendWorkTurnLocalFirst(...args),
}))

vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/community/use-work-threads")>()),
  captureWorkbenchFirstHumanMessage: (...args: unknown[]) => mocks.captureWorkbenchFirstHumanMessage(...args),
}))

vi.mock("@/lib/community-db/collections", () => ({
  getCommunityDbRegistry: () => mocks.registry,
}))

vi.mock("@/lib/community/messages/message-send-intent", () => ({
  acceptMessageIntent: (...args: unknown[]) => mocks.acceptMessageIntent(...args),
}))

vi.mock("@/stores/community/work-stream", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/community/work-stream")>()),
  startOptimisticWorkLiveTurn: (...args: unknown[]) => mocks.startOptimisticWorkLiveTurn(...args),
}))

vi.mock("../../work/use-work-thread-send", () => ({
  settleWorkOptimisticLiveTurn: (...args: unknown[]) => mocks.settleWorkOptimisticLiveTurn(...args),
  rollbackWorkChannelOptimisticSend: (...args: unknown[]) => mocks.rollbackWorkChannelOptimisticSend(...args),
}))

vi.mock("@/lib/community/navigation/conversation-navigation-warmup", () => ({
  startConversationNavigationWarmup: (...args: unknown[]) => mocks.startConversationNavigationWarmup(...args),
}))

vi.mock("@/hooks/community/thread-opener-read-handoff", () => ({
  clearThreadOpenerReadHandoff: vi.fn(),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community-db/projections")>()),
  useCanonicalProfilesByUserId: () => new Map(),
  useCanonicalIdentitiesByUserId: () => new Map(),
  useCanonicalCategoriesById: () => new Map(),
  useChannelsByIds: () => new Map(),
  useCanonicalServersById: () => new Map(),
  useDmProjection: () => [],
}))

function makeMachine(overrides: Partial<MachineSummary> = {}): MachineSummary {
  return {
    id: "mach-1",
    hostname: "macbook",
    displayName: "MacBook Pro",
    status: "online",
    availableRuntimes: [
      { id: "claude", status: "healthy" },
      { id: "codex", status: "healthy" },
    ],
    ...overrides,
  } as MachineSummary
}

function makeUnreadServer(channelCount: number): UnreadServer[] {
  return [{
    serverId: "srv-1",
    serverName: "Alook",
    channels: Array.from({ length: channelCount }, (_, idx) => ({
      channelId: `ch-${idx + 1}`,
      channelName: `channel-${idx + 1}`,
      type: "text" as const,
      lastMessageAt: "2026-12-18T09:00:00.000Z",
      lastUnreadSeq: 20 + idx,
      unreadCount: 2,
      mentionCount: 0,
      hasDirectUnread: true,
      children: [],
    })),
  }]
}

function makeDecisionTodo(overrides: Partial<InboxTodo> = {}): InboxTodo {
  const card = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Confirm ship plan",
      questions: [{
        id: "q1",
        header: "Ship",
        question: "Proceed?",
        options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }],
      }],
    }),
    [{ userId: "viewer-1", handle: "maya#1001" }],
  )
  return {
    id: "question:m-42",
    messageId: "m-42",
    channelId: "ch-design",
    serverId: "srv-1",
    server: "Alook",
    channel: "design-review",
    parentChannelId: null,
    createdAt: "2026-12-18T09:10:00.000Z",
    m: {
      id: "m-42",
      type: "question",
      seq: 42,
      authorId: "u-aria",
      authorName: "Aria",
      createdAt: "2026-12-18T09:10:00.000Z",
      content: "Confirm ship plan",
      decisionCard: card,
    },
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  resetNavigationMemoryCache()
  vi.resetAllMocks()
  mocks.machines = [makeMachine()]
  mocks.registry = {
    runtime: { messageStream: { actions: { dispatch: vi.fn() } } },
    collections: {
      servers: new Map([["srv-1", { name: "Alook", discriminator: "5620" }]]),
      channels: new Map([
        ["ch-design", { type: "text", name: "design-review", parentChannelId: null }],
        ["th-copy", { type: "thread", name: "Inbox triage copy", parentChannelId: "ch-design", openerSeq: 9 }],
        ["gth-1", { type: "thread", name: "Launch checklist", parentChannelId: "grp8a1b2", openerSeq: 17 }],
      ]),
      profiles: new Map([
        ["viewer-1", { name: "Maya", discriminator: "1001", avatar: "M" }],
        ["u-aria", { name: "Aria", discriminator: "1024", avatar: "A" }],
      ]),
      readStates: new Map([
        ["ch-design", { lastReadSeq: 40 }],
        ["th-copy", { lastReadSeq: 7 }],
        ["dm-aria", { lastReadSeq: 9 }],
        ["grp8a1b2", { lastReadSeq: 14 }],
      ]),
    },
  }
})

afterEach(() => {
  localStorage.clear()
  resetNavigationMemoryCache()
})

describe("inbox-unread-triage pure helpers", () => {
  it("picks an online machine with available runtimes first, falling back to any online machine or null", () => {
    expect(pickOnlineWorkMachine([])).toBeNull()
    expect(pickOnlineWorkMachine([makeMachine({ status: "offline" })])).toBeNull()

    const onlineNoRuntimes = makeMachine({ id: "m-empty", status: "online", availableRuntimes: [] })
    const onlineWithRuntime = makeMachine({ id: "m-rt", status: "online", availableRuntimes: [{ id: "codex-app", status: "healthy" }] })
    expect(pickOnlineWorkMachine([onlineNoRuntimes])?.id).toBe("m-empty")
    expect(pickOnlineWorkMachine([onlineNoRuntimes, onlineWithRuntime])?.id).toBe("m-rt")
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

  it("builds plain-text canonical Alook refs across all 5 entry kinds and caps at 30 entries", () => {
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
            {
              channelId: "th-copy",
              channelName: "Inbox triage copy",
              type: "thread",
              lastMessageAt: "2026-12-18T09:11:00.000Z",
              lastUnreadSeq: 9,
              unreadCount: 2,
              mentionCount: 0,
              parentChannelId: "ch-design",
              openerSeq: 9,
            },
            {
              channelId: "th-no-seq",
              channelName: "No opener seq",
              type: "thread",
              lastMessageAt: "2026-12-18T09:05:00.000Z",
              lastUnreadSeq: 4,
              unreadCount: 1,
              mentionCount: 0,
              parentChannelId: "ch-design",
            },
          ],
        },
        {
          channelId: "ch-fixes",
          channelName: "fixes",
          type: "forum",
          lastMessageAt: "2026-12-18T09:00:00.000Z",
          lastUnreadSeq: 10,
          unreadCount: 1,
          mentionCount: 0,
          hasDirectUnread: true,
          children: [],
        },
      ],
    }

    const entries: UnreadRowEntry[] = [
      {
        kind: "work_thread",
        key: "wt:wt-1",
        workThread: {
          channelId: "wt-1",
          title: "Refactor ServerRail",
          status: "waiting_input",
          needsInput: true,
          lastMessageAt: "2026-12-18T09:15:00.000Z",
          lastUnreadSeq: 4,
          unreadCount: 1,
        },
      },
      { kind: "todo", key: "q-server", todo: makeDecisionTodo() },
      {
        kind: "todo",
        key: "q-thread",
        todo: makeDecisionTodo({
          id: "q-thread",
          channelId: "th-copy",
          parentChannelId: "ch-design",
          channel: "Inbox triage copy",
          m: { ...makeDecisionTodo().m, seq: 5 },
        }),
      },
      {
        kind: "todo",
        key: "q-dm",
        todo: makeDecisionTodo({
          id: "q-dm",
          serverId: null,
          server: "",
          channelId: "dm-aria",
          channel: "Aria",
          m: { ...makeDecisionTodo().m, seq: 12 },
        }),
      },
      {
        kind: "todo",
        key: "q-group",
        todo: makeDecisionTodo({
          id: "q-group",
          serverId: null,
          server: "",
          channelId: "gth-1",
          parentChannelId: "grp8a1b2",
          channel: "Launch checklist",
          m: { ...makeDecisionTodo().m, seq: 3 },
        }),
      },
      {
        kind: "dm",
        key: "dm:dm-aria",
        dm: {
          channelId: "dm-aria",
          otherUserId: "u-aria",
          otherUserName: "Aria",
          otherUserDiscriminator: "1024",
          otherUserAvatar: "A",
          otherUserAvatarVersion: 0,
          unreadCount: 3,
          lastUnreadSeq: 12,
          lastMessageAt: "2026-12-18T09:14:00.000Z",
        },
      },
      {
        kind: "dm",
        key: "dm:grp8a1b2",
        dm: {
          channelId: "grp8a1b2",
          kind: "group_dm",
          otherUserId: "",
          otherUserName: "Design Crew",
          otherUserDiscriminator: "",
          otherUserAvatar: "",
          otherUserAvatarVersion: 0,
          unreadCount: 2,
          lastUnreadSeq: 16,
          lastMessageAt: "2026-12-18T09:10:00.000Z",
        },
      },
      {
        kind: "dm",
        key: "dm:gth-1",
        dm: {
          channelId: "gth-1",
          kind: "group_dm_thread",
          parentChannelId: "grp8a1b2",
          threadName: "Launch checklist",
          otherUserId: "",
          otherUserName: "Design Crew",
          otherUserDiscriminator: "",
          otherUserAvatar: "",
          otherUserAvatarVersion: 0,
          unreadCount: 1,
          lastUnreadSeq: 4,
          lastMessageAt: "2026-12-18T09:09:00.000Z",
        },
      },
      { kind: "channel", key: "ch:ch-design", server, channel: server.channels[0]! },
      { kind: "child", key: "child:th-copy", server, channel: server.channels[0]!, child: server.channels[0]!.children[0]! },
      { kind: "child", key: "child:th-no-seq", server, channel: server.channels[0]!, child: server.channels[0]!.children[1]! },
      { kind: "channel", key: "ch:ch-fixes", server, channel: server.channels[1]! },
    ]

    const prompt = buildInboxTriagePrompt(entries, {
      ...mocks.registry!.collections,
      dms: new Map([
        ["dm-aria", { kind: "dm", name: "Aria", userId: "u-aria", discriminator: "1024" }],
        ["grp8a1b2", { kind: "group_dm", name: "Design Crew" }],
      ]),
    })

    expect(prompt).not.toContain("`")
    expect(prompt).not.toContain("srv-1")
    expect(prompt).not.toContain("ch-design")
    expect(prompt).toContain('- /.work/wt-1 ("Refactor ServerRail", needs input, 1 unread)')
    expect(prompt).toContain("- /Alook#5620/design-review#42 (decision card)")
    expect(prompt).toContain("- /Alook#5620/design-review/#9#5 (decision card)")
    expect(prompt).toContain("- /.dm/Aria#1024#12 (decision card)")
    expect(prompt).toContain("- /.group/grp8a1b2/#17#3 (decision card)")
    expect(prompt).toContain("- /.dm/Aria#1024 (3 unread, after #9)")
    expect(prompt).toContain('- /.group/grp8a1b2 ("Design Crew", 2 unread, after #14)')
    expect(prompt).toContain('- /.group/grp8a1b2/#17 ("Design Crew · Launch checklist", 1 unread)')
    expect(prompt).toContain("- /Alook#5620/design-review (3 unread, after #40)")
    expect(prompt).toContain('- /Alook#5620/design-review/#9 ("Inbox triage copy", 2 unread, after #7)')
    expect(prompt).toContain("- /Alook#5620/design-review — No opener seq (1 unread)")
    expect(prompt).toContain("- /Alook#5620/fixes (1 unread)")
    expect(prompt).toContain("Don't mark anything read or send any replies until I confirm.")

    // Cap at 30 entries
    const manyEntries: UnreadRowEntry[] = Array.from({ length: INBOX_TRIAGE_MAX_PROMPT_ENTRIES + 5 }, (_, idx) => ({
      kind: "channel",
      key: `ch:${idx}`,
      server: { serverId: "srv-unknown", serverName: "Studio", channels: [] },
      channel: {
        channelId: `c-${idx}`,
        channelName: `room-${idx}`,
        lastMessageAt: "2026-12-18T09:00:00.000Z",
        mentionCount: 0,
        children: [],
      },
    }))
    const cappedPrompt = buildInboxTriagePrompt(manyEntries)
    expect(cappedPrompt).toContain("- Studio / room-0")
    expect(cappedPrompt).toContain("- ...and 5 more")
    expect(cappedPrompt).not.toContain("room-30")
  })

  it("extracts channel ids for unread deck entries and returns null for triage entry", () => {
    expect(unreadEntryChannelId({ kind: "triage", key: "__inbox_triage__", unreadCount: 8 })).toBeNull()
    const [server] = makeUnreadServer(1)
    expect(unreadEntryChannelId({ kind: "channel", key: "ch:ch-1", server: server!, channel: server!.channels[0]! })).toBe("ch-1")
  })

  it("resolves work runtime options respecting saved defaults, bot majority, and explicit-model fallback", () => {
    bindAccountLocalStorageOwner("user-rt")
    const machine = makeMachine({
      availableRuntimes: [
        { id: "claude", status: "healthy" },
        { id: "codex-app", status: "healthy" },
        { id: "opencode", status: "healthy", reasoning: { updateMode: "live_next_turn", defaultModelId: "openai/gpt-5", models: [{ id: "openai/gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] }] } },
      ],
    })

    // Bot majority selects codex-app over claude
    expect(resolveInboxTriageWorkOptions({
      machine,
      bots: [{ runtime: "codex-app", isActive: true }, { runtime: "codex-app", isActive: true }, { runtime: "claude", isActive: true }],
    })).toEqual({ runtime: "codex-app", model: null, effort: null })

    // Explicit-model runtime falls back to machine defaultModelId
    expect(resolveInboxTriageWorkOptions({
      machine: makeMachine({
        availableRuntimes: [
          { id: "opencode", status: "healthy", reasoning: { updateMode: "live_next_turn", models: [{ id: "anthropic/claude-sonnet", displayName: "Sonnet", supportedReasoningEfforts: [] }] } },
        ],
      }),
    })).toEqual({ runtime: "opencode", model: "anthropic/claude-sonnet", effort: null })

    // Saved draft options win over bot majority
    rememberWorkRuntimeDefaults(null, { runtime: "claude", model: "claude-sonnet-4-6", effort: "high" })
    expect(resolveInboxTriageWorkOptions({
      machine,
      bots: [{ runtime: "codex", isActive: true }],
    })).toEqual({ runtime: "claude", model: "claude-sonnet-4-6", effort: "high" })
  })
})

describe("InboxPopover unread triage card", () => {
  it("stays hidden at 7 unread cards and appears at index 0 at 8+ without inflating unread counts", () => {
    const onAccept = vi.fn()
    const onDismiss = vi.fn()
    const onMute = vi.fn()

    const sevenView = render(
      <InboxPopover
        unreads={makeUnreadServer(INBOX_TRIAGE_MIN_UNREAD_CARDS - 1)}
        unreadDms={[]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        triage={{ available: true, onAccept, onDismiss, onMute }}
      />,
    )
    expect(sevenView.queryByTestId(tid.inboxTriageCard)).toBeNull()
    expect(sevenView.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 7")
    sevenView.unmount()

    const twelveView = render(
      <InboxPopover
        unreads={makeUnreadServer(12)}
        unreadDms={[]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        triage={{ available: true, onAccept, onDismiss, onMute }}
      />,
    )
    expect(twelveView.getByTestId(tid.inboxTriageCard)).toHaveTextContent("You have 12 unreads")
    expect(twelveView.getByTestId(tid.inboxTriageCard)).toHaveTextContent("Want an agent to sort them out for you?")
    expect(twelveView.getByLabelText("12 unread items")).toHaveTextContent("12")
    expect(twelveView.getByTestId(tid.inboxDeckDots)).toHaveAttribute(
      "aria-label",
      "Inbox triage suggestion, 12 unread cards",
    )
    expect(twelveView.getByTestId(tid.inboxDeckDots).textContent).toBe("")

    // Advancing to real card #1 shows 1/12 (not 2/13)
    fireEvent.click(twelveView.getByTestId(tid.inboxDeckNext))
    expect(twelveView.getByTestId(tid.inboxDeckDots)).toHaveAttribute("aria-label", "Unread card 1 of 12")
    expect(twelveView.getByTestId(tid.inboxDeckDots)).toHaveTextContent("1/12")

    // Advancing further to card #3 (index 3) never renders an "and 0 more" overflow rim
    fireEvent.click(twelveView.getByTestId(tid.inboxDeckNext))
    fireEvent.click(twelveView.getByTestId(tid.inboxDeckNext))
    expect(twelveView.container.querySelector('[data-slot="inbox-deck-overflow-prev"]')).toBeNull()
    expect(twelveView.getByTestId(tid.inboxDeckDots)).toHaveTextContent("3/12")
  })

  it("renders loading and error states and dispatches Yes, No, and Don't remind me", () => {
    const onAccept = vi.fn()
    const onDismiss = vi.fn()
    const onMute = vi.fn()

    const view = render(
      <InboxPopover
        unreads={makeUnreadServer(9)}
        unreadDms={[]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        triage={{ available: true, onAccept, onDismiss, onMute }}
      />,
    )

    fireEvent.click(view.getByTestId(tid.inboxTriageDismiss))
    expect(onDismiss).toHaveBeenCalledOnce()

    fireEvent.click(view.getByTestId(tid.inboxTriageMute))
    expect(onMute).toHaveBeenCalledOnce()

    fireEvent.click(view.getByTestId(tid.inboxTriageAccept))
    expect(onAccept).toHaveBeenCalledOnce()

    view.rerender(
      <InboxPopover
        unreads={makeUnreadServer(9)}
        unreadDms={[]}
        mentions={[]}
        marked={[]}
        hasProjectedUnreads
        hasProjectedMentions={false}
        triage={{ available: true, pending: true, error: "Temporary failure", onAccept, onDismiss, onMute }}
      />,
    )
    expect(view.getByTestId(tid.inboxTriageAccept)).toBeDisabled()
    expect(view.getByTestId(tid.inboxTriageAccept)).toHaveTextContent("Starting…")
    expect(view.getByTestId(tid.inboxTriageDismiss)).toBeDisabled()
    expect(view.getByTestId(tid.inboxTriageMute)).toBeDisabled()
    expect(view.getByRole("alert")).toHaveTextContent("Temporary failure")
  })
})

describe("useInboxTriageController and launchInboxTriageWorkThread", () => {
  function createWrapper(queryClient: QueryClient) {
    return function Wrapper({ children }: { children: React.ReactNode }) {
      return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
  }

  it("hides triage when offline, dismisses for session on No, and persists mute on Don't remind me", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    mocks.machines = [makeMachine({ status: "offline" })]

    const { result, rerender } = renderHook(
      ({ viewerId }: { viewerId: string }) => useInboxTriageController({
        queryClient,
        viewerId,
        inboxOpen: true,
        closeInbox: vi.fn(),
        cancelPendingNavigation: vi.fn(),
        invalidateReplyJump: vi.fn(),
        pushInboxHref: vi.fn(),
        unreadFeed: makeUnreadServer(8),
        unreadDms: [],
        unreadWorkThreads: [],
        todos: [],
        dms: [],
      }),
      { wrapper: createWrapper(queryClient), initialProps: { viewerId: "viewer-1" } },
    )
    expect(result.current.available).toBe(false)

    // Clicking Yes while offline surfaces error toast cleanly
    act(() => { result.current.onAccept?.() })
    expect(result.current.error).toContain("offline")
    expect(mocks.toastError).toHaveBeenCalledOnce()
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    // Machine comes online -> available becomes true
    mocks.machines = [makeMachine({ status: "online" })]
    rerender({ viewerId: "viewer-1" })
    expect(result.current.available).toBe(true)

    // No dismisses for current session only (does not persist mute)
    act(() => { result.current.onDismiss?.() })
    expect(result.current.available).toBe(false)
    expect(isInboxTriageMuted("viewer-1")).toBe(false)

    // Switching account resets session dismissal
    rerender({ viewerId: "viewer-2" })
    expect(result.current.available).toBe(true)

    // Don't remind me persists account-scoped mute
    act(() => { result.current.onMute?.() })
    expect(result.current.available).toBe(false)
    expect(isInboxTriageMuted("viewer-2")).toBe(true)
    expect(isInboxTriageMuted("viewer-1")).toBe(false)
  })

  it("creates an Ideas Workbench thread, seeds optimistic Turn 1, closes Inbox, navigates, and sends canonical prompt", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(communityKeys.bots(), { bots: [{ id: "b1", runtime: "claude", isActive: true }] })
    const createdThread: WorkThreadSummary = {
      channelId: "wt-triage-1",
      projectId: null,
      machineId: "mach-1",
      cwd: null,
      gitBranch: null,
      title: INBOX_TRIAGE_THREAD_TITLE,
      runtime: "claude",
      model: null,
      effort: null,
      status: "idle",
      activeTurnId: null,
      externalSessionId: null,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      lastMessageAt: null,
      createdAt: "2026-12-18T10:00:00.000Z",
      updatedAt: "2026-12-18T10:00:00.000Z",
    }
    mocks.apiFetch.mockResolvedValueOnce({ thread: createdThread })
    mocks.sendWorkTurnLocalFirst.mockResolvedValueOnce({ turnId: "turn-1", localDispatched: false, thread: createdThread })

    const closeInbox = vi.fn()
    const cancelPendingNavigation = vi.fn()
    const invalidateReplyJump = vi.fn()
    const pushInboxHref = vi.fn((_href: string, prepare?: () => void) => { prepare?.() })
    const unreadDms: UnreadDm[] = [{
      channelId: "dm-aria",
      otherUserId: "u-aria",
      otherUserName: "Aria",
      otherUserDiscriminator: "1024",
      otherUserAvatar: "A",
      otherUserAvatarVersion: 0,
      unreadCount: 3,
      lastUnreadSeq: 12,
      lastMessageAt: "2026-12-18T09:14:00.000Z",
    }]

    const { result } = renderHook(
      () => useInboxTriageController({
        queryClient,
        viewerId: "viewer-1",
        inboxOpen: true,
        closeInbox,
        cancelPendingNavigation,
        invalidateReplyJump,
        pushInboxHref,
        unreadFeed: makeUnreadServer(8),
        unreadDms,
        unreadWorkThreads: [],
        todos: [],
        dms: [],
      }),
      { wrapper: createWrapper(queryClient) },
    )

    act(() => {
      result.current.onAccept?.()
      // Second rapid click is ignored while in flight
      result.current.onAccept?.()
    })

    await waitFor(() => {
      expect(mocks.toastApiError).not.toHaveBeenCalled()
      expect(pushInboxHref).toHaveBeenCalledWith("/c/me/threads/wt-triage-1", expect.any(Function))
      expect(mocks.sendWorkTurnLocalFirst).toHaveBeenCalledOnce()
    })

    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/work/threads", expect.objectContaining({ method: "POST" }))
    expect(closeInbox).toHaveBeenCalledOnce()
    expect(cancelPendingNavigation).toHaveBeenCalledOnce()
    expect(invalidateReplyJump).toHaveBeenCalledOnce()
    expect(mocks.acceptMessageIntent).toHaveBeenCalledOnce()
    expect(mocks.startOptimisticWorkLiveTurn).toHaveBeenCalledOnce()
    expect(mocks.settleWorkOptimisticLiveTurn).toHaveBeenCalledOnce()
    expect(mocks.captureWorkbenchFirstHumanMessage).toHaveBeenCalledOnce()
    expect(result.current.available).toBe(false)

    const sendCall = mocks.sendWorkTurnLocalFirst.mock.calls[0]![1] as { content: string; ownerHandle?: string }
    expect(sendCall.ownerHandle).toBe("Maya#1001")
    expect(sendCall.content).toContain("- /.dm/Aria#1024 (3 unread, after #9)")
    expect(sendCall.content).toContain("- /Alook#5620/channel-1 (2 unread)")
  })

  it("handles create failure before navigation and rolls back optimistic send if Turn 1 fails after navigation", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    queryClient.setQueryData(communityKeys.bots(), { bots: [] })

    // 1) Failure before navigation
    mocks.apiFetch.mockRejectedValueOnce(new Error("Server busy"))
    const closeInbox = vi.fn()
    const { result } = renderHook(
      () => useInboxTriageController({
        queryClient,
        viewerId: "viewer-1",
        inboxOpen: true,
        closeInbox,
        cancelPendingNavigation: vi.fn(),
        invalidateReplyJump: vi.fn(),
        pushInboxHref: vi.fn(),
        unreadFeed: makeUnreadServer(8),
        unreadDms: [],
        unreadWorkThreads: [],
        todos: [],
        dms: [],
      }),
      { wrapper: createWrapper(queryClient) },
    )

    act(() => { result.current.onAccept?.() })
    await waitFor(() => {
      expect(result.current.pending).toBe(false)
      expect(result.current.error).toBe("Server busy")
    })
    expect(closeInbox).not.toHaveBeenCalled()
    expect(mocks.toastApiError).toHaveBeenCalled()

    // 2) Failure after navigation rolls back optimistic turn
    const createdThread: WorkThreadSummary = {
      channelId: "wt-fail-2",
      projectId: null,
      machineId: "mach-1",
      cwd: null,
      gitBranch: null,
      title: INBOX_TRIAGE_THREAD_TITLE,
      runtime: "claude",
      model: null,
      effort: null,
      status: "idle",
      activeTurnId: null,
      externalSessionId: null,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      lastMessageAt: null,
      createdAt: "2026-12-18T10:00:00.000Z",
      updatedAt: "2026-12-18T10:00:00.000Z",
    }
    mocks.apiFetch.mockResolvedValueOnce({ thread: createdThread })
    mocks.sendWorkTurnLocalFirst.mockRejectedValueOnce(new Error("Daemon unreachable"))

    const { todosByChannel } = groupInboxTodos([])
    const entries = buildInboxUnreadEntries({
      workThreads: [],
      todos: [],
      dms: [],
      servers: makeUnreadServer(8),
      todosByChannel,
    })

    await expect(
      launchInboxTriageWorkThread({
        queryClient,
        viewerId: "viewer-1",
        machine: makeMachine(),
        unreadEntries: entries,
        onNavigateToThread: vi.fn(),
      }),
    ).rejects.toThrow("Daemon unreachable")
    expect(mocks.rollbackWorkChannelOptimisticSend).toHaveBeenCalledOnce()
  })
})
