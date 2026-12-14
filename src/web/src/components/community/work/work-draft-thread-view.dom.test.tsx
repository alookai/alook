import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { openWorkDraft, patchWorkDraft, resetWorkDraft, useWorkDraft } from "./work-draft-store"
import { WorkDraftThreadView } from "./work-draft-thread-view"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  sendTurn: vi.fn(),
  updateProject: vi.fn(),
  uploadFile: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
  onDeferredSubmit: null as null | ((markdown: string, attachments?: unknown[]) => Promise<void>),
  onUpdateDraft: null as null | ((patch: { runtime?: string; model?: string | null; effort?: string | null }) => void),
  projects: [] as Array<{
    id: string
    machineId: string | null
    name: string
    cwd: string
    gitBranch: string | null
    defaultRuntime: string | null
    defaultModel: string | null
    defaultEffort: string | null
    createdAt: string
    updatedAt: string
  }>,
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
    useWorkThreads: () => ({ data: { projects: mocks.projects, threads: [] } }),
    useCreateWorkThread: () => ({ isPending: false, mutateAsync: mocks.createThread }),
    useSendWorkTurn: () => ({ isPending: false, mutateAsync: mocks.sendTurn }),
    useUpdateWorkProject: () => ({ isPending: false, mutate: mocks.updateProject }),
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
  WorkThreadRuntimeBar: ({
    thread,
    open,
    onUpdateThread,
  }: {
    thread: { runtime: string; model: string | null; effort: string | null }
    open?: boolean
    onUpdateThread: (patch: { runtime?: string; model?: string | null; effort?: string | null }) => void
  }) => {
    mocks.onUpdateDraft = onUpdateThread
    return (
      <div
        data-testid="mock-runtime-bar"
        data-runtime={thread.runtime}
        data-model={thread.model ?? ""}
        data-effort={thread.effort ?? ""}
        data-open={String(Boolean(open))}
      />
    )
  },
}))

describe("WorkDraftThreadView submit races & retry params", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.onDeferredSubmit = null
    mocks.onUpdateDraft = null
    mocks.projects = []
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

  it("persists default model & effort to localStorage and project defaults, surviving resetWorkDraft and runtime switches", () => {
    mocks.projects = [
      {
        id: "proj-1",
        machineId: "m-1",
        name: "alook",
        cwd: "/repo/alook",
        gitBranch: "main",
        defaultRuntime: null,
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ]
    act(() => {
      openWorkDraft({ projectId: "proj-1", machineId: "m-1", cwd: "/repo/alook", gitBranch: "main", runtime: null, model: null, effort: null })
    })
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)

    act(() => {
      mocks.onUpdateDraft?.({ model: "claude-opus-4-6", effort: "high" })
    })
    expect(mocks.updateProject).toHaveBeenCalledWith({
      projectId: "proj-1",
      defaultRuntime: "claude",
      defaultModel: "claude-opus-4-6",
      defaultEffort: "high",
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "claude-opus-4-6")

    // Switch to codex-app, set a codex model, then switch back to claude -> restores claude-opus-4-6
    act(() => {
      mocks.onUpdateDraft?.({ runtime: "codex-app" })
    })
    act(() => {
      mocks.onUpdateDraft?.({ model: "gpt-5.4", effort: "medium" })
    })
    act(() => {
      mocks.onUpdateDraft?.({ runtime: "claude" })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "claude-opus-4-6")

    // Reopening a fresh draft with no explicit defaults restores the saved default model/effort
    act(() => {
      resetWorkDraft()
      openWorkDraft({ projectId: "proj-1", machineId: "m-1", cwd: "/repo/alook", gitBranch: "main", runtime: null, model: null, effort: null })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "claude")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "claude-opus-4-6")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "high")
  })

  it("renders the draft Agent keycap as an interactive button with tactile press styling that opens the runtime picker", () => {
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    const keycap = view.getByTestId("work-draft-empty-icon")
    expect(keycap.tagName).toBe("BUTTON")
    expect(keycap.className).toContain("cursor-pointer")
    expect(keycap.className).toContain("active:translate-y-0.5")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-open", "false")
    fireEvent.click(keycap)
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-open", "true")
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
