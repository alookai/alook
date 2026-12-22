import { createDb, queries } from "@alook/shared/db"
import {
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  EMAIL_CONNECT_RESULT_FRAME_TYPE,
  EmailApproveSendResultFrameSchema,
  EmailConnectResultFrameSchema,
  ImStatusFrameSchema,
  WS_EVENTS,
  type BotImDaemonStatus,
  type BotImQrStatus,
  type EmailApproveSendCommand,
  type EmailApproveSendErrorCode,
  type EmailApproveSendResultFrame,
  type EmailConnectCommand,
  type EmailConnectErrorCode,
  type EmailConnectResultFrame,
  type ImQrStartCommand,
  type ImStatusFrame,
} from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

const IM_QR_CACHE_PREFIX = "im-qr:"
const IM_QR_WAIT_TIMEOUT_MS = 15_000
const EMAIL_CONNECT_WAIT_TIMEOUT_MS = 20_000
const IM_QR_CACHE_TTL_MS = 10 * 60 * 1000
export const MAX_IM_QR_CACHE_ENTRIES = 16

export interface CachedImQrState {
  triggerId: string
  botId: string
  qrStatus: BotImQrStatus
  sessionId: string | null
  qrUrl: string | null
  expiresAt: string | null
  botAccountLabel: string | null
  error: string | null
  updatedAtMs: number
}

interface PendingWaiter<T> {
  resolve: (frame: T) => void
  timer: ReturnType<typeof setTimeout>
}

const pendingQrWaiters = new Map<string, PendingWaiter<ImStatusFrame>>()
const pendingEmailConnectWaiters = new Map<string, PendingWaiter<EmailConnectResultFrame>>()
const pendingEmailApproveWaiters = new Map<string, PendingWaiter<EmailApproveSendResultFrame>>()

const EMAIL_CONNECT_ERROR_MESSAGES: Record<EmailConnectErrorCode, string> = {
  invalid_credentials: "Gmail rejected the email address or App Password.",
  machine_offline: "This computer is offline.",
  unsupported: "Update Alook on this computer to connect Gmail.",
  timeout: "Timed out verifying Gmail credentials.",
  invalid_request: "Invalid Gmail connection request.",
  connection_failed: "Couldn't connect to Gmail from this computer.",
}

const EMAIL_APPROVE_ERROR_MESSAGES: Record<EmailApproveSendErrorCode, string> = {
  not_found: "Pending email approval not found.",
  expired: "This email approval card has expired.",
  already_consumed: "This email approval has already been decided.",
  digest_mismatch: "This approval no longer matches the email draft. Ask your bot to resend it.",
  pii_blocked: "Blocked by local privacy filter before sending.",
  trigger_paused: "This email trigger is paused.",
  machine_offline: "This computer is offline.",
  unsupported: "Update Alook on this computer to approve email sends.",
  timeout: "Timed out waiting for this computer to process the approval.",
  send_failed: "Couldn't send this email from this computer.",
  invalid_request: "Invalid email approval decision request.",
}

async function waitForInMemoryFrame<T>(
  waiters: Map<string, PendingWaiter<T>>,
  key: string,
  dispatch: () => { sent: number; unsupported: number },
): Promise<{ ok: true; frame: T } | { ok: false; code: "machine_offline" | "unsupported" | "timeout" }> {
  let resolveWaiter!: (frame: T | null) => void
  const promise = new Promise<T | null>((resolve) => { resolveWaiter = resolve })
  const timer = setTimeout(() => {
    waiters.delete(key)
    resolveWaiter(null)
  }, EMAIL_CONNECT_WAIT_TIMEOUT_MS)
  waiters.set(key, {
    resolve: (frame) => {
      clearTimeout(timer)
      waiters.delete(key)
      resolveWaiter(frame)
    },
    timer,
  })
  const receipt = dispatch()
  if (receipt.sent === 0) {
    clearTimeout(timer)
    waiters.delete(key)
    return { ok: false, code: receipt.unsupported > 0 ? "unsupported" : "machine_offline" }
  }
  const frame = await promise
  return frame ? { ok: true, frame } : { ok: false, code: "timeout" }
}

function imQrCacheKey(triggerId: string): string {
  return `${IM_QR_CACHE_PREFIX}${triggerId}`
}

function toDaemonStatus(status: ImStatusFrame["status"]): BotImDaemonStatus | null {
  if (status === "confirmed" || status === "connected") return "connected"
  if (status === "session_expired") return "session_expired"
  if (status === "scan_required") return "scan_required"
  if (status === "error") return "error"
  return null
}

function toQrStatus(status: ImStatusFrame["status"]): BotImQrStatus {
  if (status === "pending" || status === "scanned" || status === "confirmed" || status === "expired" || status === "error") {
    return status
  }
  if (status === "connected") return "confirmed"
  return "idle"
}

export async function getCachedImQrStatus(
  context: WsDurableContext,
  triggerId: string,
): Promise<CachedImQrState | null> {
  const key = imQrCacheKey(triggerId)
  const cached = await context.ctx.storage.get<CachedImQrState>(key)
  if (!cached) return null
  if (Date.now() - cached.updatedAtMs > IM_QR_CACHE_TTL_MS) {
    await context.ctx.storage.delete?.(key)
    return null
  }
  if (cached.qrStatus === "pending" && cached.expiresAt) {
    const expMs = Date.parse(cached.expiresAt)
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return { ...cached, qrStatus: "expired" }
    }
  }
  return cached
}

async function pruneImQrCacheForInsert(
  context: WsDurableContext,
  targetKey: string,
  nowMs: number,
): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage.list !== "function" || typeof storage.delete !== "function") return
  const entries = await storage.list<CachedImQrState>({ prefix: IM_QR_CACHE_PREFIX })
  const expiredKeys: string[] = []
  const liveOther: Array<[string, number]> = []
  for (const [key, value] of entries) {
    if (key === targetKey) continue
    if (!value || typeof value.updatedAtMs !== "number" || nowMs - value.updatedAtMs > IM_QR_CACHE_TTL_MS) {
      expiredKeys.push(key)
    } else {
      liveOther.push([key, value.updatedAtMs])
    }
  }
  const maxOthers = MAX_IM_QR_CACHE_ENTRIES - 1
  if (liveOther.length > maxOthers) {
    liveOther.sort((a, b) => a[1] - b[1])
    expiredKeys.push(...liveOther.slice(0, liveOther.length - maxOthers).map(([k]) => k))
  }
  if (expiredKeys.length > 0) {
    await storage.delete(expiredKeys)
  }
}

export async function waitForImQrStart(
  context: WsDurableContext,
  command: ImQrStartCommand,
  dispatch: () => { sent: number; unsupported: number },
): Promise<
  | { ok: true; frame: ImStatusFrame }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" }
> {
  const waiterKey = `${command.botId}:${command.triggerId}:${command.requestId}`
  let resolveWaiter!: (frame: ImStatusFrame | null) => void
  const promise = new Promise<ImStatusFrame | null>((resolve) => {
    resolveWaiter = resolve
  })

  const timer = setTimeout(() => {
    pendingQrWaiters.delete(waiterKey)
    resolveWaiter(null)
  }, IM_QR_WAIT_TIMEOUT_MS)

  pendingQrWaiters.set(waiterKey, {
    resolve: (frame) => {
      clearTimeout(timer)
      pendingQrWaiters.delete(waiterKey)
      resolveWaiter(frame)
    },
    timer,
  })

  const receipt = dispatch()
  if (receipt.sent === 0) {
    clearTimeout(timer)
    pendingQrWaiters.delete(waiterKey)
    return { ok: false, code: receipt.unsupported > 0 ? "unsupported" : "machine_offline" }
  }

  const frame = await promise
  if (!frame) {
    return { ok: false, code: "timeout" }
  }
  return { ok: true, frame }
}

export async function handleImStatusFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "im_status") {
    return false
  }
  const input = ImStatusFrameSchema.safeParse(parsed)
  if (!input.success) return true

  try {
    const db = createDb(context.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, input.data.botId, identity.userId)
    if (bot?.machineId !== identity.machineId) return true
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, {
      type: "renew",
      epoch: identity,
    })
    if (epoch.type === "stale_epoch") return true

    const trigger = await queries.communityBotWebhook.getBotWebhookById(
      db,
      identity.userId,
      input.data.botId,
      input.data.triggerId,
    )
    if (!trigger) return true

    const nowMs = Date.now()
    const key = imQrCacheKey(input.data.triggerId)
    await pruneImQrCacheForInsert(context, key, nowMs)
    const prev = await context.ctx.storage.get<CachedImQrState>(key)
    const nextCache: CachedImQrState = {
      triggerId: input.data.triggerId,
      botId: input.data.botId,
      qrStatus: toQrStatus(input.data.status),
      sessionId: input.data.sessionId !== undefined ? input.data.sessionId : (prev?.sessionId ?? null),
      qrUrl: input.data.qrUrl !== undefined ? input.data.qrUrl : (prev?.qrUrl ?? null),
      expiresAt: input.data.expiresAt !== undefined ? input.data.expiresAt : (prev?.expiresAt ?? null),
      botAccountLabel:
        input.data.botAccountLabel !== undefined
          ? input.data.botAccountLabel
          : (prev?.botAccountLabel ?? null),
      error: input.data.error !== undefined ? input.data.error : null,
      updatedAtMs: nowMs,
    }
    await context.ctx.storage.put(key, nextCache)

    const durableStatus = toDaemonStatus(input.data.status)
    if (durableStatus !== null) {
      await queries.communityBotWebhook.updateBotImDaemonStatus(
        db,
        identity.userId,
        input.data.botId,
        input.data.triggerId,
        {
          daemonStatus: durableStatus,
          ...(input.data.botAccountLabel !== undefined
            ? { botAccountLabel: input.data.botAccountLabel }
            : {}),
          daemonLastError:
            durableStatus === "connected" ? null : (input.data.error ?? null),
          nowMs,
        },
      )
    }

    if (input.data.requestId) {
      const waiterKey = `${input.data.botId}:${input.data.triggerId}:${input.data.requestId}`
      const waiter = pendingQrWaiters.get(waiterKey)
      if (waiter) {
        waiter.resolve(input.data)
      }
    }

    await notifyUserDO(context, identity.userId, {
      type: WS_EVENTS.BOT_IM_STATUS,
      machineId: identity.machineId,
      botId: input.data.botId,
      triggerId: input.data.triggerId,
      provider: input.data.provider,
      status: input.data.status,
      ...(input.data.sessionId !== undefined ? { sessionId: input.data.sessionId } : {}),
      ...(input.data.qrUrl !== undefined ? { qrUrl: input.data.qrUrl } : {}),
      ...(input.data.expiresAt !== undefined ? { expiresAt: input.data.expiresAt } : {}),
      ...(input.data.botAccountLabel !== undefined ? { botAccountLabel: input.data.botAccountLabel } : {}),
      ...(input.data.error !== undefined ? { error: input.data.error } : {}),
    })
  } catch {
    context.log.warn("IM status frame unavailable", { machineId: identity.machineId })
  }
  return true
}

export function waitForEmailConnect(
  command: EmailConnectCommand,
  dispatch: () => { sent: number; unsupported: number },
) {
  return waitForInMemoryFrame(
    pendingEmailConnectWaiters,
    `${command.botId}:${command.triggerId}:${command.requestId}`,
    dispatch,
  )
}

export async function handleEmailConnectResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== EMAIL_CONNECT_RESULT_FRAME_TYPE) {
    return false
  }
  const input = EmailConnectResultFrameSchema.safeParse(parsed)
  if (!input.success) return true
  try {
    const db = createDb(context.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, input.data.botId, identity.userId)
    if (bot?.machineId !== identity.machineId) return true
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, { type: "renew", epoch: identity })
    if (epoch.type === "stale_epoch") return true
    const trigger = await queries.communityBotWebhook.getBotWebhookById(db, identity.userId, input.data.botId, input.data.triggerId)
    if (!trigger || trigger.category !== "email") return true

    const safeError = input.data.ok ? null : EMAIL_CONNECT_ERROR_MESSAGES[input.data.code]
    await queries.communityBotWebhook.updateBotImDaemonStatus(db, identity.userId, input.data.botId, input.data.triggerId, {
      daemonStatus: input.data.ok ? "connected" : "error",
      ...(input.data.ok ? { accountEmail: input.data.accountEmail, botAccountLabel: input.data.accountEmail } : {}),
      daemonLastError: safeError,
      nowMs: Date.now(),
    })
    const waiter = pendingEmailConnectWaiters.get(`${input.data.botId}:${input.data.triggerId}:${input.data.requestId}`)
    waiter?.resolve(input.data.ok ? input.data : { ...input.data, error: safeError! })
  } catch {
    context.log.warn("email connect result frame unavailable", { machineId: identity.machineId })
  }
  return true
}

export function waitForEmailApproveSend(
  command: EmailApproveSendCommand,
  dispatch: () => { sent: number; unsupported: number },
) {
  return waitForInMemoryFrame(
    pendingEmailApproveWaiters,
    `${command.botId}:${command.approvalId}:${command.requestId}`,
    dispatch,
  )
}

export async function handleEmailApproveSendResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE) {
    return false
  }
  const input = EmailApproveSendResultFrameSchema.safeParse(parsed)
  if (!input.success) return true
  try {
    const db = createDb(context.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, input.data.botId, identity.userId)
    if (bot?.machineId !== identity.machineId) return true
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, { type: "renew", epoch: identity })
    if (epoch.type === "stale_epoch") return true
    const waiter = pendingEmailApproveWaiters.get(`${input.data.botId}:${input.data.approvalId}:${input.data.requestId}`)
    waiter?.resolve(
      input.data.ok
        ? input.data
        : { ...input.data, error: EMAIL_APPROVE_ERROR_MESSAGES[input.data.code] },
    )
  } catch {
    context.log.warn("email approve send result frame unavailable", { machineId: identity.machineId })
  }
  return true
}
