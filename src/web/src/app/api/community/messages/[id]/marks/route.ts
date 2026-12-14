import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { requireMessageSurfaceAccess } from "@/lib/community/server/permissions.server"

/**
 * Marks are keyed by the authenticated user and message. A supplied user id
 * must not select another user's mark.
 */

// Toggle-on: mark a message for the current user. Idempotent — a re-mark hits
// UNIQUE(userId, messageId) and no-ops (markMessage uses onConflictDoNothing),
// so the client can call it without a 409 dance.
export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const [body, bodyErr] = await parseJsonBody<{ channelId?: string }>(req)
  if (bodyErr) return bodyErr

  const messageId = ctx.params?.id
  if (!messageId) return writeError("missing message id", 400)
  if (!body.channelId) return writeError("missing channelId", 400)

  // You can only mark a message you can see — gate on the channel's message
  // surface so a blocked DM cannot accept a new invisible mark.
  const auth = await requireMessageSurfaceAccess(db, body.channelId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  // The target message must belong to the channel the caller claims — prevents
  // marking a message via a channel the caller can see but the message isn't in.
  const target = await queries.communityMessage.getMessage(db, messageId)
  if (!target || target.channelId !== body.channelId || target.deletedAt) {
    return writeError("message not found", 404)
  }

  await queries.communityMessageMark.markMessage(db, {
    userId: ctx.userId,
    channelId: body.channelId,
    messageId,
  })

  return writeJSON({ ok: true })
})

// Toggle-off: unmark a message for the current user. Self-scoped — deletes only
// ctx.userId's own row; another user's mark on the same message is untouched
// (0-row no-op). Returns ok whether or not a row existed (idempotent).
export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const messageId = ctx.params?.id
  if (!messageId) return writeError("missing message id", 400)

  await queries.communityMessageMark.unmarkMessage(db, {
    userId: ctx.userId,
    messageId,
  })

  return writeJSON({ ok: true })
})

// Menu-open check: is THIS message marked by the current user? Self-scoped
// (WHERE userId=ctx.userId) — answers "did *I* mark it", never "did anyone",
// so it can't leak another user's private mark state. One-row index lookup.
export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const messageId = ctx.params?.id
  if (!messageId) return writeError("missing message id", 400)

  const db = getDb(ctx.env.DB)
  const marked = await queries.communityMessageMark.isMessageMarked(
    db,
    ctx.userId,
    messageId,
  )

  return writeJSON({ marked })
})
