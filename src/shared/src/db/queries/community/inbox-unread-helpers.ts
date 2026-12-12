import { count, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { jsonTextSet } from "../json-set";
import {
  communityChannel,
  communityMessage,
  communityReadState,
} from "../../community-schema";
import type { Database } from "../..";
import {
  hasAttentionSql,
  type NotificationSettingLookup,
} from "./notification-eligibility";

export type UnreadAggregationMode = "all" | "mentions" | "mentions-passive";

export function partitionHomeChannelsByLevel(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive = false,
) {
  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const nothingIdSet = new Set<string>();
  for (const channelId of new Set(channelIds)) {
    const level = settings.byChannelId.get(channelId) ?? "all";
    if (level === "all") allIds.push(channelId);
    else if (level === "mentions") mentionsIds.push(channelId);
    else if (includePassive && level === "nothing") {
      allIds.push(channelId);
      nothingIdSet.add(channelId);
    }
  }
  return { allIds, mentionsIds, nothingIdSet };
}

export function homeUnreadMessageConditions(
  db: Database,
  userId: string,
  ids: string[],
  mode: UnreadAggregationMode,
) {
  return [
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    ne(communityMessage.authorId, userId),
    gt(
      communityMessage.seq,
      sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`,
    ),
    ...(mode === "mentions" ? [hasAttentionSql(userId, communityMessage.id)] : []),
  ];
}

export function unreadAggregateColumns(userId: string, mode: UnreadAggregationMode) {
  const isMentionsPassive = mode === "mentions-passive";
  return {
    lastMessageAt: isMentionsPassive
      ? sql<string>`COALESCE(MAX(CASE WHEN ${hasAttentionSql(userId, communityMessage.id)} THEN ${communityMessage.createdAt} ELSE NULL END), MAX(${communityMessage.createdAt}))`
      : sql<string>`MAX(${communityMessage.createdAt})`,
    lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
    unreadCount: isMentionsPassive
      ? sql<number>`COALESCE(SUM(CASE WHEN ${hasAttentionSql(userId, communityMessage.id)} THEN 1 ELSE 0 END), 0)`.mapWith(Number)
      : count(),
  };
}

export function normalizePassiveUnreadRow<
  T extends { channelId: string; unreadCount: number; ordinaryUnread?: boolean },
>(
  row: T,
  mode: UnreadAggregationMode,
  nothingIdSet: ReadonlySet<string>,
): T & { ordinaryUnread: boolean } {
  if (nothingIdSet.has(row.channelId)) {
    return { ...row, unreadCount: 0, ordinaryUnread: false };
  }
  if (mode === "mentions-passive") {
    return { ...row, ordinaryUnread: row.unreadCount > 0 };
  }
  return { ...row, ordinaryUnread: true };
}

export async function runPartitionedUnreadQuery<
  T extends { channelId: string; unreadCount: number; ordinaryUnread?: boolean },
>(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive: boolean,
  run: (ids: string[], mode: UnreadAggregationMode) => Promise<T[]>,
): Promise<Array<T & { ordinaryUnread: boolean }>> {
  const { allIds, mentionsIds, nothingIdSet } = partitionHomeChannelsByLevel(
    channelIds,
    settings,
    includePassive,
  );
  if (allIds.length === 0 && mentionsIds.length === 0) return [];
  const mentionsMode: UnreadAggregationMode = includePassive ? "mentions-passive" : "mentions";
  const [allRows, mentionRows] = await Promise.all([
    allIds.length > 0 ? run(allIds, "all") : Promise.resolve([]),
    mentionsIds.length > 0 ? run(mentionsIds, mentionsMode) : Promise.resolve([]),
  ]);
  return [
    ...allRows.map((row) => normalizePassiveUnreadRow(row, "all", nothingIdSet)),
    ...mentionRows.map((row) => normalizePassiveUnreadRow(row, mentionsMode, nothingIdSet)),
  ];
}
