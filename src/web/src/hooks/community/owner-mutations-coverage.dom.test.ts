import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotTriggerRequestPayload, BotWebhookSummary } from "@alook/shared"
import { act, renderHook } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { botWebhookSummaryFixture } from "@/test/community-resource-fixtures"
import { communityKeys } from "@/lib/query-keys"
import {
  clearDesktopOwnerAuthCaches,
  readOwnerSignContext,
  rememberActiveOwnerUserId,
  resetOwnerStubForTest,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import {
  useBotTriggerConnectEmail,
  useBotTriggerDecision,
  useBotTriggerStartImQr,
  useEmailSendApprovalDecision,
} from "./mutations/bot-trigger-request"
import { useBotWebhooks } from "./use-bot-webhooks"
import { useCreateBot, useDeleteBot, useSetBotActive, useUpdateBot } from "./use-bots"

const apiFetch = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))

const sampleWechatWebhook = (overrides: Partial<BotWebhookSummary> = {}): BotWebhookSummary =>
  botWebhookSummaryFixture({ id: "wh_wx_1", ...overrides })

const bot1 = {
  id: "bot_1",
  name: "Alli",
  discriminator: "1234",
  description: "Helper",
  machineId: "cm_1",
  isActive: true,
  allowRemoteMachines: true,
  avatarVersion: 1,
  image: "",
}

const makeWrapper = (client: QueryClient) =>
  function Wrapper({ children }: PropsWithChildren) {
    return createElement(CommunityTestProvider, { client, userId: "u-1" }, children)
  }

beforeEach(() => {
  vi.clearAllMocks()
  clearDesktopOwnerAuthCaches()
  resetOwnerStubForTest()
  rememberActiveOwnerUserId("u-1")
  setAccountProtectionEnabled("u-1", true)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe("owner-signed mutations coverage — bot-trigger-request, use-bot-webhooks, use-bots", () => {
  it("attaches ownerSign context across all bot-trigger-request actions (create, update, delete, allow_sender, imQr, emailConnect, emailApprove)", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(communityKeys.bots(), { bots: [bot1], resources: { profiles: [] } })
    client.setQueryData(communityKeys.botWebhooks("bot_1"), { webhooks: [sampleWechatWebhook()] })

    const wrapper = makeWrapper(client)
    const { result: dec } = renderHook(() => useBotTriggerDecision(), { wrapper })
    const { result: imQr } = renderHook(() => useBotTriggerStartImQr("bot_1"), { wrapper })
    const { result: emailConn } = renderHook(() => useBotTriggerConnectEmail("bot_1"), { wrapper })
    const { result: emailApp } = renderHook(() => useEmailSendApprovalDecision("bot_1"), { wrapper })

    const baseReq = (over: Partial<BotTriggerRequestPayload>): BotTriggerRequestPayload => ({
      requestId: "req_1",
      requesterId: "bot_1",
      ownerUserId: "u-1",
      action: "create",
      category: "im",
      provider: "wechat",
      transport: "daemon_poll",
      targetTriggerId: "wh_wx_1",
      targetName: "WeChat",
      reason: "Connect WeChat",
      status: "pending",
      createdAt: "2026-12-30T00:00:00.000Z",
      resolvedAt: null,
      ...over,
    } as BotTriggerRequestPayload)

    // create, delete, allow_sender, update (non-toggle loads existing webhook)
    for (const tr of [
      baseReq({ action: "create" }),
      baseReq({ action: "delete" }),
      baseReq({ action: "allow_sender", allowSender: { senderId: "bob" } }),
      baseReq({ action: "update", update: { name: "Renamed", instruction: "New" } }),
    ]) {
      apiFetch.mockResolvedValueOnce({
        botTrigger: { ...tr, status: "approved", resolvedAt: "2026-12-30T00:01:00.000Z" },
        webhook: sampleWechatWebhook(),
      })
      await act(async () => {
        await dec.current.mutateAsync({
          requestId: tr.requestId,
          messageId: "msg_1",
          decision: "approve",
          triggerRequest: tr,
        })
      })
    }

    // update when webhook missing from cache & listWebhooks returns empty while signingActive -> throws
    client.removeQueries({ queryKey: communityKeys.botWebhooks("bot_1") })
    apiFetch.mockResolvedValueOnce({ webhooks: [] })
    await expect(dec.current.mutateAsync({
      requestId: "req_miss",
      messageId: "msg_1",
      decision: "approve",
      triggerRequest: baseReq({ action: "update", targetTriggerId: "wh_missing", update: { name: "X" } }),
    })).rejects.toThrow(/Unable to load verified metadata/)

    // imQr, emailConnect, emailApprove attach ownerSign specs when machineId present
    apiFetch
      .mockResolvedValueOnce({
        sessionId: "sess_1",
        qrUrl: "https://example.com/qr",
        expiresAt: "2026-12-31T00:00:00.000Z",
        status: "pending",
      })
      .mockResolvedValueOnce({ ok: true, status: "connected", accountEmail: "me@example.com" })
      .mockResolvedValueOnce({ ok: true, status: "approved", messageId: "msg_sent_1" })
    await act(async () => {
      await imQr.current.mutateAsync({ triggerId: "wh_wx_1" })
      await emailConn.current.mutateAsync({
        triggerId: "wh_wx_1",
        accountEmail: "me@example.com",
        appPassword: "app-password-1234",
      })
      await emailApp.current.mutateAsync({
        embed: {
          kind: "email_send_approval",
          approvalId: "ap_1",
          botId: "bot_1",
          triggerId: "wh_wx_1",
          accountEmail: "me@example.com",
          to: ["bob@example.com"],
          subject: "Hi",
          preview: "Body",
          digest: "a".repeat(64),
          status: "pending",
        } as never,
        messageId: "msg_1",
        decision: "approve",
      })
    })

    const signedCalls = apiFetch.mock.calls.filter(([, opts]) => Boolean(readOwnerSignContext(opts)))
    expect(signedCalls.length).toBeGreaterThanOrEqual(7)
  })

  it("attaches ownerSign context across useBotWebhooks (create, update, remove, allowSender, startImQr, connectEmail) and useBots", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(communityKeys.bots(), { bots: [bot1], resources: { profiles: [] } })
    client.setQueryData(communityKeys.botWebhooks("bot_1"), { webhooks: [sampleWechatWebhook()] })
    apiFetch.mockImplementation(async (url: string, opts?: { method?: string; body?: string }) => {
      const m = (opts?.method ?? "GET").toUpperCase()
      if (/qr/i.test(url)) {
        return {
          sessionId: "sess_2",
          qrUrl: "https://example.com/qr",
          expiresAt: "2026-12-31T00:00:00.000Z",
          status: "pending",
        }
      }
      if (url.includes("/email/connect")) {
        return { ok: true, status: "connected", accountEmail: "me@ex.com" }
      }
      if (url.includes("/allow-sender")) {
        return { added: true, webhook: sampleWechatWebhook({ allowedSenders: ["alice", "bob"] }) }
      }
      if (url.includes("/webhooks") && m === "POST") {
        return { webhook: sampleWechatWebhook(), webhookUrl: "https://ex/hook", signingSecret: "sec" }
      }
      if (url.includes("/webhooks") && m === "PATCH") {
        return { webhook: sampleWechatWebhook({ name: "Updated" }) }
      }
      if (url.includes("/webhooks") && m === "DELETE") {
        return undefined
      }
      if (url.includes("/webhooks")) {
        return { webhooks: [sampleWechatWebhook()] }
      }
      const parsed = typeof opts?.body === "string" ? JSON.parse(opts.body) as Record<string, unknown> : {}
      const id = typeof parsed.id === "string" ? parsed.id : "bot_1"
      return {
        ok: true,
        bot: {
          ...bot1,
          id,
          name: typeof parsed.name === "string" ? parsed.name : bot1.name,
          description: typeof parsed.description === "string" ? parsed.description : bot1.description,
          isActive: true,
        },
        dmId: "dm_1",
        changed: true,
      }
    })

    const wrapper = makeWrapper(client)
    const { result: wh } = renderHook(() => useBotWebhooks("bot_1", true), { wrapper })

    await act(async () => {
      await wh.current.createWebhook({
        name: "WX 2",
        provider: "wechat",
        accessPolicy: "allowlist",
        allowedSenders: ["alice"],
        instruction: "Hi",
      })
      await wh.current.updateWebhook("wh_wx_1", { name: "Updated" })
      await wh.current.allowSender("wh_wx_1", "bob")
      await wh.current.startImQr("wh_wx_1")
      await wh.current.connectEmail("wh_wx_1", { accountEmail: "me@ex.com", appPassword: "app-password-1234" })
      await wh.current.deleteWebhook("wh_wx_1")
    })

    // Also cover resolveWebhook fallback fetch when cache misses
    client.removeQueries({ queryKey: communityKeys.botWebhooks("bot_1") })
    await act(async () => {
      await wh.current.allowSender("wh_wx_1", "carol")
    })

    // useBots: createBot (without machineId -> null spec), setBotActive (active=true & active=false), updateBot (profile+remote), deleteBot (with allowRemoteMachines)
    const { result: createBot } = renderHook(() => useCreateBot(), { wrapper })
    const { result: setActive } = renderHook(() => useSetBotActive(), { wrapper })
    const { result: updateBot } = renderHook(() => useUpdateBot(), { wrapper })
    const { result: deleteBot } = renderHook(() => useDeleteBot(), { wrapper })

    let createdBotId = "bot_1"
    await act(async () => {
      await createBot.current.mutateAsync({ name: "CloudBot", description: "No machine", machineId: "" } as never)
      const created = await createBot.current.mutateAsync({
        name: "LocalBot",
        description: "On mac",
        machineId: "cm_1",
      } as never)
      createdBotId = created.bot.id
    })
    // Missing profile metadata fails closed with OWNER_SIGN_META_UNAVAILABLE on bot_no_profile
    client.setQueryData(communityKeys.bots(), {
      bots: [bot1, { ...bot1, id: createdBotId, name: "LocalBot" }, { ...bot1, id: "bot_no_profile" }],
      resources: { profiles: [] },
    })
    await expect(setActive.current.mutateAsync({ id: "bot_no_profile", active: true })).rejects.toMatchObject({
      code: "OWNER_SIGN_META_UNAVAILABLE",
    })
    await expect(
      updateBot.current.mutateAsync({ id: "bot_no_profile", description: "OnlyDesc" }),
    ).rejects.toMatchObject({
      code: "OWNER_SIGN_META_UNAVAILABLE",
    })
    // Use createdBotId (whose profile is populated in registry by createBot!) for active/update/delete
    await act(async () => {
      await setActive.current.mutateAsync({ id: createdBotId, active: true })
      await setActive.current.mutateAsync({ id: createdBotId, active: false })
      await updateBot.current.mutateAsync({
        id: createdBotId,
        name: "Alli2",
        description: "NewDesc",
        allowRemoteMachines: false,
      })
      await updateBot.current.mutateAsync({ id: createdBotId, allowRemoteMachines: false })
      await deleteBot.current.mutateAsync(createdBotId)
    })

    const signedCalls = apiFetch.mock.calls.filter(([, opts]) => Boolean(readOwnerSignContext(opts)))
    expect(signedCalls.length).toBeGreaterThanOrEqual(11)
  })

  it("Bug #7 regression: cold-boot missing existingTrigger probes inventory before trigger update", async () => {
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u-1")
    // accountProtectionEnabled is undefined (cold boot!)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(communityKeys.bots(), { bots: [bot1], resources: { profiles: [] } })
    const wrapper = makeWrapper(client)
    const { result: dec } = renderHook(() => useBotTriggerDecision(), { wrapper })

    const updateReq: BotTriggerRequestPayload = {
      requestId: "req_cold_upd",
      requesterId: "bot_1",
      ownerUserId: "u-1",
      action: "update",
      category: "im",
      provider: "wechat",
      transport: "daemon_poll",
      targetTriggerId: "wh_missing",
      targetName: "WeChat",
      reason: "Update WeChat",
      status: "pending",
      update: { name: "Renamed", instruction: "New" },
      createdAt: "2026-12-30T00:00:00.000Z",
      resolvedAt: null,
    } as BotTriggerRequestPayload

    // 1. Cold boot with protection enabled on server: probes inventory -> fetches webhooks (empty) -> fails closed
    apiFetch
      .mockResolvedValueOnce({
        inventory: { rootKeyId: "rk_1", revocationRev: 1, trustedDevices: [] },
        revocationList: null,
      })
      .mockResolvedValueOnce({ webhooks: [] })
    await expect(dec.current.mutateAsync({
      requestId: updateReq.requestId,
      messageId: "msg_1",
      decision: "approve",
      triggerRequest: updateReq,
    })).rejects.toMatchObject({ code: "OWNER_SIGN_META_UNAVAILABLE" })

    // 2. Cold boot when inventory probe fails -> fails closed with OWNER_PROTECTION_CHECK_FAILED
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u-1")
    const clientFail = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    clientFail.setQueryData(communityKeys.bots(), { bots: [bot1], resources: { profiles: [] } })
    const { result: decFail } = renderHook(() => useBotTriggerDecision(), { wrapper: makeWrapper(clientFail) })
    apiFetch.mockRejectedValueOnce(new Error("503 down"))
    await expect(decFail.current.mutateAsync({
      requestId: updateReq.requestId,
      messageId: "msg_1",
      decision: "approve",
      triggerRequest: updateReq,
    })).rejects.toMatchObject({ code: "OWNER_PROTECTION_CHECK_FAILED" })

    // 3. Cold boot with protection OFF on server -> probes inventory once and proceeds cleanly
    clearDesktopOwnerAuthCaches()
    resetOwnerStubForTest()
    rememberActiveOwnerUserId("u-1")
    const clientOff = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    clientOff.setQueryData(communityKeys.bots(), { bots: [bot1], resources: { profiles: [] } })
    const { result: decOff } = renderHook(() => useBotTriggerDecision(), { wrapper: makeWrapper(clientOff) })
    apiFetch
      .mockResolvedValueOnce({
        inventory: { rootKeyId: null, revocationRev: 0, trustedDevices: [] },
        revocationList: null,
      })
      .mockResolvedValueOnce({
        botTrigger: { ...updateReq, status: "approved", resolvedAt: "2026-12-30T00:01:00.000Z" },
      })
    await act(async () => {
      await decOff.current.mutateAsync({
        requestId: updateReq.requestId,
        messageId: "msg_1",
        decision: "approve",
        triggerRequest: updateReq,
      })
    })
  })
})
