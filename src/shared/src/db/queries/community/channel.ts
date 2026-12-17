import { buildServerRailSnapshotStatements, projectServerRailSnapshot } from "./server-rail";
import { cleanupDroppedPermissionState } from "./channel-permission-cleanup";
import {
  buildDeleteChannelPinForUserStatement,
  buildDeleteChannelPinsForChannelStatement,
  buildDeleteChannelPinsForUsersInChannelsStatement,
} from "./thread-pin";
import { sortServerRailRows } from "../../../community/server-rail";
import { aliasedTable, eq, and, asc, desc, exists, isNotNull, isNull, inArray, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityBotChannelFollow,
  communityChannel,
  communityCategory,
  communityChannelMember,
  communityFriendship,
  communityMessageMark,
  communityServer,
  communityServerMember,
  communityMessage,
} from "../../community-schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { nanoid } from "nanoid";
import { PARTICIPANT_SOURCE, type ParticipantSource } from "../../../constants/community";
import { canManageServer, visibilityIsDmParticipant, visibilityIsGroupMember } from "../../../lib/community-roles"
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  overrideRelationToPermission,
  permissionToOverrideRelation,
  resolveChannelPermission,
  type ChannelBotDefaultPermission,
  type ChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities"
import { user } from "../../schema";
import { chunk, D1_MAX_IN_PARAMS, maxRowsPerInsert, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { dmPeerReadableSql } from "./dm";
import { isActiveOwnerBot } from "./work-thread-channel";
import type { ChannelCategoryMove } from "../../../community/channel-order";

// Column selection shared by every read query.
export const CHANNEL_COLUMNS = {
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
  postingPolicy: communityChannel.postingPolicy,
  botDefaultPermission: communityChannel.botDefaultPermission,
  defaultNotificationLevel: communityChannel.defaultNotificationLevel,
  parentMessageId: communityChannel.parentMessageId,
  lastMessageAt: communityChannel.lastMessageAt,
  createdAt: communityChannel.createdAt,
} as const;

/**
 * SQL form of the canonical channel visibility rule used by
 * `getChannelForMember`/`resolveChannelAccessContext`.
 */
export function channelReadableSql(
  userId: string | SQLWrapper,
  channel: {
    id: SQLWrapper;
    type: SQLWrapper;
    serverId: SQLWrapper;
    parentChannelId: SQLWrapper;
    creatorId: SQLWrapper;
  },
  opts?: { includeUnattendedPrivateBots?: boolean },
) {
  const unattendedBotJoin = opts?.includeUnattendedPrivateBots
    ? sql``
    : sql`left join ${communityChannelMember} as readable_bot_owner_access
          on readable_bot_owner_access.channel_id = readable_anchor.id
          and readable_bot_owner_access.user_id = readable_perm_user."ownerUserId"
          and readable_bot_owner_access.relation = 'access'`;
  const unattendedBotGuard = opts?.includeUnattendedPrivateBots
    ? sql``
    : sql`and (
            (readable_anchor.server_id is null or +readable_perm_user."isBot" = 0)
            or (coalesce(readable_category.private, 0) = 0 or readable_perm_user."ownerUserId" is null)
            or (coalesce(readable_bot_owner.allow_bot_in_private_without_owner, 0) = 1 or readable_anchor.creator_id = readable_perm_user."ownerUserId")
            or readable_bot_owner_access.id is not null
          )`;
  return sql<boolean>`(
    case
      when ${channel.type} in ('dm', 'group_dm', 'work_thread') then exists(
        select 1 from community_channel as wt_ch left join "user" as wt_u on wt_u.id = ${userId}
        left join ${communityChannelMember} as wt_m on wt_m.channel_id = wt_ch.id and wt_m.user_id = wt_u.id and wt_m.relation = 'access'
        left join community_bot_binding as wt_b on wt_b.user_id = wt_u.id
        where wt_ch.id = ${channel.id} and wt_u.id is not null
          and ((wt_ch.type = 'work_thread' and wt_ch.creator_id = wt_u.id and wt_u."deletedAt" is null) or (wt_m.channel_id is not null and (wt_ch.type <> 'work_thread' or (+wt_u."isBot" = 1 and wt_u."ownerUserId" = wt_ch.creator_id and wt_u."deletedAt" is null and wt_b.is_active = 1))))
      )
      else exists(
        select 1
        from community_channel as readable_anchor
        left join community_category as readable_category
          on readable_category.id = readable_anchor.category_id
        left join "user" as readable_perm_user
          on readable_perm_user.id = ${userId}
        left join ${communityServerMember} as readable_self_member
          on readable_self_member.server_id = coalesce(${channel.serverId}, readable_anchor.server_id)
          and readable_self_member.user_id = ${userId}
        left join ${communityChannelMember} as readable_self_access
          on readable_self_access.channel_id = readable_anchor.id
          and readable_self_access.user_id = ${userId}
          and readable_self_access.relation = 'access'
        left join ${communityChannelMember} as readable_self_perm_none
          on readable_self_perm_none.channel_id = readable_anchor.id
          and readable_self_perm_none.user_id = readable_perm_user.id
          and readable_self_perm_none.relation = 'perm_none'
        left join ${communityChannelMember} as readable_self_poster
          on readable_self_poster.channel_id = readable_anchor.id
          and readable_self_poster.user_id = readable_perm_user.id
          and readable_self_poster.relation = 'poster'
        left join ${communityChannelMember} as readable_self_perm_read
          on readable_self_perm_read.channel_id = readable_anchor.id
          and readable_self_perm_read.user_id = readable_perm_user.id
          and readable_self_perm_read.relation = 'perm_read'
        left join ${communityServerMember} as readable_bot_owner
          on readable_bot_owner.server_id = readable_anchor.server_id
          and readable_bot_owner.user_id = readable_perm_user."ownerUserId"
        ${unattendedBotJoin}
        where readable_anchor.id = coalesce(${channel.parentChannelId}, ${channel.id})
          and (${channel.serverId} is null or readable_self_member.id is not null)
          and (
            (readable_anchor.server_id is not null and coalesce(readable_category.private, 0) = 0)
            or (readable_anchor.creator_id = ${userId} or readable_self_access.id is not null)
          )
          ${unattendedBotGuard}
          and (
            readable_anchor.server_id is null
            or (
              readable_perm_user.id is not null
              and (
                (+readable_perm_user."isBot" = 0 and readable_self_member.role in ('owner', 'admin'))
                or (
                  readable_self_perm_none.id is null
                  and (
                    (readable_anchor.bot_default_permission <> 'none' or +readable_perm_user."isBot" = 0)
                    or (coalesce(readable_bot_owner.hide_my_bots, 1) = 1 or readable_self_poster.id is not null or readable_self_perm_read.id is not null)
                  )
                )
              )
            )
          )
      )
    end
  )`;
}

/**
 * SQL form of effective `permission !== 'none'` on a top-level server channel
 * without excluding unjoined private channels (preserves 403 vs 404 distinction
 * for channel-ref lookups).
 */
function channelNotPermissionNoneSql(
  userId: string | SQLWrapper,
  channel: {
    id: SQLWrapper;
    serverId: SQLWrapper;
    botDefaultPermission: SQLWrapper;
  },
) {
  return sql<boolean>`(
    ${channel.serverId} is null
    or exists(
      select 1
      from "user" as ref_perm_user
      left join ${communityServerMember} as ref_bot_owner
        on ref_bot_owner.server_id = ${channel.serverId}
        and ref_bot_owner.user_id = ref_perm_user."ownerUserId"
      where ref_perm_user.id = ${userId}
        and (
          (
            +ref_perm_user."isBot" = 0
            and exists(
              select 1 from ${communityServerMember}
              where ${communityServerMember.serverId} = ${channel.serverId}
                and ${communityServerMember.userId} = ref_perm_user.id
                and ${communityServerMember.role} in ('owner', 'admin')
            )
          )
          or (
            not exists(
              select 1 from ${communityChannelMember}
              where ${communityChannelMember.channelId} = ${channel.id}
                and ${communityChannelMember.userId} = ref_perm_user.id
                and ${communityChannelMember.relation} = 'perm_none'
            )
            and (
              ${channel.botDefaultPermission} <> 'none'
              or +ref_perm_user."isBot" = 0
              or coalesce(ref_bot_owner.hide_my_bots, 1) = 1
              or exists(
                select 1 from ${communityChannelMember}
                where ${communityChannelMember.channelId} = ${channel.id}
                  and ${communityChannelMember.userId} = ref_perm_user.id
                  and ${communityChannelMember.relation} in ('poster', 'perm_read')
              )
            )
          )
        )
    )
  )`;
}

/**
 * SQL form of effective `permission === 'write'` on a channel's anchor.
 * Assumes `channelReadableSql` (membership/private access + not `none`) is checked alongside it.
 */
export function channelCanWriteSql(
  userId: string | SQLWrapper,
  channel: {
    id: SQLWrapper;
    type: SQLWrapper;
    serverId: SQLWrapper;
    parentChannelId: SQLWrapper;
  },
) {
  return sql<boolean>`(
    case
      when ${channel.type} in ('dm', 'group_dm', 'work_thread') then 1
      else exists(
        select 1
        from community_channel as writable_anchor
        where writable_anchor.id = coalesce(${channel.parentChannelId}, ${channel.id})
          and (
            writable_anchor.server_id is null
            or exists(
              select 1
              from "user" as writable_perm_user
              left join ${communityServerMember} as writable_bot_owner
                on writable_bot_owner.server_id = writable_anchor.server_id
                and writable_bot_owner.user_id = writable_perm_user."ownerUserId"
              where writable_perm_user.id = ${userId}
                and (
                  (
                    +writable_perm_user."isBot" = 0
                    and exists(
                      select 1 from ${communityServerMember}
                      where ${communityServerMember.serverId} = writable_anchor.server_id
                        and ${communityServerMember.userId} = writable_perm_user.id
                        and ${communityServerMember.role} in ('owner', 'admin')
                    )
                  )
                  or exists(
                    select 1 from ${communityChannelMember}
                    where ${communityChannelMember.channelId} = writable_anchor.id
                      and ${communityChannelMember.userId} = writable_perm_user.id
                      and ${communityChannelMember.relation} = 'poster'
                  )
                  or (
                    not exists(
                      select 1 from ${communityChannelMember}
                      where ${communityChannelMember.channelId} = writable_anchor.id
                        and ${communityChannelMember.userId} = writable_perm_user.id
                        and ${communityChannelMember.relation} in ('perm_read', 'perm_none')
                    )
                    and writable_anchor.posting_policy <> 'admins_only'
                    and (
                      writable_anchor.bot_default_permission = 'write'
                      or +writable_perm_user."isBot" = 0
                      or coalesce(writable_bot_owner.hide_my_bots, 1) = 1
                    )
                  )
                )
            )
          )
      )
    end
  )`;
}


export async function listReadableChannelsForUser(
  db: Database,
  userId: string,
  channelIds: readonly string[],
) {
  const ids = [...new Set(channelIds)];
  const batches = chunk(ids, D1_MAX_IN_PARAMS).map((part) => db
    .select({
      id: communityChannel.id,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
    })
    .from(communityChannel)
    .where(and(
      inArray(communityChannel.id, part),
      messageChannelReadableSql(db, userId, CHANNEL_COLUMNS),
    )));
  return (await Promise.all(batches)).flat();
}

export function messageChannelReadableSql(
  db: Database,
  userId: string,
  channel: Parameters<typeof channelReadableSql>[1],
) {
  return and(channelReadableSql(userId, channel),
    or(ne(channel.type, "dm"), dmPeerReadableSql(db, userId, channel.id)))!;
}

export async function listReadableMessageChannelsForUser(db: Database, userId: string, channelIds: readonly string[]) {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return [];
  return db.select(CHANNEL_COLUMNS).from(communityChannel).where(and(
    inArray(communityChannel.id, jsonTextSet(db, ids)),
    messageChannelReadableSql(db, userId, CHANNEL_COLUMNS),
  ));
}

export async function getReadableMessageChannelId(
  db: Database,
  userId: string,
  messageId: string,
): Promise<string | null> {
  const rows = await db.select({ channelId: communityChannel.id })
    .from(communityMessage)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(eq(communityMessage.id, messageId), messageChannelReadableSql(db, userId, CHANNEL_COLUMNS)))
    .limit(1);
  return rows[0]?.channelId ?? null;
}

export async function filterChannelReadableUserIds(
  db: Database,
  channelId: string,
  userIds: readonly string[],
  opts?: { includeUnattendedPrivateBots?: boolean },
): Promise<string[]> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ userId: user.id })
    .from(communityChannel)
    .innerJoin(user, inArray(user.id, jsonTextSet(db, ids)))
    .where(and(
      eq(communityChannel.id, channelId),
      channelReadableSql(user.id, CHANNEL_COLUMNS, opts),
    ));
  const readable = new Set(rows.map((row) => row.userId));
  return ids.filter((id) => readable.has(id));
}


export async function filterChannelBulkWakeUserIds(
  db: Database,
  channelId: string,
  userIds: readonly string[],
): Promise<string[]> {
  const ids = [...new Set(userIds.filter((id) => id.length > 0))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ userId: user.id })
    .from(communityChannel)
    .innerJoin(user, inArray(user.id, jsonTextSet(db, ids)))
    .where(
      and(
        eq(communityChannel.id, channelId),
        channelReadableSql(user.id, CHANNEL_COLUMNS),
        or(
          sql`+${user.isBot} = 0`,
          channelCanWriteSql(user.id, CHANNEL_COLUMNS),
        ),
      ),
    );
  const eligible = new Set(rows.map((row) => row.userId));
  return ids.filter((id) => eligible.has(id));
}

export async function canUserWriteChannel(
  db: Database,
  channelId: string,
  userId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(
      and(
        eq(communityChannel.id, channelId),
        channelReadableSql(userId, CHANNEL_COLUMNS),
        channelCanWriteSql(userId, CHANNEL_COLUMNS),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function createChannel(
  db: Database,
  data: {
    serverId: string | null;
    categoryId?: string | null;
    name: string;
    type?: string;
    topic?: string;
    postingPolicy?: string; botDefaultPermission?: string; defaultNotificationLevel?: string | null;
    parentChannelId?: string | null;
    creatorId?: string | null;
    parentMessageId?: string | null;
    initialParticipants?: { userId: string; source: ParticipantSource }[];
  }
) {
  const id = nanoid();
  const insert = db
    .insert(communityChannel)
    .values({
      id,
      serverId: data.serverId,
      categoryId: data.categoryId || null,
      name: data.name,
      type: data.type ?? "text",
      topic: data.topic ?? "",
      ...(data.postingPolicy ? { postingPolicy: data.postingPolicy } : {}),
      ...(data.botDefaultPermission ? { botDefaultPermission: data.botDefaultPermission } : {}),
      ...(data.defaultNotificationLevel !== undefined ? { defaultNotificationLevel: data.defaultNotificationLevel } : {}),
      parentChannelId: data.parentChannelId ?? null,
      creatorId: data.creatorId ?? null,
      parentMessageId: data.parentMessageId ?? null,
    })
    .returning();
  const participants = data.initialParticipants ?? [];
  if (participants.length === 0) return (await insert)[0]!;
  if (data.type !== "thread") throw new Error("initial participants require a thread");
  const seeds = chunk(participants, maxRowsPerInsert(7)).map((batch) => db
    .insert(communityChannelMember)
    .values(batch.map((row) => ({ channelId: id, userId: row.userId, relation: "notify", source: row.source })))
    .onConflictDoNothing({ target: [communityChannelMember.channelId, communityChannelMember.userId, communityChannelMember.relation] }));
  const [rows] = await db.batch([insert, ...seeds]);
  return rows[0]!;
}

export async function getChannel(db: Database, channelId: string) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(eq(communityChannel.id, channelId));
  const row = rows[0];
  return row ? row : null;
}

// Just the `type` of a channel ("text" | "forum" | "thread" | "dm" | null). A
// one-column probe for hot paths that only need to branch by type (e.g.
// fan-out routing a thread to its participant set). Returns null when the
// channel doesn't exist.
export async function getChannelType(
  db: Database,
  channelId: string
): Promise<string | null> {
  const rows = await db
    .select({ type: communityChannel.type })
    .from(communityChannel)
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  return rows[0]?.type ?? null;
}

/**
 * Fetch a channel scoped to what `userId` may READ/POST — the read/post gate
 * used by every message-scoped route. Server membership is the base gate
 * (inner join); on top of that a channel in a PRIVATE category (or a thread
 * whose parent anchor is private) resolves only for a server admin/owner, the
 * anchor's creator, or a user with a `community_channel_member` row on the
 * anchor. Public/uncategorized channels resolve for any server member. Returns
 * null when the caller can't see it. Scope-first (AGENTS.md): the visibility
 * predicate is in SQL, not a post-fetch check.
 */
export async function getChannelForMember(db: Database, channelId: string, userId: string) {
  const [channel] = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(and(eq(communityChannel.id, channelId), channelReadableSql(userId, CHANNEL_COLUMNS)))
    .limit(1);
  return channel ?? null;
}

export type MessageSurfaceAccessContext = {
  channel: NonNullable<Awaited<ReturnType<typeof getChannel>>>;
  parentChannel: NonNullable<Awaited<ReturnType<typeof getChannel>>> | null;
  serverMemberId: string | null; serverMemberRole: string | null;
  parentExists: boolean; parentServerId: string | null; parentCreatorId: string | null;
  parentPostingPolicy: string | null; parentBotDefaultPermission: string | null;
  anchorCategoryPrivate: boolean; hasAnchorAccess: boolean; isAllowedPoster: boolean;
  permissionOverride: ChannelPermissionOverrideRelation | null; isBot: boolean;
  dmOtherUserId: string | null; dmBlocked: boolean; dmAreFriends: boolean;
};

/**
 * Single-query access context for message-surface read and communication gates
 * (`requireMessageSurfaceAccess`, `requireMessageSurfaceCommunicationAccess`,
 * `requireDMAccess`, `requireDMCommunicationAccess`).
 *
 * Fetches the channel row, server membership role, parent anchor metadata and
 * `posting_policy`, anchor category privacy, access-member row, and (for DMs)
 * peer identity, block status, and optionally accepted/own-bot friendship in
 * one D1 round-trip using bounded PK and unique/indexed seeks.
 */
export async function getMessageSurfaceAccessContext(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { includeCommunicationChecks?: boolean },
): Promise<MessageSurfaceAccessContext | null> {
  const parentChannel = aliasedTable(communityChannel, "surface_parent");
  const anchorCategory = alias(communityCategory, "surface_anchor_category");
  const serverMember = alias(communityServerMember, "surface_server_member");
  const selfAccess = alias(communityChannelMember, "surface_self_access");
  const selfUser = alias(user, "surface_self_user");
  const botOwnerMember = alias(communityServerMember, "surface_bot_owner_member");
  const botOwnerAccess = alias(communityChannelMember, "surface_bot_owner_access");
  const dmPeer = alias(communityChannelMember, "surface_dm_peer");
  const blockFwd = alias(communityFriendship, "surface_block_fwd");
  const blockRev = alias(communityFriendship, "surface_block_rev");

  const anchorCategoryIdExpr = sql`CASE WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN ${parentChannel.categoryId} ELSE ${communityChannel.categoryId} END`;
  const anchorChannelIdExpr = sql`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;

  const hasBlockForward = exists(
    db
      .select({ one: sql<number>`1` })
      .from(blockFwd)
      .where(
        and(
          sql`+${blockFwd.requesterId} = ${userId}`,
          eq(blockFwd.status, "blocked"),
          eq(blockFwd.addresseeId, dmPeer.userId),
        ),
      ),
  );
  const hasBlockReverse = exists(
    db
      .select({ one: sql<number>`1` })
      .from(blockRev)
      .where(
        and(
          eq(blockRev.requesterId, dmPeer.userId),
          eq(blockRev.status, "blocked"),
          eq(blockRev.addresseeId, userId),
        ),
      ),
  );
  const dmBlockedExpr = sql<number>`CASE WHEN ${communityChannel.type} = 'dm' AND ${dmPeer.userId} IS NOT NULL THEN (${hasBlockForward} OR ${hasBlockReverse}) ELSE 0 END`;

  const parentChannelColumns = {
    id: parentChannel.id, serverId: parentChannel.serverId, categoryId: parentChannel.categoryId, name: parentChannel.name,
    type: parentChannel.type, topic: parentChannel.topic, position: parentChannel.position, parentChannelId: parentChannel.parentChannelId,
    creatorId: parentChannel.creatorId, messageCount: parentChannel.messageCount, archived: parentChannel.archived,
    postingPolicy: parentChannel.postingPolicy, botDefaultPermission: parentChannel.botDefaultPermission, defaultNotificationLevel: parentChannel.defaultNotificationLevel,
    parentMessageId: parentChannel.parentMessageId, lastMessageAt: parentChannel.lastMessageAt, createdAt: parentChannel.createdAt,
  } as const;

  const baseSelection = {
    channel: CHANNEL_COLUMNS,
    parentChannel: parentChannelColumns,
    serverMemberId: serverMember.id,
    serverMemberRole: serverMember.role,
    parentId: parentChannel.id,
    parentServerId: parentChannel.serverId,
    parentCreatorId: parentChannel.creatorId,
    parentPostingPolicy: parentChannel.postingPolicy,
    parentBotDefaultPermission: parentChannel.botDefaultPermission,
    anchorCategoryPrivate: anchorCategory.private,
    selfAccessId: selfAccess.id,
    selfPermRelation: sql<string | null>`(
      select ${communityChannelMember.relation} from ${communityChannelMember}
      where ${communityChannelMember.channelId} = ${anchorChannelIdExpr}
        and ${communityChannelMember.userId} = ${userId}
        and ${communityChannelMember.relation} in ('poster', 'perm_read', 'perm_none')
      order by case ${communityChannelMember.relation} when 'perm_none' then 0 when 'perm_read' then 1 else 2 end
      limit 1
    )`,
    selfIsBot: selfUser.isBot,
    selfOwnerUserId: selfUser.ownerUserId,
    botOwnerHideMyBots: botOwnerMember.hideMyBots,
    botOwnerAllowInPrivate: botOwnerMember.allowBotInPrivateWithoutOwner,
    botOwnerAccessId: sql<string | null>`${botOwnerAccess.id}`.as("surface_bot_owner_access_id"),
    dmOtherUserId: dmPeer.userId,
    dmBlocked: dmBlockedExpr,
  };

  type SurfaceRow = {
    channel: MessageSurfaceAccessContext["channel"] | null;
    parentChannel: MessageSurfaceAccessContext["channel"] | null;
    serverMemberId: string | null; serverMemberRole: string | null;
    parentId: string | null; parentServerId: string | null; parentCreatorId: string | null;
    parentPostingPolicy: string | null; parentBotDefaultPermission: string | null;
    anchorCategoryPrivate: number | null; selfAccessId: string | null; selfPermRelation: string | null;
    selfIsBot: boolean | null; selfOwnerUserId: string | null;
    botOwnerHideMyBots: boolean | null; botOwnerAllowInPrivate: boolean | null; botOwnerAccessId: string | null;
    dmOtherUserId: string | null; dmBlocked: number;
  };
  const projectSurfaceRow = (row: SurfaceRow | undefined, dmAreFriends: boolean): MessageSurfaceAccessContext | null => {
    if (!row || !row.channel) return null;
    const permissionOverride = isChannelPermissionOverrideRelation(row.selfPermRelation) ? row.selfPermRelation : null;
    const anchorCreatorId = row.parentId !== null ? row.parentCreatorId : row.channel.creatorId;
    const isUnattendedPrivateBot = Boolean(row.selfIsBot) && Boolean(row.channel.serverId) && Boolean(row.anchorCategoryPrivate)
      && Boolean(row.selfOwnerUserId) && row.botOwnerAllowInPrivate !== true && anchorCreatorId !== row.selfOwnerUserId && row.botOwnerAccessId === null;
    const effectiveIsBot = Boolean(row.selfIsBot) && (!row.channel.serverId || row.botOwnerHideMyBots === false);
    return {
      channel: row.channel, parentChannel: row.parentId !== null ? row.parentChannel : null,
      serverMemberId: row.serverMemberId, serverMemberRole: row.serverMemberRole,
      parentExists: row.parentId !== null, parentServerId: row.parentServerId, parentCreatorId: row.parentCreatorId,
      parentPostingPolicy: row.parentPostingPolicy, parentBotDefaultPermission: row.parentBotDefaultPermission,
      anchorCategoryPrivate: Boolean(row.anchorCategoryPrivate),
      hasAnchorAccess: row.selfAccessId !== null && !isUnattendedPrivateBot,
      isAllowedPoster: permissionOverride === "poster", permissionOverride, isBot: effectiveIsBot,
      dmOtherUserId: row.dmOtherUserId, dmBlocked: Boolean(row.dmBlocked), dmAreFriends,
    };
  };

  if (!opts?.includeCommunicationChecks) {
    const [row] = await db
      .select(baseSelection)
      .from(communityChannel)
      .leftJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
      .leftJoin(anchorCategory, eq(anchorCategory.id, anchorCategoryIdExpr))
      .leftJoin(serverMember, and(eq(serverMember.serverId, communityChannel.serverId), eq(serverMember.userId, userId)))
      .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorChannelIdExpr), eq(selfAccess.userId, userId), eq(selfAccess.relation, "access")))
      .leftJoin(selfUser, eq(selfUser.id, userId))
      .leftJoin(botOwnerMember, and(eq(botOwnerMember.serverId, communityChannel.serverId), eq(botOwnerMember.userId, selfUser.ownerUserId)))
      .leftJoin(botOwnerAccess, and(eq(botOwnerAccess.channelId, anchorChannelIdExpr), eq(botOwnerAccess.userId, selfUser.ownerUserId), eq(botOwnerAccess.relation, "access")))
      .leftJoin(dmPeer, and(eq(communityChannel.type, "dm"), eq(dmPeer.channelId, communityChannel.id), eq(dmPeer.relation, "access"), ne(dmPeer.userId, userId)))
      .where(eq(communityChannel.id, channelId))
      .limit(1);
    return projectSurfaceRow(row, false);
  }

  const peerUser = alias(user, "surface_peer_user");
  const friendFwd = alias(communityFriendship, "surface_friend_fwd");
  const friendRev = alias(communityFriendship, "surface_friend_rev");
  const hasAcceptedForward = exists(
    db.select({ one: sql<number>`1` }).from(friendFwd).where(and(sql`+${friendFwd.requesterId} = ${userId}`, eq(friendFwd.status, "accepted"), eq(friendFwd.addresseeId, dmPeer.userId))),
  );
  const hasAcceptedReverse = exists(
    db.select({ one: sql<number>`1` }).from(friendRev).where(and(eq(friendRev.requesterId, dmPeer.userId), eq(friendRev.status, "accepted"), eq(friendRev.addresseeId, userId))),
  );
  const dmAcceptedFriendExpr = sql<number>`CASE WHEN ${communityChannel.type} = 'dm' AND ${dmPeer.userId} IS NOT NULL THEN (${hasAcceptedForward} OR ${hasAcceptedReverse}) ELSE 0 END`;

  const [row] = await db
    .select({ ...baseSelection, peerIsBot: peerUser.isBot, peerOwnerUserId: peerUser.ownerUserId, dmAcceptedFriend: dmAcceptedFriendExpr })
    .from(communityChannel)
    .leftJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
    .leftJoin(anchorCategory, eq(anchorCategory.id, anchorCategoryIdExpr))
    .leftJoin(serverMember, and(eq(serverMember.serverId, communityChannel.serverId), eq(serverMember.userId, userId)))
    .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorChannelIdExpr), eq(selfAccess.userId, userId), eq(selfAccess.relation, "access")))
    .leftJoin(dmPeer, and(eq(communityChannel.type, "dm"), eq(dmPeer.channelId, communityChannel.id), eq(dmPeer.relation, "access"), ne(dmPeer.userId, userId)))
    .leftJoin(selfUser, eq(selfUser.id, userId))
    .leftJoin(botOwnerMember, and(eq(botOwnerMember.serverId, communityChannel.serverId), eq(botOwnerMember.userId, selfUser.ownerUserId)))
    .leftJoin(botOwnerAccess, and(eq(botOwnerAccess.channelId, anchorChannelIdExpr), eq(botOwnerAccess.userId, selfUser.ownerUserId), eq(botOwnerAccess.relation, "access")))
    .leftJoin(peerUser, and(eq(communityChannel.type, "dm"), eq(peerUser.id, dmPeer.userId)))
    .where(eq(communityChannel.id, channelId))
    .limit(1);

  if (!row || !row.channel) return null;
  const isOwnBotPair = row.dmOtherUserId !== null && (
    (Boolean(row.selfIsBot) && row.selfOwnerUserId === row.dmOtherUserId)
    || (Boolean(row.peerIsBot) && row.peerOwnerUserId === userId)
  );
  return projectSurfaceRow(row, isOwnBotPair || Boolean(row.dmAcceptedFriend));
}

export async function updateChannel(
  db: Database,
  channelId: string,
  data: {
    name?: string | null;
    topic?: string;
    categoryId?: string | null;
    archived?: number;
    postingPolicy?: string; botDefaultPermission?: string; defaultNotificationLevel?: string | null;
    lastMessageAt?: string;
    messageCount?: number;
  }
) {
  const updateStmt = db
    .update(communityChannel)
    .set(data)
    .where(eq(communityChannel.id, channelId))
    .returning();
  if (data.archived === 1) {
    const results = (await db.batch([
      updateStmt,
      buildDeleteChannelPinsForChannelStatement(db, channelId),
    ] as any)) as any[];
    return (results[0] as Array<typeof communityChannel.$inferSelect>)[0] ?? null;
  }
  const rows = await updateStmt;
  return rows[0] ?? null;
}

export async function listServerChannels(db: Database, serverId: string) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(and(eq(communityChannel.serverId, serverId), isNull(communityChannel.parentChannelId)))
    .orderBy(asc(communityChannel.position));
  return rows;
}

export { listServerChannelDirectoryForAdmin } from "./channel-admin-directory";

/**
 * `resolveTargetForMember`'s channel-name resolver: matches by NAME only,
 * scoped to top-level channels (`parentChannelId IS NULL`) — mirrors the
 * DB partial-unique index `idx_channel_server_name` from migration 0057.
 *
 * Ids are NOT accepted from agent surfaces. Agents address channels via
 * the canonical ref grammar (`/server/channel`, `/server/channel/#seq`);
 * ids are a `/c` UI internal. Child threads must be reached
 * through their parent + `#seq`, never by direct name or id here.
 *
 * The returned array is length 0 or 1: the WHERE clause narrows to a single
 * `(serverId, name)` slot within the top-level partition, and the partial
 * unique index `idx_channel_server_name` (migration 0057) guarantees that
 * slot holds at most one row. The caller returns `channel not found` on
 * empty and passes the single row through otherwise. Visibility-scoped to
 * `userId`'s server membership.
 */
export async function resolveChannelByNameForMember(
  db: Database,
  serverId: string,
  userId: string,
  name: string
) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, userId)
      )
    )
    .where(
      and(
        eq(communityChannel.serverId, serverId),
        eq(communityChannel.name, name),
        isNull(communityChannel.parentChannelId),
        channelNotPermissionNoneSql(userId, CHANNEL_COLUMNS),
      )
    );
  return rows;
}

export async function resolveTopLevelChannelsForRefBatch(
  db: Database,
  serverId: string,
  userId: string,
  names: readonly string[],
) {
  const uniqueNames = [...new Set(names)];
  if (uniqueNames.length === 0) return [];
  const rows = (
    await Promise.all(
      chunk(uniqueNames, D1_MAX_IN_PARAMS - 12).map((batch) =>
        db
          .select({
            channel: CHANNEL_COLUMNS,
            categoryPrivate: communityCategory.private,
            accessMemberId: communityChannelMember.id,
          })
          .from(communityChannel)
          .innerJoin(
            communityServerMember,
            and(
              eq(communityServerMember.serverId, communityChannel.serverId),
              eq(communityServerMember.userId, userId),
            ),
          )
          .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
          .leftJoin(
            communityChannelMember,
            and(
              eq(communityChannelMember.channelId, communityChannel.id),
              eq(communityChannelMember.userId, userId),
              eq(communityChannelMember.relation, "access"),
            ),
          )
          .where(
            and(
              eq(communityChannel.serverId, serverId),
              inArray(communityChannel.name, batch),
              isNull(communityChannel.parentChannelId),
              channelNotPermissionNoneSql(userId, CHANNEL_COLUMNS),
            ),
          ),
      ),
    )
  ).flat();
  return rows.map((row) => ({
    channel: row.channel,
    isPrivate: (row.categoryPrivate ?? 0) === 1,
    isCreator: row.channel.creatorId === userId,
    isChannelMember: row.accessMemberId !== null,
  }));
}

/**
 * Top-level channels (no threads — `parentChannelId IS NULL`, mirroring
 * `listServerChannels`) a viewer can see via `listChannels`, scoped to server
 * membership AND private-channel visibility: a channel in a PRIVATE category is
 * only returned if the viewer is an admin, the channel's creator, or has a
 * `community_channel_member` row for it. Public/uncategorized channels are
 * visible to any server member. This is the human-tree rule
 * (`listServerChannelsForViewer`) applied to the bot/agent surface.
 */
export async function listChannelsForMember(db: Database, serverId: string, userId: string) {
  const member = await db
    .select({ role: communityServerMember.role })
    .from(communityServerMember)
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, userId)
      )
    )
    .limit(1);
  if (member.length === 0) return [];
  return listServerChannelsForViewer(db, serverId, userId);
}

/**
 * Look up an existing thread channel by its `(parentChannelId,
 * parentMessageId)` pair — the partial UNIQUE index this pair is enforced
 * against (migration 0052). Used by `resolveTargetForMember`'s thread
 * resolution (debt #10) both for the initial lookup and, on a
 * `createThreadChannel` unique-conflict, to fetch the concurrent winner.
 */
export async function getThreadChannelByParentMessage(
  db: Database,
  parentChannelId: string,
  parentMessageId: string
) {
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(
      and(
        eq(communityChannel.parentChannelId, parentChannelId),
        eq(communityChannel.parentMessageId, parentMessageId)
      )
    );
  const row = rows[0];
  return row ? row : null;
}

export const DEFAULT_CHILD_CHANNELS_LIMIT = 100;
export const MAX_CHILD_CHANNELS_LIMIT = 200;
export type ChildChannelCursor = { activityAt: string; id: string };

export async function listChildChannels(
  db: Database,
  parentChannelId: string,
  opts?: { archived?: boolean; type?: string; limit?: number; cursor?: ChildChannelCursor }
) {
  const activityAt = sql<string>`coalesce(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`;
  const conditions = [
    eq(communityChannel.parentChannelId, parentChannelId),
    // Explicit IS NOT NULL literal so Cloudflare D1 (no STAT4) matches partial
    // expression index `idx_channel_parent_activity`.
    isNotNull(communityChannel.parentChannelId),
  ];
  if (opts?.archived !== undefined) {
    conditions.push(eq(communityChannel.archived, opts.archived ? 1 : 0));
  }
  if (opts?.type) {
    conditions.push(eq(communityChannel.type, opts.type));
  }
  if (opts?.cursor) {
    conditions.push(
      lte(activityAt, opts.cursor.activityAt),
      or(
        lt(activityAt, opts.cursor.activityAt),
        and(
          eq(activityAt, opts.cursor.activityAt),
          lt(communityChannel.id, opts.cursor.id),
        ),
      )!,
    );
  }
  const rawLimit = opts?.limit ?? DEFAULT_CHILD_CHANNELS_LIMIT;
  const limit = Math.max(1, Math.min(rawLimit, MAX_CHILD_CHANNELS_LIMIT + 1));
  const rows = await db
    .select(CHANNEL_COLUMNS)
    .from(communityChannel)
    .where(and(...conditions))
    .orderBy(desc(activityAt), desc(communityChannel.id))
    .limit(limit);
  return rows;
}

export async function listChildChannelsByParentMessageIds(
  db: Database,
  parentChannelId: string,
  parentMessageIds: string[],
  type: string | null = "thread",
) {
  return queryInChunks(parentMessageIds, D1_MAX_IN_PARAMS - 2, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(and(
        eq(communityChannel.parentChannelId, parentChannelId),
        type === null ? undefined : eq(communityChannel.type, type),
        inArray(communityChannel.parentMessageId, ids),
      ))
      .orderBy(...(type === null ? [desc(communityChannel.lastMessageAt)] : []))
  );
}

export async function reorderChannels(
  db: Database,
  serverId: string,
  channelIds: string[],
  move?: ChannelCategoryMove,
) {
  const statements = channelIds.map((id, index) =>
    db
      .update(communityChannel)
      .set({ position: index, ...(move?.channelId === id ? { categoryId: move.categoryId } : {}) })
      .where(and(eq(communityChannel.serverId, serverId), eq(communityChannel.id, id), isNull(communityChannel.parentChannelId)))
  );
  if (statements.length > 0) {
    await db.batch(statements as [typeof statements[0], ...typeof statements]);
  }
}

export async function getServerRootChannelsByIds(db: Database, serverId: string, channelIds: string[]) {
  return db.select(CHANNEL_COLUMNS).from(communityChannel).where(and(
    // Unary `+` keeps SQLite on PK `id IN (...)` instead of scanning `server_id` or `parent_channel_id IS NULL`.
    sql`+${communityChannel.serverId} = ${serverId}`, sql`+${communityChannel.parentChannelId} IS NULL`,
    inArray(communityChannel.id, jsonTextSet(db, channelIds)),
  ));
}

export async function listChannelMembershipsForUserInChannels(db: Database, userId: string, channelIds: string[]) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS, (ids) =>
    db.select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId, relation: communityChannelMember.relation, source: communityChannelMember.source })
      .from(communityChannelMember).where(and(
        eq(communityChannelMember.userId, userId),
        sql`${communityChannelMember.relation} IN ('access', 'notify')`,
        inArray(communityChannelMember.channelId, ids),
      ))
  );
}

export async function getChannelsByIds(db: Database, channelIds: string[]) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(inArray(communityChannel.id, ids))
  );
}

export async function getDirectChildThreadsByIds(
  db: Database,
  parentChannelId: string,
  channelIds: string[]
) {
  return queryInChunks(channelIds, D1_MAX_IN_PARAMS - 2, (ids) =>
    db
      .select(CHANNEL_COLUMNS)
      .from(communityChannel)
      .where(and(
        inArray(communityChannel.id, ids),
        // Unary `+` keeps SQLite on PK `id IN (...)` instead of scanning `idx_channel_parent`.
        sql`+${communityChannel.parentChannelId} = ${parentChannelId}`,
        eq(communityChannel.type, "thread")
      ))
  );
}

// ---------------------------------------------------------------------------
// Private-channel membership and visibility.
// ---------------------------------------------------------------------------

export type ChannelScopeDescriptor = {
  id: string;
  type: string;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  anchorId: string;
  anchorCreatorId: string | null;
  anchorBotDefaultPermission: string;
  isPrivate: boolean;
};

/**
 * Single-query scope metadata for a channel or thread: resolves the target's
 * type/server/parent/creator together with its privacy anchor's creator,
 * `bot_default_permission`, and category privacy flag in one SQL round-trip.
 */
export async function getChannelScopeDescriptor(
  db: Database,
  channelId: string,
): Promise<ChannelScopeDescriptor | null> {
  const anchorChannel = db
    .select({
      id: communityChannel.id,
      creatorId: communityChannel.creatorId,
      categoryId: communityChannel.categoryId,
      botDefaultPermission: communityChannel.botDefaultPermission,
    })
    .from(communityChannel)
    .as("scope_anchor");
  const rows = await db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      categoryId: communityChannel.categoryId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
      anchorId: anchorChannel.id,
      anchorCreatorId: anchorChannel.creatorId,
      anchorBotDefaultPermission: anchorChannel.botDefaultPermission,
      anchorPrivate: communityCategory.private,
    })
    .from(communityChannel)
    .leftJoin(
      anchorChannel,
      sql`${anchorChannel.id} = coalesce(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    )
    .leftJoin(communityCategory, eq(communityCategory.id, anchorChannel.categoryId))
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    serverId: row.serverId,
    categoryId: row.categoryId,
    parentChannelId: row.parentChannelId,
    creatorId: row.creatorId,
    anchorId: row.anchorId ?? row.parentChannelId ?? row.id,
    anchorCreatorId: row.anchorCreatorId ?? null,
    anchorBotDefaultPermission: row.anchorBotDefaultPermission ?? "write",
    isPrivate: (row.anchorPrivate ?? 0) === 1,
  };
}

export async function isCategoryPrivate(
  db: Database,
  categoryId: string,
): Promise<boolean> {
  const rows = await db
    .select({ private: communityCategory.private })
    .from(communityCategory)
    .where(eq(communityCategory.id, categoryId))
    .limit(1);
  return (rows[0]?.private ?? 0) === 1;
}

export async function getChannelAnchorScope(
  db: Database,
  anchorId: string,
): Promise<{ creatorId: string | null; isPrivate: boolean; botDefaultPermission: string } | null> {
  const rows = await db
    .select({
      creatorId: communityChannel.creatorId,
      private: communityCategory.private,
      botDefaultPermission: communityChannel.botDefaultPermission,
    })
    .from(communityChannel)
    .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
    .where(eq(communityChannel.id, anchorId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    creatorId: row.creatorId,
    isPrivate: (row.private ?? 0) === 1,
    botDefaultPermission: row.botDefaultPermission ?? "write",
  };
}

export { listReadableServerChannelMemberUserIds } from "./channel-posters";

/**
 * A channel is PRIVATE when its (anchor's) category has `private = 1`.
 * Uncategorized channels (`categoryId IS NULL`) and channels in public
 * categories are both PUBLIC. Climbs `parentChannelId` first so a thread
 * inherits its parent's privacy (a thread's own `categoryId` is always NULL).
 */
export async function isChannelPrivate(db: Database, channelId: string): Promise<boolean> {
  const anchorChannel = db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      categoryId: communityChannel.categoryId,
    })
    .from(communityChannel)
    .as("privacy_anchor");
  const rows = await db
    .select({
      anchorType: anchorChannel.type,
      private: communityCategory.private,
    })
    .from(communityChannel)
    .leftJoin(
      anchorChannel,
      sql`${anchorChannel.id} = coalesce(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    )
    .leftJoin(communityCategory, eq(communityCategory.id, anchorChannel.categoryId))
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  return rows[0]?.anchorType === "group_dm" || rows[0]?.anchorType === "work_thread" || (rows[0]?.private ?? 0) === 1;
}

export async function createChannelMember(
  db: Database,
  data: {
    channelId: string;
    userId: string;
    addedBy?: string | null;
    relation?: string;
    source?: string;
  }
) {
  const rows = await db
    .insert(communityChannelMember)
    .values({
      channelId: data.channelId,
      userId: data.userId,
      addedBy: data.addedBy ?? null,
      relation: data.relation ?? "access",
      source: data.source ?? PARTICIPANT_SOURCE.ADDED,
    })
    .onConflictDoNothing({
      target: [
        communityChannelMember.channelId,
        communityChannelMember.userId,
        communityChannelMember.relation,
      ],
    })
    .returning();
  return rows[0] ?? null;
}

type CreatorHandoffScope =
  | { kind: "channel"; channelId: string }
  | { kind: "channel-tree"; channelId: string }
  | { kind: "server"; serverId: string };

export function buildCreatorHandoffStatement(
  db: Database,
  scope: CreatorHandoffScope,
  removedUserIds: string[],
  extraCondition?: SQL<unknown>,
) {
  const removedUsersJson = JSON.stringify([...new Set(removedUserIds)]);
  const scopePredicate = scope.kind === "server"
    ? eq(communityChannel.serverId, scope.serverId)
    : scope.kind === "channel-tree"
      ? or(
          eq(communityChannel.id, scope.channelId),
          eq(communityChannel.parentChannelId, scope.channelId),
        )
      : eq(communityChannel.id, scope.channelId);
  const notRemoved = (userIdSql: ReturnType<typeof sql.raw>) => sql`NOT EXISTS (
    SELECT 1
    FROM json_each(${removedUsersJson}) AS removed_user
    WHERE CAST(removed_user.value AS TEXT) = ${userIdSql}
  )`;

  const scopeMemberSuccessor = (relation: "access" | "notify", requireServerMember = true) => sql<string>`(
    SELECT handoff_member.user_id
    FROM ${communityChannelMember} AS handoff_member
    ${requireServerMember
      ? sql`INNER JOIN ${communityServerMember} AS handoff_server_member
      ON handoff_server_member.server_id = ${communityChannel.serverId}
      AND handoff_server_member.user_id = handoff_member.user_id`
      : sql``}
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_member.channel_id = ${communityChannel.id}
      AND handoff_member.relation = ${relation}
      AND handoff_user.id = handoff_member.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
      AND ${notRemoved(sql.raw("handoff_member.user_id"))}
    ORDER BY handoff_member.added_at ASC, handoff_member.id ASC
    LIMIT 1
  )`;
  const serverMemberSuccessor = sql<string>`(
    SELECT handoff_server_member.user_id
    FROM ${communityServerMember} AS handoff_server_member
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_server_member.server_id = ${communityChannel.serverId}
      AND handoff_user.id = handoff_server_member.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
      AND ${notRemoved(sql.raw("handoff_server_member.user_id"))}
    ORDER BY handoff_server_member.joined_at ASC, handoff_server_member.id ASC
    LIMIT 1
  )`;
  const managerFallback = sql<string>`(
    SELECT handoff_manager.user_id
    FROM ${communityServerMember} AS handoff_manager
    CROSS JOIN ${user} AS handoff_user
    WHERE handoff_manager.server_id = ${communityChannel.serverId}
      AND handoff_manager.role IN ('owner', 'admin')
      AND handoff_user.id = handoff_manager.user_id
      AND handoff_user.isBot = 0
      AND handoff_user.deletedAt IS NULL
      AND ${notRemoved(sql.raw("handoff_manager.user_id"))}
    ORDER BY handoff_manager.joined_at ASC, handoff_manager.id ASC
    LIMIT 1
  )`;

  return db
    .update(communityChannel)
    .set({
      creatorId: sql`CASE
        WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN COALESCE(
          CASE WHEN ${communityChannel.serverId} IS NULL THEN ${scopeMemberSuccessor("notify", false)} ELSE ${scopeMemberSuccessor("notify", true)} END,
          CASE WHEN ${communityChannel.serverId} IS NOT NULL THEN ${managerFallback} ELSE NULL END
        )
        WHEN ${communityChannel.type} = 'group_dm' THEN ${scopeMemberSuccessor("access", false)}
        WHEN EXISTS (SELECT 1 FROM ${communityCategory} AS handoff_category WHERE handoff_category.id = ${communityChannel.categoryId} AND handoff_category.private = 1)
          THEN ${scopeMemberSuccessor("access", true)}
        ELSE COALESCE(${serverMemberSuccessor}, ${managerFallback})
      END`,
    })
    .where(and(
      scopePredicate,
      ne(communityChannel.type, "dm"),
      sql`EXISTS (
        SELECT 1
        FROM json_each(${removedUsersJson}) AS removed_creator
        WHERE CAST(removed_creator.value AS TEXT) = ${communityChannel.creatorId}
      )`,
      ...(extraCondition ? [extraCondition] : []),
    ))
    .returning({
      id: communityChannel.id,
      creatorId: communityChannel.creatorId,
    });
}

/**
 * Atomically removes an access row and all notify rows below that access
 * unit. When `requireSurvivingHuman` is set, every write in the batch is gated
 * on another active human server member still holding access so the last human
 * cannot leave a private channel orphaned behind bots.
 */
export async function deleteChannelMemberAndChildParticipants(
  db: Database,
  channelId: string,
  userId: string,
  opts?: { requireSurvivingHuman?: boolean; extraBotUserIds?: string[] },
): Promise<
  | {
      status: "removed";
      removed: typeof communityChannelMember.$inferSelect | { id: string; creatorId: string | null };
      removedFollows: Array<{ botId: string; channelId: string; serverId: string | null }>;
      removedBotUserIds?: string[];
    }
  | { status: "last-human" }
  | { status: "not-found" }
> {
  const extraBotUserIds = [...new Set((opts?.extraBotUserIds ?? []).filter((id) => id && id !== userId))];
  const removedUserIds = [userId, ...extraBotUserIds];
  const removedUsersJson = JSON.stringify(removedUserIds);
  const excludeRemovedMemberSql = extraBotUserIds.length > 0
    ? sql`surviving_member.user_id NOT IN (SELECT CAST(value AS TEXT) FROM json_each(${removedUsersJson}))`
    : sql`surviving_member.user_id != ${userId}`;
  const requireSurvivingHuman = opts?.requireSurvivingHuman === true;
  const survivingHumanGuard = requireSurvivingHuman
    ? sql<boolean>`(
        EXISTS (
          SELECT 1
          FROM ${communityChannelMember} AS surviving_member
          INNER JOIN ${communityChannel} AS target_channel
            ON target_channel.id = surviving_member.channel_id
          CROSS JOIN ${user} AS surviving_user
          LEFT JOIN ${communityServerMember} AS surviving_server_member
            ON surviving_server_member.server_id = target_channel.server_id
            AND surviving_server_member.user_id = surviving_member.user_id
          LEFT JOIN ${communityServerMember} AS surviving_bot_owner
            ON surviving_bot_owner.server_id = target_channel.server_id
            AND surviving_bot_owner.user_id = surviving_user."ownerUserId"
          LEFT JOIN ${communityFriendship} AS sbf_fwd
            ON sbf_fwd.addressee_id = surviving_user.id
            AND sbf_fwd.status = 'accepted'
            AND +sbf_fwd.requester_id = ${userId}
          LEFT JOIN ${communityFriendship} AS sbf_rev
            ON sbf_rev.requester_id = surviving_user.id
            AND sbf_rev.status = 'accepted'
            AND +sbf_rev.addressee_id = ${userId}
          WHERE surviving_member.channel_id = ${channelId}
            AND surviving_member.relation = 'access'
            AND ${excludeRemovedMemberSql}
            AND surviving_user.id = surviving_member.user_id
            AND surviving_user.deletedAt IS NULL
            AND (target_channel.server_id IS NULL OR surviving_server_member.user_id IS NOT NULL)
            AND (
              surviving_user.isBot = 0
              OR (target_channel.server_id IS NOT NULL AND COALESCE(surviving_bot_owner.hide_my_bots, 1) = 1 AND COALESCE(surviving_user."ownerUserId", '') != ${userId})
              OR (
                target_channel.server_id IS NULL
                AND COALESCE(surviving_user."ownerUserId", '') != ${userId}
                AND sbf_fwd.id IS NULL
                AND sbf_rev.id IS NULL
              )
            )
        )
        OR EXISTS (
          SELECT 1
          FROM ${communityChannel} AS target_channel
          CROSS JOIN ${user} AS surviving_user
          LEFT JOIN ${communityServerMember} AS surviving_server_member
            ON surviving_server_member.server_id = target_channel.server_id
            AND surviving_server_member.user_id = target_channel.creator_id
          WHERE target_channel.id = ${channelId}
            AND target_channel.creator_id IS NOT NULL
            AND target_channel.creator_id != ${userId}
            AND surviving_user.id = target_channel.creator_id
            AND surviving_user.isBot = 0
            AND surviving_user.deletedAt IS NULL
            AND (target_channel.server_id IS NULL OR surviving_server_member.user_id IS NOT NULL)
        )
      )`
    : undefined;

  const targetUserPresentGuard = extraBotUserIds.length > 0
    ? sql<boolean>`(
        EXISTS (
          SELECT 1
          FROM ${communityChannelMember} AS target_member
          WHERE target_member.channel_id = ${channelId}
            AND target_member.user_id = ${userId}
            AND target_member.relation = 'access'
        )
        OR EXISTS (
          SELECT 1
          FROM ${communityChannel} AS target_ch
          WHERE target_ch.id = ${channelId}
            AND target_ch.creator_id = ${userId}
        )
      )`
    : undefined;
  const cascadeGuards = [
    ...(survivingHumanGuard ? [survivingHumanGuard] : []),
    ...(targetUserPresentGuard ? [targetUserPresentGuard] : []),
  ];
  const handoffGuard = cascadeGuards.length > 1
    ? and(...cascadeGuards)
    : cascadeGuards[0];

  const handoffCreators = buildCreatorHandoffStatement(
    db,
    { kind: "channel-tree", channelId },
    removedUserIds,
    handoffGuard,
  );
  const removeUserAccess = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        ...(survivingHumanGuard ? [survivingHumanGuard] : []),
      ),
    )
    .returning();
  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.parentChannelId, channelId));
  const removeChildParticipants = db
    .delete(communityChannelMember)
    .where(
      and(
        inArray(communityChannelMember.channelId, childIds),
        extraBotUserIds.length > 0
          ? inArray(communityChannelMember.userId, jsonTextSet(db, removedUserIds))
          : eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "notify"),
        ...cascadeGuards,
      ),
    );
  const removeChannelMarks = db
    .delete(communityMessageMark)
    .where(
      and(
        extraBotUserIds.length > 0
          ? inArray(communityMessageMark.userId, jsonTextSet(db, removedUserIds))
          : eq(communityMessageMark.userId, userId),
        or(
          eq(communityMessageMark.channelId, channelId),
          inArray(communityMessageMark.channelId, childIds),
        ),
        ...cascadeGuards,
      ),
    );
  const removeChannelBotFollows = db
    .delete(communityBotChannelFollow)
    .where(
      and(
        extraBotUserIds.length > 0
          ? inArray(communityBotChannelFollow.botId, jsonTextSet(db, removedUserIds))
          : eq(communityBotChannelFollow.botId, userId),
        or(
          eq(communityBotChannelFollow.channelId, channelId),
          inArray(communityBotChannelFollow.channelId, childIds),
        ),
        ...cascadeGuards,
      ),
    )
    .returning({
      botId: communityBotChannelFollow.botId,
      channelId: communityBotChannelFollow.channelId,
      serverId: communityBotChannelFollow.serverId,
    });
  const removePosterGrants = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        extraBotUserIds.length > 0
          ? inArray(communityChannelMember.userId, jsonTextSet(db, removedUserIds))
          : eq(communityChannelMember.userId, userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ...cascadeGuards,
      ),
    );
  // When cascading owner bots, remove bot access BEFORE handing off creator_id
  // and removing the owner's own access row so `targetUserPresentGuard` stays
  // true for all cascade steps when the owner is present and blocks every write
  // when the owner is absent (404).
  const removeBotAccess = extraBotUserIds.length > 0
    ? db
        .delete(communityChannelMember)
        .where(
          and(
            eq(communityChannelMember.channelId, channelId),
            inArray(communityChannelMember.userId, jsonTextSet(db, extraBotUserIds)),
            eq(communityChannelMember.relation, "access"),
            ...cascadeGuards,
          ),
        )
        .returning({ userId: communityChannelMember.userId })
    : null;
  const stillMemberOrCreator = requireSurvivingHuman
    ? db
        .select({ id: communityChannel.id })
        .from(communityChannel)
        .where(
          and(
            eq(communityChannel.id, channelId),
            or(
              eq(communityChannel.creatorId, userId),
              exists(
                db
                  .select({ id: communityChannelMember.id })
                  .from(communityChannelMember)
                  .where(
                    and(
                      eq(communityChannelMember.channelId, channelId),
                      eq(communityChannelMember.userId, userId),
                      eq(communityChannelMember.relation, "access"),
                    ),
                  ),
              ),
            ),
          ),
        )
        .limit(1)
    : null;

  const removeThreadPins = buildDeleteChannelPinsForUsersInChannelsStatement(
    db,
    extraBotUserIds.length > 0 ? removedUserIds : [userId],
    childIds,
    cascadeGuards,
  );
  const batch: any[] = removeBotAccess
    ? [
        removeChildParticipants,
        removeChannelMarks,
        removeChannelBotFollows,
        removePosterGrants,
        removeBotAccess,
        handoffCreators,
        removeUserAccess,
        ...(stillMemberOrCreator ? [stillMemberOrCreator] : []),
        removeThreadPins,
      ]
    : [
        handoffCreators,
        removeUserAccess,
        removeChildParticipants,
        removeChannelMarks,
        removeChannelBotFollows,
        removePosterGrants,
        ...(stillMemberOrCreator ? [stillMemberOrCreator] : []),
        removeThreadPins,
      ];
  const results = (await db.batch(batch as any)) as any[];
  const followsIdx = removeBotAccess ? 2 : 4;
  const botAccessIdx = removeBotAccess ? 4 : -1;
  const handoffIdx = removeBotAccess ? 5 : 0;
  const userAccessIdx = removeBotAccess ? 6 : 1;
  const stillIdx = removeBotAccess ? 7 : 6;

  const removedUserAccessRows = (results[userAccessIdx] as Array<typeof communityChannelMember.$inferSelect>) ?? [];
  const removed = removedUserAccessRows[0]
    ?? (results[handoffIdx] as Array<{ id: string; creatorId: string | null }>)[0]
    ?? null;
  if (removed) {
    const removedFollows = (results[followsIdx] as Array<{
      botId: string;
      channelId: string;
      serverId: string | null;
    }>) ?? [];
    const removedBotUserIds = botAccessIdx >= 0
      ? ((results[botAccessIdx] as Array<{ userId: string }>) ?? []).map((row) => row.userId)
      : [];
    return {
      status: "removed",
      removed,
      removedFollows,
      ...(extraBotUserIds.length > 0 ? { removedBotUserIds } : {}),
    };
  }
  if (stillMemberOrCreator && (results[stillIdx] as Array<{ id: string }>).length > 0) {
    return { status: "last-human" };
  }
  return { status: "not-found" };
}

export async function deleteThreadParticipantWithCreatorHandoff(
  db: Database,
  channelId: string,
  userId: string,
) {
  const handoffCreator = buildCreatorHandoffStatement(
    db,
    { kind: "channel", channelId },
    [userId],
  );
  const removeParticipant = db
    .delete(communityChannelMember)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "notify"),
    ))
    .returning();
  const removeThreadPin = buildDeleteChannelPinForUserStatement(db, userId, channelId);
  const results = (await db.batch([handoffCreator, removeParticipant, removeThreadPin] as any)) as any[];
  return (results[1] as Array<typeof communityChannelMember.$inferSelect>)[0]
    ?? (results[0] as Array<{ id: string; creatorId: string | null }>)[0]
    ?? null;
}

export async function listChannelMemberUserIds(
  db: Database,
  channelId: string
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.relation, "access")
      )
    );
  return rows.map((r) => r.userId);
}

export async function isChannelMember(
  db: Database,
  channelId: string,
  userId: string,
  relation: string = "access"
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannelMember.id })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, relation)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * The full recipient audience for a PRIVATE channel: explicit members ∪ the
 * unit's creator. Unified model — a unit's roster is always its anchor's
 * (`parentChannelId ?? id`), so a child thread inherits its parent
 * forum/channel's roster. Only meaningful for a private anchor; callers guard on
 * `isChannelPrivate` first (fan-out short-circuits public channels to
 * `listMemberUserIds` and never calls this).
 *
 * NOTE: server admins/owner are NOT auto-included — an admin is in a private
 * audience only if they created it or were explicitly added, exactly like a
 * member. Admins have no implicit content access.
 */
export async function listPrivateAnchorAudienceUserIds(
  db: Database,
  anchorId: string,
  anchorCreatorId: string | null | undefined,
): Promise<string[]> {
  const set = new Set<string>(await listChannelMemberUserIds(db, anchorId));
  if (anchorCreatorId) set.add(anchorCreatorId);
  return [...set];
}

export async function getPrivateChannelAudienceUserIds(
  db: Database,
  channelId: string
): Promise<string[]> {
  const anchorChannel = db
    .select({
      id: communityChannel.id,
      creatorId: communityChannel.creatorId,
    })
    .from(communityChannel)
    .as("audience_anchor");
  const rows = await db
    .select({
      id: communityChannel.id,
      parentChannelId: communityChannel.parentChannelId,
      anchorCreatorId: anchorChannel.creatorId,
    })
    .from(communityChannel)
    .leftJoin(
      anchorChannel,
      sql`${anchorChannel.id} = coalesce(${communityChannel.parentChannelId}, ${communityChannel.id})`,
    )
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  const target = rows[0];
  if (!target) return [];

  // Unified access model — a unit's roster is always its anchor's roster:
  //   - forum / text channel → its OWN explicit members ∪ its OWN creator.
  //   - child thread → climbs `parentChannelId` to the anchor and uses that
  //     forum or channel roster.
  // No derived union and no per-thread roster.
  const rosterAnchorId = target.parentChannelId ?? target.id;
  return listPrivateAnchorAudienceUserIds(db, rosterAnchorId, target.anchorCreatorId);
}

export async function filterChannelVisibleUserIds(
  db: Database,
  channelId: string,
  candidateUserIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(candidateUserIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const readable = await filterChannelReadableUserIds(db, channelId, uniqueIds);
  return new Set(readable);
}

/**
 * Top-level channels a viewer may SEE in a server (backs the server-detail
 * tree). Unified model:
 *   - all public/uncategorized channels/forums, PLUS
 *   - private-category channels/forums where the viewer is the creator OR has a
 *     member row (a forum owns its roster like a text channel; admins get NO
 *     implicit access).
 * `parentChannelId IS NULL` (threads/posts excluded, mirroring
 * `listServerChannels`). The private-visibility set is computed by the shared
 * `resolveVisibleChannelIdSet`, then the top-level rows are filtered by it in id
 * space.
 */
export type CommunityChannelRow = NonNullable<Awaited<ReturnType<typeof getChannel>>>;

const VIEWER_BOT_OWNER_MEMBER = alias(communityServerMember, "viewer_bot_owner_member");
const VIEWER_BOT_OWNER_ACCESS = alias(communityChannelMember, "viewer_bot_owner_access");

const VIEWER_BOT_VISIBILITY_COLUMNS = {
  viewerIsBot: user.isBot,
  viewerOwnerUserId: user.ownerUserId,
  botOwnerHideMyBots: VIEWER_BOT_OWNER_MEMBER.hideMyBots,
  botOwnerAllowInPrivate: VIEWER_BOT_OWNER_MEMBER.allowBotInPrivateWithoutOwner,
  botOwnerAccessId: sql<string | null>`${VIEWER_BOT_OWNER_ACCESS.id}`.as("viewer_bot_owner_access_id"),
} as const;

const VIEWER_SERVER_CHANNEL_COLUMNS = {
  ...CHANNEL_COLUMNS,
  categoryPrivate: communityCategory.private,
  memberRole: communityServerMember.role,
  ...VIEWER_BOT_VISIBILITY_COLUMNS,
} as const;

type ViewerChannelGateRow = {
  id: string;
  categoryId: string | null;
  categoryPrivate: number | null;
  creatorId: string | null;
  postingPolicy: string | null;
  botDefaultPermission: string | null;
  memberRole: string | null;
  viewerIsBot: boolean | null;
  viewerOwnerUserId: string | null;
  botOwnerHideMyBots: boolean | null;
  botOwnerAllowInPrivate: boolean | null;
  botOwnerAccessId: string | null;
};

function resolveViewerServerChannelPermission(
  row: ViewerChannelGateRow,
  userId: string,
  accessChannelIds: ReadonlySet<string>,
  overrideByChannelId: ReadonlyMap<string, ChannelPermissionOverrideRelation>,
) {
  const isPrivate = row.categoryId != null && row.categoryPrivate === 1;
  if (isPrivate && row.creatorId !== userId && !accessChannelIds.has(row.id)) return "none" as const;
  if (
    isPrivate
    && row.viewerIsBot
    && row.viewerOwnerUserId
    && row.botOwnerAllowInPrivate !== true
    && row.creatorId !== row.viewerOwnerUserId
    && row.botOwnerAccessId === null
  ) {
    return "none" as const;
  }
  const effectiveIsBot = Boolean(row.viewerIsBot) && row.botOwnerHideMyBots === false;
  return resolveChannelPermission(
    { postingPolicy: row.postingPolicy, botDefaultPermission: row.botDefaultPermission },
    { userId, role: row.memberRole, isBot: effectiveIsBot },
    overrideByChannelId.get(row.id),
  );
}

function filterViewerServerChannelRows(
  rows: readonly (CommunityChannelRow & ViewerChannelGateRow)[],
  memberRows: readonly { channelId: string; relation: string }[],
  userId: string,
): CommunityChannelRow[] {
  const { accessChannelIds, overrideByChannelId } = foldUserChannelAccessAndOverrides(memberRows);
  const out: CommunityChannelRow[] = [];
  for (const row of rows) {
    if (resolveViewerServerChannelPermission(row, userId, accessChannelIds, overrideByChannelId) === "none") continue;
    const {
      categoryPrivate: _cp, memberRole: _mr, viewerIsBot: _vb, viewerOwnerUserId: _vo,
      botOwnerHideMyBots: _bh, botOwnerAllowInPrivate: _ba, botOwnerAccessId: _bai, ...ch
    } = row;
    out.push(ch);
  }
  return out;
}

export async function listServerChannelsForViewer(db: Database, serverId: string, userId: string) {
  const [rows, memberRows] = await runBatch(db, [
    db.select(VIEWER_SERVER_CHANNEL_COLUMNS)
      .from(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
      .leftJoin(user, eq(user.id, userId))
      .leftJoin(VIEWER_BOT_OWNER_MEMBER, and(eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityChannel.serverId), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)))
      .leftJoin(VIEWER_BOT_OWNER_ACCESS, and(eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")))
      .where(and(eq(communityChannel.serverId, serverId), isNull(communityChannel.parentChannelId)))
      .orderBy(asc(communityChannel.position)),
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  return filterViewerServerChannelRows(rows, memberRows, userId);
}

export async function listServerChannelsForViewerBatch(db: Database, serverIds: readonly string[], userId: string): Promise<Map<string, CommunityChannelRow[]>> {
  const uniqueServerIds = [...new Set(serverIds.filter((id) => id.length > 0))];
  const out = new Map<string, CommunityChannelRow[]>();
  if (uniqueServerIds.length === 0) return out;
  const srvIds = jsonTextSet(db, uniqueServerIds).as("viewer_srv_ids");
  const [rows, memberRows] = await runBatch(db, [
    db.select(VIEWER_SERVER_CHANNEL_COLUMNS)
      .from(srvIds)
      .crossJoin(communityServerMember)
      .crossJoin(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(user, eq(user.id, userId))
      .leftJoin(VIEWER_BOT_OWNER_MEMBER, and(eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityChannel.serverId), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)))
      .leftJoin(VIEWER_BOT_OWNER_ACCESS, and(eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")))
      .where(and(eq(communityServerMember.serverId, srvIds.value), eq(communityServerMember.userId, userId), eq(communityChannel.serverId, communityServerMember.serverId), isNull(communityChannel.parentChannelId)))
      .orderBy(asc(communityChannel.position)),
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  for (const ch of filterViewerServerChannelRows(rows, memberRows, userId)) {
    if (!ch.serverId) continue;
    const bucket = out.get(ch.serverId);
    if (bucket) bucket.push(ch);
    else out.set(ch.serverId, [ch]);
  }
  return out;
}

export type ChannelRefDirectoryRow = {
  serverId: string;
  channelId: string;
  channelName: string;
  channelType: "text" | "forum";
};

export function groupChannelRefDirectoryRows(
  servers: Array<{ id: string; name: string; discriminator: string }>,
  channels: ChannelRefDirectoryRow[]
) {
  const channelsByServer = new Map<string, Array<{
    id: string;
    name: string;
    type: "text" | "forum";
  }>>();
  for (const channel of channels) {
    const current = channelsByServer.get(channel.serverId) ?? [];
    current.push({
      id: channel.channelId,
      name: channel.channelName,
      type: channel.channelType,
    });
    channelsByServer.set(channel.serverId, current);
  }
  return servers.map((server) => ({
    id: server.id,
    name: server.name,
    discriminator: server.discriminator,
    channels: channelsByServer.get(server.id) ?? [],
  }));
}

export async function listChannelRefDirectoryForUser(db: Database, userId: string, options: { railOrder?: boolean } = {}) {
  const serversQuery = db
    .select({ id: communityServer.id, name: communityServer.name, discriminator: communityServer.discriminator })
    .from(communityServer)
    .innerJoin(communityServerMember, and(eq(communityServerMember.serverId, communityServer.id), eq(communityServerMember.userId, userId)))
    .orderBy(asc(communityServerMember.joinedAt), asc(communityServer.id));
  const channelsQuery = db
    .select({
      serverId: communityChannel.serverId,
      channelId: communityChannel.id,
      channelName: communityChannel.name,
      channelType: communityChannel.type,
    })
    .from(communityServerMember)
    .crossJoin(communityChannel)
    .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
    .leftJoin(
      communityChannelMember,
      and(eq(communityChannelMember.channelId, communityChannel.id), eq(communityChannelMember.userId, userId), eq(communityChannelMember.relation, "access"))
    )
    .where(
      and(
        eq(communityServerMember.userId, userId),
        eq(communityChannel.serverId, communityServerMember.serverId),
        isNull(communityChannel.parentChannelId),
        or(isNull(communityChannel.categoryId), eq(communityCategory.private, 0), eq(communityChannel.creatorId, userId), isNotNull(communityChannelMember.id)),
        channelReadableSql(userId, CHANNEL_COLUMNS)
      )
    )
    .orderBy(asc(communityServerMember.serverId), sql`${communityChannel.categoryId} IS NULL`, asc(communityCategory.position), asc(communityCategory.id), asc(communityChannel.position), asc(communityChannel.id));
  if (options.railOrder === false) {
    const [servers, channels] = await runBatch(db, [serversQuery, channelsQuery]);
    return groupChannelRefDirectoryRows(servers, channels);
  }
  const railStmts = buildServerRailSnapshotStatements(db, userId);
  const [servers, channels, memberships, folders, items, rail] = await runBatch(db, [serversQuery, channelsQuery, railStmts[0], railStmts[1], railStmts[2], railStmts[3]]);
  return groupChannelRefDirectoryRows(sortServerRailRows(projectServerRailSnapshot([memberships, folders, items, rail]), servers), channels);
}

// Shared visibility computation for the nested-membership model. Assembles the
// set of channel ids a viewer may see across the given servers, applying:
//   - top-level TEXT channel (private) → creator OR own member row.
//   - FORUM (private) → creator OR member of ANY child post (derived visibility;
//     forum membership is the union of its posts).
//   - THREAD → inherits parent channel visibility (WIDE — any channel member).
//   - FORUM_POST → if its forum is public, visible; if private, creator OR own
//     member row (NARROW — a private post is its own access unit).
// NO admin fast-path: admins/owner have NO special visibility into private
// content — they see exactly what a member sees (public ∪ private-they-belong-to).
// Done in JS because the thread-wide / post-narrow / forum-derived split is too
// branchy for one safe SQL predicate. Scoped by serverId up front (AGENTS.md).
//
// PERF (accepted trade-off): this reads all channel rows for the viewer's
// servers into memory and filters in JS, rather than filtering private
// visibility in SQL and returning only ids. Channel count per server is small
// (tens–hundreds — orders of magnitude below message volume), so this is fine
// in practice. If a server ever grows enough channels to matter, split into a
// cheap SQL id-query for public/uncategorized channels + a JS pass only for
// private units (forum-derived / post-narrow). Not done pre-emptively.
export type VisibleTopLevelChannel = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId?: string | null;
  archived: number | null;
  permission?: ChannelPermission;
};

function buildUserChannelAccessAndOverridesQuery(db: Database, userId: string) {
  return db
    .select({
      channelId: communityChannelMember.channelId,
      relation: communityChannelMember.relation,
    })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        inArray(communityChannelMember.relation, ["access", ...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
      ),
    );
}

function foldUserChannelAccessAndOverrides(
  memberRows: ReadonlyArray<{ channelId: string; relation: string }>,
): {
  accessChannelIds: Set<string>;
  overrideByChannelId: Map<string, ChannelPermissionOverrideRelation>;
} {
  const accessChannelIds = new Set<string>();
  const overrideByChannelId = new Map<string, ChannelPermissionOverrideRelation>();
  for (const row of memberRows) {
    if (row.relation === "access") {
      accessChannelIds.add(row.channelId);
    } else if (isChannelPermissionOverrideRelation(row.relation)) {
      overrideByChannelId.set(row.channelId, row.relation);
    }
  }
  return { accessChannelIds, overrideByChannelId };
}

async function resolveVisibleChannelIdSet(
  db: Database,
  userId: string,
  opts: { serverIds: string[]; topLevelOnly?: boolean }
): Promise<Set<string>> {
  const visible = new Set<string>();
  const { serverIds, topLevelOnly = false } = opts;
  if (serverIds.length === 0) return visible;

  const uniqueServerIds = [...new Set(serverIds)];
  const serverIdSet = jsonTextSet(db, uniqueServerIds).as("visible_server_ids");
  const [rows, memberRows] = await runBatch(db, [
    db
      .select({
        id: communityChannel.id,
        type: communityChannel.type,
        categoryId: communityChannel.categoryId,
        categoryPrivate: communityCategory.private,
        creatorId: communityChannel.creatorId,
        parentChannelId: communityChannel.parentChannelId,
        postingPolicy: communityChannel.postingPolicy,
        botDefaultPermission: communityChannel.botDefaultPermission,
        memberRole: communityServerMember.role,
        ...VIEWER_BOT_VISIBILITY_COLUMNS,
      })
      .from(serverIdSet)
      .crossJoin(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
      .leftJoin(user, eq(user.id, userId))
      .leftJoin(VIEWER_BOT_OWNER_MEMBER, and(eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityChannel.serverId), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)))
      .leftJoin(VIEWER_BOT_OWNER_ACCESS, and(eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")))
      .where(and(eq(communityChannel.serverId, serverIdSet.value), ...(topLevelOnly ? [isNull(communityChannel.parentChannelId)] : []))),
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  const { accessChannelIds, overrideByChannelId } = foldUserChannelAccessAndOverrides(memberRows);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const r of rows) {
    if (r.parentChannelId != null) continue;
    if (resolveViewerServerChannelPermission(r, userId, accessChannelIds, overrideByChannelId) !== "none") {
      visible.add(r.id);
    }
  }
  if (topLevelOnly) return visible;
  for (const r of rows) {
    if (r.parentChannelId == null) continue;
    const parent = byId.get(r.parentChannelId);
    if (parent && visible.has(parent.id)) visible.add(r.id);
  }
  return visible;
}

export async function listVisibleTopLevelChannelsForUser(
  db: Database,
  userId: string,
  opts?: { serverIds?: string[] },
): Promise<VisibleTopLevelChannel[]> {
  const selection = {
    id: communityChannel.id,
    name: communityChannel.name,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    categoryId: communityChannel.categoryId,
    categoryPrivate: communityCategory.private,
    creatorId: communityChannel.creatorId,
    parentChannelId: communityChannel.parentChannelId,
    archived: communityChannel.archived,
    postingPolicy: communityChannel.postingPolicy,
    botDefaultPermission: communityChannel.botDefaultPermission,
    memberRole: communityServerMember.role,
    ...VIEWER_BOT_VISIBILITY_COLUMNS,
  } as const;

  let channelsQuery;
  if (opts?.serverIds !== undefined) {
    const uniqueServerIds = [...new Set(opts.serverIds)];
    if (uniqueServerIds.length === 0) return [];
    const serverIdSet = jsonTextSet(db, uniqueServerIds).as("top_level_server_ids");
    channelsQuery = db
      .select(selection)
      .from(serverIdSet)
      .crossJoin(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(communityServerMember, and(eq(communityServerMember.serverId, communityChannel.serverId), eq(communityServerMember.userId, userId)))
      .leftJoin(user, eq(user.id, userId))
      .leftJoin(VIEWER_BOT_OWNER_MEMBER, and(eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityChannel.serverId), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)))
      .leftJoin(VIEWER_BOT_OWNER_ACCESS, and(eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")))
      .where(and(eq(communityChannel.serverId, serverIdSet.value), isNull(communityChannel.parentChannelId)));
  } else {
    channelsQuery = db
      .select(selection)
      .from(communityServerMember)
      .crossJoin(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(user, eq(user.id, userId))
      .leftJoin(VIEWER_BOT_OWNER_MEMBER, and(eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityChannel.serverId), eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId)))
      .leftJoin(VIEWER_BOT_OWNER_ACCESS, and(eq(VIEWER_BOT_OWNER_ACCESS.channelId, communityChannel.id), eq(VIEWER_BOT_OWNER_ACCESS.userId, user.ownerUserId), eq(VIEWER_BOT_OWNER_ACCESS.relation, "access")))
      .where(and(eq(communityServerMember.userId, userId), eq(communityChannel.serverId, communityServerMember.serverId), isNull(communityChannel.parentChannelId)));
  }

  const [rows, memberRows] = await runBatch(db, [
    channelsQuery,
    buildUserChannelAccessAndOverridesQuery(db, userId),
  ]);
  const { accessChannelIds, overrideByChannelId } = foldUserChannelAccessAndOverrides(memberRows);
  const out: VisibleTopLevelChannel[] = [];
  for (const r of rows) {
    const permission = resolveViewerServerChannelPermission(r, userId, accessChannelIds, overrideByChannelId);
    if (permission === "none") continue;
    out.push({
      id: r.id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      type: r.type,
      serverId: r.serverId,
      parentChannelId: r.parentChannelId,
      archived: r.archived,
      permission,
    });
  }
  return out;
}

/**
 * Every channel id (top-level AND child-thread) a viewer may see across ALL of
 * their servers, in a handful of queries instead of an N+1 loop-per-server. Backs the inbox
 * consumers (unread + mentions + mark-all), which span every server the viewer
 * belongs to.
 *
 * A viewer sees public/uncategorized channels plus private units they created
 * or belong to (a forum's visibility comes from its own member row, like a text
 * channel; posts/threads inherit their parent). Admins get NO special
 * visibility — same rule as everyone.
 *
 * Bound-parameter note: a viewer across many large servers can produce a big
 * id set. Downstream consumers that feed it into an `inArray` (inbox unread,
 * mentions, search, mark-all-read, agent-inbox) now CHUNK that `inArray` via
 * `_chunk.ts` so no single statement exceeds D1's 100-param limit — this id set
 * is safe to return whole.
 */
export async function listVisibleChannelIdsForUser(
  db: Database,
  userId: string
): Promise<string[]> {
  const memberships = await db
    .select({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(eq(communityServerMember.userId, userId));
  if (memberships.length === 0) return [];

  const set = await resolveVisibleChannelIdSet(db, userId, {
    serverIds: memberships.map((m) => m.serverId),
  });
  return [...set];
}

/**
 * Single joined row backing `requireChannelAccess` — resolves in ONE round
 * trip everything the access predicate needs: the target channel, its anchor
 * (self when top-level, parent when a thread), the anchor's category privacy,
 * the viewer's server-member role, and whether the viewer has a member row on
 * the anchor. Returns null when the channel doesn't exist OR the viewer isn't
 * a server member (the membership gate). `role`/`memberFlag` reflect the
 * anchor's server.
 */
export async function resolveChannelAccessContext(
  db: Database,
  channelId: string,
  userId: string
) {
  const ctx = await getMessageSurfaceAccessContext(db, channelId, userId);
  if (!ctx) return null;
  const { channel } = ctx;

  const directAccess = (anchor: typeof channel, role: string, isCreator: boolean) => ({
    channel,
    anchor,
    role,
    isPrivate: true,
    isChannelMember: true,
    isCreator,
    isBot: false,
    permissionOverride: null as ChannelPermissionOverrideRelation | null,
    permission: "write" as ChannelPermission,
  });

  if (visibilityIsDmParticipant(channel.type)) {
    return ctx.hasAnchorAccess ? directAccess(channel, "member", false) : null;
  }

  if (visibilityIsGroupMember(channel.type)) {
    if (channel.type === "work_thread") {
      if (channel.creatorId === userId) return directAccess(channel, "owner", true);
      if (!ctx.hasAnchorAccess || !channel.creatorId || !(await isActiveOwnerBot(db, userId, channel.creatorId))) return null;
      return directAccess(channel, "member", false);
    }
    return ctx.hasAnchorAccess ? directAccess(channel, "member", channel.creatorId === userId) : null;
  }

  if (channel.serverId === null && channel.parentChannelId !== null) {
    const anchor = ctx.parentChannel;
    if (!anchor || anchor.type !== "group_dm" || !ctx.hasAnchorAccess) return null;
    return directAccess(anchor, "member", anchor.creatorId === userId);
  }

  const hasServerMembership = ctx.serverMemberId !== undefined ? ctx.serverMemberId !== null : ctx.serverMemberRole !== null;
  if (channel.serverId === null || !hasServerMembership) return null;
  const anchor = channel.parentChannelId !== null ? ctx.parentChannel : channel;
  if (!anchor) return null;

  const permission = resolveChannelPermission(
    { postingPolicy: anchor.postingPolicy, botDefaultPermission: anchor.botDefaultPermission },
    { userId, role: ctx.serverMemberRole, isBot: ctx.isBot },
    ctx.permissionOverride,
  );
  if (permission === "none") return null;

  return {
    channel,
    anchor,
    role: ctx.serverMemberRole,
    isPrivate: ctx.anchorCategoryPrivate,
    isChannelMember: ctx.anchorCategoryPrivate && ctx.hasAnchorAccess,
    isCreator: anchor.creatorId === userId,
    isBot: ctx.isBot,
    permissionOverride: ctx.permissionOverride,
    permission,
  };
}

// ---------------------------------------------------------------------------
// Unified channel permission overrides (`poster` | `perm_read` | `perm_none`).
// ---------------------------------------------------------------------------

import {
  listChannelPosters,
  MAX_CHANNEL_POSTERS_LIMIT,
} from "./channel-posters";
export { listChannelPosters, MAX_CHANNEL_POSTERS_LIMIT };

export async function listChannelPermissionOverrides(
  db: Database,
  channelId: string,
  serverId: string,
  limit = MAX_CHANNEL_POSTERS_LIMIT,
) {
  const safeLimit = Math.max(1, Math.min(limit, MAX_CHANNEL_POSTERS_LIMIT));
  const ownerMember = alias(communityServerMember, "override_bot_owner_member");
  const rows = await db
    .select({
      userId: communityChannelMember.userId,
      relation: communityChannelMember.relation,
      addedBy: communityChannelMember.addedBy,
      addedAt: communityChannelMember.addedAt,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      ownerHideMyBots: ownerMember.hideMyBots,
      role: communityServerMember.role,
    })
    .from(communityChannelMember)
    .crossJoin(communityServerMember)
    .crossJoin(user)
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, communityChannelMember.userId),
        eq(user.id, communityChannelMember.userId),
        isNull(user.deletedAt),
      ),
    )
    .orderBy(asc(user.name), asc(communityChannelMember.userId))
    .limit(safeLimit);
  return rows.flatMap((row) => {
    const permission = overrideRelationToPermission(row.relation);
    if (!permission) return [];
    return [{ ...row, permission }];
  });
}

export async function listServerChannelPermissionStates(
  db: Database,
  anchor: {
    id: string;
    serverId: string;
    creatorId: string | null;
    postingPolicy: string;
    botDefaultPermission: string;
  },
  isPrivate: boolean,
) {
  const postingPolicy = normalizeChannelPostingPolicy(anchor.postingPolicy);
  const botDefaultPermission = normalizeChannelBotDefaultPermission(anchor.botDefaultPermission);
  const overrides = await listChannelPermissionOverrides(db, anchor.id, anchor.serverId);
  const overrideByUser = new Map<string, ChannelPermissionOverrideRelation>();
  for (const row of overrides) {
    if (isChannelPermissionOverrideRelation(row.relation)) {
      overrideByUser.set(row.userId, row.relation);
    }
  }

  const readOnlyUserIds: string[] = [];
  const noAccessUserIds: string[] = [];

  if (postingPolicy === "everyone" && botDefaultPermission === "write") {
    for (const row of overrides) {
      if (row.permission === "read") readOnlyUserIds.push(row.userId);
      else if (row.permission === "none") noAccessUserIds.push(row.userId);
    }
    return { postingPolicy, botDefaultPermission, overrides, readOnlyUserIds, noAccessUserIds };
  }

  const permOwnerMember = alias(communityServerMember, "perm_state_bot_owner");
  const [serverMembers, privateAudience] = await Promise.all([
    db
      .select({
        userId: communityServerMember.userId,
        role: communityServerMember.role,
        isBot: user.isBot,
        ownerHideMyBots: permOwnerMember.hideMyBots,
      })
      .from(communityServerMember)
      .crossJoin(user)
      .leftJoin(
        permOwnerMember,
        and(
          eq(permOwnerMember.serverId, communityServerMember.serverId),
          eq(permOwnerMember.userId, user.ownerUserId),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, anchor.serverId),
          eq(user.id, communityServerMember.userId),
          isNull(user.deletedAt),
        ),
      ),
    isPrivate
      ? listPrivateAnchorAudienceUserIds(db, anchor.id, anchor.creatorId).then((ids) => new Set(ids))
      : Promise.resolve<Set<string> | null>(null),
  ]);

  for (const member of serverMembers) {
    if (privateAudience && !privateAudience.has(member.userId)) continue;
    const isHiddenBot = Boolean(member.isBot) && member.ownerHideMyBots !== false;
    const permission = resolveChannelPermission(
      { postingPolicy, botDefaultPermission },
      { userId: member.userId, role: member.role, isBot: isHiddenBot ? false : Boolean(member.isBot) },
      overrideByUser.get(member.userId),
    );
    if (permission === "read") readOnlyUserIds.push(member.userId);
    else if (permission === "none") noAccessUserIds.push(member.userId);
  }

  return { postingPolicy, botDefaultPermission, overrides, readOnlyUserIds, noAccessUserIds };
}

export async function addChannelPoster(
  db: Database,
  data: { channelId: string; userId: string; addedBy: string },
) {
  const removeConflicting = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, ["perm_read", "perm_none"]),
      ),
    );
  const insertPoster = db
    .insert(communityChannelMember)
    .values({
      id: nanoid(),
      channelId: data.channelId,
      userId: data.userId,
      relation: "poster",
      source: "explicit",
      addedBy: data.addedBy,
    })
    .onConflictDoNothing({
      target: [
        communityChannelMember.channelId,
        communityChannelMember.userId,
        communityChannelMember.relation,
      ],
    })
    .returning();
  const [, inserted] = (await db.batch([removeConflicting, insertPoster] as any)) as [unknown, Array<typeof communityChannelMember.$inferSelect>];
  return inserted[0] ?? null;
}

export async function removeChannelPoster(
  db: Database,
  channelId: string,
  userId: string,
) {
  const rows = await db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "poster"),
      ),
    )
    .returning();
  return rows[0] ?? null;
}

export async function setChannelPermissionOverride(
  db: Database,
  data: {
    channelId: string;
    userId: string;
    permission: ChannelPermission;
    addedBy: string;
    targetIsBot: boolean;
  },
) {
  const nextRelation = permissionToOverrideRelation(data.permission);
  const existing = await db
    .select({ relation: communityChannelMember.relation })
    .from(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
      ),
    );
  const previousPermission = existing.length > 0
    ? overrideRelationToPermission(existing[0]!.relation)
    : null;

  const removeOther = db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ne(communityChannelMember.relation, nextRelation),
      ),
    );
  const insertNext = db
    .insert(communityChannelMember)
    .values({
      id: nanoid(),
      channelId: data.channelId,
      userId: data.userId,
      relation: nextRelation,
      source: "explicit",
      addedBy: data.addedBy,
    })
    .onConflictDoNothing({
      target: [
        communityChannelMember.channelId,
        communityChannelMember.userId,
        communityChannelMember.relation,
      ],
    });
  await db.batch([removeOther, insertNext] as any);

  const removedFollows = data.permission !== "write"
    ? await cleanupDroppedPermissionState(db, data.channelId, [data.userId], {
        clearFollows: data.permission === "none" && data.targetIsBot,
        clearMarks: data.permission === "none",
        clearChildNotify: data.permission === "none" || data.targetIsBot,
        clearThreadPins: data.permission === "none",
      })
    : [];

  return { previousPermission, permission: data.permission, removedFollows };
}

export async function clearChannelPermissionOverride(
  db: Database,
  data: {
    channelId: string;
    userId: string;
    targetIsBot: boolean;
    resultingPermission: ChannelPermission;
    onlyRelation?: ChannelPermissionOverrideRelation;
  },
) {
  const relationFilter = data.onlyRelation
    ? eq(communityChannelMember.relation, data.onlyRelation)
    : inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]);
  const deleted = await db
    .delete(communityChannelMember)
    .where(
      and(
        eq(communityChannelMember.channelId, data.channelId),
        eq(communityChannelMember.userId, data.userId),
        relationFilter,
      ),
    )
    .returning({ relation: communityChannelMember.relation });

  const previousPermission = deleted[0]
    ? overrideRelationToPermission(deleted[0].relation)
    : null;
  if (deleted.length === 0) {
    return { removed: false, previousPermission: null as ChannelPermission | null, removedFollows: [] as Array<{ botId: string; channelId: string; serverId: string | null }> };
  }

  const removedFollows = data.resultingPermission !== "write"
    ? await cleanupDroppedPermissionState(db, data.channelId, [data.userId], {
        clearFollows: data.resultingPermission === "none" && data.targetIsBot,
        clearMarks: data.resultingPermission === "none",
        clearChildNotify: data.resultingPermission === "none" || data.targetIsBot,
        clearThreadPins: data.resultingPermission === "none",
      })
    : [];

  return { removed: true, previousPermission, removedFollows };
}

export async function transitionChannelBotDefaultPermission(
  db: Database,
  params: {
    channelId: string;
    serverId: string;
    previousPermission: ChannelBotDefaultPermission;
    nextPermission: ChannelBotDefaultPermission;
    actorUserId: string;
    isPrivate?: boolean;
    creatorId?: string | null;
  },
) {
  const updated = await updateChannel(db, params.channelId, {
    botDefaultPermission: params.nextPermission,
  });
  if (!updated) return null;

  const tighteningFromWrite = params.previousPermission === "write" && params.nextPermission !== "write";
  const tighteningReadToNone = params.previousPermission === "read" && params.nextPermission === "none";
  if (!tighteningFromWrite && !tighteningReadToNone) {
    return {
      channel: updated,
      preservedAdminBotIds: [] as string[],
      revokedReadBotIds: [] as string[],
      removedFollows: [] as Array<{ botId: string; channelId: string; serverId: string | null }>,
    };
  }

  const ownerMember = alias(communityServerMember, "bot_owner_member");
  const [serverBots, existingOverrides, privateAudience] = await Promise.all([
    db
      .select({
        botUserId: communityServerMember.userId,
        ownerRole: ownerMember.role,
        ownerHideMyBots: ownerMember.hideMyBots,
      })
      .from(communityServerMember)
      .crossJoin(user)
      .leftJoin(
        ownerMember,
        and(
          eq(ownerMember.serverId, params.serverId),
          eq(ownerMember.userId, user.ownerUserId),
        ),
      )
      .where(
        and(
          eq(communityServerMember.serverId, params.serverId),
          eq(user.id, communityServerMember.userId),
          sql`+${user.isBot} = 1`,
          isNull(user.deletedAt),
        ),
      ),
    db
      .select({
        userId: communityChannelMember.userId,
        relation: communityChannelMember.relation,
      })
      .from(communityChannelMember)
      .where(
        and(
          eq(communityChannelMember.channelId, params.channelId),
          inArray(communityChannelMember.relation, [...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ),
      ),
    params.isPrivate
      ? listPrivateAnchorAudienceUserIds(db, params.channelId, params.creatorId ?? updated.creatorId).then((ids) => new Set(ids))
      : Promise.resolve<Set<string> | null>(null),
  ]);

  const overrideByUser = new Map<string, string>();
  for (const row of existingOverrides) overrideByUser.set(row.userId, row.relation);

  const preservedAdminBotIds: string[] = [];
  const droppedBotIds: string[] = [];
  for (const bot of serverBots) {
    if (bot.ownerHideMyBots !== false) continue;
    if (privateAudience && !privateAudience.has(bot.botUserId)) continue;
    const existing = overrideByUser.get(bot.botUserId);
    if (existing) continue;
    if (tighteningFromWrite && canManageServer(bot.ownerRole)) {
      preservedAdminBotIds.push(bot.botUserId);
    } else {
      droppedBotIds.push(bot.botUserId);
    }
  }

  if (preservedAdminBotIds.length > 0) {
    const inserts = chunk(preservedAdminBotIds, maxRowsPerInsert(6)).map((batch) =>
      db
        .insert(communityChannelMember)
        .values(
          batch.map((botUserId) => ({
            id: nanoid(),
            channelId: params.channelId,
            userId: botUserId,
            relation: "poster",
            source: "explicit",
            addedBy: params.actorUserId,
          })),
        )
        .onConflictDoNothing({
          target: [
            communityChannelMember.channelId,
            communityChannelMember.userId,
            communityChannelMember.relation,
          ],
        }),
    );
    await db.batch(inserts as any);
  }

  const revokedReadBotIds = params.nextPermission === "none" ? [...droppedBotIds] : [];
  const removedFollows = droppedBotIds.length > 0
    ? await cleanupDroppedPermissionState(db, params.channelId, droppedBotIds, {
        clearFollows: params.nextPermission === "none",
        clearMarks: params.nextPermission === "none",
        clearChildNotify: true,
        clearThreadPins: params.nextPermission === "none",
      })
    : [];

  return { channel: updated, preservedAdminBotIds, revokedReadBotIds, removedFollows };
}
