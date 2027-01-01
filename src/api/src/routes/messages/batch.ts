import { scopeForChannel } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { getDb } from "../../services/db"
import { stripMessageRowPiiFilterMetadataForViewer } from "../../services/message-payload"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"
import { parseJsonBody } from "../route-helpers"

export const messageBatchRoutes = new Hono<AppEnv>()
  .post("/batch", requireHumanAuth(), async (c) => {
    const [body, bodyErr] = await parseJsonBody<{
      channelId?: unknown
      ids?: unknown
      firstInChannelIds?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((id): id is string => typeof id === "string")
      : []
    const firstInChannelIds = Array.isArray(body.firstInChannelIds)
      ? [...new Set(body.firstInChannelIds.filter((id): id is string => typeof id === "string"))]
      : []
    if (ids.length > 100 || firstInChannelIds.length > 100) {
      return apiError(c, 400, "batch_too_many_ids", "too many ids")
    }
    if (typeof body.channelId !== "string") {
      return apiError(c, 400, "missing_channel_id", "channelId is required")
    }

    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const parentAccess = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!parentAccess.ok) {
      const code = parentAccess.status === 404 ? "channel_not_found" : "forbidden"
      return apiError(c, parentAccess.status, code, parentAccess.error)
    }
    const parentChannel = parentAccess.value.channel
    const [rawMessages, childThreads] = await Promise.all([
      ids.length > 0
        ? queries.communityMessage.getMessagesByIdsInScope(db, ids, { channelId: body.channelId })
        : Promise.resolve([]),
      firstInChannelIds.length > 0
        ? queries.communityChannel.getDirectChildThreadsByIds(db, body.channelId, firstInChannelIds, {
            includeArchived: parentChannel.type === "forum",
          })
        : Promise.resolve([]),
    ])
    if (childThreads.length !== firstInChannelIds.length) {
      return apiError(c, 404, "thread_not_found", "thread not found")
    }
    const firstMessageRows = firstInChannelIds.length > 0
      ? await queries.communityMessage.getFirstMessageResourcesByChannelIds(db, firstInChannelIds)
      : []
    const egress = getActorEgress(c, db, userId)
    const projected = await egress.projectBatchMessages(
      scopeForChannel(userId, parentChannel),
      rawMessages,
    )
    const messages = projected.map((row) => stripMessageRowPiiFilterMetadataForViewer(row, userId))
    const firstMessages = firstMessageRows.map(({ channelId, content }) => ({ channelId, content }))
    return c.json({ messages, firstMessages })
  })
  .post("/tags/batch", requireHumanAuth(), async (c) => {
    const [body, bodyErr] = await parseJsonBody<{ channelId?: unknown; messageIds?: unknown }>(
      c.req.raw,
    )
    if (bodyErr) return bodyErr
    const ids = Array.isArray(body.messageIds)
      ? body.messageIds.filter((id): id is string => typeof id === "string")
      : []
    if (ids.length > 100) return apiError(c, 400, "batch_too_many_ids", "too many ids")
    if (typeof body.channelId !== "string") {
      return apiError(c, 400, "missing_channel_id", "channelId is required")
    }
    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const access = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!access.ok) {
      return apiError(c, access.status, access.status === 404 ? "channel_not_found" : "forbidden", access.error)
    }
    const messages = await queries.communityMessage.getMessagesByIdsInScope(db, ids, {
      channelId: body.channelId,
    })
    const tags = await queries.communityMessageTag.listTagsForMessages(
      db,
      messages.map((message) => message.id),
    )
    return c.json({ tags })
  })
