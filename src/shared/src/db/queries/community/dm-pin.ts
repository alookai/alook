import { and, desc, eq, or, sql } from "drizzle-orm";
import type { Database } from "../../index";
import { communityChannel, communityChannelMember, communityChannelPin } from "../../community-schema";

export async function listPinnedDmChannels(db: Database, userId: string) {
  return db
    .select({
      channelId: communityChannelPin.channelId,
      pinnedAt: communityChannelPin.pinnedAt,
    })
    .from(communityChannelPin)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelPin.channelId))
    .where(
      and(
        eq(communityChannelPin.userId, userId),
        or(eq(communityChannel.type, "dm"), eq(communityChannel.type, "group_dm")),
      ),
    )
    .orderBy(desc(communityChannelPin.pinnedAt));
}

export async function pinDmConversation(
  db: Database,
  userId: string,
  channelId: string,
  pinnedAt: string = new Date().toISOString(),
): Promise<{ pinned: boolean; pinnedAt: string | null }> {
  const [accessible] = await db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .innerJoin(
      communityChannelMember,
      and(
        eq(communityChannelMember.channelId, communityChannel.id),
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
      ),
    )
    .where(
      and(
        eq(communityChannel.id, channelId),
        or(eq(communityChannel.type, "dm"), eq(communityChannel.type, "group_dm")),
      ),
    )
    .limit(1);

  if (!accessible) {
    return { pinned: false, pinnedAt: null };
  }

  await db
    .insert(communityChannelPin)
    .values({ userId, channelId, pinnedAt })
    .onConflictDoUpdate({
      target: [communityChannelPin.userId, communityChannelPin.channelId],
      set: { pinnedAt: sql`excluded.pinned_at` },
    });

  return { pinned: true, pinnedAt };
}

export async function unpinDmConversation(
  db: Database,
  userId: string,
  channelId: string,
): Promise<void> {
  await db
    .delete(communityChannelPin)
    .where(
      and(
        eq(communityChannelPin.userId, userId),
        eq(communityChannelPin.channelId, channelId),
      ),
    );
}
