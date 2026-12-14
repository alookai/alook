import { canonicalCommunityUserImage, parseCommunityReactionDetailsRead } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { parseBoundedInt } from "../../services/member-dto"
import {
  authorizeReaction,
  removeReactionForActor,
  setReactionForActor,
} from "../../services/message-properties"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import { resolveMessageRefForBot } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, parseJsonBody } from "../route-helpers"

const DEFAULT_REACTION_DETAILS_LIMIT = 100
const MAX_REACTION_DETAILS_LIMIT = 200

function validateReactionDetailsCursor(
  raw: string | null,
  emoji: string | undefined,
): string | undefined | null {
  if (!raw) return undefined
  if (emoji !== undefined) {
    const separator = raw.indexOf("|")
    if (separator <= 0 || separator === raw.length - 1 || raw.indexOf("|", separator + 1) !== -1) {
      return null
    }
  }
  return raw
}

function decodeReactionEmojiParam(reqUrl: string, fallbackParam: string | undefined): string | null {
  const pathname = new URL(reqUrl).pathname
  const rawSegment = pathname.slice(pathname.lastIndexOf("/") + 1)
  if (!rawSegment) return fallbackParam || null
  try {
    return decodeURIComponent(rawSegment)
  } catch {
    return null
  }
}

export const messageMarksAndReactionsRoutes = new Hono<AppEnv>()
  .get("/:id/marks", requireHumanAuth(), async (c) => {
    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing message id" }, 400)
    const userId = c.get("humanAuth")!.userId

    const db = getDb(c.env.DB)
    const marked = await queries.communityMessageMark.isMessageMarked(db, userId, messageId)
    return c.json({ marked })
  })
  .put("/:id/marks", requireHumanAuth(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const [body, bodyErr] = await parseJsonBody<{ channelId?: string }>(c.req.raw)
    if (bodyErr) return bodyErr

    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing message id" }, 400)
    if (!body.channelId) return c.json({ error: "missing channelId" }, 400)

    const userId = c.get("humanAuth")!.userId
    const auth = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const target = await queries.communityMessage.getMessage(db, messageId)
    if (!target || target.channelId !== body.channelId || target.deletedAt) {
      return c.json({ error: "message not found" }, 404)
    }

    await queries.communityMessageMark.markMessage(db, {
      userId,
      channelId: body.channelId,
      messageId,
    })

    return c.json({ ok: true })
  })
  .delete("/:id/marks", requireHumanAuth(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing message id" }, 400)
    const userId = c.get("humanAuth")!.userId

    await queries.communityMessageMark.unmarkMessage(db, { userId, messageId })
    return c.json({ ok: true })
  })
  .get("/:id/reactions", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human") return c.json({ error: "human session required" }, 401)
    const messageId = c.req.param("id")
    if (!messageId) return c.json({ error: "missing message id" }, 400)

    const searchParams = new URL(c.req.url).searchParams
    const rawEmoji = searchParams.get("emoji")
    const emoji = rawEmoji?.trim() || undefined
    if (rawEmoji !== null && !emoji) return c.json({ error: "invalid emoji" }, 400)
    const rawLimit = searchParams.get("limit")
    const rawCursor = searchParams.get("cursor")
    const cursor = validateReactionDetailsCursor(rawCursor, emoji)
    if (cursor === null) return c.json({ error: "invalid cursor" }, 400)

    const db = getDb(c.env.DB)
    const access = await authorizeReaction(db, messageId, actor.userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const paginatedRequest = emoji !== undefined || rawLimit !== null || cursor !== undefined
    const limit = parseBoundedInt(
      rawLimit,
      DEFAULT_REACTION_DETAILS_LIMIT,
      MAX_REACTION_DETAILS_LIMIT,
    )

    let actors: Awaited<ReturnType<typeof queries.communityReaction.getReactionDetailsActors>>
    let hasMore: boolean | undefined
    let nextCursor: string | undefined

    if (
      paginatedRequest
      && typeof queries.communityReaction.getReactionDetailsActorsPage === "function"
    ) {
      const page = await queries.communityReaction.getReactionDetailsActorsPage(
        db,
        messageId,
        access.scope,
        { emoji, limit, cursor },
      )
      actors = page.actors
      hasMore = page.hasMore
      nextCursor = page.cursor ?? undefined
    } else {
      actors = await queries.communityReaction.getReactionDetailsActors(db, messageId, access.scope)
    }

    return c.json(
      parseCommunityReactionDetailsRead(
        {
          messageId,
          scope: access.scope,
          ...(emoji !== undefined ? { emoji } : {}),
          actors: actors.map((row) => ({
            userId: row.userId,
            profile: row.profile
              ? {
                  id: row.profile.id,
                  name: row.profile.name,
                  discriminator: row.profile.discriminator,
                  avatar: canonicalCommunityUserImage(
                    row.profile.id,
                    row.profile.image,
                    row.profile.avatarVersion,
                  ),
                  avatarVersion: row.profile.avatarVersion,
                }
              : null,
          })),
          ...(hasMore !== undefined ? { hasMore } : {}),
          ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
        },
        messageId,
        access.scope,
      ),
    )
  })
  .put("/:id/reactions/:emoji", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rawEmoji = c.req.param("emoji")
    if (!rawEmoji) return c.json({ error: "missing params" }, 400)

    const emoji = decodeReactionEmojiParam(c.req.url, rawEmoji)
    if (emoji === null) return c.json({ error: "invalid emoji" }, 400)
    const userId = actor.userId
    const db = getPrimaryDb(c.env.DB)

    let raw: unknown = undefined
    if (actor.kind === "bot") {
      try {
        raw = await c.req.raw.json()
      } catch {
        return c.json({ error: "invalid JSON body" }, 400)
      }
    }
    let messageId = c.req.param("id")
    if (actor.kind === "bot") {
      const target = await resolveMessageRefForBot(db, actor.userId, raw, {
        requireSurfaceAccess: false,
      })
      if (!target.ok) return Response.json({ error: target.error }, { status: target.status })
      messageId = target.messageId
    }
    if (!messageId || messageId === "resolve") {
      return c.json({ error: "missing message id" }, 400)
    }

    const result = await setReactionForActor(makeFanoutDeps(c, db), { messageId, userId, emoji })
    if (!result.ok) return c.json({ error: result.error }, result.status)
    if (!result.value.changed) return c.json({ ok: true, duplicate: true })
    return c.json(result.value.reaction)
  })
  .delete("/:id/reactions/:emoji", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "bot") return c.json({ error: "not found" }, 404)

    const messageId = c.req.param("id")
    const rawEmoji = c.req.param("emoji")
    if (!messageId || !rawEmoji) return c.json({ error: "missing params" }, 400)

    const emoji = decodeReactionEmojiParam(c.req.url, rawEmoji)
    if (emoji === null) return c.json({ error: "invalid emoji" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const result = await removeReactionForActor(makeFanoutDeps(c, db), {
      messageId,
      userId: actor.userId,
      emoji,
    })
    if (!result.ok) return c.json({ error: result.error }, result.status)

    return new Response(null, { status: 204 })
  })
