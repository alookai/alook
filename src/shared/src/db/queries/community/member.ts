import { eq, and, ne, inArray, count, asc, or, gt, gte, isNull, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import {
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMessageMark,
  communityServerFolder,
  communityServerFolderItem,
  communityServerInvite,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
  DEFAULT_MEMBERS_PAGE_SIZE,
  MAX_MEMBERS_PAGE_SIZE,
} from "../../../constants/community";
import { escapeLikePattern } from "../../../lib/sql-like";
import { jsonTextSet } from "../json-set";
import { buildCreatorHandoffStatement } from "./channel";
import { buildDeleteBotTaskEventsForUsersInServerChannels } from "./bot-task";
import { buildDeleteChannelPinsForUsersInChannelsStatement } from "./thread-pin";
import { buildPruneServerRailStatement } from "./server-rail";
import { deactivateParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { chunk, maxInParams } from "../chunk";
import { getUsersByHandlesInternal } from "../user";
import { runBatch, runChunkedBatchDynamic } from "../../batch";
import { createBotOwnerMemberJoinPlan } from "./channel-readable-sql";
import { normalizeAccessMode, type AccessMode } from "../../../lib/community-capabilities";

export async function addMember(
  db: Database,
  data: { serverId: string; userId: string; role?: string }
) {
  const ownerMember = alias(communityServerMember, "add_member_owner_sm");
  const id = nanoid();
  const joinedAt = new Date().toISOString();
  const rows = await db
    .insert(communityServerMember)
    .select(
      db
        .select({
          id: sql<string>`${id}`.as("id"),
          serverId: sql<string>`${data.serverId}`.as("server_id"),
          userId: user.id,
          role: sql<string>`${data.role ?? "member"}`.as("role"),
          joinedAt: sql<string>`${joinedAt}`.as("joined_at"),
          allowBotInPrivateWithoutOwner: sql<boolean>`CASE
            WHEN ${user.isBot} = 1 THEN COALESCE(${ownerMember.allowBotInPrivateWithoutOwner}, 0)
            ELSE 0
          END`.as("allow_bot_in_private_without_owner"),
          hideMyBots: sql<boolean>`CASE
            WHEN ${user.isBot} = 1 THEN COALESCE(${ownerMember.hideMyBots}, 1)
            ELSE 1
          END`.as("hide_my_bots"),
          botAccessMode: sql<AccessMode>`CASE
            WHEN ${user.isBot} = 1 THEN COALESCE(${ownerMember.botAccessMode}, 'read_write')
            ELSE 'read_write'
          END`.as("bot_access_mode"),
        })
        .from(user)
        .leftJoin(
          ownerMember,
          and(
            sql`+${user.isBot} = 1`,
            eq(ownerMember.serverId, data.serverId),
            eq(ownerMember.userId, user.ownerUserId),
          ),
        )
        .where(eq(user.id, data.userId)),
    )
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
    ))
    .returning({
      userId: communityMessageMark.userId,
      channelId: communityMessageMark.channelId,
      messageId: communityMessageMark.messageId,
    });
  const cleanupBotTaskEvents = buildDeleteBotTaskEventsForUsersInServerChannels(db, serverChannelIds, removedUserIds);
  const cleanupChannelPins = buildDeleteChannelPinsForUsersInChannelsStatement(
    db,
    removedUserIds,
    serverChannelIds,
  );
  const cleanupAccountCursors = deactivateParticipatingCursorsBuilder(
    db,
    serverChannelIds,
    removedUserIds,
  );
  const cleanupInvites = db
    .delete(communityServerInvite)
    .where(and(
      eq(communityServerInvite.serverId, serverId),
      eq(communityServerInvite.createdBy, targetUserId),
    ));
  const removeBots = removeOwnerBotsFromServerStatement(db, serverId, botUserIds, targetUserId);
  return {
    handoffCreators,
    cleanupFolderItems,
    cleanupEmptyFolders,
    pruneServerRails,
    cleanupBotFollows,
    cleanupChannelMemberships,
    cleanupMessageMarks,
    cleanupBotTaskEvents,
    cleanupChannelPins,
    cleanupAccountCursors,
    cleanupInvites,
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
    cleanup.cleanupBotTaskEvents,
    cleanup.cleanupAccountCursors,
    cleanup.cleanupInvites,
  ] as any)) as any[];
  const removed = (results[7] as Array<typeof communityServerMember.$inferSelect>)[0] ?? null;
  if (!removed) return null;
  const removedBotFollows = (results[4] as Array<{
    botId: string;
    channelId: string;
    serverId: string | null;
  }>) ?? [];
  const removedMarks = (results[6] as Array<{
    userId: string;
    channelId: string;
    messageId: string;
  }>) ?? [];
  return { ...removed, removedBotFollows, removedMarks };
}

export async function updateRole(db: Database, memberId: string, role: string) {
  const rows = await db
    .update(communityServerMember)
    .set({ role })
    .where(eq(communityServerMember.id, memberId))
    .returning();
  return rows[0] ?? null;
}

const BASE_MEMBER_COLUMNS = {
  id: communityServerMember.id,
  serverId: communityServerMember.serverId,
  userId: communityServerMember.userId,
  role: communityServerMember.role,
  joinedAt: communityServerMember.joinedAt,
  userName: user.name,
  userEmail: user.email,
  userImage: user.image,
  userAvatarVersion: user.avatarVersion,
};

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
      ...BASE_MEMBER_COLUMNS,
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

function detailedMemberColumns(ownerPlan: ReturnType<typeof createBotOwnerMemberJoinPlan>) {
  return {
    ...BASE_MEMBER_COLUMNS,
    userIsBot: user.isBot,
    userOwnerUserId: user.ownerUserId,
    ownerHideMyBots: ownerPlan
      .effectiveFlag(communityServerMember.hideMyBots)
      .as("effective_hide_my_bots"),
    discriminator: user.discriminator,
    statusEmoji: communityUserProfile.statusEmoji,
    statusText: communityUserProfile.statusText,
  };
}

export async function getMembersByUserIds(
  db: Database,
  serverId: string,
  userIds: string[]
) {
  if (userIds.length === 0) return [];
  const uniqueUserIds = [...new Set(userIds)];
  const ownerPlan = createBotOwnerMemberJoinPlan("member_bot", {
    botUser: user,
    serverId: communityServerMember.serverId,
  });
  return (
    await Promise.all(
      chunk(uniqueUserIds, maxInParams(1)).map((ids) =>
        ownerPlan
          .apply(
            db
              .select(detailedMemberColumns(ownerPlan))
              .from(communityServerMember)
              .innerJoin(user, eq(communityServerMember.userId, user.id))
              .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id)),
          )
          .where(
            and(
              eq(communityServerMember.serverId, serverId),
              inArray(communityServerMember.userId, ids),
              isNull(user.deletedAt),
            ),
          ),
      ),
    )
  ).flat();
}

export function buildListMemberServerIdsQuery(db: Database, userId: string) {
  return db
    .select({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(eq(communityServerMember.userId, userId));
}

export async function listMemberServerIds(db: Database, userId: string) {
  return (await buildListMemberServerIdsQuery(db, userId)).map((r) => r.serverId);
}

export async function listServerIdsForUsers(db: Database, userIds: readonly string[]): Promise<Map<string, string[]>> {
  const uniqueUserIds = [...new Set(userIds.filter((id) => id.length > 0))];
  const byUser = new Map<string, string[]>();
  if (uniqueUserIds.length === 0) return byUser;
  const rows = await db
    .select({ userId: communityServerMember.userId, serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .where(
      uniqueUserIds.length === 1
        ? eq(communityServerMember.userId, uniqueUserIds[0]!)
        : inArray(communityServerMember.userId, jsonTextSet(db, uniqueUserIds)),
    );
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
  const ownerPlan = createBotOwnerMemberJoinPlan("member_page_bot", {
    botUser: user,
    serverId: communityServerMember.serverId,
  });
  const rows = await ownerPlan
    .apply(
      db
        .select(detailedMemberColumns(ownerPlan))
        .from(communityServerMember)
        .innerJoin(user, eq(communityServerMember.userId, user.id))
        .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id)),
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

  const ownerPlan = createBotOwnerMemberJoinPlan("member_search_bot", {
    botUser: user,
    serverId: communityServerMember.serverId,
  });
  const rows = await ownerPlan
    .apply(
      db
        .select(detailedMemberColumns(ownerPlan))
        .from(communityServerMember)
        .innerJoin(user, eq(communityServerMember.userId, user.id))
        .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id)),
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
    .select(BASE_MEMBER_COLUMNS)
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
  botUserIds: string[],
  ownerUserId: string,
) {
  const ownerBotPredicate = sql`${communityServerMember.userId} IN (
    SELECT id FROM user WHERE "ownerUserId" = ${ownerUserId} AND "isBot" = 1
  )`;
  const matchPredicate =
    botUserIds.length > 0
      ? or(
          sql`EXISTS (
            SELECT 1
            FROM json_each(${JSON.stringify(botUserIds)}) AS removed_bot
            WHERE CAST(removed_bot.value AS TEXT) = ${communityServerMember.userId}
          )`,
          ownerBotPredicate,
        )
      : ownerBotPredicate;
  return db
    .delete(communityServerMember)
    .where(and(eq(communityServerMember.serverId, serverId), matchPredicate));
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
  const uniqueHandles: Array<{ name: string; discriminator: string }> = [];
  const seen = new Set<string>();
  for (const h of handles) {
    const key = `${h.name.replace(/[A-Z]/g, (ch) => ch.toLowerCase())}\0${h.discriminator}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueHandles.push(h);
  }
  const statements = uniqueHandles.map((h) =>
    db
      .select({
        userId: communityServerMember.userId,
        userName: user.name,
        discriminator: user.discriminator,
      })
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
          sql`${user.name} COLLATE NOCASE = ${h.name}`,
          eq(user.discriminator, h.discriminator),
          isNull(user.deletedAt),
        ),
      )
      .limit(1),
  );
  const batches = (await runChunkedBatchDynamic(db, statements)) as Array<
    Array<{ userId: string; userName: string; discriminator: string }>
  >;
  return batches.flatMap((rows) => (rows[0]?.userName ? [rows[0]] : []));
}

export interface ServerOwnedBotPreference {
  botId: string;
  hideMyBots: boolean;
  allowBotInPrivateWithoutOwner: boolean;
  botAccessMode: AccessMode;
}

export async function listOwnedBotPreferencesInServer(
  db: Database,
  serverId: string,
  ownerUserId: string,
): Promise<ServerOwnedBotPreference[]> {
  const rows = await db
    .select({
      botId: user.id,
      hideMyBots: communityServerMember.hideMyBots,
      allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
      botAccessMode: communityServerMember.botAccessMode,
    })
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
  return rows.map((row) => ({
    botId: row.botId,
    hideMyBots: Boolean(row.hideMyBots),
    allowBotInPrivateWithoutOwner: Boolean(row.allowBotInPrivateWithoutOwner),
    botAccessMode: normalizeAccessMode(row.botAccessMode),
  }));
}

export async function listServerPreferencesForUser(
  db: Database,
  userId: string,
): Promise<Array<{
  serverId: string;
  allowBotInPrivateWithoutOwner: boolean;
  hideMyBots: boolean;
  botAccessMode: AccessMode;
  memberOwnedBotIds: string[];
  botPreferences: ServerOwnedBotPreference[];
}>> {
  const [memberships, ownedBotRows] = await Promise.all([
    db
      .select({
        serverId: communityServerMember.serverId,
        allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
        hideMyBots: communityServerMember.hideMyBots,
        botAccessMode: communityServerMember.botAccessMode,
      })
      .from(communityServerMember)
      .where(eq(communityServerMember.userId, userId)),
    db
      .select({
        serverId: communityServerMember.serverId,
        botId: user.id,
        hideMyBots: communityServerMember.hideMyBots,
        allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
        botAccessMode: communityServerMember.botAccessMode,
      })
      .from(user)
      .innerJoin(communityServerMember, eq(communityServerMember.userId, user.id))
      .where(
        and(
          eq(user.ownerUserId, userId),
          eq(user.isBot, true),
          sql`+${user.deletedAt} IS NULL`,
        ),
      ),
  ]);
  const botsByServer = new Map<string, ServerOwnedBotPreference[]>();
  for (const row of ownedBotRows) {
    const entry: ServerOwnedBotPreference = {
      botId: row.botId,
      hideMyBots: Boolean(row.hideMyBots),
      allowBotInPrivateWithoutOwner: Boolean(row.allowBotInPrivateWithoutOwner),
      botAccessMode: normalizeAccessMode(row.botAccessMode),
    };
    const list = botsByServer.get(row.serverId);
    if (list) list.push(entry);
    else botsByServer.set(row.serverId, [entry]);
  }
  return memberships.map((member) => {
    const botPreferences = botsByServer.get(member.serverId) ?? [];
    return {
      serverId: member.serverId,
      allowBotInPrivateWithoutOwner: Boolean(member.allowBotInPrivateWithoutOwner),
      hideMyBots: Boolean(member.hideMyBots),
      botAccessMode: normalizeAccessMode(member.botAccessMode),
      memberOwnedBotIds: botPreferences.map((bot) => bot.botId),
      botPreferences,
    };
  });
}

/**
 * Resolve `@name#discriminator` handles strictly within an actor's authorized visibility
 * scope (same household, shared server, shared channel/DM/group access, or accepted friend).
 * Out-of-scope strangers and missing accounts collapse identically to omission (zero oracle).
 */
export async function findActorKnownUsersByHandles(
  db: Database,
  params: {
    actorId: string;
    ownerUserId?: string;
    handles: ReadonlyArray<{ name: string; discriminator: string }>;
    excludeUserIds?: ReadonlySet<string>;
  },
): Promise<Array<{ userId: string; userName: string; discriminator: string }>> {
  const { actorId, ownerUserId, handles, excludeUserIds } = params;
  const uniqueHandles: Array<{ name: string; discriminator: string }> = [];
  const seenHandles = new Set<string>();
  for (const h of handles) {
    const key = `${h.name.toLowerCase()}\0${h.discriminator}`;
    if (seenHandles.has(key)) continue;
    seenHandles.add(key);
    uniqueHandles.push(h);
  }
  if (uniqueHandles.length === 0) return [];
  const resolved = await getUsersByHandlesInternal(db, uniqueHandles);
  const candidates: Array<{ id: string; name: string; discriminator: string; household: boolean }> = [];
  const needScopeCheckIds: string[] = [];
  const seenIds = new Set<string>();
  for (const row of resolved) {
    if (!row || row.id === actorId || excludeUserIds?.has(row.id) || seenIds.has(row.id)) continue;
    seenIds.add(row.id);
    const household = Boolean(
      ownerUserId && (row.id === ownerUserId || row.ownerUserId === ownerUserId),
    );
    candidates.push({ id: row.id, name: row.name, discriminator: row.discriminator, household });
    if (!household) needScopeCheckIds.push(row.id);
  }
  const knownIds = new Set<string>();
  if (needScopeCheckIds.length > 0) {
    const idsJson = JSON.stringify(needScopeCheckIds);
    const peerSm = alias(communityServerMember, "known_peer_sm");
    const peerCm = alias(communityChannelMember, "known_peer_cm");
    const [serverPeers, channelPeers, friendPeers] = await runBatch(db, [
      db
        .selectDistinct({ userId: peerSm.userId })
        .from(communityServerMember)
        .innerJoin(
          peerSm,
          and(
            eq(peerSm.serverId, communityServerMember.serverId),
            sql`${peerSm.userId} IN (SELECT CAST(value AS TEXT) FROM json_each(${idsJson}))`,
          ),
        )
        .where(eq(communityServerMember.userId, actorId)),
      db
        .selectDistinct({ userId: peerCm.userId })
        .from(communityChannelMember)
        .innerJoin(
          peerCm,
          and(
            eq(peerCm.channelId, communityChannelMember.channelId),
            eq(peerCm.relation, "access"),
            sql`${peerCm.userId} IN (SELECT CAST(value AS TEXT) FROM json_each(${idsJson}))`,
          ),
        )
        .where(
          and(
            eq(communityChannelMember.userId, actorId),
            eq(communityChannelMember.relation, "access"),
          ),
        ),
      db
        .select({ userId: sql<string>`CAST(candidate.value AS TEXT)`.as("user_id") })
        .from(sql`json_each(${idsJson}) AS candidate`)
        .innerJoin(
          communityFriendship,
          and(
            sql`MIN(${communityFriendship.requesterId}, ${communityFriendship.addresseeId})
              = MIN(${actorId}, CAST(candidate.value AS TEXT))`,
            sql`MAX(${communityFriendship.requesterId}, ${communityFriendship.addresseeId})
              = MAX(${actorId}, CAST(candidate.value AS TEXT))`,
            sql`${communityFriendship.status} IN ('pending', 'accepted')`,
            sql`+${communityFriendship.status} = 'accepted'`,
          ),
        ),
    ]);
    for (const row of [...serverPeers, ...channelPeers, ...friendPeers]) {
      knownIds.add(row.userId);
    }
  }
  return candidates
    .filter((c) => c.household || knownIds.has(c.id))
    .map((c) => ({ userId: c.id, userName: c.name, discriminator: c.discriminator }));
}

export {
  canBotReadWakeScope,
  canBotsReadWakeScope,
  cleanupTightenedServerBotPreferences,
  findRestrictedBotsForPrivateChannelAdd,
  findUnattendedPrivateChannelBotIds,
  getBotCoMemberAudienceSplit,
  getVisibleBotCoMemberUserIds,
  listOwnerBotsInPrivateChannel,
  listVisibleServerIdsForBot,
  listVisibleServerIdsForBots,
  setServerBotPreferences,
} from "./member-bot-visibility";
