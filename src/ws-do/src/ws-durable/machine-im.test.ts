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

import { getCachedImQrStatus, handleImStatusFrame, MAX_IM_QR_CACHE_ENTRIES, waitForImQrStart } from "./machine-im"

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
})
