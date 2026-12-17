import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type { PiiPlugin } from "@alook/shared"
import { Plus, RefreshCw } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { HomeMobileHeader } from "@/components/community/home-mobile-header"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { BotPiiPanel, BotPiiWorkspace } from "@/components/community/bots/bot-pii-panel"
import { BotPiiPlayground } from "@/components/community/bots/bot-pii-playground"
import technostalgia from "@/components/brand/technostalgia-community"

const SAMPLE_EMAIL = ["alex", "example.com"].join("@")
const BLOCKED_DRAFT = `Invoice ready — email ${SAMPLE_EMAIL} or call 555-019-2834. Staging token: DEMO_API_TOKEN_PLACEHOLDER_0000.`
const BLOCKED_FILTERED = "Invoice ready — email [REDACTED_EMAIL] or call [REDACTED_PHONE]. Staging token: [REDACTED_SECRET]."
const ALLOWED_DRAFT = "Deploy finished cleanly. Release notes are ready for tomorrow’s standup."

const DEMO_BOTS = [
  { id: "bot-evan", name: "Evan You", image: "avatar:beam:demo-evan" },
  { id: "bot-alli", name: "Alli", image: "avatar:beam:demo-alli" },
]

const DEMO_PLUGINS: PiiPlugin[] = [
  {
    id: "builtin.secrets",
    name: "Keys",
    description: "Blocks API keys, access tokens, and passwords before they leave your computer.",
    enabled: true,
  },
  {
    id: "builtin.emails",
    name: "Email addresses",
    description: "Blocks personal and work email addresses.",
    enabled: true,
  },
  {
    id: "builtin.phones",
    name: "Phone numbers",
    description: "Blocks phone numbers across common local and international formats.",
    enabled: true,
  },
  {
    id: "builtin.bank-cards",
    name: "Bank cards",
    description: "Blocks payment card numbers.",
    enabled: false,
  },
]

const BLOCKED_MATCHES = [
  { id: "builtin.emails", name: "Email addresses" },
  { id: "builtin.phones", name: "Phone numbers" },
  { id: "builtin.secrets", name: "Keys" },
]

function PrivacyPanelShowcase({
  mode = "light",
  mobile = false,
  initialPlugins = DEMO_PLUGINS,
  initialValue = BLOCKED_DRAFT,
  initialResult = BLOCKED_FILTERED,
  initialTriggered = BLOCKED_MATCHES,
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialPlugins?: PiiPlugin[]
  initialValue?: string
  initialResult?: string
  initialTriggered?: { id: string; name: string }[]
}) {
  const [selectedId, setSelectedId] = useState(DEMO_BOTS[0]!.id)
  const [plugins, setPlugins] = useState(initialPlugins)
  const [value, setValue] = useState(initialValue)
  const [result, setResult] = useState<string | undefined>(initialResult)
  const [triggered, setTriggered] = useState<{ id: string; name: string }[] | undefined>(initialTriggered)
  const selected = DEMO_BOTS.find(bot => bot.id === selectedId) ?? DEMO_BOTS[0]!
  const enabledCount = plugins.filter(plugin => plugin.enabled).length

  const runPreview = () => {
    const hits: { id: string; name: string }[] = []
    let output = value
    if (plugins.some(p => p.id === "builtin.emails" && p.enabled) && value.includes("@")) {
      output = output.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
      hits.push({ id: "builtin.emails", name: "Email addresses" })
    }
    if (plugins.some(p => p.id === "builtin.phones" && p.enabled) && /\d{3}-\d{3}-\d{4}/.test(value)) {
      output = output.replace(/\d{3}-\d{3}-\d{4}/g, "[REDACTED_PHONE]")
      hits.push({ id: "builtin.phones", name: "Phone numbers" })
    }
    if (plugins.some(p => p.id === "builtin.secrets" && p.enabled) && /DEMO_API_TOKEN_PLACEHOLDER_0000/.test(value)) {
      output = output.replace(/DEMO_API_TOKEN_PLACEHOLDER_0000/g, "[REDACTED_SECRET]")
      hits.push({ id: "builtin.secrets", name: "Keys" })
    }
    setResult(output)
    setTriggered(hits)
  }

  return (
    <div
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex min-h-screen w-full flex-col bg-background text-foreground`}
    >
      {mobile ? <HomeMobileHeader title="Privacy" onBack={fn()} /> : null}
      <BotPiiPanel bots={DEMO_BOTS} selectedId={selectedId} onSelect={setSelectedId}>
        <BotPiiWorkspace
          action={
            <Button type="button" className="max-w-full gap-2 whitespace-normal px-4" onClick={fn()}>
              <Plus aria-hidden="true" className="size-4" />
              Add filter with bot
            </Button>
          }
          reload={
            <Button type="button" variant="outline" className="gap-2" onClick={fn()}>
              <RefreshCw aria-hidden="true" className="size-4" />
              Reload filters
            </Button>
          }
          playground={
            <BotPiiPlayground
              value={value}
              onValueChange={next => {
                setValue(next)
                setResult(undefined)
                setTriggered(undefined)
              }}
              result={result}
              triggeredFilters={triggered}
              enabledFilterCount={enabledCount}
              pending={false}
              onRun={runPreview}
            />
          }
        >
          <BotPiiList
            botName={selected.name}
            plugins={plugins}
            pending={false}
            onStartPreset={fn()}
            onSetEnabled={(id, enabled) => {
              setPlugins(prev => prev.map(item => (item.id === id ? { ...item, enabled } : item)))
            }}
            onDelete={async id => {
              setPlugins(prev => prev.filter(item => item.id !== id))
              return true
            }}
          />
        </BotPiiWorkspace>
      </BotPiiPanel>
    </div>
  )
}

function PlaygroundStatesColumn({ mode }: { mode: "light" | "dark" }) {
  return (
    <section
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex min-w-0 flex-col gap-6 rounded-2xl border border-border bg-background p-6 text-foreground`}
    >
      <header className="flex items-center justify-between gap-2 border-b border-border/70 pb-3">
        <h2 className="text-sm font-medium">{mode === "light" ? "Light mode" : "Dark mode"}</h2>
        <span className="font-mono text-xs text-muted-foreground">BotPiiPlayground</span>
      </header>

      <div className="flex flex-col gap-2">
        <span className="font-mono text-xs text-muted-foreground">1 · Blocked locally</span>
        <BotPiiPlayground
          value={BLOCKED_DRAFT}
          onValueChange={fn()}
          result={BLOCKED_FILTERED}
          triggeredFilters={BLOCKED_MATCHES}
          enabledFilterCount={3}
          pending={false}
          onRun={fn()}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="font-mono text-xs text-muted-foreground">2 · Allowed</span>
        <BotPiiPlayground
          value={ALLOWED_DRAFT}
          onValueChange={fn()}
          result={ALLOWED_DRAFT}
          triggeredFilters={[]}
          enabledFilterCount={3}
          pending={false}
          onRun={fn()}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="font-mono text-xs text-muted-foreground">3 · Empty / Idle</span>
        <BotPiiPlayground
          value=""
          onValueChange={fn()}
          enabledFilterCount={3}
          pending={false}
          onRun={fn()}
        />
      </div>
    </section>
  )
}

const meta = {
  title: "Web/Business/Bot Privacy",
  parameters: {
    layout: "fullscreen",
    isolatedThemeSurface: true,
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DesktopLightBlocked: Story = {
  render: () => <PrivacyPanelShowcase mode="light" />,
}

export const DesktopDarkBlocked: Story = {
  render: () => <PrivacyPanelShowcase mode="dark" />,
}

export const PlaygroundStatesComparison: Story = {
  render: () => (
    <div className="min-h-screen w-full bg-neutral-100 p-6 dark:bg-neutral-950">
      <div className="mx-auto grid max-w-6xl grid-cols-1 gap-6 lg:grid-cols-2">
        <PlaygroundStatesColumn mode="light" />
        <PlaygroundStatesColumn mode="dark" />
      </div>
    </div>
  ),
}

export const MobileLightBlocked: Story = {
  render: () => <PrivacyPanelShowcase mode="light" mobile />,
}

export const StarterPresetsEmpty: Story = {
  render: () => (
    <PrivacyPanelShowcase
      mode="light"
      initialPlugins={[]}
      initialValue=""
      initialResult={undefined}
      initialTriggered={undefined}
    />
  ),
}
