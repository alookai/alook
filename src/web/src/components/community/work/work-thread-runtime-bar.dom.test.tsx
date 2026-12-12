import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"

const mocks = vi.hoisted(() => ({
  isPending: false,
  error: null as string | null,
  onOpenChange: vi.fn(),
  retry: vi.fn(),
}))

vi.mock("@/hooks/community/use-runtime-models", () => ({
  useRuntimeModels: () => ({
    isPending: mocks.isPending,
    error: mocks.error,
    onOpenChange: mocks.onOpenChange,
    retry: mocks.retry,
  }),
}))

const THREAD: WorkThreadSummary = {
  channelId: "ch_wt_1",
  title: "Test thread",
  projectId: null,
  machineId: "m_1",
  cwd: "~/work/alook",
  gitBranch: "main",
  runtime: "codex",
  model: "gpt-5.4",
  effort: "high",
  status: "idle",
  activeTurnId: null,
  lastError: null,
  lastMessageAt: "2026-12-12T08:00:00.000Z",
  createdAt: "2026-12-12T08:00:00.000Z",
  updatedAt: "2026-12-12T08:00:00.000Z",
}

const MACHINES: MachineSummary[] = [
  {
    id: "m_1",
    hostname: "mac-studio.local",
    displayName: "mac-studio",
    status: "online",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.24.0",
    lastSeenAt: "2026-12-12T08:00:00.000Z",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    availableRuntimes: [
      {
        id: "codex",
        status: "healthy",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "gpt-5.4",
          models: [
            { id: "gpt-5.4", displayName: "gpt-5.4", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
          ],
        },
      },
      { id: "claude", status: "healthy" },
    ],
  },
]

describe("WorkThreadRuntimeBar (Base UI DropdownMenuGroup & Retry)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isPending = false
    mocks.error = null
  })

  it("opens Runtime/Model and Effort dropdowns without MenuGroupContext crash", () => {
    const onUpdateThread = vi.fn()
    const view = render(
      <WorkThreadRuntimeBar
        thread={THREAD}
        machines={MACHINES}
        onUpdateThread={onUpdateThread}
        onStop={vi.fn()}
      />,
    )

    fireEvent.click(view.getByTestId("work-runtime-trigger"))
    expect(view.getByText("Runtime")).toBeInTheDocument()
    expect(view.getByText("Model")).toBeInTheDocument()
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)

    fireEvent.click(view.getByTestId("work-effort-trigger"))
    expect(view.getByText("Effort")).toBeInTheDocument()
  })

  it("invokes discovered.retry via Base UI onClick when model discovery fails", () => {
    mocks.error = "This machine is offline."
    const machinesNoModels: MachineSummary[] = [
      { ...MACHINES[0]!, availableRuntimes: [{ id: "codex", status: "healthy" }] },
    ]
    const view = render(
      <WorkThreadRuntimeBar
        thread={THREAD}
        machines={machinesNoModels}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    fireEvent.click(view.getByTestId("work-runtime-trigger"))
    const retryItem = view.getByTestId("work-runtime-models-retry")
    fireEvent.click(retryItem)
    expect(mocks.retry).toHaveBeenCalledTimes(1)
  })

  it("truncates long machine hostnames inside PresenceStatus without collapsing the status dot", () => {
    const longHost = "Gustavos-MacBook-Pro.local"
    const view = render(
      <WorkThreadRuntimeBar
        thread={THREAD}
        machines={[{ ...MACHINES[0]!, displayName: longHost }]}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    const pill = view.container.querySelector('[data-slot="work-machine-label"]')
    expect(pill).toBeTruthy()
    expect(pill?.className).toContain("min-w-0")
    expect(pill?.className).not.toContain("truncate")
    const [dot, label] = Array.from(pill?.children ?? [])
    expect(dot?.className).toContain("shrink-0")
    expect(label?.className).toContain("min-w-0")
    expect(label?.className).toContain("truncate")
    expect(label?.textContent).toBe(longHost)
  })
})
