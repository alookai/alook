import { withAuth } from "@/lib/middleware/auth-policy"
import { queries, withD1Retry } from "@ameyateams/shared"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const snapshot = await withD1Retry(
    () => queries.communityReadState.getAccountReadStateSnapshot(db, ctx.userId),
    { route: "community/read-state-snapshot" },
  )
  return writeJSON(snapshot)
})
