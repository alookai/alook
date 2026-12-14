import { withAuth } from "@/lib/middleware/auth-policy"
import { CommunityCategoryResourceSchema } from "@alook/shared"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { isUniqueConstraintError, MAX_CATEGORY_NAME_LENGTH, WS_EVENTS } from "@alook/shared"
import { fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireServerAdmin, requireServerMember } from "@/lib/community/server/permissions.server"
import { readCommunityServerCategoryRows } from "@/lib/community/server/server-directory.server"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)
  const db = getDb(ctx.env.DB)
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)
  const categories = await readCommunityServerCategoryRows(db, serverId)
  return writeJSON({ categories: categories.map(row => CommunityCategoryResourceSchema.strip().parse({ ...row, private: !!row.private })) })
})

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("missing server id", 400)

  const db = getPrimaryDb(ctx.env.DB)
  const auth = await requireServerAdmin(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const [body, bodyErr] = await parseJsonBody<{ name?: string; private?: boolean }>(req)
  if (bodyErr) return bodyErr

  if (!body.name || typeof body.name !== "string") {
    return writeError("name is required", 400)
  }
  const name = body.name.trim()
  if (!name || name.length > MAX_CATEGORY_NAME_LENGTH) {
    return writeError(`name must be 1-${MAX_CATEGORY_NAME_LENGTH} characters`, 400)
  }

  // requireServerAdmin above already guarantees admin/owner, so main's
  // per-member private-create check is redundant here. Keep the unique-name
  // 409 wrapper.
  let row
  try {
    row = await queries.communityCategory.createCategory(db, {
      serverId,
      name,
      private: body.private,
      creatorId: ctx.userId,
    })
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return writeError("a category with this name already exists", 409)
    }
    throw err
  }

  const category = CommunityCategoryResourceSchema.strip().parse({ ...row, private: !!row.private })

  void fanOutToServerMembers(serverId, {
    type: WS_EVENTS.CATEGORY_CREATE,
    serverId,
    category,
  })

  return writeJSON({ category }, 201)
})
