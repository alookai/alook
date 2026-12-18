import { aliasedTable, eq, and, ne, inArray, count, asc, or, gt, gte, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessageMark,
  communityServerFolder,
  communityServerFolderItem,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
  DEFAULT_MEMBERS_PAGE_SIZE,
  MAX_MEMBERS_PAGE_SIZE,
} from "../../../constants/community";
import { escapeLikePattern } from "../../../lib/sql-like";
import {
  canSeePrivateChannel,
  reachIsParticipantSet,
  visibilityIsDmParticipant,
  visibilityIsGroupMember,
} from "../../../lib/community-roles";
import {
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
} from "../../../lib/community-capabilities";
import { jsonTextSet } from "../json-set";
import { buildCreatorHandoffStatement, resolveChannelAccessContext } from "./channel";
import { buildDeleteChannelPinsForUsersInChannelsStatement } from "./thread-pin";
import { buildPruneServerRailStatement } from "./server-rail";
import { isThreadParticipant } from "./thread";
import { chunk, maxInParams } from "../chunk";

export async function addMember(
  db: Database,
  data: { serverId: string; userId: string; role?: string }
) {
  const rows = await db
    .insert(communityServerMember)
    .values({ serverId: data.serverId, userId: data.userId, role: data.role ?? "member" })
    .returning();
  return rows[0]!;
}

/**
 * Removes a server member and the owner's in-server bots in one D1 batch.
 * The target delete is scoped by both ids so a stale/cross-server member id
 * cannot make the cascade appear successful.
 */
export function buildMemberRemovalCleanupStatements(
  db: Database,
  serverId: string,
  targetUserId: string,
  botUserIds: string[],
) {
  const removedUserIds = [...new Set([targetUserId, ...botUserIds])];
  const handoffCreators = buildCreatorHandoffStatement(
    db,
    { kind: "server", serverId },
    removedUserIds,
  );
  const cleanupFolderItems = db
    .delete(communityServerFolderItem)
    .where(and(
      eq(communityServerFolderItem.serverId, serverId),
      sql`EXISTS (
        SELECT 1
        FROM ${communityServerFolder}
        JOIN json_each(${JSON.stringify(removedUserIds)}) AS removed_user
          ON CAST(removed_user.value AS TEXT) = ${communityServerFolder.userId}
        WHERE ${communityServerFolder.id} = ${communityServerFolderItem.folderId}
      )`,
    ));
  const cleanupEmptyFolders = db
    .delete(communityServerFolder)
    .where(and(
      inArray(communityServerFolder.userId, jsonTextSet(db, removedUserIds)),
      sql`NOT EXISTS (
        SELECT 1
        FROM ${communityServerFolderItem}
        WHERE ${communityServerFolderItem.folderId} = ${communityServerFolder.id}
      )`,
    ));
  const pruneServerRails = buildPruneServerRailStatement(db, removedUserIds, serverId);
  const cleanupBotFollows = db
    .delete(communityBotChannelFollow)
    .where(and(
      inArray(communityBotChannelFollow.botId, jsonTextSet(db, removedUserIds)),
      eq(communityBotChannelFollow.serverId, serverId),
    ))
    .returning({
      botId: communityBotChannelFollow.botId,
      channelId: communityBotChannelFollow.channelId,
      serverId: communityBotChannelFollow.serverId,
    });
  const serverChannelIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.serverId, serverId));
  const cleanupChannelMemberships = db
    .delete(communityChannelMember)
    .where(and(
      inArray(communityChannelMember.channelId, serverChannelIds),
      inArray(communityChannelMember.userId, jsonTextSet(db, removedUserIds)),
    ));
  const cleanupMessageMarks = db
    .delete(communityMessageMark)
    .where(and(
      inArray(communityMessageMark.channelId, serverChannelIds),
      inArray(communityMessageMark.userId, jsonTextSet(db, removedUserIds)),
    ));
  const cleanupChannelPins = buildDeleteChannelPinsForUsersInChannelsStatement(
    db,
    removedUserIds,
    serverChannelIds,
  );
  const removeBots = removeOwnerBotsFromServerStatement(db, serverId, botUserIds);
  return {
    handoffCreators,
    cleanupFolderItems,
    cleanupEmptyFolders,
    pruneServerRails,
    cleanupBotFollows,
    cleanupChannelMemberships,
    cleanupMessageMarks,
    cleanupChannelPins,
    removeBots,
  };
}

export async function removeMemberAndOwnerBots(
  db: Database,
  memberId: string,
  serverId: string,
  targetUserId: string,
  botUserIds: string[],
) {
  const cleanup = buildMemberRemovalCleanupStatements(db, serverId, targetUserId, botUserIds);
  const removeTarget = db
    .delete(communityServerMember)
    .where(
      and(
        eq(communityServerMember.id, memberId),
        eq(communityServerMember.serverId, serverId),
      ),
    )
    .returning();
  const results = (await db.batch([
    cleanup.handoffCreators,
    cleanup.cleanupFolderItems,
    cleanup.cleanupEmptyFolders,
    cleanup.pruneServerRails,
    cleanup.cleanupBotFollows,
    cleanup.cleanupChannelMemberships,
    cleanup.cleanupMessageMarks,
    removeTarget,
    cleanup.removeBots,
    cleanup.cleanupChannelPins,
  ] as any)) as any[];
  const removed = (results[7] as Array<typeof communityServerMember.$inferSelect>)[0] ?? null;
  if (!removed) return null;
  const removedBotFollows = (results[4] as Array<{
    botId: string;
    channelId: string;
    serverId: string | null;
  }>) ?? [];
  return { ...removed, removedBotFollows };
}

export async function updateRole(db: Database, memberId: string, role: string) {
  const rows = await db
    .update(communityServerMember)
    .set({ role })
    .where(eq(communityServerMember.id, memberId))
    .returning();
  return rows[0] ?? null;
}

export async function listMembers(
  db: Database,
  serverId: string,
  opts?: { limit?: number },
) {
  // deletedAt filter — a bot (or a soft-deleted human) is hidden from every
  // member list. History surfaces still hydrate cached name/avatar via
  // `getUsersByIds` (which never filters `deletedAt`), so tombstone rendering
  // still works.
  // Return type MUST NOT include isBot/ownerUserId — the route response
  // projection is responsible for owner-scoped `isBot` gating.
  const query = db
    .select({
      id: communityServerMember.id,
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
      role: communityServerMember.role,
      joinedAt: communityServerMember.joinedAt,
      userName: user.name,
      userEmail: user.email,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
      userIsBot: user.isBot,
      userOwnerUserId: user.ownerUserId,
      discriminator: user.discriminator,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .where(and(eq(communityServerMember.serverId, serverId), isNull(user.deletedAt)));
  if (opts?.limit !== undefined) {
    return query
      .orderBy(asc(communityServerMember.joinedAt), asc(communityServerMember.id))
      .limit(opts.limit);
  }
  return query;
}

export async function getMembersByUserIds(
  db: Database,
  serverId: string,
  userIds: string[]
) {
  if (userIds.length === 0) return [];
  const uniqueUserIds = [...new Set(userIds)];
  const ownerMember = alias(communityServerMember, "member_bot_owner");
  return (
    await Promise.all(
      chunk(uniqueUserIds, maxInParams(1)).map((ids) =>
        db
          .select({
            id: communityServerMember.id,
            serverId: communityServerMember.serverId,
            userId: communityServerMember.userId,
            role: communityServerMember.role,
            joinedAt: communityServerMember.joinedAt,
            userName: user.name,
            userEmail: user.email,
            userImage: user.image,
            userAvatarVersion: user.avatarVersion,
            userIsBot: user.isBot,
            userOwnerUserId: user.ownerUserId,
            ownerHideMyBots: ownerMember.hideMyBots,
            discriminator: user.discriminator,
            statusEmoji: communityUserProfile.statusEmoji,
            statusText: communityUserProfile.statusText,
          })
          .from(communityServerMember)
          .innerJoin(user, eq(communityServerMember.userId, user.id))
          .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
          .leftJoin(
            ownerMember,
            and(
              eq(ownerMember.serverId, communityServerMember.serverId),
              eq(ownerMember.userId, user.ownerUserId),
            ),
          )
          .where(
            and(
              eq(communityServerMember.serverId, serverId),
              inArray(communityServerMember.userId, ids),
              isNull(user.deletedAt)
            )
          )
      )
    )
  ).flat();
}

export async function listMemberServerIds(db: Database, userId: string) {
  return (await db.select({ serverId: communityServerMember.serverId }).from(communityServerMember).where(eq(communityServerMember.userId, userId))).map((r) => r.serverId);
}

export async function listServerIdsForUsers(db: Database, userIds: readonly string[]): Promise<Map<string, string[]>> {
  const uniqueUserIds = [...new Set(userIds.filter((id) => id.length > 0))];
  const byUser = new Map<string, string[]>();
  if (uniqueUserIds.length === 0) return byUser;
  const rows = await db.select({ userId: communityServerMember.userId, serverId: communityServerMember.serverId }).from(communityServerMember).where(inArray(communityServerMember.userId, jsonTextSet(db, uniqueUserIds)));
  for (const row of rows) {
    const list = byUser.get(row.userId);
    if (list) list.push(row.serverId);
    else byUser.set(row.userId, [row.serverId]);
  }
  return byUser;
}

export async function listMemberUserIds(db: Database, serverId: string): Promise<string[]> {
  return (await db.select({ userId: communityServerMember.userId }).from(communityServerMember).where(eq(communityServerMember.serverId, serverId))).map((r) => r.userId);
}

export async function countMembers(db: Database, serverId: string): Promise<number> {
  return (await db.select({ cnt: count() }).from(communityServerMember).innerJoin(user, eq(communityServerMember.userId, user.id)).where(and(eq(communityServerMember.serverId, serverId), isNull(user.deletedAt))))[0]?.cnt ?? 0;
}

export type ExcludeChannelMemberFilter = { channelId: string; relation?: "access" | "notify"; excludeUserId?: string | null };

function buildExcludeChannelConditions(db: Database, filter: ExcludeChannelMemberFilter) {
  const relation = filter.relation ?? "access";
  const result = [
    notExists(
      db.select({ id: communityChannelMember.id }).from(communityChannelMember).where(and(
        eq(communityChannelMember.channelId, filter.channelId),
        eq(communityChannelMember.relation, relation),
        eq(communityChannelMember.userId, communityServerMember.userId),
      )),
    ),
  ];
  if (filter.excludeUserId) {
    result.push(ne(communityServerMember.userId, filter.excludeUserId));
  }
  return result;
}

export async function listMembersPaginated(
  db: Database,
  serverId: string,
  opts: {
    cursor?: { joinedAt: string; id: string };
    limit?: number;
    excludeChannel?: ExcludeChannelMemberFilter;
  }
): Promise<{
  members: Array<{
    id: string;
    serverId: string;
    userId: string;
    role: string | null;
    joinedAt: string;
    userName: string | null;
    userEmail: string;
    userImage: string | null;
    userAvatarVersion: number;
    userIsBot: boolean;
    userOwnerUserId: string | null;
    ownerHideMyBots: boolean | null;
    discriminator: string | null;
    statusEmoji: string | null;
    statusText: string | null;
  }>;
  hasMore: boolean;
  cursor: { joinedAt: string; id: string } | undefined;
}> {
  const rawLimit = opts.limit ?? DEFAULT_MEMBERS_PAGE_SIZE;
  const limit = Math.max(1, Math.min(rawLimit, MAX_MEMBERS_PAGE_SIZE));

  const conditions: ReturnType<typeof eq>[] = [
    eq(communityServerMember.serverId, serverId),
  ];

  if (opts.cursor) {
    conditions.push(
      gte(communityServerMember.joinedAt, opts.cursor.joinedAt) as ReturnType<typeof eq>,
      or(
        gt(communityServerMember.joinedAt, opts.cursor.joinedAt),
        and(
          eq(communityServerMember.joinedAt, opts.cursor.joinedAt),
          gt(communityServerMember.id, opts.cursor.id)
        )
      )! as ReturnType<typeof eq>
    );
  }

  if (opts.excludeChannel) {
    conditions.push(...(buildExcludeChannelConditions(db, opts.excludeChannel) as ReturnType<typeof eq>[]));
  }

  conditions.push(isNull(user.deletedAt) as any);
  const ownerMember = alias(communityServerMember, "member_page_bot_owner");
  const rows = await db
    .select({
      id: communityServerMember.id,
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
      role: communityServerMember.role,
      joinedAt: communityServerMember.joinedAt,
      userName: user.name,
      userEmail: user.email,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
      userIsBot: user.isBot,
      userOwnerUserId: user.ownerUserId,
      ownerHideMyBots: ownerMember.hideMyBots,
      discriminator: user.discriminator,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(communityServerMember.joinedAt), asc(communityServerMember.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const members = hasMore ? rows.slice(0, limit) : rows;
  const last = members[members.length - 1];
  const cursor =
    hasMore && last ? { joinedAt: last.joinedAt, id: last.id } : undefined;

  return { members, hasMore, cursor };
}

// Prefix search across name / email for a single server. Ordered by
// user.name ASC, id ASC. Capped at MAX_MEMBERS_PAGE_SIZE.
//
// Blocked users are intentionally NOT filtered here: `listMembers` and
// `listMembersPaginated` don't filter blocked users either, and mixing the
// two semantics would give scroll and search different visible-member sets.
// Block controls DM/mention/reply reach — server membership visibility is a
// separate concern.
export async function searchMembers(
  db: Database,
  serverId: string,
  q: string,
  opts?: {
    limit?: number;
    cursor?: { name: string; id: string };
    excludeChannel?: ExcludeChannelMemberFilter;
  }
) {
  const rawLimit = opts?.limit ?? MAX_MEMBERS_PAGE_SIZE;
  const limit = Math.max(1, Math.min(rawLimit, MAX_MEMBERS_PAGE_SIZE));
  // LIKE escape user input BEFORE appending the prefix wildcard — otherwise a
  // single "%" in the query matches every row.
  const pattern = `${escapeLikePattern(q)}%`;

  const conditions = [
    eq(communityServerMember.serverId, serverId),
    isNull(user.deletedAt),
    sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
  ];
  if (opts?.excludeChannel) {
    conditions.push(...buildExcludeChannelConditions(db, opts.excludeChannel));
  }
  if (opts?.cursor) {
    conditions.push(
      or(
        gt(user.name, opts.cursor.name),
        and(
          eq(user.name, opts.cursor.name),
          gt(communityServerMember.id, opts.cursor.id),
        ),
      )!,
    );
  }

  const ownerMember = alias(communityServerMember, "member_search_bot_owner");
  const rows = await db
    .select({
      id: communityServerMember.id,
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
      role: communityServerMember.role,
      joinedAt: communityServerMember.joinedAt,
      userName: user.name,
      userEmail: user.email,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
      userIsBot: user.isBot,
      userOwnerUserId: user.ownerUserId,
      ownerHideMyBots: ownerMember.hideMyBots,
      discriminator: user.discriminator,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(and(...conditions))
    .orderBy(asc(user.name), asc(communityServerMember.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const members = hasMore ? rows.slice(0, limit) : rows;
  const last = members[members.length - 1];
  const cursor = hasMore && last
    ? { name: last.userName, id: last.id }
    : undefined;

  return { members, hasMore, cursor };
}

export async function getMember(db: Database, serverId: string, userId: string) {
  const rows = await db
    .select()
    .from(communityServerMember)
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, userId)
      )
    );
  return rows[0] ?? null;
}

// Scope-first single-member lookup. `WHERE id = ? AND server_id = ?` — cross
// server memberIds never resolve, so callers don't need to post-check
// ownership. Return shape mirrors `listMembers` (joined against `user` so
// downstream broadcasts have `userName` etc without a second
// round-trip).
export async function getMemberById(
  db: Database,
  memberId: string,
  opts: { serverId: string }
) {
  const rows = await db
    .select({
      id: communityServerMember.id,
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
      role: communityServerMember.role,
      joinedAt: communityServerMember.joinedAt,
      userName: user.name,
      userEmail: user.email,
      userImage: user.image,
      userAvatarVersion: user.avatarVersion,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .where(
      and(
        eq(communityServerMember.id, memberId),
        eq(communityServerMember.serverId, opts.serverId)
      )
    );
  return rows[0] ?? null;
}

export async function getMemberships(db: Database, userId: string, serverIds: string[]) {
  if (serverIds.length === 0) return [];
  const ids = jsonTextSet(db, [...new Set(serverIds)]);
  return db
    .select()
    .from(communityServerMember)
    .where(
      and(
        eq(communityServerMember.userId, userId),
        inArray(communityServerMember.serverId, ids)
      )
    );
}

export async function listOwnerBotsInServer(
  db: Database,
  serverId: string,
  ownerUserId: string
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(communityServerMember, eq(communityServerMember.userId, user.id))
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        isNull(user.deletedAt)
      )
    );
  return rows.map((r) => r.id);
}

/**
 * Statement-returning DELETE for the owner-leaves cascade. Takes an already-
 * resolved bot user id list so the batch is atomic AND auditable (no hidden
 * subquery). Empty list → no-op (returned as a DELETE with an unsatisfiable
 * predicate, since Drizzle rejects `inArray([])`).
 */
export function removeOwnerBotsFromServerStatement(
  db: Database,
  serverId: string,
  botUserIds: string[]
) {
  if (botUserIds.length === 0) {
    // No-op statement — DELETE with an unsatisfiable predicate. D1's batch
    // shape still needs a statement even for empty lists. Drizzle rejects
    // `inArray([])`, so this is the AGENTS.md-carved-out case where a raw
    // `sql\`1 = 0\`` is the only option.
    return db
      .delete(communityServerMember)
      .where(sql`1 = 0`);
  }
  return db
    .delete(communityServerMember)
    .where(and(
      eq(communityServerMember.serverId, serverId),
      sql`EXISTS (
        SELECT 1
        FROM json_each(${JSON.stringify(botUserIds)}) AS removed_bot
        WHERE CAST(removed_bot.value AS TEXT) = ${communityServerMember.userId}
      )`,
    ));
}

/**
 * Wake-dispatch access re-check (unread-wake rebuild path,
 * `buildUnreadWakeCommand`) — scoped in SQL before returning, per
 * AGENTS.md's "scope the queries before, not check ownership after". A
 * queued wake item can be stale by the time it's consumed (membership
 * revoked, DM peer changed); this must return false rather than let the
 * caller wake a bot that lost access to the scope.
 *
 * The gate applies BOTH visibility AND notification-set semantics: a public
 * child thread is technically READABLE by any server member, but wakes only
 * fire for its `community_channel_member(relation='notify')` set — same rule the human
 * inbox uses (`listEligibleUnreadChannels`). Without the
 * participation gate a bogus source query could still leak a wake for a
 * public-forum message whose scope has no
 * `community_channel_member(relation='notify')` row for the bot
 * (Mellicent's exact bug).
 *
 * A channel in a PRIVATE category is only readable by the bot if it's the
 * channel creator or has a `community_channel_member` row (server admins too);
 * public/uncategorized channels need only server membership. Child-thread
 * scopes must additionally hold a
 * `community_channel_member(relation='notify')` row on top of the access check.
 */
export async function canBotReadWakeScope(
  db: Database,
  botUserId: string,
  scope: { channelId: string }
): Promise<boolean> {
  const ctx = await resolveChannelAccessContext(db, scope.channelId, botUserId);
  if (!ctx) return false;

  // DM (type=dm) — access is resolved by `resolveChannelAccessContext` (a
  // relation='access' member row), no server walk or notify narrowing.
  if (ctx.channel.type === "dm") return true;

  const accessible = !ctx.isPrivate || canSeePrivateChannel({ isCreator: ctx.isCreator, isChannelMember: ctx.isChannelMember });
  if (!accessible) return false;
  if (ctx.isPrivate && ctx.channel.serverId) {
    const blocked = await findUnattendedPrivateChannelBotIds(db, {
      serverId: ctx.channel.serverId,
      channelId: ctx.anchor.id,
      channelCreatorId: ctx.anchor.creatorId,
      botUserIds: [botUserId],
    });
    if (blocked.has(botUserId)) return false;
  }

  // Notification-set narrowing — child-thread scopes only notify users with a
  // `community_channel_member(relation='notify')` row (mirrors the human inbox).
  // Bots are just users; notify rows are added the same way (spoke /
  // mention / added), so the same predicate applies verbatim.
  if (reachIsParticipantSet(ctx.channel.type)) {
    return isThreadParticipant(db, scope.channelId, botUserId);
  }
  return true;
}

async function listChannelMemberUserIdsByRelation(
  db: Database,
  channelId: string,
  relation: "access" | "notify",
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, relation),
      inArray(communityChannelMember.userId, jsonTextSet(db, userIds)),
    ));
  return new Set(rows.map((r) => r.userId));
}

export async function canBotsReadWakeScope(
  db: Database,
  botUserIds: readonly string[],
  scope: { channelId: string },
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const uniqueIds = [...new Set(botUserIds.filter((id) => id.length > 0))];
  for (const id of uniqueIds) result.set(id, false);
  if (uniqueIds.length === 0) return result;
  if (uniqueIds.length === 1) {
    result.set(uniqueIds[0]!, await canBotReadWakeScope(db, uniqueIds[0]!, scope));
    return result;
  }

  const parent = aliasedTable(communityChannel, "wake_scope_parent");
  const anchorCategory = alias(communityCategory, "wake_scope_anchor_cat");
  const scopeRows = await db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
      postingPolicy: communityChannel.postingPolicy,
      botDefaultPermission: communityChannel.botDefaultPermission,
      parentId: parent.id,
      parentType: parent.type,
      parentCreatorId: parent.creatorId,
      parentPostingPolicy: parent.postingPolicy,
      parentBotDefaultPermission: parent.botDefaultPermission,
      anchorCategoryPrivate: anchorCategory.private,
    })
    .from(communityChannel)
    .leftJoin(parent, eq(parent.id, communityChannel.parentChannelId))
    .leftJoin(
      anchorCategory,
      eq(
        anchorCategory.id,
        sql`CASE WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN ${parent.categoryId} ELSE ${communityChannel.categoryId} END`,
      ),
    )
    .where(eq(communityChannel.id, scope.channelId))
    .limit(1);
  const row = scopeRows[0];
  if (!row) return result;

  const needsNotify = reachIsParticipantSet(row.type);
  if (row.type === "work_thread") {
    if (row.creatorId && result.has(row.creatorId)) result.set(row.creatorId, true);
    const nonCreatorIds = uniqueIds.filter((id) => id !== row.creatorId);
    if (row.creatorId && nonCreatorIds.length > 0) {
      const rows = await db
        .select({ userId: user.id })
        .from(user)
        .innerJoin(
          communityBotBinding,
          and(eq(communityBotBinding.userId, user.id), eq(communityBotBinding.isActive, true)),
        )
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, row.id),
            eq(communityChannelMember.userId, user.id),
            eq(communityChannelMember.relation, "access"),
          ),
        )
        .where(and(
          inArray(user.id, jsonTextSet(db, nonCreatorIds)),
          sql`+${user.ownerUserId} = ${row.creatorId}`,
          sql`+${user.isBot} = 1`,
          isNull(user.deletedAt),
        ));
      for (const r of rows) result.set(r.userId, true);
    }
    return result;
  }

  if (visibilityIsDmParticipant(row.type) || visibilityIsGroupMember(row.type)) {
    for (const uid of await listChannelMemberUserIdsByRelation(db, row.id, "access", uniqueIds)) {
      result.set(uid, true);
    }
    return result;
  }

  if (row.serverId === null && row.parentChannelId !== null) {
    if (!row.parentId || row.parentType !== "group_dm") return result;
    const access = await listChannelMemberUserIdsByRelation(db, row.parentId, "access", uniqueIds);
    const allowed = needsNotify
      ? await listChannelMemberUserIdsByRelation(db, row.id, "notify", [...access])
      : access;
    for (const uid of allowed) result.set(uid, true);
    return result;
  }

  if (row.serverId === null) return result;
  const anchorId = row.parentChannelId !== null ? row.parentId : row.id;
  if (!anchorId) return result;
  const anchorCreatorId = row.parentChannelId !== null ? row.parentCreatorId : row.creatorId;
  const anchorPostingPolicy = row.parentChannelId !== null ? row.parentPostingPolicy : row.postingPolicy;
  const anchorBotDefaultPermission = row.parentChannelId !== null ? row.parentBotDefaultPermission : row.botDefaultPermission;
  const isPrivate = Boolean(row.anchorCategoryPrivate);

  const serverMember = alias(communityServerMember, "wake_scope_sm");
  const botOwnerMember = alias(communityServerMember, "wake_scope_owner_sm");
  const selfAccess = alias(communityChannelMember, "wake_scope_access");
  const selfNotify = alias(communityChannelMember, "wake_scope_notify");

  const memberQuery = db
    .select({
      userId: user.id,
      isBot: user.isBot,
      serverMemberId: serverMember.id,
      serverMemberRole: serverMember.role,
      botOwnerHideMyBots: botOwnerMember.hideMyBots,
      selfAccessId: selfAccess.id,
      selfNotifyId: needsNotify ? selfNotify.id : sql<string | null>`NULL`,
      selfPermRelation: sql<string | null>`(
        select ${communityChannelMember.relation} from ${communityChannelMember}
        where ${communityChannelMember.channelId} = ${anchorId}
          and ${communityChannelMember.userId} = ${user.id}
          and ${communityChannelMember.relation} in ('poster', 'perm_read', 'perm_none')
        order by case ${communityChannelMember.relation} when 'perm_none' then 0 when 'perm_read' then 1 else 2 end
        limit 1
      )`,
    })
    .from(user)
    .leftJoin(serverMember, and(eq(serverMember.serverId, row.serverId), eq(serverMember.userId, user.id)))
    .leftJoin(botOwnerMember, and(eq(botOwnerMember.serverId, row.serverId), eq(botOwnerMember.userId, user.ownerUserId)))
    .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorId), eq(selfAccess.userId, user.id), eq(selfAccess.relation, "access")));
  const memberRows = await (needsNotify
    ? memberQuery.leftJoin(selfNotify, and(eq(selfNotify.channelId, row.id), eq(selfNotify.userId, user.id), eq(selfNotify.relation, "notify")))
    : memberQuery
  ).where(inArray(user.id, jsonTextSet(db, uniqueIds)));

  const candidates: string[] = [];
  for (const r of memberRows) {
    if (r.serverMemberId === null) continue;
    const effectiveIsBot = Boolean(r.isBot) && r.botOwnerHideMyBots === false;
    const permOverride = isChannelPermissionOverrideRelation(r.selfPermRelation) ? r.selfPermRelation : null;
    const permission = resolveChannelPermission(
      { postingPolicy: anchorPostingPolicy, botDefaultPermission: anchorBotDefaultPermission },
      { userId: r.userId, role: r.serverMemberRole, isBot: effectiveIsBot },
      permOverride,
    );
    if (permission === "none") continue;
    if (isPrivate && !canSeePrivateChannel({ isCreator: anchorCreatorId === r.userId, isChannelMember: r.selfAccessId !== null })) {
      continue;
    }
    if (needsNotify && r.selfNotifyId === null) continue;
    candidates.push(r.userId);
  }

  if (isPrivate && candidates.length > 0) {
    const blocked = await findUnattendedPrivateChannelBotIds(db, {
      serverId: row.serverId,
      channelId: anchorId,
      channelCreatorId: anchorCreatorId,
      botUserIds: candidates,
    });
    for (const uid of candidates) {
      if (!blocked.has(uid)) result.set(uid, true);
    }
    return result;
  }
  for (const uid of candidates) result.set(uid, true);
  return result;
}

export async function listServerIdsForUser(db: Database, userId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(eq(communityServerMember.userId, userId));
  return rows.map((r) => r.serverId);
}

export async function getCoMemberUserIds(db: Database, userId: string): Promise<string[]> {
  const userServerIds = db
    .select({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(eq(communityServerMember.userId, userId));

  const rows = await db
    .selectDistinct({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .where(
      and(
        inArray(communityServerMember.serverId, userServerIds),
        ne(communityServerMember.userId, userId)
      )
    );
  return rows.map((r) => r.userId);
}

export async function findServerMembersByHandles(
  db: Database,
  serverId: string,
  handles: readonly { name: string; discriminator: string }[],
): Promise<Array<{ userId: string; userName: string; discriminator: string }>> {
  if (handles.length === 0) return [];
  const discriminators = [...new Set(handles.map((h) => h.discriminator))];
  const wanted = new Set(handles.map((h) => `${h.name.toLowerCase()}#${h.discriminator}`));
  const rows = (
    await Promise.all(
      chunk(discriminators, maxInParams(1)).map((batch) =>
        db
          .select({
            userId: communityServerMember.userId,
            userName: user.name,
            discriminator: user.discriminator,
          })
          .from(communityServerMember)
          .innerJoin(user, eq(communityServerMember.userId, user.id))
          .where(
            and(
              eq(communityServerMember.serverId, serverId),
              isNull(user.deletedAt),
              inArray(user.discriminator, batch),
            ),
          ),
      ),
    )
  ).flat();
  return rows.filter(
    (row) => Boolean(row.userName) && wanted.has(`${row.userName.toLowerCase()}#${row.discriminator}`),
  );
}

export async function listOwnedBotIdsInServer(
  db: Database,
  serverId: string,
  ownerUserId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, user.id),
      ),
    )
    .where(
      and(
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        sql`+${user.deletedAt} IS NULL`,
      ),
    );
  return rows.map((row) => row.id);
}

export async function setAllowBotInPrivateWithoutOwner(
  db: Database,
  input: { serverId: string; userId: string; allow: boolean },
): Promise<{
  allowBotInPrivateWithoutOwner: boolean;
  joinedChannels: [];
} | null> {
  const updated = await db
    .update(communityServerMember)
    .set({ allowBotInPrivateWithoutOwner: input.allow })
    .where(
      and(
        eq(communityServerMember.serverId, input.serverId),
        eq(communityServerMember.userId, input.userId),
      ),
    )
    .returning({ id: communityServerMember.id });
  if (updated.length === 0) return null;
  return { allowBotInPrivateWithoutOwner: input.allow, joinedChannels: [] };
}

import { findUnattendedPrivateChannelBotIds } from "./member-bot-visibility";
export {
  findRestrictedBotsForPrivateChannelAdd,
  findUnattendedPrivateChannelBotIds,
  getBotCoMemberAudienceSplit,
  getVisibleBotCoMemberUserIds,
  listOwnerBotsInPrivateChannel,
  listVisibleServerIdsForBot,
  setHideMyBots,
} from "./member-bot-visibility";
