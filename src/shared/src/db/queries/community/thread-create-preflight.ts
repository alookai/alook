import { aliasedTable, and, eq, isNotNull, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { communityCategory, communityChannel, communityChannelMember, communityFriendship, communityMessage, communityServerMember } from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import type { ChannelPermissionOverrideRelation } from "../../../lib/community-capabilities";
import { CHANNEL_COLUMNS, type CommunityChannelRow, type MessageSurfaceAccessContext } from "./channel";

export interface ThreadCreatePreflightResult {
  message: { id: string; channelId: string | null; authorId: string; content: string; deletedAt: string | null } | null;
  surfaceContext: MessageSurfaceAccessContext | null;
  authorSurfaceContext: MessageSurfaceAccessContext | null;
  actorIsActiveOwnerBot: boolean;
  existingThread: CommunityChannelRow | null;
}

const isTrue = (v: number | boolean | null | undefined): boolean => v === true || v === 1;
const isFalse = (v: number | boolean | null | undefined): boolean => v === false || v === 0;

function makeSubjectAliases(prefix: string) {
  return {
    serverMember: alias(communityServerMember, `${prefix}_server_member`),
    access: alias(communityChannelMember, `${prefix}_access`),
    permNone: alias(communityChannelMember, `${prefix}_perm_none`),
    permRead: alias(communityChannelMember, `${prefix}_perm_read`),
    poster: alias(communityChannelMember, `${prefix}_poster`),
    user: alias(user, `${prefix}_user`),
    botOwnerMember: alias(communityServerMember, `${prefix}_bot_owner_member`),
    botOwnerAccess: alias(communityChannelMember, `${prefix}_bot_owner_access`),
  };
}

function selectSubjectFields(a: ReturnType<typeof makeSubjectAliases>, p: string) {
  return {
    serverMemberId: sql<string | null>`${a.serverMember.id}`.as(`${p}_sm_id`),
    serverMemberRole: sql<string | null>`${a.serverMember.role}`.as(`${p}_sm_role`),
    accessId: sql<string | null>`${a.access.id}`.as(`${p}_access_id`),
    permNoneId: sql<string | null>`${a.permNone.id}`.as(`${p}_perm_none_id`),
    permReadId: sql<string | null>`${a.permRead.id}`.as(`${p}_perm_read_id`),
    posterId: sql<string | null>`${a.poster.id}`.as(`${p}_poster_id`),
    isBot: sql<number | boolean | null>`${a.user.isBot}`.as(`${p}_is_bot`),
    ownerUserId: sql<string | null>`${a.user.ownerUserId}`.as(`${p}_owner_uid`),
    botOwnerHideMyBots: sql<number | boolean | null>`${a.botOwnerMember.hideMyBots}`.as(`${p}_bo_hide`),
    botOwnerAllowInPrivate: sql<number | boolean | null>`${a.botOwnerMember.allowBotInPrivateWithoutOwner}`.as(`${p}_bo_priv`),
    botOwnerAccessId: sql<string | null>`${a.botOwnerAccess.id}`.as(`${p}_bo_access_id`),
  };
}

type SubjectAccessFields = {
  [K in keyof ReturnType<typeof selectSubjectFields>]: ReturnType<typeof selectSubjectFields>[K] extends SQL.Aliased<infer T> ? T : never;
};

function projectPreflightSurfaceContext(
  channel: CommunityChannelRow,
  s: SubjectAccessFields,
  meta: {
    anchorCategoryPrivate: boolean;
    parentId?: string | null; parentServerId?: string | null; parentCreatorId?: string | null;
    parentPostingPolicy?: string | null; parentBotDefaultPermission?: string | null;
    dmOtherUserId?: string | null; dmBlocked?: boolean;
  },
): MessageSurfaceAccessContext {
  const permissionOverride: ChannelPermissionOverrideRelation | null =
    s.permNoneId !== null ? "perm_none" : s.permReadId !== null ? "perm_read" : s.posterId !== null ? "poster" : null;
  const selfIsBot = isTrue(s.isBot);
  const parentExists = (meta.parentId ?? null) !== null;
  const anchorCreatorId = parentExists ? (meta.parentCreatorId ?? null) : channel.creatorId;
  const unattended =
    selfIsBot && Boolean(channel.serverId) && meta.anchorCategoryPrivate && Boolean(s.ownerUserId)
    && !isTrue(s.botOwnerAllowInPrivate) && anchorCreatorId !== s.ownerUserId && s.botOwnerAccessId === null;
  return {
    channel, parentChannel: null,
    serverMemberId: s.serverMemberId, serverMemberRole: s.serverMemberRole,
    parentExists, parentServerId: meta.parentServerId ?? null, parentCreatorId: meta.parentCreatorId ?? null,
    parentPostingPolicy: meta.parentPostingPolicy ?? null, parentBotDefaultPermission: meta.parentBotDefaultPermission ?? null,
    anchorCategoryPrivate: meta.anchorCategoryPrivate,
    hasAnchorAccess: s.accessId !== null && !unattended,
    isAllowedPoster: permissionOverride === "poster", permissionOverride,
    isBot: selfIsBot && (!channel.serverId || isFalse(s.botOwnerHideMyBots)),
    dmOtherUserId: meta.dmOtherUserId ?? null, dmBlocked: meta.dmBlocked ?? false, dmAreFriends: false,
  };
}

/**
 * Single D1 batch RPC replacing the 5 sequential pre-write reads in `createThreadForUser`:
 * 1) root message + channel + actor surface context, 2) existing thread on partial unique index,
 * 3) root message author surface context when `authorId !== actorUserId` (evaluated via permissions SSOT).
 */
export async function batchReadThreadCreatePreflight(
  db: Database,
  messageId: string,
  actorUserId: string,
): Promise<ThreadCreatePreflightResult> {
  const msgAuthor = alias(user, "tc_msg_author");
  const parentChannel = aliasedTable(communityChannel, "tc_parent");
  const anchorCategory = alias(communityCategory, "tc_anchor_category");
  const actor = makeSubjectAliases("tc_self");
  const author = makeSubjectAliases("tc_author");
  const selfBotBinding = alias(communityBotBinding, "tc_self_bot_binding");
  const dmPeer = alias(communityChannelMember, "tc_dm_peer");
  const blockFwd = alias(communityFriendship, "tc_block_fwd");
  const blockRev = alias(communityFriendship, "tc_block_rev");
  const anchorCatExpr = sql`CASE WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN ${parentChannel.categoryId} ELSE ${communityChannel.categoryId} END`;
  const anchorChExpr: SQLWrapper = sql`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;

  const messageAndAccessStmt = db
    .select({
      channel: CHANNEL_COLUMNS,
      msgId: sql<string>`${communityMessage.id}`.as("preflight_msg_id"),
      msgChannelId: sql<string | null>`${communityMessage.channelId}`.as("preflight_msg_channel_id"),
      msgAuthorId: sql<string>`${communityMessage.authorId}`.as("preflight_msg_author_id"),
      msgContent: sql<string>`${communityMessage.content}`.as("preflight_msg_content"),
      msgDeletedAt: sql<string | null>`${communityMessage.deletedAt}`.as("preflight_msg_deleted_at"),
      parentId: sql<string | null>`${parentChannel.id}`.as("preflight_parent_id"),
      parentServerId: sql<string | null>`${parentChannel.serverId}`.as("preflight_parent_server_id"),
      parentCreatorId: sql<string | null>`${parentChannel.creatorId}`.as("preflight_parent_creator_id"),
      parentPostingPolicy: sql<string | null>`${parentChannel.postingPolicy}`.as("preflight_parent_posting_policy"),
      parentBotDefaultPermission: sql<string | null>`${parentChannel.botDefaultPermission}`.as("preflight_parent_bot_default"),
      anchorCategoryPrivate: sql<number | null>`${anchorCategory.private}`.as("preflight_anchor_cat_priv"),
      ...selectSubjectFields(actor, "preflight_self"),
      selfDeletedAt: sql<string | null>`${actor.user.deletedAt}`.as("preflight_self_deleted_at"),
      selfBotBindingActive: sql<number | boolean | null>`${selfBotBinding.isActive}`.as("preflight_self_bot_active"),
      dmOtherUserId: sql<string | null>`${dmPeer.userId}`.as("preflight_dm_other_uid"),
      blockFwdId: sql<string | null>`${blockFwd.id}`.as("preflight_block_fwd_id"),
      blockRevId: sql<string | null>`${blockRev.id}`.as("preflight_block_rev_id"),
    })
    .from(communityMessage)
    .innerJoin(msgAuthor, eq(msgAuthor.id, communityMessage.authorId))
    .leftJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(parentChannel, eq(parentChannel.id, communityChannel.parentChannelId))
    .leftJoin(anchorCategory, eq(anchorCategory.id, anchorCatExpr))
    .leftJoin(actor.serverMember, and(eq(actor.serverMember.serverId, communityChannel.serverId), eq(actor.serverMember.userId, actorUserId)))
    .leftJoin(actor.access, and(eq(actor.access.channelId, anchorChExpr), eq(actor.access.userId, actorUserId), eq(actor.access.relation, "access")))
    .leftJoin(actor.permNone, and(eq(actor.permNone.channelId, anchorChExpr), eq(actor.permNone.userId, actorUserId), eq(actor.permNone.relation, "perm_none")))
    .leftJoin(actor.permRead, and(eq(actor.permRead.channelId, anchorChExpr), eq(actor.permRead.userId, actorUserId), eq(actor.permRead.relation, "perm_read")))
    .leftJoin(actor.poster, and(eq(actor.poster.channelId, anchorChExpr), eq(actor.poster.userId, actorUserId), eq(actor.poster.relation, "poster")))
    .leftJoin(actor.user, eq(actor.user.id, actorUserId))
    .leftJoin(selfBotBinding, and(eq(selfBotBinding.userId, actor.user.id), eq(selfBotBinding.isActive, true)))
    .leftJoin(actor.botOwnerMember, and(eq(actor.botOwnerMember.serverId, communityChannel.serverId), eq(actor.botOwnerMember.userId, actor.user.ownerUserId)))
    .leftJoin(actor.botOwnerAccess, and(eq(actor.botOwnerAccess.channelId, anchorChExpr), eq(actor.botOwnerAccess.userId, actor.user.ownerUserId), eq(actor.botOwnerAccess.relation, "access")))
    .leftJoin(dmPeer, and(eq(communityChannel.type, "dm"), eq(dmPeer.channelId, communityChannel.id), eq(dmPeer.relation, "access"), ne(dmPeer.userId, actorUserId)))
    .leftJoin(blockFwd, and(eq(communityChannel.type, "dm"), sql`+${blockFwd.requesterId} = ${actorUserId}`, eq(blockFwd.status, "blocked"), eq(blockFwd.addresseeId, dmPeer.userId)))
    .leftJoin(blockRev, and(eq(communityChannel.type, "dm"), eq(blockRev.requesterId, dmPeer.userId), eq(blockRev.status, "blocked"), eq(blockRev.addresseeId, actorUserId)))
    .where(eq(communityMessage.id, messageId))
    .limit(1);

  const existingThreadStmt = db
    .select(CHANNEL_COLUMNS)
    .from(communityMessage)
    .innerJoin(communityChannel, and(
      eq(communityChannel.parentChannelId, communityMessage.channelId), eq(communityChannel.parentMessageId, communityMessage.id),
      isNotNull(communityChannel.parentChannelId), isNotNull(communityChannel.parentMessageId),
    ))
    .where(eq(communityMessage.id, messageId))
    .limit(1);

  const authorMemberStmt = db
    .select(selectSubjectFields(author, "preflight_author"))
    .from(communityMessage)
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .innerJoin(author.user, eq(author.user.id, communityMessage.authorId))
    .leftJoin(author.serverMember, and(eq(author.serverMember.serverId, communityChannel.serverId), eq(author.serverMember.userId, communityMessage.authorId)))
    .leftJoin(author.access, and(eq(author.access.channelId, communityChannel.id), eq(author.access.userId, communityMessage.authorId), eq(author.access.relation, "access")))
    .leftJoin(author.permNone, and(eq(author.permNone.channelId, communityChannel.id), eq(author.permNone.userId, communityMessage.authorId), eq(author.permNone.relation, "perm_none")))
    .leftJoin(author.permRead, and(eq(author.permRead.channelId, communityChannel.id), eq(author.permRead.userId, communityMessage.authorId), eq(author.permRead.relation, "perm_read")))
    .leftJoin(author.poster, and(eq(author.poster.channelId, communityChannel.id), eq(author.poster.userId, communityMessage.authorId), eq(author.poster.relation, "poster")))
    .leftJoin(author.botOwnerMember, and(eq(author.botOwnerMember.serverId, communityChannel.serverId), eq(author.botOwnerMember.userId, author.user.ownerUserId)))
    .leftJoin(author.botOwnerAccess, and(eq(author.botOwnerAccess.channelId, communityChannel.id), eq(author.botOwnerAccess.userId, author.user.ownerUserId), eq(author.botOwnerAccess.relation, "access")))
    .where(and(eq(communityMessage.id, messageId), isNull(communityMessage.deletedAt), ne(communityMessage.authorId, actorUserId), isNull(communityChannel.parentChannelId)))
    .limit(1);

  const [accessRows, existingThreadRows, authorMemberRows] = await runBatch(db, [messageAndAccessStmt, existingThreadStmt, authorMemberStmt]);
  const row = accessRows[0];
  if (!row) return { message: null, surfaceContext: null, authorSurfaceContext: null, actorIsActiveOwnerBot: false, existingThread: null };
  const anchorCategoryPrivate = Boolean(row.anchorCategoryPrivate);
  const surfaceContext = row.channel ? projectPreflightSurfaceContext(row.channel, row, {
    anchorCategoryPrivate, parentId: row.parentId, parentServerId: row.parentServerId,
    parentCreatorId: row.parentCreatorId, parentPostingPolicy: row.parentPostingPolicy,
    parentBotDefaultPermission: row.parentBotDefaultPermission,
    dmOtherUserId: row.dmOtherUserId, dmBlocked: row.blockFwdId !== null || row.blockRevId !== null,
  }) : null;
  const authorRow = authorMemberRows[0];
  return {
    message: { id: row.msgId, channelId: row.msgChannelId, authorId: row.msgAuthorId, content: row.msgContent, deletedAt: row.msgDeletedAt },
    surfaceContext,
    authorSurfaceContext: row.channel && authorRow ? projectPreflightSurfaceContext(row.channel, authorRow, { anchorCategoryPrivate }) : null,
    actorIsActiveOwnerBot: row.channel !== null && isTrue(row.isBot) && row.selfDeletedAt === null
      && isTrue(row.selfBotBindingActive) && row.ownerUserId !== null && row.ownerUserId === row.channel.creatorId,
    existingThread: existingThreadRows[0] ?? null,
  };
}
