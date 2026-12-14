import { queries, withD1Retry, type Database } from "@alook/shared/db"

export function parseSinceRevision(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || !/^\d+$/.test(raw)) return undefined
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

export async function getAccountReadState(
  db: Database,
  userId: string,
  sinceRevision?: number,
) {
  return await withD1Retry(
    () => sinceRevision !== undefined
      ? queries.communityReadState.getAccountReadStateSnapshot(db, userId, { sinceRevision })
      : queries.communityReadState.getAccountReadStateSnapshot(db, userId),
    { route: "community/read-state-snapshot" },
  )
}
