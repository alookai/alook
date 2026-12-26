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
import {
  BotVisibilityPanel,
  type BotVisibilityServerItem,
} from "@/components/community/bots/bot-visibility-panel"
import { PrivacyPageShell } from "@/components/community/bots/me-privacy-route"
import type { PrivacyTab } from "@/lib/community/navigation/community-route"
import technostalgia from "@/components/brand/technostalgia-community"

const SAMPLE_EMAIL = ["alex", "example.com"].join("@")
const BLOCKED_DRAFT =
  `Invoice ready — email ${SAMPLE_EMAIL} or call 415-555-0199. `
  + "Staging token: DEMO_API_TOKEN_PLACEHOLDER_0000."
const ALLOWED_DRAFT = "Deploy finished cleanly. Release notes are ready for tomorrow’s standup."
const DEMO_BOTS = [
  { id: "bot-evan", name: "Evan You", image: "avatar:beam:demo-evan" },
  { id: "bot-alli", name: "Alli", image: "avatar:beam:demo-alli" },
  { id: "bot-claudette", name: "Claudette", image: "avatar:beam:demo-claudette" },
]
const DEMO_SERVERS: BotVisibilityServerItem[] = [
  {
    id: "srv-alook",
    name: "Alook Studio",
    initial: "A",
    official: true,
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    memberOwnedBotIds: ["bot-alli", "bot-evan", "bot-claudette"],
    botPreferences: [
      { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
      { botId: "bot-evan", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
      { botId: "bot-claudette", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
    ],
  },
  {
    id: "srv-memobase",
    name: "Memobase",
    initial: "M",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    memberOwnedBotIds: ["bot-alli", "bot-evan"],
    botPreferences: [
      { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
      { botId: "bot-evan", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
    ],
  },
  {
    id: "srv-design",
    name: "Design Craft",
    initial: "D",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    memberOwnedBotIds: ["bot-alli"],
    botPreferences: [
      { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
    ],
  },
  {
    id: "srv-founders",
    name: "Founders Circle",
    initial: "F",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    memberOwnedBotIds: [],
    botPreferences: [],
  },
  {
    id: "srv-ops",
    name: "Release Ops",
    initial: "R",
    hideMyBots: false,
    allowBotInPrivateWithoutOwner: false,
    memberOwnedBotIds: ["bot-claudette"],
    botPreferences: [
      { botId: "bot-claudette", hideMyBots: false, allowBotInPrivateWithoutOwner: false },
    ],
  },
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

function matchesDemoPlugin(id: string, text: string): boolean {
  switch (id) {
    case "builtin.secrets":
      return /(?:token|secret|password|api[_-]?key)\s*[:=]\s*[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}/i.test(text)
    case "builtin.emails":
      return /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/.test(text)
    case "builtin.phones":
      return /(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}/.test(text)
    case "builtin.bank-cards":
      return /(?:\d[ -]?){13,19}/.test(text)
    default:
      return false
  }
}

function evaluateDemoDraft(text: string, plugins: readonly PiiPlugin[]) {
  return plugins
    .filter((plugin) => plugin.enabled && matchesDemoPlugin(plugin.id, text))
    .map(({ id, name }) => ({ id, name }))
}

const BLOCKED_MATCHES = evaluateDemoDraft(BLOCKED_DRAFT, DEMO_PLUGINS)
const PLAYGROUND_STATES = [
  { label: "1 · Blocked locally", value: BLOCKED_DRAFT, result: BLOCKED_DRAFT, triggeredFilters: BLOCKED_MATCHES },
  { label: "2 · Allowed", value: ALLOWED_DRAFT, result: ALLOWED_DRAFT, triggeredFilters: [] },
  { label: "3 · Empty / Idle", value: "" },
  {
    label: "4 · Error",
    value: BLOCKED_DRAFT,
    error: "Filter “Custom rule” must return true or false. Disable or update it and try again.",
  },
] as const

function DemoLocalFiltersContent({
  embedded = false,
  initialPlugins = DEMO_PLUGINS,
  initialValue = BLOCKED_DRAFT,
  initialResult = BLOCKED_DRAFT,
  initialTriggered = BLOCKED_MATCHES,
}: {
  embedded?: boolean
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
  const selected = DEMO_BOTS.find((bot) => bot.id === selectedId) ?? DEMO_BOTS[0]!

  const clearVerdict = () => {
    setResult(undefined)
    setTriggered(undefined)
  }

  return (
    <BotPiiPanel embedded={embedded} bots={DEMO_BOTS} selectedId={selectedId} onSelect={setSelectedId}>
      <BotPiiWorkspace
        action={(
          <Button type="button" className="max-w-full gap-2 whitespace-normal px-4" onClick={fn()}>
            <Plus aria-hidden="true" className="size-4" />
            Add filter with bot
          </Button>
        )}
        reload={(
          <Button type="button" variant="outline" className="gap-2" onClick={fn()}>
            <RefreshCw aria-hidden="true" className="size-4" />
            Reload filters
          </Button>
        )}
        playground={(
          <BotPiiPlayground
            value={value}
            onValueChange={(next) => {
              setValue(next)
              clearVerdict()
            }}
            result={result}
            triggeredFilters={triggered}
            enabledFilterCount={plugins.filter((p) => p.enabled).length}
            pending={false}
            onRun={() => {
              setResult(value)
              setTriggered(evaluateDemoDraft(value, plugins))
            }}
          />
        )}
      >
        <BotPiiList
          botName={selected.name}
          plugins={plugins}
          pending={false}
          onStartPreset={fn()}
          onSetEnabled={(id, enabled) => {
            setPlugins((prev) => prev.map((item) => (item.id === id ? { ...item, enabled } : item)))
            clearVerdict()
          }}
          onDelete={async (id) => {
            setPlugins((prev) => prev.filter((item) => item.id !== id))
            clearVerdict()
            return true
          }}
        />
      </BotPiiWorkspace>
    </BotPiiPanel>
  )
}

function PrivacyPanelShowcase({
  mode = "light",
  mobile = false,
  initialPlugins = DEMO_PLUGINS,
  initialValue = BLOCKED_DRAFT,
  initialResult = BLOCKED_DRAFT,
  initialTriggered = BLOCKED_MATCHES,
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialPlugins?: PiiPlugin[]
  initialValue?: string
  initialResult?: string
  initialTriggered?: { id: string; name: string }[]
}) {
  return (
    <div
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex h-screen w-full flex-col bg-background text-foreground`}
    >
      {mobile ? <HomeMobileHeader title="Privacy" onBack={fn()} /> : null}
      <DemoLocalFiltersContent
        initialPlugins={initialPlugins}
        initialValue={initialValue}
        initialResult={initialResult}
        initialTriggered={initialTriggered}
      />
    </div>
  )
}

function BotVisibilityShowcase({
  mode = "light",
  mobile = false,
  initialTab = "visibility",
  initialServerId = "srv-alook",
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialTab?: PrivacyTab
  initialServerId?: string
}) {
  const [tab, setTab] = useState<PrivacyTab>(initialTab)
  const [serverId, setServerId] = useState<string>(initialServerId)
  const [servers, setServers] = useState<BotVisibilityServerItem[]>(DEMO_SERVERS)

  return (
    <div
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex h-screen w-full flex-col bg-background text-foreground`}
    >
      <PrivacyPageShell
        activeTab={tab}
        onTabChange={setTab}
        onBack={fn()}
        showMobileHeader={mobile}
        filtersContent={<DemoLocalFiltersContent embedded />}
        visibilityContent={(
          <BotVisibilityPanel
            servers={servers}
            bots={DEMO_BOTS}
            selectedServerId={serverId}
            onSelectServer={setServerId}
            onToggleHideMyBots={(id, checked) => {
              setServers((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        hideMyBots: checked,
                        botPreferences: item.botPreferences?.map((bp) => ({
                          ...bp,
                          hideMyBots: checked,
                        })),
                      }
                    : item,
                ),
              )
            }}
            onToggleAllowWithoutOwner={(id, checked) => {
              setServers((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        allowBotInPrivateWithoutOwner: checked,
                        botPreferences: item.botPreferences?.map((bp) => ({
                          ...bp,
                          allowBotInPrivateWithoutOwner: checked,
                        })),
                      }
                    : item,
                ),
              )
            }}
            onToggleBotHide={(id, botId, checked) => {
              setServers((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        botPreferences: item.botPreferences?.map((bp) =>
                          bp.botId === botId ? { ...bp, hideMyBots: checked } : bp,
                        ),
                      }
                    : item,
                ),
              )
            }}
            onToggleBotAllowWithoutOwner={(id, botId, checked) => {
              setServers((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        botPreferences: item.botPreferences?.map((bp) =>
                          bp.botId === botId
                            ? { ...bp, allowBotInPrivateWithoutOwner: checked }
                            : bp,
                        ),
                      }
                    : item,
                ),
              )
            }}
          />
        )}
      />
    </div>
  )
}

function PlaygroundStatesColumn({ mode }: { mode: "light" | "dark" }) {
  return (
    <section
      data-alook="app-shell"
      data-tn-mode={mode}
      className={[
        technostalgia.theme,
        mode === "dark" ? "dark" : "",
        "flex min-w-0 flex-col gap-6 rounded-2xl border border-border bg-background p-6 text-foreground",
      ].join(" ")}
    >
      <header className="flex items-center justify-between gap-2 border-b border-border/70 pb-3">
        <h2 className="text-sm font-medium">{mode === "light" ? "Light mode" : "Dark mode"}</h2>
        <span className="font-mono text-xs text-muted-foreground">BotPiiPlayground</span>
      </header>
      {PLAYGROUND_STATES.map(({ label, ...state }) => (
        <div key={label} className="flex flex-col gap-2">
          <span className="font-mono text-xs text-muted-foreground">{label}</span>
          <BotPiiPlayground {...state} onValueChange={fn()} enabledFilterCount={3} pending={false} onRun={fn()} />
        </div>
      ))}
    </section>
  )
}

const meta = {
  title: "Web/Business/Bot Privacy",
  parameters: { layout: "fullscreen", isolatedThemeSurface: true },
} satisfies Meta
export default meta
type Story = StoryObj<typeof meta>

export const DesktopLightBlocked: Story = { render: () => <PrivacyPanelShowcase mode="light" /> }
export const DesktopDarkBlocked: Story = { render: () => <PrivacyPanelShowcase mode="dark" /> }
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
export const MobileLightBlocked: Story = { render: () => <PrivacyPanelShowcase mode="light" mobile /> }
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
export const BotVisibilityServerLight: Story = {
  render: () => <BotVisibilityShowcase mode="light" initialTab="visibility" initialServerId="srv-alook" />,
}
export const BotVisibilityServerDark: Story = {
  render: () => <BotVisibilityShowcase mode="dark" initialTab="visibility" initialServerId="srv-alook" />,
}
export const BotVisibilityServerMobile390: Story = {
  render: () => <BotVisibilityShowcase mode="light" mobile initialTab="visibility" initialServerId="srv-alook" />,
}
