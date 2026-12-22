import { beforeEach, describe, expect, it, vi } from "vitest"
import { WS_EVENTS } from "@alook/shared"

const mocks = vi.hoisted(() => ({
  getBotOwnedBy: vi.fn(),
  transitionMachineSessionEpoch: vi.fn(),
  getBotWebhookById: vi.fn(),
  updateBotImDaemonStatus: vi.fn(),
  notify: vi.fn(),
}))

vi.mock("@alook/shared/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@alook/shared/db")>()
  return {
    ...actual,
    createDb: () => ({}),
    queries: {
      ...actual.queries,
      communityBot: { getBotOwnedBy: mocks.getBotOwnedBy },
      communityMachineSession: { transitionMachineSessionEpoch: mocks.transitionMachineSessionEpoch },
      communityBotWebhook: {
        getBotWebhookById: mocks.getBotWebhookById,
        updateBotImDaemonStatus: mocks.updateBotImDaemonStatus,
      },
    },
  }
})
vi.mock("./presence-typing", () => ({ notifyUserDO: mocks.notify }))

import {
  getCachedImQrStatus,
  handleEmailApproveSendResultFrame,
  handleEmailConnectResultFrame,
  handleImStatusFrame,
  MAX_IM_QR_CACHE_ENTRIES,
  waitForEmailApproveSend,
  waitForEmailConnect,
  waitForImQrStart,
} from "./machine-im"
import { handleMachineControlFetch } from "./machine-control"
import { handleCommunityMachineMessage } from "./machine-frames"

function makeContext() {
  const store = new Map<string, unknown>()
  return {
    store,
    ctx: {
      storage: {
        get: vi.fn(async (k: string) => store.get(k)),
        put: vi.fn(async (k: string, v: unknown) => {
          store.set(k, v)
        }),
        delete: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k)
        }),
        list: vi.fn(async (opts?: { prefix?: string }) => {
          const out = new Map<string, unknown>()
          for (const [k, v] of store.entries()) {
            if (!opts?.prefix || k.startsWith(opts.prefix)) out.set(k, v)
          }
          return out
        }),
      },
    },
    env: { DB: {} },
    log: { warn: vi.fn() },
  } as any
}

const identity = { userId: "owner_1", machineId: "mach_1", credentialHash: "hash_1" }

describe("ws-do machine-im handler", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getBotOwnedBy.mockResolvedValue({ id: "bot_1", machineId: "mach_1" })
    mocks.transitionMachineSessionEpoch.mockResolvedValue({ type: "ok" })
    mocks.getBotWebhookById.mockResolvedValue({ id: "bwh_1", ownerUserId: "owner_1", botUserId: "bot_1" })
    mocks.updateBotImDaemonStatus.mockResolvedValue({})
  })

  it("caches QR status, persists durable status, resolves waiter, and broadcasts community:bot.im_status", async () => {
    const context = makeContext()
    const waitPromise = waitForImQrStart(
      context,
      {
        type: "im:qr_start",
        requestId: "req_1",
        botId: "bot_1",
        triggerId: "bwh_1",
        provider: "wechat",
      },
      () => ({ sent: 1, unsupported: 0 }),
    )

    const handled = await handleImStatusFrame(
      context,
      {
        type: "im_status",
        requestId: "req_1",
        botId: "bot_1",
        triggerId: "bwh_1",
        provider: "wechat",
        status: "pending",
        sessionId: "qr_sess_1",
        qrUrl: "https://ilinkai.weixin.qq.com/qr/1",
        expiresAt: "2030-01-01T00:05:00.000Z",
      },
      identity,
    )
    expect(handled).toBe(true)

    const waited = await waitPromise
    expect(waited.ok).toBe(true)
    if (waited.ok) {
      expect(waited.frame.qrUrl).toBe("https://ilinkai.weixin.qq.com/qr/1")
    }

    const cached = await getCachedImQrStatus(context, "bwh_1")
    expect(cached?.qrStatus).toBe("pending")
    expect(cached?.sessionId).toBe("qr_sess_1")
    expect(mocks.updateBotImDaemonStatus).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      context,
      "owner_1",
      expect.objectContaining({
        type: WS_EVENTS.BOT_IM_STATUS,
        machineId: "mach_1",
        botId: "bot_1",
        triggerId: "bwh_1",
        status: "pending",
      }),
    )

    // Confirmed status persists connected + botAccountLabel in D1.
    await handleImStatusFrame(
      context,
      {
        type: "im_status",
        botId: "bot_1",
        triggerId: "bwh_1",
        provider: "wechat",
        status: "confirmed",
        botAccountLabel: "wx_bot@im.bot",
      },
      identity,
    )
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_1",
      expect.objectContaining({
        daemonStatus: "connected",
        botAccountLabel: "wx_bot@im.bot",
        daemonLastError: null,
      }),
    )
  })

  it("drops frames when bot is bound to a different machine or epoch is stale", async () => {
    const context = makeContext()
    mocks.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", machineId: "mach_other" })
    expect(
      await handleImStatusFrame(
        context,
        {
          type: "im_status",
          botId: "bot_1",
          triggerId: "bwh_1",
          provider: "wechat",
          status: "session_expired",
        },
        identity,
      ),
    ).toBe(true)
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.updateBotImDaemonStatus).not.toHaveBeenCalled()

    mocks.transitionMachineSessionEpoch.mockResolvedValueOnce({ type: "stale_epoch" })
    await handleImStatusFrame(
      context,
      {
        type: "im_status",
        botId: "bot_1",
        triggerId: "bwh_1",
        provider: "wechat",
        status: "session_expired",
      },
      identity,
    )
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("drops unknown/foreign triggerId without writing storage, deletes expired entries on read, and bounds im-qr:* cache (RedTeam P2-7)", async () => {
    const context = makeContext()
    mocks.getBotWebhookById.mockResolvedValueOnce(null)
    expect(
      await handleImStatusFrame(
        context,
        {
          type: "im_status",
          botId: "bot_1",
          triggerId: "bwh_forged",
          provider: "wechat",
          status: "pending",
          qrUrl: "https://example.test/qr",
        },
        identity,
      ),
    ).toBe(true)
    expect(context.ctx.storage.put).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()

    // Expired entry is deleted on read.
    context.store.set("im-qr:bwh_old", {
      triggerId: "bwh_old",
      botId: "bot_1",
      qrStatus: "pending",
      sessionId: null,
      qrUrl: null,
      expiresAt: null,
      botAccountLabel: null,
      error: null,
      updatedAtMs: Date.now() - 11 * 60 * 1000,
    })
    expect(await getCachedImQrStatus(context, "bwh_old")).toBeNull()
    expect(context.ctx.storage.delete).toHaveBeenCalledWith("im-qr:bwh_old")
    expect(context.store.has("im-qr:bwh_old")).toBe(false)

    // Writing > MAX_IM_QR_CACHE_ENTRIES evicts oldest keys and bounds storage size.
    for (let i = 0; i < MAX_IM_QR_CACHE_ENTRIES + 4; i += 1) {
      await handleImStatusFrame(
        context,
        {
          type: "im_status",
          botId: "bot_1",
          triggerId: `bwh_${i}`,
          provider: "wechat",
          status: "pending",
        },
        identity,
      )
    }
    expect(context.store.size).toBeLessThanOrEqual(MAX_IM_QR_CACHE_ENTRIES)
  })

  it("handles ephemeral email:connect in memory without writing appPassword to DO storage or D1", async () => {
    const context = makeContext()
    mocks.getBotWebhookById.mockResolvedValue({
      id: "bwh_email_1",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      category: "email",
      provider: "gmail",
    })
    const secretAppPassword = "abcd efgh ijkl mnop"

    const offline = await waitForEmailConnect(
      {
        type: "email:connect",
        requestId: "emreq_offline",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        accountEmail: "owner@example.test",
        appPassword: "abcdefghijklmnop",
      },
      () => ({ sent: 0, unsupported: 0 }),
    )
    expect(offline).toEqual({ ok: false, code: "machine_offline" })

    const waitPromise = waitForEmailConnect(
      {
        type: "email:connect",
        requestId: "emreq_1",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        accountEmail: "owner@example.test",
        appPassword: "abcdefghijklmnop",
      },
      () => ({ sent: 1, unsupported: 0 }),
    )

    const handled = await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_1",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: true,
        accountEmail: "owner@example.test",
        status: "connected",
      },
      identity,
    )
    expect(handled).toBe(true)

    const waited = await waitPromise
    expect(waited).toEqual({
      ok: true,
      frame: {
        type: "email:connect_result",
        requestId: "emreq_1",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: true,
        accountEmail: "owner@example.test",
        status: "connected",
      },
    })

    expect(context.ctx.storage.put).not.toHaveBeenCalled()
    expect(context.store.size).toBe(0)
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_email_1",
      expect.objectContaining({
        daemonStatus: "connected",
        accountEmail: "owner@example.test",
        botAccountLabel: "owner@example.test",
        daemonLastError: null,
      }),
    )
    const d1Serialized = JSON.stringify(mocks.updateBotImDaemonStatus.mock.calls)
    expect(d1Serialized).not.toContain("abcdefghijklmnop")
    expect(d1Serialized).not.toContain(secretAppPassword)
    expect(JSON.stringify(context.log.warn.mock.calls)).not.toContain("abcdefghijklmnop")

    // Sanitized error stored in D1 (never raw transport err.message)
    mocks.updateBotImDaemonStatus.mockClear()
    await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_err",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: false,
        code: "invalid_credentials",
        error: "RAW_TLS_INTERNAL_SECRET_DETAIL /tmp/foo",
      },
      identity,
    )
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_email_1",
      expect.objectContaining({
        daemonStatus: "error",
        daemonLastError: "Gmail rejected the email address or App Password.",
      }),
    )
  })

  it("gates email:connect on email-connector-v1 capability, sends to single socket only, and relays email:approve_send in memory (P0-1, P0-4)", async () => {
    const legacySocket = {
      deserializeAttachment: () => ({ type: "community-machine", authenticated: true, imConnector: true, emailConnector: false }),
      send: vi.fn(),
    }
    const baseCtx = makeContext()
    const legacyCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [legacySocket] } } as never
    const noopHooks = { recordPendingRestarts: vi.fn(), clearRuntimeErrorOverlay: vi.fn(), fanOutMachineUpdated: vi.fn() }

    const unsupportedRes = await handleMachineControlFetch(
      legacyCtx,
      new Request("http://internal/im?wait=1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "email:connect",
          requestId: "req_legacy",
          botId: "bot_1",
          triggerId: "bwh_email_1",
          provider: "gmail",
          accountEmail: "owner@example.test",
          appPassword: "abcd efgh ijkl mnop",
        }),
      }),
      new URL("http://internal/im?wait=1"),
      noopHooks,
    )
    expect(await unsupportedRes!.json()).toEqual({ ok: false, code: "unsupported" })
    expect(legacySocket.send).not.toHaveBeenCalled()

    const sock1 = {
      deserializeAttachment: () => ({ type: "community-machine", authenticated: true, imConnector: true, emailConnector: true }),
      send: vi.fn(),
    }
    const sock2 = {
      deserializeAttachment: () => ({ type: "community-machine", authenticated: true, imConnector: true, emailConnector: true }),
      send: vi.fn(),
    }
    const multiCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [sock1, sock2] } } as never
    const approvePromise = handleMachineControlFetch(
      multiCtx,
      new Request("http://internal/im?wait=1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "email:approve_send",
          requestId: "req_ap_1",
          botId: "bot_1",
          approvalId: "emap_1",
          decision: "approve",
          digest: "a".repeat(64),
        }),
      }),
      new URL("http://internal/im?wait=1"),
      noopHooks,
    )
    await new Promise((r) => setTimeout(r, 5))
    expect(sock1.send).toHaveBeenCalledTimes(1)
    expect(sock2.send).not.toHaveBeenCalled()

    await handleEmailApproveSendResultFrame(
      baseCtx,
      {
        type: "email:approve_send_result",
        requestId: "req_ap_1",
        botId: "bot_1",
        approvalId: "emap_1",
        ok: true,
        status: "approved",
        messageId: "<sent@example.test>",
      },
      identity,
    )
    expect(await (await approvePromise)!.json()).toEqual({
      ok: true,
      frame: {
        type: "email:approve_send_result",
        requestId: "req_ap_1",
        botId: "bot_1",
        approvalId: "emap_1",
        ok: true,
        status: "approved",
        messageId: "<sent@example.test>",
      },
    })
    expect(baseCtx.ctx.storage.put).not.toHaveBeenCalled()

    // Sanitized error mapping in handleEmailApproveSendResultFrame (P2-2): raw error text is never forwarded
    const errWait = waitForEmailApproveSend(
      { type: "email:approve_send", requestId: "req_ap_err", botId: "bot_1", approvalId: "emap_2", decision: "approve", digest: "a".repeat(64) },
      () => ({ sent: 1, unsupported: 0 }),
    )
    await handleEmailApproveSendResultFrame(
      baseCtx,
      {
        type: "email:approve_send_result",
        requestId: "req_ap_err",
        botId: "bot_1",
        approvalId: "emap_2",
        ok: false,
        code: "send_failed",
        error: "INTERNAL_SOCKET_STACK /private/path/secret",
      },
      identity,
    )
    expect(await errWait).toEqual({
      ok: true,
      frame: {
        type: "email:approve_send_result",
        requestId: "req_ap_err",
        botId: "bot_1",
        approvalId: "emap_2",
        ok: false,
        code: "send_failed",
        error: "Couldn't send this email from this computer.",
      },
    })

    expect(await waitForEmailApproveSend(
      { type: "email:approve_send", requestId: "req_off", botId: "bot_1", approvalId: "emap_1", decision: "reject", digest: "a".repeat(64) },
      () => ({ sent: 0, unsupported: 0 }),
    )).toEqual({ ok: false, code: "machine_offline" })

    // Unsupported receipt + timeout expiry + machine-frames routing for email:connect_result & email:approve_send_result
    expect(await waitForEmailApproveSend(
      { type: "email:approve_send", requestId: "req_unsup", botId: "bot_1", approvalId: "emap_1", decision: "reject", digest: "a".repeat(64) },
      () => ({ sent: 0, unsupported: 1 }),
    )).toEqual({ ok: false, code: "unsupported" })

    vi.useFakeTimers()
    try {
      const timeoutP = waitForEmailApproveSend(
        { type: "email:approve_send", requestId: "req_to", botId: "bot_1", approvalId: "emap_to", decision: "approve", digest: "a".repeat(64) },
        () => ({ sent: 1, unsupported: 0 }),
      )
      await vi.advanceTimersByTimeAsync(31_000)
      expect(await timeoutP).toEqual({ ok: false, code: "timeout" })
    } finally {
      vi.useRealTimers()
    }

    // Route email:connect_result and email:approve_send_result through handleCommunityMachineMessage + assert real waiter resolution & DB updates
    const frameCtx = {
      ...baseCtx,
      machineIdentityCache: { value: identity },
    }
    mocks.getBotOwnedBy.mockResolvedValue({ id: "bot_1", machineId: "mach_1" })
    mocks.transitionMachineSessionEpoch.mockResolvedValue({ type: "renewed" })
    mocks.getBotWebhookById.mockResolvedValue({ id: "bwh_1", category: "email" })
    mocks.updateBotImDaemonStatus.mockClear()
    const fakeWs = {} as WebSocket

    const connectWait = waitForEmailConnect(
      { type: "email:connect", requestId: "r_f1", botId: "bot_1", triggerId: "bwh_1", provider: "gmail", accountEmail: "owner@example.test", appPassword: "abcdefghijklmnop" },
      () => ({ sent: 1, unsupported: 0 }),
    )
    await handleCommunityMachineMessage(
      frameCtx,
      fakeWs,
      { type: "email:connect_result", requestId: "r_f1", botId: "bot_1", triggerId: "bwh_1", provider: "gmail", ok: true, accountEmail: "owner@example.test", status: "connected" },
      noopHooks,
    )
    expect(await connectWait).toEqual({
      ok: true,
      frame: { type: "email:connect_result", requestId: "r_f1", botId: "bot_1", triggerId: "bwh_1", provider: "gmail", ok: true, accountEmail: "owner@example.test", status: "connected" },
    })
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_1",
      expect.objectContaining({
        daemonStatus: "connected",
        accountEmail: "owner@example.test",
        botAccountLabel: "owner@example.test",
        daemonLastError: null,
      }),
    )

    const approveWait = waitForEmailApproveSend(
      { type: "email:approve_send", requestId: "r_f2", botId: "bot_1", approvalId: "emap_f2", decision: "reject", digest: "a".repeat(64) },
      () => ({ sent: 1, unsupported: 0 }),
    )
    await handleCommunityMachineMessage(
      frameCtx,
      fakeWs,
      { type: "email:approve_send_result", requestId: "r_f2", botId: "bot_1", approvalId: "emap_f2", ok: true, status: "rejected" },
      noopHooks,
    )
    expect(await approveWait).toEqual({
      ok: true,
      frame: { type: "email:approve_send_result", requestId: "r_f2", botId: "bot_1", approvalId: "emap_f2", ok: true, status: "rejected" },
    })

    // Non-matching frame returns false; DB error logs warning without throwing
    expect(await handleEmailConnectResultFrame(baseCtx, { type: "other" }, identity)).toBe(false)
    expect(await handleEmailApproveSendResultFrame(baseCtx, { type: "other" }, identity)).toBe(false)
    baseCtx.log.warn.mockClear()
    mocks.getBotOwnedBy.mockRejectedValueOnce(new Error("db down"))
    expect(
      await handleEmailConnectResultFrame(
        baseCtx,
        { type: "email:connect_result", requestId: "r_err", botId: "bot_1", triggerId: "bwh_1", provider: "gmail", ok: true, accountEmail: "owner@example.test", status: "connected" },
        identity,
      ),
    ).toBe(true)
    expect(baseCtx.log.warn).toHaveBeenCalledWith("email connect result frame unavailable", { machineId: "mach_1" })
    mocks.getBotOwnedBy.mockRejectedValueOnce(new Error("db down"))
    expect(
      await handleEmailApproveSendResultFrame(
        baseCtx,
        { type: "email:approve_send_result", requestId: "r_err2", botId: "bot_1", approvalId: "emap_e", ok: true, status: "rejected" },
        identity,
      ),
    ).toBe(true)
    expect(baseCtx.log.warn).toHaveBeenCalledWith("email approve send result frame unavailable", { machineId: "mach_1" })
  })
})
