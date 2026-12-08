import { aliasedTable, and, count, desc, eq, exists, gt, isNotNull, isNull, inArray, ne, notExists, or, sql } from "drizzle-orm";
import { chunk } from "../_chunk";
import { jsonTextSet } from "../_json-set";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageSeq,
  communityQuestionTodo,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../../index";
import type { VisibleTopLevelChannel } from "./channel";
import { listParticipatingThreadIds } from "./thread";

import { DECISION_CARD_MESSAGE_TYPE } from "../../../community-decision-card";
import { reachIsParticipantSet } from "../../../utils/community-roles";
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

export type ParticipatingCandidateThread = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId?: string | null;
  archived: number | null;
};

export async function filterChannelIdsWithPotentialUnread(
  db: Database,
  userId: string,
  channelIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const candidateIds = jsonTextSet(db, uniqueIds).as("unread_candidate_ids");
  const rows = await db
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
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.userId, userId),
        eq(communityReadState.channelId, communityChannelMember.channelId),
      ),
    )
    .leftJoin(
      communityMessageSeq,
      eq(communityMessageSeq.channelId, communityChannelMember.channelId),
    )
    .crossJoin(communityChannel)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        // Explicit SQL literals so Cloudflare D1 (no STAT4) matches partial
        // covering index `idx_channel_member_user_notify_unread`.
        sql`${communityChannelMember.relation} = 'notify'`,
        sql`${communityChannelMember.hasUnread} = 1`,
        or(
          isNull(communityReadState.lastReadSeq),
          isNull(communityMessageSeq.nextSeq),
          gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ),
        eq(communityChannel.id, communityChannelMember.channelId),
        inArray(communityChannel.parentChannelId, jsonTextSet(db, uniqueParentIds)),
        ...(opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : []),
      ),
    );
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
  }
): Promise<EligibleUnreadChannelRow[]> {
  const allLevelIds: string[] = [];
  const mentionsLevelIds: string[] = [];

  if (opts?.visibleTopLevelChannels) {
    const topLevel = opts.visibleTopLevelChannels;
    if (topLevel.length === 0) return [];
    const settings = opts.settings ?? await loadUserNotificationSettingLookup(db, userId);
    const topLevelLevelById = new Map<string, "all" | "mentions">();
    const topLevelParentIds: string[] = [];
    for (const ch of topLevel) {
      topLevelParentIds.push(ch.id);
      if (ch.archived !== 0 || reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (level === "all" || level === "mentions") {
        topLevelLevelById.set(ch.id, level);
      }
    }
    const [candidateTopLevelIds, candidateThreads] = await Promise.all([
      filterChannelIdsWithPotentialUnread(db, userId, [...topLevelLevelById.keys()]),
      listParticipatingUnreadCandidateThreads(db, userId, topLevelParentIds, { unarchivedOnly: true }),
    ]);
    for (const id of candidateTopLevelIds) {
      const level = topLevelLevelById.get(id);
      if (level === "all") allLevelIds.push(id);
      else if (level === "mentions") mentionsLevelIds.push(id);
    }
    for (const ch of candidateThreads) {
      if (!reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (level === "all") allLevelIds.push(ch.id);
      else if (level === "mentions") mentionsLevelIds.push(ch.id);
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
      opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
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
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (level === "all") allLevelIds.push(ch.id);
      else if (level === "mentions") mentionsLevelIds.push(ch.id);
    }
  }
  if (allLevelIds.length === 0 && mentionsLevelIds.length === 0) return [];

  const runAggregation = (ids: string[], mentionsOnly: boolean) =>
    db
      .select({
        channelId: communityChannel.id,
        channelName: communityChannel.name,
        serverId: communityChannel.serverId,
        serverName: communityServer.name,
        type: communityChannel.type,
        parentChannelId: communityChannel.parentChannelId,
        lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`,
        mentionCount: sql<number>`SUM(CASE WHEN ${hasUnreadAttentionSql(userId, communityMessage.id)} THEN 1 ELSE 0 END)`,
        lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
        unreadCount: count(),
        lastAttentionSeq: sql<number | null>`MAX(CASE WHEN ${hasUnreadAttentionSql(userId, communityMessage.id)} THEN ${communityMessage.seq} ELSE NULL END)`,
      })
      .from(communityChannel)
      .innerJoin(communityServer, eq(communityServer.id, communityChannel.serverId))
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, userId)
        )
      )
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.channelId, communityChannel.id),
          eq(communityReadState.userId, userId)
        )
      )
      .crossJoin(communityMessage)
      .where(
        and(
          inArray(communityChannel.id, jsonTextSet(db, ids)),
          eq(communityChannel.archived, 0),
          sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
          ne(communityMessage.authorId, userId),
          or(
            and(
              isNotNull(communityReadState.id),
              eq(communityMessage.channelId, communityChannel.id),
              gt(
                communityMessage.seq,
                sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`
              )
            ),
            and(
              isNull(communityReadState.id),
              eq(communityMessage.channelId, communityChannel.id),
              gt(communityMessage.createdAt, communityServerMember.joinedAt)
            )
          ),
          ...(mentionsOnly ? [hasAttentionSql(userId, communityMessage.id)] : []),
        )
      )
      .groupBy(communityChannel.id);

  const [allRows, mentionRows] = await Promise.all([
    allLevelIds.length > 0 ? runAggregation(allLevelIds, false) : Promise.resolve([]),
    mentionsLevelIds.length > 0 ? runAggregation(mentionsLevelIds, true) : Promise.resolve([]),
  ]);

  return [...allRows, ...mentionRows];
}

export async function listUnreadForumOpeners(
  db: Database,
  userId: string,
  forumParentIds: string[],
  opts?: { limit?: number; settings?: NotificationSettingLookup }
): Promise<UnreadForumOpenerRow[]> {
  const uniqueParentIds = [...new Set(forumParentIds)];
  if (uniqueParentIds.length === 0) return [];
  const limit = Math.max(1, opts?.limit ?? DEFAULT_UNREAD_FORUM_OPENERS_LIMIT);

  const [forumMeta, settings] = await Promise.all([
    db
      .select({
        id: communityChannel.id,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        type: communityChannel.type,
        archived: communityChannel.archived,
      })
      .from(communityChannel)
      .where(inArray(communityChannel.id, jsonTextSet(db, uniqueParentIds))),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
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
    return db
      .select({
        forumChannelId: communityMessage.channelId,
        openerMessageId: communityMessage.id,
        openerContent: communityMessage.content,
        openerSeq: communityMessage.seq,
        childChannelId: childChannel.id,
        childName: childChannel.name,
        createdAt: communityMessage.createdAt,
      })
      .from(forumIds)
      .crossJoin(communityChannel)
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityChannel.serverId),
          eq(communityServerMember.userId, userId)
        )
      )
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.channelId, communityChannel.id),
          eq(communityReadState.userId, userId)
        )
      )
      .crossJoin(communityMessage)
      .crossJoin(childChannel)
      .where(
        and(
          eq(communityChannel.id, forumIds.value),
          isNull(communityChannel.parentChannelId),
          eq(communityChannel.type, "forum"),
          eq(communityChannel.archived, 0),
          sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
          or(
            and(
              isNotNull(communityReadState.id),
              eq(communityMessage.channelId, communityChannel.id),
              gt(
                communityMessage.seq,
                sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`
              )
            ),
            and(
              isNull(communityReadState.id),
              eq(communityMessage.channelId, communityChannel.id),
              gt(communityMessage.createdAt, communityServerMember.joinedAt)
            )
          ),
          eq(childChannel.parentChannelId, communityChannel.id),
          eq(childChannel.parentMessageId, communityMessage.id),
          eq(childChannel.archived, 0),
          ...(mentionsOnly ? [hasAttentionSql(userId, communityMessage.id)] : []),
        )
      )
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.seq), desc(communityMessage.id))
      .limit(limit);
  };

  const [allRows, mentionRows] = await Promise.all([
    allForumIds.length > 0 ? runForumQuery(allForumIds, false) : Promise.resolve([]),
    mentionsForumIds.length > 0 ? runForumQuery(mentionsForumIds, true) : Promise.resolve([]),
  ]);
  const rows = [...allRows, ...mentionRows];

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
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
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

function partitionHomeChannelsByLevel(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
) {
  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  for (const channelId of new Set(channelIds)) {
    const level = settings.byChannelId.get(channelId) ?? "all";
    if (level === "all") allIds.push(channelId);
    else if (level === "mentions") mentionsIds.push(channelId);
  }
  return { allIds, mentionsIds };
}

function homeUnreadMessageConditions(
  db: Database,
  userId: string,
  ids: string[],
  mentionsOnly: boolean,
) {
  return [
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    eq(communityMessage.channelId, communityChannel.id),
    sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
    ne(communityMessage.authorId, userId),
    gt(
      communityMessage.seq,
      sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`,
    ),
    ...(mentionsOnly ? [hasAttentionSql(userId, communityMessage.id)] : []),
  ];
}

async function runPartitionedUnreadQuery<T>(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  run: (ids: string[], mentionsOnly: boolean) => Promise<T[]>,
): Promise<T[]> {
  const { allIds, mentionsIds } = partitionHomeChannelsByLevel(channelIds, settings);
  if (allIds.length === 0 && mentionsIds.length === 0) return [];
  const [allRows, mentionRows] = await Promise.all([
    allIds.length > 0 ? run(allIds, false) : Promise.resolve([]),
    mentionsIds.length > 0 ? run(mentionsIds, true) : Promise.resolve([]),
  ]);
  return [...allRows, ...mentionRows];
}

export async function listEligibleUnreadDms(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; dmChannelIds?: string[] }
): Promise<EligibleUnreadDmRow[]> {
  const [dmChannelIds, settings] = await Promise.all([
    opts?.dmChannelIds ? Promise.resolve(opts.dmChannelIds) : listReadableDmChannelIds(db, userId),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
  ]);
  if (dmChannelIds.length === 0) return [];

  const rows = await runPartitionedUnreadQuery(dmChannelIds, settings, (ids, mentionsOnly) =>
    db
      .select({
        channelId: communityChannel.id,
        otherUserId: user.id,
        otherUserName: user.name,
        otherUserDiscriminator: user.discriminator,
        otherUserImage: user.image,
        otherUserAvatarVersion: user.avatarVersion,
        lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`,
        lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
        unreadCount: count(),
      })
      .from(communityChannel)
      .innerJoin(
        communityChannelMember,
        and(
          eq(communityChannelMember.channelId, communityChannel.id),
          eq(communityChannelMember.relation, "access"),
          ne(communityChannelMember.userId, userId)
        )
      )
      .innerJoin(user, eq(user.id, communityChannelMember.userId))
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.channelId, communityChannel.id),
          eq(communityReadState.userId, userId)
        )
      )
      .leftJoin(
        communityMessageSeq,
        eq(communityMessageSeq.channelId, communityChannel.id),
      )
      .crossJoin(communityMessage)
      .where(
        and(
          isNull(user.deletedAt),
          or(
            isNull(communityMessageSeq.nextSeq),
            gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
          ),
          ...homeUnreadMessageConditions(db, userId, ids, mentionsOnly),
        ),
      )
      .groupBy(communityChannel.id, user.id)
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
}

export interface EligibleUnreadGroupDmThreadRow {
  channelId: string;
  parentChannelId: string;
  lastMessageAt: string;
  lastUnreadSeq: number;
  unreadCount: number;
}

export async function listEligibleUnreadGroupDms(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; groupDmChannelIds?: string[] },
): Promise<EligibleUnreadGroupDmRow[]> {
  const [groupIds, settings] = await Promise.all([
    opts?.groupDmChannelIds
      ? Promise.resolve(opts.groupDmChannelIds)
      : listGroupDmChannelIdsForUser(db, userId),
    opts?.settings ? Promise.resolve(opts.settings) : loadUserNotificationSettingLookup(db, userId),
  ]);
  if (groupIds.length === 0) return [];

  return runPartitionedUnreadQuery(groupIds, settings, (ids, mentionsOnly) =>
    db
      .select({
        channelId: communityChannel.id,
        lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`,
        lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
        unreadCount: count(),
      })
      .from(communityChannel)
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
      .crossJoin(communityMessage)
      .where(
        and(
          or(
            isNull(communityMessageSeq.nextSeq),
            gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
          ),
          ...homeUnreadMessageConditions(db, userId, ids, mentionsOnly),
        ),
      )
      .groupBy(communityChannel.id)
  );
}

export async function listEligibleUnreadGroupDmThreads(
  db: Database,
  userId: string,
  opts?: { settings?: NotificationSettingLookup; groupDmChannelIds?: string[] },
): Promise<EligibleUnreadGroupDmThreadRow[]> {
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
  const parentByThreadId = new Map<string, string>();
  for (const ch of candidates) {
    if (ch.serverId !== null || ch.type !== "thread" || !ch.parentChannelId) continue;
    const level = resolveEffectiveNotificationLevel(settings, {
      id: ch.id,
      serverId: null,
      parentChannelId: ch.parentChannelId,
    });
    if (level === "nothing") continue;
    parentByThreadId.set(ch.id, ch.parentChannelId);
    if (level === "all") allIds.push(ch.id);
    else if (level === "mentions") mentionsIds.push(ch.id);
  }
  if (allIds.length === 0 && mentionsIds.length === 0) return [];

  const runBatch = (ids: string[], mentionsOnly: boolean) =>
    db
      .select({
        channelId: communityChannel.id,
        lastMessageAt: sql<string>`MAX(${communityMessage.createdAt})`,
        lastUnreadSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
        unreadCount: count(),
      })
      .from(communityChannel)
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
      .crossJoin(communityMessage)
      .where(
        and(
          eq(communityChannel.archived, 0),
          or(
            isNull(communityMessageSeq.nextSeq),
            gt(communityMessageSeq.nextSeq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
          ),
          ...homeUnreadMessageConditions(db, userId, ids, mentionsOnly),
        ),
      )
      .groupBy(communityChannel.id);

  const [allRows, mentionRows] = await Promise.all([
    allIds.length > 0 ? runBatch(allIds, false) : Promise.resolve([]),
    mentionsIds.length > 0 ? runBatch(mentionsIds, true) : Promise.resolve([]),
  ]);

  return [...allRows, ...mentionRows].flatMap((row) => {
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
export async function listPendingQuestionMessages(
  db: Database,
  userId: string,
  serverChannelIds: string[],
  dmChannelIds: string[],
  opts?: { limit?: number; anchorScoped?: boolean },
): Promise<PendingQuestionRow[]> {
  const allChannelIds = [...new Set([...serverChannelIds, ...dmChannelIds])];
  if (allChannelIds.length === 0) return [];
  const perChunkLimit = opts?.limit !== undefined ? Math.max(1, opts.limit) : undefined;

  const replyMessage = aliasedTable(communityMessage, "question_viewer_reply");
  const notAnsweredByViewer = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(replyMessage)
      .where(
        and(
          eq(replyMessage.channelId, communityQuestionTodo.channelId),
          eq(replyMessage.replyToId, communityQuestionTodo.messageId),
          eq(replyMessage.authorId, userId),
        ),
      ),
  );

  const selection = {
    id: communityMessage.id,
    channelId: communityMessage.channelId,
    parentChannelId: communityChannel.parentChannelId,
    seq: communityMessage.seq,
    content: communityMessage.content,
    embeds: communityMessage.embeds,
    createdAt: communityMessage.createdAt,
    authorId: user.id,
    authorName: user.name,
    authorDiscriminator: user.discriminator,
    authorImage: user.image,
    authorAvatarVersion: user.avatarVersion,
  };

  if (opts?.anchorScoped) {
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
          inArray(
            sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
            jsonTextSet(db, allChannelIds),
          ),
          eq(communityMessage.type, DECISION_CARD_MESSAGE_TYPE),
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
  }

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
