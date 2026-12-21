import { canonicalCommunityUserImage } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

export const channelParticipantsBatchRoutes = new Hono<AppEnv>().post(
  "/participants/batch",
  requireHumanAuth(),
  async (c) => {
    const [body, bodyErr] = await parseJsonBody<{
      parentChannelId?: unknown
      channelIds?: unknown
      limitPerChannel?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr
    const ids = Array.isArray(body.channelIds)
      ? [...new Set(body.channelIds.filter((id): id is string => typeof id === "string"))]
      : []
    if (ids.length > 100) return c.json({ error: "too many ids" }, 400)
    if (typeof body.parentChannelId !== "string") {
      return c.json({ error: "parentChannelId is required" }, 400)
    }
    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const parentAccess = await requireMessageSurfaceAccess(db, body.parentChannelId, userId)
    if (!parentAccess.ok) return c.json({ error: parentAccess.error }, parentAccess.status)
    const childThreads = await queries.communityChannel.getDirectChildThreadsByIds(
      db,
      body.parentChannelId,
      ids,
    )
    if (childThreads.length !== ids.length) return c.json({ error: "thread not found" }, 404)
    const limitPerChannel = body.limitPerChannel
    if (
      limitPerChannel !== undefined
      && (typeof limitPerChannel !== "number"
        || !Number.isInteger(limitPerChannel)
        || limitPerChannel < 1
        || limitPerChannel > 10)
    ) {
      return c.json({ error: "limitPerChannel must be an integer between 1 and 10" }, 400)
    }
    const rawParticipants =
      limitPerChannel === undefined
        ? await queries.communityThread.listParticipantsForChannels(db, ids)
        : await queries.communityThread.listParticipantsForChannels(db, ids, limitPerChannel)
    const participants = rawParticipants.map((p) => ({
      ...p,
      userImage: canonicalCommunityUserImage(p.userId, p.userImage, p.userAvatarVersion),
    }))
    return c.json({ participants })
  },
)
