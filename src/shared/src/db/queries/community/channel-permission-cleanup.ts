import { aliasedTable, and, eq, inArray, or, sql } from "drizzle-orm";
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
import { jsonTextSet } from "../json-set";
import { filterChannelVisibleUserIds, listReadableChannelsForUser } from "./channel";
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
}

export function buildSelectProjectedSideThreadsForBotsInChannel(
  db: Database,
  channelId: string,
  userIds: readonly string[],
) {
  const parentChannel = aliasedTable(communityChannel, "projected_cleanup_parent");
  const userMatcher =
    userIds.length === 1
      ? eq(communityMessageMark.userId, userIds[0]!)
      : inArray(communityMessageMark.userId, jsonTextSet(db, [...userIds]));
  return db
    .select({
      botId: communityMessageMark.userId,
      ownerUserId: user.ownerUserId,
      channelId: sql<string>`${communityChannel.id}`.as("projected_channel_id"),
      serverId: communityChannel.serverId,
    })
    .from(communityMessageMark)
    .innerJoin(parentChannel, eq(parentChannel.id, communityMessageMark.channelId))
    .innerJoin(
      communityChannel,
      and(eq(communityChannel.parentChannelId, communityMessageMark.channelId), eq(communityChannel.parentMessageId, communityMessageMark.messageId)),
    )
    .innerJoin(user, eq(user.id, communityMessageMark.userId))
    .where(and(
      userMatcher,
      eq(communityMessageMark.following, 1),
      eq(communityMessageMark.channelId, channelId),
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
  channelId: string,
  direct: readonly RemovedBotFollowRow[],
  projected: readonly ProjectedRemovedBotFollowRow[],
  extraVisibleOwnerIds?: readonly string[],
): Promise<RemovedBotFollowRow[]> {
  if (projected.length === 0) return [...direct];
  const ownerIds = [...new Set(projected.map((row) => row.ownerUserId).filter((id): id is string => Boolean(id)))];
  const visibleOwners = ownerIds.length > 0
    ? await filterChannelVisibleUserIds(db, channelId, ownerIds)
    : new Set<string>();
  for (const id of extraVisibleOwnerIds ?? []) visibleOwners.add(id);
  return mergeRemovedBotFollows(
    direct,
    projected.filter((row) => row.ownerUserId !== null && visibleOwners.has(row.ownerUserId)),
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
  channelId: string,
  userIds: readonly string[],
  opts: { clearFollows: boolean; clearMarks: boolean; clearChildNotify: boolean; clearThreadPins?: boolean },
): Promise<{ removedFollows: RemovedBotFollowRow[]; removedMarks: RemovedMessageMarkRow[] }> {
  if (userIds.length === 0) return { removedFollows: [], removedMarks: [] };
  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.parentChannelId, channelId));
  const userMatcher = (col: any) =>
    userIds.length === 1 ? eq(col, userIds[0]!) : inArray(col, jsonTextSet(db, [...userIds]));

  const statements: any[] = [];
  let projectedFollowsIdx = -1;
  if (opts.clearFollows && opts.clearMarks) {
    projectedFollowsIdx = statements.length;
    statements.push(buildSelectProjectedSideThreadsForBotsInChannel(db, channelId, userIds));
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
              eq(communityBotChannelFollow.channelId, channelId),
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
              eq(communityMessageMark.channelId, channelId),
              inArray(communityMessageMark.channelId, childIds),
            ),
          ),
        )
        .returning({
          userId: communityMessageMark.userId,
          channelId: communityMessageMark.channelId,
          messageId: communityMessageMark.messageId,
        }),
      buildDeleteBotTaskEventsForUsersInChannelTree(db, channelId, childIds, userIds[0]!, userIds, []),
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
  const results = (await db.batch(statements as any)) as any[];
  const directFollows = followsIdx >= 0 ? ((results[followsIdx] as RemovedBotFollowRow[]) ?? []) : [];
  const projectedFollows = projectedFollowsIdx >= 0
    ? ((results[projectedFollowsIdx] as ProjectedRemovedBotFollowRow[]) ?? [])
    : [];
  const removedMarks = marksIdx >= 0 ? ((results[marksIdx] as RemovedMessageMarkRow[]) ?? []) : [];
  const removedFollows = await filterAndMergeRemovedBotFollows(db, channelId, directFollows, projectedFollows);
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
  channelId: string,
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
