import { withAuth } from "@/lib/middleware/auth-policy"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"
import { readCommunityBotUsage } from "@/lib/community/server/bots.server"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) =>
  writeJSON(await readCommunityBotUsage(getDb(ctx.env.DB), ctx.userId)),
)
