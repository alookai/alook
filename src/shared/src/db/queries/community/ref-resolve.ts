import { aliasedTable, and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { formatCanonicalRef, type ChannelRef } from "../../../community/cli-contract";
import { formatHandle, parseNameAndTag } from "../../../lib/discriminator";
import {
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../community-schema";
import type { Database } from "../../index";
import { user } from "../../schema";

export type ResolvedServerRefTarget =
  | { kind: "server_not_found" }
  | { kind: "channel_not_found" }
  | { kind: "invalid_thread_parent" }
  | { kind: "root_message_not_found" }
  | { kind: "thread_not_found"; parentChannelId: string; rootMessageId: string; canonicalRef?: ChannelRef }
  | { kind: "channel"; channelId: string; canonicalRef?: ChannelRef };

export type ResolvedGroupRefTarget =
  | { kind: "group_not_found" }
  | { kind: "root_message_not_found" }
  | { kind: "thread_not_found"; parentChannelId: string; rootMessageId: string; canonicalRef?: ChannelRef }
  | { kind: "channel"; channelId: string; creatorId?: string | null; canonicalRef?: ChannelRef };

/**
 * Resolve `/server#disc/channel` or `/server#disc/channel/#seq` in a single
 * indexed SQL query, preserving exact `resolveTargetForMember` semantics:
 * - server membership + case-insensitive `name#discriminator` lookup
 * - top-level channel lookup (`parent_channel_id IS NULL`)
 * - `channelNotPermissionNoneSql` visibility parity via unique-relation
 *   `(channel_id, user_id, relation)` `LEFT JOIN`s (zero row multiplication,
 *   zero correlated `EXISTS`)
 * - optional root message (`(channel_id, seq)`) + child thread lookup
 */
export async function resolveServerRefTargetForMember(
  db: Database,
  userId: string,
  input: {
    serverRef: string;
    channelName: string;
    threadRootSeq?: number;
  },
): Promise<ResolvedServerRefTarget> {
  const handle = parseNameAndTag(input.serverRef);
  if (!handle) return { kind: "server_not_found" };

  const selfUser = alias(user, "ref_self_user");
  const botOwnerMember = alias(communityServerMember, "ref_bot_owner");
  const permNone = alias(communityChannelMember, "ref_perm_none");
  const permPoster = alias(communityChannelMember, "ref_perm_poster");
  const permRead = alias(communityChannelMember, "ref_perm_read");

  const lookupThreadSeq =
    input.threadRootSeq !== undefined && input.threadRootSeq > 0
      ? input.threadRootSeq
      : null;

  let row:
    | {
        serverId: string;
        serverName: string;
        serverDiscriminator: string;
        memberRole: string | null;
        userFoundId: string | null;
        userIsBot: boolean | null;
        ownerHideMyBots: boolean | null;
        channelId: string | null;
        channelName: string | null;
        channelParentId: string | null;
        botDefaultPermission: string | null;
        permNoneId: string | null;
        permPosterId: string | null;
        permReadId: string | null;
        rootMessageId: string | null;
        threadChannelId: string | null;
      }
    | undefined;

  if (lookupThreadSeq !== null) {
    const rootMsg = alias(communityMessage, "ref_root_msg");
    const threadCh = aliasedTable(communityChannel, "ref_thread_ch");
    [row] = await db
      .select({
        serverId: communityServer.id,
        serverName: communityServer.name,
        serverDiscriminator: communityServer.discriminator,
        memberRole: communityServerMember.role,
        userFoundId: selfUser.id,
        userIsBot: selfUser.isBot,
        ownerHideMyBots: botOwnerMember.hideMyBots,
        channelId: communityChannel.id,
        channelName: communityChannel.name,
        channelParentId: communityChannel.parentChannelId,
        botDefaultPermission: communityChannel.botDefaultPermission,
        permNoneId: permNone.id,
        permPosterId: permPoster.id,
        permReadId: permRead.id,
        rootMessageId: rootMsg.id,
        threadChannelId: threadCh.id,
      })
      .from(communityServer)
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityServer.id),
          eq(communityServerMember.userId, userId),
        ),
      )
      .leftJoin(selfUser, eq(selfUser.id, userId))
      .leftJoin(
        botOwnerMember,
        and(
          eq(botOwnerMember.serverId, communityServer.id),
          eq(botOwnerMember.userId, selfUser.ownerUserId),
        ),
      )
      .leftJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, communityServer.id),
          eq(communityChannel.name, input.channelName),
          isNull(communityChannel.parentChannelId),
        ),
      )
      .leftJoin(
        permNone,
        and(
          eq(permNone.channelId, communityChannel.id),
          eq(permNone.userId, userId),
          eq(permNone.relation, "perm_none"),
        ),
      )
      .leftJoin(
        permPoster,
        and(
          eq(permPoster.channelId, communityChannel.id),
          eq(permPoster.userId, userId),
          eq(permPoster.relation, "poster"),
        ),
      )
      .leftJoin(
        permRead,
        and(
          eq(permRead.channelId, communityChannel.id),
          eq(permRead.userId, userId),
          eq(permRead.relation, "perm_read"),
        ),
      )
      .leftJoin(
        rootMsg,
        and(
          eq(rootMsg.channelId, communityChannel.id),
          eq(rootMsg.seq, lookupThreadSeq),
        ),
      )
      .leftJoin(
        threadCh,
        and(
          eq(threadCh.parentChannelId, communityChannel.id),
          eq(threadCh.parentMessageId, rootMsg.id),
        ),
      )
      .where(
        and(
          sql`${communityServer.name} COLLATE NOCASE = ${handle.name}`,
          eq(communityServer.discriminator, handle.discriminator),
        ),
      )
      .limit(1);
  } else {
    const [baseRow] = await db
      .select({
        serverId: communityServer.id,
        serverName: communityServer.name,
        serverDiscriminator: communityServer.discriminator,
        memberRole: communityServerMember.role,
        userFoundId: selfUser.id,
        userIsBot: selfUser.isBot,
        ownerHideMyBots: botOwnerMember.hideMyBots,
        channelId: communityChannel.id,
        channelName: communityChannel.name,
        channelParentId: communityChannel.parentChannelId,
        botDefaultPermission: communityChannel.botDefaultPermission,
        permNoneId: permNone.id,
        permPosterId: permPoster.id,
        permReadId: permRead.id,
      })
      .from(communityServer)
      .innerJoin(
        communityServerMember,
        and(
          eq(communityServerMember.serverId, communityServer.id),
          eq(communityServerMember.userId, userId),
        ),
      )
      .leftJoin(selfUser, eq(selfUser.id, userId))
      .leftJoin(
        botOwnerMember,
        and(
          eq(botOwnerMember.serverId, communityServer.id),
          eq(botOwnerMember.userId, selfUser.ownerUserId),
        ),
      )
      .leftJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, communityServer.id),
          eq(communityChannel.name, input.channelName),
          isNull(communityChannel.parentChannelId),
        ),
      )
      .leftJoin(
        permNone,
        and(
          eq(permNone.channelId, communityChannel.id),
          eq(permNone.userId, userId),
          eq(permNone.relation, "perm_none"),
        ),
      )
      .leftJoin(
        permPoster,
        and(
          eq(permPoster.channelId, communityChannel.id),
          eq(permPoster.userId, userId),
          eq(permPoster.relation, "poster"),
        ),
      )
      .leftJoin(
        permRead,
        and(
          eq(permRead.channelId, communityChannel.id),
          eq(permRead.userId, userId),
          eq(permRead.relation, "perm_read"),
        ),
      )
      .where(
        and(
          sql`${communityServer.name} COLLATE NOCASE = ${handle.name}`,
          eq(communityServer.discriminator, handle.discriminator),
        ),
      )
      .limit(1);
    row = baseRow
      ? { ...baseRow, rootMessageId: null, threadChannelId: null }
      : undefined;
  }

  if (!row) return { kind: "server_not_found" };
  if (!row.channelId || !row.userFoundId) return { kind: "channel_not_found" };

  const isBot = Boolean(row.userIsBot);
  const isHiddenBot = isBot && row.ownerHideMyBots !== false;
  const isHumanServerAdmin =
    !isBot && (row.memberRole === "owner" || row.memberRole === "admin");
  const permissionAllowed =
    isHumanServerAdmin
    || (row.permNoneId === null
      && (row.botDefaultPermission !== "none"
        || !isBot
        || isHiddenBot
        || row.permPosterId !== null
        || row.permReadId !== null));
  if (!permissionAllowed) return { kind: "channel_not_found" };

  const serverHandle = formatHandle(row.serverName, row.serverDiscriminator);
  const resolvedChannelName = row.channelName ?? input.channelName;
  if (input.threadRootSeq === undefined) {
    const canonicalRef = formatCanonicalRef({ type: "text", serverHandle, name: resolvedChannelName }) ?? undefined;
    return { kind: "channel", channelId: row.channelId, ...(canonicalRef ? { canonicalRef } : {}) };
  }
  if (row.channelParentId) return { kind: "invalid_thread_parent" };
  if (input.threadRootSeq === 0 || !row.rootMessageId) return { kind: "root_message_not_found" };
  const threadRef = formatCanonicalRef({ type: "thread", serverHandle, parentName: resolvedChannelName, rootSeq: input.threadRootSeq }) ?? undefined;
  if (row.threadChannelId) return { kind: "channel", channelId: row.threadChannelId, ...(threadRef ? { canonicalRef: threadRef } : {}) };
  return { kind: "thread_not_found", parentChannelId: row.channelId, rootMessageId: row.rootMessageId, ...(threadRef ? { canonicalRef: threadRef } : {}) };
}

/**
 * Resolve `/.group/<id>`, `/.group/<id>/#seq`, or `/.work/<id>` in a single indexed SQL query.
 */
export async function resolveGroupRefTargetForMember(
  db: Database,
  userId: string,
  input: {
    groupId: string;
    threadRootSeq?: number;
    channelType?: "group_dm" | "work_thread";
  },
): Promise<ResolvedGroupRefTarget> {
  const channelType = input.channelType ?? "group_dm";
  const accessMember = alias(communityChannelMember, "ref_group_access");
  const lookupThreadSeq =
    input.threadRootSeq !== undefined && input.threadRootSeq > 0
      ? input.threadRootSeq
      : null;

  let row:
    | {
        channelId: string;
        creatorId: string | null;
        rootMessageId: string | null;
        threadChannelId: string | null;
      }
    | undefined;

  if (lookupThreadSeq !== null) {
    const rootMsg = alias(communityMessage, "ref_group_root_msg");
    const threadCh = aliasedTable(communityChannel, "ref_group_thread_ch");
    [row] = await db
      .select({
        channelId: communityChannel.id,
        creatorId: communityChannel.creatorId,
        rootMessageId: rootMsg.id,
        threadChannelId: threadCh.id,
      })
      .from(communityChannel)
      .innerJoin(
        accessMember,
        and(
          eq(accessMember.channelId, communityChannel.id),
          eq(accessMember.userId, userId),
          eq(accessMember.relation, "access"),
        ),
      )
      .leftJoin(
        rootMsg,
        and(
          eq(rootMsg.channelId, communityChannel.id),
          eq(rootMsg.seq, lookupThreadSeq),
        ),
      )
      .leftJoin(
        threadCh,
        and(
          eq(threadCh.parentChannelId, communityChannel.id),
          eq(threadCh.parentMessageId, rootMsg.id),
        ),
      )
      .where(
        and(
          eq(communityChannel.id, input.groupId),
          eq(communityChannel.type, channelType),
        ),
      )
      .limit(1);
  } else {
    const [baseRow] = await db
      .select({ channelId: communityChannel.id, creatorId: communityChannel.creatorId })
      .from(communityChannel)
      .leftJoin(
        accessMember,
        and(
          eq(accessMember.channelId, communityChannel.id),
          eq(accessMember.userId, userId),
          eq(accessMember.relation, "access"),
        ),
      )
      .where(
        and(
          eq(communityChannel.id, input.groupId),
          eq(communityChannel.type, channelType),
          channelType === "work_thread"
            ? or(eq(communityChannel.creatorId, userId), isNotNull(accessMember.channelId))
            : isNotNull(accessMember.channelId),
        ),
      )
      .limit(1);
    row = baseRow
      ? { ...baseRow, rootMessageId: null, threadChannelId: null }
      : undefined;
  }

  if (!row) return { kind: "group_not_found" };
  if (input.threadRootSeq === undefined) {
    const canonicalRef = channelType === "work_thread"
      ? (formatCanonicalRef({ type: "work_thread", workThreadId: row.channelId }) ?? undefined)
      : (formatCanonicalRef({ type: "group_dm", groupId: row.channelId }) ?? undefined);
    return channelType === "work_thread"
      ? { kind: "channel", channelId: row.channelId, creatorId: row.creatorId, ...(canonicalRef ? { canonicalRef } : {}) }
      : { kind: "channel", channelId: row.channelId, ...(canonicalRef ? { canonicalRef } : {}) };
  }
  if (input.threadRootSeq === 0 || !row.rootMessageId) return { kind: "root_message_not_found" };
  const threadRef = formatCanonicalRef({ type: "thread", groupId: input.groupId, rootSeq: input.threadRootSeq }) ?? undefined;
  if (row.threadChannelId) return { kind: "channel", channelId: row.threadChannelId, ...(threadRef ? { canonicalRef: threadRef } : {}) };
  return { kind: "thread_not_found", parentChannelId: row.channelId, rootMessageId: row.rootMessageId, ...(threadRef ? { canonicalRef: threadRef } : {}) };
}
