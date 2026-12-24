import { aliasedTable, and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import {
  formatCanonicalRef,
  formatSeq,
  type ChannelRef,
  type ReplyRef,
} from "../../../community/cli-contract";
import { formatWorkAgentIdentity } from "../../../community/work-threads";
import { formatHandle } from "../../../lib/discriminator";
import type { StoredChannelType } from "../../../lib/community-roles";
import { getMessagesByIdsInChannels } from "./message";

export type PrefetchedScopeChannel = {
  id: string;
  name: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
};

export type PrefetchedScopeInfo = {
  ref: string;
  isThread: boolean;
  isDm: boolean;
  isForum: boolean;
};

export type PrefetchedAgentUser = {
  id: string;
  name: string;
  discriminator: string;
};

export type ToAgentMessageOptions = {
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>;
  prefetchedScopeRefs?: ReadonlyMap<string, PrefetchedScopeInfo>;
  prefetchedUsers?: ReadonlyMap<string, PrefetchedAgentUser>;
  prefetchedReplyRefs?: ReadonlyMap<string, ReplyRef | null>;
};

export type UnreadNoticeChannelHint = PrefetchedScopeChannel;

export function unreadNoticeChannelKey(channelId: string, botUserId?: string): string {
  return `${channelId}\u0000${botUserId ?? ""}`;
}

type JoinedNoticeChannelRow = {
  id: string;
  name: string | null;
  type: string | null;
  serverId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
  parentId: string | null;
  parentType: string | null;
  parentName: string | null;
  parentServerId: string | null;
  rootSeq: number | null;
  serverName: string | null;
  serverDiscriminator: string | null;
};

function formatNonDmJoinedNoticeChannel(row: JoinedNoticeChannelRow): ChannelRef | null {
  const storedType = (row.type ?? "text") as StoredChannelType;
  if (storedType === "group_dm") {
    return formatCanonicalRef({ type: "group_dm", groupId: row.id });
  }
  if (storedType === "work_thread") {
    return formatCanonicalRef({ type: "work_thread", workThreadId: row.id });
  }
  if (row.parentChannelId && row.parentMessageId) {
    if (!row.parentId || row.rootSeq === null) return null;
    if (row.parentType === "group_dm") {
      return formatCanonicalRef({ type: "thread", groupId: row.parentId, rootSeq: row.rootSeq });
    }
    if (!row.parentServerId || !row.serverName || !row.serverDiscriminator) return null;
    return formatCanonicalRef({
      type: "thread",
      serverHandle: formatHandle(row.serverName, row.serverDiscriminator),
      parentName: row.parentName ?? undefined,
      rootSeq: row.rootSeq,
    });
  }
  if (!row.serverId || !row.serverName || !row.serverDiscriminator) return null;
  return formatCanonicalRef({
    type: storedType,
    serverHandle: formatHandle(row.serverName, row.serverDiscriminator),
    name: row.name ?? undefined,
  });
}

function queryJoinedNoticeChannels(db: Database, uniqueChannelIds: readonly string[]) {
  const parentCh = aliasedTable(communityChannel, "notice_parent_ch");
  const rootMsg = alias(communityMessage, "notice_root_msg");
  const srv = alias(communityServer, "notice_srv");
  const effectiveServerId = sql<string | null>`CASE
    WHEN ${communityChannel.parentChannelId} IS NOT NULL AND ${communityChannel.parentMessageId} IS NOT NULL
      THEN ${parentCh.serverId}
    ELSE ${communityChannel.serverId}
  END`;
  return db
    .select({
      id: communityChannel.id,
      name: communityChannel.name,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      parentMessageId: communityChannel.parentMessageId,
      parentId: sql<string | null>`${parentCh.id}`.as("notice_parent_id"),
      parentType: sql<string | null>`${parentCh.type}`.as("notice_parent_type"),
      parentName: sql<string | null>`${parentCh.name}`.as("notice_parent_name"),
      parentServerId: sql<string | null>`${parentCh.serverId}`.as("notice_parent_server_id"),
      rootSeq: sql<number | null>`${rootMsg.seq}`.as("notice_root_seq"),
      serverName: sql<string | null>`${srv.name}`.as("notice_srv_name"),
      serverDiscriminator: sql<string | null>`${srv.discriminator}`.as("notice_srv_disc"),
    })
    .from(communityChannel)
    .leftJoin(parentCh, eq(parentCh.id, communityChannel.parentChannelId))
    .leftJoin(rootMsg, eq(rootMsg.id, communityChannel.parentMessageId))
    .leftJoin(srv, eq(srv.id, effectiveServerId))
    .where(
      uniqueChannelIds.length === 1
        ? eq(communityChannel.id, uniqueChannelIds[0]!)
        : inArray(communityChannel.id, jsonTextSet(db, uniqueChannelIds)),
    );
}

function queryDmAccessMembers(db: Database, channelIds: readonly string[]) {
  return db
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
        channelIds.length === 1
          ? eq(communityChannelMember.channelId, channelIds[0]!)
          : inArray(communityChannelMember.channelId, jsonTextSet(db, channelIds)),
        eq(communityChannelMember.relation, "access"),
      ),
    );
}

export async function queryDmPeerHandlesByChannel(
  db: Database,
  channelIds: readonly string[],
  viewerId: string,
): Promise<Map<string, string>> {
  const peerByDm = new Map<string, string>();
  if (channelIds.length === 0) return peerByDm;
  for (const row of await queryDmAccessMembers(db, channelIds)) {
    if (row.userId !== viewerId && !peerByDm.has(row.channelId)) {
      peerByDm.set(row.channelId, formatHandle(row.name, row.discriminator));
    }
  }
  return peerByDm;
}

function formatDmPeerRef(
  members: ReadonlyArray<{ userId?: string; name: string; discriminator: string }> | undefined,
  botUserId?: string,
  rootSeq?: number,
): ChannelRef | null {
  if (!botUserId) return null;
  const peer = members?.find((m) => m.userId !== botUserId);
  if (!peer || !peer.name || !peer.discriminator) return null;
  const peerSegment = formatHandle(peer.name, peer.discriminator);
  return rootSeq !== undefined
    ? formatCanonicalRef({ type: "thread", peerSegment, rootSeq })
    : formatCanonicalRef({ type: "dm", peerSegment });
}

async function resolveHintedNoticeChannel(
  db: Database,
  ch: UnreadNoticeChannelHint,
  botUserId?: string,
): Promise<ChannelRef | null> {
  const storedType = (ch.type ?? "text") as StoredChannelType;
  if (storedType === "group_dm") return formatCanonicalRef({ type: "group_dm", groupId: ch.id });
  if (storedType === "work_thread") return formatCanonicalRef({ type: "work_thread", workThreadId: ch.id });
  if (storedType === "dm") {
    return botUserId ? formatDmPeerRef(await queryDmAccessMembers(db, [ch.id]), botUserId) : null;
  }
  if (ch.parentChannelId && ch.parentMessageId) {
    const rootMsg = alias(communityMessage, "notice_hint_root_msg");
    const srv = alias(communityServer, "notice_hint_srv");
    const [row] = await db
      .select({
        parentId: communityChannel.id,
        parentType: communityChannel.type,
        parentName: communityChannel.name,
        parentServerId: communityChannel.serverId,
        rootSeq: sql<number | null>`${rootMsg.seq}`.as("notice_hint_root_seq"),
        serverName: sql<string | null>`${srv.name}`.as("notice_hint_srv_name"),
        serverDiscriminator: sql<string | null>`${srv.discriminator}`.as("notice_hint_srv_disc"),
      })
      .from(communityChannel)
      .leftJoin(rootMsg, eq(rootMsg.id, ch.parentMessageId))
      .leftJoin(srv, eq(srv.id, communityChannel.serverId))
      .where(eq(communityChannel.id, ch.parentChannelId))
      .limit(1);
    if (!row) return null;
    if (row.parentType === "dm") {
      if (!botUserId || row.rootSeq === null) return null;
      return formatDmPeerRef(await queryDmAccessMembers(db, [ch.parentChannelId]), botUserId, row.rootSeq);
    }
    return formatNonDmJoinedNoticeChannel({ ...ch, ...row });
  }
  if (!ch.serverId) return null;
  const [srv] = await db
    .select({ name: communityServer.name, discriminator: communityServer.discriminator })
    .from(communityServer)
    .where(eq(communityServer.id, ch.serverId))
    .limit(1);
  return srv
    ? formatCanonicalRef({
        type: storedType,
        serverHandle: formatHandle(srv.name, srv.discriminator),
        name: ch.name ?? undefined,
      })
    : null;
}

/**
 * Strict single-scope ref resolver for `UnreadNotice.channel`
 * (`buildUnreadWakeCommand`). A wake command's notice channel must NEVER be a
 * placeholder — missing channel/DM/parent/root rows resolve to `null` so the
 * caller treats it as `notice_channel_unresolvable`.
 */
export async function resolveUnreadNoticeChannel(
  db: Database,
  scope: { channelId: string; channel?: UnreadNoticeChannelHint },
  botUserId?: string,
): Promise<ChannelRef | null> {
  if (scope.channel && scope.channel.id === scope.channelId) {
    return resolveHintedNoticeChannel(db, scope.channel, botUserId);
  }
  const resolved = await resolveUnreadNoticeChannelsBatch(db, [{ channelId: scope.channelId, botUserId }]);
  return resolved.get(unreadNoticeChannelKey(scope.channelId, botUserId)) ?? null;
}

/**
 * Batched 1..N strict ref resolver: resolves all non-DM channels
 * (text/forum/thread/group_dm/work_thread) in 1 SQL query and all DM peers in
 * at most 1 additional SQL query.
 */
export async function resolveUnreadNoticeChannelsBatch(
  db: Database,
  requests: ReadonlyArray<{ channelId: string; botUserId?: string }>,
): Promise<Map<string, ChannelRef | null>> {
  const result = new Map<string, ChannelRef | null>();
  if (requests.length === 0) return result;

  const uniqueRequests = new Map<string, { channelId: string; botUserId?: string }>();
  for (const req of requests) {
    uniqueRequests.set(unreadNoticeChannelKey(req.channelId, req.botUserId), req);
  }

  const uniqueChannelIds = [...new Set([...uniqueRequests.values()].map((r) => r.channelId))];
  const rows = await queryJoinedNoticeChannels(db, uniqueChannelIds);

  const nonDmRefByChannel = new Map<string, ChannelRef | null>();
  const dmChannelIdSet = new Set<string>();
  const dmThreadByChannel = new Map<string, { parentId: string; rootSeq: number }>();
  for (const row of rows) {
    if ((row.type ?? "text") === "dm") {
      dmChannelIdSet.add(row.id);
    } else if (row.parentChannelId && row.parentMessageId && row.parentType === "dm") {
      if (row.parentId && row.rootSeq !== null) {
        dmThreadByChannel.set(row.id, { parentId: row.parentId, rootSeq: row.rootSeq });
      } else {
        nonDmRefByChannel.set(row.id, null);
      }
    } else {
      nonDmRefByChannel.set(row.id, formatNonDmJoinedNoticeChannel(row));
    }
  }

  const dmIdsToQuery = [
    ...new Set(
      [...uniqueRequests.values()].flatMap((req) => {
        if (!req.botUserId) return [];
        if (dmChannelIdSet.has(req.channelId)) return [req.channelId];
        const dmThread = dmThreadByChannel.get(req.channelId);
        return dmThread ? [dmThread.parentId] : [];
      }),
    ),
  ];
  const dmMembersByChannel = new Map<string, Array<{ userId: string; name: string; discriminator: string }>>();
  if (dmIdsToQuery.length > 0) {
    for (const row of await queryDmAccessMembers(db, dmIdsToQuery)) {
      const list = dmMembersByChannel.get(row.channelId);
      if (list) list.push(row);
      else dmMembersByChannel.set(row.channelId, [row]);
    }
  }

  for (const [key, req] of uniqueRequests) {
    const dmThread = dmThreadByChannel.get(req.channelId);
    result.set(
      key,
      dmChannelIdSet.has(req.channelId)
        ? formatDmPeerRef(dmMembersByChannel.get(req.channelId), req.botUserId)
        : dmThread
          ? formatDmPeerRef(dmMembersByChannel.get(dmThread.parentId), req.botUserId, dmThread.rootSeq)
          : (nonDmRefByChannel.get(req.channelId) ?? null),
    );
  }

  return result;
}

export function formatAgentSender(
  author: { name: string; discriminator: string } | undefined,
  embeds?: readonly unknown[],
): string {
  if (embeds) {
    for (const entry of embeds) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (record.kind === "work_turn") {
        return formatWorkAgentIdentity(typeof record.runtime === "string" ? record.runtime : null);
      }
    }
  }
  return author ? `@${formatHandle(author.name, author.discriminator)}` : "Deleted user";
}

export async function resolveAgentReplyRefs(
  db: Database,
  rows: ReadonlyArray<{ channelId: string; replyToId: string | null }>,
): Promise<Map<string, ReplyRef>> {
  const replyIds = new Set<string>();
  const channelIds = new Set<string>();
  for (const r of rows) {
    if (!r.replyToId) continue;
    replyIds.add(r.replyToId);
    channelIds.add(r.channelId);
  }
  if (replyIds.size === 0) return new Map();

  const targets = await getMessagesByIdsInChannels(db, [...replyIds], [...channelIds]);
  const out = new Map<string, ReplyRef>();
  for (const t of targets) {
    if (t.seq <= 0 || Boolean(t.deletedAt)) continue;
    out.set(`${t.channelId}\u0000${t.id}`, {
      seq: formatSeq(t.seq),
      sender: `@${formatHandle(t.authorName, t.discriminator)}`,
    });
  }
  return out;
}
