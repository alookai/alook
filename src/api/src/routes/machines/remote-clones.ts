import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import {
  E2eeEnvelopeSchema,
  extractMachineE2eePubKey,
  isSamePhysicalHost,
  isValidLocalMachineId,
  readBoundedJsonRequest,
  REMOTE_REQUEST_ID_RE,
  REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES,
  REMOTE_TRANSFER_ID_RE,
  REMOTE_TRANSFER_MAX_BYTES,
  REMOTE_TRANSFER_R2_PREFIX,
  REMOTE_TRANSFER_TICKET_TTL_SEC,
  REMOTE_TUNNEL_MAX_BYTES,
  REMOTE_TUNNEL_TIMEOUT_MS,
  sameHostForbiddenBody,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { z } from "zod"
import { requireCommunityActor, requireDaemonAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { getPrimaryDb } from "../../services/db"
import { withR2Retry } from "../../services/r2-retry"
import { checkRateLimit } from "../../services/rate-limit"
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"
import { tryGetExecutionCtx } from "../route-helpers"

const TunnelBodySchema = z.object({
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  envelope: E2eeEnvelopeSchema,
})

const TRANSFER_SUBKEY_CONTEXT = "alook-remote-transfer-hmac-v1"
const STRICT_NON_NEG_INT_RE = /^\d+$/

function jsonError(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 429 | 502 | 503 | 504,
  error: string,
  code: string,
  extra?: { hint?: string; retryAfterSec?: number },
) {
  if (extra?.retryAfterSec !== undefined) c.header("Retry-After", String(extra.retryAfterSec))
  return c.json({ error, code, ...(extra?.hint ? { hint: extra.hint } : {}) }, status)
}

const transferHmac = (secret: string, payload: string): Buffer =>
  createHmac("sha256", createHmac("sha256", secret).update(TRANSFER_SUBKEY_CONTEXT).digest()).update(payload).digest()

const signTransferToken = (secret: string, purpose: "put" | "get", transferId: string, expSec: number, maxBytes: number): string => {
  const payload = `v1.${purpose}.${transferId}.${expSec}.${maxBytes}`
  return `${payload}.${transferHmac(secret, payload).toString("base64url")}`
}

function requireTransferBlobAuth(
  c: Context<AppEnv>,
  allowedPurposes: readonly ("put" | "get")[],
):
  | { ok: true; bucket: R2Bucket; transferId: string; r2Key: string; expSec: number; maxBytes: number }
  | { ok: false; response: Response } {
  const bucket = c.env.COMMUNITY_MEDIA
  const secret = c.env.BETTER_AUTH_SECRET
  if (!bucket || !secret) return { ok: false, response: jsonError(c, 503, "ephemeral transfer storage unavailable", "TRANSFER_UNAVAILABLE") }
  const transferId = c.req.param("transferId")?.trim() ?? ""
  if (!REMOTE_TRANSFER_ID_RE.test(transferId)) return { ok: false, response: jsonError(c, 400, "invalid transfer id", "INVALID_TRANSFER_ID") }
  const token = /^\s*Bearer\s+(\S+)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1]
  if (!token) return { ok: false, response: jsonError(c, 401, "missing transfer token", "UNAUTHORIZED") }
  const parts = token.split(".")
  const [ver, purpose, tokId, expRaw, maxRaw, sigRaw] = parts as [string, string, string, string, string, string]
  const expSec = Number(expRaw)
  const maxBytes = Number(maxRaw)
  const sigBytes = sigRaw && /^[A-Za-z0-9_-]+$/.test(sigRaw) ? Buffer.from(sigRaw, "base64url") : null
  const valid = parts.length === 6
    && ver === "v1"
    && (purpose === "put" || purpose === "get")
    && allowedPurposes.includes(purpose)
    && tokId === transferId
    && STRICT_NON_NEG_INT_RE.test(expRaw)
    && STRICT_NON_NEG_INT_RE.test(maxRaw)
    && Number.isSafeInteger(expSec) && expSec * 1000 > Date.now()
    && Number.isSafeInteger(maxBytes) && maxBytes >= 1 && maxBytes <= REMOTE_TRANSFER_MAX_BYTES
    && sigBytes?.byteLength === 32
    && timingSafeEqual(sigBytes, transferHmac(secret, `v1.${purpose}.${tokId}.${expRaw}.${maxRaw}`))
  if (!valid) return { ok: false, response: jsonError(c, 401, "invalid or expired transfer token", "UNAUTHORIZED") }
  return { ok: true, bucket, transferId, r2Key: `${REMOTE_TRANSFER_R2_PREFIX}${transferId}`, expSec, maxBytes }
}

async function putBoundedTransferStream(
  bucket: R2Bucket,
  r2Key: string,
  body: ReadableStream<Uint8Array>,
  contentLength: number,
  maxCipherBytes: number,
  expiresAtMs: number,
): Promise<{ ok: true; stored: R2Object | null } | { ok: false; reason: "oversized" | "mismatch" }> {
  const putOptions = {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { expiresAt: String(expiresAtMs) },
  }
  const FixedStreamCtor = (globalThis as { FixedLengthStream?: new (len: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream
  if (typeof FixedStreamCtor === "function") {
    let seen = 0
    let failReason: "oversized" | "mismatch" | null = null
    const fixed = new FixedStreamCtor(contentLength)
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength
        if (seen > maxCipherBytes || seen > contentLength) {
          failReason = seen > maxCipherBytes ? "oversized" : "mismatch"
          controller.error(new Error(failReason))
          return
        }
        controller.enqueue(chunk)
      },
      flush(controller) {
        if (seen !== contentLength) {
          failReason = "mismatch"
          controller.error(new Error("mismatch"))
        }
      },
    })
    const piped = body.pipeThrough(counter).pipeTo(fixed.writable).catch(() => undefined)
    try {
      const stored = await bucket.put(r2Key, fixed.readable, putOptions)
      await piped
      return failReason ? { ok: false, reason: failReason } : { ok: true, stored }
    } catch (err) {
      if (!fixed.readable.locked) void fixed.readable.cancel(err).catch(() => undefined)
      if (failReason) {
        await piped
        return { ok: false, reason: failReason }
      }
      throw err
    }
  }
  const out = new Uint8Array(contentLength)
  let offset = 0
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    if (offset + chunk.byteLength > maxCipherBytes) return { ok: false, reason: "oversized" }
    if (offset + chunk.byteLength > contentLength) return { ok: false, reason: "mismatch" }
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (offset !== contentLength) return { ok: false, reason: "mismatch" }
  return { ok: true, stored: await withR2Retry(() => bucket.put(r2Key, out, putOptions), { op: "put", retryNetworkLoss: true }) }
}

async function authorizeTargetMachinePair(
  c: Context<AppEnv>,
  input: { ownerUserId: string; sourceMachineId: string; targetId: string },
): Promise<{ ok: true; sourcePubKey: string } | { ok: false; response: Response }> {
  if (!isValidLocalMachineId(input.targetId)) return { ok: false, response: jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID") }
  if (input.targetId === input.sourceMachineId) return { ok: false, response: jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN") }
  const db = getPrimaryDb(c.env.DB)
  const [target, source] = await Promise.all([
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, input.targetId),
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, input.sourceMachineId),
  ])
  if (!target) return { ok: false, response: jsonError(c, 404, "machine not found", "MACHINE_NOT_FOUND") }
  if (isSamePhysicalHost(source, target)) return { ok: false, response: c.json(sameHostForbiddenBody(), 400) }
  if (target.status !== "online") return { ok: false, response: jsonError(c, 503, "target machine is offline", "MACHINE_OFFLINE") }
  const sourcePubKey = extractMachineE2eePubKey(source?.metadata)
  if (!sourcePubKey) return { ok: false, response: jsonError(c, 409, "source machine E2EE key unavailable", "E2EE_KEY_UNAVAILABLE") }
  return { ok: true, sourcePubKey }
}

type RemoteCallerResult =
  | { ok: true; ownerUserId: string; sourceMachineId: string; targetId: string; agentId: string }
  | { ok: false; response: Response }

async function resolveBotRemoteCaller(c: Context<AppEnv>): Promise<RemoteCallerResult> {
  const actor = c.get("actor")!
  if (actor.kind !== "bot" || actor.delegatedByUserId) return { ok: false, response: jsonError(c, 403, "forbidden: bot actor required", "BOT_ACTOR_REQUIRED") }
  if (!actor.isActive) return { ok: false, response: jsonError(c, 403, "forbidden: bot is inactive", "BOT_INACTIVE") }
  const targetId = c.req.param("id")?.trim() ?? ""
  if (!isValidLocalMachineId(targetId)) return { ok: false, response: jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID") }
  if (targetId === actor.machineId) return { ok: false, response: jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN") }
  const bot = await queries.communityBot.getBotOwnedBy(getPrimaryDb(c.env.DB), actor.userId, actor.ownerUserId)
  if (!bot || !bot.isActive) return { ok: false, response: jsonError(c, 403, "bot not found or inactive", "BOT_NOT_FOUND") }
  if (!bot.allowRemoteMachines) return { ok: false, response: jsonError(c, 403, "remote machine access is disabled for this bot", "REMOTE_MACHINES_DISABLED") }
  return { ok: true, ownerUserId: actor.ownerUserId, sourceMachineId: actor.machineId, targetId, agentId: bot.id }
}

async function resolveWorkRemoteCaller(c: Context<AppEnv>): Promise<RemoteCallerResult> {
  const daemon = c.get("daemonAuth")!
  const workThreadId = c.req.header(WORK_THREAD_HEADER)?.trim() ?? ""
  if (!workThreadId) return { ok: false, response: jsonError(c, 400, "missing X-Work-Thread-Id header", "INVALID_WORK_THREAD") }
  const thread = await queries.communityWorkThread.getWorkThreadByChannelId(getPrimaryDb(c.env.DB), workThreadId)
  if (!thread || thread.ownerUserId !== daemon.userId || thread.machineId !== daemon.machineId) {
    return { ok: false, response: jsonError(c, 404, "work thread not found", "WORK_THREAD_NOT_FOUND") }
  }
  return { ok: true, ownerUserId: daemon.userId, sourceMachineId: daemon.machineId, targetId: c.req.param("id")?.trim() ?? "", agentId: `work:${workThreadId}` }
}

async function mintTransferTicket(c: Context<AppEnv>, input: { ownerUserId: string; sourceMachineId: string; targetId: string }): Promise<Response> {
  if (!c.env.COMMUNITY_MEDIA || !c.env.BETTER_AUTH_SECRET) return jsonError(c, 503, "ephemeral transfer storage unavailable", "TRANSFER_UNAVAILABLE")
  const limit = await checkRateLimit(c.env, "community:transferTicket", input.ownerUserId)
  if (!limit.allowed) return jsonError(c, 429, "transfer rate limit exceeded", "RATE_LIMITED", { retryAfterSec: limit.retryAfterSec })
  const pair = await authorizeTargetMachinePair(c, input)
  if (!pair.ok) return pair.response
  const transferId = `tr_${randomBytes(16).toString("hex")}`
  const expSec = Math.floor(Date.now() / 1000) + REMOTE_TRANSFER_TICKET_TTL_SEC
  return c.json({
    transferId,
    uploadToken: signTransferToken(c.env.BETTER_AUTH_SECRET, "put", transferId, expSec, REMOTE_TRANSFER_MAX_BYTES),
    downloadToken: signTransferToken(c.env.BETTER_AUTH_SECRET, "get", transferId, expSec, REMOTE_TRANSFER_MAX_BYTES),
    maxBytes: REMOTE_TRANSFER_MAX_BYTES,
    expiresAt: new Date(expSec * 1000).toISOString(),
  })
}

async function relayEncryptedTunnel(c: Context<AppEnv>, input: { ownerUserId: string; sourceMachineId: string; targetId: string; agentId: string }) {
  const read = await readBoundedJsonRequest(c.req.raw, REMOTE_TUNNEL_MAX_BYTES)
  if (!read.ok) {
    return read.reason === "oversized" ? jsonError(c, 413, "request body too large", "PAYLOAD_TOO_LARGE") : jsonError(c, 400, "invalid JSON payload", "INVALID_JSON")
  }
  const parsed = TunnelBodySchema.safeParse(read.value)
  if (!parsed.success) return jsonError(c, 400, "invalid tunnel payload", "INVALID_TUNNEL")
  const pair = await authorizeTargetMachinePair(c, input)
  if (!pair.ok) return pair.response
  const startedAt = Date.now()
  try {
    const res = await wsDoFetch(
      c.env,
      `/community-machine/by-id/${encodeURIComponent(input.targetId)}/tunnel`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "machine:tunnel_req" as const,
          requestId: parsed.data.requestId,
          kind: "rpc" as const,
          agentId: input.agentId,
          sourceMachineId: input.sourceMachineId,
          sourcePubKey: pair.sourcePubKey,
          envelope: parsed.data.envelope,
        }),
        signal: AbortSignal.timeout(REMOTE_TUNNEL_TIMEOUT_MS + 4_000),
      },
      { label: "remote-computer-tunnel", type: "rpc" },
    )
    if (res.status !== 200 && (res.status < 400 || res.status > 599)) {
      void res.body?.cancel()
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "remote_computer.tunnel",
        actorId: input.ownerUserId,
        surface: "remote_computer",
        target: "cross_machine",
        outcome: "error",
        errorCode: "invalid_upstream_status",
        durationMs: Date.now() - startedAt,
      })
      return jsonError(c, 502, "remote tunnel returned invalid status", "INVALID_UPSTREAM_RESPONSE")
    }
    const text = await res.text().catch(() => "")
    try {
      const body = text.length > 0 ? JSON.parse(text) : {}
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "remote_computer.tunnel",
        actorId: input.ownerUserId,
        surface: "remote_computer",
        target: "cross_machine",
        outcome: res.status === 200 ? "ok" : "error",
        ...(res.status !== 200 ? { errorCode: `http_${res.status}` } : {}),
        durationMs: Date.now() - startedAt,
      })
      return c.json(body, res.status as 200)
    } catch {
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "remote_computer.tunnel",
        actorId: input.ownerUserId,
        surface: "remote_computer",
        target: "cross_machine",
        outcome: "error",
        errorCode: "invalid_upstream_response",
        durationMs: Date.now() - startedAt,
      })
      return jsonError(c, 502, "remote tunnel returned invalid response", "INVALID_UPSTREAM_RESPONSE")
    }
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
    recordAnalyticsEvent(c.env, {
      kind: "operation",
      name: "remote_computer.tunnel",
      actorId: input.ownerUserId,
      surface: "remote_computer",
      target: "cross_machine",
      outcome: timeout ? "timeout" : "error",
      errorCode: timeout ? "rpc_timeout" : "rpc_unavailable",
      durationMs: Date.now() - startedAt,
    })
    return jsonError(c, timeout ? 504 : 503, timeout ? "remote tunnel timed out" : "remote tunnel unavailable", timeout ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE")
  }
}

export const machineRemoteClonesRoutes = new Hono<AppEnv>()
  .post("/:id/local-clones/tunnel", requireCommunityActor(), async (c) => {
    const caller = await resolveBotRemoteCaller(c)
    return caller.ok ? relayEncryptedTunnel(c, caller) : caller.response
  })
  .post("/:id/work-tunnel", requireDaemonAuth(), async (c) => {
    const caller = await resolveWorkRemoteCaller(c)
    return caller.ok ? relayEncryptedTunnel(c, caller) : caller.response
  })
  .post("/:id/transfer-ticket", requireCommunityActor(), async (c) => {
    const caller = await resolveBotRemoteCaller(c)
    return caller.ok ? mintTransferTicket(c, caller) : caller.response
  })
  .post("/:id/work-transfer-ticket", requireDaemonAuth(), async (c) => {
    const caller = await resolveWorkRemoteCaller(c)
    return caller.ok ? mintTransferTicket(c, caller) : caller.response
  })
  .put("/transfer-blobs/:transferId", async (c) => {
    const auth = requireTransferBlobAuth(c, ["put"])
    if (!auth.ok) return auth.response
    const rawLength = c.req.header("Content-Length")?.trim()
    if (!rawLength) return jsonError(c, 411, "Content-Length header is required", "LENGTH_REQUIRED")
    if (!STRICT_NON_NEG_INT_RE.test(rawLength)) return jsonError(c, 400, "invalid Content-Length header", "INVALID_CONTENT_LENGTH")
    const contentLength = Number(rawLength)
    const maxCipherBytes = auth.maxBytes + REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES
    if (!Number.isSafeInteger(contentLength) || contentLength < 1) return jsonError(c, 400, "transfer blob must be non-empty", "EMPTY_PAYLOAD")
    if (contentLength > maxCipherBytes) return jsonError(c, 413, "transfer blob exceeds size limit", "PAYLOAD_TOO_LARGE")
    if (await withR2Retry(() => auth.bucket.head(auth.r2Key), { op: "head", retryNetworkLoss: true })) {
      return jsonError(c, 409, "transfer blob already uploaded", "ALREADY_UPLOADED")
    }
    if (!c.req.raw.body) return jsonError(c, 400, "transfer blob length mismatch", "LENGTH_MISMATCH")
    const put = await putBoundedTransferStream(auth.bucket, auth.r2Key, c.req.raw.body, contentLength, maxCipherBytes, auth.expSec * 1000)
    if (!put.ok) return jsonError(c, put.reason === "oversized" ? 413 : 400, put.reason === "oversized" ? "transfer blob exceeds size limit" : "transfer blob length mismatch", put.reason === "oversized" ? "PAYLOAD_TOO_LARGE" : "LENGTH_MISMATCH")
    if (!put.stored) return jsonError(c, 409, "transfer blob already uploaded", "ALREADY_UPLOADED")
    return c.json({ ok: true, transferId: auth.transferId, bytes: contentLength })
  })
  .get("/transfer-blobs/:transferId", async (c) => {
    const auth = requireTransferBlobAuth(c, ["get"])
    if (!auth.ok) return auth.response
    const obj = await withR2Retry(() => auth.bucket.get(auth.r2Key), { op: "get", retryNetworkLoss: true })
    if (!obj) return jsonError(c, 404, "transfer blob not found", "BLOB_NOT_FOUND")
    const ctx = tryGetExecutionCtx(c)
    const deleteBlob = () => {
      const del = withR2Retry(() => auth.bucket.delete(auth.r2Key), { op: "delete", retryNetworkLoss: true }).catch(() => undefined)
      if (ctx) ctx.waitUntil(del)
      else void del
    }
    const expiresAtMs = Number(obj.customMetadata?.expiresAt ?? "0")
    if (Number.isFinite(expiresAtMs) && expiresAtMs > 0 && expiresAtMs <= Date.now()) {
      void obj.body?.cancel().catch(() => undefined)
      deleteBlob()
      return jsonError(c, 404, "transfer blob expired", "BLOB_EXPIRED")
    }
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    const piped = obj.body.pipeTo(writable).catch(() => undefined).finally(deleteBlob)
    if (ctx) ctx.waitUntil(piped)
    return new Response(readable, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  })
  .delete("/transfer-blobs/:transferId", async (c) => {
    const auth = requireTransferBlobAuth(c, ["put", "get"])
    if (!auth.ok) return auth.response
    await withR2Retry(() => auth.bucket.delete(auth.r2Key), { op: "delete", retryNetworkLoss: true })
    return c.json({ ok: true })
  })
