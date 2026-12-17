import { canonicalCommunityUserImage } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getDb } from "../../services/db"
import { stripMessageRowPiiFilterMetadataForViewer } from "../../services/message-payload"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import type { AppEnv } from "../../types"

export const messageBatchRoutes = new Hono<AppEnv>()
  .post("/batch", requireHumanAuth(), async (c) => {
    let body: { channelId?: unknown; ids?: unknown; firstInChannelIds?: unknown }
    try {
      body = (await c.req.raw.json()) as typeof body
    } catch {
      return c.json({ error: "invalid request body" }, 400)
    }
    const ids = Array.isArray(body.ids)
      ? body.ids.filter((id): id is string => typeof id === "string")
      : []
    const firstInChannelIds = Array.isArray(body.firstInChannelIds)
      ? [...new Set(body.firstInChannelIds.filter((id): id is string => typeof id === "string"))]
      : []
    if (ids.length > 100 || firstInChannelIds.length > 100) {
      return c.json({ error: "too many ids" }, 400)
    }
    if (typeof body.channelId !== "string") {
      return c.json({ error: "channelId is required" }, 400)
    }

    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const parentAccess = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!parentAccess.ok) return c.json({ error: parentAccess.error }, parentAccess.status)
    const [rawMessages, childThreads] = await Promise.all([
      ids.length > 0
        ? queries.communityMessage.getMessagesByIdsInScope(db, ids, { channelId: body.channelId })
        : Promise.resolve([]),
      firstInChannelIds.length > 0
        ? queries.communityChannel.getDirectChildThreadsByIds(db, body.channelId, firstInChannelIds)
        : Promise.resolve([]),
    ])
    if (childThreads.length !== firstInChannelIds.length) {
      return c.json({ error: "thread not found" }, 404)
    }
    const firstMessageRows = firstInChannelIds.length > 0
      ? await queries.communityMessage.getFirstMessageResourcesByChannelIds(db, firstInChannelIds)
      : []
    const messages = rawMessages.map((row) => {
      const cleaned = stripMessageRowPiiFilterMetadataForViewer(row, userId)
      const { authorEmail: _authorEmail, ...rest } = cleaned
      return {
        ...rest,
        authorImage: canonicalCommunityUserImage(
          row.authorId,
          row.authorImage,
          row.authorAvatarVersion ?? 0,
        ),
      }
    })
    const firstMessages = firstMessageRows.map(({ channelId, content }) => ({ channelId, content }))
    return c.json({ messages, firstMessages })
  })
  .post("/tags/batch", requireHumanAuth(), async (c) => {
    let body: { channelId?: unknown; messageIds?: unknown }
    try {
      body = (await c.req.raw.json()) as typeof body
    } catch {
      return c.json({ error: "invalid request body" }, 400)
    }
    const ids = Array.isArray(body.messageIds)
      ? body.messageIds.filter((id): id is string => typeof id === "string")
      : []
    if (ids.length > 100) return c.json({ error: "too many ids" }, 400)
    if (typeof body.channelId !== "string") {
      return c.json({ error: "channelId is required" }, 400)
    }
    const userId = c.get("humanAuth")!.userId
    const db = getDb(c.env.DB)
    const access = await requireMessageSurfaceAccess(db, body.channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)
    const messages = await queries.communityMessage.getMessagesByIdsInScope(db, ids, {
      channelId: body.channelId,
    })
    const tags = await queries.communityMessageTag.listTagsForMessages(
      db,
      messages.map((message) => message.id),
    )
    return c.json({ tags })
  })
