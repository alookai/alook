import { forwardRef, useEffect, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { EditorContent } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as rawRender, waitFor } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"
import type { ComposerHandle } from "@/components/community/messages/composer/composer-types"
import { useComposerController } from "@/components/community/messages/composer/use-composer-controller"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { resetComposerAttachmentSessionsForTest } from "@/lib/community/messages/composer-attachment-session"
import { tid } from "@/lib/community/testids"
import { handleTypingStart, handleTypingStop } from "@/lib/community/ws/typing-events"
import { clearWorkUndoAction, scheduleWorkUndoAction } from "@/lib/community/work/work-undo"
import {
  applyLocalWorkTurnDone,
  applyWorkStreamEvent,
  getWorkPendingTerminalTurns,
  patchWorkLiveTurnMeta,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import { MessageListSelectModeContext, useMessageBlockActions } from "@/components/community/messages/markdown/message-block-action-bar"
import { enqueueWorkThreadPromptRestore } from "@/stores/community/work-prompt-restore"
import { WorkThreadView } from "./work-thread-view"
import { useWorkTurnRetry } from "./work-turn-retry-context"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  sendTurn: vi.fn(),
  dequeuePrompt: vi.fn(),
  respondInput: vi.fn(),
  stopThread: vi.fn(),
  updateThread: vi.fn(),
  updateThreadAsync: vi.fn(),
  updateProject: vi.fn(),
  deleteThread: vi.fn(),
  uploadFile: vi.fn(),
  toggleReaction: vi.fn(),
  addReaction: vi.fn(),
  deleteMessage: vi.fn(),
  toast: vi.fn(),
  toastDismiss: vi.fn(),
  toastError: vi.fn(),
  navigatePath: vi.fn(),
  openProfile: vi.fn(),
  channelMembersCalls: [] as Array<{ channelId: string; enabled: boolean }>,
  channelMembers: [] as Array<{
    id: string
    userId: string
    name: string
    discriminator: string
    avatar: string
    avatarVersion: number
    status: "online" | "offline"
    statusEmoji?: string | null
    statusText?: string | null
    sub: string
    role: "owner" | "admin" | "member" | null
    source: "explicit" | "server"
    isCreator: boolean
    kind?: "human" | "bot"
  }>,
  machineStatus: "online" as "online" | "offline",
  wsStatus: "connected" as "connected" | "reconnecting" | "failed",
  messages: [] as Array<{
    id: string
    seq?: number
    authorId?: string
    authorName?: string
    content?: string
    failed?: boolean
    type?: string
    deletedAt?: string | null
    createdAt?: string
    clientNonce?: string
    attachments?: Array<{ id?: string; name: string; url: string; contentType?: string; sizeBytes?: number; kind: "file" | "image"; size?: string }>
    workTurn?: { turnId: string; runtime: string; status?: "completed" | "interrupted" | "failed"; error?: string | null; blocks?: unknown[] }
  }>,
  bots: [] as Array<{
    id: string
    name: string
    discriminator?: string
    description: string
    image: string | null
    avatarVersion: number
    machineId: string
    runtime: string
    modelName: string | null
    reasoningEffort: null
    runtimeConfigRevision: number
    isActive?: boolean
    presence?: "online" | "offline"
  }>,
  composerContext: null as string | null,
  composerMembers: [] as Array<{ id: string; userId: string; name: string; discriminator: string }>,
  threads: [] as WorkThreadSummary[],
  lastSubmit: null as null | ((markdown: string, attachments?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => boolean),
  surfaceRenderCount: 0,
  runtimeBarRenderCount: 0,
  composerRenderCount: 0,
  composerMountCount: 0,
  mountRealAccessoryRail: false,
  renderHero: false,
  dmLoading: false,
  dmHistoryStartKnown: true,
  latestMessageListProps: null as null | {
    typingScope?: string
    historyStartKnown?: boolean
    hero?: React.ReactNode
    onToggleReaction?: (messageId: string, emoji: string) => void
    onReact?: (messageId: string, emoji: string) => void
    resolveUserName?: (userId: string) => string
  },
  useRealComposerController: false,
  useRealComposerAutoFocus: false,
  latestComposerController: null as ReturnType<typeof useComposerController> | null,
  readSnapshot: null as { channelId: string; lastReadMessageId: string | null; lastReadSeq: number; lastReadAt: string | null } | null,
  readSnapshotFetching: false,
  entryBoundaryPending: false,
  timelineReadObserver: vi.fn(),
  latestResolveExtraQuotableMessage: null as null | ((messageId: string) => { id: string; authorName: string; content: string } | undefined),
  botsQueryOverride: null as null | { isPending?: boolean; isError?: boolean; isFetching?: boolean; profilesPending?: boolean; refetch?: ReturnType<typeof vi.fn> },
  lastMentionCandidates: undefined as undefined | { loading: boolean; failed: boolean; retry?: () => void },
}))

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
  }
})

vi.mock("sonner", () => {
  const toastFn = Object.assign(
    (...args: unknown[]) => mocks.toast(...args),
    {
      dismiss: (...args: unknown[]) => mocks.toastDismiss(...args),
      error: (...args: unknown[]) => mocks.toastError(...args),
    },
  )
  return { toast: toastFn }
})

function runningThread(overrides: Partial<WorkThreadSummary> = {}): WorkThreadSummary {
  return {
    channelId: "ch_wt_1",
    title: "Fix mobile jump",
    projectId: "proj_1",
    machineId: "m_1",
    cwd: "~/work/alook",
    gitBranch: "fix/scroll",
    runtime: "codex",
    model: "gpt-5.4",
    effort: "high",
    status: "running",
    activeTurnId: "turn_live",
    lastError: null,
    lastMessageAt: "2026-12-12T08:00:00.000Z",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    ...overrides,
  }
}

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u_owner", email: "owner@alook.ai" }),
}))
vi.mock("@/contexts/view-activity", () => ({
  useConversationActivity: () => true,
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop", useIsMobile: () => false }))
vi.mock("@/stores/community", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/community")>()
  return {
    ...actual,
    useUiHandlers: () => ({
      previewImage: vi.fn(),
      previewAttachment: vi.fn(),
      openProfile: mocks.openProfile,
      goBackMobile: vi.fn(),
      navigatePath: mocks.navigatePath,
    }),
  }
})
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [{ id: "m_1", displayName: "mac-studio", status: mocks.machineStatus, availableRuntimes: [{ id: "codex", status: "healthy" }] }],
  }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mocks.bots,
    profilesPending: false,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    ...mocks.botsQueryOverride,
  }),
}))
vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: (channelId: string, enabled = true) => {
    mocks.channelMembersCalls.push({ channelId, enabled })
    return {
      members: enabled ? mocks.channelMembers : [],
      loading: false,
      failed: false,
      refetch: vi.fn(),
    }
  },
}))
vi.mock("@/hooks/community/use-runtime-models", () => ({
  useRuntimeModels: () => {
    mocks.runtimeBarRenderCount += 1
    return { isPending: false, error: null, onOpenChange: vi.fn(), retry: vi.fn() }
  },
}))
vi.mock("@/hooks/community/use-messages", () => ({
  useDmMessages: () => ({
    messages: mocks.messages,
    isLoading: mocks.dmLoading,
    isFetching: false,
    isPending: false,
    isError: false,
    hasMore: false,
    historyStartKnown: mocks.dmHistoryStartKnown,
    isFetchingOlder: false,
    hasMoreNewer: false,
    isFetchingNewer: false,
    presentPending: false,
    readSnapshot: mocks.readSnapshot,
    readSnapshotFetching: mocks.readSnapshotFetching,
    entryBoundaryPending: mocks.entryBoundaryPending,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-read-observer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-read-observer")>()
  return {
    ...actual,
    useTimelineReadObserver: (...args: Parameters<typeof actual.useTimelineReadObserver>) => {
      mocks.timelineReadObserver(...args)
      return actual.useTimelineReadObserver(...args)
    },
  }
})
vi.mock("@/hooks/community/mutations", () => ({
  useUploadFile: () => ({ mutateAsync: mocks.uploadFile }),
  useToggleReactionApi: () => mocks.toggleReaction,
  useAddReactionApi: () => mocks.addReaction,
  useDeleteMessage: () => ({ mutateAsync: mocks.deleteMessage }),
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: vi.fn(),
  communityWsUnsubscribe: vi.fn(),
}))
vi.mock("@/components/community/channels/conversation-surface", () => ({
  ConversationSurface: function MockConversationSurface({
    header,
    messageListProps,
    footer,
    sidePanel,
  }: {
    header: React.ReactNode
    messageListProps?: {
      alignTop?: boolean
      historyStartKnown?: boolean
      hero?: React.ReactNode
      trailingContent?: React.ReactNode
      messages?: Array<{ id: string }>
      resolveExtraQuotableMessage?: (messageId: string) => { id: string; authorName: string; content: string } | undefined
      typingScope?: string
      onToggleReaction?: (messageId: string, emoji: string) => void
      onReact?: (messageId: string, emoji: string) => void
      resolveUserName?: (userId: string) => string
    }
    footer: React.ReactNode
    sidePanel?: React.ReactNode
  }) {
    const retryCtx = useWorkTurnRetry()
    mocks.surfaceRenderCount += 1
    useEffect(() => {
      mocks.latestResolveExtraQuotableMessage = messageListProps?.resolveExtraQuotableMessage ?? null
      mocks.latestMessageListProps = messageListProps ?? null
    })
    return (
      <div
        data-testid="mock-conversation-surface"
        data-align-top={String(Boolean(messageListProps?.alignTop))}
        data-typing-scope={messageListProps?.typingScope ?? ""}
      >
        {header}
        {mocks.renderHero && messageListProps?.hero}
        {messageListProps?.messages?.map((m) => (
          <div key={m.id} data-testid={`mock-msg-${m.id}`}>
            {retryCtx?.retryableMessageId === m.id && (
              <button
                type="button"
                data-testid={`mock-persisted-retry-${m.id}`}
                disabled={retryCtx.disabled}
                onClick={retryCtx.onRetry}
              >
                Retry persisted
              </button>
            )}
          </div>
        ))}
        {messageListProps?.trailingContent}
        {mocks.mountRealAccessoryRail && (
          <ComposerAccessoryRail
            typingScope={messageListProps?.typingScope}
            resolveUserName={messageListProps?.resolveUserName}
            scrollCount={0}
            scrollMode="scroll"
            onScroll={() => {}}
          />
        )}
        {footer}
        {sidePanel}
      </div>
    )
  },
}))
vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({ text, onOpenProfile }: { text: string; onOpenProfile?: (userId: string) => void }) => {
    const blockActions = useMessageBlockActions()
    return (
      <div
        data-block-actions-enabled={String(blockActions.enabled)}
        data-has-quote-block={String(Boolean(blockActions.onQuoteBlock))}
        data-has-open-profile={String(Boolean(onOpenProfile))}
      >
        {text}
      </div>
    )
  },
}))
const RealComposerControllerHarness = forwardRef<
  ComposerHandle,
  {
    channel: string
    placeholder?: string
    draftKey?: string
    autoFocus?: boolean
    shouldAutoFocus?: () => boolean
    onAcceptSend: (md: string, atts?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => boolean
  }
>(function RealComposerControllerHarness({
  channel,
  placeholder,
  draftKey,
  autoFocus,
  shouldAutoFocus,
  onAcceptSend,
}, ref) {
  const ctrl = useComposerController(
    {
      channel,
      context: "dm",
      members: [],
      sendContract: "accepted",
      hideAttach: false,
      autoFocus: mocks.useRealComposerAutoFocus ? Boolean(autoFocus) : false,
      shouldAutoFocus,
      draftKey,
      placeholder,
      onAcceptSend,
    },
    ref,
  )
  useEffect(() => {
    mocks.latestComposerController = ctrl
  }, [ctrl])
  return (
    <div data-testid="mock-composer" data-channel={channel} data-placeholder={placeholder}>
      <EditorContent editor={ctrl.editor} />
      <input
        type="file"
        multiple
        data-testid="real-composer-file-input"
        ref={ctrl.fileInputRef}
        onChange={ctrl.onFileSelect}
      />
      <div data-testid="real-composer-attachments">
        {ctrl.pendingFiles.map((file) => (
          <span key={file.draftId ?? file.file.name} data-testid={`real-composer-attachment-${file.file.name}`}>
            {file.file.name}
          </span>
        ))}
      </div>
      <button type="button" data-testid="real-composer-send" onClick={ctrl.onSend}>Send</button>
    </div>
  )
})

vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: forwardRef<
    ComposerHandle,
    {
      channel: string
      context?: string
      members?: Array<{ id: string; userId: string; name: string; discriminator: string }>
      mentionCandidates?: { loading: boolean; failed: boolean; retry?: () => void }
      placeholder?: string
      draftKey?: string
      hideAttach?: boolean
      autoFocus?: boolean
      shouldAutoFocus?: () => boolean
      onAcceptSend: (md: string, atts?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => boolean
    }
  >(function MockComposer(
    {
      channel,
      context,
      members,
      mentionCandidates,
      placeholder,
      draftKey,
      hideAttach,
      autoFocus,
      shouldAutoFocus,
      onAcceptSend,
    },
    ref,
  ) {
    useEffect(() => {
      mocks.composerMountCount += 1
    }, [])
    useEffect(() => {
      mocks.lastMentionCandidates = mentionCandidates
    }, [mentionCandidates])
    useEffect(() => {
      mocks.composerRenderCount += 1
      mocks.lastSubmit = onAcceptSend
      mocks.composerContext = context ?? null
      mocks.composerMembers = members ?? []
    })
    if (mocks.useRealComposerController) {
      return (
        <RealComposerControllerHarness
          ref={ref}
          channel={channel}
          placeholder={placeholder}
          draftKey={draftKey}
          autoFocus={autoFocus}
          shouldAutoFocus={shouldAutoFocus}
          onAcceptSend={onAcceptSend}
        />
      )
    }
    return (
      <div
        data-testid="mock-composer"
        data-channel={channel}
        data-placeholder={placeholder}
        data-hide-attach={String(Boolean(hideAttach))}
      />
    )
  }),
}))
vi.mock("@/hooks/community/use-work-threads", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-work-threads")>("@/hooks/community/use-work-threads")
  return {
    ...actual,
    useWorkThreadChannelSubscription: vi.fn(),
    useWorkWsConnectionStatus: () => mocks.wsStatus,
    useWorkThreads: () => ({
      isPending: false,
      isFetching: false,
      isError: false,
      refetch: vi.fn(),
      data: {
        projects: [],
        threads: mocks.threads,
      },
    }),
    useSendWorkTurn: () => ({ mutateAsync: mocks.sendTurn }),
    useDequeueWorkPrompt: () => ({ mutate: mocks.dequeuePrompt }),
    useRespondWorkInput: () => ({ isPending: false, mutateAsync: mocks.respondInput }),
    useStopWorkThread: () => ({ isPending: false, mutate: mocks.stopThread }),
    useUpdateWorkThread: () => ({ mutate: mocks.updateThread, mutateAsync: mocks.updateThreadAsync }),
    useUpdateWorkProject: () => ({ mutate: mocks.updateProject }),
    useDeleteWorkThread: () => ({ mutate: mocks.deleteThread }),
  }
})

let activeQueryClient: QueryClient | null = null
let activeRegistry: ReturnType<typeof createCommunityDbRegistry> | null = null

function render(ui: ReactElement) {
  const queryClient = activeQueryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = activeRegistry ?? createCommunityDbRegistry(queryClient, "u_owner")
  activeQueryClient = queryClient
  activeRegistry = registry
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={queryClient}>
      <CommunityDbProvider registry={registry}>{node}</CommunityDbProvider>
    </QueryClientProvider>
  )
  const result = rawRender(wrap(ui))
  return {
    ...result,
    rerender: (nextUi: ReactElement) => result.rerender(wrap(nextUi)),
  }
}

describe("WorkThreadView (Route B)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkStreamStore()
    resetComposerAttachmentSessionsForTest()
    clearWorkUndoAction()
    mocks.apiFetch.mockResolvedValue({ live: null })
    mocks.lastSubmit = null
    mocks.machineStatus = "online"
    mocks.readSnapshot = null
    mocks.readSnapshotFetching = false
    mocks.entryBoundaryPending = false
    mocks.wsStatus = "connected"
    mocks.messages = []
    mocks.bots = []
    mocks.channelMembersCalls = []
    mocks.channelMembers = []
    mocks.composerContext = null
    mocks.composerMembers = []
    mocks.threads = [runningThread()]
    mocks.surfaceRenderCount = 0
    mocks.runtimeBarRenderCount = 0
    mocks.composerRenderCount = 0
    mocks.composerMountCount = 0
    mocks.mountRealAccessoryRail = false
    mocks.renderHero = false
    mocks.dmLoading = false
    mocks.dmHistoryStartKnown = true
    mocks.latestMessageListProps = null
    mocks.useRealComposerController = false
    mocks.useRealComposerAutoFocus = false
    mocks.latestComposerController = null
    mocks.latestResolveExtraQuotableMessage = null
  })

  afterEach(async () => {
    if (activeRegistry) {
      await activeRegistry.cleanup()
      activeRegistry = null
    }
    if (activeQueryClient) {
      activeQueryClient.clear()
      activeQueryClient = null
    }
  })

  it("mounts ConversationSurface, streams live turn, stops running turn, supports steer/queue, and uploads attachments via useUploadFile", async () => {
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_live",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Streaming live token…" },
    })

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const surface = view.getByTestId("mock-conversation-surface")
    expect(surface).toBeInTheDocument()
    expect(surface).toHaveAttribute("data-align-top", "true")
    expect(view.getByText("Streaming live token…")).toBeInTheDocument()
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Send a follow-up while it's working…")

    const stopButton = view.getByTestId("work-thread-stop-button")
    expect(stopButton.closest("header")).toBeTruthy()
    expect(stopButton.closest('[data-slot="work-thread-runtime-bar"]')).toBeNull()
    expect(view.queryByTestId("work-send-mode-select")).toBeNull()
    fireEvent.click(stopButton)
    expect(mocks.stopThread).toHaveBeenCalledWith("ch_wt_1", expect.any(Object))

    const file = new File(["img"], "shot.png", { type: "image/png" })
    const thumbnailBlob = new Blob(["jpg"], { type: "image/jpeg" })
    mocks.uploadFile.mockResolvedValueOnce({ id: "att_1" })
    mocks.sendTurn.mockRejectedValueOnce(new Error("transient"))
    mocks.sendTurn.mockResolvedValueOnce({})

    await act(async () => {
      expect(mocks.lastSubmit?.("Check shot", [{ file, thumbnailBlob, width: 640, height: 480 }], undefined, { inferredReplyToId: "m_prev" })).toBe(true)
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(1))
    const firstNonce = (mocks.sendTurn.mock.calls[0]?.[0] as { clientNonce?: string })?.clientNonce
    expect(firstNonce).toBeTruthy()

    await act(async () => {
      expect(mocks.lastSubmit?.("Check shot", [{ file, thumbnailBlob, width: 640, height: 480 }], undefined, { inferredReplyToId: "m_prev" })).toBe(true)
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(2))
    expect(mocks.uploadFile).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith({
      channelId: "ch_wt_1",
      content: "Check shot",
      clientNonce: firstNonce,
      mode: "steer",
      attachments: ["att_1"],
      attachmentRefs: [{ id: "att_1", filename: "shot.png", contentType: "image/png", size: 3 }],
      replyToId: "m_prev",
    })

    // Offline machine routes follow-up prompt automatically with mode: "queue" (no manual Steer/Queue switcher)
    mocks.machineStatus = "offline"
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Queue follow-up prompt…")
    mocks.sendTurn.mockResolvedValueOnce({})
    await act(async () => {
      expect(mocks.lastSubmit?.("Run lint next")).toBe(true)
      await Promise.resolve()
    })
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(3))
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Run lint next",
        mode: "queue",
      }),
    )
  })

  it("preserves live turn blocks and shows a quiet banner when machine is offline or WS is reconnecting", async () => {
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_live",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Preserved live output" },
    })
    mocks.machineStatus = "offline"

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByText("Preserved live output")).toBeInTheDocument()
    const offlineBanner = view.getByTestId("work-connection-banner")
    expect(offlineBanner).toHaveTextContent("mac-studio is offline — live session preserved until reconnect")
    expect(offlineBanner.classList.contains("items-start")).toBe(true)
    expect(offlineBanner.classList.contains("sm:items-center")).toBe(true)
    const offlineSpan = offlineBanner.querySelector("span")!
    expect(offlineSpan.classList.contains("truncate")).toBe(false)
    expect(offlineSpan.classList.contains("sm:truncate")).toBe(true)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Queue follow-up prompt…")

    mocks.machineStatus = "online"
    mocks.readSnapshot = null
    mocks.readSnapshotFetching = false
    mocks.entryBoundaryPending = false
    mocks.wsStatus = "reconnecting"
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByText("Preserved live output")).toBeInTheDocument()
    const reconnectingBanner = view.getByTestId("work-connection-banner")
    expect(reconnectingBanner).toHaveTextContent("Reconnecting to live session…")
    const reconnectingSpan = reconnectingBanner.querySelector("span")!
    expect(reconnectingSpan.classList.contains("truncate")).toBe(false)
    expect(reconnectingSpan.classList.contains("sm:truncate")).toBe(true)
  })

  it("suppresses approval cards while rendering waiting_input cards for question (multi-select + custom) and plan, and wires respond API", async () => {
    mocks.respondInput.mockResolvedValue({ ok: true })

    // 1. Approval pendingInput is suppressed (no permission card UI)
    mocks.threads = [
      runningThread({
        status: "waiting_input",
        pendingInput: {
          requestId: "req_approval",
          turnId: "turn_live",
          kind: "approval",
          title: "Allow running tests?",
          toolName: "Bash",
          target: "pnpm test",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ],
          createdAt: "2026-12-12T08:00:02.000Z",
        },
      }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-pending-input-card")).toBeNull()
    expect(view.queryByTestId("work-header-waiting-badge")).toBeNull()

    // 2. Question card (multi-select submission without duplicate card input, plus real Composer routing for free-text answer)
    mocks.threads = [
      runningThread({
        status: "waiting_input",
        pendingInput: {
          requestId: "req_question",
          turnId: "turn_live",
          kind: "question",
          title: "Which targets should we update?",
          options: [
            { id: "web", label: "Web UI", description: "Next.js client" },
            { id: "mobile", label: "Mobile", description: "iOS and Android" },
          ],
          allowFreeText: true,
          createdAt: "2026-12-12T08:00:05.000Z",
        },
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-pending-input-card")).toHaveAttribute("data-kind", "question")
    expect(view.queryByTestId("work-pending-input-text")).toBeNull()
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Type your answer…")
    fireEvent.click(view.getByTestId("work-pending-option-web"))
    fireEvent.click(view.getByTestId("work-pending-option-mobile"))
    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-submit-button"))
    })
    expect(mocks.respondInput).toHaveBeenLastCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_question",
      turnId: "turn_live",
      optionId: "web",
      text: "Web UI\nMobile",
    })

    // 3. Plan card: ZERO duplicate input inside card; real bottom Composer routes free-text feedback directly to respondInput
    mocks.threads = [
      runningThread({
        status: "waiting_input",
        pendingInput: {
          requestId: "req_plan",
          turnId: "turn_live",
          kind: "plan",
          title: "Ready to execute Phase 2 plan",
          description: "Updates sidebar and composer controls.",
          options: [
            { id: "approve", label: "Approve plan", style: "primary" },
            { id: "reject", label: "Reject", style: "danger" },
          ],
          allowFreeText: true,
          createdAt: "2026-12-12T08:00:10.000Z",
        },
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-pending-input-card")).toHaveAttribute("data-kind", "plan")
    expect(view.queryByTestId("work-pending-input-text")).toBeNull()
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Request plan changes…")
    await act(async () => {
      expect(mocks.lastSubmit?.("Keep existing testids")).toBe(true)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(mocks.respondInput).toHaveBeenLastCalledWith({
        channelId: "ch_wt_1",
        requestId: "req_plan",
        turnId: "turn_live",
        approved: false,
        text: "Keep existing testids",
      })
    })
  })

  it("default-collapses queued prompts and subagents into slim chips and expands with dequeue action", () => {
    mocks.threads = [
      runningThread({
        sessionPhase: "compacting",
        subagents: [
          { id: "sub_1", label: "Researcher", status: "running", detail: "Inspecting store" },
          { id: "sub_2", label: "Verifier", status: "completed", detail: "Checks green" },
        ],
        queuedPrompts: [
          { id: "q_1", content: "Then update docs", createdAt: "2026-12-12T08:01:00.000Z" },
        ],
      }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    expect(view.getByTestId("work-live-status")).toHaveTextContent("Summarizing context…")
    // Zero-height absolute bottom-full overlay eliminates streaming CLS while trailing spacer prevents message occlusion
    const footerOverlay = view.container.querySelector('[data-slot="work-footer-overlay"]')!
    expect(footerOverlay).toBeTruthy()
    expect(footerOverlay.className).toContain("absolute")
    expect(footerOverlay.className).toContain("bottom-full")
    expect(footerOverlay.className).toContain("h-0")
    expect(footerOverlay.className).toContain("flex-col")
    expect(footerOverlay.className).toContain("justify-end")
    expect(view.container.querySelector('[data-slot="work-footer-tray-spacer"]')).toBeTruthy()

    // Default-collapsed: both Subagents and Queued show opaque slim toggle chips without mounting scrollable tray wrapper yet
    const chipsRow = view.container.querySelector('[data-slot="work-footer-tray-chips"]')!
    expect(chipsRow).toBeTruthy()
    expect(chipsRow.parentElement).toBe(footerOverlay)
    expect(view.container.querySelector('[data-slot="work-footer-trays"]')).toBeNull()
    const subagentsToggle = view.getByTestId("work-subagents-toggle")
    const queuedToggle = view.getByTestId("work-queued-toggle")
    expect(subagentsToggle.compareDocumentPosition(queuedToggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(subagentsToggle.className).toContain("bg-card")
    expect(subagentsToggle.className).toContain("dark:bg-card")
    expect(queuedToggle.className).toContain("bg-card")
    expect(queuedToggle.className).toContain("dark:bg-card")
    expect(queuedToggle).toHaveAttribute("aria-expanded", "false")
    expect(queuedToggle).toHaveTextContent("Queued")
    expect(queuedToggle).toHaveTextContent("1")
    expect(subagentsToggle).toHaveAttribute("aria-expanded", "false")
    expect(subagentsToggle).toHaveTextContent("2 agents · 1 running")
    expect(view.queryByTestId("work-queued-prompts")).toBeNull()
    expect(view.queryByTestId("work-live-subagents")).toBeNull()

    // Expanding Subagents mounts ScrollArea max-h-[42vh] with scroll-fade-y scroll-fade-4 ABOVE chips row
    fireEvent.click(subagentsToggle)
    const footerTrays = view.container.querySelector('[data-slot="work-footer-trays"]')!
    const footerViewport = view.getByTestId("work-footer-trays-viewport")
    expect(footerTrays).toBeTruthy()
    expect(footerTrays.parentElement).toBe(footerOverlay)
    expect(footerTrays.compareDocumentPosition(chipsRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(footerViewport.className).toContain("max-h-[42vh]")
    expect(footerViewport.className).toContain("overflow-y-auto")
    expect(footerViewport.className).toContain("scroll-fade-y")
    expect(footerViewport.className).toContain("scroll-fade-4")
    const subagentsList = view.getByTestId("work-live-subagents")
    expect(footerTrays.contains(subagentsList)).toBe(true)
    expect(subagentsList.closest('[data-slot="card"]')?.classList.contains("alook-work-tray-unfold")).toBe(true)
    expect(view.getByTestId("work-subagent-sub_1")).toHaveTextContent("Researcher")
    expect(view.getByTestId("work-subagent-sub_2")).toHaveTextContent("Verifier")

    // Expanding Queued reveals numbered prompts + GPU unfold continuity class + compact 32px mobile rows
    fireEvent.click(queuedToggle)
    const queuedCard = view.getByTestId("work-queued-prompts")
    expect(footerTrays.contains(queuedCard)).toBe(true)
    expect(queuedCard.classList.contains("alook-work-tray-unfold")).toBe(true)
    const queuedRow = view.getByTestId("work-queued-prompt-q_1")
    expect(queuedRow).toHaveTextContent("Then update docs")
    expect(queuedRow.classList.contains("min-h-8")).toBe(true)
    expect(queuedRow.classList.contains("sm:min-h-7")).toBe(true)
    const removeBtn = view.getByTestId("work-queued-remove-q_1")
    expect(removeBtn.classList.contains("size-7")).toBe(true)
    expect(removeBtn.classList.contains("sm:size-5")).toBe(true)

    fireEvent.click(removeBtn)
    expect(mocks.dequeuePrompt).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", queueId: "q_1" },
      expect.any(Object),
    )
  })

  it("suppresses ghost live row when activeTurnId is already persisted and invokes onDeleted on remote removal", () => {
    mocks.messages = [{ id: "m_done", content: "Done", workTurn: { turnId: "turn_live", runtime: "codex" } }]
    const onDeleted = vi.fn()
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={onDeleted} />)
    expect(view.queryByTestId("work-live-turn")).toBeNull()

    mocks.threads = []
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={onDeleted} />)
    expect(onDeleted).toHaveBeenCalledTimes(1)
  })

  it("invokes onColdEntryMissing when cold-entering a missing thread", () => {
    mocks.threads = []
    const onDeleted = vi.fn()
    const onColdEntryMissing = vi.fn()
    render(
      <WorkThreadView
        channelId="ch_wt_missing"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    expect(onColdEntryMissing).toHaveBeenCalledTimes(1)
    expect(onDeleted).not.toHaveBeenCalled()
  })

  it("blocks synchronous double-click on pending input, restores controls on rejection, and infers approved:false for reject_once", async () => {
    let resolveFirst!: (val: { ok: boolean }) => void
    mocks.respondInput.mockImplementationOnce(
      () => new Promise<{ ok: boolean }>((resolve) => { resolveFirst = resolve }),
    )

    mocks.threads = [
      runningThread({
        status: "waiting_input",
        pendingInput: {
          requestId: "req_double",
          turnId: "turn_live",
          kind: "plan",
          title: "Run deploy script?",
          options: [
            { id: "approve_once", label: "Approve once", style: "primary" },
            { id: "reject_once", label: "Reject once", style: "default" },
          ],
          createdAt: "2026-12-12T08:00:02.000Z",
        },
      }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-header-waiting-badge")).toHaveTextContent("Needs input")

    const rejectBtn = view.getByTestId("work-pending-option-reject_once")
    const approveBtn = view.getByTestId("work-pending-option-approve_once")

    // Synchronous double-click fires respondInput strictly once and only clicked button shows "Sending…"
    fireEvent.click(rejectBtn)
    fireEvent.click(rejectBtn)
    expect(mocks.respondInput).toHaveBeenCalledTimes(1)
    expect(mocks.respondInput).toHaveBeenCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_double",
      turnId: "turn_live",
      optionId: "reject_once",
      approved: false,
    })
    expect(rejectBtn).toHaveTextContent("Sending…")
    expect(approveBtn).toHaveTextContent("Approve once")

    await act(async () => {
      resolveFirst({ ok: true })
    })

    // Rejection restores controls and allows retry
    mocks.respondInput.mockRejectedValueOnce(new Error("network blip"))
    mocks.respondInput.mockResolvedValueOnce({ ok: true })
    mocks.threads = [
      runningThread({
        status: "waiting_input",
        pendingInput: {
          requestId: "req_retry",
          turnId: "turn_live",
          kind: "plan",
          title: "Retry check?",
          options: [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny_once", label: "Deny once", style: "default" },
          ],
          createdAt: "2026-12-12T08:00:08.000Z",
        },
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-option-deny_once"))
    })
    expect(view.getByTestId("work-pending-option-deny_once")).not.toBeDisabled()

    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-option-deny_once"))
    })
    expect(mocks.respondInput).toHaveBeenCalledTimes(3)
    expect(mocks.respondInput).toHaveBeenLastCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_retry",
      turnId: "turn_live",
      optionId: "deny_once",
      approved: false,
    })
  })

  it("tracks concurrent queued prompt removals independently via removingIds", () => {
    const callbacks = new Map<string, () => void>()
    mocks.dequeuePrompt.mockImplementation((input: { queueId: string }, opts?: { onSettled?: () => void }) => {
      if (opts?.onSettled) callbacks.set(input.queueId, opts.onSettled)
    })
    mocks.threads = [
      runningThread({
        queuedPrompts: [
          { id: "q_1", content: "First queued", createdAt: "2026-12-12T08:01:00.000Z" },
          { id: "q_2", content: "Second queued", createdAt: "2026-12-12T08:01:05.000Z" },
        ],
      }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    fireEvent.click(view.getByTestId("work-queued-toggle"))
    fireEvent.click(view.getByTestId("work-queued-remove-q_1"))
    fireEvent.click(view.getByTestId("work-queued-remove-q_2"))
    expect(view.getByTestId("work-queued-remove-q_1")).toBeDisabled()
    expect(view.getByTestId("work-queued-remove-q_2")).toBeDisabled()

    act(() => {
      callbacks.get("q_1")?.()
    })
    expect(view.getByTestId("work-queued-remove-q_1")).not.toBeDisabled()
    expect(view.getByTestId("work-queued-remove-q_2")).toBeDisabled()

    act(() => {
      callbacks.get("q_2")?.()
    })
    expect(view.getByTestId("work-queued-remove-q_2")).not.toBeDisabled()
  })

  it("keeps archive undo working via toast Undo and Ctrl+Z after WorkThreadView unmounts within 5s", async () => {
    mocks.toast.mockImplementation((_label: string, opts?: { action?: { onClick?: () => void } }) => {
      void opts
      return "toast_undo_1"
    })
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.()
    })
    mocks.updateThreadAsync.mockResolvedValue({})

    // 1. Archive -> unmount -> Ctrl+Z restores thread via mutateAsync
    const view1 = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(view1.getByLabelText("Thread actions"))
    fireEvent.click(view1.getByText("Archive thread"))
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", archived: true },
      expect.any(Object),
    )

    view1.unmount()
    await act(async () => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
      await Promise.resolve()
    })
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_wt_1", archived: false })
    expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/threads/ch_wt_1")

    // 2. Archive -> unmount -> toast Undo button click restores thread and surfaces errors via .catch without navigating
    mocks.navigatePath.mockClear()
    let lastUndoClick: (() => void) | undefined
    mocks.toast.mockImplementation((_label: string, opts?: { action?: { onClick?: () => void } }) => {
      lastUndoClick = opts?.action?.onClick
      return "toast_undo_2"
    })
    mocks.updateThreadAsync.mockRejectedValueOnce(new Error("restore failed"))
    const view2 = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    fireEvent.click(view2.getByLabelText("Thread actions"))
    fireEvent.click(view2.getByText("Archive thread"))
    view2.unmount()

    expect(lastUndoClick).toBeTypeOf("function")
    await act(async () => {
      lastUndoClick?.()
      await Promise.resolve()
    })
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_wt_1", archived: false })
    expect(mocks.toastDismiss).toHaveBeenCalledWith("toast_undo_2")
    expect(mocks.toastError).toHaveBeenCalled()
    expect(mocks.navigatePath).not.toHaveBeenCalled()
  })

  it("keeps Composer channel prop stable on channelId across Turn 1 auto-title rename", () => {
    mocks.threads = [runningThread({ title: "New thread", status: "idle", activeTurnId: null })]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-channel", "ch_wt_1")

    // Turn 1 auto-title arrives while composer is mounted
    mocks.threads = [runningThread({ title: "Investigate mobile scroll jump", status: "running", activeTurnId: "turn_1" })]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-channel", "ch_wt_1")
  })

  it("renders local terminal work:turn_done immediately with unlocked composer and atomically hides it when cloud message lands", () => {
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    applyLocalWorkTurnDone("ch_wt_1", {
      turnId: "wt_local_done_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Instant local terminal answer" }],
      finalText: "Instant local terminal answer",
    })

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const liveRow = view.getByTestId("work-live-turn")
    expect(liveRow).toHaveAttribute("data-terminal", "completed")
    expect(view.getByText("Instant local terminal answer")).toBeInTheDocument()
    // No running status pill while locally terminal, and composer is unlocked back to normal prompt mode
    expect(view.queryByTestId("work-live-status")).not.toBeInTheDocument()
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Ask Codex…")

    // Once cloud message (srv:work-turn:<turnId>) lands in dmFeed.messages, live terminal row disappears atomically with zero duplicate
    mocks.messages = [{ id: "m_persisted_1", workTurn: { turnId: "wt_local_done_1", runtime: "codex" } }]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-live-turn")).not.toBeInTheDocument()
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
  })

  it("keeps unpersisted Turn 1 visible above active Turn 2 until Turn 1 persists on cloud", () => {
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    applyLocalWorkTurnDone("ch_wt_1", {
      turnId: "wt_turn_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Turn 1 unpersisted reply" }],
      finalText: "Turn 1 unpersisted reply",
    })

    // Immediately start Turn 2 before Turn 1 persists
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_turn_2", { sessionPhase: "running", localPendingSync: true })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "wt_turn_2",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Turn 2 streaming reply" },
    })
    mocks.threads = [runningThread({ status: "running", activeTurnId: "wt_turn_2" })]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const pendingRow = view.getByTestId("work-pending-terminal-wt_turn_1")
    const liveRow = view.getByTestId("work-live-turn")
    expect(pendingRow).toHaveAttribute("data-terminal", "completed")
    expect(pendingRow).toHaveTextContent("Turn 1 unpersisted reply")
    expect(liveRow).toHaveTextContent("Turn 2 streaming reply")
    // Turn 1 renders ABOVE Turn 2 in document order
    expect(pendingRow.compareDocumentPosition(liveRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // When cloud message for Turn 1 lands, pending row disappears while Turn 2 stays streaming
    mocks.messages = [{ id: "m_persisted_t1", workTurn: { turnId: "wt_turn_1", runtime: "codex" } }]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-pending-terminal-wt_turn_1")).not.toBeInTheDocument()
    expect(getWorkPendingTerminalTurns("ch_wt_1")).toEqual([])
    expect(view.getByTestId("work-live-turn")).toHaveTextContent("Turn 2 streaming reply")
  })

  it("streams 12 text_delta frames and work:session usage/phase/pendingInput ticks without re-rendering outer WorkThreadView or Composer (with real useWorkLiveSnapshot)", async () => {
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "turn_live",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Token-0" },
    })

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-live-turn")).toHaveTextContent("Token-0")
    // Allow real useWorkLiveSnapshot initial /live query to settle
    await act(async () => {
      await Promise.resolve()
    })

    const initialSurfaceRenders = mocks.surfaceRenderCount
    const initialRuntimeBarRenders = mocks.runtimeBarRenderCount
    const initialComposerRenders = mocks.composerRenderCount
    expect(initialSurfaceRenders).toBeGreaterThan(0)
    expect(initialRuntimeBarRenders).toBeGreaterThan(0)
    expect(initialComposerRenders).toBeGreaterThan(0)

    for (let seq = 1; seq <= 12; seq += 1) {
      act(() => {
        applyWorkStreamEvent({
          type: "community:work.stream",
          channelId: "ch_wt_1",
          turnId: "turn_live",
          streamSeq: seq,
          patch: { op: "text_delta", blockIndex: 0, text: ` ${seq}` },
        })
      })
    }

    expect(view.getByTestId("work-live-turn")).toHaveTextContent(
      "Token-0 1 2 3 4 5 6 7 8 9 10 11 12",
    )
    expect(mocks.surfaceRenderCount).toBe(initialSurfaceRenders)
    expect(mocks.runtimeBarRenderCount).toBe(initialRuntimeBarRenders)
    expect(mocks.composerRenderCount).toBe(initialComposerRenders)

    // work:session usage/phase + pendingInput updates only re-render isolated leaf subscribers (0 outer WorkThreadView / Composer rerenders)
    act(() => {
      patchWorkLiveTurnMeta("ch_wt_1", "turn_live", {
        sessionPhase: "compacting",
        usage: {
          inputTokens: 18_000,
          outputTokens: 2_000,
          contextTokens: 136_000,
          contextWindow: 200_000,
          contextPercent: 68,
        },
        pendingInput: {
          requestId: "req_live_leaf",
          turnId: "turn_live",
          kind: "approval",
          title: "Approve leaf check?",
          options: [{ id: "approve", label: "Approve", style: "primary" }],
          createdAt: "2026-12-12T08:02:00.000Z",
        },
      })
    })

    expect(view.getByTestId("work-session-phase")).toHaveTextContent("Summarizing context…")
    expect(view.getByTestId("work-usage-indicator")).toHaveTextContent("68%")
    expect(view.getByTestId("work-header-waiting-badge")).toHaveTextContent("Needs input")
    expect(mocks.surfaceRenderCount).toBe(initialSurfaceRenders)
    expect(mocks.composerRenderCount).toBe(initialComposerRenders)
  })

  it("keeps Composer mounted without remounting when switching channelId and resets per-thread rename state", () => {
    mocks.threads = [
      runningThread({ channelId: "ch_wt_1", title: "Thread One", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_wt_2", title: "Thread Two", status: "idle", activeTurnId: null }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerMountCount).toBe(1)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-channel", "ch_wt_1")

    // Start inline rename on ch_wt_1
    fireEvent.click(view.getByLabelText("Thread actions"))
    fireEvent.click(view.getByText("Rename"))
    expect(view.container.querySelector("input")).toBeInTheDocument()

    // Switch to ch_wt_2 without key={channelId} remount -> Composer stays mounted & rename closes cleanly
    view.rerender(<WorkThreadView channelId="ch_wt_2" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerMountCount).toBe(1)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-channel", "ch_wt_2")
    expect(view.container.querySelector("input")).toBeNull()
    expect(view.getByText("Thread Two")).toBeInTheDocument()
  })

  it("clears the real useComposerController editor cleanly when Turn-1 submit resolves after mid-flight thread.title mutation", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ title: "New thread", status: "idle", activeTurnId: null })]

    let resolveSend!: (val: unknown) => void
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSend = resolve }),
    )

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())
    const editor = mocks.latestComposerController!.editor!

    act(() => {
      editor.commands.setContent("Investigate mobile scroll jump")
    })
    expect(editor.getText()).toContain("Investigate mobile scroll jump")

    act(() => {
      fireEvent.click(view.getByTestId("real-composer-send"))
    })
    // 0ms optimistic send clears the composer immediately and renders the Reading live turn with entrance motion before sendTurn resolves
    await waitFor(() => expect(editor.isEmpty).toBe(true))
    const liveRowEl = view.getByTestId("work-live-turn")
    expect(liveRowEl.className).toContain("alook-work-turn-enter")
    expect(view.getByTestId("work-live-status")).toHaveTextContent("Reading")
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(1))

    // Mid-flight Turn-1 auto-title arrives while sendTurn is still pending
    mocks.threads = [
      runningThread({ title: "Investigate mobile scroll jump", status: "running", activeTurnId: "turn_1" }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await act(async () => {
      resolveSend({ ok: true, turnId: "turn_1" })
      await Promise.resolve()
    })

    // Exact same live-turn DOM node persists across optimistic Reading -> server ack -> live Working stream (zero flash/remount)
    expect(view.getByTestId("work-live-turn")).toBe(liveRowEl)
    expect(view.getByTestId("work-live-status")).toHaveTextContent("Working")

    act(() => {
      applyWorkStreamEvent({
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_1",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Inspecting layout now…" },
      })
    })
    expect(view.getByTestId("work-live-turn")).toBe(liveRowEl)
    expect(view.getByText("Inspecting layout now…")).toBeInTheDocument()

    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Investigate mobile scroll jump",
      }),
    )
    expect(editor.isEmpty).toBe(true)
  })

  it("rolls back optimistic Reading live turn and outbox message when sendTurn rejects", async () => {
    mocks.threads = [runningThread({ title: "Idle thread", status: "idle", activeTurnId: null })]
    let rejectSend!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise((_, reject) => { rejectSend = reject }),
    )

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    act(() => {
      expect(mocks.lastSubmit?.("Check optimistic rollback")).toBe(true)
    })
    expect(view.getByTestId("work-live-status")).toHaveTextContent("Reading")
    const outboxBefore = activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce
    expect(outboxBefore?.size).toBe(1)

    await act(async () => {
      rejectSend(new Error("network down"))
      await Promise.resolve()
    })

    await waitFor(() => expect(view.queryByTestId("work-live-turn")).toBeNull())
    expect(mocks.toastError).toHaveBeenCalled()
  })

  it("resets useWorkThreadDeletedSync refs when switching channelId without remounting (Thread A -> missing Thread B fires onColdEntryMissing, and Thread A deleted -> Thread C deleted fires onDeleted)", () => {
    const onDeleted = vi.fn()
    const onColdEntryMissing = vi.fn()
    mocks.threads = [
      runningThread({ channelId: "ch_a", title: "Thread A", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_c", title: "Thread C", status: "idle", activeTurnId: null }),
    ]

    const view = render(
      <WorkThreadView
        channelId="ch_a"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    expect(onDeleted).not.toHaveBeenCalled()
    expect(onColdEntryMissing).not.toHaveBeenCalled()

    // Switch loaded Thread A -> missing Thread B without remounting: must call onColdEntryMissing, NOT onDeleted
    view.rerender(
      <WorkThreadView
        channelId="ch_b_missing"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    expect(onColdEntryMissing).toHaveBeenCalledTimes(1)
    expect(onDeleted).not.toHaveBeenCalled()

    // Switch back to Thread A, then delete Thread A -> fires onDeleted (1)
    view.rerender(
      <WorkThreadView
        channelId="ch_a"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    mocks.threads = [
      runningThread({ channelId: "ch_c", title: "Thread C", status: "idle", activeTurnId: null }),
    ]
    view.rerender(
      <WorkThreadView
        channelId="ch_a"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    expect(onDeleted).toHaveBeenCalledTimes(1)

    // Switch to loaded Thread C, then delete Thread C -> must fire onDeleted again (2)
    view.rerender(
      <WorkThreadView
        channelId="ch_c"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    mocks.threads = []
    view.rerender(
      <WorkThreadView
        channelId="ch_c"
        onMobileBack={vi.fn()}
        onDeleted={onDeleted}
        onColdEntryMissing={onColdEntryMissing}
      />,
    )
    expect(onDeleted).toHaveBeenCalledTimes(2)
  })

  it("supports header double-click rename, concise mobile subtitle, Esc stop shortcut with guards, and failed-turn Retry", async () => {
    mocks.sendTurn.mockResolvedValue({ ok: true })
    mocks.threads = [runningThread()]
    mocks.messages = [{ id: "m_user_1", content: "Fix the failing spec" }]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    // Mobile header subtitle shows online dot + leaf folder without double truncation; desktop keeps machine + cwd + branch
    const mobileSub = view.getByTestId("work-header-subtitle-mobile")
    expect(mobileSub).toHaveTextContent("alook")
    expect(mobileSub).not.toHaveTextContent("~/work/alook")
    const desktopSub = view.getByTestId("work-header-subtitle-desktop")
    expect(desktopSub).toHaveTextContent("~/work/alook")
    expect(desktopSub).toHaveTextContent("fix/scroll")

    // Pressing Escape stops the active turn when no overlay/rename/input is active
    fireEvent.keyDown(window, { key: "Escape" })
    expect(mocks.stopThread).toHaveBeenCalledTimes(1)
    expect(mocks.stopThread).toHaveBeenCalledWith("ch_wt_1", expect.any(Object))

    // Double-clicking the header title enters inline rename; Escape inside rename cancels instead of stopping the turn
    fireEvent.doubleClick(view.getByTestId("work-thread-header-title"))
    const renameInput = view.getByRole("textbox")
    expect(renameInput).toHaveValue("Fix mobile jump")
    fireEvent.keyDown(renameInput, { key: "Escape" })
    expect(mocks.stopThread).toHaveBeenCalledTimes(1)
    expect(view.queryByRole("textbox")).toBeNull()

    // Re-enter rename via double-click and commit new title with Enter
    fireEvent.doubleClick(view.getByTestId("work-thread-header-title"))
    const renameInput2 = view.getByRole("textbox")
    fireEvent.change(renameInput2, { target: { value: "Polish footer flow" } })
    fireEvent.keyDown(renameInput2, { key: "Enter" })
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", title: "Polish footer flow" },
      expect.any(Object),
    )

    // Failed thread error banner has symmetric composer margins and one-click Retry re-dispatches last user message
    mocks.threads = [
      runningThread({ status: "failed", activeTurnId: null, lastError: "Daemon timed out" }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const errBanner = view.getByTestId("work-thread-error-banner")
    expect(errBanner.className).toContain("ml-(--community-composer-inline-start)")
    expect(errBanner.className).toContain("mr-(--community-composer-inline-end)")
    const retryBtn = view.getByTestId("work-turn-retry-button")
    expect(retryBtn).not.toBeDisabled()
    await act(async () => {
      fireEvent.click(retryBtn)
    })
    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Fix the failing spec",
        retryMessageId: "m_user_1",
      }),
    )
    expect(mocks.sendTurn.mock.calls[0]?.[0]).not.toHaveProperty("clientNonce")
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size ?? 0).toBe(0)

    // Offline machine disables Retry
    mocks.machineStatus = "offline"
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-turn-retry-button")).toBeDisabled()
  })

  it("ignores IME composing Escape/Enter in global Esc stop and header inline rename", () => {
    mocks.threads = [runningThread()]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    // Global Esc stop must ignore IME composition events (isComposing, Process, legacy keyCode 229)
    fireEvent.keyDown(window, { key: "Escape", isComposing: true })
    fireEvent.keyDown(window, { key: "Process" })
    fireEvent.keyDown(window, { key: "Escape", keyCode: 229 })
    expect(mocks.stopThread).not.toHaveBeenCalled()

    // Non-composing Escape still stops the active turn
    fireEvent.keyDown(window, { key: "Escape" })
    expect(mocks.stopThread).toHaveBeenCalledTimes(1)

    // Header inline rename must ignore IME Enter and Escape
    fireEvent.doubleClick(view.getByTestId("work-thread-header-title"))
    const renameInput = view.getByRole("textbox")
    fireEvent.change(renameInput, { target: { value: "IME draft title" } })
    fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true })
    fireEvent.keyDown(renameInput, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(renameInput, { key: "Process" })
    fireEvent.keyDown(renameInput, { key: "Escape", isComposing: true })
    fireEvent.keyDown(renameInput, { key: "Escape", keyCode: 229 })
    expect(mocks.updateThread).not.toHaveBeenCalled()
    expect(view.getByRole("textbox")).toHaveValue("IME draft title")

    // Real Enter commits cleanly
    fireEvent.keyDown(renameInput, { key: "Enter" })
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", title: "IME draft title" },
      expect.any(Object),
    )
  })

  it("resets expanded WorkFooterTrays state when switching channelId without remounting Composer", () => {
    mocks.threads = [
      runningThread({
        channelId: "ch_wt_1",
        title: "Thread One",
        queuedPrompts: [{ id: "q1", content: "Queued on thread 1", createdAt: "2026-12-12T08:01:00.000Z" }],
        subagents: [{ id: "sub_1", label: "Auditor 1", status: "running" }],
      }),
      runningThread({
        channelId: "ch_wt_2",
        title: "Thread Two",
        queuedPrompts: [{ id: "q2", content: "Queued on thread 2", createdAt: "2026-12-12T08:02:00.000Z" }],
        subagents: [{ id: "sub_2", label: "Auditor 2", status: "running" }],
      }),
    ]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerMountCount).toBe(1)

    fireEvent.click(view.getByTestId("work-queued-toggle"))
    fireEvent.click(view.getByTestId("work-subagents-toggle"))
    expect(view.getByTestId("work-queued-prompts")).toHaveTextContent("Queued on thread 1")
    expect(view.getByTestId("work-live-subagents")).toHaveTextContent("Auditor 1")

    view.rerender(<WorkThreadView channelId="ch_wt_2" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerMountCount).toBe(1)
    expect(view.getByTestId("work-queued-toggle")).toHaveAttribute("aria-expanded", "false")
    expect(view.getByTestId("work-subagents-toggle")).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByTestId("work-queued-prompts")).toBeNull()
    expect(view.queryByTestId("work-live-subagents")).toBeNull()
  })

  it("sets hideAttach on Composer during waiting_input while keeping Stop visible in header and omitting Steer/Queue dropdown", () => {
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_1" })]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-hide-attach", "false")
    expect(view.queryByTestId("work-send-mode-select")).toBeNull()
    expect(view.getByTestId("work-thread-stop-button").closest("header")).toBeTruthy()

    mocks.threads = [
      runningThread({
        status: "waiting_input",
        activeTurnId: "turn_1",
        pendingInput: {
          requestId: "req_q1",
          turnId: "turn_1",
          kind: "question",
          title: "Pick target environment",
          allowFreeText: true,
          options: [{ id: "staging", label: "Staging", style: "primary" }],
          createdAt: "2026-12-12T08:03:00.000Z",
        },
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-hide-attach", "true")
    expect(view.queryByTestId("work-send-mode-select")).toBeNull()
    expect(view.getByTestId("work-thread-stop-button").closest("header")).toBeTruthy()
  })

  it("renders Bedrock short label with shrink-0 author and min-w-0 truncate metadata on live turn headers", () => {
    const bedrockId = "anthropic.claude-haiku-4-5-20251001-v1:0"
    mocks.threads = [
      runningThread({
        runtime: "claude",
        model: bedrockId,
        effort: "high",
        status: "running",
        activeTurnId: "turn_bedrock_live",
      }),
    ]
    startOptimisticWorkLiveTurn("ch_wt_1", "turn_bedrock_live")
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const liveRow = view.getByTestId("work-live-turn")
    const author = liveRow.querySelector('[title="Claude"]')!
    const metadata = liveRow.querySelector("[data-message-author-metadata]")!

    expect(author).toHaveClass("shrink-0", "whitespace-nowrap")
    expect(metadata).toHaveClass("min-w-0", "truncate")
    expect(metadata).toHaveAttribute("title", bedrockId)
    expect(metadata).toHaveTextContent("Haiku 4.5 · high")
    expect(liveRow.querySelector("time")).toBeNull()
  })

  it("renders calm centered Working status pill without neon status-online green or monospace font and locks header height to h-6", () => {
    mocks.threads = [
      runningThread({
        runtime: "agy",
        model: "gemini-4-neon",
        effort: null,
        status: "running",
        activeTurnId: "turn_working_pill",
      }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const liveRow = view.getByTestId("work-live-turn")
    const header = liveRow.querySelector<HTMLElement>('[data-slot="work-turn-header"]')!
    const status = view.getByTestId("work-live-status")
    const bars = status.querySelector<HTMLElement>('[data-slot="work-running-bars"]')!
    const label = status.querySelector<HTMLElement>('[data-slot="work-live-status-label"]')!
    const elapsed = status.querySelector<HTMLElement>('[data-slot="work-live-status-elapsed"]')!

    expect(header).toHaveClass("h-6", "items-center")
    expect(status).toHaveAttribute("data-state", "working")
    expect(status).toHaveClass("h-5", "shrink-0", "items-center", "rounded-full", "font-sans")
    expect(status.className).not.toContain("font-mono")
    expect(status.className).not.toContain("status-online")
    expect(bars.className).not.toContain("status-online")
    expect(bars).toHaveClass("items-center", "text-muted-foreground")
    expect(label).toHaveTextContent("Working")
    expect(elapsed).toHaveClass("tabular-nums")
    expect(status.textContent).not.toContain("·")
    expect(status.textContent).toMatch(/^Working (?:\d+m )?\d+s$/)
  })

  it("P1-1a: pre-rejects offline idle send without clearing composer text or creating an optimistic bubble/live turn", async () => {
    mocks.useRealComposerController = true
    mocks.machineStatus = "offline"
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.latestComposerController?.editor).toBeTruthy()
    })
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Draft while offline")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })

    expect(mocks.sendTurn).not.toHaveBeenCalled()
    expect(mocks.toastError).toHaveBeenCalledWith("Machine offline — reconnect to send.")
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Draft while offline")
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    const outbox = activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce
    expect(outbox?.size ?? 0).toBe(0)
  })

  it("P1-1b: rolls back optimistic bubble/live turn and restores failed prompt into empty composer without clobbering new user input", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    let rejectFirst!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.latestComposerController?.editor).toBeTruthy()
    })
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Recoverable prompt")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })

    // Optimistic state appeared immediately and composer cleared
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    expect(workStreamStore.state.get("ch_wt_1")?.optimisticPending).toBe(true)
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size).toBe(1)

    // Reject async sendTurn -> optimistic bubble & live turn roll back AND prompt text is restored
    await act(async () => {
      rejectFirst(new Error("Network error"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size ?? 0).toBe(0)
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Recoverable prompt")
    expect(mocks.toastError).toHaveBeenCalled()

    // If the user already started typing something new before rejection settles, do NOT clobber their new text
    let rejectSecond!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject }))
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Fresh user draft")
    })
    await act(async () => {
      rejectSecond(new Error("Still offline"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Fresh user draft")
  })

  it("P1-1c: restores failed prompt text into empty composer on queue, steer, and activePendingInput async rejection", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_busy_1" })]
    mocks.sendTurn.mockRejectedValueOnce(new Error("Steer failed"))
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await waitFor(() => {
      expect(mocks.latestComposerController?.editor).toBeTruthy()
    })

    // 1. Steer failure restores prompt
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Steer prompt to keep")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "steer", content: "Steer prompt to keep" }))
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Steer prompt to keep")

    // 2. Offline Queue failure restores prompt
    mocks.machineStatus = "offline"
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    mocks.sendTurn.mockRejectedValueOnce(new Error("Queue full"))
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Queued prompt to keep")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "queue", content: "Queued prompt to keep" }))
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Queued prompt to keep")

    // 3. activePendingInput free-text reply failure restores prompt
    mocks.machineStatus = "online"
    mocks.threads = [
      runningThread({
        status: "waiting_input",
        activeTurnId: "turn_wait_fail",
        pendingInput: {
          requestId: "req_wait_fail",
          turnId: "turn_wait_fail",
          kind: "question",
          title: "Pick a branch",
          allowFreeText: true,
          options: [{ id: "main", label: "main", style: "primary" }],
          createdAt: "2026-12-12T08:03:00.000Z",
        },
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    mocks.respondInput.mockRejectedValueOnce(new Error("Respond failed"))
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("My free-text answer")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.respondInput).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "ch_wt_1",
      requestId: "req_wait_fail",
      text: "My free-text answer",
    }))
    expect(mocks.latestComposerController!.editor!.getText()).toBe("My free-text answer")
  })

  it("P1-2: blocks rapid 2nd idle submit while 1st optimistic send is pending, preserves 2nd prompt, and promotes 1st turn cleanly", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    let resolveFirst!: (val: { turnId: string }) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => {
      expect(mocks.latestComposerController?.editor).toBeTruthy()
    })

    // 1st submit creates opt-1 and clears composer
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("First prompt")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    const firstOptTurnId = workStreamStore.state.get("ch_wt_1")?.turnId
    expect(firstOptTurnId).toMatch(/^opt-/)
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")

    // Rapid 2nd submit while 1st optimistic idle send is still pending -> rejected cleanly, 2nd prompt preserved, opt-1 intact
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Second rapid prompt")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(1)
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Second rapid prompt")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe(firstOptTurnId)

    // When 1st send resolves and thread transitions to running, opt-1 promotes cleanly to real turnId without clobbering composer
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_real_promoted" })]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await act(async () => {
      resolveFirst({ turnId: "turn_real_promoted" })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_1")).toMatchObject({
      turnId: "turn_real_promoted",
      optimisticPending: undefined,
      sessionPhase: "running",
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Second rapid prompt")
  })

  it("P2-1: resets runtimePickerOpen when channelId changes or thread becomes active", () => {
    mocks.threads = [
      runningThread({ channelId: "ch_wt_1", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_wt_2", status: "idle", activeTurnId: null }),
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    // Open runtime picker via header keycap button
    fireEvent.click(view.getByLabelText(/Agent settings/i))
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()

    // Switching channelId closes picker and stays closed when returning to ch_wt_1
    view.rerender(<WorkThreadView channelId="ch_wt_2" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()

    // Re-open picker, then thread becomes active -> closes and stays closed when returning to idle
    fireEvent.click(view.getByLabelText(/Agent settings/i))
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()
    mocks.threads = [
      runningThread({ channelId: "ch_wt_1", status: "running", activeTurnId: "turn_act_1" }),
      runningThread({ channelId: "ch_wt_2", status: "idle", activeTurnId: null }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()

    mocks.threads = [
      runningThread({ channelId: "ch_wt_1", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_wt_2", status: "idle", activeTurnId: null }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
  })

  it("renders optimistic user bubble at 0ms for steer without disturbing active live turn, and rolls back + restores prompt on rejection", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_active_steer" })]
    act(() => {
      applyWorkStreamEvent({
        type: "community:work.stream",
        channelId: "ch_wt_1",
        turnId: "turn_active_steer",
        streamSeq: 0,
        patch: { op: "text_delta", blockIndex: 0, text: "Working on step 1" },
      })
    })

    let rejectSteer!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((_, reject) => { rejectSteer = reject }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())

    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Steer right now")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })

    // 0ms optimistic user bubble inserted in outbox, composer cleared, active live turn completely untouched
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    const outboxAfterSubmit = activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce
    expect(outboxAfterSubmit?.size).toBe(1)
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_active_steer")
    expect(view.getByText("Working on step 1")).toBeInTheDocument()

    // Rejection rolls back optimistic steer bubble, restores prompt text, and preserves active live turn
    await act(async () => {
      rejectSteer(new Error("Steer rejected"))
      await Promise.resolve()
      await Promise.resolve()
    })
    const outboxAfterReject = activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce
    expect(outboxAfterReject?.size ?? 0).toBe(0)
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Steer right now")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_active_steer")
  })

  it("renders optimistic queued prompt at 0ms in queue tray, blocks in-flight dequeue, reconciles on resolve, and removes + restores on rejection", async () => {
    mocks.useRealComposerController = true
    mocks.machineStatus = "offline"
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_active_q", queuedPrompts: [] })]

    let resolveQueue!: (val: unknown) => void
    let rejectQueue!: (err: Error) => void
    mocks.sendTurn
      .mockImplementationOnce(() => new Promise((resolve) => { resolveQueue = resolve }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectQueue = reject }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())

    // 1. Optimistic queue prompt appears at 0ms before sendTurn resolves (offline machine routes to queue)
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Queued follow-up 1")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    expect(view.getByTestId("work-queued-toggle")).toHaveTextContent(/Queued.*1/)
    fireEvent.click(view.getByTestId("work-queued-toggle"))
    expect(view.getByText("Queued follow-up 1")).toBeInTheDocument()
    const inFlightRemoveBtn = view.getByRole("button", { name: /Remove queued prompt/i })
    expect(inFlightRemoveBtn).toBeDisabled()

    // Server confirms queued prompt via WS BEFORE sendTurn HTTP resolves -> deduplicated immediately with zero duplicate
    mocks.threads = [
      runningThread({
        status: "running",
        activeTurnId: "turn_active_q",
        queuedPrompts: [{ id: "q_srv_1", content: "Queued follow-up 1", createdAt: "2026-12-12T08:05:00.000Z" }],
      }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-queued-toggle")).toHaveTextContent(/Queued.*1/)
    expect(view.getAllByText("Queued follow-up 1")).toHaveLength(1)

    await act(async () => {
      resolveQueue({ mode: "queue" })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.getByTestId("work-queued-toggle")).toHaveTextContent(/Queued.*1/)
    expect(view.getAllByText("Queued follow-up 1")).toHaveLength(1)

    // 2. Rejected queue removes optimistic entry and restores prompt text into composer
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Queued follow-up 2")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(view.getByTestId("work-queued-toggle")).toHaveTextContent(/Queued.*2/)
    expect(view.getByText("Queued follow-up 2")).toBeInTheDocument()

    await act(async () => {
      rejectQueue(new Error("Queue full"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.getByTestId("work-queued-toggle")).toHaveTextContent(/Queued.*1/)
    expect(view.getByTestId("work-footer-trays-viewport")).not.toHaveTextContent("Queued follow-up 2")
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Queued follow-up 2")
  })

  it("P1-2: restores attachments (with text and attachment-only) back into empty composer when uploadFile or sendTurn rejects", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]

    let rejectUpload!: (err: Error) => void
    mocks.uploadFile.mockImplementationOnce(() => new Promise((_, reject) => { rejectUpload = reject }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())

    const logFile = new File(["stack trace line 1"], "trace.log", { type: "text/plain" })
    const fileInput = view.getByTestId("real-composer-file-input")

    // 1. Attachment + text prompt where uploadFile rejects -> restores BOTH text and original File
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Inspect this log")
    })
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [logFile] } })
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(view.getByTestId("real-composer-attachment-trace.log")).toBeInTheDocument()
      expect(mocks.latestComposerController!.pendingFiles[0]?.preparing).not.toBe(true)
    })

    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    // Cleared immediately at 0ms
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    expect(view.queryByTestId("real-composer-attachment-trace.log")).toBeNull()

    await act(async () => {
      rejectUpload(new Error("R2 upload failed"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("Inspect this log")
    expect(view.getByTestId("real-composer-attachment-trace.log")).toBeInTheDocument()
    expect(mocks.latestComposerController!.pendingFiles[0]?.file).toBe(logFile)

    // 2. Attachment-only prompt (empty text) where sendTurn rejects -> restores attachment cleanly
    act(() => {
      mocks.latestComposerController!.editor!.commands.clearContent()
    })
    mocks.uploadFile.mockResolvedValueOnce({ id: "att_ok_1" })
    let rejectSend!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject }))

    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.queryByTestId("real-composer-attachment-trace.log")).toBeNull()

    await act(async () => {
      rejectSend(new Error("Daemon unreachable"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.getText()).toBe("")
    expect(view.getByTestId("real-composer-attachment-trace.log")).toBeInTheDocument()
    expect(mocks.latestComposerController!.pendingFiles[0]?.file).toBe(logFile)
  })

  it("cleans up stranded optimistic Reading turn when Local-Win turn completes before sendTurn resolves so subsequent sends stay unblocked", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]

    let resolveLocalSend!: (val: { mode: "send"; turnId: string; localDispatched: boolean }) => void
    mocks.sendTurn
      .mockImplementationOnce(() => new Promise((resolve) => { resolveLocalSend = resolve }))
      .mockResolvedValueOnce({ mode: "send", turnId: "turn_next_ok" })

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())

    // 1. Submit prompt #1 -> creates optimistic Reading turn (opt-*)
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Instant local-win prompt")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_1")?.optimisticPending).toBe(true)

    // Local-Win finishes instantly (turn entered endedTurnIds before startOptimisticWorkLiveTurn could replace opt-*)
    await act(async () => {
      resolveLocalSend({ mode: "send", turnId: "wt_instant_done", localDispatched: true })
      await Promise.resolve()
      await Promise.resolve()
    })

    // Stranded opt-* Reading turn MUST be cleaned up rather than permanently locking subsequent sends
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(view.queryByTestId("work-live-turn")).toBeNull()

    // 2. Subsequent idle send must proceed cleanly
    act(() => {
      mocks.latestComposerController!.editor!.commands.setContent("Follow-up after instant local-win")
    })
    await act(async () => {
      fireEvent.click(view.getByTestId("real-composer-send"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenCalledTimes(2)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelId: "ch_wt_1", content: "Follow-up after instant local-win" }),
    )
  })

  it("does not steal focus into Composer when switching threads while archive undo toast is pending so Ctrl+Z fires undo", async () => {
    mocks.useRealComposerController = true
    mocks.useRealComposerAutoFocus = true
    mocks.threads = [
      runningThread({ channelId: "ch_wt_1", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_wt_2", title: "Beta Thread", status: "idle", activeTurnId: null }),
      runningThread({ channelId: "ch_wt_3", title: "Gamma Thread", status: "idle", activeTurnId: null }),
    ]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())

    // Simulate user right-clicking sidebar -> Archive thread (focus is outside editor, undo scheduled before route switch)
    act(() => {
      mocks.latestComposerController!.editor!.commands.blur()
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    const onUndo = vi.fn()
    act(() => {
      scheduleWorkUndoAction("Thread archived", onUndo)
    })

    // Navigate to fallback thread ch_wt_2 while undo is pending -> editor must NOT steal focus
    view.rerender(<WorkThreadView channelId="ch_wt_2" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.latestComposerController!.editor!.isFocused).toBe(false)

    // Ctrl+Z fires archive undo cleanly
    act(() => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
    })
    expect(onUndo).toHaveBeenCalledTimes(1)

    // Once undo is cleared, switching to ch_wt_3 auto-focuses desktop Composer normally
    view.rerender(<WorkThreadView channelId="ch_wt_3" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController!.editor!.isFocused).toBe(true))
  })

  it("retries persisted failed turn without duplicating user message, clears failed error bubble, supports attachment-only retry, and rolls back on error", async () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Provider 500" })]
    mocks.messages = [
      { id: "m_u_old", seq: 1, content: "Earlier prompt" },
      { id: "m_ok_2", seq: 2, content: "Done", workTurn: { turnId: "t_ok", runtime: "codex", status: "completed", blocks: [] } },
      {
        id: "m_u_att",
        seq: 3,
        content: "",
        clientNonce: "cn_att_orig",
        attachments: [{ id: "att_shot", name: "bug.png", url: "/a/att_shot", contentType: "image/png", sizeBytes: 420, kind: "image" }],
      },
      {
        id: "m_err_4",
        seq: 4,
        content: "Partial failed reply",
        workTurn: { turnId: "t_fail_4", runtime: "codex", status: "failed", error: "Provider 500", blocks: [{ kind: "text", text: "Partial failed reply" }] },
      },
    ]

    let rejectRetry!: (err: Error) => void
    let resolveRetry!: (val: { turnId: string; clearedMessageIds: string[] }) => void
    mocks.sendTurn
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRetry = reject }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    // Persisted failed turn bubble exposes Retry even for an attachment-only user prompt
    expect(view.getByTestId("mock-msg-m_err_4")).toBeInTheDocument()
    expect(view.getByTestId("mock-persisted-retry-m_err_4")).not.toBeDisabled()

    // 1. Click Retry -> immediately clears persisted error bubble, starts Working, inserts 0 optimistic user bubbles
    act(() => {
      fireEvent.click(view.getByTestId("mock-persisted-retry-m_err_4"))
    })
    expect(view.queryByTestId("mock-msg-m_err_4")).toBeNull()
    expect(view.getByTestId("mock-msg-m_ok_2")).toBeInTheDocument()
    expect(view.getByTestId("mock-msg-m_u_att")).toBeInTheDocument()
    expect(view.getByTestId("work-live-turn")).toBeInTheDocument()
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size ?? 0).toBe(0)
    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "",
        retryMessageId: "m_u_att",
        retryClientNonce: "cn_att_orig",
        attachmentRefs: [{ id: "att_shot", filename: "bug.png", contentType: "image/png", size: 420 }],
      }),
    )
    expect(mocks.sendTurn.mock.calls[0]?.[0]).not.toHaveProperty("clientNonce")

    // Reject retry -> rolls back Working live turn AND restores persisted failed error bubble + toast
    await act(async () => {
      rejectRetry(new Error("Machine unreachable"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.queryByTestId("work-live-turn")).toBeNull()
    expect(view.getByTestId("mock-msg-m_err_4")).toBeInTheDocument()
    expect(mocks.toastError).toHaveBeenCalled()

    // 2. Retry succeeds -> failed error bubble stays cleared and live turn promotes to real turnId
    act(() => {
      fireEvent.click(view.getByTestId("mock-persisted-retry-m_err_4"))
    })
    expect(view.queryByTestId("mock-msg-m_err_4")).toBeNull()
    mocks.threads = [runningThread({ status: "running", activeTurnId: "t_retry_new", lastError: null })]
    await act(async () => {
      resolveRetry({ turnId: "t_retry_new", clearedMessageIds: ["m_err_4"] })
      view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("t_retry_new")
    expect(view.queryByTestId("mock-msg-m_err_4")).toBeNull()

    // 3. Soft-deleted rows (after WS MESSAGE_DELETE / reload) stay hidden in Workbench (no tombstone)
    mocks.messages = mocks.messages.map((m) => (m.id === "m_err_4" ? { ...m, deletedAt: "2026-12-15T00:00:00.000Z", workTurn: undefined } : m))
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("mock-msg-m_err_4")).toBeNull()
  })

  it("clears failed local terminal turn on Retry instead of archiving it into pending terminals, and restores it on rejection", async () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Local daemon error" })]
    mocks.messages = [{ id: "m_user_local", seq: 1, content: "Run build" }]
    applyLocalWorkTurnDone("ch_wt_1", {
      turnId: "t_local_fail",
      status: "failed",
      blocks: [{ kind: "text", text: "Partial build output" }],
      finalText: "Partial build output",
      error: "Local daemon error",
    })

    let rejectRetry!: (err: Error) => void
    mocks.sendTurn.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRetry = reject }))

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByText("Local daemon error")).toBeInTheDocument()

    act(() => {
      fireEvent.click(view.getByTestId("work-turn-retry-button"))
    })

    // Failed local terminal turn is removed (NOT archived into pendingTerminalTurns) while Working is shown
    expect(getWorkPendingTerminalTurns("ch_wt_1")).toEqual([])
    expect(view.queryByText("Local daemon error")).toBeNull()
    expect(view.getByTestId("work-live-status")).toHaveAttribute("data-state", "working")
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size ?? 0).toBe(0)
    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Run build",
        retryMessageId: "m_user_local",
        priorTurnIds: ["t_local_fail"],
      }),
    )

    // Rejection restores the failed local terminal turn cleanly
    await act(async () => {
      rejectRetry(new Error("Offline"))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(view.getByText("Local daemon error")).toBeInTheDocument()
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("t_local_fail")
  })

  it("P2-2: hides Retry instead of falling back to an older persisted prompt when the newest human message is unpersisted or failed", () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Send failed" })]

    // 1. Newest human message is failed -> must NOT fall back to older persisted m_u_old
    mocks.messages = [
      { id: "m_u_old", seq: 1, content: "Older persisted prompt" },
      { id: "m_u_failed", content: "Unsent failed prompt", failed: true },
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("work-thread-error-banner")).toBeInTheDocument()
    expect(view.queryByTestId("work-turn-retry-button")).toBeNull()

    // 2. Newest human message is an optimistic temp message -> must NOT fall back to m_u_old
    mocks.messages = [
      { id: "m_u_old", seq: 1, content: "Older persisted prompt" },
      { id: "opt:temp_1", content: "Still sending prompt" },
      { id: "m_err_2", seq: 2, content: "", workTurn: { turnId: "t_err", runtime: "codex", status: "failed", error: "Send failed", blocks: [] } },
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("mock-persisted-retry-m_err_2")).toBeNull()
    expect(view.queryByTestId("work-turn-retry-button")).toBeNull()

    // 3. Once the newest human message is persisted (no failed/optimistic flag), Retry is enabled for it
    mocks.messages = [
      { id: "m_u_old", seq: 1, content: "Older persisted prompt" },
      { id: "m_u_new", seq: 2, content: "Persisted newest prompt" },
      { id: "m_err_3", seq: 3, content: "Partial failed reply", workTurn: { turnId: "t_err", runtime: "codex", status: "failed", error: "Send failed", blocks: [{ kind: "text", text: "Partial failed reply" }] } },
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-persisted-retry-m_err_3")).not.toBeDisabled()
  })

  it("defers timeline read observer snapshotStatus while entryBoundaryPending is true and enables it once settled", () => {
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    mocks.readSnapshot = { channelId: "ch_wt_1", lastReadMessageId: "m1", lastReadSeq: 1, lastReadAt: null }
    mocks.readSnapshotFetching = false
    mocks.entryBoundaryPending = true

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.timelineReadObserver).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelId: "ch_wt_1", snapshotStatus: "pending" }),
    )

    mocks.entryBoundaryPending = false
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.timelineReadObserver).toHaveBeenLastCalledWith(
      expect.objectContaining({ channelId: "ch_wt_1", snapshotStatus: "ready" }),
    )
  })

  it("wires MessageBlockActionsContext, onOpenProfile, data-msg-id, and resolveExtraQuotableMessage for live and pending-terminal turns", () => {
    mocks.threads = [runningThread({ status: "running", activeTurnId: "wt_live_2" })]
    applyLocalWorkTurnDone("ch_wt_1", {
      turnId: "wt_pending_1",
      status: "completed",
      blocks: [{ kind: "text", text: "Pending terminal code reply" }],
      finalText: "Pending terminal code reply",
    })
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_live_2", { sessionPhase: "running", localPendingSync: true })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "wt_live_2",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Live streaming code reply" },
    })

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const pendingRow = view.getByTestId("work-pending-terminal-wt_pending_1")
    const liveRow = view.getByTestId("work-live-turn")

    expect(pendingRow).toHaveAttribute("data-msg-id", "live:wt_pending_1")
    expect(liveRow).toHaveAttribute("data-msg-id", "live:wt_live_2")

    const pendingBody = pendingRow.querySelector<HTMLElement>("[data-block-actions-enabled]")!
    const liveBody = liveRow.querySelector<HTMLElement>("[data-block-actions-enabled]")!
    expect(pendingBody).toHaveAttribute("data-block-actions-enabled", "true")
    expect(pendingBody).toHaveAttribute("data-has-quote-block", "true")
    expect(pendingBody).toHaveAttribute("data-has-open-profile", "true")
    expect(liveBody).toHaveAttribute("data-block-actions-enabled", "true")
    expect(liveBody).toHaveAttribute("data-has-quote-block", "true")
    expect(liveBody).toHaveAttribute("data-has-open-profile", "true")

    expect(mocks.latestResolveExtraQuotableMessage).toBeTypeOf("function")
    expect(mocks.latestResolveExtraQuotableMessage!("live:wt_pending_1")).toMatchObject({
      id: "live:wt_pending_1",
      authorName: "Codex",
    })
    expect(mocks.latestResolveExtraQuotableMessage!("live:wt_live_2")).toMatchObject({
      id: "live:wt_live_2",
      authorName: "Codex",
    })
  })

  it("restores an early-navigation failed draft directly into an already-mounted WorkThreadView composer", async () => {
    mocks.useRealComposerController = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]

    render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    await waitFor(() => expect(mocks.latestComposerController?.editor).toBeTruthy())
    const editor = mocks.latestComposerController!.editor!
    expect(editor.getText().trim()).toBe("")

    let delivered = false
    act(() => {
      delivered = enqueueWorkThreadPromptRestore("ch_wt_1", {
        text: "Recovered prompt after background send failure",
      })
    })
    expect(delivered).toBe(true)
    expect(editor.getText()).toContain("Recovered prompt after background send failure")
  })

  it("disables block quoting on live turns during selectMode and strips synthetic live: messageId when quoting", () => {
    mocks.threads = [runningThread({ status: "running", activeTurnId: "wt_live_q" })]
    startOptimisticWorkLiveTurn("ch_wt_1", "wt_live_q", { sessionPhase: "running", localPendingSync: true })
    applyWorkStreamEvent({
      type: "community:work.stream",
      channelId: "ch_wt_1",
      turnId: "wt_live_q",
      streamSeq: 0,
      patch: { op: "text_delta", blockIndex: 0, text: "Live quotable code" },
    })

    const view = render(
      <MessageListSelectModeContext value={true}>
        <WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />
      </MessageListSelectModeContext>,
    )
    const liveBody = view.getByTestId("work-live-turn").querySelector<HTMLElement>("[data-block-actions-enabled]")!
    expect(liveBody).toHaveAttribute("data-block-actions-enabled", "true")
    expect(liveBody).toHaveAttribute("data-has-quote-block", "false")
  })

  it("feeds active owner bots to Composer and sends leading @ownerBot#NNNN through unified channel send without botOnly bypass", async () => {
    const idleThread = runningThread({ status: "idle", activeTurnId: null })
    mocks.threads = [idleThread]
    mocks.bots = [
      {
        id: "bot_evan",
        name: "Evan You",
        discriminator: "6524",
        description: "Frontend",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
      {
        id: "bot_paused",
        name: "Paused Bot",
        discriminator: "1111",
        description: "Inactive",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: false,
        presence: "offline",
      },
    ]

    let resolveSend!: (res: { thread: WorkThreadSummary; turnId: string | null }) => void
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSend = resolve }),
    )

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerContext).toBe("work")
    expect(mocks.composerMembers.map((m) => `${m.name}#${m.discriminator}`)).toEqual(["Evan You#6524"])

    let accepted = false
    act(() => {
      accepted = mocks.lastSubmit?.("@Evan You#6524 review PR") ?? false
    })
    expect(accepted).toBe(true)
    expect(workStreamStore.state.get("ch_wt_1")?.optimisticPending).toBe(true)
    expect(activeRegistry!.runtime.messageStream.state.entries.get("dm:ch_wt_1")?.state.outboxByNonce.size).toBe(1)
    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "@Evan You#6524 review PR",
      }),
    )
    expect(mocks.sendTurn.mock.calls[0]?.[0]).not.toHaveProperty("bypassLocalWin")

    await act(async () => {
      resolveSend({ thread: idleThread, turnId: null })
      await Promise.resolve()
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()
    expect(view.queryByTestId("work-live-turn")).toBeNull()
  })

  it("lastRetryableUserMessage skips bot replies and only retries the owner's prompt", () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Agent failed" })]
    mocks.sendTurn.mockResolvedValue({ thread: runningThread(), turnId: "t_retry" })

    // 1. Owner prompt followed by a bot reply and a failed workTurn -> retries owner prompt, NOT bot reply
    mocks.messages = [
      { id: "m_owner_1", seq: 1, authorId: "u_owner", content: "Fix the bug" },
      { id: "m_bot_1", seq: 2, authorId: "bot_evan", authorName: "Evan You", content: "I checked the logs" },
      { id: "m_err_1", seq: 3, authorId: "u_owner", content: "Partial failed output", workTurn: { turnId: "t_fail_1", runtime: "codex", status: "failed", error: "Agent failed", blocks: [{ kind: "text", text: "Partial failed output" }] } },
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const retryBtn = view.getByTestId("mock-persisted-retry-m_err_1")
    act(() => {
      fireEvent.click(retryBtn)
    })
    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Fix the bug",
        retryMessageId: "m_owner_1",
      }),
    )

    // 2. Only a bot message precedes a failed workTurn -> no retryable owner prompt
    mocks.messages = [
      { id: "m_bot_only", seq: 1, authorId: "bot_evan", authorName: "Evan You", content: "Bot-initiated message" },
      { id: "m_err_2", seq: 2, authorId: "u_owner", content: "", workTurn: { turnId: "t_fail_2", runtime: "codex", status: "failed", error: "Agent failed", blocks: [] } },
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("mock-persisted-retry-m_err_2")).toBeNull()
    expect(view.queryByTestId("work-turn-retry-button")).toBeNull()
  })

  it("uses unified steer mode on a busy thread even when message starts with @ownerBot#NNNN", async () => {
    const busyThread = runningThread({ status: "running", activeTurnId: "turn_busy_1" })
    mocks.threads = [busyThread]
    mocks.bots = [
      {
        id: "bot_evan",
        name: "Evan You",
        discriminator: "6524",
        description: "Frontend",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
    ]
    startOptimisticWorkLiveTurn("ch_wt_1", "turn_busy_1", { sessionPhase: "running" })
    mocks.sendTurn.mockResolvedValueOnce({ thread: busyThread, mode: "steer", steerId: "st_1" })

    render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    act(() => {
      mocks.lastSubmit?.("@Evan You#6524 check logs while codex runs")
    })

    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "@Evan You#6524 check logs while codex runs",
        mode: "steer",
      }),
    )
    expect(mocks.sendTurn.mock.calls[0]?.[0]).not.toHaveProperty("bypassLocalWin")
    expect(workStreamStore.state.get("ch_wt_1")?.turnId).toBe("turn_busy_1")
  })

  it("renders TypingIndicator inline inside WorkThreadRuntimeBar without duplicating in ComposerAccessoryRail, shows @bot placeholder hint when owner bots exist, and wires emoji reaction handlers", () => {
    mocks.mountRealAccessoryRail = true
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    mocks.bots = []

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Ask Codex…")
    expect(view.getByTestId("mock-conversation-surface")).toHaveAttribute("data-typing-scope", "")
    expect(view.queryByTestId(tid.typingIndicator)).toBeNull()

    mocks.bots = [
      {
        id: "bot_dog",
        name: "DogBot",
        discriminator: "6524",
        description: "Frontend",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Ask Codex, or @bot to jump in…")

    const sub = { dmConversationId: "ch_wt_1" }
    const typingCtx = {
      queryClient: activeQueryClient!,
      viewerUserIdRef: { current: "u_owner" },
      matchesFocus: (e: { channelId?: string }) => e.channelId === sub.dmConversationId,
      sub,
    }

    // Unrelated channel typing event is ignored
    act(() => {
      handleTypingStart(
        { type: "community:typing.start", channelId: "ch_other", userId: "bot_dog", isBot: true, ttlMs: 30_000 },
        typingCtx,
      )
    })
    expect(view.queryByTestId(tid.typingIndicator)).toBeNull()

    // Focused work thread bot typing renders canonical TypingIndicator inline inside WorkThreadRuntimeBar (and NOT duplicated in ComposerAccessoryRail)
    act(() => {
      handleTypingStart(
        { type: "community:typing.start", channelId: "ch_wt_1", userId: "bot_dog", isBot: true, ttlMs: 30_000 },
        typingCtx,
      )
    })
    const indicators = view.getAllByTestId(tid.typingIndicator)
    expect(indicators).toHaveLength(1)
    const indicator = indicators[0]!
    expect(indicator).toHaveTextContent("DogBot is typing…")
    const runtimeBar = view.container.querySelector('[data-slot="work-thread-runtime-bar"]')!
    expect(runtimeBar.contains(indicator)).toBe(true)
    expect(view.queryByTestId(tid.composerAccessoryRail)).toBeNull()

    // Stopping clears the indicator
    act(() => {
      handleTypingStop(
        { type: "community:typing.stop", channelId: "ch_wt_1", userId: "bot_dog" },
        typingCtx,
      )
    })
    expect(view.queryByTestId(tid.typingIndicator)).toBeNull()

    // Emoji reactions wire directly to canonical reaction APIs scoped to dmId: channelId
    act(() => {
      mocks.latestMessageListProps?.onToggleReaction?.("m_1", "🔥")
      mocks.latestMessageListProps?.onReact?.("m_1", "👍")
    })
    expect(mocks.toggleReaction).toHaveBeenCalledWith({
      dmId: "ch_wt_1",
      messageId: "m_1",
      emoji: "🔥",
      userId: "u_owner",
    })
    expect(mocks.addReaction).toHaveBeenCalledWith({
      dmId: "ch_wt_1",
      messageId: "m_1",
      emoji: "👍",
      userId: "u_owner",
    })
  })

  it("renders canonical Members toggle in Header actions between Stop and Thread actions and lazily opens CommunityPanel via useChannelMembers", () => {
    mocks.threads = [runningThread({ status: "running", activeTurnId: "turn_live" })]
    mocks.channelMembers = [
      {
        id: "mem_owner",
        userId: "u_owner",
        name: "Gus",
        discriminator: "1813",
        avatar: "G",
        avatarVersion: 1,
        status: "online",
        sub: "",
        role: "owner",
        source: "explicit",
        isCreator: true,
        kind: "human",
      },
      {
        id: "mem_dogbot",
        userId: "bot_dog",
        name: "DogBot",
        discriminator: "6524",
        avatar: "D",
        avatarVersion: 1,
        status: "online",
        sub: "",
        role: "member",
        source: "explicit",
        isCreator: false,
        kind: "bot",
      },
    ]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    const stopBtn = view.getByTestId("work-thread-stop-button")
    const membersBtn = view.getByTestId("work-thread-members-button")
    const actionsBtn = view.getByRole("button", { name: "Thread actions" })
    expect(stopBtn.closest("header")).toBeTruthy()
    expect(membersBtn.closest("header")).toBeTruthy()
    expect(stopBtn.compareDocumentPosition(membersBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(membersBtn.compareDocumentPosition(actionsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(membersBtn).toHaveAttribute("aria-pressed", "false")
    expect(mocks.channelMembersCalls.every((c) => c.enabled === false)).toBe(true)

    fireEvent.click(membersBtn)
    expect(membersBtn).toHaveAttribute("aria-pressed", "true")
    expect(membersBtn.className).toContain("bg-accent")
    expect(mocks.channelMembersCalls.some((c) => c.channelId === "ch_wt_1" && c.enabled === true)).toBe(true)
    expect(view.getByText("DogBot")).toBeInTheDocument()
    expect(view.getByText("Gus")).toBeInTheDocument()

    fireEvent.click(membersBtn)
    expect(membersBtn).toHaveAttribute("aria-pressed", "false")
  })

  it("orders Work Thread @bot mention candidates by recent speakers first while preserving non-speaker order", () => {
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    mocks.bots = [
      {
        id: "bot_alpha",
        name: "Alpha",
        discriminator: "1001",
        description: "",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
      {
        id: "bot_beta",
        name: "Beta",
        discriminator: "1002",
        description: "",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
      {
        id: "bot_gamma",
        name: "Gamma",
        discriminator: "1003",
        description: "",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
      {
        id: "bot_delta",
        name: "Delta",
        discriminator: "1004",
        description: "",
        image: null,
        avatarVersion: 1,
        machineId: "m_1",
        runtime: "codex",
        modelName: null,
        reasoningEffort: null,
        runtimeConfigRevision: 1,
        isActive: true,
        presence: "online",
      },
    ]
    mocks.messages = [
      { id: "m_1", seq: 1, type: "chat", authorId: "bot_gamma", authorName: "Gamma", content: "earlier" },
      { id: "m_2", seq: 2, type: "chat", authorId: "u_owner", authorName: "Gus", content: "prompt" },
      { id: "m_3", seq: 3, type: "chat", authorId: "bot_beta", authorName: "Beta", content: "latest" },
      { id: "m_4", seq: 4, type: "system", authorId: "bot_delta", authorName: "Delta", content: "joined" },
    ]

    render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(mocks.composerMembers.map((m) => m.userId)).toEqual([
      "bot_beta",
      "bot_gamma",
      "bot_alpha",
      "bot_delta",
    ])
  })

  it("keeps historyStartKnown true during initial dmFeed.isLoading when outbox/live rows exist, and supports zero-shift frameless inline rename on both WorkThreadHero and WorkThreadHeader mutually exclusively", () => {
    mocks.renderHero = true
    mocks.dmLoading = true
    mocks.dmHistoryStartKnown = false
    mocks.threads = [runningThread({ title: "Fix mobile jump", status: "idle", activeTurnId: null })]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    // No outbox/live rows yet -> follows dmFeed.historyStartKnown (false)
    expect(mocks.latestMessageListProps?.historyStartKnown).toBe(false)

    // With an optimistic outbox row queued during dmFeed.isLoading -> stays true (no hero flicker)
    act(() => {
      mocks.lastSubmit?.("Optimistic message")
    })
    expect(mocks.latestMessageListProps?.historyStartKnown).toBe(true)

    // Hero displays thread.title (not project.name)
    const heroTitleBtn = view.getByTestId("work-thread-hero-title")
    expect(heroTitleBtn).toHaveTextContent("Fix mobile jump")

    // Clicking hero title opens canonical frameless Input; IME composing Enter is ignored; Escape cancels
    fireEvent.click(heroTitleBtn)
    const heroInput = view.getByTestId("work-thread-hero-title-input") as HTMLInputElement
    expect(heroInput).toHaveAttribute("data-variant", "frameless")
    expect(heroInput).toHaveClass("h-6", "leading-6")
    fireEvent.change(heroInput, { target: { value: "Draft IME" } })
    fireEvent.keyDown(heroInput, { key: "Enter", isComposing: true })
    expect(view.getByTestId("work-thread-hero-title-input")).toBeInTheDocument()
    expect(mocks.updateThread).not.toHaveBeenCalled()
    fireEvent.keyDown(heroInput, { key: "Escape" })
    expect(view.queryByTestId("work-thread-hero-title-input")).toBeNull()
    expect(mocks.updateThread).not.toHaveBeenCalled()

    // Clicking hero title -> whitespace-only does not commit; Enter + blur fires updateThread exactly once
    fireEvent.click(view.getByTestId("work-thread-hero-title"))
    const heroBlankInput = view.getByTestId("work-thread-hero-title-input") as HTMLInputElement
    fireEvent.change(heroBlankInput, { target: { value: "   " } })
    fireEvent.blur(heroBlankInput)
    expect(view.queryByTestId("work-thread-hero-title-input")).toBeNull()
    expect(mocks.updateThread).not.toHaveBeenCalled()

    fireEvent.click(view.getByTestId("work-thread-hero-title"))
    const heroInput2 = view.getByTestId("work-thread-hero-title-input") as HTMLInputElement
    fireEvent.change(heroInput2, { target: { value: "  Renamed from hero  " } })
    fireEvent.keyDown(heroInput2, { key: "Enter" })
    fireEvent.blur(heroInput2)
    expect(mocks.updateThread).toHaveBeenCalledTimes(1)
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", title: "Renamed from hero" },
      expect.any(Object),
    )

    // Blur commits changed title directly
    mocks.updateThread.mockClear()
    fireEvent.click(view.getByTestId("work-thread-hero-title"))
    const heroBlurInput = view.getByTestId("work-thread-hero-title-input") as HTMLInputElement
    fireEvent.change(heroBlurInput, { target: { value: "Blur saved title" } })
    fireEvent.blur(heroBlurInput)
    expect(mocks.updateThread).toHaveBeenCalledTimes(1)
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_1", title: "Blur saved title" },
      expect.any(Object),
    )

    // Single rename state machine: opening header rename cancels hero rename, and Escape on header does NOT reopen hero edit
    fireEvent.click(view.getByTestId("work-thread-hero-title"))
    expect(view.getByTestId("work-thread-hero-title-input")).toBeInTheDocument()
    fireEvent.doubleClick(view.getByTestId("work-thread-header-title"))
    expect(view.queryByTestId("work-thread-hero-title-input")).toBeNull()
    const headerInput = view.getByTestId("work-thread-header-title-input") as HTMLInputElement
    expect(headerInput).toHaveAttribute("data-variant", "frameless")
    expect(headerInput).toHaveClass("h-5", "leading-5")
    expect(headerInput).not.toHaveClass("h-7")
    fireEvent.keyDown(headerInput, { key: "Escape" })
    expect(view.queryByTestId("work-thread-header-title-input")).toBeNull()
    expect(view.queryByTestId("work-thread-hero-title-input")).toBeNull()
  })

  it("cancels empty failed turns and prevents old failed turns from rendering below newer user messages when sending follow-ups", () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Agent failed" })]
    mocks.messages = [
      { id: "m_u_1", seq: 1, authorId: "u_owner", content: "First prompt" },
      {
        id: "m_empty_fail",
        seq: 2,
        authorId: "u_owner",
        content: "",
        workTurn: {
          turnId: "t_empty_fail",
          runtime: "codex",
          status: "failed",
          error: "Agent failed",
          blocks: [{ kind: "reasoning", text: "Intermediate thinking only" }],
        },
      },
    ]

    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    // Empty failed turn with only intermediate reasoning is suppressed from the message timeline
    expect(view.queryByTestId("mock-msg-m_empty_fail")).toBeNull()
    expect(view.getByTestId("mock-msg-m_u_1")).toBeInTheDocument()
    // Quiet footer error banner + Retry remains available
    expect(view.getByTestId("work-thread-error-banner")).toBeInTheDocument()

    // Local-done empty failed turn is also dropped cleanly instead of lingering in workStreamStore
    act(() => {
      applyLocalWorkTurnDone("ch_wt_1", {
        turnId: "t_local_empty_fail",
        status: "failed",
        blocks: [{ kind: "reasoning", text: "Trying tool..." }],
        finalText: "",
        error: "Rate limited",
      })
    })
    expect(workStreamStore.state.get("ch_wt_1")).toBeUndefined()

    // Non-empty failed local terminal turn is cleared immediately when user sends a newer prompt (never sandwiched below it)
    act(() => {
      applyLocalWorkTurnDone("ch_wt_1", {
        turnId: "t_local_partial_fail",
        status: "failed",
        blocks: [{ kind: "text", text: "Half reply before crash" }],
        finalText: "Half reply before crash",
        error: "Crash",
      })
    })
    expect(view.getByTestId("work-live-turn")).toBeInTheDocument()

    mocks.sendTurn.mockResolvedValueOnce({ thread: runningThread({ status: "running", activeTurnId: "t_next" }), turnId: "t_next" })
    act(() => {
      mocks.lastSubmit?.("New user message must be newest")
    })
    // Prior failed turn is NOT archived into pendingTerminals below the new user message
    expect(view.queryByTestId("work-pending-terminal-t_local_partial_fail")).toBeNull()
    expect(view.getByTestId("work-live-status")).toHaveTextContent("Reading")
  })

  it("hides a stale failed liveTurn when a newer cross-device human message arrives before the next turn starts", () => {
    mocks.threads = [runningThread({ status: "failed", activeTurnId: null, lastError: "Previous crash" })]
    mocks.messages = [
      { id: "m_u_1", seq: 1, authorId: "u_owner", content: "First prompt", createdAt: "2026-12-18T10:00:00.000Z" },
    ]
    const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    act(() => {
      applyLocalWorkTurnDone("ch_wt_1", {
        turnId: "t_stale_fail",
        status: "failed",
        blocks: [{ kind: "text", text: "Partial before crash" }],
        finalText: "Partial before crash",
        error: "Previous crash",
      })
    })
    expect(view.getByTestId("work-live-turn")).toBeInTheDocument()

    // Newer human message arrives from another client/Inbox after the failed turn started
    mocks.messages = [
      ...mocks.messages,
      {
        id: "m_u_2",
        seq: 2,
        authorId: "u_owner",
        content: "Follow-up from phone",
        createdAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.queryByTestId("work-live-turn")).toBeNull()
  })

  it("propagates useBots loading, error, and retry state into WorkThreadComposer mentionCandidates", () => {
    const refetch = vi.fn().mockResolvedValue(undefined)
    mocks.bots = []
    mocks.threads = [runningThread({ status: "idle", activeTurnId: null })]
    mocks.botsQueryOverride = { isPending: true, isError: false, isFetching: true, refetch }
    try {
      const view = render(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
      expect(mocks.lastMentionCandidates).toMatchObject({ loading: true, failed: false })

      mocks.botsQueryOverride = { isPending: false, isError: true, isFetching: false, refetch }
      view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
      expect(mocks.lastMentionCandidates).toMatchObject({ loading: false, failed: true })
      mocks.lastMentionCandidates?.retry?.()
      expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })

      mocks.botsQueryOverride = { isPending: false, isError: true, isFetching: true, refetch }
      view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
      expect(mocks.lastMentionCandidates).toMatchObject({ loading: true, failed: false })
      view.unmount()
    } finally {
      mocks.botsQueryOverride = null
    }
  })
})
