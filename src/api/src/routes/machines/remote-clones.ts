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
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"

const TunnelBodySchema = z.object({
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  envelope: E2eeEnvelopeSchema,
})

const TRANSFER_TOKEN_PREFIX = "remote-transfer:"
const STRICT_NON_NEG_INT_RE = /^\d+$/

function jsonError(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 502 | 503 | 504,
  error: string,
  code: string,
  hint?: string,
) {
  return c.json({ error, code, ...(hint ? { hint } : {}) }, status)
}

const importHmacKey = (secret: string, usage: "sign" | "verify") =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage])

async function signTransferToken(
  secret: string,
  purpose: "put" | "get",
  transferId: string,
  expSec: number,
  maxBytes: number,
): Promise<string> {
  const payload = `v1.${purpose}.${transferId}.${expSec}.${maxBytes}`
  const sig = await crypto.subtle.sign("HMAC", await importHmacKey(secret, "sign"), new TextEncoder().encode(`${TRANSFER_TOKEN_PREFIX}${payload}`))
  return `${payload}.${Buffer.from(new Uint8Array(sig)).toString("base64url")}`
}

async function verifyTransferToken(
  secret: string,
  token: string,
  allowedPurposes: readonly ("put" | "get")[],
  transferId: string,
): Promise<{ ok: true; expSec: number; maxBytes: number } | { ok: false }> {
  const parts = token.split(".")
  if (parts.length !== 6) return { ok: false }
  const [ver, purpose, tokId, expRaw, maxRaw, sigRaw] = parts as [string, string, string, string, string, string]
  if (ver !== "v1" || (purpose !== "put" && purpose !== "get") || !allowedPurposes.includes(purpose) || tokId !== transferId) {
    return { ok: false }
  }
  if (!STRICT_NON_NEG_INT_RE.test(expRaw) || !STRICT_NON_NEG_INT_RE.test(maxRaw) || !/^[A-Za-z0-9_-]+$/.test(sigRaw)) {
    return { ok: false }
  }
  const expSec = Number(expRaw)
  const maxBytes = Number(maxRaw)
  if (!Number.isSafeInteger(expSec) || expSec * 1000 <= Date.now()) return { ok: false }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > REMOTE_TRANSFER_MAX_BYTES) return { ok: false }
  const sigBytes = new Uint8Array(Buffer.from(sigRaw, "base64url"))
  if (sigBytes.byteLength !== 32) return { ok: false }
  const valid = await crypto.subtle.verify(
    "HMAC",
    await importHmacKey(secret, "verify"),
    sigBytes,
    new TextEncoder().encode(`${TRANSFER_TOKEN_PREFIX}v1.${purpose}.${tokId}.${expRaw}.${maxRaw}`),
  )
  return valid ? { ok: true, expSec, maxBytes } : { ok: false }
}

function scheduleBackground(c: Context<AppEnv>, promise: Promise<unknown>): void {
  const safe = promise.catch(() => undefined)
  try {
    c.executionCtx.waitUntil(safe)
  } catch {
    void safe
  }
}

async function requireTransferBlobAuth(
  c: Context<AppEnv>,
  allowedPurposes: readonly ("put" | "get")[],
): Promise<
  | { ok: true; bucket: R2Bucket; transferId: string; r2Key: string; expSec: number; maxBytes: number }
  | { ok: false; response: Response }
> {
  const bucket = c.env.COMMUNITY_MEDIA
  const secret = c.env.BETTER_AUTH_SECRET
  if (!bucket || !secret) {
    return { ok: false, response: jsonError(c, 503, "ephemeral transfer storage unavailable", "TRANSFER_UNAVAILABLE") }
  }
  const transferId = c.req.param("transferId")?.trim() ?? ""
  if (!REMOTE_TRANSFER_ID_RE.test(transferId)) {
    return { ok: false, response: jsonError(c, 400, "invalid transfer id", "INVALID_TRANSFER_ID") }
  }
  const token = /^\s*Bearer\s+(\S+)\s*$/i.exec(c.req.header("Authorization") ?? "")?.[1]
  if (!token) return { ok: false, response: jsonError(c, 401, "missing transfer token", "UNAUTHORIZED") }
  const verified = await verifyTransferToken(secret, token, allowedPurposes, transferId)
  if (!verified.ok) return { ok: false, response: jsonError(c, 401, "invalid or expired transfer token", "UNAUTHORIZED") }
  return {
    ok: true,
    bucket,
    transferId,
    r2Key: `${REMOTE_TRANSFER_R2_PREFIX}${transferId}`,
    expSec: verified.expSec,
    maxBytes: verified.maxBytes,
  }
}

async function readBoundedBinaryBody(
  req: Request,
  expectedBytes: number,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "oversized" | "mismatch" }> {
  if (!req.body) return { ok: false, reason: "mismatch" }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: "oversized" }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total !== expectedBytes) return { ok: false, reason: "mismatch" }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, bytes: out }
}

async function authorizeTargetMachinePair(
  c: Context<AppEnv>,
  input: { ownerUserId: string; sourceMachineId: string; targetId: string },
): Promise<{ ok: true; sourcePubKey: string } | { ok: false; response: Response }> {
  if (!isValidLocalMachineId(input.targetId)) {
    return { ok: false, response: jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID") }
  }
  if (input.targetId === input.sourceMachineId) {
    return { ok: false, response: jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN") }
  }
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
  if (actor.kind !== "bot" || actor.delegatedByUserId) {
    return { ok: false, response: jsonError(c, 403, "forbidden: bot actor required", "BOT_ACTOR_REQUIRED") }
  }
  if (!actor.isActive) return { ok: false, response: jsonError(c, 403, "forbidden: bot is inactive", "BOT_INACTIVE") }
  const targetId = c.req.param("id")?.trim() ?? ""
  if (!isValidLocalMachineId(targetId)) return { ok: false, response: jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID") }
  if (targetId === actor.machineId) return { ok: false, response: jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN") }
  const bot = await queries.communityBot.getBotOwnedBy(getPrimaryDb(c.env.DB), actor.userId, actor.ownerUserId)
  if (!bot || !bot.isActive) return { ok: false, response: jsonError(c, 403, "bot not found or inactive", "BOT_NOT_FOUND") }
  if (!bot.allowRemoteMachines) {
    return { ok: false, response: jsonError(c, 403, "remote machine access is disabled for this bot", "REMOTE_MACHINES_DISABLED") }
  }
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

async function mintTransferTicket(
  c: Context<AppEnv>,
  input: { ownerUserId: string; sourceMachineId: string; targetId: string },
): Promise<Response> {
  if (!c.env.COMMUNITY_MEDIA || !c.env.BETTER_AUTH_SECRET) {
    return jsonError(c, 503, "ephemeral transfer storage unavailable", "TRANSFER_UNAVAILABLE")
  }
  const pair = await authorizeTargetMachinePair(c, input)
  if (!pair.ok) return pair.response
  const random = new Uint8Array(16)
  crypto.getRandomValues(random)
  const transferId = `tr_${Buffer.from(random).toString("hex")}`
  const expSec = Math.floor(Date.now() / 1000) + REMOTE_TRANSFER_TICKET_TTL_SEC
  const [uploadToken, downloadToken] = await Promise.all([
    signTransferToken(c.env.BETTER_AUTH_SECRET, "put", transferId, expSec, REMOTE_TRANSFER_MAX_BYTES),
    signTransferToken(c.env.BETTER_AUTH_SECRET, "get", transferId, expSec, REMOTE_TRANSFER_MAX_BYTES),
  ])
  return c.json({ transferId, uploadToken, downloadToken, maxBytes: REMOTE_TRANSFER_MAX_BYTES, expiresAt: new Date(expSec * 1000).toISOString() })
}

async function relayEncryptedTunnel(
  c: Context<AppEnv>,
  input: { ownerUserId: string; sourceMachineId: string; targetId: string; agentId: string },
) {
  if (!isValidLocalMachineId(input.targetId)) return jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID")
  if (input.targetId === input.sourceMachineId) return jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN")
  const read = await readBoundedJsonRequest(c.req.raw, REMOTE_TUNNEL_MAX_BYTES)
  if (!read.ok) {
    return read.reason === "oversized"
      ? jsonError(c, 413, "request body too large", "PAYLOAD_TOO_LARGE")
      : jsonError(c, 400, "invalid JSON payload", "INVALID_JSON")
  }
  const parsed = TunnelBodySchema.safeParse(read.value)
  if (!parsed.success) return jsonError(c, 400, "invalid tunnel payload", "INVALID_TUNNEL")

  const pair = await authorizeTargetMachinePair(c, input)
  if (!pair.ok) return pair.response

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
      return jsonError(c, 502, "remote tunnel returned invalid status", "INVALID_UPSTREAM_RESPONSE")
    }
    const text = await res.text().catch(() => "")
    try {
      const body = text.length > 0 ? JSON.parse(text) : {}
      if (res.status === 200) {
        recordAnalyticsEvent(c.env, { kind: "feature", name: "feature.use", surface: "remote_computer", target: "cross_machine" })
      }
      return c.json(body, res.status as 200)
    } catch {
      return jsonError(c, 502, "remote tunnel returned invalid response", "INVALID_UPSTREAM_RESPONSE")
    }
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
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
    const auth = await requireTransferBlobAuth(c, ["put"])
    if (!auth.ok) return auth.response
    const rawLength = c.req.header("Content-Length")?.trim()
    if (!rawLength) return jsonError(c, 411, "Content-Length header is required", "LENGTH_REQUIRED")
    if (!STRICT_NON_NEG_INT_RE.test(rawLength)) return jsonError(c, 400, "invalid Content-Length header", "INVALID_CONTENT_LENGTH")
    const contentLength = Number(rawLength)
    const maxCipherBytes = auth.maxBytes + REMOTE_TRANSFER_CIPHERTEXT_TAG_BYTES
    if (!Number.isSafeInteger(contentLength) || contentLength < 1) return jsonError(c, 400, "transfer blob must be non-empty", "EMPTY_PAYLOAD")
    if (contentLength > maxCipherBytes) return jsonError(c, 413, "transfer blob exceeds size limit", "PAYLOAD_TOO_LARGE")
    if (await auth.bucket.head(auth.r2Key)) return jsonError(c, 409, "transfer blob already uploaded", "ALREADY_UPLOADED")
    const read = await readBoundedBinaryBody(c.req.raw, contentLength, maxCipherBytes)
    if (!read.ok) {
      return read.reason === "oversized"
        ? jsonError(c, 413, "transfer blob exceeds size limit", "PAYLOAD_TOO_LARGE")
        : jsonError(c, 400, "transfer blob length mismatch", "LENGTH_MISMATCH")
    }
    const stored = await auth.bucket.put(auth.r2Key, read.bytes, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/octet-stream" },
      customMetadata: { expiresAt: String(auth.expSec * 1000) },
    })
    if (!stored) return jsonError(c, 409, "transfer blob already uploaded", "ALREADY_UPLOADED")
    return c.json({ ok: true, transferId: auth.transferId, bytes: read.bytes.byteLength })
  })
  .get("/transfer-blobs/:transferId", async (c) => {
    const auth = await requireTransferBlobAuth(c, ["get"])
    if (!auth.ok) return auth.response
    const obj = await auth.bucket.get(auth.r2Key)
    if (!obj) return jsonError(c, 404, "transfer blob not found", "BLOB_NOT_FOUND")
    const expiresAtMs = Number(obj.customMetadata?.expiresAt ?? "0")
    if (Number.isFinite(expiresAtMs) && expiresAtMs > 0 && expiresAtMs <= Date.now()) {
      void obj.body?.cancel().catch(() => undefined)
      scheduleBackground(c, auth.bucket.delete(auth.r2Key))
      return jsonError(c, 404, "transfer blob expired", "BLOB_EXPIRED")
    }
    let deleted = false
    const triggerDelete = () => {
      if (deleted) return
      deleted = true
      scheduleBackground(c, auth.bucket.delete(auth.r2Key))
    }
    const reader = obj.body.getReader()
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
            triggerDelete()
            return
          }
          controller.enqueue(value)
        } catch (err) {
          triggerDelete()
          controller.error(err)
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason)
        } finally {
          triggerDelete()
        }
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.size),
        "Cache-Control": "no-store",
      },
    })
  })
  .delete("/transfer-blobs/:transferId", async (c) => {
    const auth = await requireTransferBlobAuth(c, ["put", "get"])
    if (!auth.ok) return auth.response
    await auth.bucket.delete(auth.r2Key)
    return c.json({ ok: true })
  })
