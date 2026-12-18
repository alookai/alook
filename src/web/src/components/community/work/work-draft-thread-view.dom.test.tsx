import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { ComposerHandle } from "@/components/community/messages/composer/composer"
import {
  subscribeWorkThreadPromptRestore,
  type WorkThreadPromptRestorePayload,
} from "@/stores/community/work-prompt-restore"
import { resolveDefaultWorkRuntime } from "@/lib/community/bots/machines"
import {
  extractAvailableWorkRuntimeIds,
  getWorkDraftRevision,
  openWorkDraft,
  patchWorkDraft,
  rememberWorkRuntimeDefaults,
  resetWorkDraft,
} from "./work-draft-store"
import { WorkDraftThreadView } from "./work-draft-thread-view"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  sendTurn: vi.fn(),
  updateProject: vi.fn(),
  uploadFile: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
  restoreDraft: vi.fn(),
  composerSendContract: null as null | string,
  composerDisabled: false,
  onAcceptSend: null as null | ((markdown: string, attachments?: unknown[]) => boolean),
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
  threads: [] as Array<{
    channelId: string
    projectId: string | null
    machineId: string | null
    cwd: string | null
    gitBranch: string | null
    title: string
    runtime: string
    model: string | null
    effort: string | null
    status: "idle" | "running" | "waiting_input" | "failed"
    activeTurnId: string | null
    externalSessionId: string | null
    lastError: string | null
    pinnedAt: string | null
    archivedAt: string | null
    lastMessageAt: string | null
    createdAt: string
    updatedAt: string
  }>,
  bots: [] as Array<{ id: string; runtime: string; isActive?: boolean }>,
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

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mocks.bots,
  }),
}))

vi.mock("@/hooks/community/use-channel-ref-directory", () => ({
  useCrossServerChannelRefCandidates: () => ({
    channelRefCandidates: [],
    channelRefCandidateSource: { loading: false, failed: false },
    onChannelRefIntent: vi.fn(),
  }),
}))

vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-work-threads")>()
  return {
    pickDefaultWorkRuntime: actual.pickDefaultWorkRuntime,
    useIsMountedRef: actual.useIsMountedRef,
    useWorkThreads: () => ({ data: { projects: mocks.projects, threads: mocks.threads } }),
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
  Composer: ({
    ref,
    sendContract,
    disabled,
    onAcceptSend,
  }: {
    ref?: React.RefObject<ComposerHandle | null>
    sendContract?: string
    disabled?: boolean
    onAcceptSend?: (markdown: string, attachments?: unknown[]) => boolean
  }) => {
    useEffect(() => {
      mocks.composerSendContract = sendContract ?? null
      mocks.composerDisabled = Boolean(disabled)
      mocks.onAcceptSend = onAcceptSend ?? null
      if (ref) {
        ref.current = {
          isEmpty: () => true,
          restoreDraft: mocks.restoreDraft,
        } as unknown as ComposerHandle
      }
      return () => {
        if (ref) ref.current = null
      }
    }, [disabled, onAcceptSend, ref, sendContract])
    return <div data-testid="mock-draft-composer" data-send-contract={sendContract ?? ""} data-disabled={String(Boolean(disabled))} />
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
    useEffect(() => {
      mocks.onUpdateDraft = onUpdateThread
    }, [onUpdateThread])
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
    mocks.composerSendContract = null
    mocks.composerDisabled = false
    mocks.onAcceptSend = null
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

  it("renders the optimistic user bubble and live turn immediately before createThread resolves and hands off as soon as createThread returns", async () => {
    let resolveCreate!: (value: { thread: { channelId: string } }) => void
    let resolveSend!: (value: { turnId: string }) => void
    mocks.createThread.mockImplementationOnce(
      () => new Promise<{ thread: { channelId: string } }>((resolve) => { resolveCreate = resolve }),
    )
    mocks.sendTurn.mockImplementationOnce(
      () => new Promise<{ turnId: string }>((resolve) => { resolveSend = resolve }),
    )

    const onCreatedThread = vi.fn()
    const view = render(
      <WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />,
    )

    expect(mocks.composerSendContract).toBe("accepted")
    expect(mocks.onAcceptSend).toBeTypeOf("function")
    expect(view.getByTestId("work-draft-hero")).toBeInTheDocument()

    let accepted = false
    act(() => {
      accepted = mocks.onAcceptSend!("Ship the optimistic draft flow")
    })

    // Accepted synchronously with zero composer blocking spinner and instant optimistic transcript
    expect(accepted).toBe(true)
    expect(mocks.composerDisabled).toBe(false)
    expect(view.queryByTestId("work-draft-hero")).not.toBeInTheDocument()
    expect(view.getByTestId("work-draft-optimistic-user-message")).toHaveTextContent("Ship the optimistic draft flow")
    expect(view.getByTestId("work-draft-optimistic-live-turn")).toBeInTheDocument()
    expect(onCreatedThread).not.toHaveBeenCalled()

    // Concurrent second submit while in-flight is rejected without error toast
    expect(mocks.onAcceptSend!("Duplicate send")).toBe(false)
    expect(mocks.toastApiError).not.toHaveBeenCalled()

    // Once createThread resolves, hand off to targetChannelId immediately even while sendTurn is still in-flight
    await act(async () => {
      resolveCreate({ thread: { channelId: "ch-opt-1" } })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onCreatedThread).toHaveBeenCalledExactlyOnceWith("ch-opt-1")
    expect(mocks.sendTurn).toHaveBeenCalledWith(expect.objectContaining({
      channelId: "ch-opt-1",
      content: "Ship the optimistic draft flow",
    }))

    await act(async () => {
      resolveSend({ turnId: "turn-opt-1" })
      await Promise.resolve()
    })
  })

  it("rolls back optimistic draft UI and restores the composer draft when createThread fails", async () => {
    mocks.createThread.mockRejectedValueOnce(new Error("Network down"))
    const onCreatedThread = vi.fn()
    const view = render(
      <WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />,
    )

    act(() => {
      expect(mocks.onAcceptSend!("Restore me on failure")).toBe(true)
    })
    expect(view.getByTestId("work-draft-optimistic-user-message")).toBeInTheDocument()

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(view.queryByTestId("work-draft-optimistic-user-message")).not.toBeInTheDocument()
    expect(view.getByTestId("work-draft-hero")).toBeInTheDocument()
    expect(mocks.restoreDraft).toHaveBeenCalledWith("Restore me on failure", undefined)
    expect(mocks.toastApiError).toHaveBeenCalledTimes(1)
    expect(onCreatedThread).not.toHaveBeenCalled()
  })

  it("skips stale navigation on draft switch or unmount while createThread is in-flight", async () => {
    let resolveCreate1!: (value: { thread: { channelId: string } }) => void
    mocks.createThread.mockImplementationOnce(
      () => new Promise<{ thread: { channelId: string } }>((resolve) => { resolveCreate1 = resolve }),
    )

    const onCreatedThread = vi.fn()
    const view = render(
      <WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />,
    )

    act(() => {
      expect(mocks.onAcceptSend!("Hello draft")).toBe(true)
    })

    // Switching draft while first createThread is in-flight bumps draft.revision.
    act(() => {
      openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "codex-app", model: null, effort: null })
    })

    await act(async () => {
      resolveCreate1({ thread: { channelId: "ch-new-1" } })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(onCreatedThread).not.toHaveBeenCalled()
    expect(mocks.sendTurn).not.toHaveBeenCalled()

    // Unmount during an in-flight createThread also skips onCreatedThread and sendTurn cleanly.
    let resolveCreate2!: (value: { thread: { channelId: string } }) => void
    mocks.createThread.mockImplementationOnce(
      () => new Promise<{ thread: { channelId: string } }>((resolve) => { resolveCreate2 = resolve }),
    )
    act(() => {
      expect(mocks.onAcceptSend!("Unmount prompt")).toBe(true)
    })
    view.unmount()
    await act(async () => {
      resolveCreate2({ thread: { channelId: "ch-new-2" } })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(onCreatedThread).not.toHaveBeenCalled()
    expect(mocks.sendTurn).not.toHaveBeenCalled()
  })

  it("resets draft immediately on early handoff and restores failed prompt + clean attachments (without previewObjectUrl) into an already-mounted target thread", async () => {
    let rejectUpload!: (err: Error) => void
    let rejectSend!: (err: Error) => void
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-handoff-1" } })
    mocks.uploadFile.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectUpload = reject }),
    )
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const restoredPayloads: WorkThreadPromptRestorePayload[] = []
    const unsubs: (() => void)[] = []

    try {
      const revisionBefore = getWorkDraftRevision()
      const onCreatedThread = vi.fn((channelId: string) => {
        // Simulate real route switch: WorkDraftThreadView unmounts and WorkThreadView is already mounted & subscribed
        view.unmount()
        unsubs.push(subscribeWorkThreadPromptRestore(channelId, (payload) => {
          restoredPayloads.push(payload)
          return true
        }))
      })
      const view = render(
        <WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />,
      )

      const file = new File(["hello"], "spec.png", { type: "image/png" })
      act(() => {
        expect(mocks.onAcceptSend!("Upload this spec", [{
          file,
          previewObjectUrl: "blob:revoked-preview-1",
          width: 100,
          height: 80,
        }])).toBe(true)
      })

      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(onCreatedThread).toHaveBeenCalledExactlyOnceWith("ch-handoff-1")
      // resetWorkDraft() ran immediately on handoff (bumped revision, cleared stale draft)
      expect(getWorkDraftRevision()).toBeGreaterThan(revisionBefore)

      await act(async () => {
        rejectUpload(new Error("Upload timeout"))
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(restoredPayloads).toHaveLength(1)
      expect(restoredPayloads[0]!.text).toBe("Upload this spec")
      expect(restoredPayloads[0]!.attachments).toHaveLength(1)
      expect(restoredPayloads[0]!.attachments![0]!.file).toBe(file)
      expect(restoredPayloads[0]!.attachments![0]!.previewObjectUrl).toBeUndefined()
      expect(revokeSpy).toHaveBeenCalledWith("blob:revoked-preview-1")

      // Also verify background sendTurn failure delivers to an already-mounted target thread
      while (unsubs.length > 0) unsubs.pop()?.()
      restoredPayloads.length = 0
      openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "claude", model: "claude-sonnet-4-6", effort: "medium" })
      mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-handoff-2" } })
      mocks.sendTurn.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectSend = reject }),
      )

      const view2 = render(
        <WorkDraftThreadView
          onMobileBack={vi.fn()}
          onCreatedThread={(channelId) => {
            view2.unmount()
            unsubs.push(subscribeWorkThreadPromptRestore(channelId, (payload) => {
              restoredPayloads.push(payload)
              return true
            }))
          }}
        />,
      )
      act(() => {
        expect(mocks.onAcceptSend!("Send fails after mount")).toBe(true)
      })
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => {
        rejectSend(new Error("Daemon offline"))
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(restoredPayloads).toEqual([{ text: "Send fails after mount", attachments: undefined }])
    } finally {
      while (unsubs.length > 0) unsubs.pop()?.()
      revokeSpy.mockRestore()
    }
  })

  it("forwards updated runtime/model/effort on retry after createThread fails", async () => {
    const onCreatedThread = vi.fn()
    render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />)

    mocks.createThread.mockRejectedValueOnce(new Error("Machine offline"))
    await act(async () => {
      expect(mocks.onAcceptSend!("Retry prompt")).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.restoreDraft).toHaveBeenCalledWith("Retry prompt", undefined)

    act(() => {
      patchWorkDraft({ runtime: "codex-app", model: "gpt-5.4", effort: "low" })
    })
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-retry-ok" } })
    mocks.sendTurn.mockResolvedValueOnce({ turnId: "turn-retry-ok" })
    await act(async () => {
      expect(mocks.onAcceptSend!("Retry prompt")).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.sendTurn).toHaveBeenLastCalledWith(expect.objectContaining({
      channelId: "ch-retry-ok",
      runtime: "codex-app",
      model: "gpt-5.4",
      effort: "low",
    }))
    expect(onCreatedThread).toHaveBeenCalledWith("ch-retry-ok")
  })

  it("keeps draft B submittable and uncontaminated when draft A createThread rejects after switching drafts, and recovers attachment-only failures", async () => {
    let rejectDraftA!: (err: Error) => void
    mocks.createThread.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectDraftA = reject }),
    )
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-draft-b" } })
    mocks.sendTurn.mockResolvedValueOnce({ turnId: "turn-b" })

    const onCreatedThread = vi.fn()
    render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={onCreatedThread} />)

    act(() => {
      expect(mocks.onAcceptSend!("Draft A prompt")).toBe(true)
    })

    // Switch to Draft B while Draft A is still creating -> Draft B MUST NOT be locked out
    act(() => {
      openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "codex-app", model: null, effort: null })
    })
    act(() => {
      expect(mocks.onAcceptSend!("Draft B prompt")).toBe(true)
    })

    // Draft A rejects AFTER switching to Draft B -> must NOT restore Draft A into Draft B composer
    await act(async () => {
      rejectDraftA(new Error("Draft A failed"))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.restoreDraft).not.toHaveBeenCalledWith("Draft A prompt", undefined)
    expect(onCreatedThread).toHaveBeenCalledExactlyOnceWith("ch-draft-b")

    // Attachment-only message (empty trimmed text) still recovers cleanly after early handoff upload failure
    const restoredPayloads: WorkThreadPromptRestorePayload[] = []
    const attUnsubs: (() => void)[] = []
    let rejectAttachOnly!: (err: Error) => void
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch-att-only" } })
    mocks.uploadFile.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectAttachOnly = reject }),
    )
    act(() => {
      openWorkDraft({ projectId: null, machineId: "m-1", cwd: null, gitBranch: null, runtime: "claude", model: null, effort: null })
    })
    const attView = render(
      <WorkDraftThreadView
        onMobileBack={vi.fn()}
        onCreatedThread={(channelId) => {
          attView.unmount()
          attUnsubs.push(subscribeWorkThreadPromptRestore(channelId, (payload) => {
            restoredPayloads.push(payload)
            return true
          }))
        }}
      />,
    )
    const file = new File(["img"], "only.png", { type: "image/png" })
    act(() => {
      expect(mocks.onAcceptSend!("", [{ file, previewObjectUrl: "blob:only" }])).toBe(true)
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      rejectAttachOnly(new Error("Upload failed"))
      await Promise.resolve()
      await Promise.resolve()
    })
    while (attUnsubs.length > 0) attUnsubs.pop()?.()
    expect(restoredPayloads).toHaveLength(1)
    expect(restoredPayloads[0]!.text).toBe("")
    expect(restoredPayloads[0]!.attachments?.[0]?.file).toBe(file)
    expect(restoredPayloads[0]!.attachments?.[0]?.previewObjectUrl).toBeUndefined()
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

  it("inherits runtime/model/effort from the latest thread when localStorage and project defaults are empty, and renders hero + optimistic title on Turn 1 send", async () => {
    localStorage.clear()
    mocks.projects = [
      {
        id: "proj-null",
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
    mocks.threads = [
      {
        channelId: "wt-latest",
        projectId: "proj-null",
        machineId: "m-1",
        cwd: "/repo/alook",
        gitBranch: "main",
        title: "Latest thread",
        runtime: "codex-app",
        model: "gpt-5.4",
        effort: "high",
        status: "idle",
        activeTurnId: null,
        externalSessionId: null,
        lastError: null,
        pinnedAt: null,
        archivedAt: null,
        lastMessageAt: "2026-12-18T10:00:00.000Z",
        createdAt: "2026-12-18T09:00:00.000Z",
        updatedAt: "2026-12-18T10:00:00.000Z",
      },
    ]

    let resolveCreate!: (val: unknown) => void
    mocks.createThread.mockImplementationOnce(() => new Promise((resolve) => { resolveCreate = resolve }))

    act(() => {
      resetWorkDraft()
      openWorkDraft({
        projectId: "proj-null",
        machineId: "m-1",
        cwd: "/repo/alook",
        gitBranch: "main",
        runtime: null,
        model: null,
        effort: null,
      })
    })
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "gpt-5.4")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "high")

    act(() => {
      mocks.onAcceptSend?.("Fix Workbench jump\nSecond detail line")
    })
    expect(view.getByTestId("work-draft-header-title")).toHaveTextContent("Fix Workbench jump")
    const stream = view.getByTestId("work-draft-optimistic-stream")
    expect(stream.querySelector('[data-slot="work-thread-hero"]')).not.toBeNull()
    expect(stream.querySelector('[data-slot="work-thread-hero-title"]')).toHaveTextContent("Fix Workbench jump")
    expect(stream.querySelector('[data-message-row-key="date:optimistic"]')).not.toBeNull()

    void resolveCreate
    mocks.threads = []
  })

  it("defaults runtime to the most frequent active bot runtime available on the machine, and always lets user overrides win", () => {
    // Pure standalone resolver checks
    expect(resolveDefaultWorkRuntime(["claude", "codex-app"], [])).toBe("claude")
    expect(resolveDefaultWorkRuntime(["claude", "codex-app"], [
      { runtime: "codex-app" },
      { runtime: "codex-app" },
      { runtime: "codex-app" },
      { runtime: "claude" },
    ])).toBe("codex-app")
    // Winning bot runtime unavailable on target machine -> picks next highest available bot runtime
    expect(resolveDefaultWorkRuntime(["claude", "codex-app"], [
      { runtime: "agy" },
      { runtime: "agy" },
      { runtime: "agy" },
      { runtime: "codex-app" },
    ])).toBe("codex-app")
    // Inactive bots are excluded
    expect(resolveDefaultWorkRuntime(["claude", "codex-app"], [
      { runtime: "codex-app", isActive: false },
      { runtime: "codex-app", isActive: false },
      { runtime: "claude", isActive: true },
    ])).toBe("claude")

    // Live WorkDraftThreadView integration: 3 codex-app bots + 1 claude bot, no user override -> defaults to codex-app (default model/effort = null)
    localStorage.clear()
    mocks.projects = []
    mocks.threads = []
    mocks.bots = [
      { id: "b1", runtime: "codex-app", isActive: true },
      { id: "b2", runtime: "codex-app", isActive: true },
      { id: "b3", runtime: "codex-app", isActive: true },
      { id: "b4", runtime: "claude", isActive: true },
    ]
    act(() => {
      resetWorkDraft()
      openWorkDraft({
        projectId: null,
        machineId: "m-1",
        cwd: null,
        gitBranch: null,
        runtime: null,
        model: null,
        effort: null,
      })
    })
    const view = render(<WorkDraftThreadView onMobileBack={vi.fn()} onCreatedThread={vi.fn()} />)
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "codex-app")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "")

    // User explicitly overwrites to claude -> ALWAYS respects user override even with 3 codex-app bots
    act(() => {
      mocks.onUpdateDraft?.({ runtime: "claude", model: "claude-sonnet-4-6", effort: "medium" })
    })
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-runtime", "claude")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-model", "claude-sonnet-4-6")
    expect(view.getByTestId("mock-runtime-bar")).toHaveAttribute("data-effort", "medium")
    mocks.bots = []
  })
})
