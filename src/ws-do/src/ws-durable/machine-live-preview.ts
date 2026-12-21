import {
  LIVE_PREVIEW_MAX_CONCURRENT_REQUESTS, LIVE_PREVIEW_MAX_DO_INFLIGHT_BYTES,
  LIVE_PREVIEW_MAX_REQ_BYTES, LIVE_PREVIEW_MAX_RES_BYTES, LIVE_PREVIEW_MAX_TTL_MS, LIVE_PREVIEW_REQ_TIMEOUT_MS,
  LIVE_PREVIEW_WS_CHUNK_B64_CHARS, LivePreviewCloseFrameSchema, LivePreviewHttpReqFrameSchema,
  LivePreviewHttpResChunkFrameSchema, LivePreviewHttpResFrameSchema, LivePreviewRegisterFrameSchema,
  isLivePreviewId, validateLivePreviewTarget,
} from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const STORAGE_KEY = "live-preview-state"
const DO_NAME_RE = /^[a-f0-9]{16,64}$/
const CLOSED_ID_TTL_MS = 24 * 60 * 60_000
const MAX_DO_PREVIEWS = 64
const MAX_INFLIGHT_REGISTERS = 8
const PROXY_BODY_LIMIT = Math.ceil((LIVE_PREVIEW_MAX_REQ_BYTES * 4) / 3) + 32 * 1024
const NO_STORE = { "cache-control": "no-store" }

interface ActiveLivePreview { ownerUserId: string; port: number; title: string; expiresAt: number }
interface PersistedState { previews: Record<string, ActiveLivePreview>; closedIds: Record<string, number>; jtis: Record<string, number> }
interface PendingPreviewHttp {
  previewId: string; port: number; resolve: (res: Response) => void; controller?: ReadableStreamDefaultController<Uint8Array>
  cancelRemote: () => void; nextSeq: number; receivedBytes: number; settled: boolean; timer: ReturnType<typeof setTimeout>
}
export interface LivePreviewMachineState {
  hydrated: boolean; hydratePromise?: Promise<void>; previews: Map<string, ActiveLivePreview>
  closedIds: Map<string, number>; jtis: Map<string, number>; pending: Map<string, PendingPreviewHttp>
  inFlightBytes: number; offlineEpoch: number; inFlightRegisters: number
}
export interface LivePreviewForwardResult { sent: number; unsupported: number; failed?: number; partial?: boolean }

const jsonRes = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE })
const decodeBase64 = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"))
const overBudget = (s: LivePreviewMachineState, e: PendingPreviewHttp, len: number) =>
  e.receivedBytes + len > LIVE_PREVIEW_MAX_RES_BYTES || s.inFlightBytes + len > LIVE_PREVIEW_MAX_DO_INFLIGHT_BYTES

export function createLivePreviewMachineState(): LivePreviewMachineState {
  return { hydrated: false, previews: new Map(), closedIds: new Map(), jtis: new Map(), pending: new Map(), inFlightBytes: 0, offlineEpoch: 0, inFlightRegisters: 0 }
}

function pruneClosedIds(state: LivePreviewMachineState, now: number): boolean {
  let changed = false
  for (const [id, exp] of state.closedIds) {
    if (exp <= now) {
      state.closedIds.delete(id)
      changed = true
    }
  }
  return changed
}
function recordClosedId(state: LivePreviewMachineState, previewId: string, now: number): void {
  pruneClosedIds(state, now)
  state.closedIds.set(previewId, now + CLOSED_ID_TTL_MS)
  if (state.closedIds.size > 64) state.closedIds.delete(state.closedIds.keys().next().value!)
}
async function hydrate(context: WsDurableContext): Promise<LivePreviewMachineState | null> {
  const state = context.livePreviewState
  if (!state || state.hydrated) return state ?? null
  if (!state.hydratePromise) {
    state.hydratePromise = (async () => {
      const stored = await context.ctx?.storage?.get<PersistedState>(STORAGE_KEY)
      if (stored && typeof stored === "object") {
        const now = Date.now()
        for (const [id, exp] of Object.entries(stored.closedIds ?? {})) { if (typeof exp === "number" && exp > now) state.closedIds.set(id, exp) }
        for (const [id, item] of Object.entries(stored.previews ?? {})) {
          if (item && typeof item.expiresAt === "number" && item.expiresAt > now) state.previews.set(id, item)
          else recordClosedId(state, id, now)
        }
        for (const [jti, exp] of Object.entries(stored.jtis ?? {})) { if (typeof exp === "number" && exp > now) state.jtis.set(jti, exp) }
        if (state.previews.size === 0 && state.closedIds.size === 0 && state.jtis.size === 0) await context.ctx?.storage?.delete(STORAGE_KEY)
      }
      state.hydrated = true
    })().finally(() => { state.hydratePromise = undefined })
  }
  await state.hydratePromise
  return state
}
async function persist(context: WsDurableContext, state: LivePreviewMachineState): Promise<void> {
  const storage = context.ctx?.storage
  if (!storage) return
  const now = Date.now()
  pruneClosedIds(state, now)
  for (const [jti, exp] of state.jtis) { if (exp <= now) state.jtis.delete(jti) }
  if (state.previews.size === 0 && state.closedIds.size === 0 && state.jtis.size === 0) {
    await storage.delete(STORAGE_KEY)
    return
  }
  await storage.put<PersistedState>(STORAGE_KEY, { previews: Object.fromEntries(state.previews), closedIds: Object.fromEntries(state.closedIds), jtis: Object.fromEntries(state.jtis) })
}
function cleanupPending(state: LivePreviewMachineState, reqId: string, entry: PendingPreviewHttp): void {
  clearTimeout(entry.timer)
  if (state.pending.get(reqId) !== entry) return
  state.pending.delete(reqId)
  state.inFlightBytes = Math.max(0, state.inFlightBytes - entry.receivedBytes)
}
function failPending(state: LivePreviewMachineState, reqId: string, entry: PendingPreviewHttp, status: number, error: string, cancel = false): void {
  cleanupPending(state, reqId, entry)
  if (cancel) entry.cancelRemote()
  if (!entry.settled) {
    entry.settled = true
    entry.resolve(jsonRes({ error }, status))
    return
  }
  try { entry.controller?.error(new Error(error)) } catch {}
}
function closePreview(state: LivePreviewMachineState, previewId: string, reason: string, now = Date.now()): boolean {
  const existed = state.previews.delete(previewId)
  if (existed) recordClosedId(state, previewId, now)
  for (const [reqId, entry] of state.pending) { if (entry.previewId === previewId) failPending(state, reqId, entry, 410, reason) }
  return existed
}
export async function clearLivePreviewsOnMachineOffline(context: WsDurableContext): Promise<void> {
  const state = await hydrate(context)
  if (!state) return
  state.offlineEpoch += 1
  const now = Date.now()
  const had = state.previews.size > 0
  for (const id of state.previews.keys()) recordClosedId(state, id, now)
  state.previews.clear()
  for (const [reqId, entry] of state.pending) failPending(state, reqId, entry, 410, "Live Preview disconnected")
  if (had) await persist(context, state)
}

export async function handleLivePreviewUplinkFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  ws?: WebSocket,
): Promise<void> {
  if (!parsed || typeof parsed !== "object") return
  const state = await hydrate(context)
  if (!state) return
  const type = (parsed as { type?: unknown }).type

  if (type === "live_preview:register") {
    const reply = (payload: { previewId: string; ok: boolean; status?: number; code?: string; error?: string }) => {
      try { ws?.send(JSON.stringify({ type: "live_preview:register_result", ...payload })) } catch {}
    }
    const frame = LivePreviewRegisterFrameSchema.safeParse(parsed)
    if (!frame.success) return
    const target = validateLivePreviewTarget({ port: frame.data.port })
    if (!target.ok) return reply({ previewId: frame.data.previewId, ok: false, status: target.code === "BLOCKED_PORT" ? 403 : 400, code: target.code, error: target.error })
    if (state.inFlightRegisters >= MAX_INFLIGHT_REGISTERS) {
      return reply({ previewId: frame.data.previewId, ok: false, status: 429, code: "TOO_MANY_REGISTERS", error: "Too many concurrent Live Preview registrations" })
    }
    const findSamePortId = () => [...state.previews].find(([id, item]) => item.port === target.port && id !== frame.data.previewId)?.[0]
    const pruneExpired = (nowMs: number) => { for (const [id, item] of state.previews) if (item.expiresAt <= nowMs) closePreview(state, id, "Live Preview expired", nowMs) }
    const now = Date.now()
    const epoch = state.offlineEpoch
    pruneExpired(now)
    const expiresAt = Math.min(frame.data.expiresAt, now + LIVE_PREVIEW_MAX_TTL_MS)
    if (expiresAt <= now) return reply({ previewId: frame.data.previewId, ok: false, status: 400, code: "INVALID_TTL", error: "Live Preview expired" })
    let samePortId = findSamePortId()
    const overStorageCap = () => !state.previews.has(frame.data.previewId) && !samePortId && state.previews.size >= MAX_DO_PREVIEWS
    if (!state.previews.has(frame.data.previewId) && !samePortId) {
      if (overStorageCap()) return reply({ previewId: frame.data.previewId, ok: false, status: 429, code: "LIVE_PREVIEW_STORAGE_LIMIT", error: "Maximum per-machine Live Preview storage capacity reached" })
      if (!context.env?.DB) return reply({ previewId: frame.data.previewId, ok: false, status: 503, code: "PAGE_LIMIT_UNAVAILABLE", error: "Page limit unavailable" })
      let capacity: { ownedCount: number; limit: number }
      state.inFlightRegisters += 1
      try {
        capacity = await queries.productPlan.getPageCapacitySummary(createDb(context.env.DB), identity.userId)
      } catch {
        return reply({ previewId: frame.data.previewId, ok: false, status: 503, code: "PAGE_LIMIT_UNAVAILABLE", error: "Page limit unavailable" })
      } finally { state.inFlightRegisters -= 1 }
      if (state.offlineEpoch !== epoch || (ws && typeof ws.readyState === "number" && ws.readyState !== 1)) return
      pruneExpired(Date.now())
      samePortId = findSamePortId()
      if (overStorageCap()) return reply({ previewId: frame.data.previewId, ok: false, status: 429, code: "LIVE_PREVIEW_STORAGE_LIMIT", error: "Maximum per-machine Live Preview storage capacity reached" })
      if (!state.previews.has(frame.data.previewId) && !samePortId) {
        const used = capacity.ownedCount + state.previews.size
        if (used >= capacity.limit) return reply({ previewId: frame.data.previewId, ok: false, status: 409, code: "PAGE_LIMIT_REACHED", error: `Page limit reached (${used}/${capacity.limit}). Close an active Live Preview or delete an existing Page first.` })
      }
    }
    const prevEntry = state.previews.get(frame.data.previewId)
    const prevClosed = state.closedIds.get(frame.data.previewId)
    const replacedEntry = samePortId ? state.previews.get(samePortId) : undefined
    if (samePortId) closePreview(state, samePortId, "Live Preview replaced", Date.now())
    state.closedIds.delete(frame.data.previewId)
    state.previews.set(frame.data.previewId, { ownerUserId: identity.userId, port: target.port, title: frame.data.title, expiresAt })
    try {
      await persist(context, state)
    } catch {
      if (prevEntry) state.previews.set(frame.data.previewId, prevEntry)
      else state.previews.delete(frame.data.previewId)
      if (prevClosed !== undefined) state.closedIds.set(frame.data.previewId, prevClosed)
      if (samePortId && replacedEntry) state.closedIds.delete(samePortId)
      if (samePortId && replacedEntry) state.previews.set(samePortId, replacedEntry)
      return reply({ previewId: frame.data.previewId, ok: false, status: 503, code: "LIVE_PREVIEW_STORAGE_UNAVAILABLE", error: "Failed to persist Live Preview state" })
    }
    reply({ previewId: frame.data.previewId, ok: true })
    return
  }
  if (type === "live_preview:close") {
    const frame = LivePreviewCloseFrameSchema.safeParse(parsed)
    if (frame.success && closePreview(state, frame.data.previewId, "Live Preview closed")) await persist(context, state)
    return
  }
  if (type === "live_preview:http_res") {
    const rawId = typeof (parsed as { requestId?: unknown }).requestId === "string" ? (parsed as { requestId: string }).requestId : null
    const frame = LivePreviewHttpResFrameSchema.safeParse(parsed)
    if (!frame.success) {
      const entry = rawId ? state.pending.get(rawId) : undefined
      if (rawId && entry && !entry.settled) failPending(state, rawId, entry, 502, "Malformed upstream response", true)
      return
    }
    const entry = state.pending.get(frame.data.requestId)
    if (!entry || entry.settled) return
    const chunk = frame.data.bodyBase64 ? decodeBase64(frame.data.bodyBase64) : new Uint8Array(0)
    if (overBudget(state, entry, chunk.byteLength)) return failPending(state, frame.data.requestId, entry, 502, "Upstream response exceeds size limit", !frame.data.done)
    const nullBody = frame.data.status === 204 || frame.data.status === 205 || frame.data.status === 304
    let response: Response
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
    try {
      const headers = new Headers(frame.data.headers)
      headers.set("x-alook-lp-port", String(entry.port))
      if (frame.data.done || nullBody) {
        response = new Response(nullBody ? null : chunk, { status: frame.data.status, headers })
      } else {
        response = new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller
            if (chunk.byteLength > 0) controller.enqueue(chunk)
          },
          cancel() {
            cleanupPending(state, frame.data.requestId, entry)
            entry.cancelRemote()
          },
        }), { status: frame.data.status, headers })
      }
    } catch {
      return failPending(state, frame.data.requestId, entry, 502, "Invalid upstream response headers or status", !frame.data.done)
    }
    entry.receivedBytes = chunk.byteLength
    state.inFlightBytes += chunk.byteLength
    entry.settled = true
    if (frame.data.done || nullBody) {
      cleanupPending(state, frame.data.requestId, entry)
      if (!frame.data.done) entry.cancelRemote()
    } else {
      entry.controller = streamController
    }
    entry.resolve(response)
    return
  }
  if (type === "live_preview:http_res_chunk") {
    const rawId = typeof (parsed as { requestId?: unknown }).requestId === "string" ? (parsed as { requestId: string }).requestId : null
    const frame = LivePreviewHttpResChunkFrameSchema.safeParse(parsed)
    if (!frame.success) {
      const entry = rawId ? state.pending.get(rawId) : undefined
      if (rawId && entry) failPending(state, rawId, entry, 502, "Malformed upstream chunk", true)
      return
    }
    const entry = state.pending.get(frame.data.requestId)
    if (!entry?.controller) return
    if (frame.data.seq !== entry.nextSeq) return failPending(state, frame.data.requestId, entry, 502, "Out-of-order upstream chunk", true)
    if (frame.data.error) return failPending(state, frame.data.requestId, entry, 502, frame.data.error)
    entry.nextSeq += 1
    const chunk = decodeBase64(frame.data.bodyBase64)
    if (overBudget(state, entry, chunk.byteLength)) return failPending(state, frame.data.requestId, entry, 502, "Upstream response exceeds size limit", !frame.data.done)
    entry.receivedBytes += chunk.byteLength
    state.inFlightBytes += chunk.byteLength
    if (chunk.byteLength > 0) entry.controller.enqueue(chunk)
    if (frame.data.done) {
      cleanupPending(state, frame.data.requestId, entry)
      entry.controller.close()
    }
  }
}

export async function handleMachineLivePreviewFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
  forward: (frames: string | readonly string[]) => LivePreviewForwardResult,
): Promise<Response | null> {
  if (request.method !== "POST") return null
  const match = /^\/live-preview\/([^/]+)\/(exchange|proxy)$/.exec(url.pathname)
  if (!match) return null
  const [, previewId, action] = match
  if (!isLivePreviewId(previewId)) return jsonRes({ error: "Invalid previewId" }, 400)
  const state = await hydrate(context)
  if (!state) return jsonRes({ error: "Live Preview unavailable" }, 503)

  const now = Date.now()
  const prunedClosed = pruneClosedIds(state, now)
  const preview = state.previews.get(previewId)
  if (!preview) {
    const gone = state.closedIds.has(previewId)
    if (prunedClosed) await persist(context, state)
    return jsonRes({ error: gone ? "Live Preview closed or disconnected" : "Live Preview not found" }, gone ? 410 : 404)
  }
  if (preview.expiresAt <= now) {
    closePreview(state, previewId, "Live Preview expired", now)
    await persist(context, state)
    return jsonRes({ error: "Live Preview expired" }, 410)
  }
  const ownerUserId = request.headers.get("x-alook-owner-id")?.trim() || null
  if (!ownerUserId || preview.ownerUserId !== ownerUserId) return jsonRes({ error: "Forbidden" }, 403)

  if (action === "exchange") {
    const parsed = await readBoundedJsonRequest(request, 2048)
    const raw = parsed.ok && parsed.value && typeof parsed.value === "object" ? parsed.value as Record<string, unknown> : null
    const jti = typeof raw?.jti === "string" && raw.jti.length >= 8 && raw.jti.length <= 128 ? raw.jti : null
    const exp = typeof raw?.exp === "number" && Number.isFinite(raw.exp) ? raw.exp : 0
    const now = Date.now()
    if (!jti || exp <= now) return jsonRes({ error: "Invalid or expired ticket" }, 403)
    for (const [k, v] of state.jtis) {
      if (v <= now) state.jtis.delete(k)
    }
    if (state.jtis.has(jti)) return jsonRes({ error: "Live Preview ticket already used" }, 403)
    if (state.jtis.size >= 256) state.jtis.delete(state.jtis.keys().next().value!)
    state.jtis.set(jti, exp)
    await persist(context, state)
    return jsonRes({ previewId, ownerUserId: preview.ownerUserId, title: preview.title, expiresAt: preview.expiresAt })
  }

  if (state.pending.size >= LIVE_PREVIEW_MAX_CONCURRENT_REQUESTS) return jsonRes({ error: "Too many concurrent Live Preview requests" }, 429)
  if (state.inFlightBytes >= LIVE_PREVIEW_MAX_DO_INFLIGHT_BYTES) return jsonRes({ error: "Live Preview relay busy" }, 503)
  const parsedBody = await readBoundedJsonRequest(request, PROXY_BODY_LIMIT)
  if (!parsedBody.ok || !parsedBody.value || typeof parsedBody.value !== "object" || Array.isArray(parsedBody.value)) {
    return jsonRes({ error: "Invalid proxy payload" }, !parsedBody.ok && parsedBody.reason === "oversized" ? 413 : 400)
  }
  const raw = parsedBody.value as Record<string, unknown>
  const bodyBase64 = typeof raw.bodyBase64 === "string" ? raw.bodyBase64 : undefined
  if (bodyBase64 && Buffer.byteLength(bodyBase64, "base64") > LIVE_PREVIEW_MAX_REQ_BYTES) return jsonRes({ error: "Request body exceeds 2 MiB limit" }, 413)
  const requestId = `lpr_${crypto.randomUUID().replace(/-/g, "")}`
  const hasMore = Boolean(bodyBase64 && bodyBase64.length > LIVE_PREVIEW_WS_CHUNK_B64_CHARS)
  const reqFrame = LivePreviewHttpReqFrameSchema.safeParse({
    type: "live_preview:http_req", requestId, previewId,
    method: typeof raw.method === "string" ? raw.method.toUpperCase() : "GET",
    path: typeof raw.path === "string" ? raw.path : "/",
    headers: Array.isArray(raw.headers) ? raw.headers : [],
    ...(bodyBase64 ? { bodyBase64: bodyBase64.slice(0, LIVE_PREVIEW_WS_CHUNK_B64_CHARS) } : {}),
    done: !hasMore,
  })
  if (!reqFrame.success) return jsonRes({ error: "Invalid Live Preview request" }, 400)

  const frames: string[] = [JSON.stringify(reqFrame.data)]
  for (let off = LIVE_PREVIEW_WS_CHUNK_B64_CHARS, seq = 1; hasMore && bodyBase64 && off < bodyBase64.length; off += LIVE_PREVIEW_WS_CHUNK_B64_CHARS, seq += 1) {
    const end = off + LIVE_PREVIEW_WS_CHUNK_B64_CHARS
    frames.push(JSON.stringify({ type: "live_preview:http_req_chunk", requestId, seq, bodyBase64: bodyBase64.slice(off, end), done: end >= bodyBase64.length }))
  }

  return new Promise<Response>((resolve) => {
    const entry: PendingPreviewHttp = {
      previewId, port: preview.port, resolve,
      cancelRemote: () => { forward(JSON.stringify({ type: "live_preview:http_cancel", requestId })) },
      nextSeq: 1, receivedBytes: 0, settled: false,
      timer: setTimeout(() => {
        if (state.pending.get(requestId) === entry) failPending(state, requestId, entry, 504, "Live Preview upstream timed out", true)
      }, LIVE_PREVIEW_REQ_TIMEOUT_MS),
    }
    state.pending.set(requestId, entry)
    const { sent, unsupported, failed, partial } = forward(frames)
    if ((failed ?? 0) > 0 && sent === 0) return failPending(state, requestId, entry, 502, "Failed to relay Live Preview request", partial ?? frames.length > 1)
    if (sent === 0) {
      if (unsupported > 0) return failPending(state, requestId, entry, 409, "Machine daemon requires update for Live Preview")
      cleanupPending(state, requestId, entry)
      void clearLivePreviewsOnMachineOffline(context).finally(() => {
        entry.settled = true
        entry.resolve(jsonRes({ error: "Live Preview machine is offline" }, 410))
      })
    }
  })
}

export async function relayLivePreviewToMachine(env: { DB: D1Database; WS_DO: DurableObjectNamespace }, machineId: string, subpath: string, request: Request): Promise<Response> {
  const headers = new Headers()
  for (const key of ["x-alook-owner-id", "content-type"]) {
    const value = request.headers.get(key)
    if (value) headers.set(key, value)
  }
  const body = request.method === "POST" ? await request.text() : undefined
  const isExchange = subpath.endsWith("/exchange")
  let goneResponse: Response | null = null
  const tryDo = async (doName: string): Promise<Response | null> => {
    const res = await env.WS_DO.get(env.WS_DO.idFromName(`community-machine:${doName}`)).fetch(
      new Request(`http://internal${subpath}`, { method: request.method, headers, ...(body !== undefined ? { body } : {}) }),
    )
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    if (res.status === 410) {
      await goneResponse?.body?.cancel().catch(() => {})
      goneResponse = res
      return null
    }
    await goneResponse?.body?.cancel().catch(() => {})
    if (!isExchange || !res.ok) return res
    const outHeaders = new Headers(res.headers)
    outHeaders.set("x-alook-do-name", doName)
    return new Response(res.body, { status: res.status, headers: outHeaders })
  }
  const hinted = request.headers.get("x-alook-do-name")?.trim()
  if (hinted && DO_NAME_RE.test(hinted)) {
    const directRes = await tryDo(hinted)
    if (directRes || goneResponse) return directRes ?? goneResponse!
  }
  for (const doName of await queries.communityMachine.getActiveDoNamesForMachine(createDb(env.DB), machineId)) {
    if (doName === hinted) continue
    const res = await tryDo(doName)
    if (res) return res
  }
  return goneResponse ?? jsonRes({ error: "Live Preview not found" }, 404)
}
