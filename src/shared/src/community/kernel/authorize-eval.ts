import type { ChannelRef } from "../cli-contract";
import { isChannelDefaultNotificationLevel } from "../notification-level";
import type { NotificationLevelValue } from "../../constants/community";
import {
  buildMessageSurfaceAccessContext,
  evaluateChannelCapability,
  isChannelPermissionOverrideRelation,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  resolveChannelPermission,
} from "../../lib/community-capabilities";
import {
  canManageServer,
  isStoredChannelType,
  type StoredChannelType,
} from "../../lib/community-roles";
import { getChannelCaps } from "./channel-caps";
import type { KernelChannelHead, KernelResolveResult } from "./types";

export interface RawChRow {
  id: string | null;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  parentMessageId: string | null;
  creatorId: string | null;
  name: string | null;
  type: string | null;
  topic: string | null;
  position: number | null;
  createdAt: string | null;
  archived: number | null;
  lastSeq: number | null;
  lastVisibleSeq: number | null;
  lastMessageAt: string | null;
  messageCount: number | null;
  postingPolicy: string | null;
  botDefaultPermission: string | null;
  defaultNotificationLevel: string | null;
}

export interface RawAuthChannelRow {
  ch: RawChRow | null;
  parent?: RawChRow | null;
  selfUserId: string | null;
  selfIsBot: boolean | number | null;
  selfOwnerUserId: string | null;
  selfDeletedAt: string | null;
  selfBotActive: boolean | number | null;
  selfAccessId: string | null;
  srvName?: string | null;
  srvDisc?: string | null;
  serverDefaultNotificationLevel?: string | null;
  anchorCategoryPrivate?: number | null;
  serverMemberId?: string | null;
  serverMemberRole?: string | null;
  botOwnerHideMyBots?: boolean | number | null;
  botOwnerAllowInPrivate?: boolean | number | null;
  botOwnerAccessId?: string | null;
  permNoneId?: string | null;
  permReadId?: string | null;
  permPosterId?: string | null;
  dmPeerUserId?: string | null;
  dmPeerIsBot?: boolean | number | null;
  dmPeerOwnerUserId?: string | null;
  dmPeerName?: string | null;
  dmPeerDisc?: string | null;
  blockFwdId?: string | null;
  blockRevId?: string | null;
  friendFwdId?: string | null;
  friendRevId?: string | null;
  viewerReadSeq?: number | null;
  viewerNotifyId?: string | null;
}

const toBool = (v: boolean | number | null | undefined) => v === true || v === 1;
const optLevel = (v: string | null | undefined): NotificationLevelValue | null =>
  isChannelDefaultNotificationLevel(v) ? v : null;
const optSrvLevel = (v: string | null | undefined): NotificationLevelValue | null =>
  v === "all" || v === "mentions" ? v : null;

function toHead(
  c: RawChRow,
  type: StoredChannelType,
  isPrivate: boolean,
  srvDef: NotificationLevelValue | null,
  parent?: RawChRow | null,
): KernelChannelHead {
  const hasParent = Boolean(parent?.id);
  return {
    id: c.id!,
    serverId: c.serverId,
    categoryId: c.categoryId,
    parentChannelId: c.parentChannelId,
    parentMessageId: c.parentMessageId,
    creatorId: c.creatorId,
    name: c.name,
    type,
    topic: c.topic,
    position: c.position ?? 0,
    createdAt: c.createdAt ?? "",
    isPrivate,
    archived: Boolean(c.archived),
    lastSeq: c.lastSeq ?? 0,
    lastVisibleSeq: c.lastVisibleSeq ?? 0,
    lastMessageAt: c.lastMessageAt,
    messageCount: c.messageCount ?? 0,
    postingPolicy: normalizeChannelPostingPolicy(
      hasParent ? parent!.postingPolicy : c.postingPolicy,
    ),
    botDefaultPermission: normalizeChannelBotDefaultPermission(
      hasParent ? parent!.botDefaultPermission : c.botDefaultPermission,
    ),
    defaultNotificationLevel: optLevel(c.defaultNotificationLevel),
    parentDefaultNotificationLevel: optLevel(parent?.defaultNotificationLevel),
    serverDefaultLevel: srvDef,
  };
}

export function channelRowFromKernelHead(ch: KernelChannelHead) {
  const {
    isPrivate: _p,
    lastSeq: _ls,
    lastVisibleSeq: _lvs,
    parentDefaultNotificationLevel: _pd,
    serverDefaultLevel: _sd,
    archived,
    ...rest
  } = ch;
  return { ...rest, archived: archived ? 1 : 0 };
}

export function evaluateResolvedAuthRow(
  row: RawAuthChannelRow | undefined,
  accountId: string,
  opts: {
    includeCommunicationChecks: boolean;
    canonicalRef?: ChannelRef;
    parentChannel?: KernelChannelHead;
  },
): KernelResolveResult {
  if (!row?.ch?.id || !row.selfUserId || row.selfDeletedAt !== null) {
    return { ok: false, status: 404, code: "not_found", error: "not found" };
  }
  const { ch, parent } = row;
  if (!isStoredChannelType(ch.type)) {
    return { ok: false, status: 404, code: "not_found", error: "not found" };
  }
  const type: StoredChannelType = ch.type;
  const isDirectSideThread = !ch.serverId && type === "thread" && ch.parentChannelId !== null;
  const isDmSideThread = isDirectSideThread && parent?.type === "dm";
  const isGroupDmSideThread = isDirectSideThread && !isDmSideThread;
  const caps = getChannelCaps(type, Boolean(row.anchorCategoryPrivate) || isDirectSideThread);
  const rawOvr = row.permNoneId
    ? "perm_none"
    : row.permReadId
      ? "perm_read"
      : row.permPosterId
        ? "poster"
        : null;
  const permissionOverride = isChannelPermissionOverrideRelation(rawOvr) ? rawOvr : null;
  const isBotAccount = toBool(row.selfIsBot);
  const dmPeer = row.dmPeerUserId ?? null;
  const isOwnBotPair =
    dmPeer !== null &&
    ((isBotAccount && row.selfOwnerUserId === dmPeer) ||
      (toBool(row.dmPeerIsBot) && row.dmPeerOwnerUserId === accountId));

  const ctx = buildMessageSurfaceAccessContext({
    channel: { serverId: ch.serverId, creatorId: ch.creatorId },
    serverMemberId: row.serverMemberId ?? null,
    serverMemberRole: row.serverMemberRole ?? null,
    parentId: parent?.id ?? null,
    parentServerId: parent?.serverId ?? null,
    parentCreatorId: parent?.creatorId ?? null,
    parentPostingPolicy: parent?.postingPolicy ?? null,
    parentBotDefaultPermission: parent?.botDefaultPermission ?? null,
    anchorCategoryPrivate: row.anchorCategoryPrivate ?? null,
    selfAccessId: row.selfAccessId,
    permissionOverride,
    selfIsBot: row.selfIsBot,
    selfOwnerUserId: row.selfOwnerUserId,
    botOwnerHideMyBots: row.botOwnerHideMyBots ?? null,
    botOwnerAllowInPrivate: row.botOwnerAllowInPrivate ?? null,
    botOwnerAccessId: row.botOwnerAccessId ?? null,
    dmOtherUserId: dmPeer,
    dmBlocked: Boolean(row.blockFwdId || row.blockRevId),
    dmAreFriends: isOwnBotPair || Boolean(row.friendFwdId || row.friendRevId),
  });

  const srvDef = optSrvLevel(row.serverDefaultNotificationLevel);
  const head = toHead(ch, type, caps.isPrivate, srvDef, parent);
  let resolvedParentHead = opts.parentChannel;
  if (!resolvedParentHead && ch.parentChannelId && parent?.id) {
    if (!isStoredChannelType(parent.type)) {
      return { ok: false, status: 404, code: "not_found", error: "not found" };
    }
    resolvedParentHead = toHead(
      parent,
      parent.type,
      Boolean(row.anchorCategoryPrivate) || parent.type === "group_dm" || parent.type === "dm",
      srvDef,
    );
  }

  const okResolved = (fields: {
    canWrite: boolean;
    canManage: boolean;
    isHiddenBot?: boolean;
    isUnattendedPrivateBot?: boolean;
    dmOtherUserId?: string | null;
    dmPeerIsBot?: boolean;
    dmIsOwnBotPair?: boolean;
    dmAreFriends?: boolean;
    serverRole?: string | null;
  }): KernelResolveResult => ({
    ok: true,
    resolved: {
      channel: head,
      caps,
      ...(resolvedParentHead ? { parentChannel: resolvedParentHead } : {}),
      canRead: true,
      canWrite: fields.canWrite,
      canManage: fields.canManage,
      isBot: isBotAccount,
      isHiddenBot: fields.isHiddenBot ?? false,
      isUnattendedPrivateBot: fields.isUnattendedPrivateBot ?? false,
      dmOtherUserId: fields.dmOtherUserId ?? null,
      ...(fields.dmPeerIsBot !== undefined ? { dmPeerIsBot: fields.dmPeerIsBot } : {}),
      ...(fields.dmIsOwnBotPair !== undefined ? { dmIsOwnBotPair: fields.dmIsOwnBotPair } : {}),
      dmBlocked: false,
      dmAreFriends: fields.dmAreFriends ?? false,
      ...(fields.serverRole !== undefined ? { serverRole: fields.serverRole } : {}),
      ...(row.viewerReadSeq !== undefined ? { viewerReadSeq: row.viewerReadSeq ?? 0 } : {}),
      ...(row.viewerNotifyId !== undefined
        ? { viewerIsThreadParticipant: row.viewerNotifyId !== null }
        : {}),
      ...(opts.canonicalRef ? { canonicalRef: opts.canonicalRef } : {}),
    },
  });

  if (type === "dm") {
    if (!ctx.hasAnchorAccess || !ctx.dmOtherUserId) {
      return { ok: false, status: 404, code: "not_found", error: "dm not found" };
    }
    if (ctx.dmBlocked) return { ok: false, status: 403, code: "blocked", error: "blocked" };
    return okResolved({
      canWrite: opts.includeCommunicationChecks ? ctx.dmAreFriends : true,
      canManage: false,
      dmOtherUserId: ctx.dmOtherUserId,
      dmPeerIsBot: toBool(row.dmPeerIsBot),
      dmIsOwnBotPair: isOwnBotPair,
      dmAreFriends: ctx.dmAreFriends,
    });
  }

  if (type === "work_thread") {
    const isOwner = ch.creatorId === accountId;
    const isInvitedOwnerBot =
      ctx.hasAnchorAccess &&
      isBotAccount &&
      row.selfOwnerUserId !== null &&
      row.selfOwnerUserId === ch.creatorId &&
      toBool(row.selfBotActive);
    if (!isOwner && !isInvitedOwnerBot) {
      return { ok: false, status: 404, code: "not_found", error: "not found" };
    }
    return okResolved({ canWrite: true, canManage: isOwner });
  }

  if (isDmSideThread) {
    if (!ctx.parentExists || !ctx.hasAnchorAccess || !ctx.dmOtherUserId || !isOwnBotPair) {
      return { ok: false, status: 404, code: "not_found", error: "not found" };
    }
    if (ctx.dmBlocked) return { ok: false, status: 403, code: "blocked", error: "blocked" };
    return okResolved({
      canWrite: true,
      canManage: !isBotAccount,
      dmOtherUserId: ctx.dmOtherUserId,
      dmPeerIsBot: toBool(row.dmPeerIsBot),
      dmIsOwnBotPair: true,
      dmAreFriends: true,
    });
  }

  if (type === "group_dm" || isGroupDmSideThread) {
    if ((ch.parentChannelId && (!ctx.parentExists || parent?.type !== "group_dm")) || !ctx.hasAnchorAccess) {
      return { ok: false, status: 404, code: "not_found", error: "not found" };
    }
    const anchorCreatorId = ch.parentChannelId ? ctx.parentCreatorId : ch.creatorId;
    return okResolved({ canWrite: true, canManage: !isBotAccount && anchorCreatorId === accountId });
  }

  const anchorExists = ch.parentChannelId ? ctx.parentExists : true;
  const anchorCreatorId = ch.parentChannelId ? ctx.parentCreatorId : ch.creatorId;
  if (!anchorExists || ctx.serverMemberId === null) {
    return { ok: false, status: 403, code: "forbidden", error: "forbidden" };
  }

  const isCreator = anchorCreatorId === accountId;
  const isUnattendedPrivateBot = row.selfAccessId !== null && !ctx.hasAnchorAccess;
  if (ctx.anchorCategoryPrivate && !isCreator && !ctx.hasAnchorAccess) {
    return { ok: false, status: 403, code: "forbidden", error: "forbidden" };
  }

  const role = ctx.serverMemberRole ?? "member";
  const perm = resolveChannelPermission(
    { postingPolicy: head.postingPolicy, botDefaultPermission: head.botDefaultPermission },
    { userId: accountId, role, isBot: ctx.isBot },
    ctx.permissionOverride,
  );
  if (perm === "none") return { ok: false, status: 404, code: "not_found", error: "not found" };

  const canWrite = evaluateChannelCapability(
    { userId: accountId, role, isBot: ctx.isBot },
    ch.parentChannelId ? "channel.reply_thread" : "channel.post",
    {
      isPrivate: false,
      isCreator: false,
      isChannelMember: true,
      postingPolicy: head.postingPolicy,
      botDefaultPermission: head.botDefaultPermission,
      permissionOverride: ctx.permissionOverride,
    },
  );
  return okResolved({
    canWrite,
    canManage: !isBotAccount && (canManageServer(role) || (ctx.anchorCategoryPrivate && isCreator)),
    isHiddenBot: isBotAccount && !ctx.isBot,
    isUnattendedPrivateBot,
    serverRole: role,
  });
}
