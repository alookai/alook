import { aliasedTable, and, eq, isNotNull, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "../..";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import { inJsonTextSetSql } from "../json-set";

const mapNullableBool = (value: unknown): boolean | null =>
  value === null || value === undefined ? null : value === true || value === 1;

/**
 * Resolves a bot's effective per-server boolean flag from its own
 * `community_server_member` row, returning `null` (fail-closed) whenever either
 * the owner's or the bot's membership row is absent from the server.
 */
export function effectiveBotFlagSql(ownerMemberId: SQLWrapper, botFlag: SQLWrapper) {
  return sql<boolean | null>`
    CASE WHEN ${ownerMemberId} IS NULL THEN NULL ELSE ${botFlag} END
  `.mapWith(mapNullableBool);
}

function buildUnattendedPrivateBotGuardSql(refs: {
  anchorType: SQLWrapper;
  anchorServerId: SQLWrapper;
  anchorCreatorId: SQLWrapper;
  anchorCategoryPrivate: SQLWrapper;
  viewerIsBot: SQLWrapper;
  viewerOwnerUserId: SQLWrapper;
  botOwnerAllowInPrivate: SQLWrapper;
  botOwnerAccessId: SQLWrapper;
  botOwnerMemberId?: SQLWrapper;
}): SQL<boolean> {
  const ownerValidGuard = refs.botOwnerMemberId ? sql`${refs.botOwnerMemberId} IS NOT NULL AND ` : sql``;
  return sql<boolean>`(
    (${refs.anchorServerId} IS NULL OR +${refs.viewerIsBot} = 0)
    OR (COALESCE(${refs.anchorCategoryPrivate}, 0) = 0 OR ${refs.viewerOwnerUserId} IS NULL)
    OR (
      COALESCE(${refs.botOwnerAllowInPrivate}, 0) = 1
      OR (
        ${refs.anchorType} NOT IN ('group_dm', 'dm')
        AND ${ownerValidGuard}${refs.anchorCreatorId} IS NOT NULL
        AND ${refs.anchorCreatorId} = ${refs.viewerOwnerUserId}
      )
    )
    OR ${refs.botOwnerAccessId} IS NOT NULL
  )`;
}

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
  botOwnerMemberId?: SQLWrapper;
}) {
  const unattendedGuard = refs.botOwnerAccessId
    ? sql`AND ${buildUnattendedPrivateBotGuardSql({ ...refs, botOwnerAccessId: refs.botOwnerAccessId })}`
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
                COALESCE(${refs.botOwnerHideMyBots}, 0) = 1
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

/** Shared direct-scope (dm / group_dm) readability predicate. */
export function buildDirectChannelReadableWhereSql(refs: {
  viewerId: SQLWrapper;
  selfAccessChannelId: SQLWrapper;
}) {
  return sql<boolean>`(${refs.viewerId} IS NOT NULL AND ${refs.selfAccessChannelId} IS NOT NULL)`;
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
    botOwnerHideMyBots: sql`
      CASE WHEN readable_bot_owner.id IS NULL THEN NULL ELSE readable_self_member.hide_my_bots END
    `,
    botOwnerAllowInPrivate: sql`
      CASE WHEN readable_bot_owner.id IS NULL THEN NULL ELSE readable_self_member.allow_bot_in_private_without_owner END
    `,
    ...(opts?.includeUnattendedPrivateBots ? {} : { botOwnerAccessId: sql`readable_bot_owner_access.id` }),
  });
  return sql<boolean>`(
    case
      when ${channel.type} in ('dm', 'group_dm') then exists(
        select 1 from "user" as direct_u
        inner join ${communityChannelMember} as direct_m
          on direct_m.channel_id = ${channel.id}
          and direct_m.user_id = direct_u.id
          and direct_m.relation = 'access'
        where direct_u.id = ${userId}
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
    validateBotOwner?: boolean;
  },
) {
  const anchorCh = opts?.prefetchedAnchor?.channel ?? aliasedTable(communityChannel, `${prefix}_anchor`);
  const anchorCat = opts?.prefetchedAnchor?.category ?? alias(communityCategory, `${prefix}_cat`);
  const viewerU = opts?.viewerUser ?? alias(user, `${prefix}_u`);
  const selfSm = alias(communityServerMember, `${prefix}_sm`);
  const ownerPlan = opts?.validateBotOwner
    ? createBotOwnerMemberJoinPlan(prefix, { botUser: viewerU, serverId: anchorCh.serverId })
    : null;
  const botOwnerSm = ownerPlan?.ownerMember ?? alias(communityServerMember, `${prefix}_owner_sm`);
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
    joined = joined
      .leftJoin(selfSm, and(eq(selfSm.serverId, effectiveServerExpr), eq(selfSm.userId, userId)))
      .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorCh.id), eq(selfAccess.userId, userId), eq(selfAccess.relation, "access")))
      .leftJoin(permNone, and(eq(permNone.channelId, anchorCh.id), eq(permNone.userId, viewerU.id), eq(permNone.relation, "perm_none")))
      .leftJoin(permPoster, and(sql`+${viewerU.isBot} = 1`, eq(permPoster.channelId, anchorCh.id), eq(permPoster.userId, viewerU.id), eq(permPoster.relation, "poster")))
      .leftJoin(
        permRead,
        and(
          sql`+${viewerU.isBot} = 1`,
          eq(permRead.channelId, anchorCh.id),
          eq(permRead.userId, viewerU.id),
          eq(permRead.relation, "perm_read"),
        ),
      );
    joined = ownerPlan
      ? ownerPlan.apply(joined)
      : joined.leftJoin(
          botOwnerSm,
          and(
            sql`+${viewerU.isBot} = 1`,
            eq(botOwnerSm.serverId, anchorCh.serverId),
            eq(botOwnerSm.userId, viewerU.ownerUserId),
          ),
        );
    return joined
      .leftJoin(
        botOwnerAccess,
        and(
          sql`+${viewerU.isBot} = 1`,
          eq(anchorCat.private, 1),
          ...(ownerPlan ? [isNotNull(botOwnerSm.id)] : []),
          eq(botOwnerAccess.channelId, anchorCh.id),
          eq(botOwnerAccess.userId, viewerU.ownerUserId),
          eq(botOwnerAccess.relation, "access"),
        ),
      ) as TQuery;
  };

  const activeUserGuard = opts?.viewerUser ? sql`AND +${viewerU.deletedAt} IS NULL` : sql``;
  const directWhere = sql<boolean>`(
    ${buildDirectChannelReadableWhereSql({
      viewerId: viewerU.id,
      selfAccessChannelId: selfAccess.channelId,
    })}
    ${activeUserGuard}
  )`;
  const serverRefs = {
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
    botOwnerHideMyBots: sql`
      CASE WHEN ${botOwnerSm.id} IS NULL THEN NULL ELSE ${selfSm.hideMyBots} END
    `,
    botOwnerAllowInPrivate: sql`
      CASE WHEN ${botOwnerSm.id} IS NULL THEN NULL ELSE ${selfSm.allowBotInPrivateWithoutOwner} END
    `,
    ...(ownerPlan ? { botOwnerMemberId: botOwnerSm.id } : {}),
  };
  const unattendedGuard = buildUnattendedPrivateBotGuardSql({
    ...serverRefs,
    botOwnerAccessId: botOwnerAccess.id,
  });
  const readableWithoutUnattended = buildServerAnchorReadableWhereSql(serverRefs);
  const where = sql<boolean>`(
    CASE
      WHEN ${communityChannel.type} IN ('dm', 'group_dm') THEN ${directWhere}
      ELSE (
        ${viewerU.id} IS NOT NULL
        ${activeUserGuard}
        AND ${buildServerAnchorReadableWhereSql({ ...serverRefs, botOwnerAccessId: botOwnerAccess.id })}
      )
    END
  )`;

  return {
    apply,
    where,
    directWhere,
    unattendedGuard,
    readableWithoutUnattended,
    selfSm,
    ownerMemberId: botOwnerSm.id,
    anchorChannel: anchorCh,
  };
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
  anchorChannel: ReturnType<typeof aliasedTable<typeof communityChannel>>;
} {
  const plan = createFlatChannelReadablePlan(prefix, userId, opts);
  return {
    query: plan.apply(query),
    where: plan.where,
    anchorChannel: plan.anchorChannel,
  };
}

/**
 * Canonical fail-closed owner-validity LEFT JOIN pair for queries that already
 * hold the bot's `community_server_member` row: `ownerMember` matches ONLY when
 * `botUser` is a bot whose owner exists (`ownerUser.deletedAt IS NULL`), is
 * distinct from the bot (`ownerUserId <> id`), and belongs to `serverId`.
 * Both joins are guarded by `+botUser.isBot = 1` so human rows do 0 seeks.
 */
export function createBotOwnerMemberJoinPlan(
  prefix: string,
  refs: {
    botUser: { id: SQLWrapper; isBot: SQLWrapper; ownerUserId: SQLWrapper };
    serverId: string | SQLWrapper;
  },
) {
  const ownerUser = alias(user, `${prefix}_owner_user`);
  const ownerMember = alias(communityServerMember, `${prefix}_owner_member`);
  const { botUser, serverId } = refs;
  const serverGuard = typeof serverId === "string" ? undefined : isNotNull(serverId);

  const apply = <TQuery extends { leftJoin: (...args: any[]) => any }>(query: TQuery): TQuery =>
    query
      .leftJoin(
        ownerUser,
        and(
          sql`+${botUser.isBot} = 1`,
          ...(serverGuard ? [serverGuard] : []),
          eq(ownerUser.id, botUser.ownerUserId),
          isNull(ownerUser.deletedAt),
          ne(botUser.ownerUserId, botUser.id),
        ),
      )
      .leftJoin(
        ownerMember,
        and(
          sql`+${botUser.isBot} = 1`,
          ...(serverGuard ? [serverGuard] : []),
          eq(ownerMember.serverId, serverId),
          eq(ownerMember.userId, botUser.ownerUserId),
          isNotNull(ownerUser.id),
        ),
      ) as TQuery;

  return {
    apply,
    ownerUser,
    ownerMember,
    effectiveFlag: (botFlag: SQLWrapper) => effectiveBotFlagSql(ownerMember.id, botFlag),
  };
}

/**
 * Raw SQL twin of `createBotOwnerMemberJoinPlan` for raw `EXISTS` subqueries
 * (e.g. `survivingHumanGuard`) that cannot use Drizzle query-builder `leftJoin`.
 */
export function buildBotOwnerValidRawJoinSql(
  botUserAlias: string,
  serverIdExpr: string,
  prefix: string,
): SQL {
  const u = sql.raw(botUserAlias);
  const s = sql.raw(serverIdExpr);
  const ou = sql.raw(`${prefix}_owner_user`);
  const om = sql.raw(`${prefix}_owner_member`);
  return sql`
    LEFT JOIN ${user} AS ${ou}
      ON +${u}.isBot = 1
      AND ${s} IS NOT NULL
      AND ${ou}.id = ${u}."ownerUserId"
      AND ${ou}.deletedAt IS NULL
      AND ${u}."ownerUserId" != ${u}.id
    LEFT JOIN ${communityServerMember} AS ${om}
      ON +${u}.isBot = 1
      AND ${s} IS NOT NULL
      AND ${om}.server_id = ${s}
      AND ${om}.user_id = ${u}."ownerUserId"
      AND ${ou}.id IS NOT NULL
  `;
}

/**
 * Canonical fail-closed server-bot visibility LEFT JOIN triple:
 * yields `botMember.hideMyBots` ONLY when `botUser` is a bot whose owner exists
 * (`ownerUser.deletedAt IS NULL`), belongs to `serverId` (`ownerMember.id IS NOT NULL`),
 * and is distinct from the bot (`botUser.ownerUserId <> botUser.id`); otherwise NULL.
 * All 3 joins are guarded by `+botUser.isBot = 1` so human rows short-circuit with 0 seeks.
 */
export function createServerBotVisibilityJoinPlan(
  prefix: string,
  refs: {
    botUser: { id: SQLWrapper; isBot: SQLWrapper; ownerUserId: SQLWrapper };
    serverId: string | SQLWrapper;
  },
) {
  const ownerPlan = createBotOwnerMemberJoinPlan(prefix, refs);
  const botMember = alias(communityServerMember, `${prefix}_bot_sm`);
  const { botUser, serverId } = refs;
  const serverGuard = typeof serverId === "string" ? undefined : isNotNull(serverId);

  const apply = <TQuery extends { leftJoin: (...args: any[]) => any }>(query: TQuery): TQuery =>
    ownerPlan
      .apply(query)
      .leftJoin(
        botMember,
        and(
          sql`+${botUser.isBot} = 1`,
          ...(serverGuard ? [serverGuard] : []),
          eq(botMember.serverId, serverId),
          eq(botMember.userId, botUser.id),
          isNotNull(ownerPlan.ownerMember.id),
        ),
      ) as TQuery;

  return {
    apply,
    ownerUser: ownerPlan.ownerUser,
    ownerMember: ownerPlan.ownerMember,
    botMember,
    ownerHideMyBots: botMember.hideMyBots,
  };
}

/**
 * Single-query SQL form of canonical `Hide My Bots` / `hide as human`
 * classification (`resolveHiddenBotIds` / `scopeForChannel`) for a human
 * viewer `viewerUserId` in `channel` (0 extra D1 waves, 0 full-table scans):
 * - A message author is a **visible bot** iff `author.isBot = 1` AND:
 *   1. `author.ownerUserId = viewerUserId` (viewer's own bot — always visible as bot), OR
 *   2. server channel (`channel.serverId IS NOT NULL`) AND canonical server-bot visibility
 *      (`ownerUser.deletedAt IS NULL`, `ownerMember.id IS NOT NULL`, `ownerUserId != author.id`,
 *      `botMember.hideMyBots = 0`), OR
 *   3. non-server channel (`dm`/`group_dm`/group thread) AND an `accepted`
 *      `community_friendship` row connects `viewerUserId` and `author.id`.
 * - Otherwise (`isHumanOrHiddenBotWhere`), the author is either a human (`isBot = 0`)
 *   or a foreign/orphan bot masked as human in `channel`'s scope.
 * All LEFT JOINs are guarded by `+author.isBot = 1` so human authors
 * short-circuit with zero extra index seeks.
 */
export function createAuthorVisibleBotPlan(
  prefix: string,
  viewerUserId: string | SQLWrapper,
  refs: {
    author: { id: SQLWrapper; isBot: SQLWrapper; ownerUserId: SQLWrapper };
    channel?: { serverId: SQLWrapper; type?: SQLWrapper };
  },
) {
  const { author } = refs;
  const channel = refs.channel ?? { serverId: communityChannel.serverId };
  const serverVis = createServerBotVisibilityJoinPlan(prefix, {
    botUser: author,
    serverId: channel.serverId,
  });
  const friend = alias(communityFriendship, `${prefix}_fr`);

  // Single O(1) UNIQUE seek on uq_friendship_active(MIN(requester_id, addressee_id), MAX(requester_id, addressee_id))
  // WHERE status IN ('pending', 'accepted'), plus canonical server-bot seeks on PK/uq_server_member_server_user.
  // All LEFT JOINs are guarded by `+author.isBot = 1` so human authors short-circuit with zero seeks.
  const apply = <TQuery extends { leftJoin: (...args: any[]) => any }>(query: TQuery): TQuery =>
    serverVis
      .apply(query)
      .leftJoin(
        friend,
        and(
          sql`+${author.isBot} = 1`,
          isNull(channel.serverId),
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
      OR (${channel.serverId} IS NOT NULL AND COALESCE(${serverVis.ownerHideMyBots}, 1) = 0)
      OR (${channel.serverId} IS NULL AND ${friend.id} IS NOT NULL)
    )
  )`;

  const isHumanOrHiddenBotWhere = sql<boolean>`(
    +${author.isBot} = 0
    OR (
      COALESCE(${author.ownerUserId}, '') <> ${viewerUserId}
      AND (
        (${channel.serverId} IS NOT NULL AND COALESCE(${serverVis.ownerHideMyBots}, 1) = 1)
        OR (${channel.serverId} IS NULL AND ${friend.id} IS NULL)
      )
    )
  )`;

  const isVisibleBotSelect = sql<number>`CASE WHEN ${isVisibleBotWhere} THEN 1 ELSE 0 END`;

  return { apply, isVisibleBotWhere, isHumanOrHiddenBotWhere, isVisibleBotSelect };
}

export const VIEWER_BOT_OWNER_MEMBER = alias(communityServerMember, "viewer_bot_owner_member");
export const VIEWER_BOT_OWNER_ACCESS = alias(communityChannelMember, "viewer_bot_owner_access");

export const VIEWER_BOT_VISIBILITY_COLUMNS = {
  viewerIsBot: user.isBot,
  viewerOwnerUserId: user.ownerUserId,
  botOwnerHideMyBots: effectiveBotFlagSql(VIEWER_BOT_OWNER_MEMBER.id, communityServerMember.hideMyBots)
    .as("viewer_bot_hide_my_bots"),
  botOwnerAllowInPrivate: effectiveBotFlagSql(
    VIEWER_BOT_OWNER_MEMBER.id,
    communityServerMember.allowBotInPrivateWithoutOwner,
  ).as("viewer_bot_allow_private"),
  botOwnerAccessId: sql<string | null>`${VIEWER_BOT_OWNER_ACCESS.id}`.as("viewer_bot_owner_access_id"),
} as const;

async function queryChannelVisibleUsers(
  db: Database,
  channelId: string,
  candidateUserIds: readonly string[],
  suppressionViewerId?: string,
): Promise<{ visibleIds: Set<string>; suppressedHiddenIds: Set<string> }> {
  const uniqueIds = [...new Set(candidateUserIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return { visibleIds: new Set(), suppressedHiddenIds: new Set() };

  const plan = createFlatChannelReadablePlan("vis", user.id, { viewerUser: user, validateBotOwner: true });
  const isHiddenToViewer = suppressionViewerId !== undefined
    ? sql<boolean>`(
        NOT (
          (
            ${suppressionViewerId} <> ''
            AND (${user.id} = ${suppressionViewerId} OR COALESCE(${user.ownerUserId}, '') = ${suppressionViewerId})
          )
          OR (${plan.ownerMemberId} IS NOT NULL AND COALESCE(${plan.selfSm.hideMyBots}, 1) = 0)
        )
      )`
    : null;
  const wherePred = isHiddenToViewer
    ? sql<boolean>`(
        CASE
          WHEN ${communityChannel.type} IN ('dm', 'group_dm') THEN ${plan.directWhere}
          ELSE (
            +${user.deletedAt} IS NULL
            AND ${plan.readableWithoutUnattended}
            AND (${plan.unattendedGuard} OR ${isHiddenToViewer})
          )
        END
      )`
    : plan.where;
  const suppressedHidden = isHiddenToViewer
    ? sql<number>`
        CASE WHEN ${communityChannel.type} IN ('dm', 'group_dm') OR ${plan.unattendedGuard} THEN 0 ELSE 1 END
      `
    : sql<number>`0`;
  const rows = await plan
    .apply(
      db
        .select({ userId: user.id, suppressedHidden })
        .from(communityChannel)
        .innerJoin(user, inJsonTextSetSql(user.id, uniqueIds)),
    )
    .where(and(eq(communityChannel.id, channelId), wherePred));

  const visibleIds = new Set<string>();
  const suppressedHiddenIds = new Set<string>();
  for (const row of rows) {
    if (row.suppressedHidden) suppressedHiddenIds.add(row.userId);
    else visibleIds.add(row.userId);
  }
  return { visibleIds, suppressedHiddenIds };
}

export async function filterChannelVisibleUserIds(
  db: Database,
  channelId: string,
  candidateUserIds: readonly string[],
): Promise<Set<string>> {
  return (await queryChannelVisibleUsers(db, channelId, candidateUserIds)).visibleIds;
}

/**
 * Single-query channel visibility filter that also projects whether an otherwise-readable
 * candidate was suppressed solely by the private-channel unattended-bot guard while hidden
 * from `viewerId` (`Hide My Bots` anti-oracle; 0 extra D1 queries).
 */
export function filterChannelVisibleUserIdsWithSuppression(
  db: Database,
  channelId: string,
  candidateUserIds: readonly string[],
  viewerId: string,
): Promise<{ visibleIds: Set<string>; suppressedHiddenIds: Set<string> }> {
  return queryChannelVisibleUsers(db, channelId, candidateUserIds, viewerId);
}
