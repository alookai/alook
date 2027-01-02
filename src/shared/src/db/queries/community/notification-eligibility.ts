import { aliasedTable, and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  accountChannelCursor,
  communityCategory,
  communityMention,
  communityMessage,
  communityChannel,
  communityChannelMember,
  communityNotificationSetting,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding, communityMachine } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, dedupNonEmptyIds, runBatch, runChunkedBatchDynamic } from "../../batch";
import { buildWakeCandidatesQuery, mapWakeCandidateRows } from "./bot";
import { buildActivePushTargetsQuery, mapActivePushTargetRows } from "./push-device";
import type { NotificationLevelValue } from "../../../constants/community";
import {
  isChannelDefaultNotificationLevel,
  resolveEffectiveNotificationLevelWithSource,
} from "../../../community/notification-level";
import { jsonTextSet } from "../json-set";
import { createFlatChannelReadablePlan } from "./channel-readable-sql";
import { dmPeerReadableSql } from "./dm";
import { isNotSystemMessageSql } from "./system-message-sql";

type SqlValue = string | number | SQLWrapper;

export type NotificationChannelSql = {
  id: SQLWrapper;
  serverId: SQLWrapper;
  parentChannelId: SQLWrapper;
  defaultNotificationLevel?: SQLWrapper;
  type?: SQLWrapper;
};

export type NotificationMessageSql = {
  id: SQLWrapper;
};

export type NotificationSettingLookup = {
  byChannelId: Map<string, NotificationLevelValue>;
  byServerId: Map<string, NotificationLevelValue>;
  serverDefaultByServerId?: Map<string, NotificationLevelValue>;
  channelDefaultByChannelId?: Map<string, NotificationLevelValue>;
  viewerServerIds?: string[];
};

export async function loadUserNotificationSettingLookup(
  db: Database,
  userId: string,
  opts?: { includeServerDefaults?: boolean },
): Promise<NotificationSettingLookup> {
  const lookups = await loadNotificationSettingLookupsForUsers(db, [userId], opts);
  return lookups.get(userId) ?? { byChannelId: new Map(), byServerId: new Map() };
}

export async function loadNotificationSettingLookupsForUsers(
  db: Database,
  userIds: readonly string[],
  opts?: { includeServerDefaults?: boolean },
): Promise<Map<string, NotificationSettingLookup>> {
  const uniqueUserIds = [...new Set(userIds)];
  const result = new Map<string, NotificationSettingLookup>();
  for (const userId of uniqueUserIds) {
    result.set(userId, { byChannelId: new Map(), byServerId: new Map() });
  }
  if (uniqueUserIds.length === 0) return result;
  const singleId = uniqueUserIds.length === 1 ? uniqueUserIds[0]! : null;
  const matchUser = (col: typeof communityNotificationSetting.userId | typeof communityServerMember.userId) =>
    singleId !== null ? eq(col, singleId) : inArray(col, jsonTextSet(db, uniqueUserIds));
  const settingsQuery = db
    .select({
      userId: communityNotificationSetting.userId,
      serverId: communityNotificationSetting.serverId,
      channelId: communityNotificationSetting.channelId,
      level: communityNotificationSetting.level,
    })
    .from(communityNotificationSetting)
    .where(matchUser(communityNotificationSetting.userId));
  const [rows, serverDefaultRows, channelDefaultRows] = opts?.includeServerDefaults
    ? await runBatch(db, [
        settingsQuery,
        db
          .select({
            userId: communityServerMember.userId,
            serverId: communityServer.id,
            defaultNotificationLevel: communityServer.defaultNotificationLevel,
          })
          .from(communityServerMember)
          .innerJoin(communityServer, eq(communityServer.id, communityServerMember.serverId))
          .where(matchUser(communityServerMember.userId)),
        db
          .select({
            userId: communityServerMember.userId,
            channelId: communityChannel.id,
            defaultNotificationLevel: communityChannel.defaultNotificationLevel,
          })
          .from(communityServerMember)
          .crossJoin(communityChannel)
          .where(
            and(
              matchUser(communityServerMember.userId),
              eq(communityChannel.serverId, communityServerMember.serverId),
              isNull(communityChannel.parentChannelId),
              isNotNull(communityChannel.defaultNotificationLevel),
            ),
          ),
      ])
    : [await settingsQuery, [], []];
  for (const row of rows) {
    const lookup = result.get(row.userId);
    if (!lookup) continue;
    const level = row.level as NotificationLevelValue;
    if (row.channelId) lookup.byChannelId.set(row.channelId, level);
    else if (row.serverId) lookup.byServerId.set(row.serverId, level);
  }
  const serverIdsByUser = opts?.includeServerDefaults ? new Map<string, Set<string>>() : null;
  for (const row of serverDefaultRows) {
    const lookup = result.get(row.userId);
    if (!lookup) continue;
    if (serverIdsByUser) {
      let set = serverIdsByUser.get(row.userId);
      if (!set) {
        set = new Set();
        serverIdsByUser.set(row.userId, set);
      }
      set.add(row.serverId);
    }
    if (row.defaultNotificationLevel === "mentions" || row.defaultNotificationLevel === "all") {
      (lookup.serverDefaultByServerId ??= new Map()).set(row.serverId, row.defaultNotificationLevel);
    }
  }
  if (serverIdsByUser) {
    for (const userId of uniqueUserIds) {
      const lookup = result.get(userId);
      if (lookup) lookup.viewerServerIds = [...(serverIdsByUser.get(userId) ?? [])];
    }
  }
  for (const row of channelDefaultRows) {
    const lookup = result.get(row.userId);
    if (!lookup) continue;
    if (isChannelDefaultNotificationLevel(row.defaultNotificationLevel)) {
      (lookup.channelDefaultByChannelId ??= new Map()).set(row.channelId, row.defaultNotificationLevel);
    }
  }
  return result;
}

export function resolveEffectiveNotificationLevel(
  lookup: NotificationSettingLookup,
  channel: {
    id: string;
    serverId: string | null;
    parentChannelId: string | null;
    defaultNotificationLevel?: string | null;
    parentDefaultNotificationLevel?: string | null;
    type?: string | null;
  },
): NotificationLevelValue {
  const directChannelDefault = isChannelDefaultNotificationLevel(channel.defaultNotificationLevel)
    ? channel.defaultNotificationLevel
    : lookup.channelDefaultByChannelId?.get(channel.id);
  const parentChannelDefault = isChannelDefaultNotificationLevel(
    channel.parentDefaultNotificationLevel,
  )
    ? channel.parentDefaultNotificationLevel
    : channel.parentChannelId
      ? lookup.channelDefaultByChannelId?.get(channel.parentChannelId)
      : undefined;
  return resolveEffectiveNotificationLevelWithSource({
    userChannelLevel: lookup.byChannelId.get(channel.id),
    userParentLevel: channel.parentChannelId
      ? lookup.byChannelId.get(channel.parentChannelId)
      : undefined,
    userServerLevel: channel.serverId ? lookup.byServerId.get(channel.serverId) : undefined,
    channelDefaultLevel: directChannelDefault,
    parentDefaultLevel: parentChannelDefault,
    serverDefaultLevel: channel.serverId
      ? lookup.serverDefaultByServerId?.get(channel.serverId)
      : undefined,
  }).level;
}

export function notificationLevelAllowsMentions(
  level: NotificationLevelValue,
): boolean {
  return level === "all" || level === "mentions";
}

export function hasSuppressedNotificationSetting(
  lookup: NotificationSettingLookup,
): boolean {
  for (const level of lookup.byChannelId.values()) {
    if (!notificationLevelAllowsMentions(level)) return true;
  }
  for (const level of lookup.byServerId.values()) {
    if (!notificationLevelAllowsMentions(level)) return true;
  }
  if (lookup.channelDefaultByChannelId) {
    for (const level of lookup.channelDefaultByChannelId.values()) {
      if (!notificationLevelAllowsMentions(level)) return true;
    }
  }
  return false;
}

export function mentionNotificationEligibleSql(
  userId: SqlValue,
  channel: NotificationChannelSql,
) {
  const level = currentEffectiveLevelSql(userId, channel);
  return sql<boolean>`${level} in ('all', 'mentions')`;
}

export function effectiveChannelDefaultSql(
  defaultNotificationLevel: SQLWrapper,
  _channelType?: SQLWrapper,
) {
  return defaultNotificationLevel;
}

export function channelDefaultLevelSql(channelId: SQLWrapper) {
  return sql<NotificationLevelValue>`case
    when ${channelId} is not null then (
      select notif_ch.default_notification_level
      from ${communityChannel} as notif_ch
      where notif_ch.id = ${channelId}
      limit 1
    )
  end`;
}

export function serverDefaultLevelSql(serverId: SQLWrapper) {
  return sql<NotificationLevelValue>`case
    when ${serverId} is not null then (
      select notif_srv.default_notification_level
      from ${communityServer} as notif_srv
      where notif_srv.id = ${serverId}
      limit 1
    )
  end`;
}

export function currentEffectiveLevelSql(
  userId: SqlValue,
  channel: NotificationChannelSql,
) {
  const channelDefaultSql = channel.defaultNotificationLevel
    ? effectiveChannelDefaultSql(channel.defaultNotificationLevel, channel.type)
    : channelDefaultLevelSql(channel.id);
  return sql<NotificationLevelValue>`coalesce(
    (select ${communityNotificationSetting.level}
      from ${communityNotificationSetting}
      where ${communityNotificationSetting.userId} = ${userId}
        and ${communityNotificationSetting.channelId} = ${channel.id}
      limit 1),
    (select ${communityNotificationSetting.level}
      from ${communityNotificationSetting}
      where ${communityNotificationSetting.userId} = ${userId}
        and ${communityNotificationSetting.channelId} = ${channel.parentChannelId}
      limit 1),
    (select ${communityNotificationSetting.level}
      from ${communityNotificationSetting}
      where ${communityNotificationSetting.userId} = ${userId}
        and ${communityNotificationSetting.serverId} = ${channel.serverId}
        and ${communityNotificationSetting.channelId} is null
      limit 1),
    ${channelDefaultSql},
    ${channelDefaultLevelSql(channel.parentChannelId)},
    ${serverDefaultLevelSql(channel.serverId)},
    'all'
  )`;
}

export function hasAttentionSql(userId: SqlValue, messageId: SqlValue) {
  return sql<boolean>`exists(
    select 1 from ${communityMention}
    where ${communityMention.userId} = ${userId}
      and ${communityMention.messageId} = ${messageId}
  )`;
}

/** Snapshot's historical `mention` flag excludes reply-only attention. */
export function hasDirectMentionSql(userId: SqlValue, messageId: SqlValue) {
  return sql<boolean>`exists(
    select 1 from ${communityMention}
    where ${communityMention.userId} = ${userId}
      and ${communityMention.messageId} = ${messageId}
      and ${communityMention.kind} = 'mention'
  )`;
}

/** Current-policy attention gate shared by every unread and wake surface. */
export function notificationEligibleSql(
  userId: SqlValue,
  channel: NotificationChannelSql,
  message: NotificationMessageSql,
) {
  const level = currentEffectiveLevelSql(userId, channel);
  const attention = hasAttentionSql(userId, message.id);
  return sql<boolean>`case
    when ${level} = 'all' then 1
    when ${level} = 'mentions' then ${attention}
    else 0
  end`;
}

export type NotificationEligibilityState = {
  currentLevel: NotificationLevelValue;
  hasAttention: boolean;
  isUnread: boolean;
  isReadable: boolean;
  isBot?: boolean;
};

export function buildNotificationEligibilityQuery(
  db: Database,
  uniqueIds: readonly string[],
  messageId: string,
) {
  const anchorCh = aliasedTable(communityChannel, "ne_anchor");
  const anchorCat = alias(communityCategory, "ne_cat");
  const notifSrvRow = alias(communityServer, "ne_srv");
  const notifCh = alias(communityNotificationSetting, "ne_notif_ch");
  const notifParent = alias(communityNotificationSetting, "ne_notif_parent");
  const notifSrv = alias(communityNotificationSetting, "ne_notif_srv");
  const targetUserIds = jsonTextSet(db, uniqueIds).as("ne_user_ids");
  const anchorIdExpr = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;
  const effectiveServerExpr = sql<string | null>`COALESCE(${communityChannel.serverId}, ${anchorCh.serverId})`;
  const channelDefaultSql = effectiveChannelDefaultSql(
    communityChannel.defaultNotificationLevel,
    communityChannel.type,
  );
  const parentDefaultSql = sql<NotificationLevelValue | null>`case
    when ${communityChannel.parentChannelId} is not null then ${effectiveChannelDefaultSql(anchorCh.defaultNotificationLevel, anchorCh.type)}
  end`;
  const flatLevelSql = sql<NotificationLevelValue>`coalesce(
    ${notifCh.level},
    ${notifParent.level},
    ${notifSrv.level},
    ${channelDefaultSql},
    ${parentDefaultSql},
    ${notifSrvRow.defaultNotificationLevel},
    'all'
  )`;
  const attention = sql<boolean>`exists(
    select 1 from ${communityMention}
    where ${communityMention.messageId} = ${communityMessage.id}
      and +${communityMention.userId} = ${user.id}
  )`;
  const readablePlan = createFlatChannelReadablePlan("ne", user.id, {
    viewerUser: {
      id: user.id,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
    },
    prefetchedAnchor: {
      channel: anchorCh,
      category: anchorCat,
    },
  });
  const baseQuery = db
    .select({
      userId: user.id,
      isBot: user.isBot,
      currentLevel: flatLevelSql.as("current_level"),
      hasAttention: sql<boolean>`(${attention})`.as("has_attention"),
      isUnread: sql<boolean>`
        ${communityChannel.archived} = 0
        AND COALESCE(${anchorCh.archived}, 0) = 0
        AND ${communityMessage.deletedAt} IS NULL
        AND ${isNotSystemMessageSql(communityMessage.type)}
        AND ${communityMessage.seq} > MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))
      `.as("is_unread"),
      isReadable: sql<boolean>`(${and(
        readablePlan.where,
        or(
          sql`COALESCE(${anchorCh.type}, ${communityChannel.type}) != 'dm'`,
          dmPeerReadableSql(db, user.id, anchorIdExpr),
        ),
      )!})`.as("is_readable"),
    })
    .from(communityMessage)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(anchorCh, eq(anchorCh.id, anchorIdExpr))
    .leftJoin(anchorCat, eq(anchorCat.id, anchorCh.categoryId))
    .leftJoin(notifSrvRow, eq(notifSrvRow.id, effectiveServerExpr))
    .crossJoin(targetUserIds)
    .innerJoin(user, eq(user.id, targetUserIds.value))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, user.id),
        eq(accountChannelCursor.channelId, communityMessage.channelId),
      ),
    )
    .leftJoin(
      notifCh,
      and(
        eq(notifCh.userId, user.id),
        eq(notifCh.channelId, communityChannel.id),
        isNotNull(notifCh.channelId),
      ),
    )
    .leftJoin(
      notifParent,
      and(
        eq(notifParent.userId, user.id),
        eq(notifParent.channelId, communityChannel.parentChannelId),
        isNotNull(notifParent.channelId),
      ),
    )
    .leftJoin(
      notifSrv,
      and(
        eq(notifSrv.userId, user.id),
        eq(notifSrv.serverId, effectiveServerExpr),
        isNotNull(notifSrv.serverId),
        isNull(notifSrv.channelId),
      ),
    );
  return readablePlan.apply(baseQuery).where(and(eq(communityMessage.id, messageId), isNull(user.deletedAt)));
}

export function mapNotificationEligibilityRows(
  rows: ReadonlyArray<{
    userId: string;
    isBot?: boolean | null;
    currentLevel: NotificationLevelValue;
    hasAttention: boolean;
    isUnread: boolean;
    isReadable: boolean;
  }>,
): Map<string, NotificationEligibilityState> {
  const result = new Map<string, NotificationEligibilityState>();
  for (const row of rows) {
    result.set(row.userId, {
      currentLevel: row.currentLevel,
      hasAttention: Boolean(row.hasAttention),
      isUnread: Boolean(row.isUnread),
      isReadable: Boolean(row.isReadable),
      ...(row.isBot !== undefined ? { isBot: Boolean(row.isBot) } : {}),
    });
  }
  return result;
}

/** Resolve current policy, attention, and cursor state in one batched snapshot. */
export async function resolveNotificationEligibilityForUsers(
  db: Database,
  userIds: string[],
  messageId: string,
): Promise<Map<string, NotificationEligibilityState>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Map();
  return mapNotificationEligibilityRows(await buildNotificationEligibilityQuery(db, uniqueIds, messageId));
}

/**
 * Batch notification eligibility across multiple messages in chunked `db.batch()`
 * round trips, reusing `buildNotificationEligibilityQuery` with zero SQL duplication.
 */
export async function resolveNotificationEligibilityBatch(
  db: Database,
  requests: ReadonlyArray<{ messageId: string; userIds: readonly string[] }>,
): Promise<Map<string, Map<string, NotificationEligibilityState>>> {
  const usersByMessage = new Map<string, Set<string>>();
  for (const req of requests) {
    if (!req.messageId) continue;
    let set = usersByMessage.get(req.messageId);
    for (const uid of req.userIds) {
      if (!uid) continue;
      if (!set) {
        set = new Set();
        usersByMessage.set(req.messageId, set);
      }
      set.add(uid);
    }
  }
  const entries = [...usersByMessage.entries()].map(([messageId, ids]) => ({
    messageId,
    userIds: [...ids],
  }));
  const out = new Map<string, Map<string, NotificationEligibilityState>>();
  if (entries.length === 0) return out;
  if (entries.length === 1) {
    const only = entries[0]!;
    out.set(only.messageId, await resolveNotificationEligibilityForUsers(db, only.userIds, only.messageId));
    return out;
  }
  const results = (await runChunkedBatchDynamic(
    db,
    entries.map((entry) => buildNotificationEligibilityQuery(db, entry.userIds, entry.messageId)),
  )) as Array<Awaited<ReturnType<typeof buildNotificationEligibilityQuery>>>;
  for (let i = 0; i < entries.length; i += 1) {
    out.set(entries[i]!.messageId, mapNotificationEligibilityRows(results[i] ?? []));
  }
  return out;
}

export async function listActiveLocalMachineBotIds(
  db: Database,
  input: { machineId: string; ownerUserId?: string; excludeUserId?: string },
): Promise<string[]> {
  const bindingCond = and(
    eq(communityBotBinding.machineId, input.machineId),
    eq(communityBotBinding.isActive, true),
    ...(input.excludeUserId ? [ne(communityBotBinding.userId, input.excludeUserId)] : []),
  );
  const rows = input.ownerUserId
    ? await db
        .select({ userId: communityBotBinding.userId })
        .from(communityMachine)
        .innerJoin(communityBotBinding, eq(communityBotBinding.machineId, communityMachine.id))
        .where(and(eq(communityMachine.id, input.machineId), eq(communityMachine.userId, input.ownerUserId), bindingCond))
    : await db.select({ userId: communityBotBinding.userId }).from(communityBotBinding).where(bindingCond);
  return rows.map((row) => row.userId);
}

export async function batchResolveLocalMachineWakeCandidates(
  db: Database,
  input: {
    botUserIds: readonly string[];
    messageId: string;
    channelId: string;
    newSeq: number;
    requireThreadParticipant: boolean;
  },
) {
  const uniqueBotIds = dedupNonEmptyIds(input.botUserIds);
  if (uniqueBotIds.length === 0) {
    return {
      wakeCandidates: [] as ReturnType<typeof mapWakeCandidateRows>,
      eligibility: mapNotificationEligibilityRows([]),
      threadParticipantIds: null as Set<string> | null,
    };
  }
  const plan = createBatchPlan();
  const wakeSlot = plan.add(buildWakeCandidatesQuery(db, uniqueBotIds, input.channelId));
  const eligSlot = plan.add(buildNotificationEligibilityQuery(db, uniqueBotIds, input.messageId));
  const threadSlot = plan.addIf(input.requireThreadParticipant, () =>
    db
      .select({ userId: communityChannelMember.userId })
      .from(communityChannelMember)
      .where(
        and(
          eq(communityChannelMember.channelId, input.channelId),
          eq(communityChannelMember.relation, "notify"),
          inArray(communityChannelMember.userId, jsonTextSet(db, uniqueBotIds)),
        ),
      ),
  );
  const res = await plan.execute(db);
  const threadRows = res.get(threadSlot);
  return {
    wakeCandidates: mapWakeCandidateRows(res.get(wakeSlot), input.newSeq),
    eligibility: mapNotificationEligibilityRows(res.get(eligSlot)),
    threadParticipantIds: threadRows !== undefined ? new Set(threadRows.map((r) => r.userId)) : null,
  };
}

export async function batchResolveAudienceAndPush(
  db: Database,
  input: {
    eligibilityUserIds: readonly string[];
    notificationUserIds: readonly string[];
    messageId: string;
    channelId: string;
    newSeq: number;
    includePushTargets: boolean;
  },
) {
  const uniqueElig = dedupNonEmptyIds(input.eligibilityUserIds);
  const uniqueNotif = dedupNonEmptyIds(input.notificationUserIds);
  const plan = createBatchPlan();
  const eligSlot = plan.addIf(
    uniqueElig.length > 0,
    () => buildNotificationEligibilityQuery(db, uniqueElig, input.messageId),
    [],
  );
  const wakeSlot = plan.addIf(
    uniqueNotif.length > 0,
    () => buildWakeCandidatesQuery(db, uniqueNotif, input.channelId),
    [],
  );
  const pushSlot = plan.addIf(
    input.includePushTargets && uniqueNotif.length > 0,
    () => buildActivePushTargetsQuery(db, uniqueNotif),
  );
  const res = await plan.execute(db);
  const rawPush = res.get(pushSlot);
  return {
    eligibility: mapNotificationEligibilityRows(res.get(eligSlot)),
    wakeCandidates: mapWakeCandidateRows(res.get(wakeSlot), input.newSeq),
    ...(rawPush !== undefined ? { pushTargets: mapActivePushTargetRows(rawPush) } : {}),
  };
}
