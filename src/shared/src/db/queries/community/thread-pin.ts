import { aliasedTable, and, desc, eq, inArray, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../../index";
import {
  communityChannel,
  communityChannelPin,
  communityMessageTag,
} from "../../community-schema";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { jsonTextSet } from "../json-set";

export const THREAD_PIN_MAX_PER_PARENT = 5;

const parentChannel = aliasedTable(communityChannel, "parent_channel");
const pinnedArchiveTag = aliasedTable(communityMessageTag, "pinned_archive_tag");
const pinnedFilterTag = aliasedTable(communityMessageTag, "pinned_filter_tag");

function notForumArchivedSql(parentMessageIdCol: typeof communityChannel.parentMessageId) {
  return notExists(
    sql`(SELECT 1 FROM ${communityMessageTag} WHERE ${communityMessageTag.messageId} = ${parentMessageIdCol} AND ${communityMessageTag.tag} = ${FORUM_ARCHIVE_TAG})`,
  );
}

export async function getThreadPin(
  db: Database,
  userId: string,
  channelId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ pinnedAt: communityChannelPin.pinnedAt })
    .from(communityChannelPin)
    .where(
      and(
        eq(communityChannelPin.userId, userId),
        eq(communityChannelPin.channelId, channelId),
      ),
    )
    .limit(1);
  return row?.pinnedAt ?? null;
}

export function buildPinnedThreadsInParentQuery(
  db: Database,
  userId: string,
  parentChannelId: string,
  opts: { tag?: string | null } = {},
) {
  const filters: SQL[] = [
    eq(communityChannelPin.userId, userId),
    eq(communityChannel.parentChannelId, parentChannelId),
    eq(communityChannel.type, "thread"),
    eq(communityChannel.archived, 0),
    isNotNull(communityChannel.parentMessageId),
    isNull(pinnedArchiveTag.messageId),
  ];
  const base = db
    .select({
      id: communityChannel.id,
      serverId: communityChannel.serverId,
      categoryId: communityChannel.categoryId,
      name: communityChannel.name,
      type: communityChannel.type,
      topic: communityChannel.topic,
      position: communityChannel.position,
      parentChannelId: communityChannel.parentChannelId,
      parentMessageId: communityChannel.parentMessageId,
      creatorId: communityChannel.creatorId,
      messageCount: communityChannel.messageCount,
      archived: communityChannel.archived,
      postingPolicy: communityChannel.postingPolicy,
      botDefaultPermission: communityChannel.botDefaultPermission,
      defaultNotificationLevel: communityChannel.defaultNotificationLevel,
      lastMessageAt: communityChannel.lastMessageAt,
      createdAt: communityChannel.createdAt,
      pinnedAt: communityChannelPin.pinnedAt,
    })
    .from(communityChannelPin)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelPin.channelId))
    .leftJoin(
      pinnedArchiveTag,
      and(
        eq(pinnedArchiveTag.messageId, communityChannel.parentMessageId),
        eq(pinnedArchiveTag.tag, FORUM_ARCHIVE_TAG),
      ),
    );
  const joined = opts.tag
    ? base.innerJoin(
        pinnedFilterTag,
        and(
          eq(pinnedFilterTag.messageId, communityChannel.parentMessageId),
          eq(pinnedFilterTag.tag, opts.tag),
        ),
      )
    : base;
  return joined.where(and(...filters)).orderBy(desc(communityChannelPin.pinnedAt));
}

export type PinnedThreadInParentRow = Awaited<
  ReturnType<typeof buildPinnedThreadsInParentQuery>
>[number];

export function sortPinnedThreadsInParent<T extends { pinnedAt: string; id: string }>(
  rows: T[],
): T[] {
  return rows.sort(
    (a, b) => compareAsciiSqliteBinary(b.pinnedAt, a.pinnedAt) || compareAsciiSqliteBinary(b.id, a.id),
  );
}

export async function listPinnedThreadsInParent(
  db: Database,
  userId: string,
  parentChannelId: string,
  opts: { tag?: string | null } = {},
) {
  const rows = await buildPinnedThreadsInParentQuery(db, userId, parentChannelId, opts);
  return sortPinnedThreadsInParent(rows);
}

export async function listPinnedSidebarThreadsInServer(
  db: Database,
  userId: string,
  serverId: string,
  readableParentIds: readonly string[],
) {
  if (readableParentIds.length === 0) return [];
  const readableSet = new Set(readableParentIds);
  const rows = await db
    .select({
      id: communityChannel.id,
      name: communityChannel.name,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      parentMessageId: communityChannel.parentMessageId,
      createdAt: communityChannel.createdAt,
      lastMessageAt: communityChannel.lastMessageAt,
      pinnedAt: communityChannelPin.pinnedAt,
    })
    .from(communityChannelPin)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelPin.channelId))
    .innerJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
    .leftJoin(
      communityMessageTag,
      and(
        eq(communityMessageTag.messageId, communityChannel.parentMessageId),
        eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG),
      ),
    )
    .where(
      and(
        eq(communityChannelPin.userId, userId),
        eq(communityChannel.serverId, serverId),
        eq(communityChannel.type, "thread"),
        eq(communityChannel.archived, 0),
        isNotNull(communityChannel.parentChannelId),
        isNotNull(communityChannel.parentMessageId),
        or(eq(parentChannel.type, "forum"), eq(parentChannel.type, "text")),
        isNull(communityMessageTag.messageId),
      ),
    )
    .orderBy(desc(communityChannelPin.pinnedAt));

  const byParent = new Map<string, Array<{
    id: string;
    name: string | null;
    serverId: string;
    parentChannelId: string;
    parentMessageId: string;
    activityAt: string;
    pinnedAt: string;
  }>>();
  for (const row of rows) {
    if (!row.serverId || !row.parentChannelId || !row.parentMessageId) continue;
    if (!readableSet.has(row.parentChannelId)) continue;
    const list = byParent.get(row.parentChannelId) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      serverId: row.serverId,
      parentChannelId: row.parentChannelId,
      parentMessageId: row.parentMessageId,
      activityAt: row.lastMessageAt ?? row.createdAt,
      pinnedAt: row.pinnedAt,
    });
    byParent.set(row.parentChannelId, list);
  }

  return [...byParent.entries()]
    .sort(([a], [b]) => compareAsciiSqliteBinary(a, b))
    .flatMap(([, list]) =>
      list
        .sort((a, b) => compareAsciiSqliteBinary(b.pinnedAt, a.pinnedAt) || compareAsciiSqliteBinary(b.id, a.id))
        .slice(0, THREAD_PIN_MAX_PER_PARENT),
    );
}

export async function pinThreadConversation(
  db: Database,
  userId: string,
  channelId: string,
  pinnedAt: string = new Date().toISOString(),
): Promise<
  | { status: "pinned"; channelId: string; parentChannelId: string; serverId: string; pinnedAt: string }
  | { status: "limit-reached"; limit: number }
  | { status: "not-eligible" }
> {
  const [target] = await db
    .select({
      id: communityChannel.id,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      parentMessageId: communityChannel.parentMessageId,
    })
    .from(communityChannel)
    .innerJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
    .where(
      and(
        eq(communityChannel.id, channelId),
        eq(communityChannel.type, "thread"),
        eq(communityChannel.archived, 0),
        isNotNull(communityChannel.serverId),
        isNotNull(communityChannel.parentChannelId),
        isNotNull(communityChannel.parentMessageId),
        or(eq(parentChannel.type, "forum"), eq(parentChannel.type, "text")),
        notForumArchivedSql(communityChannel.parentMessageId),
      ),
    )
    .limit(1);

  if (!target?.serverId || !target.parentChannelId || !target.parentMessageId) {
    return { status: "not-eligible" };
  }

  const existingPins = await listPinnedThreadsInParent(db, userId, target.parentChannelId);
  const alreadyPinned = existingPins.some((row) => row.id === channelId);
  if (!alreadyPinned && existingPins.length >= THREAD_PIN_MAX_PER_PARENT) {
    return { status: "limit-reached", limit: THREAD_PIN_MAX_PER_PARENT };
  }

  await upsertChannelPin(db, userId, channelId, pinnedAt);

  return {
    status: "pinned",
    channelId: target.id,
    parentChannelId: target.parentChannelId,
    serverId: target.serverId,
    pinnedAt,
  };
}

export async function upsertChannelPin(
  db: Database,
  userId: string,
  channelId: string,
  pinnedAt: string,
): Promise<void> {
  await db
    .insert(communityChannelPin)
    .values({ userId, channelId, pinnedAt })
    .onConflictDoUpdate({
      target: [communityChannelPin.userId, communityChannelPin.channelId],
      set: { pinnedAt: sql`excluded.pinned_at` },
    });
}

export async function unpinThreadConversation(
  db: Database,
  userId: string,
  channelId: string,
): Promise<void> {
  await buildDeleteChannelPinForUserStatement(db, userId, channelId);
}

export function buildDeleteChannelPinsForChannelStatement(db: Database, channelId: string) {
  return db
    .delete(communityChannelPin)
    .where(eq(communityChannelPin.channelId, channelId));
}

export function buildDeleteChannelPinForUserStatement(
  db: Database,
  userId: string,
  channelId: string,
) {
  return db
    .delete(communityChannelPin)
    .where(
      and(
        eq(communityChannelPin.userId, userId),
        eq(communityChannelPin.channelId, channelId),
      ),
    );
}

export function buildDeleteChannelPinsForUsersInChannelsStatement(
  db: Database,
  userIds: readonly string[],
  channelIdsSubquery: any,
  extraGuards: SQL[] = [],
) {
  const userMatcher = userIds.length === 1
    ? eq(communityChannelPin.userId, userIds[0]!)
    : inArray(communityChannelPin.userId, jsonTextSet(db, [...userIds]));
  return db
    .delete(communityChannelPin)
    .where(
      and(
        userMatcher,
        inArray(communityChannelPin.channelId, channelIdsSubquery),
        ...extraGuards,
      ),
    );
}
