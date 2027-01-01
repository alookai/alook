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
const SENT_ONE = () => ({ sent: 1, unsupported: 0 })
const SENT_OFFLINE = () => ({ sent: 0, unsupported: 0 })
const DIGEST_64 = "a".repeat(64)

const imFrame = (overrides: Record<string, unknown> = {}) => ({
  type: "im_status",
  botId: "bot_1",
  triggerId: "bwh_1",
  provider: "wechat",
  ...overrides,
})

const emailConnectCmd = (requestId: string, triggerId = "bwh_email_1") => ({
  type: "email:connect" as const,
  requestId,
  botId: "bot_1",
  triggerId,
  provider: "gmail" as const,
  accountEmail: "owner@example.test",
  appPassword: "abcdefghijklmnop",
})

const emailConnectResult = (requestId: string, overrides: Record<string, unknown> = {}) => ({
  type: "email:connect_result",
  requestId,
  botId: "bot_1",
  triggerId: "bwh_email_1",
  provider: "gmail",
  ok: true,
  accountEmail: "owner@example.test",
  status: "connected",
  ...overrides,
})

const approveSendCmd = (requestId: string, approvalId: string, decision: "approve" | "reject" = "approve") => ({
  type: "email:approve_send" as const,
  requestId,
  botId: "bot_1",
  approvalId,
  decision,
  digest: DIGEST_64,
})

const approveSendResult = (requestId: string, approvalId: string, overrides: Record<string, unknown> = {}) => ({
  type: "email:approve_send_result",
  requestId,
  botId: "bot_1",
  approvalId,
  ok: true,
  status: "approved",
  ...overrides,
})

const makeSocket = (emailConnector: boolean, emailOAuth = false) => ({
  readyState: 1,
  deserializeAttachment: () => ({
    type: "community-machine", authenticated: true, imConnector: true, emailConnector, emailOAuth,
  }),
  send: vi.fn(),
})

const postControlIm = (ctx: never, body: unknown, hooks: any) =>
  handleMachineControlFetch(
    ctx,
    new Request("http://internal/im?wait=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    new URL("http://internal/im?wait=1"),
    hooks,
  )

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
      { type: "im:qr_start", requestId: "req_1", botId: "bot_1", triggerId: "bwh_1", provider: "wechat" },
      SENT_ONE,
    )

    const handled = await handleImStatusFrame(
      context,
      imFrame({
        requestId: "req_1",
        status: "pending",
        sessionId: "qr_sess_1",
        qrUrl: "https://ilinkai.weixin.qq.com/qr/1",
        expiresAt: "2030-01-01T00:05:00.000Z",
      }),
      identity,
    )
    expect(handled).toBe(true)

    const waited = await waitPromise
    expect(waited.ok).toBe(true)
    if (waited.ok) expect(waited.frame.qrUrl).toBe("https://ilinkai.weixin.qq.com/qr/1")

    const cached = await getCachedImQrStatus(context, "bwh_1")
    expect(cached).toMatchObject({ qrStatus: "pending", sessionId: "qr_sess_1" })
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
    await handleImStatusFrame(context, imFrame({ status: "confirmed", botAccountLabel: "wx_bot@im.bot" }), identity)
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_1",
      expect.objectContaining({ daemonStatus: "connected", botAccountLabel: "wx_bot@im.bot", daemonLastError: null }),
    )
  })

  it("drops frames when bot is bound to a different machine or epoch is stale", async () => {
    const context = makeContext()
    mocks.getBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", machineId: "mach_other" })
    expect(await handleImStatusFrame(context, imFrame({ status: "session_expired" }), identity)).toBe(true)
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.updateBotImDaemonStatus).not.toHaveBeenCalled()

    mocks.transitionMachineSessionEpoch.mockResolvedValueOnce({ type: "stale_epoch" })
    await handleImStatusFrame(context, imFrame({ status: "session_expired" }), identity)
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it("drops unknown/foreign triggerId without writing storage, deletes expired entries on read, and bounds im-qr:* cache (RedTeam P2-7)", async () => {
    const context = makeContext()
    mocks.getBotWebhookById.mockResolvedValueOnce(null)
    expect(await handleImStatusFrame(
      context,
      imFrame({ triggerId: "bwh_forged", status: "pending", qrUrl: "https://example.test/qr" }),
      identity,
    )).toBe(true)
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
      await handleImStatusFrame(context, imFrame({ triggerId: `bwh_${i}`, status: "pending" }), identity)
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

    expect(await waitForEmailConnect(context, emailConnectCmd("emreq_offline"), SENT_OFFLINE)).toEqual({
      ok: false,
      code: "machine_offline",
    })

    const waitPromise = waitForEmailConnect(context, emailConnectCmd("emreq_1"), SENT_ONE)
    const okFrame = emailConnectResult("emreq_1")
    expect(await handleEmailConnectResultFrame(context, okFrame, identity)).toBe(true)
    expect(await waitPromise).toEqual({ ok: true, frame: okFrame })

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

    mocks.updateBotImDaemonStatus.mockClear()
    await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_timeout",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: false,
        code: "timeout",
        error: "RAW_PROXY_URL http://user:pass@127.0.0.1:7890",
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
        daemonLastError: expect.stringContaining("993/465"),
      }),
    )

    // OAuth connect failure frame persists HTTPS copy without 993/465 (frame.authType or config fallback)
    mocks.updateBotImDaemonStatus.mockClear()
    const oauthWait = waitForEmailConnect(context, emailConnectCmd("emreq_oauth_timeout"), SENT_ONE)
    await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_oauth_timeout",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: false,
        code: "timeout",
        error: "RAW_OAUTH_TIMEOUT",
        authType: "oauth",
      },
      identity,
    )
    const oauthRes = await oauthWait
    expect(oauthRes.ok && !oauthRes.frame.ok && oauthRes.frame.error).toContain("HTTPS")
    expect(oauthRes.ok && !oauthRes.frame.ok && oauthRes.frame.error).not.toContain("993/465")
    expect(mocks.updateBotImDaemonStatus).toHaveBeenCalledWith(
      expect.anything(),
      "owner_1",
      "bot_1",
      "bwh_email_1",
      expect.objectContaining({
        daemonStatus: "error",
        daemonLastError: expect.stringContaining("HTTPS"),
      }),
    )

    mocks.updateBotImDaemonStatus.mockClear()
    mocks.getBotWebhookById.mockResolvedValueOnce({
      id: "bwh_email_1",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      category: "email",
      provider: "gmail",
      config: { authType: "oauth" },
    })
    await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_oauth_fallback",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: false,
        code: "connection_failed",
        error: "RAW_NET_ERR",
      },
      identity,
    )
    const persistedErr = mocks.updateBotImDaemonStatus.mock.calls[0]?.[4]?.daemonLastError as string
    expect(persistedErr).toContain("HTTPS")
    expect(persistedErr).not.toContain("993/465")

    // P1-1: Gmail session_expired im_status frame broadcasts community:bot.im_status with provider="gmail"
    mocks.notify.mockClear()
    await handleImStatusFrame(
      context,
      imFrame({
        triggerId: "bwh_email_1",
        provider: "gmail",
        status: "session_expired",
        error: "Gmail sign-in expired. Please reconnect with Google.",
      }),
      identity,
    )
    expect(mocks.notify).toHaveBeenCalledWith(
      context,
      "owner_1",
      expect.objectContaining({
        type: WS_EVENTS.BOT_IM_STATUS,
        provider: "gmail",
        status: "session_expired",
      }),
    )

    // P2-5: Failed OAuth upgrade on an already-connected App Password trigger preserves daemonStatus="connected"
    mocks.updateBotImDaemonStatus.mockClear()
    mocks.getBotWebhookById.mockResolvedValueOnce({
      id: "bwh_email_1",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      category: "email",
      provider: "gmail",
      config: { authType: "app_password", daemonStatus: "connected" },
    })
    const upgradeWait = waitForEmailConnect(context, emailConnectCmd("emreq_upgrade_fail"), SENT_ONE)
    await handleEmailConnectResultFrame(
      context,
      {
        type: "email:connect_result",
        requestId: "emreq_upgrade_fail",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        ok: false,
        code: "connection_failed",
        error: "RAW_OAUTH_ERR",
        authType: "oauth",
      },
      identity,
    )
    const upgradeRes = await upgradeWait
    expect(upgradeRes.ok && !upgradeRes.frame.ok && upgradeRes.frame.error).toContain("HTTPS")
    expect(mocks.updateBotImDaemonStatus).not.toHaveBeenCalled()
  })

  it("gates email:connect on email-connector-v1 capability, sends to single socket only, and relays email:approve_send in memory (P0-1, P0-4)", async () => {
    const legacySocket = makeSocket(false)
    const baseCtx = makeContext()
    const legacyCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [legacySocket] } } as never
    const noopHooks = {
      recordPendingRestarts: vi.fn(),
      clearRuntimeErrorOverlay: vi.fn(),
      fanOutMachineUpdated: vi.fn(),
      notifyUser: vi.fn(),
    }

    const unsupportedRes = await postControlIm(
      legacyCtx,
      { ...emailConnectCmd("req_legacy"), appPassword: "abcd efgh ijkl mnop" },
      noopHooks,
    )
    expect(await unsupportedRes!.json()).toEqual({ ok: false, code: "unsupported" })
    expect(legacySocket.send).not.toHaveBeenCalled()

    // P0-3: N daemon with emailConnector=true but missing emailOAuth returns immediate unsupported for OAuth connect
    const nDaemonSock = makeSocket(true)
    const nDaemonCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [nDaemonSock] } } as never
    const oauthUnsupported = await postControlIm(
      nDaemonCtx,
      {
        type: "email:connect",
        requestId: "req_oauth_old",
        botId: "bot_1",
        triggerId: "bwh_email_1",
        provider: "gmail",
        authType: "oauth",
        accountEmail: "owner@example.test",
        oauth: { refreshToken: "1//refresh-test", accessToken: "ya29.test", expiresAtMs: Date.now() + 60_000 },
      },
      noopHooks,
    )
    expect(await oauthUnsupported!.json()).toEqual({ ok: false, code: "unsupported" })
    expect(nDaemonSock.send).not.toHaveBeenCalled()

    // P0-3 & P1-2: GET /capabilities reports { online, emailOAuth } across offline, N daemon, and N+1 daemon,
    // and POST /im rejects im:config_sync carrying replyMode on N daemon.
    const offlineCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [] } } as never
    const capOffline = await handleMachineControlFetch(
      offlineCtx,
      new Request("http://internal/capabilities", { method: "GET" }),
      new URL("http://internal/capabilities"),
      noopHooks,
    )
    expect(await capOffline!.json()).toEqual({ online: false, emailOAuth: false })

    const capOld = await handleMachineControlFetch(
      nDaemonCtx,
      new Request("http://internal/capabilities", { method: "GET" }),
      new URL("http://internal/capabilities"),
      noopHooks,
    )
    expect(await capOld!.json()).toEqual({ online: true, emailOAuth: false })
    const syncReplyOld = await handleMachineControlFetch(
      nDaemonCtx,
      new Request("http://internal/im", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "im:config_sync", botId: "bot_1", triggerId: "bwh_email_1",
          provider: "gmail", action: "upsert", replyMode: "draft_only",
        }),
      }),
      new URL("http://internal/im"),
      noopHooks,
    )
    expect(await syncReplyOld!.json()).toEqual({ sent: 0, unsupported: 1 })
    expect(nDaemonSock.send).not.toHaveBeenCalled()

    const nPlusOneSock = makeSocket(true, true)
    const nPlusOneCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [nPlusOneSock] } } as never
    const capNew = await handleMachineControlFetch(
      nPlusOneCtx,
      new Request("http://internal/capabilities", { method: "GET" }),
      new URL("http://internal/capabilities"),
      noopHooks,
    )
    expect(await capNew!.json()).toEqual({ online: true, emailOAuth: true })

    const sock1 = makeSocket(true)
    const sock2 = makeSocket(true)
    const multiCtx = { ...baseCtx, ctx: { ...baseCtx.ctx, getWebSockets: () => [sock1, sock2] } } as never
    const approvePromise = postControlIm(multiCtx, approveSendCmd("req_ap_1", "emap_1"), noopHooks)
    await new Promise((r) => setTimeout(r, 5))
    expect(sock1.send).toHaveBeenCalledTimes(1)
    expect(sock2.send).not.toHaveBeenCalled()

    const approvedFrame = approveSendResult("req_ap_1", "emap_1", { messageId: "<sent@example.test>" })
    await handleEmailApproveSendResultFrame(baseCtx, approvedFrame, identity)
    expect(await (await approvePromise)!.json()).toEqual({ ok: true, frame: approvedFrame })
    expect(baseCtx.ctx.storage.put).not.toHaveBeenCalled()

    // Sanitized error mapping in handleEmailApproveSendResultFrame (P2-2): raw error text is never forwarded
    const errWait = waitForEmailApproveSend(baseCtx, approveSendCmd("req_ap_err", "emap_2"), SENT_ONE)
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

    expect(await waitForEmailApproveSend(baseCtx, approveSendCmd("req_off", "emap_1", "reject"), SENT_OFFLINE))
      .toEqual({ ok: false, code: "machine_offline" })

    // Unsupported receipt + timeout expiry + machine-frames routing for email:connect_result & email:approve_send_result
    expect(
      await waitForEmailApproveSend(
        baseCtx,
        approveSendCmd("req_unsup", "emap_1", "reject"),
        () => ({ sent: 0, unsupported: 1 }),
      ),
    ).toEqual({ ok: false, code: "unsupported" })

    vi.useFakeTimers()
    try {
      const timeoutP = waitForEmailApproveSend(baseCtx, approveSendCmd("req_to", "emap_to"), SENT_ONE)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(await timeoutP).toEqual({ ok: false, code: "timeout" })
    } finally {
      vi.useRealTimers()
    }

    // Route email:connect_result and email:approve_send_result through handleCommunityMachineMessage + assert real waiter resolution & DB updates
    const frameCtx = { ...baseCtx, machineIdentityCache: { value: identity } }
    mocks.getBotOwnedBy.mockResolvedValue({ id: "bot_1", machineId: "mach_1" })
    mocks.transitionMachineSessionEpoch.mockResolvedValue({ type: "renewed" })
    mocks.getBotWebhookById.mockResolvedValue({ id: "bwh_1", category: "email" })
    mocks.updateBotImDaemonStatus.mockClear()
    const fakeWs = {} as WebSocket

    const connectWait = waitForEmailConnect(frameCtx, emailConnectCmd("r_f1", "bwh_1"), SENT_ONE)
    const connectFrame = emailConnectResult("r_f1", { triggerId: "bwh_1" })
    await handleCommunityMachineMessage(frameCtx, fakeWs, connectFrame, noopHooks)
    expect(await connectWait).toEqual({ ok: true, frame: connectFrame })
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

    const approveWait = waitForEmailApproveSend(frameCtx, approveSendCmd("r_f2", "emap_f2", "reject"), SENT_ONE)
    const rejectFrame = approveSendResult("r_f2", "emap_f2", { status: "rejected" })
    await handleCommunityMachineMessage(frameCtx, fakeWs, rejectFrame, noopHooks)
    expect(await approveWait).toEqual({ ok: true, frame: rejectFrame })

    // Non-matching frame returns false; DB error logs warning without throwing
    expect(await handleEmailConnectResultFrame(baseCtx, { type: "other" }, identity)).toBe(false)
    expect(await handleEmailApproveSendResultFrame(baseCtx, { type: "other" }, identity)).toBe(false)
    baseCtx.log.warn.mockClear()
    mocks.getBotOwnedBy.mockRejectedValueOnce(new Error("db down"))
    expect(await handleEmailConnectResultFrame(baseCtx, emailConnectResult("r_err", { triggerId: "bwh_1" }), identity)).toBe(true)
    expect(baseCtx.log.warn).toHaveBeenCalledWith("email connect result frame unavailable", { machineId: "mach_1" })
    mocks.getBotOwnedBy.mockRejectedValueOnce(new Error("db down"))
    expect(
      await handleEmailApproveSendResultFrame(baseCtx, approveSendResult("r_err2", "emap_e", { status: "rejected" }), identity),
    ).toBe(true)
    expect(baseCtx.log.warn).toHaveBeenCalledWith("email approve send result frame unavailable", { machineId: "mach_1" })
  })
})
