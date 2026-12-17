import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import type {
  BotTriggerRequestPayload,
  BotWebhookDelivery,
  BotWebhookSummary,
} from "@alook/shared"
import {
  BotWebhookFilterBadges,
  BotWebhookFilterFields,
  createWebhookFilterDraft,
} from "../../../web/src/components/community/bots/bot-webhook-filter-fields"
import { BotWebhooksSheet } from "../../../web/src/components/community/bots/bot-webhooks-sheet"
import { Message } from "../../../web/src/components/community/messages/message"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import type { Msg } from "../../../web/src/lib/community/models/message"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"

const BOT = {
  id: "demo-bot-ci",
  name: "Maia",
  image: "avatar:beam:demo-maia",
}

const NOW_ISO = new Date(Date.now() - 2 * 60_000).toISOString()
const FIVE_MIN_AGO = new Date(Date.now() - 5 * 60_000).toISOString()
const EIGHT_MIN_AGO = new Date(Date.now() - 8 * 60_000).toISOString()

const GITHUB_CI_WEBHOOK: BotWebhookSummary = {
  id: "wh_github_ci",
  botId: BOT.id,
  name: "GitHub CI",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  connectionStatus: "connected",
  hasSigningSecret: true,
  hasOutboundCredentials: false,
  accessPolicy: "allowlist",
  allowedSenders: [],
  requireMentionInGroups: true,
  pairingCode: null,
  pairingExpiresAt: null,
  botUsername: null,
  botAccountLabel: null,
  region: null,
  feishuAppId: null,
  machineName: null,
  machineOnline: null,
  daemonLastError: null,
  eventFilter: ["workflow_run.completed"],
  payloadFilter: {
    match: "all",
    rules: [
      { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
      { path: "workflow_run.conclusion", op: "in", value: ["failure", "timed_out"] },
      { path: "workflow_run.head_branch", op: "contains", value: "main" },
      { path: "workflow_run.pull_requests", op: "exists", value: true },
    ],
  },
  coalesce: {
    windowSec: 60,
    keyPath: "workflow_run.name",
  },
  instruction: "Summarize failing jobs and check if main needs a hotfix.",
  enabled: true,
  lastTriggeredAt: NOW_ISO,
  createdAt: "2026-12-10T09:00:00.000Z",
  updatedAt: NOW_ISO,
  lastDelivery: null,
}

const SENTRY_PROD_WEBHOOK: BotWebhookSummary = {
  ...GITHUB_CI_WEBHOOK,
  id: "wh_sentry_prod",
  name: "Sentry Prod",
  provider: "sentry",
  eventFilter: ["issue.created"],
  payloadFilter: {
    match: "any",
    rules: [
      { path: "data.issue.level", op: "eq", value: "fatal" },
      { path: "data.issue.project.slug", op: "not_in", value: ["staging", "preview"] },
    ],
  },
  coalesce: {
    windowSec: 60,
    keyPath: null,
  },
  instruction: "Triage fatal production issues.",
  lastTriggeredAt: FIVE_MIN_AGO,
}

const WEBHOOK_LIST: BotWebhookSummary[] = [SENTRY_PROD_WEBHOOK, GITHUB_CI_WEBHOOK]

const SAMPLE_DELIVERIES: BotWebhookDelivery[] = [
  {
    id: "del_1",
    webhookId: GITHUB_CI_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "workflow_run.completed",
    summary: "alookai/alook: CI failure (main)",
    status: "dispatched",
    lastError: null,
    externalDeliveryId: "gh_ext_1",
    createdAt: NOW_ISO,
    dispatchedAt: NOW_ISO,
  },
  {
    id: "del_2",
    webhookId: GITHUB_CI_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "workflow_run.completed",
    summary: "alookai/alook: Cache Cleanup completed (main)",
    status: "ignored",
    lastError: "payload_filtered",
    externalDeliveryId: "gh_ext_2",
    createdAt: FIVE_MIN_AGO,
    dispatchedAt: null,
  },
  {
    id: "del_3",
    webhookId: GITHUB_CI_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "workflow_run.completed",
    summary: "alookai/alook: CI failure (main) — duplicate inside 60s window",
    status: "ignored",
    lastError: "coalesced",
    externalDeliveryId: "gh_ext_3",
    createdAt: EIGHT_MIN_AGO,
    dispatchedAt: null,
  },
]

const SENTRY_DELIVERIES: BotWebhookDelivery[] = [
  {
    id: "del_sentry_1",
    webhookId: SENTRY_PROD_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "issue.created",
    summary: "Sentry [web-prod] issue.created: TypeError in checkout handler",
    status: "dispatched",
    lastError: null,
    externalDeliveryId: "st_ext_1",
    createdAt: NOW_ISO,
    dispatchedAt: NOW_ISO,
  },
  {
    id: "del_sentry_2",
    webhookId: SENTRY_PROD_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "issue.created",
    summary: "Sentry [staging] issue.created: Deprecation warning",
    status: "ignored",
    lastError: "payload_filtered",
    externalDeliveryId: "st_ext_2",
    createdAt: FIVE_MIN_AGO,
    dispatchedAt: null,
  },
  {
    id: "del_sentry_3",
    webhookId: SENTRY_PROD_WEBHOOK.id,
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    eventType: "issue.created",
    summary: "Sentry [web-prod] issue.created: TypeError in checkout handler",
    status: "ignored",
    lastError: "coalesced",
    externalDeliveryId: "st_ext_3",
    createdAt: EIGHT_MIN_AGO,
    dispatchedAt: null,
  },
]

const WEBHOOK_MSW_HANDLERS = [
  http.get("*/api/community/bots/:botId/webhooks", () =>
    communityJson({ webhooks: WEBHOOK_LIST }),
  ),
  http.get("*/api/community/bots/:botId/webhooks/:webhookId/deliveries", ({ params }) =>
    communityJson({
      deliveries:
        params.webhookId === SENTRY_PROD_WEBHOOK.id ? SENTRY_DELIVERIES : SAMPLE_DELIVERIES,
    }),
  ),
  ...previewNetworkHandlers,
]

const CREATE_APPROVAL_REQUEST: BotTriggerRequestPayload = {
  requestId: "btr_payload_create_1",
  status: "pending",
  requesterId: "demo-maia",
  ownerUserId: "demo-gus",
  createdAt: NOW_ISO,
  resolvedAt: null,
  action: "create",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "GitHub CI",
  reason:
    "Watch failed main CI runs without getting woken by Cache Cleanup or retry bursts.",
  create: {
    name: "GitHub CI",
    eventFilter: ["workflow_run.completed"],
    payloadFilter: GITHUB_CI_WEBHOOK.payloadFilter,
    coalesce: GITHUB_CI_WEBHOOK.coalesce,
    instruction: "Summarize failing jobs and link the failed step logs.",
  },
  result: null,
}

const UPDATE_CLEAR_APPROVAL_REQUEST: BotTriggerRequestPayload = {
  requestId: "btr_payload_update_1",
  status: "pending",
  requesterId: "demo-maia",
  ownerUserId: "demo-gus",
  createdAt: FIVE_MIN_AGO,
  resolvedAt: null,
  action: "update",
  provider: "sentry",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: SENTRY_PROD_WEBHOOK.id,
  targetName: "Sentry Prod",
  reason:
    "Temporarily accept every Sentry issue event without payload rules or cooldown while debugging the release.",
  update: {
    payloadFilter: null,
    coalesce: null,
  },
  result: null,
}

const DM_CREATE_MSG: Msg & { grouped: boolean } = {
  id: "msg_trigger_create_1",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Maia",
  createdAt: NOW_ISO,
  content: "",
  botTrigger: CREATE_APPROVAL_REQUEST,
}

const DM_UPDATE_MSG: Msg & { grouped: boolean } = {
  id: "msg_trigger_update_1",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Maia",
  createdAt: FIVE_MIN_AGO,
  content: "",
  botTrigger: UPDATE_CLEAR_APPROVAL_REQUEST,
}

function FilterFieldsShowcase() {
  const [eventFilterText, setEventFilterText] = useState("workflow_run.completed")
  const [draft, setDraft] = useState(() => createWebhookFilterDraft(GITHUB_CI_WEBHOOK))

  return (
    <Fixtures accountId="demo-gus">
      <div className="mx-auto w-full max-w-lg space-y-5 bg-background p-4 text-foreground sm:p-6">
        <div className="space-y-1.5 rounded-xl border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground">List row filter pills</p>
          <BotWebhookFilterBadges webhook={SENTRY_PROD_WEBHOOK} />
        </div>
        <div className="rounded-xl border border-border bg-card p-4 sm:p-5">
          <BotWebhookFilterFields
            provider="github"
            eventFilterText={eventFilterText}
            onEventFilterChange={setEventFilterText}
            draft={draft}
            onChange={setDraft}
            disabled={false}
          />
        </div>
      </div>
    </Fixtures>
  )
}

function ApprovalCardsShowcase() {
  return (
    <Fixtures accountId="demo-gus">
      <div className="mx-auto w-full max-w-2xl bg-background px-2 py-4 text-foreground sm:px-6 sm:py-6">
        <div className="space-y-4">
          <Message
            m={DM_CREATE_MSG}
            viewerUserId="demo-gus"
            onOpenThread={() => {}}
            onReply={() => {}}
            onCopy={() => {}}
          />
          <Message
            m={DM_UPDATE_MSG}
            viewerUserId="demo-gus"
            onOpenThread={() => {}}
            onReply={() => {}}
            onCopy={() => {}}
          />
        </div>
      </div>
    </Fixtures>
  )
}

function InteractiveWebhooksSheetDemo() {
  const [open, setOpen] = useState(true)
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-6">
        <BotWebhooksSheet bot={BOT} open={open} onOpenChange={setOpen} />
      </div>
    </Fixtures>
  )
}

const meta: Meta<typeof FilterFieldsShowcase> = {
  title: "Web/Business/Bot Webhook Payload Filter",
  component: FilterFieldsShowcase,
  parameters: {
    layout: "fullscreen",
    msw: {
      handlers: WEBHOOK_MSW_HANDLERS,
    },
  },
}

export default meta
type Story = StoryObj<typeof meta>

export const FilterFieldsLight: Story = {
  render: () => <FilterFieldsShowcase />,
}

export const FilterFieldsDark: Story = {
  globals: { theme: "dark" },
  render: () => <FilterFieldsShowcase />,
}

export const ApprovalCardLight: Story = {
  render: () => <ApprovalCardsShowcase />,
}

export const ApprovalCardDark: Story = {
  globals: { theme: "dark" },
  render: () => <ApprovalCardsShowcase />,
}

export const InteractiveSheet: Story = {
  render: () => <InteractiveWebhooksSheetDemo />,
}
