import {
  SDK_WS_SESSION_PREFIX,
  WS_EVENTS,
  encodeCommunityBrowserEvent,
  qrAuthDeviceCertBundleSchema,
  qrAuthDeviceCertRequestSchema,
  utf8ByteLength,
  type QrAuthDeviceCertBundle,
  type QrAuthDeviceCertRequest,
} from "@alook/shared"
import {
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_PAIR_SESSION_TTL_MS,
  OwnerBotCertMachineFrameSchema,
  OwnerDeviceWsFrameSchema,
  OwnerSecurityInventoryPutSchema,
  verifyOwnerRevocationListSignature,
  verifyOwnerSecurityInventoryProof,
  type OwnerRevocationList,
  type OwnerSecurityInventory,
} from "@alook/shared/owner-auth"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import {
  isWebSocketOpen,
  safeSendWebSocket,
  type ConnectionState,
  type UserConnectionState,
  type WsDurableContext,
} from "./internal"
import {
  AUTH_MACHINE_ID_HEADER,
  MACHINE_BOT_CERT_INGEST_PATH,
  deliverOwnerBotCertCommandToMachine,
} from "./owner-machine-bot-cert"
import { isOwnerBrowserSocket } from "./owner-security-blocks"

const MAX_PENDING_OWNER_DEVICE_REQUESTS = 8
const MAX_OWNER_DEVICE_PAIR_ATTEMPTS = 3
const MAX_OWNER_DEVICE_REQUESTS_PER_MINUTE = 10
const OWNER_DEVICE_RATE_WINDOW_MS = 60_000
const MACHINE_BOT_RENEW_TTL_MS = 30_000
const MAX_OWNER_DEVICE_FRAME_BYTES = 4_096
const OWNER_SECURITY_STATE_KEY = "owner_security_state_v1"
const OWNER_INVENTORY_REPLAY_MAX_NONCES = 256
const OWNER_PAIRING_PENDING_KEY = "owner_pairing_pending_v1"
const OWNER_PAIRING_RATE_KEY = "owner_pairing_rate_v1"
const OWNER_QR_CERT_KEY = "owner_qr_cert_handoff_v1"
const OWNER_QR_CERT_TTL_MS = 180_000
const MAX_OWNER_QR_CERT_ENTRIES = 8

interface QrCertEntry {
  req?: QrAuthDeviceCertRequest
  bundle?: QrAuthDeviceCertBundle
  expiresAt: number
}

interface PersistedPendingReq {
  requestId: string
  userId: string
  requesterSessionId: string | null
  machineId?: string
  expiresAt: number
  stage: "requested" | "challenged"
  attempts?: number
}
interface StoredSecurityState {
  inventory?: OwnerSecurityInventory
  revocationList?: OwnerRevocationList
  rootPubKey?: string
  replayLastIat?: number
  replayNonces?: Record<string, number>
}

const liveRequesterWsByState = new WeakMap<DurableObjectState, Map<string, WebSocket>>()

const errJson = (error: string, code: string, status: number) => Response.json({ error, code }, { status })
const broadcast = (sockets: readonly WebSocket[], payload: unknown): void => {
  const wire = JSON.stringify(payload)
  for (const sock of sockets) safeSendWebSocket(sock, wire)
}

function getLiveRequesterMap(ctx: DurableObjectState): Map<string, WebSocket> {
  let map = liveRequesterWsByState.get(ctx)
  if (!map) {
    map = new Map()
    liveRequesterWsByState.set(ctx, map)
  }
  return map
}

function setSocketPendingFlag(ws: WebSocket, value: boolean): void {
  try {
    const s = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (s?.type === "user" && Boolean(s.hasPendingOwnerPairing) !== value) {
      ws.serializeAttachment({ ...s, hasPendingOwnerPairing: value })
    }
  } catch {
    // Socket may already be closed; attachment update is best-effort.
  }
}

function findUserSockets(
  context: WsDurableContext,
  userId: string,
  predicate: (state: UserConnectionState) => boolean,
): WebSocket[] {
  const out: WebSocket[] = []
  for (const ws of context.ctx.getWebSockets()) {
    if (!isWebSocketOpen(ws)) continue
    const s = ws.deserializeAttachment() as ConnectionState | null | undefined
    if (s?.type === "user" && s.authenticated && s.userId === userId
      && !s.sessionId?.startsWith(SDK_WS_SESSION_PREFIX) && predicate(s)) {
      out.push(ws)
    }
  }
  return out
}

const listOnlineDesktopSockets = (context: WsDurableContext, userId: string): WebSocket[] =>
  findUserSockets(context, userId, (s) =>
    s.clientKind === "desktop" && s.desktopOwnerRole !== "secondary_desktop")

function resolveRequesterSockets(context: WsDurableContext, entry: PersistedPendingReq): WebSocket[] {
  const live = getLiveRequesterMap(context.ctx).get(entry.requestId)
  if (live && isWebSocketOpen(live)) return [live]
  return findUserSockets(
    context,
    entry.userId,
    (s) => s.hasPendingOwnerPairing === true
      && (entry.requesterSessionId ? s.sessionId === entry.requesterSessionId : s.clientKind !== "desktop"),
  )
}

function prunePendingRecord(
  context: WsDurableContext,
  raw: Record<string, PersistedPendingReq> | undefined,
  now: number,
): { pending: Record<string, PersistedPendingReq>; dirty: boolean } {
  const pending: Record<string, PersistedPendingReq> = {}
  let dirty = false
  for (const [id, entry] of Object.entries(raw ?? {})) {
    if (entry && entry.expiresAt > now) {
      pending[id] = entry
    } else {
      dirty = true
      getLiveRequesterMap(context.ctx).delete(id)
    }
  }
  return { pending, dirty }
}

async function savePending(context: WsDurableContext, pending: Record<string, PersistedPendingReq>): Promise<void> {
  if (Object.keys(pending).length === 0) {
    await context.ctx.storage.delete(OWNER_PAIRING_PENDING_KEY)
  } else {
    await context.ctx.storage.put(OWNER_PAIRING_PENDING_KEY, pending)
  }
}

async function enqueuePendingRequest(
  context: WsDurableContext, now: number,
  opts: {
    requestId: string; entry: PersistedPendingReq; trackWs?: WebSocket
    requireOnlineDesktops?: boolean
  },
): Promise<{ ok: true; desktops: WebSocket[] } | { ok: false; status: string }> {
  const batch = await context.ctx.storage.get([OWNER_PAIRING_PENDING_KEY, OWNER_PAIRING_RATE_KEY])
  const { pending, dirty } = prunePendingRecord(
    context, batch.get(OWNER_PAIRING_PENDING_KEY) as Record<string, PersistedPendingReq> | undefined, now,
  )
  const desktops = opts.requireOnlineDesktops ? listOnlineDesktopSockets(context, opts.entry.userId) : []
  const recentHits = ((batch.get(OWNER_PAIRING_RATE_KEY) as number[] | undefined) ?? [])
    .filter((ts) => ts > now - OWNER_DEVICE_RATE_WINDOW_MS)
  const err = (opts.requireOnlineDesktops && desktops.length === 0) ? "desktop_offline"
    : Object.hasOwn(pending, opts.requestId) ? "invalid"
      : (recentHits.length >= MAX_OWNER_DEVICE_REQUESTS_PER_MINUTE
        || Object.keys(pending).length >= MAX_PENDING_OWNER_DEVICE_REQUESTS) ? "rate_limited"
        : null
  if (err) {
    if (dirty) await savePending(context, pending)
    return { ok: false, status: err }
  }
  recentHits.push(now)
  pending[opts.requestId] = opts.entry
  if (opts.trackWs) {
    getLiveRequesterMap(context.ctx).set(opts.requestId, opts.trackWs)
    setSocketPendingFlag(opts.trackWs, true)
  }
  await context.ctx.storage.put({ [OWNER_PAIRING_PENDING_KEY]: pending, [OWNER_PAIRING_RATE_KEY]: recentHits })
  return { ok: true, desktops }
}

async function forwardSubmitToDesktops(
  context: WsDurableContext, userId: string, entry: PersistedPendingReq,
  pending: Record<string, PersistedPendingReq>,
  payload: {
    requestId: string; devicePubKey: string; deviceKeyId: string
    deviceLabel: string; pakeB: string; confirmB: string
  },
): Promise<void> {
  entry.attempts = (entry.attempts ?? 0) + 1
  await savePending(context, pending)
  broadcast(listOnlineDesktopSockets(context, userId), { ...payload, type: "owner_device:submit" })
}

function readSocketSessionId(ws: WebSocket): string | null {
  try {
    const s = ws.deserializeAttachment() as ConnectionState | null | undefined
    return s?.type === "user" ? (s.sessionId ?? null) : null
  } catch {
    return null
  }
}

async function clearPendingEntry(
  context: WsDurableContext,
  pending: Record<string, PersistedPendingReq>,
  requestId: string,
  requesterSockets: readonly WebSocket[],
): Promise<void> {
  const entry = pending[requestId]
  delete pending[requestId]
  const liveMap = getLiveRequesterMap(context.ctx)
  liveMap.delete(requestId)
  if (entry) {
    for (const sock of requesterSockets) {
      const sockSessionId = readSocketSessionId(sock) ?? entry.requesterSessionId
      const stillHas = Object.values(pending).some(
        (p) => liveMap.get(p.requestId) === sock
          || Boolean(sockSessionId && p.requesterSessionId === sockSessionId),
      )
      if (!stillHas) setSocketPendingFlag(sock, false)
    }
  }
  await savePending(context, pending)
}

export async function cleanupPendingOwnerDeviceRequestsForSocket(
  context: WsDurableContext,
  ws: WebSocket,
  userId: string,
  sessionId?: string | null,
): Promise<void> {
  // Zero DO storage reads on normal disconnects; socket attachment survives DO hibernation.
  const state = ws.deserializeAttachment() as ConnectionState | null | undefined
  const liveMap = getLiveRequesterMap(context.ctx)
  let trackedInMem = false
  for (const sock of liveMap.values()) {
    if (sock === ws) {
      trackedInMem = true
      break
    }
  }
  if (!trackedInMem && !(state?.type === "user" && state.hasPendingOwnerPairing === true)) return
  const raw = await context.ctx.storage.get<Record<string, PersistedPendingReq>>(OWNER_PAIRING_PENDING_KEY)
  const { pending, dirty } = prunePendingRecord(context, raw, Date.now())
  const cancelledEntries: PersistedPendingReq[] = []
  for (const [id, entry] of Object.entries(pending)) {
    const matchesLive = liveMap.get(id) === ws
    const matchesSession = Boolean(sessionId && entry.requesterSessionId === sessionId)
    if (entry.userId === userId && (matchesLive || matchesSession)) {
      delete pending[id]
      liveMap.delete(id)
      cancelledEntries.push(entry)
    }
  }
  setSocketPendingFlag(ws, false)
  if (cancelledEntries.length > 0 || dirty) await savePending(context, pending)
  if (cancelledEntries.length === 0) return
  let desktops: WebSocket[] | null = null
  for (const entry of cancelledEntries) {
    if (entry.machineId) {
      await deliverOwnerBotCertCommandToMachine(context, userId, entry.machineId, {
        type: "owner:bot_cert_reject", requestId: entry.requestId, reason: "cancelled",
      })
    } else {
      desktops ??= listOnlineDesktopSockets(context, userId)
      broadcast(desktops, { type: "owner_device:reject", requestId: entry.requestId, reason: "cancelled" })
    }
  }
}

export async function handleOwnerDeviceWsFrame(
  context: WsDurableContext,
  ws: WebSocket,
  state: UserConnectionState,
  parsed: Record<string, unknown>,
  rawMessage: string,
): Promise<boolean> {
  const type = typeof parsed.type === "string" ? parsed.type : ""
  if (!type.startsWith("owner_device:")) return false
  if (state.sessionId?.startsWith(SDK_WS_SESSION_PREFIX)) return true
  const sendStatus = (requestId: string, status: string) =>
    safeSendWebSocket(ws, JSON.stringify({ type: "owner_device:status", requestId, status }))
  const rawReqId = typeof parsed.requestId === "string" ? parsed.requestId : ""
  if (rawMessage.length > MAX_OWNER_DEVICE_FRAME_BYTES || utf8ByteLength(rawMessage) > MAX_OWNER_DEVICE_FRAME_BYTES) {
    if (rawReqId) sendStatus(rawReqId, "invalid")
    return true
  }
  const checked = OwnerDeviceWsFrameSchema.safeParse(parsed)
  if (!checked.success) {
    if (rawReqId) sendStatus(rawReqId, "invalid")
    return true
  }
  const frame = checked.data
  const now = Date.now()
  const liveMap = getLiveRequesterMap(context.ctx)

  if (frame.type === "owner_device:request") {
    const res = await enqueuePendingRequest(context, now, {
      requestId: frame.requestId, trackWs: ws, requireOnlineDesktops: true,
      entry: {
        requestId: frame.requestId, userId: state.userId, requesterSessionId: state.sessionId ?? null,
        expiresAt: now + OWNER_PAIR_SESSION_TTL_MS, stage: "requested",
      },
    })
    if (!res.ok) sendStatus(frame.requestId, res.status)
    else broadcast(res.desktops, frame)
    return true
  }

  const isMainDesktop = state.clientKind === "desktop" && state.desktopOwnerRole !== "secondary_desktop"
  const sendBot = (mid: string, cmd: Parameters<typeof deliverOwnerBotCertCommandToMachine>[3]) =>
    deliverOwnerBotCertCommandToMachine(context, state.userId, mid, cmd)
  if (frame.type === "owner_device:challenge" && isMainDesktop && frame.targetMachineId) {
    const mid = frame.targetMachineId
    const res = await enqueuePendingRequest(context, now, {
      requestId: frame.requestId, trackWs: ws,
      entry: {
        requestId: frame.requestId, userId: state.userId, requesterSessionId: state.sessionId ?? null,
        machineId: mid, expiresAt: now + OWNER_PAIR_SESSION_TTL_MS, stage: "challenged",
      },
    })
    if (!res.ok) {
      sendStatus(frame.requestId, res.status)
      return true
    }
    const delivered = await sendBot(mid, {
      type: "owner:bot_cert_challenge", requestId: frame.requestId, ownerRootPubKey: frame.ownerRootPubKey,
      rootKeyId: frame.rootKeyId, pakeA: frame.pakeA,
      ...(frame.deviceLabel ? { deviceLabel: frame.deviceLabel } : {}),
    })
    if (delivered.sent > 0) {
      sendStatus(frame.requestId, "pending")
      return true
    }
    const latestRaw = await context.ctx.storage.get<Record<string, PersistedPendingReq>>(OWNER_PAIRING_PENDING_KEY)
    const { pending: latest, dirty: latestDirty } = prunePendingRecord(context, latestRaw, Date.now())
    if (Object.hasOwn(latest, frame.requestId)) {
      await clearPendingEntry(context, latest, frame.requestId, [ws])
    } else if (latestDirty) {
      await savePending(context, latest)
    }
    sendStatus(frame.requestId, delivered.unsupported > 0 ? "machine_unsupported" : "machine_offline")
    return true
  }

  const rawPending = await context.ctx.storage.get<Record<string, PersistedPendingReq>>(OWNER_PAIRING_PENDING_KEY)
  const { pending, dirty } = prunePendingRecord(context, rawPending, now)
  const entry = pending[frame.requestId]
  let saved = false
  if (entry && entry.userId === state.userId) {
    const isRequester = !entry.machineId && (
      liveMap.has(frame.requestId)
        ? liveMap.get(frame.requestId) === ws
        : Boolean(
          state.hasPendingOwnerPairing === true
          && state.sessionId
          && entry.requesterSessionId === state.sessionId,
        )
    )
    const requesters = entry.machineId ? [ws] : resolveRequesterSockets(context, entry)

    // Strict state machine: requested -> challenged -> submit (up to 3 attempts) -> settled.
    if (frame.type === "owner_device:challenge" && isMainDesktop && entry.stage === "requested" && !entry.machineId) {
      entry.stage = "challenged"
      entry.expiresAt = now + OWNER_PAIR_SESSION_TTL_MS
      await savePending(context, pending)
      saved = true
      broadcast(requesters, frame)
    } else if (
      frame.type === "owner_device:submit"
      && isRequester
      && entry.stage === "challenged"
      && (entry.attempts ?? 0) < MAX_OWNER_DEVICE_PAIR_ATTEMPTS
    ) {
      await forwardSubmitToDesktops(context, state.userId, entry, pending, frame)
      saved = true
    } else if (frame.type === "owner_device:approve" && isMainDesktop) {
      const machineId = entry.machineId
      await clearPendingEntry(context, pending, frame.requestId, requesters)
      saved = true
      if (machineId) {
        await sendBot(machineId, {
          type: "owner:bot_cert_install", requestId: frame.requestId, cert: frame.cert,
          ...(frame.confirmA ? { confirmA: frame.confirmA } : {}),
        })
      } else broadcast(requesters, frame)
    } else if (frame.type === "owner_device:reject" && (isRequester || isMainDesktop)) {
      const machineId = entry.machineId
      const keepPending = isMainDesktop && !isRequester
        && frame.reason === "wrong_code" && (frame.attemptsLeft ?? 0) > 0
      if (!keepPending) {
        await clearPendingEntry(context, pending, frame.requestId, requesters)
        saved = true
      } else if (dirty) {
        await savePending(context, pending)
        saved = true
      }
      if (machineId && isMainDesktop) {
        await sendBot(machineId, {
          type: "owner:bot_cert_reject", requestId: frame.requestId,
          ...(frame.reason ? { reason: frame.reason } : {}),
          ...(frame.attemptsLeft !== undefined ? { attemptsLeft: frame.attemptsLeft } : {}),
        })
      } else {
        const targets = isRequester ? listOnlineDesktopSockets(context, state.userId) : requesters
        broadcast(targets, isRequester ? { ...frame, reason: frame.reason ?? "cancelled" } : frame)
      }
    }
  }
  if (dirty && !saved) await savePending(context, pending)
  return true
}

export async function handleOwnerSecurityInternalFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
): Promise<Response | null> {
  const doUserId = request.headers.get("x-alook-owner-user-id")?.trim() || ""

  if (url.pathname === MACHINE_BOT_CERT_INGEST_PATH && request.method === "POST") {
    const authMachineId = request.headers.get(AUTH_MACHINE_ID_HEADER)?.trim() || ""
    if (!doUserId || !authMachineId) return errJson("missing authenticated machine identity", "OWNER_SIG_REQUIRED", 403)
    const read = await readBoundedJsonRequest(request, MAX_OWNER_DEVICE_FRAME_BYTES)
    if (!read.ok) return Response.json({ error: "invalid JSON" }, { status: read.reason === "oversized" ? 413 : 400 })
    const checked = OwnerBotCertMachineFrameSchema.safeParse(read.value)
    if (!checked.success) return Response.json({ error: "invalid machine bot cert frame" }, { status: 400 })
    const frame = checked.data
    const now = Date.now()
    if (frame.type === "owner:bot_cert_submit") {
      const raw = await context.ctx.storage.get<Record<string, PersistedPendingReq>>(OWNER_PAIRING_PENDING_KEY)
      const { pending, dirty } = prunePendingRecord(context, raw, now)
      const entry = pending[frame.requestId]
      if (!entry || entry.userId !== doUserId || entry.machineId !== authMachineId
        || entry.stage !== "challenged" || (entry.attempts ?? 0) >= MAX_OWNER_DEVICE_PAIR_ATTEMPTS) {
        if (dirty) await savePending(context, pending)
        return Response.json({ ok: false, status: "invalid" })
      }
      await forwardSubmitToDesktops(context, doUserId, entry, pending, frame)
      return Response.json({ ok: true, status: "forwarded" })
    }
    const res = await enqueuePendingRequest(context, now, {
      requestId: frame.requestId, requireOnlineDesktops: true,
      entry: {
        requestId: frame.requestId, userId: doUserId, requesterSessionId: null,
        machineId: authMachineId, expiresAt: now + MACHINE_BOT_RENEW_TTL_MS, stage: "requested",
      },
    })
    if (!res.ok) return Response.json({ ok: false, status: res.status })
    const c = frame.currentCert
    broadcast(res.desktops, {
      type: "owner_device:request", requestId: frame.requestId, kind: "renew",
      devicePubKey: c.devicePubKey, deviceKeyId: c.deviceKeyId, deviceLabel: c.deviceLabel,
      currentCert: c, renewPopSig: frame.renewPopSig, iat: frame.iat, nonce: frame.nonce,
    })
    return Response.json({ ok: true, status: "forwarded" })
  }

  if (url.pathname === "/internal/owner-security/inventory" && request.method === "GET") {
    const state = await context.ctx.storage.get<StoredSecurityState>(OWNER_SECURITY_STATE_KEY)
    return Response.json({
      inventory: state?.inventory ?? { revocationRev: state?.revocationList?.rev ?? 0, trustedDevices: [] },
      revocationList: state?.revocationList ?? null,
    })
  }
  if (url.pathname === "/internal/owner-security/inventory" && request.method === "PUT") {
    const read = await readBoundedJsonRequest(request, 64 * 1024)
    if (!read.ok) {
      return Response.json({ error: "invalid JSON" }, { status: read.reason === "oversized" ? 413 : 400 })
    }
    const parsed = OwnerSecurityInventoryPutSchema.safeParse(read.value)
    if (!parsed.success) return Response.json({ error: "invalid owner security inventory" }, { status: 400 })
    const { revocationList: proofList, ownerAuth: env, replaceRoot, ...invData } = parsed.data

    const stored = await context.ctx.storage.get<StoredSecurityState>(OWNER_SECURITY_STATE_KEY)
    const storedRev = stored?.revocationList
    const storedInv = stored?.inventory
    const pinnedRootPub = stored?.rootPubKey || storedInv?.rootPubKey || ""
    const pinnedRootKeyId = storedRev?.issuerKeyId || storedInv?.rootKeyId || ""
    const reqPub = invData.rootPubKey ?? ""
    const reqKeyId = invData.rootKeyId ?? ""
    const isRootTakeover = replaceRoot === true && Boolean(pinnedRootPub && reqPub && reqPub !== pinnedRootPub)

    if (!isRootTakeover && pinnedRootPub && ((reqPub && reqPub !== pinnedRootPub)
      || (reqKeyId && pinnedRootKeyId && reqKeyId !== pinnedRootKeyId))) {
      return errJson("root key does not match pinned owner root", "OWNER_UNTRUSTED_SIGNER", 403)
    }
    const expectedRootPub = isRootTakeover ? reqPub : (pinnedRootPub || reqPub || (env?.pubKey ?? ""))
    if (!expectedRootPub || !env) {
      return errJson("root-signed owner:inventory proof required", "OWNER_ROOT_REQUIRED", 403)
    }
    const now = Date.now()
    const expectedOwner = doUserId || env.ownerUserId
    const validAuth = (!reqKeyId || reqKeyId === env.keyId) && (await verifyOwnerSecurityInventoryProof({
      inventory: invData,
      ownerAuth: env,
      expectedRootPubKey: expectedRootPub,
      expectedOwnerUserId: expectedOwner,
      nowMs: now,
    }))
    if (!validAuth) return errJson("invalid root-signed owner:inventory proof", "OWNER_ROOT_REQUIRED", 403)
    if (isRootTakeover && !proofList) {
      return errJson("root-signed revocationList required for root replacement", "OWNER_SIG_REQUIRED", 400)
    }
    const prunedNonces: Record<string, number> = {}
    if (!isRootTakeover) {
      for (const [nonce, expiresAt] of Object.entries(stored?.replayNonces ?? {})) {
        if (expiresAt >= now) prunedNonces[nonce] = expiresAt
      }
      if (env.iat < (stored?.replayLastIat ?? 0) || Object.hasOwn(prunedNonces, env.nonce)) {
        return errJson("replayed or stale owner:inventory proof", "OWNER_SIG_REPLAYED", 409)
      }
    }
    if (proofList) {
      if (!(await verifyOwnerRevocationListSignature(proofList, expectedRootPub, expectedOwner))) {
        return errJson("invalid root-signed revocationList proof", "OWNER_SIG_INVALID", 403)
      }
      if (!isRootTakeover && storedRev && proofList.rev < storedRev.rev) {
        return errJson("revocation revision must not decrease", "OWNER_REVOCATION_STALE", 409)
      }
    }

    prunedNonces[env.nonce] = (env.exp ?? now) + OWNER_AUTH_CLOCK_SKEW_MS
    const nonceKeys = Object.keys(prunedNonces)
    if (nonceKeys.length > OWNER_INVENTORY_REPLAY_MAX_NONCES) {
      nonceKeys.sort((a, b) => (prunedNonces[a] ?? 0) - (prunedNonces[b] ?? 0))
      for (const drop of nonceKeys.slice(0, nonceKeys.length - OWNER_INVENTORY_REPLAY_MAX_NONCES)) {
        delete prunedNonces[drop]
      }
    }

    const storedRevNum = isRootTakeover ? 0 : (storedRev?.rev ?? 0)
    const shouldPersistRev = Boolean(
      proofList && (
        isRootTakeover || !storedRev || proofList.rev > storedRevNum
        || (proofList.rev === storedRevNum && proofList.issuedAt >= storedRev.issuedAt
          && proofList.expiresAt >= storedRev.expiresAt
          && (proofList.issuedAt > storedRev.issuedAt || proofList.expiresAt > storedRev.expiresAt))
      ),
    )
    const nextRevList = shouldPersistRev && proofList ? proofList : (isRootTakeover ? undefined : storedRev)
    const nextPublic: OwnerSecurityInventory = {
      ...invData,
      rootPubKey: expectedRootPub,
      rootKeyId: isRootTakeover ? env.keyId : (pinnedRootKeyId || env.keyId),
      revocationRev: isRootTakeover ? (proofList?.rev ?? 0) : Math.max(storedRevNum, proofList?.rev ?? 0),
      updatedAt: now,
      ownerAuth: env,
    }
    const nextState: StoredSecurityState = {
      inventory: nextPublic,
      ...(nextRevList ? { revocationList: nextRevList } : {}),
      rootPubKey: expectedRootPub,
      replayLastIat: env.iat,
      replayNonces: prunedNonces,
    }
    await context.ctx.storage.put(OWNER_SECURITY_STATE_KEY, nextState)
    const securityChanged = encodeCommunityBrowserEvent({
      type: WS_EVENTS.OWNER_SECURITY_CHANGED,
      rootKeyId: nextPublic.rootKeyId ?? null,
      protectionEnabled: Boolean(nextPublic.rootKeyId),
      updatedAt: now,
    })
    if (securityChanged.ok) {
      for (const ws of context.ctx.getWebSockets()) {
        if (isOwnerBrowserSocket(ws, expectedOwner)) safeSendWebSocket(ws, securityChanged.body)
      }
    }
    return Response.json({
      inventory: nextPublic,
      revocationList: nextRevList ?? null,
      revocationAdvanced: shouldPersistRev,
    })
  }
  if (url.pathname === "/internal/owner-security/revocations" && request.method === "GET") {
    const state = await context.ctx.storage.get<StoredSecurityState>(OWNER_SECURITY_STATE_KEY)
    return Response.json({ revocationList: state?.revocationList ?? null })
  }
  if (url.pathname === "/internal/owner-security/qr-cert" && request.method === "POST") {
    return handleQrCertHandoffFetch(context, request)
  }
  return null
}

async function handleQrCertHandoffFetch(context: WsDurableContext, request: Request): Promise<Response> {
  const read = await readBoundedJsonRequest(request, 16 * 1024)
  if (!read.ok || !read.value || typeof read.value !== "object") {
    return Response.json({ ok: false, errorCode: "invalid_json" }, { status: 400 })
  }
  const body = read.value as Record<string, unknown>
  const op = typeof body.op === "string" ? body.op : ""
  const sessionId = typeof body.sessionId === "string" && /^[A-Za-z0-9_-]{22,64}$/.test(body.sessionId)
    ? body.sessionId
    : null
  if (!sessionId) return Response.json({ ok: false, errorCode: "invalid_params" }, { status: 400 })

  const now = Date.now()
  const rawMap = (await context.ctx.storage.get<Record<string, QrCertEntry>>(OWNER_QR_CERT_KEY)) ?? {}
  const entries: Record<string, QrCertEntry> = {}
  let pruned = false
  for (const [k, v] of Object.entries(rawMap)) {
    if (v && v.expiresAt > now) entries[k] = v
    else pruned = true
  }
  const key = sessionId
  const save = async () => {
    const keys = Object.keys(entries)
    if (keys.length === 0) {
      await context.ctx.storage.delete(OWNER_QR_CERT_KEY)
      return
    }
    if (keys.length > MAX_OWNER_QR_CERT_ENTRIES) {
      keys.sort((a, b) => (entries[a]?.expiresAt ?? 0) - (entries[b]?.expiresAt ?? 0))
      for (const drop of keys.slice(0, keys.length - MAX_OWNER_QR_CERT_ENTRIES)) delete entries[drop]
    }
    await context.ctx.storage.put(OWNER_QR_CERT_KEY, entries)
  }

  if (op === "put_req") {
    const parsed = qrAuthDeviceCertRequestSchema.safeParse(body.req)
    if (!parsed.success) return Response.json({ ok: false, errorCode: "invalid_req" }, { status: 400 })
    entries[key] = { req: parsed.data, expiresAt: now + OWNER_QR_CERT_TTL_MS }
    await save()
    return Response.json({ ok: true })
  }
  if (op === "get_req") {
    if (pruned) await save()
    return Response.json({ req: entries[key]?.req ?? null })
  }
  if (op === "put_bundle") {
    const parsed = qrAuthDeviceCertBundleSchema.safeParse(body.bundle)
    if (!parsed.success) return Response.json({ ok: false, errorCode: "invalid_bundle" }, { status: 200 })
    const sec = await context.ctx.storage.get<StoredSecurityState>(OWNER_SECURITY_STATE_KEY)
    const pinnedRoot = sec?.rootPubKey || sec?.inventory?.rootPubKey || ""
    if (pinnedRoot && parsed.data.ownerRootPubKey !== pinnedRoot) {
      return Response.json({ ok: false, errorCode: "cert_root_mismatch" }, { status: 200 })
    }
    const req = entries[key]?.req
    if (!req || req.devicePubKey !== parsed.data.cert.devicePubKey) {
      return Response.json({ ok: false, errorCode: "cert_pubkey_mismatch" }, { status: 200 })
    }
    entries[key] = { bundle: parsed.data, expiresAt: now + OWNER_QR_CERT_TTL_MS }
    await save()
    return Response.json({ ok: true })
  }
  if (op === "consume_bundle") {
    const bundle = entries[key]?.bundle ?? null
    if (key in entries) {
      delete entries[key]
      await save()
    } else if (pruned) {
      await save()
    }
    return Response.json({ bundle })
  }
  if (op === "clear") {
    if (key in entries || pruned) {
      delete entries[key]
      await save()
    }
    return Response.json({ ok: true })
  }
  return Response.json({ ok: false, errorCode: "unsupported_op" }, { status: 400 })
}
