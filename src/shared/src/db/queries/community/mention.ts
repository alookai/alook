import { eq, and, gt, inArray, isNull, desc, exists, lte, sql, type SQL } from "drizzle-orm";
import { accountChannelCursor, communityChannel, communityMention, UNREAD_MENTION_SQL, communityMessage } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { jsonTextSet } from "../json-set";
import { MENTION_KIND, type MentionKind } from "../../../constants/community";
import {
  accountReadStateRevisionBuilder,
  advanceReadStateRevisionWhenBuilder,
} from "./read-state";
import {
  hasSuppressedNotificationSetting,
  mentionNotificationEligibleSql,
  notificationLevelAllowsMentions,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";
import { archivedForumOpenerJoinCondition, archivedForumOpenerTag } from "./inbox-unread-helpers";
import { isNotSystemMessageSql } from "./system-message-sql";

const liveNonSystemMentionMessageConds = [
  isNull(communityMessage.deletedAt),
  isNotSystemMessageSql(communityMessage.type),
];

export async function listMessageAttentionTargets(
  db: Database,
  messageId: string,
): Promise<Array<{ userId: string; kind: MentionKind }>> {
  const rows = await db
    .select({ userId: communityMention.userId, kind: communityMention.kind })
    .from(communityMention)
    .where(eq(communityMention.messageId, messageId));
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = `${row.userId}:${row.kind}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((row) => ({ ...row, kind: row.kind as MentionKind }));
}

function buildUnreadMentionScopesQuery(
  db: Database,
  userId: string,
  channelScopePredicate: SQL<unknown>,
  aliased = false,
) {
  return db
    .select({
      channelId: aliased ? sql<string>`${communityChannel.id}`.as("channel_id") : communityChannel.id,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      attentionCount: aliased
        ? sql<number>`COUNT(*)`.mapWith(Number).as("attention_count")
        : sql<number>`COUNT(*)`.mapWith(Number),
      lastAttentionSeq: aliased
        ? sql<number>`MAX(${communityMessage.seq})`.mapWith(Number).as("last_attention_seq")
        : sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
    })
    .from(communityMention)
    .crossJoin(communityMessage)
    .crossJoin(communityChannel)
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityMessage.channelId),
      ),
    )
    .leftJoin(
      archivedForumOpenerTag,
      archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id),
    )
    .where(and(
      eq(communityMention.userId, userId),
      UNREAD_MENTION_SQL,
      eq(communityMessage.id, communityMention.messageId),
      ...liveNonSystemMentionMessageConds,
      eq(communityChannel.id, communityMessage.channelId),
      isNull(archivedForumOpenerTag.messageId),
      gt(
        communityMessage.seq,
        sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`,
      ),
      channelScopePredicate,
    ))
    .groupBy(communityChannel.id);
}

export function buildUnreadMentionScopesAnchorScopedQuery(
  db: Database,
  userId: string,
  uniqueIds: readonly string[],
) {
  return buildUnreadMentionScopesQuery(
    db,
    userId,
    inArray(
      sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
      jsonTextSet(db, uniqueIds),
    ),
    true,
  );
}

export function filterUnreadMentionScopes<
  T extends { channelId: string; serverId: string | null; parentChannelId: string | null },
>(rows: T[], settings?: NotificationSettingLookup): T[] {
  if (settings === undefined || !hasSuppressedNotificationSetting(settings)) return rows;
  return rows.filter((row) =>
    notificationLevelAllowsMentions(
      resolveEffectiveNotificationLevel(settings, {
        id: row.channelId,
        serverId: row.serverId,
        parentChannelId: row.parentChannelId,
      }),
    ),
  );
}

export function buildUnreadMentionsBatchQuery(
  db: Database,
  userId: string,
  limit?: number,
  extra: SQL<unknown>[] = [],
  suppressMuted = false,
) {
  const channelSql = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    defaultNotificationLevel: communityChannel.defaultNotificationLevel,
    type: communityChannel.type,
  };
  const q = db
    .select({
      mentionId: sql<string>`${communityMention.id}`.as("mnt_id"),
      mentionKind: sql<string>`${communityMention.kind}`.as("mnt_kind"),
      mentionUserId: sql<string>`${communityMention.userId}`.as("mnt_user_id"),
      mentionChannelId: sql<string>`${communityMention.channelId}`.as("mnt_channel_id"),
      mentionMessageId: sql<string>`${communityMention.messageId}`.as("mnt_message_id"),
      mentionMessageSeq: sql<number>`${communityMention.messageSeq}`.as("mnt_message_seq"),
      mentionRead: sql<number>`${communityMention.read}`.as("mnt_read"),
      mentionCreatedAt: sql<string>`${communityMention.createdAt}`.as("mnt_created_at"),
      msgId: sql<string>`${communityMessage.id}`.as("msg_id"),
      msgChannelId: sql<string>`${communityMessage.channelId}`.as("msg_channel_id"),
      msgAuthorId: sql<string>`${communityMessage.authorId}`.as("msg_author_id"),
      msgSeq: sql<number>`${communityMessage.seq}`.as("msg_seq"),
      msgContent: sql<string>`${communityMessage.content}`.as("msg_content"),
      msgType: sql<string>`${communityMessage.type}`.as("msg_type"),
      msgMentionType: sql<string | null>`${communityMessage.mentionType}`.as("msg_mention_type"),
      msgReplyToId: sql<string | null>`${communityMessage.replyToId}`.as("msg_reply_to_id"),
      msgEmbeds: sql<string | null>`${communityMessage.embeds}`.as("msg_embeds"),
      msgCreatedAt: sql<string>`${communityMessage.createdAt}`.as("msg_created_at"),
      msgClientNonce: sql<string | null>`${communityMessage.clientNonce}`.as("msg_client_nonce"),
      msgFriendshipId: sql<string | null>`${communityMessage.friendshipId}`.as("msg_friendship_id"),
      authorId: sql<string>`${user.id}`.as("author_id"),
      authorName: sql<string>`${user.name}`.as("author_name"),
      authorDiscriminator: sql<string>`${user.discriminator}`.as("author_discriminator"),
      authorImage: sql<string | null>`${user.image}`.as("author_image"),
      authorAvatarVersion: sql<number>`${user.avatarVersion}`.as("author_avatar_version"),
      authorOwnerUserId: sql<string | null>`${user.ownerUserId}`.as("author_owner_user_id"),
      channelServerId: sql<string | null>`${communityChannel.serverId}`.as("ch_server_id"),
      channelParentChannelId: sql<string | null>`${communityChannel.parentChannelId}`.as(
        "ch_parent_channel_id",
      ),
    })
    .from(communityMention)
    .innerJoin(communityMessage, eq(communityMention.messageId, communityMessage.id))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityMessage.channelId),
      ),
    )
    .leftJoin(
      archivedForumOpenerTag,
      archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id),
    )
    .where(
      and(
        eq(communityMention.userId, userId),
        UNREAD_MENTION_SQL,
        ...liveNonSystemMentionMessageConds,
        isNull(archivedForumOpenerTag.messageId),
        gt(
          communityMessage.seq,
          sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`,
        ),
        ...extra,
        ...(suppressMuted ? [mentionNotificationEligibleSql(userId, channelSql)] : []),
      ),
    )
    .orderBy(desc(communityMention.createdAt));
  return limit !== undefined ? q.limit(limit) : q;
}

export type UnreadMentionBatchRow = Awaited<ReturnType<typeof buildUnreadMentionsBatchQuery>>[number];

export function mapUnreadMentionBatchRow(row: UnreadMentionBatchRow) {
  return {
    mention: {
      id: row.mentionId,
      kind: row.mentionKind,
      userId: row.mentionUserId,
      channelId: row.mentionChannelId,
      messageId: row.mentionMessageId,
      messageSeq: row.mentionMessageSeq,
      read: row.mentionRead,
      createdAt: row.mentionCreatedAt,
    },
    message: {
      id: row.msgId,
      channelId: row.msgChannelId,
      authorId: row.msgAuthorId,
      seq: row.msgSeq,
      content: row.msgContent,
      type: row.msgType,
      mentionType: row.msgMentionType,
      replyToId: row.msgReplyToId,
      embeds: row.msgEmbeds,
      createdAt: row.msgCreatedAt,
      deletedAt: null as string | null,
      clientNonce: row.msgClientNonce,
      friendshipId: row.msgFriendshipId,
    },
    author: {
      id: row.authorId,
      name: row.authorName,
      discriminator: row.authorDiscriminator,
      image: row.authorImage,
      avatarVersion: row.authorAvatarVersion,
      ownerUserId: row.authorOwnerUserId,
    },
    channelServerId: row.channelServerId,
    channelParentChannelId: row.channelParentChannelId,
  };
}

export function deriveMentionScopesFromRows(
  rows: ReadonlyArray<{
    message: { channelId: string; seq: number };
    channelServerId: string | null;
    channelParentChannelId: string | null;
  }>,
) {
  const byChannel = new Map<
    string,
    {
      channelId: string;
      serverId: string | null;
      parentChannelId: string | null;
      attentionCount: number;
      lastAttentionSeq: number;
    }
  >();
  for (const row of rows) {
    const existing = byChannel.get(row.message.channelId);
    if (existing) {
      existing.attentionCount += 1;
      if (row.message.seq > existing.lastAttentionSeq) existing.lastAttentionSeq = row.message.seq;
    } else {
      byChannel.set(row.message.channelId, {
        channelId: row.message.channelId,
        serverId: row.channelServerId,
        parentChannelId: row.channelParentChannelId,
        attentionCount: 1,
        lastAttentionSeq: row.message.seq,
      });
    }
  }
  return [...byChannel.values()];
}

export async function listUnreadMentions(
  db: Database,
  userId: string,
  opts: {
    limit?: number;
    visibleChannelIds?: string[];
    visibleAnchorChannelIds?: string[];
    settings?: NotificationSettingLookup;
  },
) {
  const settings = opts.settings;
  const suppressMuted = settings !== undefined && hasSuppressedNotificationSetting(settings);
  const runScoped = async (extra: SQL<unknown>[]) => {
    const rows = (
      await buildUnreadMentionsBatchQuery(db, userId, opts.limit, extra, suppressMuted)
    ).map(mapUnreadMentionBatchRow);
    const filtered = suppressMuted
      ? rows.filter((row) =>
          notificationLevelAllowsMentions(
            resolveEffectiveNotificationLevel(settings, {
              id: row.message.channelId,
              serverId: row.channelServerId,
              parentChannelId: row.channelParentChannelId,
            }),
          ),
        )
      : rows;
    return filtered.map(({ mention, message, author }) => ({ mention, message, author }));
  };

  if (opts.visibleAnchorChannelIds !== undefined) {
    const uniqueAnchorIds = [...new Set(opts.visibleAnchorChannelIds)];
    if (uniqueAnchorIds.length === 0) return [];
    return runScoped([
      inArray(
        sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
        jsonTextSet(db, uniqueAnchorIds),
      ),
    ]);
  }

  const visibleChannelIds = opts.visibleChannelIds ?? [];
  if (visibleChannelIds.length === 0) return [];
  const merged = (
    await Promise.all(
      chunk(visibleChannelIds, D1_MAX_IN_PARAMS).map((ids) =>
        runScoped([inArray(communityMessage.channelId, ids)]),
      ),
    )
  ).flat();
  merged.sort((a, b) => (a.message.createdAt < b.message.createdAt ? 1 : -1));
  return opts.limit !== undefined ? merged.slice(0, opts.limit) : merged;
}

async function runMentionRevisionBatch(
  db: Database,
  userId: string,
  unreadCondition: SQL<unknown>,
  mutation: unknown,
) {
  const unreadExists = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMention)
      .where(unreadCondition),
  );
  const results = await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, unreadExists),
    mutation,
    accountReadStateRevisionBuilder(db, userId),
  ] as any) as unknown[];
  return {
    changed: (results[0] as Array<{ revision: number }>).length > 0,
    revision: (results[2] as Array<{ revision: number }>)[0]?.revision ?? 0,
  };
}

export async function markAllMentionsReadWithRevision(
  db: Database,
  userId: string
) {
  const where = and(eq(communityMention.userId, userId), UNREAD_MENTION_SQL)!;
  return runMentionRevisionBatch(
    db,
    userId,
    where,
    db.update(communityMention).set({ read: 1 }).where(where),
  );
}

export function markMessageMentionReadBuilder(db: Database, userId: string, messageId: string) {
  return db
    .update(communityMention)
    .set({ read: 1 })
    .where(
      and(
        eq(communityMention.userId, userId),
        eq(communityMention.messageId, messageId),
        UNREAD_MENTION_SQL,
      ),
    );
}

function matchingUnreadMentionIdsQuery(
  db: Database,
  userId: string,
  targets: readonly { channelId: string; targetSeq: number }[],
) {
  const encodedTargets = JSON.stringify(
    targets.map(({ channelId, targetSeq }) => [channelId, targetSeq]),
  );
  const targetChannelId = sql<string>`CAST(json_extract(mention_target.value, '$[0]') AS TEXT)`;
  const targetSeq = sql<number>`CAST(json_extract(mention_target.value, '$[1]') AS INTEGER)`;
  return db
    .select({ id: communityMention.id })
    .from(sql`json_each(${encodedTargets}) AS mention_target`)
    .crossJoin(communityMention)
    .where(
      and(
        eq(communityMention.userId, userId),
        UNREAD_MENTION_SQL,
        eq(communityMention.channelId, targetChannelId),
        lte(communityMention.messageSeq, targetSeq),
      ),
    );
}

export function unreadAnyChannelMentionThroughSeqCondition(
  db: Database,
  userId: string,
  targets: readonly { channelId: string; targetSeq: number }[],
): SQL<unknown> {
  return exists(matchingUnreadMentionIdsQuery(db, userId, targets));
}

export function markManyChannelMentionsReadBuilder(
  db: Database,
  userId: string,
  targets: readonly { channelId: string; targetSeq: number }[],
) {
  return db
    .update(communityMention)
    .set({ read: 1 })
    .where(inArray(communityMention.id, matchingUnreadMentionIdsQuery(db, userId, targets)));
}

/**
 * True when the given user is `@`-mentioned on the given message (`kind =
 * "mention"`). Used by wake_trigger audit rows to record `reason: "mention"`
 * vs the default `"unread"`.
 */
export async function hasMentionForMessage(
  db: Database,
  messageId: string,
  userId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: communityMention.id })
    .from(communityMention)
    .where(
      and(
        eq(communityMention.messageId, messageId),
        eq(communityMention.userId, userId),
        eq(communityMention.kind, MENTION_KIND.MENTION)
      )
    )
    .limit(1);
  return rows.length > 0;
}

export function mentionPairKey(messageId: string, userId: string): string {
  return `${messageId}\u0000${userId}`;
}

export async function listMentionedPairsForMessages(
  db: Database,
  pairs: ReadonlyArray<{ messageId: string; userId: string }>,
): Promise<Set<string>> {
  const uniqueMessageIds = [...new Set(pairs.map((p) => p.messageId).filter((id) => id.length > 0))];
  const uniqueUserIds = [...new Set(pairs.map((p) => p.userId).filter((id) => id.length > 0))];
  if (uniqueMessageIds.length === 0 || uniqueUserIds.length === 0) return new Set();
  const requested = new Set(pairs.map((p) => mentionPairKey(p.messageId, p.userId)));
  const rows = await db
    .selectDistinct({
      messageId: communityMention.messageId,
      userId: communityMention.userId,
    })
    .from(communityMention)
    .where(
      and(
        uniqueMessageIds.length === 1
          ? eq(communityMention.messageId, uniqueMessageIds[0]!)
          : inArray(communityMention.messageId, jsonTextSet(db, uniqueMessageIds)),
        eq(communityMention.kind, MENTION_KIND.MENTION),
        uniqueUserIds.length === 1
          ? eq(communityMention.userId, uniqueUserIds[0]!)
          : inArray(communityMention.userId, jsonTextSet(db, uniqueUserIds)),
      ),
    );
  const out = new Set<string>();
  for (const row of rows) {
    const key = mentionPairKey(row.messageId, row.userId);
    if (requested.has(key)) out.add(key);
  }
  return out;
}

export async function listMentionedUserIdsForMessage(
  db: Database,
  messageId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const pairs = await listMentionedPairsForMessages(
    db,
    uniqueIds.map((userId) => ({ messageId, userId })),
  );
  const out = new Set<string>();
  for (const userId of uniqueIds) {
    if (pairs.has(mentionPairKey(messageId, userId))) out.add(userId);
  }
  return out;
}

export async function dismissMentionWithRevision(
  db: Database,
  userId: string,
  mentionId: string
) {
  const where = and(
    eq(communityMention.id, mentionId),
    eq(communityMention.userId, userId),
    UNREAD_MENTION_SQL,
  )!;
  return runMentionRevisionBatch(db, userId, where, db.delete(communityMention).where(where));
}
