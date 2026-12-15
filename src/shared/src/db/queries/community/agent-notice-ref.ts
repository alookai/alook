import { and, eq, ne } from "drizzle-orm";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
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

async function getServerHandle(db: Database, serverId: string): Promise<string | null> {
  const rows = await db
    .select({ name: communityServer.name, discriminator: communityServer.discriminator })
    .from(communityServer)
    .where(eq(communityServer.id, serverId))
    .limit(1);
  return rows[0] ? formatHandle(rows[0].name, rows[0].discriminator) : null;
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
  const ch = scope.channel && scope.channel.id === scope.channelId
    ? scope.channel
    : (await db
        .select({
          id: communityChannel.id,
          name: communityChannel.name,
          type: communityChannel.type,
          serverId: communityChannel.serverId,
          parentChannelId: communityChannel.parentChannelId,
          parentMessageId: communityChannel.parentMessageId,
        })
        .from(communityChannel)
        .where(eq(communityChannel.id, scope.channelId))
        .limit(1))[0];
  if (!ch) return null;

  const storedType = (ch.type ?? "text") as StoredChannelType;

  if (storedType === "dm") {
    if (!botUserId) return null;
    const peerRows = await db
      .select({ name: user.name, discriminator: user.discriminator })
      .from(communityChannelMember)
      .innerJoin(user, eq(user.id, communityChannelMember.userId))
      .where(
        and(
          eq(communityChannelMember.channelId, ch.id),
          eq(communityChannelMember.relation, "access"),
          ne(communityChannelMember.userId, botUserId),
        ),
      )
      .limit(1);
    const peer = peerRows[0];
    if (!peer) return null;
    return formatCanonicalRef({ type: "dm", peerSegment: formatHandle(peer.name, peer.discriminator) });
  }

  if (storedType === "group_dm") {
    return formatCanonicalRef({ type: "group_dm", groupId: ch.id });
  }

  if (storedType === "work_thread") {
    return formatCanonicalRef({ type: "work_thread", workThreadId: ch.id });
  }

  if (ch.parentChannelId && ch.parentMessageId) {
    const [parentRows, rootRows, prefetchedServerHandle] = await Promise.all([
      db
        .select({ id: communityChannel.id, type: communityChannel.type, name: communityChannel.name, serverId: communityChannel.serverId })
        .from(communityChannel)
        .where(eq(communityChannel.id, ch.parentChannelId))
        .limit(1),
      db
        .select({ seq: communityMessage.seq })
        .from(communityMessage)
        .where(eq(communityMessage.id, ch.parentMessageId))
        .limit(1),
      ch.serverId ? getServerHandle(db, ch.serverId) : Promise.resolve(null),
    ]);
    const parent = parentRows[0];
    const root = rootRows[0];
    if (!parent || !root) return null;
    if (parent.type === "group_dm") {
      return formatCanonicalRef({ type: "thread", groupId: parent.id, rootSeq: root.seq });
    }
    if (!parent.serverId) return null;
    const serverHandle = parent.serverId === ch.serverId
      ? prefetchedServerHandle
      : await getServerHandle(db, parent.serverId);
    if (!serverHandle) return null;
    return formatCanonicalRef({ type: "thread", serverHandle, parentName: parent.name, rootSeq: root.seq });
  }

  if (!ch.serverId) return null;
  const serverHandle = await getServerHandle(db, ch.serverId);
  if (!serverHandle) return null;
  return formatCanonicalRef({ type: storedType, serverHandle, name: ch.name ?? undefined });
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
