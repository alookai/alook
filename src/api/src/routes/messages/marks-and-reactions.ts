import {
  canonicalCommunityUserImage,
  parseCommunityReactionDetailsRead,
  WS_EVENTS,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe } from "../../services/fanout"
import { parseBoundedInt } from "../../services/member-dto"
import {
  authorizeReaction,
  removeReactionForActor,
  setReactionForActor,
} from "../../services/message-properties"
import { requireMessageSurfaceAccess } from "../../services/permissions"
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
    if (!messageId) return apiError(c, 400, "missing_message_id", "missing message id")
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
    if (!messageId) return apiError(c, 400, "missing_message_id", "missing message id")
    if (!body.channelId) return apiError(c, 400, "missing_channel_id", "missing channelId")

    const userId = c.get("humanAuth")!.userId
    const auth = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!auth.ok) {
      return apiError(c, auth.status, auth.status === 404 ? "channel_not_found" : "forbidden", auth.error)
    }

    const target = await queries.communityMessage.getMessage(db, messageId)
    if (!target || target.channelId !== body.channelId || target.deletedAt) {
      return apiError(c, 404, "message_not_found", "message not found")
    }

    await queries.communityMessageMark.markMessage(db, {
      userId,
      channelId: body.channelId,
      messageId,
    })
    void broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
      type: WS_EVENTS.MESSAGE_MARK_CHANGED,
      messageId,
      channelId: body.channelId,
      marked: true,
    })

    return c.json({ ok: true })
  })
  .delete("/:id/marks", requireHumanAuth(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const messageId = c.req.param("id")
    if (!messageId) return apiError(c, 400, "missing_message_id", "missing message id")
    const userId = c.get("humanAuth")!.userId

    const removed = await queries.communityMessageMark.unmarkMessage(db, { userId, messageId })
    if (removed) {
      void broadcastToUserSafe(makeFanoutDeps(c, db), userId, {
        type: WS_EVENTS.MESSAGE_MARK_CHANGED,
        messageId,
        channelId: removed.channelId,
        marked: false,
      })
    }
    return c.json({ ok: true })
  })
  .get("/:id/reactions", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "human") return apiError(c, 401, "human_session_required", "human session required")
    const messageId = c.req.param("id")
    if (!messageId) return apiError(c, 400, "missing_message_id", "missing message id")

    const searchParams = new URL(c.req.url).searchParams
    const rawEmoji = searchParams.get("emoji")
    const emoji = rawEmoji?.trim() || undefined
    if (rawEmoji !== null && !emoji) return apiError(c, 400, "invalid_emoji", "invalid emoji")
    const rawLimit = searchParams.get("limit")
    const rawCursor = searchParams.get("cursor")
    const cursor = validateReactionDetailsCursor(rawCursor, emoji)
    if (cursor === null) return apiError(c, 400, "invalid_cursor", "invalid cursor")

    const db = getDb(c.env.DB)
    const access = await authorizeReaction(db, messageId, actor.userId)
    if (!access.ok) {
      return apiError(c, access.status, access.status === 404 ? "message_not_found" : "forbidden", access.error)
    }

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
    if (actor.kind === "bot") return apiError(c, 404, "not_found", "not found")

    const messageId = c.req.param("id")
    const rawEmoji = c.req.param("emoji")
    if (!messageId || messageId === "resolve" || !rawEmoji) {
      return apiError(c, 400, "missing_params", "missing params")
    }

    const emoji = decodeReactionEmojiParam(c.req.url, rawEmoji)
    if (emoji === null) return apiError(c, 400, "invalid_emoji", "invalid emoji")
    const db = getPrimaryDb(c.env.DB)

    const result = await setReactionForActor(makeFanoutDeps(c, db), {
      messageId,
      userId: actor.userId,
      emoji,
    })
    if (!result.ok) {
      return apiError(
        c,
        result.status,
        result.status === 404 ? "message_not_found" : result.status === 403 ? "forbidden" : "invalid_reaction",
        result.error,
      )
    }
    if (!result.value.changed) return c.json({ ok: true, duplicate: true })
    return c.json(result.value.reaction)
  })
  .delete("/:id/reactions/:emoji", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind === "bot") return apiError(c, 404, "not_found", "not found")

    const messageId = c.req.param("id")
    const rawEmoji = c.req.param("emoji")
    if (!messageId || !rawEmoji) return apiError(c, 400, "missing_params", "missing params")

    const emoji = decodeReactionEmojiParam(c.req.url, rawEmoji)
    if (emoji === null) return apiError(c, 400, "invalid_emoji", "invalid emoji")
    const db = getPrimaryDb(c.env.DB)
    const result = await removeReactionForActor(makeFanoutDeps(c, db), {
      messageId,
      userId: actor.userId,
      emoji,
    })
    if (!result.ok) {
      return apiError(
        c,
        result.status,
        result.status === 404 ? "message_not_found" : result.status === 403 ? "forbidden" : "invalid_reaction",
        result.error,
      )
    }

    return new Response(null, { status: 204 })
  })
