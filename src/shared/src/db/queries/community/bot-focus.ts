import { and, eq, inArray, ne, or } from "drizzle-orm";
import {
  communityBotChannelFocus,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../../index";
import type { ChannelRef, DaemonFocusedChannelEntry } from "../../../community-cli-contract";
import { formatCanonicalRef } from "../../../community-cli-contract";
import { formatHandle } from "../../../lib/discriminator";
import type { StoredChannelType } from "../../../utils/community-roles";
import { chunk, D1_MAX_IN_PARAMS, maxInParams } from "../_chunk";
import { listBotsForMachine } from "./bot";
import { channelReadableSql } from "./channel";
import { dmPeerReadableSql } from "./dm";

export async function hasBotChannelFocus(
  db: Database,
  data: { botId: string; channelId: string },
): Promise<boolean> {
  const rows = await db
    .select({ channelId: communityBotChannelFocus.channelId })
    .from(communityBotChannelFocus)
    .where(
      and(
        eq(communityBotChannelFocus.botId, data.botId),
        eq(communityBotChannelFocus.channelId, data.channelId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export function buildSetBotChannelFocusStatement(
  db: Database,
  data: { botId: string; channelId: string; now?: string },
) {
  const now = data.now ?? new Date().toISOString();
  return db
    .insert(communityBotChannelFocus)
    .values({
      botId: data.botId,
      channelId: data.channelId,
      createdAt: now,
      updatedAt: now,
    });
}

export function buildClearBotChannelFocusStatement(
  db: Database,
  data: { botId: string; channelId: string },
) {
  return db
    .delete(communityBotChannelFocus)
    .where(
      and(
        eq(communityBotChannelFocus.botId, data.botId),
        eq(communityBotChannelFocus.channelId, data.channelId),
      ),
    );
}

export async function setBotChannelFocus(
  db: Database,
  data: { botId: string; channelId: string; now?: string },
): Promise<void> {
  await buildSetBotChannelFocusStatement(db, data);
}

export async function clearBotChannelFocus(
  db: Database,
  data: { botId: string; channelId: string },
): Promise<void> {
  await buildClearBotChannelFocusStatement(db, data);
}

export async function listBotChannelFocusesForMachine(
  db: Database,
  machineId: string,
  options: { botId?: string } = {},
): Promise<Record<string, DaemonFocusedChannelEntry[]>> {
  const result: Record<string, DaemonFocusedChannelEntry[]> = {};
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
        botId: communityBotChannelFocus.botId,
        channelId: communityBotChannelFocus.channelId,
        createdAt: communityBotChannelFocus.createdAt,
        updatedAt: communityBotChannelFocus.updatedAt,
        channelName: communityChannel.name,
        channelType: communityChannel.type,
        serverId: communityChannel.serverId,
        parentChannelId: communityChannel.parentChannelId,
        parentMessageId: communityChannel.parentMessageId,
      })
      .from(communityBotChannelFocus)
      .innerJoin(
        communityChannel,
        eq(communityChannel.id, communityBotChannelFocus.channelId),
      )
      .where(
        and(
          inArray(communityBotChannelFocus.botId, botIds),
          channelReadableSql(communityBotChannelFocus.botId, channel),
          or(
            ne(communityChannel.type, "dm"),
            dmPeerReadableSql(db, communityBotChannelFocus.botId, communityChannel.id),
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

  const [dmMemberRows, parentChannels, parentMessages] = await Promise.all([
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
  ]);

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
      if (parent && rootSeq !== undefined) {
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
    const list = result[row.botId] ?? [];
    list.push({
      channelId: row.channelId,
      channel: ref,
      updatedAt: row.updatedAt,
    });
    result[row.botId] = list;
  }

  return result;
}
