import { and, asc, eq, exists, inArray, lt, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { ServerRailEntry, ServerRailProjection, ServerRailState } from "../../../community/server-rail";
import {
  MAX_SERVER_RAIL_FOLDERS,
  serverRailTopOrder,
  SERVER_RAIL_MAX_WRITE_STATEMENTS,
} from "../../../community/server-rail";
import {
  communityServerRail,
  communityServerFolder,
  communityServerFolderItem,
  communityServerMember,
} from "../../community-schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";

export function buildServerRailSnapshotStatements(db: Database, userId: string) {
  const currentMember = alias(communityServerMember, "current_member");
  const memberships = db
    .select({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(eq(communityServerMember.userId, userId))
    .orderBy(
      asc(communityServerMember.joinedAt),
      asc(communityServerMember.serverId),
    );
  const folders = db
    .select({
      id: communityServerFolder.id,
      name: communityServerFolder.name,
    })
    .from(communityServerFolder)
    .where(eq(communityServerFolder.userId, userId))
    .orderBy(
      asc(communityServerFolder.id),
    );
  const items = db
    .select({
      folderId: communityServerFolderItem.folderId,
      serverId: communityServerFolderItem.serverId,
    })
    .from(communityServerFolderItem)
    .innerJoin(
      communityServerFolder,
      eq(communityServerFolder.id, communityServerFolderItem.folderId),
    )
    .innerJoin(
      currentMember,
      and(
        eq(currentMember.serverId, communityServerFolderItem.serverId),
        eq(currentMember.userId, userId),
      ),
    )
    .where(eq(communityServerFolder.userId, userId))
    .orderBy(
      asc(communityServerFolder.id),
      asc(communityServerFolderItem.position),
      asc(communityServerFolderItem.serverId),
    );
  const rail = db
    .select({ entries: communityServerRail.entries })
    .from(communityServerRail)
    .where(eq(communityServerRail.userId, userId));
  return [memberships, folders, items, rail] as const;
}

export function projectServerRailSnapshot(
  results: readonly [
    Array<{ serverId: string }>,
    Array<{ id: string; name: string }>,
    Array<{ folderId: string; serverId: string }>,
    Array<{ entries: NonNullable<ServerRailState["topOrder"]> }>,
  ],
): ServerRailState {
  const [membershipRows, folderRows, itemRows, railRows] = results;
  const claimedServerIds = new Set<string>();
  const projectedItemRows = itemRows.filter((row) => {
    if (claimedServerIds.has(row.serverId)) return false;
    claimedServerIds.add(row.serverId);
    return true;
  });
  const projectedFolderIds = new Set(projectedItemRows.map((row) => row.folderId));
  const projectedFolderRows = folderRows.filter((row) => projectedFolderIds.has(row.id));
  const state: ServerRailState = {
    serverIds: membershipRows.map((row) => row.serverId),
    folderIds: projectedFolderRows.map((row) => row.id),
    folders: Object.fromEntries(projectedFolderRows.map((row) => [
      row.id,
      { id: row.id, name: row.name, serverIds: [] },
    ])),
  };
  for (const item of projectedItemRows) {
    state.folders[item.folderId]?.serverIds.push(item.serverId);
  }
  state.topOrder = serverRailTopOrder({ ...state, topOrder: railRows[0]?.entries ?? [] });
  return state;
}

export async function readServerRailSnapshot(
  db: Database,
  userId: string,
): Promise<ServerRailState> {
  const [memberships, folders, items, rail] = buildServerRailSnapshotStatements(db, userId);
  const results = (await db.batch([
    memberships,
    folders,
    items,
    rail,
  ] as any)) as unknown as [
    Array<{ serverId: string }>,
    Array<{ id: string; name: string }>,
    Array<{ folderId: string; serverId: string }>,
    Array<{ entries: NonNullable<ServerRailState["topOrder"]> }>,
  ];
  return projectServerRailSnapshot(results);
}

function idListCte(db: Database, alias: string, ids: readonly string[]) {
  return db.$with(alias).as(
    db.select({
      id: sql<string>`CAST(value AS TEXT)`.as("id"),
      position: sql<number>`CAST(key AS INTEGER)`.as("position"),
    }).from(sql`json_each(${JSON.stringify(ids)})`),
  );
}

function createFolderStatement(
  db: Database,
  userId: string,
  folder: { id: string; name: string },
) {
  const candidate = db.select({
    id: sql<string>`${folder.id}`.as("id"),
    userId: sql<string>`${userId}`.as("user_id"),
    name: sql<string>`${folder.name}`.as("name"),
  }).from(sql`(SELECT 1)`)
    .where(sql`(
      SELECT COUNT(*)
      FROM ${communityServerFolder}
      WHERE ${communityServerFolder.userId} = ${userId}
    ) < ${MAX_SERVER_RAIL_FOLDERS}`);
  return db.insert(communityServerFolder).select(candidate);
}

function ownedFolderIds(db: Database, userId: string) {
  return db.select({ id: communityServerFolder.id })
    .from(communityServerFolder).where(eq(communityServerFolder.userId, userId));
}

function globalReassignedItemCleanupStatement(
  db: Database,
  userId: string,
  serverIds: readonly string[],
) {
  const moved = idListCte(db, "moved_server_ids", serverIds);
  return db.with(moved)
    .delete(communityServerFolderItem)
    .where(and(
      inArray(communityServerFolderItem.serverId, db.select({ id: moved.id }).from(moved)),
      inArray(communityServerFolderItem.folderId, ownedFolderIds(db, userId)),
    ));
}

function clearAffectedFolderItemsStatement(
  db: Database,
  userId: string,
  folderIds: readonly string[],
) {
  const affected = idListCte(db, "affected_folder_ids", folderIds);
  return db.with(affected)
    .delete(communityServerFolderItem)
    .where(and(
      inArray(communityServerFolderItem.folderId, db.select({ id: affected.id }).from(affected)),
      inArray(communityServerFolderItem.folderId, ownedFolderIds(db, userId)),
    ));
}

function deleteFoldersStatement(
  db: Database,
  userId: string,
  folderIds: readonly string[],
) {
  const deleted = idListCte(db, "deleted_folder_ids", folderIds);
  return db.with(deleted)
    .delete(communityServerFolder)
    .where(and(
      eq(communityServerFolder.userId, userId),
      sql`EXISTS (
        SELECT 1 FROM ${deleted}
        WHERE ${deleted.id} = ${communityServerFolder.id}
      )`,
    ));
}

function deleteEmptyFoldersStatement(db: Database, userId: string) {
  return db.delete(communityServerFolder)
    .where(and(
      eq(communityServerFolder.userId, userId),
      sql`NOT EXISTS (
        SELECT 1 FROM ${communityServerFolderItem}
        WHERE ${communityServerFolderItem.folderId} = ${communityServerFolder.id}
      )`,
    ));
}

function deleteDanglingFolderItemsStatement(db: Database, userId: string) {
  return db.delete(communityServerFolderItem)
    .where(and(
      inArray(communityServerFolderItem.folderId, ownedFolderIds(db, userId)),
      sql`NOT EXISTS (
        SELECT 1 FROM ${communityServerMember}
        WHERE ${communityServerMember.serverId} = ${communityServerFolderItem.serverId}
          AND ${communityServerMember.userId} = ${userId}
      )`,
    ));
}

function deleteDuplicateFolderItemsStatement(db: Database, userId: string) {
  const preferredItem = alias(communityServerFolderItem, "preferred_item");
  const preferredFolder = alias(communityServerFolder, "preferred_folder");
  const currentFolder = alias(communityServerFolder, "current_folder");
  return db.delete(communityServerFolderItem).where(and(
    inArray(communityServerFolderItem.folderId, ownedFolderIds(db, userId)),
    exists(
      db.select({ serverId: preferredItem.serverId })
        .from(preferredItem)
        .innerJoin(preferredFolder, eq(preferredFolder.id, preferredItem.folderId))
        .innerJoin(currentFolder, eq(currentFolder.id, communityServerFolderItem.folderId))
        .where(and(
          eq(preferredItem.serverId, communityServerFolderItem.serverId),
          eq(preferredFolder.userId, userId),
          eq(currentFolder.userId, userId),
          lt(preferredFolder.id, currentFolder.id),
        )),
  )));
}

function insertFolderItemsStatement(
  db: Database,
  userId: string,
  rows: Array<{ folderId: string; serverId: string; position: number }>,
) {
  const desired = db.$with("desired_folder_items").as(
    db.select({
      folderId: sql<string>`CAST(json_extract(value, '$.folderId') AS TEXT)`.as("folder_id"),
      serverId: sql<string>`CAST(json_extract(value, '$.serverId') AS TEXT)`.as("server_id"),
      position: sql<number>`CAST(json_extract(value, '$.position') AS INTEGER)`.as("position"),
    }).from(sql`json_each(${JSON.stringify(rows)})`),
  );
  const ownedFolder = alias(communityServerFolder, "owned_folder");
  const ownedMember = alias(communityServerMember, "owned_member");
  const desiredFolderId = sql<string>`"desired_folder_items"."folder_id"`;
  const desiredServerId = sql<string>`"desired_folder_items"."server_id"`;
  const desiredPosition = sql<number>`"desired_folder_items"."position"`.as("position");
  const selected = db.select({
    folderId: ownedFolder.id,
    serverId: ownedMember.serverId,
    position: desiredPosition,
  })
    .from(desired)
    .leftJoin(
      ownedFolder,
      and(eq(ownedFolder.id, desiredFolderId), eq(ownedFolder.userId, userId)),
    )
    .leftJoin(
      ownedMember,
      and(eq(ownedMember.serverId, desiredServerId), eq(ownedMember.userId, userId)),
    );
  return db.with(desired).insert(communityServerFolderItem).select(selected);
}

function normalizeFolderItemPositionsStatement(db: Database, userId: string) {
  const ranked = db.$with("ranked_folder_items").as(
    db.select({
      folderId: communityServerFolderItem.folderId,
      serverId: communityServerFolderItem.serverId,
      position: sql<number>`ROW_NUMBER() OVER (
        PARTITION BY ${communityServerFolderItem.folderId}
        ORDER BY COALESCE(${communityServerFolderItem.position}, 0), ${communityServerFolderItem.serverId}
      ) - 1`.as("position"),
    })
      .from(communityServerFolderItem)
      .innerJoin(
        communityServerFolder,
        eq(communityServerFolder.id, communityServerFolderItem.folderId),
      )
      .where(eq(communityServerFolder.userId, userId)),
  );
  return db.with(ranked)
    .update(communityServerFolderItem)
    .set({
      position: sql<number>`(
        SELECT ${ranked.position} FROM ${ranked}
        WHERE ${ranked.folderId} = ${communityServerFolderItem.folderId}
          AND ${ranked.serverId} = ${communityServerFolderItem.serverId}
      )`,
    })
    .where(and(
      inArray(communityServerFolderItem.folderId, ownedFolderIds(db, userId)),
      sql`EXISTS (
      SELECT 1 FROM ${ranked}
      WHERE ${ranked.folderId} = ${communityServerFolderItem.folderId}
        AND ${ranked.serverId} = ${communityServerFolderItem.serverId}
    )`));
}

export function buildServerRailWriteStatements(
  db: Database,
  userId: string,
  projection: ServerRailProjection,
) {
  const statements: any[] = [
    deleteDanglingFolderItemsStatement(db, userId),
    deleteDuplicateFolderItemsStatement(db, userId),
    deleteEmptyFoldersStatement(db, userId),
  ];
  const itemFolderIds = new Set([
    ...projection.affectedFolderIds.filter((id) => !projection.deletedFolderIds.includes(id)),
    ...projection.createdFolders.map((folder) => folder.id),
  ]);
  const desiredItems = [...itemFolderIds].flatMap((folderId) =>
    (projection.after.folders[folderId]?.serverIds ?? []).map((serverId, position) => ({
      folderId,
      serverId,
      position,
    })),
  );
  const reassignedServerIds = [...new Set([
    ...projection.movedServerIds,
    ...desiredItems.map((item) => item.serverId),
  ])];
  if (projection.deletedFolderIds.length > 0) {
    statements.push(deleteFoldersStatement(db, userId, projection.deletedFolderIds));
  }
  if (projection.createdFolders.length > 0) {
    statements.push(createFolderStatement(db, userId, projection.createdFolders[0]!));
  }
  if (reassignedServerIds.length > 0) {
    statements.push(globalReassignedItemCleanupStatement(db, userId, reassignedServerIds));
  }
  if (projection.affectedFolderIds.length > 0) {
    statements.push(clearAffectedFolderItemsStatement(db, userId, projection.affectedFolderIds));
  }

  if (desiredItems.length > 0) {
    statements.push(insertFolderItemsStatement(db, userId, desiredItems));
  }
  if (projection.reorderTopLevel) {
    const entries = serverRailTopOrder(projection.after);
    statements.push(db.insert(communityServerRail).values({ userId, entries }).onConflictDoUpdate({ target: communityServerRail.userId, set: { entries } }));
  }
  statements.push(deleteEmptyFoldersStatement(db, userId));
  statements.push(normalizeFolderItemPositionsStatement(db, userId));
  if (statements.length === 0 || statements.length > SERVER_RAIL_MAX_WRITE_STATEMENTS) {
    throw new Error(`invalid server rail write statement count: ${statements.length}`);
  }
  return statements as [any, ...any[]];
}

export async function applyServerRailProjection(
  db: Database,
  userId: string,
  projection: ServerRailProjection,
): Promise<void> {
  const statements = buildServerRailWriteStatements(db, userId, projection);
  await db.batch(statements as any);
}

/**
 * Prunes a removed server id and any deleted (no longer present) folder ids
 * from `community_server_rail.entries` for the affected users inside the same
 * D1 batch as server leave, kick, or delete.
 */
export function buildPruneServerRailStatement(
  db: Database,
  userIds: readonly string[],
  removedServerId: string,
  guard?: SQL<unknown>,
) {
  return db
    .update(communityServerRail)
    .set({
      entries: sql<ServerRailEntry[]>`COALESCE(
        (
          SELECT json_group_array(json(rail_entry.value))
          FROM json_each(${communityServerRail.entries}) AS rail_entry
          WHERE NOT (
            (
              json_extract(rail_entry.value, '$.kind') = 'server'
              AND json_extract(rail_entry.value, '$.id') = ${removedServerId}
            )
            OR (
              json_extract(rail_entry.value, '$.kind') = 'folder'
              AND NOT EXISTS (
                SELECT 1
                FROM ${communityServerFolder} AS existing_folder
                WHERE existing_folder.id = json_extract(rail_entry.value, '$.id')
                  AND +existing_folder.user_id = ${communityServerRail.userId}
              )
            )
          )
        ),
        '[]'
      )`,
    })
    .where(
      and(
        inArray(communityServerRail.userId, jsonTextSet(db, userIds)),
        ...(guard ? [guard] : []),
      ),
    );
}
