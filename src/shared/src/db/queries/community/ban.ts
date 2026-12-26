import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityServerBan,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import { MAX_SERVER_BANS_LIST_LIMIT } from "../../../constants/community";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import { effectiveBotFlagSql } from "./channel-readable-sql";
import { buildMemberRemovalCleanupStatements } from "./member";

function banUserPredicate(userId: string, ownerUserId?: string) {
  return ownerUserId && ownerUserId !== userId
    ? or(
        eq(communityServerBan.userId, userId),
        eq(communityServerBan.userId, ownerUserId),
      )
    : eq(communityServerBan.userId, userId);
}

/**
 * Check whether `userId` (or an optional `ownerUserId` for a bot actor) is
 * banned from `serverId`. Uses composite PK `(server_id, user_id)` lookup.
 */
export async function findBannedUserIdInServer(
  db: Database,
  serverId: string,
  userId: string,
  ownerUserId?: string,
): Promise<string | null> {
  const rows = await db
    .select({ userId: communityServerBan.userId })
    .from(communityServerBan)
    .where(and(eq(communityServerBan.serverId, serverId), banUserPredicate(userId, ownerUserId)))
    .limit(1);

  return rows[0]?.userId ?? null;
}

/**
 * Batched multi-server ban check for `userId` (and optional `ownerUserId`).
 * Uses composite PK `(server_id, user_id)` seeks across all unique `serverIds`.
 */
export async function findBannedServerIds(
  db: Database,
  serverIds: readonly string[],
  userId: string,
  ownerUserId?: string,
): Promise<Set<string>> {
  const uniqueServerIds = [...new Set(serverIds.filter((id) => id.length > 0))];
  if (uniqueServerIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ serverId: communityServerBan.serverId })
    .from(communityServerBan)
    .where(
      and(
        uniqueServerIds.length === 1
          ? eq(communityServerBan.serverId, uniqueServerIds[0]!)
          : inArray(communityServerBan.serverId, jsonTextSet(db, uniqueServerIds)),
        banUserPredicate(userId, ownerUserId),
      ),
    );
  return new Set(rows.map((r) => r.serverId));
}

export async function listServerBans(
  db: Database,
  serverId: string,
  limit = MAX_SERVER_BANS_LIST_LIMIT,
) {
  const targetUser = alias(user, "banned_target_user");
  const bannerUser = alias(user, "banned_by_user");
  const botMember = alias(communityServerMember, "banned_bot_member");
  const ownerMember = alias(communityServerMember, "banned_bot_owner_member");
  const capped = Math.max(1, Math.min(limit, MAX_SERVER_BANS_LIST_LIMIT));

  return db
    .select({
      serverId: communityServerBan.serverId,
      userId: communityServerBan.userId,
      bannedBy: communityServerBan.bannedBy,
      reason: communityServerBan.reason,
      createdAt: communityServerBan.createdAt,
      userName: targetUser.name,
      userDiscriminator: targetUser.discriminator,
      userImage: targetUser.image,
      userAvatarVersion: targetUser.avatarVersion,
      userIsBot: targetUser.isBot,
      ownerHideMyBots: effectiveBotFlagSql(
        ownerMember.id,
        botMember.hideMyBots,
        ownerMember.hideMyBots,
      ).as("effective_hide_my_bots"),
      bannedByName: bannerUser.name,
      bannedByDiscriminator: bannerUser.discriminator,
    })
    .from(communityServerBan)
    .innerJoin(targetUser, eq(targetUser.id, communityServerBan.userId))
    .leftJoin(bannerUser, eq(bannerUser.id, communityServerBan.bannedBy))
    .leftJoin(
      botMember,
      and(
        sql`+${targetUser.isBot} = 1`,
        eq(botMember.serverId, communityServerBan.serverId),
        eq(botMember.userId, communityServerBan.userId),
      ),
    )
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerBan.serverId),
        eq(ownerMember.userId, targetUser.ownerUserId),
      ),
    )
    .where(eq(communityServerBan.serverId, serverId))
    .orderBy(desc(communityServerBan.createdAt), desc(communityServerBan.userId))
    .limit(capped);
}

/**
 * Atomically ban `targetUserId` from `serverId` and remove their server
 * membership (plus any owned bots when banning a human) and all server-scoped
 * channel memberships, folders, rail entries, message marks, and bot follows.
 */
export async function banUserFromServer(
  db: Database,
  input: {
    serverId: string;
    targetUserId: string;
    bannedBy: string;
    reason: string | null;
    botUserIds: string[];
  },
) {
  const createdAt = new Date().toISOString();
  const upsertBan = db
    .insert(communityServerBan)
    .values({
      serverId: input.serverId,
      userId: input.targetUserId,
      bannedBy: input.bannedBy,
      reason: input.reason,
      createdAt,
    })
    .onConflictDoUpdate({
      target: [communityServerBan.serverId, communityServerBan.userId],
      set: {
        bannedBy: input.bannedBy,
        reason: input.reason,
        createdAt,
      },
    })
    .returning();

  const cleanup = buildMemberRemovalCleanupStatements(
    db,
    input.serverId,
    input.targetUserId,
    input.botUserIds,
  );
  const removeTargetMember = db
    .delete(communityServerMember)
    .where(
      and(
        eq(communityServerMember.serverId, input.serverId),
        eq(communityServerMember.userId, input.targetUserId),
      ),
    )
    .returning({ id: communityServerMember.id, userId: communityServerMember.userId });

  const results = (await db.batch([
    upsertBan,
    cleanup.handoffCreators,
    cleanup.cleanupFolderItems,
    cleanup.cleanupEmptyFolders,
    cleanup.pruneServerRails,
    cleanup.cleanupBotFollows,
    cleanup.cleanupChannelMemberships,
    cleanup.cleanupMessageMarks,
    removeTargetMember,
    ...(input.botUserIds.length > 0 ? [cleanup.removeBots] : []),
    cleanup.cleanupChannelPins,
    cleanup.cleanupBotTaskEvents,
    cleanup.cleanupAccountCursors,
    cleanup.cleanupInvites,
  ] as any)) as any[];

  const ban = (results[0] as Array<typeof communityServerBan.$inferSelect>)[0]!;
  const removedMember =
    (results[8] as Array<{ id: string; userId: string }>)[0] ?? null;
  const removedBotFollows =
    (results[5] as Array<{
      botId: string;
      channelId: string;
      serverId: string | null;
    }>) ?? [];
  const removedMarks =
    (results[7] as Array<{
      userId: string;
      channelId: string;
      messageId: string;
    }>) ?? [];

  return {
    ban,
    wasMember: removedMember !== null,
    removedBotFollows,
    removedMarks,
  };
}

export async function unbanUserFromServer(
  db: Database,
  serverId: string,
  userId: string,
) {
  const rows = await db
    .delete(communityServerBan)
    .where(
      and(
        eq(communityServerBan.serverId, serverId),
        eq(communityServerBan.userId, userId),
      ),
    )
    .returning();
  return rows[0] ?? null;
}
