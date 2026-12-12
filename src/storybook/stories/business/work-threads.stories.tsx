import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { http, HttpResponse } from "msw"
import type { WorkProjectSummary, WorkThreadSummary, WorkTurnBlock } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { fixtureMachine } from "../../preview/machine-fixture"
import { readHandlers } from "../../preview/read-handlers"
import { Button } from "@/components/ui/button"
import { AddWorkProjectDialog } from "@/components/community/work/add-work-project-dialog"
import { WorkRunningBars } from "@/components/community/work/work-running-bars"
import { WorkThreadRuntimeBar } from "@/components/community/work/work-thread-runtime-bar"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"
import { WorkTurnBlocks } from "@/components/community/work/work-turn-blocks"
import type { MachineSummary } from "@/hooks/community/use-machines"

const SAMPLE_MACHINES: MachineSummary[] = [
  {
    ...fixtureMachine,
    id: "mach-1",
    displayName: "MacBook Pro",
    availableRuntimes: [
      { id: "claude", status: "healthy", version: "1.0.0" },
      { id: "codex", status: "healthy", version: "0.9.0" },
    ],
  },
]

const SAMPLE_PROJECTS: WorkProjectSummary[] = [
  {
    id: "proj-1",
    machineId: "mach-1",
    name: "alook",
    cwd: "/workspace/alook",
    gitBranch: "feat/work-threads",
    defaultRuntime: "claude",
    defaultModel: "claude-sonnet-4-6",
    defaultEffort: "medium",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T09:00:00.000Z",
  },
]

const SAMPLE_THREADS: WorkThreadSummary[] = [
  {
    channelId: "wt-1",
    title: "Fix work thread stream recovery",
    projectId: "proj-1",
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "feat/work-threads",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    effort: "medium",
    status: "running",
    activeTurnId: "turn-1",
    lastError: null,
    lastMessageAt: "2026-12-12T09:05:00.000Z",
    createdAt: "2026-12-12T08:30:00.000Z",
    updatedAt: "2026-12-12T09:05:00.000Z",
  },
  {
    channelId: "wt-2",
    title: "Quick scratch note",
    projectId: null,
    machineId: "mach-1",
    cwd: null,
    gitBranch: null,
    runtime: "codex",
    model: null,
    effort: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt: "2026-12-12T08:50:00.000Z",
    createdAt: "2026-12-12T08:40:00.000Z",
    updatedAt: "2026-12-12T08:50:00.000Z",
  },
]

const SAMPLE_BLOCKS: WorkTurnBlock[] = [
  { kind: "reasoning", text: "Checking stream recovery and verifying diff preview limits." },
  {
    kind: "tool_call",
    callId: "c1",
    name: "Read",
    category: "read",
    target: "src/stores/community/work-stream.ts",
    status: "completed",
    durationMs: 120,
  },
  {
    kind: "tool_call",
    callId: "c2",
    name: "Edit",
    category: "edit",
    target: "src/stores/community/work-stream.ts",
    diff: { added: 4, removed: 2, preview: "-if (!existing.needsHydration)\n+if (existing.streamSeq >= snapshot.streamSeq)" },
    status: "completed",
    durationMs: 310,
  },
  {
    kind: "tool_call",
    callId: "c3",
    name: "Bash",
    category: "command",
    target: "pnpm --filter @alook/web test",
    outputPreview: "Test Files 1 passed (1)\nTests 12 passed (12)",
    status: "completed",
    durationMs: 940,
  },
  { kind: "text", text: "Fixed stream snapshot regression and verified all unit tests pass." },
]

const workHandlers = [
  ...readHandlers,
  http.get("/api/work/threads", () => HttpResponse.json({ projects: SAMPLE_PROJECTS, threads: SAMPLE_THREADS })),
  http.get("/api/community/machines", () => HttpResponse.json({ machines: SAMPLE_MACHINES })),
]

const meta: Meta = {
  title: "Web/Business/Work Threads",
  parameters: {
    msw: { handlers: workHandlers },
  },
}

export default meta

type Story = StoryObj

export const TurnBlocksAndIndicators: Story = {
  render: () => (
    <AccountFixtures>
      <div className="mx-auto flex max-w-2xl flex-col gap-4 p-6">
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <WorkRunningBars size="sm" />
          <WorkRunningBars size="md" />
          <span>Running indicators</span>
        </div>
        <WorkTurnBlocks messageId="wt-msg-1" blocks={SAMPLE_BLOCKS} status="completed" />
      </div>
    </AccountFixtures>
  ),
}

export const RuntimeBarAndDialog: Story = {
  render: function RuntimeBarStory() {
    const [open, setOpen] = useState(false)
    return (
      <AccountFixtures>
        <div className="mx-auto flex max-w-2xl flex-col gap-4 p-6">
          <WorkThreadRuntimeBar
            thread={SAMPLE_THREADS[0]!}
            machines={SAMPLE_MACHINES}
            onUpdateThread={fn()}
            onStop={fn()}
          />
          <div>
            <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
              Open Add Project Dialog
            </Button>
          </div>
          <AddWorkProjectDialog open={open} onOpenChange={setOpen} machines={SAMPLE_MACHINES} />
        </div>
      </AccountFixtures>
    )
  },
}

export const ThreadsSidebar: Story = {
  render: () => (
    <AccountFixtures>
      <div className="flex h-96 w-64 flex-col border border-border bg-sidebar">
        <WorkThreadsSidebar activeChannelId="wt-1" onSelectThread={fn()} />
      </div>
    </AccountFixtures>
  ),
}
