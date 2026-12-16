import { and, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jsonTextSet } from "../json-set";
import { runBatch, runBatchDynamic } from "../../batch";
import {
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityMessageSeq,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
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
  ];
}

export function homeUnreadMentionConditions(
  db: Database,
  userId: string,
  ids: string[],
) {
  return [
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    eq(communityMention.userId, userId),
    eq(communityMention.channelId, communityChannel.id),
    gt(
      communityMention.messageSeq,
      sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`,
    ),
    eq(communityMessage.id, communityMention.messageId),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    ne(communityMessage.authorId, userId),
  ];
}

export function serverMentionUnreadConditions(
  db: Database,
  userId: string,
  ids: readonly string[],
  opts?: { excludeSelf?: boolean; channelIdRef?: SQLWrapper },
) {
  const idCond = opts?.channelIdRef
    ? eq(communityChannel.id, opts.channelIdRef)
    : inArray(communityChannel.id, jsonTextSet(db, ids));
  return [
    idCond,
    eq(communityMention.userId, userId),
    eq(communityMention.channelId, communityChannel.id),
    gt(
      communityMention.messageSeq,
      sql<number>`CASE WHEN ${communityReadState.id} IS NOT NULL THEN COALESCE(${communityReadState.lastReadSeq}, 0) ELSE -1 END`,
    ),
    eq(communityMessage.id, communityMention.messageId),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    ...(opts?.excludeSelf === false ? [] : [ne(communityMessage.authorId, userId)]),
    or(
      isNotNull(communityReadState.id),
      gt(communityMessage.createdAt, communityServerMember.joinedAt),
    ),
  ];
}

export function agentMentionUnreadConditions(
  db: Database,
  botUserId: string,
  ids: readonly string[],
) {
  return [
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    eq(communityMention.userId, botUserId),
    eq(communityMention.channelId, communityChannel.id),
    gt(
      communityMention.messageSeq,
      sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`,
    ),
    eq(communityMessage.id, communityMention.messageId),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    ne(communityMessage.authorId, botUserId),
    sql`${communityMessage.createdAt} > COALESCE(${communityChannelMember.addedAt}, ${communityServerMember.joinedAt}, '')`,
  ];
}

export function unreadAggregateColumns(distinctMessages = false) {
  return {
    lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`.as("last_message_at"),
    lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number).as("last_unread_seq"),
    unreadCount: (distinctMessages
      ? sql<number>`COUNT(DISTINCT ${communityMessage.id})`
      : sql<number>`COUNT(*)`).mapWith(Number).as("unread_count"),
  };
}

export function buildHomeUnreadGroupQuery(
  db: Database,
  userId: string,
  ids: string[],
  mentionsOnly: boolean,
  opts?: { unarchivedOnly?: boolean },
) {
  const base = db
    .select({ channelId: communityChannel.id, ...unreadAggregateColumns(mentionsOnly) })
    .from(communityChannel)
    .leftJoin(
      communityReadState,
      and(eq(communityReadState.channelId, communityChannel.id), eq(communityReadState.userId, userId)),
    )
    .leftJoin(communityMessageSeq, eq(communityMessageSeq.channelId, communityChannel.id));
  const seqGate = or(
    isNull(communityMessageSeq.nextSeq),
    gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
  );
  const archivedCond = opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : [];
  if (mentionsOnly) {
    return base
      .crossJoin(communityMention)
      .crossJoin(communityMessage)
      .where(and(...archivedCond, seqGate, ...homeUnreadMentionConditions(db, userId, ids)))
      .groupBy(communityChannel.id);
  }
  return base
    .crossJoin(communityMessage)
    .where(and(...archivedCond, seqGate, ...homeUnreadMessageConditions(db, userId, ids)))
    .groupBy(communityChannel.id);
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

export function buildProbePassiveServerUnreadChannelsQuery(
  db: Database,
  userId: string,
  ids: string[],
) {
  const passiveChannelIds = jsonTextSet(db, ids).as("passive_unread_channel_ids");
  return db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      channelName: sql<string>`${communityChannel.name}`.as("channel_name"),
      serverId: communityChannel.serverId,
      serverName: sql<string>`${communityServer.name}`.as("server_name"),
      type: communityChannel.type,
      parentChannelId: communityChannel.parentChannelId,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`.as("last_message_at"),
      lastUnreadSeq: passiveServerLatestUnreadSeqSql(userId).as("last_unread_seq"),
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
}

type RawPassiveServerUnreadRow = Awaited<ReturnType<typeof buildProbePassiveServerUnreadChannelsQuery>>[number];

export function mapPassiveServerUnreadRows(rows: readonly RawPassiveServerUnreadRow[]) {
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

export function buildProbePassiveUnreadDmsQuery(
  db: Database,
  userId: string,
  ids: string[],
) {
  const passiveDmIds = jsonTextSet(db, ids).as("passive_unread_dm_ids");
  return db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      otherUserId: sql<string>`${user.id}`.as("other_user_id"),
      otherUserName: user.name,
      otherUserDiscriminator: user.discriminator,
      otherUserImage: user.image,
      otherUserAvatarVersion: user.avatarVersion,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`.as("last_message_at"),
      lastUnreadSeq: passiveHomeLatestUnreadSeqSql(userId).as("last_unread_seq"),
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
}

type RawPassiveUnreadDmRow = Awaited<ReturnType<typeof buildProbePassiveUnreadDmsQuery>>[number];

export function mapPassiveUnreadDmRows(rows: readonly RawPassiveUnreadDmRow[]) {
  return rows.flatMap((row) => (
    row.lastUnreadSeq === null
      ? []
      : [{ ...row, lastUnreadSeq: Number(row.lastUnreadSeq), unreadCount: 0, ordinaryUnread: false }]
  ));
}

export function buildProbePassiveHomeUnreadChannelsQuery(
  db: Database,
  userId: string,
  ids: string[],
  opts?: { unarchivedOnly?: boolean },
) {
  const passiveHomeIds = jsonTextSet(db, ids).as("passive_unread_home_ids");
  return db
    .select({
      channelId: communityChannel.id,
      lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`.as("last_message_at"),
      lastUnreadSeq: passiveHomeLatestUnreadSeqSql(userId).as("last_unread_seq"),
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
}

type RawPassiveHomeUnreadRow = Awaited<ReturnType<typeof buildProbePassiveHomeUnreadChannelsQuery>>[number];

export function mapPassiveHomeUnreadRows(rows: readonly RawPassiveHomeUnreadRow[]) {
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

export async function runBatchedActiveAndPassiveQueries<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
  TRawPassive,
>(
  db: Database,
  buckets: { allIds: string[]; mentionsIds: string[]; passiveIds: string[] },
  buildActive: (ids: string[], mentionsOnly: boolean) => BatchItem<"sqlite">,
  buildPassive: (ids: string[]) => BatchItem<"sqlite">,
  mapPassive: (rows: readonly TRawPassive[]) => T[],
): Promise<Array<T & { ordinaryUnread: boolean }>> {
  const { allIds, mentionsIds, passiveIds } = buckets;
  if (allIds.length === 0 && mentionsIds.length === 0 && passiveIds.length === 0) return [];
  const statements: BatchItem<"sqlite">[] = [];
  let allIdx = -1;
  let mentionsIdx = -1;
  let passiveIdx = -1;
  if (allIds.length > 0) {
    allIdx = statements.length;
    statements.push(buildActive(allIds, false));
  }
  if (mentionsIds.length > 0) {
    mentionsIdx = statements.length;
    statements.push(buildActive(mentionsIds, true));
  }
  if (passiveIds.length > 0) {
    passiveIdx = statements.length;
    statements.push(buildPassive(passiveIds));
  }
  const results = await runBatchDynamic(db, statements);
  const allRows = allIdx >= 0 ? (results[allIdx] as T[]) : [];
  const rawMentionRows = mentionsIdx >= 0 ? (results[mentionsIdx] as T[]) : [];
  const passiveRows = passiveIdx >= 0 ? mapPassive(results[passiveIdx] as TRawPassive[]) : [];
  const mentionRows = rawMentionRows.length > 0
    ? ((await runBatchDynamic(db, [buildActive(rawMentionRows.map((row) => row.channelId), false)]))[0] as T[])
    : [];
  return mergeActiveAndPassiveUnreadRows([...allRows, ...mentionRows], passiveRows);
}

export type UnreadChannelTailRow = {
  channelId: string;
  lastUnreadSeq: number;
  unreadCount: number;
};

/**
 * Fetches actual unread tail (`lastUnreadSeq`, `unreadCount`) for a small set
 * of non-participating thread scopes surfaced solely via `mentionScopeRows`,
 * so follow-up messages after the `@mention` are not clipped at `lastAttentionSeq`.
 */
export async function listUnreadChannelTailsByIds(
  db: Database,
  userId: string,
  channelIds: readonly string[],
): Promise<UnreadChannelTailRow[]> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const fromQuery = db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number).as("last_unread_seq"),
      unreadCount: sql<number>`COUNT(*)`.mapWith(Number).as("unread_count"),
    })
    .from(communityChannel);
  if (typeof (fromQuery as { leftJoin?: unknown }).leftJoin !== "function") return [];
  return fromQuery
    .leftJoin(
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
    .crossJoin(communityMessage)
    .where(
      and(
        inArray(communityChannel.id, jsonTextSet(db, uniqueIds)),
        isNull(communityMessage.deletedAt),
        sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
        ne(communityMessage.authorId, userId),
        or(
          and(
            or(isNotNull(communityReadState.id), isNull(communityChannel.serverId)),
            eq(communityMessage.channelId, communityChannel.id),
            gt(
              communityMessage.seq,
              sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`,
            ),
          ),
          and(
            isNull(communityReadState.id),
            isNotNull(communityServerMember.id),
            eq(communityMessage.channelId, communityChannel.id),
            gt(communityMessage.createdAt, communityServerMember.joinedAt),
          ),
        ),
      ),
    )
    .groupBy(communityChannel.id);
}

export async function runPartitionedUnreadQuery<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
  TRawPassive,
>(
  db: Database,
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive: boolean,
  buildActive: (ids: string[], mentionsOnly: boolean) => BatchItem<"sqlite">,
  buildPassive: (ids: string[]) => BatchItem<"sqlite">,
  mapPassive: (rows: readonly TRawPassive[]) => T[],
): Promise<Array<T & { ordinaryUnread: boolean }>> {
  const buckets = partitionHomeChannelsByLevel(channelIds, settings, includePassive);
  return runBatchedActiveAndPassiveQueries(db, buckets, buildActive, buildPassive, mapPassive);
}

export type ParticipatingCandidateThread = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId?: string | null;
  archived: number | null;
};

export function buildFilterChannelIdsWithPotentialUnreadQuery(
  db: Database,
  userId: string,
  uniqueIds: readonly string[],
) {
  const candidateIds = jsonTextSet(db, uniqueIds).as("unread_candidate_ids");
  return db
    .select({ channelId: candidateIds.value })
    .from(candidateIds)
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.userId, userId),
        eq(communityReadState.channelId, candidateIds.value),
      ),
    )
    .leftJoin(
      communityMessageSeq,
      eq(communityMessageSeq.channelId, candidateIds.value),
    )
    .where(
      or(
        isNull(communityReadState.lastReadSeq),
        isNull(communityMessageSeq.nextSeq),
        gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
      ),
    );
}

export function buildParticipatingUnreadCandidateThreadsQuery(
  db: Database,
  userId: string,
  uniqueParentIds: readonly string[],
  opts?: { unarchivedOnly?: boolean },
) {
  return db
    .select({
      id: communityChannel.id,
      name: communityChannel.name,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      parentMessageId: communityChannel.parentMessageId,
      archived: communityChannel.archived,
    })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        sql`${communityChannelMember.relation} = 'notify'`,
        sql`${communityChannelMember.hasUnread} = 1`,
        eq(communityChannel.id, communityChannelMember.channelId),
        inArray(communityChannel.parentChannelId, jsonTextSet(db, uniqueParentIds)),
        ...(opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : []),
      ),
    );
}

export async function batchUnreadCandidatesAndThreads(
  db: Database,
  userId: string,
  candidateIds: readonly string[],
  visibleParentIds: readonly string[],
  opts?: { unarchivedOnly?: boolean },
): Promise<[string[], ParticipatingCandidateThread[]]> {
  const uCand = [...new Set(candidateIds)];
  const uPar = [...new Set(visibleParentIds)];
  if (uCand.length > 0 && uPar.length > 0) {
    const [cRows, tRows] = await runBatch(db, [
      buildFilterChannelIdsWithPotentialUnreadQuery(db, userId, uCand),
      buildParticipatingUnreadCandidateThreadsQuery(db, userId, uPar, opts),
    ]);
    return [cRows.map((r) => r.channelId), tRows];
  }
  return [
    uCand.length > 0 ? (await buildFilterChannelIdsWithPotentialUnreadQuery(db, userId, uCand)).map((r) => r.channelId) : [],
    uPar.length > 0 ? await buildParticipatingUnreadCandidateThreadsQuery(db, userId, uPar, opts) : [],
  ];
}
