import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import {
  communityMention,
  communityMessage,
  communityChannel,
  communityNotificationSetting,
  communityReadState,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import type { NotificationLevelValue } from "../../../constants/community";
import {
  isChannelDefaultNotificationLevel,
  resolveEffectiveNotificationLevelWithSource,
} from "../../../community/notification-level";
import { jsonTextSet } from "../json-set";
import { channelCanWriteSql, channelReadableSql } from "./channel";
import { dmPeerReadableSql } from "./dm";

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
  const settingsQuery = db
    .select({
      serverId: communityNotificationSetting.serverId,
      channelId: communityNotificationSetting.channelId,
      level: communityNotificationSetting.level,
    })
    .from(communityNotificationSetting)
    .where(eq(communityNotificationSetting.userId, userId));
  const [rows, serverDefaultRows, channelDefaultRows] = opts?.includeServerDefaults
    ? await runBatch(db, [
        settingsQuery,
        db
          .select({
            serverId: communityServer.id,
            defaultNotificationLevel: communityServer.defaultNotificationLevel,
          })
          .from(communityServerMember)
          .innerJoin(communityServer, eq(communityServer.id, communityServerMember.serverId))
          .where(eq(communityServerMember.userId, userId)),
        db
          .select({
            channelId: communityChannel.id,
            defaultNotificationLevel: communityChannel.defaultNotificationLevel,
          })
          .from(communityServerMember)
          .crossJoin(communityChannel)
          .where(
            and(
              eq(communityServerMember.userId, userId),
              eq(communityChannel.serverId, communityServerMember.serverId),
              isNull(communityChannel.parentChannelId),
              isNotNull(communityChannel.defaultNotificationLevel),
            ),
          ),
      ])
    : [await settingsQuery, [], []];
  const byChannelId = new Map<string, NotificationLevelValue>();
  const byServerId = new Map<string, NotificationLevelValue>();
  const serverDefaultByServerId = new Map<string, NotificationLevelValue>();
  const channelDefaultByChannelId = new Map<string, NotificationLevelValue>();
  for (const row of rows) {
    const level = row.level as NotificationLevelValue;
    if (row.channelId) byChannelId.set(row.channelId, level);
    else if (row.serverId) byServerId.set(row.serverId, level);
  }
  for (const row of serverDefaultRows) {
    if (row.defaultNotificationLevel === "mentions" || row.defaultNotificationLevel === "all") {
      serverDefaultByServerId.set(row.serverId, row.defaultNotificationLevel);
    }
  }
  for (const row of channelDefaultRows) {
    if (isChannelDefaultNotificationLevel(row.defaultNotificationLevel)) {
      channelDefaultByChannelId.set(row.channelId, row.defaultNotificationLevel);
    }
  }
  return {
    byChannelId,
    byServerId,
    ...(serverDefaultByServerId.size > 0 ? { serverDefaultByServerId } : {}),
    ...(channelDefaultByChannelId.size > 0 ? { channelDefaultByChannelId } : {}),
    ...(opts?.includeServerDefaults
      ? { viewerServerIds: [...new Set(serverDefaultRows.map((row) => row.serverId))] }
      : {}),
  };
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
  const settingsQuery = db
    .select({
      userId: communityNotificationSetting.userId,
      serverId: communityNotificationSetting.serverId,
      channelId: communityNotificationSetting.channelId,
      level: communityNotificationSetting.level,
    })
    .from(communityNotificationSetting)
    .where(inArray(communityNotificationSetting.userId, jsonTextSet(db, uniqueUserIds)));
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
          .where(inArray(communityServerMember.userId, jsonTextSet(db, uniqueUserIds))),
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
              inArray(communityServerMember.userId, jsonTextSet(db, uniqueUserIds)),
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
  for (const row of serverDefaultRows) {
    const lookup = result.get(row.userId);
    if (!lookup) continue;
    if (row.defaultNotificationLevel === "mentions" || row.defaultNotificationLevel === "all") {
      if (!lookup.serverDefaultByServerId) {
        lookup.serverDefaultByServerId = new Map();
      }
      lookup.serverDefaultByServerId.set(row.serverId, row.defaultNotificationLevel);
    }
  }
  for (const row of channelDefaultRows) {
    const lookup = result.get(row.userId);
    if (!lookup) continue;
    if (isChannelDefaultNotificationLevel(row.defaultNotificationLevel)) {
      if (!lookup.channelDefaultByChannelId) {
        lookup.channelDefaultByChannelId = new Map();
      }
      lookup.channelDefaultByChannelId.set(row.channelId, row.defaultNotificationLevel);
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
    type?: string | null;
  },
): NotificationLevelValue {
  const directChannelDefault = isChannelDefaultNotificationLevel(channel.defaultNotificationLevel)
    ? channel.defaultNotificationLevel
    : (lookup.channelDefaultByChannelId?.get(channel.id)
      ?? (channel.type === "work_thread" ? "mentions" : undefined));
  const parentChannelDefault = channel.parentChannelId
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
  channelType?: SQLWrapper,
) {
  return channelType
    ? sql<NotificationLevelValue>`coalesce(${defaultNotificationLevel}, case when ${channelType} = 'work_thread' then 'mentions' end)`
    : defaultNotificationLevel;
}

export function channelDefaultLevelSql(channelId: SQLWrapper) {
  return sql<NotificationLevelValue>`case
    when ${channelId} is not null then (
      select coalesce(
        notif_ch.default_notification_level,
        case when notif_ch.type = 'work_thread' then 'mentions' end
      )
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

/** Web mention badges count only attention facts not dismissed in that tab. */
export function hasUnreadAttentionSql(userId: SqlValue, messageId: SqlValue) {
  return sql<boolean>`exists(
    select 1 from ${communityMention}
    where ${communityMention.userId} = ${userId}
      and ${communityMention.messageId} = ${messageId}
      and +${communityMention.read} = 0
  )`;
}

export function policyAllowsSql(level: SQLWrapper, hasAttention: SQLWrapper) {
  return sql<boolean>`case
    when ${level} = 'all' then 1
    when ${level} = 'mentions' then ${hasAttention}
    else 0
  end`;
}

/** Current-policy attention gate shared by every unread and wake surface. */
export function notificationEligibleSql(
  userId: SqlValue,
  channel: NotificationChannelSql,
  message: NotificationMessageSql,
) {
  const attention = hasAttentionSql(userId, message.id);
  return policyAllowsSql(currentEffectiveLevelSql(userId, channel), attention);
}

export type NotificationEligibilityState = {
  currentLevel: NotificationLevelValue;
  hasAttention: boolean;
  isUnread: boolean;
  isReadable: boolean;
  isBot?: boolean;
};

/** Resolve current policy, attention, and cursor state in one batched snapshot. */
export async function resolveNotificationEligibilityForUsers(
  db: Database,
  userIds: string[],
  messageId: string,
): Promise<Map<string, NotificationEligibilityState>> {
  const result = new Map<string, NotificationEligibilityState>();
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return result;

  const channelSql = {
    id: communityChannel.id,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    defaultNotificationLevel: communityChannel.defaultNotificationLevel,
    type: communityChannel.type,
  };
  const attention = hasAttentionSql(user.id, communityMessage.id);
  const rows = await db
    .select({
      userId: user.id,
      isBot: user.isBot,
      currentLevel: currentEffectiveLevelSql(user.id, channelSql),
      hasAttention: attention,
      isUnread: sql<boolean>`${communityMessage.deletedAt} IS NULL AND COALESCE(${communityMessage.type}, 'default') != 'system' AND ${communityMessage.seq} > coalesce(${communityReadState.lastReadSeq}, 0)`,
      isReadable: and(
        channelReadableSql(user.id, {
          id: communityChannel.id,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          creatorId: communityChannel.creatorId,
        }),
        or(
          ne(communityChannel.type, "dm"),
          dmPeerReadableSql(db, user.id, communityChannel.id),
        ),
      )!,
      canWrite: channelCanWriteSql(user.id, {
        id: communityChannel.id,
        type: communityChannel.type,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
      }),
    })
    .from(user)
    .innerJoin(communityMessage, eq(communityMessage.id, messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(
      communityReadState,
      and(
        eq(communityReadState.userId, user.id),
        eq(communityReadState.channelId, communityMessage.channelId),
      ),
    )
    .where(and(inArray(user.id, jsonTextSet(db, uniqueIds)), isNull(user.deletedAt)));
  for (const row of rows) {
    const isBot = Boolean(row.isBot);
    const canWrite = row.canWrite === undefined ? true : Boolean(row.canWrite);
    const effectiveLevel: NotificationLevelValue =
      isBot && !canWrite && row.currentLevel === "all"
        ? "mentions"
        : row.currentLevel;
    result.set(row.userId, {
      currentLevel: effectiveLevel,
      hasAttention: Boolean(row.hasAttention),
      isUnread: Boolean(row.isUnread),
      isReadable: Boolean(row.isReadable),
      ...(row.isBot !== undefined ? { isBot } : {}),
    });
  }
  return result;
}
