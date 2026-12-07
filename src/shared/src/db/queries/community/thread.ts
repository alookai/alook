import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import { communityChannel, communityChannelMember, communityForumPostCount, communityMessageTag } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../../index";
import { chunk, D1_MAX_IN_PARAMS } from "../_chunk";
import { jsonTextSet } from "../_json-set";
import { FORUM_ARCHIVE_TAG, type ParticipantSource } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { escapeLikePattern } from "../../../utils/sql-like";

// The NOTIFICATION set for a child thread — relation='notify' rows
// on `community_channel_member` (formerly the standalone
// community_thread_participant table). A thread/post is not an access unit —
// any parent-channel member can read it — so these rows only decide who gets
// pinged / sees the unit as unread. Admins are NOT auto-included: the notify
// set is exactly these rows.
//
// There is no per-participant mute here — muting is the OUTER channel-header
// notification level, not a property of participation. Participation is
// add / leave only. A user may also hold a relation='access' row on the same
// channel; the two coexist under the (channel_id, user_id, relation) unique.

const NOTIFY_CONFLICT_TARGET = [
  communityChannelMember.channelId,
  communityChannelMember.userId,
  communityChannelMember.relation,
] as const;

// Idempotent add. `onConflictDoNothing` so a re-mention/re-speak of an existing
// participant is a no-op (does NOT overwrite `source`).
// Returns the inserted row, or null when the participant already existed.
export async function addThreadParticipant(
  db: Database,
  data: { threadChannelId: string; userId: string; source: ParticipantSource }
) {
  const rows = await db
    .insert(communityChannelMember)
    .values({
      channelId: data.threadChannelId,
      userId: data.userId,
      relation: "notify",
      source: data.source,
    })
    .onConflictDoNothing({ target: [...NOTIFY_CONFLICT_TARGET] })
    .returning();
  return rows[0] ?? null;
}

export async function listThreadParticipantUserIds(
  db: Database,
  threadChannelId: string
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, threadChannelId),
        eq(communityChannelMember.relation, "notify")
      )
    );
  return rows.map((r) => r.userId);
}

export async function listThreadParticipants(
  db: Database,
  threadChannelId: string,
  opts?: { limit?: number; cursor?: string; q?: string }
) {
  const conditions = [
    eq(communityChannelMember.channelId, threadChannelId),
    eq(communityChannelMember.relation, "notify"),
  ];
  if (opts?.cursor) {
    conditions.push(gt(communityChannelMember.userId, opts.cursor));
  }
  const queryText = opts?.q?.trim();
  if (queryText) {
    const pattern = `${escapeLikePattern(queryText)}%`;
    conditions.push(
      isNull(user.deletedAt),
      or(
        sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
        sql`${user.email} LIKE ${pattern} ESCAPE '\\'`,
      )!,
    );
  }
  const baseQuery = db
    .select({
      userId: communityChannelMember.userId,
      source: communityChannelMember.source,
      addedAt: communityChannelMember.addedAt,
      userName: user.name,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
      discriminator: user.discriminator,
    })
    .from(communityChannelMember)
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .where(and(...conditions))
    .orderBy(asc(communityChannelMember.userId));
  return opts?.limit !== undefined ? baseQuery.limit(opts.limit) : baseQuery;
}

export async function listParticipantsForChannels(
  db: Database,
  channelIds: string[],
  limitPerChannel?: number
) {
  if (channelIds.length === 0) return [];
  // D1 caps each statement at 100 bind parameters. Both variants below bind
  // every channel id plus fixed predicates (and the ranked variant also binds
  // the per-channel limit), so hydrate in safe chunks. De-duplicate first so
  // an id repeated across chunk boundaries cannot duplicate participant rows.
  const channelIdChunks = chunk([...new Set(channelIds)], D1_MAX_IN_PARAMS);
  if (limitPerChannel !== undefined) {
    const batches = await Promise.all(channelIdChunks.map((ids) => {
      const ranked = db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
          addedAt: communityChannelMember.addedAt,
          userName: user.name,
          userImage: user.image,
          userAvatarVersion: user.avatarVersion,
          discriminator: user.discriminator,
          participantCount: sql<number>`count(*) over (partition by ${communityChannelMember.channelId})`.as("participant_count"),
          rank: sql<number>`row_number() over (partition by ${communityChannelMember.channelId} order by ${communityChannelMember.addedAt}, ${communityChannelMember.userId})`.as("participant_rank"),
        })
        .from(communityChannelMember)
        .innerJoin(user, eq(user.id, communityChannelMember.userId))
        .where(and(
          inArray(communityChannelMember.channelId, ids),
          eq(communityChannelMember.relation, "notify")
        ))
        .as("ranked_participants");
      return db
        .select({
          channelId: ranked.channelId,
          userId: ranked.userId,
          addedAt: ranked.addedAt,
          userName: ranked.userName,
          userImage: ranked.userImage,
          userAvatarVersion: ranked.userAvatarVersion,
          discriminator: ranked.discriminator,
          participantCount: ranked.participantCount,
        })
        .from(ranked)
        .where(lte(ranked.rank, limitPerChannel))
        .orderBy(asc(ranked.channelId), asc(ranked.addedAt), asc(ranked.userId));
    }));
    return batches.flat().sort((a, b) =>
      compareAsciiSqliteBinary(a.channelId, b.channelId) ||
      compareAsciiSqliteBinary(a.addedAt, b.addedAt) ||
      compareAsciiSqliteBinary(a.userId, b.userId)
    );
  }
  const batches = await Promise.all(channelIdChunks.map((ids) => db
    .select({
      channelId: communityChannelMember.channelId,
      userId: communityChannelMember.userId,
      addedAt: communityChannelMember.addedAt,
      userName: user.name,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
      discriminator: user.discriminator,
    })
    .from(communityChannelMember)
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .where(
      and(
        inArray(communityChannelMember.channelId, ids),
        eq(communityChannelMember.relation, "notify")
      )
    )));
  return batches.flat();
}

export async function isThreadParticipant(
  db: Database,
  threadChannelId: string,
  userId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannelMember.id })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, threadChannelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "notify")
      )
    )
    .limit(1);
  return rows.length > 0;
}

export async function listParticipatingThreadIds(
  db: Database,
  threadChannelIds: string[],
  userId: string
): Promise<string[]> {
  if (threadChannelIds.length === 0) return [];
  // Chunk the `inArray` for D1's 100-param limit; no order/limit → concat.
  const rows = (
    await Promise.all(
      chunk(threadChannelIds, D1_MAX_IN_PARAMS).map((ids) =>
        db
          .select({ channelId: communityChannelMember.channelId })
          .from(communityChannelMember)
          .where(
            and(
              inArray(communityChannelMember.channelId, ids),
              eq(communityChannelMember.userId, userId),
              eq(communityChannelMember.relation, "notify")
            )
          )
      )
    )
  ).flat();
  return rows.map((r) => r.channelId);
}

export async function listParticipatingThreadIdsByParentIds(
  db: Database,
  userId: string,
  parentChannelIds: readonly string[],
): Promise<string[]> {
  const uniqueParentIds = [...new Set(parentChannelIds)];
  if (uniqueParentIds.length === 0) return [];
  const rows = await db
    .select({ channelId: communityChannel.id })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "notify"),
        eq(communityChannel.id, communityChannelMember.channelId),
        inArray(communityChannel.parentChannelId, jsonTextSet(db, uniqueParentIds)),
        eq(communityChannel.type, "thread"),
      ),
    );
  return rows.map((r) => r.channelId);
}

export type ForumCreatedAtCursor = { createdAt: string; id: string };

export type ForumSidebarRetainedDisposition =
  | "eligible"
  | "opener-archived"
  | "genuine-negative";

export async function listForumThreadsByCreatedAt(
  db: Database,
  params: {
    parentChannelId: string;
    tag?: string;
    cursor?: ForumCreatedAtCursor;
    limit: number;
  }
) {
  const activityAt = sql<string>`coalesce(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`;
  const conditions = [
    eq(communityChannel.parentChannelId, params.parentChannelId),
    sql`${communityChannel.type} = 'thread'`,
    sql`${communityChannel.archived} = 0`,
    isNotNull(communityChannel.parentMessageId),
  ];
  const archiveTagQuery = db
    .select({ messageId: communityMessageTag.messageId })
    .from(communityMessageTag)
    .where(and(
      eq(communityMessageTag.messageId, communityChannel.parentMessageId),
      eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG)
    ));
  if (params.tag === FORUM_ARCHIVE_TAG) {
    conditions.push(exists(archiveTagQuery));
  } else {
    conditions.push(notExists(archiveTagQuery));
  }
  if (params.tag && params.tag !== FORUM_ARCHIVE_TAG) {
    const selectedTagQuery = db
      .select({ messageId: communityMessageTag.messageId })
      .from(communityMessageTag)
      .where(and(
        eq(communityMessageTag.messageId, communityChannel.parentMessageId),
        eq(communityMessageTag.tag, params.tag)
      ));
    conditions.push(exists(selectedTagQuery));
  }
  if (params.cursor) {
    conditions.push(
      lte(communityChannel.createdAt, params.cursor.createdAt),
      or(
        lt(communityChannel.createdAt, params.cursor.createdAt),
        and(
          eq(communityChannel.createdAt, params.cursor.createdAt),
          lt(communityChannel.id, params.cursor.id)
        )
      )!,
    );
  }

  const select = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    categoryId: communityChannel.categoryId,
    name: communityChannel.name,
    type: communityChannel.type,
    topic: communityChannel.topic,
    position: communityChannel.position,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
    messageCount: communityChannel.messageCount,
    archived: communityChannel.archived,
    parentMessageId: communityChannel.parentMessageId,
    lastMessageAt: communityChannel.lastMessageAt,
    createdAt: communityChannel.createdAt,
    activityAt: activityAt.as("activity_at"),
  } as const;

  return db
    .select(select)
    .from(communityChannel)
    .where(and(...conditions))
    .orderBy(desc(communityChannel.createdAt), desc(communityChannel.id))
    .limit(params.limit);
}

/**
 * Viewer-participating forum posts for the nested server sidebar. The caller
 * supplies only forum ids that already passed the viewer's top-level visibility
 * gate; notify membership narrows that trusted set to posts the viewer follows.
 * The rolling activity window and row_number limit are applied per forum in SQL.
 *
 * `retainId` is the currently open post. If it is a valid participating post
 * under one of the visible forums, keep it even outside the rolling window or
 * top-N and let it displace that forum's final ordinary row.
 */
export async function listParticipatingForumThreads(
  db: Database,
  params: {
    parentChannelIds: string[];
    userId: string;
    activeAfter: string;
    limitPerParent: number;
    retainId?: string;
  }
) {
  const parentChannelIds = [...new Set(params.parentChannelIds)];
  if (parentChannelIds.length === 0 || params.limitPerParent < 1) {
    return {
      canonical: [],
      retained: null,
      retainedDisposition: params.retainId ? "genuine-negative" as const : null,
    };
  }

  const activityAt = sql<string>`coalesce(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`;
  const select = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    categoryId: communityChannel.categoryId,
    name: communityChannel.name,
    type: communityChannel.type,
    topic: communityChannel.topic,
    position: communityChannel.position,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
    messageCount: communityChannel.messageCount,
    archived: communityChannel.archived,
    parentMessageId: communityChannel.parentMessageId,
    lastMessageAt: communityChannel.lastMessageAt,
    createdAt: communityChannel.createdAt,
    activityAt: activityAt.as("activity_at"),
  } as const;

  const batches = await Promise.all(
    chunk(parentChannelIds, D1_MAX_IN_PARAMS).map((parentIds) => {
      // Probe `community_channel_member` (`uq_channel_member`) before checking
      // `community_message_tag` so non-participating threads are discarded
      // without extra archive-tag index lookups.
      const ranked = db
        .select({
          ...select,
          rank: sql<number>`row_number() over (partition by ${communityChannel.parentChannelId} order by ${activityAt} desc, ${communityChannel.id} desc)`.as("sidebar_rank"),
        })
        .from(communityChannel)
        .crossJoin(communityChannelMember)
        .leftJoin(
          communityMessageTag,
          and(
            eq(communityMessageTag.messageId, communityChannel.parentMessageId),
            eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG),
          ),
        )
        .where(and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.userId, params.userId),
          eq(communityChannelMember.relation, "notify"),
          inArray(communityChannel.parentChannelId, parentIds),
          sql`${communityChannel.type} = 'thread'`,
          sql`${communityChannel.archived} = 0`,
          isNotNull(communityChannel.parentMessageId),
          gt(activityAt, params.activeAfter),
          isNull(communityMessageTag.messageId),
        ))
        .as("ranked_sidebar_threads");

      return db
        .select({
          id: ranked.id,
          serverId: ranked.serverId,
          categoryId: ranked.categoryId,
          name: ranked.name,
          type: ranked.type,
          topic: ranked.topic,
          position: ranked.position,
          parentChannelId: ranked.parentChannelId,
          creatorId: ranked.creatorId,
          messageCount: ranked.messageCount,
          archived: ranked.archived,
          parentMessageId: ranked.parentMessageId,
          lastMessageAt: ranked.lastMessageAt,
          createdAt: ranked.createdAt,
          activityAt: ranked.activityAt,
        })
        .from(ranked)
        .where(lte(ranked.rank, params.limitPerParent))
        .orderBy(asc(ranked.parentChannelId), desc(ranked.activityAt), desc(ranked.id));
    }),
  );
  const rows = batches.flat();
  let retained: (typeof rows)[number] | null = null;
  let retainedDisposition: ForumSidebarRetainedDisposition | null = params.retainId
    ? "genuine-negative"
    : null;

  if (params.retainId) {
    // Scope the retained lookup inside the same caller-authorized parent set,
    // rather than fetching an arbitrary id first and masking it in JS. Chunking
    // preserves that structural scope without exceeding D1's bind ceiling.
    const retainedCandidate = (await Promise.all(
      chunk(parentChannelIds, D1_MAX_IN_PARAMS).map((parentIds) => db
        .select(select)
        .from(communityChannel)
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, communityChannel.id),
            eq(communityChannelMember.userId, params.userId),
            eq(communityChannelMember.relation, "notify"),
          ),
        )
        .where(and(
          eq(communityChannel.id, params.retainId!),
          inArray(communityChannel.parentChannelId, parentIds),
          sql`${communityChannel.type} = 'thread'`,
          sql`${communityChannel.archived} = 0`,
          isNotNull(communityChannel.parentMessageId),
        ))
        .limit(1)),
    )).flat()[0] ?? null;
    if (retainedCandidate?.parentMessageId) {
      const archived = (await db
        .select({ messageId: communityMessageTag.messageId })
        .from(communityMessageTag)
        .where(and(
          eq(communityMessageTag.messageId, retainedCandidate.parentMessageId),
          eq(communityMessageTag.tag, FORUM_ARCHIVE_TAG)
        ))
        .limit(1))[0];
      if (archived) {
        retainedDisposition = "opener-archived";
      } else {
        retained = retainedCandidate;
        retainedDisposition = "eligible";
      }
    }
  }

  return {
    canonical: rows.sort((a, b) =>
      compareAsciiSqliteBinary(a.parentChannelId ?? "", b.parentChannelId ?? "") ||
      compareAsciiSqliteBinary(b.activityAt, a.activityAt) ||
      compareAsciiSqliteBinary(b.id, a.id)
    ),
    retained,
    retainedDisposition,
  };
}

export async function countUnarchivedForumPosts(db: Database, serverId: string, parentChannelIds: string[]) {
  const counts: Record<string, number> = Object.fromEntries(parentChannelIds.map(id => [id, 0]));
  const uniqueIds = [...new Set(parentChannelIds)];
  if (uniqueIds.length === 0) return counts;
  const rows = await db
    .select({
      parentId: communityForumPostCount.channelId,
      total: communityForumPostCount.unarchivedCount,
    })
    .from(communityForumPostCount)
    .where(and(
      eq(communityForumPostCount.serverId, serverId),
      inArray(communityForumPostCount.channelId, jsonTextSet(db, uniqueIds)),
    ));
  for (const row of rows) counts[row.parentId] = row.total;
  return counts;
}
