import { withAuth } from "@/lib/middleware/auth-policy"
import { AccountAttentionSnapshotSchema, COMMUNITY_INBOX_CONTEXT_HEADER, DEFAULT_INBOX_PAGE_SIZE, MAX_INBOX_PAGE_SIZE } from "@alook/shared"
import { queries, readOrStale } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { hydrateAttentionResources } from "@/lib/community/server/attention-resources.server"
import { parseBoundedInt } from "@/lib/community/messages/messages"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"

export const GET = withAuth(humanAuthPolicy, async (request, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const url = new URL(request.url)
  const limit = parseBoundedInt(
    url.searchParams.get("limit"),
    DEFAULT_INBOX_PAGE_SIZE,
    MAX_INBOX_PAGE_SIZE,
  )
  const includeCategories = request.headers.get(COMMUNITY_INBOX_CONTEXT_HEADER) === "1"
  const { value, stale } = await readOrStale(
    async () => {
      if (typeof queries.communityAttention.getAccountAttentionProjectionWithChannels === "function") {
        const { projection, prefetchedChannels } = await queries.communityAttention.getAccountAttentionProjectionWithChannels(db, ctx.userId, limit)
        return hydrateAttentionResources(db, ctx.userId, projection, includeCategories, prefetchedChannels)
      }
      return hydrateAttentionResources(db, ctx.userId, await queries.communityAttention.getAccountAttentionProjection(db, ctx.userId, limit), includeCategories)
    },
    {
      resources: { viewerId: ctx.userId, servers: [], serverMemberships: [], channels: [], memberships: [], profiles: [], messages: [] },
      scopes: [],
      items: [],
      limit,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [],
        profiles: [],
        messages: [],
      },
    },
    { route: "community/attention" },
  )
  if (stale) return writeJSON({ ...value, stale: true })
  return writeJSON(AccountAttentionSnapshotSchema.parse(value))
})
