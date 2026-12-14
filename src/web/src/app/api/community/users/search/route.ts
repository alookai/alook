import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { getDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { CommunityUserSearchReadSchema, MIN_SEARCH_LENGTH, MAX_SEARCH_LENGTH, DEFAULT_USER_SEARCH_LIMIT, parseNameAndTag } from "@alook/shared"
import { canonicalUserImage } from "@/lib/community/storage"

export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const url = new URL(req.url)
  const q = url.searchParams.get("q")?.trim()

  if (!q) return writeError("query parameter q is required", 400)
  if (q.length < MIN_SEARCH_LENGTH) {
    return writeError(`query must be at least ${MIN_SEARCH_LENGTH} characters`, 400)
  }
  if (q.length > MAX_SEARCH_LENGTH) {
    return writeError(`query must be ≤ ${MAX_SEARCH_LENGTH} characters`, 400)
  }

  const db = getDb(ctx.env.DB)

  // `ada#0042` → exact (name, discriminator) match so users can disambiguate
  // two people with the same name. Other searches match the name prefix.
  const tagged = parseNameAndTag(q)
  const users = tagged
    ? await queries.user.searchUsersByName(db, tagged.name, {
        excludeUserId: ctx.userId,
        discriminator: tagged.discriminator,
        limit: DEFAULT_USER_SEARCH_LIMIT,
      })
    : await queries.user.searchUsersByName(db, q, {
        excludeUserId: ctx.userId,
        limit: DEFAULT_USER_SEARCH_LIMIT,
      })

  return writeJSON(CommunityUserSearchReadSchema.parse({
    users: users.map((u) => ({
      id: u.id,
      name: u.name,
      image: canonicalUserImage(u.id, u.image, u.avatarVersion),
      avatarVersion: u.avatarVersion,
      discriminator: u.discriminator,
    })),
  }))
})
