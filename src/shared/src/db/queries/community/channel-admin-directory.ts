import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { isChannelDefaultNotificationLevel } from "../../../community/notification-level";
import { canSeePrivateChannel, ROLES } from "../../../lib/community-roles";
import { formatHandle } from "../../../lib/discriminator";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";

export async function listServerChannelDirectoryForAdmin(
  db: Database,
  serverId: string,
  userId: string,
) {
  const rows = await db
    .select({
      id: communityChannel.id,
      name: communityChannel.name,
      type: communityChannel.type,
      category: {
        id: communityCategory.id,
        name: communityCategory.name,
        private: communityCategory.private,
      },
      creator: { name: user.name, discriminator: user.discriminator },
      creatorId: communityChannel.creatorId,
      accessMemberId: communityChannelMember.id,
      createdAt: communityChannel.createdAt,
      defaultNotificationLevel: communityChannel.defaultNotificationLevel,
    })
    .from(communityChannel)
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, userId),
        inArray(communityServerMember.role, [ROLES.OWNER, ROLES.ADMIN]),
      ),
    )
    .leftJoin(
      communityCategory,
      and(
        eq(communityCategory.id, communityChannel.categoryId),
        eq(communityCategory.serverId, serverId),
      ),
    )
    .leftJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.channelId, communityChannel.id),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
      ),
    )
    .leftJoin(user, and(eq(user.id, communityChannel.creatorId), isNull(user.deletedAt)))
    .where(
      and(
        eq(communityChannel.serverId, serverId),
        isNull(communityChannel.parentChannelId),
        inArray(communityChannel.type, ["text", "forum"]),
      ),
    )
    .orderBy(
      asc(communityCategory.position),
      asc(communityCategory.id),
      asc(communityChannel.position),
      asc(communityChannel.id),
    );
  return rows.map(({ creator, category, creatorId, accessMemberId, ...row }) => ({
    ...row,
    defaultNotificationLevel: isChannelDefaultNotificationLevel(row.defaultNotificationLevel)
      ? row.defaultNotificationLevel
      : null,
    hasChannelAccess:
      !category?.private
      || canSeePrivateChannel({
        isCreator: creatorId === userId,
        isChannelMember: accessMemberId != null,
      }),
    category: category ? { ...category, private: !!category.private } : null,
    creator: creator
      ? { name: creator.name, handle: formatHandle(creator.name, creator.discriminator) }
      : null,
  }));
}
