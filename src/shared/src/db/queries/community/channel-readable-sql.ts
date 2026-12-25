import { aliasedTable, and, eq, isNotNull, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";

/** Shared flat-join server/side-thread readability predicate for `channelReadableSql` & `attachmentReadableSql`. */
export function buildServerAnchorReadableWhereSql(refs: {
  channelServerId: SQLWrapper;
  anchorId: SQLWrapper;
  anchorType: SQLWrapper;
  anchorServerId: SQLWrapper;
  anchorCreatorId: SQLWrapper;
  anchorBotDefaultPermission: SQLWrapper;
  anchorCategoryPrivate: SQLWrapper;
  userId: string | SQLWrapper;
  viewerId: SQLWrapper;
  viewerIsBot: SQLWrapper;
  viewerOwnerUserId: SQLWrapper;
  selfMemberId: SQLWrapper;
  selfMemberRole: SQLWrapper;
  selfAccessId: SQLWrapper;
  permNoneId: SQLWrapper;
  permPosterId: SQLWrapper;
  permReadId: SQLWrapper;
  botOwnerHideMyBots: SQLWrapper;
  botOwnerAllowInPrivate: SQLWrapper;
  botOwnerAccessId?: SQLWrapper;
}) {
  const unattendedGuard = refs.botOwnerAccessId
    ? sql`AND (
        (${refs.anchorServerId} IS NULL OR +${refs.viewerIsBot} = 0)
        OR (COALESCE(${refs.anchorCategoryPrivate}, 0) = 0 OR ${refs.viewerOwnerUserId} IS NULL)
        OR (
          COALESCE(${refs.botOwnerAllowInPrivate}, 0) = 1
          OR (${refs.anchorType} NOT IN ('group_dm', 'dm') AND ${refs.anchorCreatorId} = ${refs.viewerOwnerUserId})
        )
        OR ${refs.botOwnerAccessId} IS NOT NULL
      )`
    : sql``;
  return sql<boolean>`(
    ${refs.anchorId} IS NOT NULL
    AND (${refs.channelServerId} IS NULL OR ${refs.selfMemberId} IS NOT NULL)
    AND (
      (${refs.anchorServerId} IS NOT NULL AND COALESCE(${refs.anchorCategoryPrivate}, 0) = 0)
      OR (${refs.anchorType} NOT IN ('group_dm', 'dm') AND ${refs.anchorCreatorId} = ${refs.userId})
      OR ${refs.selfAccessId} IS NOT NULL
    )
    ${unattendedGuard}
    AND (
      ${refs.anchorServerId} IS NULL
      OR (
        ${refs.viewerId} IS NOT NULL
        AND (
          (+${refs.viewerIsBot} = 0 AND ${refs.selfMemberRole} IN ('owner', 'admin'))
          OR (
            ${refs.permNoneId} IS NULL
            AND (
              (${refs.anchorBotDefaultPermission} <> 'none' OR +${refs.viewerIsBot} = 0)
              OR (
                COALESCE(${refs.botOwnerHideMyBots}, 1) = 1
                OR ${refs.permPosterId} IS NOT NULL
                OR ${refs.permReadId} IS NOT NULL
              )
            )
          )
        )
      )
    )
  )`;
}

/** Shared direct-scope (dm / group_dm / work_thread) readability predicate. */
export function buildDirectChannelReadableWhereSql(refs: {
  channelType: SQLWrapper;
  channelCreatorId: SQLWrapper;
  viewerId: SQLWrapper;
  viewerIsBot: SQLWrapper;
  viewerOwnerUserId: SQLWrapper;
  viewerDeletedAt: SQLWrapper;
  selfAccessChannelId: SQLWrapper;
  viewerBotIsActive: SQLWrapper;
}) {
  return sql<boolean>`(
    ${refs.viewerId} IS NOT NULL
    AND (
      (${refs.channelType} = 'work_thread' AND ${refs.channelCreatorId} = ${refs.viewerId} AND ${refs.viewerDeletedAt} IS NULL)
      OR (
        ${refs.selfAccessChannelId} IS NOT NULL
        AND (
          ${refs.channelType} <> 'work_thread'
          OR (
            +${refs.viewerIsBot} = 1
            AND ${refs.viewerOwnerUserId} = ${refs.channelCreatorId}
            AND ${refs.viewerDeletedAt} IS NULL
            AND ${refs.viewerBotIsActive} = 1
          )
        )
      )
    )
  )`;
}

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
  const directPred = buildDirectChannelReadableWhereSql({
    channelType: sql`wt_ch.type`,
    channelCreatorId: sql`wt_ch.creator_id`,
    viewerId: sql`wt_u.id`,
    viewerIsBot: sql`wt_u."isBot"`,
    viewerOwnerUserId: sql`wt_u."ownerUserId"`,
    viewerDeletedAt: sql`wt_u."deletedAt"`,
    selfAccessChannelId: sql`wt_m.channel_id`,
    viewerBotIsActive: sql`wt_b.is_active`,
  });
  const serverPred = buildServerAnchorReadableWhereSql({
    channelServerId: channel.serverId,
    anchorId: sql`readable_anchor.id`,
    anchorType: sql`readable_anchor.type`,
    anchorServerId: sql`readable_anchor.server_id`,
    anchorCreatorId: sql`readable_anchor.creator_id`,
    anchorBotDefaultPermission: sql`readable_anchor.bot_default_permission`,
    anchorCategoryPrivate: sql`readable_category.private`,
    userId,
    viewerId: sql`readable_perm_user.id`,
    viewerIsBot: sql`readable_perm_user."isBot"`,
    viewerOwnerUserId: sql`readable_perm_user."ownerUserId"`,
    selfMemberId: sql`readable_self_member.id`,
    selfMemberRole: sql`readable_self_member.role`,
    selfAccessId: sql`readable_self_access.id`,
    permNoneId: sql`readable_self_perm_none.id`,
    permPosterId: sql`readable_self_poster.id`,
    permReadId: sql`readable_self_perm_read.id`,
    botOwnerHideMyBots: sql`readable_bot_owner.hide_my_bots`,
    botOwnerAllowInPrivate: sql`readable_bot_owner.allow_bot_in_private_without_owner`,
    ...(opts?.includeUnattendedPrivateBots ? {} : { botOwnerAccessId: sql`readable_bot_owner_access.id` }),
  });
  return sql<boolean>`(
    case
      when ${channel.type} in ('dm', 'group_dm', 'work_thread') then exists(
        select 1 from community_channel as wt_ch
        left join "user" as wt_u on wt_u.id = ${userId}
        left join ${communityChannelMember} as wt_m
          on wt_m.channel_id = wt_ch.id and wt_m.user_id = wt_u.id and wt_m.relation = 'access'
        left join community_bot_binding as wt_b on wt_b.user_id = wt_u.id
        where wt_ch.id = ${channel.id} and ${directPred}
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
          and ${serverPred}
      )
    end
  )`;
}

type FlatViewerUserRef = {
  id: SQLWrapper;
  isBot: SQLWrapper;
  ownerUserId: SQLWrapper;
  deletedAt: SQLWrapper;
};

/**
 * Flat-join channel readability plan (0 correlated EXISTS, 10-11 PK/UNIQUE LEFT JOINs)
 * reusing `buildDirectChannelReadableWhereSql` and `buildServerAnchorReadableWhereSql`.
 */
export function createFlatChannelReadablePlan(
  prefix: string,
  userId: string | SQLWrapper,
  opts?: {
    viewerUser?: FlatViewerUserRef;
    prefetchedAnchor?: {
      channel: ReturnType<typeof aliasedTable<typeof communityChannel>>;
      category: ReturnType<typeof alias<typeof communityCategory, string>>;
    };
  },
) {
  const anchorCh = opts?.prefetchedAnchor?.channel ?? aliasedTable(communityChannel, `${prefix}_anchor`);
  const anchorCat = opts?.prefetchedAnchor?.category ?? alias(communityCategory, `${prefix}_cat`);
  const viewerU = opts?.viewerUser ?? alias(user, `${prefix}_u`);
  const viewerBot = alias(communityBotBinding, `${prefix}_bot`);
  const selfSm = alias(communityServerMember, `${prefix}_sm`);
  const botOwnerSm = alias(communityServerMember, `${prefix}_owner_sm`);
  const selfAccess = alias(communityChannelMember, `${prefix}_access`);
  const botOwnerAccess = alias(communityChannelMember, `${prefix}_owner_access`);
  const permNone = alias(communityChannelMember, `${prefix}_pnone`);
  const permPoster = alias(communityChannelMember, `${prefix}_pposter`);
  const permRead = alias(communityChannelMember, `${prefix}_pread`);
  const anchorIdExpr = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;
  const effectiveServerExpr = sql<string | null>`COALESCE(${communityChannel.serverId}, ${anchorCh.serverId})`;

  const apply = <TQuery extends { leftJoin: (...args: any[]) => any }>(query: TQuery): TQuery => {
    let joined = opts?.prefetchedAnchor
      ? query
      : query
          .leftJoin(anchorCh, eq(anchorCh.id, anchorIdExpr))
          .leftJoin(anchorCat, eq(anchorCat.id, anchorCh.categoryId));
    if (!opts?.viewerUser) {
      joined = joined.leftJoin(viewerU, and(eq(viewerU.id, userId), isNull(viewerU.deletedAt)));
    }
    return joined
      .leftJoin(viewerBot, and(sql`+${viewerU.isBot} = 1`, eq(viewerBot.userId, viewerU.id)))
      .leftJoin(selfSm, and(eq(selfSm.serverId, effectiveServerExpr), eq(selfSm.userId, userId)))
      .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorCh.id), eq(selfAccess.userId, userId), eq(selfAccess.relation, "access")))
      .leftJoin(permNone, and(eq(permNone.channelId, anchorCh.id), eq(permNone.userId, viewerU.id), eq(permNone.relation, "perm_none")))
      .leftJoin(permPoster, and(sql`+${viewerU.isBot} = 1`, eq(permPoster.channelId, anchorCh.id), eq(permPoster.userId, viewerU.id), eq(permPoster.relation, "poster")))
      .leftJoin(permRead, and(sql`+${viewerU.isBot} = 1`, eq(permRead.channelId, anchorCh.id), eq(permRead.userId, viewerU.id), eq(permRead.relation, "perm_read")))
      .leftJoin(botOwnerSm, and(sql`+${viewerU.isBot} = 1`, eq(botOwnerSm.serverId, anchorCh.serverId), eq(botOwnerSm.userId, viewerU.ownerUserId)))
      .leftJoin(
        botOwnerAccess,
        and(
          sql`+${viewerU.isBot} = 1`,
          eq(anchorCat.private, 1),
          eq(botOwnerAccess.channelId, anchorCh.id),
          eq(botOwnerAccess.userId, viewerU.ownerUserId),
          eq(botOwnerAccess.relation, "access"),
        ),
      ) as TQuery;
  };

  const activeUserGuard = opts?.viewerUser ? sql`AND +${viewerU.deletedAt} IS NULL` : sql``;
  const where = sql<boolean>`(
    CASE
      WHEN ${communityChannel.type} IN ('dm', 'group_dm', 'work_thread') THEN (
        ${buildDirectChannelReadableWhereSql({
          channelType: communityChannel.type,
          channelCreatorId: communityChannel.creatorId,
          viewerId: viewerU.id,
          viewerIsBot: viewerU.isBot,
          viewerOwnerUserId: viewerU.ownerUserId,
          viewerDeletedAt: viewerU.deletedAt,
          selfAccessChannelId: selfAccess.channelId,
          viewerBotIsActive: viewerBot.isActive,
        })}
        ${activeUserGuard}
      )
      ELSE (
        ${viewerU.id} IS NOT NULL
        ${activeUserGuard}
        AND ${buildServerAnchorReadableWhereSql({
          channelServerId: effectiveServerExpr,
          anchorId: anchorCh.id,
          anchorType: anchorCh.type,
          anchorServerId: anchorCh.serverId,
          anchorCreatorId: anchorCh.creatorId,
          anchorBotDefaultPermission: anchorCh.botDefaultPermission,
          anchorCategoryPrivate: anchorCat.private,
          userId,
          viewerId: viewerU.id,
          viewerIsBot: viewerU.isBot,
          viewerOwnerUserId: viewerU.ownerUserId,
          selfMemberId: selfSm.id,
          selfMemberRole: selfSm.role,
          selfAccessId: selfAccess.id,
          permNoneId: permNone.id,
          permPosterId: permPoster.id,
          permReadId: permRead.id,
          botOwnerHideMyBots: botOwnerSm.hideMyBots,
          botOwnerAllowInPrivate: botOwnerSm.allowBotInPrivateWithoutOwner,
          botOwnerAccessId: botOwnerAccess.id,
        })}
      )
    END
  )`;

  return { apply, where, viewerUser: viewerU, anchorCategory: anchorCat, anchorChannel: anchorCh };
}

export function applyFlatChannelReadableFilter<TQuery extends { leftJoin: (...args: any[]) => any }>(
  query: TQuery,
  prefix: string,
  userId: string | SQLWrapper,
  opts?: {
    viewerUser?: FlatViewerUserRef;
    prefetchedAnchor?: {
      channel: ReturnType<typeof aliasedTable<typeof communityChannel>>;
      category: ReturnType<typeof alias<typeof communityCategory, string>>;
    };
  },
): {
  query: TQuery;
  where: SQL<boolean>;
  viewerUser: FlatViewerUserRef;
  anchorCategory: ReturnType<typeof alias<typeof communityCategory, string>>;
  anchorChannel: ReturnType<typeof aliasedTable<typeof communityChannel>>;
} {
  const plan = createFlatChannelReadablePlan(prefix, userId, opts);
  return {
    query: plan.apply(query),
    where: plan.where,
    viewerUser: plan.viewerUser,
    anchorCategory: plan.anchorCategory,
    anchorChannel: plan.anchorChannel,
  };
}

/**
 * Single-query SQL form of canonical `Hide My Bots` / `hide as human`
 * classification (`resolveHiddenBotIds` / `scopeForChannel`) for a human
 * viewer `viewerUserId` in `channel` (0 extra D1 waves, 0 full-table scans):
 * - A message author is a **visible bot** iff `author.isBot = 1` AND:
 *   1. `author.ownerUserId = viewerUserId` (viewer's own bot — always visible as bot), OR
 *   2. server channel (`channel.serverId IS NOT NULL`) AND `COALESCE(owner_sm.hide_my_bots, 1) = 0`, OR
 *   3. non-server non-`work_thread` channel (`dm`/`group_dm`/group thread) AND an `accepted`
 *      `community_friendship` row connects `viewerUserId` and `author.id`.
 * - Otherwise (`isHumanOrHiddenBotWhere`), the author is either a human (`isBot = 0`)
 *   or a foreign bot masked as human in `channel`'s scope.
 * Both LEFT JOINs are guarded by `+author.isBot = 1` so human authors
 * short-circuit with zero extra index seeks.
 */
export function createAuthorVisibleBotPlan(
  prefix: string,
  viewerUserId: string | SQLWrapper,
  refs: {
    author: { id: SQLWrapper; isBot: SQLWrapper; ownerUserId: SQLWrapper };
    channel?: { serverId: SQLWrapper; type: SQLWrapper };
  },
) {
  const ownerSm = alias(communityServerMember, `${prefix}_owner_sm`);
  const friend = alias(communityFriendship, `${prefix}_fr`);
  const { author } = refs;
  const channel = refs.channel ?? { serverId: communityChannel.serverId, type: communityChannel.type };

  // Single O(1) UNIQUE seek on uq_friendship_active(MIN(requester_id, addressee_id), MAX(requester_id, addressee_id))
  // WHERE status IN ('pending', 'accepted'), plus single O(1) UNIQUE seek on uq_server_member_server_user.
  // Both LEFT JOINs are guarded by `+author.isBot = 1` so human authors short-circuit with zero seeks.
  const apply = <TQuery extends { leftJoin: (...args: any[]) => any }>(query: TQuery): TQuery =>
    query
      .leftJoin(
        ownerSm,
        and(
          sql`+${author.isBot} = 1`,
          isNotNull(channel.serverId),
          eq(ownerSm.serverId, channel.serverId),
          eq(ownerSm.userId, author.ownerUserId),
        ),
      )
      .leftJoin(
        friend,
        and(
          sql`+${author.isBot} = 1`,
          isNull(channel.serverId),
          sql`${channel.type} <> 'work_thread'`,
          sql`MIN(${friend.requesterId}, ${friend.addresseeId}) = MIN(${viewerUserId}, ${author.id})`,
          sql`MAX(${friend.requesterId}, ${friend.addresseeId}) = MAX(${viewerUserId}, ${author.id})`,
          sql`${friend.status} IN ('pending', 'accepted')`,
          sql`+${friend.status} = 'accepted'`,
        ),
      ) as TQuery;

  const isVisibleBotWhere = sql<boolean>`(
    +${author.isBot} = 1
    AND (
      COALESCE(${author.ownerUserId}, '') = ${viewerUserId}
      OR (${channel.serverId} IS NOT NULL AND COALESCE(${ownerSm.hideMyBots}, 1) = 0)
      OR (
        ${channel.serverId} IS NULL
        AND ${channel.type} <> 'work_thread'
        AND ${friend.id} IS NOT NULL
      )
    )
  )`;

  const isHumanOrHiddenBotWhere = sql<boolean>`(
    +${author.isBot} = 0
    OR (
      COALESCE(${author.ownerUserId}, '') <> ${viewerUserId}
      AND (
        (${channel.serverId} IS NOT NULL AND COALESCE(${ownerSm.hideMyBots}, 1) = 1)
        OR (
          ${channel.serverId} IS NULL
          AND (${channel.type} = 'work_thread' OR ${friend.id} IS NULL)
        )
      )
    )
  )`;

  const isVisibleBotSelect = sql<number>`CASE WHEN ${isVisibleBotWhere} THEN 1 ELSE 0 END`;

  return { apply, isVisibleBotWhere, isHumanOrHiddenBotWhere, isVisibleBotSelect };
}
