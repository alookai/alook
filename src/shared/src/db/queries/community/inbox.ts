import { aliasedTable, and, desc, eq, exists, gt, isNotNull, isNull, inArray, ne, notExists, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { chunk } from "../chunk";
import { jsonTextSet } from "../json-set";
import {
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityMessageSeq,
  communityQuestionTodo,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import type { VisibleTopLevelChannel } from "./channel";
import { listParticipatingThreadIds } from "./thread";

import { DECISION_CARD_MESSAGE_TYPE } from "../../../community/decision-card";
import type { NotificationLevelValue } from "../../../constants/community";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import {
  archivedForumOpenerJoinCondition,
  archivedForumOpenerTag,
  batchUnreadCandidatesAndThreads,
  buildFilterChannelIdsWithPotentialUnreadQuery,
  buildHomeUnreadGroupQuery,
  buildParticipatingUnreadCandidateThreadsQuery,
  buildProbePassiveHomeUnreadChannelsQuery,
  buildProbePassiveServerUnreadChannelsQuery,
  buildProbePassiveUnreadDmsQuery,
  homeUnreadMentionConditions,
  homeUnreadMessageConditions,
  mapPassiveHomeUnreadRows,
  mapPassiveServerUnreadRows,
  mapPassiveUnreadDmRows,
  runBatchedActiveAndPassiveQueries,
  runPartitionedUnreadQuery,
  serverMentionUnreadConditions,
  unreadAggregateColumns,
  type ParticipatingCandidateThread,
} from "./inbox-unread-helpers";
export { batchUnreadCandidatesAndThreads, type ParticipatingCandidateThread };
import {
  hasAttentionSql,
  hasUnreadAttentionSql,
  loadUserNotificationSettingLookup,
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";
import { dmPeerReadableSql } from "./dm";
import { listGroupDmChannelIdsForUser } from "./group-dm";
import {
  accountReadStateRevisionBuilder,
  advanceReadStateRevisionWhenBuilder,
} from "./read-state";

const ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE = 80;
export const DEFAULT_UNREAD_FORUM_OPENERS_LIMIT = 100;

export interface UnreadChannelRow {
  channelId: string;
  channelName: string;
  serverId: string;
  serverName: string;

  type: string | null;
  lastMessageAt: string;

  parentChannelId: string | null;
}

export interface EligibleUnreadChannelRow extends UnreadChannelRow {
  mentionCount: number;
  unreadCount: number;
  /** Highest unread message sequence represented by this row. */
  lastUnreadSeq: number;
  /** Highest unread attention-bearing message sequence, when present. */
  lastAttentionSeq: number | null;
  ordinaryUnread?: boolean;
}

export interface UnreadForumOpenerRow {
  forumChannelId: string;
  openerMessageId: string;
  childChannelId: string;
  title: string;
  createdAt: string;

  openerSeq: number;
}

export interface ThreadOpenerRow {
  parentChannelId: string;
  parentType: string | null;
  openerMessageId: string;
  childChannelId: string;
  title: string;
  createdAt: string;
  openerSeq: number;
  openerUnread: boolean;
}

export async function filterChannelIdsWithPotentialUnread(
  db: Database,
  userId: string,
  channelIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const rows = await buildFilterChannelIdsWithPotentialUnreadQuery(db, userId, uniqueIds);
  return rows.map((r) => r.channelId);
}

export async function listParticipatingUnreadCandidateThreads(
  db: Database,
  userId: string,
  visibleParentIds: readonly string[],
  opts?: { unarchivedOnly?: boolean },
): Promise<ParticipatingCandidateThread[]> {
  const uniqueParentIds = [...new Set(visibleParentIds)];
  if (uniqueParentIds.length === 0) return [];
  return buildParticipatingUnreadCandidateThreadsQuery(db, userId, uniqueParentIds, opts);
}

/**
 * Web Inbox channel summary over the same attention-eligible unread set used
 * by bot pull/snapshot and wake delivery. Policy filtering happens before the
 * aggregate, so its timestamp and mention count describe the eligible subset
 * rather than raw channel backlog.
 */
export async function listEligibleUnreadChannels(
  db: Database,
  userId: string,
  visibleChannelIds: string[],
  opts?: {
    settings?: NotificationSettingLookup;
    visibleTopLevelChannels?: readonly VisibleTopLevelChannel[];
    includePassive?: boolean;
  }
): Promise<EligibleUnreadChannelRow[]> {
  const includePassive = opts?.includePassive === true;
  const allLevelIds: string[] = [];
  const mentionsLevelIds: string[] = [];
  const passiveLevelIds: string[] = [];
  const pushLevel = (id: string, level: NotificationLevelValue) => {
    if (level === "all") allLevelIds.push(id);
    else if (level === "mentions") {
      mentionsLevelIds.push(id);
      if (includePassive) passiveLevelIds.push(id);
    } else if (includePassive && level === "nothing") {
      passiveLevelIds.push(id);
    }
  };

  if (opts?.visibleTopLevelChannels) {
    const topLevel = opts.visibleTopLevelChannels;
    if (topLevel.length === 0) return [];
    const settings = opts.settings ?? await loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true });
    const topLevelLevelById = new Map<string, NotificationLevelValue>();
    const topLevelParentIds: string[] = [];
    for (const ch of topLevel) {
      topLevelParentIds.push(ch.id);
      if (ch.archived !== 0 || reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (includePassive || level === "all" || level === "mentions") {
        topLevelLevelById.set(ch.id, level);
      }
    }
    const [candidateTopLevelIds, candidateThreads] = await batchUnreadCandidatesAndThreads(
      db, userId, [...topLevelLevelById.keys()], topLevelParentIds, { unarchivedOnly: true },
    );
    for (const id of candidateTopLevelIds) {
      const level = topLevelLevelById.get(id);
      if (level) pushLevel(id, level);
    }
    for (const ch of candidateThreads) {
      if (!reachIsParticipantSet(ch.type)) continue;
      pushLevel(ch.id, resolveEffectiveNotificationLevel(settings, ch));
    }
  } else {
    const uniqueVisibleIds = [...new Set(visibleChannelIds)];
    if (uniqueVisibleIds.length === 0) return [];

    const [channelMeta, settings] = await Promise.all([
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          archived: communityChannel.archived,
        })
        .from(communityChannel)
        .where(
          and(
            inArray(communityChannel.id, jsonTextSet(db, uniqueVisibleIds)),
            eq(communityChannel.archived, 0),
          ),
        ),
      opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
    ]);
    if (channelMeta.length === 0) return [];

    const notifyScopedIds = channelMeta
      .filter((ch) => reachIsParticipantSet(ch.type))
      .map((ch) => ch.id);
    const participatingIds = notifyScopedIds.length > 0
      ? new Set(await listParticipatingThreadIds(db, notifyScopedIds, userId))
      : new Set<string>();

    for (const ch of channelMeta) {
      if (reachIsParticipantSet(ch.type) && !participatingIds.has(ch.id)) continue;
      pushLevel(ch.id, resolveEffectiveNotificationLevel(settings, ch));
    }
  }
  if (allLevelIds.length === 0 && mentionsLevelIds.length === 0 && passiveLevelIds.length === 0) return [];

  const runAggregation = (ids: string[], mentionsOnly: boolean) => {
    const base = db
      .select({
        channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
        channelName: sql<string>`${communityChannel.name}`.as("channel_name"),
        serverId: communityChannel.serverId,
        serverName: sql<string>`${communityServer.name}`.as("server_name"),
        type: communityChannel.type,
        parentChannelId: communityChannel.parentChannelId,
        ...unreadAggregateColumns(mentionsOnly),
        mentionCount: (mentionsOnly
          ? sql<number>`COUNT(DISTINCT CASE WHEN ${communityMention.read} = 0 THEN ${communityMessage.id} END)`
          : sql<number>`SUM(CASE WHEN ${hasUnreadAttentionSql(userId, communityMessage.id)} THEN 1 ELSE 0 END)`).as("mention_count"),
        lastAttentionSeq: (mentionsOnly
          ? sql<number | null>`MAX(CASE WHEN ${communityMention.read} = 0 THEN ${communityMessage.seq} ELSE NULL END)`
          : sql<number | null>`MAX(CASE WHEN ${hasUnreadAttentionSql(userId, communityMessage.id)} THEN ${communityMessage.seq} ELSE NULL END)`).as("last_attention_seq"),
      })
      .from(communityChannel)
      .innerJoin(communityServer, eq(communityServer.id, communityChannel.serverId))
      .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
      .leftJoin(communityReadState, and(eq(communityReadState.channelId, communityChannel.id), eq(communityReadState.userId, userId)));
    if (mentionsOnly) {
      return base
        .crossJoin(communityMention)
        .crossJoin(communityMessage)
        .leftJoin(archivedForumOpenerTag, archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id))
        .where(and(eq(communityChannel.archived, 0), ...serverMentionUnreadConditions(db, userId, ids)))
        .groupBy(communityChannel.id);
    }
    return base
      .crossJoin(communityMessage)
      .leftJoin(archivedForumOpenerTag, archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id))
      .where(and(
        inArray(communityChannel.id, jsonTextSet(db, ids)),
        eq(communityChannel.archived, 0),
        isNull(communityMessage.deletedAt),
        sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
        isNull(archivedForumOpenerTag.messageId),
        ne(communityMessage.authorId, userId),
        or(
          and(isNotNull(communityReadState.id), eq(communityMessage.channelId, communityChannel.id), gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`)),
          and(isNull(communityReadState.id), eq(communityMessage.channelId, communityChannel.id), gt(communityMessage.createdAt, communityServerMember.joinedAt)),
        ),
      ))
      .groupBy(communityChannel.id);
  };

  return runBatchedActiveAndPassiveQueries<EligibleUnreadChannelRow, Awaited<ReturnType<typeof buildProbePassiveServerUnreadChannelsQuery>>[number]>(
    db,
    { allIds: allLevelIds, mentionsIds: mentionsLevelIds, passiveIds: passiveLevelIds },
    runAggregation,
    (ids) => buildProbePassiveServerUnreadChannelsQuery(db, userId, ids),
    mapPassiveServerUnreadRows,
  );
}

export async function listUnreadForumOpeners(
  db: Database,
  userId: string,
  forumParentIds: string[],
  opts?: { limit?: number; settings?: NotificationSettingLookup; prefetchedForumChannels?: ReadonlyArray<{ id: string; serverId: string | null; parentChannelId: string | null; type: string | null; archived: number }> }
): Promise<UnreadForumOpenerRow[]> {
  const uniqueParentIds = [...new Set(forumParentIds)];
  if (uniqueParentIds.length === 0) return [];
  const limit = Math.max(1, opts?.limit ?? DEFAULT_UNREAD_FORUM_OPENERS_LIMIT);
  const parentIdSet = new Set(uniqueParentIds);
  const prefetched = opts?.prefetchedForumChannels?.filter((ch) => parentIdSet.has(ch.id));
  const hasPrefetched = Boolean(prefetched && prefetched.length === uniqueParentIds.length);
  const [forumMeta, settings] = hasPrefetched && opts?.settings
    ? [prefetched!, opts.settings]
    : await Promise.all([
        hasPrefetched ? Promise.resolve(prefetched!) : db.select({ id: communityChannel.id, serverId: communityChannel.serverId, parentChannelId: communityChannel.parentChannelId, type: communityChannel.type, archived: communityChannel.archived }).from(communityChannel).where(inArray(communityChannel.id, jsonTextSet(db, uniqueParentIds))),
        opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
      ]);
  if (forumMeta.length === 0) return [];

  const allForumIds: string[] = [];
  const mentionsForumIds: string[] = [];
  for (const forum of forumMeta) {
    if (forum.parentChannelId !== null || forum.type !== "forum" || forum.archived !== 0) continue;
    const level = resolveEffectiveNotificationLevel(settings, forum);
    if (level === "all") allForumIds.push(forum.id);
    else if (level === "mentions") mentionsForumIds.push(forum.id);
  }
  if (allForumIds.length === 0 && mentionsForumIds.length === 0) return [];

  const runForumQuery = (ids: string[], mentionsOnly: boolean) => {
    const forumIds = jsonTextSet(db, ids).as("forum_inbox_ids");
    const childChannel = aliasedTable(communityChannel, "forum_inbox_child");
    const base = db
      .select({
        forumChannelId: communityMessage.channelId,
        openerMessageId: sql<string>`${communityMessage.id}`.as("opener_message_id"),
        openerContent: communityMessage.content,
        openerSeq: communityMessage.seq,
        childChannelId: sql<string>`${childChannel.id}`.as("child_channel_id"),
        childName: childChannel.name,
        createdAt: communityMessage.createdAt,
      })
      .from(forumIds)
      .crossJoin(communityChannel)
      .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
      .leftJoin(communityReadState, and(eq(communityReadState.channelId, communityChannel.id), eq(communityReadState.userId, userId)));
    const forumChannelConds = [
      isNull(communityChannel.parentChannelId),
      eq(communityChannel.type, "forum"),
      eq(communityChannel.archived, 0),
      eq(childChannel.parentChannelId, communityChannel.id),
      eq(childChannel.parentMessageId, communityMessage.id),
      eq(childChannel.archived, 0),
    ];
    if (mentionsOnly) {
      return base
        .crossJoin(communityMention)
        .crossJoin(communityMessage)
        .crossJoin(childChannel)
        .leftJoin(archivedForumOpenerTag, archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id))
        .where(and(...forumChannelConds, ...serverMentionUnreadConditions(db, userId, ids, { excludeSelf: false, channelIdRef: forumIds.value })))
        .groupBy(communityMessage.id)
        .orderBy(desc(communityMessage.createdAt), desc(communityMessage.seq), desc(communityMessage.id))
        .limit(limit);
    }
    return base
      .crossJoin(communityMessage)
      .crossJoin(childChannel)
      .leftJoin(archivedForumOpenerTag, archivedForumOpenerJoinCondition(communityChannel.type, communityMessage.id))
      .where(and(
        eq(communityChannel.id, forumIds.value),
        ...forumChannelConds,
        isNull(communityMessage.deletedAt),
        sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
        isNull(archivedForumOpenerTag.messageId),
        or(
          and(isNotNull(communityReadState.id), eq(communityMessage.channelId, communityChannel.id), gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`)),
          and(isNull(communityReadState.id), eq(communityMessage.channelId, communityChannel.id), gt(communityMessage.createdAt, communityServerMember.joinedAt)),
        ),
      ))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.seq), desc(communityMessage.id))
      .limit(limit);
  };

  const forumQueries = [
    ...(allForumIds.length > 0 ? [runForumQuery(allForumIds, false)] : []),
    ...(mentionsForumIds.length > 0 ? [runForumQuery(mentionsForumIds, true)] : []),
  ];
  const rows = ((await runBatchDynamic(db, forumQueries)) as Array<Awaited<ReturnType<typeof runForumQuery>>>).flat();

  rows.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.openerSeq - a.openerSeq ||
      b.openerMessageId.localeCompare(a.openerMessageId)
  );

  return rows.slice(0, limit).map((row) => ({
    forumChannelId: row.forumChannelId,
    openerMessageId: row.openerMessageId,
    childChannelId: row.childChannelId,
    title:
      row.openerContent.trim().length > 0
        ? row.openerContent
        : row.childName?.trim() || "Thread",
    createdAt: row.createdAt,
    openerSeq: row.openerSeq,
  }));
}

export async function listThreadOpenersByChildIds(
  db: Database,
  userId: string,
  childIds: string[],
  opts?: { settings?: NotificationSettingLookup }
): Promise<ThreadOpenerRow[]> {
  if (childIds.length === 0) return [];

  const childChannel = aliasedTable(communityChannel, "thread_inbox_child_lookup");
  const parentChannel = aliasedTable(communityChannel, "thread_inbox_parent_lookup");
  const [rows, settings] = await Promise.all([
    db
      .select({
        parentChannelId: parentChannel.id,
        parentServerId: parentChannel.serverId,
        parentParentChannelId: parentChannel.parentChannelId,
        parentType: parentChannel.type,
        openerMessageId: communityMessage.id,
        openerContent: communityMessage.content,
        openerSeq: communityMessage.seq,
        childChannelId: childChannel.id,
        childName: childChannel.name,
        createdAt: communityMessage.createdAt,
        rawUnread: sql<number>`(
          (${communityReadState.id} IS NOT NULL AND ${communityMessage.seq} > COALESCE(${communityReadState.lastReadSeq}, 0))
          OR
          (${communityReadState.id} IS NULL AND (
            (${parentChannel.serverId} IS NOT NULL AND ${communityServerMember.id} IS NOT NULL AND ${communityMessage.createdAt} > ${communityServerMember.joinedAt})
            OR
            (${parentChannel.serverId} IS NULL AND ${communityMessage.seq} > 0)
          ))
        )`,
        hasAttention: hasAttentionSql(userId, communityMessage.id),
      })
      .from(childChannel)
      .innerJoin(
        parentChannel,
        eq(parentChannel.id, childChannel.parentChannelId)
      )
      .innerJoin(
        communityMessage,
        and(
          eq(communityMessage.id, childChannel.parentMessageId),
          eq(communityMessage.channelId, parentChannel.id)
        )
      )
      .leftJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, parentChannel.serverId),
          eq(communityServerMember.userId, userId)
        )
      )
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.channelId, parentChannel.id),
          eq(communityReadState.userId, userId)
        )
      )
      .where(
        and(
          inArray(childChannel.id, jsonTextSet(db, childIds)),
          eq(childChannel.type, "thread"),
          eq(childChannel.archived, 0),
          eq(parentChannel.archived, 0),
          isNull(parentChannel.parentChannelId),
          or(
            and(isNotNull(parentChannel.serverId), isNotNull(communityServerMember.id)),
            and(isNull(parentChannel.serverId), sql`${parentChannel.type} = 'group_dm'`),
          ),
        )
      ),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId, { includeServerDefaults: true }),
  ]);

  rows.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.openerSeq - a.openerSeq ||
      b.openerMessageId.localeCompare(a.openerMessageId)
  );

  return rows.map((row) => {
    const level = resolveEffectiveNotificationLevel(settings, {
      id: row.parentChannelId,
      serverId: row.parentServerId,
      parentChannelId: row.parentParentChannelId,
    });
    const policyOk = level === "all" || (level === "mentions" && Boolean(row.hasAttention));
    return {
      parentChannelId: row.parentChannelId,
      parentType: row.parentType,
      openerMessageId: row.openerMessageId,
      childChannelId: row.childChannelId,
      title:
        row.openerContent.trim().length > 0
          ? row.openerContent
          : row.childName?.trim() || "Thread",
      createdAt: row.createdAt,
      openerSeq: row.openerSeq,
      openerUnread: Boolean(row.rawUnread) && policyOk,
    };
  });
}

export interface UnreadDmRow {
  channelId: string;
  otherUserId: string;
  otherUserName: string;
  otherUserDiscriminator: string;
  otherUserImage: string | null;
  otherUserAvatarVersion: number;
  lastMessageAt: string;
}

export interface EligibleUnreadDmRow extends UnreadDmRow {
  lastUnreadSeq: number;
  unreadCount: number;
  ordinaryUnread?: boolean;
}

export async function listReadableDmChannelIds(
  db: Database,
  userId: string
): Promise<string[]> {
  const selfRows = await db
    .select({ channelId: communityChannelMember.channelId })
    .from(communityChannelMember)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.type, "dm"),
        dmPeerReadableSql(db, userId, communityChannel.id)
      )
    );
  return selfRows.map((row) => row.channelId);
}

/**
 * Combined single-query fetch for readable 1:1 DM channels (with live, unblocked
 * peer) and accessible temporary group chats (`group_dm`), saving one D1 read on
 * `GET /users/me/attention`.
 */
export async function listReadableDmAndGroupDmChannelIds(
  db: Database,
  userId: string,
): Promise<{ dmChannelIds: string[]; groupDmChannelIds: string[] }> {
  const rows = await db
    .select({
      channelId: communityChannelMember.channelId,
      type: communityChannel.type,
    })
    .from(communityChannelMember)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        or(
          and(
            eq(communityChannel.type, "dm"),
            dmPeerReadableSql(db, userId, communityChannel.id),
          ),
          eq(communityChannel.type, "group_dm"),
        ),
      ),
    );
  const dmSet = new Set<string>();
  const groupDmSet = new Set<string>();
  for (const row of rows) {
    if (row.type === "dm") dmSet.add(row.channelId);
    else if (row.type === "group_dm") groupDmSet.add(row.channelId);
  }
  return { dmChannelIds: [...dmSet], groupDmChannelIds: [...groupDmSet] };
}

export async function listReadableDmSummariesByChannelIds(
  db: Database,
  userId: string,
  channelIds: string[],
): Promise<UnreadDmRow[]> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const rows = (
    await Promise.all(
      chunk(uniqueIds, ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE).map((ids) =>
        db
          .select({
            channelId: communityChannel.id,
            otherUserId: user.id,
            otherUserName: user.name,
            otherUserDiscriminator: user.discriminator,
            otherUserImage: user.image,
            otherUserAvatarVersion: user.avatarVersion,
            lastMessageAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`,
          })
          .from(communityChannel)
          .innerJoin(
            communityChannelMember,
            and(
              eq(communityChannelMember.channelId, communityChannel.id),
              eq(communityChannelMember.relation, "access"),
              ne(communityChannelMember.userId, userId),
            ),
          )
          .innerJoin(user, eq(user.id, communityChannelMember.userId))
          .where(
            and(
              inArray(communityChannel.id, ids),
              eq(communityChannel.type, "dm"),
              isNull(user.deletedAt),
            ),
          ),
      ),
    )
  ).flat();

  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.channelId)) return false;
    seen.add(row.channelId);
    return true;
  });
}

export async function listEligibleUnreadDms(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; dmChannelIds?: string[]; includePassive?: boolean }
): Promise<EligibleUnreadDmRow[]> {
  const [dmChannelIds, settings] = await Promise.all([
    opts?.dmChannelIds ? Promise.resolve(opts.dmChannelIds) : listReadableDmChannelIds(db, userId),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
  ]);
  if (dmChannelIds.length === 0) return [];

  const rows = await runPartitionedUnreadQuery<EligibleUnreadDmRow, Awaited<ReturnType<typeof buildProbePassiveUnreadDmsQuery>>[number]>(
    db, dmChannelIds, settings, opts?.includePassive === true,
    (ids, mentionsOnly) => {
      const base = db
        .select({
          channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
          otherUserId: sql<string>`${user.id}`.as("other_user_id"),
          otherUserName: user.name,
          otherUserDiscriminator: user.discriminator,
          otherUserImage: user.image,
          otherUserAvatarVersion: user.avatarVersion,
          ...unreadAggregateColumns(mentionsOnly),
        })
        .from(communityChannel)
        .innerJoin(communityChannelMember, and(eq(communityChannelMember.channelId, communityChannel.id), eq(communityChannelMember.relation, "access"), ne(communityChannelMember.userId, userId)))
        .innerJoin(user, eq(user.id, communityChannelMember.userId))
        .leftJoin(communityReadState, and(eq(communityReadState.channelId, communityChannel.id), eq(communityReadState.userId, userId)))
        .leftJoin(communityMessageSeq, eq(communityMessageSeq.channelId, communityChannel.id));
      const gate = [isNull(user.deletedAt), or(isNull(communityMessageSeq.nextSeq), gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`))];
      return (mentionsOnly
        ? base.crossJoin(communityMention).crossJoin(communityMessage).where(and(...gate, ...homeUnreadMentionConditions(db, userId, ids)))
        : base.crossJoin(communityMessage).where(and(...gate, ...homeUnreadMessageConditions(db, userId, ids)))
      ).groupBy(communityChannel.id, user.id);
    },
    (ids) => buildProbePassiveUnreadDmsQuery(db, userId, ids),
    mapPassiveUnreadDmRows,
  );

  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.channelId)) return false;
    seen.add(row.channelId);
    return true;
  });
}

export interface EligibleUnreadGroupDmRow {
  channelId: string;
  lastMessageAt: string;
  lastUnreadSeq: number;
  unreadCount: number;
  ordinaryUnread?: boolean;
}

export interface EligibleUnreadGroupDmThreadRow {
  channelId: string;
  parentChannelId: string;
  lastMessageAt: string;
  lastUnreadSeq: number;
  unreadCount: number;
  ordinaryUnread?: boolean;
}

export async function listEligibleUnreadGroupDms(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; groupDmChannelIds?: string[]; includePassive?: boolean },
): Promise<EligibleUnreadGroupDmRow[]> {
  const [groupIds, settings] = await Promise.all([
    opts?.groupDmChannelIds
      ? Promise.resolve(opts.groupDmChannelIds)
      : listGroupDmChannelIdsForUser(db, userId),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
  ]);
  if (groupIds.length === 0) return [];

  return runPartitionedUnreadQuery<EligibleUnreadGroupDmRow, Awaited<ReturnType<typeof buildProbePassiveHomeUnreadChannelsQuery>>[number]>(
    db, groupIds, settings, opts?.includePassive === true,
    (ids, mentionsOnly) => buildHomeUnreadGroupQuery(db, userId, ids, mentionsOnly),
    (ids) => buildProbePassiveHomeUnreadChannelsQuery(db, userId, ids),
    mapPassiveHomeUnreadRows,
  );
}

export async function listEligibleUnreadGroupDmThreads(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; groupDmChannelIds?: string[]; includePassive?: boolean },
): Promise<EligibleUnreadGroupDmThreadRow[]> {
  const includePassive = opts?.includePassive === true;
  const [groupIds, settings] = await Promise.all([
    opts?.groupDmChannelIds
      ? Promise.resolve(opts.groupDmChannelIds)
      : listGroupDmChannelIdsForUser(db, userId),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
  ]);
  if (groupIds.length === 0) return [];

  const candidates = await listParticipatingUnreadCandidateThreads(db, userId, groupIds, {
    unarchivedOnly: true,
  });
  if (candidates.length === 0) return [];

  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const passiveIds: string[] = [];
  const parentByThreadId = new Map<string, string>();
  for (const ch of candidates) {
    if (ch.serverId !== null || ch.type !== "thread" || !ch.parentChannelId) continue;
    const level = resolveEffectiveNotificationLevel(settings, {
      id: ch.id,
      serverId: null,
      parentChannelId: ch.parentChannelId,
    });
    if (level === "nothing" && !includePassive) continue;
    parentByThreadId.set(ch.id, ch.parentChannelId);
    if (level === "all") allIds.push(ch.id);
    else if (level === "mentions") {
      mentionsIds.push(ch.id);
      if (includePassive) passiveIds.push(ch.id);
    } else if (level === "nothing") {
      passiveIds.push(ch.id);
    }
  }
  if (allIds.length === 0 && mentionsIds.length === 0 && passiveIds.length === 0) return [];

  const runBatchQuery = (ids: string[], mentionsOnly: boolean) =>
    buildHomeUnreadGroupQuery(db, userId, ids, mentionsOnly, { unarchivedOnly: true });

  const merged = await runBatchedActiveAndPassiveQueries<EligibleUnreadGroupDmRow, Awaited<ReturnType<typeof buildProbePassiveHomeUnreadChannelsQuery>>[number]>(
    db,
    { allIds, mentionsIds, passiveIds },
    runBatchQuery,
    (ids) => buildProbePassiveHomeUnreadChannelsQuery(db, userId, ids, { unarchivedOnly: true }),
    mapPassiveHomeUnreadRows,
  );
  return merged.flatMap((row) => {
    const parentChannelId = parentByThreadId.get(row.channelId);
    return parentChannelId ? [{ ...row, parentChannelId }] : [];
  });
}

export interface PendingQuestionRow {
  id: string;
  channelId: string;
  parentChannelId?: string | null;
  seq: number;
  content: string;
  embeds: string | null;
  createdAt: string;
  authorId: string;
  authorName: string;
  authorDiscriminator: string;
  authorImage: string | null;
  authorAvatarVersion: number;
  mentionType?: string | null;
  replyToId?: string | null;
  clientNonce?: string | null;
  friendshipId?: string | null;
  authorOwnerUserId?: string | null;
}

/**
 * Pending unanswered, undismissed `question` (Decision Card) todos assigned to
 * the viewer inside their authorized server channels/threads and readable DMs.
 * Reading a channel does NOT clear a pending question: it remains pending
 * until the viewer replies (`idx_community_message_channel_reply_author`) or
 * explicitly dismisses it (`community_question_todo.dismissed_at`).
 *
 * Driven from `idx_community_question_todo_user_active` so D1 only touches the
 * viewer's own non-dismissed assignments in newest-first order and stops at
 * `opts.limit`, never pulling other users' question cards into Worker memory.
 */
export function listPendingQuestionMessages(
  db: Database, userId: string, serverChannelIds: string[], dmChannelIds: string[],
  opts: { limit?: number; anchorScoped: true; asBatchItem: true },
): BatchItem<"sqlite"> | null;
export function listPendingQuestionMessages(
  db: Database, userId: string, serverChannelIds: string[], dmChannelIds: string[],
  opts?: { limit?: number; anchorScoped?: boolean },
): Promise<PendingQuestionRow[]>;
export function listPendingQuestionMessages(
  db: Database, userId: string, serverChannelIds: string[], dmChannelIds: string[],
  opts?: { limit?: number; anchorScoped?: boolean; asBatchItem?: boolean },
): Promise<PendingQuestionRow[]> | BatchItem<"sqlite"> | null {
  const allChannelIds = [...new Set([...serverChannelIds, ...dmChannelIds])];
  if (allChannelIds.length === 0) return opts?.asBatchItem ? null : Promise.resolve([]);
  const perChunkLimit = opts?.limit !== undefined ? Math.max(1, opts.limit) : undefined;
  const replyMessage = aliasedTable(communityMessage, "question_viewer_reply");
  const notAnsweredByViewer = notExists(
    db.select({ one: sql<number>`1` }).from(replyMessage).where(and(
      eq(replyMessage.channelId, communityQuestionTodo.channelId),
      eq(replyMessage.replyToId, communityQuestionTodo.messageId),
      eq(replyMessage.authorId, userId),
    )),
  );
  const selection = {
    id: communityMessage.id, channelId: communityMessage.channelId, parentChannelId: communityChannel.parentChannelId,
    seq: communityMessage.seq, content: communityMessage.content, embeds: communityMessage.embeds,
    createdAt: communityMessage.createdAt, authorId: communityMessage.authorId, authorName: user.name,
    authorDiscriminator: user.discriminator, authorImage: user.image, authorAvatarVersion: user.avatarVersion,
    mentionType: communityMessage.mentionType, replyToId: communityMessage.replyToId,
    clientNonce: communityMessage.clientNonce, friendshipId: communityMessage.friendshipId,
    authorOwnerUserId: user.ownerUserId,
  };
  if (opts?.anchorScoped) {
    const query = db
      .select(selection)
      .from(communityQuestionTodo)
      .innerJoin(communityMessage, eq(communityMessage.id, communityQuestionTodo.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityQuestionTodo.channelId))
      .innerJoin(user, eq(user.id, communityMessage.authorId))
      .where(
        and(
          eq(communityQuestionTodo.userId, userId),
          isNull(communityQuestionTodo.dismissedAt),
          inArray(
            sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
            jsonTextSet(db, allChannelIds),
          ),
          eq(communityMessage.type, DECISION_CARD_MESSAGE_TYPE),
          isNull(communityMessage.deletedAt),
          ne(communityMessage.authorId, userId),
          eq(communityChannel.archived, 0),
          notAnsweredByViewer,
        ),
      )
      .orderBy(desc(communityQuestionTodo.createdAt), desc(communityQuestionTodo.messageId));
    const bounded = perChunkLimit !== undefined ? query.limit(perChunkLimit) : query;
    return opts.asBatchItem ? bounded : (bounded as unknown as Promise<PendingQuestionRow[]>);
  }
  return (async () => {

  const rows = (
    await Promise.all(
      chunk(allChannelIds, ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE).map((ids) => {
        const query = db
          .select(selection)
          .from(communityQuestionTodo)
          .innerJoin(
            communityMessage,
            eq(communityMessage.id, communityQuestionTodo.messageId),
          )
          .innerJoin(
            communityChannel,
            eq(communityChannel.id, communityQuestionTodo.channelId),
          )
          .innerJoin(user, eq(user.id, communityMessage.authorId))
          .where(
            and(
              eq(communityQuestionTodo.userId, userId),
              isNull(communityQuestionTodo.dismissedAt),
              inArray(communityQuestionTodo.channelId, ids),
              eq(communityMessage.type, DECISION_CARD_MESSAGE_TYPE),
          isNull(communityMessage.deletedAt),
              ne(communityMessage.authorId, userId),
              eq(communityChannel.archived, 0),
              notAnsweredByViewer,
            ),
          )
          .orderBy(
            desc(communityQuestionTodo.createdAt),
            desc(communityQuestionTodo.messageId),
          );
        return perChunkLimit !== undefined ? query.limit(perChunkLimit) : query;
      }),
    )
  ).flat();

  const seen = new Set<string>();
  const unique = rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
  unique.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.id.localeCompare(a.id),
  );
  return perChunkLimit !== undefined ? unique.slice(0, perChunkLimit) : unique;
  })();
}

export async function dismissQuestionTodoWithRevision(
  db: Database,
  userId: string,
  messageId: string,
) {
  const hasActiveTodo = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityQuestionTodo)
      .where(
        and(
          eq(communityQuestionTodo.userId, userId),
          eq(communityQuestionTodo.messageId, messageId),
          isNull(communityQuestionTodo.dismissedAt),
        ),
      ),
  );
  const now = new Date().toISOString();
  const dismissTodo = db
    .update(communityQuestionTodo)
    .set({ dismissedAt: now })
    .where(
      and(
        eq(communityQuestionTodo.userId, userId),
        eq(communityQuestionTodo.messageId, messageId),
        isNull(communityQuestionTodo.dismissedAt),
      ),
    );
  const results = (await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, hasActiveTodo),
    dismissTodo,
    accountReadStateRevisionBuilder(db, userId),
  ] as any)) as unknown[];
  return {
    changed: (results[0] as Array<{ revision: number }>).length > 0,
    revision: (results[2] as Array<{ revision: number }>)[0]?.revision ?? 0,
  };
}

export async function listDismissedQuestionMessageIdsForUser(
  db: Database,
  userId: string,
  messageIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(messageIds.filter((id) => id.length > 0))];
  if (!userId || uniqueIds.length === 0) return new Set();
  const rows = (
    await Promise.all(
      chunk(uniqueIds, ELIGIBLE_UNREAD_CHANNEL_CHUNK_SIZE).map((ids) =>
        db
          .select({ messageId: communityQuestionTodo.messageId })
          .from(communityQuestionTodo)
          .where(
            and(
              eq(communityQuestionTodo.userId, userId),
              inArray(communityQuestionTodo.messageId, ids),
              isNotNull(communityQuestionTodo.dismissedAt),
            ),
          ),
      ),
    )
  ).flat();
  return new Set(rows.map((row) => row.messageId));
}
