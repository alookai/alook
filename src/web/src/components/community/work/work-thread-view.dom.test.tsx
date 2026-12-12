import { useEffect, type ReactElement } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { EditorContent } from "@tiptap/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render as rawRender, waitFor } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import { useComposerController } from "@/components/community/messages/composer/use-composer-controller"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import {
  applyLocalWorkTurnDone,
  applyWorkStreamEvent,
  getWorkPendingTerminalTurns,
  patchWorkLiveTurnMeta,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import { WorkThreadView } from "./work-thread-view"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  sendTurn: vi.fn(),
  dequeuePrompt: vi.fn(),
  respondInput: vi.fn(),
  stopThread: vi.fn(),
  updateThread: vi.fn(),
  updateThreadAsync: vi.fn(),
  deleteThread: vi.fn(),
  uploadFile: vi.fn(),
  deleteMessage: vi.fn(),
  toast: vi.fn(),
  toastDismiss: vi.fn(),
  toastError: vi.fn(),
  navigatePath: vi.fn(),
  machineStatus: "online" as "online" | "offline",
  wsStatus: "connected" as "connected" | "reconnecting" | "failed",
  messages: [] as Array<{ id: string; content?: string; workTurn?: { turnId: string; runtime: string } }>,
  threads: [] as WorkThreadSummary[],
  lastSubmit: null as null | ((markdown: string, attachments?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => Promise<void>),
  surfaceRenderCount: 0,
  runtimeBarRenderCount: 0,
  composerRenderCount: 0,
  composerMountCount: 0,
  useRealComposerController: false,
  latestComposerController: null as ReturnType<typeof useComposerController> | null,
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
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({
    previewImage: vi.fn(),
    previewAttachment: vi.fn(),
    openProfile: vi.fn(),
    goBackMobile: vi.fn(),
    navigatePath: mocks.navigatePath,
  }),
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [{ id: "m_1", displayName: "mac-studio", status: mocks.machineStatus, availableRuntimes: [{ id: "codex", status: "healthy" }] }],
  }),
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
    isLoading: false,
    isFetching: false,
    hasMore: false,
    historyStartKnown: true,
    isFetchingOlder: false,
    hasMoreNewer: false,
    isFetchingNewer: false,
    presentPending: false,
  }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useUploadFile: () => ({ mutateAsync: mocks.uploadFile }),
  useDeleteMessage: () => ({ mutateAsync: mocks.deleteMessage }),
}))
vi.mock("@/hooks/community/use-community-ws", () => ({
  communityWsSubscribe: vi.fn(),
  communityWsUnsubscribe: vi.fn(),
}))
vi.mock("@/components/community/channels/conversation-surface", () => ({
  ConversationSurface: ({
    header,
    messageListProps,
    footer,
  }: {
    header: React.ReactNode
    messageListProps?: { trailingContent?: React.ReactNode }
    footer: React.ReactNode
  }) => {
    mocks.surfaceRenderCount += 1
    return (
      <div data-testid="mock-conversation-surface">
        {header}
        {messageListProps?.trailingContent}
        {footer}
      </div>
    )
  },
}))
vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({ text }: { text: string }) => <div>{text}</div>,
}))
function RealComposerControllerHarness({
  channel,
  placeholder,
  draftKey,
  onDeferredSubmit,
}: {
  channel: string
  placeholder?: string
  draftKey?: string
  onDeferredSubmit: (md: string, atts?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => Promise<void>
}) {
  const ctrl = useComposerController(
    {
      channel,
      context: "dm",
      members: [],
      sendContract: "deferred",
      hideAttach: false,
      hideEmoji: true,
      autoFocus: false,
      draftKey,
      placeholder,
      onDeferredSubmit,
    },
    null,
  )
  useEffect(() => {
    mocks.latestComposerController = ctrl
  }, [ctrl])
  return (
    <div data-testid="mock-composer" data-channel={channel} data-placeholder={placeholder}>
      <EditorContent editor={ctrl.editor} />
      <button type="button" data-testid="real-composer-send" onClick={ctrl.onSend}>Send</button>
    </div>
  )
}

vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({
    channel,
    placeholder,
    draftKey,
    onDeferredSubmit,
  }: {
    channel: string
    placeholder?: string
    draftKey?: string
    onDeferredSubmit: (md: string, atts?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => Promise<void>
  }) => {
    useEffect(() => {
      mocks.composerMountCount += 1
    }, [])
    mocks.composerRenderCount += 1
    mocks.lastSubmit = onDeferredSubmit
    if (mocks.useRealComposerController) {
      return (
        <RealComposerControllerHarness
          channel={channel}
          placeholder={placeholder}
          draftKey={draftKey}
          onDeferredSubmit={onDeferredSubmit}
        />
      )
    }
    return <div data-testid="mock-composer" data-channel={channel} data-placeholder={placeholder} />
  },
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
    mocks.apiFetch.mockResolvedValue({ live: null })
    mocks.lastSubmit = null
    mocks.machineStatus = "online"
    mocks.wsStatus = "connected"
    mocks.messages = []
    mocks.threads = [runningThread()]
    mocks.surfaceRenderCount = 0
    mocks.runtimeBarRenderCount = 0
    mocks.composerRenderCount = 0
    mocks.composerMountCount = 0
    mocks.useRealComposerController = false
    mocks.latestComposerController = null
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
    expect(view.getByTestId("mock-conversation-surface")).toBeInTheDocument()
    expect(view.getByText("Streaming live token…")).toBeInTheDocument()
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Steer active turn…")

    fireEvent.click(view.getByTestId("work-thread-stop-button"))
    expect(mocks.stopThread).toHaveBeenCalledWith("ch_wt_1", expect.any(Object))

    const file = new File(["img"], "shot.png", { type: "image/png" })
    const thumbnailBlob = new Blob(["jpg"], { type: "image/jpeg" })
    mocks.uploadFile.mockResolvedValueOnce({ id: "att_1" })
    mocks.sendTurn.mockRejectedValueOnce(new Error("transient"))
    mocks.sendTurn.mockResolvedValueOnce({})

    await act(async () => {
      await expect(mocks.lastSubmit?.("Check shot", [{ file, thumbnailBlob, width: 640, height: 480 }], undefined, { inferredReplyToId: "m_prev" })).rejects.toThrow("transient")
    })
    const firstNonce = (mocks.sendTurn.mock.calls[0]?.[0] as { clientNonce?: string })?.clientNonce
    expect(firstNonce).toBeTruthy()

    await act(async () => {
      await mocks.lastSubmit?.("Check shot", [{ file, thumbnailBlob, width: 640, height: 480 }], undefined, { inferredReplyToId: "m_prev" })
    })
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

    // Switching to Queue mode routes follow-up prompt with mode: "queue"
    fireEvent.click(view.getByTestId("work-send-mode-queue"))
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Queue follow-up prompt…")
    mocks.sendTurn.mockResolvedValueOnce({})
    await act(async () => {
      await mocks.lastSubmit?.("Run lint next")
    })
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
    mocks.wsStatus = "reconnecting"
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)
    expect(view.getByText("Preserved live output")).toBeInTheDocument()
    const reconnectingBanner = view.getByTestId("work-connection-banner")
    expect(reconnectingBanner).toHaveTextContent("Reconnecting to live session…")
    const reconnectingSpan = reconnectingBanner.querySelector("span")!
    expect(reconnectingSpan.classList.contains("truncate")).toBe(false)
    expect(reconnectingSpan.classList.contains("sm:truncate")).toBe(true)
  })

  it("renders waiting_input cards for approval, question (multi-select + custom), and plan, and wires respond API", async () => {
    mocks.respondInput.mockResolvedValue({ ok: true })

    // 1. Approval card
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
    expect(view.getByTestId("work-pending-input-card")).toHaveAttribute("data-kind", "approval")
    expect(view.getByText("Permission needed")).toBeInTheDocument()
    expect(view.getByText("pnpm test")).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-option-approve"))
    })
    expect(mocks.respondInput).toHaveBeenCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_approval",
      turnId: "turn_live",
      optionId: "approve",
      approved: true,
    })

    // 2. Question card (multi-select + custom answer)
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
    fireEvent.click(view.getByTestId("work-pending-option-web"))
    fireEvent.click(view.getByTestId("work-pending-option-mobile"))
    fireEvent.change(view.getByTestId("work-pending-input-text"), { target: { value: "Skip docs" } })
    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-submit-button"))
    })
    expect(mocks.respondInput).toHaveBeenLastCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_question",
      turnId: "turn_live",
      optionId: "web",
      text: "Web UI\nMobile\nSkip docs",
    })

    // 3. Plan card (feedback submission)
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
    fireEvent.change(view.getByTestId("work-pending-input-text"), { target: { value: "Keep existing testids" } })
    await act(async () => {
      fireEvent.click(view.getByTestId("work-pending-feedback-button"))
    })
    expect(mocks.respondInput).toHaveBeenLastCalledWith({
      channelId: "ch_wt_1",
      requestId: "req_plan",
      turnId: "turn_live",
      approved: false,
      text: "Keep existing testids",
    })
  })

  it("renders queued prompts strip with dequeue action plus sessionPhase and subagents in live turn", () => {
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

    expect(view.getByTestId("work-live-status")).toHaveTextContent("Compacting…")
    const footerOverlay = view.container.querySelector('[data-slot="work-footer-overlay"]')!
    expect(footerOverlay.className).toContain("absolute")
    expect(footerOverlay.className).toContain("bottom-full")
    expect(footerOverlay.className).toContain("h-0")
    expect(footerOverlay.className).toContain("justify-end")
    expect(footerOverlay.contains(view.getByTestId("work-live-subagents"))).toBe(true)
    expect(footerOverlay.contains(view.getByTestId("work-queued-prompts"))).toBe(true)
    expect(view.getByTestId("work-live-subagents")).toBeInTheDocument()
    expect(view.getByTestId("work-subagent-sub_1")).toHaveTextContent("Researcher")
    expect(view.getByTestId("work-subagent-sub_2")).toHaveTextContent("Verifier")
    expect(view.getByTestId("work-queued-prompts")).toHaveTextContent("Queued (1)")
    const queuedRow = view.getByTestId("work-queued-prompt-q_1")
    expect(queuedRow).toHaveTextContent("Then update docs")
    expect(queuedRow.classList.contains("min-h-9")).toBe(true)
    expect(queuedRow.classList.contains("sm:min-h-7")).toBe(true)
    const removeBtn = view.getByTestId("work-queued-remove-q_1")
    expect(removeBtn.classList.contains("size-9")).toBe(true)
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
          kind: "approval",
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
          kind: "approval",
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
    expect(view.getByTestId("mock-composer")).toHaveAttribute("data-placeholder", "Ask Codex (automatic) in ~/work/alook…")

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
          contextTokens: 100_000,
          contextWindow: 200_000,
          contextPercent: 50,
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

    expect(view.getByTestId("work-session-phase")).toHaveTextContent("Compacting…")
    expect(view.getByTestId("work-usage-indicator")).toHaveTextContent("50% ctx")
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
    await waitFor(() => expect(mocks.sendTurn).toHaveBeenCalledTimes(1))

    // Mid-flight Turn-1 auto-title arrives while sendTurn is still pending
    mocks.threads = [
      runningThread({ title: "Investigate mobile scroll jump", status: "running", activeTurnId: "turn_1" }),
    ]
    view.rerender(<WorkThreadView channelId="ch_wt_1" onMobileBack={vi.fn()} onDeleted={vi.fn()} />)

    await act(async () => {
      resolveSend({ ok: true })
      await Promise.resolve()
    })

    expect(mocks.sendTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "ch_wt_1",
        content: "Investigate mobile scroll jump",
      }),
    )
    await waitFor(() => expect(editor.isEmpty).toBe(true))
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
})
