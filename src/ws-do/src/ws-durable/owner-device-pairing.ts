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
import { isOwnerBrowserSocket } from "./owner-security-blocks"

const MAX_PENDING_OWNER_DEVICE_REQUESTS = 8
const MAX_OWNER_DEVICE_PAIR_ATTEMPTS = 3
const MAX_OWNER_DEVICE_REQUESTS_PER_MINUTE = 10
const OWNER_DEVICE_RATE_WINDOW_MS = 60_000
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
      const stillHas = Object.values(pending).some(
        (p) => liveMap.get(p.requestId) === sock
          || Boolean(entry.requesterSessionId && p.requesterSessionId === entry.requesterSessionId),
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
  const cancelledIds: string[] = []
  for (const [id, entry] of Object.entries(pending)) {
    const matchesLive = liveMap.get(id) === ws
    const matchesSession = Boolean(sessionId && entry.requesterSessionId === sessionId)
    if (entry.userId === userId && (matchesLive || matchesSession)) {
      delete pending[id]
      liveMap.delete(id)
      cancelledIds.push(id)
    }
  }
  setSocketPendingFlag(ws, false)
  if (cancelledIds.length > 0 || dirty) await savePending(context, pending)
  if (cancelledIds.length === 0) return
  const desktops = listOnlineDesktopSockets(context, userId)
  for (const requestId of cancelledIds) {
    broadcast(desktops, { type: "owner_device:reject", requestId, reason: "cancelled" })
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
    const batch = await context.ctx.storage.get([OWNER_PAIRING_PENDING_KEY, OWNER_PAIRING_RATE_KEY])
    const rawPending = batch.get(OWNER_PAIRING_PENDING_KEY) as Record<string, PersistedPendingReq> | undefined
    const rawHits = (batch.get(OWNER_PAIRING_RATE_KEY) as number[] | undefined) ?? []
    const { pending, dirty } = prunePendingRecord(context, rawPending, now)
    const desktops = listOnlineDesktopSockets(context, state.userId)
    const recentHits = rawHits.filter((ts) => ts > now - OWNER_DEVICE_RATE_WINDOW_MS)
    const rejectStatus = desktops.length === 0
      ? "desktop_offline"
      : Object.hasOwn(pending, frame.requestId)
        ? "invalid"
        : (recentHits.length >= MAX_OWNER_DEVICE_REQUESTS_PER_MINUTE
          || Object.keys(pending).length >= MAX_PENDING_OWNER_DEVICE_REQUESTS)
          ? "rate_limited"
          : null
    if (rejectStatus) {
      if (dirty) await savePending(context, pending)
      sendStatus(frame.requestId, rejectStatus)
      return true
    }
    recentHits.push(now)
    pending[frame.requestId] = {
      requestId: frame.requestId,
      userId: state.userId,
      requesterSessionId: state.sessionId ?? null,
      expiresAt: now + OWNER_PAIR_SESSION_TTL_MS,
      stage: "requested",
    }
    liveMap.set(frame.requestId, ws)
    setSocketPendingFlag(ws, true)
    await context.ctx.storage.put({
      [OWNER_PAIRING_PENDING_KEY]: pending,
      [OWNER_PAIRING_RATE_KEY]: recentHits,
    })
    broadcast(desktops, frame)
    return true
  }

  const rawPending = await context.ctx.storage.get<Record<string, PersistedPendingReq>>(OWNER_PAIRING_PENDING_KEY)
  const { pending, dirty } = prunePendingRecord(context, rawPending, now)
  const entry = pending[frame.requestId]
  let saved = false
  if (entry && entry.userId === state.userId) {
    const isRequester = liveMap.has(frame.requestId)
      ? liveMap.get(frame.requestId) === ws
      : Boolean(
        state.hasPendingOwnerPairing === true
        && state.sessionId
        && entry.requesterSessionId === state.sessionId,
      )
    const requesters = resolveRequesterSockets(context, entry)

    // Strict state machine: requested -> challenged -> submit (up to 3 attempts) -> settled.
    if (frame.type === "owner_device:challenge" && state.clientKind === "desktop" && entry.stage === "requested") {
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
      entry.attempts = (entry.attempts ?? 0) + 1
      await savePending(context, pending)
      saved = true
      broadcast(listOnlineDesktopSockets(context, state.userId), frame)
    } else if (frame.type === "owner_device:approve" && state.clientKind === "desktop") {
      broadcast(requesters, frame)
      await clearPendingEntry(context, pending, frame.requestId, requesters)
      saved = true
    } else if (frame.type === "owner_device:reject" && (isRequester || state.clientKind === "desktop")) {
      const targets = isRequester ? listOnlineDesktopSockets(context, state.userId) : requesters
      broadcast(targets, isRequester ? { ...frame, reason: frame.reason ?? "cancelled" } : frame)
      if (!(!isRequester && frame.reason === "wrong_code" && (frame.attemptsLeft ?? 0) > 0)) {
        await clearPendingEntry(context, pending, frame.requestId, requesters)
        saved = true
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
