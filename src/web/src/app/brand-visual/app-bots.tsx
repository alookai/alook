"use client"
import type { BotRuntimeOption } from "@/lib/community/bots/machines"

import { useState, type CSSProperties, type ReactNode } from "react"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import type { PiiPlugin, QuotaLimit, ReasoningEffort } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BarChart3, Bot as BotIcon, ChevronDown, Monitor, MoreVertical, RotateCcw } from "@/components/icons/lucide"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import { EditBotSheet } from "@/components/community/bots/edit-bot-sheet"
import { BotAvatarPickerDialog } from "@/components/avatar/bot-avatar-picker-dialog"
import { ModelField } from "@/components/community/bots/model-field"
import { ReasoningEffortField } from "@/components/community/bots/reasoning-effort-field"
import { BotRuntimeFields } from "@/components/community/bots/bot-runtime-fields"
import { BotMachineField } from "@/components/community/bots/bot-machine-field"
import { BotActivityModal } from "@/components/community/bots/bot-activity-dialog"
import { BotTokenUsagePanel, BotTokenUsageSkeleton } from "@/components/community/bots/bot-token-usage-chart"
import type { UsageWindowDays } from "@/components/community/bots/bot-token-usage-model"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import { BotMembershipsSheet } from "@/components/community/bots/bot-memberships-sheet"
import { BotWebhooksSheet } from "@/components/community/bots/bot-webhooks-sheet"
import { BotPiiPanel, BotPiiWorkspace } from "@/components/community/bots/bot-pii-panel"
import { BotPiiList } from "@/components/community/bots/bot-pii-list"
import { BotPiiPlayground } from "@/components/community/bots/bot-pii-playground"
import { BugReportDialog } from "@/components/community/bots/bug-report-dialog"
import { MachineQuotaSummary } from "@/components/community/bots/bot-quota-summary"
import { BotActiveSummary } from "@/components/community/bots/bot-active-summary"
import type { BotCapacitySummary, BotSummary, BotTokenUsage } from "@/hooks/community/use-bots"
import type { MachineBackendQuota, MachineSummary } from "@/hooks/community/use-machines"
import type { BugReportPhase } from "@/hooks/community/use-bot-bug-report"
import type { AuditEvent } from "@/hooks/community/use-bot-audit-log"
import type { AvatarDraft } from "@/lib/avatar/model"
import { useAvatarDraftPreview } from "@/hooks/use-avatar-draft-preview"
import { communityKeys } from "@/lib/query-keys"
import { DEMO_PROFILES } from "@/components/home/landing-interactive-shell-data"
import { Fixtures, Specimen } from "./app-components"

const DAY = 864e5
const dayKey = (offset: number) => new Date(Date.now() - offset * DAY).toISOString().slice(0, 10)
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 6e4).toISOString()
/** Board-only cache seeds never go stale, so no query ever hits the network. */
const FRESH = { updatedAt: Date.now() + 365 * DAY }

const CLAUDE_CATALOG = {
  catalogOrigin: "native_report" as const,
  updateMode: "live_next_turn" as const,
  defaultModelId: "claude-opus-5-5",
  models: [
    { id: "claude-opus-5-5", displayName: "Opus 5.5", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high", description: "Deeper thinking" }, { value: "max" }], defaultReasoningEffort: "medium" },
    { id: "claude-sonnet-5", displayName: "Sonnet 5", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }], defaultReasoningEffort: "medium" },
    { id: "claude-haiku-5", displayName: "Haiku 5", supportedReasoningEfforts: [] },
  ],
}
const CODEX_CATALOG = {
  catalogOrigin: "native_report" as const,
  updateMode: "context_preserving_restart" as const,
  defaultModelId: "gpt-5.5-codex",
  models: [
    { id: "gpt-5.5-codex", displayName: "GPT-5.5 Codex", supportedReasoningEfforts: [{ value: "minimal" }, { value: "low" }, { value: "medium" }, { value: "high" }], defaultReasoningEffort: "medium" },
  ],
}

const quotaLimit = (id: string, window: string, seconds: number, used: number, resetHours: number): QuotaLimit => ({
  bucket: {
    limitId: id,
    product: { kind: "reported", id: "max", displayName: "Max plan" },
    model: { kind: "not_applicable" },
    window: { kind: "rolling", durationSeconds: seconds, displayName: window },
  },
  usedPercent: used,
  resetsAt: new Date(Date.now() + resetHours * 36e5).toISOString(),
})
const QUOTA: MachineBackendQuota[] = [
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "agy" },
    capability: "supported", runtimeState: "healthy",
    snapshot: {
      status: "available",
      observedAt: iso(2),
      limits: [
        {
          bucket: { limitId: "gemini-5h", product: { kind: "reported", id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported", id: "Gemini Models" }, window: { kind: "provider_defined", id: "5h", displayName: "Five Hour Limit Remaining" } },
          usedPercent: 4.4,
          resetsAt: new Date(Date.now() + 3 * 36e5).toISOString(),
        },
        {
          bucket: { limitId: "gemini-weekly", product: { kind: "reported", id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported", id: "Gemini Models" }, window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" } },
          usedPercent: 35.1,
          resetsAt: new Date(Date.now() + 120 * 36e5).toISOString(),
        },
        {
          bucket: { limitId: "3p-weekly", product: { kind: "reported", id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported", id: "Claude and GPT models" }, window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" } },
          usedPercent: 0,
        },
      ],
    },
    dailyHistory: Array.from({ length: 16 }, (_, i) => 15 - i).map((offset) => {
      const day = dayKey(offset)
      const cyclePos = (29 - offset) % 7
      const geminiWeeklyUsed = offset === 0 ? 35.1 : Math.min(92, 10 + cyclePos * 12)
      return {
        day,
        observedAt: `${day}T19:55:00.000Z`,
        limits: [
          {
            bucket: { limitId: "gemini-5h", product: { kind: "reported" as const, id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported" as const, id: "Gemini Models" }, window: { kind: "provider_defined" as const, id: "5h", displayName: "Five Hour Limit Remaining" } },
            usedPercent: offset === 0 ? 4.4 : (offset * 11 + 6) % 55,
          },
          {
            bucket: { limitId: "gemini-weekly", product: { kind: "reported" as const, id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported" as const, id: "Gemini Models" }, window: { kind: "provider_defined" as const, id: "weekly", displayName: "Weekly Limit Remaining" } },
            usedPercent: geminiWeeklyUsed,
          },
          {
            bucket: { limitId: "3p-weekly", product: { kind: "reported" as const, id: "antigravity", displayName: "Antigravity" }, model: { kind: "reported" as const, id: "Claude and GPT models" }, window: { kind: "provider_defined" as const, id: "weekly", displayName: "Weekly Limit Remaining" } },
            usedPercent: offset === 0 ? 0 : Math.min(48, cyclePos * 7),
          },
        ],
      }
    }),
  },
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "claude" },
    capability: "supported", runtimeState: "healthy",
    snapshot: { status: "available", observedAt: iso(3), planName: "Max", limits: [quotaLimit("five-hour", "5-hour", 18000, 42, 2), quotaLimit("weekly", "Weekly", 604800, 71, 70)] },
    dailyHistory: Array.from({ length: 30 }, (_, i) => 29 - i)
      .filter((offset) => offset !== 18 && offset !== 17)
      .map((offset) => {
        const day = dayKey(offset)
        const cyclePos = (29 - offset) % 7
        const weeklyUsed = offset === 0 ? 71 : Math.min(96, 12 + cyclePos * 14 + (offset % 3) * 2)
        const fiveHourUsed = offset === 0 ? 42 : (offset * 19 + 14) % 88
        return {
          day,
          planName: "Max",
          observedAt: `${day}T21:14:00.000Z`,
          limits: [
            quotaLimit("five-hour", "5-hour", 18000, fiveHourUsed, 2),
            quotaLimit("weekly", "Weekly", 604800, weeklyUsed, 70),
          ],
        }
      }),
  },
  {
    scope: { kind: "machine_backend", machineId: "m-mac", agentBackendId: "codex" },
    capability: "supported", runtimeState: "healthy",
    snapshot: { status: "stale", observedAt: iso(90), planName: "Pro", limits: [quotaLimit("codex-five-hour", "5-hour", 18000, 12, 4), quotaLimit("codex-weekly", "Weekly", 604800, 34, 88)] },
    dailyHistory: Array.from({ length: 22 }, (_, i) => 21 - i).map((offset) => {
      const day = dayKey(offset)
      const cyclePos = (29 - offset) % 7
      return {
        day,
        planName: "Pro",
        observedAt: `${day}T20:40:00.000Z`,
        limits: [
          quotaLimit("codex-five-hour", "5-hour", 18000, offset === 0 ? 12 : (offset * 13 + 7) % 64, 4),
          quotaLimit("codex-weekly", "Weekly", 604800, offset === 0 ? 34 : Math.min(85, 8 + cyclePos * 11), 88),
        ],
      }
    }),
  },
]
const QUOTA_PENDING: MachineBackendQuota[] = [
  { scope: { kind: "machine_backend", machineId: "m-box", agentBackendId: "claude" }, capability: "supported", runtimeState: "offline", snapshot: { status: "pending" } },
]

const MACHINES = [
  {
    id: "m-mac", displayName: "Gus's MacBook", hostname: "gus-mbp", platform: "darwin", arch: "arm64", osRelease: "23.6.0", daemonVersion: "0.9.4",
    createdAt: iso(60 * 24 * 40), updatedAt: iso(5), status: "online", lastSeenAt: iso(0),
    availableRuntimes: [
      { id: "claude", version: "2.1.0", status: "healthy", reasoning: CLAUDE_CATALOG },
      { id: "codex", version: "0.42.0", status: "healthy", reasoning: CODEX_CATALOG },
    ],
    quota: QUOTA,
  },
  {
    id: "m-box", displayName: "Studio box", hostname: "studio", platform: "linux", arch: "x64", osRelease: "6.8.0", daemonVersion: "0.9.1",
    createdAt: iso(60 * 24 * 80), updatedAt: iso(300), status: "offline", lastSeenAt: iso(300),
    availableRuntimes: [{ id: "claude", version: "2.0.9", status: "unhealthy", lastError: "not signed in" }],
  },
] as unknown as MachineSummary[]

const RUNTIME_OPTIONS: BotRuntimeOption[] = [
  { id: "claude", reasoning: CLAUDE_CATALOG, unhealthy: false },
  { id: "codex", reasoning: CODEX_CATALOG, unhealthy: false },
  { id: "gemini", unhealthy: true },
] as unknown as BotRuntimeOption[]

const alli = DEMO_PROFILES.get("demo-alli")
const USAGE: BotTokenUsage = {
  capability: "supported",
  days: Array.from({ length: 30 }, (_, i) => 29 - i).map((offset) => {
    if (offset % 6 === 5) {
      return {
        day: dayKey(offset),
        period: offset === 0 ? "in_progress" as const : "closed" as const,
        metrics: { input: 0, output: 0, cache: 0 },
      }
    }
    const input = 40_000 + ((offset * 9173) % 260_000)
    const output = 6_000 + ((offset * 3307) % 48_000)
    const cache = offset % 5 === 0 ? null : 120_000 + ((offset * 15101) % 900_000)
    const primaryInput = Math.round(input * 0.72)
    const primaryOutput = Math.round(output * 0.7)
    const primaryCache = cache === null ? null : Math.round(cache * 0.75)
    const primaryCacheRead = primaryCache === null ? null : Math.round(primaryCache * 0.88)
    const primaryCacheWrite = primaryCache === null || primaryCacheRead === null ? null : primaryCache - primaryCacheRead
    const secondaryCache = cache === null || primaryCache === null ? null : cache - primaryCache
    const secondaryCacheRead = secondaryCache === null ? null : Math.round(secondaryCache * 0.9)
    const secondaryCacheWrite = secondaryCache === null || secondaryCacheRead === null ? null : secondaryCache - secondaryCacheRead
    const activeMs = offset === 0
      ? 26 * 3_600_000 + 15 * 60_000
      : Math.round((30 + ((offset * 17) % 50)) * 60_000)
    const primaryActiveMs = Math.round(activeMs * 0.68)
    const secondaryActiveMs = activeMs - primaryActiveMs
    return {
      day: dayKey(offset),
      period: offset === 0 ? "in_progress" as const : "closed" as const,
      metrics: { input, output, cache, activeMs },
      ...(offset < 14 ? {
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-opus-5-5",
            metrics: {
              input: primaryInput,
              output: primaryOutput,
              cache: primaryCache,
              activeMs: primaryActiveMs,
              ...(primaryCacheRead !== null && primaryCacheWrite !== null ? { cacheRead: primaryCacheRead, cacheWrite: primaryCacheWrite } : {}),
            },
          },
          {
            backendId: offset % 3 === 0 ? "codex-cli" : "claude",
            model: offset % 3 === 0 ? "gpt-5.3-codex" : "claude-sonnet-5",
            metrics: {
              input: input - primaryInput,
              output: output - primaryOutput,
              cache: secondaryCache,
              activeMs: secondaryActiveMs,
              ...(secondaryCacheRead !== null && secondaryCacheWrite !== null ? { cacheRead: secondaryCacheRead, cacheWrite: secondaryCacheWrite } : {}),
            },
          },
        ],
      } : {}),
    }
  }),
}
const BOT: BotSummary = {
  id: "demo-alli", name: alli?.name ?? "Alli", description: alli?.aboutMe ?? "The designer.", image: alli?.avatar ?? "avatar:beam:Alli",
  avatarVersion: 0, machineId: "m-mac", runtime: "claude", modelName: "claude-opus-5-5", reasoningEffort: "high", runtimeConfigRevision: 3,
  isActive: true, presence: "online", lastRefreshContextAt: iso(60 * 17), usage: USAGE,
}
const PLAN: BotCapacitySummary = { isFounder: false, plan: { id: "plus", displayName: "Plus" }, limit: 5, ownedCount: 4, activeCount: 3 }

const AUDIT: AuditEvent[] = ([
  ["wake_trigger", { channel: "/Studio#4012/design-review", seq: 412, senderHandle: "@gus#1813", reason: "mention" }, 42],
  ["thinking", { text: "Gus wants the hero to lead with the beige Mac. Check the poster grid first." }, 41],
  ["cli_invocation", { subcommand: "inboxPull" }, 41],
  ["tool_call", { name: "Read", target: "src/web/src/app/brand-visual/brand-visual.tsx" }, 40],
  ["tool_call", { name: "Bash", target: "npx tsc --noEmit -p ." }, 38],
  ["text", { text: "The Mac reads warmer. I moved the sticker to the lower right so the headline keeps its edge." }, 36],
  ["cli_invocation", { subcommand: "messageSend" }, 36],
  ["cli_invocation", { subcommand: "messagePropertySet", propertyType: "emoji" }, 35],
  ["model_changed", { from: "claude-sonnet-5", to: "claude-opus-5-5" }, 30],
  ["error", { scope: "runtime", code: "RATE_LIMITED", message: "Provider rate limit reached", model: "claude-opus-5-5" }, 22],
  ["turn_interrupt", null, 20],
  ["nap", null, 12],
  ["wake_trigger", { reason: "webhook", triggerId: "wh-demo-ci", triggerName: "alook CI", provider: "github", eventType: "workflow_run.completed", summary: "alookai/alook: CI failure (#1496)" }, 8],
  ["wake_trigger", { reason: "im", triggerId: "im-demo-tg", triggerName: "Telegram", platform: "telegram", senderLabel: "Alice", summary: "Can you check PR #1514?" }, 7],
  ["wake_trigger", { reason: "schedule", scheduleId: "sch-demo-1", runId: "run-demo-1", title: "Daily design triage", channel: "/Studio#4012/design-review", seq: 412 }, 6],
  ["wake_trigger", { channel: "/.dm/gus#1813", seq: 88, senderHandle: "@gus#1813", reason: "unread" }, 4],
  ["text", { text: "Pulled the latest board. Three specimens still clip on narrow phones; notes attached.", truncated: true, chars: 340 }, 3],
] as const).map(([kind, payload, minutesAgo], i) => ({ id: `audit-${String(i).padStart(2, "0")}`, kind, payload, sessionId: "s-1", launchId: "l-1", createdAt: iso(minutesAgo) }))

const MEMBERSHIPS = {
  servers: [
    { id: "srv-studio", name: "Studio", handle: "Studio#4012", icon: null, canLeave: true, channels: [
      { id: "/Studio#4012/general", name: "general", type: "text" as const, canLeave: false },
      { id: "/Studio#4012/design-review", name: "design-review", type: "text" as const, canLeave: true },
      { id: "/Studio#4012/ideas", name: "ideas", type: "forum" as const, canLeave: false },
    ] },
    { id: "srv-coffee", name: "Coffee map", handle: "Coffee#2210", icon: null, canLeave: true, channels: [
      { id: "/Coffee#2210/coffee-map", name: "coffee-map", type: "text" as const, canLeave: false },
    ] },
  ],
}

const WEBHOOKS = {
  webhooks: [
    {
      id: "im-demo-tg",
      botId: BOT.id,
      name: "Telegram",
      provider: "telegram" as const,
      category: "im" as const,
      transport: "cloud_webhook" as const,
      connectionStatus: "connected" as const,
      hasSigningSecret: true,
      hasOutboundCredentials: true,
      accessPolicy: "allowlist" as const,
      allowedSenders: ["123456"],
      requireMentionInGroups: true,
      pairingCode: null,
      pairingExpiresAt: null,
      botUsername: "alli_alook_bot",
      botAccountLabel: null,
      region: null,
      feishuAppId: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
      daemonLastError: null,
      eventFilter: null,
      instruction: "",
      enabled: true,
      lastTriggeredAt: iso(4),
      createdAt: iso(60 * 12),
      updatedAt: iso(4),
      lastDelivery: {
        id: "whd-demo-im-1",
        direction: "inbound" as const,
        senderId: "123456",
        senderLabel: "Alice",
        chatLabel: "DM",
        status: "dispatched" as const,
        eventType: "im.message",
        summary: "Can you check PR #1514?",
        lastError: null,
        createdAt: iso(4),
      },
    },
    {
      id: "im-demo-wx",
      botId: BOT.id,
      name: "WeChat",
      provider: "wechat" as const,
      category: "im" as const,
      transport: "daemon_poll" as const,
      connectionStatus: "session_expired" as const,
      hasSigningSecret: false,
      hasOutboundCredentials: false,
      accessPolicy: "anyone" as const,
      allowedSenders: [],
      requireMentionInGroups: false,
      pairingCode: null,
      pairingExpiresAt: null,
      botUsername: null,
      botAccountLabel: "a5ac…@im.bot",
      region: null,
      feishuAppId: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
      daemonLastError: "WeChat session expired",
      eventFilter: null,
      instruction: "",
      enabled: true,
      lastTriggeredAt: iso(90),
      createdAt: iso(60 * 24),
      updatedAt: iso(30),
      lastDelivery: null,
    },
    {
      id: "im-demo-slack",
      botId: BOT.id,
      name: "Slack",
      provider: "slack" as const,
      category: "im" as const,
      transport: "cloud_webhook" as const,
      connectionStatus: "pairing_required" as const,
      hasSigningSecret: true,
      hasOutboundCredentials: true,
      accessPolicy: "allowlist" as const,
      allowedSenders: [],
      requireMentionInGroups: true,
      pairingCode: "482913",
      pairingExpiresAt: new Date(Date.now() + 9 * 6e4).toISOString(),
      botUsername: null,
      botAccountLabel: null,
      region: null,
      feishuAppId: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
      daemonLastError: null,
      eventFilter: null,
      instruction: "",
      enabled: true,
      lastTriggeredAt: null,
      createdAt: iso(60 * 3),
      updatedAt: iso(60 * 3),
      lastDelivery: null,
    },
    {
      id: "wh-demo-ci",
      botId: BOT.id,
      name: "alook CI",
      provider: "github" as const,
      category: "webhook" as const,
      transport: "cloud_webhook" as const,
      connectionStatus: "connected" as const,
      hasSigningSecret: true,
      hasOutboundCredentials: false,
      accessPolicy: "allowlist" as const,
      allowedSenders: [],
      requireMentionInGroups: true,
      pairingCode: null,
      pairingExpiresAt: null,
      botUsername: null,
      botAccountLabel: null,
      region: null,
      feishuAppId: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
      daemonLastError: null,
      eventFilter: ["workflow_run.completed", "pull_request.opened"],
      instruction: "Inspect failing CI logs and summarize what broke.",
      enabled: true,
      lastTriggeredAt: iso(12),
      createdAt: iso(60 * 24),
      updatedAt: iso(12),
      lastDelivery: {
        id: "whd-demo-1",
        direction: "inbound" as const,
        senderId: null,
        senderLabel: null,
        chatLabel: null,
        status: "dispatched" as const,
        eventType: "workflow_run.completed",
        summary: "alookai/alook: CI success (#1488)",
        lastError: null,
        createdAt: iso(12),
      },
    },
    {
      id: "wh-demo-stripe",
      botId: BOT.id,
      name: "Stripe",
      provider: "stripe" as const,
      category: "webhook" as const,
      transport: "cloud_webhook" as const,
      connectionStatus: "setup_required" as const,
      hasSigningSecret: false,
      hasOutboundCredentials: false,
      accessPolicy: "allowlist" as const,
      allowedSenders: [],
      requireMentionInGroups: true,
      pairingCode: null,
      pairingExpiresAt: null,
      botUsername: null,
      botAccountLabel: null,
      region: null,
      feishuAppId: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
      daemonLastError: null,
      eventFilter: null,
      instruction: "",
      enabled: true,
      lastTriggeredAt: null,
      createdAt: iso(60 * 6),
      updatedAt: iso(60 * 6),
      lastDelivery: null,
    },
  ],
}

const PII_PLUGINS: PiiPlugin[] = [
  { id: "email", name: "Email addresses", description: "Blocks personal and work email addresses.", enabled: true },
  { id: "phone", name: "Phone numbers", description: "Blocks phone numbers in common international formats.", enabled: true },
  { id: "api-keys", name: "API keys", description: "Blocks strings that look like provider secret keys (sk-…, ghp_…).", enabled: false },
]
const PII_INPUT = "Ping me at gus@example.com or +1 415 555 0134 when the poster is ready."
const PII_TRIGGERED = [
  { id: "email", name: "Email addresses" },
  { id: "phone", name: "Phone numbers" },
]

function seedBoardCache(client: QueryClient) {
  client.setQueryData(communityKeys.machines(), { machines: MACHINES, complete: true, observed: true, source: "network" }, FRESH)
  client.setQueryData([...communityKeys.machines(), "observations"], { quotas: [{ machineId: "m-mac", quota: QUOTA }] }, FRESH)
  client.setQueryData(communityKeys.botAuditLog(BOT.id), { pages: [{ events: [...AUDIT].reverse(), nextCursor: null }], pageParams: [null] }, FRESH)
}

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 320px), 1fr))", gap: 16, alignItems: "start" }
const stack: CSSProperties = { display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }
const panel: CSSProperties = { width: "100%", maxWidth: 360, minWidth: 0 }
const pad: CSSProperties = { padding: 16, minWidth: 0 }

function Pad({ children }: { children: ReactNode }) {
  return <div style={pad}>{children}</div>
}

function Seeded({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  useState(() => { seedBoardCache(client); return true })
  return <>{children}</>
}

function SheetLaunchers() {
  const client = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [createMounted, setCreateMounted] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [editMounted, setEditMounted] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  const [activityMounted, setActivityMounted] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  const [membersMounted, setMembersMounted] = useState(false)
  const [webhooksOpen, setWebhooksOpen] = useState(false)
  const [webhooksMounted, setWebhooksMounted] = useState(false)
  const [bug, setBug] = useState<BugReportPhase | null>(null)
  return (
    <>
      <Specimen label="Create and edit" note="Real sheets on seeded machines"><Pad>
        <div style={row}>
          <Button onClick={() => { setCreateMounted(true); setCreateOpen(true) }}>Create bot</Button>
          <Button variant="outline" onClick={() => { setEditMounted(true); setEditOpen(true) }}>Edit bot</Button>
        </div>
      </Pad></Specimen>
      <Specimen label="Activity and memberships" note="Audit log and joined spaces"><Pad>
        <div style={row}>
          <Button variant="outline" onClick={() => { setActivityMounted(true); setActivityOpen(true) }}>Bot activity</Button>
          <Button variant="outline" onClick={() => {
            client.setQueryData(communityKeys.botMemberships(BOT.id), MEMBERSHIPS, FRESH)
            setMembersMounted(true); setMembersOpen(true)
          }}>Servers & channels</Button>
          <Button variant="outline" onClick={() => {
            client.setQueryData(communityKeys.botWebhooks(BOT.id), WEBHOOKS, FRESH)
            client.setQueryData(communityKeys.botWebhookDeliveries(BOT.id, "im-demo-tg"), {
              deliveries: [
                {
                  id: "whd-demo-im-blocked",
                  webhookId: "im-demo-tg",
                  direction: "inbound",
                  senderId: "998877",
                  senderLabel: "Bob",
                  chatLabel: "DM",
                  eventType: "im.message",
                  summary: "Hi, can you summarize today's standup?",
                  status: "blocked",
                  lastError: "sender_not_allowed",
                  externalDeliveryId: "tg-10",
                  createdAt: iso(8),
                  dispatchedAt: null,
                },
                {
                  id: "whd-demo-im-reply",
                  webhookId: "im-demo-tg",
                  direction: "outbound",
                  senderId: null,
                  senderLabel: null,
                  chatLabel: "DM",
                  eventType: "im.reply",
                  summary: "PR #1514 CI is green and ready to merge.",
                  status: "dispatched",
                  lastError: null,
                  externalDeliveryId: "tg-11",
                  createdAt: iso(3),
                  dispatchedAt: iso(3),
                },
              ],
            }, FRESH)
            client.setQueryData(communityKeys.botWebhookDeliveries(BOT.id, "wh-demo-ci"), {
              deliveries: [
                {
                  id: "whd-demo-1",
                  webhookId: "wh-demo-ci",
                  direction: "inbound",
                  senderId: null,
                  senderLabel: null,
                  chatLabel: null,
                  eventType: "workflow_run.completed",
                  summary: "alookai/alook: CI success (#1488)",
                  status: "dispatched",
                  lastError: null,
                  externalDeliveryId: "gh-1",
                  createdAt: iso(12),
                  dispatchedAt: iso(12),
                },
              ],
            }, FRESH)
            setWebhooksMounted(true); setWebhooksOpen(true)
          }}>Triggers</Button>
        </div>
      </Pad></Specimen>
      <Specimen label="Bug report" note="Each dialog phase"><Pad>
        <div style={row}>
          {(["confirm", "collecting", "uploaded", "failed", "timeout"] as const).map((phase) => (
            <Button key={phase} size="sm" variant="outline" onClick={() => setBug(phase)}>{phase[0]!.toUpperCase() + phase.slice(1)}</Button>
          ))}
        </div>
      </Pad></Specimen>
      {createMounted ? <CreateBotSheet open={createOpen} onOpenChange={setCreateOpen} avatarSeed="Pixel" onCreated={() => setCreateOpen(false)} onAskBotToCreate={() => {}} /> : null}
      {editMounted ? <EditBotSheet bot={BOT} open={editOpen} onOpenChange={setEditOpen} /> : null}
      {activityMounted ? <BotActivityModal bot={BOT} open={activityOpen} onOpenChange={setActivityOpen} onOpenChangeComplete={() => {}} /> : null}
      {membersMounted ? <BotMembershipsSheet bot={{ id: BOT.id, name: BOT.name, image: BOT.image }} open={membersOpen} onOpenChange={setMembersOpen} /> : null}
      {webhooksMounted ? <BotWebhooksSheet bot={{ id: BOT.id, name: BOT.name, image: BOT.image }} open={webhooksOpen} onOpenChange={setWebhooksOpen} /> : null}
      {bug ? (
        <BugReportDialog bot={{ id: BOT.id, name: BOT.name }} open phase={bug} isSubmitting={false}
          reportId={bug === "uploaded" ? "rpt_7F3C2A91" : null} errorCode={bug === "failed" ? "rate_limited" : null}
          onConfirm={() => setBug("collecting")} onOpenChange={(next) => { if (!next) setBug(null) }} />
      ) : null}
    </>
  )
}

function FormFieldSpecimens() {
  const [avatar, setAvatar] = useState<AvatarDraft>({ kind: "procedural", image: BOT.image ?? "" })
  useAvatarDraftPreview(avatar)
  const [machineId, setMachineId] = useState("m-mac")
  const [runtime, setRuntime] = useState("claude")
  const [model, setModel] = useState<string | null>("claude-opus-5-5")
  const [effort, setEffort] = useState<ReasoningEffort | null>("high")
  const [soloModel, setSoloModel] = useState<string | null>(null)
  const [soloEffort, setSoloEffort] = useState<ReasoningEffort | null>(null)
  const claude = RUNTIME_OPTIONS[0]!
  return (
    <>
      <Specimen label="Avatar picker" note="Click the avatar"><Pad>
        <BotAvatarPickerDialog image={avatar.kind === "photo" ? avatar.previewUrl : avatar.image} onChange={setAvatar} />
      </Pad></Specimen>
      <Specimen label="Machine field" note="Online and offline"><Pad>
        <div style={panel}><BotMachineField machines={MACHINES} machineId={machineId} onChange={setMachineId} radioName="board-bot-machine" /></div>
      </Pad></Specimen>
      <Specimen label="Runtime fields" note="Provider, model, effort"><Pad>
        <div style={panel}>
          <BotRuntimeFields options={RUNTIME_OPTIONS} runtime={runtime} model={model} daemonVersion="0.9.4" machineId="m-mac"
            reasoningEffort={effort} onRuntimeChange={(next) => { setRuntime(next); setModel(null); setEffort(null) }}
            onModelChange={setModel} onReasoningEffortChange={setEffort} radioName="board-bot-runtime" />
        </div>
      </Pad></Specimen>
      <Specimen label="Model field" note="Standalone, with an error"><Pad>
        <div style={{ ...panel, ...stack }}>
          <ModelField runtime={claude} value={soloModel} onChange={setSoloModel} />
          <ModelField runtime={claude} value={null} onChange={() => {}} error="Choose a model for this provider." />
        </div>
      </Pad></Specimen>
      <Specimen label="Reasoning effort" note="Standalone"><Pad>
        <div style={panel}>
          <ReasoningEffortField runtime={claude} model="claude-opus-5-5" daemonVersion="0.9.4" value={soloEffort} onChange={setSoloEffort} />
        </div>
      </Pad></Specimen>
    </>
  )
}

function TokenUsageOverviewSpecimen() {
  const [tab, setTab] = useState<"manage" | "usage">("manage")
  const [windowDays, setWindowDays] = useState<UsageWindowDays>(30)
  const makeMockUsage = (
    seed: number,
    scale: number,
    backendId: string,
    model: string,
    activeProfile?: { dailyBaseMins: number; todayMins: number },
  ): BotTokenUsage => ({
    capability: "supported",
    days: Array.from({ length: 30 }, (_, i) => 29 - i).map((offset) => {
      if (offset % 7 === 6) {
        return {
          day: dayKey(offset),
          period: offset === 0 ? "in_progress" as const : "closed" as const,
          metrics: { input: 0, output: 0, cache: 0 },
        }
      }
      const input = Math.round((45_000 + ((offset * seed) % 210_000)) * scale)
      const output = Math.round((11_000 + ((offset * (seed + 713)) % 54_000)) * scale)
      const cache = Math.round((310_000 + ((offset * (seed + 9_401)) % 1_900_000)) * scale)
      const cacheRead = Math.round(cache * 0.88)
      const cacheWrite = cache - cacheRead
      const activeMs = activeProfile
        ? (offset === 0
            ? activeProfile.todayMins * 60_000
            : Math.round((activeProfile.dailyBaseMins + ((offset * (seed % 97)) % Math.max(15, Math.round(activeProfile.dailyBaseMins * 0.45)))) * 60_000))
        : undefined
      return {
        day: dayKey(offset),
        period: offset === 0 ? "in_progress" as const : "closed" as const,
        metrics: { input, output, cache, ...(activeMs !== undefined ? { activeMs } : {}) },
        ...(offset < 14 ? {
          breakdowns: [{ backendId, model, metrics: { input, output, cache, cacheRead, cacheWrite, ...(activeMs !== undefined ? { activeMs } : {}) } }],
        } : {}),
      }
    }),
  })
  const botEvan: BotSummary = {
    ...BOT, id: "demo-evan", name: "Evan You", runtime: "codex-cli", modelName: "gpt-5.3-codex",
    usage: makeMockUsage(12_373, 1.8, "codex-cli", "gpt-5.3-codex", { dailyBaseMins: 260, todayMins: 1_710 }),
  }
  const botClaudette: BotSummary = {
    ...BOT, id: "demo-claudette", name: "Claudette", machineId: "m-box", runtime: "claude", modelName: "claude-sonnet-5",
    usage: makeMockUsage(6_113, 1.15, "claude", "claude-sonnet-5", { dailyBaseMins: 34, todayMins: 95 }),
  }
  const botCecilia: BotSummary = {
    ...BOT, id: "demo-cecilia", name: "Cecilia", machineId: "m-mac", runtime: "claude", modelName: "claude-opus-5-5",
    usage: makeMockUsage(8_419, 0.92, "claude", "claude-opus-5-5", { dailyBaseMins: 12, todayMins: 40 }),
  }
  const botMaia: BotSummary = {
    ...BOT, id: "demo-maia", name: "Maia", machineId: "m-box", runtime: "codex-cli", modelName: "gpt-5.3-codex",
    usage: makeMockUsage(4_903, 0.55, "codex-cli", "gpt-5.3-codex"),
  }
  const botElio: BotSummary = {
    ...BOT, id: "demo-elio", name: "Elio", machineId: "m-mac", runtime: "agy", modelName: "gemini-2.5-pro",
    usage: makeMockUsage(3_109, 0.32, "agy", "gemini-2.5-pro"),
  }
  const botBlair: BotSummary = {
    ...BOT, id: "demo-blair", name: "Blair", machineId: "m-box", runtime: "claude", modelName: "claude-haiku-5-5",
    usage: makeMockUsage(1_907, 0.16, "claude", "claude-haiku-5-5"),
  }
  const extraMacBots: BotSummary[] = [
    ["demo-austina", "Austina", "claude", "claude-opus-4-6", 7_121, 0.84],
    ["demo-elwira", "Elwira", "codex-cli", "gpt-5.4", 5_441, 0.62],
    ["demo-devin", "Devin", "claude", "claude-sonnet-4-6", 4_391, 0.48],
    ["demo-danice", "Danice", "grok", "grok-4.5", 3_821, 0.34],
    ["demo-harriett", "Harriett", "claude", "claude-haiku-4-5", 2_903, 0.24],
    ["demo-rachele", "Rachele", "agy", "gemini-3.1-pro", 2_411, 0.18],
    ["demo-guillemette", "Guillemette", "codex-cli", "gpt-5.4-mini", 1_789, 0.12],
    ["demo-nara", "Nara", "claude", "claude-haiku-5-5", 1_301, 0.08],
    ["demo-milo", "Milo", "cursor-sdk", "auto", 997, 0.05],
  ].map(([id, name, runtime, modelName, seed, scale]) => ({
    ...BOT,
    id: id as string,
    name: name as string,
    machineId: "m-mac",
    runtime: runtime as string,
    modelName: modelName as string,
    usage: makeMockUsage(seed as number, scale as number, runtime as string, modelName as string),
  }))
  const groups = [
    { machineId: "m-mac", machine: MACHINES[0]!, bots: [BOT, botEvan, botCecilia, botElio, ...extraMacBots] },
    { machineId: "m-box", machine: MACHINES[1]!, bots: [botClaudette, botMaia, botBlair] },
  ]
  const machineLabel = (id: string) =>
    id === "m-mac" ? "Gus's MacBook" : "Studio box"

  const botActions = (
    <IconButton
      variant="ghost"
      size="icon"
      tooltip="Bot actions"
      className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <MoreVertical className="size-4" />
    </IconButton>
  )

  return (
    <Specimen label="My Bots & Usage tabs" note="Switch between clean bot rows and dedicated token usage view">
      <Pad>
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2 className="text-xl font-medium text-foreground">My Bots</h2>
              <BotActiveSummary summary={PLAN} />
            </div>
            <Button>Create a bot</Button>
          </div>
          <Tabs
            value={tab}
            onValueChange={(value) => { if (value === "manage" || value === "usage") setTab(value) }}
            className="gap-6"
          >
            <TabsList aria-label="My Bots sections" className="w-fit shrink-0 scrollbar-none group-data-horizontal/tabs:h-auto">
              <TabsTrigger value="manage" data-testid="brand-my-bots-tab-manage" className="min-h-11 px-4 sm:min-h-9">
                <BotIcon aria-hidden="true" className="size-4" />
                Manage
              </TabsTrigger>
              <TabsTrigger value="usage" data-testid="brand-my-bots-tab-usage" className="min-h-11 px-4 sm:min-h-9">
                <BarChart3 aria-hidden="true" className="size-4" />
                Usage
              </TabsTrigger>
            </TabsList>
            <TabsContent value="manage" className="flex flex-col gap-3">
              <div className="flex flex-col gap-1 px-1">
                <div className="flex items-center gap-2">
                  <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
                  <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-xs font-medium text-muted-foreground">Gus&apos;s MacBook</span>
                  <span className="inline-block size-1.5 shrink-0 rounded-full bg-status-online" />
                  <Button variant="ghost" size="sm" className="ml-auto h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground">
                    <RotateCcw className="size-3.5" />
                    Restart all
                  </Button>
                </div>
                <div className="pl-5">
                  <MachineQuotaSummary machineId="m-mac" entries={QUOTA} />
                </div>
              </div>
              <BotCardView bot={BOT} online statusKnown actions={botActions} onClick={() => {}} />
              <BotCardView bot={botEvan} online statusKnown actions={botActions} onClick={() => {}} />
            </TabsContent>
            <TabsContent value="usage" className="flex flex-col">
              <BotTokenUsagePanel
                groups={groups}
                machineName={machineLabel}
                windowDays={windowDays}
                onWindowDaysChange={setWindowDays}
              />
            </TabsContent>
          </Tabs>
        </div>
      </Pad>
    </Specimen>
  )
}

function UsageSpecimens() {
  return (
    <>
      <Specimen label="Token usage skeleton" note="Geometry-matched loading state for Usage tab">
        <Pad>
          <div style={{ maxWidth: 672, width: "100%", margin: "0 auto" }}>
            <BotTokenUsageSkeleton />
          </div>
        </Pad>
      </Specimen>
      <Specimen label="Machine quota" note="Click for details"><Pad>
        <div style={stack}>
          <MachineQuotaSummary machineId="m-mac" entries={QUOTA} />
          <MachineQuotaSummary machineId="m-box" entries={QUOTA_PENDING} />
          <MachineQuotaSummary machineId="m-none" entries={[]} />
        </div>
      </Pad></Specimen>
      <Specimen label="Active bots" note="Hover for the plan"><Pad>
        <div style={stack}>
          <BotActiveSummary summary={PLAN} />
          <BotActiveSummary summary={{ ...PLAN, activeCount: 5, ownedCount: 7 }} isFounder />
          <BotActiveSummary summary={null} />
        </div>
      </Pad></Specimen>
    </>
  )
}

function PiiSpecimen() {
  const bots = ["demo-alli", "demo-cecilia", "demo-claudette"].map((id) => {
    const p = DEMO_PROFILES.get(id)
    return { id, name: p?.name ?? id, image: p?.avatar ?? null }
  })
  const [selected, setSelected] = useState("demo-alli")
  const [plugins, setPlugins] = useState(PII_PLUGINS)
  const [input, setInput] = useState(PII_INPUT)
  const [triggered, setTriggered] = useState<{ id: string; name: string }[] | undefined>(PII_TRIGGERED)
  const name = bots.find((b) => b.id === selected)?.name ?? ""
  const empty = selected === "demo-claudette"
  return (
    <Specimen label="Privacy filters" note="Panel, list, playground. Pick Claudette for the empty list.">
      <div style={{ width: "100%", height: 1080, display: "flex", minHeight: 0 }}>
        <BotPiiPanel bots={bots} selectedId={selected} onSelect={setSelected}>
          <BotPiiWorkspace action={<Button>Add filter with bot</Button>}
            reload={<Button variant="outline">Reload filters</Button>}
            playground={<BotPiiPlayground value={input} onValueChange={(v) => { setInput(v); setTriggered(undefined) }}
              triggeredFilters={triggered} enabledFilterCount={plugins.filter((p) => p.enabled).length}
              pending={false} disabled={empty || selected === "demo-cecilia"} onRun={() => setTriggered(plugins.filter((p) => p.enabled && ((p.id === "email" && /@/.test(input)) || (p.id === "phone" && /\d{3}[ -]\d{3}[ -]\d{4}/.test(input)))).map(({ id, name: pluginName }) => ({ id, name: pluginName })))} />}
          >
            <BotPiiList botName={name} plugins={empty ? [] : plugins} pending={false}
              unavailable={selected === "demo-cecilia" ? "Cecilia's machine is offline. Filters load when it reconnects." : undefined}
              onSetEnabled={(id, enabled) => setPlugins((xs) => xs.map((x) => x.id === id ? { ...x, enabled } : x))}
              onDelete={async (id) => { setPlugins((xs) => xs.filter((x) => x.id !== id)); return true }} />
          </BotPiiWorkspace>
        </BotPiiPanel>
      </div>
    </Specimen>
  )
}

export function AppBotsSpecimens(_props: { mode: "light" | "dark" }) {
  // Heatmaps and relative times depend on the clock; render after mount.
  const mounted = useHydratedClient()
  if (!mounted) return null
  return (
    <Fixtures>
      <Seeded>
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={grid}><SheetLaunchers /></div>
          <div style={grid}><FormFieldSpecimens /></div>
          <TokenUsageOverviewSpecimen />
          <div style={grid}><UsageSpecimens /></div>
          <PiiSpecimen />
        </div>
      </Seeded>
    </Fixtures>
  )
}
