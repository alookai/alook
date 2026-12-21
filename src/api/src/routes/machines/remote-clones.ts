import {
  E2eeEnvelopeSchema,
  extractMachineE2eePubKey,
  formatHandle,
  isSamePhysicalHost,
  isValidLocalMachineId,
  readBoundedJsonRequest,
  REMOTE_CLONE_ATTACHMENT_ID_RE,
  REMOTE_REQUEST_ID_RE,
  REMOTE_TUNNEL_MAX_BYTES,
  REMOTE_TUNNEL_TIMEOUT_MS,
  sameHostForbiddenBody,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { z } from "zod"
import { requireCommunityActor, requireDaemonAuth } from "../../middleware/auth"
import { uploadAndPersistAttachment } from "../../services/attachment-upload"
import { recordAnalyticsEvent } from "../../services/analytics"
import { getPrimaryDb } from "../../services/db"
import { withR2Retry } from "../../services/r2-retry"
import { checkRateLimit } from "../../services/rate-limit"
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"

const TunnelBodySchema = z.object({
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  envelope: E2eeEnvelopeSchema,
})

function jsonError(
  c: Context<AppEnv>,
  status: 400 | 403 | 404 | 409 | 413 | 502 | 503 | 504,
  error: string,
  code: string,
  hint?: string,
) {
  return c.json({ error, code, ...(hint ? { hint } : {}) }, status)
}

function sanitizeHeaderMediaType(raw: string | null | undefined): string {
  const cleaned = (raw ?? "").replace(/[\r\n]/g, "").trim()
  return cleaned.length > 0 ? cleaned : "application/octet-stream"
}

async function resolveRemoteCloneAttachmentBot(c: Context<AppEnv>, db: Database) {
  const daemon = c.get("daemonAuth")!
  const botId = c.req.header("x-alook-remote-bot-id")?.trim() ?? ""
  if (!botId) {
    return {
      ok: false as const,
      response: jsonError(c, 400, "missing X-Alook-Remote-Bot-Id header", "INVALID_BOT_ID"),
    }
  }
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, daemon.userId)
  if (!bot) {
    return { ok: false as const, response: jsonError(c, 404, "bot not found", "BOT_NOT_FOUND") }
  }
  if (!bot.isActive) {
    return { ok: false as const, response: jsonError(c, 403, "forbidden: bot is inactive", "BOT_INACTIVE") }
  }
  if (!bot.allowRemoteMachines) {
    return {
      ok: false as const,
      response: jsonError(c, 403, "remote machine access is disabled for this bot", "REMOTE_MACHINES_DISABLED"),
    }
  }
  if (!bot.machineId) {
    return {
      ok: false as const,
      response: jsonError(c, 403, "forbidden: bot is not bound to a host machine", "BOT_UNBOUND"),
    }
  }
  if (bot.machineId === daemon.machineId) {
    return {
      ok: false as const,
      response: jsonError(
        c,
        400,
        "cannot use remote clone attachment endpoint on bot's own machine",
        "SELF_MACHINE_FORBIDDEN",
      ),
    }
  }
  const [botMachine, daemonMachine] = await Promise.all([
    queries.communityMachine.getMachineByIdForUser(db, daemon.userId, bot.machineId),
    queries.communityMachine.getMachineByIdForUser(db, daemon.userId, daemon.machineId),
  ])
  if (isSamePhysicalHost(botMachine, daemonMachine)) {
    return { ok: false as const, response: c.json(sameHostForbiddenBody(), 400) }
  }
  return { ok: true as const, bot, daemon }
}

export const machineRemoteClonesRoutes = new Hono<AppEnv>()
  .post("/self/local-clones/attachments", requireDaemonAuth(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const resolved = await resolveRemoteCloneAttachmentBot(c, db)
    if (!resolved.ok) return resolved.response
    const rate = await checkRateLimit(c.env, "community:upload", resolved.daemon.userId)
    if (!rate.allowed) {
      return c.json(
        { error: "Upload limit reached. Try again shortly." },
        429,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }
    return uploadAndPersistAttachment(
      c.req.raw,
      db,
      c.env.COMMUNITY_MEDIA,
      resolved.bot.id,
      "application/octet-stream",
      { uploadScope: "remote_clone", remoteMachineId: resolved.daemon.machineId },
    )
  })
  .get("/self/local-clones/attachments/:attachmentId", requireDaemonAuth(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const resolved = await resolveRemoteCloneAttachmentBot(c, db)
    if (!resolved.ok) return resolved.response
    const attachmentId = c.req.param("attachmentId")?.trim() ?? ""
    if (!REMOTE_CLONE_ATTACHMENT_ID_RE.test(attachmentId)) {
      return jsonError(c, 400, "invalid attachment id", "INVALID_ATTACHMENT_ID")
    }
    const row = await queries.communityAttachment.getOwnedAttachmentById(
      db,
      attachmentId,
      resolved.bot.id,
      { uploadScope: "remote_clone", remoteMachineId: resolved.daemon.machineId },
    )
    if (
      !row
      || row.uploadScope !== "remote_clone"
      || row.remoteMachineId !== resolved.daemon.machineId
    ) {
      return jsonError(c, 404, "attachment not found", "ATTACHMENT_NOT_FOUND")
    }
    const obj = await withR2Retry(
      () => c.env.COMMUNITY_MEDIA.get(row.r2Key),
      { op: "get", retryNetworkLoss: true },
    )
    if (!obj) {
      return jsonError(c, 404, "attachment object not found", "ATTACHMENT_NOT_FOUND")
    }
    const headers = new Headers({
      "Content-Type": sanitizeHeaderMediaType(row.contentType),
      "X-Alook-Filename": encodeURIComponent(row.filename),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    })
    if (typeof row.size === "number" && Number.isFinite(row.size)) {
      headers.set("Content-Length", String(row.size))
    }
    return new Response(obj.body, { status: 200, headers })
  })
  .post("/:id/local-clones/tunnel", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "bot" || actor.delegatedByUserId) {
      return jsonError(c, 403, "forbidden: bot actor required", "BOT_ACTOR_REQUIRED")
    }
    if (!actor.isActive) {
      return jsonError(c, 403, "forbidden: bot is inactive", "BOT_INACTIVE")
    }
    const targetId = c.req.param("id")?.trim() ?? ""
    if (!isValidLocalMachineId(targetId)) {
      return jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID")
    }
    if (targetId === actor.machineId) {
      return jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN")
    }
    const read = await readBoundedJsonRequest(c.req.raw, REMOTE_TUNNEL_MAX_BYTES)
    if (!read.ok) {
      return read.reason === "oversized"
        ? jsonError(c, 413, "request body too large", "PAYLOAD_TOO_LARGE")
        : jsonError(c, 400, "invalid JSON payload", "INVALID_JSON")
    }
    const parsed = TunnelBodySchema.safeParse(read.value)
    if (!parsed.success) {
      return jsonError(c, 400, "invalid tunnel payload", "INVALID_TUNNEL")
    }

    const db = getPrimaryDb(c.env.DB)
    const [target, source, bot, owner] = await Promise.all([
      queries.communityMachine.getMachineByIdForUser(db, actor.ownerUserId, targetId),
      queries.communityMachine.getMachineByIdForUser(db, actor.ownerUserId, actor.machineId),
      queries.communityBot.getBotOwnedBy(db, actor.userId, actor.ownerUserId),
      queries.user.getUserPublic(db, actor.ownerUserId),
    ])
    if (!target) {
      return jsonError(c, 404, "machine not found", "MACHINE_NOT_FOUND")
    }
    if (isSamePhysicalHost(source, target)) {
      return c.json(sameHostForbiddenBody(), 400)
    }
    if (target.status !== "online") {
      return jsonError(c, 503, "target machine is offline", "MACHINE_OFFLINE")
    }
    if (!bot || !bot.isActive) {
      return jsonError(c, 403, "bot not found or inactive", "BOT_NOT_FOUND")
    }
    if (!bot.allowRemoteMachines) {
      return jsonError(
        c,
        403,
        "remote machine access is disabled for this bot",
        "REMOTE_MACHINES_DISABLED",
      )
    }
    const sourcePubKey = extractMachineE2eePubKey(source?.metadata)
    if (!sourcePubKey) {
      return jsonError(c, 409, "source machine E2EE key unavailable", "E2EE_KEY_UNAVAILABLE")
    }

    const frame = {
      type: "machine:tunnel_req" as const,
      requestId: parsed.data.requestId,
      kind: "rpc" as const,
      agentId: bot.id,
      sourceMachineId: actor.machineId,
      sourcePubKey,
      envelope: parsed.data.envelope,
      mainBot: {
        botId: bot.id,
        handle: formatHandle(bot.name, bot.discriminator),
        name: bot.name,
        authorizedAt: Date.now(),
        ...(owner ? { ownerHandle: formatHandle(owner.name, owner.discriminator) } : {}),
      },
    }
    try {
      const res = await wsDoFetch(
        c.env,
        `/community-machine/by-id/${encodeURIComponent(targetId)}/tunnel`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(frame),
          signal: AbortSignal.timeout(REMOTE_TUNNEL_TIMEOUT_MS + 4_000),
        },
        { label: "remote-local-clones-tunnel", type: "rpc" },
      )
      if (res.status !== 200 && (res.status < 400 || res.status > 599)) {
        void res.body?.cancel()
        return jsonError(c, 502, "remote tunnel returned invalid status", "INVALID_UPSTREAM_RESPONSE")
      }
      const text = await res.text().catch(() => "")
      try {
        const body = text.length > 0 ? JSON.parse(text) : {}
        if (res.status === 200) {
          recordAnalyticsEvent(c.env, { kind: "feature", name: "feature.use", surface: "remote_clone", target: "cross_machine" })
        }
        return c.json(body, res.status as 200)
      } catch {
        return jsonError(c, 502, "remote tunnel returned invalid response", "INVALID_UPSTREAM_RESPONSE")
      }
    } catch (err) {
      const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
      return jsonError(
        c,
        timeout ? 504 : 503,
        timeout ? "remote tunnel timed out" : "remote tunnel unavailable",
        timeout ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE",
      )
    }
  })
