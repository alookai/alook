import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { openWorkDraft, patchWorkDraft, resetWorkDraft, useWorkDraft } from "./work-draft-store"
import { WorkDraftThreadView } from "./work-draft-thread-view"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  sendTurn: vi.fn(),
  uploadFile: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
  onDeferredSubmit: null as null | ((markdown: string, attachments?: unknown[]) => Promise<void>),
}))

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError },
}))

vi.mock("@/lib/api/client", () => ({
  toastApiError: mocks.toastApiError,
}))

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "u-owner", name: "Owner", avatar: null }),
}))

vi.mock("@/contexts/view-activity", () => ({
  useConversationActivity: () => true,
}))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => "desktop",
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [
      {
        id: "m-1",
        displayName: "MacBook",
        hostname: "macbook.local",
        platform: "darwin",
        arch: "arm64",
        osRelease: "24.0.0",
        daemonVersion: "0.1.94",
        status: "online",
        availableRuntimes: [
          { id: "claude", status: "healthy" },
          { id: "codex-app", status: "healthy" },
        ],
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ],
  }),
}))

vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-work-threads")>()
  return {
    pickDefaultWorkRuntime: () => "claude",
    useIsMountedRef: actual.useIsMountedRef,
    useWorkThreads: () => ({ data: { projects: [], threads: [] } }),
    useCreateWorkThread: () => ({ isPending: false, mutateAsync: mocks.createThread }),
    useSendWorkTurn: () => ({ isPending: false, mutateAsync: mocks.sendTurn }),
  }
})

vi.mock("@/hooks/community/mutations", () => ({
  useUploadFile: () => ({ mutateAsync: mocks.uploadFile }),
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => null,
}))

vi.mock("@/components/community/channels/conversation-surface", () => ({
  ConversationSurface: ({ header, bodyOverride, footer }: { header: React.ReactNode; bodyOverride: React.ReactNode; footer: React.ReactNode }) => (
    <div>
      {header}
      {bodyOverride}
      {footer}
    </div>
  ),
}))

vi.mock("@/components/community/channels/message-header", () => ({
  MessageHeader: ({ identity }: { identity: React.ReactNode }) => <div>{identity}</div>,
  MessageHeaderMobileBack: () => null,
}))

vi.mock("@/components/community/messages/composer/composer", () => ({
  Composer: ({ onDeferredSubmit }: { onDeferredSubmit?: (markdown: string, attachments?: unknown[]) => Promise<void> }) => {
    mocks.onDeferredSubmit = onDeferredSubmit ?? null
    return <div data-testid="mock-draft-composer" />
  },
}))

vi.mock("./work-thread-runtime-bar", () => ({
  WorkThreadRuntimeBar: () => <div data-testid="mock-runtime-bar" />,
}))

describe("WorkDraftThreadView submit races & retry params", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.onDeferredSubmit = null
    resetWorkDraft()
    openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "claude", model: "claude-sonnet-4-6", effort: "medium" })
  })

  afterEach(() => {
    act(() => {
      resetWorkDraft()
    })
  })

  it("rejects concurrent double-submit without clearing draft and skips stale navigation on draft switch or unmount", async () => {
    let resolveSend!: () => void
    mocks.createThread.mockResolvedValue({ thread: { channelId: "ch-new-1" } })
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveSend = resolve }),
    )

    const onCreatedThread = vi.fn()
    const view = render(
      <WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />,
    )

    expect(mocks.onDeferredSubmit).toBeTypeOf("function")

    let firstSubmit!: Promise<void>
    await act(async () => {
      firstSubmit = mocks.onDeferredSubmit!("Hello draft")
      await Promise.resolve()
    })

    // Second concurrent submit MUST reject so deferred Composer preserves input instead of silently clearing.
    await expect(mocks.onDeferredSubmit!("Second prompt")).rejects.toThrow(/already submitting/i)
    expect(mocks.toastApiError).not.toHaveBeenCalled()

    // Switching draft while first submit is in-flight bumps draft.revision.
    act(() => {
      openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "codex-app", model: null, effort: null })
    })

    await act(async () => {
      resolveSend()
      await firstSubmit
    })

    expect(onCreatedThread).not.toHaveBeenCalled()

    // Unmount during an in-flight submit also skips onCreatedThread and state updates cleanly.
    let resolveSend2!: () => void
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-new-2" } })
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveSend2 = resolve }),
    )
    let secondSubmit!: Promise<void>
    await act(async () => {
      secondSubmit = mocks.onDeferredSubmit!("Unmount prompt")
      await Promise.resolve()
    })
    view.unmount()
    await act(async () => {
      resolveSend2()
      await secondSubmit
    })
    expect(onCreatedThread).not.toHaveBeenCalled()
  })

  it("reuses the created unstarted thread and forwards updated runtime/model/effort on retry after failed sendTurn", async () => {
    const onCreatedThread = vi.fn()
    function Probe() {
      const d = useWorkDraft()
      return <div data-rev={d.revision}><WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} /></div>
    }
    render(<Probe />)

    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-retry-1" } })
    mocks.sendTurn.mockRejectedValueOnce(new Error("Machine offline"))

    await act(async () => {
      await expect(mocks.onDeferredSubmit!("Retry prompt")).rejects.toThrow("Machine offline")
    })
    expect(mocks.createThread).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      channelId: "ch-retry-1",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
    }))

    // Update model & effort while keeping runtime="claude" -> reuses ch-retry-1 and forwards updated params.
    act(() => {
      patchWorkDraft({ model: "claude-opus-4-6", effort: "high" })
    })
    mocks.sendTurn.mockRejectedValueOnce(new Error("Still offline"))
    await act(async () => {
      await expect(mocks.onDeferredSubmit!("Retry prompt")).rejects.toThrow("Still offline")
    })
    expect(mocks.createThread).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      channelId: "ch-retry-1",
      runtime: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    }))

    // Switching runtime before retry reuses the unstarted ch-retry-1 instead of creating an orphaned empty thread.
    act(() => {
      patchWorkDraft({ runtime: "codex-app", model: "gpt-5.4", effort: "low" })
    })
    mocks.sendTurn.mockResolvedValueOnce({ ok: true })
    await act(async () => {
      await mocks.onDeferredSubmit!("Retry prompt")
    })
    expect(mocks.createThread).toHaveBeenCalledTimes(1)
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      channelId: "ch-retry-1",
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "low",
    }))
    expect(onCreatedThread).toHaveBeenCalledWith("ch-retry-1")
  })

  it("anchors the draft hero with scrollable mt-auto flex layout and zero height transitions", () => {
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    const canvas = view.getByTestId("work-draft-canvas")
    const viewport = canvas.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    const content = canvas.querySelector<HTMLElement>('[data-slot="scroll-area-content"]')!
    const hero = view.getByTestId("work-draft-hero")

    expect(canvas).toHaveAttribute("data-slot", "work-draft-canvas")
    expect(canvas).toHaveClass("min-h-0", "flex-1")
    expect(viewport).toHaveClass("h-full", "overflow-y-auto")
    expect(content).toHaveClass("flex", "min-h-full", "flex-col")
    expect(hero).toHaveClass("mt-auto")
    expect(hero.className).not.toMatch(/transition/)
    expect(hero).toHaveTextContent("New thread")
  })
})
