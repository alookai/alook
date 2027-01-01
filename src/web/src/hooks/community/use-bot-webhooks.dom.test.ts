import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { StrictMode, createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import {
  useBotImQrStatus,
  useBotWebhookDeliveries,
  useBotWebhooks,
  useGmailOAuthHandoff,
  useGmailOAuthSheetSync,
} from "./use-bot-webhooks"
import { useBotTriggerStartImQr } from "./mutations/bot-trigger-request"
import { communityKeys } from "@/lib/query-keys"
import type { BotImQrStatusResponse, BotWebhookDelivery, BotWebhookSummary } from "@alook/shared"

const apiFetch = vi.fn()
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
  getErrorMessage: (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback),
}))

const sampleWebhook = (overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary => ({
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
  machineName: null,
  machineOnline: null,
  daemonLastError: null,
  eventFilter: ["workflow_run", "pull_request"],
  payloadFilter: null,
  coalesce: null,
  instruction: "Check failing logs",
  enabled: true,
  lastTriggeredAt: null,
  createdAt: "2026-11-27T08:00:00.000Z",
  updatedAt: "2026-11-27T08:00:00.000Z",
  lastDelivery: null,
  ...overrides,
})

const sampleDelivery = (overrides: Partial<BotWebhookDelivery> = {}): BotWebhookDelivery => ({
  id: "whd_1",
  webhookId: "wh_1",
  direction: "inbound",
  eventType: "test",
  summary: "Test notification for alook CI",
  senderId: null,
  senderLabel: null,
  chatLabel: null,
  status: "dispatched",
  lastError: null,
  externalDeliveryId: null,
  createdAt: "2026-11-27T08:05:00.000Z",
  dispatchedAt: "2026-11-27T08:05:01.000Z",
  ...overrides,
})

function setupWebhooks(botId = "bot_1", open = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
  return {
    ...renderHook(
      (props: { botId: string; open: boolean }) => useBotWebhooks(props.botId, props.open),
      { initialProps: { botId, open }, wrapper },
    ),
    client,
  }
}

function setupDeliveries(botId = "bot_1", webhookId: string | null = "wh_1", open = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
  return renderHook(
    (props: { botId: string; webhookId: string | null; open: boolean }) =>
      useBotWebhookDeliveries(props.botId, props.webhookId, props.open),
    { initialProps: { botId, webhookId, open }, wrapper },
  )
}

describe("useBotWebhooks", () => {
  beforeEach(() => {
    apiFetch.mockReset()
  })

  it("loads lazily only when open and parses list response", async () => {
    apiFetch.mockResolvedValue({ webhooks: [sampleWebhook()] })
    const view = setupWebhooks("bot_1", false)
    expect(apiFetch).not.toHaveBeenCalled()

    view.rerender({ botId: "bot_1", open: true })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/bots/bot_1/webhooks?emailMeta=1",
      expect.objectContaining({ authenticationAccount: "viewer" }),
    )
    expect(view.result.current.webhooks).toHaveLength(1)
    expect(view.result.current.webhooks[0]?.name).toBe("alook CI")
  })

  it("supports create, update/rotate, test, and delete mutations with cache updates", async () => {
    const initial = sampleWebhook()
    const created = sampleWebhook({ id: "wh_2", name: "Deploy hook", provider: "generic", hasSigningSecret: false, eventFilter: null })
    const rotated = { ...created, updatedAt: "2026-11-27T08:10:00.000Z" }
    const testDelivery = sampleDelivery({ id: "whd_test", webhookId: "wh_2" })

    apiFetch.mockImplementation((path: string, options: RequestInit = {}) => {
      if (path === "/api/community/bots/bot_1/webhooks?emailMeta=1" && !options.method) {
        return Promise.resolve({ webhooks: [initial] })
      }
      if (path === "/api/community/bots/bot_1/webhooks?emailMeta=1" && options.method === "POST") {
        return Promise.resolve({
          webhook: created,
          webhookUrl: "https://alook.ai/api/webhooks/bot/tok_created",
          signingSecret: null,
        })
      }
      if (path === "/api/community/bots/bot_1/webhooks/wh_2?emailMeta=1" && options.method === "PATCH") {
        return Promise.resolve({
          webhook: rotated,
          webhookUrl: "https://alook.ai/api/webhooks/bot/tok_rotated",
          signingSecret: null,
        })
      }
      if (path === "/api/community/bots/bot_1/webhooks/wh_2/test" && options.method === "POST") {
        return Promise.resolve({ delivery: testDelivery })
      }
      if (path === "/api/community/bots/bot_1/webhooks/wh_2" && options.method === "DELETE") {
        return Promise.resolve({ deleted: true })
      }
      return Promise.reject(new Error(`Unexpected request: ${options.method ?? "GET"} ${path}`))
    })

    const view = setupWebhooks("bot_1", true)
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))

    const createResult = await act(() =>
      view.result.current.createWebhook({ name: "Deploy hook", provider: "generic", instruction: "" }),
    )
    expect(createResult.webhookUrl).toBe("https://alook.ai/api/webhooks/bot/tok_created")
    expect(createResult.signingSecret).toBeNull()

    const rotateResult = await act(() =>
      view.result.current.updateWebhook("wh_2", { rotateCredentials: true }),
    )
    expect(rotateResult.webhookUrl).toBe("https://alook.ai/api/webhooks/bot/tok_rotated")

    const testResult = await act(() => view.result.current.testWebhook("wh_2"))
    expect(testResult.delivery.status).toBe("dispatched")

    await act(() => view.result.current.deleteWebhook("wh_2"))
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/bots/bot_1/webhooks/wh_2",
      expect.objectContaining({ method: "DELETE" }),
    )
  })

  it("connects Gmail triggers via POST /triggers/:triggerId/email/connect and invalidates list", async () => {
    let listFetches = 0
    apiFetch.mockImplementation((path: string, options: RequestInit = {}) => {
      if (path === "/api/community/bots/bot_1/webhooks?emailMeta=1" && !options.method) {
        listFetches += 1
        return Promise.resolve({ webhooks: [sampleWebhook({ id: "wh_gm_1", provider: "gmail", category: "email", transport: "daemon_poll" })] })
      }
      if (path === "/api/community/bots/bot_1/triggers/wh_gm_1/email/connect" && options.method === "POST") {
        return Promise.resolve({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })
      }
      return Promise.reject(new Error(`Unexpected request: ${options.method ?? "GET"} ${path}`))
    })

    const view = setupWebhooks("bot_1", true)
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(listFetches).toBe(1)

    const payload = { accountEmail: "owner@gmail.com", appPassword: "abcd efgh ijkl mnop" }
    const res = await act(() => view.result.current.connectEmail("wh_gm_1", payload))
    expect(res).toEqual({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/bots/bot_1/triggers/wh_gm_1/email/connect",
      expect.objectContaining({ method: "POST", body: JSON.stringify(payload) }),
    )
    await waitFor(() => expect(listFetches).toBe(2))
  })

  it("cancels an in-flight GET /im-qr when startImQr runs so stale idle state cannot clobber the live QR", async () => {
    let resolveStaleGet!: (value: BotImQrStatusResponse) => void
    let staleGetSignal: AbortSignal | undefined
    apiFetch.mockImplementation((path: string, options: RequestInit = {}) => {
      if (path === "/api/community/bots/bot_1/webhooks?emailMeta=1" && !options.method) {
        return Promise.resolve({ webhooks: [] })
      }
      if (path === "/api/community/bots/bot_1/webhooks/im_wx_1/im-qr" && !options.method) {
        staleGetSignal = options.signal ?? undefined
        return new Promise<BotImQrStatusResponse>((resolve) => {
          resolveStaleGet = resolve
        })
      }
      if (path === "/api/community/bots/bot_1/webhooks/im_wx_1/im-qr" && options.method === "POST") {
        return Promise.resolve({
          sessionId: "qr_sess_live",
          qrUrl: "https://liteapp.weixin.qq.com/qr/qr_sess_live",
          expiresAt: "2026-11-28T08:10:00.000Z",
          status: "pending",
        })
      }
      return Promise.reject(new Error(`Unexpected request: ${options.method ?? "GET"} ${path}`))
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(
      () => ({
        webhooks: useBotWebhooks("bot_1", true),
        qr: useBotImQrStatus("bot_1", "im_wx_1", true),
      }),
      { wrapper },
    )

    await waitFor(() => expect(staleGetSignal).toBeDefined())
    expect(staleGetSignal?.aborted).toBe(false)

    await act(() => hook.result.current.webhooks.startImQr("im_wx_1"))
    expect(staleGetSignal?.aborted).toBe(true)

    // Even if the stale GET resolves late with idle/null, the cached live QR must remain intact.
    await act(async () => {
      resolveStaleGet({
        triggerId: "im_wx_1",
        connectionStatus: "scan_required",
        qrStatus: "idle",
        sessionId: null,
        qrUrl: null,
        expiresAt: null,
        botAccountLabel: null,
        error: null,
      })
      await Promise.resolve()
    })

    expect(client.getQueryData<BotImQrStatusResponse>(communityKeys.botImQrStatus("bot_1", "im_wx_1"))).toMatchObject({
      qrStatus: "pending",
      sessionId: "qr_sess_live",
      qrUrl: "https://liteapp.weixin.qq.com/qr/qr_sess_live",
    })
  })

  it("cancels an in-flight GET /im-qr when useBotTriggerStartImQr runs so stale idle state cannot clobber the live QR", async () => {
    let resolveStaleGet!: (value: BotImQrStatusResponse) => void
    let staleGetSignal: AbortSignal | undefined
    apiFetch.mockImplementation((path: string, options: RequestInit = {}) => {
      if (path === "/api/community/bots/bot_1/webhooks/im_wx_2/im-qr" && !options.method) {
        staleGetSignal = options.signal ?? undefined
        return new Promise<BotImQrStatusResponse>((resolve) => {
          resolveStaleGet = resolve
        })
      }
      if (path === "/api/community/bots/bot_1/webhooks/im_wx_2/im-qr" && options.method === "POST") {
        return Promise.resolve({
          sessionId: "qr_sess_trigger",
          qrUrl: "https://liteapp.weixin.qq.com/qr/qr_sess_trigger",
          expiresAt: "2026-11-28T08:12:00.000Z",
          status: "pending",
        })
      }
      return Promise.reject(new Error(`Unexpected request: ${options.method ?? "GET"} ${path}`))
    })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 60_000 } } })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
    const hook = renderHook(
      () => ({
        startImQr: useBotTriggerStartImQr("bot_1"),
        qr: useBotImQrStatus("bot_1", "im_wx_2", true),
      }),
      { wrapper },
    )

    await waitFor(() => expect(staleGetSignal).toBeDefined())
    expect(staleGetSignal?.aborted).toBe(false)

    await act(() => hook.result.current.startImQr.mutateAsync({ triggerId: "im_wx_2" }))
    expect(staleGetSignal?.aborted).toBe(true)

    await act(async () => {
      resolveStaleGet({
        triggerId: "im_wx_2",
        connectionStatus: "scan_required",
        qrStatus: "idle",
        sessionId: null,
        qrUrl: null,
        expiresAt: null,
        botAccountLabel: null,
        error: null,
      })
      await Promise.resolve()
    })

    expect(client.getQueryData<BotImQrStatusResponse>(communityKeys.botImQrStatus("bot_1", "im_wx_2"))).toMatchObject({
      qrStatus: "pending",
      sessionId: "qr_sess_trigger",
      qrUrl: "https://liteapp.weixin.qq.com/qr/qr_sess_trigger",
    })
  })
})

describe("useBotWebhookDeliveries", () => {
  beforeEach(() => {
    apiFetch.mockReset()
  })

  it("fetches deliveries only when open and webhookId is present", async () => {
    apiFetch.mockResolvedValue({ deliveries: [sampleDelivery()] })
    const view = setupDeliveries("bot_1", null, false)
    expect(apiFetch).not.toHaveBeenCalled()

    view.rerender({ botId: "bot_1", webhookId: "wh_1", open: true })
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/bots/bot_1/webhooks/wh_1/deliveries",
      expect.objectContaining({ authenticationAccount: "viewer" }),
    )
    expect(view.result.current.deliveries[0]?.id).toBe("whd_1")
  })
})

describe("Gmail OAuth handoff hooks (P0-1 StrictMode + P1-2 botsResolved)", () => {
  beforeEach(() => {
    apiFetch.mockReset()
    window.history.replaceState(null, "", "/c/me/bots")
  })
  afterEach(() => {
    window.history.replaceState(null, "", "/c/me/bots")
  })

  it("survives StrictMode + consumeHandoff through async onConnect (success & error)", async () => {
    const strictWrapper = ({ children }: PropsWithChildren) => createElement(StrictMode, null, children)
    const frag = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_strict_real_hook", botId: "bot_1", webhookId: "em_1",
      intent: "connect", accountEmail: "owner@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${frag}`)

    let resolveConnect!: (res: { ok: true; accountEmail: string; status: "connected" }) => void
    const onConnect = vi.fn(
      () => new Promise<{ ok: true; accountEmail: string; status: "connected" }>((r) => { resolveConnect = r }),
    )
    const openWebhooks = vi.fn()
    const onBootError = vi.fn()
    const onConnected = vi.fn()
    const onSheetError = vi.fn()

    const view = renderHook(
      () => {
        const handoff = useGmailOAuthHandoff({
          bots: [{ id: "bot_1", name: "Evan" }],
          botsResolved: true,
          openWebhooks,
          onError: onBootError,
        })
        useGmailOAuthSheetSync({
          botId: "bot_1",
          open: Boolean(openWebhooks.mock.calls.length > 0 || handoff.pendingHandoff),
          pendingHandoff: handoff.pendingHandoff,
          onConsumeHandoff: handoff.consumeHandoff,
          onConnect,
          onConnected,
          onError: onSheetError,
          onBfcacheRestore: () => {},
        })
        return handoff
      },
      { wrapper: strictWrapper },
    )

    await waitFor(() => expect(onConnect).toHaveBeenCalledTimes(1))
    expect(openWebhooks).toHaveBeenCalledTimes(1)
    expect(openWebhooks).toHaveBeenCalledWith({ id: "bot_1", name: "Evan" })
    expect(window.location.hash).toBe("")
    // consumeHandoff already cleared pendingHandoff while onConnect is still in flight
    await waitFor(() => expect(view.result.current.pendingHandoff).toBeNull())

    await act(async () => {
      resolveConnect({ ok: true, accountEmail: "owner@gmail.com", status: "connected" })
      await Promise.resolve()
    })
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith("owner@gmail.com"))
    expect(onConnected).toHaveBeenCalledTimes(1)
    expect(onBootError).not.toHaveBeenCalled()
    expect(onSheetError).not.toHaveBeenCalled()
    view.unmount()

    // Error path under StrictMode: { ok: false } survives consumeHandoff
    const errFrag = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_strict_err", botId: "bot_1", webhookId: "em_1",
      intent: "connect", accountEmail: "owner@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${errFrag}`)
    let resolveErr!: (res: { ok: false; code: "token_expired"; error: string }) => void
    const onConnectErr = vi.fn(
      () => new Promise<{ ok: false; code: "token_expired"; error: string }>((r) => {
        resolveErr = r
      }),
    )
    const onSheetErr2 = vi.fn()
    const errView = renderHook(
      () => {
        const handoff = useGmailOAuthHandoff({
          bots: [{ id: "bot_1", name: "Evan" }],
          botsResolved: true,
          openWebhooks: () => {},
          onError: onBootError,
        })
        useGmailOAuthSheetSync({
          botId: "bot_1",
          open: true,
          pendingHandoff: handoff.pendingHandoff,
          onConsumeHandoff: handoff.consumeHandoff,
          onConnect: onConnectErr,
          onConnected,
          onError: onSheetErr2,
          onBfcacheRestore: () => {},
        })
        return handoff
      },
      { wrapper: strictWrapper },
    )
    await waitFor(() => expect(onConnectErr).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(errView.result.current.pendingHandoff).toBeNull())
    await act(async () => {
      resolveErr({ ok: false, code: "token_expired", error: "Token expired" })
      await Promise.resolve()
    })
    await waitFor(() => expect(onSheetErr2).toHaveBeenCalledWith("Token expired"))
    expect(onSheetErr2).toHaveBeenCalledTimes(1)
    errView.unmount()
  })

  it("clears pendingGmailOAuth and shows error when botsResolved is true and bot is missing", async () => {
    const frag = encodeURIComponent(JSON.stringify({
      handoffToken: "tok_deleted_bot", botId: "bot_gone", webhookId: "em_1",
      intent: "connect", accountEmail: "owner@gmail.com",
    }))
    window.history.replaceState(null, "", `/c/me/bots#gmail_oauth=${frag}`)
    const openWebhooks = vi.fn()
    const onError = vi.fn()

    const view = renderHook(
      ({ bots, botsResolved }: { bots: Array<{ id: string }>; botsResolved: boolean }) =>
        useGmailOAuthHandoff({ bots, botsResolved, openWebhooks, onError }),
      { initialProps: { bots: [] as Array<{ id: string }>, botsResolved: false } },
    )
    expect(onError).not.toHaveBeenCalled()
    expect(window.location.hash).toBe("")

    view.rerender({ bots: [{ id: "bot_other" }], botsResolved: true })
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    expect(openWebhooks).not.toHaveBeenCalled()
    expect(view.result.current.pendingHandoff).toBeNull()

    // Re-rendering with the deleted bot ID later must not re-open stale cleared handoff
    view.rerender({ bots: [{ id: "bot_gone" }], botsResolved: true })
    expect(openWebhooks).not.toHaveBeenCalled()
  })
})
