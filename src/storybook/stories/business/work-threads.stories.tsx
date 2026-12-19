import { useEffect, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { http, HttpResponse } from "msw"
import {
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityChannelResourceSchema,
  CommunityConversationEntryReadSchema,
  CommunityMessageResourceSchema,
  CommunityMessagesReadSchema,
  type WorkPendingInput,
  type WorkProjectSummary,
  type WorkQueuedPrompt,
  type WorkThreadSummary,
  type WorkTurnBlock,
} from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { fixtureMachine } from "../../preview/machine-fixture"
import { fixtureProfiles, fixtureTime, fixtureViewer } from "../../preview/read-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import type { View } from "@/components/community/shell/shell-types"
import { AppSurface } from "@/components/ui/app-surface"
import { Button } from "@/components/ui/button"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Message } from "@/components/community/messages/message"
import { AddWorkProjectDialog } from "@/components/community/work/add-work-project-dialog"
import MeWorkThreadsRoute from "@/components/community/work/me-work-threads-route"
import { openWorkDraft, resetWorkDraft } from "@/components/community/work/work-draft-store"
import { WorkDraftThreadView } from "@/components/community/work/work-draft-thread-view"
import { WorkPendingInputCard } from "@/components/community/work/work-pending-input-card"
import { WorkQueuedPromptsList } from "@/components/community/work/work-queued-prompts-strip"
import { WorkRunningBars } from "@/components/community/work/work-running-bars"
import { WorkThreadRuntimeBar } from "@/components/community/work/work-thread-runtime-bar"
import { WorkLiveTurnRow } from "@/components/community/work/work-thread-view-sections"
import { WorkThreadView } from "@/components/community/work/work-thread-view"
import { WorkThreadsSidebar } from "@/components/community/work/work-threads-sidebar"
import { WorkTurnBlocks } from "@/components/community/work/work-turn-blocks"
import { ConversationPresentationContext } from "@/contexts/view-activity"
import type { MachineSummary } from "@/hooks/community/use-machines"
import type { RenderMsg } from "@/lib/community/models/message"
import { workStreamStore } from "@/stores/community/work-stream"

const CATALOG_FETCHED_AT = new Date().toISOString()

const SAMPLE_MACHINES: MachineSummary[] = [
  {
    ...fixtureMachine,
    id: "mach-1",
    displayName: "MacBook Pro",
    availableRuntimes: [
      {
        id: "claude",
        status: "healthy",
        version: "1.0.0",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "claude-sonnet-4-6",
          models: [
            { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
            { id: "claude-opus-4-6", displayName: "Claude Opus 4.6", supportedReasoningEfforts: [{ value: "medium" }, { value: "high" }] },
          ],
        },
      },
      {
        id: "codex-app",
        status: "healthy",
        version: "0.9.0",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "gpt-5.4",
          models: [
            { id: "gpt-5.4", displayName: "GPT-5.4", supportedReasoningEfforts: [{ value: "medium" }, { value: "high" }] },
            { id: "gpt-5.3-codex", displayName: "GPT-5.3 Codex", supportedReasoningEfforts: [{ value: "low" }, { value: "high" }] },
          ],
        },
      },
      {
        id: "agy",
        status: "healthy",
        version: "2.1.0",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "gemini-4-neon",
          models: [
            { id: "gemini-4-neon", displayName: "Gemini 4 Neon", supportedReasoningEfforts: [{ value: "medium" }, { value: "high" }] },
          ],
        },
      },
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
    title: "Promote Threads to ServerRail",
    projectId: "proj-1",
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "feat/work-threads",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    effort: "medium",
    status: "idle",
    activeTurnId: null,
    lastError: null,
    lastMessageAt: "2026-12-12T09:05:00.000Z",
    createdAt: "2026-12-12T08:30:00.000Z",
    updatedAt: "2026-12-12T09:05:00.000Z",
  },
  {
    channelId: "wt-3",
    title: "Fix work thread stream recovery",
    projectId: "proj-1",
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "feat/work-threads",
    runtime: "claude",
    model: "claude-sonnet-4-6",
    effort: "high",
    status: "running",
    activeTurnId: "turn-1",
    lastError: null,
    lastMessageAt: "2026-12-12T09:06:00.000Z",
    createdAt: "2026-12-12T08:35:00.000Z",
    updatedAt: "2026-12-12T09:06:00.000Z",
  },
  {
    channelId: "wt-failed",
    title: "Antigravity quota & spacing audit",
    projectId: "proj-1",
    machineId: "mach-1",
    cwd: "/workspace/alook",
    gitBranch: "fix/workbench-layout",
    runtime: "agy",
    model: "gemini-4-neon",
    effort: null,
    status: "failed",
    activeTurnId: null,
    lastError: "execution error: generating and executing: transport error: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade to continue or wait 96h30m26s.",
    lastMessageAt: "2026-12-12T09:10:00.000Z",
    createdAt: "2026-12-12T09:00:00.000Z",
    updatedAt: "2026-12-12T09:10:00.000Z",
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
  { kind: "reasoning", text: "Checking stream recovery and verifying tool trace privacy rules." },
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
    status: "completed",
    durationMs: 310,
  },
  {
    kind: "tool_call",
    callId: "c3",
    name: "Bash",
    category: "command",
    target: "pnpm --filter @alook/web test",
    status: "completed",
    durationMs: 940,
  },
  { kind: "text", text: "Fixed stream snapshot regression and verified all unit tests pass." },
]

const SAMPLE_FAILED_BLOCKS: WorkTurnBlock[] = [
  {
    kind: "text",
    text: "\n\n⚠ Individual quota reached. Please upgrade to continue or wait 96h30m26s.",
  },
]

function workThreadMessagesResponse(channelId: string, requestUrl: string) {
  const channel = CommunityChannelResourceSchema.parse({
    id: channelId,
    serverId: null,
    categoryId: null,
    type: "dm",
    name: null,
    topic: "",
    parentChannelId: null,
    parentMessageId: null,
    creatorId: fixtureViewer,
    position: 0,
    archived: false,
    createdAt: fixtureTime,
    lastMessageAt: fixtureTime,
    messageCount: 2,
  })
  const rows = channelId === "wt-failed"
    ? [
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-1`,
          channelId,
          seq: 1,
          authorId: fixtureViewer,
          createdAt: "2026-12-12T09:01:00.000Z",
          type: "chat",
          content: "Hello! Can you inspect the Workbench layout spacing?",
          replyToId: null,
          clientNonce: null,
          attachments: [],
        }),
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-2`,
          channelId,
          seq: 2,
          authorId: "demo-alli",
          createdAt: "2026-12-12T09:05:00.000Z",
          type: "chat",
          content: "Fixed stream snapshot regression and verified all unit tests pass.",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          embeds: [
            {
              kind: "work_turn",
              turnId: "turn-done-privacy",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              effort: "medium",
              status: "completed",
              durationMs: 1400,
              blocks: SAMPLE_BLOCKS,
            },
          ],
        }),
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-3`,
          channelId,
          seq: 3,
          authorId: fixtureViewer,
          createdAt: "2026-12-12T09:08:00.000Z",
          type: "chat",
          content: "Run the Antigravity verification check next.",
          replyToId: null,
          clientNonce: null,
          attachments: [],
        }),
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-4`,
          channelId,
          seq: 4,
          authorId: "demo-alli",
          createdAt: "2026-12-12T09:10:00.000Z",
          type: "chat",
          content: "\n\n⚠ Individual quota reached. Please upgrade to continue or wait 96h30m26s.",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          embeds: [
            {
              kind: "work_turn",
              turnId: "turn-failed-429",
              runtime: "agy",
              model: "gemini-4-neon",
              effort: null,
              status: "failed",
              error: "execution error: generating and executing: transport error: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade to continue or wait 96h30m26s.",
              blocks: SAMPLE_FAILED_BLOCKS,
            },
          ],
        }),
      ]
    : [
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-1`,
          channelId,
          seq: 1,
          authorId: fixtureViewer,
          createdAt: "2026-12-12T09:01:00.000Z",
          type: "chat",
          content: "Promote Threads out of the DMs | Threads tab strip to a top-level ServerRail icon below Home so both sidebars are full-height.",
          replyToId: null,
          clientNonce: null,
          attachments: [],
        }),
        CommunityMessageResourceSchema.parse({
          id: `${channelId}-msg-2`,
          channelId,
          seq: 2,
          authorId: "demo-alli",
          createdAt: "2026-12-12T09:05:00.000Z",
          type: "chat",
          content: "Fixed stream snapshot regression and verified all unit tests pass.",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          embeds: [
            {
              kind: "work_turn",
              turnId: "turn-done-1",
              runtime: "claude",
              model: "claude-sonnet-4-6",
              effort: "medium",
              status: "completed",
              blocks: SAMPLE_BLOCKS,
            },
          ],
        }),
      ]
  const page = { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: rows.length }
  const window = {
    contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
    channelId,
    messages: rows,
    profiles: fixtureProfiles,
    page,
    surfaceReceipt: { channelId, surfaceKind: "dm" as const },
  }
  const url = new URL(requestUrl)
  if (url.searchParams.get("entry") !== "1") {
    return CommunityMessagesReadSchema.parse(window)
  }
  return CommunityConversationEntryReadSchema.parse({
    ...window,
    viewerId: fixtureViewer,
    peer: fixtureProfiles.find((profile) => profile.id === "demo-alli") ?? null,
    channel,
    access: { channelId, canRead: true, canSend: true, canCreateDiscussion: false },
    readState: { channelId, lastReadMessageId: rows.at(-1)!.id, lastReadAt: fixtureTime, lastReadSeq: rows.length },
    readStateRevision: 0,
    newBoundary: { afterSeq: rows.length, target: null },
    selection: { reason: "tail", anchorMessageId: null },
  })
}

const workHandlers = [
  http.get("*/api/work/threads/:channelId/live", () => HttpResponse.json({ live: null })),
  http.get("*/api/work/threads", () => HttpResponse.json({ projects: SAMPLE_PROJECTS, threads: SAMPLE_THREADS })),
  http.post("*/api/community/machines/:machineId/discover-models", async ({ params, request }) => {
    const body = (await request.json().catch(() => ({}))) as { requestId?: string; runtimeId?: string }
    const runtime = SAMPLE_MACHINES[0]?.availableRuntimes?.find((r) => typeof r !== "string" && r.id === body.runtimeId)
    const reasoning = runtime && typeof runtime !== "string" ? runtime.reasoning : undefined
    return HttpResponse.json({
      requestId: body.requestId ?? "req-sb",
      machineId: String(params.machineId),
      backendId: body.runtimeId ?? "claude",
      source: "cached_report",
      observedAt: CATALOG_FETCHED_AT,
      result: {
        ok: true,
        reasoning: reasoning ?? { updateMode: "live_next_turn", models: [] },
      },
    })
  }),
  http.get("*/api/community/machines", ({ request }) =>
    communityJson(
      new URL(request.url).searchParams.get("view") === "observations"
        ? { quotas: [] }
        : { machines: SAMPLE_MACHINES, complete: true },
    ),
  ),
  http.get("*/api/community/channels/:channelId/messages", ({ params, request }) => {
    const channelId = String(params.channelId)
    if (!SAMPLE_THREADS.some((t) => t.channelId === channelId)) return
    return communityJson(workThreadMessagesResponse(channelId, request.url))
  }),
  http.get("*/api/community/channels/:channelId/pins", ({ params }) => {
    const channelId = String(params.channelId)
    if (!SAMPLE_THREADS.some((t) => t.channelId === channelId)) return
    return communityJson({ pins: [], resources: { viewerId: fixtureViewer, servers: [], serverMemberships: [], channels: [], memberships: [], messages: [], profiles: [] } })
  }),
  ...readHandlers,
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
          />
          <div className="flex flex-col gap-3 rounded-xl border border-border/70 bg-card p-4">
            <span className="text-xs font-medium text-muted-foreground">Local computer offline (1-click reconnect)</span>
            <WorkThreadRuntimeBar
              thread={{ ...SAMPLE_THREADS[0]!, status: "idle", activeTurnId: null, runtime: "codex-cli", model: null }}
              machines={[{ ...SAMPLE_MACHINES[0]!, status: "offline" }]}
              onReconnectLocalMachine={fn()}
              onUpdateThread={fn()}
            />
            <span className="text-xs font-medium text-muted-foreground">Local computer auto-reconnecting</span>
            <WorkThreadRuntimeBar
              thread={{ ...SAMPLE_THREADS[0]!, status: "idle", activeTurnId: null, runtime: "codex-cli", model: null }}
              machines={[{ ...SAMPLE_MACHINES[0]!, status: "offline" }]}
              machineReconnecting
              onUpdateThread={fn()}
            />
            <span className="text-xs font-medium text-muted-foreground">Remote machine offline</span>
            <WorkThreadRuntimeBar
              thread={{ ...SAMPLE_THREADS[0]!, status: "idle", activeTurnId: null, runtime: "codex-cli", model: null }}
              machines={[{ ...SAMPLE_MACHINES[0]!, status: "offline" }]}
              onUpdateThread={fn()}
            />
          </div>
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

const SAMPLE_PENDING_APPROVAL: WorkPendingInput = {
  requestId: "req-approval-1",
  turnId: "turn-1",
  kind: "approval",
  title: "Allow running unit tests in alook?",
  description: "Executes Vitest against the modified work-thread modules.",
  toolName: "Bash",
  target: "pnpm --filter @alook/web exec vitest run src/components/community/work",
  options: [
    { id: "approve", label: "Approve", style: "primary" },
    { id: "deny", label: "Deny", style: "danger" },
  ],
  createdAt: "2026-12-12T09:05:10.000Z",
}

const SAMPLE_PENDING_QUESTION: WorkPendingInput = {
  requestId: "req-question-1",
  turnId: "turn-1",
  kind: "question",
  title: "Which surfaces should receive the compact waiting badge?",
  options: [
    { id: "header", label: "Thread header", description: "Visible on mobile and desktop" },
    { id: "sidebar", label: "Sidebar rows", description: "Shown alongside thread timestamp" },
  ],
  allowFreeText: true,
  createdAt: "2026-12-12T09:05:20.000Z",
}

const SAMPLE_PENDING_PLAN: WorkPendingInput = {
  requestId: "req-plan-1",
  turnId: "turn-1",
  kind: "plan",
  title: "Ready to extract sidebar row components",
  description: "Moves ThreadRow and ProjectGroup into a sibling module and updates Storybook catalog mappings.",
  options: [
    { id: "approve_plan", label: "Approve plan", style: "primary" },
    { id: "reject_plan", label: "Reject plan", style: "danger" },
  ],
  allowFreeText: true,
  createdAt: "2026-12-12T09:05:30.000Z",
}

const SAMPLE_QUEUED_PROMPTS: WorkQueuedPrompt[] = [
  { id: "q-1", content: "Run full lint and typecheck after applying the patch", createdAt: "2026-12-12T09:05:40.000Z" },
  {
    id: "q-2",
    content: "Verify mobile screenshot parity",
    attachments: [{ id: "att-1", filename: "mobile.png", contentType: "image/png", size: 24_512 }],
    createdAt: "2026-12-12T09:05:50.000Z",
  },
]

export const ThreadsSidebar: Story = {
  render: () => (
    <AccountFixtures>
      <div className="flex h-120 w-68 flex-col border border-border bg-sidebar">
        <WorkThreadsSidebar activeChannelId="wt-1" onSelectThread={fn()} />
      </div>
    </AccountFixtures>
  ),
}

export const RailThreadsWorkbench: Story = {
  parameters: {
    layout: "fullscreen",
  },
  render: function RailThreadsWorkbenchStory() {
    const [view, setView] = useState<View>("threads")
    const [activeServerId, setActiveServerId] = useState(DEMO_SERVERS[0]!.id)
    const [activeChannelId, setActiveChannelId] = useState("wt-1")

    return (
      <AccountFixtures>
        <TooltipProvider>
          <div
            data-alook="app-shell"
            data-slot="community-shell-root"
            className="alook-tn flex h-screen min-h-160 w-full overflow-hidden bg-(--app-frame)"
          >
            <div data-community-rail="" className="flex min-h-0">
              <ServerRail
                servers={DEMO_SERVERS.map((server) => ({
                  ...server,
                  active: view === "server" && server.id === activeServerId,
                }))}
                folders={[]}
                activeServerId={view === "server" ? activeServerId : ""}
                view={view}
                bottomInset={0}
                onHome={() => setView("dm")}
                onThreads={() => setView("threads")}
                onServer={() => setView("server")}
                onServerNavigate={(id) => {
                  setActiveServerId(id)
                  setView("server")
                }}
              />
            </div>
            <div data-slot="community-shell-body" className="relative flex min-h-0 min-w-0 flex-1 flex-col pt-2">
              <AppSurface
                data-slot="community-app-surface"
                data-alook="app-surface"
                className="rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none ring-0 border-l border-t border-border/40 shadow-none"
              >
                <div className="flex min-h-0 min-w-0 flex-1">
                  <div className="hidden w-72 shrink-0 flex-col border-r border-border/40 bg-sidebar sm:flex">
                    <WorkThreadsSidebar
                      activeChannelId={activeChannelId}
                      onSelectThread={setActiveChannelId}
                    />
                  </div>
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
                    <WorkThreadView
                      channelId={activeChannelId}
                      routeCommitted
                      onMobileBack={fn()}
                      onDeleted={fn()}
                    />
                  </div>
                </div>
              </AppSurface>
            </div>
          </div>
        </TooltipProvider>
      </AccountFixtures>
    )
  },
}

export const PendingInputAndQueue: Story = {
  render: () => (
    <AccountFixtures>
      <div className="mx-auto flex max-w-2xl flex-col gap-4 p-6">
        <WorkPendingInputCard pendingInput={SAMPLE_PENDING_APPROVAL} onRespond={fn()} />
        <WorkPendingInputCard pendingInput={SAMPLE_PENDING_QUESTION} onRespond={fn()} />
        <WorkPendingInputCard pendingInput={SAMPLE_PENDING_PLAN} onRespond={fn()} />
        <WorkQueuedPromptsList prompts={SAMPLE_QUEUED_PROMPTS} onRemove={fn()} />
      </div>
    </AccountFixtures>
  ),
}

export const WorkbenchSpacingAndErrors: Story = {
  parameters: {
    layout: "fullscreen",
  },
  render: () => (
    <AccountFixtures>
      <TooltipProvider>
        <div className="alook-tn flex h-screen min-h-160 w-full flex-col overflow-hidden bg-background">
          <WorkThreadView
            channelId="wt-failed"
            routeCommitted
            onMobileBack={fn()}
            onDeleted={fn()}
          />
        </div>
      </TooltipProvider>
    </AccountFixtures>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await waitFor(async () => {
      await expect(canvasElement.querySelector('[data-slot="work-turn-failed"]')).not.toBeNull()
    })
    const failedCard = canvasElement.querySelector<HTMLElement>('[data-slot="work-turn-failed"]')!
    const failedRect = failedCard.getBoundingClientRect()
    const rootRect = canvasElement.getBoundingClientRect()
    await expect(failedRect.right).toBeLessThanOrEqual(rootRect.right + 1)
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth + 1)

    const authorLines = canvasElement.querySelectorAll<HTMLElement>("[data-message-author-line]")
    await expect(authorLines.length).toBeGreaterThanOrEqual(3)
    for (const authorLine of authorLines) {
      const col = authorLine.parentElement?.parentElement
      if (!col || col.children.length < 2) continue
      const headerRect = col.children[0]!.getBoundingClientRect()
      const bodyRect = col.children[1]!.getBoundingClientRect()
      await expect(bodyRect.top - headerRect.bottom).toBeLessThanOrEqual(6)
    }
  },
}

export const RuntimePickerAgentSwitch: Story = {
  render: function RuntimePickerAgentSwitchStory() {
    const [thread, setThread] = useState<WorkThreadSummary>({
      ...SAMPLE_THREADS[0]!,
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
    })
    return (
      <AccountFixtures>
        <TooltipProvider>
          <div className="flex min-h-96 items-end bg-background p-6 pb-8">
            <div className="w-full max-w-xl">
              <WorkThreadRuntimeBar
                thread={thread}
                machines={SAMPLE_MACHINES}
                canChangeAgent
                onUpdateThread={(patch) => setThread((prev) => ({ ...prev, ...patch }))}
              />
            </div>
          </div>
        </TooltipProvider>
      </AccountFixtures>
    )
  },
  play: async ({ canvasElement }) => {
    const trigger = canvasElement.querySelector<HTMLElement>('[data-testid="work-runtime-trigger"]')!
    await userEvent.click(trigger)
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="work-runtime-popover"]')).not.toBeNull()
    })
    const agentTrigger = document.querySelector<HTMLElement>('[data-testid="work-runtime-sub-trigger"]')!
    await userEvent.click(agentTrigger)
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="work-runtime-option-codex-app"]')).not.toBeNull()
    })
    await userEvent.click(document.querySelector<HTMLElement>('[data-testid="work-runtime-option-codex-app"]')!)
    await waitFor(async () => {
      const popover = document.querySelector('[data-testid="work-runtime-popover"]')
      await expect(popover).not.toBeNull()
      await expect(popover?.textContent).toContain("GPT-5.4")
    })
  },
}

export const ZeroMachineEmptyState: Story = {
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: [
        http.get("/api/work/threads", () => HttpResponse.json({ projects: [], threads: [] })),
        http.get("/api/community/machines", () => HttpResponse.json({ machines: [] })),
        ...readHandlers,
      ],
    },
  },
  render: () => (
    <AccountFixtures>
      <TooltipProvider>
        <div className="alook-tn flex h-screen min-h-140 w-full overflow-hidden bg-background">
          <div className="flex w-60 shrink-0 flex-col border-r border-border bg-sidebar">
            <WorkThreadsSidebar activeChannelId={null} onSelectThread={fn()} onOpenMachines={fn()} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <MeWorkThreadsRoute channelId={null} routeCommitted />
          </div>
        </div>
      </TooltipProvider>
    </AccountFixtures>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await waitFor(async () => {
      const btn = canvasElement.querySelector<HTMLButtonElement>('[data-testid="work-empty-connect-machine"]')
      await expect(btn).not.toBeNull()
      await expect(btn?.disabled).toBe(false)
    })
  },
}

export const NewThreadHeroKeycap: Story = {
  parameters: {
    layout: "fullscreen",
  },
  render: function NewThreadHeroKeycapStory() {
    openWorkDraft({
      projectId: "proj-1",
      machineId: "mach-1",
      cwd: "/workspace/alook",
      gitBranch: "fix/workbench-layout",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      hasExplicitDefaults: true,
    })
    return (
      <AccountFixtures>
        <TooltipProvider>
          <div className="alook-tn flex h-screen min-h-140 w-full flex-col overflow-hidden bg-background">
            <WorkDraftThreadView
              routeCommitted
              onMobileBack={fn()}
              onCreatedThread={fn()}
            />
          </div>
        </TooltipProvider>
      </AccountFixtures>
    )
  },
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    await waitFor(async () => {
      const heroKeycap = canvasElement.querySelector<HTMLButtonElement>('[data-testid="work-draft-empty-icon"]')
      await expect(heroKeycap).not.toBeNull()
      await expect(heroKeycap?.tagName).toBe("BUTTON")
    })
  },
}

const WORKING_SHORT_THREAD: WorkThreadSummary = {
  channelId: "wt-live-short",
  title: "Working header close-up",
  projectId: "proj-1",
  machineId: "mach-1",
  cwd: "/workspace/alook",
  gitBranch: "fix/workbench-working-header-and-mobile-kbd",
  runtime: "agy",
  model: "gemini-4-neon",
  effort: null,
  status: "running",
  activeTurnId: "turn-live-short",
  lastError: null,
  lastMessageAt: "2026-12-14T04:00:00.000Z",
  createdAt: "2026-12-14T03:59:00.000Z",
  updatedAt: "2026-12-14T04:00:00.000Z",
}

const WORKING_LONG_THREAD: WorkThreadSummary = {
  ...WORKING_SHORT_THREAD,
  channelId: "wt-live-long",
  model: "claude-sonnet-4-6-20250514-enterprise",
  effort: "high",
  activeTurnId: "turn-live-long",
}

const PERSISTED_SWAP_MESSAGE: RenderMsg = {
  id: "msg-persisted-swap",
  seq: 2,
  authorId: "demo-alli",
  authorName: "Antigravity CLI",
  authorAvatar: "A",
  type: "chat",
  content: "Aligned the live turn header with calm matte tokens and verified zero swap shift.",
  createdAt: "2026-12-14T04:01:00.000Z",
  grouped: false,
  reactions: [],
  attachments: [],
  embeds: [],
  workTurn: {
    kind: "work_turn",
    turnId: "turn-persisted-1",
    runtime: "agy",
    model: "gemini-4-neon",
    effort: null,
    status: "completed",
    durationMs: 5_000,
    blocks: [
      { kind: "reasoning", text: "Checked alignment geometry and header height parity." },
      { kind: "text", text: "Aligned the live turn header with calm matte tokens and verified zero swap shift." },
    ],
  },
}

const USER_PROMPT_MESSAGE: RenderMsg = {
  id: "msg-user-prompt",
  seq: 1,
  authorId: fixtureViewer,
  authorName: "Alex",
  authorAvatar: "A",
  type: "chat",
  content: "Redesign the Workbench Working status header so all elements align cleanly and match Technostalgia.",
  createdAt: "2026-12-14T04:00:00.000Z",
  grouped: false,
  reactions: [],
  attachments: [],
  embeds: [],
}

export const LiveWorkingHeaderShowcase: Story = {
  parameters: {
    layout: "fullscreen",
  },
  render: function LiveWorkingHeaderShowcaseStory() {
    useEffect(() => {
      const now = Date.now()
      workStreamStore.setState((prev) => {
        const next = new Map(prev)
        next.set(WORKING_SHORT_THREAD.channelId, {
          channelId: WORKING_SHORT_THREAD.channelId,
          turnId: WORKING_SHORT_THREAD.activeTurnId!,
          startedAtMs: now - 5_000,
          streamSeq: 1,
          needsHydration: false,
          bufferedPatches: [],
          blocks: [],
          subagents: [],
        })
        next.set(WORKING_LONG_THREAD.channelId, {
          channelId: WORKING_LONG_THREAD.channelId,
          turnId: WORKING_LONG_THREAD.activeTurnId!,
          startedAtMs: now - 12_000,
          streamSeq: 2,
          needsHydration: false,
          bufferedPatches: [],
          blocks: [
            { kind: "reasoning", text: "Inspecting layout metrics on 375px mobile viewport." },
            {
              kind: "tool_call",
              callId: "c-live-1",
              name: "Read",
              category: "read",
              target: "src/components/community/work/work-thread-view-sections.tsx",
              status: "running",
            },
          ],
          subagents: [],
        })
        return next
      })
      return () => {
        workStreamStore.setState((prev) => {
          const next = new Map(prev)
          next.delete(WORKING_SHORT_THREAD.channelId)
          next.delete(WORKING_LONG_THREAD.channelId)
          return next
        })
      }
    }, [])

    return (
      <AccountFixtures>
        <div
          data-testid="working-header-showcase"
          className="alook-tn min-h-screen w-full bg-background py-6 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) text-foreground sm:px-4"
        >
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-6">
            <section data-testid="showcase-short-live" className="flex flex-col">
              <div className="py-2">
                <Message m={USER_PROMPT_MESSAGE} readOnly />
              </div>
              <WorkLiveTurnRow
                channelId={WORKING_SHORT_THREAD.channelId}
                thread={WORKING_SHORT_THREAD}
                isMobile={false}
              />
            </section>

            <section data-testid="showcase-long-live" className="flex flex-col border-t border-border/50 pt-4">
              <WorkLiveTurnRow
                channelId={WORKING_LONG_THREAD.channelId}
                thread={WORKING_LONG_THREAD}
                isMobile={false}
              />
            </section>

            <section data-testid="showcase-persisted" className="flex flex-col border-t border-border/50 pt-4">
              <div className="pt-4 pb-0">
                <Message m={PERSISTED_SWAP_MESSAGE} readOnly />
              </div>
            </section>
          </div>
        </div>
      </AccountFixtures>
    )
  },
}

export const DraftMobileKeyboardShowcase: Story = {
  parameters: {
    layout: "fullscreen",
  },
  render: function DraftMobileKeyboardShowcaseStory() {
    useEffect(() => {
      openWorkDraft({
        projectId: "proj-1",
        machineId: "mach-1",
        cwd: "/workspace/alook",
        gitBranch: "fix/workbench-working-header-and-mobile-kbd",
        runtime: "agy",
        model: "gemini-4-neon",
        effort: null,
      })
      return () => {
        resetWorkDraft()
      }
    }, [])

    return (
      <AccountFixtures>
        <TooltipProvider>
          <ConversationPresentationContext value={true}>
            <div
              data-testid="draft-mobile-kbd-shell"
              className="alook-tn flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground"
            >
              <WorkDraftThreadView
                routeCommitted
                onMobileBack={fn()}
                onCreatedThread={fn()}
              />
            </div>
          </ConversationPresentationContext>
        </TooltipProvider>
      </AccountFixtures>
    )
  },
}
