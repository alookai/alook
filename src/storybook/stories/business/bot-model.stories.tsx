import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import { HOME_TAB_COLUMN_CLASS } from "@/components/community/home-tab-layout"
import { MoreVertical } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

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

export const AllStates: Story = { render: () => <ModelCards states={examples} /> }
export const Mismatches: Story = {
  render: () => <ModelCards states={examples.filter(item => item.actual && item.selected && item.actual !== item.selected)} />,
}
