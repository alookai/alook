import { eq } from "drizzle-orm";
import {
  canManageServer,
  evaluateChannelCapability,
  evaluateServerCapability,
  formatAccessDeniedError,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  normalizeServerPolicy,
  type ServerCapability,
  type ServerCapabilityContext,
  type WriteBlockedReason,
} from "../index";
import { queries, withD1Retry, type Database } from "../db/exports";
import { runBatchDynamic, runChunkedBatchDynamic } from "../db/batch";
import { communityChannel } from "../db/community-schema";
import { channelRowFromKernelHead, resolveAndAuthorize } from "./kernel/index";
import { buildChannelIdAuthQuery } from "./kernel/authorize";
import { evaluateResolvedAuthRow, type RawAuthChannelRow, type RawChRow } from "./kernel/authorize-eval";
import type { CommunityChannelRow } from "../db/queries/community/channel";
import type { buildMessageSurfaceAccessContext } from "../lib/community-capabilities";

export type PermissionError = {
  ok: false;
  status: 401 | 403 | 404;
  error: string;
};

export type PermissionResult<T> = { ok: true; value: T } | PermissionError;

export interface ChannelAccess {
  channel: CommunityChannelRow;
  anchor: CommunityChannelRow;
  member: { role: string | null };
  canManage: boolean;
  canWrite: boolean;
  canReact: boolean;
  writeBlockedReason?: WriteBlockedReason | null;
  isCreator: boolean;
  isPrivate: boolean;
}

export interface DMAccess {
  id: string;
  lastMessageAt: string | null;
  createdAt: string;
  otherUserId: string;
}

export type MessageSurfaceAccess =
  | { surface: "dm"; dm: DMAccess; channel: CommunityChannelRow; canSend?: boolean }
  | { surface: "group_dm"; channel: CommunityChannelRow; canSend?: boolean }
  | {
      surface: "channel";
      channel: CommunityChannelRow;
      isPrivate?: boolean;
      parentChannel?: CommunityChannelRow;
      canSend?: boolean;
      canReact?: boolean;
      writeBlockedReason?: WriteBlockedReason | null;
    };

export type PrefetchedSurfaceAccessContext = ReturnType<typeof buildMessageSurfaceAccessContext> & {
  channel: CommunityChannelRow;
  parentChannel?: CommunityChannelRow | null;
  parentType?: string | null;
};

const ok = <T>(value: T): { ok: true; value: T } => ({ ok: true, value });
const err = (status: 401 | 403 | 404, error: string): PermissionError => ({
  ok: false,
  status,
  error,
});

export async function requireServerMember(
  db: Database,
  serverId: string,
  userId: string,
): Promise<PermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
  const member = await withD1Retry(() => queries.communityMember.getMember(db, serverId, userId), {
    route: "community/permissions:server-member",
  });
  return member ? ok(member) : err(403, "not a member of this server");
}

export async function requireServerAdmin(
  db: Database,
  serverId: string,
  userId: string,
): Promise<PermissionResult<NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>>> {
  const res = await requireServerMember(db, serverId, userId);
  if (!res.ok) return res;
  return evaluateServerCapability({ userId, role: res.value.role }, "server.edit_profile")
    ? res
    : err(403, "admin permission required");
}

export async function requireServerCapabilities(
  db: Database,
  serverId: string,
  userId: string,
  capabilities: readonly ServerCapability[],
  opts?: {
    isBot?: boolean;
    targetMember?: ServerCapabilityContext["targetMember"];
    inviteCreatorId?: string | null;
  },
): Promise<
  PermissionResult<{
    member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>;
    server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>;
  }>
> {
  const [member, server] = await Promise.all([
    withD1Retry(() => queries.communityMember.getMember(db, serverId, userId), {
      route: "community/permissions:server-capabilities-member",
    }),
    withD1Retry(() => queries.communityServer.getServer(db, serverId), {
      route: "community/permissions:server-capabilities-server",
    }),
  ]);
  if (!server) return err(404, "server not found");
  if (!member) return err(403, "not a member of this server");
  const context: ServerCapabilityContext = {
    policy: normalizeServerPolicy(server),
    ...(opts?.targetMember ? { targetMember: opts.targetMember } : {}),
    ...(opts?.inviteCreatorId !== undefined ? { inviteCreatorId: opts.inviteCreatorId } : {}),
  };
  const subject = { userId, role: member.role, isBot: opts?.isBot };
  for (const capability of capabilities) {
    if (!evaluateServerCapability(subject, capability, context)) {
      return err(403, "forbidden");
    }
  }
  return ok({ member, server });
}

export async function requireServerCapability(
  db: Database,
  serverId: string,
  userId: string,
  capability: ServerCapability,
  opts?: {
    isBot?: boolean;
    targetMember?: ServerCapabilityContext["targetMember"];
    inviteCreatorId?: string | null;
  },
): Promise<
  PermissionResult<{
    member: NonNullable<Awaited<ReturnType<typeof queries.communityMember.getMember>>>;
    server: NonNullable<Awaited<ReturnType<typeof queries.communityServer.getServer>>>;
  }>
> {
  return requireServerCapabilities(db, serverId, userId, [capability], opts);
}

export async function annotateRestrictedPrivateChannelMembers<T extends { userId: string }>(
  db: Database,
  input: {
    serverId: string;
    privateAccessChannel: { channelId: string; creatorId: string | null } | null;
    members: T[];
  },
): Promise<Array<T & { addRestrictedReason?: "owner_not_in_channel" }>> {
  if (!input.privateAccessChannel || input.members.length === 0) return input.members;
  const restricted = await withD1Retry(
    () =>
      queries.communityMember.findRestrictedBotsForPrivateChannelAdd(db, {
        serverId: input.serverId,
        channelId: input.privateAccessChannel!.channelId,
        channelCreatorId: input.privateAccessChannel!.creatorId,
        candidateUserIds: input.members.map((row) => row.userId),
      }),
    { route: "community/permissions:restricted-private-channel-members" },
  );
  if (restricted.size === 0) return input.members;
  return input.members.map((row) =>
    restricted.has(row.userId)
      ? { ...row, addRestrictedReason: "owner_not_in_channel" as const }
      : row,
  );
}

const resolveKernel = (
  db: Database,
  channelId: string,
  accountId: string,
  route: string,
  includeCommunicationChecks = false,
) =>
  withD1Retry(
    () => resolveAndAuthorize(db, { kind: "channel_id", channelId, accountId, includeCommunicationChecks }),
    { route },
  );

export async function requireChannelAccess(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<ChannelAccess>> {
  const res = await resolveKernel(db, channelId, userId, "community/permissions:channel-access");
  if (!res.ok) return err(403, "forbidden");
  const { resolved } = res;
  const channel = channelRowFromKernelHead(resolved.channel);
  const anchor = resolved.parentChannel
    ? channelRowFromKernelHead(resolved.parentChannel)
    : channel;
  return ok({
    channel,
    anchor,
    member: { role: resolved.serverRole ?? null },
    canManage: resolved.canManage,
    canWrite: resolved.canWrite,
    canReact: resolved.canReact,
    ...(resolved.writeBlockedReason !== undefined
      ? { writeBlockedReason: resolved.writeBlockedReason }
      : {}),
    isCreator: anchor.creatorId === userId,
    isPrivate: resolved.caps.isPrivate,
  });
}

export async function requireChannelMember(
  db: Database,
  channelId: string,
  userId: string,
): Promise<PermissionResult<CommunityChannelRow>> {
  const res = await resolveKernel(db, channelId, userId, "community/permissions:channel-member");
  return res.ok ? ok(channelRowFromKernelHead(res.resolved.channel)) : err(403, "forbidden");
}

async function resolveDmViaKernel(
  db: Database,
  channelId: string,
  userId: string,
  requireFriends: boolean,
): Promise<PermissionResult<DMAccess>> {
  const route = requireFriends
    ? "community/permissions:dm-communication"
    : "community/permissions:dm-access";
  const res = await resolveKernel(db, channelId, userId, route, requireFriends);
  if (!res.ok) return res.code === "blocked" ? err(403, "blocked") : err(404, "dm not found");
  const { channel, dmOtherUserId, dmAreFriends } = res.resolved;
  if (channel.type !== "dm" || !dmOtherUserId) return err(404, "dm not found");
  if (requireFriends && !dmAreFriends) return err(403, "accepted friendship required");
  return ok({
    id: channel.id,
    lastMessageAt: channel.lastMessageAt,
    createdAt: channel.createdAt,
    otherUserId: dmOtherUserId,
  });
}

export const requireDMAccess = (db: Database, channelId: string, userId: string) =>
  resolveDmViaKernel(db, channelId, userId, false);

export const requireDMCommunicationAccess = (db: Database, channelId: string, userId: string) =>
  resolveDmViaKernel(db, channelId, userId, true);

function kernelResultToSurfaceAccess(
  res: Awaited<ReturnType<typeof resolveAndAuthorize>>,
  opts: {
    checkCommunication: boolean;
    enforcePostingPolicy: boolean;
    includeCanSendOnDm: boolean;
    parentChannel?: CommunityChannelRow | null;
  },
): PermissionResult<MessageSurfaceAccess> {
  if (!res.ok) {
    return err(res.status === 400 ? 404 : res.status, res.error === "dm not found" ? "not found" : res.error);
  }
  const { resolved } = res;
  const ch = resolved.channel;
  const channel = channelRowFromKernelHead(ch);
  if (ch.type === "dm") {
    if (opts.checkCommunication && !resolved.dmAreFriends) {
      return err(403, "accepted friendship required");
    }
    return ok({
      surface: "dm",
      dm: { id: ch.id, lastMessageAt: ch.lastMessageAt, createdAt: ch.createdAt, otherUserId: resolved.dmOtherUserId! },
      channel,
      ...(opts.includeCanSendOnDm ? { canSend: resolved.dmAreFriends } : {}),
    });
  }
  if (ch.type === "group_dm") {
    return ok({ surface: ch.type, channel, canSend: true });
  }
  if (opts.checkCommunication && opts.enforcePostingPolicy && !resolved.canWrite) {
    return err(403, formatAccessDeniedError(resolved.writeBlockedReason, "This channel is read-only"));
  }
  const parent = opts.parentChannel ?? (resolved.parentChannel ? channelRowFromKernelHead(resolved.parentChannel) : null);
  return ok({
    surface: "channel",
    channel,
    isPrivate: resolved.caps.isPrivate,
    canSend: resolved.canWrite,
    canReact: resolved.canReact,
    ...(resolved.writeBlockedReason !== undefined
      ? { writeBlockedReason: resolved.writeBlockedReason }
      : {}),
    ...(parent ? { parentChannel: parent } : {}),
  });
}

async function resolveSurfaceViaKernel(
  db: Database,
  channelId: string,
  userId: string,
  opts: { checkCommunication: boolean; enforcePostingPolicy: boolean; computeCanSend?: boolean },
): Promise<PermissionResult<MessageSurfaceAccess>> {
  const includeComm = opts.checkCommunication || opts.computeCanSend === true;
  const route = opts.checkCommunication
    ? "community/permissions:message-surface-communication"
    : "community/permissions:message-surface";
  const res = await resolveKernel(db, channelId, userId, route, includeComm);
  return kernelResultToSurfaceAccess(res, {
    checkCommunication: opts.checkCommunication,
    enforcePostingPolicy: opts.enforcePostingPolicy,
    includeCanSendOnDm: includeComm,
  });
}

export const requireMessageSurfaceAccess = (
  db: Database,
  channelId: string,
  userId: string,
  opts?: { computeCanSend?: boolean },
) =>
  resolveSurfaceViaKernel(db, channelId, userId, {
    checkCommunication: false,
    enforcePostingPolicy: false,
    computeCanSend: opts?.computeCanSend,
  });

export function evaluateKernelMessageSurfaceAccess(
  row: RawAuthChannelRow | undefined,
  userId: string,
  opts?: {
    computeCanSend?: boolean;
    checkCommunication?: boolean;
    enforcePostingPolicy?: boolean;
  },
): PermissionResult<MessageSurfaceAccess> {
  const checkComm = opts?.checkCommunication === true;
  const includeComm = checkComm || opts?.computeCanSend === true;
  const res = evaluateResolvedAuthRow(row, userId, { includeCommunicationChecks: includeComm });
  return kernelResultToSurfaceAccess(res, {
    checkCommunication: checkComm,
    enforcePostingPolicy: opts?.enforcePostingPolicy === true,
    includeCanSendOnDm: includeComm,
  });
}

export const requireMessageSurfaceCommunicationAccess = (
  db: Database,
  channelId: string,
  userId: string,
  opts?: { enforcePostingPolicy?: boolean },
) =>
  resolveSurfaceViaKernel(db, channelId, userId, {
    checkCommunication: true,
    enforcePostingPolicy: opts?.enforcePostingPolicy !== false,
  });

async function resolveSurfacesBatchViaKernel(
  db: Database,
  channelIds: readonly string[],
  userId: string,
  opts: { checkCommunication: boolean; enforcePostingPolicy: boolean; computeCanSend?: boolean },
): Promise<Map<string, PermissionResult<MessageSurfaceAccess>>> {
  const uniqueIds = [...new Set(channelIds.filter((id) => id.length > 0))];
  const out = new Map<string, PermissionResult<MessageSurfaceAccess>>();
  if (uniqueIds.length === 0) return out;
  if (uniqueIds.length === 1) {
    out.set(uniqueIds[0]!, await resolveSurfaceViaKernel(db, uniqueIds[0]!, userId, opts));
    return out;
  }
  const includeComm = opts.checkCommunication || opts.computeCanSend === true;
  const route = opts.checkCommunication
    ? "community/permissions:message-surface-communication-batch"
    : "community/permissions:message-surface-batch";
  const statements = uniqueIds.map((channelId) =>
    buildChannelIdAuthQuery(db, userId, includeComm, eq(communityChannel.id, channelId)),
  );
  const batchRows = (await runChunkedBatchDynamic(db, statements, 50, (slice) =>
    withD1Retry(() => runBatchDynamic(db, slice), { route }),
  )) as Array<Array<RawAuthChannelRow>>;
  for (let i = 0; i < uniqueIds.length; i += 1) {
    const resolved = evaluateResolvedAuthRow(batchRows[i]?.[0], userId, {
      includeCommunicationChecks: includeComm,
    });
    out.set(
      uniqueIds[i]!,
      kernelResultToSurfaceAccess(resolved, {
        checkCommunication: opts.checkCommunication,
        enforcePostingPolicy: opts.enforcePostingPolicy,
        includeCanSendOnDm: includeComm,
      }),
    );
  }
  return out;
}

export const requireMessageSurfaceAccessBatch = (
  db: Database,
  channelIds: readonly string[],
  userId: string,
  opts?: { computeCanSend?: boolean },
) =>
  resolveSurfacesBatchViaKernel(db, channelIds, userId, {
    checkCommunication: false,
    enforcePostingPolicy: false,
    computeCanSend: opts?.computeCanSend,
  });

export const requireMessageSurfaceCommunicationAccessBatch = (
  db: Database,
  channelIds: readonly string[],
  userId: string,
  opts?: { enforcePostingPolicy?: boolean },
) =>
  resolveSurfacesBatchViaKernel(db, channelIds, userId, {
    checkCommunication: true,
    enforcePostingPolicy: opts?.enforcePostingPolicy !== false,
  });

function toRawChRow(ch: CommunityChannelRow): RawChRow {
  return {
    ...ch,
    lastSeq: 0,
    lastVisibleSeq: 0,
  };
}

export function evaluatePrefetchedMessageSurfaceAccess(
  ctx: PrefetchedSurfaceAccessContext | null,
  userId: string,
  opts?: { isActiveOwnerBot?: boolean },
): PermissionResult<MessageSurfaceAccess> {
  if (!ctx) return err(404, "not found");
  const { channel } = ctx;
  const parentType = ctx.parentType ?? ctx.parentChannel?.type ?? (channel.serverId ? "text" : "group_dm");
  const parent: RawChRow | null = ctx.parentChannel
    ? toRawChRow(ctx.parentChannel)
    : ctx.parentExists && channel.parentChannelId
      ? {
          ...toRawChRow(channel),
          id: channel.parentChannelId,
          serverId: ctx.parentServerId,
          parentChannelId: null,
          parentMessageId: null,
          creatorId: ctx.parentCreatorId,
          type: parentType,
          postingPolicy: ctx.parentPostingPolicy,
          botDefaultPermission: ctx.parentBotDefaultPermission,
        }
      : null;
  const res = evaluateResolvedAuthRow(
    {
      ch: toRawChRow(channel),
      parent,
      selfUserId: userId,
      selfIsBot: ctx.isBot || Boolean(opts?.isActiveOwnerBot),
      selfOwnerUserId: opts?.isActiveOwnerBot ? channel.creatorId : null,
      selfDeletedAt: null,
      selfBotActive: Boolean(opts?.isActiveOwnerBot),
      selfAccessId: ctx.hasAnchorAccess ? "access" : null,
      anchorCategoryPrivate: ctx.anchorCategoryPrivate ? 1 : 0,
      serverMemberId: ctx.serverMemberId,
      serverMemberRole: ctx.serverMemberRole,
      serverMemberBotAccessMode: ctx.memberAccessMode,
      botOwnerHideMyBots: ctx.isHiddenBot ? 1 : 0,
      permNoneId: ctx.permissionOverride === "perm_none" ? "perm_none" : null,
      permReadId: ctx.permissionOverride === "perm_read" ? "perm_read" : null,
      permPosterId: ctx.permissionOverride === "poster" ? "poster" : null,
      dmPeerUserId: ctx.dmOtherUserId,
      blockFwdId: ctx.dmBlocked ? "blocked" : null,
    },
    userId,
    { includeCommunicationChecks: false },
  );
  return kernelResultToSurfaceAccess(res, {
    checkCommunication: false,
    enforcePostingPolicy: false,
    includeCanSendOnDm: false,
    parentChannel: ctx.parentChannel,
  });
}

export async function canCommunicateInServerChannel(
  db: Database,
  channel: {
    id?: string;
    serverId: string | null;
    parentChannelId: string | null;
    postingPolicy?: string | null;
    botDefaultPermission?: string | null;
  },
  userId: string,
): Promise<boolean> {
  if (!channel.serverId) return true;
  if (channel.id) {
    const res = await resolveAndAuthorize(db, {
      kind: "channel_id",
      channelId: channel.id,
      accountId: userId,
    });
    return res.ok && res.resolved.canWrite;
  }
  const member = await queries.communityMember.getMember(db, channel.serverId, userId);
  if (!member) return false;
  return evaluateChannelCapability(
    { userId, role: member.role },
    channel.parentChannelId ? "channel.reply_thread" : "channel.post",
    {
      isPrivate: false,
      isCreator: false,
      isChannelMember: true,
      postingPolicy: normalizeChannelPostingPolicy(channel.postingPolicy),
      botDefaultPermission: normalizeChannelBotDefaultPermission(channel.botDefaultPermission),
      isAllowedPoster: canManageServer(member.role),
    },
  );
}

export async function requireNotBlocked(
  db: Database,
  userA: string,
  userB: string,
): Promise<PermissionResult<true>> {
  const blocked = await withD1Retry(() => queries.communityFriendship.isBlocked(db, userA, userB), {
    route: "community/permissions:not-blocked",
  });
  if (blocked) return err(403, "blocked");
  return ok(true);
}
