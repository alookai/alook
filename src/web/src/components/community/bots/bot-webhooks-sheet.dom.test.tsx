import React, { StrictMode, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import {
  BOT_WEBHOOK_MAX_PER_BOT,
  type BotImQrStatusResponse,
  type BotWebhookDelivery,
  type BotWebhookSummary,
} from "@alook/shared"

const mocks = vi.hoisted(() => ({
  webhooks: [] as BotWebhookSummary[],
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
  createWebhook: vi.fn(),
  updateWebhook: vi.fn(),
  deleteWebhook: vi.fn(),
  testWebhook: vi.fn(),
  allowSender: vi.fn(),
  startImQr: vi.fn(),
  connectEmail: vi.fn(),
  startingQrTriggerId: null as string | null,
  updating: false,
  connectingEmail: false,
  qrState: null as BotImQrStatusResponse | null,
  imQrStatusCalls: [] as Array<[string, string | null, boolean]>,
  deliveries: [] as BotWebhookDelivery[],
  deliveriesPending: false,
  deliveriesError: false,
  deliveriesRefetch: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  startBotChat: vi.fn(),
  startBotChatPending: false,
  routerPush: vi.fn(),
  cancelPendingNavigation: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  isTauri: false,
  gmailOAuthEnabled: true,
  openExternalLink: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/mode")>()
  return { ...actual, isTauri: () => mocks.isTauri }
})

vi.mock("@/lib/external-link", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/external-link")>()
  return { ...actual, openExternalLink: (...args: unknown[]) => mocks.openExternalLink(...args) }
})

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}))

vi.mock("@/hooks/community/use-bot-webhooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-bot-webhooks")>()
  return {
    ...actual,
    useBotWebhooks: () => ({
      data: (mocks.isPending || mocks.isError) && mocks.webhooks.length === 0
        ? undefined
        : { webhooks: mocks.webhooks, gmailOAuthEnabled: mocks.gmailOAuthEnabled },
      webhooks: mocks.webhooks,
      gmailOAuthEnabled: mocks.gmailOAuthEnabled,
    isPending: mocks.isPending,
    isError: mocks.isError,
    isFetching: mocks.isFetching,
    refetch: mocks.refetch,
    createWebhook: mocks.createWebhook,
    updateWebhook: mocks.updateWebhook,
    deleteWebhook: mocks.deleteWebhook,
    testWebhook: mocks.testWebhook,
    allowSender: mocks.allowSender,
    startImQr: mocks.startImQr,
    connectEmail: mocks.connectEmail,
    creating: false,
    updating: mocks.updating,
    deleting: false,
    testing: false,
    connectingEmail: mocks.connectingEmail,
    testingWebhookId: null,
    togglingWebhookId: null,
    allowingSenderKey: null,
    startingQrTriggerId: mocks.startingQrTriggerId,
    pending: false,
    capture: () => Object.assign(() => {}, { signal: new AbortController().signal }),
  }),
  useBotWebhookDeliveries: () => ({
    data: mocks.deliveriesPending ? undefined : { deliveries: mocks.deliveries },
    deliveries: mocks.deliveries,
    isPending: mocks.deliveriesPending,
    isError: mocks.deliveriesError,
    isFetching: false,
    refetch: mocks.deliveriesRefetch,
  }),
  useBotImQrStatus: (botId: string, triggerId: string | null, open: boolean) => {
    mocks.imQrStatusCalls.push([botId, triggerId, open])
    return {
      data: mocks.qrState ?? undefined,
      qrState: mocks.qrState,
      isPending: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    }
  },
  }
})

vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({
    capture: () => Object.assign(() => {}, { signal: new AbortController().signal }),
  }),
}))

vi.mock("@/hooks/community/use-start-bot-chat", () => ({
  useStartBotChat: () => ({
    start: mocks.startBotChat,
    pending: mocks.startBotChatPending,
  }),
}))

vi.mock("@/contexts/community/module-route", () => ({
  useCommunityRouter: () => ({
    push: mocks.routerPush,
    replace: vi.fn(),
  }),
}))

vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({
    cancelPendingNavigation: mocks.cancelPendingNavigation,
  }),
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => mocks.trackAnalyticsEvent(...args),
}))

vi.mock("../shell/community-sheet", () => ({
  CommunitySheet: ({
    children,
    title,
    description,
    contentTestId,
  }: React.PropsWithChildren<{ title: React.ReactNode; description?: React.ReactNode; contentTestId?: string }>) => (
    <div data-testid={contentTestId}>
      <h2>{title}</h2>
      <div>{description}</div>
      {children}
    </div>
  ),
}))

vi.mock("@/components/avatar", () => ({
  AgentAvatar: ({ name, seed }: { name: string; seed: string }) => (
    <span data-avatar-name={name} data-avatar-seed={seed} />
  ),
}))

vi.mock("@/components/ui/confirm-dialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean
    title: string
    description: string
    confirmLabel?: string
    onConfirm: () => void
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        <p>{title}</p>
        <p>{description}</p>
        <button type="button" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
        <button type="button" data-confirm-action="true" onClick={onConfirm}>
          {confirmLabel ?? "Confirm"}
        </button>
      </div>
    ) : null,
  UnsavedChangesDialog: ({
    open,
    onKeepEditing,
    onDiscard,
  }: {
    open: boolean
    onKeepEditing: () => void
    onDiscard: () => void
  }) =>
    open ? (
      <div role="dialog" aria-label="Discard unsaved changes?">
        <p>Discard unsaved changes?</p>
        <button type="button" onClick={onKeepEditing}>
          Keep editing
        </button>
        <button type="button" onClick={onDiscard}>
          Discard
        </button>
      </div>
    ) : null,
}))

import { useGmailOAuthHandoff } from "@/hooks/community/use-bot-webhooks"
import { BotTriggerProviderChooser } from "./bot-trigger-provider-chooser"
import { BotWebhooksSheet } from "./bot-webhooks-sheet"

const webhookItem = (overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary => ({
  id: "wh_1",
  botId: "bot_1",
  name: "alook CI",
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
  machineName: "MacBook Pro",
  machineOnline: true,
  daemonLastError: null,
  eventFilter: null,
  payloadFilter: null,
  coalesce: null,
  instruction: "",
  enabled: true,
  lastTriggeredAt: "2026-11-27T08:00:00.000Z",
  createdAt: "2026-11-27T07:00:00.000Z",
  updatedAt: "2026-11-27T07:00:00.000Z",
  lastDelivery: {
    id: "whd_0",
    direction: "inbound",
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    status: "dispatched",
    eventType: "workflow_run.completed",
    summary: "alookai/alook: CI failure (#1488)",
    lastError: null,
    createdAt: "2026-11-27T08:00:00.000Z",
  },
  ...overrides,
})

const imItem = (overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary =>
  webhookItem({
    id: "im_1",
    name: "Telegram",
    provider: "telegram",
    category: "im",
    transport: "cloud_webhook",
    connectionStatus: "connected",
    hasSigningSecret: true,
    hasOutboundCredentials: true,
    botUsername: "evan_bot",
    lastDelivery: null,
    ...overrides,
  })

const deliveryItem = (
  overrides: Partial<BotWebhookDelivery> & { id: string; webhookId: string; eventType: string; summary: string },
): BotWebhookDelivery => ({
  direction: "inbound",
  senderId: null,
  senderLabel: null,
  chatLabel: null,
  status: "ignored",
  lastError: null,
  externalDeliveryId: null,
  createdAt: "2026-11-27T08:05:00.000Z",
  dispatchedAt: null,
  ...overrides,
})

const EVAN_BOT = { id: "bot_1", name: "Evan", image: null }
const renderSheet = (
  bot: { id: string; name: string; image: string | null } = EVAN_BOT,
  onOpenChange: (open: boolean) => void = () => {},
) => {
  const view = render(<BotWebhooksSheet bot={bot} open onOpenChange={onOpenChange} />)
  return {
    ...view,
    rerenderSheet: (nextBot = bot, nextOnOpenChange = onOpenChange) =>
      view.rerender(<BotWebhooksSheet bot={nextBot} open onOpenChange={nextOnOpenChange} />),
  }
}

describe("BotWebhooksSheet", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.webhooks = []
    mocks.isPending = false
    mocks.isError = false
    mocks.isFetching = false
    mocks.startingQrTriggerId = null
    mocks.updating = false
    mocks.qrState = null
    mocks.imQrStatusCalls = []
    mocks.deliveries = []
    mocks.deliveriesPending = false
    mocks.deliveriesError = false
    mocks.startBotChatPending = false
    mocks.isTauri = false
    mocks.gmailOAuthEnabled = true
  })

  it("renders Triggers dual tabs (IM | Webhooks), separates Slack into IM, and supports GitHub webhook creation", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    const created = webhookItem({ id: "wh_new", name: "Repo CI", provider: "github" })
    mocks.createWebhook.mockResolvedValue({
      webhook: created,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_secret_123",
      signingSecret: "whsec_abc123",
    })

    const view = renderSheet()

    expect(view.getByText("Triggers")).toBeInTheDocument()
    expect(view.getByTestId(tid.botTriggersTab("im"))).toHaveAttribute("aria-selected", "true")
    expect(view.getByTestId(tid.botTriggersTab("im"))).toHaveTextContent("Messaging")
    expect(view.getByText("Connect a messaging platform")).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("telegram"))).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    expect(view.getByText("Connect an app")).toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhooksCreateOpen)).not.toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhookProviderSelect("slack"))).not.toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhookProviderSelect("telegram"))).not.toBeInTheDocument()
    const githubBtn = view.getByTestId(tid.botWebhookProviderSelect("github"))
    const genericBtn = view.getByTestId(tid.botWebhookProviderSelect("generic"))
    expect(githubBtn).toHaveClass("stagger-fade")
    expect(githubBtn.compareDocumentPosition(genericBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(view.getByRole("button", { name: /More apps/i }))
    const openaiBtn = view.getByTestId(tid.botWebhookProviderSelect("openai"))
    const cloudflareBtn = view.getByTestId(tid.botWebhookProviderSelect("cloudflare"))
    expect(openaiBtn).toHaveClass("stagger-fade")
    expect(openaiBtn.compareDocumentPosition(genericBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(cloudflareBtn.compareDocumentPosition(genericBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(genericBtn)
    expect(view.getByText("New Custom app trigger")).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookRequireSecret)).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("github")))

    expect(view.getByText("New GitHub trigger")).toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhookRequireSecret)).not.toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    expect(view.getByTestId(tid.botWebhookNameInput)).toHaveValue("GitHub")

    fireEvent.change(view.getByTestId(tid.botWebhookNameInput), { target: { value: "Repo CI" } })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(mocks.createWebhook).toHaveBeenCalledWith({
      name: "Repo CI",
      provider: "github",
      instruction: "",
      eventFilter: null,
    })
    expect(view.getByTestId(tid.botWebhookUrlValue)).toHaveValue("https://alook.ai/api/webhooks/bot/tok_secret_123")
    expect(view.getByTestId(tid.botWebhookSecretValue)).toHaveValue("whsec_abc123")
    expect(view.getByText("Connect in GitHub")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Copy Trigger link" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://alook.ai/api/webhooks/bot/tok_secret_123"))

    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "I've saved them" }))
    expect(view.queryByTestId(tid.botWebhookCredentialsPanel)).not.toBeInTheDocument()
  })

  it("supports external-key webhook platforms by creating link first and saving pasted key inline", async () => {
    const created = webhookItem({
      id: "wh_stripe",
      name: "Stripe",
      provider: "stripe",
      connectionStatus: "setup_required",
      hasSigningSecret: false,
      lastDelivery: null,
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: created,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_stripe_1",
      signingSecret: null,
    })
    mocks.updateWebhook.mockResolvedValue({
      webhook: { ...created, hasSigningSecret: true, connectionStatus: "connected" },
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("stripe")))
    expect(view.getByText("New Stripe trigger")).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(view.getByTestId(tid.botWebhookUrlValue)).toHaveValue("https://alook.ai/api/webhooks/bot/tok_stripe_1")

    fireEvent.change(view.getByTestId(tid.botWebhookExternalSecretInput), {
      target: { value: "whsec_live_12345678" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookExternalSecretSave))

    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("wh_stripe", {
        signingSecret: "whsec_live_12345678",
      }),
    )
    expect(view.getByText("Security key saved — Stripe triggers are active.")).toBeInTheDocument()
  })

  it("connects Telegram and opens the inline 6-digit pairing step with live verification and code refresh", async () => {
    const futureExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    const created = imItem({
      id: "im_tg_new",
      name: "Telegram",
      provider: "telegram",
      connectionStatus: "pairing_required",
      pairingCode: "482913",
      pairingExpiresAt: futureExpiry,
      botUsername: "my_alook_bot",
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: created,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tg_auto_registered",
      signingSecret: null,
    })
    mocks.updateWebhook.mockResolvedValue({
      webhook: { ...created, pairingCode: "739201", pairingExpiresAt: futureExpiry },
    })

    const view = renderSheet()

    expect(view.getByText("Connect a messaging platform")).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("telegram"))).toHaveClass("stagger-fade")
    expect(view.getByTestId(tid.botWebhookProviderSelect("feishu"))).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("lark"))).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("slack"))).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("wechat"))).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("telegram")))
    expect(view.getByRole("heading", { name: "Connect Telegram" })).toBeInTheDocument()
    fireEvent.change(view.getByTestId(tid.botImBotTokenInput), {
      target: { value: "123456:AA_test_token" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() =>
      expect(mocks.createWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Telegram",
          provider: "telegram",
          botToken: "123456:AA_test_token",
          accessPolicy: "allowlist",
          allowedSenders: [],
          requireMentionInGroups: true,
        }),
      ),
    )
    expect(view.queryByTestId(tid.botWebhookCredentialsPanel)).not.toBeInTheDocument()
    expect(view.getByTestId(tid.botImPairingPanel)).toBeInTheDocument()
    expect(view.getByTestId(tid.botImPairingCode)).toHaveTextContent("482 913")
    expect(view.getByRole("link", { name: "Open @my_alook_bot" })).toHaveAttribute(
      "href",
      "https://t.me/my_alook_bot?start=482913",
    )

    fireEvent.click(view.getByTestId(tid.botImPairingRefresh))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("im_tg_new", { regeneratePairingCode: true }),
    )

    // Once backend pairs the sender, polling flips the panel to Account verified.
    mocks.webhooks = [
      {
        ...created,
        connectionStatus: "connected",
        allowedSenders: ["555"],
        pairingCode: null,
        pairingExpiresAt: null,
      },
    ]
    view.rerenderSheet()
    expect(view.getByText("Account verified")).toBeInTheDocument()
  })

  it("connects Feishu/Lark and bidirectional Slack with Event Callback URL reveal and no Send test", async () => {
    const larkCreated = imItem({
      id: "im_lk_new",
      name: "Lark",
      provider: "lark",
      region: "global",
      feishuAppId: "cli_12345",
      connectionStatus: "setup_required",
    })
    mocks.createWebhook.mockResolvedValueOnce({
      webhook: larkCreated,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_lk_1",
      signingSecret: null,
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("lark")))
    fireEvent.change(view.getByTestId(tid.botImFeishuAppIdInput), { target: { value: "cli_12345" } })
    fireEvent.change(view.getByTestId(tid.botImFeishuAppSecretInput), { target: { value: "fs_secret_1234" } })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(mocks.createWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "lark",
        name: "Lark",
        feishuAppId: "cli_12345",
        feishuAppSecret: "fs_secret_1234",
      }),
    )
    expect(view.getByText("Event Callback URL")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: /Send test/i })).not.toBeInTheDocument()
  })

  it("requires both Signing Secret and Bot Token when creating bidirectional Slack IM", async () => {
    const slackCreated = imItem({
      id: "im_sl_new",
      name: "Slack",
      provider: "slack",
      connectionStatus: "pairing_required",
      pairingCode: "519284",
      pairingExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: slackCreated,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_sl_1",
      signingSecret: null,
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("slack")))
    fireEvent.change(view.getByTestId(tid.botWebhookExternalSecretInput), {
      target: { value: "slack_signing_secret_123" },
    })
    fireEvent.change(view.getByTestId(tid.botImBotTokenInput), {
      target: { value: "xoxb-test-token-123" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(mocks.createWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "slack",
        signingSecret: "slack_signing_secret_123",
        botToken: "xoxb-test-token-123",
      }),
    )
    expect(view.getByText("Event Request URL")).toBeInTheDocument()
    expect(view.getByTestId(tid.botImPairingPanel)).toBeInTheDocument()
    expect(view.getByTestId(tid.botImPairingCode)).toHaveTextContent("519 284")
  })

  it("shows Pair account badge and action on pairing_required IM cards instead of a green connected dot", async () => {
    const unpaired = imItem({
      id: "im_tg_unpaired",
      name: "Telegram",
      provider: "telegram",
      connectionStatus: "pairing_required",
      allowedSenders: [],
      pairingCode: "612345",
      pairingExpiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    })
    mocks.webhooks = [unpaired]

    const view = renderSheet()

    expect(view.queryByTitle("Connected")).not.toBeInTheDocument()
    const pairButton = view.getByTestId(tid.botImPairOpen("im_tg_unpaired"))
    expect(pairButton).toBeInTheDocument()

    fireEvent.click(pairButton)
    expect(view.getByTestId(tid.botImPairingPanel)).toBeInTheDocument()
    expect(view.getByTestId(tid.botImPairingCode)).toHaveTextContent("612 345")
  })

  it("renders IM history with blocked sender one-click Allow and outbound Replied rows", async () => {
    const tg = imItem({ id: "im_tg_1", name: "Telegram", allowedSenders: [] })
    mocks.webhooks = [tg]
    mocks.deliveries = [
      deliveryItem({
        id: "del_blocked",
        webhookId: "im_tg_1",
        senderId: "998877",
        senderLabel: "Alice",
        chatLabel: "DM",
        eventType: "im.message",
        summary: "Hey bot, can you hear me?",
        status: "blocked",
        lastError: "sender_not_allowed",
        externalDeliveryId: "tg-1",
        createdAt: "2026-11-28T08:05:00.000Z",
      }),
      deliveryItem({
        id: "del_reply",
        webhookId: "im_tg_1",
        direction: "outbound",
        chatLabel: "DM",
        eventType: "im.reply",
        summary: "Yes, loud and clear!",
        status: "dispatched",
        externalDeliveryId: "tg-2",
        createdAt: "2026-11-28T08:06:00.000Z",
        dispatchedAt: "2026-11-28T08:06:00.000Z",
      }),
    ]
    mocks.allowSender.mockResolvedValue({
      webhook: { ...tg, allowedSenders: ["998877"] },
      added: true,
    })

    const view = renderSheet()

    expect(view.queryByTestId(tid.botWebhookTest("im_tg_1"))).not.toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.botWebhookDeliveriesToggle("im_tg_1")))

    expect(view.getByText("Blocked · not allowed")).toBeInTheDocument()
    expect(view.getByText("DM · Alice")).toBeInTheDocument()
    expect(view.getByText("Replied")).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botImAllowSender("del_blocked")))
    await waitFor(() => expect(mocks.allowSender).toHaveBeenCalledWith("im_tg_1", "998877"))
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Sender allowed")
  })

  it("renders WeChat QR login panel states including SVG QR, scanned overlay, confirmed, and offline guard", async () => {
    const wechat = imItem({
      id: "im_wx_1",
      name: "WeChat",
      provider: "wechat",
      transport: "daemon_poll",
      connectionStatus: "session_expired",
      hasSigningSecret: false,
      hasOutboundCredentials: false,
      requireMentionInGroups: false,
      botUsername: null,
      botAccountLabel: "a5ac…@im.bot",
      machineName: "Gus's MacBook",
      machineOnline: true,
    })
    mocks.webhooks = [wechat]
    mocks.qrState = {
      triggerId: "im_wx_1",
      connectionStatus: "scan_required",
      qrStatus: "pending",
      sessionId: "qr_sess_1",
      qrUrl: "https://liteapp.weixin.qq.com/q/7VuYN?qrcode=0123456789abcdef",
      expiresAt: "2026-11-28T08:10:00.000Z",
      botAccountLabel: null,
      error: null,
    }

    const view = renderSheet()

    expect(view.getByText("Sign-in expired")).toBeInTheDocument()
    mocks.startingQrTriggerId = "im_wx_1"
    fireEvent.click(view.getByTestId(tid.botImRescan("im_wx_1")))

    expect(view.getByTestId(tid.botImQrPanel)).toBeInTheDocument()
    expect(mocks.imQrStatusCalls.at(-1)).toEqual(["bot_1", "im_wx_1", false])

    mocks.startingQrTriggerId = null
    view.rerenderSheet()
    expect(mocks.imQrStatusCalls.at(-1)).toEqual(["bot_1", "im_wx_1", true])
    expect(view.getByTestId(tid.botImQrSvg)).toBeInTheDocument()
    expect(view.getByText("Scan with WeChat on your phone.")).toBeInTheDocument()

    mocks.qrState = { ...mocks.qrState, qrStatus: "scanned" }
    view.rerenderSheet()
    expect(view.getByText("Scanned — confirm on phone")).toBeInTheDocument()

    mocks.qrState = {
      ...mocks.qrState,
      qrStatus: "confirmed",
      connectionStatus: "connected",
      botAccountLabel: "a5ac…@im.bot",
    }
    view.rerenderSheet()
    expect(view.getByText("Connected via Gus's MacBook")).toBeInTheDocument()
    expect(view.getByText("a5ac…@im.bot")).toBeInTheDocument()
  })

  it("defaults WeChat creation to Anyone with calm QR helper copy instead of the public-bot warning", async () => {
    const wxCreated = imItem({
      id: "im_wx_new",
      name: "WeChat",
      provider: "wechat",
      transport: "daemon_poll",
      accessPolicy: "anyone",
      connectionStatus: "scan_required",
      hasSigningSecret: false,
      hasOutboundCredentials: false,
      requireMentionInGroups: false,
      botUsername: null,
      machineName: "Gus's MacBook",
      machineOnline: true,
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: wxCreated,
      signingSecret: null,
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("wechat")))
    fireEvent.click(view.getByRole("button", { name: /Access & name/i }))
    expect(
      view.getByText("Messages from the WeChat account that scans this QR code are accepted automatically."),
    ).toBeInTheDocument()
    expect(
      view.queryByText("Anyone who finds this bot can wake it and run tasks on your machine."),
    ).not.toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.createWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "WeChat",
          provider: "wechat",
          accessPolicy: "anyone",
          allowedSenders: [],
        }),
      ),
    )
  })

  it("supports toggling enabled, sending test notifications, trigger history, reset link, and delete for webhooks", async () => {
    mocks.webhooks = [webhookItem()]
    mocks.deliveries = [
      deliveryItem({
        id: "whd_1",
        webhookId: "wh_1",
        eventType: "test",
        summary: "Test notification for alook CI",
        status: "pending",
        lastError: "machine_offline",
      }),
      deliveryItem({
        id: "whd_ping",
        webhookId: "wh_1",
        eventType: "ping",
        summary: "GitHub ping from alookai/alook",
        createdAt: "2026-11-27T08:00:00.000Z",
      }),
    ]
    mocks.updateWebhook.mockResolvedValue({
      webhook: webhookItem({ enabled: false, connectionStatus: "paused" }),
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_rotated_456",
      signingSecret: "whsec_rotated",
    })
    mocks.testWebhook.mockResolvedValue({ delivery: mocks.deliveries[0] })
    mocks.deleteWebhook.mockResolvedValue(undefined)

    const view = renderSheet()

    expect(view.getByTestId(tid.botTriggersTab("webhook"))).toHaveAttribute("aria-selected", "true")
    expect(view.getByTestId(tid.botTriggersTab("webhook")).querySelector('[data-slot="tabs-count"]')).toHaveTextContent("1")
    expect(view.getByTestId(tid.botWebhookCard("wh_1"))).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookTest("wh_1")))
    await waitFor(() => expect(mocks.testWebhook).toHaveBeenCalledWith("wh_1"))
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Test queued — Evan's machine is offline")
    expect(view.getByText("Recent triggers")).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookDeliveryRow("whd_1"))).toBeInTheDocument()
    expect(view.getByText("Machine offline — queued until reconnect")).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookDeliveryRow("whd_ping"))).toBeInTheDocument()
    expect(view.getByText("Connected")).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookToggle("wh_1")))
    await waitFor(() => expect(mocks.updateWebhook).toHaveBeenCalledWith("wh_1", { enabled: false }))

    fireEvent.click(view.getByTestId(tid.botWebhookRotate("wh_1")))
    fireEvent.click(view.getByRole("button", { name: "Reset link" }))
    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(view.getByTestId(tid.botWebhookUrlValue)).toHaveValue("https://alook.ai/api/webhooks/bot/tok_rotated_456")

    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "I've saved them" }))

    fireEvent.click(view.getByTestId(tid.botWebhookDelete("wh_1")))
    fireEvent.click(view.getByRole("button", { name: "Delete trigger" }))
    await waitFor(() => expect(mocks.deleteWebhook).toHaveBeenCalledWith("wh_1"))
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Deleted alook CI")
  })

  it("shows load error with retry action when fetch fails", () => {
    mocks.isError = true
    mocks.isPending = false
    const view = renderSheet()
    expect(view.getByText("Could not load triggers.")).toBeInTheDocument()
  })

  it("shows collapsible Feishu and Slack setup steps and folds empty sender allowlist by default", () => {
    mocks.webhooks = []
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("feishu")))

    const feishuSteps = view.getByRole("button", { name: m.community_bots_trigger_where_to_find() })
    expect(feishuSteps).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(feishuSteps)
    expect(feishuSteps).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText("Connect in Feishu")).toBeInTheDocument()

    const accessToggle = view.getByRole("button", { name: /Access & name/i })
    expect(accessToggle).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByLabelText("Allowed sender IDs")).not.toBeInTheDocument()
    fireEvent.click(accessToggle)
    expect(accessToggle).toHaveAttribute("aria-expanded", "true")
    expect(view.getByLabelText("Allowed sender IDs")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Choose another source" }))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("lark")))
    const larkSteps = view.getByRole("button", { name: m.community_bots_trigger_where_to_find() })
    expect(larkSteps).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(larkSteps)
    expect(larkSteps).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText("Connect in Lark")).toBeInTheDocument()

    fireEvent.click(view.getByRole("button", { name: "Choose another source" }))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("slack")))
    const slackSteps = view.getByRole("button", { name: m.community_bots_trigger_where_to_find() })
    expect(slackSteps).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(slackSteps)
    expect(slackSteps).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText("Connect in Slack")).toBeInTheDocument()
  })

  it("supports creating, validating, displaying, editing, and clearing dotted eventFilter on app webhooks only", async () => {
    const created = webhookItem({
      id: "wh_filtered",
      name: "GitHub CI",
      provider: "github",
      eventFilter: ["workflow_run.completed", "pull_request.opened"],
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: created,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_filtered_1",
      signingSecret: "whsec_filtered_123",
    })
    mocks.updateWebhook.mockResolvedValue({
      webhook: { ...created, eventFilter: null },
    })

    const view = renderSheet()

    // IM forms must not expose webhook eventFilter controls
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("telegram")))
    expect(view.queryByTestId(tid.botWebhookEventFilterToggle)).not.toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))

    // Switch to Apps -> New GitHub trigger: event filter starts folded on create
    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("github")))

    const filterToggle = view.getByTestId(tid.botWebhookEventFilterToggle)
    expect(filterToggle).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByTestId(tid.botWebhookEventFilterInput)).not.toBeInTheDocument()

    fireEvent.click(filterToggle)
    expect(filterToggle).toHaveAttribute("aria-expanded", "true")
    const filterInput = view.getByTestId(tid.botWebhookEventFilterInput)
    expect(filterInput).toHaveAttribute("placeholder", "workflow_run.completed, pull_request.opened")

    // Invalid dotted segment is rejected client-side via shared schema
    fireEvent.change(filterInput, { target: { value: "workflow_run." } })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    expect(
      view.getByRole("alert"),
    ).toHaveTextContent("Event name must be dot-separated segments of letters, digits, _, and -")
    expect(mocks.createWebhook).not.toHaveBeenCalled()

    // Valid mixed-case comma/newline entries normalize & submit
    fireEvent.change(filterInput, {
      target: { value: "Workflow_Run.Completed,\npull_request.opened" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(mocks.createWebhook).toHaveBeenCalledWith({
      name: "GitHub",
      provider: "github",
      instruction: "",
      eventFilter: ["workflow_run.completed", "pull_request.opened"],
    })

    // Dismiss reveal and verify card displays configured filter badges (with +N overflow)
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "I've saved them" }))
    mocks.webhooks = [
      {
        ...created,
        eventFilter: [
          "workflow_run.completed",
          "pull_request.opened",
          "issues.opened",
          "release.published",
        ],
      },
    ]
    view.rerenderSheet()

    const filterBadges = view.getByTestId(tid.botWebhookEventFilters("wh_filtered"))
    expect(filterBadges).toHaveTextContent("workflow_run.completed")
    expect(filterBadges).toHaveTextContent("pull_request.opened")
    expect(filterBadges).toHaveTextContent("issues.opened")
    expect(filterBadges).toHaveTextContent("+1 more")

    // Edit folds Filters & name behind disclosure with live summary; expanding reveals current values
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_filtered")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    const editInput = view.getByTestId(tid.botWebhookEventFilterInput)
    expect(editInput).toHaveValue("workflow_run.completed, pull_request.opened, issues.opened, release.published")
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()

    fireEvent.change(editInput, { target: { value: "" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("wh_filtered", {
        name: "GitHub CI",
        eventFilter: null,
      }),
    )
  })

  it("disables inline provider buttons when the bot has reached the trigger limit on the other tab", () => {
    mocks.webhooks = Array.from({ length: 20 }, (_, i) =>
      imItem({ id: `im_lim_${i}`, name: `Telegram ${i}` }),
    )
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    expect(view.getByText("Connect an app")).toBeInTheDocument()
    expect(view.getByText(/Maximum of .* triggers per bot reached\./)).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("github"))).toBeDisabled()
    expect(view.getByTestId(tid.botWebhookProviderSelect("generic"))).toBeDisabled()
  })

  it("creates, displays badges/history, auto-expands edit, and clears payloadFilter and coalesce on app webhooks", async () => {
    const created = webhookItem({
      id: "wh_pf_1",
      name: "GitHub CI",
      provider: "github",
      payloadFilter: {
        match: "all",
        rules: [
          { path: "workflow_run.name", op: "eq", value: "CI" },
          { path: "workflow_run.conclusion", op: "eq", value: "failure" },
        ],
      },
      coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
    })
    mocks.createWebhook.mockResolvedValue({
      webhook: created,
      webhookUrl: "https://alook.ai/api/webhooks/bot/tok_pf_1",
      signingSecret: "whsec_pf_123",
    })
    mocks.updateWebhook.mockResolvedValue({
      webhook: { ...created, payloadFilter: null, coalesce: null },
    })
    mocks.deliveries = [
      deliveryItem({
        id: "del_pf",
        webhookId: "wh_pf_1",
        eventType: "workflow_run.completed",
        lastError: "payload_filtered",
        summary: "alookai/alook: Cache Cleanup completed",
        externalDeliveryId: "ext_pf",
        createdAt: "2026-12-17T10:00:00.000Z",
      }),
      deliveryItem({
        id: "del_coal",
        webhookId: "wh_pf_1",
        eventType: "workflow_run.completed",
        lastError: "coalesced",
        summary: "alookai/alook: CI failure (duplicate)",
        externalDeliveryId: "ext_coal",
        createdAt: "2026-12-17T09:59:00.000Z",
      }),
    ]

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("github")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))

    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterAdd))
    fireEvent.change(view.getByTestId(tid.botWebhookPayloadFilterPath(0)), {
      target: { value: "workflow_run.name" },
    })
    fireEvent.change(view.getByTestId(tid.botWebhookPayloadFilterValue(0)), {
      target: { value: "CI" },
    })
    fireEvent.change(view.getByTestId(tid.botWebhookCoalesceWindow), { target: { value: "60" } })
    fireEvent.change(view.getByTestId(tid.botWebhookCoalesceKeyPath), {
      target: { value: "workflow_run.name" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument())
    expect(mocks.createWebhook).toHaveBeenCalledWith({
      name: "GitHub",
      provider: "github",
      instruction: "",
      eventFilter: null,
      payloadFilter: {
        match: "all",
        rules: [{ path: "workflow_run.name", op: "eq", value: "CI" }],
      },
      coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
    })

    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByTestId(tid.botWebhookCredentialsPanel)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    fireEvent.click(view.getByRole("button", { name: "I've saved them" }))

    mocks.webhooks = [created]
    view.rerenderSheet()

    const badges = view.getByTestId(tid.botWebhookEventFilters("wh_pf_1"))
    expect(badges).toHaveTextContent("2 match rules")
    expect(badges).toHaveTextContent("60s cooldown")

    fireEvent.click(view.getByTestId(tid.botWebhookDeliveriesToggle("wh_pf_1")))
    const pfRow = view.getByTestId(tid.botWebhookDeliveryRow("del_pf"))
    expect(pfRow).toHaveTextContent("Skipped · didn't match filter")
    expect(pfRow).not.toHaveTextContent("payload_filtered")
    const coalRow = view.getByTestId(tid.botWebhookDeliveryRow("del_coal"))
    expect(coalRow).toHaveTextContent("Grouped")
    expect(coalRow).not.toHaveTextContent("coalesced")

    // Edit folds Filters & name behind disclosure; expanding reveals payloadFilter/coalesce
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_pf_1")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    expect(view.getByTestId(tid.botWebhookPayloadFilterPath(0))).toHaveValue("workflow_run.name")
    expect(view.getByTestId(tid.botWebhookCoalesceWindow)).toHaveValue(60)
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()

    // Clearing all rules + cooldown marks dirty and submits explicit nulls
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(1)))
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(0)))
    fireEvent.change(view.getByTestId(tid.botWebhookCoalesceWindow), { target: { value: "" } })
    fireEvent.change(view.getByTestId(tid.botWebhookCoalesceKeyPath), { target: { value: "" } })
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("wh_pf_1", {
        name: "GitHub CI",
        payloadFilter: null,
        coalesce: null,
      }),
    )
  })

  it("keeps filter section collapsed in edit mode when eventFilter, payloadFilter, and coalesce are all empty", () => {
    mocks.webhooks = [webhookItem({ id: "wh_empty", name: "Plain Hook", provider: "github" })]
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_empty")))
    expect(view.getByTestId(tid.botWebhookEventFilterToggle)).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByTestId(tid.botWebhookPayloadFilterAdd)).toBeNull()

    // Adding a rule, toggling match to Any, and deleting back to 0 rules must not stay dirty
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterAdd))
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterMatch("any")))
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeEnabled()
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(0)))
    expect(view.getByTestId(tid.botWebhookSubmit)).toBeDisabled()
  })

  it("allows unrelated edit submits when untouched payloadFilter has a CLI-created empty-string rule", async () => {
    const cliWebhook = webhookItem({
      id: "wh_cli_empty_val",
      name: "Release Watch",
      provider: "github",
      payloadFilter: {
        match: "all",
        rules: [{ path: "release.body", op: "neq", value: "" }],
      },
      coalesce: { windowSec: 60, keyPath: "release.id" },
    })
    mocks.webhooks = [cliWebhook]
    mocks.updateWebhook.mockResolvedValue({
      webhook: { ...cliWebhook, name: "Release Watch Renamed" },
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_cli_empty_val")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    fireEvent.change(view.getByTestId(tid.botWebhookNameInput), {
      target: { value: "Release Watch Renamed" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("wh_cli_empty_val", {
        name: "Release Watch Renamed",
      }),
    )
    expect(view.queryByRole("alert")).toBeNull()
  })

  it("shows Reconnect primary action when a Gmail trigger is in error connectionStatus (P1-6)", () => {
    mocks.webhooks = [
      webhookItem({
        id: "em_err_1",
        name: "Work Gmail",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        connectionStatus: "error",
        accountEmail: "owner@gmail.com",
        daemonLastError: "Gmail rejected the App Password.",
      }),
    ]
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("email")))
    const reconnectBtn = view.getByRole("button", { name: "Reconnect" })
    expect(reconnectBtn).toBeInTheDocument()
    fireEvent.click(reconnectBtn)
    expect(view.getByTestId(tid.botEmailAddressInput)).toHaveValue("owner@gmail.com")
  })

  it("walks through Gmail create, validation, connect failure -> edit retry, and connected edit flows (P1-7)", async () => {
    mocks.webhooks = []
    mocks.connectEmail.mockReset()
    const createdGmail = webhookItem({
      id: "em_new_1",
      name: "Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "setup_required",
      accountEmail: "owner@gmail.com",
      folderOrLabel: "Work",
      outboundPolicy: "auto_send",
      readScope: "folder",
      allowedSenders: ["owner@gmail.com", "boss@example.com"],
    })
    mocks.createWebhook.mockResolvedValueOnce({ webhook: createdGmail })
    mocks.connectEmail.mockResolvedValueOnce({
      ok: false,
      code: "invalid_credentials",
      error: "Gmail rejected the App Password.",
    })
    mocks.updateWebhook.mockResolvedValueOnce({ webhook: createdGmail })
    mocks.connectEmail.mockResolvedValueOnce({
      ok: false,
      code: "invalid_credentials",
      error: "App Password revoked in Google.",
    })
    mocks.updateWebhook.mockResolvedValueOnce({
      webhook: { ...createdGmail, connectionStatus: "connected", folderOrLabel: "INBOX" },
    })
    mocks.connectEmail.mockResolvedValueOnce({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })

    const view = renderSheet()

    // Switch to empty Email tab -> shows Email provider chooser -> click Gmail -> switch to App Password
    fireEvent.click(view.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_email_use_app_password() }))

    // Setup instructions are collapsed by default on new Gmail setup and expand/collapse via DisclosureToggle
    const guideToggle = view.getByRole("button", { name: /How to get a 16-letter Google App Password/ })
    expect(guideToggle).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByText("Connect in Gmail")).toBeNull()
    expect(view.queryByText(/myaccount\.google\.com\/apppasswords/)).toBeNull()
    fireEvent.click(guideToggle)
    expect(guideToggle).toHaveAttribute("aria-expanded", "true")
    expect(view.getByText("Connect in Gmail")).toBeInTheDocument()
    expect(view.getByText(/myaccount\.google\.com\/apppasswords/)).toBeInTheDocument()
    fireEvent.click(guideToggle)
    expect(guideToggle).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByText("Connect in Gmail")).toBeNull()

    // Password eye toggle + policy radio toggles + validation error branches
    const pwdInput = view.getByTestId(tid.botEmailAppPasswordInput)
    expect(pwdInput).toHaveAttribute("type", "password")
    fireEvent.click(view.getByRole("button", { name: "Show password" }))
    expect(pwdInput).toHaveAttribute("type", "text")
    fireEvent.click(view.getByRole("button", { name: "Hide password" }))
    expect(pwdInput).toHaveAttribute("type", "password")

    // Invalid Gmail address -> inline error (submit form directly so custom validator runs)
    const submitForm = () => fireEvent.submit(view.getByTestId(tid.botWebhookSubmit).closest("form")!)
    fireEvent.change(view.getByTestId(tid.botEmailAddressInput), { target: { value: "not-an-email" } })
    fireEvent.change(pwdInput, { target: { value: "abcd efgh ijkl mnop" } })
    submitForm()
    expect(view.getByText(/Enter a valid Gmail address/)).toBeInTheDocument()

    // Empty password on create -> inline error; overlong folder -> inline error
    fireEvent.change(view.getByTestId(tid.botEmailAddressInput), { target: { value: "owner@gmail.com" } })
    fireEvent.change(pwdInput, { target: { value: "" } })
    submitForm()
    expect(view.getByText(/Paste your 16-letter Google App Password/)).toBeInTheDocument()

    // Invalid App Password -> inline error
    fireEvent.change(pwdInput, { target: { value: "short" } })
    submitForm()
    expect(view.getByText(/Google App Password must be 16 letters/)).toBeInTheDocument()

    // Valid App Password create -> connect fails -> transitions to edit mode with initialError (no duplicate trigger!)
    fireEvent.change(pwdInput, { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(mocks.createWebhook).toHaveBeenCalledWith(expect.objectContaining({
      provider: "gmail",
      accountEmail: "owner@gmail.com",
      folderOrLabel: "INBOX",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
      accessPolicy: "allowlist",
    })))
    await waitFor(() => expect(view.getByText("Gmail rejected the App Password.")).toBeInTheDocument())

    // Overlong folder & invalid sender validation in edit mode (with valid password so folder/sender rules run)
    fireEvent.change(view.getByTestId(tid.botEmailAppPasswordInput), { target: { value: "aaaa bbbb cccc dddd" } })
    fireEvent.click(view.getByRole("button", { name: /Mail filters & name/i }))
    fireEvent.change(view.getByTestId(tid.botEmailFolderInput), { target: { value: "a".repeat(200) } })
    submitForm()
    expect(view.getByText(/Mailbox folder or label must be/)).toBeInTheDocument()
    fireEvent.change(view.getByTestId(tid.botEmailFolderInput), { target: { value: "" } })
    fireEvent.change(view.getByTestId(tid.botEmailAllowedSendersInput), { target: { value: "bad-sender" } })
    submitForm()
    expect(view.getByText(/is not a valid email address/)).toBeInTheDocument()
    fireEvent.change(view.getByTestId(tid.botEmailAllowedSendersInput), {
      target: { value: "owner@gmail.com\nboss@example.com" },
    })

    // Failed retry from edit mode surfaces localized verification error rather than leaking raw server English
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(view.getByText(m.community_bots_email_trigger_err_verify_password())).toBeInTheDocument(),
    )

    // Retry from edit mode with fixed password -> calls updateWebhook + connectEmail -> returns to list with toast
    fireEvent.change(view.getByTestId(tid.botEmailAppPasswordInput), { target: { value: "wxyz wxyz wxyz wxyz" } })
    fireEvent.change(view.getByTestId(tid.botEmailFolderInput), { target: { value: "Inbox" } })
    fireEvent.click(view.getByTestId(tid.botEmailReadScope("folder")))
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))

    await waitFor(() => expect(mocks.updateWebhook).toHaveBeenCalledWith("em_new_1", expect.objectContaining({ folderOrLabel: "INBOX" })))
    await waitFor(() => expect(mocks.connectEmail).toHaveBeenLastCalledWith("em_new_1", { accountEmail: "owner@gmail.com", appPassword: "wxyzwxyzwxyzwxyz" }))
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Trigger updated")

    // Edit connected Gmail: Update App Password + guide work and save replyMode without password
    mocks.webhooks = [{ ...createdGmail, connectionStatus: "connected", machineName: "MacBook Pro", machineOnline: true }]
    mocks.updateWebhook.mockResolvedValueOnce({
      webhook: { ...createdGmail, connectionStatus: "connected", replyMode: "draft_only" },
    })
    view.rerenderSheet()
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_new_1")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_email_update_app_password() }))
    fireEvent.click(view.getByRole("button", { name: /How to get a 16-letter Google App Password/ }))
    fireEvent.click(view.getByTestId(tid.botEmailReplyMode("draft_only")))
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenLastCalledWith(
        "em_new_1",
        expect.objectContaining({ replyMode: "draft_only", outboundPolicy: "approval_required" }),
      ),
    )

    // Create + immediate connect success path -> returns to list with "<name> connected" toast
    view.unmount()
    mocks.webhooks = []
    mocks.createWebhook.mockResolvedValueOnce({ webhook: createdGmail })
    mocks.connectEmail.mockResolvedValueOnce({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })
    const view2 = render(
      <BotWebhooksSheet bot={{ id: "bot_1", name: "Evan", image: null }} open onOpenChange={() => {}} />,
    )
    fireEvent.click(view2.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(view2.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(view2.getByRole("button", { name: m.community_bots_email_use_app_password() }))
    fireEvent.change(view2.getByTestId(tid.botEmailAddressInput), { target: { value: "owner@gmail.com" } })
    fireEvent.change(view2.getByTestId(tid.botEmailAppPasswordInput), { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(view2.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Gmail connected"))
  })

  it("shows provider-specific rotate confirmation descriptions for external-secret and secretless webhooks", () => {
    mocks.webhooks = [
      webhookItem({ id: "wh_stripe", name: "Stripe", provider: "stripe", hasSigningSecret: true }),
      webhookItem({ id: "wh_plain", name: "Plain hook", provider: "generic", hasSigningSecret: false }),
    ]
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookRotate("wh_stripe")))
    expect(
      view.getByText("The current link will stop working right away. Your saved connection stays unchanged."),
    ).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))

    fireEvent.click(view.getByTestId(tid.botWebhookRotate("wh_plain")))
    expect(
      view.getByText("The current link will stop working right away. Update the other app with the new link."),
    ).toBeInTheDocument()
  })

  it("uses Security key labels on external-secret edit and secret-only reveal", async () => {
    const stripeHook = webhookItem({
      id: "wh_stripe_edit",
      name: "Stripe",
      provider: "stripe",
      hasSigningSecret: true,
    })
    const plainHook = webhookItem({
      id: "wh_plain_edit",
      name: "Plain hook",
      provider: "generic",
      hasSigningSecret: false,
    })
    mocks.webhooks = [stripeHook, plainHook]
    mocks.updateWebhook.mockResolvedValueOnce({
      webhook: { ...plainHook, hasSigningSecret: true },
      webhookUrl: null,
      signingSecret: "whsec_created_secret_987654",
    })

    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_stripe_edit")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_trigger_connection_security() }))
    expect(view.getByLabelText("Replace security key (optional)")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_plain_edit")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_trigger_connection_security() }))
    fireEvent.click(view.getByTestId(tid.botWebhookRequireSecret))
    expect(
      view.getByText("Other apps must include the security key shown once after saving."),
    ).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(view.getByText("Security key created")).toBeInTheDocument())
    expect(
      view.getByText("Copy this security key now. You cannot view it again after leaving this screen."),
    ).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Done" }))
    expect(
      view.getByText("You cannot view this security key again after leaving this screen."),
    ).toBeInTheDocument()
  })

  it("expands Feishu Security keys (optional) disclosure with helper copy and inputs", () => {
    mocks.webhooks = []
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("feishu")))
    const toggle = view.getByRole("button", { name: "Security keys (optional)" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(view.queryByLabelText("Verification Token")).not.toBeInTheDocument()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(
      view.getByText(
        "Fill these in only if you turned on Verification Token or Encryption in Feishu/Lark.",
      ),
    ).toBeInTheDocument()

    const verifyInput = view.getByLabelText("Verification Token")
    const encryptInput = view.getByLabelText("Encrypt Key")
    fireEvent.change(verifyInput, { target: { value: "verify-tok-123" } })
    fireEvent.change(encryptInput, { target: { value: "encrypt-key-456" } })
    expect(verifyInput).toHaveValue("verify-tok-123")
    expect(encryptInput).toHaveValue("encrypt-key-456")
  })

  it("shows Local trigger in Apps chooser even at cloud limit and starts bot chat or opens Privacy", async () => {
    mocks.webhooks = Array.from({ length: BOT_WEBHOOK_MAX_PER_BOT }, (_, index) =>
      webhookItem({ id: `wh_cap_${index}`, name: `Hook ${index}`, category: "im", provider: "telegram" }),
    )
    mocks.startBotChat.mockImplementationOnce(({ onAccepted }: { onAccepted?: () => void }) => {
      onAccepted?.()
      return Promise.resolve()
    })
    const onOpenChange = vi.fn()
    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_1", name: "Maia", image: null }} open onOpenChange={onOpenChange} />,
    )

    expect(view.queryByTestId(tid.botWebhookProviderSelect("local"))).not.toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))

    expect(view.getByTestId(tid.botWebhookProviderSelect("github"))).toBeDisabled()
    const localOption = view.getByTestId(tid.botWebhookProviderSelect("local"))
    expect(localOption).toBeEnabled()
    expect(localOption).toHaveTextContent("Local trigger")
    expect(localOption).toHaveTextContent("Local only")

    fireEvent.click(localOption)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "bot_triggers.local_option_open",
      surface: "bot_triggers_sheet",
      target: "local_trigger",
    })
    expect(await view.findByTestId(tid.botLocalTriggerPanel)).toBeInTheDocument()
    expect(
      view.getByText(
        "Watch local files, logs, or tools on your machine and wake Maia on matches.",
      ),
    ).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    expect(view.getByTestId(tid.botWebhookProviderSelect("local"))).toBeInTheDocument()

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("local")))
    fireEvent.click(await view.findByTestId(tid.botLocalTriggerAskBot))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "bot_triggers.local_ask_bot",
      surface: "bot_triggers_sheet",
      target: "ask_bot",
    })
    expect(mocks.startBotChat).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot_1",
        content: "Help me add a local trigger.",
        errorMessage: "Couldn't open chat with this bot. Try again.",
      }),
    )
    expect(onOpenChange).toHaveBeenCalledWith(false)

    onOpenChange.mockClear()
    fireEvent.click(view.getByTestId(tid.botLocalTriggerOpenPrivacy))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "bot_triggers.local_view_privacy",
      surface: "bot_triggers_sheet",
      target: "privacy_local_triggers",
    })
    expect(mocks.cancelPendingNavigation).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(mocks.routerPush).toHaveBeenCalledWith(privacyHref("bot_1", undefined, { tab: "triggers" }))
    expect(mocks.routerPush).toHaveBeenCalledWith("/c/me/privacy?tab=triggers&bot=bot_1")
  })

  it("opens Local trigger from Connect an app chooser, returns to chooser on Back, and reflects pending state", async () => {
    mocks.webhooks = [webhookItem({ id: "wh_existing", name: "GitHub CI", provider: "github" })]
    mocks.startBotChatPending = true
    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_2", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )

    fireEvent.click(view.getByTestId(tid.botWebhookDeliveriesToggle("wh_existing")))
    fireEvent.click(view.getByRole("button", { name: "Refresh history" }))
    expect(mocks.deliveriesRefetch).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByTestId(tid.botWebhooksCreateOpen))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("local")))

    const askBtn = await view.findByTestId(tid.botLocalTriggerAskBot)
    expect(askBtn).toBeDisabled()
    expect(askBtn).toHaveTextContent("Opening chat…")
    expect(view.getByTestId(tid.botLocalTriggerOpenPrivacy)).toBeDisabled()

    mocks.startBotChatPending = false
    view.rerender(
      <BotWebhooksSheet bot={{ id: "bot_2", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )
    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    const backToTriggers = view.getByRole("button", { name: "Triggers" })
    expect(backToTriggers).toBeInTheDocument()
    expect(view.getByTestId(tid.botWebhookProviderSelect("local"))).toBeInTheDocument()

    fireEvent.click(backToTriggers)
    expect(view.getByTestId(tid.botWebhooksCreateOpen)).toBeInTheDocument()
  })

  it("omits Local trigger row when chooser does not wire onSelectLocalTrigger", () => {
    const view = render(
      <BotTriggerProviderChooser
        category="webhook"
        canGoBack={false}
        onSelect={() => {}}
        onCancel={() => {}}
      />,
    )
    expect(view.getByTestId(tid.botWebhookProviderSelect("generic"))).toBeInTheDocument()
    expect(view.queryByTestId(tid.botWebhookProviderSelect("local"))).not.toBeInTheDocument()
  })

  it("keeps Connect an app and Local trigger reachable at cloud limit when app triggers exist", async () => {
    mocks.webhooks = Array.from({ length: BOT_WEBHOOK_MAX_PER_BOT }, (_, index) =>
      webhookItem({ id: `wh_app_${index}`, name: `App ${index}`, category: "webhook", provider: "github" }),
    )
    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_3", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )

    const connectAppBtn = view.getByTestId(tid.botWebhooksCreateOpen)
    expect(connectAppBtn).toBeEnabled()
    fireEvent.click(connectAppBtn)

    expect(view.getByTestId(tid.botWebhookProviderSelect("github"))).toBeDisabled()
    expect(view.getByTestId(tid.botWebhookProviderSelect("generic"))).toBeDisabled()
    const localOption = view.getByTestId(tid.botWebhookProviderSelect("local"))
    expect(localOption).toBeEnabled()

    fireEvent.click(localOption)
    expect(await view.findByTestId(tid.botLocalTriggerPanel)).toBeInTheDocument()
  })

  it("disables Connect messaging at cloud limit when messaging triggers exist", () => {
    mocks.webhooks = Array.from({ length: BOT_WEBHOOK_MAX_PER_BOT }, (_, index) =>
      webhookItem({ id: `wh_im_${index}`, name: `IM ${index}`, category: "im", provider: "telegram" }),
    )
    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_4", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )

    expect(view.getByTestId(tid.botWebhooksCreateOpen)).toBeDisabled()
  })

  it("guards rapid same-frame double-clicks on Ask bot against duplicate analytics and starts", async () => {
    let resolveStart: (() => void) | undefined
    mocks.startBotChat.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveStart = resolve }),
    )
    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_5", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )

    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("local")))

    const askBtn = await view.findByTestId(tid.botLocalTriggerAskBot)
    fireEvent.click(askBtn)
    fireEvent.click(askBtn)

    const askEvents = mocks.trackAnalyticsEvent.mock.calls.filter(
      ([payload]) => (payload as { name?: string })?.name === "bot_triggers.local_ask_bot",
    )
    expect(askEvents).toHaveLength(1)
    expect(mocks.startBotChat).toHaveBeenCalledTimes(1)

    resolveStart?.()
    await waitFor(() => {
      fireEvent.click(askBtn)
      expect(mocks.startBotChat).toHaveBeenCalledTimes(2)
    })
  })

  it("renders loading triggers skeleton while initial list request is pending", () => {
    mocks.webhooks = []
    mocks.isPending = true

    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_6", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )

    expect(view.getByRole("status", { name: "Loading triggers" })).toBeInTheDocument()
  })

  it("surfaces QR generation failure and expired QR state in WeChatQrPanel", async () => {
    mocks.webhooks = [
      imItem({
        id: "wh_wc_err",
        name: "WeChat Ops",
        provider: "wechat",
        transport: "daemon_poll",
        connectionStatus: "scan_required",
        hasSigningSecret: false,
        hasOutboundCredentials: false,
        requireMentionInGroups: false,
        botUsername: null,
        botAccountLabel: null,
        machineName: "Studio Mac",
        machineOnline: true,
      }),
    ]
    mocks.qrState = {
      triggerId: "wh_wc_err",
      connectionStatus: "scan_required",
      qrStatus: "expired",
      sessionId: "qr_exp_1",
      qrUrl: null,
      expiresAt: null,
      botAccountLabel: null,
      error: null,
    }
    mocks.startImQr.mockRejectedValueOnce(new Error("QR service busy"))

    const view = render(
      <BotWebhooksSheet bot={{ id: "bot_7", name: "Maia", image: null }} open onOpenChange={() => {}} />,
    )
    fireEvent.click(view.getByTestId(tid.botImRescan("wh_wc_err")))
    expect(await view.findByTestId(tid.botImQrPanel)).toBeInTheDocument()
    expect(
      view.getByText("QR code expired. Generate a new code to link WeChat."),
    ).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.botImQrGenerate))
    await waitFor(() => {
      expect(view.getByTestId(tid.botImQrStatus)).toHaveTextContent(
        "Could not generate a WeChat QR code. Try again.",
      )
    })
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("covers Feishu cred validation, Telegram rotate/connect toasts, test toasts, toggle enable, and empty external secret edit", async () => {
    setLocale("zh-CN", { reload: false })

    // 1. Feishu missing App ID & Secret validation + Telegram connect without pairing code
    mocks.webhooks = []
    mocks.createWebhook.mockResolvedValueOnce({
      webhook: imItem({
        id: "im_tg_direct",
        name: "Telegram Direct",
        provider: "telegram",
        botUsername: "maia_direct",
        pairingCode: null,
      }),
    })
    const view = renderSheet()
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("feishu")))
    fireEvent.submit(view.getByTestId(tid.botWebhookSubmit).closest("form")!)
    expect(view.getByRole("alert")).toHaveTextContent(
      m.community_bots_webhook_err_feishu_creds_req(),
    )

    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("telegram")))
    fireEvent.change(view.getByTestId(tid.botImBotTokenInput), {
      target: { value: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_connected_as({ handle: "@maia_direct" }),
      ),
    )

    // 2. Telegram rotate confirm description + toast; toggle enable toast; test dispatched & failed toasts
    const tgItem = imItem({
      id: "im_tg_rot",
      name: "Telegram Ops",
      provider: "telegram",
      enabled: false,
    })
    const sentryNoKey = webhookItem({
      id: "wh_sentry_nokey",
      name: "Sentry Prod",
      provider: "sentry",
      hasSigningSecret: false,
    })
    mocks.webhooks = [tgItem, sentryNoKey]
    mocks.updateWebhook
      .mockResolvedValueOnce({ webhook: { ...tgItem, enabled: true } })
      .mockResolvedValueOnce({ webhook: tgItem })
    mocks.testWebhook
      .mockResolvedValueOnce({
        delivery: deliveryItem({
          id: "d-ok",
          webhookId: "wh_sentry_nokey",
          eventType: "test",
          summary: "Test event",
          status: "dispatched",
          lastError: null,
        }),
      })
      .mockResolvedValueOnce({
        delivery: deliveryItem({
          id: "d-fail",
          webhookId: "wh_sentry_nokey",
          eventType: "test",
          summary: "Test event",
          status: "failed",
          lastError: null,
        }),
      })
    view.rerenderSheet()

    fireEvent.click(view.getByTestId(tid.botWebhookToggle("im_tg_rot")))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_enabled({ name: "Telegram Ops" }),
      ),
    )

    // Switch to Apps tab: test dispatched + test failed without lastError + edit external secret without existing secret
    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookTest("wh_sentry_nokey")))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_test_sent({ name: "Evan" }),
      ),
    )
    fireEvent.click(view.getByTestId(tid.botWebhookTest("wh_sentry_nokey")))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_wake_failed(),
      ),
    )

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_sentry_nokey")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_trigger_connection_security() }))
    expect(
      view.getByPlaceholderText(m.community_bots_webhook_provider_ph_paste_sentry_secret()),
    ).toBeInTheDocument()
    view.unmount()
  })

  it("edits paused/offline/expired App Password Gmail triggers and guards unsaved changes on cancel/back", async () => {
    const pausedGmail = webhookItem({
      id: "em_paused",
      name: "Paused Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "paused",
      enabled: false,
      accountEmail: "paused@gmail.com",
      folderOrLabel: "INBOX",
      outboundPolicy: "approval_required",
      readScope: "allowed_senders",
      allowedSenders: ["paused@gmail.com"],
    })
    const offlineGmail = webhookItem({
      ...pausedGmail,
      id: "em_offline",
      name: "Offline Gmail",
      connectionStatus: "machine_offline",
      enabled: true,
      accountEmail: "offline@gmail.com",
      allowedSenders: ["offline@gmail.com"],
    })
    const expiredGmail = webhookItem({
      ...pausedGmail,
      id: "em_expired",
      name: "Expired Gmail",
      connectionStatus: "session_expired",
      enabled: true,
      accountEmail: "expired@gmail.com",
      allowedSenders: ["expired@gmail.com"],
    })
    const tgConnected = imItem({
      id: "im_tg_edit",
      name: "Telegram Ops",
      provider: "telegram",
      botUsername: "@ops_bot",
      allowedSenders: ["111", "222"],
    })
    mocks.webhooks = [pausedGmail, offlineGmail, expiredGmail, tgConnected]
    mocks.updateWebhook
      .mockResolvedValueOnce({ webhook: { ...pausedGmail, outboundPolicy: "auto_send" } })
      .mockResolvedValueOnce({ webhook: { ...offlineGmail, outboundPolicy: "auto_send" } })

    const view = renderSheet()

    // Telegram edit status card shows @username, Update connection disclosure, and Access & name summary
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("im_tg_edit")))
    expect(view.getByText("@ops_bot")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: m.community_bots_trigger_update_credentials() }))
    expect(view.getByTestId(tid.botImBotTokenInput)).toBeInTheDocument()
    // Dirty guard: edit token -> Cancel -> Keep editing -> Cancel -> Discard
    fireEvent.change(view.getByTestId(tid.botImBotTokenInput), { target: { value: "999:tok" } })
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Keep editing" }))
    expect(view.queryByText("Discard unsaved changes?")).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(view.queryByTestId(tid.botImBotTokenInput)).toBeNull()

    // Switch to Email tab: paused and machine_offline triggers save settings without re-entering App Password
    fireEvent.click(view.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_paused")))
    expect(view.getByText("paused@gmail.com")).toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.botEmailReplyMode("draft_only")))
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "em_paused",
        expect.objectContaining({ replyMode: "draft_only" }),
      ),
    )
    expect(mocks.connectEmail).not.toHaveBeenCalled()

    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_offline")))
    fireEvent.click(view.getByTestId(tid.botEmailReplyMode("read_only")))
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "em_offline",
        expect.objectContaining({ replyMode: "read_only" }),
      ),
    )
    expect(mocks.connectEmail).not.toHaveBeenCalled()

    // session_expired auto-expands App Password inputs with Sign-in expired status badge
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_expired")))
    expect(view.getByText(m.community_bots_email_signin_expired())).toBeInTheDocument()
    expect(view.getByTestId(tid.botEmailAppPasswordInput)).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))

    // Dirty change-provider guard on create view
    fireEvent.click(view.getByTestId(tid.botWebhooksCreateOpen))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_email_use_app_password() }))
    fireEvent.change(view.getByTestId(tid.botEmailAddressInput), { target: { value: "draft@gmail.com" } })
    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    expect(view.getByText("Discard unsaved changes?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Discard" }))
    expect(view.getByTestId(tid.botWebhookProviderSelect("gmail"))).toBeInTheDocument()
  })

  it("covers IM/webhook form validations, edit updates, Telegram rotate, retry, and error paths", async () => {
    // 1. Load error Retry button calls refetch
    mocks.isError = true
    const errView = renderSheet()
    fireEvent.click(errView.getByRole("button", { name: "Retry" }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
    errView.unmount()

    // 2. Telegram & Slack missing-cred validation + IM accessPolicy / allowedSenders / requireMention edits
    mocks.isError = false
    mocks.webhooks = []
    const view = renderSheet()
    const submitActiveForm = () => fireEvent.submit(view.getByTestId(tid.botWebhookSubmit).closest("form")!)

    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("telegram")))
    submitActiveForm()
    expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_bot_token_req())

    fireEvent.click(view.getByTestId(tid.botWebhookChangeProvider))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("slack")))
    submitActiveForm()
    expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_slack_secret_req())
    fireEvent.change(view.getByTestId(tid.botWebhookExternalSecretInput), { target: { value: "sec_12345" } })
    submitActiveForm()
    expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_slack_token_req())

    // Expand Access & name: edit allowedSenders, toggle requireMentionInGroups, switch accessPolicy to anyone
    fireEvent.click(view.getByRole("button", { name: /Access & name/i }))
    fireEvent.change(view.getByTestId(tid.botImAllowedSendersInput), { target: { value: "U_1\nU_2" } })
    fireEvent.click(view.getByTestId(tid.botImRequireMention))
    fireEvent.click(view.getByTestId(tid.botImAccessPolicy("anyone")))
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    fireEvent.click(view.getByRole("button", { name: "Discard" }))

    // 3. Invalid payload filter triggers serializedFilters error; create without reveal secrets shows toast
    mocks.createWebhook.mockResolvedValueOnce({
      webhook: webhookItem({ id: "wh_no_secret", name: "GitHub", provider: "github" }),
      webhookUrl: undefined,
      signingSecret: null,
    })
    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("github")))
    fireEvent.click(view.getByTestId(tid.botWebhookEventFilterToggle))
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterAdd))
    fireEvent.change(view.getByTestId(tid.botWebhookPayloadFilterPath(0)), { target: { value: "bad path!!" } })
    submitActiveForm()
    expect(view.getAllByRole("alert").length).toBeGreaterThanOrEqual(2)
    fireEvent.click(view.getByTestId(tid.botWebhookPayloadFilterRemove(0)))
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_connected_name({ name: "GitHub" }),
      ),
    )

    // 4. Telegram rotate, Stripe signingSecret edit + untouched submit no-op, action error, missing pairingCode refresh
    const tgRot = imItem({
      id: "im_tg_rot2",
      name: "TG Rot",
      provider: "telegram",
      connectionStatus: "pairing_required",
      pairingCode: null,
    })
    const tgConnected = imItem({ id: "im_tg_rot3", name: "TG Connected", provider: "telegram" })
    const stripeEdit = webhookItem({ id: "wh_st_edit", name: "Stripe", provider: "stripe", hasSigningSecret: true })
    const gmailEdit = webhookItem({
      id: "em_ed_1",
      name: "Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "connected",
      accountEmail: "old@gmail.com",
    })
    mocks.webhooks = [tgRot, tgConnected, stripeEdit, gmailEdit]
    mocks.updateWebhook.mockResolvedValue({ webhook: tgConnected })
    mocks.testWebhook.mockRejectedValueOnce(new Error("Daemon unreachable"))
    view.rerenderSheet()

    // Open pair when pairingCode is null -> triggers regeneratePairingCode
    fireEvent.click(view.getByTestId(tid.botTriggersTab("im")))
    fireEvent.click(view.getByTestId(tid.botImPairOpen("im_tg_rot2")))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith("im_tg_rot2", { regeneratePairingCode: true }),
    )
    fireEvent.click(view.getByRole("button", { name: "Skip for now" }))

    // Edit Stripe: untouched form submit is a no-op; updating signingSecret calls updateWebhook
    fireEvent.click(view.getByTestId(tid.botTriggersTab("webhook")))
    fireEvent.click(view.getByTestId(tid.botWebhookTest("wh_st_edit")))
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_send_test()),
    )

    mocks.updateWebhook.mockClear()
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("wh_st_edit")))
    submitActiveForm()
    expect(mocks.updateWebhook).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole("button", { name: m.community_bots_trigger_connection_security() }))
    fireEvent.change(view.getByTestId(tid.botWebhookExternalSecretInput), {
      target: { value: "whsec_new_secret_123456" },
    })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "wh_st_edit",
        expect.objectContaining({ signingSecret: "whsec_new_secret_123456" }),
      ),
    )

    // Edit Gmail address inside ConnectedAppPasswordCard + connectEmail throwing error
    mocks.connectEmail.mockRejectedValueOnce(new Error("Network timeout"))
    fireEvent.click(view.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_ed_1")))
    fireEvent.click(view.getByRole("button", { name: m.community_bots_email_update_app_password() }))
    fireEvent.change(view.getByTestId(tid.botEmailAddressInput), { target: { value: "new@gmail.com" } })
    fireEvent.change(view.getByTestId(tid.botEmailAppPasswordInput), { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(view.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_email_trigger_err_verify_password()),
    )
  })

  it("R2 P1-1/P1-2/P1-3/P1-5/P1-6/P2-2: i18n keys, scope summary, status tones, Lark edit, live snapshot", () => {
    // 1. P1-1 & P2-2 in zh-CN: dedicated trigger keys (never invite people / chat feed / running task)
    setLocale("zh-CN", { reload: false })
    const zhHook = webhookItem({
      id: "wh_zh_1",
      name: "GitHub Alerts",
      provider: "github",
      eventFilter: ["push", "release.published"],
    })
    mocks.webhooks = [zhHook]
    const zhView = renderSheet()
    fireEvent.click(zhView.getByTestId(tid.botWebhooksCreateOpen))
    const moreAppsExpected = m.community_bots_trigger_more_apps_count({ count: 10 })
    const inviteMorePeople = m.community_social_invite_more_count({ count: 10 })
    expect(moreAppsExpected).not.toBe(inviteMorePeople)
    const moreBtn = zhView.getByRole("button", { name: new RegExp(m.community_bots_trigger_more_apps()) })
    expect(moreBtn).toHaveTextContent(moreAppsExpected)
    expect(moreBtn).not.toHaveTextContent(inviteMorePeople)
    fireEvent.click(zhView.getByRole("button", { name: m.home_demo_triggers() }))

    fireEvent.click(zhView.getByTestId(tid.botWebhookEdit("wh_zh_1")))
    const statusCard = zhView.container.querySelector('[data-slot="trigger-status-card"]')!
    const enabledStatus = m.community_bots_trigger_status_enabled()
    const runningTaskStatus = m.community_bots_tasks_active()
    expect(enabledStatus).not.toBe(runningTaskStatus)
    expect(statusCard).toHaveTextContent(enabledStatus)
    expect(statusCard).not.toHaveTextContent(runningTaskStatus)
    expect(statusCard.querySelector('[data-status-tone="online"]')).not.toBeNull()
    const filterBtn = zhView.getByTestId(tid.botWebhookEventFilterToggle)
    const eventsSummary = m.community_bots_trigger_summary_events_count({ count: 2 })
    const chatActivitySummary = m.community_messages_fold_event_show_many({ count: 2 })
    expect(eventsSummary).not.toBe(chatActivitySummary)
    expect(filterBtn).toHaveTextContent(eventsSummary)
    expect(filterBtn).not.toHaveTextContent(chatActivitySummary)
    fireEvent.click(filterBtn)
    expect(zhView.getByLabelText(m.common_label_name())).toBeInTheDocument()
    zhView.unmount()
    setLocale("en", { reload: false })

    // 2. P1-2: empty-allowlist Gmail edit never says "All senders" when readScope is allowed_senders
    const emptyAllowlistGmail = webhookItem({
      id: "em_empty_allow",
      name: "Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "connected",
      accountEmail: "empty@gmail.com",
      allowedSenders: [],
      readScope: "allowed_senders",
    })
    mocks.webhooks = [emptyAllowlistGmail]
    const scopeView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: emptyAllowlistGmail }}
      />,
    )
    const createFiltersBtn = scopeView.getByRole("button", { name: /Mail filters & name/i })
    expect(createFiltersBtn).toHaveTextContent(m.community_bots_trigger_allowed_senders_only())
    expect(createFiltersBtn).not.toHaveTextContent(m.community_bots_email_summary_all_senders())
    fireEvent.click(createFiltersBtn)
    fireEvent.click(scopeView.getByTestId(tid.botEmailReadScope("folder")))
    expect(createFiltersBtn).toHaveTextContent(m.community_bots_email_summary_all_senders())
    scopeView.unmount()

    // 3. P1-3: canonical status tones & auto-expanded creds across Webhook/IM/Gmail
    const cases: Array<{
      item: BotWebhookSummary
      expectedLabel: string
      expectedTone: "muted" | "warning" | "destructive"
      autoExpandsCreds?: boolean
    }> = [
      {
        item: webhookItem({ id: "wh_p", name: "Paused Hook", connectionStatus: "paused", enabled: false }),
        expectedLabel: m.community_bots_local_triggers_status_paused(),
        expectedTone: "muted",
      },
      {
        item: webhookItem({ id: "wh_off", name: "Offline Hook", connectionStatus: "machine_offline" }),
        expectedLabel: m.community_bots_trigger_status_offline(),
        expectedTone: "warning",
      },
      {
        item: webhookItem({
          id: "wh_sr", name: "Stripe Setup", provider: "stripe",
          hasSigningSecret: false, connectionStatus: "setup_required",
        }),
        expectedLabel: m.community_bots_trigger_status_finish_setup(),
        expectedTone: "warning",
        autoExpandsCreds: true,
      },
      {
        item: webhookItem({
          id: "wh_er", name: "Stripe Error", provider: "stripe",
          hasSigningSecret: true, connectionStatus: "error",
        }),
        expectedLabel: m.tools_audit_error(),
        expectedTone: "destructive",
        autoExpandsCreds: true,
      },
      {
        item: webhookItem({
          id: "em_p", name: "Gmail Paused", provider: "gmail", category: "email",
          transport: "daemon_poll", connectionStatus: "paused", enabled: false, accountEmail: "p@gmail.com",
        }),
        expectedLabel: m.community_bots_local_triggers_status_paused(),
        expectedTone: "muted",
      },
      {
        item: webhookItem({
          id: "em_off", name: "Gmail Offline", provider: "gmail", category: "email",
          transport: "daemon_poll", connectionStatus: "machine_offline", accountEmail: "o@gmail.com",
        }),
        expectedLabel: m.community_bots_trigger_status_offline(),
        expectedTone: "warning",
      },
      {
        item: webhookItem({
          id: "em_er", name: "Gmail Error", provider: "gmail", category: "email",
          transport: "daemon_poll", connectionStatus: "error", accountEmail: "e@gmail.com",
        }),
        expectedLabel: m.tools_audit_error(),
        expectedTone: "destructive",
      },
    ]
    for (const entry of cases) {
      mocks.webhooks = [entry.item]
      const v = render(
        <BotWebhooksSheet
          bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: entry.item }}
        />,
      )
      const toneEl = v.container.querySelector(`[data-status-tone="${entry.expectedTone}"]`)
      expect(toneEl).not.toBeNull()
      expect(toneEl).toHaveTextContent(entry.expectedLabel)
      if (entry.autoExpandsCreds) {
        expect(v.getByTestId(tid.botWebhookExternalSecretInput)).toBeInTheDocument()
      }
      v.unmount()
    }

    // 4. P1-5: Editing a Lark trigger (provider: "feishu", region: "global") uses Lark copy
    const larkTrigger = imItem({
      id: "im_lark_edit",
      name: "Lark Alerts",
      provider: "feishu",
      region: "global",
      feishuAppId: "cli_lark_99",
    })
    mocks.webhooks = [larkTrigger]
    const larkView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: larkTrigger }}
      />,
    )
    expect(larkView.getByRole("heading", { name: "Edit Lark" })).toBeInTheDocument()
    fireEvent.click(larkView.getByRole("button", { name: m.community_bots_trigger_update_credentials() }))
    expect(larkView.getByPlaceholderText("Paste Lark App Secret")).toBeInTheDocument()
    expect(larkView.queryByPlaceholderText("Paste Feishu App Secret")).toBeNull()
    larkView.unmount()

    // 5. P1-6 & P2-3: Background webhook refresh updates live status without falsely dirtying untouched edit form,
    //    and pending=true shows Saving… on submit button.
    const liveInitial = webhookItem({ id: "wh_live", name: "Live CI", connectionStatus: "connected" })
    mocks.webhooks = [liveInitial]
    const liveView = renderSheet()
    fireEvent.click(liveView.getByTestId(tid.botWebhookEdit("wh_live")))
    expect(liveView.getByTestId(tid.botWebhookSubmit)).toBeDisabled()
    expect(liveView.container.querySelector('[data-status-tone="online"]')).not.toBeNull()

    mocks.webhooks = [{
      ...liveInitial,
      name: "Renamed Remotely",
      connectionStatus: "machine_offline",
      lastTriggeredAt: "2027-01-01T00:00:00.000Z",
    }]
    liveView.rerenderSheet()
    expect(liveView.container.querySelector('[data-status-tone="warning"]')).toHaveTextContent(
      m.community_bots_trigger_status_offline(),
    )
    expect(liveView.getByTestId(tid.botWebhookSubmit)).toBeDisabled()
    mocks.updating = true
    liveView.rerenderSheet()
    expect(liveView.getByTestId(tid.botWebhookSubmit)).toHaveTextContent(m.community_settings_saving())
    mocks.updating = false
    liveView.rerenderSheet()

    fireEvent.click(liveView.getByRole("button", { name: "Cancel" }))
    expect(liveView.queryByText("Discard unsaved changes?")).toBeNull()
    expect(liveView.queryByTestId(tid.botWebhookSubmit)).toBeNull()
    liveView.unmount()
  })

  it("renders actionError on Google auth failure and first-connect on placeholder", async () => {
    mocks.webhooks = []
    mocks.createWebhook.mockRejectedValueOnce(new Error("Trigger creation rate limited"))
    const view = renderSheet()

    fireEvent.click(view.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(view.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(view.getByRole("button", { name: /Continue with Google/i }))

    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_create_trigger()),
    )

    const placeholder = webhookItem({
      id: "em_placeholder_1",
      name: "Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "setup_required",
      accountEmail: null,
    })
    mocks.webhooks = [placeholder]
    view.unmount()
    mocks.createWebhook.mockClear()
    const editView = render(
      <BotWebhooksSheet
        bot={{ id: "bot_1", name: "Evan", image: null }}
        open
        onOpenChange={() => {}}
        initialView={{ kind: "edit", webhook: placeholder }}
      />,
    )
    const continueBtn = editView.getByRole("button", { name: /Continue with Google/i })
    expect(continueBtn).toBeInTheDocument()
    expect(editView.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()
    fireEvent.click(continueBtn)
    // Editing an existing placeholder reuses it (no createWebhook) and tracks gmail_oauth_start
    expect(mocks.createWebhook).not.toHaveBeenCalled()
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_start", target: "connect",
    }))
    editView.unmount()
  })

  it("keeps placeholder App Password form mounted while typing and shows replyMode", async () => {
    const placeholder = webhookItem({
      id: "em_ph_ap",
      name: "Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "setup_required",
      authType: null,
      accountEmail: null,
    })
    mocks.webhooks = [placeholder]
    mocks.updateWebhook.mockResolvedValueOnce({ webhook: { ...placeholder, accountEmail: "owner@gmail.com" } })
    mocks.connectEmail.mockResolvedValueOnce({
      ok: true, accountEmail: "owner@gmail.com", status: "connected", authType: "app_password",
    })
    const phView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT}
        open
        onOpenChange={() => {}}
        initialView={{ kind: "edit", webhook: placeholder }}
      />,
    )
    fireEvent.click(phView.getByRole("button", { name: /Use an App Password instead/i }))
    const emailInput = phView.getByTestId(tid.botEmailAddressInput)
    fireEvent.change(emailInput, { target: { value: "o" } })
    expect(phView.getByTestId(tid.botEmailAddressInput)).toHaveValue("o")
    expect(phView.getByTestId(tid.botEmailAppPasswordInput)).toBeInTheDocument()
    expect(phView.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()

    fireEvent.change(emailInput, { target: { value: "owner@gmail.com" } })
    fireEvent.submit(phView.getByTestId(tid.botWebhookSubmit).closest("form")!)
    expect(phView.getByRole("alert")).toHaveTextContent(m.community_bots_email_trigger_err_password_required())
    expect(mocks.updateWebhook).not.toHaveBeenCalled()

    fireEvent.change(phView.getByTestId(tid.botEmailAppPasswordInput), { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(phView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.connectEmail).toHaveBeenCalledWith("em_ph_ap", {
        accountEmail: "owner@gmail.com",
        appPassword: "abcdefghijklmnop",
      }),
    )
    phView.unmount()

    mocks.webhooks = []
    mocks.createWebhook.mockResolvedValueOnce({
      webhook: webhookItem({
        id: "em_fail_ap",
        name: "Gmail",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        connectionStatus: "setup_required",
        authType: null,
        accountEmail: "owner@gmail.com",
      }),
    })
    mocks.connectEmail.mockResolvedValueOnce({
      ok: false,
      code: "invalid_credentials",
      error: "Gmail rejected the email address or App Password.",
    })
    const createView = renderSheet()
    fireEvent.click(createView.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(createView.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(createView.getByRole("button", { name: /Use an App Password instead/i }))
    fireEvent.change(createView.getByTestId(tid.botEmailAddressInput), { target: { value: "owner@gmail.com" } })
    fireEvent.change(createView.getByTestId(tid.botEmailAppPasswordInput), {
      target: { value: "abcd efgh ijkl mnop" },
    })
    fireEvent.click(createView.getByTestId(tid.botWebhookSubmit))

    await waitFor(() =>
      expect(createView.getByRole("alert")).toHaveTextContent("Gmail rejected the email address or App Password."),
    )
    expect(createView.getByTestId(tid.botEmailAddressInput)).toHaveValue("owner@gmail.com")
    expect(createView.getByTestId(tid.botEmailAppPasswordInput)).toBeInTheDocument()
    expect(createView.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()
    createView.unmount()

    const errAppPassword = webhookItem({
      id: "em_err_ap",
      name: "Legacy Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "error",
      authType: "app_password",
      accountEmail: "legacy@gmail.com",
      outboundPolicy: "approval_required",
      replyMode: "draft_only",
    })
    const readOnlyEmail = webhookItem({
      id: "em_ro_1",
      name: "Read-only Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "connected",
      authType: "oauth",
      accountEmail: "ro@gmail.com",
      outboundPolicy: "approval_required",
      replyMode: "read_only",
    })
    mocks.webhooks = [errAppPassword, readOnlyEmail]
    const listView = renderSheet()
    expect(listView.getByTestId(tid.botWebhookCard("em_err_ap"))).toHaveTextContent(
      m.community_bots_email_reply_draft_label(),
    )
    expect(listView.getByTestId(tid.botWebhookCard("em_ro_1"))).toHaveTextContent(
      m.community_bots_email_reply_readonly_label(),
    )

    fireEvent.click(listView.getByTestId(tid.botWebhookEdit("em_err_ap")))
    expect(listView.getByRole("button", { name: /Update App Password/i })).toBeInTheDocument()
    expect(listView.getByTestId(tid.botEmailAppPasswordInput)).toBeInTheDocument()
    expect(listView.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()
    listView.unmount()
  })

  it("handles legacy authType:null, Tauri handoff, paused App Password edits, and live OAuth status", async () => {
    for (const status of ["connected", "error"] as const) {
      const legacyNull = webhookItem({
        id: `em_legacy_${status}`,
        name: "Legacy Gmail",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        connectionStatus: status,
        authType: null,
        accountEmail: "legacy@gmail.com",
      })
      mocks.webhooks = [legacyNull]
      const v = render(
        <BotWebhooksSheet
          bot={EVAN_BOT}
          open
          onOpenChange={() => {}}
          initialView={{ kind: "edit", webhook: legacyNull }}
        />,
      )
      expect(v.getByRole("button", { name: /Switch to Google sign-in/i })).toBeInTheDocument()
      expect(v.getByRole("button", { name: /Update App Password/i })).toBeInTheDocument()
      expect(v.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()
      v.unmount()
    }

    for (const status of ["paused", "machine_offline"] as const) {
      const hook = webhookItem({
        id: `em_${status}`,
        name: "Gmail",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        connectionStatus: status,
        authType: "app_password",
        accountEmail: "owner@gmail.com",
        replyMode: "ask_first",
        enabled: status !== "paused",
      })
      mocks.webhooks = [hook]
      mocks.updateWebhook.mockResolvedValueOnce({ webhook: { ...hook, replyMode: "draft_only" } })
      const v = render(
        <BotWebhooksSheet
          bot={EVAN_BOT}
          open
          onOpenChange={() => {}}
          initialView={{ kind: "edit", webhook: hook }}
        />,
      )
      fireEvent.click(v.getByTestId(tid.botEmailReplyMode("draft_only")))
      fireEvent.click(v.getByTestId(tid.botWebhookSubmit))
      await waitFor(() =>
        expect(mocks.updateWebhook).toHaveBeenCalledWith(
          `em_${status}`,
          expect.objectContaining({ replyMode: "draft_only" }),
        ),
      )
      expect(v.queryByRole("alert")).toBeNull()
      v.unmount()
    }

    mocks.isTauri = true
    mocks.webhooks = []
    mocks.createWebhook.mockClear()
    mocks.openExternalLink.mockClear()
    const tauriView = renderSheet()
    fireEvent.click(tauriView.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(tauriView.getByTestId(tid.botWebhookProviderSelect("gmail")))
    fireEvent.click(tauriView.getByRole("button", { name: /Continue with Google/i }))
    expect(mocks.createWebhook).not.toHaveBeenCalled()
    expect(mocks.openExternalLink).toHaveBeenCalledWith(`${window.location.origin}/c/me/bots`)
    expect(tauriView.getByRole("status")).toHaveTextContent(m.community_bots_email_tauri_browser_notice())
    tauriView.unmount()
    mocks.isTauri = false

    mocks.webhooks = []
    mocks.createWebhook.mockClear()
    let resolveCreate!: (val: { webhook: BotWebhookSummary }) => void
    mocks.createWebhook.mockImplementation(
      () => new Promise<{ webhook: BotWebhookSummary }>((r) => { resolveCreate = r }),
    )
    const dtView = renderSheet()
    fireEvent.click(dtView.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(dtView.getByTestId(tid.botWebhookProviderSelect("gmail")))
    const googleBtn = dtView.getByRole("button", { name: /Continue with Google/i })
    fireEvent.click(googleBtn)
    fireEvent.click(googleBtn)
    expect(mocks.createWebhook).toHaveBeenCalledTimes(1)
    resolveCreate({ webhook: webhookItem({ id: "em_dt_1", provider: "gmail", category: "email" }) })
    dtView.unmount()

    const liveOAuth = webhookItem({
      id: "em_live_1",
      name: "OAuth Gmail",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      connectionStatus: "connected",
      authType: "oauth",
      accountEmail: "live@gmail.com",
    })
    mocks.webhooks = [liveOAuth]
    const liveView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT}
        open
        onOpenChange={() => {}}
        initialView={{ kind: "edit", webhook: liveOAuth }}
      />,
    )
    expect(liveView.queryByRole("button", { name: /Reconnect with Google/i })).toBeNull()
    mocks.webhooks = [{ ...liveOAuth, connectionStatus: "session_expired" }]
    liveView.rerender(
      <BotWebhooksSheet
        bot={EVAN_BOT}
        open
        onOpenChange={() => {}}
        initialView={{ kind: "edit", webhook: liveOAuth }}
      />,
    )
    const reconnectBtn = liveView.getByRole("button", { name: /Reconnect with Google/i })
    expect(reconnectBtn).toBeInTheDocument()
    mocks.trackAnalyticsEvent.mockClear()
    fireEvent.click(reconnectBtn)
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_start", target: "reconnect",
    }))
    liveView.unmount()

    mocks.webhooks = [imItem({ id: "im_only_1" })]
    window.history.replaceState(null, "", "/c/me/bots#gmail_oauth_error=token_exchange_failed")
    const errTabView = renderSheet()
    await waitFor(() =>
      expect(errTabView.getByTestId(tid.botTriggersTab("email"))).toHaveAttribute("aria-selected", "true"),
    )
    expect(errTabView.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_saved_verify_gmail())
    errTabView.unmount()
  })

  it("omits default ask_first replyMode, reuses bfcache placeholders, and guards paused Gmail OAuth", async () => {
    mocks.webhooks = []
    mocks.createWebhook.mockReset()
    const createdPlaceholder = webhookItem({
      id: "em_oa_ph", name: "Gmail", provider: "gmail", category: "email",
      connectionStatus: "setup_required", enabled: true, accountEmail: null, instruction: "",
    })
    mocks.createWebhook.mockImplementation(async () => {
      mocks.webhooks = [createdPlaceholder]
      return { webhook: createdPlaceholder }
    })
    const createOAuthView = renderSheet()
    fireEvent.click(createOAuthView.getByTestId(tid.botTriggersTab("email")))
    fireEvent.click(createOAuthView.getByTestId(tid.botWebhookProviderSelect("gmail")))
    const googleStartBtn = createOAuthView.getByRole("button", { name: /Continue with Google/i })
    fireEvent.click(googleStartBtn)
    await waitFor(() => expect(mocks.createWebhook).toHaveBeenCalledTimes(1))
    expect("replyMode" in (mocks.createWebhook.mock.calls[0]?.[0] as Record<string, unknown>)).toBe(false)
    createOAuthView.rerender(<BotWebhooksSheet bot={EVAN_BOT} open onOpenChange={() => {}} />)

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    await waitFor(() => expect(googleStartBtn).toBeEnabled())
    fireEvent.click(googleStartBtn)
    await waitFor(() => expect(googleStartBtn).toBeDisabled())
    expect(mocks.createWebhook).toHaveBeenCalledTimes(1)

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
    await waitFor(() => expect(googleStartBtn).toBeEnabled())
    mocks.updateWebhook.mockReset()
    mocks.updateWebhook.mockResolvedValueOnce({
      webhook: webhookItem({
        id: "em_oa_ph", name: "Gmail", provider: "gmail", category: "email",
        connectionStatus: "setup_required", accountEmail: "bf@gmail.com",
      }),
    })
    mocks.connectEmail.mockResolvedValueOnce({
      ok: true, accountEmail: "bf@gmail.com", status: "connected",
    })
    fireEvent.click(createOAuthView.getByRole("button", { name: /Use an App Password instead/i }))
    fireEvent.change(createOAuthView.getByTestId(tid.botEmailAddressInput), { target: { value: "bf@gmail.com" } })
    fireEvent.change(createOAuthView.getByTestId(tid.botEmailAppPasswordInput), {
      target: { value: "abcd efgh ijkl mnop" },
    })
    fireEvent.click(createOAuthView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "em_oa_ph",
        expect.objectContaining({ accountEmail: "bf@gmail.com" }),
      ),
    )
    expect(mocks.createWebhook).toHaveBeenCalledTimes(1)
    createOAuthView.unmount()

    const phBackHook = webhookItem({
      id: "em_ph_back", name: "Gmail", provider: "gmail", category: "email",
      transport: "daemon_poll", connectionStatus: "setup_required", authType: null, accountEmail: null,
    })
    mocks.webhooks = [phBackHook]
    const phBackView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: phBackHook }}
      />,
    )
    fireEvent.click(phBackView.getByRole("button", { name: m.common_action_back() }))
    expect(phBackView.getByTestId(tid.botWebhookCard("em_ph_back"))).toBeInTheDocument()
    phBackView.unmount()

    const askHook = webhookItem({
      id: "em_ask_edit", name: "Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
      connectionStatus: "connected", authType: "oauth", accountEmail: "a@gmail.com", replyMode: "ask_first",
    })
    mocks.webhooks = [askHook]
    mocks.updateWebhook.mockReset()
    mocks.updateWebhook.mockResolvedValueOnce({ webhook: { ...askHook, folderOrLabel: "Work" } })
    const askView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: askHook }}
      />,
    )
    fireEvent.click(askView.getByRole("button", { name: /Mail filters & name/i }))
    fireEvent.change(askView.getByTestId(tid.botEmailFolderInput), { target: { value: "Work" } })
    fireEvent.click(askView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(mocks.updateWebhook).toHaveBeenCalledTimes(1))
    expect("replyMode" in (mocks.updateWebhook.mock.calls[0]?.[1] as Record<string, unknown>)).toBe(false)
    askView.unmount()

    const draftHook = { ...askHook, id: "em_draft_edit", replyMode: "draft_only" as const }
    mocks.webhooks = [draftHook]
    mocks.updateWebhook.mockReset()
    mocks.updateWebhook.mockResolvedValueOnce({ webhook: { ...draftHook, replyMode: "ask_first" } })
    const draftView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: draftHook }}
      />,
    )
    fireEvent.click(draftView.getByTestId(tid.botEmailReplyMode("ask_first")))
    fireEvent.click(draftView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "em_draft_edit",
        expect.objectContaining({ replyMode: "ask_first" }),
      ),
    )
    draftView.unmount()

    const pausedHook = webhookItem({
      id: "em_paused_oa", name: "Paused Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
      connectionStatus: "paused", enabled: false, authType: "app_password", accountEmail: "p@gmail.com",
    })
    mocks.webhooks = [pausedHook]
    mocks.createWebhook.mockClear()
    const pausedView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: pausedHook }}
      />,
    )
    fireEvent.click(pausedView.getByRole("button", { name: /Switch to Google sign-in/i }))
    expect(pausedView.getByRole("alert")).toHaveTextContent(m.community_bots_email_enable_before_connect())
    expect(mocks.createWebhook).not.toHaveBeenCalled()
    pausedView.unmount()

    for (const status of ["paused", "machine_offline"] as const) {
      const ph = webhookItem({
        id: `em_ph_${status}`, name: "Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
        connectionStatus: status, enabled: status !== "paused", authType: null, accountEmail: null,
      })
      mocks.webhooks = [ph]
      const v = render(
        <BotWebhooksSheet
          bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: ph }}
        />,
      )
      expect(v.getByRole("button", { name: /Continue with Google/i })).toBeInTheDocument()
      expect(v.queryByText(m.community_bots_trigger_connected())).toBeNull()
      v.unmount()
    }
  })

  it("hides Google OAuth buttons and defaults straight to App Password when gmailOAuthEnabled is false", async () => {
    mocks.gmailOAuthEnabled = false
    mocks.webhooks = []
    mocks.createWebhook.mockResolvedValueOnce({
      webhook: webhookItem({
        id: "em_ap_only", name: "Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
        connectionStatus: "setup_required", authType: "app_password", accountEmail: "ap@gmail.com",
      }),
    })
    mocks.connectEmail.mockResolvedValueOnce({ ok: true, accountEmail: "ap@gmail.com", status: "connected" })

    const createView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "create", provider: "gmail" }}
      />,
    )
    expect(createView.queryByRole("button", { name: /Continue with Google/i })).toBeNull()
    expect(createView.queryByRole("button", { name: /Use Google sign-in instead/i })).toBeNull()
    expect(createView.queryByTestId(tid.botEmailReplyMode("draft_only"))).toBeNull()
    expect(createView.queryByTestId(tid.botEmailReplyMode("read_only"))).toBeNull()
    expect(createView.getByTestId(tid.botEmailOutboundPolicy("approval_required"))).toBeInTheDocument()
    expect(createView.getByTestId(tid.botEmailOutboundPolicy("auto_send"))).toBeInTheDocument()
    expect(createView.getByTestId(tid.botEmailAddressInput)).toBeInTheDocument()
    expect(createView.getByTestId(tid.botEmailAppPasswordInput)).toBeInTheDocument()
    expect(createView.getByTestId(tid.botWebhookSubmit)).toBeInTheDocument()

    fireEvent.change(createView.getByTestId(tid.botEmailAddressInput), { target: { value: "ap@gmail.com" } })
    fireEvent.change(createView.getByTestId(tid.botEmailAppPasswordInput), {
      target: { value: "abcd efgh ijkl mnop" },
    })
    fireEvent.click(createView.getByTestId(tid.botEmailOutboundPolicy("auto_send")))
    fireEvent.click(createView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() => expect(mocks.createWebhook).toHaveBeenCalledWith(
      expect.objectContaining({ outboundPolicy: "auto_send" }),
    ))
    expect("replyMode" in (mocks.createWebhook.mock.calls.at(-1)?.[0] as Record<string, unknown>)).toBe(false)
    await waitFor(() => expect(mocks.connectEmail).toHaveBeenCalledWith("em_ap_only", {
      accountEmail: "ap@gmail.com", appPassword: "abcdefghijklmnop",
    }))
    createView.unmount()

    const legacyHook = webhookItem({
      id: "em_ap_legacy", name: "Legacy Gmail", provider: "gmail", category: "email", transport: "daemon_poll",
      connectionStatus: "connected", authType: null, accountEmail: "legacy@gmail.com",
      outboundPolicy: "approval_required",
    })
    mocks.webhooks = [legacyHook]
    const editView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: legacyHook }}
      />,
    )
    expect(editView.queryByRole("button", { name: /Switch to Google sign-in/i })).toBeNull()
    expect(editView.queryByTestId(tid.botEmailReplyMode("draft_only"))).toBeNull()
    expect(editView.getByTestId(tid.botEmailOutboundPolicy("approval_required"))).toBeInTheDocument()
    expect(editView.getByTestId(tid.botEmailOutboundPolicy("auto_send"))).toBeInTheDocument()
    expect(editView.getByRole("button", { name: /Update App Password/i })).toBeInTheDocument()
    editView.unmount()
  })

  it("handles OAuth hash handoff success, connecting indicator, error rejection, and bad hashes", async () => {
    mocks.gmailOAuthEnabled = true
    mocks.webhooks = [
      webhookItem({
        id: "em_ho_1", name: "Gmail", provider: "gmail", category: "email",
        transport: "daemon_poll", connectionStatus: "setup_required", accountEmail: null,
      }),
    ]
    mocks.connectingEmail = true
    mocks.connectEmail.mockResolvedValueOnce({
      ok: true, accountEmail: "handoff@gmail.com", status: "connected", authType: "oauth",
    })
    const payload = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_ok_1", botId: "bot_1", webhookId: "em_ho_1", accountEmail: "handoff@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${payload}`)
    mocks.trackAnalyticsEvent.mockClear()
    const okView = renderSheet()
    expect(okView.getByRole("status")).toHaveTextContent(m.community_machines_state_connecting())
    await waitFor(() =>
      expect(mocks.connectEmail).toHaveBeenCalledWith("em_ho_1", {
        authType: "oauth", accountEmail: "handoff@gmail.com", handoffToken: "tok_ok_1",
      }),
    )
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_connected_name({ name: "handoff@gmail.com" }),
      ),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_complete", outcome: "ok",
    }))
    okView.unmount()
    mocks.connectingEmail = false

    // Rejected connectEmail promise surfaces fallback error alert + error analytics
    mocks.connectEmail.mockRejectedValueOnce(new Error("Daemon unreachable"))
    mocks.trackAnalyticsEvent.mockClear()
    const errPayload = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_err_2", botId: "bot_1", webhookId: "em_ho_1", accountEmail: "handoff@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${errPayload}`)
    const rejView = renderSheet()
    await waitFor(() =>
      expect(rejView.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_saved_verify_gmail()),
    )
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_complete", outcome: "error",
    }))
    rejView.unmount()

    // Malformed URI in #gmail_oauth_error and invalid JSON in #gmail_oauth fall back cleanly
    for (const badHash of ["#gmail_oauth_error=%E0%A4%A", "#gmail_oauth=not-json"]) {
      window.history.replaceState(null, "", `/c/me/bots${badHash}`)
      const badView = renderSheet()
      await waitFor(() =>
        expect(badView.getByRole("alert")).toHaveTextContent(m.community_bots_webhook_err_saved_verify_gmail()),
      )
      badView.unmount()
    }
  })

  it("fixes Tauri web origin, surfaces legacy auto_send honestly, and reuses orphan Gmail placeholders", async () => {
    // P1-2: Tauri origins (tauri://localhost and http://tauri.localhost) fall back to https://alook.ai/c/me/bots
    const origLocation = window.location
    mocks.isTauri = true
    mocks.webhooks = []
    for (const fakeOrigin of [
      { protocol: "tauri:", hostname: "localhost", origin: "tauri://localhost" },
      { protocol: "http:", hostname: "tauri.localhost", origin: "http://tauri.localhost" },
    ]) {
      mocks.openExternalLink.mockClear()
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...origLocation, ...fakeOrigin, pathname: "/c/me/bots", search: "", hash: "" },
      })
      const v = render(
        <BotWebhooksSheet
          bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "create", provider: "gmail" }}
        />,
      )
      fireEvent.click(v.getByRole("button", { name: /Continue with Google/i }))
      expect(mocks.openExternalLink).toHaveBeenCalledWith("https://alook.ai/c/me/bots")
      v.unmount()
    }
    Object.defineProperty(window, "location", { configurable: true, value: origLocation })
    mocks.isTauri = false

    // P1-3: legacy outboundPolicy="auto_send" selects "Send automatically" (never "Ask me first")
    // and switching to "Ask me first" explicitly saves outboundPolicy="approval_required"
    const autoSendHook = webhookItem({
      id: "em_legacy_auto", name: "Auto Gmail", provider: "gmail", category: "email",
      transport: "daemon_poll", connectionStatus: "connected", authType: "app_password",
      accountEmail: "auto@gmail.com", outboundPolicy: "auto_send", replyMode: "ask_first",
    })
    mocks.webhooks = [autoSendHook]
    mocks.updateWebhook.mockResolvedValueOnce({
      webhook: { ...autoSendHook, outboundPolicy: "approval_required", replyMode: "ask_first" },
    })
    const autoView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "edit", webhook: autoSendHook }}
      />,
    )
    expect(autoView.getByTestId(tid.botEmailOutboundPolicy("auto_send"))).toHaveAttribute("data-selected", "true")
    expect(autoView.getByTestId(tid.botEmailReplyMode("ask_first"))).not.toHaveAttribute("data-selected")
    fireEvent.click(autoView.getByTestId(tid.botEmailReplyMode("ask_first")))
    fireEvent.click(autoView.getByTestId(tid.botWebhookSubmit))
    await waitFor(() =>
      expect(mocks.updateWebhook).toHaveBeenCalledWith(
        "em_legacy_auto",
        expect.objectContaining({ outboundPolicy: "approval_required" }),
      ),
    )
    autoView.unmount()

    // P2-2: creating Gmail via Google OAuth reuses an existing default unconnected placeholder
    const existingPlaceholder = webhookItem({
      id: "em_orphan_reuse", name: "Gmail", provider: "gmail", category: "email",
      transport: "daemon_poll", connectionStatus: "setup_required", enabled: true, accountEmail: null, instruction: "",
    })
    mocks.webhooks = [existingPlaceholder]
    mocks.createWebhook.mockClear()
    const reuseView = render(
      <BotWebhooksSheet
        bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "create", provider: "gmail" }}
      />,
    )
    fireEvent.click(reuseView.getByRole("button", { name: /Continue with Google/i }))
    expect(mocks.createWebhook).not.toHaveBeenCalled()
    reuseView.unmount()

    // P2-2 negative: custom-named or custom-instruction unconnected Gmail triggers must NOT be hijacked
    for (const customHook of [
      webhookItem({
        id: "em_custom_name", name: "Work Gmail", provider: "gmail", category: "email",
        transport: "daemon_poll", connectionStatus: "setup_required", enabled: true, accountEmail: null,
        instruction: "",
      }),
      webhookItem({
        id: "em_custom_instr", name: "Gmail", provider: "gmail", category: "email",
        transport: "daemon_poll", connectionStatus: "setup_required", enabled: true, accountEmail: null,
        instruction: "Triage urgent mail",
      }),
    ]) {
      mocks.webhooks = [customHook]
      mocks.createWebhook.mockReset()
      mocks.createWebhook.mockResolvedValueOnce({
        webhook: webhookItem({
          id: "em_fresh_ph", name: "Gmail", provider: "gmail", category: "email",
          connectionStatus: "setup_required", enabled: true, accountEmail: null, instruction: "",
        }),
      })
      const customView = render(
        <BotWebhooksSheet
          bot={EVAN_BOT} open onOpenChange={() => {}} initialView={{ kind: "create", provider: "gmail" }}
        />,
      )
      fireEvent.click(customView.getByRole("button", { name: /Continue with Google/i }))
      await waitFor(() => expect(mocks.createWebhook).toHaveBeenCalledTimes(1))
      customView.unmount()
    }
  })

  it("completes StrictMode handoff success & error after consumeHandoff clears pendingGmailOAuth", async () => {
    mocks.gmailOAuthEnabled = true
    mocks.webhooks = [
      imItem({ id: "im_first_1" }),
      webhookItem({
        id: "em_strict_1", name: "Gmail", provider: "gmail", category: "email",
        transport: "daemon_poll", connectionStatus: "setup_required", accountEmail: null,
      }),
    ]

    function IntegratedOAuthHost() {
      const [sheetOpen, setSheetOpen] = useState(false)
      const handoff = useGmailOAuthHandoff({
        bots: [EVAN_BOT],
        botsResolved: true,
        openWebhooks: () => setSheetOpen(true),
        onError: (msg) => mocks.toastError(msg),
      })
      return (
        <BotWebhooksSheet
          bot={EVAN_BOT}
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          pendingGmailOAuth={handoff.pendingHandoff}
          onConsumeGmailOAuth={handoff.consumeHandoff}
        />
      )
    }

    // Success path under StrictMode with async connectEmail settling AFTER consumeHandoff
    let resolveOk!: (res: { ok: true; accountEmail: string; status: "connected"; authType: "oauth" }) => void
    mocks.connectEmail.mockReset()
    mocks.connectEmail.mockImplementationOnce(
      () => new Promise((r) => { resolveOk = r }),
    )
    mocks.toastSuccess.mockClear()
    mocks.trackAnalyticsEvent.mockClear()
    const okFrag = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_sheet_strict_ok", botId: "bot_1", webhookId: "em_strict_1",
      accountEmail: "strict@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${okFrag}`)
    const okHost = render(<StrictMode><IntegratedOAuthHost /></StrictMode>)
    await waitFor(() => expect(mocks.connectEmail).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveOk({ ok: true, accountEmail: "strict@gmail.com", status: "connected", authType: "oauth" })
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        m.community_bots_webhook_toast_connected_name({ name: "strict@gmail.com" }),
      ),
    )
    expect(okHost.getByTestId(tid.botTriggersTab("email"))).toHaveAttribute("aria-selected", "true")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_complete", outcome: "ok",
    }))
    okHost.unmount()

    // Error path under StrictMode with async connectEmail settling AFTER consumeHandoff
    let resolveErr!: (res: { ok: false; code: "token_expired"; error: string }) => void
    mocks.connectEmail.mockReset()
    mocks.connectEmail.mockImplementationOnce(
      () => new Promise((r) => { resolveErr = r }),
    )
    mocks.toastError.mockClear()
    mocks.trackAnalyticsEvent.mockClear()
    const errFrag = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_sheet_strict_err", botId: "bot_1", webhookId: "em_strict_1",
      accountEmail: "strict@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${errFrag}`)
    const errHost = render(<StrictMode><IntegratedOAuthHost /></StrictMode>)
    await waitFor(() => expect(mocks.connectEmail).toHaveBeenCalledTimes(1))
    await act(async () => {
      resolveErr({ ok: false, code: "token_expired", error: "OAuth grant expired" })
      await Promise.resolve()
    })
    await waitFor(() => expect(errHost.getByRole("alert")).toHaveTextContent("OAuth grant expired"))
    expect(mocks.toastError).toHaveBeenCalledWith("OAuth grant expired")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      name: "bot_triggers.gmail_oauth_complete", outcome: "error",
    }))
    errHost.unmount()
  })

  it("maps WeChatQrPanel domain codes to localized errors", async () => {
    const { WeChatQrPanel } = await import("./bot-webhooks-reveal-panels")
    const webhook = webhookItem({
      id: "wh_wx",
      name: "WeChat",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      connectionStatus: "setup_required",
      machineName: "Studio Mac",
    })
    const cases: Array<[string, () => string]> = [
      ["trigger_paused", () => m.community_bots_err_trigger_paused()],
      ["machine_offline", () => m.community_machines_err_offline()],
      ["daemon_upgrade_required", () => m.community_bots_err_wechat_upgrade()],
    ]
    for (const [domainCode, expected] of cases) {
      const onStartQr = vi.fn().mockRejectedValueOnce({ domainCode })
      const view = render(
        <WeChatQrPanel botId="bot_1" webhook={webhook} starting={false} onStartQr={onStartQr} onBack={vi.fn()} />,
      )
      const highlightedMachine = view.container.querySelector<HTMLElement>("p span.font-medium.text-foreground")
      expect(highlightedMachine?.textContent).toBe("Studio Mac")
      fireEvent.click(view.getByTestId("bot-im-qr-generate"))
      await waitFor(() => expect(view.getByRole("alert")).toHaveTextContent(expected()))
      view.unmount()
    }
  })

  it("shows dedicated local mail note on connected OAuth Gmail edit instead of the security heading", () => {
    mocks.webhooks = [
      webhookItem({
        id: "em_oauth_1",
        name: "Gmail",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        accountEmail: "owner@gmail.com",
        authType: "oauth",
        connectionStatus: "connected",
        machineName: "MacBook Pro",
        machineOnline: true,
      }),
    ]
    const view = renderSheet()
    fireEvent.click(view.getByTestId(tid.botWebhookEdit("em_oauth_1")))
    expect(view.getByText(m.community_bots_email_connected_local_note())).toBeInTheDocument()
    expect(view.queryByText(m.security_boundary_local_heading())).toBeNull()
    view.unmount()
  })
})
