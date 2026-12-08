import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { replaceForumTagsForActor } from "@/lib/community/server/forum-tag-operations.server"

/** Replace the tag set on a forum opener message. */
export const PUT = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const messageId = ctx.params?.id
  if (!messageId) return writeError("missing message id", 400)

  const [raw, rawErr] = await parseJsonBody<unknown>(req)
  if (rawErr) return rawErr
  const db = getPrimaryDb(ctx.env.DB)
  const result = await replaceForumTagsForActor(db, {
    messageId,
    userId: ctx.userId,
    tags: raw && typeof raw === "object" ? (raw as { tags?: unknown }).tags : undefined,
  })
  if (!result.ok) return writeError(result.error, result.status)

  return writeJSON({ tags: result.value.tags })
})
