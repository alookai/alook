import { beforeEach, describe, expect, it, vi } from "vitest"
import { DndProvider } from "react-dnd"
import { TestBackend, type TestBackendImpl } from "react-dnd-test-backend"
import { QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { clearAttentionOptimistically, clearAttentionScopeOptimistically, commitAttentionOptimisticSnapshot, ingestAttentionSnapshot, restoreAttentionOptimisticSnapshot } from "@/lib/community-db/sync-attention"
import { runWorkPrefsInvalidateHooks } from "@/lib/community/work/work-lifecycle-hooks"
import { useWorkUndoAction } from "@/hooks/community/use-work-threads-prefs"
import { clearWorkUndoAction } from "@/lib/community/work/work-undo"
import { WorkThreadsSidebar } from "./work-threads-sidebar"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  updateThread: vi.fn(),
  updateThreadAsync: vi.fn(),
  deleteThread: vi.fn(),
  deleteProject: vi.fn(),
  dataOverride: null as null | { projects: unknown[]; threads: unknown[] },
}))

const DEFAULT_DATA = {
  projects: [
    {
      id: "proj_1",
      machineId: "m_1",
      name: "alook",
      cwd: "~/work/alook",
      gitBranch: "main",
      defaultRuntime: "codex",
      defaultModel: null,
      defaultEffort: null,
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
    },
  ],
  threads: [
    {
      channelId: "ch_wt_1",
      title: "Fix mobile scroll",
      projectId: "proj_1",
      machineId: "m_1",
      cwd: "~/work/alook",
      gitBranch: "fix/scroll",
      runtime: "codex",
      model: "gpt-5.4",
      effort: "high",
      status: "running",
      activeTurnId: "turn_1",
      lastError: null,
      lastMessageAt: "2026-12-12T08:00:00.000Z",
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
    },
    {
      channelId: "ch_wt_2",
      title: "Quick regex helper",
      projectId: null,
      machineId: "m_1",
      cwd: null,
      gitBranch: null,
      runtime: "claude",
      model: null,
      effort: null,
      status: "idle",
      activeTurnId: null,
      lastError: null,
      lastMessageAt: "2026-12-12T07:00:00.000Z",
      createdAt: "2026-12-12T07:00:00.000Z",
      updatedAt: "2026-12-12T07:00:00.000Z",
    },
  ],
}

vi.mock("@/hooks/community/use-work-threads", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-work-threads")>("@/hooks/community/use-work-threads")
  return {
  ...actual,
  useWorkThreads: () => ({
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    data: mocks.dataOverride ?? DEFAULT_DATA,
  }),
  useCreateWorkThread: () => ({ isPending: false, mutateAsync: mocks.createThread }),
  useUpdateWorkThread: () => ({ mutate: mocks.updateThread, mutateAsync: mocks.updateThreadAsync }),
  useDeleteWorkThread: () => ({ mutate: mocks.deleteThread }),
  useDeleteWorkProject: () => ({ mutate: mocks.deleteProject }),
  useCreateWorkProject: () => ({ isPending: false, mutateAsync: vi.fn() }),
}})

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [
      {
        id: "m_1",
        displayName: "Gustavos-MacBook-Pro.local",
        status: "online",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      },
      {
        id: "m_2",
        displayName: "gpu-box",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "healthy" }],
      },
    ],
  }),
}))

describe("WorkThreadsSidebar (Route B)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.updateThreadAsync.mockResolvedValue({})
    mocks.dataOverride = null
    window.localStorage.clear()
  })

  it("renders Folders and Ideas sections, selects threads, and creates a new idea thread", async () => {
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch_wt_new" } })
    const onSelect = vi.fn()
    const view = render(
      <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />,
    )

    expect(view.getByText("Folders")).toBeInTheDocument()
    expect(view.getByText("Ideas")).toBeInTheDocument()
    expect(view.getByText("alook")).toBeInTheDocument()
    const projectButton = view.getByText("alook").closest("button")
    expect(projectButton?.className).toContain("min-w-0")
    expect(projectButton?.className).toContain("flex-1")
    expect(projectButton?.className).toContain("min-h-7.5")
    // Sidebar top header matches ChannelSidebar header (h-12 px-2 border-b, inner px-2 + font-brand 1.75rem Workbench, sm:size-7 ghost + button)
    const topHeader = view.container.querySelector('[data-slot="work-threads-sidebar-header"]')!
    expect(topHeader.tagName).toBe("HEADER")
    expect(topHeader.classList.contains("h-12")).toBe(true)
    expect(topHeader.classList.contains("px-2")).toBe(true)
    const topTitle = view.container.querySelector<HTMLElement>('[data-slot="work-threads-sidebar-title"]')!
    expect(topTitle.textContent).toBe("Workbench")
    expect(topTitle.className).toContain("font-brand")
    expect(topTitle.style.fontSize).toBe("1.75rem")
    const topNewBtn = view.getByTestId("work-threads-new-button")
    expect(topNewBtn.classList.contains("size-11")).toBe(true)
    expect(topNewBtn.classList.contains("sm:size-7")).toBe(true)
    expect(topNewBtn.getAttribute("data-variant")).toBe("ghost")
    // Project row uses clean dot-only status indicator (no max-w-18 mid-word chop) with full machine name accessible via sr-only & title
    const projectRow = view.getByTestId("work-project-row-proj_1")
    const projectMachineDot = projectRow.querySelector('[data-slot="work-machine-label"]')!
    expect(projectMachineDot.className).not.toContain("max-w-18")
    expect(projectMachineDot).toHaveAttribute("title", "Gustavos-MacBook-Pro.local (online)")
    const [projDot, projSrLabel] = Array.from(projectMachineDot.children)
    expect(projDot?.className).toContain("shrink-0")
    expect(projSrLabel?.className).toContain("sr-only")
    expect(projSrLabel?.textContent).toBe("Gustavos-MacBook-Pro.local")
    // Scratch thread row still renders full-width truncating WorkMachineLabel without collapsing the dot
    const scratchRow = view.getByTestId("work-thread-row-ch_wt_2")
    const scratchPill = scratchRow.querySelector('[data-slot="work-machine-label"]')!
    expect(scratchPill.className).toContain("min-w-0")
    const [dot, label] = Array.from(scratchPill.children)
    expect(dot?.className).toContain("shrink-0")
    expect(label?.className).toContain("min-w-0")
    expect(label?.className).toContain("truncate")
    expect(label?.textContent).toBe("Gustavos-MacBook-Pro.local")
    const row1 = view.getByTestId("work-thread-row-ch_wt_1")
    expect(row1).toHaveAttribute("data-slot", "work-thread-row")
    expect(row1).toHaveAttribute("data-active", "true")
    expect(row1.classList.contains("min-h-7.5")).toBe(true)
    // No jumping Working shelf: active running thread stays stably highlighted in its folder
    expect(view.queryByTestId("work-working-shelf")).toBeNull()
    expect(view.queryByTestId("work-working-row-ch_wt_1")).toBeNull()
    expect(row1.classList.contains("bg-sidebar-accent")).toBe(true)

    fireEvent.click(view.getByTestId("work-thread-row-ch_wt_2"))
    expect(onSelect).toHaveBeenCalledWith("ch_wt_2")

    fireEvent.click(view.getByTestId("work-new-scratch-button"))
    expect(mocks.createThread).not.toHaveBeenCalled()
    expect(onSelect).toHaveBeenLastCalledWith("new")
  })

  it("caps long project lists, auto-collapses older projects, and supports search & running filters", () => {
    const projects = Array.from({ length: 7 }, (_, i) => ({
      id: `proj_${i}`,
      machineId: i % 2 === 0 ? "m_1" : "m_2",
      name: `repo-${i}`,
      cwd: `~/work/repo-${i}`,
      gitBranch: "main",
      defaultRuntime: "claude",
      defaultModel: null,
      defaultEffort: null,
      createdAt: `2026-12-12T0${7 - i}:00:00.000Z`,
      updatedAt: `2026-12-12T0${7 - i}:00:00.000Z`,
    }))
    const threads = [
      ...Array.from({ length: 8 }, (_, j) => ({
        channelId: `ch_p0_${j}`,
        title: `Repo 0 thread ${j}`,
        projectId: "proj_0",
        machineId: "m_1",
        cwd: "~/work/repo-0",
        gitBranch: "main",
        runtime: "claude",
        model: null,
        effort: null,
        status: j === 0 ? "running" : j === 1 ? "failed" : "idle",
        activeTurnId: j === 0 ? "turn_r0" : null,
        lastError: j === 1 ? "Exited" : null,
        lastMessageAt: `2026-12-12T08:0${7 - j}:00.000Z`,
        createdAt: `2026-12-12T08:0${7 - j}:00.000Z`,
        updatedAt: `2026-12-12T08:0${7 - j}:00.000Z`,
      })),
      {
        channelId: "ch_p6_0",
        title: "Deep archive audit",
        projectId: "proj_6",
        machineId: "m_1",
        cwd: "~/work/repo-6",
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        lastMessageAt: "2026-12-12T01:00:00.000Z",
        createdAt: "2026-12-12T01:00:00.000Z",
        updatedAt: "2026-12-12T01:00:00.000Z",
      },
    ]
    mocks.dataOverride = { projects, threads }
    try {
      const view = render(<WorkThreadsSidebar activeChannelId="ch_p0_0" onSelectThread={vi.fn()} />)
      expect(view.getByTestId("work-threads-filter-input")).toBeInTheDocument()
      expect(view.getByTestId("work-threads-running-filter")).toBeInTheDocument()
      expect(view.getByText("Show 3 more")).toBeInTheDocument()
      expect(view.queryByTestId("work-thread-row-ch_p0_7")).not.toBeInTheDocument()
      // Older project beyond AUTO_EXPAND_PROJECT_COUNT starts collapsed
      expect(view.queryByTestId("work-thread-row-ch_p6_0")).not.toBeInTheDocument()

      fireEvent.click(view.getByText("Show 3 more"))
      expect(view.getByTestId("work-thread-row-ch_p0_7")).toBeInTheDocument()

      fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "Deep archive" } })
      expect(view.getByTestId("work-thread-row-ch_p6_0")).toBeInTheDocument()
      expect(view.queryByTestId("work-thread-row-ch_p0_0")).not.toBeInTheDocument()

      fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "" } })
      fireEvent.click(view.getByTestId("work-threads-running-filter"))
      expect(view.getByTestId("work-thread-row-ch_p0_0")).toBeInTheDocument()
      expect(view.queryByTestId("work-thread-row-ch_p0_1")).not.toBeInTheDocument()
    } finally {
      mocks.dataOverride = null
    }
  })

  it("keeps running threads stably in Folders without a jumping Working shelf, surfaces Pinned and bottom Archived drawer with Undo Ctrl+Z", async () => {
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.()
    })
    mocks.dataOverride = {
      projects: [
        {
          id: "proj_a",
          machineId: "m_1",
          name: "alpha",
          cwd: "~/work/alpha",
          gitBranch: "main",
          defaultRuntime: "codex",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:00:00.000Z",
        },
        {
          id: "proj_b",
          machineId: "m_1",
          name: "beta",
          cwd: "~/work/beta",
          gitBranch: "main",
          defaultRuntime: "claude",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T07:00:00.000Z",
          updatedAt: "2026-12-12T07:00:00.000Z",
        },
      ],
      threads: [
        {
          channelId: "ch_run",
          title: "Running build",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "running",
          activeTurnId: "t_run",
          lastError: null,
          pinnedAt: "2026-12-12T08:05:00.000Z",
          archivedAt: null,
          lastMessageAt: "2026-12-12T08:05:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:05:00.000Z",
        },
        {
          channelId: "ch_wait",
          title: "Needs approval",
          projectId: "proj_b",
          machineId: "m_1",
          cwd: "~/work/beta",
          gitBranch: "main",
          runtime: "claude",
          model: null,
          effort: null,
          status: "waiting_input",
          activeTurnId: "t_wait",
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: "2026-12-12T08:04:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:04:00.000Z",
        },
        {
          channelId: "ch_arch",
          title: "Old finished thread",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: "2026-12-12T06:00:00.000Z",
          lastMessageAt: "2026-12-12T06:00:00.000Z",
          createdAt: "2026-12-12T05:00:00.000Z",
          updatedAt: "2026-12-12T06:00:00.000Z",
        },
      ],
    }

    const onSelect = vi.fn()
    const onDeletedActive = vi.fn()
    const view = render(
      <WorkThreadsSidebar
        activeChannelId="ch_run"
        onSelectThread={onSelect}
        onDeletedActiveThread={onDeletedActive}
      />,
    )

    // No jumping Working shelf; running & waiting_input threads stay stably inside their Folders
    expect(view.queryByTestId("work-working-shelf")).toBeNull()
    expect(view.getAllByTestId("work-thread-row-ch_run")).toHaveLength(1)
    expect(view.getAllByTestId("work-thread-row-ch_wait")).toHaveLength(1)
    expect(view.getByTestId("work-thread-waiting-badge-ch_wait")).toHaveTextContent("Input")

    // Pinned section surfaces pinned threads with consistent work-thread-row slot and active state
    expect(view.getByTestId("work-pinned-section")).toHaveAttribute("data-drop-zone", "pinned")
    const pinnedRow = view.getByTestId("work-pinned-row-ch_run")
    expect(pinnedRow).toHaveAttribute("data-slot", "work-thread-row")
    expect(pinnedRow).toHaveAttribute("data-active", "true")

    // Collapsing proj_b surfaces amber waiting count summary badge
    fireEvent.click(view.getByText("beta").closest("button")!)
    expect(view.getByTestId("work-project-waiting-proj_b")).toHaveTextContent("1")

    // Archived bottom drawer toggle shares section header slot & compact 28px height
    const archivedToggle = view.getByTestId("work-archived-toggle")
    expect(archivedToggle).toHaveAttribute("data-slot", "dm-sidebar-contacts-header")
    expect(archivedToggle.classList.contains("min-h-7")).toBe(true)
    expect(archivedToggle).toHaveAttribute("aria-expanded", "false")
    // Archived drawer starts collapsed (aria-hidden) and expands smoothly on click
    expect(view.getByTestId("work-archived-section")).toHaveAttribute("data-drop-zone", "archived")
    const archivedFooter = view.container.querySelector('[data-slot="work-archived-footer"]')!
    const archivedPanel = archivedFooter.lastElementChild!
    expect(archivedPanel).toHaveAttribute("aria-hidden", "true")
    fireEvent.click(archivedToggle)
    expect(archivedToggle).toHaveAttribute("aria-expanded", "true")
    expect(archivedPanel).toHaveAttribute("aria-hidden", "false")
    expect(view.getByTestId("work-thread-row-ch_arch")).toBeInTheDocument()

    // Archiving active thread triggers PATCH { archived: true } + navigates away; Undo Ctrl+Z restores { archived: false } AND re-selects it
    fireEvent.click(view.getByTestId("work-thread-archive-action-ch_run"))
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_run", archived: true },
      expect.any(Object),
    )
    expect(onDeletedActive).toHaveBeenCalledWith("ch_wait")
    await act(async () => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
      await Promise.resolve()
    })
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_run", archived: false })
    expect(onSelect).toHaveBeenCalledWith("ch_run")

    // Archiving a non-active thread + Undo restores it WITHOUT hijacking active navigation
    onSelect.mockClear()
    fireEvent.click(view.getByText("beta").closest("button")!)
    fireEvent.click(view.getByTestId("work-thread-archive-action-ch_wait"))
    await act(async () => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
      await Promise.resolve()
    })
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_wait", archived: false })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("tracks background completion unread dots, persists collapse overrides, and keeps project order stable", () => {
    const baseProjects = [
      {
        id: "proj_new",
        machineId: "m_1",
        name: "newer-repo",
        cwd: "~/work/newer",
        gitBranch: "main",
        defaultRuntime: "codex",
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-12T09:00:00.000Z",
        updatedAt: "2026-12-12T09:00:00.000Z",
      },
      {
        id: "proj_old",
        machineId: "m_1",
        name: "older-repo",
        cwd: "~/work/older",
        gitBranch: "main",
        defaultRuntime: "claude",
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-12T01:00:00.000Z",
        updatedAt: "2026-12-12T01:00:00.000Z",
      },
    ]
    const makeThreads = (bgStatus: "running" | "idle", bgUpdatedAt: string) => [
      {
        channelId: "ch_active",
        title: "Active thread",
        projectId: "proj_new",
        machineId: "m_1",
        cwd: "~/work/newer",
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        lastMessageAt: "2026-12-12T08:00:00.000Z",
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z",
      },
      {
        channelId: "ch_bg",
        title: "Background job",
        projectId: "proj_old",
        machineId: "m_1",
        cwd: "~/work/older",
        gitBranch: "main",
        runtime: "claude",
        model: null,
        effort: null,
        status: bgStatus,
        activeTurnId: bgStatus === "running" ? "t_bg" : null,
        lastError: null,
        lastMessageAt: bgUpdatedAt,
        createdAt: "2026-12-12T07:00:00.000Z",
        updatedAt: bgUpdatedAt,
      },
    ]

    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("running", "2026-12-12T08:05:00.000Z") }
    const onSelect = vi.fn()
    const view = render(<WorkThreadsSidebar activeChannelId="ch_active" onSelectThread={onSelect} />)

    // Newer project stays above older project even when older project has newer message activity
    const initialGroups = Array.from(view.container.querySelectorAll('[data-slot="work-project-group"]'))
    expect(initialGroups.map((el) => el.getAttribute("data-project-id"))).toEqual(["proj_new", "proj_old"])

    // Background thread completes -> unread dot appears and project order does not jump
    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("idle", "2026-12-12T10:00:00.000Z") }
    view.rerender(<WorkThreadsSidebar activeChannelId="ch_active" onSelectThread={onSelect} />)
    expect(view.getByTestId("work-thread-unread-ch_bg")).toBeInTheDocument()
    const afterGroups = Array.from(view.container.querySelectorAll('[data-slot="work-project-group"]'))
    expect(afterGroups.map((el) => el.getAttribute("data-project-id"))).toEqual(["proj_new", "proj_old"])

    // Opening the background thread clears its unread dot
    fireEvent.click(view.getByTestId("work-thread-row-ch_bg"))
    expect(onSelect).toHaveBeenCalledWith("ch_bg")
    expect(view.queryByTestId("work-thread-unread-ch_bg")).toBeNull()

    // Collapse override persists across unmount/remount via localStorage
    fireEvent.click(view.getByText("older-repo").closest("button")!)
    expect(view.queryByTestId("work-thread-row-ch_bg")).toBeNull()
    view.unmount()

    const remounted = render(<WorkThreadsSidebar activeChannelId="ch_active" onSelectThread={onSelect} />)
    expect(remounted.queryByTestId("work-thread-row-ch_bg")).toBeNull()
  })

  it("ignores Ctrl/Cmd+Z in editable targets and fires only the latest undo when scheduled from multiple hook instances", () => {
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.()
    })
    const viewUndo = vi.fn()
    let scheduleFromView!: (label: string, onUndo: () => void) => void
    function ViewUndoProbe() {
      const { scheduleUndo } = useWorkUndoAction()
      scheduleFromView = scheduleUndo
      return null
    }

    const view = render(
      <>
        <ViewUndoProbe />
        <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />
        <input data-testid="editable-input" />
        <textarea data-testid="editable-textarea" />
        <div data-testid="editable-ce" contentEditable suppressContentEditableWarning />
        <div className="ProseMirror"><span data-testid="editable-pm">editor</span></div>
      </>,
    )

    // Schedule undo from View first, then Archive from Sidebar -> only latest (Sidebar) undo should fire
    scheduleFromView("View action", viewUndo)
    fireEvent.click(view.getByTestId("work-thread-archive-action-ch_wt_1"))
    expect(mocks.updateThread).toHaveBeenCalledTimes(1)

    // Editable targets must NOT trigger undo
    fireEvent.keyDown(view.getByTestId("editable-input"), { key: "z", ctrlKey: true })
    fireEvent.keyDown(view.getByTestId("editable-textarea"), { key: "z", metaKey: true })
    fireEvent.keyDown(view.getByTestId("editable-ce"), { key: "z", ctrlKey: true })
    fireEvent.keyDown(view.getByTestId("editable-pm"), { key: "z", metaKey: true })
    expect(mocks.updateThread).toHaveBeenCalledTimes(1)
    expect(viewUndo).not.toHaveBeenCalled()

    // Single Ctrl+Z on window fires ONLY the latest (Sidebar) undo
    fireEvent.keyDown(window, { key: "z", ctrlKey: true })
    expect(viewUndo).not.toHaveBeenCalled()
    expect(mocks.updateThreadAsync).toHaveBeenCalledTimes(1)
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_wt_1", archived: false })
  })

  it("avoids false unread dots on initial waiting_input load, metadata edits on empty threads, unarchiving, and active completions", () => {
    const baseProjects = [
      {
        id: "proj_u",
        machineId: "m_1",
        name: "alook",
        cwd: "~/work/alook",
        gitBranch: "main",
        defaultRuntime: "codex",
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z",
      },
    ]
    const makeThreadItem = (overrides: Record<string, unknown>) => ({
      channelId: "ch_default",
      title: "Thread",
      projectId: "proj_u",
      machineId: "m_1",
      cwd: "~/work/alook",
      gitBranch: "main",
      runtime: "codex",
      model: null,
      effort: null,
      status: "idle",
      activeTurnId: null,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      lastMessageAt: null,
      createdAt: "2026-12-12T08:00:00.000Z",
      updatedAt: "2026-12-12T08:00:00.000Z",
      ...overrides,
    })

    // Initial load: active running, background empty idle, background waiting_input, archived thread
    mocks.dataOverride = {
      projects: baseProjects,
      threads: [
        makeThreadItem({ channelId: "ch_active", title: "Active", status: "running", activeTurnId: "t_1", lastMessageAt: "2026-12-12T08:00:00.000Z" }),
        makeThreadItem({ channelId: "ch_empty", title: "Empty draft", status: "idle", lastMessageAt: null, updatedAt: "2026-12-12T08:00:00.000Z" }),
        makeThreadItem({ channelId: "ch_wait", title: "Waiting", status: "waiting_input", activeTurnId: "t_2", lastMessageAt: "2026-12-12T08:01:00.000Z" }),
        makeThreadItem({ channelId: "ch_arch", title: "Archived", status: "idle", archivedAt: "2026-12-12T07:00:00.000Z", lastMessageAt: "2026-12-12T07:00:00.000Z" }),
      ],
    }

    const view = render(<WorkThreadsSidebar activeChannelId="ch_active" onSelectThread={vi.fn()} />)
    expect(view.queryByTestId("work-thread-unread-ch_empty")).toBeNull()
    expect(view.queryByTestId("work-thread-unread-ch_wait")).toBeNull()
    expect(view.queryByTestId("work-thread-unread-ch_active")).toBeNull()

    // Initial waiting_input must NOT be persisted into localStorage unread map
    const storedRaw = window.localStorage.getItem("alook:work-threads:unread:default")
    const stored = storedRaw ? (JSON.parse(storedRaw) as { unread?: Record<string, true> }) : {}
    expect(stored.unread?.ch_wait).toBeUndefined()

    // Rename + pin empty background idle thread (updatedAt bumps, lastMessageAt stays null), unarchive ch_arch, complete active thread
    mocks.dataOverride = {
      projects: baseProjects,
      threads: [
        makeThreadItem({ channelId: "ch_active", title: "Active", status: "idle", activeTurnId: null, lastMessageAt: "2026-12-12T08:05:00.000Z", updatedAt: "2026-12-12T08:05:00.000Z" }),
        makeThreadItem({ channelId: "ch_empty", title: "Renamed empty", status: "idle", pinnedAt: "2026-12-12T08:06:00.000Z", lastMessageAt: null, updatedAt: "2026-12-12T08:06:00.000Z" }),
        makeThreadItem({ channelId: "ch_wait", title: "Waiting", status: "waiting_input", activeTurnId: "t_2", lastMessageAt: "2026-12-12T08:01:00.000Z" }),
        makeThreadItem({ channelId: "ch_arch", title: "Archived", status: "idle", archivedAt: null, lastMessageAt: "2026-12-12T07:00:00.000Z", updatedAt: "2026-12-12T08:06:00.000Z" }),
      ],
    }
    view.rerender(<WorkThreadsSidebar activeChannelId="ch_active" onSelectThread={vi.fn()} />)
    expect(view.queryByTestId("work-thread-unread-ch_empty")).toBeNull()
    expect(view.queryByTestId("work-thread-unread-ch_active")).toBeNull()
    expect(view.queryByTestId("work-thread-unread-ch_arch")).toBeNull()
  })

  it("derives Working shelf waiting count from filtered threads, allows collapsing Archived when active thread is archived, and falls back in memory when localStorage throws", () => {
    mocks.dataOverride = {
      projects: Array.from({ length: 4 }, (_, i) => ({
        id: `proj_${i}`,
        machineId: "m_1",
        name: `repo-${i}`,
        cwd: `~/work/repo-${i}`,
        gitBranch: "main",
        defaultRuntime: "codex",
        defaultModel: null,
        defaultEffort: null,
        createdAt: `2026-12-12T0${8 - i}:00:00.000Z`,
        updatedAt: `2026-12-12T0${8 - i}:00:00.000Z`,
      })),
      threads: [
        {
          channelId: "ch_run",
          title: "Alpha running job",
          projectId: "proj_0",
          machineId: "m_1",
          cwd: "~/work/repo-0",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "running",
          activeTurnId: "t_run",
          lastError: null,
          lastMessageAt: "2026-12-12T08:05:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:05:00.000Z",
        },
        {
          channelId: "ch_wait",
          title: "Beta approval job",
          projectId: "proj_1",
          machineId: "m_1",
          cwd: "~/work/repo-1",
          gitBranch: "main",
          runtime: "claude",
          model: null,
          effort: null,
          status: "waiting_input",
          activeTurnId: "t_wait",
          lastError: null,
          lastMessageAt: "2026-12-12T08:04:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:04:00.000Z",
        },
        {
          channelId: "ch_arch",
          title: "Old archived thread",
          projectId: "proj_0",
          machineId: "m_1",
          cwd: "~/work/repo-0",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          archivedAt: "2026-12-12T06:00:00.000Z",
          lastMessageAt: "2026-12-12T06:00:00.000Z",
          createdAt: "2026-12-12T05:00:00.000Z",
          updatedAt: "2026-12-12T06:00:00.000Z",
        },
      ],
    }

    const view = render(<WorkThreadsSidebar activeChannelId="ch_arch" onSelectThread={vi.fn()} />)

    // Archived bottom drawer toggles aria-expanded cleanly and auto-opens while filtering archived matches
    const archivedToggle = view.getByTestId("work-archived-toggle")
    expect(archivedToggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(archivedToggle)
    expect(archivedToggle).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(archivedToggle)
    expect(archivedToggle).toHaveAttribute("aria-expanded", "false")

    // Search filter narrows visible threads and auto-opens matching Archived drawer
    expect(view.queryByTestId("work-working-shelf")).toBeNull()
    fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "Old archived" } })
    expect(archivedToggle).toHaveAttribute("aria-expanded", "true")
    expect(view.getByTestId("work-thread-row-ch_arch")).toBeInTheDocument()
    fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "" } })
    expect(archivedToggle).toHaveAttribute("aria-expanded", "false")

    // Even when localStorage.setItem throws, toggling project collapse still updates UI in memory
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError")
    })
    try {
      expect(view.getByTestId("work-thread-row-ch_run")).toBeInTheDocument()
      fireEvent.click(view.getByText("repo-0").closest("button")!)
      expect(view.queryByTestId("work-thread-row-ch_run")).toBeNull()
    } finally {
      setItemSpy.mockRestore()
    }
  })

  it("applies persisted custom project/thread ordering and supports react-dnd reorder, pin, unpin, and archive drops", async () => {
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.()
    })

    window.localStorage.setItem(
      "alook:work-threads:order:default",
      JSON.stringify({
        projectOrder: ["proj_b", "proj_a"],
        threadOrderByGroup: {
          "project:proj_a": ["ch_a2", "ch_a1"],
          scratch: ["ch_s2", "ch_s1"],
        },
      }),
    )

    mocks.dataOverride = {
      projects: [
        {
          id: "proj_a",
          machineId: "m_1",
          name: "alpha",
          cwd: "~/work/alpha",
          gitBranch: "main",
          defaultRuntime: "codex",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
        {
          id: "proj_b",
          machineId: "m_1",
          name: "beta",
          cwd: "~/work/beta",
          gitBranch: "main",
          defaultRuntime: "claude",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T07:00:00.000Z",
          updatedAt: "2026-12-12T07:00:00.000Z",
        },
      ],
      threads: [
        {
          channelId: "ch_a1",
          title: "Alpha 1",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: "2026-12-12T09:00:00.000Z",
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
        {
          channelId: "ch_a2",
          title: "Alpha 2",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: "2026-12-12T08:00:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:00:00.000Z",
        },
        {
          channelId: "ch_s1",
          title: "Scratch 1",
          projectId: null,
          machineId: "m_1",
          cwd: null,
          gitBranch: null,
          runtime: "claude",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: "2026-12-12T09:00:00.000Z",
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
        {
          channelId: "ch_s2",
          title: "Scratch 2",
          projectId: null,
          machineId: "m_1",
          cwd: null,
          gitBranch: null,
          runtime: "claude",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: "2026-12-12T08:00:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:00:00.000Z",
        },
      ],
    }

    let backend!: TestBackendImpl
    const sources = new Map<HTMLElement, string>()
    const targets = new Map<HTMLElement, string>()
    const view = render(
      <DndProvider
        context={{}}
        backend={(manager, context) => {
          backend = TestBackend(manager, context) as TestBackendImpl
          Object.assign(backend, {
            connectDragSource: (id: string, node: HTMLElement) => {
              sources.set(node, id)
              return () => { sources.delete(node) }
            },
            connectDropTarget: (id: string, node: HTMLElement) => {
              targets.set(node, id)
              return () => { targets.delete(node) }
            },
          })
          return backend
        }}
      >
        <WorkThreadsSidebar activeChannelId="ch_a1" onSelectThread={vi.fn()} />
      </DndProvider>,
    )

    // Persisted custom order is applied on mount for Projects, project threads, and Scratch
    const projectGroups = Array.from(view.container.querySelectorAll('[data-slot="work-project-group"]'))
    expect(projectGroups.map((el) => el.getAttribute("data-project-id"))).toEqual(["proj_b", "proj_a"])
    expect(projectGroups[0]).toHaveAttribute("data-drop-zone", "project:proj_b")
    expect(projectGroups[1]).toHaveAttribute("data-drop-zone", "project:proj_a")

    const alphaRows = Array.from(
      view.container.querySelectorAll('[data-slot="work-thread-row"][data-section="project"][data-project-id="proj_a"]'),
    )
    expect(alphaRows.map((el) => el.getAttribute("data-testid"))).toEqual([
      "work-thread-row-ch_a2",
      "work-thread-row-ch_a1",
    ])

    const scratchSection = view.getByTestId("work-scratch-section")
    expect(scratchSection).toHaveAttribute("data-drop-zone", "scratch")
    const scratchRows = Array.from(view.container.querySelectorAll('[data-slot="work-thread-row"][data-section="scratch"]'))
    expect(scratchRows.map((el) => el.getAttribute("data-testid"))).toEqual([
      "work-thread-row-ch_s2",
      "work-thread-row-ch_s1",
    ])

    const sourceIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = sources.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drag source for element")
    }
    const targetIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = targets.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drop target for element")
    }

    // 1. Drag an active thread -> subtle Pinned and Archived drop zones appear even with 0 pinned / 0 archived; drop on Archived archives it
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_a1"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    const pinnedDropZone = view.getByTestId("work-pinned-drop-zone")
    const archivedDropZone = view.getByTestId("work-archived-drop-zone")
    expect(pinnedDropZone).toHaveAttribute("data-drop-zone", "pinned")
    expect(archivedDropZone).toHaveAttribute("data-drop-zone", "archived")

    act(() => {
      backend.simulateHover([targetIdFor(archivedDropZone)], { clientOffset: { x: 20, y: 20 } })
    })
    expect(archivedDropZone).toHaveAttribute("data-drop-over", "true")
    act(() => {
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    expect(mocks.updateThread).toHaveBeenLastCalledWith(
      { channelId: "ch_a1", archived: true },
      expect.any(Object),
    )

    // 2. Drag active thread onto Pinned drop zone -> triggers PATCH { pinned: true }
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_a2"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    const pinnedZone2 = view.getByTestId("work-pinned-drop-zone")
    act(() => {
      backend.simulateHover([targetIdFor(pinnedZone2)], { clientOffset: { x: 20, y: 20 } })
    })
    expect(pinnedZone2).toHaveAttribute("data-drop-over", "true")
    act(() => {
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    expect(mocks.updateThread).toHaveBeenLastCalledWith(
      { channelId: "ch_a2", pinned: true },
      expect.any(Object),
    )

    // 3. Drag project proj_a before proj_b -> persists updated projectOrder in localStorage
    const projAButton = view.getByText("alpha").closest("button")!
    const projBButton = view.getByText("beta").closest("button")!
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(projAButton)], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateHover([targetIdFor(projBButton)], { clientOffset: { x: 20, y: 0 } })
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    const reorderedGroups = Array.from(view.container.querySelectorAll('[data-slot="work-project-group"]'))
    expect(reorderedGroups.map((el) => el.getAttribute("data-project-id"))).toEqual(["proj_a", "proj_b"])
    const storedOrder = JSON.parse(window.localStorage.getItem("alook:work-threads:order:default") ?? "{}") as {
      projectOrder?: string[]
      threadOrderByGroup?: Record<string, string[]>
    }
    expect(storedOrder.projectOrder).toEqual(["proj_a", "proj_b"])

    // 4. Drag thread ch_a1 before ch_a2 within proj_a -> persists updated threadOrderByGroup
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_a1"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateHover([targetIdFor(view.getByTestId("work-thread-row-ch_a2"))], { clientOffset: { x: 20, y: 0 } })
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    const updatedStoredOrder = JSON.parse(window.localStorage.getItem("alook:work-threads:order:default") ?? "{}") as {
      threadOrderByGroup?: Record<string, string[]>
    }
    expect(updatedStoredOrder.threadOrderByGroup?.["project:proj_a"]).toEqual(["ch_a1", "ch_a2"])
  })

  it("allows keyboard Enter/Space activation after drag finish/cancel without trapping focus clicks", async () => {
    let backend!: TestBackendImpl
    const sources = new Map<HTMLElement, string>()
    const onSelect = vi.fn()
    const view = render(
      <DndProvider
        context={{}}
        backend={(manager, context) => {
          backend = TestBackend(manager, context) as TestBackendImpl
          Object.assign(backend, {
            connectDragSource: (id: string, node: HTMLElement) => {
              sources.set(node, id)
              return () => { sources.delete(node) }
            },
            connectDropTarget: () => () => {},
          })
          return backend
        }}
      >
        <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />
      </DndProvider>,
    )

    const sourceIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = sources.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drag source for element")
    }

    // 1. Drag & cancel -> synchronous ghost click is suppressed, then 0ms timer clears suppression
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_wt_1"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateEndDrag()
    })
    const row2 = view.getByTestId("work-thread-row-ch_wt_2")
    fireEvent.click(row2)
    expect(onSelect).not.toHaveBeenCalled()

    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    fireEvent.click(row2)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenLastCalledWith("ch_wt_2")

    // 2. Drag & cancel -> immediate keyboard Enter (even before 0ms timer) clears suppression and activates row
    onSelect.mockClear()
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_wt_1"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateEndDrag()
    })
    fireEvent.keyDown(row2, { key: "Enter" })
    fireEvent.click(row2)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenLastCalledWith("ch_wt_2")

    // 3. Drag & cancel -> immediate keyboard Space on project toggle button collapses project normally
    const projectButton = view.getByText("alook").closest("button")!
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(projectButton)], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateEndDrag()
    })
    expect(view.getByTestId("work-thread-row-ch_wt_1")).toBeInTheDocument()
    fireEvent.keyDown(projectButton, { key: " " })
    fireEvent.click(projectButton)
    expect(view.queryByTestId("work-thread-row-ch_wt_1")).toBeNull()
  })

  it("keeps dragged threads in place (without teleporting behind Show more) when reordering around a promoted active thread in a capped (>5) group", () => {
    mocks.dataOverride = {
      projects: [
        {
          id: "proj_cap",
          machineId: "m_1",
          name: "capped-repo",
          cwd: "~/work/capped",
          gitBranch: "main",
          defaultRuntime: "codex",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
      ],
      threads: Array.from({ length: 7 }, (_, i) => ({
        channelId: `ch_c${i}`,
        title: `Thread ${i}`,
        projectId: "proj_cap",
        machineId: "m_1",
        cwd: "~/work/capped",
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        pinnedAt: null,
        archivedAt: null,
        lastMessageAt: `2026-12-12T08:0${7 - i}:00.000Z`,
        createdAt: `2026-12-12T08:0${7 - i}:00.000Z`,
        updatedAt: `2026-12-12T08:0${7 - i}:00.000Z`,
      })),
    }

    let backend!: TestBackendImpl
    const sources = new Map<HTMLElement, string>()
    const targets = new Map<HTMLElement, string>()
    const view = render(
      <DndProvider
        context={{}}
        backend={(manager, context) => {
          backend = TestBackend(manager, context) as TestBackendImpl
          Object.assign(backend, {
            connectDragSource: (id: string, node: HTMLElement) => {
              sources.set(node, id)
              return () => { sources.delete(node) }
            },
            connectDropTarget: (id: string, node: HTMLElement) => {
              targets.set(node, id)
              return () => { targets.delete(node) }
            },
          })
          return backend
        }}
      >
        <WorkThreadsSidebar activeChannelId="ch_c6" onSelectThread={vi.fn()} />
      </DndProvider>,
    )

    const sourceIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = sources.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drag source for element")
    }
    const targetIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = targets.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drop target for element")
    }

    const visibleRowIds = () =>
      Array.from(view.container.querySelectorAll('[data-slot="work-thread-row"]')).map((el) =>
        el.getAttribute("data-testid"),
      )

    // Initially ch_c6 is promoted into slot 5; ch_c4 and ch_c5 are hidden behind "Show 2 more"
    expect(visibleRowIds()).toEqual([
      "work-thread-row-ch_c0",
      "work-thread-row-ch_c1",
      "work-thread-row-ch_c2",
      "work-thread-row-ch_c3",
      "work-thread-row-ch_c6",
    ])
    expect(view.getByText("Show 2 more")).toBeInTheDocument()

    // Mock bounding rect on promoted ch_c6 row wrapper so y=105 => "before" and y=130 => "after"
    const ch6Wrapper = view.getByTestId("work-thread-row-ch_c6").parentElement!
    vi.spyOn(ch6Wrapper, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 132,
      left: 0,
      right: 200,
      width: 200,
      height: 32,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    })

    // 1. Drag ch_c0 BEFORE promoted ch_c6 -> stays visible right before ch_c6
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_c0"))], {
        clientOffset: { x: 20, y: 10 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateHover([targetIdFor(view.getByTestId("work-thread-row-ch_c6"))], {
        clientOffset: { x: 20, y: 105 },
      })
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    expect(visibleRowIds()).toEqual([
      "work-thread-row-ch_c1",
      "work-thread-row-ch_c2",
      "work-thread-row-ch_c3",
      "work-thread-row-ch_c0",
      "work-thread-row-ch_c6",
    ])

    // 2. Drag ch_c1 AFTER promoted ch_c6 -> stays visible right after ch_c6 (slot 5)
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_c1"))], {
        clientOffset: { x: 20, y: 10 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
      backend.simulateHover([targetIdFor(view.getByTestId("work-thread-row-ch_c6"))], {
        clientOffset: { x: 20, y: 130 },
      })
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    expect(visibleRowIds()).toEqual([
      "work-thread-row-ch_c2",
      "work-thread-row-ch_c3",
      "work-thread-row-ch_c0",
      "work-thread-row-ch_c6",
      "work-thread-row-ch_c1",
    ])
  })

  it("checks latest activeChannelId ref in archive onSuccess and clears pending undo on clearWorkUndoAction()", () => {
    let triggerArchiveSuccess!: () => void
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      triggerArchiveSuccess = () => opts?.onSuccess?.()
    })
    const onDeletedActive = vi.fn()
    const onSelect = vi.fn()

    const view = render(
      <WorkThreadsSidebar
        activeChannelId="ch_wt_1"
        onSelectThread={onSelect}
        onDeletedActiveThread={onDeletedActive}
      />,
    )

    // Click archive on ch_wt_1 while active, then switch active thread to ch_wt_2 before PATCH resolves
    fireEvent.click(view.getByTestId("work-thread-archive-action-ch_wt_1"))
    view.rerender(
      <WorkThreadsSidebar
        activeChannelId="ch_wt_2"
        onSelectThread={onSelect}
        onDeletedActiveThread={onDeletedActive}
      />,
    )

    act(() => {
      triggerArchiveSuccess()
    })
    // Must NOT navigate away because activeChannelId is already ch_wt_2
    expect(onDeletedActive).not.toHaveBeenCalled()

    // Account logout cleanup clears pending undo so Ctrl+Z no longer triggers restore
    clearWorkUndoAction()
    fireEvent.keyDown(window, { key: "z", ctrlKey: true })
    expect(mocks.updateThreadAsync).not.toHaveBeenCalled()
  })

  it("drags a pinned thread out of Pinned to unpin with 5s Undo, cancels drag on Escape, and never attaches DnD to archived rows", async () => {
    mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
      opts?.onSuccess?.()
    })
    mocks.dataOverride = {
      projects: [
        {
          id: "proj_a",
          machineId: "m_1",
          name: "alpha",
          cwd: "~/work/alpha",
          gitBranch: "main",
          defaultRuntime: "codex",
          defaultModel: null,
          defaultEffort: null,
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
      ],
      threads: [
        {
          channelId: "ch_pinned",
          title: "Pinned investigation",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: "2026-12-12T08:05:00.000Z",
          archivedAt: null,
          lastMessageAt: "2026-12-12T08:05:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:05:00.000Z",
        },
        {
          channelId: "ch_arch",
          title: "Archived historical thread",
          projectId: "proj_a",
          machineId: "m_1",
          cwd: "~/work/alpha",
          gitBranch: "main",
          runtime: "claude",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: "2026-12-12T06:00:00.000Z",
          lastMessageAt: "2026-12-12T06:00:00.000Z",
          createdAt: "2026-12-12T05:00:00.000Z",
          updatedAt: "2026-12-12T06:00:00.000Z",
        },
      ],
    }

    let backend!: TestBackendImpl
    const sources = new Map<HTMLElement, string>()
    const targets = new Map<HTMLElement, string>()
    const view = render(
      <DndProvider
        context={{}}
        backend={(manager, context) => {
          backend = TestBackend(manager, context) as TestBackendImpl
          Object.assign(backend, {
            connectDragSource: (id: string, node: HTMLElement) => {
              sources.set(node, id)
              return () => { sources.delete(node) }
            },
            connectDropTarget: (id: string, node: HTMLElement) => {
              targets.set(node, id)
              return () => { targets.delete(node) }
            },
          })
          return backend
        }}
      >
        <WorkThreadsSidebar activeChannelId="ch_pinned" onSelectThread={vi.fn()} />
      </DndProvider>,
    )

    const findHandler = (map: Map<HTMLElement, string>, el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = map.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      return null
    }

    // 1. Expand Archived and verify archived rows NEVER attach react-dnd sources or targets
    fireEvent.click(view.getByTestId("work-archived-toggle"))
    const archivedRow = view.getByTestId("work-thread-row-ch_arch")
    expect(findHandler(sources, archivedRow)).toBeNull()
    expect(findHandler(targets, archivedRow)).toBeNull()

    // 2. Drag pinned thread out of Pinned onto project header -> highlights project drop zone, unpins, and Ctrl+Z restores pin
    const pinnedRow = view.getByTestId("work-pinned-row-ch_pinned")
    const projectHeader = view.getByTestId("work-project-row-proj_a")
    act(() => {
      backend.simulateBeginDrag([findHandler(sources, pinnedRow)!], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    act(() => {
      backend.simulateHover([findHandler(targets, projectHeader)!], { clientOffset: { x: 20, y: 40 } })
    })
    expect(projectHeader).toHaveAttribute("data-drop-over", "true")
    act(() => {
      backend.simulateDrop()
      backend.simulateEndDrag()
    })
    expect(mocks.updateThread).toHaveBeenLastCalledWith(
      { channelId: "ch_pinned", pinned: false },
      expect.any(Object),
    )

    await act(async () => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
      await Promise.resolve()
    })
    expect(mocks.updateThreadAsync).toHaveBeenLastCalledWith({ channelId: "ch_pinned", pinned: true })

    // 3. Escape cancels an active drag cleanly without triggering drop mutations
    mocks.updateThread.mockClear()
    const pinnedRowWrapper = pinnedRow.parentElement!
    act(() => {
      backend.simulateBeginDrag([findHandler(sources, pinnedRow)!], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    expect(pinnedRowWrapper).toHaveAttribute("data-dragging", "true")
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" })
    })
    expect(pinnedRowWrapper).not.toHaveAttribute("data-dragging")
    expect(mocks.updateThread).not.toHaveBeenCalled()
  })

  it("expires work-undo window after 5 seconds so stale Ctrl+Z does not restore", () => {
    vi.useFakeTimers()
    try {
      mocks.updateThread.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) => {
        opts?.onSuccess?.()
      })
      const view = render(<WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />)

      fireEvent.click(view.getByTestId("work-thread-archive-action-ch_wt_1"))
      expect(mocks.updateThread).toHaveBeenCalledWith(
        { channelId: "ch_wt_1", archived: true },
        expect.any(Object),
      )

      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      fireEvent.keyDown(window, { key: "z", ctrlKey: true })
      expect(mocks.updateThreadAsync).not.toHaveBeenCalled()
    } finally {
      clearWorkUndoAction()
      vi.useRealTimers()
    }
  })

  it("virtualizes 40 projects and 200 threads to O(viewport) DOM nodes even while typing a broad filter", () => {
    const projects = Array.from({ length: 40 }, (_, p) => ({
      id: `proj_${p}`,
      machineId: "m_1",
      name: `project-${p}`,
      cwd: `~/work/project-${p}`,
      gitBranch: "main",
      defaultRuntime: "codex",
      defaultModel: null,
      defaultEffort: null,
      createdAt: `2026-12-12T${String(Math.floor(p / 2)).padStart(2, "0")}:${p % 2 === 0 ? "00" : "30"}:00.000Z`,
      updatedAt: `2026-12-12T${String(Math.floor(p / 2)).padStart(2, "0")}:${p % 2 === 0 ? "00" : "30"}:00.000Z`,
    }))
    const threads = projects.flatMap((project, p) =>
      Array.from({ length: 5 }, (_, t) => ({
        channelId: `ch_p${p}_${t}`,
        title: `Project ${p} thread ${t}`,
        projectId: project.id,
        machineId: "m_1",
        cwd: project.cwd,
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        pinnedAt: null,
        archivedAt: null,
        lastMessageAt: "2026-12-12T08:00:00.000Z",
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z",
      })),
    )
    mocks.dataOverride = { projects, threads }

    const view = render(<WorkThreadsSidebar activeChannelId="ch_p0_0" onSelectThread={vi.fn()} />)
    const viewportEl = view.getByTestId("work-threads-sidebar-scroll")
    const contentEl = viewportEl.querySelector('[data-slot="scroll-area-content"]')
    const virtualListEl = view.getByTestId("work-threads-virtual-list")
    expect(viewportEl.className.split(/\s+/)).not.toContain("flex")
    expect(contentEl?.className.split(/\s+/)).not.toContain("flex-1")
    expect(virtualListEl.className.split(/\s+/)).toContain("shrink-0")
    expect(Number.parseFloat(virtualListEl.style.height)).toBeGreaterThan(1000)

    const initialThreadRows = view.container.querySelectorAll('[data-slot="work-thread-row"]')
    const initialProjectHeaders = view.container.querySelectorAll('[data-slot="work-project-group"]')
    expect(initialThreadRows.length).toBeGreaterThan(0)
    expect(initialThreadRows.length).toBeLessThan(40)
    expect(initialProjectHeaders.length).toBeLessThan(40)

    // Typing a broad query expands every project logically (240+ rows), yet rendered DOM stays strictly bounded
    const filterInput = view.getByTestId("work-threads-filter-input")
    fireEvent.change(filterInput, { target: { value: "thread" } })
    const broadFilteredRows = view.container.querySelectorAll('[data-slot="work-thread-row"]')
    expect(broadFilteredRows.length).toBeGreaterThan(0)
    expect(broadFilteredRows.length).toBeLessThan(40)

    // Narrowing to the final project's thread immediately surfaces it
    fireEvent.change(filterInput, { target: { value: "Project 39 thread 4" } })
    expect(view.getByTestId("work-thread-row-ch_p39_4")).toBeInTheDocument()
  })

  it("caches localStorage prefs in memory across renders and makes markThreadSeen a no-op when already seen", () => {
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem")
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    try {
      const onSelect = vi.fn()
      const view = render(<WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />)
      // Clear initial hydration calls, then rerender several times -> zero sync localStorage.getItem reads
      getItemSpy.mockClear()
      setItemSpy.mockClear()

      view.rerender(<WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />)
      view.rerender(<WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />)
      expect(getItemSpy).not.toHaveBeenCalled()

      // Clicking an already-seen thread skips localStorage.setItem completely
      fireEvent.click(view.getByTestId("work-thread-row-ch_wt_2"))
      expect(onSelect).toHaveBeenCalledWith("ch_wt_2")
      expect(setItemSpy).not.toHaveBeenCalled()
    } finally {
      getItemSpy.mockRestore()
      setItemSpy.mockRestore()
    }
  })

  it("recovers sidebar clicks after dragged source row unmounts mid-drag and pins dragged index in virtualizer rangeExtractor", async () => {
    const baseProjects = [
      {
        id: "proj_v",
        machineId: "m_1",
        name: "virtual-repo",
        cwd: "~/work/virtual-repo",
        gitBranch: "main",
        defaultRuntime: "codex",
        defaultModel: null,
        defaultEffort: null,
        createdAt: "2026-12-12T09:00:00.000Z",
        updatedAt: "2026-12-12T09:00:00.000Z",
      },
    ]
    const makeThreads = (startIndex: number, count: number) =>
      Array.from({ length: count }, (_, offset) => {
        const i = startIndex + offset
        return {
          channelId: `ch_v${i}`,
          title: `Virtual thread ${i}`,
          projectId: "proj_v",
          machineId: "m_1",
          cwd: "~/work/virtual-repo",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle" as const,
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          lastMessageAt: `2026-12-12T08:${String(59 - Math.min(i, 59)).padStart(2, "0")}:00.000Z`,
          createdAt: `2026-12-12T08:${String(59 - Math.min(i, 59)).padStart(2, "0")}:00.000Z`,
          updatedAt: `2026-12-12T08:${String(59 - Math.min(i, 59)).padStart(2, "0")}:00.000Z`,
        }
      })

    mocks.dataOverride = {
      projects: baseProjects,
      threads: makeThreads(0, 60),
    }

    let backend!: TestBackendImpl
    const sources = new Map<HTMLElement, string>()
    const onSelect = vi.fn()
    const dndContext = {}
    const backendFactory = (manager: Parameters<typeof TestBackend>[0], context: Parameters<typeof TestBackend>[1]) => {
      backend = TestBackend(manager, context) as TestBackendImpl
      Object.assign(backend, {
        connectDragSource: (id: string, node: HTMLElement) => {
          sources.set(node, id)
          return () => { sources.delete(node) }
        },
        connectDropTarget: () => () => {},
      })
      return backend
    }
    const renderTree = (activeChannelId: string) => (
      <DndProvider context={dndContext} backend={backendFactory}>
        <WorkThreadsSidebar activeChannelId={activeChannelId} onSelectThread={onSelect} />
      </DndProvider>
    )

    const sourceIdFor = (el: HTMLElement) => {
      let cur: HTMLElement | null = el
      while (cur) {
        const id = sources.get(cur)
        if (id) return id
        cur = cur.parentElement
      }
      throw new Error("Missing drag source for element")
    }

    const view = render(renderTree("ch_v0"))
    fireEvent.click(view.getByText("Show 55 more"))

    const scrollEl = view.getByTestId("work-threads-sidebar-scroll")
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 600 })
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, value: 2400 })

    // 1. Begin dragging ch_v0, then scroll far away past overscan: ch_v0 stays pinned while ch_v1 unmounts
    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_v0"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    act(() => {
      scrollEl.scrollTop = 1400
      fireEvent.scroll(scrollEl)
    })
    expect(view.queryByTestId("work-thread-row-ch_v1")).toBeNull()
    expect(view.getByTestId("work-thread-row-ch_v0")).toBeInTheDocument()

    act(() => {
      backend.simulateEndDrag()
    })
    expect(view.queryByTestId("work-thread-row-ch_v0")).toBeNull()

    // 2. Scroll back to top, begin dragging ch_v0, unmount ch_v0 mid-drag (e.g. deleted remotely), then end drag -> clicks recover immediately
    act(() => {
      scrollEl.scrollTop = 0
      fireEvent.scroll(scrollEl)
    })
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })
    expect(view.getByTestId("work-thread-row-ch_v0")).toBeInTheDocument()

    act(() => {
      backend.simulateBeginDrag([sourceIdFor(view.getByTestId("work-thread-row-ch_v0"))], {
        clientOffset: { x: 20, y: 20 },
        getSourceClientOffset: () => ({ x: 0, y: 0 }),
      })
    })
    mocks.dataOverride = {
      projects: baseProjects,
      threads: makeThreads(1, 59),
    }
    view.rerender(renderTree("ch_v1"))
    expect(view.queryByTestId("work-thread-row-ch_v0")).toBeNull()

    act(() => {
      backend.simulateEndDrag()
    })
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    })

    fireEvent.click(view.getByTestId("work-thread-row-ch_v2"))
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenLastCalledWith("ch_v2")
  })

  it("renames a thread inline from the sidebar context menu and cancels cleanly on Escape", () => {
    const view = render(
      <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />,
    )

    const row = view.getByTestId("work-thread-row-ch_wt_2")
    fireEvent.contextMenu(row)
    const renameMenuItem = view.getByRole("menuitem", { name: "Rename" })
    fireEvent.click(renameMenuItem)

    const renameInput = view.getByTestId("work-thread-rename-input-ch_wt_2")
    expect(renameInput).toHaveValue("Quick regex helper")
    fireEvent.change(renameInput, { target: { value: "Regex debugger" } })
    // IME composing Enter/Escape must neither commit nor cancel inline rename
    fireEvent.keyDown(renameInput, { key: "Enter", isComposing: true })
    fireEvent.keyDown(renameInput, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(renameInput, { key: "Process" })
    fireEvent.keyDown(renameInput, { key: "Escape", isComposing: true })
    fireEvent.keyDown(renameInput, { key: "Escape", keyCode: 229 })
    expect(mocks.updateThread).not.toHaveBeenCalled()
    expect(view.getByTestId("work-thread-rename-input-ch_wt_2")).toHaveValue("Regex debugger")

    fireEvent.keyDown(renameInput, { key: "Enter" })
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_wt_2", title: "Regex debugger" },
      expect.any(Object),
    )

    // Re-open context menu -> Rename -> Escape cancels without calling updateThread again
    mocks.updateThread.mockClear()
    fireEvent.contextMenu(view.getByTestId("work-thread-row-ch_wt_2"))
    fireEvent.click(view.getByRole("menuitem", { name: "Rename" }))
    const cancelInput = view.getByTestId("work-thread-rename-input-ch_wt_2")
    fireEvent.change(cancelInput, { target: { value: "Should discard" } })
    fireEvent.keyDown(cancelInput, { key: "Escape" })
    expect(mocks.updateThread).not.toHaveBeenCalled()
    expect(view.queryByTestId("work-thread-rename-input-ch_wt_2")).toBeNull()
  })

  it("reveals newly expanded project child rows with capped GPU stagger and clears on scroll or 280ms timeout without replaying on initial mount", () => {
    vi.useFakeTimers()
    try {
      const view = render(
        <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />,
      )

      // Initial already-expanded project rows must NOT have reveal animation class
      const initialRow = view.getByTestId("work-thread-row-ch_wt_1")
      expect(initialRow.closest(".alook-work-row-reveal")).toBeNull()

      // Collapse proj_1 then expand proj_1 -> inner row wrapper gets alook-work-row-reveal + 0ms stagger
      const projectToggle = view.getByTestId("work-project-row-proj_1").querySelector('button[aria-expanded]')!
      fireEvent.click(projectToggle)
      expect(view.queryByTestId("work-thread-row-ch_wt_1")).toBeNull()

      fireEvent.click(projectToggle)
      const revealedRow = view.getByTestId("work-thread-row-ch_wt_1")
      const revealWrapper = revealedRow.closest<HTMLElement>(".alook-work-row-reveal")
      expect(revealWrapper).toBeTruthy()
      expect(revealWrapper!.style.animationDelay).toBe("0ms")
      // Outer virtualizer positioning wrapper must NOT receive the animation class
      expect(revealWrapper!.parentElement?.hasAttribute("data-index")).toBe(true)
      expect(revealWrapper!.parentElement?.classList.contains("alook-work-row-reveal")).toBe(false)

      // Scrolling sidebar clears the transient reveal immediately so virtualized rows never replay
      const scrollViewport = view.getByTestId("work-threads-sidebar-scroll")
      act(() => {
        scrollViewport.dispatchEvent(new Event("scroll"))
      })
      expect(view.getByTestId("work-thread-row-ch_wt_1").closest(".alook-work-row-reveal")).toBeNull()

      // Collapse and expand again -> auto-clears after 280ms timeout
      fireEvent.click(projectToggle)
      fireEvent.click(projectToggle)
      expect(view.getByTestId("work-thread-row-ch_wt_1").closest(".alook-work-row-reveal")).toBeTruthy()
      act(() => {
        vi.advanceTimersByTime(280)
      })
      expect(view.getByTestId("work-thread-row-ch_wt_1").closest(".alook-work-row-reveal")).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("syncs WorkThreadsSidebar unread dots symmetrically with canonical Inbox attention scopes and mark-read actions", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const baseProjects = DEFAULT_DATA.projects
    const makeThreads = (bgStatus: "running" | "idle", bgMsgAt: string) => [
      {
        channelId: "ch_wt_1",
        title: "Active thread",
        projectId: "proj_1",
        machineId: "m_1",
        cwd: "~/work/alook",
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: "idle",
        activeTurnId: null,
        lastError: null,
        lastMessageAt: "2026-12-12T08:00:00.000Z",
        createdAt: "2026-12-12T08:00:00.000Z",
        updatedAt: "2026-12-12T08:00:00.000Z",
      },
      {
        channelId: "ch_wt_2",
        title: "Background thread",
        projectId: "proj_1",
        machineId: "m_1",
        cwd: "~/work/alook",
        gitBranch: "main",
        runtime: "codex",
        model: null,
        effort: null,
        status: bgStatus,
        activeTurnId: bgStatus === "running" ? "t_bg" : null,
        lastError: null,
        lastMessageAt: bgMsgAt,
        createdAt: "2026-12-12T07:00:00.000Z",
        updatedAt: bgMsgAt,
      },
    ]

    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("idle", "2026-12-12T09:00:00.000Z") }
    const renderSidebar = () => (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />
        </CommunityDbProvider>
      </QueryClientProvider>
    )

    const view = render(renderSidebar())
    expect(view.queryByTestId("work-thread-unread-ch_wt_2")).toBeNull()

    // Canonical Inbox attention snapshot surfaces ch_wt_2 as unread even on initial load without prior localStorage delta
    act(() => {
      ingestAttentionSnapshot(registry, {
        scopes: [
          {
            scopeId: "ch_wt_2",
            channelId: "ch_wt_2",
            kind: "work_thread",
            serverId: null,
            parentChannelId: null,
            ordinaryUnread: true,
            passiveUnread: true,
            lastUnreadSeq: 5,
            unreadCount: 1,
            lastAttentionSeq: null,
            attentionCount: 0,
          },
        ],
        items: [],
        limit: 50,
        truncated: false,
        included: {
          servers: [],
          channels: [],
          dms: [],
          workThreads: [
            {
              channelId: "ch_wt_2",
              projectId: "proj_1",
              machineId: "m_1",
              title: "Background thread",
              status: "idle",
              lastMessageAt: "2026-12-12T09:00:00.000Z",
              lastUnreadSeq: 5,
              unreadCount: 1,
              pendingInput: null,
            },
          ],
          profiles: [],
          messages: [],
        },
        resources: {
          viewerId: "viewer",
          servers: [],
          serverMemberships: [],
          channels: [
            {
              id: "ch_wt_2",
              type: "work_thread",
              serverId: null,
              categoryId: null,
              name: "Background thread",
              topic: "",
              parentChannelId: null,
              parentMessageId: null,
              creatorId: "viewer",
              position: 0,
              archived: false,
              createdAt: "2026-12-12T07:00:00.000Z",
              lastMessageAt: "2026-12-12T09:00:00.000Z",
              messageCount: 5,
            },
          ],
          memberships: [{ channelId: "ch_wt_2", userId: "viewer", relation: "access", source: "explicit" }],
          profiles: [],
          messages: [],
        },
      })
    })
    await waitFor(() => {
      expect(view.getByTestId("work-thread-unread-ch_wt_2")).toBeInTheDocument()
    })

    // Also simulate a local completion bump so BOTH localStorage and attentionScopes track ch_wt_2 as unread
    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("running", "2026-12-12T09:01:00.000Z") }
    view.rerender(renderSidebar())
    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("idle", "2026-12-12T09:05:00.000Z") }
    view.rerender(renderSidebar())
    expect(view.getByTestId("work-thread-unread-ch_wt_2")).toBeInTheDocument()

    // Marking read from Inbox clears BOTH Inbox attentionScopes AND WorkThreadsSidebar unread dot without resurrecting
    act(() => {
      clearAttentionScopeOptimistically(registry, "ch_wt_2", 5)
    })
    await waitFor(() => {
      expect(view.queryByTestId("work-thread-unread-ch_wt_2")).toBeNull()
    })
    view.rerender(renderSidebar())
    expect(view.queryByTestId("work-thread-unread-ch_wt_2")).toBeNull()

    // Mark All Read from Inbox also clears local WorkThreadsSidebar unread state
    mocks.dataOverride = { projects: baseProjects, threads: makeThreads("idle", "2026-12-12T09:10:00.000Z") }
    view.rerender(renderSidebar())
    expect(view.getByTestId("work-thread-unread-ch_wt_2")).toBeInTheDocument()
    act(() => {
      clearAttentionOptimistically(registry)
    })
    await waitFor(() => {
      expect(view.queryByTestId("work-thread-unread-ch_wt_2")).toBeNull()
    })
  })

  it("advances seenAt when marking read from Inbox while WorkThreadsSidebar is unmounted, covers all-mode seenAt keys, and respects partial reads + optimistic rollback (P1-4 & P2-3)", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const storageKey = "alook:work-threads:unread:default"
    const makeSnapshot = (channelId: string, lastMessageAt: string, lastUnreadSeq: number) => ({
      scopes: [
        {
          scopeId: channelId,
          channelId,
          kind: "work_thread" as const,
          serverId: null,
          parentChannelId: null,
          ordinaryUnread: true,
          passiveUnread: true,
          lastUnreadSeq,
          unreadCount: 1,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
      ],
      items: [],
      limit: 50,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [],
        workThreads: [
          {
            channelId,
            projectId: "proj_1",
            machineId: "m_1",
            title: channelId,
            status: "idle" as const,
            lastMessageAt,
            lastUnreadSeq,
            unreadCount: 1,
            pendingInput: null,
          },
        ],
        profiles: [],
        messages: [],
      },
      resources: {
        viewerId: "viewer",
        servers: [],
        serverMemberships: [],
        channels: [
          {
            id: channelId,
            type: "work_thread" as const,
            serverId: null,
            categoryId: null,
            name: channelId,
            topic: "",
            parentChannelId: null,
            parentMessageId: null,
            creatorId: "viewer",
            position: 0,
            archived: false,
            createdAt: "2026-12-12T07:00:00.000Z",
            lastMessageAt,
            messageCount: lastUnreadSeq,
          },
        ],
        memberships: [{ channelId, userId: "viewer", relation: "access" as const, source: "explicit" as const }],
        profiles: [],
        messages: [],
      },
    })

    // P1-4a: Sidebar has NEVER mounted (`latestThreadMessageAt` is empty); prior session persisted seenAt = T1
    window.localStorage.setItem(storageKey, JSON.stringify({
      seenAt: { ch_wt_unmounted: "2026-12-12T08:00:00.000Z", ch_wt_all_only: "2026-12-12T08:00:00.000Z" },
      unread: {},
    }))
    runWorkPrefsInvalidateHooks()

    act(() => {
      ingestAttentionSnapshot(registry, makeSnapshot("ch_wt_unmounted", "2026-12-12T09:00:00.000Z", 5))
      clearAttentionScopeOptimistically(registry, "ch_wt_unmounted", 5)
    })

    // P1-4b: "all" mode advances seenAt even for keys only in payload.seenAt (not in payload.unread)
    act(() => {
      ingestAttentionSnapshot(registry, makeSnapshot("ch_wt_all_only", "2026-12-12T09:30:00.000Z", 6))
      clearAttentionOptimistically(registry)
    })

    const storedAfterInbox = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}") as { seenAt?: Record<string, string> }
    expect(storedAfterInbox.seenAt?.ch_wt_unmounted).toBe("2026-12-12T09:00:00.000Z")
    expect(storedAfterInbox.seenAt?.ch_wt_all_only).toBe("2026-12-12T09:30:00.000Z")

    // Mounting WorkThreadsSidebar afterward must NOT resurrect unread dots for either thread
    mocks.dataOverride = {
      projects: DEFAULT_DATA.projects,
      threads: [
        {
          channelId: "ch_wt_1",
          title: "Active",
          projectId: "proj_1",
          machineId: "m_1",
          cwd: "~/work/alook",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          lastMessageAt: "2026-12-12T08:00:00.000Z",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:00:00.000Z",
        },
        {
          channelId: "ch_wt_unmounted",
          title: "Unmounted read",
          projectId: "proj_1",
          machineId: "m_1",
          cwd: "~/work/alook",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          lastMessageAt: "2026-12-12T09:00:00.000Z",
          createdAt: "2026-12-12T07:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z",
        },
        {
          channelId: "ch_wt_all_only",
          title: "Mark all read",
          projectId: "proj_1",
          machineId: "m_1",
          cwd: "~/work/alook",
          gitBranch: "main",
          runtime: "codex",
          model: null,
          effort: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          lastMessageAt: "2026-12-12T09:30:00.000Z",
          createdAt: "2026-12-12T07:00:00.000Z",
          updatedAt: "2026-12-12T09:30:00.000Z",
        },
      ],
    }

    const renderSidebar = () => (
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={vi.fn()} />
        </CommunityDbProvider>
      </QueryClientProvider>
    )
    const view = render(renderSidebar())
    expect(view.queryByTestId("work-thread-unread-ch_wt_unmounted")).toBeNull()
    expect(view.queryByTestId("work-thread-unread-ch_wt_all_only")).toBeNull()

    // P2-3: Partial read (targetSeq < latestSeq) does NOT clear local unread dot, and optimistic rollback restores local unread
    act(() => {
      ingestAttentionSnapshot(registry, makeSnapshot("ch_wt_unmounted", "2026-12-12T10:00:00.000Z", 10))
    })
    mocks.dataOverride = {
      projects: DEFAULT_DATA.projects,
      threads: mocks.dataOverride.threads.map((t) =>
        (t as { channelId: string }).channelId === "ch_wt_unmounted"
          ? { ...(t as Record<string, unknown>), lastMessageAt: "2026-12-12T10:00:00.000Z", updatedAt: "2026-12-12T10:00:00.000Z" }
          : t,
      ),
    }
    view.rerender(renderSidebar())
    expect(view.getByTestId("work-thread-unread-ch_wt_unmounted")).toBeInTheDocument()

    // Partial read (seq 7 < 10) must NOT fire local mark-read hook
    act(() => {
      clearAttentionScopeOptimistically(registry, "ch_wt_unmounted", 7)
    })
    expect(view.getByTestId("work-thread-unread-ch_wt_unmounted")).toBeInTheDocument()
    const storedAfterPartial = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}") as { unread?: Record<string, true> }
    expect(storedAfterPartial.unread?.ch_wt_unmounted).toBe(true)

    // Full optimistic read clears dot, then rollback restores it
    let fullOptimistic!: ReturnType<typeof clearAttentionScopeOptimistically>
    act(() => {
      fullOptimistic = clearAttentionScopeOptimistically(registry, "ch_wt_unmounted", 10)
    })
    await waitFor(() => {
      expect(view.queryByTestId("work-thread-unread-ch_wt_unmounted")).toBeNull()
    })
    act(() => {
      restoreAttentionOptimisticSnapshot(registry, fullOptimistic)
    })
    await waitFor(() => {
      expect(view.getByTestId("work-thread-unread-ch_wt_unmounted")).toBeInTheDocument()
    })

    // Committed optimistic read followed by a stale restore call must NOT undo seenAt or resurrect the unread dot
    let committedOptimistic!: ReturnType<typeof clearAttentionScopeOptimistically>
    act(() => {
      committedOptimistic = clearAttentionScopeOptimistically(registry, "ch_wt_unmounted", 10)
    })
    await act(async () => {
      await commitAttentionOptimisticSnapshot(registry, committedOptimistic)
    })
    act(() => {
      restoreAttentionOptimisticSnapshot(registry, committedOptimistic)
    })
    expect(view.queryByTestId("work-thread-unread-ch_wt_unmounted")).toBeNull()
    const storedAfterCommit = JSON.parse(window.localStorage.getItem(storageKey) ?? "{}") as { seenAt?: Record<string, string>; unread?: Record<string, true> }
    expect(storedAfterCommit.seenAt?.ch_wt_unmounted).toBe("2026-12-12T10:00:00.000Z")
    expect(storedAfterCommit.unread?.ch_wt_unmounted).toBeUndefined()
  })
})
