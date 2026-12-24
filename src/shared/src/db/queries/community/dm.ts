import { aliasedTable, eq, and, asc, desc, exists, getTableColumns, gt, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { alias } from "drizzle-orm/sqlite-core";
import { communityChannel, communityChannelMember, communityFriendship, communityUserProfile } from "../../community-schema";
import { upsertParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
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
      lastSeq: sql<number>`0`.as("last_seq"),
      lastVisibleSeq: sql<number>`0`.as("last_visible_seq"),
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
      }).from(communityChannel).where(eq(communityChannel.id, id))
    )
  );
  const [inserted] = await db.batch([
    insertChannel,
    ...members,
    upsertParticipatingCursorsBuilder(db, id, [data.userId1, data.userId2]),
  ] as any);
  if (Array.isArray(inserted) && inserted[0]) return inserted[0];
  const winner = await findDmChannel(db, data.userId1, data.userId2);
  if (!winner) throw new Error("DM missing after atomic creation");
  return winner;
}

export type ReadableHomeAnchorChannel = {
  id: string;
  name?: string | null;
  type: string | null;
  serverId: null;
  parentChannelId: null;
};

export { listDmPeerUserIds, listGroupDmPeerUserIds } from "./presence-peers";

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

export function dmPeerReadableSql(
  db: Database,
  userId: string | SQLWrapper,
  channelId: SQLWrapper,
  opts?: { requireOwnBotPairWhen?: SQLWrapper },
) {
  const peer = alias(communityChannelMember, "message_dm_peer");
  const peerUser = alias(user, "message_dm_peer_u");
  const basePeer = db
    .select({ id: peer.id })
    .from(peer)
    .innerJoin(peerUser, and(eq(peerUser.id, peer.userId), isNull(peerUser.deletedAt)));
  const hasPeer = opts?.requireOwnBotPairWhen
    ? (() => {
        const selfUser = alias(user, "message_dm_self_u");
        return basePeer
          .innerJoin(selfUser, and(eq(selfUser.id, userId), isNull(selfUser.deletedAt)))
          .where(
            and(
              eq(peer.channelId, channelId),
              eq(peer.relation, "access"),
              ne(peer.userId, userId),
              sql`(
                NOT (${opts.requireOwnBotPairWhen})
                OR (+${selfUser.isBot} = 1 AND ${selfUser.ownerUserId} = ${peerUser.id} AND +${peerUser.isBot} = 0)
                OR (+${selfUser.isBot} = 0 AND +${peerUser.isBot} = 1 AND ${peerUser.ownerUserId} = ${selfUser.id})
              )`,
            ),
          );
      })()
    : basePeer.where(
        and(eq(peer.channelId, channelId), eq(peer.relation, "access"), ne(peer.userId, userId)),
      );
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

export function dmOrSidechatPeerReadableSql(
  db: Database,
  userId: string | SQLWrapper,
  channel: { id: SQLWrapper; type: SQLWrapper; parentChannelId: SQLWrapper },
) {
  const anchorId = sql<string>`COALESCE(${channel.parentChannelId}, ${channel.id})`;
  const dmAnchor = aliasedTable(communityChannel, "dm_peer_anchor");
  const peer = alias(communityChannelMember, "message_dm_peer");
  const peerUser = alias(user, "message_dm_peer_u");
  const selfUser = alias(user, "message_dm_self_u");
  const validDmOrNonDm = db
    .select({ id: dmAnchor.id })
    .from(dmAnchor)
    .leftJoin(
      peer,
      and(
        eq(dmAnchor.type, "dm"),
        eq(peer.channelId, dmAnchor.id),
        eq(peer.relation, "access"),
        ne(peer.userId, userId),
      ),
    )
    .leftJoin(
      peerUser,
      and(eq(dmAnchor.type, "dm"), eq(peerUser.id, peer.userId), isNull(peerUser.deletedAt)),
    )
    .leftJoin(
      selfUser,
      and(eq(dmAnchor.type, "dm"), eq(selfUser.id, userId), isNull(selfUser.deletedAt)),
    )
    .where(
      and(
        eq(dmAnchor.id, anchorId),
        sql`(
          ${dmAnchor.type} <> 'dm'
          OR (
            ${peerUser.id} IS NOT NULL
            AND (
              ${channel.type} <> 'thread'
              OR (
                ${selfUser.id} IS NOT NULL
                AND (
                  (+${selfUser.isBot} = 1 AND ${selfUser.ownerUserId} = ${peerUser.id} AND +${peerUser.isBot} = 0)
                  OR (+${selfUser.isBot} = 0 AND +${peerUser.isBot} = 1 AND ${peerUser.ownerUserId} = ${selfUser.id})
                )
              )
            )
          )
        )`,
      ),
    );
  const blocked = db
    .select({ id: communityFriendship.id })
    .from(dmAnchor)
    .innerJoin(
      peer,
      and(
        eq(peer.channelId, dmAnchor.id),
        eq(peer.relation, "access"),
        ne(peer.userId, userId),
      ),
    )
    .crossJoin(communityFriendship)
    .where(
      and(
        eq(dmAnchor.id, anchorId),
        eq(dmAnchor.type, "dm"),
        eq(communityFriendship.status, "blocked"),
        or(
          and(sql`+${communityFriendship.requesterId} = ${userId}`, eq(communityFriendship.addresseeId, peer.userId)),
          and(sql`+${communityFriendship.addresseeId} = ${userId}`, eq(communityFriendship.requesterId, peer.userId)),
        ),
      ),
    );
  return or(
    and(ne(channel.type, "dm"), ne(channel.type, "thread")),
    and(exists(validDmOrNonDm), notExists(blocked)),
  )!;
}

export function buildSidechatThreadStatements(
  db: Database,
  params: {
    threadId: string;
    ownerBotDmId: string;
    parentMessageId: string;
    title: string;
    ownerId: string;
    botId: string;
    createdAt: string;
  },
) {
  return [
    db.insert(communityChannel).values({
      id: params.threadId,
      serverId: null,
      categoryId: null,
      name: params.title,
      type: "thread",
      topic: "",
      position: 0,
      parentChannelId: params.ownerBotDmId,
      creatorId: params.ownerId,
      messageCount: 0,
      archived: 0,
      parentMessageId: params.parentMessageId,
      lastMessageAt: null,
      createdAt: params.createdAt,
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: null,
      lastSeq: 0,
      lastVisibleSeq: 0,
    }),
    db
      .insert(communityChannelMember)
      .values([
        {
          id: nanoid(),
          channelId: params.threadId,
          userId: params.ownerId,
          relation: "notify",
          source: PARTICIPANT_SOURCE.SPOKE,
          addedBy: null,
          addedAt: params.createdAt,
        },
        {
          id: nanoid(),
          channelId: params.threadId,
          userId: params.botId,
          relation: "notify",
          source: PARTICIPANT_SOURCE.ADDED,
          addedBy: null,
          addedAt: params.createdAt,
        },
      ])
      .onConflictDoNothing(),
    upsertParticipatingCursorsBuilder(db, params.threadId, [params.ownerId, params.botId]),
  ];
}

export async function restoreSidechatParticipants(
  db: Database,
  threadId: string,
  ownerId: string,
  botId: string,
): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db
      .insert(communityChannelMember)
      .values([
        {
          id: nanoid(),
          channelId: threadId,
          userId: ownerId,
          relation: "notify",
          source: PARTICIPANT_SOURCE.SPOKE,
          addedBy: null,
          addedAt: now,
        },
        {
          id: nanoid(),
          channelId: threadId,
          userId: botId,
          relation: "notify",
          source: PARTICIPANT_SOURCE.ADDED,
          addedBy: null,
          addedAt: now,
        },
      ])
      .onConflictDoNothing(),
    upsertParticipatingCursorsBuilder(db, threadId, [ownerId, botId]),
  ] as any);
}

export function buildListDmIdsWithActiveSidechatsQuery(
  db: Database,
  uniqueDmChannelIds: readonly string[],
) {
  const dmIds = jsonTextSet(db, uniqueDmChannelIds).as("sidechat_dm_ids");
  return db
    .selectDistinct({ parentChannelId: communityChannel.parentChannelId })
    .from(dmIds)
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.parentChannelId, dmIds.value),
        eq(communityChannel.type, "thread"),
        eq(communityChannel.archived, 0),
      ),
    );
}

export function buildListReadableDmMemberPairsQuery(db: Database, channelId: string) {
  const peer = alias(communityChannelMember, "dm_peer");
  const blockOut = alias(communityFriendship, "dm_block_out");
  const blockIn = alias(communityFriendship, "dm_block_in");
  return db
    .select({
      userA: sql<string>`${communityChannelMember.userId}`.as("dm_user_a"),
      userB: sql<string>`${peer.userId}`.as("dm_user_b"),
      blockOutId: sql<string | null>`${blockOut.id}`.as("dm_block_out_id"),
      blockInId: sql<string | null>`${blockIn.id}`.as("dm_block_in_id"),
    })
    .from(communityChannelMember)
    .innerJoin(peer, and(
      eq(peer.channelId, communityChannelMember.channelId),
      eq(peer.relation, "access"),
      gt(peer.userId, communityChannelMember.userId),
    ))
    .leftJoin(blockOut, and(
      eq(blockOut.requesterId, communityChannelMember.userId),
      eq(blockOut.addresseeId, peer.userId),
      eq(blockOut.status, "blocked"),
    ))
    .leftJoin(blockIn, and(
      eq(blockIn.requesterId, peer.userId),
      eq(blockIn.addresseeId, communityChannelMember.userId),
      eq(blockIn.status, "blocked"),
    ))
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
    ))
    .limit(1);
}

export async function listReadableDmMemberUserIds(
  db: Database,
  channelId: string,
): Promise<string[]> {
  const [pair] = await buildListReadableDmMemberPairsQuery(db, channelId);
  if (!pair || pair.blockOutId !== null || pair.blockInId !== null) return [];
  return [pair.userA, pair.userB];
}
