import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import {
  extractAvailableWorkRuntimeIds,
  openWorkDraft,
  patchWorkDraft,
  rememberWorkRuntimeDefaults,
  resetWorkDraft,
  useWorkDraft,
} from "./work-draft-store"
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
  ] as Array<{
    id: string
    displayName: string
    hostname: string
    platform: string
    arch: string
    osRelease: string
    daemonVersion: string
    status: string
    availableRuntimes: Array<{ id: string; status: string }>
    createdAt: string
    updatedAt: string
  }>,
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
    machines: mocks.machines,
  }),
}))

vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-work-threads")>()
  return {
    pickDefaultWorkRuntime: actual.pickDefaultWorkRuntime,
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
    mocks.machines = [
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
    ]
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

  it("P1-1a: validates cached runtime defaults against target machine availableRuntimes instead of picking an unsupported runtime cross-machine", () => {
    const codexOnlyMachine = {
      id: "m-codex",
      displayName: "Linux Box",
      hostname: "linux.local",
      platform: "linux",
      arch: "x64",
      osRelease: "6.8.0",
      daemonVersion: "0.1.94",
      status: "online",
      availableRuntimes: [{ id: "codex-app", status: "healthy" }],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    }
    mocks.machines = [mocks.machines[0]!, codexOnlyMachine]

    // Machine A cached claude + claude-opus-4-6 in both scratch and __default__
    rememberWorkRuntimeDefaults(null, {
      runtime: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    })

    // 1. Opening a draft on codex-only Machine B via openWorkDraft rejects cached claude and falls back cleanly to codex-app
    act(() => {
      openWorkDraft({
        projectId: null,
        machineId: "m-codex",
        cwd: null,
        gitBranch: null,
        runtime: "codex-app",
        model: null,
        effort: null,
        availableRuntimes: extractAvailableWorkRuntimeIds(codexOnlyMachine),
      })
    })
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "")

    // 2. Cold hydration (draft.runtime === null) on Machine B also rejects cached claude from localStorage
    act(() => {
      resetWorkDraft()
      openWorkDraft({
        projectId: null,
        machineId: "m-codex",
        cwd: null,
        gitBranch: null,
        runtime: null,
        model: null,
        effort: null,
        availableRuntimes: extractAvailableWorkRuntimeIds(codexOnlyMachine),
      })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "")

    // 3. Even if an unsupported in-memory draft.runtime="claude" was opened before machines loaded, WorkDraftThreadView falls back to codex-app
    act(() => {
      openWorkDraft({
        projectId: null,
        machineId: "m-codex",
        cwd: null,
        gitBranch: null,
        runtime: "claude",
        model: "claude-opus-4-6",
        effort: "high",
      })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "")
  })

  it("P1-1b: gives D1 project.default* precedence over global localStorage __default__ and __runtime__ on cold reload", () => {
    // Seed global __default__ (claude) and __runtime__:codex-app (gpt-5.4-mini) from unrelated scopes
    rememberWorkRuntimeDefaults("other-proj", {
      runtime: "codex-app",
      model: "gpt-5.4-mini",
      effort: "low",
    })
    rememberWorkRuntimeDefaults(null, {
      runtime: "claude",
      model: "claude-opus-4-6",
      effort: "high",
    })

    mocks.projects = [
      {
        id: "proj-d1",
        machineId: "m-1",
        name: "d1-project",
        cwd: "/repo/d1",
        gitBranch: "main",
        defaultRuntime: "codex-app",
        defaultModel: "gpt-5.4",
        defaultEffort: "medium",
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
      {
        id: "proj-d1-default-model",
        machineId: "m-1",
        name: "d1-default-model",
        cwd: "/repo/d1-default",
        gitBranch: "main",
        defaultRuntime: "codex-app",
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-13T00:00:00.000Z",
        updatedAt: "2026-12-13T00:00:00.000Z",
      },
    ]

    // Cold reload where draft.runtime is null -> D1 project.default* MUST win over global __default__ & __runtime__
    act(() => {
      resetWorkDraft()
      openWorkDraft({
        projectId: "proj-d1",
        machineId: "m-1",
        cwd: "/repo/d1",
        gitBranch: "main",
        runtime: null,
        model: null,
        effort: null,
        hasExplicitDefaults: true,
      })
    })
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "gpt-5.4")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "medium")

    // Changing only effort from cold reload keeps D1 runtime & model intact (never falls back to global __default__)
    act(() => {
      mocks.onUpdateDraft?.({ effort: "high" })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "gpt-5.4")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "high")

    // Explicit D1 defaultRuntime with null defaultModel/defaultEffort must NOT be clobbered by __runtime__:codex-app
    act(() => {
      resetWorkDraft()
      openWorkDraft({
        projectId: "proj-d1-default-model",
        machineId: "m-1",
        cwd: "/repo/d1-default",
        gitBranch: "main",
        runtime: null,
        model: null,
        effort: null,
        hasExplicitDefaults: true,
      })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "")
  })
})
