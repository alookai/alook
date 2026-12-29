import { aliasedTable, and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMessage,
  communityMessageMark,
  communityServer,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import type {
  ChannelRef,
  DaemonFollowedChannelEntry,
} from "../../../community/cli-contract";
import { formatCanonicalRef } from "../../../community/cli-contract";
import { formatHandle } from "../../../lib/discriminator";
import type { StoredChannelType } from "../../../lib/community-roles";
import { chunk, D1_MAX_IN_PARAMS, maxInParams } from "../chunk";
import { jsonTextSet } from "../json-set";
import { listBotsForMachine } from "./bot";
import { channelReadableSql, filterChannelVisibleUserIds, listReadableChannelsForUser } from "./channel";
import { dmPeerReadableSql } from "./dm";
import { MAX_FOLLOW_MARKS_PER_CHANNEL, parseBlockedByIds, unfollowMarksForUserInChannels } from "./mark";

export async function hasBotChannelFollow(
  db: Database,
  data: { botId: string; channelId: string },
): Promise<boolean> {
  const rows = await db
    .select({ channelId: communityBotChannelFollow.channelId })
    .from(communityBotChannelFollow)
    .where(
      and(
        eq(communityBotChannelFollow.botId, data.botId),
        eq(communityBotChannelFollow.channelId, data.channelId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export function buildSetBotChannelFollowStatement(
  db: Database,
  data: { botId: string; channelId: string; serverId?: string | null; now?: string },
) {
  const now = data.now ?? new Date().toISOString();
  const resolvedServerId = data.serverId !== undefined
    ? data.serverId
    : sql<string | null>`(SELECT ${communityChannel.serverId} FROM ${communityChannel} WHERE ${communityChannel.id} = ${data.channelId} LIMIT 1)`;
  return db
    .insert(communityBotChannelFollow)
    .values({
      botId: data.botId,
      channelId: data.channelId,
      serverId: resolvedServerId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [communityBotChannelFollow.botId, communityBotChannelFollow.channelId],
      set: {
        serverId: resolvedServerId,
        updatedAt: now,
      },
    });
}

export function buildClearBotChannelFollowStatement(
  db: Database,
  data: { botId: string; channelId: string },
) {
  return db
    .delete(communityBotChannelFollow)
    .where(
      and(
        eq(communityBotChannelFollow.botId, data.botId),
        eq(communityBotChannelFollow.channelId, data.channelId),
      ),
    );
}

export async function listBotChannelFollowsForMachine(
  db: Database,
  machineId: string,
  options: { botId?: string } = {},
): Promise<Record<string, DaemonFollowedChannelEntry[]>> {
  const result: Record<string, DaemonFollowedChannelEntry[]> = {};
  if (options.botId) {
    result[options.botId] = [];
  }

  const bots = await listBotsForMachine(db, machineId);
  const activeBotIds = options.botId
    ? bots.filter((b) => b.id === options.botId).map((b) => b.id)
    : bots.map((b) => b.id);
  if (activeBotIds.length === 0) return result;

  const channel = {
    id: communityChannel.id,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
  };
  const chunkedIn = <T>(
    ids: string[],
    run: (batch: string[]) => Promise<T[]>,
    limit = D1_MAX_IN_PARAMS,
  ): Promise<T[]> =>
    ids.length > 0
      ? Promise.all(chunk(ids, limit).map((batch) => run(batch))).then((parts) => parts.flat())
      : Promise.resolve([]);

  const rows = await chunkedIn(activeBotIds, (botIds) =>
    db
      .select({
        botId: communityBotChannelFollow.botId,
        channelId: communityBotChannelFollow.channelId,
        createdAt: communityBotChannelFollow.createdAt,
        updatedAt: communityBotChannelFollow.updatedAt,
        channelLastMessageAt: communityChannel.lastMessageAt,
        channelName: communityChannel.name,
        channelType: communityChannel.type,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        parentMessageId: communityChannel.parentMessageId,
      })
      .from(communityBotChannelFollow)
      .innerJoin(
        communityChannel,
        eq(communityChannel.id, communityBotChannelFollow.channelId),
      )
      .where(
        and(
          inArray(communityBotChannelFollow.botId, botIds),
          eq(communityChannel.archived, 0),
          channelReadableSql(communityBotChannelFollow.botId, channel),
          or(
            and(ne(communityChannel.type, "dm"), ne(communityChannel.type, "thread")),
            isNotNull(communityChannel.serverId),
            dmPeerReadableSql(
              db,
              communityBotChannelFollow.botId,
              sql`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`,
            ),
          ),
        ),
      ),
    maxInParams(14),
  );

  if (rows.length === 0) return result;
  rows.sort(
    (a, b) =>
      a.botId.localeCompare(b.botId)
      || a.createdAt.localeCompare(b.createdAt)
      || a.channelId.localeCompare(b.channelId),
  );

  const dmChannelIds = [...new Set(rows.filter((r) => r.channelType === "dm").map((r) => r.channelId))];
  const parentChannelIds = [
    ...new Set(rows.map((r) => r.parentChannelId).filter((id): id is string => Boolean(id))),
  ];
  const parentMessageIds = [
    ...new Set(rows.map((r) => r.parentMessageId).filter((id): id is string => Boolean(id))),
  ];
  const followedChannelIds = [...new Set(rows.map((r) => r.channelId))];
  const followedBotIds = [...new Set(rows.map((r) => r.botId))];

  const queryFollowingMarks = (
    ids: string[],
    matchCol: typeof communityMessageMark.channelId | typeof communityMessageMark.messageId,
  ) =>
    chunkedIn(
      ids,
      (batch) =>
        db
          .select({
            botId: communityMessageMark.userId,
            channelId: communityMessageMark.channelId,
            messageId: communityMessageMark.messageId,
            seq: communityMessage.seq,
            createdAt: communityMessageMark.createdAt,
            blocked: communityMessageMark.blocked,
            blockedBy: communityMessageMark.blockedBy,
          })
          .from(communityMessageMark)
          .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
          .where(
            and(
              inArray(communityMessageMark.userId, jsonTextSet(db, followedBotIds)),
              eq(communityMessageMark.following, 1),
              inArray(matchCol, batch),
            ),
          ),
      maxInParams(4),
    );

  const [parentChannels, parentMessages, channelMarkRows, openerMarkRows] = await Promise.all([
    chunkedIn(parentChannelIds, (ids) =>
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          name: communityChannel.name,
          serverId: communityChannel.serverId,
          archived: communityChannel.archived,
        })
        .from(communityChannel)
        .where(inArray(communityChannel.id, ids)),
    ),
    chunkedIn(parentMessageIds, (ids) =>
      db
        .select({ id: communityMessage.id, seq: communityMessage.seq })
        .from(communityMessage)
        .where(inArray(communityMessage.id, ids)),
    ),
    queryFollowingMarks(followedChannelIds, communityMessageMark.channelId),
    queryFollowingMarks(parentMessageIds, communityMessageMark.messageId),
  ]);

  const allDmChannelIds = [
    ...new Set([
      ...dmChannelIds,
      ...parentChannels.filter((p) => p.type === "dm").map((p) => p.id),
    ]),
  ];

  const marksByBotChannel = new Map<string, typeof channelMarkRows>();
  const allBlockerIds = new Set<string>();
  for (const m of channelMarkRows) {
    const key = `${m.botId}:${m.channelId}`;
    const list = marksByBotChannel.get(key) ?? [];
    list.push(m);
    marksByBotChannel.set(key, list);
    if (m.blocked !== 0) {
      for (const id of parseBlockedByIds(m.blockedBy)) allBlockerIds.add(id);
    }
  }
  const openerMarkByBotMessage = new Map<string, (typeof openerMarkRows)[number]>();
  for (const m of openerMarkRows) {
    openerMarkByBotMessage.set(`${m.botId}:${m.messageId}`, m);
    if (m.blocked !== 0) {
      for (const id of parseBlockedByIds(m.blockedBy)) allBlockerIds.add(id);
    }
  }

  const serverIds = [
    ...new Set(
      [
        ...rows.map((r) => r.serverId),
        ...parentChannels.map((p) => p.serverId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  const [dmMemberRows, servers, blockerUsers] = await Promise.all([
    chunkedIn(allDmChannelIds, (ids) =>
      db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
          name: user.name,
          discriminator: user.discriminator,
        })
        .from(communityChannelMember)
        .innerJoin(user, eq(user.id, communityChannelMember.userId))
        .where(
          and(
            inArray(communityChannelMember.channelId, ids),
            eq(communityChannelMember.relation, "access"),
          ),
        ),
    ),
    chunkedIn(serverIds, (ids) =>
      db
        .select({
          id: communityServer.id,
          name: communityServer.name,
          discriminator: communityServer.discriminator,
        })
        .from(communityServer)
        .where(inArray(communityServer.id, ids)),
    ),
    allBlockerIds.size > 0
      ? db
          .select({ id: user.id, name: user.name, discriminator: user.discriminator })
          .from(user)
          .where(and(
            inArray(user.id, jsonTextSet(db, [...allBlockerIds])),
            isNull(user.deletedAt),
          ))
      : Promise.resolve([]),
  ]);
  const blockerHandleById = new Map(
    blockerUsers
      .filter((u) => typeof u.discriminator === "string" && u.discriminator.length > 0)
      .map((u) => [u.id, `@${formatHandle(u.name, u.discriminator)}`]),
  );

  const dmMembersByChannel = new Map<string, Array<{ userId: string; name: string; discriminator: string }>>();
  for (const m of dmMemberRows) {
    const list = dmMembersByChannel.get(m.channelId) ?? [];
    list.push({ userId: m.userId, name: m.name, discriminator: m.discriminator });
    dmMembersByChannel.set(m.channelId, list);
  }
  const parentChannelById = new Map(parentChannels.map((p) => [p.id, p]));
  const parentSeqById = new Map(parentMessages.map((m) => [m.id, m.seq]));
  const serverHandleById = new Map(servers.map((s) => [s.id, formatHandle(s.name, s.discriminator)]));

  for (const row of rows) {
    const storedType = (row.channelType ?? "text") as StoredChannelType;
    let ref: ChannelRef | null = null;
    if (storedType === "dm") {
      const peer = dmMembersByChannel.get(row.channelId)?.find((m) => m.userId !== row.botId);
      if (peer) {
        ref = formatCanonicalRef({ type: "dm", peerSegment: formatHandle(peer.name, peer.discriminator) });
      }
    } else if (storedType === "group_dm") {
      ref = formatCanonicalRef({ type: "group_dm", groupId: row.channelId });
    } else if (row.parentChannelId && row.parentMessageId) {
      const parent = parentChannelById.get(row.parentChannelId);
      const rootSeq = parentSeqById.get(row.parentMessageId);
      if (parent && parent.archived === 0 && rootSeq !== undefined) {
        if (parent.type === "group_dm") {
          ref = formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq });
        } else if (parent.type === "dm") {
          const peer = dmMembersByChannel.get(parent.id)?.find((m) => m.userId !== row.botId);
          if (peer) {
            ref = formatCanonicalRef({
              type: "thread",
              peerSegment: formatHandle(peer.name, peer.discriminator),
              rootSeq,
            });
          }
        } else if (parent.serverId) {
          const serverHandle = serverHandleById.get(parent.serverId);
          if (serverHandle) {
            ref = formatCanonicalRef({
              type: "thread",
              serverHandle,
              parentName: parent.name,
              rootSeq,
            });
          }
        }
      }
    } else if (row.serverId) {
      const serverHandle = serverHandleById.get(row.serverId);
      if (serverHandle) {
        ref = formatCanonicalRef({ type: storedType, serverHandle, name: row.channelName ?? undefined });
      }
    }

    if (!ref) continue;
    const buildRawFollowMark = (
      msgRef: string,
      mark: { createdAt: string; messageId: string; blocked: number; blockedBy: string | null },
    ) => {
      const blocked = mark.blocked !== 0;
      return {
        msgRef,
        createdAt: mark.createdAt,
        messageId: mark.messageId,
        blocked,
        blockedBy: blocked
          ? parseBlockedByIds(mark.blockedBy)
              .map((id) => blockerHandleById.get(id))
              .filter((handle): handle is string => Boolean(handle))
          : [],
      };
    };
    const rawMarks: Array<ReturnType<typeof buildRawFollowMark>> = [];
    if (row.parentChannelId && row.parentMessageId) {
      const parent = parentChannelById.get(row.parentChannelId);
      const openerMark = openerMarkByBotMessage.get(`${row.botId}:${row.parentMessageId}`);
      if (parent?.type === "forum" && parent.serverId && openerMark && openerMark.seq !== null) {
        const serverHandle = serverHandleById.get(parent.serverId);
        if (serverHandle) {
          const parentForumRef = formatCanonicalRef({ type: "forum", serverHandle, name: parent.name });
          rawMarks.push(buildRawFollowMark(`${parentForumRef}#${openerMark.seq}`, openerMark));
        }
      }
    }
    for (const m of marksByBotChannel.get(`${row.botId}:${row.channelId}`) ?? []) {
      if (m.seq === null) continue;
      rawMarks.push(buildRawFollowMark(`${ref}#${m.seq}`, m));
    }
    rawMarks.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.messageId.localeCompare(b.messageId),
    );
    const boundedMarks = rawMarks.slice(-MAX_FOLLOW_MARKS_PER_CHANNEL);
    const markRefs = boundedMarks.map((item) => item.msgRef);
    const blockedByRef: Record<string, string[]> = {};
    for (const item of boundedMarks) {
      if (item.blocked) blockedByRef[item.msgRef] = item.blockedBy;
    }

    const list = result[row.botId] ?? [];
    list.push({
      channelId: row.channelId,
      channel: ref,
      updatedAt: row.updatedAt,
      lastActivityAt: newerIsoTimestamp(row.channelLastMessageAt, row.updatedAt),
      ...(markRefs.length > 0 ? { markRefs } : {}),
      ...(Object.keys(blockedByRef).length > 0 ? { blockedByRef } : {}),
    });
    result[row.botId] = list;
  }

  return result;
}

export async function clearBotChannelFollowsForMachine(
  db: Database,
  data: { machineId: string; botId: string; channelIds: string[]; ownerUserId?: string },
): Promise<{
  authorized: boolean;
  clearedChannelIds: string[];
  serverIdByChannelId: Map<string, string | null>;
  unfollowedProjectedThreads: Array<{ channelId: string; serverId: string | null }>;
  retainedProjectedChannelIds: string[];
}> {
  const empty = (authorized: boolean) => ({
    authorized,
    clearedChannelIds: [] as string[],
    serverIdByChannelId: new Map<string, string | null>(),
    unfollowedProjectedThreads: [] as Array<{ channelId: string; serverId: string | null }>,
    retainedProjectedChannelIds: [] as string[],
  });
  const bots = await listBotsForMachine(db, data.machineId);
  if (!bots.some((b) => b.id === data.botId)) return empty(false);
  const uniqueChannelIds = [...new Set(data.channelIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueChannelIds.length === 0) return empty(true);

  const uniqueChannelIdSet = new Set(uniqueChannelIds);
  const clearParentChannel = aliasedTable(communityChannel, "clear_follow_parent");
  const channelMeta = await Promise.all(
    chunk(uniqueChannelIds, maxInParams(4)).map((batch) =>
      db
        .select({
          id: communityChannel.id,
          type: communityChannel.type,
          parentChannelId: communityChannel.parentChannelId,
          parentMessageId: communityChannel.parentMessageId,
          parentType: clearParentChannel.type,
        })
        .from(communityChannel)
        .leftJoin(clearParentChannel, eq(clearParentChannel.id, communityChannel.parentChannelId))
        .where(inArray(communityChannel.id, batch)),
    ),
  ).then((parts) => parts.flat());

  const forumOpenerMessageIds = channelMeta
    .filter((ch) => ch.parentType === "forum" && Boolean(ch.parentMessageId))
    .map((ch) => ch.parentMessageId!);
  const eligibleParentIds = channelMeta
    .filter((ch) => ch.type === "text" || ch.type === "group_dm" || ch.type === "dm")
    .map((ch) => ch.id);
  const nonForumClearedThreads = channelMeta.filter(
    (ch) =>
      ch.type === "thread"
      && (ch.parentType === "text" || ch.parentType === "group_dm" || ch.parentType === "dm")
      && Boolean(ch.parentMessageId)
      && Boolean(ch.parentChannelId)
      && !uniqueChannelIdSet.has(ch.parentChannelId!),
  );

  const [projectedThreadRows, retainedParentMarks] = await Promise.all([
    eligibleParentIds.length > 0
      ? Promise.all(
          chunk(eligibleParentIds, maxInParams(6)).map((batch) =>
            db
              .select({ channelId: communityChannel.id, serverId: communityChannel.serverId })
              .from(communityMessageMark)
              .crossJoin(communityChannel)
              .leftJoin(
                communityBotChannelFollow,
                and(eq(communityBotChannelFollow.botId, data.botId), eq(communityBotChannelFollow.channelId, communityChannel.id)),
              )
              .where(and(
                eq(communityMessageMark.userId, data.botId),
                eq(communityMessageMark.following, 1),
                inArray(communityMessageMark.channelId, batch),
                eq(communityChannel.parentChannelId, communityMessageMark.channelId),
                eq(communityChannel.parentMessageId, communityMessageMark.messageId),
                eq(communityChannel.type, "thread"),
                eq(communityChannel.archived, 0),
                isNull(communityBotChannelFollow.channelId),
              )),
          ),
        ).then((parts) => parts.flat())
      : Promise.resolve([]),
    nonForumClearedThreads.length > 0
      ? Promise.all(
          chunk([...new Set(nonForumClearedThreads.map((ch) => ch.parentMessageId!))], maxInParams(4)).map((batch) =>
            db
              .select({ messageId: communityMessageMark.messageId })
              .from(communityMessageMark)
              .where(and(eq(communityMessageMark.userId, data.botId), inArray(communityMessageMark.messageId, batch), eq(communityMessageMark.following, 1))),
          ),
        ).then((parts) => parts.flat())
      : Promise.resolve([]),
  ]);

  await unfollowMarksForUserInChannels(db, { userId: data.botId, channelIds: uniqueChannelIds, forumOpenerMessageIds });

  const clearedChannelIds: string[] = [];
  const serverIdByChannelId = new Map<string, string | null>();
  for (const batch of chunk(uniqueChannelIds, maxInParams(4))) {
    const deleted = await db
      .delete(communityBotChannelFollow)
      .where(and(eq(communityBotChannelFollow.botId, data.botId), inArray(communityBotChannelFollow.channelId, batch)))
      .returning({ channelId: communityBotChannelFollow.channelId, serverId: communityBotChannelFollow.serverId });
    for (const row of deleted) {
      clearedChannelIds.push(row.channelId);
      serverIdByChannelId.set(row.channelId, row.serverId ?? null);
    }
  }

  const seenProjected = new Set<string>();
  const candidateProjected = projectedThreadRows
    .filter((row) => !uniqueChannelIdSet.has(row.channelId) && !seenProjected.has(row.channelId) && (seenProjected.add(row.channelId), true))
    .map((row) => ({ channelId: row.channelId, serverId: row.serverId ?? null }));

  let unfollowedProjectedThreads: Array<{ channelId: string; serverId: string | null }> = [];
  if (candidateProjected.length > 0) {
    const ownerUserId =
      data.ownerUserId
      ?? (await db.select({ ownerUserId: user.ownerUserId }).from(user).where(eq(user.id, data.botId)).limit(1))[0]?.ownerUserId
      ?? null;
    if (ownerUserId) {
      const readableIds = new Set(
        (await listReadableChannelsForUser(db, ownerUserId, candidateProjected.map((row) => row.channelId))).map((r) => r.id),
      );
      unfollowedProjectedThreads = candidateProjected.filter((row) => readableIds.has(row.channelId));
    }
  }

  const retainedMessageIds = new Set(retainedParentMarks.map((row) => row.messageId));
  const retainedProjectedChannelIds = nonForumClearedThreads
    .filter((ch) => retainedMessageIds.has(ch.parentMessageId!))
    .map((ch) => ch.id);

  return { authorized: true, clearedChannelIds, serverIdByChannelId, unfollowedProjectedThreads, retainedProjectedChannelIds };
}

function newerIsoTimestamp(a: string | null | undefined, b: string): string {
  if (!a) return b;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    return aMs >= bMs ? a : b;
  }
  return a >= b ? a : b;
}

export interface FollowingBotPublicProfileRow {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
}

export interface ChannelScopedFollowingBotRow extends FollowingBotPublicProfileRow {
  channelId: string;
  followUpdatedAt: string;
}

export interface ParentMessageFollowingBotRow extends FollowingBotPublicProfileRow {
  ownerUserId: string;
}

function dedupeChannelFollowingBotRows(rows: readonly ChannelScopedFollowingBotRow[]): ChannelScopedFollowingBotRow[] {
  const byKey = new Map<string, ChannelScopedFollowingBotRow>();
  for (const row of rows) {
    const key = `${row.channelId}:${row.id}`;
    const existing = byKey.get(key);
    byKey.set(key, existing ? { ...existing, followUpdatedAt: newerIsoTimestamp(existing.followUpdatedAt, row.followUpdatedAt) } : row);
  }
  return [...byKey.values()];
}

export async function listFollowingBotsForParentMessage(
  db: Database,
  data: { messageId: string; threadChannelId: string },
): Promise<ParentMessageFollowingBotRow[]> {
  const rows = await db
    .select({ id: user.id, ownerUserId: user.ownerUserId, name: user.name, discriminator: user.discriminator, image: user.image, avatarVersion: user.avatarVersion })
    .from(communityChannel)
    .crossJoin(communityMessageMark)
    .crossJoin(user)
    .crossJoin(communityBotBinding)
    .where(and(
      eq(communityChannel.id, data.threadChannelId),
      eq(communityChannel.archived, 0),
      eq(communityMessageMark.messageId, data.messageId),
      eq(communityMessageMark.following, 1),
      eq(user.id, communityMessageMark.userId),
      eq(user.isBot, true),
      isNotNull(user.ownerUserId),
      isNull(user.deletedAt),
      eq(communityBotBinding.userId, user.id),
      eq(communityBotBinding.isActive, true),
    ));
  const candidates = rows.filter((row): row is ParentMessageFollowingBotRow => typeof row.ownerUserId === "string" && row.ownerUserId.length > 0);
  if (candidates.length === 0) return [];
  const visibleIds = await filterChannelVisibleUserIds(db, data.threadChannelId, [...new Set(candidates.flatMap((row) => [row.id, row.ownerUserId]))]);
  return candidates.filter((row) => visibleIds.has(row.id) && visibleIds.has(row.ownerUserId));
}

async function listProjectedSideThreadFollows(
  db: Database,
  parentRows: ReadonlyArray<ChannelScopedFollowingBotRow & { channelType: string | null }>,
): Promise<ChannelScopedFollowingBotRow[]> {
  const eligible = parentRows.filter(
    (row) => row.channelType === "text" || row.channelType === "group_dm" || row.channelType === "dm",
  );
  if (eligible.length === 0) return [];
  const parentByKey = new Map<string, ChannelScopedFollowingBotRow>();
  for (const { channelType: _channelType, ...row } of eligible) parentByKey.set(`${row.id}:${row.channelId}`, row);
  const botIds = [...new Set(eligible.map((r) => r.id))];
  const channelIds = [...new Set(eligible.map((r) => r.channelId))];
  const rows = await Promise.all(
    chunk(channelIds, maxInParams(6)).map((batch) =>
      db
        .select({
          botId: communityMessageMark.userId,
          parentChannelId: communityMessageMark.channelId,
          channelId: communityChannel.id,
          followUpdatedAt: sql<string>`coalesce(${communityMessageMark.updatedAt}, ${communityMessageMark.createdAt})`.as("projected_follow_updated_at"),
        })
        .from(communityMessageMark)
        .crossJoin(communityChannel)
        .where(and(
          inArray(communityMessageMark.userId, jsonTextSet(db, botIds)),
          eq(communityMessageMark.following, 1),
          inArray(communityMessageMark.channelId, batch),
          eq(communityChannel.parentChannelId, communityMessageMark.channelId),
          eq(communityChannel.parentMessageId, communityMessageMark.messageId),
          eq(communityChannel.type, "thread"),
          eq(communityChannel.archived, 0),
        )),
    ),
  ).then((parts) => parts.flat());
  return rows.flatMap((row) => {
    const parent = parentByKey.get(`${row.botId}:${row.parentChannelId}`);
    return parent ? [{ ...parent, channelId: row.channelId, followUpdatedAt: row.followUpdatedAt }] : [];
  });
}

export async function listFollowingBotsForServer(
  db: Database,
  serverId: string,
  viewerUserId: string,
): Promise<ChannelScopedFollowingBotRow[]> {
  const channel = {
    id: communityChannel.id,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
  };
  const directRows = await db
    .select({
      channelId: communityBotChannelFollow.channelId,
      channelType: communityChannel.type,
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      followUpdatedAt: communityBotChannelFollow.updatedAt,
    })
    .from(communityBotChannelFollow)
    .crossJoin(communityChannel)
    .crossJoin(user)
    .crossJoin(communityBotBinding)
    .where(
      and(
        isNotNull(communityBotChannelFollow.serverId),
        eq(communityBotChannelFollow.serverId, serverId),
        eq(communityChannel.id, communityBotChannelFollow.channelId),
        eq(communityChannel.serverId, serverId),
        eq(communityChannel.archived, 0),
        eq(user.id, communityBotChannelFollow.botId),
        eq(communityBotBinding.userId, communityBotChannelFollow.botId),
        channelReadableSql(viewerUserId, channel),
        eq(user.isBot, true),
        eq(user.ownerUserId, viewerUserId),
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, true),
        channelReadableSql(communityBotChannelFollow.botId, channel),
      ),
    );
  const projectedRows = await listProjectedSideThreadFollows(db, directRows);
  return dedupeChannelFollowingBotRows([
    ...directRows.map(({ channelType: _channelType, ...row }) => row),
    ...projectedRows,
  ]);
}

export async function listFollowingBotsForUserDms(
  db: Database,
  viewerUserId: string,
): Promise<ChannelScopedFollowingBotRow[]> {
  const selectFields = {
    channelId: communityBotChannelFollow.channelId,
    id: user.id,
    name: user.name,
    discriminator: user.discriminator,
    image: user.image,
    avatarVersion: user.avatarVersion,
    followUpdatedAt: communityBotChannelFollow.updatedAt,
  };
  const parentChannel = aliasedTable(communityChannel, "dm_follow_parent");
  const dmBlockOut = aliasedTable(communityFriendship, "dm_thr_block_out");
  const dmBlockIn = aliasedTable(communityFriendship, "dm_thr_block_in");
  const childChannelRef = {
    id: communityChannel.id,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
  };
  const [topLevelRows, threadRows] = await runBatch(db, [
    db
      .select({ ...selectFields, channelType: communityChannel.type })
      .from(communityChannelMember)
      .innerJoin(
        communityChannel,
        eq(communityChannel.id, communityChannelMember.channelId),
      )
      .innerJoin(
        communityBotChannelFollow,
        eq(communityBotChannelFollow.channelId, communityChannel.id),
      )
      .innerJoin(user, eq(user.id, communityBotChannelFollow.botId))
      .innerJoin(
        communityBotBinding,
        eq(communityBotBinding.userId, communityBotChannelFollow.botId),
      )
      .where(
        and(
          eq(communityChannelMember.userId, viewerUserId),
          eq(communityChannelMember.relation, "access"),
          or(
            eq(communityChannel.type, "dm"),
            eq(communityChannel.type, "group_dm"),
          ),
          eq(communityChannel.archived, 0),
          eq(user.isBot, true),
          eq(user.ownerUserId, viewerUserId),
          isNull(user.deletedAt),
          eq(communityBotBinding.isActive, true),
          channelReadableSql(communityBotChannelFollow.botId, childChannelRef),
          or(
            ne(communityChannel.type, "dm"),
            dmPeerReadableSql(db, communityBotChannelFollow.botId, communityChannel.id),
          ),
        ),
      ),
    db
      .select(selectFields)
      .from(communityChannelMember)
      .crossJoin(parentChannel)
      .crossJoin(communityChannel)
      .crossJoin(communityBotChannelFollow)
      .crossJoin(user)
      .crossJoin(communityBotBinding)
      .leftJoin(
        dmBlockOut,
        and(
          eq(parentChannel.type, "dm"),
          eq(dmBlockOut.requesterId, communityBotChannelFollow.botId),
          eq(dmBlockOut.addresseeId, viewerUserId),
          eq(dmBlockOut.status, "blocked"),
        ),
      )
      .leftJoin(
        dmBlockIn,
        and(
          eq(parentChannel.type, "dm"),
          sql`+${dmBlockIn.requesterId} = ${viewerUserId}`,
          eq(dmBlockIn.addresseeId, communityBotChannelFollow.botId),
          eq(dmBlockIn.status, "blocked"),
        ),
      )
      .where(
        and(
          eq(communityChannelMember.userId, viewerUserId),
          eq(communityChannelMember.relation, "access"),
          eq(parentChannel.id, communityChannelMember.channelId),
          or(
            eq(parentChannel.type, "group_dm"),
            eq(parentChannel.type, "dm"),
          ),
          eq(parentChannel.archived, 0),
          eq(communityChannel.parentChannelId, parentChannel.id),
          eq(communityChannel.type, "thread"),
          isNull(communityChannel.serverId),
          eq(communityChannel.archived, 0),
          eq(communityBotChannelFollow.channelId, communityChannel.id),
          eq(user.id, communityBotChannelFollow.botId),
          eq(user.ownerUserId, viewerUserId),
          eq(communityBotBinding.userId, communityBotChannelFollow.botId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          eq(communityBotBinding.isActive, true),
          channelReadableSql(communityBotChannelFollow.botId, childChannelRef),
          isNull(dmBlockOut.id),
          isNull(dmBlockIn.id),
        ),
      ),
  ]);
  const projectedRows = await listProjectedSideThreadFollows(db, topLevelRows);
  return dedupeChannelFollowingBotRows([
    ...topLevelRows.map(({ channelType: _channelType, ...row }) => row),
    ...threadRows,
    ...projectedRows,
  ]);
}

export async function getFollowingBotPublicProfile(
  db: Database,
  botId: string,
): Promise<FollowingBotPublicProfileRow | null> {
  const [row] = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(user)
    .where(and(eq(user.id, botId), eq(user.isBot, true), isNull(user.deletedAt)))
    .limit(1);

  return row ?? null;
}
