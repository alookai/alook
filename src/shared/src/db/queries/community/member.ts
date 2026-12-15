import { eq, and, ne, inArray, count, asc, or, gt, gte, isNull, notExists, sql } from "drizzle-orm";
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
import { user } from "../../schema";
import type { Database } from "../..";
import { nanoid } from "nanoid";
import {
  DEFAULT_MEMBERS_PAGE_SIZE,
  MAX_MEMBERS_PAGE_SIZE,
} from "../../../constants/community";
import { escapeLikePattern } from "../../../lib/sql-like";
import { canSeePrivateChannel, reachIsParticipantSet } from "../../../lib/community-roles";
import { jsonTextSet } from "../json-set";
import { buildCreatorHandoffStatement, resolveChannelAccessContext } from "./channel";
import { buildDeleteChannelPinsForUsersInChannelsStatement } from "./thread-pin";
import { buildPruneServerRailStatement } from "./server-rail";
import { isThreadParticipant } from "./thread";
import { chunk, maxInParams, maxRowsPerInsert } from "../chunk";

export async function addMember(
  db: Database,
  data: { serverId: string; userId: string; role?: string }
) {
  const rows = await db
    .insert(communityServerMember)
    .values({
      serverId: data.serverId,
      userId: data.userId,
      role: data.role ?? "member",
    })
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
            discriminator: user.discriminator,
            statusEmoji: communityUserProfile.statusEmoji,
            statusText: communityUserProfile.statusText,
          })
          .from(communityServerMember)
          .innerJoin(user, eq(communityServerMember.userId, user.id))
          .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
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
  return (await db.select({ cnt: count() }).from(communityServerMember).where(eq(communityServerMember.serverId, serverId)))[0]?.cnt ?? 0;
}

export type ExcludeChannelMemberFilter = {
  channelId: string;
  relation?: "access" | "notify";
  excludeUserId?: string | null;
};

function buildExcludeChannelConditions(
  db: Database,
  filter: ExcludeChannelMemberFilter,
) {
  const relation = filter.relation ?? "access";
  const result = [
    notExists(
      db
        .select({ id: communityChannelMember.id })
        .from(communityChannelMember)
        .where(
          and(
            eq(communityChannelMember.channelId, filter.channelId),
            eq(communityChannelMember.relation, relation),
            eq(communityChannelMember.userId, communityServerMember.userId),
          ),
        ),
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
      discriminator: user.discriminator,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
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
    or(
      sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
      sql`${user.email} LIKE ${pattern} ESCAPE '\\'`
    )!,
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
      discriminator: user.discriminator,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(communityServerMember.userId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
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

  // Notification-set narrowing — child-thread scopes only notify users with a
  // `community_channel_member(relation='notify')` row (mirrors the human inbox).
  // Bots are just users; notify rows are added the same way (spoke /
  // mention / added), so the same predicate applies verbatim.
  if (reachIsParticipantSet(ctx.channel.type)) {
    return isThreadParticipant(db, scope.channelId, botUserId);
  }
  return true;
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

export type UnattendedPrivateBotChannel = {
  channelId: string;
  channelName: string;
  bots: Array<{ id: string; name: string }>;
};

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

export async function listUnattendedPrivateChannelsForOwnerBots(
  db: Database,
  serverId: string,
  ownerUserId: string,
): Promise<UnattendedPrivateBotChannel[]> {
  const ownedBots = await db
    .select({
      id: user.id,
      name: user.name,
    })
    .from(user)
    .where(
      and(
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        sql`+${user.deletedAt} IS NULL`,
      ),
    );
  if (ownedBots.length === 0) return [];
  const botNameById = new Map(ownedBots.map((bot) => [bot.id, bot.name]));
  const botIds = ownedBots.map((bot) => bot.id);

  const rows = await db
    .select({
      channelId: communityChannel.id,
      channelName: communityChannel.name,
      botId: communityChannelMember.userId,
    })
    .from(communityChannelMember)
    .crossJoin(communityChannel)
    .crossJoin(communityCategory)
    .where(
      and(
        inArray(communityChannelMember.userId, jsonTextSet(db, botIds)),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.serverId, serverId),
        isNull(communityChannel.parentChannelId),
        eq(communityCategory.id, communityChannel.categoryId),
        eq(communityCategory.private, 1),
        or(isNull(communityChannel.creatorId), ne(communityChannel.creatorId, ownerUserId)),
        notExists(
          db
            .select({ id: communityChannelMember.id })
            .from(communityChannelMember)
            .where(
              and(
                eq(communityChannelMember.channelId, communityChannel.id),
                eq(communityChannelMember.userId, ownerUserId),
                eq(communityChannelMember.relation, "access"),
              ),
            ),
        ),
      ),
    );

  const byChannel = new Map<string, UnattendedPrivateBotChannel>();
  for (const row of rows) {
    const botName = botNameById.get(row.botId) ?? "";
    const existing = byChannel.get(row.channelId);
    if (existing) {
      if (!existing.bots.some((bot) => bot.id === row.botId)) {
        existing.bots.push({ id: row.botId, name: botName });
      }
    } else {
      byChannel.set(row.channelId, {
        channelId: row.channelId,
        channelName: row.channelName ?? "private",
        bots: [{ id: row.botId, name: botName }],
      });
    }
  }
  return [...byChannel.values()]
    .map((entry) => ({
      ...entry,
      bots: [...entry.bots].sort((a, b) => a.id.localeCompare(b.id)),
    }))
    .sort((a, b) => a.channelId.localeCompare(b.channelId));
}

export async function setAllowBotInPrivateWithoutOwner(
  db: Database,
  input: { serverId: string; userId: string; allow: boolean },
): Promise<{
  allowBotInPrivateWithoutOwner: boolean;
  joinedChannels: UnattendedPrivateBotChannel[];
} | null> {
  if (input.allow) {
    const updated = await db
      .update(communityServerMember)
      .set({ allowBotInPrivateWithoutOwner: true })
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          eq(communityServerMember.userId, input.userId),
        ),
      )
      .returning({ id: communityServerMember.id });
    if (updated.length === 0) return null;
    return { allowBotInPrivateWithoutOwner: true, joinedChannels: [] };
  }

  const unattended = await listUnattendedPrivateChannelsForOwnerBots(
    db,
    input.serverId,
    input.userId,
  );
  const now = new Date().toISOString();
  const updatePref = db
    .update(communityServerMember)
    .set({ allowBotInPrivateWithoutOwner: false })
    .where(
      and(
        eq(communityServerMember.serverId, input.serverId),
        eq(communityServerMember.userId, input.userId),
      ),
    )
    .returning({ id: communityServerMember.id });

  if (unattended.length === 0) {
    const updated = await updatePref;
    if (updated.length === 0) return null;
    return { allowBotInPrivateWithoutOwner: false, joinedChannels: [] };
  }

  const insertStatements = chunk(unattended, maxRowsPerInsert(8)).map((batch) =>
    db
      .insert(communityChannelMember)
      .values(
        batch.map((entry) => ({
          id: nanoid(),
          channelId: entry.channelId,
          userId: input.userId,
          relation: "access",
          source: "added",
          addedBy: input.userId,
          addedAt: now,
          hasUnread: 0,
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

  const results = (await db.batch([updatePref, ...insertStatements] as any)) as any[];
  const updated = (results[0] as Array<{ id: string }>) ?? [];
  if (updated.length === 0) return null;
  return { allowBotInPrivateWithoutOwner: false, joinedChannels: unattended };
}

export async function findRestrictedBotsForPrivateChannelAdd(
  db: Database,
  input: {
    serverId: string;
    channelId?: string | null;
    channelCreatorId?: string | null;
    candidateUserIds: readonly string[];
    plannedMemberUserIds?: readonly string[];
  },
): Promise<Set<string>> {
  const restricted = new Set<string>();
  const uniqueCandidates = [...new Set(input.candidateUserIds.filter((id) => id.length > 0))];
  if (uniqueCandidates.length === 0) return restricted;

  const botRows = await db
    .select({
      botId: user.id,
      ownerUserId: user.ownerUserId,
    })
    .from(user)
    .where(
      and(
        inArray(user.id, jsonTextSet(db, uniqueCandidates)),
        eq(user.isBot, true),
        isNull(user.deletedAt),
      ),
    );
  if (botRows.length === 0) return restricted;

  const ownerIds = [...new Set(
    botRows
      .map((row) => row.ownerUserId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  )];
  if (ownerIds.length === 0) return restricted;

  const plannedSet = new Set(input.plannedMemberUserIds ?? []);
  const [ownerServerMembers, ownerChannelMembers] = await Promise.all([
    db
      .select({
        userId: communityServerMember.userId,
        allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
      })
      .from(communityServerMember)
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          inArray(communityServerMember.userId, jsonTextSet(db, ownerIds)),
        ),
      ),
    input.channelId
      ? db
          .select({ userId: communityChannelMember.userId })
          .from(communityChannelMember)
          .where(
            and(
              eq(communityChannelMember.channelId, input.channelId),
              eq(communityChannelMember.relation, "access"),
              inArray(communityChannelMember.userId, jsonTextSet(db, ownerIds)),
            ),
          )
      : Promise.resolve([]),
  ]);

  const ownerPrefById = new Map(
    ownerServerMembers.map((row) => [row.userId, Boolean(row.allowBotInPrivateWithoutOwner)]),
  );
  const ownerInChannel = new Set(ownerChannelMembers.map((row) => row.userId));
  if (input.channelCreatorId) ownerInChannel.add(input.channelCreatorId);
  for (const plannedId of plannedSet) ownerInChannel.add(plannedId);

  for (const bot of botRows) {
    if (!bot.ownerUserId) continue;
    const ownerAllow = ownerPrefById.get(bot.ownerUserId);
    const ownerPresent = ownerInChannel.has(bot.ownerUserId);
    // Block if owner is not a server member OR (owner is absent from channel AND setting is off).
    if (ownerAllow === undefined || (!ownerPresent && !ownerAllow)) {
      restricted.add(bot.botId);
    }
  }
  return restricted;
}

export async function listOwnerBotsInPrivateChannel(
  db: Database,
  serverId: string,
  channelId: string,
  ownerUserId: string,
): Promise<Array<{ userId: string; name: string }>> {
  const rows = await db
    .select({
      userId: user.id,
      name: user.name,
    })
    .from(user)
    .crossJoin(communityChannelMember)
    .crossJoin(communityServerMember)
    .where(
      and(
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        sql`+${user.deletedAt} IS NULL`,
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, user.id),
        eq(communityChannelMember.relation, "access"),
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, user.id),
      ),
    );
  return rows.sort((a, b) => a.userId.localeCompare(b.userId));
}
