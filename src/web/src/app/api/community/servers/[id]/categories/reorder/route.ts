import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { WS_EVENTS } from "@alook/shared"
import { fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireServerAdmin } from "@/lib/community/server/permissions.server"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [body, bodyErr] = await parseJsonBody<{ categoryIds?: string[] }>(req)
  if (bodyErr) return bodyErr

  if (!Array.isArray(body.categoryIds) || body.categoryIds.length === 0) {
    return writeError("categoryIds must be a non-empty array", 400)
  }
  const unique = new Set(body.categoryIds)
  if (unique.size !== body.categoryIds.length) {
    return writeError("categoryIds must be unique", 400)
  }

  const categories = await queries.communityCategory.getCategoriesByIds(db, body.categoryIds)
  if (categories.length !== body.categoryIds.length) {
    return writeError("one or more categories not found", 404)
  }
  if (categories.some((c) => c.serverId !== serverId)) {
    return writeError("category does not belong to this server", 400)
  }

  const updated = await queries.communityCategory.reorderCategories(db, serverId, body.categoryIds)
  if (updated.length !== body.categoryIds.length) {
    return writeError("category order changed concurrently", 409)
  }

  await fanOutToServerMembers(serverId, {
    type: WS_EVENTS.CATEGORY_REORDER,
    serverId,
    categories: body.categoryIds.map((id, i) => ({ id, position: i })),
  })

  return writeJSON({ ok: true })
})
