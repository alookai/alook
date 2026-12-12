import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import { applyWorkStreamEvent, resetWorkStreamStore } from "@/stores/community/work-stream"
import { WorkThreadView } from "./work-thread-view"

const mocks = vi.hoisted(() => ({
  sendTurn: vi.fn(),
  stopThread: vi.fn(),
  updateThread: vi.fn(),
  deleteThread: vi.fn(),
  uploadFile: vi.fn(),
  deleteMessage: vi.fn(),
  messages: [] as Array<{ id: string; content?: string; workTurn?: { turnId: string; runtime: string } }>,
  threads: [] as WorkThreadSummary[],
  lastSubmit: null as null | ((markdown: string, attachments?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => Promise<void>),
}))

function runningThread(): WorkThreadSummary {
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
  }),
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [{ id: "m_1", displayName: "mac-studio", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] }],
  }),
}))
vi.mock("@/hooks/community/use-runtime-models", () => ({
  useRuntimeModels: () => ({ isPending: false, error: null, onOpenChange: vi.fn(), retry: vi.fn() }),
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
  }) => (
    <div data-testid="mock-conversation-surface">
      {header}
      {messageListProps?.trailingContent}
      {footer}
    </div>
  ),
}))
vi.mock("@/components/community/messages/markdown/message-body", () => ({
  MessageBody: ({ text }: { text: string }) => <div>{text}</div>,
}))
vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({ onDeferredSubmit }: { onDeferredSubmit: (md: string, atts?: unknown[], mentionType?: "everyone", meta?: { inferredReplyToId?: string }) => Promise<void> }) => {
    mocks.lastSubmit = onDeferredSubmit
    return <div data-testid="mock-composer" />
  },
}))
vi.mock("@/hooks/community/use-work-threads", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-work-threads")>("@/hooks/community/use-work-threads")
  return {
    ...actual,
    useWorkLiveSnapshot: vi.fn(),
    useWorkThreadChannelSubscription: vi.fn(),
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
    useStopWorkThread: () => ({ isPending: false, mutate: mocks.stopThread }),
    useUpdateWorkThread: () => ({ mutate: mocks.updateThread }),
    useDeleteWorkThread: () => ({ mutate: mocks.deleteThread }),
  }
})

describe("WorkThreadView (Route B)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetWorkStreamStore()
    mocks.lastSubmit = null
    mocks.messages = []
    mocks.threads = [runningThread()]
  })

  it("mounts ConversationSurface, streams live turn, stops running turn, and uploads attachments via useUploadFile", async () => {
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
      attachments: ["att_1"],
      replyToId: "m_prev",
    })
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
})
