import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { useWorkUndoAction } from "@/hooks/community/use-work-threads-prefs"
import { WorkThreadsSidebar } from "./work-threads-sidebar"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  updateThread: vi.fn(),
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
  useUpdateWorkThread: () => ({ mutate: mocks.updateThread }),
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
    mocks.dataOverride = null
    window.localStorage.clear()
  })

  it("renders Projects and Scratch sections, selects threads, and creates a new scratch thread", async () => {
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch_wt_new" } })
    const onSelect = vi.fn()
    const view = render(
      <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />,
    )

    expect(view.getByText("Projects")).toBeInTheDocument()
    expect(view.getByText("Scratch")).toBeInTheDocument()
    expect(view.getByText("alook")).toBeInTheDocument()
    const projectButton = view.getByText("alook").closest("button")
    expect(projectButton?.className).toContain("min-w-0")
    expect(projectButton?.className).toContain("flex-1")
    const pill = view.container.querySelector('[data-slot="work-machine-label"]')
    expect(pill?.className).toContain("min-w-0")
    expect(pill?.className).toContain("shrink")
    const [dot, label] = Array.from(pill?.children ?? [])
    expect(dot?.className).toContain("shrink-0")
    expect(label?.className).toContain("min-w-0")
    expect(label?.className).toContain("truncate")
    expect(label?.textContent).toBe("Gustavos-MacBook-Pro.local")
    const row1 = view.getByTestId("work-thread-row-ch_wt_1")
    expect(row1).toHaveAttribute("data-slot", "work-thread-row")
    expect(row1).toHaveAttribute("data-active", "true")

    fireEvent.click(view.getByTestId("work-thread-row-ch_wt_2"))
    expect(onSelect).toHaveBeenCalledWith("ch_wt_2")

    fireEvent.click(view.getByTestId("work-new-scratch-button"))
    await vi.waitFor(() => {
      expect(mocks.createThread).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: null, machineId: "m_1", runtime: "codex" }),
      )
      expect(onSelect).toHaveBeenCalledWith("ch_wt_new")
    })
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

  it("surfaces Working shelf (waiting_input first with unique work-thread-row testids), Pinned, and collapsible Archived with Undo Ctrl+Z", () => {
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

    const view = render(<WorkThreadsSidebar activeChannelId="ch_run" onSelectThread={vi.fn()} />)

    // Working shelf appears with waiting_input ordered before running; canonical work-thread-row-* stays unique
    const workingShelf = view.getByTestId("work-working-shelf")
    const workingRows = Array.from(workingShelf.querySelectorAll('[data-slot="work-working-row"]'))
    expect(workingRows.map((el) => el.getAttribute("data-testid"))).toEqual([
      "work-working-row-ch_wait",
      "work-working-row-ch_run",
    ])
    expect(view.getAllByTestId("work-thread-row-ch_run")).toHaveLength(1)
    expect(view.getAllByTestId("work-thread-row-ch_wait")).toHaveLength(1)
    expect(view.getByTestId("work-thread-waiting-badge-ch_wait")).toHaveTextContent("Input")

    // Pinned section surfaces pinned threads
    expect(view.getByTestId("work-pinned-section")).toBeInTheDocument()
    expect(view.getByTestId("work-pinned-row-ch_run")).toBeInTheDocument()

    // Collapsing proj_b surfaces amber waiting count summary badge
    fireEvent.click(view.getByText("beta").closest("button")!)
    expect(view.getByTestId("work-project-waiting-proj_b")).toHaveTextContent("1")

    // Archived section starts collapsed and expands on click
    expect(view.queryByTestId("work-thread-row-ch_arch")).toBeNull()
    fireEvent.click(view.getByTestId("work-archived-toggle"))
    expect(view.getByTestId("work-thread-row-ch_arch")).toBeInTheDocument()

    // Archiving a thread triggers PATCH { archived: true } and 5s Undo via Ctrl+Z restores { archived: false }
    fireEvent.click(view.getByTestId("work-thread-archive-action-ch_run"))
    expect(mocks.updateThread).toHaveBeenCalledWith(
      { channelId: "ch_run", archived: true },
      expect.any(Object),
    )
    fireEvent.keyDown(window, { key: "z", ctrlKey: true })
    expect(mocks.updateThread).toHaveBeenLastCalledWith(
      { channelId: "ch_run", archived: false },
      expect.any(Object),
    )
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
    expect(mocks.updateThread).toHaveBeenCalledTimes(2)
    expect(mocks.updateThread).toHaveBeenLastCalledWith(
      { channelId: "ch_wt_1", archived: false },
      expect.any(Object),
    )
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

    // Archived auto-opens because activeChannelId is archived, yet manual click collapses it
    expect(view.getByTestId("work-thread-row-ch_arch")).toBeInTheDocument()
    fireEvent.click(view.getByTestId("work-archived-toggle"))
    expect(view.queryByTestId("work-thread-row-ch_arch")).toBeNull()

    // Unfiltered Working shelf shows waiting count 1; filtering to "Alpha" hides waiting count badge
    expect(view.getByTestId("work-working-shelf-waiting-count")).toHaveTextContent("1")
    fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "Alpha" } })
    expect(view.queryByTestId("work-working-shelf-waiting-count")).toBeNull()
    fireEvent.change(view.getByTestId("work-threads-filter-input"), { target: { value: "" } })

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
})
