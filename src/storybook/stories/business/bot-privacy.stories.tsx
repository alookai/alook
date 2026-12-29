import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type { LocalTriggerSummary, PiiPlugin } from "@alook/shared"
import { EyeOff, Plus, RefreshCw, Shield } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { HomeMobileHeader } from "@/components/community/home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "@/components/community/home-tab-layout"
import { BotLocalTriggersList } from "@/components/community/bots/bot-local-triggers-list"
import {
  BotLocalTriggersPanel,
  BotLocalTriggersWorkspace,
} from "@/components/community/bots/bot-local-triggers-panel"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { BotPiiPanel, BotPiiWorkspace } from "@/components/community/bots/bot-pii-panel"
import { BotPiiPlayground } from "@/components/community/bots/bot-pii-playground"
import { LocalMachineFetchingState } from "@/components/community/bots/bot-privacy-panel-shell"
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
    botAccessMode: "read_write",
    botPreferences: [
      { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_write" },
      { botId: "bot-evan", hideMyBots: false, allowBotInPrivateWithoutOwner: true, botAccessMode: "read_only" },
      { botId: "bot-claudette", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_write" },
    ],
  },
  {
    id: "srv-memobase",
    name: "Memobase",
    initial: "M",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
    botAccessMode: "read_only",
    botPreferences: [
      { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_only" },
      { botId: "bot-evan", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_only" },
    ],
  },
  {
    id: "srv-design",
    name: "Design Craft",
    initial: "D",
    hideMyBots: true,
    allowBotInPrivateWithoutOwner: false,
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
    botPreferences: [],
  },
  {
    id: "srv-ops",
    name: "Release Ops",
    initial: "R",
    hideMyBots: false,
    allowBotInPrivateWithoutOwner: false,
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
    error: "Filter “Custom rule” isn't working properly. Turn it off or edit it, then try again.",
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
  empty = false,
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialTab?: PrivacyTab
  initialServerId?: string
  empty?: boolean
}) {
  const [tab, setTab] = useState<PrivacyTab>(initialTab)
  const [serverId, setServerId] = useState<string>(initialServerId)
  const [servers, setServers] = useState<BotVisibilityServerItem[]>(empty ? [] : DEMO_SERVERS)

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
        triggersContent={<DemoLocalTriggersContent embedded />}
        visibilityContent={(
          <BotVisibilityPanel
            servers={servers}
            bots={DEMO_BOTS}
            selectedServerId={serverId}
            onSelectServer={setServerId}
            onToggle={(id, toggle) => {
              const { botId, key, checked } = toggle
              const nextMode = checked ? ("read_only" as const) : ("read_write" as const)
              setServers((prev) =>
                prev.map((item) => {
                  if (item.id !== id) return item
                  const botPreferences = item.botPreferences.map((bp) => {
                    if (botId && bp.botId !== botId) return bp
                    if (key === "hideMyBots" || key === "allowBotInPrivateWithoutOwner") {
                      return { ...bp, [key]: checked }
                    }
                    return { ...bp, botAccessMode: nextMode }
                  })
                  if (botId) return { ...item, botPreferences }
                  if (key === "hideMyBots" || key === "allowBotInPrivateWithoutOwner") {
                    return { ...item, [key]: checked, botPreferences }
                  }
                  return { ...item, botAccessMode: nextMode, botPreferences }
                }),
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
function makeDemoLocalTriggers(): LocalTriggerSummary[] {
  const now = Date.now()
  const ago = (mins: number) => new Date(now - mins * 60_000).toISOString()
  const inMins = (mins: number) => new Date(now + mins * 60_000).toISOString()
  const createdAt = ago(10_080)
  return [
    {
      id: "lt_build_watch",
      name: "Build output watcher",
      description: "Checks the local build log for failed compiles and wakes Evan with the first error.",
      intervalSec: 300,
      timeoutSec: 30,
      enabled: true,
      nextDueAt: inMins(3),
      createdAt,
      updatedAt: ago(2),
      running: true,
      inFlight: false,
      nextRunAt: inMins(3),
      lastRunAt: ago(2),
      lastFiredAt: ago(18),
      lastStatus: "fired",
      lastDurationMs: 420,
      lastError: null,
      lastSummary: null,
      runCount: 42,
      fireCount: 7,
      consecutiveFailures: 0,
      skippedOverlaps: 0,
    },
    {
      id: "lt_release_folder",
      name: "Release notes folder",
      description: "Watches /workspace/alook/releases for new markdown drafts ready to summarize.",
      intervalSec: 600,
      timeoutSec: 30,
      enabled: true,
      nextDueAt: null,
      createdAt,
      updatedAt: ago(10),
      running: true,
      inFlight: true,
      nextRunAt: null,
      lastRunAt: ago(10),
      lastFiredAt: ago(125),
      lastStatus: "silent",
      lastDurationMs: 180,
      lastError: null,
      lastSummary: null,
      runCount: 19,
      fireCount: 2,
      consecutiveFailures: 0,
      skippedOverlaps: 0,
    },
    {
      id: "lt_local_db",
      name: "Local database health",
      description: "Checks local Postgres queue backlog and alerts when jobs stall.",
      intervalSec: 900,
      timeoutSec: 30,
      enabled: false,
      nextDueAt: null,
      createdAt,
      updatedAt: ago(42),
      running: false,
      inFlight: false,
      nextRunAt: null,
      lastRunAt: ago(42),
      lastFiredAt: null,
      lastStatus: "paused_failures",
      lastDurationMs: 3000,
      lastError: "Could not reach localhost:5432 after 5 tries. Fix the connection, then turn it back on.",
      lastSummary: null,
      runCount: 14,
      fireCount: 0,
      consecutiveFailures: 5,
      skippedOverlaps: 0,
    },
    {
      id: "lt_nightly_backup",
      name: "Nightly backup check",
      description: "Verifies the local archive completed and stayed under 2 GB.",
      intervalSec: 86_400,
      timeoutSec: 60,
      enabled: false,
      nextDueAt: null,
      createdAt,
      updatedAt: ago(1440),
      running: false,
      inFlight: false,
      nextRunAt: null,
      lastRunAt: ago(1440),
      lastFiredAt: ago(2880),
      lastStatus: "silent",
      lastDurationMs: 610,
      lastError: null,
      lastSummary: null,
      runCount: 12,
      fireCount: 4,
      consecutiveFailures: 0,
      skippedOverlaps: 0,
    },
  ]
}

function DemoLocalTriggersContent({
  embedded = true,
  initialTriggers,
  offline = false,
  loading = false,
}: {
  embedded?: boolean
  initialTriggers?: LocalTriggerSummary[]
  offline?: boolean
  loading?: boolean
}) {
  const [selectedId, setSelectedId] = useState(DEMO_BOTS[0]!.id)
  const [triggers, setTriggers] = useState<LocalTriggerSummary[]>(
    () => initialTriggers ?? makeDemoLocalTriggers(),
  )
  const selected = DEMO_BOTS.find((bot) => bot.id === selectedId) ?? DEMO_BOTS[0]!
  const unavailable = offline
    ? "Machine is offline. Reconnect to view local triggers."
    : undefined

  return (
    <BotLocalTriggersPanel
      embedded={embedded}
      bots={DEMO_BOTS}
      selectedId={selectedId}
      onSelect={setSelectedId}
    >
      <BotLocalTriggersWorkspace
        action={(
          <Button type="button" className="max-w-full gap-2 whitespace-normal px-4" onClick={fn()}>
            <Plus aria-hidden="true" className="size-4" />
            Add trigger with bot
          </Button>
        )}
        reload={(
          <Button
            type="button"
            variant="outline"
            className="gap-2"
            disabled={offline || loading}
            aria-busy={loading}
            onClick={fn()}
          >
            <RefreshCw
              aria-hidden="true"
              className={loading ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"}
            />
            Reload
          </Button>
        )}
      >
        {loading ? (
          <LocalMachineFetchingState label="Loading local triggers" />
        ) : (
          <BotLocalTriggersList
            botName={selected.name}
            triggers={offline ? [] : triggers}
            pending={false}
            unavailable={unavailable}
            machineOffline={offline}
            reconnectAction={
              offline ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0 sm:min-h-8"
                  onClick={fn()}
                >
                  Reconnect machine
                </Button>
              ) : undefined
            }
            onStartPreset={fn()}
            onSetEnabled={(id, enabled) => {
              setTriggers((prev) =>
                prev.map((item) =>
                  item.id === id
                    ? {
                        ...item,
                        enabled,
                        running: enabled,
                        inFlight: false,
                        lastStatus: enabled && item.lastStatus === "paused_failures" ? "never" : item.lastStatus,
                        lastError: enabled ? null : item.lastError,
                      }
                    : item,
                ),
              )
            }}
            onRunNow={(id) => {
              setTriggers((prev) =>
                prev.map((item) => (item.id === id ? { ...item, inFlight: true } : item)),
              )
            }}
            onDelete={async (id) => {
              setTriggers((prev) => prev.filter((item) => item.id !== id))
              return true
            }}
          />
        )}
      </BotLocalTriggersWorkspace>
    </BotLocalTriggersPanel>
  )
}

function PrivacyBeforeTwoTabsShowcase({
  mode = "light",
  mobile = false,
}: {
  mode?: "light" | "dark"
  mobile?: boolean
}) {
  return (
    <div
      data-alook="app-shell"
      data-tn-mode={mode}
      className={`${technostalgia.theme} ${mode === "dark" ? "dark" : ""} flex h-screen w-full flex-col bg-background text-foreground`}
    >
      {mobile ? <HomeMobileHeader title="Privacy" onBack={fn()} /> : null}
      <ScrollArea
        className="@container flex min-h-0 flex-1 flex-col"
        viewportClassName="scroll-fade-y scroll-fade-4"
        contentClassName="flex min-h-full flex-col p-4 sm:p-8"
      >
        <section
          aria-labelledby="privacy-before-heading"
          data-slot="home-tab-column"
          className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}
        >
          <header className="max-sm:sr-only">
            <h1 id="privacy-before-heading" className="text-xl font-medium text-foreground">Privacy</h1>
          </header>
          <Tabs value="filters" className="flex flex-1 flex-col gap-6">
            <TabsList scrollable aria-label="Privacy sections" scrollClassName="shrink-0">
              <TabsTrigger value="filters" className="px-4">
                <Shield aria-hidden="true" className="size-4" />
                Local Filters
              </TabsTrigger>
              <TabsTrigger value="visibility" className="px-4">
                <EyeOff aria-hidden="true" className="size-4" />
                Bot Visibility
              </TabsTrigger>
            </TabsList>
            <TabsContent value="filters" className="flex flex-1 flex-col">
              <DemoLocalFiltersContent embedded />
            </TabsContent>
          </Tabs>
        </section>
      </ScrollArea>
    </div>
  )
}

function LocalTriggersPrivacyShowcase({
  mode = "light",
  mobile = false,
  initialTriggers,
  offline = false,
  loading = false,
}: {
  mode?: "light" | "dark"
  mobile?: boolean
  initialTriggers?: LocalTriggerSummary[]
  offline?: boolean
  loading?: boolean
}) {
  const [tab, setTab] = useState<PrivacyTab>("triggers")
  const [serverId, setServerId] = useState("srv-alook")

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
        triggersContent={(
          <DemoLocalTriggersContent
            embedded
            initialTriggers={initialTriggers}
            offline={offline}
            loading={loading}
          />
        )}
        visibilityContent={(
          <BotVisibilityPanel
            servers={DEMO_SERVERS}
            bots={DEMO_BOTS}
            selectedServerId={serverId}
            onSelectServer={setServerId}
            onToggle={fn()}
          />
        )}
      />
    </div>
  )
}

export const BotVisibilityEmptyLight: Story = {
  render: () => <BotVisibilityShowcase mode="light" initialTab="visibility" empty />,
}
export const PrivacyBeforeTwoTabsLight: Story = {
  render: () => <PrivacyBeforeTwoTabsShowcase mode="light" />,
}
export const LocalTriggersDesktopLight: Story = {
  render: () => <LocalTriggersPrivacyShowcase mode="light" />,
}
export const LocalTriggersDesktopDark: Story = {
  globals: { theme: "dark" },
  render: () => <LocalTriggersPrivacyShowcase mode="dark" />,
}
export const LocalTriggersMobileLight: Story = {
  render: () => <LocalTriggersPrivacyShowcase mode="light" mobile />,
}
export const LocalTriggersMobileDark: Story = {
  globals: { theme: "dark" },
  render: () => <LocalTriggersPrivacyShowcase mode="dark" mobile />,
}
export const LocalTriggersLoadingLight: Story = {
  render: () => <LocalTriggersPrivacyShowcase mode="light" loading />,
}
export const LocalTriggersEmptyLight: Story = {
  render: () => (
    <LocalTriggersPrivacyShowcase
      mode="light"
      initialTriggers={[]}
    />
  ),
}
export const LocalTriggersOfflineLight: Story = {
  render: () => <LocalTriggersPrivacyShowcase mode="light" offline />,
}
