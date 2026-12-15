import { eq, and, asc, desc, exists, getTableColumns, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { alias } from "drizzle-orm/sqlite-core";
import { communityChannel, communityChannelMember, communityFriendship, communityUserProfile } from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import { PARTICIPANT_SOURCE } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import type { Database } from "../..";
import type { SQLWrapper } from "drizzle-orm";
import { jsonTextSet } from "../json-set";

function dmChannelQuery(
  db: Database,
  userAId: string,
  userBId: string
) {
  const selfMember = alias(communityChannelMember, "dm_self_member");
  const peerMember = alias(communityChannelMember, "dm_peer_member");
  const thirdMember = alias(communityChannelMember, "dm_third_member");
  return db
    .select(getTableColumns(communityChannel))
    .from(communityChannel)
    .where(
      and(
        eq(communityChannel.type, "dm"),
        inArray(
          communityChannel.id,
          db
            .select({ channelId: selfMember.channelId })
            .from(selfMember)
            .where(
              and(
                eq(selfMember.userId, userAId),
                eq(selfMember.relation, "access")
              )
            )
        ),
        exists(
          db
            .select({ one: sql<number>`1` })
            .from(peerMember)
            .where(
              and(
                eq(peerMember.channelId, communityChannel.id),
                eq(peerMember.userId, userBId),
                eq(peerMember.relation, "access")
              )
            )
        ),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(thirdMember)
            .where(
              and(
                eq(thirdMember.channelId, communityChannel.id),
                eq(thirdMember.relation, "access"),
                ne(thirdMember.userId, userAId),
                ne(thirdMember.userId, userBId)
              )
            )
        )
      )
    )
    .orderBy(asc(communityChannel.id))
    .limit(1);
}

async function findDmChannel(db: Database, userAId: string, userBId: string) {
  const rows = await dmChannelQuery(db, userAId, userBId);
  return rows[0] ?? null;
}

export async function createOrGetDM(
  db: Database,
  data: { userId1: string; userId2: string }
) {
  const existing = await findDmChannel(db, data.userId1, data.userId2);
  if (existing) return existing;

  const id = nanoid();
  const now = new Date().toISOString();
  const insertChannel = db.insert(communityChannel).select(
    db.select({
      id: sql<string>`${id}`.as("id"),
      serverId: sql`NULL`.as("server_id"),
      categoryId: sql`NULL`.as("category_id"),
      name: sql`NULL`.as("name"),
      type: sql<string>`'dm'`.as("type"),
      topic: sql<string>`''`.as("topic"),
      position: sql<number>`0`.as("position"),
      parentChannelId: sql`NULL`.as("parent_channel_id"),
      creatorId: sql`NULL`.as("creator_id"),
      messageCount: sql<number>`0`.as("message_count"),
      archived: sql<number>`0`.as("archived"),
      parentMessageId: sql`NULL`.as("parent_message_id"),
      lastMessageAt: sql`NULL`.as("last_message_at"),
      createdAt: sql<string>`${now}`.as("created_at"),
      postingPolicy: sql<string>`'everyone'`.as("posting_policy"),
      botDefaultPermission: sql<string>`'write'`.as("bot_default_permission"),
      defaultNotificationLevel: sql`NULL`.as("default_notification_level"),
    }).from(sql`(SELECT 1)`)
      .where(notExists(dmChannelQuery(db, data.userId1, data.userId2)))
  ).returning();
  const members = [data.userId1, data.userId2].map((userId) =>
    db.insert(communityChannelMember).select(
      db.select({
        id: sql<string>`${nanoid()}`.as("id"),
        channelId: communityChannel.id,
        userId: sql<string>`${userId}`.as("user_id"),
        relation: sql<string>`'access'`.as("relation"),
        source: sql<string>`${PARTICIPANT_SOURCE.ADDED}`.as("source"),
        addedBy: sql`NULL`.as("added_by"),
        addedAt: sql<string>`${now}`.as("added_at"),
        hasUnread: sql<number>`1`.as("has_unread"),
      }).from(communityChannel).where(eq(communityChannel.id, id))
    )
  );
  const [inserted] = await db.batch([insertChannel, ...members] as any);
  if (Array.isArray(inserted) && inserted[0]) return inserted[0];
  const winner = await findDmChannel(db, data.userId1, data.userId2);
  if (!winner) throw new Error("DM missing after atomic creation");
  return winner;
}

// The ids of every readable DM channel for the user. Access membership is
// necessary but not sufficient: a block in either direction makes the DM
// message surface unreadable. The correlated anti-join excludes blocked peers
// in this one batched query rather than running isBlocked once per DM.
export type ReadableHomeAnchorChannel = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: null;
  parentChannelId: null;
};

async function listReadableHomeAnchorRows(
  db: Database,
  userId: string,
  includeGroupDms: boolean,
  includeWorkThreads = false,
) {
  const peer = alias(communityChannelMember, "readable_dm_peer");
  const friendship = alias(communityFriendship, "readable_dm_block");
  const buildDmPredicate = () => and(
    eq(communityChannel.type, "dm"),
    notExists(
      db
        .select({ requesterId: friendship.requesterId })
        .from(peer)
        .innerJoin(
          friendship,
          and(
            eq(friendship.status, "blocked"),
            or(
              and(
                eq(friendship.requesterId, userId),
                eq(friendship.addresseeId, peer.userId)
              ),
              and(
                eq(friendship.requesterId, peer.userId),
                eq(friendship.addresseeId, userId)
              )
            )
          )
        )
        .where(
          and(
            eq(peer.channelId, communityChannelMember.channelId),
            eq(peer.relation, "access"),
            ne(peer.userId, userId)
          )
        )
    )
  );
  const wtViewer = alias(user, "wt_home_viewer");
  const wtBinding = alias(communityBotBinding, "wt_home_binding");
  const workThreadPred = and(
    eq(communityChannel.type, "work_thread"),
    or(
      eq(communityChannel.creatorId, communityChannelMember.userId),
      and(
        sql`+${wtViewer.isBot} = 1`,
        eq(wtViewer.ownerUserId, communityChannel.creatorId),
        isNull(wtViewer.deletedAt),
        eq(wtBinding.isActive, true),
      ),
    ),
  );
  const baseQuery = db
    .select({
      channelId: communityChannelMember.channelId,
      name: communityChannel.name,
      type: communityChannel.type,
    })
    .from(communityChannelMember)
    .innerJoin(
      communityChannel,
      eq(communityChannel.id, communityChannelMember.channelId)
    );
  const joinedQuery = includeWorkThreads
    ? baseQuery
        .leftJoin(
          wtViewer,
          and(eq(communityChannel.type, "work_thread"), eq(wtViewer.id, communityChannelMember.userId)),
        )
        .leftJoin(
          wtBinding,
          and(eq(communityChannel.type, "work_thread"), eq(wtBinding.userId, wtViewer.id)),
        )
    : baseQuery;
  return joinedQuery
    .where(
      and(
        eq(communityChannelMember.userId, userId),
        eq(communityChannelMember.relation, "access"),
        includeGroupDms && includeWorkThreads
          ? or(eq(communityChannel.type, "group_dm"), workThreadPred, buildDmPredicate())
          : includeGroupDms
            ? or(eq(communityChannel.type, "group_dm"), buildDmPredicate())
            : includeWorkThreads
              ? or(workThreadPred, buildDmPredicate())
              : buildDmPredicate(),
      )
    );
}

export async function listReadableDmAndGroupAnchorChannelsForUser(
  db: Database,
  userId: string,
): Promise<ReadableHomeAnchorChannel[]> {
  const rows = await listReadableHomeAnchorRows(db, userId, true, true);
  return rows.map((row) => ({
    id: row.channelId,
    ...(row.name !== undefined ? { name: row.name } : {}),
    type: row.type,
    serverId: null,
    parentChannelId: null,
  }));
}

export async function listDmChannelIdsForUser(
  db: Database,
  userId: string,
  opts?: { includeGroupDms?: boolean },
): Promise<string[]> {
  const rows = await listReadableHomeAnchorRows(db, userId, opts?.includeGroupDms === true);
  const ids = rows.map((r) => r.channelId);
  if (!opts?.includeGroupDms) return ids;

  const groupIds = rows.filter((r) => r.type === "group_dm").map((r) => r.channelId);
  if (groupIds.length === 0) return ids;

  const threadRows = await db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(
      and(
        inArray(communityChannel.parentChannelId, jsonTextSet(db, groupIds)),
        eq(communityChannel.type, "thread"),
      ),
    );
  return [...new Set([...ids, ...threadRows.map((r) => r.id)])];
}

export async function listDmPeerUserIds(
  db: Database,
  userId: string,
): Promise<string[]> {
  const self = alias(communityChannelMember, "identity_dm_self")
  const peer = alias(communityChannelMember, "identity_dm_peer")
  const block = alias(communityFriendship, "identity_dm_block")
  const rows = await db
    .selectDistinct({ userId: user.id })
    .from(communityChannel)
    .innerJoin(
      self,
      and(
        eq(self.channelId, communityChannel.id),
        eq(self.userId, userId),
        eq(self.relation, "access"),
      ),
    )
    .innerJoin(
      peer,
      and(
        eq(peer.channelId, communityChannel.id),
        ne(peer.userId, userId),
        eq(peer.relation, "access"),
      ),
    )
    .innerJoin(user, eq(user.id, peer.userId))
    .where(and(
      eq(communityChannel.type, "dm"),
      isNull(user.deletedAt),
      notExists(
        db
          .select({ requesterId: block.requesterId })
          .from(block)
          .where(and(
            eq(block.status, "blocked"),
            or(
              and(eq(block.requesterId, userId), eq(block.addresseeId, peer.userId)),
              and(eq(block.requesterId, peer.userId), eq(block.addresseeId, userId)),
            ),
          )),
      ),
    ))
  return rows.map((row) => row.userId)
}

export async function listGroupDmPeerUserIds(
  db: Database,
  userId: string,
): Promise<string[]> {
  const self = alias(communityChannelMember, "identity_group_dm_self")
  const peer = alias(communityChannelMember, "identity_group_dm_peer")
  const rows = await db
    .selectDistinct({ userId: user.id })
    .from(self)
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.id, self.channelId),
        eq(communityChannel.type, "group_dm"),
      ),
    )
    .innerJoin(
      peer,
      and(
        eq(peer.channelId, communityChannel.id),
        ne(peer.userId, userId),
        eq(peer.relation, "access"),
      ),
    )
    .innerJoin(user, eq(user.id, peer.userId))
    .where(and(
      eq(self.userId, userId),
      eq(self.relation, "access"),
      isNull(user.deletedAt),
    ))
  return rows.map((row) => row.userId)
}

export async function listOtherDmAccessMembers(db: Database, viewerId: string, readableDmIds: string[]) {
  if (readableDmIds.length === 0) return [];
  return db
    .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .where(and(
      inArray(communityChannelMember.channelId, jsonTextSet(db, [...new Set(readableDmIds)])),
      eq(communityChannelMember.relation, "access"),
      ne(communityChannelMember.userId, viewerId),
    ));
}

export async function listDMs(db: Database, userId: string) {
  const selfMember = alias(communityChannelMember, "dm_list_self");
  const peerMember = alias(communityChannelMember, "dm_list_peer");
  const rows = await db
    .select({
      id: communityChannel.id,
      channel: communityChannel,
      selfSource: selfMember.source,
      peerSource: peerMember.source,
      otherUserId: user.id,
      otherUserName: user.name,
      otherUserEmail: user.email,
      otherUserImage: user.image,
      otherUserAvatarVersion: user.avatarVersion,
      otherUserDiscriminator: user.discriminator,
      otherUserIsBot: user.isBot,
      otherUserOwnerUserId: user.ownerUserId,
      otherUserStatusEmoji: communityUserProfile.statusEmoji,
      otherUserStatusText: communityUserProfile.statusText,
      lastMessageAt: communityChannel.lastMessageAt,
      createdAt: communityChannel.createdAt,
    })
    .from(communityChannel)
    .innerJoin(
      selfMember,
      and(
        eq(selfMember.channelId, communityChannel.id),
        eq(selfMember.userId, userId),
        eq(selfMember.relation, "access")
      )
    )
    .innerJoin(
      peerMember,
      and(
        eq(peerMember.channelId, communityChannel.id),
        eq(peerMember.relation, "access"),
        ne(peerMember.userId, userId)
      )
    )
    .innerJoin(user, eq(user.id, peerMember.userId))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(
      and(
        eq(communityChannel.type, "dm"),
        isNull(user.deletedAt)
      )
    )
    .orderBy(
      desc(sql`COALESCE(${communityChannel.lastMessageAt}, ${communityChannel.createdAt})`),
      asc(communityChannel.id)
    );

  const seenPeers = new Set<string>();
  const result: typeof rows = [];
  for (const r of rows) {
    if (seenPeers.has(r.otherUserId)) continue;
    seenPeers.add(r.otherUserId);
    result.push(r);
  }
  return result.sort((a, b) => {
    const aTime = a.lastMessageAt ?? a.createdAt;
    const bTime = b.lastMessageAt ?? b.createdAt;
    return bTime.localeCompare(aTime) || compareAsciiSqliteBinary(a.id, b.id);
  });
}

export async function getDM(db: Database, channelId: string) {
  const rows = await db
    .select()
    .from(communityChannel)
    .where(and(eq(communityChannel.id, channelId), eq(communityChannel.type, "dm")));
  return rows[0] ?? null;
}

/**
 * Read-only lookup of an existing DM between two users. Returns `null` if the
 * pair has never opened a DM — does NOT create one (that's `createOrGetDM`).
 * Used by `resolveTargetForMember` when `createDmIfMissing: false`.
 */
export async function getDMBetween(db: Database, userAId: string, userBId: string) {
  return findDmChannel(db, userAId, userBId);
}

/**
 * The two access-member user ids of a DM channel, and (for a caller-supplied
 * viewer) the resolved peer. Returns null when the channel isn't a DM or the
 * viewer isn't an access member.
 */
export async function getDMPeer(
  db: Database,
  channelId: string,
  userId: string
): Promise<{ otherUserId: string } | null> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
    .where(
      and(
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.relation, "access"),
        eq(communityChannel.type, "dm")
      )
    );
  const memberIds = rows.map((r) => r.userId);
  if (!memberIds.includes(userId)) return null;
  const other = memberIds.find((id) => id !== userId);
  if (!other) return null;
  return { otherUserId: other };
}

export function dmPeerReadableSql(db: Database, userId: string | SQLWrapper, channelId: SQLWrapper) {
  const peer = alias(communityChannelMember, "message_dm_peer");
  const hasPeer = db.select({ id: peer.id }).from(peer)
    .where(and(eq(peer.channelId, channelId), eq(peer.relation, "access"), ne(peer.userId, userId)));
  const blocked = db.select({ id: communityFriendship.id }).from(peer)
    .crossJoin(communityFriendship)
    .where(and(
      eq(peer.channelId, channelId),
      eq(peer.relation, "access"),
      ne(peer.userId, userId),
      eq(communityFriendship.status, "blocked"),
      or(
        and(sql`+${communityFriendship.requesterId} = ${userId}`, eq(communityFriendship.addresseeId, peer.userId)),
        and(sql`+${communityFriendship.addresseeId} = ${userId}`, eq(communityFriendship.requesterId, peer.userId)),
      ),
    ));
  return and(exists(hasPeer), notExists(blocked))!;
}
