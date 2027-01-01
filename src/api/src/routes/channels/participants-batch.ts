import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { getDb } from "../../services/db"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

export const channelParticipantsBatchRoutes = new Hono<AppEnv>().post(
  "/participants/batch",
  requireHumanAuth(),
  async (c) => {
    let body: { parentChannelId?: unknown; channelIds?: unknown; limitPerChannel?: unknown }
    try {
      body = (await c.req.raw.json()) as typeof body
    } catch {
      return apiError(c, 400, "invalid_request", "invalid request body")
    }
    const ids = Array.isArray(body.channelIds)
      ? [...new Set(body.channelIds.filter((id): id is string => typeof id === "string"))]
      : []
    if (ids.length > 100) return apiError(c, 400, "invalid_request", "too many ids")
    if (typeof body.parentChannelId !== "string") {
      return apiError(c, 400, "invalid_request", "parentChannelId is required")
    }
    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const parentAccess = await requireMessageSurfaceAccess(db, body.parentChannelId, userId)
    if (!parentAccess.ok) return c.json({ error: parentAccess.error }, parentAccess.status)
    const parentChannel = parentAccess.value.channel
    const childThreads = await queries.communityChannel.getDirectChildThreadsByIds(
      db,
      body.parentChannelId,
      ids,
      { includeArchived: parentChannel.type === "forum" },
    )
    if (childThreads.length !== ids.length) {
      return apiError(c, 404, "thread_not_found", "thread not found")
    }
    const limitPerChannel = body.limitPerChannel
    if (
      limitPerChannel !== undefined
      && (typeof limitPerChannel !== "number"
        || !Number.isInteger(limitPerChannel)
        || limitPerChannel < 1
        || limitPerChannel > 10)
    ) {
      return apiError(
        c,
        400,
        "invalid_request",
        "limitPerChannel must be an integer between 1 and 10",
      )
    }
    const rawParticipants =
      limitPerChannel === undefined
        ? await queries.communityThread.listParticipantsForChannels(db, ids)
        : await queries.communityThread.listParticipantsForChannels(db, ids, limitPerChannel)
    const participants = getActorEgress(c, db, userId).projectBatchThreadParticipants(rawParticipants)
    return c.json({ participants })
  },
)
