import { aliasedTable, and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  communityBotActivityEvent,
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityMessageMark,
  communityServer,
  communityUserProfile,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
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
import { channelActiveParticipantSql, channelReadableSql } from "./channel";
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
          channelActiveParticipantSql(communityBotChannelFollow.botId, channel, { userIsBot: true }),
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
}> {
  const bots = await listBotsForMachine(db, data.machineId);
  if (!bots.some((b) => b.id === data.botId)) {
    return { authorized: false, clearedChannelIds: [], serverIdByChannelId: new Map() };
  }
  const uniqueChannelIds = [...new Set(data.channelIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueChannelIds.length === 0) {
    return { authorized: true, clearedChannelIds: [], serverIdByChannelId: new Map() };
  }

  const channelMeta = await Promise.all(
    chunk(uniqueChannelIds, maxInParams(4)).map((batch) =>
      db
        .select({
          id: communityChannel.id,
          parentMessageId: communityChannel.parentMessageId,
        })
        .from(communityChannel)
        .where(inArray(communityChannel.id, batch)),
    ),
  ).then((parts) => parts.flat());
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
  return { authorized: true, clearedChannelIds, serverIdByChannelId };
}

export type ChannelFollowingBotRow = {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  statusEmoji: string | null;
  statusText: string | null;
  followUpdatedAt: string;
  lastActivityAt: string;
};

function newerIsoTimestamp(a: string | null | undefined, b: string): string {
  if (!a) return b;
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (!Number.isNaN(aMs) && !Number.isNaN(bMs)) {
    return aMs >= bMs ? a : b;
  }
  return a >= b ? a : b;
}

export async function listFollowingBotsForChannel(
  db: Database,
  channelId: string,
): Promise<ChannelFollowingBotRow[]> {
  const channel = {
    id: communityChannel.id,
    type: communityChannel.type,
    serverId: communityChannel.serverId,
    parentChannelId: communityChannel.parentChannelId,
  };
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
      followUpdatedAt: communityBotChannelFollow.updatedAt,
      latestEventAt: sql<string | null>`(SELECT ${communityBotActivityEvent.createdAt} FROM ${communityBotActivityEvent} WHERE ${communityBotActivityEvent.botId} = ${communityBotChannelFollow.botId} ORDER BY ${communityBotActivityEvent.createdAt} DESC, ${communityBotActivityEvent.id} DESC LIMIT 1)`,
    })
    .from(communityBotChannelFollow)
    .innerJoin(
      communityChannel,
      eq(communityChannel.id, communityBotChannelFollow.channelId),
    )
    .innerJoin(user, eq(user.id, communityBotChannelFollow.botId))
    .innerJoin(
      communityBotBinding,
      eq(communityBotBinding.userId, communityBotChannelFollow.botId),
    )
    .leftJoin(
      communityUserProfile,
      eq(communityUserProfile.userId, communityBotChannelFollow.botId),
    )
    .where(
      and(
        eq(communityBotChannelFollow.channelId, channelId),
        eq(communityChannel.archived, 0),
        eq(user.isBot, true),
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, true),
        channelActiveParticipantSql(communityBotChannelFollow.botId, channel, { userIsBot: true }),
        or(
          ne(communityChannel.type, "dm"),
          dmPeerReadableSql(db, communityBotChannelFollow.botId, communityChannel.id),
        ),
      ),
    );

  return rows.map(({ latestEventAt, ...row }) => ({
    ...row,
    lastActivityAt: newerIsoTimestamp(latestEventAt, row.followUpdatedAt),
  }));
}

export interface FollowingBotPublicProfileRow {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  statusEmoji: string | null;
  statusText: string | null;
}

export interface ChannelScopedFollowingBotRow extends FollowingBotPublicProfileRow {
  channelId: string;
  followUpdatedAt: string;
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
  };
  return db
    .select({
      channelId: communityBotChannelFollow.channelId,
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
      followUpdatedAt: communityBotChannelFollow.updatedAt,
    })
    .from(communityBotChannelFollow)
    .crossJoin(communityChannel)
    .crossJoin(user)
    .crossJoin(communityBotBinding)
    .leftJoin(
      communityUserProfile,
      eq(communityUserProfile.userId, communityBotChannelFollow.botId),
    )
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
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, true),
        channelActiveParticipantSql(communityBotChannelFollow.botId, channel, { userIsBot: true }),
      ),
    );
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
    statusEmoji: communityUserProfile.statusEmoji,
    statusText: communityUserProfile.statusText,
    followUpdatedAt: communityBotChannelFollow.updatedAt,
  };
  const parentChannel = aliasedTable(communityChannel, "dm_follow_parent");
  const [topLevelRows, threadRows] = await Promise.all([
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
      .leftJoin(
        communityUserProfile,
        eq(communityUserProfile.userId, communityBotChannelFollow.botId),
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
          isNull(user.deletedAt),
          eq(communityBotBinding.isActive, true),
          channelReadableSql(communityBotChannelFollow.botId, {
            id: communityChannel.id,
            type: communityChannel.type,
            serverId: communityChannel.serverId,
            parentChannelId: communityChannel.parentChannelId,
          }),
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
        communityUserProfile,
        eq(communityUserProfile.userId, communityBotChannelFollow.botId),
      )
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
          eq(communityBotBinding.userId, communityBotChannelFollow.botId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          eq(communityBotBinding.isActive, true),
          channelReadableSql(communityBotChannelFollow.botId, {
            id: communityChannel.id,
            type: communityChannel.type,
            serverId: communityChannel.serverId,
            parentChannelId: communityChannel.parentChannelId,
          }),
        ),
      ),
  ]);
  return [...topLevelRows, ...threadRows];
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
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(user)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(and(eq(user.id, botId), eq(user.isBot, true), isNull(user.deletedAt)))
    .limit(1);

  return row ?? null;
}
