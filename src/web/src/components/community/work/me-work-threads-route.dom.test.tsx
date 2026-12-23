import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { clearLastWorkThreadId, getLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import MeWorkThreadsRoute from "./me-work-threads-route"

const mocks = vi.hoisted(() => ({
  breakpoint: "desktop" as "desktop" | "mobile" | "unknown",
  replace: vi.fn(),
  push: vi.fn(),
  threads: [] as WorkThreadSummary[],
  threadsQueryState: null as null | {
    data?: { projects: unknown[]; threads: WorkThreadSummary[] }
    isPending?: boolean
    isError?: boolean
    isFetching?: boolean
    refetch?: ReturnType<typeof vi.fn>
  },
  lastViewProps: null as null | {
    channelId: string
    onDeleted: () => void
    onColdEntryMissing?: () => void
  },
}))

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "user-1", name: "Viewer" }),
}))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityRouter: () => ({ replace: mocks.replace, push: mocks.push }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
  useIsMobile: () => mocks.breakpoint === "mobile",
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: [] }),
}))
vi.mock("@/hooks/community/use-work-local-win", () => ({
  useLocalWorkBridgeSubscription: () => undefined,
}))
vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({ goBackMobile: vi.fn() }),
}))
vi.mock("@/hooks/community/use-work-threads", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-work-threads")>(),
  useWorkThreads: () => mocks.threadsQueryState ?? { data: { projects: [], threads: mocks.threads }, isPending: false, isError: false, isFetching: false, refetch: vi.fn() },
  useCreateWorkThread: () => ({ isPending: false, mutateAsync: vi.fn() }),
}))
vi.mock("./work-thread-view", () => ({
  WorkThreadView: (props: { channelId: string; onDeleted: () => void; onColdEntryMissing?: () => void }) => {
    mocks.lastViewProps = props
    return <div data-testid="mock-work-thread-view" data-channel-id={props.channelId} />
  },
}))

function makeThread(channelId: string, title = channelId): WorkThreadSummary {
  return {
    channelId,
    title,
    projectId: null,
    machineId: "m-1",
    cwd: null,
    gitBranch: null,
    runtime: "codex",
    model: null,
    effort: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt: "2026-12-12T08:00:00.000Z",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
  }
}

describe("MeWorkThreadsRoute remembered work thread lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    clearLastWorkThreadId()
    mocks.breakpoint = "desktop"
    mocks.threads = [makeThread("thread-a"), makeThread("thread-b")]
    mocks.threadsQueryState = null
    mocks.lastViewProps = null
  })

  it("remembers opened thread on desktop and prefers it when re-entering /c/me/threads", () => {
    const view = render(<MeWorkThreadsRoute channelId="thread-b" routeCommitted />)
    expect(getLastWorkThreadId()).toBe("thread-b")

    view.rerender(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/threads/thread-b")
  })

  it("never auto-redirects /c/me/threads to a detail thread on mobile", () => {
    setLastWorkThreadId("thread-b")
    mocks.breakpoint = "mobile"

    render(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("clears remembered thread on deletion and falls back cleanly", () => {
    setLastWorkThreadId("thread-b")
    mocks.threads = [makeThread("thread-b")]

    render(<MeWorkThreadsRoute channelId="thread-b" routeCommitted />)
    expect(mocks.lastViewProps).not.toBeNull()

    act(() => {
      mocks.lastViewProps!.onDeleted()
    })
    expect(getLastWorkThreadId()).toBeNull()
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/threads")
  })

  it("clears remembered thread when cold-entry-missing and falls back to remaining thread or /c/me/threads", () => {
    setLastWorkThreadId("thread-b")
    mocks.threads = [makeThread("thread-a")]

    const view = render(<MeWorkThreadsRoute channelId="thread-b" routeCommitted />)
    act(() => {
      mocks.lastViewProps!.onColdEntryMissing?.()
    })
    expect(getLastWorkThreadId()).toBe("thread-a")
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/threads/thread-a")

    mocks.replace.mockClear()
    setLastWorkThreadId("thread-gone")
    mocks.threads = []
    view.rerender(<MeWorkThreadsRoute channelId="thread-gone" routeCommitted />)
    act(() => {
      mocks.lastViewProps!.onColdEntryMissing?.()
    })
    expect(getLastWorkThreadId()).toBeNull()
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/threads")
  })

  it("clears remembered thread on account localStorage retirement", () => {
    render(<MeWorkThreadsRoute channelId="thread-b" routeCommitted />)
    expect(getLastWorkThreadId()).toBe("thread-b")

    clearAccountLocalStorage("user-1")
    expect(getLastWorkThreadId()).toBeNull()
  })

  it("renders the Pointer icon in both the Threads header and empty state with concise <=20-word copy", () => {
    mocks.threads = []
    const view = render(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    expect(view.container.querySelector("[data-channel-header-icon] svg.lucide-pointer")).not.toBeNull()
    expect(view.container.querySelector('[data-slot="empty-state-icon"] svg.lucide-pointer')).not.toBeNull()
    const desc = view.container.querySelector('[data-slot="empty-state"] p')!
    const wordCount = desc.textContent!.trim().split(/\s+/).length
    expect(wordCount).toBeLessThanOrEqual(20)

    // Zero-machine "Connect a machine first" button MUST be enabled and navigate to /c/me/machines
    const connectBtn = view.getByTestId("work-empty-connect-machine")
    expect(connectBtn).toHaveTextContent("Connect a machine first")
    expect(connectBtn).not.toBeDisabled()
    fireEvent.click(connectBtn)
    expect(mocks.push).toHaveBeenCalledWith("/c/me/machines")
  })

  it("renders a loading skeleton while threads are pending and a retryable error frame when loading fails", () => {
    const refetch = vi.fn().mockResolvedValue(undefined)
    mocks.threadsQueryState = { data: undefined, isPending: true, isError: false, isFetching: true, refetch }
    const view = render(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    expect(view.getByRole("status", { name: "Loading threads" })).toBeVisible()
    expect(view.container.querySelector('[data-slot="empty-state"]')).toBeNull()

    mocks.threadsQueryState = { data: undefined, isPending: false, isError: true, isFetching: false, refetch }
    view.rerender(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    expect(view.getByText("Couldn't load threads")).toBeVisible()
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(refetch).toHaveBeenCalledWith({ cancelRefetch: false })
  })

  it("shows the How Workbench works help button in empty state and opens WorkbenchHelpGallery", async () => {
    mocks.threads = []
    const view = render(<MeWorkThreadsRoute channelId={null} routeCommitted />)
    const helpBtn = view.getByRole("button", { name: "How Workbench works" })
    fireEvent.click(helpBtn)
    await vi.waitFor(() => {
      const dialog = document.querySelector('[data-testid="workbench-help-gallery"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).toContain("Private local workspace")
    })
    view.unmount()
  })
})
