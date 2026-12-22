import { beforeEach, describe, expect, it, vi } from "vitest"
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

beforeEach(() => {
  vi.clearAllMocks()
})

describe("BotTriggerRequestCard", () => {
  it("approves a GitHub webhook create request and reveals one-time credentials locally", async () => {
    const req = requestFixture()
    const approved: BotTriggerRequestPayload = {
      ...req,
      status: "approved",
      resolvedAt: "2026-12-08T10:01:00.000Z",
      result: {
        triggerId: "wh-gh-1",
        name: "alook CI",
        provider: "github",
        category: "webhook",
        transport: "cloud_webhook",
        connectionStatus: "connected",
      },
    }
    mocks.request.mockResolvedValueOnce({
      botTrigger: approved,
      webhook: webhookFixture({ id: "wh-gh-1" }),
      webhookUrl: "https://alook.test/api/webhooks/wh-gh-1/secret-token",
      signingSecret: "whsec_github_12345678",
    })

    render(<BotTriggerRequestCard request={req} messageId="msg-1" viewerUserId="owner-1" />)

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
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:02:00.000Z",
        result: {
          triggerId: "wh-tg-1",
          name: "Telegram",
          provider: "telegram",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "pairing_required",
          botUsername: "alook_test_bot",
        },
      },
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
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:03:00.000Z",
        result: {
          triggerId: "wh-fs-1",
          name: "Feishu Ops",
          provider: "feishu",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "pairing_required",
        },
      },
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
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:03:00.000Z",
        result: {
          triggerId: "wh-lk-1",
          name: "Lark Ops",
          provider: "lark",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "setup_required",
        },
      },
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
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:04:00.000Z",
        result: {
          triggerId: "wh-stripe-1",
          name: "Billing alerts",
          provider: "stripe",
          category: "webhook",
          transport: "cloud_webhook",
          connectionStatus: "setup_required",
        },
      },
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

    render(<BotTriggerRequestCard request={req} messageId="msg-stripe" viewerUserId="owner-1" />)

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
      screen.getByText(/Verification key saved — Stripe triggers are active/i),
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
          botTrigger: {
            ...req,
            status: "approved",
            resolvedAt: "2026-12-08T10:05:00.000Z",
            result: {
              triggerId: "wh-wx-1",
              name: "WeChat Personal",
              provider: "wechat",
              category: "im",
              transport: "daemon_poll",
              connectionStatus: "scan_required",
            },
          },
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
    expect(screen.getByRole("alert")).toHaveTextContent(/Enter at least one updated credential/i)

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "xoxb-rotated-token-999" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:06:00.000Z",
        result: {
          triggerId: "wh-sl-1",
          name: "Slack Ops",
          provider: "slack",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "connected",
        },
      },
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
    expect(screen.getByRole("alert")).toHaveTextContent(/OAuth Token/i)

    fireEvent.change(screen.getByTestId(tid.botTriggerBotTokenInput), {
      target: { value: "xoxb-123-456-abc" },
    })
    mocks.request.mockResolvedValueOnce({
      botTrigger: {
        ...req,
        status: "approved",
        resolvedAt: "2026-12-08T10:06:30.000Z",
        result: {
          triggerId: "wh-sl-2",
          name: "Slack Support",
          provider: "slack",
          category: "im",
          transport: "cloud_webhook",
          connectionStatus: "pairing_required",
        },
      },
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
    const approvedWeChat = requestFixture({
      requestId: "req-wx-done",
      status: "approved",
      resolvedAt: "2026-12-08T10:06:45.000Z",
      provider: "wechat",
      category: "im",
      transport: "daemon_poll",
      targetName: "WeChat Personal",
      reason: "1:1 personal WeChat messages.",
      create: {
        name: "WeChat Personal",
        instruction: "",
      },
      result: {
        triggerId: "wh-wx-done",
        name: "WeChat Personal",
        provider: "wechat",
        category: "im",
        transport: "daemon_poll",
        connectionStatus: "scan_required",
      },
    })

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
      botTrigger: {
        ...allowReq,
        status: "approved",
        resolvedAt: "2026-12-08T10:07:00.000Z",
        result: {
          triggerId: "wh-tg-1",
          name: "Telegram",
          provider: "telegram",
          category: "im",
          transport: "cloud_webhook",
          added: true,
          senderId: "tg_user_42",
        },
      },
      added: true,
    })

    const { rerender } = render(
      <BotTriggerRequestCard request={allowReq} messageId="msg-allow" viewerUserId="owner-1" />,
    )
    expect(screen.getByText("tg_user_42")).toBeInTheDocument()
    expect(screen.getByText("Alice")).toBeInTheDocument()
    expect(screen.getByText("Ops Group")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.botTriggerApprove))
    await waitFor(() => expect(screen.getByText("Sender added to allowlist.")).toBeInTheDocument())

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
    expect(screen.getByRole("status")).toHaveTextContent(/Waiting for your owner/)

    rerender(
      <BotTriggerRequestCard request={deleteReq} messageId="msg-del" viewerUserId="owner-1" />,
    )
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
    expect(screen.getByText('workflow_run.name neq "Cache Cleanup"')).toBeInTheDocument()
    expect(screen.getByText("workflow_run.conclusion in [failure, timed_out]")).toBeInTheDocument()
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
    expect(screen.getByText('data.issue.level eq "fatal"')).toBeInTheDocument()
    expect(screen.getByText("120s cooldown · per event type")).toBeInTheDocument()
  })

  it("approves Gmail updateCredentials-only requests (P0-1), narrows post-approval states (P1-3), and shows accountEmail on non-owner/declined create (P2)", async () => {
    const emailUpdateCredsReq = requestFixture({
      requestId: "req-gm-reauth",
      action: "update",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetTriggerId: "wh-gm-1",
      targetName: "Work Gmail",
      create: undefined,
      update: { updateCredentials: true },
    })

    mocks.request
      .mockResolvedValueOnce({
        botTrigger: {
          ...emailUpdateCredsReq,
          status: "approved",
          resolvedAt: "2026-12-22T10:00:00.000Z",
          result: { triggerId: "wh-gm-1", name: "Work Gmail", provider: "gmail", category: "email", transport: "daemon_poll" },
        },
        webhook: webhookFixture({ id: "wh-gm-1", provider: "gmail", category: "email", transport: "daemon_poll", name: "Work Gmail" }),
      })
      .mockResolvedValueOnce({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })

    const { rerender } = render(
      <BotTriggerRequestCard request={emailUpdateCredsReq} messageId="msg-gm-reauth" viewerUserId="owner-1" />,
    )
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
    const emailAllowApproved = requestFixture({
      requestId: "req-gm-allow",
      status: "approved",
      action: "allow_sender",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetTriggerId: "wh-gm-1",
      targetName: "Work Gmail",
      create: undefined,
      allowSender: { senderId: "alice@example.com" },
      result: { triggerId: "wh-gm-1", name: "Work Gmail", provider: "gmail", category: "email", transport: "daemon_poll", added: true, senderId: "alice@example.com" },
    })
    rerender(<BotTriggerRequestCard request={emailAllowApproved} messageId="msg-gm-allow" viewerUserId="owner-1" />)
    expect(screen.getByText("Sender added to allowlist.")).toBeInTheDocument()
    expect(screen.queryByText("Gmail connected")).toBeNull()
    expect(screen.queryByTestId(tid.botTriggerEmailAppPasswordInput)).toBeNull()

    const emailPauseApproved = requestFixture({
      requestId: "req-gm-pause",
      status: "approved",
      action: "update",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetTriggerId: "wh-gm-1",
      targetName: "Work Gmail",
      create: undefined,
      update: { enabled: false },
      result: { triggerId: "wh-gm-1", name: "Work Gmail", provider: "gmail", category: "email", transport: "daemon_poll" },
    })
    rerender(<BotTriggerRequestCard request={emailPauseApproved} messageId="msg-gm-pause" viewerUserId="owner-1" />)
    expect(screen.getByText("Changes applied.")).toBeInTheDocument()
    expect(screen.queryByText("Gmail connected")).toBeNull()
    expect(screen.queryByTestId(tid.botTriggerEmailAppPasswordInput)).toBeNull()

    // P2: Declined / non-owner Gmail create card shows Account email row in BotTriggerProposalDetails
    const emailDeclinedCreate = requestFixture({
      requestId: "req-gm-declined",
      status: "declined",
      action: "create",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetName: "Work Gmail",
      create: { name: "Work Gmail", instruction: "", accountEmail: "owner@gmail.com", outboundPolicy: "approval_required", readScope: "allowed_senders" },
    })
    rerender(<BotTriggerRequestCard request={emailDeclinedCreate} messageId="msg-gm-declined" viewerUserId="other-user" />)
    expect(screen.getByText("Account")).toBeInTheDocument()
    expect(screen.getByText("owner@gmail.com")).toBeInTheDocument()
  })

  it("keeps retry form visible when Gmail updateCredentials connect fails on an already-connected trigger and recovers on retry", async () => {
    const emailReauthReq = requestFixture({
      requestId: "req-gm-reauth-fail",
      action: "update",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetTriggerId: "wh-gm-connected",
      targetName: "Work Gmail",
      create: undefined,
      update: { updateCredentials: true },
    })

    mocks.request
      .mockResolvedValueOnce({
        botTrigger: {
          ...emailReauthReq,
          status: "approved",
          resolvedAt: "2026-12-22T10:15:00.000Z",
          result: {
            triggerId: "wh-gm-connected",
            name: "Work Gmail",
            provider: "gmail",
            category: "email",
            transport: "daemon_poll",
            connectionStatus: "connected",
          },
        },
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

    render(<BotTriggerRequestCard request={emailReauthReq} messageId="msg-gm-reauth-fail" viewerUserId="owner-1" />)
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
    const emailCreateReq = requestFixture({
      requestId: "req-gm-guide-default",
      action: "create",
      provider: "gmail",
      category: "email",
      transport: "daemon_poll",
      targetName: "Work Gmail",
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

    render(<BotTriggerRequestCard request={emailCreateReq} messageId="msg-gm-guide" viewerUserId="owner-1" />)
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
})
