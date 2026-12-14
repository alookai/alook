import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isUniqueConstraintError, MAX_CATEGORY_NAME_LENGTH, WS_EVENTS } from "@alook/shared"
import { fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireServerAdmin } from "@/lib/community/server/permissions.server"

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  const categoryId = ctx.params?.catId
  if (!serverId || !categoryId) return writeError("missing params", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const category = await queries.communityCategory.getCategory(db, categoryId)
  if (!category || category.serverId !== serverId) return writeError("category not found", 404)

  // Only the name is mutable. Category privacy (public/private) is fixed at
  // creation — flipping it would silently widen/tighten channel visibility, so
  // `private` is intentionally NOT accepted here (change it by recreating the
  // category).
  const [body, bodyErr] = await parseJsonBody<{ name?: string }>(req)
  if (bodyErr) return bodyErr

  const changes: { name?: string } = {}
  if (body.name !== undefined) {
    if (typeof body.name !== "string") return writeError("name must be a string", 400)
    const trimmed = body.name.trim()
    if (!trimmed || trimmed.length > MAX_CATEGORY_NAME_LENGTH) {
      return writeError(`name must be 1-${MAX_CATEGORY_NAME_LENGTH} characters`, 400)
    }
    changes.name = trimmed
  }

  if (Object.keys(changes).length === 0) {
    return writeError("no changes provided", 400)
  }

  let updated
  try {
    updated = await queries.communityCategory.updateCategory(db, categoryId, changes)
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return writeError("a category with this name already exists", 409)
    }
    throw err
  }
  if (!updated) return writeError("category not found", 404)

  await fanOutToServerMembers(serverId, {
    type: WS_EVENTS.CATEGORY_UPDATE,
    serverId,
    categoryId,
    changes,
  })

  return writeJSON(updated)
})

export const DELETE = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  const categoryId = ctx.params?.catId
  if (!serverId || !categoryId) return writeError("missing params", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const category = await queries.communityCategory.getCategory(db, categoryId)
  if (!category || category.serverId !== serverId) return writeError("category not found", 404)

  // Deleting a non-empty category would `set null` its channels' categoryId,
  // silently re-classifying private channels as public (visible to everyone)
  // while leaving stale channel_member rows. Block it; admin moves/deletes the
  // channels first.
  const hasChannels = await queries.communityCategory.hasChannels(db, categoryId)
  if (hasChannels) {
    return writeError("Move or delete its channels first", 409)
  }

  const deleted = await queries.communityCategory.deleteCategory(db, categoryId)
  if (!deleted) return writeError("category not found", 404)

  await fanOutToServerMembers(serverId, {
    type: WS_EVENTS.CATEGORY_DELETE,
    serverId,
    categoryId,
  })

  return new Response(null, { status: 204 })
})
