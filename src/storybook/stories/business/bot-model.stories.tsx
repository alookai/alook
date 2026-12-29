import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { expect, fn, within } from "storybook/test"
import type { BotContextUsage } from "@alook/shared"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import { MachineQuotaSummary } from "@/components/community/bots/bot-quota-summary"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import { ModelField } from "@/components/community/bots/model-field"
import { HOME_TAB_COLUMN_CLASS } from "@/components/community/home-tab-layout"
import { ChevronDown, Monitor, MoreVertical, RotateCcw } from "@/components/icons/lucide"
import type { MachineBackendQuota } from "@/hooks/community/use-machines"
import { Button } from "@/components/ui/button"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import { cn } from "@/lib/utils"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"

const meta = {
  title: "Web/Business/Bot model",
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

type Example = {
  label: string
  selected: string | null
  actual?: string
  runtime?: string
  pending?: boolean
  offline?: boolean
  awake?: boolean
  effort?: "high"
}

const examples: Example[] = [
  { label: "Unedited", selected: "gpt-5.4" },
  { label: "Default", selected: null },
  { label: "Named choice pending", selected: "gpt-5.5", pending: true, awake: true },
  { label: "Default pending", selected: null, pending: true },
  { label: "Named choice confirmed", selected: "gpt-5.5", actual: "gpt-5.5" },
  { label: "Default confirmed", selected: null, actual: "gpt-5.4" },
  { label: "Different models", selected: "gpt-5.5", actual: "gpt-5.4" },
  { label: "Different models with Awake", selected: "gpt-5.5", actual: "gpt-5.4", awake: true },
  { label: "Long model names", runtime: "agy", selected: "claude-opus-5.5-high", actual: "gemini-4-neon-high", awake: true },
  { label: "Effort only", selected: "gpt-5.5", actual: "gpt-5.5", effort: "high", awake: true },
  { label: "Offline", selected: "gpt-5.4", actual: "gpt-5.4", offline: true },
  { label: "Went offline after save", selected: "gpt-5.5", pending: true, offline: true },
  { label: "Back online", selected: "gpt-5.5", actual: "gpt-5.5", awake: true },
]

const awakeSince = new Date(Date.now() - 17 * 60 * 60 * 1000).toISOString()
const chat = fn()
const actions = fn()
const bringOnline = fn()

function ModelCards({ states }: { states: Example[] }) {
  return (
    <div className="bg-background p-6">
      <div className={cn(HOME_TAB_COLUMN_CLASS, "flex flex-col gap-5 p-1")}>
        {states.map(({ label, selected, actual, runtime = "codex-cli", pending, offline, awake, effort }) => (
          <section key={label} className="flex flex-col gap-2">
            <h2 className="text-xs font-medium text-muted-foreground">{label}</h2>
            <BotCardView
              bot={{
                id: "demo-nora", name: "Nora", image: null, machineId: "demo-machine", runtime,
                runtimeConfigRevision: effort ? 2 : actual || pending ? 1 : 0, reasoningEffort: effort ?? null,
                modelName: selected, modelPending: pending, lastRefreshContextAt: awake ? awakeSince : null,
                modelObservation: actual ? {
                  agentId: "demo-nora", machineId: "demo-machine", backendId: runtime, runtimeConfigRevision: 1,
                  validThroughRevision: effort ? 2 : undefined, sessionInstanceId: "demo-session",
                  model: actual, source: "response", observedAt: "2026-12-01T12:00:00.000Z",
                } : undefined,
              }}
              online={!offline}
              statusKnown
              onClick={chat}
              statusAction={
                offline && (
                  <Button
                    size="sm"
                    className="h-6 shrink-0 px-2 text-xs"
                    onClick={bringOnline}
                  >
                    Bring online
                  </Button>
                )
              }
              actions={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Bot actions"
                  className="size-8 text-muted-foreground"
                  onClick={actions}
                >
                  <MoreVertical className="size-4" />
                </Button>
              }
            />
          </section>
        ))}
      </div>
    </div>
  )
}

function OpenCodeCreateBotPreview() {
  const registry = useOptionalCommunityDbRegistry()
  const [seeded] = useState(() => {
    const fresh = { updatedAt: Date.now() + 365 * 864e5 }
    registry?.queryClient.setQueryData(communityKeys.machines(), {
      machines: [
        {
          id: "m-opencode",
          displayName: "Gus's MacBook",
          hostname: "gus-mbp",
          platform: "darwin",
          arch: "arm64",
          osRelease: "24.0.0",
          daemonVersion: "0.1.125",
          status: "online",
          lastSeenAt: "2026-12-27T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-27T00:00:00.000Z",
          availableRuntimes: [
            {
              id: "opencode",
              version: "1.4.0",
              status: "healthy",
              reasoning: {
                catalogOrigin: "native_report",
                updateMode: "live_next_turn",
                defaultModelId: "anthropic/claude-sonnet-4-5",
                models: [
                  { id: "anthropic/claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", supportedReasoningEfforts: [] },
                  { id: "openai/gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] },
                ],
              },
            },
          ],
        },
      ],
      complete: true,
      observed: true,
      source: "network",
    }, fresh)
    return true
  })
  return seeded ? (
    <div className="min-h-screen bg-background">
      <CreateBotSheet open onOpenChange={fn()} avatarSeed="opencode-preview" />
    </div>
  ) : null
}

export const AllStates: Story = { render: () => <ModelCards states={examples} /> }
export const Mismatches: Story = {
  render: () => <ModelCards states={examples.filter(item => item.actual && item.selected && item.actual !== item.selected)} />,
}
export const OpenCodeCreateBot: Story = {
  parameters: {
    msw: {
      handlers: [
        http.post("*/api/community/machines/:id/discover-models", () =>
          communityJson({
            runtime: {
              id: "opencode",
              status: "healthy",
              reasoning: {
                catalogOrigin: "native_report",
                updateMode: "live_next_turn",
                defaultModelId: "anthropic/claude-sonnet-4-5",
                models: [
                  { id: "anthropic/claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", supportedReasoningEfforts: [] },
                  { id: "openai/gpt-5", displayName: "GPT-5", supportedReasoningEfforts: [] },
                ],
              },
            },
          }),
        ),
      ],
    },
  },
  render: () => (
    <AccountFixtures>
      <OpenCodeCreateBotPreview />
    </AccountFixtures>
  ),
}

function CatalogStrictLiveMenuPreview() {
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null)
  const [value, setValue] = useState<string | null>("grok-4.6[effort=high,fast=true]")
  return (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-5">
        <p className="text-xs font-medium text-muted-foreground">
          Grok (live catalog — Custom… hidden)
        </p>
        <ModelField
          runtime={{
            id: "grok",
            reasoning: {
              catalogOrigin: "native_report",
              updateMode: "live_next_turn",
              defaultModelId: "grok-4.6[effort=high,fast=true]",
              models: [
                { id: "grok-4.6[effort=high,fast=true]", displayName: "Grok 4.6 (High, Fast)", supportedReasoningEfforts: [] },
                { id: "grok-4.6[effort=max,fast=true]", displayName: "Grok 4.6 (Max, Fast)", supportedReasoningEfforts: [] },
                { id: "grok-code-fast-1", displayName: "Grok Code Fast 1", supportedReasoningEfforts: [] },
              ],
            },
          }}
          value={value}
          onChange={setValue}
          menu={{ open: true, container: menuHost }}
        />
        <div ref={setMenuHost} className="relative min-h-72" />
      </div>
    </div>
  )
}

function CatalogStrictLegacyValuePreview() {
  const [value, setValue] = useState<string | null>("gemini-2.5-pro-preview")
  return (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-5">
        <p className="text-xs font-medium text-muted-foreground">
          Antigravity (legacy out-of-catalog model preserved)
        </p>
        <ModelField
          runtime={{
            id: "agy",
            reasoning: {
              catalogOrigin: "native_report",
              updateMode: "live_next_turn",
              defaultModelId: "gemini-4-neon-high",
              models: [
                { id: "gemini-4-neon-high", displayName: "Gemini 4 Neon (High)", supportedReasoningEfforts: [] },
                { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", supportedReasoningEfforts: [] },
              ],
            },
          }}
          value={value}
          onChange={setValue}
        />
      </div>
    </div>
  )
}

function ModelValidationErrorsPreview() {
  const [claudeValue, setClaudeValue] = useState<string | null>("--bad model;id")
  const [piValue, setPiValue] = useState<string | null>("claude-sonnet-4-5")
  return (
    <div className="min-h-screen bg-background p-6">
      <div className="mx-auto flex max-w-md flex-col gap-6 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium text-muted-foreground">
            Claude Code (universal safe-character error)
          </p>
          <ModelField
            runtime={{
              id: "claude",
              reasoning: {
                catalogOrigin: "adapter_suggestions",
                updateMode: "live_next_turn",
                models: [
                  { id: "opus", supportedReasoningEfforts: [] },
                  { id: "sonnet", supportedReasoningEfforts: [] },
                  { id: "haiku", supportedReasoningEfforts: [] },
                ],
              },
            }}
            value={claudeValue}
            onChange={setClaudeValue}
          />
        </div>
        <div className="flex flex-col gap-2">
          <p className="text-xs font-medium text-muted-foreground">
            Pi (provider/model format error)
          </p>
          <ModelField
            runtime={{
              id: "pi",
              reasoning: {
                catalogOrigin: "native_report",
                updateMode: "live_next_turn",
                models: [
                  { id: "anthropic/claude-sonnet-4-5", supportedReasoningEfforts: [] },
                  { id: "openai/gpt-5", supportedReasoningEfforts: [] },
                ],
              },
            }}
            value={piValue}
            onChange={setPiValue}
          />
        </div>
      </div>
    </div>
  )
}

export const CatalogStrictLiveMenu: Story = {
  render: () => <CatalogStrictLiveMenuPreview />,
}

export const CatalogStrictLegacyValue: Story = {
  render: () => <CatalogStrictLegacyValuePreview />,
}

export const ValidationErrors: Story = {
  render: () => <ModelValidationErrorsPreview />,
}

const contextLengthQuotaEntries: MachineBackendQuota[] = [
  {
    scope: { kind: "machine_backend", machineId: "demo-mbp", agentBackendId: "codex-cli" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: {
      status: "available",
      observedAt: "2026-12-27T09:58:00.000Z",
      planName: "Pro",
      limits: [
        {
          bucket: {
            limitId: "primary",
            product: { kind: "reported", id: "codex", displayName: "Codex" },
            model: { kind: "not_applicable" },
            window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour limit" },
          },
          usedPercent: 22,
          resetsAt: "2026-12-27T14:00:00.000Z",
        },
      ],
    },
  },
  {
    scope: { kind: "machine_backend", machineId: "demo-mbp", agentBackendId: "claude" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: {
      status: "available",
      observedAt: "2026-12-27T09:58:00.000Z",
      planName: "Max",
      limits: [
        {
          bucket: {
            limitId: "primary",
            product: { kind: "reported", id: "claude", displayName: "Claude" },
            model: { kind: "not_applicable" },
            window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour limit" },
          },
          usedPercent: 34,
          resetsAt: "2026-12-27T15:00:00.000Z",
        },
      ],
    },
  },
]

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()

type ContextBotExample = {
  id: string
  name: string
  runtime: string
  selected: string | null
  actual?: string
  awakeHours?: number
  offline?: boolean
  contextUsage?: BotContextUsage | null
}

const contextLengthExamples: ContextBotExample[] = [
  {
    id: "ctx-nora",
    name: "Nora",
    runtime: "codex-cli",
    selected: "gpt-5.4",
    actual: "gpt-5.4",
    awakeHours: 3,
    contextUsage: { used: 42_500, limit: 272_000 },
  },
  {
    id: "ctx-evan",
    name: "Evan You",
    runtime: "agy",
    selected: "gemini-4-neon",
    actual: "gemini-4-neon",
    awakeHours: 17,
    contextUsage: { used: 128_420, limit: 272_000 },
  },
  {
    id: "ctx-elwira",
    name: "Elwira",
    runtime: "claude",
    selected: "claude-opus-4-6",
    actual: "claude-opus-4-6",
    awakeHours: 48,
    contextUsage: { used: 162_100, limit: 200_000 },
  },
  {
    id: "ctx-maia",
    name: "Maia",
    runtime: "claude",
    selected: "claude-sonnet-4-6",
    actual: "claude-sonnet-4-6",
    awakeHours: 120,
    contextUsage: { used: 192_300, limit: 200_000 },
  },
  {
    id: "ctx-austina",
    name: "Austina",
    runtime: "cursor",
    selected: "claude-sonnet-4-6",
    actual: "claude-sonnet-4-6",
    awakeHours: 6,
    contextUsage: { used: 64_200, limit: null },
  },
  {
    id: "ctx-alli",
    name: "Alli",
    runtime: "agy",
    selected: "claude-opus-5.5-high",
    actual: "gemini-4-neon-high",
    awakeHours: 17,
    contextUsage: { used: 128_420, limit: 272_000 },
  },
  {
    id: "ctx-cecilia",
    name: "Cecilia",
    runtime: "codex-cli",
    selected: "gpt-5.4",
    actual: "gpt-5.4",
    offline: true,
    contextUsage: null,
  },
]

function ContextLengthPreview() {
  return (
    <div className="min-h-screen bg-background p-4 sm:p-6">
      <div className={cn(HOME_TAB_COLUMN_CLASS, "flex flex-col gap-3 rounded-lg p-1")}>
        <div className="flex flex-col gap-1 px-1">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={cn(
                "flex min-w-0 items-center gap-2 rounded-md text-left",
                "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              )}
              aria-expanded
            >
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
              <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-xs font-medium text-muted-foreground">
                Gus&apos;s MacBook Pro
              </span>
              <span className="inline-block size-1.5 shrink-0 rounded-full bg-status-online" />
            </button>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={actions}
            >
              <RotateCcw className="size-3.5" />
              Restart all
            </Button>
          </div>
          <div className="pl-5">
            <MachineQuotaSummary machineId="demo-mbp" entries={contextLengthQuotaEntries} />
          </div>
        </div>
        <div data-bot-machine-cards="" className="flex flex-col gap-3">
          {contextLengthExamples.map(({ id, name, runtime, selected, actual, awakeHours, offline, contextUsage }) => (
            <BotCardView
              key={id}
              bot={{
                id,
                name,
                image: null,
                machineId: "demo-mbp",
                runtime,
                runtimeConfigRevision: actual ? 1 : 0,
                modelName: selected,
                lastRefreshContextAt: awakeHours ? hoursAgo(awakeHours) : null,
                modelObservation: actual ? {
                  agentId: id,
                  machineId: "demo-mbp",
                  backendId: runtime,
                  runtimeConfigRevision: 1,
                  sessionInstanceId: `session-${id}`,
                  model: actual,
                  source: "response",
                  observedAt: "2026-12-27T09:58:00.000Z",
                } : undefined,
              }}
              online={!offline}
              statusKnown
              contextUsage={contextUsage}
              onClick={chat}
              statusAction={
                offline && (
                  <Button
                    size="sm"
                    className="h-6 shrink-0 px-2 text-xs"
                    onClick={bringOnline}
                  >
                    Bring online
                  </Button>
                )
              }
              actions={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="Bot actions"
                  className="size-8 text-muted-foreground"
                  onClick={actions}
                >
                  <MoreVertical className="size-4" />
                </Button>
              }
            />
          ))}
        </div>
      </div>
    </div>
  )
}

export const ContextLength: Story = {
  render: () => <ContextLengthPreview />,
}

export const ContextLengthDark: Story = {
  globals: { theme: "dark" },
  render: () => <ContextLengthPreview />,
  play: async ({ canvasElement }) => {
    const root = canvasElement.closest("[data-tn-mode]") ?? document.documentElement
    await expect(root.getAttribute("data-tn-mode")).toBe("dark")
    const canvas = within(canvasElement)
    await expect(canvas.getAllByRole("progressbar", { name: "Current chat memory used" })).toHaveLength(5)
    await expect(canvas.getByText("64.2K")).toBeInTheDocument()
  },
}
