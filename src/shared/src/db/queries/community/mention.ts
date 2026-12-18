import { eq, and, gt, inArray, isNull, desc, exists, lte, sql, type SQL } from "drizzle-orm";
import { communityChannel, communityMention, communityMessage, communityReadState } from "../../community-schema";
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

const liveNonSystemMentionMessageConds = [
  isNull(communityMessage.deletedAt),
  sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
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

export function buildUnreadMentionScopesAnchorScopedQuery(
  db: Database,
  userId: string,
  uniqueIds: readonly string[],
) {
  return db
    .select({
      channelId: sql<string>`${communityChannel.id}`.as("channel_id"),
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      attentionCount: sql<number>`COUNT(*)`.mapWith(Number).as("attention_count"),
      lastAttentionSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number).as("last_attention_seq"),
    })
    .from(communityMention)
    .crossJoin(communityMessage)
    .crossJoin(communityChannel)
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.userId, userId),
        eq(communityReadState.channelId, communityMessage.channelId),
      ),
    )
    .where(and(
      eq(communityMention.userId, userId),
      eq(communityMention.read, 0),
      eq(communityMessage.id, communityMention.messageId),
      ...liveNonSystemMentionMessageConds,
      eq(communityChannel.id, communityMessage.channelId),
      gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
      inArray(
        sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
        jsonTextSet(db, uniqueIds),
      ),
    ))
    .groupBy(communityChannel.id);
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

export async function listUnreadMentions(
  db: Database,
  userId: string,
  opts: {
    limit?: number;
    visibleChannelIds?: string[];
    visibleAnchorChannelIds?: string[];
    settings?: NotificationSettingLookup;
  }
) {
  const settings = opts.settings;
  const suppressMuted = settings !== undefined && hasSuppressedNotificationSetting(settings);
  const channelSql = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    defaultNotificationLevel: communityChannel.defaultNotificationLevel,
    type: communityChannel.type,
  };
  const baseConditions = [
    eq(communityMention.userId, userId),
    // SQL literal so Cloudflare D1 (no STAT4) matches partial index
    // `idx_mention_user_unread_created (user_id, created_at DESC) WHERE read = 0`.
    sql`${communityMention.read} = 0`,
  ];

  const runWithChannelJoin = async (extra: ReturnType<typeof inArray>[]) => {
    const q = db
      .select({
        mention: communityMention,
        message: communityMessage,
        author: user,
        channelServerId: communityChannel.serverId,
        channelParentChannelId: communityChannel.parentChannelId,
      })
      .from(communityMention)
      .innerJoin(
        communityMessage,
        eq(communityMention.messageId, communityMessage.id)
      )
      .innerJoin(
        communityChannel,
        eq(communityChannel.id, communityMessage.channelId)
      )
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, userId),
          eq(communityReadState.channelId, communityMessage.channelId),
        ),
      )
      .where(
        and(
          ...baseConditions,
          ...liveNonSystemMentionMessageConds,
          gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
          ...extra,
          ...(suppressMuted ? [mentionNotificationEligibleSql(userId, channelSql)] : []),
        ),
      )
      .orderBy(desc(communityMention.createdAt));
    const rows = await (opts.limit !== undefined ? q.limit(opts.limit) : q);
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
    return runWithChannelJoin([
      inArray(
        sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
        jsonTextSet(db, uniqueAnchorIds),
      ),
    ]);
  }

  const runQuery = async (extra: ReturnType<typeof inArray>[] = []) => {
    if (suppressMuted) return runWithChannelJoin(extra);
    const q = db
      .select({
        mention: communityMention,
        message: communityMessage,
        author: user,
      })
      .from(communityMention)
      .innerJoin(
        communityMessage,
        eq(communityMention.messageId, communityMessage.id)
      )
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, userId),
          eq(communityReadState.channelId, communityMessage.channelId),
        ),
      )
      .where(and(
        ...baseConditions,
        ...liveNonSystemMentionMessageConds,
        gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        ...extra,
      ))
      // Deterministic truncation: stream in `idx_mention_user_read_created` order
      // without materializing all unread mentions into a TEMP B-TREE.
      .orderBy(desc(communityMention.createdAt));
    return opts.limit !== undefined ? q.limit(opts.limit) : q;
  };

  const visibleChannelIds = opts.visibleChannelIds ?? [];
  if (visibleChannelIds.length === 0) return [];

  // D1 caps a statement at 100 bound params. `visibleChannelIds` is an
  // unbounded authorization scope (all channels the viewer can see across every
  // server), so chunk the `inArray` and merge: each chunk runs the SAME
  // order+limit, then we re-sort by createdAt desc and re-apply the limit so the
  // global newest wins (not each chunk's newest). `message.createdAt` is in the
  // projection, so the JS re-sort is exact.
  const chunks = chunk(visibleChannelIds, D1_MAX_IN_PARAMS);
  const merged = (
    await Promise.all(
      chunks.map((ids) => runQuery([inArray(communityMessage.channelId, ids)]))
    )
  ).flat();
  merged.sort((a, b) => (a.message.createdAt < b.message.createdAt ? 1 : -1));
  return opts.limit !== undefined ? merged.slice(0, opts.limit) : merged;
}

export async function listUnreadMentionScopes(
  db: Database,
  userId: string,
  visibleChannelIds: string[],
  opts?: { anchorScoped?: boolean; settings?: NotificationSettingLookup },
) {
  const uniqueIds = [...new Set(visibleChannelIds)];
  if (uniqueIds.length === 0) return [];
  const settings = opts?.settings;
  const suppressMuted = settings !== undefined && hasSuppressedNotificationSetting(settings);
  const filterScopes = <T extends { channelId: string; serverId: string | null; parentChannelId: string | null }>(
    rows: T[],
  ): T[] => {
    if (!suppressMuted) return rows;
    return rows.filter((row) =>
      notificationLevelAllowsMentions(
        resolveEffectiveNotificationLevel(settings, {
          id: row.channelId,
          serverId: row.serverId,
          parentChannelId: row.parentChannelId,
        }),
      ),
    );
  };
  if (opts?.anchorScoped) {
    const rows = await db
      .select({
        channelId: communityChannel.id,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        attentionCount: sql<number>`COUNT(*)`.mapWith(Number),
        lastAttentionSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
      })
      .from(communityMention)
      .crossJoin(communityMessage)
      .crossJoin(communityChannel)
      .leftJoin(
        communityReadState,
        and(
          eq(communityReadState.userId, userId),
          eq(communityReadState.channelId, communityMessage.channelId),
        ),
      )
      .where(and(
        eq(communityMention.userId, userId),
        eq(communityMention.read, 0),
        eq(communityMessage.id, communityMention.messageId),
        ...liveNonSystemMentionMessageConds,
        eq(communityChannel.id, communityMessage.channelId),
        gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
        inArray(
          sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
          jsonTextSet(db, uniqueIds),
        ),
      ))
      .groupBy(communityChannel.id);
    return filterScopes(rows);
  }
  const rows = (
    await Promise.all(
      chunk(uniqueIds, D1_MAX_IN_PARAMS).map((ids) =>
        db
          .select({
            channelId: communityChannel.id,
            serverId: communityChannel.serverId,
            parentChannelId: communityChannel.parentChannelId,
            attentionCount: sql<number>`COUNT(*)`.mapWith(Number),
            lastAttentionSeq: sql<number>`MAX(${communityMessage.seq})`.mapWith(Number),
          })
          .from(communityMention)
          .crossJoin(communityMessage)
          .crossJoin(communityChannel)
          .leftJoin(
            communityReadState,
            and(
              eq(communityReadState.userId, userId),
              eq(communityReadState.channelId, communityMessage.channelId),
            ),
          )
          .where(and(
            eq(communityMention.userId, userId),
            eq(communityMention.read, 0),
            eq(communityMessage.id, communityMention.messageId),
            ...liveNonSystemMentionMessageConds,
            eq(communityChannel.id, communityMessage.channelId),
            gt(communityMessage.seq, sql<number>`COALESCE(${communityReadState.lastReadSeq}, 0)`),
            inArray(communityChannel.id, ids),
          ))
          .groupBy(communityChannel.id)
      )
    )
  ).flat();
  return filterScopes(rows);
}

export async function markAllMentionsReadWithRevision(
  db: Database,
  userId: string
) {
  const unreadExists = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMention)
      .where(
        and(
          eq(communityMention.userId, userId),
          eq(communityMention.read, 0)
        )
      )
  );
  const mutation = db
    .update(communityMention)
    .set({ read: 1 })
    .where(
      and(
        eq(communityMention.userId, userId),
        eq(communityMention.read, 0)
      )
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

/**
 * Batch-friendly builder version of `markChannelMentionsRead`. Collapses the
 * two-step "select-ids-then-update" into a single UPDATE with a correlated
 * subquery, so it can be composed into `db.batch([...])`.
 *
 * Note: this always fires the UPDATE — even when there are no matching rows,
 * the statement is a no-op. That's fine for a batch; the batch cost is one
 * round-trip regardless.
 */
export function markChannelMentionsReadBuilder(
  db: Database,
  userId: string,
  channelId: string,
  targetSeq?: number,
  guard?: SQL<unknown>,
) {
  const matchingMentionIds = db
    .select({ id: communityMention.id })
    .from(communityMention)
    .crossJoin(communityMessage)
    .where(
      and(
        eq(communityMention.userId, userId),
        eq(communityMention.read, 0),
        eq(communityMessage.id, communityMention.messageId),
        eq(communityMessage.channelId, channelId),
        ...(targetSeq === undefined ? [] : [lte(communityMessage.seq, targetSeq)])
      )
    );

  return db
    .update(communityMention)
    .set({ read: 1 })
    .where(and(
      inArray(communityMention.id, matchingMentionIds),
      ...(guard ? [guard] : []),
    ));
}

export function markMessageMentionReadBuilder(db: Database, userId: string, messageId: string) {
  return db
    .update(communityMention)
    .set({ read: 1 })
    .where(
      and(
        eq(communityMention.userId, userId),
        eq(communityMention.messageId, messageId),
        eq(communityMention.read, 0),
      ),
    );
}

export function unreadChannelMentionThroughSeqCondition(
  db: Database,
  userId: string,
  channelId: string,
  targetSeq: number,
  guard?: SQL<unknown>,
): SQL<unknown> {
  const unreadExists = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMention)
      .crossJoin(communityMessage)
      .where(
        and(
          eq(communityMention.userId, userId),
          eq(communityMention.read, 0),
          eq(communityMessage.id, communityMention.messageId),
          eq(communityMessage.channelId, channelId),
          lte(communityMessage.seq, targetSeq)
        )
      )
  );
  return guard ? and(guard, unreadExists)! : unreadExists;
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
    .innerJoin(
      communityMention,
      and(
        eq(communityMention.userId, userId),
        eq(communityMention.read, 0),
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

export async function listMentionedUserIdsForMessage(
  db: Database,
  messageId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ userId: communityMention.userId })
    .from(communityMention)
    .where(
      and(
        eq(communityMention.messageId, messageId),
        eq(communityMention.kind, MENTION_KIND.MENTION),
        inArray(communityMention.userId, jsonTextSet(db, uniqueIds)),
      ),
    );
  return new Set(rows.map((r) => r.userId));
}

export async function dismissMentionWithRevision(
  db: Database,
  userId: string,
  mentionId: string
) {
  const unreadExists = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMention)
      .where(
        and(
          eq(communityMention.id, mentionId),
          eq(communityMention.userId, userId),
          eq(communityMention.read, 0)
        )
      )
  );
  const mutation = db
    .delete(communityMention)
    .where(
      and(
        eq(communityMention.id, mentionId),
        eq(communityMention.userId, userId),
        eq(communityMention.read, 0)
      )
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
