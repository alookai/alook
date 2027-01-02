import {
  aliasedTable,
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { jsonTextSet } from "../json-set";
import { createBatchPlan, runBatch } from "../../batch";
import {
  accountChannelCursor,
  communityChannel,
  communityChannelMember,
  communityMention,
  UNREAD_MENTION_SQL,
  communityMessage,
  communityMessageTag,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import type { Database } from "../..";
import type { NotificationLevelValue } from "../../../constants/community";
import { CHANNEL_COLUMNS } from "./channel";
import { isNotSystemMessageSql } from "./system-message-sql";
import type { NotificationSettingLookup } from "./notification-eligibility";

export type UnreadQueryMode = "all" | "mentions" | "passive";
export type UnreadBuckets = { allIds: string[]; mentionsIds: string[]; passiveIds: string[] };

export function partitionBuckets(
  items: ReadonlyArray<{ id: string; level: NotificationLevelValue }>,
  includePassive = true,
): UnreadBuckets {
  const allIds: string[] = [];
  const mentionsIds: string[] = [];
  const passiveIds: string[] = [];
  for (const { id, level } of items) {
    if (level === "all") allIds.push(id);
    else if (level === "mentions") {
      mentionsIds.push(id);
      if (includePassive) passiveIds.push(id);
    } else if (includePassive && level === "nothing") {
      passiveIds.push(id);
    }
  }
  return { allIds, mentionsIds, passiveIds };
}

export function partitionHomeChannelsByLevel(
  channelIds: readonly string[],
  settings: NotificationSettingLookup,
  includePassive = false,
): UnreadBuckets {
  return partitionBuckets(
    [...new Set(channelIds)].map((id) => ({ id, level: settings.byChannelId.get(id) ?? "all" })),
    includePassive,
  );
}

export const archivedForumOpenerTag = aliasedTable(communityMessageTag, "arch_tag");

export function archivedForumOpenerJoinCondition(channelType: SQLWrapper, messageId: SQLWrapper) {
  return and(
    sql`${channelType} = 'forum'`,
    eq(archivedForumOpenerTag.messageId, messageId),
    sql`${archivedForumOpenerTag.tag} = 'archived'`,
  );
}

const effectiveCursorWatermarkSql = () =>
  sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`;

export function serverMentionUnreadConditions(
  db: Database,
  userId: string,
  ids: readonly string[],
  opts?: { excludeSelf?: boolean; channelIdRef?: SQLWrapper },
) {
  const cursorFloor = sql<number>`
    CASE
      WHEN ${accountChannelCursor.readMessageId} IS NOT NULL OR COALESCE(${accountChannelCursor.floorSeq}, 0) > 0
        THEN ${effectiveCursorWatermarkSql()}
      ELSE -1
    END
  `;
  return [
    opts?.channelIdRef
      ? eq(communityChannel.id, opts.channelIdRef)
      : inArray(communityChannel.id, jsonTextSet(db, ids)),
    eq(communityMention.userId, userId),
    eq(communityMention.channelId, communityChannel.id),
    gt(communityMention.messageSeq, cursorFloor),
    eq(communityMessage.id, communityMention.messageId),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    isNotSystemMessageSql(communityMessage.type),
    isNull(archivedForumOpenerTag.messageId),
    ...(opts?.excludeSelf === false ? [] : [ne(communityMessage.authorId, userId)]),
    or(
      isNotNull(accountChannelCursor.readMessageId),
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
    UNREAD_MENTION_SQL,
    eq(communityMention.channelId, communityChannel.id),
    gt(communityMention.messageSeq, effectiveCursorWatermarkSql()),
    eq(communityMessage.id, communityMention.messageId),
    eq(communityMessage.channelId, communityChannel.id),
    isNull(communityMessage.deletedAt),
    isNotSystemMessageSql(communityMessage.type),
    ne(communityMessage.authorId, botUserId),
    sql`${communityMessage.createdAt} > COALESCE(${communityChannelMember.addedAt}, ${communityServerMember.joinedAt}, '')`,
  ];
}

function parseUnreadStats(raw: string | null | undefined) {
  if (!raw) return null;
  const p1 = raw.indexOf("|");
  if (p1 <= 0) return null;
  const unreadCount = Number(raw.slice(0, p1));
  if (!unreadCount || unreadCount <= 0) return null;
  const p2 = raw.indexOf("|", p1 + 1);
  if (p2 < 0) return null;
  return {
    unreadCount,
    lastUnreadSeq: Number(raw.slice(p1 + 1, p2)),
    lastMessageAt: raw.slice(p2 + 1),
  };
}

function parseAttentionStats(raw: string | null | undefined) {
  if (!raw) return { mentionCount: 0, lastAttentionSeq: null as number | null };
  const p1 = raw.indexOf("|");
  if (p1 < 0) return { mentionCount: 0, lastAttentionSeq: null as number | null };
  const seqStr = raw.slice(p1 + 1);
  return {
    mentionCount: Number(raw.slice(0, p1)) || 0,
    lastAttentionSeq: seqStr ? Number(seqStr) : null,
  };
}

const UNREAD_TRIPLE_SQL = sql`
  CAST(COUNT(*) AS TEXT)
  || '|' || CAST(COALESCE(MAX(m.seq), 0) AS TEXT)
  || '|' || COALESCE(MAX(m.created_at), '')
`;
const MENTION_TRIPLE_SQL = sql`
  CAST(COUNT(DISTINCT m.id) AS TEXT)
  || '|' || CAST(COALESCE(MAX(m.seq), 0) AS TEXT)
  || '|' || COALESCE(MAX(m.created_at), '')
`;

function unreadStatsSql(
  userId: string,
  mode: UnreadQueryMode,
  opts: { isServer: boolean; byCursor?: boolean; unreadOnly?: boolean; attentionOnly?: boolean },
) {
  const passive = mode === "passive";
  const m = sql.raw(passive ? "passive_msg" : "m");
  const archJoin = opts.isServer
    ? sql`
        LEFT JOIN community_message_tag arch_tag
          ON ${communityChannel.type} = 'forum'
          AND arch_tag.message_id = ${m}.id
          AND arch_tag.tag = 'archived'
      `
    : sql``;
  const archWhere = opts.isServer ? sql`AND arch_tag.message_id IS NULL` : sql``;
  if (mode === "mentions") {
    const proj = opts.attentionOnly
      ? sql`CAST(COUNT(DISTINCT m.id) AS TEXT) || '|' || COALESCE(CAST(MAX(m.seq) AS TEXT), '')`
      : MENTION_TRIPLE_SQL;
    const hasCursorFloor = sql`(${accountChannelCursor.readMessageId} IS NOT NULL OR COALESCE(${accountChannelCursor.floorSeq}, 0) > 0)`;
    const seqFloor = opts.isServer
      ? sql`CASE WHEN ${hasCursorFloor} THEN ${effectiveCursorWatermarkSql()} ELSE -1 END`
      : effectiveCursorWatermarkSql();
    const joinGuard = opts.isServer
      ? sql`AND (${hasCursorFloor} OR m.created_at > ${communityServerMember.joinedAt})`
      : sql``;
    return sql<string>`(
      SELECT ${proj}
      FROM community_mention mn
      INNER JOIN community_message m ON m.id = mn.message_id AND m.channel_id = ${communityChannel.id}
      ${archJoin}
      WHERE mn.user_id = ${userId}
        AND mn.channel_id = ${communityChannel.id}
        ${opts.unreadOnly ? sql`AND mn.read = 0` : sql``}
        AND mn.message_seq > ${seqFloor}
        AND m.deleted_at IS NULL
        AND ${isNotSystemMessageSql(sql.raw("m.type"))}
        ${archWhere}
        AND m.author_id != ${userId}
        ${joinGuard}
    )`;
  }
  const byCursor = opts.isServer ? opts.byCursor === true : true;
  const rangeCond = byCursor
    ? sql`${m}.seq > ${effectiveCursorWatermarkSql()}`
    : sql`${m}.created_at > ${communityServerMember.joinedAt}`;
  const orderCol = byCursor ? sql`${m}.seq` : sql`${m}.created_at`;
  return sql<string | null>`(
    SELECT ${passive ? sql`CAST(${m}.seq AS TEXT)` : UNREAD_TRIPLE_SQL}
    FROM community_message ${m}
    ${archJoin}
    WHERE ${m}.channel_id = ${communityChannel.id}
      AND ${rangeCond}
      AND ${m}.deleted_at IS NULL
      AND ${isNotSystemMessageSql(sql`${m}.type`)}
      ${archWhere}
      AND ${m}.author_id != ${userId}
    ${passive ? sql`ORDER BY ${orderCol} DESC LIMIT 1` : sql``}
  )`;
}

const homeStatsExpr = (userId: string, mode: UnreadQueryMode) =>
  unreadStatsSql(userId, mode, { isServer: false }).as("unread_stats");

export function buildServerUnreadQuery(
  db: Database,
  userId: string,
  ids: string[],
  mode: UnreadQueryMode,
  opts?: { skipAttentionStats?: boolean; skipServerName?: boolean },
) {
  const idSet = jsonTextSet(db, ids).as(`srv_${mode}_ids`);
  const isPassive = mode === "passive";
  const unreadStats =
    mode === "mentions"
      ? unreadStatsSql(userId, "mentions", { isServer: true }).as("unread_stats")
      : sql<string | null>`
          CASE
            WHEN ${accountChannelCursor.readMessageId} IS NOT NULL OR COALESCE(${accountChannelCursor.floorSeq}, 0) > 0
              THEN ${unreadStatsSql(userId, mode, { isServer: true, byCursor: true })}
            ELSE ${unreadStatsSql(userId, mode, { isServer: true, byCursor: false })}
          END
        `.as("unread_stats");
  const attentionStats =
    isPassive || opts?.skipAttentionStats
      ? sql<string | null>`NULL`.as("attention_stats")
      : unreadStatsSql(userId, "mentions", {
          isServer: true,
          unreadOnly: true,
          attentionOnly: true,
        }).as("attention_stats");
  const selectCols = {
    channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
    channelName: sql<string>`${communityChannel.name}`.as("channel_name"),
    serverId: communityChannel.serverId,
    serverName: opts?.skipServerName
      ? sql<string>`''`.as("server_name")
      : sql<string>`${communityServer.name}`.as("server_name"),
    type: communityChannel.type,
    parentChannelId: communityChannel.parentChannelId,
    fallbackAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`.as(
      "fallback_at",
    ),
    unreadStats,
    attentionStats,
  };
  const baseFrom = db.select(selectCols).from(idSet).crossJoin(communityChannel);
  const withServer = opts?.skipServerName
    ? baseFrom
    : baseFrom.innerJoin(communityServer, eq(communityServer.id, communityChannel.serverId));
  return withServer
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, userId),
      ),
    )
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .where(
      and(
        eq(communityChannel.id, idSet.value),
        eq(communityChannel.archived, 0),
        ...(isPassive
          ? [
              or(
                and(
                  isNull(accountChannelCursor.readMessageId),
                  sql`COALESCE(${accountChannelCursor.floorSeq}, 0) = 0`,
                ),
                gt(communityChannel.lastVisibleSeq, effectiveCursorWatermarkSql()),
                and(
                  eq(communityChannel.lastVisibleSeq, 0),
                  or(isNotNull(communityChannel.lastMessageAt), gt(communityChannel.messageCount, 0)),
                ),
              ),
            ]
          : []),
      ),
    );
}

function parseStatsForMode(
  mode: UnreadQueryMode,
  unreadStats: string | null,
  fallbackAt: string,
): { lastMessageAt: string; lastUnreadSeq: number; unreadCount: number; ordinaryUnread: boolean } | null {
  if (mode === "passive") {
    if (!unreadStats) return null;
    return { lastMessageAt: fallbackAt, lastUnreadSeq: Number(unreadStats), unreadCount: 0, ordinaryUnread: false };
  }
  const parsed = parseUnreadStats(unreadStats);
  return parsed ? { ...parsed, ordinaryUnread: mode === "all" } : null;
}

export function mapServerUnreadRows(
  rows: ReadonlyArray<Awaited<ReturnType<typeof buildServerUnreadQuery>>[number]>,
  mode: UnreadQueryMode,
) {
  return rows.flatMap((row) => {
    const stats = parseStatsForMode(mode, row.unreadStats, row.fallbackAt);
    if (!stats) return [];
    const att = mode === "passive" ? { mentionCount: 0, lastAttentionSeq: null } : parseAttentionStats(row.attentionStats);
    return [{
      channelId: row.channelId,
      channelName: row.channelName,
      serverId: row.serverId!,
      serverName: row.serverName,
      type: row.type,
      parentChannelId: row.parentChannelId,
      ...stats,
      mentionCount: att.mentionCount,
      lastAttentionSeq: att.lastAttentionSeq,
    }];
  });
}

export function buildHomeUnreadQuery(
  db: Database,
  userId: string,
  ids: string[],
  mode: UnreadQueryMode,
  opts?: { unarchivedOnly?: boolean },
) {
  const idSet = jsonTextSet(db, ids).as(`home_${mode}_ids`);
  return db
    .select({
      channelId: communityChannel.id,
      fallbackAt: sql<string>`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`.as(
        "fallback_at",
      ),
      unreadStats: homeStatsExpr(userId, mode),
    })
    .from(idSet)
    .crossJoin(communityChannel)
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .where(
      and(
        eq(communityChannel.id, idSet.value),
        ...(opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : []),
        or(
          gt(communityChannel.lastVisibleSeq, effectiveCursorWatermarkSql()),
          and(
            eq(communityChannel.lastVisibleSeq, 0),
            or(isNotNull(communityChannel.lastMessageAt), gt(communityChannel.messageCount, 0)),
          ),
        ),
      ),
    );
}

export function mapHomeUnreadRows(
  rows: ReadonlyArray<Awaited<ReturnType<typeof buildHomeUnreadQuery>>[number]>,
  mode: UnreadQueryMode,
) {
  return rows.flatMap((row) => {
    const stats = parseStatsForMode(mode, row.unreadStats, row.fallbackAt);
    return stats ? [{ channelId: row.channelId, ...stats }] : [];
  });
}

function mergeActiveAndPassiveUnreadRows<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
>(activeRows: readonly T[], passiveRows: readonly T[]): Array<T & { ordinaryUnread: boolean }> {
  const byId = new Map<string, T & { ordinaryUnread: boolean }>();
  for (const row of activeRows) {
    byId.set(row.channelId, { ...row, ordinaryUnread: row.ordinaryUnread !== false });
  }
  for (const row of passiveRows) {
    const existing = byId.get(row.channelId);
    if (existing) {
      if (row.lastUnreadSeq > existing.lastUnreadSeq) existing.lastUnreadSeq = row.lastUnreadSeq;
    } else {
      byId.set(row.channelId, { ...row, ordinaryUnread: false });
    }
  }
  return [...byId.values()];
}

export function addUnreadBucketSlots<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
  TRaw,
>(
  plan: ReturnType<typeof createBatchPlan>,
  buckets: UnreadBuckets,
  build: (ids: string[], mode: UnreadQueryMode) => BatchItem<"sqlite"> & PromiseLike<TRaw[]>,
  map: (rows: readonly TRaw[], mode: UnreadQueryMode) => T[],
) {
  const allSlot = plan.addIf(buckets.allIds.length > 0, () => build(buckets.allIds, "all"), [] as TRaw[]);
  const mSlot = plan.addIf(
    buckets.mentionsIds.length > 0,
    () => build(buckets.mentionsIds, "mentions"),
    [] as TRaw[],
  );
  const pSlot = plan.addIf(
    buckets.passiveIds.length > 0,
    () => build(buckets.passiveIds, "passive"),
    [] as TRaw[],
  );
  return (res: Awaited<ReturnType<typeof plan.execute>>) =>
    mergeActiveAndPassiveUnreadRows(
      [...map(res.get(allSlot), "all"), ...map(res.get(mSlot), "mentions")],
      map(res.get(pSlot), "passive"),
    );
}

export async function runUnreadBuckets<
  T extends { channelId: string; lastUnreadSeq: number; ordinaryUnread?: boolean },
  TRaw,
>(
  db: Database,
  buckets: UnreadBuckets,
  build: (ids: string[], mode: UnreadQueryMode) => BatchItem<"sqlite"> & PromiseLike<TRaw[]>,
  map: (rows: readonly TRaw[], mode: UnreadQueryMode) => T[],
): Promise<Array<T & { ordinaryUnread: boolean }>> {
  const plan = createBatchPlan();
  const read = addUnreadBucketSlots(plan, buckets, build, map);
  if (plan.size === 0) return [];
  return read(await plan.execute(db));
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
    .innerJoin(communityChannel, eq(communityChannel.id, candidateIds.value))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, candidateIds.value),
      ),
    )
    .where(
      or(
        gt(communityChannel.lastVisibleSeq, effectiveCursorWatermarkSql()),
        and(
          eq(communityChannel.lastVisibleSeq, 0),
          or(isNotNull(communityChannel.lastMessageAt), gt(communityChannel.messageCount, 0)),
        ),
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
    .from(accountChannelCursor)
    .crossJoin(communityChannel)
    .where(
      and(
        eq(accountChannelCursor.accountId, userId),
        sql`${accountChannelCursor.participating} = 1`,
        sql`${accountChannelCursor.hasUnread} = 1`,
        eq(communityChannel.id, accountChannelCursor.channelId),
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
    uCand.length > 0
      ? (await buildFilterChannelIdsWithPotentialUnreadQuery(db, userId, uCand)).map(
          (r) => r.channelId,
        )
      : [],
    uPar.length > 0
      ? await buildParticipatingUnreadCandidateThreadsQuery(db, userId, uPar, opts)
      : [],
  ];
}

export function buildChannelsByIdsQuery(db: Database, channelIds: readonly string[]) {
  const idSet = jsonTextSet(db, [...new Set(channelIds)]).as("att_ch_ids");
  return db
    .select(CHANNEL_COLUMNS)
    .from(idSet)
    .crossJoin(communityChannel)
    .where(eq(communityChannel.id, idSet.value));
}

export function projectForumChildChannelColumns(
  ch: ReturnType<typeof aliasedTable<typeof communityChannel>>,
) {
  return {
    childServerId: sql<string | null>`${ch.serverId}`.as("child_server_id"),
    childCategoryId: sql<string | null>`${ch.categoryId}`.as("child_category_id"),
    childType: sql<string>`${ch.type}`.as("child_type"),
    childTopic: sql<string | null>`${ch.topic}`.as("child_topic"),
    childPosition: sql<number>`${ch.position}`.as("child_position"),
    childParentChannelId: sql<string | null>`${ch.parentChannelId}`.as("child_parent_channel_id"),
    childCreatorId: sql<string | null>`${ch.creatorId}`.as("child_creator_id"),
    childMessageCount: sql<number>`${ch.messageCount}`.as("child_message_count"),
    childArchived: sql<number>`${ch.archived}`.as("child_archived"),
    childParentMessageId: sql<string | null>`${ch.parentMessageId}`.as("child_parent_message_id"),
    childLastMessageAt: sql<string | null>`${ch.lastMessageAt}`.as("child_last_message_at"),
    childCreatedAt: sql<string>`${ch.createdAt}`.as("child_created_at"),
    childPostingPolicy: sql<string>`${ch.postingPolicy}`.as("child_posting_policy"),
    childBotDefaultPermission: sql<string>`${ch.botDefaultPermission}`.as(
      "child_bot_default_permission",
    ),
    childDefaultNotificationLevel: sql<string | null>`${ch.defaultNotificationLevel}`.as(
      "child_default_notification_level",
    ),
  };
}

export function mapForumChildChannelRow(
  r: { childChannelId: string; childName: string | null } & {
    [K in keyof ReturnType<typeof projectForumChildChannelColumns>]:
      ReturnType<typeof projectForumChildChannelColumns>[K] extends { _: { type: infer T } } ? T : never;
  },
) {
  return {
    id: r.childChannelId,
    serverId: r.childServerId,
    categoryId: r.childCategoryId,
    name: r.childName,
    type: r.childType,
    topic: r.childTopic,
    position: r.childPosition,
    parentChannelId: r.childParentChannelId,
    creatorId: r.childCreatorId,
    messageCount: r.childMessageCount,
    archived: r.childArchived,
    parentMessageId: r.childParentMessageId,
    lastMessageAt: r.childLastMessageAt,
    createdAt: r.childCreatedAt,
    postingPolicy: r.childPostingPolicy,
    botDefaultPermission: r.childBotDefaultPermission,
    defaultNotificationLevel: r.childDefaultNotificationLevel,
  };
}

export const resyncDirectAllSql = sql<number>`CASE
  WHEN ${communityChannel.type} = 'dm' OR ${communityMention.id} IS NOT NULL THEN 1
  ELSE 0
END`.as("is_direct");

export function resyncMentionJoinCondition(botUserId: string) {
  return and(
    eq(communityMention.userId, botUserId),
    eq(communityMention.channelId, communityChannel.id),
    eq(communityMention.messageSeq, communityMessage.seq),
    UNREAD_MENTION_SQL,
  );
}

export function pickResyncWakeMessageIds(
  mainRows: ReadonlyArray<{ id: string; createdAt: string; isDirect?: number | boolean }>,
  dmChildRows: ReadonlyArray<{ id: string; channelId?: string; createdAt: string }>,
  dmLimit = 32,
): { messageId: string; extraMessageIds?: string[] } | null {
  let mainBest: { id: string; createdAt: string; isDirect?: number | boolean } | null = null;
  for (const r of mainRows) {
    const rPri = r.isDirect ? 1 : 0;
    const bPri = mainBest?.isDirect ? 1 : 0;
    if (!mainBest || rPri > bPri || (rPri === bPri && r.createdAt > mainBest.createdAt)) mainBest = r;
  }
  const dmByChannel = new Map<string, { id: string; createdAt: string }>();
  for (const r of dmChildRows) {
    const prev = dmByChannel.get(r.channelId ?? r.id);
    if (!prev || r.createdAt > prev.createdAt) dmByChannel.set(r.channelId ?? r.id, r);
  }
  const dmSorted = [...dmByChannel.values()]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, dmLimit)
    .map((r) => r.id);
  const ordered = mainBest ? [mainBest.id, ...dmSorted] : dmSorted;
  if (ordered.length === 0) return null;
  return ordered.length > 1 ? { messageId: ordered[0]!, extraMessageIds: ordered.slice(1) } : { messageId: ordered[0]! };
}
