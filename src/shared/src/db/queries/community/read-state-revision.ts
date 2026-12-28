import { and, eq, exists, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { SQLiteInsertSelectQueryBuilder } from "drizzle-orm/sqlite-core";
import { communityReadStateRevision } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";

export function humanUserExistsCondition(db: Database, userId: SQLWrapper) {
  return exists(db.select({ id: user.id }).from(user).where(and(
    eq(user.id, userId), eq(user.isBot, false),
  )));
}

/**
 * Bulk sibling used by destructive mutations that may replace/remove rows for
 * several human accounts at once. `condition` is evaluated inside the same D1
 * batch immediately before the destructive statement, so a raced loser does
 * not mint revisions for a mutation it did not commit.
 */
export function advanceReadStateRevisionsForUsersBuilder(
  db: Database,
  userIds: string[],
  condition: SQL<unknown>,
  opts?: { bumpFullSync?: boolean; bumpFullSyncUserIds?: readonly string[] },
) {
  const ids = JSON.stringify([...new Set(userIds)]);
  const fullSyncAll = opts?.bumpFullSync === true;
  const fullSyncList = !fullSyncAll && opts?.bumpFullSyncUserIds && opts.bumpFullSyncUserIds.length > 0
    ? [...new Set(opts.bumpFullSyncUserIds)]
    : null;
  const fullSyncJson = fullSyncList ? JSON.stringify(fullSyncList) : null;
  const selected = db
    .select({
      userId: sql<string>`CAST(value AS TEXT)`.as("user_id"),
      revision: sql<number>`1`.as("revision"),
      fullSyncRevision: fullSyncAll
        ? sql<number>`1`.as("full_sync_revision")
        : fullSyncJson
          ? sql<number>`
              CASE
                WHEN CAST(value AS TEXT) IN (
                  SELECT CAST(value AS TEXT) FROM json_each(${fullSyncJson})
                ) THEN 1
                ELSE 0
              END
            `.as("full_sync_revision")
          : sql<number>`0`.as("full_sync_revision"),
    })
    .from(sql`json_each(${ids})`)
    .where(condition);
  return db
    .insert(communityReadStateRevision)
    .select(selected)
    .onConflictDoUpdate({
      target: communityReadStateRevision.userId,
      set: {
        revision: sql`${communityReadStateRevision.revision} + 1`,
        ...(fullSyncAll
          ? { fullSyncRevision: sql`${communityReadStateRevision.revision} + 1` }
          : fullSyncJson
            ? {
                fullSyncRevision: sql`
                  CASE
                    WHEN ${communityReadStateRevision.userId} IN (
                      SELECT CAST(value AS TEXT) FROM json_each(${fullSyncJson})
                    ) THEN ${communityReadStateRevision.revision} + 1
                    ELSE ${communityReadStateRevision.fullSyncRevision}
                  END
                `,
              }
            : {}),
      },
    })
    .returning({
      userId: communityReadStateRevision.userId,
      revision: communityReadStateRevision.revision,
    });
}

export const readStateRevisionSelectColumns = (userId: SQLWrapper) => ({
  userId: sql<string>`${userId}`.as("user_id"),
  revision: sql<number>`1`.as("revision"),
  fullSyncRevision: sql<number>`0`.as("full_sync_revision"),
});

export type ReadStateRevisionSelectQuery = SQLiteInsertSelectQueryBuilder<typeof communityReadStateRevision>;

export function upsertReadStateRevisionsFromSelect(
  db: Database,
  selected: ReadStateRevisionSelectQuery,
) {
  return db
    .insert(communityReadStateRevision)
    .select(selected)
    .onConflictDoUpdate({
      target: communityReadStateRevision.userId,
      set: {
        revision: sql`${communityReadStateRevision.revision} + 1`,
      },
    })
    .returning({
      userId: communityReadStateRevision.userId,
      revision: communityReadStateRevision.revision,
    });
}

