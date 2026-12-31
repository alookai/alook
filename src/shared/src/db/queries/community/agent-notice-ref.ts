import { aliasedTable, and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityChannel,
  communityChannelMember,
  communityFriendship,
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
import type { MessageSenderRelation } from "../../../community/cli-contract-messages";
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
  isBot?: boolean | null;
  ownerUserId?: string | null;
};

export type ToAgentMessageOptions = {
  prefetchedChannels?: ReadonlyMap<string, PrefetchedScopeChannel>;
  prefetchedScopeRefs?: ReadonlyMap<string, PrefetchedScopeInfo>;
  prefetchedUsers?: ReadonlyMap<string, PrefetchedAgentUser>;
  prefetchedReplyRefs?: ReadonlyMap<string, ReplyRef | null>;
  botOwnerId?: string;
  includeOwnerAuth?: boolean;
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

function formatDmPeerRef(
  members: ReadonlyArray<{ userId?: string; name: string; discriminator: string }> | undefined,
  botUserId?: string,
  rootSeq?: number,
): ChannelRef | null {
  if (!botUserId) return null;
  const peer = members?.find((m) => m.userId !== botUserId);
  return peer && peer.name && peer.discriminator
    ? formatCanonicalRef({
        type: rootSeq !== undefined ? "thread" : "dm",
        peerSegment: formatHandle(peer.name, peer.discriminator),
        rootSeq,
      })
    : null;
}

async function resolveHintedNoticeChannel(
  db: Database,
  ch: UnreadNoticeChannelHint,
  botUserId?: string,
): Promise<ChannelRef | null> {
  const storedType = (ch.type ?? "text") as StoredChannelType;
  if (storedType === "group_dm") return formatCanonicalRef({ type: "group_dm", groupId: ch.id });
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
    if (row?.parentType === "dm") {
      if (!botUserId || row.rootSeq === null) return null;
      return formatDmPeerRef(await queryDmAccessMembers(db, [ch.parentChannelId]), botUserId, row.rootSeq);
    }
    return row ? formatNonDmJoinedNoticeChannel({ ...ch, ...row }) : null;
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
  channelNames?: Map<string, string>,
): Promise<ChannelRef | null> {
  if (scope.channel && scope.channel.id === scope.channelId) {
    const cleanName = scope.channel.name?.trim();
    if (cleanName) channelNames?.set(scope.channel.id, cleanName);
    return resolveHintedNoticeChannel(db, scope.channel, botUserId);
  }
  const resolved = await resolveUnreadNoticeChannelsBatch(
    db,
    [{ channelId: scope.channelId, botUserId }],
    channelNames,
  );
  return resolved.get(unreadNoticeChannelKey(scope.channelId, botUserId)) ?? null;
}

/**
 * Batched 1..N strict ref resolver: resolves all non-DM channels
 * (text/forum/thread/group_dm) in 1 SQL query and all DM peers in
 * at most 1 additional SQL query.
 */
export async function resolveUnreadNoticeChannelsBatch(
  db: Database,
  requests: ReadonlyArray<{ channelId: string; botUserId?: string }>,
  channelNames?: Map<string, string>,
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
  const dmThreadByChannel = new Map<string, { dmId: string; rootSeq: number }>();
  for (const row of rows) {
    const cleanName = row.name?.trim();
    if (cleanName) channelNames?.set(row.id, cleanName);
    if ((row.type ?? "text") === "dm") {
      dmChannelIdSet.add(row.id);
    } else if (row.parentChannelId && row.parentMessageId && row.parentType === "dm" && row.rootSeq !== null) {
      dmThreadByChannel.set(row.id, { dmId: row.parentChannelId, rootSeq: row.rootSeq });
    } else {
      nonDmRefByChannel.set(row.id, formatNonDmJoinedNoticeChannel(row));
    }
  }

  const dmIdsToQuery = [
    ...new Set(
      [...uniqueRequests.values()]
        .filter((req) => req.botUserId && (dmChannelIdSet.has(req.channelId) || dmThreadByChannel.has(req.channelId)))
        .map((req) => dmThreadByChannel.get(req.channelId)?.dmId ?? req.channelId),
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
      dmChannelIdSet.has(req.channelId) || dmThread
        ? formatDmPeerRef(dmMembersByChannel.get(dmThread?.dmId ?? req.channelId), req.botUserId, dmThread?.rootSeq)
        : (nonDmRefByChannel.get(req.channelId) ?? null),
    );
  }

  return result;
}

export function formatAgentSender(
  author: { name: string; discriminator: string } | undefined,
  _embeds?: readonly unknown[],
): string {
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

export function buildScopeInfo(
  ch: PrefetchedScopeChannel,
  ctx: {
    peerSegment?: string;
    parent?: { id: string; name: string | null; type: string | null };
    rootSeq?: number;
    serverHandle?: string;
  },
): PrefetchedScopeInfo | null {
  const storedType = (ch.type ?? "text") as StoredChannelType;
  const emitType: StoredChannelType =
    ch.parentChannelId && ch.parentMessageId && ctx.parent && ctx.rootSeq !== undefined
      ? "thread"
      : storedType;
  const ref = formatCanonicalRef({
    type: emitType,
    serverHandle: ctx.serverHandle,
    name: ch.name ?? undefined,
    parentName: ctx.parent?.name ?? undefined,
    rootSeq: ctx.rootSeq,
    peerSegment: ctx.peerSegment,
    groupId:
      storedType === "group_dm"
        ? ch.id
        : ctx.parent?.type === "group_dm"
          ? ctx.parent.id
          : undefined,
  });
  return ref === null
    ? null
    : {
        ref,
        isThread: emitType === "thread",
        isDm: storedType === "dm",
        isForum: storedType === "forum",
      };
}

/**
 * Batch-resolve accepted friendships for both `botOwnerId` and `botUserId`
 * against `candidateAuthorIds` using the partial unique index
 * `uq_friendship_active(MIN(requester_id, addressee_id), MAX(requester_id, addressee_id))`
 * in 1 single SQLite query (0 table scans, 0 queries when empty).
 */
export async function resolveSenderFriendRelations(
  db: Database,
  botOwnerId: string,
  botUserId: string,
  candidateAuthorIds: readonly string[],
): Promise<{ ownerFriendIds: Set<string>; botFriendIds: Set<string> }> {
  const ownerFriendIds = new Set<string>();
  const botFriendIds = new Set<string>();
  if (!botOwnerId || candidateAuthorIds.length === 0) return { ownerFriendIds, botFriendIds };
  const subjects = botUserId && botUserId !== botOwnerId ? [botOwnerId, botUserId] : [botOwnerId];
  const pairs: Array<[string, string]> = [];
  const seenPairs = new Set<string>();
  for (const s of subjects) {
    for (const a of candidateAuthorIds) {
      if (a === s) continue;
      const lo = s < a ? s : a;
      const hi = s < a ? a : s;
      const key = `${lo}\u0000${hi}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      pairs.push([lo, hi]);
    }
  }
  if (pairs.length === 0) return { ownerFriendIds, botFriendIds };
  const pairsJson = JSON.stringify(pairs);
  const rows = await db
    .select({
      requesterId: communityFriendship.requesterId,
      addresseeId: communityFriendship.addresseeId,
    })
    .from(sql`json_each(${pairsJson}) AS _fp`)
    .innerJoin(
      communityFriendship,
      and(
        sql`MIN(${communityFriendship.requesterId}, ${communityFriendship.addresseeId})`
          .append(sql` = json_extract(_fp.value, '$[0]')`),
        sql`MAX(${communityFriendship.requesterId}, ${communityFriendship.addresseeId})`
          .append(sql` = json_extract(_fp.value, '$[1]')`),
        sql`${communityFriendship.status} IN ('pending', 'accepted')`,
        sql`+${communityFriendship.status} = 'accepted'`,
      ),
    );
  for (const r of rows) {
    if (r.requesterId === botOwnerId) ownerFriendIds.add(r.addresseeId);
    else if (r.addresseeId === botOwnerId) ownerFriendIds.add(r.requesterId);
    if (botUserId && botUserId !== botOwnerId) {
      if (r.requesterId === botUserId) botFriendIds.add(r.addresseeId);
      else if (r.addresseeId === botUserId) botFriendIds.add(r.requesterId);
    }
  }
  return { ownerFriendIds, botFriendIds };
}

export function classifySenderRelation(
  authorId: string,
  botOwnerId: string,
  author: PrefetchedAgentUser | undefined,
  friends: { ownerFriendIds: ReadonlySet<string>; botFriendIds: ReadonlySet<string> },
): MessageSenderRelation {
  if (authorId === botOwnerId) return "owner";
  if (author?.isBot && author.ownerUserId === botOwnerId) return "household_bot";
  if (friends.ownerFriendIds.has(authorId)) return "owner_friend";
  if (friends.botFriendIds.has(authorId)) return "bot_friend";
  return "stranger";
}
