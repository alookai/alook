import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  communityChannel,
  communityChannelMember,
  communityFriendship,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { dedupNonEmptyIds, runBatch } from "../../batch";
import { jsonTextSet } from "../json-set";

export interface DirectPresencePeerSnapshot {
  friendIds: string[];
  dmPeerIds: string[];
  groupDmPeerIds: string[];
  allPeerIds: string[];
}

function matchUserIds(
  db: Database,
  column: AnySQLiteColumn,
  userIds: readonly string[],
) {
  return userIds.length === 1
    ? eq(column, userIds[0]!)
    : inArray(column, jsonTextSet(db, userIds));
}

function buildFriendUserIdStatements(db: Database, uniqueIds: readonly string[]) {
  const botOwner = alias(user, "friend_bot_owner");
  return [
    db
      .select({
        userId: sql<string>`${communityFriendship.requesterId}`.as("user_id"),
        peerId: sql<string>`${communityFriendship.addresseeId}`.as("peer_id"),
      })
      .from(communityFriendship)
      .where(and(
        eq(communityFriendship.status, "accepted"),
        matchUserIds(db, communityFriendship.requesterId, uniqueIds),
      )),
    db
      .select({
        userId: sql<string>`${communityFriendship.addresseeId}`.as("user_id"),
        peerId: sql<string>`${communityFriendship.requesterId}`.as("peer_id"),
      })
      .from(communityFriendship)
      .where(and(
        eq(communityFriendship.status, "accepted"),
        matchUserIds(db, communityFriendship.addresseeId, uniqueIds),
      )),
    db
      .select({
        userId: sql<string>`${user.id}`.as("user_id"),
        peerId: sql<string>`${botOwner.id}`.as("peer_id"),
      })
      .from(user)
      .innerJoin(
        botOwner,
        and(eq(botOwner.id, user.ownerUserId), isNull(botOwner.deletedAt)),
      )
      .where(and(
        matchUserIds(db, user.id, uniqueIds),
        sql`+${user.isBot} = 1`,
        isNull(user.deletedAt),
      ))
      .unionAll(
        db
          .select({
            userId: sql<string>`${user.ownerUserId}`.as("user_id"),
            peerId: sql<string>`${user.id}`.as("peer_id"),
          })
          .from(sql`${user} indexed by idx_user_ownerUserId_isBot`)
          .where(and(
            matchUserIds(db, user.ownerUserId, uniqueIds),
            eq(user.isBot, true),
            isNull(user.deletedAt),
          )),
      ),
  ] as const;
}

function buildDmPeerUserIdsQuery(db: Database, uniqueIds: readonly string[]) {
  const self = alias(communityChannelMember, "identity_dm_self");
  const peer = alias(communityChannelMember, "identity_dm_peer");
  const blockOut = alias(communityFriendship, "identity_dm_block_out");
  const blockIn = alias(communityFriendship, "identity_dm_block_in");
  return db
    .selectDistinct({
      userId: sql<string>`${self.userId}`.as("user_id"),
      peerId: sql<string>`${user.id}`.as("peer_id"),
    })
    .from(self)
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.id, self.channelId),
        eq(communityChannel.type, "dm"),
      ),
    )
    .innerJoin(
      peer,
      and(
        eq(peer.channelId, communityChannel.id),
        ne(peer.userId, self.userId),
        eq(peer.relation, "access"),
      ),
    )
    .innerJoin(user, eq(user.id, peer.userId))
    .leftJoin(
      blockOut,
      and(
        eq(blockOut.requesterId, self.userId),
        eq(blockOut.addresseeId, peer.userId),
        eq(blockOut.status, "blocked"),
      ),
    )
    .leftJoin(
      blockIn,
      and(
        eq(blockIn.requesterId, peer.userId),
        eq(blockIn.addresseeId, self.userId),
        eq(blockIn.status, "blocked"),
      ),
    )
    .where(and(
      matchUserIds(db, self.userId, uniqueIds),
      eq(self.relation, "access"),
      isNull(user.deletedAt),
      isNull(blockOut.id),
      isNull(blockIn.id),
    ));
}

function buildGroupDmPeerUserIdsQuery(
  db: Database,
  uniqueIds: readonly string[],
  opts?: { excludeBlocked?: boolean },
) {
  const self = alias(communityChannelMember, "identity_group_dm_self");
  const peer = alias(communityChannelMember, "identity_group_dm_peer");
  const base = db
    .selectDistinct({
      userId: sql<string>`${self.userId}`.as("user_id"),
      peerId: sql<string>`${user.id}`.as("peer_id"),
    })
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
        ne(peer.userId, self.userId),
        eq(peer.relation, "access"),
      ),
    )
    .innerJoin(user, eq(user.id, peer.userId));
  if (!opts?.excludeBlocked) {
    return base.where(and(
      matchUserIds(db, self.userId, uniqueIds),
      eq(self.relation, "access"),
      isNull(user.deletedAt),
    ));
  }
  const blockOut = alias(communityFriendship, "identity_group_dm_block_out");
  const blockIn = alias(communityFriendship, "identity_group_dm_block_in");
  return base
    .leftJoin(
      blockOut,
      and(
        eq(blockOut.requesterId, self.userId),
        eq(blockOut.addresseeId, peer.userId),
        eq(blockOut.status, "blocked"),
      ),
    )
    .leftJoin(
      blockIn,
      and(
        eq(blockIn.requesterId, peer.userId),
        eq(blockIn.addresseeId, self.userId),
        eq(blockIn.status, "blocked"),
      ),
    )
    .where(and(
      matchUserIds(db, self.userId, uniqueIds),
      eq(self.relation, "access"),
      isNull(user.deletedAt),
      isNull(blockOut.id),
      isNull(blockIn.id),
    ));
}

function addPeerRows(
  target: Map<string, Set<string>>,
  rows: ReadonlyArray<{ userId: string | null; peerId: string | null }>,
): void {
  for (const row of rows) {
    if (!row.userId || !row.peerId || row.peerId === row.userId) continue;
    const set = target.get(row.userId);
    if (set) set.add(row.peerId);
    else target.set(row.userId, new Set([row.peerId]));
  }
}

export async function getFriendUserIdsForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = dedupNonEmptyIds(userIds);
  const byUser = new Map<string, string[]>();
  if (uniqueIds.length === 0) return byUser;
  const [asRequester, asAddressee, selfBotLinks] = await runBatch(
    db,
    buildFriendUserIdStatements(db, uniqueIds),
  );
  const sets = new Map<string, Set<string>>();
  addPeerRows(sets, asRequester);
  addPeerRows(sets, asAddressee);
  addPeerRows(sets, selfBotLinks);
  for (const uid of uniqueIds) {
    const peers = sets.get(uid);
    if (peers && peers.size > 0) byUser.set(uid, [...peers]);
  }
  return byUser;
}

export async function getFriendUserIds(db: Database, userId: string): Promise<string[]> {
  return (await getFriendUserIdsForUsers(db, [userId])).get(userId) ?? [];
}

export async function listDmPeerUserIds(db: Database, userId: string): Promise<string[]> {
  const rows = await buildDmPeerUserIdsQuery(db, [userId]);
  return rows.map((row) => row.peerId);
}

export async function listGroupDmPeerUserIds(
  db: Database,
  userId: string,
  opts?: { excludeBlocked?: boolean },
): Promise<string[]> {
  const rows = await buildGroupDmPeerUserIdsQuery(db, [userId], opts);
  return rows.map((row) => row.peerId);
}

export async function listDirectPresencePeersForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<Map<string, DirectPresencePeerSnapshot>> {
  const uniqueIds = dedupNonEmptyIds(userIds);
  const result = new Map<string, DirectPresencePeerSnapshot>();
  if (uniqueIds.length === 0) return result;
  const [asRequester, asAddressee, selfBotLinks, dmRows, groupDmRows] = await runBatch(db, [
    ...buildFriendUserIdStatements(db, uniqueIds),
    buildDmPeerUserIdsQuery(db, uniqueIds),
    buildGroupDmPeerUserIdsQuery(db, uniqueIds),
  ]);
  const friendSets = new Map<string, Set<string>>();
  addPeerRows(friendSets, asRequester);
  addPeerRows(friendSets, asAddressee);
  addPeerRows(friendSets, selfBotLinks);
  const dmSets = new Map<string, Set<string>>();
  addPeerRows(dmSets, dmRows);
  const groupDmSets = new Map<string, Set<string>>();
  addPeerRows(groupDmSets, groupDmRows);

  for (const uid of uniqueIds) {
    const friendIds = [...(friendSets.get(uid) ?? [])];
    const dmPeerIds = [...(dmSets.get(uid) ?? [])];
    const groupDmPeerIds = [...(groupDmSets.get(uid) ?? [])];
    const allPeerIds = [...new Set([...friendIds, ...dmPeerIds, ...groupDmPeerIds])];
    result.set(uid, { friendIds, dmPeerIds, groupDmPeerIds, allPeerIds });
  }
  return result;
}
