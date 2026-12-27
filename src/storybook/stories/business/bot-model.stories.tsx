import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { fn } from "storybook/test"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import { ModelField } from "@/components/community/bots/model-field"
import { HOME_TAB_COLUMN_CLASS } from "@/components/community/home-tab-layout"
import { MoreVertical } from "@/components/icons/lucide"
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
              statusAction={offline && <Button size="sm" className="h-6 shrink-0 px-2 text-xs" onClick={bringOnline}>Bring online</Button>}
              actions={<Button variant="ghost" size="icon" aria-label="Bot actions" className="size-8 text-muted-foreground" onClick={actions}><MoreVertical className="size-4" /></Button>}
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
