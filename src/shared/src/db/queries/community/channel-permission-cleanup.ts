import { aliasedTable, and, eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Database } from "../../index";
import { user } from "../../schema";
import { runBatch } from "../../batch";
import {
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityMessageMark,
} from "../../community-schema";
import { deactivateParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { inJsonTextSetSql, jsonTextSet } from "../json-set";
import { listReadableChannelsForUser } from "./channel";
import { createFlatChannelReadablePlan } from "./channel-readable-sql";
import { buildDeleteBotTaskEventsForUsersInChannelTree } from "./bot-task";
import { buildDeleteChannelPinsForUsersInChannelsStatement } from "./thread-pin";

export interface RemovedBotFollowRow {
  botId: string;
  channelId: string;
  serverId: string | null;
}

export interface RemovedMessageMarkRow {
  userId: string;
  channelId: string;
  messageId: string;
}

export interface ProjectedRemovedBotFollowRow extends RemovedBotFollowRow {
  ownerUserId: string | null;
  parentChannelId?: string | null;
}

export function buildSelectProjectedSideThreadsForBotsInChannel(
  db: Database,
  channelId: string | readonly string[],
  userIds: readonly string[],
) {
  const parentChannel = aliasedTable(communityChannel, "projected_cleanup_parent");
  const topIds = Array.isArray(channelId) ? channelId : [channelId];
  const channelMatcher = inJsonTextSetSql(communityMessageMark.channelId, topIds);
  const userMatcher =
    userIds.length === 1
      ? eq(communityMessageMark.userId, userIds[0]!)
      : inArray(communityMessageMark.userId, jsonTextSet(db, [...userIds]));
  return db
    .select({
      botId: communityMessageMark.userId,
      ownerUserId: user.ownerUserId,
      channelId: sql<string>`${communityChannel.id}`.as("projected_channel_id"),
      parentChannelId: communityMessageMark.channelId,
      serverId: communityChannel.serverId,
    })
    .from(communityMessageMark)
    .innerJoin(parentChannel, eq(parentChannel.id, communityMessageMark.channelId))
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.parentChannelId, communityMessageMark.channelId),
        eq(communityChannel.parentMessageId, communityMessageMark.messageId),
      ),
    )
    .innerJoin(user, eq(user.id, communityMessageMark.userId))
    .where(and(
      userMatcher,
      eq(communityMessageMark.following, 1),
      channelMatcher,
      or(eq(parentChannel.type, "text"), eq(parentChannel.type, "group_dm")),
      eq(parentChannel.archived, 0),
      eq(communityChannel.type, "thread"),
      eq(communityChannel.archived, 0),
      eq(user.isBot, true),
    ));
}

function mergeRemovedBotFollows(
  direct: readonly RemovedBotFollowRow[],
  projected: readonly RemovedBotFollowRow[],
): RemovedBotFollowRow[] {
  if (projected.length === 0) return [...direct];
  const seen = new Set(direct.map((row) => `${row.botId}:${row.channelId}`));
  return [
    ...direct,
    ...projected
      .filter((row) => !seen.has(`${row.botId}:${row.channelId}`) && (seen.add(`${row.botId}:${row.channelId}`), true))
      .map((row) => ({ botId: row.botId, channelId: row.channelId, serverId: row.serverId ?? null })),
  ];
}

export async function filterAndMergeRemovedBotFollows(
  db: Database,
  channelId: string | readonly string[],
  direct: readonly RemovedBotFollowRow[],
  projected: readonly ProjectedRemovedBotFollowRow[],
  extraVisibleOwnerIds?: readonly string[],
): Promise<RemovedBotFollowRow[]> {
  if (projected.length === 0) return [...direct];
  const fallbackParentId = Array.isArray(channelId) ? (channelId[0] ?? "") : channelId;
  const extraVisible = new Set(extraVisibleOwnerIds ?? []);
  const parentIdSet = new Set<string>();
  const ownerIdSet = new Set<string>();
  for (const row of projected) {
    const parentId = row.parentChannelId ?? fallbackParentId;
    if (!parentId || !row.ownerUserId || extraVisible.has(row.ownerUserId)) continue;
    parentIdSet.add(parentId);
    ownerIdSet.add(row.ownerUserId);
  }
  const visiblePairs = new Set<string>();
  if (parentIdSet.size > 0 && ownerIdSet.size > 0) {
    const plan = createFlatChannelReadablePlan("proj_follow_vis", user.id, {
      viewerUser: {
        id: user.id,
        isBot: user.isBot,
        ownerUserId: user.ownerUserId,
        deletedAt: user.deletedAt,
      },
    });
    const rows = await plan
      .apply(
        db
          .select({
            channelId: communityChannel.id,
            ownerId: user.id,
          })
          .from(communityChannel)
          .innerJoin(
            user,
            and(inJsonTextSetSql(user.id, [...ownerIdSet]), sql`+${user.deletedAt} IS NULL`),
          ),
      )
      .where(and(inJsonTextSetSql(communityChannel.id, [...parentIdSet]), plan.where));
    for (const row of rows) {
      visiblePairs.add(`${row.channelId}\0${row.ownerId}`);
    }
  }
  return mergeRemovedBotFollows(
    direct,
    projected.filter((row) => {
      if (!row.ownerUserId) return false;
      if (extraVisible.has(row.ownerUserId)) return true;
      const parentId = row.parentChannelId ?? fallbackParentId;
      return Boolean(parentId && visiblePairs.has(`${parentId}\0${row.ownerUserId}`));
    }),
  );
}

export async function listBotChannelFollowTargets(
  db: Database,
  botId: string,
  ownerId: string,
): Promise<Array<{ channelId: string; serverId: string | null }>> {
  const parentChannel = aliasedTable(communityChannel, "bot_delete_follow_parent");
  const [directRows, projectedRows] = await runBatch(db, [
    db
      .select({ channelId: communityBotChannelFollow.channelId, serverId: communityBotChannelFollow.serverId })
      .from(communityBotChannelFollow)
      .innerJoin(user, eq(user.id, communityBotChannelFollow.botId))
      .where(and(eq(communityBotChannelFollow.botId, botId), eq(user.ownerUserId, ownerId), eq(user.isBot, true))),
    db
      .select({
        channelId: sql<string>`${communityChannel.id}`.as("projected_channel_id"),
        serverId: communityChannel.serverId,
      })
      .from(user)
      .crossJoin(communityMessageMark)
      .crossJoin(parentChannel)
      .crossJoin(communityChannel)
      .where(and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        eq(communityMessageMark.userId, user.id),
        eq(communityMessageMark.following, 1),
        eq(parentChannel.id, communityMessageMark.channelId),
        or(eq(parentChannel.type, "text"), eq(parentChannel.type, "group_dm")),
        eq(parentChannel.archived, 0),
        eq(communityChannel.parentChannelId, parentChannel.id),
        eq(communityChannel.parentMessageId, communityMessageMark.messageId),
        eq(communityChannel.type, "thread"),
        eq(communityChannel.archived, 0),
      )),
  ]);
  const readableProjectedIds = projectedRows.length > 0
    ? new Set((await listReadableChannelsForUser(db, ownerId, projectedRows.map((row) => row.channelId))).map((r) => r.id))
    : null;
  const seen = new Set(directRows.map((row) => row.channelId));
  return [
    ...directRows,
    ...projectedRows.filter((row) => readableProjectedIds!.has(row.channelId) && !seen.has(row.channelId) && (seen.add(row.channelId), true)),
  ];
}

export async function cleanupDroppedPermissionState(
  db: Database,
  channelId: string | readonly string[],
  userIds: readonly string[],
  opts: { clearFollows: boolean; clearMarks: boolean; clearChildNotify: boolean; clearThreadPins?: boolean },
): Promise<{ removedFollows: RemovedBotFollowRow[]; removedMarks: RemovedMessageMarkRow[] }> {
  const topIds = [...new Set((Array.isArray(channelId) ? channelId : [channelId]).filter(Boolean))];
  if (topIds.length === 0 || userIds.length === 0) return { removedFollows: [], removedMarks: [] };
  const topMatcher = (col: SQLWrapper) => inJsonTextSetSql(col, topIds);
  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(topMatcher(communityChannel.parentChannelId));
  const userMatcher = (col: SQLWrapper) =>
    userIds.length === 1 ? eq(col, userIds[0]!) : inArray(col, jsonTextSet(db, [...userIds]));

  const statements: BatchItem<"sqlite">[] = [];
  let projectedFollowsIdx = -1;
  if (opts.clearFollows && opts.clearMarks) {
    projectedFollowsIdx = statements.length;
    statements.push(buildSelectProjectedSideThreadsForBotsInChannel(db, topIds, userIds));
  }
  let followsIdx = -1;
  if (opts.clearFollows) {
    followsIdx = statements.length;
    statements.push(
      db
        .delete(communityBotChannelFollow)
        .where(
          and(
            userMatcher(communityBotChannelFollow.botId),
            or(
              topMatcher(communityBotChannelFollow.channelId),
              inArray(communityBotChannelFollow.channelId, childIds),
            ),
          ),
        )
        .returning({
          botId: communityBotChannelFollow.botId,
          channelId: communityBotChannelFollow.channelId,
          serverId: communityBotChannelFollow.serverId,
        }),
    );
  }
  let marksIdx = -1;
  if (opts.clearMarks) {
    marksIdx = statements.length;
    statements.push(
      db
        .delete(communityMessageMark)
        .where(
          and(
            userMatcher(communityMessageMark.userId),
            or(
              topMatcher(communityMessageMark.channelId),
              inArray(communityMessageMark.channelId, childIds),
            ),
          ),
        )
        .returning({
          userId: communityMessageMark.userId,
          channelId: communityMessageMark.channelId,
          messageId: communityMessageMark.messageId,
        }),
      buildDeleteBotTaskEventsForUsersInChannelTree(db, topIds, childIds, userIds[0]!, userIds, []),
    );
  }
  if (opts.clearChildNotify) {
    statements.push(
      db
        .delete(communityChannelMember)
        .where(
          and(
            inArray(communityChannelMember.channelId, childIds),
            userMatcher(communityChannelMember.userId),
            eq(communityChannelMember.relation, "notify"),
          ),
        ),
      deactivateParticipatingCursorsBuilder(db, childIds, userIds),
    );
  }
  if (opts.clearThreadPins) {
    statements.push(
      buildDeleteChannelPinsForUsersInChannelsStatement(db, userIds, childIds),
    );
  }
  if (statements.length === 0) return { removedFollows: [], removedMarks: [] };
  const results: readonly unknown[] = await db.batch(
    statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
  );
  const directFollows = followsIdx >= 0 ? ((results[followsIdx] as RemovedBotFollowRow[]) ?? []) : [];
  const projectedFollows = projectedFollowsIdx >= 0
    ? ((results[projectedFollowsIdx] as ProjectedRemovedBotFollowRow[]) ?? [])
    : [];
  const removedMarks = marksIdx >= 0 ? ((results[marksIdx] as RemovedMessageMarkRow[]) ?? []) : [];
  const removedFollows = await filterAndMergeRemovedBotFollows(db, topIds, directFollows, projectedFollows);
  return { removedFollows, removedMarks };
}

export function emptyDroppedPermissionResult() {
  return {
    removedFollows: [] as RemovedBotFollowRow[],
    removedMarks: [] as RemovedMessageMarkRow[],
  };
}

export function cleanupDroppedNonePermissionState(
  db: Database,
  channelId: string | readonly string[],
  userIds: string[],
  clearFollows: boolean,
) {
  return cleanupDroppedPermissionState(db, channelId, userIds, {
    clearFollows,
    clearMarks: true,
    clearChildNotify: true,
    clearThreadPins: true,
  });
}
