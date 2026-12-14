import { withAuth } from "@/lib/middleware/auth-policy"
import { queries, withD1Retry } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"

function parseSinceRevision(url: string): number | undefined {
  const raw = new URL(url).searchParams.get("sinceRevision")
  if (raw === null || !/^\d+$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export const GET = withAuth(humanAuthPolicy, async (req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const sinceRevision = parseSinceRevision(req.url)
  const snapshot = await withD1Retry(
    () => sinceRevision !== undefined
      ? queries.communityReadState.getAccountReadStateSnapshot(db, ctx.userId, { sinceRevision })
      : queries.communityReadState.getAccountReadStateSnapshot(db, ctx.userId),
    { route: "community/read-state-snapshot" },
  )
  return writeJSON(snapshot)
})
