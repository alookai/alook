import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse, type NextRequest } from "next/server"
import { PII_ATTACHMENT_FILTERS_HEADER, createLogger, decodePiiAttachmentFiltersHeader, serializePiiAttachmentFilters } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBot, type CommunityActor } from "@/lib/middleware/community-actor"
import { resolveTargetForMember, resolveErrorResponse } from "@/lib/community/server/resolve-ref.server"
import {
  canCommunicateInServerChannel,
  requireChannelMember,
  requireDMCommunicationAccess,
} from "@/lib/community/server/permissions.server"
import { handleAttachmentUpload, runAttachmentUpload } from "@/lib/community/server/upload.server"
import { checkRateLimit } from "@/lib/rate-limit"

const log = createLogger({ service: "community-attachments-upload" })

// A bot addresses by ref-in-query (`?target=`, the folded `attachmentUpload`
// verb); the path `[id]` is then the `resolve` placeholder (a ref carries `/`),
// which the bot arm ignores — it resolves the ref itself. A human/web caller
// puts the real channelId in the path. Mirrors the channels/[id]/members
// dual-actor door.
export const POST = withAuth(communityActorPolicy({ allowWorkThreadMachine: true }), async (req: NextRequest, ctx) => {
  const ownerId = ctx.actor.kind === "human" ? ctx.actor.userId : ctx.actor.ownerUserId
  const rateLimitPromise = checkRateLimit(ctx.env, "community:upload", ownerId)
  // Attach a passive observer so synchronous throws before Promise.allSettled never
  // surface as unhandled rejections; callers still inspect rateLimitPromise directly.
  void rateLimitPromise.catch(() => {})
  if (ctx.actor.kind === "bot") {
    return handleBotAttachmentUpload(req, ctx, rateLimitPromise)
  }
  if (ctx.actor.kind === "work_thread_machine") {
    return handleWorkThreadAttachmentUpload(req, ctx.env, ctx.actor, rateLimitPromise)
  }
  // Human arm — id-in-path, shared upload trunk (surface dispatch +
  // per-surface guard + DM accepted-friend communication gate live inside
  // runAttachmentUpload, overlapped with rateLimitPromise).
  return runAttachmentUpload(req, {
    env: ctx.env,
    userId: ctx.actor.userId,
    email: ctx.actor.email,
    params: ctx.params,
    rateLimitPromise,
  })
})

function rateLimitExceededResponse(retryAfterSec: number): NextResponse {
  return NextResponse.json(
    { error: "Upload limit reached. Try again shortly." },
    { status: 429, headers: { "Retry-After": String(retryAfterSec) } },
  )
}

async function authorizeBotUploadTarget(
  db: ReturnType<typeof getPrimaryDb>,
  botUserId: string,
  target: string,
): Promise<NextResponse | Response | null> {
  // Legacy callers retain their existing primary target authorization.
  const resolved = await resolveTargetForMember(db, botUserId, target)
  if ("error" in resolved) return resolveErrorResponse(resolved)
  if (resolved.kind === "dm") {
    const gate = await requireDMCommunicationAccess(db, resolved.channelId, botUserId)
    if (!gate.ok) return NextResponse.json({ error: gate.error }, { status: gate.status })
    return null
  }
  const gate = await requireChannelMember(db, resolved.channelId, botUserId)
  if (!gate.ok) return NextResponse.json({ error: gate.error }, { status: gate.status })
  if (gate.value.serverId) {
    const canWrite = await canCommunicateInServerChannel(db, gate.value, botUserId)
    if (!canWrite) return NextResponse.json({ error: "This channel is read-only" }, { status: 403 })
  }
  return null
}

async function handleBotAttachmentUpload(
  req: NextRequest,
  ctx: { env: Env; actor: CommunityActor },
  rateLimitPromise: Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }>,
): Promise<NextResponse | Response> {
  // requireBot backstop — the dispatch already routed only bots here, but the
  // guard keeps the bot-only authz on the arm itself (not on "no one else
  // calls it"), matching the dual-actor discipline the other folded verbs use.
  const gate0 = requireBot(ctx.actor)
  if (!gate0.ok) {
    await rateLimitPromise.catch(() => {})
    return gate0.response
  }
  const botUserId = gate0.bot.userId

  try {
    const db = getPrimaryDb(ctx.env.DB)
    const target = req.nextUrl.searchParams.get("target")
    if (target !== null && target.length > 0) {
      const [rateSettled, targetSettled] = await Promise.allSettled([
        rateLimitPromise,
        authorizeBotUploadTarget(db, botUserId, target),
      ])
      if (rateSettled.status === "rejected") throw rateSettled.reason
      if (!rateSettled.value.allowed) return rateLimitExceededResponse(rateSettled.value.retryAfterSec)
      if (targetSettled.status === "rejected") throw targetSettled.reason
      if (targetSettled.value) return targetSettled.value
    } else {
      const rate = await rateLimitPromise
      if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec)
      if (target !== null) return NextResponse.json({ error: "missing target query param" }, { status: 400 })
    }

    const rawPiiFiltersHeader = req.headers.get(PII_ATTACHMENT_FILTERS_HEADER)
    let piiFiltersJson: string | undefined
    if (rawPiiFiltersHeader !== null) {
      const decoded = decodePiiAttachmentFiltersHeader(rawPiiFiltersHeader)
      if (!decoded.ok) {
        return NextResponse.json({ error: "invalid pii filters" }, { status: 400 })
      }
      piiFiltersJson = serializePiiAttachmentFilters(decoded.filters)
    }

    const result = await handleAttachmentUpload(req, ctx.env)
    if (!result.ok) return result.response

    const row = await queries.communityAttachment.createAttachment(db, {
      uploaderId: botUserId,
      r2Key: result.r2Key,
      thumbnailR2Key: result.thumbnailR2Key,
      filename: result.filename,
      contentType: result.contentType,
      size: result.size,
      width: result.width,
      height: result.height,
      ...(piiFiltersJson ? { piiFilters: piiFiltersJson } : {}),
    })

    return NextResponse.json({
      id: row.id,
      filename: row.filename,
      contentType: result.contentType || "application/octet-stream",
      size: result.size,
      hasThumbnail: result.thumbnailR2Key !== null,
    })
  } catch (err) {
    log.error("attachment_route_failure", {
      route: "channels/[id]/attachments",
      botUserId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}

async function handleWorkThreadAttachmentUpload(
  req: NextRequest,
  env: Env,
  actor: Extract<CommunityActor, { kind: "work_thread_machine" }>,
  rateLimitPromise: Promise<{ allowed: true } | { allowed: false; retryAfterSec: number }>,
): Promise<NextResponse | Response> {
  try {
    const rate = await rateLimitPromise
    if (!rate.allowed) return rateLimitExceededResponse(rate.retryAfterSec)

    const rawPiiFiltersHeader = req.headers.get(PII_ATTACHMENT_FILTERS_HEADER)
    let piiFiltersJson: string | undefined
    if (rawPiiFiltersHeader !== null) {
      const decoded = decodePiiAttachmentFiltersHeader(rawPiiFiltersHeader)
      if (!decoded.ok) {
        return NextResponse.json({ error: "invalid pii filters" }, { status: 400 })
      }
      piiFiltersJson = serializePiiAttachmentFilters(decoded.filters)
    }

    const db = getPrimaryDb(env.DB)
    const result = await handleAttachmentUpload(req, env)
    if (!result.ok) return result.response

    const row = await queries.communityAttachment.createAttachment(db, {
      uploaderId: actor.ownerUserId,
      r2Key: result.r2Key,
      thumbnailR2Key: result.thumbnailR2Key,
      filename: result.filename,
      contentType: result.contentType,
      size: result.size,
      width: result.width,
      height: result.height,
      ...(piiFiltersJson ? { piiFilters: piiFiltersJson } : {}),
    })

    return NextResponse.json({
      id: row.id,
      filename: row.filename,
      contentType: result.contentType || "application/octet-stream",
      size: result.size,
      hasThumbnail: result.thumbnailR2Key !== null,
    })
  } catch (err) {
    log.error("attachment_route_failure", {
      route: "channels/[id]/attachments",
      workThreadId: actor.workThreadId,
      cause: err instanceof Error ? err.stack ?? err.message : String(err),
    })
    return NextResponse.json({ error: "internal error", code: "internal" }, { status: 500 })
  }
}
