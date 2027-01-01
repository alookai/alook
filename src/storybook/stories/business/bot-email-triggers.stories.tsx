import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import { http } from "msw"
import type { BotTriggerCategory, BotTriggerRequestPayload, BotWebhookDelivery, BotWebhookSummary, EmailSendApprovalEmbed } from "@alook/shared"
import { AgentAvatar } from "@/components/avatar"
import { BotTriggerForm } from "@/components/community/bots/bot-trigger-form"
import { BotTriggerProviderChooser } from "@/components/community/bots/bot-trigger-provider-chooser"
import { BotTriggerHistoryList, BotTriggersListPanel } from "@/components/community/bots/bot-triggers-list-panel"
import { BotWebhooksSheet, type BotWebhooksSheetInitialView } from "@/components/community/bots/bot-webhooks-sheet"
import { Message } from "@/components/community/messages/message"
import { EmailSendApprovalCard } from "@/components/community/social/email-send-approval-card"
import type { Msg } from "@/lib/community/models/message"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { communityJson } from "../../preview/community-response"
import { previewNetworkHandlers } from "../../preview/network"

const BOT = { id: "demo-bot-email", name: "Maia", image: "avatar:beam:demo-maia" }
const T3M = new Date(Date.now() - 3 * 60_000).toISOString()
const T12M = new Date(Date.now() - 12 * 60_000).toISOString()
const T30M = new Date(Date.now() - 30 * 60_000).toISOString()

const BASE_TRIGGER: BotWebhookSummary = {
  id: "wh_tg_1", botId: BOT.id, name: "Telegram", provider: "telegram", category: "im", transport: "cloud_webhook",
  connectionStatus: "connected", hasSigningSecret: true, hasOutboundCredentials: true, accessPolicy: "allowlist",
  allowedSenders: ["tg_owner_1"], requireMentionInGroups: true, pairingCode: null, pairingExpiresAt: null,
  botUsername: "maia_alook_bot", botAccountLabel: null, region: null, feishuAppId: null, machineName: null,
  machineOnline: null, daemonLastError: null, eventFilter: null, payloadFilter: null, coalesce: null, instruction: "",
  enabled: true, lastTriggeredAt: T12M, createdAt: "2026-12-10T09:00:00.000Z", updatedAt: T12M, lastDelivery: null,
}

const GMAIL_TRIGGER: BotWebhookSummary = {
  ...BASE_TRIGGER, id: "wh_gmail_work", name: "Work Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
  hasSigningSecret: false, hasOutboundCredentials: false, allowedSenders: ["gus@gmail.com"], requireMentionInGroups: false,
  botUsername: null, botAccountLabel: "gus@gmail.com", machineName: "MacBook Pro", machineOnline: true,
  accountEmail: "gus@gmail.com", folderOrLabel: "INBOX", outboundPolicy: "approval_required", readScope: "allowed_senders",
  lastTriggeredAt: T3M, createdAt: "2026-12-20T09:00:00.000Z", updatedAt: T3M,
}

const GITHUB_TRIGGER: BotWebhookSummary = {
  ...BASE_TRIGGER, id: "wh_github_1", name: "GitHub CI", provider: "github", category: "webhook",
  hasOutboundCredentials: false, botUsername: null, allowedSenders: [],
}

const STRIPE_TRIGGER: BotWebhookSummary = {
  ...GITHUB_TRIGGER, id: "wh_stripe_1", name: "Stripe Billing", provider: "stripe",
  hasSigningSecret: true,
}

const EMAIL_DELIVERIES: BotWebhookDelivery[] = [
  { id: "del_em_1", webhookId: GMAIL_TRIGGER.id, direction: "inbound", senderId: "gus@gmail.com", senderLabel: "gus@gmail.com", chatLabel: "Inbox", eventType: "email.received", summary: "Re: Q2 launch checklist — Please summarize the open blockers before noon.", status: "dispatched", lastError: null, externalDeliveryId: "msg_1", createdAt: T3M, dispatchedAt: T3M },
  { id: "del_em_2", webhookId: GMAIL_TRIGGER.id, direction: "outbound", senderId: "alex@acme.com", senderLabel: "To alex@acme.com", chatLabel: "Draft reply", eventType: "email.send", summary: "Re: Q2 launch checklist — Here are the 3 remaining release items…", status: "pending", lastError: null, externalDeliveryId: null, createdAt: T12M, dispatchedAt: null },
  { id: "del_em_3", webhookId: GMAIL_TRIGGER.id, direction: "inbound", senderId: "billing@vendor.io", senderLabel: "billing@vendor.io", chatLabel: "Inbox", eventType: "email.received", summary: "Invoice #4821 for December workspace seats is ready", status: "blocked", lastError: "sender_not_allowed", externalDeliveryId: "msg_3", createdAt: T30M, dispatchedAt: null },
]

const EMAIL_MSW_HANDLERS = [
  http.get("*/api/community/bots/:botId/webhooks", () =>
    communityJson({ webhooks: [BASE_TRIGGER, GMAIL_TRIGGER, GITHUB_TRIGGER, STRIPE_TRIGGER], gmailOAuthEnabled: true }),
  ),
  http.get("*/api/community/bots/:botId/webhooks/:webhookId/deliveries", () => communityJson({ deliveries: EMAIL_DELIVERIES })),
  http.post("*/api/community/bots/:botId/webhooks/:webhookId/allow-sender", () => communityJson({ webhook: { ...GMAIL_TRIGGER, allowedSenders: [...GMAIL_TRIGGER.allowedSenders, "billing@vendor.io"] } })),
  http.post("*/api/community/bots/:botId/triggers/:triggerId/email/connect", () => communityJson({ ok: true, accountEmail: "gus@gmail.com", status: "connected" })),
  http.post("*/api/community/bots/:botId/email-approvals/:approvalId/decide", () => communityJson({ ok: true, status: "approved", messageId: "<sent_1@mail.gmail.com>" })),
  ...previewNetworkHandlers,
]

function SheetFrame({ title = "Triggers", children }: { title?: string; children: React.ReactNode }) {
  return (
    <div className="flex w-full flex-col overflow-hidden rounded-2xl border border-border/80 bg-background text-foreground shadow-sm">
      <div className="border-b border-border/60 px-5 py-4">
        <div className="font-heading text-lg leading-tight font-semibold tracking-tight">{title}</div>
        <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
          <AgentAvatar name={BOT.name} avatarUrl={BOT.image} seed={BOT.id} size={24} />
          <span className="min-w-0 truncate">{BOT.name}</span>
        </div>
      </div>
      <div className="flex flex-col gap-5 p-5">{children}</div>
    </div>
  )
}

function TriggersAndChooserShowcase() {
  const [activeTab, setActiveTab] = useState<BotTriggerCategory>("email")
  const [allowedSenders, setAllowedSenders] = useState<string[]>(GMAIL_TRIGGER.allowedSenders)
  const gmailTrigger = { ...GMAIL_TRIGGER, allowedSenders }
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto grid max-w-240 grid-cols-1 items-start gap-6 lg:grid-cols-2">
          <SheetFrame>
            <BotTriggersListPanel
              botName={BOT.name} activeTab={activeTab} imTriggers={[BASE_TRIGGER]}
              emailTriggers={[gmailTrigger]} webhookTriggers={[GITHUB_TRIGGER]} expandedDeliveriesId={gmailTrigger.id}
              renderHistory={(webhook) => (
                <BotTriggerHistoryList
                  webhook={webhook} deliveries={EMAIL_DELIVERIES}
                  onAllowSender={(_, senderId) => setAllowedSenders((prev) => (prev.includes(senderId) ? prev : [...prev, senderId]))}
                />
              )}
              actions={{ onTabChange: setActiveTab }}
            />
          </SheetFrame>
          <SheetFrame>
            <BotTriggerProviderChooser category="email" canGoBack onSelect={() => {}} onCancel={() => {}} />
          </SheetFrame>
        </div>
      </div>
    </Fixtures>
  )
}

function ConnectGmailFormShowcase() {
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto w-full max-w-115">
          <SheetFrame>
            <BotTriggerForm
              botName={BOT.name}
              provider="gmail"
              pending={false}
              onChangeProvider={() => {}}
              onCancel={() => {}}
              onSubmitCreate={async () => {}}
            />
          </SheetFrame>
        </div>
      </div>
    </Fixtures>
  )
}

const REQ_PENDING: BotTriggerRequestPayload = {
  requestId: "btr_email_create_1", status: "pending", requesterId: "demo-alli", ownerUserId: "demo-gus",
  createdAt: T3M, resolvedAt: null, action: "create", provider: "gmail", category: "email", transport: "daemon_poll",
  targetTriggerId: null, targetName: "Work Gmail",
  reason: "Watch your work Gmail inbox for priority threads, save drafts, and ask your permission before sending any reply.",
  create: { name: "Work Gmail", accountEmail: "gus@gmail.com", folderOrLabel: "INBOX", outboundPolicy: "approval_required", readScope: "allowed_senders", allowedSenders: ["gus@gmail.com"], instruction: "Summarize urgent emails and wait for my OK before sending any reply." },
  result: null,
}

const REQ_APPROVED: BotTriggerRequestPayload = {
  ...REQ_PENDING, requestId: "btr_email_create_2", status: "approved", createdAt: T30M, resolvedAt: T12M,
  result: { triggerId: GMAIL_TRIGGER.id, name: "Work Gmail", provider: "gmail", category: "email", transport: "daemon_poll", connectionStatus: "connected", accountEmail: "gus@gmail.com", machineName: "MacBook Pro", outboundPolicy: "approval_required" },
}

const REQ_DECLINED: BotTriggerRequestPayload = {
  ...REQ_PENDING, requestId: "btr_email_create_3", status: "declined", targetName: "Personal Gmail",
  reason: "Also connect your personal Gmail inbox to triage newsletters automatically.", createdAt: T30M, resolvedAt: T12M, result: null,
}

const makeTriggerMsg = (id: string, createdAt: string, botTrigger: BotTriggerRequestPayload): Msg & { grouped: boolean } => ({
  id, type: "chat", grouped: false, authorId: "demo-alli", authorName: "Maia", createdAt, content: "", botTrigger,
})

const EXPIRES_SOON = new Date(Date.now() + 25 * 60_000).toISOString()
const DIGEST = "a".repeat(64)

const SEND_PENDING: EmailSendApprovalEmbed = {
  kind: "email_send_approval", botId: BOT.id, approvalId: "appr_email_send_1", triggerId: GMAIL_TRIGGER.id,
  accountEmail: "gus@gmail.com", digest: DIGEST, expiresAt: EXPIRES_SOON, status: "pending", decidedAt: null,
  summary: {
    to: ["alex@acme.com"], cc: ["ops@acme.com"], bcc: [], subject: "Re: Q2 launch checklist",
    attachmentCount: 2,
    attachments: [
      { filename: "q2-launch-checklist.pdf", contentType: "application/pdf", size: 145_408 },
      { filename: "rollout-timeline.csv", contentType: "text/csv", size: 18_432 },
    ],
    snippet: "Hi Alex, Here are the 3 remaining launch items we verified this morning: 1. iOS TestFlight build uploaded and ready for internal QA. 2. Billing webhook retries verified on staging. 3. Updated rollout timeline attached below. Let us know if Thursday 10am works for the final sign-off…",
    bodyTruncated: true, bodyCharLength: 2_450,
  },
}

const SEND_SENT: EmailSendApprovalEmbed = {
  ...SEND_PENDING, approvalId: "appr_email_send_2", status: "approved", decidedAt: T3M,
  summary: {
    to: ["alex@acme.com"], cc: [], bcc: [], subject: "Weekly investor metrics snapshot",
    attachmentCount: 1,
    attachments: [{ filename: "weekly-metrics.pdf", contentType: "application/pdf", size: 224_000 }],
    snippet: "Hi team, Attached is this week's active usage and reliability summary. All targets are green.",
    bodyTruncated: false, bodyCharLength: 94,
  },
}

const SEND_DECLINED: EmailSendApprovalEmbed = {
  ...SEND_PENDING, approvalId: "appr_email_send_3", status: "rejected", decidedAt: T12M,
  summary: {
    to: ["billing@vendor.io"], cc: [], bcc: [], subject: "Re: Invoice #4821 renewal",
    attachmentCount: 0, attachments: [],
    snippet: "Hi billing team, please go ahead and renew all 40 seats for next quarter.",
    bodyTruncated: false, bodyCharLength: 73,
  },
}

function DmBubble({ timeLabel, children }: { timeLabel: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-2 py-2">
      <AgentAvatar name={BOT.name} avatarUrl={BOT.image} seed={BOT.id} size={36} />
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-semibold text-foreground">{BOT.name}</span>
          <span className="text-xs text-muted-foreground">{timeLabel}</span>
        </div>
        {children}
      </div>
    </div>
  )
}

function BotEmailRequestCardsShowcase() {
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto grid max-w-240 grid-cols-1 items-start gap-6 lg:grid-cols-2">
          <div className="space-y-2 rounded-2xl border border-border/70 bg-background p-2 sm:p-4">
            <Message m={makeTriggerMsg("msg_email_req_pending", T3M, REQ_PENDING)} viewerUserId="demo-gus" onOpenThread={() => {}} onReply={() => {}} onCopy={() => {}} />
          </div>
          <div className="space-y-4 rounded-2xl border border-border/70 bg-background p-2 sm:p-4">
            <Message m={makeTriggerMsg("msg_email_req_approved", T12M, REQ_APPROVED)} viewerUserId="demo-gus" onOpenThread={() => {}} onReply={() => {}} onCopy={() => {}} />
            <Message m={makeTriggerMsg("msg_email_req_declined", T30M, REQ_DECLINED)} viewerUserId="demo-gus" onOpenThread={() => {}} onReply={() => {}} onCopy={() => {}} />
          </div>
        </div>
      </div>
    </Fixtures>
  )
}

function EmailSendApprovalCardsShowcase() {
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
        <div className="mx-auto grid max-w-240 grid-cols-1 items-start gap-6 lg:grid-cols-2">
          <div className="rounded-2xl border border-border/70 bg-background p-2 sm:p-4">
            <DmBubble timeLabel="Just now"><EmailSendApprovalCard embed={SEND_PENDING} botName={BOT.name} canDecide /></DmBubble>
          </div>
          <div className="space-y-4 rounded-2xl border border-border/70 bg-background p-2 sm:p-4">
            <DmBubble timeLabel="3m ago"><EmailSendApprovalCard embed={SEND_SENT} botName={BOT.name} canDecide={false} /></DmBubble>
            <DmBubble timeLabel="12m ago"><EmailSendApprovalCard embed={SEND_DECLINED} botName={BOT.name} canDecide={false} /></DmBubble>
          </div>
        </div>
      </div>
    </Fixtures>
  )
}

function InteractiveEmailSheetDemo({ initialView }: { initialView?: BotWebhooksSheetInitialView }) {
  const [open, setOpen] = useState(true)
  return (
    <Fixtures accountId="demo-gus">
      <div className="min-h-screen bg-background p-6">
        <BotWebhooksSheet bot={BOT} open={open} onOpenChange={setOpen} initialView={initialView} />
      </div>
    </Fixtures>
  )
}

const meta: Meta<typeof TriggersAndChooserShowcase> = {
  title: "Web/Business/Bot Email Triggers",
  component: TriggersAndChooserShowcase,
  parameters: { layout: "fullscreen", msw: { handlers: EMAIL_MSW_HANDLERS } },
}

export default meta
type Story = StoryObj<typeof meta>

async function assertIntrinsicTriggersTabs(canvasElement: HTMLElement, expectedTheme: "light" | "dark") {
  await expect(document.documentElement.getAttribute("data-tn-mode")).toBe(expectedTheme)
  await waitFor(async () => {
    const tabsList = canvasElement.querySelector<HTMLElement>('[data-slot="tabs-list"]')
    if (!tabsList) throw new Error("Waiting for BotTriggersListPanel TabsList")
    await expect(tabsList.className).not.toMatch(/\b(?:w-full|min-w-full)\b/)
    const parent = tabsList.parentElement!
    await expect(tabsList.getBoundingClientRect().width).toBeLessThan(parent.getBoundingClientRect().width - 8)
  })
}

export const TriggersAndChooserLight: Story = {
  render: () => <TriggersAndChooserShowcase />,
  play: async ({ canvasElement }) => assertIntrinsicTriggersTabs(canvasElement, "light"),
}
export const TriggersAndChooserDark: Story = {
  globals: { theme: "dark" },
  render: () => <TriggersAndChooserShowcase />,
  play: async ({ canvasElement }) => assertIntrinsicTriggersTabs(canvasElement, "dark"),
}
export const ConnectGmailLight: Story = { render: () => <ConnectGmailFormShowcase /> }
export const ConnectGmailDark: Story = { globals: { theme: "dark" }, render: () => <ConnectGmailFormShowcase /> }
export const BotEmailRequestCardsLight: Story = { render: () => <BotEmailRequestCardsShowcase /> }
export const BotEmailRequestCardsDark: Story = { globals: { theme: "dark" }, render: () => <BotEmailRequestCardsShowcase /> }
export const EmailSendApprovalCardsLight: Story = { render: () => <EmailSendApprovalCardsShowcase /> }
export const EmailSendApprovalCardsDark: Story = { globals: { theme: "dark" }, render: () => <EmailSendApprovalCardsShowcase /> }
const GMAIL_ALEX_CONNECTED: BotWebhookSummary = {
  ...GMAIL_TRIGGER,
  id: "wh_gmail_alex",
  name: "Gmail",
  accountEmail: "alex@gmail.com",
  botAccountLabel: "alex@gmail.com",
  allowedSenders: [],
  folderOrLabel: "INBOX",
  readScope: "folder",
  connectionStatus: "connected",
  authType: "oauth",
}

const GMAIL_ALEX_EXPIRED: BotWebhookSummary = {
  ...GMAIL_ALEX_CONNECTED,
  id: "wh_gmail_alex_expired",
  connectionStatus: "session_expired",
}

const GMAIL_ALEX_LEGACY: BotWebhookSummary = {
  ...GMAIL_ALEX_CONNECTED,
  id: "wh_gmail_alex_legacy",
  authType: "app_password",
}

export const InteractiveSheet: Story = { render: () => <InteractiveEmailSheetDemo /> }
export const GmailState1FirstConnect: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "create", provider: "gmail" }} />,
}
export const GmailState2Connected: Story = {
  render: () => (
    <InteractiveEmailSheetDemo
      initialView={{ kind: "edit", webhook: GMAIL_ALEX_CONNECTED, emailConnectionState: "connected" }}
    />
  ),
}
export const GmailState2ConnectedExpandedFilters: Story = {
  render: () => (
    <InteractiveEmailSheetDemo
      initialView={{
        kind: "edit",
        webhook: GMAIL_ALEX_CONNECTED,
        emailConnectionState: "connected",
        defaultFiltersOpen: true,
      }}
    />
  ),
}
export const GmailState3SignInExpired: Story = {
  render: () => (
    <InteractiveEmailSheetDemo
      initialView={{ kind: "edit", webhook: GMAIL_ALEX_EXPIRED, emailConnectionState: "expired" }}
    />
  ),
}
export const GmailState4LegacyAppPassword: Story = {
  render: () => (
    <InteractiveEmailSheetDemo
      initialView={{ kind: "edit", webhook: GMAIL_ALEX_LEGACY, emailConnectionState: "legacy_connected" }}
    />
  ),
}
export const GmailEditConnected: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "edit", webhook: GMAIL_TRIGGER }} />,
}
export const GmailEditExpandedFilters: Story = {
  render: () => (
    <InteractiveEmailSheetDemo
      initialView={{ kind: "edit", webhook: GMAIL_TRIGGER, defaultFiltersOpen: true }}
    />
  ),
}
export const TriggerChooserApps: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "choose", category: "webhook" }} />,
}
export const ImCreateTelegram: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "create", provider: "telegram" }} />,
}
export const ImEditTelegram: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "edit", webhook: BASE_TRIGGER }} />,
}
export const WebhookCreateGitHub: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "create", provider: "github" }} />,
}
export const WebhookEditStripe: Story = {
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "edit", webhook: STRIPE_TRIGGER }} />,
}
export const GmailEditMobile: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "edit", webhook: GMAIL_TRIGGER }} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  },
}
export const WebhookCreateGitHubMobile: Story = {
  globals: { viewport: { value: "mobile1" } },
  render: () => <InteractiveEmailSheetDemo initialView={{ kind: "create", provider: "github" }} />,
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
  },
}
