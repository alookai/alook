import { describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { WorkThreadsSidebar } from "./work-threads-sidebar"

const mocks = vi.hoisted(() => ({
  createThread: vi.fn(),
  deleteThread: vi.fn(),
  deleteProject: vi.fn(),
}))

vi.mock("@/hooks/community/use-work-threads", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/community/use-work-threads")>("@/hooks/community/use-work-threads")
  return {
  ...actual,
  useWorkThreads: () => ({
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    data: {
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
    },
  }),
  useCreateWorkThread: () => ({ isPending: false, mutateAsync: mocks.createThread }),
  useDeleteWorkThread: () => ({ mutate: mocks.deleteThread }),
  useDeleteWorkProject: () => ({ mutate: mocks.deleteProject }),
  useCreateWorkProject: () => ({ isPending: false, mutateAsync: vi.fn() }),
}})

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({
    machines: [
      {
        id: "m_1",
        displayName: "mac-studio",
        status: "online",
        availableRuntimes: [{ id: "codex", status: "healthy" }],
      },
    ],
  }),
}))

describe("WorkThreadsSidebar (Route B)", () => {
  it("renders Projects and Scratch sections, selects threads, and creates a new scratch thread", async () => {
    mocks.createThread.mockResolvedValueOnce({ thread: { channelId: "ch_wt_new" } })
    const onSelect = vi.fn()
    const view = render(
      <WorkThreadsSidebar activeChannelId="ch_wt_1" onSelectThread={onSelect} />,
    )

    expect(view.getByText("Projects")).toBeInTheDocument()
    expect(view.getByText("Scratch")).toBeInTheDocument()
    expect(view.getByText("alook")).toBeInTheDocument()
    expect(view.getByTestId("work-thread-row-ch_wt_1")).toBeInTheDocument()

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
})
