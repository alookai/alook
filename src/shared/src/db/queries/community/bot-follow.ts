import { aliasedTable, and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  communityBotChannelFollow,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityServerMember,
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
import { channelReadableSql, filterChannelVisibleUserIds } from "./channel";
import { dmPeerReadableSql } from "./dm";
import { MAX_FOLLOW_MARKS_PER_CHANNEL, unfollowMarksForUserInChannels } from "./mark";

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
            ne(communityChannel.type, "dm"),
            dmPeerReadableSql(db, communityBotChannelFollow.botId, communityChannel.id),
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

  const [dmMemberRows, parentChannels, parentMessages, channelMarkRows, openerMarkRows] = await Promise.all([
    chunkedIn(dmChannelIds, (ids) =>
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
    chunkedIn(
      followedChannelIds,
      (ids) =>
        db
          .select({
            botId: communityMessageMark.userId,
            channelId: communityMessageMark.channelId,
            messageId: communityMessageMark.messageId,
            seq: communityMessage.seq,
            createdAt: communityMessageMark.createdAt,
          })
          .from(communityMessageMark)
          .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
          .where(
            and(
              inArray(communityMessageMark.userId, jsonTextSet(db, followedBotIds)),
              eq(communityMessageMark.following, 1),
              inArray(communityMessageMark.channelId, ids),
            ),
          ),
      maxInParams(4),
    ),
    chunkedIn(
      parentMessageIds,
      (ids) =>
        db
          .select({
            botId: communityMessageMark.userId,
            channelId: communityMessageMark.channelId,
            messageId: communityMessageMark.messageId,
            seq: communityMessage.seq,
            createdAt: communityMessageMark.createdAt,
          })
          .from(communityMessageMark)
          .innerJoin(communityMessage, eq(communityMessage.id, communityMessageMark.messageId))
          .where(
            and(
              inArray(communityMessageMark.userId, jsonTextSet(db, followedBotIds)),
              inArray(communityMessageMark.messageId, ids),
              eq(communityMessageMark.following, 1),
            ),
          ),
      maxInParams(4),
    ),
  ]);

  const marksByBotChannel = new Map<string, typeof channelMarkRows>();
  for (const m of channelMarkRows) {
    const key = `${m.botId}:${m.channelId}`;
    const list = marksByBotChannel.get(key) ?? [];
    list.push(m);
    marksByBotChannel.set(key, list);
  }
  const openerMarkByBotMessage = new Map<string, (typeof openerMarkRows)[number]>();
  for (const m of openerMarkRows) {
    openerMarkByBotMessage.set(`${m.botId}:${m.messageId}`, m);
  }

  const serverIds = [
    ...new Set(
      [
        ...rows.map((r) => r.serverId),
        ...parentChannels.map((p) => p.serverId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
  const servers = await chunkedIn(serverIds, (ids) =>
    db
      .select({
        id: communityServer.id,
        name: communityServer.name,
        discriminator: communityServer.discriminator,
      })
      .from(communityServer)
      .where(inArray(communityServer.id, ids)),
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
    } else if (storedType === "work_thread") {
      ref = formatCanonicalRef({ type: "work_thread", workThreadId: row.channelId });
    } else if (row.parentChannelId && row.parentMessageId) {
      const parent = parentChannelById.get(row.parentChannelId);
      const rootSeq = parentSeqById.get(row.parentMessageId);
      if (parent && parent.archived === 0 && rootSeq !== undefined) {
        if (parent.type === "group_dm") {
          ref = formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq });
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
    const rawMarks: Array<{
      msgRef: string;
      createdAt: string;
      messageId: string;
    }> = [];
    if (row.parentChannelId && row.parentMessageId) {
      const parent = parentChannelById.get(row.parentChannelId);
      const openerMark = openerMarkByBotMessage.get(`${row.botId}:${row.parentMessageId}`);
      if (parent?.type === "forum" && parent.serverId && openerMark && openerMark.seq !== null) {
        const serverHandle = serverHandleById.get(parent.serverId);
        if (serverHandle) {
          const parentForumRef = formatCanonicalRef({ type: "forum", serverHandle, name: parent.name });
          rawMarks.push({
            msgRef: `${parentForumRef}#${openerMark.seq}`,
            createdAt: openerMark.createdAt,
            messageId: openerMark.messageId,
          });
        }
      }
    }
    for (const m of marksByBotChannel.get(`${row.botId}:${row.channelId}`) ?? []) {
      if (m.seq === null) continue;
      rawMarks.push({
        msgRef: `${ref}#${m.seq}`,
        createdAt: m.createdAt,
        messageId: m.messageId,
      });
    }
    rawMarks.sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.messageId.localeCompare(b.messageId),
    );
    const markRefs = rawMarks
      .slice(-MAX_FOLLOW_MARKS_PER_CHANNEL)
      .map((item) => item.msgRef);

    const list = result[row.botId] ?? [];
    list.push({
      channelId: row.channelId,
      channel: ref,
      updatedAt: row.updatedAt,
      lastActivityAt: newerIsoTimestamp(row.channelLastMessageAt, row.updatedAt),
      ...(markRefs.length > 0 ? { markRefs } : {}),
    });
    result[row.botId] = list;
  }

  return result;
}

export async function clearBotChannelFollowsForMachine(
  db: Database,
  data: { machineId: string; botId: string; channelIds: string[] },
): Promise<{
  authorized: boolean;
  clearedChannelIds: string[];
  serverIdByChannelId: Map<string, string | null>;
  unfollowedProjectedThreads: Array<{ channelId: string; serverId: string | null }>;
}> {
  const bots = await listBotsForMachine(db, data.machineId);
  if (!bots.some((b) => b.id === data.botId)) {
    return {
      authorized: false,
      clearedChannelIds: [],
      serverIdByChannelId: new Map(),
      unfollowedProjectedThreads: [],
    };
  }
  const uniqueChannelIds = [...new Set(data.channelIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueChannelIds.length === 0) {
    return {
      authorized: true,
      clearedChannelIds: [],
      serverIdByChannelId: new Map(),
      unfollowedProjectedThreads: [],
    };
  }

  const uniqueChannelIdSet = new Set(uniqueChannelIds);
  const [channelMeta, projectedThreadRows] = await Promise.all([
    Promise.all(
      chunk(uniqueChannelIds, maxInParams(4)).map((batch) =>
        db
          .select({
            id: communityChannel.id,
            parentMessageId: communityChannel.parentMessageId,
          })
          .from(communityChannel)
          .where(inArray(communityChannel.id, batch)),
      ),
    ).then((parts) => parts.flat()),
    db
      .select({
        parentChannelId: communityMessageMark.channelId,
        channelId: communityChannel.id,
        serverId: communityChannel.serverId,
      })
      .from(communityMessageMark)
      .crossJoin(communityChannel)
      .leftJoin(
        communityBotChannelFollow,
        and(
          eq(communityBotChannelFollow.botId, data.botId),
          eq(communityBotChannelFollow.channelId, communityChannel.id),
        ),
      )
      .where(
        and(
          eq(communityMessageMark.userId, data.botId),
          eq(communityMessageMark.following, 1),
          eq(communityChannel.parentChannelId, communityMessageMark.channelId),
          eq(communityChannel.parentMessageId, communityMessageMark.messageId),
          eq(communityChannel.type, "thread"),
          eq(communityChannel.archived, 0),
          isNull(communityBotChannelFollow.channelId),
        ),
      ),
  ]);
  const forumOpenerMessageIds = channelMeta
    .map((ch) => ch.parentMessageId)
    .filter((id): id is string => Boolean(id));

  await unfollowMarksForUserInChannels(db, {
    userId: data.botId,
    channelIds: uniqueChannelIds,
    forumOpenerMessageIds,
  });

  const clearedChannelIds: string[] = [];
  const serverIdByChannelId = new Map<string, string | null>();
  for (const batch of chunk(uniqueChannelIds, maxInParams(4))) {
    const deleted = await db
      .delete(communityBotChannelFollow)
      .where(
        and(
          eq(communityBotChannelFollow.botId, data.botId),
          inArray(communityBotChannelFollow.channelId, batch),
        ),
      )
      .returning({
        channelId: communityBotChannelFollow.channelId,
        serverId: communityBotChannelFollow.serverId,
      });
    for (const row of deleted) {
      clearedChannelIds.push(row.channelId);
      serverIdByChannelId.set(row.channelId, row.serverId ?? null);
    }
  }
  const seenProjected = new Set<string>();
  const unfollowedProjectedThreads: Array<{ channelId: string; serverId: string | null }> = [];
  for (const row of projectedThreadRows) {
    if (
      !uniqueChannelIdSet.has(row.parentChannelId)
      || uniqueChannelIdSet.has(row.channelId)
      || seenProjected.has(row.channelId)
    ) {
      continue;
    }
    seenProjected.add(row.channelId);
    unfollowedProjectedThreads.push({
      channelId: row.channelId,
      serverId: row.serverId ?? null,
    });
  }
  return {
    authorized: true,
    clearedChannelIds,
    serverIdByChannelId,
    unfollowedProjectedThreads,
  };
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

function dedupeChannelFollowingBotRows(
  rows: readonly ChannelScopedFollowingBotRow[],
): ChannelScopedFollowingBotRow[] {
  const byKey = new Map<string, ChannelScopedFollowingBotRow>();
  for (const row of rows) {
    const key = `${row.channelId}:${row.id}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, row);
      continue;
    }
    const followUpdatedAt = newerIsoTimestamp(existing.followUpdatedAt, row.followUpdatedAt);
    if (followUpdatedAt !== existing.followUpdatedAt) {
      byKey.set(key, { ...existing, followUpdatedAt });
    }
  }
  return [...byKey.values()];
}

export async function listFollowingBotsForParentMessage(
  db: Database,
  data: { messageId: string; threadChannelId: string },
): Promise<ParentMessageFollowingBotRow[]> {
  const rows = await db
    .select({
      id: user.id,
      ownerUserId: user.ownerUserId,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(communityChannel)
    .crossJoin(communityMessageMark)
    .crossJoin(user)
    .crossJoin(communityBotBinding)
    .where(
      and(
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
      ),
    );
  const candidates = rows.filter(
    (row): row is ParentMessageFollowingBotRow => typeof row.ownerUserId === "string" && row.ownerUserId.length > 0,
  );
  if (candidates.length === 0) return [];
  const visibleBotIds = await filterChannelVisibleUserIds(
    db,
    data.threadChannelId,
    candidates.map((row) => row.id),
  );
  return candidates.filter((row) => visibleBotIds.has(row.id));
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
  const parentChannel = aliasedTable(communityChannel, "srv_follow_parent");
  const parentCategory = aliasedTable(communityCategory, "srv_follow_parent_cat");
  const viewerUser = aliasedTable(user, "srv_follow_viewer");
  const viewerServerMember = aliasedTable(communityServerMember, "srv_follow_viewer_sm");
  const botServerMember = aliasedTable(communityServerMember, "srv_follow_bot_sm");
  const viewerAccess = aliasedTable(communityChannelMember, "srv_follow_viewer_access");
  const viewerPermNone = aliasedTable(communityChannelMember, "srv_follow_viewer_perm_none");
  const botAccess = aliasedTable(communityChannelMember, "srv_follow_bot_access");
  const botPermNone = aliasedTable(communityChannelMember, "srv_follow_bot_perm_none");
  const botPoster = aliasedTable(communityChannelMember, "srv_follow_bot_poster");
  const botPermRead = aliasedTable(communityChannelMember, "srv_follow_bot_perm_read");
  const [directRows, projectedThreadRows] = await runBatch(db, [
    db
      .select({
        channelId: communityBotChannelFollow.channelId,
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
      ),
    db
      .select({
        channelId: sql<string>`${communityChannel.id}`.as("projected_channel_id"),
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        image: user.image,
        avatarVersion: user.avatarVersion,
        followUpdatedAt: sql<string>`coalesce(${communityMessageMark.updatedAt}, ${communityMessageMark.createdAt})`.as("projected_follow_updated_at"),
      })
      .from(user)
      .crossJoin(communityBotBinding)
      .crossJoin(communityMessageMark)
      .crossJoin(parentChannel)
      .crossJoin(communityChannel)
      .crossJoin(viewerUser)
      .crossJoin(viewerServerMember)
      .crossJoin(botServerMember)
      .leftJoin(parentCategory, eq(parentCategory.id, parentChannel.categoryId))
      .leftJoin(
        viewerAccess,
        and(
          eq(viewerAccess.channelId, parentChannel.id),
          eq(viewerAccess.userId, viewerUserId),
          eq(viewerAccess.relation, "access"),
        ),
      )
      .leftJoin(
        viewerPermNone,
        and(
          eq(viewerPermNone.channelId, parentChannel.id),
          eq(viewerPermNone.userId, viewerUserId),
          eq(viewerPermNone.relation, "perm_none"),
        ),
      )
      .leftJoin(
        botAccess,
        and(
          eq(botAccess.channelId, parentChannel.id),
          eq(botAccess.userId, user.id),
          eq(botAccess.relation, "access"),
        ),
      )
      .leftJoin(
        botPermNone,
        and(
          eq(botPermNone.channelId, parentChannel.id),
          eq(botPermNone.userId, user.id),
          eq(botPermNone.relation, "perm_none"),
        ),
      )
      .leftJoin(
        botPoster,
        and(
          eq(botPoster.channelId, parentChannel.id),
          eq(botPoster.userId, user.id),
          eq(botPoster.relation, "poster"),
        ),
      )
      .leftJoin(
        botPermRead,
        and(
          eq(botPermRead.channelId, parentChannel.id),
          eq(botPermRead.userId, user.id),
          eq(botPermRead.relation, "perm_read"),
        ),
      )
      .where(
        and(
          eq(user.ownerUserId, viewerUserId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          eq(communityBotBinding.userId, user.id),
          eq(communityBotBinding.isActive, true),
          eq(communityMessageMark.userId, user.id),
          eq(communityMessageMark.following, 1),
          eq(parentChannel.id, communityMessageMark.channelId),
          eq(parentChannel.serverId, serverId),
          eq(parentChannel.type, "text"),
          eq(parentChannel.archived, 0),
          eq(communityChannel.parentChannelId, parentChannel.id),
          eq(communityChannel.parentMessageId, communityMessageMark.messageId),
          eq(communityChannel.serverId, serverId),
          eq(communityChannel.type, "thread"),
          eq(communityChannel.archived, 0),
          eq(viewerUser.id, viewerUserId),
          eq(viewerServerMember.serverId, serverId),
          eq(viewerServerMember.userId, viewerUserId),
          eq(botServerMember.serverId, serverId),
          eq(botServerMember.userId, user.id),
          or(
            isNull(parentCategory.private),
            eq(parentCategory.private, 0),
            eq(parentChannel.creatorId, viewerUserId),
            isNotNull(viewerAccess.id),
          ),
          or(
            and(
              eq(viewerUser.isBot, false),
              or(
                eq(viewerServerMember.role, "owner"),
                eq(viewerServerMember.role, "admin"),
              ),
            ),
            isNull(viewerPermNone.id),
          ),
          or(
            isNull(parentCategory.private),
            eq(parentCategory.private, 0),
            eq(parentChannel.creatorId, user.id),
            isNotNull(botAccess.id),
          ),
          isNull(botPermNone.id),
          or(
            ne(parentChannel.botDefaultPermission, "none"),
            isNull(viewerServerMember.hideMyBots),
            eq(viewerServerMember.hideMyBots, true),
            isNotNull(botPoster.id),
            isNotNull(botPermRead.id),
          ),
        ),
      ),
  ]);
  return dedupeChannelFollowingBotRows([...directRows, ...projectedThreadRows]);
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
  const projectedParentChannel = aliasedTable(communityChannel, "dm_proj_follow_parent");
  const projectedBotAccess = aliasedTable(communityChannelMember, "dm_proj_bot_access");
  const childChannelRef = {
    id: communityChannel.id,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
    creatorId: communityChannel.creatorId,
  };
  const [topLevelRows, threadRows, projectedThreadRows] = await runBatch(db, [
    db
      .select(selectFields)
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
            eq(communityChannel.type, "work_thread"),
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
      .where(
        and(
          eq(communityChannelMember.userId, viewerUserId),
          eq(communityChannelMember.relation, "access"),
          eq(parentChannel.id, communityChannelMember.channelId),
          eq(parentChannel.type, "group_dm"),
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
        ),
      ),
    db
      .select({
        channelId: sql<string>`${communityChannel.id}`.as("projected_channel_id"),
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        image: user.image,
        avatarVersion: user.avatarVersion,
        followUpdatedAt: sql<string>`coalesce(${communityMessageMark.updatedAt}, ${communityMessageMark.createdAt})`.as("projected_follow_updated_at"),
      })
      .from(user)
      .crossJoin(communityBotBinding)
      .crossJoin(communityMessageMark)
      .crossJoin(projectedParentChannel)
      .crossJoin(communityChannelMember)
      .crossJoin(communityChannel)
      .leftJoin(
        projectedBotAccess,
        and(
          eq(projectedBotAccess.channelId, projectedParentChannel.id),
          eq(projectedBotAccess.userId, user.id),
          eq(projectedBotAccess.relation, "access"),
        ),
      )
      .where(
        and(
          eq(user.ownerUserId, viewerUserId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          eq(communityBotBinding.userId, user.id),
          eq(communityBotBinding.isActive, true),
          eq(communityMessageMark.userId, user.id),
          eq(communityMessageMark.following, 1),
          eq(projectedParentChannel.id, communityMessageMark.channelId),
          eq(projectedParentChannel.type, "group_dm"),
          eq(projectedParentChannel.archived, 0),
          eq(communityChannelMember.channelId, projectedParentChannel.id),
          eq(communityChannelMember.userId, viewerUserId),
          eq(communityChannelMember.relation, "access"),
          eq(communityChannel.parentChannelId, projectedParentChannel.id),
          eq(communityChannel.parentMessageId, communityMessageMark.messageId),
          eq(communityChannel.type, "thread"),
          isNull(communityChannel.serverId),
          eq(communityChannel.archived, 0),
          or(
            eq(projectedParentChannel.creatorId, user.id),
            isNotNull(projectedBotAccess.id),
          ),
        ),
      ),
  ]);
  return dedupeChannelFollowingBotRows([...topLevelRows, ...threadRows, ...projectedThreadRows]);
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
