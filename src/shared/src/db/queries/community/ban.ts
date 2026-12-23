import { and, desc, eq, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityServerBan,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import { MAX_SERVER_BANS_LIST_LIMIT } from "../../../constants/community";
import type { Database } from "../..";
import { buildMemberRemovalCleanupStatements } from "./member";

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
  const userPredicate =
    ownerUserId && ownerUserId !== userId
      ? or(
          eq(communityServerBan.userId, userId),
          eq(communityServerBan.userId, ownerUserId),
        )
      : eq(communityServerBan.userId, userId);

  const rows = await db
    .select({ userId: communityServerBan.userId })
    .from(communityServerBan)
    .where(and(eq(communityServerBan.serverId, serverId), userPredicate))
    .limit(1);

  return rows[0]?.userId ?? null;
}

export async function listServerBans(
  db: Database,
  serverId: string,
  limit = MAX_SERVER_BANS_LIST_LIMIT,
) {
  const targetUser = alias(user, "banned_target_user");
  const bannerUser = alias(user, "banned_by_user");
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
      ownerHideMyBots: ownerMember.hideMyBots,
      bannedByName: bannerUser.name,
      bannedByDiscriminator: bannerUser.discriminator,
    })
    .from(communityServerBan)
    .innerJoin(targetUser, eq(targetUser.id, communityServerBan.userId))
    .leftJoin(bannerUser, eq(bannerUser.id, communityServerBan.bannedBy))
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
