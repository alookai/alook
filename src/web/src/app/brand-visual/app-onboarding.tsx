"use client"

import { useEffect, useState, type CSSProperties, type ReactNode } from "react"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { BillingSummary, MachineCapacitySummary } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { communityKeys } from "@/lib/query-keys"
import type { MachineSummary } from "@/lib/community/bots/machines"
import type { BillingController } from "@/hooks/community/use-billing"
import { DEMO_PROFILES } from "@/components/home/landing-interactive-shell-data"
import { ConnectTile } from "@/components/community/onboarding-tiles/connect-tile"
import { CreateTile } from "@/components/community/onboarding-tiles/create-tile"
import { MemoryTile } from "@/components/community/onboarding-tiles/memory-tile"
import { BotParallelWorkTile } from "@/components/community/onboarding-tiles/bot-parallel-work-tile"
import { BotRichOutputTile } from "@/components/community/onboarding-tiles/bot-rich-output-tile"
import { BotScheduleTriggerTile } from "@/components/community/onboarding-tiles/bot-schedule-trigger-tile"
import { BotPrivacyTile } from "@/components/community/onboarding-tiles/bot-privacy-tile"
import { MachineConnectTile } from "@/components/community/onboarding-tiles/machine-connect-tile"
import { MachinePrivacyTile } from "@/components/community/onboarding-tiles/machine-privacy-tile"
import { MachineBotsTile } from "@/components/community/onboarding-tiles/machine-bots-tile"
import { MachineCrossControlTile } from "@/components/community/onboarding-tiles/machine-cross-control-tile"
import { WorkbenchProjectTile } from "@/components/community/onboarding-tiles/workbench-project-tile"
import { WorkbenchAgentTile } from "@/components/community/onboarding-tiles/workbench-agent-tile"
import { WorkbenchMentionBotTile } from "@/components/community/onboarding-tiles/workbench-mention-bot-tile"
import { AgentHelpGallery } from "@/components/community/onboarding-tiles/agent-help-gallery"
import { MachineHelpGallery } from "@/components/community/onboarding-tiles/machine-help-gallery"
import { WorkbenchHelpGallery } from "@/components/community/onboarding-tiles/workbench-help-gallery"
import { MachineList, MachineListSkeleton, MachineUpdateDialog } from "@/components/community/machines/machine-list"
import { PairMachineSheet, PairMachineSteps, type PairMachineSheetMode } from "@/components/community/machines/pair-machine-sheet"
import { MachineCapacityUsage, MachineLimitDialog } from "@/components/community/machines/machine-capacity"
import { MachinePairMessageDiagram } from "@/components/community/machines/machine-pair-message-diagram"
import { UnresolvedMainSkeleton } from "@/components/community/shell/unresolved-main-skeleton"
import { CommunityConnectingIndicator } from "@/components/community/shell/community-connecting-indicator"
import { DesktopRuntimeBootScreen } from "@/components/community/shell/desktop-runtime-boot-screen"
import { CommunityWsReconnectBoundary } from "@/components/community/shell/community-ws-reconnect-overlay"
import { BillingContent, BillingSheet } from "@/components/community/billing/billing-sheet"
import { FounderPlanChangeDialog } from "@/components/community/billing/founder-plan-change-dialog"
import { Fixtures, Specimen } from "./app-components"

const DAY = 864e5
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 6e4).toISOString()
/** Board-only cache seeds never go stale, so no query refetches on its own. */
const FRESH = { updatedAt: Date.now() + 365 * DAY }
const noop = () => {}

const OPENCODE_CATALOG = {
  catalogOrigin: "native_report" as const,
  updateMode: "live_next_turn" as const,
  defaultModelId: "anthropic/claude-opus-5-5",
  models: [
    { id: "anthropic/claude-opus-5-5", displayName: "Claude Opus 5.5", supportedReasoningEfforts: [] },
    { id: "openai/gpt-5.5", displayName: "GPT-5.5", supportedReasoningEfforts: [] },
    { id: "google/gemini-3-pro", displayName: "Gemini 3 Pro", supportedReasoningEfforts: [] },
  ],
}

const ONLINE_MAC = {
  id: "m-mac", displayName: "Gus's MacBook", hostname: "gus-mbp", platform: "darwin", arch: "arm64", osRelease: "23.6.0", daemonVersion: "0.9.4",
  createdAt: iso(60 * 24 * 40), updatedAt: iso(5), status: "online", lastSeenAt: iso(0),
  availableRuntimes: [
    { id: "claude", version: "2.1.0", status: "healthy" },
    { id: "opencode", version: "1.4.0", status: "healthy", reasoning: OPENCODE_CATALOG },
  ],
} as unknown as MachineSummary

const FREE_CAPACITY: MachineCapacitySummary = { isFounder: false, plan: { id: "free", displayName: "Free" }, limit: 1, ownedCount: 0, onlineCount: 0 }
const HOUSE_CAPACITY: MachineCapacitySummary = { isFounder: false, plan: { id: "house", displayName: "House" }, limit: 10, ownedCount: 2, onlineCount: 2 }

function seedMachines(client: QueryClient, machines: MachineSummary[], capacity?: MachineCapacitySummary) {
  client.setQueryData(communityKeys.machines(), { machines, complete: true, observed: true, source: "network" }, FRESH)
  client.setQueryData([...communityKeys.machines(), "observations"], { quotas: [], ...(capacity ? { machineCapacity: capacity } : {}) }, FRESH)
  client.setQueryData(communityKeys.bots(), { bots: [], observed: true, source: "network" }, FRESH)
  client.setQueryData(["community", "latest-daemon-version"], { version: "0.9.4" }, FRESH)
}

const BOARD_USER = { id: "demo-gus", email: "gus@example.com", name: DEMO_PROFILES.get("demo-gus")?.name ?? "Gus", avatar: DEMO_PROFILES.get("demo-gus")?.avatar ?? "" }

const OFFERS: BillingSummary["offers"] = [
  { priceId: "price_studio", botLimit: 10, machineLimit: 5, plan: { id: "studio", displayName: "Studio" }, unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 },
  { priceId: "price_house", botLimit: 40, machineLimit: 10, plan: { id: "house", displayName: "House" }, unitAmount: 4000, currency: "usd", interval: "month", intervalCount: 1 },
]
const FOUNDER: BillingSummary = { plan: { id: "studio", displayName: "Studio" }, isFounder: true, offers: OFFERS, subscription: null }
const SUBSCRIBED: BillingSummary = {
  plan: { id: "house", displayName: "House" }, isFounder: false, offers: OFFERS,
  subscription: {
    plan: { id: "house", displayName: "House" }, status: "active", currentPeriodEnd: new Date(Date.now() + 18 * DAY).toISOString(), cancelAt: null,
    scheduledChange: { plan: { id: "studio", displayName: "Studio" }, effectiveAt: new Date(Date.now() + 18 * DAY).toISOString() },
  },
}

function boardBilling(data: BillingSummary): BillingController {
  return {
    data, isPending: false, isFetching: false, isError: false, isCurrentRead: () => true, returnFrom: null, polling: false, actionError: null,
    isBusy: false, isCancelingChange: false, refresh: noop, portal: async () => {}, checkout: async () => {}, cancelChange: async () => {},
  } as unknown as BillingController
}

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 320px), 1fr))", gap: 16, alignItems: "start" }
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }
const stack: CSSProperties = { display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }
/** Fixed children (overlays, toasts) stay inside: translateZ makes this box their containing block. */
const contained = (height: number): CSSProperties => ({ position: "relative", height, overflow: "hidden", transform: "translateZ(0)", display: "flex", flexDirection: "column", borderRadius: "inherit" })

function Pad({ children }: { children: ReactNode }) {
  return <div style={{ padding: 16, minWidth: 0 }}>{children}</div>
}

function Seeded({ machines, capacity, children }: { machines: MachineSummary[]; capacity?: MachineCapacitySummary; children: ReactNode }) {
  const client = useQueryClient()
  useState(() => { seedMachines(client, machines, capacity); return true })
  useEffect(() => { seedMachines(client, machines, capacity) }, [client, machines, capacity])
  return <>{children}</>
}

/** One isolated runtime + cache per specimen, so onboarding state and seeds never leak between them. */
function Scope({ machines = [], capacity, children }: { machines?: MachineSummary[]; capacity?: MachineCapacitySummary; children: ReactNode }) {
  return (
    <Fixtures>
      <CurrentUserProvider initialUser={BOARD_USER}>
        <Seeded machines={machines} capacity={capacity}>{children}</Seeded>
      </CurrentUserProvider>
    </Fixtures>
  )
}

function TileSlot({ children }: { children: ReactNode }) {
  return (
    <div className="w-full max-w-70 overflow-hidden rounded-xl">
      <div className="aspect-200/130 w-full">{children}</div>
    </div>
  )
}

function TileSpecimens() {
  const [botHelpOpen, setBotHelpOpen] = useState(false)
  const [botHelpMounted, setBotHelpMounted] = useState(false)
  const [machineHelpOpen, setMachineHelpOpen] = useState(false)
  const [machineHelpMounted, setMachineHelpMounted] = useState(false)
  const [workbenchHelpOpen, setWorkbenchHelpOpen] = useState(false)
  const [workbenchHelpMounted, setWorkbenchHelpMounted] = useState(false)
  const tiles = [
    ["Connect (landing)", "Landing showcase", <ConnectTile key="c" idPrefix="bv-connect" />],
    ["Create", "Bot empty state", <CreateTile key="cr" idPrefix="bv-create" />],
    ["Machine connect", "Machines help #1", <MachineConnectTile key="mc" idPrefix="bv-mc" />],
    ["Machine privacy", "Machines help #2", <MachinePrivacyTile key="mp" idPrefix="bv-mp" />],
    ["Machine bots", "Machines help #3", <MachineBotsTile key="mb" idPrefix="bv-mb" />],
    ["Cross-machine control", "Machines help #4", <MachineCrossControlTile key="mx" idPrefix="bv-mx" />],
    ["Memory", "Bots help #1", <MemoryTile key="m" idPrefix="bv-memory" />],
    ["Works in parallel", "Bots help #2", <BotParallelWorkTile key="bp" idPrefix="bv-bp" />],
    ["Interactive cards & Docs", "Bots help #3", <BotRichOutputTile key="br" idPrefix="bv-br" />],
    ["Schedules & triggers", "Bots help #4", <BotScheduleTriggerTile key="bs" idPrefix="bv-bs" />],
    ["Private & in control", "Bots help #5", <BotPrivacyTile key="bv" idPrefix="bv-bv" />],
    ["Local workspace", "Workbench help #1", <WorkbenchProjectTile key="wbp" idPrefix="bv-wbp" />],
    ["Run any AI agent", "Workbench help #2", <WorkbenchAgentTile key="wba" idPrefix="bv-wba" />],
    ["Pull in your bots", "Workbench help #3", <WorkbenchMentionBotTile key="wbm" idPrefix="bv-wbm" />],
  ] as const
  return (
    <div style={grid}>
      {tiles.map(([label, note, tile]) => (
        <Specimen key={label} label={`${label} tile`} note={note}><Pad><TileSlot>{tile}</TileSlot></Pad></Specimen>
      ))}
      <Specimen label="How machines work" note="Machines help gallery">
        <Pad><Button onClick={() => { setMachineHelpMounted(true); setMachineHelpOpen(true) }}>Open machines gallery</Button></Pad>
      </Specimen>
      <Specimen label="How your bots work" note="Bots help gallery">
        <Pad><Button onClick={() => { setBotHelpMounted(true); setBotHelpOpen(true) }}>Open bots gallery</Button></Pad>
      </Specimen>
      <Specimen label="How Workbench works" note="Workbench help gallery">
        <Pad><Button onClick={() => { setWorkbenchHelpMounted(true); setWorkbenchHelpOpen(true) }}>Open workbench gallery</Button></Pad>
      </Specimen>
      {machineHelpMounted ? <MachineHelpGallery open={machineHelpOpen} onOpenChange={setMachineHelpOpen} /> : null}
      {botHelpMounted ? <AgentHelpGallery open={botHelpOpen} onOpenChange={setBotHelpOpen} /> : null}
      {workbenchHelpMounted ? <WorkbenchHelpGallery open={workbenchHelpOpen} onOpenChange={setWorkbenchHelpOpen} /> : null}
    </div>
  )
}

function PairStepsSpecimen() {
  const states = [
    ["Generating", { command: "", generating: true, connectedHostname: null }],
    ["Command ready", { command: "npx --yes @alook/daemon@latest daemon start --machine-key mk_7F3C2A91", generating: false, connectedHostname: null }],
    ["Key failed", { command: "", generating: false, generationError: "Couldn't generate a key — try again.", connectedHostname: null }],
    ["Connected", { command: "npx --yes @alook/daemon@latest daemon start --machine-key mk_7F3C2A91", generating: false, connectedHostname: "gus-mbp" }],
  ] as const
  return (
    <>
      {states.map(([label, props]) => (
        <Specimen key={label} label={`Pair steps: ${label}`} note="PairMachineSteps">
          <Pad><div className="flex flex-col gap-6"><PairMachineSteps {...props} onRetry={noop} onCopy={noop} /></div></Pad>
        </Specimen>
      ))}
    </>
  )
}

function MachineDialogsSpecimen() {
  const [pair, setPair] = useState<null | PairMachineSheetMode>(null)
  const [pairOpen, setPairOpen] = useState(false)
  const [pendingTokenId, setPendingTokenId] = useState<string | null>(null)
  const [limit, setLimit] = useState<null | "pair" | "reconnect">(null)
  const [update, setUpdate] = useState<MachineSummary | null>(null)
  return (
    <Specimen label="Machine dialogs" note="Writes are blocked on this board, so the sheet shows its error path">
      <Pad>
        <div style={row}>
          <Button size="sm" onClick={() => { setPair({ kind: "pair" }); setPairOpen(true) }}>Pair sheet</Button>
          <Button size="sm" variant="outline" onClick={() => { setPair({ kind: "reconnect", machineId: "m-box", hostname: "studio" }); setPairOpen(true) }}>Reconnect sheet</Button>
          <Button size="sm" variant="outline" onClick={() => setLimit("pair")}>Limit</Button>
          <Button size="sm" variant="outline" onClick={() => setLimit("reconnect")}>Limit (reconnect)</Button>
          <Button size="sm" variant="outline" onClick={() => setUpdate(ONLINE_MAC)}>Update daemon</Button>
        </div>
      </Pad>
      {pair ? <PairMachineSheet open={pairOpen} onOpenChange={setPairOpen} mode={pair} pendingTokenId={pendingTokenId} setPendingTokenId={setPendingTokenId} connectedHostname={null} /> : null}
      <MachineLimitDialog open={limit !== null} onOpenChange={(next) => { if (!next) setLimit(null) }} onViewPlan={noop} limit={limit === "reconnect" ? 5 : 1} planId={limit === "reconnect" ? "studio" : "free"} planName={limit === "reconnect" ? "Studio" : "Free"} offers={OFFERS} reconnect={limit === "reconnect"} />
      <MachineUpdateDialog machine={update} onOpenChange={(next) => { if (!next) setUpdate(null) }} onConfirm={() => setUpdate(null)} />
    </Specimen>
  )
}

function MachineSpecimens() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={grid}>
        <Specimen label="No machines yet" note="Real MachineList empty state">
          <div style={contained(640)}>
            <Scope capacity={FREE_CAPACITY}><MachineList /></Scope>
          </div>
        </Specimen>
        <Specimen label="Machine list loading" note="MachineListSkeleton">
          <div style={contained(520)}><MachineListSkeleton /></div>
        </Specimen>
      </div>
      <div style={grid}>
        <Specimen label="Machine capacity" note="Hover for the plan popover">
          <Pad>
            <div style={stack}>
              <MachineCapacityUsage summary={HOUSE_CAPACITY} onViewPlan={noop} />
              <MachineCapacityUsage summary={FREE_CAPACITY} onViewPlan={noop} />
              <MachineCapacityUsage summary={null} onViewPlan={noop} />
            </div>
          </Pad>
        </Specimen>
        <Specimen label="Pair message diagram" note="Only messages leave the machine">
          <Pad><MachinePairMessageDiagram /></Pad>
        </Specimen>
        <Scope><MachineDialogsSpecimen /></Scope>
        <PairStepsSpecimen />
      </div>
    </div>
  )
}

function FailedConnection({ children }: { children: ReactNode }) {
  const runtime = useCommunityRuntime()
  useEffect(() => { runtime.ws.actions.setConnectionStatus("failed") }, [runtime])
  return <CommunityWsReconnectBoundary>{children}</CommunityWsReconnectBoundary>
}

type LogoBootPreviewKind = "baseline" | "downloading" | "starting-setup" | "starting-tools" | "retry"

function LogoBootSpecimen() {
  const [kind, setKind] = useState<LogoBootPreviewKind>("downloading")
  return (
    <Specimen label="Logo launch boot" note="DesktopRuntimeBootScreen — Baseline, Downloading, Starting up, and Try again">
      <Pad>
        <div style={row}>
          {([
            ["baseline", "Baseline"],
            ["downloading", "Downloading"],
            ["starting-setup", "Starting (setup)"],
            ["starting-tools", "Starting (tools)"],
            ["retry", "Try again"],
          ] as const).map(([key, label]) => (
            <Button key={key} size="sm" variant={kind === key ? "default" : "outline"} onClick={() => setKind(key)}>
              {label}
            </Button>
          ))}
        </div>
      </Pad>
      <div style={contained(420)} data-testid="brand-visual-logo-boot-stage">
        {kind === "baseline" ? (
          <DesktopRuntimeBootScreen phase="checking" checkingRevealed={false} paused />
        ) : kind === "downloading" ? (
          <DesktopRuntimeBootScreen
            phase="downloading"
            downloadedBytes={Math.round(24.6 * 1024 * 1024)}
            totalBytes={Math.round(52.8 * 1024 * 1024)}
            paused
          />
        ) : kind === "starting-setup" ? (
          <DesktopRuntimeBootScreen
            phase="starting"
            startingStage="auto_pair"
            startingElapsedMs={1_500}
            paused
          />
        ) : kind === "starting-tools" ? (
          <DesktopRuntimeBootScreen
            phase="starting"
            startingStage="auto_pair"
            startingElapsedMs={9_000}
            paused
          />
        ) : (
          <DesktopRuntimeBootScreen
            phase="error"
            offline
            onRetry={noop}
            paused
          />
        )}
      </div>
    </Specimen>
  )
}

function ShellSpecimens() {
  return (
    <div style={grid}>
      <Specimen label="Connecting" note="UnresolvedMainSkeleton with CommunityConnectingIndicator">
        <div style={contained(280)}><UnresolvedMainSkeleton /></div>
      </Specimen>
      <LogoBootSpecimen />
      <Specimen label="Connecting indicator" note="Bare indicator">
        <Pad><div className="grid place-items-center"><CommunityConnectingIndicator /></div></Pad>
      </Specimen>
      <Specimen label="Connection lost" note="WS reconnect overlay, contained">
        <div style={contained(280)}>
          <Fixtures><FailedConnection><div style={{ padding: 16 }} className="text-sm text-muted-foreground">Cached channel content</div></FailedConnection></Fixtures>
        </div>
      </Specimen>
    </div>
  )
}

function BillingSpecimens() {
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetMounted, setSheetMounted] = useState(false)
  const [founderOffer, setFounderOffer] = useState<BillingSummary["offers"][number] | null>(null)
  return (
    <div style={grid}>
      <Specimen label="Plan: Founder" note="Choose a plan opens the founder dialog">
        <Pad><BillingContent billing={boardBilling(FOUNDER)} /></Pad>
      </Specimen>
      <Specimen label="Plan: subscribed" note="Scheduled change">
        <Pad><BillingContent billing={boardBilling(SUBSCRIBED)} /></Pad>
      </Specimen>
      <Specimen label="Billing dialogs" note="Bot plan limit, founder change">
        <Pad>
          <div style={row}>
            <Button size="sm" onClick={() => { setSheetMounted(true); setSheetOpen(true) }}>Plan limit</Button>
            <Button size="sm" variant="outline" onClick={() => setFounderOffer(OFFERS[0]!)}>Leave Founder</Button>
          </div>
        </Pad>
      </Specimen>
      {sheetMounted ? <BillingSheet open={sheetOpen} onOpenChange={setSheetOpen} limit={3} planId="free" planName="Free" offers={OFFERS} onViewPlan={noop} /> : null}
      <FounderPlanChangeDialog offer={founderOffer} busy={false} onCancel={() => setFounderOffer(null)} onConfirm={() => setFounderOffer(null)} />
    </div>
  )
}

export function AppOnboardingSpecimens(_props: { mode: "light" | "dark" }) {
  // Tiles, relative times and the GSAP timelines depend on the client; render after mount.
  const mounted = useHydratedClient()
  if (!mounted) return null
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <TileSpecimens />
      <MachineSpecimens />
      <ShellSpecimens />
      <BillingSpecimens />
    </div>
  )
}
