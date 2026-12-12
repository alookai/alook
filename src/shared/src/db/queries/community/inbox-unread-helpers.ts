import { and, count, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { jsonTextSet } from "../json-set";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageSeq,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
  hasAttentionSql,
  type NotificationSettingLookup,
} from "./notification-eligibility";

export function partitionHomeChannelsByLevel(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive = false,
) {
  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const passiveIds: string[] = [];
  for (const channelId of new Set(channelIds)) {
    const level = settings.byChannelId.get(channelId) ?? "all";
    if (level === "all") allIds.push(channelId);
    else if (level === "mentions") {
      mentionsIds.push(channelId);
      if (includePassive) passiveIds.push(channelId);
    } else if (includePassive && level === "nothing") {
      passiveIds.push(channelId);
    }
  }
  return { allIds, mentionsIds, passiveIds };
}

export function homeUnreadMessageConditions(
  db: Database,
  userId: string,
  ids: string[],
  mentionsOnly: boolean,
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
    ...(mentionsOnly ? [hasAttentionSql(userId, communityMessage.id)] : []),
  ];
}

export function unreadAggregateColumns() {
  return {
    lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`,
    lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
    unreadCount: count(),
  };
}

/**
 * O(1)-per-channel latest surviving unread message seq for home channels
 * (DMs, group DMs, group DM side threads) via `idx_message_channel_seq`.
 */
export function passiveHomeLatestUnreadSeqSql(userId: string) {
  return sql<number | null>`(
    SELECT passive_msg.seq
    FROM community_message AS passive_msg
    WHERE passive_msg.channel_id = ${communityChannel.id}
      AND passive_msg.seq > COALESCE(${communityReadState.lastReadSeq}, 0)
      AND passive_msg.deleted_at IS NULL
      AND COALESCE(passive_msg.type, 'default') != 'system'
      AND passive_msg.author_id != ${userId}
    ORDER BY passive_msg.seq DESC
    LIMIT 1
  )`;
}

/**
 * O(1)-per-channel latest surviving unread message seq for server channels
 * and participating threads via `idx_message_channel_seq` / `idx_message_channel_created`.
 */
export function passiveServerLatestUnreadSeqSql(userId: string) {
  return sql<number | null>`CASE
    WHEN ${communityReadState.id} IS NOT NULL THEN (
      SELECT passive_msg.seq
      FROM community_message AS passive_msg
      WHERE passive_msg.channel_id = ${communityChannel.id}
        AND passive_msg.seq > COALESCE(${communityReadState.lastReadSeq}, 0)
        AND passive_msg.deleted_at IS NULL
        AND COALESCE(passive_msg.type, 'default') != 'system'
        AND passive_msg.author_id != ${userId}
      ORDER BY passive_msg.seq DESC
      LIMIT 1
    )
    ELSE (
      SELECT passive_msg.seq
      FROM community_message AS passive_msg
      WHERE passive_msg.channel_id = ${communityChannel.id}
        AND passive_msg.created_at > ${communityServerMember.joinedAt}
        AND passive_msg.deleted_at IS NULL
        AND COALESCE(passive_msg.type, 'default') != 'system'
        AND passive_msg.author_id != ${userId}
      ORDER BY passive_msg.created_at DESC
      LIMIT 1
    )
  END`;
}

export async function probePassiveServerUnreadChannels(
  db: Database,
  userId: string,
  ids: string[],
) {
  const passiveChannelIds = jsonTextSet(db, ids).as("passive_unread_channel_ids");
  const rows = await db
    .select({
      channelId: communityChannel.id,
      channelName: communityChannel.name,
      serverId: communityChannel.serverId,
      serverName: communityServer.name,
      type: communityChannel.type,
      parentChannelId: communityChannel.parentChannelId,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`,
      lastUnreadSeq: passiveServerLatestUnreadSeqSql(userId),
    })
    .from(passiveChannelIds)
    .crossJoin(communityChannel)
    .innerJoin(communityServer, eq(communityServer.id, communityChannel.serverId))
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, userId),
      ),
    )
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.channelId, communityChannel.id),
        eq(communityReadState.userId, userId),
      ),
    )
    .leftJoin(
      communityMessageSeq,
      eq(communityMessageSeq.channelId, communityChannel.id),
    )
    .where(
      and(
        eq(communityChannel.id, passiveChannelIds.value),
        eq(communityChannel.archived, 0),
        or(
          isNull(communityReadState.id),
          isNull(communityMessageSeq.nextSeq),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ),
      ),
    );
  return rows.flatMap((row) => (
    row.lastUnreadSeq === null
      ? []
      : [{
          channelId: row.channelId,
          channelName: row.channelName,
          serverId: row.serverId,
          serverName: row.serverName,
          type: row.type,
          parentChannelId: row.parentChannelId,
          lastMessageAt: row.lastMessageAt,
          lastUnreadSeq: Number(row.lastUnreadSeq),
          unreadCount: 0,
          mentionCount: 0,
          lastAttentionSeq: null,
          ordinaryUnread: false,
        }]
  ));
}

export async function probePassiveUnreadDms(
  db: Database,
  userId: string,
  ids: string[],
) {
  const passiveDmIds = jsonTextSet(db, ids).as("passive_unread_dm_ids");
  const rows = await db
    .select({
      channelId: communityChannel.id,
      otherUserId: user.id,
      otherUserName: user.name,
      otherUserDiscriminator: user.discriminator,
      otherUserImage: user.image,
      otherUserAvatarVersion: user.avatarVersion,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`,
      lastUnreadSeq: passiveHomeLatestUnreadSeqSql(userId),
    })
    .from(passiveDmIds)
    .crossJoin(communityChannel)
    .innerJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.channelId, communityChannel.id),
        eq(communityChannelMember.relation, "access"),
        ne(communityChannelMember.userId, userId),
      ),
    )
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.channelId, communityChannel.id),
        eq(communityReadState.userId, userId),
      ),
    )
    .leftJoin(
      communityMessageSeq,
      eq(communityMessageSeq.channelId, communityChannel.id),
    )
    .where(
      and(
        eq(communityChannel.id, passiveDmIds.value),
        isNull(user.deletedAt),
        or(
          isNull(communityMessageSeq.nextSeq),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ),
      ),
    );
  return rows.flatMap((row) => (
    row.lastUnreadSeq === null
      ? []
      : [{ ...row, lastUnreadSeq: Number(row.lastUnreadSeq), unreadCount: 0, ordinaryUnread: false }]
  ));
}

export async function probePassiveHomeUnreadChannels(
  db: Database,
  userId: string,
  ids: string[],
  opts?: { unarchivedOnly?: boolean },
): Promise<Array<{ channelId: string; lastMessageAt: string; lastUnreadSeq: number; unreadCount: number; ordinaryUnread: boolean }>> {
  const passiveHomeIds = jsonTextSet(db, ids).as("passive_unread_home_ids");
  const rows = await db
    .select({
      channelId: communityChannel.id,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`,
      lastUnreadSeq: passiveHomeLatestUnreadSeqSql(userId),
    })
    .from(passiveHomeIds)
    .crossJoin(communityChannel)
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.channelId, communityChannel.id),
        eq(communityReadState.userId, userId),
      ),
    )
    .leftJoin(
      communityMessageSeq,
      eq(communityMessageSeq.channelId, communityChannel.id),
    )
    .where(
      and(
        eq(communityChannel.id, passiveHomeIds.value),
        ...(opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : []),
        or(
          isNull(communityMessageSeq.nextSeq),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ),
      ),
    );
  return rows.flatMap((row) => (
    row.lastUnreadSeq === null
      ? []
      : [{
          channelId: row.channelId,
          lastMessageAt: row.lastMessageAt,
          lastUnreadSeq: Number(row.lastUnreadSeq),
          unreadCount: 0,
          ordinaryUnread: false,
        }]
  ));
}

export function mergeActiveAndPassiveUnreadRows<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
>(
  activeRows: readonly T[],
  passiveRows: readonly T[],
): Array<T & { ordinaryUnread: boolean }> {
  const byChannelId = new Map<string, T & { ordinaryUnread: boolean }>();
  for (const row of activeRows) {
    byChannelId.set(row.channelId, { ...row, ordinaryUnread: true });
  }
  for (const row of passiveRows) {
    const existing = byChannelId.get(row.channelId);
    if (existing) {
      if (row.lastUnreadSeq > existing.lastUnreadSeq) {
        existing.lastUnreadSeq = row.lastUnreadSeq;
      }
    } else {
      byChannelId.set(row.channelId, { ...row, ordinaryUnread: false });
    }
  }
  return [...byChannelId.values()];
}

export async function runPartitionedUnreadQuery<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
>(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive: boolean,
  runActive: (ids: string[], mentionsOnly: boolean) => Promise<T[]>,
  runPassive: (ids: string[]) => Promise<T[]>,
): Promise<Array<T & { ordinaryUnread: boolean }>> {
  const { allIds, mentionsIds, passiveIds } = partitionHomeChannelsByLevel(
    channelIds,
    settings,
    includePassive,
  );
  if (allIds.length === 0 && mentionsIds.length === 0 && passiveIds.length === 0) return [];
  const [allRows, mentionRows, passiveRows] = await Promise.all([
    allIds.length > 0 ? runActive(allIds, false) : Promise.resolve([]),
    mentionsIds.length > 0 ? runActive(mentionsIds, true) : Promise.resolve([]),
    passiveIds.length > 0 ? runPassive(passiveIds) : Promise.resolve([]),
  ]);
  return mergeActiveAndPassiveUnreadRows([...allRows, ...mentionRows], passiveRows);
}
