import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { BotTriggerRequestPayload, BotWebhookSummary } from "@alook/shared"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
}))

vi.mock("@/lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api/client")>()
  return {
    ...actual,
    apiFetch: mocks.request,
  }
})

import { BotTriggerRequestCard } from "./bot-trigger-request-card"

function webhookFixture(overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary {
  return {
    id: "wh-1",
    botId: "bot-1",
    name: "alook CI",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    enabled: true,
    hasSigningSecret: true,
    hasOutboundCredentials: false,
    connectionStatus: "connected",
    eventFilter: ["workflow_run.completed"],
    payloadFilter: null,
    coalesce: null,
    instruction: "Summarize failed CI jobs.",
    accessPolicy: "allowlist",
    allowedSenders: [],
    requireMentionInGroups: true,
    region: null,
    feishuAppId: null,
    botUsername: null,
    pairingCode: null,
    pairingExpiresAt: null,
    machineName: null,
    machineOnline: null,
    daemonLastError: null,
    botAccountLabel: null,
    lastTriggeredAt: null,
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    lastDelivery: null,
    ...overrides,
  }
}

function requestFixture(
  overrides: Partial<BotTriggerRequestPayload> = {},
): BotTriggerRequestPayload {
  return {
    requestId: "req-1",
    status: "pending",
    requesterId: "bot-1",
    ownerUserId: "owner-1",
    createdAt: "2026-12-08T10:00:00.000Z",
    resolvedAt: null,
    action: "create",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    targetTriggerId: null,
    targetName: "alook CI",
    reason: "Watch workflow_run failures on main.",
    create: {
      name: "alook CI",
      eventFilter: ["workflow_run.completed"],
      instruction: "Summarize failed CI jobs.",
    },
    result: null,
    ...overrides,
  }
}

function approvedPayload(
  req: BotTriggerRequestPayload,
  triggerId: string,
  extraResult: Record<string, unknown> = {},
  resolvedAt = "2026-12-08T10:01:00.000Z",
): BotTriggerRequestPayload {
  return {
    ...req,
    status: "approved",
    resolvedAt,
    result: {
      triggerId,
      name: req.targetName ?? "",
      provider: req.provider,
      category: req.category,
      transport: req.transport,
      ...extraResult,
    },
  }
}

function gmailRequest(overrides: Partial<BotTriggerRequestPayload> = {}): BotTriggerRequestPayload {
  return requestFixture({
    provider: "gmail",
    category: "email",
    transport: "daemon_poll",
    targetName: "Work Gmail",
    ...overrides,
  })
}

function renderCard(request: BotTriggerRequestPayload, messageId: string, viewerUserId = "owner-1") {
  return render(<BotTriggerRequestCard request={request} messageId={messageId} viewerUserId={viewerUserId} />)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("BotTriggerRequestCard", () => {
  it("approves a GitHub webhook create request and reveals one-time credentials locally", async () => {
    const req = requestFixture()
    const approved = approvedPayload(req, "wh-gh-1", { connectionStatus: "connected" })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approved,
      webhook: webhookFixture({ id: "wh-gh-1" }),
      webhookUrl: "https://alook.test/api/webhooks/wh-gh-1/secret-token",
      signingSecret: "whsec_github_12345678",
    })

    renderCard(req, "msg-1")

    expect(screen.getByTestId(tid.botTriggerRequestCard)).toHaveAttribute(
      "data-request-status",
      "pending",
    )
    expect(screen.getByText("alook CI")).toBeInTheDocument()
    expect(screen.getByText("workflow_run.completed")).toBeInTheDocument()
    expect(screen.getByText("Summarize failed CI jobs.")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "/api/community/bots/trigger-requests/req-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ decision: "approve" }),
        }),
      ),
    )

    expect(screen.getByTestId(tid.botTriggerRequestCard)).toHaveAttribute(
      "data-request-status",
      "approved",
    )
    expect(screen.getByTestId(tid.botTriggerCredentialsPanel)).toBeInTheDocument()
    expect(screen.getByTestId(tid.botTriggerUrlValue)).toHaveValue(
      "https://alook.test/api/webhooks/wh-gh-1/secret-token",
    )
    expect(screen.getByTestId(tid.botTriggerSecretValue)).toHaveValue("whsec_github_12345678")
    expect(screen.queryByTestId(tid.botTriggerApprove)).toBeNull()
  })

  it("validates Telegram Bot Token, retries after 4xx error while staying pending, and reveals pairing code", async () => {
    const req = requestFixture({
      requestId: "req-tg",
      provider: "telegram",
      category: "im",
      targetName: "Telegram",
      reason: "Connect Telegram DM for alerts.",
      create: {
        name: "Telegram",
        instruction: "",
        accessPolicy: "allowlist",
        requireMentionInGroups: true,
      },
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-tg" viewerUserId="owner-1" />)

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/Bot Token is required/i)
    expect(mocks.request).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "bad-token" },
    })
    mocks.request.mockRejectedValueOnce(new Error("Telegram rejected the bot token"))
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Telegram rejected the bot token"),
    )
    expect(screen.getByTestId(tid.botTriggerRequestCard)).toHaveAttribute(
      "data-request-status",
      "pending",
    )

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "123456:AAValidToken" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-tg-1", {
        connectionStatus: "pairing_required",
        botUsername: "alook_test_bot",
      }, "2026-12-08T10:02:00.000Z"),
      webhook: webhookFixture({
        id: "wh-tg-1",
        provider: "telegram",
        category: "im",
        name: "Telegram",
        hasOutboundCredentials: true,
        connectionStatus: "pairing_required",
        botUsername: "alook_test_bot",
        pairingCode: "482910",
        pairingExpiresAt: "2026-12-08T10:12:00.000Z",
      }),
      pairingCode: "482910",
      pairingExpiresAt: "2026-12-08T10:12:00.000Z",
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenLastCalledWith(
        "/api/community/bots/trigger-requests/req-tg",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ decision: "approve", botToken: "123456:AAValidToken" }),
        }),
      ),
    )

    expect(screen.getByTestId(tid.botTriggerPairingPanel)).toBeInTheDocument()
    expect(screen.getByTestId(tid.botTriggerPairingCode)).toHaveTextContent("482 910")
    expect(screen.getByRole("link", { name: "Open @alook_test_bot" })).toHaveAttribute(
      "href",
      "https://t.me/alook_test_bot?start=482910",
    )

    mocks.request.mockResolvedValueOnce({
      webhook: webhookFixture({
        id: "wh-tg-1",
        provider: "telegram",
        category: "im",
        name: "Telegram",
        pairingCode: "771204",
      }),
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerPairingRefresh))

    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerPairingCode)).toHaveTextContent("771 204"),
    )
  })

  it("pre-fills Feishu App ID, omits blank optional security fields, and reveals Event Callback URL", async () => {
    const req = requestFixture({
      requestId: "req-fs",
      provider: "feishu",
      category: "im",
      targetName: "Feishu Ops",
      reason: "Connect Feishu bot for incident triage.",
      create: {
        name: "Feishu Ops",
        instruction: "",
        feishuRegion: "cn",
        feishuAppId: "cli_prefilled_123",
      },
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-fs" viewerUserId="owner-1" />)

    expect(screen.getByTestId(tid.botTriggerFeishuAppIdInput)).toHaveValue("cli_prefilled_123")
    fireEvent.change(screen.getByTestId(tid.botTriggerFeishuAppSecretInput), {
      target: { value: "sec_feishu_xyz" },
    })

    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-fs-1", { connectionStatus: "pairing_required" }, "2026-12-08T10:03:00.000Z"),
      webhook: webhookFixture({
        id: "wh-fs-1",
        provider: "feishu",
        category: "im",
        name: "Feishu Ops",
        feishuAppId: "cli_prefilled_123",
        pairingCode: "112233",
      }),
      webhookUrl: "https://alook.test/api/im/feishu/wh-fs-1",
      pairingCode: "112233",
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "/api/community/bots/trigger-requests/req-fs",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({
            decision: "approve",
            feishuAppId: "cli_prefilled_123",
            feishuAppSecret: "sec_feishu_xyz",
          }),
        }),
      ),
    )

    expect(screen.getByLabelText("Event Callback URL")).toHaveValue(
      "https://alook.test/api/im/feishu/wh-fs-1",
    )
    expect(screen.getByTestId(tid.botTriggerPairingCode)).toHaveTextContent("112 233")
  })

  it("renders Lark approval card with Lark copy and submits App ID/Secret cleanly", async () => {
    const req = requestFixture({
      requestId: "req-lk",
      provider: "lark",
      category: "im",
      targetName: "Lark Ops",
      reason: "Connect Lark bot for global alerts.",
      create: {
        name: "Lark Ops",
        instruction: "",
        feishuAppId: "cli_lark_123",
      },
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-lk" viewerUserId="owner-1" />)

    expect(screen.getByPlaceholderText("Paste Lark App Secret")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "How to get a Lark App ID & Secret" })).toBeInTheDocument()
    expect(screen.getByTestId(tid.botTriggerFeishuAppIdInput)).toHaveValue("cli_lark_123")
    expect(screen.queryByText("cli_lark_123")).not.toBeInTheDocument()
    fireEvent.change(screen.getByTestId(tid.botTriggerFeishuAppSecretInput), {
      target: { value: "sec_lark_xyz" },
    })

    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-lk-1", { connectionStatus: "setup_required" }, "2026-12-08T10:03:00.000Z"),
      webhook: webhookFixture({
        id: "wh-lk-1",
        provider: "lark",
        category: "im",
        name: "Lark Ops",
        region: "global",
        feishuAppId: "cli_lark_123",
      }),
      webhookUrl: "https://alook.test/api/webhooks/bot/tok_lk_1",
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() =>
      expect(screen.getByLabelText("Event Callback URL")).toHaveValue(
        "https://alook.test/api/webhooks/bot/tok_lk_1",
      ),
    )
  })

  it("supports Stripe external-secret post-approval key save flow", async () => {
    const req = requestFixture({
      requestId: "req-stripe",
      provider: "stripe",
      category: "webhook",
      targetName: "Billing alerts",
      reason: "Track failed subscription invoices.",
      create: {
        name: "Billing alerts",
        instruction: "Notify billing channel.",
        eventFilter: ["invoice.payment_failed"],
      },
    })

    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-stripe-1", { connectionStatus: "setup_required" }, "2026-12-08T10:04:00.000Z"),
      webhook: webhookFixture({
        id: "wh-stripe-1",
        provider: "stripe",
        name: "Billing alerts",
        hasSigningSecret: false,
        connectionStatus: "setup_required",
      }),
      webhookUrl: "https://alook.test/api/webhooks/wh-stripe-1/tok",
      signingSecret: null,
    })

    renderCard(req, "msg-stripe")

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerExternalSecretInput)).toBeInTheDocument(),
    )
    expect(screen.getByTestId(tid.botTriggerUrlValue)).toHaveValue(
      "https://alook.test/api/webhooks/wh-stripe-1/tok",
    )

    fireEvent.change(screen.getByTestId(tid.botTriggerExternalSecretInput), {
      target: { value: "whsec_stripe_live_987654" },
    })
    mocks.request.mockResolvedValueOnce({
      webhook: webhookFixture({
        id: "wh-stripe-1",
        provider: "stripe",
        name: "Billing alerts",
        hasSigningSecret: true,
        connectionStatus: "connected",
      }),
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerExternalSecretSave))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenLastCalledWith(
        "/api/community/bots/bot-1/webhooks/wh-stripe-1",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ signingSecret: "whsec_stripe_live_987654" }),
        }),
      ),
    )

    expect(
      screen.getByText(/Security key saved — Stripe triggers are active/i),
    ).toBeInTheDocument()
  })

  it("approves WeChat create request and opens inline QR login panel", async () => {
    const req = requestFixture({
      requestId: "req-wx",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      targetName: "WeChat Personal",
      reason: "Receive 1:1 messages on personal WeChat.",
      create: {
        name: "WeChat Personal",
        instruction: "",
      },
    })

    mocks.request.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === "/api/community/bots/trigger-requests/req-wx" && init?.method === "PATCH") {
        return Promise.resolve({
          botTrigger: approvedPayload(req, "wh-wx-1", { connectionStatus: "scan_required" }, "2026-12-08T10:05:00.000Z"),
          webhook: webhookFixture({
            id: "wh-wx-1",
            provider: "wechat",
            category: "im",
            transport: "daemon_poll",
            name: "WeChat Personal",
            machineName: "Gus MacBook",
            machineOnline: true,
            connectionStatus: "scan_required",
          }),
        })
      }
      if (url === "/api/community/bots/bot-1/webhooks/wh-wx-1/im-qr" && init?.method === "POST") {
        return Promise.resolve({
          sessionId: "qr-sess-1",
          qrUrl: "https://weixin.qq.com/x/example-qr-payload",
          status: "pending",
          expiresAt: "2026-12-08T10:10:00.000Z",
        })
      }
      if (url === "/api/community/bots/bot-1/webhooks/wh-wx-1/im-qr") {
        return Promise.resolve({
          triggerId: "wh-wx-1",
          connectionStatus: "scan_required",
          qrStatus: "pending",
          sessionId: "qr-sess-1",
          qrUrl: "https://weixin.qq.com/x/example-qr-payload",
          expiresAt: "2026-12-08T10:10:00.000Z",
          botAccountLabel: null,
          error: null,
        })
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`))
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-wx" viewerUserId="owner-1" />)

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() => expect(screen.getByTestId(tid.botTriggerQrPanel)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerQrSvg)).toBeInTheDocument())
    expect(screen.getByTestId(tid.botTriggerQrStatus)).toHaveTextContent(
      /Scan with WeChat on your phone/i,
    )
  })

  it("renders update diff + owner secret input when updateCredentials is true", async () => {
    const req = requestFixture({
      requestId: "req-upd",
      action: "update",
      provider: "slack",
      category: "im",
      targetTriggerId: "wh-sl-1",
      targetName: "Slack Ops",
      reason: "Rotate Slack bot token after app reinstall.",
      create: undefined,
      update: {
        updateCredentials: true,
      },
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-upd" viewerUserId="owner-1" />)

    expect(screen.getByText("Proposed changes")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/Fill in at least one updated field/i)

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "xoxb-rotated-token-999" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-sl-1", { connectionStatus: "connected" }, "2026-12-08T10:06:00.000Z"),
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "/api/community/bots/trigger-requests/req-upd",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({
            decision: "approve",
            botToken: "xoxb-rotated-token-999",
          }),
        }),
      ),
    )
    expect(screen.getByText("Changes applied.")).toBeInTheDocument()
  })

  it("validates Slack signing secret & bot token and reveals Event Request URL on approve", async () => {
    const req = requestFixture({
      requestId: "req-slack",
      provider: "slack",
      category: "im",
      targetName: "Slack Support",
      reason: "Reply to @mentions in #support.",
      create: {
        name: "Slack Support",
        instruction: "Keep replies concise.",
        accessPolicy: "allowlist",
        requireMentionInGroups: true,
      },
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-slack" viewerUserId="owner-1" />)

    fireEvent.change(screen.getByTestId(tid.botTriggerSigningSecretInput), {
      target: { value: "short" },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/at least 8 characters/i)

    fireEvent.change(screen.getByTestId(tid.botTriggerSigningSecretInput), {
      target: { value: "slack_signing_secret_1234" },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/Slack Bot Token/i)

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "xoxb-123-456-abc" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(req, "wh-sl-2", { connectionStatus: "pairing_required" }, "2026-12-08T10:06:30.000Z"),
      webhook: webhookFixture({
        id: "wh-sl-2",
        provider: "slack",
        category: "im",
        name: "Slack Support",
        hasSigningSecret: true,
        hasOutboundCredentials: true,
        pairingCode: "904128",
      }),
      webhookUrl: "https://alook.test/api/im/slack/wh-sl-2",
      pairingCode: "904128",
    })

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(screen.getByLabelText("Event Request URL")).toHaveValue(
        "https://alook.test/api/im/slack/wh-sl-2",
      ),
    )
    expect(screen.getByTestId(tid.botTriggerPairingCode)).toHaveTextContent("904 128")
  })

  it("allows opening WeChat QR on an already-approved card and shows confirmed state", async () => {
    const approvedWeChat = approvedPayload(requestFixture({
      requestId: "req-wx-done",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      targetName: "WeChat Personal",
      reason: "1:1 personal WeChat messages.",
      create: { name: "WeChat Personal", instruction: "" },
    }), "wh-wx-done", { connectionStatus: "scan_required" }, "2026-12-08T10:06:45.000Z")

    mocks.request.mockResolvedValueOnce({
      triggerId: "wh-wx-done",
      connectionStatus: "connected",
      qrStatus: "confirmed",
      sessionId: "qr-done",
      qrUrl: null,
      expiresAt: null,
      botAccountLabel: "wxid_gustavo",
      error: null,
    })

    render(
      <BotTriggerRequestCard
        request={approvedWeChat}
        messageId="msg-wx-done"
        viewerUserId="owner-1"
      />,
    )

    fireEvent.click(screen.getByTestId(tid.botTriggerQrOpen))

    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerQrStatus)).toHaveTextContent(/Connected via/i),
    )
    expect(screen.getByText("wxid_gustavo")).toBeInTheDocument()
  })

  it("handles allow_sender, delete, decline, and non-owner read-only states", async () => {
    const allowReq = requestFixture({
      requestId: "req-allow",
      action: "allow_sender",
      provider: "telegram",
      category: "im",
      targetTriggerId: "wh-tg-1",
      targetName: "Telegram",
      reason: "Allow teammate to ping the bot.",
      create: undefined,
      allowSender: {
        senderId: "tg_user_42",
        senderLabel: "Alice",
        chatLabel: "Ops Group",
      },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(allowReq, "wh-tg-1", { added: true, senderId: "tg_user_42" }, "2026-12-08T10:07:00.000Z"),
      added: true,
    })

    const { rerender } = render(
      <BotTriggerRequestCard request={allowReq} messageId="msg-allow" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("tg_user_42")).toBeInTheDocument()
    expect(screen.getByText("Alice")).toBeInTheDocument()
    expect(screen.getByText("Ops Group")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByText("Sender added to approved list.")).toBeInTheDocument())

    const deleteReq = requestFixture({
      requestId: "req-del",
      action: "delete",
      provider: "github",
      targetTriggerId: "wh-gh-1",
      targetName: "Old CI hook",
      reason: "Repository archived.",
      create: undefined,
    })
    rerender(
      <BotTriggerRequestCard request={deleteReq} messageId="msg-del" viewerUserId="other-user" />,
    )
    expect(screen.queryByTestId(tid.botTriggerApprove)).toBeNull()
    expect(screen.getByRole("status")).toHaveTextContent(/Waiting for the bot's owner to approve/)

    rerender(
      <BotTriggerRequestCard request={deleteReq} messageId="msg-del" viewerUserId="owner-1" />,
    )
    expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent("Remove connection")
    expect(screen.getByText(/New GitHub activity will no longer notify this bot\./)).toBeInTheDocument()
    mocks.request.mockResolvedValueOnce({
      botTrigger: {
        ...deleteReq,
        status: "declined",
        resolvedAt: "2026-12-08T10:08:00.000Z",
        result: null,
      },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerDecline))
    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerRequestCard)).toHaveAttribute(
        "data-request-status",
        "declined",
      ),
    )
  })

  it("renders payloadFilter and coalesce on create/update cards and allows updateCredentials approval with filter changes", async () => {
    const createReq = requestFixture({
      requestId: "req-pf-create",
      action: "create",
      provider: "github",
      targetName: "GitHub CI",
      create: {
        name: "GitHub CI",
        eventFilter: ["workflow_run.completed"],
        payloadFilter: {
          match: "all",
          rules: [
            { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
            { path: "workflow_run.conclusion", op: "in", value: ["failure", "timed_out"] },
          ],
        },
        coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
        instruction: "Summarize failures.",
      },
    })

    const { rerender } = render(
      <BotTriggerRequestCard request={createReq} messageId="msg-pf-c" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Match rules · All")).toBeInTheDocument()
    expect(screen.getByText('workflow_run.name does not equal "Cache Cleanup"')).toBeInTheDocument()
    expect(screen.getByText("workflow_run.conclusion is one of [failure, timed_out]")).toBeInTheDocument()
    expect(screen.getByText("Limit duplicate alerts")).toBeInTheDocument()
    expect(screen.getByText("60s cooldown · by workflow_run.name")).toBeInTheDocument()

    const updateClearReq = requestFixture({
      requestId: "req-pf-update",
      action: "update",
      provider: "stripe",
      targetTriggerId: "wh-stripe-1",
      targetName: "Billing alerts",
      create: undefined,
      update: {
        updateCredentials: true,
        payloadFilter: null,
        coalesce: null,
      },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: { ...updateClearReq, status: "approved", resolvedAt: "2026-12-17T10:00:00.000Z" },
      webhook: webhookFixture({ id: "wh-stripe-1", provider: "stripe", name: "Billing alerts" }),
    })

    rerender(
      <BotTriggerRequestCard request={updateClearReq} messageId="msg-pf-u" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Clear match rules")).toBeInTheDocument()
    expect(screen.getByText("Turn off duplicate limit")).toBeInTheDocument()

    // hasOtherUpdateFields() includes payloadFilter & coalesce, so owner can approve without entering a new secret
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1))

    const updateSetReq = requestFixture({
      requestId: "req-pf-update-set",
      action: "update",
      provider: "sentry",
      targetTriggerId: "wh-sentry-1",
      targetName: "Sentry Prod",
      create: undefined,
      update: {
        payloadFilter: {
          match: "any",
          rules: [{ path: "data.issue.level", op: "eq", value: "fatal" }],
        },
        coalesce: { windowSec: 120, keyPath: null },
      },
    })
    rerender(
      <BotTriggerRequestCard request={updateSetReq} messageId="msg-pf-us" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Match rules · Any")).toBeInTheDocument()
    expect(screen.getByText('data.issue.level equals "fatal"')).toBeInTheDocument()
    expect(screen.getByText("120s cooldown · per event type")).toBeInTheDocument()
  })

  it("approves Gmail updateCredentials-only requests (P0-1), narrows post-approval states (P1-3), and shows accountEmail on non-owner/declined create (P2)", async () => {
    const emailUpdateCredsReq = gmailRequest({
      requestId: "req-gm-reauth",
      action: "update",
      targetTriggerId: "wh-gm-1",
      create: undefined,
      update: { updateCredentials: true },
    })

    mocks.request
      .mockResolvedValueOnce({
        botTrigger: approvedPayload(emailUpdateCredsReq, "wh-gm-1", {}, "2026-12-22T10:00:00.000Z"),
        webhook: webhookFixture({ id: "wh-gm-1", provider: "gmail", category: "email", transport: "daemon_poll", name: "Work Gmail" }),
      })
      .mockResolvedValueOnce({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })

    const { rerender } = renderCard(emailUpdateCredsReq, "msg-gm-reauth")
    fireEvent.change(screen.getByTestId(tid.botTriggerEmailAddressInput), { target: { value: "owner@gmail.com" } })
    fireEvent.change(screen.getByTestId(tid.botTriggerEmailAppPasswordInput), { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2))
    expect(mocks.request).toHaveBeenNthCalledWith(
      1,
      "/api/community/bots/trigger-requests/req-gm-reauth",
      expect.objectContaining({ method: "PATCH" }),
    )
    expect(mocks.request).toHaveBeenNthCalledWith(
      2,
      "/api/community/bots/bot-1/triggers/wh-gm-1/email/connect",
      expect.objectContaining({ method: "POST" }),
    )
    await waitFor(() => expect(screen.getByText("Gmail connected")).toBeInTheDocument())

    // P1-3: Approved Gmail allow_sender & non-credential update NEVER show "Gmail connected" or App Password inputs
    const emailAllowApproved = approvedPayload(gmailRequest({
      requestId: "req-gm-allow",
      action: "allow_sender",
      targetTriggerId: "wh-gm-1",
      create: undefined,
      allowSender: { senderId: "alice@example.com" },
    }), "wh-gm-1", { added: true, senderId: "alice@example.com" })
    rerender(<BotTriggerRequestCard request={emailAllowApproved} messageId="msg-gm-allow" viewerUserId="owner-1" />)
    expect(screen.getByText("Sender added to approved list.")).toBeInTheDocument()
    expect(screen.queryByText("Gmail connected")).toBeNull()
    expect(screen.queryByTestId(tid.botTriggerEmailAppPasswordInput)).toBeNull()

    const emailPauseApproved = approvedPayload(gmailRequest({
      requestId: "req-gm-pause",
      action: "update",
      targetTriggerId: "wh-gm-1",
      create: undefined,
      update: { enabled: false },
    }), "wh-gm-1")
    rerender(<BotTriggerRequestCard request={emailPauseApproved} messageId="msg-gm-pause" viewerUserId="owner-1" />)
    expect(screen.getByText("Changes applied.")).toBeInTheDocument()
    expect(screen.queryByText("Gmail connected")).toBeNull()
    expect(screen.queryByTestId(tid.botTriggerEmailAppPasswordInput)).toBeNull()

    // P2: Declined / non-owner Gmail create card shows Account email row in BotTriggerProposalDetails
    const emailDeclinedCreate = gmailRequest({
      requestId: "req-gm-declined",
      status: "declined",
      action: "create",
      create: { name: "Work Gmail", instruction: "", accountEmail: "owner@gmail.com", outboundPolicy: "approval_required", readScope: "allowed_senders" },
    })
    rerender(<BotTriggerRequestCard request={emailDeclinedCreate} messageId="msg-gm-declined" viewerUserId="other-user" />)
    expect(screen.getByText("Account")).toBeInTheDocument()
    expect(screen.getByText("owner@gmail.com")).toBeInTheDocument()
  })

  it("keeps retry form visible when Gmail updateCredentials connect fails on an already-connected trigger and recovers on retry", async () => {
    const emailReauthReq = gmailRequest({
      requestId: "req-gm-reauth-fail",
      action: "update",
      targetTriggerId: "wh-gm-connected",
      create: undefined,
      update: { updateCredentials: true },
    })

    mocks.request
      .mockResolvedValueOnce({
        botTrigger: approvedPayload(emailReauthReq, "wh-gm-connected", { connectionStatus: "connected" }, "2026-12-22T10:15:00.000Z"),
        webhook: webhookFixture({
          id: "wh-gm-connected",
          provider: "gmail",
          category: "email",
          transport: "daemon_poll",
          connectionStatus: "connected",
          name: "Work Gmail",
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        code: "invalid_credentials",
        error: "Gmail rejected the email address or App Password.",
      })
      .mockResolvedValueOnce({
        ok: true,
        accountEmail: "owner@gmail.com",
        status: "connected",
      })

    renderCard(emailReauthReq, "msg-gm-reauth-fail")
    fireEvent.change(screen.getByTestId(tid.botTriggerEmailAddressInput), { target: { value: "owner@gmail.com" } })
    fireEvent.change(screen.getByTestId(tid.botTriggerEmailAppPasswordInput), { target: { value: "xxxx xxxx xxxx xxxx" } })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Gmail rejected the email address or App Password."),
    )
    expect(screen.queryByText("Gmail connected")).toBeNull()
    expect(screen.getByRole("button", { name: "Retry Gmail connect" })).toBeInTheDocument()

    fireEvent.change(screen.getByTestId(tid.botTriggerEmailAppPasswordInput), { target: { value: "abcd efgh ijkl mnop" } })
    fireEvent.click(screen.getByRole("button", { name: "Retry Gmail connect" }))

    await waitFor(() => expect(screen.getByText("Gmail connected")).toBeInTheDocument())
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("collapses Gmail setup instructions by default on pending DM create cards and toggles them on click", () => {
    const emailCreateReq = gmailRequest({
      requestId: "req-gm-guide-default",
      action: "create",
      create: {
        name: "Work Gmail",
        instruction: "",
        accountEmail: "owner@gmail.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
        allowedSenders: ["owner@gmail.com"],
      },
    })

    renderCard(emailCreateReq, "msg-gm-guide")
    const toggle = screen.getByRole("button", { name: /How to get a 16-letter Google App Password/ })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Connect in Gmail")).toBeNull()
    expect(screen.queryByText(/myaccount\.google\.com\/apppasswords/)).toBeNull()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("Connect in Gmail")).toBeInTheDocument()
    expect(screen.getByText(/myaccount\.google\.com\/apppasswords/)).toBeInTheDocument()

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Connect in Gmail")).toBeNull()
  })

  it("shows below-hint on updateCredentials only when secret inputs are rendered", () => {
    const slackUpdateReq = requestFixture({
      requestId: "req-sl-creds",
      action: "update",
      provider: "slack",
      category: "im",
      targetTriggerId: "wh-sl-1",
      targetName: "Slack",
      create: undefined,
      update: { updateCredentials: true },
    })

    const { rerender } = renderCard(slackUpdateReq, "msg-sl-1", "owner-1")
    expect(screen.getByText("Update key (you'll enter it below)")).toBeInTheDocument()

    rerender(
      <BotTriggerRequestCard
        request={{ ...slackUpdateReq, status: "declined" }}
        messageId="msg-sl-1"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.getByText("Update key")).toBeInTheDocument()
    expect(screen.queryByText("Update key (you'll enter it below)")).toBeNull()
  })

  it("renders approved delete/update summaries, requireSecret label, and schema validation error", () => {
    const approvedDelete = requestFixture({
      requestId: "req-del-ok",
      action: "delete",
      status: "approved",
      targetTriggerId: "wh-del-1",
      targetName: "Old hook",
      create: undefined,
    })
    const { rerender } = renderCard(approvedDelete, "msg-del-ok", "owner-1")
    expect(screen.getByText("Connection removed.")).toBeInTheDocument()

    const approvedUpdate = requestFixture({
      requestId: "req-upd-ok",
      action: "update",
      status: "approved",
      targetTriggerId: "wh-upd-1",
      targetName: "Webhook",
      create: undefined,
      update: { requireSecret: true },
    })
    rerender(
      <BotTriggerRequestCard request={approvedUpdate} messageId="msg-upd-ok" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Changes applied.")).toBeInTheDocument()
    expect(screen.getByText("Security key")).toBeInTheDocument()
    expect(screen.getByText("Enable")).toBeInTheDocument()

    const approvedCreate = requestFixture({
      requestId: "req-create-ok",
      action: "create",
      status: "approved",
      provider: "github",
      category: "webhook",
      targetName: "CI Hook",
    })
    rerender(
      <BotTriggerRequestCard
        request={approvedCreate}
        messageId="msg-create-ok"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.getByText("Connection set up.")).toBeInTheDocument()

    const invalidCreate = requestFixture({
      requestId: "req-bad-secret",
      provider: "slack",
      category: "im",
      targetName: "Slack Ops",
      create: { name: "Slack Ops", instruction: "Respond in Slack." },
    })
    rerender(
      <BotTriggerRequestCard request={invalidCreate} messageId="msg-bad-sec" viewerUserId="owner-1" />,
    )
    fireEvent.change(screen.getByPlaceholderText("Paste Slack Signing Secret"), {
      target: { value: "x".repeat(600) },
    })
    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "xoxb-valid-token" },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByText("Check the details you entered and try again.")).toBeInTheDocument()
  })

  it("shows computer setup hint for non-owners on approved email triggers", () => {
    const approvedGmail = approvedPayload(gmailRequest({ requestId: "req-gmail-nonowner" }), "trig-gmail-1")
    renderCard(approvedGmail, "msg-gmail-nonowner", "other-viewer")
    expect(screen.getByText("Finish connecting Gmail from your machine.")).toBeInTheDocument()
  })

  it("renders localized WeChat connected, already-allowed sender, Gmail connect CTA, and Feishu update rows", async () => {
    const feishuUpdate = requestFixture({
      requestId: "req-feishu-upd",
      action: "update",
      provider: "feishu",
      category: "im",
      targetTriggerId: "wh-fs-1",
      targetName: "Feishu Ops",
      create: undefined,
      update: { feishuRegion: "global", requireMentionInGroups: true },
    })
    let finishDecline!: (res: { botTrigger: BotTriggerRequestPayload }) => void
    mocks.request.mockImplementationOnce(
      () => new Promise((resolve) => { finishDecline = resolve }),
    )
    const { rerender } = render(
      <BotTriggerRequestCard request={feishuUpdate} messageId="msg-fs" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Region")).toBeInTheDocument()
    expect(screen.getByText("Lark")).toBeInTheDocument()
    expect(screen.getByText("Groups")).toBeInTheDocument()
    expect(screen.getByText("@mention only")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.botTriggerDecline))
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerDecline)).toHaveTextContent("Declining…"))
    finishDecline({ botTrigger: { ...feishuUpdate, status: "declined" } })

    const connectedWechat = approvedPayload(
      requestFixture({
        requestId: "req-wx-done",
        provider: "wechat",
        category: "im",
        targetName: "WeChat",
      }),
      "wh-wx-done",
      { connectionStatus: "connected" },
    )
    rerender(
      <BotTriggerRequestCard request={connectedWechat} messageId="msg-wx-done" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("WeChat connected.")).toBeInTheDocument()

    const alreadyAllowed = approvedPayload(
      requestFixture({
        requestId: "req-allow-dup",
        action: "allow_sender",
        provider: "telegram",
        category: "im",
        targetName: "Telegram",
        create: undefined,
        allowSender: { senderId: "u-99" },
      }),
      "wh-tg-1",
      { added: false },
    )
    rerender(
      <BotTriggerRequestCard request={alreadyAllowed} messageId="msg-allow-dup" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Sender was already allowed.")).toBeInTheDocument()

    const approvedGmail = approvedPayload(gmailRequest({ requestId: "req-gmail-owner" }), "trig-gmail-2")
    rerender(
      <BotTriggerRequestCard request={approvedGmail} messageId="msg-gmail-owner" viewerUserId="owner-1" />,
    )
    expect(screen.getByRole("button", { name: "Connect Gmail" })).toBeInTheDocument()

    const clearUpdate = requestFixture({
      requestId: "req-clear-upd",
      action: "update",
      provider: "telegram",
      category: "im",
      targetTriggerId: "wh-tg-clear",
      targetName: "Telegram Clear",
      create: undefined,
      update: { allowedSenders: [], instruction: "" },
    })
    rerender(
      <BotTriggerRequestCard request={clearUpdate} messageId="msg-clear-upd" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("Clear approved list")).toBeInTheDocument()
    expect(screen.getByText("Clear instruction")).toBeInTheDocument()
  })

  it(
    "approves GitHub and GitLab updateCredentials with 0 inputs and reveals rotated URL and one-time key",
    async () => {
    for (const provider of ["github", "gitlab"] as const) {
      const req = requestFixture({
        requestId: `req-${provider}-rot`,
        action: "update",
        provider,
        category: "webhook",
        targetTriggerId: `wh-${provider}-1`,
        targetName: `${provider} CI`,
        reason: "Rotate webhook secret.",
        create: undefined,
        update: { updateCredentials: true },
      })
      mocks.request.mockResolvedValueOnce({
        botTrigger: approvedPayload(req, `wh-${provider}-1`, { connectionStatus: "connected" }),
        webhook: webhookFixture({ id: `wh-${provider}-1`, provider, name: `${provider} CI` }),
        webhookUrl: `https://alook.test/api/webhooks/bot/bwh_${provider}_new`,
        signingSecret: `whsec_${provider}_rotated_999`,
      })

      const view = renderCard(req, `msg-${provider}-rot`)
      expect(screen.getByText("Generate a new link & security key")).toBeInTheDocument()
      expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent("Approve & rotate")
      expect(screen.queryByTestId(tid.botTriggerSigningSecretInput)).toBeNull()

      fireEvent.click(screen.getByTestId(tid.botTriggerApprove))

      await waitFor(() =>
        expect(mocks.request).toHaveBeenCalledWith(
          `/api/community/bots/trigger-requests/req-${provider}-rot`,
          expect.objectContaining({
            method: "PATCH",
            body: JSON.stringify({ decision: "approve" }),
          }),
        ),
      )
      expect(screen.getByTestId(tid.botTriggerCredentialsPanel)).toBeInTheDocument()
      expect(screen.getByTestId(tid.botTriggerUrlValue)).toHaveValue(
        `https://alook.test/api/webhooks/bot/bwh_${provider}_new`,
      )
      expect(screen.getByTestId(tid.botTriggerSecretValue)).toHaveValue(
        `whsec_${provider}_rotated_999`,
      )
      view.unmount()
    }
  })

  it("approves WeChat updateCredentials with 0 inputs and auto-opens inline QR panel", async () => {
    const req = requestFixture({
      requestId: "req-wx-reauth",
      action: "update",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      targetTriggerId: "wh-wx-1",
      targetName: "WeChat Personal",
      reason: "WeChat session expired.",
      create: undefined,
      update: { updateCredentials: true },
    })

    mocks.request.mockImplementation((url: string, init?: { method?: string }) => {
      if (url === "/api/community/bots/trigger-requests/req-wx-reauth" && init?.method === "PATCH") {
        return Promise.resolve({
          botTrigger: approvedPayload(req, "wh-wx-1", { connectionStatus: "session_expired" }),
          webhook: webhookFixture({
            id: "wh-wx-1",
            provider: "wechat",
            category: "im",
            transport: "daemon_poll",
            name: "WeChat Personal",
            machineName: "Work Mac",
            machineOnline: true,
            connectionStatus: "session_expired",
          }),
        })
      }
      if (url === "/api/community/bots/bot-1/webhooks/wh-wx-1/im-qr" && init?.method === "POST") {
        return Promise.resolve({
          sessionId: "qr-reauth-1",
          qrUrl: "https://weixin.qq.com/x/reauth-qr",
          status: "pending",
          expiresAt: "2026-12-31T10:15:00.000Z",
        })
      }
      if (url === "/api/community/bots/bot-1/webhooks/wh-wx-1/im-qr") {
        return Promise.resolve({
          triggerId: "wh-wx-1",
          connectionStatus: "scan_required",
          qrStatus: "pending",
          sessionId: "qr-reauth-1",
          qrUrl: "https://weixin.qq.com/x/reauth-qr",
          expiresAt: "2026-12-31T10:15:00.000Z",
          botAccountLabel: null,
          error: null,
        })
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`))
    })

    renderCard(req, "msg-wx-reauth")
    expect(screen.getByText("Reconnect via WeChat QR")).toBeInTheDocument()
    expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent("Approve & reconnect")

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerQrPanel)).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerQrSvg)).toBeInTheDocument())
  })

  it(
    "blocks blank optional webhook updateCredentials, checks Slack xoxb- prefix, and collapses approved rule pills",
    () => {
    const genericReq = requestFixture({
      requestId: "req-gen-upd",
      action: "update",
      provider: "generic",
      category: "webhook",
      targetTriggerId: "wh-gen-1",
      targetName: "Custom Hook",
      create: undefined,
      update: { updateCredentials: true },
    })
    const { rerender } = renderCard(genericReq, "msg-gen-upd")
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/Fill in at least one updated field/i)

    const slackReq = requestFixture({
      requestId: "req-sl-prefix",
      action: "update",
      provider: "slack",
      category: "im",
      targetTriggerId: "wh-sl-1",
      targetName: "Slack Ops",
      create: undefined,
      update: { updateCredentials: true },
    })
    rerender(<BotTriggerRequestCard request={slackReq} messageId="msg-sl-prefix" viewerUserId="owner-1" />)
    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "invalid-token" },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(/starts with xoxb-/i)

    const approvedWithRules = approvedPayload(
      requestFixture({
        requestId: "req-gh-collapsed",
        action: "create",
        provider: "github",
        targetName: "GitHub CI",
        create: {
          name: "GitHub CI",
          eventFilter: ["workflow_run.completed"],
          payloadFilter: {
            match: "all",
            rules: [{ path: "workflow_run.conclusion", op: "eq", value: "failure" }],
          },
          coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
          instruction: "Summarize failures.",
        },
      }),
      "wh-gh-collapsed",
    )
    rerender(
      <BotTriggerRequestCard request={approvedWithRules} messageId="msg-gh-col" viewerUserId="owner-1" />,
    )
    const toggle = screen.getByRole("button", { name: "3 rules · Show details" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("workflow_run.completed")).toBeNull()
    expect(screen.queryByText("Summarize failures.")).toBeNull()

    fireEvent.click(toggle)
    expect(screen.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("workflow_run.completed")).toBeInTheDocument()
    expect(screen.getByText("Summarize failures.")).toBeInTheDocument()

    // Resolved update request collapses rule/instruction details behind a single rule summary toggle
    const approvedUpdateWithRule = approvedPayload(
      requestFixture({
        requestId: "req-gh-upd-col",
        action: "update",
        provider: "github",
        targetTriggerId: "wh-gh-1",
        targetName: "GitHub CI",
        create: undefined,
        update: {
          eventFilter: ["workflow_run.completed"],
          instruction: "Watch failures only.",
        },
      }),
      "wh-gh-1",
    )
    rerender(
      <BotTriggerRequestCard
        request={approvedUpdateWithRule}
        messageId="msg-gh-upd-col"
        viewerUserId="owner-1"
      />,
    )
    const updToggle = screen.getByRole("button", { name: "1 rule · Show details" })
    expect(updToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Watch failures only.")).toBeNull()
    fireEvent.click(updToggle)
    expect(screen.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("Watch failures only.")).toBeInTheDocument()
  })

  it("expands approved update allowedSenders details on toggle", () => {
    const approvedUpdateSenders = approvedPayload(
      requestFixture({
        requestId: "req-em-upd-senders",
        action: "update",
        provider: "gmail",
        category: "email",
        transport: "daemon_poll",
        targetTriggerId: "wh-gm-1",
        targetName: "Inbox Monitor",
        create: undefined,
        update: {
          allowedSenders: ["alerts@acme.com"],
        },
      }),
      "wh-gm-1",
    )
    renderCard(approvedUpdateSenders, "msg-em-upd-senders")
    const toggle = screen.getByRole("button", { name: "Show details" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("alerts@acme.com")).toBeNull()
    fireEvent.click(toggle)
    expect(screen.getByRole("button", { name: "Hide details" })).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("alerts@acme.com")).toBeInTheDocument()
  })

  it("shows Rotating… and Connecting… while GitHub rotate and WeChat reconnect requests are in flight", async () => {
    let finishGh!: (res: unknown) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { finishGh = resolve }))
    const ghRotate = requestFixture({
      requestId: "req-gh-spin",
      action: "update",
      provider: "github",
      targetTriggerId: "wh-gh-1",
      targetName: "GitHub CI",
      create: undefined,
      update: { updateCredentials: true },
    })
    const { rerender } = renderCard(ghRotate, "msg-gh-spin")
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent("Rotating…"))
    finishGh({ botTrigger: approvedPayload(ghRotate, "wh-gh-1") })
    await waitFor(() => expect(screen.queryByTestId(tid.botTriggerApprove)).toBeNull())

    let finishWx!: (res: unknown) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { finishWx = resolve }))
    const wxReconnect = requestFixture({
      requestId: "req-wx-spin",
      action: "update",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      targetTriggerId: "wh-wx-1",
      targetName: "WeChat",
      create: undefined,
      update: { updateCredentials: true },
    })
    rerender(<BotTriggerRequestCard request={wxReconnect} messageId="msg-wx-spin" viewerUserId="owner-1" />)
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent("Connecting…"))
    finishWx({ botTrigger: approvedPayload(wxReconnect, "wh-wx-1") })
    await waitFor(() => expect(screen.queryByTestId(tid.botTriggerApprove)).toBeNull())
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("covers proposal detail badges/update values, IM delete eyebrows, Feishu validation, setup steps, and WeChat QR error", async () => {
    setLocale("zh-CN", { reload: false })

    // 1. Create IM proposal with accessPolicy=anyone & requireMentionInGroups=false + Feishu validation
    const feishuCreate = requestFixture({
      requestId: "req-fs-cov",
      action: "create",
      provider: "feishu",
      category: "im",
      targetName: "Feishu Ops",
      create: {
        name: "Feishu Ops",
        instruction: "",
        accessPolicy: "anyone",
        requireMentionInGroups: false,
      },
    })
    const { rerender } = renderCard(feishuCreate, "msg-fs-cov")
    expect(screen.getByText(m.community_social_bot_trigger_badge_anyone())).toBeInTheDocument()
    expect(screen.getByText(m.community_social_bot_trigger_badge_groups_all())).toBeInTheDocument()

    // Missing Feishu App ID, then missing App Secret
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(
      m.community_social_bot_trigger_err_app_id({ provider: "Feishu" }),
    )
    fireEvent.change(screen.getByTestId(tid.botTriggerFeishuAppIdInput), {
      target: { value: "cli_123456" },
    })
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    expect(screen.getByRole("alert")).toHaveTextContent(
      m.community_social_bot_trigger_err_app_secret({ provider: "Feishu" }),
    )

    // 2. Update proposal with enabled:true, accessPolicy:anyone/allowlist, requireMentionInGroups:false, requireSecret:false
    const updateAll = requestFixture({
      requestId: "req-upd-cov",
      action: "update",
      provider: "telegram",
      category: "im",
      targetTriggerId: "wh-tg-1",
      targetName: "Telegram Bot",
      create: undefined,
      update: {
        enabled: true,
        accessPolicy: "anyone",
        requireMentionInGroups: false,
        requireSecret: false,
      },
    })
    rerender(<BotTriggerRequestCard request={updateAll} messageId="msg-upd-cov" viewerUserId="owner-1" />)
    expect(screen.getByText(m.community_social_bot_trigger_turn_on())).toBeInTheDocument()
    expect(screen.getByText(m.community_bots_webhook_anyone())).toBeInTheDocument()
    expect(screen.getByText(m.community_settings_trust_notif_all())).toBeInTheDocument()
    expect(screen.getByText(m.community_social_bot_trigger_disable())).toBeInTheDocument()

    rerender(
      <BotTriggerRequestCard
        request={{ ...updateAll, requestId: "req-upd-cov-2", update: { accessPolicy: "allowlist" } }}
        messageId="msg-upd-cov-2"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.getByText(m.community_social_bot_trigger_badge_approved_only())).toBeInTheDocument()

    // 3. Pending & approved IM delete eyebrows + Removing... spinner
    let finishDel!: (res: unknown) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { finishDel = resolve }))
    const imDelete = requestFixture({
      requestId: "req-del-im",
      action: "delete",
      provider: "telegram",
      category: "im",
      targetTriggerId: "wh-tg-del",
      targetName: "Telegram Bot",
      create: undefined,
    })
    rerender(<BotTriggerRequestCard request={imDelete} messageId="msg-del-im" viewerUserId="owner-1" />)
    expect(
      screen.getByText(m.community_social_bot_trigger_eyebrow_delete_conn({ provider: "Telegram" })),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent(
        m.community_members_removing(),
      ),
    )
    finishDel({ botTrigger: approvedPayload(imDelete, "wh-tg-del") })
    await waitFor(() =>
      expect(
        screen.getByText(m.community_social_bot_trigger_eyebrow_conn_removal({ provider: "Telegram" })),
      ).toBeInTheDocument(),
    )

    // 4. Allowing... spinner
    let finishAllow!: (res: unknown) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { finishAllow = resolve }))
    const imAllow = requestFixture({
      requestId: "req-allow-spin",
      action: "allow_sender",
      provider: "telegram",
      category: "im",
      targetTriggerId: "wh-tg-1",
      targetName: "Telegram Bot",
      create: undefined,
      allowSender: { senderId: "u_42" },
    })
    rerender(<BotTriggerRequestCard request={imAllow} messageId="msg-allow-spin" viewerUserId="owner-1" />)
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerApprove)).toHaveTextContent(
        m.community_bots_trigger_allowing(),
      ),
    )
    finishAllow({ botTrigger: approvedPayload(imAllow, "wh-tg-1", { added: true }) })
    await waitFor(() => expect(screen.queryByTestId(tid.botTriggerApprove)).toBeNull())

    // 5. Credentials panel SetupStepsList toggle
    const ghCreate = requestFixture({
      requestId: "req-gh-steps",
      action: "create",
      provider: "github",
      category: "webhook",
      targetName: "GitHub CI",
      create: { name: "GitHub CI", instruction: "" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: approvedPayload(ghCreate, "wh-gh-s"),
      webhook: webhookFixture({ id: "wh-gh-s", provider: "github", name: "GitHub CI" }),
      webhookUrl: "https://alook.test/api/webhooks/bot/gh_s",
      signingSecret: "whsec_steps_1234",
    })
    rerender(<BotTriggerRequestCard request={ghCreate} messageId="msg-gh-steps" viewerUserId="owner-1" />)
    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByTestId(tid.botTriggerCredentialsPanel)).toBeInTheDocument())
    fireEvent.click(
      screen.getByRole("button", {
        name: m.community_social_bot_trigger_setup_steps({ provider: "GitHub" }),
      }),
    )
    expect(screen.getByText(m.community_bots_webhook_provider_step_github_1())).toBeInTheDocument()

    // 6. Approved email with machineName shows via-machine subtitle
    const gmConnected = approvedPayload(
      gmailRequest({
        requestId: "req-gm-via",
        action: "create",
        create: { name: "Work Gmail", instruction: "", accountEmail: "owner@gmail.com" },
      }),
      "wh-gm-via",
      { connectionStatus: "connected", accountEmail: "owner@gmail.com", machineName: "Studio Mac" },
    )
    rerender(<BotTriggerRequestCard request={gmConnected} messageId="msg-gm-via" viewerUserId="owner-1" />)
    expect(
      screen.getByText(
        new RegExp(m.community_bots_trigger_subtitle_via_machine({ machine: "Studio Mac" })),
      ),
    ).toBeInTheDocument()

    // 7. WeChat QR start failure shows localized fallback error
    const wxApproved = approvedPayload(
      requestFixture({
        requestId: "req-wx-qrerr",
        action: "create",
        provider: "wechat",
        category: "im",
        transport: "daemon_poll",
        targetName: "WeChat",
        create: { name: "WeChat", instruction: "" },
      }),
      "wh-wx-qrerr",
    )
    mocks.request.mockRejectedValueOnce("non-error")
    rerender(<BotTriggerRequestCard request={wxApproved} messageId="msg-wx-qrerr" viewerUserId="owner-1" />)
    fireEvent.click(screen.getByTestId(tid.botTriggerQrOpen))
    fireEvent.click(screen.getByTestId(tid.botTriggerQrGenerate))
    await waitFor(() =>
      expect(screen.getByTestId(tid.botTriggerQrStatus)).toHaveTextContent(
        m.community_bots_webhook_err_wechat_qr(),
      ),
    )
  })

  it("reveals hidden characters across trigger proposal fields, filters, and collapsed details", () => {
    const cleanReq = requestFixture({ requestId: "req-clean-1" })
    const { rerender, unmount } = renderCard(cleanReq, "msg-clean-1", "owner-1")
    expect(screen.queryByTestId(tid.approvalHiddenCharsNotice)).toBeNull()

    const dirtyCreate = requestFixture({
      requestId: "req-dirty-create",
      provider: "github",
      category: "webhook",
      targetName: "CI\u202eHook",
      reason: "Forward events\u200b to bot",
      create: {
        name: "CI\u202eHook",
        eventFilter: ["push\u200b"],
        payloadFilter: {
          match: "all",
          rules: [{ path: "ref", op: "eq", value: "main\x1b[31m" }],
        },
        coalesce: { windowSec: 30, keyPath: "repo\u00ad.id" },
        instruction: `Tag ${String.fromCodePoint(0xe0001)}`,
        allowedSenders: ["ops\u200dadmin"],
      },
    })
    rerender(<BotTriggerRequestCard request={dirtyCreate} messageId="msg-d1" viewerUserId="owner-1" />)
    expect(screen.getAllByTestId(tid.approvalHiddenCharsNotice)).toHaveLength(1)
    expect(screen.getByText("CI[U+202E]Hook")).toBeInTheDocument()
    expect(screen.getByText("Forward events[U+200B] to bot")).toBeInTheDocument()
    expect(screen.getByText("push[U+200B]")).toBeInTheDocument()
    expect(screen.getByText(/ref equals .*main\[U\+001B\]\[31m/)).toBeInTheDocument()
    expect(screen.getByText("30s cooldown · by repo[U+00AD].id")).toBeInTheDocument()
    expect(screen.getByText("Tag [U+E0001]")).toBeInTheDocument()
    expect(screen.getByText("ops[U+200D]admin")).toBeInTheDocument()

    // Collapsed resolved card still shows calm notice when hidden chars live inside collapsed details
    rerender(
      <BotTriggerRequestCard
        request={{ ...dirtyCreate, status: "approved", targetName: "Clean", reason: "Clean" }}
        messageId="msg-d2"
        viewerUserId="owner-1"
      />,
    )
    expect(screen.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()

    // Email custom folder pre-trim BOM + allow_sender + delete + prefilled Feishu App ID
    const dirtyEmail = gmailRequest({
      requestId: "req-dirty-em",
      create: {
        name: "Mail",
        instruction: "",
        folderOrLabel: "\ufeffINBOX",
      },
    })
    rerender(<BotTriggerRequestCard request={dirtyEmail} messageId="msg-d3" viewerUserId="owner-1" />)
    expect(screen.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()
    expect(screen.getByText(/\[U\+FEFF\]INBOX/)).toBeInTheDocument()
    unmount()

    const dirtyFeishu = requestFixture({
      requestId: "req-dirty-fs",
      provider: "feishu",
      category: "im",
      targetName: "Feishu",
      reason: "Connect",
      create: {
        name: "Feishu",
        instruction: "",
        feishuAppId: "cli_\u200b123",
      },
    })
    const feishuView = renderCard(dirtyFeishu, "msg-d4", "owner-1")
    expect(feishuView.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()
    expect(feishuView.getByTestId(tid.botTriggerFeishuAppIdInput)).toHaveValue("cli_\u200b123")
    feishuView.unmount()

    const dirtyAllow = requestFixture({
      requestId: "req-dirty-allow",
      action: "allow_sender",
      targetName: "Telegram",
      reason: "Allow",
      create: undefined,
      allowSender: {
        senderId: "u_1\u200b",
        senderLabel: "Alice\u202e",
        chatLabel: "Ops\u00ad",
      },
    })
    const allowView = renderCard(dirtyAllow, "msg-d5", "owner-1")
    expect(allowView.getByText("u_1[U+200B]")).toBeInTheDocument()
    expect(allowView.getByText("Alice[U+202E]")).toBeInTheDocument()
    expect(allowView.getByText("Ops[U+00AD]")).toBeInTheDocument()
    allowView.unmount()

    const dirtyDelete = requestFixture({
      requestId: "req-dirty-del",
      action: "delete",
      targetName: "Hook\u202e",
      reason: "Remove",
      create: undefined,
    })
    const deleteView = renderCard(dirtyDelete, "msg-d6", "owner-1")
    expect(deleteView.getByTestId(tid.approvalHiddenCharsNotice)).toBeInTheDocument()
    expect(deleteView.getAllByText("Hook[U+202E]").length).toBeGreaterThanOrEqual(2)
    deleteView.unmount()
  })
})
